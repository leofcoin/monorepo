// Forked only by the Chrome wallet test. Never open an operator profile or
// discover through the bundled public Star.
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { startNode } from '@leofcoin/launch-chain/node'
import { PQ_CHAIN_ID } from '@leofcoin/launch-chain/pq-defaults'

const [port, browserId] = process.argv.slice(2)
assert.ok(process.send && /^[1-9]\d{0,4}$/.test(port) && Number(port) <= 65535)
assert.match(browserId, /^pq-peer1:[0-9a-f]{128}$/)
const root = await mkdtemp(join(tmpdir(), 'lfc-pq-native-observer-'))
let node
try {
  node = await startNode({ root, stars: ['ws://127.0.0.1:' + port], httpPort: false, wsPort: false })
  const peer = globalThis.peernet
  assert.equal(peer.pqSessionEnabled, true)
  assert.equal(peer.security.mode, 'required-pq')
  assert.equal(peer.security.provider.peerId, peer.id)
  assert.notEqual(peer.id, browserId)
  assert.equal((await node.chain.getChainIdentity()).chainId, PQ_CHAIN_ID)
  const ready = () => peer.connections[browserId]?.connected &&
    peer.connections[browserId].version === node.chain.version && node.chain.state.sync === 'synced'
  for (let count = 0; count < 450 && !ready(); count++) await delay(100)
  assert.ok(ready(), 'Native PQ observer failed to negotiate and sync with Chrome')
  const tip = await node.chain.lastBlock
  process.send({ id: peer.id, hash: tip.hash, height: Number(tip.index) })
  await new Promise(resolve => process.once('disconnect', resolve))
} finally {
  node?.stop()
  await rm(root, { recursive: true, force: true, maxRetries: 3 })
}
process.exit(0)
