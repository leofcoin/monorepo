// packages/lib/src/pq-h2-transactions.ts
import { TransactionMessage } from '@leofcoin/messages'
import { encodeValue } from '@leofcoin/binary'
import { ml_dsa87 } from '@noble/post-quantum/ml-dsa.js'
import { sha3_512 } from '@noble/hashes/sha3.js'
import { bytesToHex, hexToBytes } from '@noble/hashes/utils.js'
import { fromBase58,toBase58 } from '@vandeurenglenn/typed-array-utils'
import { pqPublicKey, PQ_SIGNATURE_BYTES } from './pq.js'
import { assertPinnedPqH2Genesis, type PqH2Genesis } from './pq-h2-genesis.js'
import {
  PQ_H2_PROFILE,PQ_H2_NETWORK,PQ_H2_SCHEME,PQ_H2_ID_PREFIX,PQ_H2_MAX_TRANSACTION_BYTES,
  assertPqH2Id,createPqH2SignaturePreimage,pqH2SignatureContext,pqH2ContentId
} from './pq-h2-profile.js'

export interface PqH2TransactionSigner {
  readonly network: typeof PQ_H2_NETWORK
  readonly scheme: typeof PQ_H2_SCHEME
  readonly selectedAccount: string
  readonly chainId: string | undefined
  signPreimage(purpose: 'transaction', bytes: Uint8Array): Uint8Array | Promise<Uint8Array>
}
export type VerifiedPqH2Transaction=Readonly<{
  chainId:string; id:string; intentId:string; nonceKey:string
  from:string; to:string; nonce:number; timestamp:number; method:string
  priority:boolean|undefined; dependsOn:readonly string[]|undefined
  size:number
  /** Immutable lower-case hex of complete canonical signed message. */
  encoded:string
}>
const locallyVerified=new WeakSet<object>()
const MAX_DEPENDENCIES=8
const MAX_PARAMETERS=128
const equal=(a:Uint8Array,b:Uint8Array)=>a.length===b.length&&a.every((v,i)=>v===b[i])

