/** Browser payment UI boundary. Consensus, signing, durable proofs and
 * activation belong to the independently verified H3 node, never this view. */
import { assertPqH3Address } from '@leofcoin/lib/pq-h3-address'
import { assertPqH3Id } from '@leofcoin/lib/pq-h3-profile'
export type PaymentScope=Readonly<{chainId:string;account:string;certifiedHeight?:bigint}>
export type PaymentCapabilities=Readonly<{chainId:string;certifiedHeight:bigint;certifiedTime:number;active:boolean}>
export type PaymentMandateRow=Readonly<{id:string;owner:string;merchant:string;perPeriodLimit:bigint;totalLimit:bigint;totalSpent:bigint;startsAt:number;expiresAt:number;lastPeriod:number|null}>
export type PaymentChannelRow=Readonly<{channelId:string;payer:string;payee:string;deposit:bigint;expiresAt:number;sequence:bigint;paid:bigint;closeAt:number|null;signedPaid?:bigint;signedSequence?:bigint}>
export type PaymentReceiptState=Readonly<{chainId:string;escrow:string;channelId:string;payer:string;payee:string;deposit:bigint;expiresAt:number;sequence:bigint;paid:bigint}>
export type PaymentReceipt=Readonly<{bytes:Uint8Array;state:PaymentReceiptState}>
export type PaymentOperation=
 | {type:'mandate';kind:'create';merchant:string;perPeriodLimit:bigint;totalLimit:bigint;startsAt:number;expiresAt:number}
 | {type:'mandate';kind:'charge';mandateId:string;period:number;amount:bigint}
 | {type:'mandate';kind:'revoke';mandateId:string}
 | {type:'channel';kind:'open';channelId:null;payee:string;deposit:bigint;expiresAt:number;proof:null}
 | {type:'channel';kind:'close'|'challenge'|'settle';channelId:string;payee:null;deposit:null;expiresAt:null;proof:Uint8Array|null}
export type ChannelPaymentRequest=Readonly<{channelId:string;amount:bigint;requestId:string}>
export type PaymentPending=Readonly<{hash:string;wait:Promise<unknown>}>
export type PaymentReceiptVerification=Readonly<{state:PaymentReceiptState;accepted:boolean;previousPaid?:bigint;delta?:bigint;settlementOnly?:boolean}>
export interface PaymentChain {
 h3:true
 state?:{sync?:string}
 paymentCapabilities():Promise<PaymentCapabilities>
 paymentMandates(account:string):Promise<readonly PaymentMandateRow[]>
 paymentChannels(account:string):Promise<readonly PaymentChannelRow[]>
 submitPaymentOperation(input:PaymentOperation,scope:PaymentScope):Promise<PaymentPending>
 signChannelPayment(input:ChannelPaymentRequest,scope:PaymentScope):Promise<PaymentReceipt>
 verifyChannelReceipt(bytes:Uint8Array,scope:PaymentScope):Promise<PaymentReceiptVerification>
 importChannelReceipt(bytes:Uint8Array,scope:PaymentScope):Promise<PaymentReceipt>
 getChannelReceipt(channelId:string):Promise<PaymentReceipt|null|undefined>
}
export function paymentChain(value:unknown):PaymentChain|null{
 if(!value||typeof value!=='object')return null
 const v=value as Record<string,unknown>
 if(v.h3!==true||!['paymentCapabilities','paymentMandates','paymentChannels','submitPaymentOperation','signChannelPayment','verifyChannelReceipt','importChannelReceipt','getChannelReceipt'].every(k=>typeof v[k]==='function'))return null
 return value as PaymentChain
}
const MAX_UINT=(1n<<256n)-1n
export function positivePaymentUnits(value:unknown):bigint{
 const text=String(value??'').trim()
 if(!/^[1-9]\d{0,77}$/.test(text))throw Error('Enter a positive whole number of test units.')
 const units=BigInt(text)
 if(units>MAX_UINT)throw Error('Amount exceeds the protocol limit.')
 return units
}
export function paymentAddress(value:unknown):string{
 const address=String(value??'').trim()
 assertPqH3Address(address)
 return address
}
export function checkedPaymentCapabilities(value:PaymentCapabilities,chainId:string){
 assertPqH3Id(chainId,'chain')
 if(!value||value.chainId!==chainId||typeof value.active!=='boolean'||typeof value.certifiedHeight!=='bigint'||value.certifiedHeight<0n||!Number.isSafeInteger(value.certifiedTime)||value.certifiedTime<0)throw Error('No matching certified payment capability.')
 return value
}
export function channelPaid(row:PaymentChannelRow){
 if(typeof row.deposit!=='bigint'||typeof row.paid!=='bigint'||typeof row.sequence!=='bigint'||row.deposit<=0n||row.paid<0n||row.paid>row.deposit||row.sequence<0n)throw Error('Invalid certified channel state.')
 const local=row.signedPaid??0n,sequence=row.signedSequence??0n
 if(typeof local!=='bigint'||typeof sequence!=='bigint'||local<0n||local>row.deposit||sequence<0n)throw Error('Invalid locally verified channel proof.')
 const paid=local>row.paid?local:row.paid
 return {paid,available:row.deposit-paid,local,higher:local>row.paid||local===row.paid&&sequence>row.sequence}
}

