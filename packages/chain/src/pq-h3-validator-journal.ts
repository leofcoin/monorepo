/** Native private H3 signing journal: verified ledger execution and durable
 * one-slot decisions/outbox, fixed pinned roster and local round locks.
 * A driver must still enforce phase timers and send/receive policy. */
import { mkdir,lstat,realpath,readdir } from 'node:fs/promises'
import { dirname,join,resolve } from 'node:path'
import { encodeValue,decodeValue } from '@leofcoin/binary'
import {bytesToHex,hexToBytes} from '@noble/hashes/utils.js'
import {ml_dsa87} from '@noble/post-quantum/ml-dsa.js'
import {isConfiguredH3CheckpointAnchor,type H3CheckpointAnchor} from '@leofcoin/lib/pq-h3-checkpoint'
import {publicChainId} from '@leofcoin/lib/pq-h3-public-profile'
import Store from '@leofcoin/storage/store'
import { PQ_H3_PROFILE,PQ_H3_NETWORK,PQ_H3_SCHEME,PQ_H3_ID_PREFIX,PQ_H3_MAX_TRANSACTION_BYTES,PQ_H3_HEIGHT_LIMIT,assertPqH3Id,pqH3ContentId,createPqH3SignaturePreimage,pqH3SignatureContext } from '@leofcoin/lib/pq-h3-profile'
import {decodePqH3Address,assertPqH3Address} from '@leofcoin/lib/pq-h3-address'
import {isH3MembershipRoster,type H3MembershipRoster} from '@leofcoin/lib/pq-h3-validator-admission'
import { validatePqH3Genesis,type PqH3Genesis } from '@leofcoin/lib/pq-h3-genesis'
import {h3PaymentProposalClockAcceptable} from '@leofcoin/lib/pq-h3-payment-policy'
import { H3_MAX_BLOCK_BYTES,H3_MAX_VOTE_BYTES,H3_MAX_BLOCK_TRANSACTIONS,H3_MAX_CERTIFICATE_BYTES,H3_MAX_ROUND_PROPOSAL_BYTES,
  signH3Vote,verifyH3Vote,h3VoteBytes,encodeH3UnsignedVote,inspectH3Vote,inspectH3Block,inspectH3BlockIdentity,
  verifyH3PrevoteProof,h3PrevoteProofBytes,encodeH3UnsignedRoundProposal,signH3RoundProposal,verifyH3RoundProposal,h3RoundProposalBytes,inspectH3UnsignedRoundProposal,
  permitsH3Prevote,type H3ProofSigner,type H3VoteScope,type VerifiedH3PrevoteProof,type VerifiedH3RoundProposal } from '@leofcoin/lib/pq-h3-consensus'
import {H3_JOURNAL_PRUNE_FLOOR_KEY,verifyH3JournalPruneFloor,compactH3FinalizedJournal,reclaimH3JournalDisk} from './pq-h3-journal-compaction.js'
import { PqH3Ledger,type PqH3LedgerBody,type PqH3LedgerPreview,type PqH3LedgerTip,type PreparedH3Checkpoint } from './pq-h3-ledger.js'

export type PqH3JournalPhase='proposal'|'prevote'|'precommit'
export type PqH3PhaseEvidence={kind:'prevote'|'precommit';bytes:Uint8Array}
export type PqH3JournalState={height:bigint;parent:string;round:bigint;validator:string;locked:Uint8Array|null;valid:Uint8Array|null}
type Height={height:bigint;parent:string}
type Slot={kind:PqH3JournalPhase;scope:H3VoteScope;parent:string;unsigned:Uint8Array;bytes:Uint8Array;wire?:Uint8Array}
type State=Height & {round:bigint;entered:Set<bigint>;locked:VerifiedH3PrevoteProof|null;valid:VerifiedH3PrevoteProof|null;
  proofs:Map<bigint,VerifiedH3PrevoteProof>;locks:Map<bigint,VerifiedH3PrevoteProof>;slots:Map<string,Slot>;bodies:Set<string>;candidates:Set<string>}
