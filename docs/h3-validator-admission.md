# H3 validator admission (controlled development testnet)

This change is **not a mainnet or public-network activation**. The existing public H3
genesis has no `validatorPolicy`; its transfer wire, certificate format and
static four-member committee remain unchanged. Admission is enabled only on a
new, independently pinned genesis with an explicit policy. Do not copy private
keys or reset the existing H3 data directory.

## Registration and membership

1. Open the regular Leofcoin node, unlock a wallet, synchronize certified
   history and open **Validator**. On a static chain the page is read-only.
2. On the admission profile, enter whole test base units and confirm **Lock
   stake and register**. The wallet signs the canonical ML-DSA-87 admission
   action, sharing account nonces with transfers. The native token balance
   moves into a deterministic escrow in the same worker transaction that
   applies the registration. Ordinary transfers cannot spend from or deposit
   into that escrow.
3. A certificate commits the registration. The candidate is selected by
   stake, then age and address, at a certified epoch boundary, at most one
   new seat per epoch. There are four active members and three signatures
   required. A selected member must also run its own compatible validator
   process, with its own wallet, data root and signing journal.
4. **Request exit** does not release stake. A member must first be replaced
   by a certified committee update. After the configured unbonding epochs,
   **Claim unlocked stake** returns the exact locked balance once.

The worker updates membership only after a verified certificate; preview
rolls back native balance and candidate changes. The signing journal pins
height, parent, account and roster digest, and refuses inactive validators.
The ledger and browser independently replay certified history. The dynamic
proof frames add one 64-byte SHA3-512 roster digest. They do not add public
keys to every vote.

## Controlled operator workflow

The existing `scripts/prepare-pq-h3-testnet.js` and
`scripts/pq-h3-testnet-validator.js` support a distinct controlled admission
bundle. Use a fresh policy-bearing canonical genesis made with
`createPqH3Genesis` and `encodePqH3Genesis`. The admission plan schema is
`leofcoin:h3-admission-controlled-plan:v1` with exactly these fields:

- `schema`, independently expected `chainId`, canonical `genesisBase64`;
- `peers`: independently established `peerId`, compact `account`, and
  self-signed ML-DSA-87 leaf `certificate` with loopback SAN. Include all
  genesis members and the prospective candidate(s). No secrets in the plan.

Prepare the bundle with the existing CLI:
```sh
node scripts/prepare-pq-h3-testnet.js prepare admission-plan.json > admission-bundle.json
node scripts/prepare-pq-h3-testnet.js verify admission-bundle.json "$CHAIN_ID" "$BUNDLE_SHA512"
```
Distribute the independent chain and bundle digests out of band. Each operator
uses the existing owner-only validator config schema and an independent wallet
and TLS leaf. The peer port list has one pinned loopback forward per other
configured peer. Run the existing `init` and `run` commands using distinct
data roots and the qualified native PQ TLS provider. A compatible built wallet
provider with the admission and roster frame support is required, not the
unmodified RC1 wallet. The candidate can run in follower mode before staking,
and begins voting only after independently replaying its certified selection.
The existing record export, observer, and transaction intake accept the same
verified admission record format.

## Reproducible verification

The fixture uses disposable test keys, separate roots, and localhost only.
The wallet and TLS provider paths must be explicit, built and independently
verified. These commands do not connect to the public H3 testnet.

```sh
npm run build:core
node --test packages/lib/test/pq-h3-validator-admission.test.js \
  packages/chain/test/unit/pq-h3-validator-admission.test.js
LEOFCOIN_H3_ADMISSION_WALLET_CANDIDATE=/absolute/built/multi-wallet \
LEOFCOIN_H3_TLS_CANDIDATE=/absolute/qualified/swarm \
node --test packages/chain/test/unit/pq-h3-admission-driver.test.js \
  test/controlled-h3-validator-admission.test.js
H3_ADMISSION_BROWSER_TEST=1 CHROME_BIN=/absolute/chrome \
LEOFCOIN_H3_ADMISSION_WALLET_CANDIDATE=/absolute/built/multi-wallet \
node --test packages/node/test/pq-h3-admission-browser.test.js
```

The Chrome test compiles a separate local profile, imports an actual test
wallet, signs bond/exit/claim on the existing Validator page, sends via an
authenticated SPQ peer and displays only independently verified state. The
test restores the standard browser build afterward. The operator test runs
five independent CLI processes with real pinned native PQ TLS sockets and
SIGKILL/restart of the joined validator. The
driver test exercises recovery and minority partition safety. No separate
production HTTP backend is introduced.

## Public activation gates

The admission profile is deliberately still controlled: the native PQ TLS
provider requires independently provisioned peer certificates and a bounded
peer directory. Arbitrary public discovery is **not** authorized by an
on-chain stake. Public permissionless validator onboarding requires an
authenticated wallet-to-transport binding/enrollment and rotation protocol,
multi-host fault testing, bounded and sustainable chain progress beyond the
research cap, stake economics (including availability, delegation/reward and
slashing policy), and independent cryptographic/consensus review. Until then,
do not advertise public validator onboarding, change the existing public
testnet, or launch mainnet. The test parameters (100 units, two/four blocks per
epoch, two epochs to unbond) are synthetic, not recommended economics.

## Wallet-authenticated public Star test profile

The shared public genesis pin now lives in `@leofcoin/lib/pq-h3-public-profile`;
the old deployed lfc3 chain ID and genesis bytes remain unchanged on that
release. This development checkout pins a distinct lfc: admission candidate.
The ordinary browser, identity controller and transfer code import that single
module, use the existing Star, and never require an additional HTTP application backend.

