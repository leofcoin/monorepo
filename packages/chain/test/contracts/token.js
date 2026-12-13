import { test } from 'node:test'
import assert from 'node:assert/strict'
import Token from '../../../standards/exports/token.js'

test('token metadata and balance snapshots are not writable state', () => {
  const token = new Token('token', 'TKN', 18, {
    creator: 'owner', roles: { OWNER: ['owner'], MINT: [], BURN: [] },
    balances: {}, approvals: {}, holders: 0n, totalSupply: 0n
  })
  assert.throws(() => { token.holders = 5 }, TypeError)
  assert.throws(() => { token.symbol = 'TTT' }, TypeError)
  token.balances[0] = 100
  assert.equal(token.symbol, 'TKN')
  assert.deepEqual(token.balances, {})
  assert.equal(token.holders, 0n)
})
