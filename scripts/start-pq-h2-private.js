/** Actual four-process loopback H2 testnet; no central consensus-message
 * generation, public network, real wallet data, or mainnet activation. */
import assert from 'node:assert/strict'
import {execFileSync} from 'node:child_process'
import {mkdtemp,mkdir,readFile,writeFile,rm,realpath} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join,resolve,relative} from 'node:path'
import {pathToFileURL} from 'node:url'
import {createHash} from 'node:crypto'
import {createServer} from 'node:net'
import {once} from 'node:events'
import {encodeValue} from '@leofcoin/binary'
import {createPqH2Genesis,encodePqH2Genesis} from '@leofcoin/lib/pq-h2-genesis'
import {RuntimeNode} from '../test/helpers/runtime-network.js'

import {createInterface} from "node:readline"
assert.equal(process.argv.length,2,"No command line arguments; use interactive commands")
let stopping=false,rl
const stop=()=>{stopping=true;rl?.close()}
process.once("SIGINT",stop); process.once("SIGTERM",stop)
const walletDir=await realpath(process.env.LEOFCOIN_PQ_H2_WALLET_PACKAGE_DIR),manifest=JSON.parse(await readFile(join(walletDir,'package.json'),'utf8'))
assert.equal(manifest.name,'@leofcoin/multi-wallet');assert.equal(manifest.exports?.['./pq-h2']?.import,'./exports/pq-h2-wallet.js')
const entry=await realpath(join(walletDir,manifest.exports['./pq-h2'].import));assert(!relative(walletDir,entry).startsWith('..'))
const {PqH2Wallet}=await import(pathToFileURL(entry).href)
const directory=await realpath(await mkdtemp(join(tmpdir(),'lfc-h2-native-testnet-')))
const report={schema:'leofcoin:h2-native-private-testnet:v1',status:'failed',scope:'fixed four synthetic validators, restricted H2 native transfers, private static pinned native PQ-TLS only',events:[]}
const event=message=>{console.log('[H2 native testnet]',message);report.events.push(message)}
const sleep=ms=>new Promise(r=>setTimeout(r,ms))
const accounts={},peers=[],reservations=[],nodes=[],active=new Map()
const wait=async(callback,label,timeout=120000)=>{
 const end=Date.now()+timeout
 while(Date.now()<end){
  if(stopping)throw new Error("Private session stopped"); const value=await callback();if(value)return value
  await sleep(250)
 }
 throw new Error('Timed out: '+label+'\n'+[...active.entries()].map(([name,node])=>name+': '+node.logs).join('\n'))
}
const statuses=async names=>{
 const result=await Promise.all(names.map(name=>active.get(name).request('status')))
 for(const s of result)if(s.fatal)throw new Error('H2 driver '+s.peerId+' failed: '+s.fatal)
 return result
}
const allNames=()=>Object.keys(accounts)
const waitHeight=async(index,names=allNames())=>wait(async()=>{
 const s=await statuses(names)
 if(s.every(v=>v.tip.index===BigInt(index))){
  assert(s.every(v=>v.tip.id===s[0].tip.id))
  for(const other of s.slice(1))assert.deepEqual(encodeValue(other.snapshot),encodeValue(s[0].snapshot))
  return s
 }
 if(s.some(v=>v.tip.index>BigInt(index)))throw Error('Unexpected advanced H2 height '+s.map(v=>String(v.tip.index)).join(','))
 return null
},'height '+index)
const add=async(name,restart=false)=>{
 const node=new RuntimeNode(join(directory,name),'',120000,{workerEntry:'test/helpers/pq-h2-native-validator.js',env:{
  LEOFCOIN_H2_TEST_CONFIG:join(directory,name+'.json'),LEOFCOIN_H2_TEST_RESTART:restart?'1':'0',LEOFCOIN_PQ_H2_WALLET_PACKAGE_DIR:walletDir}})
 nodes.push(node);active.set(name,node)
 const ready=await node.ready();assert.equal(ready.account,accounts[name]);assert.equal(ready.transport.postQuantum,true)
 return node
}
const checkSupply=(snapshot,genesis)=>{
 const token=snapshot.snapshot.states[genesis.addresses.nativeToken]
 assert.equal(token.totalSupply,1000n);assert.equal(Object.values(token.balances).reduce((a,b)=>a+b,0n),1000n);return token.balances
}
try{
 for(let i=0;i<4;i++){
  const name='validator-'+i,seed=createHash('sha512').update('leofcoin:test-only:h2:native-validator:'+i).digest()
  let wallet;try{wallet=PqH2Wallet.fromSeed(seed,i);accounts[name]=wallet.selectedAccount}finally{seed.fill(0);wallet?.destroy()}
  await mkdir(join(directory,name),{mode:0o700})
  const server=createServer();server.listen(0,'127.0.0.1');await once(server,'listening');reservations.push(server)
  const keyPath=join(directory,name+'.key.pem'),certPath=join(directory,name+'.cert.pem')
  execFileSync('openssl',['req','-x509','-newkey','ML-DSA-87','-noenc','-keyout',keyPath,'-out',certPath,'-days','1',
   '-subj','/CN='+name,'-addext','subjectAltName=DNS:localhost','-addext','basicConstraints=critical,CA:FALSE','-addext','keyUsage=critical,digitalSignature'],
   {timeout:10000,stdio:'pipe'})
  peers.push({peerId:name,host:'127.0.0.1',port:server.address().port,servername:'localhost',
   certificate:await readFile(certPath,'utf8'),key:await readFile(keyPath,'utf8')})
 }
 const committee=Object.values(accounts).sort()
 const genesis=createPqH2Genesis({creator:committee[0],target:'1000',initial:'1000',committee,allocations:committee.map(address=>({address,amount:'250'}))})
 await writeFile(join(directory,'genesis.bin'),encodePqH2Genesis(genesis),{flag:'wx',mode:0o600})
 for(const local of peers){
  const config={peerId:local.peerId,account:accounts[local.peerId],accounts,chainId:genesis.chainId,transport:{kind:'pq-tls',pqTls:{
   identity:{certificate:local.certificate,key:local.key},listen:{host:local.host,port:local.port},
   peers:peers.filter(p=>p!==local).map(({key,...p})=>p)}}}
  await writeFile(join(directory,local.peerId+'.json'),JSON.stringify(config),{flag:'wx',mode:0o600})
 }
 await Promise.all(reservations.splice(0).map(s=>new Promise(r=>s.close(r))))
 await Promise.all(allNames().map(name=>add(name)))
 await wait(async()=>{const s=await statuses(allNames());return s.every(v=>v.connected.length===3)},'four native pinned TLS peers')
 await Promise.all(allNames().map(name=>active.get(name).request('run')))
 let state=await waitHeight(0)
 for(const x of state)assert.equal(x.chainId,genesis.chainId)
 checkSupply(state[0].snapshot,genesis)
 event('Four independent actual H2 validators committed genesis through real static native PQ TLS; no coordinator votes')

 console.log("PRIVATE H2 TESTNET READY. Four local validators; public-known synthetic test keys; no real value. State removed when stopped.")
 console.log("Commands: status | transfer <sender 0-3> <recipient 0-3> <amount> | stop")
 if(!stopping){
  rl=createInterface({input:process.stdin,output:process.stdout,terminal:Boolean(process.stdin.isTTY)})
  rl.on("SIGINT",stop)
  const print=value=>console.log(JSON.stringify(value,(_,v)=>typeof v==="bigint"?v.toString():v))
  const status=async()=>{
   const s=await statuses(allNames()),height=s[0].tip.index
   if(!s.every(x=>x.tip.id===s[0].tip.id&&x.tip.index===height))throw Error("Validators not synchronized; wait and retry")
   for(const other of s.slice(1))assert.deepEqual(encodeValue(other.snapshot),encodeValue(s[0].snapshot))
   const balances=checkSupply(s[0].snapshot,genesis)
   print({type:"status",chainId:genesis.chainId,height,blockId:s[0].tip.id,accounts:allNames().map(name=>({name,balance:balances[accounts[name]],nonce:s[0].snapshot.nonces.find(([a])=>a===accounts[name])?.[1]??0})),validators:s.map(v=>({peer:v.peerId,connections:v.connected.length,postQuantum:v.transport.postQuantum===true}))})
   return s
  }
  for await(const line of rl){
   if(stopping)break
   const parts=line.trim().split(/\s+/)
   if(parts[0]==="stop"&&parts.length===1){stop();break}
   try{
    if(parts[0]==="status"&&parts.length===1){await status();continue}
    if(parts[0]!=="transfer"||parts.length!==4||!(/^[0-3]$/).test(parts[1])||!(/^[0-3]$/).test(parts[2])||parts[1]===parts[2]||!(/^[1-9][0-9]{0,2}$/).test(parts[3]))throw Error("Use status, transfer <0-3> <other 0-3> <1-999>, or stop")
    const s=await statuses(allNames()),height=s[0].tip.index
    if(!s.every(x=>x.tip.id===s[0].tip.id&&x.tip.index===height&&x.connected.length===3))throw Error("Wait for four synchronized connected validators")
    const sender="validator-"+parts[1],recipient="validator-"+parts[2],amount=BigInt(parts[3]);const balances=checkSupply(s[0].snapshot,genesis)
    if(balances[accounts[sender]]<amount)throw Error("Insufficient synthetic balance")
    await active.get(sender).request("transfer",{to:accounts[recipient],amount})
    const next=await waitHeight(height+1n),after=checkSupply(next[0].snapshot,genesis)
    assert.equal(after[accounts[sender]],balances[accounts[sender]]-amount);assert.equal(after[accounts[recipient]],balances[accounts[recipient]]+amount)
    print({type:"transfer-finalized",height:next[0].tip.index,blockId:next[0].tip.id,from:sender,to:recipient,amount})
   }catch(error){console.error("Command failed:",String(error.message??error)); if(stopping)break}
  }
 }
}catch(error){if(!stopping){console.error(String(error.stack??error));process.exitCode=1}}
finally{
 rl?.close()
 await Promise.allSettled(reservations.map(s=>new Promise(r=>s.close(r))))
 await Promise.allSettled(nodes.map(node=>node.close()))
 if(nodes.some(node=>node.child.pid&&node.child.exitCode===null&&node.child.signalCode===null)){console.error("Retained temporary synthetic state: unclosed validator",directory);process.exitCode=1}
 else {await rm(directory,{force:true,recursive:true});console.log("PRIVATE H2 TESTNET STOPPED; temporary synthetic state removed")}
}