const DB='h3-votes'
const ROOT='root'
const MAX_HEIGHT=PQ_H3_HEIGHT_LIMIT, MAX_ROUND=128n, MAX_CURRENT_KEYS=8192, MAX_RECORD=128*1024
const limits={maxBytes:MAX_RECORD,maxDepth:8,maxNodes:64}
const bodyLimits={maxBytes:256*1024,maxDepth:8,maxNodes:64}
const same=(a:Uint8Array,b:Uint8Array)=>a.length===b.length&&a.every((v,i)=>v===b[i])
const check=(condition:unknown,message:string)=>{if(!condition)throw new Error(message)}
const coordinate=(n:unknown,max:bigint):n is bigint=>typeof n==='bigint'&&n>=0n&&n<max
const exact=(v:unknown,keys:readonly string[])=>!!v&&typeof v==='object'&&!Array.isArray(v)&&Object.keys(v).length===keys.length&&keys.every(k=>Object.hasOwn(v,k))
function bounded(v:unknown,max:number):Uint8Array{
  if(!(v instanceof Uint8Array)||!v.length||v.length>max)throw new TypeError('Invalid bounded H3 journal bytes')
  return Uint8Array.from(v)
}
const frame=(v:unknown)=>encodeValue(v,limits)
const unframe=(bytes:Uint8Array)=>{
  const raw=bounded(bytes,MAX_RECORD),d=decodeValue(raw,limits)
  check(same(raw,frame(d)),'Noncanonical H3 journal frame');return d
}
const pad=(n:bigint)=>String(n).padStart(4,'0')
const heightKey=(h:bigint)=>'height:'+pad(h)
const slotName=(round:bigint,kind:PqH3JournalPhase)=>pad(round)+':'+kind
const blockSuffix=(id:string)=>assertPqH3Id(id,'block').slice(-128)
const bodyKey=(height:bigint,id:string)=>'body:'+pad(height)+':'+blockSuffix(id)
const candidateKey=(height:bigint,round:bigint,id:string)=>'candidate:'+pad(height)+':'+pad(round)+':'+blockSuffix(id)
const keyed=(kind:string,height:bigint,round:bigint,phase?:PqH3JournalPhase)=>kind+':'+pad(height)+':'+pad(round)+(phase?':'+phase:'')
const phaseAllowed=(kind:unknown):kind is PqH3JournalPhase=>kind==='proposal'||kind==='prevote'||kind==='precommit'
async function rootDirectory(input:string,create:boolean){
  const root=resolve(input)
  check(root===input&&await realpath(dirname(root))===dirname(root),'H3 signing requires canonical separate root')
  if(create)await mkdir(root,{mode:0o700})
  const stat=await lstat(root)
  check(stat.isDirectory()&&!stat.isSymbolicLink()&&(stat.mode&0o077)===0&&
    (process.getuid===undefined||stat.uid===process.getuid())&&await realpath(root)===root,'Invalid private H3 signing root')
  const entries=await readdir(root)
  if(create)check(entries.length===0,'H3 signing creation requires fresh root')
  else {
    check(entries.length===1&&entries[0]===DB,'Missing or unexpected H3 signing database')
    const db=join(root,DB),ds=await lstat(db)
    check(ds.isDirectory()&&!ds.isSymbolicLink()&&await realpath(db)===db,'Invalid H3 signing directory')
    const files=await readdir(db,{withFileTypes:true})
    check(files.some(f=>f.name==='CURRENT'&&f.isFile())&&files.every(f=>f.isFile()&&!f.isSymbolicLink()),'Missing or unsafe H3 signing database')
  }
  return root
}
function snapshotBody(input:PqH3LedgerBody){
  check(input&&coordinate(input.round,MAX_ROUND)&&Array.isArray(input.transactions)&&input.transactions.length<=H3_MAX_BLOCK_TRANSACTIONS,'Invalid bounded H3 proposal body')
  return {block:bounded(input.block,H3_MAX_BLOCK_BYTES),round:input.round,transactions:input.transactions.map(v=>bounded(v,PQ_H3_MAX_TRANSACTION_BYTES))}
}
function snapshotPreview(input:PqH3LedgerPreview):PqH3LedgerPreview{
  check(exact(input,['block','round','transactions','proposal']),'Invalid H3 validator proposal request')
  return {...snapshotBody(input),proposal:bounded(input.proposal,H3_MAX_ROUND_PROPOSAL_BYTES)}
}
function snapshotEvidence(input:readonly PqH3PhaseEvidence[]):PqH3PhaseEvidence[]{
  check(Array.isArray(input)&&input.length<=4,'Invalid bounded H3 phase evidence')
  return input.map(v=>{
    check(exact(v,['kind','bytes'])&&(v.kind==='prevote'||v.kind==='precommit'),'Invalid H3 evidence phase')
    return {kind:v.kind,bytes:bounded(v.bytes,H3_MAX_VOTE_BYTES)}
  })
}
function scopeFromBlock(genesis:PqH3Genesis,body:PqH3LedgerBody):H3VoteScope {
  const d=inspectH3BlockIdentity(genesis,body.block)
  check(coordinate(d.index,MAX_HEIGHT),'Invalid H3 proposed block bytes')
  return {index:d.index,round:body.round,blockId:d.id}
}
const digest=(id:string,kind:'chain'|'contract'|'block')=>hexToBytes(assertPqH3Id(id,kind).slice((PQ_H3_ID_PREFIX+kind+':').length))
const parentDigest=(id:string)=>id==='0x0'?null:digest(id,'block')
const valueDigest=(id:string)=>id==='nil'?null:digest(id,'block')
function valueId(value:unknown){
  if(value===null)return 'nil'
  const raw=bounded(value,64);check(raw.length===64,'Invalid H3 decision block digest');return PQ_H3_ID_PREFIX+'block:'+bytesToHex(raw)
}
function heightFromTip(tip:Readonly<PqH3LedgerTip>):Height{
  const height=tip.index+1n
  check(coordinate(height,MAX_HEIGHT),'H3 signing height outside representable range')
  if(height===0n)check(tip.id==='0x0','Invalid H3 genesis parent')
  else assertPqH3Id(tip.id,'block')
  return {height,parent:tip.id}
}
/** A validator must own one journal root per chain/account. An independent
 * cloned key/root remains an operational risk. Never exposes raw signing. */
