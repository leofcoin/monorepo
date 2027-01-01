import { parseUnits, formatUnits } from '@leofcoin/utils'
import { calculateFee, signTransaction } from '@leofcoin/lib'
import { PQ_NETWORK, PQ_SIGNATURE_BYTES, decodePqPaymentAddress, pqAddress, pqPublicKey } from '@leofcoin/lib/pq'
import MultiWallet from '@leofcoin/multi-wallet-legacy'
import { getSelectedNetwork } from '../network-selection.js'
import { BinaryWriter, varUintLength } from '@leofcoin/binary'
import base58 from '@vandeurenglenn/base58'
import { assertPqH3Address } from '@leofcoin/lib/pq-h3-address'
import { encodeH3UnsignedTransfer, signH3Transfer, verifiedH3TransferBytes } from '@leofcoin/lib/pq-h3-transactions'
import { PQ_H3_NETWORK as H3_NETWORK } from '@leofcoin/lib/pq-h3-profile'
import { validatePqH3Genesis } from '@leofcoin/lib/pq-h3-genesis'
import { publicChainId, publicGenesisBase64 } from '@leofcoin/lib/pq-h3-public-profile'
const h3Genesis=()=>validatePqH3Genesis(Uint8Array.from(atob(publicGenesisBase64),c=>c.charCodeAt(0)),publicChainId)

export const parseWalletUnits = (value, network = getSelectedNetwork().network) => network === H3_NETWORK ? (/^[0-9]+$/.test(String(value)) ? BigInt(value) : (()=>{throw new Error('Enter a whole number of test LFC')})()) : parseUnits(value)
export const formatWalletUnits = (value, network = getSelectedNetwork().network) => network === H3_NETWORK ? BigInt(value).toString() : formatUnits(value)

export const errorMessage = (error) => error?.error?.message || error?.error || error?.message || String(error)

export async function validateRecipientAddress(address, network = getSelectedNetwork().network) {
  address = String(address || '').trim()
  if (network === H3_NETWORK) {
    try { assertPqH3Address(address) } catch { throw new Error('Enter the complete Leofcoin account address.') }
    return address
  }
  if (network === PQ_NETWORK) {
    try { decodePqPaymentAddress(address) }
    catch { throw new Error('Enter a valid checksummed post-quantum Leofcoin address.') }
    return address
  }
  if (!/^[1-9A-HJ-NP-Za-km-z]{40,100}$/.test(address)) throw new Error('Enter a valid Leofcoin address.')
  try {
    await new MultiWallet(network).fromAddress(address, null, network)
  } catch {
    throw new Error('Recipient address has an invalid checksum or public key.')
  }
  return address
}

export function networkStatus(chain, peernet) {
  const peers = Object.values(peernet?.connections || {}).filter((peer) => peer.connected).length
  const synced = chain?.state?.sync === 'synced'
  return {
    peers,
    synced,
    ready: Boolean(chain && synced && peers > 0),
    label: !chain
      ? 'Unlock your wallet to start the node.'
      : !peers
      ? 'No connected peers. Waiting for the network…'
      : !synced
      ? 'Syncing the chain. Sending is available after sync.'
      : 'Connected and synced'
  }
}

async function transferInput({ chain, peernet, from, to, amount }) {
  if (!networkStatus(chain, peernet).ready)
    throw new Error('Wait until your node is connected and synced before sending.')
  const network = peernet?.ledgerNetwork ?? getSelectedNetwork().network
  to = await validateRecipientAddress(to, network)
  const value = String(amount || '').trim()
  if (!/^\d+(\.\d{1,18})?$/.test(value)) throw new Error('Enter a positive amount with at most 18 decimal places.')
  const units = parseUnits(value)
  if (units <= 0n) throw new Error('Amount must be greater than zero.')
  const raw = await chain.createTransaction({
    from,
    to: chain.nativeToken,
    method: 'transfer',
    params: [network === PQ_NETWORK ? pqAddress(decodePqPaymentAddress(to)) : to, units.toString()]
  })
  return { from, to, units, raw, network }
}

