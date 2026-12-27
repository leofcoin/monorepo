import test from 'node:test'
import assert from 'node:assert/strict'
import {fileURLToPath,pathToFileURL} from 'node:url'
import {readFile,realpath} from 'node:fs/promises'
import {join,relative} from 'node:path'
import {createHash} from 'node:crypto'
import {encodeValue} from '@leofcoin/binary'
import {BlockMessage,PrevoteMessage,PrecommitMessage,TransactionMessage} from '@leofcoin/messages'
import {ml_dsa87} from '@noble/post-quantum/ml-dsa.js'
import {pqAddress} from '@leofcoin/lib/pq'
import {createPqH2Genesis,encodePqH2Genesis,validatePqH2Genesis} from '@leofcoin/lib/pq-h2-genesis'
import {PQ_H2_NETWORK,PQ_H2_SCHEME,PQ_H2_VERSION,pqH2SignatureContext} from '@leofcoin/lib/pq-h2-profile'
import {signPqH2Transaction,pqH2VerifiedTransactionBytes} from '@leofcoin/lib/pq-h2-transactions'
import {signPqH2Block,pqH2BlockBytes,signPqH2Vote,pqH2VoteBytes,pqH2DesignatedProposer,createPqH2Certificate,pqH2CertificateBytes} from '@leofcoin/lib/pq-h2-consensus'
import { createUnsignedPqH2RoundProposal,signPqH2RoundProposal,pqH2RoundProposalBytes,createPqH2PrevoteProof,pqH2PrevoteProofBytes } from '@leofcoin/lib/pq-h2-round'
import BinaryWorker from '../exports/binary-worker.js'

const keyCandidates=[]
const walletDirectory=process.env.LEOFCOIN_PQ_H2_WALLET_PACKAGE_DIR
if(walletDirectory){
 const directory=await realpath(walletDirectory),manifest=JSON.parse(await readFile(join(directory,'package.json'),'utf8'))
 assert.equal(manifest.name,'@leofcoin/multi-wallet')
 assert.equal(manifest.exports?.['./pq-h2']?.import,'./exports/pq-h2-wallet.js')
 const entry=await realpath(join(directory,manifest.exports['./pq-h2'].import))
 assert(!relative(directory,entry).startsWith('..'))
 const {PqH2Wallet,PQ_H2_SCHEME:scheme}=await import(pathToFileURL(entry).href)
 assert.equal(scheme,PQ_H2_SCHEME)
 for(let i=0;i<4;i++){
  const seed=createHash('sha512').update('leofcoin:test-only:h2:worker:'+i).digest()
  let wallet
  try{wallet=PqH2Wallet.fromSeed(seed,i)}finally{seed.fill(0)}
  assert.equal(wallet.selectedAccount,pqAddress(wallet.publicKey))
  keyCandidates.push({wallet,address:wallet.selectedAccount})
 }
}else{
 for(let i=0;i<4;i++){
  const seed=new Uint8Array(32).fill(91+i),pair=ml_dsa87.keygen(seed);seed.fill(0)
  keyCandidates.push({pair,address:pqAddress(pair.publicKey)})
 }
}
const members=keyCandidates.sort((a,b)=>a.address<b.address?-1:a.address>b.address?1:0)
const committee=members.map(k=>k.address),creator=committee[0]
const newKey=ml_dsa87.keygen(new Uint8Array(32).fill(98)),newAccount=pqAddress(newKey.publicKey);newKey.secretKey.fill(0)
const plan={creator,target:'1000',initial:'1000',committee,allocations:committee.map(address=>({address,amount:'250'}))}
const built=createPqH2Genesis(plan),artifact=encodePqH2Genesis(built),genesis=validatePqH2Genesis(artifact,built.chainId)
const other=createPqH2Genesis({...plan,target:'1001'})
for(const key of members)key.wallet?.bindChainId(genesis.chainId)
const provider=(key=members[0],g=genesis)=>key.wallet??({network:PQ_H2_NETWORK,scheme:PQ_H2_SCHEME,selectedAccount:key.address,chainId:g.chainId,
 signPreimage(purpose,input,validator){
  assert.equal(validator,['proposal','prevote','precommit','round-proposal'].includes(purpose)?g.addresses.validators:undefined)
  return ml_dsa87.sign(input,key.pair.secretKey,{context:pqH2SignatureContext(g.chainId)})
 }})
const makeTx=async(nonce,amount,key=members[0],to=members[1].address,overrides={})=>signPqH2Transaction(genesis,
 new TransactionMessage({from:key.address,to:genesis.addresses.nativeToken,method:'transfer',params:[to,amount],timestamp:2,nonce,signature:'',...overrides}).encode(),provider(key))
