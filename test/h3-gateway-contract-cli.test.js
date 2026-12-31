import test from 'node:test'
import assert from 'node:assert/strict'
import {randomBytes} from 'node:crypto'
import {spawn,execFile} from 'node:child_process'
import {promisify} from 'node:util'
import {once} from 'node:events'
import {mkdtemp,writeFile,readFile,readdir,mkdir,rm,realpath} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join,resolve} from 'node:path'
import {pathToFileURL} from 'node:url'
import {createConnection,createServer} from 'node:net'
import {connect as tlsConnect} from 'node:tls'
import {setTimeout as delay} from 'node:timers/promises'
import Server from '@netpeer/swarm/server'
import {createPqH3Genesis,encodePqH3Genesis,H3_GATEWAY_ACCESS_POLICY} from '@leofcoin/lib/pq-h3-genesis'
import {resolveH3WalletPackageDir} from '@leofcoin/launch-chain/h3-profile'
import {encodeH3UnsignedGatewayAccess,signH3GatewayAccess,verifiedH3GatewayAccessBytes} from '@leofcoin/lib/pq-h3-gateway-access'
import {validatePqH3Genesis} from '@leofcoin/lib/pq-h3-genesis'
import {encodeH3UnsignedTransfer,signH3Transfer,verifiedH3TransferBytes} from '@leofcoin/lib/pq-h3-transactions'
const run=promisify(execFile),optIn=process.env.LEOFCOIN_TEST_CONTRACT_GATEWAY==='1'
const wait=async(fn,label,ms=30000)=>{const end=Date.now()+ms;while(Date.now()<end){const result=await fn();if(result)return result;await delay(100)}throw Error('Timeout '+label)}
function connectProxy(port){return new Promise((resolve,reject)=>{
 const socket=createConnection({host:'127.0.0.1',port}),timer=setTimeout(()=>{socket.destroy();reject(Error('Gateway proxy response timeout'))},30000);let data=Buffer.alloc(0)
 const onData=d=>{data=Buffer.concat([data,d]);const i=data.indexOf('\r\n\r\n');if(i<0){if(data.length>8192)socket.destroy();return}clearTimeout(timer);socket.off('data',onData);socket.pause();const rest=data.subarray(i+4);if(rest.length)socket.unshift(rest);resolve({socket,status:data.toString('ascii',0,i).split('\r\n')[0]})}
 socket.on('error',e=>{clearTimeout(timer);reject(e)});socket.once('close',()=>{clearTimeout(timer);reject(Error('Gateway proxy closed before CONNECT'))});socket.on('data',onData);socket.once('connect',()=>socket.write('CONNECT example.com:443 HTTP/1.1\r\nHost: example.com:443\r\n\r\n'))
})}
test('ordinary H3 CLI registers wallet grants, discovers exit without routing ID, revokes live HTTPS and replays after restart',{skip:!optIn,timeout:360000},async t=>{
 const temp=await realpath(await mkdtemp(join(tmpdir(),'lfc-contract-gateway-cli-'))),wallets=[],children=[],sockets=[],validators=[];let star
 const stop=async child=>{if(child.exitCode!==null||child.signalCode!==null)return;const done=once(child,'exit');child.kill('SIGTERM');const timer=setTimeout(()=>child.kill('SIGKILL'),3000);try{await done}finally{clearTimeout(timer)}}
 t.after(async()=>{if(process.env.LEOFCOIN_TEST_GATEWAY_DIAGNOSTICS==='1'){for(const v of validators)if(v.child.exitCode===null&&v.child.signalCode===null)v.child.stdin.write('status\n');await delay(600);for(const v of validators){const rows=v.output().split('\n').flatMap(line=>{try{const data=JSON.parse(line);return data.type==='status'?[{account:data.account,tip:data.tip,connected:data.connected,fatal:data.fatal,registry:data.gatewayAccess}]:[]}catch{return []}});console.log('validator diagnostic',JSON.stringify(rows),v.errors())}}for(const socket of sockets)socket.destroy();for(const child of children)await stop(child);await star?.close();wallets.forEach(w=>w.destroy());await rm(temp,{recursive:true,force:true})})
 const walletDir=await resolveH3WalletPackageDir(''),{PqH3Wallet}=await import(pathToFileURL(join(walletDir,'exports/pq-h3-wallet.js')).href)
 for(let i=0;i<7;i++){const seed=randomBytes(64);wallets.push(PqH3Wallet.fromSeed(seed,0));seed.fill(0)}
 const committee=wallets.slice(0,4).sort((a,b)=>a.selectedAccount<b.selectedAccount?-1:1),g0=createPqH3Genesis({creator:committee[0].selectedAccount,target:'4000',initial:'4000',allocations:committee.map(w=>({address:w.selectedAccount,amount:'1000'})),committee:committee.map(w=>w.publicKey),dexFactory:false,gatewayPolicy:H3_GATEWAY_ACCESS_POLICY,validatorPolicy:{minimumStake:'100',epochBlocks:4,unbondingEpochs:2,maxCandidates:8}}),genesis=join(temp,'genesis.bin')
 await writeFile(genesis,encodePqH3Genesis(g0),{mode:0o600});wallets.forEach(w=>w.bindChainId(g0.chainId));star=new Server(0);await star.ready
 const stars=['ws://127.0.0.1:'+star.address().port],cli=resolve('packages/launch-chain/exports/cli.js'),env={...process.env};delete env.LEOFCOIN_PQ_H3_WALLET_PACKAGE_DIR;delete env.LEOFCOIN_NETWORK
 const flags=['--network','leofcoin:pq-research-h3','--chain-id',g0.chainId,'--genesis',genesis,'--experimental-pq-network','--star',stars[0],'--no-shell'],invoke=args=>run(process.execPath,[cli,...args],{env,timeout:85000}),password='synthetic gateway CLI password'
 function launch(args){const child=spawn(process.execPath,[cli,...args],{env,stdio:['pipe','pipe','pipe']});children.push(child);let output='',errors='';child.stdout.on('data',d=>output+=d);child.stderr.on('data',d=>errors=(errors+d).slice(-4000));return {child,wait:(re,ms)=>wait(()=>{const m=output.match(re);if(m)return m;if(child.exitCode!==null||child.signalCode!==null)throw Error('Node exited '+errors);return false},String(re),ms),output:()=>output,errors:()=>errors}}
 for(let i=0;i<4;i++){const w=committee[i],passwordFile=join(temp,i+'.password'),walletProfileFile=join(temp,i+'.wallet.json'),config=join(temp,i+'.json');await writeFile(passwordFile,password,{mode:0o600});await writeFile(walletProfileFile,JSON.stringify(await w.exportProfile(password)),{mode:0o600});await writeFile(config,JSON.stringify({schema:'leofcoin:h3-discovered-validator:v1',genesisFile:genesis,expectedChainId:g0.chainId,account:w.selectedAccount,walletProfileFile,passwordFile,dataRoot:join(temp,'lfc-h3-discovered-'+w.selectedAccount),stars,allowLoopback:true,minimumTip:null}),{mode:0o600});await invoke(['validator','--operator-config',config,'--initialize']);const validator=launch(['validator','--operator-config',config,...(process.env.LEOFCOIN_TEST_GATEWAY_DIAGNOSTICS==='1'?[]:['--no-shell'])]);validators.push(validator);await validator.wait(/"type":"ready"/,20000)}
 const owner=wallets[4],client=wallets[5],stranger=wallets[6],roots=new Map()
 for(const w of [committee[0],owner,client,stranger]){const root=join(temp,'normal-'+w.selectedAccount);await mkdir(root,{mode:0o700});await writeFile(join(root,'.h3-wallet-password'),password,{mode:0o600});await writeFile(join(root,'h3-wallet.json'),JSON.stringify(await w.exportProfile(password)),{mode:0o600});roots.set(w,root)}
 const args=(w,...cmd)=>[...cmd,'--root',roots.get(w),...flags]
 await assert.rejects(invoke(args(owner,'gateway','register')),/not active/)
 const transferOutbox=join(roots.get(committee[0]),'h3-transfers'),oldTransfer=await signH3Transfer(validatePqH3Genesis(encodePqH3Genesis(g0),g0.chainId),encodeH3UnsignedTransfer({from:committee[0].selectedAccount,recipient:committee[1].selectedAccount,amount:1n,nonce:1,timestamp:1}),committee[0])
 await mkdir(transferOutbox,{mode:0o700,recursive:true});await writeFile(join(transferOutbox,'1.signed'),Buffer.from(verifiedH3TransferBytes(oldTransfer)).toString('base64'),{mode:0o600})
 assert.match((await invoke(args(committee[0],'transfer',committee[1].selectedAccount,'1'))).stdout,/finalized:/)

 // A still-valid pending request must not be discarded for a different action.
 const validPending=await signH3GatewayAccess(validatePqH3Genesis(encodePqH3Genesis(g0),g0.chainId),encodeH3UnsignedGatewayAccess({from:stranger.selectedAccount,kind:'register',client:null,expiresAt:1024n,nonce:1,timestamp:Date.now()}),stranger),strangerOutbox=join(roots.get(stranger),'h3-transfers'),validBytes=Buffer.from(verifiedH3GatewayAccessBytes(validPending)).toString('base64')
 await mkdir(strangerOutbox,{mode:0o700,recursive:true});await writeFile(join(strangerOutbox,'1.signed'),validBytes,{mode:0o600})
 await assert.rejects(invoke(args(stranger,'transfer',client.selectedAccount,'1')),/different or unresolved signed H3 transfer or gateway operation is pending/)
 assert.equal(await readFile(join(strangerOutbox,'1.signed'),'utf8'),validBytes);assert.deepEqual(await readdir(strangerOutbox),['1.signed'])
 // Simulate an interrupted signed request whose expiry is already behind
 // certified next height. Nothing was submitted; preserve its exact bytes.
 const expiredRequest=await signH3GatewayAccess(validatePqH3Genesis(encodePqH3Genesis(g0),g0.chainId),encodeH3UnsignedGatewayAccess({from:owner.selectedAccount,kind:'register',client:null,expiresAt:1n,nonce:1,timestamp:Date.now()}),owner),outbox=join(roots.get(owner),'h3-transfers')
 await mkdir(outbox,{mode:0o700,recursive:true});const expiredBytes=Buffer.from(verifiedH3GatewayAccessBytes(expiredRequest)).toString('base64');await writeFile(join(outbox,'1.signed'),expiredBytes,{mode:0o600})
 const concurrent=await Promise.allSettled([invoke(args(owner,'gateway','register')),invoke(args(owner,'gateway','register'))]),successes=concurrent.filter(r=>r.status==='fulfilled').map(r=>r.value.stdout)
 assert(successes.length>0,JSON.stringify(concurrent.map(r=>r.status==='rejected'?r.reason.message:r.value.stdout)))
 const finalized=successes[0].match(/finalized: (lfc-pq-research-h3:transaction:[0-9a-f]{128})/)?.[1];assert(finalized);assert(successes.every(s=>s.includes(finalized)));assert(successes.some(s=>s.includes('permanently expired in certified state')))
 assert.equal(await readFile(join(outbox,'1.signed'),'utf8'),expiredBytes);assert.notEqual(await readFile(join(outbox,'1.1.signed'),'utf8'),expiredBytes);assert.deepEqual((await readdir(outbox)).sort(),['1.1.signed','1.signed'])
 const restartedRegistration=await invoke(args(owner,'gateway','register'));assert(restartedRegistration.stdout.includes(finalized));assert.deepEqual((await readdir(outbox)).sort(),['1.1.signed','1.signed'])
 const renewedRegistration=await invoke(args(owner,'gateway','register','--renew'));assert.match(renewedRegistration.stdout,/gateway register:/);assert(!renewedRegistration.stdout.includes(finalized));const renewedExpiry=renewedRegistration.stdout.match(/expiry height: (\d+)/)?.[1];assert(renewedExpiry)
 const initialGrant=await invoke(args(owner,'gateway','grant',client.selectedAccount));assert.match(initialGrant.stdout,/gateway grant:/);assert.equal(initialGrant.stdout.match(/expiry height: (\d+)/)?.[1],renewedExpiry)
 const status=JSON.parse((await invoke(args(owner,'gateway','status'))).stdout);assert(status.registrations.some(r=>r.owner===owner.selectedAccount&&r.grants.some(g=>g.client===client.selectedAccount)));assert(!JSON.stringify(status).includes('pq-peer1:'))
 const invalid=launch(args(stranger,'node','--gateway-client',owner.selectedAccount));await once(invalid.child,'exit');assert.notEqual(invalid.child.exitCode,0);assert.match(invalid.errors(),/No fresh certified gateway registration\/grant/)
 const exit=launch(args(owner,'node','--gateway-exit'));await exit.wait(/Gateway volunteer exit active/,35000)
 const listener=createServer().listen(0,'127.0.0.1');await once(listener,'listening');const fixedPort=listener.address().port;await new Promise(r=>listener.close(r))
 let reader=launch(args(client,'node','--gateway-client',owner.selectedAccount,'--gateway-port',String(fixedPort)));let port=Number((await reader.wait(/local HTTPS proxy: 127\.0\.0\.1:(\d+)/,45000))[1]);assert.equal(port,fixedPort)
 const connection=await connectProxy(port);sockets.push(connection.socket);assert.match(connection.status,/200/)
 let tls=tlsConnect({socket:connection.socket,servername:'example.com',rejectUnauthorized:true});sockets.push(tls);await once(tls,'secureConnect');assert(tls.authorized);tls.on('error',()=>{})
 if(process.env.EXTERNAL_CHROME_BIN){
  const curl=()=>run('curl',['--silent','--show-error','--fail','--noproxy','','--proxy','http://127.0.0.1:'+port,'--connect-timeout','20','--max-time','35','https://example.com'],{timeout:40000,maxBuffer:256*1024})
  assert.match((await curl()).stdout,/Example Domain/)
  const external=await run(process.env.EXTERNAL_CHROME_BIN,['--headless','--disable-quic','--no-first-run','--disable-background-networking','--proxy-server=http://127.0.0.1:'+port,'--proxy-bypass-list=<-loopback>','--user-data-dir='+join(temp,'external-chrome'),'--dump-dom','https://example.com'],{timeout:50000,maxBuffer:1024*1024})
  assert.match(external.stdout,/Example Domain/);assert.doesNotMatch(external.stdout,/ERR_TUNNEL_CONNECTION_FAILED/)
  assert.match((await curl()).stdout,/Example Domain/)
  console.log('External Chromium and curl ordinary loopback proxy preserve HTTPS with no built-in browser')
 }
 // Healthy idle heartbeat changes certified tip. Same local gateway role and
 // proxy port must continue while exact fresh quorum evidence is refreshed.
 await reader.wait(/verified height: .*synced/,15000)
 const heights=()=>[...reader.output().matchAll(/verified height: (\d+)/g)].map(m=>Number(m[1])),beforeHeartbeat=Math.max(...heights());assert(Number.isSafeInteger(beforeHeartbeat))
 await wait(()=>Math.max(...heights())>beforeHeartbeat,'healthy certified idle heartbeat',42000)
 const heartbeatHeight=Math.max(...heights()),quorumHeight=node=>Math.max(...[...node.output().matchAll(/Gateway certified quorum: height (\d+)/g)].map(m=>Number(m[1])))
 await wait(()=>quorumHeight(reader)>=heartbeatHeight&&quorumHeight(exit)>=heartbeatHeight,'fresh current quorum renewed across heartbeat',18000)
 const afterHeartbeat=await connectProxy(port);sockets.push(afterHeartbeat.socket);assert.match(afterHeartbeat.status,/200/);afterHeartbeat.socket.destroy()
 assert.equal(reader.child.exitCode,null);assert.equal(exit.child.exitCode,null)
 // Keep two authenticated live validators and other stale history-serving
 // observers, but remove a quorum. Old cache sync cannot renew freshness.
 const exitBeforeMinority=exit.output().match(/Gateway certified quorum: height /g)?.length??0,paused=validators.slice(0,2),beforeMinorityOutbox=(await readdir(outbox)).sort();for(const v of paused)v.child.kill('SIGSTOP')
 try{
  const unsignedInMinority=assert.rejects(invoke(args(owner,'gateway','register','--renew')),/Fresh certified H3 quorum required/);const expiredGrace=delay(51000)
  await Promise.all([unsignedInMinority,expiredGrace]);assert.deepEqual((await readdir(outbox)).sort(),beforeMinorityOutbox)
  let stale;try{stale=await connectProxy(port);sockets.push(stale.socket);assert.doesNotMatch(stale.status,/200/)}catch(error){if(stale)throw error}
  assert.equal(reader.child.exitCode,null);assert.equal(exit.child.exitCode,null)
 }finally{for(const v of paused)v.child.kill('SIGCONT')}
 // A client may reveal its listening proxy before the independent remote exit
 // recovers its own quorum. Verify exit recovery before asking it to authorize
 // a new challenge; security must not turn a stale exit into a successful proxy.
 await wait(()=> (exit.output().match(/Gateway certified quorum: height /g)?.length??0)>exitBeforeMinority,'live exit fresh quorum after minority recovery',25000)
 await stop(reader.child);reader=launch(args(client,'node','--gateway-client',owner.selectedAccount));port=Number((await reader.wait(/local HTTPS proxy: 127\.0\.0\.1:(\d+)/,55000))[1]);const recovered=await connectProxy(port);sockets.push(recovered.socket);assert.match(recovered.status,/200/)
 tls=tlsConnect({socket:recovered.socket,servername:'example.com',rejectUnauthorized:true});sockets.push(tls);await once(tls,'secureConnect');assert(tls.authorized)
 const closed=once(tls,'close');assert.match((await invoke(args(owner,'gateway','revoke',client.selectedAccount))).stdout,/gateway revoke:/)
 await Promise.race([closed,delay(25000).then(()=>{throw Error('Revoked active TLS tunnel remained open')})])
 let denied;try{denied=await connectProxy(port);sockets.push(denied.socket);assert.doesNotMatch(denied.status,/200/)}catch(error){if(denied)throw error}
 assert.equal(exit.child.exitCode,null);assert.equal(reader.child.exitCode,null)
 await stop(reader.child);reader=launch(args(client,'node','--gateway-client',owner.selectedAccount));await once(reader.child,'exit');assert.notEqual(reader.child.exitCode,0);assert.match(reader.errors(),/No fresh certified gateway registration\/grant/)
 assert.match((await invoke(args(owner,'gateway','grant',client.selectedAccount))).stdout,/gateway grant:/)
 reader=launch(args(client,'node','--gateway-client',owner.selectedAccount));port=Number((await reader.wait(/local HTTPS proxy: 127\.0\.0\.1:(\d+)/,45000))[1]);const renewed=await connectProxy(port);sockets.push(renewed.socket);assert.match(renewed.status,/200/)
 if(process.env.CHROME_BIN){
  await stop(reader.child);reader=launch(args(client,'node','--gateway-ui','--gateway-chrome',process.env.CHROME_BIN))
  const pairingFile=(await reader.wait(/Browser tab pairing file \(private\): ([^\r\n]+)/))[1],pairing=JSON.parse(await readFile(pairingFile,'utf8')),url=new URL(pairing.pairingUrl),token=url.hash.slice(1),local=url.origin
  await reader.wait(/Gateway certified quorum: height /,45000)
  const post=async(op,body={})=>fetch(local+'/api/'+op,{method:'POST',headers:{Origin:local,Authorization:'Bearer '+token,'Content-Type':'application/json'},body:JSON.stringify(body),redirect:'error'})
  const paired=await post('pair');assert.equal(paired.status,200);assert.deepEqual((await paired.json()).gateways,{fresh:true,owners:[owner.selectedAccount],total:1})
  const started=await post('start',{gateway:owner.selectedAccount,url:'https://example.com',width:640,height:480});assert.equal(started.status,200)
  await wait(async()=>{const r=await post('frame');return r.status===200&&(await r.arrayBuffer()).byteLength>2000},'wallet-address local Browser renderer',35000)
  assert.match((await invoke(args(owner,'gateway','revoke',client.selectedAccount))).stdout,/gateway revoke:/)
  await wait(async()=>{const r=await post('state');return r.status===200&&!(await r.json()).active},'revocation clears active Browser renderer',25000)
  await wait(async()=>{const r=await post('state');if(r.status!==200)return false;const s=await r.json();return s.gateways.fresh===true&&s.gateways.total===0&&s.gateways.owners.length===0},'certified revoked wallet disappears from Browser choices',25000)
  assert.equal((await post('frame')).status,400);assert.equal(reader.child.exitCode,null)
  console.log('Wallet-address Browser renderer and revocation screen cleanup verified')
 }
 console.log('Gateway wallet registration/grant/revoke + native HTTPS with no manual routing ID verified')
})
