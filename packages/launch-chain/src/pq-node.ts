import { PQ_CHAIN_ID, PQ_GENESIS_SHA256, PQ_STAR } from '../pq-defaults.js'
import Node from '@leofcoin/chain/node'
import Chain from '@leofcoin/chain/chain'
import { PQ_NETWORK } from '@leofcoin/lib/pq'
import { validatePqGenesis } from '@leofcoin/lib/pq-genesis'
import { createHash } from 'node:crypto'
import { homedir } from 'node:os'
import { fileURLToPath } from 'node:url'
import { relative } from 'node:path'
import { loadPqWallet, loadRoutingSeed, pqDataDirectory, provisionPqObserver, readBoundedFile } from './pq-profile.js'
import type { LocalNodeOptions } from './node.js'

const bundledFile = fileURLToPath(new URL('../pq-genesis.json', import.meta.url))

/** Custom chains remain offline unless explicitly opted in with their own Star. */
export function pqDiscovery(options: LocalNodeOptions) {
  const bundled = options.genesisFile === undefined
  const online = options.experimentalPqNetwork ?? (bundled && options.stars?.length !== 0)
  const stars = options.stars ?? (online && bundled ? [PQ_STAR] : [])
  if (online && (!Array.isArray(stars) || !stars.length))
    throw new Error('Experimental SPQ/1 requires an explicit --star')
  if (!online && stars.length) throw new Error('PQ is OFFLINE; discovery stars are disabled')
  return { online, stars: [...stars] }
}

/** The bundled observer may explicitly bind a local, wallet-free binary API. */
export async function launchPqNode(options: LocalNodeOptions) {
  const checkSignal = () => {
    if (options.signal?.aborted) throw options.signal.reason ?? new Error('PQ node startup aborted')
  }
  checkSignal()
  if (options.networkVersion !== undefined && options.networkVersion !== 'pq')
    throw new Error('PQ startup requires networkVersion pq; do not mix classical network labels')
  const { online, stars } = pqDiscovery(options)
  const bundled = options.genesisFile === undefined
  const ports = [options.httpPort, options.wsPort].filter(port => port !== false && port !== undefined)
  if (ports.length && (!online || !bundled || options.initializeObserver === false))
    throw new Error('PQ API endpoints require the bundled online observer')
  if (ports.some(port => typeof port !== 'number' || !Number.isInteger(port) || port < 1 || port > 65535))
    throw new Error('Invalid PQ API port')
  const data = await readBoundedFile(options.genesisFile ?? bundledFile, 2 * 1024 * 1024)
  if (bundled && createHash('sha256').update(data).digest('hex') !== PQ_GENESIS_SHA256)
    throw new Error('Bundled PQ genesis checksum mismatch')
  const genesis = await validatePqGenesis(JSON.parse(data))
  if (bundled && genesis.chainId !== PQ_CHAIN_ID) throw new Error('Bundled PQ chain ID mismatch')
  checkSignal()
  const root = relative(homedir(), pqDataDirectory(options.root))
  if (bundled && options.initializeObserver !== false)
    await provisionPqObserver({ root, password: options.password })
  const wallet = await loadPqWallet({ ...options, root })
  const identity = wallet.nodeIdentity(genesis.chainId)
  let pqSession: Awaited<ReturnType<typeof Node.createPqSession>> | undefined
  let chain: Chain | undefined
  let api: { stop(): void; endpoints: { http: string[]; ws: string[] } } | undefined
  const cleanup = () => {
    api?.stop()
    const peer = (globalThis as any).peernet
    if (peer?.identity === identity && pqSession) {
      chain?.stopPeerMonitor()
      void peer.client?.close().catch(() => {})
    }
    pqSession?.destroy()
    wallet.destroy()
  }
  options.signal?.addEventListener('abort', cleanup, { once: true })
  try {
    checkSignal()
    if (online) {
      const seed = await loadRoutingSeed(root, wallet)
      try { pqSession = await Node.createPqSession(seed, { allowExperimental: true }) }
      finally { seed.fill(0) }
      checkSignal()
    }
    const config = { network: PQ_NETWORK, root, genesis, identity, stars, autoStart: false }
    await new Node({ ...config, pqSession }).ready
    checkSignal()
    chain = new Chain(config)
    await chain.ready
    checkSignal()
    if (ports.length) {
      const { pqApi } = await import('@leofcoin/endpoints/pq')
      checkSignal()
      api = await pqApi(chain, PQ_CHAIN_ID, options)
      checkSignal()
    }
    return { chain, endpoints: api?.endpoints ?? { http: [] as string[], ws: [] as string[] }, identity }
  } catch (error) {
    options.signal?.removeEventListener('abort', cleanup)
    cleanup()
    throw error
  }
}
