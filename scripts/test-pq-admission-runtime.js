/** Private synthetic four-validator research only. No public admission or
 * automated production policy. Bootstrap remains explicitly pinned. */
import assert from 'node:assert/strict'
import { mkdir, writeFile } from 'node:fs/promises'
import { dirname,join,resolve } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { createPqGenesis } from '@leofcoin/lib/pq-genesis'
import { CHAIN_APP_ID,PQ_FINALITY_PROTOCOL_VERSION } from '../packages/chain/src/constants.ts'
import { createNativePqRuntimeNetwork } from '../test/helpers/pq-native-runtime-network.js'
import { fixtureIdentity } from '../test/helpers/pq-fixture-identity.js'
import { researchAdmissionContract,verifyResearchAdmissionBinding } from '../packages/chain/test/research/pq-admission-executed-source.ts'

const args=process.argv.slice(2)
if(args.length&&!(args.length===2&&args[0]==='--output'&&args[1]))throw Error('Usage: node scripts/test-pq-admission-runtime.js [--output path]')
const output=resolve(args[1]??'node_modules/.cache/pq-admission-runtime.json')
const identities=Array.from({length:4},(_,i)=>fixtureIdentity('validator-'+i)),creator=identities[0].selectedAccount
const accounts=identities.map(i=>i.selectedAccount),roster=[...accounts].sort()
const admissionAccounts=Object.fromEntries(accounts.map((a,i)=>['validator-'+i,a]))
const report={schema:'leofcoin:research-executed-private-admission:v1',status:'failed',validators:4,scope:'test-only fixed roster; explicit manual verified policy activation; no public network',events:[]}
const event=message=>{console.log('[PQ admission]',message);report.events.push(message)}
let network
try{
  const initial=10n**25n,stakeFunds=10n**23n
  const genesis=await createPqGenesis({creator,target:String(initial),initial:String(initial),
    allocations:accounts.map((address,i)=>({address,amount:String(i?stakeFunds:initial-3n*stakeFunds)}))})
  const scope={network:CHAIN_APP_ID+':pq',protocolVersion:PQ_FINALITY_PROTOCOL_VERSION,chainId:genesis.chainId}
  network=await createNativePqRuntimeNetwork({leaseAdmission:true,chainId:genesis.chainId,admissionAccounts})
  const bindings=accounts.map((_,i)=>network.admission['validator-'+i])
  assert.equal(new Set(bindings.map(b=>b.routingId)).size,4)
  const {binding,routingId}=bindings[0],now=Math.floor(Date.now()/1000)
  assert.equal((await verifyResearchAdmissionBinding(scope,accounts[0],routingId,binding,now)).account,accounts[0])
  await assert.rejects(verifyResearchAdmissionBinding(scope,accounts[1],routingId,binding,now),/routing proof does not authorize/)
  await assert.rejects(verifyResearchAdmissionBinding(scope,accounts[0],bindings[1].routingId,binding,now),/Untrusted PQ discovery identity/)
  await assert.rejects(verifyResearchAdmissionBinding({...scope,chainId:'lfc:'+'0'.repeat(64)},accounts[0],routingId,binding,now),/another chain namespace/)
  const bad={...binding,proof:(binding.proof[0]==='A'?'B':'A')+binding.proof.slice(1)}
  await assert.rejects(verifyResearchAdmissionBinding(scope,accounts[0],routingId,bad,now),/routing proof does not authorize/)
  await assert.rejects(verifyResearchAdmissionBinding(scope,accounts[0],routingId,binding,now+601),/Expired PQ discovery lease/)
  event('Exact signed lease and independent routing consent verified; copied lease with wrong wallet, route, chain, proof or expiry rejected')
  const genesisPath=join(network.directory,'pq-genesis.json');await writeFile(genesisPath,JSON.stringify(genesis))
  const add=name=>network.add(name,{LEOFCOIN_PQ_TEST_GENESIS:genesisPath,LEOFCOIN_PQ_TEST_NAME:name==='cold-observer'?'observer':name,LEOFCOIN_PQ_TEST_ADMISSION:'1'})
  const validators=accounts.map((_,i)=>add('validator-'+i))
  await Promise.all(validators.map(n=>n.ready()))
  const started=await Promise.all(validators.map(n=>n.request('start')))
  assert(started.every(n=>n.transportSecurity?.leaseAdmission==='trusted-directory-v1'))
  for(let i=0;i<4;i++)assert.equal(started[i].routingId,bindings[i].routingId)
  for(const node of validators)await node.until(async()=>(await node.request('status')).peers>=3,'all private validators connected')
  assert.equal(await validators[0].request('participate'),true)
  for(let i=1;i<validators.length;i++){
    assert.equal(await validators[i].request('participate'),false)
    const expected=accounts.slice(0,i+1).sort()
    for(const node of validators)await node.until(async()=>JSON.stringify((await node.request('status')).membership)===JSON.stringify(expected),'actual signed validator enrollment')
    assert.equal(await validators[i].request('participate'),true)
  }
  event('Four actual private validators enrolled and connected over native PQ TLS')
  const base=(await validators[0].request('status')).tip.index
  const commit=async height=>{
    for(const node of validators)await node.until(async()=>(await node.request('status')).tip.index===height,'commit '+height)
    const tips=await Promise.all(validators.map(n=>n.request('status')))
    assert.equal(new Set(tips.map(t=>t.tip.hash)).size,1)
    assert(tips.every(t=>JSON.stringify(t.membership)===JSON.stringify(roster)))
    return tips[0].tip
  }
  await commit(base)
  await validators[0].request('research-admission-approve');await commit(base+1)
  const deployed=await validators[0].request('research-admission-deploy');await commit(base+2)
  assert.equal(deployed.address,await (await researchAdmissionContract(creator,roster)).hash())
  const replay=(node,sidecars,fault,target)=>node.request('research-admission-replay',{sidecars,...(fault?{fault,target}:{})})
  const empty=await replay(validators[0],{})
  assert.deepEqual(empty.active,[])
  await assert.rejects(replay(validators[0],{unfinalized:binding}),/lacks executed marker/)
  const sidecars={}
  let tip
  for(let i=0;i<4;i++){
    const tx=await validators[i].request('research-admission-register',{binding:bindings[i].binding})
    tip=await commit(base+3+i);sidecars[tx.hash]=bindings[i].binding
    assert.equal((await replay(validators[0],sidecars)).active.length,i+1)
  }
  const snapshots=await Promise.all(validators.map(node=>replay(node,sidecars)))
  for(const snapshot of snapshots){assert.deepEqual(snapshot,snapshots[0]);assert.equal(snapshot.tip.hash,tip.hash);assert.equal(snapshot.active.length,4)}
  const firstHash=Object.keys(sidecars)[0]
  const missing={...sidecars};delete missing[firstHash]
  await assert.rejects(replay(validators[0],missing),/missing executed admission binding/)
  await assert.rejects(replay(validators[0],{...sidecars,[firstHash]:bindings[1].binding}),/commitment mismatch/)
  await assert.rejects(replay(validators[0],sidecars,'missing-body',firstHash),/content unavailable/)
  await assert.rejects(replay(validators[0],sidecars,'missing-proof',tip.hash),/content unavailable/)
  event('Four wallet-authenticated canonical registrations and exact executed registry state agreed by all validators; missing/foreign evidence and missing finality rejected')
  const cold=add('cold-observer')
  await cold.ready();await cold.request('start')
  await cold.until(async()=>(await cold.request('status')).tip.index===tip.index,'cold executed admission history')
  assert.deepEqual(await replay(cold,sidecars),snapshots[0])
  await cold.close()
  const restarted=add('cold-observer')
  await restarted.ready();await restarted.request('start')
  assert.deepEqual(await replay(restarted,sidecars),snapshots[0])
  await restarted.close()
  event('Cold sync and restart independently verified exact executed registrations')
  // Only test validators 0-2 switch policy; validator 3 deliberately remains
  // on the fixture bootstrap so refusal of its still-valid signed lease is
  // observable, rather than a cooperating shutdown.
  for(const node of validators.slice(0,3)){
    assert.deepEqual(await node.request('research-admission-activate',{sidecars}),snapshots[0])
    assert((await node.request('research-admission-connections')).includes(bindings[3].routingId))
  }
  await validators[3].request('research-admission-revoke')
  const revokedTip=await commit(base+7)
  const after=await Promise.all(validators.map(n=>replay(n,sidecars)))
  assert(after.every(r=>JSON.stringify(r)===JSON.stringify(after[0])))
  assert.equal(after[0].tip.hash,revokedTip.hash);assert.equal(after[0].active.length,3)
  assert(!after[0].active.some(p=>p.route===bindings[3].routingId))
  for(const node of validators.slice(0,3))assert.deepEqual(await node.request('research-admission-activate',{sidecars}),after[0])
  for(const node of validators.slice(0,3))await node.until(async()=>{
    const connected=await node.request('research-admission-connections')
    return connected.length===2&&!connected.includes(bindings[3].routingId)
  },'live session revoked by verified admission policy')
  for(let i=0;i<3;i++){
    assert.equal(await validators[i].request('research-admission-reconnect',{routingId:bindings[3].routingId}),true)
    assert.equal(await validators[3].request('research-admission-reconnect',{routingId:bindings[i].routingId}),true)
  }
  await sleep(2200)
  for(const node of validators.slice(0,3)){
    const connected=await node.request('research-admission-connections')
    assert.equal(connected.length,2);assert(!connected.includes(bindings[3].routingId))
    assert.equal((await node.request('status')).transportSecurity.leaseAdmission,'trusted-directory-v1')
  }
  event('Finalized wallet revocation independently verified; explicit policy refresh closed actual live sessions and refused reconnect despite still-valid pinned lease')
  // The target remains running and has the finalized block. A private cold
  // observer can replay via that fixture bootstrap. This is not a public policy.
  const finalObserver=add('cold-observer')
  await finalObserver.ready();await finalObserver.request('start')
  await finalObserver.until(async()=>(await finalObserver.request('status')).tip.index===revokedTip.index,'observer finalized revocation replay')
  assert.deepEqual(await replay(finalObserver,sidecars),after[0])
  event('Restarted observer independently replays finalized revocation')
  await assert.rejects(validators[0].request('research-admission-activate',{sidecars,fault:'missing-proof',target:revokedTip.hash}),/content unavailable/)
  await validators[0].until(async()=>(await validators[0].request('research-admission-connections')).length===0,'failed verified refresh closes sessions')
  event('An unreadable finalized proof during explicit policy refresh fails closed, without returning to bootstrap')
  report.tip=after[0].tip;report.active=after[0].active.length;report.status='passed'
}catch(error){
  report.error=String(error.stack??error).split('\n').map(line=>line.length>500?line.slice(0,200)+'…':line).join('\n')
  report.diagnostics=network?.nodes.map(n=>({pid:n.child.pid,exit:n.exit,logs:n.logs.split('\n').map(line=>line.length>500?line.slice(0,200)+'…':line).join('\n').slice(-4000)}))
  process.exitCode=1
}finally{
  for(const i of identities)i.destroy()
  try{await network?.close()}catch(error){report.status='failed';report.cleanupError=error.message;process.exitCode=1}
}
await mkdir(dirname(output),{recursive:true});await writeFile(output,JSON.stringify(report,null,2)+'\n')
if(report.status!=='passed')console.error(report.error,report.diagnostics)
