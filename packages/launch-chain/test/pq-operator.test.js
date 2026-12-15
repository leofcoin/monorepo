import assert from 'node:assert/strict'
import { chmod, lstat, mkdtemp, mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { initializePqWallet, loadPqWallet, loadRoutingSeed, provisionPqObserver, readBoundedFile, PQ_PROFILE_FILENAME, PQ_PASSWORD_FILENAME } from '../exports/pq-profile.js'
import { parseCliOptions } from '../exports/cli-options.js'
import { startNode } from '../exports/node.js'
import { startValidator } from '../exports/validator.js'

test('pre-aborted startup never opens or unlocks a node or validator wallet', async () => {
  const reason = new Error('operator cancelled before startup')
  const signal = AbortSignal.abort(reason)
  for (const start of [startNode, startValidator]) {
    await assert.rejects(start({ network: 'leofcoin:pq', signal }), error => error === reason)
  }
})

test('PQ defaults reject incompatible overrides before opening a node realm', async () => {
  assert.equal(parseCliOptions(['pq-wallet-init']).command, 'pq-wallet-init')
  assert.equal(parseCliOptions(['validator', '--experimental-pq-network']).experimentalPqNetwork, true)
  assert.throws(() => parseCliOptions(['node', '--experimental-pq-network', '--no-stars']), /conflicts/)
  assert.throws(() => parseCliOptions(['node', '--star', 'wss://star.example', '--no-stars']), /conflicts/)
  await assert.rejects(startNode({ network: 'leofcoin:peach', experimentalPqNetwork: true }), /requires leofcoin:pq/)
  await assert.rejects(startValidator({ network: 'leofcoin:pq', genesisFile: '/missing', experimentalPqNetwork: true }), /explicit --star/)
  assert.equal(parseCliOptions(['validator', '--genesis', '/shared/genesis.json']).genesisFile, '/shared/genesis.json')
  assert.throws(() => parseCliOptions(['node', '--genesis']), /requires a value/)
  await assert.rejects(startNode({ experimentalPqNetwork: false, stars: ['wss://star.example'] }), /OFFLINE/)
  await assert.rejects(startNode({ genesisFile: '/missing', stars: ['wss://star.example'] }), /OFFLINE/)
  await assert.rejects(startNode({ httpPort: 8080, stars: [] }), /API endpoints/)
  await assert.rejects(startNode({ network: 'leofcoin:peach', genesisFile: '/missing' }), /only supported for leofcoin:pq/)
  const { default: launch } = await import('../exports/index.js')
  await assert.rejects(launch({ mode: 'remote' }), /local node/)
  await assert.rejects(launch({ ws: [{ port: 4040 }], stars: [] }), /API endpoints/)
  const controller = new AbortController()
  controller.abort(new Error('fixture cancelled'))
  await assert.rejects(startNode({ network: 'leofcoin:pq', signal: controller.signal }), /fixture cancelled/)
})

test('a default validator never provisions a replacement identity', { skip: process.platform === 'win32' }, async t => {
  const parent = await mkdtemp(join(tmpdir(), 'pq-missing-validator-'))
  t.after(() => rm(parent, { recursive: true, force: true }))
  const root = join(parent, 'missing')
  await assert.rejects(startValidator({ root, stars: [] }), { code: 'ENOENT' })
  await assert.rejects(lstat(root), { code: 'ENOENT' })
})

test('Windows PQ profile operations fail closed until private ACLs are supported', { skip: process.platform !== 'win32' }, async () => {
  await assert.rejects(initializePqWallet(), /Windows ACL support is not implemented/)
  await assert.rejects(loadPqWallet({}), /Windows ACL support is not implemented/)
})

test('PQ operator credentials roundtrip privately without replacing profiles or inventing a missing wallet', { skip: process.platform === 'win32' }, async () => {
  const temporary = await mkdtemp(join(tmpdir(), 'pq-operator-'))
  const root = join(temporary, 'node')
  try {
    const initialized = await initializePqWallet({ root })
    const profileBefore = await readFile(initialized.profileFile, 'utf8')
    const passwordBefore = await readFile(initialized.passwordFile, 'utf8')
    assert.equal(passwordBefore.trim().length, 64)
    assert.ok(!profileBefore.includes(passwordBefore.trim()))
    assert.equal(JSON.parse(profileBefore).address, initialized.account)
    const wallet = await loadPqWallet({ root })
    assert.equal(wallet.selectedAccount, initialized.account)
    assert.equal(wallet.paymentAddress, initialized.paymentAddress)
    await assert.rejects(loadRoutingSeed(root, wallet), /chain-bound/)
    wallet.bindChainId('lfc:' + 'ab'.repeat(32))
    const seed = await loadRoutingSeed(root, wallet)
    assert.equal(seed.length, 32)
    assert.deepEqual(await loadRoutingSeed(root, wallet), seed)
    assert.notDeepEqual(await loadRoutingSeed(join(temporary, 'other'), wallet), seed)
    const keyFile = join(root, 'pq-routing.key')
    assert.equal((await lstat(keyFile)).mode & 0o777, 0o600)
    const record = await readFile(keyFile, 'utf8')
    assert.ok(!record.includes(Buffer.from(seed).toString('hex')))
    const damaged = record.slice(0, -1) + (record.endsWith('0') ? '1' : '0')
    await writeFile(keyFile, damaged)
    await assert.rejects(loadRoutingSeed(root, wallet), { name: 'OperationError' })
    assert.equal(await readFile(keyFile, 'utf8'), damaged)
    seed.fill(0)
    wallet.destroy()
    await assert.rejects(initializePqWallet({ root }), /already exists/)
    await assert.rejects(loadPqWallet({ root, password: 'a-different-test-password' }))
    assert.equal(await readFile(initialized.profileFile, 'utf8'), profileBefore)
    assert.equal(await readFile(initialized.passwordFile, 'utf8'), passwordBefore)
    if (process.platform !== 'win32') {
      assert.equal((await lstat(root)).mode & 0o777, 0o700)
      assert.equal((await lstat(initialized.profileFile)).mode & 0o777, 0o600)
      assert.equal((await lstat(initialized.passwordFile)).mode & 0o777, 0o600)
      await chmod(initialized.profileFile, 0o644)
      await assert.rejects(loadPqWallet({ root }), /accessible only/)
      await chmod(initialized.profileFile, 0o600)
    }
    await rm(initialized.passwordFile)
    await provisionPqObserver({ root })
    await assert.rejects(loadPqWallet({ root }), { code: 'ENOENT' })
    await assert.rejects(initializePqWallet({ root }), /already exists/)
    assert.equal(await readFile(initialized.profileFile, 'utf8'), profileBefore)
  } finally { await rm(temporary, { recursive: true, force: true }) }
})

test('credential reads are bounded and reject symlinks; initialization refuses existing chain data', { skip: process.platform === 'win32' }, async () => {
  const temporary = await mkdtemp(join(tmpdir(), 'pq-operator-files-'))
  try {
    const file = join(temporary, 'credential')
    await writeFile(file, 'too large', { mode: 0o600 })
    await assert.rejects(readBoundedFile(file, 2, true), /too large/)
    const alias = join(temporary, 'symlink')
    await symlink(file, alias)
    await assert.rejects(readBoundedFile(alias, 100, true), /regular file/)
    const existing = join(temporary, 'existing')
    await mkdir(existing, { mode: 0o700 })
    await writeFile(join(existing, 'chain-data'), 'preserve')
    await assert.rejects(initializePqWallet({ root: existing }), /empty dedicated root/)
    assert.equal(await readFile(join(existing, 'chain-data'), 'utf8'), 'preserve')
    await assert.rejects(lstat(join(existing, PQ_PROFILE_FILENAME)), { code: 'ENOENT' })
    await assert.rejects(lstat(join(existing, PQ_PASSWORD_FILENAME)), { code: 'ENOENT' })
    await assert.rejects(loadPqWallet({ root: join(temporary, 'absent') }), { code: 'ENOENT' })
  } finally { await rm(temporary, { recursive: true, force: true }) }
})
