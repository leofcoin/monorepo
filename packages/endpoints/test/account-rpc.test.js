import assert from 'node:assert/strict'
import test from 'node:test'
import http from '../exports/http.js'
import ws from '../exports/ws.js'
import HttpClient from '../../endpoint-clients/exports/http.js'
import WsClient from '../../endpoint-clients/exports/ws.js'
import DirectClient from '../../endpoint-clients/exports/direct.js'

const fixture = () => {
  let selected = 'account-a', stored = 'account-a'
  const allowed = new Set(['account-a', 'account-b', 'account-c'])
  const calls = []
  const peer = {
    get selectedAccount() { return selected },
    async selectAccount(address) {
      calls.push(address)
      if (!allowed.has(address)) throw new Error('unknown identity account')
      selected = address
      if (address === 'account-c') throw new Error('fixture persistence failure')
      stored = address
    }
  }
  return { peer, calls, state: () => ({ selected, stored }) }
}
const listen = async server => {
  if (!server.listening) await new Promise(resolve => server.once('listening', resolve))
  return server.address().port
}

test('HTTP and WebSocket select through the validated active signer, not a raw wallet-store write', async t => {
  const { peer, calls, state } = fixture()
  const previous = { peernet: globalThis.peernet, walletStore: globalThis.walletStore }
  globalThis.peernet = peer
  globalThis.walletStore = { put: async () => { throw new Error('raw wallet write is forbidden in this fixture') } }
  const chain = { balances: { 'account-a': 1n, 'account-b': 0n }, createContractAddress: async () => { throw new Error('invalid contract input') } }
  const httpServer = http(chain, 0, 'peach', true), wsServer = ws(chain, 0, 'peach', true)
  t.after(() => { httpServer.close(); for (const socket of wsServer.clients) socket.terminate(); wsServer.close(); Object.assign(globalThis, previous) })
  const h = new HttpClient('http://127.0.0.1:' + await listen(httpServer), 'peach')
  const w = new WsClient('ws://127.0.0.1:' + await listen(wsServer), 'peach')
  await w.init(); t.after(() => w.client.close())
  assert.equal(await h.selectAccount('account-b'), 200)
  assert.deepEqual(state(), { selected: 'account-b', stored: 'account-b' })
  assert.equal(await w.selectedAccount(), 'account-b')
  assert.equal(await w.selectAccount('account-a'), 200)
  assert.deepEqual(state(), { selected: 'account-a', stored: 'account-a' })
  assert.equal(await h.selectedAccount(), 'account-a')
  await assert.rejects(h.selectAccount('not-owned'), /unknown identity account/)
  await assert.rejects(w.selectAccount('not-owned'), /unknown identity account/)
  await assert.rejects(w.selectAccount('account-c'), /fixture persistence failure/)
  assert.deepEqual(state(), { selected: 'account-a', stored: 'account-a' })
  assert.deepEqual(calls, ['account-b', 'account-a', 'not-owned', 'not-owned', 'account-c', 'account-a'])
  for (const client of [h, w]) {
    assert.equal(BigInt(await client.balanceOf('missing', false)), 0n)
    assert.equal(Number(await client.balanceOf('account-b', true)), 0)
    await assert.rejects(client.createContractAddress('owner', 'invalid', []), /invalid contract input/)
  }
})

test('observer endpoints return actual authorization errors for account operations', async t => {
  const { peer, calls } = fixture()
  const previous = globalThis.peernet; globalThis.peernet = peer
  const httpServer = http({}, 0, 'peach'), wsServer = ws({}, 0, 'peach')
  t.after(() => { httpServer.close(); for(const socket of wsServer.clients) socket.terminate(); wsServer.close(); globalThis.peernet = previous })
  const h = new HttpClient('http://127.0.0.1:' + await listen(httpServer), 'peach')
  const w = new WsClient('ws://127.0.0.1:' + await listen(wsServer), 'peach')
  await w.init(); t.after(() => w.client.close())
  for (const client of [h,w]) {
    await assert.rejects(client.selectAccount('account-b'))
    await assert.rejects(client.selectedAccount())
    await assert.rejects(client.accounts())
    await assert.rejects(client.participate('account-b'))
  }
  assert.deepEqual(calls, [])
})

test('direct client selects the actual owned account and has a numeric zero for a missing balance', async t => {
  const { peer, state } = fixture()
  const previous = { peernet: globalThis.peernet, walletStore: globalThis.walletStore, chain: globalThis.chain }
  Object.assign(globalThis, { peernet: peer, walletStore: { async put() { throw new Error('raw wallet write') } }, chain: { balances: {} } })
  t.after(() => Object.assign(globalThis, previous))
  const client = new DirectClient()
  await client.selectAccount('account-b')
  assert.deepEqual(state(), { selected: 'account-b', stored: 'account-b' })
  assert.equal(await client.balanceOf('missing', false), 0n)
  assert.equal(Number(await client.balanceOf('missing', true)), 0)
  await assert.rejects(client.selectAccount('not-owned'), /unknown identity account/)
  await assert.rejects(client.selectAccount('account-c'), /fixture persistence failure/)
  assert.deepEqual(state(), { selected: 'account-b', stored: 'account-b' })
})
