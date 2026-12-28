/** H3 peer application protocol over Swarm's authenticated session gate.
 * No arbitrary HTTP/RPC, no wallet keys or validator authority. Star only
 * discovers/relays encrypted records. Each participant independently executes
 * the complete certified prefix. */
import {verifyH3Transfer} from '@leofcoin/lib/pq-h3-transactions'
import {validatePqH3Genesis} from '@leofcoin/lib/pq-h3-genesis'
import {H3_PEER_RECORD_MAX,H3_PEER_MAX_BLOCKS} from './replica.js'
const MAGIC=Uint8Array.of(72,51,80,49) // H3P1
const MAX_TX=16384
const H3_NETWORK='e0e759e2-3f0b-4d6b-9bb6-b547f655545b:research-pqh3-peer'
const H3_VERSION='h3-peer-v1'
const SCOPE='ML-KEM-1024/ML-DSA-87/HKDF-SHA512/AES-256-GCM/v1'
const concat=(...a)=>{const b=new Uint8Array(a.reduce((n,x)=>n+x.length,0));let i=0;for(const x of a){b.set(x,i);i+=x.length}return b}
const frame=(kind,body=new Uint8Array())=>concat(MAGIC,Uint8Array.of(kind),body)
const parse=(raw,max)=>{if(!(raw instanceof Uint8Array)||raw.length<5||raw.length>max+5||!MAGIC.every((v,i)=>v===raw[i]))throw Error('Invalid H3 peer frame');return {kind:raw[4],body:raw.slice(5)}}
const pair=n=>Uint8Array.of(n>>8,n&255)
const count=b=>{if(b.length!==2)throw Error('Invalid H3 peer height');const n=b[0]*256+b[1];if(n>H3_PEER_MAX_BLOCKS)throw Error('H3 peer height out of bounds');return n}
const validId=x=>typeof x==='string'&&/^pq-peer1:[0-9a-f]{128}$/.test(x)
const sleep=ms=>new Promise(r=>setTimeout(r,ms))
class H3PeerLink {
 #client;#identity;#bus;#listen;#replica;#genesis;#accept;#pending=new Map();#nonces=new Set();#rates=new Map();#busy=false;#closed=false
 constructor(token,{Client,createIdentity,createProvider,replica,genesisBytes,expectedChainId,stars,allowLoopback,acceptTransfers}){
  if(token!==INTERNAL||!replica||replica.chainId!==expectedChainId)throw Error('Verified dedicated H3 replica required')
  this.#genesis=validatePqH3Genesis(genesisBytes,expectedChainId)
  if(!Array.isArray(stars)||!stars.length||stars.length>3||stars.some(s=>{try{const u=new URL(s);return (u.protocol!=='wss:'&&!(allowLoopback===true&&u.protocol==='ws:'&&['127.0.0.1','localhost'].includes(u.hostname)))||u.username||u.password||u.hash}catch{return true}}))throw Error('Explicit WSS stars required (loopback fixture only exception)')
  this.#replica=replica;this.#identity=createIdentity()
  const provider=createProvider({identity:this.#identity,allowExperimental:true})
  if(provider.suite!==SCOPE||!validId(provider.peerId)||Client.securityProtocolVersion!==1){this.#identity.destroy();throw Error('Required experimental SPQ boundary unavailable')}
  this.#client=new Client({peerId:provider.peerId,network:H3_NETWORK,protocolVersion:H3_VERSION,chainId:expectedChainId,stars:[...stars],security:Object.freeze({mode:'required-pq',provider:Object.freeze(provider)}),transport:allowLoopback===true?{kinds:['webtransport'],fallback:{enabled:true,order:['circuit'],connectTimeoutMs:500}}:{kinds:['webrtc','webtransport'],fallback:{enabled:true,order:['webrtc','webtransport','circuit'],connectTimeoutMs:1200}},retry:{retries:1,minTimeout:1000,maxTimeout:1000}})
  this.#bus=globalThis.pubsub;this.#accept=acceptTransfers===true
  this.#listen=msg=>{void this.#receive(msg).catch(()=>{})}
  this.#bus.subscribe('peer:data',this.#listen)
 }
 static async open(options){const p=new H3PeerLink(INTERNAL,options);try{await p.#client.ready;return p}catch(e){await p.close();throw e}}
 get peerId(){return this.#client.peerId}
 get peers(){return Object.keys(this.#client.connections).filter(validId)}
 get scope(){return Object.freeze({network:H3_NETWORK,protocolVersion:H3_VERSION,chainId:this.#genesis.chainId})}
 get queuedTransfers(){return [...this.#pending.values()].map(({tx})=>Object.freeze({id:tx.id,from:tx.from,nonce:tx.nonce}))}
 takeTransfer(id){const item=this.#pending.get(id);if(!item)return undefined;this.#pending.delete(id);this.#nonces.delete(item.key);return item.bytes.slice()}
 async #receive({from,peer,id,data}){
  if(this.#closed||!validId(from)||typeof id!=='string'||id.length>128||this.#client.getPeer(from)!==peer)return
  const now=performance.now();for(const [key,value] of this.#rates)if(now-value.at>60000)this.#rates.delete(key)
  const previous=this.#rates.get(from)
  // Bounded per-peer and global tracking; unsolicited traffic cannot grow state.
  if(!previous||now-previous.at>=1000){if(!previous&&this.#rates.size>=128)return;this.#rates.set(from,{at:now,n:0})}
  else if(previous.n>=8)return
  this.#rates.get(from).n++
  let r
  try{
   const p=parse(data,MAX_TX)
   if(p.kind===1&&p.body.length===0)r=frame(0x81,pair(this.#replica.count))
   else if(p.kind===2&&p.body.length===2){
    const index=count(p.body),bytes=this.#replica.record(index)
    r=bytes?frame(0x82,bytes):frame(0xff,Uint8Array.of(1))
   }else if(p.kind===3&&this.#accept){
    const tx=verifyH3Transfer(this.#genesis,p.body),key=tx.from+':'+tx.nonce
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
   const total=count(await this.#request(peerId,frame(1),2,0x81))
   if(total<this.#replica.count)throw Error('Peer advertises shorter prefix')
   while(this.#replica.count<total){
    const index=this.#replica.count,raw=await this.#request(peerId,frame(2,pair(index)),H3_PEER_RECORD_MAX,0x82)
    await this.#replica.append(raw)
    // Keep requests within the recipient's bounded dispatch budget.
    if(this.#replica.count<total)await sleep(150)
   }
   return this.#replica.tip
  }finally{this.#busy=false}
 }
 async submitTo(peerId,raw){
  if(!(raw instanceof Uint8Array)||raw.length>MAX_TX)throw Error('Invalid bounded H3 transfer')
  const tx=verifyH3Transfer(this.#genesis,Uint8Array.from(raw)),response=await this.#request(peerId,frame(3,raw),1,0x83)
  if(![1,2].includes(response[0])||response.length!==1)throw Error('Unexpected peer admission receipt')
  return {id:tx.id,queued:true,finalized:false,durable:false}
 }
 async close(){if(this.#closed)return;this.#closed=true;this.#bus?.unsubscribe('peer:data',this.#listen);this.#pending.clear();this.#nonces.clear();this.#rates.clear();this.#identity.destroy();await this.#client.close()}
}
const INTERNAL=Symbol('explicit H3 peer link')
/** Local composition boundary. Browser and native entry points import the exact
 * Swarm build rather than bundling one another or a legacy wallet. */
export async function openH3PeerLinkWith(options,Client,createIdentity,createProvider){
 return H3PeerLink.open({...options,Client,createIdentity,createProvider})
}
