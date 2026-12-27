/** Portable precommit certificate for the experimental private PQ protocol.
 * The canonical proof is mandatory in its live acceptance, sync and replay.
 * Reviewed cross-round locking and round-change rules are still required. Receivers must derive context from validated local state
 * and block bytes, not from claims in the certificate. No signing API here. */
import { createTransactionHash } from '@leofcoin/lib'
import { verifyIdentityDigest } from '@leofcoin/lib/identity-signature'
import { PQ_NETWORK, PQ_SIGNATURE_BYTES, pqPublicKey } from '@leofcoin/lib/pq'
import { fromBase58, toBase58 } from '@vandeurenglenn/typed-array-utils'

export const PQ_FINALITY_SCHEMA = 'leofcoin:pq-finality-certificate:research-v1'
export type PqFinalityContext = Readonly<{
  chainId: string
  validatorsAddress: string
  index: string
  blockHash: string
  /** Canonical membership immediately preceding the proposed block. */
  committee: readonly string[]
}>
export type PqFinalityCertificate = Readonly<{
  schema: typeof PQ_FINALITY_SCHEMA
  network: typeof PQ_NETWORK
  chainId: string
  index: string
  blockHash: string
  round: string
  precommits: readonly { validator: string; signature: string }[]
}>
const exact = (value: unknown, fields: string[]) => !!value && typeof value === 'object' && !Array.isArray(value) &&
  Object.keys(value).length === fields.length && fields.every(field => Object.hasOwn(value,field))
const uint64 = (value: unknown): value is string => typeof value === 'string' && /^(0|[1-9][0-9]{0,19})$/.test(value) && BigInt(value) <= 0xffffffffffffffffn && BigInt(value).toString() === value
const token = (value: unknown): value is string => typeof value === 'string' && value.length > 0 && value.length <= 256 && !/[^A-Za-z0-9:._-]/.test(value)
const validateContext = (context: PqFinalityContext) => {
  if (!exact(context,['chainId','validatorsAddress','index','blockHash','committee']) || typeof context.chainId !== 'string' || context.chainId.length !== 68 || !/^lfc:[0-9a-f]{64}$/.test(context.chainId) || !token(context.validatorsAddress) ||
    !uint64(context.index) || !token(context.blockHash) || context.blockHash==='nil' || context.blockHash==='0x0' || !Array.isArray(context.committee) || context.committee.length < 1 || context.committee.length > 128) throw new Error('invalid independently derived finality context')
  let prior: string|undefined
  for (const address of context.committee) { pqPublicKey(address); if (prior !== undefined && prior >= address) throw new Error('noncanonical validator snapshot'); prior=address }
  return Math.floor((2*context.committee.length)/3)+1
}

/** Validate an exact quorum of existing canonical ML-DSA-87 precommit
 * signatures. A valid certificate says the members signed these coordinates;
 * it does not prove correct locking/consensus, block execution or state ancestry.
 * Bound raw network bytes before parsing, and independently validate the block.
 */
export const verifyPqFinalityCertificate = async (context: PqFinalityContext, candidate: unknown): Promise<boolean> => {
  try {
    const quorum=validateContext(context)
    if (!exact(candidate,['schema','network','chainId','index','blockHash','round','precommits'])) return false
    const cert=candidate as PqFinalityCertificate
    if(cert.schema!==PQ_FINALITY_SCHEMA || cert.network!==PQ_NETWORK || cert.chainId!==context.chainId || cert.index!==context.index || cert.blockHash!==context.blockHash ||
      !uint64(cert.round) || !Array.isArray(cert.precommits) || cert.precommits.length!==quorum) return false
    const members=new Set(context.committee);let previous:string|undefined
    // Validate all membership and size/canonical encoding before crypto work.
    for (const vote of cert.precommits) {
      if (!exact(vote,['validator','signature']) || !members.has(vote.validator) || (previous!==undefined&&previous>=vote.validator) ||
        typeof vote.signature!=='string' || vote.signature.length>6320 || !vote.signature.length) return false
      const bytes=fromBase58(vote.signature);if(bytes.length!==PQ_SIGNATURE_BYTES||toBase58(bytes)!==vote.signature)return false
      previous=vote.validator
    }
    for(const vote of cert.precommits) {
      // Same domain and preimage as existing canonical precommit signing.
      const digest=await createTransactionHash({from:vote.validator,to:context.validatorsAddress,method:'consensus:precommit',params:[context.blockHash,context.index,cert.round],timestamp:0})
      if(!await verifyIdentityDigest(vote.validator,vote.signature,digest,PQ_NETWORK,context.chainId)) return false
    }
    return true
  }catch{return false}
}

export const MAX_PQ_FINALITY_BYTES = 2 * 1024 * 1024
const encoder = new TextEncoder()
const decoder = new TextDecoder('utf-8', { fatal: true })
export const finalityKey = (hash: string) => {
  if (typeof hash !== 'string' || !hash.length || hash.length > 256 || /[^A-Za-z0-9:._-]/.test(hash)) throw new Error('Invalid finality block hash')
  return `pq-finality:${hash}`
}
const same = (a: Uint8Array, b: Uint8Array) => a.length === b.length && a.every((byte, i) => byte === b[i])
export function encodePqFinalityCertificate(certificate: PqFinalityCertificate): Uint8Array {
  const {schema,network,chainId,index,blockHash,round,precommits} = certificate
  const bytes = encoder.encode(JSON.stringify({schema,network,chainId,index,blockHash,round,
    precommits:precommits.map(({validator,signature})=>({validator,signature}))}))
  if (bytes.length > MAX_PQ_FINALITY_BYTES) throw new Error('Oversized PQ finality certificate')
  return bytes
}
export async function decodeVerifiedPqFinality(context: PqFinalityContext, bytes: unknown): Promise<PqFinalityCertificate> {
  if (!(bytes instanceof Uint8Array) || bytes.length < 1 || bytes.length > MAX_PQ_FINALITY_BYTES) throw new Error('Missing or oversized PQ finality certificate')
  const cert: unknown = JSON.parse(decoder.decode(bytes))
  if (!await verifyPqFinalityCertificate(context, cert) || !same(bytes,encodePqFinalityCertificate(cert as PqFinalityCertificate)))
    throw new Error('Invalid or noncanonical PQ finality certificate')
  return cert as PqFinalityCertificate
}

type ProofStore = { has(key:string): Promise<boolean>; get(key:string): Promise<Uint8Array>; put(key:string,bytes:Uint8Array): Promise<unknown>; supportsDurableReservations?:boolean; reserveUnique?(key:string,bytes:Uint8Array):Promise<'new'|'existing'> }
/** Verify before writing, never replace an existing invalid record, and read back
 * the exact canonical proof before advancing the local canonical state. */
export async function requirePqFinalityProof(store: ProofStore, context: PqFinalityContext,
  obtain: () => Promise<Uint8Array>, supplied?: PqFinalityCertificate): Promise<PqFinalityCertificate> {
  const key = finalityKey(context.blockHash)
  if (await store.has(key)) return decodeVerifiedPqFinality(context, await store.get(key))
  const bytes = supplied ? encodePqFinalityCertificate(supplied) : await obtain()
  const cert = await decodeVerifiedPqFinality(context, bytes)
  if (store.supportsDurableReservations && store.reserveUnique) await store.reserveUnique(key,bytes)
  else await store.put(key, bytes)
  const persisted = await store.get(key)
  if (!(persisted instanceof Uint8Array) || !same(bytes,persisted)) throw new Error('PQ finality proof persistence failed')
  return cert
}
