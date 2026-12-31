import test from 'node:test'
import assert from 'node:assert/strict'
import { encodePqH3AddressDigest } from '@leofcoin/lib/pq-h3-address'
import { paymentChain,positivePaymentUnits,checkedPaymentCapabilities,checkedMandates,checkedChannels,channelPaid,createStorePaymentRequest,parseStorePaymentRequest,assertReceipt,MAX_RECEIPT_BYTES } from '../src/controllers/payment-ui-contract.ts'
const chain='lfc-pq-research-h3:chain:'+'ab'.repeat(64),other='lfc-pq-research-h3:chain:'+'cd'.repeat(64),id='lfc-pq-research-h3:transaction:'+'ef'.repeat(64)
const merchant=encodePqH3AddressDigest(new Uint8Array(48).fill(1)),payer=encodePqH3AddressDigest(new Uint8Array(48).fill(2))
const now=Date.now(),requestId='12345678-1234-4234-8234-123456789abc'
test('wallet payments require complete H3 facade and exact verified activation scope',()=>{
 assert.equal(paymentChain({h3:true}),null)
 const facade={h3:true,...Object.fromEntries(['paymentCapabilities','paymentMandates','paymentChannels','submitPaymentOperation','signChannelPayment','verifyChannelReceipt','importChannelReceipt','getChannelReceipt'].map(k=>[k,()=>{}]))}
 assert.equal(paymentChain(facade),facade)
 assert.equal(checkedPaymentCapabilities({chainId:chain,certifiedHeight:3n,certifiedTime:now,active:false},chain).active,false)
 assert.throws(()=>checkedPaymentCapabilities({chainId:other,certifiedHeight:3n,certifiedTime:now,active:true},chain),/matching/)
 for(const amount of ['0','-1','1.2','1e2','1'.repeat(80)])assert.throws(()=>positivePaymentUnits(amount))
 assert.equal(positivePaymentUnits('10'),10n)
})
test('compact unsigned store QR format is chain-bound, expiring, distinct from L1 and rejects extra fields',()=>{
 const req=createStorePaymentRequest({chainId:chain,merchant,amount:42n,requestId,expiresAt:now+60_000,channelId:id},now)
 const qr=JSON.stringify(req)
 assert.ok(qr.length<1024)
 assert.deepEqual(parseStorePaymentRequest(qr,chain,now),req)
 assert.equal(Object.hasOwn(req,'to'),false)
 assert.equal(req.amount,'42')
 for(const invalid of [{...req,chainId:other},{...req,amount:'01'},{...req,merchant:'invalid'},{...req,expiresAt:now},{...req,requestId:'invalid'},{...req,to:merchant},{...req,type:'pay'}])
  assert.throws(()=>parseStorePaymentRequest(JSON.stringify(invalid),chain,now))
 assert.throws(()=>parseStorePaymentRequest('x'.repeat(2049),chain,now),/size/)
})
test('certified claim, highest locally signed receipt and available funds remain distinct',()=>{
 const row={channelId:id,payer,payee:merchant,deposit:100n,paid:20n,sequence:1n,signedPaid:35n,signedSequence:2n,expiresAt:now+3600000,closeAt:null}
 assert.deepEqual(channelPaid(row),{paid:35n,available:65n,local:35n,higher:true})
 assert.equal(channelPaid({...row,signedPaid:10n,signedSequence:99n}).paid,20n)
 assert.throws(()=>channelPaid({...row,signedPaid:101n}),/invalid/i)
 const state={chainId:chain,escrow:merchant,channelId:id,payer,payee:merchant,deposit:100n,paid:35n,sequence:2n,expiresAt:row.expiresAt}
 const receipt={bytes:new Uint8Array(7500),state}
 assert.equal(assertReceipt(receipt,{chainId:chain,account:payer},id),receipt)
 assert.throws(()=>assertReceipt({...receipt,bytes:new Uint8Array(MAX_RECEIPT_BYTES+1)},{chainId:chain,account:payer},id),/invalid/)
 assert.throws(()=>assertReceipt({...receipt,state:{...state,chainId:other}},{chainId:chain,account:payer},id),/invalid/)
})

test('malformed or foreign scoped rows fail closed before rendering',()=>{
 const row={id,owner:payer,merchant,perPeriodLimit:10n,totalLimit:100n,totalSpent:20n,startsAt:now,expiresAt:now+3600000,lastPeriod:1}
 assert.equal(checkedMandates([row],payer)[0],row)
 assert.throws(()=>checkedMandates([{...row,totalSpent:101n}],payer))
 assert.throws(()=>checkedMandates([{...row,merchant:payer}],payer))
 const channel={channelId:id,payer,payee:merchant,deposit:100n,paid:0n,sequence:0n,expiresAt:now+3600000,closeAt:null}
 assert.equal(checkedChannels([channel],merchant)[0],channel)
 assert.throws(()=>checkedChannels([{...channel,channelId:'invalid'}],merchant))
 assert.throws(()=>checkedChannels([{...channel,payee:payer}],payer))
})
