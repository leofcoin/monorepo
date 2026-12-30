import test from 'node:test'
import assert from 'node:assert/strict'
import { ml_dsa87 } from '@noble/post-quantum/ml-dsa.js'
import { decodeValue, encodeValue } from '@leofcoin/binary'
import { pqH3Address } from '../exports/pq-h3-address.js'
import { createPqH3Genesis, encodePqH3Genesis, validatePqH3Genesis } from '../exports/pq-h3-genesis.js'
import { PQ_H3_NETWORK, PQ_H3_SCHEME, pqH3SignatureContext } from '../exports/pq-h3-profile.js'
import { h3DesignatedProposer } from '../exports/pq-h3-consensus.js'
import * as A from '../exports/pq-h3-validator-admission.js'

const policy={minimumStake:'100',epochBlocks:4,unbondingEpochs:2,maxCandidates:8}
function fixture(t) {
 const keys=Array.from({length:6},(_,i)=>ml_dsa87.keygen(new Uint8Array(32).fill(210+i)))
 t.after(()=>keys.forEach(k=>k.secretKey.fill(0)))
 const accounts=keys.map(k=>pqH3Address(k.publicKey)),committee=keys.slice(0,4).sort((a,b)=>pqH3Address(a.publicKey)<pqH3Address(b.publicKey)?-1:1)
 const input={creator:accounts[0],target:'6000',initial:'6000',allocations:accounts.map(address=>({address,amount:'1000'})),committee:committee.map(k=>k.publicKey),dexFactory:false}
 const make=validatorPolicy=>{const built=createPqH3Genesis({...input,...(validatorPolicy?{validatorPolicy}:{})});return validatePqH3Genesis(encodePqH3Genesis(built),built.chainId)}
 const legacy=make(),genesis=make(policy)
 const sign=async(i,kind,amount,nonce=1,g=genesis)=>{
  const account=accounts[i],key=keys[i],signer={network:PQ_H3_NETWORK,scheme:PQ_H3_SCHEME,chainId:g.chainId,selectedAccount:account,publicKey:key.publicKey,locked:false,signPreimage:(_purpose,preimage)=>ml_dsa87.sign(preimage,key.secretKey,{context:pqH3SignatureContext(g.chainId)})}
  return A.signH3Admission(g,A.encodeH3Admission({kind,account,amount,nonce,timestamp:2}),signer)
 }
 return { keys,accounts,input,make,legacy,genesis,sign }
}

test('admission policy changes the pinned genesis, legacy static proof remains isolated',t=>{
 const {genesis,legacy,input,make}=fixture(t)
 assert.notEqual(genesis.chainId,legacy.chainId)
 assert.deepEqual(genesis.validatorPolicy,policy)
 assert.equal(legacy.validatorPolicy,undefined)
 assert.notEqual(make({...policy,minimumStake:'101'}).chainId,genesis.chainId)
 assert.throws(()=>validatePqH3Genesis(encodePqH3Genesis(genesis),legacy.chainId))
 assert.throws(()=>createPqH3Genesis({...input,validatorPolicy:{...policy,minimumStake:'1001'}}))
 assert.throws(()=>createPqH3Genesis({...input,validatorPolicy:{...policy,epochBlocks:1}}))
 assert.throws(()=>A.initializeH3Membership(legacy))
 assert.throws(()=>h3DesignatedProposer(genesis,0n,0n),/dynamic consensus/)
 assert.equal(h3DesignatedProposer(legacy,0n,0n),legacy.committee[0])
})

