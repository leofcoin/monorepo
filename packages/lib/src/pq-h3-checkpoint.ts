/** Versioned, post-finality state sidecar proof. No v1 block ID changes and no
 * configured public activation. A caller must first anchor an independently
 * replayed historical roster; never derive trust from a downloaded snapshot. */
import {encodeValue,decodeValue} from '@leofcoin/binary'
import {sha3_512} from '@noble/hashes/sha3.js'
import {bytesToHex,hexToBytes} from '@noble/hashes/utils.js'
import {ml_dsa87} from '@noble/post-quantum/ml-dsa.js'
import {assertPinnedPqH3Genesis,type PqH3Genesis} from './pq-h3-genesis.js'
import {assertPqH3Id,createPqH3SignaturePreimage,pqH3SignatureContext,PQ_H3_HEIGHT_LIMIT} from './pq-h3-profile.js'
import {publicChainId} from './pq-h3-public-profile.js'
import {pqH3Address} from './pq-h3-address.js'
import {isH3MembershipRoster,type H3MembershipRoster} from './pq-h3-validator-admission.js'
import {h3CertificateBytes,inspectH3BlockIdentity,verifyH3PrecommitProofForBlockScope,type VerifiedH3Certificate} from './pq-h3-consensus.js'
export const H3_CHECKPOINT_SCHEMA='h3-state:v1',H3_CHECKPOINT_CHUNK_BYTES=128*1024,H3_CHECKPOINT_MAX_PROOF_BYTES=64*1024
// Public activation must be explicitly configured in a separately reviewed release.
export const H3_PUBLIC_CHECKPOINT_ACTIVATION_HEIGHT:bigint|undefined=undefined
export const H3_PUBLIC_CHECKPOINT_ROOT_ID:string|undefined=undefined
const SIG=4627,KEY=2592,MAX_CHUNKS=0xffffffff,MAX_BYTES=MAX_CHUNKS*H3_CHECKPOINT_CHUNK_BYTES
const limits={maxBytes:H3_CHECKPOINT_MAX_PROOF_BYTES,maxDepth:10,maxNodes:128}
const same=(a:Uint8Array,b:Uint8Array)=>a.length===b.length&&a.every((v,i)=>v===b[i])
const check=(v:unknown,m:string)=>{if(!v)throw new TypeError(m)}
const digest=(v:unknown):string=>{check(typeof v==='string'&&/^[0-9a-f]{128}$/.test(v),'Invalid checkpoint digest');return v as string}
const bounded=(v:unknown,n:number,exact=false):Uint8Array=>{check(v instanceof Uint8Array&&v.length>0&&(exact?v.length===n:v.length<=n),'Invalid checkpoint bytes');return Uint8Array.from(v as Uint8Array)}
const hash=(v:unknown)=>bytesToHex(sha3_512(encodeValue(v,{...limits,maxBytes:H3_CHECKPOINT_CHUNK_BYTES+1024})))
const coordinate=(v:unknown):v is bigint=>typeof v==='bigint'&&v>=0n&&v<PQ_H3_HEIGHT_LIMIT
const exact=(v:unknown,keys:string[])=>!!v&&typeof v==='object'&&!Array.isArray(v)&&Object.keys(v).length===keys.length&&keys.every(k=>Object.hasOwn(v,k))
export type H3CheckpointCommitment=Readonly<{byteLength:number;count:number;root:string}>
export type H3CheckpointChunk=Readonly<{index:number;bytes:Uint8Array;proof:readonly string[]}>
function commitment(v:H3CheckpointCommitment){
 check(exact(v,['byteLength','count','root'])&&Number.isSafeInteger(v.byteLength)&&v.byteLength>0&&v.byteLength<=MAX_BYTES&&Number.isSafeInteger(v.count)&&v.count===Math.ceil(v.byteLength/H3_CHECKPOINT_CHUNK_BYTES)&&v.count<=MAX_CHUNKS,'Invalid checkpoint commitment');digest(v.root);return Object.freeze({...v})
}
const leaf=(index:number,bytes:Uint8Array)=>hash(['h3-checkpoint-chunk:v1',index,bytes])
const node=(left:string,right:string)=>hash(['h3-checkpoint-merkle:v1',hexToBytes(left),hexToBytes(right)])
/** Producer-side tree. A streaming producer can implement the same canonical
 * chunk order and tree; whole encoded state allocation is caller policy. */
