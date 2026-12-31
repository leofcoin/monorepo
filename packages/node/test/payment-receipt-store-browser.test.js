import test from 'node:test'
import assert from 'node:assert/strict'
import {mkdtemp,readFile,writeFile,rm} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join,resolve} from 'node:path'
import {fileURLToPath} from 'node:url'
import {spawn} from 'node:child_process'
import {once} from 'node:events'
import {createServer} from 'node:http'
import {setTimeout as delay} from 'node:timers/promises'
import {build} from 'esbuild'
const chromePath=process.env.CHROME_BIN
const nodeDir=fileURLToPath(new URL('../',import.meta.url))
test('real isolated Chromium tabs commit exact PQ receipts before delivery and safely recover lost ACK/storage', {skip:!chromePath,timeout:120000},async()=>{
 const temp=await mkdtemp(join(tmpdir(),'lfc-payment-receipt-browser-'));let server,browser;const sockets=[]
 try{
  const source=String.raw`
import {openH3ReceiptStore} from './src/controllers/payment-receipt-store.ts'
import {ml_dsa87} from '@noble/post-quantum/ml-dsa.js'
import {pqH3Address} from '@leofcoin/lib/pq-h3-address'
import {createPqH3Genesis,encodePqH3Genesis,validatePqH3Genesis,H3_PAYMENT_POLICY} from '@leofcoin/lib/pq-h3-genesis'
import {signH3PaymentState,verifiedH3PaymentStateBytes,h3PaymentEscrow} from '@leofcoin/lib/pq-h3-payment-channels'
import {PQ_H3_NETWORK,PQ_H3_SCHEME,pqH3SignatureContext} from '@leofcoin/lib/pq-h3-profile'
const wallets=Array.from({length:4},(_,i)=>{const {publicKey,secretKey}=ml_dsa87.keygen(new Uint8Array(32).fill(i+1));return {publicKey,selectedAccount:pqH3Address(publicKey),network:PQ_H3_NETWORK,scheme:PQ_H3_SCHEME,locked:false,chainId:'',signPreimage(_p,frame){return ml_dsa87.sign(frame,secretKey,{context:pqH3SignatureContext(this.chainId)})}}});const [payer,merchant]=wallets;const committee=[...wallets].sort((a,b)=>a.selectedAccount<b.selectedAccount?-1:1),built=createPqH3Genesis({creator:payer.selectedAccount,target:'1000',initial:'1000',allocations:wallets.map(w=>({address:w.selectedAccount,amount:'250'})),committee:committee.map(w=>w.publicKey),dexFactory:false,paymentPolicy:H3_PAYMENT_POLICY}),genesis=validatePqH3Genesis(encodePqH3Genesis(built),built.chainId);wallets.forEach(w=>w.chainId=genesis.chainId)
const row={channelId:'lfc-pq-research-h3:transaction:'+'11'.repeat(64),payer:payer.selectedAccount,payee:merchant.selectedAccount,deposit:100n,expiresAt:1700000000000},other={...row,channelId:'lfc-pq-research-h3:transaction:'+'22'.repeat(64)},bytes=x=>Uint8Array.from(atob(x),c=>c.charCodeAt(0)),base64=x=>btoa(String.fromCharCode(...x)),serial=r=>({...r,sequence:r.sequence.toString(),paid:r.paid.toString(),proof:r.proof?base64(r.proof):null,...('delta'in r?{delta:r.delta.toString()}:{} )});let calls=0
const signer=async state=>{calls++;await new Promise(r=>setTimeout(r,40));return verifiedH3PaymentStateBytes(await signH3PaymentState(genesis,state,payer))};let store=await openH3ReceiptStore(genesis.chainId,payer.selectedAccount),shop=await openH3ReceiptStore(genesis.chainId,merchant.selectedAccount)
globalThis.journal={mark:(which=0)=>store.markChannelOpen(which?other:row),status:async()=>serial(await store.getChannelReceipt(genesis,row)),pay:async(id,amount,which=0)=>serial(await store.signChannelPayment(genesis,which?other:row,id,BigInt(amount),signer)),lostAck:async(id,amount)=>{await store.signChannelPayment(genesis,other,id,BigInt(amount),signer);throw Error('simulated lost receipt delivery acknowledgment')},calls:()=>calls,accept:async proof=>serial(await shop.acceptMerchantReceipt(genesis,row,bytes(proof))),import:async(proof,reviewed)=>serial(await store.importPayerReceipt(genesis,row,bytes(proof),reviewed)),reload:async()=>{store.close();shop.close();store=await openH3ReceiptStore(genesis.chainId,payer.selectedAccount);shop=await openH3ReceiptStore(genesis.chainId,merchant.selectedAccount)},close:()=>{store.close();shop.close()},raw:async(seq,paid)=>base64(verifiedH3PaymentStateBytes(await signH3PaymentState(genesis,{...row,chainId:genesis.chainId,escrow:h3PaymentEscrow(genesis),sequence:BigInt(seq),paid:BigInt(paid)},payer))),clear:async()=>{await new Promise((res,rej)=>{const r=indexedDB.deleteDatabase('leofcoin:payment-receipts:v1');r.onsuccess=res;r.onerror=()=>rej(r.error);r.onblocked=()=>rej(Error('Synthetic storage clear blocked'))})}}
`
  await build({stdin:{contents:source,resolveDir:nodeDir,loader:'js',sourcefile:'isolated-payment-receipt-fixture.js'},bundle:true,format:'esm',platform:'browser',target:'es2022',outfile:join(temp,'fixture.js'),logLevel:'silent'})
  await writeFile(join(temp,'index.html'),'<!doctype html><meta charset="utf-8"><title>Isolated receipt store fixture</title><script type="module" src="/fixture.js"></script>')
  server=createServer(async(req,res)=>{try{const file=req.url==='/'?'index.html':req.url==='/fixture.js'?'fixture.js':null;if(!file)throw Error();res.writeHead(200,{'Content-Type':file.endsWith('.html')?'text/html':'text/javascript','Cache-Control':'no-store'});res.end(await readFile(join(temp,file)))}catch{res.writeHead(404).end()}}).listen(0,'127.0.0.1');await once(server,'listening')
  const profile=join(temp,'chrome');browser=spawn(chromePath,['--headless','--disable-dev-shm-usage','--no-first-run','--disable-background-networking','--remote-debugging-port=0','--user-data-dir='+profile,'about:blank'],{stdio:'ignore'});let port
  for(let n=0;n<100;n++){try{port=Number((await readFile(join(profile,'DevToolsActivePort'),'utf8')).split('\n')[0]);if(port)break}catch{}await delay(100)}assert(port,'Chrome failed to start')
  const origin='http://127.0.0.1:'+server.address().port
  async function tab(){const target=await (await fetch('http://127.0.0.1:'+port+'/json/new?'+encodeURIComponent(origin),{method:'PUT'})).json(),ws=new WebSocket(target.webSocketDebuggerUrl);sockets.push(ws);await new Promise((r,j)=>{ws.addEventListener('open',r,{once:true});ws.addEventListener('error',j,{once:true})});let seq=0;const calls=new Map(),errors=[];ws.addEventListener('message',e=>{const m=JSON.parse(e.data);if(m.method==='Runtime.exceptionThrown')errors.push(m.params.exceptionDetails.exception?.description??m.params.exceptionDetails.text);if(m.id&&calls.has(m.id)){const [r,j]=calls.get(m.id);calls.delete(m.id);m.error?j(Error(m.error.message)):r(m.result)}});const call=(method,params={})=>new Promise((r,j)=>{const id=++seq;calls.set(id,[r,j]);ws.send(JSON.stringify({id,method,params}))});const js=async expression=>{const r=await call('Runtime.evaluate',{expression,awaitPromise:true,returnByValue:true});if(r.exceptionDetails)throw Error(r.exceptionDetails.exception?.description??r.exceptionDetails.text);return r.result.value};await call('Runtime.enable');for(let i=0;i<100;i++){if(await js('typeof globalThis.journal')==='object')return js;await delay(100)}throw Error('Receipt browser fixture module failed to initialize: '+errors.join('; '))}
  const a=await tab(),b=await tab()
  await assert.rejects(a("journal.pay('no-origin', '1')"),/No local origin/);await a('journal.mark()')
  // Two real tabs same request, one sign and identical bytes despite concurrent delay.
  const [first,retry]=await Promise.all([a("journal.pay('invoice-1','10')"),b("journal.pay('invoice-1','10')")]);assert.equal(first.proof,retry.proof);assert.deepEqual([first.duplicate,retry.duplicate].sort(),[false,true]);assert.equal((await a('journal.calls()'))+(await b('journal.calls()')),1)
  // Ignore first response conceptually; a different connection after reload gets exact stored proof.
  await a('journal.reload()');const lost=await a("journal.pay('invoice-1','10')");assert.equal(lost.proof,first.proof);assert(lost.duplicate);await assert.rejects(b("journal.pay('invoice-1','11')"),/different payload/)
  const concurrent=await Promise.all([a("journal.pay('invoice-2','20')"),b("journal.pay('invoice-3','30')")]);const ordered=concurrent.sort((x,y)=>Number(x.sequence)-Number(y.sequence));assert.deepEqual(ordered.map(x=>x.sequence),['2','3']);assert.equal(ordered[1].paid,'60')
  // Older duplicate request returns that exact receipt, never signs another debit.
  assert.equal((await b("journal.pay('invoice-1','10')")).proof,first.proof);await assert.rejects(a("journal.pay('overspend','41')"),/exceeds funded/)
  const accepted=await b('journal.accept('+JSON.stringify(first.proof)+')');assert.equal(accepted.delta,'10');assert.equal((await a('journal.accept('+JSON.stringify(first.proof)+')')).delta,'0');const top=await a('journal.accept('+JSON.stringify(ordered[1].proof)+')');assert.equal(top.delta,'50');await assert.rejects(b('journal.accept('+JSON.stringify(ordered[0].proof)+')'),/stale|conflicting/)
  const sameSequenceConflict=await a("journal.raw('3','61')");await assert.rejects(a('journal.accept('+JSON.stringify(sameSequenceConflict)+')'),/conflicting/);await assert.rejects(b("journal.pay('wrong-channel','1',1)"),/No local origin/)
  await a('journal.mark(1)');await assert.rejects(a("journal.lostAck('lost-delivery','7')"),/lost receipt delivery acknowledgment/);const countBeforeRetry=(await a('journal.calls()'))+(await b('journal.calls()'));await b('journal.reload()');const ackRetry=await b("journal.pay('lost-delivery','7',1)");assert.equal(ackRetry.sequence,'1');assert.equal(ackRetry.paid,'7');assert(ackRetry.duplicate);assert.equal((await a('journal.calls()'))+(await b('journal.calls()')),countBeforeRetry)
  // Owner-only synthetic profile data loss: browser never silently restarts from zero.
  await a('journal.close()');await b('journal.close()');await a('journal.clear()');await a('journal.reload()');assert.equal((await a('journal.status()')).source,'missing');await assert.rejects(a("journal.pay('new','1')"),/No local origin/);await assert.rejects(a('journal.import('+JSON.stringify(ordered[1].proof)+',false)'),/Explicit review/)
  const recovered=await a('journal.import('+JSON.stringify(ordered[1].proof)+',true)');assert.equal(recovered.source,'imported');assert.equal(recovered.paid,'60');const next=await a("journal.pay('post-recovery','5')");assert.equal(next.sequence,'4');assert.equal(next.paid,'65');await assert.rejects(a('journal.import('+JSON.stringify(first.proof)+',true)'),/stale/)
  console.log('Real two-tab Web Locks + strict IndexedDB: 1 exact duplicate signature/3 cumulative receipts; reload/origin-marker loss/import/stale merchant refusal verified')
 }finally{for(const socket of sockets)socket.close();browser?.kill('SIGTERM');server?.closeAllConnections();if(server)await new Promise(r=>server.close(r));await delay(300);await rm(temp,{recursive:true,force:true})}
})
