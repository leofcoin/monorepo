import test from 'node:test'
import assert from 'node:assert/strict'
import {createHash,randomBytes} from 'node:crypto'
import {execFileSync,spawn} from 'node:child_process'
import {createServer} from 'node:net'
import {createInterface} from 'node:readline'
import {once} from 'node:events'
import {mkdtemp,readFile,writeFile,rm,realpath} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join,resolve} from 'node:path'
import {pathToFileURL} from 'node:url'
import {setTimeout as delay} from 'node:timers/promises'
import {createPqH3Genesis,encodePqH3Genesis,validatePqH3Genesis} from '@leofcoin/lib/pq-h3-genesis'
import {encodeH3Admission,signH3Admission,verifiedH3AdmissionBytes} from '@leofcoin/lib/pq-h3-validator-admission'
import {encodeH3UnsignedTransfer,signH3Transfer,verifiedH3TransferBytes} from '@leofcoin/lib/pq-h3-transactions'
import {prepareH3AdmissionTestnet,verifyH3PublicTestnet,resolveH3PublicValidators,ADMISSION_PLAN_SCHEMA} from '../scripts/prepare-pq-h3-testnet.js'
const walletDir=process.env.LEOFCOIN_H3_ADMISSION_WALLET_CANDIDATE,tlsDir=process.env.LEOFCOIN_H3_TLS_CANDIDATE
test('existing operator CLI: independent five-process pinned PQ TLS admission testnet',{skip:!walletDir||!tlsDir,timeout:100000},async t=>{
 const temp=await realpath(await mkdtemp(join(tmpdir(),'h3-admission-operator-'))),wallets=[],children=[]
 t.after(async()=>{for(const child of children){if(child.exitCode!==null||child.signalCode!==null)continue;const done=once(child,'exit');child.kill();const timer=setTimeout(()=>child.kill('SIGKILL'),3000);await done;clearTimeout(timer)}wallets.forEach(x=>x.destroy());await rm(temp,{recursive:true,force:true})})
 const {PqH3Wallet}=await import(pathToFileURL(join(walletDir,'exports/pq-h3-wallet.js')).href)
 for(let i=0;i<5;i++){const seed=randomBytes(64);wallets.push(PqH3Wallet.fromSeed(seed,0));seed.fill(0)}
 const initial=wallets.slice(0,4).sort((a,b)=>a.selectedAccount<b.selectedAccount?-1:1)
 const g0=createPqH3Genesis({creator:initial[0].selectedAccount,target:'5000',initial:'5000',allocations:wallets.map(w=>({address:w.selectedAccount,amount:'1000'})),committee:initial.map(w=>w.publicKey),dexFactory:false,validatorPolicy:{minimumStake:'100',epochBlocks:4,unbondingEpochs:2,maxCandidates:8}})
 const artifact=encodePqH3Genesis(g0),g=validatePqH3Genesis(artifact,g0.chainId),peers=[],ports=[]
 wallets.forEach(w=>w.bindChainId(g.chainId))
 for(let i=0;i<5;i++){
  const peerId='admission-node-'+i,key=join(temp,peerId+'.key'),cert=join(temp,peerId+'.crt')
  execFileSync(process.env.H3_OPENSSL??'openssl',['req','-x509','-newkey','ML-DSA-87','-noenc','-keyout',key,'-out',cert,'-days','1','-subj','/CN='+peerId,'-addext','subjectAltName=DNS:localhost','-addext','basicConstraints=critical,CA:FALSE','-addext','keyUsage=critical,digitalSignature'],{timeout:10000,stdio:'pipe'})
  peers.push({peerId,account:wallets[i].selectedAccount,certificate:await readFile(cert,'utf8')})
  const net=createServer();net.listen(0,'127.0.0.1');await once(net,'listening');ports.push(net.address().port);await new Promise(r=>net.close(r))
 }
 const input={schema:ADMISSION_PLAN_SCHEMA,chainId:g.chainId,genesisBase64:Buffer.from(artifact).toString('base64'),peers}
 const bundle=prepareH3AdmissionTestnet(input)
 assert.deepEqual(bundle,prepareH3AdmissionTestnet({...input,peers:[...peers].reverse()}))
 assert.deepEqual(verifyH3PublicTestnet(bundle,g.chainId,bundle.bundleSha512),bundle)
 assert.equal(resolveH3PublicValidators(bundle,g.chainId,bundle.bundleSha512).length,5)
 assert.equal(bundle.bundle.policy.publicActivation,false)
 assert.throws(()=>prepareH3AdmissionTestnet({...input,peers:peers.slice(1)}),/initial validator/)
 const changed=structuredClone(bundle);changed.bundle.policy.publicActivation=true;changed.bundleSha512=createHash('sha512').update(JSON.stringify(changed.bundle)).digest('hex')
 assert.throws(()=>verifyH3PublicTestnet(changed,g.chainId,changed.bundleSha512),/independent pin/)
 const file=join(temp,'bundle.json');await writeFile(file,JSON.stringify(bundle),{mode:0o600})
 const configs=[]
 for(let i=0;i<5;i++){
  const peerId=peers[i].peerId,password='synthetic operator password '+i,passwordFile=join(temp,peerId+'.password'),walletProfileFile=join(temp,peerId+'.wallet.json')
  await writeFile(passwordFile,password,{mode:0o600});await writeFile(walletProfileFile,JSON.stringify(await wallets[i].exportProfile(password)),{mode:0o600})
  const cfg={schema:'leofcoin:h3-controlled-validator:v1',bundleFile:file,expectedChainId:g.chainId,expectedBundleSha512:bundle.bundleSha512,peerId,walletProfileFile,passwordFile,tlsKeyFile:join(temp,peerId+'.key'),dataRoot:join(temp,'lfc-h3-testnet-'+peerId),listenPort:ports[i],peerPorts:peers.flatMap((p,j)=>i===j?[]:[{peerId:p.peerId,port:ports[j]}]),minimumTip:null}
  const cfgPath=join(temp,peerId+'.json');await writeFile(cfgPath,JSON.stringify(cfg),{mode:0o600});configs.push(cfgPath)
 }
 const script=resolve('scripts/pq-h3-testnet-validator.js'),env={...process.env,LEOFCOIN_PQ_H3_WALLET_PACKAGE_DIR:walletDir,LEOFCOIN_PQ_H3_TRANSPORT_PACKAGE_DIR:tlsDir}
 for(const path of configs){const result=execFileSync(process.execPath,[script,'init',path],{env,encoding:'utf8',timeout:15000});assert(result.includes('"type":"initialized"'))}
 async function launch(path){
  const child=spawn(process.execPath,[script,'run',path],{env,stdio:['pipe','pipe','pipe']});children.push(child);let errors='',lines=[],waiters=[]
  child.stderr.on('data',d=>errors=(errors+d).slice(-2000))
  const reader=createInterface({input:child.stdout});reader.on('line',line=>{try{const m=JSON.parse(line);lines.push(m);for(const w of waiters.splice(0))w()}catch{}})
  const next=async(type,timeout=20000)=>{const end=Date.now()+timeout;while(Date.now()<end){const i=lines.findIndex(x=>x.type===type||x.type==='command-error');if(i>=0){const x=lines.splice(i,1)[0];if(x.type==='command-error')throw Error(x.message);return x}if(child.exitCode!==null)throw Error('operator exited '+errors);await Promise.race([delay(100),new Promise(r=>waiters.push(r))])}throw Error('Operator response timeout '+type+' '+errors)}
  await next('ready')
  return {child,call:async(cmd,type)=>{child.stdin.write(cmd+'\n');return next(type)}}
 }
 const nodes=await Promise.all(configs.map(launch))
 const poll=async predicate=>{const end=Date.now()+30000;let s;do{s=await Promise.all(nodes.map(n=>n.call('status','status')));assert(s.every(x=>!x.fatal),JSON.stringify(s.map(x=>x.fatal)));if(predicate(s))return s;await delay(200)}while(Date.now()<end);assert.fail('operator consensus progress: '+JSON.stringify(s))}
 await poll(s=>s.every(x=>x.connected.length===4&&Number(x.tip.index)>=0))
 const candidate=wallets[4],bond=await signH3Admission(g,encodeH3Admission({kind:'bond',account:candidate.selectedAccount,amount:300n,nonce:1,timestamp:Date.now()}),candidate),tx=join(temp,'bond.bin')
 await writeFile(tx,verifiedH3AdmissionBytes(bond),{mode:0o600})
 assert.equal((await nodes[4].call('submit '+tx,'admitted')).id,bond.id)
 const state=await poll(s=>s.every(x=>x.membership.committee.includes(candidate.selectedAccount)))
 assert.equal(state[4].validatorActive,true);assert.equal(state[4].balances.find(b=>b.peerId===peers[4].peerId).balance,'700')
 const advance=async nonce=>{const action=await signH3Transfer(g,encodeH3UnsignedTransfer({from:wallets[0].selectedAccount,recipient:wallets[1].selectedAccount,amount:1n,nonce,timestamp:Date.now()}),wallets[0]);const path=join(temp,'progress-'+nonce+'.bin');await writeFile(path,verifiedH3TransferBytes(action),{mode:0o600});await nodes[0].call('submit '+path,'admitted')}
 await advance(1)
 const beforeCrash=await poll(s=>s.every(x=>Number(x.tip.index)>Number(state[4].tip.index)))
 const stopped=once(nodes[4].child,'exit');nodes[4].child.kill('SIGKILL');await stopped
 nodes[4]=await launch(configs[4])
 await advance(2)
 const restarted=await poll(s=>s.every(x=>Number(x.tip.index)>Number(beforeCrash[4].tip.index))&&s[4].validatorActive===true)
 assert.equal(restarted[4].balances.find(b=>b.peerId===peers[4].peerId).balance,'700')
 for(const node of nodes)node.child.stdin.write('stop\n')
})
