import {test} from 'node:test'
import assert from 'node:assert/strict'
import {randomBytes} from 'node:crypto'
import {execFileSync,spawn} from 'node:child_process'
import {mkdir,mkdtemp,readFile,writeFile,rm,realpath,chmod} from 'node:fs/promises'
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
const script=resolve('scripts/pq-h2-testnet-validator.js'),sleep=ms=>new Promise(r=>setTimeout(r,ms))
const wait=async(f,label)=>{const end=Date.now()+90000;while(Date.now()<end){const v=await f();if(v)return v;await sleep(250)}throw Error('Timed out: '+label)}
const privateWrite=(p,x)=>writeFile(p,x,{mode:0o600,flag:'wx'})
function launch(program,args){const child=spawn(process.execPath,[program,...args],{stdio:['pipe','pipe','pipe']});const n={child,events:[],errors:''};child.stderr.on('data',b=>n.errors=(n.errors+b.toString()).slice(-400));createInterface({input:child.stdout}).on('line',l=>{try{n.events.push(JSON.parse(l))}catch{}});return n}
const start=config=>launch(script,['run',config])
async function status(n){const before=n.events.length;n.child.stdin.write('status\n');return wait(()=>n.events.slice(before).find(e=>e.type==='status'),'status '+n.errors)}
async function stop(n,kill=false){if(!n||n.child.exitCode!==null||n.child.signalCode!==null)return;const done=once(n.child,'exit');if(kill)n.child.kill('SIGKILL');else n.child.stdin.write('stop\n');const timer=setTimeout(()=>n.child.kill('SIGKILL'),15000);try{const [code]=await done;if(!kill)assert.equal(code,0,n.errors)}finally{clearTimeout(timer)}}

