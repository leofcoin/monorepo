/** Test-only bridge to actual locally executed, checkpointed private PQ chain
 * history. This does not install a beacon in the VM or implement production
 * consensus/dealer approval. The deployed test contract records commitments
 * only; the independently verified research observer checks their full sidecars.
 * No test-only contract or observer may be used for funds or mainnet. */
import { BlockMessage, ContractMessage, TransactionMessage } from '@leofcoin/messages'
import { createContractMessage, createTransactionHash, MAX_BLOCK_TRANSACTION_BYTES, MAX_BLOCK_TRANSACTIONS, MAX_TRANSACTION_BYTES } from '@leofcoin/lib'
import { PQ_NETWORK, pqPublicKey } from '@leofcoin/lib/pq'
import { verifyIdentityDigest } from '@leofcoin/lib/identity-signature'
import { type PqGenesis, validatePqGenesis } from '@leofcoin/lib/pq-genesis'
import { PQ_FINALITY_PROTOCOL_VERSION } from '../../src/constants.ts'
import { finalityKey, decodeVerifiedPqFinality, MAX_PQ_FINALITY_BYTES } from '../../src/consensus/pq-finality-certificate.ts'
import { readCheckpoint, recoveryHistory } from '../../exports/state-checkpoint.js'
import type Storage from '@leofcoin/storage'
import {
  EXECUTED_RESEARCH_SELECT, EXECUTED_RESEARCH_RELEASE, replayResearchBeaconState, researchPriorExecutionSeed,
  type CanonicalResearchBlock, type ResearchBeaconSession, type ResearchEvidence
} from './pq-beacon-state.ts'

const code=`return class TestOnlyBeaconCommitmentSink {
  #owner; #entries;
  constructor(owner, state) {
    this.#owner=owner;
    this.#entries=state?state.entries:[];
    if(!Array.isArray(this.#entries)||this.#entries.length>2)throw new Error('invalid test commitment state');
  }
  get creator(){return this.#owner;}
  get state(){return {entries:this.#entries.map(entry=>[...entry])};}
  #commit(kind,commitment){
    if(msg.sender!==this.#owner)throw new Error('test commitment owner required');
    if(typeof commitment!=='string'||commitment.length!==128||!/^[0-9a-f]+$/.test(commitment))throw new Error('invalid test commitment');
    if((kind==='select'&&this.#entries.length!==0)||(kind==='release'&&this.#entries.length!==1))throw new Error('test commitment order');
    this.#entries.push([kind,commitment]);
  }
  commitSelection(commitment){this.#commit('select',commitment);}
  commitRelease(commitment){this.#commit('release',commitment);}
}`
export async function researchCommitmentContract(creator:string){
  pqPublicKey(creator)
  return createContractMessage(creator,new TextEncoder().encode(code),[creator])
}

type Tip={index:number|bigint;hash:string}
type ExecutedChain={
  ready:Promise<boolean>
  lastBlock:Tip|Promise<Tip>
  validateTransactionSignature(message:TransactionMessage):Promise<void>
  staticCall(contract:string,method:string,params:unknown[]):Promise<unknown>
}
type Stores={block:Storage;transaction:Storage;chain:Storage;state:Storage;contract:Storage}
const same=(a:Uint8Array,b:Uint8Array)=>a.length===b.length&&a.every((x,i)=>x===b[i])
const text=(bytes:Uint8Array|string)=>typeof bytes==='string'?bytes:new TextDecoder('utf-8',{fatal:true}).decode(bytes)
const LIMIT=64*1024*1024
const committee=(block:BlockMessage)=>{
  const members=block.decoded.validators.map(v=>v.address)
  if(!members.length||members.length>128||members.some((v,i)=>{pqPublicKey(v);return i>0&&members[i-1]>=v}))throw Error('noncanonical executed header membership')
  return members
}
const matchingTip=(a:Tip,b:Tip)=>String(a.index)===String(b.index)&&a.hash===b.hash

/** Pin the actual chain-ready machine tip and matching durable executed
 * checkpoint. Reverify complete ancestry, canonical bytes, all transaction
 * signatures and actual stored quorum/producer evidence, deriving vote
 * eligibility from the parent (genesis from validated genesis creator).
 * Execution/state comes from the independently running fixture, not from
 * a network announcement or a sidecar. A certificate alone cannot prove VM
 * execution or Byzantine agreement. The bounded research reader takes no
 * writes, sends, synthetic blocks, or fallback content providers. */
