import test from 'node:test'
import assert from 'node:assert/strict'
import {awaitCertifiedPrefix,syncCertifiedPrefix,assertFreshGatewayTip} from '../src/h3-transfer-sync.ts'

test('partial certified catchup invalidates earlier full peer sync and never authorizes transfer',async()=>{
 const replica={count:0,tip:null}
 const link={peers:['short','long'],async syncFrom(peer){if(peer==='short'){replica.count=1;replica.tip={index:0};return replica.tip}replica.count=33;replica.tip={index:32};return null}}
 assert.deepEqual(await syncCertifiedPrefix(replica,link,()=>false),{synced:false,progress:true})
})
test('continuous progress can exceed 30-second stall budget without false failure; full sync required',async()=>{
 let time=0,calls=0
 const replica={count:0,tip:null},link={peers:['peer'],async syncFrom(){time+=20000;calls++;replica.count+=32;replica.tip={index:replica.count-1};return calls===4?replica.tip:null}}
 await awaitCertifiedPrefix(replica,link,()=>false,()=>time,async()=>{},30000)
 assert.equal(time,80000);assert.equal(calls,4);assert.equal(replica.count,128)
})
test('no full sync and no progress stalls safely without authorizing signing',async()=>{
 let time=0
 const replica={count:32,tip:{index:31}},link={peers:['peer'],async syncFrom(){time+=10000;return null}}
 await assert.rejects(awaitCertifiedPrefix(replica,link,()=>false,()=>time,async()=>{},30000),/no new transfer signed or sent/)
 assert.equal(time,30000)
})

test('gateway signing and expired generation replacement require verified current-tip quorum, not block timestamp',()=>{
 const tip={index:5n,id:'certified'},last={index:5n,hash:'certified',timestamp:0}
 assert.doesNotThrow(()=>assertFreshGatewayTip(tip,last,true))
 assert.throws(()=>assertFreshGatewayTip(tip,last,false),/Fresh certified H3 quorum required/)
 for(const row of [{index:4n,hash:'certified'},{index:5n,hash:'different'},undefined])assert.throws(()=>assertFreshGatewayTip(tip,row,true),/Fresh certified H3 quorum required/)
 assert.throws(()=>assertFreshGatewayTip(null,last,true),/Fresh certified H3 quorum required/)
})
