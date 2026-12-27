/** Restricted native H2 ledger for isolated private testnet integration.
 * Only real verified certificates and executable native transfers; never a
 * legacy root or caller-provided checkpoint. No network or signing authority. */
import { mkdir, lstat, realpath, readdir } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { encodeValue, decodeValue } from '@leofcoin/binary'
import { BlockMessage } from '@leofcoin/messages'
import { sha3_512 } from '@noble/hashes/sha3.js'
import Store from '@leofcoin/storage/store'
import BinaryWorker from '@leofcoin/workers/binary-worker'
import { validatePqH2Genesis } from '@leofcoin/lib/pq-h2-genesis'
import { PQ_H2_PROFILE, PQ_H2_MAX_TRANSACTION_BYTES, assertPqH2Id, pqH2ContentId } from '@leofcoin/lib/pq-h2-profile'
import { PQ_H2_MAX_BLOCK_BYTES, PQ_H2_MAX_CERTIFICATE_BYTES, PQ_H2_MAX_BLOCK_TRANSACTIONS } from '@leofcoin/lib/pq-h2-consensus'
import { PQ_H2_MAX_ROUND_PROPOSAL_BYTES } from '@leofcoin/lib/pq-h2-round'

export type PqH2LedgerBody={block:Uint8Array;round:bigint;transactions:Uint8Array[]}
export type PqH2LedgerCommit=PqH2LedgerBody & {certificate:Uint8Array}
export type PqH2LedgerPreview=PqH2LedgerBody & {proposal:Uint8Array}
export type PqH2LedgerTip={index:bigint;id:string}
export type PqH2LedgerResult=PqH2LedgerTip & {transactions:number}
export type PqH2LedgerPreviewResult=PqH2LedgerResult & {round:bigint;parent:string;preview:true}
export type PqH2LedgerSnapshot={
  profile:typeof PQ_H2_PROFILE;chainId:string;tip:string;nonces:[string,number][];committed:string[]
  snapshot:{lastBlock:{index:number|bigint;hash:string;previousHash:string};states:Record<string,unknown>;info:Record<string,bigint>}
}
const DB_NAME='h2-ledger'
const GENESIS_KEY='genesis'
const MAX_BLOCKS=1024
const MAX_RECORD_BYTES=512*1024
const limits={maxBytes:MAX_RECORD_BYTES,maxDepth:8,maxNodes:64}
const same=(a:Uint8Array,b:Uint8Array)=>a.length===b.length&&a.every((v,i)=>v===b[i])
const check=(condition:unknown,message:string)=>{if(!condition)throw new Error(message)}
const exact=(value:unknown,keys:readonly string[])=>!!value&&typeof value==='object'&&!Array.isArray(value)&&
  Object.keys(value).length===keys.length&&keys.every(key=>Object.hasOwn(value,key))
