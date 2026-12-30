import test from 'node:test'
import assert from 'node:assert/strict'
import {parseCliOptions,validateGatewayOptions} from '../exports/cli-options.js'
const a='pq-peer1:'+'a'.repeat(128),b='pq-peer1:'+'b'.repeat(128),wallet='lfc:8AVDNDrXqxbJLpGUnDvxCvtRiWbpNC7MggTJ3b874tb94gpQEtAgHW9LsYH6xrGdQ3XdLvG'
test('ordinary H3 gateway roles are opt-in and invitations/browser options are explicit',()=>{
 assert(!Object.keys(parseCliOptions(['node'])).some(key=>key.startsWith('gateway')))
 assert.equal(parseCliOptions(['node','--gateway-ui']).gatewayUi,true)
 assert.equal(parseCliOptions(['node','--gateway-id']).gatewayUi,undefined)
 assert.deepEqual(parseCliOptions(['gateway','grant',wallet]).positionals,['grant',wallet])
 assert.equal(parseCliOptions(['gateway','register','--renew']).renewGateway,true)
 for(const args of [['--gateway'],['--gateway-ui'],['--gateway-id'],['--gateway-exit'],['--gateway-client',wallet],['--gateway-exit','--gateway-allow',a,'--gateway-allow',b],
  ['--gateway-client',a,'--gateway-browser','--gateway-url','https://example.com','--gateway-port','19191']])
  assert.doesNotThrow(()=>validateGatewayOptions(parseCliOptions(['node',...args])))
 for(const args of [['--gateway-exit','--gateway-allow',a,'--gateway-allow',a],['--gateway-allow',a],
  ['--gateway-client','invalid'],['--gateway-client',a,'--gateway-exit','--gateway-allow',b],
  ['--gateway','--gateway-browser'],['--gateway','--gateway-port','19191'],['--gateway-client',a,'--no-stars'],
  ['--gateway-client',a,'--gateway-browser','--gateway-url','http://example.com']])
  assert.throws(()=>validateGatewayOptions(parseCliOptions(['node',...args])))
})
