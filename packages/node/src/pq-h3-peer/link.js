/** H3 peer application protocol over Swarm's authenticated session gate.
 * No arbitrary HTTP/RPC, no wallet keys or validator authority. Star only
 * discovers/relays encrypted records. Each participant independently executes
 * the complete certified prefix. */
import {verifyH3Transaction} from '@leofcoin/lib/pq-h3-transactions'
import {validatePqH3Genesis} from '@leofcoin/lib/pq-h3-genesis'
import {makeH3PeerProof,verifyH3PeerProof,H3_PEER_PROOF_BYTES} from './validator-auth.js'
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
const SYNC_BATCH=32
const count=b=>{if(b.length!==2)throw Error('Invalid H3 peer height');const n=b[0]*256+b[1];if(n>H3_PEER_MAX_BLOCKS)throw Error('H3 peer height out of bounds');return n}
const validId=x=>typeof x==='string'&&/^pq-peer1:[0-9a-f]{128}$/.test(x)
const sleep=ms=>new Promise(r=>setTimeout(r,ms))
class H3PeerLink {
 #client;#identity;#bus;#listen;#replica;#genesis;#accept;#pending=new Map();#nonces=new Set();#rates=new Map();#busy=false;#closed=false;#validator;#bindings=new Map();#authPending=new Set();#authAt=new Map();#authTimer;#authCursor=0;#signWindow=0;#signCount=0
 constructor(token,{Client,createIdentity,createProvider,replica,genesisBytes,expectedChainId,stars,allowLoopback,acceptTransfers,validator}){
  if(token!==INTERNAL||!replica||replica.chainId!==expectedChainId)throw Error('Verified dedicated H3 replica required')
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
 static async open(options){const p=new H3PeerLink(INTERNAL,options);try{await p.#client.ready;if(p.#validator)p.#authTimer=setInterval(()=>p.#refreshBindings(),400);return p}catch(e){await p.close();throw e}}
 get peerId(){return this.#client.peerId}
 get peers(){return Object.keys(this.#client.connections).filter(validId)}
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
  const previous=this.#rates.get(from)
  // Bounded per-peer and global tracking; unsolicited traffic cannot grow state.
  if(!previous||now-previous.at>=1000){if(!previous&&this.#rates.size>=128)return;this.#rates.set(from,{at:now,n:0})}
  else if(previous.n>=8)return
  this.#rates.get(from).n++
  let r
  try{
   const p=parse(data,MAX_TX)
   if(p.kind===1&&p.body.length===0)r=frame(0x81,pair(await this.#replica.count))
   else if(p.kind===6&&p.body.length===0)r=frame(0x86,widePair(await this.#replica.count))
   else if(p.kind===2&&p.body.length===2||p.kind===7&&p.body.length===8){
    const index=p.kind===2?count(p.body):wideCount(p.body),bytes=await this.#replica.record(index)
    r=bytes?frame(p.kind===2?0x82:0x87,bytes):frame(0xff,Uint8Array.of(1))
   }else if(p.kind===4&&this.#validator&&p.body.length===64){
    if(now-this.#signWindow>=1000){this.#signWindow=now;this.#signCount=0}
    if(++this.#signCount>32)throw Error('Peer proof budget exhausted')
    r=frame(0x84,await makeH3PeerProof(this.#validator.wallet,this.#genesis.chainId,this.peerId,from,p.body))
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
  if(this.#closed||!validId(peerId))throw Error('H3 link unavailable')
  const peer=this.#client.getPeer(peerId);if(!peer?.connected)throw Error('Authenticated H3 peer unavailable')
  const response=parse(await peer.request(request),max)
  if(this.#client.getPeer(peerId)!==peer||response.kind!==kind)throw Error('H3 peer rejected or returned incompatible response')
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
   while(this.#replica.count<end){
    const index=this.#replica.count,raw=await this.#request(peerId,wide?frame(7,widePair(index)):frame(2,pair(index)),H3_PEER_RECORD_MAX,wide?0x87:0x82)
    await this.#replica.append(raw)
    // Keep requests within the recipient's bounded dispatch budget.
    if(this.#replica.count<end)await sleep(150)
   }
   // A partial certified prefix is never reported as fully synchronized.
   return this.#replica.count===total?this.#replica.tip:null
  }finally{this.#busy=false}
 }
 async submitTo(peerId,raw){
  if(!(raw instanceof Uint8Array)||raw.length>MAX_TX)throw Error('Invalid bounded H3 transfer')
  const tx=verifyH3Transaction(this.#genesis,Uint8Array.from(raw)),response=await this.#request(peerId,frame(3,raw),1,0x83)
  if(![1,2].includes(response[0])||response.length!==1)throw Error('Unexpected peer admission receipt')
  return {id:tx.id,queued:true,finalized:false,durable:false}
 }
 async close(){if(this.#closed)return;this.#closed=true;clearInterval(this.#authTimer);this.#bindings.clear();this.#authAt.clear();this.#bus?.unsubscribe('peer:data',this.#listen);this.#pending.clear();this.#nonces.clear();this.#rates.clear();this.#identity.destroy();await this.#client.close()}
}
const INTERNAL=Symbol('explicit H3 peer link')
/** Local composition boundary. Browser and native entry points import the exact
 * Swarm build rather than bundling one another or a legacy wallet. */
export async function openH3PeerLinkWith(options,Client,createIdentity,createProvider){
 return H3PeerLink.open({...options,Client,createIdentity,createProvider})
}