test('separate bounded signed intake, operator export and independent authoritative validator admission', {timeout:300000},async()=>{
 const dir=await realpath(await mkdtemp(join(tmpdir(),'lfc-h2-controlled-'))),wallets=[],nodes=[],reservations=[];let completed=false,intake
 try{
  const validators=[],certKeys=[],ports=[],configs=[]
  for(let i=0;i<4;i++){const seed=randomBytes(64),w=PqH2Wallet.fromSeed(seed,i);seed.fill(0);wallets.push(w);const name='node-'+i,key=join(dir,name+'.key'),cert=join(dir,name+'.pem');execFileSync('openssl',['req','-x509','-newkey','ML-DSA-87','-noenc','-keyout',key,'-out',cert,'-days','1','-subj','/CN='+name,'-addext','subjectAltName=DNS:localhost','-addext','basicConstraints=critical,CA:FALSE','-addext','keyUsage=critical,digitalSignature'],{stdio:'pipe'});validators.push({peerId:name,account:w.selectedAccount,certificate:await readFile(cert,'utf8')});certKeys.push(key);const s=createServer();s.listen(0,'127.0.0.1');await once(s,'listening');reservations.push(s);ports.push(s.address().port)}
  const p=prepareH2PublicTestnet({schema:PLAN_SCHEMA,creator:validators[0].account,initial:'1000',target:'1000',allocations:validators.map(v=>({address:v.account,amount:'250'})),dexFactory:true,validators}),bundle=join(dir,'bundle.json');await privateWrite(bundle,JSON.stringify(p));const genesis=validatePqH2Genesis(Buffer.from(p.bundle.genesisBase64,'base64'),p.bundle.chainId)
  for(let i=0;i<4;i++){const w=wallets[i];w.bindChainId(genesis.chainId);const pwd=randomBytes(24).toString('hex'),passwordFile=join(dir,'password-'+i),walletProfileFile=join(dir,'wallet-'+i);await privateWrite(passwordFile,pwd);await privateWrite(walletProfileFile,JSON.stringify(await w.exportProfile(pwd)));const config={schema:'leofcoin:h2-controlled-validator:v1',bundleFile:bundle,expectedChainId:genesis.chainId,expectedBundleSha512:p.bundleSha512,peerId:'node-'+i,walletProfileFile,passwordFile,tlsKeyFile:certKeys[i],dataRoot:join(dir,'lfc-h2-testnet-node-'+i),listenPort:ports[i],peerPorts:validators.filter((_,k)=>k!==i).map(v=>({peerId:v.peerId,port:ports[Number(v.peerId.slice(-1))]})),minimumTip:null};const path=join(dir,'config-'+i);await privateWrite(path,JSON.stringify(config));configs.push({path,config});execFileSync(process.execPath,[script,'init',path],{stdio:'pipe'});assert.throws(()=>execFileSync(process.execPath,[script,'init',path],{stdio:'pipe'}))}
  // No mode may reinitialize a missing/foreign root or accept a foreign wallet.
  const bad=join(dir,'wrong-config');await privateWrite(bad,JSON.stringify({...configs[0].config,walletProfileFile:configs[1].config.walletProfileFile,passwordFile:configs[1].config.passwordFile}));assert.throws(()=>execFileSync(process.execPath,[script,'run',bad],{stdio:'pipe'}))
  await chmod(configs[0].config.passwordFile,0o644);assert.throws(()=>execFileSync(process.execPath,[script,'run',configs[0].path],{stdio:'pipe'}));await chmod(configs[0].config.passwordFile,0o600)
  const intakeSocket=createServer();intakeSocket.listen(0,'127.0.0.1');await once(intakeSocket,'listening');reservations.push(intakeSocket)
  const intakeScript=resolve('scripts/pq-h2-testnet-intake.js'),intakePath=join(dir,'intake-config'),intakeConfig={schema:'leofcoin:h2-controlled-intake:v1',bundleFile:bundle,expectedChainId:genesis.chainId,expectedBundleSha512:p.bundleSha512,listenPort:intakeSocket.address().port}
  await privateWrite(intakePath,JSON.stringify(intakeConfig));const out=join(dir,'intake-export');await mkdir(out,{mode:0o700})
  await Promise.all(reservations.splice(0).map(s=>new Promise(r=>s.close(r))))
  intake=launch(intakeScript,[intakePath]);await wait(()=>intake.events.find(e=>e.type==='ready'),'intake ready '+intake.errors)
  const command=async(n,line,type)=>{const before=n.events.length;n.child.stdin.write(line+'\n');return wait(()=>n.events.slice(before).find(e=>e.type===type||e.type==='command-error'),line+' '+n.errors)}
  const txBytes=async(sender,receiver,amount,nonce=1,method='transfer')=>{const w=wallets[sender];return pqH2VerifiedTransactionBytes(await signPqH2Transaction(genesis,new TransactionMessage({from:w.selectedAccount,to:genesis.addresses.nativeToken,method,params:[wallets[receiver].selectedAccount,amount],timestamp:2,nonce,signature:''}).encode(),w))}
  const url='http://127.0.0.1:'+intakeConfig.listenPort
  const post=async(bytes,headers={})=>{const response=await fetch(url+'/transaction',{method:'POST',headers:{'content-type':'application/octet-stream',...headers},body:bytes,signal:AbortSignal.timeout(10000)});return {status:response.status,body:await response.json()}}
  const normal=await txBytes(0,1,4n),over=await txBytes(1,2,1000n),conflict=await txBytes(0,2,5n),invalidMethod=await txBytes(0,1,4n,1,'mint')
  const corrupt=Buffer.from(normal);corrupt[corrupt.length-1]^=1
  assert.equal((await post(corrupt)).status,422);assert.equal((await post(invalidMethod)).status,422);assert.equal((await post(new Uint8Array(32769))).status,413)
  const accepted=await post(normal);assert.equal(accepted.status,202);assert.equal(accepted.body.durable,false);assert.equal(accepted.body.finalized,false)
  assert.equal((await post(normal)).status,200);assert.equal((await post(conflict)).status,409)
  const overAccepted=await post(over);assert.equal(overAccepted.status,202)
  await sleep(1100);const burst=await Promise.all(Array.from({length:8},()=>post(normal)));assert(burst.some(x=>x.status===429||x.status===200));for(const x of burst)assert([200,429].includes(x.status));const serial=[];for(let i=0;i<9;i++)serial.push((await post(normal)).status);assert(serial.includes(429))
  await sleep(1100)
  assert.equal((await post(normal,{origin:'https://example.invalid'})).status,400)
  const invalidGet=await fetch(url+'/transaction',{signal:AbortSignal.timeout(10000)});assert.equal(invalidGet.status,404)
  const exp=await command(intake,'export '+accepted.body.id+' '+out,'exported');assert.equal(exp.type,'exported');assert.deepEqual(await readFile(exp.path),Buffer.from(normal))
  assert.equal((await command(intake,'export '+accepted.body.id+' '+out,'exported')).type,'command-error')
  const expOver=await command(intake,'export '+overAccepted.body.id+' '+out,'exported');assert.equal(expOver.type,'exported')
  assert.equal((await command(intake,'discard '+accepted.body.id,'discarded')).type,'discarded')
  // An HTTP caller cannot discard or send directly to a validator. Volatile queue empties on restart.
  await stop(intake,true);intake=launch(intakeScript,[intakePath]);await wait(()=>intake.events.find(e=>e.type==='ready'),'intake restart')
  assert.equal((await status(intake)).count,0);assert.deepEqual(await readFile(exp.path),Buffer.from(normal))
  await stop(intake);intake=undefined
  for(const c of configs)nodes.push(start(c.path));await Promise.all(nodes.map(n=>wait(()=>n.events.find(e=>e.type==='ready'),'ready '+n.errors)))
  const height=async(target,ns=nodes)=>wait(async()=>{const s=await Promise.all(ns.map(status));if(s.every(x=>x.tip.index===String(target))){assert(s.every(x=>x.tip.id===s[0].tip.id));assert(s.every(x=>!x.fatal));for(const x of s.slice(1))assert.deepEqual(x.balances,s[0].balances);return s}return null},'height '+target)
  let state=await height(0);assert(state.every(s=>s.connected.length===3))
  assert.equal((await command(nodes[1],'submit '+expOver.path,'admitted')).type,'command-error')
  assert.deepEqual((await status(nodes[1])).tip,state[1].tip)
  assert.equal((await command(nodes[0],'submit '+exp.path,'admitted')).type,'admitted')
  state=await height(1);const balances=Object.fromEntries(state[0].balances.map(v=>[v.peerId,v]));assert.equal(balances['node-0'].balance,'246');assert.equal(balances['node-1'].balance,'254');assert.equal(balances['node-0'].nonce,1)
  // Restart from actual durable state with independently observed minimum tip.
  const anchor=state[3].tip;await stop(nodes[3],true)
  const second=await signPqH2Transaction(genesis,new TransactionMessage({from:wallets[1].selectedAccount,to:genesis.addresses.nativeToken,method:'transfer',params:[wallets[2].selectedAccount,2n],timestamp:3,nonce:1,signature:''}).encode(),wallets[1]),secondFile=join(dir,'second.bin');await privateWrite(secondFile,pqH2VerifiedTransactionBytes(second));nodes[1].child.stdin.write('submit '+secondFile+'\n');const advanced=await height(2,nodes.slice(0,3))
  configs[3].config.minimumTip={index:anchor.index,id:anchor.id};await writeFile(configs[3].path,JSON.stringify(configs[3].config),{mode:0o600});nodes[3]=start(configs[3].path);await wait(()=>nodes[3].events.find(e=>e.type==='ready'),'restart '+nodes[3].errors);state=await height(2);assert.deepEqual(state[3].balances,advanced[0].balances);assert.equal(state[3].tip.id,advanced[0].tip.id)
  await Promise.all(nodes.map(n=>stop(n)));completed=true
 }finally{await Promise.allSettled(reservations.map(s=>new Promise(r=>s.close(r))));await Promise.allSettled([...nodes,intake].map(n=>stop(n,true)));wallets.forEach(w=>w.destroy());await rm(dir,{recursive:true,force:true})}
 assert(completed)
})
