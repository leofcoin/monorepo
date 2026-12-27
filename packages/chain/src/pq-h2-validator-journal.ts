/** Native private H2 signing journal: verified ledger execution and durable
 * one-slot decisions/outbox, fixed pinned roster and local round locks.
 * A driver must still enforce phase timers and send/receive policy. */
import { mkdir,lstat,realpath,readdir } from 'node:fs/promises'
import { dirname,join,resolve } from 'node:path'
import { encodeValue,decodeValue } from '@leofcoin/binary'
import { BlockMessage,PrevoteMessage,PrecommitMessage } from '@leofcoin/messages'
import Store from '@leofcoin/storage/store'
import { PQ_H2_PROFILE,PQ_H2_NETWORK,PQ_H2_SCHEME,PQ_H2_MAX_TRANSACTION_BYTES,assertPqH2Id,pqH2ContentId } from '@leofcoin/lib/pq-h2-profile'
import { validatePqH2Genesis,type PqH2Genesis } from '@leofcoin/lib/pq-h2-genesis'
import { PQ_H2_MAX_BLOCK_BYTES,PQ_H2_MAX_VOTE_BYTES,PQ_H2_MAX_BLOCK_TRANSACTIONS,signPqH2Vote,verifyPqH2Vote,pqH2VoteBytes,
  type PqH2ConsensusSigner,type PqH2VoteScope } from '@leofcoin/lib/pq-h2-consensus'
import { PQ_H2_MAX_ROUND_PROPOSAL_BYTES,PQ_H2_MAX_PREVOTE_PROOF_BYTES,verifyPqH2PrevoteProof,pqH2PrevoteProofBytes,
  createUnsignedPqH2RoundProposal,signPqH2RoundProposal,verifyPqH2RoundProposal,pqH2RoundProposalBytes,pqH2RoundProposalSigningInput,
  permitsPqH2Prevote,type VerifiedPqH2PrevoteProof,type VerifiedPqH2RoundProposal } from '@leofcoin/lib/pq-h2-round'
import { PqH2Ledger,type PqH2LedgerBody,type PqH2LedgerPreview,type PqH2LedgerTip } from './pq-h2-ledger.js'

export type PqH2JournalPhase='proposal'|'prevote'|'precommit'
export type PqH2PhaseEvidence={kind:'prevote'|'precommit';bytes:Uint8Array}
export type PqH2JournalState={height:bigint;parent:string;round:bigint;validator:string;locked:Uint8Array|null;valid:Uint8Array|null}
type Height={height:bigint;parent:string}
type Slot={kind:PqH2JournalPhase;scope:PqH2VoteScope;parent:string;unsigned:Uint8Array;bytes:Uint8Array;wire?:Uint8Array}
type State=Height & {round:bigint;entered:Set<bigint>;locked:VerifiedPqH2PrevoteProof|null;valid:VerifiedPqH2PrevoteProof|null;
  proofs:Map<bigint,VerifiedPqH2PrevoteProof>;locks:Map<bigint,VerifiedPqH2PrevoteProof>;slots:Map<string,Slot>;bodies:Set<string>;candidates:Set<string>}
