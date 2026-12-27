import test from 'node:test'
import assert from 'node:assert/strict'
import {createHash,createPrivateKey,createPublicKey,verify} from 'node:crypto'
import {hkdf} from '@noble/hashes/hkdf.js'
import {sha512} from '@noble/hashes/sha2.js'
import {pathToFileURL} from 'node:url'
import {join} from 'node:path'
import {encodeValue,decodeValue} from '@leofcoin/binary'
import {BlockMessage,PrecommitMessage} from '@leofcoin/messages'
import {createPqH3Genesis,encodePqH3Genesis,validatePqH3Genesis} from '../exports/pq-h3-genesis.js'
import {PQ_H3_NETWORK,createPqH3SignaturePreimage,pqH3SignatureContext} from '../exports/pq-h3-profile.js'
import {encodeH3UnsignedTransfer,signH3Transfer} from '../exports/pq-h3-transactions.js'
import * as C from '../exports/pq-h3-consensus.js'
import {createPqH2Genesis,encodePqH2Genesis,validatePqH2Genesis} from '../exports/pq-h2-genesis.js'
import {PQ_H2_VERSION} from '../exports/pq-h2-profile.js'
import * as O from '../exports/pq-h2-consensus.js'
const wallet=process.env.LEOFCOIN_H3_WALLET_CANDIDATE
const {PqH3Wallet}=wallet?await import(pathToFileURL(join(wallet,'exports/pq-h3-wallet.js')).href):{}
const {PqH2Wallet}=wallet?await import(pathToFileURL(join(wallet,'exports/pq-h2-wallet.js')).href):{}
const sort=(a,b)=>a.selectedAccount<b.selectedAccount?-1:a.selectedAccount>b.selectedAccount?1:0
const seeds=Array.from({length:5},(_,i)=>createHash('sha512').update('synthetic-only-h3-proof-'+i).digest())
const plan=ws=>({creator:ws[0].selectedAccount,target:'1000',initial:'1000',allocations:ws.slice(0,4).map(w=>({address:w.selectedAccount,amount:'250'})),dexFactory:true})
test('actual H3 compact producer, phase, quorum and justified round proof preserve full signatures and scope',{skip:!wallet},async()=>{
 const wallets=seeds.map((s,i)=>PqH3Wallet.fromSeed(s,i)),old=seeds.map((s,i)=>PqH2Wallet.fromSeed(s,i))
 try{
  const members=wallets.slice(0,4).sort(sort),input={...plan(wallets),committee:members.map(w=>w.publicKey)},built=createPqH3Genesis(input),g=validatePqH3Genesis(encodePqH3Genesis(built),built.chainId)
  assert.throws(()=>createPqH3Genesis({...input,target:'1001'}))
  const foreignBuilt=createPqH3Genesis({...input,dexFactory:false}),foreign=validatePqH3Genesis(encodePqH3Genesis(foreignBuilt),foreignBuilt.chainId)
  wallets.forEach(w=>w.bindChainId(g.chainId))
  const wFor=a=>wallets.find(w=>w.selectedAccount===a)
  const nativeVerify=(purpose,unsigned,sig,w)=>{
   const i=wallets.indexOf(w),derived=hkdf(sha512,seeds[i],Buffer.from('leofcoin:ML-DSA-87:h3-research:key:v1'),Buffer.from(PQ_H3_NETWORK+'\0'+i),32)
   try{const native=createPublicKey(createPrivateKey({key:{kty:'AKP',alg:'ML-DSA-87',pub:Buffer.from(w.publicKey).toString('base64url'),priv:Buffer.from(derived).toString('base64url')},format:'jwk'}))
    assert.equal(verify(null,createPqH3SignaturePreimage(purpose,g.chainId,unsigned,purpose==='producer'?undefined:g.addresses.validators),{key:native,context:pqH3SignatureContext(g.chainId)},sig),true)
   }finally{derived.fill(0)}
  }
  const header={index:0n,previousHash:'0x0',timestamp:1,producer:members[0].selectedAccount,transactionIds:[]},unsigned=C.encodeH3UnsignedBlock(g,header)
  const block=await C.signH3Block(g,unsigned,null,[],members[0]),blockRaw=C.h3BlockBytes(block),body=decodeValue(blockRaw)
  assert.equal(body[2].length,4627);nativeVerify('producer',body[1],body[2],members[0])
  assert.deepEqual(C.verifyH3Block(g,blockRaw,null,[]),block);assert.throws(()=>C.verifyH3Block(foreign,blockRaw,null,[]));assert.throws(()=>C.h3BlockBytes({...block}))
  const scope={index:0n,round:0n,blockId:block.id}
  const vote=async(kind,s,w)=>{const v=await C.signH3Vote(g,kind,C.encodeH3UnsignedVote(g,kind,s,w.selectedAccount),s,w),raw=C.h3VoteBytes(v),d=decodeValue(raw);nativeVerify(kind,d[1],d[2],w);return raw}
  const proposal=await vote('proposal',scope,members[0]),prevotes=await Promise.all(members.slice(0,3).map(w=>vote('prevote',scope,w))),commits=await Promise.all(members.slice(0,3).map(w=>vote('precommit',scope,w)))
  assert.throws(()=>C.verifyH3Vote(g,'prevote',proposal,scope));assert.throws(()=>C.verifyH3Vote(g,'precommit',prevotes[0],scope));assert.throws(()=>C.verifyH3Vote(foreign,'precommit',commits[0],scope))
  const rawVote=decodeValue(commits[0]);const voteUnsigned=decodeValue(rawVote[1]);voteUnsigned[1]=1;rawVote[1]=encodeValue(voteUnsigned);assert.throws(()=>C.verifyH3Vote(g,'prevote',encodeValue(rawVote),scope))
  const nil={...scope,blockId:'nil'};assert.equal(C.verifyH3Vote(g,'prevote',await vote('prevote',nil,members[0]),nil).blockId,'nil');assert.throws(()=>C.encodeH3UnsignedVote(g,'proposal',nil,members[0].selectedAccount))
  assert.throws(()=>C.encodeH3UnsignedVote(g,'proposal',scope,members[1].selectedAccount));assert.throws(()=>C.encodeH3UnsignedVote(g,'prevote',scope,wallets[4].selectedAccount))
  const certificate=C.createH3Certificate(g,block,0n,commits),qc=C.h3CertificateBytes(certificate);assert.deepEqual(C.verifyH3Certificate(g,block,0n,qc).signers,members.slice(0,3).map(w=>w.selectedAccount))
  const qd=decodeValue(qc);assert.equal(qd[4].length,3);assert(qd[4].every(e=>e.length===2&&e[1].length===4627));assert.throws(()=>C.createH3Certificate(g,block,0n,[commits[0],commits[0],commits[2]]));assert.throws(()=>C.createH3Certificate(g,block,0n,[...commits].reverse()));assert.throws(()=>C.verifyH3Certificate(g,block,1n,qc))
  const corrupt=structuredClone(qd);corrupt[4][1][1][0]^=1;assert.throws(()=>C.verifyH3Certificate(g,block,0n,encodeValue(corrupt)))
  const proof=C.createH3PrevoteProof(g,scope,prevotes),next={...scope,round:1n},proposer=wFor(C.h3DesignatedProposer(g,0n,1n))
  const rpUnsigned=C.encodeH3UnsignedRoundProposal(g,next,proposer.selectedAccount,0n,C.h3PrevoteProofBytes(proof)),rp=await C.signH3RoundProposal(g,next,rpUnsigned,proposer),rpWire=C.h3RoundProposalBytes(rp),rd=decodeValue(rpWire)
  nativeVerify('round-proposal',rd[1],rd[2],proposer);assert.equal(C.verifyH3RoundProposal(g,next,rpWire).validRound,0n);assert(C.permitsH3Prevote(g,rp,proof,1n));assert(!C.permitsH3Prevote(g,rp,proof,0n))
  assert.throws(()=>C.verifyH3RoundProposal(g,{...next,round:2n},rpWire));assert.throws(()=>C.encodeH3UnsignedRoundProposal(g,next,proposer.selectedAccount,1n,C.h3PrevoteProofBytes(proof)))
  const t=await signH3Transfer(g,encodeH3UnsignedTransfer({from:wallets[0].selectedAccount,recipient:wallets[4].selectedAccount,amount:2n,nonce:1,timestamp:2}),wallets[0])
  const h={index:1n,previousHash:block.id,timestamp:2,producer:members[1].selectedAccount,transactionIds:[t.id]},child=await C.signH3Block(g,C.encodeH3UnsignedBlock(g,h),certificate,[t],members[1]);assert.equal(C.verifyH3Block(g,C.h3BlockBytes(child),certificate,[t]).id,child.id)
  assert.throws(()=>C.verifyH3Block(g,C.h3BlockBytes(child),{...certificate},[t]));assert.throws(()=>C.verifyH3Block(g,C.h3BlockBytes(child),certificate,[]));await assert.rejects(C.signH3Block(g,C.encodeH3UnsignedBlock(g,{...h,timestamp:0}),certificate,[t],members[1]))
  const oldMembers=old.slice(0,4).sort(sort),oldBuilt=createPqH2Genesis({...plan(old),committee:oldMembers.map(w=>w.selectedAccount)}),oldG=validatePqH2Genesis(encodePqH2Genesis(oldBuilt),oldBuilt.chainId);old.forEach(w=>w.bindChainId(oldG.chainId))
  const oldBlock=await O.signPqH2Block(oldG,new BlockMessage({index:0n,previousHash:'0x0',timestamp:1,reward:0n,fees:0n,transactions:[],validators:oldMembers.map(w=>({address:w.selectedAccount,reward:0n})),producer:oldMembers[0].selectedAccount,producerProof:'',protocolVersion:PQ_H2_VERSION}).encode(),null,[],oldMembers[0]),oldScope={index:0n,round:0n,blockId:oldBlock.id}
  const oldVotes=await Promise.all(oldMembers.slice(0,3).map(async w=>O.pqH2VoteBytes(await O.signPqH2Vote(oldG,'precommit',new PrecommitMessage({index:0n,round:0n,blockHash:oldBlock.id,from:w.selectedAccount,signature:''}).encode(),oldScope,w))))
  const oldQC=O.pqH2CertificateBytes(O.createPqH2Certificate(oldG,oldBlock,0n,oldVotes));assert(qc.length<oldQC.length);assert(blockRaw.length<O.pqH2BlockBytes(oldBlock).length)
  console.log(JSON.stringify({oldBlock:O.pqH2BlockBytes(oldBlock).length,newBlock:blockRaw.length,oldVote:oldVotes[0].length,newVote:commits[0].length,oldQC:oldQC.length,newQC:qc.length,roundProposal:rpWire.length}))
 }finally{[...wallets,...old].forEach(w=>w.destroy())}
})
