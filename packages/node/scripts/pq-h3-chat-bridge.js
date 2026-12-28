/** Controlled H3 chat gateway-to-gateway connection. Dedicated ML-DSA leaf
 * identities, native pinned PQ TLS, explicit independent peer list. Not a
 * validator transport or a public discovery service. */
import {assertPqH3Id} from '@leofcoin/lib/pq-h3-profile'
import {H3_CHAT_CERT_BYTES,H3_CHAT_MAX_MESSAGE_BYTES} from '../src/controllers/pq-h3-chat.js'
const profile='native-pinned-pq-tls-v1',network='e0e759e2-3f0b-4d6b-9bb6-b547f655545b:private-pqh3-chat',protocolVersion='h3-direct-chat-v1'
const packet=(kind,bytes)=>{const b=new Uint8Array(1+bytes.length);b[0]=kind;b.set(bytes,1);return b}
export async function openH3ChatBridge({chainId,identity,peerId,listenPort,remote}){
  assertPqH3Id(chainId,'chain')
  if(!remote||remote.host!=='127.0.0.1'||remote.peerId===peerId)throw Error('Explicit pinned loopback chat peer required')
  const {default:Client}=await import('@netpeer/swarm/pq-tls')
  let onData,handler,closed=false,previous,known=new Set(),client
  const prior=Object.getOwnPropertyDescriptor(globalThis,'pubsub')
  try{
    globalThis.pubsub={publishVerbose(topic,value){if(topic==='peer:data')onData?.(value)}}
    client=new Client({chainId,network,protocolVersion,peerId,stars:[],transport:{kind:'pq-tls',pqTls:{identity,listen:{host:'127.0.0.1',port:listenPort},peers:[remote],requestTimeoutMs:5000}}})
  }finally{if(prior)Object.defineProperty(globalThis,'pubsub',prior);else delete globalThis.pubsub}
  try{await client.ready;if(!client.transportSecurity?.postQuantum||client.transportSecurity.profile!==profile)throw Error('Native pinned PQ chat transport required')}
  catch(e){await client.close();throw e}
  const current=()=>{const p=client.getPeer(remote.peerId);if(!p?.connected||p.peerId!==remote.peerId||p.transportSecurity?.postQuantum!==true||p.transportSecurity.profile!==profile)throw Error('Pinned PQ chat peer unavailable');return p}
  onData=m=>{
    if(closed||!handler||m.from!==remote.peerId||typeof m.id!=='string'||!m.id.startsWith('rq-'))return
    try{
      const peer=current();if(m.peer!==peer)return
      const data=m.data
      if(!(data instanceof Uint8Array)||data.length<2||data.length>1+Math.max(H3_CHAT_CERT_BYTES,H3_CHAT_MAX_MESSAGE_BYTES))throw Error('Invalid bounded chat bridge frame')
      let status=0
      try{handler(data);status=1}catch{}
      void peer.send(Uint8Array.of(status),m.id).catch(()=>{})
    }catch{}
  }
  const request=async(peer,kind,bytes)=>{
    const response=await peer.request(packet(kind,bytes))
    if(response.length!==1||response[0]!==1||current()!==peer)throw Error('Pinned remote chat queue rejected request')
  }
  return Object.freeze({chainId,
    setHandler(fn){if(handler||typeof fn!=='function')throw Error('Chat bridge handler already configured');handler=fn},
    get connected(){try{current();return true}catch{return false}},
    async send(cert,raw){
      if(closed||!handler||cert.length!==H3_CHAT_CERT_BYTES||raw.length>H3_CHAT_MAX_MESSAGE_BYTES)throw Error('Invalid bounded chat bridge request')
      const peer=current()
      if(previous!==peer){known=new Set();previous=peer}
      const id=Buffer.from(raw.subarray(4,68)).toString('hex')
      if(!known.has(id)){
        if(known.size>=64)throw Error('Chat bridge device capacity')
        await request(peer,1,cert);known.add(id)
      }
      await request(peer,2,raw)
    },
    async close(){closed=true;handler=undefined;known.clear();await client.close()}
  })
}
