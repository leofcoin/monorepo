import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { createChainIdentity } from '@leofcoin/lib/chain-identity'
import { encodePqPaymentAddress, pqAddress } from '@leofcoin/lib/pq'
import { pqApi } from '../exports/pq.js'
import HTTP from '../../endpoint-clients/exports/http.js'
import WS from '../../endpoint-clients/exports/ws.js'
import { compareCheckpoints } from '../../../scripts/compare-pq-checkpoints.js'

test('PQ HTTP and WS pin the chain, only allow public reads and reject unsigned or offline submissions', async t => {
  const genesis = JSON.parse(await readFile(new URL('../../launch-chain/pq-genesis.json', import.meta.url)))
  const { chainId } = genesis
  const key = new Uint8Array(2592).fill(5)
  let calls = 0
  const chain = {
    genesis, getChainIdentity: () => createChainIdentity('leofcoin:pq', genesis.addresses),
    state: { chain: 'loaded', sync: 'synced' }, lastBlock: { index: 0, hash: 'tip' },
    machine: { states: { chainId, lastBlock: { index: 0, hash: 'tip' }, accounts: {}, states: {}, info: {} } },
    contractVersion: address => ({ implementation: address }),
    getBlocks: () => [{ index: 0, hash: 'tip' }],
    balanceOf: address => { assert.equal(address, pqAddress(key)); return 44n },
    sendTransaction: () => { calls++; throw new Error('unexpected submission') }
  }
  await assert.rejects(pqApi(chain, 'wrong', {}), /Wrong PQ/)
  const api = await pqApi(chain, chainId, { httpPort: 0, wsPort: 0 })
  t.after(() => api.stop())
  const http = new HTTP(api.endpoints.http[0], 'pq', chainId)
  const ws = new WS(api.endpoints.ws[0], 'pq', chainId)
  await ws.init()
  t.after(() => ws.client.close())
  assert.match(http.url, /^http:\/\/127\.0\.0\.1:/)
  assert.match(ws.url, /^ws:\/\/127\.0\.0\.1:/)
  const wrong = new HTTP(http.url, 'pq', 'wrong')
  await assert.rejects(wrong.lastBlock(), /chain ID mismatch/)
  const previous = globalThis.peernet
  t.after(() => { globalThis.peernet = previous })
  globalThis.peernet = { id: 'observer', ledgerNetwork: 'leofcoin:pq', pqSessionEnabled: true, connections: {} }
  for (const client of [http, ws]) {
    assert.equal((await client.chainIdentity()).chainId, chainId)
    assert.equal((await client.getBlock(0)).hash, 'tip')
    assert.equal(await client.balanceOf(encodePqPaymentAddress(key), false), '44')
    await assert.rejects(client.balanceOf('peach', false), /Invalid PQ/)
    await assert.rejects(client.sendTransaction({}), /not ready/)
    await assert.rejects(client.checkpointStatus(), /No synced/)
    globalThis.peernet.connections.a = { connected: true }
    await assert.rejects(client.sendTransaction({}), /Signed PQ/)
    delete globalThis.peernet.connections.a
    await assert.rejects(client.accounts())
  }
  assert.equal(calls, 0)
  globalThis.peernet.connections.a = { connected: true }
  const checkpoint = await http.checkpointStatus()
  await assert.rejects(compareCheckpoints([http, ws]), /Duplicate PQ observer/)
  const compare = patch => compareCheckpoints([http, {
    chainIdentity: () => http.chainIdentity(),
    checkpointStatus: () => ({ ...checkpoint, routingId: 'other', ...patch })
  }])
  assert.equal((await compare({})).observers, 2)
  await assert.rejects(compare({ height: 1 }), /Different heights/)
  await assert.rejects(compare({ hash: 'fork' }), /mismatch: hash/)
  chain.machine.states = { ...chain.machine.states, accounts: { a: '1' } }
  await assert.rejects(compare({}), /mismatch: digest/)
})
