import test from 'node:test'
import assert from 'node:assert/strict'
import {mkdtemp,realpath,rm} from 'node:fs/promises'
import {join} from 'node:path'
import {tmpdir} from 'node:os'
import {ml_dsa87} from '@noble/post-quantum/ml-dsa.js'
import {encodeValue,decodeValue} from '@leofcoin/binary'
import {PqH3Ledger} from '@leofcoin/chain/pq-h3-ledger'
import {pqH3Address} from '@leofcoin/lib/pq-h3-address'
import {createPqH3Genesis,encodePqH3Genesis,validatePqH3Genesis} from '@leofcoin/lib/pq-h3-genesis'
import {PQ_H3_NETWORK,PQ_H3_SCHEME,pqH3SignatureContext} from '@leofcoin/lib/pq-h3-profile'
import {signH3Transfer,encodeH3UnsignedTransfer,verifyH3Transaction,verifiedH3TransactionBytes} from '@leofcoin/lib/pq-h3-transactions'
import * as C from '@leofcoin/lib/pq-h3-consensus'
import * as A from '@leofcoin/lib/pq-h3-validator-admission'

test('actual native H3 workers: certified validator admission and rotation, escrow, nonce, replay and release', {timeout:120000}, async t=>{
 const temp=await realpath(await mkdtemp(join(tmpdir(),'h3-admission-'))),roots=Array.from({length:5},(_,i)=>join(temp,'node-'+i)),opened=[]
 const keys=Array.from({length:6},(_,i)=>ml_dsa87.keygen(new Uint8Array(32).fill(170+i)))
 t.after(async()=>{for(const l of opened)await l.close().catch(()=>{});keys.forEach(k=>k.secretKey.fill(0));await rm(temp,{recursive:true,force:true})})
 const accounts=keys.map(k=>pqH3Address(k.publicKey)),committee=keys.slice(0,4).sort((a,b)=>pqH3Address(a.publicKey)<pqH3Address(b.publicKey)?-1:1)
 const built=createPqH3Genesis({creator:accounts[0],target:'6000',initial:'6000',allocations:accounts.map(address=>({address,amount:'1000'})),committee:committee.map(k=>k.publicKey),dexFactory:false,validatorPolicy:{minimumStake:'100',epochBlocks:4,unbondingEpochs:2,maxCandidates:8}})
 const artifact=encodePqH3Genesis(built),g=validatePqH3Genesis(artifact,built.chainId)
 const signers=keys.map((key,i)=>({network:PQ_H3_NETWORK,scheme:PQ_H3_SCHEME,chainId:g.chainId,selectedAccount:accounts[i],publicKey:key.publicKey,locked:false,signPreimage:(_purpose,preimage)=>ml_dsa87.sign(preimage,key.secretKey,{context:pqH3SignatureContext(g.chainId)})}))
 const signer=account=>signers.find(s=>s.selectedAccount===account)
 const action=(i,kind,amount,nonce)=>A.signH3Admission(g,A.encodeH3Admission({kind,account:accounts[i],amount,nonce,timestamp:1}),signers[i])
 const transfer=(i,recipient,amount,nonce)=>signH3Transfer(g,encodeH3UnsignedTransfer({from:accounts[i],recipient,amount,nonce,timestamp:1}),signers[i])
 const create=async root=>{const l=await PqH3Ledger.create(root,artifact,g.chainId);opened.push(l);return l}
 const nodes=await Promise.all(roots.slice(0,4).map(create)),same=(a,b)=>assert.deepEqual(encodeValue(a),encodeValue(b))
 const native=s=>s.snapshot.states[g.addresses.nativeToken], escrow=A.h3StakeEscrow(g)
 let membership=A.initializeH3Membership(g),parent=null
 const rows=[]
 const build=async(index,transactions,roster=A.h3MembershipRoster(g,membership,index))=>{
  const round=0n,producer=C.h3DesignatedProposer(roster,index,round)
  const block=await C.signH3Block(roster,C.encodeH3UnsignedBlock(roster,{index,previousHash:parent?.block.id??'0x0',timestamp:Number(index)+1,producer,transactionIds:transactions.map(x=>x.id)}),parent,transactions,signer(producer))
  const scope={index,round,blockId:block.id},body={block:C.h3BlockBytes(block),round,transactions:transactions.map(verifiedH3TransactionBytes)}
  const proposal=await C.signH3RoundProposal(roster,scope,C.encodeH3UnsignedRoundProposal(roster,scope,producer),signer(producer))
  // Deliberately include the new validator in every quorum once active.
  const selected=roster.committee.includes(accounts[4])?roster.committee.filter(a=>a!==roster.committee.find(x=>x!==accounts[4])):roster.committee.slice(0,3)
  const votes=await Promise.all(selected.map(async a=>C.h3VoteBytes(await C.signH3Vote(roster,'precommit',C.encodeH3UnsignedVote(roster,'precommit',scope,a),scope,signer(a)))))
  assert.throws(()=>C.createH3Certificate(roster,block,round,[votes[0],votes[0],votes[1]]),/duplicate|unordered/)
  const cert=C.createH3Certificate(roster,block,round,votes)
  return {cert,scope,roster,preview:{...body,proposal:C.h3RoundProposalBytes(proposal)},apply:{...body,certificate:C.h3CertificateBytes(cert)}}
 }
 const snapshot=()=>nodes[0].snapshot()
 const verifyBalances=async()=>{
  const snap=await snapshot()
  same(snap.membership,membership)
  assert.equal(native(snap).totalSupply,6000n)
  assert.equal(Object.values(native(snap).balances).reduce((a,b)=>a+b,0n),6000n)
  assert.equal(native(snap).balances[escrow]??0n,A.h3MembershipStake(g,membership))
  for(const n of nodes.slice(1))same(snap,await n.snapshot())
  return snap
 }
 const commit=async(index,txs=[])=>{
  const before=await snapshot(),row=await build(index,txs)
  assert.equal(C.inspectH3BlockIdentity(g,row.apply.block).id,row.cert.block.id)
  for(const n of nodes){await n.preview(row.preview);same(await n.snapshot(),before);await n.commit(row.apply)}
  for(const tx of txs)if(tx.method==='validator-admission')membership=A.applyH3Admission(g,membership,tx,native(before).balances[tx.from]??0n).membership
  membership=A.advanceH3Membership(g,membership,index);parent=row.cert;rows.push(row)
  return verifyBalances()
 }
 const initial=await verifyBalances();assert.equal(native(initial).balances[escrow],400n)
 await commit(0n)
 await assert.rejects(transfer(4,escrow,1n,1),/escrow/)
 const insufficient=await action(4,'bond',1001n,1),bad=await build(1n,[insufficient]),beforeBad=await snapshot()
 await assert.rejects(nodes[0].preview(bad.preview));await assert.rejects(nodes[0].commit(bad.apply));same(await snapshot(),beforeBad)
 const bond=await action(4,'bond',300n,1),bond2=await action(5,'bond',200n,1)
 assert.equal(verifyH3Transaction(g,verifiedH3TransactionBytes(bond)).id,bond.id)
 const atOne=await commit(1n,[bond,bond2]);assert.equal(native(atOne).balances[accounts[4]],700n);assert.equal(native(atOne).balances[accounts[5]],800n);assert(!membership.committee.includes(accounts[4]))
 const wrongNonce=await build(2n,[await transfer(4,accounts[0],1n,1)])
 await assert.rejects(nodes[0].commit(wrongNonce.apply),/nonce/);same(await snapshot(),atOne)
 await commit(2n,[await transfer(4,accounts[0],1n,2)])
 const beforeRotation=membership;await commit(3n);assert(membership.committee.includes(accounts[4]));assert(!membership.committee.includes(accounts[5]))
 const departed=beforeRotation.committee.find(a=>!membership.committee.includes(a))
 const wrongMembership=A.advanceH3Membership(g,A.initializeH3Membership(g),3n),wrongRoster=A.h3MembershipRoster(g,wrongMembership,4n)
 const wrong=await build(4n,[],wrongRoster),nextRoster=A.h3MembershipRoster(g,membership,4n),pre=await snapshot()
 await assert.rejects(nodes[0].preview(wrong.preview));await assert.rejects(nodes[0].commit(wrong.apply));same(await snapshot(),pre)
 assert.throws(()=>C.encodeH3UnsignedVote(nextRoster,'precommit',wrong.scope,departed),/roster/)
 assert.throws(()=>C.verifyH3Certificate(nextRoster,wrong.cert.block,0n,wrong.apply.certificate),/roster/)
 const atFour=await commit(4n);assert(rows.at(-1).cert.signers.includes(accounts[4]));assert.equal(native(atFour).balances[accounts[4]],699n)
 const exit=await action(4,'exit',0n,3),claim=await action(4,'claim',0n,4)
 await commit(5n,[exit]);const early=await build(6n,[claim]),beforeEarly=await snapshot()
 await assert.rejects(nodes[0].commit(early.apply),/locked/);same(await snapshot(),beforeEarly)
 await commit(6n);await commit(7n);assert(!membership.committee.includes(accounts[4]));assert(membership.committee.includes(accounts[5]))
 for(let i=8n;i<16n;i++)await commit(i)
 const claimed=await commit(16n,[claim]);assert.equal(native(claimed).balances[accounts[4]],999n);assert.equal(native(claimed).balances[escrow],600n)
 const duplicate=await build(17n,[await action(4,'claim',0n,5)])
 await assert.rejects(nodes[0].commit(duplicate.apply),/locked/);same(await snapshot(),claimed)
 const tip=await nodes[0].tip()
 await nodes[0].close()
 const reopened=await PqH3Ledger.open(roots[0],artifact,g.chainId,tip);opened.push(reopened);same(await reopened.snapshot(),claimed)
 const cold=await create(roots[4]);for(const row of rows)await cold.commit(row.apply);same(await cold.snapshot(),claimed)
})
