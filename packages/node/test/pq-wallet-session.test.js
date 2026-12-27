import assert from 'node:assert/strict'
import { test } from 'node:test'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { createTransactionHash, signTransaction, validateTransactionResourceLimits } from '@leofcoin/lib'
import { fromBase58 } from '@vandeurenglenn/typed-array-utils'
import * as pq from '../../chain/exports/browser/pq.js'
import BrowserNode from '../../chain/exports/browser/node-browser.js'
import { PqWalletSession, assertPqWalletPackage, installPqStoreScope } from '../src/controllers/pq-wallet-session.js'

const packageDir = process.env.LEOFCOIN_PQ_WALLET_PACKAGE_DIR
if (!packageDir && process.env.LEOFCOIN_REQUIRE_PQ_WALLET_TESTS === '1')
  throw new Error('LEOFCOIN_PQ_WALLET_PACKAGE_DIR must point to a built wallet v8.0.0 package')
const password = 'Synthetic isolated fixture password only!'
const walletPackage = packageDir ? await import(pathToFileURL(join(packageDir, 'exports/index.js')).href) : undefined
const createSession = () => new PqWalletSession({ walletPackage, pq, signTransaction, validateTransactionResourceLimits })
const genesisFor = address => pq.createPqGenesis({ creator: address, target: '1000', initial: '1000',
  allocations: [{ address, amount: '1000' }] })

// Always tested: never infer a PQ provider from the currently installed classical package.
test('isolated PQ session rejects old or partial provider packages', () => {
  assert.throws(() => assertPqWalletPackage({ PQ_NETWORK: 'leofcoin:pq', PqWallet: class {} }), /v8 package is required/)
  assert.throws(() => new PqWalletSession({ walletPackage: {} }), /fallback is forbidden/)
})

test('physical PQ browser store names isolate every wallet, chain and account without classical directories', async () => {
  const id = 'lfc-pq-id-v1-' + '11'.repeat(32)
  const chainId = 'lfc:' + '22'.repeat(32)
  const makeRealm = () => {
    const opened = []
    const realm = { Peernet: class {
      stores = []
      async addStore(name, prefix, root, isPrivate) {
        if (!isPrivate) this.stores.push(name)
        realm[`${name}Store`] ||= { name }
        opened.push([name, isPrivate])
      }
    } }
    return { opened, realm }
  }
  assert.throws(() => installPqStoreScope(chainId + '\n', id, makeRealm().realm), /Invalid PQ storage identity/)
  assert.throws(() => installPqStoreScope(chainId, id + '\n', makeRealm().realm), /Invalid PQ storage identity/)
  const { realm, opened } = makeRealm()
  installPqStoreScope(chainId, id, realm)
  const peer = new realm.Peernet()
  await assert.rejects(peer.addStore('wallet\n','lfc','ignored'),/Invalid PQ store name/)
  await peer.addStore('wallet', 'lfc', 'ignored')
  await peer.addStore('account', 'lfc', 'ignored')
  await peer.addStore('block', 'lfc', 'ignored')
  assert.equal(opened.length, 3)
  assert.deepEqual(peer.stores, ['block'])
  assert.deepEqual(opened.map(([name, privateStore]) => [name.split('-pq-')[0], privateStore]),
    [['wallet', true], ['account', true], ['block', false]])
  for (const [name] of opened) {
    assert.match(name, /-pq-[0-9a-f]{64}-[0-9a-f]{64}$/)
    assert.equal(realm[`${name}Store`], realm[`${name.split('-pq-')[0]}Store`])
  }
  assert.throws(() => installPqStoreScope(chainId, id, realm), /fresh dedicated/)
  const other = makeRealm()
  installPqStoreScope(chainId, 'lfc-pq-id-v1-' + '33'.repeat(32), other.realm)
  await new other.realm.Peernet().addStore('wallet', 'lfc', 'ignored')
  assert.notEqual(other.realm.walletStore.name, realm.walletStore.name)
  const collision = makeRealm()
  collision.realm.walletStore = { name: 'classical-wallet' }
  installPqStoreScope(chainId, id, collision.realm)
  await assert.rejects(new collision.realm.Peernet().addStore('wallet', 'lfc', 'ignored'), /different browser store/)
  assert.deepEqual(collision.opened, [], 'refuse before opening a physical directory')
})

