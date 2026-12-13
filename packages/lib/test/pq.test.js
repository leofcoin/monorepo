import assert from 'node:assert/strict'
import test from 'node:test'
import { createHash, randomBytes } from 'node:crypto'
import { ml_dsa87 } from '@noble/post-quantum/ml-dsa.js'
import { hkdf } from '@noble/hashes/hkdf.js'
import { sha512 } from '@noble/hashes/sha2.js'
import { PqIdentity, PQ_NETWORK, pqAddress, pqPublicKey, verifyPqDigest,
  encodePqPaymentAddress, decodePqPaymentAddress } from '../exports/pq.js'
import { createPqGenesis, validatePqGenesis } from '../exports/pq-genesis.js'
import { nativeLibraryProject, nativeLibraryTargets } from '../exports/contract-linker.js'
import bundled from '../../launch-chain/pq-genesis.json' with { type: 'json' }
import { recordVote, requireApproval, UPGRADE_DELAY, VOTE_LIFETIME } from '../exports/contract-linker.js'
import { compileContract, prepareLibraries, verifyDeployment, resolveContractSource, linkedParts } from '../exports/contract-linker.js'
import bytecodes from '../src/bytecodes.json' with { type: 'json' }
import dexSource from '../src/dex-factory-source.json' with { type: 'json' }
import { verifyIdentityDigest } from '../exports/identity-signature.js'
import { signTransaction, createTransactionHash, MAX_TRANSACTION_BYTES } from '../exports/index.js'
import { TransactionMessage, ContractMessage } from '@leofcoin/messages'
import MultiWallet from '@leofcoin/multi-wallet'
import { toBase58, fromBase58 } from '@vandeurenglenn/typed-array-utils'
import addresses from '@leofcoin/addresses'

const chain = 'lfc:' + '12'.repeat(32)
const other = 'lfc:' + '34'.repeat(32)
const utf8 = new TextEncoder()

test('review native proposals against the public bundled genesis, without a signer', async t => {
  const genesis = await validatePqGenesis(bundled)
  let available = { ...genesis.libraries }
  for (const name of nativeLibraryTargets) {
    const original = new ContractMessage(genesis.bytecodes[name]).decoded
    const { contract, libraries } = compileContract(genesis, nativeLibraryProject(genesis, name))
    const next = await new ContractMessage({ ...original, contract }).hash()
    const params = [next, contract, original.constructorParameters, prepareLibraries(contract, available, libraries)]
    const verified = await verifyDeployment(original.creator, params, available)
    available = { ...available, ...verified.libraries }
    assert.equal(linkedParts(contract).policy, 'governance')
    assert.notEqual(next, genesis.addresses[name])
    t.diagnostic('PQ_ROLLOUT ' + JSON.stringify({ chainId: genesis.chainId, name, current: genesis.addresses[name],
      next, added: Object.keys(verified.libraries) }))
  }
})

test('PQ payment addresses round-trip and reject transcription errors and noncanonical encodings', () => {
  const identity = new PqIdentity(new Uint8Array(64).fill(42))
  const vector = encodePqPaymentAddress(pqPublicKey(identity.selectedAccount))
  assert.equal(createHash('sha256').update(vector).digest('hex'),
    'c67409d10cc2153dce17f952dba84a33b4987c1caa88f3433cbdcbe05359d4f7')
  identity.destroy()
  const key = Uint8Array.from(randomBytes(2592))
  const address = encodePqPaymentAddress(key)
  assert.deepEqual(decodePqPaymentAddress(address), key)
  for (const index of [10, Math.floor(address.length / 2), address.length - 1]) {
    const changed = address.slice(0, index) + (address[index] === 'A' ? 'B' : 'A') + address.slice(index + 1)
    assert.throws(() => decodePqPaymentAddress(changed), /PQ payment address/)
  }
  for (const invalid of [address.toLowerCase(), address.slice(0, -1), address + 'A',
    address.replace('LFC-PQ1:', 'LFC-PQ2:'), pqAddress(key)])
    assert.throws(() => decodePqPaymentAddress(invalid), /PQ payment address/)
  assert.throws(() => encodePqPaymentAddress(key.subarray(1)), /public key length/)
})

