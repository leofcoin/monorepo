/** Operator-owned H3 validator process for a controlled loopback overlay.
 * No public listener, automatic reset, wallet creation, or production activation. */
import {resolveH3WalletPackageDir} from '@leofcoin/launch-chain/h3-profile'
import {createPrivateKey,createPublicKey,X509Certificate} from 'node:crypto'
import {constants} from 'node:fs'
import {open,mkdir,lstat,realpath,readdir} from 'node:fs/promises'
import {dirname,basename,join,resolve,relative,isAbsolute} from 'node:path'
import {pathToFileURL} from 'node:url'
import {createInterface} from 'node:readline'
import {parsePublicJson,readPublicJson} from './pq-h3-public-json.js'
import {verifyH3PublicTestnet,resolveH3PublicValidators} from './prepare-pq-h3-testnet.js'
import {validatePqH3Genesis} from '@leofcoin/lib/pq-h3-genesis'
import {PQ_H3_VERSION} from '@leofcoin/lib/pq-h3-profile'
import {PqH3Ledger} from '@leofcoin/chain/pq-h3-ledger'
import {PqH3ValidatorJournal} from '@leofcoin/chain/pq-h3-validator-journal'
import {PqH3PrivateConsensus} from '@leofcoin/chain/pq-h3-private-consensus'
import PubSub from '@vandeurenglenn/little-pubsub'
import {exportRecord,parseIndex} from './pq-h3-certified-record.js'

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
/** Same operator process, separate opt-in genesis; existing Swarm Star
 * discovers encrypted sessions, wallet challenge authenticates account. */
