import assert from 'node:assert/strict'
import test from 'node:test'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import ts from 'typescript'

test('dependency declarations preserve codec return types and resolve wallet and base58 types', () => {
  const fixture = fileURLToPath(new URL('../fixtures/dependency-types.ts', import.meta.url))
  const program = ts.createProgram([fixture], {
    noEmit: true,
    strict: true,
    target: ts.ScriptTarget.ES2022,
    module: ts.ModuleKind.NodeNext,
    moduleResolution: ts.ModuleResolutionKind.NodeNext,
    types: ['node']
  })
  const errors = ts.getPreEmitDiagnostics(program)
  assert.deepEqual(errors.map(diagnostic => ts.flattenDiagnosticMessageText(diagnostic.messageText, '\n')), [])
})

test('address package includes the declaration targeted by its published exports', () => {
  const cwd = fileURLToPath(new URL('../../../addresses/', import.meta.url))
  const [packed] = JSON.parse(execFileSync('npm', ['pack', '--dry-run', '--json', '--ignore-scripts'], { cwd, encoding: 'utf8' }))
  assert.equal(packed.name, '@leofcoin/addresses')
  assert.ok(packed.files.some(file => file.path === 'addresses.d.ts'), 'the public type declaration must be packed')
  assert.ok(packed.files.some(file => file.path === 'exports/addresses.js'))
  assert.ok(packed.files.some(file => file.path === 'src/addresses.json'))
})
