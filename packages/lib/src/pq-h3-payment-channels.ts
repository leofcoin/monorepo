/** Native LFC payment channels: payer-funded unidirectional escrow, cumulative
 * payer-signed receipts, deterministic certified-time dispute settlement. */
import {encodeValue,decodeValue,varUintLength} from '@leofcoin/binary'
import {ml_dsa87} from '@noble/post-quantum/ml-dsa.js'
import {bytesToHex,hexToBytes} from '@noble/hashes/utils.js'
import {sha3_384,sha3_512} from '@noble/hashes/sha3.js'
import {decodePqH3Address,encodePqH3AddressDigest,pqH3BoundPublicKey} from './pq-h3-address.js'
import {assertPinnedPqH3Genesis,type PqH3Genesis} from './pq-h3-genesis.js'
import {h3PaymentsActivationHeight,h3PaymentsEnabledAt} from './pq-h3-payment-policy.js'
import {assertPqH3Id,pqH3ContentId,createPqH3SignaturePreimage,pqH3SignatureContext,PQ_H3_NETWORK,PQ_H3_SCHEME,PQ_H3_MAX_TRANSACTION_BYTES,PQ_H3_ID_PREFIX} from './pq-h3-profile.js'
import {h3StakeEscrow} from './pq-h3-validator-admission.js'
import type {H3TransferSigner} from './pq-h3-transactions.js'
const MAX=PQ_H3_MAX_TRANSACTION_BYTES,UINT256=(1n<<256n)-1n,limits={maxBytes:MAX,maxDepth:6,maxNodes:64}
const txPrefix=PQ_H3_ID_PREFIX+'transaction:',chainPrefix=PQ_H3_ID_PREFIX+'chain:'
const check=(x:unknown,msg:string)=>{if(!x)throw new TypeError(msg)}
const same=(a:Uint8Array,b:Uint8Array)=>a.length===b.length&&a.every((v,i)=>v===b[i])
const bytes=(x:unknown,n:number,exact=true)=>{if(!(x instanceof Uint8Array)||!x.length||(exact?x.length!==n:x.length>n))throw TypeError('Invalid bounded payment bytes');return Uint8Array.from(x)}
const amount=(x:unknown):x is bigint=>typeof x==='bigint'&&x>=0n&&x<=UINT256
const time=(x:unknown):x is number=>typeof x==='number'&&Number.isSafeInteger(x)&&x>=0&&!Object.is(x,-0)
const keys=(value:unknown,required:readonly string[],optional:readonly string[]=[])=>{if(!value||typeof value!=='object'||Array.isArray(value)||![Object.prototype,null].includes(Object.getPrototypeOf(value))||Object.getOwnPropertySymbols(value).length)return false;const fields=Object.keys(value);return Object.getOwnPropertyNames(value).length===fields.length&&required.every(k=>fields.includes(k))&&fields.every(k=>(required.includes(k)||optional.includes(k))&&Object.hasOwn(Object.getOwnPropertyDescriptor(value,k)!,'value'))}
export const H3_PAYMENT_CHALLENGE_MS=86400000
/** Closing channel consensus should produce at least an hourly heartbeat; a
 * longer-than-normal certified gap pauses, rather than silently consumes,
 * the remaining merchant dispute opportunity. */
