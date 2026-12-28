/** Browser/native independently executing H3 replica. Never trusts a peer's
 * claimed height or state. The actual isolated SES H3 Machine worker verifies
 * every exact body, transfer, ancestry and quorum certificate. */
import {encodeValue,decodeValue} from '@leofcoin/binary'
import {hexToBytes} from '@noble/hashes/utils.js'
import {validatePqH3Genesis} from '@leofcoin/lib/pq-h3-genesis'
import {assertPqH3Address} from '@leofcoin/lib/pq-h3-address'
import {verifyH3Transfer} from '@leofcoin/lib/pq-h3-transactions'
import {inspectH3Block,H3_MAX_BLOCK_BYTES,H3_MAX_CERTIFICATE_BYTES,H3_MAX_BLOCK_TRANSACTIONS} from '@leofcoin/lib/pq-h3-consensus'
import {PQ_H3_MAX_TRANSACTION_BYTES,assertPqH3Id} from '@leofcoin/lib/pq-h3-profile'
import BinaryWorker from '@leofcoin/workers/binary-worker'
export const H3_PEER_RECORD_MAX=256*1024,H3_PEER_MAX_BLOCKS=1024
const MAX_BYTES=64*1024*1024, limits={maxBytes:H3_PEER_RECORD_MAX,maxDepth:8,maxNodes:64}
const same=(a,b)=>a.length===b.length&&a.every((v,i)=>v===b[i])
const bounded=(x,max)=>{if(!(x instanceof Uint8Array)||!x.length||x.length>max)throw Error('Invalid bounded H3 record field');return Uint8Array.from(x)}
export function parseH3PeerRecord(genesis,raw){
 const bytes=bounded(raw,H3_PEER_RECORD_MAX),d=decodeValue(bytes,limits)
 const chain=hexToBytes(assertPqH3Id(genesis.chainId,'chain').slice(-128))
 if(!Array.isArray(d)||d.length!==6||d[0]!=='h3-ledger-block:v1'||!(d[1] instanceof Uint8Array)||!same(d[1],chain)||typeof d[3]!=='bigint'||d[3]<0n||d[3]>0xffffffffffffffffn||!Array.isArray(d[5])||d[5].length>H3_MAX_BLOCK_TRANSACTIONS||!same(encodeValue(d,limits),bytes))throw Error('Invalid canonical H3 record scope')
 const input={block:bounded(d[2],H3_MAX_BLOCK_BYTES),round:d[3],certificate:bounded(d[4],H3_MAX_CERTIFICATE_BYTES),transactions:d[5].map(x=>bounded(x,PQ_H3_MAX_TRANSACTION_BYTES))}
 const h=inspectH3Block(genesis,input.block)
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
 #genesis;#worker;#records=[];#committed=new Set();#nonces=new Map();#bytes=0;#tip=null;#closed=false;#busy=false
 constructor(token){if(token!==INTERNAL)throw Error('Create replica through the dedicated initializer')}
 static async open({genesisBytes,expectedChainId,workerURL}){
  return H3PeerReplica.#open({genesisBytes,expectedChainId,workerURL})
 }
 static async #open({genesisBytes,expectedChainId,workerURL}){
  const replica=new H3PeerReplica(INTERNAL)
  replica.#genesis=validatePqH3Genesis(bounded(genesisBytes,4*1024*1024),expectedChainId)
  replica.#worker=await DedicatedWorker.start(workerURL)
  try{if(await replica.#worker.request('initH3',{genesis:Uint8Array.from(genesisBytes),expectedChainId})!==true)throw Error('H3 worker init rejected');return replica}
  catch(e){replica.close();throw e}
 }
 get chainId(){return this.#genesis.chainId}
 get tip(){return this.#tip?Object.freeze({...this.#tip}):null}
 get count(){return this.#records.length}
 hasCommitted(id){return this.#committed.has(id)}
 nonce(account){return this.#nonces.get(account)??0}
 record(index){if(!Number.isSafeInteger(index)||index<0||index>=this.#records.length)return undefined;return this.#records[index].slice()}
 async append(raw){
  if(this.#closed||this.#busy)throw Error('Replica closed or busy')
  const parsed=parseH3PeerRecord(this.#genesis,raw)
  if(parsed.index!==BigInt(this.#records.length)||(this.#tip?parsed.previousHash!==this.#tip.id:parsed.previousHash!=='0x0')||this.#bytes+parsed.bytes.length>MAX_BYTES)throw Error('H3 replica ancestry or capacity mismatch')
  const transfers=parsed.input.transactions.map(raw=>verifyH3Transfer(this.#genesis,raw))
  this.#busy=true
  try{
   const result=await this.#worker.request('applyH3',parsed.input)
   if(this.#closed||result?.index!==parsed.index||result?.id!==parsed.id||result?.transactions!==parsed.input.transactions.length)throw Error('Invalid independent worker acknowledgement')
   this.#records.push(parsed.bytes);for(const tx of transfers){this.#committed.add(tx.id);this.#nonces.set(tx.from,tx.nonce)}this.#bytes+=parsed.bytes.length;this.#tip={index:parsed.index,id:parsed.id};return this.tip
  }catch(e){this.close();throw e}finally{this.#busy=false}
 }
 async snapshot(){if(this.#closed||this.#busy)throw Error('Replica closed or busy');const result=await this.#worker.request('snapshotH3');if(result?.chainId!==this.#genesis.chainId||result?.tip!==(this.#tip?.id??'0x0')){this.close();throw Error('Unexpected H3 snapshot')}return result}
 async balance(address){assertPqH3Address(address);const s=await this.snapshot(),balances=s.snapshot?.states?.[this.#genesis.addresses.nativeToken]?.balances;if(!balances||typeof balances!=='object')throw Error('Missing independently replayed balance state');const balance=Object.hasOwn(balances,address)?balances[address]:0n;if(typeof balance!=='bigint'||balance<0n)throw Error('Invalid independently replayed balance');return balance}
 close(){this.#closed=true;this.#worker?.close()}
}
const INTERNAL=Symbol('private H3 replica')
