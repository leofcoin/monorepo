import test from 'node:test'
import assert from 'node:assert/strict'
import {h3IdleProductionDelay,h3SelectReadyBatch,h3ProposalTimestamp,H3_EPOCH_PROGRESS_MS,H3_LEASE_PROGRESS_MS,H3_DISPUTE_PROGRESS_MS} from '../../src/pq-h3-production-policy.ts'

const candidate=(account:string,stake=100n,bondedAt=0n,exitRequested=false,removedAt:bigint|null=null)=>({account,stake,bondedAt,exitRequested,removedAt})
const committee=['a','b','c','d'],active=committee.map(a=>candidate(a))
const membership=(candidates=active,epoch=2n)=>({epoch,committee,candidates})
const state={membership:membership(),unbondingEpochs:2,tip:5400n,activeGatewayLeases:false}

test('quiescent chain requires no additional empty block, even with inactive candidates',()=>{
 assert.equal(h3IdleProductionDelay(state),undefined)
 assert.equal(h3IdleProductionDelay({...state,membership:membership([...active,candidate('e',99n)])}),undefined)
 assert.equal(h3IdleProductionDelay({...state,membership:membership([candidate('a',100n,0n,true),...active.slice(1)])}),undefined)
 assert.equal(h3IdleProductionDelay({...state,membership:membership([...active,candidate('e',100n,1n,true,1n)],3n)}),undefined)
})
test('actual pending membership replacement and unbonding advance at faster existing cadence',()=>{
 assert.equal(h3IdleProductionDelay({...state,membership:membership([...active,candidate('e',500n,1n)])}),H3_EPOCH_PROGRESS_MS)
 assert.equal(h3IdleProductionDelay({...state,membership:membership([...active,candidate('e',100n,1n,true,1n)])}),H3_EPOCH_PROGRESS_MS)
 assert.equal(h3IdleProductionDelay({...state,membership:membership([candidate('a',100n,0n,true),...active.slice(1),candidate('e',99n)])}),H3_EPOCH_PROGRESS_MS)
})
test('scheduled activation and active certified gateway leases retain original idle progress, then stop',()=>{
 assert.equal(h3IdleProductionDelay({...state,scheduledActivations:[5420n]}),H3_LEASE_PROGRESS_MS)
 assert.equal(h3IdleProductionDelay({...state,tip:5420n,scheduledActivations:[5420n]}),undefined)
 assert.equal(h3IdleProductionDelay({...state,tip:5420n,activeGatewayLeases:true}),H3_LEASE_PROGRESS_MS)
 assert.equal(h3IdleProductionDelay({...state,tip:9516n,activeGatewayLeases:false}),undefined)
})
const transfer=(id:string,from=id,nonce=1,dependsOn:string[]=[],method='transfer',timestamp=10)=>({id,from,nonce,dependsOn,method,timestamp})
const nonceOf=()=>0,committed=new Set<string>()
test('genesis stays empty, no pending no proposal, real independent transfers batch to protocol limit',()=>{
 const pending=Array.from({length:11},(_,i)=>transfer(String(i).padStart(2,'0'))).reverse()
 assert.deepEqual(h3SelectReadyBatch(pending,0n,committed,nonceOf),[])
 assert.deepEqual(h3SelectReadyBatch([],5n,committed,nonceOf),[])
 assert.deepEqual(h3SelectReadyBatch(pending,5n,committed,nonceOf).map(x=>x.id),['00','01','02','03','04','05','06','07'])
 assert.equal(pending[0].id,'10')
})
test('never batches a duplicate sender, stale nonce, missing committed dependency or duplicate transaction',()=>{
 const pending=[transfer('a','sender'),transfer('b','sender'),transfer('c','other',2),transfer('d','dep',1,['unknown']),transfer('e','valid'),transfer('e','valid')]
 assert.deepEqual(h3SelectReadyBatch(pending,5n,committed,nonceOf).map(x=>x.id),['a','e'])
 assert.deepEqual(h3SelectReadyBatch(pending,5n,new Set(['unknown','e']),nonceOf).map(x=>x.id),['a','d'])
})
test('stateful transactions are never speculatively combined or starved by later ID transfers',()=>{
 const a=transfer('a'),b=transfer('b','b',1,[],'validator-admission'),c=transfer('c')
 assert.deepEqual(h3SelectReadyBatch([c,b,a],5n,committed,nonceOf),[a])
 assert.deepEqual(h3SelectReadyBatch([c,b],5n,committed,nonceOf),[b])
})
test('block time covers every selected transaction, uses no local clock',()=>{
 assert.equal(h3ProposalTimestamp(100,[]),101)
 assert.equal(h3ProposalTimestamp(100,[transfer('a','a',1,[],'transfer',120),transfer('b','b',1,[],'transfer',200)]),200)
 assert.equal(h3ProposalTimestamp(200,[transfer('a')]),201)
 assert.throws(()=>h3ProposalTimestamp(Number.MAX_SAFE_INTEGER,[]))
})

test('only a certified live payment dispute requires hourly idle progress',()=>{
 assert.equal(h3IdleProductionDelay({...state,activePaymentDisputes:true}),H3_DISPUTE_PROGRESS_MS)
 assert.equal(h3IdleProductionDelay({...state,activePaymentDisputes:false}),undefined)
 assert.equal(h3IdleProductionDelay({...state,activePaymentDisputes:true,activeGatewayLeases:true}),H3_LEASE_PROGRESS_MS)
})
