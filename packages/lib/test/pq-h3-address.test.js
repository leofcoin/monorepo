import {test} from 'node:test'
import assert from 'node:assert/strict'
import {createHash} from 'node:crypto'
import {ml_dsa87} from '@noble/post-quantum/ml-dsa.js'
import {pqH3Address,decodePqH3Address,pqH3BoundPublicKey,encodePqH3AddressDigest} from '../exports/pq-h3-address.js'
test('compact H3 account checksums and full witness binding independently match native SHA3-384',()=>{
 const keys=ml_dsa87.keygen(new Uint8Array(32).fill(8)),foreign=ml_dsa87.keygen(new Uint8Array(32).fill(9))
 try{
  const a=pqH3Address(keys.publicKey),digest=createHash('sha3-384').update('leofcoin:pq-research-h3:account:ml-dsa87:sha3-384:v1\0').update(keys.publicKey).digest()
  assert(a.startsWith('lfc:'));assert(a.length<=76);assert.deepEqual(Buffer.from(decodePqH3Address(a)),digest);assert.deepEqual(pqH3BoundPublicKey(a,keys.publicKey),keys.publicKey);assert.throws(()=>pqH3BoundPublicKey(a,foreign.publicKey))
  assert.throws(()=>decodePqH3Address(a.slice(0,-1)+(a.endsWith('1')?'2':'1')));assert.throws(()=>decodePqH3Address('lfc:1'+a.slice(4)));assert.throws(()=>decodePqH3Address('lfc3'+a.slice(4)));assert.throws(()=>decodePqH3Address('lfc:'+'0'.repeat(64)));assert.throws(()=>decodePqH3Address('lfc:'+'ab'.repeat(32)))
  for(const d of [Buffer.alloc(48),Buffer.alloc(48,255),Buffer.from('00'+'ab'.repeat(47),'hex')])assert.deepEqual(Buffer.from(decodePqH3Address(encodePqH3AddressDigest(d))),d)
 }finally{keys.secretKey.fill(0);foreign.secretKey.fill(0)}
})
