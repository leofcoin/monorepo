/** Compact H3 fixed-roster proof boundary. This verifies canonical body,
 * ancestry and signatures; it does not authorize signing or execute state. */
import {encodeValue,decodeValue} from '@leofcoin/binary'
import {ml_dsa87} from '@noble/post-quantum/ml-dsa.js'
import {bytesToHex,hexToBytes} from '@noble/hashes/utils.js'
import {PQ_H3_NETWORK,PQ_H3_SCHEME,PQ_H3_ID_PREFIX,PQ_H3_MAX_BLOCK_TRANSACTIONS,assertPqH3Id,pqH3ContentId,createPqH3SignaturePreimage,pqH3SignatureContext,type PqH3SignaturePurpose} from './pq-h3-profile.js'
import {assertPinnedPqH3Genesis,pqH3GenesisValidatorKey,type PqH3Genesis} from './pq-h3-genesis.js'
import {verifiedH3TransactionBytes,type VerifiedH3Transaction} from './pq-h3-transactions.js'
import {isH3MembershipRoster,restoreH3CheckpointPriorRoster,type H3MembershipRoster} from './pq-h3-validator-admission.js'
import {pqH3BoundPublicKey} from './pq-h3-address.js'
import {h3CheckpointCertifiedContext,type VerifiedH3Checkpoint} from './pq-h3-checkpoint.js'
import {verifyH3Transaction} from './pq-h3-transactions.js'
export const H3_MAX_BLOCK_BYTES=16*1024,H3_MAX_VOTE_BYTES=8192,H3_MAX_CERTIFICATE_BYTES=32*1024,H3_MAX_BLOCK_TRANSACTIONS=PQ_H3_MAX_BLOCK_TRANSACTIONS
export const H3_QUORUM=3
const SIG_BYTES=4627,MAX_COORD=0xffffffffffffffffn,QUORUM=H3_QUORUM
const kinds=['proposal','prevote','precommit'] as const
export type H3VoteKind=typeof kinds[number]
export type H3VoteScope=Readonly<{index:bigint;round:bigint;blockId:string}>
export type H3ProofSigner=Readonly<{network:typeof PQ_H3_NETWORK;scheme:typeof PQ_H3_SCHEME;chainId:string|undefined;selectedAccount:string;locked:boolean;signPreimage(purpose:Exclude<PqH3SignaturePurpose,'transaction'>,bytes:Uint8Array,validatorContract?:string):Uint8Array|Promise<Uint8Array>}>
export type H3BlockHeader=Readonly<{index:bigint;previousHash:string;timestamp:number;producer:string;transactionIds:readonly string[]}>
export type VerifiedH3Block=Readonly<H3BlockHeader & {chainId:string;id:string}>
export type VerifiedH3Vote=Readonly<H3VoteScope & {kind:H3VoteKind;chainId:string;from:string}>
export type VerifiedH3Certificate=Readonly<{block:VerifiedH3Block;round:bigint;signers:readonly string[]}>
export type VerifiedH3PrevoteProof=Readonly<H3VoteScope & {chainId:string;signers:readonly string[]}>
const blockWire=new WeakMap<object,Uint8Array>(),voteWire=new WeakMap<object,Uint8Array>(),certWire=new WeakMap<object,Uint8Array>(),prevoteWire=new WeakMap<object,Uint8Array>()
const same=(a:Uint8Array,b:Uint8Array)=>a.length===b.length&&a.every((v,i)=>v===b[i])
const check=(x:unknown,msg:string)=>{if(!x)throw new TypeError(msg)}
const coord=(x:unknown):x is bigint=>typeof x==='bigint'&&x>=0n&&x<=MAX_COORD
const limits=(maxBytes:number)=>({maxBytes,maxDepth:8,maxNodes:96})
function bytes(x:unknown,max:number,exact=false){if(!(x instanceof Uint8Array)||!x.length||(exact?x.length!==max:x.length>max))throw new TypeError('Invalid bounded H3 proof bytes');return Uint8Array.from(x)}
function idBytes(id:string,kind:'block'|'transaction'){return hexToBytes(assertPqH3Id(id,kind).slice((PQ_H3_ID_PREFIX+kind+':').length))}
function rawId(input:unknown,kind:'block'|'transaction'){return PQ_H3_ID_PREFIX+kind+':'+bytesToHex(bytes(input,64,true))}
type H3ProofContext=PqH3Genesis|H3MembershipRoster
function proofContext(genesis:H3ProofContext,index?:bigint){
 if(isH3MembershipRoster(genesis)){assertPinnedPqH3Genesis(genesis.origin);check(index===undefined||genesis.height===index,'H3 proof context height mismatch');return}
 assertPinnedPqH3Genesis(genesis);check(!genesis.validatorPolicy,'H3 admission profile requires dynamic consensus')
}
const verifiedRosters=new WeakMap<object,string|null>()
function rosterId(genesis:H3ProofContext){return isH3MembershipRoster(genesis)?genesis.rosterDigest:null}
function rememberRoster(genesis:H3ProofContext,value:object){verifiedRosters.set(value,rosterId(genesis))}
function requireRoster(genesis:H3ProofContext,value:object){check(verifiedRosters.has(value)&&verifiedRosters.get(value)===rosterId(genesis),'H3 verified proof roster mismatch')}
function proofFields(genesis:H3ProofContext,fields:unknown[]){return isH3MembershipRoster(genesis)?[...fields,hexToBytes(genesis.rosterDigest)]:fields}
function proofShape(genesis:H3ProofContext,fields:unknown[],length:number){
 return fields.length===length+(isH3MembershipRoster(genesis)?1:0)&&(!isH3MembershipRoster(genesis)||fields[length] instanceof Uint8Array&&same(fields[length] as Uint8Array,hexToBytes(genesis.rosterDigest)))
}
function member(genesis:H3ProofContext,index:unknown):string {proofContext(genesis);if(typeof index!=='number'||!Number.isInteger(index)||index<0||index>=genesis.committee.length||Object.is(index,-0))throw new TypeError('Invalid H3 roster index');return genesis.committee[index]}
function slot(genesis:H3ProofContext,account:string){proofContext(genesis);const i=genesis.committee.indexOf(account);if(i<0)throw new TypeError('H3 account not in pinned roster');return i}
function getWire(map:WeakMap<object,Uint8Array>,value:object){const raw=map.get(value);if(!raw)throw new TypeError('Locally verified H3 proof required');return Uint8Array.from(raw)}
export const h3BlockBytes=(v:VerifiedH3Block)=>getWire(blockWire,v)
export const h3VoteBytes=(v:VerifiedH3Vote)=>getWire(voteWire,v)
export const h3CertificateBytes=(v:VerifiedH3Certificate)=>getWire(certWire,v)
export const h3PrevoteProofBytes=(v:VerifiedH3PrevoteProof)=>getWire(prevoteWire,v)
export function h3DesignatedProposer(genesis:H3ProofContext,index:bigint,round:bigint){proofContext(genesis,index);check(coord(index)&&coord(round),'Invalid H3 coordinates');return genesis.committee[Number((index+round)%4n)]}
function scopeCheck(genesis:H3ProofContext,kind:H3VoteKind,scope:H3VoteScope){proofContext(genesis,scope?.index);check(kinds.includes(kind)&&scope&&coord(scope.index)&&coord(scope.round),'Invalid H3 vote scope');if(scope.blockId==='nil')check(kind!=='proposal','Nil H3 proposal prohibited');else assertPqH3Id(scope.blockId,'block')}
function preimage(genesis:H3ProofContext,purpose:Exclude<PqH3SignaturePurpose,'transaction'>,unsigned:Uint8Array){return createPqH3SignaturePreimage(purpose,genesis.chainId,unsigned,purpose==='producer'?undefined:genesis.addresses.validators)}
function verifyH3RosterSignature(genesis:H3ProofContext,from:string,purpose:Exclude<PqH3SignaturePurpose,'transaction'>,unsigned:Uint8Array,signature:Uint8Array) {
 proofContext(genesis);const publicKey=isH3MembershipRoster(genesis)?pqH3BoundPublicKey(from,hexToBytes(genesis.committeeKeys[member(genesis,slot(genesis,from))])):pqH3GenesisValidatorKey(genesis,from);check(ml_dsa87.verify(bytes(signature,SIG_BYTES,true),preimage(genesis,purpose,unsigned),publicKey,{context:pqH3SignatureContext(genesis.chainId)}),'Invalid H3 roster signature')
}
async function signH3RosterProof(genesis:H3ProofContext,from:string,purpose:Exclude<PqH3SignaturePurpose,'transaction'>,unsigned:Uint8Array,signer:H3ProofSigner){
 // Internal proof helpers require callers to have validated their exact unsigned frame.
 const valid=()=>check(signer&&signer.network===PQ_H3_NETWORK&&signer.scheme===PQ_H3_SCHEME&&signer.chainId===genesis.chainId&&signer.selectedAccount===from&&!signer.locked&&typeof signer.signPreimage==='function','Matching explicit H3 signer required')
 valid();const snap=bytes(unsigned,128*1024),signature=bytes(await signer.signPreimage(purpose,preimage(genesis,purpose,snap),purpose==='producer'?undefined:genesis.addresses.validators),SIG_BYTES,true)
 valid();verifyH3RosterSignature(genesis,from,purpose,snap,signature);return signature
}
export function encodeH3UnsignedBlock(genesis:H3ProofContext,h:H3BlockHeader){
 proofContext(genesis,h?.index);check(h&&coord(h.index)&&Number.isSafeInteger(h.timestamp)&&h.timestamp>=0&&!Object.is(h.timestamp,-0),'Invalid H3 block header')
 check(Array.isArray(h.transactionIds)&&h.transactionIds.length<=H3_MAX_BLOCK_TRANSACTIONS&&new Set(h.transactionIds).size===h.transactionIds.length,'Invalid H3 block transaction IDs')
 check((h.index===0n)===(h.previousHash==='0x0'),'Invalid H3 block parent position')
 return encodeValue(proofFields(genesis,['h3-block:v1',h.index,h.previousHash==='0x0'?null:idBytes(h.previousHash,'block'),h.timestamp,slot(genesis,h.producer),h.transactionIds.map(id=>idBytes(id,'transaction'))]),limits(H3_MAX_BLOCK_BYTES))
}
export function decodeH3UnsignedBlock(genesis:H3ProofContext,input:Uint8Array):H3BlockHeader{
 const raw=bytes(input,H3_MAX_BLOCK_BYTES),d=decodeValue(raw,limits(H3_MAX_BLOCK_BYTES))
 if(!Array.isArray(d)||!proofShape(genesis,d,6)||d[0]!=='h3-block:v1'||!Array.isArray(d[5]))throw new TypeError('Invalid H3 block frame')
 const h={index:d[1],previousHash:d[2]===null?'0x0':rawId(d[2],'block'),timestamp:d[3],producer:member(genesis,d[4]),transactionIds:Object.freeze(d[5].map(x=>rawId(x,'transaction')))}
 check(same(encodeH3UnsignedBlock(genesis,h),raw),'Noncanonical H3 block');return Object.freeze(h)
}
function validateBody(genesis:H3ProofContext,h:H3BlockHeader,parent:VerifiedH3Certificate|null,txs:readonly VerifiedH3Transaction[]){
 if(parent===null)check(h.index===0n&&h.previousHash==='0x0'&&!h.transactionIds.length,'Invalid H3 genesis block')
 else{h3CertificateBytes(parent);check(parent.block.chainId===genesis.chainId&&h.index===parent.block.index+1n&&h.previousHash===parent.block.id&&h.timestamp>=parent.block.timestamp,'Invalid H3 certified ancestry')}
 check(Array.isArray(txs)&&txs.length===h.transactionIds.length,'Invalid H3 body count')
 const seen=new Set<string>(),nonces=new Set<string>(),ids=new Set(h.transactionIds)
 txs.forEach((tx,i)=>{verifiedH3TransactionBytes(tx);const key=tx.from+':'+tx.nonce;check(tx.chainId===genesis.chainId&&tx.id===h.transactionIds[i]&&!nonces.has(key)&&tx.dependsOn.every(dep=>!ids.has(dep)||seen.has(dep)),'Invalid H3 body reference or dependency order');seen.add(tx.id);nonces.add(key)})
}
function parseH3SignedBlock(genesis:H3ProofContext,input:Uint8Array){
 proofContext(genesis)
 const wire=bytes(input,H3_MAX_BLOCK_BYTES),d=decodeValue(wire,limits(H3_MAX_BLOCK_BYTES))
 if(!Array.isArray(d)||d.length!==3||d[0]!=='h3-signed-block:v1')throw new TypeError('Invalid H3 signed block')
 const unsigned=bytes(d[1],H3_MAX_BLOCK_BYTES),sig=bytes(d[2],SIG_BYTES,true),h=decodeH3UnsignedBlock(genesis,unsigned)
 check(same(encodeValue(['h3-signed-block:v1',unsigned,sig],limits(H3_MAX_BLOCK_BYTES)),wire),'Noncanonical H3 signed block')
 return {wire,unsigned,sig,h}
}
/** Canonical structure and derived ID only, NOT verified producer/body/ancestry,
 * not a local verification brand. A ledger must independently execute proof. */
