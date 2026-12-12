# Experimental private PQ chain

**Disposable, private test chains only. Not a mainnet upgrade, funds migration,
or claim that Leofcoin/Peernet is quantum-safe.** No production activation
constants, old block replay rules, bundled genesis, or shared address exports
are changed. The launcher now has an explicit offline PQ path; it does not
enable peers, public API listeners, the faucet, or a server-wide PQ upgrade.
See [network rollout gates](pq-network-rollout.md) before planning deployment.

## Offline operator commands

After the workspace build, initialize a separate encrypted PQ host wallet on
Linux/macOS (Windows private ACL support is not implemented):

```sh
npm run pq:wallet:init
```

The command refuses an existing profile or a non-empty data root. It creates
`~/.leofcoin/pq/pq-wallet.json` and a private generated password file, without
printing secrets or prompting on restart. Keep both files secure: the encrypted
profile alone is not recoverable. An explicit `--password-file` uses that file
instead of generating a password; it must be private and owned by the operator.
This does not convert an existing classical wallet or preserve its address.

Use the printed checksummed payment address in a reviewed public configuration,
create the genesis once with `npm run genesis:pq -- public-config.json`, and
save its public JSON output as `pq-genesis.json`. Then:

```sh
npm run pq:validator -- --genesis /absolute/path/pq-genesis.json
# Or an offline full node, without validator participation:
npm run pq:node -- --genesis /absolute/path/pq-genesis.json
```

Use the same explicit `--root` for initialization and startup when overriding
the default. Existing wallets and chain roots are never reset by these commands.
All processes must use the exact same validated public genesis to describe the
same chain, but **cannot currently connect to each other** in PQ mode. Only a
single eligible offline validator can progress; do not treat this launcher as
a connected multi-validator deployment. Peach genesis credentials are never
automatically reused for PQ.

## Boundary and cryptography

- Exactly one node and one chain per Node.js process or isolated browser realm.
  Separate offline nodes require separate processes and roots, or separate
  browser realms and chain IDs. PQ browser stores use an OPFS namespace bound to
  the validated full chain ID. An exclusive Web Lock prevents another browser
  realm from opening that chain until the owning realm is destroyed; a local
  storage daemon is rejected. A reservation and lease survive failed startup:
  use a fresh process or browser realm, do not clear globals. Existing stores
  in the realm and repeated initialization are rejected. Persistent roots are
  pinned to their genesis before bootstrap.
- Network: `leofcoin:pq`. Peer transport is disabled, including loopback
  stars; `stars` must be empty, `autoStart` false, and transport overrides are
  rejected. Recovery of missing content from peers and multi-validator
  networking are unavailable. Existing configurations with stars must remove
  them. There is no public deployment.
- FIPS 204 ML-DSA-87 via exactly `@noble/post-quantum@0.7.1`. The volatile
  provider takes a **64-byte wallet seed**, not a mnemonic or a secp256k1
  private key.
  HKDF-SHA512 derives 32 keygen bytes: salt is UTF-8
  `leofcoin:ML-DSA-87:v1`, info is UTF-8 `leofcoin:pq`, a NUL delimiter, then
  the canonical decimal uint32 account index (default `0`). No chain ID enters
  key derivation. Recovery of this provider requires the exact original seed
  and account index.
- Address: `lfc-pq1:` followed by exactly 5184 lowercase hex characters encoding
  the full 2592-byte public key. It is not a classical MultiWallet address,
  ID, or MultiWIF; the separate `PqWallet` provider uses this address scheme.
- The **existing canonical 32-byte transaction digest** is the ML-DSA message,
  using the FIPS context `Leofcoin:ML-DSA-87:v1:<chainId>`. This is pure ML-DSA
  applied to that digest, not a new HashML-DSA wire variant. Signature fields
  remain Base58 strings carrying exactly 4627 raw signature bytes, without a
  legacy MultiSignature header. Signatures are randomized; key recovery is
  deterministic. Existing hash/resource limits still constrain overall
  security and throughput; ML-DSA-87 alone does not establish a system-wide
  category-5 security guarantee.
- Transactions, proposal/prevote/precommit authentication, and producer proofs
  enforce PQ-only verification. Classical networks reject PQ addresses. There
  is no algorithm fallback or signature-suffix truncation in the PQ path.
  Beacon identity-message verification accepts the same explicit PQ chain
  context, but **BLS threshold proofs/DKG and ECDH share envelopes remain
  classical**; no PQ beacon activation is added. Peer transport encryption and
  authentication are not upgraded.

