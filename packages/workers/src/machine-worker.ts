import 'ses'
import { encodeValue } from '@leofcoin/binary'
import { ContractMessage } from '@leofcoin/messages'
import { formatBytes, jsonParseBigInt, jsonStringifyBigInt } from '@leofcoin/utils'
import bundledAddresses from '@leofcoin/addresses'
import bytecodes from '@leofcoin/lib/bytecodes.json' with { type: 'json' }
import { MONETARY_POLICY_AUTHORITY, MAX_BLOCK_TRANSACTIONS, supportsMonetaryPolicy } from '@leofcoin/lib'
import EasyWorker from './binary-worker.js'
import { validatePqGenesis, type PqGenesis } from '@leofcoin/lib/pq-genesis'
import { verifyDeployment, resolveContractSource, libraryHash, linkedParts } from '@leofcoin/lib/contract-linker'
import { checkBallot, electorate, recordVote, requireApproval, validImplementation, type Upgrades } from '@leofcoin/lib/contract-linker'
import { validatePqH3Genesis,pqH3GenesisContractBytes,type PqH3Genesis,type PqH3GenesisName } from '@leofcoin/lib/pq-h3-genesis'
import { PQ_H3_PROFILE,PQ_H3_VERSION,pqH3ContentId } from '@leofcoin/lib/pq-h3-profile'
import { assertPqH3Address } from '@leofcoin/lib/pq-h3-address'
import { verifyH3Transaction,assertH3DeploymentAdmissible,inspectH3RecordContract,h3RecordContractAddress,H3_MAX_PUBLISHED_CONTRACTS,H3_MAX_CONTRACTS_PER_CREATOR,type H3PublishedContract } from '@leofcoin/lib/pq-h3-transactions'
import {h3GatewayEnabledAt,initializeH3GatewayRegistry,applyH3GatewayAccess,advanceH3GatewayRegistry,h3GatewayRegistryDigest,type H3GatewayRegistry} from '@leofcoin/lib/pq-h3-gateway-access'
import {h3PaymentsEnabledAt} from '@leofcoin/lib/pq-h3-payment-policy'
import {h3PaymentEscrow,validateH3PaymentChannelsAt} from '@leofcoin/lib/pq-h3-payment-channels'
import {initializeH3CertifiedPayments,normalizeH3CertifiedPayments,h3CertifiedPaymentsDigest,h3CertifiedPaymentEscrowBalance,h3PaymentDebitAccount,applyH3CertifiedPayment,advanceH3CertifiedPayments,assertH3PaymentTransferAllowed,isH3PaymentOperation,type H3CertifiedPayments} from '@leofcoin/lib/pq-h3-payment-registry'
import { advanceH3Membership,applyH3Admission,h3MembershipRoster,h3MembershipStake,h3StakeEscrow,initializeH3Membership,restoreH3CheckpointMembership,type H3Membership } from '@leofcoin/lib/pq-h3-validator-admission'
import { verifyH3Block,verifyH3Certificate,verifyH3RoundProposal,verifyH3CheckpointParent,H3_MAX_BLOCK_TRANSACTIONS,type VerifiedH3Certificate } from '@leofcoin/lib/pq-h3-consensus'
import {openH3CheckpointRoot,verifyH3CheckpointCertificate,advanceH3CheckpointAnchor,verifyH3CheckpointChunk,h3CheckpointAuthenticatedState,H3_PUBLIC_CHECKPOINT_ROOT_ID,isConfiguredH3CheckpointAnchor,type H3CheckpointAnchor,type VerifiedH3Checkpoint,type H3CheckpointChunk} from '@leofcoin/lib/pq-h3-checkpoint'
import {publicChainId} from '@leofcoin/lib/pq-h3-public-profile'
import LittlePubSub from '@vandeurenglenn/little-pubsub'
import { DEFAULT_CONTRACT_EXECUTION_UNITS, ExecutionMeter, instrumentContractSource } from './execution-meter.js'
import { createCryptoBridge, DeterministicCrypto } from './deterministic-crypto.js'

const pubsub = new LittlePubSub()
const worker = new EasyWorker()

const contractFactoryMessage = bytecodes.contractFactory
const nativeTokenMessage = bytecodes.nativeToken
const nameServiceMessage = bytecodes.nameService
const validatorsMessage = bytecodes.validators
// Worker-local context, never a mutation of shared bundled address exports.
let addresses = bundledAddresses
let nativeToken = addresses.nativeToken
let pqGenesis: PqGenesis | undefined
let genesisInitialized = false

// H3 is an independently pinned, separate restricted execution mode.
let legacyRequested=false
let h3Requested=false
let h3Ready=false
let h3Failed=false
let h3Genesis:PqH3Genesis|undefined
let h3Parent:VerifiedH3Certificate|null=null
// No public root has been independently reviewed or configured. A synthetic
// test may supply an externally trusted pin at isolated process startup;
// neither IPC nor a downloaded/stored artifact may choose its own root.
const syntheticCheckpointRootPin=typeof process!=='undefined'&&process.versions?.node?process.env.LEOFCOIN_H3_SYNTHETIC_CHECKPOINT_ROOT:undefined
let checkpointImport:{anchor:H3CheckpointAnchor;proof?:VerifiedH3Checkpoint;chunks:Uint8Array[];bytes:number}|undefined
let h3Nonces=new Map<string,number>()
let h3Committed=new Set<string>()
let h3Membership:H3Membership|undefined
// Separate canonical registry, never instantiate or evaluate deployment source.
let h3GatewayRegistry:H3GatewayRegistry|undefined
let h3Payments:H3CertifiedPayments|undefined
let h3Contracts:Readonly<Record<string,H3PublishedContract>>=Object.freeze({})
type H3Body={block:Uint8Array;round:bigint;transactions:Uint8Array[]}
type H3Apply=H3Body&{certificate:Uint8Array}
type H3Preview=H3Body&{proposal:Uint8Array}
const requireH3=():PqH3Genesis=>{
 if(!h3Requested||!h3Ready||h3Failed||!h3Genesis)throw new Error('H3 worker is not initialized or must be discarded')
 return h3Genesis
}

const H3_MAX_AMOUNT=(1n<<256n)-1n
const h3Equal=(a:Uint8Array,b:Uint8Array)=>a.length===b.length&&a.every((v,i)=>v===b[i])
const h3Exact=(input:unknown,keys:readonly string[])=>!!input&&typeof input==='object'&&!Array.isArray(input)&&Object.keys(input).length===keys.length&&keys.every(key=>Object.hasOwn(input,key))

const latestTransactions = []

let nativeCalls: bigint
let nativeBurns: bigint
let nativeMints: bigint
let nativeTransfers: bigint
let totalTransactions: bigint

let totalBurnAmount: bigint
let totalMintAmount: bigint
let protocolMintAmount = 0n
let totalTransferAmount: bigint
let totalBlocks: bigint

let blocks = []
let contracts = {}
let contractDefinitions = {}
let libraries: Record<string, string> = {}
let deployments: Record<string, string> = {}
const readCodeCache = new Map<string, { decoded: any; encoded: Uint8Array; source: string; size: number }>()
let readCodeBytes = 0
let readOnly = false
let readBaseline
const stateFingerprint = value => JSON.stringify(value, (_, item) => {
  if (typeof item === 'bigint') return { $bigint: item.toString() }
  if (item && typeof item === 'object' && !Array.isArray(item))
    return Object.fromEntries(Object.keys(item).sort().map(key => [key, item[key]]))
  return item
})

let activeMeter: ExecutionMeter
let activeTimestamp: number
let activeCrypto: DeterministicCrypto
let activeExecution: {
  counters: {
    nativeBurns: bigint
    nativeCalls: bigint
    nativeMints: bigint
    nativeTransfers: bigint
    totalBurnAmount: bigint
    totalMintAmount: bigint
    totalTransactions: bigint
    totalTransferAmount: bigint
  }
  deployed: Set<string>
  snapshots: Map<string, any>
  seed: string
  timestamp: number
  randomness?: string
}

const meterBridge = Object.freeze({
  tick: (units = 1) => {
    if (!activeMeter) throw new Error('contract executed outside deterministic execution context')
    activeMeter.tick(units)
  }
})
const dateBridge = Object.freeze({ now: () => activeTimestamp })
const cryptoBridge = createCryptoBridge(() => activeCrypto)

let lastBlock: {index:number|bigint;hash:string;previousHash:string;timestamp?:number} = { index: -1, hash: '0x0', previousHash: '0x0' }