test('ML-DSA-87 seed recovery matches the specified HKDF and separates account indices', async () => {
  const seed = randomBytes(64), saved = seed.slice()
  const a = new PqIdentity(seed), b = new PqIdentity(seed), c = new PqIdentity(seed, PQ_NETWORK, 1)
  const keySeed = hkdf(sha512, seed, utf8.encode('leofcoin:ML-DSA-87:v1'), utf8.encode('leofcoin:pq\0' + '0'), 32)
  const expected = ml_dsa87.keygen(keySeed)
  try {
    assert.deepEqual(seed, saved)
    assert.equal(a.selectedAccount, b.selectedAccount)
    assert.equal(a.selectedAccount, pqAddress(expected.publicKey))
    assert.notEqual(a.selectedAccount, c.selectedAccount)
    assert.equal(pqPublicKey(a.selectedAccount).length, 2592)
    assert.throws(() => new PqIdentity(seed, 'leofcoin'), /requires/)
    for (const index of [-1, 0.1, 2 ** 32, NaN]) assert.throws(() => new PqIdentity(seed, PQ_NETWORK, index), /uint32/)
    assert.throws(() => new PqIdentity(seed.subarray(1)), /64-byte/)
    await assert.rejects(a.sign(new Uint8Array(32)), /binding/)
    a.bindChainId(chain)
    assert.throws(() => a.bindChainId(other), /another chain/)
    await assert.rejects(a.load(undefined, true), /explicitly recovered/)
    assert.throws(() => a.export(), /Volatile/)
  } finally { a.destroy(); b.destroy(); c.destroy(); keySeed.fill(0); expected.secretKey.fill(0); seed.fill(0) }
})

test('exact canonical keys/signatures and 32-byte digests; no suffix truncation or cross-chain replay', async () => {
  const identity = new PqIdentity(randomBytes(64))
  try {
    identity.bindChainId(chain)
    const hash = randomBytes(32), sig = await identity.sign(hash)
    assert.equal(sig.length, 4627)
    assert.equal(verifyPqDigest(identity.selectedAccount, sig, hash, chain), true)
    assert.equal(verifyPqDigest(identity.selectedAccount, sig, hash, other), false)
    const tampered = hash.slice(); tampered[0] ^= 1
    assert.equal(verifyPqDigest(identity.selectedAccount, sig, tampered, chain), false)
    for (const signature of [sig.subarray(1), new Uint8Array([...sig, 0]), new Uint8Array([0, ...sig])])
      assert.equal(verifyPqDigest(identity.selectedAccount, signature, hash, chain), false)
    for (const address of [identity.selectedAccount.toUpperCase(), identity.selectedAccount + '00',
      identity.selectedAccount.slice(0, -2), identity.selectedAccount.replace('pq1', 'pq2'), 'classical']) {
      assert.throws(() => pqPublicKey(address), /canonical/)
      assert.equal(verifyPqDigest(address, sig, hash, chain), false)
    }
    await assert.rejects(identity.sign(hash.subarray(1)), /32-byte/)
    identity.destroy()
    await assert.rejects(identity.sign(hash), /live key/)
  } finally { identity.destroy() }
})

test('PQ and classical policies do not downgrade; legacy Schnorr verification is unchanged', async () => {
  const pq = new PqIdentity(randomBytes(64))
  const legacy = new MultiWallet('leofcoin')
  await legacy.generate('test BIP39 passphrase')
  const hash = randomBytes(32)
  pq.bindChainId(chain)
  try {
    const pqSig = toBase58(await pq.sign(hash)), classicSig = toBase58(await legacy.sign(hash))
    assert.equal(await verifyIdentityDigest(pq.selectedAccount, pqSig, hash, PQ_NETWORK, chain), true)
    assert.equal(await verifyIdentityDigest(pq.selectedAccount, pqSig, hash, PQ_NETWORK), false)
    assert.equal(await verifyIdentityDigest(await legacy.address, classicSig, hash, PQ_NETWORK, chain), false)
    assert.equal(await verifyIdentityDigest(pq.selectedAccount, classicSig, hash, PQ_NETWORK, chain), false)
    assert.equal(await verifyIdentityDigest(pq.selectedAccount, pqSig, hash, 'leofcoin', chain), false)
    assert.equal(await verifyIdentityDigest(await legacy.address, classicSig, hash, 'leofcoin'), true)
    assert.equal(await verifyIdentityDigest(await legacy.address, classicSig, randomBytes(32), 'leofcoin'), false)
    const raw = { from: pq.selectedAccount, to: 'contract', method: 'transfer',
      params: [pq.selectedAccount, 1n], timestamp: 1, nonce: 1 }
    const tx = new TransactionMessage(await signTransaction(raw, pq))
    assert.ok(tx.encoded.length < MAX_TRANSACTION_BYTES)
    assert.equal(verifyPqDigest(raw.from, fromBase58(tx.decoded.signature), await createTransactionHash(tx), chain), true)
  } finally { pq.destroy() }
})