async function discovered(mode,config,shell){
 fields(config,['schema','genesisFile','expectedChainId','account','walletProfileFile','passwordFile','dataRoot','stars','allowLoopback','minimumTip'])
 const artifact=await readPrivate(config.genesisFile,4*1024*1024,false),genesis=validatePqH3Genesis(artifact,config.expectedChainId)
 check(genesis.validatorPolicy&&typeof config.allowLoopback==='boolean','Explicit H3 admission genesis required')
 const root=config.dataRoot
 check(typeof root==='string'&&resolve(root)===root&&basename(root)==='lfc-h3-discovered-'+config.account&&await realpath(dirname(root))===dirname(root),'Explicit isolated canonical operator root required')
 let anchor
 if(config.minimumTip!==null){fields(config.minimumTip,['index','id']);check(typeof config.minimumTip.index==='string'&&/^(0|[1-9][0-9]{0,15})$/.test(config.minimumTip.index),'Invalid external minimum tip');anchor={index:BigInt(config.minimumTip.index),id:config.minimumTip.id}}
 check(mode!=='init'||!anchor,'Cannot initialize with an existing tip anchor')
 const walletDir=await resolveH3WalletPackageDir(),manifest=JSON.parse(text(await readPrivate(join(walletDir,'package.json'),65536,false)))
 check(manifest.name==='@leofcoin/multi-wallet'&&manifest.exports?.['./pq-h3']?.import==='./exports/pq-h3-wallet.js','Explicit H3 provider required')
 const {PqH3Wallet,PQ_H3_SCHEME}=await import(pathToFileURL(join(walletDir,'exports/pq-h3-wallet.js')).href)
 check(PQ_H3_SCHEME==='ML-DSA-87:pure:h3-research:v1','Unexpected wallet scheme')
 const wallet=new PqH3Wallet();let ledger,journal,driver,client,rl,closing=false,priorityTimer,checkpoint
 try{
  const passwordBytes=await readPrivate(config.passwordFile,4096);try{const password=text(passwordBytes).replace(/\r?\n$/,'');check(password.length>=16&&!/[\r\n]/.test(password),'Use a strong private wallet password file');await wallet.importProfile(password,parsePublicJson(text(await readPrivate(config.walletProfileFile,24000))),genesis.chainId)}finally{passwordBytes.fill(0)}
  check(wallet.selectedAccount===config.account&&typeof wallet.authorizeValidatorPeer==='function','Local wallet mismatch or lacks typed peer authorization')
  if(mode==='init')await mkdir(root,{mode:0o700})
  const st=await lstat(root);check(st.isDirectory()&&!st.isSymbolicLink()&&(st.mode&0o077)===0&&st.uid===process.getuid()&&await realpath(root)===root,'Invalid owner-only testnet root')
  if(mode==='run')check((await readdir(root)).sort().join(',')==='journal,ledger','Missing or unexpected durable state; never auto-initialize')
  ledger=mode==='init'?await PqH3Ledger.create(join(root,'ledger'),artifact,genesis.chainId):await PqH3Ledger.open(join(root,'ledger'),artifact,genesis.chainId,anchor)
  journal=mode==='init'?await PqH3ValidatorJournal.create(join(root,'journal'),artifact,genesis.chainId,config.account,wallet,ledger):await PqH3ValidatorJournal.open(join(root,'journal'),artifact,genesis.chainId,config.account,wallet,ledger)
  if(mode==='init'){print({type:'initialized',account:config.account,chainId:genesis.chainId});return}
  const {openH3PeerLink}=await import('../packages/node/src/pq-h3-peer/link-native.js')
  const {encodeH3LedgerRecord}=await import('@leofcoin/chain/pq-h3-ledger')
  globalThis.pubsub=new PubSub()
  let certifiedTip=await ledger.tip(),nextCheckpointFetch=0
  const replica={chainId:genesis.chainId,checkpointForPeer:()=>ledger.checkpointForPeer(),get tip(){return certifiedTip.index>=0n?certifiedTip:null},get savedCheckpointHeight(){return ledger.checkpointForPeer()?.proof.height??-1n},saveCheckpoint:artifact=>ledger.saveCheckpoint(artifact),get count(){return ledger.tip().then(t=>Number(t.index+1n))},async record(index){const tip=await ledger.tip();if(BigInt(index)>tip.index)return undefined;return encodeH3LedgerRecord(genesis,await ledger.record(BigInt(index)))}}
  let priority=[...genesis.committee]
  const updatePriority=async()=>{try{certifiedTip=await ledger.tip();if(checkpoint&&client&&Date.now()>=nextCheckpointFetch){nextCheckpointFetch=Date.now()+60000;const peer=client.peers[0];if(peer)void client.fetchCheckpoint(peer).catch(()=>{})}const s=await ledger.snapshot();priority=[...new Set([...s.membership.committee,...s.membership.candidates.map(c=>c.account)])]}catch{priority=[...genesis.committee]}}
  await updatePriority();priorityTimer=setInterval(()=>void updatePriority(),2000)
  client=await openH3PeerLink({replica,genesisBytes:artifact,expectedChainId:genesis.chainId,stars:config.stars,allowLoopback:config.allowLoopback,validator:{wallet,priorityAccounts:()=>priority,receive:(account,bytes)=>driver?.receive(account,bytes),submit:bytes=>{if(!driver||closing)throw Error('Validator not ready');return driver.submit(bytes)},attestCurrentTip:(index,id,prove)=>{if(!driver||closing)throw Error('Validator not ready');return driver.attestCurrentTip(index,id,prove)}}})
  const {H3CheckpointCoordinator}=await import('@leofcoin/chain/pq-h3-checkpoint-coordinator'),{encodePqH3PrivateWire}=await import('@leofcoin/chain/pq-h3-private-consensus')
  checkpoint=await H3CheckpointCoordinator.create(genesis,ledger,journal,{accounts:()=>client.authenticatedAccounts(),send:(account,bytes)=>client.sendValidator(account,encodePqH3PrivateWire(genesis,{kind:'checkpoint',bytes}))})
  driver=await PqH3PrivateConsensus.create(genesis,wallet,ledger,journal,{authenticatedAccounts:()=>client.authenticatedAccounts(),send:(account,bytes)=>client.sendValidator(account,bytes),...(checkpoint?{checkpoint}:{})})
  driver.start();print({type:'ready',peerId:client.peerId,account:config.account,chainId:genesis.chainId,scope:'experimental-wallet-authenticated-h3',postQuantum:true})
  let stopped;const stop=()=>{closing=true;rl?.close();stopped?.()};process.once('SIGTERM',stop);process.once('SIGINT',stop)
  if(!shell){await new Promise(resolve=>{stopped=resolve;if(closing)resolve()});return}
  rl=createInterface({input:process.stdin,output:process.stdout,terminal:Boolean(process.stdin.isTTY)});rl.on('SIGINT',stop)
  for await(const line of rl){if(closing)break;const [cmd,...args]=line.trim().split(/\s+/);if(cmd==='stop'&&!args.length){stop();break}
   try{
    if(cmd==='status'&&!args.length){const s=await driver.status();print({type:'status',peerId:client.peerId,account:config.account,tip:s.tip,connected:client.authenticatedAccounts(),validatorActive:s.validatorActive,membership:s.snapshot.membership,...(s.snapshot.contracts?{contracts:s.snapshot.contracts}:{}),...(s.snapshot.gatewayAccess?{gatewayAccess:s.snapshot.gatewayAccess}:{}),balances:s.snapshot.snapshot.states[genesis.addresses.nativeToken].balances,fatal:s.fatal});continue}
    if(cmd==='submit'&&args.length===1){const bytes=await readPrivate(args[0],32768,false);print({type:'admitted',id:await driver.submit(bytes)});continue}
    if(cmd==='export'&&args.length===2){const index=parseIndex(args[0]);print({type:'exported',index,path:await exportRecord(ledger,genesis,index,args[1])});continue}
    if(cmd==='compact-journal'&&args.length===1){const result=await journal.compactFinalized(parseIndex(args[0]));print({type:'journal-compacted',...result});continue}
    if(cmd==='reclaim-journal-disk'&&!args.length){await journal.reclaimFinalizedDisk();print({type:'journal-disk-reclaimed'});continue}
    throw Error('Use status, submit, export, compact-journal <finalized height>, reclaim-journal-disk or stop')
   }catch(error){print({type:'command-error',message:String(error.message??error).slice(0,200)})}
  }
 }finally{closing=true;checkpoint?.close();clearInterval(priorityTimer);rl?.close();await closeAll(driver,client,journal,ledger,wallet);print({type:'stopped',account:config.account})}
}
export async function runH3Operator(args,{shell=true}={}){
 check(args.length===2&&['init','run'].includes(args[0]),'Usage: pq-h3-testnet-validator.js init|run <private operator config>')
 const mode=args[0],config= parsePublicJson(text(await readPrivate(resolve(args[1]),32768)))
 if(config.schema==='leofcoin:h3-discovered-validator:v1')return discovered(mode,config,shell)
 fields(config,['schema','bundleFile','expectedChainId','expectedBundleSha512','peerId','walletProfileFile','passwordFile','tlsKeyFile','dataRoot','listenPort','peerPorts','minimumTip'])
 check(config.schema==='leofcoin:h3-controlled-validator:v1','Unsupported controlled validator config')
 const wrapped=verifyH3PublicTestnet(await readPublicJson(config.bundleFile,8*1024*1024),config.expectedChainId,config.expectedBundleSha512),b=wrapped.bundle,validators=resolveH3PublicValidators(wrapped,config.expectedChainId,config.expectedBundleSha512)
 const self=validators.find(v=>v.peerId===config.peerId);check(self,'Configured validator not in pinned roster')
 check(b.policy.publicActivation===false,'Unexpected public activation')
 const artifact=Buffer.from(b.genesisBase64,'base64'),genesis=validatePqH3Genesis(artifact,config.expectedChainId)
 const listenPort=port(config.listenPort),ports=new Map();check(Array.isArray(config.peerPorts)&&config.peerPorts.length===validators.length-1,'Exactly one pinned loopback forward per other configured peer required')
 for(const row of config.peerPorts){fields(row,['peerId','port']);check(row.peerId!==self.peerId&&validators.some(v=>v.peerId===row.peerId)&&!ports.has(row.peerId),'Invalid or duplicate peer port mapping');const p=port(row.port);check(p!==listenPort&&![...ports.values()].includes(p),'Duplicate local port');ports.set(row.peerId,p)}
 const root=config.dataRoot;check(typeof root==='string'&&resolve(root)===root&&basename(root)==='lfc-h3-testnet-'+self.peerId&&await realpath(dirname(root))===dirname(root),'Explicit isolated canonical operator root required')
 let anchor
 if(config.minimumTip!==null){fields(config.minimumTip,['index','id']);check(typeof config.minimumTip.index==='string'&&/^(0|[1-9][0-9]{0,15})$/.test(config.minimumTip.index),'Invalid external minimum tip');anchor={index:BigInt(config.minimumTip.index),id:config.minimumTip.id}}
 check(mode!=='init'||!anchor,'Cannot initialize with an existing tip anchor')
 const walletDir=await resolveH3WalletPackageDir(),manifest=JSON.parse(text(await readPrivate(join(walletDir,'package.json'),65536,false)))
 check(manifest.name==='@leofcoin/multi-wallet'&&manifest.exports?.['./pq-h3']?.import==='./exports/pq-h3-wallet.js','Explicit H3 provider required')
 const {PqH3Wallet,PQ_H3_SCHEME}=await import(pathToFileURL(join(walletDir,'exports/pq-h3-wallet.js')).href);check(PQ_H3_SCHEME==='ML-DSA-87:pure:h3-research:v1','Unexpected wallet scheme')
 let wallet=new PqH3Wallet(),ledger,journal,driver,client,rl,closing=false
 try{
  const passwordBytes=await readPrivate(config.passwordFile,4096);try{const password=text(passwordBytes).replace(/\r?\n$/,'');check(password.length>=16&&!/[\r\n]/.test(password),'Use a strong private wallet password file');await wallet.importProfile(password,parsePublicJson(text(await readPrivate(config.walletProfileFile,24000))),genesis.chainId)}finally{passwordBytes.fill(0)}
  check(wallet.selectedAccount===self.account&&wallet.chainId===genesis.chainId,'Local wallet mismatch with independently pinned validator')
  const tlsKey=await readPrivate(config.tlsKeyFile,32768),cert=new X509Certificate(self.certificate)
  try{const key=createPrivateKey(tlsKey);check(key.asymmetricKeyType==='ml-dsa-87'&&createPublicKey(key).export({format:'der',type:'spki'}).equals(cert.publicKey.export({format:'der',type:'spki'})),'Local TLS key does not match pinned leaf');check(Date.now()>=cert.validFromDate.getTime()&&Date.now()<cert.validToDate.getTime(),'Pinned TLS certificate is outside validity')
   if(mode==='init')await mkdir(root,{mode:0o700})
   const s=await lstat(root);check(s.isDirectory()&&!s.isSymbolicLink()&&(s.mode&0o077)===0&&s.uid===process.getuid()&&await realpath(root)===root,'Invalid owner-only testnet root')
   if(mode==='run')check((await readdir(root)).sort().join(',')==='journal,ledger','Missing or unexpected durable state; never auto-initialize or reset')
   const lr=join(root,'ledger'),jr=join(root,'journal')
   ledger=mode==='init'?await PqH3Ledger.create(lr,artifact,genesis.chainId):await PqH3Ledger.open(lr,artifact,genesis.chainId,anchor)
   journal=mode==='init'?await PqH3ValidatorJournal.create(jr,artifact,genesis.chainId,self.account,wallet,ledger):await PqH3ValidatorJournal.open(jr,artifact,genesis.chainId,self.account,wallet,ledger)
   if(mode==='init'){print({type:'initialized',peerId:self.peerId,chainId:genesis.chainId});return}
   globalThis.fetch=async()=>{throw Error('Controlled validator forbids external fetch')}
   // Main's newer transport remains untouched. H3 admits only a separately
   // qualified native pinned PQ TLS provider, never the default or legacy path.
   const transportDir=await realpath(process.env.LEOFCOIN_PQ_H3_TRANSPORT_PACKAGE_DIR),transportManifest=JSON.parse(text(await readPrivate(join(transportDir,'package.json'),65536,false)))
   const transportExport=transportManifest.exports?.['./pq-tls'];const transportEntry=typeof transportExport==='string'?transportExport:transportExport?.node?.import??transportExport?.import
   check(transportManifest.name==='@netpeer/swarm'&&typeof transportEntry==='string'&&transportEntry.startsWith('./'),'Explicit qualified native H3 transport provider required')
   const resolvedTransport=await realpath(join(transportDir,transportEntry)),transportRelative=relative(transportDir,resolvedTransport)
   check(transportRelative&&transportRelative!=='..'&&!transportRelative.startsWith('../')&&!isAbsolute(transportRelative),'H3 transport entry escapes package')
   const {default:PqTlsClient}=await import(pathToFileURL(resolvedTransport).href);check(typeof PqTlsClient==='function','Invalid H3 transport provider')
   const bus=new PubSub();globalThis.pubsub=bus
   const byPeer=new Map(validators.map(v=>[v.peerId,v.account])),byAccount=new Map(validators.map(v=>[v.account,v.peerId]))
   client=new PqTlsClient({network:'e0e759e2-3f0b-4d6b-9bb6-b547f655545b:private-pqh3',protocolVersion:PQ_H3_VERSION,chainId:genesis.chainId,peerId:self.peerId,stars:[],transport:{kind:'pq-tls',pqTls:{identity:{certificate:self.certificate,key:tlsKey},listen:{host:'127.0.0.1',port:listenPort},peers:validators.filter(v=>v.peerId!==self.peerId).map(v=>({peerId:v.peerId,host:'127.0.0.1',port:ports.get(v.peerId),servername:'localhost',certificate:v.certificate}))}}})
   await client.ready;check(client.transportSecurity.postQuantum&&client.transportSecurity.profile==='native-pinned-pq-tls-v1','Pinned native PQ transport required')
   const adapter={...(genesis.validatorPolicy?{peerAccounts:validators.map(v=>v.account)}:{}),async send(account,bytes){const id=byAccount.get(account),peer=client.getPeer(id);check(peer?.connected&&peer.peerId===id&&peer.transportSecurity.postQuantum===true&&peer.transportSecurity.profile==='native-pinned-pq-tls-v1','Pinned peer unavailable');await peer.send(bytes)}}
   driver=await PqH3PrivateConsensus.create(genesis,wallet,ledger,journal,adapter)
   bus.subscribe('peer:data',m=>{if(closing)return;const account=byPeer.get(m.from);if(!account||m.peer!==client.getPeer(m.from)||!m.peer.transportSecurity.postQuantum||m.peer.transportSecurity.profile!=='native-pinned-pq-tls-v1')return;void driver.receive(account,m.data).catch(()=>{console.error('Controlled validator rejected an inbound message')})})
   driver.start();print({type:'ready',peerId:self.peerId,chainId:genesis.chainId,scope:'controlled-loopback-overlay',postQuantum:true})
   let stopped;const stop=()=>{closing=true;rl?.close();stopped?.()};process.once('SIGTERM',stop);process.once('SIGINT',stop)
  if(!shell){await new Promise(resolve=>{stopped=resolve;if(closing)resolve()});return}
   rl=createInterface({input:process.stdin,output:process.stdout,terminal:Boolean(process.stdin.isTTY)});rl.on('SIGINT',stop)
   for await(const line of rl){if(closing)break;const [cmd,...args]=line.trim().split(/\s+/);if(cmd==='stop'&&!args.length){stop();break}
    try{
     if(cmd==='status'&&!args.length){const s=await driver.status();const state=s.snapshot.snapshot,balances=state.states[genesis.addresses.nativeToken].balances;print({type:'status',peerId:self.peerId,tip:s.tip,connected:Object.keys(client.connections).sort(),...(s.snapshot.contracts?{contracts:s.snapshot.contracts}:{}),...(s.snapshot.gatewayAccess?{gatewayAccess:s.snapshot.gatewayAccess}:{}),balances:validators.map(v=>({peerId:v.peerId,balance:balances[v.account]??0n,nonce:s.snapshot.nonces.find(([a])=>v.account===a)?.[1]??0})),fatal:s.fatal??null,...(genesis.validatorPolicy?{validatorActive:s.validatorActive,membership:s.snapshot.membership}:{} )});continue}
     if(cmd==='submit'&&args.length===1){const bytes=await readPrivate(args[0],32768,false);const id=await driver.submit(bytes);print({type:'admitted',id});continue}
     if(cmd==='export'&&args.length===2){const index=parseIndex(args[0]),path=await exportRecord(ledger,genesis,index,args[1]);print({type:'exported',index,path});continue}
     throw Error('Use status, submit <absolute signed transaction file>, export <index> <absolute private directory>, or stop')
    }catch(error){print({type:'command-error',message:String(error.message??error).slice(0,200)})}
   }
  }finally{tlsKey.fill(0)}
 }finally{closing=true;rl?.close();await closeAll(driver,client,journal,ledger,wallet);print({type:'stopped',peerId:self.peerId})}
}
if(process.argv[1] && pathToFileURL(await realpath(process.argv[1]).catch(()=>resolve(process.argv[1]))).href===import.meta.url)runH3Operator(process.argv.slice(2)).catch(error=>{console.error('Controlled H3 validator stopped:',String(error.message??error).slice(0,200));process.exitCode=1})
