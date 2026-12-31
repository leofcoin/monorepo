import test from 'node:test'
import assert from 'node:assert/strict'
import {ml_dsa87} from '@noble/post-quantum/ml-dsa.js'
import {decodeValue,encodeValue} from '@leofcoin/binary'
import {pqH3Address} from '../exports/pq-h3-address.js'
import {createPqH3Genesis,encodePqH3Genesis,validatePqH3Genesis,H3_PAYMENT_POLICY} from '../exports/pq-h3-genesis.js'
import {PQ_H3_NETWORK,PQ_H3_SCHEME,pqH3SignatureContext} from '../exports/pq-h3-profile.js'
import {publicGenesisBase64,publicChainId} from '../exports/pq-h3-public-profile.js'
import {h3PaymentEscrow} from '../exports/pq-h3-payment-channels.js'
import {h3StakeEscrow} from '../exports/pq-h3-validator-admission.js'
import * as M from '../exports/pq-h3-payment-mandates.js'
const utc=(y,m,d,h=0,min=0)=>Date.UTC(y,m-1,d,h,min)

test('anchored UTC monthly boundaries clamp original date, including leap years and daylight transitions',()=>{
 const jan=utc(2028,1,31,9,37)
 assert.equal(M.h3MandatePeriodBoundary(jan,0),jan)
 assert.equal(M.h3MandatePeriodBoundary(jan,1),utc(2028,2,29,9,37))
 assert.equal(M.h3MandatePeriodBoundary(jan,2),utc(2028,3,31,9,37))
 assert.equal(M.h3MandatePeriodBoundary(jan,3),utc(2028,4,30,9,37))
 assert.equal(M.h3MandatePeriodBoundary(utc(2027,1,31),1),utc(2027,2,28))
 assert.equal(M.h3MandatePeriodIndex(jan,jan-1),-1)
 assert.equal(M.h3MandatePeriodIndex(jan,utc(2028,2,29,9,37)-1),0)
 assert.equal(M.h3MandatePeriodIndex(jan,utc(2028,2,29,9,37)),1)
 assert.equal(M.h3MandatePeriodIndex(jan,utc(2028,3,31,9,37)-1),1)
 assert.equal(M.h3MandatePeriodIndex(jan,utc(2028,3,31,9,37)),2)
 assert.equal(M.h3MandatePeriodBoundary(utc(2027,10,31,12),2),utc(2027,12,31,12))
 assert.throws(()=>M.h3MandatePeriodBoundary(jan,-1));assert.throws(()=>M.h3MandatePeriodBoundary(jan,1.5));assert.throws(()=>M.h3MandatePeriodIndex(jan,NaN))
})
function fixture(t){
 const keys=Array.from({length:6},(_,i)=>{const k=ml_dsa87.keygen(new Uint8Array(32).fill(170+i));return {...k,account:pqH3Address(k.publicKey)}})
 t.after(()=>keys.forEach(k=>k.secretKey.fill(0)))
 const initial=keys.slice(0,4).sort((a,b)=>a.account<b.account?-1:1),input={creator:initial[0].account,target:'1000',initial:'1000',allocations:initial.map(k=>({address:k.account,amount:'250'})),committee:initial.map(k=>k.publicKey),dexFactory:false,validatorPolicy:{minimumStake:'10',epochBlocks:4,unbondingEpochs:2,maxCandidates:8}}
 const pin=b=>validatePqH3Genesis(encodePqH3Genesis(b),b.chainId),g=pin(createPqH3Genesis({...input,paymentPolicy:H3_PAYMENT_POLICY})),old=pin(createPqH3Genesis(input)),other=pin(createPqH3Genesis({...input,paymentPolicy:H3_PAYMENT_POLICY,validatorPolicy:{...input.validatorPolicy,minimumStake:'11'}}))
 const signer=(k,genesis=g)=>({network:PQ_H3_NETWORK,scheme:PQ_H3_SCHEME,chainId:genesis.chainId,selectedAccount:k.account,publicKey:k.publicKey,locked:false,signPreimage:(_purpose,preimage)=>ml_dsa87.sign(preimage,k.secretKey,{context:pqH3SignatureContext(genesis.chainId)})})
 const sign=(k,payload,nonce=1,genesis=g)=>M.signH3PaymentMandate(genesis,M.encodeH3UnsignedPaymentMandate({from:k.account,...payload,nonce,timestamp:utc(2027,1,30)}),signer(k,genesis))
 return {keys,g,old,other,sign,signer,owner:keys[4],merchant:keys[5],rogue:keys[1]}
}
const terms=(merchant,startsAt=utc(2027,1,31,10),expiresAt=utc(2027,5,1))=>({kind:'create',merchant,perPeriodLimit:10n,totalLimit:25n,startsAt,expiresAt})

