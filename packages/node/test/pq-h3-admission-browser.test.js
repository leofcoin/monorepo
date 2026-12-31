import test from 'node:test'
import assert from 'node:assert/strict'
import {spawn,fork} from 'node:child_process'
import {once} from 'node:events'
import {createServer} from 'node:http'
import {createHash} from 'node:crypto'
import {mkdtemp,readFile,writeFile,rm,realpath,readdir} from 'node:fs/promises'
import {join,extname} from 'node:path'
import {tmpdir} from 'node:os'
import {fileURLToPath,pathToFileURL} from 'node:url'
import Server from '@netpeer/swarm/server'
import {createPqH3Genesis,encodePqH3Genesis,validatePqH3Genesis} from '@leofcoin/lib/pq-h3-genesis'
import {verifiedH3TransactionBytes,verifyH3Transaction} from '@leofcoin/lib/pq-h3-transactions'
import {encodeH3LedgerRecord} from '@leofcoin/chain/pq-h3-ledger'
import * as C from '@leofcoin/lib/pq-h3-consensus'
import * as A from '@leofcoin/lib/pq-h3-validator-admission'
const sleep=ms=>new Promise(r=>setTimeout(r,ms))
async function until(fn,label,ms=25000){const end=Date.now()+ms;while(Date.now()<end){try{const v=await fn();if(v)return v}catch{}await sleep(100)}throw Error('Timed out: '+label)}
const dir=process.env.LEOFCOIN_H3_ADMISSION_WALLET_CANDIDATE
test('normal browser Validator page signs real admission against separately pinned testnet, then displays certified stake and selection',{skip:!dir||!process.env.CHROME_BIN||process.env.H3_ADMISSION_BROWSER_TEST!=='1',timeout:210000},async t=>{
 const tmp=await realpath(await mkdtemp(join(tmpdir(),'h3-admission-ui-'))),wallets=[]
 let star,child,chrome,server,ws
 t.after(async()=>{ws?.close();chrome?.kill('SIGTERM');if(child&&child.exitCode===null){const p=once(child,'exit');child.kill();await p}server?.closeAllConnections();if(server)await new Promise(r=>server.close(r));await star?.close();wallets.forEach(w=>w.destroy());await sleep(300);await rm(tmp,{recursive:true,force:true})})
 const {PqH3Wallet}=await import(pathToFileURL(join(dir,'exports/pq-h3-wallet.js')).href)
 for(let i=0;i<5;i++)wallets.push(PqH3Wallet.fromSeed(createHash('sha512').update('synthetic-h3-admission-ui-'+i).digest(),0))
 const candidate=wallets[4],committee=wallets.slice(0,4).sort((a,b)=>a.selectedAccount<b.selectedAccount?-1:1),creator=committee[0]
 const built=createPqH3Genesis({creator:creator.selectedAccount,target:'5000',initial:'5000',allocations:wallets.map(w=>({address:w.selectedAccount,amount:'1000'})),committee:committee.map(w=>w.publicKey),dexFactory:false,validatorPolicy:{minimumStake:'100',epochBlocks:2,unbondingEpochs:2,maxCandidates:8}})
 const artifact=encodePqH3Genesis(built),genesis=validatePqH3Genesis(artifact,built.chainId)
 wallets.forEach(w=>w.bindChainId(genesis.chainId))
 const password='synthetic local validator browser password',profile=await candidate.exportProfile(password)
 const B=b=>Buffer.from(b).toString('base64')
 let membership=A.initializeH3Membership(genesis),parent=null
 const record=async(txs=[])=>{
  const index=(parent?.block.index??-1n)+1n,round=0n,context=A.h3MembershipRoster(genesis,membership,index),producer=wallets.find(w=>w.selectedAccount===C.h3DesignatedProposer(context,index,round))
  const block=await C.signH3Block(context,C.encodeH3UnsignedBlock(context,{index,previousHash:parent?.block.id??'0x0',timestamp:Math.max((parent?.block.timestamp??0)+1,...txs.map(x=>x.timestamp)),producer:producer.selectedAccount,transactionIds:txs.map(x=>x.id)}),parent,txs,producer)
  const scope={index,round,blockId:block.id},votes=await Promise.all(context.committee.slice(0,3).map(async account=>C.h3VoteBytes(await C.signH3Vote(context,'precommit',C.encodeH3UnsignedVote(context,'precommit',scope,account),scope,wallets.find(w=>w.selectedAccount===account)))))
  const cert=C.createH3Certificate(context,block,round,votes),raw=encodeH3LedgerRecord(genesis,{block:C.h3BlockBytes(block),round,certificate:C.h3CertificateBytes(cert),transactions:txs.map(verifiedH3TransactionBytes)})
  for(const tx of txs)if(tx.method==='validator-admission')membership=A.applyH3Admission(genesis,membership,tx,1000n).membership
  membership=A.advanceH3Membership(genesis,membership,index);parent=cert;return raw
 }
 const zero=await record()
 star=new Server(0);await star.ready
 const starPort=star.address().port,starURL='ws://127.0.0.1:'+starPort,file=join(tmp,'peer.json'),fixtureProfile=join(tmp,'profile.json')
 await writeFile(file,JSON.stringify({genesisBytes:B(artifact),chainId:genesis.chainId,records:[B(zero)]}))
 await writeFile(fixtureProfile,JSON.stringify({genesisBase64:B(artifact),chainId:genesis.chainId,star:starURL}))
 // Never leave an isolated fixture compiled at the normal www output path.
 t.after(async()=>{
  const restore=spawn('npm',['run','build'],{cwd:fileURLToPath(new URL('../',import.meta.url)),env:{...process.env,H3_ADMISSION_BROWSER_TEST:'0',H3_ADMISSION_FIXTURE_PROFILE:'',LEOFCOIN_PQ_H3_WALLET_PACKAGE_DIR:dir},stdio:'ignore'})
  const [restored]=await once(restore,'exit');assert.equal(restored,0,'restore standard pinned browser build')
 })

 const build=spawn('npm',['run','build'],{cwd:fileURLToPath(new URL('../',import.meta.url)),env:{...process.env,H3_ADMISSION_FIXTURE_PROFILE:fixtureProfile,LEOFCOIN_PQ_H3_WALLET_PACKAGE_DIR:dir},stdio:['ignore','pipe','pipe']})
 let buildOutput='';for(const stream of [build.stdout,build.stderr])stream.on('data',d=>buildOutput=(buildOutput+d).slice(-6000))
 const [code]=await once(build,'exit');assert.equal(code,0,buildOutput)
 child=fork(new URL('../scripts/fixtures/pq-h3-peer-child.mjs',import.meta.url),[],{env:{...process.env,H3_PEER_FIXTURE:file,H3_PEER_STAR:starURL,H3_PEER_SEED:'1'},stdio:['ignore','pipe','pipe','ipc']})
 child.stdout.resume();let childErrors='';child.stderr.on('data',d=>childErrors=(childErrors+d).slice(-2000))
 let seq=0,pending=new Map()
 await new Promise((r,j)=>{child.on('message',m=>{if(m.ready)r(m.peerId);else if(pending.has(m.id)){const p=pending.get(m.id);pending.delete(m.id);m.error?p.reject(Error(m.error)):p.resolve(m.result)}});child.on('exit',c=>{j(Error('peer exited '+c+' '+childErrors));for(const p of pending.values())p.reject(Error('peer exited'))})})
 const command=(op,args={})=>new Promise((resolve,reject)=>{const id=++seq;pending.set(id,{resolve,reject});child.send({id,op,...args})})
 const root=await realpath(fileURLToPath(new URL('../www/',import.meta.url))),files=new Map(),types={'.html':'text/html','.js':'text/javascript','.css':'text/css','.json':'application/json','.svg':'image/svg+xml','.png':'image/png','.ttf':'font/ttf','.woff2':'font/woff2'}
 async function load(d,prefix=''){for(const e of await readdir(d,{withFileTypes:true})){const k=prefix+'/'+e.name;if(e.isDirectory())await load(join(d,e.name),k);else if(e.isFile()&&types[extname(e.name)])files.set(k,{bytes:await readFile(join(d,e.name)),type:types[extname(e.name)]})}}
 await load(root)
 server=createServer((req,res)=>{const f=req.method==='GET'?files.get(req.url==='/'?'/index.html':req.url):undefined;if(!f)return res.writeHead(404).end();res.writeHead(200,{'Content-Type':f.type,'Cache-Control':'no-store'});res.end(f.bytes)}).listen(0,'127.0.0.1')
 await once(server,'listening')
 const origin='http://127.0.0.1:'+server.address().port
 chrome=spawn(process.env.CHROME_BIN,['--headless','--no-sandbox','--disable-dev-shm-usage','--no-first-run','--disable-background-networking','--remote-debugging-port=0','--user-data-dir='+join(tmp,'chrome'),'about:blank'],{stdio:'ignore'})
 const port=await until(async()=>Number((await readFile(join(tmp,'chrome','DevToolsActivePort'),'utf8')).split('\n')[0]),'Chrome startup')
 const target=await (await fetch('http://127.0.0.1:'+port+'/json/new?'+encodeURIComponent(origin),{method:'PUT'})).json()
 ws=new WebSocket(target.webSocketDebuggerUrl);await new Promise((r,j)=>{ws.addEventListener('open',r,{once:true});ws.addEventListener('error',j,{once:true})})
 let id=0;const calls=new Map(),errors=[]
 const call=(method,params={})=>new Promise((r,j)=>{const n=++id;calls.set(n,[r,j]);ws.send(JSON.stringify({id:n,method,params}))})
 ws.addEventListener('message',e=>{const m=JSON.parse(e.data);if(m.id&&calls.has(m.id)){const [r,j]=calls.get(m.id);calls.delete(m.id);m.error?j(Error(m.error.message)):r(m.result)}else if(m.method==='Runtime.exceptionThrown')errors.push(m.params.exceptionDetails.exception?.description??m.params.exceptionDetails.text);else if(m.method==='Page.javascriptDialogOpening')void call('Page.handleJavaScriptDialog',{accept:true})})
 await call('Runtime.enable');await call('Page.enable')
 const js=async expression=>{const r=await call('Runtime.evaluate',{expression,awaitPromise:true,returnByValue:true});if(r.exceptionDetails)throw Error(r.exceptionDetails.exception?.description??r.exceptionDetails.text);return r.result.value}
 const app="document.querySelector('app-shell')",login=app+".shadowRoot.querySelector('login-screen')",view=app+".shadowRoot.querySelector('validator-view')"
 try{
  await until(()=>js("globalThis.chain?.h3&&chain.state.sync==='synced'&&chain.lastBlockHeight>=0"),'actual browser replica sync')
  assert.equal(await js("(async()=>String(await chain.balanceOf("+JSON.stringify(candidate.selectedAccount)+")))()"),'1000')
  await until(()=>js(login+"?.shadowRoot?.querySelector('[data-route-action=import]')!=null"),'wallet import')
  await js("(()=>{const l="+login+";l.shadowRoot.querySelector('.wallet-password').value="+JSON.stringify(password)+";l.shadowRoot.querySelector('[data-route-action=import]').click();return true})()")
  await until(()=>js(login+".shadowRoot.querySelector('[data-route=import] .wallet-import-backup')!=null"),'wallet import field')
  await sleep(500)
  await js("(()=>{const l="+login+";const q=l.shadowRoot.querySelector('[data-route=import]');q.querySelector('.wallet-import-backup').value="+JSON.stringify(JSON.stringify(profile))+";q.querySelector('.wallet-import-confirm').click();return true})()")
  await until(()=>js(app+".wallet?.selectedAccount==="+JSON.stringify(candidate.selectedAccount)),'real candidate wallet imported')
  await js("(()=>{const l="+login+";if(l){l.mnemonicShowed=true;l.passwordShowed=true;l.dispatchEvent(new CustomEvent('login-dismiss',{bubbles:true,composed:true}))}location.hash='#!/validator';return true})()")
  await until(()=>js(view+"?.shadowRoot?.querySelector('#stake')!=null"),'normal validator view')
  assert.equal(await js(view+".h3Status.enabled"),true)
  await js("(()=>{const v="+view+";v.stakeInput='300';Array.from(v.shadowRoot.querySelectorAll('button')).find(b=>b.textContent.includes('Lock stake and register')).click();return true})()")
  const queued=await until(async()=>{const q=await command('queue');return q.length?q[0]:null},'browser-signed transaction arrives over SPQ')
  const raw=Buffer.from(await command('take',{tx:queued.id}),'base64'),bond=verifyH3Transaction(genesis,raw)
  assert.equal(bond.kind,'bond');assert.equal(bond.from,candidate.selectedAccount);assert.equal(bond.amount,300n)
  await command('append',{bytes:B(await record([bond]))})
  await until(()=>js(view+".h3Status?.active===true"),'certified active stake shown',35000)
  assert.equal(await js(view+".h3Status.stake.toString()"),'300')
  assert.equal(await js("(async()=>String(await chain.balanceOf("+JSON.stringify(candidate.selectedAccount)+")))()"),'700')
  await js("(()=>{const v="+view+";Array.from(v.shadowRoot.querySelectorAll('button')).find(b=>b.textContent.includes('Request exit')).click();return true})()")
  const exitQueued=await until(async()=>{const q=await command('queue');return q.length?q[0]:null},'browser-signed exit')
  const exit=verifyH3Transaction(genesis,Buffer.from(await command('take',{tx:exitQueued.id}),'base64'))
  assert.equal(exit.kind,'exit');assert.equal(exit.nonce,2)
  await command('append',{bytes:B(await record([exit]))})
  await command('append',{bytes:B(await record())})
  await until(()=>js(view+".h3Status?.exitRequested===true"),'exit confirmed')
  assert.equal(await js(view+".h3Status.claimable"),false)
  // A block-loaded event must never expose a newer height with the previous
  // certified membership snapshot. Capture both inside the event callback;
  // the old implementation deterministically reads stale membership before
  // awaiting snapshotH3, even if a later manual refresh happens to succeed.
  await js(`(()=>{globalThis.claimProjection=[];pubsub.subscribe('block-loaded',b=>{if(Number(b.index)>=7){const height=chain.lastBlockHeight;chain.validatorStatus(globalThis.peernet.selectedAccount).then(s=>claimProjection.push({height,epoch:String(s.epoch),claimable:s.claimable}),e=>claimProjection.push({height,error:e.message}))}});return true})()`)
  for(let i=4;i<8;i++)await command('append',{bytes:B(await record())})
  await until(()=>js("globalThis.chain.lastBlockHeight>=7"),'browser verifies unbonding epochs')
  await until(()=>js('claimProjection.length>0'),'certified block event projection');assert.deepEqual(await js('claimProjection[0]'),{height:7,epoch:'4',claimable:true},'block height and certified membership must become visible atomically')
  await until(()=>js(view+".h3Status?.claimable===true"),'claim automatically enabled after certified delay')
  await js("(()=>{const v="+view+";Array.from(v.shadowRoot.querySelectorAll('button')).find(b=>b.textContent.includes('Claim unlocked stake')).click();return true})()")
  const claimQueued=await until(async()=>{const q=await command('queue');return q.length?q[0]:null},'browser-signed claim')
  const claim=verifyH3Transaction(genesis,Buffer.from(await command('take',{tx:claimQueued.id}),'base64'))
  assert.equal(claim.kind,'claim');assert.equal(claim.nonce,3)
  await command('append',{bytes:B(await record([claim]))})
  await until(()=>js(view+".h3Status?.stake===0n"),'certified claim shown')
  assert.equal(await js("(async()=>String(await chain.balanceOf("+JSON.stringify(candidate.selectedAccount)+")))()"),'1000')
  const beforeHeight=await js('chain.lastBlockHeight'),peerId=await js('globalThis.peernet?.peerId')
  await star.close();await sleep(6000);star=new Server(starPort);await star.ready
  await command('append',{bytes:B(await record())})
  await until(()=>js("chain.state.sync==='synced'&&chain.lastBlockHeight>"+beforeHeight),'normal still-open browser automatically re-discovers peer and executes next certified block',75000)
  assert.equal(await js('globalThis.peernet?.peerId'),peerId)
  assert.equal(await js("(async()=>String(await chain.balanceOf("+JSON.stringify(candidate.selectedAccount)+")))()"),'1000')
  // Reopen the real persisted IndexedDB prefix. Capture the ordinary shell's
  // replay presentation at its publication boundary without slowing or faking
  // storage or authentication. No certified chain is exposed during replay.
  const cachedHeight=await js('chain.lastBlockHeight')
  await call('Page.addScriptToEvaluateOnNewDocument',{source:`(()=>{globalThis.replayEvents=[];let bus;Object.defineProperty(globalThis,'pubsub',{configurable:true,get:()=>bus,set:value=>{bus=value;const publish=value.publish;value.publish=function(event,data,...rest){const result=publish.call(this,event,data,...rest);if(event==='node:local-replay'&&data)globalThis.replayEvents.push({verified:data.verified,total:data.total,peers:data.peers.length,chain:!!globalThis.chain?.h3,ready:!!document.querySelector('app-shell')?.nodeStatus?.ready});return result}}})})()`})
  await call('Page.reload',{ignoreCache:true})
  await until(()=>js("Array.isArray(globalThis.replayEvents)&&globalThis.chain?.h3&&chain.state.sync==='synced'&&chain.lastBlockHeight>="+cachedHeight),'cached browser restart independently verifies all records')
  const replay=await js('globalThis.replayEvents')
  console.log('Cached replay trace',cachedHeight,replay)
  assert(replay.some(event=>event.total===cachedHeight+1&&event.verified===0),'cached replay start count is actual durable rows')
  assert(replay.some(event=>event.total===cachedHeight+1&&event.verified===cachedHeight+1),'cached replay reaches verified row count')
  assert(replay.every(event=>!event.chain&&!event.ready),'no partial replay state is published as a ready or usable chain')

 }catch(e){console.error(errors.slice(-8));console.error(await js("({state:globalThis.chain?.state,login:"+login+"?.loginError,app:"+app+"?.nodeStartError,view:"+view+"?.shadowRoot?.innerText})").catch(()=>({})));throw e}
})
