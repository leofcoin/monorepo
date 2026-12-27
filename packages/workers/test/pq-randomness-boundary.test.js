import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtemp, rm, symlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'
import { ContractMessage } from '@leofcoin/messages'
import { PqIdentity } from '@leofcoin/lib/pq'
import { createPqGenesis } from '@leofcoin/lib/pq-genesis'
import BinaryWorker from '../exports/binary-worker.js'

// Real isolated worker; no actual wallet, network, or ledger activity is used.
test('PQ worker rejects supplied unfinalized randomness before mutation; ordinary execution remains available', {timeout:30000}, async t=>{
  const root=await mkdtemp(join(tmpdir(),'lfc-pq-random-boundary-'))
  const workers=[]
  t.after(async()=>{for(const worker of workers)worker.terminate();await rm(root,{recursive:true,force:true})})
  await symlink(fileURLToPath(new URL('../../../node_modules',import.meta.url)),join(root,'node_modules'),'dir')
  const output=join(root,'machine-worker.mjs')
  await build({entryPoints:[fileURLToPath(new URL('../src/machine-worker.ts',import.meta.url))],outfile:output,bundle:true,
    packages:'external',platform:'node',format:'esm',target:'node24',logLevel:'silent',
    plugins:[{name:'bundle-bytecodes',setup(builder){builder.onResolve({filter:/^@leofcoin\/lib\/bytecodes\.json$/},()=>
      ({path:fileURLToPath(new URL('../../lib/src/bytecodes.json',import.meta.url))}))}}]})
  const seed=crypto.getRandomValues(new Uint8Array(64));let creator
  try{creator=new PqIdentity(seed)}finally{seed.fill(0)}
  t.after(()=>creator.destroy())
  const address=creator.selectedAccount
  const genesis=await createPqGenesis({creator:address,target:'100',initial:'100',allocations:[{address,amount:'100'}],dexFactory:false})
  const contracts=new Map()
  const custom=new ContractMessage({creator:address,constructorParameters:[],contract:new TextEncoder().encode(`return class ResearchRandom {
    constructor(state) { this.count = Number(state?.count ?? 0) }
    get state() { return { count: this.count } }
    draw() { this.count += 1; return crypto.randomUUID() }
    increment() { this.count += 1; return this.count }
  }`)})
  const customHash=await custom.hash();contracts.set(customHash,custom.encoded)
  for(const encoded of Object.values(genesis.bytecodes)){
    const message=new ContractMessage(Uint8Array.from(encoded.split(','),Number));contracts.set(await message.hash(),message.encoded)
  }
  const start=async input=>{
    const worker=await new BinaryWorker(output);workers.push(worker)
    const pending=new Map()
    worker.worker.on('error',error=>{for(const {reject,timer} of pending.values()){clearTimeout(timer);reject(error)}pending.clear()})
    worker.onmessage(message=>{
      if(message.type==='ask')worker.postMessage({id:message.id,input:message.question==='peers'?[]:contracts.get(message.input)})
      else if(pending.has(message.id)){
        const {resolve,reject,timer}=pending.get(message.id);clearTimeout(timer);pending.delete(message.id)
        if(message.type.endsWith('Error'))reject(new Error(message.message));else if(message.type==='response')resolve(message.value)
      }
    })
    let next=0
    const req=(type,input)=>new Promise((resolve,reject)=>{
      const id=String(++next),timer=setTimeout(()=>{pending.delete(id);reject(Error(`Worker ${type} timed out`))},8000)
      pending.set(id,{resolve,reject,timer});worker.postMessage({id,type,input})
    })
    await req('init',{peerid:'fixture',blocks:[],...input})
    await req('run',{hash:customHash,decoded:custom.decoded,encoded:custom.encoded})
    return req
  }
  const worker=await start({genesis})
  const input={contract:customHash,method:'draw',params:[],sender:address,executionSeed:'synthetic-call',executionTimestamp:1}
  // Before the guard this direct input produces a UUID from arbitrary input.
  for(const randomness of ['supplied-unfinalized-seed','',null]){
    await assert.rejects(worker('execute',{...input,executionRandomness:randomness}),/PQ contract randomness requires finalized beacon integration/)
    assert.equal((await worker('snapshot')).states[customHash].count,0)
  }
  await assert.rejects(worker('execute',input),/requires finalized beacon randomness/)
  assert.equal((await worker('snapshot')).states[customHash].count,0)
  assert.equal(await worker('execute',{...input,method:'increment'}),1)
  assert.equal((await worker('snapshot')).states[customHash].count,1)
  // Legacy test worker API remains unchanged; no production PQ fallback.
  const legacy=await start({})
  assert.match(await legacy('execute',{...input,executionRandomness:'legacy-fixture-seed'}),/^[0-9a-f-]{36}$/)
})
