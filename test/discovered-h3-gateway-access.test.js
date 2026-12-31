import test from 'node:test'
import assert from 'node:assert/strict'
import {randomBytes} from 'node:crypto'
import {execFileSync,spawn} from 'node:child_process'
import {createInterface} from 'node:readline'
import {once} from 'node:events'
import {mkdtemp,writeFile,rm,realpath} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join,resolve} from 'node:path'
import {pathToFileURL,fileURLToPath} from 'node:url'
import PubSub from '@vandeurenglenn/little-pubsub'
import {H3PeerReplica} from '../packages/node/src/pq-h3-peer/replica.js'
import {openNativeCertifiedRecordStorage} from '../packages/launch-chain/src/h3-record-store.ts'
import {openH3PeerLink} from '../packages/node/src/pq-h3-peer/link-native.js'
import {verifiedFreshH3Tip} from '../packages/node/src/pq-h3-peer/link.js'
import {H3_QUORUM} from '@leofcoin/lib/pq-h3-consensus'
import {setTimeout as delay} from 'node:timers/promises'
import Server from '@netpeer/swarm/server'
import {createPqH3Genesis,encodePqH3Genesis,validatePqH3Genesis} from '@leofcoin/lib/pq-h3-genesis'
import {encodeH3UnsignedTransfer,signH3Transfer,verifiedH3TransferBytes} from '@leofcoin/lib/pq-h3-transactions'
import {encodeH3UnsignedGatewayAccess,signH3GatewayAccess,verifiedH3GatewayAccessBytes} from '@leofcoin/lib/pq-h3-gateway-access'

