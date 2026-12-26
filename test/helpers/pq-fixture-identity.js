// Public, deterministic *test-only* seeds. Never use these accounts for funds.
import { createHash } from 'node:crypto'
import { PqIdentity } from '@leofcoin/lib/pq'

export function fixtureIdentity(name) {
  if (!/^validator-[0-3]$|^recipient$|^observer$/.test(name)) throw new Error('Invalid PQ fixture identity')
  const seed = createHash('sha512').update(`leofcoin-test-only:pq-consensus:${name}`).digest()
  try { return new PqIdentity(seed) } finally { seed.fill(0) }
}
