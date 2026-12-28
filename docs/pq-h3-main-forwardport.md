# H3 controlled testnet RC1
Base: c7b010d145d9fcfb1125d7a0c7e21c9ebe93e705. Separate experimental
release branch; main and the earlier PR remain unchanged. No mainnet or
public-network activation.

The release combines H3 compact accounts, canonical transfer/genesis and
proof codecs, exclusive H3 SES Machine execution, synced non-overwriting
storage, independently verified ledger/journal/consensus, controlled
commissioning, custody, validator, observer and intake, and isolated H3
wallet and direct chat. The main governed PQ and classical pathways remain
separate. H3 chat is direct-message only with typed wallet/device proofs,
ML-DSA-87, ML-KEM-1024, AES-256-GCM and dedicated pinned native PQ-TLS
gateway links. See [H3 direct chat](h3-direct-chat.md).

## Controlled server artifact

Use the RC1 Linux x64 archive from the corresponding GitHub prerelease.
It includes the exact 18 locally reviewed package packs and installed
runtime, SHA256 inventory, provenance, runtime SBOM, operator instructions,
and nine controlled tests. The qualified runtime requires Node v24.24.0
with OpenSSL 3.5.10 and an OpenSSL CLI with ML-DSA-87 support.
Verify the published SHA256SUMS before extracting and running ./check.sh.

The registry manifest and lock in this source branch intentionally retain
the normal main versions. The separately reviewed native Swarm 0.12.0 and
Peernet 4.2.0 local packs differ from those same-version registry files.
The H3 multi-wallet provider is a separate explicit local artifact.
No local file-lock references are committed into the monorepo. The server
archive is not a registry publication, and installing npm registry
packages of the same version is not a substitute. Sources and bases
for the reviewed provider modifications are supplied separately.

## Qualification

- Main registry full core: 566/569 passed, 3 skipped, zero failures.
- Mac and Linux controlled H3 consensus/custody/intake/observer qualified.
- Direct chat: 21 wallet tests and 190 of 218 browser-node tests passed
  on macOS, with 28 opt-in skips; real Chrome verified a two-gateway
  message exchange. Linux controlled relay and native PQ TLS passed.
- Exact Linux RC1 runtime audit: no findings; 9 controlled tests pass,
  including the real four-validator wallet-to-observer handoff and
  separately pinned native direct chat gateways.

This is single-host loopback-only experimentation. Actual server
qualification, final distinct registry versions, public/multi-host
admission, durable chat delivery, Spaces and independent security
review remain outstanding. Not a production readiness claim.
