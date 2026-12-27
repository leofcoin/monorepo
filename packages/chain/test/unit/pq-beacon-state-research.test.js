import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtemp, open, readFile, rm, truncate } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { PqIdentity, PQ_NETWORK } from '@leofcoin/lib/pq'
import { signTransaction } from '@leofcoin/lib'
import { BlockMessage, TransactionMessage } from '@leofcoin/messages'
import { bytesToHex } from '@noble/hashes/utils.js'
import { PQ_FINALITY_SCHEMA } from '../../src/consensus/pq-finality-certificate.ts'
import { signConsensusMessage } from '../../src/consensus/signature.ts'
import { PQ_BEACON_RELEASE_SCHEMA, pqBeaconReleaseDigest } from '../../src/consensus/pq-beacon-release.ts'
import { makeResearchDealer, researchTranscriptDigest, researchOpening, verifyResearchRow } from '../research/pq-mulberry.ts'
import { researchApprovalDigest, recoverResearchBeacon } from '../research/pq-beacon-flow.ts'
import { RESEARCH_SELECT_METHOD, RESEARCH_RELEASE_METHOD, researchSelectionCommitment, researchReleaseCommitment, replayResearchBeaconState, researchPriorExecutionSeed } from '../research/pq-beacon-state.ts'
import { DeterministicCrypto, createCryptoBridge } from '../../../workers/src/deterministic-crypto.ts'

const anchor={index:'-1',hash:'0x0'}
async function fixture(t){
  const chainId='lfc:'+'9b'.repeat(32)
  const members=Array.from({length:4},()=>{const seed=crypto.getRandomValues(new Uint8Array(64));try{return new PqIdentity(seed)}finally{seed.fill(0)}}).toSorted((a,b)=>a.selectedAccount<b.selectedAccount?-1:1)
  for(const member of members)member.bindChainId(chainId)
  t.after(()=>members.forEach(member=>member.destroy()))
  const session={chainId,sessionId:'b3'.repeat(32),batchSize:2,committee:members.map(m=>m.selectedAccount),validatorsAddress:'synthetic-validators-contract'}
  async function preparedEpoch(epoch,dealerIds){
    const ctx={chainId,sessionId:session.sessionId,epoch,batchSize:session.batchSize,committee:session.committee}
    const selected=[], prepared=[]
    for(const dealer of dealerIds){
      const shareCtx={sessionId:session.sessionId,epoch,dealer,members:members.length,batchSize:session.batchSize}
      const {transcript,privateRows}=makeResearchDealer(shareCtx)
      const digest=researchTranscriptDigest(transcript,shareCtx)
      const approvals=await Promise.all(members.slice(0,3).map(async (m,i)=>{
        assert.equal(verifyResearchRow(transcript,privateRows[i],shareCtx),true)
        return {validator:m.selectedAccount,signature:bytesToHex(await m.sign(researchApprovalDigest(ctx,dealer,digest)))}
      }))
      selected.push({dealer,digest});prepared.push({transcript,privateRows,approvals})
    }
    const selection={kind:'select',epoch,selected,certified:prepared.map(({transcript,approvals})=>({transcript,approvals}))}
    async function release(round,holderSets){
      const slot=Number((BigInt(round)-1n)%2n)+1
      const openings=prepared.map((p,i)=>holderSets[i].map(holder=>researchOpening(p.privateRows[holder],slot)))
      const recovered=recoverResearchBeacon(ctx,round,selected,selection.certified.map((c,i)=>({...c,openings:openings[i]})))
      assert.ok(recovered)
      const context={network:PQ_NETWORK,chainId,sessionId:session.sessionId,epoch,round,batchSize:2,tau:recovered.tau,committee:session.committee}
      const releases=await Promise.all(members.slice(0,3).map(async m=>({validator:m.selectedAccount,signature:bytesToHex(await m.sign(pqBeaconReleaseDigest(context,recovered.output)))})))
      return {kind:'release',round,output:recovered.output,openings,certificate:{schema:PQ_BEACON_RELEASE_SCHEMA,network:PQ_NETWORK,chainId,sessionId:session.sessionId,epoch,round,tau:recovered.tau,output:recovered.output,releases}}
    }
    return {selection,release}
  }
  const one=await preparedEpoch('1',[1,3]),two=await preparedEpoch('2',[2,4])
  const first=await one.release('1',[[0,1],[2,3]]),second=await one.release('2',[[1,3],[0,2]]),third=await two.release('3',[[0,3],[1,2]])
  async function blockAt(index,previousHash,evidence,overrides={}){
    const transactions=[]
    if(evidence){
      const method=evidence.kind==='select'?RESEARCH_SELECT_METHOD:RESEARCH_RELEASE_METHOD
      const commitment=evidence.kind==='select'?researchSelectionCommitment(session,evidence.epoch,evidence.selected):researchReleaseCommitment(session,evidence.round,evidence.certificate.tau,evidence.output)
      transactions.push(new TransactionMessage(await signTransaction({from:members[0].selectedAccount,to:session.validatorsAddress,method,params:[commitment],timestamp:100+index,nonce:index+1},members[0])))
    }
    const decoded={index:BigInt(index),previousHash,timestamp:100+index,reward:0n,fees:0n,transactions:await Promise.all(transactions.map(tx=>tx.hash())),validators:[],producer:members[0].selectedAccount,producerProof:'fixture-unexecuted-block',protocolVersion:'0.4.0',...overrides}
    const block=new BlockMessage(decoded),blockHash=await block.hash()
    const precommits=await Promise.all(members.slice(0,3).map(async member=>({validator:member.selectedAccount,signature:await signConsensusMessage(session.validatorsAddress,'precommit',{from:member.selectedAccount,blockHash,index:BigInt(index),round:0n},member)})))
    return {blockBytes:block.encoded,transactionBytes:transactions.map(tx=>tx.encoded),committee:session.committee,certificate:{schema:PQ_FINALITY_SCHEMA,network:PQ_NETWORK,chainId,index:String(index),blockHash,round:'0',precommits},...(evidence?{evidence}:{})}
  }
  async function history(events){
    const records=[];let previous='0x0'
    for(const [index,event] of events.entries()){const record=await blockAt(index,previous,event);records.push(record);previous=record.certificate.blockHash}
    return records
  }
  const replay=(records,through=records.length-1)=>replayResearchBeaconState(session,anchor,{index:String(through),hash:records[through].certificate.blockHash},async index=>records[Number(index)])
  return {session,one,two,first,second,third,history,replay,blockAt,records:await history([one.selection,first,undefined,second,two.selection,third])}
}

