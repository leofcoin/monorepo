import { readFile, readdir } from 'node:fs/promises'
import { join, relative, resolve, sep } from 'node:path'
import { createRequire } from 'node:module'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { publicChainId, publicGenesisBase64, publicStars } from '@leofcoin/lib/pq-h3-public-profile'
import { validatePqH3Genesis } from '@leofcoin/lib/pq-h3-genesis'

// Use the same locked parser that the declared Rollup esbuild plugin uses,
// rather than regex-scanning arbitrary JS strings for import statements.
const require = createRequire(import.meta.url)
const { init, parse } = createRequire(require.resolve('rollup-plugin-esbuild'))('es-module-lexer')
const defaultRoot = join(import.meta.dirname, '..', 'www')
const routes = {
  'shell.js': ['wallet','dex','address-book','identity','explorer','validator','stats','editor','chat','browser','faucet','settings'],
  'wallet.js': ['wallet-send','wallet-receive','wallet-pay','wallet-transactions','wallet-payments'],
  'identity.js': ['identity-dashboard','identity-accounts','identity-account','identity-actions'],
  'explorer.js': ['explorer-dashboard','explorer-blocks','explorer-block','explorer-block-transactions','explorer-transactions','explorer-transaction','explorer-pool','explorer-account']
}
const routeModules = Object.values(routes).flat().map(route => `${route}.js`)
const requiredFiles = ['index.html','shell.js','sw.js','manifest.json','chain/node-browser.js','chain/chain.js','chain/pq.js','chain/pq-genesis.json',
  'workers/machine-worker.js','h3-swarm/client.js','h3-swarm/pq-session-provider.js','fonts/NotoColorEmoji.ttf',...routeModules]
const routeImports = {
  'shell.js': '`./${selected}.js`',
  'wallet.js': '`./wallet-${selected}.js`',
  'identity.js': '`./identity-${selected}.js`',
  'explorer.js': '`./explorer-${selected}.js`'
}

