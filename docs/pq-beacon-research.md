# Experimental TypeScript post-quantum beacon research

**The beacon is a required prelaunch deliverable.** This implementation is an
isolated research proof of concept, not a production-ready randomness service.
It does not activate contract randomness or authorize public mainnet launch.
Do not use the test kernels or synthetic fixtures with actual funds or keys.

## Why Silk rather than threshold ML-DSA or a signature hash

- [Silk/Mulberry, IACR ePrint 2026/2021](https://opencryptology.org/2026/2021):
  deterministic partially synchronous beacon, hash-based batched asynchronous
  verifiable secret sharing with partial output, fixed committee with Byzantine
  threshold. This matches the intended canonical ledger model better than
  a Monte Carlo protocol with a nonzero disagreement probability. See the
  sharing construction in sections III–IV, release verification in section V-C,
  and the security parameter bounds in Appendix A.
- [HashRand, ACM CCS 2024](https://reitermk.github.io/papers/2024/CCS1.pdf):
  attractive hash-based PQ construction, but the Monte Carlo termination model
  requires extra care for deterministic canonical ledger finality. The author
  implementation [hashrand-rs](https://github.com/akhilsb/hashrand-rs) is a research
  prototype, not a reviewed production dependency, and its repository did not
  expose a project license when checked.
- [Rubato, ePrint 2025/1041](https://opencryptology.org/2025/1041): integrated
  asynchronous consensus and batched secret sharing is promising, but its
  [Rust research prototype](https://github.com/linghe-yang/rubato-rs) explicitly
  does not target production. The reviewed revision
  `9198cbbef0512f3dc5eb5927471d34d4eb2cd14c` had a classical default build,
  prestandard Dilithium in its alternate PQ build, and a message-authentication
  path that did not stop processing after a failed MAC check. It was not run or
  copied into Leofcoin.

The author-linked [Silk prototype](https://github.com/hby-star/Silk-Implementation)
was inspected at `7238c4183b7f055962ac3acc47c8115918ddb920` (no project-wide
redistribution license found). Its benchmark derives participant keys and dealer
entropy from a common seed and uses raw TCP without the private authenticated
channel required by the proof. Neither the prototype nor its code is vendored.
The Leofcoin research implementation is original TypeScript based on the
published construction, not a byte-compatible port. No Rust toolchain was
installed just to run these unreviewed prototypes.

TypeScript fits the existing Node/browser architecture and uses the existing
Noble hash/ML-DSA implementations. Use a reviewed constant-time field library
(or Rust/WASM if appropriate) before holding secrets in a production protocol;
JavaScript BigInt does not guarantee constant-time behavior or memory erasure.
Performance, memory and bandwidth must be measured, not inferred from language.

## What the repository currently tests

- `packages/chain/test/research/pq-mulberry.ts`: original research sharing kernel
  with degree-t polynomials, two independently masked response polynomials,
  position-bound two-layer Merkle commitments, SHA-512 transcript binding,
  SHAKE256 challenge expansion with field rejection sampling, exact finite-field
  encoding, private-row verification, opening validation and interpolation of
  **t+1 distinct verified shares**. A malformed opening does not count. The
  bounded Mersenne prime field is 2^521−1, 64-byte nonces and hash material,
  ≤128 members and ≤64 slots. These choices target the paper's stated sharing
  inequalities but are research parameters, not a proof of system-wide security.
- `packages/chain/src/consensus/pq-beacon-release.ts`: unexported, unwired public
  certificate verifier. Requires trusted chain/session/epoch/round, committee,
  and `tau` context independent of the proof; exactly n−t unique canonically
  sorted valid ML-DSA-87 release signatures; 64-byte output and `tau`; no classical
  fallback. It attests to matching quorum signatures, not to the quality of
  randomness or validity of the ledger's finality. Existing 32-byte signing
  preimages still limit overall security.
- `packages/chain/test/research/pq-beacon-flow.ts`: synthetic composition test.
  Four independent genuine PQ identities verify shares, sign approval digests,
  reconstruct from differing t+1 holder subsets, combine exactly t+1 *pinned*
  certified dealers, and generate matching output and a verified release
  certificate. Different rounds use separate shared values. A missing certified
  dealer, tampered transcript, duplicate approval, insufficient release quorum,
  foreign chain or incorrect round fails closed. The selected dealer set is
  supplied by an independently prepared fixture, **not by a real BFT protocol**.

- `packages/chain/test/research/pq-beacon-journal.ts`: Node-only synthetic
  persistent signing reservation, using a synced private temporary record and
  atomic non-overwriting hard link, followed by directory sync. Competing
  conflicting digests cannot both reserve; a restart may repeat only the exact
  canonical digest. A corrupt record fails closed. For a higher round the
  fixture checks the prior local reservation and matching genuine quorum release
  certificate first. This is not a production journal and does not itself prove
  prior local reconstruction, persist encrypted rows, implement browser storage,
  or establish finality.

Run `npm run build:core`, then the four focused test files:

```
cd packages/chain
node --test test/unit/pq-mulberry-research.test.js test/unit/pq-beacon-release.test.js test/unit/pq-beacon-flow-research.test.js test/unit/pq-beacon-journal-research.test.js
```

The share and release kernels were also tested from statically browser-targeted
bundles in Node (not a real browser). A separate opt-in four-process experiment
now uses the standard pinned native PQ-TLS capability with independent synthetic
ledger and TLS keys; each dealer sends only its intended private row to each
mutually authenticated loopback recipient. The coordinator receives public
transcripts, approvals and releases, never private shares. Before a simulated
finalized selection, peers refuse openings. One participant goes offline after
approval; the remaining three reconstruct from different valid holder subsets,
verify the exact release quorum and reject an incomplete predecessor. After
round one, a second validator is forcibly stopped and restarted from its own
private synthetic directory. It verifies the prior certified transcript and
local durable reservation, reloads and validates its own rows, refuses early
opening or a new selection, then participates in round two with the same pinned
identity. The three remaining validators advance to a distinct matching result.
This restart fixture passed three successive local runs. Start it
from the repository root with:

```
npm run test:e2e:pq-beacon-private
```

This proves a private-channel research flow including synthetic process restart,
not actual BFT finalization, production encrypted row/key persistence, peer
discovery, public-network operation or browser transport. The ledger still has
no activated beacon.

## Canonical prelaunch boundary

The test-only `packages/chain/test/research/pq-beacon-state.ts` reducer binds
synthetic selection and release markers to complete actual block/transaction
bytes, independently supplied canonical chain ancestry/membership and verified
ML-DSA-87 precommit evidence. It requires the exact certified dealer set,
public openings, prior releases and monotonic round/epoch transitions; cold
replay from synced files matches, and missing/torn/corrupt records are rejected.
Five focused tests pass. No live contract implements those original synthetic
marker methods. The separate executed-boundary fixture now deploys a
**test-only commitment sink** through the ordinary signed contract factory
transaction (including the required token approval). Four actual PQ validators
over native lease-gated private TLS execute a selection commitment and then a
release commitment in distinct finalized blocks. The contract stores only two
ordered public commitments and is owned by the synthetic fixture creator; it
does NOT enforce the production dealer/approval protocol.

`packages/chain/test/research/pq-beacon-executed-source.ts` pins the genuine
machine tip and matching durable executed checkpoint and chain marker. It reads
the entire local canonical ancestry and every referenced signed transaction,
derives each vote committee from the validated parent (genesis from the genesis
creator), verifies the actual producer proof and canonical stored ML-DSA-87
quorum certificate, requires the exact deployed contract bytes and a unique
executed deployment, and compares actual contract/checkpoint state with the
ordered marker transactions. The observer derives the anchor from deployment;
no caller-invented prefix is trusted. The research commitment additionally
binds the exact test contract address. Missing bodies/proofs, mismatched
contract, extra/missing or invalid sidecars, and inconsistent checkpoint/tip
fail closed. The test coordinator still holds synthetic private rows and uses
synthetic signer keys for approvals and release; this complements, but does
not replace, the separate independent private-share fixture.

Run the opt-in actual chain fixture after building with the matching local
Swarm and Peernet lease-admission candidates:

```
npm run test:e2e:pq-beacon-canonical
```

All four validators agree only after actual finalized selection/release;
cold observer sync and restart reproduce the executed state and public
research preview. The actual VM refuses injecting even this verified research
preview: `Machine.execute` and the machine worker reject caller-supplied PQ
randomness before mutation. Ordinary execution and legacy test behavior are
unchanged. The preview is never a private key or an activated randomness
service. Portable private `0.12.0` proofs and this honest/fault test are not
an independent Byzantine safety proof, secure distributed AVSS, or a
production beacon implementation.

## Distributed research on actual private validators

The additional test-only `pq-beacon-chain-participant.ts` runs in the actual
private PQ validator processes. Unlike the preceding canonical commitment
fixture, the coordinator does not receive private rows or generate approvals:
it only configures the synthetic trusted ledger/routing roster and receives
public transcript certificates, authorized public openings and release
signatures. Two actual dealers independently generate rows and send each
intended row directly over its peer's authenticated **lease-gated native PQ
TLS** connection. The separate ledger identity signs a canonical binary
test request preimage binding sender, receiver, chain, session, exact
commitment contract, committee, kind and payload. The research frame is
bounded and not a production message schema. Receiver-approved rows are
verified and durably persisted before approval; conflicting records fail
closed. The actual distributed fixture now uses the native encrypted
`pq-beacon-row-vault.ts` boundary: standard Node/OpenSSL AES-256-GCM with
a separate HKDF-SHA512-derived key per exact chain/session/epoch/recipient/
dealer scope, authenticated transcript digest and random 96-bit nonce.
The immutable ciphertext record is published with an fsynced non-overwriting
link. An identical retry authenticates the existing bytes without
re-encryption. Wrong keys, changed context/digest, ciphertext changes,
noncanonical/torn records and conflicting reservations fail closed. No
unauthenticated partial plaintext is returned. The vault receives an
external 256-bit storage master key and never stores it itself. The default
synthetic fixture keeps its test key in a separate private temporary file to
exercise restart. The explicit `--wallet-v8 true` mode instead uses the exact
local MultiWallet v8 provider recovered from public deterministic test seeds,
requires the validated live wallet/chain/account and calls its existing
`deriveBeaconStorageKey()` only for an individual vault operation. The
participant does not retain the derived master between operations; locked,
unbound or mismatched providers and even an existing adjacent master-key file
are rejected rather than substituted. Four actual private validators, a
killed participant recovering encrypted rows, a withheld validator and cold
replay pass without creating any adjacent fixture master key file. This
tests software wallet-derived research custody, not hardened production
custody or a guarantee of full JS secret erasure. Secure key lifecycle,
rollback protection and independent review remain required.

Example (exact locally built v8 package, not an installed legacy fallback):

```
LEOFCOIN_PQ_WALLET_PACKAGE_DIR=/path/to/exact/v8/candidate \
  npm run test:e2e:pq-beacon-distributed -- --wallet-v8 true
```

A participant refuses opening before its own private chain has independently
verified the executed, checkpointed canonical selection and all required
evidence. The fixture kills a real validator after actual finalized selection,
reopens its own directory, replays the canonical selection and requires fresh
local authorization before reopening verified persisted rows. One different
approved validator then withholds by going offline. Three independent actual
validators reconstruct the matching output from different available holder
subsets and durably reserve and sign the release; three remaining chain
validators finalize the real test commitment while the fourth is offline.
Rejoined, cold and restarted observers recover the exact committed public
evidence. The actual VM still rejects research preview injection.

Run the additional opt-in fixture with the matching private PQ TLS/lease SDK
builds:

```
npm run test:e2e:pq-beacon-distributed
```

This is an integrated **research** experiment for one fixed committee and
one round, using known test-only fixture seeds, an owner-submitted
test commitment sink, original unaudited BigInt sharing code, and
encrypted synthetic row storage, including the separately tested explicit
v8 software-wallet-derived key source. It demonstrates genuine process
boundaries and actual canonical finality, not a fully Byzantine-robust
production AVSS/selection or audited cryptographic beacon. Before a live
implementation validate a reviewed canonical system event schema and all
sidecars before signing/applying blocks, define epoch membership and
availability/fault policy, implement encrypted custody and reviewed
constant-time arithmetic, and independently review the entire protocol.
Never activate randomness from a test contract or a caller-provided string.

## Required work before enabling the beacon

1. Adopt a reviewed parameter set and secret arithmetic implementation. Define
   the exact canonical wire format, resource limits, independent key/entropy
   generation, rotation, secret lifecycle and threat assumptions. Obtain
   independent cryptographic review of the clean-room adaptations and prehash
   choices; the paper does not prove a modified implementation by itself.
2. Implement private authenticated share transport using an actual PQ-secure peer
   channel. Implement durable per-session/epoch/dealer approval locks; a node
   signs only after checking every own share and persisting the transcript and
   row. Certify exact n−t distinct members, validate membership, retrieve and
   verify missing public transcripts from qualified holders. Do not distribute
   private rows or openings early. No shared deterministic seed in production.
3. Implement deterministic BFT finalization of exactly t+1 certified dealer
   transcripts before any corresponding output is revealed. Require canonical
   membership snapshots, portable quorum evidence for finality, and durable
   cross-round vote locks/round change. `tau` binds the finalized selection.
   Do not substitute other dealers after selection or skip missing contributions.
4. Release only after local successful reconstruction of **all** selected
   contributions. For each round, durably reserve one matching output before
   signing a release; refuse a second or foreign session/output. Require the
   preceding release certificate and local completion before advancing, including
   across epochs and restart. Epoch reconfiguration must preserve the security
   model; the paper assumes a fixed committee/static corruption.
5. Integrate finalized output and certificate evidence into canonical block
   acceptance and replay/sync, not a process-local RPC or an unverified
   transport event. Derive contract randomness deterministically from the
   agreed prior output and execution identity; the public output must never
   generate cryptographic secret keys. Existing VM fails closed without a
   finalized source. Read-only and replay paths must match canonical execution.
6. Run independent multi-process and browser tests with genuine private channels,
   conflicting proposals, withholding, corrupted shares, crashes between durable
   writes and sends, duplicate delivery, malicious timing, membership changes,
   cold replay, large inputs and performance/load. Include independent security
   review before replacing the mainnet launch gate. Honest synthetic tests and
   an unaudited reference benchmark are not production assurances.
