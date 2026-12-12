import Peer from '@netpeer/swarm/peer'
import { chainNetwork } from './ledger-network.js'
import { PQ_NETWORK } from '@leofcoin/lib/pq'
import { Codec } from '@leofcoin/codec-format-interface'
import { requestTimeout } from './protocol.js'
import { requestRecoveryContent } from './recovery-transport.js'
import type Peernet from '@leofcoin/peernet'
import type { ChainPeer, PeerProtocols } from './types.js'

const INITIAL_RECONNECT_DELAY = 5000
const MAX_RECONNECT_DELAY = 30000

const isChainStore = (store: unknown): store is 'block' | 'transaction' | 'transactionPool' =>
  store === 'block' || store === 'transaction' || store === 'transactionPool'

export const guardProviderDiscovery = (peernet: Peernet & { protos: PeerProtocols }) => {
  const handleData = peernet.handleData.bind(peernet)
  peernet.handleData = async (peer: Peer, id: string, proto: { decoded: { hash: string; store?: string } }) => {
    const { hash, store: storeName } = proto.decoded
    if (!isChainStore(storeName)) return handleData(peer, id, proto)

    // A data server must not turn a local miss into another network request.
    // Peernet dispatches this handler without awaiting its returned promise.
    let data: Uint8Array = new Uint8Array()
    try {
      const store = globalThis[`${storeName}Store`]
      if (store && !('private' in store && store.private) && await store.has(hash)) {
        const bytes = await store.get(hash)
        if (!(bytes instanceof Uint8Array) || bytes.length === 0) {
          throw new Error('local content is unavailable')
        }
        data = bytes
      } else {
        console.warn(`Requested content unavailable in ${storeName}: ${hash}`)
      }
    } catch (error) {
      console.error(`Local chain data read failed in ${storeName}: ${hash}`, error)
    }

    try {
      const response = new peernet.protos['peernet-data-response']({ hash, data })
      const message = await peernet.prepareMessage(response)
      await peernet.sendMessage(peer, id, message.encoded)
    } catch (error) {
      console.error(`Incoming chain data response failed in ${storeName}: ${hash}`, error)
    }
  }

  peernet.walk = async (hash: string) => {
    if (!hash) throw new Error('hash expected for provider discovery')
    const request = new peernet.protos['peernet-dht']({ hash })
    const message = await peernet.prepareMessage(request)
    const connections: Record<string, ChainPeer> = peernet.connections
    const requests = Object.entries(connections).filter(
      ([id, peer]) => id !== peernet.id && peer.connected
    ).map(async ([id, peer]) => {
      let timeout: ReturnType<typeof setTimeout> | undefined
      try {
        const result = await Promise.race([
          peer.request(message.encoded),
          new Promise<never>((_, reject) => {
            timeout = setTimeout(() => reject(new Error('provider discovery timed out')), requestTimeout)
          })
        ])
        if (!(result instanceof Uint8Array)) throw new TypeError('Peer response must be Uint8Array')
        const bytes = result
        if (new Codec(bytes).name !== 'peernet-dht-response') throw new Error('invalid provider response codec')
        const response = new peernet.protos['peernet-dht-response'](bytes).decoded as { hash?: unknown; has?: unknown }
        if (response.hash !== hash) throw new Error('provider response hash mismatch')
        // A fast negative response must not win over a slower content provider.
        if (!response.has) throw new Error('peer does not provide content')
        const address = 'remoteAddress' in peer ? peer.remoteAddress : undefined
        if (address !== undefined && typeof address !== 'string') throw new Error('invalid provider address')
        peernet.dht.addProvider({ id, address: address || '127.0.0.1' }, hash)
      } catch (error) {
        if ((error as Error).message !== 'peer does not provide content') {
          console.warn(`Provider discovery failed for ${id}:`, (error as Error)?.message ?? error)
        }
        throw error
      } finally {
        clearTimeout(timeout)
      }
    })
    if (requests.length === 0) return
    try {
      await Promise.any(requests)
    } catch (error) {
      if (!(error instanceof AggregateError)) throw error
      console.warn(`No connected provider found for ${hash}`)
    }
  }
  const requestData = peernet.requestData.bind(peernet)
  peernet.requestData = async (hash: string, store: string | { name?: string }, options?: { providerIndex?: number }) => {
    const storeName = typeof store === 'string' ? store : store?.name
    if (!isChainStore(storeName)) {
      return requestData(hash, store, options)
    }
    const probe = await peernet.prepareMessage(new peernet.protos['peernet-dht']({ hash, store: storeName }))
    const request = await peernet.prepareMessage(new peernet.protos['peernet-data']({ hash, store: storeName }))
    try {
      return await requestRecoveryContent(peernet, async (_id, peer) => {
        const availability = await peer.request(probe.encoded)
        if (!(availability instanceof Uint8Array)) throw new TypeError('Peer response must be Uint8Array')
        const probeBytes = availability
        if (new Codec(probeBytes).name !== 'peernet-dht-response') throw new Error('invalid provider response codec')
        const provider = new peernet.protos['peernet-dht-response'](probeBytes).decoded as { hash?: unknown; has?: unknown }
        if (provider.hash !== hash || !provider.has) throw new Error('peer does not provide content in requested store')
        const result = await peer.request(request.encoded)
        if (!(result instanceof Uint8Array)) throw new TypeError('Peer response must be Uint8Array')
        const bytes = result
        if (new Codec(bytes).name !== 'peernet-data-response') throw new Error('invalid data response codec')
        const response = new peernet.protos['peernet-data-response'](bytes).decoded as { hash?: unknown; data?: unknown }
        if (response.hash !== hash || !(response.data instanceof Uint8Array) || response.data.length === 0) {
          throw new Error('invalid content response')
        }
        return response.data
      })
    } catch (error) {
      throw new Error(`Content unavailable in ${storeName}: ${hash}`, { cause: error })
    }
  }
}

