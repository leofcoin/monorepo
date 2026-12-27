/** Explicit synthetic/private fixed-roster H2 driver. Transport adapter must
 * bind each received frame to a configured authenticated peer account.
 * No public node activation, no legacy network/identity/hash fallback. */
import { encodeValue,decodeValue } from '@leofcoin/binary'
import { BlockMessage,PrevoteMessage,PrecommitMessage,TransactionMessage } from '@leofcoin/messages'
import { assertPinnedPqH2Genesis,type PqH2Genesis } from '@leofcoin/lib/pq-h2-genesis'
import { PQ_H2_PROFILE,PQ_H2_VERSION,PQ_H2_MAX_TRANSACTION_BYTES,assertPqH2Id,pqH2ContentId } from '@leofcoin/lib/pq-h2-profile'
import { pqPublicKey } from '@leofcoin/lib/pq'
import { verifyPqH2Transaction,pqH2VerifiedTransactionBytes,PqH2PendingNonceIndex,type VerifiedPqH2Transaction } from '@leofcoin/lib/pq-h2-transactions'
import { PQ_H2_MAX_BLOCK_BYTES,PQ_H2_MAX_VOTE_BYTES,PQ_H2_MAX_CERTIFICATE_BYTES,PQ_H2_MAX_BLOCK_TRANSACTIONS,
  signPqH2Block,verifyPqH2Block,pqH2BlockBytes,verifyPqH2Vote,createPqH2Certificate,verifyPqH2Certificate,pqH2CertificateBytes,pqH2DesignatedProposer,
  type CertifiedPqH2Block,type VerifiedPqH2Block,type PqH2ConsensusSigner } from '@leofcoin/lib/pq-h2-consensus'
import { PQ_H2_MAX_ROUND_PROPOSAL_BYTES,verifyPqH2RoundProposal,createPqH2PrevoteProof,pqH2PrevoteProofBytes,verifyPqH2PrevoteProof } from '@leofcoin/lib/pq-h2-round'
import { PqH2Ledger,type PqH2LedgerBody,type PqH2LedgerCommit,type PqH2LedgerPreview } from './pq-h2-ledger.js'
import { PqH2ValidatorJournal,type PqH2PhaseEvidence } from './pq-h2-validator-journal.js'

const MAX_WIRE_BYTES=512*1024
const limits={maxBytes:MAX_WIRE_BYTES,maxDepth:8,maxNodes:128}
const MAX_HEIGHT=1024n, MAX_ROUND=128n, FUTURE=8n
const check=(condition:unknown,message:string)=>{if(!condition)throw new Error(message)}
const same=(a:Uint8Array,b:Uint8Array)=>a.length===b.length&&a.every((v,i)=>v===b[i])
const coordinate=(n:unknown,max:bigint):n is bigint=>typeof n==='bigint'&&n>=0n&&n<max
function bounded(v:unknown,max:number):Uint8Array{
  if(!(v instanceof Uint8Array)||!v.length||v.length>max)throw new TypeError('Invalid bounded H2 wire bytes')
  return Uint8Array.from(v)
}
export type PqH2PrivateWire=
  | {kind:'tx'|'prevote'|'precommit';bytes:Uint8Array}
  | {kind:'proposal'|'candidate';body:PqH2LedgerPreview}
  | {kind:'commit';body:PqH2LedgerCommit}
  | {kind:'tip'|'want';index:bigint;id:string}
  | {kind:'candidate-want';index:bigint;round:bigint;id:string}
