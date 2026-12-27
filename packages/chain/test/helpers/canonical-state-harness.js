import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import ts from 'typescript'
import { distributeAmount, MAX_BLOCK_TRANSACTIONS } from '@leofcoin/lib'
import { encodeWire } from '@leofcoin/binary'
import { CanonicalStateQueue } from '../../src/consensus/canonical-state-queue.ts'
import { validateChainLink } from '../../src/consensus/chain-link.ts'
import { publishObserverEvent } from '../../src/observer-events.ts'
import { publishPeerAnnouncement } from '../../src/peer-publication.ts'
import {
  compareExecutionTransactions
} from '../../src/consensus/transaction-pool.ts'
import { ResolveError } from '@leofcoin/errors'

// Exercise the actual private application methods without starting discovery,
// using a real wallet, or opening any persistent stores. Authentication and
// serialization are accepted-message boundaries here, not consensus fixtures.
export const methods = (file, className, names) => {
  const text = readFileSync(new URL(file, import.meta.url), 'utf8')
  const ast = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true)
  const declaration = ast.statements.find(node => ts.isClassDeclaration(node) && node.name?.text === className)
  return names.map(name => {
    const method = declaration.members.find(member => member.name?.getText(ast) === name)
    assert.ok(method, `Missing production method ${className}.${name}`)
    return method.getText(ast)
  }).join('\n')
}
const applicationMethods = methods('../../src/chain.ts', 'Chain', [
  '#addBlock', '#applyBlock', 'applyRecoveredBlock', '#executeTransaction', '#handleTransaction'
])
const stateMethods = methods('../../src/state.ts', 'State', [
  'withCanonicalState', 'canonicalTip', 'syncChain', '#syncChain', '#loadBlocks', 'restoreChain'
])

export const deferred = () => {
  let resolve
  const promise = new Promise(done => { resolve = done })
  return { promise, resolve }
}

