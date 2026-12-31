/** Synthetic-only production-path checkpoint benchmark. No live chain/wallet.
 * Includes genuine old block/certificate verification, root proof chain and
 * archived header/body walk in measured cold restart, not just worker import. */
import assert from 'node:assert/strict'
import {createHash} from 'node:crypto'
import {fileURLToPath} from 'node:url'
import {mkdtemp,rm,realpath} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {ml_dsa87} from '@noble/post-quantum/ml-dsa.js'
import {encodeValue} from '@leofcoin/binary'
import {pqH3Address} from '@leofcoin/lib/pq-h3-address'
import {PQ_H3_NETWORK,PQ_H3_SCHEME,pqH3SignatureContext,createPqH3SignaturePreimage} from '@leofcoin/lib/pq-h3-profile'
import {createPqH3Genesis,encodePqH3Genesis,validatePqH3Genesis} from '@leofcoin/lib/pq-h3-genesis'
import {initializeH3Membership,h3MembershipRoster,advanceH3Membership} from '@leofcoin/lib/pq-h3-validator-admission'
import * as C from '@leofcoin/lib/pq-h3-consensus'
import * as P from '@leofcoin/lib/pq-h3-checkpoint'
import {encodeH3LedgerRecord} from '@leofcoin/chain/pq-h3-ledger'
import {H3PeerReplica} from '../packages/node/src/pq-h3-peer/replica.js'
import {openNativeCertifiedRecordStorage} from '../packages/launch-chain/src/h3-record-store.ts'
const n=Number(process.argv[2]??512)
if(!Number.isSafeInteger(n)||n<8||n>10000||n%4)throw Error('Synthetic record count 8..10000 divisible by four required')
const dir=await realpath(await mkdtemp(join(tmpdir(),'h3-certified-restart-'))),cache=await openNativeCertifiedRecordStorage(join(dir,'records')),priorPin=process.env.LEOFCOIN_H3_SYNTHETIC_CHECKPOINT_ROOT
const keys=Array.from({length:4},()=>{const k=ml_dsa87.keygen();return {...k,account:pqH3Address(k.publicKey)}}).sort((a,b)=>a.account<b.account?-1:1)
const definition=createPqH3Genesis({creator:keys[0].account,target:'800',initial:'800',allocations:keys.map(k=>({address:k.account,amount:'200'})),committee:keys.map(k=>k.publicKey),validatorPolicy:{minimumStake:'10',epochBlocks:4,unbondingEpochs:2,maxCandidates:8}}),genesisBytes=encodePqH3Genesis(definition),g=validatePqH3Genesis(genesisBytes,definition.chainId),workerURL=fileURLToPath(import.meta.resolve('@leofcoin/workers/machine-worker'))
const signer=k=>({network:PQ_H3_NETWORK,scheme:PQ_H3_SCHEME,chainId:g.chainId,selectedAccount:k.account,locked:false,publicKey:k.publicKey,signPreimage:(_purpose,preimage)=>ml_dsa87.sign(preimage,k.secretKey,{context:pqH3SignatureContext(g.chainId)})})
const elapsed=t=>Math.round(performance.now()-t),replicas=[],proofs=[];let membership=initializeH3Membership(g),parent=null,anchor,root,latestChunks,totalBytes=0,tail
async function open(){const r=await H3PeerReplica.open({genesisBytes,expectedChainId:g.chainId,workerURL,recordStorage:cache});replicas.push(r);return r}
try{
 delete process.env.LEOFCOIN_H3_SYNTHETIC_CHECKPOINT_ROOT
 const generated=performance.now(),producer=await open()
 for(let i=0;i<=n;i++){
  const index=BigInt(i),round=0n,context=h3MembershipRoster(g,membership,index),key=keys.find(k=>k.account===C.h3DesignatedProposer(context,index,round)),header={index,previousHash:parent?.block.id??'0x0',timestamp:i+1,producer:key.account,transactionIds:[]},block=await C.signH3Block(context,C.encodeH3UnsignedBlock(context,header),parent,[],signer(key)),scope={index,round,blockId:block.id},votes=await Promise.all(context.committee.slice(0,3).map(async account=>C.h3VoteBytes(await C.signH3Vote(context,'precommit',C.encodeH3UnsignedVote(context,'precommit',scope,account),scope,signer(keys.find(k=>k.account===account))))));parent=C.createH3Certificate(context,block,round,votes);membership=advanceH3Membership(g,membership,index)
  const raw=encodeH3LedgerRecord(g,{block:C.h3BlockBytes(block),round,certificate:C.h3CertificateBytes(parent),transactions:[]});if(i===n){tail=raw;break}await producer.append(raw);totalBytes+=raw.length
  if(i===3){anchor=P.createH3CheckpointReplayAnchor(g,parent,h3MembershipRoster(g,membership,index+1n));root=P.h3CheckpointRootBytes(anchor);process.env.LEOFCOIN_H3_SYNTHETIC_CHECKPOINT_ROOT=anchor.id}
  else if(i%4===3){const next=h3MembershipRoster(g,membership,index+1n),chunks=P.h3CheckpointChunks(encodeValue(await producer.snapshot(),{maxBytes:64*1024*1024,maxDepth:32,maxNodes:2000000})),descriptor={height:index,blockId:block.id,nextKeys:next.committee.map(a=>next.committeeKeys[a]),state:chunks.manifest},preimage=createPqH3SignaturePreimage('checkpoint',g.chainId,P.h3CheckpointSigningBytes(anchor,descriptor),g.addresses.validators),signatures=context.committee.slice(0,3).map((a,slot)=>[slot,ml_dsa87.sign(preimage,keys.find(k=>k.account===a).secretKey,{context:pqH3SignatureContext(g.chainId)})]),wire=P.encodeH3CheckpointCertificate(anchor,descriptor,signatures),proof=P.verifyH3CheckpointCertificate(anchor,wire);proofs.push(wire);anchor=P.advanceH3CheckpointAnchor(anchor,proof);latestChunks=chunks}
  if(i&&i%100===0)console.log('generated',i)
 }
 const generationMs=elapsed(generated),state=encodeValue(await producer.snapshot(),{maxBytes:64*1024*1024,maxDepth:32,maxNodes:2000000}),artifact=P.encodeH3CheckpointCacheBundle({root,proofs,chunks:Array.from({length:latestChunks.manifest.count},(_,i)=>latestChunks.chunk(i))});producer.close()
 const fullStart=performance.now(),full=await open(),fullMs=elapsed(fullStart);assert.equal(full.checkpointHeight,-1);assert.deepEqual(encodeValue(await full.snapshot(),{maxBytes:64*1024*1024,maxDepth:32,maxNodes:2000000}),state)
 await full.saveCheckpoint(artifact);full.close();const fastStart=performance.now(),fast=await open(),fastMs=elapsed(fastStart);assert.equal(fast.checkpointHeight,n-1);assert.deepEqual(encodeValue(await fast.snapshot(),{maxBytes:64*1024*1024,maxDepth:32,maxNodes:2000000}),state)
 const tailStart=performance.now();await fast.append(tail);delete process.env.LEOFCOIN_H3_SYNTHETIC_CHECKPOINT_ROOT;const independent=await open();assert.deepEqual(encodeValue(await independent.snapshot()),encodeValue(await fast.snapshot()));console.log(JSON.stringify({syntheticOnly:true,epochBlocks:4,records:n,recordBytes:totalBytes,proofCount:proofs.length,artifactBytes:artifact.length,generationMs,fullMs,fastMs,independentIdenticalTailMs:elapsed(tailStart),stateSha256:createHash('sha256').update(state).digest('hex')}))
}finally{replicas.forEach(r=>r.close());keys.forEach(k=>k.secretKey.fill(0));if(priorPin===undefined)delete process.env.LEOFCOIN_H3_SYNTHETIC_CHECKPOINT_ROOT;else process.env.LEOFCOIN_H3_SYNTHETIC_CHECKPOINT_ROOT=priorPin;await rm(dir,{recursive:true,force:true})}
