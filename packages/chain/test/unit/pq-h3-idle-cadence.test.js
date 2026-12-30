import test from 'node:test'
import assert from 'node:assert/strict'
import {h3HeartbeatDelay,H3_IDLE_HEARTBEAT_MS} from '@leofcoin/chain/pq-h3-private-consensus'
const candidate=(account,stake,bondedAt=0n,exitRequested=false,removedAt=null)=>({account,stake,bondedAt,exitRequested,removedAt})
const committee=['a','b','c','d'],active=committee.map(a=>candidate(a,100n))
const membership=(candidates,epoch=2n)=>({chainId:'synthetic-scheduling-only',epoch,committee,candidates})
test('idle cadence accelerates only reachable seat changes or pending unbonding, not every candidate',()=>{
 assert.equal(h3HeartbeatDelay(membership(active),2),H3_IDLE_HEARTBEAT_MS)
 assert.equal(h3HeartbeatDelay(membership([...active,candidate('e',99n,1n)]),2),H3_IDLE_HEARTBEAT_MS)
 assert.equal(h3HeartbeatDelay(membership([...active,candidate('e',500n,1n)]),2),1000)
 assert.equal(h3HeartbeatDelay(membership([candidate('a',100n,0n,true),...active.slice(1)]),2),H3_IDLE_HEARTBEAT_MS)
 assert.equal(h3HeartbeatDelay(membership([...active,candidate('e',100n,1n,true,1n)]),2),1000)
 assert.equal(h3HeartbeatDelay(membership([...active,candidate('e',100n,1n,true,1n)],3n),2),H3_IDLE_HEARTBEAT_MS)
})
