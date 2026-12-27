import { encodeValue } from '@leofcoin/binary'
import { BlockMessage, ContractMessage, TransactionMessage } from '@leofcoin/messages'
import { formatBytes, jsonParseBigInt, jsonStringifyBigInt } from '@leofcoin/utils'
import bundledAddresses from '@leofcoin/addresses'
import bytecodes from '@leofcoin/lib/bytecodes.json' with { type: 'json' }
import { MONETARY_POLICY_AUTHORITY, MAX_BLOCK_TRANSACTIONS, supportsMonetaryPolicy } from '@leofcoin/lib'
import EasyWorker from './binary-worker.js'
import { validatePqGenesis, type PqGenesis } from '@leofcoin/lib/pq-genesis'
import { validatePqH2Genesis, pqH2GenesisContractBytes, type PqH2Genesis, type PqH2GenesisName } from '@leofcoin/lib/pq-h2-genesis'
import { PQ_H2_PROFILE, pqH2ContentId } from '@leofcoin/lib/pq-h2-profile'
import { pqPublicKey } from '@leofcoin/lib/pq'
import { verifyPqH2Transaction, pqH2VerifiedTransactionBytes } from '@leofcoin/lib/pq-h2-transactions'
import { verifyPqH2Block, verifyPqH2Certificate, PQ_H2_MAX_BLOCK_TRANSACTIONS, type CertifiedPqH2Block } from '@leofcoin/lib/pq-h2-consensus'
import { verifyPqH2RoundProposal } from '@leofcoin/lib/pq-h2-round'
import { validatePqH3Genesis,pqH3GenesisContractBytes,type PqH3Genesis,type PqH3GenesisName } from '@leofcoin/lib/pq-h3-genesis'
import { PQ_H3_PROFILE,PQ_H3_VERSION,pqH3ContentId } from '@leofcoin/lib/pq-h3-profile'
import { assertPqH3Address } from '@leofcoin/lib/pq-h3-address'
import { verifyH3Transfer } from '@leofcoin/lib/pq-h3-transactions'
import { verifyH3Block,verifyH3Certificate,verifyH3RoundProposal,H3_MAX_BLOCK_TRANSACTIONS,type VerifiedH3Certificate } from '@leofcoin/lib/pq-h3-consensus'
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
// Explicit fresh, private H2 execution candidate. Never a migration or fallback.
let h2Requested = false
let legacyRequested = false
let h2Ready = false
let h2Failed = false
let h2Genesis: PqH2Genesis | undefined
let h2Parent: CertifiedPqH2Block | null = null
let h2Nonces = new Map<string, number>()
let h2Committed = new Set<string>()
let h2Accounts = new Set<string>()
const H2_MAX_BLOCKS = 1024
const H2_MAX_ACCOUNTS = 256
const H2_MAX_TRANSACTIONS = H2_MAX_BLOCKS * PQ_H2_MAX_BLOCK_TRANSACTIONS
const H2_MAX_AMOUNT = (1n << 256n) - 1n
type H2ExecutionBody={block:Uint8Array;round:bigint;transactions:Uint8Array[]}
type H2Apply=H2ExecutionBody & {certificate:Uint8Array}
type H2Preview=H2ExecutionBody & {proposal:Uint8Array}
const h2Equal = (a:Uint8Array,b:Uint8Array) => a.length===b.length && a.every((v,i)=>v===b[i])
const h2Exact = (input:unknown,keys:readonly string[]) => !!input && typeof input==='object' &&
  !Array.isArray(input) && Object.keys(input).length===keys.length && keys.every(key=>Object.hasOwn(input,key))
const requireH2 = ():PqH2Genesis => {
  if(!h2Requested||!h2Ready||h2Failed||!h2Genesis)throw new Error('H2 worker is not initialized or must be discarded')
  return h2Genesis
}