test('canonical research block/transaction bytes plus exact genuine precommits replay selection, release and new epoch deterministically',async t=>{
  const {records,replay,first,second,third}=await fixture(t)
  const empty=await replay(records,0)
  assert.equal(empty.selection.epoch,'1');assert.equal(empty.lastRelease,undefined)
  assert.equal(researchPriorExecutionSeed(empty,{index:'1',previousHash:empty.tip.hash,transactionHash:'tx'}),undefined)
  const once=await replay(records,1);assert.equal(once.lastRelease.output,first.output)
  const twice=await replay(records,3);assert.equal(twice.lastRelease.output,second.output)
  const switched=await replay(records,4);assert.equal(switched.selection.epoch,'2');assert.equal(switched.lastRelease.round,'2')
  const full=await replay(records),cold=await replay(structuredClone(records))
  assert.equal(full.lastRelease.output,third.output);assert.deepEqual(full,cold)
  const exec={index:'6',previousHash:full.tip.hash,transactionHash:'canonical-execution-A'}
  const seed=researchPriorExecutionSeed(full,exec);assert.match(seed,/^[0-9a-f]{128}$/)
  assert.equal(seed,researchPriorExecutionSeed(cold,exec))
  assert.notEqual(seed,researchPriorExecutionSeed(full,{...exec,transactionHash:'canonical-execution-B'}))
  const bridge=createCryptoBridge(()=>new DeterministicCrypto(seed));const other=createCryptoBridge(()=>new DeterministicCrypto(researchPriorExecutionSeed(cold,exec)))
  assert.deepEqual(bridge.getRandomValues(new Uint8Array(32)),other.getRandomValues(new Uint8Array(32)))
  assert.throws(()=>researchPriorExecutionSeed(structuredClone(full),exec),/verified canonical successor/)
  assert.throws(()=>researchPriorExecutionSeed(full,{...exec,index:'5'}),/verified canonical successor/)
  assert.throws(()=>researchPriorExecutionSeed(full,{...exec,previousHash:'foreign'}),/verified canonical successor/)
  assert.throws(()=>{full.lastRelease.output='00'.repeat(64)},TypeError)
})

