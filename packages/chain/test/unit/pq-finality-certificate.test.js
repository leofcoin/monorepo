import assert from 'node:assert/strict'
import test from 'node:test'
import { PqIdentity, PQ_NETWORK } from '@leofcoin/lib/pq'
import { signConsensusMessage } from '../../src/consensus/signature.ts'
import { PQ_FINALITY_SCHEMA, verifyPqFinalityCertificate } from '../../src/consensus/pq-finality-certificate.ts'
import { decodeVerifiedPqFinality, encodePqFinalityCertificate, finalityKey, requirePqFinalityProof, MAX_PQ_FINALITY_BYTES } from '../../src/consensus/pq-finality-certificate.ts'
const fixedChain='lfc:'+'2c'.repeat(32)
function setup(t,n=4){
  const identities=Array.from({length:n+1},()=>{const seed=crypto.getRandomValues(new Uint8Array(64));try{const id=new PqIdentity(seed);id.bindChainId(fixedChain);return id}finally{seed.fill(0)}}).toSorted((a,b)=>a.selectedAccount<b.selectedAccount?-1:1)
  t.after(()=>identities.forEach(id=>id.destroy()))
  const members=identities.slice(0,n), outsider=identities[n]
  const context={chainId:fixedChain,validatorsAddress:'synthetic-validators-contract',index:'9',blockHash:'synthetic-canonical-block-hash',committee:members.map(id=>id.selectedAccount)}
  const sign=async(type='precommit',round='2',participants=members.slice(0,Math.floor(2*n/3)+1))=>({schema:PQ_FINALITY_SCHEMA,network:PQ_NETWORK,chainId:context.chainId,index:context.index,blockHash:context.blockHash,round,precommits:await Promise.all(participants.map(async id=>({validator:id.selectedAccount,signature:await signConsensusMessage(context.validatorsAddress,type,{from:id.selectedAccount,blockHash:context.blockHash,index:BigInt(context.index),round:BigInt(round)},id)})))})
  return {context,members,outsider,sign}
}
test('portable research finality evidence: actual valid ML-DSA precommits from any exact canonical quorum',async t=>{
  const {context,members,sign}=setup(t);const cert=await sign()
  assert.equal(await verifyPqFinalityCertificate(context,cert),true)
  assert.equal(await verifyPqFinalityCertificate(context,await sign('precommit','2',members.slice(1))),true)
  assert.equal(await verifyPqFinalityCertificate(context,{...cert,precommits:cert.precommits.slice(0,2)}),false)
  assert.equal(await verifyPqFinalityCertificate(context,{...cert,precommits:[cert.precommits[0],cert.precommits[0],cert.precommits[1]]}),false)
})
test('research finality evidence is bound to independently derived block, height, chain, contract, round and vote type',async t=>{
 const {context,sign}=setup(t);const cert=await sign()
 for(const c of [{...context,blockHash:'other-block'},{...context,index:'10'},{...context,chainId:'lfc:'+'0d'.repeat(32)},{...context,validatorsAddress:'other-contract'},{...context,committee:context.committee.toReversed()}])assert.equal(await verifyPqFinalityCertificate(c,cert),false)
 for(const c of [{...cert,round:'3'},{...cert,round:'02'},{...cert,round:'18446744073709551616'},{...cert,network:'leofcoin:peach'},await sign('prevote')])assert.equal(await verifyPqFinalityCertificate(context,c),false)
})
test('larger canonical quorum excludes foreign validators and rejects malformed signatures without fallback',async t=>{
 const {context,members,outsider,sign}=setup(t,7);const cert=await sign();assert.equal(cert.precommits.length,5)
 assert.equal(await verifyPqFinalityCertificate(context,cert),true)
 assert.equal(await verifyPqFinalityCertificate(context,await sign('precommit','2',[...members.slice(0,4),outsider])),false)
 const malformed=structuredClone(cert);malformed.precommits[0].signature='1'.repeat(6321);assert.equal(await verifyPqFinalityCertificate(context,malformed),false)
})


test('canonical detached proof rejects malformed bytes and never accepts an absent quorum',async t=>{
  const {context,sign}=setup(t);const cert=await sign(), bytes=encodePqFinalityCertificate(cert)
  assert.deepEqual(await decodeVerifiedPqFinality(context,bytes),cert)
  await assert.rejects(decodeVerifiedPqFinality(context,new Uint8Array()), /Missing/)
  await assert.rejects(decodeVerifiedPqFinality(context,new Uint8Array(MAX_PQ_FINALITY_BYTES+1)), /oversized/)
  await assert.rejects(decodeVerifiedPqFinality(context,new TextEncoder().encode(JSON.stringify(cert,null,2))), /noncanonical/)
  await assert.rejects(decodeVerifiedPqFinality(context,encodePqFinalityCertificate({...cert,precommits:cert.precommits.slice(0,2)})), /Invalid/)
  assert.equal(await verifyPqFinalityCertificate(context,{...cert,round:'2\n'}),false)
  assert.throws(()=>finalityKey(context.blockHash+'\n'),/Invalid/)
})

test('verified detached proof survives store reopen and refuses corrupt or missing durable records',async t=>{
  const {context,sign}=setup(t);const cert=await sign(), bytes=encodePqFinalityCertificate(cert), map=new Map(), key=finalityKey(context.blockHash)
  const store=()=>({has:async key=>map.has(key),get:async key=>map.get(key),put:async(key,value)=>map.set(key,new Uint8Array(value))})
  await assert.rejects(requirePqFinalityProof(store(),context,async()=>new Uint8Array()),/Missing/)
  assert.equal(map.size,0)
  assert.deepEqual(await requirePqFinalityProof(store(),context,async()=>bytes),cert)
  assert.deepEqual(await requirePqFinalityProof(store(),context,async()=>{throw Error('offline')}),cert)
  map.set(key,new Uint8Array([0]));await assert.rejects(requirePqFinalityProof(store(),context,async()=>bytes))
  assert.deepEqual(map.get(key),new Uint8Array([0]))
  await assert.rejects(requirePqFinalityProof({...store(),has:async()=>false,put:async()=>{},get:async()=>new Uint8Array()},context,async()=>bytes),/persistence failed/)
})


test('nil quorum is never a finality certificate',async t=>{
  const {context,members}=setup(t);const nil={...context,blockHash:'nil'}
  const votes=await Promise.all(members.slice(0,3).map(async id=>({validator:id.selectedAccount,signature:await signConsensusMessage(nil.validatorsAddress,'precommit',{from:id.selectedAccount,index:BigInt(nil.index),round:0n,blockHash:'nil'},id)})))
  const proof={schema:PQ_FINALITY_SCHEMA,network:PQ_NETWORK,chainId:nil.chainId,index:nil.index,blockHash:'nil',round:'0',precommits:votes}
  assert.equal(await verifyPqFinalityCertificate(nil,proof),false)
})
