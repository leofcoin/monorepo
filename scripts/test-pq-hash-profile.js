/** Offline full-preimage research, not production hashing or consensus. */
import assert from 'node:assert/strict'
import { createHash,createPublicKey,generateKeyPairSync,sign,verify } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { mkdtemp,readFile,writeFile,mkdir,rm,lstat,realpath } from 'node:fs/promises'
import { dirname,join,relative,resolve,isAbsolute,sep } from 'node:path'
import { pathToFileURL } from 'node:url'
import { tmpdir } from 'node:os'
import { sha3_512,keccak_256 } from '@noble/hashes/sha3.js'
import { sha256 } from '@noble/hashes/sha2.js'
import { ml_dsa87 } from '@noble/post-quantum/ml-dsa.js'
import { encodeValue,decodeValue } from '@leofcoin/binary'
import { BlockMessage,ContractMessage,TransactionMessage,RawTransactionMessage,PrecommitMessage,PrevoteMessage,ProposalMessage } from '@leofcoin/messages'
import { createTransactionHash,signTransaction } from '@leofcoin/lib'
import { createPqGenesis,validatePqGenesis } from '@leofcoin/lib/pq-genesis'
import { createPqH2Genesis,encodePqH2Genesis,validatePqH2Genesis,assertPinnedPqH2Genesis,pqH2GenesisManifest } from '@leofcoin/lib/pq-h2-genesis'
import { PQ_H2_NETWORK,PQ_H2_SCHEME } from '@leofcoin/lib/pq-h2-profile'
import { PqH2PendingNonceIndex,pqH2TransactionSigningInput,pqH2VerifiedTransactionBytes,signPqH2Transaction,verifyPqH2Transaction } from '@leofcoin/lib/pq-h2-transactions'
import { signPqH2Block,verifyPqH2Block,pqH2BlockBytes,signPqH2Vote,verifyPqH2Vote,pqH2VoteBytes,pqH2DesignatedProposer,createPqH2Certificate,verifyPqH2Certificate,pqH2CertificateBytes } from '@leofcoin/lib/pq-h2-consensus'
import { assertChainId } from '@leofcoin/lib/chain-identity'
import { pqAddress,pqPublicKey,verifyPqDigest } from '@leofcoin/lib/pq'
import { fromBase58,toBase58 } from '@vandeurenglenn/typed-array-utils'
import { fixtureIdentity,fixtureWalletV8Identity } from '../test/helpers/pq-fixture-identity.js'
import { PROFILE,NETWORK,VERSION,NOBLE_BACKEND,contentPreimage,researchId,assertResearchId,researchGenesis,verifyResearchGenesis,
  transactionSigningInput,verifyResearchTransaction,producerSigningInput,signatureContext,voteSigningInput,researchCertificate,
  verifyResearchCertificate,researchBundleBytes,replayResearchBundle } from '../packages/chain/test/research/pq-hash-profile.ts'

