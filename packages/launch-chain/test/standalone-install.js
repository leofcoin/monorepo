// Reuse built artifacts, but resolve every external dependency from npm, without
// workspace links. The unpublished packages travel together as tarballs.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const packages = fileURLToPath(new URL('../..', import.meta.url))
const temporary = mkdtempSync(join(tmpdir(), 'leofcoin-launch-package-'))
const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm'
const run = (command, args, cwd, timeout = 180_000) => execFileSync(command, args, {
  cwd, timeout, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe']
})

try {
  const dependencies = {}
  const artifacts = new Set()
  for (const name of ['crypto', 'storage', 'addresses', 'lib', 'workers', 'chain', 'launch-chain']) {
    const directory = join(packages, name)
    const entry = name === 'crypto' ? 'crypto.js' : 'exports/'
    assert.ok(existsSync(join(directory, entry)), `missing ${name} entry before test:package`)
    const [packed] = JSON.parse(run(npm, ['pack', '--json', '--pack-destination', temporary], directory))
    assert.ok(packed.files.some(file => file.path.startsWith(entry)), `missing ${name} package entry`)
    assert.ok(packed.files.every(file => !file.path.startsWith('node_modules/')))
    dependencies[packed.name] = `file:${join(temporary, packed.filename)}`
    artifacts.add(`node_modules/${packed.name}`)
  }
  writeFileSync(join(temporary, 'package.json'), JSON.stringify({ private: true, type: 'module', dependencies }))
  // No hooks are necessary for an offline normal node. HTTP/3 native loading is
  // covered by swarm's relay tests; do not run arbitrary installation hooks here.
  run(npm, ['install', '--ignore-scripts', '--omit=dev', '--no-audit', '--no-fund'], temporary)
  const lock = JSON.parse(readFileSync(join(temporary, 'package-lock.json'), 'utf8'))
  const addressesVersion = JSON.parse(readFileSync(join(packages, 'addresses/package.json'), 'utf8')).version
  assert.equal(lock.packages['node_modules/@leofcoin/addresses'].version, addressesVersion)
  assert.equal(
    Object.keys(lock.packages).filter(path => path === 'node_modules/@leofcoin/addresses' || path.endsWith('/node_modules/@leofcoin/addresses')).length,
    1,
    'all packages must use the same genesis addresses'
  )
  for (const [path, entry] of Object.entries(lock.packages)) {
    if (artifacts.has(path)) continue
    assert.ok(!entry.link, `unexpected workspace link: ${path}`)
    assert.ok(!/^(git\+|git:|github:|file:)/.test(entry.resolved ?? ''), `not from registry: ${path}`)
  }
  for (const name of ['@leofcoin/peernet','@netpeer/swarm']) {
    assert.ok(lock.packages[`node_modules/${name}`],`missing registry dependency: ${name}`)
    assert.equal(Object.keys(lock.packages).filter(path=>path.endsWith(`/node_modules/${name}`)||path===`node_modules/${name}`).length,1,`${name} must be deduplicated`)
  }
  const cli = join(temporary, 'node_modules/@leofcoin/launch-chain/exports/cli.js')
  assert.match(run(process.execPath, [cli, '--help'], temporary), /leofcoin node/)
  const installedManifest = JSON.parse(readFileSync(join(temporary, 'node_modules/@leofcoin/launch-chain/package.json'), 'utf8'))
  assert.ok(!installedManifest.dependencies['@leofcoin/pq-wallet'], 'private wallet must be bundled, not fetched from npm')
  assert.ok(!lock.packages['node_modules/@leofcoin/pq-wallet'], 'standalone install cannot depend on a private workspace')
  if (process.platform !== 'win32') {
    const pqRoot = join(temporary, 'isolated-pq')
    const initialized = run(process.execPath, [cli, 'pq-wallet-init', '--root', pqRoot], temporary)
    assert.match(initialized, /OFFLINE PQ wallet created/)
    assert.ok(!initialized.includes(readFileSync(join(pqRoot, '.pq-wallet-password'), 'utf8').trim()), 'CLI must not print its password')
    const pqSmokePath = join(temporary, 'pq-smoke.mjs')
    writeFileSync(pqSmokePath, readFileSync(new URL('./installed-pq-smoke.mjs', import.meta.url), 'utf8'))
    assert.match(run(process.execPath, [pqSmokePath], temporary, 30_000), /STANDALONE_PQ_OFFLINE_READY/)
  }
  const smoke = readFileSync(new URL('./installed-smoke.mjs', import.meta.url), 'utf8')
  // Workers inherit execArgv: --input-type=module would break their file entry.
  const smokePath = join(temporary, 'smoke.mjs')
  writeFileSync(smokePath, smoke)
  const output = run(process.execPath, [smokePath], temporary, 30_000)
  assert.match(output, /STANDALONE_LAUNCH_READY/)
  console.log(output.trim())
  console.log(`PASS: real-genesis offline launcher with registry peernet ${lock.packages['node_modules/@leofcoin/peernet'].version} / swarm ${lock.packages['node_modules/@netpeer/swarm'].version}`)
} catch (error) {
  // Preserve useful subprocess diagnostics without ever inspecting real stores.
  if (error.stdout) process.stderr.write(error.stdout)
  if (error.stderr) process.stderr.write(error.stderr)
  throw error
} finally {
  rmSync(temporary, { recursive: true, force: true })
}
