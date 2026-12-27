/** Explicit immutable H2 fresh-genesis artifact. Not accepted by the current runtime. */
import { ContractMessage } from '@leofcoin/messages'
import { encodeValue, decodeValue } from '@leofcoin/binary'
import { bytesToHex, hexToBytes } from '@noble/hashes/utils.js'
import bytecodes from './bytecodes.json' with { type: 'json' }
import dexSource from './dex-factory-source.json' with { type: 'json' }
import { GENESIS_REGISTRATION_FEE } from './genesis-contracts.js'
import { pqPublicKey } from './pq.js'
import {
  PQ_H2_PROFILE, PQ_H2_NETWORK, PQ_H2_VERSION, PQ_H2_MAX_CONTENT_BYTES, PQ_H2_MAX_BUNDLE_BYTES,
  assertPqH2Id, pqH2ContentId
} from './pq-h2-profile.js'

const requiredNames = ['nativeToken', 'contractFactory', 'validators', 'nameService'] as const
const allNames = [...requiredNames, 'dexFactory'] as const
export type PqH2GenesisName = typeof allNames[number]
type ContractRecords = Readonly<Record<typeof requiredNames[number], string> & { dexFactory?: string }>
export type PqH2Genesis = Readonly<{
  profile: typeof PQ_H2_PROFILE
  network: typeof PQ_H2_NETWORK
  version: typeof PQ_H2_VERSION
  chainId: string
  committee: readonly string[]
  addresses: ContractRecords
  /** Immutable canonical lowercase hex of the complete encoded ContractMessage. */
  bytecodes: ContractRecords
}>
export type PqH2GenesisInput = {
  creator: string; target: string; initial: string
  allocations: readonly {address: string; amount: string}[]
  committee: readonly string[]
  dexFactory?: boolean
}

const built = new WeakSet<object>()
const pinned = new WeakSet<object>()
const MAX_UINT256 = (1n << 256n) - 1n
const frameLimits = { maxBytes: PQ_H2_MAX_BUNDLE_BYTES, maxDepth: 8, maxNodes: 64 }
const sameBytes = (a: Uint8Array, b: Uint8Array) => a.length === b.length && a.every((v, i) => v === b[i])

function record(value: unknown, required: readonly string[], optional: readonly string[] = []): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value) ||
      ![null, Object.prototype].includes(Object.getPrototypeOf(value)) ||
      Object.getOwnPropertySymbols(value).length)
    throw new TypeError('Invalid H2 genesis record')
  const keys = Object.keys(value)
  if (Object.getOwnPropertyNames(value).length !== keys.length ||
      required.some(key => !keys.includes(key)) || keys.some(key => !required.includes(key) && !optional.includes(key)))
    throw new TypeError('Invalid H2 genesis fields')
  const result: Record<string, unknown> = {}
  for (const key of keys) {
    const field = Object.getOwnPropertyDescriptor(value, key)
    if (!field || !('value' in field)) throw new TypeError('Invalid H2 genesis field')
    result[key] = field.value
  }
  return result
}
function array(input: unknown, minimum: number, maximum: number): unknown[] {
  if (!Array.isArray(input) || input.length < minimum || input.length > maximum ||
      Object.keys(input).length !== input.length || Object.getOwnPropertyNames(input).length !== input.length + 1 ||
      Object.getOwnPropertySymbols(input).length)
    throw new TypeError('Invalid bounded H2 genesis array')
  const result: unknown[] = []
  for (let i = 0; i < input.length; i++) {
    const entry = Object.getOwnPropertyDescriptor(input, String(i))
    if (!entry || !('value' in entry)) throw new TypeError('Invalid H2 genesis array entry')
    result.push(entry.value)
  }
  return result
}
function address(value: unknown): string {
  if (typeof value !== 'string') throw new TypeError('Invalid H2 genesis account')
  pqPublicKey(value)
  return value
}
function amount(value: unknown): {text:string; integer:bigint} {
  if (typeof value !== 'string' || value.length < 1 || value.length > 78 ||
      !/^[1-9][0-9]*$/.test(value) || /[^0-9]/.test(value))
    throw new TypeError('H2 supply/allocation must be canonical positive integer base units')
  const integer = BigInt(value)
  if (integer > MAX_UINT256) throw new RangeError('H2 supply/allocation exceeds uint256')
  return {text:value,integer}
}
function normalize(input: unknown) {
  const value = record(input, ['creator','target','initial','allocations','committee'], ['dexFactory'])
  const creator = address(value.creator), target = amount(value.target), initial = amount(value.initial)
  if (initial.integer > target.integer) throw new RangeError('Invalid H2 initial supply')
  if (Object.hasOwn(value,'dexFactory') && typeof value.dexFactory !== 'boolean')
    throw new TypeError('Invalid H2 dexFactory flag')
  let total = 0n
  const seen = new Set<string>()
  const allocations = array(value.allocations,1,100).map(item => {
    const field = record(item,['address','amount']), account = address(field.address), allocation = amount(field.amount)
    if (seen.has(account)) throw new Error('Duplicate H2 genesis allocation')
    seen.add(account)
    total += allocation.integer
    if (total > initial.integer) throw new RangeError('H2 allocation exceeds initial supply')
    return {address:account,amount:allocation.text}
  }).sort((a,b)=>a.address < b.address ? -1 : a.address > b.address ? 1 : 0)
  if (total !== initial.integer || !seen.has(creator)) throw new Error('H2 genesis must allocate its initial supply and fund creator')
  // This is the explicitly fixed four-member research roster, not a production
  // validator-selection rule. Do not silently sort an externally pinned roster.
  const committee = array(value.committee,4,4).map(address)
  if (!committee.includes(creator) || committee.some((member,i) => !seen.has(member) || (i > 0 && committee[i-1] >= member)))
    throw new Error('Invalid H2 funded ordered committee')
  return {creator,target:target.text,initial:initial.text,allocations,committee,dexFactory:value.dexFactory!==false}
}