const hex=bytes=>Buffer.from(bytes).toString('hex')
const nativePub=address=>createPublicKey({key:{kty:'AKP',alg:'ML-DSA-87',pub:Buffer.from(pqPublicKey(address)).toString('base64url')},format:'jwk'})
const NATIVE_BACKEND={
  hash:bytes=>createHash('sha3-512').update(bytes).digest(),
  verify:(address,signature,message,context)=>verify(null,message,{key:nativePub(address),context},signature)
}
const replayLibraryGraph=(bytes,chainId)=>{
  const bundle=decodeValue(bytes),trusted=validatePqH2Genesis(encodeValue(bundle.genesis),chainId)
  assert.equal(bundle.profile,PROFILE)
  const bodies=new Map(),used=new Set()
  for(const entry of bundle.transactions){
    const tx=verifyPqH2Transaction(trusted,entry.bytes)
    assert.equal(tx.id,entry.id);assert(!bodies.has(tx.id));bodies.set(tx.id,tx)
  }
  let parent=null
  for(const entry of bundle.blocks){
    const ids=new BlockMessage(entry.bytes).decoded.transactions
    const txs=ids.map(id=>{
      assert(bodies.has(id)&&!used.has(id))
      const tx=bodies.get(id)
      assert(Object.values(trusted.addresses).includes(tx.to)&&(tx.dependsOn??[]).every(dep=>used.has(dep)))
      used.add(id);return tx
    })
    const block=verifyPqH2Block(trusted,entry.bytes,parent,txs)
    assert.equal(block.id,entry.id)
    parent=verifyPqH2Certificate(trusted,block,entry.round,entry.certificate)
  }
  assert(parent&&used.size===bodies.size)
  return {profile:PROFILE,chainId,tip:parent.block.id,blocks:bundle.blocks.length,transactions:used.size}
}
const args=process.argv.slice(2)
if(args[0]==='--replay'){
  // A second process can only consume a disposable synthetic research bundle
  // under the explicit fixture directory, never a user's wallet/state file.
  assert.equal(args.length,3)
  const file=await realpath(args[1]),rel=relative(await realpath(tmpdir()),file)
  assert(rel.startsWith('leofcoin-pq-hash-profile-')&&rel.split(sep).length===2&&!isAbsolute(rel))
  assert((await lstat(file)).size<=4*1024*1024)
  const bytes=await readFile(file)
  const result=await replayResearchBundle(bytes,args[2],NATIVE_BACKEND)
  assert.deepEqual(replayLibraryGraph(bytes,args[2]),result)
  console.log(JSON.stringify(result))
  process.exit(0)
}
let output=resolve('node_modules/.cache/pq-hash-profile.json'),walletMode=false,codecMode=false,h2WalletMode=false
for(let i=0;i<args.length;i+=2){
  if(args[i]==='--output'&&args[i+1])output=resolve(args[i+1])
  else if(args[i]==='--wallet-v8'&&['true','false'].includes(args[i+1]))walletMode=args[i+1]==='true'
  else if(args[i]==='--codec-overlay'&&['true','false'].includes(args[i+1]))codecMode=args[i+1]==='true'
  else if(args[i]==='--wallet-h2'&&['true','false'].includes(args[i+1]))h2WalletMode=args[i+1]==='true'
  else throw Error('Usage: node scripts/test-pq-hash-profile.js [--output path] [--wallet-v8 true|false] [--codec-overlay true|false] [--wallet-h2 true|false]')
}
if(walletMode&&!process.env.LEOFCOIN_PQ_WALLET_PACKAGE_DIR)throw Error('Explicit local v8 candidate required')
if(h2WalletMode&&!process.env.LEOFCOIN_PQ_H2_WALLET_PACKAGE_DIR)throw Error('Explicit local H2 research wallet candidate required')
const report={schema:'leofcoin:pq-full-preimage-research:v1',profile:PROFILE,state:'offline research only; not active consensus or VM',status:'failed',events:[]}
const event=message=>{console.log('[PQ hash profile]',message);report.events.push(message)}
const signers=[]
const h2Purposes=new Set()
let h2SignatureCount=0
let directory,oldIdentity,wallet
const codecFrames=[]
const compareDigest=(kind,bytes,chainId)=>{
  const raw=contentPreimage(kind,bytes,chainId)
  assert.equal(hex(sha3_512(raw)),hex(NATIVE_BACKEND.hash(raw)))
  const id=researchId(kind,bytes,chainId)
  assert.equal(id,researchId(kind,bytes,chainId,NATIVE_BACKEND))
  if(codecMode)codecFrames.push({kind,raw,id})
  return id
}
try{
  // NIST SHA3-512 Msg0 and 1600-bit (200 bytes 0xa3) examples.
  const kat=[
    [Buffer.alloc(0),'a69f73cca23a9ac5c8b567dc185a756e97c982164fe25859e0d1dcc1475c80a615b2123af1f5f94c11e3e9402c3ac558f500199d95b6d3e301758586281dcd26'],
    [Buffer.alloc(200,0xa3),'e76dfad22084a8b1467fcf2ffa58361bec7628edf5f3fdc0e4805dc48caeeca81b7c13c30adf52a3659584739a2df46be589c51ca1a4a8416df6545a1ce8ba00']
  ]
  for(const [message,expected] of kat){
    assert.equal(hex(sha3_512(message)),expected)
    assert.equal(hex(NATIVE_BACKEND.hash(message)),expected)
  }
  event('Two official NIST SHA3-512 examples agree in Noble and independent Node/OpenSSL')
  // Pin a deterministic serialization-only fixture in addition to the FIPS
  // hash vectors. It is not a deployable contract or valid ledger account.
  const golden=new ContractMessage({creator:'fixture',contract:new Uint8Array([1,2]),constructorParameters:[1n,'test',new Uint8Array([0,255])]})
  assert.equal(hex(golden.encode()),'edc68d034c46430109030707666978747572650802010209030501070474657374080200ff')
  assert.equal(compareDigest('contract',golden.encoded),'lfc-pq-research-h2:contract:53a907585cc014e9abb9a2fbaa2836493888226fb9db0e9d4c02ee341d9979fe2ef619f4a4f0f166989e31ec476d7359151f35495cf0d247f5fbec2beb250bf2')
  assert.equal(createHash('sha256').update(contentPreimage('contract',golden.encoded)).digest('hex'),'6699a300d9820072f28f40ab0f26d81ffe7d905a8e479c240b1c2a7e28adcad5')
  event('Exact golden canonical codec bytes and versioned full-preimage ID pinned')
  // Establish what the existing installed CodecHash ACTUALLY computes, not
  // the algorithm label in codecs.ts. Do not silently change legacy semantics.
  const raw={from:'fixture-a',to:'fixture-b',method:'transfer',params:['recipient',1n],timestamp:1,nonce:1}
  const currentMessages=[new RawTransactionMessage(raw),new TransactionMessage({...raw,signature:'synthetic'}),
    new BlockMessage({index:0n,previousHash:'0x0',timestamp:1,reward:0n,fees:0n,transactions:[],validators:[{address:'fixture',reward:0n}],producer:'fixture',producerProof:'',protocolVersion:'0.12.0'}),
    new ContractMessage({creator:'fixture',contract:new Uint8Array([1,2]),constructorParameters:[]})]
  report.currentCanonical=[]
  for(const message of currentMessages){
    const digest=(await message.peernetHash).digest,content=message.contentBytes
    assert.equal(digest.length,32);assert.equal(hex(digest),createHash('sha256').update(content).digest('hex'))
    assert.notEqual(hex(digest),hex(keccak_256(content)))
    report.currentCanonical.push({message:message.messageName,declared:'keccak-256',observed:'SHA-256',bytes:32,actualPreimage:'codec-stripped contentBytes'})
  }
  assert.equal(hex(await createTransactionHash(raw)),hex((await currentMessages[0].peernetHash).digest))
  const currentA=new TransactionMessage({...raw,signature:'synthetic-a',priority:true})
  const currentB=new TransactionMessage({...raw,signature:'synthetic-b',priority:false,dependsOn:['fixture']})
  assert.notEqual(await currentA.hash(),await currentB.hash(),'fresh encoded signed contents tested')
  assert.equal(hex(await createTransactionHash(currentA)),hex(await createTransactionHash(currentB)),'actual v1 raw preimage excludes unsigned metadata')
  event('Current codec labels say Keccak-256, actual digests match SHA-256 of content bytes; raw signing input excludes priority/dependencies')
  // Each test key is a disposable synthetic key, not any wallet from storage.
  if(h2WalletMode){
    const directory=await realpath(process.env.LEOFCOIN_PQ_H2_WALLET_PACKAGE_DIR)
    const manifest=JSON.parse(await readFile(join(directory,'package.json'),'utf8'))
    assert.equal(manifest.name,'@leofcoin/multi-wallet')
    assert.equal(manifest.exports?.['./pq-h2']?.import,'./exports/pq-h2-wallet.js')
    const entry=await realpath(join(directory,manifest.exports['./pq-h2'].import))
    assert(!relative(directory,entry).startsWith('..'))
    const {PqH2Wallet,PQ_H2_PROFILE,PQ_H2_SCHEME}=await import(pathToFileURL(entry).href)
    assert.equal(PQ_H2_PROFILE,PROFILE)
    assert.equal(PQ_H2_SCHEME,'ML-DSA-87:pure:h2-research:v1')
    for(let i=0;i<3;i++){
      const seed=createHash('sha512').update('leofcoin:test-only:h2-wallet:hash-profile:v1:'+i).digest()
      let candidate
      try{candidate=PqH2Wallet.fromSeed(seed,i)}finally{seed.fill(0)}
      assert.equal('sign' in candidate,false)
      const address=candidate.selectedAccount
      assert.equal(address,pqAddress(candidate.publicKey))
      signers.push({address,kind:'h2-wallet',wallet:candidate,
        sign:(message,chain,purpose,validatorContract)=>{
          assert.equal(candidate.chainId,chain)
          const signature=candidate.signPreimage(purpose,message,validatorContract)
          assert(candidate.verifyPreimage(purpose,signature,message,validatorContract))
          h2Purposes.add(purpose);h2SignatureCount++
          return signature
        },destroy:()=>candidate.destroy()})
    }
  }else{
    for(let i=0;i<3;i++){
      const seed=sha256(new TextEncoder().encode('leofcoin:test-only:hash-profile:v1:'+i)),keys=ml_dsa87.keygen(seed)
      seed.fill(0)
      const address=pqAddress(keys.publicKey)
      signers.push({address,kind:'noble',sign:(message,chain)=>ml_dsa87.sign(message,keys.secretKey,{context:signatureContext(chain)}),destroy:()=>keys.secretKey.fill(0)})
    }
  }
  const native=generateKeyPairSync('ml-dsa-87'),jwk=native.publicKey.export({format:'jwk'})
  assert.equal(jwk.kty,'AKP');assert.equal(jwk.alg,'ML-DSA-87')
  signers.push({address:pqAddress(Buffer.from(jwk.pub,'base64url')),kind:'native',sign:(message,chain)=>sign(null,message,{key:native.privateKey,context:signatureContext(chain)}),destroy:()=>{}})
  const creator=signers[0].address,committee=signers.map(s=>s.address).sort()
  const byAddress=address=>signers.find(s=>s.address===address)
  const input={creator,target:'1000',initial:'1000',committee,allocations:committee.map(address=>({address,amount:'250'}))}
  const reference=await researchGenesis(input)
  // Actual graph consumes the direct library artifact. The independently
  // reconstructed prior research graph supplies the separate expected ID.
  const direct=createPqH2Genesis(input)
  assert.equal(direct.chainId,reference.chainId)
  assert.deepEqual(encodePqH2Genesis(direct),encodeValue(reference))
  assert.throws(()=>assertPinnedPqH2Genesis(direct),/pinned/)
  const trusted=validatePqH2Genesis(encodePqH2Genesis(direct),reference.chainId)
  assertPinnedPqH2Genesis(trusted)
  const genesis=decodeValue(encodePqH2Genesis(trusted))
  const {chainId,addresses}=genesis
  assert.deepEqual(trusted.addresses,reference.addresses)
  assert.equal(researchId('chain',pqH2GenesisManifest(trusted),undefined,NATIVE_BACKEND),chainId)
  report.directGenesis={profile:trusted.profile,pinnedChainId:trusted.chainId,contracts:Object.keys(trusted.addresses).length}
  event('Direct library H2 genesis from bundled source bytes agrees byte-for-byte with independently rebuilt graph and separately pinned chain ID')
  if(h2WalletMode)for(const signer of signers.filter(s=>s.kind==='h2-wallet'))signer.wallet.bindChainId(chainId)
  assert.deepEqual(await verifyResearchGenesis(genesis,chainId,NATIVE_BACKEND),genesis)
  assert.deepEqual(await researchGenesis({...input,allocations:[...input.allocations].reverse()}),genesis)
  for(const [name,bytes] of Object.entries(genesis.bytecodes))assert.equal(addresses[name],compareDigest('contract',bytes))
  assert.equal(new ContractMessage(genesis.bytecodes.contractFactory).decoded.constructorParameters[0],addresses.nativeToken)
  assert.equal(new ContractMessage(genesis.bytecodes.validators).decoded.constructorParameters[0],addresses.nativeToken)
  assert.deepEqual(new ContractMessage(genesis.bytecodes.nameService).decoded.constructorParameters.slice(0,3),[addresses.contractFactory,addresses.nativeToken,addresses.validators])
  // Independently rebuild chain identity from the entire ordered full-width contract graph.
  const manifest=encodeValue([PROFILE,NETWORK,VERSION,committee,['nativeToken','contractFactory','validators','nameService','dexFactory'].map(name=>[name,addresses[name]])])
  assert.equal(chainId,compareDigest('chain',manifest))
  const other=await researchGenesis({...input,target:'1001'})
  assert.notEqual(other.chainId,chainId)
  await assert.rejects(researchGenesis({...input,committee:[...committee].reverse()}),/unordered or duplicate/)
  assert.throws(()=>assertResearchId(chainId.toUpperCase(),'chain'),/mixed or invalid/)
  assert.throws(()=>assertResearchId(chainId.slice(0,-2),'chain'),/mixed or invalid/)
  const oldGenesis=await createPqGenesis(input)
  for(const name of Object.keys(addresses)){assert.notEqual(addresses[name],oldGenesis.addresses[name]);assert.throws(()=>assertResearchId(oldGenesis.addresses[name],'contract'),/mixed or invalid/)}
  assert.throws(()=>assertChainId(chainId),/Invalid chain ID/)
  await assert.rejects(validatePqGenesis(genesis),/Invalid PQ genesis/)
  event('Fresh research genesis rebuilt all five actual code/constructor links from full canonical bytes; old and new IDs are strictly distinct')
  const encodeTx=d=>Uint8Array.from(new TransactionMessage(d).encode())
  const signTx=async(sender,fields)=>{
    const unsigned=encodeTx({...fields,from:sender.address,signature:''})
    const preimage=transactionSigningInput(unsigned,chainId)
    assert(preimage.length>64)
    assert.deepEqual(pqH2TransactionSigningInput(trusted,unsigned),preimage)
    const provider=sender.wallet??{network:PQ_H2_NETWORK,scheme:PQ_H2_SCHEME,selectedAccount:sender.address,chainId,
      signPreimage:(purpose,bytes)=>sender.sign(bytes,chainId,purpose)}
    const verified=await signPqH2Transaction(trusted,unsigned,provider)
    const bytes=pqH2VerifiedTransactionBytes(verified),d=new TransactionMessage(bytes).decoded,signature=fromBase58(d.signature)
    if(sender.wallet){assert(sender.wallet.verifyPreimage('transaction',signature,preimage));h2Purposes.add('transaction');h2SignatureCount++}
    assert.equal(NATIVE_BACKEND.verify(sender.address,signature,preimage,signatureContext(chainId)),true)
    assert.equal(NOBLE_BACKEND.verify(sender.address,signature,preimage,signatureContext(chainId)),true)
    assert.equal(verified.id,compareDigest('transaction',bytes,chainId))
    assert.deepEqual(verifyPqH2Transaction(trusted,bytes),verified)
    return {id:verified.id,bytes,d,preimage,signature,verified}
  }
  const fields={to:addresses.nativeToken,method:'transfer',params:[signers[1].address,1n],timestamp:10,nonce:1,priority:true,dependsOn:[]}
  const a=await signTx(signers[0],fields)
  if(h2WalletMode){
    const w=signers[0].wallet,p='synthetic-research-wallet-password'
    const profile=await w.exportProfile(p)
    assert.equal(profile.chainId,chainId)
    await w.lock(p)
    assert.throws(()=>w.signPreimage('transaction',a.preimage),/live/)
    assert.equal(w.verifyPreimage('transaction',a.signature,a.preimage),true)
    await w.unlock(p)
    assert.equal(w.chainId,chainId);assert.equal(w.selectedAccount,signers[0].address)
  }
  const b=await signTx(signers[3],{...fields,params:[creator,2n],dependsOn:[a.id],priority:false})
  for(const entry of [a,b]){
    assert.deepEqual(verifyResearchTransaction(entry.bytes,chainId,NATIVE_BACKEND),verifyResearchTransaction(entry.bytes,chainId))
    assert.equal(compareDigest('transaction',entry.bytes,chainId),entry.id)
  }
  const index=new PqH2PendingNonceIndex(trusted)
  assert.equal(index.admit(a.verified,0).status,'accepted')
  assert.equal(index.admit(a.verified,0).status,'duplicate')
  const alternate=await signTx(signers[0],fields)
  assert.equal(alternate.verified.intentId,a.verified.intentId)
  assert.equal(alternate.verified.nonceKey,a.verified.nonceKey)
  assert.notEqual(alternate.id,a.id)
  assert.throws(()=>index.admit(alternate.verified,0),/nonce already reserved/)
  assert.equal(index.admit(b.verified,0).status,'accepted')
  assert.equal(index.pruneCommitted(creator,1),1)
  assert.throws(()=>index.admit(a.verified,1),/committed/)
  report.transactionAdmission={canonicalLibrary:true,independentVerification:true,sameNonceAlternateSignatureRejected:true,exactDuplicateIdempotent:true,committedNonceRejected:true,scope:'bounded in-memory candidate; fresh authoritative committed nonce required'}
  event('Library H2 transaction signing and verification agree with the direct pinned genesis, actual provider and independent native verifier; alternate signature reserves the same logical nonce')
  // All signed metadata is part of the complete canonical encoded preimage.
  const alterations=[
    {params:[signers[1].address,2n]},{params:[signers[2].address,1n]},{nonce:2},{timestamp:11},
    {method:'other'},{to:addresses.contractFactory},{from:signers[2].address},{priority:false},{dependsOn:[b.id]}
  ]
  for(const change of alterations){
    const body=encodeTx({...a.d,...change})
    assert.notEqual(compareDigest('transaction',body,chainId),a.id)
    assert.throws(()=>verifyResearchTransaction(body,chainId,NATIVE_BACKEND),/invalid research signature/)
  }
  assert.throws(()=>verifyResearchTransaction(a.bytes,other.chainId,NATIVE_BACKEND),/invalid research signature/)
  assert.throws(()=>transactionSigningInput(encodeTx({...a.d,to:oldGenesis.addresses.nativeToken}),chainId),/mixed or invalid/)
  assert.equal(NATIVE_BACKEND.verify(a.d.from,a.signature,a.preimage,Buffer.alloc(0)),false)
  assert.equal(NATIVE_BACKEND.verify(a.d.from,a.signature,createHash('sha3-512').update(a.preimage).digest(),signatureContext(chainId)),false,'not a rehashed or pre-hashed signature')
  const alteredBytes=Uint8Array.from(a.bytes);alteredBytes[alteredBytes.length-1]^=1
  assert.throws(()=>verifyResearchTransaction(alteredBytes,chainId,NATIVE_BACKEND))
  assert.throws(()=>transactionSigningInput(new RawTransactionMessage({...fields,from:creator}).encode(),chainId),/Wrong binary message codec|schema mismatch|canonical/)
  assert.equal(verifyPqDigest(a.d.from,a.signature,a.preimage,oldGenesis.chainId),false)
  oldIdentity=fixtureIdentity('validator-0');oldIdentity.bindChainId(oldGenesis.chainId)
  const oldHash=await createTransactionHash({...raw,from:oldIdentity.selectedAccount}),legacySignature=await oldIdentity.sign(oldHash)
  assert.equal(verifyPqDigest(oldIdentity.selectedAccount,legacySignature,oldHash,oldGenesis.chainId),true)
  assert.equal(NATIVE_BACKEND.verify(oldIdentity.selectedAccount,legacySignature,a.preimage,signatureContext(chainId)),false)
  if(walletMode){
    wallet=await fixtureWalletV8Identity('validator-0',oldGenesis.chainId,process.env.LEOFCOIN_PQ_WALLET_PACKAGE_DIR)
    await assert.rejects(wallet.sign(new Uint8Array(64)),/32-byte|32 bytes|digest/i)
    assert.throws(()=>wallet.bindChainId(chainId),/chain|binding/i)
    event('Actual default v8 wallet rejects research chain ID and widened-digest input; use only the separate explicit H2 research candidate')
  }
  event('Native-to-Noble and Noble-to-native pure ML-DSA verify the complete transaction preimages including optional metadata; mixed profiles, wrong chain/context and modified fields fail')
  const proofProvider=sender=>sender.wallet??{network:PQ_H2_NETWORK,scheme:PQ_H2_SCHEME,selectedAccount:sender.address,chainId,
    signPreimage:(purpose,bytes,validatorContract)=>sender.sign(bytes,chainId,purpose,validatorContract)}
  const noteWalletProof=(sender,purpose,sig,input,validatorContract)=>{
    if(sender.wallet){assert(sender.wallet.verifyPreimage(purpose,sig,input,validatorContract));h2Purposes.add(purpose);h2SignatureCount++}
  }
  const makeBlock=async(index,parent,entries,producer)=>{
    const d={index,previousHash:parent?.block.id??'0x0',timestamp:Number(index)+1,reward:0n,fees:0n,transactions:entries.map(v=>v.id),
      validators:committee.map(address=>({address,reward:0n})),producer:producer.address,producerProof:'',protocolVersion:VERSION}
    const unsigned=new BlockMessage(d).encode(),preimage=producerSigningInput(unsigned,chainId)
    const result=await signPqH2Block(trusted,unsigned,parent,entries.map(e=>e.verified),proofProvider(producer))
    const bytes=pqH2BlockBytes(result),decoded=new BlockMessage(bytes).decoded,signature=fromBase58(decoded.producerProof)
    noteWalletProof(producer,'producer',signature,preimage)
    assert.equal(NATIVE_BACKEND.verify(producer.address,signature,preimage,signatureContext(chainId)),true)
    assert.equal(result.id,compareDigest('block',bytes,chainId))
    assert.deepEqual(verifyPqH2Block(trusted,bytes,parent,entries.map(e=>e.verified)),result)
    return {id:result.id,bytes,d:decoded,verified:result}
  }
  const voteTypes={proposal:ProposalMessage,prevote:PrevoteMessage,precommit:PrecommitMessage}
  const makeVote=async(kind,blockId,index,round,signer)=>{
    const M=voteTypes[kind],value={blockHash:blockId,index,round,from:signer.address,signature:''}
    const scope={index,round,blockId},unsigned=new M(value).encode(),preimage=voteSigningInput(kind,unsigned,chainId,addresses.validators)
    const vote=await signPqH2Vote(trusted,kind,unsigned,scope,proofProvider(signer))
    const bytes=pqH2VoteBytes(vote),sig=fromBase58(new M(bytes).decoded.signature)
    noteWalletProof(signer,kind,sig,preimage,addresses.validators)
    assert.equal(NATIVE_BACKEND.verify(signer.address,sig,preimage,signatureContext(chainId)),true)
    assert.deepEqual(verifyPqH2Vote(trusted,kind,bytes,scope),vote)
    return {bytes,preimage,sig,value}
  }
  const buildProof=async(entry,index)=>{
    const context={chainId,validatorsAddress:addresses.validators,index,round:1n,blockId:entry.id,committee}
    const votes=[]
    for(const address of committee.slice(0,3))votes.push((await makeVote('precommit',entry.id,index,1n,byAddress(address))).bytes)
    const certified=createPqH2Certificate(trusted,entry.verified,1n,votes)
    const bytes=pqH2CertificateBytes(certified)
    assert.deepEqual(bytes,researchCertificate(context,votes))
    assert.equal(verifyResearchCertificate(context,bytes,NATIVE_BACKEND),true)
    assert.equal(verifyResearchCertificate(context,bytes,NOBLE_BACKEND),true)
    return {context,votes,bytes,certified}
  }
  const g=await makeBlock(0n,null,[],signers[0]),gp=await buildProof(g,0n)
  const block=await makeBlock(1n,gp.certified,[a,b],signers[3]),proof=await buildProof(block,1n)
  // Select a real H2 wallet proposer for the domain-separation fixture;
  // the certificate retains its independently supplied round.
  const proposalRound=byAddress(pqH2DesignatedProposer(trusted,1n,1n)).kind==='native'?2n:1n
  const designated=byAddress(pqH2DesignatedProposer(trusted,1n,proposalRound))
  const sampleProposal=await makeVote('proposal',block.id,1n,proposalRound,designated)
  const samplePrevote=await makeVote('prevote',block.id,1n,proposalRound,designated)
  assert.notDeepEqual(sampleProposal.preimage,samplePrevote.preimage)
  assert.equal(NATIVE_BACKEND.verify(designated.address,sampleProposal.sig,samplePrevote.preimage,signatureContext(chainId)),false)
  const nil=await makeVote('prevote','nil',1n,proposalRound,designated)
  assert.equal(NATIVE_BACKEND.verify(designated.address,samplePrevote.sig,nil.preimage,signatureContext(chainId)),false)
  const nilCommit=await makeVote('precommit','nil',1n,1n,byAddress(committee[0]))
  for(const candidate of [researchCertificate(proof.context,proof.votes.slice(0,2)),
    researchCertificate(proof.context,[proof.votes[0],proof.votes[0],proof.votes[2]]),
    researchCertificate(proof.context,[proof.votes[1],proof.votes[0],proof.votes[2]]),
    researchCertificate({...proof.context,round:2n},proof.votes),
    researchCertificate({...proof.context,chainId:other.chainId},proof.votes),
    researchCertificate(proof.context,[nilCommit.bytes,...proof.votes.slice(1)])]){
    assert.throws(()=>verifyResearchCertificate(proof.context,candidate,NATIVE_BACKEND),/scope or quorum|coordinates or membership/)
    assert.throws(()=>verifyPqH2Certificate(trusted,block.verified,1n,candidate))
  }
  const wrongVote={...new PrevoteMessage(samplePrevote.bytes).decoded,signature:toBase58(samplePrevote.sig)}
  assert.equal(NATIVE_BACKEND.verify(wrongVote.from,samplePrevote.sig,voteSigningInput('precommit',new PrecommitMessage(wrongVote).encode(),chainId,addresses.validators),signatureContext(chainId)),false)
  const bundle={profile:PROFILE,genesis,transactions:[{id:a.id,bytes:a.bytes},{id:b.id,bytes:b.bytes}],
    blocks:[{id:g.id,bytes:g.bytes,round:1n,certificate:gp.bytes},{id:block.id,bytes:block.bytes,round:1n,certificate:proof.bytes}]}
  const encoded=researchBundleBytes(bundle)
  const expected=await replayResearchBundle(encoded,chainId)
  assert.deepEqual(expected,await replayResearchBundle(encoded,chainId,NATIVE_BACKEND))
  assert.deepEqual(replayLibraryGraph(encoded,chainId),expected)
  assert.equal(expected.tip,block.id);assert.equal(expected.blocks,2);assert.equal(expected.transactions,2)
  // Cold second process verifies complete synthetic object graph without key
  // material, actual stores, consensus participation or VM execution.
  directory=await mkdtemp(join(tmpdir(),'leofcoin-pq-hash-profile-'))
  const file=join(directory,'public-research-graph.bin')
  await writeFile(file,encoded,{mode:0o600})
  const cold=JSON.parse(execFileSync(process.execPath,[new URL(import.meta.url).pathname,'--replay',file,chainId],{encoding:'utf8',timeout:30000,maxBuffer:16384}))
  assert.deepEqual(cold,expected)
  for(const [candidate,reason] of [
    [{...bundle,transactions:bundle.transactions.slice(1)},/missing or duplicate/],
    [{...bundle,transactions:[bundle.transactions[0],...bundle.transactions]},/duplicate or mismatched/],
    [{...bundle,transactions:[{...bundle.transactions[0],bytes:encodeTx({...a.d,priority:false})},bundle.transactions[1]]},/duplicate or mismatched/],
    [{...bundle,blocks:[bundle.blocks[1],bundle.blocks[0]]},/ancestry/],
    [{...bundle,blocks:[bundle.blocks[0],{...bundle.blocks[1],certificate:gp.bytes}]},/scope or quorum/],
    [{...bundle,genesis:{...genesis,chainId:oldGenesis.chainId}},/untrusted or mixed/]
  ]){
    const bad=researchBundleBytes(candidate)
    await assert.rejects(replayResearchBundle(bad,chainId,NATIVE_BACKEND),reason)
    assert.throws(()=>replayLibraryGraph(bad,chainId))
  }
  await assert.rejects(replayResearchBundle(encoded,other.chainId,NATIVE_BACKEND),/untrusted or mixed/)
  assert.throws(()=>replayLibraryGraph(encoded,other.chainId))
  await assert.rejects(replayResearchBundle(encoded.subarray(0,-1),chainId,NATIVE_BACKEND))
  await assert.rejects(replayResearchBundle(Buffer.concat([encoded,Buffer.from([0])]),chainId,NATIVE_BACKEND))
  const extra=await signTx(signers[1],{...fields,nonce:2})
  await assert.rejects(replayResearchBundle(researchBundleBytes({...bundle,transactions:[...bundle.transactions,{id:extra.id,bytes:extra.bytes}]}),chainId,NATIVE_BACKEND),/unreferenced/)
  const nativeCode=new ContractMessage(genesis.bytecodes.nativeToken).decoded
  const alteredCode=Uint8Array.from(nativeCode.contract);alteredCode[0]^=1
  const changedSource={...genesis,bytecodes:{...genesis.bytecodes,nativeToken:new ContractMessage({...nativeCode,contract:alteredCode}).encode()}}
  await assert.rejects(verifyResearchGenesis(changedSource,chainId,NATIVE_BACKEND),/genesis bytes or full-width links differ/)

  const invalidGenesis={...genesis,addresses:{...addresses,nativeToken:addresses.validators}}
  await assert.rejects(verifyResearchGenesis(invalidGenesis,chainId,NATIVE_BACKEND),/genesis bytes or full-width links differ/)
  report.directConsensusProof={library:true,independentNative:true,actualH2Wallet:h2WalletMode,coldReplay:true,scope:'fixed-roster structural and cryptographic proof only; no execution or BFT state transition'}
  event('Two serialized blocks, full transaction/contract links, proposal/prevote/precommit domains and exact 3-of-4 certificates verified by both backends and a cold second process; mixed IDs, missing/duplicate bodies, wrong ancestry and invalid quorums rejected')
  if(codecMode){
    const {encodePqH2Hash,decodePqH2Hash,verifyPqH2Hash,PQ_H2_PROFILE}=await import('@leofcoin/codec-format-interface/pq-h2-hash')
    assert.equal(PQ_H2_PROFILE,PROFILE)
    const kinds=new Set()
    for(const {kind,raw,id} of codecFrames){
      const encoded=await encodePqH2Hash(kind,raw)
      assert.equal(hex(decodePqH2Hash(kind,encoded)),id.split(':').at(-1))
      assert.equal(await verifyPqH2Hash(kind,encoded,raw),true)
      assert.equal(hex(decodePqH2Hash(kind,encoded)),hex(NATIVE_BACKEND.hash(raw)))
      kinds.add(kind)
    }
    assert.equal(kinds.size,4)
    report.codecFrames=codecFrames.length
    event('Explicit local SHA3-512 codec overlay agrees with both independent backends over '+codecFrames.length+' full research frames of all four kinds')
  }
  if(h2WalletMode){
    assert.deepEqual([...h2Purposes].sort(),['precommit','prevote','producer','proposal','transaction'])
    report.h2WalletSignatures=h2SignatureCount
    report.h2WalletPurposes=[...h2Purposes].sort()
    event('Three actual local H2 research wallet providers signed '+h2SignatureCount+' complete canonical frames across all five purposes; independent native signer and cold graph verification agree; wallet lock/unlock preserved explicit binding')
  }
  report.result=expected
  report.standardVectors=2
  report.signatureScheme='FIPS 204 pure ML-DSA-87 on complete framed canonical preimages (not HashML-DSA)'
  report.contentHash='FIPS 202 SHA3-512 over full typed canonical message bytes plus explicit profile and scope'
  report.status='passed'
}catch(error){report.error=String(error.stack??error);console.error(report.error);process.exitCode=1}
finally{
  for(const s of signers)s.destroy()
  oldIdentity?.destroy();wallet?.destroy()
  if(directory)await rm(directory,{force:true,recursive:true})
}
await mkdir(dirname(output),{recursive:true});await writeFile(output,JSON.stringify(report,null,2)+'\n')