export function h3CheckpointChunks(state:Uint8Array){
 check(state instanceof Uint8Array&&state.length>0&&state.length<=MAX_BYTES,'Invalid checkpoint state bytes')
 const data=Uint8Array.from(state),leaves:string[]=[]
 for(let offset=0;offset<data.length;offset+=H3_CHECKPOINT_CHUNK_BYTES)leaves.push(leaf(leaves.length,data.subarray(offset,offset+H3_CHECKPOINT_CHUNK_BYTES)))
 const levels=[leaves];while(levels.at(-1)!.length>1){const prev=levels.at(-1)!,next:string[]=[];for(let i=0;i<prev.length;i+=2)next.push(node(prev[i],prev[i+1]??prev[i]));levels.push(next)}
 const manifest=commitment({byteLength:data.length,count:leaves.length,root:levels.at(-1)![0]})
 return Object.freeze({manifest,chunk(index:number):H3CheckpointChunk{
  check(Number.isSafeInteger(index)&&index>=0&&index<manifest.count,'Checkpoint chunk index outside manifest')
  const proof:string[]=[];let i=index
  for(const level of levels.slice(0,-1)){proof.push(level[i%2?i-1:i+1]??level[i]);i=Math.floor(i/2)}
  return Object.freeze({index,bytes:data.slice(index*H3_CHECKPOINT_CHUNK_BYTES,(index+1)*H3_CHECKPOINT_CHUNK_BYTES),proof:Object.freeze(proof)})
 }})
}
/** Each chunk verifies before any state allocation. Caller checks completeness
 * and explicit local size/disk quota before assembling a state. */
export function verifyH3CheckpointChunk(manifest:H3CheckpointCommitment,chunk:H3CheckpointChunk){
 const m=commitment(manifest);check(exact(chunk,['index','bytes','proof'])&&Number.isSafeInteger(chunk.index)&&chunk.index>=0&&chunk.index<m.count&&Array.isArray(chunk.proof),'Invalid checkpoint chunk')
 let i=chunk.index,n=m.count,height=0
 const expected=i===n-1?m.byteLength-(n-1)*H3_CHECKPOINT_CHUNK_BYTES:H3_CHECKPOINT_CHUNK_BYTES
 const bytes=bounded(chunk.bytes,expected,true);let hashValue=leaf(i,bytes)
 while(n>1){check(height<chunk.proof.length,'Incomplete checkpoint chunk proof');const sibling=digest(chunk.proof[height++]);if(i%2)hashValue=node(sibling,hashValue);else {if(i===n-1)check(sibling===hashValue,'Noncanonical duplicated checkpoint leaf');hashValue=node(hashValue,sibling)}i=Math.floor(i/2);n=Math.ceil(n/2)}
 check(height===chunk.proof.length&&hashValue===m.root,'Invalid checkpoint chunk proof');return bytes
}
type Roster=Readonly<{accounts:readonly string[];keys:readonly string[];digest:string;epoch:bigint}>
function roster(genesis:PqH3Genesis,epoch:bigint,keys:readonly Uint8Array[]):Roster{
 check(coordinate(epoch)&&Array.isArray(keys)&&keys.length===4,'Invalid checkpoint roster')
 const accounts:string[]=[],canonical:string[]=[];for(const k of keys){const key=bounded(k,KEY,true),account=pqH3Address(key);check(!accounts.length||account>accounts.at(-1)!,'Unordered or duplicate checkpoint roster');accounts.push(account);canonical.push(bytesToHex(key))}
 return Object.freeze({accounts:Object.freeze(accounts),keys:Object.freeze(canonical),epoch,digest:hash(['h3-roster:v1',genesis.chainId,epoch,canonical.map(hexToBytes)])})
}
export type H3CheckpointAnchor=Readonly<{chainId:string;height:bigint;blockId:string;id:string;epoch:bigint;rosterDigest:string}>
type AnchorAuthority={genesis:PqH3Genesis;roster:Roster;rootId:string;rootHeight:bigint}
const anchors=new WeakMap<object,AnchorAuthority>()
function authority(anchor:H3CheckpointAnchor){const a=anchors.get(anchor);check(a,'Independently authenticated checkpoint roster required');return a!}
function anchor(genesis:PqH3Genesis,height:bigint,blockId:string,id:string,next:Roster,rootId=id,rootHeight=height):H3CheckpointAnchor{
 const a=Object.freeze({chainId:genesis.chainId,height,blockId,id,epoch:next.epoch,rosterDigest:next.digest});anchors.set(a,{genesis,roster:next,rootId,rootHeight});return a
}
/** This is deliberately not a parser for persisted/remote anchor data. The
 * supplied certificate AND next roster must originate from local verified
 * replay at the configured historical boundary. The owner of that replay is
 * responsible for confirming the certificate belongs to its current tip. */
