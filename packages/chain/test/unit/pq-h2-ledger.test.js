import test from 'node:test'
import assert from 'node:assert/strict'
import {mkdtemp,rm,realpath,readFile,cp} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join,relative} from 'node:path'
import {pathToFileURL} from 'node:url'
import {createHash} from 'node:crypto'
import {spawn} from 'node:child_process'
import {encodeValue} from '@leofcoin/binary'
import {BlockMessage,PrecommitMessage,TransactionMessage} from '@leofcoin/messages'
import {ml_dsa87} from '@noble/post-quantum/ml-dsa.js'
import {pqAddress} from '@leofcoin/lib/pq'
import {createPqH2Genesis,encodePqH2Genesis,validatePqH2Genesis} from '@leofcoin/lib/pq-h2-genesis'
import {PQ_H2_PROFILE,PQ_H2_NETWORK,PQ_H2_SCHEME,PQ_H2_VERSION,pqH2SignatureContext} from '@leofcoin/lib/pq-h2-profile'
import {signPqH2Transaction,pqH2VerifiedTransactionBytes} from '@leofcoin/lib/pq-h2-transactions'
import {signPqH2Block,pqH2BlockBytes,signPqH2Vote,pqH2VoteBytes,createPqH2Certificate,pqH2CertificateBytes,pqH2DesignatedProposer} from '@leofcoin/lib/pq-h2-consensus'
import {createUnsignedPqH2RoundProposal,signPqH2RoundProposal,pqH2RoundProposalBytes} from '@leofcoin/lib/pq-h2-round'
import {PqH2Ledger} from '@leofcoin/chain/pq-h2-ledger'
import Store from '@leofcoin/storage/store'

const identities=[]
const walletDirectory=process.env.LEOFCOIN_PQ_H2_WALLET_PACKAGE_DIR
if(walletDirectory){
 const directory=await realpath(walletDirectory),manifest=JSON.parse(await readFile(join(directory,'package.json'),'utf8'))
 assert.equal(manifest.name,'@leofcoin/multi-wallet')
 assert.equal(manifest.exports?.['./pq-h2']?.import,'./exports/pq-h2-wallet.js')
 const entry=await realpath(join(directory,manifest.exports['./pq-h2'].import));assert(!relative(directory,entry).startsWith('..'))
 const {PqH2Wallet,PQ_H2_SCHEME:scheme}=await import(pathToFileURL(entry).href);assert.equal(scheme,PQ_H2_SCHEME)
 for(let i=0;i<4;i++){
  const seed=createHash('sha512').update('leofcoin:test-only:h2:durable-ledger:'+i).digest()
  let wallet;try{wallet=PqH2Wallet.fromSeed(seed,i)}finally{seed.fill(0)}
  assert.equal(wallet.selectedAccount,pqAddress(wallet.publicKey));identities.push({wallet,address:wallet.selectedAccount})
 }
}else{
 for(let i=0;i<4;i++){
  const seed=new Uint8Array(32).fill(113+i),key=ml_dsa87.keygen(seed);seed.fill(0)
  identities.push({key,address:pqAddress(key.publicKey)})
 }
}
identities.sort((a,b)=>a.address<b.address?-1:a.address>b.address?1:0)
const committee=identities.map(k=>k.address),creator=committee[0]
const plan={creator,target:'1000',initial:'1000',committee,allocations:committee.map(address=>({address,amount:'250'}))}
const built=createPqH2Genesis(plan),artifact=encodePqH2Genesis(built),genesis=validatePqH2Genesis(artifact,built.chainId)
const other=createPqH2Genesis({...plan,target:'1001'})
for(const k of identities)k.wallet?.bindChainId(genesis.chainId)
const provider=k=>k.wallet??{network:PQ_H2_NETWORK,scheme:PQ_H2_SCHEME,selectedAccount:k.address,chainId:genesis.chainId,
 signPreimage(purpose,input,validator){
  assert.equal(validator,['proposal','prevote','precommit','round-proposal'].includes(purpose)?genesis.addresses.validators:undefined)
  return ml_dsa87.sign(input,k.key.secretKey,{context:pqH2SignatureContext(genesis.chainId)})
 }}
