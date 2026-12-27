import test from 'node:test'
import assert from 'node:assert/strict'
import {createPrivateKey,createPublicKey,sign,verify,createHash} from 'node:crypto'
import {encodeValue,decodeValue} from '@leofcoin/binary'
import {BlockMessage,ProposalMessage,PrevoteMessage,PrecommitMessage,TransactionMessage} from '@leofcoin/messages'
import {ml_dsa87} from '@noble/post-quantum/ml-dsa.js'
import {pqAddress} from '@leofcoin/lib/pq'
import {toBase58,fromBase58} from '@vandeurenglenn/typed-array-utils'
import {createPqH2Genesis,encodePqH2Genesis,validatePqH2Genesis} from '@leofcoin/lib/pq-h2-genesis'
import {PQ_H2_PROFILE,PQ_H2_NETWORK,PQ_H2_SCHEME,PQ_H2_VERSION,pqH2SignatureContext,createPqH2SignaturePreimage} from '@leofcoin/lib/pq-h2-profile'
import {signPqH2Transaction} from '@leofcoin/lib/pq-h2-transactions'
import {signPqH2Block,verifyPqH2Block,pqH2BlockBytes,signPqH2Vote,verifyPqH2Vote,pqH2VoteBytes,pqH2DesignatedProposer,
 createPqH2Certificate,verifyPqH2Certificate,pqH2CertificateBytes,PQ_H2_MAX_BLOCK_BYTES,PQ_H2_MAX_VOTE_BYTES,PQ_H2_MAX_CERTIFICATE_BYTES} from '@leofcoin/lib/pq-h2-consensus'

const keys=Array.from({length:5},(_,i)=>{
 const seed=new Uint8Array(32).fill(70+i),pair=ml_dsa87.keygen(seed)
 return {seed,pair,address:pqAddress(pair.publicKey)}
}).sort((a,b)=>a.address.localeCompare(b.address,'en',{sensitivity:'variant'}))
// Protocol order is byte/JS string ordering, NOT locale collation.
const members=keys.slice(0,4).sort((a,b)=>a.address<b.address?-1:a.address>b.address?1:0)
const committee=members.map(k=>k.address),outsider=keys[4],creator=committee[0]
const plan={creator,target:'1000',initial:'1000',committee,allocations:committee.map(address=>({address,amount:'250'}))}
const built=createPqH2Genesis(plan),genesis=validatePqH2Genesis(encodePqH2Genesis(built),built.chainId)
const otherBuilt=createPqH2Genesis({...plan,target:'1001'}),other=validatePqH2Genesis(encodePqH2Genesis(otherBuilt),otherBuilt.chainId)
const provider=(key=members[0],g=genesis)=>({network:PQ_H2_NETWORK,scheme:PQ_H2_SCHEME,selectedAccount:key.address,chainId:g.chainId,
 signPreimage(purpose,input,validator){
  assert.equal(validator,['proposal','prevote','precommit'].includes(purpose)?g.addresses.validators:undefined)
  return ml_dsa87.sign(input,key.pair.secretKey,{context:pqH2SignatureContext(g.chainId)})
 }})
const nativeKey=k=>createPrivateKey({key:{kty:'AKP',alg:'ML-DSA-87',pub:Buffer.from(k.pair.publicKey).toString('base64url'),priv:Buffer.from(k.seed).toString('base64url')},format:'jwk'})
const nativeProof=(k,purpose,unsigned,g=genesis)=>sign(null,createPqH2SignaturePreimage(purpose,g.chainId,unsigned,purpose==='producer'?undefined:g.addresses.validators),
 {key:nativeKey(k),context:pqH2SignatureContext(g.chainId)})
const blockFields=(parent=null,txs=[],overrides={})=>({index:parent?parent.block.index+1n:0n,previousHash:parent?.block.id??'0x0',
 timestamp:parent?parent.block.timestamp+1:1,reward:0n,fees:0n,transactions:txs.map(tx=>tx.id),
 validators:committee.map(address=>({address,reward:0n})),producer:creator,producerProof:'',protocolVersion:PQ_H2_VERSION,...overrides})
const encodeBlock=(parent,txs,overrides)=>new BlockMessage(blockFields(parent,txs,overrides)).encode()
const voteClass={proposal:ProposalMessage,prevote:PrevoteMessage,precommit:PrecommitMessage}
const voteBody=(kind,scope,key,signature='')=>new voteClass[kind]({index:scope.index,round:scope.round,blockHash:scope.blockId,from:key.address,signature}).encode()
const signVote=async(kind,scope,key,g=genesis)=>pqH2VoteBytes(await signPqH2Vote(g,kind,voteBody(kind,scope,key),scope,provider(key,g)))
const frame=(block,round,votes,g=genesis)=>encodeValue([PQ_H2_PROFILE,'finality',g.chainId,g.addresses.validators,block.index,round,block.id,votes])
const makeTx=async(nonce=1,key=members[0],overrides={},g=genesis)=>signPqH2Transaction(g,new TransactionMessage({from:key.address,to:g.addresses.nativeToken,
 method:'transfer',params:[members[1].address,1n],timestamp:2,nonce,signature:'',...overrides}).encode(),provider(key,g))
