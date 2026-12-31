import test from 'node:test'
import assert from 'node:assert/strict'
import {createHash} from 'node:crypto'
import {ml_dsa87} from '@noble/post-quantum/ml-dsa.js'
import {encodeValue} from '@leofcoin/binary'
import {pqH3Address} from '@leofcoin/lib/pq-h3-address'
import {PQ_H3_NETWORK,PQ_H3_SCHEME,pqH3SignatureContext,createPqH3SignaturePreimage} from '@leofcoin/lib/pq-h3-profile'
import {createPqH3Genesis,encodePqH3Genesis,validatePqH3Genesis} from '@leofcoin/lib/pq-h3-genesis'
import {initializeH3Membership,h3MembershipRoster,advanceH3Membership,encodeH3Admission,signH3Admission,applyH3Admission} from '@leofcoin/lib/pq-h3-validator-admission'
import * as C from '@leofcoin/lib/pq-h3-consensus'
import * as P from '@leofcoin/lib/pq-h3-checkpoint'
test('canonical state chunks authenticate exact lengths, index, proof and non-power-of-two tree',()=>{
 const bytes=new Uint8Array(P.H3_CHECKPOINT_CHUNK_BYTES*2+37);for(let i=0;i<bytes.length;i++)bytes[i]=i%251
 const chunks=P.h3CheckpointChunks(bytes);assert.equal(chunks.manifest.count,3)
 for(let i=0;i<3;i++){const chunk=chunks.chunk(i);assert.deepEqual(P.verifyH3CheckpointChunk(chunks.manifest,chunk),bytes.slice(i*P.H3_CHECKPOINT_CHUNK_BYTES,(i+1)*P.H3_CHECKPOINT_CHUNK_BYTES))}
 const last=chunks.chunk(2);assert.throws(()=>P.verifyH3CheckpointChunk(chunks.manifest,{...last,proof:last.proof.slice(1)}));assert.throws(()=>P.verifyH3CheckpointChunk(chunks.manifest,{...last,proof:[...last.proof,'0'.repeat(128)]}));assert.throws(()=>P.verifyH3CheckpointChunk(chunks.manifest,{...last,index:1}));last.bytes[0]^=1;assert.throws(()=>P.verifyH3CheckpointChunk(chunks.manifest,last));assert.throws(()=>P.verifyH3CheckpointChunk({...chunks.manifest,byteLength:1},chunks.chunk(0)))
 assert.equal(P.H3_PUBLIC_CHECKPOINT_ACTIVATION_HEIGHT,undefined)
})
test('genuine PQ checkpoint proof chain rotates 4->entrant using prior authenticated quorum, not self-claimed keys',{timeout:30000},async t=>{
 const keys=Array.from({length:5},(_,i)=>{const k=ml_dsa87.keygen(createHash('sha256').update('checkpoint-production-synthetic-'+i).digest());return {...k,account:pqH3Address(k.publicKey)}}),initial=keys.slice(0,4).sort((a,b)=>a.account<b.account?-1:1),entrant=keys[4],owner=initial[0]
 t.after(()=>keys.forEach(k=>k.secretKey.fill(0)))
 const definition=createPqH3Genesis({creator:owner.account,target:'1000',initial:'1000',allocations:keys.map(k=>({address:k.account,amount:'200'})),committee:initial.map(k=>k.publicKey),validatorPolicy:{minimumStake:'10',epochBlocks:2,unbondingEpochs:2,maxCandidates:8}}),g=validatePqH3Genesis(encodePqH3Genesis(definition),definition.chainId)
 const signer=k=>({network:PQ_H3_NETWORK,scheme:PQ_H3_SCHEME,chainId:g.chainId,selectedAccount:k.account,locked:false,publicKey:k.publicKey,signPreimage:(_purpose,preimage)=>ml_dsa87.sign(preimage,k.secretKey,{context:pqH3SignatureContext(g.chainId)})})
 let membership=initializeH3Membership(g),parent=null
 async function record(txs=[]){const index=parent?parent.block.index+1n:0n,round=0n,context=h3MembershipRoster(g,membership,index),producer=keys.find(k=>k.account===C.h3DesignatedProposer(context,index,round)),header={index,previousHash:parent?.block.id??'0x0',timestamp:Number(index)+1,producer:producer.account,transactionIds:txs.map(x=>x.id)},block=await C.signH3Block(context,C.encodeH3UnsignedBlock(context,header),parent,txs,signer(producer)),scope={index,round,blockId:block.id}
  const votes=await Promise.all(context.committee.slice(0,3).map(async account=>C.h3VoteBytes(await C.signH3Vote(context,'precommit',C.encodeH3UnsignedVote(context,'precommit',scope,account),scope,signer(keys.find(k=>k.account===account))))))
  parent=C.createH3Certificate(context,block,round,votes);for(const tx of txs)membership=applyH3Admission(g,membership,tx,200n).membership;membership=advanceH3Membership(g,membership,index);return {block,context,next:h3MembershipRoster(g,membership,index+1n),certificate:parent}
 }
 await record();const one=await record(),anchor=P.createH3CheckpointReplayAnchor(g,one.certificate,one.next)
 assert.throws(()=>P.createH3CheckpointReplayAnchor(g,one.certificate,{...one.next}));assert.throws(()=>P.h3CheckpointSigningBytes({...anchor},{}),/authenticated/)
 const bond=await signH3Admission(g,encodeH3Admission({kind:'bond',account:entrant.account,amount:100n,nonce:1,timestamp:3}),signer(entrant));const two=await record([bond]),three=await record()
 assert(three.next.committee.includes(entrant.account));assert(!three.context.committee.includes(entrant.account))
 function descriptor(row){return {height:row.block.index,blockId:row.block.id,nextKeys:row.next.committee.map(a=>row.next.committeeKeys[a]),state:P.h3CheckpointChunks(encodeValue({tip:row.block.id,membership})).manifest}}
 function proof(a,row,d=descriptor(row),members=row.context.committee){const bytes=P.h3CheckpointSigningBytes(a,d),msg=createPqH3SignaturePreimage('checkpoint',g.chainId,bytes,g.addresses.validators),slots=[0,1,2],entrantSlot=row.context.committee.indexOf(entrant.account);if(entrantSlot===3)slots[2]=3;return P.encodeH3CheckpointCertificate(a,d,slots.map(slot=>[slot,ml_dsa87.sign(msg,keys.find(k=>k.account===members[slot]).secretKey,{context:pqH3SignatureContext(g.chainId)})]))}
 const interim=P.verifyH3CheckpointCertificate(anchor,proof(anchor,two));assert.equal(interim.boundary,false);assert.throws(()=>P.advanceH3CheckpointAnchor(anchor,interim));assert.throws(()=>P.h3CheckpointSigningBytes(anchor,{...descriptor(two),nextKeys:descriptor(three).nextKeys}),/roster changed/)
 const raw=proof(anchor,three),cert=P.verifyH3CheckpointCertificate(anchor,raw),next=P.advanceH3CheckpointAnchor(anchor,cert);assert.equal(cert.boundary,true);assert.equal(next.rosterDigest,three.next.rosterDigest)
 assert.throws(()=>P.verifyH3CheckpointCertificate(anchor,raw,{height:4n,blockId:three.block.id}),/rollback/);assert.throws(()=>P.verifyH3CheckpointCertificate(anchor,raw,{height:3n,blockId:three.block.id,checkpointId:'0'.repeat(128)}),/conflicting/)
 const altered=Uint8Array.from(raw);altered[altered.length-1]^=1;assert.throws(()=>P.verifyH3CheckpointCertificate(anchor,altered));assert.throws(()=>P.advanceH3CheckpointAnchor(anchor,{...cert}));assert.throws(()=>P.verifyH3CheckpointCertificate(next,raw))
 await record();const five=await record(),later=P.verifyH3CheckpointCertificate(next,proof(next,five));assert.equal(later.height,5n);assert.throws(()=>P.verifyH3CheckpointCertificate(next,proof(next,five,descriptor(five),initial.map(k=>k.account))),/signature/);assert.throws(()=>P.h3CheckpointSigningBytes(anchor,descriptor(five)),/skips/)
})
