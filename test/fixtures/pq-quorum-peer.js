import assert from 'node:assert/strict'
import { startNode } from '@leofcoin/launch-chain/node'
import { decodeWire } from '@leofcoin/binary'

const [root, genesisFile, star, recipient] = process.argv.slice(2)
const node = await startNode({ network: 'leofcoin:pq', root, genesisFile, stars: [star],
  experimentalPqNetwork: true, httpPort: false, wsPort: false })
const { chain, account } = node
const peer = globalThis.peernet
assert.equal(peer.security.mode, 'required-pq')
assert.equal(peer.id, peer.security.provider.peerId)
const contract = peer.pqGenesis.addresses.validators
let failure, proposals = 0, votes = 0
const publish = peer.publish.bind(peer)
peer.publish = (topic, ...args) => {
  if (topic === 'consensus:propose') proposals++
  if (topic === 'consensus:prevote' || topic === 'consensus:precommit') votes++
  return publish(topic, ...args)
}
async function status() {
  if (failure) throw failure
  const tip = await chain.lastBlock
  let signatures = 0
  if (tip.hash !== '0x0') {
    const bytes = await globalThis.chainStore.get('commit-' + tip.hash)
    signatures = decodeWire('lfc:quorum:v1', bytes)[1].length
  }
  return { id: peer.id, hash: tip.hash, height: Number(tip.index), signatures, votes, proposals,
    peers: Object.keys(peer.connections).length, state: chain.state.sync,
    validators: (await chain.staticCall(contract, 'validators')).length,
    eligible: tip.validators?.length ?? 0 }
}
process.on('message', async action => {
  try {
    if (action === 'activate') assert.equal(await chain.participate(account), true)
    if (action === 'register') assert.equal(await chain.participate(account), false)
    if (action === 'transfer') void node.transfer(recipient, 10n).catch(error => { failure = error })
    process.send(await status())
  } catch (error) {
    console.error('PQ quorum fixture failed:', error.message)
    process.exit(1)
  }
})
process.send({ ready: true })
