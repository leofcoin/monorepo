/** Native recurring payment mandates. A signed owner authorization is not an
 * escrow, a standing transfer or generic executable code. Exactly one charge
 * in the current UTC calendar period may move native base units, only by the
 * named merchant and within both immutable limits. Caller must enforce the
 * ordinary globally committed IDs/nonces and atomic native balance movement. */
import { encodeValue,decodeValue,varUintLength } from '@leofcoin/binary'
import { ml_dsa87 } from '@noble/post-quantum/ml-dsa.js'
import { bytesToHex,hexToBytes } from '@noble/hashes/utils.js'
import { sha3_512 } from '@noble/hashes/sha3.js'
import { decodePqH3Address,encodePqH3AddressDigest,pqH3BoundPublicKey } from './pq-h3-address.js'
import { assertPinnedPqH3Genesis,type PqH3Genesis } from './pq-h3-genesis.js'
import { h3PaymentsActivationHeight,h3PaymentsEnabledAt } from './pq-h3-payment-policy.js'
import { h3StakeEscrow } from './pq-h3-validator-admission.js'
import { h3PaymentEscrow } from './pq-h3-payment-channels.js'
import { assertPqH3Id,pqH3ContentId,createPqH3SignaturePreimage,pqH3SignatureContext,PQ_H3_NETWORK,PQ_H3_SCHEME,PQ_H3_MAX_TRANSACTION_BYTES,PQ_H3_ID_PREFIX } from './pq-h3-profile.js'
import type { H3TransferSigner } from './pq-h3-transactions.js'

const MAX=PQ_H3_MAX_TRANSACTION_BYTES,UINT256=(1n<<256n)-1n,wireLimits={maxBytes:MAX,maxDepth:6,maxNodes:64}
const txPrefix=PQ_H3_ID_PREFIX+'transaction:',chainPrefix=PQ_H3_ID_PREFIX+'chain:'
const check=(value:unknown,message:string)=>{if(!value)throw new TypeError(message)}
const same=(a:Uint8Array,b:Uint8Array)=>a.length===b.length&&a.every((v,i)=>v===b[i])
const bytes=(value:unknown,size:number,exact=true)=>{if(!(value instanceof Uint8Array)||!value.length||(exact?value.length!==size:value.length>size))throw new TypeError('Invalid bounded mandate bytes');return Uint8Array.from(value)}
const positive=(v:unknown):v is bigint=>typeof v==='bigint'&&v>0n&&v<=UINT256
const nonnegative=(v:unknown):v is bigint=>typeof v==='bigint'&&v>=0n&&v<=UINT256
const integer=(v:unknown):v is number=>typeof v==='number'&&Number.isSafeInteger(v)&&v>=0&&!Object.is(v,-0)
const keys=(value:unknown,required:readonly string[],optional:readonly string[]=[])=>{
 if(!value||typeof value!=='object'||Array.isArray(value)||![Object.prototype,null].includes(Object.getPrototypeOf(value))||Object.getOwnPropertySymbols(value).length)return false
 const fields=Object.keys(value);return Object.getOwnPropertyNames(value).length===fields.length&&required.every(k=>fields.includes(k))&&fields.every(k=>(required.includes(k)||optional.includes(k))&&Object.hasOwn(Object.getOwnPropertyDescriptor(value,k)!,'value'))
}
function policy(genesis:PqH3Genesis){assertPinnedPqH3Genesis(genesis);check(h3PaymentsActivationHeight(genesis)!==undefined,'Payment mandate contract not scheduled for this pinned chain')}
const escrows=new WeakMap<object,ReadonlySet<string>>()
const reserved=(genesis:PqH3Genesis,account:string)=>{let values=escrows.get(genesis);if(!values){values=new Set([h3PaymentEscrow(genesis),...(genesis.validatorPolicy?[h3StakeEscrow(genesis)]:[])]);escrows.set(genesis,values)}return values.has(account)}
export const H3_MANDATE_MAX_MONTHS=36
export const H3_MANDATE_MAX_FUTURE_MONTHS=12
// UTC dates are represented as integer epoch milliseconds. Leaving a year
// beyond normal ISO four-digit dates outside the contract avoids Date range
// and UI interoperability ambiguities, not a local clock dependency.
export const H3_MANDATE_MAX_TIMESTAMP=253402300799999 // 9999-12-31T23:59:59.999Z
const time=(v:unknown):v is number=>integer(v)&&v<=H3_MANDATE_MAX_TIMESTAMP
const monthOrdinal=(d:Date)=>d.getUTCFullYear()*12+d.getUTCMonth()
// Coarse monotonic necessary bound for restored future-start rows. The
// exact calendar-time clamp is checked at creation, not reapplied to older
// authorizations: Feb28 late -> Feb29 early can clamp both to next Feb28
// with a decreasing hour despite a strictly increasing certified clock.
const futureRestoreBoundary=(timestamp:number)=>{const month=monthOrdinal(new Date(timestamp))+H3_MANDATE_MAX_FUTURE_MONTHS;return Date.UTC(Math.floor(month/12),month%12+1,0,23,59,59,999)}
/** Anchor every month on the ORIGINAL UTC day and time. January 31 -> the
 * last February day -> March 31, not a permanently shifted day or 30-day Ms.
 * UTC methods are deterministic across locale, timezone and daylight saving. */
