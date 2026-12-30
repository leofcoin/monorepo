import test from 'node:test'
import assert from 'node:assert/strict'
import {mkdtemp,writeFile,rm} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {fork} from 'node:child_process'
import {once} from 'node:events'
import Server from '@netpeer/swarm/server'
import {makeFixture} from './pq-h3-peer-fixture.js'
const dir=process.env.LEOFCOIN_PQ_H3_WALLET_PACKAGE_DIR
const sleep=ms=>new Promise(r=>setTimeout(r,ms))
test('actual Swarm SPQ peers independently sync and recover after Star retry exhaustion without restarting peers',{skip:!dir,timeout:120000},async t=>{
 const fixture=await makeFixture(dir,34),tmp=await mkdtemp(join(tmpdir(),'h3-p2p-')),file=join(tmp,'fixture.json'),wire=x=>Buffer.from(x).toString('base64')
 const children=[]
 let star
 t.after(async()=>{
  // Close the clients first: waiting on a WebSocket listener while clients
  // are still alive can hang CI, particularly on Linux. Never leave a child.
  await Promise.all(children.map(async child=>{
   if(child.exitCode!==null||child.signalCode!==null)return
   const exited=once(child,'exit')
   child.kill('SIGTERM')
   const force=setTimeout(()=>child.kill('SIGKILL'),3000)
   try{await exited}finally{clearTimeout(force)}
  }))
  try{await star?.close()}finally{await rm(tmp,{force:true,recursive:true})}
 })
 await writeFile(file,JSON.stringify({...fixture,genesisBytes:wire(fixture.genesisBytes),records:fixture.records.map(wire),next:wire(fixture.next),invalid:wire(fixture.invalid)}))
 star=new Server(0);await star.ready
 const starPort=star.address().port,starURL='ws://127.0.0.1:'+starPort
 async function peer(seed=false){
  const child=fork(new URL('../scripts/fixtures/pq-h3-peer-child.mjs',import.meta.url),[],{env:{...process.env,H3_PEER_FIXTURE:file,H3_PEER_STAR:starURL,H3_PEER_SEED:seed?'1':'0'},stdio:['ignore','pipe','pipe','ipc']})
  children.push(child);child.stdout.resume();let errors='';child.stderr.on('data',d=>errors=(errors+d).slice(-2000));let id=0;const tasks=new Map()
  const ready=new Promise((r,j)=>{child.on('message',m=>{if(m.ready)r(m.peerId);else if(tasks.has(m.id)){const p=tasks.get(m.id);tasks.delete(m.id);m.error?p.reject(Error(m.error)):p.resolve(m.result)}});child.on('exit',c=>{j(Error('peer exited '+c+' '+errors));for(const p of tasks.values())p.reject(Error('peer exited'))})})
  const call=(op,args={})=>new Promise((resolve,reject)=>{const n=++id;tasks.set(n,{resolve,reject});child.send({id:n,op,...args})})
  return {id:await ready,call}
 }
 const a=await peer(true),b=await peer(),c=await peer()
 for(let n=0;n<50;n++){const peers=await b.call('peers');if(peers.includes(a.id)&&peers.includes(c.id))break;if(n===49)throw Error('SPQ peers unavailable');await sleep(200)}
 const expectation={index:'33',id:fixture.tip,creator:'230',recipient:'20'}
 assert.deepEqual(await b.call('sync',{peer:a.id}),{partial:true,count:32})
 assert.deepEqual(await b.call('sync',{peer:a.id}),expectation)
 assert.deepEqual(await c.call('sync',{peer:b.id}),{partial:true,count:32})
 assert.deepEqual(await c.call('sync',{peer:b.id}),expectation) // second replica serves independently, no central archive
 const result=await b.call('submit',{peer:a.id,bytes:wire(fixture.next)});assert.equal(result.finalized,false);assert.equal(result.queued,true)
 const queue=await a.call('queue');assert.equal(queue.length,1);assert.equal(queue[0].id,result.id)
 await assert.rejects(b.call('submit',{peer:a.id,bytes:wire(fixture.invalid)}),/rejected/)
 // Reproduce a real stopped/restarted Star, beyond the initial two reconnect
 // attempts. All three native clients stay alive with the same PQ identity,
 // wallet-independent certified replica and any queued signed transfer.
 await star.close();await sleep(6000);star=new Server(starPort);await star.ready
 let recovered=false
 for(let n=0;n<100;n++){
  const peers=await b.call('peers')
  if(peers.includes(a.id)&&peers.includes(c.id)){
   try{assert.deepEqual(await b.call('sync',{peer:a.id}),expectation);assert.deepEqual(await c.call('sync',{peer:b.id}),expectation);recovered=true;break}catch{}
  }
  await sleep(500)
 }
 assert.equal(recovered,true,'PQ peers must recover through the same chain after Star restart')
 assert.equal((await a.call('queue'))[0].id,result.id)
})