const DB='h2-votes'
const ROOT='root'
const MAX_HEIGHT=1024n, MAX_ROUND=128n, MAX_KEYS=32768, MAX_RECORD=128*1024
const limits={maxBytes:MAX_RECORD,maxDepth:8,maxNodes:64}
const bodyLimits={maxBytes:512*1024,maxDepth:8,maxNodes:64}
const same=(a:Uint8Array,b:Uint8Array)=>a.length===b.length&&a.every((v,i)=>v===b[i])
const check=(condition:unknown,message:string)=>{if(!condition)throw new Error(message)}
const coordinate=(n:unknown,max:bigint):n is bigint=>typeof n==='bigint'&&n>=0n&&n<max
const exact=(v:unknown,keys:readonly string[])=>!!v&&typeof v==='object'&&!Array.isArray(v)&&Object.keys(v).length===keys.length&&keys.every(k=>Object.hasOwn(v,k))
function bounded(v:unknown,max:number):Uint8Array{
  if(!(v instanceof Uint8Array)||!v.length||v.length>max)throw new TypeError('Invalid bounded H2 journal bytes')
  return Uint8Array.from(v)
}
const frame=(v:unknown)=>encodeValue(v,limits)
const unframe=(bytes:Uint8Array)=>{
  const raw=bounded(bytes,MAX_RECORD),d=decodeValue(raw,limits)
  check(same(raw,frame(d)),'Noncanonical H2 journal frame');return d
}
const pad=(n:bigint)=>String(n).padStart(4,'0')
const heightKey=(h:bigint)=>'height:'+pad(h)
const slotName=(round:bigint,kind:PqH2JournalPhase)=>pad(round)+':'+kind
const blockSuffix=(id:string)=>assertPqH2Id(id,'block').slice(-128)
const bodyKey=(height:bigint,id:string)=>'body:'+pad(height)+':'+blockSuffix(id)
const candidateKey=(height:bigint,round:bigint,id:string)=>'candidate:'+pad(height)+':'+pad(round)+':'+blockSuffix(id)
const keyed=(kind:string,height:bigint,round:bigint,phase?:PqH2JournalPhase)=>kind+':'+pad(height)+':'+pad(round)+(phase?':'+phase:'')
const phaseMessage=(kind:'prevote'|'precommit')=>kind==='prevote'?PrevoteMessage:PrecommitMessage
const phaseAllowed=(kind:unknown):kind is PqH2JournalPhase=>kind==='proposal'||kind==='prevote'||kind==='precommit'
async function rootDirectory(input:string,create:boolean){
  const root=resolve(input)
  check(root===input&&await realpath(dirname(root))===dirname(root),'H2 signing requires canonical separate root')
  if(create)await mkdir(root,{mode:0o700})
  const stat=await lstat(root)
  check(stat.isDirectory()&&!stat.isSymbolicLink()&&(stat.mode&0o077)===0&&
    (process.getuid===undefined||stat.uid===process.getuid())&&await realpath(root)===root,'Invalid private H2 signing root')
  const entries=await readdir(root)
  if(create)check(entries.length===0,'H2 signing creation requires fresh root')
  else {
    check(entries.length===1&&entries[0]===DB,'Missing or unexpected H2 signing database')
    const db=join(root,DB),ds=await lstat(db)
    check(ds.isDirectory()&&!ds.isSymbolicLink()&&await realpath(db)===db,'Invalid H2 signing directory')
    const files=await readdir(db,{withFileTypes:true})
    check(files.some(f=>f.name==='CURRENT'&&f.isFile())&&files.every(f=>f.isFile()&&!f.isSymbolicLink()),'Missing or unsafe H2 signing database')
  }
  return root
}
function snapshotBody(input:PqH2LedgerBody){
  check(input&&coordinate(input.round,MAX_ROUND)&&Array.isArray(input.transactions)&&input.transactions.length<=PQ_H2_MAX_BLOCK_TRANSACTIONS,'Invalid bounded H2 proposal body')
  return {block:bounded(input.block,PQ_H2_MAX_BLOCK_BYTES),round:input.round,transactions:input.transactions.map(v=>bounded(v,PQ_H2_MAX_TRANSACTION_BYTES))}
}
function snapshotPreview(input:PqH2LedgerPreview):PqH2LedgerPreview{
  check(exact(input,['block','round','transactions','proposal']),'Invalid H2 validator proposal request')
  return {...snapshotBody(input),proposal:bounded(input.proposal,PQ_H2_MAX_ROUND_PROPOSAL_BYTES)}
}
function snapshotEvidence(input:readonly PqH2PhaseEvidence[]):PqH2PhaseEvidence[]{
  check(Array.isArray(input)&&input.length<=4,'Invalid bounded H2 phase evidence')
  return input.map(v=>{
    check(exact(v,['kind','bytes'])&&(v.kind==='prevote'||v.kind==='precommit'),'Invalid H2 evidence phase')
    return {kind:v.kind,bytes:bounded(v.bytes,PQ_H2_MAX_VOTE_BYTES)}
  })
}
function scopeFromBlock(genesis:PqH2Genesis,body:PqH2LedgerBody):PqH2VoteScope {
  const block=new BlockMessage(body.block),d=block.decoded
  check(same(block.encode(),body.block)&&coordinate(d.index,MAX_HEIGHT),'Invalid H2 proposed block bytes')
  return {index:d.index,round:body.round,blockId:pqH2ContentId('block',body.block,genesis.chainId)}
}
function heightFromTip(tip:Readonly<PqH2LedgerTip>):Height{
  const height=tip.index+1n
  check(coordinate(height,MAX_HEIGHT),'H2 signing height outside fixed capacity')
  if(height===0n)check(tip.id==='0x0','Invalid H2 genesis parent')
  else assertPqH2Id(tip.id,'block')
  return {height,parent:tip.id}
}
/** A validator must own one journal root per chain/account. An independent
 * cloned key/root remains an operational risk. Never exposes raw signing. */
