// Public-input-only candidate verification. This script never opens a wallet,
// starts a chain, consults a peer, writes files or changes launch policy.
import { createHash } from 'node:crypto'
import { constants } from 'node:fs'
import { open, readFile } from 'node:fs/promises'
import { ContractMessage } from '@leofcoin/messages'
import { PQ_NETWORK, pqPublicKey } from '@leofcoin/lib/pq'
import { createPqGenesis, validatePqGenesis } from '@leofcoin/lib/pq-genesis'
import { prepareGenesisContractSource } from './genesis-contract-source.js'

export const PQ_GENESIS_PLAN_SCHEMA = 'leofcoin:pq-genesis-plan:v1'
export const MAX_PLAN_BYTES = 1024 * 1024
export const MAX_BUNDLE_BYTES = 2 * 1024 * 1024
const contractExports = Object.freeze({
  nativeToken: '@leofcoin/contracts/native-token',
  contractFactory: '@leofcoin/contracts/factory',
  validators: '@leofcoin/contracts/validators',
  nameService: '@leofcoin/contracts/name-service',
  dexFactory: '@leofcoin/contracts/liquidity-pool-factory'
})
const sha512 = bytes => createHash('sha512').update(bytes).digest('hex')
const fingerprint = value => sha512(JSON.stringify(value))
const objectWithKeys = (value, keys, label) => {
  if (!value || typeof value !== 'object' || Object.getPrototypeOf(value) !== Object.prototype ||
    Object.keys(value).length !== keys.length || keys.some(key => !Object.hasOwn(value, key)))
    throw new Error(`Invalid ${label} fields; only the documented public fields are accepted`)
}
const amount = value => {
  if (typeof value !== 'string' || !/^[1-9]\d{0,77}$/.test(value) || BigInt(value).toString() !== value)
    throw new Error('Supply and allocations must be canonical positive integer base-unit strings')
  return value
}

export function normalizePublicPqGenesisPlan(input) {
  objectWithKeys(input, ['schema', 'network', 'creator', 'target', 'initial', 'allocations', 'dexFactory'], 'PQ genesis plan')
  if (input.schema !== PQ_GENESIS_PLAN_SCHEMA || input.network !== PQ_NETWORK || typeof input.dexFactory !== 'boolean')
    throw new Error('Unsupported PQ genesis plan; only the disposable leofcoin:pq profile is accepted')
  pqPublicKey(input.creator)
  const target = amount(input.target), initial = amount(input.initial)
  if (BigInt(initial) > BigInt(target) || !Array.isArray(input.allocations) || !input.allocations.length || input.allocations.length > 100)
    throw new Error('Invalid PQ genesis supply or allocation count')
  const seen = new Set()
  let total = 0n
  const allocations = input.allocations.map(entry => {
    objectWithKeys(entry, ['address', 'amount'], 'allocation')
    pqPublicKey(entry.address)
    if (seen.has(entry.address)) throw new Error('Duplicate PQ allocation')
    seen.add(entry.address)
    const value = amount(entry.amount)
    total += BigInt(value)
    return { address: entry.address, amount: value }
  }).sort((a,b) => a.address < b.address ? -1 : a.address > b.address ? 1 : 0)
  if (!seen.has(input.creator) || total !== BigInt(initial)) throw new Error('Supply must equal allocations and fund the creator')
  return { schema: PQ_GENESIS_PLAN_SCHEMA, network: PQ_NETWORK, creator: input.creator, target, initial, allocations, dexFactory: input.dexFactory }
}

// A reserialization comparison after removing JSON whitespace outside strings
// rejects duplicate property names (which JSON.parse otherwise silently drops)
// and alternate lexical encodings. Key order and ordinary formatting may vary.
export function parsePublicJson(text) {
  let value
  try { value = JSON.parse(text) } catch { throw new Error('Invalid public JSON') }
  let compact = '', quoted = false, escaped = false
  for (const char of text) {
    if (quoted) {
      compact += char
      if (escaped) escaped = false
      else if (char === '\\') escaped = true
      else if (char === '"') quoted = false
    } else if (char === '"') { quoted = true; compact += char }
    else if (!' \t\r\n'.includes(char)) compact += char
  }
  if (compact !== JSON.stringify(value)) throw new Error('Public JSON requires unique fields and canonical string/value encoding')
  return value
}

