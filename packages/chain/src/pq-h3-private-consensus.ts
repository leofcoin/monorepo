/** Explicit synthetic/private fixed-roster H3 driver. Transport adapter must
 * bind each received frame to a configured authenticated peer account.
 * No public node activation, no legacy network/identity/hash fallback. */
import { encodeValue,decodeValue } from '@leofcoin/binary'
import {bytesToHex,hexToBytes} from '@noble/hashes/utils.js'
import { assertPinnedPqH3Genesis,type PqH3Genesis } from '@leofcoin/lib/pq-h3-genesis'
import { PQ_H3_ID_PREFIX,PQ_H3_MAX_TRANSACTION_BYTES,PQ_H3_HEIGHT_LIMIT,assertPqH3Id } from '@leofcoin/lib/pq-h3-profile'
import {h3GatewayActivationHeight,h3GatewayEnabledAt,initializeH3GatewayRegistry,applyH3GatewayAccess} from '@leofcoin/lib/pq-h3-gateway-access'
import {h3PaymentsActivationHeight,h3PaymentsEnabledAt,h3PaymentTransactionTimeAcceptable,h3PaymentProposalClockAcceptable} from '@leofcoin/lib/pq-h3-payment-policy'
import {isH3PaymentOperation,initializeH3CertifiedPayments,applyH3CertifiedPayment,advanceH3CertifiedPayments,h3PaymentDebitAccount,assertH3PaymentTransferAllowed} from '@leofcoin/lib/pq-h3-payment-registry'
import {h3PaymentEscrow} from '@leofcoin/lib/pq-h3-payment-channels'
import {h3StakeEscrow,type H3Membership,type H3MembershipRoster} from '@leofcoin/lib/pq-h3-validator-admission'
import { assertPqH3Address } from '@leofcoin/lib/pq-h3-address'
import { verifyH3Transaction,verifiedH3TransactionBytes,assertH3DeploymentAdmissible,type VerifiedH3Transaction } from '@leofcoin/lib/pq-h3-transactions'
import { H3_MAX_BLOCK_BYTES,H3_MAX_VOTE_BYTES,H3_MAX_CERTIFICATE_BYTES,H3_MAX_BLOCK_TRANSACTIONS,H3_MAX_ROUND_PROPOSAL_BYTES,
  signH3Block,verifyH3Block,h3BlockBytes,verifyH3Vote,createH3Certificate,verifyH3Certificate,h3CertificateBytes,h3DesignatedProposer,
  encodeH3UnsignedBlock,inspectH3BlockIdentity,inspectH3Vote,verifyH3RoundProposal,createH3PrevoteProof,h3PrevoteProofBytes,verifyH3PrevoteProof,
  type VerifiedH3Certificate,type VerifiedH3Block,type H3ProofSigner } from '@leofcoin/lib/pq-h3-consensus'
import { PqH3Ledger,type PqH3LedgerBody,type PqH3LedgerCommit,type PqH3LedgerPreview } from './pq-h3-ledger.js'
import {h3IdleProductionDelay,h3SelectReadyBatch,h3ProposalTimestamp} from './pq-h3-production-policy.js'
import {H3_PUBLIC_CHECKPOINT_ACTIVATION_HEIGHT} from '@leofcoin/lib/pq-h3-checkpoint'
import {publicChainId} from '@leofcoin/lib/pq-h3-public-profile'
import { PqH3ValidatorJournal,type PqH3PhaseEvidence } from './pq-h3-validator-journal.js'