test('rejects missing body, missing sidecar, malformed or wrong-quorum precommits, substituted proof or transcript and foreign committee',async t=>{
  const {records,replay,two}=await fixture(t)
  for(const mutate of [
    r=>{r[0].transactionBytes=[]},
    r=>{delete r[0].evidence},
    r=>{r[0].certificate.precommits.pop()},
    r=>{r[0].certificate.round='0\n'},
    r=>{r[0].certificate.blockHash='different-block'},
    r=>{r[0].committee=r[0].committee.toReversed()},
    r=>{r[0].evidence=two.selection},
    r=>{r[0].evidence.certified[0].approvals[1]=r[0].evidence.certified[0].approvals[0]},
    r=>{r[0].evidence.certified[0].transcript.root='00'.repeat(64)},
    r=>{r[1].evidence.openings[0].pop()},
    r=>{r[1].evidence.certificate.releases.pop()},
    r=>{r[1].evidence.certificate.output='00'.repeat(64)},
    r=>{r[2].evidence=r[1].evidence},
  ]){
    const copy=structuredClone(records);mutate(copy);await assert.rejects(replay(copy))
  }
})

test('cannot skip rounds, advance epochs early, replace a pinned selection or publish a release before selection',async t=>{
  const {one,two,first,second,third,history,replay}=await fixture(t)
  for(const events of [[first],[one.selection,second],[one.selection,two.selection],[one.selection,one.selection],[one.selection,first,third],[one.selection,first,two.selection],[one.selection,first,second,third],[one.selection,first,first]]){
    await assert.rejects(replay(await history(events)),/unexpected|missing/)
  }
})

test('restart rejects a truncated or corrupt canonical source; no local partial snapshot becomes usable',async t=>{
  const {session,records,replay}=await fixture(t)
  const expected={index:'5',hash:records[5].certificate.blockHash}
  await assert.rejects(replayResearchBeaconState(session,anchor,expected,async index=>Number(index)>2?undefined:records[Number(index)]),/unavailable/)
  await assert.rejects(replayResearchBeaconState(session,anchor,{...expected,hash:'foreign'},async index=>records[Number(index)]),/expected tip/)
  await assert.rejects(replayResearchBeaconState(session,anchor,expected,async index=>Number(index)===3?records[2]:records[Number(index)]),/ancestry mismatch/)
  const stillValid=await replay(records);assert.equal(stillValid.lastRelease.round,'3')
})

// Public proof/history only; no private rows or wallet data are written.
test('cold replay from independently pinned, synced public journal rejects torn record',async t=>{
  const {session,records,replay}=await fixture(t)
  const root=await mkdtemp(join(tmpdir(),'lfc-beacon-canonical-research-'));t.after(()=>rm(root,{recursive:true,force:true}))
  for(const [index,record] of records.entries()){
    const handle=await open(join(root,`${index}.json`),'wx',0o600)
    try{await handle.writeFile(JSON.stringify({...record,blockBytes:Buffer.from(record.blockBytes).toString('base64'),transactionBytes:record.transactionBytes.map(bytes=>Buffer.from(bytes).toString('base64'))}));await handle.sync()}finally{await handle.close()}
  }
  const directory=await open(root,'r');try{await directory.sync()}finally{await directory.close()}
  const source=async index=>{const record=JSON.parse(await readFile(join(root,`${index}.json`),'utf8'));return {...record,blockBytes:Uint8Array.from(Buffer.from(record.blockBytes,'base64')),transactionBytes:record.transactionBytes.map(bytes=>Uint8Array.from(Buffer.from(bytes,'base64')))}}
  const expected={index:'5',hash:records[5].certificate.blockHash},original=await replay(records)
  const recovered=await replayResearchBeaconState(session,anchor,expected,source);assert.deepEqual(recovered,original)
  await truncate(join(root,'3.json'),50)
  await assert.rejects(replayResearchBeaconState(session,anchor,expected,source))
})
