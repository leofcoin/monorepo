import test from 'node:test'
import assert from 'node:assert/strict'
import {encodeH3PeerBatch,decodeH3PeerBatch,openH3PeerLinkWith} from '../src/pq-h3-peer/link.js'
import {H3_PEER_RECORD_MAX} from '../src/pq-h3-peer/replica.js'
test('bulk peer frames preserve exact records and reject malformed or oversized lengths before execution',()=>{
 const records=[Uint8Array.of(0,255,42),Uint8Array.of(1,2),Uint8Array.of(3)]
 const frame=encodeH3PeerBatch(records)
 assert.deepEqual(decodeH3PeerBatch(frame,3).map(x=>[...x]),records.map(x=>[...x]))
 assert.throws(()=>decodeH3PeerBatch(frame,2),/count/)
 assert.throws(()=>decodeH3PeerBatch(frame.subarray(0,-1),3),/length/)
 assert.throws(()=>decodeH3PeerBatch(Uint8Array.of(0,0,0,0),3),/length/)
 assert.throws(()=>decodeH3PeerBatch(Uint8Array.of(255,255,255,255),3),/length/)
 assert.throws(()=>decodeH3PeerBatch(new Uint8Array(H3_PEER_RECORD_MAX+1),8),/size/)
 assert.throws(()=>encodeH3PeerBatch([new Uint8Array(H3_PEER_RECORD_MAX)]),/batch/)
 assert.throws(()=>encodeH3PeerBatch(Array(9).fill(Uint8Array.of(1))),/batch/)
 assert.throws(()=>encodeH3PeerBatch([new Uint8Array()]),/record/)
})

// An observer may discover actual PQ transport peers early, but the application
// link must not expose any ledger RPC until the complete local replay resolves.
test('deferred observer transport refuses all ledger RPCs before fully verified replica attachment',async t=>{
 const {publicChainId:chainId,publicGenesisBase64}=await import('@leofcoin/lib/pq-h3-public-profile')
 const genesisBytes=Uint8Array.from(Buffer.from(publicGenesisBase64,'base64')),remoteId='pq-peer1:'+'a'.repeat(128),localId='pq-peer1:'+'b'.repeat(128),sent=[]
 const remote={connected:true,send:async(data,id)=>sent.push({data,id})},scope='ML-KEM-1024/ML-DSA-87/HKDF-SHA512/AES-256-GCM/v1'
 let receive,closed=0,destroyed=0,resolveReplica,rejectReplica,reads=0,ready=false
 const previous=globalThis.pubsub;globalThis.pubsub={subscribe:(name,fn)=>{receive=fn},unsubscribe:()=>{receive=undefined}};t.after(()=>{globalThis.pubsub=previous})
 class Client {static securityProtocolVersion=1;constructor(options){this.peerId=options.peerId;this.connections={[remoteId]:remote};this.ready=Promise.resolve()}getPeer(id){return this.connections[id]}async close(){closed++}}
 const createIdentity=()=>({destroy:()=>destroyed++}),createProvider=()=>({suite:scope,peerId:localId})
 const replicaReady=new Promise((resolve,reject)=>{resolveReplica=resolve;rejectReplica=reject}),observed=[]
 const options={genesisBytes,expectedChainId:chainId,stars:['wss://star.example.invalid'],replicaReady,onDiscovery:ids=>observed.push(ids)}
 const opening=openH3PeerLinkWith(options,Client,createIdentity,createProvider).then(link=>{ready=true;return link})
 await new Promise(resolve=>setImmediate(resolve));assert.deepEqual(observed[0],[remoteId]);assert.equal(ready,false)
 const request=async(kind,body=[])=>{const before=sent.length;receive({from:remoteId,peer:remote,id:'request-'+kind,data:Uint8Array.of(72,51,80,49,kind,...body)});await new Promise(resolve=>setImmediate(resolve));assert.equal(sent.length,before+1);return sent.at(-1).data[4]}
 for(const [kind,body] of [[1,[]],[6,[]],[7,Array(8).fill(0)],[8,[...Array(8).fill(0),1]],[3,[1]],[4,Array(64).fill(0)],[9,Array(136).fill(0)]])assert.equal(await request(kind,body),0xff)
 assert.equal(reads,0);assert.equal(ready,false)
 resolveReplica({chainId,closed:false,get count(){reads++;return 17},record:async()=>{reads++;return Uint8Array.of(1)}})
 const link=await opening;assert.equal(ready,true);assert.equal(await request(6),0x86);assert.equal(reads,1);await link.close();assert.equal(closed,1);assert.equal(destroyed,1)
 // A bad cache or wrong-chain result destroys the transport; no caller sees
 // an application-ready link, even if authenticated discovery succeeded.
 const failedReady=new Promise((_,reject)=>{rejectReplica=reject});const failed=openH3PeerLinkWith({...options,replicaReady:failedReady},Client,createIdentity,createProvider);rejectReplica(Error('bad certified cache'));await assert.rejects(failed,/bad certified cache/);assert.equal(closed,2);assert.equal(destroyed,2)
 await assert.rejects(openH3PeerLinkWith({...options,replicaReady:Promise.resolve({chainId:'wrong'})},Client,createIdentity,createProvider),/Verified dedicated/);assert.equal(closed,3);assert.equal(destroyed,3)
 await assert.rejects(openH3PeerLinkWith({...options,replicaReady:Promise.resolve({chainId}),acceptTransfers:true},Client,createIdentity,createProvider),/Verified dedicated/)
})
