# Optional browser gateway in the normal Leofcoin node

This development branch integrates the independently tested native Peernet
gateway into the ordinary H3 launcher. It **is not deployed or published**.
The provider is fail-closed and requires the exact separately qualified
Peernet gateway package. The ordinary node without gateway options is
unchanged. No separate wallet, manual Peernet process, HTTP backend or
change to consensus is required.

After the gateway-enabled package graph is published and installed, start
the existing normal node with optional controls:

```sh
leofcoin node --gateway
```

The node displays its independent **Gateway invitation ID**. Exchange only
that public ID with a trusted volunteer/client. This is not the wallet
address. In the running node's terminal:

```text
gateway id
gateway exit <invited-client-peer-id>
gateway browse <volunteer-gateway-peer-id> https://example.com
gateway status
gateway stop
```

The volunteer explicitly enables exit mode and supplies permitted client
IDs. The reader's `gateway browse` action selects the volunteer and opens
an isolated local Chromium window while their ordinary Leofcoin node stays
online. Stop the optional gateway without stopping the chain node. The
verified MVP is an isolated Chromium window, **not an embedded web browser**.
A real browser-in-browser Electron shell is a separate, unqualified prototype
in the Peernet feature candidate and is not exposed by this launcher.

For noninteractive service startup, equivalent direct flags:

```sh
# Volunteer, only with the invited client's exact routing ID:
leofcoin node --gateway-exit --gateway-allow '<CLIENT_PEER_ID>'

# Reader, using the existing normal node and wallet:
leofcoin node --gateway-client '<VOLUNTEER_PEER_ID>' --gateway-browser

# Or expose only a private loopback HTTPS CONNECT proxy:
leofcoin node --gateway-client '<VOLUNTEER_PEER_ID>' --gateway-port 19191
```

The default is the existing normal H3 node root and discovery Stars. Existing
`--root`, `--star`, `--chain-id` and qualified custom-genesis options still
work. Gateway identity is stored separately in
`browser-gateway/routing.seed` inside the normal node's owner-controlled
root. It is an owner-only routing seed, not a wallet key; the seed is not
password-encrypted. There is no public proxy listener, no TLS interception,
and no direct destination fallback. HTTPS and exact authenticated allowlists
only. A public testnet, local proxy or PQ session is not an anonymity or
censorship-evasion guarantee; both users and volunteer exit operators must
understand the risks. This feature requires independent audit before broad
public service.

## Qualification / publication gate

The native adapter resolves only the installed registry Peernet gateway
provider and checks its exact package version and subpath. No file/tarball
override or unpublished provider lock is committed here. Until the separate
provider is published, explicit gateway activation fails closed with a clear
error, and ordinary node startup remains available.

Before release, pin the final qualified registry Peernet gateway package
directly in the launcher manifest and update the exact lock graph
(including the existing chain/node Peernet dependencies as appropriate).
Re-run ordinary node/validator, browser and installed-package qualification.
Do not promote this source before the independent release gate.

The opt-in integration test exercises two real normal native H3 node
processes on an isolated certified fixture chain. The same processes own
their gateway roles, retain their original wallets and independently
persisted routing IDs, and verify exact certified history and balances over
the existing authenticated chain transport. It also checks denied private
targets and host shutdown. Set `LEOFCOIN_TEST_NATIVE_GATEWAY=1` after installing
the exact qualified provider; optional `LEOFCOIN_TEST_GATEWAY_PUBLIC=1` adds
a real public HTTPS request to example.com with default certificate trust;
`CHROME_BIN` adds real Chromium rendering from the ordinary node's browser
action (test-only headless wrapper, not enabled by production launcher).

```sh
LEOFCOIN_TEST_NATIVE_GATEWAY=1 node --test test/h3-native-browser-gateway.test.js
```
