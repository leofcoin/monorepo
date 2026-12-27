# Full canonical PQ preimages and content IDs — research profile

**Offline prelaunch evidence, not a production protocol migration.** No
current codec, live chain, genesis rule, wallet provider, persisted state,
node or public network has been changed. The new research IDs and genesis
schema are intentionally rejected by the current PQ runtime.

## What the actual existing hash path does

The current canonical message codecs are labeled `keccak-256` in
`packages/codecs/src/codecs.ts`. However installed
`@leofcoin/codec-format-interface@2.1.1` selects `createSHA256` from
`hash-wasm@4.13.0` by parsing the numeric algorithm suffix, not by using
Keccak or SHA3. A direct synthetic check of built Block, Transaction,
RawTransaction and Contract messages verified that all four actual
`peernetHash.digest` values are 32-byte **SHA-256 of codec-stripped content
bytes**, and not Keccak-256. The codec and digest algorithm labels therefore
need explicit correction/versioning, not an unannounced change to old
hashes. The separate `dbl-keccak-512` aliases are not the canonical calls.

The native raw-transaction signing path binds the raw message fields.
In the tested currently encoded TransactionMessage instances the actual
fresh content hash also changes with signature and optional metadata; the
upstream encoded fast path uses contentBytes rather than applying the
class's beforeHashing override. The raw signing digest itself excludes
priority/dependencies. Decide signed artifact vs logical transaction
identity, canonical encoding/caching and admission/order semantics together
in a new profile. No production hash behavior is changed here.

## Candidate full-width design