export const createApplicationHarness = (options = {}) => {
  const events = []
  const counts = { executions: 0, fees: 0, rewards: 0, loaded: 0, snapshots: 0, stores: 0 }
  const balances = { sender: 1000n, recipient: 0n, validator: 0n }
  let tip = { index: 570, hash: 'parent' }
  const transactions = new Set()
  const markers = new Map()
  const accountNonces = new Map()
  const policy = { subsidy: 100n, burnBasisPoints: 0n }
  const transaction = {
    decoded: { from: 'sender', to: 'token', method: 'transfer', params: ['recipient', 100n], nonce: 1n },
    encoded: Uint8Array.of(2),
    async hash() { return 'tx' },
    async encode() { return this.encoded }
  }
  class AcceptedBlockMessage {
    constructor(block = {}) {
      this.decoded = Object.freeze({
        index: 571n, previousHash: 'parent', timestamp: 1000, protocolVersion: '0.4.0',
        fees: 10n, validators: [{ address: 'validator' }], transactions: Object.freeze(['tx']),
        ...(block.decoded ?? block)
      })
      this.identity = block.identity ?? 'block'
      this.encoded = Uint8Array.of(1)
    }
    async hash() { return this.identity }
  }
  const machine = {
    async getCanonicalTip() {
      if (options.tipFailure) throw new Error('tip read timed out')
      return { ...tip }
    },
    async collectFee() {
      counts.fees++
      balances.sender -= 10n
      balances.validator += 10n
    },
    async execute(contract, method) {
      counts.executions++
      await options.execute?.()
      if (options.executionFailure) throw new Error('execution failed')
      balances.sender -= 100n
      balances.recipient += 100n
      return true
    },
    async executeTransactions(transactions) {
      for (const transaction of transactions) {
        const { payments, burned } = transaction.feePayments
        if (payments.length || burned > 0n) await this.collectFee()
        await this.execute(transaction.to, transaction.method)
      }
    },
    async settleRewards() {
      counts.rewards++
      balances.validator += 100n
      if (options.rewardFailure) throw new Error('reward acknowledgement lost')
    },
    async addLoadedBlock(block) {
      counts.loaded++
      tip = { index: Number(block.index), hash: block.hash }
      events.push('loaded')
      return true
    },
    async get() { return 0n }
  }
  const pool = { async has() { return false }, async delete() {}, async keys() { return [] } }
  pool.batch = async operations => { for (const operation of operations) await pool.delete(operation.key) }
  const transactionStore = {
    async has(hash) { return transactions.has(hash) },
    async put(hash) { transactions.add(hash) }
  }
  transactionStore.batch = async operations => {
    for (const operation of operations) await transactionStore.put(operation.key, operation.value)
  }
  Object.assign(globalThis, {
    blockStore: { async has() { return false }, async put() { counts.stores++ } },
    transactionPoolStore: pool,
    transactionStore,
    accountsStore: { async put(key, value) { accountNonces.set(key, value) },
      async batch(operations) { for (const operation of operations) accountNonces.set(operation.key, operation.value) },
      async has(key) { return accountNonces.has(key) }, async get(key) { return accountNonces.get(key) } },
    peernet: { selectedAccount: 'other', peers: ['peer'], async publish() {} },
    pubsub: { publish() {} },
    chainStore: { async get() { return new TextEncoder().encode(tip.hash) },
      async has(key) { return markers.has(key) }, async put(key, value) { markers.set(key, value) },
      async delete(key) { markers.delete(key) } }
  })
  const source = `class Harness {
    chainAddresses = addresses
    #canonicalStateQueue = new CanonicalStateQueue()
    #blocks = []
    #machine = boundary.machine
    #chainState = 'loaded'
    #loaded = true
    #chainSyncing = false
    #syncState = 'synced'
    #syncErrorCount = 0
    #resolveErrored = false
    #resolveErrorCount = 0
    #resolving = false
    #proposalInFlight = boundary.proposal
    #consensusRound = 2
    #roundTimer
    #lastBlockInQue
    jobber = { busy: false }
    wantList = []
    knownBlocks = []
    get shouldSync() { return !this.#chainSyncing }
    get machine() { return this.#machine }
    get loaded() { return this.#loaded }
    get consensusState() { return { proposal: this.#proposalInFlight, round: this.#consensusRound } }
    pendingTransactions = { commit() { return [] } }
    removePendingNonce() {}
    async validateTransactionSignature() {}
    async #validateBlockValidators() { await boundary.validate() }
    async #resolveBlockTransactions() { return [boundary.transaction] }
    async #loadBlockTransactions() { return [boundary.transaction] }
    async #monetaryPolicy() { return boundary.policy }
    async #handleBlockCommit() {}
    async #recordValidatorSnapshot() {}
    async call() {}
    async updateState() { boundary.snapshot() }
    add(block) { return this.#addBlock(block) }
    async #getLatestBlock() { return boundary.discover() }
    async #resolveTransactions() {}
    async resolveBlock() {
      const block = boundary.loadedBlock()
      this.#blocks[block.index] = block
    }
    sync(block = boundary.loadedBlock()) { return this.syncChain(block) }
    syncDiscovered() { return this.syncChain() }
    get syncStatus() { return { syncing: this.#chainSyncing, state: this.#syncState } }
    ${applicationMethods}
    ${stateMethods}
  }`
  const bindings = {
    boundary: {
      machine, transaction, policy, proposal: options.proposal,
      loadedBlock: () => ({ ...block.decoded, hash: block.identity, loaded: false }),
      async discover() { await options.discover?.(); return { ...block.decoded, hash: block.identity, loaded: false } },
      async validate() { if (options.invalid) throw new Error('invalid block') },
      snapshot() {
        if (options.snapshotFailure) throw new Error('snapshot write failed')
        counts.snapshots++
        events.push('snapshot')
      }
    },
    CanonicalStateQueue, validateChainLink, publishObserverEvent, ResolveError, BlockMessage: AcceptedBlockMessage,
    recoveryHistory: async (hash, readBlock, anchor) => {
      assert.deepEqual(anchor, tip, 'sync must anchor recovery at the canonical worker tip')
      if (options.syncReadFailure) throw new Error('sync block read failed')
      const suffix = options.syncBlocks ?? [{ ...block.decoded, hash: block.identity, loaded: false }]
      let parent = anchor
      for (const candidate of suffix) {
        assert.equal(validateChainLink(parent, { ...candidate, index: Number(candidate.index) }), 'append')
        parent = candidate
      }
      assert.equal(parent.hash, hash)
      return suffix
    },
    transactionStore, transactionPoolStore: pool, peernet: globalThis.peernet, encodeWire, publishPeerAnnouncement,
    console: { log() {}, error() {} }, debug: message => events.push(message),
    compareExecutionTransactions,
    supportsTransactionFees: () => true,
    supportsMonetaryPolicy: () => true, calculateFee: async () => 10n,
    MAX_BLOCK_TRANSACTIONS,
    distributeTransactionFee: () => ({ payments: [{ to: 'validator', amount: 10n }], burned: 0n }),
    distributeAmount, calculateMonetaryPolicy: () => policy,
    validateBlockResourceLimits: async () => {}, nativeToken: 'token',
    isExecutionError: () => true, addresses: { validators: 'validators' }
  }
  const js = ts.transpileModule(source, {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext }
  }).outputText
  const Harness = new Function(...Object.keys(bindings), `${js}; return Harness`)(...Object.values(bindings))
  const instance = new Harness()
  const block = new AcceptedBlockMessage()
  return {
    instance, block, counts, balances, events, options, transactions, accountNonces, markers,
    fork: () => Object.assign(new AcceptedBlockMessage(), { identity: 'fork' }),
    loadedBlock: () => ({ ...block.decoded, hash: block.identity, loaded: false })
  }
}
