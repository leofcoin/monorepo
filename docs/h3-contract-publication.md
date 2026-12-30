# H3 immutable contract publication (experimental)

An H3 genesis can explicitly set `contractPolicy: 'immutable-record:v1'`.
The policy is committed to the canonical genesis manifest and chain ID.
Omitting it keeps publication disabled, including on the previous public
fixed-roster H3 genesis. Changing it requires a fresh, separately pinned
test chain, not interpreting any prior blocks with different rules.

The normal Leofcoin node's Contracts editor needs no external compiler.
It reviews the content-derived contract address, selected account and
constructor parameters, signs via the ordinary unlocked wallet, submits
through authenticated SPQ peers, and announces publication only after
independent certified replay. Source and parameters become **public**.
Never publish real secrets or real funds on this test profile.

Example (constructor parameters `["hello", 2]`):

```js
export default class Note {
  constructor(title, revision) {
    this.title = title
    this.revision = revision
  }
  get state() {
    return { title: this.title, revision: this.revision }
  }
}
```

This is deliberately **not arbitrary JavaScript smart-contract execution**.
The source is parsed, and an exact finite grammar is interpreted into scalar
immutable state; neither the constructor nor getter executes guest JS.
Only a named, non-inheriting class, a constructor of direct scalar field
assignments and exactly one `get state()` exporting those fields are allowed.
No methods, loops, globals, async, import, native calls, runtime allocations
or upgrades. Arguments and field values may be bounded strings, booleans,
null and safe integers. Source <=4096 UTF-8 bytes, <=8 fields/arguments,
<=256 UTF-8 bytes per scalar string. The signed wire is within the existing
16 KiB transaction budget and includes the creator digest, source, args,
nonce, timestamp, dependencies and full ML-DSA-87 signature/witness.

The worker derives the immutable record under the verified creator and
checks nonce/dependency, duplicate, positive test balance and registry
capacity on preview and certified application. Up to 4 declarations per
creator, 64 globally. No registration fee or issuance on this test policy.
These caps and a positive balance are development bounds, **not** anti-Sybil
economics. The native ledger and browser separately derive the registry
from the verified transaction prefix and compare worker state. A failed
transaction leaves no partial registry entry; cold replay reconstructs
the identical state.

The legacy Peach/PQ editor now performs local review and signing and shows
the on-chain registration amount and exact allowance if necessary. It uses
the existing contract deployment path (network fees apply), never the
old external compiler. The immutable-record policy above is H3-only.

## Tests

- `packages/lib/test/pq-h3-contract-publication.test.js`
- `packages/workers/test/pq-h3-contract-publication.test.js`
- `test/discovered-h3-contract-publication.test.js` — five actual independently
  persisted native peers using the ordinary CLI, and process restart.
- `packages/node/test/contract-publication.test.js`
- `packages/node/test/pq-h3-contract-browser.test.js` — explicit isolated
  local genesis, real Chrome, actual signed peer submission; restores the
  standard browser build afterward.

Arbitrary stateful contracts require a separately reviewed bounded execution
model, deterministic metering of allocation and native operations, atomic
state restoration, consensus transaction rules, resource and fee economics,
and adversarial multi-node replay and security audit. They remain disabled.
