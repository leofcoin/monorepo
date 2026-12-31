import test from 'node:test'
import assert from 'node:assert/strict'
import {mkdtemp,rm,realpath,writeFile} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {fileURLToPath,pathToFileURL} from 'node:url'
import BinaryWorker from '@leofcoin/workers/binary-worker'
import {createHash} from 'node:crypto'
import {fork} from 'node:child_process'
import {once} from 'node:events'
import {setTimeout as delay} from 'node:timers/promises'
import Server from '@netpeer/swarm/server'
import {ml_dsa87} from '@noble/post-quantum/ml-dsa.js'
import {encodeValue} from '@leofcoin/binary'
import {pqH3Address} from '@leofcoin/lib/pq-h3-address'
import {PQ_H3_NETWORK,PQ_H3_SCHEME,pqH3SignatureContext} from '@leofcoin/lib/pq-h3-profile'
import {createPqH3Genesis,encodePqH3Genesis,validatePqH3Genesis} from '@leofcoin/lib/pq-h3-genesis'
import {initializeH3Membership,h3MembershipRoster,advanceH3Membership} from '@leofcoin/lib/pq-h3-validator-admission'
import * as C from '@leofcoin/lib/pq-h3-consensus'
import * as P from '@leofcoin/lib/pq-h3-checkpoint'
import {PqH3Ledger,encodeH3LedgerRecord} from '@leofcoin/chain/pq-h3-ledger'
import {H3PeerReplica} from '../../../node/src/pq-h3-peer/replica.js'
import {MemoryH3RecordStorage} from '../../../node/src/pq-h3-peer/record-storage.js'
import {openNativeCertifiedRecordStorage} from '../../../launch-chain/src/h3-record-store.ts'
import {PqH3ValidatorJournal} from '@leofcoin/chain/pq-h3-validator-journal'
import {H3CheckpointCoordinator} from '@leofcoin/chain/pq-h3-checkpoint-coordinator'
test('actual four independent Machine ledgers derive same state; checkpoint signing reserves and retries exact durable bytes',{timeout:60000},async t=>{
 const walletDir=process.env.LEOFCOIN_H3_CHECKPOINT_WALLET_CANDIDATE,Wallet=walletDir?(await import(pathToFileURL(join(walletDir,'exports/index.js')).href)).PqWallet:undefined
 const keys=Array.from({length:4},(_,i)=>{if(Wallet){const wallet=Wallet.fromSeed(createHash('sha512').update('synthetic-checkpoint-journal-'+i).digest(),i);return {wallet,publicKey:wallet.publicKey,account:wallet.selectedAccount}}const k=ml_dsa87.keygen(createHash('sha256').update('synthetic-checkpoint-journal-'+i).digest());return {...k,account:pqH3Address(k.publicKey)}}).sort((a,b)=>a.account<b.account?-1:1)
 const definition=createPqH3Genesis({creator:keys[0].account,target:'800',initial:'800',allocations:keys.map(k=>({address:k.account,amount:'200'})),committee:keys.map(k=>k.publicKey),validatorPolicy:{minimumStake:'10',epochBlocks:2,unbondingEpochs:2,maxCandidates:8}}),bytes=encodePqH3Genesis(definition),g=validatePqH3Genesis(bytes,definition.chainId)
 for(const k of keys)k.wallet?.bindChainId(g.chainId)
 const signer=k=>({network:PQ_H3_NETWORK,scheme:PQ_H3_SCHEME,chainId:g.chainId,selectedAccount:k.account,locked:false,publicKey:k.publicKey,signPreimage:(purpose,preimage,validator)=>k.wallet?k.wallet.signPreimage(purpose,preimage,validator):ml_dsa87.sign(preimage,k.secretKey,{context:pqH3SignatureContext(g.chainId)})})
 const temp=await realpath(await mkdtemp(join(tmpdir(),'h3-checkpoint-journal-'))),nodes=[]
 t.after(async()=>{for(const n of nodes){try{await n.journal?.close()}catch{};try{await n.ledger?.close()}catch{}}keys.forEach(k=>k.wallet?k.wallet.destroy():k.secretKey.fill(0));await rm(temp,{recursive:true,force:true})})
 for(let i=0;i<4;i++){const key=keys[i],ledgerRoot=join(temp,'ledger-'+i),journalRoot=join(temp,'journal-'+i),ledger=await PqH3Ledger.create(ledgerRoot,bytes,g.chainId),journal=await PqH3ValidatorJournal.create(journalRoot,bytes,g.chainId,key.account,signer(key),ledger);nodes.push({key,ledgerRoot,journalRoot,ledger,journal})}
 let membership=initializeH3Membership(g),parent=null
 async function record(){const index=parent?parent.block.index+1n:0n,round=0n,context=h3MembershipRoster(g,membership,index),producer=keys.find(k=>k.account===C.h3DesignatedProposer(context,index,round)),header={index,previousHash:parent?.block.id??'0x0',timestamp:Number(index)+1,producer:producer.account,transactionIds:[]},block=await C.signH3Block(context,C.encodeH3UnsignedBlock(context,header),parent,[],signer(producer)),scope={index,round,blockId:block.id},votes=await Promise.all(context.committee.slice(0,3).map(async account=>C.h3VoteBytes(await C.signH3Vote(context,'precommit',C.encodeH3UnsignedVote(context,'precommit',scope,account),scope,signer(keys.find(k=>k.account===account))))));parent=C.createH3Certificate(context,block,round,votes);membership=advanceH3Membership(g,membership,index);const body={block:C.h3BlockBytes(block),round,certificate:C.h3CertificateBytes(parent),transactions:[]};await Promise.all(nodes.map(n=>n.ledger.commit(body)));return block}
 await record();await record();for(const n of nodes)n.anchor=await n.ledger.checkpointReplayAnchor();assert.equal(new Set(nodes.map(n=>n.anchor.id)).size,1)
 await record();const target=await record(),n=nodes[0]
 await n.journal.close();let called=0;n.journal=await PqH3ValidatorJournal.open(n.journalRoot,bytes,g.chainId,n.key.account,{...signer(n.key),signPreimage(purpose){assert.equal(purpose,'checkpoint');called++;throw Error('interrupted synthetic checkpoint signer')}},n.ledger)
 await assert.rejects(n.journal.signCheckpoint(n.anchor),/interrupted/);assert.equal(called,1);await n.journal.close();n.journal=await PqH3ValidatorJournal.open(n.journalRoot,bytes,g.chainId,n.key.account,signer(n.key),n.ledger)
 const votes=await Promise.all(nodes.map(n=>n.journal.signCheckpoint(n.anchor)));assert(votes.every(v=>v.descriptor.blockId===target.id&&v.descriptor.state.root===votes[0].descriptor.state.root));assert.deepEqual((await n.journal.signCheckpoint(n.anchor)).signature,votes[0].signature)
 const rawCertificate=P.encodeH3CheckpointCertificate(n.anchor,votes[0].descriptor,votes.slice(0,3).map(v=>v.signature)),certificate=P.verifyH3CheckpointCertificate(n.anchor,rawCertificate)
 assert.equal(certificate.height,3n);assert.equal(certificate.boundary,true)
 const assembled=new Uint8Array(certificate.state.byteLength);for(let i=0;i<certificate.state.count;i++)assembled.set(P.verifyH3CheckpointChunk(certificate.state,votes[0].chunks.chunk(i)),i*P.H3_CHECKPOINT_CHUNK_BYTES)
 assert.deepEqual(assembled,encodeValue(await n.ledger.snapshot(),{maxBytes:64*1024*1024,maxDepth:32,maxNodes:2000000}))
 const root=P.h3CheckpointRootBytes(n.anchor),roots=[]
 assert.throws(()=>P.openH3CheckpointRoot(g,root,'0'.repeat(128)),/pin mismatch/)
 async function start(pin){const previous=process.env.LEOFCOIN_H3_SYNTHETIC_CHECKPOINT_ROOT;let worker
  try{if(pin)process.env.LEOFCOIN_H3_SYNTHETIC_CHECKPOINT_ROOT=pin;else delete process.env.LEOFCOIN_H3_SYNTHETIC_CHECKPOINT_ROOT;worker=await new BinaryWorker(fileURLToPath(import.meta.resolve('@leofcoin/workers/machine-worker')))}finally{if(previous===undefined)delete process.env.LEOFCOIN_H3_SYNTHETIC_CHECKPOINT_ROOT;else process.env.LEOFCOIN_H3_SYNTHETIC_CHECKPOINT_ROOT=previous}
  roots.push(worker);let seq=0,pending;worker.onmessage(m=>{if(pending?.id!==m.id)return;const p=pending;pending=null;clearTimeout(p.timer);m.type==='response'?p.resolve(m.value):p.reject(Error(m.message??'Unexpected worker message'))})
  const request=(type,input)=>new Promise((resolve,reject)=>{const id=String(++seq),timer=setTimeout(()=>reject(Error('worker timeout '+type)),12000);pending={id,timer,resolve,reject};worker.postMessage({id,type,input})});await request('initH3',{genesis:bytes,expectedChainId:g.chainId});return request
 }
 t.after(()=>roots.forEach(w=>w.terminate()))
 const noPin=await start();await assert.rejects(noPin('beginH3CheckpointImport',{root}),/not activated/)
 const wrong=await start('0'.repeat(128));await assert.rejects(wrong('beginH3CheckpointImport',{root}),/pin mismatch/)
 const corrupt=await start(n.anchor.id);await corrupt('beginH3CheckpointImport',{root});await corrupt('advanceH3CheckpointImport',{certificate:rawCertificate});const first=votes[0].chunks.chunk(0);first.bytes[0]^=1;await assert.rejects(corrupt('appendH3CheckpointChunk',{chunk:first}),/proof/)
 const restore=await start(n.anchor.id);assert.equal(await restore('beginH3CheckpointImport',{root}),true);assert.equal((await restore('advanceH3CheckpointImport',{certificate:rawCertificate})).id,certificate.id)
 for(let i=0;i<certificate.state.count;i++)assert.equal(await restore('appendH3CheckpointChunk',{chunk:votes[0].chunks.chunk(i)}),i+1)
 assert.deepEqual(await restore('restoreH3Checkpoint',{record:await n.ledger.record(3n)}),{id:target.id,index:3n,restored:true});assert.deepEqual(encodeValue(await restore('snapshotH3')),assembled)
 const cache=await openNativeCertifiedRecordStorage(join(temp,'replica-records')),workerURL=fileURLToPath(import.meta.resolve('@leofcoin/workers/machine-worker')),replicas=[]
 t.after(()=>replicas.forEach(r=>r.close()))
 const oldEnv=process.env.LEOFCOIN_H3_SYNTHETIC_CHECKPOINT_ROOT;process.env.LEOFCOIN_H3_SYNTHETIC_CHECKPOINT_ROOT=n.anchor.id
 t.after(()=>{if(oldEnv===undefined)delete process.env.LEOFCOIN_H3_SYNTHETIC_CHECKPOINT_ROOT;else process.env.LEOFCOIN_H3_SYNTHETIC_CHECKPOINT_ROOT=oldEnv})
 for(let i=0;i<4;i++)await cache.append(i,encodeH3LedgerRecord(g,await n.ledger.record(BigInt(i))))
 const local=await H3PeerReplica.open({genesisBytes:bytes,expectedChainId:g.chainId,workerURL,recordStorage:cache});replicas.push(local)
 const artifact=P.encodeH3CheckpointCacheBundle({root,proofs:[rawCertificate],chunks:Array.from({length:certificate.state.count},(_,i)=>votes[0].chunks.chunk(i))})
 assert.equal(await local.saveCheckpoint(artifact),true);local.close();assert.equal(await n.ledger.saveCheckpoint(artifact),true)
 const resumed=await H3PeerReplica.open({genesisBytes:bytes,expectedChainId:g.chainId,workerURL,recordStorage:cache});replicas.push(resumed);assert.equal(resumed.checkpointHeight,3);assert.equal(resumed.count,4);assert.deepEqual(encodeValue(await resumed.snapshot()),assembled);assert.equal(await resumed.record(0),undefined);assert.deepEqual(await resumed.archivalRecord(0),await cache.read(0));const history=await resumed.checkpointHistory();assert.equal(history.rows.length,4);assert.equal(history.rows[0].proofSource,'checkpoint-ancestry');assert.deepEqual(history.rows[0].signers,[]);assert.equal(history.rows[3].proofSource,'quorum')
 // Genuine separate native PQ peer processes transfer bounded sidecar proof
 // and chunks. Recipient had independently verified complete local history,
 // then automatically saves and uses it on restart.
 const wire=x=>Buffer.from(x).toString('base64'),fixture=join(temp,'peer-fixture.json'),records=[]
 for(let i=0;i<4;i++)records.push(wire(await cache.read(i)))
 const fixtureJson=JSON.stringify({genesisBytes:wire(bytes),chainId:g.chainId,records,checkpoint:wire(artifact),checkpointRootId:n.anchor.id,checkpointRootHeight:Number(n.anchor.height),creator:keys[0].account,recipient:keys[1].account,nativeToken:g.addresses.nativeToken})
 await writeFile(fixture,fixtureJson,{mode:0o600});if(process.env.LEOFCOIN_H3_CHECKPOINT_BROWSER_FIXTURE_OUTPUT)await writeFile(process.env.LEOFCOIN_H3_CHECKPOINT_BROWSER_FIXTURE_OUTPUT,fixtureJson,{flag:'wx',mode:0o600})
 const star=new Server(0);await star.ready;const children=[]
 t.after(async()=>{for(const child of children){if(child.exitCode!==null||child.signalCode!==null)continue;const exited=once(child,'exit');child.kill('SIGTERM');const force=setTimeout(()=>child.kill('SIGKILL'),3000);try{await exited}finally{clearTimeout(force)}}await star.close()})
 async function peer(seed){const child=fork(new URL('../../../node/scripts/fixtures/pq-h3-peer-child.mjs',import.meta.url),[],{env:{...process.env,H3_PEER_FIXTURE:fixture,H3_PEER_STAR:'ws://127.0.0.1:'+star.address().port,H3_PEER_SEED:seed?'1':'0'},stdio:['ignore','pipe','pipe','ipc']});children.push(child);child.stdout.resume();let errors='',id=0;child.stderr.on('data',d=>errors=(errors+d).slice(-2000));const tasks=new Map(),ready=new Promise((resolve,reject)=>{child.on('message',m=>{if(m.ready)resolve(m.peerId);else if(tasks.has(m.id)){const p=tasks.get(m.id);tasks.delete(m.id);m.error?p.reject(Error(m.error)):p.resolve(m.result)}});child.on('exit',c=>{reject(Error('checkpoint peer exited '+c+' '+errors));for(const p of tasks.values())p.reject(Error('checkpoint peer exited'))})});return {id:await ready,call:(op,args={})=>new Promise((resolve,reject)=>{const n=++id;tasks.set(n,{resolve,reject});child.send({id:n,op,...args})})}}
 const server=await peer(true),client=await peer(false)
 for(let i=0;i<50;i++){if((await client.call('peers')).includes(server.id))break;if(i===49)throw Error('Checkpoint PQ peer unavailable');await delay(200)}
 assert.equal((await client.call('sync',{peer:server.id})).id,target.id)
 let saved=false;for(let i=0;i<50;i++){if((await client.call('checkpoint-status')).saved==='3'){saved=true;break}await delay(200)}assert(saved,'PQ peer did not acquire checkpoint')
 assert.deepEqual(await client.call('checkpoint-restart'),{saved:'3',restored:3,id:target.id})
 const bad=new MemoryH3RecordStorage();for(let i=0;i<4;i++)await bad.append(i,await cache.read(i));const altered=Uint8Array.from(artifact);altered[altered.length-1]^=1;await bad.writeCheckpoint(altered,{height:3,id:certificate.id})
 const fallback=await H3PeerReplica.open({genesisBytes:bytes,expectedChainId:g.chainId,workerURL,recordStorage:bad});replicas.push(fallback);assert.equal(fallback.checkpointHeight,-1);assert.deepEqual(encodeValue(await fallback.snapshot()),assembled)
 await n.journal.close();await n.ledger.close();n.ledger=await PqH3Ledger.open(n.ledgerRoot,bytes,g.chainId);n.journal=await PqH3ValidatorJournal.open(n.journalRoot,bytes,g.chainId,n.key.account,signer(n.key),n.ledger);assert.deepEqual((await n.journal.signCheckpoint(n.anchor)).signature,votes[0].signature);assert.equal((await n.ledger.recoveryCheckpointParent()).block.id,target.id)
 const sent=[],coordinators=[];for(const node of nodes){await node.ledger.saveCheckpoint(artifact);coordinators.push(await H3CheckpointCoordinator.create(g,node.ledger,node.journal,{accounts:()=>keys.map(k=>k.account),send:async(to,wire)=>{sent.push({from:node.key.account,to,wire})}},1n))}
 t.after(()=>coordinators.forEach(c=>c.close()))
 await record();await resumed.append(encodeH3LedgerRecord(g,await n.ledger.record(4n)));assert.deepEqual(encodeValue(await resumed.snapshot()),encodeValue(await n.ledger.snapshot()));await restore('applyH3',await n.ledger.record(4n));assert.deepEqual(encodeValue(await restore('snapshotH3')),encodeValue(await n.ledger.snapshot()));await assert.rejects(n.journal.signCheckpoint(n.anchor),/roster|epoch/)
 await Promise.all(coordinators.map(c=>c.finalized()));assert.equal(sent.length,0,'no checkpoint sidecar before epoch boundary')
 await record();await Promise.all(coordinators.map(c=>c.finalized()));assert(sent.length>=12)
 const malformed=Uint8Array.from(sent[0].wire);malformed[malformed.length-1]^=1;await assert.rejects(coordinators[keys.findIndex(k=>k.account===sent[0].to)].receive(sent[0].from,malformed),/signature/)
 while(sent.length){const msg=sent.shift();await coordinators[keys.findIndex(k=>k.account===msg.to)].receive(msg.from,msg.wire)}
 assert(nodes.every(node=>node.ledger.checkpointForPeer().proof.height===5n&&node.ledger.checkpointForPeer().proofs.length===2),'ordinary validator coordinator did not collect successive certified sidecar')
 // Simulate each validator missing all sidecar work at the next epoch end;
 // normal v1 finality advances past it. Historical preparation recovers in
 // a separate worker from already certified checkpoint, signs exact state,
 // and catches up without resetting, rewinding or blocking the live journal.
 await record();await record();await record() // tip8, missed epoch-final7
 await Promise.all(coordinators.map(c=>c.gossip()))
 let recovered=false;for(let i=0;i<100;i++){while(sent.length){const msg=sent.shift();await coordinators[keys.findIndex(k=>k.account===msg.to)].receive(msg.from,msg.wire)}if(nodes.every(node=>node.ledger.checkpointForPeer().proof.height===7n)){recovered=true;break}await Promise.all(coordinators.map(c=>c.gossip()));await delay(100)}
 assert(recovered,'missed epoch checkpoint was not recovered from independent historical worker');assert(nodes.every(node=>node.ledger.checkpointForPeer().proofs.length===3));assert(nodes.every(node=>node.ledger.checkpointForPeer().proof.height===7n))

})
