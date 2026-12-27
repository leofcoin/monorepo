# Local PQ artifact qualification — 2026-12-27

**Prelaunch evidence only.** These are local files from the actual source
checkouts, not published registry releases, not a fully clean monorepo
installation, and not an independent audit or mainnet release. Mainnet is
still blocked. No user wallet/key/state, public connection or registry write
was involved.

## Exact artifact evidence

Node 26.2.0, npm 11.17.0, OpenSSL 3.5.6 on Darwin arm64. Each of the three
packages was compiled twice from the same local source and toolchain with
the disposable output directory removed before each build. Both resulting
`npm pack --ignore-scripts` archives were byte-identical; this does not
establish independent cross-toolchain or cross-machine reproducibility.
Peernet was built against the exact locally packed Swarm package.

| Local candidate | SHA-256 of both tarballs |
|---|---|
| @leofcoin/multi-wallet 8.0.0 | `f94b06f9406dfc6323d8eb8f713d4e354505e4713da49bf2e2b37f2ada0201db` |
| @netpeer/swarm 0.11.0 | `a551c9aa67251e7b35c193a94cb2f5622acda7edc281f637e9e4135e726bf0c1` |
| @leofcoin/peernet 4.1.3 | `412ec79af8c4fe0c9e520bcbba062e67356c9c268ee2c88dfbca983106d30203` |

The isolated fixture uses a genuine npm-generated package-lock v3 with
explicit `file:` references and the exact SHA-512 SRI of each local tarball.
Its SHA-256 is
`75ec1ce33dbc4475609102adae158866a5f47ff0ebbb733767467c48c1d7d598`.
An unconstrained offline dependency resolution selected an unavailable
newer transitive TypeScript package (7.1.2) and could not clean-install due
to incomplete optional-platform metadata. An explicitly separate fixture
seeded from the existing Peernet lock retained TypeScript 7.0.2; npm
generated its new lock for the three exact tarballs, and
`npm ci --offline --ignore-scripts --omit=optional` succeeded (162 packages).
The saved fixture was clean-installed and independently verified again.
No live lock was edited to temporary paths and no registry response or
integrity was fabricated. Cache content was restricted to public registry
URLs in the three source package locks and exact public lock-digest matches.

Source heads: wallet `a32c362d7c44`; Swarm `0a8833bc9b10`; Peernet
`7c5ac84c0060`; monorepo `bd8385331a45`. Some source worktrees were dirty.
The preserved source manifest has SHA-256 values for selected tracked and
nonignored source/config/test/docs/assets, excluding generated output,
dependencies, credentials and state. Selected build-source bytes matched
the isolated copies; the only recorded absent comparison files were three
`.gitattributes` VCS metadata files, not build input. This manifest
predates adding this verifier/documentation. Freeze and review a clean
commit-pinned graph separately before final production review.

## Replay the local fixture

The tarballs, fixture lock, scoped cache, source manifest, verification
report and CycloneDX SBOM (161 components) are saved in the git-ignored
local folder `.builder-cache/pq-local-release/20261227-0225`. Archive this
folder before any cache cleanup. It is not a source-controlled release.
From the monorepo:

```sh
A="$PWD/.builder-cache/pq-local-release/20261227-0225"
(cd "$A/fixture" && HOME="$A/offline-home" \
  npm_config_userconfig="$A/empty-user.npmrc" \
  npm_config_globalconfig="$A/empty-global.npmrc" \
  npm ci --offline --ignore-scripts --omit=optional --cache "$A/cache" --no-audit --no-fund)
npm run verify:pq-local-release -- --fixture "$A/fixture" \
  --tar-dir "$A/tar1" --repeat-dir "$A/tar2"
```

The verifier compares both tarball byte streams, lockfile SHA-512,
every packaged/installed file and exact import resolution. It rejects a
registry-substituted lock, nested SDK shadow, changed installed file, or
different second archive. `--runtime-root DIR` optionally verifies both
actual Chain/root import sites and the exact local overlay package files and
export inventories in a separately built monorepo. It does not execute
candidate code, install anything, or assert trust in a supplied archive.
Use only explicitly trusted local candidates.

## Runtime verification and remaining gates

- Actual clean-installed package entry points: two-process Peernet native
  pinned PQ TLS request, pubsub, content, reconnect and lease revocation
  tests passed (2/2). No public socket.
- The isolated monorepo was built with those exact Swarm/Peernet tarball
  bytes (including the nested Chain SDK), and exact clean-installed v8
  provider. Core build, chain typecheck and 329 chain tests passed
  (one separately opt-in private research test skipped). Actual four
  private validator distributed encrypted beacon/withholding, crash/restart
  and cold finality replay passed with that v8 package and no adjacent
  fixture master key. This is a private research beacon, not production
  randomness.
- Normal browser build and 10 required static assets validated. Separate
  built offline wallet DOM-handler + loopback static tests passed 8/8,
  encrypted catalog tests 2/2. No live Chrome or real browser OPFS lifecycle
  was tested here.
- The fixture lock and actual import resolution expose
  `@leofcoin/generate-account`'s legacy wallet 4.0.1 and Peernet's legacy
  wallet 5.0.0. The explicit PQ provider is exact v8; this is **not a
  legacy-free dependency graph**. Audit and isolate the classical import
  paths rather than claim that the installed v8 package upgrades every
  legacy consumer.

Later source changes isolate classical wallet imports from the PQ path
(see `pq-wallet-module-isolation.md`). This saved bundle qualifies the exact
earlier snapshot only. Rebuild and requalify the new package bytes and lock
before treating them as a subsequent candidate.

Still required: exact published and audited dependency graph, verified
module separation/no downgrade, cross-machine reproducibility and exact
full clean install, production public admission/transport and browser
lifecycle, independently reviewed production beacon and hash/signature
suite, genesis, independent external security audit and re-verification of
fixes. None of these are waived by the local artifact checks.
