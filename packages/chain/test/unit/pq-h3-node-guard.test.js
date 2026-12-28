import test from 'node:test'
import assert from 'node:assert/strict'
import {chainDiscoveryOptions} from '../../exports/star-namespace.js'
import nodeConfig from '@leofcoin/lib/node-config'
import {PQ_H3_NETWORK,PQ_H3_VERSION} from '@leofcoin/lib/pq-h3-profile'

test('H3 profile cannot fall through to ordinary node discovery or stores',async()=>{
 for(const input of [{network:PQ_H3_NETWORK},{network:'leofcoin:peach',protocolVersion:PQ_H3_VERSION},{network:'leofcoin:peach',networkVersion:PQ_H3_VERSION},{network:'leofcoin:peach',version:PQ_H3_VERSION}])
  await assert.rejects(chainDiscoveryOptions(input),/dedicated independently pinned/)
 await assert.rejects(nodeConfig({network:PQ_H3_NETWORK}),/dedicated independently pinned/)
 await assert.rejects(nodeConfig({network:'leofcoin:peach',networkVersion:PQ_H3_VERSION}),/dedicated independently pinned/)
})
