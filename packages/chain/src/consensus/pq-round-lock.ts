/** Private PQ round-lock building block, based on the verified prevote/validRound
 * rules in Buchman, Kwon, Milosevic, The latest gossip on BFT consensus
 * (https://arxiv.org/abs/1807.04938). This module alone is NOT a complete
 * consensus protocol. A live driver must enforce proposer/height/block
 * validation, signed nil votes, round progression and message availability. */
import { createTransactionHash, signTransaction } from '@leofcoin/lib'
import { verifyIdentityDigest } from '@leofcoin/lib/identity-signature'
import { PQ_NETWORK, PQ_SIGNATURE_BYTES, pqPublicKey } from '@leofcoin/lib/pq'
import { fromBase58, toBase58 } from '@vandeurenglenn/typed-array-utils'
import { sha512 } from '@noble/hashes/sha2.js'
import { bytesToHex } from '@noble/hashes/utils.js'

export const PQ_PREVOTE_SCHEMA='leofcoin:pq-prevote-certificate:v1'
export const MAX_PQ_PREVOTE_BYTES=2*1024*1024
const MAX_RECORDS=4096
const enc=new TextEncoder(),dec=new TextDecoder('utf-8',{fatal:true})
const exact=(v:unknown,keys:string[])=>!!v&&typeof v==='object'&&!Array.isArray(v)&&Object.keys(v).length===keys.length&&keys.every(k=>Object.hasOwn(v,k))
const token=(v:unknown):v is string=>typeof v==='string'&&v.length>0&&v.length<=256&&!/[^A-Za-z0-9:._-]/.test(v)
const number=(v:unknown):v is string=>typeof v==='string'&&/^(0|[1-9][0-9]{0,15})$/.test(v)&&BigInt(v)<=BigInt(Number.MAX_SAFE_INTEGER)&&BigInt(v).toString()===v
const value=(v:unknown):v is string=>token(v)&&v!=='nil'&&v!=='0x0'
const digest=(v:unknown)=>bytesToHex(sha512(enc.encode(JSON.stringify(v))))
const same=(a:Uint8Array,b:Uint8Array)=>a.length===b.length&&a.every((x,i)=>x===b[i])
export type PqRoundScope={chainId:string;validatorsAddress:string;index:string;committee:readonly string[]}
export type PqPrevoteProof={schema:typeof PQ_PREVOTE_SCHEMA;network:typeof PQ_NETWORK;chainId:string;index:string;round:string;blockHash:string;prevotes:readonly {validator:string;signature:string}[]}
export type PqRoundSnapshot={round:string;locked?:PqPrevoteProof;valid?:PqPrevoteProof}
export type PqVerifiedProposal={round:string;blockHash:string;validRound:string|null;proof?:PqPrevoteProof}
function validateScope(s:PqRoundScope){
  if(!exact(s,['chainId','validatorsAddress','index','committee'])||typeof s.chainId!=='string'||s.chainId.length!==68||!/^lfc:[0-9a-f]{64}$/.test(s.chainId)||!token(s.validatorsAddress)||!number(s.index)||!Array.isArray(s.committee)||s.committee.length<1||s.committee.length>128)throw Error('Invalid independently derived PQ round scope')
  let previous='';for(const member of s.committee){pqPublicKey(member);if(member<=previous)throw Error('Noncanonical PQ committee');previous=member}
  return Math.floor(2*s.committee.length/3)+1
}
export async function verifyPqPrevoteProof(s:PqRoundScope,p:unknown):Promise<boolean>{
  try{
    const threshold=validateScope(s)
    if(!exact(p,['schema','network','chainId','index','round','blockHash','prevotes']))return false
    const q=p as PqPrevoteProof
    if(q.schema!==PQ_PREVOTE_SCHEMA||q.network!==PQ_NETWORK||q.chainId!==s.chainId||q.index!==s.index||!number(q.round)||!value(q.blockHash)||!Array.isArray(q.prevotes)||q.prevotes.length!==threshold)return false
    const members=new Set(s.committee);let previous=''
    for(const v of q.prevotes){
      if(!exact(v,['validator','signature'])||!members.has(v.validator)||v.validator<=previous||typeof v.signature!=='string'||!v.signature.length||v.signature.length>6320)return false
      const bytes=fromBase58(v.signature);if(bytes.length!==PQ_SIGNATURE_BYTES||toBase58(bytes)!==v.signature)return false
      previous=v.validator
    }
    for(const v of q.prevotes){const d=await createTransactionHash({from:v.validator,to:s.validatorsAddress,method:'consensus:prevote',params:[q.blockHash,s.index,q.round],timestamp:0});if(!await verifyIdentityDigest(v.validator,v.signature,d,PQ_NETWORK,s.chainId))return false}
    return true
  }catch{return false}
}
export function encodePqPrevoteProof(p:PqPrevoteProof):Uint8Array{
  const {schema,network,chainId,index,round,blockHash,prevotes}=p
  const bytes=enc.encode(JSON.stringify({schema,network,chainId,index,round,blockHash,prevotes:prevotes.map(({validator,signature})=>({validator,signature}))}))
  if(bytes.length>MAX_PQ_PREVOTE_BYTES)throw Error('Oversized PQ prevote proof')
  return bytes
}
export async function decodePqPrevoteProof(s:PqRoundScope,bytes:unknown):Promise<PqPrevoteProof>{
  if(!(bytes instanceof Uint8Array)||!bytes.length||bytes.length>MAX_PQ_PREVOTE_BYTES)throw Error('Missing or oversized PQ prevote proof')
  const p=JSON.parse(dec.decode(bytes));if(!await verifyPqPrevoteProof(s,p)||!same(bytes,encodePqPrevoteProof(p)))throw Error('Invalid or noncanonical PQ prevote proof');return p
}
/** Caller must independently verify the proposed block and proposer. This
 * helper checks the cryptographic validRound evidence against local membership
 * and a recovered lock. Missing evidence never authorizes switching value. */
