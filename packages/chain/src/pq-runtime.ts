import { assertPrelaunchNetwork, assertResearchH2Inactive, MAINNET_PRELAUNCH_BLOCKED } from '@leofcoin/networks'
import { isPqIdentityProvider, PQ_NETWORK } from '@leofcoin/lib/pq'
import { assertPqGenesis, type PqGenesis } from '@leofcoin/lib/pq-genesis'

/**
 * The current @netpeer/swarm transports (WebRTC, WebTransport and Star circuit)
 * do not enforce post-quantum end-to-end authentication and key establishment.
 * A caller-supplied flag/transport name or an ML-DSA ledger identity cannot
 * establish that capability. Keep production unavailable until the transport
 * implementation and launch prerequisites are reviewed and verified together.
 */
export const MAINNET_TRANSPORT_BLOCKED = MAINNET_PRELAUNCH_BLOCKED

export const CURRENT_PEER_TRANSPORT_SECURITY = Object.freeze({
  postQuantum: false,
  profile: 'classical-transport' as const
})

export const assertPrelaunchTransportNetwork = assertPrelaunchNetwork

// One node per realm. Never release a reservation after failure: stores may have opened.
let reservation: { chainId: string; chainStarted: boolean } | undefined

export function reserveNode(config: { network?: string; genesis?: PqGenesis; identity?: unknown }) {
  if (reservation) throw new Error('PQ realm already reserved; use a new process/isolated browser realm')
  assertResearchH2Inactive(config.network,config.genesis?.network)
  const identity = config.identity
  const selectedAccount = identity && typeof identity === 'object'
    ? (identity as { selectedAccount?: unknown }).selectedAccount
    : undefined
  if (config.network !== PQ_NETWORK) {
    if (config.genesis || isPqIdentityProvider(config.identity) ||
      (typeof selectedAccount === 'string' && selectedAccount.startsWith('lfc-pq')))
      throw new Error('PQ genesis/identity forbidden on classical networks')
    return
  }
  assertPqGenesis(config.genesis)
  if (!isPqIdentityProvider(config.identity)) throw new Error('PQ network requires an explicit PQ identity provider')
  config.identity.bindChainId(config.genesis.chainId)
  for (const name of ['peernet', 'chain', 'accountStore', 'walletStore', 'blockStore', 'transactionStore',
    'chainStore', 'stateStore', 'accountsStore', 'contractStore', 'transactionPoolStore']) {
    const realm = globalThis as typeof globalThis & Record<string, unknown>
    if (realm[name]) throw new Error(`PQ realm is not empty (${name}); use a new process/isolated browser realm`)
  }
  reservation = { chainId: config.genesis.chainId, chainStarted: false }
}

export function reserveChain(network?: string, genesis?: PqGenesis, networkVersion?: string) {
  if (network !== PQ_NETWORK) {
    if (reservation) throw new Error('Classical chain forbidden in a PQ realm')
  }
  // Chain may be constructed without Node, or with an already-created SDK.
  // Check both the requested ledger and the active peer namespace, before any
  // store/bootstrap work, so neither the legacy alias nor an omitted option
  // can accidentally activate the prelaunch production namespace.
  assertResearchH2Inactive(genesis?.network)
  assertPrelaunchTransportNetwork(network, networkVersion)
  const activePeer = globalThis.peernet as { ledgerNetwork?: string; network?: string } | undefined
  assertPrelaunchTransportNetwork(activePeer?.ledgerNetwork)
  assertPrelaunchTransportNetwork(activePeer?.network)
  if (network !== PQ_NETWORK) {
    if (genesis !== undefined) throw new Error('PQ genesis forbidden on classical chains')
    return
  }
  assertPqGenesis(genesis)
  const realm = globalThis as typeof globalThis & Record<string, unknown>
  const peer = realm.peernet
  const peerGenesis = peer && typeof peer === 'object'
    ? (peer as { pqGenesis?: unknown }).pqGenesis
    : undefined
  const peerChainId = peerGenesis && typeof peerGenesis === 'object'
    ? (peerGenesis as { chainId?: unknown }).chainId
    : undefined
  if (!reservation || reservation.chainId !== genesis.chainId || reservation.chainStarted ||
    !peer || typeof peer !== 'object' ||
    (peer as { ledgerNetwork?: unknown }).ledgerNetwork !== PQ_NETWORK ||
    peerChainId !== genesis.chainId)
    throw new Error('PQ chain requires its initialized, matching, unused PQ node realm')
  reservation.chainStarted = true
}
