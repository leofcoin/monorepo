import assert from 'node:assert/strict'
import test from 'node:test'
import { PqIdentity, PQ_NETWORK } from '@leofcoin/lib/pq'
import { bytesToHex } from '@noble/hashes/utils.js'
import { makeResearchDealer, researchTranscriptDigest, researchOpening, verifyResearchRow } from '../research/pq-mulberry.ts'
import { researchApprovalDigest, recoverResearchBeacon } from '../research/pq-beacon-flow.ts'
import { PQ_BEACON_RELEASE_SCHEMA, pqBeaconReleaseDigest, verifyPqBeaconReleaseCertificate } from '../../src/consensus/pq-beacon-release.ts'

const fresh = t => {
  const chainId='lfc:'+'9b'.repeat(32)
  const members=Array.from({length:4},()=>{ const seed=crypto.getRandomValues(new Uint8Array(64)); try { return new PqIdentity(seed) } finally { seed.fill(0) } }).toSorted((a,b)=>a.selectedAccount < b.selectedAccount ? -1 : 1)
  for (const member of members) member.bindChainId(chainId)
  t.after(()=>members.forEach(member=>member.destroy()))
  return { members, epoch:{chainId,sessionId:'b3'.repeat(32),epoch:'1',batchSize:2,committee:members.map(m=>m.selectedAccount)} }
}
const fixture = async t => {
  const {members,epoch}=fresh(t)
  const selected=[], prepared=[]
  for(const dealer of [1,3]){
    const context={sessionId:epoch.sessionId,epoch:epoch.epoch,dealer,members:members.length,batchSize:epoch.batchSize}
    const {transcript,privateRows}=makeResearchDealer(context)
    const digest=researchTranscriptDigest(transcript,context)
    const approvals=await Promise.all(members.slice(0,3).map(async (m,index)=>{
      assert.equal(verifyResearchRow(transcript,privateRows[index],context),true)
      return {validator:m.selectedAccount,signature:bytesToHex(await m.sign(researchApprovalDigest(epoch,dealer,digest)))}
    }))
    selected.push({dealer,digest}); prepared.push({transcript,privateRows,approvals})
  }
  // Local fixture supplies the pinned selected dealer set to every observer;
  // this is not a simulation of BFT finalization or durable signing locks.
  const contributions=(slot,holders)=>prepared.map(p=>({transcript:p.transcript,approvals:p.approvals,openings:holders.map(i=>researchOpening(p.privateRows[i],slot))}))
  return {members,epoch,selected,contributions}
}

test('experimental four-member beacon composition: signed dealer approvals, different valid holders, identical result, real PQ release certificate',async t=>{
  const {members,epoch,selected,contributions}=await fixture(t)
  const a=recoverResearchBeacon(epoch,'1',selected,contributions(1,[0,1]))
  const b=recoverResearchBeacon(epoch,'1',selected,contributions(1,[2,3]))
  assert.ok(a); assert.deepEqual(a,b); assert.match(a.output,/^[0-9a-f]{128}$/)
  const round2=recoverResearchBeacon(epoch,'2',selected,contributions(2,[1,3]))
  assert.ok(round2); assert.equal(round2.tau,a.tau); assert.notEqual(round2.output,a.output)
  const context={network:PQ_NETWORK,chainId:epoch.chainId,sessionId:epoch.sessionId,epoch:epoch.epoch,round:'1',batchSize:epoch.batchSize,tau:a.tau,committee:epoch.committee}
  const releases=await Promise.all(members.slice(0,3).map(async m=>({validator:m.selectedAccount,signature:bytesToHex(await m.sign(pqBeaconReleaseDigest(context,a.output)))})))
  const proof={schema:PQ_BEACON_RELEASE_SCHEMA,network:PQ_NETWORK,chainId:epoch.chainId,sessionId:epoch.sessionId,epoch:epoch.epoch,round:'1',tau:a.tau,output:a.output,releases}
  assert.equal(verifyPqBeaconReleaseCertificate(context,proof),true)
  assert.equal(verifyPqBeaconReleaseCertificate({...context,round:'2'},proof),false)
  assert.equal(verifyPqBeaconReleaseCertificate(context,{...proof,releases:releases.slice(0,2)}),false)
})

test('composition refuses unapproved dealer selections, invalid approvals, or missing certified dealer shares; no substitute output',async t=>{
  const {epoch,selected,contributions}=await fixture(t)
  const valid=contributions(1,[0,1]); assert.ok(recoverResearchBeacon(epoch,'1',selected,valid))
  assert.equal(recoverResearchBeacon(epoch,'1',selected.slice(0,1),valid.slice(0,1)),undefined)
  assert.equal(recoverResearchBeacon(epoch,'1',selected.toReversed(),valid.toReversed()),undefined)
  assert.equal(recoverResearchBeacon(epoch,'3',selected,valid),undefined)
  const invalid=structuredClone(valid); invalid[0].approvals[1]=invalid[0].approvals[0]
  assert.equal(recoverResearchBeacon(epoch,'1',selected,invalid),undefined)
  const missing=structuredClone(valid); missing[1].openings=missing[1].openings.slice(0,1)
  assert.equal(recoverResearchBeacon(epoch,'1',selected,missing),undefined)
  const altered=structuredClone(selected); altered[0].digest='00'.repeat(64)
  assert.equal(recoverResearchBeacon(epoch,'1',altered,valid),undefined)
  assert.equal(recoverResearchBeacon({...epoch,chainId:'lfc:'+'0c'.repeat(32)},'1',selected,valid),undefined)
})
