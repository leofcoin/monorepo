import assert from 'node:assert/strict'
import test from 'node:test'
import { createHash } from 'node:crypto'

import { bls12_381 as bls } from '@noble/curves/bls12-381.js'
import { toBase58 } from '@vandeurenglenn/typed-array-utils'

import {
  BeaconLifecycle,
  clearBeaconEpochStorage,
  loadPrivateBeaconEpoch,
  loadPublicBeaconEpoch,
  persistPrivateBeaconEpoch,
  persistPublicBeaconEpoch,
  restoreBeaconLifecycle
} from '../../exports/beacon-lifecycle.js'
import { beaconEpochDigest } from '../../exports/beacon-epoch.js'
import { PqIdentity, PQ_NETWORK } from '@leofcoin/lib/pq'

class MemoryStore {
  data = new Map()
  async put(key, value) {
    this.data.set(key, value)
  }
  async get(key) {
    return this.data.get(key)
  }
  async has(key) {
    return this.data.has(key)
  }
  async keys() {
    return [...this.data.keys()]
  }
  async delete(key) {
    return this.data.delete(key)
  }
}

const validators = ['a', 'b', 'c', 'd']
const config = (epoch) => ({
  epoch,
  threshold: 3,
  validators,
  dealers: validators.map((validator, index) => ({
    validator,
    commitments: [2, 3, 5].map((offset) => toBase58(bls.G1.Point.BASE.multiply(BigInt(index * 10 + offset)).toBytes(true)))
  }))
})
const active = (epoch) => {
  const value = config(epoch)
  const configDigest = beaconEpochDigest(value)
  return {
    config: value,
    certificate: validators.slice(0, 3).map((from) => ({ epoch, configDigest, from, signature: `sig-${from}` }))
  }
}
const signer = (tag) => async (input) => {
  const output = new Uint8Array(64).fill(tag)
  output.set(input.subarray(0, 16), 0)
  return output
}

test('starts ceremonies one epoch ahead and retains the active key after a failed successor', () => {
  const lifecycle = new BeaconLifecycle(10)
  assert.equal(lifecycle.ceremonyEpoch(4), 1n)
  lifecycle.stage(active(1n))
  assert.equal(lifecycle.advance(9), undefined)
  assert.equal(lifecycle.advance(10).config.epoch, 1n)
  assert.equal(lifecycle.advance(20).config.epoch, 1n)
  lifecycle.stage(active(3n))
  assert.equal(lifecycle.advance(30).config.epoch, 3n)
})

test('a PQ-scoped lifecycle refuses classical staging and restoration', () => {
  const lifecycle = new BeaconLifecycle(10, PQ_NETWORK)
  assert.throws(() => lifecycle.stage(active(1n)), /post-quantum beacon/)
  assert.throws(() => lifecycle.restore(active(1n)), /post-quantum beacon/)
  assert.equal(lifecycle.advance(10), undefined)
  assert.equal(lifecycle.active, undefined)
})

test('staged and restored epochs are isolated from caller mutations', () => {
  const lifecycle = new BeaconLifecycle(10, 'leofcoin')
  const candidate = active(1n)
  lifecycle.stage(candidate)
  candidate.config.validators = [...candidate.config.validators]
  candidate.config.validators[0] = 'foreign'
  candidate.config.dealers[0].commitments[0] = 'foreign'
  candidate.certificate[0].signature = 'tampered'
  const activated = lifecycle.advance(10)
  assert.equal(activated.config.validators[0], 'a')
  assert.notEqual(activated.config.dealers[0].commitments[0], 'foreign')
  assert.equal(activated.certificate[0].signature, 'sig-a')
  activated.config.validators[0] = 'foreign'
  activated.config.dealers[0].commitments[0] = 'foreign'
  activated.certificate[0].signature = 'tampered'
  assert.equal(lifecycle.active.config.validators[0], 'a')
  assert.notEqual(lifecycle.active.config.dealers[0].commitments[0], 'foreign')
  assert.equal(lifecycle.active.certificate[0].signature, 'sig-a')

  const restored = active(2n)
  lifecycle.restore(restored)
  restored.certificate[0].signature = 'tampered'
  lifecycle.active.config.validators[0] = 'foreign'
  assert.equal(lifecycle.active.config.validators[0], 'a')
  assert.equal(lifecycle.active.certificate[0].signature, 'sig-a')
})

