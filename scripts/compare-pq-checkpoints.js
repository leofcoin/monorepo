import { pathToFileURL } from 'node:url'
import { isDeepStrictEqual } from 'node:util'
import HTTP from '@leofcoin/endpoint-clients/http'
import { verifyChainIdentity } from '@leofcoin/lib/chain-identity'
import { PQ_CHAIN_ID } from '../packages/launch-chain/pq-defaults.js'

export async function compareCheckpoints(clients) {
  if (clients.length < 2 || clients.length > 8) throw Error('Provide two to eight PQ observer ports')
  const rows = await Promise.all(clients.map(async client => {
    const identity = await verifyChainIdentity(await client.chainIdentity())
    if (identity.chainId !== PQ_CHAIN_ID || identity.network !== 'leofcoin:pq') throw Error('Unexpected PQ identity')
    const status = await client.checkpointStatus()
    if (status?.chainId !== PQ_CHAIN_ID || typeof status.routingId !== 'string' || !status.routingId ||
      !Number.isSafeInteger(status.height) || status.height < 0 ||
      typeof status.hash !== 'string' || !status.hash || status.hash === '0x0' ||
      typeof status.digest !== 'string' || !/^[0-9a-f]{64}$/.test(status.digest) ||
      Object.keys(identity.genesisContracts).some(key => typeof status.implementations?.[key] !== 'string' ||
        !status.implementations[key])) throw Error('Invalid PQ checkpoint response')
    return status
  }))
  if (new Set(rows.map(row => row.routingId)).size !== rows.length) throw Error('Duplicate PQ observer')
  const [first] = rows
  if (rows.some(row => row.height !== first.height)) throw Error('Different heights; retry after sync')
  for (const key of ['hash', 'digest', 'implementations']) {
    if (!rows.every(row => isDeepStrictEqual(row[key], first[key])))
      throw Error('PQ checkpoint mismatch: ' + key + ' at height ' + first.height)
  }
  const { chainId, height, hash, digest, implementations } = first
  return { observers: rows.length, chainId, height, hash, digest, implementations }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const clients = process.argv.slice(2).map(port => {
      if (!/^[1-9]\d{0,4}$/.test(port) || Number(port) > 65535) throw Error('Expected local HTTP port numbers')
      return new HTTP('http://127.0.0.1:' + port, 'pq', PQ_CHAIN_ID)
    })
    console.log(await compareCheckpoints(clients))
  } catch (error) {
    console.error('PQ comparison failed:', error.message)
    process.exitCode = 1
  }
}
