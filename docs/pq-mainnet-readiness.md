# Post-quantum mainnet readiness

Mainnet has not launched. Develop and validate on disposable, isolated networks
with synthetic keys. There is no live-mainnet migration requirement; the new
mainnet genesis and wallet formats can be selected before launch. Do not equate
passing integration tests or a single standardized algorithm with system-wide
quantum resistance.

## Ledger and consensus

The experimental `leofcoin:pq` chain already uses standardized ML-DSA-87
(FIPS 204) for wallet transactions, validator proposal/prevote/precommit votes,
and producer proofs. The caller selects the verification scheme from a trusted
chain context; it is not selected by the sender's claimed algorithm. PQ addresses
bind the full public key and signatures bind to the chain ID. Classical
networks cannot accept these addresses and PQ verification cannot fall back to
classical signatures.

Use the isolated multi-validator test before changing any wire or signature
format. Require registration through actual transactions, quorum enforcement,
minority partition, recovery, canonical replay and cold observer synchronization.
Run `npm run test:e2e:pq-consensus-runtime` following `npm run build:core`.
The current private PQ protocol (`0.12.0`, separate from Peach `0.9.0`)
requires a detached canonical quorum proof for **every** accepted block,
including height zero. Verified precommit signatures are retained, canonically
encoded, bounded and stored by block hash. The trusted genesis creator is the
initial voter; afterward membership is derived from the validated parent header.
Gossip, canonical application, cold sync, recovery-target setup, and even the
checkpointed replay prefix require the proof. A native LevelDB store uses synced
non-overwriting reservations; the vote journal is separate from the ledger store
and refuses conflicting proposal/prevote/precommit coordinates after restart.
PQ browser validators and in-place PQ ledger clearing are explicitly refused.
Use a fresh dedicated experimental root, not an older `0.9.0`/`0.10.0`/`0.11.0` PQ data root.

The current private PQ protocol adds an append-only, synced round journal,
verified ML-DSA-87 prevote certificates and signed `validRound` proposal
metadata. It retains the exact validated original block and transaction bytes
in the private signing archive. A later proposer can use a prior matching
quorum proof to re-propose the immutable block; a local lock can move to a
different value only with a strictly newer, verified prior prevote quorum.
Timeouts never clear the lock, re-opening a signer restores the entered round
and lock, and a single authenticated future proposal cannot advance its local
round. The certificate verifier separates the original block producer from the
new designated proposer. An old protocol namespace is rejected rather than
silently relabeled.

The current private driver now also implements signed nil prevotes/precommits,
non-overwriting reservation of the same signing coordinate, explicit propose /
prevote / precommit steps, and quorum-based phase timers. Nil never releases a
lock, forms a finality certificate or finalizes a block. Verified votes from
at least f+1 different canonical members at the same higher round permit
catch-up; a single proposer does not. Exact signed wire messages are retained
and fsynced in the private journal before publication, reverified on restart
and periodically retransmitted, including after a network interruption.

The 12-transfer actual four-validator native pinned TLS fixture passed with
mandatory precommit certificates, durable locks, nil after a proposal timeout,
no minority or nil finality, quorum-triggered later round on partition healing,
crash at precommit and restart **before** finality, with byte-identical persisted
signed precommit replay on the same original locked block, cold observer and
exact canonical replay. An independent four-transfer ordinary delay fixture
held round-one precommits and verified a lagging proposer entered that round
durably on authenticated f+1 votes before finality. The signing recovery
driver now completes only the identical fsynced decision when signed outgoing
bytes have not yet been persisted. It revalidates the archived signed proposal,
block and transactions against the canonical tip and eligible committee for
non-nil votes, verifies the exact lock evidence for precommit, and uses the
exact prior-round proof for a reserved proposal. It retains and replays existing
signed bytes unchanged; the completed envelope is fsynced before publication.
Missing or mismatched evidence fails closed. All 323 chain tests passed,
including independent single-validator interruptions before signing each of
proposal, prevote and precommit. Four private PQ-TLS validators also recovered
an interrupted precommit decision before finality, and the cold observer
verified the resulting canonical history. The opt-in private beacon test is
separate. This is honest/faulted runtime evidence, **not an independent
Byzantine safety or liveness proof**.

