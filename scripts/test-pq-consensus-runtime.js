// Pre-mainnet ML-DSA-87 consensus test. Real PQ genesis and validator enrollment,
// no seeded state or legacy accounts. Transport is still classical DTLS/WebRTC;
// no threshold beacon activation. Does not launch or migrate any real chain.
import assert from 'node:assert/strict'
import { writeFile, mkdir } from 'node:fs/promises'
import { join, dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createPqGenesis } from '@leofcoin/lib/pq-genesis'
import { createRuntimeNetwork } from '../test/helpers/runtime-network.js'
import { fixtureIdentity } from '../test/helpers/pq-fixture-identity.js'

const args = process.argv.slice(2)
const usage = 'Usage: node scripts/test-pq-consensus-runtime.js [--blocks 4..20] [--output path]'
let count = 4, output = fileURLToPath(new URL('../node_modules/.cache/pq-consensus-runtime-result.json', import.meta.url))
for (let index = 0; index < args.length; index += 2) {
  const flag = args[index], value = args[index + 1]
  if (!value || value.startsWith('--')) throw new Error(usage)
  if (flag === '--blocks') count = Number(value)
  else if (flag === '--output') output = resolve(value)
  else throw new Error(usage)
}
if (!Number.isInteger(count) || count < 4 || count > 20) throw new Error(usage)
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
const events = []
const event = message => { events.push(message); console.log(`[PQ consensus runtime] ${message}`) }
const report = { schema: 'leofcoin-pq-consensus-runtime-v1', status: 'failed', validators: 4, transfers: count,
  transport: 'local-only WebRTC with host ICE and classical DTLS; NOT a PQ transport',
  beacon: 'not activated', setup: 'validated shared PQ genesis and ordinary signed on-chain enrollment', events }
