import { cp, readdir, unlink } from 'fs/promises'
import { join, dirname } from 'path'
import { fileURLToPath } from 'node:url'
import resolve from '@rollup/plugin-node-resolve'
import commonjs from '@rollup/plugin-commonjs'
import alias from '@rollup/plugin-alias'
import modify from 'rollup-plugin-modify'
import json from '@rollup/plugin-json'
import packagesJSON from './package.json' with { type: 'json' }
import materialSymbols from 'rollup-plugin-material-symbols'
import polyfill from 'rollup-plugin-polyfill-node'
import esbuild from 'rollup-plugin-esbuild'
import { readFile, writeFile } from 'fs/promises'
import { env } from 'process'
import { resolvePqWalletEntry } from './scripts/pq-wallet-bundle.js'
const h3WalletEntry = await resolvePqWalletEntry({ required: true })
// Explicit isolated test profile, never a runtime override from URL or peer.
// The fixture must pin a separate admission genesis and a loopback Star.
const localProfile=env.H3_ADMISSION_BROWSER_TEST==='1'&&env.H3_ADMISSION_FIXTURE_PROFILE
const publicTestProfile=env.H3_ADMISSION_PUBLIC_TEST_PROFILE
if(localProfile&&publicTestProfile)throw Error('Choose exactly one explicit admission test profile')
const fixtureProfile=localProfile||publicTestProfile
const h3FixturePlugin=fixtureProfile?{
  name:'isolated-h3-admission-fixture',
  resolveId(id){if(id==='@leofcoin/lib/pq-h3-public-profile')return '\0h3-admission-profile';return null},
  async load(id){
    if(id!=='\0h3-admission-profile')return null
    const f=JSON.parse(await readFile(fixtureProfile,'utf8'))
    const {validatePqH3Genesis}=await import('@leofcoin/lib/pq-h3-genesis')
    const g=validatePqH3Genesis(Buffer.from(f.genesisBase64,'base64'),f.chainId)
    if(!g.validatorPolicy||(publicTestProfile?f.star!=='wss://star.leofcoin.org':!/^ws:\/\/127\.0\.0\.1:[0-9]+$/.test(f.star)))throw Error('Only separate pinned admission genesis and explicit project Star allowed')
    return 'export const publicChainId='+JSON.stringify(g.chainId)+';export const publicGenesisBase64='+JSON.stringify(f.genesisBase64)+';export const publicStars=Object.freeze(['+JSON.stringify(f.star)+']);'
  }
}:null

const date = new Date()
const rootNodeModules = join(process.cwd(), '..', '..', 'node_modules')
const chainBrowserExports = join(process.cwd(), '..', 'chain', 'exports', 'browser')
const storageExports = join(rootNodeModules, '@leofcoin', 'storage', 'exports')
const workersExports = join(process.cwd(), '..', 'workers', 'exports')

const BUILD = `${date.getUTCFullYear()}_${date.getDay()}_${date.getMonth()}-${date.getTime()}`

const views = [
  ...(await readdir('./src/views')).map((path) => join('./src/views', path)).filter((path) => path.endsWith('.ts')),
  ...(await readdir('./src/views/explorer')).map((path) => join('./src/views/explorer', path)),
  ...(await readdir('./src/views/identity')).map((path) => join('./src/views/identity', path)),
  ...(await readdir('./src/views/wallet')).map((path) => join('./src/views/wallet', path))
]

let index = await readFile('./src/index.html', 'utf-8')
if (env.NODE_ENV === 'development') {
  index = index.replace(
    '<body>',
    `
  <body>
  <script>
    const ws = new WebSocket(location.protocol === 'https:' ? 'wss://' + location.host : 'ws://' + location.host, 'reload-app')
    ws.addEventListener('open', () => {
      ws.addEventListener('message', () => location.reload())
    })

  </script>
  `
  )
} else {
  index = index.replace(
    '<!-- service-worker-placeholder -->',
    `<script type="module">
    if ("serviceWorker" in navigator) {
      try {
        const registration = await navigator.serviceWorker.register("./sw.js", {
          scope: "./",
        });
        if (registration.installing) {
          console.log("Service worker installing");
        } else if (registration.waiting) {
          console.log("Service worker installed");
        } else if (registration.active) {
          console.log("Service worker active");
        }
      } catch (error) {
        console.error(error);
      }
    }
  </script>
  <link rel="manifest" href="./manifest.json">`
  )
}

