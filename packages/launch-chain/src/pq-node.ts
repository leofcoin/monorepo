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
const bundledHash = '18ccf32992f3607217cb70645ddf778e8898f9dacba9b64d42f3e92696a5d7e4'
const bundledChainId = 'lfc:ef7c711e22a6c4ff69ab4b9aa3ef538e5ab80b3466abd23e98b890620bb89dff'

/** Custom chains remain offline unless explicitly opted in with their own Star. */
export function pqDiscovery(options: LocalNodeOptions) {
  const bundled = options.genesisFile === undefined
  const online = options.experimentalPqNetwork ?? (bundled && options.stars?.length !== 0)
  const stars = options.stars ?? (online && bundled ? ['wss://star.leofcoin.org'] : [])
  if (online && (!Array.isArray(stars) || !stars.length))
    throw new Error('Experimental SPQ/1 requires an explicit --star')
  if (!online && stars.length) throw new Error('PQ is OFFLINE; discovery stars are disabled')
  return { online, stars: [...stars] }
}

/** Online mode never enables unauthenticated API listeners. */
export async function launchPqNode(options: LocalNodeOptions) {
  const checkSignal = () => {
    if (options.signal?.aborted) throw options.signal.reason ?? new Error('PQ node startup aborted')
  }
  checkSignal()
  if (options.networkVersion !== undefined && options.networkVersion !== 'pq')
    throw new Error('PQ startup requires networkVersion pq; do not mix classical network labels')
  const { online, stars } = pqDiscovery(options)
  if ((options.httpPort !== undefined && options.httpPort !== false) ||
    (options.wsPort !== undefined && options.wsPort !== false))
    throw new Error('PQ launcher forbids API endpoints')
  const bundled = options.genesisFile === undefined
  const data = await readBoundedFile(options.genesisFile ?? bundledFile, 2 * 1024 * 1024)
  if (bundled && createHash('sha256').update(data).digest('hex') !== bundledHash)
    throw new Error('Bundled PQ genesis checksum mismatch')
  const genesis = await validatePqGenesis(JSON.parse(data))
  if (bundled && genesis.chainId !== bundledChainId) throw new Error('Bundled PQ chain ID mismatch')
  checkSignal()
  const root = relative(homedir(), pqDataDirectory(options.root))
  if (bundled && options.initializeObserver !== false)
    await provisionPqObserver({ root, password: options.password })
  const identity = await loadPqWallet({ ...options, root })
  let pqSession: Awaited<ReturnType<typeof Node.createPqSession>> | undefined
  let chain: Chain | undefined
  const cleanup = () => {
    const peer = (globalThis as any).peernet
    if (peer?.identity === identity && pqSession) {
      chain?.stopPeerMonitor()
      void peer.client?.close().catch(() => {})
    }
    pqSession?.destroy()
    identity.destroy()
  }
  options.signal?.addEventListener('abort', cleanup, { once: true })
  try {
    checkSignal()
    if (online) {
      identity.bindChainId(genesis.chainId)
      const seed = await loadRoutingSeed(root, identity)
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
    return { chain, endpoints: { http: [] as string[], ws: [] as string[] }, identity }
  } catch (error) {
    options.signal?.removeEventListener('abort', cleanup)
    cleanup()
    throw error
  }
}
