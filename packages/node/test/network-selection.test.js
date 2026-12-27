import assert from 'node:assert/strict'
import test from 'node:test'
import {
  assertNetworkAvailable,
  getNetwork,
  getSelectedNetwork,
  installNetworkStoreScope,
  NETWORK_STORAGE_KEY,
  setSelectedNetwork,
  SUPPORTED_NETWORKS
} from '../src/network-selection.js'

const memoryStorage = (initial = {}) => {
  const values = new Map(Object.entries(initial))
  return {
    getItem: key => values.get(key) ?? null,
    setItem: (key, value) => values.set(key, String(value))
  }
}

test('recognizes the private PQ wallet and keeps Peach as the default', () => {
  assert.equal(getSelectedNetwork(memoryStorage()).key, 'peach')
  assert.equal(getNetwork('mainnet').network, 'leofcoin:mainnet')
  assert.equal(getNetwork('peach').network, 'leofcoin:peach')
  assert.equal(getNetwork('pq').network, 'leofcoin:pq-research-h3')
  assert.equal(getNetwork('invalid').key, 'peach')
})

test('blocks mainnet selection while preserving a saved mainnet selection until explicit change', () => {
  const storage = memoryStorage()
  assert.throws(() => setSelectedNetwork('mainnet', storage), /Mainnet is not launched/)
  assert.equal(storage.getItem(NETWORK_STORAGE_KEY), null)
  assert.throws(() => assertNetworkAvailable({ key: 'mainnet', unavailableReason: '' }), /Mainnet is not launched/)
  assert.equal(setSelectedNetwork('peach', storage), SUPPORTED_NETWORKS.peach)
  assert.throws(() => setSelectedNetwork('unknown', storage), /Unsupported network/)
  assert.equal(storage.getItem(NETWORK_STORAGE_KEY), 'peach')
  storage.setItem(NETWORK_STORAGE_KEY, 'mainnet')
  const saved = getSelectedNetwork(storage)
  assert.equal(saved.key, 'mainnet')
  assert.throws(() => assertNetworkAvailable(saved), /Mainnet is not launched/)
  assert.equal(storage.getItem(NETWORK_STORAGE_KEY), 'mainnet', 'never silently migrate or switch networks')
  assert.equal(setSelectedNetwork('peach', storage), SUPPORTED_NETWORKS.peach)
})

test('PQ selection persists without authorizing the classical startup and unknown saved keys fail closed', () => {
  const storage = memoryStorage()
  assert.equal(setSelectedNetwork('pq', storage), SUPPORTED_NETWORKS.pq)
  assert.equal(getSelectedNetwork(storage).mode, 'pq-private')
  assert.throws(() => assertNetworkAvailable(getSelectedNetwork(storage)), /dedicated browser startup/)
  assert.throws(() => installNetworkStoreScope('pq', {}), /physical isolation/)
  storage.setItem(NETWORK_STORAGE_KEY, 'leofcoin:pq')
  assert.equal(getSelectedNetwork(storage).key, 'unknown')
  assert.match(getSelectedNetwork(storage).unavailableReason, /unrecognized/)
  assert.equal(storage.getItem(NETWORK_STORAGE_KEY), 'leofcoin:pq')
  assert.equal(setSelectedNetwork('peach', storage), SUPPORTED_NETWORKS.peach)
})

test('a running document freezes its network even if another tab changes the shared preference', async t => {
  const saved = Object.getOwnPropertyDescriptor(globalThis, 'localStorage')
  t.after(() => saved ? Object.defineProperty(globalThis, 'localStorage', saved) : delete globalThis.localStorage)
  const storage = memoryStorage()
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: storage })
  const module = await import('../src/network-selection.js?isolated-document')
  assert.equal(module.freezeDocumentNetwork().key, 'peach')
  module.setSelectedNetwork('pq')
  assert.equal(module.getSelectedNetwork().key, 'peach')
  assert.equal(module.getSelectedNetwork(storage).key, 'pq')
})

test('uses separate roots for network state and shared wallet data', () => {
  assert.notEqual(SUPPORTED_NETWORKS.mainnet.storageRoot, SUPPORTED_NETWORKS.peach.storageRoot)
})

test('preserves distinct routing IDs while sharing the wallet identity and scoping stores', async () => {
  const created = []
  let storeGlobal
  class Peernet {
    stores = []
    identity = { id: 'wallet-identity-id' }
    constructor(options = {}) {
      this.routingId = options.routingId
    }
    get id() {
      return this.routingId || this.identity.id
    }
    get peerId() {
      return this.identity.id
    }
    async addStore(name, prefix, root, isPrivate) {
      created.push([name, prefix, root, isPrivate])
      storeGlobal[`${name}Store`] = { name }
      if (!isPrivate) this.stores.push(name)
    }
  }
  const nodeGlobal = { Peernet, localStorage: memoryStorage() }
  storeGlobal = nodeGlobal
  try {
    installNetworkStoreScope('mainnet', nodeGlobal)
    const node = new nodeGlobal.Peernet({ routingId: 'installation-a' })
    const secondNode = new nodeGlobal.Peernet({ routingId: 'installation-b' })
    assert.equal(node.id, 'installation-a')
    assert.notEqual(node.id, secondNode.id)
    assert.equal(node.peerId, 'wallet-identity-id')
    assert.notEqual(node.id, node.peerId)
    assert.equal(node.routingId, 'installation-a')
    assert.equal(secondNode.peerId, node.peerId)
    const otherDeviceGlobal = { Peernet, localStorage: memoryStorage() }
    installNetworkStoreScope('mainnet', otherDeviceGlobal)
    assert.equal(node.peerId, new otherDeviceGlobal.Peernet({ routingId: 'installation-c' }).peerId)
    const peachGlobal = { Peernet, localStorage: nodeGlobal.localStorage }
    installNetworkStoreScope('peach', peachGlobal)
    assert.equal(node.peerId, new peachGlobal.Peernet({ routingId: 'installation-d' }).peerId)
    await node.addStore('block', 'lfc', '.leofcoin/mainnet', false)
    await node.addStore('wallet', 'lfc', '.leofcoin/wallet', true)
    assert.equal(nodeGlobal.blockStore.name, 'block-mainnet')
    assert.equal(nodeGlobal.walletStore.name, 'wallet')
    assert.deepEqual(created.map(([name]) => name), ['block-mainnet', 'wallet'])
    assert.deepEqual(node.stores, ['block'])
    assert.throws(() => installNetworkStoreScope('peach', nodeGlobal), /already scoped/)
  } finally {
    delete nodeGlobal.blockStore
    delete nodeGlobal['block-mainnetStore']
    delete nodeGlobal.walletStore
  }
})