export function createH3CheckpointReplayAnchor(genesis:PqH3Genesis,certificate:VerifiedH3Certificate,next:H3MembershipRoster){
 assertPinnedPqH3Genesis(genesis);h3CertificateBytes(certificate)
 const policy=genesis.validatorPolicy,height=certificate.block.index
 check(policy&&certificate.block.chainId===genesis.chainId&&coordinate(height)&&isH3MembershipRoster(next)&&next.origin===genesis&&next.height===height+1n&&(height+1n)%BigInt(policy.epochBlocks)===0n,'Checkpoint anchor must be independently replayed epoch boundary')
 const r=roster(genesis,(height+1n)/BigInt(policy!.epochBlocks),next.committee.map(a=>hexToBytes(next.committeeKeys[a])))
 check(r.digest===next.rosterDigest,'Checkpoint anchor roster mismatch')
 return anchor(genesis,height,certificate.block.id,hash(['h3-local-checkpoint-anchor:v1',genesis.chainId,height,certificate.block.id,r.digest]),r)
}
/** For a trusted local ledger that already independently executed the exact
 * record, recheck its finality and derive the anchor from the ledger's branded
 * current and next proof contexts. Does not itself execute historic state. */
export function createH3CheckpointAnchorFromReplayRecord(genesis:PqH3Genesis,record:{block:Uint8Array;round:bigint;certificate:Uint8Array},current:H3MembershipRoster,next:H3MembershipRoster){
 assertPinnedPqH3Genesis(genesis);const policy=genesis.validatorPolicy,block=inspectH3BlockIdentity(genesis,record.block),height=block.index
 check(policy&&isH3MembershipRoster(current)&&current.origin===genesis&&current.height===height&&isH3MembershipRoster(next)&&next.origin===genesis&&next.height===height+1n&&(height+1n)%BigInt(policy.epochBlocks)===0n,'Checkpoint anchor requires actual adjacent replay contexts')
 verifyH3PrecommitProofForBlockScope(current,{index:height,round:record.round,blockId:block.id},record.certificate)
 const r=roster(genesis,(height+1n)/BigInt(policy!.epochBlocks),next.committee.map(a=>hexToBytes(next.committeeKeys[a])))
 check(r.digest===next.rosterDigest,'Checkpoint anchor roster mismatch')
 return anchor(genesis,height,block.id,hash(['h3-local-checkpoint-anchor:v1',genesis.chainId,height,block.id,r.digest]),r)
}
export type H3CheckpointDescriptor=Readonly<{height:bigint;blockId:string;nextKeys:readonly string[];state:H3CheckpointCommitment}>
type Parsed={descriptor:H3CheckpointDescriptor;next:Roster;bytes:Uint8Array;boundary:boolean;id:string}
function encode(anchorValue:H3CheckpointAnchor,d:H3CheckpointDescriptor):Parsed{
 const a=authority(anchorValue),g=a.genesis,epochBlocks=BigInt(g.validatorPolicy!.epochBlocks),end=(anchorValue.epoch+1n)*epochBlocks-1n
 check(exact(d,['height','blockId','nextKeys','state'])&&coordinate(d.height)&&d.height>anchorValue.height&&d.height<=end,'Checkpoint skips authenticated epoch or rolls back')
 assertPqH3Id(d.blockId,'block');const boundary=d.height===end
 check(Array.isArray(d.nextKeys)&&d.nextKeys.length===4&&d.nextKeys.every(k=>typeof k==='string'&&/^[0-9a-f]{5184}$/.test(k)),'Invalid next checkpoint roster keys')
 const next=roster(g,boundary?anchorValue.epoch+1n:anchorValue.epoch,d.nextKeys.map(hexToBytes))
 const changed=a.roster.accounts.filter(x=>!next.accounts.includes(x)).length
 check(boundary?changed<=1:changed===0,'Checkpoint roster changed outside permitted epoch transition')
 const state=commitment(d.state),descriptor=Object.freeze({height:d.height,blockId:d.blockId,nextKeys:next.keys,state})
 const bytes=encodeValue(['h3-post-state-checkpoint:v1',g.chainId,anchorValue.id,d.height,d.blockId,anchorValue.epoch,a.roster.digest,next.digest,next.keys.map(hexToBytes),H3_CHECKPOINT_SCHEMA,state.byteLength,state.count,hexToBytes(state.root)],limits)
 return {descriptor,next,bytes,boundary,id:hash(['h3-checkpoint-id:v1',bytes])}
}
/** Deterministic id depends on signed descriptor, never quorum subset or
 * alternative signature bytes. All honest validators derive the same anchor. */