const createMessage = (sender = globalThis.peerid, contract) => {
  return {
    contract,
    sender,
    call: async (targetOrParams, method?, params = []) => {
      if (readOnly) throw new Error('Read-only contract queries cannot call mutating contracts')
      const callParams =
        typeof targetOrParams === 'object'
          ? targetOrParams
          : { contract: targetOrParams, method, params }
      // make sure sender is set to the actual caller (iow contracts need approval to access tokens ...)
      const previousMessage = globalThis.msg
      globalThis.msg = createMessage(contract, callParams.contract)
      try {
        const { contract: target, method: name, params: values = [] } = callParams
        return await _.execute({ contract: target, method: name, params: values })
      } finally {
        globalThis.msg = previousMessage
      }
    },
    staticCall: async (target, method, params = []) => {
      if(h3Genesis)throw new Error('H3 native execution has no external static-call IPC')
      if (!readOnly) return askFor('staticCall', { snapshot: await _.snapshot(), contract: target, method, params, sender: contract })
      const previousMessage = globalThis.msg
      globalThis.msg = createMessage(contract, target)
      try {
        return await get({ contract: target, method, params })
      } finally {
        globalThis.msg = previousMessage
      }
    }
  }
}

const createState = async () => ({
  // Local routing and connection objects are never consensus inputs.
  peers: (pqGenesis||h3Genesis) ? [] : await askFor('peers'),
  lastBlock
})

const debug = (message) => {
  if (readOnly) return
  worker.postMessage({
    type: 'debug',
    message
  })
}

const unique = (arr) =>
  arr.filter((el, pos, arr) => {
    return arr.indexOf(el) == pos
  })

const has = (address) => {
  return contracts[address] ? true : false
}

const beginExecution = (seed: string, timestamp = Number(lastBlock.timestamp ?? 0), randomness?: string) => {
  if ((pqGenesis||h3Genesis) && randomness !== undefined) throw new Error('PQ execution has no randomness beacon')
  if (!Number.isSafeInteger(timestamp) || timestamp < 0) throw new Error('invalid deterministic execution timestamp')
  activeMeter = new ExecutionMeter(DEFAULT_CONTRACT_EXECUTION_UNITS)
  activeTimestamp = timestamp
  activeCrypto = randomness ? new DeterministicCrypto(`${randomness}:${seed}`) : undefined
}

const cloneState = (value) => structuredClone(value)

// Only this worker realm is locked down. Never import endowed application
// modules into a guest, or share a mutable global object across implementations.
function evaluateContract(address: string, source: string) {
  if (!pqGenesis&&!h3Genesis) {
    const legacy = new Function('__lfcMeter', 'Date', 'crypto', source)
    return legacy(meterBridge, dateBridge, cryptoBridge)
  }
  const realm = new Compartment()
  Object.defineProperties(realm.globalThis, {
    __lfcMeter: { value: harden(meterBridge) },
    Date: { value: harden(dateBridge) },
    crypto: { value: harden(cryptoBridge) },
    state: { get: () => cloneState(globalThis.state) },
    msg: { get: () => {
      const current = globalThis.msg
      if (!current || current.contract !== address) throw new Error('Inactive contract context')
      const invoke = async (method: 'call' | 'staticCall', args: unknown[]) => {
        if (!activeMeter || globalThis.msg !== current) throw new Error('Expired contract call')
        if (method === 'call' && !activeExecution) throw new Error('Mutation outside transaction')
        return cloneState(await current[method](...cloneState(args)))
      }
      return harden({ contract: address, sender: current.sender,
        call: (...args) => invoke('call', args), staticCall: (...args) => invoke('staticCall', args) })
    } }
  })
  return realm.evaluate('(function () {\n' + source + '\n})()')
}

const blockSubsidy = (block: { protocolVersion: string; reward: unknown }): bigint => {
  if (!supportsMonetaryPolicy(block.protocolVersion)) return 0n
  const reward = block.reward
  if ((typeof reward !== 'bigint' && !(typeof reward === 'number' && Number.isSafeInteger(reward)) &&
    !(typeof reward === 'string' && /^(0|[1-9]\d*)$/.test(reward))) || BigInt(reward) < 0n)
    throw new Error('Invalid canonical block subsidy')
  return BigInt(reward)
}

const snapshotCounters = () => ({
  nativeBurns,
  nativeCalls,
  nativeMints,
  nativeTransfers,
  totalBurnAmount,
  totalMintAmount,
  totalTransactions,
  totalTransferAmount
})

const instantiateContract = async (hash: string, state?) => {
  const definition = contractDefinitions[hash]
  if (!definition) throw new Error(`missing contract definition for ${hash}`)
  const params = cloneState(definition.constructorParameters)
  if (state !== undefined) params.push(cloneState(state))
  globalThis.msg = createMessage(definition.creator, hash)
  globalThis.state = await createState()
  const instance = await new definition.Contract(...params)
  if (pqGenesis||h3Genesis) activeMeter.assertWithinLimit()
  contracts[hash] = instance
  return contracts[hash]
}

const snapshotContract = (contract: string) => {
  if (!activeExecution || activeExecution.snapshots.has(contract) || activeExecution.deployed.has(contract)) return
  if (!contracts[contract]) throw new Error(`contract ${contract} is not loaded`)
  activeExecution.snapshots.set(contract, cloneState(contracts[contract].state))
}

const rollbackExecution = async () => {
  const snapshots = [...activeExecution.snapshots.entries()]
  for (const contract of activeExecution.deployed) {
    delete contracts[contract]
    delete contractDefinitions[contract]
  }
  ;({
    nativeBurns,
    nativeCalls,
    nativeMints,
    nativeTransfers,
    totalBurnAmount,
    totalMintAmount,
    totalTransactions,
    totalTransferAmount
  } = activeExecution.counters)
  beginExecution(`rollback:${activeExecution.seed}`, activeExecution.timestamp, activeExecution.randomness)
  for (const [contract, state] of snapshots) await instantiateContract(contract, state)
}

const runAtomicMutation = async (seed: string, contract: string, callback) => {
  if (activeExecution) return callback()
  const timestamp = Number(lastBlock.timestamp ?? 0)
  activeExecution = { counters: snapshotCounters(), deployed: new Set(), snapshots: new Map(), seed, timestamp }
  beginExecution(seed, timestamp)
  try {
    snapshotContract(contract)
    const result = await callback()
    if (pqGenesis||h3Genesis) activeMeter.assertWithinLimit()
    return result
  } catch (error) {
    await rollbackExecution()
    throw error
  } finally {
    activeExecution = undefined
    activeMeter = undefined
  }
}

const get = async ({ contract, method, params }) => {
  const topLevelRead = !activeMeter
  if (topLevelRead) beginExecution(`read:${contract}:${method}:${JSON.stringify(params ?? [], jsonStringifyBigInt)}`)
  try {
    const member = contracts[contract][method]
    const result = await (typeof member === 'function' ? member.apply(contracts[contract], params ?? []) : member)
    if (pqGenesis||h3Genesis) activeMeter.assertWithinLimit()
    return result
  } finally {
    if (topLevelRead) {
      activeMeter = undefined
    }
  }
}

const respond = (id, value) => {
  worker.postMessage({
    type: 'response',
    value,
    id
  })
}

const askFor = (question, input?) =>
  new Promise((resolve, reject) => {
    const id = globalThis.crypto.randomUUID()
    const onResponse = result => {
      pubsub.unsubscribe(id, onResponse)
      if (result.error) reject(new Error(result.error))
      else resolve(result.input)
    }
    pubsub.subscribe(id, onResponse)
    worker.postMessage({
      type: 'ask',
      question,
      input,
      id
    })
  })

const resolveContract = (hash) => askFor('contract', hash)

const runTask = async (id, taskName, input) => {
  try {
    const result = await _[taskName](input)
    respond(id, result)
  } catch (e) {
    worker.postMessage({
      type: `${taskName}Error`,
      message: e.message,
      transactionHash: e.transactionHash,
      id
    })
  }
}

let taskQueue = Promise.resolve()
const queueTask = (id, taskName, input) => {
  taskQueue = taskQueue.then(() => runTask(id, taskName, input))
}
const queueRead = (id, input) => {
  taskQueue = taskQueue.then(() => runTask(id, 'get', input))
}


const addToWantList = (hash) => {
  worker.postMessage({
    type: 'addToWantList',
    hash
  })
}

export interface TransactionExecution {
  hash: string
  from: string
  to: string
  method: string
  params: unknown[]
  timestamp: number
  feePayments: { payments: Array<{ to: string; amount: bigint }>; burned: bigint }
}

let upgrades: Upgrades = { versions: {}, ballots: {} }
const implementation = (address: string) => upgrades.versions[address]?.at(-1) ?? address
const originalCode = (address: string) => {
  const name = Object.keys(pqGenesis.addresses).find(key => pqGenesis.addresses[key] === address)
  return name ? pqGenesis.bytecodes[name] : deployments[address]
}
const same = (left, right) => {
  const a = encodeValue(left), b = encodeValue(right)
  return a.length === b.length && a.every((byte, i) => byte === b[i])
}

