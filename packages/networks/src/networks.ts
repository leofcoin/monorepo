// todo only one star needed, no need to have one for each network
// unless we change anything to the star protocol
// version differences should be handled in the chain
// maybe a good way to handle could be in p2pt-swarm

/** Mainnet has not launched. No API/client/CLI path should reach secrets,
 * stores, discovery or remote endpoints for a production namespace. */
export const MAINNET_PRELAUNCH_BLOCKED =
  'Leofcoin mainnet is not launched: verified post-quantum transport is required before launch'

/** Research artifacts are blocked from the shared legacy runtime until every
 * profile-specific runtime gate passes. The standalone H2 driver is separate. */
export const H2_PRELAUNCH_BLOCKED = 'Leofcoin H2 research runtime is not activated'
export const H3_PRELAUNCH_BLOCKED = 'Leofcoin H3 research runtime is not activated'
export function assertResearchH2Inactive(network?: unknown, networkVersion?: unknown) {
  const matches = (name: string, version: string) => [network,networkVersion].some(value =>
    typeof value === 'string' && value.split(':').some(part => [name,version].includes(part.trim().toLowerCase())))
  if(matches('pq-research-h3','research-pqh3-v1'))throw new Error(H3_PRELAUNCH_BLOCKED)
  const isH2 = (value: string) => ['pq-research-h2','research-pqh2-v1'].includes(value.trim().toLowerCase())
  if ((typeof network === 'string' && network.split(':').some(isH2)) ||
      (typeof networkVersion === 'string' && networkVersion.split(':').some(isH2)))
    throw new Error(H2_PRELAUNCH_BLOCKED)
}

export function assertPrelaunchNetwork(network?: unknown, networkVersion?: unknown) {
  assertResearchH2Inactive(network,networkVersion)
  const mainnet = (value: string) => value.trim().toLowerCase() === 'mainnet'
  if (typeof networkVersion === 'string' && mainnet(networkVersion)) throw new Error(MAINNET_PRELAUNCH_BLOCKED)
  if (network === undefined) return
  if (typeof network !== 'string' || !network.trim()) throw new Error('Invalid chain network')
  const parts = network.trim().split(':')
  if (parts.length === 1 || parts.some(mainnet)) throw new Error(MAINNET_PRELAUNCH_BLOCKED)
  if (parts.length !== 2 || parts.some(part => !part)) throw new Error('Invalid chain network')
}

export default {
  leofcoin: {
    pq: {
      description: 'Experimental ML-DSA-87 private disposable chain; one node per realm',
      stars: []
    },
    mainnet: {
      // ports don't really matter since it is favorable to have it begind a ngninx proxy but if we change something to the proto it's easier maybe?
      port: 44444,
      // todo a versionhash would be nice to have as a double check?
      versionHash: '0',
      // a short description identifying the version
      description: 'Mainnet not launched; verified post-quantum transport required before launch',
      stars: []
    },

    peach: {
      faucet: 'https://remote.leofcoin.org/faucet',
      port: 44444,
      description: 'Main testnet: latest step before merging into main',
      versionHash: '1',
      stars: ['wss://star.leofcoin.org'] // todo webrtc and bittorent stars
    }
  }
}
