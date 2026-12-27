/**
 * EXPERIMENTAL, TEST-ONLY clean-room sharing/recovery kernel inspired by
 * Silk's Mulberry bAVSS-PO (IACR ePrint 2026/2021, sections III–IV, Appendix A).
 * https://opencryptology.org/2026/2021
 * This is not a full bAVSS protocol, certified randomness beacon, or audited
 * implementation. No production export, transport, storage, or signing API.
 * Secret BigInt arithmetic is not constant-time. Use synthetic data only.
 */
import { sha512 } from '@noble/hashes/sha2.js'
import { shake256 } from '@noble/hashes/sha3.js'
import { bytesToHex, hexToBytes } from '@noble/hashes/utils.js'

const P = (1n << 521n) - 1n
const WIDTH = 66
const HASH = 64
const REPETITIONS = 2
const MAX_MEMBERS = 128
const MAX_BATCH = 64
const enc = new TextEncoder()
const mod = (x: bigint) => (x % P + P) % P
const u32 = (n: number) => {
  const b = new Uint8Array(4); new DataView(b.buffer).setUint32(0, n, false); return b
}
const cat = (parts: Uint8Array[]) => {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0)); let off = 0
  for (const p of parts) { out.set(p, off); off += p.length }
  return out
}
// All fields and domains are separately length-delimited; no ambiguous concat.
const frame = (tag: string, ...parts: Uint8Array[]) => cat([enc.encode('leofcoin:mulberry-research:v1'), ...[enc.encode(tag), ...parts].flatMap(p => [u32(p.length), p])])
const hash = (tag: string, ...parts: Uint8Array[]) => sha512(frame(tag, ...parts))
const exactHex = (value: unknown, bytes: number) => typeof value === 'string' && value.length === bytes * 2 && /^[0-9a-f]+$/.test(value)
const fixedBytes = (value: unknown, bytes: number) => {
  if (!exactHex(value, bytes)) throw new Error('noncanonical hex'); return hexToBytes(value as string)
}
const fieldHex = (x: bigint) => mod(x).toString(16).padStart(WIDTH * 2, '0')
const readField = (x: unknown) => {
  if (!exactHex(x, WIDTH)) throw new Error('noncanonical field encoding')
  const v = BigInt(`0x${x}`); if (v >= P) throw new Error('field encoding out of range'); return v
}
const fieldBytes = (x: unknown) => hexToBytes(fieldHex(readField(x)))
const sample = (bytes: Uint8Array) => {
  // Mask to exactly 521 bits, then reject the single out-of-range value.
  bytes[0] &= 1; const value = BigInt(`0x${bytesToHex(bytes)}`); return value < P ? value : undefined
}
const randomField = () => {
  for (;;) { const b = crypto.getRandomValues(new Uint8Array(WIDTH)); const v = sample(b); b.fill(0); if (v !== undefined) return v }
}
const poly = (degree: number) => Array.from({ length: degree + 1 }, randomField)
const evaluate = (coefficients: bigint[], x: bigint) => {
  let value = 0n; for (let i = coefficients.length - 1; i >= 0; --i) value = mod(value * x + coefficients[i]); return value
}
const asField = (coefficients: bigint[]) => coefficients.map(fieldHex)
const exactKeys = (x: unknown, keys: string[]) => !!x && typeof x === 'object' && !Array.isArray(x) && Object.keys(x).sort().join(',') === [...keys].sort().join(',')

// The caller supplies the independently recognized session, epoch, dealer and
// committee size. Index is the 1-based position in the canonical committee.
export type ShareContext = { sessionId: string; epoch: string; dealer: number; members: number; batchSize: number }
type Slot = { value: string; masks: string[]; nonce: string }
export type PrivateRow = { receiver: number; slots: Slot[] }
export type Opening = { receiver: number; slot: number; value: string; nonce: string }
export type Transcript = { context: ShareContext; root: string; leaves: string[][]; responses: string[][][] }

