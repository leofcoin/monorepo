/** H3 native peer node and explicit transfer command share the independently
 * replayed chain-scoped disk cache. No endpoint listeners or legacy fallback. */
import {readFile,lstat} from 'node:fs/promises'
import {homedir} from 'node:os'
import {resolve,join} from 'node:path'
import {openNativeCertifiedRecordStorage} from './h3-record-store.js'
import {fileURLToPath} from 'node:url'
import {setTimeout as delay} from 'node:timers/promises'
import PubSub from '@vandeurenglenn/little-pubsub'
import {publicGenesisBase64,publicChainId,publicStars} from '@leofcoin/lib/pq-h3-public-profile'
import {validatePqH3Genesis} from '@leofcoin/lib/pq-h3-genesis'
import {assertPqH3Address} from '@leofcoin/lib/pq-h3-address'
import {H3PeerReplica} from '../../../packages/node/src/pq-h3-peer/replica.js'
import {openH3PeerLink} from '../../../packages/node/src/pq-h3-peer/link-native.js'
import {verifiedFreshH3Tip} from '../../../packages/node/src/pq-h3-peer/link.js'
import {runH3WalletCli,ownerRoot} from './h3-profile.js'
import {createH3GatewayContractContext} from './h3-gateway-contract.js'
import {h3GatewayEnabledAt} from '@leofcoin/lib/pq-h3-gateway-access'
import {runH3Transfer,h3MerchantAccount,runH3MerchantBillingTick} from './h3-transfer.js'
import {h3PaymentsEnabledAt} from '@leofcoin/lib/pq-h3-payment-policy'
import {assertPqH3Id} from '@leofcoin/lib/pq-h3-profile'
import {openNativePeerPairing} from './h3-native-peer-pairing.js'
import {openH3NodeGateway} from './h3-gateway.js'
import type {CliOptions} from './cli-options.js'
export async function runH3ObserverCli(options:CliOptions){
 if(options.command==='transfer'){
  if(options.positionals.length!==2)throw Error('Usage: leofcoin transfer <lfc:address> <whole base units>')
  assertPqH3Address(options.positionals[0])
 }else if(options.command==='gateway'){
  if(!['register','grant','revoke','status'].includes(options.positionals[0])||options.positionals.length!==(['grant','revoke'].includes(options.positionals[0])?2:1))throw Error('Usage: leofcoin gateway register | grant <wallet> | revoke <wallet> | status')
 }else if(options.command==='mandate'){
  const [action,id,period,amount]=options.positionals
  if(action==='status'&&options.positionals.length===1){}else if(action==='charge'&&options.positionals.length===4&&/^\d+$/.test(period)&&/^[1-9]\d{0,77}$/.test(amount))assertPqH3Id(id,'transaction');else throw Error('Usage: leofcoin mandate status | charge <id> <period> <whole base units>')
 }else if(options.command==='balance'){
  if(options.positionals.length!==1)throw Error('Usage: leofcoin balance <lfc:address>')
  assertPqH3Address(options.positionals[0])
 }else if(options.positionals.length)throw Error('Unexpected H3 node arguments')
 const chainId=options.chainId??publicChainId
 let bytes=Buffer.from(publicGenesisBase64,'base64'),stars=options.stars??[...publicStars]
 if(options.genesisFile){
  if(!options.chainId||!options.experimentalPqNetwork||!options.stars?.length)throw Error('Custom H3 node requires explicit genesis, chain ID, experimental flag and Star')
  const st=await lstat(options.genesisFile)
  if(!st.isFile()||st.size>4*1024*1024)throw Error('Invalid bounded genesis file')
  bytes=await readFile(options.genesisFile)
 }else if(chainId!==publicChainId)throw Error('Use the explicit genesis for a custom chain')
 const g=validatePqH3Genesis(bytes,chainId)
 if(options.command==='transfer'||(options.command==='gateway'||options.command==='mandate')&&options.positionals[0]!=='status'){if(!stars.length)throw Error('H3 transfer requires authenticated peers');await ownerRoot(resolve(homedir(),options.root??'.leofcoin/h3-lfc'))}
 if(options.command==='node')await runH3WalletCli({command:'account',positionals:[],root:options.root,passwordFile:options.passwordFile,chainId,httpPort:false,wsPort:false,shell:false})
 globalThis.pubsub=new PubSub()
 const recordStorage=await openNativeCertifiedRecordStorage(join(resolve(homedir(),options.root??'.leofcoin/h3-lfc'),'certified',g.chainId.slice(-128)))
 const tty=process.stderr.isTTY
 let verified=0,total:number|null=null,peers=0,replayReportAt=0,replayActive=true
 const reportReplay=(force=false)=>{const now=Date.now();if(replayActive&&tty&&(force||now-replayReportAt>=1000)){replayReportAt=now;process.stderr.write(`Verifying local certified history: ${verified}/${total??'…'} records; ${peers} authenticated peers\n`)}}
 if(tty)process.stderr.write('Verifying local certified history; discovering authenticated PQ peers…\n')
 const replicaReady=H3PeerReplica.open({genesisBytes:bytes,expectedChainId:g.chainId,recordStorage,workerURL:fileURLToPath(import.meta.resolve('@leofcoin/workers/machine-worker')),onReplayProgress:(done:number,stored:number)=>{verified=done;total=stored;reportReplay(done===stored)}})
 const linkReady=stars.length?openH3PeerLink({replicaReady,genesisBytes:bytes,expectedChainId:g.chainId,stars,allowLoopback:Boolean(options.genesisFile&&options.experimentalPqNetwork),onDiscovery:(ids:string[])=>{peers=ids.length;reportReplay()}}):Promise.resolve(undefined)
 let replica,link
 try{[replica,link]=await Promise.all([replicaReady,linkReady])}catch(error){replayActive=false;void replicaReady.then((value:{close():void})=>value.close()).catch(()=>{});void linkReady.then((value:{close():Promise<void>}|undefined)=>value?.close()).catch(()=>{});throw error}
 replayActive=false
 if(tty)process.stderr.write(`Local certified history verified; ${link?.peers.length??0} authenticated peers. Checking for missing records…\n`)
 let pairing:Awaited<ReturnType<typeof openNativePeerPairing>>|undefined
 let gateway:Awaited<ReturnType<typeof openH3NodeGateway>>,stopped=false
 const root=resolve(homedir(),options.root??'.leofcoin/h3-lfc'),contract=createH3GatewayContractContext(g,replica,root,options.passwordFile)
 const isContractTarget=options.gatewayClient?.startsWith('lfc:')||options.gatewayExit&&!options.gatewayAllow?.length
 const usesContract=Boolean(isContractTarget||options.gatewayUi)
 let gatewayDeferred=Boolean(isContractTarget)
 const stop=()=>{stopped=true}
 process.once('SIGINT',stop);process.once('SIGTERM',stop)
 try{
  if(options.command==='transfer'||(options.command==='gateway'||options.command==='mandate')&&options.positionals[0]!=='status'){await runH3Transfer({options,genesis:g,replica,link,stopped:()=>stopped});return}
  if(options.command==='node'){
   process.stdout.write(`H3 node (read-only, required PQ peer sessions): ${g.chainId}\n`)
   if(options.nodeUi){
    if(!link)throw Error('Native peer discovery is required for browser pairing')
    await ownerRoot(root)
    pairing=await openNativePeerPairing({root,peerId:link.peerId,chainId:g.chainId})
    process.stdout.write(`Browser node pairing file (private): ${pairing.pairingFile}\nOpen Settings → Local native node on https://node.leofcoin.org; paste the current pairingUrl from this file.\n`)
   }
   if(options.gateway||options.gatewayClient||options.gatewayExit){
    const root=resolve(homedir(),options.root??'.leofcoin/h3-lfc');await ownerRoot(root)
    if(!gatewayDeferred)gateway=await openH3NodeGateway(options,root,stars,Boolean(options.genesisFile&&options.experimentalPqNetwork),contract)
   }
  }
  let billingAccount:string|undefined,nextBilling=0
  if(options.autoBilling){billingAccount=await h3MerchantAccount(options,g);process.stdout.write('Automatic authorized monthly merchant charges enabled (testnet only; certified policy required).\n')}
  let previous='',deadline=Date.now()+60000,lastProgressAt=0
  while(!stopped){
   const before=replica.count;let syncedCount=-1
   for(const id of (link?.peers??[]).slice(0,5))try{if(await link.syncFrom(id))syncedCount=replica.count}catch{}
   const synced=syncedCount===replica.count
   if(replica.count>before)deadline=Date.now()+60000
   if(synced&&replica.tip&&usesContract&&h3GatewayEnabledAt(g,replica.tip.index)){if(contract.needsFreshness()){const evidence=await link?.attestFreshTip();contract.update(evidence);if(evidence&&contract.fresh())process.stdout.write(`Gateway certified quorum: height ${evidence.index}\n`)}if(gatewayDeferred&&contract.fresh()){gatewayDeferred=false;gateway=await openH3NodeGateway(options,root,stars,Boolean(options.genesisFile&&options.experimentalPqNetwork),contract)}}
   if(gatewayDeferred&&Date.now()>deadline)throw Error('No active fresh certified gateway contract')
   if(!synced&&process.stderr.isTTY&&Date.now()-lastProgressAt>=2000){lastProgressAt=Date.now();process.stderr.write(link?.peers.length?`Verifying certified history: ${replica.count} records; ${link.peers.length} peers\n`:'Waiting for compatible authenticated peers…\n')}
   if(synced&&replica.tip&&billingAccount&&h3PaymentsEnabledAt(g,replica.tip.index)&&Date.now()>=nextBilling){
    nextBilling=Date.now()+60000
    try{if(await runH3MerchantBillingTick({options,genesis:g,replica,link,stopped:()=>stopped,account:billingAccount}))nextBilling=Date.now()+1000}
    catch(error){process.stderr.write('Automatic billing paused for this interval: '+String(error instanceof Error?error.message:error).replace(/[\r\n\x00-\x1f]/g,' ').slice(0,200)+'\n')}
   }
   if(replica.tip){
    const height=String(replica.tip.index)
    if(options.command==='balance'&&synced){process.stdout.write(`balance: ${await replica.balance(options.positionals[0])} base units (certified height ${height})\n`);return}
    if(options.command==='gateway'&&synced){if(!h3GatewayEnabledAt(g,replica.tip.index))throw Error('Gateway contract not active on this chain');const evidence=await link?.attestFreshTip();if(verifiedFreshH3Tip(evidence,replica)){const snapshot=await replica.snapshot();if(!snapshot.gatewayAccess||!verifiedFreshH3Tip(evidence,replica))throw Error('Fresh certified H3 gateway state unavailable');process.stdout.write(JSON.stringify({...snapshot.gatewayAccess,certifiedHeight:replica.tip.index},(_,v)=>typeof v==='bigint'?String(v):v,2)+'\n');return}}
    if(options.command==='mandate'&&synced){
      if(!h3PaymentsEnabledAt(g,replica.tip.index))throw Error('Payment mandates not active on this chain')
      const evidence=await link?.attestFreshTip();if(verifiedFreshH3Tip(evidence,replica)){
        const snapshot=await replica.snapshot(),account=await h3MerchantAccount(options,g)
        if(!snapshot.payments||!verifiedFreshH3Tip(evidence,replica))throw Error('Missing fresh certified mandate state')
        process.stdout.write(JSON.stringify({chainId:g.chainId,certifiedHeight:replica.tip.index,mandates:snapshot.payments.mandates.mandates.filter(m=>m.owner===account||m.merchant===account)},(_,v)=>typeof v==='bigint'?String(v):v,2)+'\n');return
      }
    }
    if(options.command==='status'&&synced){process.stdout.write(`network: leofcoin:pq-research-h3\nchain ID: ${g.chainId}\nverified height: ${height}\npeers: ${link?.peers.length??0}\n`);return}
    if(options.command==='node'&&height!==previous){process.stdout.write(`verified height: ${height}; peers: ${link?.peers.length??0}; ${synced?'synced':'syncing'}\n`);previous=height}
   }
   if(options.command!=='node'&&Date.now()>deadline)throw Error('No certified H3 history available yet')
   await delay(1000)
  }
 }finally{process.removeListener('SIGINT',stop);process.removeListener('SIGTERM',stop);try{await pairing?.close()}finally{try{await gateway?.close()}finally{try{await contract.close()}finally{try{await link?.close()}finally{replica.close()}}}}}
}
