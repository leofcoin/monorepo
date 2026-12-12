import assert from 'node:assert/strict'
import test from 'node:test'
import { randomBytes } from 'node:crypto'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { chainDiscoveryOptions, disablePqPeerTransport } from '../../exports/star-namespace.js'
import { disablePqPeerTransport as disableBrowserPqPeerTransport } from '../../exports/browser/star-namespace.js'
import BrowserNode from '../../exports/browser/node-browser.js'
import Node from '../../exports/node.js'
import { PqIdentity as BrowserIdentity, createPqGenesis as createBrowserGenesis } from '../../exports/browser/pq.js'
import ConnectionMonitor from '../../exports/connection-monitor.js'
import { PQ_NETWORK, PqIdentity } from '@leofcoin/lib/pq'
import { createPqGenesis } from '@leofcoin/lib/pq-genesis'

test('PQ discovery refuses local and remote stars and transport overrides', async () => {
  const identity = new PqIdentity(randomBytes(64))
  try {
    const genesis = await createPqGenesis({ creator: identity.selectedAccount, target: '100', initial: '100',
      allocations: [{ address: identity.selectedAccount, amount: '100' }] })
    const config = { network: PQ_NETWORK, genesis }
    await assert.rejects(new Node({ ...config, identity, stars: ['wss://star.example'], pqSession: {} }).ready,
      /live local SPQ session/)
    await assert.rejects(chainDiscoveryOptions({ ...config, security: { mode: 'required-pq' } }), /raw security/)
    await assert.rejects(chainDiscoveryOptions({ ...config, pqSession: {}, stars: ['ws://star.example'] }), /wss:/)
    await assert.rejects(chainDiscoveryOptions({ ...config, pqSession: {}, routingId: 'other' }), /routing identity/)
    await assert.rejects(chainDiscoveryOptions({ network: 'leofcoin:peach', pqSession: {} }), /requires leofcoin:pq/)
    assert.deepEqual((await chainDiscoveryOptions(config)).stars, [])
    for (const stars of [['wss://star.leofcoin.org'], ['ws://127.0.0.1:1234'], ['ws://localhost:1234'],
      ['ws://[::1]:1234'], null, '']) {
      await assert.rejects(chainDiscoveryOptions({ ...config, stars }), /transport is disabled/)
    }
    for (const transport of [{ kind: 'webtransport' }, { fallback: { enabled: true } }, {}]) {
      await assert.rejects(chainDiscoveryOptions({ ...config, transport }), /transport is disabled/)
    }
    await assert.rejects(chainDiscoveryOptions({ ...config, autoStart: true }), /transport is disabled/)
  } finally { identity.destroy() }
})

test('PQ discovery validates a single options snapshot across asynchronous genesis validation', async () => {
  const identity = new PqIdentity(randomBytes(64))
  try {
    const genesis = await createPqGenesis({ creator: identity.selectedAccount, target: '100', initial: '100',
      allocations: [{ address: identity.selectedAccount, amount: '100' }] })
    const config = { network: PQ_NETWORK, genesis }
    const invalidTransport = { ...config, transport: { kind: 'webtransport' } }
    const transportResult = chainDiscoveryOptions(invalidTransport)
    delete invalidTransport.transport
    await assert.rejects(transportResult, /transport is disabled/)

    const invalidStars = { ...config, stars: ['ws://localhost:1234'] }
    const starsResult = chainDiscoveryOptions(invalidStars)
    invalidStars.stars.length = 0
    await assert.rejects(starsResult, /transport is disabled/)

    const validStars = []
    const validResult = chainDiscoveryOptions({ ...config, stars: validStars })
    validStars.push('ws://localhost:1234')
    const result = await validResult
    assert.deepEqual(result.stars, [])
    assert.ok(Object.isFrozen(result.stars))
    assert.equal(result.transport, undefined)

    const invalidAlias = { ...config, protocol: 'files' }
    const aliasResult = chainDiscoveryOptions(invalidAlias)
    delete invalidAlias.protocol
    await assert.rejects(aliasResult, /network and protocolVersion/)
  } finally { identity.destroy() }
})

