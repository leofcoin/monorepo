/** Browser/native independently executing H3 replica. Never trusts a peer's
 * claimed height or state. The actual isolated SES H3 Machine worker verifies
 * every exact body, transfer, ancestry and quorum certificate. */
import {encodeValue,decodeValue} from '@leofcoin/binary'
import {sha3_512} from '@noble/hashes/sha3.js'
import {openH3BrowserRecordStorage} from './record-storage.js'
import {hexToBytes} from '@noble/hashes/utils.js'
import {validatePqH3Genesis} from '@leofcoin/lib/pq-h3-genesis'
import {assertPqH3Address} from '@leofcoin/lib/pq-h3-address'
import {verifyH3Transaction,assertH3DeploymentAdmissible} from '@leofcoin/lib/pq-h3-transactions'
import {h3GatewayEnabledAt,initializeH3GatewayRegistry,applyH3GatewayAccess,advanceH3GatewayRegistry,h3GatewayRegistryDigest} from '@leofcoin/lib/pq-h3-gateway-access'
import {advanceH3Membership,applyH3Admission,h3MembershipRoster,initializeH3Membership} from '@leofcoin/lib/pq-h3-validator-admission'
import {verifyH3PrecommitProofForBlockScope,inspectH3BlockIdentity,H3_MAX_BLOCK_BYTES,H3_MAX_CERTIFICATE_BYTES,H3_MAX_BLOCK_TRANSACTIONS} from '@leofcoin/lib/pq-h3-consensus'
import {PQ_H3_MAX_TRANSACTION_BYTES,PQ_H3_HEIGHT_LIMIT,assertPqH3Id} from '@leofcoin/lib/pq-h3-profile'
import BinaryWorker from '@leofcoin/workers/binary-worker'
export const H3_PEER_RECORD_MAX=256*1024,H3_PEER_MAX_BLOCKS=Number(PQ_H3_HEIGHT_LIMIT)
const limits={maxBytes:H3_PEER_RECORD_MAX,maxDepth:8,maxNodes:64}
const same=(a,b)=>a.length===b.length&&a.every((v,i)=>v===b[i])
const bounded=(x,max)=>{if(!(x instanceof Uint8Array)||!x.length||x.length>max)throw Error('Invalid bounded H3 record field');return Uint8Array.from(x)}
export function parseH3PeerRecord(genesis,raw){
 const bytes=bounded(raw,H3_PEER_RECORD_MAX),d=decodeValue(bytes,limits)
 const chain=hexToBytes(assertPqH3Id(genesis.chainId,'chain').slice(-128))
 if(!Array.isArray(d)||d.length!==6||d[0]!=='h3-ledger-block:v1'||!(d[1] instanceof Uint8Array)||!same(d[1],chain)||typeof d[3]!=='bigint'||d[3]<0n||d[3]>0xffffffffffffffffn||!Array.isArray(d[5])||d[5].length>H3_MAX_BLOCK_TRANSACTIONS||!same(encodeValue(d,limits),bytes))throw Error('Invalid canonical H3 record scope')
 const input={block:bounded(d[2],H3_MAX_BLOCK_BYTES),round:d[3],certificate:bounded(d[4],H3_MAX_CERTIFICATE_BYTES),transactions:d[5].map(x=>bounded(x,PQ_H3_MAX_TRANSACTION_BYTES))}
 const h=inspectH3BlockIdentity(genesis,input.block)
 if(h.index<0n||h.index>=BigInt(H3_PEER_MAX_BLOCKS))throw Error('H3 record height out of range')
 return {bytes,input,index:h.index,id:h.id,previousHash:h.previousHash}
}
class DedicatedWorker {
 #worker;#pending;#sequence=0;#closed=false
 constructor(worker){
  this.#worker=worker
  const fail=reason=>this.close(reason instanceof Error?reason:new Error('H3 verification worker failed'))
  worker.onerror(fail)
  worker.worker?.on?.('exit',()=>fail(Error('H3 verification worker exited')))
  worker.onmessage(message=>{
   if(message?.type==='debug'||message?.type==='contractError')return
   if(!this.#pending||message?.id!==this.#pending.id||message?.type==='ask')return fail(Error('Unexpected H3 verification worker response'))
   const p=this.#pending;this.#pending=undefined;clearTimeout(p.timer)
   if(message.type==='response')p.resolve(message.value)
   else {p.reject(Error('H3 worker rejected record'));this.close(Error('H3 worker rejected record'))}
  })
 }
 static async start(url){
  if(typeof url!=='string'&&!(url instanceof URL))throw Error('Explicit isolated Machine worker URL required')
  return new DedicatedWorker(await new BinaryWorker(String(url),{type:'module'}))
 }
 request(type,input){
  if(this.#closed||this.#pending||!['initH3','applyH3','snapshotH3'].includes(type))return Promise.reject(Error('H3 worker unavailable or busy'))
  return new Promise((resolve,reject)=>{
   const id=String(++this.#sequence),timer=setTimeout(()=>this.close(Error('H3 verification timeout')),30000)
   this.#pending={id,timer,resolve,reject}
   try{this.#worker.postMessage({id,type,input})}catch(e){this.close(e)}
  })
 }
 close(reason=Error('H3 worker closed')){
  if(this.#closed)return
  this.#closed=true
  if(this.#pending){const p=this.#pending;this.#pending=undefined;clearTimeout(p.timer);p.reject(reason)}
  try{this.#worker.terminate()}catch{}
 }
}
export class H3PeerReplica {
 #genesis;#worker;#membership;#contracts;#gatewayAccess;#gatewayView;#epochs=new Map();#recordHashes=new Map();#count=0;#storage;#committed=new Set();#nonces=new Map();#tip=null;#closed=false;#busy=false
 constructor(token){if(token!==INTERNAL)throw Error('Create replica through the dedicated initializer')}
 static async open({genesisBytes,expectedChainId,workerURL,recordStorage,onReplayProgress}){
  return H3PeerReplica.#open({genesisBytes,expectedChainId,workerURL,recordStorage,onReplayProgress})
 }
 static async #open({genesisBytes,expectedChainId,workerURL,recordStorage,onReplayProgress}){
  const replica=new H3PeerReplica(INTERNAL)
  replica.#genesis=validatePqH3Genesis(bounded(genesisBytes,4*1024*1024),expectedChainId)
  if(replica.#genesis.validatorPolicy)replica.#membership=initializeH3Membership(replica.#genesis)
  if(replica.#genesis.contractPolicy)replica.#contracts=Object.freeze({})
  replica.#worker=await DedicatedWorker.start(workerURL)
  try{
   if(await replica.#worker.request('initH3',{genesis:Uint8Array.from(genesisBytes),expectedChainId})!==true)throw Error('H3 worker init rejected')
   replica.#storage=recordStorage??await openH3BrowserRecordStorage(expectedChainId)
   const stored=await replica.#storage.count()
   if(!Number.isSafeInteger(stored)||stored<0||stored>H3_PEER_MAX_BLOCKS)throw Error('Invalid H3 cached height')
   let reportedAt=performance.now()
   onReplayProgress?.(0,stored)
   for(let index=0;index<stored;index++){
    const raw=await replica.#storage.read(index)
    if(!raw)throw Error('Missing H3 cached record')
    await replica.#append(raw,false)
    const now=performance.now();if(index+1===stored||now-reportedAt>=500){reportedAt=now;onReplayProgress?.(index+1,stored)}
   }
   return replica
  }
  catch(e){replica.close();throw e}
 }
 get chainId(){return this.#genesis.chainId}
 get tip(){return this.#tip?Object.freeze({...this.#tip}):null}
 get count(){return this.#count}
 get closed(){return this.#closed}
 gatewayState(){return this.#closed?undefined:this.#gatewayView}
 proofContextAt(index){
  if(typeof index!=='bigint'||index<0n||index>BigInt(this.#count))throw Error('H3 roster outside verified prefix')
  if(!this.#membership)return this.#genesis
  const state=index===BigInt(this.#count)?this.#membership:this.#epochs.get(index/BigInt(this.#genesis.validatorPolicy.epochBlocks));if(!state)throw Error('Missing H3 certified epoch context')
  return h3MembershipRoster(this.#genesis,state,index)
 }
 hasCommitted(id){return this.#committed.has(id)}
 nonce(account){return this.#nonces.get(account)??0}
 async record(index){
  if(this.#closed||!Number.isSafeInteger(index)||index<0||index>=this.#count)return undefined
  try{
   const bytes=await this.#storage.read(index)
   if(!bytes||!same(sha3_512(bytes),this.#recordHashes.get(index)))throw Error('Certified H3 cache record changed')
   return bytes
  }catch(e){this.close();throw e}
 }
 async append(raw){return this.#append(raw,true)}
 async #append(raw,persist){
  if(this.#closed||this.#busy)throw Error('Replica closed or busy')
  const parsed=parseH3PeerRecord(this.#genesis,raw)
  if(parsed.index!==BigInt(this.#count)||(this.#tip?parsed.previousHash!==this.#tip.id:parsed.previousHash!=='0x0'))throw Error('H3 replica ancestry mismatch')
  const transfers=parsed.input.transactions.map(raw=>verifyH3Transaction(this.#genesis,raw)),proofContext=this.proofContextAt(parsed.index)
  this.#busy=true
  try{
   const result=await this.#worker.request('applyH3',parsed.input)
   if(this.#closed||result?.index!==parsed.index||result?.id!==parsed.id||result?.transactions!==parsed.input.transactions.length)throw Error('Invalid independent worker acknowledgement')
   let snapshot
   if(this.#membership){
    let next=this.#membership
    if(!this.#epochs.has(next.epoch))this.#epochs.set(next.epoch,next)
    for(const tx of transfers)if(tx.method==='validator-admission')next=applyH3Admission(this.#genesis,next,tx,(1n<<256n)-1n).membership
    this.#membership=advanceH3Membership(this.#genesis,next,parsed.index)
    snapshot??=await this.#worker.request('snapshotH3')
    if(!same(encodeValue(snapshot.membership),encodeValue(this.#membership)))throw Error('H3 membership replay differs from execution')
   }
   if(this.#contracts){
    let next=this.#contracts
    for(const tx of transfers)if(tx.method==='deploy-contract'){assertH3DeploymentAdmissible(this.#genesis,tx,next,1n);next=Object.freeze({...next,[tx.contract.address]:tx.contract})}
    snapshot??=await this.#worker.request('snapshotH3')
    if(!same(encodeValue(snapshot.contracts),encodeValue(next)))throw Error('H3 contract replay differs from execution')
    this.#contracts=next
   }
   if(h3GatewayEnabledAt(this.#genesis,parsed.index)){
    let next=this.#gatewayAccess??initializeH3GatewayRegistry(this.#genesis)
    for(const tx of transfers)if(tx.method==='gateway-access')next=applyH3GatewayAccess(this.#genesis,next,tx,parsed.index)
    next=advanceH3GatewayRegistry(this.#genesis,next,parsed.index)
    snapshot??=await this.#worker.request('snapshotH3')
    if(Object.hasOwn(snapshot,'gatewayAccess')||!(snapshot.gatewayAccessDigest instanceof Uint8Array)||!same(snapshot.gatewayAccessDigest,h3GatewayRegistryDigest(this.#genesis,next)))throw Error('H3 gateway registry replay differs from execution')
    this.#gatewayAccess=next
   }
   let stored=parsed.bytes
   if(persist){
    // Concurrent independent observers can certify the same exact block
    // with different authentic quorum signatures/rounds. The worker has
    // already executed this body. Retain the immutable first durable record
    // only after independently checking its exact body and full certificate
    // against the pre-transition roster, never mere equality of block ID.
    const verifyExisting=raw=>{const alt=parseH3PeerRecord(this.#genesis,raw);if(alt.index!==parsed.index||alt.id!==parsed.id||!same(alt.input.block,parsed.input.block)||alt.input.transactions.length!==parsed.input.transactions.length||alt.input.transactions.some((tx,i)=>!same(tx,parsed.input.transactions[i])))throw Error('Conflicting certified cache block or transactions');return verifyH3PrecommitProofForBlockScope(proofContext,{index:alt.index,round:alt.input.round,blockId:alt.id},alt.input.certificate)}
    stored=await this.#storage.append(this.#count,parsed.bytes,verifyExisting)??parsed.bytes
    if(!same(stored,parsed.bytes))verifyExisting(stored)
   }
   this.#recordHashes.set(this.#count++,sha3_512(stored));for(const tx of transfers){this.#committed.add(tx.id);this.#nonces.set(tx.from,tx.nonce)}this.#tip={index:parsed.index,id:parsed.id};this.#gatewayView=this.#gatewayAccess?Object.freeze({chainId:this.#genesis.chainId,index:parsed.index,id:parsed.id,registry:this.#gatewayAccess}):undefined;return this.tip
  }catch(e){this.close();throw e}finally{this.#busy=false}
 }
 async snapshot(){if(this.#closed||this.#busy)throw Error('Replica closed or busy');try{const result=await this.#worker.request('snapshotH3');if(result?.chainId!==this.#genesis.chainId||result?.tip!==(this.#tip?.id??'0x0')||(this.#contracts?!same(encodeValue(result.contracts),encodeValue(this.#contracts)):result.contracts!==undefined)||Object.hasOwn(result,'gatewayAccess')||(this.#gatewayAccess?!(result.gatewayAccessDigest instanceof Uint8Array)||!same(result.gatewayAccessDigest,h3GatewayRegistryDigest(this.#genesis,this.#gatewayAccess)):Object.hasOwn(result,'gatewayAccessDigest')))throw Error('Unexpected H3 snapshot');if(this.#gatewayAccess){const {gatewayAccessDigest,...rest}=result;return {...rest,gatewayAccess:this.#gatewayAccess}}return result}catch(error){this.close();throw error}}
 async balance(address){assertPqH3Address(address);const s=await this.snapshot(),balances=s.snapshot?.states?.[this.#genesis.addresses.nativeToken]?.balances;if(!balances||typeof balances!=='object')throw Error('Missing independently replayed balance state');const balance=Object.hasOwn(balances,address)?balances[address]:0n;if(typeof balance!=='bigint'||balance<0n)throw Error('Invalid independently replayed balance');return balance}
 close(){if(this.#closed)return;this.#closed=true;this.#worker?.close();this.#storage?.close()}
}
const INTERNAL=Symbol('private H3 replica')
