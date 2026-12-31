import test from 'node:test'
import assert from 'node:assert/strict'
import {mkdtemp,realpath,rm,readFile} from 'node:fs/promises'
import {join} from 'node:path'
import {tmpdir} from 'node:os'
import {setTimeout as delay} from 'node:timers/promises'
import {createServer} from 'node:net'
import {once} from 'node:events'
import {createHash} from 'node:crypto'
import {execFileSync} from 'node:child_process'
import {pathToFileURL} from 'node:url'
import PubSub from '@vandeurenglenn/little-pubsub'
import {ml_dsa87} from '@noble/post-quantum/ml-dsa.js'
import {PqH3Ledger} from '@leofcoin/chain/pq-h3-ledger'
import {PqH3ValidatorJournal} from '@leofcoin/chain/pq-h3-validator-journal'
import {PqH3PrivateConsensus,decodePqH3PrivateWire,H3_IDLE_HEARTBEAT_MS} from '@leofcoin/chain/pq-h3-private-consensus'
import {pqH3Address} from '@leofcoin/lib/pq-h3-address'
import {createPqH3Genesis,encodePqH3Genesis,validatePqH3Genesis} from '@leofcoin/lib/pq-h3-genesis'
import {PQ_H3_NETWORK,PQ_H3_SCHEME,pqH3SignatureContext} from '@leofcoin/lib/pq-h3-profile'
import {verifiedH3TransactionBytes,encodeH3UnsignedTransfer,signH3Transfer} from '@leofcoin/lib/pq-h3-transactions'
import * as C from '@leofcoin/lib/pq-h3-consensus'
import * as A from '@leofcoin/lib/pq-h3-validator-admission'