export function h3CheckpointSigningBytes(anchor:H3CheckpointAnchor,d:H3CheckpointDescriptor){return encode(anchor,d).bytes}
export type H3CheckpointSignature=readonly [number,Uint8Array]
/** Single authenticated vote checked against independently known prior roster
 * and exact locally reconstructed descriptor. Never grants state authority. */
export function verifyH3CheckpointSignature(anchorValue:H3CheckpointAnchor,d:H3CheckpointDescriptor,entry:H3CheckpointSignature,account?:string){
 const a=authority(anchorValue),g=a.genesis,p=encode(anchorValue,d);check(Array.isArray(entry)&&entry.length===2&&Number.isInteger(entry[0])&&entry[0]>=0&&entry[0]<4&&(account===undefined||a.roster.accounts[entry[0]]===account),'Invalid checkpoint signer slot')
 const signature=bounded(entry[1],SIG,true),preimage=createPqH3SignaturePreimage('checkpoint',g.chainId,p.bytes,g.addresses.validators)
 check(ml_dsa87.verify(signature,preimage,hexToBytes(a.roster.keys[entry[0]]),{context:pqH3SignatureContext(g.chainId)}),'Invalid checkpoint vote signature');return Object.freeze([entry[0],signature] as const)
}
export function encodeH3CheckpointCertificate(anchor:H3CheckpointAnchor,d:H3CheckpointDescriptor,signatures:readonly H3CheckpointSignature[]){
 const p=encode(anchor,d);return encodeValue(['h3-checkpoint-certificate:v1',p.bytes,signatures],limits)
}
export type VerifiedH3Checkpoint=Readonly<{chainId:string;id:string;height:bigint;blockId:string;state:H3CheckpointCommitment;nextRosterDigest:string;boundary:boolean}>
const certified=new WeakMap<object,{anchor:H3CheckpointAnchor;parsed:Parsed}>()
/** `minimum` is the independently retained monotonic floor, not a peer value.
 * Equal height only accepted for exact known block; callers also preserve the
 * prior checkpoint ID separately for same-height state conflicts. */
