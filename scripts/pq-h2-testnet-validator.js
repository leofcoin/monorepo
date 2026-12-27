/** Operator-owned H2 validator process for a controlled loopback overlay.
 * No public listener, automatic reset, wallet creation, or production activation. */
import {createPrivateKey,createPublicKey,X509Certificate} from 'node:crypto'
import {constants} from 'node:fs'
import {open,mkdir,lstat,realpath,readdir} from 'node:fs/promises'
import {dirname,basename,join,resolve} from 'node:path'
import {pathToFileURL} from 'node:url'
import {createInterface} from 'node:readline'
import {parsePublicJson,readPublicJson} from './validate-pq-genesis.js'
import {verifyH2PublicTestnet} from './prepare-pq-h2-testnet.js'
import {validatePqH2Genesis} from '@leofcoin/lib/pq-h2-genesis'
import {PQ_H2_VERSION} from '@leofcoin/lib/pq-h2-profile'
import {PqH2Ledger} from '@leofcoin/chain/pq-h2-ledger'
import {PqH2ValidatorJournal} from '@leofcoin/chain/pq-h2-validator-journal'
import {PqH2PrivateConsensus} from '@leofcoin/chain/pq-h2-private-consensus'
import PqTlsClient from '@netpeer/swarm/pq-tls'
import PubSub from '@vandeurenglenn/little-pubsub'
import {exportRecord,parseIndex} from './pq-h2-certified-record.js'

