/** Explicit offline H2 research namespace. No live runtime selection. */
import { encodeValue } from '@leofcoin/binary'
import { sha3_512 } from '@noble/hashes/sha3.js'
import { bytesToHex } from '@noble/hashes/utils.js'

export const PQ_H2_PROFILE = 'leofcoin:research:pq-hash-profile:sha3-512:ml-dsa87-pure:v1'
export const PQ_H2_NETWORK = 'leofcoin:pq-research-h2'
export const PQ_H2_VERSION = 'research-pqh2-v1'
export const PQ_H2_ID_PREFIX = 'lfc-pq-research-h2:'
export const PQ_H2_MAX_CONTENT_BYTES = 1024 * 1024
export const PQ_H2_MAX_BUNDLE_BYTES = 4 * 1024 * 1024
const kinds = ['contract', 'chain', 'transaction', 'block'] as const
export type PqH2Kind = typeof kinds[number]

export function assertPqH2Id(value: unknown, kind: PqH2Kind): string {
  if (!kinds.includes(kind)) throw new TypeError('Invalid H2 ID kind')
  const prefix = PQ_H2_ID_PREFIX + kind + ':'
  if (typeof value !== 'string' || value.length !== prefix.length + 128 ||
    !value.startsWith(prefix) || !/^[0-9a-f]{128}$/.test(value.slice(prefix.length)))
    throw new TypeError('Mixed or invalid H2 ' + kind + ' ID')
  return value
}

/** Full bytes, canonical scope and domain. Never hash an old digest as content. */
export function createPqH2ContentPreimage(kind: PqH2Kind, bytes: Uint8Array, chainId?: string): Uint8Array {
  if (!kinds.includes(kind)) throw new TypeError('Invalid H2 content kind')
  const scoped = kind === 'block' || kind === 'transaction'
  if (scoped) assertPqH2Id(chainId, 'chain')
  else if (chainId !== undefined) throw new TypeError('Unexpected H2 chain scope')
  if (!(bytes instanceof Uint8Array) || bytes.length < 1 || bytes.length > PQ_H2_MAX_CONTENT_BYTES)
    throw new TypeError('Invalid bounded H2 content')
  return encodeValue([PQ_H2_PROFILE, 'content:' + kind, scoped ? chainId : '', Uint8Array.from(bytes)], {
    maxBytes: PQ_H2_MAX_BUNDLE_BYTES
  })
}

export function pqH2ContentId(kind: PqH2Kind, bytes: Uint8Array, chainId?: string): string {
  return PQ_H2_ID_PREFIX + kind + ':' + bytesToHex(sha3_512(createPqH2ContentPreimage(kind, bytes, chainId)))
}

export const PQ_H2_SCHEME = 'ML-DSA-87:pure:h2-research:v1'
export const PQ_H2_MAX_TRANSACTION_BYTES = 32 * 1024
const signaturePurposes = ['transaction','producer','proposal','prevote','precommit','round-proposal'] as const
export type PqH2SignaturePurpose = typeof signaturePurposes[number]

/** Full pure ML-DSA message preimage; caller validates the inner message. */
export function createPqH2SignaturePreimage(purpose: PqH2SignaturePurpose, chainId: string,
  bytes: Uint8Array, validatorContract?: string): Uint8Array {
  if (!signaturePurposes.includes(purpose)) throw new TypeError('Invalid H2 signature purpose')
  assertPqH2Id(chainId,'chain')
  const consensus=purpose==='proposal'||purpose==='prevote'||purpose==='precommit'||purpose==='round-proposal'
  if (consensus) assertPqH2Id(validatorContract,'contract')
  else if (validatorContract!==undefined) throw new TypeError('Unexpected H2 validator scope')
  if (!(bytes instanceof Uint8Array)||!bytes.length||bytes.length>PQ_H2_MAX_CONTENT_BYTES)
    throw new TypeError('Invalid bounded H2 signature preimage')
  return encodeValue([PQ_H2_PROFILE,'signature:'+purpose,chainId,consensus?validatorContract:'',Uint8Array.from(bytes)],{
    maxBytes:PQ_H2_MAX_BUNDLE_BYTES
  })
}
export function pqH2SignatureContext(chainId: string): Uint8Array {
  assertPqH2Id(chainId,'chain')
  const result=new TextEncoder().encode('Leofcoin:research:h2:ML-DSA-87:pure:v1:'+chainId)
  if(result.length>255)throw new TypeError('Invalid H2 signature context length')
  return result
}
