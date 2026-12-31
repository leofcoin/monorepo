# Native payments (candidate protocol)

The ordinary node exposes **Wallet → Payments**: one-time transactions,
recurring authorizations, and shop payments. No separate payment server is
required. The feature remains inactive on the current public testnet until an
explicitly pinned, coordinated activation height is selected and verified.
Synthetic opted-in genesis fixtures activate at height 2; never use their IDs
or keys on the public network. Existing history and balances are preserved.

## Recurring payments

The payer signs a certified, merchant-specific authorization with an amount
limit per UTC calendar month, a total lifetime limit, start and expiry. The
original calendar day is retained when a shorter month clamps the boundary.
Only the named merchant can charge, at most once in the current period;
missed months cannot be back-charged. The payer can revoke at any time using
a separate certified transaction. Actual owner spendable balance is checked
by the worker when executing; a mandate is not a pre-funded guarantee.

The merchant's normal node may explicitly opt in:

```sh
leofcoin node --auto-billing
leofcoin mandate status
leofcoin mandate charge <mandate-id> <period-index> <whole-base-units>
```

The optional scheduler charges the smaller of the authorized monthly ceiling
and remaining lifetime ceiling when the current period is due and the owner
has enough verified funds. This is intentionally opt-in on the merchant's
wallet only; do not grant more than the agreed price. A signed pending charge
is durably preserved before broadcast, retried exactly after restart, and
never signed twice for the same period. Neither the scheduler nor the status
command requires the payer's private key. Use a synced ordinary node with
its authorized wallet; the price is not inferred from an external invoice.

## Shop payment channels (layer 2)

1. The buyer funds a channel to the specific merchant from their Wallet.
   The deposit is locked in dedicated native escrow by a certified L1 operation.
2. The merchant prepares a unique store payment request. A QR code carries
   the request, exact chain, amount, and merchant (never a wallet secret).
3. The buyer scans or loads the request, selects the funded channel, reviews
   and signs a new cumulative receipt. It is not a new block. The buyer's
   journal persists the exact bytes before returning a receipt.
4. The merchant imports the signed receipt file and independently verifies its
   chain, channel, terms, payer signature and incremental amount against fresh
   certified escrow. A duplicate receipt credits zero additional amount. A
   receipt during closure or after expiry is settlement evidence, not a sale.
5. Either party can close with a valid proof. The recipient can challenge a
   stale claim with a higher cumulative paid amount during a 24-hour certified
   dispute window. After the window, either party may settle; the merchant
   receives the certified amount and the remainder is refunded to the payer.

The full PQ proof is deliberately kept in a receipt file rather than forced
into an oversized QR code. Save the latest proof and stop other signing
instances before explicitly recovering a payer journal on another device.
Do not reuse old merchant request IDs after losing the journal. Receipts are
not equivalent to a finalized L1 settlement. Keep a synced merchant node or
independent monitoring/watchtower available to contest stale closing claims;
a fully automatic independent watchtower is not part of this candidate.
Certified timestamp progress, not the browser clock, governs disputes; long
certified liveness gaps extend still-open dispute windows. Empty blocks are
not required for quiescent channels, but an active dispute requests hourly
progress. Validators enforce bounded real-clock admission of new proposals
only after payment activation; historical replay never uses a local clock.

## Qualification

Local synthetic fixtures exercise real ML-DSA-87 signatures, independent
worker ledgers and certified state replay. Browser tests use separate
wallet profiles, authenticated peers and real quorum proofs. Native CLI tests
exercise four independent validator processes, billing restart and duplicate
rejection, channel funding, closing and contest. Public activation requires
all validators to run the exact compatible packages, verify existing history,
agree on the future activation boundary and verify operational clocks. No
mainnet, independent audit, or guarantee of absolute security is implied.
