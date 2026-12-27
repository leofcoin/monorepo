# H2 public testnet commissioning — preparation only

Goal: a new public testnet for synthetic test currency, with a fixed four-validator roster. The existing private demo is not the public testnet. Its deterministic keys are public and must never be used on shared hosts. Mainnet activation remains disabled. No public socket, deployment, DNS change or remote host is provisioned by this guide.

## Topology and trust boundary

- Four independently administered validator processes. Each operator generates a fresh H2 wallet and separate ML-DSA-87 transport key locally. Only public descriptor and certificate leave the operator's host. Recovery material and passwords must never be included in the plan.
- Consensus traffic continues to use the verified native pinned PQ TLS protocol over explicitly controlled private tunnels/overlay. Do not remove the existing loopback restriction or expose validator listeners directly to the Internet. Individual validator endpoints remain private; the tunnel must deliver the expected pinned peer rather than become a new source of trust.
- A separately security-reviewed public access layer (read-only explorer/observer and bounded signed-transaction ingress) is the intended public entry point. It must not expose validator wallet, arbitrary RPC, journal, or unrestricted consensus messaging. The independent certified observer and loopback read API are implemented for controlled rehearsal; signed public intake, automated controlled record transfer and actual multi-host connectivity are not qualified. The local persistent validator and commissioning tools are implemented and loopback tested below.
- Four separate hosts with persistent data roots are required for meaningful fault testing. A single-laptop demo does not qualify network operations. Choose hosts, access controls, release platform/Node/OpenSSL, ports and owner-operated key custody before commissioning. No vendor/subscription is selected by this document.

## Establish a public genesis candidate

The public plan contains exactly `schema`, `creator`, `initial`, `target`, `allocations`, `dexFactory`, and `validators`. Set `schema` to `leofcoin:h2-public-testnet-plan:v1`; use four independently generated H2 account addresses and self-signed ML-DSA-87 leaf certificates with distinct subject, public key and certificate fingerprints. Certificate SAN must include `localhost` for the private loopback overlay. Each public validator entry contains `peerId`, `account` and `certificate` (single public certificate PEM, never private key). Allocations are `{address, amount}` objects with canonical positive base-unit strings. All committee members must be funded, creator must be a committee member, and allocations must sum exactly to `initial`. Target equals initial for zero-issuance testnet. Supply and allocations are **synthetic test units**, not production tokenomics. Explicitly select `dexFactory` true or false. Arbitrary contract execution, fee and subsidy policy remain disabled in this H2 profile.

Run from an isolated built workspace using the exact qualified H2 dependencies; the existing live workspace dependency installation may be stale:

```sh
# Writes a new public manifest only when your shell's noclobber mode allows it.
set -C
node scripts/prepare-pq-h2-testnet.js prepare public-plan.json > public-bundle.json
```

This produces canonical public genesis bytes (base64), the H2 chain ID, SHA-512 artifact and bundle fingerprints, a sorted peer roster with full certificates and their fingerprints, and explicit non-activation status. The bundle hash binds the full commissioning metadata, not just chain state; the chain ID binds canonical genesis semantics. It is not a signature/certificate authorization. Exchange the expected chain ID and full bundle SHA-512 over an independently authenticated channel between operators. Each independently rebuilds and verifies:

```sh
node scripts/prepare-pq-h2-testnet.js verify public-bundle.json <expected-chain-id> <expected-bundle-sha512>
```

A verified bundle cannot be used as proof that an endpoint owner controls a validator wallet. Each operator must verify the shared genesis and its own identity against a securely recovered or generated local key, import the chain-bound encrypted profile and prove key possession through genuine handshake/signing before any shared network is started. The verifier rejects the known local-demo accounts, duplicate roster/transport identities or subject names, public PEM containing non-certificate material, invalid/classical certificates, any attempt to enable public activation, and altered genesis or policy. It performs no private-key access or network operations.

## Operator-local identity and persistent validator (implemented, loopback tested)