writeFile('./www/index.html', index)

// const templates = (await readdir('./src/templates')).map(path => join('./src/templates', path))
// const cleanWWW = async (dir) => {
//   return {
//     name: 'clean-www', // this name will show up in warnings and errors
//     generateBundle: async () => {
//       try {
//         const files = await readdir(dir ? join('www', dir) : 'www')
//         for (const file of files) {
//           if (file.endsWith('.js') && !file.includes('monaco'))
//             await unlink(dir ? join('www', dir, file) : join('www', file))
//         }
//       } catch (error) {}
//       return
//     }
//   }
// }
try {
  const files = await readdir('www')
  for (const file of files) {
    if (file.endsWith('.js') && !file.includes('monaco')) await unlink(join('www', file))
  }
} catch (error) {}

try {
  const files = await readdir('www/workers')
  for (const file of files) {
    if (file.endsWith('.js')) await unlink(join('www/workers', file))
  }
} catch (error) {}

await Promise.all([
  cp('src/manifest.json', 'www/manifest.json'),
  cp('src/sw.js', 'www/sw.js')
])
await cp(chainBrowserExports, 'www/chain', { recursive: true })
await cp('../launch-chain/pq-genesis.json', 'www/chain/pq-genesis.json')
// Reuse the qualified browser transport bundle, not its Node/native graph.
await cp(dirname(fileURLToPath(import.meta.resolve('@netpeer/swarm/browser'))), 'www/h3-swarm', { recursive: true })

export default [
  {
    input: ['./src/shell.ts', './src/controllers/browser-node-tabs.js', './src/controllers/browser-node-follower.js', ...views, join(storageExports, 'storage.js')],
    output: {
      dir: './www',
      format: 'es',
      paths: { '@netpeer/swarm/browser': './h3-swarm/client.js', '@netpeer/swarm/browser/pq-session': './h3-swarm/pq-session-provider.js' }
    },
    external: [
      '@netpeer/swarm/browser', '@netpeer/swarm/browser/pq-session',
      './identity.js'
    ],
    plugins: [
      ...(h3FixturePlugin?[h3FixturePlugin]:[]),
      alias({
        entries: [
          { find: '@leofcoin/multi-wallet/pq-h3', replacement: h3WalletEntry },
          {
            find: 'crypto',
            replacement: join(process.cwd(), 'src/shims/crypto.ts')
          }
        ]
      }),
      resolve({
        browser: true,
        mainFields: ['browser', 'module', 'main'],
        extensions: ['.mjs', '.js', '.json', '.node', '.ts']
      }),
      json(),
      esbuild({
        include: /\.[jt]sx?$/,
        target: 'es2022',
        tsconfig: 'tsconfig.json',
        loaders: {
          '.ts': 'ts'
        }
      }),
      commonjs(),
      polyfill(),
      materialSymbols({
        placeholderPrefix: 'symbol'
      }),
      modify({
        '@build': BUILD,
        '@version': packagesJSON.version,
        './exports/browser/workers/machine-worker.js': 'workers/machine-worker.js'
      })
    ]
  },
  {
    input: [join(storageExports, 'browser-store.js')],
    output: {
      dir: './www',
      format: 'es',
      paths: { '@netpeer/swarm/browser': './h3-swarm/client.js', '@netpeer/swarm/browser/pq-session': './h3-swarm/pq-session-provider.js' }
    },
    plugins: [
      json(),
      modify({
        '@leofcoin/storage': './storage.js'
      }),
      resolve({
        mainFields: ['module', 'browser']
      })
    ]
  },
  {
    input: [
      join(workersExports, 'machine-worker.js'),
      join(workersExports, 'block-worker.js')
    ],
    output: {
      dir: './www/workers',
      format: 'es'
    },

    plugins: [
      json(),
      modify({
        '@leofcoin/workers/block-worker.js': 'block-worker.js'
      }),
      resolve({
        mainFields: ['module', 'browser']
      }),
      commonjs()
    ]
  }
]
