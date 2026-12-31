import test from 'node:test'
import assert from 'node:assert/strict'
import {parseCliOptions,validateGatewayOptions,normalizeGatewayPeerId,displayGatewayPeerId,shouldOpenGatewayCompanion} from '../exports/cli-options.js'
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

test('peer: presentation alias preserves exact canonical digest and duplicate checks',()=>{
 const alias='peer:'+a.slice('pq-peer1:'.length)
 assert.equal(normalizeGatewayPeerId(alias),a)
 assert.equal(normalizeGatewayPeerId(a),a)
 assert.equal(displayGatewayPeerId(a),alias)
 for(const bad of ['peer:','peer:'+ 'A'.repeat(128),alias+'\n',alias+'0','peer1:'+a.slice(9),'peer: '+a.slice(9)])assert.equal(normalizeGatewayPeerId(bad),undefined)
 const client=parseCliOptions(['node','--gateway-client',alias]);validateGatewayOptions(client);assert.equal(client.gatewayClient,a)
 const exit=parseCliOptions(['node','--gateway-exit','--gateway-allow',alias,'--gateway-allow',b]);validateGatewayOptions(exit);assert.deepEqual(exit.gatewayAllow,[a,b])
 assert.throws(()=>validateGatewayOptions(parseCliOptions(['node','--gateway-exit','--gateway-allow',alias,'--gateway-allow',a])))
 const account=parseCliOptions(['node','--gateway-client',wallet]);validateGatewayOptions(account);assert.equal(account.gatewayClient,wallet)
})

test('automatic companion opener is explicit, interactive and desktop only',()=>{
 const ui=parseCliOptions(['node','--gateway-ui'])
 assert(shouldOpenGatewayCompanion(ui,'darwin',true,true,true))
 assert(shouldOpenGatewayCompanion(ui,'linux',true,true,true))
 for(const args of [[ui,'linux',true,true,false],[ui,'darwin',false,true,true],[ui,'darwin',true,false,true],[ui,'win32',true,true,true],
  [parseCliOptions(['node','--gateway-ui','--no-shell']),'darwin',true,true,true],[parseCliOptions(['node','--gateway']),'darwin',true,true,true],[parseCliOptions(['node','--gateway-ui','--gateway-exit']),'darwin',true,true,true]])
  assert(!shouldOpenGatewayCompanion(...args))
})
