import assert from 'node:assert/strict'
import { setTimeout as delay } from 'node:timers/promises'
import { startNode } from '@leofcoin/launch-chain/node'
import { startValidator } from '@leofcoin/launch-chain/validator'

const [role, root, genesisFile, star, recipient, expectedHash] = process.argv.slice(2)
const deadline = setTimeout(() => {
  console.error(role, 'SPQ timeout', Object.keys(globalThis.peernet?.connections ?? {}))
  process.exit(1)
}, 45_000)
try {
  const start = role === 'validator' ? startValidator : startNode
  const node = await start({ network: 'leofcoin:pq', root, genesisFile, stars: [star],
    experimentalPqNetwork: true, heartbeat: false })
  const peer = globalThis.peernet
  assert.equal(peer.pqSessionEnabled, true)
  assert.equal(peer.security.mode, 'required-pq')
  assert.equal(peer.security.provider.peerId, peer.id)
  assert.equal(peer.client.peerId, peer.id)
  assert.throws(() => { peer.security = undefined }, TypeError)
  assert.deepEqual(node.endpoints, { http: [], ws: [] })
  if (role === 'validator') {
    await node.transfer(recipient, 100n)
  } else {
    while (!Object.keys(peer.connections).length || Number((await node.chain.lastBlock).index) < 0)
      await delay(100)
    assert.equal(await node.chain.balanceOf(node.account), 100n)
  }
  const tip = await node.chain.lastBlock
  assert.equal(Number(tip.index), 0)
  assert.ok(tip.hash && tip.hash !== '0x0')
  if (role === 'observer') assert.equal(tip.hash, expectedHash)
  clearTimeout(deadline)
  process.send({ id: peer.id, peers: Object.keys(peer.connections), hash: tip.hash,
    chainId: peer.namespace.chainId, account: node.account })
} catch (error) {
  console.error(error)
  process.exit(1)
}
