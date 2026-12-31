import test from 'node:test'
import assert from 'node:assert/strict'
import {createHash} from 'node:crypto'
import {join} from 'node:path'
import {pathToFileURL} from 'node:url'
import {ml_dsa87} from '@noble/post-quantum/ml-dsa.js'
import {encodeValue,decodeValue} from '@leofcoin/binary'
import {createPqH3Genesis,encodePqH3Genesis,validatePqH3Genesis,H3_PAYMENT_POLICY} from '../exports/pq-h3-genesis.js'
import {publicChainId,publicGenesisBase64} from '../exports/pq-h3-public-profile.js'
import {h3PaymentsEnabledAt} from '../exports/pq-h3-payment-policy.js'
import {pqH3Address} from '../exports/pq-h3-address.js'
import {PQ_H3_NETWORK,PQ_H3_SCHEME,PQ_H3_MAX_TRANSACTION_BYTES,pqH3SignatureContext} from '../exports/pq-h3-profile.js'
import {h3StakeEscrow} from '../exports/pq-h3-validator-admission.js'
import * as C from '../exports/pq-h3-payment-channels.js'
const candidate=process.env.LEOFCOIN_H3_CHECKPOINT_WALLET_CANDIDATE??process.env.LEOFCOIN_H3_WALLET_CANDIDATE??process.env.LEOFCOIN_PQ_H3_WALLET_PACKAGE_DIR
async function wallets(t){
 const PqH3Wallet=candidate&&(await import(pathToFileURL(join(candidate,'exports/pq-h3-wallet.js')).href)).PqH3Wallet
 const ws=Array.from({length:6},(_,i)=>{const seed=createHash('sha512').update('synthetic-payment-channel-'+i).digest();if(PqH3Wallet)return PqH3Wallet.fromSeed(seed,i);const {publicKey,secretKey}=ml_dsa87.keygen(seed.subarray(0,32));return {network:PQ_H3_NETWORK,scheme:PQ_H3_SCHEME,selectedAccount:pqH3Address(publicKey),publicKey,locked:false,chainId:undefined,bindChainId(id){this.chainId=id},signPreimage(_purpose,preimage){return ml_dsa87.sign(preimage,secretKey,{context:pqH3SignatureContext(this.chainId)})},destroy(){secretKey.fill(0)}}});t.after(()=>ws.forEach(w=>w.destroy()));return ws
}
const pin=built=>validatePqH3Genesis(encodePqH3Genesis(built),built.chainId)
function fixture(ws,policy=true){const committee=ws.slice(0,4).sort((a,b)=>a.selectedAccount<b.selectedAccount?-1:1);return pin(createPqH3Genesis({creator:committee[0].selectedAccount,target:'1000',initial:'1000',allocations:committee.map(w=>({address:w.selectedAccount,amount:'250'})),committee:committee.map(w=>w.publicKey),dexFactory:false,validatorPolicy:{minimumStake:'10',epochBlocks:4,unbondingEpochs:2,maxCandidates:8},...(policy?{paymentPolicy:H3_PAYMENT_POLICY}:{})}))}
const activation=2n,now=1000,expiry=5000,deadline=expiry+1+C.H3_PAYMENT_CHALLENGE_MS
function sign(g,w,kind,fields={},nonce=1){return C.signH3PaymentChannel(g,C.encodeH3UnsignedPaymentChannel({from:w.selectedAccount,kind,channelId:null,payee:null,deposit:null,expiresAt:null,proof:null,nonce,timestamp:now,...fields}),w)}
test('native channel funding, cumulative PQ signed claims, stale close, challenge, exact settlement and restart',async t=>{
 const ws=await wallets(t),g=fixture(ws);ws.forEach(w=>w.bindChainId(g.chainId));const [payer,merchant,rogue]=ws,escrow=C.h3PaymentEscrow(g)
 const balances=new Map([[payer.selectedAccount,250n],[merchant.selectedAccount,250n],[escrow,0n]]),committed=new Set();let reg=C.initializeH3PaymentChannels(g)
 function apply(tx,time,height=activation){assert(!committed.has(tx.id),'global transaction replay');const result=C.applyH3PaymentChannel(g,reg,tx,height,time);const next=new Map(balances);for(const move of result.movements){const before=next.get(move.from)??0n;assert(before>=move.amount,'insufficient actual funding');next.set(move.from,before-move.amount);next.set(move.recipient,(next.get(move.recipient)??0n)+move.amount)}assert.equal(C.h3PaymentEscrowTotal(result.registry),next.get(escrow));reg=result.registry;for(const [k,v] of next)balances.set(k,v);committed.add(tx.id);return result}
 const open=await sign(g,payer,'open',{payee:merchant.selectedAccount,deposit:100n,expiresAt:expiry});assert.equal(open.amount,100n);assert(open.size<PQ_H3_MAX_TRANSACTION_BYTES)
 assert.throws(()=>C.applyH3PaymentChannel(g,reg,open,1n,now),/Invalid certified/);assert.throws(()=>C.applyH3PaymentChannel(g,reg,{...open},activation,now),/Verified/);assert.throws(()=>apply(open,expiry),/expired/)
 const unfunded=await sign(g,payer,'open',{payee:merchant.selectedAccount,deposit:251n,expiresAt:expiry},2);assert.throws(()=>apply(unfunded,now),/insufficient actual funding/);assert.equal(reg.channels.length,0)
 apply(open,now);assert.equal(reg.channels[0].channelId,open.id);assert.equal(balances.get(payer.selectedAccount),150n);assert.equal(balances.get(escrow),100n);assert.throws(()=>C.applyH3PaymentChannel(g,reg,open,activation,now),/Duplicate/)
 const state={chainId:g.chainId,escrow,channelId:open.id,payer:payer.selectedAccount,payee:merchant.selectedAccount,deposit:100n,expiresAt:expiry,sequence:1n,paid:10n};const receipt=async(seq,paid)=>C.signH3PaymentState(g,{...state,sequence:seq,paid},payer),stale=await receipt(99n,10n),latest=await receipt(2n,75n),lower=await receipt(100n,50n),final=await receipt(3n,90n)
 assert.equal(C.verifyH3PaymentState(g,C.verifiedH3PaymentStateBytes(latest)).paid,75n);assert.throws(()=>C.verifiedH3PaymentStateBytes({...latest}),/Verified/);await assert.rejects(C.signH3PaymentState(g,{...state,paid:101n},payer));await assert.rejects(C.signH3PaymentState(g,state,merchant));await assert.rejects(C.signH3PaymentState(g,{...state,escrow:payer.selectedAccount},payer))
 const close=await sign(g,payer,'close',{channelId:open.id,proof:C.verifiedH3PaymentStateBytes(stale)},3);assert.equal(close.amount,0n);assert(close.size<PQ_H3_MAX_TRANSACTION_BYTES);apply(close,expiry+1);assert.equal(reg.channels[0].closeAt,deadline);assert.equal(reg.channels[0].paid,10n)
 const early=await sign(g,payer,'settle',{channelId:open.id},4);assert.throws(()=>apply(early,deadline-1),/window/)
 const other=await sign(g,rogue,'settle',{channelId:open.id},1);assert.throws(()=>apply(other,deadline),/unauthorized/)
 const challenge=async(proof,nonce)=>sign(g,merchant,'challenge',{channelId:open.id,proof:C.verifiedH3PaymentStateBytes(proof)},nonce)
 const update=await challenge(latest,1);apply(update,deadline-2);assert.equal(reg.channels[0].paid,75n);assert.equal(reg.channels[0].sequence,2n);assert.equal(reg.channels[0].closeAt,deadline)
 const lowerTx=await challenge(lower,2);assert.throws(()=>apply(lowerTx,deadline-1),/higher cumulative/)
 const finalTx=await challenge(final,3);assert.throws(()=>apply(finalTx,deadline),/expired/);apply(finalTx,deadline-1);assert.equal(reg.channels[0].paid,90n)
 const raw=C.encodeH3PaymentChannels(g,reg),digest=C.digestH3PaymentChannels(g,reg);reg=C.decodeH3PaymentChannels(g,raw);assert.deepEqual(C.digestH3PaymentChannels(g,reg),digest);assert.deepEqual(C.encodeH3PaymentChannels(g,reg),raw);assert.equal(C.h3PaymentEscrowTotal(reg),100n);assert.equal(balances.get(merchant.selectedAccount),250n)
 const corrupt=decodeValue(raw);corrupt[2][0][6]=101n;assert.throws(()=>C.decodeH3PaymentChannels(g,encodeValue(corrupt)));assert.throws(()=>C.decodeH3PaymentChannels(g,Uint8Array.from([...raw,0])));assert.throws(()=>C.decodeH3PaymentChannels(fixture(ws,false),raw))
 const settle=await sign(g,merchant,'settle',{channelId:open.id},4);const paid=apply(settle,deadline);assert.deepEqual(paid.movements,[{from:escrow,recipient:merchant.selectedAccount,amount:90n},{from:escrow,recipient:payer.selectedAccount,amount:10n}]);assert.equal(reg.channels.length,0);assert.equal(balances.get(payer.selectedAccount),160n);assert.equal(balances.get(merchant.selectedAccount),340n);assert.equal(balances.get(escrow),0n);assert.throws(()=>apply(settle,deadline),/replay/);assert.throws(()=>apply(open,now),/replay/);assert.throws(()=>C.applyH3PaymentChannel(g,reg,settle,activation,deadline),/missing/)
 console.log('Nested PQ receipt transaction bytes:',close.size,'of',PQ_H3_MAX_TRANSACTION_BYTES)

})

