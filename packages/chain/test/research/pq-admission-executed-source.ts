/** Private test-only authorization evidence. No public admission policy, no VM
 * activation, no autonomous registry refresh. The bootstrap roster is explicit.
 * A public signed lease alone does NOT prove consent to bind a wallet account.
 * Verify a separate, domain-bound routing signature and the wallet-signed
 * marker in actual locally executed finality history. */
import { createHash, createPublicKey, sign, verify, type KeyObject } from 'node:crypto'
import { BlockMessage, ContractMessage, TransactionMessage } from '@leofcoin/messages'
import { createContractMessage, createTransactionHash, MAX_BLOCK_TRANSACTION_BYTES, MAX_BLOCK_TRANSACTIONS, MAX_TRANSACTION_BYTES } from '@leofcoin/lib'
import { PQ_NETWORK, pqPublicKey } from '@leofcoin/lib/pq'
import { verifyIdentityDigest } from '@leofcoin/lib/identity-signature'
import { validatePqGenesis, type PqGenesis } from '@leofcoin/lib/pq-genesis'
import { PqDiscoveryDirectory, pqDiscoveryIdentity } from '@netpeer/swarm/pq-discovery'
import { CHAIN_APP_ID, PQ_FINALITY_PROTOCOL_VERSION } from '../../src/constants.ts'
import { finalityKey, decodeVerifiedPqFinality, MAX_PQ_FINALITY_BYTES } from '../../src/consensus/pq-finality-certificate.ts'
import { readCheckpoint, recoveryHistory } from '../../exports/state-checkpoint.js'
import type Storage from '@leofcoin/storage'

const code = `return class TestOnlyAdmissionRegistry {
  #owner; #members; #entries;
  constructor(owner,members,state){
    this.#owner=owner;this.#members=[...members];this.#entries=state?state.entries:[];
    if(!Array.isArray(this.#entries)||this.#entries.length>8)throw Error('invalid test registry state');
  }
  get creator(){return this.#owner;}
  get state(){return {entries:this.#entries.map(entry=>[...entry])};}
  registerRoute(route,commitment){
    if(!this.#members.includes(msg.sender)||this.#entries.some(e=>e[1]===msg.sender||e[2]===route))throw Error('test registry account or route not eligible');
    if(typeof route!=='string'||!/^pq-peer-[A-Za-z0-9_-]{86}$/.test(route)||typeof commitment!=='string'||!/^[0-9a-f]{128}$/.test(commitment))throw Error('invalid test binding');
    this.#entries.push(['register',msg.sender,route,commitment]);
  }
  revokeRoute(route){
    if(!this.#entries.some(e=>e[0]==='register'&&e[1]===msg.sender&&e[2]===route)||this.#entries.some(e=>e[0]==='revoke'&&e[2]===route))throw Error('test route not active or not owned');
    this.#entries.push(['revoke',msg.sender,route]);
  }
}`
type Scope={network:string;protocolVersion:string;chainId:string}
type Binding={token:string;proof:string}
type Tip={index:number|bigint;hash:string}
type Chain={ready:Promise<boolean>;lastBlock:Tip|Promise<Tip>;validateTransactionSignature(message:TransactionMessage):Promise<void>;staticCall(contract:string,method:string,params:unknown[]):Promise<unknown>}
type Stores={block:Storage;transaction:Storage;chain:Storage;state:Storage;contract:Storage}
const sha=(str:string)=>createHash('sha512').update(str,'utf8').digest('hex')
const equalBytes=(a:Uint8Array,b:Uint8Array)=>a.length===b.length&&a.every((v,i)=>v===b[i])
const sameTip=(a:Tip,b:Tip)=>String(a.index)===String(b.index)&&a.hash===b.hash
const asText=(x:Uint8Array|string)=>typeof x==='string'?x:new TextDecoder('utf-8',{fatal:true}).decode(x)
const routePattern=/^pq-peer-[A-Za-z0-9_-]{86}(?![\s\S])/
function canonicalRoster(accounts:readonly string[]){
  if(accounts.length!==4||new Set(accounts).size!==4)throw Error('explicit four-wallet research roster required')
  for(const a of accounts)pqPublicKey(a)
  return [...accounts].sort()
}
export async function researchAdmissionContract(creator:string,accounts:readonly string[]){
  pqPublicKey(creator);const roster=canonicalRoster(accounts)
  if(!roster.includes(creator))throw Error('missing research creator')
  return createContractMessage(creator,new TextEncoder().encode(code),[creator,roster])
}
function bindingInput(scope:Scope,account:string,route:string,token:string){
  pqPublicKey(account)
  if(!routePattern.test(route)||typeof token!=='string'||token.length>65536)throw Error('invalid bounded binding')
  return Buffer.from(JSON.stringify(['leofcoin:research-admission-binding:v1',scope.network,scope.protocolVersion,scope.chainId,account,route,sha(token)]),'utf8')
}
export function signResearchAdmissionBinding(scope:Scope,account:string,token:string,privateKey:KeyObject):Binding{
  if(privateKey.type!=='private'||privateKey.asymmetricKeyType!=='ml-dsa-87')throw Error('research routing private ML-DSA-87 key required')
  const route=pqDiscoveryIdentity(privateKey).peerId
  return {token,proof:sign(null,bindingInput(scope,account,route,token),privateKey).toString('base64url')}
}
export function researchBindingCommitment(binding:Binding){
  if(!binding||Object.keys(binding).length!==2||typeof binding.token!=='string'||binding.token.length>65536||typeof binding.proof!=='string'||binding.proof.length!==6170)throw Error('invalid research binding evidence')
  return sha(JSON.stringify(['leofcoin:research-admission-evidence:v1',binding.token,binding.proof]))
}
/** Reuse the existing canonical signed-lease verifier at the timestamp of
 * the actual finalized registration; no wall-clock historical replay rule.
 * The transient store is ONLY used by the verifier, not for transport. */
