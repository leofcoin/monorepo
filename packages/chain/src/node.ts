import { installBinaryPeerProtocol } from './binary-peer-protocol.js'
// import config from './config/config'
import Peernet from '@leofcoin/peernet'
import nodeConfig from '@leofcoin/lib/node-config'
import networks from '@leofcoin/networks'
import { type NodeOptions } from './constants.js'
import { guardPeerMessages, guardProviderDiscovery } from './connection-monitor.js'
import { nodeRoutingId } from './routing-identity-node.js'
import { nodeDataRoot } from './routing-identity.js'
import Storage from '@leofcoin/storage'
import { chainDiscoveryOptions, chainPeernetOptions, assertDiscoveryNamespace } from './star-namespace.js'
import { startRecoveryTransport } from './recovery-transport.js'
import { reserveNode, CURRENT_PEER_TRANSPORT_SECURITY } from './pq-runtime.js'

declare global {
  var Peernet: typeof import('@leofcoin/peernet').default | undefined
  var wrtc: typeof import('@vandeurenglenn/wrtc') | undefined
  var __swarmWrtcImpl: string | undefined
}

export default class Node {
  #node?: Peernet
  ready: Promise<this>

  constructor(config: NodeOptions = {}, password?: string) {
    this.ready = this._init(config, password)
  }

  async _init(options: NodeOptions = { autoStart: false }, password?: string) {
    let config = await chainDiscoveryOptions(options)
    const nativePq = config.transport?.kind === 'pq-tls'
    // Native PQ mode must use the installed compatible SDK, never a caller-
    // injected browser/legacy fallback implementation.
    const SDK = nativePq ? Peernet : globalThis.Peernet ?? Peernet
    if (SDK.discoveryProtocolVersion !== 3) throw new Error('Install the app-ID Peernet release before starting this node')
    if (nativePq && (SDK as unknown as {pqTransportVersion?:number}).pqTransportVersion !== 1)
      throw new Error('Install compatible native pinned PQ TLS Peernet and Swarm before starting this node')
    if(config.pqDiscoveryDirectory!==undefined&&(SDK as unknown as {pqLeaseAdmissionVersion?:number}).pqLeaseAdmissionVersion!==1)
      throw new Error('Install compatible native PQ lease admission Peernet; no static fallback')
    reserveNode(config)
    const autoStart = config.autoStart
    config = { ...config, autoStart: false }
    // Load the chain's supported native version before swarm starts discovery.
    // Swarm otherwise resolves its own older optional dependency.
    const backend = config.transport?.webrtc?.backend ||
      process.env.NETPEER_SWARM_WRTC_BACKEND || 'vandeurenglenn'
    if (!nativePq && backend === 'vandeurenglenn' && !globalThis.RTCPeerConnection && !globalThis.wrtc) {
      globalThis.wrtc = await import('@vandeurenglenn/wrtc')
      globalThis.__swarmWrtcImpl = backend
    }
    if (config.storeNamespace && !config.root) {
      const [network, networkVersion] = config.network.split(':')
      config.root = `.${network}/${networkVersion || 'mainnet'}/${config.storeNamespace}`
    }
    config = { ...config, routingId: await nodeRoutingId(config) }
    // reserveNode above forbids a missing PQ provider. The classical
    // convenience constructor is now loaded only on its legitimate fallback.
    const identity = config.identity ?? new (await import('@leofcoin/peernet/identity')).default(config.network)
    const peerOptions = {...chainPeernetOptions(config),identity}
    this.#node = await new SDK(peerOptions, password)
    Object.defineProperty(this.#node,'ledgerNetwork',{value:config.network,enumerable:true})
    Object.defineProperty(this.#node, 'nativePqTransport', { value: nativePq, enumerable: true })
    const pending = Object.freeze({postQuantum:false,profile:'native-pinned-pq-tls-pending'})
    Object.defineProperty(this.#node, 'transportSecurity', { enumerable: true, get: () => {
      if (!nativePq) return CURRENT_PEER_TRANSPORT_SECURITY
      const peer = this.#node as unknown as {nativePqTransportReady?:boolean;client?:{transportSecurity?:{postQuantum?:boolean;profile?:string;scope?:string}}}
      const security = peer.client?.transportSecurity
      return peer.nativePqTransportReady && security?.postQuantum === true && security.profile === 'native-pinned-pq-tls-v1' &&
        security.scope === 'private-loopback' ? security : pending
    } })
    if (config.genesis) Object.defineProperty(this.#node, 'pqGenesis', { value: config.genesis })
    assertDiscoveryNamespace(this.#node,config)
    installBinaryPeerProtocol(this.#node)
    guardPeerMessages(this.#node)
    guardProviderDiscovery(this.#node)
    await nodeConfig(config)
    if (config.genesis) {
      // Independent, local-only signing journal: not a Peernet-visible store,
      // not cleared with the ledger checkpoint/chainStore. ClassicLevel locks
      // this directory across processes and reserveUnique fsyncs each decision.
      const journal=new Storage('lfc-pq-vote-journal',nodeDataRoot(config))
      await journal.init()
      if (!journal.supportsDurableReservations) throw new Error('Native PQ signing journal is unavailable')
      Object.defineProperty(this.#node,'pqVoteJournal',{value:journal})
    }
    if (autoStart) {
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
