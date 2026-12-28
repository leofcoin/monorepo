import test from 'node:test'
import assert from 'node:assert/strict'
import {encodeValue,decodeValue} from '@leofcoin/binary'
import {ml_dsa87} from '@noble/post-quantum/ml-dsa.js'
import {pqH3Address} from '@leofcoin/lib/pq-h3-address'
import {createPqH3Genesis,encodePqH3Genesis,validatePqH3Genesis} from '@leofcoin/lib/pq-h3-genesis'
import {PQ_H3_MAX_TRANSACTION_BYTES} from '@leofcoin/lib/pq-h3-profile'
import {H3_MAX_ROUND_PROPOSAL_BYTES} from '@leofcoin/lib/pq-h3-consensus'
import {encodePqH3PrivateWire,decodePqH3PrivateWire} from '@leofcoin/chain/pq-h3-private-consensus'
const members=Array.from({length:4},(_,i)=>{const k=ml_dsa87.keygen(new Uint8Array(32).fill(201+i));k.secretKey.fill(0);return {address:pqH3Address(k.publicKey),key:k.publicKey}}).sort((a,b)=>a.address<b.address?-1:1)
const plan={creator:members[0].address,target:'100',initial:'100',committee:members.map(m=>m.key),allocations:members.map(m=>({address:m.address,amount:'25'}))}
const built=createPqH3Genesis(plan),g=validatePqH3Genesis(encodePqH3Genesis(built),built.chainId)
const otherBuilt=createPqH3Genesis({...plan,dexFactory:false}),other=validatePqH3Genesis(encodePqH3Genesis(otherBuilt),otherBuilt.chainId)
const id='lfc-pq-research-h3:block:'+'12'.repeat(64),bytes=Uint8Array.of(1,2,3),raw=Buffer.alloc(64,0x12)
const body={block:bytes,round:0n,transactions:[bytes],proposal:bytes}
const base=(kind,body)=>encodeValue(['h3-private-wire:v1',Buffer.from(g.chainId.slice(-128),'hex'),kind,body])
test('H3 private wire uses one raw chain digest and raw cursors; independent scope and bounds are enforced',()=>{
 for(const item of [{kind:'tx',bytes},{kind:'prevote',bytes},{kind:'precommit',bytes},{kind:'proposal',body},{kind:'candidate',body},
  {kind:'commit',body:{block:bytes,round:0n,transactions:[bytes],certificate:bytes}},{kind:'tip',index:-1n,id:'0x0'},{kind:'tip',index:0n,id},
  {kind:'want',index:0n,id:'0x0'},{kind:'want',index:1n,id},{kind:'candidate-want',index:0n,round:1n,id}]){
  const wire=encodePqH3PrivateWire(g,item),value=decodePqH3PrivateWire(g,wire);assert.deepEqual(value,item);assert.equal(decodeValue(wire)[1].length,64)
  assert.throws(()=>decodePqH3PrivateWire(other,wire),/profile/);assert.throws(()=>decodePqH3PrivateWire(built,wire),/pinned/)
 }
 const wire=encodePqH3PrivateWire(g,{kind:'tx',bytes}),copy=decodePqH3PrivateWire(g,wire);copy.bytes.fill(0);assert.deepEqual(decodePqH3PrivateWire(g,wire).bytes,bytes)
 for(const bad of [wire.subarray(0,-1),Buffer.concat([wire,Buffer.of(0)]),new Uint8Array(256*1024+1),base('old',bytes),
  base('tx',new Uint8Array(PQ_H3_MAX_TRANSACTION_BYTES+1)),base('proposal',[bytes,0n,[bytes],new Uint8Array(H3_MAX_ROUND_PROPOSAL_BYTES+1)]),
  base('proposal',[bytes,128n,[bytes],bytes]),base('proposal',[bytes,0n,Array(9).fill(bytes),bytes]),base('commit',[bytes,0n,[bytes],bytes,bytes]),
  base('tip',[-1n,raw]),base('want',[0n,raw]),base('tip',[0n,'lfc:legacy']),base('candidate-want',[0n,0n,Buffer.alloc(63)])])assert.throws(()=>decodePqH3PrivateWire(g,bad))
 const altered=decodeValue(wire);altered[1]=Buffer.alloc(32);assert.throws(()=>decodePqH3PrivateWire(g,encodeValue(altered)),/profile/)
})