test('upgrade governance counts distinct, mature votes for one implementation and validator set', () => {
  const members = ['a', 'b', 'c', 'd'], hash = 'A'.repeat(60), other = 'B'.repeat(60)
  let ballot
  const vote = (voter, implementation = hash) => {
    ballot = recordVote(ballot, members, { voter, implementation, height: 5 })
  }
  const height = 5 + UPGRADE_DELAY
  assert.throws(() => vote('outsider'), /validator/)
  vote('a')
  assert.throws(() => vote('a'), /Duplicate/)
  vote('b')
  vote('c', other)
  assert.throws(() => requireApproval(ballot, members, hash, height), /quorum/)
  vote('c')
  assert.throws(() => requireApproval(ballot, members, hash, height - 1), /delay/)
  assert.throws(() => requireApproval(ballot, members.slice(0, 3), hash, height), /approval/)
  assert.throws(() => requireApproval(ballot, members, hash, 6 + VOTE_LIFETIME), /quorum/)
  requireApproval(ballot, [...members].reverse(), hash, height)
})

test('PQ libraries isolate reviewed declarations, preserve original implementations and reject obsolete formats', async t => {
  const identity = new PqIdentity(randomBytes(64))
  t.after(() => identity.destroy())
  const creator = identity.selectedAccount
  const genesis = await createPqGenesis({ creator, target: '100', initial: '100', allocations: [{ address: creator, amount: '100' }] })
  await assert.rejects(validatePqGenesis({ ...genesis, schema: 'obsolete' }), /Invalid PQ genesis/)
  assert.ok(Object.isFrozen(genesis.libraries))
  const libraries = Object.entries(genesis.libraries)
  const referenced = new Set()
  for (const [hash, source] of libraries) assert.equal(createHash('sha256').update(source).digest('hex'), hash)
  const [key, code] = libraries[0]
  for (const invalid of [undefined, Object.fromEntries(libraries.slice(1)),
    { ...genesis.libraries, [key]: code + ' ' }, { ...genesis.libraries, extra: code }])
    await assert.rejects(validatePqGenesis({ ...genesis, libraries: invalid }), /library mismatch/)

  let originalSize = 0, linkedSize = libraries.reduce((sum, [, source]) => sum + Buffer.byteLength(source), 0)
  for (const [name, encoded] of Object.entries(genesis.bytecodes)) {
    const { contract } = new ContractMessage(encoded).decoded
    const original = name === 'dexFactory' ? utf8.encode(dexSource) : new ContractMessage(bytecodes[name]).decoded.contract
    const { hashes, body } = linkedParts(contract)
    assert.equal(linkedParts(contract).policy, 'governance')
    for (const hash of hashes) referenced.add(hash)
    assert.match(body, /^class \w+/)
    assert.doesNotMatch(body, /class Meta\b|const canonicalPair=|const MONETARY_POLICY_AUTHORITY=/)
    let restored = resolveContractSource(contract, genesis.libraries)
    // Reverse the two lifted calls and compare every byte with the reviewed input.
    if (name === 'nativeToken') {
      for (const helper of ['restoreBalances', 'restoreApprovals']) {
        const prefix = 'const ' + helper + '='
        const source = hashes.map(hash => genesis.libraries[hash]).find(code => code.startsWith(prefix))
        assert.ok(source)
        restored = restored.replace(source, '').replace(helper + '(', '(' + source.slice(prefix.length, -1) + ')(')
      }
    }
    assert.deepEqual(utf8.encode(restored), original)
    originalSize += original.length
    linkedSize += contract.length
  }
  assert.deepEqual(referenced, new Set(Object.keys(genesis.libraries)))
  assert.ok(linkedSize < originalSize)
})

