import test from 'node:test'
import assert from 'node:assert/strict'
import {spawn,fork,execFileSync} from 'node:child_process'
import {once} from 'node:events'
import {mkdtemp,readFile,writeFile,rm,realpath,stat} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join,resolve,extname,sep} from 'node:path'
import {createServer} from 'node:https'
import {request as httpRequest} from 'node:http'
import {createHash,X509Certificate} from 'node:crypto'
import {setTimeout as delay} from 'node:timers/promises'
import Server from '@netpeer/swarm/server'
import {makeFixture} from '../packages/node/test/pq-h3-peer-fixture.js'
import {resolveH3WalletPackageDir} from '@leofcoin/launch-chain/h3-profile'

const publicOrigin='https://node.leofcoin.org'
const optIn=process.env.LEOFCOIN_TEST_NATIVE_GATEWAY==='1'
const publicRenderer=process.env.LEOFCOIN_TEST_GATEWAY_PUBLIC==='1'&&Boolean(process.env.CHROME_BIN)
const binary=x=>Buffer.from(x).toString('base64')
const wait=async(fn,label,ms=30000)=>{const end=Date.now()+ms;while(Date.now()<end){try{const result=await fn();if(result)return result}catch{}await delay(100)}throw Error('Timed out: '+label)}
function debuggerPipe(child){
 let buffer=Buffer.alloc(0),seq=0;const pending=new Map()
 child.stdio[4].on('data',d=>{buffer=Buffer.concat([buffer,d]);while(true){const i=buffer.indexOf(0);if(i<0)break;const m=JSON.parse(buffer.toString('utf8',0,i));buffer=buffer.subarray(i+1);if(m.id&&pending.has(m.id)){const {resolve,reject,timer}=pending.get(m.id);pending.delete(m.id);clearTimeout(timer);m.error?reject(Error(m.error.message)):resolve(m.result)}}})
 return (method,params={},sessionId)=>new Promise((resolve,reject)=>{const id=++seq,timer=setTimeout(()=>{pending.delete(id);reject(Error('CDP timeout '+method))},15000);pending.set(id,{resolve,reject,timer});child.stdio[3].write(JSON.stringify({id,method,params,...(sessionId?{sessionId}:{})})+'\0')})
}
function jpegSize(buffer){
 let i=2
 while(i+9<buffer.length){if(buffer[i++]!==255)throw Error('Invalid JPEG');let marker=buffer[i++];while(marker===255)marker=buffer[i++];if(marker===0xd9||marker===0xda)break;const len=buffer.readUInt16BE(i);if([0xc0,0xc1,0xc2,0xc3].includes(marker))return {height:buffer.readUInt16BE(i+3),width:buffer.readUInt16BE(i+5)};i+=len}
 throw Error('Missing JPEG dimensions')
}
test(publicRenderer?'real local native Browser control denies unauthorized requests and renders HTTPS in paired Chrome Browser tab through node gateway':'actual ordinary H3 Browser control pairing denies unauthorized requests and shuts down without external egress',{skip:!optIn,timeout:150000},async t=>{
 const temp=await realpath(await mkdtemp(join(tmpdir(),'lfc-browser-control-'))),children=[];let star,ui
 const terminate=async child=>{if(child.exitCode!==null||child.signalCode!==null)return;const done=once(child,'exit');child.kill('SIGTERM');const timer=setTimeout(()=>child.kill('SIGKILL'),3000);try{const [code,signal]=await done;return {code,signal}}finally{clearTimeout(timer)}}
 t.after(async()=>{for(const child of children)await terminate(child);if(ui){ui.closeAllConnections();await new Promise(r=>ui.close(r))}await star?.close();await rm(temp,{recursive:true,force:true})})
 const fixture=await makeFixture(await resolveH3WalletPackageDir(''),4),genesis=join(temp,'genesis.bin'),fixtureFile=join(temp,'peer.json')
 await writeFile(genesis,fixture.genesisBytes,{mode:0o600});await writeFile(fixtureFile,JSON.stringify({...fixture,genesisBytes:binary(fixture.genesisBytes),records:fixture.records.map(binary),next:binary(fixture.next),invalid:binary(fixture.invalid)}))
 star=new Server(0);await star.ready;const url='ws://127.0.0.1:'+star.address().port
 const peer=fork(new URL('../packages/node/scripts/fixtures/pq-h3-peer-child.mjs',import.meta.url),[],{env:{...process.env,H3_PEER_FIXTURE:fixtureFile,H3_PEER_STAR:url,H3_PEER_SEED:'1'},stdio:['ignore','pipe','pipe','ipc']});children.push(peer);peer.stdout.resume();peer.stderr.resume();await once(peer,'message')
 const cli=resolve('packages/launch-chain/exports/cli.js'),flags=['--network','leofcoin:pq-research-h3','--chain-id',fixture.chainId,'--genesis',genesis,'--experimental-pq-network','--star',url,'--no-shell']
 const launch=(root,options)=>{
  const child=spawn(process.execPath,[cli,'node','--root',root,...flags,...options],{stdio:['ignore','pipe','pipe']});children.push(child)
  let output='',errors='';child.stdout.on('data',d=>output+=d);child.stderr.on('data',d=>errors=(errors+d).slice(-2000))
  const expect=async(re,ms=35000)=>wait(()=>{if(child.exitCode!==null||child.signalCode!==null)throw Error('Node exited '+errors);return output.match(re)},String(re),ms)
  return {child,expect,output:()=>output}
 }
 const rootA=join(temp,'exit'),rootB=join(temp,'reader'),firstA=launch(rootA,['--gateway-id']),firstB=launch(rootB,['--gateway-id'])
 const idPattern=/Gateway invitation ID: (pq-peer1:[0-9a-f]{128})/
 const [idA,idB]=await Promise.all([firstA.expect(idPattern),firstB.expect(idPattern)]).then(x=>x.map(m=>m[1]))
 await Promise.all([firstA.expect(/verified height: 3; .*synced/),firstB.expect(/verified height: 3; .*synced/)])
 await terminate(firstA.child);await terminate(firstB.child)
 const exit=launch(rootA,['--gateway-exit','--gateway-allow',idB]),reader=launch(rootB,['--gateway-ui',...(process.env.CHROME_BIN?['--gateway-chrome',process.env.CHROME_BIN]:[])])
 await exit.expect(/Gateway volunteer exit active/)
 const pairingFile=(await reader.expect(/Browser tab pairing file \(private\): ([^\r\n]+)/))[1]
 assert.equal((await stat(pairingFile)).mode&0o077,0)
 const pairing=JSON.parse(await readFile(pairingFile,'utf8')),pairUrl=new URL(pairing.pairingUrl),token=pairUrl.hash.slice(1),local=pairUrl.origin
 assert.equal(pairing.peerId,idB);assert.equal(pairing.peer,idB.replace(/^pq-peer1:/,'peer:'));assert.equal(pairUrl.hostname,'127.0.0.1');assert.match(token,/^[A-Za-z0-9_-]{43}$/);assert(!reader.output().includes(token))
 const post=(op,body={},origin=publicOrigin,auth=token)=>fetch(local+'/api/'+op,{method:'POST',headers:{Origin:origin,'Content-Type':'application/json',...(auth?{Authorization:'Bearer '+auth}:{})},body:JSON.stringify(body),redirect:'error'})
 assert.equal((await post('pair',{},publicOrigin,null)).status,401)
 assert.equal((await post('pair',{},publicOrigin,'x'.repeat(43))).status,401)
 const foreign=await post('pair',{},'https://attacker.example');assert.equal(foreign.status,403);assert.equal(foreign.headers.get('access-control-allow-origin'),null)
 const wrongHost=await new Promise((resolve,reject)=>{const req=httpRequest(local+'/api/pair',{method:'POST',headers:{Host:'malicious.example',Origin:publicOrigin,Authorization:'Bearer '+token,'Content-Type':'application/json','Content-Length':2}},res=>{res.resume();resolve(res.statusCode)});req.on('error',reject);req.end('{}')});assert.equal(wrongHost,403)
 assert.equal((await fetch(local+'/api/pair',{method:'POST',headers:{Authorization:'Bearer '+token,'Content-Type':'application/json'},body:'{}'})).status,403)
 const preflight=await fetch(local+'/api/pair',{method:'OPTIONS',headers:{Origin:publicOrigin,'Access-Control-Request-Method':'POST','Access-Control-Request-Headers':'authorization,content-type','Access-Control-Request-Private-Network':'true'}})
 assert.equal(preflight.status,204);assert.equal(preflight.headers.get('access-control-allow-origin'),publicOrigin);assert.equal(preflight.headers.get('access-control-allow-private-network'),'true');assert.equal(preflight.headers.get('access-control-allow-credentials'),null)
 const rejected=await fetch(local+'/api/pair',{method:'OPTIONS',headers:{Origin:'https://attacker.example','Access-Control-Request-Method':'POST'}});assert.equal(rejected.status,403)
 const paired=await post('pair');assert.equal(paired.status,200);const pairedState=await paired.json();assert.equal(pairedState.active,false);assert.deepEqual(pairedState.gateways,{fresh:false,owners:[],total:0})
 assert.equal((await post('start',{gateway:idB.replace(/^pq-peer1:/,'peer:'),url:'https://example.com',width:640,height:480})).status,400)
 assert.equal((await post('start',{gateway:idA,url:'http://example.com',width:640,height:480})).status,400)
 assert.equal((await post('start',{gateway:idA,url:'https://example.com',width:9999,height:480})).status,400)
 const staticResponse=await fetch(local+'/');assert.equal(staticResponse.status,200);assert.match(await staticResponse.text(),/Leofcoin/);assert(staticResponse.headers.get('content-security-policy').includes("frame-ancestors 'none'"))
 // CI always exercises actual normal nodes, local authenticated control,
 // exact Origin/Host/token denial and lifecycle, with no external egress.
 // The public TLS renderer/browser run is an explicit separate qualification.
 if(!publicRenderer){
  assert.equal((await (await post('state')).json()).active,false)
  assert.equal((await post('frame')).status,400)
  assert.equal((await post('input',{kind:'key',key:'Tab'})).status,400)
  assert.equal((await post('stop')).status,200)
  assert([exit,reader].every(n=>n.child.exitCode===null&&n.child.signalCode===null))
  assert.equal((await terminate(reader.child)).code,0)
  await assert.rejects(fetch(local+'/'));await assert.rejects(stat(pairingFile))
  assert.equal((await terminate(exit.child)).code,0)
  return
 }
 // Native renderer with real public TLS and no debugging listener or sandbox bypass.
 const started=await post('start',{gateway:idA.replace(/^pq-peer1:/,'peer:'),url:'https://example.com',width:800,height:500})
 assert.equal(started.status,200)
 const startedState=await started.json();assert.equal(startedState.active,true);assert.equal(startedState.mode,'client')
 let captured
 await wait(async()=>{const r=await post('frame');if(r.status!==200)return false;captured=Buffer.from(await r.arrayBuffer());return captured.length>2000},'actual local render')
 assert.deepEqual(jpegSize(captured),{width:800,height:500});assert(captured.length<512*1024)
 assert.equal((await (await post('state')).json()).url,'https://example.com/')
 assert.equal((await post('navigate',{url:'file:///etc/passwd'})).status,400)
 assert.equal((await post('navigate',{url:'http://example.com'})).status,400)
 assert.equal((await post('input',{kind:'click',x:9999,y:2})).status,400)
 assert.equal((await post('input',{kind:'key',key:'F12'})).status,400)
 assert.equal((await post('input',{kind:'key',key:'Tab'})).status,200)
 assert.equal((await post('input',{kind:'scroll',x:400,y:250,deltaX:0,deltaY:120})).status,200)
 assert.equal((await post('stop')).status,200)
 assert.equal((await (await post('state')).json()).active,false)
 // A cancellation can arrive while a slow start is still authenticating.
 const pendingStart=post('start',{gateway:idA,url:'https://example.com',width:640,height:480})
 await delay(25)
 const cancelled=await post('stop');assert.equal(cancelled.status,200);assert.equal((await cancelled.json()).active,false)
 assert([200,400].includes((await pendingStart).status))
 assert.equal((await (await post('state')).json()).active,false)
 // Real built Browser tab, public HTTPS origin mapped ONLY in this outer
 // test harness to a local static fixture. The inner renderer has ordinary
 // TLS validation and the authenticated Peernet proxy, not the test CA.
 const key=join(temp,'ui.key'),certPath=join(temp,'ui.cert')
 execFileSync('openssl',['req','-x509','-newkey','rsa:2048','-nodes','-days','1','-subj','/CN=node.leofcoin.org','-addext','subjectAltName=DNS:node.leofcoin.org','-keyout',key,'-out',certPath],{stdio:'pipe'})
 const cert=await readFile(certPath),pin=createHash('sha256').update(new X509Certificate(cert).publicKey.export({type:'spki',format:'der'})).digest('base64')
 const www=resolve('packages/node/www'),html=(await readFile(resolve('packages/node/test/shell-ui-fixture.html'),'utf8')).replace('if (url.origin !== location.origin) return Promise.reject',"if (url.origin !== location.origin && url.origin !== '"+local+"') return Promise.reject")
 ui=createServer({key:await readFile(key),cert},async(req,res)=>{
  try{const path=new URL(req.url,'https://node.leofcoin.org').pathname;if(path==='/'){res.writeHead(200,{'Content-Type':'text/html'});res.end(html);return}
   const file=resolve(www,path.slice(1));if(!file.startsWith(www+sep)){res.writeHead(403).end();return}
   const bytes=await readFile(file),types={'.js':'text/javascript','.css':'text/css','.json':'application/json','.svg':'image/svg+xml','.png':'image/png','.woff2':'font/woff2'}
   res.writeHead(200,{'Content-Type':types[extname(file)]??'application/octet-stream'});res.end(bytes)
  }catch{res.writeHead(404).end()}
 }).listen(0,'127.0.0.1');await once(ui,'listening')
 const outer=spawn(process.env.CHROME_BIN,['--headless=new','--remote-debugging-pipe','--no-first-run','--disable-background-networking','--user-data-dir='+join(temp,'outer-chrome'),'--host-resolver-rules=MAP node.leofcoin.org 127.0.0.1:'+ui.address().port+', MAP * ~NOTFOUND, EXCLUDE 127.0.0.1','--ignore-certificate-errors-spki-list='+pin,'about:blank'],{stdio:['ignore','ignore','ignore','pipe','pipe']});children.push(outer)
 const cdp=debuggerPipe(outer);await cdp('Browser.getVersion')
 // Explicit user-equivalent permission in the test browser when its Local
 // Network Access policy requires it. No browser security switch is disabled.
 try{await cdp('Browser.grantPermissions',{origin:publicOrigin,permissions:['localNetworkAccess']})}catch{}
 const {targetInfos}=await cdp('Target.getTargets'),page=targetInfos.find(x=>x.type==='page'),{sessionId}=await cdp('Target.attachToTarget',{targetId:page.targetId,flatten:true})
 const evaluate=async expression=>{const r=await cdp('Runtime.evaluate',{expression,returnByValue:true,awaitPromise:true},sessionId);if(r.exceptionDetails)throw Error('Test browser evaluation failed');return r.result.value}
 await cdp('Page.navigate',{url:publicOrigin+'/'},sessionId);await wait(()=>evaluate('globalThis.fixtureReady===true'),'ordinary Browser tab fixture')
 assert.equal(await evaluate('location.origin'),publicOrigin)
 await evaluate(`localStorage.setItem('leofcoin:selected-network:v2','h3');shell.wallet=null;shell.selectedNetworkKey='h3';location.hash='#!/browser';true`)
 await wait(()=>evaluate("Boolean(shell.shadowRoot.querySelector('browser-view')?.shadowRoot?.querySelector('#pairing'))"),'actual Browser tab')
 await evaluate(`globalThis.browserTab=shell.shadowRoot.querySelector('browser-view');globalThis.browserRoot=browserTab.shadowRoot;browserRoot.querySelector('#pairing').value=${JSON.stringify(pairing.pairingUrl)};browserRoot.querySelector('#pairing').form.requestSubmit();true`)
 const connected=await wait(()=>evaluate('browserTab.paired&&!browserTab.connecting||browserTab.localFallback'),'public tab local pairing result')
 const pairedPublic=await evaluate('browserTab.paired')
 if(pairedPublic){
  assert.equal(await evaluate(`JSON.stringify(localStorage).includes(${JSON.stringify(token)})||JSON.stringify(sessionStorage).includes(${JSON.stringify(token)})`),false)
  await evaluate(`const g=browserRoot.querySelector('#gateway-id');g.value=${JSON.stringify(idA)};g.dispatchEvent(new Event('input'));g.form.requestSubmit();true`)
  await wait(()=>evaluate("browserTab.remote?.active&&browserRoot.querySelector('#browser-frame')?.naturalWidth>0"),'actual paired Browser tab screen')
  assert.equal(await evaluate('browserTab.remote.mode'),'client')
  await evaluate(`[...browserRoot.querySelectorAll('button')].find(x=>x.textContent.trim()==='Stop').click();true`)
  await wait(()=>evaluate('!browserTab.remote.active&&!browserTab.busy'),'Browser tab stops local renderer')
 }else{
  // Platforms may block public-to-loopback access; the same-origin companion
  // is the safe user-facing fallback, not a bypass of browser security.
  assert.equal(await evaluate('browserTab.localFallback'),true)
 }
 // Also exercise the actual local fallback, independent of browser LNA policy.
 await cdp('Page.navigate',{url:pairing.pairingUrl},sessionId)
 await wait(()=>evaluate("document.querySelector('#gateway')&&!document.querySelector('#gateway').disabled&&document.querySelector('#status').textContent.includes('Paired')"),'paired same-origin companion')
 // Test the actual same-origin companion's wallet picker with synthetic
 // certified-list responses only. Every real tunnel still uses native control.
 const ownerA='lfc:'+'2'.repeat(65),ownerB='lfc:'+'3'.repeat(65)
 await evaluate(`globalThis.realCompanionFetch=globalThis.fetch;globalThis.ownerFixture={fresh:true,owners:[${JSON.stringify(ownerA)}],total:1};globalThis.fetch=async (url,options)=>{const response=await realCompanionFetch(url,options);if(String(url)==='/api/state'&&response.ok){const state=await response.json();state.gateways=ownerFixture;return new Response(JSON.stringify(state),{headers:{'Content-Type':'application/json'}})}return response};true`)
 await wait(()=>evaluate(`document.querySelector('#owners').value===${JSON.stringify(ownerA)}`),'single certified owner preselection')
 assert.equal(await evaluate("document.querySelector('#frame').hidden"),true)
 await evaluate(`ownerFixture={fresh:true,owners:[${JSON.stringify(ownerA)},${JSON.stringify(ownerB)}],total:2};true`)
 await wait(()=>evaluate("document.querySelector('#owners').options.length===3"),'multiple certified owners')
 await evaluate(`const owners=document.querySelector('#owners');owners.value=${JSON.stringify(ownerB)};owners.dispatchEvent(new Event('change'));true`)
 await wait(()=>evaluate(`document.querySelector('#owners').value===${JSON.stringify(ownerB)}`),'choose certified owner')
 await evaluate("ownerFixture={fresh:false,owners:[],total:0};true")
 await wait(()=>evaluate("document.querySelector('#owners').disabled&&document.querySelector('#owners').value===''"),'stale grants cleared')
 await evaluate("ownerFixture={fresh:true,owners:[],total:0};true")
 await wait(()=>evaluate("document.querySelector('#owners').textContent.includes('No current wallet grants')"),'no certified grants')
 await evaluate("globalThis.fetch=realCompanionFetch;true")
 await evaluate(`document.querySelector('#gateway').value=${JSON.stringify(idA)};document.querySelector('#gateway').dispatchEvent(new Event('input'));document.querySelector('#start').click();true`)
 await wait(()=>evaluate("document.querySelector('#frame')?.naturalWidth>0"),'actual same-origin renderer')
 await evaluate("document.querySelector('#stop').click();true")
 await wait(()=>evaluate("document.querySelector('#frame').hidden"),'local companion stops renderer')
 assert.equal((await (await post('state')).json()).active,false)
 if(!pairedPublic)console.log('Public-to-loopback browser permission blocked; verified same-origin fallback')
 else console.log('Exact public HTTPS Browser tab paired and rendered through actual local node')
 assert([exit,reader].every(n=>n.child.exitCode===null&&n.child.signalCode===null))
 assert.equal((await terminate(reader.child)).code,0)
 await assert.rejects(fetch(local+'/'))
 await assert.rejects(stat(pairingFile))
 assert.equal((await terminate(exit.child)).code,0)
})
