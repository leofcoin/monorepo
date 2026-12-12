import Node from '@leofcoin/chain/node'
import Chain from '@leofcoin/chain/chain'
import { PQ_NETWORK } from '@leofcoin/lib/pq'
import { validatePqGenesis } from '@leofcoin/lib/pq-genesis'
import { homedir } from 'node:os'
import { relative } from 'node:path'
import { loadPqWallet, loadRoutingSeed, pqDataDirectory, readBoundedFile } from './pq-profile.js'
import type { LocalNodeOptions } from './node.js'

/** Offline by default. Online mode never enables unauthenticated API listeners. */
export async function launchPqNode(options: LocalNodeOptions) {
  const checkSignal = () => {
    if (options.signal?.aborted) throw options.signal.reason ?? new Error('PQ node startup aborted')
  }
  checkSignal()
  if (options.networkVersion !== undefined && options.networkVersion !== 'pq')
    throw new Error('PQ startup requires networkVersion pq; do not mix classical network labels')
  if (!options.genesisFile) throw new Error('PQ startup requires --genesis with the shared public genesis bundle')
  const online = options.experimentalPqNetwork === true
  if (online && (!Array.isArray(options.stars) || !options.stars.length))
    throw new Error('Experimental SPQ/1 requires an explicit --star')
  const stars = online ? [...options.stars!] : []
  if ((!online && options.stars?.length) || (options.httpPort !== undefined && options.httpPort !== false) ||
    (options.wsPort !== undefined && options.wsPort !== false))
    throw new Error('PQ launcher forbids API endpoints and OFFLINE discovery stars')
  const genesis = await validatePqGenesis(JSON.parse(await readBoundedFile(options.genesisFile, 2 * 1024 * 1024)))
  const root = relative(homedir(), pqDataDirectory(options.root))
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