export function checkedMandates(rows:readonly PaymentMandateRow[],account:string){
 if(!Array.isArray(rows))throw Error('Missing certified mandate state.')
 for(const row of rows){
  if(!row||row.owner!==account&&row.merchant!==account||row.owner===row.merchant||
   typeof row.perPeriodLimit!=='bigint'||row.perPeriodLimit<=0n||typeof row.totalLimit!=='bigint'||row.totalLimit<row.perPeriodLimit||
   typeof row.totalSpent!=='bigint'||row.totalSpent<0n||row.totalSpent>row.totalLimit||
   !Number.isSafeInteger(row.startsAt)||row.startsAt<0||!Number.isSafeInteger(row.expiresAt)||row.expiresAt<=row.startsAt||
   row.lastPeriod!==null&&(!Number.isSafeInteger(row.lastPeriod)||row.lastPeriod<0))throw Error('Invalid certified mandate state.')
  assertPqH3Id(row.id,'transaction');assertPqH3Address(row.owner);assertPqH3Address(row.merchant)
 }
 return rows
}
export function checkedChannels(rows:readonly PaymentChannelRow[],account:string){
 if(!Array.isArray(rows))throw Error('Missing certified channel state.')
 for(const row of rows){
  if(!row||row.payer!==account&&row.payee!==account||row.payer===row.payee||!Number.isSafeInteger(row.expiresAt)||row.expiresAt<0||
   row.closeAt!==null&&(!Number.isSafeInteger(row.closeAt)||row.closeAt<0))throw Error('Invalid certified channel state.')
  assertPqH3Id(row.channelId,'transaction');assertPqH3Address(row.payer);assertPqH3Address(row.payee);channelPaid(row)
 }
 return rows
}
export const STORE_REQUEST_TYPE='leofcoin-store-payment:v1'
export const MAX_REQUEST_BYTES=2048
export const MAX_RECEIPT_BYTES=16*1024
export type StorePaymentRequest=Readonly<{type:typeof STORE_REQUEST_TYPE;chainId:string;merchant:string;amount:string;requestId:string;expiresAt:number;channelId:string|null}>
const uuid=/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/
/** Compact unsigned request only; never recognized as an L1 transfer.
 * The cumulative signed receipt is a separate binary file. */
export function parseStorePaymentRequest(text:string,chainId:string,certifiedTime:number):StorePaymentRequest{
 if(typeof text!=='string'||new TextEncoder().encode(text).byteLength>MAX_REQUEST_BYTES)throw Error('Payment request exceeds the supported size.')
 const v=JSON.parse(text)
 if(!v||typeof v!=='object'||Array.isArray(v)||Object.keys(v).sort().join(',')!=='amount,chainId,channelId,expiresAt,merchant,requestId,type'||v.type!==STORE_REQUEST_TYPE||v.chainId!==chainId)throw Error('Not a matching store payment request for this chain.')
 assertPqH3Id(chainId,'chain');assertPqH3Address(v.merchant)
 if(typeof v.amount!=='string'||positivePaymentUnits(v.amount).toString()!==v.amount||typeof v.requestId!=='string'||!uuid.test(v.requestId)||!Number.isSafeInteger(v.expiresAt)||v.expiresAt<=certifiedTime||v.expiresAt>certifiedTime+24*60*60*1000)throw Error('Invalid amount, request ID or expired store payment request.')
 if(v.channelId!==null)assertPqH3Id(v.channelId,'transaction')
 return Object.freeze({...v})
}
export function createStorePaymentRequest(input:{chainId:string;merchant:string;amount:bigint;requestId:string;expiresAt:number;channelId?:string|null},certifiedTime:number){
 return parseStorePaymentRequest(JSON.stringify({type:STORE_REQUEST_TYPE,chainId:input.chainId,merchant:input.merchant,amount:input.amount.toString(),requestId:input.requestId,expiresAt:input.expiresAt,channelId:input.channelId??null}),input.chainId,certifiedTime)
}
export function assertReceipt(value:PaymentReceipt,scope:PaymentScope,channelId:string){
 if(!value||!(value.bytes instanceof Uint8Array)||!value.bytes.length||value.bytes.length>MAX_RECEIPT_BYTES||value.state?.chainId!==scope.chainId||value.state.channelId!==channelId||value.state.payer!==scope.account&&value.state.payee!==scope.account||typeof value.state.paid!=='bigint'||typeof value.state.deposit!=='bigint'||value.state.deposit<=0n||value.state.paid<0n||value.state.paid>value.state.deposit||typeof value.state.sequence!=='bigint'||value.state.sequence<=0n||!Number.isSafeInteger(value.state.expiresAt))throw Error('The node returned an invalid channel receipt.')
 assertPqH3Address(value.state.payer);assertPqH3Address(value.state.payee);assertPqH3Address(value.state.escrow);assertPqH3Id(value.state.channelId,'transaction')
 return value
}
