import test from 'node:test'
import assert from 'node:assert/strict'
import {pathToFileURL} from 'node:url'
import {join} from 'node:path'
import {H3ChatSession,verifyH3ChatCertificate,H3_CHAT_CERT_BYTES,H3_CHAT_MAX_MESSAGE_BYTES} from '../src/controllers/pq-h3-chat.js'
const dir=process.env.LEOFCOIN_PQ_H3_WALLET_PACKAGE_DIR
if(!dir&&process.env.LEOFCOIN_REQUIRE_PQ_H3_WALLET_TESTS==='1')throw Error('Explicit H3 provider required')
const provider=dir?await import(pathToFileURL(join(dir,'exports/pq-h3-wallet.js')).href):undefined
const chain='lfc-pq-research-h3:chain:'+'12'.repeat(64),other='lfc-pq-research-h3:chain:'+'34'.repeat(64)
test('actual H3 wallets authorize independent devices and exchange compact encrypted Unicode messages',{skip:!provider},async t=>{
 const make=(i,c=chain)=>{const w=provider.PqH3Wallet.fromSeed(new Uint8Array(64).fill(i));w.bindChainId(c);t.after(()=>w.destroy());const d=new H3ChatSession(w,c);t.after(()=>d.destroy());return [w,d]}
 const [a,alice]=make(1),[b,bob]=make(2),[c,charlie]=make(3),[d,otherChain]=make(4,other)
 const ac=alice.certificate,bc=bob.certificate,cc=charlie.certificate
 assert.equal(ac.length,H3_CHAT_CERT_BYTES);assert.equal(verifyH3ChatCertificate(ac,chain,a.selectedAccount).address,a.selectedAccount)
 assert.throws(()=>verifyH3ChatCertificate(ac,chain,b.selectedAccount),/witness/)
 assert.throws(()=>verifyH3ChatCertificate(ac,other,a.selectedAccount),/chain/)
 const bad=ac.slice();bad[85]^=1;assert.throws(()=>verifyH3ChatCertificate(bad,chain,a.selectedAccount),/authorization/)
 const raw=await alice.seal(bc,b.selectedAccount,'Hallo Bob! 🔐')
 assert(raw.length<H3_CHAT_MAX_MESSAGE_BYTES);assert(!Buffer.from(raw).includes(Buffer.from('Hallo Bob!')))
 await assert.rejects(charlie.open(ac,a.selectedAccount,raw),/recipient/)
 await assert.rejects(bob.open(cc,c.selectedAccount,raw),/sender/)
 await assert.rejects(otherChain.open(ac,a.selectedAccount,raw),/chain/)
 const tampered=raw.slice();tampered[1800]^=1;await assert.rejects(bob.open(ac,a.selectedAccount,tampered),/signature/)
 assert.equal((await bob.open(ac,a.selectedAccount,raw)).message,'Hallo Bob! 🔐')
 await assert.rejects(bob.open(ac,a.selectedAccount,raw),/already/)
 const reply=await bob.seal(ac,a.selectedAccount,'Dag Alice');assert.equal((await alice.open(bc,b.selectedAccount,reply)).message,'Dag Alice')
 await assert.rejects(alice.seal(bc,c.selectedAccount,'wrong'),/witness/)
 await assert.rejects(alice.seal(otherChain.certificate,d.selectedAccount,'wrong'),/chain/)
 alice.destroy();await assert.rejects(alice.seal(bc,b.selectedAccount,'closed'),/closed/)
})
test('unverified or classical profiles cannot start H3 chat',()=>{
 assert.throws(()=>new H3ChatSession({network:'leofcoin:mainnet'},chain),/explicit/i)
 assert.throws(()=>verifyH3ChatCertificate(new Uint8Array(10),chain,'invalid'),/bounded/)
})

test('actual opt-in loopback relay forwards only bounded signed ciphertext on the pinned chain',{skip:!provider},async t=>{
 const {servePqWallet}=await import('../scripts/serve-pq-wallet.js')
 const server=await servePqWallet({port:0,chatChainId:chain});t.after(()=>new Promise(r=>server.close(r)))
 assert.equal(server.address().address,'127.0.0.1')
 const base='http://127.0.0.1:'+server.address().port
 const post=(path,body,token,origin=base)=>fetch(base+'/h3-chat/'+path,{method:'POST',headers:{Origin:origin,'Content-Type':'application/octet-stream',...(token?{Authorization:'Bearer '+token}:{})},body})
 const make=(i,c=chain)=>{const w=provider.PqH3Wallet.fromSeed(new Uint8Array(64).fill(i));w.bindChainId(c);const d=new H3ChatSession(w,c);t.after(()=>{d.destroy();w.destroy()});return d}
 const a=make(5),b=make(6),wrong=make(7,other)
 assert.equal((await post('register',a.certificate,undefined,'https://unrelated.example')).status,403)
 assert.equal((await post('register',wrong.certificate)).status,400)
 const areg=await post('register',a.certificate),breg=await post('register',b.certificate)
 assert.equal(areg.status,200);assert.equal(breg.status,200)
 const at=await areg.text(),bt=await breg.text()
 assert.equal((await post('register',a.certificate)).status,409)
 const raw=await a.seal(b.certificate,b.address,'controlled relay test 🔐')
 const corrupted=raw.slice();corrupted[1800]^=1
 assert.equal((await post('send',corrupted,at)).status,400)
 assert.equal((await post('send',raw,bt)).status,404)
 assert.equal((await post('send',raw,at)).status,202)
 assert.equal((await post('send',raw,at)).status,409)
 const reply=await post('receive',a.certificate,bt);assert.equal(reply.status,200)
 const data=new Uint8Array(await reply.arrayBuffer());assert.deepEqual(data,raw)
 assert.equal((await b.open(a.certificate,a.address,data)).message,'controlled relay test 🔐')
 assert.equal((await post('receive',a.certificate,bt)).status,204)
})

