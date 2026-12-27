/** H2 fixed-roster canonical proof boundary; no active consensus, VM or finality mutation. */
import { BlockMessage, ProposalMessage, PrevoteMessage, PrecommitMessage } from '@leofcoin/messages'
import { encodeValue, decodeValue } from '@leofcoin/binary'
import { ml_dsa87 } from '@noble/post-quantum/ml-dsa.js'
import { bytesToHex, hexToBytes } from '@noble/hashes/utils.js'
import { fromBase58, toBase58 } from '@vandeurenglenn/typed-array-utils'
import { PQ_SIGNATURE_BYTES, pqPublicKey } from './pq.js'
import { assertPinnedPqH2Genesis, type PqH2Genesis } from './pq-h2-genesis.js'
import {
  PQ_H2_PROFILE, PQ_H2_VERSION, PQ_H2_NETWORK, PQ_H2_SCHEME,
  assertPqH2Id, createPqH2SignaturePreimage, pqH2SignatureContext, pqH2ContentId,
  type PqH2SignaturePurpose
} from './pq-h2-profile.js'
import { assertVerifiedPqH2Transaction, type VerifiedPqH2Transaction } from './pq-h2-transactions.js'

export const PQ_H2_MAX_BLOCK_BYTES = 64 * 1024
export const PQ_H2_MAX_VOTE_BYTES = 16 * 1024
export const PQ_H2_MAX_CERTIFICATE_BYTES = 64 * 1024
export const PQ_H2_MAX_BLOCK_TRANSACTIONS = 8
const MAX_COORDINATE = 0xffffffffffffffffn
const quorum = 3
const voteTypes = { proposal: ProposalMessage, prevote: PrevoteMessage, precommit: PrecommitMessage }
export type PqH2VoteKind = keyof typeof voteTypes
type Purpose = Exclude<PqH2SignaturePurpose,'transaction'>
export type PqH2ConsensusSigner = {
  readonly network: typeof PQ_H2_NETWORK
  readonly scheme: typeof PQ_H2_SCHEME
  readonly selectedAccount: string
  readonly chainId: string | undefined
  signPreimage(purpose: Purpose, bytes: Uint8Array, validatorContract?: string): Uint8Array | Promise<Uint8Array>
}
export type VerifiedPqH2Block = Readonly<{
  chainId: string; id: string; index: bigint; previousHash: string
  timestamp: number; producer: string; transactionIds: readonly string[]
  encoded: string
}>
export type CertifiedPqH2Block = Readonly<{
  block: VerifiedPqH2Block; round: bigint; signers: readonly string[]; certificate: string
}>
export type PqH2VoteScope = Readonly<{ index: bigint; round: bigint; blockId: string }>
export type VerifiedPqH2Vote = Readonly<PqH2VoteScope & { kind: PqH2VoteKind; chainId: string; from: string; encoded: string }>
const verifiedBlocks = new WeakSet<object>()
const certifiedBlocks = new WeakSet<object>()
const verifiedVotes = new WeakSet<object>()
const same = (a: Uint8Array,b: Uint8Array) => a.length===b.length && a.every((v,i)=>v===b[i])
const coordinate = (n: unknown) => typeof n==='bigint' && n>=0n && n<=MAX_COORDINATE
const need = (condition: unknown, message: string) => { if (!condition) throw new Error(message) }
function bounded(bytes: unknown, max: number): Uint8Array {
  if (!(bytes instanceof Uint8Array) || !bytes.length || bytes.length>max) throw new TypeError('Invalid bounded H2 proof bytes')
  return Uint8Array.from(bytes)
}
function canonical<T extends { encode(): Uint8Array }>(input: unknown, Message: new(bytes: Uint8Array)=>T, max: number) {
  const bytes=bounded(input,max), message=new Message(Uint8Array.from(bytes))
  need(same(message.encode(),bytes),'Noncanonical H2 message bytes')
  return {bytes,message}
}
function signatureBytes(s: unknown): Uint8Array {
  if(typeof s!=='string'||!s.length||s.length>6320||!/^[1-9A-HJ-NP-Za-km-z]+$/.test(s)) throw new TypeError('Invalid H2 signature encoding')
  const bytes=fromBase58(s)
  need(bytes.length===PQ_SIGNATURE_BYTES&&toBase58(bytes)===s,'Noncanonical H2 signature')
  return bytes
}
function verifySignature(genesis:PqH2Genesis, from:string, signature:string, preimage:Uint8Array) {
  need(ml_dsa87.verify(signatureBytes(signature),preimage,pqPublicKey(from),{context:pqH2SignatureContext(genesis.chainId)}),'Invalid H2 proof signature')
}
function checkSigner(genesis:PqH2Genesis,from:string,signer:PqH2ConsensusSigner) {
  const candidate=signer as PqH2ConsensusSigner & {sign?:unknown;locked?:unknown}
  need(candidate&&candidate.network===PQ_H2_NETWORK&&candidate.scheme===PQ_H2_SCHEME&&candidate.chainId===genesis.chainId&&
    candidate.selectedAccount===from&&candidate.sign===undefined&&candidate.locked!==true&&typeof candidate.signPreimage==='function',
    'Explicit matching H2 full-preimage signer required')
}
async function signProof(genesis:PqH2Genesis,from:string,signer:PqH2ConsensusSigner,purpose:Purpose,preimage:Uint8Array) {
  checkSigner(genesis,from,signer)
  const sig=await signer.signPreimage(purpose,Uint8Array.from(preimage),purpose==='producer'?undefined:genesis.addresses.validators)
  checkSigner(genesis,from,signer)
  need(sig instanceof Uint8Array&&sig.length===PQ_SIGNATURE_BYTES,'Invalid H2 signer output')
  const encoded=toBase58(Uint8Array.from(sig))
  verifySignature(genesis,from,encoded,preimage)
  return encoded
}
function assertBlock(value:unknown): asserts value is VerifiedPqH2Block {
  if(!value||typeof value!=='object'||!verifiedBlocks.has(value))throw new Error('Locally verified H2 block required')
}
function assertCertified(value:unknown): asserts value is CertifiedPqH2Block {
  if(!value||typeof value!=='object'||!certifiedBlocks.has(value))throw new Error('Locally certified H2 parent required')
}
export function pqH2BlockBytes(value:VerifiedPqH2Block):Uint8Array {
  assertBlock(value);return hexToBytes(value.encoded)
}
export function pqH2CertificateBytes(value:CertifiedPqH2Block):Uint8Array {
  assertCertified(value);return hexToBytes(value.certificate)
}
export function pqH2VoteBytes(value:VerifiedPqH2Vote):Uint8Array {
  need(value&&verifiedVotes.has(value),'Locally verified H2 vote required')
  return hexToBytes(value.encoded)
}
function parseBlock(genesis:PqH2Genesis,input:Uint8Array,parent:CertifiedPqH2Block|null,transactions:readonly VerifiedPqH2Transaction[]) {
  assertPinnedPqH2Genesis(genesis)
  const {bytes,message}=canonical(input,BlockMessage,PQ_H2_MAX_BLOCK_BYTES), d=message.decoded
  need(d.protocolVersion===PQ_H2_VERSION&&coordinate(d.index)&&coordinate(d.reward)&&coordinate(d.fees)&&
    Number.isSafeInteger(d.timestamp)&&d.timestamp>=0&&!Object.is(d.timestamp,-0),'Invalid H2 block header')
  if(parent===null)need(d.index===0n&&d.previousHash==='0x0'&&d.reward===0n&&d.fees===0n,'Invalid H2 genesis block position')
  else {
    assertCertified(parent)
    need(parent.block.chainId===genesis.chainId&&d.index===parent.block.index+1n&&d.previousHash===parent.block.id&&
      d.timestamp>=parent.block.timestamp,'Invalid H2 block ancestry or time')
  }
  need(Array.isArray(d.validators)&&d.validators.length===genesis.committee.length&&
    d.validators.every((v,i)=>v.address===genesis.committee[i]&&coordinate(v.reward)), 'Invalid H2 block fixed roster')
  need(genesis.committee.includes(d.producer),'H2 block producer outside pinned roster')
  need(Array.isArray(d.transactions)&&d.transactions.length<=PQ_H2_MAX_BLOCK_TRANSACTIONS&&
    new Set(d.transactions).size===d.transactions.length&&Array.isArray(transactions)&&
    transactions.length===d.transactions.length&&(parent!==null||!transactions.length),'Invalid H2 transaction reference count')
  const nonces=new Set<string>(), seen=new Set<string>(), ids=new Set(d.transactions)
  for(let i=0;i<transactions.length;i++){
    const tx=transactions[i];assertVerifiedPqH2Transaction(tx);assertPqH2Id(d.transactions[i],'transaction')
    need(tx.chainId===genesis.chainId&&tx.id===d.transactions[i]&&!nonces.has(tx.nonceKey),'Invalid H2 block body or duplicate logical nonce')
    need((tx.dependsOn??[]).every(dep=>!ids.has(dep)||seen.has(dep)),'Invalid H2 in-block dependency order')
    nonces.add(tx.nonceKey);seen.add(tx.id)
  }
  if(d.producerProof!=='')signatureBytes(d.producerProof)
  return {bytes,d}
}
function producerInput(genesis:PqH2Genesis,d:BlockMessage['decoded']){
  return createPqH2SignaturePreimage('producer',genesis.chainId,new BlockMessage({...d,producerProof:''}).encode())
}
/** Structural, body-reference and signature validity only; no VM state transition. */
export function verifyPqH2Block(genesis:PqH2Genesis,input:Uint8Array,parent:CertifiedPqH2Block|null,transactions:readonly VerifiedPqH2Transaction[]):VerifiedPqH2Block {
  const {bytes,d}=parseBlock(genesis,input,parent,transactions)
  verifySignature(genesis,d.producer,d.producerProof,producerInput(genesis,d))
  const value=Object.freeze({chainId:genesis.chainId,id:pqH2ContentId('block',bytes,genesis.chainId),index:d.index,
    previousHash:d.previousHash,timestamp:d.timestamp,producer:d.producer,transactionIds:Object.freeze([...d.transactions]),encoded:bytesToHex(bytes)})
  verifiedBlocks.add(value);return value
}
export async function signPqH2Block(genesis:PqH2Genesis,input:Uint8Array,parent:CertifiedPqH2Block|null,transactions:readonly VerifiedPqH2Transaction[],signer:PqH2ConsensusSigner):Promise<VerifiedPqH2Block> {
  const bodies=[...transactions]
  const {d}=parseBlock(genesis,input,parent,bodies)
  need(d.producerProof==='','H2 signing requires unsigned block')
  const proof=await signProof(genesis,d.producer,signer,'producer',producerInput(genesis,d))
  return verifyPqH2Block(genesis,new BlockMessage({...d,producerProof:proof}).encode(),parent,bodies)
}
function checkScope(kind:PqH2VoteKind,scope:PqH2VoteScope) {
  need(Object.hasOwn(voteTypes,kind)&&scope&&coordinate(scope.index)&&coordinate(scope.round),'Invalid H2 vote kind or coordinates')
  if(scope.blockId==='nil')need(kind!=='proposal','Nil H2 proposal forbidden')
  else assertPqH2Id(scope.blockId,'block')
}
export function pqH2DesignatedProposer(genesis:PqH2Genesis,index:bigint,round:bigint):string {
  assertPinnedPqH2Genesis(genesis)
  need(coordinate(index)&&coordinate(round),'Invalid H2 proposal coordinates')
  return genesis.committee[Number((index+round)%BigInt(genesis.committee.length))]
}
function parseVote(genesis:PqH2Genesis,kind:PqH2VoteKind,input:Uint8Array,expected:PqH2VoteScope) {
  assertPinnedPqH2Genesis(genesis);checkScope(kind,expected)
  const Message=voteTypes[kind],{bytes,message}=canonical(input,Message,PQ_H2_MAX_VOTE_BYTES),d=message.decoded
  need(d.blockHash===expected.blockId&&d.index===expected.index&&d.round===expected.round&&genesis.committee.includes(d.from),'Invalid H2 vote coordinates or fixed-roster membership')
  if(kind==='proposal')need(d.from===pqH2DesignatedProposer(genesis,d.index,d.round),'Unexpected H2 designated proposer')
  if(d.signature!=='')signatureBytes(d.signature)
  const preimage=createPqH2SignaturePreimage(kind,genesis.chainId,new Message({...d,signature:''}).encode(),genesis.addresses.validators)
  return {d,bytes,preimage}
}
/** Bare phase message only. Does not authorize a prevote, lock or round change. */
export function verifyPqH2Vote(genesis:PqH2Genesis,kind:PqH2VoteKind,input:Uint8Array,expected:PqH2VoteScope):VerifiedPqH2Vote {
  const {d,bytes,preimage}=parseVote(genesis,kind,input,expected)
  verifySignature(genesis,d.from,d.signature,preimage)
  const value=Object.freeze({kind,chainId:genesis.chainId,index:d.index,round:d.round,blockId:d.blockHash,from:d.from,encoded:bytesToHex(bytes)})
  verifiedVotes.add(value);return value
}
export async function signPqH2Vote(genesis:PqH2Genesis,kind:PqH2VoteKind,input:Uint8Array,expected:PqH2VoteScope,signer:PqH2ConsensusSigner):Promise<VerifiedPqH2Vote> {
  const scope={index:expected.index,round:expected.round,blockId:expected.blockId}
  const {d,preimage}=parseVote(genesis,kind,input,scope)
  need(d.signature==='','H2 signing requires unsigned vote')
  const signature=await signProof(genesis,d.from,signer,kind,preimage)
  return verifyPqH2Vote(genesis,kind,new voteTypes[kind]({...d,signature}).encode(),scope)
}
const certificateLimits={maxBytes:PQ_H2_MAX_CERTIFICATE_BYTES,maxDepth:8,maxNodes:64}
function certificateFrame(genesis:PqH2Genesis,block:VerifiedPqH2Block,round:bigint,votes:Uint8Array[]) {
  return encodeValue([PQ_H2_PROFILE,'finality',genesis.chainId,genesis.addresses.validators,block.index,round,block.id,votes],certificateLimits)
}
function certificateScope(genesis:PqH2Genesis,block:VerifiedPqH2Block,round:bigint) {
  assertPinnedPqH2Genesis(genesis);assertBlock(block)
  need(block.chainId===genesis.chainId&&coordinate(round),'Invalid H2 certificate scope')
  return {index:block.index,round,blockId:block.id}
}
/** Exactly three distinct canonical signed precommits of the independent
 * pinned roster certify the exact locally verified block bytes. Not execution,
 * durable commitment, formation of a quorum, or proof of BFT safety. */
