# Optional browser gateway in the normal Leofcoin node

This release candidate integrates the independently tested native Peernet
gateway into the ordinary H3 launcher. The launcher and node interface are
not yet deployed or published. The provider is fail-closed and uses the
exact separately qualified registry Peernet gateway package 4.3.0-h3.3 with
Swarm 0.12.2. The gateway-only release graph advances the five affected
packages (lib, workers, chain, endpoints and launch-chain) to their H3.4
versions while retaining the existing genesis and consensus rules.
The ordinary node without gateway options is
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
online. Stop the optional gateway without stopping the chain node. The standalone native browser action opens an isolated Chromium window. The
ordinary Browser tab described below now offers a verified embedded local
rendered view instead. A separate Electron shell remains an unqualified
prototype in the Peernet gateway package and is not exposed by this launcher.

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

The release CI explicitly executes the isolated native gateway and private control
checks without public egress. The additional opt-in public/browser qualification
exercises two real normal native H3 node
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

## Browser tab in the ordinary node interface

This branch additionally implements the ordinary H3 **Browser** tab. It
renders the selected HTTPS website in a sandboxed Chromium process on
**your own local native node**, then presents an interactive image in the
normal web interface. Your volunteer exit only forwards encrypted website
TLS; it never creates web page screenshots or receives plaintext credentials.
This is not an iframe, remote exit browser, central backend, or JavaScript
execution proxy.

When the separately qualified provider and launcher are eventually released:

1. Run your own normal Leofcoin node with the Browser control enabled:
   `leofcoin node --gateway-ui` (or `leofcoin node --gateway`).
2. The node prints a **private pairing file path** under its existing node
   data directory, e.g.
   `~/.leofcoin/h3-lfc/browser-gateway/pairing-….json`.
   Open that owner-only file locally and copy its `pairingUrl`. The token
   is never printed by the node; do not share the file or URL.
3. In the H3 Browser tab at node.leofcoin.org, paste the private pairing
   URL and select **Connect node**. The browser may ask permission for
   local-network access; grant it only to your own trusted node interface.
   If your browser refuses the connection, open the exact pairing URL in
   your local browser instead for the same-origin companion.
4. Enter the public gateway invitation ID of a volunteer who has explicitly
   allowed your client's public invitation ID. Start browsing. The address
   bar permits HTTPS port 443 only. Click the displayed webpage, scroll, or
   type into its selected field; use Stop to close the renderer.

The volunteer starts their ordinary node with
`leofcoin node --gateway-exit --gateway-allow '<CLIENT_PEER_ID>'`.
The reader's ordinary node remains online, including when the paired local
renderer is stopped. The Browser tab does not require unlocking a wallet.

### Local control and renderer boundary

- One ephemeral 256-bit pairing token from an owner-only file, never logged,
  never in HTTP query/referrer or browser storage. The fragment is stripped
  by the local companion. Exact Host and Origin checks (the selected
  loopback origin or `https://node.leofcoin.org`), authenticated POST only
  for operations, no wildcard CORS/cookies, no public listener. Pairing
  preflight is restricted to that origin and the authorization/content-type
  headers. A public HTTPS page cannot access another node or local port.
- The local Chromium process is spawned with its platform sandbox enabled,
  isolated temporary profile, mandatory existing local gateway proxy,
  private child-process CDP pipes (no debugger TCP port), no TLS certificate
  bypass or arbitrary JavaScript execution API. Non-HTTPS network requests,
  local targets, permission prompts, popups, downloads, file choosers and
  clipboard access are blocked or deliberately unsupported. No external
  navigation fallback. The web interface sends only fixed navigation and
  limited mouse/scroll/text/key actions.
- 320–1280 × 240–900 viewport, bounded 512 KiB JPEG frames, 4 KiB command
  bodies, 3 frames/sec maximum and bounded input/connection/handler rate.
  Idle renderer expires after 2 minutes and maximum session duration is
  20 minutes. Stop, lost control, crash, or host shutdown closes the
  renderer; the pairing file is removed on clean host shutdown. Stale
  pairing files from a killed host are invalid and may be deleted locally.