const validateContext = (c: ShareContext) => {
  if (!exactKeys(c, ['sessionId', 'epoch', 'dealer', 'members', 'batchSize']) || !exactHex(c.sessionId, 32) ||
    typeof c.epoch !== 'string' || !/^[1-9][0-9]{0,19}$/.test(c.epoch) || BigInt(c.epoch) > 0xffffffffffffffffn ||
    !Number.isInteger(c.members) || c.members < 4 || c.members > MAX_MEMBERS ||
    !Number.isInteger(c.dealer) || c.dealer < 1 || c.dealer > c.members ||
    !Number.isInteger(c.batchSize) || c.batchSize < 1 || c.batchSize > MAX_BATCH) throw new Error('invalid research context')
  return Math.floor((c.members - 1) / 3)
}
const contextBytes = (c: ShareContext) => frame('context', fixedBytes(c.sessionId, 32), enc.encode(c.epoch), u32(c.dealer), u32(c.members), u32(c.batchSize))
const matchesContext = (actual: ShareContext, expected: ShareContext) => {
  validateContext(actual); validateContext(expected)
  return bytesToHex(contextBytes(actual)) === bytesToHex(contextBytes(expected))
}
const challenge = (c: ShareContext, root: Uint8Array, slot: number, repetition: number) => {
  // SHAKE256 expansion with rejection sampling, independently domain-bound
  // to the already fixed root, slot and repetition. No modulo-bias mapping.
  for (let retry = 0; retry < 256; retry++) {
    const value = sample(shake256(frame('challenge', contextBytes(c), root, u32(slot), u32(repetition), u32(retry)), { dkLen: WIDTH }))
    if (value !== undefined) return value
  }
  throw new Error('field challenge unavailable')
}
const leaf = (c: ShareContext, receiver: number, slot: number, s: Slot) => {
  if (!exactKeys(s, ['value', 'masks', 'nonce']) || !Array.isArray(s.masks) || s.masks.length !== REPETITIONS) throw new Error('invalid private slot')
  return hash('leaf', contextBytes(c), u32(receiver), u32(slot), fixedBytes(s.nonce, HASH), fieldBytes(s.value), ...s.masks.map(fieldBytes))
}
// Position- and count-bound padded binary tree. Two levels: slot leaves per
// receiver, then receiver roots. Padding never reuses a real leaf.
const merkle = (tag: string, leaves: Uint8Array[]) => {
  const count = leaves.length; let size = 1; while (size < count) size *= 2
  let level: Uint8Array[] = Array.from({ length: size }, (_, i) => i < count ? hash(`${tag}:leaf`, u32(count), u32(i), leaves[i]) : hash(`${tag}:empty`, u32(count), u32(i)))
  let height = 0
  while (level.length > 1) {
    const next: Uint8Array[] = []
    for (let i = 0; i < level.length; i += 2) next.push(hash(`${tag}:node`, u32(count), u32(height), u32(i / 2), level[i], level[i + 1]))
    level = next; height++
  }
  return level[0]
}
const merkleRoot = (table: string[][]) => merkle('receivers', table.map(row => merkle('slots', row.map(v => fixedBytes(v, HASH)))))

/** Generate a synthetic dealer transcript. Private rows are never broadcast. */
export const makeResearchDealer = (context: ShareContext) => {
  const t = validateContext(context)
  const f = Array.from({ length: context.batchSize }, () => poly(t))
  const g = f.map(() => Array.from({ length: REPETITIONS }, () => poly(t)))
  const privateRows: PrivateRow[] = Array.from({ length: context.members }, (_, index) => {
    const receiver = index + 1; const x = BigInt(receiver)
    return { receiver, slots: f.map((coefficients, k) => ({
      value: fieldHex(evaluate(coefficients, x)), masks: g[k].map(p => fieldHex(evaluate(p, x))),
      nonce: bytesToHex(crypto.getRandomValues(new Uint8Array(HASH)))
    })) }
  })
  const leaves = privateRows.map(row => row.slots.map((s, k) => bytesToHex(leaf(context, row.receiver, k + 1, s))))
  const root = merkleRoot(leaves)
  const responses = f.map((coefficients, k) => g[k].map((mask, rho) => {
    const theta = challenge(context, root, k + 1, rho + 1)
    return asField(coefficients.map((a, i) => mod(theta * a + mask[i])))
  }))
  const transcript: Transcript = { context: { ...context }, root: bytesToHex(root), leaves, responses }
  return { transcript, privateRows, syntheticSecrets: f.map(p => fieldHex(p[0])) }
}

const validateTranscript = (transcript: Transcript, expected: ShareContext) => {
  const t = validateContext(expected)
  if (!exactKeys(transcript, ['context', 'root', 'leaves', 'responses']) || !matchesContext(transcript.context, expected) ||
    !exactHex(transcript.root, HASH) || !Array.isArray(transcript.leaves) || transcript.leaves.length !== expected.members ||
    !transcript.leaves.every(row => Array.isArray(row) && row.length === expected.batchSize && row.every(v => exactHex(v, HASH))) ||
    !Array.isArray(transcript.responses) || transcript.responses.length !== expected.batchSize ||
    !transcript.responses.every(slot => Array.isArray(slot) && slot.length === REPETITIONS &&
      slot.every(response => Array.isArray(response) && response.length === t + 1))) throw new Error('invalid transcript dimensions/context')
  const h = transcript.responses.map(slot => slot.map(p => p.map(readField)))
  const root = merkleRoot(transcript.leaves)
  if (bytesToHex(root) !== transcript.root) throw new Error('transcript commitment mismatch')
  return { t, root, h }
}

