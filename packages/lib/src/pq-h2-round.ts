/** H2 justified proposal and prevote evidence. Cryptographic fixed-roster
 * boundary only; signing still requires durable round/lock authorization. */
import { encodeValue, decodeValue } from '@leofcoin/binary'
import { ml_dsa87 } from '@noble/post-quantum/ml-dsa.js'
import { bytesToHex, hexToBytes } from '@noble/hashes/utils.js'
import { fromBase58,toBase58 } from '@vandeurenglenn/typed-array-utils'
import { PQ_SIGNATURE_BYTES,pqPublicKey } from './pq.js'
import { assertPinnedPqH2Genesis,type PqH2Genesis } from './pq-h2-genesis.js'
import { PQ_H2_PROFILE,PQ_H2_NETWORK,PQ_H2_SCHEME,assertPqH2Id,createPqH2SignaturePreimage,pqH2SignatureContext } from './pq-h2-profile.js'
import { PQ_H2_MAX_VOTE_BYTES,verifyPqH2Vote,pqH2DesignatedProposer,type PqH2ConsensusSigner,type PqH2VoteScope } from './pq-h2-consensus.js'

export const PQ_H2_MAX_PREVOTE_PROOF_BYTES=64*1024
export const PQ_H2_MAX_ROUND_PROPOSAL_BYTES=96*1024
const MAX_COORDINATE=0xffffffffffffffffn
const proofLimits={maxBytes:PQ_H2_MAX_PREVOTE_PROOF_BYTES,maxDepth:8,maxNodes:64}
const proposalLimits={maxBytes:PQ_H2_MAX_ROUND_PROPOSAL_BYTES,maxDepth:8,maxNodes:64}
const same=(a:Uint8Array,b:Uint8Array)=>a.length===b.length&&a.every((v,i)=>v===b[i])
const check=(condition:unknown,message:string)=>{if(!condition)throw new Error(message)}
const coordinate=(n:unknown):n is bigint=>typeof n==='bigint'&&n>=0n&&n<=MAX_COORDINATE
const snapshot=(bytes:unknown,max:number)=>{
  if(!(bytes instanceof Uint8Array)||!bytes.length||bytes.length>max)throw new TypeError('Invalid bounded H2 round bytes')
  return Uint8Array.from(bytes)
}
const verifiedPrevotes=new WeakSet<object>(), verifiedProposals=new WeakSet<object>()
export type VerifiedPqH2PrevoteProof=Readonly<PqH2VoteScope & {chainId:string;signers:readonly string[];encoded:string}>
export type VerifiedPqH2RoundProposal=Readonly<PqH2VoteScope & {chainId:string;from:string;validRound:bigint|null;proof:VerifiedPqH2PrevoteProof|null;encoded:string}>
function validateScope(genesis:PqH2Genesis,scope:PqH2VoteScope) {
  assertPinnedPqH2Genesis(genesis)
  check(scope&&coordinate(scope.index)&&coordinate(scope.round),'Invalid independent H2 round coordinates')
  assertPqH2Id(scope.blockId,'block')
}
export function assertVerifiedPqH2PrevoteProof(value:unknown):asserts value is VerifiedPqH2PrevoteProof{
  if(!value||typeof value!=='object'||!verifiedPrevotes.has(value))throw new Error('Locally verified H2 prevote proof required')
}
export function assertVerifiedPqH2RoundProposal(value:unknown):asserts value is VerifiedPqH2RoundProposal{
  if(!value||typeof value!=='object'||!verifiedProposals.has(value))throw new Error('Locally verified H2 round proposal required')
}
export function pqH2PrevoteProofBytes(value:VerifiedPqH2PrevoteProof){
  assertVerifiedPqH2PrevoteProof(value);return hexToBytes(value.encoded)
}
export function pqH2RoundProposalBytes(value:VerifiedPqH2RoundProposal){
  assertVerifiedPqH2RoundProposal(value);return hexToBytes(value.encoded)
}
export function verifyPqH2PrevoteProof(genesis:PqH2Genesis,scope:PqH2VoteScope,input:Uint8Array):VerifiedPqH2PrevoteProof{
  validateScope(genesis,scope)
  const bytes=snapshot(input,PQ_H2_MAX_PREVOTE_PROOF_BYTES),d=decodeValue(bytes,proofLimits)
  if(!Array.isArray(d)||d.length!==8||d[0]!==PQ_H2_PROFILE||d[1]!=='prevote-certificate:v1'||d[2]!==genesis.chainId||
    d[3]!==genesis.addresses.validators||d[4]!==scope.index||d[5]!==scope.round||d[6]!==scope.blockId||
    !Array.isArray(d[7])||d[7].length!==3||!same(encodeValue(d,proofLimits),bytes))throw new Error('Invalid H2 prevote proof scope or quorum')
  const signers:string[]=[]
  for(const body of d[7]){
    const vote=verifyPqH2Vote(genesis,'prevote',body,scope)
    check(!signers.length||signers[signers.length-1]<vote.from,'Invalid H2 prevote proof order or duplicate member')
    signers.push(vote.from)
  }
  const value=Object.freeze({chainId:genesis.chainId,index:scope.index,round:scope.round,blockId:scope.blockId,
    signers:Object.freeze(signers),encoded:bytesToHex(bytes)})
  verifiedPrevotes.add(value);return value
}
export function createPqH2PrevoteProof(genesis:PqH2Genesis,scope:PqH2VoteScope,votes:readonly Uint8Array[]):VerifiedPqH2PrevoteProof{
  validateScope(genesis,scope);check(Array.isArray(votes)&&votes.length===3,'Invalid H2 prevote quorum')
  return verifyPqH2PrevoteProof(genesis,scope,encodeValue([PQ_H2_PROFILE,'prevote-certificate:v1',genesis.chainId,genesis.addresses.validators,
    scope.index,scope.round,scope.blockId,votes.map(v=>snapshot(v,PQ_H2_MAX_VOTE_BYTES))],proofLimits))
}
const roundFrame=(genesis:PqH2Genesis,scope:PqH2VoteScope,from:string,validRound:bigint|null,proof:Uint8Array|null,signature:string)=>
  encodeValue([PQ_H2_PROFILE,'round-proposal:v1',genesis.chainId,genesis.addresses.validators,scope.index,scope.round,scope.blockId,from,validRound,proof,signature],proposalLimits)
