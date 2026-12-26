// Real isolated PQ chain worker. Only link/message faults are injected; no
// synthetic checkpoints, consensus overrides, permissive verification or funds.
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { relative, resolve, isAbsolute, dirname } from 'node:path'
import { homedir, tmpdir } from 'node:os'
import { inspect } from 'node:util'
import { encodeWire, decodeWire } from '@leofcoin/binary'
import { BlockMessage, ProposalMessage, PrevoteMessage, PrecommitMessage, TransactionMessage } from '@leofcoin/messages'
import { signTransaction } from '@leofcoin/lib'
import { PQ_NETWORK, pqPublicKey, PQ_SIGNATURE_BYTES } from '@leofcoin/lib/pq'
import { validatePqGenesis } from '@leofcoin/lib/pq-genesis'
import { fromBase58 } from '@vandeurenglenn/typed-array-utils'
import * as wrtc from '@vandeurenglenn/wrtc'
import Node from '@leofcoin/chain/node'
import Chain from '@leofcoin/chain/chain'
import { fixtureIdentity } from './pq-fixture-identity.js'

const dataRoot = resolve(process.env.LEOFCOIN_BENCH_DATA || '')
const fromTemp = relative(tmpdir(), dataRoot)
if (!process.env.LEOFCOIN_BENCH_DATA || !fromTemp || fromTemp.startsWith('..') || isAbsolute(fromTemp))
  throw new Error('PQ test requires an explicit private temporary root')
const star = new URL(process.env.LEOFCOIN_BENCH_STAR)
assert.equal(star.protocol, 'ws:'); assert.equal(star.hostname, '127.0.0.1')
const genesisPath = resolve(process.env.LEOFCOIN_PQ_TEST_GENESIS || '')
assert.equal(dirname(genesisPath), dirname(dataRoot))
const genesis = await validatePqGenesis(JSON.parse(await readFile(genesisPath, 'utf8')))
const identity = fixtureIdentity(process.env.LEOFCOIN_PQ_TEST_NAME)
const publicAccount = name => { const provider = fixtureIdentity(name); try { return provider.selectedAccount } finally { provider.destroy() } }
const recipient = publicAccount('recipient'), sender = publicAccount('validator-0')
const config = { network: PQ_NETWORK, genesis, identity, root: relative(homedir(), dataRoot),
  stars: [star.href], autoStart: false,
  transport: { kind: 'webrtc', kinds: ['webrtc'], fallback: { enabled: false, order: ['webrtc'] }, webrtc: { backend: 'vandeurenglenn' } } }