export function verifyH3CheckpointCertificate(anchorValue:H3CheckpointAnchor,wire:Uint8Array,minimum?:{height:bigint;blockId:string;checkpointId?:string}){
 const a=authority(anchorValue),g=a.genesis,r=bounded(wire,H3_CHECKPOINT_MAX_PROOF_BYTES),decoded=decodeValue(r,limits)
 check(Array.isArray(decoded)&&decoded.length===3&&decoded[0]==='h3-checkpoint-certificate:v1'&&Array.isArray(decoded[2])&&decoded[2].length===3&&same(encodeValue(decoded,limits),r),'Noncanonical checkpoint certificate')
 const payload=bounded(decoded[1],H3_CHECKPOINT_MAX_PROOF_BYTES),d=decodeValue(payload,limits)
 check(Array.isArray(d)&&d.length===13&&d[0]==='h3-post-state-checkpoint:v1'&&d[1]===g.chainId&&d[2]===anchorValue.id&&d[5]===anchorValue.epoch&&d[6]===a.roster.digest&&d[9]===H3_CHECKPOINT_SCHEMA&&Array.isArray(d[8])&&d[8].length===4,'Invalid checkpoint descriptor scope')
 const p=encode(anchorValue,{height:d[3],blockId:d[4],nextKeys:d[8].map((k:unknown)=>bytesToHex(bounded(k,KEY,true))),state:{byteLength:d[10],count:d[11],root:bytesToHex(bounded(d[12],64,true))}})
 check(same(p.bytes,payload),'Noncanonical checkpoint descriptor');if(minimum){check(coordinate(minimum.height),'Invalid checkpoint rollback floor');assertPqH3Id(minimum.blockId,'block');if(minimum.checkpointId!==undefined)digest(minimum.checkpointId);check(p.descriptor.height>minimum.height||p.descriptor.height===minimum.height&&p.descriptor.blockId===minimum.blockId&&(minimum.checkpointId===undefined||minimum.checkpointId===p.id),'Checkpoint rollback or conflicting finalized state')}
 const preimage=createPqH3SignaturePreimage('checkpoint',g.chainId,p.bytes,g.addresses.validators);let previous=-1
 for(const entry of decoded[2]){check(Array.isArray(entry)&&entry.length===2&&Number.isInteger(entry[0])&&entry[0]>previous&&entry[0]<4,'Invalid checkpoint quorum slot');previous=entry[0];check(ml_dsa87.verify(bounded(entry[1],SIG,true),preimage,hexToBytes(a.roster.keys[entry[0]]),{context:pqH3SignatureContext(g.chainId)}),'Invalid checkpoint quorum signature')}
 const result=Object.freeze({chainId:g.chainId,id:p.id,height:p.descriptor.height,blockId:p.descriptor.blockId,state:p.descriptor.state,nextRosterDigest:p.next.digest,boundary:p.boundary});certified.set(result,{anchor:anchorValue,parsed:p});return result
}
export function advanceH3CheckpointAnchor(previous:H3CheckpointAnchor,proof:VerifiedH3Checkpoint){
 const a=authority(previous),entry=certified.get(proof);check(entry?.anchor===previous&&entry.parsed.boundary,'Verified consecutive epoch-boundary checkpoint required');return anchor(a.genesis,proof.height,proof.blockId,proof.id,entry!.parsed.next,a.rootId,a.rootHeight)
}
/** Canonical root artifact, usable ONLY with independent external `expectedId`.
 * Do not infer this id from incoming storage; it must originate from previously
 * verified replay or a reviewed/pinned release trust root. */
