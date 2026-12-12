import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdir, readFile, rm } from 'node:fs/promises'
import { createServer } from 'node:http'
import { extname, resolve, sep } from 'node:path'
import { tmpdir } from 'node:os'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { fileURLToPath } from 'node:url'
import test from 'node:test'

test('real OPFS scopes stores and workers without clearing another namespace', {
  skip: !process.env.CHROME_BIN, timeout: 60000
}, async () => {
  const packageRoot = fileURLToPath(new URL('../', import.meta.url))
  const exportsRoot = resolve(packageRoot, 'exports')
  const profile = resolve(tmpdir(), `.browser-namespace-test-${randomUUID()}`)
  await mkdir(profile)
  const server = createServer(async (req, res) => {
    const path = new URL(req.url, 'http://localhost').pathname
    if (path === '/') {
      res.setHeader('content-type', 'text/html')
      return res.end('<title>Storage isolation test</title>')
    }
    if (path === '/worker.js') {
      res.setHeader('content-type', 'text/javascript')
      return res.end(`
        import Storage from '/exports/storage.js'
        try {
          const store = new Storage('block', 'worker-root', { browserNamespace: ${JSON.stringify(`pq-${'b'.repeat(64)}`)}, inWorker: true })
          await store.init()
          await store.put('worker', 'worker-b')
          postMessage({ ok: true })
        } catch (error) { postMessage({ error: String(error) }) }
      `)
    }
    if (!path.startsWith('/exports/')) return res.writeHead(404).end()
    const file = resolve(exportsRoot, path.slice('/exports/'.length))
    if (!file.startsWith(exportsRoot + sep)) return res.writeHead(403).end()
    try {
      res.setHeader('content-type', extname(file) === '.js' ? 'text/javascript' : 'application/octet-stream')
      res.end(await readFile(file))
    } catch { res.writeHead(404).end() }
  }).listen(0, '127.0.0.1')
  await once(server, 'listening')
  const chrome = spawn(process.env.CHROME_BIN, [
    ...(process.env.PQ_CHROME_NO_SANDBOX === '1' ? ['--no-sandbox'] : []),
    '--headless=new', '--no-first-run', '--no-default-browser-check', '--disable-background-networking',
    '--disable-crash-reporter', '--remote-debugging-port=0', `--user-data-dir=${profile}`, 'about:blank'
  ], { env: { ...process.env, TMPDIR: profile }, stdio: ['ignore', 'ignore', 'pipe'] })
  const closed = new Promise(resolve => chrome.once('close', resolve))
  let socket
  const bounded = async (promise, label, timeout = 10000) => {
    let timer
    try {
      return await Promise.race([promise, new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(`${label} timed out`)), timeout)
      })])
    } finally { clearTimeout(timer) }
  }
  try {
    const endpoint = await new Promise((resolve, reject) => {
      let output = ''
      const timer = setTimeout(() => reject(new Error(`Chrome startup timed out: ${output.trim()}`)), 45000)
      chrome.once('error', error => { clearTimeout(timer); reject(error) })
      chrome.stderr.on('data', chunk => {
        output += chunk
        const match = output.match(/DevTools listening on (ws:\/\/[^\s]+)/)
        if (match) { clearTimeout(timer); resolve(match[1]) }
      })
    })
    const base = endpoint.replace('ws:', 'http:').split('/devtools/')[0]
    const targets = await (await fetch(`${base}/json/list`, { signal: AbortSignal.timeout(10000) })).json()
    socket = new WebSocket(targets.find(target => target.type === 'page').webSocketDebuggerUrl)
    await bounded(once(socket, 'open'), 'DevTools connection')
    let id = 0
    const pending = new Map()
    socket.onmessage = event => {
      const message = JSON.parse(event.data), item = pending.get(message.id)
      if (!item) return
      pending.delete(message.id)
      message.error ? item.reject(new Error(message.error.message)) : item.resolve(message.result)
    }
    const call = (method, params = {}) => bounded(new Promise((resolve, reject) => {
      const current = ++id
      pending.set(current, { resolve, reject })
      socket.send(JSON.stringify({ id: current, method, params }))
    }), method, method === 'Runtime.evaluate' ? 20000 : 10000)
    await call('Page.navigate', { url: `http://localhost:${server.address().port}/` })
    await new Promise(resolve => setTimeout(resolve, 500))
    const expression = `(async () => {
      const Storage = (await import('/exports/storage.js')).default
      const BrowserStore = (await import('/exports/browser-store.js')).default
      const a = ${JSON.stringify(`pq-${'a'.repeat(64)}`)}, b = ${JSON.stringify(`pq-${'b'.repeat(64)}`)}
      const flat = new Storage('block', 'classic'), first = new Storage('block', 'ignored-a', { browserNamespace: a })
      const second = new Storage('block', 'ignored-b', { browserNamespace: b })
      const state = new Storage('state', 'ignored-a', { browserNamespace: a })
      await flat.init(); await first.init(); await second.init(); await state.init()
      await flat.put('same', 'flat'); await first.put('same', 'first')
      await second.put('same', 'second'); await state.put('same', 'state')
      const worker = new Worker('/worker.js', { type: 'module' })
      const result = await new Promise((resolve, reject) => {
        worker.onmessage = event => resolve(event.data)
        worker.onerror = event => reject(new Error(event.message))
        setTimeout(() => reject(new Error('Worker timed out')), 10000)
      })
      worker.terminate()
      if (!result.ok) throw new Error(result.error)
      const direct = new BrowserStore()
      await direct.init('block', 'ignored', 1, false, true, b)
      const text = bytes => new TextDecoder().decode(bytes)
      const before = { first: text(await first.get('same')), second: text(await second.get('same')),
        flat: text(await flat.get('same')), worker: text(await direct.get('worker')) }
      await first.clear()
      return { before, firstCleared: !(await first.has('same')), second: text(await second.get('same')),
        flat: text(await flat.get('same')), worker: text(await second.get('worker')), state: text(await state.get('same')) }
    })()`
    const evaluated = await call('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true })
    if (evaluated.exceptionDetails) throw new Error(evaluated.exceptionDetails.exception?.description || evaluated.exceptionDetails.text)
    assert.deepEqual(evaluated.result.value, {
      before: { first: 'first', second: 'second', flat: 'flat', worker: 'worker-b' },
      firstCleared: true, second: 'second', flat: 'flat', worker: 'worker-b', state: 'state'
    })
    await call('Page.reload')
    await new Promise(resolve => setTimeout(resolve, 500))
    const reopened = await call('Runtime.evaluate', { awaitPromise: true, returnByValue: true, expression: `(async () => {
      const Storage = (await import('/exports/storage.js')).default
      const a = ${JSON.stringify(`pq-${'a'.repeat(64)}`)}, b = ${JSON.stringify(`pq-${'b'.repeat(64)}`)}
      const first = new Storage('block', 'different-root', { browserNamespace: a })
      const second = new Storage('block', 'different-root', { browserNamespace: b })
      const flat = new Storage('block', 'classic')
      await first.init(); await second.init(); await flat.init()
      const text = bytes => new TextDecoder().decode(bytes)
      return { firstCleared: !(await first.has('same')), second: text(await second.get('same')),
        flat: text(await flat.get('same')), worker: text(await second.get('worker')) }
    })()` })
    if (reopened.exceptionDetails) throw new Error(reopened.exceptionDetails.exception?.description || reopened.exceptionDetails.text)
    assert.deepEqual(reopened.result.value, { firstCleared: true, second: 'second', flat: 'flat', worker: 'worker-b' })
  } finally {
    socket?.close()
    server.closeAllConnections()
    server.close()
    if (chrome.exitCode === null && chrome.signalCode === null) chrome.kill()
    try { await bounded(closed, 'Chrome shutdown', 5000) }
    catch {
      if (chrome.exitCode === null && chrome.signalCode === null) chrome.kill('SIGKILL')
      await bounded(closed, 'Chrome forced shutdown', 5000)
    }
    await rm(profile, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 })
  }
})
