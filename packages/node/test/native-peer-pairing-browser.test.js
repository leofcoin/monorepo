import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn, spawnSync, execFileSync } from 'node:child_process'
import { createServer } from 'node:https'
import { once } from 'node:events'
import { readFile,mkdtemp,mkdir,writeFile,rm,realpath,readdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join,dirname,extname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createHash,createPublicKey } from 'node:crypto'
import { rollup } from 'rollup'
import nodeResolve from '@rollup/plugin-node-resolve'
import commonjs from '@rollup/plugin-commonjs'
import json from '@rollup/plugin-json'
import polyfill from 'rollup-plugin-polyfill-node'
import esbuild from 'rollup-plugin-esbuild'
import Server from '@netpeer/swarm/server'
import { makeFixture } from './pq-h3-peer-fixture.js'

const pause=ms=>new Promise(r=>setTimeout(r,ms))
async function until(fn,label,count=120){let last;for(let i=0;i<count;i++){try{const result=await fn();if(result)return result}catch(error){last=error}await pause(100)}throw Error('Timed out: '+label+(last?': '+last.message:''))}
test('ordinary native CLI pairs with real Chrome through one-time HTTPS-origin capability and serves independently verified H3 records over PQ Swarm', {
 skip:process.env.H3_NATIVE_PAIRING_BROWSER_TEST!=='1'||!process.env.CHROME_BIN,timeout:120_000
},async t=>{
 const temp=await realpath(await mkdtemp(join(tmpdir(),'h3-native-paired-chrome-')))
 let native,chrome,star,https,ws
 t.after(async()=>{
  ws?.close()
  if(chrome&&chrome.exitCode===null){const exited=once(chrome,'exit');chrome.kill();await exited.catch(()=>{})}
  if(native&&native.exitCode===null){const exited=once(native,'exit');native.kill('SIGTERM');await Promise.race([exited,pause(3000)]);if(native.exitCode===null)native.kill('SIGKILL')}
  if(https){https.closeAllConnections();await new Promise(r=>https.close(r))}
  await star?.close();await rm(temp,{recursive:true,force:true})
 })
 const walletDir=dirname(dirname(fileURLToPath(import.meta.resolve('@leofcoin/multi-wallet/pq-h3'))))
 const fixture=await makeFixture(walletDir,2),genesis=join(temp,'genesis.bin'),nativeRoot=join(temp,'native')
 await writeFile(genesis,fixture.genesisBytes)
 const cli=fileURLToPath(new URL('../../launch-chain/exports/cli.js',import.meta.url))
 const account=spawnSync(process.execPath,[cli,'account','--root',nativeRoot,'--chain-id',fixture.chainId],{encoding:'utf8',timeout:30000})
 assert.equal(account.status,0,account.stderr)
 const records=join(nativeRoot,'certified',fixture.chainId.slice(-128))
 await mkdir(records,{recursive:true,mode:0o700})
 for(const [index,bytes] of fixture.records.entries())await writeFile(join(records,String(index).padStart(16,'0')+'.bin'),bytes,{mode:0o600})
 star=new Server(0);await star.ready
 const starUrl='ws://127.0.0.1:'+star.address().port
 native=spawn(process.execPath,[cli,'node','--node-ui','--root',nativeRoot,'--chain-id',fixture.chainId,'--genesis',genesis,'--experimental-pq-network','--star',starUrl,'--no-shell'],{stdio:['ignore','pipe','pipe']})
 let out='',err='';native.stdout.on('data',data=>out+=data);native.stderr.on('data',data=>err+=data)
 const pairingFile=await until(()=>{if(native.exitCode!==null)throw Error(err);return /Browser node pairing file \(private\): ([^\r\n]+)/.exec(out)?.[1]},'normal native CLI pairing file',180)
 const url=JSON.parse(await readFile(pairingFile,'utf8')).pairingUrl
 // Bundle the exact production browser transport + pairing module, with a
 // synthetic genesis injected only by this isolated test document.
 const bundle=await rollup({input:fileURLToPath(new URL('./fixtures/native-peer-pairing-entry.js',import.meta.url)),external:['@netpeer/swarm/browser','@netpeer/swarm/browser/pq-session'],plugins:[nodeResolve({browser:true,mainFields:['browser','module','main'],extensions:['.mjs','.js','.json','.ts']}),esbuild({target:'es2022'}),json(),commonjs(),polyfill()],onwarn(w,handler){if(w.code==='UNRESOLVED_IMPORT')throw Error(w.message);handler(w)}})
 const result=await bundle.generate({format:'es',inlineDynamicImports:true,paths:{'@netpeer/swarm/browser':'/swarm/client.js','@netpeer/swarm/browser/pq-session':'/swarm/pq-session-provider.js'}})
 await bundle.close()
 const files=new Map([['/',{type:'text/html',bytes:Buffer.from('<!doctype html><meta charset="utf-8"><title>Synthetic native pairing</title><script type="module" src="/fixture.js"></script>')}],['/fixture.js',{type:'text/javascript',bytes:Buffer.from(result.output[0].code)}]])
 for(const [dir,prefix] of [[dirname(fileURLToPath(import.meta.resolve('@netpeer/swarm/browser'))),'/swarm/'],[fileURLToPath(new URL('../../workers/exports/browser/',import.meta.url)),'/workers/']]){
  for(const name of await readdir(dir))if(extname(name)==='.js')files.set(prefix+name,{type:'text/javascript',bytes:await readFile(join(dir,name))})
 }
 const key=join(temp,'fixture-key.pem'),cert=join(temp,'fixture-cert.pem')
 execFileSync('openssl',['req','-x509','-newkey','rsa:2048','-sha256','-nodes','-days','1','-subj','/CN=node.leofcoin.org','-addext','subjectAltName=DNS:node.leofcoin.org','-keyout',key,'-out',cert],{stdio:'ignore'})
 const certificate=await readFile(cert),spki=createPublicKey(certificate).export({format:'der',type:'spki'}),fingerprint=createHash('sha256').update(spki).digest('base64')
 https=createServer({key:await readFile(key),cert:certificate},(req,res)=>{const entry=req.method==='GET'?files.get(req.url):undefined;if(!entry)return res.writeHead(404).end();res.writeHead(200,{'Content-Type':entry.type,'Cache-Control':'no-store'});res.end(entry.bytes)}).listen(0,'127.0.0.1');await once(https,'listening')
 // Host mapping makes this a real HTTPS browser origin but no public requests
 // are made. Trust only the synthetic certificate's ephemeral public key.
 chrome=spawn(process.env.CHROME_BIN,['--headless=new','--disable-background-networking','--no-first-run','--no-default-browser-check','--no-proxy-server','--remote-debugging-port=0','--host-resolver-rules=MAP node.leofcoin.org 127.0.0.1:'+https.address().port+', MAP * ~NOTFOUND, EXCLUDE localhost, EXCLUDE 127.0.0.1','--ignore-certificate-errors-spki-list='+fingerprint,'--user-data-dir='+join(temp,'chrome'),'about:blank'],{stdio:'ignore'})
 const debug=await until(async()=>Number((await readFile(join(temp,'chrome','DevToolsActivePort'),'utf8')).split('\n')[0]),'Chrome remote devtools')
 const targets=await(await fetch('http://127.0.0.1:'+debug+'/json/list')).json()
 ws=new WebSocket(targets.find(x=>x.type==='page').webSocketDebuggerUrl)
 await once(ws,'open');let next=0,pending=new Map()
 ws.addEventListener('message',e=>{const message=JSON.parse(e.data);if(message.id&&pending.has(message.id)){const p=pending.get(message.id);pending.delete(message.id);message.error?p.reject(Error(message.error.message)):p.resolve(message.result)}})
 const call=(method,params={})=>new Promise((resolve,reject)=>{const id=++next;pending.set(id,{resolve,reject});ws.send(JSON.stringify({id,method,params}))})
 const js=async expression=>{const r=await call('Runtime.evaluate',{expression,returnByValue:true,awaitPromise:true,userGesture:true});if(r.exceptionDetails)throw Error(r.exceptionDetails.exception?.description??r.exceptionDetails.text);return r.result.value}
 await call('Page.navigate',{url:'https://node.leofcoin.org/'})
 await until(()=>js('globalThis.fixtureReady&&isSecureContext&&location.origin==="https://node.leofcoin.org"'),'synthetic HTTPS app')
 // Chrome may ask for Local Network permission; grant only in this isolated
 // temporary browser profile to simulate the user's explicit consent.
 await call('Browser.setPermission',{permission:{name:'local-network-access'},setting:'granted',origin:'https://node.leofcoin.org'}).catch(()=>{})
 const paired=await js('fixturePair('+JSON.stringify({url,chainId:fixture.chainId})+')')
 assert.match(paired.peerId,/^pq-peer1:[0-9a-f]{128}$/)
 const browserPeer=await js('fixtureConnect('+JSON.stringify({genesisBase64:Buffer.from(fixture.genesisBytes).toString('base64'),chainId:fixture.chainId,star:starUrl})+')')
 assert.notEqual(browserPeer,paired.peerId)
 await until(()=>js('fixturePeers().includes('+JSON.stringify(paired.peerId)+')'),'authenticated exact native peer',200)
 const snapshot=await js('fixtureSync('+JSON.stringify(fixture.recipient)+')')
 assert.equal(snapshot.source,paired.peerId);assert.equal(snapshot.tip,fixture.tip);assert.equal(snapshot.balance,'20')
 assert.equal((await fetch(new URL('/pair',url).href,{method:'POST',headers:{Origin:'https://node.leofcoin.org',Authorization:'Bearer '+new URL(url).hash.slice(1),'Content-Type':'application/json'},body:'{}'})).status,401)
 await js('fixtureClose()')
})
