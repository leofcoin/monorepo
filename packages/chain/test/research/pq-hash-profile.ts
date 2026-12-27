/** Offline research profile only. No production codec, VM, consensus rule,
 * wallet provider, node, network, or existing database is changed. */
import { encodeValue,decodeValue } from '@leofcoin/binary'
import { BlockMessage,ContractMessage,TransactionMessage,ProposalMessage,PrevoteMessage,PrecommitMessage } from '@leofcoin/messages'
import { createPqGenesis } from '@leofcoin/lib/pq-genesis'
import { MAX_TRANSACTION_BYTES,MAX_BLOCK_TRANSACTION_BYTES } from '@leofcoin/lib'
import { PQ_SIGNATURE_BYTES,pqPublicKey } from '@leofcoin/lib/pq'
import { fromBase58,toBase58 } from '@vandeurenglenn/typed-array-utils'
import { sha3_512 } from '@noble/hashes/sha3.js'
import { ml_dsa87 } from '@noble/post-quantum/ml-dsa.js'
import { bytesToHex } from '@noble/hashes/utils.js'

export const PROFILE='leofcoin:research:pq-hash-profile:sha3-512:ml-dsa87-pure:v1'
export const NETWORK='leofcoin:pq-research-h2'
export const VERSION='research-pqh2-v1'
const PREFIX='lfc-pq-research-h2:'
const MAX_BUNDLE=4*1024*1024
const kinds=['contract','chain','transaction','block'] as const
type Kind=typeof kinds[number]
const purposes=['transaction','producer','proposal','prevote','precommit'] as const
type Purpose=typeof purposes[number]
type VotePurpose='proposal'|'prevote'|'precommit'
type Backend={hash:(bytes:Uint8Array)=>Uint8Array;verify:(address:string,signature:Uint8Array,message:Uint8Array,context:Uint8Array)=>boolean}
export const NOBLE_BACKEND:Backend=Object.freeze({
  hash:sha3_512,
  verify:(address,signature,message,context)=>ml_dsa87.verify(signature,message,pqPublicKey(address),{context})
})
const exact=(value:unknown,keys:readonly string[])=>!!value&&typeof value==='object'&&!Array.isArray(value)&&Object.keys(value).length===keys.length&&keys.every(key=>Object.hasOwn(value,key))
const same=(a:Uint8Array,b:Uint8Array)=>a.length===b.length&&a.every((v,i)=>v===b[i])
const check=(condition:unknown,message:string)=>{if(!condition)throw Error(message)}
const canonical=(bytes:unknown,maximum:number=MAX_BLOCK_TRANSACTION_BYTES):Uint8Array=>{
  if(!(bytes instanceof Uint8Array)||!bytes.length||bytes.length>maximum)throw Error('invalid bounded research preimage')
  return Uint8Array.from(bytes)
}
const frame=(value:unknown)=>encodeValue(value,{maxBytes:MAX_BUNDLE})
const unframe=(value:unknown)=>{
  const encoded=canonical(value,MAX_BUNDLE),decoded=decodeValue(encoded,{maxBytes:MAX_BUNDLE})
  check(same(frame(decoded),encoded),'noncanonical research envelope')
  return decoded
}
export function assertResearchId(value:unknown,kind:Kind):string{
  check(kinds.includes(kind),'invalid research ID kind')
  if(typeof value!=='string'||value.length!==PREFIX.length+kind.length+1+128||!value.startsWith(PREFIX+kind+':')||!/^[a-f0-9]{128}$/.test(value.slice(PREFIX.length+kind.length+1)))throw Error('mixed or invalid research '+kind+' ID')
  return value
}
export function contentPreimage(kind:Kind,bytes:Uint8Array,chainId?:string){
  check(kinds.includes(kind),'invalid research content kind')
  const needsScope=kind==='block'||kind==='transaction'
  if(needsScope)assertResearchId(chainId,'chain')
  else check(chainId===undefined,'genesis and contract content must precede chain scope')
  return frame([PROFILE,'content:'+kind,needsScope?chainId:'',canonical(bytes)])
}
export function researchId(kind:Kind,bytes:Uint8Array,chainId?:string,backend:Backend=NOBLE_BACKEND){
  const digest=backend.hash(contentPreimage(kind,bytes,chainId))
  check(digest instanceof Uint8Array&&digest.length===64,'research hash backend must produce 64 bytes')
  return PREFIX+kind+':'+bytesToHex(digest)
}
/** Pure ML-DSA signs the complete framed serialized message, not a 32-byte
 * reduction or an application-defined disguised prehash. Domain and chain
 * context are distinct from the existing v1 provider; no fallback. */
