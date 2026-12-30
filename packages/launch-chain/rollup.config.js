import typescript from '@rollup/plugin-typescript'
import { nodeResolve } from '@rollup/plugin-node-resolve'

export default [
  {
    input: [
      './src/index.ts',
      './src/node.ts',
      './src/batch.ts',
      './src/validator.ts',
      './src/pq-profile.ts',
      './src/h3-profile.ts',
      './src/cli-options.ts',
      './src/cli.ts',
      './src/validator-cli.ts'
    ],
    output: {
      format: 'es',
      dir: './exports'
    },
    // Only the private wallet snapshot is bundled. Published crypto dependencies
    // remain external and versioned by this package's public manifest.
    plugins: [nodeResolve({ resolveOnly: ['@leofcoin/pq-wallet'] }), typescript()]
  }
]
