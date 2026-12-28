import test from 'node:test'
import assert from 'node:assert/strict'
import {spawn} from 'node:child_process'
import {once} from 'node:events'
import {createServer} from 'node:http'
import {mkdtemp,readFile,rm,realpath,readdir} from 'node:fs/promises'
import {join,extname} from 'node:path'
import {tmpdir} from 'node:os'
import {fileURLToPath} from 'node:url'
const sleep=ms=>new Promise(r=>setTimeout(r,ms))
async function until(fn,label){for(let i=0;i<1000;i++){try{const v=await fn();if(v)return v}catch{}await sleep(100)}throw new Error('Timed out: '+label)}
test('normal Leofcoin app-shell with actual public H3 node and compact wallet',{skip:!process.env.CHROME_BIN||process.env.H3_NORMAL_BROWSER_TEST!=='1',timeout:300000},async t=>{
 const tmp=await mkdtemp(join(tmpdir(),'h3-normal-node-'))
 const root=await realpath(fileURLToPath(new URL('../www/',import.meta.url)))
 // Exact files are loaded before listening; request URLs are only map keys.
 const files=new Map(),types={'.html':'text/html','.js':'text/javascript','.css':'text/css','.json':'application/json','.svg':'image/svg+xml','.png':'image/png','.ttf':'font/ttf','.woff2':'font/woff2'}
 async function load(dir,prefix=''){for(const entry of await readdir(dir,{withFileTypes:true})){const key=prefix+'/'+entry.name;if(entry.isDirectory())await load(join(dir,entry.name),key);else if(entry.isFile()&&types[extname(entry.name)])files.set(key,{bytes:await readFile(join(dir,entry.name)),type:types[extname(entry.name)]})}}
 await load(root)
 const server=createServer((req,res)=>{const file=req.method==='GET'?files.get(req.url==='/'?'/index.html':req.url):undefined;if(!file)return res.writeHead(404).end();res.writeHead(200,{'Content-Type':file.type,'Cache-Control':'no-store'});res.end(file.bytes)}).listen(0,'127.0.0.1')
 await once(server,'listening')
 const origin=process.env.H3_NORMAL_BROWSER_URL||'http://127.0.0.1:'+server.address().port
 const chrome=spawn(process.env.CHROME_BIN,['--headless','--no-sandbox','--disable-dev-shm-usage','--no-first-run','--disable-background-networking','--remote-debugging-port=0','--user-data-dir='+join(tmp,'chrome'),'about:blank'],{stdio:'ignore'})
 t.after(async()=>{chrome.kill('SIGTERM');server.closeAllConnections();await new Promise(r=>server.close(r));await sleep(300);await rm(tmp,{recursive:true,force:true})})
 const port=await until(async()=>Number((await readFile(join(tmp,'chrome','DevToolsActivePort'),'utf8')).split('\n')[0]),'Chrome startup')
 const target=await (await fetch('http://127.0.0.1:'+port+'/json/new?'+encodeURIComponent(origin),{method:'PUT'})).json()
 const ws=new WebSocket(target.webSocketDebuggerUrl);await new Promise((r,j)=>{ws.addEventListener('open',r,{once:true});ws.addEventListener('error',j,{once:true})});t.after(()=>ws.close())
 let id=0;const calls=new Map(),errors=[];ws.addEventListener('message',e=>{const m=JSON.parse(e.data);if(m.id&&calls.has(m.id)){const [r,j]=calls.get(m.id);calls.delete(m.id);m.error?j(Error(m.error.message)):r(m.result)}else if(m.method==='Runtime.exceptionThrown')errors.push(m.params.exceptionDetails.text+' '+(m.params.exceptionDetails.exception?.description??''))})
 const call=(method,params={})=>new Promise((r,j)=>{const n=++id;calls.set(n,[r,j]);ws.send(JSON.stringify({id:n,method,params}))})
 await call('Runtime.enable')
 const js=async expression=>{const r=await call('Runtime.evaluate',{expression,awaitPromise:true,returnByValue:true});if(r.exceptionDetails)throw Error(r.exceptionDetails.exception?.description??r.exceptionDetails.text);return r.result.value}
 try{
 await until(()=>js("globalThis.chain?.h3 && globalThis.chain?.state?.sync==='synced' && globalThis.chain?.lastBlockHeight>=4"),'normal node independently syncs H3')
 const tip=await js('chain.lastBlock.then(b=>({index:String(b.index),hash:b.hash}))')
 console.log('Normal UI chain:',tip,await js('String(globalThis.chain.h3)'))
 assert.equal(await js("(async()=>String(await chain.balanceOf('lfc38AVDNDrXqxbJLpGUnDvxCvtRiWbpNC7MggTJ3b874tb94gpQEtAgHW9LsYH6xrGdQ3XdLvG')))()"),process.env.H3_EXPECTED_TREASURY||'995995')
 await until(()=>js("document.querySelector('app-shell')?.shadowRoot?.querySelector('login-screen')?.shadowRoot?.querySelector('[data-route-action=\"create\"]')!=null"),'normal wallet create UI')
 await js("(()=>{const l=document.querySelector('app-shell').shadowRoot.querySelector('login-screen');l.shadowRoot.querySelector('.wallet-password').value='synthetic local H3 browser test password';l.shadowRoot.querySelector('[data-route-action=\"create\"]').click();return true})()")
 await until(()=>js("document.querySelector('app-shell')?.wallet?.identity?.format==='leofcoin:pq-h3-research-wallet-profile'"),'normal wallet generation')
 const w=await js("(()=>{const w=document.querySelector('app-shell').wallet;return {format:w.identity.format,address:w.selectedAccount,chainId:w.identity.chainId}})()")
 assert.match(w.address,/^lfc3[1-9A-HJ-NP-Za-km-z]+$/);assert(w.address.length<=76);assert.equal(await js('(async()=>String(await chain.balanceOf(document.querySelector("app-shell").wallet.selectedAccount)))()'),'0')
 console.log('Regular wallet created; complete H3 address length',w.address.length)
 if(process.env.H3_FUND_TEST==='1'){
  console.log('FUND_TEST_ADDRESS',w.address);
  await until(()=>js("(async()=>String(await chain.balanceOf(document.querySelector('app-shell').wallet.selectedAccount))==='2')()"),'synthetic test funding certified')
  await js("(()=>{const app=document.querySelector('app-shell'),l=app.shadowRoot.querySelector('login-screen');l.mnemonicShowed=true;l.passwordShowed=true;l.dispatchEvent(new CustomEvent('login-dismiss',{bubbles:true,composed:true}));location.hash='#!/wallet/send';return true})()")
  const send="document.querySelector('app-shell').shadowRoot.querySelector('wallet-view')?.shadowRoot?.querySelector('wallet-send')"
  await until(()=>js(send+"?.shadowRoot?.querySelector('#recipient-address')!=null"),'normal send screen')
  await js("(()=>{const v="+send+";v.to='lfc38AVDNDrXqxbJLpGUnDvxCvtRiWbpNC7MggTJ3b874tb94gpQEtAgHW9LsYH6xrGdQ3XdLvG';v.amount='1';return true})()")
  await until(()=>js("Array.from("+send+".shadowRoot.querySelectorAll('button')).some(x=>x.textContent.includes('Review transfer')&&!x.disabled)"),'review enabled')
  await js("Array.from("+send+".shadowRoot.querySelectorAll('button')).find(x=>x.textContent.includes('Review transfer')).click()")
  await until(()=>js(send+".phase==='review'"),'actual preview')
  await js("Array.from("+send+".shadowRoot.querySelectorAll('button')).find(x=>x.textContent.includes('Confirm and send')).click()")
  await until(()=>js(send+".phase==='confirmed'"),'ordinary send confirmed')
  assert.equal(await js("(async()=>String(await chain.balanceOf(document.querySelector('app-shell').wallet.selectedAccount)))()"),'1')
  console.log('NORMAL_UI_TRANSFER_CONFIRMED',await js(send+".hash"))
 }

 assert.equal(await js("chain.state.sync==='synced'&&chain.h3"),true)
 }catch(e){console.error(errors.slice(-8));console.error(await js("({body:document.body.innerText,app:document.querySelector('app-shell')?.shadowRoot?.innerText,error:document.querySelector('app-shell')?.nodeStartError,network:globalThis.chain?.state,login:document.querySelector('app-shell')?.shadowRoot?.querySelector('login-screen')?.loginError})").catch(()=>({})));throw e}
})