export function inspectH3Block(genesis:H3ProofContext,input:Uint8Array):Readonly<H3BlockHeader & {id:string}>{
 const {wire,h}=parseH3SignedBlock(genesis,input)
 return Object.freeze({...h,id:pqH3ContentId('block',wire,genesis.chainId)})
}
/** Only a bounded, canonical wire identity. The unsigned roster slot is an
 * untrusted integer; execution must independently derive the roster and verify. */
export function inspectH3BlockIdentity(genesis:PqH3Genesis,input:Uint8Array):Readonly<{index:bigint;previousHash:string;id:string}>{
 assertPinnedPqH3Genesis(genesis)
 if(!genesis.validatorPolicy){const h=inspectH3Block(genesis,input);return Object.freeze({index:h.index,previousHash:h.previousHash,id:h.id})}
 const wire=bytes(input,H3_MAX_BLOCK_BYTES),d=decodeValue(wire,limits(H3_MAX_BLOCK_BYTES))
 check(Array.isArray(d)&&d.length===3&&d[0]==='h3-signed-block:v1','Invalid H3 signed block')
 const unsigned=bytes(d[1],H3_MAX_BLOCK_BYTES),sig=bytes(d[2],SIG_BYTES,true),h=decodeValue(unsigned,limits(H3_MAX_BLOCK_BYTES))
 check(Array.isArray(h)&&h.length===7&&h[0]==='h3-block:v1'&&coord(h[1])&&Number.isSafeInteger(h[3])&&h[3]>=0&&!Object.is(h[3],-0)&&typeof h[4]==='number'&&Number.isInteger(h[4])&&h[4]>=0&&h[4]<4&&!Object.is(h[4],-0)&&Array.isArray(h[5])&&h[5].length<=H3_MAX_BLOCK_TRANSACTIONS,'Invalid H3 admission block header')
 const previousHash=h[2]===null?'0x0':rawId(h[2],'block'),ids=h[5].map((x:unknown)=>rawId(x,'transaction'))
 bytes(h[6],64,true)
 check((h[1]===0n)===(previousHash==='0x0')&&new Set(ids).size===ids.length&&same(encodeValue(h,limits(H3_MAX_BLOCK_BYTES)),unsigned)&&same(encodeValue(['h3-signed-block:v1',unsigned,sig],limits(H3_MAX_BLOCK_BYTES)),wire),'Noncanonical H3 admission block')
 return Object.freeze({index:h[1],previousHash,id:pqH3ContentId('block',wire,genesis.chainId)})
}
/** Canonical structural time only. Never grants authority; use solely after
 * independent verified worker execution/proof or in a live verified proposal. */