function validateNative(address: string, previous, candidate) {
  // Existing native state and public API are protocol dependencies. Migrations
  // may add fields but cannot rewrite e.g. balances, validators or role grants.
  for (const [key, value] of Object.entries(previous.state)) {
    if (!Object.hasOwn(candidate.state, key) || !same(candidate.state[key], value))
      throw new Error('Native upgrade changed protected state: ' + key)
  }
  for (let proto = Object.getPrototypeOf(previous); proto && proto !== Object.prototype; proto = Object.getPrototypeOf(proto)) {
    for (const key of Object.getOwnPropertyNames(proto)) {
      if (key === 'constructor') continue
      const old = Object.getOwnPropertyDescriptor(proto, key)
      let replacement
      for (let p = Object.getPrototypeOf(candidate); p && p !== Object.prototype && !replacement; p = Object.getPrototypeOf(p))
        replacement = Object.getOwnPropertyDescriptor(p, key)
      if (!replacement || typeof replacement.value !== typeof old.value || typeof replacement.get !== typeof old.get)
        throw new Error('Missing native member: ' + key)
    }
  }
  if (address === addresses.validators && !same(previous.validators, candidate.validators))
    throw new Error('Upgrade changed validator membership')
  if (address === nativeToken && (candidate.totalSupply !== previous.totalSupply ||
      candidate.targetSupply !== previous.targetSupply ||
      !candidate.hasRole(MONETARY_POLICY_AUTHORITY, 'MINT') || !candidate.hasRole(MONETARY_POLICY_AUTHORITY, 'BURN')))
    throw new Error('Upgrade changed monetary policy')
}

async function changeImplementation(sender: string, method: string, params: unknown[], members: string[]) {
  const [address, current, next, code, additions] = params
  const voting = method === 'voteUpgrade'
  if (params.length !== (voting ? 3 : 5) || !validImplementation(address) || !Object.hasOwn(contracts, address) ||
      current !== implementation(address) || !validImplementation(next) || current === next)
    throw new Error('Invalid or stale contract upgrade')
  const original = new ContractMessage(originalCode(address)).decoded
  const { policy } = linkedParts(original.contract)
  const native = Object.values(pqGenesis.addresses).includes(address)
  if (policy === 'immutable' || (native && policy !== 'governance')) throw new Error('Immutable contract')
  const height = Number(lastBlock.index) + 1
  const ballots = { ...upgrades.ballots }
  if (voting) {
    if (policy !== 'governance') throw new Error('Contract has no validator governance')
    ballots[address] = recordVote(ballots[address], members, { voter: sender, implementation: next, height })
    upgrades = { ...upgrades, ballots }
    return
  }
  if (policy === 'governance') requireApproval(ballots[address], members, next, height)
  else if (original.creator !== sender) throw new Error('Only the original owner may upgrade')
  const verified = await verifyDeployment(original.creator, [next, code, original.constructorParameters, additions],
    { ...pqGenesis.libraries, ...libraries })
  if (linkedParts(verified.message.decoded.contract).policy !== policy) throw new Error('Upgrade policy mismatch')
  const previous = contracts[address]
  const before = cloneState(previous.state)
  const blocked = () => { throw new Error('Contract calls disabled during upgrade') }
  globalThis.msg = Object.freeze({ sender: original.creator, contract: address, call: blocked, staticCall: blocked })
  globalThis.state = { peers: [], lastBlock: { index: lastBlock.index, hash: lastBlock.hash } }
  const source = instrumentContractSource(verified.source, true)
  const Replacement = evaluateContract(address, source)
  const migrated = Object.hasOwn(Replacement, 'migrate') ? Replacement.migrate(cloneState(before)) : before
  if (!migrated || typeof migrated !== 'object' || Array.isArray(migrated) || migrated instanceof Promise)
    throw new Error('Expected synchronous migration returning state')
  const candidate = new Replacement(...cloneState(original.constructorParameters), cloneState(migrated))
  if (candidate.creator !== original.creator || !same(candidate.state, migrated))
    throw new Error('Upgrade did not preserve creator or restore migrated state')
  if (native) validateNative(address, previous, candidate)
  activeMeter.assertWithinLimit()
  // Everything above can fail. Publish the new definition only after all checks.
  delete ballots[address]
  const versions = { ...upgrades.versions, [address]: [...(upgrades.versions[address] ?? []), next] }
  if (!Object.values(pqGenesis.addresses).includes(next))
    deployments = { ...deployments, [next]: verified.message.encoded.toString() }
  libraries = { ...libraries, ...verified.libraries }
  upgrades = { versions, ballots }
  contractDefinitions[address] = { ...contractDefinitions[address], Contract: Replacement }
  contracts[address] = candidate
}

function verifyUpgradeHistory(state, height: number) {
  if (!upgrades || !upgrades.ballots || !upgrades.versions ||
      [upgrades.versions, upgrades.ballots].some(map => typeof map !== 'object' || Array.isArray(map)))
    throw new Error('Invalid upgrade checkpoint')
  const known = new Set(Object.keys(state))
  for (const [address, history] of Object.entries(upgrades.versions)) {
    if (!known.has(address) || !Array.isArray(history) || !history.length)
      throw new Error('Invalid contract upgrade history')
    const original = new ContractMessage(originalCode(address)).decoded
    const { policy } = linkedParts(original.contract)
    let previous = address
    for (const hash of history) {
      if (!validImplementation(hash) || hash === previous || !originalCode(hash))
        throw new Error('Invalid contract implementation')
      const next = new ContractMessage(originalCode(hash)).decoded
      if (policy === 'immutable' || policy !== linkedParts(next.contract).policy ||
          original.creator !== next.creator || !same(original.constructorParameters, next.constructorParameters))
        throw new Error('Checkpoint implementation mismatch')
      previous = hash
    }
  }
  for (const [address, ballot] of Object.entries(upgrades.ballots)) {
    if (!known.has(address) || linkedParts(new ContractMessage(originalCode(address)).decoded.contract).policy !== 'governance')
      throw new Error('Invalid upgrade ballot target')
    checkBallot(ballot, height)
  }
}

