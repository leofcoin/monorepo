import { createH3ChatRelay } from './pq-h3-chat-relay.js'
import { createServer } from 'node:http'
import { createReadStream } from 'node:fs'
import { access, realpath, stat } from 'node:fs/promises'
import { join, resolve, sep } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const root = fileURLToPath(new URL('../dist/pq-h3-wallet/', import.meta.url))
const mime = { '.js': 'text/javascript; charset=utf-8', '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.wasm': 'application/wasm', '.json': 'application/json' }
const policies = {
  'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer',
  'Content-Security-Policy': "default-src 'none'; script-src 'self' 'wasm-unsafe-eval'; style-src 'self'; worker-src 'self' blob:; connect-src 'self'; img-src 'self' data:; base-uri 'none'; frame-ancestors 'none'; form-action 'none'"
}

export async function servePqWallet({ directory = root, port = 9655, chatChainId, chatBridge } = {}) {
  if (!Number.isSafeInteger(port) || port < 0 || port > 65535) throw new Error('Invalid loopback port')
  const resolvedRoot = await realpath(directory)
  await access(join(resolvedRoot, '.generated-pq-h3-wallet-v1'))
  if(chatBridge && chatBridge.chainId!==chatChainId)throw new Error('Chat bridge chain mismatch')
  const relay=chatChainId===undefined?undefined:createH3ChatRelay(chatChainId,chatBridge)
  const server = createServer(async (request, response) => {
    const reply = (status, type, body) => {
      response.writeHead(status, { ...policies, 'Content-Type': type })
      response.end(request.method === 'HEAD' ? undefined : body)
    }
    const localHost = `127.0.0.1:${server.address().port}`
    if (request.headers.host !== localHost) return reply(403, 'text/plain', 'Forbidden')
    if (relay && request.url?.startsWith('/h3-chat/')) return relay(request,reply,localHost)
    if (!['GET', 'HEAD'].includes(request.method))
      return reply(403, 'text/plain', 'Forbidden')
    try {
      const pathname = request.url === '/' ? '/index.html' : request.url
      if (!/^\/[A-Za-z0-9._/-]+$/.test(pathname) || pathname.split('/').some(part => part.startsWith('.')))
        return reply(404, 'text/plain', 'Not found')
      const target = await realpath(resolve(resolvedRoot, `.${pathname}`))
      if (!target.startsWith(resolvedRoot + sep) || !(await stat(target)).isFile()) return reply(404, 'text/plain', 'Not found')
      const type = mime[target.slice(target.lastIndexOf('.'))]
      if (!type) return reply(404, 'text/plain', 'Not found')
      const headers = { ...policies, 'Content-Type': type }
      response.writeHead(200, headers)
      if (request.method === 'HEAD') return response.end()
      const stream = createReadStream(target)
      stream.on('error', () => response.destroy())
      stream.pipe(response)
    } catch { reply(404, 'text/plain', 'Not found') }
  })
  server.requestTimeout=15000
  server.headersTimeout=10000
  server.maxConnections=64
  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(port, '127.0.0.1', resolve)
  })
  return server
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const server = await servePqWallet({chatChainId:process.env.LEOFCOIN_H3_LOCAL_CHAT_CHAIN_ID})
  console.log(`Private H3 test wallet: http://127.0.0.1:${server.address().port}/ — no browser opened automatically`)
}