test('wrong chain, malicious receipt terms, malformed signed bytes, reserved escrows and inactive public chain fail closed',async t=>{
 const ws=await wallets(t),g=fixture(ws),old=fixture(ws,false);ws.forEach(w=>w.bindChainId(g.chainId));const [payer,merchant,rogue]=ws,escrow=C.h3PaymentEscrow(g)
 const publicGenesis=validatePqH3Genesis(Buffer.from(publicGenesisBase64,'base64'),publicChainId);assert.equal(h3PaymentsEnabledAt(publicGenesis,100000000n),false);assert.throws(()=>C.initializeH3PaymentChannels(publicGenesis));assert.throws(()=>C.initializeH3PaymentChannels(old))
 const open=await sign(g,payer,'open',{payee:merchant.selectedAccount,deposit:100n,expiresAt:expiry}),reg=C.applyH3PaymentChannel(g,C.initializeH3PaymentChannels(g),open,activation,now).registry
 const raw=C.verifiedH3PaymentChannelBytes(open),bad=decodeValue(raw);bad[3][0]^=1;assert.throws(()=>C.verifyH3PaymentChannel(g,encodeValue(bad)),/signature/);assert.throws(()=>C.verifyH3PaymentChannel(old,raw));assert.throws(()=>C.verifyH3PaymentChannel(g,Uint8Array.from([...raw,0])))
 await assert.rejects(sign(g,payer,'open',{payee:escrow,deposit:100n,expiresAt:expiry}));await assert.rejects(sign(g,payer,'open',{payee:h3StakeEscrow(g),deposit:100n,expiresAt:expiry}));
 const state={chainId:g.chainId,escrow,channelId:open.id,payer:payer.selectedAccount,payee:merchant.selectedAccount,deposit:100n,expiresAt:expiry,sequence:1n,paid:10n},good=await C.signH3PaymentState(g,state,payer),receipt=C.verifiedH3PaymentStateBytes(good),badReceipt=decodeValue(receipt);badReceipt[3][0]^=1;assert.throws(()=>C.verifyH3PaymentState(g,encodeValue(badReceipt)),/signature/)
 const second=await sign(g,payer,'open',{payee:merchant.selectedAccount,deposit:100n,expiresAt:expiry},2);assert.notEqual(second.id,open.id);await assert.rejects(sign(g,payer,'close',{channelId:second.id,proof:receipt},3))
 const falseTerms=await C.signH3PaymentState(g,{...state,deposit:101n,paid:101n},payer);const invalid=await sign(g,payer,'close',{channelId:open.id,proof:C.verifiedH3PaymentStateBytes(falseTerms)},4);assert.throws(()=>C.applyH3PaymentChannel(g,reg,invalid,activation,now),/terms/)
 const unauthorized=await sign(g,rogue,'close',{channelId:open.id},1);assert.throws(()=>C.applyH3PaymentChannel(g,reg,unauthorized,activation,now),/unauthorized/)
 const nilClose=await sign(g,merchant,'close',{channelId:open.id},1),closed=C.applyH3PaymentChannel(g,reg,nilClose,activation,now).registry;const validLate=await sign(g,merchant,'challenge',{channelId:open.id,proof:receipt},2);assert.equal(C.applyH3PaymentChannel(g,closed,validLate,activation,expiry+1).registry.channels[0].paid,10n,'expiry never destroys already signed merchant claim')
})