/** Bind the complete validated public transcript, including masked response coefficients.
 * This is only the digest a future durable approval protocol would authenticate. */
export const researchTranscriptDigest = (transcript: Transcript, expected: ShareContext): string => {
  const checked = validateTranscript(transcript, expected)
  return bytesToHex(hash('public-transcript', contextBytes(expected), checked.root,
    ...transcript.leaves.flat().map(v => fixedBytes(v, HASH)),
    ...transcript.responses.flat(2).map(fieldBytes)))
}

/** Verify every slot in one's private row before any later approval is possible. */
export const verifyResearchRow = (transcript: Transcript, row: PrivateRow, expected: ShareContext): boolean => {
  try {
    const { root, h } = validateTranscript(transcript, expected)
    if (!exactKeys(row, ['receiver', 'slots']) || !Number.isInteger(row.receiver) || row.receiver < 1 || row.receiver > expected.members ||
      !Array.isArray(row.slots) || row.slots.length !== expected.batchSize) return false
    const x = BigInt(row.receiver)
    return row.slots.every((s, k) => {
      if (bytesToHex(leaf(expected, row.receiver, k + 1, s)) !== transcript.leaves[row.receiver - 1][k]) return false
      const v = readField(s.value)
      return s.masks.every((w, j) => evaluate(h[k][j], x) === mod(readField(w) + challenge(expected, root, k + 1, j + 1) * v))
    })
  } catch { return false }
}

/** An opening reveals only one slot. Live code must wait for finalized epoch/round authorization. */
export const researchOpening = (row: PrivateRow, slot: number): Opening => {
  if (!Number.isInteger(slot) || slot < 1 || slot > row.slots.length) throw new Error('invalid opening slot')
  return { receiver: row.receiver, slot, value: row.slots[slot - 1].value, nonce: row.slots[slot - 1].nonce }
}
const verifyOpening = (transcript: Transcript, opening: Opening, expected: ShareContext, expectedSlot: number,
  checked: ReturnType<typeof validateTranscript>): bigint | undefined => {
  try {
    if (!exactKeys(opening, ['receiver', 'slot', 'value', 'nonce']) || !Number.isInteger(opening.receiver) ||
      opening.receiver < 1 || opening.receiver > expected.members || opening.slot !== expectedSlot) return
    const value = readField(opening.value); const x = BigInt(opening.receiver)
    const masks = checked.h[expectedSlot - 1].map((p, j) => fieldHex(evaluate(p, x) - challenge(expected, checked.root, expectedSlot, j + 1) * value))
    const committed = leaf(expected, opening.receiver, expectedSlot, { value: opening.value, masks, nonce: opening.nonce })
    if (bytesToHex(committed) === transcript.leaves[opening.receiver - 1][expectedSlot - 1]) return value
  } catch { /* malformed opening is not a share */ }
}
// Denominators depend solely on public, distinct receiver indices.
const inverse = (a: bigint) => {
  let b = mod(a); if (b === 0n) throw new Error('duplicate field point'); let e = P - 2n; let r = 1n
  while (e) { if (e & 1n) r = mod(r * b); b = mod(b * b); e >>= 1n } return r
}
const atZero = (points: [number, bigint][]) => {
  let result = 0n
  for (const [i, value] of points) {
    let numerator = 1n; let denominator = 1n
    for (const [j] of points) if (i !== j) { numerator = mod(numerator * -BigInt(j)); denominator = mod(denominator * BigInt(i - j)) }
    result = mod(result + value * numerator * inverse(denominator))
  }
  return result
}

/** Recover one synthetic dealer secret, not a random beacon output or certificate. */
export const recoverResearchSlot = (transcript: Transcript, openings: Opening[], expected: ShareContext, slot: number): string | undefined => {
  try {
    const checked = validateTranscript(transcript, expected)
    if (!Number.isInteger(slot) || slot < 1 || slot > expected.batchSize || !Array.isArray(openings) || openings.length > expected.members) return
    const points = new Map<number, bigint>()
    for (const opening of openings) {
      const verified = verifyOpening(transcript, opening, expected, slot, checked)
      if (verified !== undefined && !points.has(opening.receiver)) points.set(opening.receiver, verified)
    }
    if (points.size < checked.t + 1) return
    return fieldHex(atZero([...points].sort(([a], [b]) => a - b).slice(0, checked.t + 1)))
  } catch { return undefined }
}
