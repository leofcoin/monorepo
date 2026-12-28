#!/usr/bin/env bash
# The normal browser needs the exact publicly qualified H3 provider until
# the distinct wallet registry release is approved. No version substitution.
set -euo pipefail
dir="${RUNNER_TEMP:-${TMPDIR:-/tmp}}/lfc-h3-qualified-wallet"
mkdir -p "$dir"
archive="$dir/rc1.tar.gz"
if [[ ! -f "$archive" ]]; then
  curl --fail --location --retry 2 -o "$archive" 'https://github.com/leofcoin/monorepo/releases/download/h3-testnet-rc1/leofcoin-h3-testnet-rc1-linux-x64.tar.gz'
fi
printf '%s  %s\n' '1c670428ede138d9a6089d1651fc468c1c7761dc2fa32d0e1d85b82cf8886c78' "$archive" | sha256sum --strict -c -
tar -xzf "$archive" -C "$dir"
provider="$dir/leofcoin-h3-testnet-rc1-linux-x64/runtime/node_modules/@leofcoin/multi-wallet"
test -f "$provider/exports/pq-h3-wallet.js"
if [[ -n "${GITHUB_ENV:-}" ]]; then printf 'LEOFCOIN_PQ_H3_WALLET_PACKAGE_DIR=%s\n' "$provider" >> "$GITHUB_ENV"; fi
printf 'Verified H3 provider: %s\n' "$provider"
