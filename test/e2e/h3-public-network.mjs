import { spawn } from 'node:child_process'
import { constants } from 'node:fs'
import { lstat, mkdtemp, open, opendir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { publicChainId, publicGenesisBase64, publicStars } from '@leofcoin/lib/pq-h3-public-profile'
import { validatePqH3Genesis } from '@leofcoin/lib/pq-h3-genesis'
import { decodeH3LedgerRecord } from '@leofcoin/chain/pq-h3-ledger'

// The ordinary H3 status command is read-only: it does not create a wallet,
// expose an endpoint, start a gateway or submit a transaction. Its certified
// cache is independently replayed on every invocation, not trusted as a tip.
const network = 'leofcoin:pq-research-h3'
const cli = fileURLToPath(new URL('../../packages/launch-chain/exports/cli.js', import.meta.url))
const genesis = validatePqH3Genesis(Buffer.from(publicGenesisBase64, 'base64'), publicChainId)
const maximumRecordBytes = 256 * 1024
const maximumCacheBytes = 512 * 1024 * 1024 // per disposable observer, not a protocol limit
const maximumRecords = 100_000
const outputLimit = 64 * 1024
const cacheDirectory = root => join(root, 'certified', publicChainId.slice(-128))
const bounded = (previous, chunk) => (previous + chunk).slice(-outputLimit)
const recordName = height => String(height).padStart(16, '0') + '.bin'

export function observerMinutes(value = '30') {
  const minutes = Number(value)
  if (!Number.isFinite(minutes) || minutes <= 0 || minutes > 60) {
    throw new Error('LEOFCOIN_SOAK_MINUTES must be between 0 and 60')
  }
  return minutes
}

export function parseH3Status(output) {
  const value = label => {
    const matches = [...output.matchAll(new RegExp(`^${label}: ([^\\r\\n]+)\\r?$`, 'gm'))]
    if (matches.length !== 1) throw Error(`Missing or ambiguous H3 ${label}`)
    return matches[0][1]
  }
  if (value('network') !== network || value('chain ID') !== publicChainId) throw Error('Wrong public H3 chain')
  const heightText = value('verified height'), peersText = value('peers')
  if (!/^\d+$/.test(heightText) || !/^\d+$/.test(peersText)) throw Error('Malformed H3 observer status')
  const height = Number(heightText), peers = Number(peersText)
  // Two simultaneous observers may discover each other. Each must still have
  // another authenticated peer; observing only ourselves is not public health.
  if (!Number.isSafeInteger(height) || height < 1 || height >= maximumRecords || !Number.isSafeInteger(peers) || peers < 2) {
    throw Error(`Incomplete public H3 status: height=${heightText}, peers=${peersText}`)
  }
  return { height, peers }
}

async function checkCacheBudget(root) {
  let directory
  try { directory = await opendir(cacheDirectory(root)) } catch (error) {
    if (error.code === 'ENOENT') return
    throw error
  }
  let total = 0, count = 0
  for await (const entry of directory) {
    if (!entry.isFile() || !/^(?:\d{16}\.bin|\.tmp-[a-f0-9-]{36})$/.test(entry.name)) throw Error('Unexpected public observer cache entry')
    let info
    try { info = await lstat(join(cacheDirectory(root), entry.name)) } catch (error) {
      if (error.code === 'ENOENT' && entry.name.startsWith('.tmp-')) continue
      throw error
    }
    if (!info.isFile() || info.isSymbolicLink() || info.size > maximumRecordBytes) throw Error('Invalid bounded public observer record')
    total += info.size
    if (++count > maximumRecords || total > maximumCacheBytes) throw Error('Public H3 observer cache budget exceeded')
  }
}

async function certifiedBlockId(root, height) {
  const file = await open(join(cacheDirectory(root), recordName(height)), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const info = await file.stat()
    if (!info.isFile() || info.size < 1 || info.size > maximumRecordBytes) throw Error('Missing bounded certified block')
    const bytes = await file.readFile()
    if (bytes.length !== info.size) throw Error('Certified observer record changed while reading')
    // Structural decode derives the canonical block ID; the ordinary CLI has
    // already verified signatures, certificates and deterministic history.
    return decodeH3LedgerRecord(genesis, BigInt(height), bytes).tip.id
  } finally { await file.close() }
}

export async function assertObserverAgreement(statuses, previous, readBlock) {
  if (statuses.length !== 2) throw Error('Two independent certified observers are required')
  if (previous && statuses.some((status, i) => status.height < previous.statuses[i].height)) throw Error('Public H3 observer height regressed')
  // Public heartbeat may race samples. Compare the same certified position,
  // rather than requiring identical latest heights or an external HTTP oracle.
  const height = Math.min(...statuses.map(status => status.height))
  const [first, second] = await Promise.all([readBlock(0, height), readBlock(1, height)])
  if (!first || first !== second) throw Error(`Certified public H3 block disagreement at ${height}`)
  return { height, id: first, statuses }
}

async function runStatus(root, timeoutMs, signal, active) {
  if (signal.aborted) throw signal.reason
  // Do not inherit wallet paths, password env, gateway settings or debug flags.
  const env = Object.fromEntries(['PATH', 'HOME', 'TMPDIR', 'LANG', 'LC_ALL', 'SYSTEMROOT'].filter(key => process.env[key] !== undefined).map(key => [key, process.env[key]]))
  const child = spawn(process.execPath, [cli, 'status', '--network', network, '--chain-id', publicChainId,
    '--root', root, '--no-shell', '--no-endpoints', ...publicStars.flatMap(star => ['--star', star])],
  { stdio: ['ignore', 'pipe', 'pipe'], detached: process.platform !== 'win32', env })
  let stdout = '', stderr = '', failure, killTimer, checking = false, finished = false
  child.stdout.on('data', chunk => { stdout = bounded(stdout, chunk) })
  child.stderr.on('data', chunk => { stderr = bounded(stderr, chunk) })
  const kill = name => {
    try { if (child.pid && process.platform !== 'win32') process.kill(-child.pid, name); else child.kill(name) } catch (error) {
      if (error.code !== 'ESRCH') throw error
    }
  }
  const stop = error => {
    if (failure || finished) return
    failure = error
    kill('SIGTERM')
    killTimer = setTimeout(() => kill('SIGKILL'), 5000)
  }
  active.add(stop)
  const abort = () => stop(signal.reason)
  signal.addEventListener('abort', abort, { once: true })
  const timer = setTimeout(() => stop(Error('Public H3 status process timed out')), timeoutMs)
  const budgetTimer = setInterval(async () => {
    if (checking || failure || finished) return
    checking = true
    try { await checkCacheBudget(root) } catch (error) { stop(error) } finally { checking = false }
  }, 10_000)
  try {
    const result = await new Promise((resolve, reject) => {
      child.once('error', error => { finished = true; reject(error) })
      child.once('close', (code, signal) => { finished = true; resolve({ code, signal }) })
    })
    if (failure) throw failure
    if (result.code !== 0 || result.signal) throw Error(`H3 status exited ${result.code}/${result.signal}: ${stderr.slice(-4000)}`)
    await checkCacheBudget(root)
    return parseH3Status(stdout)
  } finally {
    clearTimeout(timer); clearTimeout(killTimer); clearInterval(budgetTimer)
    signal.removeEventListener('abort', abort); active.delete(stop)
    if (failure) kill('SIGKILL') // terminate this disposable process group only
  }
}

export async function runPublicH3Observers(minutes = observerMinutes(process.env.LEOFCOIN_SOAK_MINUTES)) {
  const durationMs = observerMinutes(minutes) * 60_000
  const deadline = Date.now() + durationMs + 12 * 60_000
  const controller = new AbortController(), active = new Set(), roots = []
  const cancel = () => controller.abort(Error('Public H3 observation interrupted'))
  process.once('SIGINT', cancel); process.once('SIGTERM', cancel)
  let previous
  const probe = async () => {
    let statuses
    for (let attempt = 0; attempt < 2; attempt++) {
      if (controller.signal.aborted) throw controller.signal.reason
      const remaining = Math.min(8 * 60_000, deadline - Date.now())
      if (remaining <= 0) throw Error('Public H3 observation deadline reached')
      // Let both children finish before retrying against their own persisted
      // caches: never create concurrent writers to a cache or suppress a fork.
      const results = await Promise.allSettled(roots.map(root => runStatus(root, remaining, controller.signal, active)))
      const failed = results.filter(result => result.status === 'rejected')
      if (!failed.length) { statuses = results.map(result => result.value); break }
      if (attempt || controller.signal.aborted || failed.some(result => /cache budget|cache entry|bounded public observer|Wrong public H3 chain|Malformed H3 observer status|Missing or ambiguous H3/.test(result.reason?.message))) {
        throw new AggregateError(failed.map(result => result.reason), 'Public H3 peer observation failed')
      }
      console.warn('Transient public H3 connection failure; reconnecting once with isolated certified caches')
      await delay(5000, undefined, { signal: controller.signal })
    }
    const agreement = await assertObserverAgreement(statuses, previous, (index, height) => certifiedBlockId(roots[index], height))
    console.log(`public H3 certified agreement: ${agreement.height}:${agreement.id}; authenticated peers ${statuses.map(s => s.peers).join('/')}; heights ${statuses.map(s => s.height).join('/')}`)
    previous = agreement
    return agreement
  }
  try {
    for (const index of [0, 1]) roots.push(await mkdtemp(join(tmpdir(), `leofcoin-public-h3-${index}-`)))
    const initial = await probe()
    const soakEnd = Date.now() + durationMs
    do {
      await delay(Math.min(60_000, Math.max(0, soakEnd - Date.now())), undefined, { signal: controller.signal })
      await probe() // ordinary status exits, then reconnects/replays the same cache
    } while (Date.now() < soakEnd)
    if (previous.height <= initial.height) throw Error('No new certified public H3 height during observation')
    console.log(`public H3 observer recovery and progress verified: ${initial.height} → ${previous.height}`)
  } finally {
    controller.abort(Error('Closing public observers'))
    for (const stop of active) stop(controller.signal.reason)
    process.removeListener('SIGINT', cancel); process.removeListener('SIGTERM', cancel)
    await Promise.all(roots.map(root => rm(root, { recursive: true, force: true })))
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) await runPublicH3Observers()
