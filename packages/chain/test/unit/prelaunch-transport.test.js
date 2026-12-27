import assert from 'node:assert/strict'
import test from 'node:test'
import Node from '../../exports/node.js'
import BrowserNode from '../../exports/browser/node-browser.js'
import Chain from '../../exports/chain.js'
import networks from '@leofcoin/networks'
import { reserveChain, reserveNode } from '../../src/pq-runtime.ts'
import { chainDiscoveryOptions, chainPeernetOptions } from '../../exports/star-namespace.js'

// Neither browser nor Node needs real wallet credentials, opens a store, or
// makes a connection to reject an unavailable production network.
test('both actual Node entry points reject mainnet before constructing Peernet', async t => {
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'Peernet')
  let construction = 0
  globalThis.Peernet = class {
    static discoveryProtocolVersion = 3
    constructor() { construction++; throw new Error('must never reach SDK') }
  }
  t.after(() => previous ? Object.defineProperty(globalThis, 'Peernet', previous) : delete globalThis.Peernet)
  for (const network of ['leofcoin:mainnet', 'leofcoin', 'leofcoin:MAINNET']) {
    const config = { network, stars:['wss://must-not-connect.invalid'], autoStart:false,
      transport:{ postQuantum:true, kind:'webtransport' } }
    await assert.rejects(new Node(config).ready, /mainnet is not launched/)
    await assert.rejects(new BrowserNode(config), /mainnet is not launched/)
  }
  assert.equal(construction, 0)
  assert.deepEqual(networks.leofcoin.mainnet.stars, [])
})

test('direct Chain constructor refuses requested mainnet and an already-scoped mainnet peer', t => {
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'peernet')
  t.after(() => previous ? Object.defineProperty(globalThis, 'peernet', previous) : delete globalThis.peernet)
  assert.throws(() => new Chain({network:'leofcoin:mainnet'}), /mainnet is not launched/)
  assert.throws(() => new Chain({networkVersion:'mainnet'}), /mainnet is not launched/)
  globalThis.peernet = {ledgerNetwork:'leofcoin:mainnet',network:'leofcoin:peach'}
  assert.throws(() => reserveChain('leofcoin:peach'), /mainnet is not launched/)
  assert.throws(() => new Chain({}), /mainnet is not launched/)
  globalThis.peernet = {ledgerNetwork:'leofcoin:peach',network:'app:mainnet'}
  assert.throws(() => new Chain({network:'leofcoin:peach'}), /mainnet is not launched/)
})

// Native transport is opt-in only for an explicitly pinned private ledger and
// should fail before SDK construction when requested on unsupported surfaces.
test('native pinned PQ mode is never a browser, public network or fallback option', async () => {
  const requested = {kind:'pq-tls',pqTls:{fixture:true}}
  await assert.rejects(new BrowserNode({network:'leofcoin:pq', transport:requested}), /Node-only/)
  await assert.rejects(new Node({network:'leofcoin:peach', stars:[], routingId:'fixed', transport:requested}).ready, /limited to the private PQ network/)
  await assert.rejects(new Node({network:'leofcoin:pq', stars:['ws://127.0.0.1:1234'], routingId:'fixed', transport:requested}).ready, /explicit empty stars/)
  await assert.rejects(new Node({network:'leofcoin:pq', stars:[], transport:requested}).ready, /fixed routing ID/)
  await assert.rejects(new Node({network:'leofcoin:pq', stars:[], routingId:'fixed', transport:{...requested,fallback:{enabled:true}}}).ready, /no fallback/)
  await assert.rejects(new Node({network:'leofcoin:peach', transport:{kind:'webrtc',pqTls:{fixture:true}}}).ready, /Explicit pq-tls/)
})