The following commands are **for each authorized operator on their own host**, not for collecting credentials centrally. Use the exact qualified wallet package and compiled runtime; the old live installed workspace packages are not suitable. Set `LEOFCOIN_PQ_H2_WALLET_PACKAGE_DIR` to the verified local package root. Use a strong private wallet password in a separately protected owner-only file (`0600`), created locally by the operator. Never pass a password or recovery phrase on the command line, log it, or send it to the coordinator.

1. Generate a fresh identity on each host. The helper generates a random H2 recovery phrase and writes it through the wallet's existing scrypt/AES-GCM authenticated envelope under a separate staging domain. It also generates a distinct ML-DSA-87 TLS key and self-signed leaf with localhost SAN, in a new `0700` directory. Only the public descriptor path is printed. The TLS key is a protected local PEM, not hardware-backed custody.

```sh
node scripts/pq-h2-testnet-custody.js generate /absolute/private/lfc-h2-identity-node-a node-a /absolute/private/password-file
```

Share **only** `descriptor.json`. Do not share `staging.encrypted`, `tls.key`, the password file or `wallet.json`. Collect all four public descriptors, assemble the public plan, and verify the resulting bundle and independent pins as described above. Keep an offline protected recovery backup; the encrypted staging file is retained deliberately and never changed or deleted automatically.

2. Bind the local identity after independent verification. This verifies the descriptor, encrypted staging identity, exact certificate key and both public pins. It writes the actual chain-bound encrypted H2 wallet profile with exclusive creation. Existing files are never overwritten.

```sh
node scripts/pq-h2-testnet-custody.js bind /absolute/private/lfc-h2-identity-node-a node-a /absolute/private/password-file /absolute/public/bundle.json <expected-chain-id> <expected-bundle-sha512>
```

3. Configure each operator with a private owner-only JSON file. The field set is exact; example **placeholders** must be replaced with actual independently verified values. Ports here are example local-only ports, not publicly reachable settings. Each host's three loopback forwards must map to the other three authenticated peer endpoints over a controlled overlay. The validator itself has no ability to dial or listen outside loopback and no Star fallback.

```json
{
  "schema": "leofcoin:h2-controlled-validator:v1",
  "bundleFile": "/absolute/public/bundle.json",
  "expectedChainId": "<independently approved chain ID>",
  "expectedBundleSha512": "<independently approved bundle hash>",
  "peerId": "node-a",
  "walletProfileFile": "/absolute/private/lfc-h2-identity-node-a/wallet.json",
  "passwordFile": "/absolute/private/password-file",
  "tlsKeyFile": "/absolute/private/lfc-h2-identity-node-a/tls.key",
  "dataRoot": "/absolute/private/lfc-h2-testnet-node-a",
  "listenPort": 21001,
  "peerPorts": [
    {"peerId": "node-b", "port": 21002},
    {"peerId": "node-c", "port": 21003},
    {"peerId": "node-d", "port": 21004}
  ],
  "minimumTip": null
}
```

4. Initialize exactly once and then run the persistent process in the foreground. Initialization must use a new dedicated canonical directory; `run` requires its existing ledger and signing journal. It does not initialize, reset or delete state. Never initialize over a previous validator state. After a successful independently verified milestone, keep a trusted minimum tip externally and supply `minimumTip` `{ "index": "<decimal height>", "id": "<certified block ID>" }` before restarting. A local ledger alone cannot detect removal of a complete valid suffix. The current runner requires explicit operator custody and allows only `status`, `submit <absolute canonical signed transaction file>`, `export <index> <absolute owner-only directory>` and `stop` on its **local stdin**. Submission is admission, not confirmation; check certified status. No public RPC is implemented.

```sh
node scripts/pq-h2-testnet-validator.js init /absolute/private/operator.json
node scripts/pq-h2-testnet-validator.js run /absolute/private/operator.json
```