// The all-FF body bounds the encoded signature length without signing.
async function h3Quote(options) {
  const {chain,peernet,from}=options
  if(!chain?.h3||!networkStatus(chain,peernet).ready)throw new Error('Wait until your node has synchronized and verified the chain.')
  const to=await validateRecipientAddress(options.to,H3_NETWORK),units=parseWalletUnits(String(options.amount).trim(),H3_NETWORK)
  if(units<=0n)throw new Error('Amount must be greater than zero.')
  const balance=BigInt(await chain.balanceOf(from))
  return {from,to,amount:String(units),fee:'0',total:String(units),balance:String(balance),balanceAfter:String(balance-units),affordable:balance>=units}
}
export async function previewTransfer(options) {
  if(options.chain?.h3)return h3Quote(options)
  const { from, to, units, raw, network } = await transferInput(options)
  let signature
  if (network === PQ_NETWORK) {
    pqPublicKey(from)
    signature = base58.encode(new Uint8Array(PQ_SIGNATURE_BYTES).fill(255))
  } else {
    const publicWallet = new MultiWallet(network)
    await publicWallet.fromAddress(from, null, network)
    const version = publicWallet.version, codec = publicWallet.network.multiCodec
    const writer = new BinaryWriter(varUintLength(version) + varUintLength(codec) + 64)
    signature = base58.encode(writer.writeVarUint(version).writeVarUint(codec).writeBytes(new Uint8Array(64).fill(255)).finish())
  }
  const fee = BigInt(await calculateFee({ ...raw, signature }))
  const value = await options.chain.balanceOf(from)
  if (value === undefined || value === null) throw new Error('Your balance is not available yet. Wait for sync and try again.')
  const balance = BigInt(value)
  return { from, to, amount: formatUnits(units), fee: formatUnits(fee), total: formatUnits(units + fee),
    balance: formatUnits(balance), balanceAfter: formatUnits(balance - units - fee), affordable: balance >= units + fee }
}

export async function prepareTransfer(options) {
  if(options.chain?.h3){
    const quote=await h3Quote(options)
    if(!quote.affordable)throw new Error('Insufficient verified H3 test balance.')
    const existing=await options.chain.pendingH3Transfer(quote.from,quote.to,BigInt(quote.amount))
    if(existing)return {...quote,signed:existing}
    const nonce=await options.chain.getNonce(quote.from)+1
    const signed=await signH3Transfer(h3Genesis(),encodeH3UnsignedTransfer({from:quote.from,recipient:quote.to,amount:BigInt(quote.amount),nonce,timestamp:Date.now()}),await options.identity.signer(quote.from))
    return {...quote,signed:{bytes:verifiedH3TransferBytes(signed),from:quote.from,id:signed.id}}
  }
  const { chain, identity } = options
  const { from, to, units, raw } = await transferInput(options)
  const balanceValue = await chain.balanceOf(from)
  if (balanceValue === undefined || balanceValue === null) throw new Error('Your balance is not available yet.')
  const balance = BigInt(balanceValue)
  if (balance < units) throw new Error('Insufficient balance for this transfer.')
  const signer = await identity.signer(from)
  const signed = await signTransaction(raw, signer)
  const fee = BigInt(await calculateFee(signed))
  if (balance < units + fee)
    throw new Error(`Insufficient balance. You need ${formatUnits(units + fee)} LFC including the fee.`)
  return { from, to, amount: formatUnits(units), fee: formatUnits(fee), total: formatUnits(units + fee), signed }
}

export function createTransferPreview(onChange) {
  let generation = 0
  return {
    cancel() { generation++ },
    async update(options) {
      const current = ++generation
      onChange({ state: 'loading' })
      try {
        const quote = await previewTransfer(options)
        if (current === generation) onChange({ state: 'ready', quote })
      } catch (error) {
        if (current === generation) onChange({ state: 'error', error: errorMessage(error) })
      }
    }
  }
}

export async function submitTransfer(chain, prepared, onState) {
  onState({ phase: 'submitting' })
  const pending = await chain.sendTransaction(prepared.signed)
  if (!pending?.hash || !pending.wait || typeof pending.wait.then !== 'function') {
    throw new Error('The node did not return a transaction confirmation handle.')
  }
  onState({ phase: 'pending', hash: pending.hash })
  await pending.wait
  onState({ phase: 'confirmed', hash: pending.hash })
  return pending.hash
}
