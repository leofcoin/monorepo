# Wallet-controlled H3 browser gateway

**Scheduled for certified height 5420 on the existing public testnet.**
The public genesis and all certified history remain unchanged. The
reviewed epoch-aligned height was selected after observing certified
height 5139 with all four original validators active. The original 5300
proposal was superseded before any package was staged to preserve deployment
runway. Deploy every active
validator well before this boundary; requalify a later schedule rather
than roll out too late or with an unupgraded current roster. Local
isolated fixtures opt in and exercise activation at certified height 2;
no separate public network or new public genesis is required or intended.

## Normal node operation after activation

On the existing H3 testnet, using the ordinary installed wallet and native
node:

```sh
leofcoin gateway register
leofcoin gateway grant lfc:<client-wallet-address>
leofcoin gateway status
# Extend owner lease, then explicitly extend a client's lease if desired:
leofcoin gateway register --renew
leofcoin gateway grant lfc:<client-wallet-address> --renew
leofcoin node --gateway-exit
# Client, with the granted wallet on its own ordinary native node:
leofcoin node --gateway-client lfc:<gateway-owner-wallet-address>
# Or use the ordinary Browser tab paired to its local native gateway:
leofcoin node --gateway-ui
# Owner revokes from the same existing wallet:
leofcoin gateway revoke lfc:<client-wallet-address>
```

Registration, grant and revoke are fee-free signed native contract
transactions, not arbitrary guest JavaScript. They use the normal wallet's
account nonce, exact durable signed outbox and verified finality. The
operator pays no chain transaction per request or tunnel. A registration
expires at an exclusive certified height (default CLI extension 4096
blocks, roughly 34 hours at 30-second idle cadence, less on an active
chain). A grant defaults to the owner's current expiry, never longer.
The commands report exact certified expiry height; use `--renew` to
explicitly extend an active owner lease and then extend any desired client
grant. A registration renewal preserves previously granted expiries until
those grants are explicitly extended. No automatic wallet signatures.
A grant expiring at the next certified height needs no new revocation. Revoke removes a grant immediately when certified, not merely
when an RPC acknowledges it. Existing explicit static peer-ID invitation
mode remains supported separately.

Only owner/client compact wallet accounts and expiry heights appear in the
certified bounded registry. No routing identities, private pairing links,
keys, bearer secrets, or destinations are recorded. The gateway provider
privately discovers an authenticated PQ peer that proves the registered
owner wallet and requests a fresh wallet proof from the client. The
`LGW1` proof binds chain, owner, role, both exact authenticated routing
peers and a fresh verifier-generated 64-byte challenge; ML-DSA-87 proof
verification binds the public key's wallet address and rejects replay,
wrong chain, endpoint, role or forged account. No proof authorizes a
transaction. Contract and legacy static gateway app scopes are separate.

Each side independently replays the certified chain and requests a fresh
quorum attestation of the exact current certified tip over the ordinary
PQ-authenticated H3 link (new bounded frame 9). The nonce is domain-hashed
with chain ID, height and block hash, then signed with the existing
validator wallet peer proof bound to both authenticated endpoints. The
observer counts distinct wallet accounts from the independently derived
next-height roster and uses the same quorum threshold as consensus.
Validators attest only their own exact durable tip, serialized with voting;
a durable next-height lock or valid proof prevents attesting an older tip.
Dedicated per-peer/global request budgets and at most two in-flight
freshness signatures per validator protect its serialized consensus queue.
The dedicated budget is 16 requests/second/validator and one per second
per authenticated peer, with bounded transient accounting; expired rate
entries disappear after one second, not a lifetime peer cap. A healthy
idle client refreshes about every 25 seconds (and on a changed tip), so
16 × 25 = 400 is only a theoretical idle request budget per validator,
not a supported client count or benchmark; network, crypto, burst and
consensus load reduce it. Concurrent callers retry boundedly; busy or
minority responses never confer access. Only contract callers request
these additional signatures (static gateway and ordinary sync do not).
Local Browser discovery lists only the current wallet's certified grants
and a bounded display prefix; all grants remain usable by wallet address.
A local monotonic 45-second deadline starts when the challenge begins; a
historical cache, a lone authenticated stale peer, copied proofs or partial
quorum cannot renew it. Historical block timestamps are intentionally NOT
wall-clock freshness (idle heartbeat only increments the prior timestamp).
When new verified blocks arrive, the latest local registry is applied
immediately; previously verified ancestor attestation keeps only its original
bounded deadline while the next current-tip proof refreshes. This avoids
healthy heartbeat disconnects without extending stale permissions. The
provider checks current grants per frame and on bounded sweeps; stale
quorum evidence, callbacks, forged proofs or revocation fail closed. A
network-isolated client can retain its original bounded grace until expiry;
revocation is immediate once locally certified, not an instantaneous global
guarantee. New tunnel authentication, signing, expired-outbox recovery and gateway
status require fresh exact-current-tip quorum evidence; only already
authenticated tunnel authorization may use the original ancestor deadline. Native client role also closes its local
proxy/browser renderer and clears its frame when authorization disappears.
Public-IP-only HTTPS policy and tunnel byte/stream/time/rate limits remain
in the existing provider. No HTTP backend or public control listener is
added. Local pairing and browser rendering use the existing protected
loopback companion.

## Safety and compatibility boundaries

- There is **no arbitrary owner or per-owner grant count**. An active
  registration or grant requires a finalized transaction within its lease;
  8 transactions/block × 4096 blocks bounds the total to 32,768 live
  records by existing protocol capacity. Expired records prune
  deterministically. More than 32 genuine signed owners and clients are
  tested. Free admission still shares ordinary blockspace; monopolizing
  it is a general testnet anti-Sybil/economic concern, not a cheap global
  32-slot denial. No lifetime chain cap is imposed.
