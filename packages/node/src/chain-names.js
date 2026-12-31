import { compactIdentifier } from './identifier-display.js'
export const KNOWN_NETWORKS = Object.freeze({
  'leofcoin:pq': 'PQ testnet',
  'leofcoin:pq-research-h3': 'Leofcoin testnet',
  'leofcoin:mainnet': 'Mainnet (experimental)',
  'leofcoin:peach': 'Peach testnet'
})

export const chainNameForIdentity = identity => KNOWN_NETWORKS[identity?.network]

export const shortChainId = (chainId) => {
  if (!chainId) return ''
  return compactIdentifier(chainId, 14, 8)
}
