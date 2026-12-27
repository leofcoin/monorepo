import test from 'node:test'
import assert from 'node:assert/strict'
import {createHash} from 'node:crypto'
import {encodeValue,decodeValue} from '@leofcoin/binary'
import {ContractMessage} from '@leofcoin/messages'
import {ml_dsa87} from '@noble/post-quantum/ml-dsa.js'
import {pqAddress} from '@leofcoin/lib/pq'
import {createPqGenesis,validatePqGenesis} from '@leofcoin/lib/pq-genesis'
import {createChainIdentity,assertChainId} from '@leofcoin/lib/chain-identity'
import nodeConfig from '@leofcoin/lib/node-config'
import {PQ_H2_PROFILE,PQ_H2_NETWORK,PQ_H2_VERSION,assertPqH2Id,createPqH2ContentPreimage,pqH2ContentId}
  from '@leofcoin/lib/pq-h2-profile'
import {createPqH2Genesis,encodePqH2Genesis,validatePqH2Genesis,assertPinnedPqH2Genesis,pqH2GenesisContractBytes,pqH2GenesisManifest}
  from '@leofcoin/lib/pq-h2-genesis'

const accounts=Array.from({length:5},(_,i)=>{
  const seed=new Uint8Array(32).fill(i+1), keys=ml_dsa87.keygen(seed)
  try{return pqAddress(keys.publicKey)}finally{seed.fill(0);keys.secretKey.fill(0)}
})
const committee=accounts.slice(0,4).sort()
const input={creator:committee[0],target:'1000',initial:'1000',committee,allocations:committee.map(address=>({address,amount:'250'}))}
const hex=bytes=>Buffer.from(bytes).toString('hex')
const nativeId=(kind,bytes,scope='')=>'lfc-pq-research-h2:'+kind+':'+createHash('sha3-512').update(encodeValue([PQ_H2_PROFILE,'content:'+kind,scope,bytes])).digest('hex')

