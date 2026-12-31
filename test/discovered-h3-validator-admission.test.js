import test from 'node:test'
import assert from 'node:assert/strict'
import {randomBytes} from 'node:crypto'
import {execFileSync,spawn} from 'node:child_process'
import {createInterface} from 'node:readline'
import {once} from 'node:events'
import {mkdtemp,writeFile,rm,realpath,readFile} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join,resolve} from 'node:path'
import {pathToFileURL} from 'node:url'
import {setTimeout as delay} from 'node:timers/promises'
import Server from '@netpeer/swarm/server'
import {createPqH3Genesis,encodePqH3Genesis,validatePqH3Genesis} from '@leofcoin/lib/pq-h3-genesis'
import {encodeH3Admission,signH3Admission,verifiedH3AdmissionBytes} from '@leofcoin/lib/pq-h3-validator-admission'
import {encodeH3UnsignedTransfer,signH3Transfer,verifiedH3TransferBytes} from '@leofcoin/lib/pq-h3-transactions'
import {makeH3PeerProof,verifyH3PeerProof} from '../packages/node/src/pq-h3-peer/validator-auth.js'

import {resolveH3WalletPackageDir} from '@leofcoin/launch-chain/h3-profile'
const override=process.env.LEOFCOIN_H3_ADMISSION_WALLET_CANDIDATE
const walletDir=await resolveH3WalletPackageDir(override??'')
test('wallet-bound SPQ peer proof rejects replay, foreign chain, wrong endpoint, tampering and locked wallet',{skip:!walletDir},async t=>{
 const {PqH3Wallet}=await import(pathToFileURL(join(walletDir,'exports/pq-h3-wallet.js')).href)
 const w=PqH3Wallet.fromSeed(randomBytes(64),0);t.after(()=>w.destroy())
 const chain='lfc-pq-research-h3:chain:'+'11'.repeat(64),other='lfc-pq-research-h3:chain:'+'22'.repeat(64),a='pq-peer1:'+'33'.repeat(64),b='pq-peer1:'+'44'.repeat(64),c='pq-peer1:'+'55'.repeat(64),nonce=randomBytes(64)
 w.bindChainId(chain)
 const proof=await makeH3PeerProof(w,chain,a,b,nonce)
 assert.equal(verifyH3PeerProof(chain,a,b,nonce,proof),w.selectedAccount)
 for(const [scope,x,y,n] of [[chain,a,b,randomBytes(64)],[other,a,b,nonce],[chain,c,b,nonce],[chain,a,c,nonce],[chain,b,a,nonce]])assert.throws(()=>verifyH3PeerProof(scope,x,y,n,proof))
 const modified=proof.slice();modified[3000]^=1;assert.throws(()=>verifyH3PeerProof(chain,a,b,nonce,modified))
 assert.throws(()=>verifyH3PeerProof(chain,a,b,nonce,proof.subarray(1)))
 await w.lock('synthetic test password');await assert.rejects(makeH3PeerProof(w,chain,a,b,nonce))
})