Peernet/Swarm's Star scopes discovery by network, protocol and genesis, not by
trusted validator identity. Even a local Star can introduce remote peers:
WebRTC uses public STUN/TURN defaults, and Swarm can discover a WebTransport
relay or fall back to Star circuits. The chain wrapper blocks Peernet startup
and its connection monitor in PQ mode rather than treating localhost signaling
as transport isolation. This is not a process or OS network sandbox: untrusted
code in the same realm, other network clients, and host/browser egress must be
controlled separately. Peernet initialization also probes a loopback storage
daemon when not running under HTTPS. PQ browser startup rejects a detected
daemon before opening stores, but the probe itself still occurs. Use an isolated
environment and review local services.

## Genesis and startup (Node API)

Use the **matching Node.js chain entry points** for providers/builders and
launchers. Browser entry points can start an offline PQ node and chain in an
empty isolated realm with the same validated genesis and provider. The wallet
login does not yet provide that realm or a secure credential handoff, so PQ
wallet startup remains disabled.

```js
import Node from '@leofcoin/chain/node'
import Chain from '@leofcoin/chain/chain'
import { PqIdentity, PQ_NETWORK, createPqGenesis } from '@leofcoin/chain/pq'

// Call only in a fresh process, with a caller-provided seed and dedicated root.
export async function startFirstValidator(walletSeed, root) {
  const identity = new PqIdentity(walletSeed)
  const creator = identity.selectedAccount // available before genesis
  const genesis = await createPqGenesis({
    creator,
    target: '1000000000000000000000000', // canonical integer base units
    initial: '1000000000000000000000000',
    allocations: [{ address: creator, amount: '1000000000000000000000000' }]
  })
  const options = {
    network: PQ_NETWORK, genesis, identity, root, stars: [], autoStart: false
  }
  const node = new Node(options)
  await node.ready
  const chain = new Chain(options)
  await chain.ready
  await chain.participate(creator)
  return { node, chain, genesis, identity }
}
```

Supply at most 100 unique PQ allocations. The creator must be funded and
allocations must sum to initial supply, which must not exceed target supply.
Public contract sources come from the reviewed bundled native contracts;
arbitrary supplied executable genesis sources are not accepted.

Distribute the **same public genesis bundle** to every process, including
restarts. Imported JSON must pass `validatePqGenesis(bundle)` from the matching
`/pq` entry before passing it to `Chain`. The validator's provider need not be
the genesis creator: other funded PQ accounts can register through ordinary
PQ-signed approval/validator transactions. No quorum/membership rules are
relaxed.

The bundle contains only public contract bytes, addresses and the existing
`leofcoin:chain-identity:v1` ID computed from those contract hashes and network.
Validation rebuilds the contracts and verifies all bytes/links/hashes. Context
is frozen and passed to each canonical/read-only worker, including restoration;
it never replaces global bundled genesis constants.

After Node startup the provider is bound to the validated chain ID. Before
that it refuses signing, and it refuses rebinding to a different chain.
`signTransaction(rawTransaction, identity)` from `@leofcoin/lib` signs normally;
use `chain.nativeToken` or `genesis.addresses`, never bundled classical
addresses. PQ blocks require the current protocol version and consecutive
nonces starting at height zero; the classical height-14 schedule is unchanged.

The chain-side `PqIdentity` helper is deliberately **volatile** and never writes
secrets to Peernet's stores. The browser node uses a private workspace snapshot
of the standalone wallet's unreleased PQ-only v8, with the same account-key
derivation, signing scheme, encrypted backup and LFR2 recovery phrase, which is
not BIP39. Keep the recovery phrase or the encrypted backup and its password
securely; the volatile `PqIdentity` instead requires its exact caller-supplied
seed and account index. `destroy()` best-effort erases live secret material;
JavaScript cannot guarantee complete memory erasure. No seed/private key is
included in defaults or genesis artifacts.

## Validation and limitations

Build dependencies with `npm run build:core`, then run:

```
npm test -w @leofcoin/lib -w @leofcoin/workers -w @leofcoin/chain
```

Tests cover deterministic recovery, malformed/exact lengths, tampering,
cross-chain replay, no downgrade, all vote types, beacon identity signatures,
browser provider wiring, realm reservations, immutable genesis, and a real
single-validator process committing block zero, restarting from checkpoint,
fully replaying from genesis, and refusing a conflicting genesis root.
Replay also rejects a re-hashed block carrying an invalid producer proof.

The opt-in Chrome test opens distinct offline PQ browser nodes and chains,
checks their OPFS stores and exclusive locks, submits a single-validator
transfer, and restarts a chain with its workers. It does not test the wallet
login or peer transport.
The native runtime test is single-validator:
it does not establish Byzantine resilience or multi-validator network safety,
timing, throughput, or recovery under partitions. Larger PQ identities and
signatures require further network/load/fault testing before any broader use.
Enabling peers requires a reviewed PQ-authenticated, confidential transport
and authenticated peer/chain binding, downgrade and replay protection, plus
bounded reconnect/backpressure and multi-peer partition/recovery testing.
