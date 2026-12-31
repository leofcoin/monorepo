/** Explicit isolated Chromium checkpoint qualification. The genuine synthetic
 * fixture is produced by pq-h3-checkpoint-journal.test.js. Pin only the
 * fixture's private pre-tree-shake lib build; standard generated runtime
 * modules and tracked source are never overwritten. */
import assert from 'node:assert/strict'
import {readFile,writeFile,mkdir,rm,mkdtemp} from 'node:fs/promises'
import {fileURLToPath,pathToFileURL} from 'node:url'
import {dirname,join,resolve} from 'node:path'
import {spawn} from 'node:child_process'
import {once} from 'node:events'
import {createServer} from 'node:http'
import {setTimeout as delay} from 'node:timers/promises'
import {rollup} from 'rollup'
import nodeResolve from '@rollup/plugin-node-resolve'
import commonjs from '@rollup/plugin-commonjs'
import json from '@rollup/plugin-json'
import polyfill from 'rollup-plugin-polyfill-node'
import typescript from '@rollup/plugin-typescript'
import modify from 'rollup-plugin-modify'
const repo=resolve(dirname(fileURLToPath(import.meta.url)),'../../../..'),fixturePath=process.env.LEOFCOIN_H3_CHECKPOINT_BROWSER_FIXTURE_OUTPUT,chromePath=process.env.CHROME_BIN
if(process.env.H3_CHECKPOINT_BROWSER_TEST!=='1'||!fixturePath||!chromePath)throw Error('Explicit isolated checkpoint Chrome fixture required')
const f=JSON.parse(await readFile(fixturePath,'utf8')),realPublic=(await import('@leofcoin/lib/pq-h3-public-profile')).publicChainId
assert.notEqual(f.chainId,realPublic);assert(/^lfc-pq-research-h3:chain:[0-9a-f]{128}$/.test(f.chainId));assert(/^[0-9a-f]{128}$/.test(f.checkpointRootId));assert(Number.isSafeInteger(f.checkpointRootHeight)&&f.checkpointRootHeight>=0)
const temp=await mkdtemp(join(dirname(fixturePath),'chrome-fixture-')),dist=join(temp,'www');await mkdir(dist);let browser,server,ws
const libRoot=join(repo,'packages/lib'),workerRoot=join(repo,'packages/workers'),privateLib=join(temp,'lib'),privateWorkers=join(dist,'workers')
const standard=await import('@leofcoin/lib/pq-h3-checkpoint')
assert.equal(standard.H3_PUBLIC_CHECKPOINT_ACTIVATION_HEIGHT,undefined)
assert.equal(standard.H3_PUBLIC_CHECKPOINT_ROOT_ID,undefined)
const expected=new Map([
 [join(libRoot,'src/pq-h3-public-profile.ts'),[['const publicChainId = '+JSON.stringify(realPublic),'const publicChainId = '+JSON.stringify(f.chainId)]]],
 [join(libRoot,'src/pq-h3-checkpoint.ts'),[
  ['const H3_PUBLIC_CHECKPOINT_ACTIVATION_HEIGHT = undefined;','const H3_PUBLIC_CHECKPOINT_ACTIVATION_HEIGHT = '+f.checkpointRootHeight+'n;'],
  ['const H3_PUBLIC_CHECKPOINT_ROOT_ID = undefined;','const H3_PUBLIC_CHECKPOINT_ROOT_ID = '+JSON.stringify(f.checkpointRootId)+';']
 ]]
])
// The TS plugin's load hook emits JavaScript before Rollup tree-shakes it.
// Matching the original declarations exactly once is intentionally fail-closed.
// Patching hashed chunks after tree-shaking would drop root/height comparisons.
const changed=new Set()
const syntheticPin={name:'isolated-synthetic-checkpoint-pin',transform(code,id){
 const replacements=expected.get(id);if(!replacements)return null
 assert(!changed.has(id),'Synthetic pin module transformed more than once')
 for(const [oldValue,newValue] of replacements){
  assert.equal(code.split(oldValue).length,2,'Unexpected pre-tree-shake checkpoint declaration: '+oldValue)
  code=code.replace(oldValue,newValue)
 }
 changed.add(id);return {code,map:null}
}}
const libPackage=JSON.parse(await readFile(join(libRoot,'package.json'),'utf8'))
const aliasLib={name:'private-fixture-lib',resolveId(source){
 if(source!=='@leofcoin/lib'&&!source.startsWith('@leofcoin/lib/'))return null
 const subpath=source==='@leofcoin/lib'?'.':'./'+source.slice('@leofcoin/lib/'.length),entry=libPackage.exports[subpath]?.import
 assert.equal(typeof entry,'string','Missing fixture lib export '+source)
 if(entry==='./src/bytecodes.json')return join(libRoot,entry)
 assert(entry.startsWith('./exports/')&&/^[a-zA-Z0-9-]+\.js$/.test(entry.slice('./exports/'.length)),'Unexpected fixture lib export '+entry)
 return join(privateLib,entry.slice('./exports/'.length))
}}
// Bare imports from private artifacts must resolve with the same package
// dependency ancestry as standard exports, not a coincidentally installed
// root dependency (notably when a workspace has a different wallet version).
const fixtureEntry=join(temp,'entry.js'),nodeRoot=join(repo,'packages/node')
const preserveDependencyScope={name:'fixture-original-dependency-scope',resolveId(source,importer,options){
 if(!importer||source.startsWith('.')||source.startsWith('/')||source.startsWith('\0'))return null
 const original=importer.startsWith(privateLib+'/')?join(libRoot,'exports','_fixture_.js'):
  importer.startsWith(privateWorkers+'/')?join(workerRoot,'exports','browser','_fixture_.js'):
  importer===fixtureEntry?join(nodeRoot,'src','_fixture_.js'):undefined
 return original?this.resolve(source,original,{...options,skipSelf:true}):null
}}
const resolveBrowser=options=>nodeResolve(options)
async function writeBundle(input,output){const bundle=await rollup(input);try{await bundle.write(output)}finally{await bundle.close()}}
try{
 const original=(await import(pathToFileURL(join(libRoot,'rollup.config.js')).href)).default
 assert.equal(original.length,1)
 const config=original[0]
 await writeBundle({...config,input:config.input.map(p=>join(libRoot,p)),plugins:[
  ...config.plugins.filter(p=>p.name!=='typescript'),
  typescript({tsconfig:join(libRoot,'tsconfig.json'),outDir:privateLib,declaration:false}),
  syntheticPin
 ]},{...config.output,dir:privateLib})
 assert.deepEqual([...changed].sort(),[...expected.keys()].sort())
 // Actual browser Machine sources and the production browser worker build's
 // plugin/entrypoint sequence, with the single fixture-only lib resolver.
 const workerEntries=['binary-worker.ts','machine-worker.ts','block-worker.js','execution-meter.ts','deterministic-crypto.ts'].map(p=>join(workerRoot,'src',p))
 await writeBundle({input:workerEntries,plugins:[
  aliasLib,preserveDependencyScope,json(),typescript({tsconfig:join(workerRoot,'tsconfig.json'),outDir:privateWorkers,declaration:false,emitDeclarationOnly:false}),
  resolveBrowser({mainFields:['module','browser']}),commonjs(),modify({'@leofcoin/workers/block-worker.js':'./block-worker.js'})
 ],onwarn(w,handler){if(w.code==='UNRESOLVED_IMPORT')throw Error(w.message);handler(w)}},{dir:privateWorkers,format:'es'})
 const entry=fixtureEntry,replicaPath=join(repo,'packages/node/src/pq-h3-peer/replica.js')
 await writeFile(entry,`import {H3PeerReplica,parseH3PeerRecord} from ${JSON.stringify(replicaPath)};
import { H3_PUBLIC_CHECKPOINT_ACTIVATION_HEIGHT,H3_PUBLIC_CHECKPOINT_ROOT_ID,createH3CheckpointAnchorFromReplayRecord,h3CheckpointRootBytes,h3LocalCheckpointRootId,isConfiguredH3CheckpointAnchor,openH3CheckpointRoot } from '@leofcoin/lib/pq-h3-checkpoint';
import {encodeValue,decodeValue} from '@leofcoin/binary';import {sha3_512} from '@noble/hashes/sha3.js';import {bytesToHex} from '@noble/hashes/utils.js';
const f=${JSON.stringify(f)},realPublic=${JSON.stringify(realPublic)};const bytes=x=>Uint8Array.from(atob(x),c=>c.charCodeAt(0)),genesisBytes=bytes(f.genesisBytes),expectedChainId=f.chainId,workerURL=new URL('./workers/machine-worker.js',location.href);
const open=()=>H3PeerReplica.open({genesisBytes,expectedChainId,workerURL});
const snap=async r=>({tip:r.tip.id,count:r.count,checkpoint:r.checkpointHeight,balance:String(await r.balance(f.creator))});
const rejects=fn=>{try{fn();return false}catch{return true}};
globalThis.checkpointTest=async()=>{let r=await open();for(const raw of f.records)await r.append(bytes(raw));const before=await snap(r);
const rootHeight=BigInt(f.checkpointRootHeight),current=r.proofContextAt(rootHeight),genesis=current.origin;
const anchorAt=height=>createH3CheckpointAnchorFromReplayRecord(genesis,parseH3PeerRecord(genesis,bytes(f.records[Number(height)])).input,r.proofContextAt(height),r.proofContextAt(height+1n));
const root=anchorAt(rootHeight),later=anchorAt(BigInt(f.records.length-1)),rawRoot=h3CheckpointRootBytes(root);
const rootFields=decodeValue(rawRoot);const otherBlockId=root.blockId.slice(0,-1)+(root.blockId.endsWith('0')?'1':'0');
const otherId=bytesToHex(sha3_512(encodeValue(['h3-local-checkpoint-anchor:v1',genesis.chainId,root.height,otherBlockId,root.rosterDigest])));
const otherRoot=openH3CheckpointRoot(genesis,encodeValue(rootFields.map((v,i)=>i===3?otherBlockId:v)),otherId);
const pins={exact:root.height===H3_PUBLIC_CHECKPOINT_ACTIVATION_HEIGHT&&root.id===H3_PUBLIC_CHECKPOINT_ROOT_ID&&isConfiguredH3CheckpointAnchor(root),wrongHeight:later.height!==root.height&&!isConfiguredH3CheckpointAnchor(later),wrongRoot:otherRoot.height===root.height&&otherRoot.id!==root.id&&!isConfiguredH3CheckpointAnchor(otherRoot),wrongChain:rejects(()=>openH3CheckpointRoot(genesis,encodeValue(rootFields.map((v,i)=>i===1?realPublic:v)),root.id))&&h3LocalCheckpointRootId({chainId:realPublic})===undefined,wrongPin:rejects(()=>openH3CheckpointRoot(genesis,rawRoot,'0'.repeat(128)))};
await r.saveCheckpoint(bytes(f.checkpoint));r.close();r=await open();const restored=await snap(r),history=await r.checkpointHistory();const archive=history.rows.map(x=>({source:x.proofSource,signers:x.signers.length,id:x.header.id}));r.close();const db=await new Promise((resolve,reject)=>{const q=indexedDB.open('leofcoin:certified-h3:'+f.chainId,2);q.onsuccess=()=>resolve(q.result);q.onerror=()=>reject(q.error)});await new Promise((resolve,reject)=>{const tx=db.transaction('checkpoint','readwrite'),store=tx.objectStore('checkpoint'),q=store.get('latest');q.onsuccess=()=>{const v=q.result;v.bytes[v.bytes.length-1]^=1;store.put(v,'latest')};tx.oncomplete=resolve;tx.onerror=()=>reject(tx.error)});db.close();r=await open();const fallback=await snap(r);r.close();return {before,restored,archive,fallback,pins}};`)
 const aliasWorker={name:'private-fixture-binary-worker',resolveId(source){if(source==='@leofcoin/workers/binary-worker')return join(privateWorkers,'binary-worker.js')}}
 await writeBundle({input:entry,plugins:[aliasLib,aliasWorker,preserveDependencyScope,resolveBrowser({browser:true,mainFields:['browser','module','main']}),json(),commonjs(),polyfill()],onwarn(w,handler){if(w.code==='UNRESOLVED_IMPORT')throw Error(w.message);handler(w)}},{dir:dist,format:'es',entryFileNames:'fixture.js',inlineDynamicImports:true})
 await writeFile(join(dist,'index.html'),'<!doctype html><meta charset="utf-8"><title>Isolated checkpoint fixture</title><script type="module" src="/fixture.js"></script>')
 server=createServer(async(req,res)=>{try{const path=req.url==='/'?'index.html':req.url.slice(1);if(!/^[a-zA-Z0-9_.\/-]+$/.test(path)||path.includes('..'))throw Error('Invalid path');const data=await readFile(join(dist,path));res.writeHead(200,{'Content-Type':path.endsWith('.html')?'text/html':'text/javascript','Cache-Control':'no-store'});res.end(data)}catch{res.writeHead(404).end()}}).listen(0,'127.0.0.1');await once(server,'listening')
 const profile=join(temp,'chrome');browser=spawn(chromePath,['--headless',...(process.env.PQ_CHROME_NO_SANDBOX==='1'?['--no-sandbox']:[]),'--disable-dev-shm-usage','--no-first-run','--disable-background-networking','--remote-debugging-port=0','--user-data-dir='+profile,'about:blank'],{stdio:'ignore'});let port
 for(let n=0;n<100;n++){try{port=Number((await readFile(join(profile,'DevToolsActivePort'),'utf8')).split('\n')[0]);if(port)break}catch{}await delay(100)}assert(port,'Chrome startup failed')
 const origin='http://127.0.0.1:'+server.address().port,target=await (await fetch('http://127.0.0.1:'+port+'/json/new?'+encodeURIComponent(origin),{method:'PUT'})).json();ws=new WebSocket(target.webSocketDebuggerUrl);await new Promise((r,j)=>{ws.addEventListener('open',r,{once:true});ws.addEventListener('error',j,{once:true})});let seq=0;const calls=new Map();ws.addEventListener('message',e=>{const m=JSON.parse(e.data);if(m.id&&calls.has(m.id)){const [r,j]=calls.get(m.id);calls.delete(m.id);m.error?j(Error(m.error.message)):r(m.result)}})
 const call=(method,params={})=>new Promise((r,j)=>{const id=++seq;calls.set(id,[r,j]);ws.send(JSON.stringify({id,method,params}))}),js=async expression=>{const r=await call('Runtime.evaluate',{expression,awaitPromise:true,returnByValue:true});if(r.exceptionDetails)throw Error(r.exceptionDetails.exception?.description??r.exceptionDetails.text);return r.result.value}
 await call('Runtime.enable');for(let i=0;i<100;i++){if(await js('typeof globalThis.checkpointTest')==='function')break;if(i===99)throw Error('Browser fixture module did not load');await delay(100)}
 const result=await js('globalThis.checkpointTest()');assert.deepEqual(result.pins,{exact:true,wrongHeight:true,wrongRoot:true,wrongChain:true,wrongPin:true});assert.equal(result.before.checkpoint,-1);assert.equal(result.restored.checkpoint,3);assert.equal(result.restored.tip,result.before.tip);assert.equal(result.restored.balance,result.before.balance);assert.equal(result.archive.length,4);assert.deepEqual(result.archive.map(x=>[x.source,x.signers]),[['checkpoint-ancestry',0],['checkpoint-ancestry',0],['checkpoint-ancestry',0],['quorum',3]]);assert.equal(result.fallback.checkpoint,-1);assert.equal(result.fallback.tip,result.before.tip);assert.equal(result.fallback.balance,result.before.balance);console.log(JSON.stringify(result))
}finally{ws?.close();browser?.kill('SIGTERM');server?.closeAllConnections();if(server)await new Promise(r=>server.close(r));await delay(300);await rm(temp,{recursive:true,force:true})}