test('genuine ML-DSA mandate signatures are canonical, chain scoped and explicitly gated; reserved escrows rejected',async t=>{
 const {g,old,other,sign,signer,owner,merchant}=fixture(t),input={from:owner.account,...terms(merchant.account),nonce:1,timestamp:utc(2027,1,30)}
 const raw=M.encodeH3UnsignedPaymentMandate(input);assert.deepEqual(M.decodeH3UnsignedPaymentMandate(raw),{...input,dependsOn:[]})
 const tx=await sign(owner,terms(merchant.account)),wire=M.verifiedH3PaymentMandateBytes(tx)
 assert.equal(tx.method,'payment-mandate');assert.equal(tx.amount,0n);assert.equal(tx.to,M.paymentMandateContractAddress(g));assert.equal(M.verifyH3PaymentMandate(g,wire).id,tx.id)
 assert.throws(()=>M.verifyH3PaymentMandate(other,wire),/signature/);assert.throws(()=>M.verifyH3PaymentMandate(old,wire),/not scheduled/)
 const publicGenesis=validatePqH3Genesis(Buffer.from(publicGenesisBase64,'base64'),publicChainId);assert.throws(()=>M.verifyH3PaymentMandate(publicGenesis,wire),/not scheduled/)
 assert.throws(()=>M.applyH3PaymentMandate(g,M.initializeH3PaymentMandates(g),tx,1n,utc(2027,1,30)),/not active/)
 const mutated=decodeValue(wire);mutated[3][0]^=1;assert.throws(()=>M.verifyH3PaymentMandate(g,encodeValue(mutated)),/signature/)
 await assert.rejects(M.signH3PaymentMandate(g,raw,signer(merchant)),/Matching/)
 await assert.rejects(sign(owner,terms(h3PaymentEscrow(g))),/escrow/);await assert.rejects(sign(owner,terms(h3StakeEscrow(g))),/escrow/)
 assert.throws(()=>M.encodeH3UnsignedPaymentMandate({...input,merchant:owner.account}));assert.throws(()=>M.encodeH3UnsignedPaymentMandate({...input,expiresAt:utc(2031,1,1)}));assert.throws(()=>M.encodeH3UnsignedPaymentMandate({...input,perPeriodLimit:0n}));assert.throws(()=>M.encodeH3UnsignedPaymentMandate({...input,extra:'unknown'}));assert.throws(()=>M.encodeH3UnsignedPaymentMandate({...input,nonce:0}));assert.throws(()=>M.encodeH3UnsignedPaymentMandate({...input,dependsOn:[tx.id,tx.id]}))
})