function manifest(committee: readonly string[], addresses: ContractRecords): Uint8Array {
  return encodeValue([PQ_H2_PROFILE,PQ_H2_NETWORK,PQ_H2_VERSION,committee,
    allNames.filter(name=>Object.hasOwn(addresses,name)).map(name=>[name,addresses[name]])],frameLimits)
}
function assertBuilt(value: unknown): asserts value is PqH2Genesis {
  if (!value || typeof value !== 'object' || !built.has(value)) throw new Error('H2 genesis must be locally built or validated')
}
/** Only the verifier taking a separate expected chain ID grants this brand. */
export function assertPinnedPqH2Genesis(value: unknown): asserts value is PqH2Genesis {
  if (!value || typeof value !== 'object' || !pinned.has(value)) throw new Error('H2 genesis must be locally validated against independently pinned chain identity')
}
export function pqH2GenesisManifest(value: PqH2Genesis): Uint8Array {
  assertBuilt(value)
  return manifest(value.committee,value.addresses)
}
export function pqH2GenesisContractBytes(value: PqH2Genesis,name: PqH2GenesisName): Uint8Array {
  assertBuilt(value)
  if (!allNames.includes(name) || !Object.hasOwn(value.bytecodes,name)) throw new Error('Unknown H2 genesis contract')
  return hexToBytes(value.bytecodes[name]!)
}

