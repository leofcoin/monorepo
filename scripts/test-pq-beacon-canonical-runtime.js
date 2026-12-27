/** Private test-only canonical beacon commitment integration.
 * Actual four-validator PQ consensus and contract execution; research sidecars
 * are synthetic and the coordinator owns fixture-only private share rows.
 * This is not a distributed production beacon, not an activation, and not a
 * source of randomness for the VM, accounts, or actual funds. */
import assert from 'node:assert/strict'
import { mkdir, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { randomBytes } from 'node:crypto'
import { createPqGenesis } from '@leofcoin/lib/pq-genesis'
import { PQ_NETWORK } from '@leofcoin/lib/pq'
import { bytesToHex } from '@noble/hashes/utils.js'
import { createNativePqRuntimeNetwork } from '../test/helpers/pq-native-runtime-network.js'
import { fixtureIdentity } from '../test/helpers/pq-fixture-identity.js'
import { researchCommitmentContract } from '../packages/chain/test/research/pq-beacon-executed-source.ts'
import { researchSelectionCommitment,researchReleaseCommitment } from '../packages/chain/test/research/pq-beacon-state.ts'
import { makeResearchDealer,researchTranscriptDigest,researchOpening,verifyResearchRow } from '../packages/chain/test/research/pq-mulberry.ts'
import { researchApprovalDigest,recoverResearchBeacon } from '../packages/chain/test/research/pq-beacon-flow.ts'
import { PQ_BEACON_RELEASE_SCHEMA,pqBeaconReleaseDigest } from '../packages/chain/src/consensus/pq-beacon-release.ts'

const args=process.argv.slice(2)
if(args.length&&!(args.length===2&&args[0]==='--output'&&args[1]))throw Error('Usage: node scripts/test-pq-beacon-canonical-runtime.js [--output path]')
const output=resolve(args[1]??'node_modules/.cache/pq-beacon-canonical-runtime.json')
const identities=Array.from({length:4},(_,i)=>fixtureIdentity('validator-'+i)),creator=identities[0].selectedAccount
const report={schema:'leofcoin:research-canonical-beacon-runtime:v1',status:'failed',validators:4,transport:'private PQ TLS with trusted signed leases',beacon:'test-only commitment and verified research preview; VM not activated',events:[]}
const event=message=>{report.events.push(message);console.log('[PQ canonical beacon]',message)}
let network
try{
  const initial=10n**25n,stakeFunds=10n**23n
  const genesis=await createPqGenesis({creator,target:String(initial),initial:String(initial),
    allocations:identities.map((identity,i)=>({address:identity.selectedAccount,amount:String(i?stakeFunds:initial-3n*stakeFunds)}))})
  for(const identity of identities)identity.bindChainId(genesis.chainId)
  const members=[...identities].sort((a,b)=>a.selectedAccount<b.selectedAccount?-1:1),committee=members.map(identity=>identity.selectedAccount)
  network=await createNativePqRuntimeNetwork({leaseAdmission:true,chainId:genesis.chainId})
  const genesisPath=join(network.directory,'pq-genesis.json');await writeFile(genesisPath,JSON.stringify(genesis))
  const add=name=>network.add(name,{LEOFCOIN_PQ_TEST_GENESIS:genesisPath,LEOFCOIN_PQ_TEST_NAME:name==='cold-observer'?'observer':name,LEOFCOIN_PQ_TEST_BEACON_CANONICAL:'1'})
  const validators=identities.map((_,i)=>add('validator-'+i))
  await Promise.all(validators.map(n=>n.ready()))
  const started=await Promise.all(validators.map(n=>n.request('start')))
  assert(started.every(n=>n.transportSecurity?.leaseAdmission==='trusted-directory-v1'))
  for(const node of validators)await node.until(async()=>(await node.request('status')).peers>=3,'all private validators connected')
  assert.equal(await validators[0].request('participate'),true)
  for(let i=1;i<validators.length;i++){
    assert.equal(await validators[i].request('participate'),false)
    const expected=identities.slice(0,i+1).map(id=>id.selectedAccount).sort()
    for(const node of validators)await node.until(async()=>JSON.stringify((await node.request('status')).membership)===JSON.stringify(expected),'actual signed validator enrollment')
    assert.equal(await validators[i].request('participate'),true)
    event('Validator '+i+' enrolled through actual signed transactions')
  }
  const base=(await validators[0].request('status')).tip.index
  const commit=async height=>{
    for(const node of validators)await node.until(async()=>(await node.request('status')).tip.index===height,'commit '+height)
    const tips=await Promise.all(validators.map(n=>n.request('status')))
    assert.equal(new Set(tips.map(t=>t.tip.hash)).size,1)
    assert(tips.every(t=>JSON.stringify(t.membership)===JSON.stringify(committee)))
    return tips[0].tip
  }
  await commit(base)
  const address=await (await researchCommitmentContract(creator)).hash()
  const session={chainId:genesis.chainId,sessionId:randomBytes(32).toString('hex'),batchSize:1,committee,validatorsAddress:genesis.addresses.validators,commitmentContract:address}
  await validators[0].request('research-beacon-approve')
  await commit(base+1)
  event('Contract owner approved the canonical factory fee through an ordinary signed transaction')
  const deploy=await validators[0].request('research-beacon-deploy')
  assert.equal(deploy.address,address);const deployed=await commit(base+2)
  event('Exact test-only commitment contract deployed through normal signed factory transaction')
  const replay=(node,sidecars,override=session)=>node.request('research-beacon-replay',{session:override,sidecars})
  const empty=await replay(validators[0],{})
  assert.equal(empty.snapshot.tip.hash,deployed.hash);assert.equal(empty.snapshot.selection,undefined);assert.equal(empty.preview,null)
  assert.deepEqual(empty.markers,[])
  const epoch={chainId:session.chainId,sessionId:session.sessionId,epoch:'1',batchSize:1,committee}
  const selected=[],prepared=[]
  // Test coordinator deliberately has all synthetic rows and keys. This is
  // separate from the independent private-share transport experiment.
  for(const dealer of [1,3]){
    const context={sessionId:session.sessionId,epoch:'1',dealer,members:members.length,batchSize:1}
    const {transcript,privateRows}=makeResearchDealer(context)
    const digest=researchTranscriptDigest(transcript,context)
    const approvals=await Promise.all(members.slice(0,3).map(async(identity,i)=>{
      assert(verifyResearchRow(transcript,privateRows[i],context))
      return {validator:identity.selectedAccount,signature:bytesToHex(await identity.sign(researchApprovalDigest(epoch,dealer,digest)))}
    }))
    selected.push({dealer,digest});prepared.push({transcript,privateRows,approvals})
  }
  const selection={kind:'select',epoch:'1',selected,certified:prepared.map(({transcript,approvals})=>({transcript,approvals}))}
  await assert.rejects(replay(validators[0],{uncommitted:selection}),/sidecar lacks an executed marker/)
  const selectionHash=researchSelectionCommitment(session,'1',selected)
  const selectTx=await validators[0].request('research-beacon-commit',{kind:'select',commitment:selectionHash})
  const selectionTip=await commit(base+3)
  const sidecars={[selectTx.hash]:selection}
  await assert.rejects(replay(validators[0],{}),/missing research evidence/)
  const selectionResult=await Promise.all(validators.map(node=>replay(node,sidecars)))
  for(const result of selectionResult){
    assert.deepEqual(result,selectionResult[0]);assert.equal(result.snapshot.tip.hash,selectionTip.hash)
    assert.equal(result.snapshot.selection.epoch,'1');assert.equal(result.snapshot.lastRelease,undefined);assert.equal(result.preview,null)
  }
  event('All four executed canonical selection commitment; no release preview before finalized selection')
  // Only after actual BFT finalization and execution of selection do we form
  // synthetic public openings and genuine test-only release signatures.
  const openings=prepared.map((p,i)=>(i?[1,3]:[0,2]).map(holder=>researchOpening(p.privateRows[holder],1)))
  const recovered=recoverResearchBeacon(epoch,'1',selected,selection.certified.map((c,i)=>({...c,openings:openings[i]})));assert(recovered)
  const context={network:PQ_NETWORK,chainId:session.chainId,sessionId:session.sessionId,epoch:'1',round:'1',batchSize:1,tau:recovered.tau,committee}
  const releases=await Promise.all(members.slice(0,3).map(async identity=>({validator:identity.selectedAccount,signature:bytesToHex(await identity.sign(pqBeaconReleaseDigest(context,recovered.output)))})))
  const release={kind:'release',round:'1',output:recovered.output,openings,certificate:{schema:PQ_BEACON_RELEASE_SCHEMA,network:PQ_NETWORK,chainId:context.chainId,sessionId:context.sessionId,epoch:'1',round:'1',tau:recovered.tau,output:recovered.output,releases}}
  const releaseHash=researchReleaseCommitment(session,'1',recovered.tau,recovered.output)
  const releaseTx=await validators[0].request('research-beacon-commit',{kind:'release',commitment:releaseHash})
  const finalTip=await commit(base+4)
  sidecars[releaseTx.hash]=release
  await assert.rejects(replay(validators[0],{[selectTx.hash]:selection}),/missing research evidence/)
  const altered=structuredClone(sidecars);altered[releaseTx.hash].certificate.releases.pop()
  await assert.rejects(replay(validators[0],altered),/invalid matching release certificate/)
  await assert.rejects(replay(validators[0],sidecars,{...session,commitmentContract:'wrong-contract'}),/does not match exact executed/)
  for(const [fault,target] of [['missing-body',releaseTx.hash],['missing-proof',finalTip.hash]])
    await assert.rejects(validators[0].request('research-beacon-replay',{session,sidecars,fault,target}),/executed research content unavailable/)
  const results=await Promise.all(validators.map(node=>replay(node,sidecars)))
  const expected=results[0]
  assert.equal(expected.snapshot.tip.hash,finalTip.hash);assert.equal(expected.snapshot.lastRelease.output,recovered.output)
  assert.deepEqual(expected.markers,[['select',selectionHash],['release',releaseHash]])
  assert.match(expected.preview,/^[0-9a-f]{128}$/)
  assert(results.every(result=>JSON.stringify(result)===JSON.stringify(expected)))
  event('All four verified actual finalized release commitment and matching public research preview; VM rejects its injection')
  const cold=add('cold-observer')
  await cold.ready();await cold.request('start')
  await cold.until(async()=>(await cold.request('status')).tip.index===finalTip.index,'cold actual executed beacon history')
  assert.deepEqual(await replay(cold,sidecars),expected)
  await cold.close()
  const restarted=add('cold-observer')
  await restarted.ready();await restarted.request('start')
  assert.deepEqual(await replay(restarted,sidecars),expected)
  event('Cold sync and restart independently replay actual contract state, ancestry, quorum proofs and both commitment sidecars')
  report.deployment=deploy.hash;report.tip=expected.snapshot.tip;report.selectionCommitment=selectionHash;report.releaseCommitment=releaseHash
  report.status='passed'
}catch(error){
  report.error=String(error.stack??error).split('\n').map(line=>line.length>500?line.slice(0,200)+'…':line).join('\n')
  report.diagnostics=network?.nodes.map(n=>({pid:n.child.pid,exit:n.exit,logs:n.logs.split('\n').map(line=>line.length>500?line.slice(0,200)+'…':line).join('\n').slice(-4000)}))
  process.exitCode=1
}finally{
  for(const identity of identities)identity.destroy()
  try{await network?.close()}catch(error){report.status='failed';report.cleanupError=error.message;process.exitCode=1}
}
await mkdir(dirname(output),{recursive:true});await writeFile(output,JSON.stringify(report,null,2)+'\n')
if(report.status!=='passed')console.error(report.error,report.diagnostics)