test('monthly mandate authorizes only named merchant, one exact current-period charge, checked owner balance and immutable lifetime cap',async t=>{
 const {g,sign,owner,merchant,rogue}=fixture(t),start=utc(2027,1,31,10),before=start-1,expiry=utc(2027,5,1),clock=utc(2027,1,30),create=await sign(owner,terms(merchant.account,start,expiry))
 const initial=M.initializeH3PaymentMandates(g),created=M.applyH3PaymentMandate(g,initial,create,2n,clock);assert.equal(created.movement,undefined);assert.equal(initial.mandates.length,0);let state=created.registry
 assert.equal(M.h3PaymentMandate(g,state,create.id).owner,owner.account);assert.equal(M.h3PaymentMandate(g,state,create.id).merchant,merchant.account);assert.throws(()=>M.applyH3PaymentMandate(g,state,create,3n,clock),/Duplicate/)
 const charge=(key,period,amount,nonce=2)=>sign(key,{kind:'charge',mandateId:create.id,period,amount},nonce)
 const first=await charge(merchant,0,6n),foreign=await charge(rogue,0,6n),own=await charge(owner,0,6n),tooMuch=await charge(merchant,0,11n)
 assert.throws(()=>M.applyH3PaymentMandate(g,state,first,3n,before,100n),/period/)
 for(const tx of [foreign,own])assert.throws(()=>M.applyH3PaymentMandate(g,state,tx,3n,start,100n),/Unauthorized/)
 assert.throws(()=>M.applyH3PaymentMandate(g,state,tooMuch,3n,start,100n),/limit/)
 assert.throws(()=>M.applyH3PaymentMandate(g,state,first,3n,start,5n),/Insufficient/);assert.throws(()=>M.applyH3PaymentMandate(g,state,first,3n,start),/Insufficient/)
 assert.throws(()=>M.applyH3PaymentMandate(g,state,{...first},3n,start,100n),/Verified/);assert.equal(M.h3PaymentMandate(g,state,create.id).totalSpent,0n)
 const result=M.applyH3PaymentMandate(g,state,first,3n,start,6n);assert.deepEqual(result.movement,{from:owner.account,recipient:merchant.account,amount:6n});assert.equal(state.mandates[0].totalSpent,0n);state=result.registry
 const duplicate=await charge(merchant,0,1n,3);assert.throws(()=>M.applyH3PaymentMandate(g,state,duplicate,4n,start+10,100n),/period/);assert.throws(()=>M.applyH3PaymentMandate(g,state,first,4n,start+10,100n),/period/)
 const march=utc(2027,3,31,10),late=await charge(merchant,1,10n,4),third=await charge(merchant,2,10n,4)
 assert.throws(()=>M.applyH3PaymentMandate(g,state,late,5n,march,100n),/period/);state=M.applyH3PaymentMandate(g,state,third,5n,march,100n).registry;assert.equal(state.mandates[0].lastPeriod,2);assert.equal(state.mandates[0].totalSpent,16n)
 const april=utc(2027,4,30,10),exceed=await charge(merchant,3,10n,5),exact=await charge(merchant,3,9n,5);assert.throws(()=>M.applyH3PaymentMandate(g,state,exceed,6n,april,100n),/total limit/)
 const final=M.applyH3PaymentMandate(g,state,exact,6n,april,100n);assert.equal(final.movement.amount,9n);assert.equal(final.registry.mandates.length,0);assert.throws(()=>M.applyH3PaymentMandate(g,final.registry,exact,7n,april,100n),/absent/)
 // The globally finalized ID/nonce gate (worker integration) prevents any
 // recreation of an exhausted/revoked/expired creation transaction. No
 // lifetime tombstones are required in this bounded registry itself.
 const revokeByMerchant=await sign(merchant,{kind:'revoke',mandateId:create.id},6),revoke=await sign(owner,{kind:'revoke',mandateId:create.id},2)
 assert.throws(()=>M.applyH3PaymentMandate(g,created.registry,revokeByMerchant,3n,clock),/owner/);const removed=M.applyH3PaymentMandate(g,created.registry,revoke,3n,clock);assert.equal(removed.registry.mandates.length,0);assert.equal(removed.movement,undefined)
 assert.throws(()=>M.applyH3PaymentMandate(g,removed.registry,first,4n,start,100n),/absent/);assert.equal(M.advanceH3PaymentMandates(g,created.registry,4n,expiry).mandates.length,0);assert.throws(()=>M.applyH3PaymentMandate(g,created.registry,first,4n,expiry,100n),/expired/)
 const stale=await sign(owner,terms(merchant.account,start,expiry),3);assert.throws(()=>M.applyH3PaymentMandate(g,initial,stale,3n,utc(2027,3,1)),/out-of-range/)
 const far=await sign(owner,terms(merchant.account,utc(2028,2,1),utc(2028,3,1)),4);assert.throws(()=>M.applyH3PaymentMandate(g,initial,far,3n,clock),/out-of-range/)
 // A previously valid future-start authorization must stay valid across a
 // leap-day clamp, even if the exact 12-month clock boundary moves its hour.
 const leapBefore=utc(2028,2,28,23),leapAfter=utc(2028,2,29,0),future=utc(2029,2,28,23),leapCreate=await sign(owner,terms(merchant.account,future,utc(2029,3,31)),5),leapState=M.applyH3PaymentMandate(g,initial,leapCreate,2n,leapBefore).registry;assert.equal(M.advanceH3PaymentMandates(g,leapState,3n,leapAfter),leapState)
})