The actual isolated tests passed with four newly generated synthetic identities, distinct transport keys, chain-bound encrypted wallets, four native persistent validator roots and real PQ TLS. Negative checks covered the known demo identities, duplicated/classical certificates, altered policy, independently incorrect chain/bundle pins, wrong password and wallet, unsafe file permissions, and repeated initialization. A signed native transfer finalized on all four, another finalized with one process killed, and the same restarted durable root caught up to the independently anchored certified state. Normal stop closed the processes. These tests are on loopback and do not establish multi-host/public safety. No actual production or operator keys were generated by the automated tests.

## Independent certified observer (controlled loopback)

Create a separate host/user and owner-only parent directory for the observer, with no validator wallet, TLS key or signing journal. Copy the public bundle and independently verify both pins. Use a separate config with exactly these fields:

```json
{
  "schema": "leofcoin:h2-controlled-observer:v1",
  "bundleFile": "/absolute/public/bundle.json",
  "expectedChainId": "<independently approved chain ID>",
  "expectedBundleSha512": "<independently approved bundle hash>",
  "dataRoot": "/absolute/observer/lfc-h2-observer",
  "listenPort": 22001,
  "minimumTip": null
}
```

```sh
node scripts/pq-h2-testnet-observer.js init /absolute/observer/config.json
node scripts/pq-h2-testnet-observer.js run /absolute/observer/config.json
```

Initialize only once; subsequent starts replay the local independently verified complete chain. The observer never loads a validator wallet or journal, signs, receives validator consensus messages, or treats remote snapshots as trust. It uses the actual native H2 ledger and Machine worker to verify and execute each complete canonical block, transaction body and quorum certificate. The independent chain/bundle pins bind the genesis; the external minimum tip detects rollback of a known complete prefix.

On a controlled validator console, `export 0 /absolute/private/export-directory` exports the already committed block plus exact round, certificate and ordered transactions into a new non-overwriting file `block-0000.bin`. The output directory must already be owner-only. Move **only** these public record files over a separately authorized controlled transfer; then enter `ingest /absolute/observer/records/block-0000.bin` at the observer's local console, followed by contiguous subsequent blocks. This path does not trust the exporter; it checks canonical encoding, exact chain, block identity, certificate and native execution before exposing durable state. Retrying an identical certified record is idempotent. A different record at a committed coordinate is refused by the ledger; independently certified variants require reconciliation, not overwriting. Never copy a validator's database, signing journal or keys into the observer.

The loopback-only read API exposes exactly `GET /status` and `GET /record/<canonical decimal index>`; all other routes and mutation methods are refused. Status reports the observer's last verified tip and validator account balances, not a guarantee of upstream freshness. It has bounded HTTP headers, connection count/lifetime, one active read and a simple global request cap. It does not expose a public listener, accept transaction submissions or provide authenticated freshness. External ingress, automated record delivery, real distributed reachability, HTTP/TLS public gateway, service isolation and load testing remain independent launch gates. Supply a trusted minimum tip independently after a verified checkpoint; do not treat a remote HTTP response as an independently trusted rollback anchor.

### Controlled test evidence and current blocker

An isolated integration run passed with four actual PQ TLS validators plus a separate observer: two finalized transfers, a validator restart and catch-up, independent observer replay, rejection of out-of-order and altered certificates, identical-record retry, byte-identical HTTP retrieval, mutation refusal, observer SIGKILL and restart with an independent tip, and final exact balances/nonces. A different sequence with the observer checks *between* transfers timed out waiting for the second transfer to reach all three remaining validators after one stopped. This failure is retained in the test evidence; its cause has not been established. Longer-idle and validator-outage liveness must be reproduced and qualified before public activation. Passing the observer replay does not resolve that separate liveness blocker. A subsequent ordinary ten-second idle interval followed by graceful validator maintenance did complete the second transfer on the remaining three nodes and the restarted validator caught up (56.3 seconds for the entire isolated test). This is a distinct positive maintenance result, not a resolution of the earlier abrupt-outage failure.

## Separate signed-transfer intake (controlled loopback)