test('persists public certificates and identity-sealed private shares across restart', async () => {
  const publicStore = new MemoryStore()
  const privateStore = new MemoryStore()
  await persistPublicBeaconEpoch(publicStore, 'leofcoin', active(2n))
  await persistPrivateBeaconEpoch(
    privateStore,
    'leofcoin',
    'validator-a',
    { epoch: 2n, secretShare: '123', encryptionPrivateKey: '456' },
    signer(7),
    () => new Uint8Array(12).fill(9)
  )
  assert.equal((await loadPublicBeaconEpoch(publicStore, 'leofcoin', 2n)).config.epoch, 2n)
  assert.deepEqual(await loadPrivateBeaconEpoch(privateStore, 'leofcoin', 'validator-a', 2n, signer(7)), {
    epoch: 2n,
    secretShare: '123',
    encryptionPrivateKey: '456'
  })
  await assert.rejects(() => loadPrivateBeaconEpoch(privateStore, 'leofcoin', 'validator-b', 2n, signer(8)))
})

test('refuses to write unrecoverable PQ beacon shares with randomized signatures', async () => {
  const store = new MemoryStore()
  const identity = new PqIdentity(new Uint8Array(64).fill(42))
  identity.bindChainId(`lfc:${'12'.repeat(32)}`)
  try {
    await assert.rejects(persistPrivateBeaconEpoch(store, PQ_NETWORK, identity.selectedAccount,
      { epoch: 2n, secretShare: '123', encryptionPrivateKey: '456' },
      digest => identity.sign(digest)), /dedicated recoverable key/)
    assert.deepEqual(await store.keys(), [])
  } finally { identity.destroy() }
})