- The embedded view is a bounded screenshot/input browser, not a fully
  featured local Chrome tab: no audio streaming, file uploads, downloads,
  browser password manager or clipboard integration. Frames and typed data
  are in memory between the paired UI and local node;
  they are not stored or logged by the gateway. The temporary Chromium
  profile is removed on clean exit. Do not treat this experimental
  mechanism as anonymity, a leak-proof browser, or a censorship-evasion
  guarantee. The public UI origin must be trusted by the user; for
  sensitive use prefer the same-origin local companion and independent
  review. The volunteer still sees destination metadata and public egress.

### Additional qualification

The built ordinary Browser tab has an actual Chrome UI regression test for
pairing, route independence from wallets, navigation, input, mobile layout
and cleanup. The CI `test/h3-browser-control.test.js` starts two actual
normal H3 nodes and their authenticated gateway roles, verifies private
pairing/Host/Origin/token/preflight denials and cleans up without external
egress. The separate opt-in public renderer qualification renders real public HTTPS via
sandboxed local Chrome and displays frames in the actual built Browser tab
under the exact public HTTPS origin (mapped only in the outer test harness
to a local synthetic TLS UI fixture), and independently exercises the local
same-origin companion. No weakening of the inner renderer's website TLS
validation. Host shutdown removes its control listener and pairing file.

```sh
LEOFCOIN_TEST_NATIVE_GATEWAY=1 LEOFCOIN_TEST_GATEWAY_PUBLIC=1 \
  CHROME_BIN='/Applications/Google Chrome.app/Contents/MacOS/Google Chrome' \
  node --test test/h3-browser-control.test.js
```

### Peer display prefix
A static routing invitation can be entered as `peer:` plus the original
128 lowercase hexadecimal characters, or in the legacy `pq-peer1:` form.
They are exactly the same identity; the CLI and browser normalize display
aliases before authenticated transport. Duplicate invitations in different
display forms are rejected. Contract-owned gateway browsing uses a wallet
address instead, so no peer ID needs to be exchanged.

The human CLI label is `Gateway peer ID: peer:…`; non-interactive scripts
retain the historical `Gateway invitation ID: pq-peer1:…` output. Private
pairing JSON retains canonical `peerId` for machines and includes `peer`
as the display alias. The transport namespace, proof/signature bytes and
persisted routing seed are unchanged.

### Easier desktop Browser startup

An interactive desktop `leofcoin node --gateway-ui` automatically opens
the protected same-origin local Browser companion using the existing
loopback-only pairing link. It never prints that private link/token. No
browser window opens for noninteractive invocations, `--no-shell`, volunteer
exit mode, or the older `--gateway` shell. If opening fails, the terminal
still reports the owner-only pairing file path.

Both local companion and paired public Browser tab list only gateway wallet
owners for which the running node has a current certified grant and exact
fresh quorum. One available grant is preselected, but **Start browser**
is always an explicit choice. Stale/unknown/no grants do not authorize a
connection; manual static invitations remain supported. The first 20
certified owners are shown with compact labels and an indication if more
exist; a manual wallet target is independently verified on use. Cancel
queues a safe stop and cleans up an in-flight browser start; no fallback to
direct internet browsing is allowed.

## Use your own browser or other HTTPS client

After the volunteer wallet registers and grants your wallet access on the certified chain, run your normal Leofcoin node (no built-in Browser tab is required):

```sh
leofcoin node --gateway-client 'lfc:YOUR_VOLUNTEER_WALLET' --gateway-port 8765
```

Configure the HTTPS proxy in your browser or application to **HTTP proxy `127.0.0.1:8765`** (not an HTTPS-to-proxy endpoint and not SOCKS). For example:

```sh
curl --noproxy '' --proxy http://127.0.0.1:8765 https://example.com
```

An independently launched Chromium profile can use `--proxy-server=http://127.0.0.1:8765 --proxy-bypass-list=<-loopback> --disable-quic`. Use a separate profile; existing browser instances may ignore startup flags. No system-wide settings are changed. This is a private loopback HTTP CONNECT proxy for public HTTPS port 443 only, not a general VPN, plaintext HTTP proxy or anonymous connection. Gateway access remains subject to fresh certified wallet grants, and revocation closes tunnels. Your external browser may independently bypass a manually configured proxy for other traffic depending on its own configuration; do not treat it as an anonymity guarantee. Never expose the loopback proxy over your LAN or disable TLS certificate validation.