/** Derive direct from reviewed bundled source bytes; the old hash path is never invoked. */
export function createPqH2Genesis(input: PqH2GenesisInput): PqH2Genesis {
  const plan = normalize(input)
  const addresses = {} as Record<PqH2GenesisName,string>
  const encoded = {} as Record<PqH2GenesisName,string>
  const add = (name: PqH2GenesisName, parameters: unknown[]) => {
    const source = name === 'dexFactory' ? new TextEncoder().encode(dexSource) : new ContractMessage(bytecodes[name]).decoded.contract
    if (!(source instanceof Uint8Array) || !source.length) throw new Error('Missing reviewed H2 genesis source')
    const message = new ContractMessage({creator:plan.creator,contract:Uint8Array.from(source),constructorParameters:parameters})
    const bytes=Uint8Array.from(message.encode())
    if (bytes.length > PQ_H2_MAX_CONTENT_BYTES || !sameBytes(new ContractMessage(bytes).encode(),bytes))
      throw new Error('Noncanonical H2 genesis contract')
    addresses[name]=pqH2ContentId('contract',bytes)
    encoded[name]=bytesToHex(bytes)
  }
  add('nativeToken',[plan.target,plan.initial,plan.allocations])
  add('contractFactory',[addresses.nativeToken,GENESIS_REGISTRATION_FEE])
  add('validators',[addresses.nativeToken])
  add('nameService',[addresses.contractFactory,addresses.nativeToken,addresses.validators,GENESIS_REGISTRATION_FEE])
  if(plan.dexFactory)add('dexFactory',[])
  const committee=Object.freeze([...plan.committee])
  const result: PqH2Genesis=Object.freeze({
    profile:PQ_H2_PROFILE,network:PQ_H2_NETWORK,version:PQ_H2_VERSION,
    chainId:pqH2ContentId('chain',manifest(committee,addresses)),
    committee,addresses:Object.freeze(addresses),bytecodes:Object.freeze(encoded)
  })
  built.add(result)
  return result
}

/** Canonical wire bytes, with raw contract messages shared by the H2 research graph.
 * Never expose the mutable bytes retained by a validated artifact. */
export function encodePqH2Genesis(value: PqH2Genesis): Uint8Array {
  assertBuilt(value)
  const bytecodes = {} as Record<PqH2GenesisName,Uint8Array>
  for (const name of allNames) if (Object.hasOwn(value.bytecodes,name)) bytecodes[name]=pqH2GenesisContractBytes(value,name)
  return encodeValue({profile:value.profile,network:value.network,version:value.version,
    chainId:value.chainId,committee:value.committee,addresses:value.addresses,bytecodes},frameLimits)
}

/** Rebuild executable bytes and every link from bundled source and require a
 * separately pinned chain identity. Never trust supplied executable code. */
export function validatePqH2Genesis(encoded: Uint8Array, expectedChainId: string): PqH2Genesis {
  assertPqH2Id(expectedChainId,'chain')
  if (!(encoded instanceof Uint8Array) || !encoded.length || encoded.length>PQ_H2_MAX_BUNDLE_BYTES)
    throw new TypeError('Invalid bounded H2 genesis bundle')
  const snapshot=Uint8Array.from(encoded)
  const decoded=record(decodeValue(snapshot,frameLimits),['profile','network','version','chainId','committee','addresses','bytecodes'])
  if (decoded.profile!==PQ_H2_PROFILE || decoded.network!==PQ_H2_NETWORK ||
      decoded.version!==PQ_H2_VERSION || decoded.chainId!==expectedChainId)
    throw new Error('Untrusted or mixed H2 genesis identity')
  const addresses=record(decoded.addresses,requiredNames,['dexFactory'])
  const codes=record(decoded.bytecodes,requiredNames,['dexFactory'])
  if (Object.hasOwn(addresses,'dexFactory')!==Object.hasOwn(codes,'dexFactory')) throw new Error('H2 genesis contract set mismatch')
  for(const name of allNames) if(Object.hasOwn(codes,name)){
    assertPqH2Id(addresses[name],'contract')
    const content=codes[name]
    if(!(content instanceof Uint8Array)||!content.length||content.length>PQ_H2_MAX_CONTENT_BYTES)
      throw new TypeError('Invalid bounded H2 contract bytes')
  }
  const bytes=codes.nativeToken as Uint8Array
  const native=new ContractMessage(Uint8Array.from(bytes))
  if (!sameBytes(native.encode(),bytes)) throw new Error('Noncanonical H2 native token bytes')
  const [target,initial,allocations]=array(native.decoded.constructorParameters,3,3)
  // normalize validates canonical strings, array values and funding before any rebuild.
  const rebuilt=createPqH2Genesis({creator:native.decoded.creator,target,initial,allocations,
    committee:decoded.committee,dexFactory:Object.hasOwn(codes,'dexFactory')} as PqH2GenesisInput)
  if(rebuilt.chainId!==expectedChainId||!sameBytes(encodePqH2Genesis(rebuilt),snapshot))
    throw new Error('H2 genesis source bytes or full-width links differ')
  pinned.add(rebuilt)
  return rebuilt
}