export function h3CheckpointRootBytes(value:H3CheckpointAnchor){
 const a=authority(value),g=a.genesis,expected=hash(['h3-local-checkpoint-anchor:v1',g.chainId,value.height,value.blockId,a.roster.digest]);check(expected===value.id,'Only initial independently established root is exportable')
 return encodeValue(['h3-checkpoint-root:v1',g.chainId,value.height,value.blockId,a.roster.keys.map(hexToBytes)],limits)
}
export function openH3CheckpointRoot(genesis:PqH3Genesis,input:Uint8Array,expectedId:string){
 assertPinnedPqH3Genesis(genesis);digest(expectedId);const raw=bounded(input,H3_CHECKPOINT_MAX_PROOF_BYTES),d=decodeValue(raw,limits),policy=genesis.validatorPolicy
 check(policy&&Array.isArray(d)&&d.length===5&&d[0]==='h3-checkpoint-root:v1'&&d[1]===genesis.chainId&&coordinate(d[2])&&(d[2]+1n)%BigInt(policy.epochBlocks)===0n&&Array.isArray(d[4])&&same(raw,encodeValue(d,limits)),'Invalid canonical checkpoint root')
 assertPqH3Id(d[3],'block');const r=roster(genesis,(d[2]+1n)/BigInt(policy!.epochBlocks),d[4]);check(hash(['h3-local-checkpoint-anchor:v1',genesis.chainId,d[2],d[3],r.digest])===expectedId,'Independent checkpoint root pin mismatch')
 return anchor(genesis,d[2],d[3],expectedId,r)
}
/** An internal verifier capability for the precise current roster/context of
 * a genuinely checked checkpoint; cannot be obtained from raw JSON. */
export function h3CheckpointCertifiedContext(genesis:PqH3Genesis,proof:VerifiedH3Checkpoint){
 const e=certified.get(proof);check(e&&authority(e.anchor).genesis===genesis,'Locally authenticated checkpoint proof required');const a=authority(e!.anchor)
 return {height:proof.height,blockId:proof.blockId,current:a.roster,next:e!.parsed.next}
}
/** State only becomes eligible for restore after reconstructing the exact
 * signed byte commitment. The worker must still validate independent full
 * state invariants before accepting it. */
export function h3CheckpointAuthenticatedState(genesis:PqH3Genesis,proof:VerifiedH3Checkpoint,input:Uint8Array){
 const verified=h3CheckpointCertifiedContext(genesis,proof),raw=bounded(input,64*1024*1024),m=h3CheckpointChunks(raw).manifest
 check(m.root===proof.state.root&&m.byteLength===proof.state.byteLength&&m.count===proof.state.count,'Checkpoint state commitment mismatch')
 const codec={maxBytes:64*1024*1024,maxDepth:32,maxNodes:2000000},state=decodeValue(raw,codec)
 check(same(encodeValue(state,codec),raw),'Noncanonical authenticated checkpoint state')
 return {state,raw,context:verified}
}

/** Both independently reviewed public root ID and activation boundary must be
 * configured; subsequent epoch anchors retain that precise lineage. */
export function isConfiguredH3CheckpointAnchor(value:H3CheckpointAnchor){const a=authority(value);return H3_PUBLIC_CHECKPOINT_ACTIVATION_HEIGHT!==undefined&&H3_PUBLIC_CHECKPOINT_ROOT_ID!==undefined&&a.rootHeight===H3_PUBLIC_CHECKPOINT_ACTIVATION_HEIGHT&&a.rootId===H3_PUBLIC_CHECKPOINT_ROOT_ID}

