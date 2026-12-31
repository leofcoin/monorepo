import { PQ_CHAIN_ID } from '@leofcoin/launch-chain/pq-defaults'
import { publicChainId } from '@leofcoin/lib/pq-h3-public-profile'

export const NETWORK_STORAGE_KEY = 'leofcoin:selected-network:v2'
export const EXPLORER_SOURCE_STORAGE_KEY = 'leofcoin:explorer-source:v1'
export const EXPLORER_SOURCE_PREFERENCES = Object.freeze(['local-first', 'browser'])

export const SUPPORTED_NETWORKS = Object.freeze({
  h3: Object.freeze({ key: 'h3', network: 'leofcoin:pq-research-h3', networkVersion: 'h3', label: 'Leofcoin testnet', chainId: publicChainId, storageRoot: '.leofcoin/pq-h3' }),
  pq: Object.freeze({
    key: 'pq',
    network: 'leofcoin:pq',
    networkVersion: 'pq',
    label: 'Legacy PQ testnet',
    chainId: PQ_CHAIN_ID,
    storageRoot: '.leofcoin/pq'
  }),
  mainnet: Object.freeze({
    key: 'mainnet',
    network: 'leofcoin:mainnet',
    networkVersion: 'mainnet',
    label: 'Mainnet (experimental)',
    storageRoot: '.leofcoin/mainnet'
  }),
  peach: Object.freeze({
    key: 'peach',
    network: 'leofcoin:peach',
    networkVersion: 'peach',
    label: 'Peach testnet',
    explorerEndpoint: 'https://remote.leofcoin.org',
    storageRoot: '.leofcoin/peach'
  })
})

export function getNetwork(key) {
  if (!Object.hasOwn(SUPPORTED_NETWORKS, key)) throw new Error('Unsupported saved network; select a supported network explicitly. No wallet has been selected.')
  return SUPPORTED_NETWORKS[key]
}

export function getSelectedNetwork(storage = globalThis.localStorage) {
  const explicit = storage?.getItem(NETWORK_STORAGE_KEY)
  const previous = storage?.getItem('leofcoin:selected-network:v1')
  return getNetwork(explicit ?? (previous === 'peach' || previous === 'mainnet' ? previous : 'h3'))
}

export function setSelectedNetwork(key, storage = globalThis.localStorage) {
  const network = Object.hasOwn(SUPPORTED_NETWORKS, key) && SUPPORTED_NETWORKS[key]
  if (!network) throw new Error(`Unsupported network: ${key}`)
  storage.setItem(NETWORK_STORAGE_KEY, key)
  return network
}

export function getExplorerSourcePreference(storage = globalThis.localStorage) {
  const preference = storage?.getItem(EXPLORER_SOURCE_STORAGE_KEY)
  return EXPLORER_SOURCE_PREFERENCES.includes(preference) ? preference : 'local-first'
}

export function setExplorerSourcePreference(preference, storage = globalThis.localStorage) {
  if (!EXPLORER_SOURCE_PREFERENCES.includes(preference)) throw new Error(`Unsupported explorer source preference: ${preference}`)
  storage.setItem(EXPLORER_SOURCE_STORAGE_KEY, preference)
  return preference
}

export function installNetworkStoreScope(key, global = globalThis) {
  if(key==='h3')throw new Error('Unsupported network for legacy store scope: H3 uses its own independently verified replica')
  const network = Object.hasOwn(SUPPORTED_NETWORKS, key) && SUPPORTED_NETWORKS[key]
  if (!network) throw new Error(`Unsupported network: ${key}`)
  const Peernet = global.Peernet
  if (typeof Peernet !== 'function') throw new Error('Peernet is not available for network store isolation')
  if (Peernet.networkStoreScope === key) return
  if (Peernet.networkStoreScope) throw new Error('Peernet stores are already scoped to another network')

  class NetworkScopedPeernet extends Peernet {
    async addStore(name, prefix, root, isPrivate = true) {
      const storeName = name === 'wallet' ? name : `${name}-${key}`
      const storeIsPrivate = ['block', 'transaction', 'chain', 'data', 'message', 'share'].includes(name)
        ? false
        : isPrivate
      await super.addStore(storeName, prefix, root, storeIsPrivate)
      if (storeName !== name) {
        global[`${name}Store`] = global[`${storeName}Store`]
        const index = this.stores.lastIndexOf(storeName)
        if (index !== -1) this.stores[index] = name
      }
    }
  }
  Object.defineProperty(NetworkScopedPeernet, 'networkStoreScope', { value: key })
  global.Peernet = NetworkScopedPeernet
}
