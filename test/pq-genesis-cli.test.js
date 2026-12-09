import assert from 'node:assert/strict'
import test from 'node:test'
import { execFile } from 'node:child_process'
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { fileURLToPath } from 'node:url'
import { encodePqPaymentAddress, PqIdentity, pqPublicKey } from '@leofcoin/lib/pq'
import { validatePqGenesis } from '@leofcoin/lib/pq-genesis'

const run = promisify(execFile)
const script = fileURLToPath(new URL('../scripts/create-pq-genesis.js', import.meta.url))

test('builds a reproducible validated PQ genesis using only explicit public configuration', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'leofcoin-pq-genesis-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const identity = new PqIdentity(new Uint8Array(64).fill(42))
  t.after(() => identity.destroy())
  const address = encodePqPaymentAddress(pqPublicKey(identity.selectedAccount))
  const input = { creator: address, target: '1000', initial: '100',
    allocations: [{ address, amount: '100' }], dexFactory: false }
  const path = join(dir, 'public-config.json')
  const write = value => writeFile(path, JSON.stringify(value))
  const invoke = () => run(process.execPath, [script, path], { cwd: dir, maxBuffer: 4 * 1024 * 1024 })
  await write(input)
  const before = await readFile(path, 'utf8')
  const first = await invoke()
  const second = await invoke()
  assert.equal(first.stdout, second.stdout)
  assert.equal((await validatePqGenesis(JSON.parse(first.stdout))).chainId, JSON.parse(first.stdout).chainId)
  assert.equal(await readFile(path, 'utf8'), before)
  assert.deepEqual(await readdir(dir), ['public-config.json'])

  await write({ ...input, dexFactory: true })
  assert.notEqual(JSON.parse((await invoke()).stdout).chainId, JSON.parse(first.stdout).chainId)
  await write({ ...input, privateKey: 'must-not-be-used' })
  await assert.rejects(invoke(), /Never include secrets/)
  await write({ ...input, allocations: [{ ...input.allocations[0], password: 'must-not-be-used' }] })
  await assert.rejects(invoke(), /Never include secrets/)
  await write({ ...input, dexFactory: undefined })
  await assert.rejects(invoke(), /Invalid PQ genesis configuration fields/)
  await write({ ...input, initial: '101' })
  await assert.rejects(invoke(), /allocate its initial supply/)
  await write({ ...input, creator: identity.selectedAccount })
  await assert.rejects(invoke(), /Invalid PQ payment address/)
  await writeFile(path, ' '.repeat(1024 * 1024 + 1))
  await assert.rejects(invoke(), /exceeds 1 MiB/)
  await writeFile(path, 'not-json-secret')
  await assert.rejects(invoke(), error => /must be valid JSON/.test(error.stderr) && !error.stderr.includes('not-json-secret'))
})
