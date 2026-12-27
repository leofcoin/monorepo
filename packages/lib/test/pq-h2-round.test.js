import test from 'node:test'
import assert from 'node:assert/strict'
import {createPrivateKey,createPublicKey,sign,verify,createHash} from 'node:crypto'
import {encodeValue,decodeValue} from '@leofcoin/binary'
import {PrevoteMessage,PrecommitMessage} from '@leofcoin/messages'
import {ml_dsa87} from '@noble/post-quantum/ml-dsa.js'
import {pqAddress} from '@leofcoin/lib/pq'
import {toBase58,fromBase58} from '@vandeurenglenn/typed-array-utils'
import {createPqH2Genesis,encodePqH2Genesis,validatePqH2Genesis} from '@leofcoin/lib/pq-h2-genesis'
import {PQ_H2_PROFILE,PQ_H2_NETWORK,PQ_H2_SCHEME,pqH2SignatureContext,createPqH2SignaturePreimage} from '@leofcoin/lib/pq-h2-profile'
import {signPqH2Vote,pqH2VoteBytes,pqH2DesignatedProposer} from '@leofcoin/lib/pq-h2-consensus'
import {createPqH2PrevoteProof,verifyPqH2PrevoteProof,pqH2PrevoteProofBytes,createUnsignedPqH2RoundProposal,
 signPqH2RoundProposal,verifyPqH2RoundProposal,pqH2RoundProposalBytes,pqH2RoundProposalSigningInput,permitsPqH2Prevote,
 PQ_H2_MAX_ROUND_PROPOSAL_BYTES,PQ_H2_MAX_PREVOTE_PROOF_BYTES} from '@leofcoin/lib/pq-h2-round'

const keys=Array.from({length:4},(_,i)=>{const seed=new Uint8Array(32).fill(125+i),pair=ml_dsa87.keygen(seed);return {seed,pair,address:pqAddress(pair.publicKey)}})
 .sort((a,b)=>a.address<b.address?-1:a.address>b.address?1:0)
const committee=keys.map(k=>k.address),creator=committee[0]
const plan={creator,target:'1000',initial:'1000',committee,allocations:committee.map(address=>({address,amount:'250'}))}
const built=createPqH2Genesis(plan),genesis=validatePqH2Genesis(encodePqH2Genesis(built),built.chainId)
const otherBuilt=createPqH2Genesis({...plan,target:'1001'}),other=validatePqH2Genesis(encodePqH2Genesis(otherBuilt),otherBuilt.chainId)
const A='lfc-pq-research-h2:block:'+'aa'.repeat(64),B='lfc-pq-research-h2:block:'+'bb'.repeat(64)
const scope=(blockId,round,index=1n)=>({blockId,round,index})
const provider=(key,g=genesis)=>({network:PQ_H2_NETWORK,scheme:PQ_H2_SCHEME,selectedAccount:key.address,chainId:g.chainId,
 signPreimage(purpose,input,validator){
  assert.equal(validator,g.addresses.validators)
  return ml_dsa87.sign(input,key.pair.secretKey,{context:pqH2SignatureContext(g.chainId)})
 }})
const nativeKey=k=>createPrivateKey({key:{kty:'AKP',alg:'ML-DSA-87',pub:Buffer.from(k.pair.publicKey).toString('base64url'),priv:Buffer.from(k.seed).toString('base64url')},format:'jwk'})
const vote=async(s,k,kind='prevote')=>pqH2VoteBytes(await signPqH2Vote(genesis,kind,new (kind==='prevote'?PrevoteMessage:PrecommitMessage)({
 blockHash:s.blockId,index:s.index,round:s.round,from:k.address,signature:''}).encode(),s,provider(k)))
const proof=async(s,members=keys.slice(0,3))=>{
 const votes=await Promise.all(members.map(k=>vote(s,k)))
 return {votes,verified:createPqH2PrevoteProof(genesis,s,votes)}
}
const makeProposal=async(s,validRound=null,p=null)=>{
 const k=keys.find(k=>k.address===pqH2DesignatedProposer(genesis,s.index,s.round))
 const unsigned=createUnsignedPqH2RoundProposal(genesis,s,k.address,validRound,p?pqH2PrevoteProofBytes(p):null)
 const value=await signPqH2RoundProposal(genesis,s,unsigned,provider(k))
 return {k,unsigned,value,bytes:pqH2RoundProposalBytes(value)}
}
test.after(()=>{for(const k of keys){k.seed.fill(0);k.pair.secretKey.fill(0)}})

