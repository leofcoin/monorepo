import test from 'node:test'
import assert from 'node:assert/strict'
import {pathToFileURL} from 'node:url'
import {join} from 'node:path'
import {ml_dsa87} from '@noble/post-quantum/ml-dsa.js'
import {pqH3Address} from '@leofcoin/lib/pq-h3-address'
import {createPqH3Genesis,encodePqH3Genesis,validatePqH3Genesis} from '@leofcoin/lib/pq-h3-genesis'
import {verifyH3Transfer} from '@leofcoin/lib/pq-h3-transactions'
import {PqH3WalletSession,assertPqH3WalletPackage} from '../src/controllers/pq-h3-wallet-session.js'
import {H3ProfileCatalog,H3_PROFILE_CATALOG_KEY} from '../src/controllers/pq-h3-profile-catalog.js'
import {servePqWallet} from '../scripts/serve-pq-wallet.js'
const dir=process.env.LEOFCOIN_PQ_H3_WALLET_PACKAGE_DIR
if(!dir&&process.env.LEOFCOIN_REQUIRE_PQ_H3_WALLET_TESTS==='1')throw Error('Set LEOFCOIN_PQ_H3_WALLET_PACKAGE_DIR to exact built H3 package')
const provider=dir?await import(pathToFileURL(join(dir,'exports/pq-h3-wallet.js')).href):undefined
const testBuild=process.env.LEOFCOIN_TEST_PQ_BROWSER_BUILD==='1'
test('H3 wallet interface rejects older or incomplete provider',()=>assert.throws(()=>assertPqH3WalletPackage({PQ_NETWORK:'leofcoin:pq'}),/H3/))
test('actual H3 offline browser session creates compact account, pins genesis and signs raw transfer',{skip:!provider},async t=>{
 const s=new PqH3WalletSession(provider),r=new PqH3WalletSession(provider);t.after(()=>{s.destroy();r.destroy()})
 const pass='synthetic local test password',generated=await s.create(4),address=s.status.address
 assert.equal(generated.recovery.split(' ').length,30);assert(address.length<=76);assert.equal(s.status.state,'unbound');await assert.rejects(s.exportProfile(pass),/genesis/)
 await r.recover(generated.recovery);assert.equal(r.status.address,address)
 const members=Array.from({length:4},(_,i)=>{const k=ml_dsa87.keygen(new Uint8Array(32).fill(91+i));k.secretKey.fill(0);return {address:pqH3Address(k.publicKey),key:k.publicKey}}).sort((a,b)=>a.address<b.address?-1:1)
 const g=createPqH3Genesis({creator:members[0].address,target:'1000',initial:'1000',committee:members.map(x=>x.key),allocations:[...members.map(x=>({address:x.address,amount:'200'})),{address,amount:'200'}]})
 const raw=encodePqH3Genesis(g),genesis=validatePqH3Genesis(raw,g.chainId)
 await assert.rejects(s.bindGenesis(raw,'lfc-pq-research-h3:chain:'+'0'.repeat(128)));assert.equal(s.status.state,'unbound')
 await s.bindGenesis(raw,g.chainId);const profile=await s.exportProfile(pass);assert.equal(profile.address,address);assert(!Object.hasOwn(profile,'walletId'))
 const store=new Map(),catalog=new H3ProfileCatalog({storage:{getItem:k=>store.get(k),setItem:(k,v)=>store.set(k,v)},locks:{request:async(_a,_b,cb)=>cb({})}})
 assert.equal(await catalog.save(profile,s.status),true);assert.equal(await catalog.save(profile,s.status),false);assert.equal(store.size,1);assert(!store.get(H3_PROFILE_CATALOG_KEY).includes(generated.recovery))
 await r.bindGenesis(raw,g.chainId);await r.selectProfile(catalog.load(g.chainId+'/'+address),pass)
 const signed=await r.signTransfer({recipient:members[0].address,amount:'3',nonce:1,timestamp:2}),tx=verifyH3Transfer(genesis,signed.bytes)
 assert.equal(tx.from,address);assert.equal(tx.amount,3n);assert.equal(tx.recipient,members[0].address);assert(signed.bytes.length<8000)
})
test('actual standalone H3 bundle mounts loopback and copies complete compact address',{skip:!testBuild},async t=>{
 const names=['document','location','isSecureContext','navigator','addEventListener'],prev=new Map(names.map(k=>[k,Object.getOwnPropertyDescriptor(globalThis,k)]))
 t.after(()=>{for(const [k,v] of prev){if(v)Object.defineProperty(globalThis,k,v);else delete globalThis[k]}})
 const set=(k,v)=>Object.defineProperty(globalThis,k,{configurable:true,value:v}),controls=new Map(),events=new Map()
 const control=id=>{if(!controls.has(id))controls.set(id,{value:'',textContent:'',disabled:false,files:[],querySelectorAll:()=>[...controls.values()]});return controls.get(id)}
 set('document',{getElementById:control});set('isSecureContext',true);set('addEventListener',(k,cb)=>events.set(k,cb))
 let copied;set('navigator',{clipboard:{writeText:async a=>{copied=a}}})
 const url=new URL('../dist/pq-h3-wallet/wallet.js',import.meta.url).href
 set('location',{protocol:'https:',hostname:'public.example'});await import(url+'?blocked');assert.match(control('status').textContent,/Blocked/)
 set('location',{protocol:'http:',hostname:'127.0.0.1',reload(){}});await import(url+'?local')
 control('account-index').value='0';await control('create').onclick();assert.match(control('status').textContent,/New H3 test wallet/)
 const recovery=control('generated-recovery').textContent,address=control('receive-address').value;assert(address.length<=76)
 await control('copy-address').onclick();assert.equal(copied,address);control('recovery-input').value=recovery;await control('recover').onclick();assert.equal(control('receive-address').value,address)
 events.get('pagehide')();assert.equal(control('receive-address').value,'');assert.equal(control('generated-recovery').textContent,'')
})
test('H3 static server loopback-only, no worker or legacy fallback assets',{skip:!testBuild},async t=>{
 const server=await servePqWallet({port:0});t.after(()=>new Promise(r=>server.close(r)));assert.equal(server.address().address,'127.0.0.1')
 const origin='http://127.0.0.1:'+server.address().port,page=await fetch(origin);assert.equal(page.status,200);assert.equal(page.headers.get('cache-control'),'no-store');assert.match(page.headers.get('content-security-policy'),/frame-ancestors 'none'/);assert.match(await page.text(),/H3 compact-address wallet/)
 const bundle=await fetch(origin+'/wallet.js');assert.equal(bundle.status,200);await bundle.text();assert.equal((await fetch(origin+'/workers/machine-worker.js')).status,404);assert.equal((await fetch(origin+'/.generated-pq-h3-wallet-v1')).status,404);assert.equal((await fetch(origin+'/',{method:'POST'})).status,403)
})