test('maximal canonical receipt and eight transaction dependencies stay within native 16KiB envelope',async t=>{
 const ws=await wallets(t),g=fixture(ws);ws.forEach(w=>w.bindChainId(g.chainId));const [payer,merchant]=ws,escrow=C.h3PaymentEscrow(g),max=(1n<<256n)-1n,channelId='lfc-pq-research-h3:transaction:'+'11'.repeat(64),dependsOn=Array.from({length:8},(_,i)=>'lfc-pq-research-h3:transaction:'+i.toString(16).padStart(2,'0').repeat(64))
 const full=await C.signH3PaymentState(g,{chainId:g.chainId,escrow,channelId,payer:payer.selectedAccount,payee:merchant.selectedAccount,deposit:max,expiresAt:Number.MAX_SAFE_INTEGER-C.H3_PAYMENT_CHALLENGE_MS,sequence:max,paid:max},payer)
 const tx=await sign(g,merchant,'challenge',{channelId,proof:C.verifiedH3PaymentStateBytes(full),dependsOn},Number.MAX_SAFE_INTEGER);assert(tx.size<=PQ_H3_MAX_TRANSACTION_BYTES);assert.equal(C.verifyH3PaymentChannel(g,C.verifiedH3PaymentChannelBytes(tx)).proof.paid,max);assert.equal(tx.dependsOn.length,8);console.log('Maximum nested PQ envelope bytes:',tx.size)
})

