import {createHash} from 'node:crypto'
import {pathToFileURL} from 'node:url'
import {join} from 'node:path'
import {createPqH3Genesis,encodePqH3Genesis,validatePqH3Genesis} from '@leofcoin/lib/pq-h3-genesis'
import {encodeH3UnsignedTransfer,signH3Transfer,verifiedH3TransferBytes} from '@leofcoin/lib/pq-h3-transactions'
import * as C from '@leofcoin/lib/pq-h3-consensus'
import {encodeH3LedgerRecord} from '@leofcoin/chain/pq-h3-ledger'
export async function makeFixture(walletDir,recordCount=2,withAlternates=false){
 const {PqH3Wallet}=await import(pathToFileURL(join(walletDir,'exports/pq-h3-wallet.js')).href)
 const wallets=Array.from({length:5},(_,i)=>PqH3Wallet.fromSeed(createHash('sha512').update('synthetic-only-h3-p2p-'+i).digest(),i))
 try{
  const members=wallets.slice(0,4).sort((a,b)=>a.selectedAccount<b.selectedAccount?-1:1)
  const creator=members[0],recipient=wallets[4],built=createPqH3Genesis({creator:creator.selectedAccount,target:'1000',initial:'1000',allocations:members.map(w=>({address:w.selectedAccount,amount:'250'})),committee:members.map(w=>w.publicKey),dexFactory:true}),genesisBytes=encodePqH3Genesis(built),genesis=validatePqH3Genesis(genesisBytes,built.chainId)
  for(const w of wallets)w.bindChainId(genesis.chainId)
  const tx=async(nonce,amount)=>signH3Transfer(genesis,encodeH3UnsignedTransfer({from:creator.selectedAccount,recipient:recipient.selectedAccount,amount,nonce,timestamp:2}),creator)
  const record=async(parent,transactions,timestampOffset=0)=>{
   const index=parent?parent.block.index+1n:0n,round=0n,producer=members.find(w=>w.selectedAccount===C.h3DesignatedProposer(genesis,index,round))
   const b=await C.signH3Block(genesis,C.encodeH3UnsignedBlock(genesis,{index,previousHash:parent?.block.id??'0x0',timestamp:Number(index)+1+timestampOffset,producer:producer.selectedAccount,transactionIds:transactions.map(x=>x.id)}),parent,transactions,producer)
   const scope={index,round,blockId:b.id},votes=await Promise.all(members.slice(0,3).map(async w=>C.h3VoteBytes(await C.signH3Vote(genesis,'precommit',C.encodeH3UnsignedVote(genesis,'precommit',scope,w.selectedAccount),scope,w))))
   const cert=C.createH3Certificate(genesis,b,round,votes),encode=certificate=>encodeH3LedgerRecord(genesis,{block:C.h3BlockBytes(b),round,certificate,transactions:transactions.map(verifiedH3TransferBytes)}),raw=encode(C.h3CertificateBytes(cert))
   if(withAlternates&&index<2n){const alternateVotes=await Promise.all(members.slice(1).map(async w=>C.h3VoteBytes(await C.signH3Vote(genesis,'precommit',C.encodeH3UnsignedVote(genesis,'precommit',scope,w.selectedAccount),scope,w)))),alternate=encode(C.h3CertificateBytes(C.createH3Certificate(genesis,b,round,alternateVotes)));return {cert,raw,alternate}}
   return {cert,raw}
  }
  const zero=await record(null,[]),one=await record(zero.cert,[await tx(1,20n)]),next=verifiedH3TransferBytes(await tx(2,5n)),invalid=verifiedH3TransferBytes(await tx(1,3n))
  const records=[zero.raw,one.raw];let parent=one.cert
  for(let i=2;i<recordCount;i++){const item=await record(parent,[]);records.push(item.raw);parent=item.cert}
  return {genesisBytes,chainId:genesis.chainId,records,...(withAlternates?{alternateRecords:[zero.alternate,one.alternate],conflictingZero:(await record(null,[],1)).raw}:{}),tip:parent.block.id,creator:creator.selectedAccount,recipient:recipient.selectedAccount,nativeToken:genesis.addresses.nativeToken,next,invalid}
 }finally{wallets.forEach(w=>w.destroy())}
}