export async function verifyResearchAdmissionBinding(scope:Scope,account:string,route:string,binding:Binding,blockSeconds:number){
  researchBindingCommitment(binding)
  const proof=Buffer.from(binding.proof,'base64url')
  if(proof.length!==4627||proof.toString('base64url')!==binding.proof)throw Error('noncanonical research routing proof')
  const directory=new PqDiscoveryDirectory(scope,{
    read:async()=>undefined,compareAndSet:async(_scope,_peer,previous)=>previous===undefined
  },{isTrustedPeer:(_,id)=>id===route,authorizeEndpoint:(_,id,end)=>id===route&&end.host==='127.0.0.1'&&end.servername==='localhost'},()=>blockSeconds)
  const record=await directory.admit(binding.token)
  if(record.kind!=='lease'||record.peerId!==route)throw Error('research registration requires matching signed lease')
  const key=createPublicKey({key:record.identity as any,format:'jwk'})
  if(key.asymmetricKeyType!=='ml-dsa-87'||!verify(null,bindingInput(scope,account,route,binding.token),key,proof))throw Error('routing proof does not authorize this wallet binding')
  return {route,account,endpoint:record.lease.endpoint}
}
function committee(block:BlockMessage){
  const members=block.decoded.validators.map(v=>v.address)
  if(!members.length||members.length>128||members.some((v,i)=>{pqPublicKey(v);return i>0&&members[i-1]>=v}))throw Error('noncanonical executed header membership')
  return members
}
/** Read-only, bounded actual executed evidence. Certificates alone cannot
 * prove execution. Match exact contract bytes, canonical signed transactions,
 * state and durable checkpoint against the actual running fixture. */
