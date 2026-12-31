import test from 'node:test'
import assert from 'node:assert/strict'
import {mkdtemp,rm,realpath} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {createHash} from 'node:crypto'
import {ml_dsa87} from '@noble/post-quantum/ml-dsa.js'
import {encodeValue} from '@leofcoin/binary'
import {PqH3Ledger} from '@leofcoin/chain/pq-h3-ledger'
import {PqH3ValidatorJournal} from '@leofcoin/chain/pq-h3-validator-journal'
import {createPqH3Genesis,encodePqH3Genesis,validatePqH3Genesis,H3_PAYMENT_POLICY} from '@leofcoin/lib/pq-h3-genesis'
import {pqH3Address} from '@leofcoin/lib/pq-h3-address'
import {PQ_H3_NETWORK,PQ_H3_SCHEME,pqH3SignatureContext} from '@leofcoin/lib/pq-h3-profile'
import {initializeH3Membership,h3MembershipRoster,advanceH3Membership} from '@leofcoin/lib/pq-h3-validator-admission'
import {encodeH3UnsignedTransfer,signH3Transfer,verifiedH3TransactionBytes} from '@leofcoin/lib/pq-h3-transactions'
import {encodeH3UnsignedPaymentChannel,signH3PaymentChannel,h3PaymentEscrow,H3_PAYMENT_CHALLENGE_MS} from '@leofcoin/lib/pq-h3-payment-channels'
import {encodeH3UnsignedPaymentMandate,signH3PaymentMandate} from '@leofcoin/lib/pq-h3-payment-mandates'
import * as C from '@leofcoin/lib/pq-h3-consensus'
import * as P from '@leofcoin/lib/pq-h3-checkpoint'

