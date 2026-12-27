import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import Storage from '@leofcoin/storage'
import { PqIdentity, PQ_NETWORK } from '@leofcoin/lib/pq'
import { signConsensusMessage } from '../../src/consensus/signature.ts'
import { PQ_PREVOTE_SCHEMA, MAX_PQ_PREVOTE_BYTES, verifyPqPrevoteProof, encodePqPrevoteProof, decodePqPrevoteProof, permitsPqPrevote, PqRoundJournal } from '../../src/consensus/pq-round-lock.ts'
function fixture(t){
  const chainId='lfc:'+'9b'.repeat(32)
  const ids=Array.from({length:4},()=>{const seed=crypto.getRandomValues(new Uint8Array(64));const id=new PqIdentity(seed);seed.fill(0);id.bindChainId(chainId);return id}).sort((a,b)=>a.selectedAccount<b.selectedAccount?-1:1)
  t.after(()=>ids.forEach(x=>x.destroy()))
  const scope={chainId,validatorsAddress:'synthetic-validators',index:'8',committee:ids.map(x=>x.selectedAccount)}
  async function proof(blockHash,round,type='prevote'){
    const prevotes=await Promise.all(ids.slice(0,3).map(async id=>({validator:id.selectedAccount,signature:await signConsensusMessage(scope.validatorsAddress,type,{from:id.selectedAccount,index:8n,round:BigInt(round),blockHash},id)})))
    return {schema:PQ_PREVOTE_SCHEMA,network:PQ_NETWORK,chainId,index:scope.index,round,blockHash,prevotes}
  }
  return {scope,ids,proof}
}
test('portable proof-of-lock evidence verifies actual ML-DSA prevotes for exact canonical membership and round',async t=>{
  const {scope,proof}=fixture(t),p=await proof('block-a','1')
  assert.equal(await verifyPqPrevoteProof(scope,p),true)
  assert.deepEqual(await decodePqPrevoteProof(scope,encodePqPrevoteProof(p)),p)
  assert.equal(await verifyPqPrevoteProof(scope,{...p,round:'2'}),false)
  assert.equal(await verifyPqPrevoteProof(scope,{...p,prevotes:p.prevotes.slice(0,2)}),false)
  assert.equal(await verifyPqPrevoteProof(scope,await proof('block-a','1','precommit')),false)
  await assert.rejects(decodePqPrevoteProof(scope,new Uint8Array(MAX_PQ_PREVOTE_BYTES+1)),/oversized/)
  await assert.rejects(decodePqPrevoteProof(scope,new TextEncoder().encode(JSON.stringify(p,null,2))),/noncanonical/)
})
test('later-round vote needs matching verified validRound evidence when a different value is locked',async t=>{
  const {scope,proof}=fixture(t),locked=await proof('block-a','1'),newer=await proof('block-b','2')
  const state={round:'3',locked,valid:locked}
  assert.equal(await permitsPqPrevote(scope,state,{round:'3',blockHash:'block-a',validRound:null}),true)
  assert.equal(await permitsPqPrevote(scope,state,{round:'3',blockHash:'block-b',validRound:null}),false)
  assert.equal(await permitsPqPrevote(scope,state,{round:'3',blockHash:'block-b',validRound:'2',proof:newer}),true)
  assert.equal(await permitsPqPrevote(scope,state,{round:'3',blockHash:'block-b',validRound:'1',proof:newer}),false)
  assert.equal(await permitsPqPrevote(scope,state,{round:'3',blockHash:'different',validRound:'2',proof:newer}),false)
  assert.equal(await permitsPqPrevote(scope,state,{round:'3',blockHash:'block-b',validRound:'2'}),false)
})
test('native lock journal survives a real database reopen and rejects backward round or absent proof',async t=>{
  const {scope,ids,proof}=fixture(t),root=await mkdtemp(join(tmpdir(),'lfc-pq-round-lock-'))
  let store=new Storage('journal',root,{homedir:false});await store.init()
  t.after(async()=>{await store.db.db.close();await rm(root,{recursive:true,force:true})})
  let j=new PqRoundJournal(store,scope,ids[0].selectedAccount)
  const p=await proof('block-a','1')
  await j.enter('1');await assert.rejects(j.lockForPrecommit(p,'different'),/Invalid/)
  assert.equal((await j.lockForPrecommit(p,'block-a')).locked.blockHash,'block-a')
  await j.enter('2');await store.db.db.close();store=new Storage('journal',root,{homedir:false});await store.init();j=new PqRoundJournal(store,scope,ids[0].selectedAccount)
  const restored=await j.snapshot();assert.equal(restored.round,'2');assert.equal(restored.locked.blockHash,'block-a');assert.equal(restored.valid.blockHash,'block-a')
  await assert.rejects(j.enter('1'),/earlier durable/)
  assert.equal(await permitsPqPrevote(scope,restored,{round:'2',blockHash:'block-b',validRound:null}),false)
  const p2=await proof('block-a','2');assert.equal((await j.rememberValid(p2,'block-a')).valid.round,'2')
  assert.deepEqual(await j.proofAt('1','block-a'),p)
  assert.deepEqual(await j.proofAt('2','block-a'),p2)
  await assert.rejects(j.proofAt('1','block-b'),/Mismatched/)
  await assert.rejects(j.proofAt('0','block-a'),/Missing/)
  await assert.rejects(j.proofAt('3','block-a'),/Invalid/)
})

test('proof-carrying round proposal binds original block and validRound in its genuine PQ signature',async t=>{
  const {scope,ids,proof}=fixture(t),p=await proof('block-a','1')
  const {PQ_ROUND_PROPOSAL_SCHEMA,signPqRoundProposal,encodePqRoundProposal,decodePqRoundProposal}=await import('../../src/consensus/pq-round-lock.ts')
  const proposer=ids[(8+2)%ids.length]
  const unsigned={schema:PQ_ROUND_PROPOSAL_SCHEMA,network:PQ_NETWORK,chainId:scope.chainId,index:'8',round:'2',from:proposer.selectedAccount,blockHash:'block-a',validRound:'1',proof:p}
  const signed=await signPqRoundProposal(scope,unsigned,proposer)
  assert.deepEqual(await decodePqRoundProposal(scope,encodePqRoundProposal(signed)),signed)
  await assert.rejects(decodePqRoundProposal(scope,encodePqRoundProposal({...signed,validRound:null,proof:null})),/signature/)
  await assert.rejects(signPqRoundProposal(scope,{...unsigned,blockHash:'other'},proposer),/Invalid unsigned/)
})