import {resolveH3WalletPackageDir} from '@leofcoin/launch-chain/h3-profile'
const override=process.env.LEOFCOIN_H3_ADMISSION_WALLET_CANDIDATE
const walletDir=await resolveH3WalletPackageDir(override??'')
test('real H3 validators activate gateway contract at the certified boundary, grant/revoke and replay after process restart',{skip:!walletDir,timeout:140000},async t=>{
 const temp=await realpath(await mkdtemp(join(tmpdir(),'h3-discovered-'))),wallets=[],children=[]
 let star
 t.after(async()=>{for(const child of children){if(child.exitCode!==null||child.signalCode!==null)continue;const done=once(child,'exit');child.kill();const timer=setTimeout(()=>child.kill('SIGKILL'),3000);await done;clearTimeout(timer)}await star?.close();wallets.forEach(x=>x.destroy());await rm(temp,{recursive:true,force:true})})
 const {PqH3Wallet}=await import(pathToFileURL(join(walletDir,'exports/pq-h3-wallet.js')).href)
 for(let i=0;i<5;i++){const seed=randomBytes(64);wallets.push(PqH3Wallet.fromSeed(seed,0));seed.fill(0)}
 const initial=wallets.slice(0,4).sort((a,b)=>a.selectedAccount<b.selectedAccount?-1:1)
 const g0=createPqH3Genesis({creator:initial[0].selectedAccount,target:'5000',initial:'5000',allocations:wallets.map(w=>({address:w.selectedAccount,amount:'1000'})),committee:initial.map(w=>w.publicKey),dexFactory:false,gatewayPolicy:'wallet-gateway-access:v1',validatorPolicy:{minimumStake:'100',epochBlocks:4,unbondingEpochs:2,maxCandidates:8}})
 const artifact=encodePqH3Genesis(g0),g=validatePqH3Genesis(artifact,g0.chainId),genesisFile=join(temp,'genesis.bin')
 await writeFile(genesisFile,artifact,{mode:0o600});wallets.forEach(w=>w.bindChainId(g.chainId))
 star=new Server(0);await star.ready
 const stars=['ws://127.0.0.1:'+star.address().port],configs=[]
 for(let i=0;i<5;i++){
  const w=wallets[i],password='synthetic operator password '+i,passwordFile=join(temp,i+'.password'),walletProfileFile=join(temp,i+'.wallet.json')
  await writeFile(passwordFile,password,{mode:0o600});await writeFile(walletProfileFile,JSON.stringify(await w.exportProfile(password)),{mode:0o600})
  const cfg={schema:'leofcoin:h3-discovered-validator:v1',genesisFile,expectedChainId:g.chainId,account:w.selectedAccount,walletProfileFile,passwordFile,dataRoot:join(temp,'lfc-h3-discovered-'+w.selectedAccount),stars,allowLoopback:true,minimumTip:null}
  const cfgPath=join(temp,i+'.json');await writeFile(cfgPath,JSON.stringify(cfg),{mode:0o600});configs.push(cfgPath)
 }
 const script=resolve('packages/launch-chain/exports/cli.js'),env={...process.env};delete env.LEOFCOIN_PQ_H3_WALLET_PACKAGE_DIR;if(override)env.LEOFCOIN_PQ_H3_WALLET_PACKAGE_DIR=walletDir
 for(const path of configs){const result=execFileSync(process.execPath,[script,'validator','--operator-config',path,'--initialize'],{env,encoding:'utf8',timeout:15000});assert(result.includes('"type":"initialized"'))}
 async function launch(path){
  const child=spawn(process.execPath,[script,'validator','--operator-config',path],{env,stdio:['pipe','pipe','pipe']});children.push(child);let errors='',lines=[]
  child.stderr.on('data',d=>errors=(errors+d).slice(-2000))
  const reader=createInterface({input:child.stdout});reader.on('line',line=>{try{lines.push(JSON.parse(line))}catch{}})
  const next=async(type,timeout=20000)=>{const end=Date.now()+timeout;while(Date.now()<end){const i=lines.findIndex(x=>x.type===type||x.type==='command-error');if(i>=0){const x=lines.splice(i,1)[0];if(x.type==='command-error')throw Error(x.message);return x}if(child.exitCode!==null)throw Error('operator exited '+errors);await delay(100)}throw Error('Operator response timeout '+type+' '+errors)}
  const ready=await next('ready')
  return {child,ready,call:async(cmd,type)=>{child.stdin.write(cmd+'\n');return next(type)}}
 }
 const nodes=await Promise.all(configs.slice(0,4).map(launch))
 const poll=async(predicate,label,timeout=40000)=>{const end=Date.now()+timeout;let s;do{s=await Promise.all(nodes.map(n=>n.call('status','status')));assert(s.every(x=>!x.fatal),JSON.stringify(s.map(x=>x.fatal)));if(predicate(s))return s;await delay(200)}while(Date.now()<end);assert.fail(label+': '+JSON.stringify(s.map(x=>({account:x.account,connected:x.connected,tip:x.tip,active:x.validatorActive,fatal:x.fatal}))))}
 await poll(s=>s.every(x=>x.connected.length===3&&Number(x.tip.index)>=0),'initial network')
 nodes.push(await launch(configs[4]))
 await poll(s=>s.every(x=>x.connected.length===4&&Number(x.tip.index)>=0),'new wallet discovered')
 const candidate=wallets[4],client=wallets[0]
 const register=await signH3GatewayAccess(g,encodeH3UnsignedGatewayAccess({from:candidate.selectedAccount,kind:'register',client:null,expiresAt:100n,nonce:1,timestamp:1}),candidate),tx=join(temp,'register.bin')
 await writeFile(tx,verifiedH3GatewayAccessBytes(register),{mode:0o600})
 const before=await poll(s=>s.every(x=>Number(x.tip.index)===0),'pre-activation certified state')
 assert(before.every(x=>x.gatewayAccess===undefined),'historic state must not contain gateway field')
 await assert.rejects(nodes[4].call('submit '+tx,'admitted'),/not active/)
 const transfer=await signH3Transfer(g,encodeH3UnsignedTransfer({from:client.selectedAccount,recipient:wallets[1].selectedAccount,amount:1n,nonce:1,timestamp:1}),client),transferFile=join(temp,'transfer.bin')
 await writeFile(transferFile,verifiedH3TransferBytes(transfer),{mode:0o600});await nodes[0].call('submit '+transferFile,'admitted')
 await poll(s=>s.every(x=>Number(x.tip.index)>=1),'activation boundary predecessor')
 assert.equal((await nodes[4].call('submit '+tx,'admitted')).id,register.id)
 await poll(s=>s.every(x=>x.gatewayAccess?.registrations.some(r=>r.owner===candidate.selectedAccount)),'gateway independently registered')
 const grant=await signH3GatewayAccess(g,encodeH3UnsignedGatewayAccess({from:candidate.selectedAccount,kind:'grant',client:client.selectedAccount,expiresAt:80n,nonce:2,timestamp:1}),candidate),grantFile=join(temp,'grant.bin')
 await writeFile(grantFile,verifiedH3GatewayAccessBytes(grant),{mode:0o600});await nodes[4].call('submit '+grantFile,'admitted')
 const granted=await poll(s=>s.every(x=>x.gatewayAccess?.registrations.some(r=>r.owner===candidate.selectedAccount&&r.grants.some(g=>g.client===client.selectedAccount))),'certified grant')
 assert(granted.every(x=>x.balances[candidate.selectedAccount]==='1000'),'gateway actions must remain fee-free')
 // The entire synthetic history deliberately has an old signed block clock.
 // Live quorum evidence is independent of historical wall timestamps.
 const previousBus=globalThis.pubsub,cachePath=join(temp,'observer-certified-cache');globalThis.pubsub=new PubSub();let replica,link,cachedCount=0
 try{
  replica=await H3PeerReplica.open({genesisBytes:artifact,expectedChainId:g.chainId,workerURL:fileURLToPath(import.meta.resolve('@leofcoin/workers/machine-worker')),recordStorage:await openNativeCertifiedRecordStorage(cachePath)})
  link=await openH3PeerLink({replica,genesisBytes:artifact,expectedChainId:g.chainId,stars,allowLoopback:true})
  const end=Date.now()+25000;let evidence
  while(Date.now()<end){for(const id of link.peers.slice(0,5))try{await link.syncFrom(id)}catch{};evidence=await link.attestFreshTip();if(evidence)break;await delay(200)}
  assert(evidence&&verifiedFreshH3Tip(evidence,replica));assert.equal(evidence.expiresAt-evidence.startedAt,45000);assert(!verifiedFreshH3Tip(evidence,{chainId:replica.chainId,tip:replica.tip}));assert.equal(evidence.accounts.length,H3_QUORUM);assert(evidence.accounts.every(a=>initial.some(w=>w.selectedAccount===a)))
  const snapshot=await replica.snapshot();cachedCount=replica.count;assert(Date.now()-snapshot.snapshot.lastBlock.timestamp>120000);assert(snapshot.gatewayAccess.registrations.some(r=>r.owner===candidate.selectedAccount&&r.grants.some(v=>v.client===client.selectedAccount)))
 }finally{await link?.close();replica?.close();globalThis.pubsub=previousBus}

 const unauthorized=await signH3GatewayAccess(g,encodeH3UnsignedGatewayAccess({from:wallets[1].selectedAccount,kind:'grant',client:client.selectedAccount,expiresAt:80n,nonce:1,timestamp:1}),wallets[1]),unauthorizedFile=join(temp,'unauthorized.bin')
 await writeFile(unauthorizedFile,verifiedH3GatewayAccessBytes(unauthorized),{mode:0o600});await assert.rejects(nodes[4].call('submit '+unauthorizedFile,'admitted'),/registration/)
 const revoke=await signH3GatewayAccess(g,encodeH3UnsignedGatewayAccess({from:candidate.selectedAccount,kind:'revoke',client:client.selectedAccount,expiresAt:null,nonce:3,timestamp:1}),candidate),revokeFile=join(temp,'revoke.bin')
 await writeFile(revokeFile,verifiedH3GatewayAccessBytes(revoke),{mode:0o600});await nodes[4].call('submit '+revokeFile,'admitted')
 const revoked=await poll(s=>s.every(x=>x.gatewayAccess?.registrations.some(r=>r.owner===candidate.selectedAccount&&r.grants.length===0)),'certified revoke')
 // Existing observers locally verify their immutable durable prefix before
 // opening the network. The live link then fetches/appends ONLY the suffix.
 let resumed,liveLink;const storage=await openNativeCertifiedRecordStorage(cachePath),reads=[],writes=[];globalThis.pubsub=new PubSub()
 try{
  const start=performance.now(),loggedStorage={...storage,read:async i=>{reads.push(i);return storage.read(i)},append:async(i,...args)=>{writes.push(i);return storage.append(i,...args)}}
  resumed=await H3PeerReplica.open({genesisBytes:artifact,expectedChainId:g.chainId,workerURL:fileURLToPath(import.meta.resolve('@leofcoin/workers/machine-worker')),recordStorage:loggedStorage});const replayMs=Math.round(performance.now()-start)
  assert.equal(resumed.count,cachedCount);assert.deepEqual(reads,Array.from({length:cachedCount},(_,i)=>i));assert.deepEqual(writes,[])
  liveLink=await openH3PeerLink({replica:resumed,genesisBytes:artifact,expectedChainId:g.chainId,stars,allowLoopback:true});const begin=performance.now(),end=Date.now()+25000
  while(Date.now()<end){for(const id of liveLink.peers.slice(0,5))try{await liveLink.syncFrom(id)}catch{};if(resumed.count>cachedCount&&resumed.gatewayState()?.registry.registrations.some(r=>r.owner===candidate.selectedAccount&&r.grants.length===0))break;await delay(200)}
  assert(resumed.count>cachedCount);assert(resumed.gatewayState()?.registry.registrations.some(r=>r.owner===candidate.selectedAccount&&r.grants.length===0));assert.deepEqual(writes,Array.from({length:resumed.count-cachedCount},(_,i)=>cachedCount+i));console.log(JSON.stringify({localCachedRecords:cachedCount,localReplayMs:replayMs,networkSuffixRecords:writes.length,firstNetworkAppend:writes[0],networkResumeMs:Math.round(performance.now()-begin)}))
 }finally{await liveLink?.close();resumed?.close();globalThis.pubsub=previousBus}

 const oldPeer=nodes[4].ready.peerId,stopped=once(nodes[4].child,'exit');nodes[4].child.kill('SIGKILL');await stopped
 nodes[4]=await launch(configs[4]);assert.notEqual(nodes[4].ready.peerId,oldPeer)
 const restarted=await poll(s=>s.every(x=>x.gatewayAccess?.registrations.some(r=>r.owner===candidate.selectedAccount&&r.grants.length===0))&&s[4].connected.length===4,'revoked registry recovered')
 assert.deepEqual(restarted[4].gatewayAccess,revoked[4].gatewayAccess)
 for(const node of nodes)node.child.stdin.write('stop\n')
})