const makeCandidate=async(parent,transactions,round=0n,overrides={},producer=members[0])=>{
 const index=parent?parent.block.index+1n:0n
 const unsigned=new BlockMessage({index,previousHash:parent?.block.id??'0x0',timestamp:Number(index)+1,reward:0n,fees:0n,
  transactions:transactions.map(tx=>tx.id),validators:committee.map(address=>({address,reward:0n})),producer:producer.address,producerProof:'',protocolVersion:PQ_H2_VERSION,...overrides}).encode()
 const block=await signPqH2Block(genesis,unsigned,parent,transactions,provider(producer))
 return {block,round,body:{block:pqH2BlockBytes(block),round,transactions:transactions.map(pqH2VerifiedTransactionBytes)}}
}
const previewRequest=async(candidate,round=candidate.round,validRound=null,proof=null)=>{
 const {block,body}=candidate,index=block.index,blockId=block.id
 const proposer=members.find(k=>k.address===pqH2DesignatedProposer(genesis,index,round))
 const scope={index,round,blockId},unsigned=createUnsignedPqH2RoundProposal(genesis,scope,proposer.address,validRound,proof)
 const verified=await signPqH2RoundProposal(genesis,scope,unsigned,provider(proposer))
 return {...body,round,proposal:pqH2RoundProposalBytes(verified)}
}
const certify=async candidate=>{
 const {block,round,body}=candidate,index=block.index
 const scope={index,round,blockId:block.id},votes=[]
 for(const k of members.slice(0,3)){
  const vote=new PrecommitMessage({index,round,blockHash:block.id,from:k.address,signature:''}).encode()
  votes.push(pqH2VoteBytes(await signPqH2Vote(genesis,'precommit',vote,scope,provider(k))))
 }
 const certified=createPqH2Certificate(genesis,block,round,votes)
 return {certified,request:{...body,certificate:pqH2CertificateBytes(certified)}}
}
const makeBlock=async(...args)=>certify(await makeCandidate(...args))
const workerPath=fileURLToPath(new URL('../exports/machine-worker.js',import.meta.url))
const start=async t=>{
 const worker=await new BinaryWorker(workerPath)
 const pending=new Map(),fail=error=>{
  for(const {reject,timer} of pending.values()){clearTimeout(timer);reject(error)}
  pending.clear()
 }
 t.after(()=>{fail(new Error('Worker closed'));worker.terminate()})
 worker.worker.on('error',fail)
 worker.onmessage(message=>{
  if(message.type==='ask'){
   // No H2 execution depends on host peers, arbitrary contract bytes or queries.
   worker.postMessage({id:message.id,error:'Unexpected H2 external worker question'})
  }else if(pending.has(message.id)){
   const {resolve,reject,timer}=pending.get(message.id);clearTimeout(timer);pending.delete(message.id)
   if(message.type.endsWith('Error'))reject(new Error(message.message))
   else if(message.type==='response')resolve(message.value)
   else reject(new Error('Unexpected worker response '+message.type))
  }
 })
 let next=0
 return (type,input)=>new Promise((resolve,reject)=>{
  const id=String(++next),timer=setTimeout(()=>{pending.delete(id);reject(Error('H2 worker '+type+' timed out'))},15000)
  pending.set(id,{resolve,reject,timer});worker.postMessage({id,type,input})
 })
}
const init={genesis:artifact,expectedChainId:genesis.chainId}
const nativeState=s=>s.snapshot.states[genesis.addresses.nativeToken]
const sameSnapshot=(a,b)=>assert.deepEqual(encodeValue(a),encodeValue(b))
test.after(()=>{for(const k of members){k.pair?.secretKey.fill(0);k.wallet?.destroy()}})