function bounded(value:unknown,limit:number):Uint8Array {
  if(!(value instanceof Uint8Array)||!value.length||value.length>limit)throw new TypeError('Invalid bounded H2 ledger bytes')
  return Uint8Array.from(value)
}
function bodySnapshot(input:PqH2LedgerBody) {
  check(input&&typeof input.round==='bigint'&&input.round>=0n&&input.round<=0xffffffffffffffffn&&
    Array.isArray(input.transactions)&&input.transactions.length<=PQ_H2_MAX_BLOCK_TRANSACTIONS,'Invalid H2 ledger body or round')
  return {block:bounded(input.block,PQ_H2_MAX_BLOCK_BYTES),round:input.round,
    transactions:input.transactions.map(tx=>bounded(tx,PQ_H2_MAX_TRANSACTION_BYTES))}
}
function commitSnapshot(input:PqH2LedgerCommit):PqH2LedgerCommit {
  check(exact(input,['block','round','transactions','certificate']),'Invalid H2 ledger commit request')
  return {...bodySnapshot(input),certificate:bounded(input.certificate,PQ_H2_MAX_CERTIFICATE_BYTES)}
}
function previewSnapshot(input:PqH2LedgerPreview):PqH2LedgerPreview {
  check(exact(input,['block','round','transactions','proposal']),'Invalid H2 ledger preview request')
  return {...bodySnapshot(input),proposal:bounded(input.proposal,PQ_H2_MAX_ROUND_PROPOSAL_BYTES)}
}
function blockIdentity(chainId:string,block:Uint8Array):PqH2LedgerTip {
  const message=new BlockMessage(block),d=message.decoded
  check(same(message.encode(),block)&&typeof d.index==='bigint'&&d.index>=0n&&d.index<BigInt(MAX_BLOCKS),'Invalid bounded H2 ledger block position')
  return {index:d.index,id:pqH2ContentId('block',block,chainId)}
}
function keyAt(kind:'block'|'receipt',index:bigint) {
  check(typeof index==='bigint'&&index>=0n&&index<BigInt(MAX_BLOCKS),'Invalid H2 ledger slot')
  return `${kind}:${String(index).padStart(4,'0')}`
}
function makeRecord(chainId:string,request:PqH2LedgerCommit) {
  const input=commitSnapshot(request),tip=blockIdentity(chainId,input.block)
  const bytes=encodeValue([PQ_H2_PROFILE,'ledger-block:v1',chainId,tip.index,tip.id,input.block,input.round,input.certificate,input.transactions],limits)
  const receipt=encodeValue([PQ_H2_PROFILE,'ledger-receipt:v1',chainId,tip.index,tip.id,sha3_512(bytes)],limits)
  return {tip,input,bytes,receipt}
}
function readRecord(chainId:string,index:bigint,raw:Uint8Array) {
  const bytes=bounded(raw,MAX_RECORD_BYTES),d=decodeValue(bytes,limits)
  if(!Array.isArray(d)||d.length!==9||d[0]!==PQ_H2_PROFILE||d[1]!=='ledger-block:v1'||d[2]!==chainId||d[3]!==index)
    throw new Error('Invalid H2 ledger record scope')
  const result=makeRecord(chainId,{block:d[5],round:d[6],certificate:d[7],transactions:d[8]})
  check(result.tip.index===index&&result.tip.id===d[4]&&same(result.bytes,bytes),'Noncanonical H2 ledger record or content identity')
  return result
}
function matchResult(value:unknown,tip:PqH2LedgerTip,count:number):PqH2LedgerResult {
  const v=value as PqH2LedgerResult
  check(exact(v,['id','index','transactions'])&&v.id===tip.id&&v.index===tip.index&&v.transactions===count,'Unexpected H2 worker execution acknowledgement')
  return {id:v.id,index:v.index,transactions:v.transactions}
}
function validAnchor(anchor:PqH2LedgerTip|undefined) {
  if(anchor===undefined)return
  check(exact(anchor,['index','id'])&&typeof anchor.index==='bigint'&&anchor.index>=0n&&anchor.index<BigInt(MAX_BLOCKS),'Invalid independently supplied H2 ledger anchor')
  assertPqH2Id(anchor.id,'block')
}
async function dedicatedRoot(input:string,create:boolean) {
  const root=resolve(input)
  check(root===input&&await realpath(dirname(root))===dirname(root),'H2 requires a canonical separate absolute data root')
  if(create)await mkdir(root,{mode:0o700})
  const stat=await lstat(root)
  check(stat.isDirectory()&&!stat.isSymbolicLink()&&(stat.mode&0o077)===0&&
    (process.getuid===undefined||stat.uid===process.getuid())&&await realpath(root)===root,'Invalid private H2 data root')
  const entries=await readdir(root)
  if(create)check(entries.length===0,'H2 creation requires a fresh root')
  else {
    check(entries.length===1&&entries[0]===DB_NAME,'Missing or unexpected H2 data directory')
    const db=join(root,DB_NAME),dbStat=await lstat(db)
    check(dbStat.isDirectory()&&!dbStat.isSymbolicLink()&&await realpath(db)===db,'Invalid H2 database directory')
    const files=await readdir(db,{withFileTypes:true})
    check(files.some(f=>f.name==='CURRENT'&&f.isFile())&&files.every(f=>f.isFile()&&!f.isSymbolicLink()),'Missing or unsafe H2 database files')
  }
  return root
}
/** Worker client always targets the installed actual Machine worker; never
 * accepts an injected command runner, caller snapshot, or external code. */
