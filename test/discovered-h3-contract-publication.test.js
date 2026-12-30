import test from 'node:test'
import assert from 'node:assert/strict'
import {randomBytes} from 'node:crypto'
import {execFileSync,spawn} from 'node:child_process'
import {createInterface} from 'node:readline'
import {once} from 'node:events'
import {mkdtemp,writeFile,rm,realpath} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join,resolve} from 'node:path'
import {pathToFileURL} from 'node:url'
import {setTimeout as delay} from 'node:timers/promises'
import Server from '@netpeer/swarm/server'
import {createPqH3Genesis,encodePqH3Genesis,validatePqH3Genesis} from '@leofcoin/lib/pq-h3-genesis'
import {encodeH3UnsignedDeployment,signH3Deployment,verifiedH3DeploymentBytes} from '@leofcoin/lib/pq-h3-transactions'

import {resolveH3WalletPackageDir} from '@leofcoin/launch-chain/h3-profile'
const override=process.env.LEOFCOIN_H3_ADMISSION_WALLET_CANDIDATE
const walletDir=await resolveH3WalletPackageDir(override??'')
test('normal H3 peers publish immutable contracts only on a separate opt-in genesis and replay after process restart',{skip:!walletDir,timeout:140000},async t=>{
 const temp=await realpath(await mkdtemp(join(tmpdir(),'h3-discovered-'))),wallets=[],children=[]
 let star
 t.after(async()=>{for(const child of children){if(child.exitCode!==null||child.signalCode!==null)continue;const done=once(child,'exit');child.kill();const timer=setTimeout(()=>child.kill('SIGKILL'),3000);await done;clearTimeout(timer)}await star?.close();wallets.forEach(x=>x.destroy());await rm(temp,{recursive:true,force:true})})
 const {PqH3Wallet}=await import(pathToFileURL(join(walletDir,'exports/pq-h3-wallet.js')).href)
 for(let i=0;i<5;i++){const seed=randomBytes(64);wallets.push(PqH3Wallet.fromSeed(seed,0));seed.fill(0)}
 const initial=wallets.slice(0,4).sort((a,b)=>a.selectedAccount<b.selectedAccount?-1:1)
 const g0=createPqH3Genesis({creator:initial[0].selectedAccount,target:'5000',initial:'5000',allocations:wallets.map(w=>({address:w.selectedAccount,amount:'1000'})),committee:initial.map(w=>w.publicKey),dexFactory:false,contractPolicy:'immutable-record:v1',validatorPolicy:{minimumStake:'100',epochBlocks:4,unbondingEpochs:2,maxCandidates:8}})
 const artifact=encodePqH3Genesis(g0),g=validatePqH3Genesis(artifact,g0.chainId),genesisFile=join(temp,'genesis.bin')
 await writeFile(genesisFile,artifact,{mode:0o600});wallets.forEach(w=>w.bindChainId(g.chainId))
 star=new Server(0);await star.ready
 const stars=['ws://127.0.0.1:'+star.address().port],configs=[]
 for(let i=0;i<5;i++){
  const w=wallets[i],password='synthetic operator password '+i,passwordFile=join(temp,i+'.password'),walletProfileFile=join(temp,i+'.wallet.json')
  await writeFile(passwordFile,password,{mode:0o600});await writeFile(walletProfileFile,JSON.stringify(await w.exportProfile(password)),{mode:0o600})
  const cfg={schema:'leofcoin:h3-discovered-validator:v1',genesisFile,expectedChainId:g.chainId,account:w.selectedAccount,walletProfileFile,passwordFile,dataRoot:join(temp,'lfc-h3-discovered-'+w.selectedAccount),stars,allowLoopback:true,minimumTip:null}
  const cfgPath=join(temp,i+'.json');await writeFile(cfgPath,JSON.stringify(cfg),{mode:0o600});configs.push(cfgPath)
 }
 const script=resolve('packages/launch-chain/exports/cli.js'),env={...process.env};delete env.LEOFCOIN_PQ_H3_WALLET_PACKAGE_DIR;if(override)env.LEOFCOIN_PQ_H3_WALLET_PACKAGE_DIR=walletDir
 for(const path of configs){const result=execFileSync(process.execPath,[script,'validator','--operator-config',path,'--initialize'],{env,encoding:'utf8',timeout:15000});assert(result.includes('"type":"initialized"'))}
 async function launch(path){
  const child=spawn(process.execPath,[script,'validator','--operator-config',path],{env,stdio:['pipe','pipe','pipe']});children.push(child);let errors='',lines=[]
  child.stderr.on('data',d=>errors=(errors+d).slice(-2000))
  const reader=createInterface({input:child.stdout});reader.on('line',line=>{try{lines.push(JSON.parse(line))}catch{}})
  const next=async(type,timeout=20000)=>{const end=Date.now()+timeout;while(Date.now()<end){const i=lines.findIndex(x=>x.type===type||x.type==='command-error');if(i>=0){const x=lines.splice(i,1)[0];if(x.type==='command-error')throw Error(x.message);return x}if(child.exitCode!==null)throw Error('operator exited '+errors);await delay(100)}throw Error('Operator response timeout '+type+' '+errors)}
  const ready=await next('ready')
  return {child,ready,call:async(cmd,type)=>{child.stdin.write(cmd+'\n');return next(type)}}
 }
 const nodes=await Promise.all(configs.slice(0,4).map(launch))
 const poll=async(predicate,label,timeout=40000)=>{const end=Date.now()+timeout;let s;do{s=await Promise.all(nodes.map(n=>n.call('status','status')));assert(s.every(x=>!x.fatal),JSON.stringify(s.map(x=>x.fatal)));if(predicate(s))return s;await delay(200)}while(Date.now()<end);assert.fail(label+': '+JSON.stringify(s.map(x=>({account:x.account,connected:x.connected,tip:x.tip,active:x.validatorActive,fatal:x.fatal}))))}
 await poll(s=>s.every(x=>x.connected.length===3&&Number(x.tip.index)>=0),'initial network')
 nodes.push(await launch(configs[4]))
 await poll(s=>s.every(x=>x.connected.length===4&&Number(x.tip.index)>=0),'new wallet discovered')
 const candidate=wallets[4],source='export default class Note {constructor(text){this.text=text}get state(){return {text:this.text}}}'
 const deployment=await signH3Deployment(g,encodeH3UnsignedDeployment({from:candidate.selectedAccount,source,constructorParameters:['certified note'],nonce:1,timestamp:Date.now()}),candidate),tx=join(temp,'deployment.bin')
 await writeFile(tx,verifiedH3DeploymentBytes(deployment),{mode:0o600})
 assert.equal((await nodes[4].call('submit '+tx,'admitted')).id,deployment.id)
 const state=await poll(s=>s.every(x=>x.contracts?.[deployment.contract.address]?.state?.text==='certified note'),'contract independently published')
 for(const s of state){assert.deepEqual(s.contracts[deployment.contract.address],deployment.contract);assert.equal(s.balances[candidate.selectedAccount],'1000');assert.equal(Object.keys(s.contracts).length,1)}
 // Stop and reopen an independent native ledger and journal (not a copied state snapshot).
 const oldPeer=nodes[4].ready.peerId,stopped=once(nodes[4].child,'exit');nodes[4].child.kill('SIGKILL');await stopped
 nodes[4]=await launch(configs[4]);assert.notEqual(nodes[4].ready.peerId,oldPeer)
 const restarted=await poll(s=>s.every(x=>x.contracts?.[deployment.contract.address]?.transactionId===deployment.id)&&s[4].connected.length===4,'immutable registry recovered')
 assert.deepEqual(restarted[4].contracts,state[4].contracts)
 for(const node of nodes)node.child.stdin.write('stop\n')
})