export const isSendablePeer = (peer: unknown): peer is Peer => {
  if (!peer || typeof peer !== 'object') return false
  const candidate = peer as Record<string, unknown>
  if (typeof candidate.send !== 'function') return false
  if (candidate.connected === true) return true
  return typeof candidate.once === 'function' && typeof candidate.removeListener === 'function'
}

export const guardPeerMessages = (peernet: Peernet) => {
  const sendMessage = peernet.sendMessage.bind(peernet)
  peernet.sendMessage = (peer: unknown, ...args: [id: unknown, data: unknown]) => {
    if (isSendablePeer(peer)) return sendMessage(peer, ...args)

    for (const [peerId, connection] of Object.entries(peernet.connections || {})) {
      if (connection === peer) delete peernet.connections[peerId]
    }
    return Promise.resolve(undefined)
  }
}

/**
 * Connection Monitor - Monitors peer connections and handles reconnection logic
 */
export default class ConnectionMonitor {
  #isMonitoring: boolean = false
  #checkInterval: NodeJS.Timeout | null = null
  #reconnectDelay: number = INITIAL_RECONNECT_DELAY
  #reconnectTimer: NodeJS.Timeout | null = null
  #healthCheckInterval: number = 60000
  #version?: string
  #lastHealthCheckAt: number = 0
  #reconnecting: boolean = false

  // event handlers to remove later
  #onOnline: (() => void) | null = null
  #onVisibilityChange: (() => void) | null = null
  #onSigcont: (() => void) | null = null
  #onPeerConnected: (() => void) | null = null

  get isMonitoring() {
    return this.#isMonitoring
  }

  get connectedPeers(): ChainPeer[] {
    return Object.values(globalThis.peernet?.connections || {}).filter((peer) => peer.connected)
  }

