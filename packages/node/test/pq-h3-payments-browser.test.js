import test from 'node:test'
import assert from 'node:assert/strict'
import {spawn,fork} from 'node:child_process'
import {once} from 'node:events'
import {createServer} from 'node:http'
import {createHash,randomUUID} from 'node:crypto'
import {mkdtemp,readFile,writeFile,rm,realpath,readdir} from 'node:fs/promises'
import {join,extname} from 'node:path'
import {tmpdir} from 'node:os'
import {fileURLToPath} from 'node:url'
import Server from '@netpeer/swarm/server'
import {PqH3Wallet} from '@leofcoin/multi-wallet/pq-h3'
import {createPqH3Genesis,encodePqH3Genesis,validatePqH3Genesis} from '@leofcoin/lib/pq-h3-genesis'
import {verifiedH3TransactionBytes,verifyH3Transaction} from '@leofcoin/lib/pq-h3-transactions'
import {verifyH3PaymentState} from '@leofcoin/lib/pq-h3-payment-channels'
import {encodeH3LedgerRecord} from '@leofcoin/chain/pq-h3-ledger'
import * as C from '@leofcoin/lib/pq-h3-consensus'
import * as A from '@leofcoin/lib/pq-h3-validator-admission'
const sleep=ms=>new Promise(r=>setTimeout(r,ms))
async function until(fn,label,ms=30000){const end=Date.now()+ms;while(Date.now()<end){try{const v=await fn();if(v)return v}catch{}await sleep(100)}throw Error('Timed out: '+label)}
const B=b=>Buffer.from(b).toString('base64'),cwd=fileURLToPath(new URL('../',import.meta.url))
const build=async(env)=>{const child=spawn('npm',['run','build'],{cwd,env:{...process.env,...env},stdio:['ignore','pipe','pipe']});let out='';for(const stream of [child.stdout,child.stderr])stream.on('data',d=>out=(out+d).slice(-6000));const [code]=await once(child,'exit');assert.equal(code,0,out)}
test('real browser controller verifies isolated PQ quorum, certified payments and independent wallet receipts',{skip:process.env.H3_PAYMENT_BROWSER_TEST!=='1'||!process.env.CHROME_BIN,timeout:240000},async t=>{
 const tmp=await realpath(await mkdtemp(join(tmpdir(),'h3-payments-ui-'))),wallets=[],children=[],browsers=[],queue=new Map()
 let star,server,fixtureBuilt=false
 t.after(async()=>{
  for(const {chrome,ws} of browsers){ws?.close();chrome?.kill('SIGTERM')}
  for(const child of children){if(child.exitCode===null){const p=once(child,'exit');child.kill();await p}}
  server?.closeAllConnections();if(server)await new Promise(r=>server.close(r));await star?.close();wallets.forEach(w=>w.destroy())
  if(fixtureBuilt)await build({H3_ADMISSION_BROWSER_TEST:'0',H3_ADMISSION_FIXTURE_PROFILE:''})
  await sleep(300);await rm(tmp,{recursive:true,force:true})
 })
 for(let i=0;i<6;i++)wallets.push(PqH3Wallet.fromSeed(createHash('sha512').update('synthetic-h3-payment-ui-'+i).digest(),0))
 const [payer,merchant]=wallets.slice(4),committee=wallets.slice(0,4).sort((a,b)=>a.selectedAccount<b.selectedAccount?-1:1)
 const built=createPqH3Genesis({creator:committee[0].selectedAccount,target:'6000',initial:'6000',allocations:wallets.map(w=>({address:w.selectedAccount,amount:'1000'})),committee:committee.map(w=>w.publicKey),dexFactory:false,paymentPolicy:'native-payments:v1',validatorPolicy:{minimumStake:'100',epochBlocks:100,unbondingEpochs:2,maxCandidates:8}})
 const artifact=encodePqH3Genesis(built),genesis=validatePqH3Genesis(artifact,built.chainId)
 wallets.forEach(w=>w.bindChainId(genesis.chainId))
 const password='synthetic local payments browser password'
 let membership=A.initializeH3Membership(genesis),parent=null
 const record=async(txs=[])=>{
  const index=(parent?.block.index??-1n)+1n,round=0n,context=A.h3MembershipRoster(genesis,membership,index),producer=wallets.find(w=>w.selectedAccount===C.h3DesignatedProposer(context,index,round))
  const block=await C.signH3Block(context,C.encodeH3UnsignedBlock(context,{index,previousHash:parent?.block.id??'0x0',timestamp:Math.max(Date.now(),(parent?.block.timestamp??0)+1,...txs.map(x=>x.timestamp)),producer:producer.selectedAccount,transactionIds:txs.map(x=>x.id)}),parent,txs,producer)
  const scope={index,round,blockId:block.id},votes=await Promise.all(context.committee.slice(0,3).map(async account=>C.h3VoteBytes(await C.signH3Vote(context,'precommit',C.encodeH3UnsignedVote(context,'precommit',scope,account),scope,wallets.find(w=>w.selectedAccount===account)))))
  const cert=C.createH3Certificate(context,block,round,votes),raw=encodeH3LedgerRecord(genesis,{block:C.h3BlockBytes(block),round,certificate:C.h3CertificateBytes(cert),transactions:txs.map(verifiedH3TransactionBytes)})
  membership=A.advanceH3Membership(genesis,membership,index);parent=cert;return raw
 }
 const records=[await record(),await record(),await record()]
 star=new Server(0);await star.ready
 const starURL='ws://127.0.0.1:'+star.address().port,file=join(tmp,'peer.json'),fixtureProfile=join(tmp,'profile.json')
 await writeFile(file,JSON.stringify({genesisBytes:B(artifact),chainId:genesis.chainId,records:records.map(B)}))
 await writeFile(fixtureProfile,JSON.stringify({genesisBase64:B(artifact),chainId:genesis.chainId,star:starURL}))
 fixtureBuilt=true;await build({H3_ADMISSION_BROWSER_TEST:'1',H3_ADMISSION_FIXTURE_PROFILE:fixtureProfile})
 const commands=[]
 for(let i=0;i<4;i++){
  const child=fork(new URL('../test-support/payment-validator-peer.mjs',import.meta.url),[],{env:{...process.env,H3_PAYMENT_FIXTURE:file,H3_PEER_STAR:starURL,H3_PAYMENT_VALIDATOR:String(i)},stdio:['ignore','ignore','pipe','ipc']});children.push(child)
  let err='',seq=0;child.stderr.on('data',d=>err=(err+d).slice(-3000));const pending=new Map()
  await new Promise((resolve,reject)=>{child.on('message',m=>{if(m.ready)resolve();else if(m.queued)queue.set(m.queued,m.bytes);else if(pending.has(m.id)){const p=pending.get(m.id);pending.delete(m.id);m.error?p.reject(Error(m.error)):p.resolve(m.result)}});child.on('exit',c=>{reject(Error('validator exited '+c+' '+err));for(const p of pending.values())p.reject(Error('validator exited '+c+' '+err))})})
  commands.push((op,args={})=>new Promise((resolve,reject)=>{const id=++seq;pending.set(id,{resolve,reject});child.send({id,op,...args})}))
 }
 const root=await realpath(fileURLToPath(new URL('../www/',import.meta.url))),files=new Map(),types={'.html':'text/html','.js':'text/javascript','.css':'text/css','.json':'application/json','.svg':'image/svg+xml','.png':'image/png','.ttf':'font/ttf','.woff2':'font/woff2'}
 async function load(d,prefix=''){for(const e of await readdir(d,{withFileTypes:true})){const k=prefix+'/'+e.name;if(e.isDirectory())await load(join(d,e.name),k);else if(e.isFile()&&types[extname(e.name)])files.set(k,{bytes:await readFile(join(d,e.name)),type:types[extname(e.name)]})}}
 await load(root)
 server=createServer((req,res)=>{const f=req.method==='GET'?files.get(req.url==='/'?'/index.html':req.url):undefined;if(!f)return res.writeHead(404).end();res.writeHead(200,{'Content-Type':f.type,'Cache-Control':'no-store'});res.end(f.bytes)}).listen(0,'127.0.0.1');await once(server,'listening')
 const origin='http://127.0.0.1:'+server.address().port
 async function browser(wallet,name){
  const chrome=spawn(process.env.CHROME_BIN,['--headless',...(process.env.H3_PAYMENT_BROWSER_TEST_NO_SANDBOX==='1'?['--no-sandbox']:[]),'--disable-dev-shm-usage','--no-first-run','--disable-background-networking','--remote-debugging-port=0','--user-data-dir='+join(tmp,name),'about:blank'],{stdio:'ignore'}),entry={chrome};browsers.push(entry)
  const port=await until(async()=>Number((await readFile(join(tmp,name,'DevToolsActivePort'),'utf8')).split('\n')[0]),'Chrome startup')
  const target=await (await fetch('http://127.0.0.1:'+port+'/json/new?'+encodeURIComponent(origin),{method:'PUT'})).json()
  const ws=new WebSocket(target.webSocketDebuggerUrl);entry.ws=ws;await new Promise((r,j)=>{ws.addEventListener('open',r,{once:true});ws.addEventListener('error',j,{once:true})})
  let id=0;const calls=new Map(),errors=[]
  const call=(method,params={})=>new Promise((r,j)=>{const n=++id;calls.set(n,[r,j]);ws.send(JSON.stringify({id:n,method,params}))})
  ws.addEventListener('message',e=>{const m=JSON.parse(e.data);if(m.id&&calls.has(m.id)){const [r,j]=calls.get(m.id);calls.delete(m.id);m.error?j(Error(m.error.message)):r(m.result)}else if(m.method==='Runtime.exceptionThrown')errors.push(m.params.exceptionDetails.exception?.description??m.params.exceptionDetails.text);else if(m.method==='Page.javascriptDialogOpening')void call('Page.handleJavaScriptDialog',{accept:true})})
  await call('Runtime.enable');await call('Page.enable')
  const js=async expression=>{const r=await call('Runtime.evaluate',{expression,awaitPromise:true,returnByValue:true});if(r.exceptionDetails)throw Error(r.exceptionDetails.exception?.description??r.exceptionDetails.text);return r.result.value}
  const app="document.querySelector('app-shell')",login=app+".shadowRoot.querySelector('login-screen')",profile=await wallet.exportProfile(password)
  await until(()=>js("globalThis.chain?.h3&&chain.state.sync==='synced'&&chain.lastBlockHeight>=2"),name+' independently synchronized')
  assert.equal(await js("(async()=>String(await chain.balanceOf("+JSON.stringify(wallet.selectedAccount)+")))()"),'1000')
  await until(()=>js(login+"?.shadowRoot?.querySelector('[data-route-action=import]')!=null"),name+' import')
  await js("(()=>{const l="+login+";l.shadowRoot.querySelector('.wallet-password').value="+JSON.stringify(password)+";l.shadowRoot.querySelector('[data-route-action=import]').click();return true})()")
  await until(()=>js(login+".shadowRoot.querySelector('[data-route=import] .wallet-import-backup')!=null"),name+' import field')
  await sleep(500)
  await js("(()=>{const l="+login+";const q=l.shadowRoot.querySelector('[data-route=import]');q.querySelector('.wallet-import-backup').value="+JSON.stringify(JSON.stringify(profile))+";q.querySelector('.wallet-import-confirm').click();return true})()")
  await until(()=>js(app+".wallet?.selectedAccount==="+JSON.stringify(wallet.selectedAccount)),name+' wallet imported')
  await js("(()=>{const l="+login+";if(l){l.mnemonicShowed=true;l.passwordShowed=true;l.dispatchEvent(new CustomEvent('login-dismiss',{bubbles:true,composed:true}))}location.hash='#!/wallet/payments';return true})()")
  await until(()=>js("(async()=> (await chain.paymentCapabilities()).active)()"),name+' active verified payments')
  await js("globalThis.paymentScope=async()=>({chainId:(await chain.paymentCapabilities()).chainId,account:"+JSON.stringify(wallet.selectedAccount)+",certifiedHeight:(await chain.paymentCapabilities()).certifiedHeight})")
  return {js,errors,wallet}
 }
 const a=await browser(payer,'payer'),b=await browser(merchant,'merchant')
 async function submit(browser,operation,check){
  await sleep(1200)
  const expression="(async()=>{globalThis.pendingPayment=await chain.submitPaymentOperation("+operation+",await paymentScope());return pendingPayment.hash})()"
  const id=await browser.js(expression)
  const wire=await until(()=>queue.get(id),'real signed operation queued')
  const tx=verifyH3Transaction(genesis,Buffer.from(wire,'base64'));check(tx)
  const next=await record([tx]);await Promise.all(commands.map(command=>command('append',{bytes:B(next)})))
  await browser.js('pendingPayment.wait.then(()=>true)')
  await Promise.all([a,b].map(x=>until(()=>x.js("(async()=>{const cap=await chain.paymentCapabilities();return cap.active&&String(cap.certifiedHeight)==="+JSON.stringify(String(parent.block.index))+"})()"),'certified replay')))
  return id
 }
 try{
 const merchantAddress=JSON.stringify(merchant.selectedAccount),now=Date.now()
 const mandate=await submit(a,"{type:'mandate',kind:'create',merchant:"+merchantAddress+",perPeriodLimit:10n,totalLimit:100n,startsAt:"+now+",expiresAt:"+(now+86400000*20)+"}",tx=>{assert.equal(tx.kind,'create');assert.equal(tx.from,payer.selectedAccount)})
 assert.equal(await b.js("(async()=> (await chain.paymentMandates("+merchantAddress+"))[0]?.id)()"),mandate)
 await submit(b,"{type:'mandate',kind:'charge',mandateId:"+JSON.stringify(mandate)+",period:0,amount:7n}",tx=>{assert.equal(tx.kind,'charge');assert.equal(tx.from,merchant.selectedAccount)})
 assert.equal(await a.js("(async()=>String(await chain.balanceOf("+JSON.stringify(payer.selectedAccount)+")))()"),'993')
 const channel=await submit(a,"{type:'channel',kind:'open',channelId:null,payee:"+merchantAddress+",deposit:100n,expiresAt:"+(Date.now()+86400000)+",proof:null}",tx=>{assert.equal(tx.kind,'open');assert.equal(tx.deposit,100n)})
 assert.equal(await b.js("(async()=> (await chain.paymentChannels("+merchantAddress+"))[0]?.channelId)()"),channel)
 const requestId=randomUUID();await sleep(1200)
 const proof=await a.js("(async()=>{globalThis.signedReceipt=await chain.signChannelPayment({channelId:"+JSON.stringify(channel)+",amount:23n,requestId:"+JSON.stringify(requestId)+"},await paymentScope());return btoa(String.fromCharCode(...signedReceipt.bytes))})()")
 const state=verifyH3PaymentState(genesis,Buffer.from(proof,'base64'));assert.equal(state.paid,23n);assert.equal(state.payee,merchant.selectedAccount)
 await sleep(1200)
 assert.equal(await b.js("(async()=>{globalThis.receiptVerification=await chain.verifyChannelReceipt(Uint8Array.from(atob("+JSON.stringify(proof)+"),x=>x.charCodeAt(0)),await paymentScope());return String(receiptVerification.delta)})()"),'23')
 assert.equal(await b.js("(async()=>String((await chain.paymentChannels("+merchantAddress+"))[0].signedPaid))()"),'23')
 assert.equal(await b.js("(async()=>String((await chain.paymentChannels("+merchantAddress+"))[0].paid))()"),'0')
 await submit(a,"{type:'channel',kind:'close',channelId:"+JSON.stringify(channel)+",payee:null,deposit:null,expiresAt:null,proof:null}",tx=>{assert.equal(tx.kind,'close')})
 await submit(b,"{type:'channel',kind:'challenge',channelId:"+JSON.stringify(channel)+",payee:null,deposit:null,expiresAt:null,proof:Uint8Array.from(atob("+JSON.stringify(proof)+"),x=>x.charCodeAt(0))}",tx=>{assert.equal(tx.kind,'challenge')})
 assert.equal(await b.js("(async()=>String((await chain.paymentChannels("+merchantAddress+"))[0].paid))()"),'23')
 // A real signed but deliberately unfinalized open must remain pending
 // through wall-clock expiry until a fresh certified block proves it expired.
 const pendingKey='leofcoin:h3:pending:'+genesis.chainId+':'+payer.selectedAccount
 const archivePrefix='leofcoin:h3:pending-archive:'+genesis.chainId+':'+payer.selectedAccount+':'
 await sleep(1200)
 const expiry=Date.now()+6500
 const pendingOpen="{type:'channel',kind:'open',channelId:null,payee:"+merchantAddress+",deposit:5n,expiresAt:"+expiry+",proof:null}"
 const expiredId=await a.js("(async()=>{globalThis.unfinalized=await chain.submitPaymentOperation("+pendingOpen+",await paymentScope());return unfinalized.hash})()")
 await until(()=>queue.get(expiredId),'unfinalized signed open received')
 const original=await a.js("localStorage.getItem("+JSON.stringify(pendingKey)+")")
 assert.equal(JSON.parse(original).id,expiredId)
 const replacement="{type:'channel',kind:'open',channelId:null,payee:"+merchantAddress+",deposit:6n,expiresAt:"+(expiry+86400000)+",proof:null}"
 await assert.rejects(a.js("(async()=>chain.submitPaymentOperation("+replacement+",await paymentScope()))()"),/pending and may remain valid/)
 await sleep(Math.max(0,expiry-Date.now()+200))
 await assert.rejects(a.js("(async()=>chain.pendingH3Transfer("+JSON.stringify(payer.selectedAccount)+","+merchantAddress+",1n))()"),/pending and may remain valid/)
 assert.equal(await a.js("localStorage.getItem("+JSON.stringify(pendingKey)+")"),original)
 assert.equal(await a.js("Object.keys(localStorage).filter(k=>k.startsWith("+JSON.stringify(archivePrefix)+")).length"),0)
 const expiryBlock=await record();await Promise.all(commands.map(command=>command('append',{bytes:B(expiryBlock)})))
 await Promise.all([a,b].map(x=>until(()=>x.js("(async()=>{const cap=await chain.paymentCapabilities();return cap.active&&String(cap.certifiedHeight)==="+JSON.stringify(String(parent.block.index))+"})()"),'certified expiry replay')))
 const replacementId=await submit(a,replacement,tx=>{assert.equal(tx.kind,'open');assert.equal(tx.deposit,6n);assert.equal(tx.nonce,JSON.parse(original).nonce)})
 const archives=await a.js("Object.keys(localStorage).filter(k=>k.startsWith("+JSON.stringify(archivePrefix)+")).map(k=>JSON.parse(localStorage.getItem(k)))")
 assert.equal(archives.length,1);assert.equal(archives[0].original,original);assert.equal(archives[0].reason,'channel-opening-expired');assert.ok(archives[0].certifiedTime>=expiry)
 assert.notEqual(replacementId,expiredId);assert.equal(await a.js("chain.readH3Transaction("+JSON.stringify(expiredId)+")===undefined"),true)
 }catch(e){console.error('Payer',a.errors.slice(-5),'Merchant',b.errors.slice(-5));throw e}
})
