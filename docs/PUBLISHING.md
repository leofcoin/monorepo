# Publishing changed packages

Package releases use npm's published `gitHead` as their source of truth. This
lets the repository determine which workspace packages changed since their last
actual npm publication. For stable releases the baseline is the highest stable
version in npm's version list, even if `latest` points to an older release.
Its exact manifest, gitHead and publication time are used together.

When an older `gitHead` is no longer reachable after a squash merge, the tool
falls back to npm's immutable publication timestamp and compares the
publish-relevant package manifest fields separately. This also works in a fresh
CI checkout without relying on locally retained git objects.

## Prepare a release

Run:

```sh
npm run release:status
npm run release:prepare
```

`release:prepare` patch-bumps only changed public workspace packages and updates
`package-lock.json`. Review, commit, and merge those changes normally.

Use `npm run release:dry-run` to preview the detected packages and versions
without writing files.

Version-only changes and changelog edits do not cause another bump. Changes to
source, tests, build configuration, or package dependencies do.

## Stage after merge

Use **Release packages → Run workflow → prepare** on main to open the version
PR, or prepare it manually as above. Squash-merge the reviewed PR. A successful
**Tests** push run on main triggers **Release packages**. The job checks that
both **Tests** and **PQ network** passed for the exact commit checked out on
main, builds and tests the packages, then uses `npm stage publish` with
provenance and GitHub OIDC. It never directly publishes or approves a version.

Automatic staging only considers public workspaces newly introduced, made
public, renamed or versioned in the main commit relative to its first parent.
This avoids re-uploading earlier versions awaiting approval. Manual staging
can still target older pending versions. Dependencies go first. Already
published versions are skipped even if another version is tagged latest.
Preview the plan with `npm run release:stage -- --dry-run`. The legacy
`release:publish` and `release` scripts also use staging.

Review the Actions summary and the staged packages on npm. Once all required
versions have passed npm validation, select them as a batch and approve on npm.
Check the published versions before updating servers. Batch approval is not
an atomic release.

### Retry a partial upload

An upload failure does not stop the remaining uploads, but the job reports
failure. OIDC cannot list existing stages. Check npm before retrying: versions
awaiting approval are not yet public and npm rejects duplicate stages.
Use **Release packages → Run workflow → stage** on main with the optional
`packages` input set to only the missing workspace names, for example
`@leofcoin/storage,@leofcoin/chain`. Leaving it blank stages all pending versions.

## Trusted publishers

For **each** public workspace, configure the npm trusted publisher:

- GitHub Actions: `leofcoin/monorepo`
- Workflow filename: `release-packages.yml`
- Environment: leave empty
- Allowed action: `npm stage publish` only. Remove direct `npm publish` permission.

Changing this workflow does not modify existing npm permissions. A maintainer
authenticated to npm can use `npm run release:trust` to configure the public
workspaces. Review any existing publishers first. Never put a long-lived npm
token in the workflow.
