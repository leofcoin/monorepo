// A separate private-test wallet flow. Never read or migrate the classical wallet stores.
const NETWORK = 'leofcoin:pq'
const SCHEME = 'ML-DSA-87:v1'
const CHAIN_ID = /^lfc:[0-9a-f]{64}$/
const canonicalChainId = value => typeof value === 'string' && value.length === 68 && CHAIN_ID.test(value)
const MAX_GENESIS_JSON = 2 * 1024 * 1024
const MAX_PROFILE_JSON = 16_000
const LOCK = 'leofcoin:pq-browser-wallet:v1'

export function assertPqWalletPackage(walletPackage) {
  if (walletPackage?.PQ_RECOVERY_FORMAT !== 'LFR2' ||
      walletPackage.PQ_WALLET_PROFILE_FORMAT !== 'leofcoin:pq-wallet-profile' ||
      walletPackage.PQ_WALLET_PROFILE_VERSION !== 1 ||
      walletPackage.PQ_SCHEME !== SCHEME || walletPackage.PQ_NETWORK !== NETWORK ||
      typeof walletPackage.PqWallet !== 'function' ||
      typeof walletPackage.PqWallet.prototype.exportProfile !== 'function' ||
      typeof walletPackage.PqWallet.prototype.importProfile !== 'function')
    throw new Error('The PQ-only multi-wallet v8 package is required; classical or BIP39 fallback is forbidden.')
  return walletPackage.PqWallet
}

function parseBounded(value, limit, label) {
  const text = typeof value === 'string' ? value : JSON.stringify(value)
  if (!text || text.length > limit) throw new Error(`Invalid or oversized ${label}`)
  return JSON.parse(text)
}

function validateStars(stars) {
  // Current browser Swarm WebRTC defaults can contact external STUN/TURN even
  // when the discovery star is loopback-only. Do not start peer discovery here.
  if (!Array.isArray(stars) || stars.length !== 0)
    throw new Error('This isolated browser observer requires offline discovery (no stars); PQ transport is not ready')
  return []
}

const PUBLIC_STORES = new Set(['block', 'transaction', 'chain', 'data', 'message', 'share'])
const PQ_WALLET_ID = /^lfc-pq-id-v1-[0-9a-f]{64}$/
const canonicalWalletId = value => typeof value === 'string' && value.length === 'lfc-pq-id-v1-'.length + 64 && PQ_WALLET_ID.test(value)

// Browser OPFS Storage currently ignores its root argument and keys actual
// directories by store name. Scope every physical directory, INCLUDING wallet
// and account, while preserving canonical Peernet/chain public-store aliases.
export function installPqStoreScope(chainId, walletId, realm = globalThis) {
  if (!canonicalChainId(chainId) || !canonicalWalletId(walletId)) throw new Error('Invalid PQ storage identity')
  const Base = realm.Peernet
  if (typeof Base !== 'function' || Base.pqStoreScope || Base.networkStoreScope ||
      typeof Base.prototype.addStore !== 'function') throw new Error('Use a fresh dedicated browser realm for the PQ storage scope')
  const scope = `pq-${chainId.slice(4)}-${walletId.slice('lfc-pq-id-v1-'.length)}`
  class ScopedPeernet extends Base {
    async addStore(name, prefix, root, isPrivate = true) {
      if (typeof name !== 'string' || !/^[A-Za-z][A-Za-z0-9-]{0,40}(?![\s\S])/.test(name)) throw new Error('Invalid PQ store name')
      const physical = `${name}-${scope}`
      const canonicalGlobal = `${name}Store`, physicalGlobal = `${physical}Store`
      if (realm[canonicalGlobal] && realm[canonicalGlobal] !== realm[physicalGlobal])
        throw new Error('A different browser store is already open; reload in the isolated origin')
      await super.addStore(physical, prefix, root, PUBLIC_STORES.has(name) ? false : isPrivate)
      if (!realm[physicalGlobal]) throw new Error('The scoped PQ browser store did not initialize')
      realm[canonicalGlobal] = realm[physicalGlobal]
      // Preserve names advertised to the peer protocol, not physical OPFS directories.
      const index = this.stores.lastIndexOf(physical)
      if (index !== -1) this.stores[index] = name
    }
  }
  Object.defineProperty(ScopedPeernet, 'pqStoreScope', { value: scope })
  realm.Peernet = ScopedPeernet
}

