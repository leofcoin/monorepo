# monorepo

## Workspace builds

After `npm ci`, use Rage 1.2+ to build the declared npm workspaces in dependency
order. Packages without a build script, such as the JavaScript faucet, are
skipped; real build failures still fail the command.

```sh
npm run build-all                 # Full workspace build, including browser node
npm run build:workspaces          # Incremental build using successful-build cache
npm run build:workspaces -- --dry-run --jobs 2
```

Dependency, lockfile and shared build-config changes invalidate the affected
cache. Use `--jobs` to bound parallel builds. `npm run build` / `build:core`
remain available for the existing core-only build used during releases.
`npm test` rebuilds all of those core dependencies, checks chain declarations,
and runs the core and local binary RPC tests; no previous build is required.
Building packages does not start a node or change genesis, identities or chain data.

`@leofcoin/storage` is maintained locally in [packages/storage](./packages/storage).
Both core build/test scripts include it before dependent packages; existing
package imports and on-disk data remain compatible.

The workspace requires `@leofcoin/multi-wallet` 4.0.1 or later in the 4.x
series. Version 4.0.0 restores some named-network backups with the wrong
derivation path and must not be used. Version 4 changes mnemonic and child-key
derivation, so existing v3 phrases may be invalid or derive different
addresses. Back up existing identities with v3 and verify restored addresses
before upgrading or transferring funds; do not assume a mnemonic alone
reconstructs the same identity.

## Local validator

After building the workspace and creating genesis credentials, run the local `peach` validator with:

```sh
npm run validator
```

It loads `genesis-credentials/leofcoin-peach/genesis-password.txt`, activates validator participation, and submits one minimal self-transfer every five minutes. Override the credential path or interval with `LEOFCOIN_PASSWORD_FILE` and `LEOFCOIN_TRANSACTION_INTERVAL_MINUTES`. Never commit either the password or identity backup.
