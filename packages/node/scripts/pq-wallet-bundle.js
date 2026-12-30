import { access, readFile, realpath } from 'node:fs/promises'
import { dirname, isAbsolute, join, relative, sep } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import nodeResolve from '@rollup/plugin-node-resolve'
import commonjs from '@rollup/plugin-commonjs'
import json from '@rollup/plugin-json'
import polyfill from 'rollup-plugin-polyfill-node'
import { assertPqH3WalletPackage } from '../src/controllers/pq-h3-wallet-provider.js'

/** Normal builds resolve the exact npm dependency from this workspace.
 * An explicit directory remains available for development fixtures only;
 * never fall back to the legacy wallet or to a different provider version. */
export async function resolvePqWalletEntry({ required = false, packageDir = process.env.LEOFCOIN_PQ_H3_WALLET_PACKAGE_DIR } = {}) {
  if (!packageDir) {
    let entry
    try { entry = fileURLToPath(import.meta.resolve('@leofcoin/multi-wallet/pq-h3')) }
    catch (error) {
      if (!['ERR_MODULE_NOT_FOUND','ERR_PACKAGE_PATH_NOT_EXPORTED'].includes(error?.code)) throw error
      if (required) throw new Error('Install the exact @leofcoin/multi-wallet@10.0.0 dependency with npm install or npm ci', { cause: error })
      return undefined
    }
    packageDir = dirname(dirname(await realpath(entry)))
  }
  const directory = await realpath(packageDir)
  const metadata = JSON.parse(await readFile(join(directory, 'package.json'), 'utf8'))
  if (metadata.name !== '@leofcoin/multi-wallet' || metadata.version !== '10.0.0' ||
      metadata.exports?.['./pq-h3']?.import !== './exports/pq-h3-wallet.js')
    throw new Error('An exact @leofcoin/multi-wallet H3 build is required')
  const entry = join(directory, 'exports/pq-h3-wallet.js')
  await access(entry)
  assertPqH3WalletPackage(await import(pathToFileURL(entry).href))
  return entry
}

const classicWalletModule = id => /(?:^|\/)(?:@leofcoin\/(?:multi-wallet(?:-legacy)?|generate-account|identity-utils)|multi-signature)(?:\/|$)/.test(id)||
  /(?:^|\/)@leofcoin\/peernet\/(?:exports\/)?(?:browser\/)?(?:identity|generate-account)(?:[-.]|$)/.test(id)
const inside = (root, path) => {
  const part = relative(root,path)
  return Boolean(part)&&part!=='..'&&!part.startsWith('..'+sep)&&!isAbsolute(part)
}

// Do not alias every wallet consumer indiscriminately to H3. Only the exact
// explicit PQ entry may select this candidate. All output modules (including
// chunks inlined by Rollup) must be free of classical wallet implementations.
const explicitPqWalletProvider = walletEntry => ({
  name:'explicit-pq-wallet-provider',
  async resolveId(id, importer) {
    if(id!=='@leofcoin/multi-wallet'&&!id.startsWith('@leofcoin/multi-wallet/'))return null
    const expected=await realpath(fileURLToPath(new URL('../src/pq-wallet/entry.js',import.meta.url)))
    if(id!=='@leofcoin/multi-wallet/pq-h3'||!importer||await realpath(importer)!==expected)this.error('Only the explicit PQ wallet entry may select the H3 provider')
    return walletEntry
  },
  async generateBundle(_output,bundle){
    const walletRoot=dirname(dirname(await realpath(walletEntry)))
    let included=false
    for(const chunk of Object.values(bundle)){
      if(chunk.type!=='chunk')continue
      for(const module of Object.keys(chunk.modules)){
        if(isAbsolute(module)){
          const actual=await realpath(module).catch(()=>module)
          if(inside(walletRoot,actual)){included=true;continue}
        }
        if(classicWalletModule(module))this.error('Classical wallet module in isolated PQ bundle: '+module)
      }
      for(const external of [...chunk.imports,...chunk.dynamicImports])
        if(classicWalletModule(external))this.error('Classical wallet dependency in isolated PQ bundle: '+external)
    }
    if(!included)this.error('Expected exact H3 provider in isolated PQ wallet output')
  }
})

export const pqWalletPlugins = walletEntry => [
  explicitPqWalletProvider(walletEntry),
  nodeResolve({ browser: true, mainFields: ['browser', 'module', 'main'] }), json(), commonjs(), polyfill()
]

// The normal browser serves both modes; its initial bootstrap is shared and
// must not statically load the classical shell or wallet. Rollup can otherwise
// hoist dependencies across entrypoints despite source-level dynamic routing.
export const assertClassicalShellNotEager=()=>({
  name:'assert-classical-shell-not-eager',
  generateBundle(_output,bundle){
    const roots=Object.values(bundle).filter(chunk=>chunk.type==='chunk'&&chunk.isEntry&&chunk.facadeModuleId?.endsWith('/src/browser-bootstrap.js'))
    if(roots.length!==1)this.error('Missing browser bootstrap for wallet isolation check')
    const forbidden=id=>classicWalletModule(id)||id.endsWith('/src/shell.ts')||
      /\/src\/controllers\/(?:identity\.ts|chat-security\.js|transfer\.js)$/.test(id)
    const seen=new Set()
    const visit=name=>{
      if(seen.has(name))return
      seen.add(name)
      const chunk=bundle[name]
      if(!chunk||chunk.type!=='chunk'){
        if(forbidden(name))this.error('Eager classical dependency in browser bootstrap: '+name)
        return
      }
      for(const module of Object.keys(chunk.modules))if(forbidden(module))this.error('Eager classical module in browser bootstrap: '+module)
      for(const dependency of chunk.imports)visit(dependency)
    }
    visit(roots[0].fileName)
  }
})

export function failUnresolvedImport(warning, defaultHandler) {
  if (warning.code === 'UNRESOLVED_IMPORT') throw new Error(warning.message)
  defaultHandler(warning)
}

export async function injectPqWorkspace(index, file = new URL('../src/pq-wallet/index.html', import.meta.url)) {
  // Build-time trusted markup reuse; never inject user-provided HTML.
  const markup = (await readFile(file, 'utf8')).match(/<main id="pq-wallet-main">[\s\S]*?<\/main>/)?.[0]
  const placeholder = '<!-- pq-wallet-workspace -->'
  if (!markup || index.split(placeholder).length !== 2) throw new Error('The PQ workspace template is missing or ambiguous')
  return index.replace(placeholder, markup)
}

export function integratedPqBundle(walletEntry) {
  return {
    input: walletEntry ? './src/pq-wallet/entry.js' : './src/pq-wallet/unavailable.js',
    output: { file: './www/pq-wallet.js', format: 'es', inlineDynamicImports: true },
    plugins: walletEntry ? pqWalletPlugins(walletEntry) : [],
    onwarn: failUnresolvedImport
  }
}