/** A lifetime lock, not a reusable lease after a failed/closed Node realm. */
async function acquireNodeLock(locks) {
  if (!locks?.request) throw new Error('Web Locks are required for an isolated PQ browser node')
  await new Promise((resolve, reject) => {
    locks.request(LOCK, { mode: 'exclusive', ifAvailable: true }, async lock => {
      if (!lock) throw new Error('Close the other isolated PQ wallet/node tab before continuing.')
      resolve()
      // Held until browser page teardown, including on failure. Never emulate a reusable realm.
      await new Promise(() => {})
    }).catch(reject)
  })
}

/** Dependency-injected for tests; actual page supplies the v8 wallet and matching browser chain entries. */
export class PqWalletSession {
  #Wallet
  #pq
  #signTransaction
  #validateTransactionResourceLimits
  #wallet
  #genesis
  #chain
  #state = 'idle'
  #busy = false
  #disposed = false

  constructor({ walletPackage, pq, signTransaction, validateTransactionResourceLimits }) {
    this.#Wallet = assertPqWalletPackage(walletPackage)
    if (pq?.PQ_NETWORK !== NETWORK || typeof pq.validatePqGenesis !== 'function' ||
        typeof pq.pqPublicKey !== 'function' || typeof signTransaction !== 'function' ||
        typeof validateTransactionResourceLimits !== 'function') throw new Error('Matching PQ browser-chain entries are required')
    this.#pq = pq
    this.#signTransaction = signTransaction
    this.#validateTransactionResourceLimits = validateTransactionResourceLimits
  }

  get status() {
    const wallet = this.#wallet
    return Object.freeze({ state: this.#state, walletId: wallet?.id, address: wallet?.selectedAccount,
      accountIndex: wallet?.accountIndex, chainId: this.#genesis?.chainId })
  }

  #assertLive() {
    if (this.#disposed) throw new Error('This PQ wallet session is closed; reload to open a fresh realm.')
  }
  #assertEditable() {
    if (this.#state === 'starting' || this.#state === 'running' || this.#state === 'failed')
      throw new Error('Reload the isolated page before changing wallets or chain binding.')
  }
  async #exclusive(action) {
    this.#assertLive()
    if (this.#busy) throw new Error('Another wallet operation is in progress')
    this.#busy = true
    try { return await action() }
    finally { this.#busy = false }
  }
  #adopt(candidate) {
    this.#assertLive()
    // Do not destroy the previous wallet until the candidate is fully validated and usable.
    this.#pq.pqPublicKey(candidate.selectedAccount)
    this.#wallet?.destroy()
    this.#wallet = candidate
    this.#genesis = undefined
    this.#state = 'unbound'
  }

  async create(password, accountIndex = 0) {
    return this.#exclusive(async () => {
      this.#assertEditable()
      const candidate = new this.#Wallet(accountIndex)
      try {
        const recovery = await candidate.generate()
        const profile = await candidate.exportProfile(password)
        this.#adopt(candidate)
        return { recovery, profile }
      } catch (error) { candidate.destroy(); throw error }
    })
  }