function positiveNonce(value:unknown):number{
  if(typeof value!=='number'||!Number.isSafeInteger(value)||value<1)throw new TypeError('Invalid positive H2 transaction nonce')
  return value
}
function committedNonce(value:unknown):bigint{
  if(typeof value==='number'){
    if(!Number.isSafeInteger(value)||value<0||Object.is(value,-0))throw new TypeError('Invalid committed H2 nonce')
    value=BigInt(value)
  }
  if(typeof value!=='bigint'||value<0n||value>BigInt(Number.MAX_SAFE_INTEGER))throw new TypeError('Invalid committed H2 nonce')
  return value
}
function signatureBytes(signature:unknown):Uint8Array{
  if(typeof signature!=='string'||!signature.length||signature.length>6320||!/^[1-9A-HJ-NP-Za-km-z]+$/.test(signature))
    throw new TypeError('Invalid H2 transaction signature encoding')
  const bytes=fromBase58(signature)
  if(bytes.length!==PQ_SIGNATURE_BYTES||toBase58(bytes)!==signature)throw new TypeError('Noncanonical H2 transaction signature')
  return bytes
}
function parseTransaction(bytes:Uint8Array){
  if(!(bytes instanceof Uint8Array)||!bytes.length||bytes.length>PQ_H2_MAX_TRANSACTION_BYTES)
    throw new TypeError('Invalid bounded H2 transaction bytes')
  const snap=Uint8Array.from(bytes)
  const message=new TransactionMessage(Uint8Array.from(snap))
  if(!equal(message.encode(),snap))throw new TypeError('Noncanonical H2 transaction message')
  const d=message.decoded
  pqPublicKey(d.from)
  assertPqH2Id(d.to,'contract')
  const nonce=positiveNonce(d.nonce)
  if(typeof d.timestamp!=='number'||!Number.isSafeInteger(d.timestamp)||d.timestamp<0||Object.is(d.timestamp,-0)||
    typeof d.method!=='string'||!d.method.trim().length||new TextEncoder().encode(d.method).length>128||
    /[\x00-\x1f\x7f]/.test(d.method)||
    !Array.isArray(d.params)||d.params.length>MAX_PARAMETERS||
    typeof d.signature!=='string'||
    (d.priority!==undefined&&typeof d.priority!=='boolean'))
    throw new TypeError('Invalid canonical H2 transaction fields')
  if(d.dependsOn!==undefined){
    if(!Array.isArray(d.dependsOn)||d.dependsOn.length>MAX_DEPENDENCIES||new Set(d.dependsOn).size!==d.dependsOn.length)
      throw new TypeError('Invalid H2 transaction dependencies')
    for(const id of d.dependsOn)assertPqH2Id(id,'transaction')
  }
  if(d.signature!=='')signatureBytes(d.signature)
  return {snap,d,nonce}
}
function signingInput(chainId:string,d:TransactionMessage['decoded']):Uint8Array{
  const unsigned=new TransactionMessage({...d,signature:''}).encode()
  return createPqH2SignaturePreimage('transaction',chainId,unsigned)
}
export function pqH2TransactionSigningInput(genesis:PqH2Genesis,bytes:Uint8Array):Uint8Array{
  assertPinnedPqH2Genesis(genesis)
  return signingInput(genesis.chainId,parseTransaction(bytes).d)
}
export function pqH2LogicalNonceKey(genesis:PqH2Genesis,sender:string,nonce:number):string{
  assertPinnedPqH2Genesis(genesis)
  pqPublicKey(sender)
  positiveNonce(nonce)
  const frame=encodeValue([PQ_H2_PROFILE,'logical:nonce',genesis.chainId,sender,nonce])
  return PQ_H2_ID_PREFIX+'nonce:'+bytesToHex(sha3_512(frame))
}
export function assertVerifiedPqH2Transaction(value:unknown):asserts value is VerifiedPqH2Transaction{
  if(!value||typeof value!=='object'||!locallyVerified.has(value))throw new Error('H2 transaction must be locally verified')
}
export function pqH2VerifiedTransactionBytes(value:VerifiedPqH2Transaction):Uint8Array{
  assertVerifiedPqH2Transaction(value)
  return hexToBytes(value.encoded)
}
export function verifyPqH2Transaction(genesis:PqH2Genesis,bytes:Uint8Array):VerifiedPqH2Transaction{
  assertPinnedPqH2Genesis(genesis)
  const {snap,d,nonce}=parseTransaction(bytes)
  const signature=signatureBytes(d.signature)
  const input=signingInput(genesis.chainId,d)
  let valid=false
  try{valid=ml_dsa87.verify(signature,input,pqPublicKey(d.from),{context:pqH2SignatureContext(genesis.chainId)})}
  catch{throw new Error('Invalid H2 transaction signature')}
  if(!valid)throw new Error('Invalid H2 transaction signature')
  const id=pqH2ContentId('transaction',snap,genesis.chainId)
  if(d.dependsOn?.includes(id))throw new Error('H2 transaction cannot depend on itself')
  const result:VerifiedPqH2Transaction=Object.freeze({
    chainId:genesis.chainId,id,intentId:PQ_H2_ID_PREFIX+'intent:'+bytesToHex(sha3_512(input)),
    nonceKey:pqH2LogicalNonceKey(genesis,d.from,nonce),
    from:d.from,to:d.to,nonce,timestamp:d.timestamp,method:d.method,
    priority:d.priority,dependsOn:d.dependsOn===undefined?undefined:Object.freeze([...d.dependsOn]),
    size:snap.length,encoded:bytesToHex(snap)
  })
  locallyVerified.add(result)
  return result
}
function checkSigner(value:unknown,chainId:string,from:string):asserts value is PqH2TransactionSigner{
  const signer=value as Partial<PqH2TransactionSigner> & {sign?:unknown;locked?:unknown}
  if(!signer||typeof signer!=='object'||signer.network!==PQ_H2_NETWORK||signer.scheme!==PQ_H2_SCHEME||
    signer.chainId!==chainId||signer.selectedAccount!==from||typeof signer.signPreimage!=='function'||
    signer.sign!==undefined||signer.locked===true)
    throw new Error('Explicit matching H2 full-preimage signer required')
}
export async function signPqH2Transaction(genesis:PqH2Genesis,bytes:Uint8Array,signer:PqH2TransactionSigner):Promise<VerifiedPqH2Transaction>{
  assertPinnedPqH2Genesis(genesis)
  const {d}=parseTransaction(bytes)
  if(d.signature!=='')throw new Error('H2 signing requires an unsigned transaction')
  checkSigner(signer,genesis.chainId,d.from)
  const input=signingInput(genesis.chainId,d)
  const signature=await signer.signPreimage('transaction',Uint8Array.from(input))
  checkSigner(signer,genesis.chainId,d.from)
  if(!(signature instanceof Uint8Array)||signature.length!==PQ_SIGNATURE_BYTES)throw new Error('Invalid H2 signer output')
  const signed=new TransactionMessage({...d,signature:toBase58(Uint8Array.from(signature))}).encode()
  return verifyPqH2Transaction(genesis,signed)
}