test('links transitive modules once, binds arguments and rejects missing, substituted or redundant code', async t => {
  const identity = new PqIdentity(randomBytes(64))
  t.after(() => identity.destroy())
  const creator = identity.selectedAccount
  const genesis = await createPqGenesis({ creator, target: '100', initial: '100', allocations: [{ address: creator, amount: '100' }] })
  const code = "import {Token} from '@leofcoin/standards'; import {sum} from './math/sum.js'; export default class Coin extends Token { value() { return sum() } }"
  const modules = { 'math/sum.js': "import {n} from '../number.js'; export function sum(){return n+1}", 'number.js': 'export const n = 3' }
  const { contract, libraries } = compileContract(genesis, { code, modules })
  const additions = prepareLibraries(contract, genesis.libraries, libraries)
  assert.equal(additions.length, 5) // two local modules and three revised Token declarations
  const extra = compileContract(genesis, {
    code: code.replace('{sum}', '{sum,unused}'),
    modules: { ...modules, 'math/sum.js': 'export const n = 3; export function sum(){return n+1} export function unused(){return 99}' }
  })
  assert.deepEqual(extra.contract, contract)
  assert.deepEqual(extra.libraries, libraries)
  assert.equal(linkedParts(contract).body, 'class Coin extends Token { value() { return sum() } }\nreturn Coin')
  assert.ok(Object.values(libraries).some(code => code.startsWith('const restoreBalances ')))
  const args = ['Test', 'T', 18]
  const hash = await new ContractMessage({ creator, contract, constructorParameters: args }).hash()
  const check = (parts, available = genesis.libraries) => verifyDeployment(creator, [hash, contract, args, parts], available)
  const verified = await check(additions)
  const all = { ...genesis.libraries, ...verified.libraries }
  assert.deepEqual(prepareLibraries(contract, all, libraries), [])
  assert.equal((await check([], all)).source, verified.source)
  await assert.rejects(check(additions, all), /redundant/)
  await assert.rejects(check([]), /Missing/)
  await assert.rejects(check([...additions].reverse()), /hash mismatch/)
  await assert.rejects(verifyDeployment(creator, [hash, contract, [], additions], genesis.libraries), /address mismatch/)
  assert.throws(() => compileContract(genesis, { code }), /Missing contract module/)
  assert.throws(() => compileContract(genesis, { code, modules: { ...modules,
    'number.js': "import {sum} from './math/sum.js'; export const n = sum()" } }), /Circular/)
})

test('PQ genesis is deterministic, immutable, chain-ID verified, linked, and leaves bundled addresses alone', async () => {
  const pq = new PqIdentity(randomBytes(64)), original = structuredClone(addresses)
  try {
    const input = { creator: pq.selectedAccount, target: '1000000', initial: '100000',
      allocations: [{ address: pq.selectedAccount, amount: '100000' }] }
    const a = await createPqGenesis(input), b = await createPqGenesis(input)
    assert.deepEqual(a, b)
    assert.ok(a.addresses.dexFactory && a.bytecodes.dexFactory)
    assert.ok(Object.isFrozen(a) && Object.isFrozen(a.addresses) && Object.isFrozen(a.bytecodes))
    assert.deepEqual(await validatePqGenesis(JSON.parse(JSON.stringify(a))), a)
    const dex = await createPqGenesis({ ...input, dexFactory: true })
    const dexMessage = new ContractMessage(dex.bytecodes.dexFactory)
    assert.equal(await dexMessage.hash(), dex.addresses.dexFactory)
    assert.equal(dexMessage.decoded.creator, pq.selectedAccount)
    assert.deepEqual(await validatePqGenesis(JSON.parse(JSON.stringify(dex))), dex)
    const legacy = await createPqGenesis({ ...input, dexFactory: false })
    assert.equal(legacy.addresses.dexFactory, undefined)
    assert.deepEqual(await validatePqGenesis(JSON.parse(JSON.stringify(legacy))), legacy)
    assert.equal(a.chainId, dex.chainId)
    assert.notEqual(legacy.chainId, a.chainId)
    const changed = await createPqGenesis({ ...input, target: '2000000' })
    assert.notEqual(changed.chainId, a.chainId)
    for (const corrupt of [
      { ...a, chainId: changed.chainId },
      { ...a, addresses: { ...a.addresses, validators: original.validators } },
      { ...a, bytecodes: { ...a.bytecodes, validators: a.bytecodes.nativeToken } },
      { ...dex, bytecodes: { ...dex.bytecodes, dexFactory: dex.bytecodes.nativeToken } }
    ]) await assert.rejects(validatePqGenesis(corrupt), /mismatch/)
    await assert.rejects(createPqGenesis({ ...input, creator: 'classical' }), /canonical/)
    await assert.rejects(createPqGenesis({ ...input, initial: '99999' }), /allocate/)
    assert.deepEqual(addresses, original)
  } finally { pq.destroy() }
})