export async function permitsPqPrevote(s:PqRoundScope,state:PqRoundSnapshot,proposal:PqVerifiedProposal):Promise<boolean>{
  validateScope(s)
  if(!number(state.round)||!number(proposal.round)||state.round!==proposal.round||!value(proposal.blockHash))return false
  const lock=state.locked
  if(lock&&(!await verifyPqPrevoteProof(s,lock)||BigInt(lock.round)>BigInt(state.round)))return false
  if(proposal.validRound===null)return proposal.proof===undefined&&(!lock||lock.blockHash===proposal.blockHash)
  if(!number(proposal.validRound)||BigInt(proposal.validRound)>=BigInt(proposal.round)||!proposal.proof||!await verifyPqPrevoteProof(s,proposal.proof)||proposal.proof.round!==proposal.validRound||proposal.proof.blockHash!==proposal.blockHash)return false
  // Distinct proofs for different values at an equal round contradict quorum
  // intersection under the fault model. Reject rather than choosing a branch.
  return !lock||lock.blockHash===proposal.blockHash||BigInt(proposal.validRound)>BigInt(lock.round)
}
type NativeJournal={supportsDurableReservations:boolean;keys():Promise<string[]>;get(key:string):Promise<Uint8Array>;reserveUnique(key:string,record:Uint8Array):Promise<'new'|'existing'>}
const padded=(r:string)=>r.padStart(16,'0')
/** Durable append-only records scoped to the canonical height and validator.
 * No mutable latest pointer, no overwriting, no reset on timeout. Exclusive
 * LevelDB directory locking plus its fsynced reserveUnique implementation is
 * required. Serializes transitions even when message handlers overlap. */