export function signaturePreimage(purpose:Purpose,chainId:string,bytes:Uint8Array,validatorContract?:string){
  check(purposes.includes(purpose),'invalid research signature purpose')
  assertResearchId(chainId,'chain')
  const consensus=purpose==='proposal'||purpose==='prevote'||purpose==='precommit'
  if(consensus)assertResearchId(validatorContract,'contract')
  else check(validatorContract===undefined,'unexpected validator contract scope')
  return frame([PROFILE,'signature:'+purpose,chainId,consensus?validatorContract:'',canonical(bytes)])
}
export function signatureContext(chainId:string){
  assertResearchId(chainId,'chain')
  const context=new TextEncoder().encode('Leofcoin:research:h2:ML-DSA-87:pure:v1:'+chainId)
  check(context.length<=255,'research ML-DSA context too long')
  return context
}
function signatureBytes(text:unknown):Uint8Array{
  if(typeof text!=='string'||!text||text.length>6320)throw Error('invalid research signature')
  const bytes=fromBase58(text)
  check(bytes.length===PQ_SIGNATURE_BYTES&&toBase58(bytes)===text,'noncanonical research signature')
  return bytes
}
function verify(address:string,signature:string,message:Uint8Array,chainId:string,backend:Backend){
  pqPublicKey(address)
  check(backend.verify(address,signatureBytes(signature),message,signatureContext(chainId))===true,'invalid research signature')
}
function decodedCanonical<T extends {encoded:Uint8Array;encode():Uint8Array}>(bytes:unknown,Message:new (bytes:Uint8Array)=>T,maximum?:number):T{
  const snapshot=canonical(bytes,maximum),message=new Message(Uint8Array.from(snapshot))
  check(same(message.encode(),snapshot),'noncanonical research message bytes')
  return message
}
const integer=(n:unknown)=>typeof n==='bigint'&&n>=0n&&n<=0xffffffffffffffffn
const sortedRoster=(members:readonly string[])=>{
  check(Array.isArray(members)&&members.length===4,'explicit four-member research roster required')
  for(let i=0;i<members.length;i++){pqPublicKey(members[i]);check(i===0||members[i-1]<members[i],'unordered or duplicate research roster')}
  return [...members]
}
const genesisNames=['nativeToken','contractFactory','validators','nameService','dexFactory'] as const
type Name=typeof genesisNames[number]
type GenesisInput={creator:string;target:string;initial:string;allocations:Array<{address:string;amount:string}>;committee:string[];dexFactory?:boolean}
type Genesis={profile:string;network:string;version:string;chainId:string;committee:string[];addresses:Record<Name,string>;bytecodes:Record<Name,Uint8Array>}
export async function researchGenesis(input:GenesisInput,backend:Backend=NOBLE_BACKEND):Promise<Genesis>{
  const committee=sortedRoster(input.committee)
  check(committee.includes(input.creator)&&committee.every(address=>input.allocations.some(a=>a.address===address)),'research roster must be funded by explicit synthetic genesis')
  // Reuse reviewed source/template and amount validation from the actual
  // builder, NOT its old addresses, hashes, or chain ID. Rebuild all linked
  // constructor arguments using the new full-width IDs from full bytes.
  const source=await createPqGenesis({creator:input.creator,target:input.target,initial:input.initial,allocations:input.allocations,dexFactory:input.dexFactory})
  const addresses={} as Record<Name,string>,bytecodes={} as Record<Name,Uint8Array>
  const add=(name:Name,params?:unknown[])=>{
    const legacy=new ContractMessage(source.bytecodes[name]!).decoded
    const message=new ContractMessage({...legacy,constructorParameters:params??legacy.constructorParameters})
    const bytes=Uint8Array.from(message.encode());decodedCanonical(bytes,ContractMessage)
    bytecodes[name]=bytes;addresses[name]=researchId('contract',bytes,undefined,backend)
  }
  add('nativeToken')
  const fee=new ContractMessage(source.bytecodes.contractFactory).decoded.constructorParameters[1]
  add('contractFactory',[addresses.nativeToken,fee])
  add('validators',[addresses.nativeToken])
  add('nameService',[addresses.contractFactory,addresses.nativeToken,addresses.validators,fee])
  if(source.bytecodes.dexFactory)add('dexFactory',[])
  const identity=frame([PROFILE,NETWORK,VERSION,committee,genesisNames.filter(name=>Object.hasOwn(addresses,name)).map(name=>[name,addresses[name]])])
  return {profile:PROFILE,network:NETWORK,version:VERSION,chainId:researchId('chain',identity,undefined,backend),committee,addresses,bytecodes}
}
export async function verifyResearchGenesis(bundle:Genesis,expectedChainId:string,backend:Backend=NOBLE_BACKEND){
  assertResearchId(expectedChainId,'chain')
  check(exact(bundle,['profile','network','version','chainId','committee','addresses','bytecodes'])&&bundle.profile===PROFILE&&bundle.network===NETWORK&&bundle.version===VERSION&&bundle.chainId===expectedChainId,'untrusted or mixed research genesis')
  const compiled=decodedCanonical(bundle.bytecodes.nativeToken,ContractMessage).decoded
  const [target,initial,allocations]=compiled.constructorParameters
  const rebuilt=await researchGenesis({creator:compiled.creator,target:String(target),initial:String(initial),allocations,
    committee:bundle.committee,dexFactory:Object.hasOwn(bundle.bytecodes,'dexFactory')},backend)
  check(same(frame(bundle),frame(rebuilt))&&rebuilt.chainId===expectedChainId,'research genesis bytes or full-width links differ')
  return rebuilt
}
function tx(bytes:unknown){
  const m=decodedCanonical(bytes,TransactionMessage,MAX_TRANSACTION_BYTES),d=m.decoded
  pqPublicKey(d.from);assertResearchId(d.to,'contract')
  check(typeof d.method==='string'&&d.method.length>0&&d.method.length<=128&&Number.isSafeInteger(d.timestamp)&&d.timestamp>=0&&Number.isSafeInteger(d.nonce)&&d.nonce!>0,'invalid research transaction fields')
  if(d.dependsOn!==undefined){
    check(Array.isArray(d.dependsOn)&&d.dependsOn.length<=8&&new Set(d.dependsOn).size===d.dependsOn.length,'invalid research dependencies')
    for(const id of d.dependsOn)assertResearchId(id,'transaction')
  }
  if(d.signature!=='')signatureBytes(d.signature)
  return d
}
export function transactionSigningInput(bytes:Uint8Array,chainId:string){
  const d=tx(bytes)
  // Preserve all actual encoded fields, including priority and dependencies.
  return signaturePreimage('transaction',chainId,new TransactionMessage({...d,signature:''}).encode())
}
export function verifyResearchTransaction(bytes:Uint8Array,chainId:string,backend:Backend=NOBLE_BACKEND){
  const d=tx(bytes)
  verify(d.from,d.signature,transactionSigningInput(bytes,chainId),chainId,backend)
  return d
}
function block(bytes:unknown){
  const m=decodedCanonical(bytes,BlockMessage),d=m.decoded
  check(d.protocolVersion===VERSION&&integer(d.index)&&integer(d.reward)&&integer(d.fees)&&Number.isSafeInteger(d.timestamp)&&d.timestamp>=0,'invalid research block profile/header')
  if(d.index===0n)check(d.previousHash==='0x0'&&!d.transactions.length,'invalid research genesis block')
  else assertResearchId(d.previousHash,'block')
  check(Array.isArray(d.transactions)&&d.transactions.length<=8&&new Set(d.transactions).size===d.transactions.length,'invalid research block references')
  for(const id of d.transactions)assertResearchId(id,'transaction')
  const members=d.validators.map(v=>v.address)
  sortedRoster(members);check(members.includes(d.producer)&&d.validators.every(v=>integer(v.reward)),'invalid research block validator header')
  if(d.producerProof!=='')signatureBytes(d.producerProof)
  return d
}
export function producerSigningInput(bytes:Uint8Array,chainId:string){
  const d=block(bytes)
  return signaturePreimage('producer',chainId,new BlockMessage({...d,producerProof:''}).encode())
}
const voteClass={proposal:ProposalMessage,prevote:PrevoteMessage,precommit:PrecommitMessage}
function vote(kind:VotePurpose,bytes:unknown){
  const Message=voteClass[kind];check(Boolean(Message),'invalid research vote type')
  const d=decodedCanonical(bytes,Message).decoded
  if(d.blockHash==='nil')check(kind!=='proposal','nil proposal forbidden')
  else assertResearchId(d.blockHash,'block')
  check(integer(d.index)&&integer(d.round),'invalid research vote coordinates')
  pqPublicKey(d.from)
  if(d.signature!=='')signatureBytes(d.signature)
  return d
}
export function voteSigningInput(kind:VotePurpose,bytes:Uint8Array,chainId:string,validatorsAddress:string){
  const d=vote(kind,bytes),Message=voteClass[kind]
  return signaturePreimage(kind,chainId,new Message({...d,signature:''}).encode(),validatorsAddress)
}
export type FinalityContext={chainId:string;validatorsAddress:string;index:bigint;round:bigint;blockId:string;committee:string[]}
export function researchCertificate(context:FinalityContext,precommits:Uint8Array[]){
  return frame([PROFILE,'finality',context.chainId,context.validatorsAddress,context.index,context.round,context.blockId,precommits])
}
export function verifyResearchCertificate(context:FinalityContext,bytes:Uint8Array,backend:Backend=NOBLE_BACKEND){
  const members=sortedRoster(context.committee)
  assertResearchId(context.chainId,'chain');assertResearchId(context.validatorsAddress,'contract');assertResearchId(context.blockId,'block')
  check(integer(context.index)&&integer(context.round),'invalid expected research finality coordinates')
  const cert=unframe(bytes)
  if(!Array.isArray(cert)||cert.length!==8||cert[0]!==PROFILE||cert[1]!=='finality'||cert[2]!==context.chainId||cert[3]!==context.validatorsAddress||
    cert[4]!==context.index||cert[5]!==context.round||cert[6]!==context.blockId||!Array.isArray(cert[7])||cert[7].length!==3)throw Error('invalid research finality scope or quorum')
  let previous=''
  for(const body of cert[7]){
    const v=vote('precommit',body)
    check(v.index===context.index&&v.round===context.round&&v.blockHash===context.blockId&&members.includes(v.from)&&v.from>previous,'invalid research precommit coordinates or membership')
    verify(v.from,v.signature,voteSigningInput('precommit',body,context.chainId,context.validatorsAddress),context.chainId,backend);previous=v.from
  }
  return true
}
export type ResearchBundle={profile:string;genesis:Genesis;transactions:{id:string;bytes:Uint8Array}[];blocks:{id:string;bytes:Uint8Array;round:bigint;certificate:Uint8Array}[]}
export const researchBundleBytes=(bundle:ResearchBundle)=>frame(bundle)
/** Verify a small linked canonical byte graph against an independently pinned
 * genesis ID. This is NOT BFT agreement, VM execution, state sync or custody. */
