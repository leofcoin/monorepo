import assert from 'node:assert/strict'
import test from 'node:test'
import { PqProfileCatalog, PQ_PROFILE_CATALOG_KEY, PQ_PROFILE_CATALOG_LOCK } from '../src/controllers/pq-profile-catalog.js'

const record = (hex = 'a', index = 0) => ({ format: 'leofcoin:pq-wallet-profile', version: 1,
  network: 'leofcoin:pq', scheme: 'ML-DSA-87:v1', accountIndex: index,
  walletId: 'lfc-pq-id-v1-' + hex.repeat(64), address: 'lfc-pq1:' + hex.repeat(5184), encryptedBackup: '111111ABC' })
const status = profile => ({ state: 'unbound', walletId: profile.walletId, accountIndex: profile.accountIndex, address: profile.address })
function memory() {
  const records = new Map([['classical-wallet', 'classical fixture — must not read or write']])
  const reads = [], writes = []
  return { records, reads, writes, getItem(key) { reads.push(key); return records.get(key) ?? null },
    setItem(key, value) { writes.push(key); records.set(key, value) } }
}
function locks() {
  let tail = Promise.resolve()
  return { request(name, options, callback) {
    assert.equal(name, PQ_PROFILE_CATALOG_LOCK)
    assert.equal(options.mode, 'exclusive')
    const result = tail.then(() => callback({}))
    tail = result.catch(() => {})
    return result
  } }
}

test('catalog stores only encrypted PQ profiles under its own key, preserving distinct accounts', async () => {
  const storage = memory(), lock = locks()
  const first = new PqProfileCatalog({ storage, locks: lock }), second = new PqProfileCatalog({ storage, locks: lock })
  const a = record('a', 1), b = record('b', 2)
  assert.deepEqual(first.list(), [])
  await Promise.all([first.save(a, status(a)), second.save(b, status(b))])
  assert.equal(first.list().length, 2)
  assert.equal(second.load(a.walletId).encryptedBackup, a.encryptedBackup)
  assert.equal(first.load(b.walletId).accountIndex, 2)
  assert(!Object.hasOwn(first.list()[0], 'encryptedBackup'))
  assert(storage.reads.every(key => key === PQ_PROFILE_CATALOG_KEY))
  assert(storage.writes.every(key => key === PQ_PROFILE_CATALOG_KEY))
  assert.equal(storage.records.get('classical-wallet'), 'classical fixture — must not read or write')
  assert.equal(await first.save(a, status(a)), false)
  await assert.rejects(first.save({ ...a, encryptedBackup: '222222ABC' }, status(a)), /original was preserved/)
  assert.equal(first.load(a.walletId).encryptedBackup, a.encryptedBackup)
})

test('malformed, plaintext, classical, mismatched and unlocked-other-account records fail closed', async () => {
  const storage = memory(), lock = locks(), catalog = new PqProfileCatalog({ storage, locks: lock }), a = record()
  for (const invalid of [{ ...a, seed: 'synthetic secret' }, { ...a, password: 'synthetic secret' },
    { ...a, network: 'leofcoin:peach' }, { ...a, address: 'classical' }, { ...a, encryptedBackup: 'invalid whitespace' }])
    await assert.rejects(catalog.save(invalid, status(a)), /Invalid encrypted PQ/)
  for (const field of ['walletId', 'address', 'encryptedBackup']) {
    const withNewline = { ...a, [field]: `${a[field]}\n` }
    await assert.rejects(catalog.save(withNewline, status(withNewline)), /Invalid encrypted PQ/, `${field} must reject trailing newline`)
  }
  assert.throws(() => catalog.load(`${a.walletId}\n`), /Select a saved PQ wallet profile/)
  await assert.rejects(catalog.save(a, status(record('b'))), /currently verified/)
  await assert.rejects(catalog.save(a, { ...status(a), state: 'closed' }), /currently verified/)
  assert.equal(storage.writes.length, 0)
  storage.records.set(PQ_PROFILE_CATALOG_KEY, '{bad-json')
  assert.throws(() => catalog.list(), /nothing was cleared/)
  await assert.rejects(catalog.save(a, status(a)), /nothing was cleared/)
  assert.equal(storage.records.get(PQ_PROFILE_CATALOG_KEY), '{bad-json')
  storage.records.delete(PQ_PROFILE_CATALOG_KEY)
  await assert.rejects(new PqProfileCatalog({ storage }).save(a, status(a)), /Web Locks/)
  await assert.rejects(new PqProfileCatalog({ storage, locks: { request: async (_key, _options, callback) => callback(null) } }).save(a, status(a)), /lock was not granted/)
  assert.equal(storage.writes.length, 0)
})
