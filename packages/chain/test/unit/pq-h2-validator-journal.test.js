import test from 'node:test'
import assert from 'node:assert/strict'
import {mkdtemp,rm,realpath,readFile,writeFile,cp} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join,relative,dirname} from 'node:path'
import {pathToFileURL,fileURLToPath} from 'node:url'
import {createHash} from 'node:crypto'
import {spawn} from 'node:child_process'
import {encodeValue,decodeValue} from '@leofcoin/binary'
import {BlockMessage,PrevoteMessage,PrecommitMessage,TransactionMessage} from '@leofcoin/messages'
import {ml_dsa87} from '@noble/post-quantum/ml-dsa.js'
import {pqAddress} from '@leofcoin/lib/pq'
import {createPqH2Genesis,encodePqH2Genesis,validatePqH2Genesis} from '@leofcoin/lib/pq-h2-genesis'
import {PQ_H2_NETWORK,PQ_H2_SCHEME,PQ_H2_VERSION,pqH2SignatureContext} from '@leofcoin/lib/pq-h2-profile'
import {signPqH2Transaction,pqH2VerifiedTransactionBytes} from '@leofcoin/lib/pq-h2-transactions'
import {signPqH2Block,pqH2BlockBytes,signPqH2Vote,pqH2VoteBytes,verifyPqH2Vote,createPqH2Certificate,pqH2CertificateBytes,pqH2DesignatedProposer} from '@leofcoin/lib/pq-h2-consensus'
import {createPqH2PrevoteProof,pqH2PrevoteProofBytes,verifyPqH2PrevoteProof,createUnsignedPqH2RoundProposal,signPqH2RoundProposal,
 pqH2RoundProposalBytes,verifyPqH2RoundProposal} from '@leofcoin/lib/pq-h2-round'
import {PqH2Ledger} from '@leofcoin/chain/pq-h2-ledger'
import {PqH2ValidatorJournal} from '@leofcoin/chain/pq-h2-validator-journal'
import Store from '@leofcoin/storage/store'

const identities=[],walletDirectory=process.env.LEOFCOIN_PQ_H2_WALLET_PACKAGE_DIR
if(walletDirectory){
 const directory=await realpath(walletDirectory),manifest=JSON.parse(await readFile(join(directory,'package.json'),'utf8'))
 assert.equal(manifest.name,'@leofcoin/multi-wallet')
 assert.equal(manifest.exports?.['./pq-h2']?.import,'./exports/pq-h2-wallet.js')
 const entry=await realpath(join(directory,manifest.exports['./pq-h2'].import));assert(!relative(directory,entry).startsWith('..'))
 const {PqH2Wallet,PQ_H2_SCHEME:scheme}=await import(pathToFileURL(entry).href);assert.equal(scheme,PQ_H2_SCHEME)
 for(let i=0;i<4;i++){
  const seed=createHash('sha512').update('leofcoin:test-only:h2:signing-journal:'+i).digest()
  let wallet;try{wallet=PqH2Wallet.fromSeed(seed,i)}finally{seed.fill(0)}
  assert.equal(wallet.selectedAccount,pqAddress(wallet.publicKey));identities.push({wallet,address:wallet.selectedAccount})
 }
}else{
 for(let i=0;i<4;i++){
  const seed=new Uint8Array(32).fill(137+i),key=ml_dsa87.keygen(seed);seed.fill(0)
  identities.push({key,address:pqAddress(key.publicKey)})
 }
}
identities.sort((a,b)=>a.address<b.address?-1:a.address>b.address?1:0)
const committee=identities.map(k=>k.address),creator=committee[0]
const plan={creator,target:'1000',initial:'1000',committee,allocations:committee.map(address=>({address,amount:'250'}))}
const built=createPqH2Genesis(plan),artifact=encodePqH2Genesis(built),genesis=validatePqH2Genesis(artifact,built.chainId)
for(const k of identities)k.wallet?.bindChainId(genesis.chainId)
const provider=k=>k.wallet??{network:PQ_H2_NETWORK,scheme:PQ_H2_SCHEME,selectedAccount:k.address,chainId:genesis.chainId,
 signPreimage(purpose,input,validator){
  assert.equal(validator,purpose==='producer'?undefined:genesis.addresses.validators)
  return ml_dsa87.sign(input,k.key.secretKey,{context:pqH2SignatureContext(genesis.chainId)})
 }}
test.after(()=>{for(const k of identities){k.key?.secretKey.fill(0);k.wallet?.destroy()}})
const makeTx=async(nonce,amount)=>signPqH2Transaction(genesis,new TransactionMessage({from:creator,to:genesis.addresses.nativeToken,method:'transfer',
 params:[committee[1],amount],timestamp:2,nonce,signature:''}).encode(),provider(identities[0]))
