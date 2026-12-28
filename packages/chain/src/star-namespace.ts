import addresses from '@leofcoin/addresses'
import { createChainIdentity } from '@leofcoin/lib/chain-identity'
import { DEFAULT_NODE_OPTIONS, CHAIN_APP_ID, PROTOCOL_VERSION, type NodeOptions } from './constants.js'
import { nodeDataRoot } from './routing-identity.js'
import { PQ_NETWORK } from '@leofcoin/lib/pq'
import { PQ_H3_NETWORK,PQ_H3_VERSION } from '@leofcoin/lib/pq-h3-profile'
import { validatePqGenesis } from '@leofcoin/lib/pq-genesis'
import { pqStars } from './pq-transport.js'
export { chainNetwork } from './ledger-network.js'

type DiscoveryOptions = NodeOptions & { network: string }

/** Pin discovery to bundled genesis before starting the transport; never derive it from an untrusted peer. */
export async function chainDiscoveryOptions(options: NodeOptions = {}): Promise<DiscoveryOptions> {
  // Old launchers may still pass these internally. Do not expose or forward
  // them as competing SDK options, and never accept contradictory labels.
  const {networkVersion,version,...input} = options as NodeOptions & {networkVersion?:string;version?:string}
  const config = {...DEFAULT_NODE_OPTIONS,...input}
  if(config.network===PQ_H3_NETWORK||config.protocolVersion===PQ_H3_VERSION||networkVersion===PQ_H3_VERSION||version===PQ_H3_VERSION)throw new Error('H3 requires the dedicated independently pinned controlled runtime')
  if (Object.hasOwn(input, 'security')) throw new Error('Use a local pqSession, not raw security options')
  if (input.pqSession !== undefined && (!input.pqSession || config.network !== PQ_NETWORK))
    throw new Error('A PQ session requires leofcoin:pq')
  if (typeof config.network !== 'string' || !config.network) throw new Error('Chain discovery requires a network')
  if (Object.hasOwn(options,'protocol') || Object.hasOwn(options,'discoveryNetwork')) throw new Error('Use network and protocolVersion for discovery')
  if (config.network === PQ_NETWORK) {
    if (!config.genesis) throw new Error('PQ discovery requires a genesis bundle')
    // A loopback signaling server does not constrain the peers, ICE servers,
    // or relays it advertises. Check the same snapshot that will be forwarded,
    // before awaiting genesis validation or allowing caller-owned arrays to change.
    if (config.transport !== undefined) throw new Error('PQ peer transport is disabled; transport options are forbidden')
    if (config.pqSession) {
      if (config.routingId !== undefined || config.routingAccount !== undefined)
        throw new Error('PQ routing identity must come from the session')
      config.stars = pqStars(input.stars)
    } else {
      if (input.stars !== undefined && (!Array.isArray(input.stars) || input.stars.length !== 0))
        throw new Error('PQ peer transport is disabled; local or public stars are forbidden')
      if (config.autoStart !== false) throw new Error('PQ peer transport is disabled; autoStart must be false')
      config.stars = []
      Object.freeze(config.stars)
    }
    config.genesis = await validatePqGenesis(config.genesis)
  } else if (config.genesis) throw new Error('PQ genesis forbidden on classical networks')
  if (networkVersion !== undefined && networkVersion !== (config.network.split(':')[1] ?? 'mainnet'))
    throw new Error('Use the full network name; legacy networkVersion conflicts with network')
  if (version !== undefined && version !== config.protocolVersion) throw new Error('Chain discovery version mismatch')
  const identity = await createChainIdentity(config.network, config.genesis?.addresses ?? addresses)
  if (config.chainId !== undefined && config.chainId !== identity.chainId) throw new Error('Discovery chainId does not match bundled genesis')
  if (config.protocolVersion !== PROTOCOL_VERSION) throw new Error('Chain discovery version mismatch')
  return {...config,chainId:identity.chainId}
}

/** Keep recovery and reconnect paths from starting the classical peer transport. */
export function disablePqPeerTransport(peer: object, config: DiscoveryOptions) {
  if (config.network !== PQ_NETWORK) return
  if (config.pqSession) {
    const bound = peer as { id?: string; security?: unknown }
    if (bound.id !== config.pqSession.routingId || bound.security !== config.pqSession.security ||
        Object.getOwnPropertyDescriptor(peer, 'security')?.writable !== false)
      throw new Error('Peernet did not bind the required PQ session')
    Object.defineProperty(peer, 'pqSessionEnabled', { value: true })
    return
  }
  Object.defineProperty(peer, 'start', {
    value: async () => { throw new Error('PQ peer transport is disabled pending a reviewed authenticated transport') },
    writable: false,
    configurable: false
  })
}

/** Adapt chain wallet/ledger configuration; never pass its legacy aliases to Peernet. */
export function chainPeernetOptions(config: DiscoveryOptions) {
  const {network,protocolVersion,chainId,pqSession,...options} = config
  delete options.genesis
  delete options.identity
  const name = network.split(':')[1] ?? 'mainnet'
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(name)) throw new Error('Invalid chain network name')
  return {...options,...(pqSession ? { security: pqSession.security } : {}),
    root:nodeDataRoot(config),network:`${CHAIN_APP_ID}:${name}`,protocolVersion,chainId}
}

export function assertDiscoveryNamespace(peer: {namespace?:unknown}, config: DiscoveryOptions) {
  const scope = peer.namespace as {protocolVersion?:string;network?:string;chainId?:string}
  if (!scope || scope.protocolVersion !== config.protocolVersion ||
    scope.network !== chainPeernetOptions(config).network || scope.chainId !== config.chainId)
    throw new Error('Chain requires the network-isolated Peernet release before starting discovery')
}