const _ = {
  get,
  runContract: async ({ decoded, hash, encoded }, state?) => {
    const topLevelDeployment = !activeExecution
    try {
      if(h3Genesis){
        if(!(encoded instanceof Uint8Array)||!Object.values(h3Genesis.addresses).includes(hash)||pqH3ContentId('contract',encoded)!==hash)throw new Error('Invalid H3 pinned contract identity')
        const canonical=new ContractMessage(Uint8Array.from(encoded));if(!h3Equal(encoded,canonical.encode()))throw new Error('Noncanonical H3 contract bytes');decoded=canonical.decoded
      }
      if (topLevelDeployment) beginExecution(`deploy:${hash}`, Number(lastBlock.timestamp ?? 0))
      const codeHash = implementation(hash)
      const cached = readOnly ? readCodeCache.get(codeHash) : undefined
      const source = cached?.source ?? instrumentContractSource(pqGenesis
        ? resolveContractSource(decoded.contract, { ...pqGenesis.libraries, ...libraries })
        : new TextDecoder().decode(decoded.contract), Boolean(pqGenesis||h3Genesis))
      if (readOnly && !cached) {
        const size = encoded.byteLength + source.length * 2
        if (size <= 8 * 1024 * 1024) {
          while (readCodeCache.size && (readCodeCache.size >= 128 || readCodeBytes + size > 8 * 1024 * 1024)) {
            const oldest = readCodeCache.keys().next().value
            readCodeBytes -= readCodeCache.get(oldest).size
            readCodeCache.delete(oldest)
          }
          readCodeCache.set(codeHash, { decoded: cloneState(decoded), encoded: encoded.slice(), source, size })
          readCodeBytes += size
        }
      }
      const Contract = evaluateContract(hash, source)
      if (activeExecution && !contractDefinitions[hash]) activeExecution.deployed.add(hash)
      contractDefinitions[hash] = {
        Contract,
        constructorParameters: [...decoded.constructorParameters],
        creator: decoded.creator
      }
      await instantiateContract(hash, state)

      debug(`loaded contract: ${hash} size: ${formatBytes(encoded.length)}`)
    } catch (e) {
      if (!readOnly) console.log(e)
      worker.postMessage({
        type: 'contractError',
        message: e.message,
        hash
      })
      throw e
    } finally {
      if (topLevelDeployment) {
        activeMeter = undefined
        activeCrypto = undefined
      }
    }
  },
  execute: async ({ contract, method, params, sender, executionSeed, executionTimestamp, executionRandomness }) => {
    if (readOnly) throw new Error('Read-only worker cannot execute canonical transactions')
    const topLevel = !activeExecution
    const factory = pqGenesis && contract === addresses.contractFactory
    const registering = factory && method === 'registerContract'
    if (factory && (method === 'upgradeContract' || method === 'voteUpgrade'))
      throw new Error('Upgrade requires a signed transaction in a block')
    if (registering && !topLevel) throw new Error('Deployment requires a signed top-level transaction')
    const previousLibraries = libraries, previousDeployments = deployments
    try {
      if (topLevel) {
        const seed = executionSeed ?? `${contract}:${method}:${JSON.stringify(params, jsonStringifyBigInt)}`
        const timestamp = Number(executionTimestamp ?? lastBlock.timestamp ?? 0)
        activeExecution = {
          counters: snapshotCounters(),
          deployed: new Set(),
          snapshots: new Map(),
          seed,
          timestamp,
          randomness: executionRandomness
        }
        beginExecution(seed, timestamp, executionRandomness)
      }
      let result

      if (registering) {
        const { address, message, libraries: additions } = await verifyDeployment(sender, params,
          { ...pqGenesis.libraries, ...libraries })
        if (Object.hasOwn(contracts, address)) throw new Error('Duplicate contract deployment')
        libraries = { ...libraries, ...additions }
        deployments = { ...deployments, [address]: message.encoded.toString() }
        await _.runContract({ hash: address, decoded: message.decoded, encoded: message.encoded })
        if (contracts[address].creator !== sender || !contracts[address].state ||
          typeof contracts[address].state !== 'object') throw new Error('Invalid contract creator or state')
        params = [address]
      }
      if (sender) globalThis.msg = createMessage(sender, contract)
      snapshotContract(contract)

      // don't execute the method on a proxy
      if (contracts[contract].fallback) {
        result = await contracts[contract].fallback(method, params)
      } else {
        result = await contracts[contract][method](...params)
      }
      if (pqGenesis||h3Genesis) activeMeter.assertWithinLimit()
      if (contract === nativeToken) {
        nativeCalls += 1n
        if (method === 'burn') {
          nativeBurns = nativeBurns += 1n
          totalBurnAmount += BigInt(params[1])
        }
        if (method === 'mint') {
          nativeMints = nativeMints += 1n
          totalMintAmount += BigInt(params[1])
        }
        if (method === 'transfer') {
          nativeTransfers = nativeTransfers += 1n
          totalTransferAmount += BigInt(params[1])
        }
        if (method === 'transferFrom') {
          nativeTransfers = nativeTransfers += 1n
          totalTransferAmount += BigInt(params[2])
        }

        // if (method === 'transferFrom') {
        //   nativeTransfers = nativeTransfers += 1n
        //   totalTransferAmount += params[1]
        // }
      }
      totalTransactions += 1n
      // state.put(result)
      return result
    } catch (e) {
      if (topLevel && activeExecution) {
        libraries = previousLibraries
        deployments = previousDeployments
        await rollbackExecution()
      }
      console.log({ e })
      throw new Error(
        `error: ${e.message}
        contract: ${contract}
        method: ${method}
        params: ${JSON.stringify(params, jsonStringifyBigInt, '\t')}
        `
      )
    } finally {
      if (topLevel) {
        activeExecution = undefined
        activeMeter = undefined
        activeCrypto = undefined
      }
    }
  },
  collectFee: async ({ from, payments, burned = 0n }) => {
    if (readOnly) throw new Error('Read-only worker cannot collect fees')
    burned = BigInt(burned)
    const seed = `fee:${from}:${JSON.stringify(payments, jsonStringifyBigInt)}:${burned}`
    return runAtomicMutation(seed, nativeToken, () => {
      const total = payments.reduce((sum, payment) => sum + BigInt(payment.amount), burned)
      const balance = BigInt(contracts[nativeToken].balanceOf(from) || 0n)
      if (balance < total) throw new Error(`insufficient balance for transaction fee: need ${total}, got ${balance}`)

      globalThis.msg = createMessage(from, nativeToken)
      for (const payment of payments) {
        const amount = BigInt(payment.amount)
        if (amount > 0n) contracts[nativeToken].transfer(payment.to, amount)
      }
      if (burned > 0n) {
        globalThis.msg = createMessage(MONETARY_POLICY_AUTHORITY, nativeToken)
        contracts[nativeToken].burn(from, burned)
      }
      return total
    })
  },
  executeTransactions: async (transactions: TransactionExecution[]) => {
    if (readOnly) throw new Error('Read-only worker cannot execute canonical transactions')
    if (!Array.isArray(transactions) || transactions.length > MAX_BLOCK_TRANSACTIONS)
      throw new Error('Invalid transaction execution batch')
    const isUpgrade = (tx: TransactionExecution) => pqGenesis && tx.to === addresses.contractFactory &&
      (tx.method === 'voteUpgrade' || tx.method === 'upgradeContract')
    // One immutable electorate per block; a call earlier in the batch cannot
    // authorize its own validator set. Nested calls never enter this path.
    const members = transactions.some(isUpgrade)
      ? cloneState(await get({ contract: addresses.validators, method: 'validators', params: [] })) : []
    for (const transaction of transactions) {
      try {
        const { payments, burned } = transaction.feePayments
        if (payments.length || burned > 0n) await _.collectFee({ from: transaction.from, payments, burned })
        if (isUpgrade(transaction)) {
          const previousMessage = globalThis.msg, previousState = globalThis.state
          beginExecution(transaction.hash, transaction.timestamp)
          try {
            await changeImplementation(transaction.from, transaction.method, transaction.params, members)
            totalTransactions++
          } finally {
            activeMeter = undefined
            activeCrypto = undefined
            globalThis.msg = previousMessage
            globalThis.state = previousState
          }
          continue
        }
        await _.execute({
          contract: transaction.to, method: transaction.method, params: transaction.params,
          sender: transaction.from, executionSeed: transaction.hash, executionTimestamp: transaction.timestamp,
          executionRandomness: undefined
        })
      } catch (error) {
        throw Object.assign(new Error(`Transaction ${transaction.hash} execution failed: ${error.message}`), {
          transactionHash: transaction.hash
        })
      }
    }
    // Discard votes when membership changes, even if a future block reinstates
    // exactly the same validators. Never revive the old electorate's approvals.
    if (pqGenesis && Object.keys(upgrades.ballots).length) {
      const current = await get({ contract: addresses.validators, method: 'validators', params: [] })
      const id = electorate(current)
      const ballots = Object.fromEntries(Object.entries(upgrades.ballots).filter(([, ballot]) => ballot.electorate === id))
      upgrades = { ...upgrades, ballots }
    }
    return true
  },
  settleRewards: async ({ rewards }) => {
    if (readOnly) throw new Error('Read-only worker cannot mint rewards')
    const seed = `rewards:${JSON.stringify(rewards, jsonStringifyBigInt)}`
    return runAtomicMutation(seed, nativeToken, () => {
      globalThis.msg = createMessage(MONETARY_POLICY_AUTHORITY, nativeToken)
      let minted = 0n
      for (const [validator, rawAmount] of rewards) {
        const amount = BigInt(rawAmount)
        if (amount > 0n) contracts[nativeToken].mint(validator, amount)
        minted += amount
      }
      return minted
    })
  },
  initH3: async (message:{genesis:Uint8Array;expectedChainId:string})=>{
    if(!h3Requested||legacyRequested||genesisInitialized||h3Genesis||h3Failed)throw new Error('H3 worker requires a fresh dedicated process')
    if(!h3Exact(message,['genesis','expectedChainId']))throw new Error('H3 worker requires exact genesis bytes and separate pin')
    try{
      const verified=validatePqH3Genesis(message.genesis,message.expectedChainId)
      lockdown()
      h3Genesis=verified;addresses=verified.addresses;nativeToken=addresses.nativeToken;genesisInitialized=true
      const globals=globalThis as typeof globalThis & {peerid:string;blocks:unknown[]}
      globals.peerid='leofcoin:research:h3:worker'
      nativeCalls=nativeMints=nativeBurns=nativeTransfers=totalTransactions=0n
      totalBurnAmount=totalMintAmount=totalTransferAmount=totalBlocks=protocolMintAmount=0n
      blocks=[];globals.blocks=blocks
      for(const name of Object.keys(verified.addresses) as PqH3GenesisName[]){
        const encoded=pqH3GenesisContractBytes(verified,name)
        await _.runContract({hash:verified.addresses[name],encoded,decoded:undefined})
      }
      if(verified.validatorPolicy){
        const initial=initializeH3Membership(verified),escrow=h3StakeEscrow(verified)
        if(BigInt(await get({contract:nativeToken,method:'balanceOf',params:[escrow]})??0n)!==0n)throw new Error('H3 genesis escrow must be empty')
        await runAtomicMutation('h3:initial-stakes:'+verified.chainId,nativeToken,async()=>{
          for(const candidate of initial.candidates)await _.execute({contract:nativeToken,method:'transfer',params:[escrow,candidate.stake],sender:candidate.account,
            executionSeed:'h3:initial-stake:'+candidate.account,executionTimestamp:0,executionRandomness:undefined})
          if(BigInt(await get({contract:nativeToken,method:'balanceOf',params:[escrow]})??0n)!==h3MembershipStake(verified,initial))throw new Error('H3 initial escrow mismatch')
        })
        h3Membership=initial
      }
      h3Ready=true;return true
    }catch(error){h3Failed=true;throw error}
  },
  snapshotH3:async()=>{
    const genesis=requireH3(),snapshot=await _.snapshot()
    return {profile:PQ_H3_PROFILE,chainId:genesis.chainId,tip:h3Parent?.block.id??'0x0',
      nonces:[...h3Nonces.entries()].sort((a,b)=>a[0]<b[0]?-1:a[0]>b[0]?1:0),committed:[...h3Committed].sort(),...(h3Membership?{membership:h3Membership}:{}),...(genesis.contractPolicy?{contracts:structuredClone(h3Contracts)}:{}),...(h3GatewayRegistry?{gatewayAccessDigest:h3GatewayRegistryDigest(genesis,h3GatewayRegistry)}:{}),...(h3Payments?{paymentsDigest:h3CertifiedPaymentsDigest(genesis,h3Payments),paymentEscrowBaseline:h3Payments.escrowBaseline}:{}),snapshot}
  },
  beginH3CheckpointImport:async(input:{root:Uint8Array})=>{
    const genesis=requireH3()
    if(h3Parent||checkpointImport||!h3Exact(input,['root']))throw Error('Fresh isolated H3 checkpoint worker required')
    // Public import remains unreachable until a future separately qualified
    // release embeds an independently established activation root.
    const isPublic=genesis.chainId===publicChainId,pin=isPublic?H3_PUBLIC_CHECKPOINT_ROOT_ID:syntheticCheckpointRootPin
    if(!pin)throw Error('Independently pinned checkpoint import not activated')
    try{const anchor=openH3CheckpointRoot(genesis,input.root,pin);if(isPublic&&!isConfiguredH3CheckpointAnchor(anchor))throw Error('Public checkpoint root not configured');checkpointImport={anchor,chunks:[],bytes:0};return true}catch(error){h3Failed=true;throw error}
  },
  advanceH3CheckpointImport:async(input:{certificate:Uint8Array})=>{
    requireH3();const pending=checkpointImport
    if(!pending||h3Parent||pending.chunks.length||!h3Exact(input,['certificate']))throw Error('Checkpoint proof stage unavailable')
    try{
      const minimum=pending.proof?{height:pending.proof.height,blockId:pending.proof.blockId,checkpointId:pending.proof.id}:undefined
      const proof=verifyH3CheckpointCertificate(pending.anchor,input.certificate,minimum)
      if(proof.boundary)pending.anchor=advanceH3CheckpointAnchor(pending.anchor,proof)
      pending.proof=proof;return {id:proof.id,height:proof.height,state:proof.state}
    }catch(error){h3Failed=true;throw error}
  },
  appendH3CheckpointChunk:async(input:{chunk:H3CheckpointChunk})=>{
    requireH3();const pending=checkpointImport
    if(!pending?.proof||h3Parent||!h3Exact(input,['chunk']))throw Error('Checkpoint chunk stage unavailable')
    try{
      if(pending.proof.state.byteLength>64*1024*1024||input.chunk.index!==pending.chunks.length)throw Error('Checkpoint chunk exceeds local bounded import or is unordered')
      const bytes=verifyH3CheckpointChunk(pending.proof.state,input.chunk);pending.chunks.push(bytes);pending.bytes+=bytes.length;return pending.chunks.length
    }catch(error){h3Failed=true;throw error}
  },
  restoreH3Checkpoint:async(input:{record:H3Apply})=>{
    const genesis=requireH3(),pending=checkpointImport
    if(!pending?.proof||h3Parent||!h3Exact(input,['record'])||!h3Exact(input.record,['block','round','certificate','transactions']))throw Error('Checkpoint restore unavailable')
    try{
      const proof=pending.proof
      if(pending.bytes!==proof.state.byteLength||pending.chunks.length!==proof.state.count)throw Error('Incomplete checkpoint state chunks')
      const assembled=new Uint8Array(pending.bytes);let offset=0;for(const chunk of pending.chunks){assembled.set(chunk,offset);offset+=chunk.length}pending.chunks=[]
      const authenticated=h3CheckpointAuthenticatedState(genesis,proof,assembled),state=authenticated.state as any,stateBytes=authenticated.raw
      const membership=restoreH3CheckpointMembership(genesis,proof,assembled),cert=verifyH3CheckpointParent(genesis,proof,input.record)
      const block=cert.block,snap=state?.snapshot,previous=await _.snapshotH3(),gatewayEnabled=h3GatewayEnabledAt(genesis,block.index),paymentsEnabled=h3PaymentsEnabledAt(genesis,block.index)
      const optional=['membership',...(genesis.contractPolicy?['contracts']:[]),...(gatewayEnabled?['gatewayAccess']:[]),...(paymentsEnabled?['payments']:[])]
      if(!h3Exact(state,['profile','chainId','tip','nonces','committed','snapshot',...optional])||state.profile!==PQ_H3_PROFILE||state.chainId!==genesis.chainId||state.tip!==block.id||
        !h3Exact(snap,['lastBlock','states','info'])||!h3Exact(snap.states,Object.values(genesis.addresses))||!h3Exact(snap.info,[...Object.keys(snapshotCounters()),'totalBlocks'])||
        !h3Exact(snap.lastBlock,['index','previousHash','timestamp','producer','transactions','protocolVersion','reward','fees','hash']))throw Error('Invalid canonical checkpoint state schema')
      const last=snap.lastBlock
      if(last.index!==block.index||last.previousHash!==block.previousHash||last.timestamp!==block.timestamp||last.producer!==block.producer||last.hash!==block.id||last.protocolVersion!==PQ_H3_VERSION||last.reward!==0n||last.fees!==0n||
        !h3Equal(encodeValue(last.transactions),encodeValue(block.transactionIds)))throw Error('Checkpoint tip mismatch')
      if(!Array.isArray(state.nonces)||!Array.isArray(state.committed))throw Error('Checkpoint transaction metadata missing')
      const nonces=new Map<string,number>(),committed=new Set<string>();let earlier='',total=0n
      for(const row of state.nonces){if(!Array.isArray(row)||row.length!==2)throw Error('Invalid checkpoint nonce row');assertPqH3Address(row[0]);if(row[0]<=earlier||!Number.isSafeInteger(row[1])||row[1]<1)throw Error('Invalid checkpoint nonce');earlier=row[0];total+=BigInt(row[1]);nonces.set(row[0],row[1])}
      earlier='';for(const id of state.committed){if(typeof id!=='string'||!/^lfc-pq-research-h3:transaction:[0-9a-f]{128}$/.test(id)||id.length!=='lfc-pq-research-h3:transaction:'.length+128||id<=earlier)throw Error('Invalid checkpoint committed set');earlier=id;committed.add(id)}
      if(total!==BigInt(committed.size)||!block.transactionIds.every(id=>committed.has(id)))throw Error('Invalid checkpoint transaction count')
      if(Object.values(snap.info).some(v=>typeof v!=='bigint'||v<0n)||snap.info.totalBlocks!==block.index+1n||(snap.info.totalTransactions<previous.snapshot.info.totalTransactions||snap.info.totalTransactions>total+previous.snapshot.info.totalTransactions)||snap.info.totalMintAmount!==0n||snap.info.totalBurnAmount!==0n||snap.info.nativeMints!==0n||snap.info.nativeBurns!==0n)throw Error('Invalid checkpoint accounting')
      // H3 only mutates native token balances and separate typed registries;
      // never roles, supply or approvals. For the one mutable contract validate the
      // complete immutable surface and nonnegative conserved balances.
      for(const address of Object.values(genesis.addresses))if(address!==nativeToken&&!h3Equal(encodeValue(snap.states[address]),encodeValue(previous.snapshot.states[address])))throw Error('Unexpected non-token checkpoint state')
      const token=snap.states[nativeToken],initial=previous.snapshot.states[nativeToken]
      if(!h3Exact(token,Object.keys(initial)))throw Error('Checkpoint token state shape mismatch')
      for(const k of Object.keys(initial))if(k!=='balances'&&k!=='holders'&&!h3Equal(encodeValue(token[k]),encodeValue(initial[k])))throw Error('Immutable checkpoint token field changed')
      if(!token.balances||typeof token.balances!=='object'||Array.isArray(token.balances))throw Error('Checkpoint balances missing')
      let supply=0n,holders=0n
      for(const [address,value] of Object.entries(token.balances)){assertPqH3Address(address);if(typeof value!=='bigint'||value<0n||value>H3_MAX_AMOUNT)throw Error('Invalid checkpoint balance');supply+=value;if(value)holders++}
      if(supply!==token.totalSupply||holders!==token.holders)throw Error('Checkpoint token conservation mismatch')
      if((token.balances[h3StakeEscrow(genesis)]??0n)!==h3MembershipStake(genesis,membership))throw Error('Checkpoint stake escrow mismatch')
      let restoredContracts:Readonly<Record<string,H3PublishedContract>>=Object.freeze({})
      if(genesis.contractPolicy){
        const registry=state.contracts
        if(!registry||typeof registry!=='object'||Array.isArray(registry)||Object.keys(registry).length>H3_MAX_PUBLISHED_CONTRACTS)throw Error('Invalid checkpoint immutable registry')
        const owners=new Map<string,number>(),ids=new Set<string>()
        for(const [address,value] of Object.entries(registry) as [string,H3PublishedContract][]){
          if(!h3Exact(value,['address','creator','source','constructorParameters','state','transactionId'])||address!==value.address||Object.values(genesis.addresses).includes(address)||!committed.has(value.transactionId)||ids.has(value.transactionId))throw Error('Invalid checkpoint contract scope')
          assertPqH3Address(value.creator);ids.add(value.transactionId);const n=(owners.get(value.creator)??0)+1;owners.set(value.creator,n);if(n>H3_MAX_CONTRACTS_PER_CREATOR)throw Error('Checkpoint immutable creator capacity exceeded')
          const inspected=inspectH3RecordContract(value.source,value.constructorParameters)
          if(address!==h3RecordContractAddress(genesis,{from:value.creator,source:value.source,constructorParameters:value.constructorParameters})||!h3Equal(encodeValue(inspected.state),encodeValue(value.state)))throw Error('Invalid checkpoint immutable contract state')
        }
        restoredContracts=Object.freeze(structuredClone(registry))
      }
      let restoredGateway:H3GatewayRegistry|undefined
      if(gatewayEnabled){
        restoredGateway=advanceH3GatewayRegistry(genesis,state.gatewayAccess,block.index)
        if(!h3Equal(encodeValue(restoredGateway),encodeValue(state.gatewayAccess)))throw Error('Invalid checkpoint expired or noncanonical gateway registry')
      }
      let restoredPayments:H3CertifiedPayments|undefined
      if(paymentsEnabled){
        restoredPayments=normalizeH3CertifiedPayments(genesis,state.payments)
        const advanced=advanceH3CertifiedPayments(genesis,restoredPayments,block.index,block.timestamp)
        validateH3PaymentChannelsAt(genesis,restoredPayments.channels,block.index,block.timestamp)
        if(!h3Equal(h3CertifiedPaymentsDigest(genesis,advanced),h3CertifiedPaymentsDigest(genesis,restoredPayments))||
          !h3Equal(encodeValue(restoredPayments,{maxBytes:64*1024*1024,maxDepth:32,maxNodes:2000000}),encodeValue(state.payments,{maxBytes:64*1024*1024,maxDepth:32,maxNodes:2000000}))||
          (token.balances[h3PaymentEscrow(genesis)]??0n)!==h3CertifiedPaymentEscrowBalance(restoredPayments)||
          restoredPayments.mandates.mandates.some(m=>!committed.has(m.id))||restoredPayments.channels.channels.some(c=>!committed.has(c.channelId)))throw Error('Checkpoint native payment state or escrow mismatch')
      }
      // Use the actual pinned genesis contract definition and isolated SES
      // constructor restore path; never instantiate checkpoint-provided code.
      beginExecution('h3:checkpoint-restore:'+block.id,block.timestamp)
      await instantiateContract(nativeToken,token)
      ;({nativeBurns,nativeCalls,nativeMints,nativeTransfers,totalBurnAmount,totalMintAmount,totalTransactions,totalTransferAmount,totalBlocks}=snap.info)
      lastBlock=cloneState(last);blocks.length=0;blocks.push(lastBlock)
      h3Nonces=nonces;h3Committed=committed;h3Parent=cert;h3Membership=membership;h3Contracts=restoredContracts;h3GatewayRegistry=restoredGateway;h3Payments=restoredPayments
      checkpointImport=undefined
      const reconstructed=await _.snapshotH3(),{gatewayAccessDigest,paymentsDigest,paymentEscrowBaseline,...rest}=reconstructed
      const roundTrip=encodeValue({...rest,...(restoredGateway?{gatewayAccess:restoredGateway}:{}),...(restoredPayments?{payments:restoredPayments}:{})},{maxBytes:64*1024*1024,maxDepth:32,maxNodes:2000000})
      if(!h3Equal(roundTrip,stateBytes))throw Error('Checkpoint reconstructed state mismatch')
      return {id:block.id,index:block.index,restored:true}
    }catch(error){h3Failed=true;throw error}
  },
  applyH3:async(input:H3Apply)=>_.executeH3(input,false),
  previewH3:async(input:H3Preview)=>_.executeH3(input,true),
  executeH3:async(input:H3Apply|H3Preview,preview:boolean)=>{
    const genesis=requireH3()
    if(checkpointImport)throw Error('Complete or discard checkpoint import before block execution')
    if(!h3Exact(input,['block','round',preview?'proposal':'certificate','transactions'])||!Array.isArray(input.transactions)||
      input.transactions.length>H3_MAX_BLOCK_TRANSACTIONS)throw new Error('Invalid bounded H3 block execution request')
    const transactions=input.transactions.map(raw=>verifyH3Transaction(genesis,raw))
    const context=h3Membership?h3MembershipRoster(genesis,h3Membership,(h3Parent?.block.index??-1n)+1n):genesis
    const block=verifyH3Block(context,input.block,h3Parent,transactions)
    let certificate:VerifiedH3Certificate|undefined
    if(preview&&'proposal' in input){
      const proposal=verifyH3RoundProposal(context,{index:block.index,round:input.round,blockId:block.id},input.proposal)
      if(proposal.validRound===null&&proposal.from!==block.producer)throw new Error('H3 preview requires block from designated proposer')
    }else if(!preview&&'certificate' in input)certificate=verifyH3Certificate(context,block,input.round,input.certificate)
    else throw new Error('Invalid H3 proof purpose')
    const nonces=new Map(h3Nonces),committed=new Set(h3Committed)
    for(const tx of transactions){
      if(tx.timestamp>block.timestamp)throw new Error('H3 transaction timestamp exceeds block')
      assertPqH3Address(tx.from)
      if(tx.method==='transfer'){
        if(tx.to!==genesis.addresses.nativeToken||tx.amount<=0n||tx.amount>H3_MAX_AMOUNT)throw new Error('Invalid H3 native transfer')
        assertPqH3Address(tx.recipient)
        assertH3PaymentTransferAllowed(genesis,block.index,tx.from,tx.recipient)
      }else if(isH3PaymentOperation(tx)){
        if(!h3PaymentsEnabledAt(genesis,block.index))throw new Error('Native payments not yet active')
      }else if(tx.method==='validator-admission'){
        if(!h3Membership)throw new Error('H3 admission not enabled')
      }else if(tx.method==='gateway-access'){
        if(!h3GatewayEnabledAt(genesis,block.index))throw new Error('H3 gateway contract not active')
      }else if(!genesis.contractPolicy)throw new Error('H3 deployment not enabled')
      if(tx.nonce!==(nonces.get(tx.from)??0)+1||committed.has(tx.id)||!tx.dependsOn.every(dep=>committed.has(dep)))
        throw new Error('Invalid authoritative H3 nonce or dependency')
      nonces.set(tx.from,tx.nonce);committed.add(tx.id)
    }
    let nextMembership=h3Membership
    let nextContracts=h3Contracts
    let nextGateway=h3GatewayEnabledAt(genesis,block.index)?h3GatewayRegistry??initializeH3GatewayRegistry(genesis):undefined
    let nextPayments:H3CertifiedPayments|undefined
    if(h3PaymentsEnabledAt(genesis,block.index)){
      const escrowBalance=BigInt(await get({contract:nativeToken,method:'balanceOf',params:[h3PaymentEscrow(genesis)]})??0n)
      nextPayments=advanceH3CertifiedPayments(genesis,h3Payments??initializeH3CertifiedPayments(genesis,escrowBalance),block.index,block.timestamp,h3Parent?.block.timestamp??block.timestamp)
      if(escrowBalance!==h3CertifiedPaymentEscrowBalance(nextPayments))throw Error('Native payment escrow mismatch before execution')
    }
    const before=encodeValue(await _.snapshot()),previewDone=new Error('H3 preview rollback marker')
    const previewResult={id:block.id,index:block.index,round:input.round,parent:block.previousHash,transactions:transactions.length,preview:true}
    try{
      if(transactions.length)await runAtomicMutation('h3:block:'+block.id,nativeToken,async()=>{
        for(const tx of transactions){
          activeTimestamp=tx.timestamp
          if(tx.method==='transfer'){
            await _.execute({contract:genesis.addresses.nativeToken,method:'transfer',params:[tx.recipient,tx.amount],sender:tx.from,
              executionSeed:tx.id,executionTimestamp:tx.timestamp,executionRandomness:undefined})
          }else if(isH3PaymentOperation(tx)){
            if(!nextPayments)throw Error('Missing certified native payment registry')
            const debit=h3PaymentDebitAccount(genesis,nextPayments,tx)
            const spendable=debit?BigInt(await get({contract:nativeToken,method:'balanceOf',params:[debit]})??0n):0n
            const result=applyH3CertifiedPayment(genesis,nextPayments,tx,block.index,block.timestamp,spendable)
            const count=totalTransactions
            for(const movement of result.movements){
              await _.execute({contract:nativeToken,method:'transfer',params:[movement.recipient,movement.amount],sender:movement.from,
                executionSeed:tx.id,executionTimestamp:block.timestamp,executionRandomness:undefined})
            }
            // One signed operation, potentially two internal native transfers.
            // Native movement counters still measure the actual movements.
            totalTransactions=count+1n
            nextPayments=result.state
            if(BigInt(await get({contract:nativeToken,method:'balanceOf',params:[h3PaymentEscrow(genesis)]})??0n)!==h3CertifiedPaymentEscrowBalance(nextPayments))throw Error('Native payment escrow invariant failed')
          }else if(tx.method==='gateway-access'){
            if(!nextGateway)throw Error('Missing active H3 gateway registry')
            nextGateway=applyH3GatewayAccess(genesis,nextGateway,tx,block.index)
            totalTransactions+=1n
          }else if(tx.method==='deploy-contract'){
            const spendable=BigInt(await get({contract:nativeToken,method:'balanceOf',params:[tx.from]})??0n)
            assertH3DeploymentAdmissible(genesis,tx,nextContracts,spendable)
            nextContracts=Object.freeze({...nextContracts,[tx.contract.address]:tx.contract})
            totalTransactions+=1n
          }else{
            if(!nextMembership)throw new Error('H3 admission not enabled')
            const spendable=BigInt(await get({contract:nativeToken,method:'balanceOf',params:[tx.from]})??0n)
            const result=applyH3Admission(genesis,nextMembership,tx,spendable)
            if(result.movement)await _.execute({contract:nativeToken,method:'transfer',params:[result.movement.recipient,result.movement.amount],sender:result.movement.from,
              executionSeed:tx.id,executionTimestamp:tx.timestamp,executionRandomness:undefined})
            nextMembership=result.membership
          }
        }
        if(nextMembership&&BigInt(await get({contract:nativeToken,method:'balanceOf',params:[h3StakeEscrow(genesis)]})??0n)!==h3MembershipStake(genesis,nextMembership))throw new Error('H3 certified escrow mismatch')
        if(preview)throw previewDone
      })
    }catch(error){
      try{if(!h3Equal(before,encodeValue(await _.snapshot())))h3Failed=true}catch{h3Failed=true}
      if(h3Failed)throw new Error('H3 rollback could not be verified; discard worker and replay')
      if(preview&&error===previewDone)return previewResult
      throw error
    }
    if(preview){
      if(transactions.length||!h3Equal(before,encodeValue(await _.snapshot()))){h3Failed=true;throw new Error('H3 preview rollback could not be verified')}
      return previewResult
    }
    if(!certificate){h3Failed=true;throw new Error('Missing H3 certificate')}
    try{
      // Fixed research economics: zero fee, reward and issuance. This state
      // metadata is derived, never caller supplied or encoded on H3 wire.
      const loaded={index:block.index,previousHash:block.previousHash,timestamp:block.timestamp,producer:block.producer,
        transactions:[...block.transactionIds],protocolVersion:PQ_H3_VERSION,reward:0n,fees:0n,hash:block.id}
      if(nextMembership)nextMembership=advanceH3Membership(genesis,nextMembership,block.index)
      // H3 history lives in the certified durable ledger; the isolated execution
      // worker needs only the current tip, not every empty block in memory.
      blocks.length=0;blocks.push(loaded);lastBlock=loaded;totalBlocks+=1n
      h3Membership=nextMembership
      h3Contracts=nextContracts
      h3GatewayRegistry=nextGateway?advanceH3GatewayRegistry(genesis,nextGateway,block.index):undefined
      h3Payments=nextPayments
      h3Nonces=nonces;h3Committed=committed;h3Parent=certificate
      return {id:block.id,index:block.index,transactions:transactions.length}
    }catch(error){h3Failed=true;throw error}
  },
  init: async (message) => {
    if (message.genesis) {
      if (!genesisInitialized) lockdown()
      const verified = await validatePqGenesis(message.genesis)
      if (genesisInitialized && (!pqGenesis || pqGenesis.chainId !== verified.chainId || !message.readOnly))
        throw new Error('Worker genesis cannot be replaced/reinitialized')
      pqGenesis = verified
      addresses = verified.addresses
      nativeToken = addresses.nativeToken
    } else if (pqGenesis) throw new Error('PQ worker cannot fall back to bundled genesis')
    genesisInitialized = true
    if (readOnly && !message.readOnly) throw new Error('Read-only worker cannot become a canonical worker')
    if (message.readOnly) {
      readOnly = true
      contracts = {}
      contractDefinitions = {}
      activeExecution = undefined
      activeMeter = undefined
      activeCrypto = undefined
    }
    let { peerid, fromState, state, info } = message
    libraries = {}
    deployments = {}
    upgrades = { versions: {}, ballots: {} }
    if (pqGenesis && fromState) {
      upgrades = info?.upgrades
      libraries = info?.libraries ?? {}
      deployments = info?.deployments ?? {}
      // An intra-block static call can see votes before addLoadedBlock advances the tip.
      verifyUpgradeHistory(state, Number(message.lastBlock.index) + (readOnly ? 1 : 0))
      const historical = new Set(Object.values(upgrades.versions).flat())
      const referenced = new Set<string>()
      for (const [hash, encoded] of Object.entries(deployments)) {
        if ((!Object.hasOwn(state, hash) && !historical.has(hash)) || Object.values(pqGenesis.addresses).includes(hash))
          throw new Error('Invalid checkpoint deployment')
        const contract = new ContractMessage(encoded)
        if (await contract.hash() !== hash) throw new Error('Checkpoint deployment hash mismatch')
        for (const digest of linkedParts(contract.decoded.contract).hashes) referenced.add(digest)
      }
      for (const [hash, code] of Object.entries(libraries))
        if (!referenced.has(hash) || Object.hasOwn(pqGenesis.libraries, hash) || typeof code !== 'string' || libraryHash(code) !== hash)
          throw new Error('Invalid checkpoint library')
      for (const digest of referenced)
        if (!Object.hasOwn(libraries, digest) && !Object.hasOwn(pqGenesis.libraries, digest)) throw new Error('Missing checkpoint library')
      for (const address of Object.keys(state))
        if (!Object.values(pqGenesis.addresses).includes(address) && !Object.hasOwn(deployments, address))
          throw new Error('Missing checkpoint deployment')
    }
    if (readOnly) readBaseline = stateFingerprint(state)

    globalThis.peerid = peerid

    nativeCalls = BigInt(info?.nativeCalls ?? 0)
    nativeMints = BigInt(info?.nativeMints ?? 0)
    nativeBurns = BigInt(info?.nativeBurns ?? 0)
    nativeTransfers = BigInt(info?.nativeTransfers ?? 0)
    totalTransactions = BigInt(info?.totalTransactions ?? 0)
    totalBurnAmount = BigInt(info?.totalBurnAmount ?? 0)
    totalMintAmount = BigInt(info?.totalMintAmount ?? 0)
    totalTransferAmount = BigInt(info?.totalTransferAmount ?? 0)
    totalBlocks = BigInt(info?.totalBlocks ?? 0)

    if (fromState) {
      if (message.lastBlock) {
        lastBlock = message.lastBlock
      }

      const setState = async (address, state?) => {
        const codeHash = implementation(address)
        if (readOnly && readCodeCache.has(codeHash)) {
          // Re-evaluate the cached instrumented source, never reuse a live class:
          // static fields and lexical closure variables must not leak between reads.
          const cached = readCodeCache.get(codeHash)
          await _.runContract({ hash: address, decoded: cached.decoded, encoded: cached.encoded }, state)
          return
        }
        const contractBytes = deployments[codeHash] ?? await resolveContract(codeHash)
        if (!contractBytes || contractBytes === address) {
          addToWantList(address)
          throw new Error(`Checkpoint contract unavailable: ${address}`)
        }
        const contract = await new ContractMessage(contractBytes)
        if (await contract.hash() !== codeHash) throw new Error(`Checkpoint contract hash mismatch: ${address}`)

        await _.runContract({ hash: address, decoded: contract.decoded, encoded: contract.encoded }, state)
      }

      const entries = Object.entries(state)
      if (entries.length > 0) {
        for (const [address, value] of entries) {
          await setState(address, value)
        }
      }

      if (!contracts[addresses.contractFactory]) await setState(addresses.contractFactory)
      if (!contracts[addresses.nameService]) await setState(addresses.nameService)
      if (!contracts[addresses.validators]) await setState(addresses.validators)
      if (!contracts[addresses.nativeToken]) await setState(addresses.nativeToken)
      if (addresses.dexFactory && !contracts[addresses.dexFactory]) await setState(addresses.dexFactory)
      // contracts = await Promise.all(
      //   contracts.map(async (contract) => {
      //     contract = await new ContractMessage(new Uint8Array(contract.split(',')))
      //     await _.runContract({ decoded: contract.decoded, encoded: contract.encoded, hash: await contract.hash() })
      //     return contract
      //   })
      // )
    } else {
      const initialContracts = pqGenesis
        ? [
            pqGenesis.bytecodes.contractFactory,
            pqGenesis.bytecodes.nativeToken,
            pqGenesis.bytecodes.nameService,
            pqGenesis.bytecodes.validators,
            ...(pqGenesis.bytecodes.dexFactory ? [pqGenesis.bytecodes.dexFactory] : [])
          ]
        : [contractFactoryMessage, nativeTokenMessage, nameServiceMessage, validatorsMessage]
      if (!pqGenesis && addresses.dexFactory) {
        const message = (bytecodes as Record<string, string>).dexFactory
        if (!message) throw new Error('DEX genesis factory bytecode is missing')
        initialContracts.push(message)
      }
      for (const contract of initialContracts) {
        const contractMessage: ContractMessage = await new ContractMessage(new Uint8Array(contract.split(',')))
        await _.runContract({
          decoded: contractMessage.decoded,
          encoded: contractMessage.encoded,
          hash: await contractMessage.hash()
        })
      }
    }
    // Startup only restores a verified checkpoint. Unapplied blocks are executed
    // by Chain's canonical application path, never by a second replay engine.
    blocks = message.blocks ?? []
    if (message.previewOnly && (!pqGenesis || !fromState || readOnly || !message.lastBlock ||
      !Array.isArray(blocks) || blocks.length !== 0)) throw new Error('Invalid preview seed')
    if (!readOnly && !message.previewOnly && (!Array.isArray(blocks) || blocks.length !== Number(lastBlock.index) + 1 ||
      (blocks.length && blocks.at(-1)?.hash !== lastBlock.hash))) throw new Error('Checkpoint history does not match tip')
    for (let index = 0; index < blocks.length; index++) {
      if (Number(blocks[index]?.index) !== index ||
        blocks[index].previousHash !== (index ? blocks[index - 1].hash : '0x0'))
        throw new Error('Invalid checkpoint history')
    }
    // Existing checkpoints store contract mints only. Rebuild the protocol
    // portion from the verified canonical prefix instead of migrating them.
    protocolMintAmount = readOnly ? 0n : blocks.reduce(
      (total: bigint, block: { protocolVersion: string; reward: unknown }) => total + blockSubsidy(block), 0n
    )
    globalThis.blocks = blocks
    latestTransactions.splice(0, latestTransactions.length, ...blocks.slice(-24).flatMap(block => block.transactions))
    return true
  },
  read: async ({ contract, method, params, sender = 'leofcoin:read-only' }) => {
    if (!readOnly) throw new Error('Contract queries require a separate read-only worker')
    globalThis.msg = createMessage(sender, contract)
    beginExecution(`read:${contract}:${method}:${JSON.stringify(params, jsonStringifyBigInt)}`)
    try {
      const result = cloneState(await get({ contract, method, params }))
      const snapshot = await _.snapshot()
      if (stateFingerprint(snapshot.states) !== readBaseline) throw new Error('Read-only call attempted to change contract state')
      return result
    } finally {
      activeMeter = undefined
      activeCrypto = undefined
      globalThis.msg = undefined
    }
  },
  snapshot: async () => {
    const states = {}
    for (const address of Object.keys(contracts)) states[address] = cloneState(await get({ contract: address, method: 'state', params: [] }))
    const linked = pqGenesis ? { libraries, deployments, upgrades } : {}
    return { lastBlock: cloneState(lastBlock), states, info: { ...snapshotCounters(), totalBlocks, ...linked } }
  },
  addLoadedBlock: (block) => {
    const size = formatBytes(encodeValue(block).length)
    const index = Number(block.index)
    const tipIndex = Number(lastBlock.index)
    if (
      !['number', 'bigint'].includes(typeof block.index) ||
      !Number.isSafeInteger(index) || index < 0 || typeof block.hash !== 'string' || !block.hash
    ) {
      throw new Error('Invalid loaded block identity')
    }
    if (lastBlock.hash !== '0x0') {
      if (index < tipIndex) return false
      if (index === tipIndex) {
        if (block.hash === lastBlock.hash) return false
        throw new Error(`Loaded block conflict at index ${index}`)
      }
    }
    const expectedIndex = lastBlock.hash === '0x0' ? 0 : tipIndex + 1
    if (index !== expectedIndex || block.previousHash !== lastBlock.hash) {
      throw new Error(`Loaded block does not extend canonical tip at index ${index}`)
    }
    const subsidy = blockSubsidy(block)
    blocks[block.index.toString()] = block
    lastBlock = blocks[blocks.length - 1]
    totalBlocks += 1n
    protocolMintAmount += subsidy
    worker.postMessage({
      type: 'debug',
      message: `added block: ${block.hash}@${block.index} size: ${size}`
    })
    return true
  },
  loadBlock: (block) => {
    // todo validate here and deprecate addLoadedBlock
  }
}

