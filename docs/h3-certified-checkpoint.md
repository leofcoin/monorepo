# Certified state restart (implementation candidate, public activation unset)

The existing public chain, genesis, wallet addresses, v1 block IDs, producer and
finality signatures, and gateway activation at height 5420 remain unchanged.
No public checkpoint root or activation height has been configured. The
checkpoint is a separately versioned quorum-attested **post-execution** state
certificate, not a reinterpretation of a historical block or an unsigned state
file. Test fixtures generate separate local, disposable synthetic history only;
no second public chain is required.

## Independent trust root and epoch certificates

The first checkpoint root is an explicitly selected already-finalized public
**epoch-final** block *after* gateway activation and coordinated qualification.
It is derived from actual independently replayed history and the authenticated
next-height membership roster, not from a snapshot or peer assertion. Review
height, block ID, chain, next roster and deterministic root ID with independent
operators/verifiers before embedding the exact public root ID and height in a
later release. `H3_PUBLIC_CHECKPOINT_ACTIVATION_HEIGHT` and
`H3_PUBLIC_CHECKPOINT_ROOT_ID` are both undefined until that review. The
normal public node ignores the synthetic process-start fixture pin. Existing
state, finality and gateway functionality are unaffected by absence of sidecars.

`h3-post-state-checkpoint:v1` binds chain, independent epoch anchor ID, target
height and old v1 block ID, signing epoch/roster digest, next roster digest and
four canonical public keys, state schema, exact state byte length/count and
SHA3-512 indexed chunk Merkle root. The three distinct ML-DSA-87 signatures are
under the authenticated *previous* roster, using the explicit checkpoint
validator-contract purpose, never the wallet's transaction/general signing
path. Deterministic certificate ID commits the descriptor, not whichever
three valid signatures happened to arrive. An epoch-end certificate advances
trust to its next roster; intermediate checkpoints cannot rotate it. Missing
or altered historical transitions, wrong-root or cross-chain proof, duplicate
or foreign signers, noncanonical chunks, conflicting known floor and rollback
are rejected. An optional missing sidecar never blocks ordinary v1 finality.

The regular discovered validator driver creates sidecar votes immediately
after actual durable finality. The signing journal first synchronously reserves
one immutable descriptor per chain/account/height and persists the exact
signature before it may leave the journal. Only actual independently executed
current state or a privately branded independently reconstructed historical
state can sign. If quorum collection misses an epoch or an operator restarts,
an isolated historical worker reconstructs it from a prior certified checkpoint
and tail (otherwise genuine full replay), outside live voting/ledger locks;
there is no skipping a missing trust transition. Validators can also adopt a
newer fully authenticated sidecar from existing peers. A stale/invalid
checkpoint never grants validator, transfer or gateway authority. Live wallet
and gateway freshness still requires the separate current authenticated
quorum challenge.

## Durable synchronization and state restore

All state includes canonical native contracts and balances, complete nonce and
committed transaction ID set, execution metadata and counters, bonded/exit
membership, immutable deployed records, and complete active gateway registry.
The real isolated Machine first authenticates independent root/epoch chain,
then verifies each bounded 128 KiB indexed chunk, rechecks canonical complete
state and old target producer/body/finality, validates native token
conservation/immutable fields, membership stake/escrow and key bindings,
nonce/dependency metadata, source-derived immutable record state and nonexpired
canonical gateway registry. Restore reconstructs the pinned native contract
through its existing isolated constructor, not arbitrary supplied code; the
whole resulting state must byte-match the signed commitment. Only then can
normal independent certified tail execution resume. Failed import discards
the worker and falls back to genuine replay; it never sets a trusted-local flag.

Native observer checkpoints use separate owner-only generation files, atomic
synced link and retain at most two checkpoint generations. Browser IndexedDB
uses an atomic monotonic transaction; native validator LevelDB stores synced
checkpoint cache under its existing exclusive database lock. All original
certified blocks/receipts remain preserved. A checkpoint is useful only when
the exact target record exists in an existing independently verifiable
contiguous local archive. New users without such local history still perform
full authenticated genesis-prefix sync: no peer can supply a self-trusted root.
The existing authenticated PQ peer link has bounded offer/certificate-batch
and chunk request frames, opportunistically fetched without blocking normal
sync, wallet freshness, or submission. Other old peers remain compatible.

Restart independently checks target-certified hash-linked historical header
ancestry and exact body transaction IDs with a lightweight archive walk,
without reexecuting old VM state or every old PQ producer/precommit signature.
It verifies only real nonempty admission/transaction signatures when deriving
historical roster/projection. The browser explorer identifies pre-checkpoint
rows as checkpoint-authenticated ancestry, does not claim individual previous
validator signatures were separately rechecked, and preserves normal certified
signers on the target and verified tail. Raw historical records can still be
served to peers; receiving nodes independently verify their proofs. No raw
archive certificate is promoted to a local signature-verification brand.

