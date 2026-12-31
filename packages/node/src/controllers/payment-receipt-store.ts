/** Owner-origin durable receipt journal. Never stores wallet secrets. All
 * mutations run under a per-chain/account/channel Web Lock plus strict IDB
 * commit/readback. No volatile fallback, eviction recovery by explicit import,
 * and no automatic receipt or request deletion. A same-origin compromise or
 * copied browser profile is outside this journal's security boundary. */
import {assertPqH3Id} from '@leofcoin/lib/pq-h3-profile'
import {assertPqH3Address} from '@leofcoin/lib/pq-h3-address'
import type {PqH3Genesis} from '@leofcoin/lib/pq-h3-genesis'
import {h3PaymentEscrow,verifyH3PaymentState,type H3PaymentState} from '@leofcoin/lib/pq-h3-payment-channels'
const DB='leofcoin:payment-receipts:v1',VERSION=1,CHANNELS='channels',REQUESTS='requests',MAX=(1n<<256n)-1n,MAX_PROOF=16384
export type H3ReceiptChannel=Readonly<{channelId:string;payer:string;payee:string;deposit:bigint;expiresAt:number}>
type Source='local'|'imported'|'merchant'
export type H3ReceiptStatus=Readonly<{source:Source|'missing';sequence:bigint;paid:bigint;proof:Uint8Array|null;canSign:boolean}>
export type H3ReceiptResult=Readonly<{proof:Uint8Array;sequence:bigint;paid:bigint;duplicate:boolean}>
export type H3MerchantReceiptResult=H3ReceiptResult&Readonly<{delta:bigint}>
export interface H3ReceiptStore{
 markChannelOpen(channel:H3ReceiptChannel):Promise<void>
 getChannelReceipt(genesis:PqH3Genesis,channel:H3ReceiptChannel):Promise<H3ReceiptStatus>
 signChannelPayment(genesis:PqH3Genesis,channel:H3ReceiptChannel,requestId:string,amount:bigint,sign:(state:H3PaymentState)=>Promise<Uint8Array>):Promise<H3ReceiptResult>
 importPayerReceipt(genesis:PqH3Genesis,channel:H3ReceiptChannel,proof:Uint8Array,explicitReviewed:true):Promise<H3ReceiptStatus>
 acceptMerchantReceipt(genesis:PqH3Genesis,channel:H3ReceiptChannel,proof:Uint8Array):Promise<H3MerchantReceiptResult>
 close():void
}
type StoredChannel={version:1;chainId:string;account:string;channelId:string;payer:string;payee:string;deposit:string;expiresAt:number;source:Source;sequence:string;paid:string;proof:Uint8Array|null;revision:number}
type StoredRequest={version:1;chainId:string;account:string;channelId:string;requestId:string;amount:string;proof:Uint8Array;sequence:string;paid:string}
const check=(v:unknown,message:string)=>{if(!v)throw Error(message)}
const same=(a:Uint8Array|null,b:Uint8Array|null)=>a===null||b===null?a===b:a.length===b.length&&a.every((v,i)=>v===b[i])
const integer=(v:unknown):v is number=>typeof v==='number'&&Number.isSafeInteger(v)&&v>=0&&!Object.is(v,-0)
const positive=(v:unknown):v is bigint=>typeof v==='bigint'&&v>0n&&v<=MAX
const decimal=(v:unknown)=>{check(typeof v==='string'&&v.length<=78&&/^(0|[1-9][0-9]*)$/.test(v),'Corrupt payment receipt amount');const n=BigInt(v as string);check(n<=MAX,'Corrupt payment receipt amount');return n}
const copyProof=(v:unknown)=>{check(v instanceof Uint8Array&&v.length>0&&v.length<=MAX_PROOF,'Invalid bounded signed payment receipt');return Uint8Array.from(v as Uint8Array)}
const requestKey=(v:unknown):string=>{check(typeof v==='string'&&/^[A-Za-z0-9._:-]{1,128}$/.test(v),'Invalid payment request ID');return v as string}
const req=<T>(r:IDBRequest<T>):Promise<T>=>new Promise((resolve,reject)=>{r.onsuccess=()=>resolve(r.result);r.onerror=()=>reject(r.error??Error('Payment receipt storage request failed'))})
const complete=(t:IDBTransaction)=>new Promise<void>((resolve,reject)=>{t.oncomplete=()=>resolve();t.onabort=()=>reject(t.error??Error('Payment receipt transaction aborted'));t.onerror=()=>reject(t.error??Error('Payment receipt transaction failed'))})
const equalRecord=(a:StoredChannel|undefined,b:StoredChannel|undefined)=>a===undefined||b===undefined?a===b:a.version===b.version&&a.chainId===b.chainId&&a.account===b.account&&a.channelId===b.channelId&&a.payer===b.payer&&a.payee===b.payee&&a.deposit===b.deposit&&a.expiresAt===b.expiresAt&&a.source===b.source&&a.sequence===b.sequence&&a.paid===b.paid&&a.revision===b.revision&&same(a.proof,b.proof)
function terms(channel:H3ReceiptChannel):H3ReceiptChannel{
 check(channel&&typeof channel==='object','Invalid certified payment channel');assertPqH3Id(channel.channelId,'transaction');assertPqH3Address(channel.payer);assertPqH3Address(channel.payee)
 check(channel.payer!==channel.payee&&positive(channel.deposit)&&integer(channel.expiresAt)&&channel.expiresAt>0,'Invalid certified payment channel terms')
 return Object.freeze({channelId:channel.channelId,payer:channel.payer,payee:channel.payee,deposit:channel.deposit,expiresAt:channel.expiresAt})
}
function proofFor(genesis:PqH3Genesis,channel:H3ReceiptChannel,proof:Uint8Array){
 const bytes=copyProof(proof),verified=verifyH3PaymentState(genesis,bytes)
 check(verified.chainId===genesis.chainId&&verified.escrow===h3PaymentEscrow(genesis)&&verified.channelId===channel.channelId&&verified.payer===channel.payer&&verified.payee===channel.payee&&verified.deposit===channel.deposit&&verified.expiresAt===channel.expiresAt,'Signed payment receipt does not match certified funding/terms')
 return {bytes,verified}
}
/** Caller must call markChannelOpen only once a NEW, locally authored OPEN is
 * signed, BEFORE any network submission. Never re-mark an existing certified
 * channel after a lost origin marker; recovery requires reviewed signed proof. */
