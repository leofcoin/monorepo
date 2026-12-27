import { access, readFile } from 'node:fs/promises'
import { join } from 'node:path'

const root = join(import.meta.dirname, '..', 'www')
const requiredFiles = [
  'index.html',
  'shell.js',
  'browser-bootstrap.js',
  'pq-wallet.js',
  'pq-wallet.css',
  'sw.js',
  'manifest.json',
  'chain/node-browser.js',
  'chain/chain.js',
  'monaco/monaco-loader.js'
]

await Promise.all(requiredFiles.map((file) => access(join(root, file))))

const bundles = await Promise.all([
  readFile(join(root, 'shell.js'), 'utf8'),
  readFile(join(root, 'editor.js'), 'utf8')
])

for (const bundle of bundles) {
  if (bundle.includes('/packages/node/')) {
    throw new Error('static bundle contains a source-tree asset URL')
  }
}

if (!/new URL\(["']\.\/chain\/node-browser\.js["'], document\.baseURI\)/.test(bundles[0])) {
  throw new Error('browser-node bundle does not resolve chain assets from the deployed base URL')
}

if (!/new URL\(["']\.\/chain\/chain\.js["'], document\.baseURI\)/.test(bundles[0])) {
  throw new Error('browser-node bundle does not resolve the chain runtime from the deployed base URL')
}

if (!/new URL\(["']\.\/monaco\/monaco-loader\.js["'], document\.baseURI\)/.test(bundles[1])) {
  throw new Error('editor bundle does not resolve Monaco from the deployed base URL')
}

const index = await readFile(join(root, 'index.html'), 'utf8')
const bootstrap = await readFile(join(root, 'browser-bootstrap.js'), 'utf8')
if (!index.includes('browser-bootstrap.js') || !index.includes('id="pq-wallet-main"') || !index.includes('id="return-to-peach"') ||
    index.includes('<!-- pq-wallet-workspace -->') || /<script[^>]+src=["']\.\/shell\.js["']/.test(index))
  throw new Error('normal browser entry must route PQ separately before loading the classical shell')
if (!bootstrap.includes('./shell.js') || !bootstrap.includes('./pq-wallet.js') || !bootstrap.includes('No classical fallback'))
  throw new Error('normal bootstrap missing explicit mode routing')
const pq = await readFile(join(root, 'pq-wallet.js'), 'utf8')
const candidate = pq.includes('mountPqWallet') && pq.includes('LFR4')&&pq.includes('h3-transfer:v1')
const stub = /PQ_ENTRY_AVAILABLE\s*=\s*false/.test(pq)
if (!candidate && !stub) throw new Error('PQ entry is neither a H3 candidate nor a fail-closed stub')
if (process.env.LEOFCOIN_PQ_H3_WALLET_PACKAGE_DIR && !candidate) throw new Error('requested exact H3 PQ candidate is missing from the normal browser bundle')
if (process.env.LEOFCOIN_EXPECT_PQ_STUB === '1' && !stub) throw new Error('build without an H3 package must contain only the fail-closed PQ stub')

console.log(`validated ${requiredFiles.length} required static assets`)