export class PqRoundJournal{
  #tail:Promise<unknown>=Promise.resolve()
  #prefix:string
  #scope:PqRoundScope
  #store:NativeJournal
  constructor(store:NativeJournal,scope:PqRoundScope,validator:string){
    validateScope(scope);if(!scope.committee.includes(validator))throw Error('PQ round journal requires eligible validator')
    if(!store?.supportsDurableReservations||typeof store.reserveUnique!=='function')throw Error('Native durable round journal required')
    this.#store=store;this.#scope={...scope,committee:[...scope.committee]};this.#prefix='pq-round:'+digest(['leofcoin:pq-round-journal:v1',scope.chainId,scope.validatorsAddress,scope.index,validator,scope.committee])+':'
  }
  #queue<T>(f:()=>Promise<T>):Promise<T>{const next=this.#tail.then(f);this.#tail=next.catch(()=>{});return next}
  async #load():Promise<PqRoundSnapshot>{
    const keys=(await this.#store.keys()).filter(k=>k.startsWith(this.#prefix)).sort();if(keys.length>MAX_RECORDS)throw Error('PQ round journal bound exceeded')
    let round='0',locked:PqPrevoteProof|undefined,valid:PqPrevoteProof|undefined
    const proofs=new Map<string,string>()
    for(const key of keys){
      const suffix=key.slice(this.#prefix.length),match=/^(enter|lock|valid):([0-9]{16})(?![\s\S])/.exec(suffix);if(!match)throw Error('Corrupt PQ round journal key')
      const kind=match[1],r=BigInt(match[2]).toString();if(!number(r))throw Error('Corrupt PQ round journal round')
      const bytes=await this.#store.get(key)
      if(kind==='enter'){if(!same(bytes,enc.encode(JSON.stringify(['enter',r]))))throw Error('Corrupt durable PQ round entry');if(BigInt(r)>BigInt(round))round=r;continue}
      const p=await decodePqPrevoteProof(this.#scope,bytes);if(p.round!==r)throw Error('Mismatched durable PQ proof')
      const old=proofs.get(r);if(old&&old!==p.blockHash)throw Error('Conflicting PQ quorum evidence at one round');proofs.set(r,p.blockHash)
      if(kind==='lock'&&(!locked||BigInt(r)>BigInt(locked.round)))locked=p
      if(!valid||BigInt(r)>BigInt(valid.round))valid=p
    }
    if(locked&&BigInt(locked.round)>BigInt(round)||valid&&BigInt(valid.round)>BigInt(round))throw Error('PQ proof beyond durable entered round')
    return {round,locked,valid}
  }
  snapshot(){return this.#queue(()=>this.#load())}
  /** Recover the exact prior-round proof for an interrupted proposal. Never
   * substitute the newest valid value for a reserved earlier decision. */
  proofAt(round:string,hash:string){return this.#queue(async()=>{
    const s=await this.#load()
    if(!number(round)||BigInt(round)>BigInt(s.round)||!value(hash))throw Error('Invalid PQ recovery proof coordinate')
    const keys=await this.#store.keys()
    for(const kind of ['valid','lock']){
      const key=this.#prefix+kind+':'+padded(round)
      if(!keys.includes(key))continue
      const proof=await decodePqPrevoteProof(this.#scope,await this.#store.get(key))
      if(proof.round!==round||proof.blockHash!==hash)throw Error('Mismatched PQ recovery proof')
      return proof
    }
    throw Error('Missing durable PQ recovery proof')
  })}

  enter(round:string){return this.#queue(async()=>{
    if(!number(round))throw Error('Invalid PQ round');const s=await this.#load();if(BigInt(round)<BigInt(s.round))throw Error('Cannot return to earlier durable PQ round')
    await this.#store.reserveUnique(this.#prefix+'enter:'+padded(round),enc.encode(JSON.stringify(['enter',round])));return this.#load()
  })}
  rememberValid(proof:PqPrevoteProof,verifiedHash:string){return this.#queue(async()=>{
    const s=await this.#load();if(!await verifyPqPrevoteProof(this.#scope,proof)||proof.blockHash!==verifiedHash||BigInt(proof.round)>BigInt(s.round))throw Error('Invalid PQ valid-value evidence')
    if(s.valid&&BigInt(proof.round)<BigInt(s.valid.round))return s
    if(s.valid?.round===proof.round){if(s.valid.blockHash!==proof.blockHash)throw Error('Conflicting PQ valid-value quorum');return s}
    await this.#store.reserveUnique(this.#prefix+'valid:'+padded(proof.round),encodePqPrevoteProof(proof));return this.#load()
  })}
  /** Persist lock before any precommit signature. Proof must match the exact
   * current independently verified proposal; no timeout may clear it. */
  lockForPrecommit(proof:PqPrevoteProof,verifiedHash:string){return this.#queue(async()=>{
    const s=await this.#load();if(!await verifyPqPrevoteProof(this.#scope,proof)||proof.blockHash!==verifiedHash||proof.round!==s.round)throw Error('Invalid PQ current-round lock evidence')
    if(s.locked){if(BigInt(proof.round)<BigInt(s.locked.round))throw Error('Stale PQ lock');if(s.locked.round===proof.round){if(s.locked.blockHash!==proof.blockHash)throw Error('Conflicting PQ lock');return s}}
    if(s.valid?.round===proof.round&&s.valid.blockHash!==proof.blockHash)throw Error('Conflicting PQ valid-value quorum')
    await this.#store.reserveUnique(this.#prefix+'lock:'+padded(proof.round),encodePqPrevoteProof(proof));return this.#load()
  })}
}