export async function openH3ReceiptStore(chainId:string,account:string):Promise<H3ReceiptStore>{
 assertPqH3Id(chainId,'chain');assertPqH3Address(account)
 if(!globalThis.indexedDB||!globalThis.navigator?.locks?.request)throw Error('Durable payment receipt storage and Web Locks are required; signing disabled')
 const opening=globalThis.indexedDB.open(DB,VERSION)
 opening.onupgradeneeded=()=>{const db=opening.result;for(const name of [CHANNELS,REQUESTS])if(!db.objectStoreNames.contains(name))db.createObjectStore(name)}
 const db=await new Promise<IDBDatabase>((resolve,reject)=>{
  let done=false;const finish=(error?:unknown)=>{if(done)return;done=true;clearTimeout(timer);error?reject(error):resolve(opening.result)}
  const timer=setTimeout(()=>finish(Error('Payment receipt database opening timed out; signing disabled')),10000)
  opening.onsuccess=()=>{if(done){opening.result.close();return}finish()};opening.onerror=()=>finish(opening.error??Error('Payment receipt database unavailable'));opening.onblocked=()=>finish(Error('Payment receipt database blocked by another tab; signing disabled'))
 });let closed=false
 const close=()=>{if(!closed){closed=true;db.close()}};db.onversionchange=close
 const channelKey=(c:H3ReceiptChannel)=>[chainId,account,c.channelId]
 const lock=<T>(c:H3ReceiptChannel,fn:()=>Promise<T>)=>globalThis.navigator.locks.request('lfc-payment-receipt:'+chainId+':'+account+':'+c.channelId,{mode:'exclusive'},async()=>{if(closed)throw Error('Payment receipt store closed');return fn()})
 function scope(genesis:PqH3Genesis,raw:H3ReceiptChannel,role?:'payer'|'payee'){
  const c=terms(raw);check(genesis.chainId===chainId&&(role?c[role]===account:c.payer===account||c.payee===account),'Payment receipt belongs to a different chain/account');return c
 }
 function rawTerms(row:StoredChannel,c:H3ReceiptChannel){
  check(row.version===1&&row.chainId===chainId&&row.account===account&&row.channelId===c.channelId&&row.payer===c.payer&&row.payee===c.payee&&decimal(row.deposit)===c.deposit&&row.expiresAt===c.expiresAt&&integer(row.revision)&&row.revision>=1,'Conflicting or corrupt local channel receipt metadata')
  check(row.source==='local'||row.source==='imported'||row.source==='merchant','Invalid payment receipt journal source');check(row.source==='merchant'?c.payee===account:c.payer===account,'Payment receipt journal role mismatch')
 }
 function validate(genesis:PqH3Genesis,c:H3ReceiptChannel,row:StoredChannel|undefined):H3ReceiptStatus{
  if(row===undefined)return Object.freeze({source:'missing',sequence:0n,paid:0n,proof:null,canSign:false})
  rawTerms(row,c);const sequence=decimal(row.sequence),paid=decimal(row.paid);check(paid<=c.deposit,'Corrupt receipt exceeds funded deposit')
  if(row.proof===null)check(row.source==='local'&&sequence===0n&&paid===0n,'Missing highest signed payment receipt')
  else{const p=proofFor(genesis,c,row.proof);check(p.verified.sequence===sequence&&p.verified.paid===paid,'Corrupt highest signed payment receipt')}
  return Object.freeze({source:row.source,sequence,paid,proof:row.proof===null?null:copyProof(row.proof),canSign:row.source==='local'||row.source==='imported'})
 }
 function base(c:H3ReceiptChannel,source:Source,proof:Uint8Array|null,sequence:bigint,paid:bigint,revision:number):StoredChannel{
  check(integer(revision)&&revision>=1,'Payment receipt journal revision overflow');return {version:1,chainId,account,channelId:c.channelId,payer:c.payer,payee:c.payee,deposit:c.deposit.toString(),expiresAt:c.expiresAt,source,sequence:sequence.toString(),paid:paid.toString(),proof:proof===null?null:copyProof(proof),revision}
 }
 async function read(c:H3ReceiptChannel,id?:string):Promise<{row:StoredChannel|undefined;request:StoredRequest|undefined}>{
  const tx=db.transaction([CHANNELS,REQUESTS],'readonly'),done=complete(tx);try{const [row,request]=await Promise.all([req(tx.objectStore(CHANNELS).get(channelKey(c))),id===undefined?Promise.resolve(undefined):req(tx.objectStore(REQUESTS).get([...channelKey(c),id]))]);await done;return {row,request}}catch(error){await done.catch(()=>{});throw error}
 }
 function validateRequest(genesis:PqH3Genesis,c:H3ReceiptChannel,value:StoredRequest,id:string,amount:bigint,status:H3ReceiptStatus){
  check(value.version===1&&value.chainId===chainId&&value.account===account&&value.channelId===c.channelId&&value.requestId===id&&decimal(value.amount)===amount,'Payment request already exists with different payload')
  const p=proofFor(genesis,c,value.proof);check(p.verified.sequence===decimal(value.sequence)&&p.verified.paid===decimal(value.paid)&&p.verified.sequence<=status.sequence&&p.verified.paid<=status.paid&&p.verified.paid>=amount,'Corrupt payment request journal');return Object.freeze({proof:p.bytes,sequence:p.verified.sequence,paid:p.verified.paid,duplicate:true})
 }
 /** Transactionally compare old row/request and commit both receipt and unique
  * request ID. Strict durability is required; readback is a separate txn
  * before the proof is returned to any delivery path. */
 async function write(c:H3ReceiptChannel,old:StoredChannel|undefined,next:StoredChannel,request?:StoredRequest){
  const tx=db.transaction([CHANNELS,REQUESTS],'readwrite',{durability:'strict'}),done=complete(tx)
  try{
   check(tx.durability==='strict','Browser cannot guarantee strict durable payment receipt commits')
   const channels=tx.objectStore(CHANNELS),requests=tx.objectStore(REQUESTS),live=await req(channels.get(channelKey(c)));check(equalRecord(live,old),'Payment receipt changed while signing; retry from durable state')
   if(request){const key=[...channelKey(c),request.requestId];check(await req(requests.get(key))===undefined,'Payment request concurrently committed; retry exact request');await req(requests.add(request,key))}
   await req(channels.put(next,channelKey(c)));await done
  }catch(error){try{tx.abort()}catch{}await done.catch(()=>{});throw error}
  const stored=await read(c,request?.requestId);check(equalRecord(stored.row,next),'Payment receipt durable readback mismatch')
  if(request){const r=stored.request;check(r&&r.version===request.version&&r.chainId===request.chainId&&r.account===request.account&&r.channelId===request.channelId&&r.requestId===request.requestId&&r.amount===request.amount&&r.paid===request.paid&&r.sequence===request.sequence&&same(r.proof,request.proof),'Payment request durable readback mismatch')}
 }
 return {
  async markChannelOpen(raw){const c=terms(raw);check(c.payer===account,'Only payer can mark its locally authored new channel');await lock(c,async()=>{const {row}=await read(c);if(row!==undefined){rawTerms(row,c);return}await write(c,undefined,base(c,'local',null,0n,0n,1))})},
  async getChannelReceipt(genesis,raw){const c=scope(genesis,raw);return lock(c,async()=>validate(genesis,c,(await read(c)).row))},
  async signChannelPayment(genesis,raw,id,amount,sign){const c=scope(genesis,raw,'payer'),requestId=requestKey(id);check(positive(amount)&&typeof sign==='function','Invalid payment request amount or signer');return lock(c,async()=>{
   const {row,request}=await read(c,requestId),status=validate(genesis,c,row);check(status.canSign&&row,'No local origin marker or reviewed highest payer receipt; import recovery proof before signing')
   if(request)return validateRequest(genesis,c,request,requestId,amount,status)
   const sequence=status.sequence+1n,paid=status.paid+amount;check(sequence<=MAX&&paid<=c.deposit,'Payment exceeds funded deposit or sequence range')
   const wanted:H3PaymentState=Object.freeze({chainId,escrow:h3PaymentEscrow(genesis),...c,sequence,paid}),signed=proofFor(genesis,c,await sign(wanted));check(signed.verified.sequence===sequence&&signed.verified.paid===paid,'Signer returned mismatching cumulative payment receipt')
   const next=base(c,row!.source,signed.bytes,sequence,paid,row!.revision+1),entry:StoredRequest={version:1,chainId,account,channelId:c.channelId,requestId,amount:amount.toString(),proof:signed.bytes.slice(),sequence:sequence.toString(),paid:paid.toString()};await write(c,row,next,entry)
   return Object.freeze({proof:signed.bytes.slice(),sequence,paid,duplicate:false})
  })},
  // A highest-receipt import restores cumulative amount and sequence, not
  // unknown historical request IDs after origin storage loss. The explicit
  // review must acknowledge no other signing device and only fresh requests.
  async importPayerReceipt(genesis,raw,proof,explicitReviewed){const c=scope(genesis,raw,'payer');check(explicitReviewed===true,'Explicit review of highest payer receipt and cross-device risk required');const incoming=proofFor(genesis,c,proof);return lock(c,async()=>{
   const {row}=await read(c),status=validate(genesis,c,row),{sequence,paid}=incoming.verified
   if(status.proof&&same(status.proof,incoming.bytes))return status
   check(sequence>status.sequence&&paid>=status.paid,'Imported payer receipt is stale, conflicting or decreases cumulative payment')
   const next=base(c,'imported',incoming.bytes,sequence,paid,(row?.revision??0)+1);await write(c,row,next);return validate(genesis,c,next)
  })},
  async acceptMerchantReceipt(genesis,raw,proof){const c=scope(genesis,raw,'payee'),incoming=proofFor(genesis,c,proof);return lock(c,async()=>{
   const {row}=await read(c),status=validate(genesis,c,row),{sequence,paid}=incoming.verified
   if(status.proof&&same(status.proof,incoming.bytes))return Object.freeze({proof:incoming.bytes.slice(),sequence,paid,delta:0n,duplicate:true})
   check(sequence>status.sequence&&paid>status.paid,'Duplicate, stale, conflicting or non-increasing merchant receipt');const delta=paid-status.paid,next=base(c,'merchant',incoming.bytes,sequence,paid,(row?.revision??0)+1);await write(c,row,next);return Object.freeze({proof:incoming.bytes.slice(),sequence,paid,delta,duplicate:false})
  })},
  close
 }
}