function bodyParts(body:unknown,proposal:boolean){
  if(!Array.isArray(body)||body.length!==4||!coordinate(body[1],MAX_ROUND)||!Array.isArray(body[2])||body[2].length>PQ_H2_MAX_BLOCK_TRANSACTIONS)
    throw new Error('Invalid bounded H2 wire block body')
  const core={block:bounded(body[0],PQ_H2_MAX_BLOCK_BYTES),round:body[1],
    transactions:body[2].map(v=>bounded(v,PQ_H2_MAX_TRANSACTION_BYTES))}
  return proposal?{...core,proposal:bounded(body[3],PQ_H2_MAX_ROUND_PROPOSAL_BYTES)}:
    {...core,certificate:bounded(body[3],PQ_H2_MAX_CERTIFICATE_BYTES)}
}
export function encodePqH2PrivateWire(genesis:PqH2Genesis,message:PqH2PrivateWire):Uint8Array{
  assertPinnedPqH2Genesis(genesis)
  let body:unknown
  switch(message.kind){
    case 'tx':case 'prevote':case 'precommit':body=message.bytes;break
    case 'proposal':case 'candidate':body=[message.body.block,message.body.round,message.body.transactions,message.body.proposal];break
    case 'commit':body=[message.body.block,message.body.round,message.body.transactions,message.body.certificate];break
    case 'tip':case 'want':body=[message.index,message.id];break
    case 'candidate-want':body=[message.index,message.round,message.id];break
    default:throw new Error('Invalid H2 wire kind')
  }
  const bytes=encodeValue([PQ_H2_PROFILE,'private-wire:v1',genesis.chainId,message.kind,body],limits)
  decodePqH2PrivateWire(genesis,bytes);return bytes
}
export function decodePqH2PrivateWire(genesis:PqH2Genesis,input:Uint8Array):PqH2PrivateWire{
  assertPinnedPqH2Genesis(genesis)
  const bytes=bounded(input,MAX_WIRE_BYTES),d=decodeValue(bytes,limits)
  if(!Array.isArray(d)||d.length!==5||d[0]!==PQ_H2_PROFILE||d[1]!=='private-wire:v1'||d[2]!==genesis.chainId||
    !same(encodeValue(d,limits),bytes))throw new Error('Invalid H2 wire profile or canonical bytes')
  const kind=d[3],body=d[4]
  switch(kind){
    case 'tx':return {kind,bytes:bounded(body,PQ_H2_MAX_TRANSACTION_BYTES)}
    case 'prevote':case 'precommit':return {kind,bytes:bounded(body,PQ_H2_MAX_VOTE_BYTES)}
    case 'proposal':case 'candidate':return {kind,body:bodyParts(body,true) as PqH2LedgerPreview}
    case 'commit':return {kind,body:bodyParts(body,false) as PqH2LedgerCommit}
    case 'tip':case 'want':{
      if(!Array.isArray(body)||body.length!==2)throw new Error('Invalid H2 wire cursor')
      const [index,id]=body
      if(kind==='tip'&&index===-1n||kind==='want'&&index===0n)check(id==='0x0','Invalid H2 wire genesis cursor')
      else {check(coordinate(index,MAX_HEIGHT),'Invalid H2 wire cursor index');assertPqH2Id(id,'block')}
      return {kind,index,id}
    }
    case 'candidate-want':{
      if(!Array.isArray(body)||body.length!==3||!coordinate(body[0],MAX_HEIGHT)||!coordinate(body[1],MAX_ROUND))throw new Error('Invalid H2 candidate cursor')
      return {kind,index:body[0],round:body[1],id:assertPqH2Id(body[2],'block')}
    }
    default:throw new Error('Unknown H2 wire kind')
  }
}
export type PqH2PrivateTransport={send(account:string,bytes:Uint8Array):Promise<void>}
type Phase='propose'|'prevote'|'precommit'
type Vote={from:string;value:string;bytes:Uint8Array}
type RoundVotes={prevote:Map<string,Vote>;precommit:Map<string,Vote>}
type Candidate={block:VerifiedPqH2Block;body:PqH2LedgerPreview}
type Snapshot=Awaited<ReturnType<PqH2Ledger['snapshot']>>
const sorted=(votes:Vote[])=>[...votes].sort((a,b)=>a.from<b.from?-1:a.from>b.from?1:0)
const voteClass=(kind:'prevote'|'precommit')=>kind==='prevote'?PrevoteMessage:PrecommitMessage
const roundsKey=(r:bigint)=>String(r)
const timeoutMs=5000, voteTimeoutMs=2500
/** No externally supplied round transition, checkpoint, quorum or private
 * key sharing. Trusted transport adapter is deliberately separate so the
 * fixture can use real pinned native TLS without importing legacy Node. */
