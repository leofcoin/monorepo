/** Controlled H2 signed-transfer intake. No wallet, validator, journal or ledger.
 * Volatile bounded queue, operator-only export; an admission is NOT finality. */
import {createServer} from 'node:http'
import {createInterface} from 'node:readline'
import {open,lstat,realpath,link,unlink} from 'node:fs/promises'
import {join,resolve} from 'node:path'
import {randomBytes} from 'node:crypto'
import {readPublicJson} from './validate-pq-genesis.js'
import {verifyH2PublicTestnet} from './prepare-pq-h2-testnet.js'
import {validatePqH2Genesis} from '@leofcoin/lib/pq-h2-genesis'
import {PQ_H2_MAX_TRANSACTION_BYTES,assertPqH2Id} from '@leofcoin/lib/pq-h2-profile'
import {verifyPqH2Transaction,pqH2VerifiedTransactionBytes} from '@leofcoin/lib/pq-h2-transactions'
import {pqPublicKey} from '@leofcoin/lib/pq'
import {TransactionMessage} from '@leofcoin/messages'

const check=(x,msg)=>{if(!x)throw Error(msg)}
const fields=(x,keys)=>check(x&&Object.getPrototypeOf(x)===Object.prototype&&Object.keys(x).length===keys.length&&keys.every(k=>Object.hasOwn(x,k)),'Invalid intake configuration')
const print=x=>console.log(JSON.stringify(x))
const MAX_ENTRIES=32,MAX_QUEUE_BYTES=MAX_ENTRIES*PQ_H2_MAX_TRANSACTION_BYTES
export function verifyIntakeTransfer(genesis,bytes){
 const tx=verifyPqH2Transaction(genesis,bytes),d=new TransactionMessage(pqH2VerifiedTransactionBytes(tx)).decoded
 check(tx.to===genesis.addresses.nativeToken&&tx.method==='transfer'&&d.params.length===2&&typeof d.params[0]==='string'&&typeof d.params[1]==='bigint'&&d.params[1]>0n&&d.params[1]<=(1n<<256n)-1n,'Invalid restricted native transfer')
 pqPublicKey(d.params[0]);return tx
}
async function exportTransfer(tx,dir){
 check(resolve(dir)===dir&&await realpath(dir)===dir,'Canonical export directory required')
 const st=await lstat(dir);check(st.isDirectory()&&!st.isSymbolicLink()&&(st.mode&0o077)===0&&st.uid===process.getuid(),'Owner-only export directory required')
 const file=join(dir,'tx-'+assertPqH2Id(tx.id,'transaction').split(':').at(-1)+'.bin'),temp=join(dir,'.tx-'+randomBytes(16).toString('hex'))
 const f=await open(temp,'wx',0o600)
 try{
  try{await f.writeFile(pqH2VerifiedTransactionBytes(tx));await f.sync()}finally{await f.close()}
  await link(temp,file)
  const directory=await open(dir,'r');try{await directory.sync()}finally{await directory.close()}
 }finally{await unlink(temp)}
 return file
}
async function main(args){
 check(args.length===1,'Usage: pq-h2-testnet-intake.js <config>')
 const cfg=await readPublicJson(resolve(args[0]),32768)
 fields(cfg,['schema','bundleFile','expectedChainId','expectedBundleSha512','listenPort'])
 check(cfg.schema==='leofcoin:h2-controlled-intake:v1'&&Number.isSafeInteger(cfg.listenPort)&&cfg.listenPort>=1024&&cfg.listenPort<=65535,'Invalid controlled intake configuration')
 const b=verifyH2PublicTestnet(await readPublicJson(cfg.bundleFile,8*1024*1024),cfg.expectedChainId,cfg.expectedBundleSha512).bundle
 const genesis=validatePqH2Genesis(Buffer.from(b.genesisBase64,'base64'),cfg.expectedChainId)
 const entries=new Map(),nonces=new Map(),sockets=new Set();let byteCount=0,busy=false,stopping=false,rl,windowStart=performance.now(),requests=0
 globalThis.fetch=async()=>{throw Error('Intake forbids outbound fetch')}
 const server=createServer({maxHeaderSize:4096,requestTimeout:3000,headersTimeout:3000,keepAliveTimeout:1000,connectionsCheckingInterval:1000},async(req,res)=>{
  const send=(status,value)=>{if(res.destroyed)return;const body=JSON.stringify(value);res.writeHead(status,{'Content-Type':'application/json','Content-Length':Buffer.byteLength(body),'Cache-Control':'no-store','X-Content-Type-Options':'nosniff','Connection':'close'});res.end(body)}
  const now=performance.now();if(now-windowStart>=1000){windowStart=now;requests=0}
  if(stopping||busy||++requests>8){send(429,{error:'busy'});return}
  if(req.method!=='POST'||req.url!=='/transaction'){send(404,{error:'not found'});return}
  if(req.headers.host!=='127.0.0.1:'+cfg.listenPort||req.headers.origin!==undefined||req.headers['transfer-encoding']!==undefined||req.headers['content-type']!=='application/octet-stream'){send(400,{error:'invalid request'});return}
  const length=req.headers['content-length']
  if(typeof length!=='string'||!/^[1-9][0-9]{0,5}$/.test(length)||Number(length)>PQ_H2_MAX_TRANSACTION_BYTES){send(413,{error:'invalid length'});return}
  busy=true
  try{
   const expected=Number(length),bytes=Buffer.alloc(expected);let pos=0
   for await(const chunk of req){if(pos+chunk.length>expected)throw Error('Invalid body length');chunk.copy(bytes,pos);pos+=chunk.length}
   if(pos!==expected||stopping)throw Error('Incomplete body')
   let tx
   try{tx=verifyIntakeTransfer(genesis,bytes)}catch{send(422,{error:'invalid signed transfer'});return}
   const previous=entries.get(tx.id)
   if(previous){if(previous.encoded!==tx.encoded){send(409,{error:'transaction conflict'});return}send(200,{status:'duplicate-queued',id:tx.id,finalized:false,durable:false});return}
   if(nonces.has(tx.nonceKey)){send(409,{error:'queued nonce conflict'});return}
   if(entries.size>=MAX_ENTRIES||byteCount+tx.size>MAX_QUEUE_BYTES){send(429,{error:'queue full'});return}
   entries.set(tx.id,tx);nonces.set(tx.nonceKey,tx.id);byteCount+=tx.size
   send(202,{status:'queued',id:tx.id,finalized:false,durable:false})
  }catch{send(400,{error:'invalid body'})}finally{busy=false}
 })
 server.maxConnections=8;server.maxRequestsPerSocket=1
 server.on('connection',socket=>{sockets.add(socket);socket.setTimeout(3000,()=>socket.destroy());const timer=setTimeout(()=>socket.destroy(),5000);socket.once('close',()=>{clearTimeout(timer);sockets.delete(socket)})})
 const rejectExpectation=(_req,res)=>{res.writeHead(417,{'Connection':'close'});res.end()}
 server.on('checkContinue',rejectExpectation);server.on('checkExpectation',rejectExpectation)
 try{
  await new Promise((ok,fail)=>{server.once('error',fail);server.listen(cfg.listenPort,'127.0.0.1',ok)})
  const stop=()=>{stopping=true;rl?.close()};process.once('SIGINT',stop);process.once('SIGTERM',stop)
  rl=createInterface({input:process.stdin,terminal:false})
  print({type:'ready',scope:'controlled-signed-transfer-loopback',chainId:genesis.chainId,durable:false})
  for await(const line of rl){if(stopping)break
   const words=line.trim().split(/\s+/),[cmd,id,dir]=words
   if(cmd==='stop'&&words.length===1)break
   try{
    if(cmd==='status'&&words.length===1){print({type:'status',chainId:genesis.chainId,count:entries.size,bytes:byteCount,ids:[...entries.keys()],durable:false});continue}
    if(cmd==='export'&&words.length===3){assertPqH2Id(id,'transaction');const tx=entries.get(id);check(tx,'Unknown queued transaction');print({type:'exported',id,path:await exportTransfer(tx,dir)});continue}
    if(cmd==='discard'&&words.length===2){assertPqH2Id(id,'transaction');const tx=entries.get(id);check(tx,'Unknown queued transaction');entries.delete(id);nonces.delete(tx.nonceKey);byteCount-=tx.size;print({type:'discarded',id});continue}
    throw Error('Use status, export <transaction ID> <absolute private directory>, discard <transaction ID>, or stop')
   }catch(e){print({type:'command-error',message:String(e.message??e).slice(0,200)})}
  }
 }finally{stopping=true;rl?.close();for(const s of sockets)s.destroy();await new Promise(r=>server.close(r));entries.clear();nonces.clear();print({type:'stopped'})}
}
import {pathToFileURL} from 'node:url'
if(process.argv[1]&&pathToFileURL(resolve(process.argv[1])).href===import.meta.url)main(process.argv.slice(2)).catch(e=>{console.error('Controlled intake stopped:',String(e.message??e).slice(0,200));process.exitCode=1})