test.after(()=>{for(const k of identities){k.key?.secretKey.fill(0);k.wallet?.destroy()}})
const makeTx=async(nonce,amount,dependsOn=[])=>signPqH2Transaction(genesis,new TransactionMessage({
 from:creator,to:genesis.addresses.nativeToken,method:'transfer',params:[committee[1],amount],timestamp:2,nonce,signature:'',dependsOn
}).encode(),provider(identities[0]))
const candidate=async(parent,transactions)=>{
 const index=parent?parent.block.index+1n:0n,round=(4n-index%4n)%4n
 assert.equal(pqH2DesignatedProposer(genesis,index,round),creator)
 const block=await signPqH2Block(genesis,new BlockMessage({index,previousHash:parent?.block.id??'0x0',timestamp:Number(index)+1,
 reward:0n,fees:0n,transactions:transactions.map(tx=>tx.id),validators:committee.map(address=>({address,reward:0n})),
 producer:creator,producerProof:'',protocolVersion:PQ_H2_VERSION}).encode(),parent,transactions,provider(identities[0]))
 const scope={index,round,blockId:block.id},body={block:pqH2BlockBytes(block),round,transactions:transactions.map(pqH2VerifiedTransactionBytes)}
 const proposal=await signPqH2RoundProposal(genesis,scope,createUnsignedPqH2RoundProposal(genesis,scope,creator),provider(identities[0]))
 return {block,body,preview:{...body,proposal:pqH2RoundProposalBytes(proposal)},scope}
}
const certify=async c=>{
 const votes=[]
 for(const k of identities.slice(0,3)){
  const {index,round,blockId}=c.scope
  const vote=await signPqH2Vote(genesis,'precommit',new PrecommitMessage({index,round,blockHash:blockId,from:k.address,signature:''}).encode(),c.scope,provider(k))
  votes.push(pqH2VoteBytes(vote))
 }
 const certified=createPqH2Certificate(genesis,c.block,c.scope.round,votes)
 return {certified,request:{...c.body,certificate:pqH2CertificateBytes(certified)}}
}
const recordBytes=(c,req)=>encodeValue([PQ_H2_PROFILE,'ledger-block:v1',genesis.chainId,c.block.index,c.block.id,req.block,req.round,req.certificate,req.transactions])
const receiptBytes=(c,record)=>encodeValue([PQ_H2_PROFILE,'ledger-receipt:v1',genesis.chainId,c.block.index,c.block.id,createHash('sha3-512').update(record).digest()])
const sameState=(a,b)=>assert.deepEqual(encodeValue(a),encodeValue(b))
const balances=s=>s.snapshot.states[genesis.addresses.nativeToken].balances
const opened=[]
test.after(async()=>{for(const ledger of opened){try{await ledger.close()}catch{}}})
const open=async(root,anchor)=>{const l=await PqH2Ledger.open(root,artifact,genesis.chainId,anchor);opened.push(l);return l}
const mutate=async(root,fn)=>{
 const store=new Store();await store.init('h2-ledger',root,1,false,false);await store.db.open()
 try{return await fn(store)}finally{await store.db.close()}
}
// A separate process writes the same synced native record, then is killed
// before the receipt write. No caller-supplied state or fake worker involved.
const crashAfterRecord=(root,bytes)=>new Promise((resolve,reject)=>{
 const code="import Store from '@leofcoin/storage/store'; const [root,body]=process.argv.slice(1);const s=new Store();await s.init('h2-ledger',root,1,false,false);await s.db.open();await s.reserveUnique('block:0002',Buffer.from(body,'base64'));process.stdout.write('READY\\n');setInterval(()=>{},1000)"
 const child=spawn(process.execPath,['--input-type=module','-e',code,root,Buffer.from(bytes).toString('base64')],{cwd:process.cwd(),stdio:['ignore','pipe','pipe']})
 let out='',err='',ready=false
 const timer=setTimeout(()=>{child.kill('SIGKILL');reject(new Error('H2 crash fixture timeout '+err))},15000)
 child.stdout.on('data',data=>{out+=data;if(!ready&&out.includes('READY\n')){ready=true;child.kill('SIGKILL')}})
 child.stderr.on('data',data=>{err+=data})
 child.on('error',error=>{clearTimeout(timer);reject(error)})
 child.on('exit',(code,signal)=>{clearTimeout(timer);if(ready&&signal==='SIGKILL')resolve();else reject(new Error('H2 crash fixture did not reach durable boundary: '+code+' '+err))})
})