test('v8 LFR2 creation, recovery and encrypted profile selection are deterministic and atomic', { skip: !walletPackage }, async t => {
  const session = createSession()
  t.after(() => session.destroy())
  const { recovery, profile } = await session.create(password, 17)
  const initial = session.status
  assert.equal(recovery.split(' ').length, 30)
  assert.equal(initial.accountIndex, 17)
  assert.equal(profile.address, initial.address)
  assert.equal(profile.walletId, initial.walletId)
  assert.equal(Object.hasOwn(profile, 'seed'), false)
  assert(!JSON.stringify(profile).includes(recovery))
  await assert.rejects(session.selectProfile(profile, 'incorrect but sufficiently long'), /./)
  assert.deepEqual(session.status, initial, 'a failed import must not replace the live wallet')
  await assert.rejects(session.selectProfile({ ...profile, accountIndex: 18 }, password), /profile/)
  assert.deepEqual(session.status, initial)
  await assert.rejects(session.recover('old invalid mnemonic', password), /recovery phrase/)
  assert.deepEqual(session.status, initial)
  assert.equal((await session.recover(recovery, password)).profile.address, initial.address)
  const another = await session.create(password, 18)
  assert.notEqual(another.profile.address, initial.address)
  await session.selectProfile(JSON.stringify(profile), password)
  assert.equal(session.status.address, initial.address)
  assert.equal(session.status.accountIndex, 17)
  session.destroy()
  assert.equal(session.status.state, 'closed')
  await assert.rejects(session.create(password), /session is closed/)
})

test('verified genesis binds transfers to the exact PQ chain and rejects downgrade, invalid inputs and foreign signatures', { skip: !walletPackage }, async t => {
  const session = createSession(), other = createSession()
  t.after(() => { session.destroy(); other.destroy() })
  await session.create(password)
  await other.create(password)
  const recipient = other.status.address
  const transfer = { recipient, amount: '10', nonce: 1, timestamp: 1000 }
  await assert.rejects(session.signTransfer(transfer), /verified PQ genesis/)
  const genesis = await genesisFor(session.status.address), foreign = await genesisFor(recipient)
  await assert.rejects(session.bindGenesis(genesis, foreign.chainId), /trusted PQ chain ID/)
  assert.equal(session.status.state, 'unbound')
  await assert.rejects(session.bindGenesis({ ...genesis, network: 'leofcoin:mainnet' }, genesis.chainId), /genesis/)
  await session.bindGenesis(JSON.stringify(genesis), genesis.chainId)
  await assert.rejects(session.bindGenesis(foreign, foreign.chainId), /already bound/)
  for (const invalid of [{ recipient: 'classical' }, { amount: '1.2' }, { amount: '1\n' }, { amount: '0' }, { nonce: 0 }, { nonce: 1.5 }, { timestamp: NaN }])
    await assert.rejects(session.signTransfer({ ...transfer, ...invalid }), /./)
  const result = await session.signTransfer(transfer)
  const { transaction, chainId, network } = result
  assert.equal(network, 'leofcoin:pq')
  assert.equal(chainId, genesis.chainId)
  assert.equal(transaction.to, genesis.addresses.nativeToken)
  assert.deepEqual(transaction.params, [recipient, '10'])
  const signature = fromBase58(transaction.signature)
  assert.equal(signature.length, 4627)
  const digest = await createTransactionHash(transaction)
  assert.equal(pq.verifyPqDigest(session.status.address, signature, digest, chainId), true)
  assert.equal(pq.verifyPqDigest(session.status.address, signature, digest, foreign.chainId), false)
  assert.equal(pq.verifyPqDigest(recipient, signature, digest, chainId), false)
  const altered = await createTransactionHash({ ...transaction, params: [recipient, '11'] })
  assert.equal(pq.verifyPqDigest(session.status.address, signature, altered, chainId), false)
})

