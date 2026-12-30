# @leofcoin/launch-chain

## Default H3 compact-address testnet

The H3 prerelease selects H3 by default. The separate legacy network below is NOT H3. Its long `lfc-pql:` account is not a
compact H3 account and cannot be shortened or converted on that chain.
In the H3-admission development checkout, use:

```sh
leofcoin account # initializes a fresh H3 wallet with a generated private password if needed
leofcoin node # read-only certified H3 P2P observer
leofcoin validator --initialize # explicit new H3 journal; never resets
leofcoin validator # use existing H3 operator config
```

These offline commands use an independent `~/.leofcoin/h3-lfc` root and an
exact npm wallet dependency. H3 validator participation uses the separate
native H3 operator runtime documented in `docs/h3-validator-admission.md`,
not the legacy validator below. These H3 launcher changes are not yet a
published launcher release.

## Explicit legacy experimental PQ testnet

Node.js 24.15+ on Linux/macOS. The stable legacy version (0.6.x) uses `leofcoin node`, `leofcoin validator`,
`launch()`, `startNode()` and `startValidator()` use the same pinned
`leofcoin:pq` genesis. The chain ID is
`lfc:163ff1f7b05b95065a93d691f6873418ee4c603011ff5503b972d739a71f5407`.
The launcher verifies the public bundle before opening a wallet. Keep this
exact v3 genesis across upgrades. Prior experimental PQ state and routing keys
belong to a different chain. Stop the old process and use a clean, private
directory with the original validator profile and password only for this new
test chain. Never clear a signing journal for a chain you will reuse. Do not regenerate it or import a Peach ledger.

In a dedicated server project, use the same root overrides as the SPQ CI
candidate. A dependency's npm overrides are not inherited. Keep the reviewed
lockfile and use `npm ci` on subsequent deployments. Do not start a package
that still resolves the obsolete Showdown-based endpoints release.

```sh
npm init -y
npm pkg set 'overrides.tar=^8.0.2' 'overrides.ws=^8.23.0'
npm install @leofcoin/launch-chain
npm audit --omit=dev
```

After checking the resolved versions and audit report:

```sh
npx leofcoin node
# Or under PM2, instead of the foreground process:
pm2 start node_modules/.bin/leofcoin --name leofcoin-pq -- node
```

Discovery defaults to `wss://star.leofcoin.org`. The app/network, protocol
version and chain ID separate discovery from Peach. The Star sees metadata;
it is not access control. Online peers require experimental SPQ/1, never
plaintext fallback. The PQ faucet uses a separate funded profile. API listeners are
disabled by default. On an online observer use
`leofcoin node --http-port 8080 --ws-port 4040` to opt in on IPv4 loopback.
Validators, offline and custom chains never expose the bundled API.
Use `launch({ mode: 'remote', http: [{ port: 8080 }], ws: [{ port: 4040 }] })`
for a local client or trusted SSH tunnel. The API is binary local IPC, not
an SPQ peer session: do not expose these ports, proxy them publicly or use
on a shared host without access controls. Clients pin the bundled genesis.
Only pre-signed transactions can be submitted. Admission is not finality.
No signing, wallet access, administrative methods or unrestricted VM calls. This is not a production migration.

From the built monorepo, use `npm run pq:compare -- 8080 8081` with two
independently synced observers (local ports or private SSH forwards). This
read-only diagnostic requires distinct routing IDs, the pinned chain and the
same committed height, tip, SHA-256 digest of canonical binary contract state,
account nonces and VM metadata, and the same active native implementations.
Retry different heights after sync. Stop on a mismatch. A matching snapshot
does not verify history, prove honest peers, or approve governance changes.
The diagnostic fails closed if the snapshot exceeds the binary codec budget.

`node` initializes its own encrypted profile and random password only in a
new or empty PQ directory. A validator **must already have a PQ profile**.
On the original validator host use `npx leofcoin validator` or, after the
monorepo build, `npm run validator`. The validator contract still controls
eligibility. For a new prospective validator, explicitly initialize a separate
identity with `npx leofcoin pq-wallet-init` and fund it first. Never clone the
genesis owner's profile onto a VPS or run two processes on the same root.

The default root is `~/.leofcoin/pq`. Back up `pq-wallet.json` and
`.pq-wallet-password` securely and separately; both are needed for recovery.
Preserve the validator signing journal. The encrypted `pq-routing.key` is
host-specific. Never publish these files. If a profile or password is damaged,
restore it; startup does not replace it. Windows ACL support is not implemented.