test('actual built H2 worker executes reviewed genesis bytes, rejects raw IPC, verifies blocks and cold replay'+(walletDirectory?' using actual H2 wallet':''), {timeout:90000}, async t=>{
 const first=await start(t),second=await start(t)
 assert.equal(await first('initH2',init),true);assert.equal(await second('initH2',init),true)
 const initial=await first('snapshotH2')
 sameSnapshot(initial,await second('snapshotH2'))
 assert.deepEqual(Object.keys(initial.snapshot.states).sort(),Object.values(genesis.addresses).sort())
 assert.equal(initial.chainId,genesis.chainId);assert.equal(initial.tip,'0x0')
 assert.equal(nativeState(initial).totalSupply,1000n)
 for(const address of committee)assert.equal(nativeState(initial).balances[address],250n)
 for(const [type,input] of [
  ['init',{}],['run',{hash:genesis.addresses.nativeToken}],['get',{contract:genesis.addresses.nativeToken,method:'transfer',params:[creator,1n]}],
  ['execute',{contract:genesis.addresses.nativeToken,method:'transfer',params:[creator,1n],sender:creator,executionRandomness:'injected'}],
  ['executeTransactions',[]],['settleRewards',{rewards:[[creator,1n]]}],['collectFee',{from:creator}],['addLoadedBlock',{}],['snapshot',null],['contracts',null]
 ])await assert.rejects(first(type,input),/Raw IPC unavailable/)
 await assert.rejects(first('initH2',init),/fresh dedicated/)
 sameSnapshot(initial,await first('snapshotH2'))
 const g=await makeBlock(null,[])
 assert.deepEqual(await first('applyH2',g.request),{id:g.certified.block.id,index:0n,transactions:0})
 const afterGenesis=await first('snapshotH2')
 assert.equal(afterGenesis.tip,g.certified.block.id)
 assert.equal(afterGenesis.snapshot.info.totalBlocks,1n)
 assert.equal(nativeState(afterGenesis).totalSupply,1000n)
 const tx=await makeTx(1,20n)
 const one=await makeBlock(g.certified,[tx])
 await assert.rejects(first('applyH2',{...one.request,round:1n}),/certificate scope/)
 await assert.rejects(first('applyH2',{...one.request,transactions:[]}),/reference count/)
 await assert.rejects(first('applyH2',{...one.request,executionRandomness:'injected'}),/execution request/)
 sameSnapshot(afterGenesis,await first('snapshotH2'))
 assert.deepEqual(await first('applyH2',one.request),{id:one.certified.block.id,index:1n,transactions:1})
 const afterOne=await first('snapshotH2')
 assert.equal(nativeState(afterOne).balances[creator],230n)
 assert.equal(nativeState(afterOne).balances[members[1].address],270n)
 assert.deepEqual(afterOne.nonces,[[creator,1]])
 assert.equal(afterOne.snapshot.info.totalTransactions,1n)
 assert.equal(afterOne.snapshot.info.totalTransferAmount,20n)
 // Cryptographic certificates alone cannot authorize invalid ledger state.
 const duplicate=await makeTx(1,1n),gap=await makeTx(3,1n)
 const dep=await makeTx(2,1n,members[0],members[1].address,{dependsOn:['lfc-pq-research-h2:transaction:'+'aa'.repeat(64)]})
 const future=await makeTx(2,1n,members[0],members[1].address,{timestamp:99})
 const wrongMethod=await makeTx(2,1n,members[0],members[1].address,{method:'mint'})
 for(const [bad,message] of [[duplicate,/nonce/],[gap,/nonce/],[dep,/dependency/],[future,/native transfers/],[wrongMethod,/native transfers/]]){
  const block=await makeBlock(one.certified,[bad],1n)
  await assert.rejects(first('applyH2',block.request),message)
  sameSnapshot(afterOne,await first('snapshotH2'))
 }
 const badReward=await makeBlock(one.certified,[],1n,{reward:1n})
 await assert.rejects(first('applyH2',badReward.request),/fee or reward policy/)
 const tx2=await makeTx(2,10n,members[0],members[1].address,{dependsOn:[tx.id]})
 const overspend=await makeTx(3,9999n,members[0],members[1].address,{dependsOn:[tx2.id]})
 const bad=await makeBlock(one.certified,[tx2,overspend],2n)
 await assert.rejects(first('applyH2',bad.request),/amount exceeds balance/)
 sameSnapshot(afterOne,await first('snapshotH2'))
 const tx3=await makeTx(3,5n,members[0],newAccount,{dependsOn:[tx2.id]})
 const valid=await makeBlock(one.certified,[tx2,tx3],3n)
 await first('applyH2',valid.request)
 const final=await first('snapshotH2')
 assert.equal(nativeState(final).balances[creator],215n)
 assert.equal(nativeState(final).balances[members[1].address],280n)
 assert.equal(nativeState(final).balances[members[2].address],250n)
 assert.equal(nativeState(final).balances[newAccount],5n)
 assert.equal(nativeState(final).totalSupply,1000n)
 assert.deepEqual(final.nonces,[[creator,3]])
 assert.equal(final.snapshot.info.totalBlocks,3n)
 assert.equal(final.snapshot.info.totalTransactions,3n)
 assert.equal(final.snapshot.info.totalTransferAmount,35n)
 assert.equal(final.tip,valid.certified.block.id)
 for(const entry of [g,one,valid])await second('applyH2',entry.request)
 sameSnapshot(final,await second('snapshotH2'))
 await assert.rejects(first('applyH2',valid.request),/ancestry/)
 sameSnapshot(final,await first('snapshotH2'))
})
test('actual H2 proposal pre-execution validates exact proposal and restores all state before any QC exists', {timeout:90000},async t=>{
 const req=await start(t)
 await req('initH2',init)
 const initial=await req('snapshotH2')
 const candidateGenesis=await makeCandidate(null,[])
 const genesisPreview=await previewRequest(candidateGenesis)
 assert.deepEqual(await req('previewH2',genesisPreview),{id:candidateGenesis.block.id,index:0n,round:0n,parent:'0x0',transactions:0,preview:true})
 sameSnapshot(initial,await req('snapshotH2'))
 const g=await certify(candidateGenesis);await req('applyH2',g.request)
 const afterGenesis=await req('snapshotH2')
 const tx=await makeTx(1,20n)
 const candidate=await makeCandidate(g.certified,[tx],3n)
 const preview=await previewRequest(candidate)
 for(let i=0;i<2;i++){
  assert.deepEqual(await req('previewH2',preview),{id:candidate.block.id,index:1n,round:3n,parent:g.certified.block.id,transactions:1,preview:true})
  sameSnapshot(afterGenesis,await req('snapshotH2'))
 }
 await assert.rejects(req('previewH2',{...preview,round:2n}),/scope/)
 await assert.rejects(req('previewH2',{...preview,transactions:[]}),/reference count/)
 await assert.rejects(req('previewH2',{...preview,proposal:preview.proposal.subarray(0,-1)}))
 await assert.rejects(req('previewH2',{...preview,certificate:preview.proposal}),/execution request/)
 const wrongProducer=await makeCandidate(g.certified,[tx],0n)
 await assert.rejects(req('previewH2',await previewRequest(wrongProducer)),/designated proposer/)
 const gap=await makeTx(2,1n)
 const invalidNonce=await makeCandidate(g.certified,[gap],3n)
 await assert.rejects(req('previewH2',await previewRequest(invalidNonce)),/nonce/)
 const overspend=await makeTx(2,9999n,members[0],members[1].address,{dependsOn:[tx.id]})
 const invalid=await makeCandidate(g.certified,[tx,overspend],3n)
 await assert.rejects(req('previewH2',await previewRequest(invalid)),/amount exceeds balance/)
 sameSnapshot(afterGenesis,await req('snapshotH2'))
 // A later designated proposer can justify the *same* original block
 // with three independently verified earlier-round prevotes.
 const scope={index:1n,round:3n,blockId:candidate.block.id},votes=[]
 for(const k of members.slice(0,3)){
  const unsigned=new PrevoteMessage({index:scope.index,round:scope.round,blockHash:scope.blockId,from:k.address,signature:''}).encode()
  votes.push(pqH2VoteBytes(await signPqH2Vote(genesis,'prevote',unsigned,scope,provider(k))))
 }
 const proof=pqH2PrevoteProofBytes(createPqH2PrevoteProof(genesis,scope,votes))
 const reproposal=await previewRequest(candidate,4n,3n,proof)
 assert.equal((await req('previewH2',reproposal)).id,candidate.block.id)
 sameSnapshot(afterGenesis,await req('snapshotH2'))
 const uncertified=await previewRequest(candidate,4n)
 await assert.rejects(req('previewH2',uncertified),/designated proposer/)
 const certified=await certify(candidate)
 await req('applyH2',certified.request)
 const after=await req('snapshotH2')
 assert.equal(after.tip,candidate.block.id)
 assert.equal(nativeState(after).balances[creator],230n)
 assert.deepEqual(after.nonces,[[creator,1]])
 await assert.rejects(req('previewH2',preview),/ancestry/)
 sameSnapshot(after,await req('snapshotH2'))
})
test('actual H2 worker refuses mixed genesis, unpinned genesis and mode reset', {timeout:30000}, async t=>{
 for(const input of [{...init,expectedChainId:other.chainId},{...init,fromState:true},{genesis:artifact}]){
  const req=await start(t)
  await assert.rejects(req('initH2',input))
  await assert.rejects(req('snapshotH2'),/not initialized|discard/)
  await assert.rejects(req('init',{}),/Raw IPC unavailable/)
  await assert.rejects(req('initH2',init),/fresh dedicated/)
 }
 const req=await start(t)
 await assert.rejects(req('applyH2',{}),/not initialized/)
 // Ordinary mode becomes ineligible for H2 as soon as any raw IPC is used.
 assert.equal(await req('has',{address:'fixture'}),false)
 await assert.rejects(req('initH2',init),/fresh dedicated/)
})
