import { hkdf } from '@noble/hashes/hkdf.js'
import { sha256 } from '@noble/hashes/sha2.js'
import { isPqIdentityProvider, PQ_ADDRESS_PREFIX, PQ_NETWORK, type PqIdentityProvider } from '@leofcoin/lib/pq'
import { assertChainId } from '@leofcoin/lib/chain-identity'

import {
  beaconEpochDigest,
  canonicalBeaconEpochConfig,
  type BeaconActivationVote,
  type BeaconEpochConfig
} from './beacon-epoch.js'

const encoder = new TextEncoder()
const decoder = new TextDecoder()
const PRIVATE_PREFIX = 'beacon/private/'
const PUBLIC_PREFIX = 'beacon/public/'

type Store = {
  delete(key: string): Promise<unknown>
  get(key: string): Promise<unknown>
  has(key: string): Promise<boolean>
  keys(): Promise<string[]>
  put(key: string, value: Uint8Array | string): Promise<unknown>
}

export type ActiveBeaconEpoch = {
  certificate: BeaconActivationVote[]
  config: BeaconEpochConfig
}

export type PrivateBeaconEpoch = {
  encryptionPrivateKey: string
  epoch: bigint
  secretShare: string
}

export type BeaconSealingCredential = ((bytes: Uint8Array) => Promise<Uint8Array>) |
  (PqIdentityProvider & { readonly chainId: string | undefined; deriveBeaconStorageKey(): Uint8Array | Promise<Uint8Array> })

type SealedRecord = {
  ciphertext: number[]
  nonce: number[]
  version: 1 | 2
}

const parse = (value: unknown) => {
  const bytes = value instanceof Uint8Array ? value : new Uint8Array(value as ArrayBuffer)
  return JSON.parse(decoder.decode(bytes))
}

const stringify = (value: unknown) =>
  encoder.encode(JSON.stringify(value, (_, item) => (typeof item === 'bigint' ? `${item}n` : item)))

const revive = (value: unknown): unknown => {
  if (Array.isArray(value)) return value.map(revive)
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, revive(item)]))
  }
  if (typeof value === 'string' && /^\d+n$/.test(value)) return BigInt(value.slice(0, -1))
  return value
}

const storageScope = (network: string, chainId?: string) => {
  if (typeof network !== 'string' || !/^[a-z0-9][a-z0-9:-]{0,79}$/.test(network))
    throw new Error('Invalid beacon storage network')
  return network === PQ_NETWORK ? `${network}/${assertChainId(chainId)}` : network
}

const storageKey = (prefix: string, scope: string, epoch: bigint) => `${prefix}${scope}/${epoch}`

const sealingContext = (network: string, validator: string) =>
  encoder.encode(`leofcoin-beacon-storage-v${network === PQ_NETWORK ? 2 : 1}:${network}:${validator}`)

const credentialScope = (network: string, validator: string, credential: BeaconSealingCredential) => {
  if (network !== PQ_NETWORK) return storageScope(network)
  if (!isPqIdentityProvider(credential) || credential.selectedAccount !== validator ||
    typeof credential.deriveBeaconStorageKey !== 'function')
    throw new Error('PQ beacon private storage requires the matching identity and a dedicated recoverable key')
  return storageScope(network, credential.chainId)
}

const sealingKey = async (network: string, validator: string, credential: BeaconSealingCredential) => {
  credentialScope(network, validator, credential)
  if (network === PQ_NETWORK && typeof credential !== 'function') {
    const key = await credential.deriveBeaconStorageKey()
    if (!(key instanceof Uint8Array) || key.length !== 32) {
      if (key instanceof Uint8Array) key.fill(0)
      throw new Error('PQ beacon storage key must contain 32 bytes')
    }
    return key
  }
  if (typeof credential !== 'function') throw new Error('Classical beacon storage requires a signer')
  const context = sealingContext(network, validator)
  const signature = await credential(sha256(context))
  return hkdf(sha256, signature, sha256(context), context, 32)
}

const aesKey = async (raw: Uint8Array, usage: KeyUsage) => {
  const copy = Uint8Array.from(raw)
  try { return await globalThis.crypto.subtle.importKey('raw', copy, { name: 'AES-GCM' }, false, [usage]) }
  finally { copy.fill(0); raw.fill(0) }
}

