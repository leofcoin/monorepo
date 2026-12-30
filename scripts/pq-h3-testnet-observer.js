/** Controlled H3 observer: no wallet, journal, peer transport or network writes.
 * Only local operator record ingestion; read-only HTTP on loopback. */
import {createServer} from 'node:http'
import {createInterface} from 'node:readline'
import {basename,resolve} from 'node:path'
import {readPublicJson} from './pq-h3-public-json.js'
import {verifyH3PublicTestnet,resolveH3PublicValidators} from './prepare-pq-h3-testnet.js'
import {validatePqH3Genesis} from '@leofcoin/lib/pq-h3-genesis'
import {PqH3Ledger} from '@leofcoin/chain/pq-h3-ledger'
import {decodeRecord,encodeRecord,parseIndex,readRecordFile} from './pq-h3-certified-record.js'
const check=(x,msg)=>{if(!x)throw Error(msg)}
const fields=(x,keys)=>check(x&&Object.getPrototypeOf(x)===Object.prototype&&Object.keys(x).length===keys.length&&keys.every(k=>Object.hasOwn(x,k)),'Invalid observer configuration')
const json=x=>JSON.stringify(x,(_,v)=>typeof v==='bigint'?v.toString():v)
const print=x=>console.log(json(x))
async function main(args){
 check(args.length===2&&['init','run'].includes(args[0]),'Usage: pq-h3-testnet-observer.js init|run <config>')
 const mode=args[0],cfg=await readPublicJson(resolve(args[1]),32768)
 fields(cfg,['schema','bundleFile','expectedChainId','expectedBundleSha512','dataRoot','listenPort','minimumTip'])
 check(cfg.schema==='leofcoin:h3-controlled-observer:v1'&&typeof cfg.dataRoot==='string'&&basename(cfg.dataRoot)==='lfc-h3-observer'&&Number.isSafeInteger(cfg.listenPort)&&cfg.listenPort>=1024&&cfg.listenPort<=65535,'Invalid observer root or loopback port')
 const wrapped=verifyH3PublicTestnet(await readPublicJson(cfg.bundleFile,8*1024*1024),cfg.expectedChainId,cfg.expectedBundleSha512),b=wrapped.bundle,validators=resolveH3PublicValidators(wrapped,cfg.expectedChainId,cfg.expectedBundleSha512)
 const artifact=Buffer.from(b.genesisBase64,'base64'),genesis=validatePqH3Genesis(artifact,cfg.expectedChainId)
 let anchor
 if(cfg.minimumTip!==null){fields(cfg.minimumTip,['index','id']);anchor={index:parseIndex(cfg.minimumTip.index),id:cfg.minimumTip.id}}
 check(mode!=='init'||!anchor,'Cannot initialize with an external tip')
 globalThis.fetch=async()=>{throw Error('Observer forbids external fetch')}
 const ledger=mode==='init'?await PqH3Ledger.create(cfg.dataRoot,artifact,genesis.chainId):await PqH3Ledger.open(cfg.dataRoot,artifact,genesis.chainId,anchor)
 let server,rl,stopping=false
 const sockets=new Set()
 const status=async()=>{const s=await ledger.snapshot(),tip=await ledger.tip(),balances=s.snapshot.states[genesis.addresses.nativeToken].balances;return {type:'status',chainId:genesis.chainId,tip,...(genesis.validatorPolicy?{membership:s.membership}:{}),balances:validators.map(v=>({peerId:v.peerId,balance:balances[v.account]??0n,nonce:s.nonces.find(([a])=>v.account===a)?.[1]??0}))}}
 try{
  if(mode==='init'){print({type:'initialized',chainId:genesis.chainId});return}
  let busy=false,windowStart=0,requests=0
  server=createServer({maxHeaderSize:4096,requestTimeout:3000,headersTimeout:3000,keepAliveTimeout:1000,connectionsCheckingInterval:1000},async(req,res)=>{
   const send=(code,body,type='application/json')=>{if(res.destroyed)return;res.writeHead(code,{'Content-Type':type,'Content-Length':Buffer.byteLength(body),'Cache-Control':'no-store','X-Content-Type-Options':'nosniff','Connection':'close'});res.end(body)}
   const now=Date.now();if(now-windowStart>=1000){windowStart=now;requests=0}
   if(stopping||busy||++requests>16){send(429,'{"error":"busy"}');return}
   if(req.method!=='GET'||req.headers['transfer-encoding']||req.headers['content-length']!==undefined){send(405,'{"error":"read only"}');return}
   const match=/^\/record\/(0|[1-9][0-9]{0,3})$/.exec(req.url??'')
   if(req.url!=='/status'&&!match){send(404,'{"error":"not found"}');return}
   busy=true
   try{
    if(req.url==='/status')send(200,json(await status()))
    else {const index=parseIndex(match[1]),tip=await ledger.tip();if(index>tip.index){send(404,'{"error":"not certified"}');return}send(200,Buffer.from(encodeRecord(genesis,index,await ledger.record(index))),'application/octet-stream')}
   }catch{send(503,'{"error":"unavailable"}')}finally{busy=false}
  })
  server.maxConnections=16;server.maxRequestsPerSocket=1
  server.on('connection',socket=>{sockets.add(socket);socket.setTimeout(5000,()=>socket.destroy());const timer=setTimeout(()=>socket.destroy(),10000);socket.once('close',()=>{clearTimeout(timer);sockets.delete(socket)})})
  server.on('checkContinue',(_req,res)=>{res.writeHead(405,{'Connection':'close'});res.end()})
  await new Promise((ok,fail)=>{server.once('error',fail);server.listen(cfg.listenPort,'127.0.0.1',ok)})
  const stop=()=>{stopping=true;rl?.close()};process.once('SIGINT',stop);process.once('SIGTERM',stop)
  rl=createInterface({input:process.stdin,terminal:false});print({type:'ready',scope:'controlled-read-only-loopback',chainId:genesis.chainId})
  for await(const line of rl){if(stopping)break;const [cmd,...args]=line.trim().split(/\s+/);if(cmd==='stop'&&!args.length)break
   try{
    if(cmd==='status'&&!args.length){print(await status());continue}
    if(cmd==='ingest'&&args.length===1){const record=decodeRecord(genesis,await readRecordFile(args[0]));const result=await ledger.commit(record.input);check(result.index===record.index&&result.id===record.id,'Record acknowledgement mismatch');print({type:'certified',...result});continue}
    throw Error('Use status, ingest <absolute certified record file>, or stop')
   }catch(e){print({type:'command-error',message:String(e.message??e).slice(0,200)})}
  }
 }finally{stopping=true;rl?.close();if(server){for(const s of sockets)s.destroy();await new Promise(r=>server.close(r))}await ledger.close();print({type:'stopped'})}
}
main(process.argv.slice(2)).catch(e=>{console.error('Controlled observer stopped:',String(e.message??e).slice(0,200));process.exitCode=1})