export async function replayExecutedResearchBeacon(chain:ExecutedChain,stores:Stores,genesisInput:PqGenesis,
  session:ResearchBeaconSession,sidecars:Record<string,ResearchEvidence>){
  if(await chain.ready!==true)throw Error('executed chain is not ready')
  const genesis=await validatePqGenesis(genesisInput),creator=new ContractMessage(genesis.bytecodes.validators).decoded.creator
  const contract=await researchCommitmentContract(creator),address=await contract.hash()
  if(session.chainId!==genesis.chainId||session.validatorsAddress!==genesis.addresses.validators||session.commitmentContract!==address)
    throw Error('research session does not match exact executed commitment contract')
  const expected={...await chain.lastBlock}
  if(!Number.isSafeInteger(Number(expected.index))||Number(expected.index)<0||Number(expected.index)>=4096)throw Error('executed research tip outside bound')
  let total=0
  const read=async(store:Storage,key:string,max:number)=>{
    const bytes=await store.get(key)
    if(!(bytes instanceof Uint8Array)||!bytes.length)throw Error('executed research content unavailable')
    if(bytes.length>max||(total+=bytes.length)>LIMIT)throw Error('executed research content exceeds bound')
    return Uint8Array.from(bytes)
  }
  const checkpoint=async()=>{
    if(await stores.chain.has('recoveryTarget'))throw Error('executed research source still recovering')
    const saved=await readCheckpoint(stores.state,genesis.chainId,Object.values(genesis.addresses))
    if(!saved||!matchingTip(saved.snapshot.lastBlock,expected)||text(await stores.chain.get('lastBlock'))!==expected.hash||!matchingTip(await chain.lastBlock,expected))
      throw Error('executed research checkpoint and canonical tip differ')
    return saved
  }
  const saved=await checkpoint()
  const byHash=new Map<string,Uint8Array>()
  const ancestry=await recoveryHistory(expected.hash,async hash=>{
    if(byHash.size>=4096)throw Error('executed research history exceeds bound')
    const bytes=await read(stores.block,hash,MAX_BLOCK_TRANSACTION_BYTES);byHash.set(hash,bytes);return bytes
  })
  if(ancestry.length!==Number(expected.index)+1)throw Error('executed research ancestry length mismatch')
  const contractBytes=await read(stores.contract,address,MAX_BLOCK_TRANSACTION_BYTES)
  if(!same(contractBytes,contract.encoded)||await new ContractMessage(contractBytes).hash()!==address)throw Error('executed research commitment contract bytes mismatch')
  const records=new Map<string,CanonicalResearchBlock>(),seen=new Set<string>(),markers:string[][]=[],markerHashes=new Set<string>()
  let parent:BlockMessage|undefined,anchor:{index:string;hash:string}|undefined
  for(const entry of ancestry){
    const blockBytes=byHash.get(entry.hash)!,block=new BlockMessage(blockBytes),b=block.decoded,index=String(b.index)
    if(!same(block.encoded,blockBytes)||b.protocolVersion!==PQ_FINALITY_PROTOCOL_VERSION||!committee(block).includes(b.producer)||
      !Number.isSafeInteger(Number(b.timestamp)))throw Error('invalid executed research block header')
    const unsigned=await new BlockMessage({...b,producerProof:''}).hash()
    if(!await verifyIdentityDigest(b.producer,b.producerProof,await createTransactionHash({
      from:b.producer,to:genesis.addresses.validators,method:'produceBlock',params:[unsigned],timestamp:Number(b.timestamp)
    }),PQ_NETWORK,genesis.chainId))throw Error('invalid executed research producer proof')
    const voters=parent?committee(parent):[creator]
    const certificate=await decodeVerifiedPqFinality({chainId:genesis.chainId,validatorsAddress:genesis.addresses.validators,index,blockHash:entry.hash,committee:voters},
      await read(stores.chain,finalityKey(entry.hash),MAX_PQ_FINALITY_BYTES))
    const refs=b.transactions
    if(!Array.isArray(refs)||refs.length>MAX_BLOCK_TRANSACTIONS)throw Error('invalid executed research transaction list')
    const transactionBytes:Uint8Array[]=[];let txBytes=0,evidence:ResearchEvidence|undefined
    for(const hash of refs){
      if(seen.has(hash))throw Error('duplicate executed research transaction')
      seen.add(hash)
      const bytes=await read(stores.transaction,hash,MAX_TRANSACTION_BYTES),message=new TransactionMessage(bytes),tx=message.decoded
      if((txBytes+=bytes.length)>MAX_BLOCK_TRANSACTION_BYTES||!same(message.encoded,bytes)||await message.hash()!==hash)throw Error('executed research transaction bytes mismatch')
      await chain.validateTransactionSignature(message);transactionBytes.push(bytes)
      if(tx.to===genesis.addresses.contractFactory&&tx.method==='registerContract'&&tx.params?.[0]===address){
        if(anchor||tx.from!==creator||tx.params.length!==1)throw Error('ambiguous executed research deployment')
        anchor={index,hash:entry.hash}
      }
      if(tx.to===address&&(tx.method===EXECUTED_RESEARCH_SELECT||tx.method===EXECUTED_RESEARCH_RELEASE)){
        if(!anchor||BigInt(anchor.index)>=BigInt(index)||evidence||tx.from!==creator||tx.params?.length!==1||typeof tx.params[0]!=='string')throw Error('invalid executed research marker')
        if(!Object.hasOwn(sidecars,hash))throw Error('missing research evidence for executed commitment')
        evidence=sidecars[hash];markerHashes.add(hash)
        markers.push([tx.method===EXECUTED_RESEARCH_SELECT?'select':'release',tx.params[0]])
      }
    }
    records.set(index,{blockBytes,transactionBytes,committee:voters,certificate,...(evidence?{evidence}:{})})
    parent=block
  }
  if(!anchor||Object.keys(sidecars).some(hash=>!markerHashes.has(hash)))throw Error('research sidecar lacks an executed marker or deployment')
  const state=await chain.staticCall(address,'state',[]),savedState=saved.snapshot.states[address]
  if(JSON.stringify(state)!==JSON.stringify({entries:markers})||JSON.stringify(savedState)!==JSON.stringify(state))
    throw Error('actual executed commitment state does not match canonical markers')
  const finalCheckpoint=await checkpoint()
  if(saved.generation!==finalCheckpoint.generation)throw Error('executed research checkpoint changed during capture')
  const snapshot=await replayResearchBeaconState(session,anchor,{index:String(expected.index),hash:expected.hash},async index=>records.get(index))
  const preview=researchPriorExecutionSeed(snapshot,{index:String(BigInt(expected.index)+1n),previousHash:expected.hash,transactionHash:'research-preview-only'})
  return {anchor,markers,snapshot,preview:preview??null}
}
