import assert from 'node:assert/strict'
import test from 'node:test'
import {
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

test('defaults to the pinned H3 chain and preserves explicit older networks', () => {
  assert.equal(getSelectedNetwork(memoryStorage()).key, 'h3')
  assert.match(getNetwork('h3').chainId, /^lfc-pq-research-h3:chain:[0-9a-f]{128}$/)
  assert.notEqual(getNetwork('h3').storageRoot,getNetwork('pq').storageRoot)
  assert.equal(getSelectedNetwork(memoryStorage({'leofcoin:selected-network:v1':'pq'})).key,'h3')
  assert.match(getNetwork('pq').chainId, /^lfc:[0-9a-f]{64}$/)
  assert.equal(getNetwork('mainnet').network, 'leofcoin:mainnet')
  assert.equal(getNetwork('peach').network, 'leofcoin:peach')
  assert.throws(() => getNetwork('invalid'), /Unsupported saved network/)
})

test('persists only supported network selections', () => {
  const storage = memoryStorage()
  assert.equal(setSelectedNetwork('mainnet', storage), SUPPORTED_NETWORKS.mainnet)
  assert.equal(storage.getItem(NETWORK_STORAGE_KEY), 'mainnet')
  assert.equal(getSelectedNetwork(storage).key, 'mainnet')
  assert.throws(() => setSelectedNetwork('unknown', storage), /Unsupported network/)
  assert.equal(storage.getItem(NETWORK_STORAGE_KEY), 'mainnet')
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

test('unknown saved network selections fail closed and H3 is separate from the governed PQ wallet', () => {
  assert.equal(getSelectedNetwork(memoryStorage({[NETWORK_STORAGE_KEY]:'h3'})).network,'leofcoin:pq-research-h3')
  assert.throws(()=>installNetworkStoreScope('h3',{}),/Unsupported network/)
  for (const key of ['pq-h3', 'leofcoin:pq-research-h3', '', '__proto__']) {
    const storage = memoryStorage({ [NETWORK_STORAGE_KEY]: key })
    assert.throws(() => getSelectedNetwork(storage), /Unsupported saved network/)
    assert.equal(storage.getItem(NETWORK_STORAGE_KEY), key)
    assert.throws(() => installNetworkStoreScope(key, {}), /Unsupported network/)
  }
})