- Sorted compact-address rows allow binary-search grant checks; unchanged
  immutable state and expiry metadata are reused until actual expiry. The
  isolated execution worker and independent ledger/replica replay all
  transactions and compare a chain-domain SHA3-512 commitment over canonical
  compact raw owner/client digest bytes, inclusive of exclusive expiry
  heights. No remote snapshot is trusted. The full verified registry is
  queried locally, and worker IPC adds only a 64-byte commitment rather
  than serializing all active records each time. The commitment is
  entirely absent before activation. A state change recomputes its
  canonical commitment once; idle blocks and authorization queries reuse
  cached immutable state.
- Synthetic max-budget benchmark on the development Mac: 32,768 live
  records at the maximum safe height encoded in 2,064,484 bytes; a worker
  envelope including 32,768 nonces/committed transaction IDs plus 3,500
  representative previous unique accounts/transactions encoded 9,042,893
  bytes, within existing 16 MiB/200,000-node IPC limits. All 32,768
  authorization lookups took 8 ms; pruning eight expiring entries and
  recomputing the commitment took 73 ms. These are local synthetic
  resource checks, not a throughput guarantee for production. The
  preexisting complete-history nonce/committed IPC may eventually require
  independent pagination/commitment optimization at histories much larger
  than this fixture; the new gateway registry adds no full-state IPC node
  amplification.
- Gateway access state is absent from snapshots before activation; no
  previous blocks, state, chain ID, wallet backup or public genesis is
  rewritten. New transactions are rejected before the exact activation
  boundary. Original nodes do not understand the signed gateway codec and
  explicitly reject blocks containing a gateway transaction; they cannot
  silently execute a divergent gateway transition. An old node may still
  process native-only blocks at/after the boundary until the first new
  transaction, which is why all active validators must upgrade first.
- Concurrent ordinary CLI and long-running gateway readers can receive
  different genuine quorum certificates for the exact same block. The
  first durable cache record remains immutable; another signature set is
  accepted only after the independent worker executes the identical block
  and transaction bytes and the alternate canonical precommit quorum is
  verified against the exact pre-transition roster/round. The replica
  hashes the actual retained record; any forged certificate or conflicting
  body/transactions closes it without changing disk contents. Restart
  independently replays the retained record.
- Signed transactions are never deleted or overwritten. A future-valid
  unresolved signature is retried exactly, never replaced. If a certified
  height proves an earlier register/grant expiry can no longer be admitted
  and the nonce remains unused, the CLI retains the obsolete bytes and
  writes an exclusive next outbox generation. Every previous generation
  must be independently verified and permanently expired; ordinary
  transfers, revocations and finalized transactions are never replaceable.
- This is a testnet feature, not a production audit or open anonymous VPN.

## Coordinated release and activation sequence

1. Qualify/publish the canonical wallet's new typed gateway transaction and
   peer-authorization proof as a new version, not altered existing v10.
   Qualify/publish the new Peernet contract-mode provider (local candidate
   `4.3.0-h3.4`, exact Swarm `0.12.2`); retain static behavior. Do not
   change public tags until actual published artifact integrity is verified.
2. Pin those **exact published** versions in normal launcher/browser build,
   wallet-provider preparation checks and all dependent runtime manifests.
   Bump the monorepo public release set from `.h3.4` to coordinated next
   versions (`lib`, `workers`, `chain`, `endpoints`, `launch-chain`),
   regenerate registry-only lock, build, run native/real-browser/legacy
   compatibility and multi-validator tests; verify packed clean consumer.
3. At rollout readiness, independently read the current actual public
   certified height/roster and select a conservative future certified
   activation height. Idle heartbeat is 30 seconds; active transactions can
   finalize immediately and the protocol has no hard minimum real-time block
   interval. A height runway is not a guaranteed wall-clock deadline. Stage
   all current validators and verify adequate remaining height margin before
   upgrading **all** of them. Abort/requalify a new release if margin erodes;
   never deploy an activation height already reached. Set the exact reviewed constant
   (no env flag, no new genesis) and rerun qualification against that exact
   code including preactivation public history replay, local activation
   boundary, old schema rejection, gateway authorization/revocation.
4. Install exact trusted packages side-by-side on existing VPS; verify
   registry integrity/audit/PQ provider/CLI as service user. Coordinate
   validator restarts on existing data roots and journals, verify same
   certified tip/chain and membership, no regression or gateway state
   until activation. Deploy ordinary browser static build aligned to
   exact provider. Publish user-facing instructions for compact-wallet use.
5. After the reviewed boundary finalizes under the upgraded quorum, enable
   contract-managed gateway roles using wallet grants; verify actual
   independent sync, grant, authenticated HTTPS and revoke. The preexisting
   private/static allowlist is not opened automatically. Post-activation
   rollback to a binary that cannot replay the new transaction is unsafe:
   disable gateway roles if needed and roll forward while retaining the
   exact certified ledger. Before activation, a tested old binary can
   still replay the unchanged prefix.

Development qualification uses local candidate overrides in the isolated
worktree only; they are not public releases or a qualified registry lock.
The real production activation value is intentionally unset. The earlier
normal daemon/Chrome integration passed three repeated runs after adding
concurrent signed-outbox recovery (28.7/30.2/29.8s); two prior intermittent
CLI confirmation timeouts remained safe with exact signed bytes retained.
Final scaling/commitment qualification is recorded separately before any
release; no unverified cause or activation is claimed.
