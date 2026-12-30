import assert from 'node:assert/strict'
import { execFileSync, fork } from 'node:child_process'
import { once } from 'node:events'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import test from 'node:test'
import Server from '@netpeer/swarm/server'
import { createPqGenesis } from '@leofcoin/lib/pq-genesis'
import { encodePqPaymentAddress, pqPublicKey } from '@leofcoin/lib/pq'
import { fileURLToPath } from 'node:url'

test('standalone server uses one registry copy of each locked transport', async () => {
  const lock = JSON.parse(await readFile(new URL('./package-lock.json', import.meta.url), 'utf8'))
  for (const name of ['@leofcoin/peernet', '@netpeer/swarm']) {
    const key = 'node_modules/' + name
    const copies = Object.keys(lock.packages).filter(path => path === key || path.endsWith('/' + key))
    assert.deepEqual(copies, [key], name)
    const installed = lock.packages[key]
    assert.ok(installed.resolved.startsWith('https://registry.npmjs.org/' + name + '/'))
    assert.equal(installed.version, lock.packages[''].dependencies[name])
  }
})

async function initializePqWallet({ root }) {
  const cli = fileURLToPath(new URL('./cli.js', import.meta.resolve('@leofcoin/launch-chain/node')))
  execFileSync(process.execPath, [cli, 'pq-wallet-init', '--network', 'leofcoin:pq', '--root', root], { timeout: 15_000 })
  const { address: account } = JSON.parse(await readFile(join(root, 'pq-wallet.json'), 'utf8'))
  return { account, paymentAddress: encodePqPaymentAddress(pqPublicKey(account)) }
}

test('SPQ validator and independent node agree on a real transfer after cold sync and restart',
  { timeout: 150_000 }, async t => {
    const root = await mkdtemp(join(tmpdir(), 'lfc-spq-'))
    const server = new Server(0)
    const children = new Set()
    async function stop(child) {
      if (!children.delete(child) || child.exitCode !== null || child.signalCode !== null) return
      const exited = once(child, 'exit')
      child.kill('SIGKILL')
      await exited
    }
    t.after(async () => {
      await Promise.all([...children].map(stop))
      await server.close()
      await rm(root, { recursive: true, force: true })
    })
    await server.ready
    const star = 'ws://127.0.0.1:' + server.address().port
    const creator = await initializePqWallet({ root: join(root, 'validator') })
    const recipient = await initializePqWallet({ root: join(root, 'observer') })
    const amount = '1000000000000000000000000'
    const genesis = await createPqGenesis({ creator: creator.account, target: amount, initial: amount,
      allocations: [{ address: creator.account, amount }] })
    const file = join(root, 'genesis.json')
    await writeFile(file, JSON.stringify(genesis))
    async function launch(role, expectedHash = '') {
      const child = fork(new URL('./fixtures/pq-network-peer.js', import.meta.url),
        [role, join(root, role), file, star, recipient.paymentAddress, expectedHash], { execArgv: [] })
      children.add(child)
      const info = await new Promise((resolve, reject) => {
        child.once('error', reject)
        child.once('exit', code => reject(new Error(role + ' exited before synchronization: ' + code)))
        child.once('message', resolve)
      })
      assert.equal(info.chainId, genesis.chainId)
      assert.equal(info.account, role === 'validator' ? creator.account : recipient.account)
      assert.match(info.id, /^pq-peer1:[0-9a-f]{128}$/)
      assert.ok(server.peers.has(info.id))
      return { child, ...info }
    }
    const validator = await launch('validator')
    const first = await launch('observer', validator.hash)
    assert.deepEqual(first.peers, [validator.id])
    assert.notEqual(first.id, validator.id)
    await stop(first.child)
    for (let i = 0; i < 100 && server.peers.has(first.id); i++) await delay(50)
    assert.ok(!server.peers.has(first.id))
    const restarted = await launch('observer', validator.hash)
    assert.equal(restarted.id, first.id)
    assert.deepEqual(restarted.peers, [validator.id])
  })

