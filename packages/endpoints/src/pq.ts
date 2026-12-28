import { createServer } from 'node:http'
import { once } from 'node:events'
import { createHash } from 'node:crypto'
import { encodeWire } from '@leofcoin/binary'
import {createRpcHttpServer} from './http-rpc-adapter.js'
import { verifyChainIdentity } from '@leofcoin/lib/chain-identity'
import { PQ_NETWORK, pqAddress, pqPublicKey, decodePqPaymentAddress } from '@leofcoin/lib/pq'
import { validateTransactionResourceLimits } from '@leofcoin/lib'
import { formatUnits } from '@leofcoin/utils'
import { binaryHttp } from './binary-http.js'
import socketServer from './binary-socket.js'
import { explorerMiddleware } from './explorer.js'

const host = '127.0.0.1'
const fail = (status: number, message: string): never => { throw Object.assign(new Error(message), { status }) }
function account(value) {
  try {
    return pqAddress(typeof value === 'string' && value.startsWith('LFC-PQ1:')
      ? decodePqPaymentAddress(value) : pqPublicKey(value))
  } catch { return fail(400, 'Invalid PQ account') }
}

// Both transports share one closed dispatch table. Never pass an RPC name to the wallet or VM.
export async function pqApi(chain, chainId: string, options: { httpPort?: number | false; wsPort?: number | false }) {
  const identity = await verifyChainIdentity(await chain.getChainIdentity())
  if (identity.network !== PQ_NETWORK || identity.chainId !== chainId || chain.genesis?.chainId !== chainId)
    throw new Error('Wrong PQ chain for API')
  const explorer = explorerMiddleware(chain)
  const syncedPeer = () => {
    const peer = globalThis.peernet as any
    if (!peer?.id || !peer.pqSessionEnabled || peer.ledgerNetwork !== PQ_NETWORK ||
        !chain.machine || chain.machine.closed || chain.state?.chain !== 'loaded' || chain.state?.sync !== 'synced')
      return
    if (Object.entries(peer.connections ?? {}).some(([id, entry]: [string, any]) => id !== peer.id && entry?.connected))
      return peer
  }
  let fingerprint: { snapshot: object; digest: string } | undefined
  const routes = {
    checkpointStatus: () => {
      const peer = syncedPeer()
      const snapshot = chain.machine?.states
      if (!peer || !snapshot || snapshot.chainId !== chainId || !Number.isSafeInteger(Number(snapshot.lastBlock?.index)) ||
        Number(snapshot.lastBlock.index) < 0 || !snapshot.lastBlock.hash)
        fail(503, 'No synced PQ checkpoint')
      // Only committed snapshots are replaced by Machine.updateState. No VM
      // calls, secret material, peer lists or local storage paths in the reply.
      if (fingerprint?.snapshot !== snapshot) {
        const { states, accounts, info } = snapshot
        const bytes = encodeWire('lfc:checkpoint-comparison:v1', { chainId, states, accounts, info })
        fingerprint = { snapshot, digest: createHash('sha256').update(bytes).digest('hex') }
      }
      const implementations = Object.fromEntries(Object.entries(identity.genesisContracts)
        .map(([name, address]) => [name, chain.contractVersion(address).implementation]))
      return { chainId, routingId: peer.id, height: Number(snapshot.lastBlock.index), hash: snapshot.lastBlock.hash,
        digest: fingerprint!.digest, implementations }
    },
    network: () => ({ version: 'pq', network: PQ_NETWORK, chainId }),
    chainIdentity: () => identity,
    lastBlock: () => chain.lastBlock,
    lastBlockHeight: () => chain.lastBlockHeight,
    nativeToken: () => identity.genesisContracts.nativeToken,
    balanceOf: async p => {
      const balance = BigInt(await chain.balanceOf(account(p.address)) ?? 0)
      return p.format ? formatUnits(balance) : balance.toString()
    },
    getNonce: p => chain.getNonce(account(p.address)),
    getBlock: async p => {
      if (!Number.isSafeInteger(p.index) || p.index < 0 || p.index > Number((await chain.lastBlock).index))
        fail(400, 'Invalid block index')
      const [block] = await chain.getBlocks(p.index, p.index + 1)
      if (!block || block.loaded === false || Number(block.index) !== p.index) fail(404, 'Block unavailable')
      return block
    },
    blocks: async p => {
      if (!Number.isSafeInteger(p.amount) || p.amount < 1 || p.amount > 25) fail(400, 'Invalid block count')
      const end = Number((await chain.lastBlock).index) + 1
      return chain.getBlocks(Math.max(0, end - p.amount), end)
    },
    validators: () => chain.staticCall(identity.genesisContracts.validators, 'validators', []),
    totalTransactions: () => chain.totalTransactions,
    totalBlocks: () => chain.totalBlocks,
    totalContracts: () => chain.totalContracts,
    transactionsInPool: () => globalThis.transactionPoolStore.length(),
    transactionPoolSize: () => globalThis.transactionPoolStore.size(),
    submitTransaction: async p => {
      if (!syncedPeer()) fail(503, 'PQ node not ready for submission')
      const tx = p.transaction
      if (!tx || typeof tx.signature !== 'string' || !tx.signature || account(tx.from) !== tx.from ||
          !Number.isSafeInteger(tx.nonce) || tx.nonce < 1) fail(400, 'Signed PQ transaction required')
      try {
        await validateTransactionResourceLimits(tx)
        // The chain verifies the ML-DSA signature in the local chain domain and checks the nonce.
        const pending = await chain.sendTransaction(tx)
        Promise.resolve(pending.wait).catch(() => {})
        return { status: 'admitted', chainId, hash: pending.hash, fee: pending.fee }
      } catch { return fail(422, 'Transaction admission failed') }
    }
  }
  let active = 0
  let closed = false
  const dispatch = async (method: string, params = {}) => {
    const p: any = params
    if (closed || active >= 16) fail(503, 'PQ API unavailable')
    if (!p || typeof p !== 'object' || Array.isArray(p) || p instanceof Uint8Array) fail(400, 'RPC map required')
    if (p.chainId !== chainId && (p.chainId !== undefined || !['network','chainIdentity','explorer/status'].includes(method)))
      fail(409, 'PQ chain ID mismatch')
    active++
    try {
      if (method.startsWith('explorer/')) {
        const ctx: any = { path: '/' + method, method: 'POST', state: { rpcParams: p }, set() {} }
        await explorer(ctx, () => {})
        if (ctx.status >= 400) fail(ctx.status, ctx.body.error)
        return ctx.body
      }
      if (!Object.hasOwn(routes, method)) fail(404, 'Unsupported PQ method')
      return await routes[method](p)
    } finally { active-- }
  }
  const endpoints = { http: [] as string[], ws: [] as string[] }
  const listeners: Array<ReturnType<typeof createServer>> = []
  let sockets
  const stop = () => {
    if (closed) return
    closed = true
    for (const socket of sockets?.clients ?? []) socket.terminate()
    sockets?.close()
    for (const server of listeners) {
      server.close()
      server.closeAllConnections()
    }
  }
  const listen = async (server: ReturnType<typeof createServer>, port: number, kind: 'http' | 'ws') => {
    server.maxConnections = 64
    server.requestTimeout = 15000
    server.headersTimeout = 10000
    listeners.push(server)
    server.listen(port, host)
    await once(server, 'listening')
    const address = server.address()
    if (!address || typeof address === 'string') throw new Error('Missing local endpoint address')
    endpoints[kind].push(kind + '://' + host + ':' + address.port)
  }
  try {
    if (typeof options.httpPort === 'number') {
      const api=createRpcHttpServer([binaryHttp,async ctx => {
        if (ctx.req.headers.origin !== undefined || ctx.path === '/') fail(403, 'Local RPC only')
        ctx.set('Cache-Control', 'no-store')
        ctx.body = await dispatch(ctx.path.slice(1), ctx.state.rpcParams)
      }],{cors:false,loopbackOnly:true})
      await listen(api, options.httpPort, 'http')
    }
    if (typeof options.wsPort === 'number') {
      const server = createServer((_req, res) => { res.writeHead(404); res.end() })
      const methods = [...Object.keys(routes), ...['status','overview','blocks','pool','block','transaction'].map(key => 'explorer/' + key)]
      sockets = socketServer({ server, protocol: 'pq', localOnly: true }, Object.fromEntries(methods.map(method => [
        method, async (...args) => {
          const { send } = args.pop()
          try { send(await dispatch(method, args[0])) }
          catch (error) { send({ error: error.status ? error.message : 'PQ RPC failed' }, error.status || 500) }
        }
      ])))
      // ws forwards the underlying HTTP server's bind errors. The listen()
      // promise rejects too; stop both listeners without an unhandled event.
      sockets.on('error', stop)
      await listen(server, options.wsPort, 'ws')
    }
    return { endpoints, stop }
  } catch (error) { stop(); throw error }
}
