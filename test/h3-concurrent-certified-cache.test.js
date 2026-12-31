import test from 'node:test'
import assert from 'node:assert/strict'
import {mkdtemp,rm} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {fileURLToPath} from 'node:url'
import {decodeValue,encodeValue} from '@leofcoin/binary'
import {resolveH3WalletPackageDir} from '@leofcoin/launch-chain/h3-profile'
import {H3PeerReplica} from '../packages/node/src/pq-h3-peer/replica.js'
import {openNativeCertifiedRecordStorage} from '../packages/launch-chain/src/h3-record-store.ts'
import {MemoryH3RecordStorage} from '../packages/node/src/pq-h3-peer/record-storage.js'
import {makeFixture} from '../packages/node/test/pq-h3-peer-fixture.js'
const options=fixture=>({genesisBytes:fixture.genesisBytes,expectedChainId:fixture.chainId,workerURL:fileURLToPath(import.meta.resolve('@leofcoin/workers/machine-worker'))})
test('concurrent native and in-memory observers retain only independently verified alternative quorum certificates for the exact body, restart safely',async t=>{
 const fixture=await makeFixture(await resolveH3WalletPackageDir(''),2,true),root=await mkdtemp(join(tmpdir(),'lfc-cache-collision-')),replicas=[]
 t.after(async()=>{for(const r of replicas)r.close();await rm(root,{recursive:true,force:true})})
 const native=()=>openNativeCertifiedRecordStorage(root),mem=new MemoryH3RecordStorage()
 for(const backend of [native,async()=>mem]){
  const pair=await Promise.all([backend(),backend()]),[a,b]=await Promise.all(pair.map(recordStorage=>H3PeerReplica.open({...options(fixture),recordStorage})));replicas.push(a,b)
  for(let i=0;i<2;i++){
   assert.notDeepEqual(fixture.records[i],fixture.alternateRecords[i])
   const [x,y]=await Promise.all([a.append(fixture.records[i]),b.append(fixture.alternateRecords[i])]);assert.deepEqual(x,y);const persisted=await a.record(i);assert.deepEqual(persisted,await b.record(i));assert([fixture.records[i],fixture.alternateRecords[i]].some(r=>Buffer.from(r).equals(Buffer.from(persisted))))
  }
  assert.deepEqual(await a.snapshot(),await b.snapshot());a.close();b.close()
  const c=await H3PeerReplica.open({...options(fixture),recordStorage:await backend()});replicas.push(c);assert.equal(c.tip.id,fixture.tip);assert.equal(await c.balance(fixture.recipient),20n)
 }
})
test('first durable conflicting body or forged alternative certificate remains immutable and causes replica to fail closed',async t=>{
 const fixture=await makeFixture(await resolveH3WalletPackageDir(''),2,true),replicas=[];t.after(()=>replicas.forEach(r=>r.close()))
 const decoded=decodeValue(fixture.alternateRecords[0],{maxBytes:262144,maxDepth:8,maxNodes:64});decoded[4][decoded[4].length-1]^=1;const forged=encodeValue(decoded,{maxBytes:262144,maxDepth:8,maxNodes:64})
 for(const raw of [forged,fixture.conflictingZero]){const storage=new MemoryH3RecordStorage(),r=await H3PeerReplica.open({...options(fixture),recordStorage:storage});replicas.push(r);await storage.append(0,raw);await assert.rejects(r.append(fixture.records[0]));assert(r.closed);assert.deepEqual(await storage.read(0),raw);if(raw===forged)await assert.rejects(H3PeerReplica.open({...options(fixture),recordStorage:storage}))}
 const storage=new MemoryH3RecordStorage(),r=await H3PeerReplica.open({...options(fixture),recordStorage:storage});replicas.push(r);await r.append(fixture.records[0]);const wrong=decodeValue(fixture.alternateRecords[1],{maxBytes:262144,maxDepth:8,maxNodes:64});wrong[5]=[fixture.next];const mismatched=encodeValue(wrong,{maxBytes:262144,maxDepth:8,maxNodes:64});await storage.append(1,mismatched);await assert.rejects(r.append(fixture.records[1]),/Conflicting certified cache block or transactions/);assert(r.closed);assert.deepEqual(await storage.read(1),mismatched);await assert.rejects(H3PeerReplica.open({...options(fixture),recordStorage:storage}))
})
