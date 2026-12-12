import assert from 'node:assert/strict'
import test from 'node:test'
import { planStage, stagePackages, stageSummary } from '../scripts/release-stage.js'

const candidate = (name, fields = {}) => ({
  workspace: { directory: `/packages/${name}`, manifest: { name, version: '1.2.3', ...fields } },
  state: 'pending',
})

test('stages dependencies first and never stages private or already published versions', () => {
  const plan = planStage([
    candidate('app', { dependencies: { lib: '*' } }),
    candidate('internal', { private: true }),
    { ...candidate('other-tag'), registry: { versions: ['1.2.3'] } },
    { ...candidate('lib'), state: 'unpublished' },
    { ...candidate('old'), state: 'behind' },
  ])
  const calls = []
  const results = stagePackages(plan, (cmd, args) => calls.push([cmd, ...args]))
  assert.deepEqual(calls, ['lib', 'app'].map((name) => [
    'npm', 'stage', 'publish', `/packages/${name}`, '--access', 'public', '--provenance',
  ]))
  assert.match(stageSummary(results), /other-tag .*already public/)
})

test('reports the failed upload and still attempts the rest of the batch', () => {
  const plan = planStage([candidate('a'), candidate('b')])
  const results = stagePackages(plan, (_, args) => {
    if (args[2] === '/packages/a') throw new Error('npm refused staging')
  })
  assert.deepEqual(results.map(({ status }) => status), ['failed', 'staged'])
  assert.match(stageSummary(results), /packages input: `a`/)
})

test('targeted retries reject typos and dry runs do not invoke npm', () => {
  const items = [candidate('@example/a'), candidate('@example/b')]
  for (const invalid of [' ', 'unknown', '@example/a,']) {
    assert.throws(() => planStage(items, invalid), /Unknown public workspace/)
  }
  const plan = planStage(items, ' @example/b ')
  assert.deepEqual(stagePackages(plan, assert.fail, true), [
    { package: '@example/b', version: '1.2.3', status: 'planned' },
  ])
})

test('rejects dependency cycles before any staging', () => {
  assert.throws(() => planStage([
    candidate('a', { optionalDependencies: { b: '*' } }),
    candidate('b', { peerDependencies: { a: '*' } }),
  ]), /Circular workspace dependency/)
})
