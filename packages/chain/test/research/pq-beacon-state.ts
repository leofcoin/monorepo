/**
 * Test-only deterministic beacon state boundary. The original synthetic marker
 * methods are not supported by live contracts. The explicit test commitment
 * contract mode may be used only with the independently executed research
 * source adapter; neither mode authorizes production randomness.
 * The block source and anchor/tip MUST come from independently validated,
 * finalized canonical replay, never from a network announcement. Portable
 * precommit certificates attest to votes but do not by themselves establish
 * Byzantine finality, correct state execution, or a trusted membership snapshot.
 * No production export, secret signing, activation flag, or worker injection.
 */
import { sha512 } from '@noble/hashes/sha2.js'
import { bytesToHex, hexToBytes } from '@noble/hashes/utils.js'
import { PQ_NETWORK, PQ_SIGNATURE_BYTES, pqPublicKey, verifyPqDigest } from '@leofcoin/lib/pq'
import { BlockMessage, TransactionMessage } from '@leofcoin/messages'
import { createTransactionHash, MAX_BLOCK_TRANSACTION_BYTES, MAX_BLOCK_TRANSACTIONS, MAX_TRANSACTION_BYTES } from '@leofcoin/lib'
import { verifyIdentityDigest } from '@leofcoin/lib/identity-signature'
import { verifyPqFinalityCertificate, type PqFinalityCertificate } from '../../src/consensus/pq-finality-certificate.ts'
import { verifyPqBeaconReleaseCertificate, type PqBeaconReleaseContext, type PqBeaconReleaseCertificate } from '../../src/consensus/pq-beacon-release.ts'
import { recoverResearchBeacon, researchApprovalDigest, researchSelectionDigest, type EpochFixture, type ResearchApproval, type SelectedDealer } from './pq-beacon-flow.ts'
import { researchTranscriptDigest, type Transcript, type Opening } from './pq-mulberry.ts'

export const RESEARCH_SELECT_METHOD = 'beacon:research:select:v1'
export const RESEARCH_RELEASE_METHOD = 'beacon:research:release:v1'
export const EXECUTED_RESEARCH_SELECT = 'commitSelection'
export const EXECUTED_RESEARCH_RELEASE = 'commitRelease'
const encoder = new TextEncoder()
const maxU64=(1n<<64n)-1n
const hash = (value: unknown) => bytesToHex(sha512(encoder.encode(JSON.stringify(value))))
const exact = (value: unknown, fields: readonly string[]): boolean => value !== null && typeof value === 'object' && !Array.isArray(value) &&
  Object.keys(value).length === fields.length && fields.every(field => Object.hasOwn(value,field))
const hex = (x: unknown, n: number): x is string => typeof x === 'string' && x.length === n*2 && /^[0-9a-f]+$/.test(x)
const dec = (x: unknown, min=0n): x is string => typeof x === 'string' && x.length<=20 && /^[0-9]+$/.test(x) && BigInt(x).toString()===x && BigInt(x)>=min && BigInt(x)<=maxU64
const token = (x: unknown): x is string => typeof x === 'string' && x.length>0 && x.length<=256 && /^[A-Za-z0-9:._-]+$/.test(x) && !/\s/.test(x)
const same = (left: readonly unknown[], right: readonly unknown[]) => left.length===right.length && left.every((v,i)=>v===right[i])
const equalBytes = (left: Uint8Array,right: Uint8Array) => left.length===right.length && left.every((v,i)=>v===right[i])

export type ResearchBeaconSession = Readonly<{
  chainId: string; sessionId: string; batchSize: number; committee: readonly string[]; validatorsAddress: string; commitmentContract?:string
}>
export type CanonicalResearchTip = Readonly<{ index: string; hash: string }>
export type SelectionEvidence = { kind:'select'; epoch:string; selected: SelectedDealer[]; certified: { transcript: Transcript; approvals:ResearchApproval[] }[] }
export type ReleaseEvidence = { kind:'release'; round:string; output:string; openings: Opening[][]; certificate:PqBeaconReleaseCertificate }
export type ResearchEvidence = SelectionEvidence | ReleaseEvidence
/** Adapter contract: independent canonical block reader supplies exact block
 * and all referenced transaction bytes, pre-state membership, and sidecar
 * evidence. It must not infer finality from this research proof alone. */