The intake does not contain a wallet, signing journal, peer transport or ledger. It independently verifies canonical signed H2 native transfers against the pinned public genesis, rejects foreign/invalid signatures and unsupported methods, and retains a bounded **volatile** queue. HTTP acknowledgement is not authoritative admission, durable receipt, confirmation or finality. It does not check balances, committed nonces or dependencies; validators independently verify those against actual committed state. Clients must retry if the process restarts and check independently verified chain records for finality.

Use a separate user/host with no access to validator secrets and exactly this configuration:

```json
{
  "schema": "leofcoin:h2-controlled-intake:v1",
  "bundleFile": "/absolute/public/bundle.json",
  "expectedChainId": "<independently approved chain ID>",
  "expectedBundleSha512": "<independently approved bundle hash>",
  "listenPort": 22002
}
```

```sh
node scripts/pq-h2-testnet-intake.js /absolute/intake/config.json
```

Only `POST /transaction` on loopback with `Content-Type: application/octet-stream` and a canonical bounded Content-Length is accepted. The binary body must be an already-signed canonical native transfer. The service accepts a maximum 32 KiB per body, 32 entries and 1 MiB of signed bytes, one active verification, eight connections and a global eight-request-per-second window; it closes connections after a bounded lifetime. Duplicate exact queued bytes are idempotent and different content for a queued nonce is refused. No arbitrary RPC, signing, public listen, browser-origin requests, transfer encoding, key discovery, peer or validator commands.

At the **local operator console**, use `status`, `export <transaction ID> <absolute owner-only directory>`, `discard <transaction ID>` or `stop`. Export writes exact verified bytes to a new transaction file without overwrite. Copy only those public signed bytes through the approved controlled handoff to the validator, and invoke its separate local `submit <absolute signed transaction file>` command. The validator re-verifies signature, native transfer, nonce, dependencies and actual balance; observe independent certification before declaring success. Discarding from the volatile intake is only a local queue operation, not a cancellation on the chain. Export does not remove a pending item, and stopping clears volatile state. Do not copy validator keys or expose the validator or operator console. Automated authenticated relay, durable queue receipt if desired, rate limits at the real public gateway, resource testing, and independent review remain required.

The controlled intake integration passed with real synthetic signed transfers: malformed signature/method and oversized body refused, duplicate and queued nonce conflict checked, rate limiting observed, browser-origin request refused, exact non-overwriting file export, volatile queue reset after process kill, actual validator refusal of a syntactically valid but overspending signed transfer, actual finality of the exported valid transfer and independent durable validator restart. This is a local integration result only: the exact 32-entry limit was subsequently confirmed, including duplicate handling at capacity and freeing one slot only through local discard. Sustained load qualification, automated authenticated relay and the prior idle/failover timeout remain launch gates.

## Required remaining launch steps (not optional)

1. Controlled multi-host overlay: host separation, trusted peer port mapping, authenticated route/certificate pins, firewalls, reconnect and certificate rotation/expiry. Exercise partition/rejoin, minority failure, authenticated catch-up, stale/revoked access and host outage on actual separate hosts. Certificate generation in the current helper uses a 30-day test certificate; coordinate fresh pins before expiry, never bypass validation.
2. Independent public access: automated controlled certified-record delivery, hardening of the loopback observer/read API and hardening and controlled relay for the bounded signed transaction intake with canonical validation, no access to signing keys or consensus control. Harden service limits, isolate from validators, validate TLS and safe browser/native client path. Do not advertise a public endpoint before these checks pass.
3. Exact host-platform build: frozen package graph, lock/SBOM, verified code for approved Linux or other host architecture, explicit rollback/operational monitoring and independent security review of the public testnet threat surface. Existing local Darwin/arm64 release is not a deployable Linux service. Review unbound recovery staging and operator-local TLS key custody before deployment.
4. Approve testnet name/genesis and hosting configuration with the project owner. No real funds, no mainnet, no public promotion until the actual hosted environment passes its own verification. Public testnet readiness does not waive production economic/general VM, dynamic membership, randomness and independent audit gates.
