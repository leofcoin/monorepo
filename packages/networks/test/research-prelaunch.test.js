import test from 'node:test'
import assert from 'node:assert/strict'
import {assertResearchH2Inactive,assertPrelaunchNetwork,H2_PRELAUNCH_BLOCKED,H3_PRELAUNCH_BLOCKED,MAINNET_PRELAUNCH_BLOCKED} from '../exports/networks.js'
test('shared default runtime guard rejects H3 namespace and protocol aliases before activation',()=>{
 for(const args of [['leofcoin:pq-research-h3'],['app:PQ-RESEARCH-H3'],['leofcoin:peach','research-pqh3-v1'],['leofcoin:peach','pq-research-h3'],['leofcoin:pq',' H3:research-pqh3-v1 '] ]) {
  assert.throws(()=>assertResearchH2Inactive(...args),{message:H3_PRELAUNCH_BLOCKED});assert.throws(()=>assertPrelaunchNetwork(...args),{message:H3_PRELAUNCH_BLOCKED})
 }
 assert.throws(()=>assertPrelaunchNetwork('leofcoin:pq-research-h2'),{message:H2_PRELAUNCH_BLOCKED})
 assert.throws(()=>assertPrelaunchNetwork('leofcoin:peach','research-pqh2-v1'),{message:H2_PRELAUNCH_BLOCKED})
 assert.throws(()=>assertPrelaunchNetwork('leofcoin:mainnet'),{message:MAINNET_PRELAUNCH_BLOCKED})
 assert.doesNotThrow(()=>assertPrelaunchNetwork('leofcoin:peach'));assert.doesNotThrow(()=>assertPrelaunchNetwork('leofcoin:pq'))
})