const validateCertificate = (config: BeaconEpochConfig, certificate: BeaconActivationVote[]) => {
  const digest = beaconEpochDigest(config)
  const voters = new Set<string>()
  for (const vote of certificate) {
    if (
      vote.epoch !== config.epoch ||
      vote.configDigest !== digest ||
      !config.validators.includes(vote.from) ||
      !vote.signature ||
      voters.has(vote.from)
    )
      throw new Error('invalid beacon epoch certificate')
    voters.add(vote.from)
  }
  if (voters.size < config.threshold) throw new Error('beacon epoch certificate is below threshold')
}

// This lifecycle and its certificates describe the classical BLS beacon only.
const assertClassicalBeacon = (config: BeaconEpochConfig, network?: string) => {
  if (network === PQ_NETWORK || config.validators.some((validator) => validator.startsWith(PQ_ADDRESS_PREFIX)))
    throw new Error('PQ beacon activation requires verified certificates and a post-quantum beacon')
}

const copyActiveBeaconEpoch = ({ config, certificate }: ActiveBeaconEpoch): ActiveBeaconEpoch => ({
  config: {
    epoch: config.epoch,
    threshold: config.threshold,
    validators: [...config.validators],
    dealers: config.dealers.map(({ validator, commitments }) => ({ validator, commitments: [...commitments] }))
  },
  certificate: certificate.map((vote) => ({ ...vote }))
})

export const persistPublicBeaconEpoch = async (store: Store, network: string, active: ActiveBeaconEpoch, chainId?: string) => {
  const scope = storageScope(network, chainId)
  if (network === PQ_NETWORK) throw new Error('PQ beacon activation requires verified certificates and a post-quantum beacon')
  const config = canonicalBeaconEpochConfig(active.config)
  assertClassicalBeacon(config, network)
  validateCertificate(config, active.certificate)
  await store.put(
    storageKey(PUBLIC_PREFIX, scope, config.epoch),
    stringify({ config, certificate: active.certificate })
  )
}

export const loadPublicBeaconEpoch = async (
  store: Store,
  network: string,
  epoch: bigint,
  chainId?: string
): Promise<ActiveBeaconEpoch | undefined> => {
  if (network === PQ_NETWORK) throw new Error('PQ beacon activation requires verified certificates and a post-quantum beacon')
  const key = storageKey(PUBLIC_PREFIX, storageScope(network, chainId), epoch)
  if (!(await store.has(key))) return undefined
  const active = revive(parse(await store.get(key))) as ActiveBeaconEpoch
  const config = canonicalBeaconEpochConfig(active.config)
  assertClassicalBeacon(config, network)
  validateCertificate(config, active.certificate)
  return { config, certificate: active.certificate }
}

export const persistPrivateBeaconEpoch = async (
  store: Store,
  network: string,
  validator: string,
  record: PrivateBeaconEpoch,
  credential: BeaconSealingCredential,
  randomNonce = () => globalThis.crypto.getRandomValues(new Uint8Array(12))
) => {
  const scope = credentialScope(network, validator, credential)
  const nonce = randomNonce()
  if (nonce.length !== 12) throw new Error('beacon storage nonce must contain 12 bytes')
  const context = sealingContext(network, validator)
  const key = await aesKey(await sealingKey(network, validator, credential), 'encrypt')
  const ciphertext = await globalThis.crypto.subtle.encrypt(
    { name: 'AES-GCM', iv: nonce, additionalData: context, tagLength: 128 },
    key,
    stringify(record)
  )
  const sealed: SealedRecord = { version: network === PQ_NETWORK ? 2 : 1, nonce: [...nonce], ciphertext: [...new Uint8Array(ciphertext)] }
  await store.put(storageKey(PRIVATE_PREFIX, scope, record.epoch), stringify(sealed))
}

export const loadPrivateBeaconEpoch = async (
  store: Store,
  network: string,
  validator: string,
  epoch: bigint,
  credential: BeaconSealingCredential
): Promise<PrivateBeaconEpoch | undefined> => {
  const storage = storageKey(PRIVATE_PREFIX, credentialScope(network, validator, credential), epoch)
  if (!(await store.has(storage))) return undefined
  const sealed = parse(await store.get(storage)) as SealedRecord
  if (sealed.version !== (network === PQ_NETWORK ? 2 : 1) || sealed.nonce.length !== 12 || sealed.ciphertext.length < 17) {
    throw new Error('invalid sealed beacon epoch record')
  }
  const context = sealingContext(network, validator)
  const key = await aesKey(await sealingKey(network, validator, credential), 'decrypt')
  const plaintext = await globalThis.crypto.subtle.decrypt(
    { name: 'AES-GCM', iv: new Uint8Array(sealed.nonce), additionalData: context, tagLength: 128 },
    key,
    new Uint8Array(sealed.ciphertext)
  )
  const record = revive(parse(new Uint8Array(plaintext))) as PrivateBeaconEpoch
  if (record.epoch !== epoch) throw new Error('sealed beacon epoch does not match its storage key')
  return record
}

