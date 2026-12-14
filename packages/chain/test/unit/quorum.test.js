import assert from 'node:assert/strict'
import test from 'node:test'

import { proposerFor, quorumThreshold } from '../../src/consensus/quorum.ts'

test('production and verification rotate the same proposer without rounded sums', () => {
  const members = ['a', 'b', 'c']
  assert.equal(proposerFor(members, 0, 0), 'a')
  assert.equal(proposerFor(members, 1, 1), 'c')
  const height = Number.MAX_SAFE_INTEGER
  assert.equal(proposerFor(members, height, 2), 'a')
  assert.equal(proposerFor(members, BigInt(height), 2n), 'a')
  for (const invalid of [[], ['b', 'a'], ['a', 'a'], ['']]) assert.throws(() => proposerFor(invalid, 0, 0))
  for (const invalid of [-1, 1.5, 2n ** 53n, NaN]) assert.throws(() => proposerFor(members, 0, invalid))
})

test('quorum requires strictly more than two thirds of validators', () => {
  assert.equal(quorumThreshold(1), 1)
  assert.equal(quorumThreshold(2), 2)
  assert.equal(quorumThreshold(3), 3)
  assert.equal(quorumThreshold(4), 3)
  assert.equal(quorumThreshold(6), 5)
  assert.equal(quorumThreshold(7), 5)
})

test('quorum rejects invalid validator counts', () => {
  assert.throws(() => quorumThreshold(0), /positive safe integer/)
  assert.throws(() => quorumThreshold(-1), /positive safe integer/)
  assert.throws(() => quorumThreshold(1.5), /positive safe integer/)
})
