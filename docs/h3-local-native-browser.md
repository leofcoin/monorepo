# Use the ordinary local native H3 node in the browser

The legacy browser preference `localhost:8080` referred to a legacy read-only
HTTP explorer. H3 deliberately does not start the old HTTP/WS endpoints or
delegate unsigned calls to a remote server. The Browser tab's gateway pairing
is unrelated: it controls an invited internet gateway, not ledger sync.

The normal native node already speaks the same authenticated post-quantum
Swarm/H3 protocol as browser nodes. To select yours explicitly:

1. Run the normal CLI with **`leofcoin node --node-ui`**. This uses the same
   H3 wallet, network, certified cache and peer discovery as `leofcoin node`.
2. Open the **private pairing file** path printed by the CLI. Paste its current
   `pairingUrl` in the H3 browser's **Settings → Local native node** (also
   available in the wallet login view). Do not share that link.
3. Allow the browser's local-network permission if prompted. Wait until the
   authenticated native peer is discovered and verified history synchronized.
   A current validator-quorum attestation is required before paired-mode wallet
   writes are considered ready. If the selected node is offline or does not yet
   have current certified history, the browser waits rather than silently
   switching sources.
4. Choose **Use browser peers instead** if you explicitly want to disconnect
   the selection. Pairing is memory-only; after reload read the freshly issued
   link from the same private file.

The one-time HTTPS-origin pairing capability expires after ten minutes and
rotates after use; its local listener is bound only to 127.0.0.1 and refuses
all routes other than the bounded pairing handshake. The CLI writes a
private 0600 file, not the secret to console or URL query parameters. No
wallet key, password, signature service, state/ledger RPC, proxy or public
listener is exposed. The existing gateway controls are unaffected.

## Trust boundary

The native node supplies certified records directly through its authenticated
PQ peer identity. The browser independently verifies certificates and
executes state; it retains its own wallet signer and sends signed transactions
to existing network peers. Pairing alone is **not** no-replay delegated state.
Current live H3 does not independently authenticate arbitrary remote
snapshots, so the browser does not trust a native balance/nonce response as
a substitute for certified execution. A separately qualified checkpoint
activation can reduce replay; this pairing does not activate or alter
checkpoints, genesis, consensus, state, signatures or network deployment.

Native pairing security test:

```sh
node --test packages/launch-chain/test/h3-native-peer-pairing.test.js
```

Actual native CLI and isolated Chrome test (after local ordinary builds;
synthetic genesis/Star/private roots, no public network):

```sh
H3_NATIVE_PAIRING_BROWSER_TEST=1 CHROME_BIN="/path/to/chrome" \
  node --test packages/node/test/native-peer-pairing-browser.test.js
```