export const PQ_ROUND_PROPOSAL_SCHEMA='leofcoin:pq-round-proposal:v1'
export const MAX_PQ_ROUND_PROPOSAL_BYTES=MAX_PQ_PREVOTE_BYTES+32768
export type PqRoundProposal={schema:typeof PQ_ROUND_PROPOSAL_SCHEMA;network:typeof PQ_NETWORK;chainId:string;index:string;round:string;blockHash:string;from:string;validRound:string|null;proof:PqPrevoteProof|null;signature:string}
type Unsigned=Omit<PqRoundProposal,'signature'>
const signable=(scope:PqRoundScope,p:Unsigned)=>({from:p.from,to:scope.validatorsAddress,method:'consensus:pq-proposal:v1',params:[p.blockHash,p.index,p.round,p.validRound??'none'],timestamp:0})
async function validFields(scope:PqRoundScope,p:Unsigned){
  validateScope(scope)
  if(p.schema!==PQ_ROUND_PROPOSAL_SCHEMA||p.network!==PQ_NETWORK||p.chainId!==scope.chainId||p.index!==scope.index||!number(p.index)||!number(p.round)||!value(p.blockHash)||!Array.isArray(scope.committee)||!scope.committee.length||scope.committee.length>128||scope.committee[Number((BigInt(p.index)+BigInt(p.round))%BigInt(scope.committee.length))]!==p.from)return false
  if(p.validRound===null)return p.proof===null
  return number(p.validRound)&&BigInt(p.validRound)<BigInt(p.round)&&p.proof!==null&&p.proof.round===p.validRound&&p.proof.blockHash===p.blockHash&&await verifyPqPrevoteProof(scope,p.proof)
}
export async function signPqRoundProposal(scope:PqRoundScope,p:Unsigned,id:{sign(input:Uint8Array):Promise<Uint8Array>}):Promise<PqRoundProposal>{
  if(!await validFields(scope,p))throw Error('Invalid unsigned PQ round proposal')
  const {signature}=await signTransaction(signable(scope,p),id);return {...p,signature}
}
export function encodePqRoundProposal(p:PqRoundProposal):Uint8Array{
  const {schema,network,chainId,index,round,blockHash,from,validRound,proof,signature}=p
  const bytes=enc.encode(JSON.stringify({schema,network,chainId,index,round,blockHash,from,validRound,proof:proof?JSON.parse(dec.decode(encodePqPrevoteProof(proof))):null,signature}))
  if(bytes.length>MAX_PQ_ROUND_PROPOSAL_BYTES)throw Error('Oversized PQ proposal');return bytes
}
export async function decodePqRoundProposal(scope:PqRoundScope,bytes:unknown):Promise<PqRoundProposal>{
  if(!(bytes instanceof Uint8Array)||!bytes.length||bytes.length>MAX_PQ_ROUND_PROPOSAL_BYTES)throw Error('Missing or oversized PQ round proposal')
  const p=JSON.parse(dec.decode(bytes));if(!exact(p,['schema','network','chainId','index','round','blockHash','from','validRound','proof','signature'])||typeof p.signature!=='string'||!p.signature.length||p.signature.length>6320||!await validFields(scope,p))throw Error('Invalid PQ round proposal')
  const raw=fromBase58(p.signature);if(raw.length!==PQ_SIGNATURE_BYTES||toBase58(raw)!==p.signature)throw Error('Invalid PQ proposal signature encoding')
  const canonical=encodePqRoundProposal(p);if(!bytes.every((x,i)=>x===canonical[i])||bytes.length!==canonical.length||!await verifyIdentityDigest(p.from,p.signature,await createTransactionHash(signable(scope,p)),PQ_NETWORK,scope.chainId))throw Error('Invalid or noncanonical PQ round proposal signature')
  return p
}
