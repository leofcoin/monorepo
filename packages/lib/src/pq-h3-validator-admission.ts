/** Canonical H3 admission requests and deterministic bonded-candidate state.
 * Only for a separately pinned admission genesis. A caller must execute the
 * returned lock/release against native balances inside the SAME certified state
 * transition; this module never authorizes consensus by itself. */
import { encodeValue, decodeValue } from '@leofcoin/binary'
import { ml_dsa87 } from '@noble/post-quantum/ml-dsa.js'
import { bytesToHex, hexToBytes } from '@noble/hashes/utils.js'
import { sha3_384, sha3_512 } from '@noble/hashes/sha3.js'
import { decodePqH3Address, encodePqH3AddressDigest, pqH3BoundPublicKey } from './pq-h3-address.js'
import { assertPinnedPqH3Genesis, type PqH3Genesis } from './pq-h3-genesis.js'
import { createPqH3SignaturePreimage, pqH3ContentId, pqH3SignatureContext, PQ_H3_NETWORK, PQ_H3_SCHEME } from './pq-h3-profile.js'
import type { H3TransferSigner } from './pq-h3-transactions.js'
import {h3CheckpointCertifiedContext,h3CheckpointAuthenticatedState,type VerifiedH3Checkpoint} from './pq-h3-checkpoint.js'

const MAX_WIRE = 8192
const limits = { maxBytes: MAX_WIRE, maxDepth: 6, maxNodes: 32 }
const KINDS = ['bond','exit','claim'] as const
const MAX_AMOUNT = (1n << 256n) - 1n
const check = (v: unknown, message: string) => { if (!v) throw new Error(message) }
const equal = (a: Uint8Array, b: Uint8Array) => a.length === b.length && a.every((v,i)=>v===b[i])
const order = (a:string,b:string) => a < b ? -1 : a > b ? 1 : 0
const bytes = (v:unknown,n:number) => {
  if (!(v instanceof Uint8Array) || v.length!==n) throw new TypeError('Invalid H3 admission bytes')
  return Uint8Array.from(v)
}
function policy(genesis:PqH3Genesis) {
  assertPinnedPqH3Genesis(genesis)
  if (!genesis.validatorPolicy) throw new Error('H3 validator admission not enabled by genesis')
  return genesis.validatorPolicy
}
export function h3StakeEscrow(genesis:PqH3Genesis) {
  policy(genesis)
  // No wallet seed is generated for escrow. Canonical execution alone may
  // credit/debit it for a bonded account, never an externally signed sender.
  return encodePqH3AddressDigest(sha3_384(encodeValue(['h3-stake-escrow:v1',genesis.chainId])))
}
export type H3AdmissionInput = Readonly<{ kind:typeof KINDS[number]; account:string; amount:bigint; nonce:number; timestamp:number }>
export type VerifiedH3Admission = Readonly<H3AdmissionInput & { chainId:string; id:string; publicKey:string; size:number; from:string; method:'validator-admission'; dependsOn:readonly string[]; priority:undefined }>
const verified = new WeakMap<object,Uint8Array>()
export function encodeH3Admission(input:H3AdmissionInput) {
  check(input && Object.keys(input).length===5 && ['kind','account','amount','nonce','timestamp'].every(k=>Object.hasOwn(input,k)),'Invalid H3 admission fields')
  check(KINDS.includes(input.kind) && typeof input.amount==='bigint' && input.amount>=0n && input.amount<=MAX_AMOUNT && (input.kind==='bond'?input.amount>0n:input.amount===0n),'Invalid H3 admission amount')
  check(Number.isSafeInteger(input.nonce)&&input.nonce>=1&&Number.isSafeInteger(input.timestamp)&&input.timestamp>=0&&!Object.is(input.timestamp,-0),'Invalid H3 admission coordinates')
  return encodeValue(['h3-admission:v1',KINDS.indexOf(input.kind),decodePqH3Address(input.account),input.amount,input.nonce,input.timestamp],limits)
}
function decodeH3Admission(raw:Uint8Array):H3AdmissionInput {
  if (!(raw instanceof Uint8Array)||!raw.length||raw.length>MAX_WIRE) throw new TypeError('Invalid H3 admission content')
  const d=decodeValue(raw,limits) as any[]
  check(Array.isArray(d)&&d.length===6&&d[0]==='h3-admission:v1'&&Number.isInteger(d[1])&&d[1]>=0&&d[1]<KINDS.length,'Invalid H3 admission frame')
  const result={kind:KINDS[d[1]],account:encodePqH3AddressDigest(bytes(d[2],48)),amount:d[3],nonce:d[4],timestamp:d[5]}
  check(equal(encodeH3Admission(result),raw),'Noncanonical H3 admission content')
  return Object.freeze(result)
}
export function verifyH3Admission(genesis:PqH3Genesis,input:Uint8Array):VerifiedH3Admission {
  policy(genesis)
  if (!(input instanceof Uint8Array)||!input.length||input.length>MAX_WIRE) throw new TypeError('Invalid H3 admission wire')
  const wire=Uint8Array.from(input),d=decodeValue(wire,limits) as any[]
  check(Array.isArray(d)&&d.length===4&&d[0]==='h3-signed-admission:v1','Invalid signed H3 admission')
  const action=decodeH3Admission(d[1]),key=pqH3BoundPublicKey(action.account,bytes(d[2],2592)),sig=bytes(d[3],4627)
  check(equal(encodeValue(['h3-signed-admission:v1',d[1],key,sig],limits),wire),'Noncanonical H3 admission')
  check(ml_dsa87.verify(sig,createPqH3SignaturePreimage('transaction',genesis.chainId,d[1]),key,{context:pqH3SignatureContext(genesis.chainId)}),'Invalid H3 admission signature')
  const result=Object.freeze({...action,from:action.account,method:'validator-admission' as const,dependsOn:Object.freeze([] as string[]),priority:undefined,chainId:genesis.chainId,id:pqH3ContentId('transaction',wire,genesis.chainId),publicKey:bytesToHex(key),size:wire.length})
  verified.set(result,wire);return result
}
export function verifiedH3AdmissionBytes(action:VerifiedH3Admission) {
  const raw=verified.get(action);if(!raw)throw new Error('Locally verified H3 admission required');return Uint8Array.from(raw)
}
export async function signH3Admission(genesis:PqH3Genesis,raw:Uint8Array,signer:H3TransferSigner) {
  policy(genesis)
  const content=Uint8Array.from(raw),action=decodeH3Admission(content)
  const key=()=>{
    check(signer && !signer.locked && signer.network===PQ_H3_NETWORK && signer.scheme===PQ_H3_SCHEME && signer.chainId===genesis.chainId && signer.selectedAccount===action.account,'Matching unlocked H3 admission signer required')
    return pqH3BoundPublicKey(action.account,signer.publicKey)
  }
  const pub=key(),signature=bytes(await signer.signPreimage('transaction',createPqH3SignaturePreimage('transaction',genesis.chainId,content)),4627)
  check(equal(pub,key()),'H3 admission signer changed')
  return verifyH3Admission(genesis,encodeValue(['h3-signed-admission:v1',content,pub,signature],limits))
}