test('five independent H3 consensus drivers, durable journals and workers join and leave on a certified epoch', {timeout:145000}, async t=>{
 const temp=await realpath(await mkdtemp(join(tmpdir(),'h3-admission-driver-')))
 const walletProvider=process.env.LEOFCOIN_H3_ADMISSION_WALLET_CANDIDATE
 const wallets=walletProvider?Array.from({length:5},(_,i)=>i):undefined
 let realWallets
 if(wallets){const {PqH3Wallet}=await import(pathToFileURL(join(walletProvider,'exports/pq-h3-wallet.js')).href);realWallets=wallets.map(i=>PqH3Wallet.fromSeed(createHash('sha512').update('synthetic-h3-admission-wallet-'+i).digest(),i))}
 const keys=realWallets??Array.from({length:5},(_,i)=>ml_dsa87.keygen(new Uint8Array(32).fill(160+i)))
 const accounts=keys.map(k=>pqH3Address(k.publicKey)),committee=keys.slice(0,4).sort((a,b)=>pqH3Address(a.publicKey)<pqH3Address(b.publicKey)?-1:1)
 const built=createPqH3Genesis({creator:accounts[0],target:'5000',initial:'5000',allocations:accounts.map(address=>({address,amount:'1000'})),committee:committee.map(k=>k.publicKey),dexFactory:false,validatorPolicy:{minimumStake:'100',epochBlocks:4,unbondingEpochs:2,maxCandidates:8}})
 const artifact=encodePqH3Genesis(built),g=validatePqH3Genesis(artifact,built.chainId)
 realWallets?.forEach(w=>w.bindChainId(g.chainId))
 const signers=realWallets??keys.map((key,i)=>({network:PQ_H3_NETWORK,scheme:PQ_H3_SCHEME,chainId:g.chainId,selectedAccount:accounts[i],publicKey:key.publicKey,locked:false,signPreimage:(_purpose,preimage)=>ml_dsa87.sign(preimage,key.secretKey,{context:pqH3SignatureContext(g.chainId)})}))
 const peers=new Map(),resources=[],messages=[],blocked=new Set(),tls=[],previousBus=globalThis.pubsub
 // Optional exact, independently qualified pinned PQ TLS provider: the same
 // test then uses real mutually authenticated loopback TLS sockets.
 const provider=process.env.LEOFCOIN_H3_TLS_CANDIDATE
 if(provider){
  const {default:Client}=await import(pathToFileURL(join(provider,'exports/pq-tls.js')).href)
  const ids=accounts.map((_,i)=>'admission-validator-'+i),identities=[],ports=[]
  for(let i=0;i<5;i++){
   const key=join(temp,'tls-'+i+'.key'),certificate=join(temp,'tls-'+i+'.crt')
   execFileSync(process.env.H3_OPENSSL??'openssl',['req','-x509','-newkey','ML-DSA-87','-noenc','-keyout',key,'-out',certificate,'-days','1','-subj','/CN='+ids[i],'-addext','subjectAltName=DNS:localhost','-addext','basicConstraints=critical,CA:FALSE','-addext','keyUsage=critical,digitalSignature'],{timeout:10000,stdio:'pipe'})
   identities.push({key:await readFile(key),certificate:await readFile(certificate)})
   const socket=createServer();socket.listen(0,'127.0.0.1');await once(socket,'listening');ports.push(socket.address().port);await new Promise(r=>socket.close(r))
  }
  for(let i=0;i<5;i++){
   const bus=new PubSub();globalThis.pubsub=bus
   const client=new Client({network:'e0e759e2-3f0b-4d6b-9bb6-b547f655545b:private-h3-admission',protocolVersion:'h3-admission-fixture',chainId:g.chainId,peerId:ids[i],stars:[],transport:{kind:'pq-tls',pqTls:{identity:identities[i],listen:{host:'127.0.0.1',port:ports[i]},peers:ids.flatMap((id,j)=>i===j?[]:[{peerId:id,host:'127.0.0.1',port:ports[j],servername:'localhost',certificate:identities[j].certificate}])}}})
   tls[i]={client,bus,ids}
   await client.ready
   assert.equal(client.transportSecurity.postQuantum,true)
   bus.subscribe('peer:data',m=>{
    const from=accounts[ids.indexOf(m.from)],to=accounts[i]
    if(!from||m.peer!==client.getPeer(m.from)||!m.peer.transportSecurity.postQuantum||m.peer.transportSecurity.profile!=='native-pinned-pq-tls-v1'||blocked.has(from)||blocked.has(to))return
    const peer=peers.get(to);if(peer)void peer.receive(from,m.data)
   })
  }
  const end=Date.now()+15000
  while(!tls.every(({client})=>Object.keys(client.connections).length===4)&&Date.now()<end)await delay(100)
  assert(tls.every(({client})=>Object.keys(client.connections).length===4),'five pinned PQ TLS nodes did not connect')
  identities.forEach(v=>v.key.fill(0))
 }
 t.after(async()=>{for(const {client} of tls)await client.close();globalThis.pubsub=previousBus;for(const r of resources)await r.driver?.close().catch(()=>{});for(const r of resources){await r.journal?.close().catch(()=>{});await r.ledger?.close().catch(()=>{})}if(realWallets)realWallets.forEach(w=>w.destroy());else keys.forEach(k=>k.secretKey.fill(0));await rm(temp,{recursive:true,force:true})})
 let freshnessHold
 const launch=async(i,reopen=false)=>{
  const r={};resources.push(r)
  r.ledger=await PqH3Ledger[reopen?'open':'create'](join(temp,'ledger-'+i),artifact,g.chainId)
  r.journal=await PqH3ValidatorJournal[reopen?'open':'create'](join(temp,'journal-'+i),artifact,g.chainId,accounts[i],signers[i],r.ledger)
  const adapter={peerAccounts:accounts,async send(to,bytes){
    const from=accounts[i],wire=decodePqH3PrivateWire(g,bytes)
    messages.push({from,to,wire})
    // Deterministic isolated authenticated in-process transport fixture.
    if(!blocked.has(from)&&!blocked.has(to)&&!(to===freshnessHold&&['precommit','commit','tip'].includes(wire.kind))){
      if(provider){const {client,ids}=tls[i],peer=client.getPeer(ids[accounts.indexOf(to)]);assert(peer?.connected&&peer.transportSecurity.postQuantum);await peer.send(bytes)}
      else {const peer=peers.get(to);if(peer)setImmediate(()=>void peer.receive(from,Uint8Array.from(bytes)))}
    }
  }}
  r.driver=await PqH3PrivateConsensus.create(g,signers[i],r.ledger,r.journal,adapter)
  peers.set(accounts[i],r.driver);return r
 }
 const nodes=await Promise.all(accounts.map((_,i)=>launch(i)))
 const poll=async(predicate,timeout=30000)=>{
  const end=Date.now()+timeout
  do{
   const status=await Promise.all(nodes.map(n=>n.driver.status()))
   assert(status.every(s=>!s.fatal),JSON.stringify(status.map(s=>({a:s.account.slice(-8),tip:String(s.tip.index),fatal:s.fatal,round:String(s.round),step:s.step}))))
   if(predicate(status))return status
   await delay(100)
  }while(Date.now()<end)
  assert.fail('Consensus did not make expected progress: '+JSON.stringify((await Promise.all(nodes.map(n=>n.driver.status()))).map(s=>({tip:String(s.tip.index),fatal:s.fatal,round:String(s.round),step:s.step,received:s.received,rejected:s.rejected,pending:s.pending,active:s.validatorActive}))))
 }
 const action=(kind,amount,nonce)=>A.signH3Admission(g,A.encodeH3Admission({kind,account:accounts[4],amount,nonce,timestamp:1}),signers[4])
 const move=async nonce=>verifiedH3TransactionBytes(await signH3Transfer(g,encodeH3UnsignedTransfer({from:accounts[0],recipient:accounts[1],amount:1n,nonce,timestamp:1}),signers[0]))
 assert.equal((await nodes[4].driver.status()).validatorActive,false)
 await assert.rejects(nodes[4].journal.prevoteNil(),/Inactive/)
 for(const n of nodes)n.driver.start()
 await poll(s=>s.every(x=>x.tip.index>=0n))
 const tx=await action('bond',500n,1)
 await nodes[4].driver.submit(verifiedH3TransactionBytes(tx))
 let status=await poll(s=>s.every(x=>x.tip.index>=3n&&x.snapshot.membership.committee.includes(accounts[4])))
 const removed=accounts.slice(0,4).find(a=>!status[0].snapshot.membership.committee.includes(a))
 assert(removed);const removedIndex=accounts.indexOf(removed)
 await assert.rejects(nodes[removedIndex].journal.prevoteNil(),/Inactive/)
 const idleHeight=status[0].tip.index
 // The next-height roster changes at the certified epoch boundary. Old
 // seat cannot attest; freshly admitted seat can attest the actual tip.
 const afterSeat=status[0].snapshot.membership.committee
 for(let i=0;i<nodes.length;i++){
  const tip=status[i].tip
  if(afterSeat.includes(accounts[i]))assert.equal(await nodes[i].driver.attestCurrentTip(tip.index,tip.id,async()=>accounts[i]),accounts[i])
  else await assert.rejects(nodes[i].driver.attestCurrentTip(tip.index,tip.id,async()=>{throw Error('must not sign')}),/Inactive H3 freshness signer/)
 }
 // Well past the stale five-second proposal deadline, but well before the
 // 30-second heartbeat: no unnecessary empty block, then instant tx activation.
 await delay(6500)
 assert((await Promise.all(nodes.map(n=>n.driver.status()))).every(x=>x.tip.index===idleHeight),'idle validators produced early blocks')
 // Hold the entrant's incoming next-height precommits and commit record.
 // It still receives prevote quorum and durably locks; another quorum can
 // certify the newer block. Freshness must refuse the old local tip.
 freshnessHold=accounts[4]
 await nodes[0].driver.submit(await move(1))
 const holdEnd=Date.now()+12000;let locked
 while(Date.now()<holdEnd){const j=await nodes[4].journal.state(),others=await Promise.all(nodes.slice(0,4).map(n=>n.driver.status()));if(j.locked&&others.some(x=>x.tip.index>idleHeight)){locked=j;break}await delay(100)}
 assert(locked,'fixture must achieve newer certificate while held validator retains durable lock')
 const held=await nodes[4].ledger.tip();assert.equal(held.index,idleHeight)
 let signed=false;await assert.rejects(nodes[4].driver.attestCurrentTip(held.index,held.id,async()=>{signed=true}),/not currently attestable/);assert.equal(signed,false)
 freshnessHold=undefined
 await poll(s=>s.every(x=>x.tip.index>idleHeight&&x.snapshot.nonces.some(([a,n])=>a===accounts[0]&&n===1)),12000)
 assert(messages.some(m=>m.from===accounts[4]&&m.wire.kind==='precommit'),'new validator never emitted a precommit')
 // Restart a joined validator using its actual durable proof prefix and journal.
 await nodes[4].driver.close();peers.delete(accounts[4]);nodes[4]=await launch(4,true);nodes[4].driver.start()
 await nodes[0].driver.submit(await move(2))
 await poll(s=>s.every(x=>x.snapshot.nonces.some(([a,n])=>a===accounts[0]&&n===2))&&s[4].validatorActive,15000)
 // Two of the active four cannot certify a new block.
 const active=(await nodes[4].driver.status()).snapshot.membership.committee
 blocked.add(active[0]);blocked.add(active[1])
 await nodes[accounts.indexOf(active[2])].driver.submit(await move(3))
 // Allow in-flight frames to settle, then ensure two isolated seats cannot finalize.
 await delay(1000)
 const frozen=await Promise.all(nodes.map(n=>n.driver.status()))
 await delay(1800)
 const stalled=await Promise.all(nodes.map(n=>n.driver.status()))
 assert(stalled.every((x,i)=>x.tip.index===frozen[i].tip.index))
 blocked.clear()
 await poll(s=>s.every((x,i)=>x.tip.index>stalled[i].tip.index&&x.snapshot.nonces.some(([a,n])=>a===accounts[0]&&n===3)),30000)
 const exit=await action('exit',0n,2);await nodes[4].driver.submit(verifiedH3TransactionBytes(exit))
 status=await poll(s=>s.every(x=>!x.snapshot.membership.committee.includes(accounts[4])),30000)
 assert(status.every(x=>x.snapshot.membership.candidates.find(c=>c.account===accounts[4]).exitRequested))
 await assert.rejects(nodes[4].journal.prevoteNil(),/Inactive/)
 const state=status[0].snapshot.membership,removedAt=state.candidates.find(c=>c.account===accounts[4]).removedAt
 await poll(s=>s.every(x=>x.snapshot.membership.epoch>=removedAt+2n),30000)
 const claim=await action('claim',0n,3);await nodes[4].driver.submit(verifiedH3TransactionBytes(claim))
 status=await poll(s=>s.every(x=>!x.snapshot.membership.candidates.some(c=>c.account===accounts[4])),30000)
 assert(status.every(x=>x.snapshot.snapshot.states[g.addresses.nativeToken].balances[accounts[4]]===1000n))
 // Completed epoch work no longer creates unnecessary empty heartbeat blocks.
 // Observe longer than the old heartbeat, then actual transaction wakes it.
 const afterClaim=status[0].tip.index
 await delay(H3_IDLE_HEARTBEAT_MS+2500)
 assert((await Promise.all(nodes.map(n=>n.driver.status()))).every(x=>x.tip.index===afterClaim),'idle chain emitted unnecessary heartbeat')
 await nodes[0].driver.submit(await move(4))
 const awake=await poll(s=>s.every(x=>x.tip.index>afterClaim&&x.snapshot.nonces.some(([a,n])=>a===accounts[0]&&n===4)),15000)
 assert(awake.every(x=>x.snapshot.snapshot.states[g.addresses.nativeToken].balances[accounts[4]]===1000n))
})