export function h3MandatePeriodBoundary(startsAt:number,period:number):number{
 check(time(startsAt)&&integer(period)&&period<=120000,'Invalid mandate calendar coordinates')
 const d=new Date(startsAt),ordinal=monthOrdinal(d)+period,y=Math.floor(ordinal/12),m=ordinal%12
 const day=Math.min(d.getUTCDate(),new Date(Date.UTC(y,m+1,0)).getUTCDate())
 const result=Date.UTC(y,m,day,d.getUTCHours(),d.getUTCMinutes(),d.getUTCSeconds(),d.getUTCMilliseconds())
 check(Number.isSafeInteger(result)&&result>=startsAt,'Unrepresentable mandate calendar boundary');return result
}
export function h3MandatePeriodIndex(startsAt:number,certifiedTimestamp:number):number{
 check(time(startsAt)&&time(certifiedTimestamp),'Invalid certified mandate time');if(certifiedTimestamp<startsAt)return -1
 const candidate=monthOrdinal(new Date(certifiedTimestamp))-monthOrdinal(new Date(startsAt))
 return certifiedTimestamp<h3MandatePeriodBoundary(startsAt,candidate)?candidate-1:candidate
}
export function paymentMandateContractAddress(genesis:PqH3Genesis){policy(genesis);return pqH3ContentId('contract',encodeValue(['h3-payment-mandate-contract:v1',hexToBytes(genesis.chainId.slice(-128))]))}
export type H3PaymentMandateKind='create'|'charge'|'revoke'
const kinds=['create','charge','revoke'] as const
interface CommonInput {from:string;nonce:number;timestamp:number;dependsOn?:readonly string[]}
export type H3PaymentMandateInput=CommonInput&(
 {kind:'create';merchant:string;perPeriodLimit:bigint;totalLimit:bigint;startsAt:number;expiresAt:number}|
 {kind:'charge';mandateId:string;period:number;amount:bigint}|
 {kind:'revoke';mandateId:string})
interface VerifiedCommon {chainId:string;id:string;from:string;to:string;method:'payment-mandate';nonce:number;timestamp:number;priority:undefined;dependsOn:readonly string[];size:number}
export type VerifiedH3PaymentMandate=Readonly<VerifiedCommon&(
 {kind:'create';merchant:string;perPeriodLimit:bigint;totalLimit:bigint;startsAt:number;expiresAt:number;amount:0n}|
 {kind:'charge';mandateId:string;period:number;amount:bigint}|
 {kind:'revoke';mandateId:string;amount:0n})>
