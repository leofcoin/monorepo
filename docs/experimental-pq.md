# Experimental private PQ chain

**Disposable, private test chains only. Not a mainnet upgrade, funds migration,
or claim that Leofcoin/Peernet is quantum-safe.** No production activation
constants, bundled genesis or shared address exports are changed.
Protocol 0.10 requires signed commit certificates on both classical and PQ
chains. It cannot replay 0.9 ledgers. Start this experiment with a fresh
private genesis, a new chain ID and dedicated roots. Keep each signing journal
with its wallet; never clone or roll back an active validator. The bundled testnet uses SPQ/1 by default; custom genesis files default to offline. Experimental peer networking
does not enable public API listeners, the faucet, or a server-wide PQ upgrade.
See [network rollout gates](pq-network-rollout.md) before planning deployment.

## Shared genesis code

PQ bundles use only `leofcoin:pq-genesis:v3`. Each library is stored once by
SHA-256 of its UTF-8 bytes. The binary contract field contains ASCII
`LFC-LIB3`, one policy byte (0 immutable, 1 owner, 2 governance), a one-byte
count, ordered 32-byte digests and the remaining code.
The contract hashes therefore bind the dependencies and their order into
the chain ID. The libraries have no callable address or state of their own.

| Contract | Libraries in execution order |
| --- | --- |
| Native token | Meta, Roles, restoreBalances, restoreApprovals, Token, MONETARY_POLICY_AUTHORITY |
| Validators | Meta, Roles |
| Contract factory, name service | Meta, PublicVoting, TokenReceiver |
| DEX factory (optional) | Meta, canonicalPair |

Nodes rebuild and verify the table from reviewed sources, persist each entry
under `pq:library:<digest>` in the chain store, and pass the verified table to
workers as part of genesis. Workers resolve the linked code before
metering, including reads and checkpoint restore. Each contract keeps its own
sender context, roles, votes and balances. No lookup by mutable name is used.

Earlier experimental bundles are rejected. This is a fresh network, not an
in-place migration. Do not reuse a data root from a different genesis.

## Publishing contracts on PQ

Pass JavaScript modules directly to the running node, before bundling. Use
project-relative paths as keys. No module is fetched from npm by validators.

```js
const project = {
  code: `import { Meta } from '@leofcoin/standards'
    import { answer } from './helper.js'
    export default class Example extends Meta {
      value() { return answer() }
    }`,
  modules: { 'helper.js': 'export function answer() { return 42 }' }
}
const address = await chain.createContractAddress(identity.selectedAccount, project)
const receipt = await chain.deployContract(identity, project)
await receipt.wait
console.log(await chain.staticCall(address, 'value'))
```

The factory still requires an existing native token allowance for its registration
charge. The signed transaction contains the linked code, constructor arguments
and only missing library bytes, in dependency order. The normal size fee and
32 KiB signed transaction limit apply. Wait for confirmation before reusing a
new library. Each contract can reference up to 32 libraries, with a 64 KiB
expanded source limit. Each referenced class, function or constant is published
as its own immutable record, not a separate transaction. The linker follows
references across modules and drops unused declarations. Identical UTF-8 bytes
share a digest; differently formatted implementations are not normalized.
Checkpoints store contract state keyed by address, not copies of source code.
On restart the worker verifies the contract and library hashes. Full replay
can reconstruct both stores from signed transactions.

The linker supports static named imports of the genesis libraries from
`@leofcoin/standards`, plus relative JavaScript modules. Use a named default
class or a final `return ClassName` as entry, one name per declaration, and
no top-level side effects. Imports share a lexical scope: use unique names,
including local bindings, as references are followed conservatively.
Aliases, cycles, namespace
imports, package resolution and runtime imports are not supported. Transpile
TypeScript to JavaScript modules first, preserving imports.

## VM upgrades on PQ

Set `policy` on the project **before** computing its address. The default
`immutable` rejects upgrades. With `owner` only the verified original deployer
can sign an upgrade; a contract's mutable roles cannot transfer that right.
`governance` is mandatory for all genesis contracts and optional for applications.
The VM dispatches signed top-level factory transactions, not proxy calls.

```js
// Each validator reviews and builds the exact same replacement project.
const proposal = await chain.prepareUpgrade(address, replacement)
console.log(proposal.current, proposal.next)
await (await chain.voteUpgrade(validator, proposal)).wait
// Once enough votes have matured, any account can pay to activate that code.
await (await chain.upgradeContract(payer, address, replacement)).wait
console.log(chain.contractVersion(address))
```

A vote is for one address, current implementation and candidate hash. One
vote per validator per address; a different choice replaces the old one.
More than two thirds of the validator set at the start of the activation
block must approve. Votes count at ages 2 through 720 blocks inclusive, only
for the matching validator set. A one-validator test chain needs one explicit
vote. Block approval alone is never an upgrade vote. The chain does not produce
empty blocks: allow other transactions to advance height. Owner upgrades use
only the activation call, signed by the deployer.

