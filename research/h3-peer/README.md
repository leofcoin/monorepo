# H3 public testnet in the normal Leofcoin node

The normal browser node at `https://node.leofcoin.org/` uses the independently verifying H3 peer runtime from `packages/node/src/pq-h3-peer`, connected through the existing node, wallet, and explorer controllers. The former `/h3/` technical page redirects to the normal node. There is no second app and no public HTTP blockchain API. Existing legacy wallet stores are kept separate. The existing Swarm Star supplies authenticated peer discovery/relay; a peer acknowledgement is not proof of finality.

The normal dependency graph uses the registry Swarm browser modules and the exact public H3 RC1 wallet provider (SHA256-verified by `scripts/prepare-h3-wallet-provider.sh`) until its distinct registry version is available. The independently certified H3 runtime and operator scripts are part of the normal monorepo. The experimental public chain is pinned by `public-pins.json`. H3 is currently restricted to native test token transfers. General contract actions, the legacy chat transport, faucet and validator controls are not presented as supported on H3.

The testnet remains experimental and uses one VPS. Independent audit, multi-host validation, durable browser storage, separately reviewed registry release and production monetary policy are still required before mainnet.

Earlier byte-identical technical proof-page assets are preserved in Git history at f912b30983e81d6adc25c5c95f23ee3da0744c09; they are not duplicated in the normal deployment.
