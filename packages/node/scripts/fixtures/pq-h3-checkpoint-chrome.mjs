/** Explicit isolated Chromium checkpoint qualification. The genuine synthetic
 * fixture is produced by pq-h3-checkpoint-journal.test.js. Only generated
 * lib/worker output is temporarily pinned, then standard outputs rebuilt
 * before launching Chrome; no tracked runtime trust override is provided. */
import assert from 'node:assert/strict'
import {readFile,writeFile,mkdir,cp,readdir,rm,mkdtemp} from 'node:fs/promises'
import {fileURLToPath} from 'node:url'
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
const repo=resolve(dirname(fileURLToPath(import.meta.url)),'../../../..'),fixturePath=process.env.LEOFCOIN_H3_CHECKPOINT_BROWSER_FIXTURE_OUTPUT,chromePath=process.env.CHROME_BIN
if(process.env.H3_CHECKPOINT_BROWSER_TEST!=='1'||!fixturePath||!chromePath)throw Error('Explicit isolated checkpoint Chrome fixture required')
const f=JSON.parse(await readFile(fixturePath,'utf8')),realPublic=(await import('@leofcoin/lib/pq-h3-public-profile')).publicChainId
assert.notEqual(f.chainId,realPublic);assert(/^[0-9a-f]{128}$/.test(f.checkpointRootId));assert(Number.isSafeInteger(f.checkpointRootHeight)&&f.checkpointRootHeight>=0)
const temp=await mkdtemp(join(dirname(fixturePath),'chrome-fixture-')),dist=join(temp,'www');await mkdir(dist);let browser,server,ws
const run=async(name)=>{const child=spawn('npm',['run','build','-w',name],{cwd:repo,stdio:['ignore','pipe','pipe']});let out='';for(const s of [child.stdout,child.stderr])s.on('data',d=>out=(out+d).slice(-6000));const [code]=await once(child,'exit');assert.equal(code,0,out)}
try{
 const lib=join(repo,'packages/lib/exports'),files=await readdir(lib),rootModule=files.find(x=>x==='pq-h3-validator-admission.js'),profileModule=join(lib,'pq-h3-public-profile.js'),checkpointModule=join(lib,rootModule),oldProfile=await readFile(profileModule,'utf8'),oldCheckpoint=await readFile(checkpointModule,'utf8')
 assert(oldProfile.includes('const publicChainId = '+JSON.stringify(realPublic)));assert(oldCheckpoint.includes('const H3_PUBLIC_CHECKPOINT_ACTIVATION_HEIGHT = undefined;'));assert(oldCheckpoint.includes('const H3_PUBLIC_CHECKPOINT_ROOT_ID = undefined;'))
 try{
  await writeFile(profileModule,oldProfile.replace('const publicChainId = '+JSON.stringify(realPublic),'const publicChainId = '+JSON.stringify(f.chainId)))
  await writeFile(checkpointModule,oldCheckpoint.replace('const H3_PUBLIC_CHECKPOINT_ACTIVATION_HEIGHT = undefined;','const H3_PUBLIC_CHECKPOINT_ACTIVATION_HEIGHT = '+f.checkpointRootHeight+'n;').replace('const H3_PUBLIC_CHECKPOINT_ROOT_ID = undefined;','const H3_PUBLIC_CHECKPOINT_ROOT_ID = '+JSON.stringify(f.checkpointRootId)+';'))
  await run('@leofcoin/workers')
  await cp(join(repo,'packages/workers/exports/browser'),join(dist,'workers'),{recursive:true})
  const entry=join(temp,'entry.js'),replicaPath=join(repo,'packages/node/src/pq-h3-peer/replica.js')
  await writeFile(entry,`import {H3PeerReplica} from ${JSON.stringify(replicaPath)};\nconst f=${JSON.stringify(f)};const bytes=x=>Uint8Array.from(atob(x),c=>c.charCodeAt(0)),genesisBytes=bytes(f.genesisBytes),expectedChainId=f.chainId,workerURL=new URL('./workers/machine-worker.js',location.href);\nconst open=()=>H3PeerReplica.open({genesisBytes,expectedChainId,workerURL});\nconst snap=async r=>({tip:r.tip.id,count:r.count,checkpoint:r.checkpointHeight,balance:String(await r.balance(f.creator))});\nglobalThis.checkpointTest=async()=>{let r=await open();for(const raw of f.records)await r.append(bytes(raw));const before=await snap(r);await r.saveCheckpoint(bytes(f.checkpoint));r.close();r=await open();const restored=await snap(r),history=await r.checkpointHistory();const archive=history.rows.map(x=>({source:x.proofSource,signers:x.signers.length,id:x.header.id}));r.close();const db=await new Promise((resolve,reject)=>{const q=indexedDB.open('leofcoin:certified-h3:'+f.chainId,2);q.onsuccess=()=>resolve(q.result);q.onerror=()=>reject(q.error)});await new Promise((resolve,reject)=>{const tx=db.transaction('checkpoint','readwrite'),store=tx.objectStore('checkpoint'),q=store.get('latest');q.onsuccess=()=>{const v=q.result;v.bytes[v.bytes.length-1]^=1;store.put(v,'latest')};tx.oncomplete=resolve;tx.onerror=()=>reject(tx.error)});db.close();r=await open();const fallback=await snap(r);r.close();return {before,restored,archive,fallback}};`)
  const bundle=await rollup({input:entry,plugins:[nodeResolve({browser:true,mainFields:['browser','module','main']}),json(),commonjs(),polyfill()],onwarn(w,handler){if(w.code==='UNRESOLVED_IMPORT')throw Error(w.message);handler(w)}})
  try{await bundle.write({dir:dist,format:'es',entryFileNames:'fixture.js',inlineDynamicImports:true})}finally{await bundle.close()}
 }finally{await writeFile(profileModule,oldProfile);await writeFile(checkpointModule,oldCheckpoint);await run('@leofcoin/lib');await run('@leofcoin/workers');console.log('Standard generated lib/workers restored')}
 await writeFile(join(dist,'index.html'),'<!doctype html><meta charset="utf-8"><title>Isolated checkpoint fixture</title><script type="module" src="/fixture.js"></script>')
 server=createServer(async(req,res)=>{try{const path=req.url==='/'?'index.html':req.url.slice(1);if(!/^[a-zA-Z0-9_.\/-]+$/.test(path)||path.includes('..'))throw Error('Invalid path');const data=await readFile(join(dist,path));res.writeHead(200,{'Content-Type':path.endsWith('.html')?'text/html':'text/javascript','Cache-Control':'no-store'});res.end(data)}catch{res.writeHead(404).end()}}).listen(0,'127.0.0.1');await once(server,'listening')
 const profile=join(temp,'chrome');browser=spawn(chromePath,['--headless',...(process.env.PQ_CHROME_NO_SANDBOX==='1'?['--no-sandbox']:[]),'--disable-dev-shm-usage','--no-first-run','--disable-background-networking','--remote-debugging-port=0','--user-data-dir='+profile,'about:blank'],{stdio:'ignore'});let port
 for(let n=0;n<100;n++){try{port=Number((await readFile(join(profile,'DevToolsActivePort'),'utf8')).split('\n')[0]);if(port)break}catch{}await delay(100)}assert(port,'Chrome startup failed')
 const origin='http://127.0.0.1:'+server.address().port,target=await (await fetch('http://127.0.0.1:'+port+'/json/new?'+encodeURIComponent(origin),{method:'PUT'})).json();ws=new WebSocket(target.webSocketDebuggerUrl);await new Promise((r,j)=>{ws.addEventListener('open',r,{once:true});ws.addEventListener('error',j,{once:true})});let seq=0;const calls=new Map();ws.addEventListener('message',e=>{const m=JSON.parse(e.data);if(m.id&&calls.has(m.id)){const [r,j]=calls.get(m.id);calls.delete(m.id);m.error?j(Error(m.error.message)):r(m.result)}})
 const call=(method,params={})=>new Promise((r,j)=>{const id=++seq;calls.set(id,[r,j]);ws.send(JSON.stringify({id,method,params}))}),js=async expression=>{const r=await call('Runtime.evaluate',{expression,awaitPromise:true,returnByValue:true});if(r.exceptionDetails)throw Error(r.exceptionDetails.exception?.description??r.exceptionDetails.text);return r.result.value}
 await call('Runtime.enable');for(let i=0;i<100;i++){if(await js('typeof globalThis.checkpointTest')==='function')break;if(i===99)throw Error('Browser fixture module did not load');await delay(100)}
 const result=await js('globalThis.checkpointTest()');assert.equal(result.before.checkpoint,-1);assert.equal(result.restored.checkpoint,3);assert.equal(result.restored.tip,result.before.tip);assert.equal(result.restored.balance,result.before.balance);assert.equal(result.archive.length,4);assert.deepEqual(result.archive.map(x=>[x.source,x.signers]),[['checkpoint-ancestry',0],['checkpoint-ancestry',0],['checkpoint-ancestry',0],['quorum',3]]);assert.equal(result.fallback.checkpoint,-1);assert.equal(result.fallback.tip,result.before.tip);assert.equal(result.fallback.balance,result.before.balance);console.log(JSON.stringify(result))
}finally{ws?.close();browser?.kill('SIGTERM');server?.closeAllConnections();if(server)await new Promise(r=>server.close(r));await delay(300);await rm(temp,{recursive:true,force:true})}
