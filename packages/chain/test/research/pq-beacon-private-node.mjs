// Test-only subprocess: all secrets synthetic, private rows sent directly to
// independently pinned loopback peers using standard TLS 1.3. The coordinator
// supplies a simulated finalized dealer selection, not real BFT consensus.
import { execFileSync } from 'node:child_process'
import { readFile, open, realpath, mkdir, lstat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, relative, isAbsolute } from 'node:path'
import { once } from 'node:events'
import { PqIdentity, PQ_NETWORK, verifyPqDigest, PQ_SIGNATURE_BYTES } from '@leofcoin/lib/pq'
import { bytesToHex, hexToBytes } from '@noble/hashes/utils.js'
import { makeResearchDealer, researchTranscriptDigest, verifyResearchRow, researchOpening } from './pq-mulberry.ts'
import { researchApprovalDigest, researchSelectionDigest, recoverResearchBeacon } from './pq-beacon-flow.ts'
import { reserveResearchDigest, reserveResearchRelease, checkResearchReservedRelease } from './pq-beacon-journal.ts'
import { verifyPqBeaconReleaseCertificate } from '../../src/consensus/pq-beacon-release.ts'
import { createPinnedPqServer, connectPinnedPqPeer } from '../../../../test/helpers/pq-tls-reference.js'

