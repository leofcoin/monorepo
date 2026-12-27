/** Verify explicitly supplied, trusted LOCAL candidate tarballs against a
 * genuine npm-generated isolated fixture lock and installed package bytes.
 * Does not build, extract into an installation, fetch, publish or authorize
 * mainnet. Same-version local artifacts are NOT registry releases.
 */
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { lstat, readFile, readdir, realpath, writeFile } from 'node:fs/promises'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { pathToFileURL, fileURLToPath } from 'node:url'

const specs=[
  {name:'@leofcoin/multi-wallet',version:'8.0.0',filename:'leofcoin-multi-wallet-8.0.0.tgz',entry:'exports/index.js'},
  {name:'@netpeer/swarm',version:'0.11.0',filename:'netpeer-swarm-0.11.0.tgz',entry:'exports/client.js'},
  {name:'@leofcoin/peernet',version:'4.1.3',filename:'leofcoin-peernet-4.1.3.tgz',entry:'exports/peernet.js'}
]
const required=['fixture','tar-dir','repeat-dir']
const optional=['runtime-root','output']
const arg={}
for(let i=2;i<process.argv.length;i+=2){
  const key=process.argv[i]?.slice(2),value=process.argv[i+1]
  assert(process.argv[i]?.startsWith('--')&&[...required,...optional].includes(key)&&value&&!Object.hasOwn(arg,key),'Invalid or duplicate argument')
  arg[key]=resolve(value)
}
assert(required.every(key=>arg[key]),'Usage: node scripts/verify-pq-local-release.js --fixture DIR --tar-dir DIR --repeat-dir DIR [--runtime-root DIR] [--output FILE]')
const hash=(bytes,algorithm='sha256',encoding='hex')=>createHash(algorithm).update(bytes).digest(encoding)
const within=(root,path)=>{const r=relative(root,path);return Boolean(r)&&r!=='..'&&!r.startsWith('..'+sep)&&!isAbsolute(r)}
const boundedFile=async(path,max)=>{
  const stat=await lstat(path);assert(stat.isFile()&&stat.size<=max,'Nonregular or oversized file: '+path)
  const data=await readFile(path);assert(data.length===stat.size,'File changed during verification');return data
}
const json=async path=>JSON.parse((await boundedFile(path,32*1024*1024)).toString('utf8'))
const exactPath=async(root,path)=>{
  const actual=await realpath(path);assert(within(root,actual),'Path escaped explicit fixture: '+path)
  assert.equal(actual,resolve(path),'Unexpected linked path: '+path);return actual
}
function tar(bytes,args,max=32*1024*1024){
  return execFileSync('tar',args,{input:bytes,maxBuffer:max,timeout:10000,stdio:['pipe','pipe','pipe']})
}
async function inspectArchive(spec,root,repeat){
  const path=join(root,spec.filename),second=join(repeat,spec.filename)
  const bytes=await boundedFile(path,32*1024*1024),rebuilt=await boundedFile(second,32*1024*1024)
  assert(bytes.equals(rebuilt),'Second build tarball is not byte-identical: '+spec.name)
  const list=tar(bytes,['-tzf','-'],1024*1024).toString('utf8').trimEnd().split('\n')
  assert(list.length>0&&list.length<=2048&&new Set(list).size===list.length,'Invalid tar inventory')
  const files=new Map();let total=0
  for(const member of list){
    assert(/^package\/[A-Za-z0-9._/-]+$/.test(member)&&member.split('/').every(part=>part&&part!=='.'&&part!=='..'),'Unexpected archive member: '+member)
    const file=member.slice('package/'.length)
    const body=tar(bytes,['-xOzf','-',member])
    total+=body.length;assert(total<=128*1024*1024,'Archive uncompressed limit exceeded')
    files.set(file,{sha256:hash(body),bytes:body.length,...(file==='package.json'?{metadata:JSON.parse(body.toString('utf8'))}:{})})
  }
  const metadata=files.get('package.json')?.metadata
  assert(metadata?.name===spec.name&&metadata.version===spec.version&&files.has(spec.entry),'Archive does not match expected package and export')
  const integrity='sha512-'+hash(bytes,'sha512','base64')
  return {spec,path,files,integrity,sha256:hash(bytes),bytes:bytes.length}
}
async function listTree(root,sub='',excludeNodeModules=false){
  const entries=await readdir(join(root,sub),{withFileTypes:true}),files=[]
  for(const entry of entries){
    if(excludeNodeModules&&!sub&&entry.name==='node_modules')continue
    const name=sub?sub+'/'+entry.name:entry.name
    assert(!entry.isSymbolicLink(),'Unexpected linked package member: '+name)
    if(entry.isDirectory())files.push(...await listTree(root,name,excludeNodeModules))
    else{assert(entry.isFile(),'Unexpected nonregular installed member: '+name);files.push(name)}
    assert(files.length<=2048,'Installed package inventory exceeds bound')
  }
  return files.sort()
}
async function verifyInstalled(root,path,artifact,strict=true){
  await exactPath(root,path)
  for(const [name,expected] of artifact.files){
    const file=await exactPath(path,join(path,name))
    const bytes=await boundedFile(file,32*1024*1024)
    assert(bytes.length===expected.bytes&&hash(bytes)===expected.sha256,'Installed artifact file differs: '+artifact.spec.name+'/'+name)
  }
  if(strict)assert.deepEqual(await listTree(path,'',true),[...artifact.files.keys()].sort(),'Installed package inventory differs from tarball')
  else assert.deepEqual(await listTree(path,'exports'),[...artifact.files.keys()].filter(name=>name.startsWith('exports/')).sort(),'Overlay runtime export inventory differs from tarball')
}
function resolveImport(name,parent){
  // Resolution only: do not execute the imported dependency. The explicit
  // parent URL also catches nested registry copies that shadow local tarballs.
  const source='console.log(import.meta.resolve(process.argv[1],process.argv[2]))'
  const result=execFileSync(process.execPath,['--experimental-import-meta-resolve','--input-type=module','-e',source,name,pathToFileURL(parent).href],{encoding:'utf8',timeout:10000,maxBuffer:16384}).trim()
  return fileURLToPath(result)
}
const fixture=await realpath(arg.fixture),tarRoot=await realpath(arg['tar-dir']),repeat=await realpath(arg['repeat-dir'])
assert(tarRoot!==repeat,'Second build must be in a separate directory')
const lock=await json(join(fixture,'package-lock.json')),manifest=await json(join(fixture,'package.json'))
assert(manifest.private===true&&lock.name===manifest.name&&lock.lockfileVersion>=2&&lock.packages,'Expected genuine private fixture npm lock')
const artifacts=new Map(),resolutions={}
for(const spec of specs){
  const artifact=await inspectArchive(spec,tarRoot,repeat)
  const path=join(fixture,'node_modules',spec.name),entry=lock.packages['node_modules/'+spec.name]
  assert(entry?.version===spec.version&&entry.integrity===artifact.integrity&&typeof entry.resolved==='string'&&entry.resolved.startsWith('file:'),'Lock does not pin the exact local artifact: '+spec.name)
  assert.equal(await realpath(resolve(fixture,entry.resolved.slice(5))),await realpath(artifact.path),'Lock resolved a different tarball')
  assert.equal(manifest.dependencies?.[spec.name],entry.resolved,'Private fixture manifest differs from lock')
  await verifyInstalled(fixture,path,artifact)
  artifacts.set(spec.name,artifact)
  const importName=spec.name==='@netpeer/swarm'?spec.name+'/client':spec.name
  assert.equal(await realpath(resolveImport(importName,join(fixture,'package.json'))),await realpath(join(path,spec.entry)),'Root runtime resolved unexpected entry')
  resolutions[importName]=relative(fixture,await realpath(join(path,spec.entry)))
}
for(const name of ['@netpeer/swarm','@leofcoin/peernet']){
  const rows=Object.keys(lock.packages).filter(p=>p.endsWith('/'+name))
  assert.deepEqual(rows,['node_modules/'+name],'Nested SDK may shadow the exact candidate')
}
const peerEntry=join(fixture,'node_modules/@leofcoin/peernet/exports/peernet.js')
for(const entry of ['pq-tls','pq-discovery','pq-discovery-store','pq-public-endpoint']){
  const name='@netpeer/swarm/'+entry
  const path=await realpath(resolveImport(name,peerEntry))
  assert.equal(path,await realpath(join(fixture,'node_modules/@netpeer/swarm/exports',entry+'.js')),'Peernet resolved unexpected Swarm artifact')
  resolutions['peernet -> '+name]=relative(fixture,path)
}
const legacyWallets=Object.entries(lock.packages).filter(([p,v])=>p.endsWith('/@leofcoin/multi-wallet')&&v.version!=='8.0.0').map(([path,value])=>({path,version:value.version}))
const peerWallet=await realpath(resolveImport('@leofcoin/multi-wallet',peerEntry))
assert(within(fixture,peerWallet),'Peernet wallet resolution escaped fixture')
resolutions['peernet -> @leofcoin/multi-wallet']=relative(fixture,peerWallet)
const runtimeOverlays=[]
if(arg['runtime-root']){
  const runtime=await realpath(arg['runtime-root'])
  // Overlay is deliberately not called a clean install of the whole monorepo.
  // Verify exact candidate artifact bytes and all exports at actual import sites.
  const parents=[join(runtime,'packages/chain/exports/node.js'),join(runtime,'scripts/test-pq-consensus-runtime.js')]
  for(const parent of parents){
    const peerPath=await realpath(resolveImport('@leofcoin/peernet',parent))
    const peerRoot=dirname(dirname(peerPath))
    assert.equal(peerPath,join(peerRoot,'exports/peernet.js'))
    await verifyInstalled(runtime,peerRoot,artifacts.get('@leofcoin/peernet'),false)
    const swarmPath=await realpath(resolveImport('@netpeer/swarm/pq-tls',peerPath)),swarmRoot=dirname(dirname(swarmPath))
    assert.equal(swarmPath,join(swarmRoot,'exports/pq-tls.js'))
    await verifyInstalled(runtime,swarmRoot,artifacts.get('@netpeer/swarm'),false)
    runtimeOverlays.push({parent:relative(runtime,parent),peernet:relative(runtime,peerPath),swarm:relative(runtime,swarmPath)})
  }
}
const report={schema:'leofcoin:local-pq-artifact-provenance:v1',status:'verified-local-artifact-bytes',node:process.version,openssl:process.versions.openssl,
  fixtureLockSha256:hash(await boundedFile(join(fixture,'package-lock.json'),32*1024*1024)),
  artifacts:[...artifacts.values()].map(({spec,sha256,integrity,bytes,files})=>({name:spec.name,version:spec.version,filename:spec.filename,sha256,integrity,bytes,files:files.size,entrySha256:files.get(spec.entry).sha256,identicalSecondBuild:true})),
  resolutions,legacyWallets,runtimeOverlays,
  limitations:['Not published registry artifacts, not a fully clean monorepo installation, not an audit or launch authorization.',
    'Legacy dependent wallet versions are visible; PQ tests must explicitly select v8 identity without legacy fallback.']}
if(arg.output)await writeFile(arg.output,JSON.stringify(report,null,2)+'\n')
console.log(JSON.stringify(report,null,2))
