import { parse } from 'acorn'
import { sha256 } from '@noble/hashes/sha2.js'
import { bytesToHex } from '@noble/hashes/utils.js'
import type { GenesisSources } from './genesis-contracts.js'

const utf8 = new TextEncoder()
const decode = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })
const header = utf8.encode('LFC-LIB3')
const policies = ['immutable', 'owner', 'governance'] as const
export type UpgradePolicy = typeof policies[number]
const digestSize = 32
export type GenesisLibraries = Readonly<Record<string, string>>

// The reviewed Token bundle contains two inlined arrow calls. Lift the actual
// functions, not copies of their implementations maintained in this package.
function splitToken(code: string, dependencies: string[]) {
  for (const [field, name] of [['balances', 'restoreBalances'], ['approvals', 'restoreApprovals']]) {
    const marker = '(' + field + '=>{'
    const start = code.indexOf(marker)
    const end = code.indexOf(')(state.' + field + ')', start)
    if (start < 0 || start !== code.lastIndexOf(marker) || end < 0)
      throw new Error('Unexpected Token helper: ' + name)
    dependencies.push('const ' + name + '=' + code.slice(start + 1, end) + ';')
    code = code.slice(0, start) + name + code.slice(end + 1)
  }
  return code
}

export function linkGenesisSources(sources: GenesisSources) {
  const libraries: Record<string, string> = {}
  function link(bytes: Uint8Array) {
    const source = decode.decode(bytes)
    const { body } = parse(source, { ecmaVersion: 2022, allowReturnOutsideFunction: true })
    const contract = body.at(-2), result = body.at(-1)
    if (contract?.type !== 'ClassDeclaration' || !contract.id || result?.type !== 'ReturnStatement' ||
        result.argument?.type !== 'Identifier' || result.argument.name !== contract.id.name)
      throw new Error('Expected reviewed genesis contract and return')
    const dependencies: string[] = []
    for (const node of body.slice(0, -2)) {
      if (node.type !== 'ClassDeclaration' && node.type !== 'FunctionDeclaration' && node.type !== 'VariableDeclaration')
        throw new Error('Unexpected genesis library declaration')
      let code = source.slice(node.start, node.end)
      if (node.type === 'ClassDeclaration' && node.id?.name === 'Token') code = splitToken(code, dependencies)
      dependencies.push(code)
    }
    return encodeLinkedSource(source.slice(contract.start), dependencies, libraries, 'governance')
  }
  const linked: GenesisSources = {
    nativeToken: link(sources.nativeToken), validators: link(sources.validators),
    contractFactory: link(sources.contractFactory), nameService: link(sources.nameService)
  }
  if (sources.dexFactory) linked.dexFactory = link(sources.dexFactory)
  return { sources: linked, libraries: Object.freeze(libraries) }
}

export const libraryHash = (code: string) => bytesToHex(sha256(utf8.encode(code)))

export function encodeLinkedSource(source: string, dependencies: string[], libraries: Record<string, string>, policy: UpgradePolicy) {
  const mode = policies.indexOf(policy)
  if (mode < 0) throw new Error('Invalid contract upgrade policy')
  if (!source || dependencies.length > 32) throw new Error('Invalid linked contract size or dependency count')
  const body = utf8.encode(source)
  const result = new Uint8Array(header.length + 2 + dependencies.length * digestSize + body.length)
  result.set(header)
  result[header.length] = mode
  result[header.length + 1] = dependencies.length
  let offset = header.length + 2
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
  const policy = policies[bytes[header.length]]
  const count = bytes[header.length + 1]
  let offset = header.length + 2
  if (!policy || !header.every((byte, i) => bytes[i] === byte) || count > 32 || bytes.length <= offset + count * digestSize)
    throw new Error('Invalid contract library header')
  const hashes: string[] = []
  for (let i = 0; i < count; i++) {
    hashes.push(bytesToHex(bytes.subarray(offset, offset + digestSize)))
    offset += digestSize
  }
  if (new Set(hashes).size !== count) throw new Error('Duplicate contract library')
  return { policy, hashes, body: decode.decode(bytes.subarray(offset)) }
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