// H3 is an independently pinned, separate restricted execution mode.
let h3Requested=false
let h3Ready=false
let h3Failed=false
let h3Genesis:PqH3Genesis|undefined
let h3Parent:VerifiedH3Certificate|null=null
let h3Nonces=new Map<string,number>()
let h3Committed=new Set<string>()
let h3Accounts=new Set<string>()
const H3_MAX_BLOCKS=1024,H3_MAX_ACCOUNTS=256,H3_MAX_TRANSACTIONS=H3_MAX_BLOCKS*H3_MAX_BLOCK_TRANSACTIONS
type H3Body={block:Uint8Array;round:bigint;transactions:Uint8Array[]}
type H3Apply=H3Body&{certificate:Uint8Array}
type H3Preview=H3Body&{proposal:Uint8Array}
const requireH3=():PqH3Genesis=>{
 if(!h3Requested||!h3Ready||h3Failed||!h3Genesis)throw new Error('H3 worker is not initialized or must be discarded')
 return h3Genesis
}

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

let blocks: any[] = []
let contracts = {}
let contractDefinitions = {}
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
        return await _.execute(callParams)
      } finally {
        globalThis.msg = previousMessage
      }
    },
    staticCall: async (target, method, params = []) => {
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
  // H2 fixed-roster execution cannot depend on process-local discovery.
  peers: (h2Genesis||h3Genesis) ? [] : await askFor('peers'),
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
  if (!Number.isSafeInteger(timestamp) || timestamp < 0) throw new Error('invalid deterministic execution timestamp')
  activeMeter = new ExecutionMeter(DEFAULT_CONTRACT_EXECUTION_UNITS)
  activeTimestamp = timestamp
  activeCrypto = randomness ? new DeterministicCrypto(`${randomness}:${seed}`) : undefined
}

const cloneState = (value) => structuredClone(value)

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
  contracts[hash] = await new definition.Contract(...params)
  return contracts[hash]
}

