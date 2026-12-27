// packages/lib/test/pq-h2-transactions.test.js
import test from 'node:test'
import assert from 'node:assert/strict'
import {createPrivateKey,createPublicKey,sign,verify,createHash} from 'node:crypto'
import {encodeValue} from '@leofcoin/binary'
import {TransactionMessage} from '@leofcoin/messages'
import {ml_dsa87} from '@noble/post-quantum/ml-dsa.js'
import {pqAddress,PqIdentity} from '@leofcoin/lib/pq'
import {toBase58,fromBase58} from '@vandeurenglenn/typed-array-utils'
import {createPqH2Genesis,encodePqH2Genesis,validatePqH2Genesis} from '@leofcoin/lib/pq-h2-genesis'
import {PQ_H2_PROFILE,PQ_H2_NETWORK,PQ_H2_SCHEME,PQ_H2_MAX_TRANSACTION_BYTES,pqH2SignatureContext} from '@leofcoin/lib/pq-h2-profile'
import {signPqH2Transaction,verifyPqH2Transaction,pqH2TransactionSigningInput,pqH2LogicalNonceKey,pqH2VerifiedTransactionBytes,assertVerifiedPqH2Transaction,PqH2PendingNonceIndex} from '@leofcoin/lib/pq-h2-transactions'

const keys=Array.from({length:4},(_,i)=>{
 const seed=new Uint8Array(32).fill(i+1),pair=ml_dsa87.keygen(seed)
 return {seed,pair,address:pqAddress(pair.publicKey)}
})
const committee=keys.map(k=>k.address).sort()
const creator=committee[0]
const plan={creator,target:'1000',initial:'1000',committee,allocations:committee.map(address=>({address,amount:'250'}))}
const candidate=createPqH2Genesis(plan)
const genesis=validatePqH2Genesis(encodePqH2Genesis(candidate),candidate.chainId)
const otherCandidate=createPqH2Genesis({...plan,target:'1001'})
const other=validatePqH2Genesis(encodePqH2Genesis(otherCandidate),otherCandidate.chainId)
const k=keys[0], recipient=keys[1].address
const tx=(overrides={})=>new TransactionMessage({from:k.address,to:genesis.addresses.nativeToken,method:'transfer',params:[recipient,1n],timestamp:12,nonce:1,priority:true,dependsOn:[],signature:'',...overrides}).encode()
const provider=(key=k,chain=genesis.chainId)=>({network:PQ_H2_NETWORK,scheme:PQ_H2_SCHEME,selectedAccount:key.address,chainId:chain,
 signPreimage(purpose,bytes){assert.equal(purpose,'transaction');return ml_dsa87.sign(bytes,key.pair.secretKey,{context:pqH2SignatureContext(chain)})}})
const nativeKey=()=>createPrivateKey({key:{kty:'AKP',alg:'ML-DSA-87',pub:Buffer.from(k.pair.publicKey).toString('base64url'),priv:Buffer.from(k.seed).toString('base64url')},format:'jwk'})
const nativeSigned=(unsigned,chain=genesis)=>{
 const key=nativeKey(),input=pqH2TransactionSigningInput(chain,unsigned)
 const signature=sign(null,input,{key,context:pqH2SignatureContext(chain.chainId)})
 return new TransactionMessage({...new TransactionMessage(unsigned).decoded,signature:toBase58(signature)}).encode()
}
test.after(()=>{for(const key of keys){key.seed.fill(0);key.pair.secretKey.fill(0)}})