The proof cache reuses an exact previously verified prefix only via a private
in-process brand and matching certificate digests. Across restart, the entire
compact epoch-proof chain from the independent pinned root is independently
verified. This means the original synthetic 121 ms isolated importer benchmark
is **not** a production startup latency guarantee: disk ancestry, proof chain,
state size and uncheckpointed tail all matter. Local resource ceilings (64 MiB
state, 64 MiB proof cache, 128 MiB artifact, 128 KiB/chunk) fail safely to
normal history verification; these are not chain lifetime limits. Long-lived
production systems will need separately reviewed segmented proof and state
storage, authenticated rolling weak-subjectivity roots, and possibly a more
compact certified roster-continuity proof rather than one proof per epoch.

## Trust, rollback and operational constraints

An old rotating stake quorum whose keys are compromised after leaving can
attempt a long-range alternate history. This version does not claim perpetual
trustless bootstrap or malicious whole-disk rollback resistance with no
protected configuration. A release-pinned independently reviewed root and
local monotonic checkpoint/ledger/journal floors bind known history, and live
current quorum evidence still gates spends and gateway access. If independently
protected recent trusted roots are required, establish them under explicitly
approved weak-subjectivity/rollback policy; do not infer them from an artifact
or simply trust a Star. IndexedDB cannot protect against an attacker who
controls the entire browser profile or signed code. Keep finalized history and
validator double-sign state for disaster recovery; never restore a signing
journal from a state checkpoint. Mainnet is not authorized by this implementation.

Explicit operator storage tools `compact-journal <finalized height>` and
`reclaim-journal-disk` are available in the discovered validator shell. They
are not automatic. Under both the exclusive journal queue and independently
verified ledger queue, prune only finalized historical duplicate vote/body/
lock/valid/outbox payloads, with exact monotonic certified block and next roster
floor committed atomically in synced bounded batches. Preserve all finalized
ledger records, the current unresolved signing height, historical height/enter
reservations and checkpoint decisions/signatures. On every journal reopen,
verify that floor against real ledger history; reject rollback/conflict. Disk
reclaim is explicit separate LSM maintenance and needs temporary space. Never
compact live server journals until release-qualified, backed up as appropriate
and coordinated with the operator. No server compaction has been performed.

Idle scheduling creates no heartbeat blocks when there is no useful certified
work, advances membership/unbonding at the existing fast cadence, preserves
scheduled gateway activation and active height-based lease progress at the
existing slow cadence, and immediately wakes for real transactions or recovered
rounds. Conservative batching includes up to the existing eight independently
ready distinct-sender native transfers; stateful operations remain singleton
until an authoritative batch admission simulator exists. No consensus block
format or genesis change.

## Reproducible qualification and release gates

- Exact typed wallet candidate 10.2.0 adds checkpoint signing with full
  canonical descriptor/count/length/next-key digest checks. No change to
  prior signatures, identities, encrypted profiles or restoration formats.
- `node --test packages/lib/test/pq-h3-checkpoint.test.js
  packages/chain/test/unit/pq-h3-checkpoint-journal.test.js` runs real PQ
  rotating roster and four independent Machine/journal integration, exact
  durable retry, missed historical epoch recovery, native Swarm peers
  transferring bounded certificates/chunks, native validator and observer
  restart, corrupt artifact fallback, independent exact state and certified
  tail comparisons. Set `LEOFCOIN_H3_CHECKPOINT_WALLET_CANDIDATE` to the
  qualified 10.2.0 package to require actual wallet signing.
- The actual Chromium fixture uses the same browser replica, Machine and
  IndexedDB with an explicitly pinned synthetic root only in isolated
  generated outputs; ordinary generated lib/workers are restored before
  Chrome runs. Build only on a dedicated test runner, never concurrently with
  release builds. The exact test validates old archive evidence labels,
  identical state after restart and corruption fallback with unchanged
  certified block/balance. No tracked production trust override is provided.
- `packages/chain/test/unit/pq-h3-production-policy.test.ts` and
  `pq-h3-journal-compaction.test.ts` cover actual bounded LevelDB compaction,
  crash/lost response and monotonic floor, idle/activation/batching rules;
  existing real five-validator admission, partition, restart and wake tests
  and actual wallet journal/Star-reconnect regressions remain required.
- Before public activation: pin exact qualified wallet 10.2.0 registry tar,
  bump and publish genuinely affected lib/workers/chain/endpoints/launcher
  and browser build dependency graph, clean isolated fresh install/audit and
  hosted validation. Verify unchanged old certified public history and gateway
  activation at 5420, current live quorum and all exact upgraded validators;
  select a separately agreed future certified epoch root and embed its exact
  ID/height, then test mixed-version peer fallback, actual public existing
  node restart, wallet transfer/validator/gateway freshness, corrupted cache,
  long-range/rollback threat model and explicit activation. No reset or second
  public test chain, no automated public activation, no mainnet without an
  independent security/consensus audit.