const candidate=async(parent,transactions,round,producer)=>{
 const index=parent?parent.block.index+1n:0n
 const block=await signPqH2Block(genesis,new BlockMessage({index,previousHash:parent?.block.id??'0x0',timestamp:Number(index)+1,
 reward:0n,fees:0n,transactions:transactions.map(tx=>tx.id),validators:committee.map(address=>({address,reward:0n})),
 producer:producer.address,producerProof:'',protocolVersion:PQ_H2_VERSION}).encode(),parent,transactions,provider(producer))
 return {block,body:{block:pqH2BlockBytes(block),round,transactions:transactions.map(pqH2VerifiedTransactionBytes)}}
}
const scopeOf=(c,round=c.body.round)=>({index:c.block.index,round,blockId:c.block.id})
const directVote=async(kind,scope,key)=>pqH2VoteBytes(await signPqH2Vote(genesis,kind,new (kind==='prevote'?PrevoteMessage:PrecommitMessage)({
 index:scope.index,round:scope.round,blockHash:scope.blockId,from:key.address,signature:''}).encode(),scope,provider(key)))
const proposalFor=async(c,round=c.body.round,validRound=null,proof=null)=>{
 const scope=scopeOf(c,round),key=identities.find(k=>k.address===pqH2DesignatedProposer(genesis,scope.index,scope.round))
 const unsigned=createUnsignedPqH2RoundProposal(genesis,scope,key.address,validRound,proof)
 return {...c.body,round,proposal:pqH2RoundProposalBytes(await signPqH2RoundProposal(genesis,scope,unsigned,provider(key)))}
}
const stateBytes=s=>encodeValue(s)
const sameState=(a,b)=>assert.deepEqual(stateBytes(a),stateBytes(b))
const crashBeforeSignature=async(ledgerRoot,journalRoot,validator,preview,anchor)=>{
 const payload=encodeValue({artifact,chainId:genesis.chainId,validator,preview,anchor})
 const path=join(dirname(ledgerRoot),'synthetic-crash-request.bin')
 await writeFile(path,payload,{mode:0o600})
 const fixture=fileURLToPath(new URL('../fixtures/pq-h2-journal-crash.mjs',import.meta.url))
 return new Promise((resolve,reject)=>{
  const child=spawn(process.execPath,[fixture,ledgerRoot,journalRoot,path],{cwd:process.cwd(),stdio:['ignore','pipe','pipe']})
  let out='',err='',ready=false
  const timer=setTimeout(()=>{child.kill('SIGKILL');reject(new Error('H2 signing crash timeout '+err))},30000)
  child.stdout.on('data',data=>{out+=data;if(!ready&&out.includes('RESERVED\n')){ready=true;child.kill('SIGKILL')}})
  child.stderr.on('data',data=>{err+=data})
  child.on('error',error=>{clearTimeout(timer);reject(error)})
  child.on('exit',(code,signal)=>{clearTimeout(timer);if(ready&&signal==='SIGKILL')resolve();else reject(new Error('H2 signing crash fixture did not reach reservation '+code+' '+err))})
 })
}

