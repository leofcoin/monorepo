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
The local four-validator fixture checks PQ-signed transfers, quorum, minority
partition, recovery from process loss and cold synchronization. This validates
honest/faulted runtime behavior, not Byzantine finality. Before launch, require
portable quorum certificates verified against the canonical membership snapshot
at the block height across every external block acceptance, sync and replay
path, plus a durable cross-round vote-lock/round-change protocol with independent
safety and liveness review. Merely validating a producer proof is not evidence
of quorum finality. Never relax validation to make a partition test pass.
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

If unbiased distributed randomness is required for launch, this remains a
release blocker. Do not replace the unique BLS threshold signature by a hash of
a quorum's ordinary ML-DSA signatures: different signer subsets and randomized
signatures produce different outputs, and withholding or grinding can bias a
naive commit-reveal or last-block-hash scheme. A replacement needs an externally
reviewed PQ protocol with explicit adversary/fault model, distributed key
generation, bias resistance, unpredictability, public verification, liveness,
deterministic canonical output, membership/epoch handling and durable recovery.
NIST's [multi-party threshold cryptography project](https://csrc.nist.gov/Projects/threshold-cryptography)
is still evaluating threshold constructions; standard ML-DSA on its own does
not standardize a threshold randomness beacon. Do not invent a production
threshold primitive. If launch does not need contract randomness, make that an
explicit documented protocol exclusion rather than an implicit fallback.

## Other independent launch gates

- **Wallet:** choose the reviewed PQ-only wallet release, deterministic recovery
  and account derivation; create/recover/import/export synthetic wallets in
  actual user entry points. Bind keys to the validated chain context and reject
  legacy or untrusted address/scheme substitution. Protect persisted encrypted
  backups and recovery phrases; no real user keys needed for tests. The legacy
  BIP39 sample in the experimental ledger is not the final wallet format.
- **Peernet:** require negotiated PQ-authenticated encryption with explicit
  downgrade rejection for peer identity, signaling, discovery and data transport.
  A PQ ledger signature does not upgrade classical WebRTC DTLS, WebTransport/TLS
  or relay/circuit paths. Test actual Node and browser implementations locally,
  verify certificate trust/identity and group negotiation, and exercise relay,
  reconnect, malformed handshake and replay. No unverified remote peer should
  assert its own capability.
- **Chat:** require independent PQ account/device authentication, PQ key
  establishment, authenticated encryption and key rotation/revocation. Reject
  legacy downgrade in PQ mode and validate malformed keys, replays, tampering,
  cross-chain context, device membership and address ownership. Do not equate
  end-to-end payload encryption with quantum-safe signaling or transport.
- **Genesis/release:** generate fresh PQ genesis from public allocations only,
  validate it independently from reviewed contract sources, reproduce exact
  chain identity and freeze the agreed protocol/version. Test entire release
  builds with real Node and browser entry points, fault runs, dependency and
  cryptographic review. No public activation or claim of unconditional quantum
  safety before the required gates are satisfied.