export async function validateStaticBuild(directory = defaultRoot) {
  const root = resolve(directory), files = new Set(), modules = new Map()
  const scoped = absolute => {
    const path = relative(root,absolute)
    if (!path || path === '..' || path.startsWith(`..${sep}`)) throw Error('Static asset escapes the site root')
    return path.split(sep).join('/')
  }
  async function walk(directory) {
    for (const entry of await readdir(directory,{withFileTypes:true})) {
      const absolute=join(directory,entry.name), path=scoped(absolute)
      if(entry.isDirectory())await walk(absolute)
      else if(entry.isFile())files.add(path)
      else throw Error(`Static site contains a symlink or non-file: ${path}`)
    }
  }
  await walk(root)
  const requireFile = (name, source='required asset') => {
    if(!files.has(name))throw Error(`Missing static asset ${name} (${source})`)
    return name
  }
  const read = name => readFile(join(root,requireFile(name)),'utf8')
  for(const name of requiredFiles)requireFile(name)
  await init
  let relativeImports=0
  for(const name of files)if(name.endsWith('.js')){
    const source=await read(name), [imports]=parse(source), dependencies=[]
    for(const entry of imports){
      if(!entry.n)continue // explicit computed routes checked below
      if(entry.n.startsWith('/'))throw Error(`Root-absolute module import in ${name}: ${entry.n}`)
      if(entry.n.startsWith('.')){
        const target = new URL(entry.n,pathToFileURL(join(root,name)))
        if(target.protocol!=='file:')throw Error(`Invalid relative module import in ${name}`)
        const dependency=requireFile(scoped(fileURLToPath(target)),name)
        relativeImports++
        if(entry.d===-1)dependencies.push({dependency})
      } else if(entry.d===-1)dependencies.push({bare:entry.n})
    }
    modules.set(name,{source,imports,dependencies})
  }
  // Browser entrypoints may contain intentionally guarded Node-only dynamic
  // imports in other legacy build chunks. None may leak into the eager H3/UI
  // module graph, which would stop the node from loading before login.
  const visited = new Set()
  function visit(name){
    if(visited.has(name))return
    visited.add(name)
    const module=modules.get(name)
    if(!module)throw Error(`Missing browser module: ${name}`)
    for(const item of module.dependencies){
      if(item.bare)throw Error(`Unresolved eager browser import in ${name}: ${item.bare}`)
      visit(item.dependency)
    }
  }
  for(const name of ['shell.js','workers/machine-worker.js','h3-swarm/client.js','h3-swarm/pq-session-provider.js',...routeModules])visit(name)
  for(const [name,expression] of Object.entries(routeImports)){
    const {source,imports}=modules.get(name)
    if(!imports.some(entry=>entry.d>=0&&!entry.n&&source.slice(entry.s,entry.e)===expression))throw Error(`Missing expected dynamic route import in ${name}`)
  }
  // Also cover the URL-computed imports of the node runtimes and worker; those
  // would otherwise not appear as literal specifiers in the module lexer.
  const shell=modules.get('shell.js').source, editor=modules.get('editor.js').source, chat=modules.get('chat.js').source, browser=modules.get('browser.js').source
  const resolveFromBase = new Set([...shell.matchAll(/new URL\(\s*["'](\.\/[^"']+)["']\s*,\s*document\.baseURI\s*\)/g)].map(match=>match[1].slice(2)))
  for(const name of ['chain/node-browser.js','chain/chain.js','chain/pq.js','chain/pq-genesis.json','workers/machine-worker.js']){
    if(!resolveFromBase.has(name))throw Error(`Browser node no longer resolves ${name} from the deployed site base URL`)
    requireFile(name,'document.baseURI')
  }
  for(const name of resolveFromBase)requireFile(name,'document.baseURI')
  for(const bundle of [shell,editor,chat,browser])if(bundle.includes('/packages/node/'))throw Error('Static bundle contains a source-tree asset URL')
  const h3Routes=shell.match(/\bh3Supported\s*=\s*(?:\/\*[^*]*\*\/\s*)?new Set\(\s*(\[[^\]]+\])\s*\)/)?.[1]
  if(!h3Routes || !['wallet','validator','chat','editor','browser'].every(route=>JSON.parse(h3Routes).includes(route)))throw Error('Required H3 routes are not enabled in the built shell')
  // Monaco has been replaced by the self-contained contract review/publish
  // view. Validate that view and its actual imports, not an unused editor SDK.
  for(const [bundle,markers,label] of [[editor,['Review contract','Sign and publish contract'],'contract editor'],
    [chat,['Offline encrypted file exchange'],'H3 chat'],[browser,['Pairing link','Connect node','Start browser','Open local browser companion'],'local Browser tab'],[shell,['wallet-qr-camera','wallet-qr-file','wallet-import-confirm'],'wallet QR import']])
    if(!markers.every(marker=>bundle.includes(marker)))throw Error(`Missing ${label} controls in built browser node`)

  const pinned=Buffer.from(publicGenesisBase64,'base64')
  if(pinned.toString('base64')!==publicGenesisBase64)throw Error('Non-canonical pinned public genesis')
  const genesis=validatePqH3Genesis(pinned,publicChainId)
  if(genesis.chainId!==publicChainId)throw Error('Shared H3 genesis differs from its pin')
  const selection=[...modules.keys()].filter(name=>/^network-selection-[^/]+\.js$/.test(name))
  if(selection.length!==1||!visited.has(selection[0]))throw Error('Expected exactly one reachable built network selection module')
  const networkSource=modules.get(selection[0]).source
  const quotedConst=name=>networkSource.match(new RegExp(`\\bconst\\s+${name}\\s*=\\s*("[^"\\r\\n]+")`))?.[1]
  const stars=networkSource.match(/\bconst\s+publicStars\s*=\s*(?:\/\*[^*]*\*\/\s*)?Object\.freeze\(\s*(\[[^\]]+\])\s*\)/)?.[1]
  if(quotedConst('publicChainId')!==JSON.stringify(publicChainId)||quotedConst('publicGenesisBase64')!==JSON.stringify(publicGenesisBase64)||
      !stars||JSON.stringify(JSON.parse(stars))!==JSON.stringify(publicStars))throw Error('Built H3 pin, genesis bytes or discovery Star differs from shared lib')

  const index=await read('index.html'),sw=await read('sw.js')
  if(!/<script\b[^>]*\bsrc=["']\.\/shell\.js["'][^>]*\btype=["']module["'][^>]*>/i.test(index))throw Error('Static index does not load the normal browser node from a relative URL')
  if(/<html\b[^>]*\bmanifest=/i.test(index))throw Error('Legacy HTML application cache is not allowed')
  if(sw!==await readFile(join(import.meta.dirname,'../src/sw.js'),'utf8')||/\b(?:fetch|respondWith|caches)\b/.test(sw))throw Error('Service worker must remain current and passive, without stale asset caching')
  console.log(`Validated ${requiredFiles.length} required static assets, ${relativeImports} relative module imports, ${visited.size} eager browser modules and shared H3 pin ${publicChainId.slice(-12)}; QR, Chat, Contracts and Browser tab are present; service worker is passive.`)
  return {files:files.size,relativeImports,eagerModules:visited.size,chainId:publicChainId}
}

if(process.argv[1]&&pathToFileURL(resolve(process.argv[1])).href===import.meta.url)await validateStaticBuild()