const MAX_WIRE_BYTES=256*1024
const limits={maxBytes:MAX_WIRE_BYTES,maxDepth:8,maxNodes:128}
const MAX_HEIGHT=PQ_H3_HEIGHT_LIMIT, MAX_ROUND=128n, FUTURE=8n
const check=(condition:unknown,message:string)=>{if(!condition)throw new Error(message)}
const same=(a:Uint8Array,b:Uint8Array)=>a.length===b.length&&a.every((v,i)=>v===b[i])
const coordinate=(n:unknown,max:bigint):n is bigint=>typeof n==='bigint'&&n>=0n&&n<max
function bounded(v:unknown,max:number):Uint8Array{
  if(!(v instanceof Uint8Array)||!v.length||v.length>max)throw new TypeError('Invalid bounded H3 wire bytes')
  return Uint8Array.from(v)
}
const rawId=(id:string,kind:'chain'|'block')=>hexToBytes(assertPqH3Id(id,kind).slice((PQ_H3_ID_PREFIX+kind+':').length))
function blockId(raw:unknown){const b=bounded(raw,64);check(b.length===64,'Invalid H3 block digest');return PQ_H3_ID_PREFIX+'block:'+bytesToHex(b)}
const cursor=(id:string)=>id==='0x0'?null:rawId(id,'block')
const cursorId=(raw:unknown)=>raw===null?'0x0':blockId(raw)
function proposalId(wire:Uint8Array){const d=decodeValue(wire) as unknown[],u=decodeValue(bounded(d[1],H3_MAX_ROUND_PROPOSAL_BYTES)) as unknown[];return blockId(u[3])}
function proofScope(wire:Uint8Array){const d=decodeValue(wire) as unknown[];return {round:d[2] as bigint,id:blockId(d[3])}}
/** Local bounded verified transaction index; no repeated witness on wire. */
class H3Pending {
  #entries=new Map<string,VerifiedH3Transaction>()
  #nonces=new Map<string,VerifiedH3Transaction>()
  #bytes=0
  admit(tx:VerifiedH3Transaction,committed:number){
    const raw=verifiedH3TransactionBytes(tx)
    check(tx.nonce>committed,'H3 nonce already committed')
    const key=tx.from+':'+tx.nonce,old=this.#nonces.get(key)
    if(old){check(old.id===tx.id&&same(verifiedH3TransactionBytes(old),raw),'H3 pending nonce conflict');return}
    check(!this.#entries.has(tx.id)&&this.#entries.size<64&&this.#bytes+raw.length<=64*PQ_H3_MAX_TRANSACTION_BYTES,'H3 pending capacity exceeded')
    this.#entries.set(tx.id,tx);this.#nonces.set(key,tx);this.#bytes+=raw.length
  }
}
export type PqH3PrivateWire=
  | {kind:'tx'|'prevote'|'precommit'|'checkpoint';bytes:Uint8Array}
  | {kind:'proposal'|'candidate';body:PqH3LedgerPreview}
  | {kind:'commit';body:PqH3LedgerCommit}
  | {kind:'tip'|'want';index:bigint;id:string}
  | {kind:'candidate-want';index:bigint;round:bigint;id:string}
function bodyParts(body:unknown,proposal:boolean){
  if(!Array.isArray(body)||body.length!==4||!coordinate(body[1],MAX_ROUND)||!Array.isArray(body[2])||body[2].length>H3_MAX_BLOCK_TRANSACTIONS)
    throw new Error('Invalid bounded H3 wire block body')
  const core={block:bounded(body[0],H3_MAX_BLOCK_BYTES),round:body[1],
    transactions:body[2].map(v=>bounded(v,PQ_H3_MAX_TRANSACTION_BYTES))}
  return proposal?{...core,proposal:bounded(body[3],H3_MAX_ROUND_PROPOSAL_BYTES)}:
    {...core,certificate:bounded(body[3],H3_MAX_CERTIFICATE_BYTES)}
}
export function encodePqH3PrivateWire(genesis:PqH3Genesis,message:PqH3PrivateWire):Uint8Array{
  assertPinnedPqH3Genesis(genesis)
  let body:unknown
  switch(message.kind){
    case 'tx':case 'prevote':case 'precommit':case 'checkpoint':body=message.bytes;break
    case 'proposal':case 'candidate':body=[message.body.block,message.body.round,message.body.transactions,message.body.proposal];break
    case 'commit':body=[message.body.block,message.body.round,message.body.transactions,message.body.certificate];break
    case 'tip':case 'want':body=[message.index,cursor(message.id)];break
    case 'candidate-want':body=[message.index,message.round,rawId(message.id,'block')];break
    default:throw new Error('Invalid H3 wire kind')
  }
  const bytes=encodeValue(['h3-private-wire:v1',rawId(genesis.chainId,'chain'),message.kind,body],limits)
  decodePqH3PrivateWire(genesis,bytes);return bytes
}
export function decodePqH3PrivateWire(genesis:PqH3Genesis,input:Uint8Array):PqH3PrivateWire{
  assertPinnedPqH3Genesis(genesis)
  const bytes=bounded(input,MAX_WIRE_BYTES),d=decodeValue(bytes,limits)
  if(!Array.isArray(d)||d.length!==4||d[0]!=='h3-private-wire:v1'||!(d[1] instanceof Uint8Array)||!same(d[1],rawId(genesis.chainId,'chain'))||
    !same(encodeValue(d,limits),bytes))throw new Error('Invalid H3 wire profile or canonical bytes')
  const kind=d[2],body=d[3]
  switch(kind){
    case 'tx':return {kind,bytes:bounded(body,PQ_H3_MAX_TRANSACTION_BYTES)}
    case 'checkpoint':return {kind,bytes:bounded(body,8192)}
    case 'prevote':case 'precommit':return {kind,bytes:bounded(body,H3_MAX_VOTE_BYTES)}
    case 'proposal':case 'candidate':return {kind,body:bodyParts(body,true) as PqH3LedgerPreview}
    case 'commit':return {kind,body:bodyParts(body,false) as PqH3LedgerCommit}
    case 'tip':case 'want':{
      if(!Array.isArray(body)||body.length!==2)throw new Error('Invalid H3 wire cursor')
      const index=body[0],id=cursorId(body[1])
      if(kind==='tip'&&index===-1n||kind==='want'&&index===0n)check(id==='0x0','Invalid H3 wire genesis cursor')
      else {check(coordinate(index,MAX_HEIGHT),'Invalid H3 wire cursor index');assertPqH3Id(id,'block')}
      return {kind,index,id}
    }
    case 'candidate-want':{
      if(!Array.isArray(body)||body.length!==3||!coordinate(body[0],MAX_HEIGHT)||!coordinate(body[1],MAX_ROUND))throw new Error('Invalid H3 candidate cursor')
      return {kind,index:body[0],round:body[1],id:blockId(body[2])}
    }
    default:throw new Error('Unknown H3 wire kind')
  }
}
export type PqH3PrivateTransport={
  send(account:string,bytes:Uint8Array):Promise<void>
  /** Isolated admission testnet: accounts explicitly authenticated by the
   * transport adapter. Not a public discovery or TLS enrollment mechanism. */
  peerAccounts?:readonly string[]
  /** Trusted adapter derives live, wallet-authenticated accounts from actual PQ sessions. */
  authenticatedAccounts?:()=>readonly string[]
  checkpoint?:{finalized():Promise<void>;gossip():Promise<void>;receive(from:string,bytes:Uint8Array):Promise<void>}
}
type Phase='propose'|'prevote'|'precommit'
type Vote={from:string;value:string;bytes:Uint8Array}
type RoundVotes={prevote:Map<string,Vote>;precommit:Map<string,Vote>}
type Candidate={block:VerifiedH3Block;body:PqH3LedgerPreview}
type Snapshot=Awaited<ReturnType<PqH3Ledger['snapshot']>>
const sorted=(votes:Vote[])=>[...votes].sort((a,b)=>a.from<b.from?-1:a.from>b.from?1:0)
const roundsKey=(r:bigint)=>String(r)
const timeoutMs=5000, voteTimeoutMs=2500
export const H3_IDLE_HEARTBEAT_MS=30000
const epochProgressMs=1000
/** Scheduling only: accelerate an epoch when certified membership has pending
 * seat replacement or unbonding work. Never use local time to validate blocks
 * or derive the committee; that remains exclusively certified replay. */
export function h3HeartbeatDelay(membership:H3Membership|undefined,unbondingEpochs:number|undefined){
  if(!membership||unbondingEpochs===undefined)return H3_IDLE_HEARTBEAT_MS
  const ranked=[...membership.candidates].filter(c=>!c.exitRequested).sort((a,b)=>a.stake!==b.stake?(a.stake>b.stake?-1:1):a.bondedAt!==b.bondedAt?(a.bondedAt<b.bondedAt?-1:1):a.account<b.account?-1:a.account>b.account?1:0)
  const desired=ranked.slice(0,membership.committee.length).map(c=>c.account)
  const seatCanChange=desired.some(a=>!membership.committee.includes(a))&&membership.committee.some(a=>!desired.includes(a))
  const awaitingUnbond=membership.candidates.some(c=>c.exitRequested&&c.removedAt!==null&&!membership.committee.includes(c.account)&&membership.epoch<c.removedAt+BigInt(unbondingEpochs))
  return seatCanChange||awaitingUnbond?epochProgressMs:H3_IDLE_HEARTBEAT_MS
}
/** No externally supplied round transition, checkpoint, quorum or private
 * key sharing. Trusted transport adapter is deliberately separate so the
 * fixture can use real pinned native TLS without importing legacy Node. */
export class PqH3PrivateConsensus {
  #genesis:PqH3Genesis
  #context:PqH3Genesis|H3MembershipRoster
  #peers:readonly string[]
  #nextBlockAt=0
  #account:string
  #signer:H3ProofSigner
  #ledger:PqH3Ledger
  #journal:PqH3ValidatorJournal
  #transport:PqH3PrivateTransport
  #parent:VerifiedH3Certificate|null=null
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
  #pending=new Map<string,VerifiedH3Transaction>()
  #pool:H3Pending
  #state!:Snapshot
  #queue:Promise<unknown>=Promise.resolve()
  #timer?:ReturnType<typeof setInterval>
  #tickQueued=false;#incoming=0
  #received=0;#sent=0;#rejected=0;#failedSends=0
  #nilPrevotes=0;#nilPrecommits=0;#roundChanges=0;#syncCommits=0;#localCommits=0
  private constructor(genesis:PqH3Genesis,signer:H3ProofSigner,ledger:PqH3Ledger,journal:PqH3ValidatorJournal,transport:PqH3PrivateTransport){
    this.#genesis=genesis;this.#context=genesis;this.#peers=Object.freeze([...(genesis.validatorPolicy?(transport.peerAccounts??[]):genesis.committee)]);this.#account=signer.selectedAccount;this.#signer=signer;this.#ledger=ledger;this.#journal=journal;this.#transport=transport
    this.#pool=new H3Pending()
  }
  static async create(genesis:PqH3Genesis,signer:H3ProofSigner,ledger:PqH3Ledger,journal:PqH3ValidatorJournal,transport:PqH3PrivateTransport){
    assertPinnedPqH3Genesis(genesis)
    if(genesis.validatorPolicy){
      const peers=transport.peerAccounts
      if(typeof transport.authenticatedAccounts!=='function'){
      check(Array.isArray(peers)&&peers.length>=4&&peers.length<=genesis.validatorPolicy.maxCandidates&&new Set(peers).size===peers.length&&genesis.committee.every(a=>peers.includes(a))&&peers.includes(signer.selectedAccount),'H3 admission driver requires bounded authenticated peer directory')
      peers!.forEach(assertPqH3Address)
      }else check(peers===undefined,'Choose either dynamic authenticated or pinned peer transport')
    }
    check((genesis.validatorPolicy||genesis.committee.includes(signer.selectedAccount))&&signer.chainId===genesis.chainId&&ledger.chainId===genesis.chainId&&
      (await journal.state()).validator===signer.selectedAccount&&typeof transport.send==='function','Invalid actual H3 private validator scope')
    const node=new PqH3PrivateConsensus(genesis,signer,ledger,journal,transport)
    const tip=await ledger.tip()
    node.#parent=await ledger.recoveryCheckpointParent()??null
    for(let i=(node.#parent?.block.index??-1n)+1n;i<=tip.index;i++){
      const entry=await ledger.record(i),txs=entry.transactions.map(v=>verifyH3Transaction(genesis,v))
      const context=await ledger.proofContextAt(i)
      const block=verifyH3Block(context,entry.block,node.#parent,txs)
      node.#parent=verifyH3Certificate(context,block,entry.round,entry.certificate)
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
  async #send(account:string,wire:PqH3PrivateWire){
    if(account===this.#account)return
    let timer:ReturnType<typeof setTimeout>|undefined
    try{
      const data=encodePqH3PrivateWire(this.#genesis,wire)
      await Promise.race([this.#transport.send(account,data),new Promise<never>((_,reject)=>{
        timer=setTimeout(()=>reject(new Error('H3 private send timeout')),3000)
      })]);this.#sent++
    }catch{this.#failedSends++}
    finally{if(timer)clearTimeout(timer)}
  }
  #authenticatedPeers(){
    if(!this.#genesis.validatorPolicy||!this.#transport.authenticatedAccounts)return this.#peers
    try{
      const peers=this.#transport.authenticatedAccounts()
      check(Array.isArray(peers)&&peers.length<=64&&new Set(peers).size===peers.length,'Invalid authenticated H3 peer directory')
      peers.forEach(assertPqH3Address);return peers
    }catch{return []}
  }
  async #broadcast(wire:PqH3PrivateWire){await Promise.all((this.#genesis.validatorPolicy&&['tx','tip','commit'].includes(wire.kind)?this.#authenticatedPeers():this.#context.committee).filter(a=>a!==this.#account).map(a=>this.#send(a,wire)))}
  #storeVote(kind:'prevote'|'precommit',bytes:Uint8Array,from:string){
    const d=inspectH3Vote(this.#context,bytes)
    check(d.index===this.#height&&coordinate(d.round,MAX_ROUND)&&d.round+2n>=this.#round&&d.round<=this.#round+FUTURE,'H3 phase message outside bounded current scope')
    const verified=verifyH3Vote(this.#context,kind,bytes,this.#scope(d.blockId,d.round))
    check(verified.from===from,'H3 vote signer does not match authenticated peer')
    const map=this.#rVotes(d.round)[kind],old=map.get(from)
    if(old){check(old.value===verified.blockId,'Conflicting H3 phase vote from peer');return}
    map.set(from,{from,value:verified.blockId,bytes:Uint8Array.from(bytes)})
  }
  #quorum(kind:'prevote'|'precommit',round:bigint){
    const map=this.#votes.get(roundsKey(round))?.[kind],group=new Map<string,Vote[]>()
    for(const v of map?.values()??[]){const items=group.get(v.value)??[];items.push(v);group.set(v.value,items)}
    const values=[...group.entries()].filter(([,v])=>v.length>=3)
    check(values.length<=1,'Conflicting H3 quorum evidence')
    if(!values.length)return
    const [id,votes]=values[0];return {id,votes:sorted(votes).slice(0,3)}
  }
  #evidence(kind:'prevote'|'precommit',round:bigint):PqH3PhaseEvidence[]{
    return [...this.#rVotes(round)[kind].values()].map(v=>({kind,bytes:v.bytes}))
  }
  #higher(){
    let next:bigint|undefined,proof:PqH3PhaseEvidence[]=[]
    for(const [key,v] of this.#votes){
      const r=BigInt(key);if(r<=this.#round)continue
      const distinct=new Map<string,PqH3PhaseEvidence>()
      for(const kind of ['prevote','precommit'] as const)for(const vote of v[kind].values())if(!distinct.has(vote.from))distinct.set(vote.from,{kind,bytes:vote.bytes})
      if(distinct.size>=2&&(next===undefined||r>next)){next=r;proof=[...distinct.values()]}
    }
    return next===undefined?undefined:{round:next,proof}
  }
  async #refresh(){
    this.#state=await this.#ledger.snapshot()
    this.#prunePending(Date.now())
  }
  #prunePending(wall:number){
    const pool=new H3Pending(),pending=new Map<string,VerifiedH3Transaction>()
    for(const tx of this.#pending.values())try{this.#checkTx(tx,wall);pool.admit(tx,this.#nonce(tx.from));pending.set(tx.id,tx)}catch{}
    this.#pool=pool;this.#pending=pending
  }
  #nonce(account:string){return this.#state.nonces.find(([a])=>a===account)?.[1]??0}
  #checkTx(tx:VerifiedH3Transaction,wall=Date.now()){
    verifiedH3TransactionBytes(tx)
    check(tx.chainId===this.#genesis.chainId,'Invalid H3 transaction chain')
    const token=this.#state.snapshot.states[this.#genesis.addresses.nativeToken] as {balances:Record<string,bigint>}
    check(tx.nonce===this.#nonce(tx.from)+1&&tx.dependsOn.every(dep=>this.#state.committed.includes(dep))&&
      h3PaymentTransactionTimeAcceptable(this.#genesis,this.#height,tx.timestamp,wall),'H3 transaction not admissible against current committed state')
    if(isH3PaymentOperation(tx)){
      check(h3PaymentsEnabledAt(this.#genesis,this.#height),'Native payments not yet active')
      const previousTime=this.#parent?.block.timestamp??0
      const candidateTime=Math.max(previousTime+1,wall,tx.timestamp)
      const state=advanceH3CertifiedPayments(this.#genesis,this.#state.payments??initializeH3CertifiedPayments(this.#genesis,token.balances[h3PaymentEscrow(this.#genesis)]??0n),this.#height,candidateTime,previousTime)
      const debit=h3PaymentDebitAccount(this.#genesis,state,tx)
      // Mempool admission is local only. Authoritative execution validates the
      // exact certified proposal timestamp and spendable owner balance again.
      applyH3CertifiedPayment(this.#genesis,state,tx,this.#height,candidateTime,debit?token.balances[debit]??0n:0n)
      return
    }
    check((token.balances[tx.from]??0n)>=tx.amount,'H3 transaction not admissible against current committed state')
    if(tx.method==='transfer'){
      assertH3PaymentTransferAllowed(this.#genesis,this.#height,tx.from,tx.recipient)
      check(tx.to===this.#genesis.addresses.nativeToken&&tx.amount>0n&&tx.amount<=(1n<<256n)-1n&&(!this.#genesis.validatorPolicy||tx.from!==h3StakeEscrow(this.#genesis)&&tx.recipient!==h3StakeEscrow(this.#genesis)),'Invalid restricted H3 transfer')
      assertPqH3Address(tx.recipient)
    }else if(tx.method==='gateway-access'){
      if(!h3GatewayEnabledAt(this.#genesis,this.#height))throw Error('H3 gateway contract not active')
      applyH3GatewayAccess(this.#genesis,this.#state.gatewayAccess??initializeH3GatewayRegistry(this.#genesis),tx,this.#height)
    }else if(tx.method==='deploy-contract'){
      if(!this.#state.contracts)throw Error('Missing certified H3 contract registry')
      assertH3DeploymentAdmissible(this.#genesis,tx,this.#state.contracts,token.balances[tx.from]??0n)
    }else{
      const p=this.#genesis.validatorPolicy,m=this.#state.membership
      if(!p||!m)throw new Error('H3 validator admission not enabled')
      const c=m.candidates.find(c=>c.account===tx.from)
      if(tx.kind==='bond')check(!c&&tx.amount>=BigInt(p.minimumStake)&&m.candidates.length<p.maxCandidates,'H3 bond not admissible')
      else if(tx.kind==='exit')check(c&&!c.exitRequested,'H3 exit not admissible')
      else check(c&&c.exitRequested&&c.removedAt!==null&&!m.committee.includes(tx.from)&&m.epoch>=c.removedAt+BigInt(p.unbondingEpochs),'H3 claim not admissible')
    }
  }
  #activate(){
    // An idle round may be much older than its original propose timeout.
    // Start the full timeout when real work/heartbeat first activates it,
    // never extend an already-running consensus round on duplicate traffic.
    if(!this.#active){this.#active=true;this.#deadline=Date.now()+timeoutMs}
  }
  #admit(bytes:Uint8Array){
    const tx=verifyH3Transaction(this.#genesis,bytes);this.#checkTx(tx)
    this.#pool.admit(tx,this.#nonce(tx.from));this.#pending.set(tx.id,tx);this.#activate()
    return tx.id
  }
  submit(bytes:Uint8Array){
    const input=bounded(bytes,PQ_H3_MAX_TRANSACTION_BYTES)
    return this.#run(async()=>{this.#available();const id=this.#admit(input);await this.#broadcast({kind:'tx',bytes:input});await this.#safeDrive();return id})
  }
  #available(){if(this.#closed||this.#fatal)throw new Error(this.#fatal??'H3 private validator closed')}
  async #resetHeight(){
    const state=await this.#journal.state()
    this.#height=state.height
    await this.#refresh()
    this.#context=await this.#ledger.proofContextAt(state.height)
    const delay=h3IdleProductionDelay({membership:this.#state.membership,unbondingEpochs:this.#genesis.validatorPolicy?.unbondingEpochs,tip:state.height-1n,scheduledActivations:[h3GatewayActivationHeight(this.#genesis),h3PaymentsActivationHeight(this.#genesis),this.#genesis.chainId===publicChainId?H3_PUBLIC_CHECKPOINT_ACTIVATION_HEIGHT:undefined].filter((v):v is bigint=>v!==undefined),activeGatewayLeases:!!this.#state.gatewayAccess?.registrations.length,activePaymentDisputes:!!this.#state.payments?.channels.channels.some(c=>c.closeAt!==null&&c.closeAt>(this.#parent?.block.timestamp??0))})
    this.#nextBlockAt=delay===undefined?Infinity:Date.now()+delay
    this.#height=state.height;this.#round=state.round;this.#votes.clear();this.#proposals.clear();this.#validRemembered.clear();this.#wanted.clear()
    this.#active=this.#height===0n||this.#pending.size>0
    if(this.#context.committee.includes(this.#account)){await this.#enterRound(state.round);if(state.round>0n||state.locked||state.valid||this.#own.size||this.#decisions.size||this.#recoverLock)this.#activate()}
    else{this.#own.clear();this.#decisions.clear();this.#step='propose';this.#active=false}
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
        const id=proposalId(wire)
        const candidate=await this.#journal.candidate(id,round)
        await this.#acceptProposal(candidate,this.#account,true)
        this.#proposed=true
      }else{
        this.#storeVote(kind,wire,this.#account);this.#step=kind
      }
    }
    const state=await this.#journal.state()
    if(this.#step==='prevote'&&state.locked){
      const {round:r,id}=proofScope(state.locked)
      if(r===round){
        verifyH3PrevoteProof(this.#context,this.#scope(id,r),state.locked)
        this.#recoverLock={id,proof:state.locked}
      }
    }
  }
  async #acceptProposal(body:PqH3LedgerPreview,from:string,relay:boolean){
    const txs=body.transactions.map(v=>verifyH3Transaction(this.#genesis,v))
    const block=verifyH3Block(this.#context,body.block,this.#parent,txs)
    check(block.index===this.#height&&body.round+2n>=this.#round&&body.round<=this.#round+FUTURE,'H3 proposal outside bounded current height/round')
    const p=verifyH3RoundProposal(this.#context,this.#scope(block.id,body.round),body.proposal)
    check(relay||p.from===from,'H3 proposer does not match authenticated peer')
    const key=roundsKey(body.round),old=this.#proposals.get(key)
    if(old){check(old.block.id===block.id&&same(old.body.proposal,body.proposal),'Conflicting H3 proposal at same round');return}
    await this.#ledger.preview(body)
    this.#proposals.set(key,{block,body});this.#activate()
  }
  #current(id?:string){const p=this.#proposals.get(roundsKey(this.#round));return p&&(!id||p.block.id===id)?p:undefined}
  async #findBody(id:string,round:bigint){
    const current=this.#proposals.get(roundsKey(round))
    if(current?.block.id===id)return current
    for(const p of this.#proposals.values())if(p.block.id===id)return p
    try{
      const body=await this.#journal.candidate(id,round),txs=body.transactions.map(v=>verifyH3Transaction(this.#genesis,v))
      return {body,block:verifyH3Block(this.#context,body.block,this.#parent,txs)}
    }catch(error){
      if(/H3 archived candidate unavailable|Missing exact archived H3 proposal/.test(String(error)))return undefined
      throw error
    }
  }
  async #requestCandidate(id:string,round:bigint){
    const key=round+':'+id,now=Date.now()
    if((this.#wanted.get(key)??0)+1000>now)return
    if(this.#wanted.size>=64)this.#wanted.clear()
    this.#wanted.set(key,now);await this.#broadcast({kind:'candidate-want',index:this.#height,round,id})
  }
  async #acceptCommit(body:PqH3LedgerCommit,local:boolean){
    const d=inspectH3BlockIdentity(this.#genesis,body.block)
    if(d.index<this.#height){
      const stored=await this.#ledger.record(d.index)
      check(same(encodeValue([stored.block,stored.round,stored.transactions,stored.certificate],limits),
        encodeValue([body.block,body.round,body.transactions,body.certificate],limits)),'Conflicting or nonidentical stale H3 record')
      return
    }
    if(d.index>this.#height)return
    const txs=body.transactions.map(v=>verifyH3Transaction(this.#genesis,v))
    const block=verifyH3Block(this.#context,body.block,this.#parent,txs)
    const proof=verifyH3Certificate(this.#context,block,body.round,body.certificate)
    await this.#ledger.commit(body)
    this.#parent=proof
    // Optional sidecar failure cannot change v1 finality or stall consensus.
    try{await this.#transport.checkpoint?.finalized()}catch{}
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
      const proof=createH3Certificate(this.#context,p.block,round,q.votes.map(v=>v.bytes))
      await this.#acceptCommit({block:p.body.block,round,transactions:p.body.transactions,certificate:h3CertificateBytes(proof)},true)
      return true
    }
    return false
  }
  async #rememberValid(){
    for(const [key,p] of this.#proposals){
      const round=BigInt(key),q=this.#quorum('prevote',round)
      if(round>this.#round||!q||q.id==='nil'||q.id!==p.block.id||this.#validRemembered.has(key))continue
      const proof=createH3PrevoteProof(this.#context,this.#scope(q.id,round),q.votes.map(v=>v.bytes))
      await this.#journal.rememberValid(p.body,h3PrevoteProofBytes(proof));this.#validRemembered.add(key)
    }
  }
  async #propose(){
    this.#proposed=true
    const state=await this.#journal.state()
    let body:PqH3LedgerBody
    const decision=this.#decisions.get('proposal')
    if(decision)body=await this.#journal.candidateBody(decision.blockId,this.#round)
    else if(state.valid){
      const {round:r,id}=proofScope(state.valid)
      verifyH3PrevoteProof(this.#context,this.#scope(id,r),state.valid)
      body=await this.#journal.candidateBody(id,this.#round)
    }else{
      const wall=Date.now(),paymentClock=h3PaymentsEnabledAt(this.#genesis,this.#height)
      // A mandate can cross a UTC boundary between admission and proposal.
      // Drop operations no longer executable at this exact candidate clock
      // before reserving any durable proposal slot.
      if(paymentClock)this.#prunePending(wall)
      const txs=h3SelectReadyBatch([...this.#pending.values()],this.#height,new Set(this.#state.committed),a=>this.#nonce(a))
      const logical=h3ProposalTimestamp(this.#parent?.block.timestamp??0,txs),timestamp=paymentClock?Math.max(logical,wall):logical
      check(h3PaymentProposalClockAcceptable(this.#genesis,this.#height,timestamp,wall),'H3 payment proposal clock outside certified voting window')
      const block=await signH3Block(this.#context,encodeH3UnsignedBlock(this.#context,{index:this.#height,previousHash:this.#parent?.block.id??'0x0',timestamp,transactionIds:txs.map(v=>v.id),producer:this.#account}),this.#parent,txs,this.#signer)
      body={block:h3BlockBytes(block),round:this.#round,transactions:txs.map(verifiedH3TransactionBytes)}
    }
    const proposal=await this.#journal.propose(body)
    this.#own.set('proposal',proposal)
    const preview={...body,proposal};await this.#acceptProposal(preview,this.#account,false)
    await this.#broadcast({kind:'proposal',body:preview})
  }
  async #vote(kind:'prevote'|'precommit',wire:Uint8Array){
    this.#own.set(kind,wire);this.#storeVote(kind,wire,this.#account);this.#step=kind
    const d=inspectH3Vote(this.#context,wire)
    if(d.blockId==='nil'){if(kind==='prevote')this.#nilPrevotes++;else this.#nilPrecommits++}
    await this.#broadcast({kind,bytes:wire})
  }
  async #drive(){
    if(!this.#running||this.#fatal||this.#closed||!this.#context.committee.includes(this.#account))return
    if(!this.#active&&Date.now()>=this.#nextBlockAt)this.#activate()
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
        if(!this.#proposed&&h3DesignatedProposer(this.#context,this.#height,this.#round)===this.#account&&!this.#current())await this.#propose()
        const p=this.#current()
        if(p)try{await this.#vote('prevote',await this.#journal.prevote(p.body))}
        catch(error){if(!String(error).includes('conflicts with durable round lock')&&!String(error).includes('payment proposal clock outside certified voting window'))throw error}
        if(this.#step==='propose'&&Date.now()>=this.#deadline)await this.#vote('prevote',await this.#journal.prevoteNil())
      }
    }
    if(this.#step==='prevote'){
      const decision=this.#decisions.get('precommit')
      if(decision){
        if(decision.blockId!=='nil'){
          const s=await this.#journal.state()
          check(s.locked,'Missing durable H3 precommit recovery proof')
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
          const proof=createH3PrevoteProof(this.#context,this.#scope(q.id),q.votes.map(v=>v.bytes))
          await this.#vote('precommit',await this.#journal.precommit(p.body,h3PrevoteProofBytes(proof)))
        }catch(error){if(!String(error).includes('conflicts with durable round lock')&&!String(error).includes('payment proposal clock outside certified voting window'))throw error}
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
    const tip=await this.#ledger.tip();await this.#broadcast({kind:'tip',index:tip.index,id:tip.id});try{await this.#transport.checkpoint?.gossip()}catch{}
    for(const tx of this.#pending.values())await this.#broadcast({kind:'tx',bytes:verifiedH3TransactionBytes(tx)})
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
    if(this.#closed||this.#fatal||!this.#authenticatedPeers().includes(from)||from===this.#account||this.#incoming>=128){this.#rejected++;return Promise.resolve()}
    let wire:PqH3PrivateWire
    try{wire=decodePqH3PrivateWire(this.#genesis,input)}catch{this.#rejected++;return Promise.resolve()}
    this.#incoming++
    return this.#run(async()=>{
      try{
        if(!this.#running||this.#fatal||this.#closed||!this.#authenticatedPeers().includes(from))return
        this.#received++
        try{
          if(['proposal','candidate','prevote','precommit','candidate-want'].includes(wire.kind))check(this.#context.committee.includes(from),'Inactive H3 peer cannot participate in voting')
          switch(wire.kind){
            case 'tx':this.#admit(wire.bytes);break
            case 'checkpoint':void this.#transport.checkpoint?.receive(from,wire.bytes).catch(()=>{});break
            case 'proposal':case 'candidate':await this.#acceptProposal(wire.body,from,wire.kind==='candidate');break
            case 'prevote':case 'precommit':this.#storeVote(wire.kind,wire.bytes,from);break
            case 'commit':{
              const d=inspectH3BlockIdentity(this.#genesis,wire.body.block)
              if(d.index>this.#height){const tip=await this.#ledger.tip();await this.#send(from,{kind:'want',index:tip.index+1n,id:tip.id})}
              else await this.#acceptCommit(wire.body,false)
              break
            }
            case 'tip':{
              const tip=await this.#ledger.tip()
              if(wire.index>tip.index)await this.#send(from,{kind:'want',index:tip.index+1n,id:tip.id})
              else if(wire.index===tip.index)check(wire.id===tip.id,'Conflicting H3 tip advertisement')
              break
            }
            case 'want':{
              const tip=await this.#ledger.tip()
              if(wire.index<=tip.index){
                const record=await this.#ledger.record(wire.index)
                check(inspectH3BlockIdentity(this.#genesis,record.block).previousHash===wire.id,'H3 sync parent mismatch')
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
  /** A freshness signature must be serialized with voting and durable state.
   * A validator that has locked a possible next certificate cannot attest
   * the parent as current, even before seeing that certificate itself. */
  attestCurrentTip<T>(index:bigint,id:string,prove:()=>Promise<T>):Promise<T>{
    return this.#run(async()=>{
      this.#available();check(this.#running&&this.#context.committee.includes(this.#account),'Inactive H3 freshness signer')
      const tip=await this.#ledger.tip(),journal=await this.#journal.state()
      check(tip.index===index&&tip.id===id&&journal.height===index+1n&&journal.parent===id&&!journal.locked&&!journal.valid,'H3 tip not currently attestable')
      return await prove()
    })
  }
  status(){
    return this.#run(async()=>({chainId:this.#genesis.chainId,account:this.#account,tip:await this.#ledger.tip(),round:this.#round,step:this.#step,
      pending:this.#pending.size,active:this.#active,...(this.#genesis.validatorPolicy?{validatorActive:this.#context.committee.includes(this.#account)}:{}),fatal:this.#fatal,received:this.#received,sent:this.#sent,rejected:this.#rejected,
      failedSends:this.#failedSends,nilPrevotes:this.#nilPrevotes,nilPrecommits:this.#nilPrecommits,roundChanges:this.#roundChanges,
      localCommits:this.#localCommits,syncCommits:this.#syncCommits,snapshot:await this.#ledger.snapshot()}))
  }
  close(){
    this.#closed=true;this.#running=false;if(this.#timer)clearInterval(this.#timer)
    return this.#run(async()=>{await this.#journal.close();await this.#ledger.close()})
  }
}