export type CanonicalResearchBlock = {
  blockBytes: Uint8Array; transactionBytes: Uint8Array[]; committee: readonly string[]; certificate: PqFinalityCertificate; evidence?: ResearchEvidence
}
export type CanonicalResearchSource = (index:string)=>Promise<CanonicalResearchBlock|undefined>
export type ResearchBeaconSnapshot = Readonly<{
  tip: CanonicalResearchTip
  selection?: Readonly<{ epoch:string; tau:string; selected: readonly Readonly<SelectedDealer>[]; at: CanonicalResearchTip }>
  lastRelease?: Readonly<{ round:string; tau:string; output:string; at:CanonicalResearchTip }>
}>
const verifiedSnapshots=new WeakMap<ResearchBeaconSnapshot,ResearchBeaconSession>()
const validateSession=(s:ResearchBeaconSession)=>{
  if(!exact(s,s.commitmentContract===undefined?['chainId','sessionId','batchSize','committee','validatorsAddress']:['chainId','sessionId','batchSize','committee','validatorsAddress','commitmentContract']) || !/^lfc:[0-9a-f]{64}$/.test(s.chainId) || s.chainId.length!==68 ||
    !hex(s.sessionId,32) || !Number.isInteger(s.batchSize) || s.batchSize<1 || s.batchSize>64 || !token(s.validatorsAddress) || s.commitmentContract!==undefined&&(!token(s.commitmentContract)||s.commitmentContract===s.validatorsAddress) ||
    !Array.isArray(s.committee) || s.committee.length<4 || s.committee.length>128) throw Error('invalid independently pinned research session')
  let previous:string|undefined
  for(const validator of s.committee){pqPublicKey(validator);if(previous!==undefined && previous>=validator)throw Error('noncanonical committee');previous=validator}
  return Math.floor((s.committee.length-1)/3)
}
const epochFor=(s:ResearchBeaconSession,e:string):EpochFixture=>({chainId:s.chainId,sessionId:s.sessionId,epoch:e,batchSize:s.batchSize,committee:[...s.committee]})
const sessionTuple=(s:ResearchBeaconSession)=>[PQ_NETWORK,s.chainId,s.sessionId,String(s.batchSize),s.validatorsAddress,s.committee,...(s.commitmentContract===undefined?[]:['executed-research-commitment-v1',s.commitmentContract])]
const epochOf=(s:ResearchBeaconSession,r:bigint)=>(r-1n)/BigInt(s.batchSize)+1n
/** Digest committed by the unsupported fixture marker; actual ledger must use a reviewed canonical event schema. */
export const researchSelectionCommitment=(s:ResearchBeaconSession,epoch:string,selected:SelectedDealer[])=>{
  validateSession(s); if(!dec(epoch,1n))throw Error('invalid epoch')
  const tau=researchSelectionDigest(epochFor(s,epoch),selected)
  return hash(['leofcoin:research-beacon-select-commitment:v1',...sessionTuple(s),epoch,tau])
}
export const researchReleaseCommitment=(s:ResearchBeaconSession,round:string,tau:string,output:string)=>{
  validateSession(s);if(!dec(round,1n)||!hex(tau,64)||!hex(output,64))throw Error('invalid release coordinates')
  return hash(['leofcoin:research-beacon-release-commitment:v1',...sessionTuple(s),round,tau,output])
}
const validatedSelection=(session:ResearchBeaconSession,evidence:SelectionEvidence)=>{
  const t=validateSession(session),epoch=epochFor(session,evidence.epoch)
  if(!exact(evidence,['kind','epoch','selected','certified']) || !dec(evidence.epoch,1n) || !Array.isArray(evidence.certified) || evidence.certified.length!==t+1)throw Error('invalid selection evidence')
  const tau=researchSelectionDigest(epoch,evidence.selected)
  const members=new Set(session.committee),quorum=session.committee.length-t
  for(let i=0;i<evidence.selected.length;i++){
    const selected=evidence.selected[i],certified=evidence.certified[i]
    if(!exact(certified,['transcript','approvals']))throw Error('invalid certified transcript')
    if(researchTranscriptDigest(certified.transcript,{sessionId:session.sessionId,epoch:evidence.epoch,dealer:selected.dealer,members:members.size,batchSize:session.batchSize})!==selected.digest)throw Error('selected transcript digest mismatch')
    if(!Array.isArray(certified.approvals)||certified.approvals.length!==quorum)throw Error('invalid approval quorum')
    let previous:string|undefined
    const digest=researchApprovalDigest(epoch,selected.dealer,selected.digest)
    for(const approval of certified.approvals){
      if(!exact(approval,['validator','signature'])||!members.has(approval.validator)||(previous!==undefined&&previous>=approval.validator)||!hex(approval.signature,PQ_SIGNATURE_BYTES)||
        !verifyPqDigest(approval.validator,hexToBytes(approval.signature),digest,session.chainId))throw Error('invalid dealer approval')
      previous=approval.validator
    }
  }
  return {tau,selected:structuredClone(evidence.selected),certified:structuredClone(evidence.certified)}
}
const parseCanonicalBlock=async(session:ResearchBeaconSession,record:CanonicalResearchBlock,index:string,previousHash:string)=>{
  if(!record || !(record.blockBytes instanceof Uint8Array)||record.blockBytes.length>MAX_BLOCK_TRANSACTION_BYTES || !same(record.committee,session.committee))throw Error('canonical block or pinned committee unavailable')
  const block=new BlockMessage(record.blockBytes), decoded=block.decoded
  if(!equalBytes(block.encode(),record.blockBytes)||decoded.index.toString()!==index||decoded.previousHash!==previousHash)throw Error('canonical block ancestry mismatch')
  const blockHash=await block.hash()
  if(!record.certificate||!dec(record.certificate.round)||!await verifyPqFinalityCertificate({chainId:session.chainId,validatorsAddress:session.validatorsAddress,index,blockHash,committee:session.committee},record.certificate))throw Error('invalid portable precommit certificate')
  // The trusted source must supply every referenced body, not a list filtered
  // by a peer claiming that no beacon event exists. Canonical signed command
  // bytes are linked through the actual BlockMessage transaction hash list.
  const references=decoded.transactions
  if(!Array.isArray(references)||references.length>MAX_BLOCK_TRANSACTIONS||new Set(references).size!==references.length||
    !Array.isArray(record.transactionBytes)||record.transactionBytes.length!==references.length)throw Error('incomplete canonical transaction bodies')
  let bytes=0,marker: {kind: 'select'|'release'; commitment:string}|undefined
  for(let i=0;i<references.length;i++){
    const body=record.transactionBytes[i]
    if(!(body instanceof Uint8Array)||body.length>MAX_TRANSACTION_BYTES||(bytes+=body.length)>MAX_BLOCK_TRANSACTION_BYTES)throw Error('transaction body exceeds research limits')
    const message=new TransactionMessage(body)
    if(!equalBytes(message.encode(),body)||await message.hash()!==references[i])throw Error('canonical transaction hash mismatch')
    const tx=message.decoded
    const executed=session.commitmentContract!==undefined
    const select=executed?EXECUTED_RESEARCH_SELECT:RESEARCH_SELECT_METHOD,release=executed?EXECUTED_RESEARCH_RELEASE:RESEARCH_RELEASE_METHOD
    const target=executed?session.commitmentContract:session.validatorsAddress
    if((!executed||tx.to===target)&&(tx.method===select||tx.method===release)){
      if(marker||tx.to!==target||!session.committee.includes(tx.from)||!Array.isArray(tx.params)||tx.params.length!==1||!hex(tx.params[0],64)||
        !Number.isSafeInteger(tx.nonce)||Number(tx.nonce)<1||typeof tx.signature!=='string'||tx.signature.length>6320||
        !await verifyIdentityDigest(tx.from,tx.signature,await createTransactionHash(message),PQ_NETWORK,session.chainId))throw Error('invalid or ambiguous research marker transaction')
      marker={kind:tx.method===select?'select':'release',commitment:tx.params[0]}
    }
  }
  return {tip:{index,hash:blockHash},marker}
}