type Candidate = Readonly<{ account:string; publicKey:string; stake:bigint; bondedAt:bigint; exitRequested:boolean; removedAt:bigint|null }>
export type H3Membership = Readonly<{ chainId:string; epoch:bigint; committee:readonly string[]; candidates:readonly Candidate[] }>
const membership = new WeakSet<object>()
function state(genesis:PqH3Genesis,epoch:bigint,committee:readonly string[],candidates:readonly Candidate[]):H3Membership {
  const result=Object.freeze({chainId:genesis.chainId,epoch,committee:Object.freeze([...committee]),candidates:Object.freeze([...candidates].sort((a,b)=>order(a.account,b.account)).map(item=>Object.freeze({...item})))})
  membership.add(result);return result
}
function requireState(genesis:PqH3Genesis,current:H3Membership){policy(genesis);check(membership.has(current)&&current.chainId===genesis.chainId,'Replay-derived H3 membership required')}
/** Genesis initial stakes must be debited from each funded member by execution. */
export function initializeH3Membership(genesis:PqH3Genesis):H3Membership {
  const p=policy(genesis)
  return state(genesis,0n,genesis.committee,genesis.committee.map(account=>({account,publicKey:genesis.committeeKeys[account],stake:BigInt(p.minimumStake),bondedAt:0n,exitRequested:false,removedAt:null})))
}
export function h3MembershipStake(genesis:PqH3Genesis,current:H3Membership) {
  requireState(genesis,current);return current.candidates.reduce((sum,c)=>sum+c.stake,0n)
}
export function h3MembershipKey(genesis:PqH3Genesis,current:H3Membership,account:string) {
  requireState(genesis,current);check(current.committee.includes(account),'Not active H3 validator')
  return pqH3BoundPublicKey(account,hexToBytes(current.candidates.find(c=>c.account===account)!.publicKey))
}
export type H3StakeMovement = Readonly<{ from:string; recipient:string; amount:bigint }>
/** Candidate changes take effect only after a certified epoch boundary. The
 * caller supplies canonical spendable balance from the same atomic execution. */
