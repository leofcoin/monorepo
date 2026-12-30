import test from 'node:test'
import assert from 'node:assert/strict'
import { publicChainId } from '@leofcoin/lib/pq-h3-public-profile'
import { observerMinutes, parseH3Status, assertObserverAgreement } from './h3-public-network.mjs'

const status = (height = '42', peers = '4', chain = publicChainId) => `noise\nnetwork: leofcoin:pq-research-h3\nchain ID: ${chain}\nverified height: ${height}\npeers: ${peers}\n`

test('public H3 status is pinned, bounded and requires an external authenticated peer', () => {
  assert.deepEqual(parseH3Status(status()), { height: 42, peers: 4 })
  for (const output of [status('0'), status('100000'), status('Infinity'), status('42', '1'), status('42', '2', 'wrong-chain'), status() + 'peers: 2\n', status().replace('leofcoin:pq-research-h3', 'leofcoin:peach')]) assert.throws(() => parseH3Status(output))
  assert.equal(observerMinutes('0.5'), 0.5)
  for (const input of ['0', '61', 'NaN']) assert.throws(() => observerMinutes(input))
})

test('independent public H3 observers compare the canonical block at their common certified height, not equal racing tips', async () => {
  const statuses = [{ height: 42, peers: 4 }, { height: 43, peers: 3 }]
  const requests = []
  const read = async (index, height) => { requests.push([index, height]); return 'agreed-block' }
  const result = await assertObserverAgreement(statuses, undefined, read)
  assert.deepEqual(requests, [[0, 42], [1, 42]])
  assert.equal(result.height, 42)
  await assert.rejects(assertObserverAgreement(statuses, undefined, async index => `fork-${index}`), /disagreement/)
  await assert.rejects(assertObserverAgreement([{ height: 41, peers: 4 }, statuses[1]], result, read), /regressed/)
  await assert.rejects(assertObserverAgreement(statuses.slice(0, 1), undefined, read), /Two independent/)
})