test('H2 signing uses complete canonical unsigned bytes on independently pinned genesis and native pure ML-DSA',async()=>{
 const unsigned=tx(), result=await signPqH2Transaction(genesis,unsigned,provider())
 const input=pqH2TransactionSigningInput(genesis,unsigned)
 assert.deepEqual(input,encodeValue([PQ_H2_PROFILE,'signature:transaction',genesis.chainId,'',unsigned]))
 const signed=pqH2VerifiedTransactionBytes(result), d=new TransactionMessage(signed).decoded
 const native=createPublicKey(nativeKey())
 assert.equal(verify(null,input,{key:native,context:pqH2SignatureContext(genesis.chainId)},fromBase58(d.signature)),true)
 assert.equal(verify(null,createHash('sha3-512').update(input).digest(),{key:native,context:pqH2SignatureContext(genesis.chainId)},fromBase58(d.signature)),false)
 const fullId='lfc-pq-research-h2:transaction:'+createHash('sha3-512').update(encodeValue([PQ_H2_PROFILE,'content:transaction',genesis.chainId,signed])).digest('hex')
 assert.equal(result.id,fullId)
 assert.deepEqual(verifyPqH2Transaction(genesis,signed),result)
 assert.doesNotThrow(()=>assertVerifiedPqH2Transaction(result))
 assert.throws(()=>assertVerifiedPqH2Transaction({...result}))
 assert.throws(()=>verifyPqH2Transaction(candidate,signed),/pinned/)
 await assert.rejects(signPqH2Transaction(candidate,unsigned,provider()),/pinned/)
 assert.throws(()=>{result.dependsOn.push('invalid')})
 signed.fill(0);assert.equal(pqH2VerifiedTransactionBytes(result).length,result.size)
})
test('actual independent native signature variant shares intent and nonce key but not content ID',async()=>{
 const unsigned=tx()
 const first=await signPqH2Transaction(genesis,unsigned,provider())
 const second=verifyPqH2Transaction(genesis,nativeSigned(unsigned))
 assert.notEqual(first.id,second.id)
 assert.equal(first.intentId,second.intentId);assert.equal(first.nonceKey,second.nonceKey)
 assert.equal(first.nonceKey,pqH2LogicalNonceKey(genesis,k.address,1))
 assert.notEqual(first.nonceKey,pqH2LogicalNonceKey(other,k.address,1))
 assert.notEqual(first.nonceKey,pqH2LogicalNonceKey(genesis,recipient,1))
 const pool=new PqH2PendingNonceIndex(genesis)
 assert.equal(pool.admit(first,0).status,'accepted')
 assert.equal(pool.admit(first,0n).status,'duplicate')
 assert.throws(()=>pool.admit(second,0),/nonce already reserved/)
 assert.equal(pool.get(first.id),first)
 assert.equal(pool.size,1);assert.equal(pool.bytes,first.size)
})
test('strict validation rejects old/mixed identity, changed metadata and malformed bytes before admission',async()=>{
 const result=await signPqH2Transaction(genesis,tx(),provider()), bytes=pqH2VerifiedTransactionBytes(result)
 const d=new TransactionMessage(bytes).decoded
 for(const change of [{priority:false},{dependsOn:['lfc-pq-research-h2:transaction:'+'aa'.repeat(64)]},{params:[recipient,2n]},{nonce:2},
  {timestamp:13},{from:recipient},{to:'lfc:bad'},{method:'other'},{signature:''}]){
   assert.throws(()=>verifyPqH2Transaction(genesis,new TransactionMessage({...d,...change}).encode()))
 }
 assert.throws(()=>verifyPqH2Transaction(other,bytes),/signature/)
 for(const bad of [bytes.subarray(0,-1),Buffer.concat([bytes,Buffer.of(0)]),new Uint8Array(PQ_H2_MAX_TRANSACTION_BYTES+1),tx(),Buffer.alloc(32)])
  assert.throws(()=>verifyPqH2Transaction(genesis,bad))
 for(const fields of [{nonce:undefined},{nonce:0},{nonce:1.5},{timestamp:-0},{timestamp:undefined},{params:undefined},{params:new Array(129).fill(0)},
  {method:''},{method:'a'.repeat(129)},{dependsOn:['old']},{dependsOn:new Array(9).fill('lfc-pq-research-h2:transaction:'+'aa'.repeat(64))},
  {dependsOn:new Array(2).fill('lfc-pq-research-h2:transaction:'+'aa'.repeat(64))},{to:'ABCDEF'}]){
   await assert.rejects(signPqH2Transaction(genesis,tx(fields),provider()))
 }
 await assert.rejects(signPqH2Transaction(genesis,bytes,provider()),/unsigned/)
 const old=new PqIdentity(new Uint8Array(64).fill(2))
 try{old.bindChainId('lfc:'+'12'.repeat(32));await assert.rejects(signPqH2Transaction(genesis,tx(),old),/matching H2/)}finally{old.destroy()}
 await assert.rejects(signPqH2Transaction(genesis,tx(),provider(keys[1])),/matching H2/)
 await assert.rejects(signPqH2Transaction(genesis,tx(),provider(k,other.chainId)),/matching H2/)
 await assert.rejects(signPqH2Transaction(genesis,tx(),{...provider(),sign(){throw Error('must never call')} }),/matching H2/)
})
test('provider cannot substitute a different message or mutate chain binding during async signing',async()=>{
 const bad={...provider(),signPreimage(purpose,bytes){bytes[bytes.length-1]^=1;return ml_dsa87.sign(bytes,k.pair.secretKey,{context:pqH2SignatureContext(genesis.chainId)})}}
 await assert.rejects(signPqH2Transaction(genesis,tx(),bad),/signature/)
 const changed=provider(),base=changed.signPreimage
 changed.signPreimage=async function(purpose,bytes){const result=base(purpose,bytes);changed.chainId=other.chainId;return result}
 await assert.rejects(signPqH2Transaction(genesis,tx(),changed),/matching H2/)
 const input=tx(),pending=signPqH2Transaction(genesis,input,provider());input.fill(0)
 const result=await pending
 assert.doesNotThrow(()=>verifyPqH2Transaction(genesis,pqH2VerifiedTransactionBytes(result)))
})
test('bounded H2 nonce index accepts independent/out-of-order nonces, rejects forged and foreign entries and prunes committed state',async()=>{
 const a=await signPqH2Transaction(genesis,tx({nonce:2}),provider())
 const b=await signPqH2Transaction(genesis,tx(),provider())
 const c=await signPqH2Transaction(genesis,tx({from:recipient}),provider(keys[1]))
 const competing=await signPqH2Transaction(genesis,tx({params:[recipient,2n]}),provider())
 const foreign=await signPqH2Transaction(other,tx({to:other.addresses.nativeToken}),provider(k,other.chainId))
 const pool=new PqH2PendingNonceIndex(genesis,{maxEntries:3,maxBytes:a.size+b.size+c.size})
 assert.throws(()=>pool.admit({...a},0),/verified/)
 assert.throws(()=>pool.admit(foreign,0),/Foreign/)
 assert.throws(()=>pool.admit(b,1),/committed/)
 assert.throws(()=>pool.admit(b,-1),/Invalid committed/)
 assert.equal(pool.admit(a,0).status,'accepted')
 assert.equal(pool.admit(b,0).status,'accepted')
 assert.equal(pool.admit(c,0).status,'accepted')
 assert.equal(pool.size,3)
 assert.throws(()=>pool.admit(competing,0),/nonce already reserved/)
 const d=await signPqH2Transaction(genesis,tx({nonce:3}),provider())
 assert.throws(()=>pool.admit(d,0),/capacity/)
 assert.equal(pool.pruneCommitted(k.address,1),1)
 assert.equal(pool.get(b.id),undefined);assert.equal(pool.get(a.id),a);assert.equal(pool.get(c.id),c)
 assert.throws(()=>pool.admit(b,1),/committed/)
 assert.equal(pool.pruneCommitted(k.address,2),1)
 assert.equal(pool.admit(d,2).status,'accepted')
})
