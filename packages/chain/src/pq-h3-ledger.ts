/** Restricted native H3 ledger for isolated private testnet integration.
 * Only real verified certificates and executable native transfers; never a
 * legacy root or caller-provided checkpoint. No network or signing authority. */
import { mkdir, lstat, realpath, readdir } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { encodeValue, decodeValue } from '@leofcoin/binary'
import { bytesToHex,hexToBytes } from '@noble/hashes/utils.js'
import { sha3_512 } from '@noble/hashes/sha3.js'
import Store from '@leofcoin/storage/store'
import BinaryWorker from '@leofcoin/workers/binary-worker'
import { validatePqH3Genesis, type PqH3Genesis } from '@leofcoin/lib/pq-h3-genesis'
import { PQ_H3_PROFILE, PQ_H3_ID_PREFIX, PQ_H3_MAX_TRANSACTION_BYTES, PQ_H3_HEIGHT_LIMIT, assertPqH3Id,pqH3ContentId } from '@leofcoin/lib/pq-h3-profile'
import { H3_MAX_BLOCK_BYTES, H3_MAX_CERTIFICATE_BYTES, H3_MAX_BLOCK_TRANSACTIONS, H3_MAX_ROUND_PROPOSAL_BYTES, inspectH3BlockIdentity,inspectH3BlockTimestamp,verifyH3CheckpointParent,type VerifiedH3Certificate } from '@leofcoin/lib/pq-h3-consensus'

export type PqH3LedgerBody={block:Uint8Array;round:bigint;transactions:Uint8Array[]}
export type PqH3LedgerCommit=PqH3LedgerBody & {certificate:Uint8Array}
export type PqH3LedgerPreview=PqH3LedgerBody & {proposal:Uint8Array}
export type PqH3LedgerTip={index:bigint;id:string}
export type PreparedH3Checkpoint=Readonly<{height:bigint;blockId:string;anchorId:string}>
type CheckpointSigningValue={descriptor:H3CheckpointDescriptor;unsigned:Uint8Array;context:H3MembershipRoster;chunks:ReturnType<typeof h3CheckpointChunks>}
const preparedCheckpoints=new WeakMap<object,{ledger:PqH3Ledger;anchor:H3CheckpointAnchor;value:CheckpointSigningValue}>()
export type PqH3LedgerResult=PqH3LedgerTip & {transactions:number}
export type PqH3LedgerPreviewResult=PqH3LedgerResult & {round:bigint;parent:string;preview:true}
import {h3GatewayEnabledAt,initializeH3GatewayRegistry,applyH3GatewayAccess,advanceH3GatewayRegistry,h3GatewayRegistryDigest,type H3GatewayRegistry} from '@leofcoin/lib/pq-h3-gateway-access'
import { advanceH3Membership,applyH3Admission,h3MembershipRoster,initializeH3Membership,isH3MembershipRoster,restoreH3CheckpointMembership,type H3Membership,type H3MembershipRoster } from '@leofcoin/lib/pq-h3-validator-admission'
import {h3CheckpointChunks,h3CheckpointSigningBytes,createH3CheckpointAnchorFromReplayRecord,h3LocalCheckpointRootId,verifyH3CheckpointCacheBundle,type H3CheckpointAnchor,type H3CheckpointDescriptor} from '@leofcoin/lib/pq-h3-checkpoint'
import { verifyH3Transaction,assertH3DeploymentAdmissible,type H3PublishedContract } from '@leofcoin/lib/pq-h3-transactions'
import {h3PaymentsEnabledAt} from '@leofcoin/lib/pq-h3-payment-policy'
import {h3PaymentEscrow} from '@leofcoin/lib/pq-h3-payment-channels'
import {replayH3CertifiedPayments,h3CertifiedPaymentsDigest,normalizeH3CertifiedPayments,h3CertifiedPaymentEscrowBalance,isH3PaymentOperation,type H3CertifiedPayments} from '@leofcoin/lib/pq-h3-payment-registry'
export type PqH3LedgerSnapshot={
  profile:typeof PQ_H3_PROFILE;chainId:string;tip:string;nonces:[string,number][];committed:string[]
  membership?:H3Membership
  contracts?:Record<string,H3PublishedContract>
  gatewayAccess?:H3GatewayRegistry
  payments?:H3CertifiedPayments
  snapshot:{lastBlock:{index:number|bigint;hash:string;previousHash:string;timestamp?:number};states:Record<string,unknown>;info:Record<string,bigint>}
}
type WorkerSnapshot=Omit<PqH3LedgerSnapshot,'gatewayAccess'|'payments'>&{gatewayAccessDigest?:Uint8Array;paymentsDigest?:Uint8Array;paymentEscrowBaseline?:bigint}
const DB_NAME='h3-ledger'
const GENESIS_KEY='genesis',CHECKPOINT_KEY='checkpoint:latest:v1'
const HEIGHT_LIMIT=PQ_H3_HEIGHT_LIMIT
export const MAX_H3_RECORD_BYTES=256*1024
const limits={maxBytes:MAX_H3_RECORD_BYTES,maxDepth:8,maxNodes:64}
const same=(a:Uint8Array,b:Uint8Array)=>a.length===b.length&&a.every((v,i)=>v===b[i])
const check=(condition:unknown,message:string)=>{if(!condition)throw new Error(message)}
const MAX_PAYMENT_BALANCE=(1n<<256n)-1n
function paymentEscrowBalance(genesis:PqH3Genesis,snapshot:Pick<PqH3LedgerSnapshot,'snapshot'>):bigint {
  const token=snapshot.snapshot?.states?.[genesis.addresses.nativeToken] as {balances?:Record<string,bigint>}|undefined
  check(token?.balances&&typeof token.balances==='object','Missing native token balances for payment escrow')
  const escrow=h3PaymentEscrow(genesis),balance=Object.hasOwn(token!.balances!,escrow)?token!.balances![escrow]:0n
  check(typeof balance==='bigint'&&balance>=0n&&balance<=MAX_PAYMENT_BALANCE,'Invalid certified native payment escrow balance')
  return balance
}
type PaymentContext=Readonly<{baseline:bigint;previousTime:number}>
function paymentSnapshotMatches(genesis:PqH3Genesis,state:H3CertifiedPayments|undefined,snapshot:WorkerSnapshot,height:bigint){
  check(h3PaymentsEnabledAt(genesis,height)===!!state&&!Object.hasOwn(snapshot,'payments'),'H3 independent native payment activation mismatch')
  check(state?snapshot.paymentsDigest instanceof Uint8Array&&same(snapshot.paymentsDigest,h3CertifiedPaymentsDigest(genesis,state))&&
    snapshot.paymentEscrowBaseline===state.escrowBaseline&&paymentEscrowBalance(genesis,snapshot)===h3CertifiedPaymentEscrowBalance(state):
    !Object.hasOwn(snapshot,'paymentsDigest')&&!Object.hasOwn(snapshot,'paymentEscrowBaseline'),'H3 independent native payment replay or escrow mismatch')
}
const exact=(value:unknown,keys:readonly string[])=>!!value&&typeof value==='object'&&!Array.isArray(value)&&
  Object.keys(value).length===keys.length&&keys.every(key=>Object.hasOwn(value,key))