  get compatiblePeers() {
    return this.connectedPeers.filter((peer) => {
      if (!peer.version || !this.#version) return false
      const [peerMajor, peerMinor] = peer.version.split('.')
      const [localMajor, localMinor] = this.#version.split('.')
      return peerMajor === localMajor && peerMinor === localMinor
    })
  }

  get disconnectedPeers() {
    return Object.values(globalThis.peernet?.connections || {}).filter((peer) => !peer.connected)
  }

  #pruneInvalidConnections() {
    const connections = globalThis.peernet?.connections
    if (!connections) return

    for (const [peerId, peer] of Object.entries(connections)) {
      if (!isSendablePeer(peer)) {
        delete connections[peerId]
        console.warn(`Removed invalid peer connection: ${peerId}`)
      }
    }
  }

  start(version: string) {
    this.#version = version
    // Offline PQ nodes must not reconnect, dial fallback stars, or probe the internet.
    if (chainNetwork() === PQ_NETWORK && !(globalThis.peernet as { pqSessionEnabled?: boolean })?.pqSessionEnabled) {
      console.warn('PQ peer transport disabled; connection monitor not started')
      return
    }
    console.log(`🔗 Connection Monitor initialized for version: ${this.#version}`)

    if (this.#isMonitoring) return

    this.#isMonitoring = true
    console.log('🔄 Starting connection monitor...')

    // Listen for resume/network events (browser + node/electron)
    if (typeof window !== 'undefined' && typeof document !== 'undefined') {
      this.#onOnline = () => {
        console.log('🌐 Network online — attempting restore')
        void this.#restoreNetwork()
      }
      window.addEventListener('online', this.#onOnline)

      this.#onVisibilityChange = () => {
        if (document.visibilityState === 'visible') {
          console.log('💡 Visibility regained')
          if (this.connectedPeers.length === 0) {
            console.log('💡 Visibility regained — attempting restore')
            void this.#restoreNetwork()
          }
        }
      }
      document.addEventListener('visibilitychange', this.#onVisibilityChange)
    }

    if (typeof process !== 'undefined' && typeof process.on === 'function') {
      this.#onSigcont = () => {
        console.log('🔔 Process resumed (SIGCONT) — attempting restore')
        void this.#restoreNetwork()
      }
      try {
        process.on('SIGCONT', this.#onSigcont)
      } catch (e) {
        // ignore if not supported
      }
    }

    // prime last check timestamp and start periodic checks
    this.#lastHealthCheckAt = Date.now()
    this.#checkInterval = setInterval(() => {
      this.#healthCheck()
    }, this.#healthCheckInterval)

    // Cancel pending reconnect timers when a peer connects successfully
    this.#onPeerConnected = () => {
      if (this.#reconnectTimer) {
        clearTimeout(this.#reconnectTimer)
        this.#reconnectTimer = null
      }
      this.#reconnecting = false
      this.#reconnectDelay = INITIAL_RECONNECT_DELAY
    }
    globalThis.pubsub?.subscribe('peer:connected', this.#onPeerConnected)
  }

  stop() {
    if (!this.#isMonitoring) return

    this.#isMonitoring = false
    if (this.#checkInterval) {
      clearInterval(this.#checkInterval)
      this.#checkInterval = null
    }

    // remove listeners
    if (typeof window !== 'undefined') {
      if (this.#onOnline) {
        window.removeEventListener('online', this.#onOnline)
        this.#onOnline = null
      }
      if (this.#onVisibilityChange) {
        document.removeEventListener('visibilitychange', this.#onVisibilityChange)
        this.#onVisibilityChange = null
      }
    }
    if (typeof process !== 'undefined' && typeof process.removeListener === 'function' && this.#onSigcont) {
      try {
        process.removeListener('SIGCONT', this.#onSigcont)
      } catch (e) {
        // ignore
      }
      this.#onSigcont = null
    }

    if (this.#onPeerConnected) {
      globalThis.pubsub?.unsubscribe('peer:connected', this.#onPeerConnected)
      this.#onPeerConnected = null
    }

    if (this.#reconnectTimer) {
      clearTimeout(this.#reconnectTimer)
      this.#reconnectTimer = null
    }

    console.log('⏹️ Connection monitor stopped')
  }

  async #healthCheck() {
    this.#pruneInvalidConnections()

    const now = Date.now()
    const expectedNext = this.#lastHealthCheckAt + this.#healthCheckInterval
    const drift = now - expectedNext
    this.#lastHealthCheckAt = now

    // Detect large timer drift (common after sleep) and proactively attempt restore
    if (drift > 5000) {
      console.log(`⏰ Detected timer drift of ${drift}ms (likely system sleep) — attempting restore`)
      // Fire and forget; normal reconnection/backoff still applies below
      void this.#restoreNetwork()
    }

    const connectedPeers = this.connectedPeers
    const compatiblePeers = this.compatiblePeers
    const disconnectedPeers = this.disconnectedPeers

    console.log(
      `🔍 Health check: ${connectedPeers.length} connected, ${compatiblePeers.length} compatible, ${disconnectedPeers.length} negotiating`
    )

    // If we have no connections or none are compatible, try to reconnect.
    // Don't trigger reconnection if peers are still in WebRTC ICE negotiation (disconnectedPeers > 0) —
    // reinit() would tear down the in-flight handshake.
    if (connectedPeers.length === 0 && disconnectedPeers.length === 0 && !this.#reconnectTimer) {
      console.warn('⚠️ No peer connections detected — attempting reconnection')
      await this.#attemptReconnection()
    } else if (compatiblePeers.length === 0 && connectedPeers.length > 0 && !this.#reconnectTimer) {
      console.warn('⚠️ No compatible peers found — attempting reconnection')
      await this.#attemptReconnection()
    }
    // Publish connection status
    globalThis.pubsub?.publish('connection-status', {
      connected: connectedPeers.length,
      compatible: compatiblePeers.length,
      healthy: compatiblePeers.length > 0
    })
  }

  // lightweight TCP probe to detect internet connectivity in Node.js
  async #isOnLine(timeout = 1500): Promise<boolean> {
    // If not running in Node, fallback to navigator.onLine if available, otherwise assume online

    if (navigator?.onLine !== undefined) {
      return navigator.onLine
    }

    return new Promise(async (resolve) => {
      try {
        // lazy require so bundlers / browser builds don't break
        // eslint-disable-next-line @typescript-eslint/no-var-requires
        const net = await import('net')
        const socket = new net.Socket()
        let finished = false
        const finish = (val: boolean) => {
          if (finished) return
          finished = true
          try {
            socket.destroy()
          } catch (e) {
            // ignore
          }
          resolve(val)
        }

        socket.setTimeout(timeout)
        socket.once('connect', () => finish(true))
        socket.once('error', () => finish(false))
        socket.once('timeout', () => finish(false))

        // connect to Cloudflare DNS (1.1.1.1) on TCP/53 — fast and reliable
        socket.connect(53, '1.1.1.1')
      } catch (e) {
        resolve(false)
      }
    })
  }

  // Called on visibility/online/resume events
  async #restoreNetwork() {
    if (this.#reconnecting) {
      console.log('🔁 Reconnection already in progress, skipping')
      return
    }
    this.#reconnecting = true

    if (this.connectedPeers.length > 0) {
      console.log('✅ Already connected to peers, skipping restoration')
      this.#reconnecting = false
      return
    }

    console.log('🔁 Restoring network')

    try {
      const online = chainNetwork() === PQ_NETWORK || await this.#isOnLine(1500)
      if (!online) {
        console.warn('⚠️ No internet detected, skipping restore')
        this.#reconnecting = false
        return
      }
    } catch (e) {
      // If the probe failed for any reason, continue with restore attempt
      console.warn('⚠️ Online probe failed, proceeding with restore', (e as any)?.message || e)
    }

    try {
      // Try multiple restoration approaches
      console.log('🔄 Attempting network restoration...')

      // Approach 1: Try client.reinit if available
      if (globalThis.peernet?.client?.reinit) {
        console.log('  → Trying client.reinit()')
        try {
          await globalThis.peernet.client.reinit()
          console.log('  ✅ client.reinit() succeeded')
        } catch (e) {
          console.warn('  ⚠️ client.reinit() failed:', (e as any)?.message || e)
        }
      }

      // Approach 2: Try peernet.start if available
      if (globalThis.peernet?.start) {
        console.log('  → Trying peernet.start()')
        try {
          await globalThis.peernet.start()
          console.log('  ✅ peernet.start() succeeded')
        } catch (e) {
          console.warn('  ⚠️ peernet.start() failed:', (e as any)?.message || e)
        }
      }

      // Approach 3: Explicitly dial star servers if available (only if client.reinit() didn't succeed)
      try {
        const networkName = chainNetwork()
        if (networkName && networkName !== PQ_NETWORK && typeof networkName === 'string') {
          // Try to import network config
          const { default: networks } = await import('@leofcoin/networks')
          const [mainKey, subKey] = networkName.split(':')
          const networkMap: Record<string, Record<string, { stars: string[] }>> = networks
          const networkConfig = networkMap[mainKey]?.[subKey]

          if (networkConfig?.stars && Array.isArray(networkConfig.stars)) {
            console.log('  → Attempting to dial star servers:', networkConfig.stars.join(', '))
            for (const star of networkConfig.stars) {
              try {
                if (globalThis.peernet?.client && 'dial' in globalThis.peernet.client) {
                  await (globalThis.peernet.client as any).dial(star)
                  console.log(`  ✅ Connected to star server: ${star}`)
                }
              } catch (e) {
                console.warn(`  ⚠️ Failed to dial ${star}:`, (e as any)?.message || e)
              }
            }
          }
        }
      } catch (e) {
        console.warn('  ⚠️ Could not load or dial star servers:', (e as any)?.message || e)
      }

      // Give it a moment to establish connections
      await new Promise((resolve) => setTimeout(resolve, 2000))

      this.#pruneInvalidConnections()

      const connectedAfter = this.connectedPeers.length
      console.log(`🔄 Restoration complete. Connected peers: ${connectedAfter}`)
    } catch (error: any) {
      console.error('❌ Network restoration failed:', error?.message || error)
    } finally {
      this.#reconnecting = false
    }
  }

  async waitForPeers(timeoutMs: number = 30000): Promise<boolean> {
    return new Promise((resolve) => {
      const startTime = Date.now()

      const checkPeers = () => {
        if (this.compatiblePeers.length > 0) {
          resolve(true)
          return
        }

        if (Date.now() - startTime >= timeoutMs) {
          resolve(false)
          return
        }

        setTimeout(checkPeers, 1000)
      }

      checkPeers()
    })
  }

  async #attemptReconnection() {
    try {
      await this.#restoreNetwork()

      // Check if reconnection was successful.
      // Treat peers that are still negotiating (in connections but not yet connected) as success —
      // they were discovered via the star and WebRTC ICE is in progress. Retrying now would call
      // reinit() again and tear down the in-flight handshake.
      const hasConnections = this.connectedPeers.length > 0 || this.disconnectedPeers.length > 0
      if (hasConnections) {
        console.log('✅ Reconnection successful, resetting backoff delay')
        this.#reconnectDelay = INITIAL_RECONNECT_DELAY
      } else {
        console.warn('⚠️ Reconnection attempt completed but no peers connected')
        this.#scheduleReconnect()
      }
    } catch (error: any) {
      console.error('❌ Reconnection failed:', error?.message || error)
      this.#scheduleReconnect()
    }
  }

  #scheduleReconnect() {
    if (!this.#isMonitoring || this.#reconnectTimer) return

    if (this.#reconnectDelay >= MAX_RECONNECT_DELAY) {
      console.warn('⚠️ No peers available; automatic retries paused until the next health check or network event')
      return
    }

    this.#reconnectDelay = Math.min(this.#reconnectDelay * 1.5, MAX_RECONNECT_DELAY)
    console.warn(`⚠️ Increasing reconnection delay to ${this.#reconnectDelay} ms`)
    this.#reconnectTimer = setTimeout(() => {
      this.#reconnectTimer = null
      void this.#attemptReconnection()
    }, this.#reconnectDelay)
  }
}
