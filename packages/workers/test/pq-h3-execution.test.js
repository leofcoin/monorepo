import test from 'node:test'
import assert from 'node:assert/strict'
import {createHash} from 'node:crypto'
import {fileURLToPath,pathToFileURL} from 'node:url'
import {join} from 'node:path'
import {encodeValue} from '@leofcoin/binary'
import {createPqH3Genesis,encodePqH3Genesis,validatePqH3Genesis} from '@leofcoin/lib/pq-h3-genesis'
import {encodeH3UnsignedTransfer,signH3Transfer,verifiedH3TransferBytes} from '@leofcoin/lib/pq-h3-transactions'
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
test('actual built H3 worker executes compact certified transfer, previews atomically and cold replays',{skip:!wallet,timeout:90000},async t=>{
 const ws=Array.from({length:5},(_,i)=>PqH3Wallet.fromSeed(createHash('sha512').update('synthetic-only-h3-worker-'+i).digest(),i))
 t.after(()=>ws.forEach(w=>w.destroy()))
 const ms=ws.slice(0,4).sort((a,b)=>a.selectedAccount<b.selectedAccount?-1:1),creator=ms[0].selectedAccount
 const b=createPqH3Genesis({creator,target:'1000',initial:'1000',allocations:ms.map(w=>({address:w.selectedAccount,amount:'250'})),committee:ms.map(w=>w.publicKey),dexFactory:true}),artifact=encodePqH3Genesis(b),g=validatePqH3Genesis(artifact,b.chainId);ws.forEach(w=>w.bindChainId(g.chainId))
 const init={genesis:artifact,expectedChainId:g.chainId},first=await start(t),second=await start(t)
 assert.equal(await first('initH3',init),true);assert.equal(await second('initH3',init),true)
 const snap=()=>first('snapshotH3'),same=(a,b)=>assert.deepEqual(encodeValue(a),encodeValue(b)),initial=await snap(),native=s=>s.snapshot.states[g.addresses.nativeToken]
 same(initial,await second('snapshotH3'));assert.equal(native(initial).totalSupply,1000n);assert.deepEqual(Object.keys(initial.snapshot.states).sort(),Object.values(g.addresses).sort())
 await assert.rejects(first('initH2',init),/Raw IPC|fresh dedicated/);await assert.rejects(first('initH3',init),/fresh dedicated/)
 for(const type of ['init','execute','snapshot','get','applyH2','previewH2','snapshotH2','run','contracts','collectFee','settleRewards','addLoadedBlock'])await assert.rejects(first(type,{}))
 same(initial,await snap())
 const tx=(nonce,amount,recipient=ms[1].selectedAccount)=>signH3Transfer(g,encodeH3UnsignedTransfer({from:creator,recipient,amount,nonce,timestamp:2}),ms[0])
 const create=async(parent,transactions,round=0n)=>{
  const index=parent?parent.block.index+1n:0n,scope={index,round},producer=ms.find(w=>w.selectedAccount===C.h3DesignatedProposer(g,index,round))
  const header={index,previousHash:parent?.block.id??'0x0',timestamp:Number(index)+1,producer:producer.selectedAccount,transactionIds:transactions.map(x=>x.id)}
  const block=await C.signH3Block(g,C.encodeH3UnsignedBlock(g,header),parent,transactions,producer);scope.blockId=block.id
  const body={block:C.h3BlockBytes(block),round,transactions:transactions.map(verifiedH3TransferBytes)}
  const proposal=await C.signH3RoundProposal(g,scope,C.encodeH3UnsignedRoundProposal(g,scope,producer.selectedAccount),producer)
  const votes=await Promise.all(ms.slice(0,3).map(async w=>C.h3VoteBytes(await C.signH3Vote(g,'precommit',C.encodeH3UnsignedVote(g,'precommit',scope,w.selectedAccount),scope,w))))
  const cert=C.createH3Certificate(g,block,round,votes)
  return {cert,preview:{...body,proposal:C.h3RoundProposalBytes(proposal)},apply:{...body,certificate:C.h3CertificateBytes(cert)}}
 }
 const genesis=await create(null,[]);await first('previewH3',genesis.preview);same(initial,await snap());assert.equal((await first('applyH3',genesis.apply)).index,0n)
 const one=await create(genesis.cert,[await tx(1,20n)]),pre=await snap();assert.equal((await first('previewH3',one.preview)).preview,true);same(pre,await snap())
 assert.equal((await first('applyH3',one.apply)).index,1n);const after=await snap();assert.equal(native(after).balances[creator],230n);assert.equal(native(after).balances[ms[1].selectedAccount],270n);assert.deepEqual(after.nonces,[[creator,1]]);assert.equal(after.snapshot.info.totalTransferAmount,20n)
 const fail=await create(one.cert,[await tx(2,1n),await tx(3,999n)]);await assert.rejects(first('previewH3',fail.preview));same(after,await snap());await assert.rejects(first('applyH3',fail.apply));same(after,await snap())
 const two=await create(one.cert,[await tx(2,5n,ws[4].selectedAccount)]);await first('applyH3',two.apply);const final=await snap();assert.equal(native(final).balances[ws[4].selectedAccount],5n);assert.equal(native(final).totalSupply,1000n)
 await assert.rejects(first('applyH3',two.apply));same(final,await snap())
 for(const row of [genesis,one,two])await second('applyH3',row.apply);same(final,await second('snapshotH3'))
})
