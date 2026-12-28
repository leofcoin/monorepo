/** Disposable single-host test relay. No public listen, history, wallet keys,
 * network discovery or validator participation. Only authenticated ciphertext. */
import {randomBytes} from 'node:crypto'
import {assertPqH3Id} from '@leofcoin/lib/pq-h3-profile'
import {H3_CHAT_CERT_BYTES,H3_CHAT_MAX_MESSAGE_BYTES,inspectH3ChatCertificate,inspectH3ChatMessage,inspectH3ChatSender} from '../src/controllers/pq-h3-chat.js'
const hex=b=>Buffer.from(b).toString('hex')
const MAX_DEVICES=64,MAX_QUEUE=32,MAX_REPLAYS=1024
async function read(request,max){
  const size=Number(request.headers['content-length'])
  if(!Number.isSafeInteger(size)||size<1||size>max||request.headers['transfer-encoding'])throw Error('Invalid bounded body')
  const chunks=[];let total=0
  for await(const chunk of request){total+=chunk.length;if(total>size)throw Error('Invalid body length');chunks.push(chunk)}
  if(total!==size)throw Error('Truncated body')
  return new Uint8Array(Buffer.concat(chunks,total))
}
export function createH3ChatRelay(chainId,bridge){
  assertPqH3Id(chainId,'chain')
  const devices=new Map(),tokens=new Map()
  const prune=()=>{for(const [id,d] of devices)if(d.cert.expires<=Date.now()){devices.delete(id);tokens.delete(d.token)}}
  const remoteDevices=new Map()
  if(bridge)bridge.setHandler((frame)=>{
    // Native peer is separately pinned. Every public account authorization
    // and message still receives independent application verification.
    prune()
    for(const [id,d] of remoteDevices)if(d.cert.expires<=Date.now())remoteDevices.delete(id)
    if(frame[0]===1){
      const cert=inspectH3ChatCertificate(frame.subarray(1),chainId),id=hex(cert.id)
      if(devices.has(id))throw Error('Local device collision')
      if(remoteDevices.has(id))return
      if(remoteDevices.size>=MAX_DEVICES)throw Error('Remote device capacity')
      remoteDevices.set(id,{cert,seen:new Set()});return
    }
    if(frame[0]!==2)throw Error('Unknown controlled chat frame')
    const raw=frame.slice(1),sender=remoteDevices.get(hex(raw.subarray(4,68))),receiver=devices.get(hex(raw.subarray(68,132)))
    if(!sender||!receiver)throw Error('Unknown controlled chat device')
    const id=inspectH3ChatMessage(raw,sender.cert,receiver.cert)
    if(sender.seen.has(id)||sender.seen.size>=MAX_REPLAYS||receiver.queue.length>=MAX_QUEUE)throw Error('Controlled chat queue unavailable')
    sender.seen.add(id);receiver.queue.push({sender:hex(sender.cert.id),raw})
  })
  return async (request,reply,host)=>{
    if(request.method!=='POST'||request.headers.origin!=='http://'+host||
       request.headers['content-type']!=='application/octet-stream')return reply(403,'text/plain','Forbidden')
    try{
      prune()
      const op=request.url
      if(op==='/h3-chat/register'){
        const cert=inspectH3ChatCertificate(await read(request,H3_CHAT_CERT_BYTES),chainId),id=hex(cert.id)
        prune()
        if(devices.has(id)||remoteDevices.has(id)||devices.size>=MAX_DEVICES)return reply(409,'text/plain','Device unavailable')
        const token=randomBytes(32).toString('hex'),d={cert,token,queue:[],seen:new Set()}
        devices.set(id,d);tokens.set(token,d);return reply(200,'text/plain',token)
      }
      const auth=request.headers.authorization
      const d=typeof auth==='string'&&/^Bearer [a-f0-9]{64}$/.test(auth)?tokens.get(auth.slice(7)):undefined
      if(!d)return reply(403,'text/plain','Forbidden')
      if(op==='/h3-chat/send'){
        const raw=await read(request,H3_CHAT_MAX_MESSAGE_BYTES);prune()
        if(tokens.get(d.token)!==d)return reply(403,'text/plain','Forbidden')
        const receiver=devices.get(hex(raw.subarray(68,132)))
        if(!receiver&&bridge){
          // A remote gateway validates the recipient registration and the
          // sender's signature. Its acknowledgement means queue acceptance.
          // Reserve the replay slot before awaiting network I/O.
          const {id}=inspectH3ChatSender(raw,d.cert)
          if(d.seen.has(id)||d.seen.size>=MAX_REPLAYS)return reply(400,'text/plain','Invalid H3 message')
          d.seen.add(id)
          try{await bridge.send(d.cert.bytes,raw)}catch{return reply(409,'text/plain','Pinned remote queue unavailable')}
          return reply(202,'text/plain','Accepted')
        }
        if(!receiver||receiver===d)return reply(404,'text/plain','Recipient unavailable')
        const id=inspectH3ChatMessage(raw,d.cert,receiver.cert)
        if(d.seen.has(id)||d.seen.size>=MAX_REPLAYS||receiver.queue.length>=MAX_QUEUE)return reply(409,'text/plain','Queue unavailable')
        d.seen.add(id);receiver.queue.push({sender:hex(d.cert.id),raw});return reply(202,'text/plain','Accepted')
      }
      if(op==='/h3-chat/receive'){
        const sender=inspectH3ChatCertificate(await read(request,H3_CHAT_CERT_BYTES),chainId),id=hex(sender.id);prune()
        if(tokens.get(d.token)!==d)return reply(403,'text/plain','Forbidden')
        const index=d.queue.findIndex(x=>x.sender===id)
        if(index<0)return reply(204,'application/octet-stream')
        return reply(200,'application/octet-stream',d.queue.splice(index,1)[0].raw)
      }
      return reply(404,'text/plain','Not found')
    }catch{return reply(400,'text/plain','Invalid H3 chat request')}
  }
}