export class PqH2ValidatorJournal {
  #genesis:PqH2Genesis
  #validator:string
  #signer:PqH2ConsensusSigner
  #store:Store
  #ledger:PqH2Ledger
  #queue:Promise<unknown>=Promise.resolve()
  #closed=false
  private constructor(genesis:PqH2Genesis,validator:string,signer:PqH2ConsensusSigner,ledger:PqH2Ledger,store:Store){
    this.#genesis=genesis;this.#validator=validator;this.#signer=signer;this.#ledger=ledger;this.#store=store
  }
  static create(root:string,genesisBytes:Uint8Array,chainId:string,validator:string,signer:PqH2ConsensusSigner,ledger:PqH2Ledger){
    return PqH2ValidatorJournal.#start(root,genesisBytes,chainId,validator,signer,ledger,true)
  }
  static open(root:string,genesisBytes:Uint8Array,chainId:string,validator:string,signer:PqH2ConsensusSigner,ledger:PqH2Ledger){
    return PqH2ValidatorJournal.#start(root,genesisBytes,chainId,validator,signer,ledger,false)
  }
  static async #start(root:string,genesisBytes:Uint8Array,chainId:string,validator:string,signer:PqH2ConsensusSigner,ledger:PqH2Ledger,create:boolean){
    const genesis=validatePqH2Genesis(bounded(genesisBytes,4*1024*1024),chainId)
    check(genesis.committee.includes(validator)&&ledger instanceof PqH2Ledger&&ledger.chainId===chainId,'H2 signing requires pinned validator and actual matching ledger')
    const directory=await rootDirectory(root,create),store=new Store()
    const result=new PqH2ValidatorJournal(genesis,validator,signer,ledger,store)
    try{
      result.#checkSigner()
      await store.init(DB,directory,1,false,false);await store.db.open()
      const marker=frame([PQ_H2_PROFILE,'validator-root:v1',chainId,genesis.addresses.validators,validator])
      if(create){
        check((await store.keys(1)).length===0,'H2 signing store must be empty')
        check(await store.reserveUnique(ROOT,marker)==='new','H2 signing root already initialized')
      }else check(same(await store.get(ROOT),marker),'H2 signing root scope mismatch')
      await result.state()
      return result
    }catch(error){try{await store.db?.close()}catch{};throw error}
  }
  #checkSigner(){
    const s=this.#signer as PqH2ConsensusSigner & {sign?:unknown;locked?:unknown}
    check(s&&s.network===PQ_H2_NETWORK&&s.scheme===PQ_H2_SCHEME&&s.chainId===this.#genesis.chainId&&s.selectedAccount===this.#validator&&
      s.sign===undefined&&typeof s.signPreimage==='function','Explicit matching H2 validator signer required')
  }
  #run<T>(fn:()=>Promise<T>):Promise<T>{
    const operation=this.#queue.then(async()=>{if(this.#closed)throw new Error('H2 signing journal closed');this.#checkSigner();return fn()})
    this.#queue=operation.then(()=>{},()=>{})
    return operation
  }
  #heightRecord(h:Height){return frame([PQ_H2_PROFILE,'validator-height:v1',this.#genesis.chainId,this.#validator,h.height,h.parent])}
  #enterRecord(h:Height,r:bigint){return frame([PQ_H2_PROFILE,'validator-round:v1',this.#genesis.chainId,this.#validator,h.height,h.parent,r])}
  #decision(h:Height,kind:PqH2JournalPhase,scope:PqH2VoteScope,unsigned:Uint8Array){
    return frame([PQ_H2_PROFILE,'validator-decision:v1',this.#genesis.chainId,this.#genesis.addresses.validators,this.#validator,h.height,h.parent,scope.round,kind,scope.blockId,unsigned])
  }
  #unsigned(scope:PqH2VoteScope,kind:PqH2JournalPhase,value:Uint8Array) {
    if(kind==='proposal'){
      const d=unframe(value)
      check(Array.isArray(d)&&d.length===11&&d[7]===this.#validator&&d[10]==='','Invalid unsigned H2 proposal decision')
      pqH2RoundProposalSigningInput(this.#genesis,scope,value)
    }else{
      const Message=phaseMessage(kind),m=new Message(value),d=m.decoded
      check(same(m.encode(),value)&&d.from===this.#validator&&d.index===scope.index&&d.round===scope.round&&
        d.blockHash===scope.blockId&&d.signature==='','Invalid unsigned H2 phase decision')
      if(scope.blockId!=='nil')assertPqH2Id(scope.blockId,'block')
    }
  }
  #decodeDecision(h:Height,kind:PqH2JournalPhase,r:bigint,bytes:Uint8Array):Slot{
    const d=unframe(bytes)
    if(!Array.isArray(d)||d.length!==11||d[0]!==PQ_H2_PROFILE||d[1]!=='validator-decision:v1'||d[2]!==this.#genesis.chainId||
      d[3]!==this.#genesis.addresses.validators||d[4]!==this.#validator||d[5]!==h.height||d[6]!==h.parent||d[7]!==r||d[8]!==kind)
      throw new Error('Corrupt H2 signing decision scope')
    const scope={index:h.height,round:r,blockId:d[9] as string}
    const unsigned=bounded(d[10],kind==='proposal'?PQ_H2_MAX_ROUND_PROPOSAL_BYTES:PQ_H2_MAX_VOTE_BYTES)
    this.#unsigned(scope,kind,unsigned)
    check(same(bytes,this.#decision(h,kind,scope,unsigned)),'Corrupt H2 signing decision bytes')
    return {kind,scope,parent:h.parent,unsigned,bytes}
  }
  #verifyWire(slot:Slot,value:Uint8Array){
    const wire=bounded(value,slot.kind==='proposal'?PQ_H2_MAX_ROUND_PROPOSAL_BYTES:PQ_H2_MAX_VOTE_BYTES)
    if(slot.kind==='proposal'){
      verifyPqH2RoundProposal(this.#genesis,slot.scope,wire)
      const d=unframe(wire) as unknown[];d[10]=''
      check(same(frame(d),slot.unsigned),'H2 outgoing proposal does not match reservation')
    }else{
      verifyPqH2Vote(this.#genesis,slot.kind,wire,slot.scope)
      const Message=phaseMessage(slot.kind),m=new Message(wire)
      check(same(new Message({...m.decoded,signature:''}).encode(),slot.unsigned),'H2 outgoing vote does not match reservation')
    }
    return wire
  }
  #proofFromBytes(h:Height,r:bigint,bytes:Uint8Array){
    const d=unframe(bytes)
    check(Array.isArray(d)&&d.length===8,'Invalid durable H2 prevote proof')
    return verifyPqH2PrevoteProof(this.#genesis,{index:h.height,round:r,blockId:(d as unknown[])[6] as string},bytes)
  }
  async #load(tip:Readonly<PqH2LedgerTip>):Promise<State>{
    const h=heightFromTip(tip),keys=await this.#store.keys(MAX_KEYS+1)
    check(keys.length<=MAX_KEYS&&keys.includes(ROOT),'H2 signing journal capacity or root invalid')
    const allKeys=new Set(keys)
    let highest=-1n
    const relevant:string[]=[]
    for(const key of keys){
      if(key===ROOT)continue
      const match=/^height:([0-9]{4})$/.exec(key)??/^(?:enter|valid|lock):([0-9]{4}):[0-9]{4}$/.exec(key)??/^(?:vote|wire):([0-9]{4}):[0-9]{4}:(?:proposal|prevote|precommit)$/.exec(key)??/^body:([0-9]{4}):[0-9a-f]{128}$/.exec(key)??/^candidate:([0-9]{4}):[0-9]{4}:[0-9a-f]{128}$/.exec(key)
      if(!match)throw new Error('Corrupt H2 journal key')
      const at=BigInt(match[1]);check(coordinate(at,MAX_HEIGHT),'Corrupt H2 journal height')
      if(at<h.height)check(allKeys.has(heightKey(at)),'Missing historical H2 signing height reservation')
      if(at>highest)highest=at
      if(at===h.height)relevant.push(key)
    }
    check(highest<=h.height,'H2 signer refuses ledger rollback behind durable signing height')
    if(!relevant.includes(heightKey(h.height))){
      check(relevant.length===0,'Missing H2 durable height reservation')
      await this.#store.reserveUnique(heightKey(h.height),this.#heightRecord(h))
      relevant.push(heightKey(h.height))
    }else check(same(await this.#store.get(heightKey(h.height)),this.#heightRecord(h)),'H2 durable signing parent mismatch')
    const initial=keyed('enter',h.height,0n)
    if(!relevant.includes(initial)){
      check(relevant.length===1,'Missing H2 initial durable round')
      await this.#store.reserveUnique(initial,this.#enterRecord(h,0n));relevant.push(initial)
    }
    const state:State={...h,round:0n,entered:new Set(),locked:null,valid:null,proofs:new Map(),locks:new Map(),slots:new Map(),bodies:new Set(),candidates:new Set()}
    const pendingWires:string[]=[]
    for(const key of relevant.sort()){
      if(key===heightKey(h.height))continue
      if(key.startsWith('body:')){state.bodies.add(key);continue}
      if(key.startsWith('candidate:')){state.candidates.add(key);continue}
      const m=/^(enter|lock|valid|vote|wire):[0-9]{4}:([0-9]{4})(?::(proposal|prevote|precommit))?$/.exec(key)
      if(!m)throw new Error('Corrupt current H2 journal key')
      const [,type,roundString,kind]=m,r=BigInt(roundString)
      check(coordinate(r,MAX_ROUND),'Invalid durable H2 round')
      if(type==='enter'){
        check(same(await this.#store.get(key),this.#enterRecord(h,r)),'Corrupt H2 durable round entry')
        state.entered.add(r);if(r>state.round)state.round=r
      }else if(type==='lock'||type==='valid'){
        const p=this.#proofFromBytes(h,r,await this.#store.get(key)),old=state.proofs.get(r)
        check(!old||old.blockId===p.blockId,'Conflicting H2 prevote evidence at same round')
        state.proofs.set(r,p)
        if(type==='lock'){state.locks.set(r,p);if(!state.locked||r>state.locked.round)state.locked=p}
        if(!state.valid||r>state.valid.round)state.valid=p
      }else if(type==='vote'){
        check(phaseAllowed(kind),'Invalid H2 decision phase')
        state.slots.set(slotName(r,kind as PqH2JournalPhase),this.#decodeDecision(h,kind as PqH2JournalPhase,r,await this.#store.get(key)))
      }else pendingWires.push(key)
    }
    check(state.bodies.size<=128&&state.candidates.size<=256,'H2 candidate archive capacity exceeded')
    for(const proof of state.proofs.values())check(state.bodies.has(bodyKey(h.height,proof.blockId))&&
      state.candidates.has(candidateKey(h.height,proof.round,proof.blockId)),'H2 durable proof lost archived candidate')
    if(state.valid)check(state.valid.round<=state.round,'H2 valid proof beyond durable round')
    for(const [r] of state.locks)check(state.entered.has(r),'H2 lock without durable entered round')
    for(const slot of state.slots.values()){
      check(state.entered.has(slot.scope.round),'H2 vote without durable entered round')
      if(slot.kind==='precommit'&&slot.scope.blockId!=='nil')
        check(state.locks.get(slot.scope.round)?.blockId===slot.scope.blockId,'H2 precommit decision without durable matching lock')
      if(slot.scope.blockId!=='nil'){
        check(state.bodies.has(bodyKey(h.height,slot.scope.blockId)),'H2 signing decision lost archived body')
        if(slot.kind!=='proposal')check(state.candidates.has(candidateKey(h.height,slot.scope.round,slot.scope.blockId)),'H2 phase decision lost archived proposal')
      }
      if(slot.kind==='proposal'){
        const d=unframe(slot.unsigned) as unknown[],r=d[8]
        if(r!==null){
          // A reservation that justified a re-proposal must retain the
          // earlier durable evidence, even when its wire is already signed.
          check(typeof r==='bigint'&&state.proofs.get(r)?.blockId===slot.scope.blockId,'H2 re-proposal decision lost durable valid-round evidence')
        }
      }
    }
    for(const key of pendingWires){
      const suffix=key.split(':').slice(2).join(':'),slot=state.slots.get(suffix)
      if(!slot)throw new Error('Orphan H2 outgoing wire without decision')
      slot.wire=this.#verifyWire(slot,await this.#store.get(key))
      if(slot.kind==='proposal'){
        const archive=candidateKey(h.height,slot.scope.round,slot.scope.blockId)
        check(state.candidates.has(archive)&&same(await this.#store.get(archive),slot.wire),'H2 outgoing proposal lost exact archived candidate')
      }
    }
    for(const slot of state.slots.values())if(slot.kind==='precommit')
      check(state.slots.get(slotName(slot.scope.round,'prevote'))?.wire,'H2 precommit without prior local prevote')
    return state
  }
  #stateView(s:State):PqH2JournalState{
    return {height:s.height,parent:s.parent,round:s.round,validator:this.#validator,
      locked:s.locked?pqH2PrevoteProofBytes(s.locked):null,valid:s.valid?pqH2PrevoteProofBytes(s.valid):null}
  }
  state(){return this.#run(()=>PqH2Ledger.withCurrentTip(this.#ledger,async tip=>this.#stateView(await this.#load(tip))))}
  /** Recover an unfinished local coordinate without guessing its value. */
  decision(kind:PqH2JournalPhase,round:bigint){
    return this.#run(()=>PqH2Ledger.withCurrentTip(this.#ledger,async tip=>{
      check(phaseAllowed(kind)&&coordinate(round,MAX_ROUND),'Invalid H2 decision query')
      const s=await this.#load(tip),slot=s.slots.get(slotName(round,kind))
      return slot?{...slot.scope,parent:slot.parent,kind:slot.kind,hasWire:!!slot.wire}:undefined
    }))
  }
  outgoing(kind:PqH2JournalPhase,round:bigint){
    return this.#run(()=>PqH2Ledger.withCurrentTip(this.#ledger,async tip=>{
      check(phaseAllowed(kind)&&coordinate(round,MAX_ROUND),'Invalid H2 outgoing scope')
      const s=await this.#load(tip),wire=s.slots.get(slotName(round,kind))?.wire
      return wire?Uint8Array.from(wire):undefined
    }))
  }
  #bodyFrame(s:Height,id:string,body:PqH2LedgerBody){
    const value=snapshotBody(body),scope=scopeFromBlock(this.#genesis,value),d=new BlockMessage(value.block).decoded
    check(scope.index===s.height&&scope.blockId===id&&d.previousHash===s.parent&&
      Array.isArray(d.transactions)&&d.transactions.length===value.transactions.length,'Invalid H2 archived block ancestry or transaction count')
    for(let i=0;i<value.transactions.length;i++)
      check(pqH2ContentId('transaction',value.transactions[i],this.#genesis.chainId)===d.transactions[i],'Invalid H2 archived transaction identity')
    return encodeValue([PQ_H2_PROFILE,'candidate-body:v1',this.#genesis.chainId,s.height,id,value.block,value.transactions],bodyLimits)
  }
  async #archiveBody(s:State,scope:PqH2VoteScope,body:PqH2LedgerBody){
    const key=bodyKey(s.height,scope.blockId)
    check(s.bodies.has(key)||s.bodies.size<128,'H2 candidate body archive capacity exceeded')
    await this.#store.reserveUnique(key,this.#bodyFrame(s,scope.blockId,body))
    s.bodies.add(key)
  }
  async #archivePreview(s:State,scope:PqH2VoteScope,body:PqH2LedgerPreview){
    await this.#archiveBody(s,scope,body)
    verifyPqH2RoundProposal(this.#genesis,scope,body.proposal)
    const key=candidateKey(s.height,scope.round,scope.blockId)
    check(s.candidates.has(key)||s.candidates.size<256,'H2 candidate proposal archive capacity exceeded')
    await this.#store.reserveUnique(key,body.proposal)
    s.candidates.add(key)
  }
  async #readBody(s:State,id:string,round:bigint):Promise<PqH2LedgerBody>{
    const key=bodyKey(s.height,id)
    check(s.bodies.has(key)&&coordinate(round,MAX_ROUND),'H2 archived candidate unavailable')
    const bytes=bounded(await this.#store.get(key),bodyLimits.maxBytes),d=decodeValue(bytes,bodyLimits)
    if(!Array.isArray(d)||d.length!==7||d[0]!==PQ_H2_PROFILE||d[1]!=='candidate-body:v1'||d[2]!==this.#genesis.chainId||d[3]!==s.height||d[4]!==id)
      throw new Error('Invalid H2 archived body scope')
    const body=snapshotBody({block:d[5],round,transactions:d[6]})
    check(same(bytes,this.#bodyFrame(s,id,body)),'Invalid H2 archived body bytes')
    return body
  }
  /** Exact archived body for a current-height local valid value or
   * interrupted proposal. Never substitutes missing transaction bytes. */
  candidateBody(id:string,round:bigint):Promise<PqH2LedgerBody>{
    return this.#run(()=>PqH2Ledger.withCurrentTip(this.#ledger,async tip=>this.#readBody(await this.#load(tip),id,round)))
  }
  candidate(id:string,round:bigint):Promise<PqH2LedgerPreview>{
    return this.#run(()=>PqH2Ledger.withCurrentTip(this.#ledger,async tip=>{
      const s=await this.#load(tip),body=await this.#readBody(s,id,round),key=candidateKey(s.height,round,id)
      check(s.candidates.has(key),'Missing exact archived H2 proposal')
      const proposal=bounded(await this.#store.get(key),PQ_H2_MAX_ROUND_PROPOSAL_BYTES)
      verifyPqH2RoundProposal(this.#genesis,{index:s.height,round,blockId:id},proposal)
      return {...body,proposal}
    }))
  }
  #evidence(s:State,votes:PqH2PhaseEvidence[],round:bigint,minimum:number,kind?:'prevote'|'precommit'){
    check(votes.length>=minimum&&votes.length<=4,'Insufficient authenticated H2 round evidence')
    const members=new Set<string>()
    for(const vote of votes){
      check(!kind||vote.kind===kind,'Unexpected H2 round evidence phase')
      const d=new (phaseMessage(vote.kind))(vote.bytes).decoded
      const verified=verifyPqH2Vote(this.#genesis,vote.kind,vote.bytes,{index:s.height,round,blockId:d.blockHash})
      check(!members.has(verified.from),'Duplicate H2 round evidence member');members.add(verified.from)
    }
  }
  async #enter(s:State,r:bigint){
    check(coordinate(r,MAX_ROUND)&&r>=s.round,'Cannot regress or exceed H2 durable round')
    await this.#store.reserveUnique(keyed('enter',s.height,r),this.#enterRecord(s,r))
    return r
  }
  /** f+1 independently verified higher-round phase messages, never a lone
   * proposal or unauthenticated round number. */
  async catchUp(round:bigint,evidence:readonly PqH2PhaseEvidence[]){
    const votes=snapshotEvidence(evidence)
    return this.#run(()=>PqH2Ledger.withCurrentTip(this.#ledger,async tip=>{
      const s=await this.#load(tip);check(coordinate(round,MAX_ROUND)&&round>s.round,'H2 catch-up must advance round')
      this.#evidence(s,votes,round,2);return this.#enter(s,round)
    }))
  }
  /** Local driver calls only after its precommit timeout, armed by quorum. */
  async advanceAfterPrecommit(evidence:readonly PqH2PhaseEvidence[]){
    const votes=snapshotEvidence(evidence)
    return this.#run(()=>PqH2Ledger.withCurrentTip(this.#ledger,async tip=>{
      const s=await this.#load(tip)
      this.#evidence(s,votes,s.round,3,'precommit')
      return this.#enter(s,s.round+1n)
    }))
  }
  #checkProposal(s:State,body:PqH2LedgerPreview,scope:PqH2VoteScope):VerifiedPqH2RoundProposal{
    check(scope.index===s.height&&scope.round===s.round,'Stale H2 proposal height or round')
    return verifyPqH2RoundProposal(this.#genesis,scope,body.proposal)
  }
  async #remember(s:State,proof:VerifiedPqH2PrevoteProof,lock:boolean){
    check(proof.index===s.height&&proof.chainId===this.#genesis.chainId&&proof.round<=s.round&&(!lock||proof.round===s.round),'Invalid H2 durable prevote evidence')
    const old=s.proofs.get(proof.round)
    check(!old||old.blockId===proof.blockId,'Conflicting H2 proof at the same round')
    if(lock&&s.locked)check(proof.round>=s.locked.round&&(proof.round!==s.locked.round||proof.blockId===s.locked.blockId),'Cannot regress or replace H2 round lock')
    const key=keyed(lock?'lock':'valid',s.height,proof.round)
    if(await this.#store.has(key)){
      const existing=this.#proofFromBytes(s,proof.round,await this.#store.get(key))
      check(existing.blockId===proof.blockId,'Conflicting H2 durable proof')
    }else{
      await this.#store.reserveUnique(key,pqH2PrevoteProofBytes(proof))
    }
  }
  async rememberValid(input:PqH2LedgerPreview,proofBytes:Uint8Array){
    const body=snapshotPreview(input),bytes=bounded(proofBytes,PQ_H2_MAX_PREVOTE_PROOF_BYTES),scope=scopeFromBlock(this.#genesis,body)
    return this.#run(()=>PqH2Ledger.withVerifiedPreview(this.#ledger,body,async(result,tip)=>{
      const s=await this.#load(tip)
      check(result.id===scope.blockId&&scope.index===s.height&&scope.round<=s.round,'Invalid H2 valid-value preview')
      const proof=verifyPqH2PrevoteProof(this.#genesis,scope,bytes)
      await this.#archivePreview(s,scope,body)
      await this.#remember(s,proof,false)
      return this.#stateView(await this.#load(tip))
    }))
  }
  #phaseUnsigned(scope:PqH2VoteScope,kind:'prevote'|'precommit'){
    const Message=phaseMessage(kind)
    return new Message({index:scope.index,round:scope.round,blockHash:scope.blockId,from:this.#validator,signature:''}).encode()
  }
  async #prepare(s:State,kind:PqH2JournalPhase,scope:PqH2VoteScope,unsigned:Uint8Array){
    check(scope.index===s.height&&scope.round===s.round,'Stale H2 signing coordinate')
    this.#unsigned(scope,kind,unsigned)
    const bytes=this.#decision(s,kind,scope,unsigned),key=keyed('vote',s.height,scope.round,kind)
    const current=s.slots.get(slotName(scope.round,kind))
    if(kind==='proposal'&&!current)check(!s.slots.has(slotName(scope.round,'prevote')),'Cannot start H2 proposal after local prevote')
    check(!current||same(current.bytes,bytes),'Conflicting durable H2 vote reservation')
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
      ?pqH2RoundProposalBytes(await signPqH2RoundProposal(this.#genesis,scope,unsigned,this.#signer))
      :pqH2VoteBytes(await signPqH2Vote(this.#genesis,kind,unsigned,scope,this.#signer))
    return {slot,wire:this.#verifyWire(slot,wire)}
  }
  async #publish(slot:Slot,wire:Uint8Array){
    const key=keyed('vote',slot.scope.index,slot.scope.round,slot.kind)
    check(same(await this.#store.get(key),slot.bytes),'H2 outgoing has no matching durable decision')
    const verified=this.#verifyWire(slot,wire),out=keyed('wire',slot.scope.index,slot.scope.round,slot.kind)
    await this.#store.reserveUnique(out,verified)
    check(same(await this.#store.get(out),verified),'H2 outgoing readback failed')
    return Uint8Array.from(verified)
  }
  /** Propose local new block or the exact recovered valid value. Signature
   * stays local until actual execution preview and synced wire succeed. */
  async propose(input:PqH2LedgerBody){
    const body=snapshotBody(input),scope=scopeFromBlock(this.#genesis,body)
    return this.#run(async()=>{
      const prepared=await PqH2Ledger.withCurrentTip(this.#ledger,async tip=>{
        const s=await this.#load(tip)
        check(scope.index===s.height&&scope.round===s.round,'Stale H2 proposal coordinate')
        let validRound:bigint|null=null,proof:Uint8Array|null=null
        if(s.valid){
          check(s.valid.round<s.round&&s.valid.blockId===scope.blockId,'H2 proposer must reuse durable valid value')
          validRound=s.valid.round;proof=pqH2PrevoteProofBytes(s.valid)
        }
        const unsigned=createUnsignedPqH2RoundProposal(this.#genesis,scope,this.#validator,validRound,proof)
        await this.#archiveBody(s,scope,body)
        return this.#prepare(s,'proposal',scope,unsigned)
      })
      const request={...body,proposal:prepared.wire}
      return PqH2Ledger.withVerifiedPreview(this.#ledger,request,async(result,tip)=>{
        const s=await this.#load(tip)
        check(result.id===scope.blockId&&scope.index===s.height&&scope.round===s.round,'H2 proposal preview no longer current')
        await this.#archivePreview(s,scope,request)
        return this.#publish(prepared.slot,prepared.wire)
      })
    })
  }
  async prevote(input:PqH2LedgerPreview){
    const body=snapshotPreview(input),scope=scopeFromBlock(this.#genesis,body)
    return this.#run(()=>PqH2Ledger.withVerifiedPreview(this.#ledger,body,async(result,tip)=>{
      const s=await this.#load(tip),proposal=this.#checkProposal(s,body,scope)
      check(result.id===scope.blockId&&permitsPqH2Prevote(this.#genesis,proposal,s.locked,s.round),'H2 proposal conflicts with durable round lock')
      await this.#archivePreview(s,scope,body)
      const prepared=await this.#prepare(s,'prevote',scope,this.#phaseUnsigned(scope,'prevote'))
      return this.#publish(prepared.slot,prepared.wire)
    }))
  }
  async precommit(input:PqH2LedgerPreview,proofBytes:Uint8Array){
    const body=snapshotPreview(input),scope=scopeFromBlock(this.#genesis,body),bytes=bounded(proofBytes,PQ_H2_MAX_PREVOTE_PROOF_BYTES)
    return this.#run(()=>PqH2Ledger.withVerifiedPreview(this.#ledger,body,async(result,tip)=>{
      const s=await this.#load(tip),proposal=this.#checkProposal(s,body,scope)
      check(result.id===scope.blockId&&permitsPqH2Prevote(this.#genesis,proposal,s.locked,s.round),'H2 precommit conflicts with durable round lock')
      check(s.slots.get(slotName(s.round,'prevote'))?.wire,'H2 precommit requires own previous prevote')
      const proof=verifyPqH2PrevoteProof(this.#genesis,scope,bytes)
      await this.#archivePreview(s,scope,body)
      await this.#remember(s,proof,true)
      const prepared=await this.#prepare(s,'precommit',scope,this.#phaseUnsigned(scope,'precommit'))
      return this.#publish(prepared.slot,prepared.wire)
    }))
  }
  /** Local driver invokes after its propose timeout. No lock is removed. */
  prevoteNil(){
    return this.#run(()=>PqH2Ledger.withCurrentTip(this.#ledger,async tip=>{
      const s=await this.#load(tip),scope={index:s.height,round:s.round,blockId:'nil'}
      const prepared=await this.#prepare(s,'prevote',scope,this.#phaseUnsigned(scope,'prevote'))
      return this.#publish(prepared.slot,prepared.wire)
    }))
  }
  /** Local driver invokes after its quorum-armed prevote timeout. */
  async precommitNil(evidence:readonly PqH2PhaseEvidence[]){
    const votes=snapshotEvidence(evidence)
    return this.#run(()=>PqH2Ledger.withCurrentTip(this.#ledger,async tip=>{
      const s=await this.#load(tip)
      check(s.slots.get(slotName(s.round,'prevote'))?.wire,'H2 nil precommit requires own previous prevote')
      check(!s.locks.has(s.round),'H2 nil precommit cannot replace durable non-nil lock')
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