export function applyH3Admission(genesis:PqH3Genesis,current:H3Membership,action:VerifiedH3Admission,spendable:bigint) {
  requireState(genesis,current);verifiedH3AdmissionBytes(action)
  const p=policy(genesis),escrow=h3StakeEscrow(genesis),active=current.committee.includes(action.account)
  check(action.chainId===genesis.chainId&&action.account!==escrow&&typeof spendable==='bigint'&&spendable>=0n,'Invalid H3 admission scope or balance')
  const old=current.candidates.find(c=>c.account===action.account),candidates=current.candidates.filter(c=>c.account!==action.account)
  let movement:H3StakeMovement|undefined
  if(action.kind==='bond'){
    check(!old&&current.candidates.length<p.maxCandidates&&action.amount>=BigInt(p.minimumStake)&&action.amount<=spendable,'Invalid H3 bond, balance or candidate capacity')
    candidates.push({account:action.account,publicKey:action.publicKey,stake:action.amount,bondedAt:current.epoch,exitRequested:false,removedAt:null})
    movement={from:action.account,recipient:escrow,amount:action.amount}
  }else if(action.kind==='exit'){
    if(!old||old.exitRequested)throw new Error('H3 candidate cannot exit')
    candidates.push({...old,exitRequested:true,removedAt:active?null:current.epoch})
  }else{
    if(!old||active||!old.exitRequested||old.removedAt===null||current.epoch<old.removedAt+BigInt(p.unbondingEpochs))throw new Error('H3 stake remains locked')
    movement={from:escrow,recipient:action.account,amount:old.stake}
  }
  return {membership:state(genesis,current.epoch,current.committee,candidates),movement:movement&&Object.freeze(movement)}
}
/** Finalized block index selects the next epoch. Exactly one seat can change
 * per epoch; the current committee remains four members until a replacement
 * exists. Exit cannot create a two-member quorum or release active stake. */
export function advanceH3Membership(genesis:PqH3Genesis,current:H3Membership,certifiedHeight:bigint):H3Membership {
  requireState(genesis,current)
  const p=policy(genesis)
  check(typeof certifiedHeight==='bigint'&&certifiedHeight>=0n,'Invalid H3 finalized height')
  const next=(certifiedHeight+1n)/BigInt(p.epochBlocks)
  check(next===current.epoch||next===current.epoch+1n,'Nonconsecutive H3 membership epoch')
  if(next===current.epoch)return current
  const ranked=[...current.candidates].filter(c=>!c.exitRequested).sort((a,b)=>a.stake!==b.stake?(a.stake>b.stake?-1:1):a.bondedAt!==b.bondedAt?(a.bondedAt<b.bondedAt?-1:1):order(a.account,b.account))
  const desired=ranked.slice(0,4).map(c=>c.account)
  const entrant=desired.find(account=>!current.committee.includes(account))
  const departure=current.committee.find(account=>current.candidates.find(c=>c.account===account)!.exitRequested)
    ?? [...current.committee].reverse().find(account=>!desired.includes(account))
  if(!entrant||!departure)return state(genesis,next,current.committee,current.candidates)
  const committee=current.committee.map(a=>a===departure?entrant:a).sort(order)
  const candidates=current.candidates.map(c=>c.account===departure&&c.exitRequested?{...c,removedAt:next}:c)
  return state(genesis,next,committee,candidates)
}

/** A roster is a height-bound proof context, not a new genesis and not signing
 * authorization. Every verifier must derive it from its certified replay. */
