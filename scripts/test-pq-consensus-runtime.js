// Pre-mainnet ML-DSA-87 consensus test. Real PQ genesis and validator enrollment,
// no seeded state or legacy accounts. Default transport is classical local
// DTLS/WebRTC; --transport pq-tls selects explicit native pinned PQ TLS. No
// threshold beacon activation. Does not launch or migrate any real chain.
import assert from 'node:assert/strict'
import { writeFile, mkdir } from 'node:fs/promises'
import { join, dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createPqGenesis } from '@leofcoin/lib/pq-genesis'
import { createRuntimeNetwork } from '../test/helpers/runtime-network.js'
import { createNativePqRuntimeNetwork } from '../test/helpers/pq-native-runtime-network.js'
import { fixtureIdentity } from '../test/helpers/pq-fixture-identity.js'

const args = process.argv.slice(2)
const usage = 'Usage: node scripts/test-pq-consensus-runtime.js [--blocks 4..20] [--output path] [--transport webrtc|pq-tls] [--catch-up true|false] [--crash-boundary wire|reservation] [--lease-admission true|false]'
let count = 4, transport = 'webrtc', catchUp=false, crashBoundary='wire', leaseAdmission=false, output = fileURLToPath(new URL('../node_modules/.cache/pq-consensus-runtime-result.json', import.meta.url))
for (let index = 0; index < args.length; index += 2) {
  const flag = args[index], value = args[index + 1]
  if (!value || value.startsWith('--')) throw new Error(usage)
  if (flag === '--blocks') count = Number(value)
  else if (flag === '--output') output = resolve(value)
  else if (flag === '--transport') transport = value
  else if(flag==='--catch-up'&&['true','false'].includes(value))catchUp=value==='true'
  else if(flag==='--crash-boundary'&&['wire','reservation'].includes(value))crashBoundary=value
  else if(flag==='--lease-admission'&&['true','false'].includes(value))leaseAdmission=value==='true'
  else throw new Error(usage)
}
if (!Number.isInteger(count) || count < 4 || count > 20 || !['webrtc','pq-tls'].includes(transport)||leaseAdmission&&transport!=='pq-tls') throw new Error(usage)
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
const events = []
const event = message => { events.push(message); console.log(`[PQ consensus runtime] ${message}`) }
const report = { schema: 'leofcoin-pq-consensus-runtime-v1', status: 'failed', validators: 4, transfers: count,
  transport: transport === 'pq-tls' ? (leaseAdmission?'private native PQ TLS with current trusted signed leases (no Star / fallback)':'private native pinned PQ TLS (no Star / fallback)') : 'local-only WebRTC with host ICE and classical DTLS; NOT a PQ transport',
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
  network = transport === 'pq-tls' ? await createNativePqRuntimeNetwork({leaseAdmission,chainId:genesis.chainId}) : await createRuntimeNetwork({ workerEntry: 'test/helpers/pq-runtime-node.js',
    starEntry: 'test/helpers/pq-star.js', timeout: 90000 })
  const genesisPath = join(network.directory, 'pq-genesis.json')
  await writeFile(genesisPath, JSON.stringify(genesis))
  const add = name => network.add(name, { LEOFCOIN_PQ_TEST_GENESIS: genesisPath, LEOFCOIN_PQ_TEST_NAME: name === 'cold-observer' ? 'observer' : name })
  let validators = [0, 1, 2, 3].map(index => add(`validator-${index}`))
  const ready = await Promise.all(validators.map(node => node.ready()))
  assert.deepEqual(ready.map(node => node.account), identities)
  assert(ready.every(node => node.chainId === genesis.chainId))
  const started = await Promise.all(validators.map(node => node.request('start')))
  if (transport === 'pq-tls') assert(started.every(status=>status.transportSecurity?.postQuantum===true&&status.transportSecurity.profile==='native-pinned-pq-tls-v1'))
  if(leaseAdmission)assert(started.every(status=>status.transportSecurity?.leaseAdmission==='trusted-directory-v1'),'required live lease admission must be active in every validator')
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
  // Keep the ordinary 2/2 partition past the proposal timeout. Nodes that
  // never received a proposal must durably sign nil; no partition can finalize.
  await sleep(12000)
  for (const node of validators) assert.equal((await node.request('status')).tip.index, base + 1, 'minority finalized without quorum')
  assert(validators.some(n=>n.events.some(e=>e.type==='vote-wire'&&e.topic==='consensus:prevote'&&e.hash==='nil'&&e.index===base+2)),'expected signed nil prevote when isolated proposal cannot arrive')
  event('Two-validator minority cannot finalize a valid signed proposal')
  await Promise.all(isolated.map(index => validators[index].request('partition', false)))
  await commit(2)
  assert(validators.some(n=>n.events.some(e=>e.type==='proposal'&&e.index===base+2&&e.round>0)),'expected quorum-driven later round after nil votes')
  event('Signed nil votes and quorum-driven round change restore progress after the partition; nil did not finalize')
  const crashIndex = identities.indexOf(members[(base + 3) % members.length])
  const crashed = validators[crashIndex]
  await Promise.all(validators.filter(node => node !== crashed).map(node => node.request('partition', 'precommit-only')))
  await crashed.request('crash-on-precommit',crashBoundary)
  await submit()
  const until = Date.now() + 90000
  while (!crashed.exit && Date.now() < until) await sleep(50)
  assert.equal(crashed.exit?.code, crashBoundary==='reservation'?87:86, 'validator did not crash at the precommit boundary')
  assert(crashed.events.some(event => event.type === 'injected-crash'))
  const original=crashed.events.find(e=>e.type==='proposal'&&e.index===base+3&&e.round===0)
  assert(original?.hash,'missing original locked proposal')
  // Reopen the crashed proposer's own storage before a commit is possible.
  // The next successful round must preserve its durable lock and immutable
  // body, rather than relying on a completed-block replay to repair state.
  const replacement=add(`validator-${crashIndex}`)
  await replacement.ready();await replacement.request('start')
  assert.equal((await replacement.request('status')).tip.index,base+2)
  const recoveredLock=await replacement.request('round-lock-status')
  assert.equal(recoveredLock.index,String(base+3))
  assert.deepEqual(recoveredLock.locked,{round:'0',hash:original.hash})
  assert.deepEqual(recoveredLock.valid,recoveredLock.locked)
  const originalWire=crashed.events.find(e=>e.type==='vote-wire'&&e.topic==='consensus:precommit'&&e.index===base+3&&e.round===0&&e.hash===original.hash)
  assert.equal(recoveredLock.reservedHash,original.hash,'original durable decision must survive process failure')
  if(crashBoundary==='reservation'){
    assert.equal(originalWire,undefined,'no precommit signature before the reservation-window failure')
    assert.equal(recoveredLock.wireDigest,null,'reservation survived without signed bytes')
  }else{
    assert(originalWire?.digest,'expected original durable signed precommit bytes')
    assert.equal(recoveredLock.wireDigest,originalWire.digest,'exact signed envelope must survive process failure')
  }
  validators[crashIndex]=replacement
  assert.equal(await replacement.request('participate'),true)
  await Promise.all(validators.map(node=>node.request('partition',false)))
  await commit(3)
  const certified=validators.flatMap(n=>n.events).find(e=>e.type==='proposal'&&e.index===base+3&&e.round>0&&e.validRound!==null&&Number(e.validRound)<e.round&&e.hash===original.hash)
  assert.equal((await replacement.request('status')).tip.hash,original.hash)
  const resumedWire=replacement.events.find(e=>e.type==='vote-wire'&&e.topic==='consensus:precommit'&&e.index===base+3&&e.round===0&&e.hash===original.hash)
  assert(resumedWire?.digest,'expected recovered same-coordinate precommit from restarted validator')
  if(crashBoundary==='wire')assert.equal(resumedWire.digest,originalWire.digest,'expected byte-identical persisted vote replay')
  event(certified?'Later-round proposer re-used the exact original block with verified prior prevotes':'Durable same-round vote replay converged on the exact locked original block')
  event(crashBoundary==='reservation'?'Validator restarted before finality and completed its exact durable precommit decision without prior signed bytes':'Validator killed at precommit restarted before finality, recovered its lock and replayed the exact signed precommit')
  let nextTransfer=4
  if(catchUp){
    const height=base+4,laggingIndex=identities.indexOf(members[height%members.length]),lagging=validators[laggingIndex]
    const remaining=validators.filter(n=>n!==lagging)
    // Ordinary delay injection: hold only round-one precommits while the
    // round-zero proposer is disconnected. Round-zero nil votes can advance
    // the connected quorum, but nobody can decide round one until we release.
    await Promise.all(validators.map(n=>n.request('hold-precommits-at',{index:height,round:1})))
    await lagging.request('partition',true);await submit()
    await remaining[0].until(()=>remaining.filter(n=>n.events.some(e=>e.type==='vote-wire'&&e.topic==='consensus:prevote'&&e.index===height&&e.round===1)).length>=2,'two authenticated higher-round participants')
    const before=await lagging.request('round-lock-status');assert.equal(before.index,String(height));assert.equal(before.round,'0')
    assert.equal((await lagging.request('status')).tip.index,height-1)
    await lagging.request('partition',false)
    await lagging.until(async()=>Number((await lagging.request('round-lock-status')).round)>=1,'durable higher round catch-up from independent signed votes')
    assert.equal((await lagging.request('status')).tip.index,height-1,'held precommit phase must not finalize')
    await Promise.all(validators.map(n=>n.request('hold-precommits-at',false)))
    await commit(4);event('Lagging proposer entered higher round on authenticated f+1 votes before finality, without trusting a single proposal')
    nextTransfer=5
  }
  for (let height = nextTransfer; height <= count; height++) { await submit(); await commit(height); event(`Transfer ${height} committed`) }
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
  report.diagnostics = network?.nodes.map(node => ({ pid: node.child.pid, exit: node.exit, events: node.events.map(event => ({ type: event.type, index: event.index, round: event.round, topic: event.topic, error: event.type === 'fatal' ? event.error : undefined })), logs: node.logs.slice(-6000) }))
  process.exitCode = 1
} finally {
  try { await network?.close() }
  catch (error) { report.status = 'failed'; report.cleanupError = error.message; process.exitCode = 1 }
}
await mkdir(dirname(output), { recursive: true })
await writeFile(output, JSON.stringify(report, null, 2) + '\n')
if (report.status !== 'passed') console.error(report.error, report.diagnostics)
