// Explicit local-only opt-in for the expensive/toolchain-dependent research fixture.
// This sets no run-time chain or Chrome configuration.
process.env.RUN_PQ_BEACON_NETWORK_TESTS = '1'
await import('../packages/chain/test/unit/pq-beacon-private-network.test.js')