test('direct H2 builder derives all five links from complete bundled messages without old hash or old chain identity',()=>{
  const descriptor=Object.getOwnPropertyDescriptor(ContractMessage.prototype,'hash')
  Object.defineProperty(ContractMessage.prototype,'hash',{value(){throw Error('old hash must not be used')},configurable:true})
  let genesis
  try{genesis=createPqH2Genesis(input)}finally{
    if(descriptor)Object.defineProperty(ContractMessage.prototype,'hash',descriptor);else delete ContractMessage.prototype.hash
  }
  assert.equal(genesis.profile,PQ_H2_PROFILE);assert.equal(genesis.network,PQ_H2_NETWORK);assert.equal(genesis.version,PQ_H2_VERSION)
  const names=['nativeToken','contractFactory','validators','nameService','dexFactory']
  assert.deepEqual(Object.keys(genesis.addresses),names)
  const decoded={}
  for(const name of names){
    const bytes=pqH2GenesisContractBytes(genesis,name)
    assert.equal(hex(bytes),genesis.bytecodes[name])
    assert.equal(genesis.addresses[name],nativeId('contract',bytes))
    decoded[name]=new ContractMessage(bytes).decoded
  }
  assert.deepEqual(decoded.nativeToken.constructorParameters,[input.target,input.initial,input.allocations])
  assert.deepEqual(decoded.contractFactory.constructorParameters,[genesis.addresses.nativeToken,(1000n*10n**18n).toString()])
  assert.deepEqual(decoded.validators.constructorParameters,[genesis.addresses.nativeToken])
  assert.deepEqual(decoded.nameService.constructorParameters,[genesis.addresses.contractFactory,genesis.addresses.nativeToken,genesis.addresses.validators,(1000n*10n**18n).toString()])
  assert.deepEqual(decoded.dexFactory.constructorParameters,[])
  const manifest=encodeValue([PQ_H2_PROFILE,PQ_H2_NETWORK,PQ_H2_VERSION,committee,names.map(name=>[name,genesis.addresses[name]])])
  assert.deepEqual(pqH2GenesisManifest(genesis),manifest)
  assert.equal(genesis.chainId,nativeId('chain',manifest))
  assert.throws(()=>assertChainId(genesis.chainId),/Invalid chain ID/)
  assert.throws(()=>assertPinnedPqH2Genesis(genesis),/pinned/)
})
test('locally rebuilt pinned genesis is immutable, deterministic and not caller-forgeable',()=>{
  const a=createPqH2Genesis(input), b=createPqH2Genesis({...input,allocations:[...input.allocations].reverse()})
  assert.deepEqual(a,b);assert.deepEqual(encodePqH2Genesis(a),encodePqH2Genesis(b))
  const encoded=encodePqH2Genesis(a), validated=validatePqH2Genesis(encoded,a.chainId)
  assert.deepEqual(validated,a);assert.doesNotThrow(()=>assertPinnedPqH2Genesis(validated))
  assert.throws(()=>assertPinnedPqH2Genesis({...validated}),/pinned/)
  assert.throws(()=>encodePqH2Genesis({...validated}),/locally/)
  for(const action of [()=>{validated.chainId='bad'},()=>{validated.committee[0]='bad'},()=>{validated.addresses.nativeToken='bad'},()=>{validated.bytecodes.nativeToken='bad'}])assert.throws(action)
  const bytes=pqH2GenesisContractBytes(validated,'nativeToken');bytes.fill(0);encoded.fill(0)
  assert.deepEqual(encodePqH2Genesis(validated),encodePqH2Genesis(a))
  assert.doesNotThrow(()=>assertPinnedPqH2Genesis(validated))
  const withoutDex=createPqH2Genesis({...input,dexFactory:false})
  assert.notEqual(withoutDex.chainId,a.chainId)
  assert(!Object.hasOwn(withoutDex.addresses,'dexFactory'));assert(!Object.hasOwn(withoutDex.bytecodes,'dexFactory'))
  assert.throws(()=>pqH2GenesisContractBytes(withoutDex,'dexFactory'))
  assert.doesNotThrow(()=>assertPinnedPqH2Genesis(validatePqH2Genesis(encodePqH2Genesis(withoutDex),withoutDex.chainId)))
})
test('H2 genesis rejects untrusted expected identity, tampered sources/links, mixed profile and malformed canonical bytes',async()=>{
  const a=createPqH2Genesis(input), bytes=encodePqH2Genesis(a), wire=decodeValue(bytes)
  const b=createPqH2Genesis({...input,target:'1001'})
  assert.notEqual(b.chainId,a.chainId)
  assert.throws(()=>validatePqH2Genesis(bytes,b.chainId),/identity/)
  assert.throws(()=>validatePqH2Genesis(bytes,a.chainId+'\n'),/ID/)
  const old=await createPqGenesis(input)
  await assert.rejects(validatePqGenesis(wire),/Invalid PQ genesis/)
  assert.throws(()=>validatePqH2Genesis(encodeValue(old),a.chainId),/fields|identity/)
  const native=new ContractMessage(wire.bytecodes.nativeToken).decoded, badCode=Uint8Array.from(native.contract)
  badCode[0]^=1
  const swap=new ContractMessage({...native,contract:badCode}).encode()
  const wrongAllocation=new ContractMessage({...native,constructorParameters:[1000,'1000',input.allocations]}).encode()
  // Even a self-consistent alternate source and its recomputed independent
  // typed links/manifest are not an approved bundled genesis.
  const forgedCodes={...wire.bytecodes,nativeToken:swap}, forgedAddresses={...wire.addresses,nativeToken:nativeId('contract',swap)}
  for(const [name,params] of [
    ['contractFactory',[forgedAddresses.nativeToken,(1000n*10n**18n).toString()]],
    ['validators',[forgedAddresses.nativeToken]]
  ]){
    const original=new ContractMessage(wire.bytecodes[name]).decoded
    forgedCodes[name]=new ContractMessage({...original,constructorParameters:params}).encode()
    forgedAddresses[name]=nativeId('contract',forgedCodes[name])
  }
  forgedCodes.nameService=new ContractMessage({...new ContractMessage(wire.bytecodes.nameService).decoded,
    constructorParameters:[forgedAddresses.contractFactory,forgedAddresses.nativeToken,forgedAddresses.validators,(1000n*10n**18n).toString()]}).encode()
  forgedAddresses.nameService=nativeId('contract',forgedCodes.nameService)
  const forgedChain=nativeId('chain',encodeValue([PQ_H2_PROFILE,PQ_H2_NETWORK,PQ_H2_VERSION,committee,
    ['nativeToken','contractFactory','validators','nameService','dexFactory'].map(name=>[name,forgedAddresses[name]])]))
  assert.throws(()=>validatePqH2Genesis(encodeValue({...wire,chainId:forgedChain,addresses:forgedAddresses,bytecodes:forgedCodes}),forgedChain),/source bytes or full-width links differ/)
  for(const candidate of [
    {...wire,profile:'old'},{...wire,network:'leofcoin:pq'},{...wire,version:'wrong'},
    {...wire,chainId:b.chainId},{...wire,committee:[...committee].reverse()},
    {...wire,addresses:{...wire.addresses,nativeToken:wire.addresses.validators}},
    {...wire,addresses:{...wire.addresses,nativeToken:old.addresses.nativeToken}},
    {...wire,bytecodes:{...wire.bytecodes,nativeToken:swap}},
    {...wire,bytecodes:{...wire.bytecodes,nativeToken:wrongAllocation}},
    {...wire,bytecodes:{...wire.bytecodes,nameService:wire.bytecodes.validators}},
    {...wire,addresses:{...wire.addresses,extra:wire.addresses.nativeToken}},
    {...wire,bytecodes:{...wire.bytecodes,nativeToken:new Uint8Array(1024*1024+1)}},
    {...wire,bytecodes:{...wire.bytecodes,dexFactory:undefined}},
    {...wire,unexpected:true}
  ])assert.throws(()=>validatePqH2Genesis(encodeValue(candidate),a.chainId))
  for(const malformed of [bytes.subarray(0,-1),Buffer.concat([bytes,Buffer.of(0)]),new Uint8Array(4*1024*1024+1),Buffer.alloc(64),bytes.toString()])
    assert.throws(()=>validatePqH2Genesis(malformed,a.chainId))
})
test('strict H2 public genesis plan rejects noncanonical amounts, arrays, unfunded/duplicate committees and oversized ranges',()=>{
  const max=(1n<<256n).toString()
  const accessor={...input};Object.defineProperty(accessor,'target',{enumerable:true,get(){throw Error('getter must not run')}})
  const holes=[...committee];delete holes[1]
  const extra=[...committee];extra.extra=true
  for(const bad of [
    {...input,target:'01'},{...input,target:'1000\n'},{...input,target:max},{...input,target:1000},
    {...input,initial:'1001'},{...input,initial:'0'}, {...input,creator:accounts[4]},
    {...input,dexFactory:'false'},{...input,dexFactory:undefined},{...input,extra:1},
    {...input,allocations:[]},{...input,allocations:[...input.allocations,input.allocations[0]]},
    {...input,allocations:input.allocations.map((a,i)=>i===0?{...a,amount:'249'}:a)},
    {...input,allocations:input.allocations.map((a,i)=>i===0?{...a,amount:'251'}:a)},
    {...input,committee:[...committee].reverse()},{...input,committee:[committee[0],...committee.slice(0,3)]},
    {...input,committee:[...committee.slice(0,3),accounts[4]].sort()},
    {...input,committee:holes},{...input,committee:extra},accessor
  ])assert.throws(()=>createPqH2Genesis(bad))
})
test('H2 profile content domains are distinct and full width with strict scope',()=>{
  const a=createPqH2Genesis(input), raw=pqH2GenesisContractBytes(a,'nativeToken')
  assert.equal(pqH2ContentId('contract',raw),nativeId('contract',raw))
  const block=pqH2ContentId('block',raw,a.chainId), tx=pqH2ContentId('transaction',raw,a.chainId)
  assert.notEqual(block,tx);assert.equal(block,nativeId('block',raw,a.chainId))
  assert.notEqual(pqH2ContentId('block',raw,createPqH2Genesis({...input,target:'1001'}).chainId),block)
  assert.equal(assertPqH2Id(tx,'transaction'),tx)
  assert.throws(()=>assertPqH2Id(tx,'block'))
  assert.throws(()=>createPqH2ContentPreimage('block',raw))
  assert.throws(()=>createPqH2ContentPreimage('contract',raw,a.chainId))
  assert.throws(()=>createPqH2ContentPreimage('contract',new Uint8Array(1024*1024+1)))
})
test('old chain identity and direct store config fail closed for inactive H2 network or embedded H2 genesis',async t=>{
  const a=createPqH2Genesis(input), old=await createPqGenesis(input)
  await assert.rejects(createChainIdentity(PQ_H2_NETWORK,old.addresses),/H2 research runtime is not activated/)
  const previous=Object.getOwnPropertyDescriptor(globalThis,'peernet')
  let operations=0
  globalThis.peernet={addProto(){operations++;throw Error('must not reach protocols')},addStore(){operations++;throw Error('must not reach stores')}}
  t.after(()=>previous?Object.defineProperty(globalThis,'peernet',previous):delete globalThis.peernet)
  for(const options of [{network:PQ_H2_NETWORK},{network:'leofcoin:peach',networkVersion:'pq-research-h2'},{network:'leofcoin:peach',genesis:a}])
    await assert.rejects(nodeConfig(options),/H2 research runtime is not activated/)
  assert.equal(operations,0)
})
