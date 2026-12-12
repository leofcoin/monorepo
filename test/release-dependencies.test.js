import assert from 'node:assert/strict'
import test from 'node:test'
import { readdir, readFile } from 'node:fs/promises'
import { assertPublishableWorkspaceGraph } from '../scripts/release-dependencies.js'

const wallet = { name: '@leofcoin/pq-wallet', private: true, version: '8.0.0' }
const launcher = field => ({ name: '@leofcoin/launch-chain', [field]: { '@leofcoin/pq-wallet': '8.0.0' } })

test('public package runtime dependencies cannot rely on private workspaces', () => {
  for (const field of ['dependencies', 'optionalDependencies', 'peerDependencies']) {
    assert.throws(() => assertPublishableWorkspaceGraph([wallet, launcher(field)]), /private workspace @leofcoin\/pq-wallet/)
    assert.throws(() => assertPublishableWorkspaceGraph([wallet, {
      name: '@leofcoin/launch-chain', [field]: { wallet: 'npm:@leofcoin/pq-wallet@8.0.0' }
    }]), /private workspace/)
  }
})

test('private apps and build-only bundled dependencies remain permitted', () => {
  assert.doesNotThrow(() => assertPublishableWorkspaceGraph([
    wallet, launcher('devDependencies'), { ...launcher('dependencies'), name: '@leofcoin/node', private: true }
  ]))
  assert.doesNotThrow(() => assertPublishableWorkspaceGraph([
    { name: '@leofcoin/lib', version: '1.0.0' },
    { name: '@leofcoin/launch-chain', dependencies: { '@leofcoin/lib': '^1.0.0', old: 'npm:legacy-wallet@4.0.1' } }
  ]))
})

test('local-only specs and duplicate package names fail before any publishing', () => {
  for (const specifier of ['file:../wallet', 'link:../wallet', 'workspace:*', '../wallet', './wallet', '/tmp/wallet', null]) {
    assert.throws(() => assertPublishableWorkspaceGraph([
      { name: 'launcher', dependencies: { wallet: specifier } }
    ]), /registry-installable/)
  }
  assert.throws(() => assertPublishableWorkspaceGraph([wallet, wallet]), /Duplicate workspace/)
})

test('the checked-out public packages have a registry-installable workspace graph', async () => {
  const root = new URL('../packages/', import.meta.url)
  const manifests = []
  for (const entry of await readdir(root, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue
    try { manifests.push(JSON.parse(await readFile(new URL(`${entry.name}/package.json`, root), 'utf8'))) }
    catch (error) { if (error.code !== 'ENOENT') throw error }
  }
  assertPublishableWorkspaceGraph(manifests)
})