test('native H2 ledger executes previews and commits, recovers durable record after crash, and rejects corrupt/missing state'+(walletDirectory?' using actual H2 wallets':''),{timeout:120000},async t=>{
 const temp=await realpath(await mkdtemp(join(tmpdir(),'lfc-h2-ledger-'))),root=join(temp,'node')
 t.after(async()=>{for(const l of opened){try{await l.close()}catch{}}await rm(temp,{recursive:true,force:true})})
 const ledger=await PqH2Ledger.create(root,artifact,genesis.chainId);opened.push(ledger)
 assert.equal(ledger.chainId,genesis.chainId);assert.deepEqual(await ledger.tip(),{index:-1n,id:'0x0'})
 await assert.rejects(PqH2Ledger.create(root,artifact,genesis.chainId))
 await assert.rejects(PqH2Ledger.open(root,artifact,genesis.chainId),/lock|open|database/i)
 const initial=await ledger.snapshot()
 for(const address of committee)assert.equal(balances(initial)[address],250n)
 const g=await candidate(null,[])
 assert.equal((await ledger.preview(g.preview)).id,g.block.id);sameState(initial,await ledger.snapshot())
 const gCert=await certify(g);await ledger.commit(gCert.request)
 const afterG=await ledger.snapshot()
 const tx=await makeTx(1,20n),one=await candidate(gCert.certified,[tx])
 assert.equal((await ledger.preview(one.preview)).id,one.block.id);sameState(afterG,await ledger.snapshot())
 await assert.rejects(ledger.preview({...one.preview,round:0n}),/scope/)
 const badNonce=await candidate(gCert.certified,[await makeTx(2,1n)])
 await assert.rejects(ledger.preview(badNonce.preview),/nonce/)
 sameState(afterG,await ledger.snapshot())
 const oneCert=await certify(one)
 await assert.rejects(ledger.commit({...oneCert.request,certificate:oneCert.request.certificate.subarray(0,-1)}))
 sameState(afterG,await ledger.snapshot())
 const [first,retry]=await Promise.all([ledger.commit(oneCert.request),ledger.commit(oneCert.request)])
 assert.deepEqual(first,retry)
 const read=await ledger.record(1n);sameState(read,oneCert.request)
 read.block.fill(0);sameState(await ledger.record(1n),oneCert.request)
 await assert.rejects(ledger.record(2n),/unavailable/)
 const atOne=await ledger.snapshot(),tipOne=await ledger.tip()
 assert.equal(balances(atOne)[creator],230n)
 assert.deepEqual(atOne.nonces,[[creator,1]])
 const conflicting=await certify(await candidate(gCert.certified,[await makeTx(1,3n)]))
 await assert.rejects(ledger.commit(conflicting.request),/Conflicting/)
 sameState(atOne,await ledger.snapshot())
 const bad=await candidate(oneCert.certified,[await makeTx(2,9999n,[tx.id])])
 await assert.rejects(ledger.preview(bad.preview),/exceeds balance/)
 const badCert=await certify(bad)
 await assert.rejects(ledger.commit(badCert.request),/exceeds balance/)
 sameState(atOne,await ledger.snapshot())
 await ledger.close()
 const reopened=await open(root,tipOne)
 sameState(atOne,await reopened.snapshot())
 await assert.rejects(PqH2Ledger.open(root,encodePqH2Genesis(other),other.chainId))
 await reopened.close()
 await assert.rejects(PqH2Ledger.open(root,encodePqH2Genesis(other),other.chainId),/pin mismatch/)
 const tx2=await makeTx(2,5n,[tx.id]),two=await candidate(oneCert.certified,[tx2]),twoCert=await certify(two)
 const record=recordBytes(two,twoCert.request),receipt=receiptBytes(two,record)
 await crashAfterRecord(root,record)
 const restored=await open(root,tipOne)
 assert.deepEqual(await restored.tip(),{index:2n,id:two.block.id})
 const final=await restored.snapshot(),tipTwo=await restored.tip()
 assert.equal(balances(final)[creator],225n);assert.equal(balances(final)[committee[1]],275n)
 assert.deepEqual(final.nonces,[[creator,2]])
 assert.equal(final.snapshot.info.totalBlocks,3n)
 await restored.commit(twoCert.request);sameState(final,await restored.snapshot())
 await restored.close()
 await mutate(root,async s=>assert.deepEqual(await s.get('receipt:0002'),receipt))
 // Compare an independent clean worker/store receiving all exact records.
 const second=await PqH2Ledger.create(join(temp,'second'),artifact,genesis.chainId);opened.push(second)
 for(const entry of [gCert,oneCert,twoCert])await second.commit(entry.request)
 sameState(final,await second.snapshot());sameState(await second.record(2n),twoCert.request);await second.close()
 for(const [name,change,message,anchor] of [
  ['receipt',async s=>s.put('receipt:0002',Uint8Array.of(1)),/Corrupt H2 durable receipt/,undefined],
  ['missing',async s=>s.delete('block:0001'),/noncontiguous/,undefined],
  ['orphan',async s=>s.delete('block:0002'),/orphan receipt/,undefined],
  ['earlier-receipt',async s=>s.delete('receipt:0001'),/Missing H2 durable receipt/,undefined],
  ['torn',async s=>s.put('block:0002',record.subarray(0,-1)),/binary|end|trunc|canonical|record|value/i,undefined],
  ['tail-removed',async s=>{await s.delete('block:0002');await s.delete('receipt:0002')},/independently pinned tip/,tipTwo]
 ]){
  const copy=join(temp,name);await cp(root,copy,{recursive:true})
  await mutate(copy,change)
  await assert.rejects(PqH2Ledger.open(copy,artifact,genesis.chainId,anchor),message)
 }
})