test('certified long quorum gap pauses only unsettled dispute windows; mature channels stay settleable',async t=>{
 const ws=await wallets(t),g=fixture(ws);ws.forEach(w=>w.bindChainId(g.chainId));const [payer,merchant]=ws,escrow=C.h3PaymentEscrow(g),window=C.H3_PAYMENT_CHALLENGE_MS,threshold=C.H3_PAYMENT_DISPUTE_MAX_GAP_MS
 let state=C.initializeH3PaymentChannels(g);const open1=await sign(g,payer,'open',{payee:merchant.selectedAccount,deposit:100n,expiresAt:expiry},1),open2=await sign(g,payer,'open',{payee:merchant.selectedAccount,deposit:100n,expiresAt:expiry},2)
 const apply=(tx,height,time)=>{const result=C.applyH3PaymentChannel(g,state,tx,height,time);state=result.registry;return result}
 apply(open1,2n,now);apply(open2,3n,now);const early=await sign(g,payer,'close',{channelId:open1.id},3),late=await sign(g,payer,'close',{channelId:open2.id},4)
 apply(early,4n,now);const earlyDeadline=now+window,secondClose=now+window-1000;let previousHeight=4n,progress=now;while(progress<secondClose){const next=Math.min(secondClose,progress+3600000);state=C.advanceH3PaymentChannels(g,state,++previousHeight,progress,next);progress=next}apply(late,previousHeight,secondClose)
 const previous=earlyDeadline+1000,lateDeadline=secondClose+window,resumed=lateDeadline+2*window;state=C.advanceH3PaymentChannels(g,state,++previousHeight,secondClose,previous);const resumedHeight=previousHeight+1n
 const snapshot=C.encodeH3PaymentChannels(g,state);state=C.decodeH3PaymentChannels(g,snapshot)
 assert.equal(C.advanceH3PaymentChannels(g,state,resumedHeight,previous,previous+threshold),state,'normal certified gap leaves deadline unchanged')
 assert.throws(()=>C.advanceH3PaymentChannels(g,state,resumedHeight,previous,previous-1),/clock transition/)
 const funded=C.h3PaymentEscrowTotal(state);state=C.advanceH3PaymentChannels(g,state,resumedHeight,previous,resumed)
 const get=id=>state.channels.find(c=>c.channelId===id)
 assert.equal(get(open1.id).closeAt,earlyDeadline,'already mature at previous certified tip must not reset');assert.equal(get(open2.id).closeAt,lateDeadline+resumed-previous);assert.equal(get(open2.id).expiresAt,expiry);assert.equal(C.h3PaymentEscrowTotal(state),funded)
 const settle1=await sign(g,merchant,'settle',{channelId:open1.id},1),settle2=await sign(g,merchant,'settle',{channelId:open2.id},2)
 assert.deepEqual(apply(settle1,resumedHeight,resumed).movements,[{from:escrow,recipient:payer.selectedAccount,amount:100n}]);assert.throws(()=>apply(settle2,resumedHeight,resumed),/window/)
 const highest=await C.signH3PaymentState(g,{chainId:g.chainId,escrow,channelId:open2.id,payer:payer.selectedAccount,payee:merchant.selectedAccount,deposit:100n,expiresAt:expiry,sequence:1n,paid:83n},payer),challenge=await sign(g,merchant,'challenge',{channelId:open2.id,proof:C.verifiedH3PaymentStateBytes(highest)},3);apply(challenge,resumedHeight,resumed);assert.equal(get(open2.id).paid,83n);const deadline=get(open2.id).closeAt
 // Simulate ordinary hourly certified progress for the live remainder. Each
 // heartbeat is below the pause threshold; the deadline is not moved again.
 let tip=resumed,height=resumedHeight;while(tip<deadline){const next=Math.min(deadline,tip+3600000);state=C.advanceH3PaymentChannels(g,state,++height,tip,next);tip=next}
 const final=await sign(g,merchant,'settle',{channelId:open2.id},4);assert.deepEqual(apply(final,height,deadline).movements,[{from:escrow,recipient:merchant.selectedAccount,amount:83n},{from:escrow,recipient:payer.selectedAccount,amount:17n}]);assert.equal(state.channels.length,0);assert.equal(C.h3PaymentEscrowTotal(state),0n)
})
