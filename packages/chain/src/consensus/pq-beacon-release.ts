/**
 * Test-only public release-certificate verifier for a candidate PQ beacon.
 * Inspired by Silk, Hou et al., ePrint 2026/2021, section V-C, equation (10).
 * Leofcoin's experimental v1 bytes use ML-DSA-87 and are NOT Silk wire format.
 * A valid release certificate attests that a quorum signed an output; it does
 * not prove that the output was generated unpredictably, nor finalize a block.
 * Retain 64-byte tau/output material from the candidate SHA-512 beacon; the
 * existing PqIdentity only signs 32-byte digests, so this release encoding
 * still inherits SHA-256 prehash limitations and claims no ML-DSA-87 system
 * category or production readiness.
 * This module is deliberately not exported or wired into the live chain.
 */
import { sha256 } from '@noble/hashes/sha2.js'
import { bytesToHex, hexToBytes } from '@noble/hashes/utils.js'
import { PQ_NETWORK, PQ_SIGNATURE_BYTES, pqPublicKey, verifyPqDigest } from '@leofcoin/lib/pq'

export const PQ_BEACON_RELEASE_SCHEMA = 'leofcoin:pq-beacon-release:v1'
export const PQ_BEACON_MAX_COMMITTEE = 128
const COMMITTEE_DOMAIN = 'leofcoin:pq-beacon-committee:v1'
const encoder = new TextEncoder()
const UINT64_MAX = (1n << 64n) - 1n

/**
 * All of this context MUST come from independently finalized local ledger
 * state / epoch agreement, never from the proof received from a remote peer.
 * The committee is the canonical snapshot, sorted by full PQ address. `tau`
 * binds the independently finalized common set of certified dealer transcripts.
 */
export type PqBeaconReleaseContext = Readonly<{
  network: typeof PQ_NETWORK
  chainId: string
  sessionId: string
  epoch: string
  round: string
  batchSize: number
  tau: string
  committee: readonly string[]
}>

export type PqBeaconRelease = Readonly<{ validator: string; signature: string }>
export type PqBeaconReleaseCertificate = Readonly<{
  schema: typeof PQ_BEACON_RELEASE_SCHEMA
  network: typeof PQ_NETWORK
  chainId: string
  sessionId: string
  epoch: string
  round: string
  tau: string
  output: string
  releases: readonly PqBeaconRelease[]
}>

const hex32 = (value: unknown): value is string =>
  typeof value === 'string' && value.length === 64 && /^[0-9a-f]{64}$/.test(value)
const hex64 = (value: unknown): value is string =>
  typeof value === 'string' && value.length === 128 && /^[0-9a-f]{128}$/.test(value)
const chainId = (value: unknown): value is string =>
  typeof value === 'string' && value.length === 68 && /^lfc:[0-9a-f]{64}$/.test(value)
// JSON decimal strings avoid number rounding; bound length before parsing.
const positiveUint64 = (value: unknown): bigint | undefined => {
  if (typeof value !== 'string' || value.length > 20 || !/^[1-9][0-9]*$/.test(value)) return undefined
  const integer = BigInt(value)
  return integer <= UINT64_MAX && integer.toString() === value ? integer : undefined
}
const exactObject = (value: unknown, fields: readonly string[]): value is Record<string, unknown> => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const prototype = Object.getPrototypeOf(value)
  if (prototype !== Object.prototype && prototype !== null) return false
  const keys = Object.keys(value)
  return keys.length === fields.length && fields.every(field => Object.hasOwn(value, field))
}
const canonicalHash = (value: unknown): Uint8Array => sha256(encoder.encode(JSON.stringify(value)))

