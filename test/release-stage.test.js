import assert from 'node:assert/strict'
import test from 'node:test'
import { registryBaseline } from '../scripts/release-registry.js'
import { planStage, stagePackages, stageSummary, versionChanges } from '../scripts/release-stage.js'

const candidate = (name, fields = {}) => ({
  workspace: { directory: `/packages/${name}`, manifest: { name, version: '1.2.3', ...fields } },
  state: 'pending',
})

test('a stale latest tag cannot hide changes since the newest stable publication', () => {
  const versions = ['1.2.9', '2.0.0-beta.1', '1.2.10', '1.2.8']
  const tagged = { version: '1.2.9', gitHead: 'old', versions, time: { '1.2.10': 'new date' } }
  const exact = { version: '1.2.10', gitHead: 'new', dependencies: { lib: '^1' } }
  const read = spec => ({ app: tagged, 'app@1.2.10': exact })[spec]
  assert.deepEqual(registryBaseline('app', read), { ...exact, versions, publishedAt: 'new date' })
  assert.throws(() => registryBaseline('app', spec => spec === 'app' ? tagged : undefined), /baseline/)
  assert.equal(registryBaseline('missing', read), undefined)
})

test('automatic staging excludes prior pending versions and manifest-only edits', () => {
  const items = ['waiting', 'edited', 'new', 'bumped'].map(name => ({
    ...candidate(name).workspace, manifestPath: `/repo/packages/${name}/package.json`,
  }))
  const changes = ['M\tpackages/edited/package.json', 'A\tpackages/new/package.json', 'M\tpackages/bumped/package.json']
  const selected = versionChanges(items, '/repo', (cmd, args) => {
    assert.equal(cmd, 'git')
    if (args[0] === 'diff') return changes.join('\n')
    if (args[1] === 'HEAD^:packages/edited/package.json') return JSON.stringify(items[1].manifest)
    assert.equal(args[1], 'HEAD^:packages/bumped/package.json')
    return JSON.stringify({ name: 'bumped', version: '1.2.2' })
  })
  assert.deepEqual(selected, items.slice(2))
  assert.deepEqual(versionChanges(items, '/repo', () => ''), [])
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

test('H3 prereleases stage only to the isolated H3 test tag, stable staging is unchanged',()=>{
  const plan=planStage([candidate('@leofcoin/launch-chain',{version:'0.7.0-h3.0',dependencies:{'@leofcoin/lib':'1.5.0-h3.0'}}),candidate('@leofcoin/lib',{version:'1.5.0-h3.0'}),candidate('@leofcoin/stable')])
  const calls=[]
  stagePackages(plan,(cmd,args)=>calls.push([cmd,...args]))
  assert.deepEqual(calls.map(c=>[c[3],c.slice(7)]),[
    ['/packages/@leofcoin/lib',['--tag','h3-lfc-testnet']],
    ['/packages/@leofcoin/launch-chain',['--tag','h3-lfc-testnet']],
    ['/packages/@leofcoin/stable',[]]
  ])
})