class H2Worker {
  #worker:BinaryWorker
  #closed=false
  #pending?:{id:string;resolve:(value:unknown)=>void;reject:(reason:Error)=>void;timer:ReturnType<typeof setTimeout>}
  #sequence=0
  private constructor(worker:BinaryWorker) {
    this.#worker=worker
    const fail=(reason:unknown)=>{
      this.#closed=true
      if(this.#pending){const p=this.#pending;this.#pending=undefined;clearTimeout(p.timer);p.reject(reason instanceof Error?reason:new Error('H2 worker transport closed'))}
      try{worker.terminate()}catch{}
    }
    worker.worker.on('error',fail)
    worker.worker.on('exit',()=>fail(new Error('H2 worker exited')))
    worker.onerror(fail)
    worker.onmessage((message:any)=>{
      if(message.type==='ask'){fail(new Error('Unexpected H2 worker external question'));return}
      if(message.type==='debug'||message.type==='contractError')return
      const p=this.#pending
      if(!p||message.id!==p.id){fail(new Error('Unexpected H2 worker response'));return}
      this.#pending=undefined;clearTimeout(p.timer)
      if(message.type==='response')p.resolve(message.value)
      else if(typeof message.type==='string'&&message.type.endsWith('Error'))p.reject(new Error(String(message.message)))
      else {p.reject(new Error('Invalid H2 worker response'));fail(new Error('Invalid H2 worker response'))}
    })
  }
  static async start(genesis:Uint8Array,chainId:string) {
    const path=fileURLToPath(import.meta.resolve('@leofcoin/workers/machine-worker'))
    const client=new H2Worker(await new BinaryWorker(path))
    try {check(await client.request('initH2',{genesis,expectedChainId:chainId})===true,'H2 worker initialization failed');return client}
    catch(error){client.close();throw error}
  }
  request(type:'initH2'|'applyH2'|'previewH2'|'snapshotH2',input?:unknown):Promise<unknown> {
    if(this.#closed||this.#pending)return Promise.reject(new Error('H2 worker unavailable or busy'))
    return new Promise((resolve,reject)=>{
      const id=String(++this.#sequence)
      const timer=setTimeout(()=>{this.#pending=undefined;this.close();reject(new Error('H2 worker response timeout'))},30000)
      this.#pending={id,resolve,reject,timer}
      try{this.#worker.postMessage({id,type,input})}catch(error){clearTimeout(timer);this.#pending=undefined;this.close();reject(error)}
    })
  }
  close() {
    this.#closed=true
    if(this.#pending){const p=this.#pending;this.#pending=undefined;clearTimeout(p.timer);p.reject(new Error('H2 worker closed'))}
    try{this.#worker.terminate()}catch{}
  }
}
/** Exclusive native LevelDB lock and synced non-overwriting block/receipt
 * records; the actual worker is disposable and rebuilt from the exact prefix.
 * Independent anchor protects against known-prefix rollback; a malicious
 * deletion of all tail evidence cannot be detected without an outside pin. */
export class PqH2Ledger {
  #chainId:string
  #store:Store
  #worker:H2Worker
  #records:(PqH2LedgerTip & {receipt:Uint8Array})[]=[]
  #queue:Promise<unknown>=Promise.resolve()
  #closed=false
  #poisoned=false
  private constructor(chainId:string,store:Store,worker:H2Worker){this.#chainId=chainId;this.#store=store;this.#worker=worker}
  static create(root:string,genesisBytes:Uint8Array,expectedChainId:string) {
    return PqH2Ledger.#start(root,genesisBytes,expectedChainId,true)
  }
  static open(root:string,genesisBytes:Uint8Array,expectedChainId:string,minimumTip?:PqH2LedgerTip){
    return PqH2Ledger.#start(root,genesisBytes,expectedChainId,false,minimumTip)
  }
  static async #start(root:string,genesisBytes:Uint8Array,expectedChainId:string,create:boolean,minimumTip?:PqH2LedgerTip){
    const artifact=bounded(genesisBytes,4*1024*1024),pinned=validatePqH2Genesis(artifact,expectedChainId)
    validAnchor(minimumTip)
    const anchor=minimumTip?{...minimumTip}:undefined
    const marker=encodeValue([PQ_H2_PROFILE,'ledger-genesis:v1',pinned.chainId,artifact],{maxBytes:4*1024*1024+1024})
    const directory=await dedicatedRoot(root,create)
    const store=new Store()
    let worker:H2Worker|undefined
    try{
      await store.init(DB_NAME,directory,1,false,false)
      await store.db.open()
      if(create){
        check((await store.keys(1)).length===0,'H2 creation requires empty native store')
        check(await store.reserveUnique(GENESIS_KEY,marker)==='new','H2 genesis marker already exists')
      }else check(same(await store.get(GENESIS_KEY),marker),'H2 durable genesis pin mismatch')
      worker=await H2Worker.start(artifact,pinned.chainId)
      const ledger=new PqH2Ledger(pinned.chainId,store,worker)
      await ledger.#recover(anchor)
      return ledger
    }catch(error){worker?.close();try{await store.db?.close()}catch{};throw error}
  }
  async #recover(anchor?:PqH2LedgerTip){
    const keys=new Set(await this.#store.keys(MAX_BLOCKS*2+2))
    check(keys.delete(GENESIS_KEY)&&keys.size<=MAX_BLOCKS*2,'Invalid bounded H2 durable key set')
    const blocks=[...keys].filter(k=>/^block:[0-9]{4}$/.test(k)).sort()
    let missingReceipt:{key:string;bytes:Uint8Array}|undefined
    for(let i=0;i<blocks.length;i++){
      const index=BigInt(i),blockKey=keyAt('block',index),receiptKey=keyAt('receipt',index)
      check(blocks[i]===blockKey&&keys.delete(blockKey),'Missing or noncontiguous H2 durable block')
      const record=readRecord(this.#chainId,index,await this.#store.get(blockKey))
      const receiptPresent=keys.delete(receiptKey)
      if(receiptPresent)check(same(await this.#store.get(receiptKey),record.receipt),'Corrupt H2 durable receipt')
      else check(i===blocks.length-1,'Missing H2 durable receipt before later block')
      matchResult(await this.#worker.request('applyH2',record.input),record.tip,record.input.transactions.length)
      if(!receiptPresent)missingReceipt={key:receiptKey,bytes:record.receipt}
      this.#records.push({...record.tip,receipt:Uint8Array.from(record.receipt)})
    }
    check(keys.size===0,'Unknown H2 durable key or orphan receipt')
    if(anchor)check(this.#records[Number(anchor.index)]?.id===anchor.id,'H2 durable prefix does not contain independently pinned tip')
    if(missingReceipt)await this.#store.reserveUnique(missingReceipt.key,missingReceipt.bytes)
  }
  get chainId(){return this.#chainId}
  #run<T>(fn:()=>Promise<T>):Promise<T>{
    const operation=this.#queue.then(async()=>{if(this.#closed||this.#poisoned)throw new Error('H2 ledger closed or must be reopened');return fn()})
    this.#queue=operation.then(()=>{},()=>{})
    return operation
  }
  #poison(){this.#poisoned=true;this.#worker.close()}
  #tip():PqH2LedgerTip{
    const tip=this.#records.at(-1)
    return tip?{index:tip.index,id:tip.id}:{index:-1n,id:'0x0'}
  }
  async #snapshot():Promise<PqH2LedgerSnapshot>{
    const snapshot=await this.#worker.request('snapshotH2') as PqH2LedgerSnapshot
    const tip=this.#tip()
    check(snapshot?.profile===PQ_H2_PROFILE&&snapshot.chainId===this.#chainId&&snapshot.tip===tip.id&&
      snapshot.snapshot?.lastBlock?.hash===tip.id&&BigInt(snapshot.snapshot.lastBlock.index)===tip.index&&
      snapshot.snapshot?.info?.totalBlocks===BigInt(this.#records.length)&&Array.isArray(snapshot.nonces)&&
      Array.isArray(snapshot.committed),'H2 worker state does not match durable tip')
    return snapshot
  }
  snapshot(){return this.#run(async()=>{try{return await this.#snapshot()}catch(error){this.#poison();throw error}})}
  tip(){return this.#run(async()=>this.#tip())}
  async #readStored(index:bigint){
    const cached=this.#records[Number(index)]
    if(!cached)throw new Error('H2 durable record unavailable')
    try{
      const record=readRecord(this.#chainId,index,await this.#store.get(keyAt('block',index)))
      check(record.tip.id===cached.id&&same(record.receipt,cached.receipt)&&
        same(record.receipt,await this.#store.get(keyAt('receipt',index))),'H2 durable record changed')
      return record
    }catch(error){this.#poison();throw error}
  }
  /** Returns fresh exact canonical committed bytes for a bounded sync path. */
  record(index:bigint):Promise<PqH2LedgerCommit>{
    return this.#run(async()=>{
      keyAt('block',index)
      return (await this.#readStored(index)).input
    })
  }
  async #preview(request:PqH2LedgerPreview,expected:PqH2LedgerTip):Promise<PqH2LedgerPreviewResult>{
      let before:Uint8Array
      try{before=encodeValue(await this.#snapshot())}catch(error){this.#poison();throw error}
      let result:unknown,failed:unknown
      try{result=await this.#worker.request('previewH2',request)}catch(error){failed=error}
      try{check(same(before,encodeValue(await this.#snapshot())),'H2 preview altered durable execution state')}
      catch(error){this.#poison();throw error}
      if(failed)throw failed
      try{
        const v=result as PqH2LedgerPreviewResult
        check(exact(v,['id','index','round','parent','transactions','preview'])&&v.id===expected.id&&v.index===expected.index&&
          v.round===request.round&&v.parent===this.#tip().id&&v.transactions===request.transactions.length&&v.preview===true,'Invalid H2 preview acknowledgement')
        return {...v}
      }catch(error){this.#poison();throw error}
  }
  async preview(input:PqH2LedgerPreview):Promise<PqH2LedgerPreviewResult>{
    return PqH2Ledger.withVerifiedPreview(this,input,async result=>result)
  }
  /** Trusted local validator integration, not peer-facing callbacks. Hold
   * the ledger queue through the action, so a commit cannot race signing. */
  static async withCurrentTip<T>(ledger:PqH2Ledger,action:(tip:Readonly<PqH2LedgerTip>)=>Promise<T>):Promise<T>{
    return ledger.#run(async()=>{
      try{await ledger.#snapshot()}catch(error){ledger.#poison();throw error}
      return action(Object.freeze(ledger.#tip()))
    })
  }
  static async withVerifiedPreview<T>(ledger:PqH2Ledger,input:PqH2LedgerPreview,
    action:(preview:Readonly<PqH2LedgerPreviewResult>,tip:Readonly<PqH2LedgerTip>)=>Promise<T>):Promise<T>{
    const request=previewSnapshot(input),expected=blockIdentity(ledger.#chainId,request.block)
    return ledger.#run(async()=>action(Object.freeze(await ledger.#preview(request,expected)),Object.freeze(ledger.#tip())))
  }
  async commit(input:PqH2LedgerCommit):Promise<PqH2LedgerResult>{
    const record=makeRecord(this.#chainId,input)
    return this.#run(async()=>{
      const index=record.tip.index,key=keyAt('block',index),receipt=keyAt('receipt',index)
      if(index<BigInt(this.#records.length)){
        const existing=await this.#readStored(index)
        check(same(record.bytes,existing.bytes)&&same(record.receipt,existing.receipt),'Conflicting H2 durable block retry')
        return {...record.tip,transactions:record.input.transactions.length}
      }
      check(index===BigInt(this.#records.length),'H2 durable block must extend contiguous tip')
      let before:Uint8Array
      try{before=encodeValue(await this.#snapshot())}catch(error){this.#poison();throw error}
      let result:PqH2LedgerResult
      try{result=matchResult(await this.#worker.request('applyH2',record.input),record.tip,record.input.transactions.length)}
      catch(error){
        try{check(same(before,encodeValue(await this.#snapshot())),'Failed H2 apply changed durable state')}catch{this.#poison()}
        throw error
      }
      // Never publish the worker's advanced state before BOTH sync writes.
      // If either fails, discard the worker; on restart exact records replay.
      try{
        await this.#store.reserveUnique(key,record.bytes)
        await this.#store.reserveUnique(receipt,record.receipt)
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