test('two gateways exchange H3 direct ciphertext across real pinned native PQ TLS',{skip:!provider||process.env.LEOFCOIN_TEST_H3_CHAT_NATIVE!=='1',timeout:30000},async t=>{
 const {openH3ChatBridge}=await import('../scripts/pq-h3-chat-bridge.js')
 const {servePqWallet}=await import('../scripts/serve-pq-wallet.js')
 const {mkdtemp,readFile,rm}=await import('node:fs/promises')
 const {tmpdir}=await import('node:os')
 const {execFileSync}=await import('node:child_process')
 const {createServer}=await import('node:net')
 const dir=await mkdtemp(join(tmpdir(),'h3-chat-native-'));t.after(()=>rm(dir,{recursive:true,force:true}))
 const identity=async name=>{
   const key=join(dir,name+'.key'),certificate=join(dir,name+'.crt')
   execFileSync('openssl',['req','-x509','-newkey','ML-DSA-87','-noenc','-keyout',key,'-out',certificate,'-days','1','-subj','/CN='+name,'-addext','subjectAltName=DNS:localhost','-addext','basicConstraints=critical,CA:FALSE','-addext','keyUsage=critical,digitalSignature'],{stdio:'pipe'})
   return {key:await readFile(key),certificate:await readFile(certificate)}
 }
 const port=async()=>{const s=createServer();await new Promise(r=>s.listen(0,'127.0.0.1',r));const p=s.address().port;await new Promise(r=>s.close(r));return p}
 const ia=await identity('chat-a'),ib=await identity('chat-b'),pa=await port(),pb=await port()
 const open=(peerId,identity,listenPort,remoteId,remoteIdentity,remotePort)=>openH3ChatBridge({chainId:chain,peerId,identity,listenPort,remote:{peerId:remoteId,certificate:remoteIdentity.certificate,host:'127.0.0.1',servername:'localhost',port:remotePort}})
 const a=await open('chat-a',ia,pa,'chat-b',ib,pb);t.after(()=>a.close())
 const b=await open('chat-b',ib,pb,'chat-a',ia,pa);t.after(()=>b.close())
 for(let i=0;i<200&&!a.connected;i++)await new Promise(r=>setTimeout(r,25))
 assert(a.connected&&b.connected)
 const sa=await servePqWallet({port:0,chatChainId:chain,chatBridge:a}),sb=await servePqWallet({port:0,chatChainId:chain,chatBridge:b})
 t.after(()=>Promise.all([sa,sb].map(s=>new Promise(r=>s.close(r)))))
 const make=async(i,server)=>{
   const w=provider.PqH3Wallet.fromSeed(new Uint8Array(64).fill(i));w.bindChainId(chain);const d=new H3ChatSession(w,chain);t.after(()=>{d.destroy();w.destroy()})
   const base='http://127.0.0.1:'+server.address().port
   const post=(path,body,token)=>fetch(base+'/h3-chat/'+path,{method:'POST',headers:{Origin:base,'Content-Type':'application/octet-stream',...(token?{Authorization:'Bearer '+token}:{})},body})
   const r=await post('register',d.certificate);assert.equal(r.status,200);const token=await r.text()
   return {d,post:(p,body)=>post(p,body,token)}
 }
 const alice=await make(11,sa),bob=await make(12,sb)
 for(const message of ['Over echte PQ-TLS','Tweede bericht, zelfde certificaat']){
   const raw=await alice.d.seal(bob.d.certificate,bob.d.address,message)
   assert.equal((await alice.post('send',raw)).status,202)
   const r=await bob.post('receive',alice.d.certificate);assert.equal(r.status,200)
   assert.equal((await bob.d.open(alice.d.certificate,alice.d.address,new Uint8Array(await r.arrayBuffer()))).message,message)
 }
 const raw=await bob.d.seal(alice.d.certificate,alice.d.address,'Antwoord via tweede gateway')
 assert.equal((await bob.post('send',raw)).status,202)
 const reply=await alice.post('receive',bob.d.certificate);assert.equal(reply.status,200)
 assert.equal((await alice.d.open(bob.d.certificate,bob.d.address,new Uint8Array(await reply.arrayBuffer()))).message,'Antwoord via tweede gateway')
})
