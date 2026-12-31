/** H3 peer application protocol over Swarm's authenticated session gate.
 * No arbitrary HTTP/RPC, no wallet keys or validator authority. Star only
 * discovers/relays encrypted records. Each participant independently executes
 * the complete certified prefix. */
import {encodeValue,decodeValue} from '@leofcoin/binary'
import {h3LocalCheckpointRootId,openH3CheckpointRoot,verifyH3CheckpointCertificate,advanceH3CheckpointAnchor,verifyH3CheckpointChunk,encodeH3CheckpointCacheBundle,H3_CHECKPOINT_MAX_PROOF_BYTES} from '@leofcoin/lib/pq-h3-checkpoint'
import {verifyH3Transaction} from '@leofcoin/lib/pq-h3-transactions'
import {validatePqH3Genesis} from '@leofcoin/lib/pq-h3-genesis'
import {makeH3PeerProof,verifyH3PeerProof,H3_PEER_PROOF_BYTES,h3FreshTipChallenge,createH3FreshTipCollector} from './validator-auth.js'
import {H3_QUORUM} from '@leofcoin/lib/pq-h3-consensus'
import {PQ_H3_ID_PREFIX,assertPqH3Id} from '@leofcoin/lib/pq-h3-profile'
import {hexToBytes,bytesToHex} from '@noble/hashes/utils.js'
import {H3_PEER_RECORD_MAX,H3_PEER_MAX_BLOCKS} from './replica.js'
const MAGIC=Uint8Array.of(72,51,80,49) // H3P1
const MAX_TX=16384
const H3_NETWORK='e0e759e2-3f0b-4d6b-9bb6-b547f655545b:research-pqh3-peer'
const H3_VERSION='h3-peer-v1'
const SCOPE='ML-KEM-1024/ML-DSA-87/HKDF-SHA512/AES-256-GCM/v1'
const concat=(...a)=>{const b=new Uint8Array(a.reduce((n,x)=>n+x.length,0));let i=0;for(const x of a){b.set(x,i);i+=x.length}return b}
const frame=(kind,body=new Uint8Array())=>concat(MAGIC,Uint8Array.of(kind),body)
const parse=(raw,max)=>{if(!(raw instanceof Uint8Array)||raw.length<5||raw.length>max+5||!MAGIC.every((v,i)=>v===raw[i]))throw Error('Invalid H3 peer frame');return {kind:raw[4],body:raw.slice(5)}}
const pair=n=>{if(!Number.isSafeInteger(n)||n<0||n>65535)throw Error('Legacy H3 cursor overflow');return Uint8Array.of(n>>8,n&255)}
const widePair=n=>{if(!Number.isSafeInteger(n)||n<0||n>H3_PEER_MAX_BLOCKS)throw Error('Invalid H3 cursor');const b=new Uint8Array(8);new DataView(b.buffer).setBigUint64(0,BigInt(n));return b}
const wideCount=b=>{if(b.length!==8)throw Error('Invalid wide H3 cursor');const n=new DataView(b.buffer,b.byteOffset,b.byteLength).getBigUint64(0);if(n>BigInt(H3_PEER_MAX_BLOCKS))throw Error('H3 cursor outside representable range');return Number(n)}
const SYNC_BATCH=32, RECORDS_PER_FRAME=8
const CHECKPOINT_PROOF_BATCH=8,CHECKPOINT_BUDGET=64*1024*1024,checkpointLimits={maxBytes:H3_PEER_RECORD_MAX,maxDepth:10,maxNodes:256}
const u32=n=>{if(!Number.isSafeInteger(n)||n<0||n>0xffffffff)throw Error('Checkpoint index out of bounds');const b=new Uint8Array(4);new DataView(b.buffer).setUint32(0,n);return b}
const readU32=b=>new DataView(b.buffer,b.byteOffset,b.byteLength).getUint32(0)
const checkpointFrame=v=>encodeValue(v,checkpointLimits)
const checkpointDecode=bytes=>{const value=decodeValue(bytes,checkpointLimits);if(!sameBytes(checkpointFrame(value),bytes))throw Error('Noncanonical checkpoint frame');return value}
const sameBytes=(a,b)=>a.length===b.length&&a.every((v,i)=>v===b[i])
// A wide bounded batch is simply a sequence of uint32 lengths and exact
// certified raw records. No compression, trusted state or new signed bytes.
export const encodeH3PeerBatch=(records)=>{
 const total=records.reduce((n,r)=>{if(!(r instanceof Uint8Array)||!r.length||r.length>H3_PEER_RECORD_MAX)throw Error('Invalid bounded H3 record');return n+4+r.length},0)
 if(!records.length||records.length>RECORDS_PER_FRAME||total>H3_PEER_RECORD_MAX)throw Error('Invalid bounded H3 record batch')
 const out=new Uint8Array(total),view=new DataView(out.buffer);let offset=0
 for(const raw of records){view.setUint32(offset,raw.length);offset+=4;out.set(raw,offset);offset+=raw.length}
 return out
}
export const decodeH3PeerBatch=(body,limit)=>{
 if(!(body instanceof Uint8Array)||!Number.isSafeInteger(limit)||limit<1||limit>RECORDS_PER_FRAME||!body.length||body.length>H3_PEER_RECORD_MAX)throw Error('Invalid H3 record batch size')
 const records=[],view=new DataView(body.buffer,body.byteOffset,body.byteLength);let offset=0
 while(offset<body.length){
  if(records.length>=limit||offset+4>body.length)throw Error('Invalid H3 batch count or length')
  const size=view.getUint32(offset);offset+=4
  if(!size||size>H3_PEER_RECORD_MAX||offset+size>body.length)throw Error('Invalid H3 batch record length')
  records.push(body.subarray(offset,offset+size));offset+=size
 }
 return records
}
const count=b=>{if(b.length!==2)throw Error('Invalid H3 peer height');const n=b[0]*256+b[1];if(n>H3_PEER_MAX_BLOCKS)throw Error('H3 peer height out of bounds');return n}
const validId=x=>typeof x==='string'&&/^pq-peer1:[0-9a-f]{128}$/.test(x)
const sleep=ms=>new Promise(r=>setTimeout(r,ms))
export const H3_FRESH_TIP_TTL_MS=45000
const freshEvidence=new WeakMap()
/** Local brand only; never accepts a remote state assertion or saved proof. */
export function verifiedFreshH3Tip(evidence,replica){
 const now=performance.now(),known=evidence&&freshEvidence.get(evidence),tip=replica?.tip
 return !!known&&known.replica===replica&&!replica.closed&&tip?.id===evidence.id&&tip.index===evidence.index&&evidence.chainId===replica.chainId&&now>=evidence.startedAt&&now<evidence.expiresAt
}