Remaining consensus release blockers include broader interrupted-reservation
and nil-vote fault coverage, independent review of recovery and locking rules,
durable signer rollback/non-cloning policy, explicit
membership/archive/storage and network resource limits, and independent
model/check of agreement, validity and liveness. The experimental timer has a
bounded timeout cap, future-round window, and recent-round retransmission;
review dependency/transport gossip and reachability under sustained delay,
long outages and realistic validator counts before claiming general liveness.
Follow the published [Tendermint BFT algorithm](https://arxiv.org/abs/1807.04938)
and [consensus specification](https://github.com/tendermint/spec/blob/master/spec/consensus/consensus.md);
never substitute an improvised unlock rule or fabricate a missing signing
record. The protocol and new mainnet genesis must be finalized together,
with cross-profile signature replay reviewed.

Record throughput/latency and memory/bandwidth under realistic validator counts,
including malformed maximum-size inputs. PQ signatures here are 4627 bytes and
the public key is 2592 bytes before serialization.

The current canonical transaction digest is 32 bytes. ML-DSA-87 alone does not
establish NIST category 5 security for the entire ledger: decide the required
system-wide security level and review every canonical hash, signed preimage,
commitment, address/checksum, KDF and encryption key size. If a new hash/signing
format is required, version it explicitly in the wallet, genesis, codecs,
transaction verification, block and vote verification, test vectors and
recovery. Rehashing an existing 32-byte digest to 64 bytes does not restore lost
collision resistance. See NIST's [transition guidance](https://csrc.nist.gov/pubs/ir/8547/final).

The offline `test:pq-standards` check passed 150 pinned NIST ACVP sample
cases across the ML-DSA-87 pure external and ML-KEM-1024 paths. Native
OpenSSL additionally agreed with 45 official signature verification cases,
and cross-verified the actual current Leofcoin chain context in both
directions; native/JS KEM encapsulation and decapsulation interoperate.
The script checks the exact public vector digests from the official
revision and does not change the protocol, choose a fallback or establish
FIPS validation. See [the reproducible evidence](pq-prelaunch-review-evidence.md).
The installed codec names say Keccak-256, but actual canonical message bytes
were independently verified to hash with SHA-256 (32 bytes). A separate
non-activatable test profile now verifies SHA3-512 full encoded content IDs,
pure ML-DSA signatures over full typed canonical preimages, new linked
genesis, two serialized blocks and exact quorum evidence with two
cryptographic implementations and cold offline graph replay. See
[pq-hash-profile-research.md](pq-hash-profile-research.md). It is not executed
by the current runtime. Separate strict research-only SHA3-512 digest
codecs and a local package overlay now pass full-preimage interoperability
and old-codec regression checks; the full versioned message
codec/address/ledger/wallet
migration, security-target decision and independent review remain open.
The separate H2 research wallet subpath now signs all five full framed
purposes, interoperates with native OpenSSL, and preserves a distinct
encrypted recovery/profile binding. Ordinary v8 remains unchanged; no
active validator or user wallet switches to H2. The separate direct H2
genesis library now rebuilds reviewed contract source bytes, full typed
links and canonical manifest against an independently pinned chain ID.
Shared prelaunch/entry-point checks refuse H2 before old discovery or
store setup, including mixed H2 genesis; actual genesis execution and
full active message, VM, quorum, storage and transport migration remain open.
The explicit H2 transaction subpath now signs and verifies complete
canonical chain-bound messages and maintains separate full content,
intent and logical sender/nonce identities. A bounded verified-only
in-memory index rejects same-nonce conflicts (including alternate valid
signatures) and committed nonces supplied from trusted current state.
Actual durable pool, authoritative nonce execution and finality integration
remain open; the H2 namespace is still inactive.
The separate H2 block/phase/quorum verifier now requires exact canonical
bytes and locally certified parent, fixed pinned roster and ordered verified
transaction bodies; full producer and phase signatures, designated proposer
and exactly three ordered distinct precommit proofs are independently
checked. Actual H2 wallet, native verifier, independent certificate bytes
and cold graph agree. This is a fixed-roster cryptographic boundary only:
active execution, membership, round/lock/valid-value state, durable signing
and commit, synchronization and transport migration remain open.
The actual Machine worker now has an explicit fresh H2 transfer-only mode
using independently pinned genesis and typed contract addresses, actual
bundled contracts and independently reverified signed transactions and
certificates. It blocks raw IPC, validates contiguous nonces/dependencies,
executes native token transfers with whole-block rollback and verifies cold
replay in separate built worker processes. This restricted zero-fee/reward
fixture is not production monetary policy, pre-vote execution validation,
general contract deployment, durable execution or active H2 node consensus.
The separate H2 pre-execution path now verifies an exact designated-proposer
message and executes with verified full rollback before certificate creation.
A native-only H2 ledger wrapper serializes real worker execution and
synced non-overwriting block/receipt writes, refuses incompatible roots and
replays the exact certified prefix into a fresh worker, including a real
synthetic crash between durable record and receipt. This is still not
a validator vote/lock state machine, justified valid-round re-proposal,
network consensus, production fee/membership policy or public deploy.
The coordinated H2 wallet and separate prevote/round proof library now
verify a distinct full signed canonical valid-round envelope, exact ordered
earlier prevote quorum and strictly higher-round lock rule. Actual worker
preview uses this envelope and accepts justified re-proposal of identical
original block bytes; bare proposals and unjustified producer changes fail.
A durable per-validator round/lock/vote/outgoing journal and driver are
required for actual network consensus; the proof library alone does not provide it.
The restricted native H2 validator journal now reserves exact canonical
unsigned decisions before real wallet signing and exact outgoing before
return, binds durable ledger tip/preview, enforces current-round proof and
lock, verifies higher-round evidence, and recovers interrupted signing and
locks across local native store restart. Four actual isolated ledgers
execute the same justified re-proposal and converge. This local fixture is
not itself the distributed timed consensus driver or an activated H2
network. A separate bounded private H2 driver now runs four actual H2
wallet/ledger/journal processes over the existing static pinned native PQ
TLS transport. It finalized genesis and three signed transfers, refused
minority finality during proposer isolation, recovered via authenticated
nil/round progression and independently verified a restarted validator's
certified catch-up and exact balances/nonces. This is a synthetic loopback
testnet, not public deployment, full production protocol or audit.

## Randomness beacon — no classical fallback

The old beacon is a detached BLS12-381 threshold signature/DKG implementation
with secp256k1 ECDH share encryption. It is not currently wired into canonical
block production; the VM requires finalized beacon randomness for its guarded
random APIs and does not synthesize it from block hashes. Neither BLS nor ECDH
is quantum-resistant, and wrapping the BLS data in an ML-DSA signature does not
fix the underlying primitives. Its network-dependent round, envelope, storage
and authenticated message paths are intentionally restricted to legacy classical
testing (`leofcoin` fixture namespace and `leofcoin:peach`), and PQ identities
cannot participate in the legacy scheme.

Unbiased distributed randomness is required for this launch and remains a
release blocker. The [TypeScript Silk/Mulberry research](pq-beacon-research.md)
now includes tested share reconstruction, approval/release certificates, actual
private-channel restart and a synthetic canonical block/transaction-bound
selection/release replay boundary. The machine and worker independently reject
unfinalized caller-supplied PQ randomness. The real distributed protocol is not
activated. Do not replace the unique BLS threshold signature by a hash of
a quorum's ordinary ML-DSA signatures: different signer subsets and randomized
signatures produce different outputs, and withholding or grinding can bias a
naive commit-reveal or last-block-hash scheme. A replacement needs an externally
reviewed PQ protocol with explicit adversary/fault model, distributed key
generation, bias resistance, unpredictability, public verification, liveness,
deterministic canonical output, membership/epoch handling and durable recovery.
NIST's [multi-party threshold cryptography project](https://csrc.nist.gov/Projects/threshold-cryptography)
is still evaluating threshold constructions; standard ML-DSA on its own does
not standardize a threshold randomness beacon. Do not invent a production
threshold primitive or silently omit the required beacon.
A private four-validator research fixture now commits test-only selection
and release records through genuine signed contract execution and verifies
the entire checkpointed canonical ancestry, exact deployed test contract
state, portable proofs and sidecars on cold sync and restart. Missing or
modified evidence fails closed, and the VM still refuses randomness injection.
This does not make the fixture owner/dealer selection a production protocol;
the actual distributed research fixture now also has separate private
validator row custody, authentic TLS deliveries, real local finality-gated
openings, a crash/restart and withholding during release. Its research row
vault uses standard AES-256-GCM and HKDF-SHA512 with a caller-provided key.
The additional explicit exact-v8 wallet research mode derives storage keys
from the live validated wallet per operation; actual validator crash/restart
and withholding tests pass without separate persisted fixture master keys.
Neither the temporary synthetic mode nor the software-wallet-derived mode
establishes hardened production custody. Production-grade AVSS, managed
storage-key lifecycle, reviewed secret
arithmetic, canonical protocol events and independent review remain mandatory.

## Other independent launch gates

- **Wallet:** choose the reviewed PQ-only wallet release, deterministic recovery
  and account derivation; create/recover/import/export synthetic wallets in
  actual user entry points. Bind keys to the validated chain context and reject
  legacy or untrusted address/scheme substitution. Protect persisted encrypted
  backups and recovery phrases; no real user keys needed for tests. The legacy
  BIP39 sample in the experimental ledger is not the final wallet format. The
  normal browser entry now selects the isolated offline v8 PQ wallet, validates
  genesis and stores only encrypted profiles. Builds without the exact local v8
  candidate block PQ; publish/pin reviewed artifacts and run actual browser
  lifecycle tests before launch. The actual native v8 private runtime now
  runs with a test-only legacy wallet import deny guard across validators,
  cold/restarted observers and state-machine workers. Peernet, Chain and
  browser builds assert static wallet module isolation; the v8 UI provider
  is selected only at its explicit entry. Legacy compatibility artifacts
  remain installed but not loaded in this guarded PQ run. See
  `pq-wallet-module-isolation.md`; a reviewed release split and real browser
  lifecycle remain required.
- **Peernet:** require negotiated PQ-authenticated encryption with explicit
  downgrade rejection for peer identity, signaling, discovery and data transport.
  A PQ ledger signature does not upgrade classical WebRTC DTLS, WebTransport/TLS
  or relay/circuit paths. The private native pinned TLS source path now exists in
  Chain, Peernet and Swarm, and is restricted to fixed loopback members and a
  matching installed SDK. It verifies mutual ML-DSA-87 certificate pins, hybrid
  ML-KEM key establishment and AES-256 TLS; it rejects browser or classical
  fallback. It is not a released public network or browser solution. Review peer
  identity binding, certificate/key lifecycle, public discovery, relay,
  reconnect, malformed handshake and replay; test supported actual entry points.
  No unverified remote peer should assert its own capability. The adjacent Swarm
  candidate now includes tested RFC 9964 JWS discovery admission,
  atomic watermark, pin rotation and revocation boundary. It neither discovers
  nor dials public peers. A finalized admission registry, rate limits, dial-time
  authorization/rebinding controls, distributed policy lifecycle and a reviewed
  browser implementation remain required.
  Native private signed-lease policy can now explicitly gate Chain, Peernet and
  Swarm at startup, handshake completion, every application frame and idle
  sessions. The four-validator private chain fixture requires that capability.
  Live invalidation tests pass. A separate fixed-roster private research
  registry now proves wallet-authenticated canonical registration/revocation
  plus independent routing-key consent. Four validators and a cold/restarted
  observer verify the actual executed registry and portable finality history;
  explicit test-only refresh of the live policy closes revoked sessions,
  refuses reconnect, and fails closed on missing proof. See
  `test:e2e:pq-admission` and `pq-transport-prelaunch.md`. This is not a
  production registry; canonical in-protocol validation, public authorization,
  automatic lifecycle/bootstrap remain open. The adjacent Swarm candidate
  now provides a tested Node-only resolved public address guard against
  special-use/mixed DNS results, stale authorization and literal endpoint or
  certificate mismatch. Its test DNS/socket inputs are synthetic; no public
  dialer, public listener or actual public TLS test is enabled. Integration,
  current egress policy, operational limits and independent review remain open.
- **Chat:** require independent PQ account/device authentication, PQ key
  establishment, authenticated encryption and key rotation/revocation. Reject
  legacy downgrade in PQ mode and validate malformed keys, replays, tampering,
  cross-chain context, device membership and address ownership. Do not equate
  end-to-end payload encryption with quantum-safe signaling or transport.
- **Genesis/release:** generate fresh PQ genesis from public allocations only,
  validate it independently from reviewed contract sources, reproduce exact
  chain identity and freeze the agreed protocol/version. Test entire release
  builds with real Node and browser entry points, fault runs, dependency and
  cryptographic review. Three exact local v8 wallet/Swarm/Peernet tarballs,
  same-toolchain reproducibility, an isolated offline npm clean install,
  package/lock/import parity and SBOM are verified (see
  `pq-local-artifact-qualification.md`). Legacy wallet 4/5 consumers remain
  explicit dependencies; no final clean graph, registry publication or
  independent audit has been approved. No public activation or claim of unconditional quantum
  safety before the required gates are satisfied.
