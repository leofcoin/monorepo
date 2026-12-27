import json from '@rollup/plugin-json'
import typescript from '@rollup/plugin-typescript'

export default [{
  input: ['./src/index.ts', './src/node-config.ts', './src/genesis-plan.ts', './src/chain-identity.ts', './src/pq.ts', './src/pq-genesis.ts', './src/pq-h2-profile.ts', './src/pq-h2-genesis.ts', './src/pq-h2-transactions.ts', './src/pq-h2-consensus.ts', './src/pq-h2-round.ts', './src/identity-signature.ts', './src/pq-h3-address.ts', './src/pq-h3-profile.ts', './src/pq-h3-genesis.ts', './src/pq-h3-transactions.ts', './src/pq-h3-consensus.ts'],
  output: {
    dir: './exports',
    format: 'es'
  },
  plugins: [
    json(),
    typescript()
  ]
}]
