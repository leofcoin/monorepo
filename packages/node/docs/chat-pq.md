# Post-quantum chat v2 (pre-mainnet)

Chat uses `ML-KEM-1024` (NIST FIPS 203), `ML-DSA-87` (FIPS 204), HKDF-SHA512,
and AES-256-GCM. The implementation uses the same pinned `@noble/post-quantum`
0.7.1 library as the experimental PQ chain, not a bespoke KEM or signature
implementation. Every direct message creates a fresh encapsulation and IV; the
KDF binds the full authenticated envelope header, including the two account
certificates, recipient, KEM ciphertext and IV. Device signatures separate
Space documents/envelopes, direct envelopes, approvals, inbox requests and
receipts using explicit FIPS contexts. The KEM uses static recipient keys: the
protocol does **not** provide post-compromise forward secrecy against disclosure
of those device keys. Browser compromise (including origin XSS) is out of scope.

The account-signed device certificate specifies suite and wire version exactly.
The configured local chain ID is required for every network except the
explicitly classical `leofcoin:peach` testnet. Its account proof uses the existing
32-byte chain digest signing interface; Peach alone can use its existing
classical account signer. Its chat device signatures/encryption are PQ, but its
classical account proof is not quantum-resistant authentication. All other
networks require a canonical PQ account and a valid chain-bound ML-DSA-87 proof;
legacy account proofs, mismatched genesis contexts or missing chain identity
fail closed. The existing chain digest and address formats impose their own
security bounds; algorithm names alone do not prove a system-wide security
category.

The v2 network topic is scoped to the locally configured network and validated
chain identity. It does not negotiate or accept v1 envelopes, and it does not
activate a v1 Peernet archive adapter. The browser's shared-node facade only
forwards that exact topic with the same packet size limit. Chat itself does not
upgrade Peernet's underlying peer authentication, transport confidentiality or
metadata exposure: these are separate protocol boundaries. There is no claim of
a cryptographic audit, production transport deployment, or quantum-safe mainnet.
The normal browser shell still requires a genuine local PQ wallet signer and PQ
chain integration; a standalone PQ wallet page is not the regular shell.

Browser chat v2 keeps local AES storage/wrapping keys nonextractable and stores
wrapped PQ device secrets, never raw bytes, in its own IndexedDB database.
Existing v1 devices/history remain untouched and are not accepted as v2 chat
identities. Large encrypted control records and transport queues use bounded
IndexedDB storage; v2 transport writes serialize across tabs and are considered
pending only after storage succeeds. The existing signed Space application
schema remains intact, including membership/epoch checks, owner authority and
key rotation. Its v2 signature context and verified v2 certificates prevent a
legacy signed document from being accepted as a PQ document. Bounds are raised
for the real ML-KEM/ML-DSA sizes (maximum 1 MiB per chat packet, 512 KiB per
encrypted Space control, 64 KiB invitation binary). Full signed invitations
remain copyable/pasteable; their proof exceeds single standards-compliant QR
capacity, so the UI does not truncate it or display a misleading QR image.

Tests exercise synthetic PQ accounts and wrapped disposable keys, wrong genesis,
legacy/downgrade and tampering rejection, direct/content/receipt signature
domains, eight full-PQ account members with encrypted membership rotation,
renewal, delivery persistence and simulated browser-tab forwarding. Real
browser storage/WebRTC, multi-peer load and independent cryptographic review
remain required before deployment; test fixtures use no real wallet or chain.