export const H3_PAYMENT_DISPUTE_MAX_GAP_MS=90*60*1000
// Explicit serialization/implementation budget, not an expiry or lifetime cap.
export const H3_PAYMENT_REGISTRY_MAX_BYTES=16*1024*1024
export const H3_PAYMENT_MAX_ACTIVE_CHANNELS=Math.floor(H3_PAYMENT_REGISTRY_MAX_BYTES/160)
const stateLimits={maxBytes:H3_PAYMENT_REGISTRY_MAX_BYTES,maxDepth:6,maxNodes:H3_PAYMENT_MAX_ACTIVE_CHANNELS*12+16}
function policy(genesis:PqH3Genesis){assertPinnedPqH3Genesis(genesis);check(h3PaymentsActivationHeight(genesis)!==undefined,'Payment contract not scheduled for this pinned chain')}
/** Address reserved even before activation, with no associated wallet key. */
export function h3PaymentEscrow(genesis:PqH3Genesis){assertPinnedPqH3Genesis(genesis);return encodePqH3AddressDigest(sha3_384(encodeValue(['h3-payment-escrow:v1',genesis.chainId])))}
const reserved=(genesis:PqH3Genesis,address:string|null)=>address===h3PaymentEscrow(genesis)||!!genesis.validatorPolicy&&address===h3StakeEscrow(genesis)
export function h3PaymentContractAddress(genesis:PqH3Genesis){policy(genesis);return pqH3ContentId('contract',encodeValue(['h3-payment-channel-contract:v1',hexToBytes(genesis.chainId.slice(-128))]))}
export type H3PaymentState=Readonly<{chainId:string;escrow:string;channelId:string;payer:string;payee:string;deposit:bigint;expiresAt:number;sequence:bigint;paid:bigint}>
export type H3PaymentSigner=Omit<H3TransferSigner,'signPreimage'>&{signPreimage(purpose:'payment-channel',preimage:Uint8Array):Uint8Array|Promise<Uint8Array>}
const proofWires=new WeakMap<object,Uint8Array>()
export function encodeH3PaymentState(input:H3PaymentState){
 check(keys(input,['chainId','escrow','channelId','payer','payee','deposit','expiresAt','sequence','paid']),'Invalid payment state fields')
 const chain=hexToBytes(assertPqH3Id(input.chainId,'chain').slice(-128)),escrow=decodePqH3Address(input.escrow),id=hexToBytes(assertPqH3Id(input.channelId,'transaction').slice(-128)),payer=decodePqH3Address(input.payer),payee=decodePqH3Address(input.payee)
 check(same(escrow,sha3_384(encodeValue(['h3-payment-escrow:v1',input.chainId])))&&input.payer!==input.payee&&input.payer!==input.escrow&&input.payee!==input.escrow,'Invalid payment channel parties or escrow')
 check(amount(input.deposit)&&input.deposit>0n&&time(input.expiresAt)&&input.expiresAt>0&&input.expiresAt<=Number.MAX_SAFE_INTEGER-H3_PAYMENT_CHALLENGE_MS&&amount(input.sequence)&&input.sequence>0n&&amount(input.paid)&&input.paid<=input.deposit,'Invalid cumulative payment state')
 return encodeValue(['h3-payment-state:v1',chain,escrow,id,payer,payee,input.deposit,input.expiresAt,input.sequence,input.paid],limits)
}
export function decodeH3PaymentState(encoded:Uint8Array):H3PaymentState{
 const raw=bytes(encoded,MAX,false),d=decodeValue(raw,limits);check(Array.isArray(d)&&d.length===10&&d[0]==='h3-payment-state:v1','Invalid payment state frame')
 const result:H3PaymentState={chainId:chainPrefix+bytesToHex(bytes(d[1],64)),escrow:encodePqH3AddressDigest(bytes(d[2],48)),channelId:txPrefix+bytesToHex(bytes(d[3],64)),payer:encodePqH3AddressDigest(bytes(d[4],48)),payee:encodePqH3AddressDigest(bytes(d[5],48)),deposit:d[6],expiresAt:d[7],sequence:d[8],paid:d[9]}
 check(same(encodeH3PaymentState(result),raw),'Noncanonical payment state');return Object.freeze(result)
}
export function verifyH3PaymentState(genesis:PqH3Genesis,encoded:Uint8Array):H3PaymentState{
 policy(genesis);const wire=bytes(encoded,MAX,false),d=decodeValue(wire,limits);check(Array.isArray(d)&&d.length===4&&d[0]==='h3-signed-payment-state:v1','Invalid signed payment state')
 const content=bytes(d[1],MAX,false),input=decodeH3PaymentState(content),key=pqH3BoundPublicKey(input.payer,bytes(d[2],2592)),signature=bytes(d[3],4627)
 check(input.chainId===genesis.chainId&&input.escrow===h3PaymentEscrow(genesis)&&!reserved(genesis,input.payer)&&!reserved(genesis,input.payee),'Wrong payment state chain, parties or escrow')
 check(same(encodeValue(['h3-signed-payment-state:v1',content,key,signature],limits),wire),'Noncanonical payment proof')
 check(ml_dsa87.verify(signature,createPqH3SignaturePreimage('payment-channel',genesis.chainId,content),key,{context:pqH3SignatureContext(genesis.chainId)}),'Invalid payment state signature')
 proofWires.set(input,wire);return input
}
export function verifiedH3PaymentStateBytes(state:H3PaymentState){const wire=proofWires.get(state);if(!wire)throw Error('Verified signed payment state required');return Uint8Array.from(wire)}
export async function signH3PaymentState(genesis:PqH3Genesis,input:H3PaymentState,signer:H3PaymentSigner){
 policy(genesis);const content=encodeH3PaymentState(input),state=decodeH3PaymentState(content)
 check(state.chainId===genesis.chainId&&state.escrow===h3PaymentEscrow(genesis)&&!reserved(genesis,state.payer)&&!reserved(genesis,state.payee),'Wrong payment state chain, parties or escrow')
 const key=()=>{check(signer&&signer.network===PQ_H3_NETWORK&&signer.scheme===PQ_H3_SCHEME&&signer.chainId===genesis.chainId&&signer.selectedAccount===state.payer&&!signer.locked&&typeof signer.signPreimage==='function','Matching explicit payment payer required');return pqH3BoundPublicKey(state.payer,signer.publicKey)}
 const publicKey=key(),signature=bytes(await signer.signPreimage('payment-channel',createPqH3SignaturePreimage('payment-channel',genesis.chainId,content)),4627)
 check(same(publicKey,key()),'Payment signer changed');return verifyH3PaymentState(genesis,encodeValue(['h3-signed-payment-state:v1',content,publicKey,signature],limits))
}
export type H3PaymentKind='open'|'close'|'challenge'|'settle'
const kinds=['open','close','challenge','settle'] as const
export type H3PaymentInput={from:string;kind:H3PaymentKind;channelId:string|null;payee:string|null;deposit:bigint|null;expiresAt:number|null;proof:Uint8Array|null;nonce:number;timestamp:number;dependsOn?:readonly string[]}
export type VerifiedH3PaymentChannel=Readonly<{chainId:string;id:string;from:string;to:string;method:'payment-channel';kind:H3PaymentKind;channelId:string|null;payee:string|null;deposit:bigint|null;expiresAt:number|null;proof:H3PaymentState|null;amount:bigint;nonce:number;timestamp:number;priority:undefined;dependsOn:readonly string[];size:number}>
const txWires=new WeakMap<object,Uint8Array>()
export function encodeH3UnsignedPaymentChannel(input:H3PaymentInput){
 check(keys(input,['from','kind','channelId','payee','deposit','expiresAt','proof','nonce','timestamp'],['dependsOn']),'Invalid payment transaction fields')
 const index=kinds.indexOf(input.kind),from=decodePqH3Address(input.from);check(index>=0&&Number.isSafeInteger(input.nonce)&&input.nonce>=1&&time(input.timestamp),'Invalid payment transaction coordinates')
 if(input.kind==='open')check(input.channelId===null&&typeof input.payee==='string'&&input.payee!==input.from&&amount(input.deposit)&&input.deposit>0n&&time(input.expiresAt)&&input.expiresAt>0&&input.expiresAt<=Number.MAX_SAFE_INTEGER-H3_PAYMENT_CHALLENGE_MS&&input.proof===null,'Invalid payment open')
 else {assertPqH3Id(input.channelId,'transaction');check(input.payee===null&&input.deposit===null&&input.expiresAt===null,'Payment channel terms are immutable');check(input.kind==='challenge'?input.proof instanceof Uint8Array:input.kind==='settle'?input.proof===null:input.proof===null||input.proof instanceof Uint8Array,'Invalid payment proof for operation')}
 const deps=input.dependsOn??[];check(Array.isArray(deps)&&deps.length<=8&&new Set(deps).size===deps.length,'Invalid payment dependencies')
 return encodeValue(['h3-payment-channel:v1',index,from,input.channelId===null?null:hexToBytes(assertPqH3Id(input.channelId,'transaction').slice(-128)),input.payee===null?null:decodePqH3Address(input.payee),input.deposit,input.expiresAt,input.proof===null?null:bytes(input.proof,MAX,false),input.nonce,input.timestamp,deps.map(id=>hexToBytes(assertPqH3Id(id,'transaction').slice(-128)))],limits)
}
export function decodeH3UnsignedPaymentChannel(encoded:Uint8Array):H3PaymentInput{
 const raw=bytes(encoded,MAX,false),d=decodeValue(raw,limits);check(Array.isArray(d)&&d.length===11&&d[0]==='h3-payment-channel:v1'&&Number.isInteger(d[1])&&d[1]>=0&&d[1]<4&&Array.isArray(d[10]),'Invalid payment transaction frame')
 const input:H3PaymentInput={kind:kinds[d[1]],from:encodePqH3AddressDigest(bytes(d[2],48)),channelId:d[3]===null?null:txPrefix+bytesToHex(bytes(d[3],64)),payee:d[4]===null?null:encodePqH3AddressDigest(bytes(d[4],48)),deposit:d[5],expiresAt:d[6],proof:d[7]===null?null:bytes(d[7],MAX,false),nonce:d[8],timestamp:d[9],dependsOn:d[10].map((x:unknown)=>txPrefix+bytesToHex(bytes(x,64)))}
 check(same(encodeH3UnsignedPaymentChannel(input),raw),'Noncanonical payment transaction');return input
}
export function verifyH3PaymentChannel(genesis:PqH3Genesis,encoded:Uint8Array):VerifiedH3PaymentChannel{
 policy(genesis);const wire=bytes(encoded,MAX,false),d=decodeValue(wire,limits);check(Array.isArray(d)&&d.length===4&&d[0]==='h3-signed-payment-channel:v1','Invalid signed payment transaction')
 const content=bytes(d[1],MAX,false),input=decodeH3UnsignedPaymentChannel(content),key=pqH3BoundPublicKey(input.from,bytes(d[2],2592)),signature=bytes(d[3],4627)
 check(!reserved(genesis,input.from)&&!reserved(genesis,input.payee),'Protocol escrow reserved for certified movements')
 check(same(encodeValue(['h3-signed-payment-channel:v1',content,key,signature],limits),wire),'Noncanonical signed payment transaction')
 check(ml_dsa87.verify(signature,createPqH3SignaturePreimage('transaction',genesis.chainId,content),key,{context:pqH3SignatureContext(genesis.chainId)}),'Invalid payment transaction signature')
 const id=pqH3ContentId('transaction',wire,genesis.chainId),proof=input.proof===null?null:verifyH3PaymentState(genesis,input.proof)
 check(!input.dependsOn?.includes(id)&&(!proof||proof.channelId===input.channelId),'Wrong channel or self-dependent payment request')
 const result:VerifiedH3PaymentChannel=Object.freeze({...input,proof,dependsOn:Object.freeze([...(input.dependsOn??[])]),chainId:genesis.chainId,id,to:h3PaymentContractAddress(genesis),method:'payment-channel',amount:input.kind==='open'?input.deposit!:0n,priority:undefined,size:wire.length});txWires.set(result,wire);return result
}
export function verifiedH3PaymentChannelBytes(tx:VerifiedH3PaymentChannel){const wire=txWires.get(tx);if(!wire)throw Error('Verified payment transaction required');return Uint8Array.from(wire)}
export async function signH3PaymentChannel(genesis:PqH3Genesis,encoded:Uint8Array,signer:H3TransferSigner){
 policy(genesis);const content=bytes(encoded,MAX,false),input=decodeH3UnsignedPaymentChannel(content)
 const key=()=>{check(signer&&signer.network===PQ_H3_NETWORK&&signer.scheme===PQ_H3_SCHEME&&signer.chainId===genesis.chainId&&signer.selectedAccount===input.from&&!signer.locked&&typeof signer.signPreimage==='function','Matching explicit payment transaction signer required');return pqH3BoundPublicKey(input.from,signer.publicKey)}
 const publicKey=key(),signature=bytes(await signer.signPreimage('transaction',createPqH3SignaturePreimage('transaction',genesis.chainId,content)),4627)
 check(same(publicKey,key()),'Payment signer changed');return verifyH3PaymentChannel(genesis,encodeValue(['h3-signed-payment-channel:v1',content,publicKey,signature],limits))
}
export type H3PaymentChannel=Readonly<{channelId:string;payer:string;payee:string;deposit:bigint;expiresAt:number;sequence:bigint;paid:bigint;closeAt:number|null}>
export type H3PaymentRegistry=Readonly<{chainId:string;channels:readonly H3PaymentChannel[]}>
export type H3PaymentMovement=Readonly<{from:string;recipient:string;amount:bigint}>
const registryMeta=new WeakMap<object,{total:bigint;size:number;latestClose:number;digest?:Uint8Array}>()
const rowMeta=new WeakMap<object,{chainId:string;packed:readonly unknown[];size:number}>()
const REGISTRY_TAG='h3-payment-registry:v1',emptySize=encodeValue([REGISTRY_TAG,new Uint8Array(64),[]]).length
function canonicalRow(genesis:PqH3Genesis,c:H3PaymentChannel):H3PaymentChannel{
 if(rowMeta.get(c)?.chainId===genesis.chainId)return c
 check(keys(c,['channelId','payer','payee','deposit','expiresAt','sequence','paid','closeAt']),'Invalid payment channel registry row');const id=hexToBytes(assertPqH3Id(c.channelId,'transaction').slice(-128)),payer=decodePqH3Address(c.payer),payee=decodePqH3Address(c.payee)
 check(c.payer!==c.payee&&!reserved(genesis,c.payer)&&!reserved(genesis,c.payee)&&amount(c.deposit)&&c.deposit>0n&&time(c.expiresAt)&&c.expiresAt>0&&c.expiresAt<=Number.MAX_SAFE_INTEGER-H3_PAYMENT_CHALLENGE_MS&&amount(c.sequence)&&amount(c.paid)&&c.paid<=c.deposit&&(c.sequence>0n||c.paid===0n)&&(c.closeAt===null?c.sequence===0n&&c.paid===0n:time(c.closeAt)&&c.closeAt>=H3_PAYMENT_CHALLENGE_MS),'Invalid payment registry state')
 const result=Object.freeze({...c}),packed=Object.freeze([id,payer,payee,c.deposit,c.expiresAt,c.sequence,c.paid,c.closeAt]);rowMeta.set(result,{chainId:genesis.chainId,packed,size:encodeValue(packed,{maxBytes:1024,maxNodes:16}).length-4});return result
}
function buildRegistry(genesis:PqH3Genesis,channels:readonly H3PaymentChannel[]):H3PaymentRegistry{
 check(Array.isArray(channels)&&channels.length<=H3_PAYMENT_MAX_ACTIVE_CHANNELS&&Object.keys(channels).length===channels.length,'Payment active state exceeds implementation budget');let prior='',total=0n,size=emptySize+varUintLength(channels.length)-1,latestClose=0
 const rows:H3PaymentChannel[]=[];for(const value of channels){const c=canonicalRow(genesis,value);check(c.channelId>prior,'Invalid payment channel registry order');prior=c.channelId;total+=c.deposit;size+=rowMeta.get(c)!.size;latestClose=Math.max(latestClose,c.closeAt??0);check(amount(total)&&size<=H3_PAYMENT_REGISTRY_MAX_BYTES,'Payment escrow or registry encoded state exceeds implementation budget');rows.push(c)}
 const result=Object.freeze({chainId:genesis.chainId,channels:Object.freeze(rows)});registryMeta.set(result,{total,size,latestClose});return result
}
function canonical(genesis:PqH3Genesis,current:H3PaymentRegistry){policy(genesis);check(keys(current,['chainId','channels'])&&current.chainId===genesis.chainId&&Array.isArray(current.channels),'Wrong payment registry chain');return registryMeta.has(current)?current:buildRegistry(genesis,current.channels)}
export function initializeH3PaymentChannels(genesis:PqH3Genesis){policy(genesis);return buildRegistry(genesis,[])}
/** Check independently decoded checkpoint state against the certified block clock. */
export function validateH3PaymentChannelsAt(genesis:PqH3Genesis,registry:H3PaymentRegistry,height:bigint,certifiedTimestamp:number){const state=canonical(genesis,registry);check(h3PaymentsEnabledAt(genesis,height)&&time(certifiedTimestamp)&&certifiedTimestamp<=Number.MAX_SAFE_INTEGER-H3_PAYMENT_CHALLENGE_MS&&registryMeta.get(state)!.latestClose<=certifiedTimestamp+H3_PAYMENT_CHALLENGE_MS,'Payment registry extends past certified clock');return state}
/** Called once per certified block BEFORE its transactions, using the exact
 * previously certified timestamp. A long quorum halt is not dispute progress.
 * Any window already mature at the previous tip stays mature. No expiry,
 * funded amount, proof or balance changes, and no wall-clock reads here. */