const verified=new WeakMap<object,Uint8Array>()
const commonFields=['from','kind','nonce','timestamp'],kindFields={create:['merchant','perPeriodLimit','totalLimit','startsAt','expiresAt'],charge:['mandateId','period','amount'],revoke:['mandateId']} as const
const terms=(start:number,expiry:number)=>time(start)&&time(expiry)&&expiry>start&&expiry<=h3MandatePeriodBoundary(start,H3_MANDATE_MAX_MONTHS)
export function encodeH3UnsignedPaymentMandate(input:H3PaymentMandateInput):Uint8Array{
 check(input&&kinds.includes(input.kind)&&keys(input,[...commonFields,...kindFields[input.kind]],['dependsOn']),'Invalid mandate transaction fields')
 const kind=kinds.indexOf(input.kind),from=decodePqH3Address(input.from)
 check(integer(input.nonce)&&input.nonce>=1&&integer(input.timestamp),'Invalid mandate transaction coordinates')
 let payload:unknown[]
 if(input.kind==='create'){
  const merchant=decodePqH3Address(input.merchant);check(input.from!==input.merchant&&positive(input.perPeriodLimit)&&positive(input.totalLimit)&&terms(input.startsAt,input.expiresAt),'Invalid mandate limits, merchant or expiry')
  payload=[merchant,input.perPeriodLimit,input.totalLimit,input.startsAt,input.expiresAt]
 }else if(input.kind==='charge'){
  check(integer(input.period)&&input.period<H3_MANDATE_MAX_MONTHS&&positive(input.amount),'Invalid mandate charge period or amount');payload=[hexToBytes(assertPqH3Id(input.mandateId,'transaction').slice(-128)),input.period,input.amount]
 }else payload=[hexToBytes(assertPqH3Id(input.mandateId,'transaction').slice(-128))]
 const deps=input.dependsOn??[];check(Array.isArray(deps)&&deps.length<=8&&new Set(deps).size===deps.length,'Invalid mandate dependencies')
 return encodeValue(['h3-payment-mandate:v1',kind,from,payload,input.nonce,input.timestamp,deps.map(id=>hexToBytes(assertPqH3Id(id,'transaction').slice(-128)))],wireLimits)
}
export function decodeH3UnsignedPaymentMandate(encoded:Uint8Array):H3PaymentMandateInput{
 const raw=bytes(encoded,MAX,false),d=decodeValue(raw,wireLimits)
 check(Array.isArray(d)&&d.length===7&&d[0]==='h3-payment-mandate:v1'&&Number.isInteger(d[1])&&d[1]>=0&&d[1]<3&&Array.isArray(d[3])&&Array.isArray(d[6]),'Invalid mandate transaction frame')
 const common={from:encodePqH3AddressDigest(bytes(d[2],48)),nonce:d[4],timestamp:d[5],dependsOn:d[6].map((x:unknown)=>txPrefix+bytesToHex(bytes(x,64)))},p=d[3]
 let input:H3PaymentMandateInput
 if(d[1]===0){check(p.length===5,'Invalid create mandate payload');input={...common,kind:'create',merchant:encodePqH3AddressDigest(bytes(p[0],48)),perPeriodLimit:p[1],totalLimit:p[2],startsAt:p[3],expiresAt:p[4]}}
 else if(d[1]===1){check(p.length===3,'Invalid charge mandate payload');input={...common,kind:'charge',mandateId:txPrefix+bytesToHex(bytes(p[0],64)),period:p[1],amount:p[2]}}
 else {check(p.length===1,'Invalid revoke mandate payload');input={...common,kind:'revoke',mandateId:txPrefix+bytesToHex(bytes(p[0],64))}}
 check(same(encodeH3UnsignedPaymentMandate(input),raw),'Noncanonical mandate transaction');return input
}
export function verifyH3PaymentMandate(genesis:PqH3Genesis,encoded:Uint8Array):VerifiedH3PaymentMandate{
 policy(genesis);const wire=bytes(encoded,MAX,false),d=decodeValue(wire,wireLimits)
 check(Array.isArray(d)&&d.length===4&&d[0]==='h3-signed-payment-mandate:v1','Invalid signed mandate transaction')
 const content=bytes(d[1],MAX,false),input=decodeH3UnsignedPaymentMandate(content),key=pqH3BoundPublicKey(input.from,bytes(d[2],2592)),signature=bytes(d[3],4627)
 check(!reserved(genesis,input.from)&&(input.kind!=='create'||!reserved(genesis,input.merchant)),'Reserved escrow cannot participate in a payment mandate')
 check(same(encodeValue(['h3-signed-payment-mandate:v1',content,key,signature],wireLimits),wire),'Noncanonical signed mandate')
 check(ml_dsa87.verify(signature,createPqH3SignaturePreimage('transaction',genesis.chainId,content),key,{context:pqH3SignatureContext(genesis.chainId)}),'Invalid mandate wallet signature')
 const id=pqH3ContentId('transaction',wire,genesis.chainId);check(!input.dependsOn?.includes(id),'Self-dependent mandate transaction')
 const common:VerifiedCommon={chainId:genesis.chainId,id,from:input.from,to:paymentMandateContractAddress(genesis),method:'payment-mandate',nonce:input.nonce,timestamp:input.timestamp,priority:undefined,dependsOn:Object.freeze([...(input.dependsOn??[])]),size:wire.length}
 const result:VerifiedH3PaymentMandate=input.kind==='create'?Object.freeze({...common,kind:'create',merchant:input.merchant,perPeriodLimit:input.perPeriodLimit,totalLimit:input.totalLimit,startsAt:input.startsAt,expiresAt:input.expiresAt,amount:0n}):input.kind==='charge'?Object.freeze({...common,kind:'charge',mandateId:input.mandateId,period:input.period,amount:input.amount}):Object.freeze({...common,kind:'revoke',mandateId:input.mandateId,amount:0n})
 verified.set(result,wire);return result
}
export function verifiedH3PaymentMandateBytes(tx:VerifiedH3PaymentMandate){const wire=verified.get(tx);if(!wire)throw Error('Verified mandate transaction required');return Uint8Array.from(wire)}
export async function signH3PaymentMandate(genesis:PqH3Genesis,encoded:Uint8Array,signer:H3TransferSigner):Promise<VerifiedH3PaymentMandate>{
 policy(genesis);const content=bytes(encoded,MAX,false),input=decodeH3UnsignedPaymentMandate(content)
 const key=()=>{check(signer&&signer.network===PQ_H3_NETWORK&&signer.scheme===PQ_H3_SCHEME&&signer.chainId===genesis.chainId&&signer.selectedAccount===input.from&&!signer.locked&&typeof signer.signPreimage==='function','Matching explicit mandate signer required');return pqH3BoundPublicKey(input.from,signer.publicKey)}
 const publicKey=key(),signature=bytes(await signer.signPreimage('transaction',createPqH3SignaturePreimage('transaction',genesis.chainId,content)),4627)
 check(same(publicKey,key()),'Mandate signer changed');return verifyH3PaymentMandate(genesis,encodeValue(['h3-signed-payment-mandate:v1',content,publicKey,signature],wireLimits))
}
export type H3PaymentMandate=Readonly<{id:string;owner:string;merchant:string;perPeriodLimit:bigint;totalLimit:bigint;totalSpent:bigint;startsAt:number;expiresAt:number;lastPeriod:number|null}>
export type H3PaymentMandateRegistry=Readonly<{chainId:string;mandates:readonly H3PaymentMandate[]}>
export type H3MandateMovement=Readonly<{from:string;recipient:string;amount:bigint}>
/** Actual compact encoded-state budget, not an arbitrary number of merchants
 * or owners. Only the digest enters the normal worker IPC snapshot. Expired,
 * revoked and fully spent rows disappear; ordinary finalized ID/nonce tables
 * forbid replay of a pruned creation. */
