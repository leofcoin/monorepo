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
import {decodeRecord,encodeRecord} from '../scripts/pq-h2-certified-record.js'
import {prepareH2PublicTestnet,PLAN_SCHEMA} from '../scripts/prepare-pq-h2-testnet.js'
import {validatePqH2Genesis} from '@leofcoin/lib/pq-h2-genesis'
import {TransactionMessage} from '@leofcoin/messages'
import {signPqH2Transaction,pqH2VerifiedTransactionBytes} from '@leofcoin/lib/pq-h2-transactions'
const {PqH2Wallet}=await import(pathToFileURL(join(process.env.LEOFCOIN_PQ_H2_WALLET_PACKAGE_DIR,'exports/pq-h2-wallet.js')).href)
const script=resolve('scripts/pq-h2-testnet-validator.js'),sleep=ms=>new Promise(r=>setTimeout(r,ms))
const wait=async(f,label)=>{const end=Date.now()+90000;while(Date.now()<end){const v=await f();if(v)return v;await sleep(250)}throw Error('Timed out: '+label)}
const privateWrite=(p,x)=>writeFile(p,x,{mode:0o600,flag:'wx'})
function start(config,program=script){const child=spawn(process.execPath,[program,'run',config],{stdio:['pipe','pipe','pipe']});const n={child,events:[],errors:''};child.stderr.on('data',b=>n.errors=(n.errors+b.toString()).slice(-400));createInterface({input:child.stdout}).on('line',l=>{try{n.events.push(JSON.parse(l))}catch{}});return n}
async function status(n){const before=n.events.length;n.child.stdin.write('status\n');return wait(()=>n.events.slice(before).find(e=>e.type==='status'),'status '+n.errors)}
async function stop(n,kill=false){if(!n||n.child.exitCode!==null||n.child.signalCode!==null)return;const done=once(n.child,'exit');if(kill)n.child.kill('SIGKILL');else n.child.stdin.write('stop\n');const timer=setTimeout(()=>n.child.kill('SIGKILL'),15000);try{const [code]=await done;if(!kill)assert.equal(code,0,n.errors)}finally{clearTimeout(timer)}}