export type H3MembershipRoster=Readonly<PqH3Genesis & { origin:PqH3Genesis; height:bigint; rosterDigest:string }>
const rosters=new WeakSet<object>()
export function h3MembershipRoster(genesis:PqH3Genesis,current:H3Membership,height:bigint):H3MembershipRoster {
  requireState(genesis,current)
  const p=policy(genesis)
  check(typeof height==='bigint'&&height>=0n&&height/BigInt(p.epochBlocks)===current.epoch,'H3 roster epoch does not match height')
  const committee=Object.freeze([...current.committee]),committeeKeys=Object.freeze(Object.fromEntries(committee.map(account=>[account,bytesToHex(h3MembershipKey(genesis,current,account))])))
  const rosterDigest=bytesToHex(sha3_512(encodeValue(['h3-roster:v1',genesis.chainId,current.epoch,committee.map(account=>hexToBytes(committeeKeys[account]))])))
  const roster=Object.freeze({...genesis,origin:genesis,height,rosterDigest,committee,committeeKeys})
  rosters.add(roster);return roster
}
export function isH3MembershipRoster(value:unknown):value is H3MembershipRoster {
  return !!value&&typeof value==='object'&&rosters.has(value)
}

/** Independently authenticated checkpoint roster is usable only for verifying
 * the old v1 finalized record bound to that exact quorum certificate. */
export function restoreH3CheckpointPriorRoster(genesis:PqH3Genesis,proof:VerifiedH3Checkpoint):H3MembershipRoster{
 const p=policy(genesis),v=h3CheckpointCertifiedContext(genesis,proof),r=v.current
 check(v.height/BigInt(p.epochBlocks)===r.epoch,'Checkpoint prior roster height mismatch')
 const result=Object.freeze({...genesis,origin:genesis,height:v.height,committee:r.accounts,committeeKeys:Object.freeze(Object.fromEntries(r.accounts.map((account,i)=>[account,r.keys[i]]))),rosterDigest:r.digest});rosters.add(result);return result
}
/** State must match a verified signed commitment, not an arbitrary supplied
 * JSON object; independently check membership, stake and escrow before brand. */
export function restoreH3CheckpointMembership(genesis:PqH3Genesis,proof:VerifiedH3Checkpoint,input:Uint8Array):H3Membership{
 const p=policy(genesis),authenticated=h3CheckpointAuthenticatedState(genesis,proof,input),whole=authenticated.state as any,raw=whole?.membership as H3Membership
 const exact=(value:unknown,keys:string[])=>!!value&&typeof value==='object'&&!Array.isArray(value)&&Object.keys(value).length===keys.length&&keys.every(k=>Object.hasOwn(value,k))
 const height=proof.height,epoch=(height+1n)/BigInt(p.epochBlocks)
 check(exact(raw,['chainId','epoch','committee','candidates'])&&raw.chainId===genesis.chainId&&raw.epoch===epoch&&Array.isArray(raw.committee)&&raw.committee.length===4&&Array.isArray(raw.candidates)&&raw.candidates.length<=p.maxCandidates,'Invalid authenticated checkpoint membership')
 let prior='',stake=0n;const candidates=new Map<string,Candidate>()
 for(const c of raw.candidates){
  check(exact(c,['account','publicKey','stake','bondedAt','exitRequested','removedAt'])&&typeof c.account==='string'&&c.account>prior&&typeof c.publicKey==='string'&&/^[0-9a-f]{5184}$/.test(c.publicKey)&&typeof c.stake==='bigint'&&c.stake>=BigInt(p.minimumStake)&&c.stake<=MAX_AMOUNT&&typeof c.bondedAt==='bigint'&&c.bondedAt>=0n&&c.bondedAt<=epoch&&typeof c.exitRequested==='boolean'&&(c.removedAt===null||typeof c.removedAt==='bigint'&&c.removedAt>=c.bondedAt&&c.removedAt<=epoch)&&(!c.exitRequested?c.removedAt===null:true),'Invalid checkpoint candidate')
  pqH3BoundPublicKey(c.account,hexToBytes(c.publicKey));candidates.set(c.account,c);prior=c.account;stake+=c.stake
 }
 prior='';for(const account of raw.committee){const candidate=candidates.get(account);check(account>prior&&candidate&&candidate.removedAt===null,'Invalid checkpoint committee');prior=account}
 for(const c of candidates.values())if(c.exitRequested&&!raw.committee.includes(c.account))check(c.removedAt!==null,'Invalid exiting checkpoint candidate')
 check((whole?.snapshot?.states?.[genesis.addresses.nativeToken]?.balances?.[h3StakeEscrow(genesis)]??0n)===stake,'Checkpoint stake escrow mismatch')
 const restored=state(genesis,epoch,raw.committee,[...candidates.values()])
 check(h3MembershipRoster(genesis,restored,height+1n).rosterDigest===authenticated.context.next.digest,'Checkpoint restored roster mismatch');return restored
}