An opt-in `leofcoin:h3-discovered-validator:v1` operator configuration accepts
exact fields `schema, genesisFile, expectedChainId, account, walletProfileFile,
passwordFile, dataRoot, stars, allowLoopback, minimumTip`. It reuses the existing
validator CLI and durable journal. The data root is named
`lfc-h3-discovered-<account>`; each node has its own unlocked wallet provider
with the narrow `authorizeValidatorPeer` API. Only disposable test funds
are allowed on this unreleased profile.

Every required-PQ Swarm session is authenticated independently. A verifier
issues a fresh 64-byte challenge; the wallet signs a fixed-format, separately
domain-separated frame containing chain ID, prover and verifier SPQ peer IDs,
and nonce. The public key derives the compact H3 account. A binding expires,
is scoped to the exact live authenticated connection, and is re-established
after reconnect/key rotation. Duplicate concurrent identities for the same
wallet are excluded. Bounds on challenge operations, bindings and unknown
peers prevent unbounded application state. The driver's verified roster,
not peer authentication, still authorizes votes. Unrecognized or departed
accounts can only submit verified transactions and follow certified history.
Do not place real funds in this research profile.

Test with:
```sh
node --test test/discovered-h3-validator-admission.test.js

# Deliberate external synthetic test, separate chain, no service changes:
H3_DISCOVERY_PUBLIC_STAR=wss://star.leofcoin.org \
node --test test/discovered-h3-validator-admission.test.js
```

Public Star transport is experimental, not an independent audit or an
assertion of readiness for a value-bearing network. A separate public test
still has the original research limits (1024 blocks, four active validators);
stake economics, offline-selection liveness and independent review remain
mainnet gates.

### Normal npm-installed H3 wallet, native operator

The legacy `leofcoin validator` still selects the separate `leofcoin:pq`
chain and may print a long `lfc-pql:` account. It cannot participate in H3.
Do not truncate, convert, reuse or reset that wallet or its journal. The
following commands use the exact installed @leofcoin/multi-wallet@10.0.0,
not an environment variable or an external wallet checkout.

```sh
npm ci
npm run build:core
node packages/launch-chain/exports/cli.js h3-genesis --output ./genesis.bin
npm run h3:wallet:init -- --root ~/.leofcoin/h3-lfc
npm run h3:account -- --root ~/.leofcoin/h3-lfc
# For a separately pinned admission genesis, use --chain-id <H3 chain id>
# on both offline commands and a different private root.
npm run validator -- --operator-config /absolute/private/operator.json --initialize
npm run validator -- --operator-config /absolute/private/operator.json --no-shell
```

The normal launcher selects H3 when `--operator-config` is provided.
Initialization is explicit; subsequent starts never recreate the journal.
The account is canonical H3 (lfc:, at most 76 characters); the full public
key remains in cryptographically verified witnesses. Wallet initialization
does not overwrite any existing files or start a validator. Operator settings
must pin the specific admission genesis; the currently deployed fixed-roster
H3 chain is not opened for automatic admission. Native deployment and
publication remain separate from this source change.

### Fresh lfc: testnet candidate

The original live lfc3 genesis and ledger are not migrated. The new candidate
uses the same 48-byte account digest, four-byte checksum and full ML-DSA-87
witness under canonical `lfc:` addresses, with a different genesis ID and explicit
experimental admission policy (100 base-unit bond, 4-block epochs, 2-epoch
unbonding, at most 32 candidates; not monetary or mainnet policy). The new
public pin in the lib was rebuilt using only the preceding genesis's public
committee witnesses and starting allocations, not its persisted balances or
private keys. Operators must separately commission chain-bound profiles to
run it. Old lfc3 address strings, chain-bound profiles and genesis bytes are
rejected by the new runtime. The old deployed release stays unchanged.

The final candidate also explicitly opts into `immutable-record:v1` contract
publication, which creates a distinct new chain ID again. See
[H3 contract publication](h3-contract-publication.md); no arbitrary JS,
mutable calls, or production economics are activated.

### Import a native wallet into the ordinary browser

```sh
leofcoin wallet-qr --root ~/.leofcoin/h3-lfc
leofcoin wallet-qr --operator-config /absolute/private/operator.json
leofcoin wallet-qr --root ~/.leofcoin/h3-lfc --output /absolute/private/wallet.png
```

The QR encodes only the exact chain-scoped encrypted profile. Never share
the QR, password, or recovery phrase. Use the same wallet password in the
browser's Import wallet screen; no wallet secret travels over the network.
Non-terminal output is refused unless writing a new private PNG. An existing
file is not overwritten.

### Native testnet transfers

Use the encrypted normal wallet root and whole test base units: `leofcoin transfer <lfc:recipient> <amount> --root <wallet-dir>`. The CLI independently replays certified history over the existing authenticated PQ Swarm, writes and fsyncs a private signed outbox entry before transmitting any bytes, and reports success only after independent certification. Network interruption or a process crash is not a rejection: retry exactly the same recipient and amount. A different payment cannot replace an unresolved signed transfer. Identical already-certified requests return the existing receipt; add `--new-transfer` only when intentionally paying the same recipient and amount again. Keep `h3-transfers/` with the wallet root; never delete pending files to retry a payment. A conflicting nonce requires operator review. No HTTP backend or public endpoint is used.