test('real ML-DSA-87 admission proof rejects foreign chain, tampering, fake branded objects and insufficient stake',async t=>{
 const {genesis,legacy,make,sign,accounts}=fixture(t),bond=await sign(4,'bond',250n)
 assert.equal(bond.account,accounts[4]);assert.equal(bond.size<8192,true)
 const raw=A.verifiedH3AdmissionBytes(bond)
 assert.equal(A.verifyH3Admission(genesis,raw).id,bond.id)
 assert.throws(()=>A.verifyH3Admission(legacy,raw))
 assert.throws(()=>A.verifyH3Admission(make({...policy,epochBlocks:5}),raw))
 const d=decodeValue(raw);d[3][0]^=1;assert.throws(()=>A.verifyH3Admission(genesis,encodeValue(d)))
 const state=A.initializeH3Membership(genesis)
 assert.throws(()=>A.applyH3Admission(genesis,state,{...bond},1000n))
 assert.throws(()=>A.applyH3Admission(genesis,{...state},bond,1000n))
 assert.throws(()=>A.applyH3Admission(genesis,state,bond,249n))
 const accepted=A.applyH3Admission(genesis,state,bond,1000n)
 assert.deepEqual(accepted.movement,{from:accounts[4],recipient:A.h3StakeEscrow(genesis),amount:250n})
 assert.equal(A.h3MembershipStake(genesis,accepted.membership),650n)
 assert.deepEqual(accepted.membership.committee,state.committee)
 assert.throws(()=>A.applyH3Admission(genesis,accepted.membership,bond,1000n))
})

test('two independently replayed validator sets make one replacement per epoch, never unlock an active seat',async t=>{
 const {genesis,sign,accounts,keys}=fixture(t)
 const first=await sign(4,'bond',300n),second=await sign(5,'bond',200n)
 let a=A.initializeH3Membership(genesis),b=A.initializeH3Membership(genesis)
 // Independent processing order; ranking ties and final active order are canonical.
 for(const tx of [first,second])a=A.applyH3Admission(genesis,a,tx,1000n).membership
 for(const tx of [second,first])b=A.applyH3Admission(genesis,b,tx,1000n).membership
 assert.deepEqual(a,b);assert.equal(a.committee.length,4)
 a=A.advanceH3Membership(genesis,a,2n);assert(!a.committee.includes(accounts[4]))
 a=A.advanceH3Membership(genesis,a,3n);b=A.advanceH3Membership(genesis,b,3n)
 assert.deepEqual(a,b);assert(a.committee.includes(accounts[4]));assert(!a.committee.includes(accounts[5]))
 assert.deepEqual(A.h3MembershipKey(genesis,a,accounts[4]),keys[4].publicKey)
 const exit=await sign(4,'exit',0n,2),claim=await sign(4,'claim',0n,3)
 a=A.applyH3Admission(genesis,a,exit,0n).membership
 assert.throws(()=>A.applyH3Admission(genesis,a,claim,0n),/locked/)
 a=A.advanceH3Membership(genesis,a,7n);assert(!a.committee.includes(accounts[4]));assert(a.committee.includes(accounts[5]));assert.equal(a.committee.length,4)
 assert.throws(()=>A.h3MembershipKey(genesis,a,accounts[4]));assert.throws(()=>A.applyH3Admission(genesis,a,claim,0n),/locked/)
 a=A.advanceH3Membership(genesis,a,11n);assert.throws(()=>A.applyH3Admission(genesis,a,claim,0n),/locked/)
 a=A.advanceH3Membership(genesis,a,15n);const release=A.applyH3Admission(genesis,a,claim,0n)
 assert.deepEqual(release.movement,{from:A.h3StakeEscrow(genesis),recipient:accounts[4],amount:300n})
 assert.equal(A.h3MembershipStake(genesis,release.membership),600n)
 assert.throws(()=>A.applyH3Admission(genesis,release.membership,claim,0n))
})

test('exit without a replacement cannot reduce the four-member active set or release stake',async t=>{
 const {genesis,sign,accounts}=fixture(t)
 let state=A.initializeH3Membership(genesis)
 state=A.applyH3Admission(genesis,state,await sign(0,'exit',0n),0n).membership
 for(const h of [3n,7n,11n])state=A.advanceH3Membership(genesis,state,h)
 assert.equal(state.committee.length,4);assert(state.committee.includes(accounts[0]))
 assert.throws(()=>A.applyH3Admission(genesis,state,{kind:'claim',account:accounts[0]},0n))
 const claim=await sign(0,'claim',0n,2);assert.throws(()=>A.applyH3Admission(genesis,state,claim,0n),/locked/)
})
