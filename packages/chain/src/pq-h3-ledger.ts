/** Restricted native H3 ledger for isolated private testnet integration.
 * Only real verified certificates and executable native transfers; never a
 * legacy root or caller-provided checkpoint. No network or signing authority. */
import { mkdir, lstat, realpath, readdir } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { encodeValue, decodeValue } from '@leofcoin/binary'
import { hexToBytes } from '@noble/hashes/utils.js'
import { sha3_512 } from '@noble/hashes/sha3.js'
import Store from '@leofcoin/storage/store'
import BinaryWorker from '@leofcoin/workers/binary-worker'
import { validatePqH3Genesis, type PqH3Genesis } from '@leofcoin/lib/pq-h3-genesis'
import { PQ_H3_PROFILE, PQ_H3_ID_PREFIX, PQ_H3_MAX_TRANSACTION_BYTES, PQ_H3_HEIGHT_LIMIT, assertPqH3Id } from '@leofcoin/lib/pq-h3-profile'
import { H3_MAX_BLOCK_BYTES, H3_MAX_CERTIFICATE_BYTES, H3_MAX_BLOCK_TRANSACTIONS, H3_MAX_ROUND_PROPOSAL_BYTES, inspectH3BlockIdentity } from '@leofcoin/lib/pq-h3-consensus'

