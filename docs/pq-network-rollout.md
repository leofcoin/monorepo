# PQ network rollout gates

## Current status: experimental testnet, not production-ready

`leofcoin:pq` has ML-DSA-87 wallet, transaction, consensus-message and block
producer signatures. This does **not** make the deployed server, Peernet,
Spaces, or the complete protocol post-quantum secure. Do not update a public
network expecting PQ peers to connect: [private SPQ/1 tests](experimental-pq.md)
require matching builds. The bundled testnet uses SPQ by default; custom
genesis files require explicit opt-in. No production genesis, funds migration, or remote deployment is
performed by this work.

The following boundaries are separate:

| Boundary | Current implementation | Deployment gate |
| --- | --- | --- |
| Ledger signatures | ML-DSA-87, explicit validated genesis/chain context, no classical fallback | Multi-process, multi-validator runtime/fault coverage and review |
| Peer sessions | Required SPQ/1 for online PQ nodes at Swarm's peer boundary | Independent review, released SDKs and real native/browser transport matrix |
| Randomness beacon | No beacon in PQ; deterministic proposer rotation below | Review the beacon-free rules and replay existing PQ history before coordinated rollout |
| Chat/Spaces | PQ v2 uses ML-KEM-1024 and ML-DSA-87; legacy networks retain P-256 | Review key distribution, device recovery, membership changes and migration separately |
| Passkey unlock | WebAuthn PRF wraps an encrypted wallet-profile password | Remains device/browser authentication; not a replacement for PQ ledger signatures or sessions |