- For the research candidate, use [FIPS 202 SHA3-512](https://csrc.nist.gov/pubs/fips/202/final)
  on the **whole** canonical codec-prefixed encoded message, framed by the
  existing unambiguous canonical typed-value binary codec. No hash of a
  shortened digest is used. Domain/version, content kind, applicable scope
  and bytes are framed as separate tuple values; no ambiguous concatenation.
- Research profile literal is
  `leofcoin:research:pq-hash-profile:sha3-512:ml-dsa87-pure:v1`;
  network `leofcoin:pq-research-h2`, block protocol `research-pqh2-v1`.
  Text IDs are `lfc-pq-research-h2:<kind>:<128 lowercase hex>` with
  kinds contract, chain, transaction, block; exact width/type are checked.
  The content preimage is canonical `encodeValue([PROFILE,
  'content:'+kind, scope, completeMessageBytes])`. Contract and chain
  manifest use an empty pre-chain scope; transaction and block include the
  independently verified candidate chain ID. These research text IDs are
  **not** the final wire/content-address codec registry.
- Rebuild all five linked genesis contract messages from the bundled
  actual code/templates and validated synthetic allocation amounts, using
  the new full-width native-token/factory/validator IDs in constructor
  parameters. Derive a chain manifest from ordered new contract IDs,
  profile/version/network and explicit sorted test-only four-member roster.
  Verify by independently rebuilding the source and comparing exact
  encoded bytes against an expected chain ID. Production validator
  membership must instead come from verified executed contract state.
- Content IDs commit to all canonical encoded bytes, including signatures
  and fields. Transaction signing commits to the complete canonical
  TransactionMessage with only signature cleared, so priority and
  dependencies are also signed. Unsigned block producer preimage similarly
  clears only producerProof; proposal/prevote/precommit each sign their own
  complete actual encoded message with signature cleared. Signatures use
  [FIPS 204 pure ML-DSA-87](https://csrc.nist.gov/pubs/fips/204/final)
  on the complete framed preimage: `encodeValue([PROFILE,
  'signature:'+purpose, chainId, validatorContractOrEmpty,
  completeUnsignedMessageBytes])`, and explicit distinct chain-bound ML-DSA
  context below the standard's 255-byte limit. This is neither application
  prehashing on an old digest nor HashML-DSA. A new reviewed wallet API is
  required to sign bounded full preimages rather than silently reinterpret
  the existing v8 32-byte digest API.
- Research finality certificate is a bounded canonical typed envelope
  requiring exactly three distinct sorted precommits of the independent
  fixed four-member roster for the exact typed block ID/index/round and
  chain/validator-contract context. The separate offline graph verifier
  checks genesis ID, canonical bytes, typed content IDs, ancestry, producer
  and transaction signatures, prior dependencies, and referenced proof
  bytes; rejects missing, duplicate or unreferenced bodies and mixed
  profiles. This proves authenticated linked **bytes**, not correct
  locking, agreement, validator eligibility, balances, execution, or
  persistence/recovery of a real ledger.

FIPS 204 §5.4 describes the distinction between pure and prehash ML-DSA,
prefers pure generally, and requires an approved application-level/prehash
function supplying the desired classical collision and second-preimage
strength; a collision target of λ bits requires at least 2λ digest bits.
SHA3-512's 512-bit digest has 256-bit classical collision strength in the
standard hash-strength guidance. [NIST PQ evaluation
criteria](https://csrc.nist.gov/projects/post-quantum-cryptography/post-quantum-cryptography-standardization/evaluation-criteria/security-%28evaluation-criteria%29)
compare quantum and classical resources against reference problems, not
just digest size; no particular NIST security category is asserted for
this composed protocol. Review algorithm, key and context separation,
security target and entire protocol with an independent cryptographer
before freezing any mainnet profile. This uses fresh synthetic test keys,
never a recovered user key.

## Evidence

Run against the existing built workspace, optionally requiring exact v8:

```sh
npm run test:pq-hash-profile
LEOFCOIN_PQ_WALLET_PACKAGE_DIR=/absolute/path/to/local/v8 \
  npm run test:pq-hash-profile -- --wallet-v8 true --output /tmp/pq-hash-profile.json
```

- Two official NIST SHA3-512 examples ([
  empty input](https://csrc.nist.gov/CSRC/media/Projects/Cryptographic-Standards-and-Guidelines/documents/examples/SHA3-512_Msg0.pdf)
  and [1600-bit input](https://csrc.nist.gov/csrc/media/projects/cryptographic-standards-and-guidelines/documents/examples/sha3-512_1600.pdf))
  agree in Noble and independent Node/OpenSSL. Exact deterministic golden
  codec bytes and framed content ID are pinned. The two hash/signature
  implementations share the actual project canonical serializer; this
  does not assert an independently audited serializer.
- Fresh five-contract research genesis and linked two-block graph with
  two actual signed transactions, dependencies and complete encoded
  producer/vote/signature preimages are verified by both backends.
  Cross-implementation pure ML-DSA native-to-Noble and Noble-to-native;
  exact 3-of-4 certificates; one independent cold process revalidates the
  complete disposable serialized public graph. Wrong profile, chain,
  context, field changes including optional metadata, wrong message codec,
  source/contract changes, truncated/overlong envelope, wrong ancestry,
  missing/duplicate/unreferenced body, wrong type, nil/duplicate/insufficient
  or wrong-round quorum all fail. Existing v1 signatures, chain ID and
  actual v8 wallet reject the incompatible research inputs.
- The offline graph lives under `packages/chain/test/research`
  and `scripts/test-pq-hash-profile.js`. Its explicit research library,
  codec and wallet subpaths are not selected by any active validator. Existing
  `0.12.0` is unchanged.

## Explicit research digest codec foundation

The local source candidates in `packages/codecs` and the adjacent
`codec-format-interface` repository now reserve separate numeric identities:

| Kind | Name | Codec integer |
|---|---|---|
| Contract | `pq-h2-research-contract-hash` | `0x6c680001` |
| Chain | `pq-h2-research-chain-hash` | `0x6c680002` |
| Transaction | `pq-h2-research-transaction-hash` | `0x6c680003` |
| Block | `pq-h2-research-block-hash` | `0x6c680004` |

These are digest codecs, **not message codec IDs or active network IDs**.
The explicitly separate local candidate subpath
`@leofcoin/codec-format-interface/pq-h2-hash` implements
`encodePqH2Hash(kind, canonicalPreimage)`,
`decodePqH2Hash(kind, encoded)`, and
`verifyPqH2Hash(kind, encoded, canonicalPreimage)`.
Encoding accepts only the existing research profile's bounded, canonical
four-field content frame, including its type and chain scope. It does not
parse the inner application message or prove authorization/finality; callers
must validate those bytes and state at the actual protocol boundary. It uses
hash-wasm's dedicated `createSHA3(512)` (not numeric-suffix dispatch).
The registry marker `sha3-512-explicit` deliberately fails old numeric-suffix
encoding, preventing an old encoder with the new registry from mistaking
SHA3-512 for SHA-512. The codec
encodes canonical unsigned-varint codec, canonical unsigned-varint 64,
then the 64-byte digest (70 bytes total). Decoding requires the caller's
expected kind; it does not attest to the content until verified against
the full frame. Reserved codec registrations are immutable, aliases
rejected; mismatching/stale registries, wrong kinds, widths or profile,
noncanonical framing and trailing data fail closed. The patched generic
`CodecHash` refuses these reserved numeric IDs even with an older installed
registry, rather than misinterpreting them as legacy hashes. Unpatched
legacy decoders are still permissive and must not be used by a new protocol;
the new subpath and matching registry are mandatory. Historic
SHA-256 behavior and old code allocations remain unchanged.

Build both candidate source packages and install their exact locally built
exports together in an isolated workspace; do not use a purported public
release for the new subpath. No version or package-lock is changed by
this source-only milestone; a proper versioned release and integrity-pinned
dependency graph remain required before production. Run the existing
research graph with `--codec-overlay true` only with this explicit
candidate overlay. The third hash implementation agrees with Noble and
Node/OpenSSL over 23 complete research frames (all four content kinds),
including actual contract and signed transaction/block bytes. Separate
interface tests cover both NIST vectors, typed headers, mutation,
legacy digest fixtures and malformed data; a separate stale-registry overlay
check verifies fail-closed behavior with the exact previous package;
the registry tests cover exact reservations. Legacy runtime still
uses its prior format and will not interpret these H2 digest codecs.

## Explicit H2 pure-signing research wallet

The adjacent local multi-wallet source candidate adds a separate
`@leofcoin/multi-wallet/pq-h2` entry, not a change to the default v8
provider. The H2 provider has distinct immutable profile/network/scheme,
HKDF key and recovery domains, versioned LFR3 research recovery encoding
and distinct LFH2 encrypted backup/profile with authenticated chain,
account and identity. Ordinary LFR2 cannot be used as H2 recovery and
ordinary v8 backup cannot be imported as H2 (or vice versa). The encrypted
backup retains the independently supplied validated research chain on
import/unlock; an instance cannot rebind or silently change its account.
The recovery phrase itself is not proof of a trusted genesis. H2 still
uses the full ML-DSA public-key address representation expected by the
research graph, with a different key-derivation domain and SHA3-512 wallet
ID; production address/profile encoding remains to be finalized.

`signPreimage(purpose, bytes, validatorContract?)` and
`verifyPreimage(purpose, signature, bytes, validatorContract?)`
accept only the exact H2 signature purpose/chain/contract and canonical
bounded LFC1 outer frame with the expected inner message codec/version.
The fixed prefix is matched against independently supplied fields and
only its single canonical bounded length field is parsed; the wallet
does not duplicate the general binary object decoder or interpret the
inner application message. Callers must validate the unsigned message,
user approval, membership and consensus rules. The pure ML-DSA operation
uses the complete snapshotted preimage, not SHA3-512 or a prehash as its
signing input. H2 has no old digest-signing API. Old v8 remains explicit
and rejects H2 chain IDs. The research custody mechanism uses the existing
scrypt/AES-GCM encrypted-envelope implementation with a separate magic
authenticated as AAD. Review KDF parameters, key custody and recovery
UX independently before deployment.

Run the research program against an explicitly built and locally packed
multi-wallet candidate (new subpath, not assumed to be on the registry):

```sh
LEOFCOIN_PQ_H2_WALLET_PACKAGE_DIR=/absolute/path/to/local/h2-candidate \
  LEOFCOIN_PQ_WALLET_PACKAGE_DIR=/absolute/path/to/local/v8-candidate \
  npm run test:pq-hash-profile -- --wallet-h2 true --wallet-v8 true --codec-overlay true
```

The actual three H2 wallet instances derive the research genesis accounts,
bind the calculated chain, sign full canonical transaction/producer/vote
frames for all five purposes, and verify via both Noble and native OpenSSL;
a fourth independently native signer completes the fixture. The graph
cold replay verifies all signatures and quorum; an actual H2 wallet
lock/unlock preserves the binding. Unit tests independently construct the
same synthetic key in native OpenSSL and verify all five purposes in both
directions, plus LFR3 recovery, encrypted profile and backup, wrong
chain/profile/purpose, altered preimage and concurrent custody operations.
This is isolated graph evidence, not executed consensus, production wallet
release or an audit.

## Direct immutable H2 genesis and chain identity

The explicit library subpaths `@leofcoin/lib/pq-h2-profile` and
`@leofcoin/lib/pq-h2-genesis` now expose the direct H2 source candidate.
`createPqH2Genesis(plan)` uses the actual reviewed bundled contract source
bytes and constructors, creating the native token, factory, validators,
name service and optional DEX factory in dependency order. Each address is
the SHA3-512 typed content ID of the complete canonical encoded
`ContractMessage` (not a rehash of a legacy address). A unit test denies the
old message hash method entirely. The full ordered manifest includes
the explicit funded four-member research roster, profile/network/version
and every typed contract address; the chain identity hashes this complete
canonical manifest. Positive, canonical uint256 base-unit supply and
allocation limits apply, with exact funded initial allocation and creator.
The fixed research roster is **not** an active validator-selection rule.

`encodePqH2Genesis(candidate)` emits the canonical binary bundle.
`validatePqH2Genesis(bytes, independentlyPinnedChainId)` validates the
bounded canonical bytes, then rebuilds all reviewed contract source,
constructor links and manifest locally and requires byte equality with
the supplied bundle and the separate expected chain ID. It fails on
mixed or altered profile, old/other chain identity, unknown/missing
contract, malformed amounts, invalid committee, or altered source even
if the alternate source's links and claimed chain identity are all
self-consistent. The returned object is recursively immutable at its
public record/array boundaries (encoded contract messages are lowercase
hex strings, fresh raw bytes returned on demand). A locally created plan
is not itself pinned: only successful validation grants the local
`assertPinnedPqH2Genesis` brand. That brand proves local reconstruction
against a caller-supplied pin, not the authenticity of the pin itself.

The actual offline graph now consumes this direct immutable library
artifact. Its binary bytes match the independently implemented earlier
research graph exactly, and all contract/chain preimages agree with
native SHA3-512 and the strict local codec overlay. The actual three H2
wallet providers bind the calculated pinned chain and sign the complete
canonical transaction/block/vote messages; independent cold replay checks
the graph and exact quorum. No VM execution or actual H2 consensus is
implied. Shared prelaunch policy blocks the H2 namespace (including
mixed H2 genesis, direct chain/store or browser/native startup) before
legacy discovery or stores. Old v1 and Peach identifiers remain on their
existing path. Two already-resolved workspace dependency edges from lib
to binary and networks are explicitly declared and lock metadata
updated; no new registry resolution or integrity pin is invented.
Exact package releases remain a separate gate.

## Direct H2 transaction boundary

The explicit `@leofcoin/lib/pq-h2-transactions` subpath uses the separately
pinned immutable H2 genesis, canonical signed/unsigned TransactionMessage
bytes (32 KiB maximum), strict PQ sender and typed H2 contract recipient,
positive safe-integer nonce and bounded metadata. It independently verifies
pure ML-DSA-87 over the full chain-bound signature frame and computes a typed
SHA3-512 content ID from the entire signed message. The optional priority
and dependency fields are signed, not silently dropped. The separate intent
ID represents the unsigned frame; the stable logical nonce key binds
profile, chain, sender and nonce, not randomized signature bytes.

The verified result is immutable and locally branded; the bounded pending
index (2048 entries, 16 MiB default) accepts only locally verified
same-chain results. Exact duplicate bytes are idempotent, but any different
signed content for a reserved nonce is rejected, including a different valid
signature over the same intent. There is no silent replacement or eviction.
Committed nonce rejection/pruning requires a fresh authoritative ledger nonce
provided by the caller under the actual state transition boundary. This
index is not a durable reservation, an executed transaction, or proof of
finality; no live runtime, wallet, network or legacy signing path is switched.

Five focused tests cover actual native/Noble cross-verification, canonical
encoding, wrong chain/provider, tampering, provider binding, duplicate/conflict
and bounded nonce admission. The graph test uses the real local H2 wallet
provider and independent native verifier on the direct pinned genesis,
including a distinct valid signature with the same nonce, old v8 rejection,
full codec parity and cold graph replay. Active transaction pool, state and
VM/admission integration, blocks, quorum and durable sync still need work.

## Direct H2 block and cryptographic quorum boundary

The explicit `@leofcoin/lib/pq-h2-consensus` subpath admits structurally
verified canonical block bytes and complete producer proof using the pinned
four-member H2 genesis roster. Block zero requires the genesis position;
any later block requires a locally verified certificate for its exact parent,
correct height/parent ID and nondecreasing timestamp. Block headers are
bounded to 64 KiB, at most eight verified transaction bodies in exact order,
no duplicate transaction IDs or logical sender/nonces within the block,
and no forward dependency within the block. The independent ledger still
must verify previous dependencies, committed nonces, contract existence,
balances, rewards and state transitions. A verified block is not executed.

Proposal, prevote and precommit use disjoint full canonical signature
frames, pinned validator contract and independently supplied coordinates.
The fixed-roster designated proposer is selected by (index + round) modulo
four, not accepted from the wire. Nil is permitted only for phase votes.
A portable cryptographic certificate requires exactly three distinct,
canonically ordered roster members signing the exact same verified block ID,
height and round, with 16 KiB vote and 64 KiB certificate bounds.
Its immutable locally branded result carries an exact copy of the proof and
block bytes, not a durable commit. Plain phase messages and certificate
verification do not establish lock transitions, safe signing reservations,
valid-round envelopes, membership changes, liveness or BFT agreement.

Five focused tests use independent native signatures, wrong roster/chain,
wrong ancestry/height/round/purpose, altered block headers, duplicate
nonce/body, nil, malformed proof and provider binding checks. The actual
local H2 wallet graph now signs producers and phase votes through this
library; the independent research certificate bytes and native verifier
agree exactly, and a cold process rebuilds both graph and library proof
results against the same separate chain pin. The fixed-roster research
boundary is not production consensus; actual genesis execution, contract/VM
state validation, dynamic membership, durable vote/lock/valid-round state,
wire, synchronization and tested network activation remain explicit gates.

## Actual H2 transfer-only VM worker boundary

The existing built Machine worker now has an explicit, fresh-process-only H2
IPC mode: `initH2` accepts exact canonical genesis bytes and a separately
supplied expected chain ID, and validates/rebuilds the bundled code. It
derives the actual H2 addresses, recomputes each typed contract ID from
canonical bytes and decodes the executable source from those verified bytes
before instantiation with the existing instrumented VM. It never uses the old
contract hash for H2, accepts arbitrary contract code, asks the caller for
peers/contract bytes or changes the legacy worker path. The H2 mode cannot
be reinitialized, restored from caller state or downgrade to raw IPC. Only
`applyH2` and `snapshotH2` are exposed after initialization; raw execute,
read/get, run, batch, fee, reward, block-registration and snapshot requests
are blocked. No caller-supplied randomness is allowed.

This is a deliberately bounded execution candidate, **not an economic or
consensus protocol definition**: only positive uint256 native token transfers
between PQ accounts, zero reward and fees, fixed pinned roster and no
general deployment or other contract methods. Each block re-verifies exact
transaction bytes, producer proof, previous locally certified block and exact
three-member certificate in the worker itself. It checks authoritative
contiguous sender nonces, prior/in-block dependencies, timestamp and bounded
account/history capacity (256 accounts, 1024 blocks, eight transfers per block).
Native transfers run through the existing actual contract and VM under a
single block-level mutation snapshot; all earlier transfers and counters
are rolled back on failure, and a mismatch poisons the worker, requiring
discard and replay. Nonce/committed-ID state and tip are updated only after
every transfer succeeds.

The actual built worker subprocess tests verify all pinned contract states,
genesis balances/supply, signed certified blocks, a new account, stale/gapped
nonce, missing dependency, non-transfer, future timestamp, invalid reward and
overspending rejection, full snapshot equality after failing the second
transfer in a block, raw IPC/mode reset rejection and byte-identical cold
replay in an independent worker. The exact local H2 wallet package also
passes the same execution fixture with four separate synthetic wallet identities
providing every signature. This is executed VM state in isolated,
fresh in-memory processes, not durable consensus finality, a pre-vote
execution gate, distributed agreement, general contract deployment,
production fees/rewards, dynamic validator membership or real network sync.
No H2 node or mainnet activation is enabled. Existing worker mode remains
available for the existing networks.

## Actual H2 pre-execution and durable native ledger

The fresh H2 worker originally accepted bare proposal messages. It now
accepts `previewH2` only with the distinct canonical signed H2 round
envelope from the designated fixed-roster proposer at its independently
checked block ID, height and round. A fresh proposal requires the proposer
to be the producer; a justified valid-round re-proposal preserves the same
exact original block and independently verifies its earlier prevote proof.
Bare proposals are rejected by this execution boundary.
It independently verifies the same canonical transaction, certified parent,
nonce, dependency and restricted transfer policy used by committed execution,
then actually executes the proposed transfers under the same rollback
boundary. Success forces rollback and verifies exact canonical snapshot
equality, including balances and counters; failure also verifies rollback
or poisons the worker. Empty previews do not mutate. A preview result is a
state-validation result, not a vote, durable signing reservation, lock or
authorization to sign at a particular round.

The explicit native-only `@leofcoin/chain/pq-h2-ledger` entry owns a separate
private canonical data root, exact independently pinned genesis marker and
the existing native LevelDB store with its exclusive database lock and
non-overwriting synchronous durable reservations. The wrapper starts the
actual built worker and serializes preview, commitment, state read and
close. It stores a bounded canonical typed record of the exact signed block,
round, precommit certificate and signed transaction bytes at each contiguous
height, plus a separate synced SHA3-512 receipt. The worker must execute
and acknowledge the exact block before the wrapper writes the two records;
it only exposes the new tip/state after both writes. A failed persistence or
unverifiable worker state poisons the wrapper and discards the worker.
Exact retry is idempotent, conflicting records are not overwritten. The
read-only record method returns fresh exact committed bytes after checking
the stored receipt and locally verified tip. It is not a network sync
implementation.

Opening requires the same independently validated genesis and existing
dedicated database. Recovery enumerates a bounded contiguous prefix,
reverifies every cryptographic proof inside a fresh actual VM worker, and
re-executes every transfer. A missing receipt is recoverable only for the
last fully verified durable record, after checking the whole prefix and any
independently supplied minimum tip. Corrupt/missing body, unknown/orphan keys,
earlier missing receipt, wrong chain or known-prefix rollback fail closed.
Deletion of an entire tail including all local receipts cannot be detected
without an external independently verified tip; the minimum-tip option
does not replace consensus or trusted checkpoint policy.

Native subprocess tests preview before any QC exists, check exact state
preservation after successful or failed pre-execution, then execute the
certified block. Separate durable ledger tests use the real worker and
native store lock, concurrent exact retry, invalid certificate, nonce,
overspend, wrong pin, actual SIGKILL of a synthetic writer after the
synchronous record reservation and before its receipt, verified repair,
independent cold execution, byte-copy parity and disposable corrupted/gapped/
truncated-root negatives. The same fixtures support the exact local H2
wallet provider. No live H2 network or validator signing loop is activated:
durable one-vote and cross-round locking, justified re-proposals, vote
authorization, membership/economic policy, actual transport and sync,
scaled retention and independent review remain gates.

## H2 justified proposal, prevote evidence and wallet interoperability

The explicit `@leofcoin/lib/pq-h2-round` subpath verifies exactly three
distinct ordered precommit-independent **prevote** signatures for the same
non-nil H2 block ID, independently pinned chain/validator contract, height
and round. The 64 KiB canonical proof is embedded in the separate 96 KiB
canonical round-proposal envelope with the designated proposer, current
height/round/value, earlier valid round or null, proof bytes or null, and
signature. The distinct pure ML-DSA-87 `round-proposal` purpose signs the
complete unsigned envelope, including exact proof bytes, not a legacy
digest or bare proposal. A valid round must precede the current round,
and its proof must certify the exact proposed value and height. The local
lock rule permits the same value or a justified proof at a strictly higher
round than the local lock; it is not itself durable vote authorization.

The coordinated separate H2 wallet now recognizes that sixth signing
purpose with the exact canonical LFC1 inner envelope scope prefix, never
the bare proposal codec. Wallet tests verify native Node/OpenSSL pure
signature interoperability and wrong purpose/inner chain/validator scope
rejection. Default v8 and the previous five H2 domains remain unchanged.
The exact local wallet package built twice byte-identically on the same
toolchain; it is not published or an updated registry dependency.

Actual built H2 worker and native ledger preview now accept the full signed
round envelope instead of bare proposal. A fresh proposal must come from
the designated producer; a later designated proposer can justify the
unchanged original block with the independently verified earlier-round
proof, without rewriting the producer proof. The actual H2 wallet fixture
checks positive re-proposal and missing-proof rejection, exact state
rollback, durable ledger execution/replay and native signature parity.
WeakSet-branded proof/proposal values are immutable; no imported fake
verification flags. Durable per-validator vote and outgoing reservation,
monotonic round/lock/valid value recovery, signing authorization and actual
distributed BFT driver remain required; no active H2 network.

## Native H2 validator journal and durable lock authorization

The explicit native-only `@leofcoin/chain/pq-h2-validator-journal` entry owns
a separate private account/chain/validator-contract-pinned native database
with the existing exclusive LevelDB lock and synced non-overwriting
reservations. Its trusted local ledger guard holds the actual durable tip
and successfully executed/rolled-back proposal preview across the signing
decision; a competing ledger commit cannot race that guard. The next
height and original parent come from the actual ledger, not the signer or
wire. The journal binds the height/parent, refuses regression behind its
durable signing height, recovers monotonic bounded entered rounds, and
revalidates canonical exact stored proof, decision and outgoing records.
The same key cloned into a second directory is an operational risk;
independent outside pins are still needed to detect malicious total rollback.

For each proposal, prevote and precommit coordinate the exact unsigned
canonical message and chain/validator/parent/height/round/value are reserved
synchronously before wallet signing. Exact outgoing bytes are independently
verified against the reserved unsigned bytes and sync-reserved before return.
A different decision at the same slot fails; exact retries return the
original wire bytes. A bounded current-height candidate archive retains the exact
original block and transaction body bytes by typed ID, plus independently
verified proposal bytes by round/value, before phase decisions and lock
proofs. Missing archived body/proposal or missing durable valid-round
evidence referenced by a reservation fails recovery. A proposal archived
before an interrupted outbox write is restored from its exact checked signed
bytes, not re-signed. The archive is not a network cache; the actual worker
must still verify and execute previews before a vote is authorized.
A reservation without outgoing bytes can be signed only
after the same trusted current state/preview and proof are checked again.
Fresh proposer signatures are retained locally until successful actual
preview plus durable outgoing storage. Later presenters reuse their exact
durable valid value and earlier proof. Signed proposals cannot start after
the local prevote.

A non-nil prevote requires the actual executed preview and current recovered
lock predicate. A non-nil precommit additionally requires prior local
prevote and exact three-member current-round prevote certificate; the
matching lock proof is durably reserved before signing. Nil never clears a
lock or substitutes a current-round durable non-nil lock. Higher-round
catch-up requires two distinct independently verified phase votes; local
driver advancement requires three actual precommits of the current round.
Local timeouts still need an actual phase driver; they are not authorized
by untrusted peer requests. A valid earlier proposal and verified quorum
can be remembered without claiming finality.

Four independent actual native journals and execution ledgers use the same
synthetic pinned genesis, actual wallet identities, canonical proof and
actual executed state. The fixture commits genesis, rejects an invalid
proposal and conflicting reservation, advances with signed nil quorum,
SIGKILLs a synthetic validator between durable prevote reservation and
signature, resumes exact decision and outgoing replay, persists and recovers
a non-nil lock even after interrupted precommit signing, rejects an
unjustified conflicting value and reuses the same original block via a
verified valid-round proposal. All four fresh native execution ledgers
converge on identical state. Corrupt outgoing bytes and stale heights
fail closed; exact candidate retrieval, missing referenced proof/body and interrupted proposal outbox recovery are also checked. This is a local multi-worker validation fixture, not distributed
BFT agreement over a network; the actual timed phase driver, native H2 wire/
peer binding and synchronization, fault coverage, production roster and
monetary/general contract policy, key lifecycle and independent review
remain explicit deployment gates.

## Actual private native H2 testnet driver

The explicit `@leofcoin/chain/pq-h2-private-consensus` entry drives the
real H2 execution ledger and native signing journal rather than a synthetic
coordinator quorum. Its bounded canonical binary wire frame carries H2
profile and full chain pin, proposals/phase votes, exact certified block
records, signed transfers and bounded tip/body/catch-up requests. The
private transport adapter requires the configured account-to-peer mapping
and a real authenticated native PQ TLS connection. New direct proposal and
vote messages must match the authenticated peer and independently verified
signer; relayed candidates/certificates are cryptographically checked.
No old digest, bundled legacy node, Star, classical transport or DHT fallback.

Four independent processes use distinct real H2 synthetic wallet identities,
separate native signing and ledger roots, fixed pinned roster and the
existing native ML-DSA-87/hybrid ML-KEM PQ TLS implementation over loopback.
Each process independently verifies and executes proposals before signing,
durably records votes and lock evidence, and forms exact three-of-four
certificates from actual signed peer messages. The timed driver checks
authenticated higher-round evidence, signed nil votes, recovered lock and
valid value, exact durable outgoing messages and candidate archives. A
restarted validator reconstructs certified ancestry and requests only the
next exact certified record against its known parent before execution.
The private bounded transfer-only state machine still uses its explicitly
restricted zero-fee/reward policy; this is not production monetary policy.

The executable synthetic fixture is
`npm run test:pq-h2-native-runtime -- --output <report-path>`, with the
explicit local H2 wallet package directory
`LEOFCOIN_PQ_H2_WALLET_PACKAGE_DIR` and the qualified native transport
candidate available in the dependency graph. It generates short-lived
synthetic certificates and disposable state; it opens no public listener
and stops all fixture processes when finished. The four-validator test
commits genesis and three actual signed native transfers, verifies exact
supply, balances and nonces on every independent ledger, rejects malformed
authenticated frames and overspending, verifies a two-validator minority
cannot finalize while the designated proposer is isolated, resumes
via signed nil/quorum round change after TLS reconnect, then kills and
restarts a validator while the other three finalize and verifies certified
catch-up and exact durable state. The coordinator does not form votes or
certificates; it only provides synthetic setup, transfer input, fault
controls and observations.

This is an actual private loopback H2 consensus/testnet run under a fixed
four-member synthetic roster, not a publicly deployed testnet or mainnet,
not a formal BFT proof. General contract deployment, economic/dynamic
membership policy, public admission/browser transport, production beacon/
custody, operational scale and independent security audit remain explicit
release gates. Exact dependency artifact qualification and durable launch/
stop provisioning for a separate approved testnet are still required.

## Production migration gates (all explicit)

| Boundary | Required before activating a new profile |
|---|---|
| Codec/hash implementation | Research digest IDs, strict explicit SHA3-512 implementation and registry boundaries verified locally. Production message/profile identities, final scope/ID encoding, release and integrity-pinned dependencies remain to be defined and verified; old historical behavior must remain isolated. |
| Content addressing and wire | Update message creation/decoding, transaction pool ID vs logical nonce identity, Peernet hash parser/DHT/put/get, block/transaction/contract references, want lists, bounded resource limits for longer IDs, factory/VM contract address derivation and deployment. Enforce profile-aware canonical acceptance and no implicit old codec fallback. |
| Signing and consensus | Separate research wallet full-preimage sign/verify and chain binding now verified; active wallet integration and typed transaction/proposal/prevote/precommit/producer/valid-round/release messages and finality verification, signed metadata semantics, cache keys, state machine and portable quorum/recovery evidence. Verify nil/lock/round behavior under real private consensus. |
| Chain generation and persisted state | Direct bounded immutable research genesis with new contract IDs, independent chain pin validation and old-runtime rejection verified. Active genesis execution, new namespace/protocol version, durable vote/round journal, recovery/checkpoint integrity, cold sync/restore and reject mixed old stores/proofs remain. Existing v1 ID regexes, schema and validators are intentionally not compatible. |
| Wallet, browser, chat, beacon | Actual research successor provider and local recovery/backup tested; freeze production wallet version/profile, integrate genesis/import/export and account/discovery binding, chat/device signing and research/production beacon approval/release inputs, certificate and wire formats, UI, independent native/browser end-to-end testing. Review non-authentication checksums/cache hashes, checkpoints/deterministic crypto and KDFs by purpose rather than widening every SHA-256 string blindly. |
| Production review and release | Independently review full design and implementation, fault/load/recovery, operational policy, exact package release graph and audit fixes. Do not activate mainnet on this offline proof. |