test('normal H3 operator discovers new validator via existing authenticated Swarm, without preconfigured peer certificates',{skip:!walletDir,timeout:140000},async t=>{
 const temp=await realpath(await mkdtemp(join(tmpdir(),'h3-discovered-'))),wallets=[],children=[]
 let star
 t.after(async()=>{for(const child of children){if(child.exitCode!==null||child.signalCode!==null)continue;const done=once(child,'exit');child.kill();const timer=setTimeout(()=>child.kill('SIGKILL'),3000);await done;clearTimeout(timer)}await star?.close();wallets.forEach(x=>x.destroy());await rm(temp,{recursive:true,force:true})})
 const {PqH3Wallet}=await import(pathToFileURL(join(walletDir,'exports/pq-h3-wallet.js')).href)
 // Optional qualification of the exact old and new CLI packages on one real
 // isolated network. Normal CI needs only the current provider.
 const oldCli=process.env.LEOFCOIN_TEST_V9_CLI,oldDir=process.env.LEOFCOIN_TEST_V9_WALLET_PACKAGE_DIR
 assert.equal(Boolean(oldCli),Boolean(oldDir),'Supply the v9 CLI and provider together')
 let OldWallet=PqH3Wallet
 if(oldCli){
  assert.equal(JSON.parse(await readFile(join(oldDir,'package.json'),'utf8')).version,'9.0.0')
  assert.equal(JSON.parse(await readFile(join(walletDir,'package.json'),'utf8')).version,'10.2.0')
  OldWallet=(await import(pathToFileURL(join(oldDir,'exports/pq-h3-wallet.js')).href)).PqH3Wallet
 }
 for(let i=0;i<5;i++){const seed=randomBytes(64);wallets.push((i%2===1?OldWallet:PqH3Wallet).fromSeed(seed,0));seed.fill(0)}
 const initial=wallets.slice(0,4).sort((a,b)=>a.selectedAccount<b.selectedAccount?-1:1)
 const g0=createPqH3Genesis({creator:initial[0].selectedAccount,target:'5000',initial:'5000',allocations:wallets.map(w=>({address:w.selectedAccount,amount:'1000'})),committee:initial.map(w=>w.publicKey),dexFactory:false,validatorPolicy:{minimumStake:'100',epochBlocks:4,unbondingEpochs:2,maxCandidates:8}})
 const artifact=encodePqH3Genesis(g0),g=validatePqH3Genesis(artifact,g0.chainId),genesisFile=join(temp,'genesis.bin')
 await writeFile(genesisFile,artifact,{mode:0o600});wallets.forEach(w=>w.bindChainId(g.chainId))
 const publicStar=process.env.H3_DISCOVERY_PUBLIC_STAR
 if(publicStar)assert.equal(publicStar,'wss://star.leofcoin.org','explicit project Star only')
 else{star=new Server(0);await star.ready}
 const stars=[publicStar??'ws://127.0.0.1:'+star.address().port],configs=[]
 for(let i=0;i<5;i++){
  const w=wallets[i],password='synthetic operator password '+i,passwordFile=join(temp,i+'.password'),walletProfileFile=join(temp,i+'.wallet.json')
  await writeFile(passwordFile,password,{mode:0o600});await writeFile(walletProfileFile,JSON.stringify(await w.exportProfile(password)),{mode:0o600})
  const cfg={schema:'leofcoin:h3-discovered-validator:v1',genesisFile,expectedChainId:g.chainId,account:w.selectedAccount,walletProfileFile,passwordFile,dataRoot:join(temp,'lfc-h3-discovered-'+w.selectedAccount),stars,allowLoopback:!publicStar,minimumTip:null}
  const cfgPath=join(temp,i+'.json');await writeFile(cfgPath,JSON.stringify(cfg),{mode:0o600});configs.push(cfgPath)
 }
 const script=resolve('packages/launch-chain/exports/cli.js'),env={...process.env};delete env.LEOFCOIN_PQ_H3_WALLET_PACKAGE_DIR;if(override)env.LEOFCOIN_PQ_H3_WALLET_PACKAGE_DIR=walletDir
 const select=(path)=>oldCli&&configs.indexOf(path)%2===1?{script:oldCli,env:{...env,LEOFCOIN_PQ_H3_WALLET_PACKAGE_DIR:oldDir}}:{script,env}
 for(const path of configs){const selected=select(path);const result=execFileSync(process.execPath,[selected.script,'validator','--operator-config',path,'--initialize'],{env:selected.env,encoding:'utf8',timeout:15000});assert(result.includes('"type":"initialized"'))}
 async function launch(path,headless=false){
  const selected=select(path);const child=spawn(process.execPath,[selected.script,'validator','--operator-config',path,...(headless?['--no-shell']:[])],{env:selected.env,stdio:[headless?'ignore':'pipe','pipe','pipe']});children.push(child);let errors='',lines=[]
  child.stderr.on('data',d=>errors=(errors+d).slice(-2000))
  const reader=createInterface({input:child.stdout});reader.on('line',line=>{try{lines.push(JSON.parse(line))}catch{}})
  const next=async(type,timeout=20000)=>{const end=Date.now()+timeout;while(Date.now()<end){const i=lines.findIndex(x=>x.type===type||x.type==='command-error');if(i>=0){const x=lines.splice(i,1)[0];if(x.type==='command-error')throw Error(x.message);return x}if(child.exitCode!==null)throw Error('operator exited '+errors);await delay(100)}throw Error('Operator response timeout '+type+' '+errors)}
  const ready=await next('ready')
  return {child,ready,call:async(cmd,type)=>{child.stdin.write(cmd+'\n');return next(type)}}
 }
 const nodes=await Promise.all(configs.slice(0,4).map(path=>launch(path)))
 const poll=async(predicate,label,timeout=40000)=>{const end=Date.now()+timeout;let s;do{s=await Promise.all(nodes.map(n=>n.call('status','status')));assert(s.every(x=>!x.fatal),JSON.stringify(s.map(x=>x.fatal)));if(predicate(s))return s;await delay(200)}while(Date.now()<end);assert.fail(label+': '+JSON.stringify(s.map(x=>({account:x.account,connected:x.connected,tip:x.tip,active:x.validatorActive,fatal:x.fatal}))))}
 await poll(s=>s.every(x=>x.connected.length===3&&Number(x.tip.index)>=0),'initial network')
 nodes.push(await launch(configs[4]))
 await poll(s=>s.every(x=>x.connected.length===4&&Number(x.tip.index)>=0),'new wallet discovered')
 const candidate=wallets[4],bond=await signH3Admission(g,encodeH3Admission({kind:'bond',account:candidate.selectedAccount,amount:300n,nonce:1,timestamp:Date.now()}),candidate),tx=join(temp,'bond.bin')
 await writeFile(tx,verifiedH3AdmissionBytes(bond),{mode:0o600})
 assert.equal((await nodes[4].call('submit '+tx,'admitted')).id,bond.id)
 const state=await poll(s=>s.every(x=>x.membership.committee.includes(candidate.selectedAccount)),'candidate selected')
 assert.equal(state[4].validatorActive,true);assert.equal(state[4].balances[candidate.selectedAccount],'700')
 const advance=async nonce=>{const action=await signH3Transfer(g,encodeH3UnsignedTransfer({from:wallets[0].selectedAccount,recipient:wallets[1].selectedAccount,amount:1n,nonce,timestamp:Date.now()}),wallets[0]);const path=join(temp,'progress-'+nonce+'.bin');await writeFile(path,verifiedH3TransferBytes(action),{mode:0o600});await nodes[0].call('submit '+path,'admitted')}
 const oldPeer=nodes[4].ready.peerId,stopped=once(nodes[4].child,'exit');nodes[4].child.kill('SIGKILL');await stopped
 nodes[4]=await launch(configs[4]);assert.notEqual(nodes[4].ready.peerId,oldPeer)
 await poll(s=>s.every(x=>x.connected.length===4),'joined validator reconnected');await advance(1)
 const restarted=await poll(s=>s.every(x=>Number(x.tip.index)>Number(state[4].tip.index))&&s[4].validatorActive===true&&s[4].connected.length===4,'new peer identity reauthenticated after restart')
 assert.equal(restarted[4].balances[candidate.selectedAccount],'700')
 // The server launcher must stay alive with stdin closed (PM2/systemd).
 const previous=nodes[4];const exited=once(previous.child,'exit');previous.child.stdin.write('stop\n');await exited
 nodes[4]=await launch(configs[4],true)
 await advance(2)
 const deadline=Date.now()+30000
 let headlessStatus
 while(Date.now()<deadline){
  headlessStatus=await Promise.all(nodes.slice(0,4).map(n=>n.call('status','status')))
  if(headlessStatus.every(x=>x.connected.includes(candidate.selectedAccount)&&Number(x.tip.index)>Number(restarted[4].tip.index)))break
  assert.equal(nodes[4].child.exitCode,null);await delay(200)
 }
 assert(headlessStatus.every(x=>x.connected.includes(candidate.selectedAccount)&&Number(x.tip.index)>Number(restarted[4].tip.index)))
 const clean=once(nodes[4].child,'exit');nodes[4].child.kill('SIGTERM');assert.equal((await clean)[0],0)
 for(const node of nodes.slice(0,4))node.child.stdin.write('stop\n')
})