test('four independent real H2 validator journals execute, reserve before signing, recover interrupted vote and retain round lock'+(walletDirectory?' using actual H2 wallets':''),{timeout:180000},async t=>{
 const temp=await realpath(await mkdtemp(join(tmpdir(),'lfc-h2-signing-journal-'))),nodes=[]
 t.after(async()=>{for(const n of nodes){try{await n.journal?.close()}catch{};try{await n.ledger?.close()}catch{}}await rm(temp,{recursive:true,force:true})})
 for(let i=0;i<4;i++){
  const ledgerRoot=join(temp,'ledger-'+i),journalRoot=join(temp,'journal-'+i),key=identities[i]
  const ledger=await PqH2Ledger.create(ledgerRoot,artifact,genesis.chainId)
  const journal=await PqH2ValidatorJournal.create(journalRoot,artifact,genesis.chainId,key.address,provider(key),ledger)
  nodes.push({ledgerRoot,journalRoot,key,ledger,journal})
 }
 await assert.rejects(PqH2ValidatorJournal.open(nodes[0].journalRoot,artifact,genesis.chainId,creator,provider(identities[0]),nodes[0].ledger),/lock|open|database/i)
 const g=await candidate(null,[],0n,identities[0])
 const proposalG=await nodes[0].journal.propose(g.body)
 const previewG={...g.body,proposal:proposalG}
 const gPrevotes=await Promise.all(nodes.slice(0,3).map(n=>n.journal.prevote(previewG)))
 const gProof=pqH2PrevoteProofBytes(createPqH2PrevoteProof(genesis,scopeOf(g),gPrevotes))
 const gPrecommits=await Promise.all(nodes.slice(0,3).map(n=>n.journal.precommit(previewG,gProof)))
 const gCert=createPqH2Certificate(genesis,g.block,0n,gPrecommits)
 const gCommit={...g.body,certificate:pqH2CertificateBytes(gCert)}
 // The ledger's verified signing guard owns its serialized queue until the
 // caller's durable authorization completes; a concurrent commit waits.
 let release,entered
 const gate=new Promise(resolve=>{release=resolve}),ready=new Promise(resolve=>{entered=resolve})
 const guarded=PqH2Ledger.withVerifiedPreview(nodes[3].ledger,previewG,async()=>{entered();await gate})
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
 for(const v of nilPrevotes)assert.equal(verifyPqH2Vote(genesis,'prevote',v,nilScope).blockId,'nil')
 const nilPrecommits=await Promise.all(nodes.slice(0,3).map(n=>n.journal.precommitNil(nilPrevotes.map(bytes=>({kind:'prevote',bytes})))))
 for(const n of nodes)await n.journal.advanceAfterPrecommit(nilPrecommits.map(bytes=>({kind:'precommit',bytes})))
 const one=await candidate(gCert,[tx],1n,identities[2])
 const oneProposal=await nodes[2].journal.propose(one.body),onePreview={...one.body,proposal:oneProposal}
 const node=nodes[0],anchor=await node.ledger.tip()
 await node.journal.close();await node.ledger.close()
 // Real SIGKILL after the synced vote reservation but before any signature.
 await crashBeforeSignature(node.ledgerRoot,node.journalRoot,node.key.address,onePreview,anchor)
 node.ledger=await PqH2Ledger.open(node.ledgerRoot,artifact,genesis.chainId,anchor)
 node.journal=await PqH2ValidatorJournal.open(node.journalRoot,artifact,genesis.chainId,node.key.address,provider(node.key),node.ledger)
 assert.equal(await node.journal.outgoing('prevote',1n),undefined)
 sameState(await node.journal.candidate(one.block.id,1n),onePreview)
 await assert.rejects(node.journal.prevoteNil(),/Conflicting durable/)
 const recovered=await node.journal.prevote(onePreview)
 assert.deepEqual(await node.journal.prevote(onePreview),recovered)
 await node.journal.close()
 node.journal=await PqH2ValidatorJournal.open(node.journalRoot,artifact,genesis.chainId,node.key.address,provider(node.key),node.ledger)
 assert.deepEqual(await node.journal.outgoing('prevote',1n),recovered)
 const onePrevotes=[recovered,await nodes[1].journal.prevote(onePreview),await nodes[2].journal.prevote(onePreview)]
 const oneProof=pqH2PrevoteProofBytes(createPqH2PrevoteProof(genesis,scopeOf(one),onePrevotes))
 // Interrupt the precommit signer after the exact durable lock and vote
 // reservation. Reopening must preserve that lock before re-signing.
 await node.journal.close()
 const interrupted={network:PQ_H2_NETWORK,scheme:PQ_H2_SCHEME,chainId:genesis.chainId,selectedAccount:node.key.address,
  signPreimage(){throw new Error('synthetic precommit signer interruption')}}
 node.journal=await PqH2ValidatorJournal.open(node.journalRoot,artifact,genesis.chainId,node.key.address,interrupted,node.ledger)
 await assert.rejects(node.journal.precommit(onePreview,oneProof),/precommit signer interruption/)
 assert.equal(await node.journal.outgoing('precommit',1n),undefined)
 await assert.rejects(node.journal.precommitNil(onePrevotes.map(bytes=>({kind:'prevote',bytes}))),/cannot replace durable non-nil lock/)
 assert.equal(verifyPqH2PrevoteProof(genesis,scopeOf(one),(await node.journal.state()).locked).blockId,one.block.id)
 await node.journal.close()
 node.journal=await PqH2ValidatorJournal.open(node.journalRoot,artifact,genesis.chainId,node.key.address,provider(node.key),node.ledger)
 const oneCommitVote=await node.journal.precommit(onePreview,oneProof)
 assert.equal(verifyPqH2Vote(genesis,'precommit',oneCommitVote,scopeOf(one)).blockId,one.block.id)
 assert.equal(verifyPqH2PrevoteProof(genesis,scopeOf(one),(await node.journal.state()).locked).blockId,one.block.id)
 // Later proposer independently verifies and retains earlier valid proof.
 await nodes[3].journal.rememberValid(onePreview,oneProof)
 const future={index:1n,round:2n,blockId:'nil'},higher=[]
 for(const k of identities.slice(1,3))higher.push({kind:'prevote',bytes:await directVote('prevote',future,k)})
 await assert.rejects(node.journal.catchUp(2n,higher.slice(0,1)),/Insufficient/)
 await assert.rejects(node.journal.catchUp(2n,[higher[0],higher[0]]),/Duplicate/)
 for(const n of nodes)await n.journal.catchUp(2n,higher)
 assert.equal((await node.journal.state()).round,2n)
 assert.equal(verifyPqH2PrevoteProof(genesis,scopeOf(one),(await node.journal.state()).locked).blockId,one.block.id)
 await node.journal.close()
 node.journal=await PqH2ValidatorJournal.open(node.journalRoot,artifact,genesis.chainId,node.key.address,provider(node.key),node.ledger)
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
 const laterScope=scopeOf(one,2n),verified=verifyPqH2RoundProposal(genesis,laterScope,laterProposal)
 assert.equal(verified.validRound,1n);assert.equal(verified.blockId,one.block.id)
 assert.deepEqual(pqH2PrevoteProofBytes(verified.proof),oneProof)
 // A signed and reserved valid-round proposal must not silently recover if
 // its corresponding durable earlier proof was lost in storage.
 await nodes[3].journal.close()
 const interruptedWireRoot=join(temp,'missing-proposal-wire')
 await cp(nodes[3].journalRoot,interruptedWireRoot,{recursive:true})
 const interruptedWire=new Store();await interruptedWire.init('h2-votes',interruptedWireRoot,1,false,false);await interruptedWire.db.open()
 await interruptedWire.delete('wire:0001:0002:proposal');await interruptedWire.db.close()
 const noResign={network:PQ_H2_NETWORK,scheme:PQ_H2_SCHEME,chainId:genesis.chainId,selectedAccount:nodes[3].key.address,
  signPreimage(){throw new Error('must not re-sign archived proposal')}}
 const repaired=await PqH2ValidatorJournal.open(interruptedWireRoot,artifact,genesis.chainId,nodes[3].key.address,noResign,nodes[3].ledger)
 try{assert.deepEqual(await repaired.propose(laterBody),laterProposal);assert.deepEqual(await repaired.outgoing('proposal',2n),laterProposal)}
 finally{await repaired.close()}
 const missingValidRoot=join(temp,'missing-valid-proof')
 await cp(nodes[3].journalRoot,missingValidRoot,{recursive:true})
 const broken=new Store();await broken.init('h2-votes',missingValidRoot,1,false,false);await broken.db.open()
 await broken.delete('valid:0001:0001');await broken.db.close()
 await assert.rejects(PqH2ValidatorJournal.open(missingValidRoot,artifact,genesis.chainId,nodes[3].key.address,provider(nodes[3].key),nodes[3].ledger),/lost durable valid-round evidence/)
 const missingBodyRoot=join(temp,'missing-archived-body')
 await cp(nodes[3].journalRoot,missingBodyRoot,{recursive:true})
 const brokenBody=new Store();await brokenBody.init('h2-votes',missingBodyRoot,1,false,false);await brokenBody.db.open()
 await brokenBody.delete('body:0001:'+one.block.id.slice(-128));await brokenBody.db.close()
 await assert.rejects(PqH2ValidatorJournal.open(missingBodyRoot,artifact,genesis.chainId,nodes[3].key.address,provider(nodes[3].key),nodes[3].ledger),/lost archived/)
 const laterPrevotes=await Promise.all(nodes.slice(0,3).map(n=>n.journal.prevote(laterPreview)))
 const laterProof=pqH2PrevoteProofBytes(createPqH2PrevoteProof(genesis,laterScope,laterPrevotes))
 const laterCommits=await Promise.all(nodes.slice(0,3).map(n=>n.journal.precommit(laterPreview,laterProof)))
 const cert=createPqH2Certificate(genesis,one.block,2n,laterCommits),commit={...laterBody,certificate:pqH2CertificateBytes(cert)}
 for(const n of nodes)await n.ledger.commit(commit)
 const final=await node.ledger.snapshot()
 for(const n of nodes) sameState(await n.ledger.snapshot(),final)
 assert.equal(final.tip,one.block.id)
 assert.equal(final.snapshot.states[genesis.addresses.nativeToken].balances[creator],230n)
 assert.deepEqual(final.nonces,[[creator,1]])
 assert.equal((await node.journal.state()).height,2n)
 await nodes[2].journal.prevoteNil()
 const late=await candidate(cert,[await makeTx(2,1n)],0n,identities[2])
 await assert.rejects(nodes[2].journal.propose(late.body),/after local prevote/)
 await assert.rejects(node.journal.prevote(laterPreview),/ancestry|position/)
 // Probe current-height outbox corruption (only this disposable root).
 await node.journal.prevoteNil();await node.journal.close()
 const store=new Store();await store.init('h2-votes',node.journalRoot,1,false,false);await store.db.open()
 await store.put('wire:0002:0000:prevote',Uint8Array.of(1));await store.db.close()
 await assert.rejects(PqH2ValidatorJournal.open(node.journalRoot,artifact,genesis.chainId,node.key.address,provider(node.key),node.ledger))
})