test('private runtime options disable discovery, one bound wallet/chain per realm and no implicit launch', { skip: !walletPackage }, async t => {
  const session = createSession()
  t.after(() => session.destroy())
  await session.create(password)
  const genesis = await genesisFor(session.status.address)
  await session.bindGenesis(genesis, genesis.chainId)
  let starts = 0
  class Node { constructor(options) {
    starts++
    assert.equal(options.network, 'leofcoin:pq')
    assert.equal(options.autoStart, false)
    assert.deepEqual(options.stars, [])
    assert.equal(options.genesis.chainId, genesis.chainId)
    assert.equal(options.identity.scheme, 'ML-DSA-87:v1')
    assert.match(options.root, /^\.leofcoin\/pq-browser\/[0-9a-f]{64}\/lfc-pq-id-v1-/)
  } }
  class Chain { ready = Promise.resolve(true); async getChainIdentity() { return { network: pq.PQ_NETWORK, chainId: genesis.chainId } } }
  const locks = { request: async (_key, _options, callback) => callback({}) }
  const realm = { Peernet: class { async addStore() {} } }
  await assert.rejects(session.startLocalNode({ Node, Chain, locks, realm, stars: ['wss://public.example'] }), /offline discovery/)
  await assert.rejects(session.startLocalNode({ Node, Chain, locks, realm, stars: ['ws://127.0.0.1:12345'] }), /offline discovery/)
  assert.equal(starts, 0)
  await session.startLocalNode({ Node, Chain, locks, realm })
  assert.equal(starts, 1)
  assert.equal(session.status.state, 'running')
  await assert.rejects(session.create(password), /reload/i)
  await assert.rejects(session.bindGenesis(genesis, genesis.chainId), /reload/i)
  await assert.rejects(session.startLocalNode({ Node, Chain, locks, realm }), /reload/i)
})

test('actual browser Node constructor reaches the validated PQ provider seam, and startup failure seals the session', { skip: !walletPackage }, async t => {
  const globalNames = ['Peernet', 'localStorage', 'navigator']
  const previous = new Map(globalNames.map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]))
  t.after(() => {
    for (const [key, descriptor] of previous) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor)
      else delete globalThis[key]
    }
  })
  const session = createSession()
  t.after(() => session.destroy())
  await session.create(password)
  const genesis = await genesisFor(session.status.address)
  await session.bindGenesis(genesis, genesis.chainId)
  const entries = new Map()
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: {
    getItem: key => entries.get(key) ?? null, setItem: (key, value) => entries.set(key, value)
  } })
  const locks = { request: async (_key, _options, callback) => callback({}) }
  Object.defineProperty(globalThis, 'navigator', { configurable: true, value: { locks } })
  let reached = false
  globalThis.Peernet = class {
    static discoveryProtocolVersion = 3
    async addStore() {}
    constructor(options) {
      reached = true
      assert.equal(options.identity.scheme, 'ML-DSA-87:v1')
      assert.equal(options.identity.chainId, genesis.chainId)
      assert.equal(options.chainId, genesis.chainId)
      assert.deepEqual(options.stars, [])
      throw new Error('test seam reached; no browser storage or transport opened')
    }
  }
  await assert.rejects(session.startLocalNode({ Node: BrowserNode, Chain: class {}, locks }), /test seam reached/)
  assert.equal(reached, true)
  assert.equal(session.status.state, 'failed')
  assert.equal(session.status.address, undefined)
  await assert.rejects(session.signTransfer({}), /live wallet/)
  await assert.rejects(session.create(password), /reload/i)
})
