/** Native private-test vote reservation. Protects a signing coordinate against
 * duplicate/conflicting signatures after a process restart. It is not a
 * cross-round Tendermint locking protocol or a substitute for a reviewed
 * validator key lifecycle (clones of a key need separate operational protection). */
import { sha512 } from '@noble/hashes/sha2.js'
import { bytesToHex } from '@noble/hashes/utils.js'
import { pqPublicKey } from '@leofcoin/lib/pq'

export type PqVoteCoordinate = {chainId:string;validator:string;type:'proposal'|'prevote'|'precommit';index:bigint;round:bigint;blockHash:string;validRound?:string|null}
type JournalStore = {supportsDurableReservations:boolean;reserveUnique(key:string,record:Uint8Array):Promise<'new'|'existing'>}
type ReadJournalStore = JournalStore & {has(key:string):Promise<boolean>;get(key:string):Promise<Uint8Array>}
export type PqVoteSlot=Omit<PqVoteCoordinate,'blockHash'|'validRound'>
const encoder=new TextEncoder()
const decoder=new TextDecoder('utf-8',{fatal:true})
const equal=(a:Uint8Array,b:Uint8Array)=>a.length===b.length&&a.every((v,i)=>v===b[i])
function slotScope(slot:PqVoteSlot){
  if(typeof slot.chainId!=='string'||slot.chainId.length!==68||!/^lfc:[0-9a-f]{64}$/.test(slot.chainId)||
    !['proposal','prevote','precommit'].includes(slot.type)||typeof slot.index!=='bigint'||typeof slot.round!=='bigint'||
    slot.index<0n||slot.index>BigInt(Number.MAX_SAFE_INTEGER)||slot.round<0n||slot.round>BigInt(Number.MAX_SAFE_INTEGER))throw Error('Invalid PQ vote coordinate')
  pqPublicKey(slot.validator)
  const scope=['leofcoin:pq-vote-reservation:v1',slot.chainId,slot.validator,slot.type,String(slot.index),String(slot.round)]
  return {scope,key:'pq-vote:'+bytesToHex(sha512(encoder.encode(JSON.stringify(scope))))}
}
function reservation(vote:PqVoteCoordinate){
  const {scope,key}=slotScope(vote)
  if(typeof vote.blockHash!=='string'||!vote.blockHash.length||vote.blockHash.length>256||/[^A-Za-z0-9:._-]/.test(vote.blockHash)||vote.blockHash==='0x0'||vote.type==='proposal'&&vote.blockHash==='nil')throw Error('Invalid PQ vote value')
  if(vote.validRound!==undefined&&(vote.type!=='proposal'||vote.validRound!==null&&(typeof vote.validRound!=='string'||!/^(0|[1-9][0-9]{0,15})$/.test(vote.validRound)||BigInt(vote.validRound).toString()!==vote.validRound||BigInt(vote.validRound)>=vote.round)))throw Error('Invalid PQ proposal reservation valid round')
  return {key,bytes:encoder.encode(JSON.stringify([...scope,vote.blockHash,vote.validRound??null]))}
}
export async function reservePqVote(store:JournalStore,vote:PqVoteCoordinate):Promise<'new'|'existing'>{
  if(!store.supportsDurableReservations||typeof store.reserveUnique!=='function')throw Error('PQ validator signing requires native durable reservations')
  const r=reservation(vote);return store.reserveUnique(r.key,r.bytes)
}
export async function readPqVoteReservation(store:ReadJournalStore,slot:PqVoteSlot):Promise<PqVoteCoordinate|undefined>{
  const {key}=slotScope(slot);if(!await store.has(key))return
  const bytes=await store.get(key);if(!(bytes instanceof Uint8Array)||!bytes.length||bytes.length>10000)throw Error('Corrupt PQ vote reservation')
  const record=JSON.parse(decoder.decode(bytes));if(!Array.isArray(record)||record.length!==8)throw Error('Corrupt PQ vote reservation')
  const vote:PqVoteCoordinate={...slot,blockHash:record[6],validRound:slot.type==='proposal'?record[7]:undefined}
  if(!equal(bytes,reservation(vote).bytes))throw Error('Corrupt or mismatched PQ vote reservation');return vote
}
const MAX_OUTGOING_BYTES=2*1024*1024+32768
/** Persist exactly the signed envelope before publishing. Caller verifies that
 * it cryptographically matches the durable coordinate on both send and replay. */
export async function reservePqOutgoing(store:ReadJournalStore,vote:PqVoteCoordinate,bytes:Uint8Array){
  const r=reservation(vote),persisted=await readPqVoteReservation(store,vote)
  if(!persisted||!equal(r.bytes,reservation(persisted).bytes))throw Error('PQ outgoing message has no matching durable decision')
  if(!(bytes instanceof Uint8Array)||!bytes.length||bytes.length>MAX_OUTGOING_BYTES)throw Error('Invalid PQ outgoing envelope size')
  await store.reserveUnique(r.key+':wire',bytes)
  if(!equal(bytes,await store.get(r.key+':wire')))throw Error('PQ outgoing envelope did not persist')
}
export async function readPqOutgoing(store:ReadJournalStore,slot:PqVoteSlot){
  const {key}=slotScope(slot),vote=await readPqVoteReservation(store,slot)
  if(!await store.has(key+':wire'))return {vote,bytes:undefined}
  if(!vote)throw Error('PQ outgoing envelope has no durable decision')
  const bytes=await store.get(key+':wire');if(!(bytes instanceof Uint8Array)||!bytes.length||bytes.length>MAX_OUTGOING_BYTES)throw Error('Corrupt PQ outgoing envelope size')
  return {vote,bytes}
}