ML-DSA is a digital-signature standard, not an encryption or key-agreement
algorithm. ML-KEM standardizes key encapsulation; choosing that primitive is
not itself an authenticated session protocol. See [FIPS 204](https://csrc.nist.gov/pubs/fips/204/final)
and [FIPS 203](https://csrc.nist.gov/pubs/fips/203/final).
[RFC 10024](https://www.rfc-editor.org/rfc/rfc10024.html) specifies hybrid key
agreement for TLS 1.3. Negotiating such a TLS group does not, by itself, prove
PQ authentication of the remote peer or end-to-end confidentiality through a
relay. Runtime/browser support and the negotiated peer connection must be
verified, not inferred from a URL or installed Node.js version.

## Preserve the existing fail-closed boundaries

- Without an SDK-issued session, the PQ chain rejects stars and automatic
  startup and installs an immutable rejecting `start` method. Transport
  overrides remain forbidden. Online sessions pin security and routing ID.
- The PQ connection monitor only runs for SPQ-enabled nodes. It does not
  probe external DNS or dial fallback network stars.
- `packages/chain/src/consensus/beacon.ts`, `beacon-round.ts`, and
  `beacon-envelope.ts` reject the classical beacon path for `leofcoin:pq`.
- `verifyPqBeaconActivationCertificate` verifies an immutable certificate of
  identity votes against a supplied validator snapshot. It does not validate
  DKG, prove the snapshot canonical, activate a beacon, or turn BLS into PQ.

Keep these guards until their replacement has passed the gates below. A
loopback Star is not a peer allowlist or network sandbox: discovery can
introduce remote peers, public ICE services, relay transport, or circuits.
Signing transactions does not make those channels confidential.

## Versioned session requirements

Before enabling PQ discovery, agree on a concrete supported session protocol
and threat model. Implement it at the reusable Peernet/Swarm boundary, not as
a chain-only bypass. The implementation and review must establish:

- Authentication binds the complete negotiated transcript, peer identities,
  stable app/network identifier, protocol version, and chain ID when applicable.
  A routing ID or Star namespace alone is not proof of identity or membership.
- The selected signature/KEM/session suite is explicit, authenticated, and
  versioned. Classical-only or unsupported peers fail closed, including every
  reconnect, transport switch, relay, and circuit fallback.
- Fresh session establishment, direction/role separation, key confirmation,
  replay rejection, and correct per-direction authenticated-encryption nonce
  and sequence handling. Tampering, reflection, cross-app/cross-chain reuse,
  and peer/key substitution fail before dispatching application messages.
- Session keys and secret encapsulation material never enter discovery
  metadata, genesis artifacts, logs, or plaintext persistent stores. Cleanup,
  rotation, compromise/recovery behavior, and the intended forward-secrecy
  guarantee are specified and tested rather than assumed.
- Uint8Array frames have canonical fields, exact crypto lengths, bounded
  payloads/handshakes/queues, timeouts, rate limits, and backpressure. Large PQ
  keys and signatures cannot create an unbounded allocation or retry path.
- The same security boundary covers native and browser peers. Relay and Star
  metadata remain untrusted. A transport's `connected` flag does not bypass
  session authentication.

Do not compose an ad-hoc KEM/signature/AEAD handshake and label it reviewed or
production-safe merely because its individual primitives are standardized.

## Test-only milestones before any network rollout

1. Keep offline wallet/genesis/node/validator startup isolated, with persistent
   encrypted profiles and explicit shared public genesis. Reject mismatching
   roots and classical/PQ mixing; preserve existing wallets and chain data.
2. Implement the chosen session boundary in separately versioned Peernet/Swarm
   releases with known-answer/interoperability tests and negative transcript,
   replay, downgrade, malformed-frame, exhaustion, and reconnect coverage.
3. Use disposable isolated roots and distinct processes/real browser realms in
   GitHub Actions. Establish authenticated native/native and browser/native
   sessions through each supported transport. Assert failure against a
   classical peer, wrong app/network/version/genesis, tampered handshake,
   malicious relay, stale session, and unavailable peer.
4. Run multiple eligible PQ validators against the same reviewed public
   genesis. Verify matching finalized hashes/state, catch-up with missing
   transaction bodies, restart/replay, partitions/rejoin, duplicate delivery,
   unavailable validators, and equivocation. Single-validator block creation
   is insufficient evidence of this boundary.
5. Review the beacon-free rules below independently of messaging. Do not
   substitute a hash of randomized signatures for threshold randomness.
6. Publish and pin the complete tested dependency graph. Check package installs
   outside the monorepo, browser artifacts, and the server/browser compatibility
   matrix. Only then enable a **disposable private** network behind an explicit
   release gate, with a reviewed rollback plan and operational visibility.

GitHub Actions verifies these release boundaries. A green build is a release
prerequisite, not a cryptographic audit. No milestone here authorizes deleting old roots,
rewriting an existing public genesis, automatically migrating balances, or
changing a deployed server.

## PQ consensus without a beacon

For the next height, use the canonical validator set from the parent (the
validator contract at genesis), ordered by ascending address. For nonnegative
safe-integer height h and round r the proposer is member (h + r) mod N,
computed exactly. This is predictable rotation, not lottery randomness.
Neither BLS/DKG nor a local random seed supplies contract entropy on PQ.

Validators simulate the ordered transactions, fees, governance changes and
subsidy in a disposable worker before prevoting. Each phase requires more
than two thirds of distinct members for its certificate. Persist reservations
and locks before releasing signatures. Never clear a signing journal to
recover participation. A conflicting lock requires a verified newer prevote
quorum, not elapsed time. Local worker loss stops signing; it is not evidence
of a bad transaction. Restore the last verified canonical checkpoint and
replay committed blocks before participating again.

Keep the existing genesis and chain ID. Before upgrading validators together,
replay a copy of the complete history and compare tip, state and implementation
hashes. The stronger execution budget check can reject a contract that used
to swallow its exhaustion exception. If history differs, stop and design a
height-gated activation; never skip a block or reset state. Node's V8 old-space
limit is not a process memory cap and does not apply to browser workers.
Execution units count instrumented function entries and loops, not all host
operations. Independent VM review and sustained multi-host runs remain required.
