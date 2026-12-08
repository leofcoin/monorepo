import assert from 'node:assert/strict'
import test from 'node:test'
import generateAccount from '@leofcoin/generate-account'
import { PqWallet, PQ_NETWORK, PQ_SCHEME } from '@leofcoin/pq-wallet'
import MultiWallet from '@leofcoin/multi-wallet-legacy'
import base58 from '@vandeurenglenn/base58'
import Identity from '@leofcoin/peernet/identity'
import { createTransactionHash, signTransaction } from '@leofcoin/lib'
import { PqIdentity, verifyPqDigest } from '@leofcoin/lib/pq'
import IdentityController from '../src/controllers/identity.ts'

const createStore = (entries = {}) => {
  const data = new Map(Object.entries(entries))
  return {
    has: async key => data.has(key),
    get: async key => new TextEncoder().encode(data.get(key)),
    put: async (key, value) => data.set(key, value)
  }
}

const createLocks = () => {
  let pending = Promise.resolve()
  return { request: (_name, callback) => {
    const result = pending.then(callback)
    pending = result.catch(() => {})
    return result
  } }
}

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

  const importedController = new IdentityController(PQ_NETWORK)
  const imported = await importedController.import(password, JSON.stringify(profile))
  assert.equal(imported.id, profile.walletId)
  assert.equal(imported.selectedAccount, profile.address)
  imported.bindChainId(`lfc:${'12'.repeat(32)}`)
  const signer = await importedController.signer(profile.address)
  const digest = new Uint8Array(32).fill(42)
  assert.equal(await imported.verify(await signer.sign(digest), digest), true)
  await assert.rejects(signer.sign(new Uint8Array(33)), /32-byte digest/)
  const replacement = new PqWallet(8)
  await replacement.generate()
  const active = await importedController.importProfile(password, {
    ...profile,
    accountIndex: replacement.accountIndex,
    walletId: replacement.id,
    address: replacement.selectedAccount,
    encryptedBackup: await replacement.export(password)
  })
  await assert.rejects(signer.sign(digest), /Wallet changed/)
  assert.equal(imported.locked, true)
  await assert.rejects(imported.sign(digest), /live private key/)
  await assert.rejects(importedController.unlock('incorrect-test-password'), /Check your password/)
  assert.equal(active.locked, true)
  replacement.destroy()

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

test('workspace wallet v8 signs and recovers chain-bound PQ identity and beacon keys', async () => {
  const password = 'workspace-pq-recovery-test-password'
  const seed = new Uint8Array(64).fill(17)
  const original = PqWallet.fromSeed(seed, 7)
  const expected = new PqIdentity(seed, PQ_NETWORK, 7)
  const controller = new IdentityController(PQ_NETWORK)
  let restored
  try {
    const profile = {
      format: 'leofcoin:pq-wallet-profile', version: 1, network: PQ_NETWORK, scheme: PQ_SCHEME,
      accountIndex: original.accountIndex, walletId: original.id, address: original.selectedAccount,
      encryptedBackup: await original.export(password)
    }
    restored = await controller.importProfile(password, profile)
    const chainId = `lfc:${'12'.repeat(32)}`
    restored.bindChainId(chainId)
    expected.bindChainId(chainId)
    const digest = new Uint8Array(32).fill(42)
    const signature = await (await controller.signer(profile.address)).sign(digest)
    assert.equal(verifyPqDigest(profile.address, signature, digest, chainId), true)
    assert.equal(verifyPqDigest(profile.address, signature, digest, `lfc:${'34'.repeat(32)}`), false)
    assert.deepEqual(restored.deriveBeaconStorageKey(), expected.deriveBeaconStorageKey())
  } finally {
    restored?.destroy()
    original.destroy()
    expected.destroy()
    seed.fill(0)
  }
})