export async function replayResearchAdmission(chain:Chain,stores:Stores,genesisInput:PqGenesis,accounts:readonly string[],sidecars:Record<string,Binding>){
  if(await chain.ready!==true)throw Error('executed admission chain not ready')
  if(!sidecars||Array.isArray(sidecars)||Object.keys(sidecars).length>4)throw Error('bounded research sidecars required')
  const genesis=await validatePqGenesis(genesisInput),creator=new ContractMessage(genesis.bytecodes.validators).decoded.creator
  const scope={network:`${CHAIN_APP_ID}:pq`,protocolVersion:PQ_FINALITY_PROTOCOL_VERSION,chainId:genesis.chainId}
  const roster=canonicalRoster(accounts),contract=await researchAdmissionContract(creator,roster),address=await contract.hash()
  const expected={...await chain.lastBlock}
  if(!Number.isSafeInteger(Number(expected.index))||Number(expected.index)<0||Number(expected.index)>=4096)throw Error('executed admission tip outside bound')
  let total=0
  const read=async(store:Storage,key:string,max:number)=>{
    const bytes=await store.get(key)
    if(!(bytes instanceof Uint8Array)||!bytes.length)throw Error('executed admission content unavailable')
    if(bytes.length>max||(total+=bytes.length)>64*1024*1024)throw Error('executed admission evidence exceeds bound')
    return Uint8Array.from(bytes)
  }
  const checkpoint=async()=>{
    if(await stores.chain.has('recoveryTarget'))throw Error('executed admission chain recovering')
    const saved=await readCheckpoint(stores.state,genesis.chainId,Object.values(genesis.addresses))
    if(!saved||!sameTip(saved.snapshot.lastBlock,expected)||asText(await stores.chain.get('lastBlock'))!==expected.hash||!sameTip(await chain.lastBlock,expected))throw Error('executed admission checkpoint and tip differ')
    return saved
  }
  const saved=await checkpoint(),byHash=new Map<string,Uint8Array>()
  const ancestry=await recoveryHistory(expected.hash,async (hash:string)=>{
    if(byHash.size>=4096)throw Error('executed admission history exceeds bound')
    const bytes=await read(stores.block,hash,MAX_BLOCK_TRANSACTION_BYTES);byHash.set(hash,bytes);return bytes
  })
  if(ancestry.length!==Number(expected.index)+1)throw Error('executed admission ancestry length mismatch')
  const actualContract=await read(stores.contract,address,MAX_BLOCK_TRANSACTION_BYTES)
  if(!equalBytes(actualContract,contract.encoded)||await new ContractMessage(actualContract).hash()!==address)throw Error('executed admission contract bytes mismatch')
  const seen=new Set<string>(),used=new Set<string>(),registered=new Map<string,string>(),active=new Map<string,Awaited<ReturnType<typeof verifyResearchAdmissionBinding>>>(),entries:string[][]=[]
  let parent:BlockMessage|undefined,anchor:string|undefined
  for(const entry of ancestry){
    const blockBytes=byHash.get(entry.hash)!,block=new BlockMessage(blockBytes),b=block.decoded,index=String(b.index)
    if(!equalBytes(block.encoded,blockBytes)||b.protocolVersion!==PQ_FINALITY_PROTOCOL_VERSION||!committee(block).includes(b.producer)||!Number.isSafeInteger(Number(b.timestamp)))throw Error('invalid executed admission block header')
    const unsigned=await new BlockMessage({...b,producerProof:''}).hash()
    if(!await verifyIdentityDigest(b.producer,b.producerProof,await createTransactionHash({from:b.producer,to:genesis.addresses.validators,method:'produceBlock',params:[unsigned],timestamp:Number(b.timestamp)}),PQ_NETWORK,genesis.chainId))throw Error('invalid executed admission producer proof')
    await decodeVerifiedPqFinality({chainId:genesis.chainId,validatorsAddress:genesis.addresses.validators,index,blockHash:entry.hash,committee:parent?committee(parent):[creator]},await read(stores.chain,finalityKey(entry.hash),MAX_PQ_FINALITY_BYTES))
    if(!Array.isArray(b.transactions)||b.transactions.length>MAX_BLOCK_TRANSACTIONS)throw Error('invalid executed admission transaction list')
    let txBytes=0
    for(const hash of b.transactions){
      if(seen.has(hash))throw Error('duplicate executed admission transaction')
      seen.add(hash)
      const bytes=await read(stores.transaction,hash,MAX_TRANSACTION_BYTES),message=new TransactionMessage(bytes),tx=message.decoded
      if((txBytes+=bytes.length)>MAX_BLOCK_TRANSACTION_BYTES||!equalBytes(message.encoded,bytes)||await message.hash()!==hash)throw Error('executed admission transaction bytes mismatch')
      await chain.validateTransactionSignature(message)
      if(tx.to===genesis.addresses.contractFactory&&tx.method==='registerContract'&&tx.params?.[0]===address){
        if(anchor!==undefined||tx.from!==creator||tx.params.length!==1)throw Error('ambiguous executed admission deployment')
        anchor=index
      }
      if(tx.to!==address||!['registerRoute','revokeRoute'].includes(tx.method))continue
      if(anchor===undefined||BigInt(anchor)>=BigInt(index)||!roster.includes(tx.from)||!Array.isArray(tx.params)||typeof tx.params[0]!=='string'||!routePattern.test(tx.params[0]))throw Error('invalid executed admission marker')
      const route=tx.params[0]
      if(tx.method==='registerRoute'){
        if(tx.params.length!==2||registered.has(route)||[...registered.values()].includes(tx.from)||!Object.hasOwn(sidecars,hash))throw Error('duplicate or missing executed admission binding')
        const binding=sidecars[hash]
        if(researchBindingCommitment(binding)!==tx.params[1])throw Error('executed admission commitment mismatch')
        const verified=await verifyResearchAdmissionBinding(scope,tx.from,route,binding,Math.floor(Number(b.timestamp)/1000))
        registered.set(route,tx.from);active.set(route,verified);used.add(hash);entries.push(['register',tx.from,route,tx.params[1]])
      }else{
        if(tx.params.length!==1||registered.get(route)!==tx.from||!active.delete(route))throw Error('unauthorized or duplicate executed admission revocation')
        entries.push(['revoke',tx.from,route])
      }
    }
    parent=block
  }
  if(anchor===undefined||Object.keys(sidecars).some(hash=>!used.has(hash)))throw Error('admission evidence lacks executed marker or deployment')
  const state=await chain.staticCall(address,'state',[]),savedState=saved.snapshot.states[address]
  if(JSON.stringify(state)!==JSON.stringify({entries})||JSON.stringify(savedState)!==JSON.stringify(state))throw Error('executed admission state differs from verified canonical markers')
  if(saved.generation!==(await checkpoint()).generation)throw Error('executed admission checkpoint changed')
  return {tip:{index:Number(expected.index),hash:expected.hash},address,entries,active:[...active.values()].sort((a,b)=>a.route<b.route?-1:a.route>b.route?1:0)}
}
