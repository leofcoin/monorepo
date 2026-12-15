#!/usr/bin/env node
import { mkdir, readFile, writeFile, lstat, readdir } from 'node:fs/promises'
import { unlinkSync } from 'node:fs'
import { PQ_CHAIN_ID } from '@leofcoin/launch-chain/pq-defaults'
import { resolve, join, relative } from 'node:path'
import { homedir } from 'node:os'
import { PQ_NETWORK, formatShareableAddress, isPqIdentityProvider } from '@leofcoin/lib/pq'
import { parseUnits } from '@leofcoin/utils'
import { signTransaction, calculateFee } from '@leofcoin/lib'
import { startNode } from '@leofcoin/launch-chain/node'
import { Faucet, pqRecipient } from './service.js'
import { faucetServer } from './server.js'

const network = process.env.FAUCET_NETWORK ?? PQ_NETWORK
if (network !== PQ_NETWORK) throw new Error('The faucet requires the pinned PQ testnet')
const directory = resolve(process.env.FAUCET_DATA_DIR || join(homedir(), '.leofcoin', 'pq-faucet'))
await mkdir(directory, { recursive: true, mode: 0o700 })
const meta = await lstat(directory)
if (!meta.isDirectory() || meta.uid !== process.getuid?.() || (meta.mode & 0o077))
  throw new Error('Faucet requires a private directory owned by this user')
const lockPath = join(directory, 'faucet.lock')
try {
  await writeFile(lockPath, JSON.stringify({ pid: process.pid }), { mode: 0o600, flag: 'wx' })
} catch (error) {
  if (error.code === 'EEXIST')
    throw new Error(
      `Faucet directory is locked: ${lockPath}. Stop the existing process before starting another. After an unclean shutdown, verify no faucet process is running before removing this lock.`
    )
  throw error
}
process.once('exit', () => {
  try {
    unlinkSync(lockPath)
  } catch {}
})
const accountPath = join(directory, 'account.json')
const files = (await readdir(directory)).filter(name => name !== 'faucet.lock')
const previous = files.length ? JSON.parse(await readFile(accountPath, 'utf8')) : null
if (files.length && (previous?.network !== PQ_NETWORK || previous?.chainId !== PQ_CHAIN_ID || !previous?.address))
  throw new Error('Use a separate PQ faucet directory; never reuse Peach data')
if (previous && !files.includes('claims.json')) throw new Error('Missing payout history; restore the faucet ledger')
globalThis.wrtc = await import('@vandeurenglenn/wrtc')
const node = await startNode({
  network, root: relative(homedir(), join(directory, 'node')), initializeObserver: !previous,
  httpPort: false, wsPort: false
})
const peer = globalThis.peernet
const account = formatShareableAddress(node.account)
if ((await node.chain.getChainIdentity()).chainId !== PQ_CHAIN_ID || !peer.pqSessionEnabled ||
    peer.ledgerNetwork !== PQ_NETWORK || peer.identity?.chainId !== PQ_CHAIN_ID ||
    !isPqIdentityProvider(peer.identity) || peer.identity.selectedAccount !== node.account ||
    (previous && previous.address !== account))
  throw new Error('Faucet PQ network or identity mismatch')
const identity = peer.identity
const synced = () => node.chain.state.chain === 'loaded' && !node.chain.machine?.closed &&
  node.chain.state.sync === 'synced' && peer.pqSessionEnabled && peer.identity === identity &&
  Object.entries(peer.connections || {}).some(([id, connection]) => id !== peer.id && connection.connected)
const amount = parseUnits(process.env.FAUCET_AMOUNT || '10')
const dailyBudget = parseUnits(process.env.FAUCET_DAILY_BUDGET || '1000')
const faucet = await new Faucet({
  ledger: join(directory, 'claims.json'),
  amount,
  dailyBudget,
  adapter: {
    validateAddress: address => pqRecipient(address, node.account),
    health: async () => {
      const balance = BigInt((await node.chain.balanceOf(node.account)) || 0n)
      return {
        account,
        balance,
        ready: synced() && balance > amount
      }
    },
    quote: async (to, amount) => {
      const raw = await node.chain.createTransaction({
        from: node.account,
        to: node.chain.nativeToken,
        method: 'transfer',
        params: [pqRecipient(to, node.account), amount]
      })
      if (!synced()) throw new Error('Faucet lost sync before signing')
      const signed = await signTransaction(raw, identity)
      const fee = BigInt(await calculateFee(signed))
      if (BigInt((await node.chain.balanceOf(node.account)) || 0n) < amount + fee)
        throw new Error('Faucet balance cannot cover amount and fee')
      return { signed, fee }
    },
    submit: async (_to, _amount, quote) => {
      if (!synced()) throw new Error('Faucet lost sync before submission')
      return node.chain.sendTransaction(quote.signed)
    },
    reconciliationReady: synced,
    canonicalTip: () => node.chain.lastBlock,
    canonicalBlocks: (from, to) => node.chain.getBlocks(from, to),
    reportError: (error) => console.error('Faucet claim needs operator attention:', error)
  }
}).init()
if (!previous)
  await writeFile(accountPath, JSON.stringify({ network, chainId: PQ_CHAIN_ID, address: account }), { mode: 0o600, flag: 'wx' })
let stopping = false
let reconciliationTimer
const reconcile = async () => {
  try {
    await faucet.reconcile()
  } catch (error) {
    console.error('Faucet reconciliation failed:', error)
  } finally {
    if (!stopping) reconciliationTimer = setTimeout(reconcile, 10000)
  }
}
void reconcile()
const origins = (process.env.FAUCET_ORIGINS || 'https://leofcoin.org,https://leofcoin.github.io')
  .split(',')
  .map((value) => value.trim())
  .filter(Boolean)
const port = Number(process.env.FAUCET_PORT || 8088)
if (!Number.isSafeInteger(port) || port < 1 || port > 65535) throw new Error('Invalid faucet port')
const server = faucetServer(faucet, { origins, trustProxy: process.env.FAUCET_TRUST_PROXY === '1' })
server.listen(port, '127.0.0.1', () => {
  console.log(`PQ faucet payment address: ${account}`)
  console.log(`Back up the PQ wallet, password and claims ledger securely: ${directory}`)
  console.log(`Faucet listening on 127.0.0.1:${port}; fund this account from the testnet owner before enabling claims.`)
})
for (const signal of ['SIGTERM', 'SIGINT'])
  process.once(signal, async () => {
    stopping = true
    clearTimeout(reconciliationTimer)
    server.close()
    await faucet.flush()
    node.stop()
    process.exit(0)
  })
