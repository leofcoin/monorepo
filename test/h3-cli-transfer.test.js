import test from 'node:test'
import assert from 'node:assert/strict'
import {randomBytes} from 'node:crypto'
import {execFile,spawn} from 'node:child_process'
import {promisify} from 'node:util'
import {once} from 'node:events'
import {mkdtemp,writeFile,mkdir,readFile,rm,realpath,readdir,stat} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join,resolve} from 'node:path'
import {pathToFileURL} from 'node:url'
import {setTimeout as delay} from 'node:timers/promises'
import Server from '@netpeer/swarm/server'
import {createPqH3Genesis,encodePqH3Genesis,validatePqH3Genesis} from '@leofcoin/lib/pq-h3-genesis'
import {verifyH3Transfer} from '@leofcoin/lib/pq-h3-transactions'
import {resolveH3WalletPackageDir} from '@leofcoin/launch-chain/h3-profile'

const cli=resolve('packages/launch-chain/exports/cli.js'),run=promisify(execFile)
const provider=await resolveH3WalletPackageDir('')
const {PqH3Wallet}=await import(pathToFileURL(join(provider,'exports/pq-h3-wallet.js')).href)
test('native transfer submits only durable signed bytes, survives interruption, reports certified finality without duplicate spend', {timeout:220000},async t=>{
 const temp=await realpath(await mkdtemp(join(tmpdir(),'h3-cli-send-'))),wallets=[],children=[]
 let star
 t.after(async()=>{for(const child of children){if(child.exitCode!==null||child.signalCode!==null)continue;const done=once(child,'exit');child.kill();const timer=setTimeout(()=>child.kill('SIGKILL'),3000);await done;clearTimeout(timer)}await star?.close();wallets.forEach(w=>w.destroy());await rm(temp,{recursive:true,force:true})})
 for(let i=0;i<6;i++){const seed=randomBytes(64);wallets.push(PqH3Wallet.fromSeed(seed));seed.fill(0)}
 const committee=wallets.slice(0,4).sort((a,b)=>a.selectedAccount<b.selectedAccount?-1:1)
 const g=createPqH3Genesis({creator:committee[0].selectedAccount,target:'6000',initial:'6000',allocations:wallets.map(w=>({address:w.selectedAccount,amount:'1000'})),committee:committee.map(w=>w.publicKey),dexFactory:false,validatorPolicy:{minimumStake:'100',epochBlocks:4,unbondingEpochs:2,maxCandidates:8}})
 const genesis=join(temp,'genesis.bin');await writeFile(genesis,encodePqH3Genesis(g),{mode:0o600});wallets.forEach(w=>w.bindChainId(g.chainId))
 star=new Server(0);await star.ready
 const starPort=star.address().port,stars=['ws://127.0.0.1:'+starPort],env={...process.env}
 delete env.LEOFCOIN_NETWORK;delete env.LEOFCOIN_PQ_H3_WALLET_PACKAGE_DIR
 const flags=['--network','leofcoin:pq-research-h3','--chain-id',g.chainId,'--genesis',genesis,'--experimental-pq-network','--star',stars[0]]
 const invoke=(args)=>run(process.execPath,[cli,...args],{env,timeout:85000})
 const password='synthetic tester transfer password'
 for(let i=0;i<4;i++){
  const w=committee[i],passwordFile=join(temp,i+'.password'),walletProfileFile=join(temp,i+'.wallet.json')
  await writeFile(passwordFile,password,{mode:0o600});await writeFile(walletProfileFile,JSON.stringify(await w.exportProfile(password)),{mode:0o600})
  const cfg={schema:'leofcoin:h3-discovered-validator:v1',genesisFile:genesis,expectedChainId:g.chainId,account:w.selectedAccount,walletProfileFile,passwordFile,dataRoot:join(temp,'lfc-h3-discovered-'+w.selectedAccount),stars,allowLoopback:true,minimumTip:null}
  const cfgPath=join(temp,i+'.json');await writeFile(cfgPath,JSON.stringify(cfg),{mode:0o600})
  await invoke(['validator','--operator-config',cfgPath,'--initialize'])
  const child=spawn(process.execPath,[cli,'validator','--operator-config',cfgPath,'--no-shell'],{env,stdio:['ignore','pipe','pipe']});children.push(child)
  let stdout='',stderr=''
  child.stdout.on('data',d=>stdout+=d)
  child.stderr.on('data',d=>stderr=(stderr+d).slice(-2000))
  const deadline=Date.now()+15000
  while(!stdout.includes('"type":"ready"')&&Date.now()<deadline){if(child.exitCode!==null)throw Error(stderr);await delay(100)}
  assert.match(stdout,/"type":"ready"/)
 }
 const sender=wallets[4],recipient=wallets[5],root=join(temp,'sender')
 await mkdir(root,{mode:0o700});await writeFile(join(root,'.h3-wallet-password'),password,{mode:0o600})
 await writeFile(join(root,'h3-wallet.json'),JSON.stringify(await sender.exportProfile(password)),{mode:0o600})
 const args=['transfer',recipient.selectedAccount,'7','--root',root,...flags]
 await assert.rejects(invoke(['transfer',recipient.selectedAccount,'1001','--root',root,...flags]),/Insufficient certified H3 balance/)
 assert.deepEqual(await readdir(join(root,'h3-transfers')),[])
 const first=spawn(process.execPath,[cli,...args],{env,stdio:['ignore','pipe','pipe']});children.push(first)
 let text='',error=''
 first.stdout.on('data',d=>{text+=d;if(text.includes('pending:'))first.kill('SIGKILL')})
 first.stderr.on('data',d=>error+=d)
 await once(first,'exit')
 assert.match(text,/pending:/,error)
 const cache=join(root,'certified',g.chainId.slice(-128)),saved=(await readdir(cache)).filter(n=>n.endsWith('.bin')).sort()
 assert(saved.length>0,'interrupted transfer preserves chain-scoped certified history')
 const cached=await readFile(join(cache,saved[0])),inode=(await stat(join(cache,saved[0]))).ino
 const outbox=join(root,'h3-transfers'),file=join(outbox,'1.signed'),written=await readFile(file,'utf8')
 assert.equal((await stat(file)).mode&0o077,0)
 const tx=verifyH3Transfer(validatePqH3Genesis(encodePqH3Genesis(g),g.chainId),Buffer.from(written,'base64'));assert.equal(tx.amount,7n);assert.equal(tx.from,sender.selectedAccount)
 // The caller was interrupted before the first peer submit; even if it
 // raced to certification, the retry remains exact and cannot pay twice.
 const pendingBalance=await invoke(['balance',recipient.selectedAccount,'--root',root,...flags])
 if(pendingBalance.stdout.includes('balance: 1000 base units')){
  await assert.rejects(invoke(['transfer',recipient.selectedAccount,'8','--root',root,...flags]),/unresolved signed H3 transfer/i)
  await assert.rejects(invoke([...args,'--new-transfer']),/unresolved signed H3 transfer/i)
 }
 const damaged=Buffer.from(written,'base64');damaged[damaged.length-1]^=1
 await writeFile(file,damaged.toString('base64'))
 await assert.rejects(invoke(args),/Invalid H3 signature/)
 await writeFile(file,written)
 const retry=await invoke(args);assert(retry.stdout.includes('finalized: '+tx.id),retry.stdout)
 assert.equal(await readFile(file,'utf8'),written)
 assert.equal((await stat(join(cache,saved[0]))).ino,inode)
 assert.deepEqual(await readFile(join(cache,saved[0])),cached)
 const duplicate=await invoke(args);assert(duplicate.stdout.includes('finalized: '+tx.id));assert.deepEqual(await readdir(outbox),['1.signed'])
 const balance=await invoke(['balance',recipient.selectedAccount,'--root',root,...flags]);assert.match(balance.stdout,/balance: 1007 base units/)
 const beforeRestart=await invoke(['status','--root',root,...flags]);const before=Number(beforeRestart.stdout.match(/verified height: (\d+)/)?.[1]);assert(Number.isSafeInteger(before))
 const validatorPids=children.slice(0,4).map(child=>child.pid)
 // Same four real validator processes must restore their authenticated quorum
 // after the discovery relay itself restarts; preserve the signed outbox.
 await star.close();await delay(6000);star=new Server(starPort);await star.ready
 // The next actual transfer, not a stream of empty blocks, must wake the
 // recovered committee. The signed transaction itself triggers immediate work.
 const assertUnrestartedValidators=()=>{
  assert.deepEqual(children.slice(0,4).map(child=>child.pid),validatorPids)
  assert(children.slice(0,4).every(child=>child.exitCode===null&&child.signalCode===null),'all four original validators must still be alive')
 }
 assertUnrestartedValidators()
 const repeat=await invoke([...args,'--new-transfer']);assert.match(repeat.stdout,/finalized:/);assert(!repeat.stdout.includes('finalized: '+tx.id))
 assert(Number(repeat.stdout.match(/certified height: (\d+)/)?.[1])>before,'four unrestarted validators advance on the next transfer')
 assertUnrestartedValidators()
 assert.deepEqual((await readdir(outbox)).sort(),['1.signed','2.signed'])
 const final=await invoke(['balance',recipient.selectedAccount,'--root',root,...flags]);assert.match(final.stdout,/balance: 1014 base units/)
})