const check=(x,message)=>{if(!x)throw Error(message)}
const fields=(x,keys)=>check(x&&Object.getPrototypeOf(x)===Object.prototype&&Object.keys(x).length===keys.length&&keys.every(k=>Object.hasOwn(x,k)),'Invalid operator configuration fields')
const port=n=>{check(Number.isSafeInteger(n)&&n>=1024&&n<=65535,'Invalid local overlay port');return n}
const text=bytes=>new TextDecoder('utf-8',{fatal:true}).decode(bytes)
const print=value=>console.log(JSON.stringify(value,(_,v)=>typeof v==='bigint'?v.toString():v))
async function readPrivate(path,max,secret=true){
 check(typeof path==='string'&&resolve(path)===path&&await realpath(path)===path,'Private input requires a canonical absolute file path')
 const handle=await open(path,constants.O_RDONLY|constants.O_NONBLOCK|constants.O_NOFOLLOW)
 try{
  const s=await handle.stat();check(s.isFile()&&s.nlink===1&&s.size<=max&&s.size>0&&(!secret||((s.mode&0o077)===0&&(process.getuid===undefined||s.uid===process.getuid()))),'Private input must be owner-only bounded regular file')
  const out=Buffer.alloc(max+1);let n=0
  try{while(n<out.length){const {bytesRead}=await handle.read(out,n,out.length-n,n);if(!bytesRead)break;n+=bytesRead}check(n<=max&&n===s.size,'Private input changed or exceeds bound');return Buffer.from(out.subarray(0,n))}finally{out.fill(0)}
 }finally{await handle.close()}
}
async function closeAll(driver,client,journal,ledger,wallet){
 let failure=false
 try{await driver?.close()}catch{failure=true}
 for(const store of [journal,ledger])try{await store?.close()}catch{failure=true}
 try{await client?.close()}catch{failure=true}
 wallet?.destroy();if(failure)throw Error('Operator shutdown could not verify all closures')
}
async function main(args){
 check(args.length===2&&['init','run'].includes(args[0]),'Usage: pq-h2-testnet-validator.js init|run <private operator config>')
 const mode=args[0],config= parsePublicJson(text(await readPrivate(resolve(args[1]),32768)))
 fields(config,['schema','bundleFile','expectedChainId','expectedBundleSha512','peerId','walletProfileFile','passwordFile','tlsKeyFile','dataRoot','listenPort','peerPorts','minimumTip'])
 check(config.schema==='leofcoin:h2-controlled-validator:v1','Unsupported controlled validator config')
 const wrapped=verifyH2PublicTestnet(await readPublicJson(config.bundleFile,8*1024*1024),config.expectedChainId,config.expectedBundleSha512),b=wrapped.bundle
 const self=b.validators.find(v=>v.peerId===config.peerId);check(self,'Configured validator not in pinned roster')
 check(b.policy.publicActivation===false,'Unexpected public activation')
 const artifact=Buffer.from(b.genesisBase64,'base64'),genesis=validatePqH2Genesis(artifact,config.expectedChainId)
 const listenPort=port(config.listenPort),ports=new Map();check(Array.isArray(config.peerPorts)&&config.peerPorts.length===3,'Exactly three pinned loopback forwards required')
 for(const row of config.peerPorts){fields(row,['peerId','port']);check(row.peerId!==self.peerId&&b.validators.some(v=>v.peerId===row.peerId)&&!ports.has(row.peerId),'Invalid or duplicate peer port mapping');const p=port(row.port);check(p!==listenPort&&![...ports.values()].includes(p),'Duplicate local port');ports.set(row.peerId,p)}
 const root=config.dataRoot;check(typeof root==='string'&&resolve(root)===root&&basename(root)==='lfc-h2-testnet-'+self.peerId&&await realpath(dirname(root))===dirname(root),'Explicit isolated canonical operator root required')
 let anchor
 if(config.minimumTip!==null){fields(config.minimumTip,['index','id']);check(typeof config.minimumTip.index==='string'&&/^(0|[1-9][0-9]{0,3})$/.test(config.minimumTip.index),'Invalid external minimum tip');anchor={index:BigInt(config.minimumTip.index),id:config.minimumTip.id}}
 check(mode!=='init'||!anchor,'Cannot initialize with an existing tip anchor')
 const walletDir=await realpath(process.env.LEOFCOIN_PQ_H2_WALLET_PACKAGE_DIR),manifest=JSON.parse(text(await readPrivate(join(walletDir,'package.json'),65536,false)))
 check(manifest.name==='@leofcoin/multi-wallet'&&manifest.exports?.['./pq-h2']?.import==='./exports/pq-h2-wallet.js','Explicit H2 provider required')
 const {PqH2Wallet,PQ_H2_SCHEME}=await import(pathToFileURL(join(walletDir,'exports/pq-h2-wallet.js')).href);check(PQ_H2_SCHEME==='ML-DSA-87:pure:h2-research:v1','Unexpected wallet scheme')
 let wallet=new PqH2Wallet(),ledger,journal,driver,client,rl,closing=false
 try{
  const passwordBytes=await readPrivate(config.passwordFile,4096);try{const password=text(passwordBytes).replace(/\r?\n$/,'');check(password.length>=16&&!/[\r\n]/.test(password),'Use a strong private wallet password file');await wallet.importProfile(password,parsePublicJson(text(await readPrivate(config.walletProfileFile,24000))),genesis.chainId)}finally{passwordBytes.fill(0)}
  check(wallet.selectedAccount===self.account&&wallet.chainId===genesis.chainId,'Local wallet mismatch with independently pinned validator')
  const tlsKey=await readPrivate(config.tlsKeyFile,32768),cert=new X509Certificate(self.certificate)
  try{const key=createPrivateKey(tlsKey);check(key.asymmetricKeyType==='ml-dsa-87'&&createPublicKey(key).export({format:'der',type:'spki'}).equals(cert.publicKey.export({format:'der',type:'spki'})),'Local TLS key does not match pinned leaf');check(Date.now()>=cert.validFromDate.getTime()&&Date.now()<cert.validToDate.getTime(),'Pinned TLS certificate is outside validity')
   if(mode==='init')await mkdir(root,{mode:0o700})
   const s=await lstat(root);check(s.isDirectory()&&!s.isSymbolicLink()&&(s.mode&0o077)===0&&s.uid===process.getuid()&&await realpath(root)===root,'Invalid owner-only testnet root')
   if(mode==='run')check((await readdir(root)).sort().join(',')==='journal,ledger','Missing or unexpected durable state; never auto-initialize or reset')
   const lr=join(root,'ledger'),jr=join(root,'journal')
   ledger=mode==='init'?await PqH2Ledger.create(lr,artifact,genesis.chainId):await PqH2Ledger.open(lr,artifact,genesis.chainId,anchor)
   journal=mode==='init'?await PqH2ValidatorJournal.create(jr,artifact,genesis.chainId,self.account,wallet,ledger):await PqH2ValidatorJournal.open(jr,artifact,genesis.chainId,self.account,wallet,ledger)
   if(mode==='init'){print({type:'initialized',peerId:self.peerId,chainId:genesis.chainId});return}
   globalThis.fetch=async()=>{throw Error('Controlled validator forbids external fetch')}
   const bus=new PubSub();globalThis.pubsub=bus
   const byPeer=new Map(b.validators.map(v=>[v.peerId,v.account])),byAccount=new Map(b.validators.map(v=>[v.account,v.peerId]))
   client=new PqTlsClient({network:'e0e759e2-3f0b-4d6b-9bb6-b547f655545b:private-pqh2',protocolVersion:PQ_H2_VERSION,chainId:genesis.chainId,peerId:self.peerId,stars:[],transport:{kind:'pq-tls',pqTls:{identity:{certificate:self.certificate,key:tlsKey},listen:{host:'127.0.0.1',port:listenPort},peers:b.validators.filter(v=>v.peerId!==self.peerId).map(v=>({peerId:v.peerId,host:'127.0.0.1',port:ports.get(v.peerId),servername:'localhost',certificate:v.certificate}))}}})
   await client.ready;check(client.transportSecurity.postQuantum&&client.transportSecurity.profile==='native-pinned-pq-tls-v1','Pinned native PQ transport required')
   const adapter={async send(account,bytes){const id=byAccount.get(account),peer=client.getPeer(id);check(peer?.connected&&peer.peerId===id&&peer.transportSecurity.postQuantum===true&&peer.transportSecurity.profile==='native-pinned-pq-tls-v1','Pinned peer unavailable');await peer.send(bytes)}}
   driver=await PqH2PrivateConsensus.create(genesis,wallet,ledger,journal,adapter)
   bus.subscribe('peer:data',m=>{if(closing)return;const account=byPeer.get(m.from);if(!account||m.peer!==client.getPeer(m.from)||!m.peer.transportSecurity.postQuantum||m.peer.transportSecurity.profile!=='native-pinned-pq-tls-v1')return;void driver.receive(account,m.data).catch(()=>{console.error('Controlled validator rejected an inbound message')})})
   driver.start();print({type:'ready',peerId:self.peerId,chainId:genesis.chainId,scope:'controlled-loopback-overlay',postQuantum:true})
   const stop=()=>{closing=true;rl?.close()};process.once('SIGTERM',stop);process.once('SIGINT',stop)
   rl=createInterface({input:process.stdin,output:process.stdout,terminal:Boolean(process.stdin.isTTY)});rl.on('SIGINT',stop)
   for await(const line of rl){if(closing)break;const [cmd,...args]=line.trim().split(/\s+/);if(cmd==='stop'&&!args.length){stop();break}
    try{
     if(cmd==='status'&&!args.length){const s=await driver.status();const state=s.snapshot.snapshot,balances=state.states[genesis.addresses.nativeToken].balances;print({type:'status',peerId:self.peerId,tip:s.tip,connected:Object.keys(client.connections).sort(),balances:b.validators.map(v=>({peerId:v.peerId,balance:balances[v.account]??0n,nonce:s.snapshot.nonces.find(([a])=>v.account===a)?.[1]??0})),fatal:s.fatal??null});continue}
     if(cmd==='submit'&&args.length===1){const bytes=await readPrivate(args[0],32768,false);const id=await driver.submit(bytes);print({type:'admitted',id});continue}
     if(cmd==='export'&&args.length===2){const index=parseIndex(args[0]),path=await exportRecord(ledger,genesis.chainId,index,args[1]);print({type:'exported',index,path});continue}
     throw Error('Use status, submit <absolute signed transaction file>, export <index> <absolute private directory>, or stop')
    }catch(error){print({type:'command-error',message:String(error.message??error).slice(0,200)})}
   }
  }finally{tlsKey.fill(0)}
 }finally{closing=true;rl?.close();await closeAll(driver,client,journal,ledger,wallet);print({type:'stopped',peerId:self.peerId})}
}
main(process.argv.slice(2)).catch(error=>{console.error('Controlled H2 validator stopped:',String(error.message??error).slice(0,200));process.exitCode=1})
