import { PQ_H3_ID_PREFIX } from '@leofcoin/lib/pq-h3-profile'
import { assertPqH3Address } from '@leofcoin/lib/pq-h3-address'
import { CodecHash } from '@leofcoin/codec-format-interface'
import { boundedRead, explorerLink, safeHeight } from './explorer-data.js'

const invalidQuery = () => new Error('Enter a block index, complete block hash, transaction hash or Leofcoin account address.')

export function parseExplorerSearch(input) {
  if (typeof input === 'number' && (!Number.isSafeInteger(input) || input < 0)) throw invalidQuery()
  const value = String(input ?? '').trim()
  if (!value || value.length > 160) throw invalidQuery()
  if(value.startsWith('lfc:')){try{assertPqH3Address(value);return {kind:'account',address:value}}catch{throw new Error('Enter a complete valid Leofcoin account address.')}}
  if (/^[0-9a-f]{128}$/i.test(value)) return { kind: 'h3-digest', digest: value.toLowerCase() }
  if (/^\d+n?$/.test(value)) return { kind: 'index', index: BigInt(value.replace(/n$/, '')) }
  if(/^lfc-pq-research-h3:(block|transaction):[0-9a-f]{128}$/.test(value))return {kind:value.split(':')[1],hash:value}
  const hash = value.toUpperCase()
  if (!/^[A-Z2-7]+$/.test(hash)) throw invalidQuery()
  try {
    const codec = new CodecHash()
    codec.fromBs32(hash)
    const kind = { 'block-message': 'block', 'transaction-message': 'transaction' }[codec.name]
    // Decode the real header; a textual prefix alone does not prove a full hash.
    if (!kind || codec.size !== 32 || codec.toBs32() !== hash) throw invalidQuery()
    return { kind, hash }
  } catch { throw invalidQuery() }
}

export async function resolveExplorerSearch(input, getSource, networkKey) {
  const query = parseExplorerSearch(input)
  if(query.kind==='account'){if(networkKey&&networkKey!=='h3'||!networkKey&&(await getSource())?.chain?.h3!==true)throw new Error('Account lookup is available on the Leofcoin testnet.');return explorerLink('account',{address:query.address})}
  if (query.kind === 'h3-digest') {
    const source = await getSource()
    const chain = source?.chain
    if (!chain?.h3 || typeof chain.readH3Block !== 'function' || typeof chain.readH3Transaction !== 'function')
      throw new Error('A complete hexadecimal hash requires the synchronized browser node.')
    const blockHash = PQ_H3_ID_PREFIX + 'block:' + query.digest
    const transactionHash = PQ_H3_ID_PREFIX + 'transaction:' + query.digest
    const [block, transaction] = await Promise.all([
      boundedRead(() => chain.readH3Block(blockHash)),
      boundedRead(() => chain.readH3Transaction(transactionHash))
    ])
    const isBlock = block?.hash === blockHash
    const isTransaction = transaction?.hash === transactionHash
    if (isBlock && isTransaction) throw new Error('This hash matches both a block and transaction. Open the corresponding ledger entry.')
    if (isBlock) return explorerLink('block', { selected: blockHash, index: String(safeHeight(block.index)) })
    if (isTransaction) return explorerLink('transaction', { selected: transactionHash })
    throw new Error('Hash not found in the local certified chain. Wait for sync or check the full hash.')
  }
  if (query.kind !== 'index') return explorerLink(query.kind, { selected: query.hash })
  // getBlocks currently uses safe-number, end-exclusive array ranges. Never round
  // a BigInt into a different block, including at the end + 1 boundary.
  if (query.index >= BigInt(Number.MAX_SAFE_INTEGER))
    throw new Error(`Block #${query.index} is outside the index range supported by this node API.`)
  const index = Number(query.index)
  const source = await getSource()
  const blocks = await boundedRead(() => source.chain.getBlocks(index, index + 1))
  const block = Array.isArray(blocks) && blocks.find(block => block && block.loaded !== false && safeHeight(block.index) === index)
  if (!block?.hash) throw new Error(`Block #${query.index} is not available from this source.`)
  const target = parseExplorerSearch(block.hash)
  if (target.kind !== 'block') throw new Error('The source returned an invalid block hash.')
  return explorerLink('block', { selected: target.hash, index: query.index.toString() })
}
