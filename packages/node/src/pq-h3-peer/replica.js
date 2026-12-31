/** Browser/native independently executing H3 replica. Never trusts a peer's
 * claimed height or state. The actual isolated SES H3 Machine worker verifies
 * every exact body, transfer, ancestry and quorum certificate. */
import {encodeValue,decodeValue} from '@leofcoin/binary'
import {sha3_512} from '@noble/hashes/sha3.js'
import {openH3BrowserRecordStorage} from './record-storage.js'
import {h3LocalCheckpointRootId,verifyH3CheckpointCacheBundle} from '@leofcoin/lib/pq-h3-checkpoint'
import {hexToBytes,bytesToHex} from '@noble/hashes/utils.js'
import {validatePqH3Genesis} from '@leofcoin/lib/pq-h3-genesis'
import {assertPqH3Address} from '@leofcoin/lib/pq-h3-address'
import {verifyH3Transaction,assertH3DeploymentAdmissible} from '@leofcoin/lib/pq-h3-transactions'
import {h3GatewayEnabledAt,initializeH3GatewayRegistry,applyH3GatewayAccess,advanceH3GatewayRegistry,h3GatewayRegistryDigest} from '@leofcoin/lib/pq-h3-gateway-access'
import {h3PaymentsEnabledAt} from '@leofcoin/lib/pq-h3-payment-policy'
import {h3PaymentEscrow} from '@leofcoin/lib/pq-h3-payment-channels'
import {replayH3CertifiedPayments,normalizeH3CertifiedPayments,h3CertifiedPaymentsDigest,h3CertifiedPaymentEscrowBalance} from '@leofcoin/lib/pq-h3-payment-registry'
import {advanceH3Membership,applyH3Admission,h3MembershipRoster,initializeH3Membership,restoreH3CheckpointMembership} from '@leofcoin/lib/pq-h3-validator-admission'
import {verifyH3PrecommitProofForBlockScope,verifyH3CheckpointParent,inspectH3BlockIdentity,inspectH3BlockTimestamp,inspectH3Block,H3_MAX_BLOCK_BYTES,H3_MAX_CERTIFICATE_BYTES,H3_MAX_BLOCK_TRANSACTIONS} from '@leofcoin/lib/pq-h3-consensus'
import {PQ_H3_MAX_TRANSACTION_BYTES,PQ_H3_HEIGHT_LIMIT,assertPqH3Id,pqH3ContentId} from '@leofcoin/lib/pq-h3-profile'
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
  if(this.#closed||this.#pending||!['initH3','applyH3','snapshotH3','beginH3CheckpointImport','advanceH3CheckpointImport','appendH3CheckpointChunk','restoreH3Checkpoint'].includes(type))return Promise.reject(Error('H3 worker unavailable or busy'))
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
 #genesis;#worker;#membership;#contracts;#gatewayAccess;#gatewayView;#payments;#certifiedTime=0;#epochs=new Map();#recordHashes=new Map();#count=0;#storage;#committed=new Set();#nonces=new Map();#tip=null;#closed=false;#busy=false;#checkpointHeight=-1;#checkpointParent;#checkpointMembership;#archivalIds=[];#checkpointBundle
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
   if(stored&&h3LocalCheckpointRootId(replica.#genesis)&&typeof replica.#storage.readCheckpoint==='function'){
    try{const artifact=await replica.#storage.readCheckpoint();if(artifact)await replica.#restoreCheckpoint(artifact,stored)}catch{
     // A partial/invalid checkpoint never authorizes state or contaminates
     // fallback. Discard its worker and independently verify existing history.
     replica.#worker.close();replica.#worker=await DedicatedWorker.start(workerURL)
     if(await replica.#worker.request('initH3',{genesis:Uint8Array.from(genesisBytes),expectedChainId})!==true)throw Error('H3 fallback worker init rejected')
    }
    if(replica.#count)onReplayProgress?.(replica.#count,stored)
   }
   for(let index=replica.#count;index<stored;index++){
    const raw=await replica.#storage.read(index)
    if(!raw)throw Error('Missing H3 cached record')
    await replica.#append(raw,false)
    const now=performance.now();if(index+1===stored||now-reportedAt>=500){reportedAt=now;onReplayProgress?.(index+1,stored)}
   }
   return replica
  }
  catch(e){replica.close();throw e}
 }
 // The checkpoint quorum authenticates the target block ID, whose canonical
 // previous-block digest transitively commits the retained header ancestry.
 // Body IDs commit the exact signed transaction bytes. This walk does NOT
 // reverify historic PQ producer/finality signatures or execute the VM.
 #archiveBody(parsed){
  const signed=decodeValue(parsed.input.block,{maxBytes:H3_MAX_BLOCK_BYTES,maxDepth:8,maxNodes:96}),header=decodeValue(signed[1],{maxBytes:H3_MAX_BLOCK_BYTES,maxDepth:8,maxNodes:96}),ids=header[5]
  if(!Array.isArray(ids)||ids.length!==parsed.input.transactions.length||ids.some((id,i)=>!(id instanceof Uint8Array)||id.length!==64||pqH3ContentId('transaction',parsed.input.transactions[i],this.#genesis.chainId).slice(-128)!==bytesToHex(id)))throw Error('Checkpoint archive body ID mismatch')
 }
 async #verifyArchivedAncestry(height,tipId){
  const ids=[];let expected=tipId
  for(let i=height;i>=0;i--){const raw=await this.#storage.read(i),parsed=parseH3PeerRecord(this.#genesis,raw);if(parsed.index!==BigInt(i)||parsed.id!==expected)throw Error('Checkpoint archived ancestry mismatch');this.#archiveBody(parsed);ids[i]=parsed.id;expected=parsed.previousHash}
  if(expected!=='0x0')throw Error('Checkpoint archived genesis ancestry mismatch');return ids
 }
 async #restoreCheckpoint(artifact,stored){
  const bundle=verifyH3CheckpointCacheBundle(this.#genesis,artifact),{proof,authenticated}=bundle,index=Number(proof.height)
  if(!Number.isSafeInteger(index)||index<0||index>=stored)throw Error('Checkpoint target not in existing contiguous local history')
  const record=await this.#storage.read(index),parsed=parseH3PeerRecord(this.#genesis,record)
  if(parsed.index!==proof.height||parsed.id!==proof.blockId)throw Error('Checkpoint record mismatch')
  const archivalIds=await this.#verifyArchivedAncestry(index,proof.blockId)
  const parent=verifyH3CheckpointParent(this.#genesis,proof,parsed.input),membership=restoreH3CheckpointMembership(this.#genesis,proof,authenticated.raw),state=authenticated.state
  await this.#worker.request('beginH3CheckpointImport',{root:bundle.root})
  for(const certificate of bundle.proofs)await this.#worker.request('advanceH3CheckpointImport',{certificate})
  for(const chunk of bundle.chunks)await this.#worker.request('appendH3CheckpointChunk',{chunk})
  const ack=await this.#worker.request('restoreH3Checkpoint',{record:parsed.input})
  if(ack?.id!==proof.blockId||ack?.index!==proof.height||ack?.restored!==true)throw Error('Independent checkpoint worker acknowledgement mismatch')
  const workerSnapshot=await this.#worker.request('snapshotH3'),{gatewayAccessDigest,paymentsDigest,paymentEscrowBaseline,...rest}=workerSnapshot
  const restoredPayments=state.payments?normalizeH3CertifiedPayments(this.#genesis,state.payments):undefined
  this.#checkPaymentSnapshot(workerSnapshot,restoredPayments)
  if(state.gatewayAccess&&(!(gatewayAccessDigest instanceof Uint8Array)||!same(gatewayAccessDigest,h3GatewayRegistryDigest(this.#genesis,state.gatewayAccess)))||!state.gatewayAccess&&gatewayAccessDigest!==undefined||!same(encodeValue({...rest,...(state.gatewayAccess?{gatewayAccess:state.gatewayAccess}:{}),...(restoredPayments?{payments:restoredPayments}:{})},{maxBytes:64*1024*1024,maxDepth:32,maxNodes:2000000}),authenticated.raw))throw Error('Independent checkpoint state round trip mismatch')
  // Publish only after both host and worker independently authenticated the
  // exact state. Historic certificate bytes are not silently considered fresh.
  this.#membership=membership;this.#contracts=state.contracts;this.#gatewayAccess=state.gatewayAccess;this.#payments=restoredPayments;this.#certifiedTime=parent.block.timestamp
  this.#committed=new Set(state.committed);this.#nonces=new Map(state.nonces);this.#count=index+1;this.#tip={index:proof.height,id:proof.blockId}
  this.#checkpointHeight=index;this.#checkpointBundle=bundle;this.#checkpointParent=parent;this.#checkpointMembership=membership;this.#archivalIds=archivalIds;this.#recordHashes.set(index,sha3_512(record));this.#gatewayView=this.#gatewayAccess?Object.freeze({chainId:this.#genesis.chainId,index:proof.height,id:proof.blockId,registry:this.#gatewayAccess}):undefined
 }
 get checkpointHeight(){return this.#checkpointHeight}
 checkpointForPeer(){return this.#checkpointBundle}
 get savedCheckpointHeight(){return this.#checkpointBundle?.proof.height??-1n}
 /** Called only after independently authenticated proof+state match the actual
  * current replica snapshot. Cache writes never change current authority. */
 async saveCheckpoint(artifact){
  if(this.#closed||this.#busy||!this.#tip||typeof this.#storage.writeCheckpoint!=='function')throw Error('Checkpoint cache unavailable')
  this.#busy=true
  try{const bundle=verifyH3CheckpointCacheBundle(this.#genesis,artifact,this.#checkpointBundle),{proof,authenticated}=bundle
   const index=Number(proof.height);if(proof.height>this.#tip.index)throw Error('Checkpoint ahead of independently verified local history')
   const raw=await this.archivalRecord(index),record=parseH3PeerRecord(this.#genesis,raw);if(record.id!==proof.blockId)throw Error('Checkpoint cache differs from retained verified history')
   verifyH3CheckpointParent(this.#genesis,proof,record.input)
   if(proof.height===this.#tip.index){const snapshot=await this.#worker.request('snapshotH3'),{gatewayAccessDigest,paymentsDigest,paymentEscrowBaseline,...rest}=snapshot,actual={...rest,...(this.#gatewayAccess?{gatewayAccess:this.#gatewayAccess}:{}),...(this.#payments?{payments:this.#payments}:{})};this.#checkPaymentSnapshot(snapshot,this.#payments)
    if(this.#gatewayAccess&&(!(gatewayAccessDigest instanceof Uint8Array)||!same(gatewayAccessDigest,h3GatewayRegistryDigest(this.#genesis,this.#gatewayAccess)))||!same(encodeValue(actual,{maxBytes:64*1024*1024,maxDepth:32,maxNodes:2000000}),authenticated.raw))throw Error('Checkpoint cache differs from independently executed local state')}
   if(this.#checkpointBundle){const old=this.#checkpointBundle.proof;if(proof.height<old.height||proof.height===old.height&&proof.id!==old.id)throw Error('Checkpoint cache rollback or conflict')}
   await this.#storage.writeCheckpoint(artifact,{height:index,id:proof.id});this.#checkpointBundle=bundle;return true
  }finally{this.#busy=false}
 }
 /** Older bytes remain available to peers as an UNTRUSTED raw archive, and
  * recipients still independently check v1 signatures, bodies and ancestry. */
 async archivalRecord(index){
  if(this.#closed||!Number.isSafeInteger(index)||index<0||index>=this.#count)return undefined
  if(index>=this.#checkpointHeight)return this.record(index)
  const raw=await this.#storage.read(index);if(!raw)return undefined
  const parsed=parseH3PeerRecord(this.#genesis,raw);if(parsed.index!==BigInt(index)||parsed.id!==this.#archivalIds[index])throw Error('Checkpoint archived record changed');this.#archiveBody(parsed);return raw
 }
 /** Explorer projection of checkpoint-authenticated old header/body ancestry.
  * Reconstruct only small membership transitions for producer identities, and
  * verify exact nonempty transaction signatures. Individual historic quorum
  * signer bytes are NOT asserted; only target quorum was freshly verified. */
 async checkpointHistory(){
  if(this.#checkpointHeight<0)return undefined
  let membership=initializeH3Membership(this.#genesis);const rows=[]
  for(let index=0;index<=this.#checkpointHeight;index++){
   const record=await this.archivalRecord(index),p=parseH3PeerRecord(this.#genesis,record),context=h3MembershipRoster(this.#genesis,membership,p.index),header=inspectH3Block(context,p.input.block),txs=p.input.transactions.map(b=>verifyH3Transaction(this.#genesis,b))
   if(header.id!==p.id||txs.some((t,i)=>t.id!==header.transactionIds[i]))throw Error('Checkpoint archive projection body mismatch')
   if(!this.#epochs.has(membership.epoch))this.#epochs.set(membership.epoch,membership)
   for(const tx of txs)if(tx.method==='validator-admission')membership=applyH3Admission(this.#genesis,membership,tx,(1n<<256n)-1n).membership
   membership=advanceH3Membership(this.#genesis,membership,p.index)
   rows.push({header,txs,sizes:p.input.transactions.map(b=>b.length),size:record.length,signers:index===this.#checkpointHeight?this.#checkpointParent.signers:[],proofSource:index===this.#checkpointHeight?'quorum':'checkpoint-ancestry'})
  }
  if(!same(encodeValue(membership),encodeValue(this.#checkpointMembership)))throw Error('Checkpoint archived membership differs from restored verified state')
  return {rows,parent:this.#checkpointParent}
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
   if(index<this.#checkpointHeight)return undefined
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
   const time=inspectH3BlockTimestamp(this.#genesis,parsed.input.block)
   let baseline=0n
   if(h3PaymentsEnabledAt(this.#genesis,parsed.index)&&!this.#payments){
     // Use actual verified pre-block native balance, even if somebody sent
     // funds to the derived escrow before the coordinated activation.
     const previous=await this.#worker.request('snapshotH3')
     baseline=previous.snapshot.states[this.#genesis.addresses.nativeToken].balances[h3PaymentEscrow(this.#genesis)]??0n
   }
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
   if(h3PaymentsEnabledAt(this.#genesis,parsed.index)){
    const payments=replayH3CertifiedPayments(this.#genesis,this.#payments,transfers,parsed.index,time,this.#certifiedTime,baseline)
    snapshot??=await this.#worker.request('snapshotH3')
    this.#checkPaymentSnapshot(snapshot,payments)
    this.#payments=payments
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
   this.#recordHashes.set(this.#count++,sha3_512(stored));for(const tx of transfers){this.#committed.add(tx.id);this.#nonces.set(tx.from,tx.nonce)}this.#tip={index:parsed.index,id:parsed.id};this.#certifiedTime=time;this.#gatewayView=this.#gatewayAccess?Object.freeze({chainId:this.#genesis.chainId,index:parsed.index,id:parsed.id,registry:this.#gatewayAccess}):undefined;return this.tip
  }catch(e){this.close();throw e}finally{this.#busy=false}
 }
 #checkPaymentSnapshot(result,payments){
  if(Object.hasOwn(result,'payments'))throw Error('Unexpected raw payment registry in worker response')
  if(!payments){if(Object.hasOwn(result,'paymentsDigest')||Object.hasOwn(result,'paymentEscrowBaseline'))throw Error('Unexpected preactivation payment state');return}
  const balances=result.snapshot?.states?.[this.#genesis.addresses.nativeToken]?.balances
  if(!balances||!(result.paymentsDigest instanceof Uint8Array)||!same(result.paymentsDigest,h3CertifiedPaymentsDigest(this.#genesis,payments))||
    result.paymentEscrowBaseline!==payments.escrowBaseline||(balances[h3PaymentEscrow(this.#genesis)]??0n)!==h3CertifiedPaymentEscrowBalance(payments))throw Error('H3 independently replayed payment registry or escrow mismatch')
 }
 async snapshot(){if(this.#closed||this.#busy)throw Error('Replica closed or busy');try{const result=await this.#worker.request('snapshotH3');if(result?.chainId!==this.#genesis.chainId||result?.tip!==(this.#tip?.id??'0x0')||(this.#contracts?!same(encodeValue(result.contracts),encodeValue(this.#contracts)):result.contracts!==undefined)||Object.hasOwn(result,'gatewayAccess')||(this.#gatewayAccess?!(result.gatewayAccessDigest instanceof Uint8Array)||!same(result.gatewayAccessDigest,h3GatewayRegistryDigest(this.#genesis,this.#gatewayAccess)):Object.hasOwn(result,'gatewayAccessDigest')))throw Error('Unexpected H3 snapshot');this.#checkPaymentSnapshot(result,this.#payments);const {gatewayAccessDigest,paymentsDigest,paymentEscrowBaseline,...rest}=result;return {...rest,...(this.#gatewayAccess?{gatewayAccess:this.#gatewayAccess}:{}),...(this.#payments?{payments:this.#payments}:{})}}catch(error){this.close();throw error}}
 async balance(address){assertPqH3Address(address);const s=await this.snapshot(),balances=s.snapshot?.states?.[this.#genesis.addresses.nativeToken]?.balances;if(!balances||typeof balances!=='object')throw Error('Missing independently replayed balance state');const balance=Object.hasOwn(balances,address)?balances[address]:0n;if(typeof balance!=='bigint'||balance<0n)throw Error('Invalid independently replayed balance');return balance}
 close(){if(this.#closed)return;this.#closed=true;this.#worker?.close();this.#storage?.close()}
}
const INTERNAL=Symbol('private H3 replica')