// Swarm defaults include public STUN/TURN. Use native WebRTC host ICE only in
// disposable fixtures. Real transport framing, DTLS and peer protocol remain.
globalThis.RTCPeerConnection = class extends wrtc.RTCPeerConnection {
  constructor(options) { super({ ...options, iceServers: [] }) }
}
globalThis.RTCSessionDescription = wrtc.RTCSessionDescription
globalThis.RTCIceCandidate = wrtc.RTCIceCandidate
const send = value => process.send?.(encodeWire('chain-benchmark', value))
let chain, crashTopic
const blockedTopics = new Set()
await new Node(config).ready
assert.equal(globalThis.peernet.identity, identity)
assert.equal(globalThis.peernet.namespace.chainId, genesis.chainId)
for (const name of ['chain', 'state', 'accounts', 'wallet', 'account', 'contract', 'block', 'transaction', 'transactionPool']) {
  const store = globalThis[`${name}Store`]
  if (store && resolve(store.db?.root || '') !== dataRoot) throw new Error(`Store escaped fixture root: ${name}`)
}
const peer = globalThis.peernet
const publish = peer.publish.bind(peer), subscribe = peer.subscribe.bind(peer)
const consensusTopics = ['consensus:propose', 'consensus:prevote', 'consensus:precommit']
peer.publish = (topic, ...args) => {
  if (blockedTopics.has(topic)) return
  if (consensusTopics.includes(topic)) {
    const Message = topic === 'consensus:propose' ? ProposalMessage : topic === 'consensus:prevote' ? PrevoteMessage : PrecommitMessage
    const message = new Message(args[0]).decoded
    pqPublicKey(message.from)
    assert.equal(fromBase58(message.signature).length, PQ_SIGNATURE_BYTES)
    if (topic === 'consensus:propose') send({ type: 'proposal', index: Number(message.index), round: Number(message.round) })
  }
  if (crashTopic === topic) {
    crashTopic = undefined
    process.send(encodeWire('chain-benchmark', { type: 'injected-crash', topic }), () => process.exit(86))
    return
  }
  return publish(topic, ...args)
}
peer.subscribe = (topic, callback, ...rest) => subscribe(topic, (...args) => {
  if (blockedTopics.has(topic)) return
  return callback(...args)
}, ...rest)
async function status() {
  const tip = chain && await chain.lastBlock
  return { account: identity.selectedAccount, pid: process.pid, peerId: peer.peerId,
    chainId: genesis.chainId, tip: tip && { index: Number(tip.index), hash: tip.hash },
    peers: Object.values(peer.connections || {}).filter(peer => peer.connected).length,
    membership: chain && (await chain.staticCall(genesis.addresses.validators, 'validators')).slice().sort(),
    pending: await globalThis.transactionPoolStore.keys() }
}
async function history() {
  let hash = (await chain.lastBlock).hash
  const blocks = []
  const seen = new Set()
  while (hash !== '0x0') {
    assert(!seen.has(hash), 'Persisted ancestry cycle')
    seen.add(hash)
    const block = new BlockMessage(await globalThis.blockStore.get(hash))
    assert.equal(await block.hash(), hash)
    pqPublicKey(block.decoded.producer)
    assert.equal(fromBase58(block.decoded.producerProof).length, PQ_SIGNATURE_BYTES)
    for (const transactionHash of block.decoded.transactions) {
      const tx = new TransactionMessage(await globalThis.transactionStore.get(transactionHash))
      assert.equal(await tx.hash(), transactionHash)
      pqPublicKey(tx.decoded.from)
      assert.equal(fromBase58(tx.decoded.signature).length, PQ_SIGNATURE_BYTES)
      await chain.validateTransactionSignature(tx)
    }
    blocks.push({ hash, index: Number(block.decoded.index), previousHash: block.decoded.previousHash,
      transactions: block.decoded.transactions })
    hash = block.decoded.previousHash
  }
  const ancestry = blocks.reverse()
  ancestry.forEach((block, index) => assert.equal(block.index, index))
  return ancestry
}
async function audit() {
  const state = await chain.staticCall(genesis.addresses.nativeToken, 'state', [])
  const nonce = await globalThis.accountsStore.has(sender)
    ? BigInt(new TextDecoder().decode(await globalThis.accountsStore.get(sender))) : 0n
  const sum = Object.values(state.balances).reduce((total, value) => total + BigInt(value), 0n)
  return { ...await status(), recipientBalance: BigInt(state.balances[recipient] || 0), nonce,
    totalTransactions: BigInt(await chain.totalTransactions), nativeTransfers: BigInt(await chain.nativeTransfers),
    supply: BigInt(state.totalSupply), balanceSum: sum }
}
let tail = Promise.resolve()
process.on('message', bytes => {
  tail = tail.then(async () => {
    const request = decodeWire('chain-benchmark', bytes)
    try {
      let value
      if (request.action === 'start') {
        chain = new Chain(config)
        assert.equal(await chain.ready, true)
        value = await status()
      } else if (request.action === 'status') value = await status()
      else if (request.action === 'participate') value = await chain.participate(identity.selectedAccount)
      else if (request.action === 'prepare') {
        assert.equal(identity.selectedAccount, sender, 'Only the synthetic creator sends fixture transfers')
        value = await signTransaction({ from: sender, to: genesis.addresses.nativeToken, method: 'transfer',
          params: [recipient, 100n], timestamp: Date.now(), nonce: Number(await chain.getNonce(sender)) + 1 }, identity)
      } else if (request.action === 'submit') {
        const transaction = await chain.sendTransaction(request.input)
        transaction.wait?.catch(() => {})
        value = transaction.hash
      } else if (request.action === 'partition') {
        blockedTopics.clear()
        for (const topic of request.input === 'precommit-only' ? ['consensus:precommit'] : request.input
          ? [...consensusTopics, 'add-block'] : []) blockedTopics.add(topic)
        value = true
      } else if (request.action === 'crash-on-precommit') { crashTopic = 'consensus:precommit'; value = true }
      else if (request.action === 'history') value = await history()
      else if (request.action === 'audit') value = await audit()
      else if (request.action === 'shutdown') {
        chain?.machine?.close()
        identity.destroy()
        send({ id: request.id, value: true }); setImmediate(() => process.exit(0)); return
      } else throw new Error(`Unknown PQ fixture request: ${request.action}`)
      send({ id: request.id, value })
    } catch (error) { send({ id: request.id, error: inspect(error, { depth: 4 }) }) }
  }).catch(error => { send({ type: 'fatal', error: error.stack }); process.exit(1) })
})
for (const event of ['uncaughtException', 'unhandledRejection']) process.on(event, error => {
  send({ type: 'fatal', error: inspect(error, { depth: 4 }) }); process.exit(1)
})
send({ type: 'node-ready', ...await status() })
