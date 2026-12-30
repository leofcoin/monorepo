#!/usr/bin/env bash
# Resolve the exact, lockfile-installed H3 provider; no release downloads.
# Legacy test fixtures consume an explicit package directory, but normal
# node builds resolve the ordinary npm dependency without configuration.
set -euo pipefail
repo="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
provider="$(cd "$repo" && node --input-type=module -e 'import { resolvePqWalletEntry } from "./packages/node/scripts/pq-wallet-bundle.js"; import { dirname } from "node:path"; const entry=await resolvePqWalletEntry({required:true,packageDir:null}); console.log(dirname(dirname(entry)))')"
test -n "$provider"
printf 'Verified installed H3 wallet provider: %s\n' "$provider"
if [[ -n "${GITHUB_ENV:-}" ]]; then printf 'LEOFCOIN_PQ_H3_WALLET_PACKAGE_DIR=%s\n' "$provider" >> "$GITHUB_ENV"; fi