test('a slower PQ profile import cannot replace a newer wallet', async () => {
  const password = 'pq-concurrent-import-password'
  const first = new PqWallet(1)
  const second = new PqWallet(2)
  const controller = new IdentityController(PQ_NETWORK)
  const profileFor = async wallet => ({
    format: 'leofcoin:pq-wallet-profile',
    version: 1,
    network: PQ_NETWORK,
    scheme: PQ_SCHEME,
    accountIndex: wallet.accountIndex,
    walletId: wallet.id,
    address: wallet.selectedAccount,
    encryptedBackup: await wallet.export(password)
  })
  try {
    await first.generate()
    await second.generate()
    const [firstProfile, secondProfile] = await Promise.all([profileFor(first), profileFor(second)])
    const stale = controller.importProfile(password, firstProfile)
    const current = controller.importProfile(password, secondProfile)
    await assert.rejects(stale, /Wallet changed/)
    const imported = await current
    assert.equal(imported.selectedAccount, second.selectedAccount)
    await assert.rejects(controller.signer(first.selectedAccount), /does not belong/)
    const pendingSigner = await controller.signer(second.selectedAccount)
    const staleUnlock = controller.unlock(password)
    const staleSignature = pendingSigner.sign(new Uint8Array(32))
    const newest = controller.importProfile(password, firstProfile)
    await assert.rejects(staleSignature, /Wallet changed/)
    await assert.rejects(staleUnlock, /Wallet changed/)
    const latest = await newest
    assert.equal(latest.selectedAccount, first.selectedAccount)
    assert.equal(imported.locked, true)
    latest.destroy()
  } finally {
    first.destroy()
    second.destroy()
  }
})

test('additional accounts persist, sign, reload in Peernet, and can be restored in order', async () => {
  const password = 'additional-account-test-password'
  const network = 'leofcoin:peach'
  const wallet = await generateAccount(password, network)
  globalThis.walletStore = createStore({
    identity: JSON.stringify(wallet.identity),
    accounts: JSON.stringify(wallet.accounts),
    'selected-account': wallet.accounts[0][1]
  })
  globalThis.accountStore = createStore({ public: JSON.stringify({ walletId: wallet.identity.walletId }) })
  const controller = new IdentityController(network, wallet)
  await controller.unlock(password)
  const locks = createLocks()
  const [, accounts] = await Promise.all([
    controller.addAccount('Second', locks),
    controller.addAccount('Third', locks)
  ])
  assert.equal(accounts.length, 3)
  assert.equal(new Set(accounts.map(account => account[1])).size, 3)

  const peernetIdentity = new Identity(network)
  await peernetIdentity.load(password)
  for (const [, address] of accounts) {
    const raw = { from: address, to: address, method: 'transfer', params: [address, '1'], nonce: 1, timestamp: 1 }
    const signed = await signTransaction(raw, await controller.signer(address))
    const verifier = new MultiWallet(network)
    await verifier.fromAddress(address, null, network)
    assert.equal(await verifier.verify(base58.decode(signed.signature), await createTransactionHash(signed)), true)
    await peernetIdentity.selectAccount(address)
  }

  const backup = await controller.export(password)
  const restored = await new IdentityController(network).import(password, backup)
  for (const [index, [, external, internal]] of accounts.entries()) {
    assert.equal(await (await restored.account(index + 1).external(1)).address, external)
    assert.equal(await (await restored.account(index + 1).internal(1)).address, internal)
  }
})

test('adding accounts rejects locked, mismatched and unprotected storage without writing', async () => {
  const password = 'account-rejection-test-password'
  const wallet = await generateAccount(password, 'leofcoin:peach')
  const store = createStore({ accounts: JSON.stringify(wallet.accounts) })
  globalThis.walletStore = store
  const controller = new IdentityController('leofcoin:peach', wallet)
  await assert.rejects(controller.addAccount('Second', createLocks()), /Unlock/)
  await controller.unlock(password)
  await assert.rejects(controller.addAccount(' ', createLocks()), /account name/)
  await assert.rejects(controller.addAccount('Second', {}), /locking/)
  const other = await generateAccount(password, 'leofcoin:peach')
  await store.put('accounts', JSON.stringify(other.accounts))
  await assert.rejects(controller.addAccount('Second', createLocks()), /do not match/)
  assert.deepEqual(await controller.accounts(), other.accounts)
})

test('additional accounts follow the legacy derivation scheme', async () => {
  const password = 'legacy-account-test-password'
  const network = 'leofcoin:peach'
  const wallet = await generateAccount(password, network)
  const controller = new IdentityController(network, wallet)
  await controller.unlock(password)
  const backup = await controller.export(password)
  const restored = await new IdentityController(network).import(password, backup)
  const first = restored.account(0)
  const legacy = [['First', await (await first.external(0)).address, await (await first.internal(0)).address]]
  globalThis.walletStore = createStore({ accounts: JSON.stringify(legacy) })
  const accounts = await controller.addAccount('Second', createLocks())
  assert.equal(accounts[1][1], await (await restored.account(1).external(0)).address)
  assert.equal(accounts[1][2], await (await restored.account(1).internal(0)).address)
})
