import assert from 'node:assert/strict'
import test from 'node:test'
import { makeResearchDealer, verifyResearchRow, researchOpening, recoverResearchSlot, researchTranscriptDigest } from '../research/pq-mulberry.ts'

const ctx = { sessionId: '5a'.repeat(32), epoch: '1', dealer: 2, members: 4, batchSize: 3 }
const mutate = value => value[0] === '0' ? `1${value.slice(1)}` : `0${value.slice(1)}`

test('experimental Mulberry kernel verifies independent private rows and reconstructs the same slot from distinct valid threshold subsets', () => {
  const { transcript, privateRows, syntheticSecrets } = makeResearchDealer(ctx)
  for (const row of privateRows) assert.equal(verifyResearchRow(transcript, row, ctx), true)
  for (let slot = 1; slot <= ctx.batchSize; slot++) {
    const shares = privateRows.map(row => researchOpening(row, slot))
    for (const [a,b] of [[0,1],[0,2],[1,3],[2,3]]) assert.equal(recoverResearchSlot(transcript, [shares[a], shares[b]], ctx, slot), syntheticSecrets[slot-1])
    assert.equal(recoverResearchSlot(transcript, [shares[0]], ctx, slot), undefined)
    assert.equal(recoverResearchSlot(transcript, [shares[0],shares[0]], ctx, slot), undefined)
  }
})

test('rejects altered root, leaf, masking polynomial, malformed field, oversized dimensions and foreign context', () => {
  const { transcript, privateRows } = makeResearchDealer(ctx)
  const row = privateRows[0]
  for (const edited of [
    t => { t.root = mutate(t.root) },
    t => { t.leaves[0][0] = mutate(t.leaves[0][0]) },
    t => { t.responses[0][0][0] = mutate(t.responses[0][0][0]) },
    t => { t.responses[0][0].push(t.responses[0][0][0]) },
    t => { t.responses[0][0][0] = 'ff'.repeat(66) },
    t => { t.leaves.push(t.leaves[0]) }
  ]) {
    const altered = structuredClone(transcript); edited(altered)
    assert.equal(verifyResearchRow(altered, row, ctx), false)
  }
  assert.equal(verifyResearchRow(transcript, row, { ...ctx, epoch: '2' }), false)
  assert.equal(verifyResearchRow(transcript, row, { ...ctx, dealer: 3 }), false)
  assert.throws(() => makeResearchDealer({ ...ctx, batchSize: 65 }), /invalid research context/)
})

test('public approval digest commits to both the share tree and all masked response coefficients', () => {
  const { transcript } = makeResearchDealer(ctx)
  const digest = researchTranscriptDigest(transcript, ctx)
  assert.match(digest, /^[0-9a-f]{128}$/)
  assert.equal(researchTranscriptDigest(structuredClone(transcript), ctx), digest)
  const edited = structuredClone(transcript)
  edited.responses[0][0][0] = '00'.repeat(66)
  assert.notEqual(researchTranscriptDigest(edited, ctx), digest)
  edited.root = mutate(edited.root)
  assert.throws(() => researchTranscriptDigest(edited, ctx), /commitment mismatch/)
})

test('private row tampering and malformed openings fail closed; an invalid opening never counts toward threshold', () => {
  const { transcript, privateRows, syntheticSecrets } = makeResearchDealer(ctx)
  for (const edit of [r => { r.slots[0].value = mutate(r.slots[0].value) }, r => { r.slots[1].nonce = mutate(r.slots[1].nonce) }, r => { r.slots[2].masks[0] = mutate(r.slots[2].masks[0]) }]) {
    const row = structuredClone(privateRows[0]); edit(row); assert.equal(verifyResearchRow(transcript, row, ctx), false)
  }
  const valid = privateRows.map(row => researchOpening(row, 2))
  const bad = { ...valid[0], nonce: mutate(valid[0].nonce) }
  assert.equal(recoverResearchSlot(transcript, [bad, valid[1]], ctx, 2), undefined)
  assert.equal(recoverResearchSlot(transcript, [bad, valid[1], valid[2]], ctx, 2), syntheticSecrets[1])
  assert.equal(recoverResearchSlot(transcript, [valid[1], researchOpening(privateRows[3], 1)], ctx, 2), undefined)
  assert.equal(recoverResearchSlot(transcript, [valid[1], {...valid[2], receiver: 1}], ctx, 2), undefined)
})

test('larger committee derives t correctly and tolerates missing or malformed openings without using fewer than t+1', () => {
  const context = {...ctx, members: 7, batchSize: 1, dealer: 7}
  const { transcript, privateRows, syntheticSecrets } = makeResearchDealer(context)
  const openings = privateRows.map(row => researchOpening(row,1))
  assert.equal(recoverResearchSlot(transcript, openings.slice(0,2), context, 1), undefined)
  assert.equal(recoverResearchSlot(transcript, [openings[1],openings[3],openings[5]], context, 1), syntheticSecrets[0])
  assert.equal(recoverResearchSlot(transcript,[openings[6],openings[4],openings[2]], context, 1),syntheticSecrets[0])
})
