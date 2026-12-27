import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import Storage from '@leofcoin/storage'
import { PqIdentity } from '@leofcoin/lib/pq'
import { reservePqVote } from '../../src/consensus/pq-vote-journal.ts'

test('native PQ signing coordinate reservation is immutable across concurrent calls and reopen',async t=>{
  const root=await mkdtemp(join(tmpdir(),'lfc-pq-vote-journal-'))
  let store=new Storage('journal',root,{homedir:false});await store.init()
  const seed=crypto.getRandomValues(new Uint8Array(64)),identity=new PqIdentity(seed);seed.fill(0)
  t.after(async()=>{identity.destroy();await store.db.db.close();await rm(root,{recursive:true,force:true})})
  const vote={chainId:'lfc:'+'6a'.repeat(32),validator:identity.selectedAccount,type:'precommit',index:9n,round:2n,blockHash:'fixture-block'}
  const votes=await Promise.allSettled([reservePqVote(store,vote),reservePqVote(store,{...vote,blockHash:'another-block'})])
  assert.equal(votes[0].status,'fulfilled');assert.equal(votes[1].status,'rejected')
  await store.db.db.close();store=new Storage('journal',root,{homedir:false});await store.init()
  assert.equal(await reservePqVote(store,vote),'existing')
  await assert.rejects(reservePqVote(store,{...vote,blockHash:'different'}),/Conflicting durable reservation/)
  await assert.rejects(reservePqVote(store,{...vote,round:-1n}),/Invalid PQ vote coordinate/)
  await assert.rejects(reservePqVote({supportsDurableReservations:false},vote),/requires native durable reservations/)
})