export function inspectH3BlockTimestamp(genesis:PqH3Genesis,input:Uint8Array):number{
 inspectH3BlockIdentity(genesis,input)
 const signed=decodeValue(bytes(input,H3_MAX_BLOCK_BYTES),limits(H3_MAX_BLOCK_BYTES))
 const header=decodeValue(bytes(signed[1],H3_MAX_BLOCK_BYTES),limits(H3_MAX_BLOCK_BYTES))
 return header[3] as number
}
export function verifyH3Block(genesis:H3ProofContext,input:Uint8Array,parent:VerifiedH3Certificate|null,txs:readonly VerifiedH3Transaction[]):VerifiedH3Block{
 const {wire,unsigned,sig,h}=parseH3SignedBlock(genesis,input)
 validateBody(genesis,h,parent,txs);verifyH3RosterSignature(genesis,h.producer,'producer',unsigned,sig)
 const val=Object.freeze({...h,chainId:genesis.chainId,id:pqH3ContentId('block',wire,genesis.chainId)});blockWire.set(val,wire);rememberRoster(genesis,val);return val
}
export async function signH3Block(genesis:H3ProofContext,input:Uint8Array,parent:VerifiedH3Certificate|null,txs:readonly VerifiedH3Transaction[],signer:H3ProofSigner){
 const unsigned=bytes(input,H3_MAX_BLOCK_BYTES),h=decodeH3UnsignedBlock(genesis,unsigned),body=[...txs];validateBody(genesis,h,parent,body)
 const sig=await signH3RosterProof(genesis,h.producer,'producer',unsigned,signer)
 return verifyH3Block(genesis,encodeValue(['h3-signed-block:v1',unsigned,sig],limits(H3_MAX_BLOCK_BYTES)),parent,body)
}
export function encodeH3UnsignedVote(genesis:H3ProofContext,kind:H3VoteKind,scope:H3VoteScope,from:string){
 scopeCheck(genesis,kind,scope);if(kind==='proposal')check(from===h3DesignatedProposer(genesis,scope.index,scope.round),'Unexpected H3 proposer')
 return encodeValue(proofFields(genesis,['h3-vote:v1',kinds.indexOf(kind),scope.index,scope.round,scope.blockId==='nil'?null:idBytes(scope.blockId,'block'),slot(genesis,from)]),limits(H3_MAX_VOTE_BYTES))
}
function parseVote(genesis:H3ProofContext,kind:H3VoteKind,input:Uint8Array,scope:H3VoteScope){
 scopeCheck(genesis,kind,scope);const raw=bytes(input,H3_MAX_VOTE_BYTES),d=decodeValue(raw,limits(H3_MAX_VOTE_BYTES))
 if(!Array.isArray(d)||!proofShape(genesis,d,6)||d[0]!=='h3-vote:v1'||d[1]!==kinds.indexOf(kind)||d[2]!==scope.index||d[3]!==scope.round||(d[4]===null?'nil':rawId(d[4],'block'))!==scope.blockId)throw new TypeError('Invalid H3 vote scope')
 const from=member(genesis,d[5]);check(same(encodeH3UnsignedVote(genesis,kind,scope,from),raw),'Noncanonical H3 vote');return from
}
export function verifyH3Vote(genesis:H3ProofContext,kind:H3VoteKind,input:Uint8Array,scope:H3VoteScope):VerifiedH3Vote{
 const wire=bytes(input,H3_MAX_VOTE_BYTES),d=decodeValue(wire,limits(H3_MAX_VOTE_BYTES))
 if(!Array.isArray(d)||d.length!==3||d[0]!=='h3-signed-vote:v1')throw new TypeError('Invalid H3 signed vote')
 const unsigned=bytes(d[1],H3_MAX_VOTE_BYTES),sig=bytes(d[2],SIG_BYTES,true),from=parseVote(genesis,kind,unsigned,scope)
 check(same(encodeValue(['h3-signed-vote:v1',unsigned,sig],limits(H3_MAX_VOTE_BYTES)),wire),'Noncanonical H3 signed vote')
 verifyH3RosterSignature(genesis,from,kind,unsigned,sig)
 const val=Object.freeze({index:scope.index,round:scope.round,blockId:scope.blockId,kind,from,chainId:genesis.chainId});voteWire.set(val,wire);rememberRoster(genesis,val);return val
}
export async function signH3Vote(genesis:H3ProofContext,kind:H3VoteKind,input:Uint8Array,scope:H3VoteScope,signer:H3ProofSigner){
 const expected={...scope},unsigned=bytes(input,H3_MAX_VOTE_BYTES),from=parseVote(genesis,kind,unsigned,expected),sig=await signH3RosterProof(genesis,from,kind,unsigned,signer)
 return verifyH3Vote(genesis,kind,encodeValue(['h3-signed-vote:v1',unsigned,sig],limits(H3_MAX_VOTE_BYTES)),expected)
}
function proofFrame(genesis:H3ProofContext,kind:'prevote'|'precommit',scope:H3VoteScope,votes:readonly Uint8Array[]){
 scopeCheck(genesis,kind,scope);assertPqH3Id(scope.blockId,'block');check(Array.isArray(votes)&&votes.length===QUORUM,'Invalid H3 proof quorum')
 const entries=votes.map(raw=>{const vote=verifyH3Vote(genesis,kind,raw,scope),v=decodeValue(h3VoteBytes(vote),limits(H3_MAX_VOTE_BYTES));return [slot(genesis,vote.from),v[2]]})
 return encodeValue(proofFields(genesis,[kind==='prevote'?'h3-prevotes:v1':'h3-finality:v1',scope.index,scope.round,idBytes(scope.blockId,'block'),entries]),limits(H3_MAX_CERTIFICATE_BYTES))
}
function parseProof(genesis:H3ProofContext,kind:'prevote'|'precommit',scope:H3VoteScope,input:Uint8Array){
 scopeCheck(genesis,kind,scope);assertPqH3Id(scope.blockId,'block')
 const wire=bytes(input,H3_MAX_CERTIFICATE_BYTES),d=decodeValue(wire,limits(H3_MAX_CERTIFICATE_BYTES))
 if(!Array.isArray(d)||!proofShape(genesis,d,5)||d[0]!== (kind==='prevote'?'h3-prevotes:v1':'h3-finality:v1')||d[1]!==scope.index||d[2]!==scope.round||rawId(d[3],'block')!==scope.blockId||!Array.isArray(d[4])||d[4].length!==QUORUM||!same(encodeValue(d,limits(H3_MAX_CERTIFICATE_BYTES)),wire))throw new TypeError('Invalid H3 quorum proof scope')
 let previous=-1;const signers:string[]=[]
 for(const item of d[4]){
  if(!Array.isArray(item)||item.length!==2)throw new TypeError('Invalid H3 proof entry')
  const from=member(genesis,item[0]);check(item[0]>previous,'H3 proof duplicate or unordered signer');previous=item[0]
  verifyH3RosterSignature(genesis,from,kind,encodeH3UnsignedVote(genesis,kind,scope,from),bytes(item[1],SIG_BYTES,true));signers.push(from)
 }
 return {wire,signers:Object.freeze(signers)}
}
/** Verify the exact canonical precommit quorum for an already independently
 * executed block scope. This alone does NOT verify block bytes or state. */
