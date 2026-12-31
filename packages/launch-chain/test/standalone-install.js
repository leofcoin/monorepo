// Reuse built artifacts, but resolve every external dependency from npm, without
// workspace links. The unpublished packages travel together as tarballs.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const packages = fileURLToPath(new URL('../..', import.meta.url))
const temporary = realpathSync(mkdtempSync(join(tmpdir(), 'leofcoin-launch-package-')))
const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm'
const run = (command, args, cwd, timeout = 180_000) => execFileSync(command, args, {
  cwd, timeout, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe']
})

try {
  const dependencies = {}
  const artifacts = new Set()
  for (const name of ['crypto', 'storage', 'addresses', 'utils', 'lib', 'workers', 'chain', 'endpoints', 'endpoint-clients', 'launch-chain']) {
    const directory = join(packages, name)
    const entry = name === 'crypto' ? 'crypto.js' : 'exports/'
    assert.ok(existsSync(join(directory, entry)), `missing ${name} entry before test:package`)
    const [packed] = JSON.parse(run(npm, ['pack', '--json', '--pack-destination', temporary], directory))
    assert.ok(packed.files.some(file => file.path.startsWith(entry)), `missing ${name} package entry`)
    assert.ok(packed.files.every(file => !file.path.startsWith('node_modules/')))
    dependencies[packed.name] = `file:${join(temporary, packed.filename)}`
    artifacts.add(`node_modules/${packed.name}`)
  }
  // A normal npm install must be safe without requiring consumer overrides.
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
  const utilsVersion = JSON.parse(readFileSync(join(packages, 'utils/package.json'), 'utf8')).version
  assert.equal(lock.packages['node_modules/@leofcoin/utils'].version, utilsVersion)
  assert.equal(Object.keys(lock.packages).filter(path => path === 'node_modules/@leofcoin/utils' || path.endsWith('/node_modules/@leofcoin/utils')).length, 1, 'all consumers use the exact candidate numeric implementation')
  for (const [path, entry] of Object.entries(lock.packages)) {
    if (artifacts.has(path)) continue
    assert.ok(!entry.link, `unexpected workspace link: ${path}`)
    assert.ok(!/^(git\+|git:|github:|file:)/.test(entry.resolved ?? ''), `not from registry: ${path}`)
  }
  for (const name of ['@leofcoin/peernet','@netpeer/swarm']) {
    assert.ok(lock.packages[`node_modules/${name}`],`missing registry dependency: ${name}`)
    assert.equal(Object.keys(lock.packages).filter(path=>path.endsWith(`/node_modules/${name}`)||path===`node_modules/${name}`).length,1,`${name} must be deduplicated`)
  }
  const peernetPin=JSON.parse(readFileSync(join(packages,'lib/package.json'),'utf8')).dependencies['@leofcoin/peernet']
  assert.equal(lock.packages['node_modules/@leofcoin/peernet'].version,peernetPin)
  assert.equal(JSON.parse(run(npm,['audit','--omit=dev','--json'],temporary)).metadata.vulnerabilities.total,0,
    'normal npm installation must have no known production advisories without overrides')
  const cli = join(temporary, 'node_modules/@leofcoin/launch-chain/exports/cli.js')
  assert.match(run(process.execPath, [cli, '--help'], temporary), /leofcoin node/)
  const installedManifest = JSON.parse(readFileSync(join(temporary, 'node_modules/@leofcoin/launch-chain/package.json'), 'utf8'))
  assert.equal(installedManifest.dependencies['@leofcoin/peernet'],peernetPin,
    'native gateway provider must be directly pinned to the same exact Peernet as ordinary chain packages')
  const gatewaySmoke=run(process.execPath,['--input-type=module','-e',`
    import assert from 'node:assert/strict'
    import {mkdir,stat} from 'node:fs/promises'
    import {join} from 'node:path'
    import {nodeGatewayPeerId,startNodeBrowserGateway} from '@leofcoin/peernet/gateway-node'
    const root=join(process.cwd(),'gateway-smoke')
    await mkdir(root,{mode:0o700})
    const first=await nodeGatewayPeerId(root),second=await nodeGatewayPeerId(root)
    assert.match(first,/^pq-peer1:[0-9a-f]{128}$/)
    assert.equal(first,second)
    assert.equal((await stat(join(root,'browser-gateway','routing.seed'))).mode&0o077,0)
    assert.equal(typeof startNodeBrowserGateway,'function')
    console.log('STANDALONE_GATEWAY_PROVIDER_READY')
  `],temporary)
  assert.match(gatewaySmoke,/STANDALONE_GATEWAY_PROVIDER_READY/)
  assert.ok(!installedManifest.dependencies['@leofcoin/pq-wallet'], 'private wallet must be bundled, not fetched from npm')
  assert.ok(!lock.packages['node_modules/@leofcoin/pq-wallet'], 'standalone install cannot depend on a private workspace')
  if (process.platform !== 'win32') {
    const pinned = join(temporary, 'node_modules/@leofcoin/launch-chain/pq-genesis.json')
    const original = readFileSync(pinned)
    assert.deepEqual(original, readFileSync(join(packages, 'launch-chain/pq-genesis.json')))
    const bundledRoot = join(temporary, 'bundled-pq')
    const check = () => run(process.execPath, [cli, 'status', '--network','leofcoin:pq', '--root', bundledRoot, '--no-stars'], temporary, 30_000)
    const launchPath = join(temporary, 'bundled-smoke.mjs')
    writeFileSync(launchPath, `
      import launch from '@leofcoin/launch-chain'
      import { startNode } from '@leofcoin/launch-chain/node'
      import assert from 'node:assert/strict'
      const options = { root: process.argv[2], stars: [] }
      const node = await (process.argv[3] === 'api' ? launch : startNode)(options)
      assert.equal(globalThis.peernet.ledgerNetwork, 'leofcoin:pq')
      assert.deepEqual(node.endpoints, { http: [], ws: [] })
      assert.equal((await node.chain.getChainIdentity()).chainId, process.argv[4])
      node.stop()
      process.exit(0)
    `)
    for (const path of ['api', 'node']) {
      run(process.execPath, [launchPath, bundledRoot, path, JSON.parse(original).chainId], temporary, 30_000)
    }
    const profile = join(bundledRoot, 'pq-wallet.json')
    const before = readFileSync(profile)
    const status = check()
    assert.ok(status.includes(JSON.parse(original).chainId))
    assert.match(status, /transport: OFFLINE/)
    assert.deepEqual(readFileSync(profile), before)
    writeFileSync(pinned, Buffer.concat([original, Buffer.from(' ')]))
    assert.throws(check, /Bundled PQ genesis checksum mismatch/)
    writeFileSync(pinned, original)
    const pqRoot = join(temporary, 'isolated-pq')
    const initialized = run(process.execPath, [cli, 'pq-wallet-init', '--network','leofcoin:pq', '--root', pqRoot], temporary)
    assert.match(initialized, /OFFLINE PQ wallet created/)
    assert.ok(!initialized.includes(readFileSync(join(pqRoot, '.pq-wallet-password'), 'utf8').trim()), 'CLI must not print its password')
    const pqSmokePath = join(temporary, 'pq-smoke.mjs')
    writeFileSync(pqSmokePath, readFileSync(new URL('./installed-pq-smoke.mjs', import.meta.url), 'utf8'))
    assert.match(run(process.execPath, [pqSmokePath], temporary, 30_000), /STANDALONE_PQ_OFFLINE_READY/)

    // The ordinary CLI defaults to H3 on a fresh isolated wallet root.
    const h3Root=join(temporary,'isolated-h3')
    const h3=run(process.execPath,[cli,'account','--root',h3Root],temporary)
    const account=h3.match(/^account: (lfc:[1-9A-HJ-NP-Za-km-z]+)$/m)?.[1]
    assert.ok(account&&account.length<=76,'default address must be compact lfc:')
    const password=readFileSync(join(h3Root,'.h3-wallet-password'),'utf8').trim()
    assert.ok(!h3.includes(password),'default account must not print its password')
    assert.match(run(process.execPath,[cli,'account','--root',h3Root],temporary),new RegExp(account))
    const genesisFile=join(temporary,'public-h3.bin')
    assert.match(run(process.execPath,[cli,'h3-genesis','--output',genesisFile],temporary),/H3 chain ID:/)
    const profilePath=join(temporary,'h3-pin-smoke.mjs')
    writeFileSync(profilePath,`
      import assert from 'node:assert/strict'
      import {readFileSync} from 'node:fs'
      import {validatePqH3Genesis} from '@leofcoin/lib/pq-h3-genesis'
      import {publicChainId,publicGenesisBase64} from '@leofcoin/lib/pq-h3-public-profile'
      import {decodePqH3Address} from '@leofcoin/lib/pq-h3-address'
      const bytes=readFileSync(process.argv[2])
      assert.deepEqual(bytes,Buffer.from(publicGenesisBase64,'base64'))
      const g=validatePqH3Genesis(bytes,publicChainId)
      assert.equal(g.contractPolicy,'immutable-record:v1')
      assert.equal(decodePqH3Address(process.argv[3]).length,48)
    `)
    run(process.execPath,[profilePath,genesisFile,account],temporary)
    const initializedH3=run(process.execPath,[cli,'validator','--initialize','--root',h3Root],temporary,45_000)
    assert.match(initializedH3,/"type":"initialized"/)
    assert.ok(existsSync(join(h3Root,'validator-config.json')))
    assert.throws(()=>run(process.execPath,[cli,'validator','--initialize','--root',h3Root],temporary,45_000),
      /exist|fresh|already|root/i,'never reset an existing H3 signing journal')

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
