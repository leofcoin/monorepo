/** Optional post-finality checkpoint sidecar coordination over the existing
 * authenticated validator transport. Absence of a checkpoint NEVER suppresses
 * v1 finality or authorizes a roster jump. Public activation remains unset. */
import {encodeValue,decodeValue} from '@leofcoin/binary'
import {H3_PUBLIC_CHECKPOINT_ACTIVATION_HEIGHT,H3_PUBLIC_CHECKPOINT_ROOT_ID,isConfiguredH3CheckpointAnchor,h3CheckpointRootBytes,h3LocalCheckpointRootId,verifyH3CheckpointSignature,encodeH3CheckpointCertificate,verifyH3CheckpointCertificate,advanceH3CheckpointAnchor,encodeH3CheckpointCacheBundle,type H3CheckpointAnchor,type H3CheckpointDescriptor,type H3CheckpointSignature} from '@leofcoin/lib/pq-h3-checkpoint'
import {publicChainId} from '@leofcoin/lib/pq-h3-public-profile'
import type {PqH3Genesis} from '@leofcoin/lib/pq-h3-genesis'
import {PqH3Ledger} from './pq-h3-ledger.js'
import {PqH3ValidatorJournal} from './pq-h3-validator-journal.js'
const limits={maxBytes:8192,maxDepth:4,maxNodes:16},same=(a:Uint8Array,b:Uint8Array)=>a.length===b.length&&a.every((v,i)=>v===b[i])
export type H3CheckpointTransport={accounts:()=>readonly string[];send:(account:string,bytes:Uint8Array)=>Promise<void>}
type Pending={anchor:H3CheckpointAnchor;descriptor:H3CheckpointDescriptor;chunks:Awaited<ReturnType<PqH3ValidatorJournal['signCheckpoint']>>['chunks'];votes:Map<number,H3CheckpointSignature>;own?:Uint8Array}
export class H3CheckpointCoordinator{
 #genesis:PqH3Genesis;#ledger:PqH3Ledger;#journal:PqH3ValidatorJournal;#transport:H3CheckpointTransport;#account:string;#start:bigint;#initialAnchor?:H3CheckpointAnchor;#anchor?:H3CheckpointAnchor;#root?:Uint8Array;#proofs:Uint8Array[]=[];#pending?:Pending;#lastVote?:Uint8Array;#queue=Promise.resolve<unknown>(undefined);#closed=false;#recovering=false;#nextRecoveryAt=0
 private constructor(g:PqH3Genesis,ledger:PqH3Ledger,journal:PqH3ValidatorJournal,transport:H3CheckpointTransport,start:bigint,account:string){this.#genesis=g;this.#ledger=ledger;this.#journal=journal;this.#transport=transport;this.#start=start;this.#account=account}
 static async create(g:PqH3Genesis,ledger:PqH3Ledger,journal:PqH3ValidatorJournal,transport:H3CheckpointTransport,syntheticRootHeight?:bigint){
  const isPublic=g.chainId===publicChainId,start=isPublic?H3_PUBLIC_CHECKPOINT_ACTIVATION_HEIGHT:syntheticRootHeight
  if(!g.validatorPolicy||start===undefined||!h3LocalCheckpointRootId(g)||isPublic&&!H3_PUBLIC_CHECKPOINT_ROOT_ID)return undefined
  if(start<0n||(start+1n)%BigInt(g.validatorPolicy.epochBlocks)!==0n||ledger.chainId!==g.chainId)throw Error('Checkpoint root must be a certified historical epoch boundary')
  const c=new H3CheckpointCoordinator(g,ledger,journal,transport,start,(await journal.state()).validator);await c.#initialize();return c
 }
 #run<T>(fn:()=>Promise<T>){const op=this.#queue.then(async()=>{if(this.#closed)return undefined as T;return fn()});this.#queue=op.then(()=>{},()=>{});return op}
 async #initialize(){
  if(!this.#anchor){
   const tip=await this.#ledger.tip();if(tip.index<this.#start)return
   const anchor=await this.#ledger.checkpointReplayAnchor(this.#start)
   if(anchor.id!==h3LocalCheckpointRootId(this.#genesis)||this.#genesis.chainId===publicChainId&&!isConfiguredH3CheckpointAnchor(anchor))throw Error('Certified local checkpoint root differs from independent configuration')
   this.#anchor=this.#initialAnchor=anchor;this.#root=h3CheckpointRootBytes(anchor)
  }
  // Another peer may have supplied a newer fully verified checkpoint while
  // this validator was offline. Re-derive its whole epoch proof lineage from
  // the same independently established root, never move backwards.
  const saved=this.#ledger.checkpointForPeer();if(saved&&saved.proof.height>this.#anchor.height){let anchor=this.#initialAnchor!;const proofs:Uint8Array[]=[];let priorSeen=anchor.id===this.#anchor.id
   for(const wire of saved.proofs){const proof=verifyH3CheckpointCertificate(anchor,wire);if(!proof.boundary)break;anchor=advanceH3CheckpointAnchor(anchor,proof);proofs.push(wire);if(anchor.id===this.#anchor.id)priorSeen=true}
   if(!priorSeen)throw Error('Checkpoint peer history conflicts with locally authenticated epoch anchor')
   if(anchor.height>this.#anchor.height){this.#anchor=anchor;this.#proofs=proofs;if(this.#pending&&this.#pending.descriptor.height<=anchor.height)this.#pending=undefined}
  }
 }
 /** Called immediately after actual durable finality, before next proposal.
  * Missing old sidecar is reconstructed in a separate worker, without holding
  * the live ledger/journal queue or changing v1 block production. */
 finalized(){return this.#run(async()=>{await this.#initialize();await this.#maybePrepare()})}
 async #maybePrepare(){
  if(!this.#anchor||!this.#root||this.#pending||this.#recovering)return
  const tip=await this.#ledger.tip(),anchor=this.#anchor,end=(anchor.epoch+1n)*BigInt(this.#genesis.validatorPolicy!.epochBlocks)-1n
  if(tip.index<end)return
  if(tip.index===end){try{await this.#ownVote(await this.#journal.signCheckpoint(anchor),anchor)}catch{};return}
  if(Date.now()<this.#nextRecoveryAt)return
  this.#recovering=true;this.#nextRecoveryAt=Date.now()+10000
  void this.#ledger.prepareHistoricalCheckpoint(anchor,end).then(prepared=>this.#run(async()=>{if(this.#anchor!==anchor||this.#pending)return;await this.#ownVote(await this.#journal.signCheckpoint(anchor,prepared),anchor)})).catch(()=>{}).finally(()=>{this.#recovering=false})
 }
 async #ownVote(signed:Awaited<ReturnType<PqH3ValidatorJournal['signCheckpoint']>>,anchor:H3CheckpointAnchor){
  const pending:Pending={anchor,descriptor:signed.descriptor,chunks:signed.chunks,votes:new Map([[signed.signature[0],signed.signature]])}
  pending.own=encodeValue(['h3-checkpoint-vote:v1',signed.descriptor.height,signed.signature[0],signed.signature[1]],limits);this.#pending=pending;this.#lastVote=pending.own
  void this.#broadcast(pending.own).catch(()=>{})
 }
 async #broadcast(wire:Uint8Array){const accounts=this.#transport.accounts().filter(a=>a!==this.#account).slice(0,64);await Promise.allSettled(accounts.map(a=>this.#transport.send(a,wire)))}
 gossip(){return this.#run(async()=>{await this.#initialize();await this.#maybePrepare();if(this.#lastVote)void this.#broadcast(this.#lastVote).catch(()=>{})})}
 receive(from:string,input:Uint8Array){return this.#run(async()=>{
  const pending=this.#pending;if(!pending||!this.#root||!this.#transport.accounts().includes(from)||!(input instanceof Uint8Array)||!input.length||input.length>limits.maxBytes)return
  const d=decodeValue(input,limits);if(!Array.isArray(d)||d.length!==4||d[0]!=='h3-checkpoint-vote:v1'||d[1]!==pending.descriptor.height||!same(encodeValue(d,limits),input))return
  const signed=verifyH3CheckpointSignature(pending.anchor,pending.descriptor,[d[2],d[3]],from);if(pending.votes.has(signed[0]))return;pending.votes.set(signed[0],signed)
  if(pending.votes.size<3)return
  const entries=[...pending.votes.values()].sort((a,b)=>a[0]-b[0]).slice(0,3),wire=encodeH3CheckpointCertificate(pending.anchor,pending.descriptor,entries),proof=verifyH3CheckpointCertificate(pending.anchor,wire)
  if(!proof.boundary)throw Error('Expected certified epoch sidecar')
  const proofs=[...this.#proofs,wire],chunks=Array.from({length:pending.chunks.manifest.count},(_,i)=>pending.chunks.chunk(i)),artifact=encodeH3CheckpointCacheBundle({root:this.#root,proofs,chunks})
  await this.#ledger.saveCheckpoint(artifact);this.#anchor=advanceH3CheckpointAnchor(pending.anchor,proof);this.#proofs=proofs;this.#pending=undefined
 })}
 close(){this.#closed=true;this.#pending=undefined;this.#lastVote=undefined}
}