export function advanceH3PaymentChannels(genesis:PqH3Genesis,registry:H3PaymentRegistry,height:bigint,previousCertifiedTimestamp:number,certifiedTimestamp:number){
 const current=canonical(genesis,registry)
 check(time(previousCertifiedTimestamp)&&time(certifiedTimestamp)&&previousCertifiedTimestamp<=certifiedTimestamp&&certifiedTimestamp<=Number.MAX_SAFE_INTEGER-H3_PAYMENT_CHALLENGE_MS,'Invalid certified payment clock transition')
 if(!h3PaymentsEnabledAt(genesis,height))return current
 validateH3PaymentChannelsAt(genesis,current,height,previousCertifiedTimestamp)
 const gap=certifiedTimestamp-previousCertifiedTimestamp
 if(gap<=H3_PAYMENT_DISPUTE_MAX_GAP_MS||registryMeta.get(current)!.latestClose<=previousCertifiedTimestamp)return current
 let changed=false
 const rows=current.channels.map(c=>{if(c.closeAt===null||c.closeAt<=previousCertifiedTimestamp)return c;const closeAt=c.closeAt+gap;check(time(closeAt)&&closeAt<=certifiedTimestamp+H3_PAYMENT_CHALLENGE_MS,'Payment dispute deadline overflow');changed=true;return Object.freeze({...c,closeAt})})
 return changed?buildRegistry(genesis,rows):current
}
export function h3PaymentEscrowTotal(registry:H3PaymentRegistry){const meta=registryMeta.get(registry);if(!meta)throw Error('Canonical payment registry required');return meta.total}
const find=(channels:readonly H3PaymentChannel[],id:string)=>{let lo=0,hi=channels.length;while(lo<hi){const mid=(lo+hi)>>>1;if(channels[mid].channelId<id)lo=mid+1;else hi=mid}return lo}
function matches(row:H3PaymentChannel,proof:H3PaymentState){return proof.channelId===row.channelId&&proof.payer===row.payer&&proof.payee===row.payee&&proof.deposit===row.deposit&&proof.expiresAt===row.expiresAt}
/** The maximum signed cumulative amount wins, then sequence. A malicious
 * payer cannot pre-sign a high-sequence low-value receipt to defeat a larger
 * valid merchant receipt. After closing, no receipt can reduce payout or move
 * the challenge deadline. Expiry never auto-refunds/destructively prunes. */
