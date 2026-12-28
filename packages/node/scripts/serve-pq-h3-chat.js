/** Explicit controlled chat gateway operator entry point. Dedicated chat TLS
 * identities only. No listener on public interfaces and no validator role. */
import {lstat,readFile,realpath} from 'node:fs/promises'
import {isAbsolute} from 'node:path'
import {validatePqH3Genesis} from '@leofcoin/lib/pq-h3-genesis'
import {openH3ChatBridge} from './pq-h3-chat-bridge.js'
import {servePqWallet} from './serve-pq-wallet.js'
async function bounded(path,max,secret=false){
  if(typeof path!=='string'||!isAbsolute(path)||await realpath(path)!==path)throw Error('Use an absolute canonical operator file path')
  const s=await lstat(path)
  if(!s.isFile()||s.size<1||s.size>max||secret&&(s.uid!==process.getuid()||(s.mode&0o077)!==0))throw Error('Invalid bounded operator file or private key permissions')
  return readFile(path)
}
const exact=(x,keys)=>{if(!x||typeof x!=='object'||Array.isArray(x)||Object.keys(x).sort().join(',')!==keys)throw Error('Invalid exact chat gateway configuration');return x}
const port=x=>{if(!Number.isSafeInteger(x)||x<1024||x>65535)throw Error('Invalid chat gateway port');return x}
async function main(){
  if(process.argv.length!==3)throw Error('Usage: node scripts/serve-pq-h3-chat.js /absolute/chat-gateway.json')
  const cfg=exact(JSON.parse((await bounded(process.argv[2],16000)).toString('utf8')),'certificateFile,chainId,genesisFile,keyFile,listenPort,peerId,remote,walletPort')
  const remote=exact(cfg.remote,'certificateFile,peerId,port')
  validatePqH3Genesis(new Uint8Array(await bounded(cfg.genesisFile,4*1024*1024)),cfg.chainId)
  const key=await bounded(cfg.keyFile,32768,true)
  let bridge,server
  try{
    bridge=await openH3ChatBridge({chainId:cfg.chainId,peerId:cfg.peerId,listenPort:port(cfg.listenPort),identity:{key,certificate:await bounded(cfg.certificateFile,32768)},remote:{peerId:remote.peerId,port:port(remote.port),certificate:await bounded(remote.certificateFile,32768),host:'127.0.0.1',servername:'localhost'}})
    server=await servePqWallet({port:port(cfg.walletPort),chatChainId:cfg.chainId,chatBridge:bridge})
    console.log('Controlled H3 chat wallet at http://127.0.0.1:'+server.address().port+'/; dedicated pinned PQ peer only.')
    await new Promise(resolve=>{process.once('SIGINT',resolve);process.once('SIGTERM',resolve)})
  }finally{key.fill(0);if(server)await new Promise(r=>server.close(r));await bridge?.close()}
}
main().catch(e=>{console.error('Controlled chat gateway stopped: '+String(e.message).slice(0,200));process.exitCode=1})