function bounded(value:unknown,limit:number):Uint8Array {
  if(!(value instanceof Uint8Array)||!value.length||value.length>limit)throw new TypeError('Invalid bounded H3 ledger bytes')
  return Uint8Array.from(value)
}
function bodySnapshot(input:PqH3LedgerBody) {
  check(input&&typeof input.round==='bigint'&&input.round>=0n&&input.round<=0xffffffffffffffffn&&
    Array.isArray(input.transactions)&&input.transactions.length<=H3_MAX_BLOCK_TRANSACTIONS,'Invalid H3 ledger body or round')
  return {block:bounded(input.block,H3_MAX_BLOCK_BYTES),round:input.round,
    transactions:input.transactions.map(tx=>bounded(tx,PQ_H3_MAX_TRANSACTION_BYTES))}
}
function commitSnapshot(input:PqH3LedgerCommit):PqH3LedgerCommit {
  check(exact(input,['block','round','transactions','certificate']),'Invalid H3 ledger commit request')
  return {...bodySnapshot(input),certificate:bounded(input.certificate,H3_MAX_CERTIFICATE_BYTES)}
}
function previewSnapshot(input:PqH3LedgerPreview):PqH3LedgerPreview {
  check(exact(input,['block','round','transactions','proposal']),'Invalid H3 ledger preview request')
  return {...bodySnapshot(input),proposal:bounded(input.proposal,H3_MAX_ROUND_PROPOSAL_BYTES)}
}
function blockIdentity(genesis:PqH3Genesis,block:Uint8Array):PqH3LedgerTip {
  const d=inspectH3BlockIdentity(genesis,block)
  check(d.index>=0n&&d.index<HEIGHT_LIMIT,'Invalid bounded H3 ledger block position')
  return {index:d.index,id:d.id}
}
function keyAt(kind:'block'|'receipt',index:bigint) {
  check(typeof index==='bigint'&&index>=0n&&index<HEIGHT_LIMIT,'Invalid H3 ledger slot')
  return `${kind}:${String(index).padStart(4,'0')}`
}
const chainBytes=(id:string)=>hexToBytes(assertPqH3Id(id,'chain').slice((PQ_H3_ID_PREFIX+'chain:').length))
function makeRecord(genesis:PqH3Genesis,request:PqH3LedgerCommit) {
  const input=commitSnapshot(request),tip=blockIdentity(genesis,input.block)
  // Block position/id are derived from exact canonical block; no duplicate text
  // ID or scope in receipt. The record carries its full chain digest once.
  const bytes=encodeValue(['h3-ledger-block:v1',chainBytes(genesis.chainId),input.block,input.round,input.certificate,input.transactions],limits)
  const receipt=encodeValue(['h3-ledger-receipt:v1',sha3_512(bytes)],limits)
  return {tip,input,bytes,receipt}
}
function readRecord(genesis:PqH3Genesis,index:bigint,raw:Uint8Array) {
  const bytes=bounded(raw,MAX_H3_RECORD_BYTES),d=decodeValue(bytes,limits)
  if(!Array.isArray(d)||d.length!==6||d[0]!=='h3-ledger-block:v1'||!(d[1] instanceof Uint8Array)||!same(d[1],chainBytes(genesis.chainId)))
    throw new Error('Invalid H3 ledger record scope')
  const result=makeRecord(genesis,{block:d[2],round:d[3],certificate:d[4],transactions:d[5]})
  check(result.tip.index===index&&same(result.bytes,bytes),'Noncanonical H3 ledger record or position')
  return result
}
/** Structural portable encoding only; finality requires independent execution. */
export function encodeH3LedgerRecord(genesis:PqH3Genesis,request:PqH3LedgerCommit):Uint8Array{return makeRecord(genesis,request).bytes}
export function decodeH3LedgerRecord(genesis:PqH3Genesis,index:bigint,raw:Uint8Array){const result=readRecord(genesis,index,raw);return {tip:result.tip,input:result.input}}
function matchResult(value:unknown,tip:PqH3LedgerTip,count:number):PqH3LedgerResult {
  const v=value as PqH3LedgerResult
  check(exact(v,['id','index','transactions'])&&v.id===tip.id&&v.index===tip.index&&v.transactions===count,'Unexpected H3 worker execution acknowledgement')
  return {id:v.id,index:v.index,transactions:v.transactions}
}
function validAnchor(anchor:PqH3LedgerTip|undefined) {
  if(anchor===undefined)return
  check(exact(anchor,['index','id'])&&typeof anchor.index==='bigint'&&anchor.index>=0n&&anchor.index<HEIGHT_LIMIT,'Invalid independently supplied H3 ledger anchor')
  assertPqH3Id(anchor.id,'block')
}
async function dedicatedRoot(input:string,create:boolean) {
  const root=resolve(input)
  check(root===input&&await realpath(dirname(root))===dirname(root),'H3 requires a canonical separate absolute data root')
  if(create)await mkdir(root,{mode:0o700})
  const stat=await lstat(root)
  check(stat.isDirectory()&&!stat.isSymbolicLink()&&(stat.mode&0o077)===0&&
    (process.getuid===undefined||stat.uid===process.getuid())&&await realpath(root)===root,'Invalid private H3 data root')
  const entries=await readdir(root)
  if(create)check(entries.length===0,'H3 creation requires a fresh root')
  else {
    check(entries.length===1&&entries[0]===DB_NAME,'Missing or unexpected H3 data directory')
    const db=join(root,DB_NAME),dbStat=await lstat(db)
    check(dbStat.isDirectory()&&!dbStat.isSymbolicLink()&&await realpath(db)===db,'Invalid H3 database directory')
    const files=await readdir(db,{withFileTypes:true})
    check(files.some(f=>f.name==='CURRENT'&&f.isFile())&&files.every(f=>f.isFile()&&!f.isSymbolicLink()),'Missing or unsafe H3 database files')
  }
  return root
}
/** Worker client always targets the installed actual Machine worker; never
 * accepts an injected command runner, caller snapshot, or external code. */
