import test from 'node:test'
import assert from 'node:assert/strict'
import {spawn,execFileSync} from 'node:child_process'
import {createServer} from 'node:net'
import {openH3ChatBridge} from '../scripts/pq-h3-chat-bridge.js'
import {mkdtemp,readFile,writeFile,rename,rm} from 'node:fs/promises'
import {join} from 'node:path'
import {tmpdir} from 'node:os'
import {ml_dsa87} from '@noble/post-quantum/ml-dsa.js'
import {pqH3Address} from '@leofcoin/lib/pq-h3-address'
import {createPqH3Genesis,encodePqH3Genesis} from '@leofcoin/lib/pq-h3-genesis'
import {servePqWallet} from '../scripts/serve-pq-wallet.js'
const sleep=ms=>new Promise(r=>setTimeout(r,ms))
async function until(fn){for(let i=0;i<150;i++){try{const v=await fn();if(v)return v}catch{}await sleep(100)}throw new Error('Timed out waiting for browser state')}
test('two actual H3 wallet browser tabs chat through intended controls and pinned native PQ gateways',{skip:!process.env.CHROME_BIN||process.env.LEOFCOIN_TEST_H3_CHAT_NATIVE!=='1',timeout:60000},async t=>{
 const members=Array.from({length:4},(_,i)=>{const k=ml_dsa87.keygen(new Uint8Array(32).fill(91+i));k.secretKey.fill(0);return {address:pqH3Address(k.publicKey),key:k.publicKey}}).sort((a,b)=>a.address<b.address?-1:1)
 const g=createPqH3Genesis({creator:members[0].address,target:'800',initial:'800',committee:members.map(x=>x.key),allocations:members.map(x=>({address:x.address,amount:'200'}))})
 const dir=await mkdtemp(join(tmpdir(),'h3-chat-ui-')),file=join(dir,'genesis.bin');await writeFile(file,encodePqH3Genesis(g))
 const identity=async name=>{
   const key=join(dir,name+'.key'),certificate=join(dir,name+'.crt')
   execFileSync('openssl',['req','-x509','-newkey','ML-DSA-87','-noenc','-keyout',key,'-out',certificate,'-days','1','-subj','/CN='+name,'-addext','subjectAltName=DNS:localhost','-addext','basicConstraints=critical,CA:FALSE','-addext','keyUsage=critical,digitalSignature'],{stdio:'pipe'})
   return {key:await readFile(key),certificate:await readFile(certificate)}
 }
 const socketPort=async()=>{const s=createServer();await new Promise(r=>s.listen(0,'127.0.0.1',r));const p=s.address().port;await new Promise(r=>s.close(r));return p}
 const ia=await identity('browser-chat-a'),ib=await identity('browser-chat-b'),pa=await socketPort(),pb=await socketPort()
 const open=(peerId,identity,listenPort,remoteId,remoteIdentity,remotePort)=>openH3ChatBridge({chainId:g.chainId,peerId,identity,listenPort,remote:{peerId:remoteId,certificate:remoteIdentity.certificate,host:'127.0.0.1',servername:'localhost',port:remotePort}})
 const ga=await open('browser-chat-a',ia,pa,'browser-chat-b',ib,pb);t.after(()=>ga.close())
 const gb=await open('browser-chat-b',ib,pb,'browser-chat-a',ia,pa);t.after(()=>gb.close())
 await until(()=>ga.connected&&gb.connected)
 const sa=await servePqWallet({port:0,chatChainId:g.chainId,chatBridge:ga}),sb=await servePqWallet({port:0,chatChainId:g.chainId,chatBridge:gb})
 t.after(()=>Promise.all([sa,sb].map(server=>new Promise(r=>server.close(r)))))
 const originA='http://127.0.0.1:'+sa.address().port,originB='http://127.0.0.1:'+sb.address().port
 const chrome=spawn(process.env.CHROME_BIN,['--headless','--no-sandbox','--disable-dev-shm-usage','--no-first-run','--remote-debugging-port=0','--user-data-dir='+join(dir,'chrome'),'about:blank'],{stdio:'ignore'})
 t.after(async()=>{chrome.kill('SIGTERM');await sleep(300);await rm(dir,{recursive:true,force:true})})
 const port=await until(async()=>Number((await readFile(join(dir,'chrome','DevToolsActivePort'),'utf8')).split('\n')[0]))
 const newTab=async origin=>{
  const target=await (await fetch('http://127.0.0.1:'+port+'/json/new?'+encodeURIComponent(origin),{method:'PUT'})).json()
  const ws=new WebSocket(target.webSocketDebuggerUrl);await new Promise((r,j)=>{ws.addEventListener('open',r,{once:true});ws.addEventListener('error',j,{once:true})})
  let id=0;const pending=new Map();ws.addEventListener('message',e=>{const m=JSON.parse(e.data);if(m.id&&pending.has(m.id)){const [r,j]=pending.get(m.id);pending.delete(m.id);m.error?j(Error(m.error.message)):r(m.result)}})
  t.after(()=>ws.close())
  const call=(method,params={})=>new Promise((r,j)=>{const n=++id;pending.set(n,[r,j]);ws.send(JSON.stringify({id:n,method,params}))})
  const evalJs=async expression=>{const r=await call('Runtime.evaluate',{expression,awaitPromise:true,returnByValue:true});if(r.exceptionDetails)throw Error(r.exceptionDetails.text);return r.result.value}
  const element=k=>'document.getElementById('+JSON.stringify(k)+')'
  const val=(k,v)=>evalJs(element(k)+'.value='+JSON.stringify(v))
  const click=async k=>{await until(()=>evalJs('!'+element(k)+'.disabled'));await evalJs(element(k)+'.click()');await until(()=>evalJs('!'+element('create')+'.disabled'))}
  const upload=async(k,path)=>{const {root}=await call('DOM.getDocument');const {nodeId}=await call('DOM.querySelector',{nodeId:root.nodeId,selector:'#'+k});await call('DOM.setFileInputFiles',{nodeId,files:[path]})}
  await call('Page.setDownloadBehavior',{behavior:'allow',downloadPath:dir})
  await until(()=>evalJs(element('status')+'.textContent.includes("Offline H3")'))
  await click('create');await upload('genesis-file',file);await val('expected-chain-id',g.chainId);await click('bind-genesis');await click('chat-start')
  await click('chat-relay');assert.match(await evalJs(element('chat-output')+'.textContent'),/Connected to local test relay/)
  return {evalJs,val,click,upload,element}
 }
 const a=await newTab(originA);await a.click('chat-certificate');const downloaded=join(dir,'h3-chat-device.bin'),ap=join(dir,'alice.bin');await until(async()=>{await rename(downloaded,ap);return true})
 const b=await newTab(originB);await b.click('chat-certificate');const bp=join(dir,'bob.bin');await until(async()=>{await rename(downloaded,bp);return true})
 const address=tab=>tab.evalJs(tab.element('receive-address')+'.value')
 await a.val('chat-contact',await address(b));await a.upload('chat-contact-cert',bp)
 await b.val('chat-contact',await address(a));await b.upload('chat-contact-cert',ap)
 await a.val('chat-text','Hallo vanuit Chromium 🔐');await a.click('chat-live-send')
 assert.match(await a.evalJs(a.element('status')+'.textContent'),/accepted by local relay/)
 await b.click('chat-poll');assert.match(await b.evalJs(b.element('chat-output')+'.textContent'),/Hallo vanuit Chromium 🔐/)
 await b.val('chat-text','Ontvangen!');await b.click('chat-live-send');await a.click('chat-poll')
 assert.match(await a.evalJs(a.element('chat-output')+'.textContent'),/Ontvangen!/)
 await a.click('create');assert.equal(await a.evalJs(a.element('chat-live-send')+'.disabled'),true);assert.equal(await a.evalJs(a.element('chat-output')+'.textContent'),'')
})
