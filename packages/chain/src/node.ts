import { installBinaryPeerProtocol } from './binary-peer-protocol.js'
// import config from './config/config'
import Peernet from '@leofcoin/peernet'
import Identity from '@leofcoin/peernet/identity'
import nodeConfig from '@leofcoin/lib/node-config'
import networks from '@leofcoin/networks'
import { type NodeOptions } from './constants.js'
import { guardPeerMessages, guardProviderDiscovery } from './connection-monitor.js'
import { nodeRoutingId } from './routing-identity-node.js'
import { chainDiscoveryOptions, chainPeernetOptions, assertDiscoveryNamespace, disablePqPeerTransport } from './star-namespace.js'
import { startRecoveryTransport } from './recovery-transport.js'
import { reserveNode } from './pq-runtime.js'
import { PQ_NETWORK } from '@leofcoin/lib/pq'
import { assertSession, sessionFactory } from './pq-transport.js'

declare global {
  var Peernet: typeof import('@leofcoin/peernet').default | undefined
  var wrtc: typeof import('@vandeurenglenn/wrtc') | undefined
  var __swarmWrtcImpl: string | undefined
}

export default class Node {
  static readonly createPqSession = sessionFactory(Peernet)
  #node?: Peernet
  ready: Promise<this>

  constructor(config: NodeOptions = {}, password?: string) {
    this.ready = this._init(config, password)
  }

  async _init(options: NodeOptions = { autoStart: false }, password?: string) {
    const selectedSDK = globalThis.Peernet ?? Peernet
    let config = await chainDiscoveryOptions(options)
    const SDK = config.pqSession ? Peernet : selectedSDK
    if (config.pqSession) assertSession(SDK, config.pqSession)
    if (SDK.discoveryProtocolVersion !== 3) throw new Error('Install the app-ID Peernet release before starting this node')
    reserveNode(config)
    const autoStart = config.autoStart
    config = { ...config, autoStart: false }
    // Load the chain's supported native version before swarm starts discovery.
    // Swarm otherwise resolves its own older optional dependency.
    const backend = config.transport?.webrtc?.backend ||
      process.env.NETPEER_SWARM_WRTC_BACKEND || 'vandeurenglenn'
    if ((config.network !== PQ_NETWORK || config.pqSession) && backend === 'vandeurenglenn' && !globalThis.RTCPeerConnection && !globalThis.wrtc) {
      globalThis.wrtc = await import('@vandeurenglenn/wrtc')
      globalThis.__swarmWrtcImpl = backend
    }
    if (config.storeNamespace && !config.root) {
      const [network, networkVersion] = config.network.split(':')
      config.root = `.${network}/${networkVersion || 'mainnet'}/${config.storeNamespace}`
    }
    config = { ...config, routingId: config.pqSession?.routingId ?? await nodeRoutingId(config) }
    const peerOptions = {...chainPeernetOptions(config),identity:config.identity ?? new Identity(config.network)}
    // Construct exactly the SDK whose discovery version was checked above.
    this.#node = await new SDK(peerOptions, password)
    Object.defineProperty(this.#node,'ledgerNetwork',{value:config.network,enumerable:true})
    if (config.genesis) Object.defineProperty(this.#node, 'pqGenesis', { value: config.genesis })
    assertDiscoveryNamespace(this.#node,config)
    disablePqPeerTransport(this.#node, config)
    installBinaryPeerProtocol(this.#node)
    guardPeerMessages(this.#node)
    guardProviderDiscovery(this.#node)
    await nodeConfig(config)
    // PQ discovery starts in State.init, after the persisted genesis pin.
    if (autoStart && !config.pqSession) {
      this.#node.autoStart = true
      await startRecoveryTransport(this.#node)
    }

    globalThis.pubsub.subscribe('chain:ready', () => {
      // Recovery starts transport separately. This event still means the local
      // chain is usable, not merely that a socket or Star connection is open.
      pubsub.publish('node:ready', true)
    })
    return this
    // this.config = await config()
  }
}