class H3Worker {
  #worker:BinaryWorker
  #closed=false
  #pending?:{id:string;resolve:(value:unknown)=>void;reject:(reason:Error)=>void;timer:ReturnType<typeof setTimeout>}
  #sequence=0
  private constructor(worker:BinaryWorker) {
    this.#worker=worker
    const fail=(reason:unknown)=>{
      this.#closed=true
      if(this.#pending){const p=this.#pending;this.#pending=undefined;clearTimeout(p.timer);p.reject(reason instanceof Error?reason:new Error('H3 worker transport closed'))}
      try{worker.terminate()}catch{}
    }
    worker.worker.on('error',fail)
    worker.worker.on('exit',()=>fail(new Error('H3 worker exited')))
    worker.onerror(fail)
    worker.onmessage((message:any)=>{
      if(message.type==='ask'){fail(new Error('Unexpected H3 worker external question'));return}
      if(message.type==='debug'||message.type==='contractError')return
      const p=this.#pending
      if(!p||message.id!==p.id){fail(new Error('Unexpected H3 worker response'));return}
      this.#pending=undefined;clearTimeout(p.timer)
      if(message.type==='response')p.resolve(message.value)
      else if(typeof message.type==='string'&&message.type.endsWith('Error'))p.reject(new Error(String(message.message)))
      else {p.reject(new Error('Invalid H3 worker response'));fail(new Error('Invalid H3 worker response'))}
    })
  }
  static async start(genesis:Uint8Array,chainId:string) {
    const path=fileURLToPath(import.meta.resolve('@leofcoin/workers/machine-worker'))
    const client=new H3Worker(await new BinaryWorker(path))
    try {check(await client.request('initH3',{genesis,expectedChainId:chainId})===true,'H3 worker initialization failed');return client}
    catch(error){client.close();throw error}
  }
  request(type:'initH3'|'applyH3'|'previewH3'|'snapshotH3'|'beginH3CheckpointImport'|'advanceH3CheckpointImport'|'appendH3CheckpointChunk'|'restoreH3Checkpoint',input?:unknown):Promise<unknown> {
    if(this.#closed||this.#pending)return Promise.reject(new Error('H3 worker unavailable or busy'))
    return new Promise((resolve,reject)=>{
      const id=String(++this.#sequence)
      const timer=setTimeout(()=>{this.#pending=undefined;this.close();reject(new Error('H3 worker response timeout'))},30000)
      this.#pending={id,resolve,reject,timer}
      try{this.#worker.postMessage({id,type,input})}catch(error){clearTimeout(timer);this.#pending=undefined;this.close();reject(error)}
    })
  }
  close() {
    this.#closed=true
    if(this.#pending){const p=this.#pending;this.#pending=undefined;clearTimeout(p.timer);p.reject(new Error('H3 worker closed'))}
    try{this.#worker.terminate()}catch{}
  }
}
/** Exclusive native LevelDB lock and synced non-overwriting block/receipt
 * records; the actual worker is disposable and rebuilt from the exact prefix.
 * Independent anchor protects against known-prefix rollback; a malicious
 * deletion of all tail evidence cannot be detected without an outside pin. */
export class PqH3Ledger {
  #chainId:string
  #genesis:PqH3Genesis
  #genesisBytes:Uint8Array
  #store:Store
  #worker:H3Worker
  #membership:H3Membership|undefined
  #gatewayAccess:H3GatewayRegistry|undefined
  #payments:H3CertifiedPayments|undefined
  #paymentsTimestamp:number|undefined
  #contracts:Readonly<Record<string,H3PublishedContract>>|undefined
  #epochs=new Map<bigint,H3Membership>()
  #records:(PqH3LedgerTip & {receipt:Uint8Array})[]=[]
  #queue:Promise<unknown>=Promise.resolve()
  #closed=false
  #poisoned=false
  #checkpointParent?:VerifiedH3Certificate
  #checkpointBundle?:ReturnType<typeof verifyH3CheckpointCacheBundle>
  private constructor(genesis:PqH3Genesis,genesisBytes:Uint8Array,store:Store,worker:H3Worker){this.#genesis=genesis;this.#genesisBytes=Uint8Array.from(genesisBytes);this.#chainId=genesis.chainId;this.#store=store;this.#worker=worker;if(genesis.validatorPolicy)this.#membership=initializeH3Membership(genesis);if(genesis.contractPolicy)this.#contracts=Object.freeze({})}
  static create(root:string,genesisBytes:Uint8Array,expectedChainId:string) {
    return PqH3Ledger.#start(root,genesisBytes,expectedChainId,true)
  }
  static open(root:string,genesisBytes:Uint8Array,expectedChainId:string,minimumTip?:PqH3LedgerTip){
    return PqH3Ledger.#start(root,genesisBytes,expectedChainId,false,minimumTip)
  }
  static async #start(root:string,genesisBytes:Uint8Array,expectedChainId:string,create:boolean,minimumTip?:PqH3LedgerTip){
    const artifact=bounded(genesisBytes,4*1024*1024),pinned=validatePqH3Genesis(artifact,expectedChainId)
    validAnchor(minimumTip)
    const anchor=minimumTip?{...minimumTip}:undefined
    const marker=encodeValue(['h3-ledger-genesis:v1',artifact],{maxBytes:4*1024*1024+1024})
    const directory=await dedicatedRoot(root,create)
    const store=new Store()
    let worker:H3Worker|undefined
    try{
      await store.init(DB_NAME,directory,1,false,false)
      await store.db.open()
      if(create){
        check((await store.keys(1)).length===0,'H3 creation requires empty native store')
        check(await store.reserveUnique(GENESIS_KEY,marker)==='new','H3 genesis marker already exists')
      }else check(same(await store.get(GENESIS_KEY),marker),'H3 durable genesis pin mismatch')
      worker=await H3Worker.start(artifact,pinned.chainId)
      const ledger=new PqH3Ledger(pinned,artifact,store,worker)
      await ledger.#recover(anchor,artifact)
      return ledger
    }catch(error){worker?.close();try{await store.db?.close()}catch{};throw error}
  }
  async #paymentContext(index:bigint):Promise<PaymentContext|undefined>{
    if(!h3PaymentsEnabledAt(this.#genesis,index))return undefined
    // Capture the actual pre-activation native escrow before executing the
    // first active block; never treat old unassigned deposits as channel funds.
    const baseline=this.#payments?.escrowBaseline??paymentEscrowBalance(this.#genesis,await this.#snapshot())
    const previousTime=this.#paymentsTimestamp??(index>0n?inspectH3BlockTimestamp(this.#genesis,(await this.#readStored(index-1n)).input.block):0)
    return {baseline,previousTime}
  }
  #advanceMembership(record:ReturnType<typeof makeRecord>,paymentContext?:PaymentContext){
    const index=record.tip.index
    const gatewayEnabled=h3GatewayEnabledAt(this.#genesis,index)
    const paymentsEnabled=h3PaymentsEnabledAt(this.#genesis,index)
    if(!this.#membership&&!this.#contracts&&!gatewayEnabled&&!paymentsEnabled)return
    let next=this.#membership,registry=this.#contracts,gateway=gatewayEnabled?this.#gatewayAccess??initializeH3GatewayRegistry(this.#genesis):undefined
    const transactions=record.input.transactions.map(raw=>verifyH3Transaction(this.#genesis,raw))
    const paymentTimestamp=paymentsEnabled?inspectH3BlockTimestamp(this.#genesis,record.input.block):undefined
    check(!paymentsEnabled||paymentContext!==undefined,'Missing independent certified payment context')
    // Worker independently executed actual balances; derive the same ordered
    // registry transition and certified clock without trusting worker state.
    const payments=paymentsEnabled?replayH3CertifiedPayments(this.#genesis,this.#payments,transactions,index,paymentTimestamp!,paymentContext!.previousTime,paymentContext!.baseline):undefined
    if(next&&!this.#epochs.has(next.epoch))this.#epochs.set(next.epoch,next)
    for(const tx of transactions){
      // The independent native execution worker already checked spendable
      // balances atomically. This local replay derives only the proof context.
      if(tx.method==='validator-admission'){check(next,'Missing H3 admission state');next=applyH3Admission(this.#genesis,next!,tx,(1n<<256n)-1n).membership}
      else if(isH3PaymentOperation(tx)){check(paymentsEnabled,'Unexpected preactivation native payment operation')}
      else if(tx.method==='gateway-access'){if(!gateway)throw Error('Missing active H3 gateway registry');gateway=applyH3GatewayAccess(this.#genesis,gateway,tx,index)}
      else if(tx.method==='deploy-contract'){check(registry,'Missing H3 contract registry');assertH3DeploymentAdmissible(this.#genesis,tx,registry!,1n);registry=Object.freeze({...registry,[tx.contract.address]:tx.contract})}
    }
    if(next)this.#membership=advanceH3Membership(this.#genesis,next,index)
    this.#contracts=registry
    this.#gatewayAccess=gateway?advanceH3GatewayRegistry(this.#genesis,gateway,index):undefined
    this.#payments=payments
    this.#paymentsTimestamp=paymentTimestamp
  }
  #contextAt(height:bigint):PqH3Genesis|H3MembershipRoster{
    const next=BigInt(this.#records.length)
    check(typeof height==='bigint'&&height>=0n&&height<=next,'H3 roster outside verified ledger prefix')
    if(!this.#membership)return this.#genesis
    const prior=height===next?this.#membership:this.#epochs.get(height/BigInt(this.#genesis.validatorPolicy!.epochBlocks))
    check(prior,'Missing certified H3 epoch context')
    return h3MembershipRoster(this.#genesis,prior!,height)
  }
  proofContextAt(height:bigint){return this.#run(async()=>{await this.#snapshot();return this.#contextAt(height)})}
  async #recover(anchor:PqH3LedgerTip|undefined,genesisBytes:Uint8Array){
    // Stream the durable key namespace rather than loading every historic
    // record/key into one bounded lifetime array. Existing four-digit keys
    // remain byte-for-byte unchanged; larger indices use their canonical
    // decimal representation and are replayed numerically, not lexically.
    let blocks=0n,receipts=0n,genesisPresent=false
    for await(const key of this.#store.db.keys()){
      if(key===GENESIS_KEY){check(!genesisPresent,'Duplicate genesis marker');genesisPresent=true;continue}
      if(key===CHECKPOINT_KEY)continue
      const m=/^(block|receipt):([0-9]{4,16})$/.exec(key)
      check(m,'Unknown H3 durable key')
      const index=BigInt(m![2]),kind=m![1] as 'block'|'receipt'
      check(key===keyAt(kind,index),'Noncanonical H3 durable index key')
      if(kind==='block')blocks++;else receipts++
    }
    check(genesisPresent&&blocks<=HEIGHT_LIMIT,'Invalid H3 durable key set')
    let missingReceipt:{key:string;bytes:Uint8Array}|undefined,seenReceipts=0n
    if(blocks&&h3LocalCheckpointRootId(this.#genesis)&&await this.#store.has(CHECKPOINT_KEY)){
      try{await this.#restoreCheckpoint(await this.#store.get(CHECKPOINT_KEY),blocks);seenReceipts=BigInt(this.#records.length)}catch{
        this.#worker.close();this.#worker=await H3Worker.start(genesisBytes,this.#chainId);this.#records=[];this.#epochs.clear();this.#checkpointParent=undefined;this.#checkpointBundle=undefined;this.#membership=this.#genesis.validatorPolicy?initializeH3Membership(this.#genesis):undefined;this.#contracts=this.#genesis.contractPolicy?Object.freeze({}):undefined;this.#gatewayAccess=undefined;this.#payments=undefined;this.#paymentsTimestamp=undefined
      }
    }
    for(let index=BigInt(this.#records.length);index<blocks;index++){
      const blockKey=keyAt('block',index),receiptKey=keyAt('receipt',index)
      check(await this.#store.has(blockKey),'Missing or noncontiguous H3 durable block')
      const record=readRecord(this.#genesis,index,await this.#store.get(blockKey))
      const receiptPresent=await this.#store.has(receiptKey)
      if(receiptPresent){check(same(await this.#store.get(receiptKey),record.receipt),'Corrupt H3 durable receipt');seenReceipts++}
      else check(index===blocks-1n,'Missing H3 durable receipt before later block')
      const paymentContext=await this.#paymentContext(index)
      matchResult(await this.#worker.request('applyH3',record.input),record.tip,record.input.transactions.length)
      if(!receiptPresent)missingReceipt={key:receiptKey,bytes:record.receipt}
      this.#advanceMembership(record,paymentContext)
      this.#records.push({...record.tip,receipt:Uint8Array.from(record.receipt)})
    }
    check(seenReceipts===receipts,'Unknown H3 orphan receipt')
    if(anchor)check(this.#records[Number(anchor.index)]?.id===anchor.id,'H3 durable prefix does not contain independently pinned tip')
    await this.#snapshot()
    if(missingReceipt)await this.#store.reserveUnique(missingReceipt.key,missingReceipt.bytes)
  }
  async #restoreCheckpoint(artifact:Uint8Array,blocks:bigint){
    const bundle=verifyH3CheckpointCacheBundle(this.#genesis,artifact),{proof,authenticated}=bundle,height=proof.height
    check(height<blocks,'Checkpoint missing retained ledger prefix')
    // Authenticate every retained header/body through target's backward hash
    // chain and exact body IDs. Receipts are checked for corruption, not used as
    // state authority. No old PQ certificate revalidation or VM execution.
    let expected=proof.blockId;const records:(PqH3LedgerTip & {receipt:Uint8Array})[]=[]
    for(let index=height;index>=0n;index--){
      const record=readRecord(this.#genesis,index,await this.#store.get(keyAt('block',index)))
      check(record.tip.id===expected&&await this.#store.has(keyAt('receipt',index))&&same(await this.#store.get(keyAt('receipt',index)),record.receipt),'Checkpoint archived ledger ancestry or receipt mismatch')
      const block=inspectH3BlockIdentity(this.#genesis,record.input.block),signed=decodeValue(record.input.block,limits) as any[],header=decodeValue(signed[1],limits) as any[],ids=header[5]
      check(Array.isArray(ids)&&ids.length===record.input.transactions.length&&ids.every((id:Uint8Array,i:number)=>id instanceof Uint8Array&&id.length===64&&pqH3ContentId('transaction',record.input.transactions[i],this.#chainId).slice(-128)===bytesToHex(id)),'Checkpoint archived ledger body mismatch')
      records[Number(index)]={...record.tip,receipt:Uint8Array.from(record.receipt)};expected=block.previousHash
    }
    check(expected==='0x0','Checkpoint archived ledger genesis mismatch')
    const target=readRecord(this.#genesis,height,await this.#store.get(keyAt('block',height))),parent=verifyH3CheckpointParent(this.#genesis,proof,target.input),membership=restoreH3CheckpointMembership(this.#genesis,proof,authenticated.raw),state=authenticated.state as PqH3LedgerSnapshot
    // Derive historical proof rosters using only the authenticated admission
    // transaction bodies. No user balance/contract state is replayed here.
    const epochs=new Map<bigint,H3Membership>();let prior=initializeH3Membership(this.#genesis)
    for(let i=0n;i<=height;i++){const record=readRecord(this.#genesis,i,await this.#store.get(keyAt('block',i)));check(record.tip.id===records[Number(i)].id&&same(record.receipt,records[Number(i)].receipt),'Checkpoint archive changed during membership derivation');if(!epochs.has(prior.epoch))epochs.set(prior.epoch,prior);for(const raw of record.input.transactions){const tx=verifyH3Transaction(this.#genesis,raw);if(tx.method==='validator-admission')prior=applyH3Admission(this.#genesis,prior,tx,(1n<<256n)-1n).membership}prior=advanceH3Membership(this.#genesis,prior,i)}
    check(same(encodeValue(prior),encodeValue(membership)),'Checkpoint historic membership mismatch')
    await this.#worker.request('beginH3CheckpointImport',{root:bundle.root});for(const certificate of bundle.proofs)await this.#worker.request('advanceH3CheckpointImport',{certificate});for(const chunk of bundle.chunks)await this.#worker.request('appendH3CheckpointChunk',{chunk})
    const ack=await this.#worker.request('restoreH3Checkpoint',{record:target.input}) as any;check(ack?.id===proof.blockId&&ack.index===height&&ack.restored===true,'Checkpoint restore worker acknowledgement mismatch')
    this.#records=records;this.#epochs=epochs;this.#membership=membership;this.#contracts=state.contracts;this.#gatewayAccess=state.gatewayAccess;this.#payments=h3PaymentsEnabledAt(this.#genesis,height)?normalizeH3CertifiedPayments(this.#genesis,state.payments!):undefined;check(!!this.#payments===Object.hasOwn(state,'payments'),'Checkpoint native payment activation mismatch');this.#paymentsTimestamp=this.#payments?parent.block.timestamp:undefined;this.#checkpointParent=parent;this.#checkpointBundle=bundle
    check(same(encodeValue(await this.#snapshot(),{maxBytes:64*1024*1024,maxDepth:32,maxNodes:2000000}),authenticated.raw),'Checkpoint ledger state mismatch')
  }
  /** Real current ledger state must independently match the entire sidecar
   * before writing. A corrupt cache can be replaced only after actual replay.
   * LevelDB exclusive lock + synchronous put makes update atomic. */
  saveCheckpoint(artifact:Uint8Array){return this.#run(async()=>{
    const bundle=verifyH3CheckpointCacheBundle(this.#genesis,artifact,this.#checkpointBundle),{proof,authenticated}=bundle,tip=this.#tip();check(proof.height<=tip.index,'Checkpoint ahead of verified local ledger');const record=await this.#readStored(proof.height);check(record.tip.id===proof.blockId,'Checkpoint differs from retained local history');verifyH3CheckpointParent(this.#genesis,proof,record.input);if(proof.height===tip.index)check(same(encodeValue(await this.#snapshot(),{maxBytes:64*1024*1024,maxDepth:32,maxNodes:2000000}),authenticated.raw),'Checkpoint differs from independently executed local ledger')
    if(await this.#store.has(CHECKPOINT_KEY)){let prior=this.#checkpointBundle?.proof;try{prior??=verifyH3CheckpointCacheBundle(this.#genesis,await this.#store.get(CHECKPOINT_KEY)).proof}catch{}if(prior)check(prior.height<proof.height||prior.height===proof.height&&prior.id===proof.id,'Checkpoint cache rollback or conflict')}
    await this.#store.db.put(CHECKPOINT_KEY,artifact,{sync:true});check(same(await this.#store.get(CHECKPOINT_KEY),artifact),'Checkpoint cache durable readback failed');this.#checkpointBundle=bundle;return true
  })}
  /** Verified branded ancestor produced only by a successful checkpoint import;
   * consensus driver independently verifies every subsequent record. */
  checkpointForPeer(){return this.#checkpointBundle}
  recoveryCheckpointParent(){return this.#run(async()=>this.#checkpointParent)}
  get chainId(){return this.#chainId}
  #run<T>(fn:()=>Promise<T>):Promise<T>{
    const operation=this.#queue.then(async()=>{if(this.#closed||this.#poisoned)throw new Error('H3 ledger closed or must be reopened');return fn()})
    this.#queue=operation.then(()=>{},()=>{})
    return operation
  }
  #poison(){this.#poisoned=true;this.#worker.close()}
  #tip():PqH3LedgerTip{
    const tip=this.#records.at(-1)
    return tip?{index:tip.index,id:tip.id}:{index:-1n,id:'0x0'}
  }
  async #snapshot():Promise<PqH3LedgerSnapshot>{
    const snapshot=await this.#worker.request('snapshotH3') as WorkerSnapshot
    const tip=this.#tip()
    check(snapshot?.profile===PQ_H3_PROFILE&&snapshot.chainId===this.#chainId&&snapshot.tip===tip.id&&
      snapshot.snapshot?.lastBlock?.hash===tip.id&&BigInt(snapshot.snapshot.lastBlock.index)===tip.index&&
      snapshot.snapshot?.info?.totalBlocks===BigInt(this.#records.length)&&Array.isArray(snapshot.nonces)&&
      Array.isArray(snapshot.committed),'H3 worker state does not match durable tip')
    check(this.#membership?same(encodeValue(this.#membership),encodeValue(snapshot.membership)):snapshot.membership===undefined,'H3 independent membership replay mismatch')
    check(this.#contracts?same(encodeValue(this.#contracts),encodeValue(snapshot.contracts)):snapshot.contracts===undefined,'H3 independent contract replay mismatch')
    check(!Object.hasOwn(snapshot,'gatewayAccess')&&(this.#gatewayAccess?snapshot.gatewayAccessDigest instanceof Uint8Array&&same(h3GatewayRegistryDigest(this.#genesis,this.#gatewayAccess),snapshot.gatewayAccessDigest):!Object.hasOwn(snapshot,'gatewayAccessDigest')),'H3 independent gateway replay mismatch')
    paymentSnapshotMatches(this.#genesis,this.#payments,snapshot,tip.index)
    // Keep preactivation snapshot schema and field ordering byte-for-byte unchanged.
    if(this.#payments){
      const {gatewayAccessDigest,paymentsDigest,paymentEscrowBaseline,...rest}=snapshot
      return {...rest,...(this.#gatewayAccess?{gatewayAccess:this.#gatewayAccess}:{}),payments:this.#payments}
    }
    if(this.#gatewayAccess){const {gatewayAccessDigest,...rest}=snapshot;return {...rest,gatewayAccess:this.#gatewayAccess}}
    return snapshot
  }
  async #snapshotBytes(){
    const snap=await this.#snapshot()
    if(snap.payments){
      const {gatewayAccess,payments,...rest}=snap
      return encodeValue({...rest,...(gatewayAccess?{gatewayAccessDigest:h3GatewayRegistryDigest(this.#genesis,gatewayAccess)}:{}),paymentsDigest:h3CertifiedPaymentsDigest(this.#genesis,payments),paymentEscrowBaseline:payments.escrowBaseline})
    }
    if(!snap.gatewayAccess)return encodeValue(snap)
    const {gatewayAccess,...rest}=snap;return encodeValue({...rest,gatewayAccessDigest:h3GatewayRegistryDigest(this.#genesis,gatewayAccess)})
  }
  snapshot(){return this.#run(async()=>{try{return await this.#snapshot()}catch(error){this.#poison();throw error}})}
  tip(){return this.#run(async()=>this.#tip())}
  async #readStored(index:bigint){
    const cached=this.#records[Number(index)]
    if(!cached)throw new Error('H3 durable record unavailable')
    try{
      const record=readRecord(this.#genesis,index,await this.#store.get(keyAt('block',index)))
      check(record.tip.id===cached.id&&same(record.receipt,cached.receipt)&&
        same(record.receipt,await this.#store.get(keyAt('receipt',index))),'H3 durable record changed')
      return record
    }catch(error){this.#poison();throw error}
  }
  /** Returns fresh exact canonical committed bytes for a bounded sync path. */
  record(index:bigint):Promise<PqH3LedgerCommit>{
    return this.#run(async()=>{
      keyAt('block',index)
      return (await this.#readStored(index)).input
    })
  }
  async #preview(request:PqH3LedgerPreview,expected:PqH3LedgerTip):Promise<PqH3LedgerPreviewResult>{
      let before:Uint8Array
      try{before=await this.#snapshotBytes()}catch(error){this.#poison();throw error}
      let result:unknown,failed:unknown
      try{result=await this.#worker.request('previewH3',request)}catch(error){failed=error}
      try{check(same(before,await this.#snapshotBytes()),'H3 preview altered durable execution state')}
      catch(error){this.#poison();throw error}
      if(failed)throw failed
      try{
        const v=result as PqH3LedgerPreviewResult
        check(exact(v,['id','index','round','parent','transactions','preview'])&&v.id===expected.id&&v.index===expected.index&&
          v.round===request.round&&v.parent===this.#tip().id&&v.transactions===request.transactions.length&&v.preview===true,'Invalid H3 preview acknowledgement')
        return {...v}
      }catch(error){this.#poison();throw error}
  }
  async preview(input:PqH3LedgerPreview):Promise<PqH3LedgerPreviewResult>{
    return PqH3Ledger.withVerifiedPreview(this,input,async result=>result)
  }
  /** Trusted local validator integration, not peer-facing callbacks. Hold
   * the ledger queue through the action, so a commit cannot race signing. */
  static async withCurrentTip<T>(ledger:PqH3Ledger,action:(tip:Readonly<PqH3LedgerTip>,context:PqH3Genesis|H3MembershipRoster)=>Promise<T>):Promise<T>{
    return ledger.#run(async()=>{
      try{await ledger.#snapshot()}catch(error){ledger.#poison();throw error}
      return action(Object.freeze(ledger.#tip()),ledger.#contextAt(BigInt(ledger.#records.length)))
    })
  }
  /** Only a fully replayed actual ledger can establish this local anchor. */
  checkpointReplayAnchor(height?:bigint){return this.#run(async()=>{
    await this.#snapshot();const tip=this.#tip(),at=height??tip.index;check(at>=0n&&at<=tip.index,'Missing local checkpoint anchor')
    const current=this.#contextAt(at),next=this.#contextAt(at+1n)
    check(isH3MembershipRoster(current)&&isH3MembershipRoster(next),'Checkpoint requires authenticated dynamic roster')
    return createH3CheckpointAnchorFromReplayRecord(this.#genesis,(await this.#readStored(at)).input,current as H3MembershipRoster,next as H3MembershipRoster)
  })}
  /** Keep actual finalized tip, independently-derived roster and whole worker
   * snapshot under the same ledger lock; no untrusted supplied descriptor. */
  static withCheckpointSnapshot<T>(ledger:PqH3Ledger,anchor:H3CheckpointAnchor,action:(value:CheckpointSigningValue)=>Promise<T>):Promise<T>{
    return ledger.#run(async()=>{
      const snap=await ledger.#snapshot(),tip=ledger.#tip();check(tip.index>=0n,'Missing checkpoint tip')
      const current=ledger.#contextAt(tip.index),next=ledger.#contextAt(tip.index+1n)
      check(isH3MembershipRoster(current)&&isH3MembershipRoster(next)&&current.rosterDigest===anchor.rosterDigest&&anchor.chainId===ledger.#chainId,'Checkpoint anchor does not match local verified roster')
      check(ledger.#records[Number(anchor.height)]?.id===anchor.blockId,'Checkpoint anchor absent from local verified history')
      const context=current as H3MembershipRoster,post=next as H3MembershipRoster
      // Explicit resource policy for this implementation; exceeding it never
      // blocks ordinary block verification. Future streaming state encoding
      // can grow without imposing a chain lifetime limit.
      const chunks=h3CheckpointChunks(encodeValue(snap,{maxBytes:64*1024*1024,maxDepth:32,maxNodes:2000000}))
      const descriptor=Object.freeze({height:tip.index,blockId:tip.id,nextKeys:Object.freeze(post.committee.map(a=>post.committeeKeys[a])),state:chunks.manifest})
      const unsigned=h3CheckpointSigningBytes(anchor,descriptor)
      return action({descriptor,unsigned,context,chunks})
    })
  }
  /** Recover a missed epoch sidecar without blocking the live signing journal
   * or live ledger queue during history execution. A fresh worker verifies the
   * exact immutable local records (or an already certified older checkpoint
   * plus its tail), producing a private signing capability, never raw authority. */
  async prepareHistoricalCheckpoint(anchor:H3CheckpointAnchor,height:bigint):Promise<PreparedH3Checkpoint>{
    const captured=await this.#run(async()=>{
      const tip=this.#tip();check(height>=0n&&height<=tip.index&&this.#records[Number(anchor.height)]?.id===anchor.blockId,'Historical checkpoint anchor missing')
      const context=this.#contextAt(height),post=this.#contextAt(height+1n)
      check(isH3MembershipRoster(context)&&isH3MembershipRoster(post)&&context.rosterDigest===anchor.rosterDigest&&(height+1n)%BigInt(this.#genesis.validatorPolicy!.epochBlocks)===0n,'Historical checkpoint not exact epoch boundary')
      const membership=height===tip.index?this.#membership:this.#epochs.get((height+1n)/BigInt(this.#genesis.validatorPolicy!.epochBlocks));check(membership,'Missing historical membership proof')
      const cached=this.#checkpointBundle&&this.#checkpointBundle.proof.height<height?this.#checkpointBundle:undefined
      return {context:context as H3MembershipRoster,post:post as H3MembershipRoster,membership:membership!,blockId:this.#records[Number(height)].id,cached}
    })
    const worker=await H3Worker.start(this.#genesisBytes,this.#chainId);let from=0n,gateway:H3GatewayRegistry|undefined,payments:H3CertifiedPayments|undefined,paymentTimestamp:number|undefined
    try{
      if(captured.cached){const b=captured.cached;await worker.request('beginH3CheckpointImport',{root:b.root});for(const certificate of b.proofs)await worker.request('advanceH3CheckpointImport',{certificate});for(const chunk of b.chunks)await worker.request('appendH3CheckpointChunk',{chunk});const ack=await worker.request('restoreH3Checkpoint',{record:await this.record(b.proof.height)}) as any;check(ack?.id===b.proof.blockId&&ack.index===b.proof.height&&ack.restored===true,'Historical checkpoint prior restore failed');from=b.proof.height+1n;gateway=(b.authenticated.state as PqH3LedgerSnapshot).gatewayAccess;const cachedState=b.authenticated.state as PqH3LedgerSnapshot;payments=h3PaymentsEnabledAt(this.#genesis,b.proof.height)?normalizeH3CertifiedPayments(this.#genesis,cachedState.payments!):undefined;check(!!payments===Object.hasOwn(cachedState,'payments'),'Historical checkpoint native payment activation mismatch');paymentTimestamp=payments?inspectH3BlockTimestamp(this.#genesis,(await this.record(b.proof.height)).block):undefined}
      for(let i=from;i<=height;i++){
        const record=await this.record(i),expected=blockIdentity(this.#genesis,record.block)
        let paymentContext:PaymentContext|undefined
        if(h3PaymentsEnabledAt(this.#genesis,i)){
          let baseline=payments?.escrowBaseline
          if(baseline===undefined){
            const prior=await worker.request('snapshotH3') as WorkerSnapshot
            check(prior.chainId===this.#chainId&&prior.profile===PQ_H3_PROFILE&&BigInt(prior.snapshot.lastBlock.index)===i-1n,'Historical payment escrow baseline scope mismatch')
            paymentSnapshotMatches(this.#genesis,undefined,prior,i-1n)
            baseline=paymentEscrowBalance(this.#genesis,prior)
          }
          paymentContext={baseline,previousTime:paymentTimestamp??(i>0n?inspectH3BlockTimestamp(this.#genesis,(await this.record(i-1n)).block):0)}
        }
        matchResult(await worker.request('applyH3',record),expected,record.transactions.length)
        if(paymentContext){
          paymentTimestamp=inspectH3BlockTimestamp(this.#genesis,record.block)
          payments=replayH3CertifiedPayments(this.#genesis,payments,record.transactions.map(raw=>verifyH3Transaction(this.#genesis,raw)),i,paymentTimestamp,paymentContext.previousTime,paymentContext.baseline)
        }
        if(h3GatewayEnabledAt(this.#genesis,i)){gateway??=initializeH3GatewayRegistry(this.#genesis);for(const raw of record.transactions){const tx=verifyH3Transaction(this.#genesis,raw);if(tx.method==='gateway-access')gateway=applyH3GatewayAccess(this.#genesis,gateway,tx,i)}gateway=advanceH3GatewayRegistry(this.#genesis,gateway,i)}
      }
      const snapshot=await worker.request('snapshotH3') as WorkerSnapshot,{gatewayAccessDigest,paymentsDigest,paymentEscrowBaseline,...rest}=snapshot
      check(snapshot.tip===captured.blockId&&snapshot.chainId===this.#chainId&&same(encodeValue(snapshot.membership),encodeValue(captured.membership))&&(!gateway?gatewayAccessDigest===undefined:gatewayAccessDigest instanceof Uint8Array&&same(gatewayAccessDigest,h3GatewayRegistryDigest(this.#genesis,gateway))),'Historical worker reconstructed unexpected state')
      paymentSnapshotMatches(this.#genesis,payments,snapshot,height)
      const chunks=h3CheckpointChunks(encodeValue({...rest,...(gateway?{gatewayAccess:gateway}:{}),...(payments?{payments}:{})},{maxBytes:64*1024*1024,maxDepth:32,maxNodes:2000000})),descriptor=Object.freeze({height,blockId:captured.blockId,nextKeys:Object.freeze(captured.post.committee.map(a=>captured.post.committeeKeys[a])),state:chunks.manifest}),unsigned=h3CheckpointSigningBytes(anchor,descriptor)
      const prepared=Object.freeze({height,blockId:captured.blockId,anchorId:anchor.id});preparedCheckpoints.set(prepared,{ledger:this,anchor,value:{descriptor,unsigned,context:captured.context,chunks}});return prepared
    }finally{worker.close()}
  }
  static withPreparedCheckpoint<T>(ledger:PqH3Ledger,anchor:H3CheckpointAnchor,prepared:PreparedH3Checkpoint,action:(value:CheckpointSigningValue)=>Promise<T>):Promise<T>{
    return ledger.#run(async()=>{const p=preparedCheckpoints.get(prepared);check(p?.ledger===ledger&&p.anchor===anchor&&prepared.anchorId===anchor.id&&ledger.#records[Number(prepared.height)]?.id===prepared.blockId,'Independently executed historical checkpoint required');const context=ledger.#contextAt(prepared.height);check(isH3MembershipRoster(context)&&context.rosterDigest===p!.value.context.rosterDigest,'Historical checkpoint roster changed');return action(p!.value)})
  }
  static withJournalCompaction<T>(ledger:PqH3Ledger,action:(tip:Readonly<PqH3LedgerTip>,lookup:(height:bigint)=>Promise<{height:bigint;blockId:string;rosterDigest:string|null}>)=>Promise<T>):Promise<T>{
    return ledger.#run(async()=>{await ledger.#snapshot();return action(Object.freeze(ledger.#tip()),async height=>{const record=await ledger.#readStored(height),context=ledger.#contextAt(height+1n);return {height,blockId:record.tip.id,rosterDigest:isH3MembershipRoster(context)?context.rosterDigest:null}})})
  }
  static async withVerifiedPreview<T>(ledger:PqH3Ledger,input:PqH3LedgerPreview,
    action:(preview:Readonly<PqH3LedgerPreviewResult>,tip:Readonly<PqH3LedgerTip>,context:PqH3Genesis|H3MembershipRoster)=>Promise<T>):Promise<T>{
    const request=previewSnapshot(input),expected=blockIdentity(ledger.#genesis,request.block)
    return ledger.#run(async()=>action(Object.freeze(await ledger.#preview(request,expected)),Object.freeze(ledger.#tip()),ledger.#contextAt(BigInt(ledger.#records.length))))
  }
  async commit(input:PqH3LedgerCommit):Promise<PqH3LedgerResult>{
    const record=makeRecord(this.#genesis,input)
    return this.#run(async()=>{
      const index=record.tip.index,key=keyAt('block',index),receipt=keyAt('receipt',index)
      if(index<BigInt(this.#records.length)){
        const existing=await this.#readStored(index)
        check(same(record.bytes,existing.bytes)&&same(record.receipt,existing.receipt),'Conflicting H3 durable block retry')
        return {...record.tip,transactions:record.input.transactions.length}
      }
      check(index===BigInt(this.#records.length),'H3 durable block must extend contiguous tip')
      let before:Uint8Array,paymentContext:PaymentContext|undefined
      try{before=await this.#snapshotBytes();paymentContext=await this.#paymentContext(index)}catch(error){this.#poison();throw error}
      let result:PqH3LedgerResult
      try{result=matchResult(await this.#worker.request('applyH3',record.input),record.tip,record.input.transactions.length)}
      catch(error){
        try{check(same(before,await this.#snapshotBytes()),'Failed H3 apply changed durable state')}catch{this.#poison()}
        throw error
      }
      // Never publish the worker's advanced state before BOTH sync writes.
      // If either fails, discard the worker; on restart exact records replay.
      try{
        await this.#store.reserveUnique(key,record.bytes)
        await this.#store.reserveUnique(receipt,record.receipt)
        this.#advanceMembership(record,paymentContext)
        this.#records.push({...record.tip,receipt:Uint8Array.from(record.receipt)})
        await this.#snapshot()
        return result
      }catch(error){this.#poison();throw error}
    })
  }
  close():Promise<void>{
    const operation=this.#queue.then(async()=>{if(this.#closed)return;this.#closed=true;this.#worker.close();await this.#store.db.close()})
    this.#queue=operation.then(()=>{},()=>{})
    return operation
  }
}