function signatures(s:unknown):Uint8Array{
  if(typeof s!=='string'||!s.length||s.length>6320||!/^[1-9A-HJ-NP-Za-km-z]+$/.test(s))throw new Error('Invalid H2 round signature encoding')
  const bytes=fromBase58(s)
  check(bytes.length===PQ_SIGNATURE_BYTES&&toBase58(bytes)===s,'Noncanonical H2 round signature')
  return bytes
}
function parse(genesis:PqH2Genesis,scope:PqH2VoteScope,input:Uint8Array){
  validateScope(genesis,scope)
  const bytes=snapshot(input,PQ_H2_MAX_ROUND_PROPOSAL_BYTES),d=decodeValue(bytes,proposalLimits)
  if(!Array.isArray(d)||d.length!==11||d[0]!==PQ_H2_PROFILE||d[1]!=='round-proposal:v1'||d[2]!==genesis.chainId||
    d[3]!==genesis.addresses.validators||d[4]!==scope.index||d[5]!==scope.round||d[6]!==scope.blockId||
    d[7]!==pqH2DesignatedProposer(genesis,scope.index,scope.round)||typeof d[10]!=='string'||!same(encodeValue(d,proposalLimits),bytes))
    throw new Error('Invalid H2 round proposal scope or designated proposer')
  const from=d[7] as string,validRound=d[8],proofBytes=d[9],signature=d[10] as string
  let proof:VerifiedPqH2PrevoteProof|null=null
  if(validRound===null)check(proofBytes===null,'Unexpected H2 valid-round proof')
  else {
    if(!coordinate(validRound)||validRound>=scope.round)throw new Error('Invalid H2 valid round')
    proof=verifyPqH2PrevoteProof(genesis,{index:scope.index,round:validRound,blockId:scope.blockId},proofBytes)
  }
  if(signature!=='')signatures(signature)
  const unsigned=roundFrame(genesis,scope,from,validRound,proof?pqH2PrevoteProofBytes(proof):null,'')
  const preimage=createPqH2SignaturePreimage('round-proposal',genesis.chainId,unsigned,genesis.addresses.validators)
  return {bytes,from,validRound:validRound as bigint|null,proof,signature,preimage}
}
/** Exact unsigned proposal content; no signature or vote authorization. */
export function createUnsignedPqH2RoundProposal(genesis:PqH2Genesis,scope:PqH2VoteScope,from:string,
  validRound:bigint|null=null,proof:Uint8Array|null=null):Uint8Array{
  validateScope(genesis,scope)
  const bytes=roundFrame(genesis,scope,from,validRound,proof,'')
  parse(genesis,scope,bytes);return bytes
}
export function pqH2RoundProposalSigningInput(genesis:PqH2Genesis,scope:PqH2VoteScope,input:Uint8Array):Uint8Array{
  return parse(genesis,scope,input).preimage
}
export function verifyPqH2RoundProposal(genesis:PqH2Genesis,scope:PqH2VoteScope,input:Uint8Array):VerifiedPqH2RoundProposal{
  const {bytes,from,validRound,proof,signature,preimage}=parse(genesis,scope,input)
  check(ml_dsa87.verify(signatures(signature),preimage,pqPublicKey(from),{context:pqH2SignatureContext(genesis.chainId)}),'Invalid H2 round proposal signature')
  const value=Object.freeze({chainId:genesis.chainId,index:scope.index,round:scope.round,blockId:scope.blockId,from,validRound,proof,encoded:bytesToHex(bytes)})
  verifiedProposals.add(value);return value
}
function checkSigner(genesis:PqH2Genesis,from:string,signer:PqH2ConsensusSigner){
  const c=signer as PqH2ConsensusSigner & {sign?:unknown;locked?:unknown}
  check(c&&c.network===PQ_H2_NETWORK&&c.scheme===PQ_H2_SCHEME&&c.chainId===genesis.chainId&&c.selectedAccount===from&&
    c.sign===undefined&&c.locked!==true&&typeof c.signPreimage==='function','Explicit matching H2 full-preimage signer required')
}
/** Only the exact scoped round-proposal domain, never bare proposal signatures. */
export async function signPqH2RoundProposal(genesis:PqH2Genesis,scope:PqH2VoteScope,input:Uint8Array,signer:PqH2ConsensusSigner):Promise<VerifiedPqH2RoundProposal>{
  const expected={index:scope.index,round:scope.round,blockId:scope.blockId}
  const parsed=parse(genesis,expected,input)
  check(parsed.signature==='','H2 signing requires unsigned round proposal')
  checkSigner(genesis,parsed.from,signer)
  const signature=await signer.signPreimage('round-proposal',Uint8Array.from(parsed.preimage),genesis.addresses.validators)
  checkSigner(genesis,parsed.from,signer)
  check(signature instanceof Uint8Array&&signature.length===PQ_SIGNATURE_BYTES,'Invalid H2 signer output')
  const signed=roundFrame(genesis,expected,parsed.from,parsed.validRound,parsed.proof?pqH2PrevoteProofBytes(parsed.proof):null,toBase58(Uint8Array.from(signature)))
  return verifyPqH2RoundProposal(genesis,expected,signed)
}
/** Local lock rule. Caller still requires fresh actual worker preview and
 * the durable current-round/vote authorization boundary. */
export function permitsPqH2Prevote(genesis:PqH2Genesis,proposal:VerifiedPqH2RoundProposal,locked:VerifiedPqH2PrevoteProof|null,currentRound:bigint):boolean{
  assertPinnedPqH2Genesis(genesis);assertVerifiedPqH2RoundProposal(proposal)
  if(!coordinate(currentRound)||proposal.chainId!==genesis.chainId||proposal.round!==currentRound)return false
  if(locked===null)return true
  assertVerifiedPqH2PrevoteProof(locked)
  if(locked.chainId!==genesis.chainId||locked.index!==proposal.index||locked.round>currentRound)return false
  return locked.blockId===proposal.blockId||(proposal.proof!==null&&proposal.validRound!==null&&proposal.validRound>locked.round)
}
