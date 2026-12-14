import test from 'node:test'
import assert from 'node:assert/strict'
import { encodeWire } from '@leofcoin/binary'
import { encodeCertificate, verifyCertificate, SigningJournal } from '../../src/consensus/finality.ts'
import { quorumThreshold } from '../../src/consensus/quorum.ts'

test('a certificate binds distinct authorized signatures to one height, round and hash', async () => {
  const members = ['a', 'b', 'c', 'd']
  const verify = bytes => verifyCertificate(bytes, 'block', 1n, members, quorumThreshold(members.length),
    async vote => vote.blockHash === 'block' && vote.index === 1n && vote.round === 2n &&
      vote.signature === 'signed-' + vote.from)
  const votes = members.map(name => [name, 'signed-' + name])
  assert.equal(await verify(encodeCertificate(2n, new Map(votes.slice(0, 3).reverse()))), 2n)
  for (const invalid of [votes.slice(0, 2), [votes[0], votes[0], votes[1]],
    [...votes.slice(0, 2), ['x','signed-x']], [...votes.slice(0, 2), ['c', 'wrong']]]) {
    await assert.rejects(verify(encodeWire('lfc:quorum:v1', [2n, invalid])))
  }
  await assert.rejects(verify(encodeCertificate(3n, new Map(votes))))
  await assert.rejects(verify(Uint8Array.of(1)))
})

test('quorum verification cannot lower its threshold or count duplicate members', async () => {
  const proof = encodeCertificate(0n, new Map([['a', 'sig']]))
  for (const [members, threshold] of [[['a', 'b', 'c'], 1], [['a', 'a'], 2], [[], 0]]) {
    await assert.rejects(verifyCertificate(proof, 'block', 0n, members, threshold, async () => true), /quorum context/)
  }
})

test('invalid persisted signing records cannot be overwritten by a later vote', async () => {
  const lock = { hash: 'a', round: 1, proof: Uint8Array.of(1) }
  const record = { height: 2, round: 1, prevote: 'a', precommit: 'a', lock }
  for (const patch of [{ proposal: 1 }, { prevote: 'b' }, { precommit: '' }, { lock: null },
    { lock: { ...lock, round: 0 } }, { lock: { ...lock, proof: new Uint8Array() } }]) {
    const store = { has: async () => true, get: async () => encodeWire('lfc:signing-state:v1', { ...record, ...patch }),
      put: async () => assert.fail('damaged journal overwritten') }
    await assert.rejects(new SigningJournal().reserve(store, 'chain', 'account', 3, 0, 'prevote', 'b'), /Invalid signing journal/)
  }
})

test('signing reservation serializes concurrent requests and preserves locks across restart', async () => {
  const records = new Map()
  const store = { has: async k => records.has(k), get: async k => records.get(k), put: async (k,v) => records.set(k,v) }
  let journal = new SigningJournal()
  const sign = (...args) => journal.reserve(store, 'chain', 'account', 4, ...args)
  const writes = await Promise.allSettled([sign(0, 'prevote', 'a'), sign(0, 'prevote', 'b')])
  assert.deepEqual(writes.map(r => r.status), ['fulfilled','rejected'])
  await sign(0, 'precommit', 'a', -1, Uint8Array.of(1))
  journal = new SigningJournal()
  await assert.rejects(sign(0, 'prevote', 'b'))
  await assert.rejects(sign(1, 'proposal', 'b'))
  await assert.rejects(sign(1, 'prevote', 'b', 0))
  await sign(1, 'prevote', 'a')
  await assert.rejects(sign(0, 'prevote', 'a'))
  await sign(2, 'prevote', 'b', 1)
  await assert.rejects(sign(2, 'precommit', 'a'))
  store.put = async () => { throw Error('disk failure') }
  await assert.rejects(sign(3, 'prevote', 'a'), /disk failure/)
})
