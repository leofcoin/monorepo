# PQ wallet module isolation — prelaunch boundary

The normal native Chain and Peernet entrypoints previously statically imported
the classical identity/wallet implementations even when a PQ identity was
explicitly supplied. A local import trace reproduced four eager classical
wallet specifier resolutions before starting any wallet, store or socket.
Keeping the old dependency artifacts installed does not prove that the PQ
module graph is isolated.

The source now loads the classical convenience identity only in its
classical/missing-provider branch. Native Peernet PQ TLS requires a supplied
identity and rejects absence before the stores are initialized. Chain's
existing PQ reservation/genesis/provider checks run before its optional
classical identity constructor. The legacy digest verifier and cached
transaction verifier load their classical wallet only in the actual legacy
branch; classical genesis planning normalizes/validates the classical
network before loading the legacy checksum verifier. The explicit PQ
signature and genesis behavior is unchanged. Classical Peach remains a
separate compatibility path, not a PQ downgrade.

Build-time Rollup guards traverse the actual **static import closure** of
native/browser Peernet and Chain entrypoints and inspect the actual modules
bundled into reachable chunks. State-machine worker builds reject classical
wallet package modules throughout their chunks. Normal browser bootstrap
cannot eagerly include the classical wallet/shell. Only the exact PQ wallet
UI entry may resolve the explicit local v8 provider; the isolated PQ output
must include that provider and no other classical wallet modules, including
inlined chunks. A build lacking the v8 candidate remains a blocked stub.
There is no global alias of all old wallet consumers to v8.

## Runtime verification

With an explicitly built trusted wallet v8 candidate and installed compatible
local Swarm/Peernet candidates in an isolated checkout, run:

```sh
LEOFCOIN_PQ_WALLET_PACKAGE_DIR=/absolute/path/to/local/v8 \
  npm run test:e2e:pq-no-legacy-imports -- --output /tmp/pq-import-result.json
```

This opt-in Node fixture preloads a test-only resolver/load guard, allowing
only the exact v8 wallet package path (native canonical realpath, not a
same-name or same-version assumption) and rejecting classical wallet package
imports. A negative-control direct import of the installed classical wallet
must hit the guard and fail. Then the actual private PQ v8 distributed
research fixture runs with the guard inherited by the validator/observer and
state-machine worker processes. Every observed validator/observer must load
the actual v8 provider, and **no legacy import attempt**, including caught
failures, is accepted in the positive test. Actual run: eight
validator/observer processes including restarted and cold observer, 21
state-machine worker processes, zero classical wallet import attempts;
finalized selection/release, withholding, restart and cold replay pass
without a separate adjacent fixture key. This is a private research beacon,
not production VM randomness.

The Peernet regression confirms that missing native identity fails before
store creation and that an explicit classical convenience configuration can
still initialize a synthetic wallet without network fetch. Existing
migration, private TLS, lib and chain tests, normal offline v8 browser
build and synthetic static/DOM/catalog checks are retained. The test-only
import guard is not a production sandbox.

**Remaining distinction:** the installed dependency graph still includes
legacy wallet 4/5 artifacts for existing classical callers. The actual
guarded PQ runtime avoids loading those modules, and bundled static
closures are checked, but a separate reviewed legacy-free distribution,
actual public/browser PQ transport, real browser/OPFS lifecycle and
independent security review are not complete. Prior local tarball/lock/SBOM
evidence in `pq-local-artifact-qualification.md` is a historical tested
snapshot and must be rebuilt from the updated source before release. Mainnet
remains blocked.
