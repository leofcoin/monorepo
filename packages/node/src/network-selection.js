export const NETWORK_STORAGE_KEY = 'leofcoin:selected-network:v1'
export const EXPLORER_SOURCE_STORAGE_KEY = 'leofcoin:explorer-source:v1'
export const EXPLORER_SOURCE_PREFERENCES = Object.freeze(['local-first', 'browser'])

export const SUPPORTED_NETWORKS = Object.freeze({
  mainnet: Object.freeze({
    key: 'mainnet',
    network: 'leofcoin:mainnet',
    networkVersion: 'mainnet',
    label: 'Mainnet (not launched)',
    unavailableReason: 'Mainnet is not launched. Post-quantum consensus, transport and wallet readiness must be verified first.',
    storageRoot: '.leofcoin/mainnet'
  }),
  pq: Object.freeze({
    key: 'pq',
    network: 'leofcoin:pq-research-h3',
    networkVersion: 'research-pqh3-v1',
    label: 'H3 compact PQ wallet (offline)',
    mode: 'pq-private',
    storageRoot: undefined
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
  return Object.hasOwn(SUPPORTED_NETWORKS, key) ? SUPPORTED_NETWORKS[key] : SUPPORTED_NETWORKS.peach
}

let documentNetwork

export function getSelectedNetwork(storage) {
  // The actual browser entry freezes the mode for the lifetime of a document.
  // A separate tab updating the shared preference must not switch a running
  // signer, chain or wallet in place. Explicit injected storage is a raw read.
  if (arguments.length === 0 && documentNetwork) return documentNetwork
  if (storage === undefined) storage = globalThis.localStorage
  const key = storage?.getItem(NETWORK_STORAGE_KEY)
  if (key == null) return SUPPORTED_NETWORKS.peach
  if (Object.hasOwn(SUPPORTED_NETWORKS, key)) return SUPPORTED_NETWORKS[key]
  return Object.freeze({ key: 'unknown', label: 'Unknown saved network',
    unavailableReason: 'The saved network selection is unrecognized. Select Peach explicitly; no wallet has been opened.' })
}

export function freezeDocumentNetwork() {
  documentNetwork ||= getSelectedNetwork(globalThis.localStorage)
  return documentNetwork
}

export function assertNetworkAvailable(network) {
  if (!network || !Object.hasOwn(SUPPORTED_NETWORKS, network.key)) throw new Error('Unsupported network')
  const configured = SUPPORTED_NETWORKS[network.key]
  if (configured.unavailableReason) throw new Error(configured.unavailableReason)
  if (configured.mode === 'pq-private') throw new Error('PQ wallet requires the dedicated browser startup branch; no classical fallback')
  return configured
}

export function setSelectedNetwork(key, storage = globalThis.localStorage) {
  if (!Object.hasOwn(SUPPORTED_NETWORKS, key)) throw new Error(`Unsupported network: ${key}`)
  const network = SUPPORTED_NETWORKS[key]
  if (network.unavailableReason) throw new Error(network.unavailableReason)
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
  if (!Object.hasOwn(SUPPORTED_NETWORKS, key)) throw new Error(`Unsupported network: ${key}`)
  const network = SUPPORTED_NETWORKS[key]
  if (network.mode === 'pq-private') throw new Error('PQ stores require chain/account-specific physical isolation')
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
