import test from 'node:test'
import assert from 'node:assert/strict'
import {mkdtemp,rm,realpath,readFile,writeFile,cp} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join,relative,dirname} from 'node:path'
import {pathToFileURL,fileURLToPath} from 'node:url'
import {createHash} from 'node:crypto'
import {spawn} from 'node:child_process'
import {encodeValue,decodeValue} from '@leofcoin/binary'
import {createPqH3Genesis,encodePqH3Genesis,validatePqH3Genesis} from '@leofcoin/lib/pq-h3-genesis'
import {PQ_H3_NETWORK,PQ_H3_SCHEME} from '@leofcoin/lib/pq-h3-profile'
import {encodeH3UnsignedTransfer,signH3Transfer,verifiedH3TransferBytes} from '@leofcoin/lib/pq-h3-transactions'
import {encodeH3UnsignedBlock,signH3Block,h3BlockBytes,encodeH3UnsignedVote,signH3Vote,h3VoteBytes,verifyH3Vote,createH3Certificate,h3CertificateBytes,h3DesignatedProposer,
 createH3PrevoteProof,h3PrevoteProofBytes,verifyH3PrevoteProof,encodeH3UnsignedRoundProposal,signH3RoundProposal,h3RoundProposalBytes,verifyH3RoundProposal} from '@leofcoin/lib/pq-h3-consensus'
import {PqH3Ledger} from '@leofcoin/chain/pq-h3-ledger'
import {PqH3ValidatorJournal} from '@leofcoin/chain/pq-h3-validator-journal'
import Store from '@leofcoin/storage/store'

