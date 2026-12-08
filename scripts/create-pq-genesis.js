import { createReadStream } from 'node:fs'
import { createPqGenesis, validatePqGenesis } from '@leofcoin/lib/pq-genesis'
import { decodePqPaymentAddress, pqAddress } from '@leofcoin/lib/pq'

const keys = (value, expected, label) => {
  if (!value || typeof value !== 'object' || Array.isArray(value) ||
    Object.keys(value).length !== expected.length || expected.some(key => !Object.hasOwn(value, key)))
    throw new Error(`Invalid ${label} fields; use only ${expected.join(', ')}. Never include secrets.`)
}

try {
  const args = process.argv.slice(2)
  if (args.length !== 1 || args[0].startsWith('-'))
    throw new Error('Usage: node scripts/create-pq-genesis.js <public-config.json>')
  const chunks = []
  let size = 0
  for await (const chunk of createReadStream(args[0])) {
    size += chunk.length
    if (size > 1024 * 1024) throw new Error('PQ genesis configuration exceeds 1 MiB')
    chunks.push(chunk)
  }
  let input
  try { input = JSON.parse(Buffer.concat(chunks).toString('utf8')) }
  catch { throw new Error('PQ genesis configuration must be valid JSON') }
  keys(input, ['creator', 'target', 'initial', 'allocations', 'dexFactory'], 'PQ genesis configuration')
  if (!Array.isArray(input.allocations)) throw new Error('Allocations must be an array')
  for (const allocation of input.allocations) keys(allocation, ['address', 'amount'], 'allocation')
  if (typeof input.dexFactory !== 'boolean') throw new Error('dexFactory must be explicitly true or false')
  const genesis = await createPqGenesis({
    ...input,
    creator: pqAddress(decodePqPaymentAddress(input.creator)),
    allocations: input.allocations.map(({ address, amount }) => ({
      address: pqAddress(decodePqPaymentAddress(address)), amount
    }))
  })
  await validatePqGenesis(genesis)
  process.stdout.write(`${JSON.stringify(genesis, null, 2)}\n`)
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error))
  process.exitCode = 1
}
