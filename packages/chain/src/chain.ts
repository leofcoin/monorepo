import { encodeWire, decodeWire } from '@leofcoin/binary'
import { chainNetwork } from './ledger-network.js'
import { decodeResponsePayload } from './helpers/response.js'
import { createDebugger } from '@vandeurenglenn/debug'
import { Codec } from '@leofcoin/codec-format-interface'
import { formatUnits, parseUnits, formatBytes } from '@leofcoin/utils'
import {
  ContractMessage,
  TransactionMessage,
  BlockMessage,
  BWMessage,
  StateMessage,
  PrevoteMessage,
  PrecommitMessage,
  ProposalMessage
} from '@leofcoin/messages'
import {
  signTransaction,
  contractFactoryMessage,
  nativeTokenMessage,
  dexFactoryMessage,
  validatorsMessage,
  nameServiceMessage,
  calculateFee,
  aggregateValidatorFees,
  distributeTransactionFee,
  supportsTransactionFees,
  calculateMonetaryPolicy,
  distributeAmount,
  supportsMonetaryPolicy,
  MAX_BLOCK_TRANSACTION_BYTES,
  MAX_BLOCK_TRANSACTIONS,
  MAX_TRANSACTION_BYTES,
  validateBlockResourceLimits,
  createTransactionHash,
  MONETARY_POLICY_AUTHORITY
} from '@leofcoin/lib'
import VersionControl from './version-control.js'
import ConnectionMonitor from './connection-monitor.js'
import { quorumThreshold } from './consensus/quorum.js'
import { validateChainLink } from './consensus/chain-link.js'
import type { CanonicalTransition } from './consensus/canonical-state-queue.js'
import type { ChainConfig } from './types.js'
import { validateBlockEconomics, validateCanonicalValidatorSet } from './consensus/block-economics.js'
import {
  loadTransactionReferences, resolveTransactionReference, TRANSACTION_REFERENCE_BATCH_SIZE
} from './consensus/transaction-reference.js'
import { signConsensusMessage, verifyConsensusMessage, type ConsensusMessageData } from './consensus/signature.js'
import { DEFAULT_BLOCK_TIME_MS, nextBlockIndex, proposalDelay } from './consensus/cadence.js'
import {
  compareExecutionTransactions,
  enqueueTransaction,
  validateConsecutiveNonces
} from './consensus/transaction-pool.js'
import { isBlockProtocolCompatible } from './consensus/protocol-version.js'
import { resolveLastBlockMessage } from './helpers/last-block.js'
import { appendKnownBlockHints, decodeKnownBlockHints } from './helpers/known-blocks.js'
import { assertHashFormatState } from './helpers/hash-format-state.js'
import { publishObserverEvent } from './observer-events.js'
import { publishPeerAnnouncement } from './peer-publication.js'
import { PQ_FINALITY_SCHEMA, type PqFinalityCertificate } from './consensus/pq-finality-certificate.js'
import { reservePqVote, readPqVoteReservation, reservePqOutgoing, readPqOutgoing, type PqVoteCoordinate } from './consensus/pq-vote-journal.js'
import { PqPhaseBook,PQ_NIL,MAX_PQ_FUTURE_ROUNDS,canonicalPqVoteValue,type PqStep,type PqVoteKind } from './consensus/pq-phase.js'
import { PqRoundJournal, PQ_PREVOTE_SCHEMA, PQ_ROUND_PROPOSAL_SCHEMA, decodePqRoundProposal, encodePqRoundProposal, permitsPqPrevote, signPqRoundProposal, verifyPqPrevoteProof, type PqPrevoteProof,type PqRoundScope,type PqRoundProposal } from './consensus/pq-round-lock.js'
import type Storage from '@leofcoin/storage'
import { createChainIdentity, findChainPresence, assertChainId } from '@leofcoin/lib/chain-identity'
import type { Address, BlockInMemory, ChainPeer, PeerProtocols } from './types.js'
import type { TransactionExecution } from '@leofcoin/workers/machine-worker'
import { PQ_NETWORK } from '@leofcoin/lib/pq'
import { reserveChain } from './pq-runtime.js'
import { verifyIdentityDigest } from '@leofcoin/lib/identity-signature'

const debug = createDebugger('leofcoin/chain')
type TransactionInput = ConstructorParameters<typeof TransactionMessage>[0] & { encoded?: Uint8Array }
type SignedTransactionInput = TransactionMessage | (TransactionMessage['decoded'] & { hash?: string })

// check if browser or local
export default class Chain extends VersionControl {
  #state: unknown

  #slotTime = 10000
  #blockTime = DEFAULT_BLOCK_TIME_MS
  /** Wall-clock time of the last local proposal attempt. */
  #lastProposalAt = 0
  #epochLength = 60 // Approximately one minute at the one-second target cadence.
  id?: string
  utils = {}
  /** {Address[]} */
  #validators = []

  /** {Boolean} */
  #runningEpoch = false
  #pendingTransactionsRevision = 0

  /** Block height at which current epoch started (for block-based epoch timing) */
  #currentEpochStartHeight: number = 0

  /** {Object} Block cache by index for conflict detection: {index: {hash, ...block}} */
  #blocks: Record<number, any> = {}

  #participants = []
  #participating = false
  #jail: Set<string> = new Set()
  #jailReleaseTimers: Map<string, ReturnType<typeof setTimeout>> = new Map()

  #peerConnectionRetries = new Map()
  #maxPeerRetries = 5
  #peerRetryDelay = 5000
  /** {Map} Peer reputation tracking: {peerId: {score, failures}} */
  #peerReputations: Map<string, { score: number; failures: string[] }> = new Map()
  #minPeerScore = -10
  #maxPeerFailures = 100

  // ── Tendermint consensus state ──────────────────────────────────────────────
  /** Current consensus round (increments when proposer is unresponsive) */
  #consensusRound: number = 0
  /** Locally proposed block awaiting quorum; prevents duplicate proposals at one height. */
  #proposalInFlight: { hash: string; index: number; round: number } | null = null
  /** Timer that advances #consensusRound when the proposer doesn't propose in time */
  #roundTimer: ReturnType<typeof setTimeout> | null = null
  /** prevotes collected per `height:round:blockHash` key */
  #prevotes: Map<string, Map<string,string>> = new Map()
  /** precommits collected per `height:round:blockHash` key */
  #precommits: Map<string, Map<string,string>> = new Map()
  #verifiedPqProposal?: {index:number;round:number;hash:string;proof:PqPrevoteProof|null}
  #pqLockJournal?: {index:number;scope:PqRoundScope;journal:PqRoundJournal}
  #futurePqProposals=new Map<string,Uint8Array>()
  #pqPhaseBook?:PqPhaseBook
  #pqPhaseTimers=new Map<string,ReturnType<typeof setTimeout>>()
  #pqDecisionTail:Promise<unknown>=Promise.resolve()
  #pqOutgoing=new Map<string,{index:number;round:number;topic:string;bytes:Uint8Array}>()
  #pqGossipTimer?:ReturnType<typeof setInterval>
  #pqGossipBusy=false
  #pqReplayed=new Set<string>()
  #pqSeenVotes=new Map<string,{hash:string;signature:string}>()
  #pqSeenProposal?:{index:number;round:number;bytes:Uint8Array}
  /** Index of the last block that reached 2f+1 precommits */
  #committedHeight: number = -1
  /** Heights currently applying to local state; prevents duplicate concurrent commits. */
  #committingHeights: Set<number> = new Set()
  /** Prevents casting duplicate prevote/precommit per height:round */
  #castedVotes: Set<string> = new Set()
  // ────────────────────────────────────────────────────────────────────────────

  #connectionMonitor!: ConnectionMonitor
  #acceptingChainTraffic = false
  #peerHandshakes = new Map<string, { peer: unknown; promise: Promise<void> }>()
  readyResolve!: (value: boolean | PromiseLike<boolean>) => void
  readyReject!: (reason: unknown) => void
  ready = new Promise<boolean>((resolve, reject) => {
    this.readyResolve = resolve
    this.readyReject = reject
  })

  constructor(config?: ChainConfig) {
    reserveChain(config?.network, config?.genesis, config?.networkVersion)
    super(config)
    this.#init().catch((error) => this.readyReject(error))
  }

  get nativeToken() {
    return this.chainAddresses.nativeToken
  }

  /** Immutable bundled genesis identity, independent of the current chain tip. */
  getChainIdentity() {
    return createChainIdentity(this.genesis ? PQ_NETWORK : chainNetwork(), this.chainAddresses)
  }

  async findChain(chainId: string) {
    assertChainId(chainId)
    const local = await this.getChainIdentity()
    if (local.chainId === chainId) return {
      chainId, status: 'found', foundViaLocalNode: true,
      checkedPeers: 0, respondedPeers: 0, unavailablePeers: 0, matchingPeers: [],
      scope: 'local node; not proof of a globally available or finalized chain'
    }
    const peers = Object.entries(globalThis.peernet?.connections || {})
      .filter(([, peer]: [string, any]) => peer.connected && typeof peer.request === 'function')
    return {
      ...await findChainPresence(chainId, peers.map(([id]) => id), async (id) => {
        const peer = peers.find(([peerId]) => peerId === id)?.[1]
        if (!peer) throw new Error(`Peer unavailable: ${id}`)
        return this.#makeRequest(peer, 'chainIdentity')
      }),
      foundViaLocalNode: false
    }
  }

  get validators() {
    return [...this.#validators]
  }

  async hasTransactionToHandle() {
    return this.pendingTransactions.size > 0
  }

  #sleep(ms: number) {
    return new Promise((resolve) => setTimeout(resolve, ms))
  }
  async #recordPeerFailure(peerId: string, reason: string) {
    if (!this.#peerReputations.has(peerId)) {
      this.#peerReputations.set(peerId, { score: 0, failures: [] })
    }
    const rep = this.#peerReputations.get(peerId)!
    rep.score -= 1
    rep.failures.push(`${Date.now()}: ${reason}`)

    if (rep.failures.length > this.#maxPeerFailures) {
      rep.failures.shift()
    }

