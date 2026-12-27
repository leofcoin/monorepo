import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtemp, rm, readdir, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { bytesToHex } from '@noble/hashes/utils.js'
import { PqIdentity, PQ_NETWORK } from '@leofcoin/lib/pq'
import { pqBeaconReleaseDigest, PQ_BEACON_RELEASE_SCHEMA, verifyPqBeaconReleaseCertificate } from '../../src/consensus/pq-beacon-release.ts'
import { reserveResearchDigest, reserveResearchRelease } from '../research/pq-beacon-journal.ts'

const rootFixture=async t=>{const root=await mkdtemp(join(tmpdir(),'lfc-pq-journal-test-'));t.after(()=>rm(root,{recursive:true,force:true}));return root}

test('no-overwrite research reservations survive restart; concurrent conflicting reservations cannot both succeed',async t=>{
  const root=await rootFixture(t); const scope=['research-approval','synthetic-session','1','2']; const a=new Uint8Array(32).fill(1), b=new Uint8Array(32).fill(2)
  const results=await Promise.allSettled([reserveResearchDigest(root,scope,a),reserveResearchDigest(root,scope,b)])
  assert.equal(results.filter(r=>r.status==='fulfilled').length,1); assert.equal(results.filter(r=>r.status==='rejected').length,1)
  const winner=results[0].status==='fulfilled'?a:b; const loser=winner===a?b:a
  assert.equal(await reserveResearchDigest(root,scope,winner),'existing')
  await assert.rejects(reserveResearchDigest(root,scope,loser),/conflicting/)
  assert.equal((await readdir(root)).length,1)
})

test('corrupt reservation fails closed without replacement',async t=>{
  const root=await rootFixture(t); const scope=['synthetic']; const digest=new Uint8Array(32)
  assert.equal(await reserveResearchDigest(root,scope,digest),'new');const [file]=await readdir(root)
  await writeFile(join(root,file),'truncated')
  await assert.rejects(reserveResearchDigest(root,scope,digest),/corrupt or conflicting/)
})

test('round release reservation requires prior local durable completion and a matching genuine quorum certificate',async t=>{
  const roots=await Promise.all(Array.from({length:4},()=>rootFixture(t)))
  const chainId='lfc:'+'12'.repeat(32); const identities=Array.from({length:4},()=>{const seed=crypto.getRandomValues(new Uint8Array(64));try{return new PqIdentity(seed)}finally{seed.fill(0)}}).toSorted((a,b)=>a.selectedAccount < b.selectedAccount ? -1 : 1)
  for(const id of identities) id.bindChainId(chainId); t.after(()=>identities.forEach(id=>id.destroy()))
  const ctx={network:PQ_NETWORK,chainId,sessionId:'a1'.repeat(32),epoch:'1',round:'1',batchSize:2,tau:'b2'.repeat(64),committee:identities.map(id=>id.selectedAccount)}
  const out='c3'.repeat(64), next={...ctx,round:'2'}, out2='d4'.repeat(64)
  await assert.rejects(reserveResearchRelease(roots[0],next,identities[0].selectedAccount,out2),/previous release/)
  const releases=await Promise.all(identities.slice(0,3).map(async (id,i)=>{
    const digest=await reserveResearchRelease(roots[i],ctx,id.selectedAccount,out)
    assert.deepEqual(digest,pqBeaconReleaseDigest(ctx,out))
    return {validator:id.selectedAccount,signature:bytesToHex(await id.sign(digest))}
  }))
  const proof={schema:PQ_BEACON_RELEASE_SCHEMA,network:PQ_NETWORK,chainId,sessionId:ctx.sessionId,epoch:ctx.epoch,round:ctx.round,tau:ctx.tau,output:out,releases}
  assert.equal(verifyPqBeaconReleaseCertificate(ctx,proof),true)
  await assert.rejects(reserveResearchRelease(roots[0],ctx,identities[0].selectedAccount,out2),/conflicting/)
  await assert.rejects(reserveResearchRelease(roots[3],next,identities[3].selectedAccount,out2,{context:ctx,certificate:proof}),/ENOENT/)
  await assert.rejects(reserveResearchRelease(roots[0],next,identities[0].selectedAccount,out2,{context:ctx,certificate:{...proof,releases:releases.slice(0,2)}}),/previous release/)
  assert.deepEqual(await reserveResearchRelease(roots[0],next,identities[0].selectedAccount,out2,{context:ctx,certificate:proof}),pqBeaconReleaseDigest(next,out2))
  await assert.rejects(reserveResearchRelease(roots[0],next,identities[0].selectedAccount,out,{context:ctx,certificate:proof}),/conflicting/)
})
