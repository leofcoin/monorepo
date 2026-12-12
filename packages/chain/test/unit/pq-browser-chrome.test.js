import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { extname, join, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import test from 'node:test'

test('real browser PQ nodes isolate stores, ownership and restart', {
  skip: !process.env.CHROME_BIN, timeout: 90000
}, async t => {
  const root = fileURLToPath(new URL('../../../', import.meta.url))
  const roots = {
    '/chain/': resolve(root, 'chain/exports/browser'),
    '/storage/': resolve(root, 'storage/exports'),
    '/workers/': resolve(root, 'workers/exports/browser')
  }
  const chainBundle = await readFile(join(roots['/chain/'], 'chain.js'), 'utf8')
  const signatureImport = chainBundle.match(/import \{([^}]*)\} from '(\.\/identity-signature-[^']+)'/)
  const signatureExport = signatureImport?.[1].match(/(?:^|,)\s*(\w+) as signTransaction(?:,|$)/)?.[1]
  if (!signatureExport) throw new Error('Browser chain bundle does not expose its transaction signing dependency')
  const server = createServer(async (request, response) => {
    const path = new URL(request.url, 'http://localhost').pathname
    if (path === '/') return response.end('<title>PQ browser isolation</title>')
    if (path === '/sign.js') {
      response.setHeader('content-type', 'text/javascript')
      return response.end(`export { ${signatureExport} as signTransaction } from '/chain/${signatureImport[2].slice(2)}'`)
    }
    if (path === '/realm') {
      response.setHeader('content-type', 'text/html')
      return response.end(`<script>
        window.loaded = (async () => {
          const { PqIdentity, PQ_NETWORK, createPqGenesis } = await import('/chain/pq.js')
          const { default: BrowserNode } = await import('/chain/node-browser.js')
          window.boot = async target => {
            const identity = new PqIdentity(new Uint8Array(64).fill(7))
            const genesis = await createPqGenesis({ creator: identity.selectedAccount, target,
              initial: '1000000000000000000000000',
              allocations: [{ address: identity.selectedAccount, amount: '1000000000000000000000000' }] })
            const config = { network: PQ_NETWORK, identity, genesis, stars: [], autoStart: false }
            await new BrowserNode(config)
            window.config = config
            return genesis.chainId
          }
          window.startChain = async () => {
            const { default: Chain } = await import('/chain/chain.js')
            const chain = new Chain(window.config)
            await chain.ready
            window.chain = chain
            const validators = await chain.staticCall(window.config.genesis.addresses.validators, 'validators')
            return validators.length === 1 && validators[0] === window.config.identity.selectedAccount
          }
          window.transfer = async () => {
            const { signTransaction } = await import('/sign.js')
            const recipient = new PqIdentity(new Uint8Array(64).fill(7), PQ_NETWORK, 1)
            const { identity, genesis } = window.config
            await window.chain.participate(identity.selectedAccount)
            const signed = await signTransaction({ from: identity.selectedAccount, to: genesis.addresses.nativeToken,
              method: 'transfer', params: [recipient.selectedAccount, 100n], nonce: 1, timestamp: 1000 }, identity)
            const pending = await window.chain.sendTransaction(signed)
            await pending.wait
            return String(await window.chain.staticCall(genesis.addresses.nativeToken, 'balanceOf', [recipient.selectedAccount]))
          }
          window.recipientBalance = async () => {
            const recipient = new PqIdentity(new Uint8Array(64).fill(7), PQ_NETWORK, 1)
            return String(await window.chain.staticCall(window.config.genesis.addresses.nativeToken, 'balanceOf', [recipient.selectedAccount]))
          }
        })()
      </script>`)
    }
    const entry = Object.entries(roots).find(([prefix]) => path.startsWith(prefix))
    if (!entry) return response.writeHead(404).end()
    const [prefix, directory] = entry
    const file = resolve(directory, path.slice(prefix.length))
    if (!file.startsWith(directory + sep)) return response.writeHead(403).end()
    try {
      response.setHeader('content-type', extname(file) === '.js' ? 'text/javascript' : 'application/octet-stream')
      response.end(await readFile(file))
    } catch { response.writeHead(404).end() }
  }).listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => { server.closeAllConnections(); server.close() })
  const profile = await mkdtemp(join(tmpdir(), 'leofcoin-pq-browser-'))
  const chrome = spawn(process.env.CHROME_BIN, [
    ...(process.env.PQ_CHROME_NO_SANDBOX === '1' ? ['--no-sandbox'] : []),
    '--headless=new', '--no-first-run', '--no-default-browser-check', '--disable-background-networking',
    '--disable-crash-reporter', '--remote-debugging-port=0', `--user-data-dir=${profile}`, 'about:blank'
  ], { env: { ...process.env, TMPDIR: profile }, stdio: ['ignore', 'ignore', 'pipe'] })
  const closed = new Promise(resolve => chrome.once('close', resolve))
  t.after(async () => {
    if (chrome.exitCode === null && chrome.signalCode === null) chrome.kill()
    await closed
    await rm(profile, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 })
  })
  const endpoint = await new Promise((resolve, reject) => {
    let output = ''
    const timer = setTimeout(() => reject(new Error(`Chrome startup timed out: ${output.trim()}`)), 45000)
    chrome.once('error', error => { clearTimeout(timer); reject(error) })
    chrome.once('close', (code, signal) => {
      clearTimeout(timer)
      reject(new Error(`Chrome exited before its debugger was ready (${code ?? signal}): ${output.trim()}`))
    })
    chrome.stderr.on('data', chunk => {
      output = (output + chunk).slice(-8192)
      const match = output.match(/DevTools listening on (ws:\/\/[^\s]+)/)
      if (match) { clearTimeout(timer); resolve(match[1]) }
    })
  })
  const base = endpoint.replace('ws:', 'http:').split('/devtools/')[0]
  const targets = await (await fetch(`${base}/json/list`, { signal: AbortSignal.timeout(10000) })).json()
  const socket = new WebSocket(targets.find(target => target.type === 'page').webSocketDebuggerUrl)
  await once(socket, 'open')
  t.after(() => socket.close())
  let nextId = 0
  const pending = new Map()
  socket.onmessage = event => {
    const message = JSON.parse(event.data), item = pending.get(message.id)
    if (!item) return
    pending.delete(message.id)
    message.error ? item.reject(new Error(message.error.message)) : item.resolve(message.result)
  }
  const call = (method, params = {}) => new Promise((resolve, reject) => {
    const id = ++nextId
    pending.set(id, { resolve, reject })
    socket.send(JSON.stringify({ id, method, params }))
  })
  const evaluate = async expression => {
    const result = await call('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true })
    if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description || result.exceptionDetails.text)
    return result.result.value
  }
  await call('Page.navigate', { url: `http://localhost:${server.address().port}/` })
  await new Promise(resolve => setTimeout(resolve, 300))
  const result = await evaluate(`(async () => {
    const create = async () => {
      const frame = document.createElement('iframe')
      frame.src = '/realm'
      document.body.append(frame)
      await new Promise((resolve, reject) => { frame.onload = resolve; frame.onerror = reject })
      await frame.contentWindow.loaded
      return frame
    }
    const flat = new (await import('/storage/storage.js')).default('data')
    await flat.init(); await flat.put('marker', 'flat')
    const a = await create(), b = await create(), duplicate = await create()
    const targetA = '1000000000000000000000000', targetB = '2000000000000000000000000',
      targetC = '3000000000000000000000000'
    a.contentWindow.Peernet = class { constructor() { throw new Error('Untrusted SDK was used') } }
    const idA = await a.contentWindow.boot(targetA)
    const idB = await b.contentWindow.boot(targetB)
    const stores = ['account','wallet','block','transaction','chain','data','message','share',
      'transactionPool','state','accounts','contract']
    const scopes = stores.map(name => a.contentWindow[name + 'Store'].browserNamespace)
    await a.contentWindow.dataStore.put('marker', 'first')
    await b.contentWindow.dataStore.put('marker', 'second')
    let collision
    try { await duplicate.contentWindow.boot(targetA) } catch (error) { collision = error.message }
    let transport
    try { await a.contentWindow.peernet.start() } catch (error) { transport = error.message }
    await a.contentWindow.dataStore.clear()
    const text = bytes => new TextDecoder().decode(bytes)
    const before = { firstCleared: !(await a.contentWindow.dataStore.has('marker')),
      second: text(await b.contentWindow.dataStore.get('marker')), flat: text(await flat.get('marker')) }
    const chainsStarted = [await a.contentWindow.startChain(), await b.contentWindow.startChain()]
    const transferred = await a.contentWindow.transfer()
    const otherBalance = await b.contentWindow.recipientBalance()
    const daemon = await create(), blocked = await create()
    daemon.contentWindow.fetch = async () => ({ json: async () => ({ client: '@peernet/api/http' }) })
    let daemonError, failedLease
    try { await daemon.contentWindow.boot(targetC) } catch (error) { daemonError = error.message }
    const daemonOpenedStore = stores.some(name => Boolean(daemon.contentWindow[name + 'Store']))
    try { await blocked.contentWindow.boot(targetC) } catch (error) { failedLease = error.message }
    daemon.remove(); blocked.remove()
    const retried = await create()
    const retryId = await retried.contentWindow.boot(targetC)
    a.remove(); duplicate.remove()
    const reopened = await create()
    const idReloaded = await reopened.contentWindow.boot(targetA)
    const restarted = await reopened.contentWindow.startChain()
    const recoveredBalance = await reopened.contentWindow.recipientBalance()
    return { idA, idB, idReloaded, scopes, collision, transport, before,
      chainsStarted, transferred, otherBalance, restarted, recoveredBalance,
      daemonError, daemonOpenedStore, failedLease, retryId,
      reloadedCleared: !(await reopened.contentWindow.dataStore.has('marker')),
      secondAfterReload: text(await b.contentWindow.dataStore.get('marker')) }
  })()`)
  assert.notEqual(result.idA, result.idB)
  assert.equal(result.idReloaded, result.idA)
  assert.deepEqual(result.scopes, Array(12).fill(`pq-${result.idA.slice(4)}`))
  assert.match(result.collision, /Another browser realm owns this PQ chain/)
  assert.match(result.transport, /PQ peer transport is disabled/)
  assert.deepEqual(result.before, { firstCleared: true, second: 'second', flat: 'flat' })
  assert.deepEqual(result.chainsStarted, [true, true])
  assert.equal(result.transferred, '100')
  assert.equal(result.otherBalance, '0')
  assert.match(result.daemonError, /unscoped local daemon/)
  assert.equal(result.daemonOpenedStore, false)
  assert.match(result.failedLease, /Another browser realm owns this PQ chain/)
  assert.notEqual(result.retryId, result.idA)
  assert.notEqual(result.retryId, result.idB)
  assert.equal(result.restarted, true)
  assert.equal(result.recoveredBalance, '100')
  assert.equal(result.reloadedCleared, true)
  assert.equal(result.secondAfterReload, 'second')
})
