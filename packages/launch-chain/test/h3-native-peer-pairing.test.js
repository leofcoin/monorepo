import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, stat, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { request } from 'node:http'
import { openNativePeerPairing } from '../src/h3-native-peer-pairing.ts'
import { pairNativePeer, getPairedNativePeer, clearNativePeerPairing, selectedH3SyncPeers, nativePeerPairingState, setNativePeerConnection, parseNativePeerPairing } from '../../node/src/controllers/native-peer-pairing.ts'
const chain='lfc-pq-research-h3:chain:'+'ab'.repeat(64),otherChain='lfc-pq-research-h3:chain:'+'cd'.repeat(64)
const peer='pq-peer1:'+'11'.repeat(64),otherPeer='pq-peer1:'+'22'.repeat(64),origin='https://node.leofcoin.org'
const fetcher=(url,options)=>fetch(url,{...options,headers:{...options.headers,Origin:origin}})
const parseFile=async file=>JSON.parse(await readFile(file,'utf8')).pairingUrl

test('one-time native peer pairing capability: exact origin, private file, strict chain/peer, no additional API or fallback',async()=>{
 const root=await mkdtemp(join(tmpdir(),'h3-native-pairing-'))
 let listener
 try{
  listener=await openNativePeerPairing({root,peerId:peer,chainId:chain})
  const first=await parseFile(listener.pairingFile),p=parseNativePeerPairing(first)
  assert.equal((await stat(listener.pairingFile)).mode&0o777,0o600)
  const call=(token=p.token,options={})=>fetch(p.origin+(options.path??'/pair'),{method:'POST',headers:{Origin:origin,Authorization:'Bearer '+token,'Content-Type':'application/json',...options.headers},body:options.body??'{}'})
  assert.equal((await call('a'.repeat(43))).status,401)
  const denied=await call(p.token,{headers:{Origin:'https://evil.example'}})
  assert.equal(denied.status,403);assert.equal(denied.headers.get('access-control-allow-origin'),null)
  assert.equal((await call(p.token,{path:'/wallet'})).status,403)
  assert.equal((await call(p.token,{path:'/pair?unexpected=1'})).status,403)
  assert.equal((await call(p.token,{body:'{"wallet":true}'})).status,400)
  const preflight=await fetch(p.origin+'/pair',{method:'OPTIONS',headers:{Origin:origin,'Access-Control-Request-Method':'POST','Access-Control-Request-Headers':'authorization,content-type','Access-Control-Request-Private-Network':'true'}})
  assert.equal(preflight.status,204);assert.equal(preflight.headers.get('access-control-allow-origin'),origin);assert.equal(preflight.headers.get('access-control-allow-private-network'),'true')
  const hostStatus=await new Promise((resolve,reject)=>{const req=request(p.origin+'/pair',{method:'POST',headers:{Host:'localhost:'+listener.port,Origin:origin,Authorization:'Bearer '+p.token,'Content-Type':'application/json'}},res=>{res.resume();resolve(res.statusCode)});req.on('error',reject);req.end('{}')})
  assert.equal(hostStatus,403)
  const paired=await pairNativePeer(first,chain,{fetcher})
  assert.deepEqual(paired,{peerId:peer,connection:'waiting'})
  assert.deepEqual(selectedH3SyncPeers([otherPeer,peer]),[peer])
  assert.deepEqual(selectedH3SyncPeers([otherPeer]),[])
  setNativePeerConnection(otherPeer,'fresh');assert.equal(nativePeerPairingState().connection,'waiting')
  setNativePeerConnection(peer,'connected');assert.equal(nativePeerPairingState().connection,'connected')
  assert.equal((await call()).status,401) // already consumed
  const second=await parseFile(listener.pairingFile);assert.notEqual(first,second)
  await assert.rejects(pairNativePeer(second,otherChain,{fetcher}),/different chain/)
  assert.equal(getPairedNativePeer(),peer)
  const third=await parseFile(listener.pairingFile)
  const response=await pairNativePeer(third,chain,{fetcher});assert.equal(response.peerId,peer)
  clearNativePeerPairing();assert.deepEqual(selectedH3SyncPeers([otherPeer,peer]),[otherPeer,peer])
  await assert.rejects(openNativePeerPairing({root,peerId:'invalid',chainId:chain}),/Invalid native/)
  await assert.rejects(openNativePeerPairing({root,peerId:peer,chainId:chain,fixtureOrigin:'https://evil.example'}),/Invalid pairing origin/)
  for(const value of ['https://127.0.0.1:8080/#'+'a'.repeat(43),'http://localhost:20/#'+'a'.repeat(43),'http://127.0.0.1:65536/#'+'a'.repeat(43),'http://evil.example:80/#'+'a'.repeat(43),'http://127.0.0.1:80/?a=1#'+'a'.repeat(43)])assert.throws(()=>parseNativePeerPairing(value))
  await assert.rejects(pairNativePeer(third,chain,{fetcher:async()=>new Response(JSON.stringify({protocol:'h3-native-peer-v1',chainId:chain,peerId:'peer:invalid'}),{headers:{'Content-Type':'application/json'}})}),/invalid peer/)
  await assert.rejects(pairNativePeer(third,chain,{fetcher:async()=>new Response(JSON.stringify({protocol:'h3-native-peer-v1',chainId:chain,peerId:peer,privateKey:'not permitted'}),{headers:{'Content-Type':'application/json'}})}),/invalid peer/)
  assert.equal(getPairedNativePeer(),null)
 }finally{clearNativePeerPairing();await listener?.close();await rm(root,{force:true,recursive:true})}
})
