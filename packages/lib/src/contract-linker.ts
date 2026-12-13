import { parse } from 'acorn'
import { ContractMessage } from '@leofcoin/messages'
import { encodeLinkedSource, libraryHash, linkedParts, resolveContractSource } from './genesis-libraries.js'
import type { PqGenesis } from './pq-genesis.js'
import sources from './reviewed-standards.js'

const utf8 = new TextEncoder()
const decode = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })
import type { UpgradePolicy } from './genesis-libraries.js'
export type { UpgradePolicy }
export * from './contract-governance.js'
export type ContractProject = { code: string; modules?: Record<string, string>; policy?: UpgradePolicy }
export type LibraryTable = Readonly<Record<string, string>>
export { libraryHash, linkedParts, resolveContractSource }

type Unit = { name: string; code: string; references: Set<string> }
const options = { ecmaVersion: 2022, allowReturnOutsideFunction: true } as const

// Conservatively follow identifiers, excluding literal keys and member names.
// The linked format has a single lexical scope; ambiguous declarations fail.
function references(root: unknown) {
  const names = new Set<string>()
  function visit(value: unknown) {
    if (!value || typeof value !== 'object') return
    const node = value as Record<string, unknown>
    if (node.type === 'ImportExpression') throw new Error('Dynamic imports are not supported')
    if (node.type === 'Identifier') names.add(String(node.name))
    for (const [key, child] of Object.entries(node)) {
      if (!node.computed && (key === 'property' || key === 'key')) continue
      visit(child)
    }
  }
  visit(root)
  return names
}

function declaration(node: ReturnType<typeof parse>['body'][number], code: string): Unit {
  const id = node.type === 'ClassDeclaration' || node.type === 'FunctionDeclaration' ? node.id
    : node.type === 'VariableDeclaration' && node.kind === 'const' && node.declarations.length === 1
      ? node.declarations[0].id : undefined
  if (id?.type !== 'Identifier') throw new Error('Expected one named class, function or constant per declaration')
  return { name: id.name, code, references: references(node) }
}

function library(code: string) {
  const { body } = parse(code, options)
  if (body.length !== 1) throw new Error('Expected a single library declaration')
  return declaration(body[0], code)
}

