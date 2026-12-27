import test from 'node:test'
import assert from 'node:assert/strict'
import {encodeValue,decodeValue} from '@leofcoin/binary'
import {ml_dsa87} from '@noble/post-quantum/ml-dsa.js'
import {pqAddress} from '@leofcoin/lib/pq'
import {createPqH2Genesis,encodePqH2Genesis,validatePqH2Genesis} from '@leofcoin/lib/pq-h2-genesis'
import {PQ_H2_PROFILE,PQ_H2_MAX_TRANSACTION_BYTES} from '@leofcoin/lib/pq-h2-profile'
import {PQ_H2_MAX_ROUND_PROPOSAL_BYTES} from '@leofcoin/lib/pq-h2-round'
import {encodePqH2PrivateWire,decodePqH2PrivateWire} from '@leofcoin/chain/pq-h2-private-consensus'
const committee=Array.from({length:4},(_,i)=>{
 const keys=ml_dsa87.keygen(new Uint8Array(32).fill(201+i)),address=pqAddress(keys.publicKey);keys.secretKey.fill(0);return address
}).sort()
const plan={creator:committee[0],target:'100',initial:'100',committee,allocations:committee.map(address=>({address,amount:'25'}))}
const built=createPqH2Genesis(plan),g=validatePqH2Genesis(encodePqH2Genesis(built),built.chainId)
const otherBuilt=createPqH2Genesis({...plan,target:'101'}),other=validatePqH2Genesis(encodePqH2Genesis(otherBuilt),otherBuilt.chainId)
const id='lfc-pq-research-h2:block:'+'12'.repeat(64),bytes=Uint8Array.of(1,2,3)
const body={block:bytes,round:0n,transactions:[bytes],proposal:bytes}
const base=(kind,body)=>encodeValue([PQ_H2_PROFILE,'private-wire:v1',g.chainId,kind,body])
test('H2 private wire exactly frames bounded bytes and independent chain scope, no old or generic fallback',()=>{
 for(const item of [{kind:'tx',bytes},{kind:'prevote',bytes},{kind:'precommit',bytes},{kind:'proposal',body},{kind:'candidate',body},
  {kind:'commit',body:{block:bytes,round:0n,transactions:[bytes],certificate:bytes}},{kind:'tip',index:-1n,id:'0x0'},{kind:'tip',index:0n,id},
  {kind:'want',index:0n,id:'0x0'},{kind:'want',index:1n,id},{kind:'candidate-want',index:0n,round:1n,id}]){
  const wire=encodePqH2PrivateWire(g,item),value=decodePqH2PrivateWire(g,wire)
  assert.deepEqual(value,item)
  assert.throws(()=>decodePqH2PrivateWire(other,wire),/profile/)
  assert.throws(()=>decodePqH2PrivateWire(built,wire),/pinned/)
 }
 const wire=encodePqH2PrivateWire(g,{kind:'tx',bytes}),copy=decodePqH2PrivateWire(g,wire)
 copy.bytes.fill(0);assert.deepEqual(decodePqH2PrivateWire(g,wire).bytes,bytes)
 for(const bad of [wire.subarray(0,-1),Buffer.concat([wire,Buffer.of(0)]),new Uint8Array(512*1024+1),base('old',bytes),
  base('tx',new Uint8Array(PQ_H2_MAX_TRANSACTION_BYTES+1)),base('proposal',[bytes,0n,[bytes],new Uint8Array(PQ_H2_MAX_ROUND_PROPOSAL_BYTES+1)]),
  base('proposal',[bytes,128n,[bytes],bytes]),base('proposal',[bytes,0n,Array(9).fill(bytes),bytes]),base('commit',[bytes,0n,[bytes],bytes,bytes]),
  base('tip',[-1n,id]),base('want',[0n,id]),base('tip',[0n,'lfc:legacy']),base('candidate-want',[0n,0n,'nil'])])
  assert.throws(()=>decodePqH2PrivateWire(g,bad))
 const altered=decodeValue(wire);altered[2]='lfc:'+'11'.repeat(32)
 assert.throws(()=>decodePqH2PrivateWire(g,encodeValue(altered)),/profile/)
})
