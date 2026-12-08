import assert from 'node:assert/strict'
import test from 'node:test'
import { randomBytes } from 'node:crypto'
import { PqIdentity, PQ_NETWORK, createPqGenesis } from '../../exports/browser/pq.js'
import BrowserNode from '../../exports/browser/node-browser.js'
import { acquirePqBrowserStorageLease, pqBrowserPeernet } from '../../src/pq-browser-storage.ts'

test('browser-bundled PQ startup requires an exclusive storage lease before opening stores', async t => {
  const keys = ['Peernet', 'localStorage', 'navigator']
  const previous = new Map(keys.map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]))
  const entries = new Map()
  t.after(() => {
    for (const [key, descriptor] of previous) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor)
      else delete globalThis[key]
    }
  })
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: {
    getItem: key => entries.get(key) ?? null, setItem: (key, value) => entries.set(key, value)
  } })
  Object.defineProperty(globalThis, 'navigator', { configurable: true, value: {
    locks: { request: async (_key, _options, callback) => callback(null) }
  } })
  const identity = new PqIdentity(randomBytes(64))
  t.after(() => identity.destroy())
  const genesis = await createPqGenesis({ creator: identity.selectedAccount, target: '100', initial: '100',
    allocations: [{ address: identity.selectedAccount, amount: '100' }] })
  let reached = false
  globalThis.Peernet = class {
    static discoveryProtocolVersion = 3
    constructor() {
      reached = true
    }
  }
  const config = { network: PQ_NETWORK, identity, genesis, autoStart: false }
  await assert.rejects(new BrowserNode(config), /Another browser realm owns this PQ chain/)
  assert.equal(reached, false)
  assert.equal(identity.chainId, genesis.chainId)
  assert.equal(globalThis.peernet, undefined)
})

test('PQ browser storage rejects missing locks and unscoped daemon or store access', async t => {
  const chainId = `lfc:${'a'.repeat(64)}`
  await assert.rejects(acquirePqBrowserStorageLease(chainId, null), /requires Web Locks/)
  await assert.rejects(acquirePqBrowserStorageLease('invalid', null), /Invalid chain ID/)
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'LeofcoinStorage')
  t.after(() => {
    if (previous) Object.defineProperty(globalThis, 'LeofcoinStorage', previous)
    else delete globalThis.LeofcoinStorage
    delete globalThis.dataStore
  })
  const Peer = pqBrowserPeernet(chainId)
  await assert.rejects(Peer.prototype.addStore.call({ hasDaemon: true }, 'data', 'lfc', 'root'), /local daemon/)
  globalThis.dataStore = {}
  await assert.rejects(Peer.prototype.addStore.call({ hasDaemon: false }, 'data', 'lfc', 'root'), /not chain-scoped/)
  delete globalThis.dataStore
  globalThis.LeofcoinStorage = class {}
  await assert.rejects(Peer.prototype.addStore.call({ hasDaemon: false }, 'data', 'lfc', 'root'), /constructor changed/)
})