test('compact sorted registry commitment restores exact state, rejects malformed or future spend and exceeds arbitrary small owner caps',async t=>{
 const {g,other,sign,owner,merchant}=fixture(t),start=utc(2027,1,31),creation=await sign(owner,terms(merchant.account,start,utc(2028,1,31))),initial=M.initializeH3PaymentMandates(g)
 const created=M.applyH3PaymentMandate(g,initial,creation,2n,utc(2027,1,30)).registry,charge=await sign(merchant,{kind:'charge',mandateId:creation.id,period:1,amount:10n},2),at=utc(2027,2,28),paid=M.applyH3PaymentMandate(g,created,charge,3n,at,100n).registry
 const wire=M.encodeH3PaymentMandates(g,paid),restored=M.decodeH3PaymentMandates(g,wire);assert.deepEqual(restored,paid);assert.deepEqual(M.h3PaymentMandatesDigest(g,restored),M.h3PaymentMandatesDigest(g,paid));assert.deepEqual(M.encodeH3PaymentMandates(g,restored),wire);assert.equal(M.advanceH3PaymentMandates(g,restored,4n,at),restored)
 assert.throws(()=>M.decodeH3PaymentMandates(other,wire),/frame/);assert.throws(()=>M.advanceH3PaymentMandates(g,restored,4n,at-1),/certified clock/)
 const malformed=decodeValue(wire);malformed[2][0][8]=null;assert.throws(()=>M.decodeH3PaymentMandates(g,encodeValue(malformed)),/Uncharged/)
 const tooSpent=decodeValue(wire);tooSpent[2][0][5]=25n;assert.throws(()=>M.decodeH3PaymentMandates(g,encodeValue(tooSpent)),/terms/)
 const base={...created.mandates[0]},rows=Array.from({length:20000},(_,i)=>({...base,id:'lfc-pq-research-h3:transaction:'+i.toString(16).padStart(128,'0')})),large=M.advanceH3PaymentMandates(g,{chainId:g.chainId,mandates:rows},3n,start)
 const compact=M.encodeH3PaymentMandates(g,large);assert.equal(large.mandates.length,20000);assert(compact.length<M.H3_MANDATE_REGISTRY_MAX_BYTES);assert.equal(M.h3PaymentMandatesDigest(g,large).length,64);assert.equal(M.h3PaymentMandate(g,large,rows.at(-1).id).merchant,merchant.account)
 assert.throws(()=>M.advanceH3PaymentMandates(g,{chainId:g.chainId,mandates:[rows[1],rows[0]]},3n,start),/order/)
 const max=(1n<<256n)-1n,oversized=Array.from({length:52000},(_,i)=>({...base,id:'lfc-pq-research-h3:transaction:'+i.toString(16).padStart(128,'0'),perPeriodLimit:max,totalLimit:max}));assert.throws(()=>M.advanceH3PaymentMandates(g,{chainId:g.chainId,mandates:oversized},3n,start),/encoded state budget/)
 console.log(JSON.stringify({activeMandates:large.mandates.length,compactBytes:compact.length,digestBytes:64,encodedBudget:M.H3_MANDATE_REGISTRY_MAX_BYTES}))
})

import {h3PaymentProposalClockAcceptable,h3PaymentTransactionTimeAcceptable,H3_PAYMENT_CLOCK_TOLERANCE_MS,h3PaymentsEnabledAt} from '../exports/pq-h3-payment-policy.js'
test('fresh voting clock is bounded exclusively after deliberate activation',t=>{
 const {g,old}=fixture(t),now=Date.UTC(2027,0,31),d=H3_PAYMENT_CLOCK_TOLERANCE_MS
 const publicGenesis=validatePqH3Genesis(Uint8Array.from(Buffer.from(publicGenesisBase64,'base64')),publicChainId)
 assert.equal(h3PaymentsEnabledAt(publicGenesis,1000000n),false)
 assert.equal(h3PaymentProposalClockAcceptable(old,3n,now+d+1,now),true)
 assert.equal(h3PaymentProposalClockAcceptable(g,1n,now+d+1,now),true)
 assert.equal(h3PaymentProposalClockAcceptable(g,2n,now+d,now),true)
 assert.equal(h3PaymentProposalClockAcceptable(g,2n,now+d+1,now),false)
 assert.equal(h3PaymentProposalClockAcceptable(g,2n,now-d-1,now),false)
 assert.equal(h3PaymentProposalClockAcceptable(g,2n,NaN,now),false)
 assert.equal(h3PaymentTransactionTimeAcceptable(g,2n,now+d+1,now),false)
 assert.equal(h3PaymentTransactionTimeAcceptable(g,2n,now-d*100,now),true)
})