export function applyH3PaymentChannel(genesis:PqH3Genesis,current:H3PaymentRegistry,tx:VerifiedH3PaymentChannel,height:bigint,certifiedTimestamp:number):{registry:H3PaymentRegistry;movements:readonly H3PaymentMovement[]}{
 verifiedH3PaymentChannelBytes(tx);check(h3PaymentsEnabledAt(genesis,height)&&tx.chainId===genesis.chainId&&time(certifiedTimestamp)&&certifiedTimestamp<=Number.MAX_SAFE_INTEGER-H3_PAYMENT_CHALLENGE_MS,'Invalid certified payment coordinates');const old=validateH3PaymentChannelsAt(genesis,current,height,certifiedTimestamp),channels=[...old.channels],escrow=h3PaymentEscrow(genesis),movements:H3PaymentMovement[]=[]
 const transfer=(from:string,recipient:string,amount:bigint)=>{if(amount>0n)movements.push(Object.freeze({from,recipient,amount}))}
 if(tx.kind==='open'){
  const i=find(channels,tx.id);check(channels[i]?.channelId!==tx.id&&tx.expiresAt!>certifiedTimestamp,'Duplicate or expired payment open');channels.splice(i,0,Object.freeze({channelId:tx.id,payer:tx.from,payee:tx.payee!,deposit:tx.deposit!,expiresAt:tx.expiresAt!,sequence:0n,paid:0n,closeAt:null}));transfer(tx.from,escrow,tx.deposit!)
 }else{
  const i=find(channels,tx.channelId!),row=channels[i];check(row?.channelId===tx.channelId&&(tx.from===row.payer||tx.from===row.payee),'Payment channel missing or unauthorized party');const proof=tx.proof
  if(proof){verifiedH3PaymentStateBytes(proof);check(proof.chainId===genesis.chainId&&proof.escrow===escrow&&matches(row,proof),'Payment proof does not match funded channel terms')}
  if(tx.kind==='close'){check(row.closeAt===null,'Payment channel already closing');channels[i]=Object.freeze({...row,sequence:proof?.sequence??0n,paid:proof?.paid??0n,closeAt:certifiedTimestamp+H3_PAYMENT_CHALLENGE_MS})}
  else if(tx.kind==='challenge'){check(row.closeAt!==null&&certifiedTimestamp<row.closeAt&&proof&&(proof.paid>row.paid||proof.paid===row.paid&&proof.sequence>row.sequence),'Payment challenge expired or not a higher cumulative claim');channels[i]=Object.freeze({...row,sequence:proof!.sequence,paid:proof!.paid})}
  else{check(row.closeAt!==null&&certifiedTimestamp>=row.closeAt,'Payment dispute window not finished');channels.splice(i,1);transfer(escrow,row.payee,row.paid);transfer(escrow,row.payer,row.deposit-row.paid)}
 }
 return Object.freeze({registry:buildRegistry(genesis,channels),movements:Object.freeze(movements)})
}
export function encodeH3PaymentChannels(genesis:PqH3Genesis,current:H3PaymentRegistry){const registry=canonical(genesis,current);return encodeValue([REGISTRY_TAG,hexToBytes(registry.chainId.slice(-128)),registry.channels.map(c=>rowMeta.get(c)!.packed)],stateLimits)}
export function decodeH3PaymentChannels(genesis:PqH3Genesis,encoded:Uint8Array){policy(genesis);const raw=bytes(encoded,H3_PAYMENT_REGISTRY_MAX_BYTES,false),d=decodeValue(raw,stateLimits);check(Array.isArray(d)&&d.length===3&&d[0]===REGISTRY_TAG&&chainPrefix+bytesToHex(bytes(d[1],64))===genesis.chainId&&Array.isArray(d[2])&&d[2].length<=H3_PAYMENT_MAX_ACTIVE_CHANNELS,'Invalid payment registry frame');const channels=d[2].map((c:unknown)=>{check(Array.isArray(c)&&(c as unknown[]).length===8,'Invalid payment registry row');const r=c as unknown[];return {channelId:txPrefix+bytesToHex(bytes(r[0],64)),payer:encodePqH3AddressDigest(bytes(r[1],48)),payee:encodePqH3AddressDigest(bytes(r[2],48)),deposit:r[3],expiresAt:r[4],sequence:r[5],paid:r[6],closeAt:r[7]} as H3PaymentChannel});const result=buildRegistry(genesis,channels);check(same(encodeH3PaymentChannels(genesis,result),raw),'Noncanonical payment registry');return result}
export function digestH3PaymentChannels(genesis:PqH3Genesis,current:H3PaymentRegistry){const registry=canonical(genesis,current),meta=registryMeta.get(registry)!;meta.digest??=sha3_512(encodeH3PaymentChannels(genesis,registry));return Uint8Array.from(meta.digest)}