test('four independent SPQ validators require three signatures and recover after loss of two processes',
  { timeout: 300_000 }, async t => {
    const root = await mkdtemp(join(tmpdir(), 'lfc-pq-quorum-'))
    const server = new Server(0)
    const nodes = new Map()
    const dirs = [0,1,2,3].map(i => join(root, 'node-' + i))
    async function stop(i) {
      const child = nodes.get(i)
      nodes.delete(i)
      if (!child || child.exitCode !== null || child.signalCode !== null) return
      const exit = once(child, 'exit')
      child.kill('SIGKILL')
      await exit
    }
    t.after(async () => {
      await Promise.all([...nodes.keys()].map(stop))
      await server.close()
      await rm(root, { recursive: true, force: true })
    })
    await server.ready
    const star = 'ws://127.0.0.1:' + server.address().port
    const wallets = dirs.map(root => initializePqWallet({ root }))
    const profiles = await Promise.all(wallets)
    const amount = '1000000000000000000000000'
    const supply = String(BigInt(amount) * 4n)
    const genesis = await createPqGenesis({ creator: profiles[0].account, initial: supply, target: supply,
      allocations: profiles.map(({ account }) => ({ address: account, amount })) })
    const file = join(root, 'genesis.json')
    await writeFile(file, JSON.stringify(genesis))
    function rpc(i, action) {
      const child = nodes.get(i)
      return new Promise((resolve, reject) => {
        const finish = (error, value) => {
          clearTimeout(timer)
          child.off('exit', exited); child.off('message', received); child.off('error', failed)
          if (error) reject(error)
          else resolve(value)
        }
        const exited = code => finish(Error('PQ node ' + i + ' exited: ' + code))
        const received = value => finish(null, value)
        const failed = error => finish(error)
        const timer = setTimeout(() => finish(Error('PQ node ' + i + ' timed out: ' + action)), 60000)
        child.once('exit', exited); child.once('message', received); child.once('error', failed)
        if (action) child.send(action)
      })
    }
    async function converge(height, validators) {
      const deadline = Date.now() + 65000
      let states
      do {
        states = await Promise.all([...nodes.keys()].map(i => rpc(i, 'status')))
        if (states.every(s => s.height === height && s.validators === validators &&
            s.peers === nodes.size - 1 && s.state !== 'syncing')) {
          assert.equal(new Set(states.map(s => s.hash)).size, 1)
          assert.equal(new Set(states.map(s => s.id)).size, nodes.size)
          return states
        }
        await delay(200)
      } while (Date.now() < deadline)
      assert.fail('Failed to converge: ' + JSON.stringify(states))
    }
    async function launch(i) {
      nodes.set(i, fork(new URL('./fixtures/pq-quorum-peer.js', import.meta.url),
        [dirs[i], file, star, profiles[3].paymentAddress], { execArgv: [] }))
      assert.equal((await rpc(i)).ready, true)
    }
    await launch(0)
    await rpc(0, 'activate')
    let height = -1
    for (let i = 1; i < 4; i++) {
      await launch(i)
      await converge(height, i)
      await rpc(i, 'register')
      height += 2 // approve stake and register
      await converge(height, i + 1)
      assert.equal((await rpc(i, 'activate')).votes, 0)
    }
    // Parent-scoped eligibility: the next header installs all four voters.
    await rpc(0, 'transfer')
    const all = await converge(++height, 4)
    assert.ok(all.every(s => s.eligible === 4))
    const order = [0,1,2,3].sort((a,b) => profiles[a].account < profiles[b].account ? -1 : 1)
    const proposer = order[(height + 1) % 4]
    const [offline, observer] = order.filter(i => i !== proposer && i !== 0)
    await Promise.all([stop(offline), stop(observer)])
    await converge(height, 4)
    const before = await rpc(proposer, 'status')
    await rpc(0, 'transfer')
    await delay(4000)
    const minority = await rpc(proposer, 'status')
    assert.ok(minority.proposals > before.proposals)
    assert.equal(minority.height, height)
    await launch(offline)
    await converge(height, 4)
    await rpc(offline, 'activate')
    const majority = await converge(++height, 4)
    assert.ok(majority.every(s => s.signatures >= 3))
    await launch(observer)
    await converge(height, 4)
    assert.equal((await rpc(observer, 'status')).votes, 0)
    await rpc(0, 'transfer')
    const recovered = await converge(++height, 4)
    assert.equal((await rpc(observer, 'status')).votes, 0, 'a registered observer must never sign')
    assert.deepEqual(recovered.map(s => s.id).sort(), all.map(s => s.id).sort())
  })