export const H3_CHECKPOINT_CACHE_MAX_BYTES=128*1024*1024
const cacheLimits={maxBytes:H3_CHECKPOINT_CACHE_MAX_BYTES,maxDepth:12,maxNodes:500000}
export function h3LocalCheckpointRootId(genesis:PqH3Genesis){const p=(globalThis as typeof globalThis & {process?:{versions?:{node?:string};env?:Record<string,string|undefined>}}).process;return genesis.chainId===publicChainId?H3_PUBLIC_CHECKPOINT_ROOT_ID:p?.versions?.node?p.env?.LEOFCOIN_H3_SYNTHETIC_CHECKPOINT_ROOT:undefined}
export function encodeH3CheckpointCacheBundle({root,proofs,chunks}:{root:Uint8Array;proofs:readonly Uint8Array[];chunks:readonly H3CheckpointChunk[]}){return encodeValue(['h3-checkpoint-cache:v1',root,proofs,chunks],cacheLimits)}
type VerifiedCacheAuthority={genesis:PqH3Genesis;rootHash:string;boundaryCount:number;boundaryHashes:readonly string[];anchor:H3CheckpointAnchor}
const verifiedCaches=new WeakMap<object,VerifiedCacheAuthority>()
export function verifyH3CheckpointCacheBundle(genesis:PqH3Genesis,wire:Uint8Array,previous?:object){
 const pin=h3LocalCheckpointRootId(genesis),MAX_STATE=64*1024*1024,MAX_PROOFS=64*1024*1024
 check(pin&&wire instanceof Uint8Array&&wire.length>0&&wire.length<=H3_CHECKPOINT_CACHE_MAX_BYTES,'Independently configured checkpoint cache unavailable')
 const value=decodeValue(wire,cacheLimits)
 check(Array.isArray(value)&&value.length===4&&value[0]==='h3-checkpoint-cache:v1'&&Array.isArray(value[2])&&value[2].length>0&&Array.isArray(value[3])&&same(encodeValue(value,cacheLimits),wire),'Noncanonical checkpoint cache bundle')
 const [,root,proofs,chunks]=value as [string,Uint8Array,Uint8Array[],H3CheckpointChunk[]];let anchor=openH3CheckpointRoot(genesis,root,pin!),proof:VerifiedH3Checkpoint|undefined,total=0,start=0;const hashes:string[]=[]
 if(genesis.chainId===publicChainId)check(isConfiguredH3CheckpointAnchor(anchor),'Public checkpoint root not configured')
 // The cache itself is never authority across restart. Within this process,
 // reuse only the privately branded verified boundary prefix if every exact
 // certificate digest and independent root remains identical. No repeated PQ
 // verification of already verified epoch certificates on every new block.
 for(const raw of proofs){check(raw instanceof Uint8Array&&raw.length>0&&raw.length<=H3_CHECKPOINT_MAX_PROOF_BYTES&&(total+=raw.length)<=MAX_PROOFS,'Checkpoint proof cache exceeds local budget');hashes.push(bytesToHex(sha3_512(raw)))}
 const rootHash=bytesToHex(sha3_512(root)),prior=previous&&verifiedCaches.get(previous)
 if(prior?.genesis===genesis&&prior.rootHash===rootHash&&prior.boundaryCount<proofs.length&&prior.boundaryHashes.every((v,i)=>hashes[i]===v)){anchor=prior.anchor;start=prior.boundaryCount}
 for(let i=start;i<proofs.length;i++){
  proof=verifyH3CheckpointCertificate(anchor,proofs[i])
  if(i<proofs.length-1){check(proof.boundary,'Historical checkpoint cache proof must be epoch boundary');anchor=advanceH3CheckpointAnchor(anchor,proof)}
 }
 check(proof&&proof.state.byteLength<=MAX_STATE&&chunks.length===proof.state.count,'Checkpoint state exceeds local cache budget or missing chunks')
 const assembled=new Uint8Array(proof!.state.byteLength);let offset=0
 for(let i=0;i<chunks.length;i++){check(chunks[i]?.index===i,'Unordered checkpoint cache chunk');const bytes=verifyH3CheckpointChunk(proof!.state,chunks[i]);assembled.set(bytes,offset);offset+=bytes.length}
 const authenticated=h3CheckpointAuthenticatedState(genesis,proof!,assembled)
 const result={root,proofs,chunks,proof:proof!,authenticated},boundaryCount=proof!.boundary?proofs.length:proofs.length-1,boundaryAnchor=proof!.boundary?advanceH3CheckpointAnchor(anchor,proof!):anchor
 verifiedCaches.set(result,{genesis,rootHash,boundaryCount,boundaryHashes:Object.freeze(hashes.slice(0,boundaryCount)),anchor:boundaryAnchor});return result
}