test('actual native payment ledgers retain old escrow baseline and replay certified clock, preview and checkpoint suffix',{timeout:120000},async t=>{
 const keys=Array.from({length:4},(_,i)=>{const k=ml_dsa87.keygen(createHash('sha256').update('synthetic-only-native-payment-ledger-'+i).digest());return {...k,account:pqH3Address(k.publicKey)}}).sort((a,b)=>a.account<b.account?-1:1)
 const definition=createPqH3Genesis({creator:keys[0].account,target:'1000',initial:'1000',allocations:keys.map(k=>({address:k.account,amount:'250'})),committee:keys.map(k=>k.publicKey),dexFactory:false,validatorPolicy:{minimumStake:'10',epochBlocks:2,unbondingEpochs:2,maxCandidates:8},paymentPolicy:H3_PAYMENT_POLICY})
 const bytes=encodePqH3Genesis(definition),g=validatePqH3Genesis(bytes,definition.chainId)
 const signer=k=>({network:PQ_H3_NETWORK,scheme:PQ_H3_SCHEME,chainId:g.chainId,selectedAccount:k.account,locked:false,publicKey:k.publicKey,signPreimage:(_purpose,preimage)=>ml_dsa87.sign(preimage,k.secretKey,{context:pqH3SignatureContext(g.chainId)})})
 const temp=await realpath(await mkdtemp(join(tmpdir(),'h3-payments-ledger-'))),roots=[join(temp,'first'),join(temp,'second')],ledgers=[],journals=[]
 const oldPin=process.env.LEOFCOIN_H3_SYNTHETIC_CHECKPOINT_ROOT
 t.after(async()=>{for(const j of journals)await j.close().catch(()=>{});for(const l of ledgers)await l.close().catch(()=>{});keys.forEach(k=>k.secretKey.fill(0));if(oldPin===undefined)delete process.env.LEOFCOIN_H3_SYNTHETIC_CHECKPOINT_ROOT;else process.env.LEOFCOIN_H3_SYNTHETIC_CHECKPOINT_ROOT=oldPin;await rm(temp,{recursive:true,force:true})})
 const first=await PqH3Ledger.create(roots[0],bytes,g.chainId),second=await PqH3Ledger.create(roots[1],bytes,g.chainId);ledgers.push(first,second)
 const payer=keys[0],merchant=keys[1],escrow=h3PaymentEscrow(g),at=Date.UTC(2026,0,1),same=(a,b)=>assert.deepEqual(encodeValue(a,{maxBytes:64*1024*1024}),encodeValue(b,{maxBytes:64*1024*1024}))
 const balance=(s,account)=>s.snapshot.states[g.addresses.nativeToken].balances[account]??0n
 let membership=initializeH3Membership(g),parent=null
 const transfer=(author,recipient,amount,nonce,time)=>signH3Transfer(g,encodeH3UnsignedTransfer({from:author.account,recipient,amount,nonce,timestamp:time}),signer(author))
 const channel=(author,kind,nonce,time,terms={})=>signH3PaymentChannel(g,encodeH3UnsignedPaymentChannel({from:author.account,kind,channelId:null,payee:null,deposit:null,expiresAt:null,proof:null,nonce,timestamp:time,...terms}),signer(author))
 const mandate=(author,kind,nonce,time,terms)=>signH3PaymentMandate(g,encodeH3UnsignedPaymentMandate({from:author.account,kind,nonce,timestamp:time,...terms}),signer(author))
 async function propose(transactions,time){
  const index=parent?parent.block.index+1n:0n,round=0n,context=h3MembershipRoster(g,membership,index),producer=keys.find(k=>k.account===C.h3DesignatedProposer(context,index,round))
  const block=await C.signH3Block(context,C.encodeH3UnsignedBlock(context,{index,previousHash:parent?.block.id??'0x0',timestamp:time,producer:producer.account,transactionIds:transactions.map(x=>x.id)}),parent,transactions,signer(producer))
  const scope={index,round,blockId:block.id},body={block:C.h3BlockBytes(block),round,transactions:transactions.map(verifiedH3TransactionBytes)}
  const proposal=await C.signH3RoundProposal(context,scope,C.encodeH3UnsignedRoundProposal(context,scope,producer.account),signer(producer))
  const votes=await Promise.all(context.committee.slice(0,3).map(async account=>C.h3VoteBytes(await C.signH3Vote(context,'precommit',C.encodeH3UnsignedVote(context,'precommit',scope,account),scope,signer(keys.find(k=>k.account===account))))))
  const cert=C.createH3Certificate(context,block,round,votes)
  return {cert,preview:{...body,proposal:C.h3RoundProposalBytes(proposal)},apply:{...body,certificate:C.h3CertificateBytes(cert)}}
 }
 async function commit(transactions,time){
  const next=await propose(transactions,time),before=await first.snapshot()
  await first.preview(next.preview);same(await first.snapshot(),before)
  await Promise.all([first.commit(next.apply),second.commit(next.apply)])
  parent=next.cert;membership=advanceH3Membership(g,membership,parent.block.index)
  const snapshot=await first.snapshot();same(snapshot,await second.snapshot());return snapshot
 }
 assert.equal(Object.hasOwn(await first.snapshot(),'payments'),false)
 const zero=await commit([],1);assert.equal(Object.hasOwn(zero,'payments'),false)
 const one=await commit([await transfer(payer,escrow,7n,1,at)],at);assert.equal(Object.hasOwn(one,'payments'),false);assert.equal(balance(one,escrow),7n)
 const anchor=await first.checkpointReplayAnchor();process.env.LEOFCOIN_H3_SYNTHETIC_CHECKPOINT_ROOT=anchor.id
 const invalid=await propose([await transfer(merchant,escrow,1n,1,at+1)],at+1)
 await assert.rejects(first.preview(invalid.preview),/escrow/i);await assert.rejects(first.commit(invalid.apply),/escrow/i);same(await first.snapshot(),one)
 const opened=await channel(payer,'open',2,at+2,{payee:merchant.account,deposit:40n,expiresAt:at+10*86400000})
 const two=await commit([opened],at+2);assert.equal(two.payments.escrowBaseline,7n);assert.equal(balance(two,escrow),47n);assert.equal(two.payments.channels.channels[0].deposit,40n)
 const closed=await channel(payer,'close',3,at+3,{channelId:opened.id})
 const created=await mandate(payer,'create',4,at+3,{merchant:merchant.account,perPeriodLimit:10n,totalLimit:100n,startsAt:at+3,expiresAt:at+90*86400000})
 const three=await commit([closed,created],at+3);assert.equal(three.payments.channels.channels[0].closeAt,at+3+H3_PAYMENT_CHALLENGE_MS);assert.equal(three.payments.mandates.mandates.length,1)
 const gap=2*60*60*1000,four=await commit([],at+3+gap);assert.equal(four.payments.channels.channels[0].closeAt,three.payments.channels.channels[0].closeAt+gap)
 const charge=await mandate(merchant,'charge',1,at+gap+4,{mandateId:created.id,period:0,amount:6n})
 const five=await commit([charge],at+gap+4);assert.equal(five.payments.mandates.mandates[0].totalSpent,6n);assert.equal(balance(five,merchant.account),balance(four,merchant.account)+6n);assert.equal(balance(five,payer.account),balance(four,payer.account)-6n);assert.equal(balance(five,escrow),47n)
 // Historical sidecar preparation independently executes all prefix records,
 // including baseline capture at activation and complete active checkpoint state.
 const prepared=await first.prepareHistoricalCheckpoint(anchor,3n)
 for(let i=0;i<3;i++)journals.push(await PqH3ValidatorJournal.create(join(temp,'journal-'+i),bytes,g.chainId,keys[i].account,signer(keys[i]),first))
 const votes=await Promise.all(journals.map(j=>j.signCheckpoint(anchor,prepared)))
 assert(votes.every(v=>v.descriptor.state.root===votes[0].descriptor.state.root))
 const cert=P.encodeH3CheckpointCertificate(anchor,votes[0].descriptor,votes.map(v=>v.signature)),verified=P.verifyH3CheckpointCertificate(anchor,cert)
 const chunks=Array.from({length:verified.state.count},(_,i)=>votes[0].chunks.chunk(i)),assembled=new Uint8Array(verified.state.byteLength)
 for(let i=0;i<chunks.length;i++)assembled.set(P.verifyH3CheckpointChunk(verified.state,chunks[i]),i*P.H3_CHECKPOINT_CHUNK_BYTES)
 assert.deepEqual(assembled,encodeValue(three,{maxBytes:64*1024*1024,maxDepth:32,maxNodes:2000000}))
 const artifact=P.encodeH3CheckpointCacheBundle({root:P.h3CheckpointRootBytes(anchor),proofs:[cert],chunks})
 assert.equal(await first.saveCheckpoint(artifact),true)
 await Promise.all(journals.map(j=>j.close()));await first.close();await second.close()
 // One actual certified checkpoint + suffix, one cold entire chain. Both must
 // re-derive the exact same payment registry, baseline, clocks and balances.
 const checkpointed=await PqH3Ledger.open(roots[0],bytes,g.chainId),cold=await PqH3Ledger.open(roots[1],bytes,g.chainId);ledgers.push(checkpointed,cold)
 assert.equal((await checkpointed.recoveryCheckpointParent())?.block.index,3n)
 same(await checkpointed.snapshot(),five);same(await cold.snapshot(),five)
 // Repeat historical preparation from an already cached older checkpoint,
 // ensuring the suffix uses that checkpoint's previous certified timestamp.
 const nextAnchor=P.advanceH3CheckpointAnchor(anchor,verified)
 const again=await checkpointed.prepareHistoricalCheckpoint(nextAnchor,5n)
 assert.equal(again.height,5n)
})
