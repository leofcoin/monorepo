# Transport before mainnet

Mainnet is **not launched**. The prelaunch policy rejects runtime startup under
its canonical and legacy names before Node or Chain opens stores or discovery;
there are no caller options to bypass the gate. The [PQ chain](experimental-pq.md)
remains a private experimental ledger. It defaults to classical peer transport;
WebTransport relay configuration is rejected for PQ because an explicit relay
template could escape local discovery. An explicit Node-only `pq-tls` transport
kind now supports a private static pinned mesh using compatible locally built
Peernet and Swarm candidates. The SDK rejects unsupported versions, classical
fallbacks, nonempty Stars, missing fixed routing IDs and browser activation.
`peernet.transportSecurity` reports `postQuantum: false` for classical or pending
native connections; only the ready native adapter can report its verified
private-loopback profile. This is not a public peer discovery solution.

This policy intentionally does not claim that a private Star URL makes all
transport traffic private or PQ-safe. The current adjacent projects are
Peernet (`@leofcoin/peernet`) and Swarm (`@netpeer/swarm`): Swarm opens WebRTC
(DTLS with its SDK-generated certificates and ICE discovery), WebTransport
(TLS/QUIC to a relay) or a Star circuit fallback. These paths do not enforce a
post-quantum authenticated end-to-end channel. A hybrid TLS exchange to the
Star/relay alone cannot authenticate the ultimate peer or prevent a malicious
relay from substituting application data. WebRTC has public STUN/TURN defaults;
private runtime tests must explicitly isolate their ICE configuration as well
as their stores/discovery endpoints.

There is a concrete native-stack option to investigate when developing the
transport rather than inventing cryptographic primitives:

```
node --test scripts/test-pq-tls-capability.js
```

This self-contained loopback capability probe needs the Node/OpenSSL runtime
and an `openssl` CLI that supports ML-DSA-87 certificate generation. It uses
fresh disposable, mutually authenticated ML-DSA-87 end-entity certificates and
constrains TLS 1.3 to `SecP384r1MLKEM1024` (RFC 10024) and `TLS_AES_256_GCM_SHA384`.
`test/helpers/pq-tls-reference.js` supplies a test-only native direct stream; it
requires exact peer certificate DER pins on both ends (distributed by a trusted
out-of-band mechanism) in addition to ordinary TLS trust and server-name checks.
The wrapper accepts no caller-supplied override of the required profile. It
verifies an authenticated exchange and rejection of classical-only key
share and signature configurations, missing/untrusted client certificates,
trusted-but-wrong peer certificates, and TLS 1.2. The probe is not part of the
production transport and proves neither public peer interoperability nor
browser support. Verified locally on Node v26.2.0 / OpenSSL 3.5.6; runtimes
without these capabilities fail the probe rather than choosing a fallback.

The adjacent Swarm and Peernet source candidates implement the pinned native
profile over private loopback. Tests cover large requests/responses, publication,
DHT fetch, malformed configuration and reconnect. This requires a coordinated
reviewed dependency release; no packages were published by these tests.
The adjacent Swarm also has a tested signed peer-record trust boundary using
RFC 9964 JWS, self-certified routing IDs, an independently authorized peer and
endpoint policy, atomic replay watermark, certificate pin rotation and terminal
revocation. An explicitly supplied trusted directory now gates the private
native TLS startup in Chain, Peernet and Swarm. It checks the current exact
endpoint and certificate before dialing, after mutual TLS and before sending or
dispatching application frames; idle sessions are checked periodically.
Expired, revoked, policy-removed or replaced leases disconnect and cannot
reconnect with the old static configuration. Missing compatible lease-admission
SDKs fail closed. There is no automatic dialing, DNS resolution or public
discovery. A finalized admission registry, public resolved-endpoint authorization
and reviewed distribution/rotation/resource policy remain required before
public discovery.
A private research fixture (`npm run test:e2e:pq-admission -- --output PATH`)
exercises an exact factory-deployed **test-only** registry with four explicit
synthetic wallet accounts and separately generated routing keys. A wallet-signed
registration binds a SHA-512 commitment to an exact signed discovery lease and
a separate ML-DSA-87 routing-key signature over its chain/version, wallet,
routing ID and lease digest. Merely copying another peer's public lease is
insufficient. The observer verifies complete bounded canonical ancestry,
producer and parent-derived quorum evidence, transaction bytes/signatures, exact
contract bytecode and both locally executed and checkpointed registry state.
It rejects missing or foreign sidecars, mismatched key/account/scope, expired
lease at registration, and absent finality; revocation is terminal for this
fixture. The signed lease is independently rechecked at the finalized block
timestamp for historical replay; current session admission still uses the
existing live directory's freshness and pin checks.

The private fixture can explicitly switch its test nodes from provisioned
loopback bootstrap peers to a verified current snapshot, and manually refresh
the policy after a finalized wallet revocation so existing connected sessions
are revalidated. Explicit reconnects using the revoked route stay refused;
an unreadable finalized proof during refresh closes sessions without reverting
to bootstrap. This is intentionally not an automatic production registry:
the toy contract cannot verify the off-chain routing proof, registration
authorization is a fixed synthetic roster, bootstrap on restart is explicit,
the history reader and sidecars are bounded test artifacts, and the snapshot
is manually refreshed. A production system must specify canonical in-protocol
validation, decentralized authorization of nonvalidator peers, automatic
fail-closed refresh and startup/replay gating, recovery/rotation/retention,
resource limits, and public resolved-endpoint enforcement. Do not deploy the
research contract or enable public listeners.

The adjacent Swarm candidate now has a Node-only
`PublicPqEndpointGuard` prelaunch boundary. With a trusted explicit resolver
and egress policy, it requires a current signed lease, rejects special-use
IP/DNS and any mixed unauthorized DNS answer (IANA registries reviewed
2026-12-27), returns a single-use frozen literal address/port/family and
signed TLS servername, rejects secondary DNS lookup and alternate-family
selection, and rechecks exact current lease, pin, operator policy and
connected address/port. Offline tests use genuine signed synthetic leases,
mock-only DNS/socket metadata, bounded timeout/cancellation and pin rotation.
The real private Swarm/Peernet/Chain loopback transport remains unchanged.
This is **not an integrated public dialer**; actual TLS socket enforcement,
ongoing authorization, public registry lifecycle, network egress controls,
real deployment interoperability and independent review remain required.
Do not enable public discovery/dialing on this evidence.

The next implementation must pin/verify PQ-capable peer identities across
public signaling, key agreement and the resulting end-to-end authenticated channel;
no fallback path may bypass that policy. Browser WebRTC certificate generation
only mandates classical RSA/ECDSA algorithms and does not offer a portable way
to enforce the same TLS groups and signature scheme. Evaluate a reviewed
end-to-end PQ transport for browser and native peers, or explicitly leave the
unsupported channels unavailable at launch. Also test replay, downgrade,
relay substitution, reconnect, malformed records, and full-size PQ messages.
Only after those boundaries, consensus, wallet recovery, genesis, and deployment
are reviewed/tested together should the prelaunch gate be replaced with actual
verified PQ transport enforcement.

References: [RFC 10024](https://datatracker.ietf.org/doc/html/rfc10024),
[IETF ML-DSA in TLS 1.3](https://datatracker.ietf.org/doc/html/draft-ietf-tls-mldsa),
[WebRTC security architecture](https://datatracker.ietf.org/doc/html/rfc8827),
[WebRTC certificate generation](https://www.w3.org/TR/2023/REC-webrtc-20230306/#dom-rtcpeerconnection-generatecertificate).