- CLI overrides: `--root`, `--password-file`, `--star`, `--network`. PQ reads
  `LEOFCOIN_PQ_DATA_ROOT` and `LEOFCOIN_PQ_PASSWORD_FILE`, not legacy password
  or data-root variables. Check for an existing `LEOFCOIN_NETWORK` override.
- Use `--no-stars` (API: `stars: []`) to stay offline. Initialization is offline.
- Separate custom test chains require a dedicated root, an initialized wallet,
  and `--genesis <path>`. They are offline unless both
  `--experimental-pq-network` and an explicit `--star` are supplied.
- Use `--network leofcoin:peach` explicitly for a legacy Peach node. Never
  start it in the PQ directory. The interactive batch command is Peach-only.

```js
import launch from '@leofcoin/launch-chain'
const { chain, stop } = await launch()
console.log((await chain.getChainIdentity()).chainId)
// Call stop() on shutdown.
```

### PQ standard library rollout

Coordinate the same reviewed VM and linker release on all validators before
voting. Keep the existing directory, profile, signing journal and genesis.
The PQ worker uses a locked-down SES compartment per implementation, including
on replay. This is not an OS memory or CPU boundary. Check historical replay
before a production rollout and do not mix execution engines.

On the existing validator host use the interactive shell (`npm run validator`
after the monorepo build, or the corresponding packaged validator).
Run `libraries` to print the public proposals. This command does not vote.
Compare the chain ID, current address and complete next hash for each contract
with the reviewed Actions run's `PQ_ROLLOUT` diagnostics. Stop if they differ.

1. Each authorized validator explicitly submits
   `libraries vote <name> <next-hash>` for each of `nativeToken`,
   `contractFactory` and `nameService`. Wait for finalization between commands.
2. More than two thirds of the current validator set must approve each hash.
   Votes must be 2–720 blocks old at activation. A changed electorate invalidates them.
3. One validator submits `libraries activate <name> <next-hash>` per approved
   proposal. Run `libraries` again; check `active` and the implementation
   on independent nodes. An already upgraded or unrelated implementation is
   never overwritten by this rollout.

## Explicit Peach compatibility

The examples below apply only to legacy Peach deployments. Use
`network: 'leofcoin:peach'` when calling the JavaScript API.

### automatic peer transports

Peers discover an available WebTransport relay through
their configured star; clients do not need a relay URL, shared secret or TLS
configuration. WebRTC and circuit fallback remain available when no relay is
advertised. HTTP/3 needs reachable UDP and a correctly configured public star.
Node's HTTP/3 backend also needs the optional native QUIC package's installation
hook. This repository approves its exact reviewed version in `allowScripts`.
Standalone installations using npm's script-blocking policy must review/approve
that native package as well; the launcher never bypasses that policy.

