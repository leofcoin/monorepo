import json from '@rollup/plugin-json'
import typescript from '@rollup/plugin-typescript'
import { stripTypeScriptTypes } from 'node:module'
import { readFileSync } from 'node:fs'
import { parse } from 'acorn'

// Embed the actual standalone declarations, never a transpiler runtime or a
// second hand-maintained copy. Historical genesis sources remain untouched.
function standards() {
  const declarations = []
  for (const file of ['helpers', 'token', 'voting/public-voting']) {
    const url = new URL('../standards/src/' + file + '.ts', import.meta.url)
    const source = stripTypeScriptTypes(readFileSync(url, 'utf8').replaceAll('\r\n', '\n'))
    for (const node of parse(source, { ecmaVersion: 2022, sourceType: 'module' }).body) {
      if (!['ExportNamedDeclaration', 'ExportDefaultDeclaration'].includes(node.type)) continue
      const { start, end, type } = node.declaration
      const code = source.slice(start, end)
      declarations.push(type === 'VariableDeclaration' && !code.endsWith(';') ? code + ';' : code)
    }
  }
  if (declarations.length !== 4) throw new Error('Review the standard library set before linking')
  return declarations
}

export default [{
  input: ['./src/index.ts', './src/node-config.ts', './src/genesis-plan.ts', './src/chain-identity.ts', './src/pq.ts', './src/pq-genesis.ts', './src/contract-linker.ts', './src/identity-signature.ts', './src/pq-h3-address.ts', './src/pq-h3-consensus.ts', './src/pq-h3-genesis.ts', './src/pq-h3-public-profile.ts', './src/pq-h3-profile.ts', './src/pq-h3-transactions.ts', './src/pq-h3-validator-admission.ts', './src/pq-h3-gateway-access.ts', './src/pq-h3-checkpoint.ts', './src/pq-h3-payment-policy.ts', './src/pq-h3-payment-mandates.ts', './src/pq-h3-payment-channels.ts', './src/pq-h3-payment-registry.ts'],
  output: {
    dir: './exports',
    format: 'es'
  },
  plugins: [
    {
      name: 'reviewed-standards',
      resolveId(id) { if (id === './reviewed-standards.js') return '\0reviewed-standards' },
      load(id) { if (id === '\0reviewed-standards') return 'export default ' + JSON.stringify(standards()) }
    },
    json(),
    typescript()
  ]
}]
