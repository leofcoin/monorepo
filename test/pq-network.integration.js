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

async function initializePqWallet({ root }) {
  const cli = fileURLToPath(new URL('./cli.js', import.meta.resolve('@leofcoin/launch-chain/node')))
  execFileSync(process.execPath, [cli, 'pq-wallet-init', '--root', root], { timeout: 15_000 })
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