Use a matching Swarm release on Star. Its `npm start` starts the star
and relay together, creates the private relay secret, and discovers an existing
matching Let's Encrypt certificate. Multiple certificate names require a one-time
hostname selection. This does not issue certificates or change DNS/firewalls.
See the [relay operator guide](https://github.com/netpeer/swarm/blob/main/docs/webtransport-relay.md).

This dependency update does not change the Peach genesis, protocol version,
account identities, passwords or data directory. Do not delete existing stores.
Stop the existing process before upgrading and restart using the same data root.
If startup fails, the CLI reports the error and exits with status 1 even when
partially started workers or transports still hold the process open.

For development, after building, `npm run test:package -w @leofcoin/launch-chain`
checks a clean install of the locally packed crypto, storage, addresses, lib, workers, chain and
launcher with registry dependencies, npm CLI entry and real-genesis offline
startup using temporary storage. It is not proof of public peer sync or validator
finality.

No monorepo checkout or global install is required:

```sh
npx --package @leofcoin/launch-chain leofcoin --help
```

Run a normal syncing full node with HTTP and WebSocket endpoints:

```sh
npx --package @leofcoin/launch-chain leofcoin node --network leofcoin:peach
```

The same CLI exposes `node`, `validator`, `account`, `balance`, `status`, and
`transfer` commands. `node` never registers as a validator. Only the explicit
`validator` command checks validator eligibility and starts participation.

## run a validator

No monorepo checkout is required. Run the validator directly from the published package:

```sh
npx --package @leofcoin/launch-chain leofcoin validator --network leofcoin:peach
```

The first run uses the normal interactive identity-password prompt. A new account must receive
the validator contract's minimum balance before it can register. An existing validator must be
online to finalize that registration transaction.

For an unattended server, keep the password outside the repository in a mode-`0600` file:

```sh
npx --package @leofcoin/launch-chain leofcoin-validator --network leofcoin:peach \
  --password-file /secure/leofcoin/password \
  --root /var/lib/leofcoin/peach \
  --interval 5
```

The validator also exposes the HTTP API on port `8080` and WebSocket API on port `4040`, so one
process can replace a separate launch-chain server. Change them with `--http-port` and `--ws-port`,
or use `--no-endpoints` for a validator that should not expose an API.

Never put the password or an identity backup in a command-line argument, service file, or Git.
The legacy `leofcoin-validator` command remains an alias for `leofcoin validator`.
Use `leofcoin --help` for all commands and options.

### send LFC from the local validator

When the validator runs in a terminal it exposes a local wallet shell. Private keys never leave
the process:

```text
leofcoin> account
leofcoin> balance
leofcoin> transfer YTq... 1000
leofcoin> batch
```

### interactive testnet batch

Type `batch` in the existing node or validator wallet shell. It uses the already
unlocked wallet and selected account in that process: **no wallet export, password
file, extra endpoint, or second node is required**.
When the node is stopped, `leofcoin batch [options]` opens the existing local
wallet in a normal non-participating node and starts the same wizard. It requires
a terminal. Do not run it alongside a node using the same root.

The wizard asks for transaction count (default 100,000), recipient (default self),
LFC per transaction (default one atom), and concurrency (default 32). Smaller and
larger positive safe-integer counts are supported. Enter `yes` to prepare; after
signing and exact fee/balance checks, enter `SEND` to actually enqueue.
Anything else at either confirmation cancels without sending.

Only a synced, connected Peach node is accepted. Local validator heartbeats are
paused while the wizard owns the wallet. A transfer already awaiting finalization
must finish first. Do not use this account from another node, wallet UI or API
during the batch; the wizard rechecks its nonce before sending but cannot reserve
the key across other processes.

All transactions are signed before submission; concurrency bounds simultaneous
admission calls, not total pool size. Submissions do not wait for blocks, and
`admitted` is not finality. Self-transfers recycle principal but still need the
transfer amount plus all fees. Preparing very large batches uses time and memory.
Only load testnets you own or have permission to test.

Receipts are automatically saved under `~/.leofcoin/batch-receipts/` in a unique
mode-0600 JSONL file. Each attempted transaction records its signed public fields
before submission, then hash/status after admission. No private keys or passwords
are stored. Errors stop new calls and drain in-flight work; unknown transactions
may still finalize. Reconcile the journal and pending/canonical state before
retrying; no automatic retry or cancellation of admitted transactions occurs.

The standalone [batch script](../../docs/testnet-batch.md) remains available for
automation with explicit encrypted signer files.

When the node is stopped, a one-shot transfer can start the same local identity,
finalize the transfer, and exit. It does not register or participate as a validator:

```sh
npx --package @leofcoin/launch-chain leofcoin transfer --network leofcoin:peach YTq... 1000 \
  --password-file /secure/leofcoin/password
```

Do not run the daemon and one-shot command simultaneously against the same data root.

## options

### Explicit Peach options

```js
{
  network: 'leofcoin:peach',
  stars: ['wss://star.leofcoin.org'],
  forceRemote: false, // when set to true only tries to connect to an external/local exposed node
  ws: {
    port: 4040,
    url: 'ws://localhost:4040'
  },
  http: {
    port: 8080,
    url: 'http://localhost:8080'
  }
}
```

### disabling options

```js
stars: [] // note that disabling stars results in no peer discovery
{
  ws: false,
  http: false
}
```

## build for browser

no prebuild are provided since the esm switch, everything is written with the browser in mind so some simple ignores are enough to build.

### rollup

```js
external: ['@vandeurenglenn/wrtc', '@koush/wrtc', '@leofcoin/endpoints/ws', '@leofcoin/endpoints/http']
```

### webpack

```js
externals: {
  '@vandeurenglenn/wrtc': false,
  '@koush/wrtc': false,
  '@leofcoin/endpoints/ws': false,
  '@leofcoin/endpoints/http': false
}
```
