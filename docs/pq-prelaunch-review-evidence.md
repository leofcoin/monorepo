# PQ prelaunch internal review and release evidence

**Status: mainnet must remain blocked.** This is an internal source/evidence
review, not an independent external cryptographic audit, a compliance decision,
or an authorization to launch. Findings were checked on the current working
source candidate on 2026-12-26 (monorepo base `bd838533`, with local changes;
adjacent Swarm base `0a8833b`, Peernet base `7c5ac84`, MultiWallet `a32c362`).
These are not clean, immutable release identifiers. Repeat the evidence against
one frozen candidate commit plus exact package artifact digests before release.

## 1. Cryptographic scope and canonical digest widths

The ledger's `ML-DSA-87` identity uses a 2,592-byte public key and 4,627-byte
signature. That algorithm selection is not a security-level claim for the
whole protocol. The following are the actual current paths, not alternative
algorithms that happen to be present in a registry:

| Boundary | Current source/evidence | Open release decision |
|---|---|---|
| Canonical block/hash, transaction ID, raw signed transaction, contract address | `packages/messages/src/messages/{block,transaction,raw-transaction,contract}.ts` use `*-message` codec names; `packages/codecs/src/codecs.ts` declares Keccak-256. The installed `@leofcoin/codec-format-interface@2.1.1` selects hash-wasm SHA-256 by numerical suffix; independent actual-byte checks for all four match **32-byte SHA-256 of codec-stripped content bytes, not Keccak-256**. `leofcoin-block`/`leofcoin-tx` declare double-Keccak-512 but are separate codec aliases, not these canonical calls. Preserve historical behavior until an explicit reviewed profile migration. | Decide the collision/preimage properties required at each identity/commitment boundary, then explicitly version any replacement codec and hash construction. |
| Signed ledger transactions, proposals, prevotes, precommits and producer proofs | `packages/lib/src/index.ts:createTransactionHash` signs the raw-message digest; `packages/chain/src/consensus/signature.ts` uses this same path for votes; chain producer proofs bind the unsigned block hash. `packages/lib/src/pq.ts` and adjacent MultiWallet v8 `src/pq-wallet.ts` require exactly 32 digest bytes and chain-bound context, using the ML-DSA raw sign/verify API on the protocol digest. | Specify the actual signed preimage and suite (including prehash mode and context semantics), review domain separation and which optional fields have consensus effects, and independently review all verifiers. Do not silently widen one caller or rehash an existing 32-byte digest. |
| Chain identity | `packages/lib/src/chain-identity.ts` computes SHA-256 over canonical genesis-contract identities and namespace; `assertChainId` and wallet/browser/research formats require `lfc:` plus 64 hex characters. | Any width/profile change needs coordinated genesis, identity, network namespace, wallet, peer and certificate schema changes. |
| Wallet addresses/recovery/encryption | Full ML-DSA public-key ledger address; SHA-256 derived wallet ID; v8 payment address SHA-256 checksum; LFR2 32-byte entropy, account index and 4-byte checksum. Wallet uses HKDF-SHA512, 32-byte ML-DSA seed; backup AES-256-GCM, 16-byte salt, 12-byte IV, scrypt `N=2^15,r=8,p=1`. | Checksums are error detection, not authenticity. Review offline password cost and account recovery policy, entropy, key separation/lifecycle and side-channel threat model. Require actual package integration and restore tests. |
| PQ chat | `chat-security.js` uses a SHA-256 account certificate signing digest, ML-KEM-1024, ML-DSA-87, HKDF-SHA512 and AES-256-GCM; space fingerprints SHA-512. | Review device binding, rotation, nonce limits, authenticated membership and forward/post-compromise secrecy requirements. Static KEM isn't a ratchet; no production guarantee from suite name. |
| PQ beacon | Research commitments, output and transcript widths are SHA-512/64 bytes (`pq-mulberry.ts`, `pq-beacon-flow.ts`); approvals and release signing preimages still SHA-256 (`pq-beacon-flow.ts`, `pq-beacon-release.ts`). | Review the actual randomness construction, secret arithmetic, Byzantine-fault assumptions, durable locks, finality, chain-bound domains and prehash scheme as a unit. No release activation based on research tests alone. |
| Private native transport | TLS 1.3, hybrid `SecP384r1MLKEM1024`, mutual ML-DSA-87 leaf pins, AES-256-GCM/SHA-384 cipher suite, chain/peer binding and static loopback configuration. | Review certificate/key lifecycle, peer/account authorization, public discovery and supported browser path. Private pinned loopback is not public P2P. Keep unsupported modes disabled. |

