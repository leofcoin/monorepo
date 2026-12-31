/** Optional Peernet gateway role owned by the normal H3 native node.
 * The separately qualified provider is external and exact-version checked;
 * ordinary node startup without gateway options never loads it. */
import {readFile,realpath} from 'node:fs/promises'
import {dirname,join} from 'node:path'
import {fileURLToPath,pathToFileURL} from 'node:url'
import {createInterface} from 'node:readline'
import {openBrowserControl} from './h3-browser-control.js'
import {assertPqH3Address} from '@leofcoin/lib/pq-h3-address'
import type {H3GatewayContractContext,GatewayContractAccess} from './h3-gateway-contract.js'
import {validateGatewayOptions,normalizeGatewayPeerId,displayGatewayPeerId,shouldOpenGatewayCompanion,type CliOptions} from './cli-options.js'
const version='4.3.0-h3.4'
const isAccount=(value:unknown)=>{try{assertPqH3Address(value);return true}catch{return false}}
const isTarget=(value:unknown)=>Boolean(normalizeGatewayPeerId(value))||isAccount(value)
const isPeer=(id:unknown)=>typeof id==='string'&&/^pq-peer1:[0-9a-f]{128}$/.test(id)
const browserUrl=(value:unknown)=>{if(typeof value!=='string'||value.length>2048)throw Error('Enter an HTTPS URL');const url=new URL(value);if(url.protocol!=='https:'||url.username||url.password||url.port&&url.port!=='443')throw Error('Enter an HTTPS URL');return url.href}
const need=(o:CliOptions)=>Boolean(o.gateway||o.gatewayExit||o.gatewayClient)
type BrowserHandle={closed:Promise<void>;close():Promise<void>}
type Handle={mode:'exit'|'client';peerId:string;port?:number;stats():{streams:number};close():Promise<void>;openBrowser?(o:{chrome?:string;url?:string}):Promise<BrowserHandle>}
type Provider={nodeGatewayPeerId(root:string):Promise<string>;startNodeBrowserGateway(root:string,o:{mode:'exit';allowPeers:string[];stars:string[];allowLoopback:boolean}|{mode:'client';gateway:string;stars:string[];allowLoopback:boolean;port?:number}|{mode:'exit'|'client';contractAccess:GatewayContractAccess;stars:string[];allowLoopback:boolean;port?:number}):Promise<Handle>}
async function provider():Promise<Provider>{
 let entry:string,dir:string
 try{
  // Resolve only the installed registry package; no env paths, source
  // overrides or fallback provider. The release dependency is pinned once
  // Peernet's independently tested gateway build is published.
  entry=await realpath(fileURLToPath(import.meta.resolve('@leofcoin/peernet/gateway-node')))
  dir=dirname(dirname(entry))
  const manifest=JSON.parse(await readFile(join(dir,'package.json'),'utf8'))
  if(manifest.name!=='@leofcoin/peernet'||manifest.version!==version||manifest.exports?.['./gateway-node']?.import!=='./exports/gateway-node.js'||entry!==join(dir,'exports/gateway-node.js'))throw Error('Wrong gateway provider')
 }catch{throw Error('Gateway unavailable: install the qualified Peernet gateway release '+version+' before enabling this optional role')}
 const module=await import(pathToFileURL(entry).href)
 if(typeof module.nodeGatewayPeerId!=='function'||typeof module.startNodeBrowserGateway!=='function')throw Error('Invalid gateway provider')
 return module as Provider
}
export async function openH3NodeGateway(options:CliOptions,root:string,stars:string[],allowLoopback:boolean,contract?:H3GatewayContractContext){
 if(!need(options))return
 validateGatewayOptions(options)
 const sdk=await provider(),peerId=await sdk.nodeGatewayPeerId(root)
 if(!isPeer(peerId))throw Error('Invalid independent gateway identity')
 const printPeer=()=>{
  process.stdout.write('Gateway peer ID: '+displayGatewayPeerId(peerId)+'\n')
  // Preserve the established noninteractive machine-readable output for
  // scripts; interactive users see only the short display prefix.
  if(!process.stdout.isTTY)process.stdout.write('Gateway invitation ID: '+peerId+'\n')
 }
 if(!(options.gatewayExit&&!options.gatewayAllow?.length||isAccount(options.gatewayClient)))printPeer()
 let handle:Handle|undefined,clientPeer:string|undefined,clientAccess:GatewayContractAccess|undefined,shell:ReturnType<typeof createInterface>|undefined,control:Awaited<ReturnType<typeof openBrowserControl>>|undefined,closed=false,serial=Promise.resolve()
 const runExclusive=<T>(fn:()=>Promise<T>)=>{const task=serial.then(fn);serial=task.then(()=>{},()=>{});return task}
 const browserOpts={chrome:options.gatewayChrome,url:options.gatewayUrl}
 const start=async(mode:'exit'|'client',ids:string[],port?:number)=>{
  if(closed||handle)throw Error('Stop the previous gateway role before changing it')
  ids=ids.map(id=>normalizeGatewayPeerId(id)??id)
  const dynamic=mode==='exit'?!ids.length:isAccount(ids[0])
  if(!stars.length||mode==='client'&&ids.length!==1)throw Error('Authenticated Stars and gateway target required')
  if(dynamic){if(!contract)throw Error('Certified gateway contract unavailable');const qualified=await provider(),contractAccess=await contract.access(mode,ids[0]);handle=await qualified.startNodeBrowserGateway(root,{mode,contractAccess,stars,allowLoopback,port});if(mode==='client')clientAccess=contractAccess;process.stdout.write('Gateway owner wallet: '+contractAccess.owner+'\n')}
  else{if(!ids.length||ids.some(id=>!isPeer(id)||id===peerId)||mode==='exit'&&(ids.length>32||new Set(ids).size!==ids.length))throw Error('Invalid authenticated static invitation list');handle=mode==='exit'?await sdk.startNodeBrowserGateway(root,{mode,allowPeers:ids,stars,allowLoopback}):await sdk.startNodeBrowserGateway(root,{mode,gateway:ids[0],stars,allowLoopback,port})}
  if(closed){await handle.close();handle=undefined;throw Error('Node is closing')}
  clientPeer=mode==='client'?ids[0]:undefined
  process.stdout.write(handle.mode==='exit'?'Gateway volunteer exit active; authorized clients only\n':'Gateway client active; local HTTPS proxy: 127.0.0.1:'+handle.port+'\n')
  return handle
 }
 const stop=async()=>{const h=handle;handle=undefined;clientPeer=undefined;clientAccess=undefined;await h?.close()}
 let revoking=false
 const expirySweep=setInterval(()=>{if(closed||revoking||!clientAccess?.account||clientAccess.stillAllowed(clientAccess.account))return;revoking=true;void runExclusive(async()=>{if(clientAccess?.account&&!clientAccess.stillAllowed(clientAccess.account)){try{await control?.stopRenderer()}finally{await stop()};process.stdout.write('Gateway access no longer certified; browser/proxy stopped, normal H3 node remains online\n')}}).catch(()=>{}).finally(()=>{revoking=false})},1000);expirySweep.unref()
 const browse=async(url?:string)=>{
  if(!handle?.openBrowser||handle.mode!=='client')throw Error('Start a gateway client first')
  await handle.openBrowser({...browserOpts,...(url?{url:browserUrl(url)}:{})})
  process.stdout.write('Isolated gateway browser opened\n')
 }
 const commands='Gateway controls: gateway id | gateway exit [static peer IDs] | gateway client <gateway wallet or static ID> | gateway browse <gateway ID> [https URL] | gateway stop | gateway status\n'
 try{
  if(options.gatewayExit)await start('exit',options.gatewayAllow??[])
  if(options.gatewayClient){await start('client',[options.gatewayClient],options.gatewayPort);if(options.gatewayBrowser)await browse()}
  if(options.gatewayUi)control=await openBrowserControl({root,peerId,chrome:options.gatewayChrome,
   autoOpen:shouldOpenGatewayCompanion(options,process.platform,Boolean(process.stdin.isTTY),Boolean(process.stdout.isTTY),Boolean(process.env.DISPLAY||process.env.WAYLAND_DISPLAY)),
   // Context owner supplies only current certified wallet grants. Optional
   // method supports the preactivation checkpoint and legacy static roles.
   authorizedOwners:()=> (contract as (H3GatewayContractContext&{authorizedOwners?:()=>Promise<{fresh:boolean;owners:string[];total:number}>})|undefined)?.authorizedOwners?.()??Promise.resolve({fresh:false,owners:[],total:0}),
   role:()=>({mode:handle?.mode??'inactive',gateway:clientPeer}),
   async startClient(id){id=normalizeGatewayPeerId(id)??id;if(handle){if(handle.mode!=='client'||clientPeer!==id||!handle.port)throw Error('Stop the previous gateway role');return {port:handle.port,owned:false}}const opened=await start('client',[id]);if(!opened.port)throw Error('Gateway proxy unavailable');return {port:opened.port,owned:true}},
   async stopClient(){if(handle?.mode==='client')await stop()},runExclusive})
  if(options.gateway&&options.shell&&process.stdin.isTTY){
   process.stdout.write(commands)
   shell=createInterface({input:process.stdin,output:process.stdout,terminal:true})
   shell.on('line',line=>{void runExclusive(async()=>{
    if(closed)return
    const [prefix,cmd,...args]=line.trim().split(/\s+/)
    if(prefix!=='gateway'){process.stdout.write(commands);return}
    if(cmd==='id'&&!args.length)printPeer()
    else if(cmd==='exit')await start('exit',args)
    else if(cmd==='client')await start('client',args)
    else if(cmd==='browse'&&args.length>=1&&args.length<=2){if(!isTarget(args[0]))throw Error('Enter the gateway wallet address or static peer ID');const target=normalizeGatewayPeerId(args[0])??args[0];if(!handle)await start('client',[target]);else if(handle.mode!=='client'||clientPeer!==target)throw Error('Stop the current role before selecting a gateway');await browse(args[1])}
    else if(cmd==='stop'&&!args.length){try{await control?.stopRenderer()}finally{await stop()};process.stdout.write('Gateway stopped; normal H3 node remains online\n')}
    else if(cmd==='status'&&!args.length)process.stdout.write(handle?'Gateway '+handle.mode+'; '+handle.stats().streams+' active tunnel(s)\n':'Gateway inactive\n')
    else process.stdout.write(commands)
   }).catch(()=>{process.stderr.write('Gateway action failed. Check invitation, browser and connection; no direct fallback.\n')})})
  }
  return {async close(){if(closed)return;closed=true;clearInterval(expirySweep);shell?.close();try{await control?.close()}finally{await serial;await stop()}}}
 }catch(error){closed=true;clearInterval(expirySweep);shell?.close();try{await control?.close()}finally{await stop()}throw error}
}