export const H3_MANDATE_REGISTRY_MAX_BYTES=8*1024*1024
const maxRows=Math.floor(H3_MANDATE_REGISTRY_MAX_BYTES/160),stateLimits={maxBytes:H3_MANDATE_REGISTRY_MAX_BYTES,maxDepth:6,maxNodes:maxRows*11+16}
const rowMeta=new WeakMap<object,{chainId:string;packed:readonly unknown[];size:number;latestCharge:number}>()
const stateMeta=new WeakMap<object,{size:number;earliestExpiry:number;latestCharge:number;latestStart:number;digest?:Uint8Array}>()
const rowFields=['id','owner','merchant','perPeriodLimit','totalLimit','totalSpent','startsAt','expiresAt','lastPeriod'] as const
function row(genesis:PqH3Genesis,r:H3PaymentMandate):H3PaymentMandate{
 check(keys(r,rowFields),'Invalid mandate registry row');const id=hexToBytes(assertPqH3Id(r.id,'transaction').slice(-128)),owner=decodePqH3Address(r.owner),merchant=decodePqH3Address(r.merchant)
 check(r.owner!==r.merchant&&!reserved(genesis,r.owner)&&!reserved(genesis,r.merchant)&&positive(r.perPeriodLimit)&&positive(r.totalLimit)&&nonnegative(r.totalSpent)&&r.totalSpent<r.totalLimit&&terms(r.startsAt,r.expiresAt),'Invalid mandate registry terms')
 let latestCharge=0
 if(r.lastPeriod===null)check(r.totalSpent===0n,'Uncharged mandate cannot have spent funds')
 else {check(integer(r.lastPeriod)&&r.lastPeriod<H3_MANDATE_MAX_MONTHS&&r.totalSpent>0n&&r.totalSpent<=r.perPeriodLimit*BigInt(r.lastPeriod+1),'Invalid mandate spent/period state');latestCharge=h3MandatePeriodBoundary(r.startsAt,r.lastPeriod);check(latestCharge<r.expiresAt,'Mandate charge past expiry')}
 const out=Object.freeze({...r}),packed=Object.freeze([id,owner,merchant,r.perPeriodLimit,r.totalLimit,r.totalSpent,r.startsAt,r.expiresAt,r.lastPeriod]);rowMeta.set(out,{chainId:genesis.chainId,packed,size:encodeValue(packed,{maxBytes:1024,maxNodes:16}).length-4,latestCharge});return out
}
const frameName='h3-payment-mandates:v1'
const emptyFrameSize=encodeValue([frameName,new Uint8Array(64),[]]).length
function build(genesis:PqH3Genesis,rows:readonly H3PaymentMandate[]):H3PaymentMandateRegistry{
 check(Array.isArray(rows)&&rows.length<=maxRows&&Object.keys(rows).length===rows.length&&Object.getOwnPropertyNames(rows).length===rows.length+1&&Object.getOwnPropertySymbols(rows).length===0,'Mandate registry exceeds encoded state budget')
 let prior='',size=emptyFrameSize+varUintLength(rows.length)-1,earliestExpiry=Infinity,latestCharge=0,latestStart=0
 const canonical:H3PaymentMandate[]=[]
 for(let i=0;i<rows.length;i++){const field=Object.getOwnPropertyDescriptor(rows,String(i));check(field&&'value' in field,'Invalid mandate registry array');const source=field!.value as H3PaymentMandate,r=rowMeta.get(source)?.chainId===genesis.chainId?source:row(genesis,source),meta=rowMeta.get(r)!;check(r.id>prior,'Noncanonical mandate registry order');prior=r.id;size+=meta.size;check(size<=H3_MANDATE_REGISTRY_MAX_BYTES,'Mandate registry exceeds encoded state budget');earliestExpiry=Math.min(earliestExpiry,r.expiresAt);latestCharge=Math.max(latestCharge,meta.latestCharge);latestStart=Math.max(latestStart,r.startsAt);canonical.push(r)}
 const result=Object.freeze({chainId:genesis.chainId,mandates:Object.freeze(canonical)});stateMeta.set(result,{size,earliestExpiry,latestCharge,latestStart});return result
}
function canonical(genesis:PqH3Genesis,state:H3PaymentMandateRegistry){policy(genesis);check(state?.chainId===genesis.chainId&&keys(state,['chainId','mandates'])&&Array.isArray(state.mandates),'Wrong mandate registry chain');return stateMeta.has(state)?state:build(genesis,state.mandates)}
export function initializeH3PaymentMandates(genesis:PqH3Genesis){policy(genesis);return build(genesis,[])}
const search=(rows:readonly H3PaymentMandate[],id:string)=>{let lo=0,hi=rows.length;while(lo<hi){const mid=(lo+hi)>>>1;if(rows[mid].id<id)lo=mid+1;else hi=mid}return lo}
export function h3PaymentMandate(genesis:PqH3Genesis,current:H3PaymentMandateRegistry,id:string):H3PaymentMandate|undefined{assertPqH3Id(id,'transaction');const state=canonical(genesis,current),r=state.mandates[search(state.mandates,id)];return r?.id===id?r:undefined}
export function advanceH3PaymentMandates(genesis:PqH3Genesis,current:H3PaymentMandateRegistry,height:bigint,certifiedTimestamp:number){
 check(h3PaymentsEnabledAt(genesis,height)&&time(certifiedTimestamp),'Mandate contract or certified clock not active');const state=canonical(genesis,current),meta=stateMeta.get(state)!
 check(meta.latestCharge<=certifiedTimestamp&&meta.latestStart<=futureRestoreBoundary(certifiedTimestamp),'Mandate registry extends past certified clock')
 if(meta.earliestExpiry>certifiedTimestamp)return state
 return build(genesis,state.mandates.filter(r=>r.expiresAt>certifiedTimestamp))
}
/** Caller must independently verify the block clock and globally enforce tx
 * ID/nonce/dependencies. For charge pass the OWNER's spendable native balance,
 * not merchant's; the returned movement and new state must commit atomically.
 * Failure throws before mutating any row, nonce or balance. */
