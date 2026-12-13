# monorepo

## Workspace builds

After `npm ci`, use Rage 1.2+ to build the declared npm workspaces in dependency
order. Packages without a build script, such as the JavaScript faucet, are
skipped; real build failures still fail the command.

```sh
npm run build-all                 # Full workspace build, including browser node
npm run build:workspaces          # Incremental build using successful-build cache
npm run build:workspaces -- --dry-run --jobs 2
```

Dependency, lockfile and shared build-config changes invalidate the affected
cache. Use `--jobs` to bound parallel builds. `npm run build` / `build:core`
remain available for the existing core-only build used during releases.
Building packages does not start a node or change genesis, identities or chain data.

### Custom experimental PQ genesis (not required for the bundled network)

After building the core packages, `node scripts/create-pq-genesis.js public-config.json`
prints a reproducible PQ genesis bundle to stdout. The JSON input must contain
exactly `creator`, `target`, `initial`, `allocations` and `dexFactory`.
`creator` and allocation `address` values are checksummed `LFC-PQ1:` payment addresses;
`target`, `initial` and allocation `amount` values are positive integer base-unit
strings. Allocations must sum to `initial` and include the creator. Set
`dexFactory` explicitly to `true` or `false`. Allocation order and this choice
affect the genesis and chain ID. Never put passwords, seeds or private keys in
the configuration. Review and distribute the same output bundle and chain ID
to every node; the command does not create identities or start a chain.
An input has this shape (replace every placeholder with reviewed values):

```json
{
  "creator": "<creator PQ address>",
  "target": "<target supply in base units>",
  "initial": "<initial supply in base units>",
  "allocations": [{ "address": "<creator PQ address>", "amount": "<initial supply in base units>" }],
  "dexFactory": false
}
```

This is a private-chain prototype, not a production-ready quantum-secure
network. The browser wallet does not yet start a PQ chain, and other consensus
and transport cryptography still needs review. PQ peer transport is offline
by default. [Experimental SPQ/1](docs/experimental-pq.md) requires matching
Peernet and Swarm builds, explicit opt-in and an explicit Star. The browser
uses a private workspace snapshot of wallet v8. The shareable
`LFC-PQ1:` payment form has a SHA-256 checksum and is decoded to the existing
internal `lfc-pq1:` account before a transfer. The checksum does not authenticate
the recipient or identify a genesis. PQ address QR codes are dense; the QR
contains only the address, while payment amounts and notes are in the link.
Experimental PQ beacon shares use a dedicated, chain-bound wallet-derived key,
not randomized ML-DSA signatures. PQ activation through the persistent beacon
lifecycle is disabled until certificates are verified against canonical
validator state and the classical beacon is replaced.

The explicit offline operator path is `npm run pq:wallet:init`, followed by
`npm run pq:validator -- --genesis /absolute/path/pq-genesis.json` (or `pq:node`).
It uses a dedicated encrypted host profile and private generated password;
existing wallets are not migrated or replaced. See the
[offline instructions](docs/experimental-pq.md#offline-operator-commands) and
[remaining network rollout gates](docs/pq-network-rollout.md). **Do not update
the public server expecting connected PQ nodes yet.**

`@leofcoin/storage` is maintained locally in [packages/storage](./packages/storage).
Both core build/test scripts include it before dependent packages; existing
package imports and on-disk data remain compatible.

The workspace requires `@leofcoin/multi-wallet` 4.0.1 or later in the 4.x
series. Version 4.0.0 restores some named-network backups with the wrong
derivation path and must not be used. Version 4 changes mnemonic and child-key
derivation, so existing v3 phrases may be invalid or derive different
addresses. Back up existing identities with v3 and verify restored addresses
before upgrading or transferring funds; do not assume a mnemonic alone
reconstructs the same identity.

## Local validator

After `npm ci` and `npm run build`, on the host with the existing PQ validator wallet:

```sh
npm run validator
```

This uses the [pinned PQ testnet genesis](packages/launch-chain/pq-genesis.json),
`~/.leofcoin/pq` and required SPQ/1 via `wss://star.leofcoin.org`. No separate
operator package, password prompt, genesis generation or wallet migration.
On a separate host, `npx leofcoin node` from an installation of
`@leofcoin/launch-chain` 0.6+ provisions an independent observer in an empty root.
See the [launcher guide](packages/launch-chain/README.md) for flags and recovery.
PQ does not expose the classical HTTP/WS endpoints.

Use `npm run validator -- --network leofcoin:peach` only for an existing Peach
installation. Only that explicit network uses the legacy genesis password file.
