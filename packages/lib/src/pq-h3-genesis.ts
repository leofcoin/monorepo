/** Explicit immutable H3 fresh-genesis artifact. Not accepted by the current runtime. */
import { ContractMessage } from '@leofcoin/messages'
import { encodeValue, decodeValue } from '@leofcoin/binary'
import { bytesToHex, hexToBytes } from '@noble/hashes/utils.js'
import bytecodes from './bytecodes.json' with { type: 'json' }
import dexSource from './dex-factory-source.json' with { type: 'json' }
import { GENESIS_REGISTRATION_FEE } from './genesis-contracts.js'
import { assertPqH3Address,pqH3Address,pqH3BoundPublicKey,PQ_H3_ACCOUNT_KEY_BYTES } from './pq-h3-address.js'
import {
  PQ_H3_PROFILE, PQ_H3_NETWORK, PQ_H3_VERSION, PQ_H3_MAX_CONTENT_BYTES, PQ_H3_MAX_BUNDLE_BYTES,
  assertPqH3Id, pqH3ContentId
} from './pq-h3-profile.js'

const requiredNames = ['nativeToken', 'contractFactory', 'validators', 'nameService'] as const
const allNames = [...requiredNames, 'dexFactory'] as const
export type PqH3GenesisName = typeof allNames[number]
type ContractRecords = Readonly<Record<typeof requiredNames[number], string> & { dexFactory?: string }>
export type PqH3Genesis = Readonly<{
  profile: typeof PQ_H3_PROFILE
  network: typeof PQ_H3_NETWORK
  version: typeof PQ_H3_VERSION
  chainId: string
  committee: readonly string[]
  /** Internal immutable hex witness map; canonical artifact stores keys once. */
  committeeKeys: Readonly<Record<string,string>>
  addresses: ContractRecords
  /** Immutable canonical lowercase hex of the complete encoded ContractMessage. */
  bytecodes: ContractRecords
}>
export type PqH3GenesisInput = {
  creator: string; target: string; initial: string
  allocations: readonly {address: string; amount: string}[]
  committee: readonly Uint8Array[]
  dexFactory?: boolean
}

const built = new WeakSet<object>()
const pinned = new WeakSet<object>()
const MAX_UINT256 = (1n << 256n) - 1n
const frameLimits = { maxBytes: PQ_H3_MAX_BUNDLE_BYTES, maxDepth: 8, maxNodes: 64 }
const sameBytes = (a: Uint8Array, b: Uint8Array) => a.length === b.length && a.every((v, i) => v === b[i])

function record(value: unknown, required: readonly string[], optional: readonly string[] = []): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value) ||
      ![null, Object.prototype].includes(Object.getPrototypeOf(value)) ||
      Object.getOwnPropertySymbols(value).length)
    throw new TypeError('Invalid H3 genesis record')
  const keys = Object.keys(value)
  if (Object.getOwnPropertyNames(value).length !== keys.length ||
      required.some(key => !keys.includes(key)) || keys.some(key => !required.includes(key) && !optional.includes(key)))
    throw new TypeError('Invalid H3 genesis fields')
  const result: Record<string, unknown> = {}
  for (const key of keys) {
    const field = Object.getOwnPropertyDescriptor(value, key)
    if (!field || !('value' in field)) throw new TypeError('Invalid H3 genesis field')
    result[key] = field.value
  }
  return result
}
function array(input: unknown, minimum: number, maximum: number): unknown[] {
  if (!Array.isArray(input) || input.length < minimum || input.length > maximum ||
      Object.keys(input).length !== input.length || Object.getOwnPropertyNames(input).length !== input.length + 1 ||
      Object.getOwnPropertySymbols(input).length)
    throw new TypeError('Invalid bounded H3 genesis array')
  const result: unknown[] = []
  for (let i = 0; i < input.length; i++) {
    const entry = Object.getOwnPropertyDescriptor(input, String(i))
    if (!entry || !('value' in entry)) throw new TypeError('Invalid H3 genesis array entry')
    result.push(entry.value)
  }
  return result
}
function address(value: unknown): string {
  if (typeof value !== 'string') throw new TypeError('Invalid H3 genesis account')
  assertPqH3Address(value)
  return value
}
function amount(value: unknown): {text:string; integer:bigint} {
  if (typeof value !== 'string' || value.length < 1 || value.length > 78 ||
      !/^[1-9][0-9]*$/.test(value) || /[^0-9]/.test(value))
    throw new TypeError('H3 supply/allocation must be canonical positive integer base units')
  const integer = BigInt(value)
  if (integer > MAX_UINT256) throw new RangeError('H3 supply/allocation exceeds uint256')
  return {text:value,integer}
}
function normalize(input: unknown) {
  const value = record(input, ['creator','target','initial','allocations','committee'], ['dexFactory'])
  const creator = address(value.creator), target = amount(value.target), initial = amount(value.initial)
  if (initial.integer !== target.integer) throw new RangeError('H3 research requires fixed zero-issuance supply')
  if (Object.hasOwn(value,'dexFactory') && typeof value.dexFactory !== 'boolean')
    throw new TypeError('Invalid H3 dexFactory flag')
  let total = 0n
  const seen = new Set<string>()
  const allocations = array(value.allocations,1,100).map(item => {
    const field = record(item,['address','amount']), account = address(field.address), allocation = amount(field.amount)
    if (seen.has(account)) throw new Error('Duplicate H3 genesis allocation')
    seen.add(account)
    total += allocation.integer
    if (total > initial.integer) throw new RangeError('H3 allocation exceeds initial supply')
    return {address:account,amount:allocation.text}
  }).sort((a,b)=>a.address < b.address ? -1 : a.address > b.address ? 1 : 0)
  if (total !== initial.integer || !seen.has(creator)) throw new Error('H3 genesis must allocate its initial supply and fund creator')
  // This is the explicitly fixed four-member research roster, not a production
  // validator-selection rule. Do not silently sort an externally pinned roster.
  const keys = array(value.committee,4,4).map(key=>{if(!(key instanceof Uint8Array)||key.length!==PQ_H3_ACCOUNT_KEY_BYTES)throw new TypeError('Invalid H3 committee public key');return Uint8Array.from(key)})
  const committee=keys.map(pqH3Address)
  if (!committee.includes(creator) || committee.some((member,i) => !seen.has(member) || (i > 0 && committee[i-1] >= member)))
    throw new Error('Invalid H3 funded ordered committee')
  return {creator,target:target.text,initial:initial.text,allocations,committee,keys,dexFactory:value.dexFactory!==false}
}

