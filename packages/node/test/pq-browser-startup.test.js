import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import ts from 'typescript'
import { assertClassicalWalletStartup } from '../src/controllers/wallet-bootstrap.js'

import { assertPqStartup, browserPqSession } from '../src/controllers/pq-browser.js'

const source = readFileSync(new URL('../src/screens/login.ts', import.meta.url), 'utf8')
const ast = ts.createSourceFile('login.ts', source, ts.ScriptTarget.Latest, true)
const login = ast.statements.find(node => ts.isClassDeclaration(node) && node.name?.text === 'LoginScreen')
const method = login.members.find(member => member.name?.getText(ast) === 'loadChain')
const ownedMethod = login.members.find(member => member.name?.getText(ast) === '#startOwnedChain')
const script = ts.transpileModule(`class LoginScreen {
  calls = []
  async #spawnChain(password) { this.calls.push(['chain', password]) }
  async #spawnEndpoint(direct) { this.calls.push(['endpoint', direct]) }
  ${method.getText(ast)}
}`, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText

function fixture(wallet, existingChain, key = 'peach') {
  const events = []
  const document = { querySelector: () => ({ wallet }) }
  const globals = { chain: existingChain }
  const pubsub = { publish: (name, value) => events.push([name, value]) }
  const Login = new Function('document', 'globalThis', 'pubsub', 'console', 'assertClassicalWalletStartup',
    'getSelectedNetwork', 'assertPqStartup', 'getBrowserTestnetResetFailure', `${script}; return LoginScreen`)(
    document, globals, pubsub, { log() {} }, assertClassicalWalletStartup, () => ({ key }), assertPqStartup, () => ''
  )
  return { login: new Login(), events }
}

test('PQ wallets cannot start or reuse a classical browser node or remote endpoint', async () => {
  for (const direct of [true, false]) {
    for (const existingChain of [undefined, {}]) {
      for (const wallet of [
        { identity: { format: 'leofcoin:pq-wallet-profile' }, selectedAccount: 'account' },
        { identity: {}, selectedAccount: 'lfc-pq1:account' }
      ]) {
        const { login, events } = fixture(wallet, existingChain)
        await login.loadChain('credential-must-not-be-forwarded', direct)
        assert.deepEqual(login.calls, [])
        assert.equal(events.length, 1)
        assert.equal(events[0][0], 'node:start-error')
        assert.match(events[0][1], /reviewed genesis.*isolated, chain-scoped runtime/)
        assert.doesNotMatch(events[0][1], /credential-must-not-be-forwarded/)
      }
    }
  }
})

test('classical login keeps its existing node and remote startup behavior', async () => {
  const wallet = { identity: { multiWIF: 'encrypted' }, selectedAccount: 'classical-account' }
  const local = fixture(wallet)
  await local.login.loadChain('password')
  assert.deepEqual(local.login.calls, [['chain', 'password']])
  const remote = fixture(wallet)
  await remote.login.loadChain('password', false)
  assert.deepEqual(remote.login.calls, [['endpoint', false]])
  const existing = fixture(wallet, {})
  await existing.login.loadChain('password')
  assert.deepEqual(existing.login.calls, [])
  assert.deepEqual(existing.events, [])
})

test('a queued owner rechecks its wallet before acquiring a lease or opening stores', async () => {
  const script = ts.transpileModule(`class Owner {
    ${ownedMethod.getText(ast)}
    run(password) { return this.#startOwnedChain(password) }
  }`, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText
  let leases = 0
  const document = { querySelector: () => ({ wallet: { identity: { format: 'leofcoin:pq-wallet-profile' } } }) }
  const Owner = new Function('document', 'assertClassicalWalletStartup', 'acquireBrowserStorageLease',
    `${script}; return Owner`)(document, assertClassicalWalletStartup, async () => { leases++ })
  await assert.rejects(new Owner().run('credential'), /isolated, chain-scoped runtime/)
  assert.equal(leases, 0)
})

test('PQ starts only locally with a matching selection and no credential', async () => {
  const wallet = { identity: { format: 'leofcoin:pq-wallet-profile', network: 'leofcoin:pq', address: 'account' },
    selectedAccount: 'account', selectedAccountIndex: 0, accounts: [['PQ', 'account', 'account']] }
  const { login, events } = fixture(wallet, undefined, 'pq')
  await login.loadChain(undefined, false)
  await login.loadChain('do-not-forward')
  assert.equal(events.filter(([name]) => name === 'node:start-error').length, 2)
  await login.loadChain(undefined)
  assert.deepEqual(login.calls, [['chain', undefined]])
})

test('browser routing is device-specific, stable across tabs and wipes the input seed', async () => {
  const identity = { deriveRoutingStorageKey: () => new Uint8Array(32).fill(7) }
  const device = () => ({ getItem() { return this.value ?? null }, setItem(_, value) { this.value = value } })
  let input
  const sdk = { createPqSession(seed, options) {
    assert.equal(options.allowExperimental, true)
    input = seed
    return seed.slice()
  } }
  const store = device()
  const first = await browserPqSession(sdk, identity, store)
  assert.deepEqual(input, new Uint8Array(32))
  assert.deepEqual(first, await browserPqSession(sdk, identity, store))
  assert.notDeepEqual(first, await browserPqSession(sdk, identity, device()))
})