export async function replayResearchBundle(bytes:Uint8Array,expectedChainId:string,backend:Backend=NOBLE_BACKEND){
  const bundle=unframe(bytes) as ResearchBundle
  check(exact(bundle,['profile','genesis','transactions','blocks'])&&bundle.profile===PROFILE,'mixed research bundle')
  const genesis=await verifyResearchGenesis(bundle.genesis,expectedChainId,backend)
  check(Array.isArray(bundle.transactions)&&bundle.transactions.length<=8&&Array.isArray(bundle.blocks)&&bundle.blocks.length>=1&&bundle.blocks.length<=4,'research graph size outside bound')
  const bodies=new Map<string,Uint8Array>(),used=new Set<string>()
  for(const record of bundle.transactions){
    check(exact(record,['id','bytes']),'invalid research transaction record')
    assertResearchId(record.id,'transaction')
    check(!bodies.has(record.id)&&record.id===researchId('transaction',canonical(record.bytes,MAX_TRANSACTION_BYTES),genesis.chainId,backend),'duplicate or mismatched research transaction ID')
    bodies.set(record.id,record.bytes)
  }
  let previous='0x0',index=0n
  for(const record of bundle.blocks){
    check(exact(record,['id','bytes','round','certificate']),'invalid research block record')
    assertResearchId(record.id,'block')
    const d=block(record.bytes)
    check(record.id===researchId('block',record.bytes,genesis.chainId,backend)&&d.previousHash===previous&&d.index===index&&
      JSON.stringify(d.validators.map(v=>v.address))===JSON.stringify(genesis.committee),'research block content, ancestry or fixed roster mismatch')
    verify(d.producer,d.producerProof,producerSigningInput(record.bytes,genesis.chainId),genesis.chainId,backend)
    for(const id of d.transactions){
      const body=bodies.get(id)
      if(!body||used.has(id))throw Error('missing or duplicate research transaction body')
      const tx=verifyResearchTransaction(body,genesis.chainId,backend)
      check(Object.values(genesis.addresses).includes(tx.to)&&(tx.dependsOn??[]).every(dep=>used.has(dep)),'foreign contract or missing prior research dependency')
      used.add(id)
    }
    verifyResearchCertificate({chainId:genesis.chainId,validatorsAddress:genesis.addresses.validators,index,round:record.round,blockId:record.id,committee:genesis.committee},record.certificate,backend)
    previous=record.id;index++
  }
  check(used.size===bodies.size,'unreferenced research transaction body')
  return {profile:PROFILE,chainId:genesis.chainId,tip:previous,blocks:Number(index),transactions:used.size}
}