  async recover(phrase, password) {
    return this.#exclusive(async () => {
      this.#assertEditable()
      const candidate = new this.#Wallet()
      try {
        await candidate.recover(phrase)
        const profile = await candidate.exportProfile(password)
        this.#adopt(candidate)
        return { profile }
      } catch (error) { candidate.destroy(); throw error }
    })
  }

  async selectProfile(profile, password) {
    return this.#exclusive(async () => {
      this.#assertEditable()
      const candidate = new this.#Wallet()
      try {
        const parsed = parseBounded(profile, MAX_PROFILE_JSON, 'encrypted PQ wallet profile')
        // v8 verifies that the decrypted seed/index/key match all advertised public metadata.
        await candidate.importProfile(password, parsed)
        this.#adopt(candidate)
        return { profile: parsed }
      } catch (error) { candidate.destroy(); throw error }
    })
  }

  async bindGenesis(bundle, expectedChainId) {
    return this.#exclusive(async () => {
      this.#assertEditable()
      if (!this.#wallet) throw new Error('Create, recover or select a PQ wallet first')
      if (typeof expectedChainId !== 'string' || !canonicalChainId(expectedChainId)) throw new Error('Enter the trusted, complete chain ID independently of the genesis file')
      const genesis = await this.#pq.validatePqGenesis(parseBounded(bundle, MAX_GENESIS_JSON, 'genesis bundle'))
      this.#assertLive()
      if (genesis.network !== NETWORK || genesis.chainId !== expectedChainId)
        throw new Error('The supplied genesis does not match the trusted PQ chain ID')
      this.#wallet.bindChainId(genesis.chainId)
      this.#genesis = genesis
      this.#state = 'bound'
      return this.status
    })
  }

  /** A private local observer. Not a validator launcher, no public bootstrap or fallback. */
  async startLocalNode({ Node, Chain, stars = [], locks = globalThis.navigator?.locks, realm = globalThis } = {}) {
    return this.#exclusive(async () => {
      if (this.#state !== 'bound' || !this.#wallet || !this.#genesis)
        throw new Error('A bound PQ wallet and verified genesis are required; reload after starting a node')
      if (typeof Node !== 'function' || typeof Chain !== 'function') throw new Error('Matching PQ browser Node and Chain entries are required')
      const endpoints = validateStars(stars)
      await acquireNodeLock(locks)
      this.#assertLive()
      this.#state = 'starting'
      try {
        installPqStoreScope(this.#genesis.chainId, this.#wallet.id, realm)
        const root = `.leofcoin/pq-browser/${this.#genesis.chainId.slice(4)}/${this.#wallet.id}`
        const options = { network: NETWORK, identity: this.#wallet, genesis: this.#genesis,
          stars: endpoints, root, autoStart: false }
        await new Node(options)
        this.#assertLive()
        const chain = new Chain(options)
        if (!(await chain.ready)) throw new Error('PQ chain did not become ready')
        this.#assertLive()
        const identity = await chain.getChainIdentity()
        if (identity.network !== NETWORK || identity.chainId !== this.#genesis.chainId)
          throw new Error('PQ runtime identity mismatch')
        this.#assertLive()
        this.#chain = chain
        this.#state = 'running'
        return this.status
      } catch (error) {
        this.#wallet?.destroy()
        this.#wallet = undefined
        if (!this.#disposed) this.#state = 'failed'
        throw error
      }
    })
  }

  /** Explicitly sign one native-token transfer. Export only: no automatic broadcast or amount/nonce guessing. */
  async signTransfer({ recipient, amount, nonce, timestamp }) {
    return this.#exclusive(async () => {
      if (!['bound', 'running'].includes(this.#state) || !this.#wallet || !this.#genesis)
        throw new Error('A live wallet bound to a verified PQ genesis is required for signing')
      this.#pq.pqPublicKey(recipient)
      if (typeof amount !== 'string' || !/^[1-9]\d{0,77}$/.test(amount) || BigInt(amount).toString() !== amount)
        throw new Error('Amount must be positive integer base units')
      if (!Number.isSafeInteger(nonce) || nonce <= 0 || !Number.isSafeInteger(timestamp) || timestamp <= 0)
        throw new Error('Enter an explicit positive safe-integer nonce and Unix timestamp (milliseconds)')
      const transaction = { from: this.#wallet.selectedAccount, to: this.#genesis.addresses.nativeToken,
        method: 'transfer', params: [recipient, amount], nonce, timestamp }
      const signed = await this.#signTransaction(transaction, this.#wallet)
      this.#assertLive()
      await this.#validateTransactionResourceLimits(signed)
      this.#assertLive()
      return { network: NETWORK, chainId: this.#genesis.chainId, transaction: signed }
    })
  }

  destroy() {
    this.#disposed = true
    this.#wallet?.destroy()
    this.#wallet = undefined
    this.#genesis = undefined
    this.#chain = undefined
    this.#state = 'closed'
  }
}