worker.onmessage(({ id, type, input, error }) => {
  if (pubsub.hasSubscribers(id)) {
    pubsub.publish(id, { input, error })
    return
  }
  if(type==='initH3'){
    if(h3Requested||legacyRequested){worker.postMessage({type:'initH3Error',id,message:'H3 worker requires a fresh dedicated process'});return}
    h3Requested=true;queueTask(id,'initH3',input);return
  }
  if(h3Requested){
    if(type==='applyH3'||type==='previewH3'||type==='snapshotH3'||type==='beginH3CheckpointImport'||type==='advanceH3CheckpointImport'||type==='appendH3CheckpointChunk'||type==='restoreH3Checkpoint')queueTask(id,type,input)
    else worker.postMessage({type:type+'Error',id,message:'Raw IPC unavailable in H3 execution worker'})
    return
  }
  if(type==='applyH3'||type==='previewH3'||type==='snapshotH3'||type==='beginH3CheckpointImport'||type==='advanceH3CheckpointImport'||type==='appendH3CheckpointChunk'||type==='restoreH3Checkpoint'){worker.postMessage({type:type+'Error',id,message:'H3 worker is not initialized'});return}
  legacyRequested=true
  switch (type) {
    case 'init':
      queueTask(id, 'init', input)
      break
    case 'run':
      queueTask(id, 'runContract', input)
      break
    case 'execute':
      queueTask(id, 'execute', input)
      break
    case 'executeTransactions':
      queueTask(id, 'executeTransactions', input)
      break
    case 'addLoadedBlock':
      queueTask(id, 'addLoadedBlock', input)
      break
    case 'collectFee':
      queueTask(id, 'collectFee', input)
      break
    case 'settleRewards':
      queueTask(id, 'settleRewards', input)
      break
    case 'snapshot':
      queueTask(id, 'snapshot', input)
      break
    case 'contracts':
      respond(id, contracts)
      break
    case 'blocks':
      respond(id, input ? blocks.slice(input.from, input.to) : blocks)
      break
    case 'block':
      respond(id, blocks[input - 1])
      break
    case 'lastBlock':
      respond(id, lastBlock)
      break
    case 'lastBlockHeight':
      respond(id, lastBlock.index)
      break
    case 'latestTransactions':
      respond(id, latestTransactions)
      break
    case 'has':
      respond(id, has(input.address))
      break
    case 'get':
      queueRead(id, input)
      break
    case 'read':
      queueTask(id, 'read', input)
      break
    case 'totalContracts':
      respond(id, Object.keys(contracts).length)
      break
    case 'nativeCalls':
      respond(id, nativeCalls.toString())
      break
    case 'nativeMints':
      respond(id, nativeMints.toString())
      break
    case 'nativeBurns':
      respond(id, nativeBurns.toString())
      break
    case 'nativeTransfers':
      respond(id, nativeTransfers.toString())
      break
    case 'totalBurnAmount':
      respond(id, totalBurnAmount.toString())
      break
    case 'totalMintAmount':
    case 'totalMintAmountWithRewards':
      respond(id, (totalMintAmount + protocolMintAmount).toString())
      break
    case 'totalTransferAmount':
      respond(id, totalTransferAmount.toString())
      break
    case 'totalBlocks':
      respond(id, totalBlocks.toString())
      break
    case 'totalTransactions':
      respond(id, totalTransactions.toString())
      break

    default:
      console.log(`machine-worker: unsupported taskType: ${type}`)
      break
  }
})
