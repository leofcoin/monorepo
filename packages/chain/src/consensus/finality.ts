import { decodeWire, encodeWire } from '@leofcoin/binary'
import { quorumThreshold } from '@leofcoin/lib/contract-linker'

export type Phase = 'proposal' | 'prevote' | 'precommit'
export type Vote = { from: string; signature: string; blockHash: string; index: bigint; round: bigint }
type Verify = (vote: Vote) => Promise<boolean>
const domain = 'lfc:quorum:v1'
export const certificateKey = (hash: string) => 'commit-' + hash
export function encodeCertificate(round: bigint, signatures: Map<string, string>) {
  return encodeWire(domain, [round, [...signatures].sort(([a],[b]) => a < b ? -1 : a > b ? 1 : 0)])
}

// The certificate is not part of the block hash. Independent observers may
// collect different majorities, but must authenticate the same signed value.
export async function verifyCertificate(bytes: Uint8Array, blockHash: string, index: bigint,
  validators: string[], threshold: number, verify: Verify) {
  if (!validators.length || new Set(validators).size !== validators.length ||
    validators.some(member => typeof member !== 'string' || !member) || threshold !== quorumThreshold(validators.length) ||
    typeof index !== 'bigint' || index < 0n || index > BigInt(Number.MAX_SAFE_INTEGER) || typeof blockHash !== 'string' || !blockHash)
    throw Error('Invalid quorum context')
  const proof = decodeWire(domain, bytes, { maxDepth: 5, maxNodes: 10 + validators.length * 3 })
  if (!Array.isArray(proof) || proof.length !== 2) throw Error('Invalid quorum certificate')
  const [round, votes] = proof
  if (typeof round !== 'bigint' || round < 0n || round > BigInt(Number.MAX_SAFE_INTEGER) ||
    !Array.isArray(votes) || votes.length < threshold || votes.length > validators.length)
    throw Error('Insufficient or invalid quorum certificate')
  const members = new Set(validators)
  let previous = ''
  for (const entry of votes) {
    if (!Array.isArray(entry) || entry.length !== 2) throw Error('Invalid certificate entry')
    const [from, signature] = entry
    if (typeof from !== 'string' || from <= previous || !members.has(from) ||
      typeof signature !== 'string' || !signature || signature.length > 6320 ||
      !await verify({ from, signature, blockHash, index, round }))
      throw Error('Invalid or duplicate quorum signature')
    previous = from
  }
  return round as bigint
}

type Store = {
  has(key: string): Promise<boolean>
  get(key: string): Promise<Uint8Array>
  put(key: string, value: Uint8Array): Promise<unknown>
}
type SignState = {
  height: number; round: number
  proposal?: string; prevote?: string; precommit?: string
  lock?: { hash: string; round: number; proof: Uint8Array }
}
const journal = 'lfc:signing-state:v1'
const safe = (value: number) => Number.isSafeInteger(value) && value >= 0
const nonempty = (value: unknown) => typeof value === 'string' && value.length > 0
const phases: Phase[] = ['proposal', 'prevote', 'precommit']

// One signer per private wallet root. Serialize read/compare/persist before
// releasing any signature, including when async proposal handlers overlap.
export class SigningJournal {
  #tail = Promise.resolve()
  async #key(chain: string, account: string) {
    const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(chain + ':' + account))
    return 'signing-' + Array.from(new Uint8Array(hash), byte => byte.toString(16).padStart(2, '0')).join('')
  }
  async read(store: Store, chain: string, account: string): Promise<SignState | undefined> {
    const key = await this.#key(chain, account)
    if (!await store.has(key)) return
    const state = decodeWire(journal, await store.get(key))
    if (!state || !safe(state.height) || !safe(state.round) ||
        !phases.some(phase => nonempty(state[phase])) ||
        phases.some(phase => state[phase] !== undefined && !nonempty(state[phase])) ||
        (state.precommit && (state.prevote !== state.precommit || state.lock?.hash !== state.precommit ||
          state.lock.round !== state.round)) ||
        (state.lock !== undefined && (!state.lock || !safe(state.lock.round) || state.lock.round > state.round ||
          (state.lock.round === state.round && !state.precommit) || !nonempty(state.lock.hash) ||
          !(state.lock.proof instanceof Uint8Array) || !state.lock.proof.length)))
      throw Error('Invalid signing journal; refusing to sign')
    return state
  }
  reserve(store: Store, chain: string, account: string, height: number, round: number,
    phase: Phase, hash: string, validRound = -1, proof?: Uint8Array) {
    const task = this.#tail.then(async () => {
      if (!safe(height) || !safe(round) || !nonempty(hash) || !phases.includes(phase) ||
        (validRound !== -1 && !safe(validRound)) || validRound >= round) throw Error('Invalid signing coordinates')
      const last = await this.read(store, chain, account)
      if (last && (height < last.height || (height === last.height && round < last.round)))
        throw Error('Refusing to sign an earlier height or round')
      const state: SignState = last?.height === height && last.round === round
        ? last : { height, round, lock: last?.height === height ? last.lock : undefined }
      if (state[phase] && state[phase] !== hash) throw Error('Conflicting consensus signature')
      // A newer verified prevote quorum can unlock a prior round. A timeout alone cannot.
      if (state.lock && state.lock.hash !== hash && validRound <= state.lock.round)
        throw Error('Conflicting locked block')
      if (phase === 'precommit') {
        if (!(proof instanceof Uint8Array) || !proof.length || state.prevote !== hash)
          throw Error('Precommit requires a matching prevote and proof')
        state.lock = { hash, round, proof }
      }
      state[phase] = hash
      await store.put(await this.#key(chain, account), encodeWire(journal, state))
    })
    this.#tail = task.catch(() => {})
    return task
  }
}