export class PqH3ValidatorJournal {
  #genesis:PqH3Genesis
  #context:PqH3Genesis|H3MembershipRoster
  #validator:string
  #signer:H3ProofSigner
  #store:Store
  #ledger:PqH3Ledger
  #queue:Promise<unknown>=Promise.resolve()
  #closed=false
  #highestReserved?:bigint
  #pruneVerified=false
  private constructor(genesis:PqH3Genesis,validator:string,signer:H3ProofSigner,ledger:PqH3Ledger,store:Store){
    this.#genesis=genesis;this.#context=genesis;this.#validator=validator;this.#signer=signer;this.#ledger=ledger;this.#store=store
  }
  static create(root:string,genesisBytes:Uint8Array,chainId:string,validator:string,signer:H3ProofSigner,ledger:PqH3Ledger){
    return PqH3ValidatorJournal.#start(root,genesisBytes,chainId,validator,signer,ledger,true)
  }
  static open(root:string,genesisBytes:Uint8Array,chainId:string,validator:string,signer:H3ProofSigner,ledger:PqH3Ledger){
    return PqH3ValidatorJournal.#start(root,genesisBytes,chainId,validator,signer,ledger,false)
  }
  static async #start(root:string,genesisBytes:Uint8Array,chainId:string,validator:string,signer:H3ProofSigner,ledger:PqH3Ledger,create:boolean){
    const genesis=validatePqH3Genesis(bounded(genesisBytes,4*1024*1024),chainId)
    assertPqH3Address(validator)
    check((genesis.validatorPolicy||genesis.committee.includes(validator))&&ledger instanceof PqH3Ledger&&ledger.chainId===chainId,'H3 signing requires pinned validator and actual matching ledger')
    const directory=await rootDirectory(root,create),store=new Store()
    const result=new PqH3ValidatorJournal(genesis,validator,signer,ledger,store)
    try{
      result.#checkSigner()
      await store.init(DB,directory,1,false,false);await store.db.open()
      const marker=frame(['h3-validator-root:v1',digest(chainId,'chain'),digest(genesis.addresses.validators,'contract'),genesis.validatorPolicy?decodePqH3Address(validator):genesis.committee.indexOf(validator)])
      if(create){
        check((await store.keys(1)).length===0,'H3 signing store must be empty')
        check(await store.reserveUnique(ROOT,marker)==='new','H3 signing root already initialized')
      }else check(same(await store.get(ROOT),marker),'H3 signing root scope mismatch')
      await PqH3Ledger.withJournalCompaction(ledger,async(tip,lookup)=>{await verifyH3JournalPruneFloor(store.db,result.#pruneScope(),tip.index,lookup);result.#pruneVerified=true})
      await result.state()
      return result
    }catch(error){try{await store.db?.close()}catch{};throw error}
  }
  #pruneScope(){return {chainId:this.#genesis.chainId,validator:this.#validator,dynamicRoster:!!this.#genesis.validatorPolicy}}
  #checkSigner(){
    const s=this.#signer as H3ProofSigner & {sign?:unknown;locked?:unknown}
    check(s&&s.network===PQ_H3_NETWORK&&s.scheme===PQ_H3_SCHEME&&s.chainId===this.#genesis.chainId&&s.selectedAccount===this.#validator&&
      s.sign===undefined&&typeof s.signPreimage==='function','Explicit matching H3 validator signer required')
  }
  #run<T>(fn:()=>Promise<T>):Promise<T>{
    const operation=this.#queue.then(async()=>{if(this.#closed)throw new Error('H3 signing journal closed');this.#checkSigner();return fn()})
    this.#queue=operation.then(()=>{},()=>{})
    return operation
  }
  #heightRecord(h:Height){return frame(['h3-validator-height:v1',h.height,parentDigest(h.parent),...(isH3MembershipRoster(this.#context)?[hexToBytes(this.#context.rosterDigest)]:[])])}
  #enterRecord(h:Height,r:bigint){return frame(['h3-validator-round:v1',h.height,parentDigest(h.parent),r])}
  #decision(h:Height,kind:PqH3JournalPhase,scope:H3VoteScope,unsigned:Uint8Array){
    return frame(['h3-validator-decision:v1',digest(this.#genesis.chainId,'chain'),this.#genesis.validatorPolicy?decodePqH3Address(this.#validator):this.#genesis.committee.indexOf(this.#validator),h.height,parentDigest(h.parent),scope.round,kind,valueDigest(scope.blockId),unsigned])
  }
  #unsigned(scope:H3VoteScope,kind:PqH3JournalPhase,value:Uint8Array) {
    if(kind==='proposal'){
      const d=inspectH3UnsignedRoundProposal(this.#context,scope,value)
      check(d.from===this.#validator,'Invalid unsigned H3 proposal decision')
    }else check(same(value,encodeH3UnsignedVote(this.#context,kind,scope,this.#validator)),'Invalid unsigned H3 phase decision')
  }
  #decodeDecision(h:Height,kind:PqH3JournalPhase,r:bigint,bytes:Uint8Array):Slot{
    const d=unframe(bytes)
    if(!Array.isArray(d)||d.length!==9||d[0]!=='h3-validator-decision:v1'||d[3]!==h.height||d[5]!==r||d[6]!==kind)
      throw new Error('Corrupt H3 signing decision scope')
    const scope={index:h.height,round:r,blockId:valueId(d[7])}
    const unsigned=bounded(d[8],kind==='proposal'?H3_MAX_ROUND_PROPOSAL_BYTES:H3_MAX_VOTE_BYTES)
    this.#unsigned(scope,kind,unsigned)
    check(same(bytes,this.#decision(h,kind,scope,unsigned)),'Corrupt H3 signing decision bytes')
    return {kind,scope,parent:h.parent,unsigned,bytes}
  }
  #verifyWire(slot:Slot,value:Uint8Array){
    const wire=bounded(value,slot.kind==='proposal'?H3_MAX_ROUND_PROPOSAL_BYTES:H3_MAX_VOTE_BYTES)
    const verified=slot.kind==='proposal'?verifyH3RoundProposal(this.#context,slot.scope,wire):verifyH3Vote(this.#context,slot.kind,wire,slot.scope)
    const d=unframe(wire)
    check(verified.from===this.#validator&&Array.isArray(d)&&d.length===3&&same(bounded(d[1],MAX_RECORD),slot.unsigned),'H3 outgoing does not match reservation')
    return wire
  }
  #proofFromBytes(h:Height,r:bigint,bytes:Uint8Array){
    const d=unframe(bytes)
    check(Array.isArray(d)&&d.length===(this.#genesis.validatorPolicy?6:5),'Invalid durable H3 prevote proof')
    return verifyH3PrevoteProof(this.#context,{index:h.height,round:r,blockId:valueId(d[3])},bytes)
  }
  async #load(tip:Readonly<PqH3LedgerTip>,context:PqH3Genesis|H3MembershipRoster):Promise<State>{
    this.#context=context
    const h=heightFromTip(tip)
    const keyHeight=(key:string):bigint=>{
      const match=/^(?:checkpoint-decision|checkpoint-wire):([0-9]{4,16})$/.exec(key)??/^height:([0-9]{4,16})$/.exec(key)??/^(?:enter|valid|lock):([0-9]{4,16}):[0-9]{4}$/.exec(key)??/^(?:vote|wire):([0-9]{4,16}):[0-9]{4}:(?:proposal|prevote|precommit)$/.exec(key)??/^body:([0-9]{4,16}):[0-9a-f]{128}$/.exec(key)??/^candidate:([0-9]{4,16}):[0-9]{4}:[0-9a-f]{128}$/.exec(key)
      check(match,'Corrupt H3 journal key')
      const at=BigInt(match![1]);check(coordinate(at,MAX_HEIGHT)&&pad(at)===match![1],'Corrupt H3 journal height');return at
    }
    // Historical records remain immutable. Verify the complete namespace once
    // on exclusive open; subsequent signing checks inspect only the current
    // height ranges, not the entire lifetime of the journal on every vote.
    if(this.#highestReserved===undefined){
      check(await this.#store.has(ROOT),'H3 signing journal root invalid')
      let highest=-1n
      for await(const key of this.#store.db.keys()){
        if(key===ROOT)continue
        if(key===H3_JOURNAL_PRUNE_FLOOR_KEY){check(this.#pruneVerified,'Unverified H3 prune floor');continue}
        const at=keyHeight(key)
        if(key.startsWith('checkpoint-')){
          check(at<h.height,'H3 signer refuses rollback behind finalized checkpoint')
          const decision=await this.#store.get('checkpoint-decision:'+pad(at)),d=unframe(decision)
          check(Array.isArray(d)&&d.length===5&&d[0]==='h3-checkpoint-decision:v1'&&d[1]===this.#genesis.chainId&&d[2]===this.#validator&&d[3]===at&&d[4] instanceof Uint8Array,'Missing or corrupt checkpoint signing reservation')
          if(key.startsWith('checkpoint-wire:'))check((await this.#store.get(key)).length===4627,'Corrupt checkpoint outbox')
          continue
        }
        check(at<=h.height,'H3 signer refuses ledger rollback behind durable signing height')
        if(at<h.height)check(await this.#store.has(heightKey(at)),'Missing historical H3 signing height reservation')
        if(at>highest)highest=at
      }
      this.#highestReserved=highest
    }
    check(this.#highestReserved<=h.height,'H3 signer refuses ledger rollback behind durable signing height')
    const relevant:string[]=[]
    if(await this.#store.has(heightKey(h.height)))relevant.push(heightKey(h.height))
    for(const kind of ['enter','valid','lock','vote','wire','body','candidate']){
      const prefix=kind+':'+pad(h.height)+':'
      for await(const key of this.#store.db.keys({gte:prefix,lt:prefix+'~',limit:MAX_CURRENT_KEYS+1})){
        check(keyHeight(key)===h.height,'Invalid current H3 journal key')
        relevant.push(key);check(relevant.length<=MAX_CURRENT_KEYS,'H3 current-height signing journal capacity exceeded')
      }
    }
    // A joining or departed account follows finality without reserving or
    // signing a slot. The next committee comes exclusively from ledger replay.
    if(!context.committee.includes(this.#validator)){
      check(!relevant.length,'Inactive H3 validator has current-height signing records')
      return {...h,round:0n,entered:new Set(),locked:null,valid:null,proofs:new Map(),locks:new Map(),slots:new Map(),bodies:new Set(),candidates:new Set()}
    }

    if(!relevant.includes(heightKey(h.height))){
      check(relevant.length===0,'Missing H3 durable height reservation')
      await this.#store.reserveUnique(heightKey(h.height),this.#heightRecord(h))
      this.#highestReserved=h.height
      relevant.push(heightKey(h.height))
    }else check(same(await this.#store.get(heightKey(h.height)),this.#heightRecord(h)),'H3 durable signing parent mismatch')
    const initial=keyed('enter',h.height,0n)
    if(!relevant.includes(initial)){
      check(relevant.length===1,'Missing H3 initial durable round')
      await this.#store.reserveUnique(initial,this.#enterRecord(h,0n));relevant.push(initial)
    }
    const state:State={...h,round:0n,entered:new Set(),locked:null,valid:null,proofs:new Map(),locks:new Map(),slots:new Map(),bodies:new Set(),candidates:new Set()}
    const pendingWires:string[]=[]
    for(const key of relevant.sort()){
      if(key===heightKey(h.height))continue
      if(key.startsWith('body:')){state.bodies.add(key);continue}
      if(key.startsWith('candidate:')){state.candidates.add(key);continue}
      const m=/^(enter|lock|valid|vote|wire):[0-9]{4,16}:([0-9]{4})(?::(proposal|prevote|precommit))?$/.exec(key)
      if(!m)throw new Error('Corrupt current H3 journal key')
      const [,type,roundString,kind]=m,r=BigInt(roundString)
      check(coordinate(r,MAX_ROUND),'Invalid durable H3 round')
      if(type==='enter'){
        check(same(await this.#store.get(key),this.#enterRecord(h,r)),'Corrupt H3 durable round entry')
        state.entered.add(r);if(r>state.round)state.round=r
      }else if(type==='lock'||type==='valid'){
        const p=this.#proofFromBytes(h,r,await this.#store.get(key)),old=state.proofs.get(r)
        check(!old||old.blockId===p.blockId,'Conflicting H3 prevote evidence at same round')
        state.proofs.set(r,p)
        if(type==='lock'){state.locks.set(r,p);if(!state.locked||r>state.locked.round)state.locked=p}
        if(!state.valid||r>state.valid.round)state.valid=p
      }else if(type==='vote'){
        check(phaseAllowed(kind),'Invalid H3 decision phase')
        state.slots.set(slotName(r,kind as PqH3JournalPhase),this.#decodeDecision(h,kind as PqH3JournalPhase,r,await this.#store.get(key)))
      }else pendingWires.push(key)
    }
    check(state.bodies.size<=128&&state.candidates.size<=256,'H3 candidate archive capacity exceeded')
    for(const proof of state.proofs.values())check(state.bodies.has(bodyKey(h.height,proof.blockId))&&
      state.candidates.has(candidateKey(h.height,proof.round,proof.blockId)),'H3 durable proof lost archived candidate')
    if(state.valid)check(state.valid.round<=state.round,'H3 valid proof beyond durable round')
    for(const [r] of state.locks)check(state.entered.has(r),'H3 lock without durable entered round')
    for(const slot of state.slots.values()){
      check(state.entered.has(slot.scope.round),'H3 vote without durable entered round')
      if(slot.kind==='precommit'&&slot.scope.blockId!=='nil')
        check(state.locks.get(slot.scope.round)?.blockId===slot.scope.blockId,'H3 precommit decision without durable matching lock')
      if(slot.scope.blockId!=='nil'){
        check(state.bodies.has(bodyKey(h.height,slot.scope.blockId)),'H3 signing decision lost archived body')
        if(slot.kind!=='proposal')check(state.candidates.has(candidateKey(h.height,slot.scope.round,slot.scope.blockId)),'H3 phase decision lost archived proposal')
      }
      if(slot.kind==='proposal'){
        const d=inspectH3UnsignedRoundProposal(this.#context,slot.scope,slot.unsigned),r=d.validRound
        if(r!==null){
          // A reservation that justified a re-proposal must retain the
          // earlier durable evidence, even when its wire is already signed.
          check(typeof r==='bigint'&&state.proofs.get(r)?.blockId===slot.scope.blockId,'H3 re-proposal decision lost durable valid-round evidence')
        }
      }
    }
    for(const key of pendingWires){
      const suffix=key.split(':').slice(2).join(':'),slot=state.slots.get(suffix)
      if(!slot)throw new Error('Orphan H3 outgoing wire without decision')
      slot.wire=this.#verifyWire(slot,await this.#store.get(key))
      if(slot.kind==='proposal'){
        const archive=candidateKey(h.height,slot.scope.round,slot.scope.blockId)
        check(state.candidates.has(archive)&&same(await this.#store.get(archive),slot.wire),'H3 outgoing proposal lost exact archived candidate')
      }
    }
    for(const slot of state.slots.values())if(slot.kind==='precommit')
      check(state.slots.get(slotName(slot.scope.round,'prevote'))?.wire,'H3 precommit without prior local prevote')
    return state
  }
  #stateView(s:State):PqH3JournalState{
    return {height:s.height,parent:s.parent,round:s.round,validator:this.#validator,
      locked:s.locked?h3PrevoteProofBytes(s.locked):null,valid:s.valid?h3PrevoteProofBytes(s.valid):null}
  }
  state(){return this.#run(()=>PqH3Ledger.withCurrentTip(this.#ledger,async (tip,context)=>this.#stateView(await this.#load(tip,context))))}
  /** Recover an unfinished local coordinate without guessing its value. */
  decision(kind:PqH3JournalPhase,round:bigint){
    return this.#run(()=>PqH3Ledger.withCurrentTip(this.#ledger,async (tip,context)=>{
      check(phaseAllowed(kind)&&coordinate(round,MAX_ROUND),'Invalid H3 decision query')
      const s=await this.#load(tip,context),slot=s.slots.get(slotName(round,kind))
      return slot?{...slot.scope,parent:slot.parent,kind:slot.kind,hasWire:!!slot.wire}:undefined
    }))
  }
  outgoing(kind:PqH3JournalPhase,round:bigint){
    return this.#run(()=>PqH3Ledger.withCurrentTip(this.#ledger,async (tip,context)=>{
      check(phaseAllowed(kind)&&coordinate(round,MAX_ROUND),'Invalid H3 outgoing scope')
      const s=await this.#load(tip,context),wire=s.slots.get(slotName(round,kind))?.wire
      return wire?Uint8Array.from(wire):undefined
    }))
  }
  #bodyFrame(s:Height,id:string,body:PqH3LedgerBody){
    const value=snapshotBody(body),scope=scopeFromBlock(this.#genesis,value),d=inspectH3Block(this.#context,value.block)
    check(scope.index===s.height&&scope.blockId===id&&d.previousHash===s.parent&&
      Array.isArray(d.transactionIds)&&d.transactionIds.length===value.transactions.length,'Invalid H3 archived block ancestry or transaction count')
    for(let i=0;i<value.transactions.length;i++)
      check(pqH3ContentId('transaction',value.transactions[i],this.#genesis.chainId)===d.transactionIds[i],'Invalid H3 archived transaction identity')
    return encodeValue(['h3-candidate-body:v1',value.block,value.transactions],bodyLimits)
  }
  async #archiveBody(s:State,scope:H3VoteScope,body:PqH3LedgerBody){
    check(this.#context.committee.includes(this.#validator),'Inactive H3 validator cannot archive signing candidates')
    const key=bodyKey(s.height,scope.blockId)
    check(s.bodies.has(key)||s.bodies.size<128,'H3 candidate body archive capacity exceeded')
    await this.#store.reserveUnique(key,this.#bodyFrame(s,scope.blockId,body))
    s.bodies.add(key)
  }
  async #archivePreview(s:State,scope:H3VoteScope,body:PqH3LedgerPreview){
    await this.#archiveBody(s,scope,body)
    verifyH3RoundProposal(this.#context,scope,body.proposal)
    const key=candidateKey(s.height,scope.round,scope.blockId)
    check(s.candidates.has(key)||s.candidates.size<256,'H3 candidate proposal archive capacity exceeded')
    await this.#store.reserveUnique(key,body.proposal)
    s.candidates.add(key)
  }
  async #readBody(s:State,id:string,round:bigint):Promise<PqH3LedgerBody>{
    const key=bodyKey(s.height,id)
    check(s.bodies.has(key)&&coordinate(round,MAX_ROUND),'H3 archived candidate unavailable')
    const bytes=bounded(await this.#store.get(key),bodyLimits.maxBytes),d=decodeValue(bytes,bodyLimits)
    if(!Array.isArray(d)||d.length!==3||d[0]!=='h3-candidate-body:v1')
      throw new Error('Invalid H3 archived body scope')
    const body=snapshotBody({block:d[1],round,transactions:d[2]})
    check(same(bytes,this.#bodyFrame(s,id,body)),'Invalid H3 archived body bytes')
    return body
  }
  /** Exact archived body for a current-height local valid value or
   * interrupted proposal. Never substitutes missing transaction bytes. */
  candidateBody(id:string,round:bigint):Promise<PqH3LedgerBody>{
    return this.#run(()=>PqH3Ledger.withCurrentTip(this.#ledger,async (tip,context)=>this.#readBody(await this.#load(tip,context),id,round)))
  }
  candidate(id:string,round:bigint):Promise<PqH3LedgerPreview>{
    return this.#run(()=>PqH3Ledger.withCurrentTip(this.#ledger,async (tip,context)=>{
      const s=await this.#load(tip,context),body=await this.#readBody(s,id,round),key=candidateKey(s.height,round,id)
      check(s.candidates.has(key),'Missing exact archived H3 proposal')
      const proposal=bounded(await this.#store.get(key),H3_MAX_ROUND_PROPOSAL_BYTES)
      verifyH3RoundProposal(this.#context,{index:s.height,round,blockId:id},proposal)
      return {...body,proposal}
    }))
  }
  #evidence(s:State,votes:PqH3PhaseEvidence[],round:bigint,minimum:number,kind?:'prevote'|'precommit'){
    check(votes.length>=minimum&&votes.length<=4,'Insufficient authenticated H3 round evidence')
    const members=new Set<string>()
    for(const vote of votes){
      check(!kind||vote.kind===kind,'Unexpected H3 round evidence phase')
      const d=inspectH3Vote(this.#context,vote.bytes)
      const verified=verifyH3Vote(this.#context,vote.kind,vote.bytes,{index:s.height,round,blockId:d.blockId})
      check(!members.has(verified.from),'Duplicate H3 round evidence member');members.add(verified.from)
    }
  }
  async #enter(s:State,r:bigint){
    check(this.#context.committee.includes(this.#validator),'Inactive H3 validator cannot enter round')
    check(coordinate(r,MAX_ROUND)&&r>=s.round,'Cannot regress or exceed H3 durable round')
    await this.#store.reserveUnique(keyed('enter',s.height,r),this.#enterRecord(s,r))
    return r
  }
  /** f+1 independently verified higher-round phase messages, never a lone
   * proposal or unauthenticated round number. */
  async catchUp(round:bigint,evidence:readonly PqH3PhaseEvidence[]){
    const votes=snapshotEvidence(evidence)
    return this.#run(()=>PqH3Ledger.withCurrentTip(this.#ledger,async (tip,context)=>{
      const s=await this.#load(tip,context);check(coordinate(round,MAX_ROUND)&&round>s.round,'H3 catch-up must advance round')
      this.#evidence(s,votes,round,2);return this.#enter(s,round)
    }))
  }
  /** Local driver calls only after its precommit timeout, armed by quorum. */
  async advanceAfterPrecommit(evidence:readonly PqH3PhaseEvidence[]){
    const votes=snapshotEvidence(evidence)
    return this.#run(()=>PqH3Ledger.withCurrentTip(this.#ledger,async (tip,context)=>{
      const s=await this.#load(tip,context)
      this.#evidence(s,votes,s.round,3,'precommit')
      return this.#enter(s,s.round+1n)
    }))
  }
  #checkProposal(s:State,body:PqH3LedgerPreview,scope:H3VoteScope):VerifiedH3RoundProposal{
    check(scope.index===s.height&&scope.round===s.round,'Stale H3 proposal height or round')
    return verifyH3RoundProposal(this.#context,scope,body.proposal)
  }
  async #remember(s:State,proof:VerifiedH3PrevoteProof,lock:boolean){
    check(this.#context.committee.includes(this.#validator),'Inactive H3 validator cannot reserve proof')
    check(proof.index===s.height&&proof.chainId===this.#genesis.chainId&&proof.round<=s.round&&(!lock||proof.round===s.round),'Invalid H3 durable prevote evidence')
    const old=s.proofs.get(proof.round)
    check(!old||old.blockId===proof.blockId,'Conflicting H3 proof at the same round')
    if(lock&&s.locked)check(proof.round>=s.locked.round&&(proof.round!==s.locked.round||proof.blockId===s.locked.blockId),'Cannot regress or replace H3 round lock')
    const key=keyed(lock?'lock':'valid',s.height,proof.round)
    if(await this.#store.has(key)){
      const existing=this.#proofFromBytes(s,proof.round,await this.#store.get(key))
      check(existing.blockId===proof.blockId,'Conflicting H3 durable proof')
    }else{
      await this.#store.reserveUnique(key,h3PrevoteProofBytes(proof))
    }
  }
  async rememberValid(input:PqH3LedgerPreview,proofBytes:Uint8Array){
    const body=snapshotPreview(input),bytes=bounded(proofBytes,H3_MAX_CERTIFICATE_BYTES),scope=scopeFromBlock(this.#genesis,body)
    return this.#run(()=>PqH3Ledger.withVerifiedPreview(this.#ledger,body,async(result,tip,context)=>{
      const s=await this.#load(tip,context)
      check(result.id===scope.blockId&&scope.index===s.height&&scope.round<=s.round,'Invalid H3 valid-value preview')
      const proof=verifyH3PrevoteProof(this.#context,scope,bytes)
      await this.#archivePreview(s,scope,body)
      await this.#remember(s,proof,false)
      return this.#stateView(await this.#load(tip,context))
    }))
  }
  #phaseUnsigned(scope:H3VoteScope,kind:'prevote'|'precommit'){
    check(this.#context.committee.includes(this.#validator),'Inactive H3 validator cannot sign')
    return encodeH3UnsignedVote(this.#context,kind,scope,this.#validator)
  }
  async #prepare(s:State,kind:PqH3JournalPhase,scope:H3VoteScope,unsigned:Uint8Array){
    check(this.#context.committee.includes(this.#validator),'Inactive H3 validator cannot sign')
    check(scope.index===s.height&&scope.round===s.round,'Stale H3 signing coordinate')
    this.#unsigned(scope,kind,unsigned)
    const bytes=this.#decision(s,kind,scope,unsigned),key=keyed('vote',s.height,scope.round,kind)
    const current=s.slots.get(slotName(scope.round,kind))
    if(kind==='proposal'&&!current)check(!s.slots.has(slotName(scope.round,'prevote')),'Cannot start H3 proposal after local prevote')
    check(!current||same(current.bytes,bytes),'Conflicting durable H3 vote reservation')
    await this.#store.reserveUnique(key,bytes)
    const slot:Slot={kind,scope,parent:s.parent,unsigned,bytes,wire:current?.wire}
    if(slot.wire)return {slot,wire:this.#verifyWire(slot,slot.wire)}
    // A validated proposal may have been archived before its outbox write
    // was interrupted. Recover those exact independently checked bytes
    // instead of making a randomized second signature for the same slot.
    if(kind==='proposal'){
      const archive=candidateKey(s.height,scope.round,scope.blockId)
      if(s.candidates.has(archive))return {slot,wire:this.#verifyWire(slot,await this.#store.get(archive))}
    }
    // No outgoing bytes may leave the journal before the durable decision.
    const wire=kind==='proposal'
      ?h3RoundProposalBytes(await signH3RoundProposal(this.#context,scope,unsigned,this.#signer))
      :h3VoteBytes(await signH3Vote(this.#context,kind,unsigned,scope,this.#signer))
    return {slot,wire:this.#verifyWire(slot,wire)}
  }
  async #publish(slot:Slot,wire:Uint8Array){
    check(this.#context.committee.includes(this.#validator),'Inactive H3 validator cannot publish')
    const key=keyed('vote',slot.scope.index,slot.scope.round,slot.kind)
    check(same(await this.#store.get(key),slot.bytes),'H3 outgoing has no matching durable decision')
    const verified=this.#verifyWire(slot,wire),out=keyed('wire',slot.scope.index,slot.scope.round,slot.kind)
    await this.#store.reserveUnique(out,verified)
    check(same(await this.#store.get(out),verified),'H3 outgoing readback failed')
    return Uint8Array.from(verified)
  }
  /** Sign only a state derived from the actual current finalized ledger, never
   * peer-supplied bytes. The one immutable reservation precedes signing and
   * the exact verified signature is durably stored before leaving this API.
   * Public chain stays disabled until explicit reviewed activation. */
  /** Explicit operator maintenance only, never automatic on signing path. */
  compactFinalized(height:bigint){return this.#run(()=>PqH3Ledger.withJournalCompaction(this.#ledger,async(tip,lookup)=>{
    const result=await compactH3FinalizedJournal(this.#store.db,this.#pruneScope(),tip.index,height,lookup);this.#pruneVerified=true;return result
  }))}
  reclaimFinalizedDisk(){return this.#run(async()=>{check(this.#pruneVerified,'Unverified H3 prune floor');await reclaimH3JournalDisk(this.#store.db)})}
  signCheckpoint(anchor:H3CheckpointAnchor,prepared?:PreparedH3Checkpoint){return this.#run(async()=>{
   const sign=async(value:Parameters<Parameters<typeof PqH3Ledger.withCheckpointSnapshot>[2]>[0])=>{
    const {descriptor,unsigned,context,chunks}=value
    check(this.#genesis.chainId!==publicChainId||isConfiguredH3CheckpointAnchor(anchor),'Public H3 checkpoint signing not activated')
    const slot=context.committee.indexOf(this.#validator);check(slot>=0,'Only certified prior roster may sign checkpoint')
    const height=descriptor.height,key='checkpoint-decision:'+pad(height),out='checkpoint-wire:'+pad(height)
    const decision=frame(['h3-checkpoint-decision:v1',this.#genesis.chainId,this.#validator,height,unsigned])
    await this.#store.reserveUnique(key,decision);check(same(await this.#store.get(key),decision),'Conflicting durable checkpoint signing decision')
    const preimage=createPqH3SignaturePreimage('checkpoint',this.#genesis.chainId,unsigned,this.#genesis.addresses.validators)
    const verify=(raw:Uint8Array)=>{const signature=bounded(raw,4627);check(signature.length===4627&&ml_dsa87.verify(signature,preimage,hexToBytes(context.committeeKeys[this.#validator]),{context:pqH3SignatureContext(this.#genesis.chainId)}),'Invalid local checkpoint signature');return signature}
    let signature:Uint8Array
    if(await this.#store.has(out))signature=verify(await this.#store.get(out))
    else{this.#checkSigner();signature=verify(await this.#signer.signPreimage('checkpoint',preimage,this.#genesis.addresses.validators));this.#checkSigner();await this.#store.reserveUnique(out,signature)}
    check(same(await this.#store.get(out),signature),'Checkpoint outbox readback failed')
    return {descriptor,signature:Object.freeze([slot,Uint8Array.from(signature)] as const),chunks}
   };return prepared?PqH3Ledger.withPreparedCheckpoint(this.#ledger,anchor,prepared,sign):PqH3Ledger.withCheckpointSnapshot(this.#ledger,anchor,sign)
  })}
  /** Propose local new block or the exact recovered valid value. Signature
   * stays local until actual execution preview and synced wire succeed. */
  async propose(input:PqH3LedgerBody){
    const body=snapshotBody(input),scope=scopeFromBlock(this.#genesis,body)
    return this.#run(async()=>{
      const prepared=await PqH3Ledger.withCurrentTip(this.#ledger,async (tip,context)=>{
        const s=await this.#load(tip,context)
        check(scope.index===s.height&&scope.round===s.round,'Stale H3 proposal coordinate')
        let validRound:bigint|null=null,proof:Uint8Array|null=null
        if(s.valid){
          check(s.valid.round<s.round&&s.valid.blockId===scope.blockId,'H3 proposer must reuse durable valid value')
          validRound=s.valid.round;proof=h3PrevoteProofBytes(s.valid)
        }
        const unsigned=encodeH3UnsignedRoundProposal(this.#context,scope,this.#validator,validRound,proof)
        await this.#archiveBody(s,scope,body)
        return this.#prepare(s,'proposal',scope,unsigned)
      })
      const request={...body,proposal:prepared.wire}
      return PqH3Ledger.withVerifiedPreview(this.#ledger,request,async(result,tip,context)=>{
        const s=await this.#load(tip,context)
        check(result.id===scope.blockId&&scope.index===s.height&&scope.round===s.round,'H3 proposal preview no longer current')
        await this.#archivePreview(s,scope,request)
        return this.#publish(prepared.slot,prepared.wire)
      })
    })
  }
  async prevote(input:PqH3LedgerPreview){
    const body=snapshotPreview(input),scope=scopeFromBlock(this.#genesis,body)
    return this.#run(()=>PqH3Ledger.withVerifiedPreview(this.#ledger,body,async(result,tip,context)=>{
      const s=await this.#load(tip,context),proposal=this.#checkProposal(s,body,scope)
      check(result.id===scope.blockId&&permitsH3Prevote(this.#context,proposal,s.locked,s.round),'H3 proposal conflicts with durable round lock')
      // Gate only a new local prevote; an exact durable decision or verified
      // valid-round quorum already authenticated the clock at that round.
      if(proposal.validRound===null&&!s.slots.get(slotName(s.round,'prevote'))){
        const header=inspectH3Block(this.#context,body.block)
        check(h3PaymentProposalClockAcceptable(this.#genesis,scope.index,header.timestamp,Date.now()),'H3 payment proposal clock outside certified voting window')
      }
      await this.#archivePreview(s,scope,body)
      const prepared=await this.#prepare(s,'prevote',scope,this.#phaseUnsigned(scope,'prevote'))
      return this.#publish(prepared.slot,prepared.wire)
    }))
  }
  async precommit(input:PqH3LedgerPreview,proofBytes:Uint8Array){
    const body=snapshotPreview(input),scope=scopeFromBlock(this.#genesis,body),bytes=bounded(proofBytes,H3_MAX_CERTIFICATE_BYTES)
    return this.#run(()=>PqH3Ledger.withVerifiedPreview(this.#ledger,body,async(result,tip,context)=>{
      const s=await this.#load(tip,context),proposal=this.#checkProposal(s,body,scope)
      check(result.id===scope.blockId&&permitsH3Prevote(this.#context,proposal,s.locked,s.round),'H3 precommit conflicts with durable round lock')
      check(s.slots.get(slotName(s.round,'prevote'))?.wire,'H3 precommit requires own previous prevote')
      const proof=verifyH3PrevoteProof(this.#context,scope,bytes)
      await this.#archivePreview(s,scope,body)
      await this.#remember(s,proof,true)
      const prepared=await this.#prepare(s,'precommit',scope,this.#phaseUnsigned(scope,'precommit'))
      return this.#publish(prepared.slot,prepared.wire)
    }))
  }
  /** Local driver invokes after its propose timeout. No lock is removed. */
  prevoteNil(){
    return this.#run(()=>PqH3Ledger.withCurrentTip(this.#ledger,async (tip,context)=>{
      const s=await this.#load(tip,context),scope={index:s.height,round:s.round,blockId:'nil'}
      const prepared=await this.#prepare(s,'prevote',scope,this.#phaseUnsigned(scope,'prevote'))
      return this.#publish(prepared.slot,prepared.wire)
    }))
  }
  /** Local driver invokes after its quorum-armed prevote timeout. */
  async precommitNil(evidence:readonly PqH3PhaseEvidence[]){
    const votes=snapshotEvidence(evidence)
    return this.#run(()=>PqH3Ledger.withCurrentTip(this.#ledger,async (tip,context)=>{
      const s=await this.#load(tip,context)
      check(s.slots.get(slotName(s.round,'prevote'))?.wire,'H3 nil precommit requires own previous prevote')
      check(!s.locks.has(s.round),'H3 nil precommit cannot replace durable non-nil lock')
      this.#evidence(s,votes,s.round,3,'prevote')
      const scope={index:s.height,round:s.round,blockId:'nil'}
      const prepared=await this.#prepare(s,'precommit',scope,this.#phaseUnsigned(scope,'precommit'))
      return this.#publish(prepared.slot,prepared.wire)
    }))
  }
  close():Promise<void>{
    const operation=this.#queue.then(async()=>{if(!this.#closed){this.#closed=true;await this.#store.db.close()}})
    this.#queue=operation.then(()=>{},()=>{});return operation
  }
}