export const clearBeaconEpochStorage = async (stores: Store[], network: string, chainId?: string) => {
  const scope = storageScope(network, chainId)
  for (const store of stores) {
    for (const key of await store.keys()) {
      if (key.startsWith(`${PRIVATE_PREFIX}${scope}/`) || key.startsWith(`${PUBLIC_PREFIX}${scope}/`)) {
        await store.delete(key)
      }
    }
  }
}

/** Height-driven lifecycle. Failed future ceremonies never replace the last active key. */
export class BeaconLifecycle {
  readonly epochLength: number
  readonly #network?: string
  #active?: ActiveBeaconEpoch
  #pending = new Map<bigint, ActiveBeaconEpoch>()

  constructor(epochLength: number, network?: string) {
    if (!Number.isSafeInteger(epochLength) || epochLength < 2)
      throw new RangeError('beacon epoch length must be at least 2')
    this.epochLength = epochLength
    this.#network = network
  }

  epochAtHeight(height: number): bigint {
    if (!Number.isSafeInteger(height) || height < 0) throw new RangeError('invalid block height')
    return BigInt(Math.floor(height / this.epochLength))
  }

  ceremonyEpoch(height: number): bigint {
    return this.epochAtHeight(height) + 1n
  }

  stage(active: ActiveBeaconEpoch) {
    const config = canonicalBeaconEpochConfig(active.config)
    assertClassicalBeacon(config, this.#network)
    validateCertificate(config, active.certificate)
    this.#pending.set(config.epoch, copyActiveBeaconEpoch({ config, certificate: active.certificate }))
  }

  restore(active: ActiveBeaconEpoch) {
    const config = canonicalBeaconEpochConfig(active.config)
    assertClassicalBeacon(config, this.#network)
    validateCertificate(config, active.certificate)
    this.#active = copyActiveBeaconEpoch({ config, certificate: active.certificate })
  }

  advance(height: number): ActiveBeaconEpoch | undefined {
    const epoch = this.epochAtHeight(height)
    const pending = this.#pending.get(epoch)
    if (pending) {
      this.#active = pending
      this.#pending.delete(epoch)
    }
    return this.#active && copyActiveBeaconEpoch(this.#active)
  }

  get active(): ActiveBeaconEpoch | undefined {
    return this.#active && copyActiveBeaconEpoch(this.#active)
  }
}

const storedEpochs = async (store: Store, prefix: string, scope: string): Promise<bigint[]> => {
  const scoped = `${prefix}${scope}/`
  return (await store.keys())
    .filter((key) => key.startsWith(scoped))
    .map((key) => key.slice(scoped.length))
    .filter((epoch) => /^\d+$/.test(epoch))
    .map(BigInt)
    .sort((left, right) => (left > right ? -1 : left < right ? 1 : 0))
}

export const restoreBeaconLifecycle = async (
  publicStore: Store,
  privateStore: Store,
  network: string,
  validator: string,
  height: number,
  epochLength: number,
  credential: BeaconSealingCredential
): Promise<{ lifecycle: BeaconLifecycle; privateEpoch?: PrivateBeaconEpoch }> => {
  const scope = credentialScope(network, validator, credential)
  if (network === PQ_NETWORK) throw new Error('PQ beacon activation requires verified certificates and a post-quantum beacon')
  const lifecycle = new BeaconLifecycle(epochLength, network)
  const currentEpoch = lifecycle.epochAtHeight(height)
  const epochs = await storedEpochs(publicStore, PUBLIC_PREFIX, scope)
  const activeEpoch = epochs.find((epoch) => epoch <= currentEpoch)
  if (activeEpoch === undefined) return { lifecycle }

  const active = await loadPublicBeaconEpoch(publicStore, network, activeEpoch,
    network === PQ_NETWORK && typeof credential !== 'function' ? credential.chainId : undefined)
  if (!active) throw new Error('beacon public epoch disappeared during restore')
  lifecycle.restore(active)
  const privateEpoch = await loadPrivateBeaconEpoch(privateStore, network, validator, activeEpoch, credential)
  return privateEpoch ? { lifecycle, privateEpoch } : { lifecycle }
}
