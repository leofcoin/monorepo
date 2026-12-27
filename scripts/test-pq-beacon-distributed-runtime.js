/** Actual four private PQ validator research participants, using their own
 * temporary synthetic rows, approval/release reservations, and authenticated
 * point-to-point TLS. Canonical executed commitment gates openings locally.
 * No production beacon, no VM randomness, no actual funds or keys. */
import assert from 'node:assert/strict'
import { mkdir, writeFile,lstat } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { createPqGenesis } from '@leofcoin/lib/pq-genesis'
import { createNativePqRuntimeNetwork } from '../test/helpers/pq-native-runtime-network.js'
import { fixtureIdentity } from '../test/helpers/pq-fixture-identity.js'
import { researchCommitmentContract } from '../packages/chain/test/research/pq-beacon-executed-source.ts'
import { researchSelectionCommitment,researchReleaseCommitment } from '../packages/chain/test/research/pq-beacon-state.ts'
import { PQ_BEACON_RELEASE_SCHEMA,verifyPqBeaconReleaseCertificate } from '../packages/chain/src/consensus/pq-beacon-release.ts'

const args=process.argv.slice(2),usage='Usage: node scripts/test-pq-beacon-distributed-runtime.js [--output path] [--wallet-v8 true|false]'
let output=resolve('node_modules/.cache/pq-beacon-distributed-runtime.json'),walletMode=false
for(let i=0;i<args.length;i+=2){
  if(!args[i+1]||args[i+1].startsWith('--'))throw Error(usage)
  if(args[i]==='--output')output=resolve(args[i+1])
  else if(args[i]==='--wallet-v8'&&['true','false'].includes(args[i+1]))walletMode=args[i+1]==='true'
  else throw Error(usage)
}
const keySource=walletMode?'wallet-v8':'synthetic-fixture-only'
if(walletMode&&!process.env.LEOFCOIN_PQ_WALLET_PACKAGE_DIR)throw Error('Explicit LEOFCOIN_PQ_WALLET_PACKAGE_DIR required for wallet-v8 mode')
const identities=Array.from({length:4},(_,i)=>{const identity=fixtureIdentity('validator-'+i);try{return identity.selectedAccount}finally{identity.destroy()}}),creator=identities[0]
const report={schema:'leofcoin:research-distributed-beacon-runtime:v1',status:'failed',validators:4,custody:keySource,transport:'private PQ TLS with trusted signed leases',beacon:'test-only distributed shares and actual canonical commitments; VM not activated',events:[]}
const same=(a,b)=>JSON.stringify(a)===JSON.stringify(b)
const event=message=>{report.events.push(message);console.log('[PQ distributed beacon]',message)}
let network
try{
  const initial=10n**25n,stakeFunds=10n**23n
  const genesis=await createPqGenesis({creator,target:String(initial),initial:String(initial),
    allocations:identities.map((address,i)=>({address,amount:String(i?stakeFunds:initial-3n*stakeFunds)}))})
  const committee=[...identities].sort()
  network=await createNativePqRuntimeNetwork({leaseAdmission:true,chainId:genesis.chainId})
  const genesisPath=join(network.directory,'pq-genesis.json');await writeFile(genesisPath,JSON.stringify(genesis))
  const add=name=>network.add(name,{LEOFCOIN_PQ_TEST_GENESIS:genesisPath,LEOFCOIN_PQ_TEST_NAME:name==='cold-observer'?'observer':name,LEOFCOIN_PQ_TEST_BEACON_CANONICAL:'1',LEOFCOIN_PQ_TEST_BEACON_DISTRIBUTED:'1',LEOFCOIN_PQ_TEST_WALLET_V8:walletMode?'1':'0'})
  const validators=identities.map((_,i)=>add('validator-'+i))
  await Promise.all(validators.map(n=>n.ready()))
  const started=await Promise.all(validators.map(n=>n.request('start')))
  assert(started.every(n=>n.transportSecurity?.leaseAdmission==='trusted-directory-v1'))
  assert(started.every(n=>n.identityProvider===(walletMode?'wallet-v8':'volatile-pq-fixture')))
  for(const node of validators)await node.until(async()=>(await node.request('status')).peers>=3,'all private validators connected')
  assert.equal(await validators[0].request('participate'),true)
  for(let i=1;i<validators.length;i++){
    assert.equal(await validators[i].request('participate'),false)
    const expected=identities.slice(0,i+1).sort()
    for(const node of validators)await node.until(async()=>JSON.stringify((await node.request('status')).membership)===JSON.stringify(expected),'actual signed validator enrollment')
    assert.equal(await validators[i].request('participate'),true)
    event('Validator '+i+' enrolled through actual signed transactions')
  }
  const base=(await validators[0].request('status')).tip.index
  const commit=async(height,nodes=validators)=>{
    for(const node of nodes)await node.until(async()=>(await node.request('status')).tip.index===height,'commit '+height)
    const tips=await Promise.all(nodes.map(n=>n.request('status')))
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
  const roster=Object.fromEntries(started.map(status=>[status.account,status.routingId]))
  const byMember=address=>validators[identities.indexOf(address)]
  const custody=await Promise.all(validators.map(n=>n.request('research-participant-configure',{session,roster,initialSidecars:{}})))
  assert(custody.every(c=>c.rowStorage==='native-aes-256-gcm-hkdf-sha512-research-v1'&&c.keySource===keySource))
  event(walletMode?'All four actual v8 wallet providers supply chain-bound encrypted row vault keys':'Every research participant uses the authenticated encrypted row vault')
  // Exactly two independent dealers produce and privately deliver rows to
  // each validator, which persists/verifies/signs its own approval. The
  // coordinator receives only public transcript and approval certificates.
  const entries=await Promise.all([committee[0],committee[2]].map(address=>byMember(address).request('research-participant-produce')))
  const selected=entries.map(({dealer,digest})=>({dealer,digest}))
  const selection={kind:'select',epoch:'1',selected,certified:entries.map(({transcript,approvals})=>({transcript,approvals}))}
  assert.equal(await byMember(committee[1]).request('research-participant-probe-early',{peer:committee[0],dealer:1}),true)
  event('Two actual validators distributed private AVSS research rows to independent pinned peers; early opening refused')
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
  assert.equal(await byMember(committee[1]).request('research-participant-probe-early',{peer:committee[0],dealer:1}),true)
  const authorized=await Promise.all(validators.map(n=>n.request('research-participant-authorize',sidecars)))
  assert(authorized.every(a=>same(a,authorized[0])&&a.tip.hash===selectionTip.hash))
  // Fail one actual validator after local finalized selection. Reopen its own
  // fixture directory and require its independent chain replay before opening.
  const victim=committee.slice(0,3).find(a=>a!==creator),victimIndex=identities.indexOf(victim),old=validators[victimIndex]
  const stopped=once(old.child,'exit');old.child.kill('SIGKILL');await stopped
  const replacement=add('validator-'+victimIndex);validators[victimIndex]=replacement
  await replacement.ready();await replacement.request('start')
  await replacement.until(async()=>{const s=await replacement.request('status');return s.tip.hash===selectionTip.hash&&s.peers>=3},'actual research participant restart')
  for(const node of validators)await node.until(async()=>(await node.request('status')).peers>=3,'all private validators reconnect')
  assert.equal(await replacement.request('participate'),true)
  const restoredCustody=await replacement.request('research-participant-configure',{session,roster,initialSidecars:sidecars})
  assert.equal(restoredCustody.rowStorage,'native-aes-256-gcm-hkdf-sha512-research-v1')
  assert.equal(restoredCustody.keySource,keySource)
  await assert.rejects(replacement.request('research-participant-derive',committee.slice(0,2)),/opening not authorized/)
  const resumed=await replacement.request('research-participant-authorize',sidecars);assert.deepEqual(resumed,authorized[0])
  event('A killed actual validator independently replayed canonical selection and reopened its own authenticated encrypted private rows')
  // One different approved participant withholds by going offline. The
  // remaining actual quorum must reconstruct using only available holders
  // and finalize the release without a substitute dealer or fake state.
  const withheld=committee.find(a=>a!==creator&&a!==victim),withheldIndex=identities.indexOf(withheld),offline=validators[withheldIndex]
  const offlineExited=once(offline.child,'exit');offline.child.kill('SIGKILL');await offlineExited
  const signers=committee.filter(a=>a!==withheld),active=signers.map(byMember)
  const derived=await Promise.all(signers.map((address,i)=>byMember(address).request('research-participant-derive',[signers[i],signers[(i+1)%signers.length]])))
  const {context,output:recoveredOutput}=derived[0]
  assert(derived.every(r=>same(r.context,context)&&r.output===recoveredOutput))
  const certificate={schema:PQ_BEACON_RELEASE_SCHEMA,network:context.network,chainId:context.chainId,sessionId:context.sessionId,epoch:'1',round:'1',tau:context.tau,output:recoveredOutput,releases:derived.map(r=>r.release)}
  assert(verifyPqBeaconReleaseCertificate(context,certificate))
  const release={kind:'release',round:'1',output:recoveredOutput,openings:derived[0].openings,certificate}
  event('Three independent validators reconstructed matching output from different holder subsets and signed matching durable release')
  const releaseHash=researchReleaseCommitment(session,'1',context.tau,recoveredOutput)
  const releaseTx=await validators[0].request('research-beacon-commit',{kind:'release',commitment:releaseHash})
  const finalTip=await commit(base+4,active)
  event('Three remaining actual validators finalized release while a fourth withheld')
  const rejoined=add('validator-'+withheldIndex);validators[withheldIndex]=rejoined
  await rejoined.ready();await rejoined.request('start')
  await rejoined.until(async()=>(await rejoined.request('status')).tip.hash===finalTip.hash,'withholding validator catches up to finalized release')
  sidecars[releaseTx.hash]=release
  await assert.rejects(replay(validators[0],{[selectTx.hash]:selection}),/missing research evidence/)
  const altered=structuredClone(sidecars);altered[releaseTx.hash].certificate.releases.pop()
  await assert.rejects(replay(validators[0],altered),/invalid matching release certificate/)
  await assert.rejects(replay(validators[0],sidecars,{...session,commitmentContract:'wrong-contract'}),/does not match exact executed/)
  for(const [fault,target] of [['missing-body',releaseTx.hash],['missing-proof',finalTip.hash]])
    await assert.rejects(validators[0].request('research-beacon-replay',{session,sidecars,fault,target}),/executed research content unavailable/)
  const results=await Promise.all(validators.map(node=>replay(node,sidecars)))
  const expected=results[0]
  assert.equal(expected.snapshot.tip.hash,finalTip.hash);assert.equal(expected.snapshot.lastRelease.output,recoveredOutput)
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
  if(walletMode){
    for(const node of validators)await assert.rejects(lstat(join(node.data,'synthetic-research-beacon-participant','synthetic-vault-master.bin')),error=>error.code==='ENOENT')
    event('Explicit wallet-v8 custody and restart used no adjacent fixture master key file')
  }
  report.deployment=deploy.hash;report.tip=expected.snapshot.tip;report.selectionCommitment=selectionHash;report.releaseCommitment=releaseHash
  report.status='passed'
}catch(error){
  report.error=String(error.stack??error).split('\n').map(line=>line.length>500?line.slice(0,200)+'…':line).join('\n')
  report.diagnostics=network?.nodes.map(n=>({pid:n.child.pid,exit:n.exit,logs:n.logs.split('\n').map(line=>line.length>500?line.slice(0,200)+'…':line).join('\n').slice(-4000)}))
  process.exitCode=1
}finally{
  try{await network?.close()}catch(error){report.status='failed';report.cleanupError=error.message;process.exitCode=1}
}
await mkdir(dirname(output),{recursive:true});await writeFile(output,JSON.stringify(report,null,2)+'\n')
if(report.status!=='passed')console.error(report.error,report.diagnostics)