export function applyH3PaymentMandate(genesis:PqH3Genesis,current:H3PaymentMandateRegistry,tx:VerifiedH3PaymentMandate,height:bigint,certifiedTimestamp:number,ownerSpendable?:bigint):{registry:H3PaymentMandateRegistry;movement?:H3MandateMovement}{
 verifiedH3PaymentMandateBytes(tx);check(tx.chainId===genesis.chainId,'Wrong mandate transaction chain')
 const state=advanceH3PaymentMandates(genesis,current,height,certifiedTimestamp),rows=[...state.mandates];let movement:H3MandateMovement|undefined
 if(tx.kind==='create'){
  const i=search(rows,tx.id);check(rows[i]?.id!==tx.id&&tx.expiresAt>certifiedTimestamp&&tx.startsAt<=h3MandatePeriodBoundary(certifiedTimestamp,H3_MANDATE_MAX_FUTURE_MONTHS)&&h3MandatePeriodIndex(tx.startsAt,certifiedTimestamp)<=0,'Duplicate, expired or out-of-range mandate creation')
  rows.splice(i,0,row(genesis,{id:tx.id,owner:tx.from,merchant:tx.merchant,perPeriodLimit:tx.perPeriodLimit,totalLimit:tx.totalLimit,totalSpent:0n,startsAt:tx.startsAt,expiresAt:tx.expiresAt,lastPeriod:null}))
 }else {
  const i=search(rows,tx.mandateId),r=rows[i];check(r?.id===tx.mandateId,'Mandate absent, revoked, exhausted or expired')
  if(tx.kind==='revoke'){check(tx.from===r.owner,'Only mandate owner may revoke');rows.splice(i,1)}
  else {
   const period=h3MandatePeriodIndex(r.startsAt,certifiedTimestamp)
   check(tx.from===r.merchant&&period>=0&&tx.period===period&&(r.lastPeriod===null||period>r.lastPeriod),'Unauthorized or duplicate/noncurrent mandate charge period')
   const totalSpent=r.totalSpent+tx.amount
   check(tx.amount<=r.perPeriodLimit&&totalSpent<=r.totalLimit,'Mandate charge exceeds authorized period or total limit')
   check(nonnegative(ownerSpendable)&&ownerSpendable>=tx.amount,'Insufficient mandate owner spendable balance')
   movement=Object.freeze({from:r.owner,recipient:r.merchant,amount:tx.amount})
   if(totalSpent===r.totalLimit)rows.splice(i,1);else rows[i]=row(genesis,{...r,totalSpent,lastPeriod:period})
  }
 }
 return Object.freeze({registry:build(genesis,rows),...(movement?{movement}:{})})
}
export function encodeH3PaymentMandates(genesis:PqH3Genesis,current:H3PaymentMandateRegistry){const state=canonical(genesis,current),wire=encodeValue([frameName,hexToBytes(genesis.chainId.slice(-128)),state.mandates.map(r=>rowMeta.get(r)!.packed)],stateLimits);check(wire.length===stateMeta.get(state)!.size,'Mandate compact byte accounting mismatch');return wire}
export function decodeH3PaymentMandates(genesis:PqH3Genesis,encoded:Uint8Array){
 policy(genesis);const raw=bytes(encoded,H3_MANDATE_REGISTRY_MAX_BYTES,false),d=decodeValue(raw,stateLimits);check(Array.isArray(d)&&d.length===3&&d[0]===frameName&&chainPrefix+bytesToHex(bytes(d[1],64))===genesis.chainId&&Array.isArray(d[2])&&d[2].length<=maxRows,'Invalid mandate registry frame')
 const rows=d[2].map((r:unknown)=>{check(Array.isArray(r)&&(r as unknown[]).length===9,'Invalid mandate registry record');const a=r as unknown[];return {id:txPrefix+bytesToHex(bytes(a[0],64)),owner:encodePqH3AddressDigest(bytes(a[1],48)),merchant:encodePqH3AddressDigest(bytes(a[2],48)),perPeriodLimit:a[3],totalLimit:a[4],totalSpent:a[5],startsAt:a[6],expiresAt:a[7],lastPeriod:a[8]} as H3PaymentMandate})
 const result=build(genesis,rows);check(same(encodeH3PaymentMandates(genesis,result),raw),'Noncanonical mandate registry encoding');return result
}
export function h3PaymentMandatesDigest(genesis:PqH3Genesis,current:H3PaymentMandateRegistry){const state=canonical(genesis,current),meta=stateMeta.get(state)!;meta.digest??=sha3_512(encodeH3PaymentMandates(genesis,state));return Uint8Array.from(meta.digest)}
