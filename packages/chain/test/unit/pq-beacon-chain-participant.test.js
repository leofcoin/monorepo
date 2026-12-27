import test from 'node:test'
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { PqIdentity,verifyPqDigest } from '@leofcoin/lib/pq'
import { encodeWire,decodeWire } from '@leofcoin/binary'
import { researchPrivateRequestDigest } from '../research/pq-beacon-chain-participant.ts'

test('private research request digest is canonical across binary wire ordering and binds sender, receiver, session, kind and exact payload',async t=>{
  const seed=randomBytes(64),identity=new PqIdentity(seed);seed.fill(0);t.after(()=>identity.destroy())
  const chainId='lfc:'+'9b'.repeat(32);identity.bindChainId(chainId)
  const from=identity.selectedAccount,to='synthetic-receiver'
  const session={chainId,sessionId:'b3'.repeat(32),batchSize:1,committee:[from],validatorsAddress:'synthetic-validators',commitmentContract:'synthetic-commitment'}
  const payload={transcript:{root:'a',context:{b:2,a:1},leaves:['b','c']},row:{receiver:2,share:'synthetic'}}
  const digest=researchPrivateRequestDigest(session,from,to,'share',payload),signature=await identity.sign(digest)
  const decoded=decodeWire('chain-benchmark',encodeWire('chain-benchmark',{payload})).payload
  assert.notEqual(JSON.stringify(decoded),JSON.stringify(payload),'wire sorts object keys')
  assert.deepEqual(researchPrivateRequestDigest(session,from,to,'share',decoded),digest)
  assert(verifyPqDigest(from,signature,digest,chainId))
  for(const changed of [
    researchPrivateRequestDigest(session,from,'different','share',decoded),
    researchPrivateRequestDigest(session,'different',to,'share',decoded),
    researchPrivateRequestDigest(session,from,to,'open',decoded),
    researchPrivateRequestDigest({...session,sessionId:'b4'.repeat(32)},from,to,'share',decoded),
    researchPrivateRequestDigest({...session,commitmentContract:'other'},from,to,'share',decoded),
    researchPrivateRequestDigest(session,from,to,'share',{...decoded,row:{...decoded.row,share:'altered'}})
  ])assert.equal(verifyPqDigest(from,signature,changed,chainId),false)
})
