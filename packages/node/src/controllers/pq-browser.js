import { PQ_CHAIN_ID, PQ_GENESIS_SHA256, PQ_STAR } from '@leofcoin/launch-chain/pq-defaults'
import { assertPqWalletSelection } from './wallet-bootstrap.js'

export function assertPqStartup(wallet, password, direct = true) {
  if (password !== undefined || !direct || wallet?.identity?.format !== 'leofcoin:pq-wallet-profile' ||
      wallet.identity.network !== 'leofcoin:pq')
    throw new Error('PQ requires a local node and an unlocked PQ wallet, without forwarding credentials.')
  assertPqWalletSelection(wallet)
}

export async function loadPqGenesis() {
  const pqUrl = new URL('./chain/pq.js', document.baseURI).href
  const [{ validatePqGenesis }, response] = await Promise.all([
    import(pqUrl),
    fetch(new URL('./chain/pq-genesis.json', document.baseURI), { cache: 'no-store', redirect: 'error' })
  ])
  if (!response.ok) throw new Error('Could not load the bundled PQ genesis.')
  const bytes = await response.arrayBuffer()
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))
  if (Array.from(digest, byte => byte.toString(16).padStart(2, '0')).join('') !== PQ_GENESIS_SHA256)
    throw new Error('Bundled PQ genesis checksum mismatch. Reload the updated browser node.')
  const genesis = await validatePqGenesis(JSON.parse(new TextDecoder().decode(bytes)))
  if (genesis.chainId !== PQ_CHAIN_ID) throw new Error('Bundled PQ chain ID mismatch.')
  return genesis
}

// Only the elected owner creates a device salt. The stable routing key depends
// on this browser, the unlocked account and the validated chain, never a tab ID.
export async function browserPqSession(Node, identity, storage = localStorage) {
  const key = 'leofcoin:pq-routing-salt:v1'
  let salt = storage.getItem(key)
  if (salt === null) {
    salt = crypto.randomUUID()
    storage.setItem(key, salt)
  }
  if (!/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(salt))
    throw new Error('Invalid browser PQ routing salt.')
  const raw = identity.deriveRoutingStorageKey()
  try {
    const secret = await crypto.subtle.importKey('raw', raw, 'HKDF', false, ['deriveBits'])
    const encode = text => new TextEncoder().encode(text)
    const seed = new Uint8Array(await crypto.subtle.deriveBits({
      name: 'HKDF', hash: 'SHA-256', salt: encode(salt), info: encode(key)
    }, secret, 256))
    try { return await Node.createPqSession(seed, { allowExperimental: true }) }
    finally { seed.fill(0) }
  } finally { raw.fill(0) }
}

export async function startPqBrowserNode(genesis, wallet) {
  const nodeUrl = new URL('./chain/node-browser.js', document.baseURI).href
  const chainUrl = new URL('./chain/chain.js', document.baseURI).href
  const [{ default: Node }, { default: Chain }] = await Promise.all([import(nodeUrl), import(chainUrl)])
  if (genesis.chainId !== PQ_CHAIN_ID || wallet.chainId !== genesis.chainId)
    throw new Error('Browser wallet is not bound to the bundled PQ genesis.')
  const identity = wallet.nodeIdentity(genesis.chainId)
  const pqSession = await browserPqSession(Node, wallet)
  const config = { network: 'leofcoin:pq', genesis, identity, stars: [PQ_STAR], autoStart: false }
  let chain
  try {
    await new Node({ ...config, pqSession })
    // Chain publishes chain:ready (and hence node:ready) before resolving
    // its promise. Install the handle first so subscribers can read the ledger.
    chain = new Chain(config)
    globalThis.chain = chain
    await chain.ready
  } catch (error) {
    if (chain && globalThis.chain === chain) delete globalThis.chain
    chain?.stopPeerMonitor()
    if (globalThis.peernet?.identity === identity) void globalThis.peernet.client?.close().catch(() => {})
    pqSession.destroy()
    throw error
  }
}
