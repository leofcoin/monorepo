import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import test from 'node:test'
import { satisfies } from 'semver'
import { ContractMessage } from '@leofcoin/messages'
import { CodecHash } from '@leofcoin/codec-format-interface'
import { assertHashFormatState, PROTOCOL_VERSION } from '../../exports/hash-format-state.js'
import { migrateGenesisHashes } from '../../../../scripts/migrate-genesis-hashes.js'

const store = (values = {}) => ({
  has: async (key) => Object.hasOwn(values, key),
  get: async (key) => new TextEncoder().encode(values[key])
})
const pinnedPqWallet = 'git+https://github.com/leofcoin/multi-wallet.git#418407d27e14c78fc66f472716d2ad74b9b29442'

test('monorepo resolves one canonical codec and automatic-transport peernet graph', async () => {
  const lock = JSON.parse(await readFile(new URL('../../../../package-lock.json', import.meta.url), 'utf8'))
  for (const dependency of ['@leofcoin/codec-format-interface','@leofcoin/peernet','@netpeer/swarm']) {
    const entries = Object.entries(lock.packages).filter(([name]) => name.endsWith(`/node_modules/${dependency}`) || name === `node_modules/${dependency}`)
    assert.equal(entries.length, 1, dependency)
    for (const [consumer,entry] of Object.entries(lock.packages)) {
      const range = entry.dependencies?.[dependency]
      if (range) {
        assert.ok(satisfies(entries[0][1].version,range),`${consumer} requires ${dependency}@${range}`)
        if (consumer.startsWith('packages/') && !consumer.includes('/node_modules/')) {
          const manifest = JSON.parse(await readFile(new URL(`../../../../${consumer}/package.json`,import.meta.url),'utf8'))
          assert.equal(range,manifest.dependencies?.[dependency],`${consumer} lockfile dependency must match its manifest`)
        }
      }
    }
    assert.ok(entries[0][1].resolved.startsWith('https://registry.npmjs.org/'), dependency)
  }
  for (const [name, entry] of Object.entries(lock.packages)) {
    if (name === 'packages/node/node_modules/@leofcoin/multi-wallet') {
      assert.equal(entry.version, '7.0.0')
      assert.equal(entry.resolved, pinnedPqWallet)
      const manifest = JSON.parse(await readFile(new URL('../../../../packages/node/package.json', import.meta.url), 'utf8'))
      assert.equal(manifest.dependencies?.['@leofcoin/multi-wallet'], pinnedPqWallet)
      continue
    }
    assert.ok(!name.endsWith('/varint'), name)
    assert.ok(!/^(git\+|git:|github:|file:)/.test(entry.resolved ?? ''), name)
  }
})

test('canonical hash protocol accepts fresh/current roots and rejects old or unversioned state without writes', async () => {
  assert.equal(PROTOCOL_VERSION, '0.9.0')
  await assertHashFormatState(store())
  await assertHashFormatState(store({ version: '0.9.0', lastBlock: 'current' }))
  await assertHashFormatState(store({ version: '0.9.9' }))
  for (const version of ['0.8.0', '0.7.0', '0.6.0', '0.5.0', '0.4.0', '0.3.0', '0.2.0', '1.0.0', '0.9.bad', '0.9.00', 'not-a-version', '']) {
    await assert.rejects(assertHashFormatState(store({ version })), /incompatible with runtime protocol/)
  }
  await assert.rejects(assertHashFormatState(store({ lastBlock: 'old' })), /no protocol version/)
  await assert.rejects(assertHashFormatState(store(), store({ lastBlock: 'old' })), /no protocol version/)
  await assert.rejects(assertHashFormatState(store(), store({ 'checkpoint:0': 'existing' })), /no protocol version/)
  await assert.rejects(assertHashFormatState(store({ recoveryTarget: 'existing' }), store()), /no protocol version/)
  await assert.rejects(assertHashFormatState({ has: async () => { throw new Error('storage failure') } }), /storage failure/)
})

test('built Chain.ready rejects old protocol state before contract bootstrap', async () => {
  const { default: Chain } = await import('../../exports/chain.js')
  const previous = { chainStore: globalThis.chainStore, stateStore: globalThis.stateStore, contractStore: globalThis.contractStore }
  let bootstrapped = false
  try {
    globalThis.chainStore = store({ version: '0.8.0', lastBlock: 'preserve-old-tip' })
    globalThis.stateStore = store()
    globalThis.contractStore = { has: async () => { bootstrapped = true; throw new Error('bootstrap must not run') } }
    const chain = new Chain({})
    await assert.rejects(chain.ready, /incompatible with runtime protocol/)
    assert.equal(bootstrapped, false)
    assert.equal(new TextDecoder().decode(await globalThis.chainStore.get('version')), '0.8.0')
    assert.equal(new TextDecoder().decode(await globalThis.chainStore.get('lastBlock')), 'preserve-old-tip')
  } finally {
    Object.assign(globalThis, previous)
  }
})

