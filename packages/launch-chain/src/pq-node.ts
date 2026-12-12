import Node from '@leofcoin/chain/node'
import Chain from '@leofcoin/chain/chain'
import { PQ_NETWORK } from '@leofcoin/lib/pq'
import { validatePqGenesis } from '@leofcoin/lib/pq-genesis'
import { homedir } from 'node:os'
import { relative } from 'node:path'
import { loadPqWallet, pqDataDirectory, readBoundedFile } from './pq-profile.js'
import type { LocalNodeOptions } from './node.js'

/** Fail-closed offline operator path. No network or unauthenticated API listeners. */
export async function launchPqNode(options: LocalNodeOptions) {
  const checkSignal = () => {
    if (options.signal?.aborted) throw options.signal.reason ?? new Error('PQ node startup aborted')
  }
  checkSignal()
  if (options.networkVersion !== undefined && options.networkVersion !== 'pq')
    throw new Error('PQ startup requires networkVersion pq; do not mix classical network labels')
  if (!options.genesisFile) throw new Error('PQ startup requires --genesis with the shared public genesis bundle')
  if (options.stars?.length || (options.httpPort !== undefined && options.httpPort !== false) ||
    (options.wsPort !== undefined && options.wsPort !== false))
    throw new Error('PQ launcher is OFFLINE: stars and HTTP/WebSocket endpoints are disabled')
  const genesis = await validatePqGenesis(JSON.parse(await readBoundedFile(options.genesisFile, 2 * 1024 * 1024)))
  const root = relative(homedir(), pqDataDirectory(options.root))
  const identity = await loadPqWallet({ ...options, root })
  options.signal?.addEventListener('abort', () => identity.destroy(), { once: true })
  try {
    checkSignal()
    const config = { network: PQ_NETWORK, root, genesis, identity, stars: [], autoStart: false }
    await new Node(config).ready
    checkSignal()
    const chain = new Chain(config)
    await chain.ready
    checkSignal()
    return { chain, endpoints: { http: [] as string[], ws: [] as string[] }, identity }
  } catch (error) { identity.destroy(); throw error }
}