## Independent implementation checks (not formal validation)

The offline `scripts/test-pq-standards.js` checks the current Noble
ML-DSA-87 / ML-KEM-1024 APIs against **150** public NIST ACVP sample cases
from [the pinned NIST ACVP-Server release commit](https://github.com/usnistgov/ACVP-Server/commit/c719d09ba78c58c8a2083f0967c23fafb2e088bc)
(`v1.1.0.44`). It records the exact SHA-256 digests of the five
`internalProjection.json` files and requires them before running. The
implemented scope is the [FIPS 204](https://csrc.nist.gov/pubs/fips/204/final)
pure external interface (25 keygen, 15 deterministic and 15 hedged
signature generation, 15 signature verification), and
[FIPS 203](https://csrc.nist.gov/pubs/fips/203/final) ML-KEM-1024
(25 keygen, 25 encapsulation with paired decapsulation, 10 valid/implicit
rejection decapsulation, and 20 observed external API key-input checks).
OpenSSL additionally verifies 45 official ML-DSA signatures/cases.

Using synthetic ephemeral keys, Node/OpenSSL 3.5.6 also cross-verifies
the actual Leofcoin chain-bound ML-DSA-87 provider in both directions
(including negative wrong chain/context/message/digest-length checks)
and exchanges secrets bidirectionally with Noble ML-KEM-1024. Modified
valid-length ciphertext yields a different implicit-rejection secret in
both implementations. The script does not use keys or accounts outside
the test, make network calls, switch providers or hash the old digest
again. It intentionally does not claim coverage of HashML-DSA, internal
ML-DSA/mu interfaces, other parameter sets or all ACVP registration
conditions. With the optional, explicitly required `--wallet-v8 true` mode,
the exact local wallet signs a genuine canonical transaction digest that
OpenSSL verifies under the validated genesis context; conversely the
chain verifier accepts the native signature, rejecting changed amount,
nonce and chain. The report fingerprints the tested wallet package
artifacts and identifies the actual Noble/Node/OpenSSL versions.
Sample-vector and interop success is not FIPS module validation,
cryptographic audit, constant-time evidence, or proof of a particular
composed protocol security level.

Fetch the public inputs separately from the pinned standard-author source,
then run the offline check:

```sh
DIR=/path/to/public-acvp-vectors
mkdir -p "$DIR"
REV=c719d09ba78c58c8a2083f0967c23fafb2e088bc
for A in ML-DSA-keyGen-FIPS204 ML-DSA-sigGen-FIPS204 ML-DSA-sigVer-FIPS204 ML-KEM-keyGen-FIPS203 ML-KEM-encapDecap-FIPS203; do
  curl -fsSL "https://raw.githubusercontent.com/usnistgov/ACVP-Server/$REV/gen-val/json-files/$A/internalProjection.json" -o "$DIR/$A.json"
done
npm run test:pq-standards -- --vectors "$DIR"
# Explicit exact local wallet candidate, never fallback to the installed old version:
LEOFCOIN_PQ_WALLET_PACKAGE_DIR=/path/to/exact/v8/candidate \
  npm run test:pq-standards -- --vectors "$DIR" --wallet-v8 true
```

A hash's output width is not automatically its collision resistance, and a
standardized algorithm is not evidence that the composed protocol achieves a
particular NIST category. The security target and precise threat model must be
approved by an external cryptography reviewer **before** freezing the new
mainnet genesis. If changing widths, hash the full canonical preimage with an
explicit new profile; hashing a previously reduced digest cannot restore lost
binding properties. Preserve classical Peach compatibility and reject mixed
profile states, signatures, hashes, keys and certificates instead of fallback.

**Implementation audit gate:** the installed `@noble/post-quantum@0.7.1`
package README, Security/Constant-timeness sections, explicitly describes no
independent audit of the library, a prior self-audit of v0.6.1 and no formal
constant-time execution claim for pure JavaScript. Review the exact implementation
and secret-bearing code paths, not only FIPS 203/204 algorithm names. Isolate
validator signing and beacon secret operations from hostile co-tenancy; assess
whether an independently reviewed hardened native/constant-time backend and
key custody policy are necessary. Run official known-answer vectors and
cross-implementation checks on the frozen candidate. Passing JS tests does not
establish resistance to timing, cache or fault side channels.

## 2. Public-input-only genesis evidence

The current experimental generator reconstructs the native contracts from
bundled sources, sorts public allocations, binds the chain identity, and returns
an immutable bundle. The new read-only validator, `scripts/validate-pq-genesis.js`,
works with a public JSON plan containing exactly:

- `schema`: `leofcoin:pq-genesis-plan:v1`
- `network`: `leofcoin:pq` (explicit disposable experiment only)
- `creator`: canonical full PQ ledger public address
- `target`, `initial`: canonical positive integer base-unit strings, no decimal
  point, exponent or separators
- `allocations`: 1–100 unique `{address, amount}` entries, sum exactly `initial`,
  creator funded, `initial` no greater than `target`
- `dexFactory`: explicit Boolean

No seed, password, recovery phrase, private key, credential or endpoint belongs
in this file. The reader bounds input bytes and rejects nonregular files,
unknown fields, duplicate JSON names, and alternate lexical encodings. Ordinary
formatting and allocation input order may vary; the validator sorts allocations
by canonical public address before reconstruction, so the normalized plan and
bundle fingerprints do not depend on direct input ordering. Decimal amounts
must also equal their canonical BigInt string representation (no leading zeros
or trailing whitespace). It rebuilds using `createPqGenesis`, validates again through
the runtime verifier, compares all exact expected fields of a supplied bundle
(if any), and compares every embedded executable contract against the separately
prepared installed compiled contract artifact bytes. No supplied executable
artifact is run and no wallet, chain store, networking or launch API is used.

After `npm run build:core` in a clean, offline prepared candidate checkout:

```sh
node scripts/validate-pq-genesis.js public-plan.json
node scripts/validate-pq-genesis.js public-plan.json --emit-bundle > public-bundle.json
node scripts/validate-pq-genesis.js public-plan.json --bundle public-bundle.json
node --test test/pq-genesis-public.test.js
```

The report includes the actual chain ID, content addresses, supply totals,
SHA-512 diagnostic plan/bundle fingerprints and executable/compiled artifact
digests. These are **diagnostic evidence**, not protocol addresses or a signature.
The snapshot test confirmed byte parity for native token, contract factory,
validators, name service and optional DEX factory compiled artifacts (five),
and five synthetic focused tests pass: deterministic input ordering and
serialization; exact supplied-bundle match; fresh runtime verification; artifact
parity/mismatch; invalid public fields, supply, JSON, oversized and modified
inputs rejected. This does not prove that the local compiled artifacts were
built from a particular reviewed commit; clean reproducible builds and independent
artifact/source verification are still mandatory. The tool deliberately does not
build a mainnet genesis; do that only after the new security profile, network
namespace, allocation approval and launch policy are defined and reviewed.

## 3. Reproducible dependency and artifact provenance gate

The checked `package-lock.json` registry entries have integrity values but
**they are not the current source candidates**. Observed versions:

- `@leofcoin/peernet@4.1.3` and `@netpeer/swarm@0.11.0`: ordinary registry
  artifacts; adjacent locally modified source repositories currently use the same
  version strings. Confusing version equality with artifact identity would omit
  the native PQ transport changes.
- `@leofcoin/multi-wallet@4.0.1` at root and nested `5.0.0` copies used by lib,
  chain, wallet, Peernet; adjacent PQ-only v8 source reports `8.0.0`. An explicit
  local v8 experiment is not the package selected by a fresh registry install.
- `@noble/post-quantum@0.7.1`, `@noble/hashes@2.4.0`; there are other nested older
  hash-library versions. Review paths actually resolved by each entry point,
  including browser bundle and worker build; don't assume root versions cover all.
- Local runtime used Node v26.2.0/OpenSSL 3.5.6; separate OpenSSL CLI reported 4.1.0.
  The private TLS tests are capability evidence for this runtime, not a guarantee
  of every supported Node/OS/OpenSSL/browser version.

Before release, version the modified adjacent artifacts, align explicit dependency
ranges and integrity pins, obtain exact tarball and source commit hashes without
pretending an unpublished local candidate is a registry version, freeze package
lock and artifact digests, capture SPDX/CycloneDX SBOM and dependency license/
advisory results, verify allowed native build scripts and transitive resolution,
and reproduce installs/builds from clean controlled inputs on at least two
independent environments. Review CI/package publication provenance, release
signing and operator update policy. Use only a reviewed candidate; do not publish,
modify the registry or unlock mainnet because this review succeeded.

## 4. Mandatory release evidence checklist (all must be satisfied)

| Gate | Evidence before release | Current disposition |
|---|---|---|
| Mainnet guard and entry points | Tests prove canonical, alias, CLI, validator, browser and remote launch reject before accessing secrets/stores/discovery; exact release artifact repeats these tests. No environment override or fallback. | Source guard observed in `networks`, chain `pq-runtime`, launcher/CLI and validator config; browser has separate guard. Keep blocked. |
| Canonical signatures, hashes and identities | Frozen protocol profile and independently reviewed domain/preimage/codec definitions; official KATs, cross-implementation fixtures, negative format/mixed-profile checks across all data and persistence. | Actual current algorithm-label mismatch (SHA-256, not declared Keccak-256) verified. Test-only distinct SHA3-512 full canonical content IDs, pure ML-DSA full preimages, synthetic linked genesis/two blocks and exact quorum proof checked in Noble/OpenSSL and cold byte-replay; mixed profiles rejected (see `pq-hash-profile-research.md`). Local research digest registry and explicit SHA3-512 codec API verified against complete framed inputs (23 cross-backend comparisons); stale/mixed registries and legacy use rejected. Separate real H2 research wallet signs all five full frames; native interoperability and distinct recovery/encrypted chain-bound profile verified. Direct immutable H2 genesis builds full links from bundled source (no legacy hash), verifies separate chain pin, and refuses modified/self-consistent alternate source; H2 old-runtime startup fails closed. Direct H2 transaction signing/verification and bounded verified-only logical nonce index now pass focused native cross-verification and real H2 wallet graph/cold replay checks; caller must supply fresh trusted committed state, no durable pool or VM integration. Direct H2 block/phase/exact three-of-four certificate library now verifies pinned fixed roster, locally certified parent, exact body references, independent coordinates and full canonical signatures; actual H2 wallet and independent native/cold graph agree. Not BFT agreement or executed/durable finality. Actual built H2 Machine worker now executes pinned genesis and certified native transfers in fresh isolated subprocesses, authoritative contiguous nonce/dependency, whole-block rollback and exact cold replay; raw IPC blocked. Zero-fee/reward restricted execution candidate, not pre-vote validation, dynamic membership, durable or general VM execution. H2 worker now pre-executes designated-proposer candidates before QC with verified rollback; separate native H2 ledger persists exact canonical block/proof/bodies and SHA3-512 receipt via exclusive synced reservation store, replays all real VM state and recovers a genuine synthetic record-before-receipt crash. Known-prefix rollback requires independent tip pin; vote/journal/valid-round and network integration remain. H2 round-envelope/prevote verifier and coordinated local wallet sixth distinct full-preimage purpose now verify earlier-round proof, exact same original block and lock predicate; actual worker preview consumes justified re-proposal. Durable per-validator journal and active driver still open. Native H2 per-validator journal now sync-reserves exact unsigned decision and outgoing bytes, uses actual ledger guard and local lock/valid-round proof, checks signed round evidence, real synthetic SIGKILL before vote signature and precommit interruption recovery, four independent execution ledgers converge. Separate native H2 fixed-four timed driver and exact private wire now exercised on actual four-process static pinned PQ-TLS loopback; genesis plus three signed transfers, malformed frame/overspend negative, minority partition, authenticated nil round recovery, killed/restarted validator certified catch-up and exact executed state pass. Public transport, full production policy, scale and independent BFT review still open. Full active VM/message/consensus/storage/transport migration, exact release graph, formal approval and side-channel review open. |
| Consensus finality | Every accepted non-genesis block has canonical membership-bound portable quorum proof; verify before state mutation, replay, sync and observer acceptance; durable one-vote and cross-round locking/round-change protocol; externally reviewed safety/liveness and fault model. | Private `0.12.0` requires canonical finality proofs, durable cross-round locks, signed nil phases, quorum-based progress, verified f+1 catch-up and fsynced exact signed-message replay. Twelve-transfer PQ-TLS and a separate lagging-validator catch-up fixture pass. Exact unsigned-reservation recovery passed native precommit interruption and three single-validator signing-boundary tests; broader fault coverage, formal adversarial safety/liveness, resource and bounded gossip policy review remain open. |
| Randomness beacon | Independently reviewed threshold protocol; AVSS/share/commitment validation, finalized dealer set and epoch transition, private key/row custody, quorum-approved release, durable restart, deterministic VM consumption of finalized output. Test withholding, minority, partition and restore without substitute randomness. | Private four-validator test-only commitment contract executes actual finalized selection/release transactions; read-only observer verifies full canonical ancestry, producer/quorum proofs, exact contract state and sidecars on cold sync/restart. Additional actual distributed fixture keeps synthetic rows in separate validator processes, verifies local executed selection before opening, restarts a participant and finalizes release with another offline; standard native AES-256-GCM/HKDF-SHA512 research vault recovers encrypted rows with external fixture keys; VM rejects preview injection. Explicit exact-v8 research wallet-derived custody passed real validator restart/withholding without an adjacent master key. No production beacon/AVSS, hardened secure key custody, reviewed arithmetic or canonical system event validation yet. |
| Network | Authenticated key lifecycle and discovery, allowed TLS/profile negotiation, no fallback, bounded framing, peer authorization, recovery against malformed/downgrade cases; real native/browser support or explicit product restriction. | Private fixed-loopback RFC 9964 signed lease admission now gates TLS startup and application frames, with live expiry/revocation, pin/endpoint/trust invalidation and no fallback in Swarm and Peernet. Explicit Chain startup capability and private validator fixture passed. The separate fixed-roster research registry verifies actual finalized wallet binding and independent routing consent, executed/checkpointed state, cold replay, live revocation and no fallback on missing finality during explicit refresh. The Node-only Swarm resolved-endpoint guard validates real signed synthetic leases, all mock DNS results, authorized literal dial metadata, pin/lease refresh and actual-address comparison using mock socket metadata; existing loopback PQ transport unchanged. No integrated public dialer or actual public TLS evidence. Public canonical authorization/lifecycle, operational egress and rate policy, browser integration, scaling and release provenance open. |
| Wallet/chat | Real browser entry-point tests with isolated public-only/synthetic wallets, restore/export/import/lock, entropy and custody policy, physical store isolation, chain-bound signing/device authorization, rotation/revocation. | Normal browser entry now routes to an explicit offline v8 candidate workspace with encrypted profile catalog; fallback is blocked. Coordinated released v8 dependency and real browser/OPFS tests remain required. |
| Genesis and contract execution | Approved public allocations, finalized reviewed protocol/contract sources, deterministic byte generation and independent reproducible artifact comparisons, invariant validation and verification before any production genesis. | This validator provides read-only candidate evidence; final mainnet namespace/profile/allocations not approved or generated. |
| Release and external audit | Clean immutable source/artifact graph, dependency/SBOM review, independent crypto/consensus/security experts' reports with remediation, release and rollback procedures, fault/load/recovery tests at realistic sizes. | Three exact local wallet-v8, Swarm and Peernet tarballs reproduced byte-identically on the same toolchain; authentic isolated offline npm lock/ci, archive and installed byte parity, nested runtime resolution and CycloneDX SBOM verified (see `pq-local-artifact-qualification.md`). The later source isolation verifies eight native v8 validator/observer processes and 21 real worker processes with zero classical wallet import attempts and build-time static closure checks; legacy 4/5 compatibility packages remain installed. The earlier exact tarball snapshot must be rebuilt from this updated source. Full clean legacy-free distribution, cross-toolchain reproduction, reviewed publication and external audit are not complete. No launch authorization. |

Record each gate with exact source revisions, toolchain and dependency digests,
commands, pass/fail results, reviewed risk disposition and independent reviewer.
Do not treat an isolated proof-of-concept, unreviewed cryptographic scheme, test
count, green CI, or a checklist marked by its own implementer as an audit.
