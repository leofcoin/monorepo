import assert from 'node:assert/strict'
import { readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { createPqGenesis } from '@leofcoin/lib/pq-genesis'
import { startValidator } from '@leofcoin/launch-chain/validator'

const root = join(process.cwd(), 'isolated-pq')
const profile = JSON.parse(await readFile(join(root, 'pq-wallet.json'), 'utf8'))
const genesis = await createPqGenesis({ creator: profile.address,
  target: '1000000000000000000000000', initial: '1000000000000000000000000',
  allocations: [{ address: profile.address, amount: '1000000000000000000000000' }] })
const genesisFile = join(process.cwd(), 'pq-genesis.json')
await writeFile(genesisFile, JSON.stringify(genesis))
const node = await startValidator({ network: 'leofcoin:pq', root,
  genesisFile, heartbeat: false, httpPort: false, wsPort: false })
assert.equal(node.account, profile.address)
assert.equal((await node.chain.getChainIdentity()).chainId, genesis.chainId)
assert.deepEqual(node.endpoints, { http: [], ws: [] })
assert.equal(globalThis.peernet.identity.export, undefined)
assert.equal(globalThis.peernet.identity.deriveRoutingStorageKey, undefined)
assert.equal(globalThis.peernet.identity.scheme, 'ML-DSA-87:v1')
await assert.rejects(globalThis.peernet.start(), /PQ peer transport is disabled/)
node.stop()
await assert.rejects(globalThis.peernet.identity.sign(new Uint8Array(32)), /locked|private|initialized|live/)
console.log('STANDALONE_PQ_OFFLINE_READY')
process.exit(0)
