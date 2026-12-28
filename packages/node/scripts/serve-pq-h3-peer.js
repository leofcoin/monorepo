/** Native full-record H3 peer: joins the same SPQ Swarm namespace as browsers.
 * It has no wallet, HTTP listener, validator key or signing authority. It replays
 * each exact certified record before serving it; signed peer submissions enter
 * a bounded local spool for the validator's separate verification/admission. */
import {constants} from 'node:fs'
import {open,realpath,readdir} from 'node:fs/promises'
import {resolve,join} from 'node:path'
import {fileURLToPath,pathToFileURL} from 'node:url'
import {H3PeerReplica,H3_PEER_RECORD_MAX} from '../src/pq-h3-peer/replica.js'
import {openH3PeerLink} from '../src/pq-h3-peer/link-native.js'
async function bounded(path,max){
 if(resolve(path)!==path||await realpath(path)!==path)throw Error('Explicit canonical public artifact path required')
 const f=await open(path,constants.O_RDONLY|constants.O_NONBLOCK|constants.O_NOFOLLOW)
 try{const s=await f.stat();if(!s.isFile()||s.size<1||s.size>max)throw Error('Invalid bounded artifact');const b=Buffer.alloc(s.size);let at=0;while(at<b.length){const {bytesRead}=await f.read(b,at,b.length-at,at);if(!bytesRead)break;at+=bytesRead}if(at!==b.length)throw Error('Artifact changed');return b}finally{await f.close()}
}
const sleep=ms=>new Promise(r=>setTimeout(r,ms))
async function main(){
 if(process.argv.length!==3)throw Error('Usage: serve-pq-h3-peer.js /absolute/peer-config.json')
 const cfg=JSON.parse((await bounded(resolve(process.argv[2]),16000)).toString())
 if(!cfg||Object.keys(cfg).sort().join(',')!=='chainId,genesisFile,inboxDir,recordDir,star')throw Error('Invalid exact H3 peer configuration')
 for(const d of [cfg.inboxDir,cfg.recordDir])if(resolve(d)!==d||await realpath(d)!==d)throw Error('Explicit canonical peer directory required')
 const genesisBytes=await bounded(cfg.genesisFile,4*1024*1024),replica=await H3PeerReplica.open({genesisBytes,expectedChainId:cfg.chainId,workerURL:fileURLToPath(import.meta.resolve('@leofcoin/workers/machine-worker'))})
 let link,stopping=false
 process.once('SIGINT',()=>stopping=true);process.once('SIGTERM',()=>stopping=true)
 try{
  const append=async()=>{
   let names=new Set(await readdir(cfg.recordDir))
   while(names.has('block-'+String(replica.count).padStart(4,'0')+'.bin')){
    const name='block-'+String(replica.count).padStart(4,'0')+'.bin'
    await replica.append(await bounded(join(cfg.recordDir,name),H3_PEER_RECORD_MAX))
    if(stopping)break
   }
  }
  await append()
  if(!replica.tip)throw Error('At least one independently verified record required')
  link=await openH3PeerLink({replica,genesisBytes,expectedChainId:cfg.chainId,stars:[cfg.star],allowLoopback:cfg.star.startsWith('ws://127.0.0.1:'),acceptTransfers:true})
  console.log(JSON.stringify({type:'ready',peerId:link.peerId,chainId:cfg.chainId,tip:String(replica.tip.index),scope:'H3 peer, no HTTP backend'}))
  let previous=replica.count
  while(!stopping){
   await append()
   if(replica.count!==previous){previous=replica.count;console.log(JSON.stringify({type:'verified',index:String(replica.tip.index),id:replica.tip.id}))}
   const names=await readdir(cfg.inboxDir)
   let capacity=32-names.filter(n=>/^tx-[0-9a-f]{128}\.bin$/.test(n)).length
   for(const transfer of link.queuedTransfers){
    if(capacity<=0)break
    const id=transfer.id.slice(-128);if(!/^[a-f0-9]{128}$/.test(id))throw Error('Invalid signed transfer identifier')
    const bytes=link.takeTransfer(transfer.id);if(!bytes)continue
    const path=join(cfg.inboxDir,'tx-'+id+'.bin')
    try{const f=await open(path,constants.O_CREAT|constants.O_EXCL|constants.O_WRONLY|constants.O_NOFOLLOW,0o600);try{await f.writeFile(bytes);await f.sync()}finally{await f.close()};capacity--;console.log(JSON.stringify({type:'queued',id:transfer.id,finalized:false}))}catch(e){if(e.code!=='EEXIST')throw e}
   }
   await sleep(1000)
  }
 }finally{await link?.close();replica.close()}
}
if(process.argv[1]&&pathToFileURL(resolve(process.argv[1])).href===import.meta.url)main().catch(e=>{console.error('H3 peer stopped: '+String(e.message).slice(0,200));process.exitCode=1})
