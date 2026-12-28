import test from 'node:test'
import assert from 'node:assert/strict'
import {mkdtemp,rm,realpath,cp} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {pathToFileURL} from 'node:url'
import {createHash} from 'node:crypto'
import {spawn} from 'node:child_process'
import {encodeValue,decodeValue} from '@leofcoin/binary'
import {PqH3Ledger,encodeH3LedgerRecord,decodeH3LedgerRecord} from '@leofcoin/chain/pq-h3-ledger'
import {createPqH3Genesis,encodePqH3Genesis,validatePqH3Genesis} from '@leofcoin/lib/pq-h3-genesis'
import {encodeH3UnsignedTransfer,signH3Transfer,verifiedH3TransferBytes} from '@leofcoin/lib/pq-h3-transactions'
import * as C from '@leofcoin/lib/pq-h3-consensus'
import Store from '@leofcoin/storage/store'
const wallet=process.env.LEOFCOIN_H3_WALLET_CANDIDATE
const {PqH3Wallet}=wallet?await import(pathToFileURL(join(wallet,'exports/pq-h3-wallet.js')).href):{}
const mutate=async(root,fn)=>{const s=new Store();await s.init('h3-ledger',root,1,false,false);await s.db.open();try{return await fn(s)}finally{await s.db.close()}}
const crashAfterRecord=(root,bytes)=>new Promise((resolve,reject)=>{
 const code="import Store from '@leofcoin/storage/store';const [root,body]=process.argv.slice(1);const s=new Store();await s.init('h3-ledger',root,1,false,false);await s.db.open();await s.reserveUnique('block:0002',Buffer.from(body,'base64'));process.stdout.write('READY\\n');setInterval(()=>{},1000)"
 const child=spawn(process.execPath,['--input-type=module','-e',code,root,Buffer.from(bytes).toString('base64')],{cwd:process.cwd(),stdio:['ignore','pipe','pipe']})
 let out='',err='',ready=false;const timer=setTimeout(()=>{child.kill('SIGKILL');reject(Error('H3 crash fixture timeout '+err))},15000)
 child.stdout.on('data',data=>{out+=data;if(!ready&&out.includes('READY\n')){ready=true;child.kill('SIGKILL')}});child.stderr.on('data',data=>{err+=data})
 child.on('error',e=>{clearTimeout(timer);reject(e)});child.on('exit',(c,s)=>{clearTimeout(timer);if(ready&&s==='SIGKILL')resolve();else reject(Error('H3 fixture failed at durable boundary '+c+' '+err))})
})
test('actual native H3 ledger verifies compact record identity, cold replay, crash receipt repair and rejects corrupt roots',{skip:!wallet,timeout:120000},async t=>{
 const temp=await realpath(await mkdtemp(join(tmpdir(),'lfc-h3-ledger-'))),root=join(temp,'node'),opened=[],ws=Array.from({length:5},(_,i)=>PqH3Wallet.fromSeed(createHash('sha512').update('synthetic-only-h3-ledger-'+i).digest(),i))
 t.after(async()=>{for(const l of opened){try{await l.close()}catch{}}ws.forEach(w=>w.destroy());await rm(temp,{recursive:true,force:true})})
 const ms=ws.slice(0,4).sort((a,b)=>a.selectedAccount<b.selectedAccount?-1:1),creator=ms[0].selectedAccount,input={creator,target:'1000',initial:'1000',allocations:ms.map(w=>({address:w.selectedAccount,amount:'250'})),committee:ms.map(w=>w.publicKey),dexFactory:true}
 const built=createPqH3Genesis(input),artifact=encodePqH3Genesis(built),g=validatePqH3Genesis(artifact,built.chainId);ws.forEach(w=>w.bindChainId(g.chainId))
 const other=createPqH3Genesis({...input,dexFactory:false}),otherArtifact=encodePqH3Genesis(other)
 const open=async(root,anchor)=>{const l=await PqH3Ledger.open(root,artifact,g.chainId,anchor);opened.push(l);return l}
 const create=async(root)=>{const l=await PqH3Ledger.create(root,artifact,g.chainId);opened.push(l);return l}
 const same=(a,b)=>assert.deepEqual(encodeValue(a),encodeValue(b)),balances=s=>s.snapshot.states[g.addresses.nativeToken].balances
 const tx=(nonce,amount,recipient=ms[1].selectedAccount,dependsOn=[])=>signH3Transfer(g,encodeH3UnsignedTransfer({from:creator,recipient,amount,nonce,timestamp:2,dependsOn}),ms[0])
 const block=async(parent,transactions,round=0n)=>{
  const index=parent?parent.block.index+1n:0n,scope={index,round},producer=ms.find(w=>w.selectedAccount===C.h3DesignatedProposer(g,index,round))
  const header={index,previousHash:parent?.block.id??'0x0',timestamp:Number(index)+1,producer:producer.selectedAccount,transactionIds:transactions.map(x=>x.id)}
  const b=await C.signH3Block(g,C.encodeH3UnsignedBlock(g,header),parent,transactions,producer);scope.blockId=b.id
  const body={block:C.h3BlockBytes(b),round,transactions:transactions.map(verifiedH3TransferBytes)}
  const proposal=await C.signH3RoundProposal(g,scope,C.encodeH3UnsignedRoundProposal(g,scope,producer.selectedAccount),producer)
  const votes=await Promise.all(ms.slice(0,3).map(async w=>C.h3VoteBytes(await C.signH3Vote(g,'precommit',C.encodeH3UnsignedVote(g,'precommit',scope,w.selectedAccount),scope,w))))
  const cert=C.createH3Certificate(g,b,round,votes)
  return {cert,preview:{...body,proposal:C.h3RoundProposalBytes(proposal)},apply:{...body,certificate:C.h3CertificateBytes(cert)}}
 }
 const ledger=await create(root);assert.deepEqual(await ledger.tip(),{index:-1n,id:'0x0'});await assert.rejects(create(root));await assert.rejects(open(root))
 const initial=await ledger.snapshot(),zero=await block(null,[]);await ledger.preview(zero.preview);same(initial,await ledger.snapshot());await ledger.commit(zero.apply)
 const afterZero=await ledger.snapshot(),oneTx=await tx(1,20n),one=await block(zero.cert,[oneTx]);await ledger.preview(one.preview);same(afterZero,await ledger.snapshot())
 await assert.rejects(ledger.commit({...one.apply,certificate:one.apply.certificate.subarray(0,-1)}));same(afterZero,await ledger.snapshot())
 const [first,retry]=await Promise.all([ledger.commit(one.apply),ledger.commit(one.apply)]);assert.deepEqual(first,retry)
 const atOne=await ledger.snapshot(),tipOne=await ledger.tip();assert.equal(balances(atOne)[creator],230n)
 const read=await ledger.record(1n);same(read,one.apply);read.block.fill(0);same(await ledger.record(1n),one.apply)
 const otherBlock=await block(zero.cert,[await tx(1,3n)]);await assert.rejects(ledger.commit(otherBlock.apply),/Conflicting/);same(atOne,await ledger.snapshot())
 const bad=await block(one.cert,[await tx(2,999n)]);await assert.rejects(ledger.preview(bad.preview));await assert.rejects(ledger.commit(bad.apply));same(atOne,await ledger.snapshot())
 await ledger.close();const re=await open(root,tipOne);same(atOne,await re.snapshot());await re.close()
 await assert.rejects(PqH3Ledger.open(root,otherArtifact,other.chainId),/pin mismatch/)
 const two=await block(one.cert,[await tx(2,5n,ws[4].selectedAccount,[oneTx.id])]),record=encodeH3LedgerRecord(g,two.apply),decoded=decodeH3LedgerRecord(g,2n,record)
 assert.deepEqual(decoded.tip,{index:2n,id:two.cert.block.id});same(decoded.input,two.apply)
 const direct=decodeValue(record);assert.equal(direct.length,6);assert.equal(direct[1].length,64);assert.throws(()=>decodeH3LedgerRecord(g,1n,record));assert.throws(()=>decodeH3LedgerRecord(g,2n,record.subarray(0,-1)))
 const receipt=encodeValue(['h3-ledger-receipt:v1',createHash('sha3-512').update(record).digest()])
 await crashAfterRecord(root,record);const recovered=await open(root,tipOne),final=await recovered.snapshot(),tipTwo=await recovered.tip();assert.equal(tipTwo.id,two.cert.block.id);assert.equal(balances(final)[ws[4].selectedAccount],5n);assert.deepEqual(final.nonces,[[creator,2]]);await recovered.close()
 await mutate(root,async s=>assert.deepEqual(await s.get('receipt:0002'),receipt))
 const second=await create(join(temp,'second'));for(const x of [zero,one,two])await second.commit(x.apply);same(final,await second.snapshot());await second.close()
 for(const [name,change,message,anchor] of [
  ['receipt',s=>s.put('receipt:0002',Uint8Array.of(1)),/Corrupt H3 durable receipt/,undefined],
  ['missing',s=>s.delete('block:0001'),/noncontiguous/,undefined],
  ['orphan',s=>s.delete('block:0002'),/orphan receipt/,undefined],
  ['earlier-receipt',s=>s.delete('receipt:0001'),/Missing H3 durable receipt/,undefined],
  ['torn',s=>s.put('block:0002',record.subarray(0,-1)),/binary|end|trunc|canonical|record|value/i,undefined],
  ['removed',async s=>{await s.delete('block:0002');await s.delete('receipt:0002')},/independently pinned tip/,tipTwo]
 ]){const copy=join(temp,name);await cp(root,copy,{recursive:true});await mutate(copy,change);await assert.rejects(open(copy,anchor),message)}
})