test('four controlled validators and independent read-only observer verify persistent certified restart', {timeout:300000},async()=>{
 const dir=await realpath(await mkdtemp(join(tmpdir(),'lfc-h2-controlled-'))),wallets=[],nodes=[],reservations=[];let completed=false,observer
 try{
  const validators=[],certKeys=[],ports=[],configs=[]
  for(let i=0;i<4;i++){const seed=randomBytes(64),w=PqH2Wallet.fromSeed(seed,i);seed.fill(0);wallets.push(w);const name='node-'+i,key=join(dir,name+'.key'),cert=join(dir,name+'.pem');execFileSync('openssl',['req','-x509','-newkey','ML-DSA-87','-noenc','-keyout',key,'-out',cert,'-days','1','-subj','/CN='+name,'-addext','subjectAltName=DNS:localhost','-addext','basicConstraints=critical,CA:FALSE','-addext','keyUsage=critical,digitalSignature'],{stdio:'pipe'});validators.push({peerId:name,account:w.selectedAccount,certificate:await readFile(cert,'utf8')});certKeys.push(key);const s=createServer();s.listen(0,'127.0.0.1');await once(s,'listening');reservations.push(s);ports.push(s.address().port)}
  const p=prepareH2PublicTestnet({schema:PLAN_SCHEMA,creator:validators[0].account,initial:'1000',target:'1000',allocations:validators.map(v=>({address:v.account,amount:'250'})),dexFactory:true,validators}),bundle=join(dir,'bundle.json');await privateWrite(bundle,JSON.stringify(p));const genesis=validatePqH2Genesis(Buffer.from(p.bundle.genesisBase64,'base64'),p.bundle.chainId)
  for(let i=0;i<4;i++){const w=wallets[i];w.bindChainId(genesis.chainId);const pwd=randomBytes(24).toString('hex'),passwordFile=join(dir,'password-'+i),walletProfileFile=join(dir,'wallet-'+i);await privateWrite(passwordFile,pwd);await privateWrite(walletProfileFile,JSON.stringify(await w.exportProfile(pwd)));const config={schema:'leofcoin:h2-controlled-validator:v1',bundleFile:bundle,expectedChainId:genesis.chainId,expectedBundleSha512:p.bundleSha512,peerId:'node-'+i,walletProfileFile,passwordFile,tlsKeyFile:certKeys[i],dataRoot:join(dir,'lfc-h2-testnet-node-'+i),listenPort:ports[i],peerPorts:validators.filter((_,k)=>k!==i).map(v=>({peerId:v.peerId,port:ports[Number(v.peerId.slice(-1))]})),minimumTip:null};const path=join(dir,'config-'+i);await privateWrite(path,JSON.stringify(config));configs.push({path,config});execFileSync(process.execPath,[script,'init',path],{stdio:'pipe'});assert.throws(()=>execFileSync(process.execPath,[script,'init',path],{stdio:'pipe'}))}
  // No mode may reinitialize a missing/foreign root or accept a foreign wallet.
  const bad=join(dir,'wrong-config');await privateWrite(bad,JSON.stringify({...configs[0].config,walletProfileFile:configs[1].config.walletProfileFile,passwordFile:configs[1].config.passwordFile}));assert.throws(()=>execFileSync(process.execPath,[script,'run',bad],{stdio:'pipe'}))
  await chmod(configs[0].config.passwordFile,0o644);assert.throws(()=>execFileSync(process.execPath,[script,'run',configs[0].path],{stdio:'pipe'}));await chmod(configs[0].config.passwordFile,0o600)
  const observerSocket=createServer();observerSocket.listen(0,'127.0.0.1');await once(observerSocket,'listening');reservations.push(observerSocket)
  const observerScript=resolve('scripts/pq-h2-testnet-observer.js'),observerPath=join(dir,'observer-config'),observerConfig={schema:'leofcoin:h2-controlled-observer:v1',bundleFile:bundle,expectedChainId:genesis.chainId,expectedBundleSha512:p.bundleSha512,dataRoot:join(dir,'lfc-h2-observer'),listenPort:observerSocket.address().port,minimumTip:null}
  const out=join(dir,'export');await mkdir(out,{mode:0o700});await privateWrite(observerPath,JSON.stringify(observerConfig));execFileSync(process.execPath,[observerScript,'init',observerPath],{stdio:'pipe'});assert.throws(()=>execFileSync(process.execPath,[observerScript,'init',observerPath],{stdio:'pipe'}))
  await Promise.all(reservations.splice(0).map(s=>new Promise(r=>s.close(r))))
  observer=start(observerPath,observerScript);await wait(()=>observer.events.find(e=>e.type==='ready'),'observer ready '+observer.errors)
  const command=async(n,line,type)=>{const before=n.events.length;n.child.stdin.write(line+'\n');return wait(()=>n.events.slice(before).find(e=>e.type===type||e.type==='command-error'),line+' '+n.errors)}
  const exported=async(index)=>{const e=await command(nodes[0],'export '+index+' '+out,'exported');assert.equal(e.type,'exported',e.message);return e.path}
  const ingest=async(path,type='certified')=>{const e=await command(observer,'ingest '+path,type);assert.equal(e.type,type,e.message);return e}
  const url='http://127.0.0.1:'+observerConfig.listenPort
  const http=async(path,options)=>fetch(url+path,{...options,signal:AbortSignal.timeout(10000)})

  for(const c of configs)nodes.push(start(c.path));await Promise.all(nodes.map(n=>wait(()=>n.events.find(e=>e.type==='ready'),'ready '+n.errors)))
  const height=async(target,ns=nodes)=>wait(async()=>{const s=await Promise.all(ns.map(status));if(s.every(x=>x.tip.index===String(target))){assert(s.every(x=>x.tip.id===s[0].tip.id));assert(s.every(x=>!x.fatal));for(const x of s.slice(1))assert.deepEqual(x.balances,s[0].balances);return s}return null},'height '+target)
  let state=await height(0);assert(state.every(s=>s.connected.length===3));const tx=await signPqH2Transaction(genesis,new TransactionMessage({from:wallets[0].selectedAccount,to:genesis.addresses.nativeToken,method:'transfer',params:[wallets[1].selectedAccount,4n],timestamp:2,nonce:1,signature:''}).encode(),wallets[0]),file=join(dir,'transaction.bin');await privateWrite(file,pqH2VerifiedTransactionBytes(tx));nodes[0].child.stdin.write('submit '+file+'\n');state=await height(1);const balances=Object.fromEntries(state[0].balances.map(v=>[v.peerId,v]));assert.equal(balances['node-0'].balance,'246');assert.equal(balances['node-1'].balance,'254');assert.equal(balances['node-0'].nonce,1)
  // Restart from actual durable state with independently observed minimum tip.
  const anchor=state[3].tip,firstBalances=state[0].balances;await stop(nodes[3],true)
  const second=await signPqH2Transaction(genesis,new TransactionMessage({from:wallets[1].selectedAccount,to:genesis.addresses.nativeToken,method:'transfer',params:[wallets[2].selectedAccount,2n],timestamp:3,nonce:1,signature:''}).encode(),wallets[1]),secondFile=join(dir,'second.bin');await privateWrite(secondFile,pqH2VerifiedTransactionBytes(second));nodes[1].child.stdin.write('submit '+secondFile+'\n');const advanced=await height(2,nodes.slice(0,3))
  configs[3].config.minimumTip={index:anchor.index,id:anchor.id};await writeFile(configs[3].path,JSON.stringify(configs[3].config),{mode:0o600});nodes[3]=start(configs[3].path);await wait(()=>nodes[3].events.find(e=>e.type==='ready'),'restart '+nodes[3].errors);state=await height(2);assert.deepEqual(state[3].balances,advanced[0].balances);assert.equal(state[3].tip.id,advanced[0].tip.id)
  const zero=await exported(0),one=await exported(1);assert.equal((await command(nodes[0],'export 1 '+out,'exported')).type,'command-error')
  await ingest(one,'command-error');await ingest(zero)
  const raw=await readFile(one),decoded=decodeRecord(genesis.chainId,raw)
  assert.throws(()=>decodeRecord('lfc-pq-research-h2:chain:'+'0'.repeat(128),raw));assert.throws(()=>decodeRecord(genesis.chainId,raw.subarray(0,-1)))
  const badCert=Buffer.from(decoded.input.certificate);badCert[badCert.length-1]^=1
  const corrupt=join(dir,'corrupt-record');await privateWrite(corrupt,encodeRecord(genesis.chainId,1n,{...decoded.input,certificate:badCert}));await ingest(corrupt,'command-error')
  assert.equal((await status(observer)).tip.index,'0')
  await ingest(one);await ingest(one);const observed=await status(observer);assert.deepEqual(observed.tip,anchor);assert.deepEqual(observed.balances,firstBalances)
  const get=await http('/record/1');assert.equal(get.status,200);assert.deepEqual(Buffer.from(await get.arrayBuffer()),raw)
  assert.equal((await http('/status')).status,200);assert.equal((await http('/record/2')).status,404);assert.equal((await http('/status',{method:'POST',body:'x'})).status,405);assert.equal((await http('/status?x=1')).status,404)
  await stop(observer,true)
  const two=await exported(2);observerConfig.minimumTip=observed.tip;await writeFile(observerPath,JSON.stringify(observerConfig),{mode:0o600});observer=start(observerPath,observerScript);await wait(()=>observer.events.find(e=>e.type==='ready'),'observer restart '+observer.errors)
  assert.deepEqual((await status(observer)).tip,observed.tip);await ingest(two);const finalObserver=await status(observer);assert.deepEqual(finalObserver.tip,state[0].tip);assert.deepEqual(finalObserver.balances,state[0].balances)
  await stop(observer);await Promise.all(nodes.map(n=>stop(n)));completed=true
 }finally{await Promise.allSettled(reservations.map(s=>new Promise(r=>s.close(r))));await Promise.allSettled([...nodes,observer].map(n=>stop(n,true)));wallets.forEach(w=>w.destroy());await rm(dir,{recursive:true,force:true})}
 assert(completed)
})
