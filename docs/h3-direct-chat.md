# Controlled H3 direct chat v1
This is a distinct, experimental direct-chat profile, not a public chat rollout.
Use the isolated H3 wallet, not the existing governed-PQ/classical chat shell.
Only an unlocked account bound to a verified genesis can authorize a temporary
chat device. An account address remains the original compact 48-byte digest
plus checksum; no public key is added to the textual address.

## Cryptographic frames
- LHC1: 4-byte magic, raw 64-byte chain ID digest, two big-endian uint64
  millisecond times, raw ML-DSA-87 device signing key (2592 bytes), raw
  ML-KEM-1024 device encryption key (1568 bytes), full account witness (2592
  bytes), and raw wallet ML-DSA-87 signature (4627 bytes). Verify the witness
  against the independently selected compact account address before verifying
  the signature with a separate typed purpose and context. Max lifetime 24h.
- LHM1: magic, SHA3-512 sender and recipient certificate IDs, random 16-byte
  message ID, timestamp, ML-KEM-1024 ciphertext, random 96-bit AES-GCM IV,
  authenticated ciphertext with a 128-bit tag, ML-DSA-87 device signature.
  HKDF-SHA-512 derives the AES-256 key from the encapsulated shared secret
  with the complete header bound as salt/AAD; the full signed frame binds
  sender, recipient and ciphertext. Each send encapsulates a fresh secret.
  Certificates are exchanged once and referenced by full digest, not embedded
  in every message. No classical fallback; no arbitrary account signing.
- The device stays only in memory and expires or is erased on wallet change,
  reload, or close. Replay detection is bounded and fails closed at capacity.
  The static per-session KEM recipient key does **not** give a ratchet or
  post-compromise security within that session. Neither long-lived device
  revocation, offline durable delivery, group/Spaces membership, public
  discovery, metadata privacy nor independent audit is claimed.

## Controlled use
Build with the exact updated H3 multi-wallet package:
`LEOFCOIN_PQ_H3_WALLET_PACKAGE_DIR=/absolute/wallet npm run build:pq-h3-wallet -w @leofcoin/node`.
Default wallet serving still has no relay. For a single-host controlled test,
set `LEOFCOIN_H3_LOCAL_CHAT_CHAIN_ID` to an independently pinned H3 chain ID
when starting the standalone wallet. Both users must bind the same verified
genesis. Create a temporary device, exchange only its public certificate and
verify the complete recipient address independently. Connect relay, send and
check messages. An accepted send is a queue receipt, not a delivery receipt;
the disposable relay has no durable delivery guarantee.

A separate controlled native gateway pair is available via:
`npm run serve:pq-h3-chat -w @leofcoin/node -- /absolute/chat-gateway.json`.
Each configuration must have exactly the following fields:
```json
{
  "chainId": "<independently verified H3 chain ID>",
  "genesisFile": "/absolute/genesis.bin",
  "peerId": "chat-a",
  "certificateFile": "/absolute/chat-a.cert.pem",
  "keyFile": "/absolute/chat-a.key.pem",
  "listenPort": 19001,
  "walletPort": 9655,
  "remote": {
    "peerId": "chat-b",
    "certificateFile": "/absolute/chat-b.cert.pem",
    "port": 19002
  }
}
```
For the other gateway reverse the dedicated identities and ports, e.g.
wallet port 9656. Use independently provisioned, unique, pinned ML-DSA-87
leaf certificates (SAN localhost) and owner-only TLS keys. Never reuse
validator keys. The explicit local HTTP bridge is loopback-only; inter-gateway
links use the separately qualified native pinned PQ TLS package, distinct
H3 chat namespace and chain. No public activation or mainnet. Certificate
registration over the native link is cached per connection; each subsequent
message carries only certificate digests plus the raw cryptographic bytes.
The relay sees metadata but never device private keys or plaintext.
