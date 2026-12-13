import { ContractMessage } from '@leofcoin/messages'
import bytecodes from './bytecodes.json' with { type: 'json' }
import { buildGenesisContracts, dexFactorySource, type GenesisSources } from './genesis-contracts.js'
import { createChainIdentity, type GenesisContracts } from './chain-identity.js'
import { PQ_NETWORK, pqPublicKey } from './pq.js'
import { linkGenesisSources, resolveGenesisSource, type GenesisLibraries } from './genesis-libraries.js'

const names = ['contractFactory', 'nativeToken', 'nameService', 'validators'] as const
type Name = typeof names[number]
export type PqGenesis = Readonly<{
  network: typeof PQ_NETWORK
  chainId: string
  addresses: Readonly<GenesisContracts>
  bytecodes: Readonly<Record<Name, string> & { dexFactory?: string }>
} & (
  | { schema: 'leofcoin:pq-genesis:v1'; libraries?: never }
  | { schema: 'leofcoin:pq-genesis:v2'; libraries: GenesisLibraries }
)>
const validated = new WeakSet<object>()

export function assertPqGenesis(value: unknown): asserts value is PqGenesis {
  if (!value || !validated.has(value as object)) throw new Error('PQ genesis must be built or validated locally')
}

/** Only verified genesis contracts can use the library table. */
export function pqContractSource(genesis: PqGenesis, address: string, bytes: Uint8Array): string {
  assertPqGenesis(genesis)
  if (genesis.schema === 'leofcoin:pq-genesis:v2' && Object.values(genesis.addresses).includes(address))
    return resolveGenesisSource(bytes, genesis.libraries)
  return new TextDecoder().decode(bytes)
}

type GenesisInput = {
  creator: string; target: string; initial: string; allocations: Array<{ address: string; amount: string }>
  dexFactory?: boolean
}

/** Amounts are canonical integer base units, not decimal LFC. No secrets accepted. */
export function createPqGenesis(input: GenesisInput): Promise<PqGenesis> {
  return buildPqGenesis(input, 'leofcoin:pq-genesis:v2')
}

async function buildPqGenesis(input: GenesisInput, schema: PqGenesis['schema']): Promise<PqGenesis> {
  if (input.dexFactory !== undefined && typeof input.dexFactory !== 'boolean') throw new Error('dexFactory must be a boolean')
  pqPublicKey(input.creator)
  const amount = (value: string) => {
    if (typeof value !== 'string' || !/^[1-9]\d{0,77}$/.test(value)) throw new Error('Supply/allocation must be positive integer base units')
    return BigInt(value)
  }
  const target = amount(input.target), initial = amount(input.initial)
  if (initial > target || !Array.isArray(input.allocations) || !input.allocations.length ||
    input.allocations.length > 100) throw new Error('Invalid PQ genesis supply/allocations')
  const seen = new Set<string>()
  let total = 0n
  const allocations = input.allocations.map(({ address, amount: value }) => {
    pqPublicKey(address)
    if (seen.has(address)) throw new Error('Duplicate PQ genesis allocation')
    seen.add(address)
    total += amount(value)
    return { address, amount: value }
  })
  if (total !== initial || !seen.has(input.creator)) throw new Error('PQ genesis must allocate its initial supply and fund its creator')
  const sources = {} as GenesisSources
  for (const name of names) sources[name] = new ContractMessage(bytecodes[name]).decoded.contract
  if (input.dexFactory !== false) sources.dexFactory = dexFactorySource
  const linked = schema === 'leofcoin:pq-genesis:v2' ? linkGenesisSources(sources) : undefined
  const built = await buildGenesisContracts(input.creator, input.target, input.initial, allocations, linked?.sources ?? sources)
  const identity = await createChainIdentity(PQ_NETWORK, built.contracts)
  const encoded = {} as Record<Name, string> & { dexFactory?: string }
  for (const name of Object.keys(built.messages) as Array<keyof typeof encoded>) encoded[name] = built.messages[name]!.encoded.toString()
  const result: PqGenesis = Object.freeze({
    ...(linked ? { schema: 'leofcoin:pq-genesis:v2' as const, libraries: linked.libraries }
      : { schema: 'leofcoin:pq-genesis:v1' as const }),
    network: PQ_NETWORK, chainId: identity.chainId,
    addresses: Object.freeze({ ...built.contracts }), bytecodes: Object.freeze(encoded)
  })
  validated.add(result)
  return result
}

/** Rebuild using reviewed bundled sources; never trust supplied executable code or cached hashes. */
export async function validatePqGenesis(value: PqGenesis): Promise<PqGenesis> {
  if (!value || !['leofcoin:pq-genesis:v1', 'leofcoin:pq-genesis:v2'].includes(value.schema) || value.network !== PQ_NETWORK)
    throw new Error('Invalid PQ genesis bundle')
  if (JSON.stringify(value).length > 2 * 1024 * 1024) throw new Error('PQ genesis bundle is too large')
  const native = new ContractMessage(value.bytecodes.nativeToken).decoded
  const [target, initial, allocations] = native.constructorParameters
  if (Boolean(value.addresses.dexFactory) !== Boolean(value.bytecodes.dexFactory)) throw new Error('PQ genesis content/hash mismatch')
  const rebuilt = await buildPqGenesis({ creator: native.creator, target: String(target), initial: String(initial), allocations,
    dexFactory: value.addresses.dexFactory !== undefined }, value.schema)
  if (rebuilt.libraries
    ? !value.libraries || typeof value.libraries !== 'object' || Array.isArray(value.libraries) ||
      Object.keys(value.libraries).length !== Object.keys(rebuilt.libraries).length ||
      Object.entries(rebuilt.libraries).some(([hash, source]) => !Object.hasOwn(value.libraries, hash) || value.libraries[hash] !== source)
    : Object.hasOwn(value, 'libraries')) throw new Error('PQ genesis library mismatch')
  if (value.chainId !== rebuilt.chainId ||
    [...names, 'dexFactory' as const].some(name => value.addresses[name] !== rebuilt.addresses[name] || value.bytecodes[name] !== rebuilt.bytecodes[name]))
    throw new Error('PQ genesis content/hash mismatch')
  return rebuilt
}
