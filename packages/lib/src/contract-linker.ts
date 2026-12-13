import { parse } from 'acorn'
import { ContractMessage } from '@leofcoin/messages'
import bytecodes from './bytecodes.json' with { type: 'json' }
import { encodeLinkedSource, libraryHash, linkedParts, resolveContractSource } from './genesis-libraries.js'
import type { PqGenesis } from './pq-genesis.js'

const utf8 = new TextEncoder()
const decode = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })
export type ContractProject = { code: string; modules?: Record<string, string> }
export type LibraryTable = Readonly<Record<string, string>>
export { libraryHash, linkedParts, resolveContractSource }

function standardClasses(genesis: PqGenesis) {
  const sources = new Map<string, string>()
  for (const code of Object.values(genesis.libraries)) {
    const node = parse(code, { ecmaVersion: 2022 }).body[0]
    if (node.type !== 'ClassDeclaration' || !node.id) throw new Error('Invalid standard class')
    sources.set(node.id.name, code)
  }
  const native = decode.decode(new ContractMessage(bytecodes.nativeToken).decoded.contract)
  const token = parse(native, { ecmaVersion: 2022, allowReturnOutsideFunction: true })
    .body.find(node => node.type === 'ClassDeclaration' && node.id?.name === 'Token')
  if (!token) throw new Error('Missing standard Token')
  sources.set('Token', native.slice(token.start, token.end))
  return sources
}

function relativePath(parent: string, specifier: string) {
  if (!specifier.startsWith('./') && !specifier.startsWith('../')) throw new Error('Provide relative imports or @leofcoin/standards')
  const parts = parent.split('/').slice(0, -1)
  for (const part of specifier.split('/')) {
    if (part === '.') continue
    if (part === '..') {
      if (!parts.pop()) throw new Error('Import outside contract project')
    } else if (!part || !/^[\w.-]+$/.test(part)) throw new Error('Invalid contract module path')
    else parts.push(part)
  }
  return parts.join('/')
}

