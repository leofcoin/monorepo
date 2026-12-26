import assert from 'node:assert/strict'
import test from 'node:test'
import generateAccount from '@leofcoin/generate-account'
import IdentityController from '../src/controllers/identity.ts'
import { addWalletProfile, listWalletProfiles, walletProfileStore } from '../src/controllers/wallet-profiles.js'

test('independent wallets preserve the original backup, accounts and passkey and remain independently usable', async t => {
  const descriptor = Object.getOwnPropertyDescriptor(navigator, 'locks')
  const queues = new Map()
  Object.defineProperty(navigator, 'locks', { configurable: true, value: { request: (name, action) => {
    const result = (queues.get(name) ?? Promise.resolve()).then(action)
    queues.set(name, result.catch(() => {}))
    return result
  } } })
  t.after(() => {
    if (descriptor) Object.defineProperty(navigator, 'locks', descriptor)
    else delete navigator.locks
  })
  const password = 'first-wallet-test-only'
  const secondPassword = 'second-wallet-test-only'
  const network = 'leofcoin:peach'
  const first = await generateAccount(password, network)
  const second = await generateAccount(secondPassword, network)
  const data = new Map(Object.entries({
    identity: JSON.stringify(first.identity), accounts: JSON.stringify(first.accounts),
    selectedAccount: first.accounts[0][1], selectedAccountIndex: '0',
    'passkey-unlock-v1': 'existing-encrypted-passkey'
  }))
  const store = { has: async key => data.has(key), get: async key => new TextEncoder().encode(data.get(key)),
    put: async (key, value) => { data.set(key, value) }, delete: async key => { data.delete(key) } }
  const original = new Map(data)
  const controller = new IdentityController(network, first, store)
  await controller.unlock(password)
  const id = await addWalletProfile(second, 'Imported wallet', store)
  assert.equal((await listWalletProfiles(store)).wallets.length, 2)
  for (const [key, value] of original) assert.equal(data.get(key), value)
  const primary = await walletProfileStore('legacy', store)
  const imported = await walletProfileStore(id, store)
  assert.equal(await imported.has('passkey-unlock-v1'), false)
  assert.equal(new TextDecoder().decode(await primary.get('passkey-unlock-v1')), 'existing-encrypted-passkey')
  await imported.put('passkey-unlock-v1', 'second-passkey')
  await imported.put('selectedAccount', second.accounts[0][1])
  assert.equal(new TextDecoder().decode(await primary.get('selectedAccount')), first.accounts[0][1])
  const secondController = new IdentityController(network, second, imported)
  await assert.rejects(secondController.unlock(password), /Check your password/)
  await secondController.unlock(secondPassword)
  assert.equal((await (await secondController.signer(second.accounts[0][1])).sign(new Uint8Array(32))).length >= 64, true)
  // Node startup may bind the second wallet to the legacy transport keys.
  await store.put('identity', JSON.stringify(second.identity))
  await store.put('accounts', JSON.stringify(second.accounts))
  const accounts = await controller.addAccount('First wallet account')
  assert.equal(accounts.length, 2)
  assert.equal((await secondController.accounts()).length, 1)
  assert.equal((await (await controller.signer(first.accounts[0][1])).sign(new Uint8Array(32))).length >= 64, true)
  const saved = data.get('wallet-profiles-v1')
  await assert.rejects(addWalletProfile(second, 'Duplicate', store), /already saved/)
  await assert.rejects(addWalletProfile(second, '', store), /wallet name/)
  assert.equal(data.get('wallet-profiles-v1'), saved)
  assert.equal((await listWalletProfiles(store)).wallets.length, 2)
})