    if (rep.score < this.#minPeerScore) {
      console.warn(`[peer-ban] Disconnecting peer ${peerId} after ${rep.failures.length} failures`)
      try {
        const peer = globalThis.peernet.connections[peerId]
        if (peer) peer.destroy()
      } catch (e) {
        console.warn(`[peer-ban] Failed to disconnect peer ${peerId}:`, e)
      }
    }
  }

  #isJailed(address?: string): boolean {
    return typeof address === 'string' && this.#jail.has(address)
  }

  #pqVoteJournal(): Storage {
    const store=(globalThis.peernet as unknown as {pqVoteJournal?:Storage})?.pqVoteJournal
    if (!store?.supportsDurableReservations) throw new Error('PQ validator signing requires native durable reservations')
    return store
  }

  protected async pqRoundContext(index:number) {
    if(!this.genesis||!Number.isSafeInteger(index)||index<0)throw Error('PQ round requires a canonical height')
    const committee=await this.#getConsensusValidators(index)
    if(!committee.includes(globalThis.peernet.selectedAccount))throw Error('Local PQ signer is not eligible at this height')
    const scope:PqRoundScope={chainId:this.genesis.chainId,validatorsAddress:this.chainAddresses.validators,index:String(index),committee}
    if(this.#pqLockJournal?.index===index){
      if(JSON.stringify(this.#pqLockJournal.scope)!==JSON.stringify(scope))throw Error('PQ committee changed within a height')
      return this.#pqLockJournal
    }
    const journal=new PqRoundJournal(this.#pqVoteJournal(),scope,globalThis.peernet.selectedAccount)
    return this.#pqLockJournal={index,scope,journal}
  }

  #pqDecision<T>(task:()=>Promise<T>):Promise<T>{const run=this.#pqDecisionTail.then(task);this.#pqDecisionTail=run.catch(()=>{});return run}

  #pqVoteWindow(index:number,round:number){return Number.isSafeInteger(index)&&index>=0&&Number.isSafeInteger(round)&&round>=Math.max(0,this.#consensusRound-2)&&round<=this.#consensusRound+MAX_PQ_FUTURE_ROUNDS}
  #pqSeenVote(type:PqVoteKind,index:number,round:number,from:string){return this.#pqSeenVotes.get(`${index}:${round}:${type}:${from}`)}
  #recordPqVote(type:PqVoteKind,index:number,round:number,from:string,hash:string,signature:string){
    const key=`${index}:${round}:${type}:${from}`,previous=this.#pqSeenVotes.get(key)
    if(previous)return previous.hash===hash&&previous.signature===signature?'duplicate':'conflict'
    this.#pqSeenVotes.set(key,{hash,signature});return 'new'
  }

  #pqSlot(index:number,round:number,type:PqVoteCoordinate['type']) {
    if(!this.genesis)throw Error('Missing PQ genesis')
    return {chainId:this.genesis.chainId,validator:globalThis.peernet.selectedAccount,type,index:BigInt(index),round:BigInt(round)}
  }

  protected async pqPhaseAt(index:number) {
    const {scope,journal}=await this.pqRoundContext(index)
    if(this.#pqPhaseBook?.height===index)return this.#pqPhaseBook
    const snapshot=await journal.snapshot(),round=Number(snapshot.round),store=this.#pqVoteJournal()
    const precommit=await readPqVoteReservation(store,this.#pqSlot(index,round,'precommit'))
    const prevote=await readPqVoteReservation(store,this.#pqSlot(index,round,'prevote'))
    if(this.#pqPhaseBook?.height===index)return this.#pqPhaseBook
    const phase=new PqPhaseBook(index,scope.committee,round,precommit?'precommit':prevote?'prevote':'propose')
    this.#pqPhaseBook=phase;this.#consensusRound=round
    return phase
  }

  protected resetPqPhase(index:number) {
    if(this.#pqPhaseBook&&this.#pqPhaseBook.height>index)return
    this.#pqPhaseBook=undefined
    for(const timer of this.#pqPhaseTimers.values())clearTimeout(timer)
    this.#pqPhaseTimers.clear()
    if(this.#pqGossipTimer)clearInterval(this.#pqGossipTimer)
    this.#pqGossipTimer=undefined;this.#pqOutgoing.clear();this.#pqReplayed.clear();this.#pqSeenVotes.clear();this.#pqSeenProposal=undefined
  }

  #cachePqOutgoing(index:number,round:number,type:PqVoteCoordinate['type'],bytes:Uint8Array){
    const topic=type==='proposal'?'consensus:propose':`consensus:${type}`
    this.#pqOutgoing.set(`${index}:${round}:${type}`,{index,round,topic,bytes:Uint8Array.from(bytes)})
    for(const [k,v] of this.#pqOutgoing)if(v.index!==index||v.round<this.#consensusRound-2)this.#pqOutgoing.delete(k)
    const send=(entry:{topic:string;bytes:Uint8Array})=>publishPeerAnnouncement(()=>globalThis.peernet.publish(entry.topic,entry.bytes),e=>debug(`PQ gossip failed: ${String((e as Error)?.message??e)}`))
    send({topic,bytes})
    if(!this.#pqGossipTimer){
      this.#pqGossipTimer=setInterval(()=>{
        if(this.#pqGossipBusy)return
        this.#pqGossipBusy=true
        void (async()=>{
          const tip=await this.canonicalTip(),height=Number(tip.index)+1
          for(const [k,v] of this.#pqOutgoing){if(v.index!==height||v.round<this.#consensusRound-2){this.#pqOutgoing.delete(k);continue}send(v)}
        })().catch(e=>debug(`PQ gossip timer failed: ${String((e as Error)?.message??e)}`)).finally(()=>{this.#pqGossipBusy=false})
      },1000)
      this.#pqGossipTimer.unref?.()
    }
  }

  #pqProposalArchiveKey(index:number,round:number,hash:string){
    return `pq-proposal-wire:${this.genesis!.chainId}:${index}:${round}:${hash}`
  }

  async #archivePqProposal(scope:PqRoundScope,p:PqRoundProposal,bytes:Uint8Array){
    const store=this.#pqVoteJournal(),key=this.#pqProposalArchiveKey(Number(p.index),Number(p.round),p.blockHash)
    // An already validated canonical envelope may carry a different valid
    // subset of prevotes. Preserve the first authenticated exact decision.
    if(await store.has(key)){
      const old=await decodePqRoundProposal(scope,await store.get(key))
      if(old.from!==p.from||old.blockHash!==p.blockHash||old.round!==p.round||old.validRound!==p.validRound)throw Error('Conflicting archived PQ proposal')
      return
    }
    await store.reserveUnique(key,bytes)
  }

  async #restorePqProposalBody(hash:string){
    const store=this.#pqVoteJournal(),block=new BlockMessage(await store.get(`pq-proposal-body:${hash}`))
    if(await block.hash()!==hash)throw Error('Corrupt archived PQ proposal')
    for(const ref of block.decoded.transactions){
      const tx=await resolveTransactionReference(ref,await store.get(`pq-proposal-tx:${ref}`))
      await this.validateTransactionSignature(tx)
      await globalThis.peernet.put(ref,tx.encoded,'transaction')
    }
    await globalThis.peernet.put(hash,block.encoded,'block')
    return block
  }

  /** Resume only the identical fsynced decision at the current canonical
   * coordinate. Signed bytes, when present, are never regenerated. */
  async #recoverPqReservation(vote:PqVoteCoordinate):Promise<Uint8Array|undefined>{
    return this.#pqDecision(async()=>{
      const index=Number(vote.index),round=Number(vote.round),store=this.#pqVoteJournal()
      if(Number((await this.canonicalTip()).index)+1!==index||this.#consensusRound!==round)return
      const {scope,journal}=await this.pqRoundContext(index)
      if(vote.validator!==globalThis.peernet.selectedAccount||this.#isJailed(vote.validator))return
      const existing=await readPqOutgoing(store,this.#pqSlot(index,round,vote.type))
      if(!existing.vote||existing.vote.blockHash!==vote.blockHash||existing.vote.validRound!==vote.validRound)throw Error('PQ recovery decision changed')
      if(existing.bytes)return existing.bytes
      const snapshot=await journal.snapshot()
      if(snapshot.round!==String(round))return
      let bytes:Uint8Array
      if(vote.type==='proposal'){
        const proof=vote.validRound==null?null:await journal.proofAt(vote.validRound,vote.blockHash)
        const block=await this.#restorePqProposalBody(vote.blockHash)
        await this.verifyAndRememberPqProposal(block,vote.blockHash,index,round,vote.validator,proof)
        if(Number((await this.canonicalTip()).index)+1!==index||this.#consensusRound!==round)return
        const unsigned={schema:PQ_ROUND_PROPOSAL_SCHEMA,network:PQ_NETWORK,chainId:scope.chainId,index:String(index),round:String(round),blockHash:vote.blockHash,from:vote.validator,validRound:vote.validRound??null,proof} as const
        bytes=encodePqRoundProposal(await signPqRoundProposal(scope,unsigned,globalThis.peernet.identity))
        await decodePqRoundProposal(scope,bytes)
      }else{
        if(vote.blockHash!==PQ_NIL){
          const key=this.#pqProposalArchiveKey(index,round,vote.blockHash)
          const local=await readPqOutgoing(store,this.#pqSlot(index,round,'proposal'))
          const archived=await store.has(key)?await store.get(key):local.bytes
          const p=await decodePqRoundProposal(scope,archived)
          if(p.blockHash!==vote.blockHash||p.round!==String(round))throw Error('PQ recovery proposal mismatch')
          const block=await this.#restorePqProposalBody(vote.blockHash)
          await this.verifyAndRememberPqProposal(block,vote.blockHash,index,round,p.from,p.proof)
        }
        const unsigned={blockHash:vote.blockHash,index:vote.index,round:vote.round,from:vote.validator}
        const signature=await this.#signConsensusMessage(vote.type,unsigned)
        const Message=vote.type==='prevote'?PrevoteMessage:PrecommitMessage
        bytes=new Message({...unsigned,signature}).encoded
      }
      await reservePqOutgoing(store,vote,bytes)
      if(Number((await this.canonicalTip()).index)+1!==index||this.#consensusRound!==round)return
      return bytes
    })
  }

  protected async replayPqOutgoing(index:number,round:number) {
    const {scope}=await this.pqRoundContext(index),store=this.#pqVoteJournal()
    const key=`${index}:${round}`;if(this.#pqReplayed.has(key))return
    this.#pqReplayed.add(key)
    for(const type of ['proposal','prevote','precommit'] as const){
      const {vote,bytes:stored}=await readPqOutgoing(store,this.#pqSlot(index,round,type))
      if(!vote)continue
      const bytes=stored??await this.#recoverPqReservation(vote)
      if(!bytes)continue
      if(type==='proposal'){
        const p=await decodePqRoundProposal(scope,bytes)
        if(p.blockHash!==vote.blockHash||p.from!==vote.validator||p.round!==String(vote.round)||p.validRound!==(vote.validRound??null))throw Error('Corrupt persisted PQ proposal')
        // Rehydrate the immutable validated body archive for peers fetching it.
        const archived=new BlockMessage(await store.get(`pq-proposal-body:${p.blockHash}`))
        if(await archived.hash()!==p.blockHash)throw Error('Corrupt archived signed PQ proposal')
        for(const hash of archived.decoded.transactions){const tx=await resolveTransactionReference(hash,await store.get(`pq-proposal-tx:${hash}`));await this.validateTransactionSignature(tx);await globalThis.peernet.put(hash,tx.encoded,'transaction')}
        await globalThis.peernet.put(p.blockHash,archived.encoded,'block')
        if(Number((await this.canonicalTip()).index)+1!==index||this.#consensusRound!==round)return
        await this.#archivePqProposal(scope,p,bytes)
        this.#proposalInFlight={hash:p.blockHash,index,round}
        this.#cachePqOutgoing(index,round,type,bytes)
        void this.handlePqRoundProposal(bytes).catch(e=>debug(`Recovered PQ proposal: ${String((e as Error)?.message??e)}`))
      }else{
        const Message=type==='prevote'?PrevoteMessage:PrecommitMessage,m=new Message(bytes),v=m.decoded
        if(v.from!==vote.validator||v.index!==vote.index||v.round!==vote.round||v.blockHash!==vote.blockHash||!bytes.every((x,i)=>x===m.encoded[i])||bytes.length!==m.encoded.length||!await this.#verifyConsensusMessage(type,v))throw Error('Corrupt persisted PQ vote')
        if(Number((await this.canonicalTip()).index)+1!==index||this.#consensusRound!==round)return
        this.#cachePqOutgoing(index,round,type,bytes)
        if(type==='prevote')void this.#handlePrevote(bytes);else void this.#handlePrecommit(bytes)
      }
    }
  }

  protected async armPqPhaseTimers(index:number,round:number) {
    const book=await this.pqPhaseAt(index)
    if(book.round!==round||this.#consensusRound!==round)return
    for(const [key,timer] of this.#pqPhaseTimers){const [h,r,p]=key.split(':');if(Number(h)!==index||Number(r)!==round||!book.shouldArm(p as PqStep,round)){clearTimeout(timer);this.#pqPhaseTimers.delete(key)}}
    for(const phase of ['propose','prevote','precommit'] as const){
      const key=`${index}:${round}:${phase}`;if(!book.shouldArm(phase,round)||this.#pqPhaseTimers.has(key))continue
      // Increasing phase timeout, with explicit bounded private resource policy.
      const timer=setTimeout(()=>{
        this.#pqPhaseTimers.delete(key)
        void (async()=>{
          if(Number((await this.canonicalTip()).index)+1!==index||this.#pqPhaseBook!==book||book.round!==round)return
          const action=book.timeout(phase,round);if(!action)return
          if(action.type==='advance')await this.advancePqRound(index,action.round)
          else await this.castPqPhaseVote(action.type,action.value,index,round)
        })().catch(e=>debug(`PQ phase timeout failed: ${String((e as Error)?.message??e)}`))
      },Math.min(60000,this.#slotTime+250*round));this.#pqPhaseTimers.set(key,timer)
    }
  }

  protected async advancePqRound(index:number,round:number) {
    const advanced=await this.#pqDecision(async()=>{
      if(Number((await this.canonicalTip()).index)+1!==index)return false
      const book=await this.pqPhaseAt(index);if(round<=book.round)return false
      const {journal}=await this.pqRoundContext(index);await journal.enter(String(round))
      if(Number((await this.canonicalTip()).index)+1!==index)return false
      book.enter(round);this.#consensusRound=round;this.#proposalInFlight=null
      for(const key of this.#pqSeenVotes.keys()){const [h,r]=key.split(':');if(Number(h)!==index||Number(r)<round-2)this.#pqSeenVotes.delete(key)}
      for(const votes of [this.#prevotes,this.#precommits])for(const key of votes.keys()){const [h,r]=key.split(':');if(Number(h)!==index||Number(r)<round-2)votes.delete(key)}
      for(const timer of this.#pqPhaseTimers.values())clearTimeout(timer);this.#pqPhaseTimers.clear()
      return true
    })
    if(!advanced)return
    await this.armPqPhaseTimers(index,round)
    void this.#runEpoch().catch(e=>debug(`PQ round entry failed: ${String((e as Error)?.message??e)}`))
  }

  protected async observePqPhaseVote(type:PqVoteKind,index:number,round:number,value:string,validator:string) {
    const book=await this.pqPhaseAt(index);book.observeVerifiedVote(type,round,value,validator)
    const higher=book.higherRound();if(higher!==undefined)await this.advancePqRound(index,higher)
    await this.armPqPhaseTimers(index,book.round)
  }

  protected async castPqPhaseVote(type:PqVoteKind,hash:string,index:number,round:number,proof?:PqPrevoteProof) {
    const payload=await this.#pqDecision(async()=>{
      if(Number((await this.canonicalTip()).index)+1!==index)return undefined
      const book=await this.pqPhaseAt(index);if(!book.canSign(type,round)||this.#consensusRound!==round)return undefined
      const from=globalThis.peernet.selectedAccount,{journal}=await this.pqRoundContext(index)
      if(this.#isJailed(from))return undefined
      await journal.enter(String(round))
      if(type==='precommit'&&hash!==PQ_NIL){if(!proof||proof.blockHash!==hash||proof.round!==String(round))throw Error('PQ non-nil precommit requires verified current-round prevotes');await journal.lockForPrecommit(proof,hash)}
      const unsigned={blockHash:hash,index:BigInt(index),round:BigInt(round),from}
      const signed={...unsigned,signature:await this.#signConsensusMessage(type,unsigned)}
      const Message=type==='prevote'?PrevoteMessage:PrecommitMessage,bytes=new Message(signed).encoded
      await reservePqOutgoing(this.#pqVoteJournal(),{...this.#pqSlot(index,round,type),blockHash:hash},bytes)
      if(this.#pqPhaseBook!==book||book.round!==round||Number((await this.canonicalTip()).index)+1!==index)return undefined
      book.recordOwnVote(type,round);this.#castedVotes.add(`${type}:${index}:${round}`)
      this.#cachePqOutgoing(index,round,type,bytes);return bytes
    })
    if(!payload)return
    if(type==='prevote')await this.#handlePrevote(payload);else await this.#handlePrecommit(payload)
    if(Number((await this.canonicalTip()).index)+1===index)await this.armPqPhaseTimers(index,round)
  }

  protected async evaluatePqPrevotes(index:number,round:number) {
    const book=await this.pqPhaseAt(index);if(book.round!==round)return
    const {scope,journal}=await this.pqRoundContext(index),proposal=this.#verifiedPqProposal
    let proof:PqPrevoteProof|undefined
    if(proposal?.index===index&&proposal.round===round){
      const exact=this.#prevotes.get(`${index}:${round}:${proposal.hash}`)
      if(exact&&exact.size>=book.quorum){
        const prevotes=[...exact].sort(([a],[b])=>a<b?-1:a>b?1:0).slice(0,book.quorum).map(([validator,signature])=>({validator,signature}))
        proof={schema:PQ_PREVOTE_SCHEMA,network:PQ_NETWORK,chainId:scope.chainId,index:String(index),round:String(round),blockHash:proposal.hash,prevotes}
        await journal.rememberValid(proof,proposal.hash)
      }
    }
    if(proof&&book.count('prevote',round,PQ_NIL)>=book.quorum)throw Error('Conflicting PQ prevote quorums')
    if(book.step==='prevote'){
      if(proof)await this.castPqPhaseVote('precommit',proof.blockHash,index,round,proof)
      else if(book.count('prevote',round,PQ_NIL)>=book.quorum)await this.castPqPhaseVote('precommit',PQ_NIL,index,round)
    }
    if(Number((await this.canonicalTip()).index)+1===index)await this.armPqPhaseTimers(index,round)
  }

  protected async preparePqRound(index:number) {
    const {scope,journal}=await this.pqRoundContext(index),book=await this.pqPhaseAt(index)
    const state=await journal.enter(String(book.round));this.#consensusRound=book.round
    await this.replayPqOutgoing(index,book.round)
    await this.armPqPhaseTimers(index,book.round)
    for(const key of this.#futurePqProposals.keys())if(Number(key.split(':')[0])<index||Number(key.split(':')[0])===index&&Number(key.split(':')[1])<book.round)this.#futurePqProposals.delete(key)
    const key=`${index}:${book.round}`,queued=this.#futurePqProposals.get(key)
    if(queued){this.#futurePqProposals.delete(key);await this.handlePqRoundProposal(queued)}
    return {scope,journal,state}
  }

  protected async handlePqRoundProposal(payload:unknown) {
    if(!this.genesis)return
    const index=Number((await this.canonicalTip()).index)+1
    const voters=await this.#getConsensusValidators(index)
    if(!voters.includes(globalThis.peernet.selectedAccount))return
    const {scope,journal}=await this.pqRoundContext(index)
    const book=await this.pqPhaseAt(index)
    this.#consensusRound=book.round
    const seen=this.#pqSeenProposal
    if(seen?.index===index&&seen.round===book.round&&book.step!=='propose'&&payload instanceof Uint8Array&&payload.length===seen.bytes.length&&payload.every((b,i)=>b===seen.bytes[i]))return
    const p=await decodePqRoundProposal(scope,payload),round=Number(p.round)
    if(round<this.#consensusRound)return
    if(round>this.#consensusRound){
      // A single signed proposal cannot advance local round state. Buffer a
      // bounded near-future proposal until local round progression reaches it.
      if(round<=this.#consensusRound+16&&this.#futurePqProposals.size<32){const key=`${index}:${round}`;if(!this.#futurePqProposals.has(key))this.#futurePqProposals.set(key,Uint8Array.from(payload as Uint8Array))}
      if(!this.#roundTimer)this.#armRoundTimer(index,this.#consensusRound)
      return
    }
    await journal.enter(p.round)
    const bytes=await globalThis.peernet.get(p.blockHash,'block'),block=new BlockMessage(bytes)
    await this.verifyAndRememberPqProposal(block,p.blockHash,index,round,p.from,p.proof)
    await this.#archivePqProposal(scope,p,payload as Uint8Array)
    this.#pqSeenProposal={index,round,bytes:Uint8Array.from(payload as Uint8Array)}
    if(p.proof)await journal.rememberValid(p.proof,p.blockHash)
    if(!this.#roundTimer)this.#armRoundTimer(index,round)
    if(this.#isJailed(globalThis.peernet.selectedAccount))return
    const state=await journal.snapshot()
    const permit=await permitsPqPrevote(scope,state,{round:p.round,blockHash:p.blockHash,validRound:p.validRound,proof:p.proof??undefined})
    await this.castPqPhaseVote('prevote',permit?p.blockHash:PQ_NIL,index,round)
    if(Number((await this.canonicalTip()).index)+1===index)await this.evaluatePqPrevotes(index,round)
  }

  protected async publishPqRoundProposal(block:BlockMessage,hash:string,index:number,round:number,proof:PqPrevoteProof|null) {
    if(!this.genesis)throw Error('PQ proposal requires PQ genesis')
    const from=globalThis.peernet.selectedAccount,{scope,journal}=await this.pqRoundContext(index)
    await journal.enter(String(round))
    await this.verifyAndRememberPqProposal(block,hash,index,round,from,proof)
    if(proof)await journal.rememberValid(proof,hash)
    const unsigned={schema:PQ_ROUND_PROPOSAL_SCHEMA,network:PQ_NETWORK,chainId:scope.chainId,index:String(index),round:String(round),blockHash:hash,from,validRound:proof?.round??null,proof} as const
    this.#requireVerifiedPqProposal(BigInt(index),BigInt(round),hash)
    await reservePqVote(this.#pqVoteJournal(),{chainId:scope.chainId,validator:from,type:'proposal',index:BigInt(index),round:BigInt(round),blockHash:hash,validRound:unsigned.validRound})
    const p=await signPqRoundProposal(scope,unsigned,globalThis.peernet.identity)
    this.#requireVerifiedPqProposal(BigInt(index),BigInt(round),hash)
    await globalThis.peernet.put(hash,block.encoded,'block')
    this.#proposalInFlight={hash,index,round}
    const payload=encodePqRoundProposal(p)
    await reservePqOutgoing(this.#pqVoteJournal(),{...this.#pqSlot(index,round,'proposal'),blockHash:hash,validRound:unsigned.validRound},payload)
    await this.#archivePqProposal(scope,p,payload)
    this.#cachePqOutgoing(index,round,'proposal',payload)
    if(!this.#roundTimer)this.#armRoundTimer(index,round)
    const state=await journal.snapshot()
    const permit=await permitsPqPrevote(scope,state,{round:String(round),blockHash:hash,validRound:unsigned.validRound,proof:proof??undefined})
    await this.castPqPhaseVote('prevote',permit?hash:PQ_NIL,index,round)
    return true
  }

  protected async maybeReproposePq(index:number) {
    const {journal}=await this.pqRoundContext(index),s=await journal.snapshot(),proof=s.valid
    if(!proof)return false
    if(Number(proof.round)>=this.#consensusRound){this.#proposalInFlight={hash:proof.blockHash,index,round:this.#consensusRound};if(!this.#roundTimer)this.#armRoundTimer(index,this.#consensusRound);return true}
    // Prior quorum evidence refers to exactly the immutable, locally stored
    // block and transaction bytes. Never manufacture a replacement body.
    const archived=await this.#pqVoteJournal().get(`pq-proposal-body:${proof.blockHash}`),block=new BlockMessage(archived)
    if(await block.hash()!==proof.blockHash)throw Error('Corrupt archived PQ proposal body')
    for(const hash of block.decoded.transactions){
      const tx=await resolveTransactionReference(hash,await this.#pqVoteJournal().get(`pq-proposal-tx:${hash}`))
      await this.validateTransactionSignature(tx)
      await globalThis.peernet.put(hash,tx.encoded,'transaction')
    }
    return this.publishPqRoundProposal(block,proof.blockHash,index,this.#consensusRound,proof)
  }

  /** A PQ signing decision must refer to the exact locally validated proposal,
   * not merely to a set of remote prevotes. Full certified cross-round
   * lock/reproposal semantics are a separate required launch gate. */
  #requireVerifiedPqProposal(index:bigint,round:bigint,hash:string) {
    const proposal=this.#verifiedPqProposal
    if (!proposal||BigInt(proposal.index)!==index||BigInt(proposal.round)!==round||proposal.hash!==hash||BigInt(this.#consensusRound)!==round)
      throw new Error('PQ vote requires its locally verified proposal in the current round')
  }

  protected async verifyAndRememberPqProposal(block:BlockMessage,hash:string,index:number,round:number,proposer:string,proof:PqPrevoteProof|null=null) {
    if (!this.genesis) return
    if (!Number.isSafeInteger(index)||index<0||!Number.isSafeInteger(round)||round<0) throw new Error('Invalid PQ proposal coordinates')
    await this.withCanonicalState(async()=>{
      const previous=this.#verifiedPqProposal
      if (round<this.#consensusRound||previous?.index===index&&previous.round===round&&(previous.hash!==hash||previous.proof?.round!==proof?.round)) throw new Error('Stale or conflicting PQ proposal')
      if (validateChainLink(await this.canonicalTip(),{index,hash,previousHash:String(block.decoded.previousHash)})!=='append') throw new Error('PQ proposal does not extend the canonical tip')
      if (await block.hash()!==hash||Number(block.decoded.index)!==index) throw new Error('PQ proposal block bytes mismatch')
      const voters=await this.#getConsensusValidators(index)
      if (!voters.length||voters[Number((BigInt(index)+BigInt(round))%BigInt(voters.length))]!==proposer) throw new Error('Invalid PQ round proposer')
      const scope:PqRoundScope={chainId:this.genesis!.chainId,validatorsAddress:this.chainAddresses.validators,index:String(index),committee:voters}
      if(proof){if(proof.blockHash!==hash||Number(proof.round)>=round||!await verifyPqPrevoteProof(scope,proof))throw Error('Invalid certified PQ re-proposal')}
      else if(block.decoded.producer!==proposer)throw Error('Fresh PQ proposal producer mismatch')
      await this.#validateBlockValidators(block)
      const transactions=await this.#resolveBlockTransactions(block)
      if (round<this.#consensusRound) throw new Error('PQ round advanced during proposal validation')
      // Durable private body archive enables exact certified re-proposal even
      // after the initial proposer fails. Only validated content is retained.
      const journal=this.#pqVoteJournal()
      await journal.reserveUnique(`pq-proposal-body:${hash}`,block.encoded)
      for(const tx of transactions)await journal.reserveUnique(`pq-proposal-tx:${await tx.hash()}`,tx.encoded)
      if(round<this.#consensusRound)throw Error('PQ round advanced while archiving proposal')
      this.#verifiedPqProposal={index,round,hash,proof}
    })
  }

  async #signConsensusMessage(type: 'proposal' | 'prevote' | 'precommit', message: ConsensusMessageData): Promise<string> {
    const identity = globalThis.peernet?.identity
    if (this.genesis) {
      if (typeof message.from!=='string'||message.from!==globalThis.peernet.selectedAccount||typeof message.blockHash!=='string'||
        typeof message.index!=='bigint'||typeof message.round!=='bigint'||message.index!==BigInt((await this.canonicalTip()).index)+1n||
        !(await this.#getConsensusValidators(Number(message.index))).includes(message.from)) throw new Error('PQ vote must target the next canonical height from its eligible signer')
      if(type==='proposal')throw Error('Use proof-carrying PQ proposal envelope')
      if(!canonicalPqVoteValue(message.blockHash))throw Error('Invalid PQ vote value')
      const {scope,journal}=await this.pqRoundContext(Number(message.index)),state=await journal.snapshot(),p=this.#verifiedPqProposal
      if(state.round!==String(message.round)||BigInt(this.#consensusRound)!==message.round)throw Error('PQ vote is outside durable entered round')
      if(message.blockHash!==PQ_NIL){
        this.#requireVerifiedPqProposal(message.index,message.round,message.blockHash)
        if(type==='prevote'&&!await permitsPqPrevote(scope,state,{round:String(message.round),blockHash:message.blockHash,validRound:p?.proof?.round??null,proof:p?.proof??undefined}))throw Error('PQ prevote is forbidden by durable lock')
        if(type==='precommit'&&(state.locked?.round!==String(message.round)||state.locked.blockHash!==message.blockHash))throw Error('PQ precommit requires a matching durable current-round lock')
      }
      await reservePqVote(this.#pqVoteJournal(),{chainId:this.genesis.chainId,validator:message.from,type,index:message.index,round:message.round,blockHash:message.blockHash})
      if (message.index!==BigInt((await this.canonicalTip()).index)+1n) throw new Error('PQ vote height changed while reserving')
      if(message.blockHash!==PQ_NIL)this.#requireVerifiedPqProposal(message.index,message.round,message.blockHash)
      if(BigInt(this.#consensusRound)!==message.round)throw Error('PQ vote round changed while reserving')
    }
    return signConsensusMessage(this.chainAddresses.validators, type, message, identity)
  }

  async #verifyConsensusMessage(
    type: 'proposal' | 'prevote' | 'precommit',
    message: { blockHash: unknown; index: unknown; round: unknown; from: unknown; signature?: unknown }
  ): Promise<boolean> {
    return verifyConsensusMessage(this.chainAddresses.validators, type, message,
      this.genesis ? PQ_NETWORK : chainNetwork('leofcoin'), this.genesis?.chainId)
  }

  async #getConsensusValidators(nextBlockIndex?: number): Promise<string[]> {
    const localBlock = await this.lastBlock
    const localIndex = localBlock?.index !== undefined ? Number(localBlock.index) : -1
    if (this.genesis) {
      const tip=await this.canonicalTip()
      if (Number(tip.index)!==localIndex || tip.hash!==localBlock?.hash || (nextBlockIndex!==undefined && (!Number.isSafeInteger(nextBlockIndex)||nextBlockIndex!==localIndex+1))) return []
    }

    if (
      Array.isArray(localBlock?.validators) &&
      localBlock.validators.length > 0 &&
      (nextBlockIndex === undefined || nextBlockIndex === localIndex + 1)
    ) {
      return [
        ...new Set(
          localBlock.validators
            .map((validator: { address: string }) => validator.address)
            .filter((address: string) => Boolean(address))
        )
      ].sort()
    }

    const validators = (await this.staticCall(this.chainAddresses.validators, 'validators')) as string[]
    return [...new Set(validators)].sort()
  }

  async #validateBlockValidators(blockMessage: BlockMessage): Promise<void> {
    const validators = blockMessage.decoded.validators || []

    if (!Array.isArray(validators) || validators.length === 0) {
      throw new Error(`Block ${blockMessage.decoded.index} does not include validators`)
    }

    // Validate protocol version compatibility
    if (!blockMessage.decoded.protocolVersion || typeof blockMessage.decoded.protocolVersion !== 'string') {
      throw new Error(`Block ${blockMessage.decoded.index} does not have a valid protocolVersion field`)
    }

    if (
      !(this.genesis ? blockMessage.decoded.protocolVersion === this.version : isBlockProtocolCompatible(
        blockMessage.decoded.protocolVersion,
        this.version
      ))
    ) {
      throw new Error(
        `Block ${blockMessage.decoded.index} uses incompatible protocol version: ${blockMessage.decoded.protocolVersion} ` +
          `(local: ${this.version}; a fresh testnet genesis is required).`
      )
    }

    // Validate producer field
    if (!blockMessage.decoded.producer || typeof blockMessage.decoded.producer !== 'string') {
      throw new Error(`Block ${blockMessage.decoded.index} does not have a valid producer field`)
    }

    // Validate producerProof field
    if (!blockMessage.decoded.producerProof || typeof blockMessage.decoded.producerProof !== 'string') {
      throw new Error(`Block ${blockMessage.decoded.index} does not have a valid producerProof field`)
    }

    // Verify producer is in validators list
    const producerIsValidator = validators.some((v) => v.address === blockMessage.decoded.producer)
    if (!producerIsValidator) {
      throw new Error(
        `Block ${blockMessage.decoded.index} producer ${blockMessage.decoded.producer} is not in validators list`
      )
    }

    const unsignedBlockMessage = new BlockMessage({ ...blockMessage.decoded, producerProof: '' })
    const unsignedBlockHash = await unsignedBlockMessage.hash()
    const proofPayload = await createTransactionHash({
      from: blockMessage.decoded.producer,
      to: this.chainAddresses.validators,
      method: 'produceBlock',
      params: [unsignedBlockHash],
      timestamp: Number(blockMessage.decoded.timestamp)
    })
    const network = this.genesis ? PQ_NETWORK : chainNetwork('leofcoin')
    const validProducerProof = await verifyIdentityDigest(blockMessage.decoded.producer,
      blockMessage.decoded.producerProof, proofPayload, network, this.genesis?.chainId)
    if (!validProducerProof) {
      throw new Error(`Block ${blockMessage.decoded.index} has an invalid producerProof`)
    }

    const validatorAddresses = validators.map((validator) => validator.address)
    if (validatorAddresses.some((address) => typeof address !== 'string' || address.length === 0)) {
      throw new Error(`Block ${blockMessage.decoded.index} includes an invalid validator address`)
    }

    const canonicalAddresses = [...validatorAddresses].sort()
    if (canonicalAddresses.some((address, index) => address !== validatorAddresses[index])) {
      throw new Error(`Block ${blockMessage.decoded.index} validators are not canonically sorted`)
    }

    if (new Set(validatorAddresses).size !== validatorAddresses.length) {
      throw new Error(`Block ${blockMessage.decoded.index} validators contain duplicates`)
    }

    // Header membership reflects canonical contract state after the parent was
    // executed. Vote eligibility remains parent-height scoped separately in
    // #getConsensusValidators, allowing deterministic membership transitions.
    const expectedValidators = (await this.staticCall(this.chainAddresses.validators, 'validators')) as string[]
    validateCanonicalValidatorSet(blockMessage.decoded.index, expectedValidators, validators)
  }

  async #resolveBlockTransactions(blockMessage: BlockMessage): Promise<TransactionMessage[]> {
    const references: unknown = blockMessage.decoded.transactions
    if (!Array.isArray(references) || !references.every((hash): hash is string => typeof hash === 'string'))
      throw new Error('Block transaction references must be an array of hashes')
    const transactions = await loadTransactionReferences(
      references,
      hashes => globalThis.transactionPoolStore.batch(hashes.map(key => ({ type: 'get', key }))),
      hash => globalThis.transactionPoolStore.get(hash),
      hash => globalThis.peernet.get(hash, 'transaction')
    )
    for (let offset = 0; offset < transactions.length; offset += TRANSACTION_REFERENCE_BATCH_SIZE)
      await Promise.all(transactions.slice(offset, offset + TRANSACTION_REFERENCE_BATCH_SIZE)
        .map(transaction => this.validateTransactionSignature(transaction)))
    await validateConsecutiveNonces(transactions, async address => {
      if (!(await globalThis.accountsStore.has(address))) return 0n
      const raw = await globalThis.accountsStore.get(address)
      return BigInt(typeof raw === 'string' ? raw : new TextDecoder().decode(raw))
    })
    const feesEnabled = supportsTransactionFees(blockMessage.decoded.protocolVersion)
    if (feesEnabled) await this.#assertFeeBurnSupported(blockMessage.decoded.protocolVersion)
    const adaptivePolicy = supportsMonetaryPolicy(blockMessage.decoded.protocolVersion)
    if (adaptivePolicy) await validateBlockResourceLimits(transactions)
    const policy = await this.#monetaryPolicy(blockMessage.decoded.protocolVersion)
    const feeEntries = feesEnabled
      ? await Promise.all(
          transactions.map(async (transaction) => ({
            fee: BigInt(await calculateFee(transaction.decoded)),
            transactionHash: await transaction.hash()
          }))
        )
      : []
    const calculatedFees = feeEntries.reduce((total, entry) => total + entry.fee, 0n)
    const validatorAddresses = blockMessage.decoded.validators.map(({ address }) => address)
    const validatorFees = feesEnabled
      ? aggregateValidatorFees(feeEntries, validatorAddresses, policy.burnBasisPoints)
      : new Map(validatorAddresses.map((address) => [address, 0n]))
    const subsidyRewards = adaptivePolicy
      ? distributeAmount(
          policy.subsidy,
          validatorAddresses,
          Number(blockMessage.decoded.index) % validatorAddresses.length
        )
      : new Map(validatorAddresses.map((address) => [address, policy.subsidy / BigInt(validatorAddresses.length)]))
    validateBlockEconomics(blockMessage.decoded, calculatedFees, validatorFees, subsidyRewards, policy.subsidy)

    if (feesEnabled) {
      const feesBySender = new Map<string, bigint>()
      for (let index = 0; index < transactions.length; index += 1) {
        const sender = transactions[index].decoded.from
        feesBySender.set(sender, (feesBySender.get(sender) || 0n) + feeEntries[index].fee)
      }
      await Promise.all(
        [...feesBySender].map(async ([sender, required]) => {
          const balance = BigInt((await this.balanceOf(sender)) || 0n)
          if (balance < required) {
            throw new Error(
              `insufficient balance for transaction fees from ${sender}: need ${required}, got ${balance}`
            )
          }
        })
      )
    }
    return transactions
  }

  async #assertFeeBurnSupported(protocolVersion: string): Promise<void> {
    const [canBurn, canMint] = await Promise.all([
      this.staticCall(this.chainAddresses.nativeToken, 'hasRole', [MONETARY_POLICY_AUTHORITY, 'BURN']),
      this.staticCall(this.chainAddresses.nativeToken, 'hasRole', [MONETARY_POLICY_AUTHORITY, 'MINT'])
    ])
    if (!canBurn || (supportsMonetaryPolicy(protocolVersion) && !canMint)) {
      throw new Error('native token genesis does not support protocol monetary policy')
    }
  }

  async #monetaryPolicy(protocolVersion: string) {
    if (!supportsMonetaryPolicy(protocolVersion)) return { subsidy: 150n, burnBasisPoints: 1_000n, floorSupply: 0n }
    const [totalSupply, targetSupply] = await Promise.all([
      this.staticCall(this.chainAddresses.nativeToken, 'totalSupply'),
      this.staticCall(this.chainAddresses.nativeToken, 'targetSupply')
    ])
    return calculateMonetaryPolicy(BigInt(totalSupply), BigInt(targetSupply))
  }

  /** Check if the next block will cross an epoch boundary (block-based timing) */
  #isEpochBoundary(blockHeight: number): boolean {
    return (blockHeight + 1) % this.#epochLength === 0
  }

  async #handleBlockCommit(blockHeight: number): Promise<void> {
    if (this.#isEpochBoundary(blockHeight)) {
      this.#currentEpochStartHeight = blockHeight + 1
      this.#consensusRound = 0
      debug(
        `[consensus] Epoch boundary at block ${blockHeight}: new epoch starts at height ${this.#currentEpochStartHeight}`
      )
    }

    if (this.#participating && !this.#runningEpoch && this.pendingTransactions.size > 0) {
      // A single validator can commit its next proposal synchronously. Never
      // await that commit while this block still owns the canonical writer.
      void this.#runEpoch().catch((error) => {
        debug(`epoch scheduling failed: ${(error as Error)?.message ?? error}`)
      })
    }
  }

  #armRoundTimer(index: number, round: number) {
    if(this.genesis){void this.armPqPhaseTimers(index,round).catch(e=>debug(`PQ timer: ${String((e as Error)?.message??e)}`));return}
    if (this.#roundTimer) return
    this.#roundTimer = setTimeout(() => {
      this.#roundTimer = null
      void (async () => {
        const tip = await this.lastBlock
        if (nextBlockIndex(tip?.index) !== index || this.#consensusRound !== round) return
        if (this.#proposalInFlight && this.#proposalInFlight.index <= index) this.#proposalInFlight = null
        this.#consensusRound = round + 1
        this.#runningEpoch = false
        if (this.#participating) await this.#runEpoch()
      })().catch(error => debug(`round timeout failed: ${String((error as Error)?.message ?? error)}`))
    }, this.#slotTime)
  }

  async #runEpoch(): Promise<void> {
    if (this.#runningEpoch) return
    this.#runningEpoch = true
    let hasMore = false
    try {
      const validators = await this.#getConsensusValidators()

      if (this.#isJailed(peernet.selectedAccount) || !validators.includes(peernet.selectedAccount)) return

      // Apply cadence before every attempt. The canonical timestamp prevents a
      // newly triggered epoch from proposing too soon after the previous block;
      // the local timestamp also throttles empty/failed proposal attempts.
      let localBlock = await this.lastBlock
      const delay = proposalDelay({
        now: Date.now(),
        lastBlockTimestamp: Number(localBlock?.timestamp ?? 0),
        lastProposalAt: this.#lastProposalAt,
        blockTime: this.#blockTime
      })
      if (delay > 0) await this.#sleep(delay)

      // Re-read the canonical tip after waiting: a peer may have committed the
      // next height and changed the deterministic proposer in the meantime.
      localBlock = await this.lastBlock

      // Phase 1: Deterministic proposer selection
      // proposer = validators[(nextBlockIndex + round) % validators.length]
      const nextIndex = nextBlockIndex(localBlock?.index)
      if(this.genesis){await this.preparePqRound(nextIndex);if(nextBlockIndex((await this.lastBlock)?.index)!==nextIndex||!(await this.pqPhaseAt(nextIndex)).canSign('prevote',this.#consensusRound))return}
      if(this.genesis&&this.#proposalInFlight?.index===nextIndex&&this.#proposalInFlight.round===this.#consensusRound)return
      const proposerIdx = (nextIndex + this.#consensusRound) % validators.length
      const isProposer = validators[proposerIdx] === peernet.selectedAccount

      if (!isProposer) {
        // Non-proposer: start round-advance timer in case proposer is unresponsive
        this.#armRoundTimer(nextIndex, this.#consensusRound)
        return
      }

      // We are the proposer — clear any stale round-advance timer
      if (!this.genesis && this.#roundTimer) {
        clearTimeout(this.#roundTimer)
        this.#roundTimer = null
      }

      this.#lastProposalAt = Date.now()
      const revision = this.#pendingTransactionsRevision
      const proposed = this.genesis && await this.maybeReproposePq(nextIndex) || await this.#createBlock()
      if (proposed || revision !== this.#pendingTransactionsRevision) {
        hasMore = await this.hasTransactionToHandle()
        hasMore ||= revision !== this.#pendingTransactionsRevision
      }
    } finally {
      this.#runningEpoch = false
    }

    if (hasMore && !this.#proposalInFlight) return this.#runEpoch()
  }

  async #setup() {
    const contracts = [
      {
        address: this.chainAddresses.contractFactory,
        message: this.genesis?.bytecodes.contractFactory ?? contractFactoryMessage
      },
      {
        address: this.chainAddresses.nativeToken,
        message: this.genesis?.bytecodes.nativeToken ?? nativeTokenMessage
      },
      {
        address: this.chainAddresses.validators,
        message: this.genesis?.bytecodes.validators ?? validatorsMessage
      },
      {
        address: this.chainAddresses.nameService,
        message: this.genesis?.bytecodes.nameService ?? nameServiceMessage
      }
    ]
    if (this.chainAddresses.dexFactory) {
      const message = this.genesis?.bytecodes.dexFactory ?? dexFactoryMessage
      if (!message) throw new Error('DEX genesis factory bytecode is missing')
      contracts.push({ address: this.chainAddresses.dexFactory, message })
    }

    const prepared = await Promise.all(
      contracts.map(async ({ address, message }) => {
        const contract = new ContractMessage(Uint8Array.from(message.split(',').map((string) => Number(string))))
        if (await contract.hash() !== address) throw new Error(`genesis contract hash mismatch for ${address}`)
        return { address, encoded: contract.encoded }
      })
    )
    await Promise.all(prepared.map(({ address, encoded }) => globalThis.contractStore.put(address, encoded)))
    console.log('handle native contracts')
    // handle native contracts
  }

  async #init() {
    if (this.genesis) {
      const marker = 'pq:genesis'
      if (await globalThis.chainStore.has(marker)) {
        const stored = await globalThis.chainStore.get(marker)
        const id = typeof stored === 'string' ? stored : new TextDecoder().decode(stored)
        if (id !== this.genesis.chainId) throw new Error('PQ data root belongs to another genesis')
      } else {
        for (const store of [globalThis.chainStore, globalThis.stateStore, globalThis.blockStore,
          globalThis.transactionStore, globalThis.accountsStore, globalThis.contractStore, globalThis.transactionPoolStore])
          if ((await store.keys()).length) throw new Error('PQ genesis requires an empty, dedicated data root')
        await globalThis.chainStore.put(marker, this.genesis.chainId)
      }
    }
    await assertHashFormatState(globalThis.chainStore, globalThis.stateStore, this.version, Boolean(this.genesis))
    // this.node = await new Node()
    this.#participants = []
    this.#participating = false
    this.#connectionMonitor = new ConnectionMonitor()
    console.log('[chain] init:start')

    const initialized = await globalThis.contractStore.has(this.chainAddresses.contractFactory)
    console.log(`chain initialized: ${initialized}`)
    if (!initialized) await this.#setup()

    this.utils = { formatUnits, parseUnits }

    // Identity/version are safe during recovery and must be registered before
    // transport connects. Mutating gossip and consensus are subscribed only
    // after super.init() has validated and replayed the canonical history.
    await globalThis.peernet.addRequestHandler('version', this.#versionHandler.bind(this))
    await globalThis.peernet.addRequestHandler('chainIdentity', async () =>
      new (globalThis.peernet.protos as PeerProtocols)['peernet-response']({ response: await this.getChainIdentity() })
    )

    // this.#state = new State()
    console.log('init')

    // todo some functions rely on state
    await super.init()
    await this.restorePendingTransactions()
    console.log('super init done')
    // Start connection monitoring
    this.#connectionMonitor.start(this.version)

    await globalThis.peernet.addRequestHandler('bw-request-message', () => {
      const bw = (globalThis.peernet.client as any)?.bw || { up: 0, down: 0 }
      return new BWMessage(bw)
    })

    // await globalThis.peernet.addRequestHandler('peerId', () => {
    //   let node =
    //   globalThis.peernet.protos['peernet-response']({response: node.encoded})
    // })

    await globalThis.peernet.addRequestHandler('transactionPool', this.#transactionPoolHandler.bind(this))
    await globalThis.peernet.addRequestHandler('stateInfo', async () => {
      const lastblock = (await this.lastBlock) || { index: 0, hash: '0x0', previousHash: '0x0' }
      const values = this.machine?.states?.info || {}
      return new (globalThis.peernet.protos as PeerProtocols)['peernet-response']({
        response: new StateMessage({ lastblock, values }).encoded
      })
    })

    globalThis.peernet.subscribe('add-block', this.#addBlock.bind(this))

    globalThis.peernet.subscribe('invalid-transaction', this.#invalidTransaction.bind(this))

    globalThis.peernet.subscribe('send-transaction', this.#sendTransaction.bind(this))

    globalThis.peernet.subscribe('add-transaction', this.#addTransaction.bind(this))

    globalThis.peernet.subscribe('validator:timeout', bytes => this.#validatorTimeout(decodeWire('validator:timeout', bytes)))

    // Tendermint consensus topics
    globalThis.peernet.subscribe('consensus:propose', this.#handleProposal.bind(this))
    globalThis.peernet.subscribe('consensus:prevote', this.#handlePrevote.bind(this))
    globalThis.peernet.subscribe('consensus:precommit', this.#handlePrecommit.bind(this))

    globalThis.pubsub.subscribe('peer:connected', this.#peerConnected.bind(this))

    this.#acceptingChainTraffic = true
    globalThis.pubsub.publish('chain:ready', true)

    console.log('[chain] init:done')
    this.readyResolve(true)
    // Connections established during recovery emitted their event before the
    // chain subscribed. Catch them up now; new events share the same in-flight
    // handshake so a peer cannot trigger two concurrent sync attempts.
    for (const [id, peer] of Object.entries(globalThis.peernet.connections || {}) as [string, any][]) {
      if (peer?.connected) void this.#peerConnected(id)
    }
  }

  async #invalidTransaction(bytes: Uint8Array) {
    try {
      const hash: unknown = decodeWire('invalid-transaction', bytes)
      if (typeof hash !== 'string' || !hash) throw new Error('Invalid transaction hash in invalid-transaction message')
      if (!(await globalThis.transactionPoolStore.has(hash))) {
        debug(`transaction ${hash} not in pool`)
        return
      }
      console.log(`removing invalid transaction: ${hash}`)
      await globalThis.transactionPoolStore.delete(hash)
      this.removePendingTransaction(hash)
    } catch (error) {
      // Pubsub does not await async handlers; report rejection without crashing
      // the node on malformed peer data or a failed local pool operation.
      console.error('Failed to handle invalid-transaction message:', error)
    }
  }

  async #validatorTimeout(validatorInfo: { address?: string; timeout?: number }): Promise<void> {
    const address = validatorInfo?.address
    if (!address) return

    const timeout = Math.min(Math.max(Number(validatorInfo.timeout) || 0, 0), 60 * 60 * 1000)
    const existingRelease = this.#jailReleaseTimers.get(address)
    if (existingRelease) clearTimeout(existingRelease)

    this.#jail.add(address)
    const releaseTimer = setTimeout(() => {
      this.#jail.delete(address)
      this.#jailReleaseTimers.delete(address)
    }, timeout)

    this.#jailReleaseTimers.set(address, releaseTimer)
  }

  // ── Tendermint consensus handlers ────────────────────────────────────────

  /**
   * Publish a prevote or precommit.  Idempotent — will not cast the same
   * vote twice for the same height:round.
   */
  #castVote = async (type: 'prevote' | 'precommit', blockHash: string, index: number, round: number) => {
    if(this.genesis)return this.castPqPhaseVote(type,blockHash,index,round)
    const voteKey = `${type}:${index}:${round}`
    if (this.#castedVotes.has(voteKey)) return

    const from = peernet.selectedAccount
    const unsignedVote = { blockHash, index: BigInt(index), round: BigInt(round), from }
    const voteData = { ...unsignedVote, signature: await this.#signConsensusMessage(type, unsignedVote) }
    this.#castedVotes.add(voteKey)
    const Message = type === 'prevote' ? PrevoteMessage : PrecommitMessage
    const message = new Message(voteData)
    const payload = message.encoded
    publishPeerAnnouncement(() => globalThis.peernet.publish(`consensus:${type}`, payload), e => {
      debug(`peernet publish failed: consensus:${type}: ${String((e as Error)?.message ?? e)}`)
    })

    if (type === 'prevote') await this.#handlePrevote(payload)
    else await this.#handlePrecommit(payload)
  }

  /**
   * Phase 2 — receive a block proposal from the designated proposer.
   * Validates the proposer is correct for height/round, fetches + validates
   * the block from peernet, then casts a prevote.
   */
  #handleProposal = async (payload: ConstructorParameters<typeof ProposalMessage>[0]) => {
    try {
      if(this.genesis){await this.handlePqRoundProposal(payload);return}
      const message = new ProposalMessage(payload)
      const msg = message.decoded
      const { blockHash, index, round, from } = msg
      if (this.genesis && (index>BigInt(Number.MAX_SAFE_INTEGER)||round>BigInt(Number.MAX_SAFE_INTEGER))) return

      if (!(await this.#verifyConsensusMessage('proposal', msg))) {
        debug(`[consensus] Ignoring proposal with invalid signature from ${from}`)
        return
      }

      const validators = await this.#getConsensusValidators(Number(index))
      const expectedProposerIdx = Number((index + round) % BigInt(validators.length))
      if (!validators[expectedProposerIdx] || validators[expectedProposerIdx] !== from) {
        debug(`[consensus] Proposal from wrong proposer at height ${index} round ${round}`)
        return
      }

      const localBlock = await this.lastBlock
      const localIndex = localBlock?.index !== undefined ? localBlock.index : -1n
      if (index <= localIndex) {
        debug(`[consensus] Ignoring stale proposal at height ${index} (local: ${localIndex})`)
        return
      }

      // Fetch block from peernet and verify its hash
      try {
        const blockData = await globalThis.peernet.get(blockHash, 'block')
        const blockMessage = await new BlockMessage(blockData)
        const actualHash = await blockMessage.hash()
        if (actualHash !== blockHash) {
          debug(`[consensus] Block hash mismatch in proposal: expected ${blockHash}, got ${actualHash}`)
          return
        }

        if (BigInt(blockMessage.decoded.index) !== index) {
          debug(`[consensus] Proposal height ${index} does not match block height ${blockMessage.decoded.index}`)
          return
        }
        if (blockMessage.decoded.producer !== from) {
          debug(`[consensus] Proposal sender ${from} does not match block producer ${blockMessage.decoded.producer}`)
          return
        }

        if (this.genesis) await this.verifyAndRememberPqProposal(blockMessage,actualHash,Number(index),Number(round),from)
        else await this.withCanonicalState(async () => {
          if (validateChainLink(await this.canonicalTip(), {
            index: Number(blockMessage.decoded.index),
            hash: actualHash,
            previousHash: String(blockMessage.decoded.previousHash)
          }) !== 'append') throw new Error('Proposal no longer extends the canonical tip')
          await this.#validateBlockValidators(blockMessage)
          await this.#resolveBlockTransactions(blockMessage)
        })
      } catch (e) {
        debug(`[consensus] Invalid proposed block ${blockHash}: ${String((e as Error)?.message ?? e)}`)
        return
      }

      if (this.genesis && Number(round)<this.#consensusRound) return
      this.#consensusRound = Number(round)
      if (this.#roundTimer) {
        clearTimeout(this.#roundTimer)
        this.#roundTimer = null
      }

      // A proposer may die after announcing a valid block. Validators still
      // need a deadline while awaiting votes; receiving a proposal is not finality.
      this.#armRoundTimer(Number(index), Number(round))

      if (validators.includes(peernet.selectedAccount) && !this.#isJailed(peernet.selectedAccount)) {
        await this.#castVote('prevote', blockHash, Number(index), Number(round))
      }
    } catch (e) {
      debug(`[consensus] Error handling proposal: ${String((e as Error)?.message ?? e)}`)
    }
  }

  /**
   * Phase 2 — collect prevotes. Once 2f+1 prevotes are seen for a block,
   * cast a precommit.
   */
  #handlePrevote = async (payload: ConstructorParameters<typeof PrevoteMessage>[0]) => {
    try {
      const message = new PrevoteMessage(payload)
      const msg = message.decoded
      const { blockHash, index, round, from } = msg
      if(this.genesis&&(!this.#pqVoteWindow(Number(index),Number(round))||!canonicalPqVoteValue(blockHash)||this.#pqSeenVote('prevote',Number(index),Number(round),from)))return

      if (!(await this.#verifyConsensusMessage('prevote', msg))) {
        debug(`[consensus] Ignoring prevote with invalid signature from ${from}`)
        return
      }

      const validators = await this.#getConsensusValidators(Number(index))
      if (!validators.includes(from)) return

      const localBlock = await this.lastBlock
      const localIndex = localBlock?.index !== undefined ? localBlock.index : -1n
      if (index <= localIndex) return
      if(this.genesis&&this.#recordPqVote('prevote',Number(index),Number(round),from,blockHash,msg.signature)!=='new')return

      const voteKey = `${index}:${round}:${blockHash}`
      if (!this.#prevotes.has(voteKey)) this.#prevotes.set(voteKey, new Map())
      this.#prevotes.get(voteKey)!.set(from,msg.signature)
      if(this.genesis){if(validators.includes(globalThis.peernet.selectedAccount)){await this.observePqPhaseVote('prevote',Number(index),Number(round),blockHash,from);await this.evaluatePqPrevotes(Number(index),Number(round))}return}

      const threshold = quorumThreshold(validators.length)
      const voteCount = this.#prevotes.get(voteKey)!.size
      debug(`[consensus] Prevotes ${voteKey}: ${voteCount}/${validators.length} (need ${threshold})`)

      if (
        voteCount >= threshold &&
        validators.includes(peernet.selectedAccount) &&
        !this.#isJailed(peernet.selectedAccount)
      ) {
        await this.#castVote('precommit', blockHash, Number(index), Number(round))
      }
    } catch (e) {
      debug(`[consensus] Error handling prevote: ${String((e as Error)?.message ?? e)}`)
    }
  }

  /**
   * Phase 3 — collect precommits. Once 2f+1 precommits are seen for a block,
   * commit it: non-proposers call #addBlock, then broadcast on add-block for
   * syncing nodes.
   */
  #handlePrecommit = async (payload: ConstructorParameters<typeof PrecommitMessage>[0]) => {
    try {
      const message = new PrecommitMessage(payload)
      const msg = message.decoded
      const { blockHash, index, round, from } = msg
      if(this.genesis&&(!this.#pqVoteWindow(Number(index),Number(round))||!canonicalPqVoteValue(blockHash)))return
      const seen=this.genesis?this.#pqSeenVote('precommit',Number(index),Number(round),from):undefined
      if(seen&&(seen.hash!==blockHash||seen.signature!==msg.signature))return
      // A repeated exact signature cannot add a vote. Re-evaluate only a
      // completed quorum whose block retrieval/application may have failed.
      if(seen&&(blockHash===PQ_NIL||this.#committingHeights.has(Number(index))||this.#precommits.get(`${index}:${round}:${blockHash}`)?.size===undefined))return
      if (!seen && !(await this.#verifyConsensusMessage('precommit', msg))) {
        debug(`[consensus] Ignoring precommit with invalid signature from ${from}`)
        return
      }

      const validators = await this.#getConsensusValidators(Number(index))
      if (!validators.includes(from)) return
      if (index <= BigInt(this.#committedHeight)) return
      if(this.genesis){const recorded=this.#recordPqVote('precommit',Number(index),Number(round),from,blockHash,msg.signature);if(recorded==='conflict'||recorded==='duplicate'&&(blockHash===PQ_NIL||(this.#precommits.get(`${index}:${round}:${blockHash}`)?.size??0)<quorumThreshold(validators.length)))return}

      const voteKey = `${index}:${round}:${blockHash}`
      if (!this.#precommits.has(voteKey)) this.#precommits.set(voteKey, new Map())
      this.#precommits.get(voteKey)!.set(from,msg.signature)
      if(this.genesis){if(validators.includes(globalThis.peernet.selectedAccount))await this.observePqPhaseVote('precommit',Number(index),Number(round),blockHash,from);if(blockHash===PQ_NIL)return}

      const threshold = quorumThreshold(validators.length)
      const voteCount = this.#precommits.get(voteKey)!.size
      debug(`[consensus] Precommits ${voteKey}: ${voteCount}/${validators.length} (need ${threshold})`)

      const numericIndex = Number(index)
      if (
        voteCount >= threshold &&
        index > BigInt(this.#committedHeight) &&
        !this.#committingHeights.has(numericIndex)
      ) {
        this.#committingHeights.add(numericIndex)

        // Every validator, including the proposer, commits through this exact
        // path. Proposals never mutate canonical chain state before quorum.
        try {
          debug(`[consensus] ✅ Committing block ${blockHash} at height ${index}`)
          const blockData = await globalThis.peernet.get(blockHash, 'block')
          if (this.genesis) {
            const precommits=[...this.#precommits.get(voteKey)!].sort(([a],[b])=>a<b?-1:a>b?1:0).slice(0,threshold)
              .map(([validator,signature])=>({validator,signature}))
            const certificate:PqFinalityCertificate={schema:PQ_FINALITY_SCHEMA,network:PQ_NETWORK,chainId:this.genesis.chainId,index:String(index),blockHash,round:String(round),precommits}
            await this.withCanonicalState(transition=>this.#applyBlock(blockData,transition,true,certificate))
          } else await this.#addBlock(blockData)
          this.#committedHeight = numericIndex
          this.#consensusRound = 0
          if (this.#proposalInFlight && this.#proposalInFlight.index <= numericIndex) this.#proposalInFlight = null
          if (this.#roundTimer) {
            clearTimeout(this.#roundTimer)
            this.#roundTimer = null
          }

          // Prune vote state only after the canonical state transition succeeds.
          for (const key of [...this.#prevotes.keys()]) {
            if (BigInt(key.split(':')[0]) <= index) this.#prevotes.delete(key)
          }
          for (const key of [...this.#precommits.keys()]) {
            if (BigInt(key.split(':')[0]) <= index) this.#precommits.delete(key)
          }
          for (const key of [...this.#castedVotes]) {
            if (BigInt(key.split(':')[1]) <= index) this.#castedVotes.delete(key)
          }

          // Broadcast committed block so syncing / non-participating nodes can catch up.
          publishPeerAnnouncement(() => globalThis.peernet.publish('add-block', blockData), e => {
            debug(`peernet publish failed: add-block: ${String((e as Error)?.message ?? e)}`)
          })
          globalThis.pubsub.publish('add-block', blockData)
        } catch (e) {
          debug(`[consensus] Failed to commit block ${blockHash}: ${String((e as Error)?.message ?? e)}`)
        } finally {
          this.#committingHeights.delete(numericIndex)
        }
      }
    } catch (e) {
      debug(`[consensus] Error handling precommit: ${String((e as Error)?.message ?? e)}`)
    }
  }

  // ─────────────────────────────────────────────────────────────────────────

  #addTransaction = async (message: TransactionInput) => {
    const hash = await this.#sendTransaction(message)
    debug(`added ${hash}`)
  }

  async #prepareRequest(request: string) {
    let node = await new (globalThis.peernet.protos as PeerProtocols)['peernet-request']({ request })
    return globalThis.peernet.prepareMessage(node)
  }

  async #makeRequest(peer: ChainPeer, request: string) {
    const node = await this.#prepareRequest(request)
    try {
      let response = await peer.request(node.encoded)
      if (response === undefined || response === null) return response

      return decodeResponsePayload(response)
    } catch (error) {
      const peerId = (peer as any)?.peerId || (peer as any)?.id || (peer as any)?.address || 'unknown'
      debug(`peernet request failed: ${request} -> ${peerId}: ${String((error as Error)?.message ?? error)}`)
      throw error
    }
  }

  async #decodeKnownBlocksResponse(response: any): Promise<{ blocks: string[] } | null> {
    return decodeKnownBlockHints(response)
  }

  async getPeerTransactionPool(peer: ChainPeer) {
    let transactionsInPool = await this.#makeRequest(peer, 'transactionPool')
    if (!Array.isArray(transactionsInPool) || transactionsInPool.some((hash) => typeof hash !== 'string')) {
      throw new Error('transactionPool response must be an array of transaction hashes')
    }

    const recovered: string[] = []
    for (const hash of new Set<string>(transactionsInPool)) {
      if (await globalThis.transactionPoolStore.has(hash)) continue
      try {
        const txData = await globalThis.transactionStore.has(hash)
          ? await globalThis.transactionStore.get(hash)
          : await globalThis.peernet.get(hash, 'transactionPool')
        if (txData === undefined) throw new Error('pending transaction body unavailable')
        const transaction = await resolveTransactionReference(hash, txData)
        recovered.push(await this.#sendTransaction(transaction))
      } catch (error) {
        debug(`Failed to recover transaction ${hash}: ${String((error as Error)?.message ?? error)}`)
      }
    }
    return recovered
  }

  async #peerConnected(peerId: unknown) {
    if (!this.#acceptingChainTraffic || !this.loaded) return
    if (typeof peerId !== 'string' || !peerId.trim() || peerId === 'undefined') {
      debug('ignored peer connection without a valid peer id')
      return
    }
    const peer = globalThis.peernet.connections?.[peerId]
    const existing = this.#peerHandshakes.get(peerId)
    if (existing && existing.peer === peer) return existing.promise
    const handshake = this.#connectRecoveredPeer(peerId).catch(error => {
      debug(`peer handshake failed: ${peerId}: ${String((error as Error)?.message ?? error)}`)
    }).finally(() => {
      if (this.#peerHandshakes.get(peerId)?.promise === handshake) this.#peerHandshakes.delete(peerId)
    })
    this.#peerHandshakes.set(peerId, { peer, promise: handshake })
    return handshake
  }

  async #connectRecoveredPeer(peerId: string) {
    debug(`peer connected: ${peerId}`)
    const peer: ChainPeer | undefined = peernet.getConnection?.(peerId) ?? peernet.connections?.[peerId]

    if (!peer) {
      debug(`peer not found: ${peerId}`)
      return
    }

    if (!peer.version) {
      try {
        let versionResponse: any = await this.#makeRequest(peer, 'version')

        if (versionResponse instanceof Uint8Array) {
          versionResponse = new TextDecoder().decode(versionResponse)
        }

        if (typeof versionResponse === 'string') {
          peer.version = versionResponse
        } else if (
          versionResponse &&
          typeof versionResponse === 'object' &&
          typeof versionResponse.version === 'string'
        ) {
          peer.version = versionResponse.version
        }

        if (!peer.version || typeof peer.version !== 'string') {
          const reason = `invalid version response from peer ${peerId}`
          debug(reason)
          await this.#recordPeerFailure(peerId, reason)
          return
        }
      } catch (error) {
        debug(`failed to request version from peer ${peerId}: ${String((error as Error)?.message ?? error)}`)
        return
      }
    }

    debug(`peer connected with version ${peer.version}`)
    if (!this.isVersionCompatible(peer.version)) {
      const mismatchReason = `incompatible peer version ${peer.version} (local: ${this.version})`
      console.error(`[chain] ${mismatchReason}`)
      await this.#recordPeerFailure(peerId, mismatchReason)
      return
    }

    let lastBlock
    try {
      const lastBlockRaw = await this.#makeRequest(peer, 'lastBlock')
      if (lastBlockRaw === undefined || lastBlockRaw === null) {
        throw new Error(`invalid lastBlock payload: ${typeof lastBlockRaw}`)
      }
      const lastBlockMessage = await resolveLastBlockMessage(lastBlockRaw)
      lastBlock = lastBlockMessage.decoded
    } catch (error) {
      const peerName = (peer as any)?.peerId || (peer as any)?.id || (peer as any)?.address || peerId || 'unknown'
      debug(`lastBlock request failed: ${peerName}: ${String((error as Error)?.message ?? error)}`)
      await this.#recordPeerFailure(peerId, `lastBlock request failed: ${(error as Error)?.message ?? error}`)
      return
    }

    // CRITICAL: Validate the peer's claimed block height is not unreasonably ahead of our local chain
    // This prevents Byzantine nodes from claiming a fake chain length to steer our sync
    const localBlock = await this.lastBlock
    const MAX_SYNC_AHEAD = 100_000
    if (lastBlock?.index > BigInt(localBlock?.index ?? 0) + BigInt(MAX_SYNC_AHEAD)) {
      const peerName = (peer as any)?.peerId || (peer as any)?.id || (peer as any)?.address || peerId || 'unknown'
      debug(`Peer ${peerName} claims unreasonable block height ${lastBlock.index} (local: ${localBlock?.index ?? 0})`)
      await this.#recordPeerFailure(peerId, `unreasonable lastBlock index: ${lastBlock.index}`)
      return
    }

    setTimeout(async () => {
      try {
        await this.getPeerTransactionPool(peer)
      } catch (error) {
        const peerName = (peer as any)?.peerId || (peer as any)?.id || (peer as any)?.address || peerId || 'unknown'
        debug(`transactionPool request failed: ${peerName}: ${String((error as Error)?.message ?? error)}`)
      }
    }, 3000)

    if (!lastBlock || !lastBlock.hash || lastBlock.hash === '0x0') {
      debug(`peer has no lastBlock: ${peerId}`)
      return
    }

    const higherThenCurrentLocal = localBlock?.index == null ? true : lastBlock.index > localBlock.index

    if (lastBlock) {
      if (!localBlock || higherThenCurrentLocal) {
        try {
          const knownBlocksRaw = await this.#makeRequest(peer, 'knownBlocks')
          const knownBlocksResponse = await this.#decodeKnownBlocksResponse(knownBlocksRaw)
          if (!knownBlocksResponse) {
            debug(
              `knownBlocks decode failed for peer ${peerId} (non-fatal), continuing sync without prefilled wantList`
            )
          } else {
            appendKnownBlockHints(this.wantList, this.knownBlocks, knownBlocksResponse.blocks)
          }
        } catch (error) {
          const peerName = (peer as any)?.peerId || (peer as any)?.id || (peer as any)?.address || peerId || 'unknown'
          debug(`knownBlocks request failed: ${peerName} (non-fatal), continuing sync without prefilled wantList: ${String((error as Error)?.message ?? error)}`)
        }
      }
    }

    try {
      let stateInfo = await this.#makeRequest(peer, 'stateInfo')
      if (stateInfo instanceof Uint8Array) {
        const decodedStateInfo = new StateMessage(stateInfo).decoded as {
          values?: Record<string, unknown>
        }
        stateInfo = decodedStateInfo?.values ?? decodedStateInfo
      }
      debug(
        `sync start with peer ${peerId}: local=${localBlock?.index ?? -1} remote=${lastBlock?.index ?? -1} hash=${
          lastBlock?.hash
        }`
      )
      await this.syncChain(lastBlock)
      debug(
        `sync finished with peer ${peerId}: state=${this.state.sync} localNow=${(await this.lastBlock)?.index ?? -1}`
      )
      // Peer statistics must never overwrite the local committed snapshot.
    } catch (error) {
      const peerName = (peer as any)?.peerId || (peer as any)?.id || (peer as any)?.address || peerId || 'unknown'
      debug(`stateInfo/syncChain failed: ${peerName}: ${String((error as Error)?.message ?? error)}`)
      await this.#recordPeerFailure(peerId, `stateInfo/syncChain failed: ${(error as Error)?.message ?? error}`)
      return
    }
  }

  #epochTimeout?: ReturnType<typeof setTimeout>

  async #transactionPoolHandler() {
    const pool = await globalThis.transactionPoolStore.keys()
    return new (globalThis.peernet.protos as PeerProtocols)['peernet-response']({ response: pool })
  }

  async #versionHandler() {
    return new (globalThis.peernet.protos as PeerProtocols)['peernet-response']({ response: this.version })
  }

  async #executeTransaction({
    hash,
    from,
    to,
    method,
    params,
    nonce,
    executionTimestamp,
    feePayments = { payments: new Array<{ to: string; amount: bigint }>(), burned: 0n }
  }: {
    hash: string
    from: string
    to: string
    method: string
    params: unknown[]
    nonce?: number
    executionTimestamp: number
    feePayments?: TransactionExecution['feePayments']
  }) {
    try {
      if (feePayments.payments.length > 0 || feePayments.burned > 0n) {
        await this.machine.collectFee(from, feePayments.payments, feePayments.burned)
      }
      let result = await this.machine.execute(to, method, params, from, {
        seed: hash,
        timestamp: Number(executionTimestamp)
      })
      // await accountsStore.put(to, nonce)
      // if (!result) result = this.machine.state
      return result || 'no state change'
    } catch (error) {
      await transactionPoolStore.delete(hash)
      publishPeerAnnouncement(() => globalThis.peernet.publish('invalid-transaction', encodeWire('invalid-transaction', hash)), publishError => {
        debug(`peernet publish failed: invalid-transaction: ${(publishError as Error)?.message ?? publishError}`)
      })
      globalThis.pubsub.publish(`transaction.completed.${hash}`, { status: 'fail', hash, error: error })
      throw { error, hash, from, to, params, nonce }
    }
  }

  protected async deriveAccountNonces(blocks: BlockInMemory[]): Promise<Record<string, string>> {
    const accounts: Record<string, string> = {}
    for (const block of blocks) {
      for (const hash of block.transactions) {
        const transaction = await resolveTransactionReference(hash, await globalThis.peernet.get(hash, 'transaction'))
        await this.validateTransactionSignature(transaction)
        const { from, nonce } = transaction.decoded
        if (nonce === undefined) throw new Error(`Transaction nonce required during recovery: ${hash}`)
        if (BigInt(nonce) > BigInt(accounts[from] ?? '0')) accounts[from] = String(nonce)
      }
    }
    return accounts
  }

  async #addBlock(block: BlockMessage | Uint8Array) {
    return this.withCanonicalState((transition) => this.#applyBlock(block, transition))
  }

  protected applyRecoveredBlock(block: BlockMessage, transition: CanonicalTransition): Promise<void> {
    return this.#applyBlock(block, transition, false)
  }

  #recordValidatorSnapshot(index: number | bigint) {
    // Protocol bookkeeping only: called from the serialized canonical writer.
    return this.machine.execute(this.chainAddresses.validators, 'recordValidatorSnapshot', [index], globalThis.peernet.selectedAccount)
  }

  async #applyBlock(block: BlockMessage | Uint8Array, transition: CanonicalTransition, schedule = true, certificate?: PqFinalityCertificate) {
    // Store the original received encoded bytes for validation
    const receivedEncoded = block instanceof BlockMessage ? block.encoded : block

    const blockMessage = await new BlockMessage(block)

    const hash = await blockMessage.hash()

    // CRITICAL: VALIDATE BEFORE TOUCHING STATE
    const blockIndex = Number(blockMessage.decoded.index)
    const linkResult = validateChainLink(await this.canonicalTip(), {
      index: blockIndex,
      hash,
      previousHash: String(blockMessage.decoded.previousHash)
    })
    if (linkResult !== 'append') {
      debug(`Ignoring ${linkResult} block ${hash} at height ${blockIndex}`)
      return
    }

    // Verify data integrity
    const canonicalEncoded = blockMessage.encoded
    const byteLengthMatch = receivedEncoded.length === canonicalEncoded.length

    if (!byteLengthMatch) {
      throw new Error(
        `[FATAL] Block data size mismatch: received ${receivedEncoded.length} bytes ` +
          `but canonical encoding is ${canonicalEncoded.length} bytes for block #${blockMessage.decoded.index}`
      )
    }

    let mismatch = false
    for (let i = 0; i < receivedEncoded.length; i++) {
      if (receivedEncoded[i] !== canonicalEncoded[i]) {
        mismatch = true
        break
      }
    }

    if (mismatch) {
      throw new Error(`[FATAL] Block data corrupted in transit for block #${blockIndex} hash ${hash}`)
    }

    console.log(`[chain] ✅ Block data integrity verified: ${hash}`)
    await this.#validateBlockValidators(blockMessage)
    if (this.genesis) await this.requirePqBlockFinality({hash,index:blockMessage.decoded.index},certificate)

    // NOW SAFE TO PROCEED with transaction processing
    // Authenticate both the content-addressed reference and transaction sender
    // before storing the block or mutating the local transaction pool.
    const transactions = await this.#resolveBlockTransactions(blockMessage)
    await globalThis.blockStore.put(hash, blockMessage.encoded)
    if (!(await globalThis.chainStore.has('recoveryTarget'))) await globalThis.chainStore.put('recoveryTarget', hash)
    transition.markMutating()
    await globalThis.transactionPoolStore.batch(await Promise.all(
      transactions.map(async transaction => ({ type: 'del' as const, key: await transaction.hash() }))
    ))

    // Cache block for conflict detection
    this.#blocks[blockIndex] = {
      hash,
      ...blockMessage.decoded
    }

    // Combine and sort all transactions deterministically
    const allTransactions = transactions.sort(compareExecutionTransactions)
    const monetaryPolicy = await this.#monetaryPolicy(blockMessage.decoded.protocolVersion)

    const execution: TransactionExecution[] = []
    const noncesByAddress = new Map<string, bigint>()
    const validatorAddresses = blockMessage.decoded.validators.map(({ address }) => address)
    for (const transaction of allTransactions) {
      const transactionHash = await transaction.hash()
      const { from, nonce, to, method, params } = transaction.decoded
      if (nonce === undefined) throw new Error('transaction nonce required')
      if (typeof to !== 'string' || typeof method !== 'string') throw new Error('Invalid transaction target or method')
      let committed = noncesByAddress.get(from)
      if (committed === undefined) {
        const raw = await globalThis.accountsStore.has(from) ? await globalThis.accountsStore.get(from) : undefined
        committed = raw === undefined ? 0n : BigInt(typeof raw === 'string' ? raw : new TextDecoder().decode(raw))
      }
      const actual = BigInt(nonce)
      if (actual !== committed + 1n)
        throw new Error(`Transaction nonce out of sequence: ${transactionHash} (nonce ${nonce}, committed ${committed}, block ${blockIndex})`)
      noncesByAddress.set(from, actual)
      const feeDistribution = supportsTransactionFees(blockMessage.decoded.protocolVersion)
        ? distributeTransactionFee(
            BigInt(await calculateFee(transaction.decoded)),
            transactionHash,
            validatorAddresses,
            monetaryPolicy.burnBasisPoints
          )
        : { payments: [], burned: 0n }
      execution.push({
        hash: transactionHash, from, to, method, params,
        timestamp: Number(blockMessage.decoded.timestamp),
        feePayments: { payments: feeDistribution.payments, burned: feeDistribution.burned }
      })
    }

    // Deployment preparation can depend on preceding contract calls. Preserve
    // the existing per-call path for those blocks.
    const canBatch = allTransactions.length <= MAX_BLOCK_TRANSACTIONS && !execution.some(
      transaction => transaction.to === this.chainAddresses.contractFactory && transaction.method === 'registerContract'
    )
    if (canBatch) {
      try {
        if (execution.length) await this.machine.executeTransactions(execution)
      } catch (error) {
        const failedHash = error && typeof error === 'object' && 'transactionHash' in error
          ? error.transactionHash : undefined
        if (typeof failedHash === 'string' && execution.some(transaction => transaction.hash === failedHash)) {
          publishPeerAnnouncement(() =>
            globalThis.peernet.publish('invalid-transaction', encodeWire('invalid-transaction', failedHash)), publishError => {
            debug(`peernet publish failed: invalid-transaction: ${(publishError as Error)?.message ?? publishError}`)
          })
        }
        for (const transaction of execution)
          publishObserverEvent(globalThis.pubsub, `transaction.completed.${transaction.hash}`, {
            status: 'fail', hash: transaction.hash, error
          })
        throw error
      }
    } else {
      for (let index = 0; index < allTransactions.length; index++)
        await this.#handleTransaction(allTransactions[index], [], blockMessage.decoded, execution[index].feePayments)
    }
    if (supportsMonetaryPolicy(blockMessage.decoded.protocolVersion) && monetaryPolicy.subsidy > 0n) {
      const validators = blockMessage.decoded.validators.map(({ address }) => address)
      await this.machine.settleRewards([
        ...distributeAmount(monetaryPolicy.subsidy, validators, blockIndex % validators.length)
      ])
    }

    await globalThis.transactionStore.batch(execution.map((transaction, index) => ({
      type: 'put', key: transaction.hash, value: allTransactions[index].encoded
    })))
    await globalThis.accountsStore.batch([...noncesByAddress].map(([from, nonce]) => ({
      type: 'put', key: from, value: String(nonce)
    })))

    if (validateChainLink(await this.canonicalTip(), {
      index: blockIndex, hash, previousHash: String(blockMessage.decoded.previousHash)
    }) !== 'append') {
      throw new Error(`Canonical tip changed during block application: ${hash}`)
    }
    const registered = await this.machine.addLoadedBlock({ ...blockMessage.decoded, loaded: true, hash })
    if (registered !== true) throw new Error(`Block registration failed after execution: ${hash}`)

    // Record validator snapshot at this block height for future consensus queries
    try {
      await this.#recordValidatorSnapshot(blockMessage.decoded.index)
    } catch (snapshotError) {
      debug(`failed to record validator snapshot: ${(snapshotError as Error)?.message ?? snapshotError}`)
    }

    await this.updateState(blockMessage)
    for (const transaction of allTransactions)
      this.removePendingNonce(transaction.decoded.from, transaction.decoded.nonce!)
    const canonicalHashes = new Set(execution.map(transaction => transaction.hash))
    const obsolete: string[] = []
    for (const [from, nonce] of noncesByAddress) {
      for (const entry of this.pendingTransactions.commit(from, nonce)) {
        this.removePendingNonce(from, Number(entry.nonce))
        if (!canonicalHashes.has(entry.hash)) obsolete.push(entry.hash)
      }
    }
    if (obsolete.length)
      await globalThis.transactionPoolStore.batch(obsolete.map(hash => ({ type: 'del', key: hash })))
    // Any durable commit supersedes older local proposals, even when another
    // round/proposer won. Keep observers/sync commits on the same cleanup path.
    if (this.#proposalInFlight && this.#proposalInFlight.index <= Number(blockMessage.decoded.index)) this.#proposalInFlight = null
    this.#consensusRound = 0
    if(this.genesis)this.resetPqPhase(blockIndex)
    if (this.#roundTimer) { clearTimeout(this.#roundTimer); this.#roundTimer = null }
    debug(`added block: ${hash}`)
    // Announce only durable commits. Observer code cannot poison the writer or
    // prevent later listeners (including transaction waiters) from receiving it.
    for (const transaction of transactions) {
      publishObserverEvent(globalThis.pubsub, 'transaction-processed', transaction.encoded)
      if (transaction.decoded.to === globalThis.peernet.selectedAccount)
        publishObserverEvent(globalThis.pubsub, 'account-transaction-processed', transaction.encoded)
    }
    publishObserverEvent(globalThis.pubsub, 'block-processed', blockMessage.decoded)
    // Start follow-up production only once this block has a persisted snapshot.
    if (schedule) await this.#handleBlockCommit(blockIndex)
  }

  async participate(address: string) {
    this.#assertRecoveryComplete()
    if (this.genesis) this.#pqVoteJournal()
    // TODO: validate participant
    // hold min amount of 50k ART for 7 days
    // lock the 50k
    // introduce peer-reputation
    // peerReputation(peerId)
    // {bandwith: {up, down}, uptime}
    try {
      if (!(await this.staticCall(this.chainAddresses.validators, 'has', [address]))) {
        const minimumBalance = BigInt(await this.staticCall(this.chainAddresses.validators, 'minimumBalance'))
        const allowance = BigInt(
          (await this.staticCall(this.chainAddresses.nativeToken, 'allowance', [address, this.chainAddresses.validators])) || 0n
        )
        if (allowance < minimumBalance) {
          const approval = await signTransaction(
            {
              from: address,
              to: this.chainAddresses.nativeToken,
              method: 'approve',
              params: [this.chainAddresses.validators, minimumBalance],
              nonce: (await this.getNonce(address)) + 1,
              timestamp: Date.now()
            },
            globalThis.peernet.identity
          )
          const pendingApproval = await this.sendTransaction(approval)
          await pendingApproval.wait
        }
        const rawTransaction = {
          from: address,
          to: this.chainAddresses.validators,
          method: 'addValidator',
          params: [address],
          nonce: (await this.getNonce(address)) + 1,
          timestamp: Date.now()
        }

        const transaction = await signTransaction(rawTransaction, globalThis.peernet.identity)
        await this.sendTransaction(transaction)
        this.#participating = false
        return false
      }
      this.#participating = true
      if ((await this.hasTransactionToHandle()) && !this.#runningEpoch && this.#participating) await this.#runEpoch()
      return true
    } catch (error) {
      this.#participating = false
      throw new Error(`validator participation failed: ${(error as Error)?.message ?? error}`, { cause: error })
    }
  }

  async #handleTransaction(
    transaction: TransactionMessage, latestTransactions: string[], block?: Pick<BlockMessage['decoded'], 'index' | 'timestamp'>,
    feePayments: TransactionExecution['feePayments'] = { payments: [], burned: 0n }
  ) {
    await this.validateTransactionSignature(transaction)
    const hash = await transaction.hash()

    // Content availability is not proof of execution: replay and sync must have
    // transaction bodies in the store before applying their financial effects.
    if (latestTransactions.includes(hash)) throw new Error(`Duplicate canonical transaction: ${hash}`)
    if (transaction.decoded.nonce === undefined) throw new Error('transaction nonce required')
    const nonce = BigInt(transaction.decoded.nonce)
    let committed = 0n
    if (await globalThis.accountsStore.has(transaction.decoded.from)) {
      const raw = await globalThis.accountsStore.get(transaction.decoded.from)
      committed = BigInt(typeof raw === 'string' ? raw : new TextDecoder().decode(raw))
    }
    if (nonce !== committed + 1n) {
      throw new Error(
        `Transaction nonce out of sequence: ${hash} (nonce ${nonce}, expected ${committed + 1n}, block ${block?.index ?? 'unknown'})`
      )
    }

    // if (timestamp + this.#slotTime > Date.now()) {
    try {
      const result = await this.#executeTransaction({
        ...transaction.decoded,
        hash,
        executionTimestamp: block?.timestamp ?? transaction.decoded.timestamp,
        feePayments
      })
      // A received block already contains its canonical transactions and fees.
      // Never append to or otherwise mutate its signed/hash-addressed header.

      await globalThis.accountsStore.put(
        transaction.decoded.from,
        new TextEncoder().encode(String(transaction.decoded.nonce))
      )
      // Don't cache nonce during parallel processing - always query pool
      await transactionStore.put(hash, await transaction.encode())
    } catch (e) {
      console.log('vvvvvv')

      console.log({ e })
      console.log(hash)
      publishPeerAnnouncement(() => peernet.publish('invalid-transaction', encodeWire('invalid-transaction', hash)), publishError => {
        debug(`peernet publish failed: invalid-transaction: ${(publishError as Error)?.message ?? publishError}`)
      })

      await globalThis.transactionPoolStore.delete(hash)
      if (block) throw e
    }
  }

  async #createBlock(limit = this.transactionLimit) {
    if (this.#proposalInFlight) return false

    if (this.pendingTransactions.size === 0) return false

    const timestamp = Date.now()

    const block: any = {
      transactions: [],
      validators: [],
      fees: BigInt(0),
      timestamp,
      previousHash: '',
      reward: 0n,
      index: 0,
      producer: '',
      producerProof: '',
      protocolVersion: this.version
    }

    const allTransactions: Array<{ hash: string; transaction: TransactionMessage }> = []
    let blockTransactionBytes = 0
    const candidates = this.pendingTransactions.candidates()
    let candidate = candidates.next()
    while (!candidate.done) {
      if (block.transactions.length >= MAX_BLOCK_TRANSACTIONS) break
      const { hash } = candidate.value
      const transaction = await resolveTransactionReference(hash, await globalThis.transactionPoolStore.get(hash))
      const transactionBytes = transaction.encoded.length
      if (transactionBytes > MAX_TRANSACTION_BYTES) {
        await globalThis.transactionPoolStore.delete(hash)
        this.removePendingTransaction(hash)
        candidate = candidates.next(false)
        continue
      }
      if (blockTransactionBytes + transactionBytes > MAX_BLOCK_TRANSACTION_BYTES)
        break
      await this.validateTransactionSignature(transaction)
      block.transactions.push(hash)
      allTransactions.push({ transaction, hash })
      blockTransactionBytes += transactionBytes
      if (supportsTransactionFees(this.version)) block.fees += BigInt(await calculateFee(transaction.decoded))
      await globalThis.peernet.put(hash, transaction.encoded, 'transaction')
      candidate = candidates.next(true)
    }

    // don't add empty block
    if (block.transactions.length === 0) return false

    const localBlock = await this.lastBlock
    block.index = nextBlockIndex(localBlock?.index)

    block.previousHash = localBlock.hash || '0x0'
    // block.timestamp = Date.now()
    // block.reward = block.reward.toString()
    // block.fees = block.fees.toString()

    // CRITICAL FIX: Sort validators deterministically to avoid encoding divergence
    // Use canonical validator set from contract, sorted by address
    const canonicalValidators = (await this.staticCall(this.chainAddresses.validators, 'validators')) as string[]
    const sortedValidators = [...canonicalValidators].sort()

    if (sortedValidators.length === 0) throw new Error('cannot produce a block without validators')
    if (supportsTransactionFees(this.version)) await this.#assertFeeBurnSupported(this.version)
    const monetaryPolicy = await this.#monetaryPolicy(this.version)
    block.reward = monetaryPolicy.subsidy

    const includedHashes = new Set(block.transactions)
    const feeEntries = supportsTransactionFees(this.version)
      ? await Promise.all(
          allTransactions.filter(({ hash }) => includedHashes.has(hash)).map(async ({ transaction, hash }) => ({
            fee: BigInt(await calculateFee(transaction.decoded)),
            transactionHash: hash
          }))
        )
      : []
    const validatorFees = supportsTransactionFees(this.version)
      ? aggregateValidatorFees(feeEntries, sortedValidators, monetaryPolicy.burnBasisPoints)
      : new Map(sortedValidators.map((address) => [address, 0n]))
    const subsidyRewards = supportsMonetaryPolicy(this.version)
      ? distributeAmount(monetaryPolicy.subsidy, sortedValidators, Number(block.index) % sortedValidators.length)
      : new Map(sortedValidators.map((address) => [address, monetaryPolicy.subsidy / BigInt(sortedValidators.length)]))

    // Apply the protocol reward and actually collectible validator fees.
    block.validators = sortedValidators.map((validatorAddress) => ({
      address: validatorAddress,
      reward: (validatorFees.get(validatorAddress) || 0n) + (subsidyRewards.get(validatorAddress) || 0n)
    }))

    try {
      // Set producer to current account
      block.producer = globalThis.peernet.selectedAccount || ''

      // Sign deterministic block bytes (without producerProof) to avoid JSON encoding.
      const producerSigner = globalThis.peernet?.identity
      if (block.producer && producerSigner) {
        const unsignedBlockMessage = await new BlockMessage({ ...block, producerProof: '' })
        const unsignedBlockHash = await unsignedBlockMessage.hash()
        const signedProof = await signTransaction(
          {
            from: block.producer,
            to: this.chainAddresses.validators,
            method: 'produceBlock',
            params: [unsignedBlockHash],
            timestamp: block.timestamp
          },
          producerSigner
        )
        block.producerProof = signedProof.signature
      }

      if (!block.producer || !block.producerProof) throw new Error('block producer identity is not available')

      let blockMessage = await new BlockMessage(block)

      const hash = await blockMessage.hash()
      if (this.genesis) return this.publishPqRoundProposal(blockMessage,hash,Number(block.index),this.#consensusRound,null)

      await globalThis.peernet.put(hash, blockMessage.encoded, 'block')
      this.#proposalInFlight = { hash, index: block.index, round: this.#consensusRound }
      debug(`proposed block: ${hash} @${block.index}`)

      // Phase 2: announce proposal for consensus voting instead of direct add-block
      console.log(`[consensus] 📤 Proposing block #${block.index} | hash: ${hash} | round: ${this.#consensusRound}`)
      const unsignedProposal = {
        blockHash: hash,
        index: BigInt(block.index),
        round: BigInt(this.#consensusRound),
        from: peernet.selectedAccount
      }
      const proposalData = {
        ...unsignedProposal,
        signature: await this.#signConsensusMessage('proposal', unsignedProposal)
      }
      const proposalMessage = new ProposalMessage(proposalData)
      const proposalPayload = proposalMessage.encoded
      publishPeerAnnouncement(() => globalThis.peernet.publish('consensus:propose', proposalPayload), publishError => {
        debug(`peernet publish failed: consensus:propose: ${String((publishError as Error)?.message ?? publishError)}`)
      })
      // Proposer casts their own prevote immediately
      await this.#castVote('prevote', hash, block.index, this.#consensusRound)

      if (!this.#roundTimer && this.#proposalInFlight?.hash === hash) {
        this.#armRoundTimer(Number(block.index), this.#consensusRound)
      }
    } catch (error) {
      throw new Error(`block proposal #${block.index} failed: ${(error as Error)?.message ?? error}`, { cause: error })
    }
    return true
    // data = await this.machine.execute(to, method, params)
    // transactionStore.put(message.hash, message.encoded)
  }

  async #sendTransaction(input: TransactionInput) {
    const transaction = await new TransactionMessage(input.encoded || input)
    await this.validateTransactionSignature(transaction)
    let hash: string | undefined

    try {
      hash = await transaction.hash()
      if (typeof hash !== 'string' || !hash) throw new Error('transaction hash required')
      const { from, nonce } = transaction.decoded
      if (nonce === undefined) throw new Error('transaction nonce required')
      const readCommitted = async () => {
        const raw = await globalThis.accountsStore.has(from) ? await globalThis.accountsStore.get(from) : undefined
        return raw === undefined ? 0n : BigInt(typeof raw === 'string' ? raw : new TextDecoder().decode(raw))
      }
      let revision = this.pendingTransactions.revision
      let committed = await readCommitted()
      if (BigInt(nonce) <= committed) {
        if (await globalThis.transactionPoolStore.has(hash)) await globalThis.transactionPoolStore.delete(hash)
        this.removePendingTransaction(hash)
        this.removePendingNonce(from, nonce)
        return hash
      }
      const alreadyPending = await globalThis.transactionPoolStore.has(hash)
      hash = await enqueueTransaction(transaction, {
        putToPool: (txHash, data) => globalThis.transactionPoolStore.put(txHash, data),
        hasInPool: (txHash) => globalThis.transactionPoolStore.has(txHash),
        addPendingNonce: (address, nonce) => this.addPendingNonce(address, nonce)
      })
      while (revision !== this.pendingTransactions.revision) {
        revision = this.pendingTransactions.revision
        committed = await readCommitted()
      }
      if (BigInt(nonce) <= committed) {
        await globalThis.transactionPoolStore.delete(hash)
        this.removePendingTransaction(hash)
        this.removePendingNonce(from, nonce)
        return hash
      }
      this.pendingTransactions.add(hash, transaction, committed)
      this.#pendingTransactionsRevision++
      // Peernet pubsub delivers only to direct neighbours; relay new entries once.
      if (!alreadyPending) {
        try {
          await globalThis.peernet.publish('add-transaction', transaction.encoded)
        } catch (publishError) {
          debug(`peernet publish failed: add-transaction relay: ${String((publishError as Error)?.message ?? publishError)}`)
        }
      }
      if (this.#participating && !this.#runningEpoch) {
        void this.#runEpoch().catch((error) => {
          debug(`transaction epoch scheduling failed: ${String((error as Error)?.message ?? error)}`)
        })
      }
      return hash
    } catch (e) {
      throw new Error(`transaction admission failed: ${(e as Error)?.message ?? e}`, { cause: e })
    }
  }
  /**
   * every tx done is trough contracts so no need for amount
   * data is undefined when nothing is returned
   * error is thrown on error so undefined data doesn't mean there is an error...
   **/
  async sendTransaction(transaction: SignedTransactionInput) {
    this.#assertRecoveryComplete()
    const decoded: TransactionMessage['decoded'] & { hash?: string } =
      transaction instanceof TransactionMessage ? transaction.decoded : transaction
    const { hash: ignoredHash, ...payload } = decoded
    // A caller-supplied cached hash is metadata, never authority for signed bytes.
    const transactionMessage = await new TransactionMessage(payload)
    const event = await super.sendTransaction(transactionMessage)

    await this.#sendTransaction(transactionMessage.encoded)
    try {
      await globalThis.peernet.publish('send-transaction', transactionMessage.encoded)
    } catch (publishError) {
      debug(`peernet publish failed: send-transaction: ${String((publishError as Error)?.message ?? publishError)}`)
    }
    return event
  }

  async sendTransactions(transactions: SignedTransactionInput[]) {
    this.#assertRecoveryComplete()
    if (!Array.isArray(transactions) || transactions.length === 0 || transactions.length > 128)
      throw new Error('Transaction batch must contain between 1 and 128 transactions')
    const messages = transactions.map(transaction => {
      const decoded: TransactionMessage['decoded'] & { hash?: string } =
        transaction instanceof TransactionMessage ? transaction.decoded : transaction
      const { hash: ignoredHash, ...payload } = decoded
      return new TransactionMessage(new TransactionMessage(payload).encoded)
    })
    const receipts = await this.admitTransactions(messages)
    const results: Array<
      | { status: 'fulfilled'; value: typeof receipts[number] }
      | { status: 'rejected'; reason: unknown; receipt: typeof receipts[number] }
    > = []
    for (const receipt of receipts) {
      try {
        await this.#sendTransaction(receipt.message.encoded)
        try {
          await globalThis.peernet.publish('send-transaction', receipt.message.encoded)
        } catch (error) {
          debug(`peernet publish failed: send-transaction: ${String((error as Error)?.message ?? error)}`)
        }
        results.push({ status: 'fulfilled', value: receipt })
      } catch (reason) {
        results.push({ status: 'rejected', reason, receipt })
      }
    }
    return results
  }

  #assertRecoveryComplete() {
    if (!this.#acceptingChainTraffic || !this.loaded)
      throw new Error('Chain recovery is not complete; transactions and validator participation are disabled')
  }

  async addContract(transaction: SignedTransactionInput, contractMessage: ContractMessage) {
    const hash = await contractMessage.hash()
    const has = await this.staticCall(this.chainAddresses.contractFactory, 'isRegistered', [hash])
    if (has) throw new Error('contract exists')

    const tx = await this.sendTransaction(transaction)
    await tx.wait
    return tx
  }

  /**
   *
   * @param {Address} sender
   * @returns {globalMessage}
   */
  #createMessage(sender = globalThis.peernet.selectedAccount, contract: string) {
    return {
      contract,
      sender,
      call: this.call,
      staticCall: this.staticCall
    }
  }

  /**
   *
   * @param {Address} sender
   * @param {Address} contract
   * @param {String} method
   * @param {Array} parameters
   * @returns
   */
  internalCall(sender: Address, contract: Address, method: string, parameters?: any[]) {
    throw new Error('Direct sender impersonation is disabled; submit a signed transaction with sendTransaction()')
  }

  /**
   *
   * @param {Address} contract
   * @param {String} method
   * @param {Array} parameters
   * @returns
   */
  async call(transaction: any, ...legacy: any[]) {
    const signed = transaction instanceof TransactionMessage ? transaction.decoded : transaction
    if (legacy.length || !signed || typeof signed !== 'object' || typeof signed.signature !== 'string' || !signed.signature)
      throw new Error('call() requires a signed transaction object; use staticCall() for reads or sendTransaction() for writes')
    return this.sendTransaction(structuredClone(signed))
  }

  staticCall(contract: Address, method: string, parameters?: any[]) {
    // globalThis.msg = this.#createMessage(peernet.selectedAccount, contract) // Debug line removed
    return this.machine.get(contract, method, parameters)
  }

  mint(...args: any[]) {
    throw new Error('Native minting is restricted to the monetary protocol')
  }

  async transfer(transaction: any, ...legacy: any[]) {
    const signed = transaction instanceof TransactionMessage ? transaction.decoded : transaction
    if (legacy.length || signed?.to !== this.chainAddresses.nativeToken || signed?.method !== 'transfer')
      throw new Error('transfer() requires a signed native-token transfer transaction')
    return this.call(signed)
  }

  balanceOf(address: Address): Promise<bigint> {
    return this.staticCall(this.chainAddresses.nativeToken, 'balanceOf', [address])
  }

  get balance(): Promise<bigint> {
    return this.staticCall(this.chainAddresses.nativeToken, 'balanceOf', [globalThis.peernet.selectedAccount])
  }

  get balances(): Promise<{ [index: string]: bigint }> {
    return this.staticCall(this.chainAddresses.nativeToken, 'balances')
  }

  get contracts() {
    return this.staticCall(this.chainAddresses.contractFactory, 'contracts')
  }

  deleteAll() {
    return this.machine.deleteAll()
  }

  /**
   * lookup an address for a registered name using the builtin nameService
   * @check nameService
   *
   * @param {String} - contractName
   * @returns {String} - address
   *
   * @example chain.lookup('myCoolContractName') // qmqsfddfdgfg...
   */
  lookup(name: string): Promise<{ owner: string; address: string } | undefined> {
    return this.staticCall(this.chainAddresses.nameService, 'lookup', [name])
  }

  #monitorPeerConnections() {
    setInterval(() => {
      const connectedPeers = Object.values(globalThis.peernet.connections).filter((peer) => peer.connected)
      debug(`Connected peers: ${connectedPeers.length}`)

      if (connectedPeers.length === 0) {
        debug('No peers connected, attempting to reconnect...')
        this.#attemptPeerReconnection()
      }
    }, 10000) // Check every 10 seconds
  }

  async #attemptPeerReconnection() {
    try {
      // Try to reconnect to star servers
      if (globalThis.peernet && globalThis.peernet.start) {
        await globalThis.peernet.start()
      }
    } catch (error) {
      console.warn('Failed to reconnect to peers:', error instanceof Error ? error.message : error)
    }
  }
}
