import {normalizeGatewayPeerId,displayGatewayPeerId} from './cli-options.js'
import {assertPqH3Address} from '@leofcoin/lib/pq-h3-address'
/** Paired local-only browser control. The public UI and same-origin local
 * companion are the only allowed origins. No cookies, wildcard CORS, URL
 * tokens in HTTP requests, public listeners or remote browser debugger. */
import {createServer,type IncomingMessage,type ServerResponse} from 'node:http'
import {randomBytes,timingSafeEqual} from 'node:crypto'
import {open,unlink} from 'node:fs/promises'
import {join,dirname} from 'node:path'
import {once} from 'node:events'
import {spawn} from 'node:child_process'
import {writePrivateExclusive} from './pq-profile.js'
import {browserAddress,browserSize,browserInput,openLocalBrowserRenderer,type LocalBrowserRenderer} from './h3-browser-renderer.js'
import {companionHtml,companionCss,companionJs} from './h3-browser-companion.js'

const PUBLIC_ORIGIN='https://node.leofcoin.org'
const maxBody=4096
const peerPattern=/^pq-peer1:[0-9a-f]{128}$/
const validTarget=(id:unknown)=>{if(normalizeGatewayPeerId(id))return true;try{assertPqH3Address(id);return true}catch{return false}}
function object(value:unknown,keys:string[]){if(!value||typeof value!=='object'||Object.getPrototypeOf(value)!==Object.prototype||Object.keys(value).length!==keys.length||keys.some(k=>!Object.hasOwn(value,k)))throw Error('Invalid browser control request')}
type GatewayOwners={fresh:boolean;owners:string[];total:number}
type ControlOptions={root:string;peerId:string;chrome?:string;autoOpen?:boolean;authorizedOwners?:()=>Promise<GatewayOwners>;role:()=>{mode:'inactive'|'exit'|'client';gateway?:string};startClient:(id:string)=>Promise<{port:number;owned:boolean}>;stopClient:()=>Promise<void>;runExclusive:<T>(fn:()=>Promise<T>)=>Promise<T>}
const validAuth=(header:unknown,expected:Buffer)=>typeof header==='string'&&/^Bearer [A-Za-z0-9_-]{43}$/.test(header)&&timingSafeEqual(Buffer.from(header.slice(7)),expected)
async function body(req:IncomingMessage){
 if(!/^application\/json(?:;\s*charset=utf-8)?$/i.test(req.headers['content-type']??'')||req.headers['content-encoding'])throw Error('Unsupported request')
 const announced=req.headers['content-length']
 if(announced!==undefined&&(!/^\d+$/.test(announced)||Number(announced)>maxBody))throw Error('Request too large')
 const parts:Buffer[]=[];let total=0
 for await(const part of req){const bytes=Buffer.from(part);total+=bytes.length;if(total>maxBody){req.destroy();throw Error('Request too large')}parts.push(bytes)}
 return JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(Buffer.concat(parts)))
}
function json(res:ServerResponse,status:number,value:unknown){const bytes=Buffer.from(JSON.stringify(value));res.writeHead(status,{'Content-Type':'application/json; charset=utf-8','Content-Length':bytes.length});res.end(bytes)}
const staticFiles=new Map([
 ['/',{data:companionHtml,type:'text/html; charset=utf-8'}],
 ['/style.css',{data:companionCss,type:'text/css; charset=utf-8'}],
 ['/app.js',{data:companionJs,type:'text/javascript; charset=utf-8'}]
])
export async function openBrowserControl(options:ControlOptions){
 if(!peerPattern.test(options.peerId))throw Error('Invalid local gateway identity')
 const token=randomBytes(32).toString('base64url'),expected=Buffer.from(token),sockets=new Set<import('node:net').Socket>()
 let renderer:LocalBrowserRenderer|undefined,ownsClient=false,port=0,closed=false,starting=false,cancelStart=false,serial=Promise.resolve(),pending=0,closeTask:Promise<void>|undefined
 let rateWindow=performance.now(),requests=0,frames=0,lastActivity=0,startedAt=0,expiring=false
 const gatewayOwners=async():Promise<GatewayOwners>=>{
  let timer:ReturnType<typeof setTimeout>|undefined
  try{
   const result=await Promise.race([options.authorizedOwners?.()??Promise.resolve({fresh:false,owners:[],total:0}),new Promise<GatewayOwners>(resolve=>{timer=setTimeout(()=>resolve({fresh:false,owners:[],total:0}),2000)})])
   if(result.fresh!==true||!Array.isArray(result.owners)||result.owners.length>128||!Number.isSafeInteger(result.total)||result.total<result.owners.length)throw Error('Gateway grants unavailable')
   const owners=[...new Set(result.owners)].sort()
   if(owners.length!==result.owners.length)throw Error('Invalid gateway grants')
   for(const owner of owners)assertPqH3Address(owner)
   return {fresh:true,owners:owners.slice(0,20),total:result.total}
  }catch{return {fresh:false,owners:[],total:0}}finally{clearTimeout(timer)}
 }
 const state=async()=>({peerId:options.peerId,mode:options.role().mode,active:Boolean(renderer?.active),url:renderer?.active?renderer.url:'',width:renderer?.active?renderer.width:0,height:renderer?.active?renderer.height:0,gateways:await gatewayOwners()})
 const stopRenderer=async()=>{const current=renderer;renderer=undefined;await current?.close()}
 const stopOwnedClient=async()=>{try{await stopRenderer()}finally{if(ownsClient){ownsClient=false;await options.stopClient()}}}
 const expiry=()=>Boolean(renderer&&(!renderer.active||performance.now()-lastActivity>120000||performance.now()-startedAt>20*60*1000))
 const sweep=setInterval(()=>{if(closed||expiring||!expiry())return;expiring=true;const task=options.runExclusive(async()=>{if(expiry())await stopOwnedClient()});serial=task.then(()=>{},()=>{});void task.finally(()=>{expiring=false}).catch(()=>{})},5000);sweep.unref()
 const allowedOrigin=(origin:unknown)=>origin===PUBLIC_ORIGIN||origin==='http://127.0.0.1:'+port
 const server=createServer({maxHeaderSize:4096,headersTimeout:5000,requestTimeout:5000},async(req,res)=>{
  res.setHeader('Cache-Control','no-store');res.setHeader('X-Content-Type-Options','nosniff');res.setHeader('Referrer-Policy','no-referrer');res.setHeader('Connection','close')
  res.setHeader('Content-Security-Policy',"default-src 'none'; script-src 'self'; style-src 'self'; img-src blob:; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'")
  res.setHeader('Permissions-Policy','camera=(), microphone=(), geolocation=(), display-capture=(), usb=()')
  if(closed||req.socket.remoteAddress!=='127.0.0.1'||req.headers.host!=='127.0.0.1:'+port){json(res,403,{error:'Browser control denied'});return}
  if(req.method==='GET'){
   const asset=staticFiles.get(req.url??'')
   if(!asset||req.headers.origin&&!allowedOrigin(req.headers.origin)){json(res,404,{error:'Not available'});return}
   const bytes=Buffer.from(asset.data);res.writeHead(200,{'Content-Type':asset.type,'Content-Length':bytes.length});res.end(bytes);return
  }
  const origin=req.headers.origin,op=/^\/api\/(pair|state|start|navigate|back|forward|reload|frame|input|stop)$/.exec(req.url??'')?.[1]
  if(!op||!allowedOrigin(origin)){json(res,403,{error:'Browser control denied'});return}
  res.setHeader('Access-Control-Allow-Origin',origin!);res.setHeader('Vary','Origin')
  if(req.method==='OPTIONS'){
   const headers=String(req.headers['access-control-request-headers']??'').toLowerCase().split(',').map(x=>x.trim()).filter(Boolean)
   if(req.headers['access-control-request-method']!=='POST'||headers.some(h=>!['authorization','content-type'].includes(h))){json(res,403,{error:'Browser control denied'});return}
   res.setHeader('Access-Control-Allow-Methods','POST');res.setHeader('Access-Control-Allow-Headers','Authorization, Content-Type')
   if(req.headers['access-control-request-private-network']==='true')res.setHeader('Access-Control-Allow-Private-Network','true')
   res.writeHead(204);res.end();return
  }
  if(req.method!=='POST'||!validAuth(req.headers.authorization,expected)){json(res,401,{error:'Pairing required'});return}
  if(performance.now()-rateWindow>=1000){rateWindow=performance.now();requests=0;frames=0}
  if(++requests>30||op==='frame'&&++frames>3||pending>=4){json(res,429,{error:'Browser control busy'});return}
  pending++;let ownsStart=false
  try{
   const value=await body(req)
   if(op==='stop'){object(value,[]);if(starting)cancelStart=true}
   if(op==='start'){if(starting)throw Error('Browser connection already starting');starting=true;ownsStart=true;cancelStart=false;res.once('close',()=>{if(!res.writableEnded&&starting)cancelStart=true})}
   const task=options.runExclusive(async()=>{
    if(closed)throw Error('Browser control closed')
    if(op==='pair'||op==='state'){object(value,[]);if(renderer?.active)lastActivity=performance.now();return state()}
    if(op==='start'){
     object(value,['gateway','url','width','height'])
     const gateway=normalizeGatewayPeerId(value.gateway)??value.gateway
     if(cancelStart||!validTarget(gateway)||gateway===options.peerId||renderer||options.role().mode==='exit')throw Error('Browser unavailable')
     const address=browserAddress(value.url),size=browserSize(value.width,value.height)
     try{const proxy=await options.startClient(gateway);ownsClient=proxy.owned;if(cancelStart)throw Error('Browser connection cancelled');renderer=await openLocalBrowserRenderer({proxyPort:proxy.port,url:address,...size,chrome:options.chrome});if(cancelStart)throw Error('Browser connection cancelled');startedAt=lastActivity=performance.now();return state()}
     catch(error){await stopOwnedClient();throw error}
    }
    if(op==='stop'){object(value,[]);await stopOwnedClient();return state()}
    if(!renderer?.active)throw Error('Browser is not active')
    lastActivity=performance.now()
    if(op==='frame'){object(value,[]);return renderer.frame()}
    if(op==='navigate'){object(value,['url']);await renderer.navigate(browserAddress(value.url))}
    else if(op==='input'){await renderer.input(browserInput(value,renderer.width,renderer.height))}
    else{object(value,[]);if(op==='back')await renderer.back();else if(op==='forward')await renderer.forward();else if(op==='reload')await renderer.reload()}
    return state()
   })
   serial=task.then(()=>{},()=>{})
   const result=await task
   if(res.destroyed)return
   if(Buffer.isBuffer(result)){res.writeHead(200,{'Content-Type':'image/jpeg','Content-Length':result.length});res.end(result)}
   else json(res,200,result)
  }catch{if(!res.destroyed&&!res.headersSent)json(res,400,{error:'Browser control unavailable; no direct fallback'})}
  finally{if(ownsStart){starting=false;cancelStart=false}pending--}
 })
 server.maxConnections=12
 server.on('connection',socket=>{sockets.add(socket);socket.on('error',()=>{});socket.once('close',()=>sockets.delete(socket));socket.setTimeout(70000,()=>socket.destroy())})
 server.on('clientError',(_error,socket)=>socket.destroy())
 let pairingFile:string|undefined
 try{
  server.listen(0,'127.0.0.1');await once(server,'listening')
  const location=server.address();if(!location||typeof location==='string')throw Error('Loopback browser control unavailable');port=location.port
  const pairingUrl='http://127.0.0.1:'+port+'/#'+token
  pairingFile=join(options.root,'browser-gateway','pairing-'+process.pid+'-'+randomBytes(8).toString('hex')+'.json')
  await writePrivateExclusive(pairingFile,JSON.stringify({pairingUrl,peerId:options.peerId,peer:displayGatewayPeerId(options.peerId)})+'\n')
  const directory=await open(dirname(pairingFile),'r');try{await directory.sync()}finally{await directory.close()}
  // The token is never printed, even to a TTY. The owner explicitly opens
  // the private pairing file and copies its URL into the Browser tab.
  process.stdout.write('Browser tab pairing file (private): '+pairingFile+'\n')
  if(options.autoOpen&&/^http:\/\/127\.0\.0\.1:[1-9][0-9]{0,4}\/#([A-Za-z0-9_-]{43})$/.test(pairingUrl)){
   const opener=process.platform==='darwin'?'/usr/bin/open':process.platform==='linux'?'/usr/bin/xdg-open':undefined
   if(opener){
    // No shell, no URL in logs, no credentials sent to a website. The local
    // companion removes its private fragment before making any request.
    const child=spawn(opener,[pairingUrl],{shell:false,stdio:'ignore',detached:true})
    child.once('error',()=>process.stdout.write('Browser did not open automatically. Open the private pairing file locally.\n'))
    child.once('exit',code=>{if(code)process.stdout.write('Browser did not open automatically. Open the private pairing file locally.\n')})
    child.unref()
   }
  }
  return Object.freeze({async stopRenderer(){await stopRenderer();ownsClient=false},async close(){
   if(closeTask)return closeTask
   closed=true;cancelStart=true;clearInterval(sweep);expected.fill(0)
   closeTask=(async()=>{for(const socket of sockets)socket.destroy();await new Promise<void>(resolve=>server.close(()=>resolve()));try{await serial;await stopRenderer()}finally{if(pairingFile)await unlink(pairingFile).catch(()=>{})}})()
   return closeTask
  }})
 }catch(error){closed=true;cancelStart=true;clearInterval(sweep);expected.fill(0);for(const socket of sockets)socket.destroy();server.close();if(pairingFile)await unlink(pairingFile).catch(()=>{});throw error}
}
