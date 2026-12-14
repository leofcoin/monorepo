// One node per OS process. Invoked only by pq.test.js with an explicit temporary root.
import assert from 'node:assert/strict'
import { homedir, tmpdir } from 'node:os'
import { relative, isAbsolute } from 'node:path'
import { realpath } from 'node:fs/promises'
import { PqIdentity, PQ_NETWORK } from '@leofcoin/lib/pq'
import { createPqGenesis } from '@leofcoin/lib/pq-genesis'
import { signTransaction } from '@leofcoin/lib'
import { linkedParts, nativeLibraryProject, nativeLibraryTargets } from '@leofcoin/lib/contract-linker'
import { BlockMessage, ContractMessage } from '@leofcoin/messages'
import Node from '../exports/node.js'
import Chain from '../exports/chain.js'
import { readCheckpoint } from '../exports/state-checkpoint.js'

const timeout = setTimeout(() => { console.error('PQ_RUNTIME_TIMEOUT'); process.exit(2) }, 60000)
try {
  const dataRoot = await realpath(process.env.LEOFCOIN_PQ_TEST_ROOT)
  const fromTemp = relative(await realpath(tmpdir()), dataRoot)
  assert.ok(fromTemp && !fromTemp.startsWith('..') && !isAbsolute(fromTemp))
  const seed = Uint8Array.from(Buffer.from(process.env.LEOFCOIN_PQ_TEST_SEED, 'hex'))
  delete process.env.LEOFCOIN_PQ_TEST_SEED
  const identity = new PqIdentity(seed), recipient = new PqIdentity(seed, PQ_NETWORK, 1)
  const wrongChainIdentity = new PqIdentity(seed)
  wrongChainIdentity.bindChainId('lfc:' + 'ab'.repeat(32))
  seed.fill(0)
  const conflict = process.argv.includes('conflict')
  const genesis = await createPqGenesis({
    creator: identity.selectedAccount, target: conflict ? '2000000000000000000000000' : '1000000000000000000000000',
    initial: '1000000000000000000000000',
    allocations: [{ address: identity.selectedAccount, amount: '1000000000000000000000000' }]
  })
  const config = { network: PQ_NETWORK, root: relative(homedir(), dataRoot), stars: [],
    autoStart: false, genesis, identity }
  await new Node(config).ready
  assert.equal(globalThis.peernet.identity, identity)
  assert.equal(globalThis.peernet.ledgerNetwork, PQ_NETWORK)
  assert.equal(globalThis.peernet.namespace.chainId, genesis.chainId)
  if (process.argv.includes('replay')) await globalThis.stateStore.clear()
  const badProof = process.argv.includes('bad-proof')
  if (badProof) {
    await globalThis.stateStore.clear()
    const tip = new TextDecoder().decode(await globalThis.chainStore.get('lastBlock'))
    const block = new BlockMessage(await globalThis.blockStore.get(tip))
    const corrupted = new BlockMessage({ ...block.decoded, producerProof: '1' })
    const hash = await corrupted.hash()
    await globalThis.blockStore.put(hash, corrupted.encoded)
    await globalThis.chainStore.put('lastBlock', hash)
  }
  const chain = new Chain(config)
  if (conflict) {
    await assert.rejects(chain.ready, /belongs to another genesis/)
    console.log('PQ_CONFLICT_REJECTED')
    process.exit(0)
  }
  if (badProof) {
    await assert.rejects(chain.ready, /invalid producerProof/)
    console.log('PQ_BAD_PROOF_REJECTED')
    process.exit(0)
  }
  assert.equal(await chain.ready, true)
  for (const [hash, source] of Object.entries(genesis.libraries)) {
    const bytes = await globalThis.chainStore.get('pq:library:' + hash)
    assert.equal(new TextDecoder().decode(bytes), source)
    assert.equal(await globalThis.contractStore.has(hash), false)
  }
  assert.equal((await chain.getChainIdentity()).chainId, genesis.chainId)
  assert.deepEqual(await chain.staticCall(genesis.addresses.validators, 'validators'), [identity.selectedAccount])
  assert.equal(chain.nativeToken, genesis.addresses.nativeToken)
  if (genesis.addresses.dexFactory) {
    assert.equal((await chain.getChainIdentity()).genesisContracts.dexFactory, genesis.addresses.dexFactory)
    assert.deepEqual(await chain.staticCall(genesis.addresses.dexFactory, 'pools'), [])
    assert.equal(await chain.staticCall(genesis.addresses.dexFactory, 'creator'), identity.selectedAccount)
  }
  const project = {
    policy: 'owner',
    code: "import {Meta} from '@leofcoin/standards'; import {answer} from './helper.js'; export default class Example extends Meta { value(){return answer()} overBudget(){try { for(let i=0;i<110000;i++){} } catch { return 1 } } context(){return [Object.isFrozen(Object.prototype), Object.isFrozen(msg), msg.contract, state.peers.length]} }",
    modules: { 'helper.js': 'const base=40; export function answer(){return base+2} export function unused(){return 99}' }
  }
  const other = { ...project, policy: 'immutable', code: project.code.replace('Example', 'Second') }
  const firstAddress = await chain.createContractAddress(identity.selectedAccount, project)
  const secondAddress = await chain.createContractAddress(identity.selectedAccount, other)
  if (process.argv.includes('create')) {
    await chain.participate(identity.selectedAccount)
    const raw = { from: identity.selectedAccount, to: genesis.addresses.nativeToken, method: 'transfer',
      params: [recipient.selectedAccount, 100n], nonce: 1, timestamp: 1000 }
    const signed = await signTransaction(raw, identity)
    await assert.rejects(chain.sendTransaction({ ...signed, params: [recipient.selectedAccount, 101n] }), /signature/)
    await assert.rejects(chain.sendTransaction({ ...signed, from: 'classical' }), /signature/)
    await assert.rejects(chain.sendTransaction(await signTransaction(raw, wrongChainIdentity)), /signature/)
    const pending = await chain.sendTransaction(signed)
    await pending.wait
    assert.equal(Number((await chain.lastBlock).index), 0)
    const denied = await chain.deployContract(identity, project)
    await assert.rejects(denied.wait, failure => String(failure.error).includes('allowance'))
    assert.equal(await chain.machine.has(firstAddress), false)
    assert.deepEqual(Object.keys(chain.machine.states.info.libraries), [])
    assert.equal(await chain.getNonce(identity.selectedAccount), 1)
    const approval = await chain.sendTransaction(await signTransaction({ ...raw, method: 'approve', nonce: 2,
      params: [genesis.addresses.contractFactory, 2000n * 10n ** 18n] }, identity))
    await approval.wait
    const first = await chain.deployContract(identity, project)
    assert.equal(first.message.decoded.params[3].length, 2)
    await first.wait
    const second = await chain.deployContract(identity, other)
    assert.equal(second.message.decoded.params[3].length, 0)
    await second.wait
    assert.equal(await chain.staticCall(firstAddress, 'value'), 42)
    const tip = await chain.lastBlock
    await assert.rejects(chain.machine.previewTransactions([{
      hash: 'over-budget', from: identity.selectedAccount, to: firstAddress,
      method: 'overBudget', params: [], timestamp: 1001, feePayments: { payments: [], burned: 0n }
    }], []), /deterministic limit/)
    assert.equal((await chain.lastBlock).hash, tip.hash)
    assert.equal(await chain.staticCall(firstAddress, 'value'), 42)
    await assert.rejects(chain.prepareUpgrade(secondAddress, project), /policy/)
    const dex = genesis.addresses.dexFactory
    const { body } = linkedParts(new ContractMessage(genesis.bytecodes.dexFactory).decoded.contract)
    const replacement = { code: "import { Meta, canonicalPair } from '@leofcoin/standards'; " +
      body.replace(/extends Meta\s*\{/, 'extends Meta{revision(){return 2}') }
    const proposal = await chain.prepareUpgrade(dex, replacement)
    assert.equal(proposal.current, dex)
    assert.notEqual(proposal.next, dex)
    const deniedNative = await chain.upgradeContract(identity, dex, replacement)
    await assert.rejects(deniedNative.wait, failure => String(failure.error).includes('validator approval'))
    await (await chain.voteUpgrade(identity, proposal)).wait
    const early = await chain.upgradeContract(identity, dex, replacement)
    await assert.rejects(early.wait, failure => String(failure.error).includes('activation delay'))
    const before = await chain.staticCall(firstAddress, 'state')
    const update = { code: `import {Meta} from '@leofcoin/standards'
      export default class Example extends Meta {
        static migrate(old) { return {...old, revision: 43} }
        constructor(saved) { super(saved); this.revision = saved.revision }
        get state() { return {...super.state, revision: this.revision} }
        value() { return this.revision }
      }` }
    const prepared = await chain.prepareUpgrade(firstAddress, update)
    await assert.rejects(chain.machine.previewTransactions([{
      hash: 'unauthorized', from: recipient.selectedAccount, to: genesis.addresses.contractFactory,
      method: 'upgradeContract', params: [firstAddress, firstAddress, prepared.next, prepared.contract, []],
      timestamp: 1001, feePayments: { payments: [], burned: 0n }
    }], []), /original owner/)
    const broken = await chain.upgradeContract(identity, firstAddress, {
      code: update.code.replace('return {...old, revision: 43}', 'throw new Error("migration failed")')
    })
    await assert.rejects(broken.wait, failure => String(failure.error).includes('migration failed'))
    assert.deepEqual(chain.contractVersion(firstAddress).history, [firstAddress])
    assert.deepEqual(await chain.staticCall(firstAddress, 'state'), before)
    await (await chain.upgradeContract(identity, firstAddress, update)).wait
    assert.deepEqual(await chain.staticCall(firstAddress, 'state'), { ...before, revision: 43 })
    await (await chain.upgradeContract(identity, dex, replacement)).wait
    assert.equal(chain.contractVersion(dex).implementation, proposal.next)
    for (const name of nativeLibraryTargets) {
      const prepared = await chain.prepareUpgrade(genesis.addresses[name], nativeLibraryProject(genesis, name))
      await (await chain.voteUpgrade(identity, prepared)).wait
    }
    for (const name of nativeLibraryTargets)
      await (await chain.upgradeContract(identity, genesis.addresses[name], nativeLibraryProject(genesis, name))).wait
  }
  assert.equal(Number((await chain.lastBlock).index), 6 + 2 * nativeLibraryTargets.length)
  for (const name of nativeLibraryTargets) {
    const prepared = await chain.prepareUpgrade(genesis.addresses[name], nativeLibraryProject(genesis, name))
    assert.equal(prepared.current, prepared.next)
  }
  assert.equal(chain.contractVersion(firstAddress).history.length, 2)
  assert.equal(chain.contractVersion(genesis.addresses.dexFactory).policy, 'governance')
  assert.equal(await chain.staticCall(genesis.addresses.dexFactory, 'revision'), 2)
  assert.deepEqual(await chain.staticCall(genesis.addresses.contractFactory, 'contracts'), [firstAddress, secondAddress])
  assert.equal(await chain.staticCall(firstAddress, 'value'), 43)
  assert.equal(await chain.staticCall(secondAddress, 'value'), 42)
  assert.deepEqual(await chain.staticCall(secondAddress, 'context'), [true, true, secondAddress, 0])
  const published = Object.entries(chain.machine.states.info.libraries)
  assert.equal(published.length, 6) // PublicVoting is shared by two native contracts
  for (const [hash, source] of published) {
    assert.equal(new TextDecoder().decode(await globalThis.chainStore.get('pq:library:' + hash)), source)
    assert.doesNotMatch(source, /unused/)
  }
  const saved = await readCheckpoint(globalThis.stateStore, genesis.chainId, Object.values(genesis.addresses))
  assert.ok(saved.snapshot.states[firstAddress])
  assert.ok(saved.snapshot.states[secondAddress])
  assert.equal(saved.snapshot.info.libraries, undefined)
  assert.equal(saved.snapshot.info.deployments, undefined)
  if (process.argv.includes('restore')) {
    // The following replay must rebuild the records from signed transactions.
    for (const [hash] of published) await globalThis.chainStore.delete('pq:library:' + hash)
    for (const address of Object.keys(chain.machine.states.info.deployments)) await globalThis.contractStore.delete(address)
  }
  assert.equal(await chain.staticCall(genesis.addresses.nativeToken, 'balanceOf', [recipient.selectedAccount]), 100n)
  // Repeated nodes/chains must fail without replacing globals or opening a second root.
  const peer = globalThis.peernet
  await assert.rejects(new Node(config).ready, /realm already reserved/)
  assert.throws(() => new Chain(config), /unused PQ node realm/)
  assert.equal(globalThis.peernet, peer)
  identity.destroy(); recipient.destroy(); wrongChainIdentity.destroy()
  console.log('PQ_RUNTIME_OK', process.argv[2])
} catch (error) {
  console.error(error)
  process.exitCode = 1
} finally {
  clearTimeout(timeout)
  // All child workers/stores belong to this bounded disposable test process.
  process.exit(process.exitCode ?? 0)
}