type PoolLimits={maxEntries?:number;maxBytes?:number}
type AdmissionResult=Readonly<{status:'accepted'|'duplicate';id:string}>
const DEFAULT_ENTRIES=2048
const DEFAULT_BYTES=16*1024*1024
/** Bounded in-memory candidate nonce index. Only verified immutable
 * transactions are accepted. Caller supplies a trusted current committed
 * nonce from the ledger while coordinating actual state/pool changes.
 * This module does not claim durable reservations or consensus finality. */
export class PqH2PendingNonceIndex{
  #chainId:string
  #maxEntries:number
  #maxBytes:number
  #bytes=0
  #byNonce=new Map<string,VerifiedPqH2Transaction>()
  #byId=new Map<string,VerifiedPqH2Transaction>()
  constructor(genesis:PqH2Genesis,limits:PoolLimits={}){
    assertPinnedPqH2Genesis(genesis)
    const maxEntries=limits.maxEntries??DEFAULT_ENTRIES,maxBytes=limits.maxBytes??DEFAULT_BYTES
    if(!Number.isSafeInteger(maxEntries)||maxEntries<1||maxEntries>DEFAULT_ENTRIES||
       !Number.isSafeInteger(maxBytes)||maxBytes<1||maxBytes>DEFAULT_ENTRIES*PQ_H2_MAX_TRANSACTION_BYTES)
      throw new RangeError('Invalid bounded H2 pending index limits')
    this.#chainId=genesis.chainId
    this.#maxEntries=maxEntries;this.#maxBytes=maxBytes
  }
  get size(){return this.#byNonce.size}
  get bytes(){return this.#bytes}
  admit(value:VerifiedPqH2Transaction,lastCommitted:bigint|number):AdmissionResult{
    assertVerifiedPqH2Transaction(value)
    if(value.chainId!==this.#chainId)throw new Error('Foreign H2 transaction chain')
    const committed=committedNonce(lastCommitted)
    if(BigInt(value.nonce)<=committed)throw new Error('H2 transaction nonce already committed')
    const current=this.#byNonce.get(value.nonceKey)
    if(current){
      if(current.id===value.id&&current.encoded===value.encoded&&current.from===value.from&&current.nonce===value.nonce)
        return Object.freeze({status:'duplicate',id:current.id})
      throw new Error('H2 pending nonce already reserved for different content')
    }
    if(this.#byId.has(value.id))throw new Error('Conflicting H2 transaction content ID')
    if(this.#byNonce.size>=this.#maxEntries||this.#bytes+value.size>this.#maxBytes)
      throw new Error('H2 pending index capacity exceeded')
    this.#byNonce.set(value.nonceKey,value);this.#byId.set(value.id,value);this.#bytes+=value.size
    return Object.freeze({status:'accepted',id:value.id})
  }
  get(id:string):VerifiedPqH2Transaction|undefined{
    assertPqH2Id(id,'transaction')
    return this.#byId.get(id)
  }
  pruneCommitted(sender:string,lastCommitted:bigint|number):number{
    pqPublicKey(sender)
    const committed=committedNonce(lastCommitted)
    let removed=0
    for(const [key,value] of this.#byNonce)if(value.from===sender&&BigInt(value.nonce)<=committed){
      this.#byNonce.delete(key);this.#byId.delete(value.id);this.#bytes-=value.size;removed++
    }
    return removed
  }
}
