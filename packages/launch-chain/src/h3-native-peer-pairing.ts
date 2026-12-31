/** A short-lived, single-use local capability for selecting this native node's
 * authenticated PQ Swarm peer. It exposes no ledger, wallet, signing or
 * arbitrary forwarding API. Certified data still travels over H3 P2P. */
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { randomBytes, timingSafeEqual } from 'node:crypto'
import { mkdtemp, open, rename, rm, unlink } from 'node:fs/promises'
import { join } from 'node:path'
import { once } from 'node:events'
import { assertPqH3Id } from '@leofcoin/lib/pq-h3-profile'
const PUBLIC_ORIGIN='https://node.leofcoin.org'
const TTL_MS=10*60_000
const peerPattern=/^pq-peer1:[0-9a-f]{128}$/
function reply(res:ServerResponse,status:number,value?:unknown){
 const encoded=value===undefined?'':JSON.stringify(value)
 res.writeHead(status,{'Content-Type':'application/json; charset=utf-8','Content-Length':Buffer.byteLength(encoded)})
 res.end(encoded)
}
async function emptyBody(req:IncomingMessage){
 if(req.headers['content-type']!=='application/json'||req.headers['content-encoding'])throw Error('Invalid pairing request')
 const chunks:Buffer[]=[];let total=0
 for await(const part of req){const bytes=Buffer.from(part);total+=bytes.length;if(total>32){req.destroy();throw Error('Pairing request too large')}chunks.push(bytes)}
 const value=JSON.parse(Buffer.concat(chunks).toString())
 if(!value||Array.isArray(value)||Object.getPrototypeOf(value)!==Object.prototype||Object.keys(value).length)throw Error('Invalid pairing request')
}
export async function openNativePeerPairing(options:{root:string;peerId:string;chainId:string;fixtureOrigin?:string}){
 if(!peerPattern.test(options.peerId))throw Error('Invalid native PQ peer ID')
 assertPqH3Id(options.chainId,'chain')
 // The production CLI never accepts this override. Isolated synthetic browser
 // tests may supply their exact loopback origin; never a public alternate one.
 const origin=options.fixtureOrigin??PUBLIC_ORIGIN
 if(origin!==PUBLIC_ORIGIN&&!/^http:\/\/127\.0\.0\.1:[1-9]\d{0,4}$/.test(origin))throw Error('Invalid pairing origin')
 const directory=await mkdtemp(join(options.root,'.node-pairing-')),pairingFile=join(directory,'pairing.json')
 const sockets=new Set<import('node:net').Socket>()
 let token=Buffer.alloc(0),expires=0,port=0,busy=false,closed=false,attempts=0,windowAt=Date.now(),timer:ReturnType<typeof setInterval>|undefined,pendingRotation:Promise<void>|undefined
 function rotate(){const task=writeRotatedToken();pendingRotation=task;void task.finally(()=>{if(pendingRotation===task)pendingRotation=undefined}).catch(()=>{});return task}
 async function writeRotatedToken(){
  const next=Buffer.from(randomBytes(32).toString('base64url')),until=Date.now()+TTL_MS,temp=join(directory,'next-'+randomBytes(8).toString('hex'))
  try{
   const handle=await open(temp,'wx',0o600)
   try{await handle.writeFile(JSON.stringify({pairingUrl:`http://127.0.0.1:${port}/#${next.toString()}`,expiresAt:new Date(until).toISOString()},null,2)+'\n');await handle.sync()}finally{await handle.close()}

   await rename(temp,pairingFile)
   token.fill(0);token=next;expires=until
  }catch(error){next.fill(0);await unlink(temp).catch(()=>{});throw error}
 }
 const server=createServer({maxHeaderSize:4096,headersTimeout:3000,requestTimeout:3000},async(req,res)=>{
  res.setHeader('Cache-Control','no-store');res.setHeader('Referrer-Policy','no-referrer');res.setHeader('X-Content-Type-Options','nosniff');res.setHeader('Connection','close')
  if(closed||req.socket.remoteAddress!=='127.0.0.1'||req.headers.host!==`127.0.0.1:${port}`||req.headers.origin!==origin||req.url!=='/pair'){reply(res,403,{error:'Node pairing denied'});return}
  res.setHeader('Access-Control-Allow-Origin',origin);res.setHeader('Vary','Origin')
  if(req.method==='OPTIONS'){
   const headers=String(req.headers['access-control-request-headers']??'').toLowerCase().split(',').map(h=>h.trim()).filter(Boolean)
   if(req.headers['access-control-request-method']!=='POST'||headers.some(h=>!['authorization','content-type'].includes(h))){reply(res,403,{error:'Node pairing denied'});return}
   res.setHeader('Access-Control-Allow-Methods','POST');res.setHeader('Access-Control-Allow-Headers','Authorization, Content-Type')
   if(req.headers['access-control-request-private-network']==='true')res.setHeader('Access-Control-Allow-Private-Network','true')
   reply(res,204);return
  }
  if(Date.now()-windowAt>=1000){windowAt=Date.now();attempts=0}
  if(++attempts>8||busy){reply(res,429,{error:'Node pairing busy'});return}
  const header=req.headers.authorization
  if(req.method!=='POST'||Date.now()>=expires||typeof header!=='string'||!/^Bearer [A-Za-z0-9_-]{43}$/.test(header)||token.length!==43||!timingSafeEqual(Buffer.from(header.slice(7)),token)){reply(res,401,{error:'Current pairing link required'});return}
  busy=true
  try{
   await emptyBody(req)
   if(closed||Date.now()>=expires)throw Error('Pairing expired')
   // Consume before replying; update the private file for a separate, explicit
   // pairing after refresh. Old links never work again, even if response lost.
   await rotate()
   reply(res,200,{protocol:'h3-native-peer-v1',peerId:options.peerId,chainId:options.chainId})
  }catch{reply(res,400,{error:'Node pairing unavailable; use the current pairing file'})}finally{busy=false}
 })
 server.on('connection',socket=>{sockets.add(socket);socket.once('close',()=>sockets.delete(socket))})
 const close=async()=>{
  if(closed)return;closed=true;clearInterval(timer);token.fill(0)
  for(const socket of sockets)socket.destroy()
  if(server.listening)await new Promise<void>(resolve=>server.close(()=>resolve()))
  // Let an active asynchronous rotation finish before deleting its private dir.
  await pendingRotation?.catch(()=>{});token.fill(0)
  await rm(directory,{recursive:true,force:true})
 }
 try{
  server.listen(0,'127.0.0.1');await once(server,'listening');port=(server.address() as import('node:net').AddressInfo).port
  await rotate()
  timer=setInterval(()=>{if(!closed&&!busy&&Date.now()>=expires){busy=true;void rotate().catch(()=>{}).finally(()=>{busy=false})}},30_000);timer.unref()
  return {pairingFile,port,close}
 }catch(error){await close();throw error}
}