const dir = await realpath(process.env.LEOFCOIN_PQ_BEACON_TEMP_NODE || '.')
const rel = relative(await realpath(tmpdir()), dir)
if(!rel || rel.startsWith('..') || isAbsolute(rel) || !process.env.LEOFCOIN_PQ_BEACON_TEMP_NODE) throw Error('private data root must be a designated temporary directory')
const keyPath=join(dir,'tls.key.pem'), certPath=join(dir,'tls.cert.pem'), seedPath=join(dir,'synthetic-seed.bin')
const restarting=process.env.LEOFCOIN_PQ_BEACON_RESTART==='1'
const rootInfo=await lstat(dir)
if(!rootInfo.isDirectory()||(rootInfo.mode&0o077)!==0)throw Error('private test directory required')
const readPrivate=async path=>{const info=await lstat(path);if(!info.isFile()||(info.mode&0o077)!==0)throw Error('invalid private test file');return readFile(path)}
if(!restarting){
  execFileSync('openssl',['req','-x509','-newkey','ML-DSA-87','-noenc','-keyout',keyPath,'-out',certPath,'-days','1','-subj','/CN=localhost','-addext','subjectAltName=DNS:localhost','-addext','basicConstraints=critical,CA:FALSE','-addext','keyUsage=critical,digitalSignature'],{timeout:10000,stdio:'pipe'})
  const fresh=crypto.getRandomValues(new Uint8Array(64));const handle=await open(seedPath,'wx',0o600)
  try{await handle.writeFile(fresh);await handle.sync()}finally{fresh.fill(0);await handle.close()}
}
const tlsIdentity={key:await readPrivate(keyPath),cert:await readFile(certPath)}
const seed=await readPrivate(seedPath);if(seed.length!==64)throw Error('invalid synthetic seed')
const identity=new PqIdentity(seed);seed.fill(0)
const journal=join(dir,'journal');if(!restarting)await mkdir(journal,{mode:0o700})
const parent=await open(dir,'r');try{await parent.sync()}finally{await parent.close()}
const peers=new Map(),servers=new Map(),connections=new Set(),rows=new Map()
let epoch,self,selection,authorizedRound=0,previous,lastLocal
const MAX_FRAME=2*1024*1024
const ownAddress=identity.selectedAccount
const ctxFor=dealer=>({sessionId:epoch.sessionId,epoch:epoch.epoch,dealer,members:epoch.committee.length,batchSize:epoch.batchSize})
const frame=value=>{const bytes=Buffer.from(JSON.stringify(value));if(bytes.length>MAX_FRAME)throw Error('frame too large');const h=Buffer.alloc(4);h.writeUInt32BE(bytes.length);return Buffer.concat([h,bytes])}
const readFrame=socket=>new Promise((resolve,reject)=>{
  let length,buffer=Buffer.alloc(0),settled=false
  const finish=(error,value)=>{if(settled)return;settled=true;clearTimeout(timer);socket.off('data',data);socket.off('error',onError);socket.off('close',onClose);error?reject(error):resolve(value)}
  const onError=error=>finish(error), onClose=()=>finish(Error('connection closed before complete frame'))
  const data=chunk=>{try{if(buffer.length+chunk.length>MAX_FRAME+4)throw Error('incoming frame too large');buffer=Buffer.concat([buffer,chunk]);if(length===undefined&&buffer.length>=4){length=buffer.readUInt32BE(0);if(length<1||length>MAX_FRAME)throw Error('invalid frame length')}if(length!==undefined&&buffer.length>=length+4){if(buffer.length!==length+4)throw Error('trailing frame bytes');finish(undefined,JSON.parse(buffer.subarray(4).toString('utf8')))}}catch(e){finish(e)}}
  const timer=setTimeout(()=>finish(Error('frame timeout')),8000);socket.on('data',data);socket.once('error',onError);socket.once('close',onClose)
})
const request=async(peer,type,payload)=>{
  const target=peers.get(peer);if(!target?.port)throw Error('peer endpoint unavailable')
  const socket=await connectPinnedPqPeer({identity:tlsIdentity,peerCertificate:target.cert,host:'127.0.0.1',port:target.port,servername:'localhost'})
  try{const response=readFrame(socket);socket.write(frame({type,payload}));const reply=await response;if(!reply.ok)throw Error(reply.error);return reply.value}finally{socket.destroy()}
}
const persistPrivate=async(dealer,transcript,row)=>{
  const publicDigest=researchTranscriptDigest(transcript,ctxFor(dealer))
  if(!verifyResearchRow(transcript,row,ctxFor(dealer))||row.receiver!==self)throw Error('invalid private row')
  const stored={transcript,row,publicDigest};const path=join(dir,`private-dealer-${dealer}.json`)
  const bytes=JSON.stringify(stored);let f
  try{f=await open(path,'wx',0o600);await f.writeFile(bytes,'utf8');await f.sync()}catch(error){if(error.code!=='EEXIST')throw error;if(await readFile(path,'utf8')!==bytes)throw Error('conflicting private row')}finally{await f?.close()}
  const parent=await open(dir,'r');try{await parent.sync()}finally{await parent.close()}
  rows.set(dealer,stored)
  const digest=researchApprovalDigest(epoch,dealer,publicDigest)
  await reserveResearchDigest(journal,['approval',epoch.chainId,epoch.sessionId,ownAddress,epoch.epoch,String(dealer)],digest)
  return {validator:ownAddress,signature:bytesToHex(await identity.sign(digest))}
}
const openSlot=(dealer,round)=>{
  if(!selection || Number(round)!==authorizedRound || !selection.some(p=>p.dealer===dealer))throw Error('opening not authorized by finalized fixture round')
  const value=rows.get(dealer);if(!value)throw Error('private row unavailable')
  return researchOpening(value.row,Number((BigInt(round)-1n)%BigInt(epoch.batchSize))+1)
}
const incoming=async(peer,message)=>{
  if(!message||typeof message!=='object'||!epoch)throw Error('invalid request')
  const {type,payload}=message
  if(type==='share'){
    const dealer=epoch.committee.indexOf(peer)+1
    if(payload?.transcript?.context?.dealer!==dealer)throw Error('peer/dealer mismatch')
    return persistPrivate(dealer,payload.transcript,payload.row)
  }
  if(type==='open')return openSlot(payload?.dealer,payload?.round)
  throw Error('unsupported research request')
}
async function makeServer(peer,cert){
  const server=createPinnedPqServer({identity:tlsIdentity,peerCertificate:cert},socket=>{
    connections.add(socket);socket.once('close',()=>connections.delete(socket));socket.once('error',()=>{})
    ;(async()=>{try{const message=await readFrame(socket);const result=await incoming(peer,message);socket.end(frame({ok:true,value:result}))}catch(error){socket.end(frame({ok:false,error:String(error.message)}))}})()
  })
  server.on('tlsClientError',()=>{});server.listen(0,'127.0.0.1');await once(server,'listening');servers.set(peer,server);return server.address().port
}
const verifyPublic=(entry)=>{
  const t=Math.floor((epoch.committee.length-1)/3),q=epoch.committee.length-t
  if(researchTranscriptDigest(entry.transcript,ctxFor(entry.dealer))!==entry.digest||entry.approvals.length!==q)throw Error('invalid dealer public transcript')
  let prev='';const digest=researchApprovalDigest(epoch,entry.dealer,entry.digest)
  for(const a of entry.approvals){if(!epoch.committee.includes(a.validator)||a.validator<=prev||a.signature.length!==PQ_SIGNATURE_BYTES*2||!verifyPqDigest(a.validator,hexToBytes(a.signature),digest,epoch.chainId))throw Error('invalid dealer quorum');prev=a.validator}
}
const commands={
  async configure({context,roster}){
    epoch=context;self=epoch.committee.indexOf(ownAddress)+1;if(self<1||roster.length!==epoch.committee.length)throw Error('invalid roster');identity.bindChainId(epoch.chainId)
    const ports={};for(const record of roster){if(record.address!==ownAddress){peers.set(record.address,{cert:Buffer.from(record.cert,'base64')});ports[record.address]=await makeServer(record.address,peers.get(record.address).cert)}}return ports
  },
  setPorts({ports}){for(const [address,peer] of peers)peer.port=ports[address][ownAddress];return true},
  async produce(){
    if(restarting)throw Error('restarted fixture cannot produce a new dealer')
    const ctx=ctxFor(self);const {transcript,privateRows}=makeResearchDealer(ctx);const digest=researchTranscriptDigest(transcript,ctx)
    const all=await Promise.all(epoch.committee.map((a,i)=>a===ownAddress?persistPrivate(self,transcript,privateRows[i]):request(a,'share',{transcript,row:privateRows[i]})))
    all.sort((a,b)=>a.validator<b.validator?-1:1)
    const entry={dealer:self,digest,transcript,approvals:all.slice(0,epoch.committee.length-Math.floor((epoch.committee.length-1)/3))};verifyPublic(entry);return entry
  },
  async probeEarly({peer,dealer}){try{await request(peer,'open',{dealer,round:'1'});return false}catch(error){return /opening not authorized/.test(error.message)}},
  select({entries}){const t=Math.floor((epoch.committee.length-1)/3);if(restarting||selection||entries.length!==t+1)throw Error('invalid selection');let prev=0;for(const entry of entries){if(entry.dealer<=prev)throw Error('noncanonical selection');verifyPublic(entry);prev=entry.dealer}selection=entries;authorizedRound=1;return true},
  async restore({entries,context,certificate}){
    if(!restarting||selection||!epoch||context.round!=='1'||context.chainId!==epoch.chainId||context.sessionId!==epoch.sessionId||context.epoch!==epoch.epoch||context.batchSize!==epoch.batchSize||JSON.stringify(context.committee)!==JSON.stringify(epoch.committee))throw Error('invalid restart context')
    const proof={context,certificate};await checkResearchReservedRelease(journal,ownAddress,proof)
    const t=Math.floor((epoch.committee.length-1)/3);if(entries.length!==t+1)throw Error('invalid selection')
    const restored=new Map();let prev=0
    for(const entry of entries){
      if(entry.dealer<=prev)throw Error('noncanonical selection');prev=entry.dealer;verifyPublic(entry)
      const stored=JSON.parse(await readPrivate(join(dir,`private-dealer-${entry.dealer}.json`)))
      if(stored.publicDigest!==entry.digest||researchTranscriptDigest(stored.transcript,ctxFor(entry.dealer))!==entry.digest||stored.row.receiver!==self||!verifyResearchRow(stored.transcript,stored.row,ctxFor(entry.dealer)))throw Error('invalid stored private row')
      restored.set(entry.dealer,stored)
    }
    // Prior certificate binds the selected transcript. Do not recover private
    // rows against a coordinator-supplied alternate finalized selection.
    const chosen=entries.map(({dealer,digest})=>({dealer,digest}))
    const expectedTau=researchSelectionDigest(epoch,chosen)
    if(expectedTau!==context.tau)throw Error('restored selection differs from certified transcript')
    for(const [dealer,stored] of restored)rows.set(dealer,stored)
    selection=entries;previous=proof;lastLocal={context,output:certificate.output};authorizedRound=2;return true
  },
  async derive({round,holders}){
    if(Number(round)!==authorizedRound||!selection||holders.some(h=>!epoch.committee.includes(h))||new Set(holders).size!==holders.length||lastLocal?.context?.round===round)throw Error('unauthorized research release')
    const contributions=await Promise.all(selection.map(async entry=>({transcript:entry.transcript,approvals:entry.approvals,openings:await Promise.all(holders.map(peer=>peer===ownAddress?openSlot(entry.dealer,round):request(peer,'open',{dealer:entry.dealer,round})))})))
    const chosen=selection.map(({dealer,digest})=>({dealer,digest}));const result=recoverResearchBeacon(epoch,round,chosen,contributions);if(!result)throw Error('research beacon unavailable')
    const context={network:PQ_NETWORK,chainId:epoch.chainId,sessionId:epoch.sessionId,epoch:epoch.epoch,round,batchSize:epoch.batchSize,tau:result.tau,committee:epoch.committee}
    const digest=await reserveResearchRelease(journal,context,ownAddress,result.output,previous)
    lastLocal={context,output:result.output};return {context,output:result.output,release:{validator:ownAddress,signature:bytesToHex(await identity.sign(digest))}}
  },
  accept({context,certificate}){if(!lastLocal||JSON.stringify(lastLocal.context)!==JSON.stringify(context)||lastLocal.output!==certificate.output||!verifyPqBeaconReleaseCertificate(context,certificate))throw Error('invalid previous release');previous={context,certificate};authorizedRound++;return true},
  async close(){for(const socket of connections)socket.destroy();for(const server of servers.values())await new Promise(resolve=>server.close(resolve));identity.destroy();return true}
}
process.on('message',async message=>{try{const handler=commands[message.command];if(!handler)throw Error('invalid command');const value=await handler(message.payload||{});process.send({id:message.id,ok:true,value},()=>{if(message.command==='close')process.disconnect()})}catch(error){process.send({id:message.id,ok:false,error:String(error.message)})}})
process.on('disconnect',()=>{for(const socket of connections)socket.destroy();for(const server of servers.values())server.close();identity.destroy();process.exit(0)})
process.send({ready:true,address:ownAddress,cert:tlsIdentity.cert.toString('base64')})