/** Rebuild entirely from the independently pinned complete canonical prefix.
 * A corrupt/missing record, bad proof, wrong tip or truncated replay fails the
 * whole reconstruction; no process-local cache or partial snapshot becomes
 * available. Production durable journal/atomic checkpoint integration remains
 * necessary; this research state only persists via canonical replay input. */
export async function replayResearchBeaconState(session:ResearchBeaconSession,anchor:CanonicalResearchTip,expectedTip:CanonicalResearchTip,read:CanonicalResearchSource):Promise<ResearchBeaconSnapshot>{
  validateSession(session)
  // session is independently supplied; preserve it against caller mutation.
  const pinned=Object.freeze({...session,committee:Object.freeze([...session.committee])})
  if(!exact(anchor,['index','hash'])||!(anchor.index==='-1'&&anchor.hash==='0x0'||dec(anchor.index)&&token(anchor.hash)&&anchor.hash!=='0x0')||
    !exact(expectedTip,['index','hash'])||!(expectedTip.index==='-1'&&expectedTip.hash==='0x0'||dec(expectedTip.index)&&token(expectedTip.hash)&&expectedTip.hash!=='0x0')||
    BigInt(expectedTip.index)<BigInt(anchor.index)||BigInt(expectedTip.index)-BigInt(anchor.index)>4096n)throw Error('invalid or oversized research replay range')
  const target={...expectedTip};let tip={...anchor}
  let selection:ResearchBeaconSnapshot['selection'],lastRelease:ResearchBeaconSnapshot['lastRelease']
  let pinnedEvidence:ReturnType<typeof validatedSelection>|undefined
  for(let height=BigInt(anchor.index)+1n;height<=BigInt(target.index);height++){
    const record=await read(height.toString());if(!record)throw Error('canonical block unavailable')
    const canonical=await parseCanonicalBlock(pinned,record,height.toString(),tip.hash)
    const proof=record.evidence,marker=canonical.marker,nextRound=lastRelease?BigInt(lastRelease.round)+1n:1n
    if(!marker){if(proof!==undefined)throw Error('sidecar has no canonical marker')}
    else if(marker.kind==='select'){
      if(!proof||proof.kind!=='select'||!dec(proof.epoch,1n)||BigInt(proof.epoch)!==epochOf(pinned,nextRound)||selection?.epoch===proof.epoch)throw Error('unexpected or replacement dealer selection')
      if(marker.commitment!==researchSelectionCommitment(pinned,proof.epoch,proof.selected))throw Error('selection is not committed in canonical block')
      pinnedEvidence=validatedSelection(pinned,proof)
      selection={epoch:proof.epoch,tau:pinnedEvidence.tau,selected:pinnedEvidence.selected,at:canonical.tip}
    }else{
      if(!proof||proof.kind!=='release'||!exact(proof,['kind','round','output','openings','certificate'])||!selection||!pinnedEvidence||proof.round!==nextRound.toString()||
        BigInt(selection.epoch)!==epochOf(pinned,nextRound)||!hex(proof.output,64)||!Array.isArray(proof.openings)||proof.openings.length!==pinnedEvidence.selected.length)throw Error('unexpected beacon release or missing finalized selection')
      if(marker.commitment!==researchReleaseCommitment(pinned,proof.round,selection.tau,proof.output))throw Error('release is not committed in canonical block')
      const ctx:PqBeaconReleaseContext={network:PQ_NETWORK,chainId:pinned.chainId,sessionId:pinned.sessionId,epoch:selection.epoch,round:proof.round,batchSize:pinned.batchSize,tau:selection.tau,committee:pinned.committee}
      if(proof.certificate.output!==proof.output||!verifyPqBeaconReleaseCertificate(ctx,proof.certificate))throw Error('invalid matching release certificate')
      // Cold replay verifies the exact reconstructed contributions; neither
      // a signed arbitrary output nor a missing dealer gets a fallback.
      const recovered=recoverResearchBeacon(epochFor(pinned,selection.epoch),proof.round,pinnedEvidence.selected,pinnedEvidence.certified.map((c,i)=>({...c,openings:proof.openings[i]})))
      if(!recovered||recovered.tau!==selection.tau||recovered.output!==proof.output)throw Error('release does not match reconstructed selected dealers')
      lastRelease={round:proof.round,tau:selection.tau,output:proof.output,at:canonical.tip}
    }
    tip=canonical.tip
  }
  if(tip.hash!==target.hash)throw Error('canonical research replay did not reach expected tip')
  const deepFreeze=<T extends object>(value:T):Readonly<T>=>{for(const entry of Object.values(value))if(entry&&typeof entry==='object')deepFreeze(entry);return Object.freeze(value)}
  const snapshot=deepFreeze({tip,selection,lastRelease})
  verifiedSnapshots.set(snapshot,pinned)
  return snapshot
}

/** Research-only preview of deterministic execution material from an already
 * replay-verified prior finalized release. No current-block release, arbitrary
 * string, block-hash fallback or forged/deserialized snapshot is accepted.
 * This output is public and MUST NOT be used as a private cryptographic key. */
export function researchPriorExecutionSeed(snapshot:ResearchBeaconSnapshot,execution:{index:string;previousHash:string;transactionHash:string}):string|undefined{
  const session=verifiedSnapshots.get(snapshot)
  if(!session||!exact(execution,['index','previousHash','transactionHash'])||!dec(execution.index)||BigInt(execution.index)!==BigInt(snapshot.tip.index)+1n||execution.previousHash!==snapshot.tip.hash||!token(execution.transactionHash))throw Error('research execution is not on the verified canonical successor')
  const prior=snapshot.lastRelease
  if(!prior)return undefined
  return hash(['leofcoin:research-beacon-execution:v1',session.chainId,session.sessionId,...(session.commitmentContract===undefined?[]:['executed-research-commitment-v1',session.commitmentContract]),prior.round,prior.tau,prior.output,prior.at.index,prior.at.hash,execution.index,execution.previousHash,execution.transactionHash])
}