export class PqH2PrivateConsensus {
  #genesis:PqH2Genesis
  #account:string
  #signer:PqH2ConsensusSigner
  #ledger:PqH2Ledger
  #journal:PqH2ValidatorJournal
  #transport:PqH2PrivateTransport
  #parent:CertifiedPqH2Block|null=null
  #height=0n;#round=0n;#step:Phase='propose'
  #active=false;#running=false;#closed=false;#fatal:string|null=null
  #proposed=false;#deadline=0;#voteDeadline=0;#advanceDeadline=0;#lastGossip=0
  #votes=new Map<string,RoundVotes>()
  #proposals=new Map<string,Candidate>()
  #validRemembered=new Set<string>()
  #wanted=new Map<string,number>()
  #own=new Map<string,Uint8Array>()
  #decisions=new Map<string,{blockId:string;hasWire:boolean}>()
  #recoverLock?:{id:string;proof:Uint8Array}
  #pending=new Map<string,VerifiedPqH2Transaction>()
  #pool:PqH2PendingNonceIndex
  #state!:Snapshot
  #queue:Promise<unknown>=Promise.resolve()
  #timer?:ReturnType<typeof setInterval>
  #tickQueued=false;#incoming=0
  #received=0;#sent=0;#rejected=0;#failedSends=0
  #nilPrevotes=0;#nilPrecommits=0;#roundChanges=0;#syncCommits=0;#localCommits=0
  private constructor(genesis:PqH2Genesis,signer:PqH2ConsensusSigner,ledger:PqH2Ledger,journal:PqH2ValidatorJournal,transport:PqH2PrivateTransport){
    this.#genesis=genesis;this.#account=signer.selectedAccount;this.#signer=signer;this.#ledger=ledger;this.#journal=journal;this.#transport=transport
    this.#pool=new PqH2PendingNonceIndex(genesis,{maxEntries:64,maxBytes:2*1024*1024})
  }
  static async create(genesis:PqH2Genesis,signer:PqH2ConsensusSigner,ledger:PqH2Ledger,journal:PqH2ValidatorJournal,transport:PqH2PrivateTransport){
    assertPinnedPqH2Genesis(genesis)
    check(genesis.committee.includes(signer.selectedAccount)&&signer.chainId===genesis.chainId&&ledger.chainId===genesis.chainId&&
      (await journal.state()).validator===signer.selectedAccount&&typeof transport.send==='function','Invalid actual H2 private validator scope')
    const node=new PqH2PrivateConsensus(genesis,signer,ledger,journal,transport)
    const tip=await ledger.tip()
    for(let i=0n;i<=tip.index;i++){
      const entry=await ledger.record(i),txs=entry.transactions.map(v=>verifyPqH2Transaction(genesis,v))
      const block=verifyPqH2Block(genesis,entry.block,node.#parent,txs)
      node.#parent=verifyPqH2Certificate(genesis,block,entry.round,entry.certificate)
    }
    await node.#resetHeight();return node
  }
  #run<T>(fn:()=>Promise<T>):Promise<T>{
    const operation=this.#queue.then(fn);this.#queue=operation.then(()=>{},()=>{});return operation
  }
  #fail(error:unknown){this.#fatal=String(error instanceof Error?error.message:error);this.#running=false}
  #scope(blockId:string,round=this.#round){return {index:this.#height,round,blockId}}
  #rVotes(r:bigint){
    const key=roundsKey(r);let v=this.#votes.get(key)
    if(!v){v={prevote:new Map(),precommit:new Map()};this.#votes.set(key,v)}
    return v
  }
  async #send(account:string,wire:PqH2PrivateWire){
    if(account===this.#account)return
    let timer:ReturnType<typeof setTimeout>|undefined
    try{
      const data=encodePqH2PrivateWire(this.#genesis,wire)
      await Promise.race([this.#transport.send(account,data),new Promise<never>((_,reject)=>{
        timer=setTimeout(()=>reject(new Error('H2 private send timeout')),3000)
      })]);this.#sent++
    }catch{this.#failedSends++}
    finally{if(timer)clearTimeout(timer)}
  }
  async #broadcast(wire:PqH2PrivateWire){await Promise.all(this.#genesis.committee.filter(a=>a!==this.#account).map(a=>this.#send(a,wire)))}
  #storeVote(kind:'prevote'|'precommit',bytes:Uint8Array,from:string){
    const d=new (voteClass(kind))(bytes).decoded
    check(d.index===this.#height&&coordinate(d.round,MAX_ROUND)&&d.round+2n>=this.#round&&d.round<=this.#round+FUTURE,'H2 phase message outside bounded current scope')
    const verified=verifyPqH2Vote(this.#genesis,kind,bytes,this.#scope(d.blockHash,d.round))
    check(verified.from===from,'H2 vote signer does not match authenticated peer')
    const map=this.#rVotes(d.round)[kind],old=map.get(from)
    if(old){check(old.value===verified.blockId,'Conflicting H2 phase vote from peer');return}
    map.set(from,{from,value:verified.blockId,bytes:Uint8Array.from(bytes)})
  }
  #quorum(kind:'prevote'|'precommit',round:bigint){
    const map=this.#votes.get(roundsKey(round))?.[kind],group=new Map<string,Vote[]>()
    for(const v of map?.values()??[]){const items=group.get(v.value)??[];items.push(v);group.set(v.value,items)}
    const values=[...group.entries()].filter(([,v])=>v.length>=3)
    check(values.length<=1,'Conflicting H2 quorum evidence')
    if(!values.length)return
    const [id,votes]=values[0];return {id,votes:sorted(votes).slice(0,3)}
  }
  #evidence(kind:'prevote'|'precommit',round:bigint):PqH2PhaseEvidence[]{
    return [...this.#rVotes(round)[kind].values()].map(v=>({kind,bytes:v.bytes}))
  }
  #higher(){
    let next:bigint|undefined,proof:PqH2PhaseEvidence[]=[]
    for(const [key,v] of this.#votes){
      const r=BigInt(key);if(r<=this.#round)continue
      const distinct=new Map<string,PqH2PhaseEvidence>()
      for(const kind of ['prevote','precommit'] as const)for(const vote of v[kind].values())if(!distinct.has(vote.from))distinct.set(vote.from,{kind,bytes:vote.bytes})
      if(distinct.size>=2&&(next===undefined||r>next)){next=r;proof=[...distinct.values()]}
    }
    return next===undefined?undefined:{round:next,proof}
  }
  async #refresh(){
    this.#state=await this.#ledger.snapshot()
    const pool=new PqH2PendingNonceIndex(this.#genesis,{maxEntries:64,maxBytes:2*1024*1024}),pending=new Map<string,VerifiedPqH2Transaction>()
    for(const tx of this.#pending.values())try{this.#checkTx(tx);pool.admit(tx,this.#nonce(tx.from));pending.set(tx.id,tx)}catch{}
    this.#pool=pool;this.#pending=pending
  }
  #nonce(account:string){return this.#state.nonces.find(([a])=>a===account)?.[1]??0}
  #checkTx(tx:VerifiedPqH2Transaction){
    const d=new TransactionMessage(pqH2VerifiedTransactionBytes(tx)).decoded
    check(tx.to===this.#genesis.addresses.nativeToken&&tx.method==='transfer'&&d.params.length===2&&typeof d.params[0]==='string'&&
      typeof d.params[1]==='bigint'&&d.params[1]>0n&&d.params[1]<=(1n<<256n)-1n,'Invalid restricted H2 transfer')
    pqPublicKey(d.params[0] as string)
    const token=this.#state.snapshot.states[this.#genesis.addresses.nativeToken] as {balances:Record<string,bigint>}
    check(tx.nonce===this.#nonce(tx.from)+1&&(tx.dependsOn??[]).every(dep=>this.#state.committed.includes(dep))&&
      (token.balances[tx.from]??0n)>=(d.params[1] as bigint),'H2 transfer not admissible against current committed state')
  }
  #admit(bytes:Uint8Array){
    const tx=verifyPqH2Transaction(this.#genesis,bytes);this.#checkTx(tx)
    this.#pool.admit(tx,this.#nonce(tx.from));this.#pending.set(tx.id,tx);this.#active=true
    return tx.id
  }
  submit(bytes:Uint8Array){
    const input=bounded(bytes,PQ_H2_MAX_TRANSACTION_BYTES)
    return this.#run(async()=>{this.#available();const id=this.#admit(input);await this.#broadcast({kind:'tx',bytes:input});await this.#safeDrive();return id})
  }
  #available(){if(this.#closed||this.#fatal)throw new Error(this.#fatal??'H2 private validator closed')}
  async #resetHeight(){
    await this.#refresh()
    const state=await this.#journal.state()
    this.#height=state.height;this.#round=state.round;this.#votes.clear();this.#proposals.clear();this.#validRemembered.clear();this.#wanted.clear()
    this.#active=this.#height===0n||this.#pending.size>0
    await this.#enterRound(state.round)
  }
  async #enterRound(round:bigint){
    this.#round=round;this.#step='propose';this.#proposed=false;this.#own.clear();this.#decisions.clear();this.#recoverLock=undefined
    this.#deadline=Date.now()+timeoutMs;this.#voteDeadline=0;this.#advanceDeadline=0
    for(const key of this.#votes.keys())if(BigInt(key)+2n<round||BigInt(key)>round+FUTURE)this.#votes.delete(key)
    for(const key of this.#proposals.keys())if(BigInt(key)+2n<round||BigInt(key)>round+FUTURE)this.#proposals.delete(key)
    for(const kind of ['proposal','prevote','precommit'] as const){
      const wire=await this.#journal.outgoing(kind,round)
      if(!wire){
        const decision=await this.#journal.decision(kind,round)
        if(decision)this.#decisions.set(kind,decision)
        continue
      }
      this.#own.set(kind,wire);this.#active=true
      if(kind==='proposal'){
        const d=decodeValue(wire) as unknown[],id=d[6] as string
        const candidate=await this.#journal.candidate(id,round)
        await this.#acceptProposal(candidate,this.#account,true)
        this.#proposed=true
      }else{
        this.#storeVote(kind,wire,this.#account);this.#step=kind
      }
    }
    const state=await this.#journal.state()
    if(this.#step==='prevote'&&state.locked){
      const d=decodeValue(state.locked) as unknown[],r=d[5] as bigint,id=d[6] as string
      if(r===round){
        verifyPqH2PrevoteProof(this.#genesis,this.#scope(id,r),state.locked)
        this.#recoverLock={id,proof:state.locked}
      }
    }
  }
  async #acceptProposal(body:PqH2LedgerPreview,from:string,relay:boolean){
    const txs=body.transactions.map(v=>verifyPqH2Transaction(this.#genesis,v))
    const block=verifyPqH2Block(this.#genesis,body.block,this.#parent,txs)
    check(block.index===this.#height&&body.round+2n>=this.#round&&body.round<=this.#round+FUTURE,'H2 proposal outside bounded current height/round')
    const p=verifyPqH2RoundProposal(this.#genesis,this.#scope(block.id,body.round),body.proposal)
    check(relay||p.from===from,'H2 proposer does not match authenticated peer')
    const key=roundsKey(body.round),old=this.#proposals.get(key)
    if(old){check(old.block.id===block.id&&same(old.body.proposal,body.proposal),'Conflicting H2 proposal at same round');return}
    await this.#ledger.preview(body)
    this.#proposals.set(key,{block,body});this.#active=true
  }
  #current(id?:string){const p=this.#proposals.get(roundsKey(this.#round));return p&&(!id||p.block.id===id)?p:undefined}
  async #findBody(id:string,round:bigint){
    const current=this.#proposals.get(roundsKey(round))
    if(current?.block.id===id)return current
    for(const p of this.#proposals.values())if(p.block.id===id)return p
    try{
      const body=await this.#journal.candidate(id,round),txs=body.transactions.map(v=>verifyPqH2Transaction(this.#genesis,v))
      return {body,block:verifyPqH2Block(this.#genesis,body.block,this.#parent,txs)}
    }catch(error){
      if(/H2 archived candidate unavailable|Missing exact archived H2 proposal/.test(String(error)))return undefined
      throw error
    }
  }
  async #requestCandidate(id:string,round:bigint){
    const key=round+':'+id,now=Date.now()
    if((this.#wanted.get(key)??0)+1000>now)return
    if(this.#wanted.size>=64)this.#wanted.clear()
    this.#wanted.set(key,now);await this.#broadcast({kind:'candidate-want',index:this.#height,round,id})
  }
  async #acceptCommit(body:PqH2LedgerCommit,local:boolean){
    const d=new BlockMessage(body.block).decoded
    if(d.index<this.#height){
      const stored=await this.#ledger.record(d.index)
      check(same(encodeValue([stored.block,stored.round,stored.transactions,stored.certificate],limits),
        encodeValue([body.block,body.round,body.transactions,body.certificate],limits)),'Conflicting or nonidentical stale H2 record')
      return
    }
    if(d.index>this.#height)return
    const txs=body.transactions.map(v=>verifyPqH2Transaction(this.#genesis,v))
    const block=verifyPqH2Block(this.#genesis,body.block,this.#parent,txs)
    const proof=verifyPqH2Certificate(this.#genesis,block,body.round,body.certificate)
    await this.#ledger.commit(body)
    this.#parent=proof
    if(local)this.#localCommits++;else this.#syncCommits++
    try{await this.#resetHeight()}catch(error){this.#fail(error);throw error}
    if(local)await this.#broadcast({kind:'commit',body})
  }
  async #tryCommit(){
    for(const key of [...this.#votes.keys()]){
      const round=BigInt(key),q=this.#quorum('precommit',round)
      if(!q||q.id==='nil')continue
      const p=await this.#findBody(q.id,round)
      if(!p){await this.#requestCandidate(q.id,round);continue}
      const proof=createPqH2Certificate(this.#genesis,p.block,round,q.votes.map(v=>v.bytes))
      await this.#acceptCommit({block:p.body.block,round,transactions:p.body.transactions,certificate:pqH2CertificateBytes(proof)},true)
      return true
    }
    return false
  }
  async #rememberValid(){
    for(const [key,p] of this.#proposals){
      const round=BigInt(key),q=this.#quorum('prevote',round)
      if(round>this.#round||!q||q.id==='nil'||q.id!==p.block.id||this.#validRemembered.has(key))continue
      const proof=createPqH2PrevoteProof(this.#genesis,this.#scope(q.id,round),q.votes.map(v=>v.bytes))
      await this.#journal.rememberValid(p.body,pqH2PrevoteProofBytes(proof));this.#validRemembered.add(key)
    }
  }
  async #propose(){
    this.#proposed=true
    const state=await this.#journal.state()
    let body:PqH2LedgerBody
    const decision=this.#decisions.get('proposal')
    if(decision)body=await this.#journal.candidateBody(decision.blockId,this.#round)
    else if(state.valid){
      const d=decodeValue(state.valid) as unknown[],r=d[5] as bigint,id=d[6] as string
      verifyPqH2PrevoteProof(this.#genesis,this.#scope(id,r),state.valid)
      body=await this.#journal.candidateBody(id,this.#round)
    }else{
      const tx=this.#height===0n?undefined:[...this.#pending.values()].sort((a,b)=>a.id<b.id?-1:a.id>b.id?1:0)[0]
      const txs=tx?[tx]:[],timestamp=Math.max((this.#parent?.block.timestamp??0)+1,tx?.timestamp??0)
      const block=await signPqH2Block(this.#genesis,new BlockMessage({index:this.#height,previousHash:this.#parent?.block.id??'0x0',timestamp,
        reward:0n,fees:0n,transactions:txs.map(v=>v.id),validators:this.#genesis.committee.map(address=>({address,reward:0n})),
        producer:this.#account,producerProof:'',protocolVersion:PQ_H2_VERSION}).encode(),this.#parent,txs,this.#signer)
      body={block:pqH2BlockBytes(block),round:this.#round,transactions:txs.map(pqH2VerifiedTransactionBytes)}
    }
    const proposal=await this.#journal.propose(body)
    this.#own.set('proposal',proposal)
    const preview={...body,proposal};await this.#acceptProposal(preview,this.#account,false)
    await this.#broadcast({kind:'proposal',body:preview})
  }
  async #vote(kind:'prevote'|'precommit',wire:Uint8Array){
    this.#own.set(kind,wire);this.#storeVote(kind,wire,this.#account);this.#step=kind
    const d=new (voteClass(kind))(wire).decoded
    if(d.blockHash==='nil'){if(kind==='prevote')this.#nilPrevotes++;else this.#nilPrecommits++}
    await this.#broadcast({kind,bytes:wire})
  }
  async #drive(){
    if(!this.#running||this.#fatal||this.#closed)return
    if(await this.#tryCommit())return
    const higher=this.#higher()
    if(higher){await this.#journal.catchUp(higher.round,higher.proof);this.#roundChanges++;this.#active=true;await this.#enterRound(higher.round)}
    if(!this.#active)return
    await this.#rememberValid()
    if(this.#step==='propose'){
      const decision=this.#decisions.get('prevote')
      if(decision){
        if(decision.blockId==='nil')await this.#vote('prevote',await this.#journal.prevoteNil())
        else await this.#vote('prevote',await this.#journal.prevote(await this.#journal.candidate(decision.blockId,this.#round)))
      }else{
        if(!this.#proposed&&pqH2DesignatedProposer(this.#genesis,this.#height,this.#round)===this.#account&&!this.#current())await this.#propose()
        const p=this.#current()
        if(p)try{await this.#vote('prevote',await this.#journal.prevote(p.body))}
        catch(error){if(!String(error).includes('conflicts with durable round lock'))throw error}
        if(this.#step==='propose'&&Date.now()>=this.#deadline)await this.#vote('prevote',await this.#journal.prevoteNil())
      }
    }
    if(this.#step==='prevote'){
      const decision=this.#decisions.get('precommit')
      if(decision){
        if(decision.blockId!=='nil'){
          const s=await this.#journal.state()
          check(s.locked,'Missing durable H2 precommit recovery proof')
          await this.#vote('precommit',await this.#journal.precommit(await this.#journal.candidate(decision.blockId,this.#round),s.locked!))
        }else{
          const evidence=this.#evidence('prevote',this.#round)
          if(evidence.length>=3)await this.#vote('precommit',await this.#journal.precommitNil(evidence))
        }
      }else if(this.#recoverLock){
        // Crash after lock reservation but before precommit reservation:
        // re-execute the exact archived proposal and its durable proof.
        await this.#vote('precommit',await this.#journal.precommit(await this.#journal.candidate(this.#recoverLock.id,this.#round),this.#recoverLock.proof))
        this.#recoverLock=undefined
      }else{
        const q=this.#quorum('prevote',this.#round),p=q&&q.id!=='nil'?this.#current(q.id):undefined
        if(q&&q.id!=='nil'&&!p)await this.#requestCandidate(q.id,this.#round)
        if(q&&p)try{
          const proof=createPqH2PrevoteProof(this.#genesis,this.#scope(q.id),q.votes.map(v=>v.bytes))
          await this.#vote('precommit',await this.#journal.precommit(p.body,pqH2PrevoteProofBytes(proof)))
        }catch(error){if(!String(error).includes('conflicts with durable round lock'))throw error}
        if(this.#step==='prevote'){
          const evidence=this.#evidence('prevote',this.#round)
          if(evidence.length>=3){
            if(!this.#voteDeadline)this.#voteDeadline=Date.now()+voteTimeoutMs
            if(Date.now()>=this.#voteDeadline)await this.#vote('precommit',await this.#journal.precommitNil(evidence))
          }
        }
      }
    }
    if(await this.#tryCommit())return
    if(this.#step==='precommit'){
      const evidence=this.#evidence('precommit',this.#round)
      if(evidence.length>=3){
        if(!this.#advanceDeadline)this.#advanceDeadline=Date.now()+voteTimeoutMs
        if(Date.now()>=this.#advanceDeadline){
          const round=await this.#journal.advanceAfterPrecommit(evidence);this.#roundChanges++;await this.#enterRound(round)
        }
      }
    }
  }
  async #safeDrive(){try{await this.#drive()}catch(error){this.#fail(error)}}
  async #gossip(){
    const now=Date.now();if(now-this.#lastGossip<1500)return;this.#lastGossip=now
    const tip=await this.#ledger.tip();await this.#broadcast({kind:'tip',index:tip.index,id:tip.id})
    for(const tx of this.#pending.values())await this.#broadcast({kind:'tx',bytes:pqH2VerifiedTransactionBytes(tx)})
    for(const [kind,bytes] of this.#own){
      if(kind==='proposal'){
        const p=this.#current();if(p)await this.#broadcast({kind:'proposal',body:p.body})
      }else if(kind==='prevote'||kind==='precommit')await this.#broadcast({kind,bytes})
    }
  }
  start(){
    this.#available();if(this.#running)return
    this.#running=true;this.#deadline=Date.now()+timeoutMs
    this.#timer=setInterval(()=>{
      if(this.#tickQueued||!this.#running)return;this.#tickQueued=true
      void this.#run(async()=>{try{if(this.#running){await this.#gossip();await this.#safeDrive()}}catch(error){this.#fail(error)}finally{this.#tickQueued=false}})
    },100)
  }
  receive(from:string,input:Uint8Array):Promise<void>{
    if(this.#closed||this.#fatal||!this.#genesis.committee.includes(from)||from===this.#account||this.#incoming>=128){this.#rejected++;return Promise.resolve()}
    let wire:PqH2PrivateWire
    try{wire=decodePqH2PrivateWire(this.#genesis,input)}catch{this.#rejected++;return Promise.resolve()}
    this.#incoming++
    return this.#run(async()=>{
      try{
        if(!this.#running||this.#fatal||this.#closed)return
        this.#received++
        try{
          switch(wire.kind){
            case 'tx':this.#admit(wire.bytes);break
            case 'proposal':case 'candidate':await this.#acceptProposal(wire.body,from,wire.kind==='candidate');break
            case 'prevote':case 'precommit':this.#storeVote(wire.kind,wire.bytes,from);break
            case 'commit':{
              const d=new BlockMessage(wire.body.block).decoded
              if(d.index>this.#height){const tip=await this.#ledger.tip();await this.#send(from,{kind:'want',index:tip.index+1n,id:tip.id})}
              else await this.#acceptCommit(wire.body,false)
              break
            }
            case 'tip':{
              const tip=await this.#ledger.tip()
              if(wire.index>tip.index)await this.#send(from,{kind:'want',index:tip.index+1n,id:tip.id})
              else if(wire.index===tip.index)check(wire.id===tip.id,'Conflicting H2 tip advertisement')
              break
            }
            case 'want':{
              const tip=await this.#ledger.tip()
              if(wire.index<=tip.index){
                const record=await this.#ledger.record(wire.index)
                check(new BlockMessage(record.block).decoded.previousHash===wire.id,'H2 sync parent mismatch')
                await this.#send(from,{kind:'commit',body:record})
              }
              break
            }
            case 'candidate-want':{
              if(wire.index!==this.#height)break
              const p=this.#proposals.get(roundsKey(wire.round))
              if(p?.block.id===wire.id)await this.#send(from,{kind:'candidate',body:p.body})
              else try{await this.#send(from,{kind:'candidate',body:await this.#journal.candidate(wire.id,wire.round)})}catch{}
              break
            }
          }
        }catch(error){
          this.#rejected++
          try{await this.#ledger.tip()}catch(fatal){this.#fail(fatal)}
        }
        await this.#safeDrive()
      }finally{this.#incoming--}
    })
  }
  status(){
    return this.#run(async()=>({chainId:this.#genesis.chainId,account:this.#account,tip:await this.#ledger.tip(),round:this.#round,step:this.#step,
      pending:this.#pending.size,active:this.#active,fatal:this.#fatal,received:this.#received,sent:this.#sent,rejected:this.#rejected,
      failedSends:this.#failedSends,nilPrevotes:this.#nilPrevotes,nilPrecommits:this.#nilPrecommits,roundChanges:this.#roundChanges,
      localCommits:this.#localCommits,syncCommits:this.#syncCommits,snapshot:await this.#ledger.snapshot()}))
  }
  close(){
    this.#closed=true;this.#running=false;if(this.#timer)clearInterval(this.#timer)
    return this.#run(async()=>{await this.#journal.close();await this.#ledger.close()})
  }
}
