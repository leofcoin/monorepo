import test from 'node:test'
import assert from 'node:assert/strict'
import {spawn,fork} from 'node:child_process'
import {once} from 'node:events'
import {mkdtemp,readFile,writeFile,rm,realpath,readdir} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join,resolve} from 'node:path'
import {createConnection} from 'node:net'
import {connect as tlsConnect} from 'node:tls'
import {setTimeout as delay} from 'node:timers/promises'
import Server from '@netpeer/swarm/server'
import {makeFixture} from '../packages/node/test/pq-h3-peer-fixture.js'
import {resolveH3WalletPackageDir} from '@leofcoin/launch-chain/h3-profile'

const optIn=process.env.LEOFCOIN_TEST_NATIVE_GATEWAY==='1'
function connectProxy(port,authority){
 return new Promise((resolve,reject)=>{
  const socket=createConnection({host:'127.0.0.1',port}),timer=setTimeout(()=>{socket.destroy();reject(Error('Gateway response timeout'))},25000)
  let data=Buffer.alloc(0)
  const onData=d=>{data=Buffer.concat([data,d]);const i=data.indexOf('\r\n\r\n');if(i<0){if(data.length>8192)socket.destroy();return}
   clearTimeout(timer);socket.off('data',onData);socket.pause();const rest=data.subarray(i+4);if(rest.length)socket.unshift(rest);resolve({socket,status:data.toString('ascii',0,i).split('\r\n')[0]})}
  socket.on('error',error=>{clearTimeout(timer);reject(error)})
  socket.on('data',onData);socket.once('connect',()=>socket.write('CONNECT '+authority+' HTTP/1.1\r\nHost: '+authority+'\r\n\r\n'))
 })
}
test('normal native H3 nodes keep certified P2P sync while owning independent gateway roles and browser lifecycle',{skip:!optIn,timeout:120000},async t=>{
 const temp=await realpath(await mkdtemp(join(tmpdir(),'lfc-native-gateway-'))),children=[];let star
 const terminate=async child=>{if(child.exitCode!==null||child.signalCode!==null)return;const done=once(child,'exit');child.kill('SIGTERM');const timer=setTimeout(()=>child.kill('SIGKILL'),3000);try{const [code,signal]=await done;return {code,signal}}finally{clearTimeout(timer)}}
 t.after(async()=>{for(const child of children)await terminate(child);await star?.close();await rm(temp,{recursive:true,force:true})})
 const fixture=await makeFixture(await resolveH3WalletPackageDir(''),4),B=x=>Buffer.from(x).toString('base64')
 const genesis=join(temp,'genesis.bin'),fixtureFile=join(temp,'peer.json')
 await writeFile(genesis,fixture.genesisBytes,{mode:0o600});await writeFile(fixtureFile,JSON.stringify({...fixture,genesisBytes:B(fixture.genesisBytes),records:fixture.records.map(B),next:B(fixture.next),invalid:B(fixture.invalid)}))
 star=new Server(0);await star.ready;const url='ws://127.0.0.1:'+star.address().port
 const peer=fork(new URL('../packages/node/scripts/fixtures/pq-h3-peer-child.mjs',import.meta.url),[],{env:{...process.env,H3_PEER_FIXTURE:fixtureFile,H3_PEER_STAR:url,H3_PEER_SEED:'1'},stdio:['ignore','pipe','pipe','ipc']});children.push(peer);peer.stdout.resume();peer.stderr.resume()
 const [ready]=await once(peer,'message');assert.equal(ready.ready,true)
 let seq=0
 const callPeer=(op,args={})=>new Promise((resolve,reject)=>{const id=++seq,timer=setTimeout(()=>reject(Error('Fixture peer request timeout')),10000);const listener=m=>{if(m.id!==id)return;clearTimeout(timer);peer.off('message',listener);m.error?reject(Error(m.error)):resolve(m.result)};peer.on('message',listener);peer.send({id,op,...args})})
 const peers=()=>callPeer('peers')
 const cli=resolve('packages/launch-chain/exports/cli.js'),flags=['--network','leofcoin:pq-research-h3','--chain-id',fixture.chainId,'--genesis',genesis,'--experimental-pq-network','--star',url,'--no-shell']
 const launch=(root,options)=>{
  const child=spawn(process.execPath,[cli,'node','--root',root,...flags,...options],{stdio:['ignore','pipe','pipe']});children.push(child)
  let output='',errors='';child.stdout.on('data',d=>output+=d);child.stderr.on('data',d=>errors=(errors+d).slice(-2000))
  const wait=async(re,ms=35000)=>{const end=Date.now()+ms;while(Date.now()<end){const match=output.match(re);if(match)return match;if(child.exitCode!==null||child.signalCode!==null)throw Error('Node exited '+errors);await delay(100)}throw Error('Node timeout '+re+' '+errors)}
  return {child,wait}
 }
 const rootA=join(temp,'volunteer'),rootB=join(temp,'reader')
 const firstA=launch(rootA,['--gateway']),firstB=launch(rootB,['--gateway'])
 const idPattern=/Gateway invitation ID: (pq-peer1:[0-9a-f]{128})/
 const [idA,idB]=await Promise.all([firstA.wait(idPattern),firstB.wait(idPattern)]).then(x=>x.map(m=>m[1]))
 assert.notEqual(idA,idB);await Promise.all([firstA.wait(/verified height: 3; .*synced/),firstB.wait(/verified height: 3; .*synced/)])
 const walletA=await readFile(join(rootA,'h3-wallet.json')),walletB=await readFile(join(rootB,'h3-wallet.json'))
 const seedA=await readFile(join(rootA,'browser-gateway','routing.seed')),seedB=await readFile(join(rootB,'browser-gateway','routing.seed'))
 assert.notDeepEqual(seedA,seedB)
 assert.equal((await terminate(firstA.child)).code,0);assert.equal((await terminate(firstB.child)).code,0)
 const alias=id=>id.replace(/^pq-peer1:/,'peer:')
 const exit=launch(rootA,['--gateway-exit','--gateway-allow',alias(idB)]),clientArgs=['--gateway-client',idA]
 // Actual Chromium action uses a test-only executable wrapper to add
 // headless DOM output; all production proxy/profile flags come from the node.
 let domFile
 if(process.env.CHROME_BIN&&process.env.LEOFCOIN_TEST_GATEWAY_PUBLIC==='1'){
  domFile=join(temp,'browser.html');const wrapper=join(temp,'chrome-fixture.mjs')
  await writeFile(wrapper,`#!/usr/bin/env node
import {spawn} from 'node:child_process';import {createWriteStream} from 'node:fs';
const args=process.argv.slice(2),app=args.find(x=>x.startsWith('--app='));
const child=spawn(${JSON.stringify(process.env.CHROME_BIN)},['--headless','--no-sandbox','--disable-dev-shm-usage','--dump-dom',...args.filter(x=>!x.startsWith('--app=')),app.slice(6)],{stdio:['ignore','pipe','ignore']});
const out=createWriteStream(${JSON.stringify(domFile)},{mode:0o600});child.stdout.pipe(out);child.on('exit',code=>{process.exitCode=code??1});
`,{mode:0o700})
  clientArgs.push('--gateway-browser','--gateway-chrome',wrapper,'--gateway-url','https://example.com')
 }
 const client=launch(rootB,clientArgs)
 assert.equal((await exit.wait(idPattern))[1],idA);assert.equal((await client.wait(idPattern))[1],idB);assert.equal((await client.wait(/Gateway peer ID: (peer:[0-9a-f]{128})/))[1],alias(idB))
 await exit.wait(/Gateway volunteer exit active/)
 const port=Number((await client.wait(/local HTTPS proxy: 127\.0\.0\.1:(\d+)/))[1])
 // Cached certified height is logged before peer recovery. The existing
 // ordinary node only prints a new line on height change, so independently
 // query both peers below rather than inferring a renewed session from logs.
 await Promise.all([exit.wait(/verified height: 3;/),client.wait(/verified height: 3;/)])
 assert.deepEqual(await readFile(join(rootA,'h3-wallet.json')),walletA);assert.deepEqual(await readFile(join(rootB,'h3-wallet.json')),walletB)
 assert.deepEqual(await readFile(join(rootA,'browser-gateway','routing.seed')),seedA);assert.deepEqual(await readFile(join(rootB,'browser-gateway','routing.seed')),seedB)
 seedA.fill(0);seedB.fill(0)
 const denied=await connectProxy(port,'127.0.0.1:443');assert.match(denied.status,/403/);denied.socket.destroy()
 if(process.env.LEOFCOIN_TEST_GATEWAY_PUBLIC==='1'){
  const {socket,status}=await connectProxy(port,'example.com:443');assert.match(status,/200/)
  const secure=tlsConnect({socket,servername:'example.com',rejectUnauthorized:true});await once(secure,'secureConnect')
  secure.write('GET / HTTP/1.1\r\nHost: example.com\r\nConnection: close\r\n\r\n');let output='';secure.on('data',d=>output+=d);await once(secure,'end');secure.destroy();assert.match(output,/^HTTP\/1\.[01] [23]\d\d/)
 }
 if(domFile){await client.wait(/Isolated gateway browser opened/);let dom='';for(let i=0;i<100;i++){try{dom=await readFile(domFile,'utf8')}catch{}if(dom.includes('Example Domain'))break;await delay(100)}assert.match(dom,/Example Domain/)}
 // Gateway app IDs never enter the H3 peer list; both normal chain nodes
 // remain connected to the certified peer throughout the gateway use.
 let connected
 for(let i=0;i<40;i++){connected=await peers();if(connected.length===2)break;await delay(100)}
 assert.equal(connected.length,2);assert(!connected.includes(idA)&&!connected.includes(idB))
 for(const id of connected){const proof=await callPeer('sync',{peer:id});assert.equal(proof.index,'3');assert.equal(proof.id,fixture.tip);assert.equal(proof.recipient,'20')}
 assert([exit,client].every(n=>n.child.exitCode===null&&n.child.signalCode===null))
 assert((await readdir(join(rootA,'certified',fixture.chainId.slice(-128)))).length>=4)
 assert((await readdir(join(rootB,'certified',fixture.chainId.slice(-128)))).length>=4)
 assert.equal((await terminate(client.child)).code,0)
 await assert.rejects(connectProxy(port,'example.org:443'))
 assert.equal((await terminate(exit.child)).code,0)
})
