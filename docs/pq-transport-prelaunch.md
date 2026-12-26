# Transport before mainnet

Mainnet is **not launched**. The prelaunch policy rejects runtime startup under
its canonical and legacy names before Node or Chain opens stores or discovery;
there are no caller options to bypass the gate. The [PQ chain](experimental-pq.md) remains a
private experimental ledger using the existing classical peer transport.
WebTransport relay configuration is rejected for the PQ experiment because an
explicit relay template could escape local discovery.
`peernet.transportSecurity` is an immutable runtime report and currently
explicitly reports `postQuantum: false`, even with an ML-DSA identity.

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

The next implementation must pin/verify PQ-capable peer identities across
signaling, key agreement and the resulting end-to-end authenticated channel;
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
