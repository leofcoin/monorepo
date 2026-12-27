import assert from 'node:assert/strict'
import test from 'node:test'
import { fork } from 'node:child_process'
import { mkdtemp, mkdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { once } from 'node:events'
import { fileURLToPath } from 'node:url'
import { PQ_BEACON_RELEASE_SCHEMA, verifyPqBeaconReleaseCertificate } from '../../src/consensus/pq-beacon-release.ts'

const enabled=process.env.RUN_PQ_BEACON_NETWORK_TESTS==='1'
const childEntry=fileURLToPath(new URL('../research/pq-beacon-private-node.mjs',import.meta.url))
const spawnNode=(root,restarting=false)=>{
  const child=fork(childEntry,[],{env:{...process.env,LEOFCOIN_PQ_BEACON_TEMP_NODE:root,LEOFCOIN_PQ_BEACON_RESTART:restarting?'1':'0'},stdio:['ignore','ignore','pipe','ipc']});let next=0,stderr=''
  child.stderr.on('data',chunk=>{stderr=(stderr+chunk.toString()).slice(-4000)})
  const ready=new Promise((resolve,reject)=>{const timer=setTimeout(()=>reject(Error('private node startup timeout')),15000);const handle=m=>{if(m.ready){clearTimeout(timer);child.off('message',handle);resolve(m)}};child.on('message',handle);child.once('exit',()=>{clearTimeout(timer);reject(Error('private node exited: '+stderr))})})
  const request=(command,payload={})=>new Promise((resolve,reject)=>{const id=++next;const timer=setTimeout(()=>finish(Error(`${command} timeout: ${stderr}`)),30000);const finish=(error,value)=>{clearTimeout(timer);child.off('message',handle);child.off('exit',closed);error?reject(error):resolve(value)};const handle=m=>{if(m.id===id)finish(m.ok?undefined:Error(m.error),m.value)};const closed=()=>finish(Error(`private node exited: ${stderr}`));child.on('message',handle);child.once('exit',closed);child.send({id,command,payload},error=>{if(error)finish(error)})})
  return {child,ready,request,root}
}

test('four actual private PQ TLS subprocesses: share verification, withholding, restart recovery, deterministic outputs and quorum release over two rounds', {skip:!enabled,timeout:120000},async t=>{
  const dir=await mkdtemp(join(tmpdir(),'lfc-pq-beacon-network-'));const nodes=[]
  t.after(async()=>{for(const node of nodes)if(node.child.exitCode===null&&node.child.signalCode===null){const exited=once(node.child,'exit');node.child.kill();await exited.catch(()=>{})}await rm(dir,{recursive:true,force:true})})
  for(let i=0;i<4;i++){const root=join(dir,`node-${i}`);await mkdir(root,{mode:0o700});nodes.push(spawnNode(root))}
  const info=await Promise.all(nodes.map(n=>n.ready));const roster=info.map(({address,cert})=>({address,cert})).toSorted((a,b)=>a.address<b.address?-1:1)
  const epoch={chainId:'lfc:'+'44'.repeat(32),sessionId:'9a'.repeat(32),epoch:'1',batchSize:2,committee:roster.map(r=>r.address)}
  const byAddress=new Map(info.map((r,i)=>[r.address,nodes[i]]));const portsList=await Promise.all(nodes.map(n=>n.request('configure',{context:epoch,roster})));const ports=Object.fromEntries(info.map((r,i)=>[r.address,portsList[i]]))
  await Promise.all(nodes.map(n=>n.request('setPorts',{ports})))
  // Coordinator receives only public commitments, approvals and released proof;
  // private rows are transferred directly between mutually authenticated peers.
  const selected=await Promise.all([roster[0],roster[2]].map(r=>byAddress.get(r.address).request('produce')))
  assert.equal(await byAddress.get(roster[1].address).request('probeEarly',{peer:roster[0].address,dealer:1}),true)
  await Promise.all(nodes.map(n=>n.request('select',{entries:selected})))
  // A participant that approved shares goes offline before opening/release.
  const withheld=byAddress.get(roster[3].address);const exited=once(withheld.child,'exit');withheld.child.kill();await exited
  const active=roster.slice(0,3)
  let first
  for(const round of ['1','2']){
    const outputs=await Promise.all(active.map((r,i)=>byAddress.get(r.address).request('derive',{round,holders:[active[i].address,active[(i+1)%3].address]})))
    assert.ok(outputs.every(o=>o.output===outputs[0].output&&JSON.stringify(o.context)===JSON.stringify(outputs[0].context)))
    const {context,output}=outputs[0];const certificate={schema:PQ_BEACON_RELEASE_SCHEMA,network:context.network,chainId:context.chainId,sessionId:context.sessionId,epoch:context.epoch,round:context.round,tau:context.tau,output,releases:outputs.map(o=>o.release)}
    assert.equal(verifyPqBeaconReleaseCertificate(context,certificate),true)
    assert.equal(verifyPqBeaconReleaseCertificate(context,{...certificate,releases:certificate.releases.slice(0,2)}),false)
    if(first){assert.notEqual(output,first.output);assert.equal(context.tau,first.context.tau)}else first={output,context}
    await assert.rejects(byAddress.get(active[0].address).request('accept',{context,certificate:{...certificate,releases:certificate.releases.slice(0,2)}}),/invalid previous release/)
    if(round==='1') await assert.rejects(byAddress.get(active[0].address).request('derive',{round:'2',holders:active.slice(0,2).map(r=>r.address)}),/unauthorized research release/)
    await Promise.all(active.map(r=>byAddress.get(r.address).request('accept',{context,certificate})))
    if(round==='1'){
      const address=active[0].address, old=byAddress.get(address)
      const stopped=once(old.child,'exit');old.child.kill('SIGKILL');await stopped
      const restarted=spawnNode(old.root,true);nodes.push(restarted)
      const resumed=await restarted.ready
      assert.equal(resumed.address,address);assert.equal(resumed.cert,roster.find(r=>r.address===address).cert)
      ports[address]=await restarted.request('configure',{context:epoch,roster});byAddress.set(address,restarted)
      await Promise.all(active.map(r=>byAddress.get(r.address).request('setPorts',{ports})))
      await assert.rejects(restarted.request('select',{entries:selected}),/invalid selection/)
      await assert.rejects(restarted.request('derive',{round:'2',holders:active.slice(0,2).map(r=>r.address)}),/unauthorized research release/)
      await assert.rejects(restarted.request('restore',{entries:selected,context,certificate:{...certificate,releases:certificate.releases.slice(0,2)}}),/valid previous release certificate required/)
      await restarted.request('restore',{entries:selected,context,certificate})
    }

  }
  await Promise.all(active.map(r=>byAddress.get(r.address).request('close')))
})