export function verifyH3PrecommitProofForBlockScope(genesis:H3ProofContext,scope:H3VoteScope,input:Uint8Array){
 parseProof(genesis,'precommit',scope,input);return true
}
export function verifyH3Certificate(genesis:H3ProofContext,block:VerifiedH3Block,round:bigint,input:Uint8Array):VerifiedH3Certificate{
 h3BlockBytes(block);requireRoster(genesis,block);check(block.chainId===genesis.chainId,'Foreign H3 block')
 const p=parseProof(genesis,'precommit',{index:block.index,round,blockId:block.id},input),val=Object.freeze({block,round,signers:p.signers});certWire.set(val,p.wire);rememberRoster(genesis,val);return val
}
export function createH3Certificate(genesis:H3ProofContext,block:VerifiedH3Block,round:bigint,votes:readonly Uint8Array[]){
 h3BlockBytes(block);return verifyH3Certificate(genesis,block,round,proofFrame(genesis,'precommit',{index:block.index,round,blockId:block.id},votes))
}
export function verifyH3PrevoteProof(genesis:H3ProofContext,scope:H3VoteScope,input:Uint8Array):VerifiedH3PrevoteProof{
 const p=parseProof(genesis,'prevote',scope,input),val=Object.freeze({index:scope.index,round:scope.round,blockId:scope.blockId,chainId:genesis.chainId,signers:p.signers});prevoteWire.set(val,p.wire);rememberRoster(genesis,val);return val
}
export function createH3PrevoteProof(genesis:H3ProofContext,scope:H3VoteScope,votes:readonly Uint8Array[]){return verifyH3PrevoteProof(genesis,scope,proofFrame(genesis,'prevote',scope,votes))}

