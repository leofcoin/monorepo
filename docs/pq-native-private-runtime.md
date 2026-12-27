# Private native PQ ledger transport experiment

The production mainnet remains unavailable. Native Node can opt into a
private, static, loopback-only post-quantum TLS mesh using the accompanying
Swarm and Peernet source implementations. It is not a browser transport and
must not be treated as a public P2P or production launch configuration.

The chain accepts explicit `network: 'leofcoin:pq'`, a validated PQ genesis,
the matching PQ identity provider, an explicitly fixed `routingId`, `stars: []`
and `transport: {kind:'pq-tls', pqTls:{identity,listen,peers}}`. The private PQ
protocol is `0.12.0` and requires a fresh dedicated root and canonical detached
quorum proof for every block; older PQ histories are not relabeled. The TLS identity
is a separate provisioned certificate/key, not the wallet. Every remote peer
has an explicitly configured ID, fixed loopback endpoint, expected TLS server
name and exact trusted self-signed ML-DSA-87 leaf certificate. Use a unique
certificate subject for each peer and the expected host in SAN. No discovery,
relay, browser or classical fallback is permitted. An incompatible SDK or
failed required native transport prevents startup instead of changing mode.

The TLS profile requires mutual ML-DSA-87 authentication, exact bilateral
pins, a single RFC 10024 `SecP384r1MLKEM1024` key-agreement group and
TLS 1.3 AES-256-GCM. TLS ALPN binds the canonical network/chain identity and
both configured peer labels to the handshake. The transport reporter stays
pending until the native listener is initialized; all live peers in this
mode must report the pinned profile. It does not imply a live network exists
before peers authenticate.

## Verification

Build the compatible adjacent `@netpeer/swarm` and `@leofcoin/peernet` source
candidates, install their local build exports into an isolated test checkout
and build the chain. These candidate changes require coordinated release and
dependency integration before a normal registry install can use them; no
registry publication or dependency lock change is implied by a local test.

```sh
node scripts/test-pq-consensus-runtime.js --transport pq-tls --blocks 12
```

This test generates temporary, separate TLS keys/certificates with the OpenSSL
CLI (ML-DSA-87 support required), five statically configured loopback identities
and unique synthetic ledger accounts. It uses no existing wallet, Star, real
chain or public peer. The child fixture forbids all `fetch()` calls and tests
actual ML-DSA-87 validator enrollment, transactions, quorum, partition,
precommit crash/restart, cold replay and exact canonical state over the native
TLS adapter. The 12-transfer case passed with quorum proofs, native fsynced vote
and lock journal, signed nil votes, quorum-driven phase changes, and byte-exact
signed precommit replay after a crash before finality. The `--catch-up true`
variant also holds precommits in a later round to verify a lagging validator's
authenticated f+1 catch-up before finality. The `--crash-boundary reservation`
variant stops the synthetic proposer after its actual fsynced precommit
decision and before signed-envelope persistence. On reopening it verifies
the matching durable lock, revalidates authenticated proposal and archived
content, completes only the reserved vote, and persists the envelope before
sending it. The `wire` variant requires byte-identical replay once signed
bytes exist. Both fixtures check original block finality and cold recovery.
Independent review, broader fault coverage and the bounded local
timeout/gossip policy remain mandatory before mainnet.
Use `--lease-admission true` together with `--transport pq-tls` to require the
private signed-lease capability at every validator. The fixture generates
separate routing identities, signs endpoint/pin leases scoped to the validated
genesis, and uses dedicated file-backed directories. Exact compatible Swarm
and Peernet builds are required; absence of the capability is a hard error.
The mode remains fixed loopback, not general public discovery.
The ordinary `--transport webrtc` fixture remains the historical
local classical-DTLS baseline and does not claim PQ transport.

Public P2P discovery and key trust/rotation, browser end-to-end cryptography,
network scaling, external review, release engineering and the other launch
requirements remain separate work. See the [prelaunch transport policy](pq-transport-prelaunch.md).