export type PqH3LedgerBody={block:Uint8Array;round:bigint;transactions:Uint8Array[]}
export type PqH3LedgerCommit=PqH3LedgerBody & {certificate:Uint8Array}
export type PqH3LedgerPreview=PqH3LedgerBody & {proposal:Uint8Array}
export type PqH3LedgerTip={index:bigint;id:string}
export type PqH3LedgerResult=PqH3LedgerTip & {transactions:number}
export type PqH3LedgerPreviewResult=PqH3LedgerResult & {round:bigint;parent:string;preview:true}
import {h3GatewayEnabledAt,initializeH3GatewayRegistry,applyH3GatewayAccess,advanceH3GatewayRegistry,h3GatewayRegistryDigest,type H3GatewayRegistry} from '@leofcoin/lib/pq-h3-gateway-access'
import { advanceH3Membership,applyH3Admission,h3MembershipRoster,initializeH3Membership,type H3Membership,type H3MembershipRoster } from '@leofcoin/lib/pq-h3-validator-admission'
import { verifyH3Transaction,assertH3DeploymentAdmissible,type H3PublishedContract } from '@leofcoin/lib/pq-h3-transactions'
export type PqH3LedgerSnapshot={
  profile:typeof PQ_H3_PROFILE;chainId:string;tip:string;nonces:[string,number][];committed:string[]
  membership?:H3Membership
  contracts?:Record<string,H3PublishedContract>
  gatewayAccess?:H3GatewayRegistry
  snapshot:{lastBlock:{index:number|bigint;hash:string;previousHash:string};states:Record<string,unknown>;info:Record<string,bigint>}
}
type WorkerSnapshot=Omit<PqH3LedgerSnapshot,'gatewayAccess'>&{gatewayAccessDigest?:Uint8Array}
const DB_NAME='h3-ledger'
const GENESIS_KEY='genesis'
const HEIGHT_LIMIT=PQ_H3_HEIGHT_LIMIT
export const MAX_H3_RECORD_BYTES=256*1024
const limits={maxBytes:MAX_H3_RECORD_BYTES,maxDepth:8,maxNodes:64}
const same=(a:Uint8Array,b:Uint8Array)=>a.length===b.length&&a.every((v,i)=>v===b[i])
const check=(condition:unknown,message:string)=>{if(!condition)throw new Error(message)}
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
  request(type:'initH3'|'applyH3'|'previewH3'|'snapshotH3',input?:unknown):Promise<unknown> {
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
  #store:Store
  #worker:H3Worker
  #membership:H3Membership|undefined
  #gatewayAccess:H3GatewayRegistry|undefined
  #contracts:Readonly<Record<string,H3PublishedContract>>|undefined
  #epochs=new Map<bigint,H3Membership>()
  #records:(PqH3LedgerTip & {receipt:Uint8Array})[]=[]
  #queue:Promise<unknown>=Promise.resolve()
  #closed=false
  #poisoned=false
  private constructor(genesis:PqH3Genesis,store:Store,worker:H3Worker){this.#genesis=genesis;this.#chainId=genesis.chainId;this.#store=store;this.#worker=worker;if(genesis.validatorPolicy)this.#membership=initializeH3Membership(genesis);if(genesis.contractPolicy)this.#contracts=Object.freeze({})}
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
      const ledger=new PqH3Ledger(pinned,store,worker)
      await ledger.#recover(anchor)
      return ledger
    }catch(error){worker?.close();try{await store.db?.close()}catch{};throw error}
  }
  #advanceMembership(record:ReturnType<typeof makeRecord>){
    const index=record.tip.index
    const gatewayEnabled=h3GatewayEnabledAt(this.#genesis,index)
    if(!this.#membership&&!this.#contracts&&!gatewayEnabled)return
    let next=this.#membership,registry=this.#contracts,gateway=gatewayEnabled?this.#gatewayAccess??initializeH3GatewayRegistry(this.#genesis):undefined
    if(next&&!this.#epochs.has(next.epoch))this.#epochs.set(next.epoch,next)
    for(const raw of record.input.transactions){
      const tx=verifyH3Transaction(this.#genesis,raw)
      // The independent native execution worker already checked spendable
      // balances atomically. This local replay derives only the proof context.
      if(tx.method==='validator-admission'){check(next,'Missing H3 admission state');next=applyH3Admission(this.#genesis,next!,tx,(1n<<256n)-1n).membership}
      else if(tx.method==='gateway-access'){if(!gateway)throw Error('Missing active H3 gateway registry');gateway=applyH3GatewayAccess(this.#genesis,gateway,tx,index)}
      else if(tx.method==='deploy-contract'){check(registry,'Missing H3 contract registry');assertH3DeploymentAdmissible(this.#genesis,tx,registry!,1n);registry=Object.freeze({...registry,[tx.contract.address]:tx.contract})}
    }
    if(next)this.#membership=advanceH3Membership(this.#genesis,next,index)
    this.#contracts=registry
    this.#gatewayAccess=gateway?advanceH3GatewayRegistry(this.#genesis,gateway,index):undefined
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
  async #recover(anchor?:PqH3LedgerTip){
    // Stream the durable key namespace rather than loading every historic
    // record/key into one bounded lifetime array. Existing four-digit keys
    // remain byte-for-byte unchanged; larger indices use their canonical
    // decimal representation and are replayed numerically, not lexically.
    let blocks=0n,receipts=0n,genesisPresent=false
    for await(const key of this.#store.db.keys()){
      if(key===GENESIS_KEY){check(!genesisPresent,'Duplicate genesis marker');genesisPresent=true;continue}
      const m=/^(block|receipt):([0-9]{4,16})$/.exec(key)
      check(m,'Unknown H3 durable key')
      const index=BigInt(m![2]),kind=m![1] as 'block'|'receipt'
      check(key===keyAt(kind,index),'Noncanonical H3 durable index key')
      if(kind==='block')blocks++;else receipts++
    }
    check(genesisPresent&&blocks<=HEIGHT_LIMIT,'Invalid H3 durable key set')
    let missingReceipt:{key:string;bytes:Uint8Array}|undefined,seenReceipts=0n
    for(let index=0n;index<blocks;index++){
      const blockKey=keyAt('block',index),receiptKey=keyAt('receipt',index)
      check(await this.#store.has(blockKey),'Missing or noncontiguous H3 durable block')
      const record=readRecord(this.#genesis,index,await this.#store.get(blockKey))
      const receiptPresent=await this.#store.has(receiptKey)
      if(receiptPresent){check(same(await this.#store.get(receiptKey),record.receipt),'Corrupt H3 durable receipt');seenReceipts++}
      else check(index===blocks-1n,'Missing H3 durable receipt before later block')
      matchResult(await this.#worker.request('applyH3',record.input),record.tip,record.input.transactions.length)
      if(!receiptPresent)missingReceipt={key:receiptKey,bytes:record.receipt}
      this.#advanceMembership(record)
      this.#records.push({...record.tip,receipt:Uint8Array.from(record.receipt)})
    }
    check(seenReceipts===receipts,'Unknown H3 orphan receipt')
    if(anchor)check(this.#records[Number(anchor.index)]?.id===anchor.id,'H3 durable prefix does not contain independently pinned tip')
    await this.#snapshot()
    if(missingReceipt)await this.#store.reserveUnique(missingReceipt.key,missingReceipt.bytes)
  }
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
    if(this.#gatewayAccess){const {gatewayAccessDigest,...rest}=snapshot;return {...rest,gatewayAccess:this.#gatewayAccess}}
    return snapshot
  }
  async #snapshotBytes(){
    const snap=await this.#snapshot();if(!snap.gatewayAccess)return encodeValue(snap)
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
      let before:Uint8Array
      try{before=await this.#snapshotBytes()}catch(error){this.#poison();throw error}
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
        this.#advanceMembership(record)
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
