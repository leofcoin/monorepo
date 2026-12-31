import test from 'node:test'
import assert from 'node:assert/strict'
import {createHash} from 'node:crypto'
import {PqH3Wallet} from '@leofcoin/multi-wallet/pq-h3'
import {createPqH3Genesis,encodePqH3Genesis,validatePqH3Genesis} from '@leofcoin/lib/pq-h3-genesis'
import {signH3PaymentMandate,encodeH3UnsignedPaymentMandate,verifiedH3PaymentMandateBytes} from '@leofcoin/lib/pq-h3-payment-mandates'
import {signH3PaymentChannel,encodeH3UnsignedPaymentChannel,verifiedH3PaymentChannelBytes} from '@leofcoin/lib/pq-h3-payment-channels'
import {initializeH3CertifiedPayments,applyH3CertifiedPayment,advanceH3CertifiedPayments} from '@leofcoin/lib/pq-h3-payment-registry'
import {pendingKey,verifyPendingRecord,irreversiblePaymentReason,archiveRetiredPayment} from '../src/controllers/payment-pending.ts'
const start=Date.UTC(2027,0,31),end=Date.UTC(2027,3,30),period1=Date.UTC(2027,1,28),id='lfc-pq-research-h3:block:'+'12'.repeat(64)
const walletList=t=>{const ws=Array.from({length:6},(_,i)=>PqH3Wallet.fromSeed(createHash('sha512').update('pending-payment-only-'+i).digest(),0));t.after(()=>ws.forEach(w=>w.destroy()));return ws}
const fixture=t=>{
 const ws=walletList(t),committee=ws.slice(0,4).sort((a,b)=>a.selectedAccount<b.selectedAccount?-1:1),built=createPqH3Genesis({creator:committee[0].selectedAccount,target:'6000',initial:'6000',allocations:ws.map(w=>({address:w.selectedAccount,amount:'1000'})),committee:committee.map(w=>w.publicKey),dexFactory:false,paymentPolicy:'native-payments:v1'})
 const g=validatePqH3Genesis(encodePqH3Genesis(built),built.chainId);ws.forEach(w=>w.bindChainId(g.chainId))
 const [payer,merchant]=ws.slice(4),state=initializeH3CertifiedPayments(g,0n)
 const signM=(w,input,nonce=1)=>signH3PaymentMandate(g,encodeH3UnsignedPaymentMandate({from:w.selectedAccount,nonce,timestamp:start,...input}),w)
 const signC=(w,input,nonce=1)=>signH3PaymentChannel(g,encodeH3UnsignedPaymentChannel({from:w.selectedAccount,nonce,timestamp:start,channelId:null,payee:null,deposit:null,expiresAt:null,proof:null,...input}),w)
 const raw=tx=>JSON.stringify({id:tx.id,nonce:tx.nonce,bytes:Buffer.from(tx.method==='payment-channel'?verifiedH3PaymentChannelBytes(tx):verifiedH3PaymentMandateBytes(tx)).toString('base64')})
 const v=tx=>verifyPendingRecord(g,tx.from,raw(tx)),tip=(time=start,registry=state,nonce=0)=>({height:5n,time,id,nonce,registry})
 return {g,payer,merchant,state,signM,signC,raw,v,tip}
}
test('only irreversible certified calendar and expiry evidence retires a verified payment; future period/unknown mandate remain pending',async t=>{
 const {g,payer,merchant,state,signM,signC,v,tip}=fixture(t),m=await signM(payer,{kind:'create',merchant:merchant.selectedAccount,perPeriodLimit:10n,totalLimit:100n,startsAt:start,expiresAt:end}),open=await signC(payer,{kind:'open',payee:merchant.selectedAccount,deposit:20n,expiresAt:period1})
 const known=tx=>tx===m.id,reason=(tx,time,registry=state,nonce=0,committed=()=>false)=>irreversiblePaymentReason(g,v(tx),tip(time,registry,nonce),committed)
 assert.equal(reason(m,period1-1),undefined);assert.equal(reason(m,period1),'mandate-creation-period-ended');assert.equal(reason(m,end),'mandate-creation-expired')
 assert.equal(reason(open,period1-1),undefined);assert.equal(reason(open,period1),'channel-opening-expired')
 assert.equal(reason(open,period1, state,0,tx=>tx===open.id),undefined);assert.equal(reason(open,start,state,1),'nonce-consumed')
 const row=applyH3CertifiedPayment(g,state,m,2n,start,1000n).state,charge=await signM(merchant,{kind:'charge',mandateId:m.id,period:0,amount:7n}),future=await signM(merchant,{kind:'charge',mandateId:m.id,period:1,amount:7n})
 assert.equal(reason(charge,start,row),undefined);assert.equal(reason(charge,period1,row),'mandate-period-ended');assert.equal(reason(future,start,row),undefined)
 assert.equal(reason(charge,start,state),undefined);assert.equal(reason(charge,end,state,0,known),'mandate-ended')
 const expired=advanceH3CertifiedPayments(g,row,5n,end,start)
 assert.equal(reason(charge,end,expired,0,known),'mandate-ended')
 const close=await signC(payer,{kind:'close',channelId:open.id}),settle=await signC(payer,{kind:'settle',channelId:open.id})
 assert.equal(reason(close,end),undefined);assert.equal(reason(settle,end),undefined)
})
test('archive preserves exact bytes and certified evidence, refuses tampered scope and leaves pending intact on quota failure',async t=>{
 const {g,payer,merchant,signC,v,raw,tip}=fixture(t),open=await signC(payer,{kind:'open',payee:merchant.selectedAccount,deposit:20n,expiresAt:period1}),value=raw(open),key=pendingKey(g.chainId,payer.selectedAccount)
 const pending=v(open),certified=tip(period1),reason=irreversiblePaymentReason(g,pending,certified,()=>false)
 assert.equal(reason,'channel-opening-expired')
 assert.throws(()=>verifyPendingRecord(g,merchant.selectedAccount,value),/retained/)
 assert.throws(()=>verifyPendingRecord(g,payer.selectedAccount,JSON.stringify({...JSON.parse(value),nonce:2})),/retained/)
 assert.throws(()=>verifyPendingRecord(g,payer.selectedAccount,JSON.stringify({...JSON.parse(value),id:'bad'})),/retained/)
 const data=new Map([[key,value]]),storage={getItem:k=>data.get(k)??null,setItem:(k,v)=>data.set(k,v),removeItem:k=>data.delete(k)}
 assert.throws(()=>archiveRetiredPayment({...storage,setItem(){throw Error('quota')}},g,payer.selectedAccount,value,pending,certified,reason),/quota/)
 assert.equal(storage.getItem(key),value)
 const archive=archiveRetiredPayment(storage,g,payer.selectedAccount,value,pending,certified,reason)
 assert.equal(storage.getItem(key),null);assert.equal(JSON.parse(storage.getItem(archive)).original,value);assert.equal(JSON.parse(storage.getItem(archive)).certifiedBlock,id)
 assert.throws(()=>archiveRetiredPayment(storage,g,payer.selectedAccount,value,pending,certified,reason),/changed/)
 storage.setItem(key,value)
 const second=archiveRetiredPayment(storage,g,payer.selectedAccount,value,pending,certified,reason)
 assert.notEqual(second,archive);assert.equal(data.size,2)
})