// Static ES modules only. Never run package hooks or evaluate a project to discover imports.
export function compileContract(genesis: PqGenesis, input: ContractProject | string | Uint8Array) {
  const project: ContractProject = typeof input === 'string' ? { code: input } : input instanceof Uint8Array ? { code: decode.decode(input) } : input
  const dependencies = new Map<string, string>()
  const visiting = new Set<string>()
  const exportsByPath = new Map<string, Map<string, string>>()
  const standards = standardClasses(genesis)
  const parents = new Map([['Token', 'Roles'], ['Roles', 'Meta'], ['TokenReceiver', 'PublicVoting'], ['PublicVoting', 'Meta']])
  function standard(name: string) {
    const code = standards.get(name)
    if (!code) throw new Error('Unknown standard: ' + name)
    const parent = parents.get(name)
    if (parent) standard(parent)
    dependencies.set('@' + name, code)
  }
  function visit(path: string, code: string) {
    if (visiting.has(path)) throw new Error('Circular contract import: ' + path)
    if (visiting.size > 32 || dependencies.size > 32 || typeof code !== 'string' || code.length > 65536)
      throw new Error('Invalid or oversized contract module')
    visiting.add(path)
    const root = path === ''
    const ast = parse(code, { ecmaVersion: 2022, sourceType: 'module', allowReturnOutsideFunction: root })
    const exported = new Map<string, string>()
    const statements: string[] = []
    for (const node of ast.body) {
      if (node.type === 'ImportDeclaration') {
        const spec = String(node.source.value)
        if (!node.specifiers.length) throw new Error('Side-effect imports are not supported')
        let names: Map<string, string> | undefined
        if (spec !== '@leofcoin/standards') {
          const key = relativePath(path, spec)
          const modules = project.modules ?? {}
          if (!Object.hasOwn(modules, key)) throw new Error('Missing contract module: ' + key)
          if (!exportsByPath.has(key)) visit(key, modules[key])
          names = exportsByPath.get(key)!
        }
        for (const binding of node.specifiers) {
          if (binding.type === 'ImportNamespaceSpecifier') throw new Error('Namespace imports are not supported')
          const name = binding.type === 'ImportDefaultSpecifier' ? 'default'
            : binding.imported.type === 'Identifier' ? binding.imported.name : String(binding.imported.value)
          if (names && names.get(name) !== binding.local.name || !names && name !== binding.local.name)
            throw new Error('Missing export or unsupported import alias: ' + name)
          if (!names) standard(name)
        }
        continue
      }
      if (node.type === 'ExportAllDeclaration') throw new Error('Re-exports are not supported')
      if (node.type === 'ExportNamedDeclaration' || node.type === 'ExportDefaultDeclaration') {
        const declaration = node.declaration
        const names: string[] = []
        if (declaration?.type === 'VariableDeclaration') {
          for (const binding of declaration.declarations) {
            if (binding.id.type !== 'Identifier') throw new Error('Expected named library export')
            names.push(binding.id.name)
          }
        } else if ((declaration?.type === 'ClassDeclaration' || declaration?.type === 'FunctionDeclaration') && declaration.id)
          names.push(declaration.id.name)
        else throw new Error('Expected named class, function or variable declaration')
        for (const name of names) exported.set(node.type === 'ExportDefaultDeclaration' ? 'default' : name, name)
        statements.push(code.slice(declaration.start, declaration.end))
      } else statements.push(code.slice(node.start, node.end))
    }
    visiting.delete(path)
    const source = statements.join('\n;\n') + '\n;\n'
    if (root) {
      if (exported.has('default')) return source + 'return ' + exported.get('default')
      if (ast.body.at(-1)?.type !== 'ReturnStatement') throw new Error('Expected a default contract export or return')
      return source
    }
    exportsByPath.set(path, exported)
    dependencies.set(path, source)
    return ''
  }
  const body = visit('', project.code)
  const libraries: Record<string, string> = {}
  const contract = encodeLinkedSource(body, Array.from(new Set(dependencies.values())), libraries)
  parse(resolveContractSource(contract, libraries), { ecmaVersion: 2022, allowReturnOutsideFunction: true })
  return { contract, libraries }
}

export function prepareLibraries(contract: Uint8Array, available: LibraryTable, supplied: LibraryTable) {
  return linkedParts(contract).hashes.filter(hash => !Object.hasOwn(available, hash)).map(hash => {
    const source = supplied[hash]
    if (!source || libraryHash(source) !== hash) throw new Error('Missing contract library: ' + hash)
    return utf8.encode(source)
  })
}

// The signed params bind the address, code, arguments and exactly the missing
// libraries in reference order. Availability comes from the parent state only.
export async function verifyDeployment(sender: string, params: unknown[], available: LibraryTable) {
  const [address, contract, constructorParameters, additions] = params
  if (params.length !== 4 || typeof address !== 'string' || !(contract instanceof Uint8Array) ||
    !Array.isArray(constructorParameters) || !Array.isArray(additions)) throw new Error('Invalid linked deployment')
  const { hashes } = linkedParts(contract)
  const missing = hashes.filter(hash => !Object.hasOwn(available, hash))
  if (missing.length !== additions.length) throw new Error('Missing or redundant deployment libraries')
  const libraries: Record<string, string> = {}
  for (const [i, hash] of missing.entries()) {
    const bytes = additions[i]
    if (!(bytes instanceof Uint8Array) || !bytes.length) throw new Error('Invalid deployment library')
    const code = decode.decode(bytes)
    if (libraryHash(code) !== hash) throw new Error('Deployment library hash mismatch')
    libraries[hash] = code
  }
  const message = new ContractMessage({ creator: sender, contract, constructorParameters })
  if (await message.hash() !== address) throw new Error('Deployment address mismatch')
  const source = resolveContractSource(contract, { ...available, ...libraries })
  return { message, address, libraries, source }
}