test('H2 prevote proof requires exact distinct canonical quorum for independent scope and phase',async()=>{
 const s=scope(A,1n),p=await proof(s),b=pqH2PrevoteProofBytes(p.verified)
 assert.deepEqual(verifyPqH2PrevoteProof(genesis,s,b),p.verified)
 assert.deepEqual(b,encodeValue([PQ_H2_PROFILE,'prevote-certificate:v1',genesis.chainId,genesis.addresses.validators,s.index,s.round,s.blockId,p.votes]))
 assert.equal((await proof(s,keys.slice(1))).verified.blockId,A)
 const nil=await vote(scope('nil',1n),keys[0]),wrong=await vote(scope(A,2n),keys[0]),precommit=await vote(s,keys[0],'precommit')
 const frame=votes=>encodeValue([PQ_H2_PROFILE,'prevote-certificate:v1',genesis.chainId,genesis.addresses.validators,s.index,s.round,s.blockId,votes])
 for(const votes of [p.votes.slice(0,2),[...p.votes,p.votes[0]],[p.votes[0],p.votes[0],p.votes[2]],[p.votes[1],p.votes[0],p.votes[2]],
  [nil,...p.votes.slice(1)],[wrong,...p.votes.slice(1)],[precommit,...p.votes.slice(1)]])
  assert.throws(()=>verifyPqH2PrevoteProof(genesis,s,frame(votes)))
 assert.throws(()=>verifyPqH2PrevoteProof(other,s,b),/scope/)
 assert.throws(()=>verifyPqH2PrevoteProof(genesis,scope(B,1n),b),/scope/)
 assert.throws(()=>verifyPqH2PrevoteProof(genesis,scope('nil',1n),b))
 assert.throws(()=>verifyPqH2PrevoteProof(genesis,s,new Uint8Array(PQ_H2_MAX_PREVOTE_PROOF_BYTES+1)))
 assert.throws(()=>pqH2PrevoteProofBytes({...p.verified}),/verified/)
})
test('new distinct canonical round proposal signs the entire valid-round proof and interoperates with independent native',async()=>{
 const prior=await proof(scope(A,1n)),s=scope(A,3n),p=await makeProposal(s,1n,prior.verified)
 const input=pqH2RoundProposalSigningInput(genesis,s,p.unsigned),d=decodeValue(p.bytes)
 assert.deepEqual(input,encodeValue([PQ_H2_PROFILE,'signature:round-proposal',genesis.chainId,genesis.addresses.validators,p.unsigned]))
 const native=nativeKey(p.k),pub=createPublicKey(native),context=pqH2SignatureContext(genesis.chainId)
 assert.equal(verify(null,input,{key:pub,context},fromBase58(d[10])),true)
 assert.equal(verify(null,createHash('sha3-512').update(input).digest(),{key:pub,context},fromBase58(d[10])),false)
 const wrongPurpose=createPqH2SignaturePreimage('proposal',genesis.chainId,p.unsigned,genesis.addresses.validators)
 assert.equal(verify(null,wrongPurpose,{key:pub,context},fromBase58(d[10])),false)
 d[10]=toBase58(sign(null,input,{key:native,context}))
 assert.equal(verifyPqH2RoundProposal(genesis,s,encodeValue(d)).blockId,A)
 assert.deepEqual(verifyPqH2RoundProposal(genesis,s,p.bytes),p.value)
 assert.throws(()=>pqH2RoundProposalBytes({...p.value}),/verified/)
 const alternate=await proof(scope(A,1n),keys.slice(1))
 const changed=decodeValue(p.bytes);changed[9]=pqH2PrevoteProofBytes(alternate.verified)
 assert.throws(()=>verifyPqH2RoundProposal(genesis,s,encodeValue(changed)),/signature/)
})
test('round proof rejects missing, future, foreign or mismatched justified value and forged proposal scope',async()=>{
 const prior=await proof(scope(A,1n)),s=scope(A,3n),p=await makeProposal(s,1n,prior.verified),from=p.k.address
 const proofBytes=pqH2PrevoteProofBytes(prior.verified)
 for(const [round,bytes] of [[null,proofBytes],[1n,null],[3n,proofBytes],[2n,proofBytes]])
  assert.throws(()=>createUnsignedPqH2RoundProposal(genesis,s,from,round,bytes))
 const wrong=keys.find(k=>k.address!==from)
 assert.throws(()=>createUnsignedPqH2RoundProposal(genesis,s,wrong.address),/designated/)
 assert.throws(()=>createUnsignedPqH2RoundProposal(genesis,scope(B,3n),from,1n,proofBytes),/scope/)
 assert.throws(()=>verifyPqH2RoundProposal(other,s,p.bytes),/scope/)
 assert.throws(()=>verifyPqH2RoundProposal(genesis,{...s,round:4n},p.bytes),/scope/)
 for(const bytes of [p.bytes.subarray(0,-1),Buffer.concat([p.bytes,Buffer.of(0)]),new Uint8Array(PQ_H2_MAX_ROUND_PROPOSAL_BYTES+1)])
  assert.throws(()=>verifyPqH2RoundProposal(genesis,s,bytes))
 await assert.rejects(signPqH2RoundProposal(genesis,s,p.unsigned,provider(wrong)),/matching/)
})
test('local lock rule permits same value or strictly higher valid round only',async()=>{
 const lock=(await proof(scope(A,1n))).verified
 const same=await makeProposal(scope(A,3n)),otherNoProof=await makeProposal(scope(B,3n))
 const equal=await makeProposal(scope(B,3n),1n,(await proof(scope(B,1n))).verified)
 const higher=await makeProposal(scope(B,3n),2n,(await proof(scope(B,2n))).verified)
 assert.equal(permitsPqH2Prevote(genesis,same.value,lock,3n),true)
 assert.equal(permitsPqH2Prevote(genesis,otherNoProof.value,lock,3n),false)
 assert.equal(permitsPqH2Prevote(genesis,equal.value,lock,3n),false)
 assert.equal(permitsPqH2Prevote(genesis,higher.value,lock,3n),true)
 assert.equal(permitsPqH2Prevote(genesis,higher.value,lock,2n),false)
 assert.equal(permitsPqH2Prevote(genesis,otherNoProof.value,null,3n),true)
 assert.throws(()=>permitsPqH2Prevote(genesis,higher.value,{...lock},3n),/verified/)
})
