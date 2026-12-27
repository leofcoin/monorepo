import {test} from 'node:test'
import assert from 'node:assert/strict'
import {randomBytes} from 'node:crypto'
import {execFileSync,spawn} from 'node:child_process'
import {mkdtemp,readFile,writeFile,rm,realpath} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join,resolve} from 'node:path'
import {pathToFileURL} from 'node:url'
import {createServer} from 'node:net'
import {once} from 'node:events'
import {createInterface} from 'node:readline'
import {prepareH2PublicTestnet,PLAN_SCHEMA} from '../scripts/prepare-pq-h2-testnet.js'
import {validatePqH2Genesis} from '@leofcoin/lib/pq-h2-genesis'
import {TransactionMessage} from '@leofcoin/messages'
import {signPqH2Transaction,pqH2VerifiedTransactionBytes} from '@leofcoin/lib/pq-h2-transactions'
const {PqH2Wallet}=await import(pathToFileURL(join(process.env.LEOFCOIN_PQ_H2_WALLET_PACKAGE_DIR,'exports/pq-h2-wallet.js')).href)
const sleep=ms=>new Promise(r=>setTimeout(r,ms))
const wait=async(f)=>{for(let i=0;i<100;i++){const v=f();if(v)return v;await sleep(100)}throw Error('Intake command timeout')}
test('intake enforces exact finite queue, leaves committed state to validators and frees capacity only locally',{timeout:60000},async()=>{
 const dir=await realpath(await mkdtemp(join(tmpdir(),'lfc-h2-intake-capacity-'))),wallets=[];let child
 try{
  const validators=[]
  for(let i=0;i<4;i++){const seed=randomBytes(64),w=PqH2Wallet.fromSeed(seed,i);seed.fill(0);wallets.push(w);const name='node-'+i,key=join(dir,name+'.key'),cert=join(dir,name+'.pem');execFileSync('openssl',['req','-x509','-newkey','ML-DSA-87','-noenc','-keyout',key,'-out',cert,'-days','1','-subj','/CN='+name,'-addext','subjectAltName=DNS:localhost','-addext','basicConstraints=critical,CA:FALSE','-addext','keyUsage=critical,digitalSignature'],{stdio:'pipe'});validators.push({peerId:name,account:w.selectedAccount,certificate:await readFile(cert,'utf8')})}
  const p=prepareH2PublicTestnet({schema:PLAN_SCHEMA,creator:validators[0].account,initial:'1000',target:'1000',allocations:validators.map(v=>({address:v.account,amount:'250'})),dexFactory:true,validators}),bundle=join(dir,'bundle.json');await writeFile(bundle,JSON.stringify(p),{flag:'wx',mode:0o600});const genesis=validatePqH2Genesis(Buffer.from(p.bundle.genesisBase64,'base64'),p.bundle.chainId)
  const w=wallets[0];w.bindChainId(genesis.chainId)
  const reservation=createServer();reservation.listen(0,'127.0.0.1');await once(reservation,'listening');const port=reservation.address().port;await new Promise(r=>reservation.close(r))
  const config=join(dir,'config');await writeFile(config,JSON.stringify({schema:'leofcoin:h2-controlled-intake:v1',bundleFile:bundle,expectedChainId:genesis.chainId,expectedBundleSha512:p.bundleSha512,listenPort:port}),{flag:'wx',mode:0o600})
  child=spawn(process.execPath,[resolve('scripts/pq-h2-testnet-intake.js'),config],{stdio:['pipe','pipe','pipe']});const events=[];createInterface({input:child.stdout}).on('line',l=>{try{events.push(JSON.parse(l))}catch{}});child.stderr.resume();await wait(()=>events.find(e=>e.type==='ready'))
  const cmd=async(line,type)=>{const before=events.length;child.stdin.write(line+'\n');return wait(()=>events.slice(before).find(e=>e.type===type))}
  const sign=async nonce=>pqH2VerifiedTransactionBytes(await signPqH2Transaction(genesis,new TransactionMessage({from:w.selectedAccount,to:genesis.addresses.nativeToken,method:'transfer',params:[wallets[1].selectedAccount,1n],timestamp:2,nonce,signature:''}).encode(),w))
  const post=async bytes=>{for(let i=0;i<4;i++){const response=await fetch('http://127.0.0.1:'+port+'/transaction',{method:'POST',headers:{'content-type':'application/octet-stream'},body:bytes,signal:AbortSignal.timeout(6000)}),body=await response.json();if(response.status===429&&body.error==='busy'){await sleep(1100);continue}return {status:response.status,body}}throw Error('Unexpected request throttling')}
  let first;const signed=[]
  for(let i=1;i<=32;i++){const bytes=await sign(i);signed.push(bytes);const result=await post(bytes);assert.equal(result.status,202);if(i===1)first=result.body.id}
  const count=await cmd('status','status');assert.equal(count.count,32);assert.equal(count.bytes,signed.reduce((n,x)=>n+x.length,0));assert.equal((await post(signed[0])).status,200)
  const additional=await sign(33);const full=await post(additional);assert.equal(full.status,429);assert.equal(full.body.error,'queue full')
  await cmd('discard '+first,'discarded');assert.equal((await post(additional)).status,202);assert.equal((await cmd('status','status')).count,32)
  const done=once(child,'exit');child.stdin.write('stop\n');assert.equal((await done)[0],0);child=undefined
 }finally{if(child&&child.exitCode===null&&child.signalCode===null){const done=once(child,'exit');child.kill('SIGKILL');await done}wallets.forEach(w=>w.destroy());await rm(dir,{recursive:true,force:true})}
})