The replacement retains the original constructor arguments, creator, address
and policy. Its constructor receives saved state as the final argument.
An optional synchronous `static migrate(oldState)` in the replacement class
returns the new state. It runs once at activation, not on checkpoint restore.
The constructor must reproduce the result exactly. Native upgrades must also
preserve existing state fields and public members. Validators must still review
behavior: a matching interface does not prove that new code is correct.
The switch takes effect in canonical transaction order, not retroactively.
History and votes are checkpointed; old code remains available by hash.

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
same chain. Peach genesis credentials are never automatically reused for PQ.

## Private SPQ/1 test network

Use the registry releases of Peernet 4.2 and Swarm 0.12 from the lockfile. With an initialized
wallet on each machine and a private multiplexed Star, for example:

```sh
# Genesis validator
npm run pq:validator -- --genesis /etc/leofcoin/pq-genesis.json --experimental-pq-network --star wss://star.example.org
# Another machine, separate wallet and root, same public genesis
npm run pq:node -- --genesis /etc/leofcoin/pq-genesis.json --experimental-pq-network --star wss://star.example.org
```

Replace the example URL. A local fixture may use ws://127.0.0.1:44444.
Each private root creates its own encrypted `pq-routing.key` once; never
copy this file between machines. A corrupt file or mismatched chain/account
fails closed. The routing ID authenticates a session key, not validator status.
Offline mode does not read the file. See the [operator guide](../packages/launch-chain/README.md).

For the Node/browser chain API use the same entry's
`await Node.createPqSession(hostSeed, { allowExperimental: true })` and pass
the result as `pqSession` with explicit `stars` to Node. Provide a separate
32-byte random host seed from encrypted storage, wipe the caller buffer and
destroy the session signer after closing the client. Never put the seed in
localStorage, discovery, or the genesis. Only the owning browser realm runs
the node. The browser wallet loads the same pinned public bundle as the launcher,
validates it before binding the signer, and derives its routing seed from a
chain/account-specific wallet key and an installation salt. Following tabs
unlock locally and share the owner’s public state, not its keys.

### Standalone server candidate (Linux, Node 24.15+)

The PQ network workflow installs the packed chain packages outside the
repository with the locked npm transports. It only uploads `pq-server-experimental` after
the transfer, cold sync, restart and four-validator checks succeed. Review the
source commit and artifact before running it. Unpack it in a new directory,
not over the live Peach installation. The artifact includes no credentials
or genesis. Use a disposable service account and a separate private root:

```sh
npm ci --ignore-scripts
# Only for an empty root, once per host:
npm run pq:wallet:init -- --root /var/lib/leofcoin/pq-test
# After provisioning the shared genesis, use pq:node or pq:validator:
npm run pq:node -- --root /var/lib/leofcoin/pq-test --genesis /etc/leofcoin/pq-genesis.json --star wss://star.example.org
```

Only the standalone candidate scripts include the experimental flag by
default. A Star running Swarm v3 handles discovery without wallet keys.
Do not point a public API proxy at this candidate: HTTP/WS endpoints are off.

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
- Network: `leofcoin:pq`. Without a session, `stars` must be empty and
  `autoStart` false. Transport overrides are always rejected. Online mode
  registers with Star during chain recovery after checking the genesis pin,
  before consensus subscriptions. Registration is not a peer handshake.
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
  classical**; no PQ beacon activation is added.

Peernet/Swarm's Star scopes discovery by network, protocol and genesis, not by
trusted validator identity. Even a local Star can introduce remote peers:
WebRTC uses public STUN/TURN defaults, and Swarm can discover a WebTransport
relay or fall back to Star circuits. Online mode requires Swarm's SPQ/1
boundary on every peer; the Star still sees discovery metadata. This is not
a process or OS network sandbox: untrusted
code in the same realm, other network clients, and host/browser egress must be
controlled separately. Peernet initialization also probes a loopback storage
daemon when not running under HTTPS. PQ browser startup rejects a detected
daemon before opening stores, but the probe itself still occurs. Use an isolated
environment and review local services.

## Genesis and startup (Node API)

Use the **matching Node.js chain entry points** for providers/builders and
launchers. Browser entry points can start an offline PQ node and chain in an
empty isolated realm with the same validated genesis and provider. The browser
wallet uses a chain-bound identity and SPQ session for the bundled network.
The Chrome shell test pairs it with an independent native observer through
a loopback Star. Agreement at genesis alone does not demonstrate recovery of
a populated chain or production connectivity.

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
The standalone network workflow also registers four funded accounts on a
private Star, checks that two cannot finalize, requires at least three
signatures on recovery, and restarts a registered account as a non-signing
observer. This exercises process loss, not arbitrary Byzantine behavior,
all network partitions, sustained load, or native/browser interoperability. Larger PQ identities and
signatures require further network/load/fault testing before any broader use.
Production use requires a reviewed PQ-authenticated, confidential transport
and authenticated peer/chain binding, downgrade and replay protection, plus
bounded reconnect/backpressure and multi-peer partition/recovery testing.
