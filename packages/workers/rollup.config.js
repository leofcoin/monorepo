import json from '@rollup/plugin-json'
import typescript from '@rollup/plugin-typescript'
import nodeResolve from '@rollup/plugin-node-resolve'
import modify from 'rollup-plugin-modify'

import { readdir, unlink } from 'fs/promises'
import { join } from 'path'
import commonjs from '@rollup/plugin-commonjs'

try {
  const dir = await readdir('./exports', { recursive: true })
  const promises = []

  for (const path of dir) {
    promises.push(unlink(join('./exports', path)))
  }

  await Promise.allSettled(promises)
} catch (error) {}

// State-machine workers must never embed classical wallet packages. Unlike
// the mixed Node/Chain runtime, workers have no convenience-wallet branch.
const assertNoLegacyWalletInWorkers = () => ({
  name: 'assert-no-legacy-wallet-in-workers',
  generateBundle(_output,bundle){
    const forbidden=id=>/(?:^|\/)(?:@leofcoin\/(?:multi-wallet|generate-account|identity-utils)|multi-signature)(?:\/|$)/.test(id)
    const chunks=Object.values(bundle).filter(chunk=>chunk.type==='chunk')
    if(!chunks.some(chunk=>chunk.isEntry&&chunk.facadeModuleId?.endsWith('/src/machine-worker.ts')))this.error('Missing machine worker for wallet isolation check')
    for(const chunk of chunks)for(const id of [...Object.keys(chunk.modules),...chunk.imports,...chunk.dynamicImports])
      if(forbidden(id))this.error('Classical wallet module in state-machine worker: '+id)
  }
})

export default [
  {
    input: ['./src/binary-worker.ts', './src/machine-worker.ts', './src/block-worker.js', './src/execution-meter.ts', './src/deterministic-crypto.ts'],
    output: {
      dir: './exports',
      format: 'es'
    },
    plugins: [
      json(),
      typescript(),
      nodeResolve({
        mainFields: ['module', 'browser']
      }),
      commonjs(),
      modify({
        '@leofcoin/workers/block-worker.js': 'block-worker.js'
      }),
      assertNoLegacyWalletInWorkers()
    ]
  },

  {
    input: ['./src/binary-worker.ts', './src/machine-worker.ts', './src/block-worker.js', './src/execution-meter.ts', './src/deterministic-crypto.ts'],
    output: {
      dir: './exports/browser',
      format: 'es'
    },
    plugins: [
      json(),
      typescript({ outDir: './exports/browser', declaration: false }),
      nodeResolve({
        mainFields: ['module', 'browser']
      }),
      commonjs(),
      modify({
        '@leofcoin/workers/block-worker.js': './block-worker.js'
      }),
      assertNoLegacyWalletInWorkers()
    ]
  }
]
