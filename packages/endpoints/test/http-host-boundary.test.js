import test from 'node:test'
import assert from 'node:assert/strict'
import {request} from 'node:http'
import http from '../exports/http.js'
import {decodeWire} from '@leofcoin/binary'

test('native HTTP RPC accepts ordinary authority, rejects malformed authority, no host-derived URL, preserves CORS and exact errors',async t=>{
 const identity={network:'leofcoin:peach',chainId:'lfc:'+'a'.repeat(64)}
 const server=http({getChainIdentity:async()=>identity},0,'peach')
 t.after(()=>new Promise(r=>server.close(r)));await new Promise(r=>server.once('listening',r))
 const call=(method,path,headers)=>new Promise((resolve,reject)=>{
  const req=request({hostname:'127.0.0.1',port:server.address().port,method,path,headers},res=>{
   const chunks=[];res.on('data',x=>chunks.push(x));res.on('end',()=>resolve({status:res.statusCode,headers:res.headers,bytes:Buffer.concat(chunks)}))
  });req.on('error',reject);req.end()
 })
 const docs=await call('GET','/',{Host:'localhost'});assert.equal(docs.status,200);assert.equal(docs.headers['content-type'],'text/plain; charset=utf-8');assert.ok(docs.bytes.length>0)
 const authority='127.0.0.1:'+server.address().port
 const ok=await call('GET','/chainIdentity',{Host:authority});assert.equal(ok.status,200);assert.deepEqual(decodeWire('rpc',ok.bytes),identity)
 const dns=await call('GET','/chainIdentity',{Host:'example.test:443'});assert.equal(dns.status,200);assert.deepEqual(decodeWire('rpc',dns.bytes),identity)
 const invalid=await call('GET','/chainIdentity',{Host:'not a valid host'});assert.equal(invalid.status,400)
 const unknown=await call('GET','/no-such-route',{Host:authority});assert.equal(unknown.status,404);assert.deepEqual(decodeWire('rpc',unknown.bytes),{error:'RPC route not found'})
 const preflight=await call('OPTIONS','/chainIdentity',{Host:authority,Origin:'https://example.test','Access-Control-Request-Method':'POST','Access-Control-Request-Headers':'content-type'});assert.equal(preflight.status,204);assert.equal(preflight.headers['access-control-allow-origin'],'*');assert.match(preflight.headers['access-control-allow-methods'],/POST/)
})
