import test from 'node:test'
import assert from 'node:assert/strict'
import {spawn,fork} from 'node:child_process'
import {once} from 'node:events'
import {createServer} from 'node:http'
import {mkdtemp,readFile,writeFile,rm,realpath,readdir} from 'node:fs/promises'
import {join,extname} from 'node:path'
import {tmpdir} from 'node:os'
import {fileURLToPath} from 'node:url'
import Server from '@netpeer/swarm/server'
import {makeFixture} from './pq-h3-peer-fixture.js'
import {validatePqH3Genesis} from '@leofcoin/lib/pq-h3-genesis'
import {parseH3PeerRecord} from '../src/pq-h3-peer/replica.js'
const sleep=ms=>new Promise(r=>setTimeout(r,ms))
async function until(fn,label,attempts=200){for(let i=0;i<attempts;i++){try{const v=await fn();if(v)return v}catch{}await sleep(100)}throw new Error('Timed out: '+label)}
const dir=process.env.LEOFCOIN_PQ_H3_WALLET_PACKAGE_DIR
test('two actual H3 browser peers independently execute, re-serve and send through real SPQ Swarm sessions; HTTP serves only static files',{skip:!dir||!process.env.CHROME_BIN||process.env.H3_PEER_BROWSER_TEST!=='1',timeout:150000},async t=>{
 const fixture=await makeFixture(dir,3),tmp=await mkdtemp(join(tmpdir(),'h3-p2p-browser-')),file=join(tmp,'fixture.json'),wire=x=>Buffer.from(x).toString('base64')
 const genesisFile=join(tmp,'genesis.bin'),transferFile=join(tmp,'transfer.bin')
 await writeFile(file,JSON.stringify({...fixture,genesisBytes:wire(fixture.genesisBytes),records:fixture.records.slice(0,2).map(wire),next:wire(fixture.next),invalid:wire(fixture.invalid)}))
 await writeFile(genesisFile,fixture.genesisBytes);await writeFile(transferFile,fixture.next)
 let star=new Server(0);await star.ready
 const starPort=star.address().port,starURL='ws://127.0.0.1:'+starPort
 const initialTip=parseH3PeerRecord(validatePqH3Genesis(fixture.genesisBytes,fixture.chainId),fixture.records[1]).id
 const child=fork(new URL('../scripts/fixtures/pq-h3-peer-child.mjs',import.meta.url),[],{env:{...process.env,H3_PEER_FIXTURE:file,H3_PEER_STAR:starURL,H3_PEER_SEED:'1'},stdio:['ignore','pipe','pipe','ipc']})
 child.stdout.resume();let childErrors='';child.stderr.on('data',d=>childErrors=(childErrors+d).slice(-2000))
 let seq=0,pending=new Map()
 const ready=new Promise((r,j)=>{child.on('message',m=>{if(m.ready)r(m.peerId);else if(pending.has(m.id)){const p=pending.get(m.id);pending.delete(m.id);m.error?p.reject(Error(m.error)):p.resolve(m.result)}});child.on('exit',c=>{j(Error('peer exited '+c+' '+childErrors));for(const p of pending.values())p.reject(Error('peer exited'))})})
 const nativeId=await ready
 const command=(op,args={})=>new Promise((resolve,reject)=>{const id=++seq;pending.set(id,{resolve,reject});child.send({id,op,...args})})
 const root=await realpath(fileURLToPath(new URL('../dist/pq-h3-peer/',import.meta.url)))
 // Preload a trusted, fixed static file table before listening. The request URL
 // is only a Map key, never a path passed to the filesystem.
 const staticFiles=new Map()
 const load=async(dir,prefix='')=>{
  for(const entry of await readdir(dir,{withFileTypes:true})){
   const key=prefix+'/'+entry.name
   if(entry.isDirectory())await load(join(dir,entry.name),key)
   else if(entry.isFile()){
    const mime={'.html':'text/html','.js':'text/javascript','.css':'text/css'}[extname(entry.name)]
    if(mime)staticFiles.set(key,{mime,bytes:await readFile(join(dir,entry.name))})
   }
  }
 }
 await load(root)
 const http=createServer((req,res)=>{
   const file=req.method==='GET'?staticFiles.get(req.url==='/'?'/index.html':req.url):undefined
   if(!file)return res.writeHead(404).end()
   res.writeHead(200,{'Content-Type':file.mime,'Cache-Control':'no-store'});res.end(file.bytes)
 }).listen(0,'127.0.0.1')
 await once(http,'listening')
 const origin='http://127.0.0.1:'+http.address().port
 const chrome=spawn(process.env.CHROME_BIN,['--headless','--no-sandbox','--disable-dev-shm-usage','--no-first-run','--disable-background-networking','--remote-debugging-port=0','--user-data-dir='+join(tmp,'chrome'),'about:blank'],{stdio:'ignore'})
 t.after(async()=>{chrome.kill('SIGTERM');if(child.exitCode===null){const p=once(child,'exit');child.kill();await p}http.closeAllConnections();await new Promise(r=>http.close(r));await star.close();await sleep(300);await rm(tmp,{recursive:true,force:true})})
 const port=await until(async()=>Number((await readFile(join(tmp,'chrome','DevToolsActivePort'),'utf8')).split('\n')[0]),'Chrome startup')
 const newTab=async(url=origin)=>{
  const target=await (await fetch('http://127.0.0.1:'+port+'/json/new?'+encodeURIComponent(url),{method:'PUT'})).json()
  const ws=new WebSocket(target.webSocketDebuggerUrl);await new Promise((r,j)=>{ws.addEventListener('open',r,{once:true});ws.addEventListener('error',j,{once:true})});t.after(()=>ws.close())
  let id=0;const calls=new Map();ws.addEventListener('message',e=>{const m=JSON.parse(e.data);if(m.id&&calls.has(m.id)){const [r,j]=calls.get(m.id);calls.delete(m.id);m.error?j(Error(m.error.message)):r(m.result)}})
  const call=(method,params={})=>new Promise((r,j)=>{const n=++id;calls.set(n,[r,j]);ws.send(JSON.stringify({id:n,method,params}))})
  const js=async expression=>{const r=await call('Runtime.evaluate',{expression,awaitPromise:true,returnByValue:true});if(r.exceptionDetails)throw Error(r.exceptionDetails.exception?.description??r.exceptionDetails.text);return r.result.value}
  const elem=k=>'document.getElementById('+JSON.stringify(k)+')'
  const val=(k,v)=>js(elem(k)+'.value='+JSON.stringify(v))
  const click=k=>js(elem(k)+'.click()')
  const upload=async(k,path)=>{const {root}=await call('DOM.getDocument');const {nodeId}=await call('DOM.querySelector',{nodeId:root.nodeId,selector:'#'+k});await call('DOM.setFileInputFiles',{nodeId,files:[path]})}
  await until(()=>js(elem('status')+'.textContent.includes("research browsernode ready")'),'app initialization')
  await upload('genesis',genesisFile);await val('chain',fixture.chainId);await val('star',starURL);await click('connect')
  await until(()=>js(elem('own-peer')+'.textContent.startsWith("pq-peer1:")'),'auth identity')
  return {js,elem,val,click,upload,id:await js(elem('own-peer')+'.textContent')}
 }
 const b=await newTab()
 const select=async(tab,id)=>{await until(()=>tab.js('Array.from('+tab.elem('peer')+'.options).some(x=>x.value==='+JSON.stringify(id)+')'),'authenticated peer '+id.slice(0,12));await tab.val('peer',id)}
 const sync=async (tab,tip=initialTip)=>{await tab.click('sync');await until(()=>tab.js(tab.elem('tip')+'.textContent.includes('+JSON.stringify(tip)+')'),'independent replay');await tab.val('account-query',fixture.recipient);await tab.click('balance');await until(()=>tab.js(tab.elem('balance-result')+'.textContent.includes("20 base units")'),'verified independent balance')}
 await select(b,nativeId);await sync(b)
 const separateOrigin=origin.replace('127.0.0.1','localhost')
 const c=await newTab(separateOrigin);await select(c,b.id);await sync(c) // read a verified record from a browser peer, not the native archive.
 // Keep both browsers and native peer alive across a real Star outage.
 await star.close();await sleep(6000);star=new Server(starPort);await star.ready
 await command('append',{bytes:wire(fixture.records[2])})
 await until(async()=>{
  const available=await b.js('Array.from('+b.elem('peer')+'.options).some(x=>x.value==='+JSON.stringify(nativeId)+')')
  if(!available||await b.js(b.elem('sync')+'.disabled'))return false
  await b.val('peer',nativeId);await b.click('sync');return b.js(b.elem('tip')+'.textContent.includes('+JSON.stringify(fixture.tip)+')')
 },'same still-open browser recovers and independently verifies new certified tip',650)
 assert.equal(await b.js(b.elem('own-peer')+'.textContent'),b.id)
 await until(async()=>{
  const available=await c.js('Array.from('+c.elem('peer')+'.options).some(x=>x.value==='+JSON.stringify(b.id)+')')
  if(!available||await c.js(c.elem('sync')+'.disabled'))return false
  await c.val('peer',b.id);await c.click('sync');return c.js(c.elem('tip')+'.textContent.includes('+JSON.stringify(fixture.tip)+')')
 },'second already-open browser recovers from first browser',650)
 assert.equal(await c.js(c.elem('own-peer')+'.textContent'),c.id)
 await select(b,nativeId);await b.upload('transfer',transferFile);await b.click('send')
 await until(()=>b.js(b.elem('status')+'.textContent.includes("not durable or finalized")'),'transfer queued')
 const queue=await command('queue');assert.equal(queue.length,1);assert.equal(queue[0].nonce,2)
 await c.click('disconnect');await until(()=>c.js(c.elem('own-peer')+'.textContent==="Not connected"'),'disconnect')
 const reopened=await newTab(separateOrigin)
 await until(()=>reopened.js(reopened.elem('tip')+'.textContent.includes('+JSON.stringify(fixture.tip)+')'),'durable independently replayed browser cache on reopen')
 await reopened.val('account-query',fixture.recipient);await reopened.click('balance');await until(()=>reopened.js(reopened.elem('balance-result')+'.textContent.includes("20 base units")'),'reopened certified balance')
})
