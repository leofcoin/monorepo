/** Actual four-process loopback H3 testnet; no central consensus-message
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
import {createPqH3Genesis,encodePqH3Genesis} from '@leofcoin/lib/pq-h3-genesis'
import {RuntimeNode} from '../test/helpers/runtime-network.js'

const args=process.argv.slice(2)
let output=resolve('node_modules/.cache/pq-h3-native-runtime.json')
if(args.length){assert.equal(args.length,2);assert.equal(args[0],'--output');output=resolve(args[1])}
const walletDir=await realpath(process.env.LEOFCOIN_PQ_H3_WALLET_PACKAGE_DIR),manifest=JSON.parse(await readFile(join(walletDir,'package.json'),'utf8'))
assert.equal(manifest.name,'@leofcoin/multi-wallet');assert.equal(manifest.exports?.['./pq-h3']?.import,'./exports/pq-h3-wallet.js')
const entry=await realpath(join(walletDir,manifest.exports['./pq-h3'].import));assert(!relative(walletDir,entry).startsWith('..'))
const {PqH3Wallet}=await import(pathToFileURL(entry).href)
const directory=await realpath(await mkdtemp(join(tmpdir(),'lfc-h3-native-testnet-')))
const report={schema:'leofcoin:h3-native-private-testnet:v1',status:'failed',scope:'fixed four synthetic validators, restricted H3 native transfers, private static pinned native PQ-TLS only',events:[]}
const event=message=>{console.log('[H3 native testnet]',message);report.events.push(message)}
const sleep=ms=>new Promise(r=>setTimeout(r,ms))
const accounts={},publicKeys={},peers=[],reservations=[],nodes=[],active=new Map()
const wait=async(callback,label,timeout=120000)=>{
 const end=Date.now()+timeout
 while(Date.now()<end){
  const value=await callback();if(value)return value
  await sleep(250)
 }
 throw new Error('Timed out: '+label+'\n'+[...active.entries()].map(([name,node])=>name+': '+node.logs).join('\n'))
}
const statuses=async names=>{
 const result=await Promise.all(names.map(name=>active.get(name).request('status')))
 for(const s of result)if(s.fatal)throw new Error('H3 driver '+s.peerId+' failed: '+s.fatal)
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
 if(s.some(v=>v.tip.index>BigInt(index)))throw Error('Unexpected advanced H3 height '+s.map(v=>String(v.tip.index)).join(','))
 return null
},'height '+index)
const add=async(name,restart=false,anchor)=>{
 const node=new RuntimeNode(join(directory,name),'',120000,{workerEntry:'test/helpers/pq-h3-native-validator.js',env:{
  LEOFCOIN_H3_TEST_CONFIG:join(directory,name+'.json'),LEOFCOIN_H3_TEST_RESTART:restart?'1':'0',LEOFCOIN_H3_MINIMUM_TIP:anchor?JSON.stringify({...anchor,index:String(anchor.index)}):'',LEOFCOIN_PQ_H3_WALLET_PACKAGE_DIR:walletDir}})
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
  const name='validator-'+i,seed=createHash('sha512').update('leofcoin:test-only:h3:native-validator:'+i).digest()
  let wallet;try{wallet=PqH3Wallet.fromSeed(seed,i);accounts[name]=wallet.selectedAccount;publicKeys[wallet.selectedAccount]=wallet.publicKey}finally{seed.fill(0);wallet?.destroy()}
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
 const genesis=createPqH3Genesis({creator:committee[0],target:'1000',initial:'1000',committee:committee.map(a=>publicKeys[a]),allocations:committee.map(address=>({address,amount:'250'}))})
 await writeFile(join(directory,'genesis.bin'),encodePqH3Genesis(genesis),{flag:'wx',mode:0o600})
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
 event('Four independent actual H3 validators committed genesis through real static native PQ TLS; no coordinator votes')
 const sender=allNames()[0],recipient=accounts[allNames()[1]]
 await active.get(sender).request('transfer',{to:recipient,amount:3n})
 state=await waitHeight(1)
 let balances=checkSupply(state[0].snapshot,genesis)
 assert.equal(balances[accounts[sender]],247n);assert.equal(balances[recipient],253n)
 assert.deepEqual(state[0].snapshot.nonces,[[accounts[sender],1]])
 event('Actual signed native transfer propagated and finalized at all validators; exact balances and nonce agree')
 await assert.rejects(active.get(sender).request('transfer',{to:recipient,amount:10000n}),/admissible/)
 // Ordinary quiet operation, all four hosts still connected.
 await sleep(10000);await waitHeight(1)
 const nextSender=allNames()[1],nextRecipient=accounts[allNames()[2]]
 await active.get(nextSender).request('transfer',{to:nextRecipient,amount:2n})
 state=await waitHeight(2);checkSupply(state[0].snapshot,genesis)
 event('After ten seconds idle the next native transfer finalized on all four')
 // Ordinary planned maintenance of one independent validator.
 const stopped=allNames()[3],stoppedNode=active.get(stopped)
 const anchor=(await stoppedNode.request('status')).tip
 await stoppedNode.close();active.delete(stopped)
 const remaining=allNames().filter(name=>name!==stopped),thirdSender=remaining[0],thirdRecipient=accounts[remaining[1]]
 await active.get(thirdSender).request('transfer',{to:thirdRecipient,amount:1n})
 const three=await waitHeight(3,remaining)
 checkSupply(three[0].snapshot,genesis)
 const restarted=await add(stopped,true,anchor);await restarted.request('run')
 state=await waitHeight(3)
 assert(state.find(s=>s.peerId===stopped).syncCommits>=1)
 assert.equal(anchor.index,2n)
 balances=checkSupply(state[0].snapshot,genesis)
 assert.equal(state[0].snapshot.snapshot.info.totalTransactions,3n)
 assert(state.every(s=>s.received>0&&s.sent>0&&s.invalidTransport===0))
 report.result={chainId:genesis.chainId,tip:state[0].tip,balances:Object.fromEntries(Object.entries(balances).map(([k,v])=>[k,String(v)])),
  nonces:state[0].snapshot.nonces,nodes:state.map(({peerId,received,sent,rejected,nilPrevotes,nilPrecommits,roundChanges,localCommits,syncCommits})=>({peerId,received,sent,rejected,nilPrevotes,nilPrecommits,roundChanges,localCommits,syncCommits}))}
 event('Three remaining validators finalized while fourth was offline; restarted validator verified certified catch-up and exact durable VM state')
 report.status='passed'
}catch(error){report.error=String(error.stack??error);console.error(report.error);process.exitCode=1}
finally{
 await Promise.allSettled(reservations.map(s=>new Promise(r=>s.close(r))))
 await Promise.allSettled(nodes.map(node=>node.close()))
 if(nodes.some(node=>node.child.pid&&node.child.exitCode===null&&node.child.signalCode===null)){
  console.error('Retained synthetic directory for unclosed fixture',directory);process.exitCode=1
 }else await rm(directory,{force:true,recursive:true})
 await mkdir(resolve(output,'..'),{recursive:true})
 await writeFile(output,JSON.stringify(report,(_,v)=>typeof v==='bigint'?v.toString():v,null,2))
}