test('browser launcher rejects loopback discovery before creating Peernet', async () => {
  const previous = globalThis.Peernet
  const identity = new BrowserIdentity(randomBytes(64))
  try {
    const genesis = await createBrowserGenesis({ creator: identity.selectedAccount, target: '100', initial: '100',
      allocations: [{ address: identity.selectedAccount, amount: '100' }] })
    let constructed = false
    globalThis.Peernet = class {
      static discoveryProtocolVersion = 3
      constructor() { constructed = true }
    }
    await assert.rejects(new BrowserNode({ network: PQ_NETWORK, identity, genesis,
      stars: ['ws://localhost:1234'] }), /transport is disabled/)
    assert.equal(constructed, false)
  } finally {
    identity.destroy()
    if (previous === undefined) delete globalThis.Peernet
    else globalThis.Peernet = previous
  }
})

test('Node and browser guards reject all transport starts without affecting classical peers', async () => {
  for (const disable of [disablePqPeerTransport, disableBrowserPqPeerTransport]) {
    let calls = 0
    const peer = { async start() { calls++ } }
    disable(peer, { network: 'leofcoin:peach' })
    await peer.start()
    assert.equal(calls, 1)
    disable(peer, { network: PQ_NETWORK })
    await assert.rejects(peer.start(), /PQ peer transport is disabled/)
    await assert.rejects(peer.start(), /PQ peer transport is disabled/)
    assert.throws(() => { peer.start = async () => {} }, TypeError)
    assert.equal(calls, 1)
  }
})

test('PQ connection monitor does not register reconnect or internet-probe timers', () => {
  const previous = globalThis.peernet
  try {
    globalThis.peernet = { ledgerNetwork: PQ_NETWORK }
    const monitor = new ConnectionMonitor()
    monitor.start('0.9.0')
    assert.equal(monitor.isMonitoring, false)
  } finally {
    if (previous === undefined) delete globalThis.peernet
    else globalThis.peernet = previous
  }
})

test('real PQ node refuses transport start even if its star list is replaced', { timeout: 30000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'pq-transport-'))
  try {
    const { stdout } = await promisify(execFile)(process.execPath, ['test/pq-transport-smoke.js', root], {
      cwd: new URL('../..', import.meta.url), timeout: 20000, maxBuffer: 1024 * 1024
    })
    assert.match(stdout, /PQ_TRANSPORT_DISABLED/)
  } finally { await rm(root, { recursive: true, force: true }) }
})

test('Node uses the SDK checked before asynchronous discovery', { timeout: 30000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'pq-transport-sdk-'))
  try {
    const { stdout } = await promisify(execFile)(process.execPath, ['test/pq-transport-smoke.js', root, 'sdk-race'], {
      cwd: new URL('../..', import.meta.url), timeout: 20000, maxBuffer: 1024 * 1024
    })
    assert.match(stdout, /PQ_CHECKED_SDK/)
  } finally { await rm(root, { recursive: true, force: true }) }
})

test('browser node uses the SDK checked before asynchronous discovery', async () => {
  const keys = ['Peernet', 'localStorage', 'navigator']
  const previous = new Map(keys.map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]))
  try {
    const entries = new Map()
    Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: {
      getItem: key => entries.get(key) ?? null, setItem: (key, value) => entries.set(key, value)
    } })
    Object.defineProperty(globalThis, 'navigator', { configurable: true, value: {
      locks: { request: async (_key, _options, callback) => callback() }
    } })
    globalThis.Peernet = class {
      static discoveryProtocolVersion = 3
      constructor() { throw new Error('checked browser SDK') }
    }
    const node = new BrowserNode({ network: 'leofcoin:peach' })
    globalThis.Peernet = class {
      static discoveryProtocolVersion = 2
      constructor() { throw new Error('replacement browser SDK') }
    }
    await assert.rejects(node, /checked browser SDK/)
  } finally {
    for (const [key, descriptor] of previous) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor)
      else delete globalThis[key]
    }
  }
})