class H3PeerLink {
 #client;#identity;#bus;#listen;#replica;#genesis;#accept;#pending=new Map();#nonces=new Set();#rates=new Map();#busy=false;#closed=false;#validator;#bindings=new Map();#authPending=new Set();#authAt=new Map();#authTimer;#authCursor=0;#signWindow=0;#signCount=0;#batchWindow=0;#batchRecords=0;#freshCursor=0;#freshPending=false;#freshSignWindow=0;#freshSignCount=0;#freshSignPending=0;#freshSignAt=new Map();#checkpointPending=false;#nextCheckpointAttempt=0;#checkpointWindow=0;#checkpointRequests=0
 constructor(token,{Client,createIdentity,createProvider,replica,replicaReady,genesisBytes,expectedChainId,stars,allowLoopback,acceptTransfers,validator}){
  if(token!==INTERNAL||(!replica&&(!replicaReady||validator||acceptTransfers))||(replica&&replicaReady)||replica&&replica.chainId!==expectedChainId)throw Error('Verified dedicated H3 replica required')
  this.#genesis=validatePqH3Genesis(genesisBytes,expectedChainId)
  if(!Array.isArray(stars)||!stars.length||stars.length>3||stars.some(s=>{try{const u=new URL(s);return (u.protocol!=='wss:'&&!(allowLoopback===true&&u.protocol==='ws:'&&['127.0.0.1','localhost'].includes(u.hostname)))||u.username||u.password||u.hash}catch{return true}}))throw Error('Explicit WSS stars required (loopback fixture only exception)')
  if(validator){
   if(!this.#genesis.validatorPolicy||!validator.wallet||validator.wallet.chainId!==expectedChainId||typeof validator.wallet.authorizeValidatorPeer!=='function'||typeof validator.receive!=='function'||typeof validator.submit!=='function')throw Error('Explicit admission-chain validator adapter required')
   this.#validator=validator
  }
  this.#replica=replica;this.#identity=createIdentity()
  const provider=createProvider({identity:this.#identity,allowExperimental:true})
  if(provider.suite!==SCOPE||!validId(provider.peerId)||Client.securityProtocolVersion!==1){this.#identity.destroy();throw Error('Required experimental SPQ boundary unavailable')}
  this.#client=new Client({peerId:provider.peerId,network:H3_NETWORK,protocolVersion:H3_VERSION,chainId:expectedChainId,stars:[...stars],security:Object.freeze({mode:'required-pq',provider:Object.freeze(provider)}),transport:allowLoopback===true?{kinds:['webtransport'],fallback:{enabled:true,order:['circuit'],connectTimeoutMs:500}}:{kinds:['webrtc','webtransport'],fallback:{enabled:true,order:['webrtc','webtransport','circuit'],connectTimeoutMs:1200}},retry:{retries:1,minTimeout:1000,maxTimeout:1000}})
  this.#bus=globalThis.pubsub;this.#accept=acceptTransfers===true
  this.#listen=msg=>{void this.#receive(msg).catch(()=>{})}
  this.#bus.subscribe('peer:data',this.#listen)
 }
 static async open(options){
  const p=new H3PeerLink(INTERNAL,options);let progressTimer
  try{
   if(options.replicaReady){
    // Transport-only startup. A partially replayed replica is never attached,
    // so incoming/outgoing ledger RPCs cannot run during cache verification.
    if(options.onDiscovery){const report=()=>{try{options.onDiscovery(p.peers)}catch{}};report();progressTimer=setInterval(report,500)}
    const [replica]=await Promise.all([options.replicaReady,p.#client.ready])
    if(!replica||replica.closed||replica.chainId!==options.expectedChainId)throw Error('Verified dedicated H3 replica required')
    p.#replica=replica
   }else await p.#client.ready
   if(p.#validator)p.#authTimer=setInterval(()=>p.#refreshBindings(),400)
   options.onDiscovery?.(p.peers)
   return p
  }catch(e){await p.close();throw e}finally{clearInterval(progressTimer)}
 }
 get peerId(){return this.#client.peerId}
 get peers(){return Object.entries(this.#client.connections).filter(([id,peer])=>validId(id)&&peer.connected===true).map(([id])=>id)}
 /** Only current authenticated Swarm connections and fresh challenge proofs.
  * Competing sessions for one wallet are excluded until conflict resolves. */
 #binding(peerId){
  const b=this.#bindings.get(peerId),peer=this.#client.getPeer(peerId)
  if(!b||!peer?.connected||peer!==b.peer||Date.now()>=b.expires){this.#bindings.delete(peerId);return undefined}
  return b
 }
 #uniqueBindings(){
  const accounts=new Map(),duplicates=new Set()
  for(const id of this.#bindings.keys()){
   const b=this.#binding(id);if(!b)continue
   if(accounts.has(b.account))duplicates.add(b.account)
   else accounts.set(b.account,{id,...b})
  }
  for(const a of duplicates)accounts.delete(a)
  return accounts
 }
 authenticatedAccounts(){return [...this.#uniqueBindings().keys()].sort()}
 async sendValidator(account,bytes){
  if(!this.#validator||!(bytes instanceof Uint8Array)||!bytes.length||bytes.length>H3_PEER_RECORD_MAX)throw Error('Invalid H3 validator message')
  const b=this.#uniqueBindings().get(account)
  if(!b)throw Error('No current unique wallet-authenticated connection')
  await b.peer.send(frame(5,bytes))
 }
 #refreshBindings(){
  if(this.#closed)return
  const now=performance.now();for(const [key,value] of this.#rates)if(now-value.at>60000)this.#rates.delete(key)
  const connected=this.peers.slice(0,128)
  for(const id of this.#bindings.keys())this.#binding(id)
  for(const [id] of this.#authAt)if(!connected.includes(id))this.#authAt.delete(id)
  // Rotate through bounded connections, at most eight outstanding challenges.
  for(let i=0;i<connected.length&&this.#authPending.size<8;i++){
   const id=connected[(this.#authCursor+i)%connected.length],b=this.#binding(id),now=Date.now()
   if(this.#authPending.has(id)||now-(this.#authAt.get(id)??0)<3000||b&&b.expires-now>15000)continue
   const peer=this.#client.getPeer(id);if(!peer?.connected)continue
   this.#authAt.set(id,now);this.#authPending.add(id)
   const nonce=crypto.getRandomValues(new Uint8Array(64))
   void this.#request(id,frame(4,nonce),H3_PEER_PROOF_BYTES,0x84).then(raw=>{
    if(this.#closed||this.#client.getPeer(id)!==peer||!peer.connected||Date.now()-now>10000)return
    const account=verifyH3PeerProof(this.#genesis.chainId,id,this.peerId,nonce,raw)
    if(account===this.#validator.wallet.selectedAccount)return
    const preferred=new Set(this.#validator.priorityAccounts?.()??this.#genesis.committee)
    for(const existing of this.#bindings.keys())this.#binding(existing)
    const unknown=[...this.#bindings].filter(([,v])=>!preferred.has(v.account))
    if(!this.#bindings.has(id)){
     if(!preferred.has(account)&&unknown.length>=16)return
     if(this.#bindings.size>=64){
      if(!preferred.has(account)||!unknown.length)return
      this.#bindings.delete(unknown[0][0])
     }
    }
    this.#bindings.set(id,{account,peer,expires:Date.now()+45000})
   }).catch(()=>{}).finally(()=>this.#authPending.delete(id))
  }
  this.#authCursor=(this.#authCursor+8)%Math.max(1,connected.length)
 }
 get scope(){return Object.freeze({network:H3_NETWORK,protocolVersion:H3_VERSION,chainId:this.#genesis.chainId})}
 get queuedTransfers(){return [...this.#pending.values()].map(({tx})=>Object.freeze({id:tx.id,from:tx.from,nonce:tx.nonce}))}
 takeTransfer(id){const item=this.#pending.get(id);if(!item)return undefined;this.#pending.delete(id);this.#nonces.delete(item.key);return item.bytes.slice()}
 async #receive({from,peer,id,data}){
  if(this.#closed||!validId(from)||typeof id!=='string'||id.length>128||this.#client.getPeer(from)!==peer)return
  if(this.#validator&&data instanceof Uint8Array&&data[4]===5&&MAGIC.every((v,i)=>v===data[i])){
   const binding=this.#binding(from)
   if(!binding||this.#uniqueBindings().get(binding.account)?.id!==from||data.length<6||data.length>H3_PEER_RECORD_MAX+5)return
   const now=performance.now(),key='v:'+from,previous=this.#rates.get(key)
   if(!previous||now-previous.at>=1000){if(!previous&&this.#rates.size>=256)return;this.#rates.set(key,{at:now,n:0})}
   else if(previous.n>=32)return
   this.#rates.get(key).n++
   void Promise.resolve(this.#validator.receive(binding.account,data.slice(5))).catch(()=>{})
   return
  }
  const now=performance.now();for(const [key,value] of this.#rates)if(now-value.at>60000)this.#rates.delete(key)
  // Exact freshness frame uses its independent bounded signer budget, never
  // fills the historical sync rate table or blocks wallet/validator auth.
  const freshness=!!this.#validator?.attestCurrentTip&&data instanceof Uint8Array&&data.length===141&&data[4]===9&&MAGIC.every((v,i)=>v===data[i])
  if(!freshness){
   const previous=this.#rates.get(from)
   // Bounded per-peer and global tracking; unsolicited traffic cannot grow state.
   if(!previous||now-previous.at>=1000){if(!previous&&this.#rates.size>=128)return;this.#rates.set(from,{at:now,n:0})}
   else if(previous.n>=8)return
   this.#rates.get(from).n++
  }
  let r
  try{
   // Refuse rather than leave other nodes waiting on a replaying peer. No
   // partial count, record, transaction, or signature can be returned.
   if(!this.#replica||this.#replica.closed)throw Error('Local certified replay incomplete')
   const p=parse(data,MAX_TX)
   if(p.kind===1&&p.body.length===0)r=frame(0x81,pair(await this.#replica.count))
   else if(p.kind===6&&p.body.length===0)r=frame(0x86,widePair(await this.#replica.count))
   else if(p.kind===2&&p.body.length===2||p.kind===7&&p.body.length===8){
    const index=p.kind===2?count(p.body):wideCount(p.body),bytes=await (this.#replica.archivalRecord?this.#replica.archivalRecord(index):this.#replica.record(index))
    r=bytes?frame(p.kind===2?0x82:0x87,bytes):frame(0xff,Uint8Array.of(1))
   }else if(p.kind===8&&p.body.length===9){
    const index=wideCount(p.body.subarray(0,8)),limit=p.body[8]
    if(!limit||limit>RECORDS_PER_FRAME)throw Error('Invalid requested H3 batch size')
    if(now-this.#batchWindow>=1000){this.#batchWindow=now;this.#batchRecords=0}
    if(this.#batchRecords+limit>64)throw Error('H3 batch dispatch budget exhausted')
    this.#batchRecords+=limit
    const count=await this.#replica.count,records=[];let total=0
    for(let i=0;i<limit&&index+i<count;i++){
     const raw=await (this.#replica.archivalRecord?this.#replica.archivalRecord(index+i):this.#replica.record(index+i))
     if(!raw||!(raw instanceof Uint8Array)||!raw.length||raw.length>H3_PEER_RECORD_MAX)throw Error('Missing exact H3 batch record')
     if(total+4+raw.length>H3_PEER_RECORD_MAX)break
     records.push(raw);total+=4+raw.length
    }
    r=records.length?frame(0x88,encodeH3PeerBatch(records)):frame(0xff,Uint8Array.of(1))
   }else if([10,11,12].includes(p.kind)&&h3LocalCheckpointRootId(this.#genesis)){
    const bundle=this.#replica.checkpointForPeer?.();if(!bundle)throw Error('Checkpoint artifact unavailable')
    if(now-this.#checkpointWindow>=1000){this.#checkpointWindow=now;this.#checkpointRequests=0}if(++this.#checkpointRequests>16)throw Error('Checkpoint dispatch budget exhausted')
    if(p.kind===10&&p.body.length===0)r=frame(0x8a,checkpointFrame(['h3-checkpoint-offer:v1',bundle.root,bundle.proof.height,bundle.proof.id,bundle.proofs.length,bundle.chunks.length,bundle.proof.state.byteLength]))
    else if(p.kind===11&&p.body.length===69||p.kind===12&&p.body.length===68){
     if(bytesToHex(p.body.subarray(0,64))!==bundle.proof.id)throw Error('Checkpoint generation changed')
     const index=readU32(p.body.subarray(64,68));if(p.kind===11){const limit=p.body[68];if(!limit||limit>CHECKPOINT_PROOF_BATCH||index>=bundle.proofs.length)throw Error('Invalid checkpoint proof range');let selected=[];for(const value of bundle.proofs.slice(index,index+limit)){if(selected.reduce((n,x)=>n+x.length,0)+value.length>H3_PEER_RECORD_MAX-1024)break;selected.push(value)}if(!selected.length)throw Error('Checkpoint proof range unavailable');r=frame(0x8b,checkpointFrame(selected))}
     else {const chunk=bundle.chunks[index];if(!chunk)throw Error('Checkpoint chunk unavailable');r=frame(0x8c,checkpointFrame(chunk))}
    }else throw Error('Invalid checkpoint request')
   }else if(p.kind===4&&this.#validator&&p.body.length===64){
    if(now-this.#signWindow>=1000){this.#signWindow=now;this.#signCount=0}
    if(++this.#signCount>32)throw Error('Peer proof budget exhausted')
    r=frame(0x84,await makeH3PeerProof(this.#validator.wallet,this.#genesis.chainId,this.peerId,from,p.body))
   }else if(p.kind===9&&this.#validator?.attestCurrentTip&&p.body.length===136){
    // Freshness calls serialize with consensus and access a durable journal;
    // never allow an unbounded queue or starve regular validator peer auth.
    if(this.#freshSignPending>=2)throw Error('H3 freshness signer busy')
    if(now-this.#freshSignWindow>=1000){this.#freshSignWindow=now;this.#freshSignCount=0}
    for(const [id,at] of this.#freshSignAt)if(now-at>=1000||!this.#client.getPeer(id)?.connected)this.#freshSignAt.delete(id)
    const previous=this.#freshSignAt.get(from)
    if(previous!==undefined&&now-previous<1000||previous===undefined&&this.#freshSignAt.size>=128||this.#freshSignCount>=16)throw Error('H3 freshness request budget exhausted')
    this.#freshSignAt.set(from,now);this.#freshSignCount++
    const index=BigInt(wideCount(p.body.subarray(0,8))),id=PQ_H3_ID_PREFIX+'block:'+bytesToHex(p.body.subarray(8,72)),nonce=p.body.subarray(72)
    const challenge=h3FreshTipChallenge(this.#genesis.chainId,index,id,nonce)
    this.#freshSignPending++
    try{const proof=await this.#validator.attestCurrentTip(index,id,()=>makeH3PeerProof(this.#validator.wallet,this.#genesis.chainId,this.peerId,from,challenge));r=frame(0x89,proof)}finally{this.#freshSignPending--}
   }else if(p.kind===3&&this.#validator){
    const tx=verifyH3Transaction(this.#genesis,p.body)
    const result=await this.#validator.submit(p.body)
    if(result!==tx.id)throw Error('Unexpected H3 transaction admission')
    r=frame(0x83,Uint8Array.of(1))
   }else if(p.kind===3&&this.#accept){
    const tx=verifyH3Transaction(this.#genesis,p.body),key=tx.from+':'+tx.nonce
    if(this.#pending.has(tx.id))r=frame(0x83,Uint8Array.of(2))
    else if(this.#replica.hasCommitted(tx.id)||tx.nonce<=this.#replica.nonce(tx.from)||this.#pending.size>=32||this.#nonces.has(key))r=frame(0xff,Uint8Array.of(2))
    else {this.#pending.set(tx.id,{tx,key,bytes:p.body});this.#nonces.add(key);r=frame(0x83,Uint8Array.of(1))}
   }else r=frame(0xff,Uint8Array.of(3))
  }catch{r=frame(0xff,Uint8Array.of(3))}
  if(!this.#closed&&this.#client.getPeer(from)===peer)await peer.send(r,id)
 }
 async #request(peerId,request,max,kind){
  if(this.#closed||!this.#replica||this.#replica.closed||!validId(peerId))throw Error('H3 link unavailable')
  const peer=this.#client.getPeer(peerId);if(!peer?.connected)throw Error('Authenticated H3 peer unavailable')
  const response=parse(await peer.request(request),max)
  if(this.#client.getPeer(peerId)!==peer)throw Error('H3 peer rejected or returned incompatible response')
  if(response.kind!==kind)throw Error('H3 peer rejected or returned incompatible response')
  return response.body
 }
 async syncFrom(peerId){
  if(this.#busy)throw Error('H3 sync already active')
  this.#busy=true
  try{
   let wide=true,total
   try{total=wideCount(await this.#request(peerId,frame(6),8,0x86))}
   catch{
    // Compatible discovery for unupgraded peers, without truncating any
    // widened cursor or accepting a shorter local history.
    wide=false;total=count(await this.#request(peerId,frame(1),2,0x81))
   }
   if(total<this.#replica.count)throw Error('Peer advertises shorter prefix')
   const end=Math.min(total,this.#replica.count+SYNC_BATCH)
   let bulk=wide
   while(this.#replica.count<end){
    const index=this.#replica.count,limit=Math.min(RECORDS_PER_FRAME,end-index)
    let body
    if(bulk)try{body=await this.#request(peerId,frame(8,concat(widePair(index),Uint8Array.of(limit))),H3_PEER_RECORD_MAX,0x88)}catch{bulk=false}
    // Older wide-cursor peers, or a single maximum-size record, still work
    // via the independently verified bounded single-record messages.
    if(body){for(const raw of decodeH3PeerBatch(body,limit))await this.#replica.append(raw)}
    else{const raw=await this.#request(peerId,wide?frame(7,widePair(index)):frame(2,pair(index)),H3_PEER_RECORD_MAX,wide?0x87:0x82);await this.#replica.append(raw)}
    if(this.#replica.count<end)await sleep(150)
   }
   // Checkpoint transfer is opportunistic and never blocks ordinary sync or
   // freshness/transaction progress. Unupgraded peers simply refuse it.
   if(this.#replica.count===total&&h3LocalCheckpointRootId(this.#genesis)&&typeof this.#replica.saveCheckpoint==='function'&&performance.now()>=this.#nextCheckpointAttempt&&!this.#checkpointPending){this.#nextCheckpointAttempt=performance.now()+60000;void this.fetchCheckpoint(peerId).catch(()=>{})}
   // A partial certified prefix is never reported as fully synchronized.
   return this.#replica.count===total?this.#replica.tip:null
  }finally{this.#busy=false}
 }
 /** Fully verify each bounded checkpoint proof and chunk before caching.
  * This is never a new-node fast bootstrap: an existing exact local record
  * and independently configured root are required. No central endpoint. */
 async fetchCheckpoint(peerId){
  const pin=h3LocalCheckpointRootId(this.#genesis);if(!pin||this.#checkpointPending||!this.#replica?.tip||typeof this.#replica.saveCheckpoint!=='function')return false
  this.#checkpointPending=true
  try{
   const offer=checkpointDecode(await this.#request(peerId,frame(10),H3_PEER_RECORD_MAX,0x8a))
   if(!Array.isArray(offer)||offer.length!==7||offer[0]!=='h3-checkpoint-offer:v1'||typeof offer[2]!=='bigint'||offer[2]<0n||offer[2]>this.#replica.tip.index||typeof offer[3]!=='string'||!/^[0-9a-f]{128}$/.test(offer[3])||!Number.isSafeInteger(offer[4])||offer[4]<1||offer[4]>8192||!Number.isSafeInteger(offer[5])||offer[5]<1||!Number.isSafeInteger(offer[6])||offer[6]<1||offer[6]>CHECKPOINT_BUDGET)throw Error('Invalid bounded checkpoint offer')
   const [,root,height,id,proofCount,chunkCount,byteLength]=offer
   if(height<=(this.#replica.savedCheckpointHeight??-1n))return false
   let anchor=openH3CheckpointRoot(this.#genesis,root,pin),proof,total=0;const proofs=[],chunks=[],idBytes=hexToBytes(id)
   while(proofs.length<proofCount){
    if(this.#closed)return false
    const count=Math.min(CHECKPOINT_PROOF_BATCH,proofCount-proofs.length),batch=checkpointDecode(await this.#request(peerId,frame(11,concat(idBytes,u32(proofs.length),Uint8Array.of(count))),H3_PEER_RECORD_MAX,0x8b))
    if(!Array.isArray(batch)||!batch.length||batch.length>count)throw Error('Invalid checkpoint proof batch')
    for(const wire of batch){if(!(wire instanceof Uint8Array)||!wire.length||wire.length>H3_CHECKPOINT_MAX_PROOF_BYTES||(total+=wire.length)>CHECKPOINT_BUDGET)throw Error('Checkpoint proof budget exhausted');proof=verifyH3CheckpointCertificate(anchor,wire);proofs.push(wire);if(proofs.length<proofCount){if(!proof.boundary)throw Error('Unexpected non-boundary checkpoint');anchor=advanceH3CheckpointAnchor(anchor,proof)}}
    await sleep(160)
   }
   if(proof?.id!==id||proof.height!==height||proof.state.byteLength!==byteLength||proof.state.count!==chunkCount)throw Error('Checkpoint offered scope mismatch')
   for(let index=0;index<chunkCount;index++){
    if(this.#closed)return false
    const chunk=checkpointDecode(await this.#request(peerId,frame(12,concat(idBytes,u32(index))),H3_PEER_RECORD_MAX,0x8c));if(chunk?.index!==index)throw Error('Checkpoint chunk index mismatch');verifyH3CheckpointChunk(proof.state,chunk);chunks.push(chunk);await sleep(160)
   }
   return await this.#replica.saveCheckpoint(encodeH3CheckpointCacheBundle({root,proofs,chunks}))
  }finally{this.#checkpointPending=false}
 }
 /** Fresh live evidence from the exact next-height certified roster. Bound
  * concurrent challenges; rotate across connections without requiring IDs. */
 async attestFreshTip(){
  if(this.#closed||this.#freshPending||this.#busy||!this.#replica||this.#replica.closed)return undefined
  const tip=this.#replica.tip,startedAt=performance.now();if(!tip||typeof this.#replica.proofContextAt!=='function')return undefined
  const roster=this.#replica.proofContextAt(tip.index+1n),committee=new Set(roster.committee)
  if(committee.size<H3_QUORUM)return undefined
  const peers=this.peers;if(peers.length<H3_QUORUM)return undefined
  const selected=Array.from({length:Math.min(16,peers.length)},(_,i)=>peers[(this.#freshCursor+i)%peers.length]);this.#freshCursor=(this.#freshCursor+selected.length)%peers.length
  this.#freshPending=true
  try{
   const collector=createH3FreshTipCollector(this.#genesis.chainId,tip.index,tip.id,this.peerId,roster.committee);let done=false,timer,finish
   const result=new Promise(resolve=>{finish=resolve;timer=setTimeout(()=>{done=true;resolve(undefined)},8000)})
   let remaining=selected.length
   for(const peerId of selected)void(async()=>{
    try{
     const peer=this.#client.getPeer(peerId),nonce=crypto.getRandomValues(new Uint8Array(64))
     const proof=await this.#request(peerId,frame(9,concat(widePair(Number(tip.index)),hexToBytes(assertPqH3Id(tip.id,'block').slice(-128)),nonce)),H3_PEER_PROOF_BYTES,0x89)
     if(done||this.#closed||this.#client.getPeer(peerId)!==peer||!peer?.connected||this.#replica.tip?.id!==tip.id)return
     if(collector.accept(peerId,nonce,proof)){done=true;clearTimeout(timer);const evidence=Object.freeze({chainId:this.#genesis.chainId,index:tip.index,id:tip.id,startedAt,expiresAt:startedAt+H3_FRESH_TIP_TTL_MS,accounts:Object.freeze(collector.accounts())});freshEvidence.set(evidence,{replica:this.#replica});finish(evidence)}
    }catch{}finally{if(--remaining===0&&!done){done=true;clearTimeout(timer);finish(undefined)}}
   })()
   return await result
  }finally{this.#freshPending=false}
 }
 async submitTo(peerId,raw){
  if(!(raw instanceof Uint8Array)||raw.length>MAX_TX)throw Error('Invalid bounded H3 transfer')
  const tx=verifyH3Transaction(this.#genesis,Uint8Array.from(raw)),response=await this.#request(peerId,frame(3,raw),1,0x83)
  if(![1,2].includes(response[0])||response.length!==1)throw Error('Unexpected peer admission receipt')
  return {id:tx.id,queued:true,finalized:false,durable:false}
 }
 async close(){if(this.#closed)return;this.#closed=true;clearInterval(this.#authTimer);this.#bus?.unsubscribe('peer:data',this.#listen);this.#bindings.clear();this.#authAt.clear();this.#pending.clear();this.#nonces.clear();this.#rates.clear();this.#freshSignAt.clear();try{await this.#client.close()}finally{this.#identity.destroy()}}
}
const INTERNAL=Symbol('explicit H3 peer link')
/** Local composition boundary. Browser and native entry points import the exact
 * Swarm build rather than bundling one another or a legacy wallet. */
export async function openH3PeerLinkWith(options,Client,createIdentity,createProvider){
 return H3PeerLink.open({...options,Client,createIdentity,createProvider})
}
