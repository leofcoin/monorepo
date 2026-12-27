# Leofcoin H2 — local private testnet release (2026-12-27)

**Research-only.** Four real independent validators on `127.0.0.1`, fixed roster, publicly known synthetic wallet seeds, 250 synthetic units per validator, zero economic value. Actual H2 chain ID, canonical ML-DSA-87 signatures, SHA3-512 content IDs, static native pinned post-quantum TLS, transaction preview, durable journal and 3-of-4 finality during the session. No public nodes, no real wallets, no actual currency, no mainnet. Each start creates a fresh isolated temporary root and ephemeral TLS certificates. Normal stop removes the root. This is a foreground local session, not a persistent service or production node.

## Start on the tested Mac

```sh
cd ~/Documents/Github/monorepo/.builder-cache/pq-h2-private-release/20261227
./start.sh
```

Wait for `PRIVATE H2 TESTNET READY`, then type:

```text
status
transfer 0 1 4
status
stop
```

Validator indices are 0–3. The second status should show balances 246 and 254 instead of 250, and sender nonce 1. `stop`/Ctrl+C closes all four local processes and removes disposable data. No funds are transferred outside the synthetic session. The operator accepts only status, bounded synthetic transfers and stop; it does not expose a server API or take external addresses. If a command fails, check status before retrying. Do not edit the runtime's data directories or configure external peers.

`./smoke.sh` runs the full actual four-validator scenario (genesis, signed transfers, malformed-frame/over-balance rejection, minority partition, authenticated round change, restart and certified catch-up). It shuts the local validators down and writes `evidence/user-smoke-report.json`.

Requirements: tested on Darwin arm64, Node 26.2.0 with Node OpenSSL 3.5.6, OpenSSL CLI 4.1.0, Python 3 (with hashlib.file_digest), and availability of local ephemeral TCP ports. The launch wrappers verify local file inventory before execution. They do not download packages. Copy/archive the entire directory before cache cleanup; the included runtime has platform-specific native dependencies. The inventory is a local consistency check, **not a signed release or security certification**.

## Reproducible evidence and limitations

- Four exact local package artifacts in `tar1` and `tar2`, byte-identical across repeats. Wallet tarballs are separately rebuilt from exact local source; the other three are repeated packs of the actual tested installed package artifacts, not independent source rebuilds.
- `fixture/package-lock.json` is a genuine npm-generated lock using exact local `file:../tar2/*.tgz` references and verified SHA-512 SRI; clean offline install with 162 packages and exact installed bytes verified. `fixture-sbom.cyclonedx.json` describes the installed fixture (161 components), not the full runtime dependency graph. `cache` contains the separate scoped offline dependency content. `provenance.json` records sources and exact hashes.
- `runtime` contains selected exact previously tested compiled workspace and dependency bytes, plus a local foreground operator. Its copied root package lock is source provenance only: installed local overlays differ from the original registry-lock resolution. This is **not a whole-monorepo clean install or a portable release for Linux/cloud**. No live monorepo node_modules were changed.
- `evidence` contains source patch, 616 passing core tests, one optional skip, original two private network tests, relocated network test, and interactive operator verification. The old stale seed lock is preserved as negative evidence and must not be used. No registry or public release occurred.
- Before production deployment: full monetary policy/general VM and dynamic membership, production public transport/admission and browser lifecycle, independently reviewed beacon and custody, adversarial scale and consensus analysis, exact clean production dependency graph, independent external audit and verified fixes. Mainnet is blocked.