test('actual entry points refuse inactive H2 even without genesis or with a mixed classical/v1 config', async t => {
  const priorSDK=Object.getOwnPropertyDescriptor(globalThis,'Peernet')
  const priorPeer=Object.getOwnPropertyDescriptor(globalThis,'peernet')
  let constructed=0
  globalThis.Peernet=class {static discoveryProtocolVersion=3;constructor(){constructed++;throw Error('must not construct SDK')}}
  t.after(()=>{
    if(priorSDK)Object.defineProperty(globalThis,'Peernet',priorSDK);else delete globalThis.Peernet
    if(priorPeer)Object.defineProperty(globalThis,'peernet',priorPeer);else delete globalThis.peernet
  })
  const genesis={profile:'leofcoin:research:pq-hash-profile:sha3-512:ml-dsa87-pure:v1',network:'leofcoin:pq-research-h2'}
  assert.throws(()=>reserveNode({network:genesis.network}),/H2 research runtime is not activated/)
  const priorConfig=await chainDiscoveryOptions({network:'leofcoin:peach',stars:[]})
  assert.throws(()=>chainPeernetOptions({...priorConfig,genesis}),/H2 research runtime is not activated/)
  assert.throws(()=>chainPeernetOptions({...priorConfig,network:genesis.network}),/H2 research runtime is not activated/)
  for(const options of [
    {network:'leofcoin:pq-research-h2'}, {network:'Leofcoin:PQ-RESEARCH-H2'},
    {network:'app:pq-research-h2'}, {network:'leofcoin:peach',networkVersion:'pq-research-h2'},
    {network:'leofcoin:peach',genesis},{network:'leofcoin:pq',genesis}
  ]){
    const config={...options,stars:['wss://must-not-connect.invalid'],autoStart:false}
    await assert.rejects(new Node(config).ready,/H2 research runtime is not activated/)
    await assert.rejects(new BrowserNode(config),/H2 research runtime is not activated/)
    assert.throws(()=>new Chain(options),/H2 research runtime is not activated/)
  }
  globalThis.peernet={ledgerNetwork:'leofcoin:pq-research-h2',network:'app:peach'}
  assert.throws(()=>reserveChain('leofcoin:peach'),/H2 research runtime is not activated/)
  globalThis.peernet={ledgerNetwork:'leofcoin:peach',network:'app:peach'}
  assert.throws(()=>reserveChain('leofcoin:peach',{network:'leofcoin:pq'}),/PQ genesis forbidden/)
  assert.equal(constructed,0)
})

test('actual entry points refuse inactive H3 even without genesis or with a mixed classical/v1 config', async t => {
  const priorSDK=Object.getOwnPropertyDescriptor(globalThis,'Peernet')
  const priorPeer=Object.getOwnPropertyDescriptor(globalThis,'peernet')
  let constructed=0
  globalThis.Peernet=class {static discoveryProtocolVersion=3;constructor(){constructed++;throw Error('must not construct SDK')}}
  t.after(()=>{
    if(priorSDK)Object.defineProperty(globalThis,'Peernet',priorSDK);else delete globalThis.Peernet
    if(priorPeer)Object.defineProperty(globalThis,'peernet',priorPeer);else delete globalThis.peernet
  })
  const genesis={profile:'leofcoin:research:pq-h3:sha3-512:account-sha3-384:ml-dsa87-pure:v1',network:'leofcoin:pq-research-h3'}
  assert.throws(()=>reserveNode({network:genesis.network}),/H3 research runtime is not activated/)
  const priorConfig=await chainDiscoveryOptions({network:'leofcoin:peach',stars:[]})
  assert.throws(()=>chainPeernetOptions({...priorConfig,genesis}),/H3 research runtime is not activated/)
  assert.throws(()=>chainPeernetOptions({...priorConfig,network:genesis.network}),/H3 research runtime is not activated/)
  for(const options of [
    {network:'leofcoin:pq-research-h3'}, {network:'Leofcoin:PQ-RESEARCH-H3'},
    {network:'app:pq-research-h3'}, {network:'leofcoin:peach',networkVersion:'pq-research-h3'}, {network:'leofcoin:peach',networkVersion:'research-pqh3-v1'},
    {network:'leofcoin:peach',genesis},{network:'leofcoin:pq',genesis}
  ]){
    const config={...options,stars:['wss://must-not-connect.invalid'],autoStart:false}
    await assert.rejects(new Node(config).ready,/H3 research runtime is not activated/)
    await assert.rejects(new BrowserNode(config),/H3 research runtime is not activated/)
    assert.throws(()=>new Chain(options),/H3 research runtime is not activated/)
  }
  globalThis.peernet={ledgerNetwork:'leofcoin:pq-research-h3',network:'app:peach'}
  assert.throws(()=>reserveChain('leofcoin:peach'),/H3 research runtime is not activated/)
  globalThis.peernet={ledgerNetwork:'leofcoin:peach',network:'app:peach'}
  assert.throws(()=>reserveChain('leofcoin:peach',{network:'leofcoin:pq'}),/PQ genesis forbidden/)
  assert.equal(constructed,0)
})
