import test from 'node:test'
import assert from 'node:assert/strict'
import {parseCliOptions} from '../exports/cli-options.js'
import {validateGatewayOptions} from '../src/h3-gateway.ts'
const a='pq-peer1:'+'a'.repeat(128),b='pq-peer1:'+'b'.repeat(128)
test('ordinary H3 gateway roles are opt-in and invitations/browser options are explicit',()=>{
 assert(!Object.keys(parseCliOptions(['node'])).some(key=>key.startsWith('gateway')))
 for(const args of [['--gateway'],['--gateway-id'],['--gateway-exit','--gateway-allow',a,'--gateway-allow',b],
  ['--gateway-client',a,'--gateway-browser','--gateway-url','https://example.com','--gateway-port','19191']])
  assert.doesNotThrow(()=>validateGatewayOptions(parseCliOptions(['node',...args])))
 for(const args of [['--gateway-exit'],['--gateway-exit','--gateway-allow',a,'--gateway-allow',a],['--gateway-allow',a],
  ['--gateway-client','invalid'],['--gateway-client',a,'--gateway-exit','--gateway-allow',b],
  ['--gateway','--gateway-browser'],['--gateway','--gateway-port','19191'],['--gateway-client',a,'--no-stars'],
  ['--gateway-client',a,'--gateway-browser','--gateway-url','http://example.com']])
  assert.throws(()=>validateGatewayOptions(parseCliOptions(['node',...args])))
})