let network
try {
  const publicAccount = name => { const provider = fixtureIdentity(name); try { return provider.selectedAccount } finally { provider.destroy() } }
  const identities = Array.from({ length: 4 }, (_, index) => publicAccount(`validator-${index}`))
  assert.equal(new Set(identities).size, 4)
  const recipient = publicAccount('recipient')
  const initial = 10n ** 25n
  const stakeFunds = 10n ** 23n
  const genesis = await createPqGenesis({ creator: identities[0], target: String(initial), initial: String(initial),
    allocations: identities.map((address, index) => ({ address, amount: String(index ? stakeFunds : initial - 3n * stakeFunds) })) })
  network = await createRuntimeNetwork({ workerEntry: 'test/helpers/pq-runtime-node.js',
    starEntry: 'test/helpers/pq-star.js', timeout: 90000 })
  const genesisPath = join(network.directory, 'pq-genesis.json')
  await writeFile(genesisPath, JSON.stringify(genesis))
  const add = name => network.add(name, { LEOFCOIN_PQ_TEST_GENESIS: genesisPath, LEOFCOIN_PQ_TEST_NAME: name === 'cold-observer' ? 'observer' : name })
  let validators = [0, 1, 2, 3].map(index => add(`validator-${index}`))
  const ready = await Promise.all(validators.map(node => node.ready()))
  assert.deepEqual(ready.map(node => node.account), identities)
  assert(ready.every(node => node.chainId === genesis.chainId))
  await Promise.all(validators.map(node => node.request('start')))
  for (const node of validators) await node.until(async () => (await node.request('status')).peers >= 3, 'four validator connections')
  assert.equal(await validators[0].request('participate'), true)
  // Enroll one validator at a time: each next vote uses the actual committed
  // membership. Never insert an account into checkpoint/snapshot test data.
  for (let index = 1; index < 4; index++) {
    assert.equal(await validators[index].request('participate'), false)
    const members = identities.slice(0, index + 1).sort()
    for (const node of validators) await node.until(async () => {
      const status = await node.request('status')
      return JSON.stringify(status.membership) === JSON.stringify(members)
    }, `enroll validator ${index}`)
    assert.equal(await validators[index].request('participate'), true)
    event(`Validator ${index} enrolled by signed approval and registration`)
  }
  const base = (await validators[0].request('status')).tip.index
  const members = [...identities].sort()
  const baseline = await validators[0].request('audit')
  assert.deepEqual(baseline.membership, members)
  assert.equal(baseline.recipientBalance, 0n)
  assert.equal(baseline.nonce, 0n)
  const hashes = []
  const commit = async (height, nodes = validators) => {
    for (const node of nodes) await node.until(async () => (await node.request('status')).tip?.index === base + height, `commit height ${height}`)
    const tips = await Promise.all(nodes.map(node => node.request('status')))
    assert.equal(new Set(tips.map(node => node.tip.hash)).size, 1, 'validators diverged')
    for (const tip of tips) assert.deepEqual(tip.membership, members)
  }
  const submit = async () => {
    const signed = await validators[0].request('prepare')
    if (!hashes.length) await assert.rejects(validators[1].request('submit', { ...signed, params: [recipient, 101n] }), /signature/i)
    hashes.push(await validators[1].request('submit', signed))
  }
  await commit(0)
  event('Four independent PQ signers online; actual quorum is three')
  await submit(); await commit(1)
  event('First accepted ML-DSA-87 transfer committed; tampered transfer rejected')
  const proposer = identities.indexOf(members[(base + 2) % members.length])
  const minority = [proposer, [0, 1, 2, 3].find(index => index !== proposer)]
  const isolated = [0, 1, 2, 3].filter(index => !minority.includes(index))
  await Promise.all(isolated.map(index => validators[index].request('partition', true)))
  await submit()
  await validators[proposer].until(() => validators[proposer].events.some(event => event.type === 'proposal' && event.index === base + 2), 'minority proposal')
  await sleep(2000)
  for (const node of validators) assert.equal((await node.request('status')).tip.index, base + 1, 'minority finalized without quorum')
  event('Two-validator minority cannot finalize a valid signed proposal')
  await Promise.all(isolated.map(index => validators[index].request('partition', false)))
  await commit(2)
  event('Partition healed and all validators converge')
  const crashIndex = identities.indexOf(members[(base + 3) % members.length])
  const crashed = validators[crashIndex]
  await Promise.all(validators.filter(node => node !== crashed).map(node => node.request('partition', 'precommit-only')))
  await crashed.request('crash-on-precommit')
  await submit()
  const until = Date.now() + 90000
  while (!crashed.exit && Date.now() < until) await sleep(50)
  assert.equal(crashed.exit?.code, 86, 'validator did not crash at the precommit boundary')
  assert(crashed.events.some(event => event.type === 'injected-crash'))
  await Promise.all(validators.filter(node => node !== crashed).map(node => node.request('partition', false)))
  await commit(3, validators.filter(node => node !== crashed))
  const replacement = add(`validator-${crashIndex}`)
  await replacement.ready(); await replacement.request('start')
  validators[crashIndex] = replacement
  await commit(3)
  assert.equal(await replacement.request('participate'), true)
  event('Validator killed at precommit restarted and recovered durably')
  for (let height = 4; height <= count; height++) { await submit(); await commit(height); event(`Transfer ${height} committed`) }
  const canonical = await validators[0].request('history')
  assert.equal(canonical.length, base + count + 1)
  assert.deepEqual(canonical.slice(base + 1).flatMap(block => block.transactions).sort(), [...hashes].sort())
  const verify = async node => {
    const audit = await node.request('audit')
    assert.equal(audit.nonce, baseline.nonce + BigInt(count))
    assert.equal(audit.recipientBalance, BigInt(count) * 100n)
    assert.equal(audit.nativeTransfers, baseline.nativeTransfers + BigInt(count))
    assert.equal(audit.totalTransactions, baseline.totalTransactions + BigInt(count * 2))
    assert.equal(audit.balanceSum, audit.supply)
    assert.deepEqual(audit.membership, members)
    assert.deepEqual(await node.request('history'), canonical)
    return { hash: audit.tip.hash, nonce: String(audit.nonce), recipientBalance: String(audit.recipientBalance) }
  }
  report.audits = await Promise.all(validators.map(verify))
  const cold = add('cold-observer')
  await cold.ready(); await cold.request('start')
  await cold.until(async () => (await cold.request('status')).tip.index === base + count, 'cold replay from real genesis')
  report.coldSync = await verify(cold)
  await cold.close()
  const restarted = add('cold-observer')
  await restarted.ready(); await restarted.request('start')
  report.restart = await verify(restarted)
  report.status = 'passed'
  event('Cold sync and restart preserve exact ancestry, PQ proofs, membership, supply, balances and nonces')
} catch (error) {
  report.error = error.stack
  report.diagnostics = network?.nodes.map(node => ({ pid: node.child.pid, exit: node.exit, events: node.events.map(event => ({ type: event.type, index: event.index, round: event.round, topic: event.topic })), logs: node.logs.slice(-6000) }))
  process.exitCode = 1
} finally {
  try { await network?.close() }
  catch (error) { report.status = 'failed'; report.cleanupError = error.message; process.exitCode = 1 }
}
await mkdir(dirname(output), { recursive: true })
await writeFile(output, JSON.stringify(report, null, 2) + '\n')
if (report.status !== 'passed') console.error(report.error, report.diagnostics)