test('bundled genesis contract addresses and constructor links match canonical hashes', async () => {
  const addresses = JSON.parse(await readFile(new URL('../../../addresses/src/addresses.json', import.meta.url), 'utf8'))
  const bytecodes = JSON.parse(await readFile(new URL('../../../lib/src/bytecodes.json', import.meta.url), 'utf8'))
  const messages = {}
  for (const [name, encoded] of Object.entries(bytecodes)) {
    const message = new ContractMessage(Uint8Array.from(encoded.split(',').map(Number)))
    messages[name] = message
    assert.equal(await message.hash(), addresses[name])
    const hash = new CodecHash()
    hash.fromBs32(addresses[name])
    assert.equal(hash.name, 'contract-message')
  }
  assert.equal(messages.contractFactory.decoded.constructorParameters[0], addresses.nativeToken)
  assert.equal(messages.validators.decoded.constructorParameters[0], addresses.nativeToken)
  assert.deepEqual(messages.nameService.decoded.constructorParameters.slice(0, 3), [addresses.contractFactory, addresses.nativeToken, addresses.validators])
  if (messages.dexFactory) assert.deepEqual(messages.dexFactory.decoded.constructorParameters, [])
  assert.deepEqual(await migrateGenesisHashes(addresses, bytecodes), { addresses, bytecodes })
})

test('public artifact migration preserves owner, contract code and native allocations', async () => {
  const addresses = { nativeToken: 'old-token', contractFactory: 'old-factory', validators: 'old-validators', nameService: 'old-names' }
  const params = {
    nativeToken: ['1000000', '50000', [{ address: 'original-owner', amount: '50000' }]],
    contractFactory: [addresses.nativeToken, '1000'],
    validators: [addresses.nativeToken],
    nameService: [addresses.contractFactory, addresses.nativeToken, addresses.validators, '1000']
  }
  const contract = new TextEncoder().encode('return class NativeContract {}')
  const bytecodes = Object.fromEntries(Object.keys(addresses).map((name) => [name, new ContractMessage({ creator: 'original-owner', contract, constructorParameters: params[name] }).toString()]))
  const before = structuredClone({ addresses, bytecodes })
  const result = await migrateGenesisHashes(addresses, bytecodes)
  for (const [name, encoded] of Object.entries(result.bytecodes)) {
    const message = new ContractMessage(Uint8Array.from(encoded.split(',').map(Number)))
    assert.equal(message.decoded.creator, 'original-owner')
    assert.deepEqual(message.decoded.contract, contract)
    assert.equal(await message.hash(), result.addresses[name])
    if (name === 'nativeToken') assert.deepEqual(message.decoded.constructorParameters, params.nativeToken)
  }
  assert.deepEqual({ addresses, bytecodes }, before)
  assert.deepEqual(await migrateGenesisHashes(result.addresses, result.bytecodes), result)
  await assert.rejects(migrateGenesisHashes({ ...addresses, extra: 'unexpected' }, bytecodes), /exactly the four/)
  await assert.rejects(migrateGenesisHashes({ ...addresses, validators: addresses.nativeToken }, bytecodes), /unique/)
})

test('migration supports an optional DEX factory and rejects mismatched artifacts', async () => {
  const addresses = { nativeToken: 'old-token', contractFactory: 'old-factory', validators: 'old-validators', nameService: 'old-names', dexFactory: 'old-dex' }
  const params = {
    nativeToken: ['1000000', '50000', [{ address: 'original-owner', amount: '50000' }]],
    contractFactory: [addresses.nativeToken, '1000'],
    validators: [addresses.nativeToken],
    nameService: [addresses.contractFactory, addresses.nativeToken, addresses.validators, '1000'],
    dexFactory: [addresses.nativeToken, addresses.contractFactory]
  }
  const contract = new TextEncoder().encode('return class NativeContract {}')
  const bytecodes = Object.fromEntries(Object.keys(addresses).map(name => [name,
    new ContractMessage({ creator: 'original-owner', contract, constructorParameters: params[name] }).toString()]))
  const result = await migrateGenesisHashes(addresses, bytecodes)
  const dex = new ContractMessage(Uint8Array.from(result.bytecodes.dexFactory.split(',').map(Number)))
  assert.deepEqual(dex.decoded.constructorParameters, [result.addresses.nativeToken, result.addresses.contractFactory])
  assert.equal(await dex.hash(), result.addresses.dexFactory)
  assert.equal(dex.decoded.creator, 'original-owner')
  assert.deepEqual(dex.decoded.contract, contract)
  assert.deepEqual(await migrateGenesisHashes(result.addresses, result.bytecodes), result)
  const { dexFactory: _, ...withoutDex } = bytecodes
  await assert.rejects(migrateGenesisHashes(addresses, withoutDex), /optional matching dexFactory/)
  const { dexFactory: __, ...withoutDexAddress } = addresses
  await assert.rejects(migrateGenesisHashes(withoutDexAddress, bytecodes), /optional matching dexFactory/)
})
