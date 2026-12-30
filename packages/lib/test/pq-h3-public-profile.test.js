import test from 'node:test'
import assert from 'node:assert/strict'
import {publicChainId,publicGenesisBase64,publicStars} from '../exports/pq-h3-public-profile.js'
import {validatePqH3Genesis,pqH3GenesisValidatorKey} from '../exports/pq-h3-genesis.js'
import {pqH3Address,assertPqH3Address} from '../exports/pq-h3-address.js'
const oldChainId='lfc-pq-research-h3:chain:d43711a450833ec6b098a08417fac7fdd4ac99f4405cf856ba467847b353130893ae43ab7b8100c8635568fca86d0fde4b610ba3aa4e06652bc7e65d382665f7'
test('new lfc: admission candidate pins a distinct chain, canonical addresses and original Star',()=>{
 const bytes=Buffer.from(publicGenesisBase64,'base64')
 const g=validatePqH3Genesis(bytes,publicChainId)
 assert.equal(publicChainId,'lfc-pq-research-h3:chain:5a93986fabe59ff4f34e54f2d5cc2cb89e0592d40b53eb66605abe77f4bb8ac50aaff54a2124652796ddead5cdaa8e8b45a34339e953ca5e461b680a9ffbf3fc')
 assert.notEqual(publicChainId,oldChainId)
 assert.throws(()=>validatePqH3Genesis(bytes,oldChainId))
 assert.deepEqual(g.validatorPolicy,{minimumStake:'100',epochBlocks:4,unbondingEpochs:2,maxCandidates:32})
 assert.equal(g.contractPolicy,"immutable-record:v1");assert.equal(g.committee.length,4)
 for(const a of g.committee){assert.ok(a.startsWith('lfc:'));assertPqH3Address(a);assert.equal(pqH3Address(pqH3GenesisValidatorKey(g,a)),a);assert.throws(()=>assertPqH3Address('lfc3'+a.slice(4)))}
 assert.deepEqual(publicStars,['wss://star.leofcoin.org'])
})
