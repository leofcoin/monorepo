/** Test-only Silk-style composition of the independently tested research kernels.
 * This does NOT implement BFT epoch finalization, durable approval/release locks,
 * AVSS transport or public transcript retrieval, and is not a production beacon.
 * The selected transcripts MUST be supplied by an independently finalized fixture.
 */
import { sha256, sha512 } from '@noble/hashes/sha2.js'
import { bytesToHex, hexToBytes } from '@noble/hashes/utils.js'
import { PQ_NETWORK, PQ_SIGNATURE_BYTES, pqPublicKey, verifyPqDigest } from '@leofcoin/lib/pq'
import { researchTranscriptDigest, recoverResearchSlot, type Opening, type Transcript } from './pq-mulberry.ts'

const enc = new TextEncoder()
const P = (1n << 521n) - 1n
const wide = (x: unknown): x is string => typeof x === 'string' && /^[0-9a-f]{128}$/.test(x)
const dec = (x: unknown): x is string => typeof x === 'string' && /^[1-9][0-9]{0,19}$/.test(x) && BigInt(x) <= 0xffffffffffffffffn
const canonical = (tuple: unknown[]) => enc.encode(JSON.stringify(tuple))
export type EpochFixture = {
  chainId: string; sessionId: string; epoch: string; batchSize: number; committee: string[]
}
export type SelectedDealer = { dealer: number; digest: string }
export type ResearchApproval = { validator: string; signature: string }
export type ResearchContribution = { transcript: Transcript; approvals: ResearchApproval[]; openings: Opening[] }
export type ResearchBeaconResult = { tau: string; output: string; slot: number }

const checkEpoch = (epoch: EpochFixture) => {
  if (!/^lfc:[0-9a-f]{64}$/.test(epoch.chainId) || !/^[0-9a-f]{64}$/.test(epoch.sessionId) || !dec(epoch.epoch) ||
    !Number.isInteger(epoch.batchSize) || epoch.batchSize < 1 || epoch.batchSize > 64 ||
    !Array.isArray(epoch.committee) || epoch.committee.length < 4 || epoch.committee.length > 128) throw new Error('invalid epoch fixture')
  let previous: string | undefined
  for (const address of epoch.committee) { pqPublicKey(address); if (previous !== undefined && previous >= address) throw new Error('noncanonical committee'); previous = address }
  return Math.floor((epoch.committee.length - 1) / 3)
}
const epochTuple = (e: EpochFixture) => [PQ_NETWORK, e.chainId, e.sessionId, e.epoch, String(e.batchSize), e.committee]
export const researchSelectionDigest = (epoch: EpochFixture, selected: SelectedDealer[]) => {
  const t = checkEpoch(epoch)
  if (!Array.isArray(selected) || selected.length !== t + 1) throw Error('invalid selection')
  let previous = 0
  for (const entry of selected) {
    if (!entry || Object.keys(entry).sort().join(',') !== 'dealer,digest' || !Number.isInteger(entry.dealer) || entry.dealer <= previous || entry.dealer > epoch.committee.length || !wide(entry.digest)) throw Error('invalid selection')
    previous = entry.dealer
  }
  return bytesToHex(sha512(canonical(['leofcoin:mulberry-research-epoch:v1', ...epochTuple(epoch), selected.map(e => [String(e.dealer), e.digest])])))
}

const contextFor = (epoch: EpochFixture, dealer: number) => ({ sessionId: epoch.sessionId, epoch: epoch.epoch,
  dealer, members: epoch.committee.length, batchSize: epoch.batchSize })
export const researchApprovalDigest = (epoch: EpochFixture, dealer: number, publicDigest: string) => {
  checkEpoch(epoch)
  if (!Number.isInteger(dealer) || dealer < 1 || dealer > epoch.committee.length || !wide(publicDigest)) throw new Error('invalid approval fixture')
  // 32-byte signing preimage is a limitation of the current experimental wallet.
  return sha256(canonical(['leofcoin:mulberry-research-approval:v1', ...epochTuple(epoch), String(dealer), publicDigest]))
}
const checkApprovals = (epoch: EpochFixture, dealer: number, publicDigest: string, approvals: ResearchApproval[], quorum: number) => {
  if (!Array.isArray(approvals) || approvals.length !== quorum) return false
  let previous: string | undefined
  const members = new Set(epoch.committee)
  for (const approval of approvals) {
    if (!approval || Object.keys(approval).sort().join(',') !== 'signature,validator' || !members.has(approval.validator) ||
      (previous !== undefined && previous >= approval.validator) || typeof approval.signature !== 'string' ||
      approval.signature.length !== PQ_SIGNATURE_BYTES * 2 || !/^[0-9a-f]+$/.test(approval.signature)) return false
    previous = approval.validator
  }
  const digest = researchApprovalDigest(epoch, dealer, publicDigest)
  return approvals.every(approval => verifyPqDigest(approval.validator, hexToBytes(approval.signature), digest, epoch.chainId))
}

/** Derive one output only for the exact canonically ordered, independently
 * finalized dealer selection supplied to this synthetic fixture. No fallback,
 * no subset replacement, no RNG or network activity during reconstruction. */
export const recoverResearchBeacon = (epoch: EpochFixture, round: string, selected: SelectedDealer[], contributions: ResearchContribution[]): ResearchBeaconResult | undefined => {
  try {
    const t = checkEpoch(epoch); const quorum = epoch.committee.length - t
    if (!dec(round) || (BigInt(round) - 1n) / BigInt(epoch.batchSize) + 1n !== BigInt(epoch.epoch) ||
      !Array.isArray(selected) || selected.length !== t + 1 || !Array.isArray(contributions) || contributions.length !== selected.length) return
    const slot = Number((BigInt(round) - 1n) % BigInt(epoch.batchSize)) + 1
    const tau = researchSelectionDigest(epoch, selected)
    let total = 0n
    for (let i = 0; i < selected.length; i++) {
      const entry = selected[i], source = contributions[i]
      const ctx = contextFor(epoch, entry.dealer)
      if (researchTranscriptDigest(source.transcript, ctx) !== entry.digest || !checkApprovals(epoch, entry.dealer, entry.digest, source.approvals, quorum)) return
      const recovered = recoverResearchSlot(source.transcript, source.openings, ctx, slot)
      if (recovered === undefined) return
      total = (total + BigInt(`0x${recovered}`)) % P
    }
    const output = bytesToHex(sha512(canonical(['leofcoin:mulberry-research-output:v1', ...epochTuple(epoch), round, tau, total.toString(16).padStart(132, '0')])))
    return { tau, output, slot }
  } catch { return undefined }
}