export function verifyPqH2Certificate(genesis:PqH2Genesis,block:VerifiedPqH2Block,round:bigint,input:Uint8Array):CertifiedPqH2Block {
  const scope=certificateScope(genesis,block,round),bytes=bounded(input,PQ_H2_MAX_CERTIFICATE_BYTES)
  const d=decodeValue(bytes,certificateLimits)
  if(!Array.isArray(d)||d.length!==8||d[0]!==PQ_H2_PROFILE||d[1]!=='finality'||d[2]!==genesis.chainId||
    d[3]!==genesis.addresses.validators||d[4]!==block.index||d[5]!==round||d[6]!==block.id||
    !Array.isArray(d[7])||d[7].length!==quorum||!same(encodeValue(d,certificateLimits),bytes))
    throw new Error('Invalid H2 certificate scope or quorum')
  const members:string[]=[]
  for(const body of d[7]){
    const v=verifyPqH2Vote(genesis,'precommit',body,scope)
    need(!members.length||members[members.length-1]<v.from,'Invalid H2 certificate member order or duplicate')
    members.push(v.from)
  }
  const value=Object.freeze({block,round,signers:Object.freeze(members),certificate:bytesToHex(bytes)})
  certifiedBlocks.add(value);return value
}
export function createPqH2Certificate(genesis:PqH2Genesis,block:VerifiedPqH2Block,round:bigint,votes:readonly Uint8Array[]):CertifiedPqH2Block {
  certificateScope(genesis,block,round)
  need(Array.isArray(votes)&&votes.length===quorum,'Invalid H2 certificate quorum')
  return verifyPqH2Certificate(genesis,block,round,certificateFrame(genesis,block,round,votes.map(v=>bounded(v,PQ_H2_MAX_VOTE_BYTES))))
}
