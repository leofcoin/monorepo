export { toBigInt, getBigInt, formatUnits, parseUnits } from 'ethers/utils'

export { jsonStringifyBigInt, jsonParseBigInt } from '@vandeurenglenn/proto-array/utils'

export declare type ByteFormats = ['Bytes', 'KB', 'MB', 'GB', 'TB', 'PB', 'EB', 'ZB', 'YB']

export const byteFormats: ByteFormats = ['Bytes', 'KB', 'MB', 'GB', 'TB', 'PB', 'EB', 'ZB', 'YB']

export const formatBytes = (bytes: number, decimals: number = 2) => {
  if (bytes === 0) return '0 Bytes'
  if (decimals < 0) decimals = 0

  const k = 1024
  const i = Math.floor(Math.log(bytes) / Math.log(k))

  return `${parseFloat((bytes / Math.pow(k, i)).toFixed(decimals))} ${byteFormats[i]}`
}

type AccountSelector = {
  readonly selectedAccount: string
  selectAccount(address: string): void | boolean | Promise<void | boolean>
}
const accountSelections = new WeakMap<AccountSelector, Promise<string>>()

/** Serialize authorized selection through the identity's real account check
 * and signer switch. No raw writes to the wallet store are performed here. */
export function selectOwnedAccount(peer: AccountSelector, address: unknown): Promise<string> {
  if (!peer || typeof peer.selectAccount !== 'function' || typeof address !== 'string' || !address.trim() || address.trim() !== address)
    return Promise.reject(new Error('A valid identity account is required'))
  const operation = (accountSelections.get(peer) ?? Promise.resolve()).catch(() => undefined).then(async () => {
    const previous = peer.selectedAccount
    if (typeof previous !== 'string' || !previous) throw new Error('No active identity account')
    try {
      const result = await peer.selectAccount(address)
      if (result === false || peer.selectedAccount !== address) throw new Error('Account selection was not confirmed')
      return address
    } catch (error) {
      // The classical provider changes its active signer before the durable
      // write completes. Restore using the same validated API, if it changed.
      if (peer.selectedAccount !== previous) {
        try {
          const restored = await peer.selectAccount(previous)
          if (restored === false || peer.selectedAccount !== previous) throw new Error('Account restoration was not confirmed')
        } catch (restoreError) {
          throw new Error('Account selection failed; the previous account could not be durably restored. Reopen the wallet before signing.',
            { cause: new AggregateError([error, restoreError]) })
        }
      }
      throw error
    }
  })
  accountSelections.set(peer, operation)
  void operation.finally(() => {
    if (accountSelections.get(peer) === operation) accountSelections.delete(peer)
  }).catch(() => undefined)
  return operation
}