function manifest(keys: readonly Uint8Array[], addresses: ContractRecords): Uint8Array {
  return encodeValue([PQ_H3_PROFILE,PQ_H3_NETWORK,PQ_H3_VERSION,keys,
    allNames.filter(name=>Object.hasOwn(addresses,name)).map(name=>[name,addresses[name]])],frameLimits)
}
function assertBuilt(value: unknown): asserts value is PqH3Genesis {
  if (!value || typeof value !== 'object' || !built.has(value)) throw new Error('H3 genesis must be locally built or validated')
}
/** Only the verifier taking a separate expected chain ID grants this brand. */
export function assertPinnedPqH3Genesis(value: unknown): asserts value is PqH3Genesis {
  if (!value || typeof value !== 'object' || !pinned.has(value)) throw new Error('H3 genesis must be locally validated against independently pinned chain identity')
}
export function pqH3GenesisManifest(value: PqH3Genesis): Uint8Array {
  assertBuilt(value)
  return manifest(value.committee.map(a=>hexToBytes(value.committeeKeys[a])),value.addresses)
}
export function pqH3GenesisContractBytes(value: PqH3Genesis,name: PqH3GenesisName): Uint8Array {
  assertBuilt(value)
  if (!allNames.includes(name) || !Object.hasOwn(value.bytecodes,name)) throw new Error('Unknown H3 genesis contract')
  return hexToBytes(value.bytecodes[name]!)
}

/** Derive direct from reviewed bundled source bytes; the old hash path is never invoked. */
export function createPqH3Genesis(input: PqH3GenesisInput): PqH3Genesis {
  const plan = normalize(input)
  const addresses = {} as Record<PqH3GenesisName,string>
  const encoded = {} as Record<PqH3GenesisName,string>
  const add = (name: PqH3GenesisName, parameters: unknown[]) => {
    const source = name === 'dexFactory' ? new TextEncoder().encode(dexSource) : new ContractMessage(bytecodes[name]).decoded.contract
    if (!(source instanceof Uint8Array) || !source.length) throw new Error('Missing reviewed H3 genesis source')
    const message = new ContractMessage({creator:plan.creator,contract:Uint8Array.from(source),constructorParameters:parameters})
    const bytes=Uint8Array.from(message.encode())
    if (bytes.length > PQ_H3_MAX_CONTENT_BYTES || !sameBytes(new ContractMessage(bytes).encode(),bytes))
      throw new Error('Noncanonical H3 genesis contract')
    addresses[name]=pqH3ContentId('contract',bytes)
    encoded[name]=bytesToHex(bytes)
  }
  add('nativeToken',[plan.target,plan.initial,plan.allocations])
  add('contractFactory',[addresses.nativeToken,GENESIS_REGISTRATION_FEE])
  add('validators',[addresses.nativeToken])
  add('nameService',[addresses.contractFactory,addresses.nativeToken,addresses.validators,GENESIS_REGISTRATION_FEE])
  if(plan.dexFactory)add('dexFactory',[])
  const committee=Object.freeze([...plan.committee])
  const result: PqH3Genesis=Object.freeze({
    profile:PQ_H3_PROFILE,network:PQ_H3_NETWORK,version:PQ_H3_VERSION,
    chainId:pqH3ContentId('chain',manifest(plan.keys,addresses)),
    committee,committeeKeys:Object.freeze(Object.fromEntries(committee.map((account,i)=>[account,bytesToHex(plan.keys[i])]))),addresses:Object.freeze(addresses),bytecodes:Object.freeze(encoded)
  })
  built.add(result)
  return result
}

