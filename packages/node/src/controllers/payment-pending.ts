/** A signed outbox record is never disposable merely because a local clock,
 * balance, transport, or temporary validation failure says so. Caller must
 * hold the account's Web Lock and pass an independently fresh certified tip. */
import {verifyH3Transaction,type VerifiedH3Transaction} from '@leofcoin/lib/pq-h3-transactions'
import type {PqH3Genesis} from '@leofcoin/lib/pq-h3-genesis'
import {h3PaymentsEnabledAt} from '@leofcoin/lib/pq-h3-payment-policy'
import {isH3PaymentOperation,type H3CertifiedPayments} from '@leofcoin/lib/pq-h3-payment-registry'
import {h3MandatePeriodIndex} from '@leofcoin/lib/pq-h3-payment-mandates'
import {assertPqH3Id} from '@leofcoin/lib/pq-h3-profile'
export type PendingRecord=Readonly<{id:string;nonce:number;bytes:string}>
export type VerifiedPending=Readonly<{record:PendingRecord;tx:VerifiedH3Transaction;bytes:Uint8Array}>
type Tip=Readonly<{height:bigint;time:number;id:string;nonce:number;registry:H3CertifiedPayments}>
export type RetiredPaymentReason='nonce-consumed'|'mandate-creation-expired'|'mandate-creation-period-ended'|'mandate-ended'|'mandate-period-ended'|'channel-opening-expired'
export const pendingKey=(chainId:string,account:string)=>'leofcoin:h3:pending:'+chainId+':'+account
export function verifyPendingRecord(genesis:PqH3Genesis,account:string,raw:string):VerifiedPending{
 let r:PendingRecord
 try{
  r=JSON.parse(raw)
  if(!r||Object.keys(r).sort().join(',')!=='bytes,id,nonce'||typeof r.bytes!=='string'||!r.bytes.length||r.bytes.length>22000||!Number.isSafeInteger(r.nonce)||r.nonce<1)throw Error('invalid pending record')
  const bytes=Uint8Array.from(atob(r.bytes),c=>c.charCodeAt(0)),tx=verifyH3Transaction(genesis,bytes)
  if(btoa(String.fromCharCode(...bytes))!==r.bytes||tx.chainId!==genesis.chainId||tx.from!==account||tx.id!==r.id||tx.nonce!==r.nonce)throw Error('invalid signed scope')
  return {record:r,tx,bytes}
 }catch{throw Error('The saved signed transaction could not be verified for this wallet and chain. It was retained; review certified history before retrying.')}
}
/** A reason here is intentionally a sufficient condition for all future
 * certified blocks, not merely an inadmissible next candidate. */
export function irreversiblePaymentReason(genesis:PqH3Genesis,pending:VerifiedPending,tip:Tip,hasCommitted:(id:string)=>boolean):RetiredPaymentReason|undefined{
 const tx=pending.tx
 if(!isH3PaymentOperation(tx)||tx.chainId!==genesis.chainId||!h3PaymentsEnabledAt(genesis,tip.height)||!Number.isSafeInteger(tip.time)||tip.time<0||!Number.isSafeInteger(tip.nonce)||tip.nonce<0||hasCommitted(tx.id))return undefined
 assertPqH3Id(tip.id,'block')
 if(tip.registry.mandates.chainId!==genesis.chainId||tip.registry.channels.chainId!==genesis.chainId)return undefined
 if(tx.nonce<=tip.nonce)return 'nonce-consumed'
 if(tx.nonce!==tip.nonce+1)return undefined
 if(tx.method==='payment-channel'){
  // Channel close/challenge deadlines can change; unresolved disputes must
  // never be forgotten. Only a signed open with certified expired terms.
  return tx.kind==='open'&&tx.expiresAt!==null&&tx.expiresAt<=tip.time?'channel-opening-expired':undefined
 }
 if(tx.kind==='create'){
  if(tx.expiresAt<=tip.time)return 'mandate-creation-expired'
  if(h3MandatePeriodIndex(tx.startsAt,tip.time)>0)return 'mandate-creation-period-ended'
  return undefined
 }
 if(tx.kind!=='charge')return undefined
 const row=tip.registry.mandates.mandates.find(r=>r.id===tx.mandateId)
 // A creation already committed cannot appear again after revocation,
 // exhaustion or expiry. An unknown ID might still be created in future.
 if(!row)return hasCommitted(tx.mandateId)?'mandate-ended':undefined
 if(row.merchant!==tx.from)return undefined
 if(row.expiresAt<=tip.time)return 'mandate-ended'
 if(h3MandatePeriodIndex(row.startsAt,tip.time)>tx.period||row.lastPeriod!==null&&row.lastPeriod>=tx.period)return 'mandate-period-ended'
 return undefined
}
/** Immutable archive before removing the exact checked outbox value. A quota
 * or conflicting archive/storage write leaves the old pending record intact. */
export function archiveRetiredPayment(storage:Pick<Storage,'getItem'|'setItem'|'removeItem'>,genesis:PqH3Genesis,account:string,raw:string,pending:VerifiedPending,tip:Tip,reason:RetiredPaymentReason){
 const key=pendingKey(genesis.chainId,account)
 if(storage.getItem(key)!==raw||pending.tx.from!==account||pending.tx.chainId!==genesis.chainId)throw Error('The saved transaction changed; review again.')
 const archiveKey='leofcoin:h3:pending-archive:'+genesis.chainId+':'+account+':'+pending.record.id+':'+crypto.randomUUID()
 const archive=JSON.stringify({version:1,chainId:genesis.chainId,account,reason,certifiedHeight:String(tip.height),certifiedTime:tip.time,certifiedBlock:tip.id,certifiedNonce:tip.nonce,original:raw})
 if(storage.getItem(archiveKey)!==null)throw Error('Archive key already exists; the pending transaction was retained.')
 storage.setItem(archiveKey,archive)
 if(storage.getItem(archiveKey)!==archive||storage.getItem(key)!==raw)throw Error('Unable to verify the archived transaction; the pending transaction was retained.')
 storage.removeItem(key)
 return archiveKey
}