export const H3_MAX_ROUND_PROPOSAL_BYTES=48*1024
export type VerifiedH3RoundProposal=Readonly<H3VoteScope & {chainId:string;from:string;validRound:bigint|null;proof:VerifiedH3PrevoteProof|null}>
const roundWire=new WeakMap<object,Uint8Array>()
export const h3RoundProposalBytes=(v:VerifiedH3RoundProposal)=>getWire(roundWire,v)
export function encodeH3UnsignedRoundProposal(genesis:H3ProofContext,scope:H3VoteScope,from:string,validRound:bigint|null=null,proof:Uint8Array|null=null){
 scopeCheck(genesis,'proposal',scope);check(from===h3DesignatedProposer(genesis,scope.index,scope.round),'Unexpected H3 round proposer')
 if(validRound===null)check(proof===null,'Unexpected H3 prevote proof')
 else{check(coord(validRound)&&validRound<scope.round,'Invalid H3 valid round');verifyH3PrevoteProof(genesis,{index:scope.index,round:validRound,blockId:scope.blockId},bytes(proof,H3_MAX_CERTIFICATE_BYTES))}
 return encodeValue(proofFields(genesis,['h3-round-proposal:v1',scope.index,scope.round,idBytes(scope.blockId,'block'),slot(genesis,from),validRound,proof===null?null:bytes(proof,H3_MAX_CERTIFICATE_BYTES)]),limits(H3_MAX_ROUND_PROPOSAL_BYTES))
}
function parseRound(genesis:H3ProofContext,scope:H3VoteScope,input:Uint8Array){
 scopeCheck(genesis,'proposal',scope)
 const unsigned=bytes(input,H3_MAX_ROUND_PROPOSAL_BYTES),d=decodeValue(unsigned,limits(H3_MAX_ROUND_PROPOSAL_BYTES))
 if(!Array.isArray(d)||!proofShape(genesis,d,7)||d[0]!=='h3-round-proposal:v1'||d[1]!==scope.index||d[2]!==scope.round||rawId(d[3],'block')!==scope.blockId)throw new TypeError('Invalid H3 round scope')
 const from=member(genesis,d[4]),validRound=d[5],proofBytes=d[6]
 check(same(encodeH3UnsignedRoundProposal(genesis,scope,from,validRound,proofBytes),unsigned),'Noncanonical H3 round proposal')
 const proof=validRound===null?null:verifyH3PrevoteProof(genesis,{index:scope.index,round:validRound,blockId:scope.blockId},bytes(proofBytes,H3_MAX_CERTIFICATE_BYTES))
 return {unsigned,from,validRound:validRound as bigint|null,proof}
}
export function verifyH3RoundProposal(genesis:H3ProofContext,scope:H3VoteScope,input:Uint8Array):VerifiedH3RoundProposal{
 const wire=bytes(input,H3_MAX_ROUND_PROPOSAL_BYTES),d=decodeValue(wire,limits(H3_MAX_ROUND_PROPOSAL_BYTES))
 if(!Array.isArray(d)||d.length!==3||d[0]!=='h3-signed-round:v1')throw new TypeError('Invalid H3 signed round envelope')
 const p=parseRound(genesis,scope,bytes(d[1],H3_MAX_ROUND_PROPOSAL_BYTES)),sig=bytes(d[2],SIG_BYTES,true)
 check(same(encodeValue(['h3-signed-round:v1',p.unsigned,sig],limits(H3_MAX_ROUND_PROPOSAL_BYTES)),wire),'Noncanonical H3 signed round proposal')
 verifyH3RosterSignature(genesis,p.from,'round-proposal',p.unsigned,sig)
 const val=Object.freeze({index:scope.index,round:scope.round,blockId:scope.blockId,chainId:genesis.chainId,from:p.from,validRound:p.validRound,proof:p.proof});roundWire.set(val,wire);rememberRoster(genesis,val);return val
}
export async function signH3RoundProposal(genesis:H3ProofContext,scope:H3VoteScope,input:Uint8Array,signer:H3ProofSigner){
 const expected={...scope},p=parseRound(genesis,expected,input),signature=await signH3RosterProof(genesis,p.from,'round-proposal',p.unsigned,signer)
 return verifyH3RoundProposal(genesis,expected,encodeValue(['h3-signed-round:v1',p.unsigned,signature],limits(H3_MAX_ROUND_PROPOSAL_BYTES)))
}
/** Lock policy only; actual fresh state preview and durable vote authorization remain necessary. */
export function permitsH3Prevote(genesis:H3ProofContext,proposal:VerifiedH3RoundProposal,locked:VerifiedH3PrevoteProof|null,currentRound:bigint){
 proofContext(genesis,proposal.index);h3RoundProposalBytes(proposal);requireRoster(genesis,proposal)
 if(!coord(currentRound)||proposal.chainId!==genesis.chainId||proposal.round!==currentRound)return false
 if(locked===null)return true
 h3PrevoteProofBytes(locked);requireRoster(genesis,locked)
 if(locked.chainId!==genesis.chainId||locked.index!==proposal.index||locked.round>currentRound)return false
 return locked.blockId===proposal.blockId||(proposal.proof!==null&&proposal.validRound!==null&&proposal.validRound>locked.round)
}

