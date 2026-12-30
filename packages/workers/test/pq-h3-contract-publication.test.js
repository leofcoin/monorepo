import test from 'node:test'
import assert from 'node:assert/strict'
import {createHash} from 'node:crypto'
import {fileURLToPath,pathToFileURL} from 'node:url'
import {join} from 'node:path'
import {encodeValue} from '@leofcoin/binary'
import {createPqH3Genesis,encodePqH3Genesis,validatePqH3Genesis} from '@leofcoin/lib/pq-h3-genesis'
import {encodeH3UnsignedDeployment,signH3Deployment,verifiedH3TransactionBytes} from '@leofcoin/lib/pq-h3-transactions'
import * as C from '@leofcoin/lib/pq-h3-consensus'
import BinaryWorker from '../exports/binary-worker.js'
const wallet=process.env.LEOFCOIN_H3_WALLET_CANDIDATE
const {PqH3Wallet}=wallet?await import(pathToFileURL(join(wallet,'exports/pq-h3-wallet.js')).href):{}
const start=async t=>{
 const worker=await new BinaryWorker(fileURLToPath(new URL('../exports/machine-worker.js',import.meta.url))),pending=new Map()
 const fail=error=>{for(const p of pending.values()){clearTimeout(p.timer);p.reject(error)}pending.clear()}
 worker.worker.on('error',fail);t.after(()=>{fail(Error('Worker closed'));worker.terminate()})
 worker.onmessage(m=>{if(m.type==='ask'){worker.postMessage({id:m.id,error:'Unexpected H3 external worker question'});return}const p=pending.get(m.id);if(!p)return;pending.delete(m.id);clearTimeout(p.timer);if(m.type.endsWith('Error'))p.reject(Error(m.message));else if(m.type==='response')p.resolve(m.value);else p.reject(Error('Unexpected worker response'))})
 let n=0
 return(type,input)=>new Promise((resolve,reject)=>{const id=String(++n),timer=setTimeout(()=>{pending.delete(id);reject(Error('H3 worker '+type+' timed out'))},15000);pending.set(id,{resolve,reject,timer});worker.postMessage({id,type,input})})
}
test('certified immutable publication previews atomically, rejects unfunded/duplicate/nonce/dependency, and cold replays exactly',{skip:!wallet,timeout:90000},async t=>{
 const ws=Array.from({length:5},(_,i)=>PqH3Wallet.fromSeed(createHash('sha512').update('synthetic-only-h3-contract-worker-'+i).digest(),i))
 t.after(()=>ws.forEach(w=>w.destroy()))
 const ms=ws.slice(0,4).sort((a,b)=>a.selectedAccount<b.selectedAccount?-1:1),creator=ms[0]
 const b=createPqH3Genesis({creator:creator.selectedAccount,target:'1000',initial:'1000',allocations:ms.map(w=>({address:w.selectedAccount,amount:'250'})),committee:ms.map(w=>w.publicKey),dexFactory:false,contractPolicy:'immutable-record:v1'}),artifact=encodePqH3Genesis(b),g=validatePqH3Genesis(artifact,b.chainId)
 ws.forEach(w=>w.bindChainId(g.chainId))
 const init={genesis:artifact,expectedChainId:g.chainId},first=await start(t),second=await start(t)
 await first('initH3',init);await second('initH3',init)
 const snap=()=>first('snapshotH3'),same=(a,b)=>assert.deepEqual(encodeValue(a),encodeValue(b)),initial=await snap()
 same(initial,await second('snapshotH3'));assert.deepEqual(initial.contracts,{})
 const source='class Note {constructor(title){this.title=title}get state(){return {title:this.title}}} return Note'
 const tx=(w,nonce,title='hello',dependsOn=[])=>signH3Deployment(g,encodeH3UnsignedDeployment({from:w.selectedAccount,source,constructorParameters:[title],nonce,timestamp:2,dependsOn}),w)
 const create=async(parent,transactions,round=0n)=>{
  const index=parent?parent.block.index+1n:0n,scope={index,round},producer=ms.find(w=>w.selectedAccount===C.h3DesignatedProposer(g,index,round))
  const header={index,previousHash:parent?.block.id??'0x0',timestamp:Number(index)+1,producer:producer.selectedAccount,transactionIds:transactions.map(x=>x.id)}
  const block=await C.signH3Block(g,C.encodeH3UnsignedBlock(g,header),parent,transactions,producer);scope.blockId=block.id
  const body={block:C.h3BlockBytes(block),round,transactions:transactions.map(verifiedH3TransactionBytes)}
  const proposal=await C.signH3RoundProposal(g,scope,C.encodeH3UnsignedRoundProposal(g,scope,producer.selectedAccount),producer)
  const votes=await Promise.all(ms.slice(0,3).map(async w=>C.h3VoteBytes(await C.signH3Vote(g,'precommit',C.encodeH3UnsignedVote(g,'precommit',scope,w.selectedAccount),scope,w))))
  const cert=C.createH3Certificate(g,block,round,votes)
  return {cert,preview:{...body,proposal:C.h3RoundProposalBytes(proposal)},apply:{...body,certificate:C.h3CertificateBytes(cert)}}
 }
 const genesis=await create(null,[]);await first('previewH3',genesis.preview);same(initial,await snap());await first('applyH3',genesis.apply)
 const oneTx=await tx(creator,1),one=await create(genesis.cert,[oneTx]),before=await snap()
 assert.equal((await first('previewH3',one.preview)).preview,true);same(before,await snap())
 await first('applyH3',one.apply);const after=await snap()
 assert.deepEqual(after.contracts[oneTx.contract.address],oneTx.contract)
 assert.equal(after.snapshot.info.totalTransactions,1n)
 assert.deepEqual(after.nonces,[[creator.selectedAccount,1]])
 assert.equal(after.snapshot.states[g.addresses.nativeToken].balances[creator.selectedAccount],250n)
 for(const rejected of [
  await tx(ws[4],1,'unfunded'),
  await tx(creator,2,'hello'),
  await tx(creator,3,'invalid nonce'),
  await tx(creator,2,'missing dependency',['lfc-pq-research-h3:transaction:'+'aa'.repeat(64)])
 ]){
  const block=await create(one.cert,[rejected])
  await assert.rejects(first('previewH3',block.preview));same(after,await snap())
  await assert.rejects(first('applyH3',block.apply));same(after,await snap())
 }
 const twoTx=await tx(creator,2,'second',[oneTx.id]),duplicate=await tx(creator,3,'second'),failed=await create(one.cert,[twoTx,duplicate])
 await assert.rejects(first('previewH3',failed.preview));same(after,await snap())
 await assert.rejects(first('applyH3',failed.apply));same(after,await snap())
 const two=await create(one.cert,[twoTx]);await first('previewH3',two.preview);same(after,await snap());await first('applyH3',two.apply)
 const final=await snap();assert.equal(Object.keys(final.contracts).length,2)
 await assert.rejects(first('execute',{contract:oneTx.contract.address,method:'state',params:[]}),/Raw IPC/)
 same(final,await snap());for(const row of [genesis,one,two])await second('applyH3',row.apply);same(final,await second('snapshotH3'))
})