function requiredUnits(body: string, units: Unit[]) {
  const names = references(parse(body, options))
  const byName = new Map(units.map(unit => [unit.name, unit]))
  for (const name of names) {
    const unit = byName.get(name)
    if (unit) for (const next of unit.references) names.add(next)
  }
  return units.filter(unit => names.has(unit.name))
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

const reviewed = new Map(sources.map(code => {
  const unit = library(code)
  return [unit.name, unit] as const
}))

export const nativeLibraryTargets = ['nativeToken', 'contractFactory', 'nameService'] as const

export function nativeLibraryProject(genesis: PqGenesis, name: typeof nativeLibraryTargets[number]): ContractProject {
  if (!nativeLibraryTargets.includes(name)) throw new Error('Unknown library upgrade target')
  const { contract } = new ContractMessage(genesis.bytecodes[name]).decoded
  const { hashes, body, policy } = linkedParts(contract)
  if (policy !== 'governance') throw new Error('Expected native governance')
  const names = hashes.map(hash => library(genesis.libraries[hash]).name)
  const project = { code: "import {" + names.join(',') + "} from '@leofcoin/standards';\n" + body, policy }
  const next = compileContract(genesis, project)
  // Genesis may include constants already inlined by its compiler. Never
  // publish dead code or silently introduce dependencies outside this graph.
  const expected = requiredUnits(body, hashes.map((hash, i) =>
    reviewed.get(names[i]) ?? library(genesis.libraries[hash]))).map(unit => libraryHash(unit.code))
  if (expected.every((hash, i) => hash === hashes[i]) ||
      linkedParts(next.contract).hashes.join() !== expected.join())
    throw new Error('Unexpected native library dependencies: ' + name)
  return project
}

// Static ES modules only. Each reachable declaration becomes one content
// record, even when several are exported from the same file.
export function compileContract(genesis: PqGenesis, input: ContractProject | string | Uint8Array) {
  const project: ContractProject = typeof input === 'string' ? { code: input } : input instanceof Uint8Array ? { code: decode.decode(input) } : input
  const dependencies = new Map<string, Unit>()
  const visiting = new Set<string>()
  const exportsByPath = new Map<string, Map<string, string>>()
  const standards = new Map(Object.values(genesis.libraries).map(code => {
    const unit = library(code)
    return [unit.name, reviewed.get(unit.name) ?? unit] as const
  }))
  function add(unit: Unit) {
    const existing = dependencies.get(unit.name)
    if (existing && existing.code !== unit.code) throw new Error('Ambiguous library declaration: ' + unit.name)
    dependencies.set(unit.name, unit)
  }
  function standard(name: string) {
    const unit = standards.get(name)
    if (!unit) throw new Error('Unknown standard: ' + name)
    for (const dependency of requiredUnits(unit.code, [...standards.values()])) add(dependency)
  }
  function visit(path: string, code: string) {
    if (visiting.has(path)) throw new Error('Circular contract import: ' + path)
    if (visiting.size > 32 || exportsByPath.size > 256 || typeof code !== 'string' || code.length > 65536)
      throw new Error('Invalid or oversized contract module')
    visiting.add(path)
    const root = path === ''
    const ast = parse(code, { ...options, sourceType: 'module', allowReturnOutsideFunction: root })
    const exported = new Map<string, string>()
    const local: Unit[] = []
    let entry: string | undefined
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
      if (node.type === 'EmptyStatement') continue
      if (root && node.type === 'ReturnStatement' && node === ast.body.at(-1) && node.argument?.type === 'Identifier') {
        if (entry) throw new Error('Duplicate contract entry')
        entry = node.argument.name
        continue
      }
      const isExport = node.type === 'ExportNamedDeclaration' || node.type === 'ExportDefaultDeclaration'
      const statement = isExport ? node.declaration : node
      if (!statement || (statement.type !== 'ClassDeclaration' && statement.type !== 'FunctionDeclaration' && statement.type !== 'VariableDeclaration'))
        throw new Error('Only named declarations are supported in contract projects')
      const source = code.slice(statement.start, statement.end)
      const unit = declaration(statement, statement.type === 'VariableDeclaration' && !source.endsWith(';') ? source + ';' : source)
      if (isExport) exported.set(node.type === 'ExportDefaultDeclaration' ? 'default' : unit.name, unit.name)
      if (root && node.type === 'ExportDefaultDeclaration') entry = unit.name
      local.push(unit)
    }
    visiting.delete(path)
    if (!root) {
      exportsByPath.set(path, exported)
      local.forEach(add)
      return ''
    }
    const contract = local.find(unit => unit.name === entry)
    if (!contract || !contract.code.startsWith('class')) throw new Error('Expected a default contract class or return')
    for (const unit of local) if (unit !== contract) add(unit)
    return contract.code + '\nreturn ' + contract.name
  }
  const body = visit('', project.code)
  const libraries: Record<string, string> = {}
  const required = requiredUnits(body, [...dependencies.values()])
  const contract = encodeLinkedSource(body, required.map(unit => unit.code), libraries, project.policy ?? 'immutable')
  parse(resolveContractSource(contract, libraries), options)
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
  const { hashes, body } = linkedParts(contract)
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
  const table = { ...available, ...libraries }
  const source = resolveContractSource(contract, table)
  const units = hashes.map(hash => library(table[hash]))
  const statements = parse(body, options).body
  const result = statements[1]
  if (statements.length !== 2 || statements[0].type !== 'ClassDeclaration' || !statements[0].id ||
      result.type !== 'ReturnStatement' || result.argument?.type !== 'Identifier' || result.argument.name !== statements[0].id.name)
    throw new Error('Expected only the deployed class and its return')
  if (new Set(units.map(unit => unit.name)).size !== units.length || requiredUnits(body, units).length !== units.length)
    throw new Error('Redundant deployment library')
  parse(source, options)
  return { message, address, libraries, source }
}