/** Canonical structure only, for selecting an independently expected vote scope.
 * Call verifyH3Vote before using as authenticated evidence or signing authority. */
export function inspectH3Vote(genesis:H3ProofContext,input:Uint8Array):Readonly<VerifiedH3Vote>{
 const wire=bytes(input,H3_MAX_VOTE_BYTES),d=decodeValue(wire,limits(H3_MAX_VOTE_BYTES))
 if(!Array.isArray(d)||d.length!==3||d[0]!=='h3-signed-vote:v1')throw new TypeError('Invalid H3 signed vote')
 const unsigned=bytes(d[1],H3_MAX_VOTE_BYTES),signature=bytes(d[2],SIG_BYTES,true),v=decodeValue(unsigned,limits(H3_MAX_VOTE_BYTES))
 if(!Array.isArray(v)||!proofShape(genesis,v,6)||v[0]!=='h3-vote:v1'||typeof v[1]!=='number'||!Number.isInteger(v[1])||v[1]<0||v[1]>=kinds.length)throw new TypeError('Invalid H3 vote frame')
 const kind=kinds[v[1]],scope={index:v[2],round:v[3],blockId:v[4]===null?'nil':rawId(v[4],'block')},from=parseVote(genesis,kind,unsigned,scope)
 check(same(encodeValue(['h3-signed-vote:v1',unsigned,signature],limits(H3_MAX_VOTE_BYTES)),wire),'Noncanonical H3 signed vote')
 return Object.freeze({...scope,kind,chainId:genesis.chainId,from})
}
/** Unsigned structural round inspection, does not authorize or brand a proposal. */
export function inspectH3UnsignedRoundProposal(genesis:H3ProofContext,scope:H3VoteScope,input:Uint8Array){
 const p=parseRound(genesis,scope,input)
 return Object.freeze({from:p.from,validRound:p.validRound})
}