let g, certified, child, tx, tx2, qcVotes
test.before(async()=>{
 g=await signPqH2Block(genesis,encodeBlock(null,[]),null,[],provider())
 qcVotes=await Promise.all(members.slice(0,3).map(k=>signVote('precommit',{index:0n,round:0n,blockId:g.id},k)))
 certified=createPqH2Certificate(genesis,g,0n,qcVotes)
 tx=await makeTx();tx2=await makeTx(1,members[1],{dependsOn:[tx.id]})
 child=await signPqH2Block(genesis,encodeBlock(certified,[tx,tx2]),certified,[tx,tx2],provider())
})
test.after(()=>{for(const k of keys){k.seed.fill(0);k.pair.secretKey.fill(0)}})

test('producer proof verifies full canonical block and independently native signature with exact typed ID and immutable bytes',()=>{
 const unsigned=encodeBlock(null,[]),bytes=pqH2BlockBytes(g),decoded=new BlockMessage(bytes).decoded
 const frame=encodeValue([PQ_H2_PROFILE,'signature:producer',genesis.chainId,'',unsigned])
 assert.equal(verify(null,frame,{key:createPublicKey(nativeKey(members[0])),context:pqH2SignatureContext(genesis.chainId)},fromBase58(decoded.producerProof)),true)
 assert.equal(verify(null,createHash('sha3-512').update(frame).digest(),{key:createPublicKey(nativeKey(members[0])),context:pqH2SignatureContext(genesis.chainId)},fromBase58(decoded.producerProof)),false)
 assert.equal(g.id,'lfc-pq-research-h2:block:'+createHash('sha3-512').update(encodeValue([PQ_H2_PROFILE,'content:block',genesis.chainId,bytes])).digest('hex'))
 const native=verifyPqH2Block(genesis,new BlockMessage({...blockFields(),producerProof:toBase58(nativeProof(members[0],'producer',unsigned))}).encode(),null,[])
 assert.notEqual(native.id,g.id)
 assert.deepEqual(verifyPqH2Block(genesis,bytes,null,[]),g)
 assert.throws(()=>pqH2BlockBytes({...g}),/verified/)
 bytes.fill(0);assert.notEqual(pqH2BlockBytes(g)[0],0)
})
test('block requires certified pinned parent, exact body order, no same logical nonce or forward dependency',async()=>{
 const bytes=pqH2BlockBytes(child)
 for(const parent of [null,g,{...certified}])assert.throws(()=>verifyPqH2Block(genesis,bytes,parent,[tx,tx2]))
 assert.throws(()=>verifyPqH2Block(other,bytes,certified,[tx,tx2]))
 assert.throws(()=>verifyPqH2Block(built,bytes,certified,[tx,tx2]),/pinned/)
 for(const bodies of [[],[tx2,tx],[tx,tx],[{...tx},tx2]])assert.throws(()=>verifyPqH2Block(genesis,bytes,certified,bodies))
 const alternate=await makeTx(); assert.notEqual(alternate.id,tx.id)
 await assert.rejects(signPqH2Block(genesis,encodeBlock(certified,[tx,alternate]),certified,[tx,alternate],provider()),/logical nonce/)
 await assert.rejects(signPqH2Block(genesis,encodeBlock(certified,[tx2,tx]),certified,[tx2,tx],provider()),/dependency order/)
 const foreign=await makeTx(1,members[0],{},other)
 await assert.rejects(signPqH2Block(genesis,encodeBlock(certified,[foreign]),certified,[foreign],provider()),/block body/)
 for(const change of [{timestamp:0},{previousHash:'0x0'},{index:2n},{producer:outsider.address},{protocolVersion:'0.12.0'},
  {validators:[...blockFields().validators].reverse()},{fees:-1n}]){
  await assert.rejects(signPqH2Block(genesis,encodeBlock(certified,[tx,tx2],change),certified,[tx,tx2],provider()))
 }
 for(const malformed of [bytes.subarray(0,-1),Buffer.concat([bytes,Buffer.of(0)]),new Uint8Array(PQ_H2_MAX_BLOCK_BYTES+1)])assert.throws(()=>verifyPqH2Block(genesis,malformed,certified,[tx,tx2]))
 const altered=new BlockMessage({...new BlockMessage(bytes).decoded,fees:1n}).encode()
 assert.throws(()=>verifyPqH2Block(genesis,altered,certified,[tx,tx2]),/signature/)
})
test('phase purpose, expected coordinates, designated proposer, nil and chain binding are checked independently',async()=>{
 const scope={index:1n,round:2n,blockId:child.id},k=members[Number((scope.index+scope.round)%4n)]
 assert.equal(pqH2DesignatedProposer(genesis,scope.index,scope.round),k.address)
 const proposal=await signVote('proposal',scope,k),prevote=await signVote('prevote',scope,k)
 const signed=new ProposalMessage(proposal).decoded
 assert.equal(verifyPqH2Vote(genesis,'proposal',proposal,scope).from,k.address)
 const nativePrecommit=voteBody('precommit',scope,k,toBase58(nativeProof(k,'precommit',voteBody('precommit',scope,k))))
 assert.equal(verifyPqH2Vote(genesis,'precommit',nativePrecommit,scope).from,k.address)
 assert.throws(()=>verifyPqH2Vote(genesis,'prevote',new PrevoteMessage(signed).encode(),scope),/signature/)
 assert.throws(()=>verifyPqH2Vote(genesis,'precommit',prevote,scope))
 assert.throws(()=>verifyPqH2Vote(genesis,'proposal',proposal,{...scope,round:3n}),/coordinates/)
 assert.throws(()=>verifyPqH2Vote(other,'proposal',proposal,scope),/signature/)
 const wrong=members.find(member=>member!==k)
 await assert.rejects(signVote('proposal',scope,wrong),/designated/)
 await assert.rejects(signVote('prevote',scope,outsider),/membership/)
 const nil={...scope,blockId:'nil'},nilVote=await signVote('prevote',nil,k)
 assert.equal(verifyPqH2Vote(genesis,'prevote',nilVote,nil).blockId,'nil')
 await assert.rejects(signVote('proposal',nil,k),/Nil/)
 assert.throws(()=>verifyPqH2Vote(genesis,'prevote',nilVote,scope),/coordinates/)
 for(const malformed of [proposal.subarray(0,-1),Buffer.concat([proposal,Buffer.of(0)]),new Uint8Array(PQ_H2_MAX_VOTE_BYTES+1)])assert.throws(()=>verifyPqH2Vote(genesis,'proposal',malformed,scope))
})
test('exact canonical portable quorum accepts independent valid subset, rejects unsigned, repeated, foreign, wrong round and nil proofs',async()=>{
 const bytes=pqH2CertificateBytes(certified),scope={index:0n,round:0n,blockId:g.id}
 assert.deepEqual(bytes,frame(g,0n,qcVotes))
 assert.deepEqual(verifyPqH2Certificate(genesis,g,0n,bytes),certified)
 const subset=[qcVotes[1],qcVotes[2],await signVote('precommit',scope,members[3])]
 assert.equal(createPqH2Certificate(genesis,g,0n,subset).block.id,g.id)
 const foreignVote=voteBody('precommit',scope,outsider,toBase58(nativeProof(outsider,'precommit',voteBody('precommit',scope,outsider))))
 const nil=await signVote('precommit',{...scope,blockId:'nil'},members[0])
 const wrongRound=await signVote('precommit',{...scope,round:1n},members[0])
 const invalid=[qcVotes.slice(0,2),[...qcVotes,qcVotes[2]],[qcVotes[0],qcVotes[0],qcVotes[2]],[qcVotes[1],qcVotes[0],qcVotes[2]],
  [nil,...qcVotes.slice(1)],[wrongRound,...qcVotes.slice(1)],[foreignVote,...qcVotes.slice(1)],
  [voteBody('precommit',scope,members[0]),...qcVotes.slice(1)]]
 for(const votes of invalid)assert.throws(()=>verifyPqH2Certificate(genesis,g,0n,frame(g,0n,votes)))
 const wrongScope=decodeValue(bytes);wrongScope[3]=genesis.addresses.nativeToken
 for(const bad of [frame(g,1n,qcVotes),frame(g,0n,qcVotes,other),encodeValue(wrongScope),bytes.subarray(0,-1),Buffer.concat([bytes,Buffer.of(0)]),new Uint8Array(PQ_H2_MAX_CERTIFICATE_BYTES+1)])
  assert.throws(()=>verifyPqH2Certificate(genesis,g,0n,bad))
 assert.throws(()=>verifyPqH2Certificate(genesis,child,0n,bytes),/scope/)
 assert.throws(()=>verifyPqH2Certificate(genesis,{...g},0n,bytes),/verified/)
 assert.throws(()=>pqH2CertificateBytes({...certified}),/certified/)
})
test('provider cannot substitute bytes or swap chain during asynchronous signing',async()=>{
 const unsigned=encodeBlock(null,[]),bad={...provider(),signPreimage(purpose,input){input[input.length-1]^=1;return ml_dsa87.sign(input,members[0].pair.secretKey,{context:pqH2SignatureContext(genesis.chainId)})}}
 await assert.rejects(signPqH2Block(genesis,unsigned,null,[],bad),/signature/)
 const changed=provider(),base=changed.signPreimage
 changed.signPreimage=async function(purpose,input,validator){const result=base(purpose,input,validator);changed.chainId=other.chainId;return result}
 await assert.rejects(signPqH2Block(genesis,unsigned,null,[],changed),/matching H2/)
 await assert.rejects(signPqH2Block(genesis,unsigned,null,[],{...provider(),sign(){}}),/matching H2/)
 const input=encodeBlock(null,[]),pending=signPqH2Block(genesis,input,null,[],provider());input.fill(0)
 const result=await pending
 assert.doesNotThrow(()=>verifyPqH2Block(genesis,pqH2BlockBytes(result),null,[]))
})
