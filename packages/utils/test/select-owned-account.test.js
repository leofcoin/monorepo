import test from 'node:test'
import assert from 'node:assert/strict'
import { selectOwnedAccount } from '../exports/utils.js'

test('concurrent account selections serialize native signer storage and errors do not poison the queue', async () => {
  let selected = 'a', stored = 'a', release, writes = []
  const gate = new Promise(resolve => { release = resolve })
  const peer = { get selectedAccount() { return selected }, async selectAccount(address) {
    writes.push(address)
    if (address === 'unknown') throw new Error('unknown account')
    selected = address
    if (address === 'b') await gate
    stored = address
  } }
  const first = selectOwnedAccount(peer, 'b')
  const bad = selectOwnedAccount(peer, 'unknown')
  const rejected = assert.rejects(bad, /unknown account/)
  const last = selectOwnedAccount(peer, 'c')
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(writes, ['b'])
  release()
  assert.equal(await first, 'b')
  await rejected
  assert.equal(await last, 'c')
  assert.deepEqual(writes, ['b', 'unknown', 'c'])
  assert.equal(selected, stored)
  assert.equal(selected, 'c')
})

test('failed restoration never reports account selection success', async () => {
  let selected = 'a'
  const peer = { get selectedAccount() { return selected }, async selectAccount(address) {
    selected = address
    throw new Error('storage offline')
  } }
  await assert.rejects(selectOwnedAccount(peer, 'b'), /could not be durably restored/)
  assert.equal(peer.selectedAccount, 'a')
})

test('browser export resolves the same functions as the standard entry', async () => {
  const browser = await import('@leofcoin/utils/browser')
  assert.equal(browser.selectOwnedAccount, selectOwnedAccount)
  assert.equal(browser.formatUnits(0n), '0.0')
})