const walletDirectory=process.env.LEOFCOIN_H3_WALLET_CANDIDATE
if(!walletDirectory)test('actual H3 validator journal requires explicit H3 wallet candidate',{skip:true},()=>{})
else {
const {PqH3Wallet}=await import(pathToFileURL(join(walletDirectory,'exports/pq-h3-wallet.js')).href)
const identities=Array.from({length:4},(_,i)=>{const seed=createHash('sha512').update('synthetic-only-h3-journal-'+i).digest();try{const wallet=PqH3Wallet.fromSeed(seed,i);return {wallet,address:wallet.selectedAccount}}finally{seed.fill(0)}})
identities.sort((a,b)=>a.address<b.address?-1:a.address>b.address?1:0)
const committee=identities.map(k=>k.address),creator=committee[0]
const plan={creator,target:'1000',initial:'1000',committee:identities.map(k=>k.wallet.publicKey),allocations:committee.map(address=>({address,amount:'250'}))}
const built=createPqH3Genesis(plan),artifact=encodePqH3Genesis(built),genesis=validatePqH3Genesis(artifact,built.chainId)
for(const k of identities)k.wallet.bindChainId(genesis.chainId)
const provider=k=>k.wallet
test.after(()=>{for(const k of identities)k.wallet.destroy()})
const makeTx=async(nonce,amount)=>signH3Transfer(genesis,encodeH3UnsignedTransfer({from:creator,recipient:committee[1],amount,timestamp:2,nonce}),provider(identities[0]))
const candidate=async(parent,transactions,round,producer)=>{
 const index=parent?parent.block.index+1n:0n
 const block=await signH3Block(genesis,encodeH3UnsignedBlock(genesis,{index,previousHash:parent?.block.id??'0x0',timestamp:Number(index)+1,producer:producer.address,transactionIds:transactions.map(tx=>tx.id)}),parent,transactions,provider(producer))
 return {block,body:{block:h3BlockBytes(block),round,transactions:transactions.map(verifiedH3TransferBytes)}}
}
const scopeOf=(c,round=c.body.round)=>({index:c.block.index,round,blockId:c.block.id})
const directVote=async(kind,scope,key)=>h3VoteBytes(await signH3Vote(genesis,kind,encodeH3UnsignedVote(genesis,kind,scope,key.address),scope,provider(key)))
const proposalFor=async(c,round=c.body.round,validRound=null,proof=null)=>{
 const scope=scopeOf(c,round),key=identities.find(k=>k.address===h3DesignatedProposer(genesis,scope.index,scope.round))
 const unsigned=encodeH3UnsignedRoundProposal(genesis,scope,key.address,validRound,proof)
 return {...c.body,round,proposal:h3RoundProposalBytes(await signH3RoundProposal(genesis,scope,unsigned,provider(key)))}
}
const stateBytes=s=>encodeValue(s)
const sameState=(a,b)=>assert.deepEqual(stateBytes(a),stateBytes(b))
const crashBeforeSignature=async(ledgerRoot,journalRoot,validator,preview,anchor)=>{
 const payload=encodeValue({artifact,chainId:genesis.chainId,validator,preview,anchor})
 const path=join(dirname(ledgerRoot),'synthetic-crash-request.bin')
 await writeFile(path,payload,{mode:0o600})
 const fixture=fileURLToPath(new URL('../fixtures/pq-h3-journal-crash.mjs',import.meta.url))
 return new Promise((resolve,reject)=>{
  const child=spawn(process.execPath,[fixture,ledgerRoot,journalRoot,path],{cwd:process.cwd(),stdio:['ignore','pipe','pipe']})
  let out='',err='',ready=false
  const timer=setTimeout(()=>{child.kill('SIGKILL');reject(new Error('H3 signing crash timeout '+err))},30000)
  child.stdout.on('data',data=>{out+=data;if(!ready&&out.includes('RESERVED\n')){ready=true;child.kill('SIGKILL')}})
  child.stderr.on('data',data=>{err+=data})
  child.on('error',error=>{clearTimeout(timer);reject(error)})
  child.on('exit',(code,signal)=>{clearTimeout(timer);if(ready&&signal==='SIGKILL')resolve();else reject(new Error('H3 signing crash fixture did not reach reservation '+code+' '+err))})
 })
}

test('four independent real H3 validator journals execute, reserve before signing, recover interrupted vote and retain round lock'+(walletDirectory?' using actual H3 wallets':''),{timeout:180000},async t=>{
 const temp=await realpath(await mkdtemp(join(tmpdir(),'lfc-h3-signing-journal-'))),nodes=[]
 t.after(async()=>{for(const n of nodes){try{await n.journal?.close()}catch{};try{await n.ledger?.close()}catch{}}await rm(temp,{recursive:true,force:true})})
 for(let i=0;i<4;i++){
  const ledgerRoot=join(temp,'ledger-'+i),journalRoot=join(temp,'journal-'+i),key=identities[i]
  const ledger=await PqH3Ledger.create(ledgerRoot,artifact,genesis.chainId)
  const journal=await PqH3ValidatorJournal.create(journalRoot,artifact,genesis.chainId,key.address,provider(key),ledger)
  nodes.push({ledgerRoot,journalRoot,key,ledger,journal})
 }
 await assert.rejects(PqH3ValidatorJournal.open(nodes[0].journalRoot,artifact,genesis.chainId,creator,provider(identities[0]),nodes[0].ledger),/lock|open|database/i)
 const g=await candidate(null,[],0n,identities[0])
 const proposalG=await nodes[0].journal.propose(g.body)
 const previewG={...g.body,proposal:proposalG}
 const gPrevotes=await Promise.all(nodes.slice(0,3).map(n=>n.journal.prevote(previewG)))
 const gProof=h3PrevoteProofBytes(createH3PrevoteProof(genesis,scopeOf(g),gPrevotes))
 const gPrecommits=await Promise.all(nodes.slice(0,3).map(n=>n.journal.precommit(previewG,gProof)))
 const gCert=createH3Certificate(genesis,g.block,0n,gPrecommits)
 const gCommit={...g.body,certificate:h3CertificateBytes(gCert)}
 // The ledger's verified signing guard owns its serialized queue until the
 // caller's durable authorization completes; a concurrent commit waits.
 let release,entered
 const gate=new Promise(resolve=>{release=resolve}),ready=new Promise(resolve=>{entered=resolve})
 const guarded=PqH3Ledger.withVerifiedPreview(nodes[3].ledger,previewG,async()=>{entered();await gate})
 await ready
 let committed=false
 const deferredCommit=nodes[3].ledger.commit(gCommit).then(value=>{committed=true;return value})
 try{await new Promise(resolve=>setTimeout(resolve,300));assert.equal(committed,false)}
 finally{release()}
 await guarded;await deferredCommit
 for(const n of nodes.slice(0,3))await n.ledger.commit(gCommit)
 const atG=await nodes[0].ledger.snapshot()
 for(const n of nodes) sameState(await n.ledger.snapshot(),atG)
 const old=await nodes[0].journal.state();assert.equal(old.height,1n);assert.equal(old.round,0n);assert.equal(old.locked,null)

 // Actual proposer first fails VM validation; the reserved slot cannot be
 // reused for a different block. Use a nil quorum to enter the next round.
 const invalid=await candidate(gCert,[await makeTx(1,9999n)],0n,identities[1])
 await assert.rejects(nodes[1].journal.propose(invalid.body),/exceeds balance/)
 assert.equal(await nodes[1].journal.outgoing('proposal',0n),undefined)
 const tx=await makeTx(1,20n)
 const different=await candidate(gCert,[tx],0n,identities[1])
 await assert.rejects(nodes[1].journal.propose(different.body),/Conflicting durable/)
 const nilScope={index:1n,round:0n,blockId:'nil'}
 const nilPrevotes=await Promise.all(nodes.slice(0,3).map(n=>n.journal.prevoteNil()))
 for(const v of nilPrevotes)assert.equal(verifyH3Vote(genesis,'prevote',v,nilScope).blockId,'nil')
 const nilPrecommits=await Promise.all(nodes.slice(0,3).map(n=>n.journal.precommitNil(nilPrevotes.map(bytes=>({kind:'prevote',bytes})))))
 for(const n of nodes)await n.journal.advanceAfterPrecommit(nilPrecommits.map(bytes=>({kind:'precommit',bytes})))
 const one=await candidate(gCert,[tx],1n,identities[2])
 const oneProposal=await nodes[2].journal.propose(one.body),onePreview={...one.body,proposal:oneProposal}
 const node=nodes[0],anchor=await node.ledger.tip()
 await node.journal.close();await node.ledger.close()
 // Real SIGKILL after the synced vote reservation but before any signature.
 await crashBeforeSignature(node.ledgerRoot,node.journalRoot,node.key.address,onePreview,anchor)
 node.ledger=await PqH3Ledger.open(node.ledgerRoot,artifact,genesis.chainId,anchor)
 node.journal=await PqH3ValidatorJournal.open(node.journalRoot,artifact,genesis.chainId,node.key.address,provider(node.key),node.ledger)
 assert.equal(await node.journal.outgoing('prevote',1n),undefined)
 sameState(await node.journal.candidate(one.block.id,1n),onePreview)
 await assert.rejects(node.journal.prevoteNil(),/Conflicting durable/)
 const recovered=await node.journal.prevote(onePreview)
 assert.deepEqual(await node.journal.prevote(onePreview),recovered)
 await node.journal.close()
 node.journal=await PqH3ValidatorJournal.open(node.journalRoot,artifact,genesis.chainId,node.key.address,provider(node.key),node.ledger)
 assert.deepEqual(await node.journal.outgoing('prevote',1n),recovered)
 const onePrevotes=[recovered,await nodes[1].journal.prevote(onePreview),await nodes[2].journal.prevote(onePreview)]
 const oneProof=h3PrevoteProofBytes(createH3PrevoteProof(genesis,scopeOf(one),onePrevotes))
 // Interrupt the precommit signer after the exact durable lock and vote
 // reservation. Reopening must preserve that lock before re-signing.
 await node.journal.close()
 const interrupted={network:PQ_H3_NETWORK,scheme:PQ_H3_SCHEME,chainId:genesis.chainId,selectedAccount:node.key.address,locked:false,
  signPreimage(){throw new Error('synthetic precommit signer interruption')}}
 node.journal=await PqH3ValidatorJournal.open(node.journalRoot,artifact,genesis.chainId,node.key.address,interrupted,node.ledger)
 await assert.rejects(node.journal.precommit(onePreview,oneProof),/precommit signer interruption/)
 assert.equal(await node.journal.outgoing('precommit',1n),undefined)
 await assert.rejects(node.journal.precommitNil(onePrevotes.map(bytes=>({kind:'prevote',bytes}))),/cannot replace durable non-nil lock/)
 assert.equal(verifyH3PrevoteProof(genesis,scopeOf(one),(await node.journal.state()).locked).blockId,one.block.id)
 await node.journal.close()
 node.journal=await PqH3ValidatorJournal.open(node.journalRoot,artifact,genesis.chainId,node.key.address,provider(node.key),node.ledger)
 const oneCommitVote=await node.journal.precommit(onePreview,oneProof)
 assert.equal(verifyH3Vote(genesis,'precommit',oneCommitVote,scopeOf(one)).blockId,one.block.id)
 assert.equal(verifyH3PrevoteProof(genesis,scopeOf(one),(await node.journal.state()).locked).blockId,one.block.id)
 // Later proposer independently verifies and retains earlier valid proof.
 await nodes[3].journal.rememberValid(onePreview,oneProof)
 const future={index:1n,round:2n,blockId:'nil'},higher=[]
 for(const k of identities.slice(1,3))higher.push({kind:'prevote',bytes:await directVote('prevote',future,k)})
 await assert.rejects(node.journal.catchUp(2n,higher.slice(0,1)),/Insufficient/)
 await assert.rejects(node.journal.catchUp(2n,[higher[0],higher[0]]),/Duplicate/)
 for(const n of nodes)await n.journal.catchUp(2n,higher)
 assert.equal((await node.journal.state()).round,2n)
 assert.equal(verifyH3PrevoteProof(genesis,scopeOf(one),(await node.journal.state()).locked).blockId,one.block.id)
 await node.journal.close()
 node.journal=await PqH3ValidatorJournal.open(node.journalRoot,artifact,genesis.chainId,node.key.address,provider(node.key),node.ledger)
 assert.equal((await node.journal.state()).round,2n)
 const competing=await candidate(gCert,[await makeTx(1,3n)],2n,identities[3])
 await assert.rejects(nodes[3].journal.propose(competing.body),/reuse durable valid value/)
 // A cryptographically valid fresh proposal for a different block may
 // execute successfully but the local persisted lock still rejects it.
 const badPreview=await proposalFor(competing)
 await assert.rejects(node.journal.prevote(badPreview),/durable round lock/)
 const laterBody=await nodes[3].journal.candidateBody(one.block.id,2n)
 sameState(laterBody,{...one.body,round:2n})
 const laterProposal=await nodes[3].journal.propose(laterBody),laterPreview={...laterBody,proposal:laterProposal}
 const laterScope=scopeOf(one,2n),verified=verifyH3RoundProposal(genesis,laterScope,laterProposal)
 assert.equal(verified.validRound,1n);assert.equal(verified.blockId,one.block.id)
 assert.deepEqual(h3PrevoteProofBytes(verified.proof),oneProof)
 // A signed and reserved valid-round proposal must not silently recover if
 // its corresponding durable earlier proof was lost in storage.
 await nodes[3].journal.close()
 const interruptedWireRoot=join(temp,'missing-proposal-wire')
 await cp(nodes[3].journalRoot,interruptedWireRoot,{recursive:true})
 const interruptedWire=new Store();await interruptedWire.init('h3-votes',interruptedWireRoot,1,false,false);await interruptedWire.db.open()
 await interruptedWire.delete('wire:0001:0002:proposal');await interruptedWire.db.close()
 const noResign={network:PQ_H3_NETWORK,scheme:PQ_H3_SCHEME,chainId:genesis.chainId,selectedAccount:nodes[3].key.address,locked:false,
  signPreimage(){throw new Error('must not re-sign archived proposal')}}
 const repaired=await PqH3ValidatorJournal.open(interruptedWireRoot,artifact,genesis.chainId,nodes[3].key.address,noResign,nodes[3].ledger)
 try{assert.deepEqual(await repaired.propose(laterBody),laterProposal);assert.deepEqual(await repaired.outgoing('proposal',2n),laterProposal)}
 finally{await repaired.close()}
 const missingValidRoot=join(temp,'missing-valid-proof')
 await cp(nodes[3].journalRoot,missingValidRoot,{recursive:true})
 const broken=new Store();await broken.init('h3-votes',missingValidRoot,1,false,false);await broken.db.open()
 await broken.delete('valid:0001:0001');await broken.db.close()
 await assert.rejects(PqH3ValidatorJournal.open(missingValidRoot,artifact,genesis.chainId,nodes[3].key.address,provider(nodes[3].key),nodes[3].ledger),/lost durable valid-round evidence/)
 const missingBodyRoot=join(temp,'missing-archived-body')
 await cp(nodes[3].journalRoot,missingBodyRoot,{recursive:true})
 const brokenBody=new Store();await brokenBody.init('h3-votes',missingBodyRoot,1,false,false);await brokenBody.db.open()
 await brokenBody.delete('body:0001:'+one.block.id.slice(-128));await brokenBody.db.close()
 await assert.rejects(PqH3ValidatorJournal.open(missingBodyRoot,artifact,genesis.chainId,nodes[3].key.address,provider(nodes[3].key),nodes[3].ledger),/lost archived/)
 const laterPrevotes=await Promise.all(nodes.slice(0,3).map(n=>n.journal.prevote(laterPreview)))
 const laterProof=h3PrevoteProofBytes(createH3PrevoteProof(genesis,laterScope,laterPrevotes))
 const laterCommits=await Promise.all(nodes.slice(0,3).map(n=>n.journal.precommit(laterPreview,laterProof)))
 const cert=createH3Certificate(genesis,one.block,2n,laterCommits),commit={...laterBody,certificate:h3CertificateBytes(cert)}
 for(const n of nodes)await n.ledger.commit(commit)
 const final=await node.ledger.snapshot()
 for(const n of nodes) sameState(await n.ledger.snapshot(),final)
 assert.equal(final.tip,one.block.id)
 assert.equal(final.snapshot.states[genesis.addresses.nativeToken].balances[creator],230n)
 assert.deepEqual(final.nonces,[[creator,1]])
 assert.equal((await node.journal.state()).height,2n)
 const unresolved=await nodes[2].journal.prevoteNil()
 const compacted=await nodes[2].journal.compactFinalized(1n);assert(compacted.deleted>0);assert.equal(compacted.floor.blockId,one.block.id)
 await assert.rejects(nodes[2].journal.compactFinalized(2n),/finalized anchor/)
 assert.deepEqual(await nodes[2].journal.outgoing('prevote',0n),unresolved)
 await nodes[2].journal.close();nodes[2].journal=await PqH3ValidatorJournal.open(nodes[2].journalRoot,artifact,genesis.chainId,nodes[2].key.address,provider(nodes[2].key),nodes[2].ledger)
 assert.deepEqual(await nodes[2].journal.outgoing('prevote',0n),unresolved)
 const late=await candidate(cert,[await makeTx(2,1n)],0n,identities[2])
 await assert.rejects(nodes[2].journal.propose(late.body),/after local prevote/)
 await assert.rejects(node.journal.prevote(laterPreview),/ancestry|position/)
 // Probe current-height outbox corruption (only this disposable root).
 await node.journal.prevoteNil();await node.journal.close()
 const store=new Store();await store.init('h3-votes',node.journalRoot,1,false,false);await store.db.open()
 await store.put('wire:0002:0000:prevote',Uint8Array.of(1));await store.db.close()
 await assert.rejects(PqH3ValidatorJournal.open(node.journalRoot,artifact,genesis.chainId,node.key.address,provider(node.key),node.ledger))
})

}
