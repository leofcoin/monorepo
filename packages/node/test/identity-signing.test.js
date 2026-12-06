import assert from 'node:assert/strict'
import test from 'node:test'
import generateAccount from '@leofcoin/generate-account'
import { PqWallet, PQ_NETWORK, PQ_SCHEME } from '@leofcoin/multi-wallet'
import MultiWallet from '@leofcoin/multi-wallet-legacy'
import base58 from '@vandeurenglenn/base58'
import { createTransactionHash, signTransaction } from '@leofcoin/lib'
import IdentityController from '../src/controllers/identity.ts'

test('signs with the selected derived account and restores the encrypted backup', async () => {
  const password = 'local-test-only-password'
  const wallet = await generateAccount(password, 'leofcoin:peach')
  globalThis.walletStore = { get: async () => new TextEncoder().encode(JSON.stringify(wallet.accounts)) }
  const controller = new IdentityController('leofcoin:peach', wallet)
  await controller.unlock(password)
  const from = wallet.accounts[0][1]
  const raw = { from, to: from, method: 'transfer', params: [from, '1'], nonce: 1, timestamp: Date.now() }
  const signed = await signTransaction(raw, await controller.signer(from))
  const verifier = new MultiWallet('leofcoin:peach')
  await verifier.fromAddress(from, null, 'leofcoin:peach')
  assert.equal(await verifier.verify(base58.decode(signed.signature), await createTransactionHash(signed)), true)
  await assert.rejects(controller.signer('unknown'), /does not belong/)
  const backup = await controller.export(password)
  const restored = await new IdentityController('leofcoin:peach').import(password, backup)
  assert.equal(await (await restored.account(1).external(1)).address, from)
  await assert.rejects(controller.unlock('wrong-test-password'), /Check your password/)
  await assert.rejects(controller.signer(from), /Unlock your wallet/)
})

test('restores the same encrypted wallet address for Mainnet and Peach', async () => {
  const password = 'local-network-switch-test-only'
  const wallet = await generateAccount(password, 'leofcoin:peach')
  globalThis.walletStore = { get: async () => new TextEncoder().encode(JSON.stringify(wallet.accounts)) }
  const peach = new IdentityController('leofcoin:peach', wallet)
  await peach.unlock(password)
  const backup = await peach.export(password)
  const mainnet = await new IdentityController('leofcoin:mainnet').import(password, backup)
  assert.equal(await (await mainnet.account(1).external(1)).address, wallet.accounts[0][1])
})

test('imports and unlocks a post-quantum wallet profile', async () => {
  const password = 'local-pq-profile-test-password'
  const wallet = new PqWallet(7)
  await wallet.generate()
  const profile = {
    format: 'leofcoin:pq-wallet-profile',
    version: 1,
    network: PQ_NETWORK,
    scheme: PQ_SCHEME,
    accountIndex: wallet.accountIndex,
    walletId: wallet.id,
    address: wallet.selectedAccount,
    encryptedBackup: await wallet.export(password)
  }
  const controller = new IdentityController(PQ_NETWORK, { identity: profile })
  await controller.unlock(password)

  const exported = JSON.parse(await controller.export(password))
  assert.equal(exported.walletId, profile.walletId)
  assert.equal(exported.address, profile.address)
  assert.equal(exported.accountIndex, profile.accountIndex)
  await assert.rejects(
    (await controller.signer(profile.address)).sign(new Uint8Array(32)),
    /validated chain binding/
  )

  const imported = await new IdentityController(PQ_NETWORK).import(password, JSON.stringify(profile))
  assert.equal(imported.id, profile.walletId)
  assert.equal(imported.selectedAccount, profile.address)

  const wrongPassword = new IdentityController(PQ_NETWORK, { identity: profile })
  await assert.rejects(wrongPassword.unlock('incorrect-test-password'), /Check your password/)
  const mismatchedProfile = {
    ...profile,
    walletId: `${profile.walletId.slice(0, -1)}${profile.walletId.endsWith('0') ? '1' : '0'}`
  }
  await assert.rejects(
    new IdentityController(PQ_NETWORK).import(password, JSON.stringify(mismatchedProfile)),
    /does not match its profile/
  )
})
