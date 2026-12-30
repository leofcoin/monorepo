import test from 'node:test'
import assert from 'node:assert/strict'
import {mkdtemp,rm,realpath} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {pathToFileURL} from 'node:url'
import {createHash} from 'node:crypto'
import {encodeValue} from '@leofcoin/binary'
import {PqH3Ledger,encodeH3LedgerRecord} from '@leofcoin/chain/pq-h3-ledger'
import {createPqH3Genesis,encodePqH3Genesis,validatePqH3Genesis} from '@leofcoin/lib/pq-h3-genesis'
import {encodeH3UnsignedTransfer,signH3Transfer,verifiedH3TransferBytes} from '@leofcoin/lib/pq-h3-transactions'
import * as C from '@leofcoin/lib/pq-h3-consensus'
import {PqH3ValidatorJournal} from '@leofcoin/chain/pq-h3-validator-journal'
const wallet=process.env.LEOFCOIN_H3_WALLET_CANDIDATE??process.env.LEOFCOIN_PQ_H3_WALLET_PACKAGE_DIR
const {PqH3Wallet}=wallet?await import(pathToFileURL(join(wallet,'exports/pq-h3-wallet.js')).href):{}
test('real signed ledger and validator journal continue past former lifetime cap without resetting balances',{skip:!wallet,timeout:600000},async t=>{
 const temp=await realpath(await mkdtemp(join(tmpdir(),'lfc-h3-ledger-'))),root=join(temp,'node'),opened=[],ws=Array.from({length:5},(_,i)=>PqH3Wallet.fromSeed(createHash('sha512').update('synthetic-only-h3-ledger-'+i).digest(),i))
 t.after(async()=>{for(const l of opened){try{await l.close()}catch{}}ws.forEach(w=>w.destroy());await rm(temp,{recursive:true,force:true})})
 const ms=ws.slice(0,4).sort((a,b)=>a.selectedAccount<b.selectedAccount?-1:1),creator=ms[0].selectedAccount,input={creator,target:'1000',initial:'1000',allocations:ms.map(w=>({address:w.selectedAccount,amount:'250'})),committee:ms.map(w=>w.publicKey),dexFactory:true}
 const built=createPqH3Genesis(input),artifact=encodePqH3Genesis(built),g=validatePqH3Genesis(artifact,built.chainId);ws.forEach(w=>w.bindChainId(g.chainId))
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
 const ledger=await create(root),journals=[]
 t.after(async()=>{for(const journal of journals)try{await journal.close()}catch{}})
 const journalRoot=join(temp,'journal'),journal=await PqH3ValidatorJournal.create(journalRoot,artifact,g.chainId,creator,ms[0],ledger);journals.push(journal)
 let parent=null
 const first=await tx(1,20n)
 for(let index=0;index<=1023;index++){
  const next=await block(parent,index===1?[first]:[])
  await ledger.commit(next.apply);parent=next.cert
 }
 const anchor=await ledger.tip(),before=await ledger.snapshot();assert.equal(anchor.index,1023n);assert.equal(balances(before)[creator],230n)
 await journal.close();await ledger.close()
 const resumed=await open(root,anchor),reopened=await PqH3ValidatorJournal.open(journalRoot,artifact,g.chainId,creator,ms[0],resumed);journals.push(reopened)
 assert.equal((await reopened.state()).height,1024n)
 same(before,await resumed.snapshot())
 const afterTx=await tx(2,5n,ws[4].selectedAccount,[first.id])
 const next=await block(parent,[afterTx]);await resumed.commit(next.apply)
 const last=await block(next.cert,[]);await resumed.commit(last.apply)
 const end=await resumed.snapshot(),endAnchor=await resumed.tip();assert.equal(endAnchor.index,1025n);assert.equal(balances(end)[creator],225n);assert.equal(balances(end)[ws[4].selectedAccount],5n)
 assert.equal((await reopened.state()).height,1026n);await reopened.close();await resumed.close()
 const cold=await open(root,endAnchor);same(end,await cold.snapshot());same(await cold.record(1024n),next.apply);await cold.close()
})
