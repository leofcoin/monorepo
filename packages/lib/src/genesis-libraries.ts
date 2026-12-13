import { sha256 } from '@noble/hashes/sha2.js'
import { bytesToHex } from '@noble/hashes/utils.js'
import type { GenesisSources } from './genesis-contracts.js'

const utf8 = new TextEncoder()
const decode = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })
const header = utf8.encode('LFC-LIB2')
const digestSize = 32
export type GenesisLibraries = Readonly<Record<string, string>>

// Split only the reviewed, bundled sources, never caller-provided JavaScript.
// Keep the original bytes and declaration order, including whitespace.
export function linkGenesisSources(sources: GenesisSources) {
  const factory = decode.decode(sources.contractFactory)
  const validators = decode.decode(sources.validators)
  const before = (source: string, marker: string) => {
    const end = source.indexOf(marker)
    if (end <= 0 || end !== source.lastIndexOf(marker)) throw new Error('Unexpected genesis library boundary: ' + marker)
    return source.slice(0, end)
  }
  const meta = before(validators, 'class Roles extends Meta{')
  const roles = before(validators, 'class Validators extends Roles{').slice(meta.length)
  const token = before(decode.decode(sources.nativeToken), 'const MONETARY_POLICY_AUTHORITY=').slice(meta.length + roles.length)
  const voting = before(factory, 'class TokenReceiver extends PublicVoting{').slice(meta.length)
  const receiver = before(factory, 'class Factory extends TokenReceiver{').slice(meta.length + voting.length)
  const libraries: Record<string, string> = {}
  const link = (bytes: Uint8Array, dependencies: string[]) => {
    const source = decode.decode(bytes)
    const prefix = dependencies.join('')
    if (!source.startsWith(prefix) || source.length === prefix.length)
      throw new Error('Genesis library differs between contracts')
    return encodeLinkedSource(source.slice(prefix.length), dependencies, libraries)
  }
  const linked: GenesisSources = {
    nativeToken: link(sources.nativeToken, [meta, roles, token]),
    validators: link(sources.validators, [meta, roles]),
    contractFactory: link(sources.contractFactory, [meta, voting, receiver]),
    nameService: link(sources.nameService, [meta, voting, receiver])
  }
  if (sources.dexFactory) linked.dexFactory = link(sources.dexFactory, [meta])
  return { sources: linked, libraries: Object.freeze(libraries) }
}

export const libraryHash = (code: string) => bytesToHex(sha256(utf8.encode(code)))

export function encodeLinkedSource(source: string, dependencies: string[], libraries: Record<string, string>) {
  if (!source || dependencies.length > 32) throw new Error('Invalid linked contract size or dependency count')
  const body = utf8.encode(source)
  const result = new Uint8Array(header.length + 1 + dependencies.length * digestSize + body.length)
  result.set(header)
  result[header.length] = dependencies.length
  let offset = header.length + 1
  for (const dependency of dependencies) {
    const digest = sha256(utf8.encode(dependency))
    libraries[bytesToHex(digest)] = dependency
    result.set(digest, offset)
    offset += digestSize
  }
  result.set(body, offset)
  return result
}

export function linkedParts(bytes: Uint8Array) {
  const count = bytes[header.length]
  let offset = header.length + 1
  if (!header.every((byte, i) => bytes[i] === byte) || count > 32 || bytes.length <= offset + count * digestSize)
    throw new Error('Invalid contract library header')
  const hashes: string[] = []
  for (let i = 0; i < count; i++) {
    hashes.push(bytesToHex(bytes.subarray(offset, offset + digestSize)))
    offset += digestSize
  }
  if (new Set(hashes).size !== count) throw new Error('Duplicate contract library')
  return { hashes, body: decode.decode(bytes.subarray(offset)) }
}

export function resolveContractSource(bytes: Uint8Array, libraries: GenesisLibraries): string {
  const { hashes, body } = linkedParts(bytes)
  let source = ''
  for (const hash of hashes) {
    const code = libraries[hash]
    if (!code || libraryHash(code) !== hash) throw new Error('Invalid contract library: ' + hash)
    source += code
    if (source.length > 65536) throw new Error('Expanded contract exceeds limit')
  }
  if (utf8.encode(source + body).length > 65536) throw new Error('Expanded contract exceeds limit')
  return source + body
}
