import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtemp,rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import Storage from '@leofcoin/storage'
import { PqIdentity } from '@leofcoin/lib/pq'
import { PqPhaseBook,PQ_NIL } from '../../src/consensus/pq-phase.ts'
import { reservePqVote,readPqVoteReservation,reservePqOutgoing,readPqOutgoing } from '../../src/consensus/pq-vote-journal.ts'

test('phase timeout decisions never advance or precommit on less than the required authenticated quorum',()=>{
  const book=new PqPhaseBook(9,['a','b','c','d'])
  assert.deepEqual(book.timeout('propose',0),{type:'prevote',value:PQ_NIL})
  assert.equal(book.timeout('prevote',0),undefined);assert.equal(book.timeout('precommit',0),undefined)
  book.recordOwnVote('prevote',0);assert.equal(book.timeout('propose',0),undefined)
  book.observeVerifiedVote('prevote',0,'block','a');book.observeVerifiedVote('prevote',0,PQ_NIL,'b')
  book.observeVerifiedVote('prevote',0,'other','a');assert.equal(book.count('prevote'),2)
  assert.equal(book.timeout('prevote',0),undefined)
  book.observeVerifiedVote('prevote',0,PQ_NIL,'c');assert.deepEqual(book.timeout('prevote',0),{type:'precommit',value:PQ_NIL})
  book.recordOwnVote('precommit',0);assert.equal(book.timeout('prevote',0),undefined)
  for(const id of ['a','b','c'])book.observeVerifiedVote('precommit',0,PQ_NIL,id)
  assert.deepEqual(book.timeout('precommit',0),{type:'advance',round:1});book.enter(1);assert.equal(book.step,'propose');assert.equal(book.timeout('precommit',0),undefined)
})
test('higher round requires distinct authenticated members, nil is counted only in votes',()=>{
  const b=new PqPhaseBook(0,['a','b','c','d'])
  assert.equal(b.observeVerifiedVote('prevote',3,PQ_NIL,'other'),false)
  b.observeVerifiedVote('prevote',3,PQ_NIL,'a');b.observeVerifiedVote('precommit',3,PQ_NIL,'a');assert.equal(b.higherRound(),undefined)
  b.observeVerifiedVote('prevote',3,'block','b');assert.equal(b.higherRound(),3);b.enter(3);assert.equal(b.higherRound(),undefined)
  assert.throws(()=>b.enter(2),/regress/);assert.equal(b.observeVerifiedVote('precommit',1000,PQ_NIL,'d'),false)
})
test('nil reservation is immutable, exact outgoing bytes survive actual native storage reopen',async t=>{
  const root=await mkdtemp(join(tmpdir(),'lfc-pq-phase-outbox-'));let store=new Storage('journal',root,{homedir:false});await store.init()
  const seed=crypto.getRandomValues(new Uint8Array(64)),id=new PqIdentity(seed);seed.fill(0)
  t.after(async()=>{id.destroy();await store.db.db.close();await rm(root,{recursive:true,force:true})})
  const vote={chainId:'lfc:'+'5a'.repeat(32),validator:id.selectedAccount,type:'prevote',index:9n,round:2n,blockHash:PQ_NIL}
  const bytes=new TextEncoder().encode('fixture opaque signed bytes')
  await assert.rejects(reservePqOutgoing(store,vote,bytes),/no matching durable/)
  await reservePqVote(store,vote);await reservePqOutgoing(store,vote,bytes)
  await assert.rejects(reservePqVote(store,{...vote,blockHash:'another-block'}),/Conflicting durable reservation/)
  await assert.rejects(reservePqOutgoing(store,vote,new Uint8Array([9])),/Conflicting durable reservation/)
  await store.db.db.close();store=new Storage('journal',root,{homedir:false});await store.init()
  assert.equal((await readPqVoteReservation(store,vote)).blockHash,PQ_NIL)
  assert.deepEqual((await readPqOutgoing(store,vote)).bytes,bytes)
})
