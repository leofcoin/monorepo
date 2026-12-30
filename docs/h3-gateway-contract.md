# Wallet-controlled H3 browser gateway (development candidate)

**Not activated on the public testnet.** The current public genesis and
all certified history remain unchanged. The production activation height
is deliberately `undefined` until a coordinated, reviewed release. Local
isolated fixtures opt in and exercise activation at certified height 2;
no separate public network or new public genesis is required or intended.

## Normal node operation after activation

On the existing H3 testnet, using the ordinary installed wallet and native
node:

```sh
leofcoin gateway register
leofcoin gateway grant lfc:<client-wallet-address>
leofcoin gateway status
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
blocks); a grant defaults to at most 1024 blocks and may never outlive its
owner's registration. Register/grant can be renewed through the same
commands. Revoke removes a grant immediately when certified, not merely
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

Each side independently checks recent authenticated certified chain sync
and a bounded recent block timestamp. The provider checks current grants
per frame and on bounded sweeps; stale finality, callbacks, forged proofs
or revocation fail closed. Native client role also closes its local
proxy/browser renderer and clears its frame when authorization disappears.
Public-IP-only HTTPS policy and tunnel byte/stream/time/rate limits remain
in the existing provider. No HTTP backend or public control listener is
added. Local pairing and browser rendering use the existing protected
loopback companion.

## Safety and compatibility boundaries

- Registry is bounded to 32 live registrations and 32 live grants per
  owner. Expired registrations/grants are pruned by certified height,
  freeing capacity. A free testnet registration is intentionally a bounded
  research policy, not production anti-Sybil economics; malicious wallets
  can consume registration capacity until expiration. No lifetime chain
  cap is imposed.
- Gateway access state is absent from snapshots before activation; no
  previous blocks, state, chain ID, wallet backup or public genesis is
  rewritten. New transactions are rejected before the exact activation
  boundary. Original nodes do not understand the signed gateway codec and
  explicitly reject blocks containing a gateway transaction; they cannot
  silently execute a divergent gateway transition. An old node may still
  process native-only blocks at/after the boundary until the first new
  transaction, which is why all active validators must upgrade first.
- Signed transactions are never deleted or overwritten. A future-valid
  unresolved signature is retried exactly, never replaced. If a certified
  height proves an earlier register/grant expiry can no longer be admitted
  and the nonce remains unused, the CLI retains the obsolete bytes and
  writes an exclusive next outbox generation. Every previous generation
  must be independently verified and permanently expired; ordinary
  transfers, revocations and finalized transactions are never replaceable.
- This is a testnet feature, not a production audit or open anonymous VPN.

## Release and activation sequence (not performed)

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
3. Only at rollout readiness, read the current actual public certified
   height and select a future certified activation height with sufficient
   time to stage and upgrade **all** current validators and remaining
   observers without racing the boundary. Set the exact reviewed constant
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
The real production activation value is intentionally unset.
