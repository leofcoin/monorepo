import assert from 'node:assert/strict'
import test from 'node:test'
import { readFile, mkdtemp, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { execFileSync, spawnSync } from 'node:child_process'
import { ml_dsa87 } from '@noble/post-quantum/ml-dsa.js'
import { pqAddress } from '@leofcoin/lib/pq'
import { createPqGenesis } from '@leofcoin/lib/pq-genesis'
import { PQ_GENESIS_PLAN_SCHEMA, MAX_PLAN_BYTES, normalizePublicPqGenesisPlan, parsePublicJson,
  readPublicJson, verifyPublicPqGenesis, verifyCompiledGenesisArtifact } from '../scripts/validate-pq-genesis.js'

const address = number => {
  const synthetic = ml_dsa87.keygen(new Uint8Array(32).fill(number))
  try { return pqAddress(synthetic.publicKey) } finally { synthetic.secretKey.fill(0) }
}
const a = address(1), b = address(2)
const plan = { schema: PQ_GENESIS_PLAN_SCHEMA, network: 'leofcoin:pq', creator: a,
  target: '1000', initial: '100', allocations: [{ address: a, amount: '70' }, { address: b, amount: '30' }], dexFactory: true }
const script = new URL('../scripts/validate-pq-genesis.js', import.meta.url)

// The only keys in this test are known synthetic fixtures, never a user's wallet.
test('public plan is deterministic across allocation order and verifies independently rebuilt exact bundle and compiled artifacts', async () => {
  const first = await verifyPublicPqGenesis(plan)
  const second = await verifyPublicPqGenesis({ ...plan, allocations: [...plan.allocations].reverse() }, structuredClone(first.bundle))
  assert.equal(first.report.chainId, second.report.chainId)
  assert.equal(first.report.planFingerprintSha512, second.report.planFingerprintSha512)
  assert.equal(first.report.bundleFingerprintSha512, second.report.bundleFingerprintSha512)
  assert.equal(second.report.suppliedBundleChecked, true)
  assert.equal(Object.keys(first.report.artifactDigests).length, 5)
  for (const artifact of Object.values(first.report.artifactDigests)) {
    assert.match(artifact.executableSha512, /^[0-9a-f]{128}$/)
    assert.match(artifact.compiledArtifactSha512, /^[0-9a-f]{128}$/)
  }
  assert.deepEqual(first.bundle, await createPqGenesis({ creator:a, target:'1000', initial:'100', allocations:plan.allocations, dexFactory:true }))
  const noDex = await verifyPublicPqGenesis({ ...plan, dexFactory:false })
  assert.equal(Object.keys(noDex.report.artifactDigests).length, 4)
  assert.notEqual(noDex.report.chainId, first.report.chainId)
})

test('non-public fields, wrong network, invalid supply, duplicates, noncanonical amounts are rejected', () => {
  for (const invalid of [
    { ...plan, seed: 'synthetic-not-a-plan-field' }, { ...plan, network: 'leofcoin:mainnet' },
    { ...plan, creator: 'classical' }, { ...plan, target: '99' }, { ...plan, initial: '101' },
    { ...plan, allocations: [{ address: b, amount: '100' }] },
    { ...plan, allocations: [{ address:a, amount:'70' }, { address:a, amount:'30' }] },
    { ...plan, allocations: [{ address:a, amount:'100', secret:'synthetic' }] },
    { ...plan, allocations: [{ address:a, amount:'0100' }] }, { ...plan, allocations: [{ address:a, amount:100 }] },
    { ...plan, target: '1000\n' }, { ...plan, initial: '100\r\n' },
    { ...plan, allocations: [{ address:a, amount:'100\n' }] },
    { ...plan, allocations: [{ address:a, amount:'100\u2028' }] },
    { ...plan, dexFactory: 'true' }
  ]) assert.throws(() => normalizePublicPqGenesisPlan(invalid))
})

test('candidate bundle must match exact rebuilt fields; modified compiled source is refused', async () => {
  const { bundle } = await verifyPublicPqGenesis(plan)
  for (const modified of [
    { ...bundle, extra: true }, { ...bundle, chainId:'lfc:' + '0'.repeat(64) },
    { ...bundle, addresses: { ...bundle.addresses, nativeToken:'changed' } },
    { ...bundle, bytecodes: { ...bundle.bytecodes, nativeToken:'arbitrary noncanonical bytes' } },
    { ...bundle, bytecodes: { ...bundle.bytecodes, foreign:'ignored?' } }
  ]) await assert.rejects(verifyPublicPqGenesis(plan, modified))
  const compiled = await readFile(new URL(import.meta.resolve('@leofcoin/contracts/native-token')), 'utf8')
  assert.throws(() => verifyCompiledGenesisArtifact(bundle, 'nativeToken', `/* changed */\n${compiled}`), /differs/)
})

test('JSON parser accepts formatting, rejects duplicate keys, alternate escapes and noncanonical values', () => {
  assert.deepEqual(parsePublicJson(JSON.stringify(plan, null, 2)), plan)
  assert.throws(() => parsePublicJson('{"schema":"one","schema":"two"}'), /unique fields/)
  assert.throws(() => parsePublicJson('{"x":"\\u0061"}'), /canonical/)
  assert.throws(() => parsePublicJson('{"x":1.0}'), /canonical/)
})

test('CLI verifies and emits only explicit public artifacts and rejects oversized or ambiguous input', async () => {
  const root = await mkdtemp(join(tmpdir(), 'lfc-pq-genesis-public-test-'))
  try {
    const planFile = join(root, 'plan.json'), bundleFile = join(root, 'bundle.json')
    await writeFile(planFile, JSON.stringify(plan, null, 2))
    const invoke = (...args) => execFileSync(process.execPath, [script.pathname, planFile, ...args], { encoding:'utf8' })
    const bundle = JSON.parse(invoke('--emit-bundle'))
    await writeFile(bundleFile, JSON.stringify(bundle, null, 2))
    const report = JSON.parse(invoke('--bundle', bundleFile))
    assert.equal(report.suppliedBundleChecked, true)
    assert.equal(report.chainId, bundle.chainId)
    await writeFile(planFile, '{"schema":"one","schema":"two"}')
    const invalid = spawnSync(process.execPath, [script.pathname, planFile], { encoding:'utf8' })
    assert.equal(invalid.status, 1); assert.equal(invalid.stdout, ''); assert.match(invalid.stderr, /unique fields/)
    await writeFile(planFile, ' '.repeat(MAX_PLAN_BYTES + 1))
    await assert.rejects(readPublicJson(planFile, MAX_PLAN_BYTES), /size limit/)
  } finally { await rm(root,{recursive:true,force:true}) }
})
