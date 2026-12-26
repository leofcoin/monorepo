import assert from 'node:assert/strict'
import test from 'node:test'
import Node from '../../exports/node.js'
import BrowserNode from '../../exports/browser/node-browser.js'
import Chain from '../../exports/chain.js'
import networks from '@leofcoin/networks'
import { reserveChain } from '../../src/pq-runtime.ts'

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