const checkedContext = (context: PqBeaconReleaseContext) => {
  if (!exactObject(context, ['network', 'chainId', 'sessionId', 'epoch', 'round', 'batchSize', 'tau', 'committee']) ||
    context.network !== PQ_NETWORK || !chainId(context.chainId) || !hex32(context.sessionId) || !hex64(context.tau) ||
    !Number.isSafeInteger(context.batchSize) || context.batchSize < 1 || context.batchSize > 0xffffffff ||
    !Array.isArray(context.committee) || context.committee.length < 4 || context.committee.length > PQ_BEACON_MAX_COMMITTEE) {
    throw new Error('Invalid independently finalized PQ beacon context')
  }
  const epoch = positiveUint64(context.epoch), round = positiveUint64(context.round)
  if (epoch === undefined || round === undefined || (round - 1n) / BigInt(context.batchSize) + 1n !== epoch) {
    throw new Error('Invalid PQ beacon round/epoch')
  }
  let previous: string | undefined
  for (const address of context.committee) {
    pqPublicKey(address) // canonical full ML-DSA-87 public key, not classical address or payment alias
    if (previous !== undefined && previous >= address) throw new Error('Committee must be sorted and unique')
    previous = address
  }
  const committeeHash = bytesToHex(canonicalHash([COMMITTEE_DOMAIN, context.network, context.chainId,
    context.sessionId, String(context.batchSize), context.committee]))
  const faults = Math.floor((context.committee.length - 1) / 3)
  return { committeeHash, quorum: context.committee.length - faults }
}

/**
 * Canonical digest for the public evidence only; NOT permission to sign.
 * A future signer must first verify local reconstruction and durably reserve
 * one output per round, including after process restart. No signing API here.
 */
export function pqBeaconReleaseDigest(context: PqBeaconReleaseContext, output: string): Uint8Array {
  if (!hex64(output)) throw new Error('Invalid PQ beacon output')
  const { committeeHash } = checkedContext(context)
  return releaseDigest(context, output, committeeHash)
}

const releaseDigest = (context: PqBeaconReleaseContext, output: string, committeeHash: string): Uint8Array =>
  canonicalHash([PQ_BEACON_RELEASE_SCHEMA, context.network, context.chainId, context.sessionId, committeeHash,
    String(context.batchSize), context.epoch, context.round, context.tau, output])

/**
 * Verify an exact, bounded quorum of matching ML-DSA-87 release signatures
 * against independently supplied trusted context. Returns only an attestation
 * result, never randomness. The caller must enforce replay/finality state and
 * bound byte length before parsing an untrusted JSON document.
 */
export function verifyPqBeaconReleaseCertificate(context: PqBeaconReleaseContext, certificate: unknown): boolean {
  try {
    const { committeeHash, quorum } = checkedContext(context)
    if (!exactObject(certificate, ['schema', 'network', 'chainId', 'sessionId', 'epoch', 'round', 'tau', 'output', 'releases']) ||
      certificate.schema !== PQ_BEACON_RELEASE_SCHEMA || certificate.network !== context.network ||
      certificate.chainId !== context.chainId || certificate.sessionId !== context.sessionId ||
      certificate.epoch !== context.epoch || certificate.round !== context.round || certificate.tau !== context.tau ||
      !hex64(certificate.output) || !Array.isArray(certificate.releases) || certificate.releases.length !== quorum) return false
    const committee = new Set(context.committee)
    let previous: string | undefined
    // Validate all structure before expensive signature verification. Sorted
    // strict member order enforces uniqueness and canonical release encoding.
    for (const release of certificate.releases) {
      if (!exactObject(release, ['validator', 'signature']) || typeof release.validator !== 'string' ||
        !committee.has(release.validator) || (previous !== undefined && previous >= release.validator) ||
        typeof release.signature !== 'string' || release.signature.length !== PQ_SIGNATURE_BYTES * 2 ||
        !/^[0-9a-f]+$/.test(release.signature)) return false
      previous = release.validator
    }
    const digest = releaseDigest(context, certificate.output, committeeHash)
    for (const release of certificate.releases as PqBeaconRelease[]) {
      if (!verifyPqDigest(release.validator, hexToBytes(release.signature), digest, context.chainId)) return false
    }
    return true
  } catch { return false }
}
