/** Explicit offline H3 research namespace. No live runtime selection. */
import { encodeValue } from '@leofcoin/binary'
import { sha3_512 } from '@noble/hashes/sha3.js'
import { bytesToHex } from '@noble/hashes/utils.js'

export const PQ_H3_PROFILE = 'leofcoin:research:pq-h3:sha3-512:account-sha3-384:ml-dsa87-pure:v1'
export const PQ_H3_NETWORK = 'leofcoin:pq-research-h3'
export const PQ_H3_VERSION = 'research-pqh3-v1'
export const PQ_H3_ID_PREFIX = 'lfc-pq-research-h3:'
export const PQ_H3_MAX_CONTENT_BYTES = 1024 * 1024
export const PQ_H3_MAX_BUNDLE_BYTES = 4 * 1024 * 1024
const kinds = ['contract', 'chain', 'transaction', 'block'] as const
export type PqH3Kind = typeof kinds[number]

export function assertPqH3Id(value: unknown, kind: PqH3Kind): string {
  if (!kinds.includes(kind)) throw new TypeError('Invalid H3 ID kind')
  const prefix = PQ_H3_ID_PREFIX + kind + ':'
  if (typeof value !== 'string' || value.length !== prefix.length + 128 ||
    !value.startsWith(prefix) || !/^[0-9a-f]{128}$/.test(value.slice(prefix.length)))
    throw new TypeError('Mixed or invalid H3 ' + kind + ' ID')
  return value
}

/** Full bytes, canonical scope and domain. Never hash an old digest as content. */
export function createPqH3ContentPreimage(kind: PqH3Kind, bytes: Uint8Array, chainId?: string): Uint8Array {
  if (!kinds.includes(kind)) throw new TypeError('Invalid H3 content kind')
  const scoped = kind === 'block' || kind === 'transaction'
  if (scoped) assertPqH3Id(chainId, 'chain')
  else if (chainId !== undefined) throw new TypeError('Unexpected H3 chain scope')
  if (!(bytes instanceof Uint8Array) || bytes.length < 1 || bytes.length > PQ_H3_MAX_CONTENT_BYTES)
    throw new TypeError('Invalid bounded H3 content')
  return encodeValue([PQ_H3_PROFILE, 'content:' + kind, scoped ? chainId : '', Uint8Array.from(bytes)], {
    maxBytes: PQ_H3_MAX_BUNDLE_BYTES
  })
}

export function pqH3ContentId(kind: PqH3Kind, bytes: Uint8Array, chainId?: string): string {
  return PQ_H3_ID_PREFIX + kind + ':' + bytesToHex(sha3_512(createPqH3ContentPreimage(kind, bytes, chainId)))
}

export const PQ_H3_SCHEME = 'ML-DSA-87:pure:h3-research:v1'
export const PQ_H3_MAX_TRANSACTION_BYTES = 16 * 1024
export const PQ_H3_MAX_BLOCK_TRANSACTIONS = 8
const signaturePurposes = ['transaction','producer','proposal','prevote','precommit','round-proposal','checkpoint','payment-channel'] as const
export type PqH3SignaturePurpose = typeof signaturePurposes[number]

/** Full pure ML-DSA message preimage; caller validates the inner message. */
export function createPqH3SignaturePreimage(purpose: PqH3SignaturePurpose, chainId: string,
  bytes: Uint8Array, validatorContract?: string): Uint8Array {
  if (!signaturePurposes.includes(purpose)) throw new TypeError('Invalid H3 signature purpose')
  assertPqH3Id(chainId,'chain')
  const consensus=purpose==='proposal'||purpose==='prevote'||purpose==='precommit'||purpose==='round-proposal'||purpose==='checkpoint'
  if (consensus) assertPqH3Id(validatorContract,'contract')
  else if (validatorContract!==undefined) throw new TypeError('Unexpected H3 validator scope')
  if (!(bytes instanceof Uint8Array)||!bytes.length||bytes.length>PQ_H3_MAX_CONTENT_BYTES)
    throw new TypeError('Invalid bounded H3 signature preimage')
  return encodeValue([PQ_H3_PROFILE,'signature:'+purpose,chainId,consensus?validatorContract:'',Uint8Array.from(bytes)],{
    maxBytes:PQ_H3_MAX_BUNDLE_BYTES
  })
}
export function pqH3SignatureContext(chainId: string): Uint8Array {
  assertPqH3Id(chainId,'chain')
  const result=new TextEncoder().encode('Leofcoin:research:h3:ML-DSA-87:pure:v1:'+chainId)
  if(result.length>255)throw new TypeError('Invalid H3 signature context length')
  return result
}

/** Implementation-representable height, not a testnet lifetime/quota. The same
 * canonical uint64 signed block coordinates and chain IDs remain unchanged. */
export const PQ_H3_HEIGHT_LIMIT = BigInt(Number.MAX_SAFE_INTEGER)