const snapshotContract = (contract: string) => {
  if (!activeExecution || activeExecution.snapshots.has(contract)) return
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
    return await callback()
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
    if (typeof member === 'function') return await member.apply(contracts[contract], params ?? [])
    return member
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

const _ = {
  get,
  runContract: async ({ decoded, hash, encoded }, state?) => {
    const topLevelDeployment = !activeExecution
    try {
      if(h2Genesis){
        // Only reviewed pinned genesis code can run in this restricted worker.
        if(!(encoded instanceof Uint8Array)||!Object.values(h2Genesis.addresses).includes(hash)||
          pqH2ContentId('contract',encoded)!==hash)throw new Error('Invalid H2 pinned contract identity')
        const canonical=new ContractMessage(Uint8Array.from(encoded))
        if(!h2Equal(encoded,canonical.encode()))throw new Error('Noncanonical H2 contract bytes')
        // Derive executable fields from verified bytes, never the supplied object.
        decoded=canonical.decoded
      }
      if(h3Genesis){
        if(!(encoded instanceof Uint8Array)||!Object.values(h3Genesis.addresses).includes(hash)||pqH3ContentId('contract',encoded)!==hash)
          throw new Error('Invalid H3 pinned contract identity')
        const canonical=new ContractMessage(Uint8Array.from(encoded))
        if(!h2Equal(encoded,canonical.encode()))throw new Error('Noncanonical H3 contract bytes')
        decoded=canonical.decoded
      }
      if (topLevelDeployment) beginExecution(`deploy:${hash}`, Number(lastBlock.timestamp ?? 0))
      const cached = readOnly ? readCodeCache.get(hash) : undefined
      const source = cached?.source ?? instrumentContractSource(new TextDecoder().decode(decoded.contract))
      if (readOnly && !cached) {
        const size = encoded.byteLength + source.length * 2
        if (size <= 8 * 1024 * 1024) {
          while (readCodeCache.size && (readCodeCache.size >= 128 || readCodeBytes + size > 8 * 1024 * 1024)) {
            const oldest = readCodeCache.keys().next().value
            readCodeBytes -= readCodeCache.get(oldest).size
            readCodeCache.delete(oldest)
          }
          readCodeCache.set(hash, { decoded: cloneState(decoded), encoded: encoded.slice(), source, size })
          readCodeBytes += size
        }
      }
      const func = new Function('__lfcMeter', 'Date', 'crypto', source)
      const Contract = func(meterBridge, dateBridge, cryptoBridge)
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
    // The PQ ledger has no canonical finalized beacon source yet. In particular
    // arbitrary parent IPC or nested call parameters must not activate its bridge.
    if ((pqGenesis || h2Genesis || h3Genesis) && executionRandomness !== undefined) throw new Error('PQ contract randomness requires finalized beacon integration')
    const topLevel = !activeExecution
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

      if (sender) globalThis.msg = createMessage(sender, contract)
      snapshotContract(contract)

      // don't execute the method on a proxy
      if (contracts[contract].fallback) {
        result = await contracts[contract].fallback(method, params)
      } else {
        result = await contracts[contract][method](...params)
      }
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
      if (topLevel && activeExecution) await rollbackExecution()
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
    for (const transaction of transactions) {
      try {
        const { payments, burned } = transaction.feePayments
        if (payments.length || burned > 0n) await _.collectFee({ from: transaction.from, payments, burned })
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
  // Explicit test-only block execution of known genesis contracts and native
  // transfers. No fee/subsidy/membership or general contract-call policy yet.
  initH2: async (message:{genesis:Uint8Array;expectedChainId:string}) => {
    if(!h2Requested||legacyRequested||genesisInitialized||h2Genesis||h2Failed)throw new Error('H2 worker requires a fresh dedicated process')
    if(!h2Exact(message,['genesis','expectedChainId']))throw new Error('H2 worker requires exact genesis bytes and separate pin')
    try {
      const verified=validatePqH2Genesis(message.genesis,message.expectedChainId)
      h2Genesis=verified
      addresses=verified.addresses
      nativeToken=addresses.nativeToken
      genesisInitialized=true
      const h2Globals=globalThis as typeof globalThis & {peerid:string;blocks:unknown[]}
      h2Globals.peerid='leofcoin:research:h2:worker'
      nativeCalls=nativeMints=nativeBurns=nativeTransfers=totalTransactions=0n
      totalBurnAmount=totalMintAmount=totalTransferAmount=totalBlocks=protocolMintAmount=0n
      blocks=[]
      h2Globals.blocks=blocks
      for(const name of Object.keys(verified.addresses) as PqH2GenesisName[]){
        const encoded=pqH2GenesisContractBytes(verified,name)
        await _.runContract({hash:verified.addresses[name],encoded,decoded:undefined})
      }
      // Bound the eventual snapshot, including funded and newly observed
      // native accounts, instead of letting valid transfers exhaust IPC.
      const native=await get({contract:nativeToken,method:'state',params:[]})
      h2Accounts=new Set(Object.keys(native.balances))
      if(h2Accounts.size>H2_MAX_ACCOUNTS)throw new Error('H2 account capacity exceeded')
      h2Ready=true
      return true
    }catch(error){h2Failed=true;throw error}
  },
  snapshotH2: async () => {
    const genesis=requireH2()
    const snapshot=await _.snapshot()
    return {profile:PQ_H2_PROFILE,chainId:genesis.chainId,tip:h2Parent?.block.id??'0x0',
      nonces:[...h2Nonces.entries()].sort((a,b)=>a[0]<b[0]?-1:a[0]>b[0]?1:0),
      committed:[...h2Committed].sort(),snapshot}
  },
  applyH2: async (input:H2Apply) => _.executeH2(input,false),
  previewH2: async (input:H2Preview) => _.executeH2(input,true),
  // Proposal validation and committed execution share the exact same
  // ledger admission and native VM execution path. Preview is not a vote,
  // a lock, or authorization to sign without the consensus round guard.
  executeH2: async (input:H2Apply|H2Preview,preview:boolean) => {
    const genesis=requireH2()
    if(!h2Exact(input,['block','round',preview?'proposal':'certificate','transactions'])||!Array.isArray(input.transactions)||
      input.transactions.length>PQ_H2_MAX_BLOCK_TRANSACTIONS||blocks.length>=H2_MAX_BLOCKS||
      h2Committed.size+input.transactions.length>H2_MAX_TRANSACTIONS)throw new Error('Invalid bounded H2 block execution request')
    const transactions=input.transactions.map(bytes=>verifyPqH2Transaction(genesis,bytes))
    const block=verifyPqH2Block(genesis,input.block,h2Parent,transactions)
    let certificate:CertifiedPqH2Block|undefined
    if(preview&&'proposal' in input){
      const proposal=verifyPqH2RoundProposal(genesis,{index:block.index,round:input.round,blockId:block.id},input.proposal)
      // A fresh proposal must use its designated producer. A justified
      // re-proposal preserves the original exact block, not a new block.
      // Durable local lock/round authorization remains the signing boundary.
      if(proposal.validRound===null&&proposal.from!==block.producer)throw new Error('H2 preview requires block from designated proposer')
    }else if(!preview&&'certificate' in input)certificate=verifyPqH2Certificate(genesis,block,input.round,input.certificate)
    else throw new Error('Invalid H2 proof purpose')
    const d=new BlockMessage(input.block).decoded
    // A deliberately restricted transfer-only fixture, not a monetary policy.
    if(d.reward!==0n||d.fees!==0n||d.validators.some(v=>v.reward!==0n))
      throw new Error('H2 execution candidate has no fee or reward policy')
    const nonces=new Map(h2Nonces),committed=new Set(h2Committed),accounts=new Set(h2Accounts)
    const decoded=transactions.map(tx=>{
      const body=new TransactionMessage(pqH2VerifiedTransactionBytes(tx)).decoded
      if(tx.to!==genesis.addresses.nativeToken||tx.method!=='transfer'||body.params.length!==2||
        typeof body.params[0]!=='string'||typeof body.params[1]!=='bigint'||body.params[1]<=0n||
        body.params[1]>H2_MAX_AMOUNT||tx.timestamp>block.timestamp)
        throw new Error('H2 execution candidate accepts only bounded native transfers')
      pqPublicKey(body.params[0])
      accounts.add(tx.from);accounts.add(body.params[0])
      if(accounts.size>H2_MAX_ACCOUNTS)throw new Error('H2 account capacity exceeded')
      if(tx.nonce!==(nonces.get(tx.from)??0)+1||committed.has(tx.id)||
        !(tx.dependsOn??[]).every(dep=>committed.has(dep)))throw new Error('Invalid authoritative H2 nonce or dependency')
      nonces.set(tx.from,tx.nonce);committed.add(tx.id)
      return body
    })
    // Actual VM mutation of the native token under a single block-level
    // snapshot and counter rollback. No authoritative state is published
    // until every transfer succeeds. Failure to restore poisons this worker.
    const before=encodeValue(await _.snapshot())
    const previewDone=new Error('H2 preview rollback marker')
    const previewResult={id:block.id,index:block.index,round:input.round,parent:block.previousHash,transactions:transactions.length,preview:true}
    try {
      if(decoded.length)await runAtomicMutation('h2:block:'+block.id,nativeToken,async()=>{
        for(let i=0;i<decoded.length;i++){
          const tx=decoded[i]
          activeTimestamp=tx.timestamp
          await _.execute({contract:tx.to,method:tx.method,params:tx.params,sender:tx.from,
            executionSeed:transactions[i].id,executionTimestamp:tx.timestamp,executionRandomness:undefined})
        }
        // Force identical whole-block rollback after a successful preview.
        if(preview)throw previewDone
      })
    }catch(error){
      try{if(!h2Equal(before,encodeValue(await _.snapshot())))h2Failed=true}
      catch{h2Failed=true}
      if(h2Failed)throw new Error('H2 rollback could not be verified; discard worker and replay')
      if(preview&&error===previewDone)return previewResult
      throw error
    }
    if(preview){
      // An empty proposal has no mutation to roll back.
      if(decoded.length||!h2Equal(before,encodeValue(await _.snapshot()))){
        h2Failed=true
        throw new Error('H2 preview rollback could not be verified; discard worker and replay')
      }
      return previewResult
    }
    if(!certificate){h2Failed=true;throw new Error('Missing H2 certificate')}
    try{
      // The exact certified position is already checked. Publish new worker
      // state and tip atomically with respect to the serialized IPC queue.
      const loaded={...d,hash:block.id}
      blocks.push(loaded)
      lastBlock=loaded
      totalBlocks+=1n
      h2Nonces=nonces;h2Committed=committed;h2Parent=certificate;h2Accounts=accounts
      return {id:block.id,index:block.index,transactions:transactions.length}
    }catch(error){h2Failed=true;throw error}
  },
  initH3: async (message:{genesis:Uint8Array;expectedChainId:string})=>{
    if(!h3Requested||h2Requested||legacyRequested||genesisInitialized||h3Genesis||h3Failed)throw new Error('H3 worker requires a fresh dedicated process')
    if(!h2Exact(message,['genesis','expectedChainId']))throw new Error('H3 worker requires exact genesis bytes and separate pin')
    try{
      const verified=validatePqH3Genesis(message.genesis,message.expectedChainId)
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
      const native=await get({contract:nativeToken,method:'state',params:[]})
      h3Accounts=new Set(Object.keys(native.balances))
      if(h3Accounts.size>H3_MAX_ACCOUNTS)throw new Error('H3 account capacity exceeded')
      h3Ready=true;return true
    }catch(error){h3Failed=true;throw error}
  },
  snapshotH3:async()=>{
    const genesis=requireH3(),snapshot=await _.snapshot()
    return {profile:PQ_H3_PROFILE,chainId:genesis.chainId,tip:h3Parent?.block.id??'0x0',
      nonces:[...h3Nonces.entries()].sort((a,b)=>a[0]<b[0]?-1:a[0]>b[0]?1:0),committed:[...h3Committed].sort(),snapshot}
  },
  applyH3:async(input:H3Apply)=>_.executeH3(input,false),
  previewH3:async(input:H3Preview)=>_.executeH3(input,true),
  executeH3:async(input:H3Apply|H3Preview,preview:boolean)=>{
    const genesis=requireH3()
    if(!h2Exact(input,['block','round',preview?'proposal':'certificate','transactions'])||!Array.isArray(input.transactions)||
      input.transactions.length>H3_MAX_BLOCK_TRANSACTIONS||blocks.length>=H3_MAX_BLOCKS||
      h3Committed.size+input.transactions.length>H3_MAX_TRANSACTIONS)throw new Error('Invalid bounded H3 block execution request')
    const transactions=input.transactions.map(raw=>verifyH3Transfer(genesis,raw))
    const block=verifyH3Block(genesis,input.block,h3Parent,transactions)
    let certificate:VerifiedH3Certificate|undefined
    if(preview&&'proposal' in input){
      const proposal=verifyH3RoundProposal(genesis,{index:block.index,round:input.round,blockId:block.id},input.proposal)
      if(proposal.validRound===null&&proposal.from!==block.producer)throw new Error('H3 preview requires block from designated proposer')
    }else if(!preview&&'certificate' in input)certificate=verifyH3Certificate(genesis,block,input.round,input.certificate)
    else throw new Error('Invalid H3 proof purpose')
    const nonces=new Map(h3Nonces),committed=new Set(h3Committed),accounts=new Set(h3Accounts)
    for(const tx of transactions){
      if(tx.to!==genesis.addresses.nativeToken||tx.method!=='transfer'||tx.amount<=0n||tx.amount>H2_MAX_AMOUNT||tx.timestamp>block.timestamp)
        throw new Error('H3 execution candidate accepts only bounded native transfers')
      assertPqH3Address(tx.from);assertPqH3Address(tx.recipient);accounts.add(tx.from);accounts.add(tx.recipient)
      if(accounts.size>H3_MAX_ACCOUNTS)throw new Error('H3 account capacity exceeded')
      if(tx.nonce!==(nonces.get(tx.from)??0)+1||committed.has(tx.id)||!tx.dependsOn.every(dep=>committed.has(dep)))
        throw new Error('Invalid authoritative H3 nonce or dependency')
      nonces.set(tx.from,tx.nonce);committed.add(tx.id)
    }
    const before=encodeValue(await _.snapshot()),previewDone=new Error('H3 preview rollback marker')
    const previewResult={id:block.id,index:block.index,round:input.round,parent:block.previousHash,transactions:transactions.length,preview:true}
    try{
      if(transactions.length)await runAtomicMutation('h3:block:'+block.id,nativeToken,async()=>{
        for(const tx of transactions){
          activeTimestamp=tx.timestamp
          await _.execute({contract:genesis.addresses.nativeToken,method:'transfer',params:[tx.recipient,tx.amount],sender:tx.from,
            executionSeed:tx.id,executionTimestamp:tx.timestamp,executionRandomness:undefined})
        }
        if(preview)throw previewDone
      })
    }catch(error){
      try{if(!h2Equal(before,encodeValue(await _.snapshot())))h3Failed=true}catch{h3Failed=true}
      if(h3Failed)throw new Error('H3 rollback could not be verified; discard worker and replay')
      if(preview&&error===previewDone)return previewResult
      throw error
    }
    if(preview){
      if(transactions.length||!h2Equal(before,encodeValue(await _.snapshot()))){h3Failed=true;throw new Error('H3 preview rollback could not be verified')}
      return previewResult
    }
    if(!certificate){h3Failed=true;throw new Error('Missing H3 certificate')}
    try{
      // Fixed research economics: zero fee, reward and issuance. This state
      // metadata is derived, never caller supplied or encoded on H3 wire.
      const loaded={index:block.index,previousHash:block.previousHash,timestamp:block.timestamp,producer:block.producer,
        transactions:[...block.transactionIds],protocolVersion:PQ_H3_VERSION,reward:0n,fees:0n,hash:block.id}
      blocks.push(loaded);lastBlock=loaded;totalBlocks+=1n
      h3Nonces=nonces;h3Committed=committed;h3Parent=certificate;h3Accounts=accounts
      return {id:block.id,index:block.index,transactions:transactions.length}
    }catch(error){h3Failed=true;throw error}
  },
  init: async (message) => {
    if (message.genesis) {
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
        if (readOnly && readCodeCache.has(address)) {
          // Re-evaluate the cached instrumented source, never reuse a live class:
          // static fields and lexical closure variables must not leak between reads.
          const cached = readCodeCache.get(address)
          await _.runContract({ hash: address, decoded: cached.decoded, encoded: cached.encoded }, state)
          return
        }
        const contractBytes = await resolveContract(address)
        if (!contractBytes || contractBytes === address) {
          addToWantList(address)
          throw new Error(`Checkpoint contract unavailable: ${address}`)
        }
        const contract = await new ContractMessage(contractBytes)
        if (await contract.hash() !== address) throw new Error(`Checkpoint contract hash mismatch: ${address}`)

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
        ? Object.values(pqGenesis.bytecodes)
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
    if (!readOnly && (!Array.isArray(blocks) || blocks.length !== Number(lastBlock.index) + 1 ||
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
    return { lastBlock: cloneState(lastBlock), states, info: { ...snapshotCounters(), totalBlocks } }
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
  // Select mode on the first request, before async initialization. An H2
  // worker never exposes the raw legacy get/run/execute/mint/checkpoint IPC.
  if(type==='initH3'){
    if(h3Requested||h2Requested||legacyRequested){worker.postMessage({type:'initH3Error',id,message:'H3 worker requires a fresh dedicated process'});return}
    h3Requested=true;queueTask(id,'initH3',input);return
  }
  if(h3Requested){
    if(type==='applyH3'||type==='previewH3'||type==='snapshotH3')queueTask(id,type,input)
    else worker.postMessage({type:type+'Error',id,message:'Raw IPC unavailable in H3 execution worker'})
    return
  }
  if(type==='applyH3'||type==='previewH3'||type==='snapshotH3'){worker.postMessage({type:type+'Error',id,message:'H3 worker is not initialized'});return}
  if(type==='initH2'){
    if(h2Requested||h3Requested||legacyRequested){
      worker.postMessage({type:'initH2Error',id,message:'H2 worker requires a fresh dedicated process'})
      return
    }
    h2Requested=true
    queueTask(id,'initH2',input)
    return
  }
  if(h2Requested){
    if(type==='applyH2'||type==='previewH2'||type==='snapshotH2')queueTask(id,type,input)
    else worker.postMessage({type:type+'Error',id,message:'Raw IPC unavailable in H2 execution worker'})
    return
  }
  if(type==='applyH2'||type==='previewH2'||type==='snapshotH2'){
    worker.postMessage({type:type+'Error',id,message:'H2 worker is not initialized'})
    return
  }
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
