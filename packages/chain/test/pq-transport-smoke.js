// Isolated process: Peernet and stores use realm-wide globals.
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { homedir } from 'node:os'
import { relative } from 'node:path'
import { PqIdentity, PQ_NETWORK } from '@leofcoin/lib/pq'
import { createPqGenesis } from '@leofcoin/lib/pq-genesis'
import Node from '../exports/node.js'

try {
  const identity = new PqIdentity(randomBytes(64))
  const genesis = await createPqGenesis({ creator: identity.selectedAccount, target: '100', initial: '100',
    allocations: [{ address: identity.selectedAccount, amount: '100' }] })
  const options = { network: PQ_NETWORK, genesis, identity, root: relative(homedir(), process.argv[2]),
    stars: [], autoStart: false }
  if (process.argv[3] === 'sdk-race') {
    globalThis.Peernet = class {
      static discoveryProtocolVersion = 3
      constructor() { throw new Error('checked node SDK') }
    }
    const ready = new Node(options).ready
    globalThis.Peernet = class {
      static discoveryProtocolVersion = 2
      constructor() { throw new Error('replacement node SDK') }
    }
    await assert.rejects(ready, /checked node SDK/)
    console.log('PQ_CHECKED_SDK')
  } else {
    await new Node(options).ready
    globalThis.peernet.stars = ['ws://127.0.0.1:1234']
    await assert.rejects(globalThis.peernet.start(), /PQ peer transport is disabled/)
    assert.equal(globalThis.peernet.client, undefined)
    assert.equal(globalThis.wrtc, undefined, 'offline PQ startup must not load a classical native transport')
    console.log('PQ_TRANSPORT_DISABLED')
  }
  identity.destroy()
} catch (error) {
  console.error(error)
  process.exitCode = 1
} finally {
  process.exit(process.exitCode ?? 0)
}