export async function readPublicJson(path, limit) {
  // Nonblocking open avoids waiting on a pipe. Size is checked against the
  // opened descriptor, and the bounded read still rejects concurrent growth.
  const handle = await open(path, constants.O_RDONLY | constants.O_NONBLOCK)
  try {
    const info = await handle.stat()
    if (!info.isFile() || info.size > limit) throw new Error('Public JSON must be a regular file within the size limit')
    const bytes = Buffer.alloc(limit + 1)
    let offset = 0
    while (offset < bytes.length) {
      const { bytesRead } = await handle.read(bytes, offset, bytes.length - offset, offset)
      if (!bytesRead) break
      offset += bytesRead
    }
    if (offset > limit) throw new Error('Public JSON exceeds the size limit')
    return parsePublicJson(new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, offset)))
  } finally { await handle.close() }
}

export function assertExactPublicBundle(expected, supplied) {
  const names = Object.keys(expected.addresses)
  objectWithKeys(supplied, ['schema', 'network', 'chainId', 'addresses', 'bytecodes'], 'PQ genesis bundle')
  objectWithKeys(supplied.addresses, names, 'PQ genesis addresses')
  objectWithKeys(supplied.bytecodes, names, 'PQ genesis bytecodes')
  if (supplied.schema !== expected.schema || supplied.network !== expected.network || supplied.chainId !== expected.chainId ||
    names.some(name => supplied.addresses[name] !== expected.addresses[name] || supplied.bytecodes[name] !== expected.bytecodes[name]))
    throw new Error('Supplied PQ genesis bundle differs from the independently rebuilt public plan')
}

/** Compare the executable contract bytes to prepared compiled package output.
 * This is byte parity only, not a source audit or proof of compiler provenance. */
export function verifyCompiledGenesisArtifact(bundle, name, compiledSource) {
  if (!Object.hasOwn(contractExports, name) || !Object.hasOwn(bundle.bytecodes, name)) throw new Error('Unsupported genesis contract')
  const embedded = Buffer.from(new ContractMessage(bundle.bytecodes[name]).decoded.contract)
  const prepared = Buffer.from(prepareGenesisContractSource(compiledSource))
  if (!embedded.equals(prepared)) throw new Error(`Genesis contract differs from compiled artifact: ${name}`)
  return { executableSha512: sha512(embedded), compiledArtifactSha512: sha512(compiledSource) }
}

export async function verifyPublicPqGenesis(input, suppliedBundle) {
  const plan = normalizePublicPqGenesisPlan(input)
  const { creator, target, initial, allocations, dexFactory } = plan
  const bundle = await createPqGenesis({ creator, target, initial, allocations, dexFactory })
  // Rebuild again through the runtime verifier from serialized bytes.
  const validated = await validatePqGenesis(JSON.parse(JSON.stringify(bundle)))
  assertExactPublicBundle(bundle, validated)
  if (suppliedBundle !== undefined) assertExactPublicBundle(bundle, suppliedBundle)
  const artifactDigests = {}
  for (const name of Object.keys(contractExports)) {
    if (!Object.hasOwn(bundle.bytecodes, name)) continue
    const path = new URL(import.meta.resolve(contractExports[name]))
    artifactDigests[name] = verifyCompiledGenesisArtifact(bundle, name, await readFile(path, 'utf8'))
  }
  return { bundle, report: {
    valid: true,
    profile: 'private PQ experiment; not launch authorization',
    chainId: bundle.chainId, network: bundle.network,
    targetSupplyBaseUnits: target, initialSupplyBaseUnits: initial, allocations: allocations.length,
    planFingerprintSha512: fingerprint(plan), bundleFingerprintSha512: fingerprint(bundle),
    suppliedBundleChecked: suppliedBundle !== undefined, addresses: bundle.addresses, artifactDigests,
    notice: 'Diagnostic fingerprints, not protocol hashes or an external audit. No identity, chain store, network or launch action.'
  } }
}

async function main(args) {
  const usage = 'Usage: node scripts/validate-pq-genesis.js <public-plan.json> [--bundle <public-bundle.json>] [--emit-bundle]'
  if (!args.length || args[0].startsWith('-')) throw new Error(usage)
  const planPath = args[0]
  let bundlePath, emit = false
  for (let i = 1; i < args.length; i++) {
    if (args[i] === '--bundle' && !bundlePath && args[i + 1] && !args[i + 1].startsWith('-')) bundlePath = args[++i]
    else if (args[i] === '--emit-bundle' && !emit) emit = true
    else throw new Error(usage)
  }
  const plan = await readPublicJson(planPath, MAX_PLAN_BYTES)
  const supplied = bundlePath ? await readPublicJson(bundlePath, MAX_BUNDLE_BYTES) : undefined
  const { report, bundle } = await verifyPublicPqGenesis(plan, supplied)
  console.log(JSON.stringify(emit ? bundle : report, null, 2))
}
if (import.meta.main) {
  try { await main(process.argv.slice(2)) }
  catch (error) { console.error(error.message); process.exitCode = 1 }
}
