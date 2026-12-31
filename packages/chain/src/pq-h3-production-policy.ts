/** Local production scheduling and conservative candidate selection only.
 * Never call these helpers to validate received blocks or derive consensus state.
 * No change to signed wire formats, genesis, epochs, certified expiry or quorum. */
import { PQ_H3_MAX_BLOCK_TRANSACTIONS } from '@leofcoin/lib/pq-h3-profile'

export const H3_EPOCH_PROGRESS_MS = 1_000
export const H3_LEASE_PROGRESS_MS = 30_000
/** Closing funded channels are real dispute work; no blanket heartbeat. */
export const H3_DISPUTE_PROGRESS_MS = 60 * 60 * 1000

type Candidate = Readonly<{
  account: string
  stake: bigint
  bondedAt: bigint
  exitRequested: boolean
  removedAt: bigint | null
}>
type Membership = Readonly<{
  epoch: bigint
  committee: readonly string[]
  candidates: readonly Candidate[]
}>
export type H3ProductionPolicy = Readonly<{
  membership?: Membership
  unbondingEpochs?: number
  /** Last independently finalized index, or -1 before genesis. */
  tip: bigint
  /** Only explicitly scheduled protocol activations, not speculative milestones. */
  scheduledActivations?: readonly bigint[]
  /** Active certified owner registrations or grants, not a local connection count. */
  activeGatewayLeases: boolean
  activePaymentDisputes?: boolean
}>

/** Undefined means no idle block is necessary. Transaction admission and recovered
 * round activity must still activate consensus immediately. While a certified
 * height-based lease is live, retain the previous idle progress rate so removing
 * empty blocks does not unexpectedly prolong existing leases in quiet periods. */
export function h3IdleProductionDelay(input: H3ProductionPolicy): number | undefined {
  const {membership,unbondingEpochs,tip,scheduledActivations,activeGatewayLeases}=input
  if(membership && unbondingEpochs !== undefined){
    const ranked=[...membership.candidates].filter(c=>!c.exitRequested).sort((a,b)=>
      a.stake!==b.stake?(a.stake>b.stake?-1:1):
      a.bondedAt!==b.bondedAt?(a.bondedAt<b.bondedAt?-1:1):a.account<b.account?-1:a.account>b.account?1:0)
    const desired=ranked.slice(0,membership.committee.length).map(c=>c.account)
    const seatCanChange=desired.some(a=>!membership.committee.includes(a))&&membership.committee.some(a=>!desired.includes(a))
    const awaitingUnbond=membership.candidates.some(c=>c.exitRequested&&c.removedAt!==null&&!membership.committee.includes(c.account)&&membership.epoch<c.removedAt+BigInt(unbondingEpochs))
    if(seatCanChange||awaitingUnbond)return H3_EPOCH_PROGRESS_MS
  }
  if(activeGatewayLeases || scheduledActivations?.some(height=>height>tip))return H3_LEASE_PROGRESS_MS
  if(input.activePaymentDisputes)return H3_DISPUTE_PROGRESS_MS
  return undefined
}

type ReadyTransaction = Readonly<{
  id: string
  from: string
  method: string
  nonce: number
  timestamp: number
  dependsOn: readonly string[]
}>

/** All input must already have been independently cryptographically verified
 * and admitted against the same committed state. Only distinct-sender native
 * transfers are batched: each spends funds already available before the block,
 * and all dependencies are already committed. Other methods may mutate shared
 * membership/escrow/registry state and are conservatively selected singly
 * until an authoritative pre-journal execution simulator is available.
 * Preserve the old lexicographic first-ID scheduling preference and do not
 * reorder pending operations across a stateful transaction in that order. */
export function h3SelectReadyBatch<T extends ReadyTransaction>(
  pending: readonly T[], height: bigint, committed: ReadonlySet<string>, nonceOf: (account: string) => number
): readonly T[] {
  if(height===0n)return []
  if(height<0n)throw new TypeError('Invalid H3 proposal height')
  const ordered=[...pending].sort((a,b)=>a.id<b.id?-1:a.id>b.id?1:0)
  const ready=ordered.filter(tx=>!committed.has(tx.id)&&tx.nonce===nonceOf(tx.from)+1&&tx.dependsOn.every(id=>committed.has(id)))
  const first=ready[0]
  if(!first)return []
  if(first.method!=='transfer')return [first]
  const batch:T[]=[]
  const ids=new Set<string>(),senders=new Set<string>()
  for(const tx of ready){
    if(batch.length===PQ_H3_MAX_BLOCK_TRANSACTIONS||tx.method!=='transfer')break
    if(ids.has(tx.id)||senders.has(tx.from))continue
    ids.add(tx.id);senders.add(tx.from);batch.push(tx)
  }
  return batch
}

/** Preserve existing logical timestamp semantics, not local wall-clock time.
 * Every included transaction timestamp must be covered by the signed block. */
export function h3ProposalTimestamp(parentTimestamp: number, transactions: readonly Pick<ReadyTransaction,'timestamp'>[]): number {
  const timestamp=Math.max(parentTimestamp+1,...transactions.map(tx=>tx.timestamp))
  if(!Number.isSafeInteger(timestamp)||timestamp<0)throw new TypeError('Invalid H3 proposal timestamp')
  return timestamp
}
