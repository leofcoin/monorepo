/** Optional Peernet gateway role owned by the normal H3 native node.
 * The separately qualified provider is external and exact-version checked;
 * ordinary node startup without gateway options never loads it. */
import {readFile,realpath} from 'node:fs/promises'
import {dirname,join} from 'node:path'
import {fileURLToPath,pathToFileURL} from 'node:url'
import {createInterface} from 'node:readline'
import type {CliOptions} from './cli-options.js'
const version='4.3.0-h3.2'
const isPeer=(id:unknown)=>typeof id==='string'&&/^pq-peer1:[0-9a-f]{128}$/.test(id)
const browserUrl=(value:unknown)=>{if(typeof value!=='string'||value.length>2048)throw Error('Enter an HTTPS URL');const url=new URL(value);if(url.protocol!=='https:'||url.username||url.password||url.port&&url.port!=='443')throw Error('Enter an HTTPS URL');return url.href}
const need=(o:CliOptions)=>Boolean(o.gateway||o.gatewayExit||o.gatewayClient)
export function validateGatewayOptions(o:CliOptions){
 if(!need(o))throw Error('Use --gateway, --gateway-exit or --gateway-client')
 if(o.gatewayExit&&o.gatewayClient||o.gatewayClient&&!isPeer(o.gatewayClient))throw Error('Choose one gateway role and an authenticated peer ID')
 if(o.gatewayExit&&(!o.gatewayAllow?.length||o.gatewayAllow.length>32||new Set(o.gatewayAllow).size!==o.gatewayAllow.length||o.gatewayAllow.some(id=>!isPeer(id)))||o.gatewayAllow&&!o.gatewayExit)throw Error('Gateway exit requires explicit unique --gateway-allow peer IDs')
 if(o.gatewayBrowser&&!o.gatewayClient||o.gatewayPort!==undefined&&!o.gatewayClient)throw Error('Gateway browser/port requires --gateway-client')
 if((o.gatewayChrome||o.gatewayUrl)&&!o.gatewayBrowser&&!o.gateway)throw Error('Browser settings require --gateway-browser or --gateway')
 if(o.gatewayUrl)browserUrl(o.gatewayUrl)
 if(o.stars?.length===0&&(o.gatewayExit||o.gatewayClient))throw Error('Gateway requires an authenticated discovery Star')
}
type BrowserHandle={closed:Promise<void>;close():Promise<void>}
type Handle={mode:'exit'|'client';peerId:string;port?:number;stats():{streams:number};close():Promise<void>;openBrowser?(o:{chrome?:string;url?:string}):Promise<BrowserHandle>}
type Provider={nodeGatewayPeerId(root:string):Promise<string>;startNodeBrowserGateway(root:string,o:{mode:'exit';allowPeers:string[];stars:string[];allowLoopback:boolean}|{mode:'client';gateway:string;stars:string[];allowLoopback:boolean;port?:number}):Promise<Handle>}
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
export async function openH3NodeGateway(options:CliOptions,root:string,stars:string[],allowLoopback:boolean){
 if(!need(options))return
 validateGatewayOptions(options)
 const sdk=await provider(),peerId=await sdk.nodeGatewayPeerId(root)
 if(!isPeer(peerId))throw Error('Invalid independent gateway identity')
 process.stdout.write('Gateway invitation ID: '+peerId+'\n')
 let handle:Handle|undefined,clientPeer:string|undefined,shell:ReturnType<typeof createInterface>|undefined,closed=false,serial=Promise.resolve()
 const browserOpts={chrome:options.gatewayChrome,url:options.gatewayUrl}
 const start=async(mode:'exit'|'client',ids:string[],port?:number)=>{
  if(closed||handle)throw Error('Stop the previous gateway role before changing it')
  if(!stars.length||!ids.length||ids.some(id=>!isPeer(id)||id===peerId))throw Error('Authenticated peer IDs and Stars required')
  if(mode==='exit'&&(ids.length>32||new Set(ids).size!==ids.length)||mode==='client'&&ids.length!==1)throw Error('Invalid peer invitation list')
  handle=mode==='exit'?await sdk.startNodeBrowserGateway(root,{mode,allowPeers:ids,stars,allowLoopback}):await sdk.startNodeBrowserGateway(root,{mode,gateway:ids[0],stars,allowLoopback,port})
  if(closed){await handle.close();handle=undefined;throw Error('Node is closing')}
  clientPeer=mode==='client'?ids[0]:undefined
  process.stdout.write(handle.mode==='exit'?'Gateway volunteer exit active; invited clients only\n':'Gateway client active; local HTTPS proxy: 127.0.0.1:'+handle.port+'\n')
 }
 const stop=async()=>{const h=handle;handle=undefined;clientPeer=undefined;await h?.close()}
 const browse=async(url?:string)=>{
  if(!handle?.openBrowser||handle.mode!=='client')throw Error('Start a gateway client first')
  await handle.openBrowser({...browserOpts,...(url?{url:browserUrl(url)}:{})})
  process.stdout.write('Isolated gateway browser opened\n')
 }
 const commands='Gateway controls: gateway id | gateway exit <client ID...> | gateway client <gateway ID> | gateway browse <gateway ID> [https URL] | gateway stop | gateway status\n'
 try{
  if(options.gatewayExit)await start('exit',options.gatewayAllow!)
  if(options.gatewayClient){await start('client',[options.gatewayClient],options.gatewayPort);if(options.gatewayBrowser)await browse()}
  if(options.gateway&&options.shell&&process.stdin.isTTY){
   process.stdout.write(commands)
   shell=createInterface({input:process.stdin,output:process.stdout,terminal:true})
   shell.on('line',line=>{serial=serial.then(async()=>{
    if(closed)return
    const [prefix,cmd,...args]=line.trim().split(/\s+/)
    if(prefix!=='gateway'){process.stdout.write(commands);return}
    if(cmd==='id'&&!args.length)process.stdout.write('Gateway invitation ID: '+peerId+'\n')
    else if(cmd==='exit')await start('exit',args)
    else if(cmd==='client')await start('client',args)
    else if(cmd==='browse'&&args.length>=1&&args.length<=2){if(!isPeer(args[0]))throw Error('Enter the invited gateway peer ID');if(!handle)await start('client',[args[0]]);else if(handle.mode!=='client'||clientPeer!==args[0])throw Error('Stop the current role before selecting a gateway');await browse(args[1])}
    else if(cmd==='stop'&&!args.length){await stop();process.stdout.write('Gateway stopped; normal H3 node remains online\n')}
    else if(cmd==='status'&&!args.length)process.stdout.write(handle?'Gateway '+handle.mode+'; '+handle.stats().streams+' active tunnel(s)\n':'Gateway inactive\n')
    else process.stdout.write(commands)
   }).catch(()=>{process.stderr.write('Gateway action failed. Check invitation, browser and connection; no direct fallback.\n')})})
  }
  return {async close(){if(closed)return;closed=true;shell?.close();await serial;await stop()}}
 }catch(error){closed=true;shell?.close();await stop();throw error}
}