/** Old v1 record recovery only after a separately authenticated post-state
 * quorum bound that exact finalized block. Its own producer/body/finality are
 * checked independently; ancestry comes from the authenticated checkpoint. */
export function verifyH3CheckpointParent(genesis:PqH3Genesis,checkpoint:VerifiedH3Checkpoint,record:{block:Uint8Array;round:bigint;certificate:Uint8Array;transactions:readonly Uint8Array[]}){
 const auth=h3CheckpointCertifiedContext(genesis,checkpoint),context=restoreH3CheckpointPriorRoster(genesis,checkpoint),p=parseH3SignedBlock(context,record.block)
 const id=pqH3ContentId('block',p.wire,genesis.chainId),h=p.h
 check(id===auth.blockId&&h.index===auth.height&&Array.isArray(record.transactions)&&record.transactions.length===h.transactionIds.length,'Checkpoint finalized block scope mismatch')
 const txs=record.transactions.map(raw=>verifyH3Transaction(genesis,raw));check(txs.every((tx,i)=>tx.id===h.transactionIds[i]),'Checkpoint finalized transaction body mismatch')
 verifyH3RosterSignature(context,h.producer,'producer',p.unsigned,p.sig)
 const block=Object.freeze({...h,chainId:genesis.chainId,id});blockWire.set(block,p.wire);rememberRoster(context,block)
 return verifyH3Certificate(context,block,record.round,record.certificate)
}