test('PQ beacon shares recover with a dedicated chain-bound identity key', async () => {
  const store = new MemoryStore()
  const publicStore = new MemoryStore()
  const seed = new Uint8Array(64).fill(42)
  const first = new PqIdentity(seed), restored = new PqIdentity(seed), wrongChain = new PqIdentity(seed)
  const chainId = `lfc:${'12'.repeat(32)}`
  first.bindChainId(chainId); restored.bindChainId(chainId)
  wrongChain.bindChainId(`lfc:${'34'.repeat(32)}`)
  const record = { epoch: 2n, secretShare: '123', encryptionPrivateKey: '456' }
  try {
    const vector = first.deriveBeaconStorageKey()
    assert.equal(createHash('sha256').update(vector).digest('hex'),
      '6dca44c10de2932eea50ba6f712c2aed7b8012c549152d0c2334bfa08436232a')
    vector.fill(0)
    await persistPrivateBeaconEpoch(store, PQ_NETWORK, first.selectedAccount, record, first)
    await assert.rejects(persistPublicBeaconEpoch(publicStore, PQ_NETWORK, active(2n)), /Invalid chain ID/)
    await assert.rejects(persistPublicBeaconEpoch(publicStore, PQ_NETWORK, active(2n), chainId), /verified certificates/)
    await assert.rejects(loadPublicBeaconEpoch(publicStore, PQ_NETWORK, 2n, chainId), /verified certificates/)
    const key = `beacon/private/${PQ_NETWORK}/${chainId}/2`
    const saved = new TextDecoder().decode(await store.get(key))
    assert.equal(saved.includes('secretShare'), false)
    assert.equal(saved.includes('encryptionPrivateKey'), false)
    assert.equal(JSON.parse(saved).version, 2)
    first.destroy()
    assert.deepEqual(await loadPrivateBeaconEpoch(store, PQ_NETWORK, restored.selectedAccount, 2n, restored), record)
    await assert.rejects(restoreBeaconLifecycle(publicStore, store, PQ_NETWORK,
      restored.selectedAccount, 25, 10, restored), /verified certificates/)
    assert.equal(await loadPrivateBeaconEpoch(store, PQ_NETWORK, wrongChain.selectedAccount, 2n, wrongChain), undefined)
    await assert.rejects(loadPrivateBeaconEpoch(store, PQ_NETWORK, 'other-validator', 2n, restored), /matching identity/)
    await persistPrivateBeaconEpoch(store, PQ_NETWORK, wrongChain.selectedAccount, record, wrongChain)
    assert.deepEqual(await loadPrivateBeaconEpoch(store, PQ_NETWORK, restored.selectedAccount, 2n, restored), record)
    await clearBeaconEpochStorage([store], PQ_NETWORK, wrongChain.chainId)
    assert.equal(await store.has(key), true)
    assert.equal(await store.has(`beacon/private/${PQ_NETWORK}/${wrongChain.chainId}/2`), false)
    await assert.rejects(clearBeaconEpochStorage([store], PQ_NETWORK), /Invalid chain ID/)
    await assert.rejects(clearBeaconEpochStorage([store], `${PQ_NETWORK}/${chainId}`), /Invalid beacon storage network/)
    await store.put(key, new TextEncoder().encode(JSON.stringify({ ...JSON.parse(saved), version: 1 })))
    await assert.rejects(loadPrivateBeaconEpoch(store, PQ_NETWORK, restored.selectedAccount, 2n, restored), /invalid sealed/)
    const tampered = JSON.parse(saved)
    tampered.ciphertext[0] ^= 1
    await store.put(key, new TextEncoder().encode(JSON.stringify(tampered)))
    await assert.rejects(loadPrivateBeaconEpoch(store, PQ_NETWORK, restored.selectedAccount, 2n, restored))
    assert.equal(await store.has(key), true)
  } finally { first.destroy(); restored.destroy(); wrongChain.destroy(); seed.fill(0) }
})

test('does not count duplicate or foreign certificate voters toward threshold', async () => {
  const store = new MemoryStore()
  const invalid = active(2n)
  invalid.certificate = [invalid.certificate[0], invalid.certificate[0], invalid.certificate[1]]
  await assert.rejects(() => persistPublicBeaconEpoch(store, 'leofcoin', invalid), /certificate/)
  const foreign = active(2n)
  foreign.certificate[2] = { ...foreign.certificate[2], from: 'foreign' }
  await assert.rejects(() => persistPublicBeaconEpoch(store, 'leofcoin', foreign), /certificate/)
})

test('fresh genesis removes only network-scoped beacon records', async () => {
  const store = new MemoryStore()
  await store.put('beacon/private/leofcoin/1', new Uint8Array([1]))
  await store.put('beacon/public/leofcoin/1', new Uint8Array([1]))
  await store.put('beacon/private/other/1', new Uint8Array([1]))
  await store.put('identity', new Uint8Array([1]))
  await clearBeaconEpochStorage([store], 'leofcoin')
  assert.deepEqual(await store.keys(), ['beacon/private/other/1', 'identity'])
})

test('restores the newest certified epoch at or below the canonical height', async () => {
  const publicStore = new MemoryStore()
  const privateStore = new MemoryStore()
  await persistPublicBeaconEpoch(publicStore, 'leofcoin', active(1n))
  await persistPublicBeaconEpoch(publicStore, 'leofcoin', active(3n))
  await persistPrivateBeaconEpoch(
    privateStore,
    'leofcoin',
    'validator-a',
    { epoch: 1n, secretShare: '123', encryptionPrivateKey: '456' },
    signer(7),
    () => new Uint8Array(12).fill(9)
  )
  const restored = await restoreBeaconLifecycle(publicStore, privateStore, 'leofcoin', 'validator-a', 25, 10, signer(7))
  assert.equal(restored.lifecycle.active.config.epoch, 1n)
  assert.equal(restored.privateEpoch.epoch, 1n)
})