/** Canonical wire bytes, with raw contract messages shared by the H3 research graph.
 * Never expose the mutable bytes retained by a validated artifact. */
export function encodePqH3Genesis(value: PqH3Genesis): Uint8Array {
  assertBuilt(value)
  const bytecodes = {} as Record<PqH3GenesisName,Uint8Array>
  for (const name of allNames) if (Object.hasOwn(value.bytecodes,name)) bytecodes[name]=pqH3GenesisContractBytes(value,name)
  return encodeValue({profile:value.profile,network:value.network,version:value.version,
    chainId:value.chainId,committee:value.committee.map(a=>hexToBytes(value.committeeKeys[a])),addresses:value.addresses,bytecodes},frameLimits)
}

/** Rebuild executable bytes and every link from bundled source and require a
 * separately pinned chain identity. Never trust supplied executable code. */
export function validatePqH3Genesis(encoded: Uint8Array, expectedChainId: string): PqH3Genesis {
  assertPqH3Id(expectedChainId,'chain')
  if (!(encoded instanceof Uint8Array) || !encoded.length || encoded.length>PQ_H3_MAX_BUNDLE_BYTES)
    throw new TypeError('Invalid bounded H3 genesis bundle')
  const snapshot=Uint8Array.from(encoded)
  const decoded=record(decodeValue(snapshot,frameLimits),['profile','network','version','chainId','committee','addresses','bytecodes'])
  if (decoded.profile!==PQ_H3_PROFILE || decoded.network!==PQ_H3_NETWORK ||
      decoded.version!==PQ_H3_VERSION || decoded.chainId!==expectedChainId)
    throw new Error('Untrusted or mixed H3 genesis identity')
  const addresses=record(decoded.addresses,requiredNames,['dexFactory'])
  const codes=record(decoded.bytecodes,requiredNames,['dexFactory'])
  if (Object.hasOwn(addresses,'dexFactory')!==Object.hasOwn(codes,'dexFactory')) throw new Error('H3 genesis contract set mismatch')
  for(const name of allNames) if(Object.hasOwn(codes,name)){
    assertPqH3Id(addresses[name],'contract')
    const content=codes[name]
    if(!(content instanceof Uint8Array)||!content.length||content.length>PQ_H3_MAX_CONTENT_BYTES)
      throw new TypeError('Invalid bounded H3 contract bytes')
  }
  const bytes=codes.nativeToken as Uint8Array
  const native=new ContractMessage(Uint8Array.from(bytes))
  if (!sameBytes(native.encode(),bytes)) throw new Error('Noncanonical H3 native token bytes')
  const [target,initial,allocations]=array(native.decoded.constructorParameters,3,3)
  // normalize validates canonical strings, array values and funding before any rebuild.
  const rebuilt=createPqH3Genesis({creator:native.decoded.creator,target,initial,allocations,
    committee:decoded.committee,dexFactory:Object.hasOwn(codes,'dexFactory')} as PqH3GenesisInput)
  if(rebuilt.chainId!==expectedChainId||!sameBytes(encodePqH3Genesis(rebuilt),snapshot))
    throw new Error('H3 genesis source bytes or full-width links differ')
  pinned.add(rebuilt)
  return rebuilt
}

/** Static certified roster key lookup, only against independently pinned genesis. */
export function pqH3GenesisValidatorKey(genesis:PqH3Genesis,account:string):Uint8Array {
  assertPinnedPqH3Genesis(genesis);assertPqH3Address(account);
  const key=genesis.committeeKeys[account];if(!key)throw new Error('Account not in H3 pinned roster');
  return pqH3BoundPublicKey(account,hexToBytes(key));
}
