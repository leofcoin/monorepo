import { decrypt, encrypt } from '@leofcoin/identity-utils'
import base58 from '@vandeurenglenn/base58'
import MultiWallet from '@leofcoin/multi-wallet'
import * as qrcode from 'qrcode'
import QrScanner from 'qr-scanner'
import { getWalletStore, walletStoreForIdentity } from './wallet-profiles.js'
import type { WalletProfileStore } from './wallet-profiles.js'

export type WalletAccount = [name: string, external: string, internal: string]

export default class IdentityController {
  #walletInput
  #wallet
  #store: WalletProfileStore | undefined

  constructor(network, walletInput?, store?: WalletProfileStore) {
    this.network = network
    this.#walletInput = walletInput
    this.#store = store
  }

  /**
   *
   * @param {string} password
   * @param {Number | Boolean} keepUnlocked
   */
  async unlock(password, keepUnlocked = false) {
    try {
      const decrypted = await decrypt(password, base58.decode(this.#walletInput.identity.multiWIF))
      this.#wallet = new MultiWallet(this.network)
      await this.#wallet.fromMultiWif(decrypted)
      // if (keepUnlocked) {
      //   setTimeout(() => {
      //     this.#wallet = undefined
      //   }, keepUnlocked)
      // } else {

      // }
    } catch (error) {
      this.#wallet = undefined
      throw new Error('Could not unlock the wallet. Check your password.', { cause: error })
    }
  }

  sign(hash) {
    return this.#wallet.sign(hash)
  }

  async signer(address: string) {
    if (!this.#wallet) throw new Error('Unlock your wallet before signing.')
    const accounts = await this.accounts()
    for (const offset of [1, 0]) {
      for (const [index, [, externalAddress, internalAddress]] of accounts.entries()) {
        if (address !== externalAddress && address !== internalAddress) continue
        const account = this.#wallet.account(index + offset)
        const wallet = address === externalAddress ? await account.external(offset) : await account.internal(offset)
        if ((await wallet.address) === address) return { sign: (hash) => wallet.sign(hash.subarray(0, 32)) }
      }
    }
    throw new Error('Selected account does not belong to the unlocked wallet.')
  }

  async addAccount(name: string, locks = globalThis.navigator?.locks): Promise<WalletAccount[]> {
    if (!this.#wallet) throw new Error('Unlock your wallet before adding an account.')
    const label = name.trim()
    if (!label || label.length > 64) throw new Error('Enter an account name of at most 64 characters.')
    if (!locks?.request) throw new Error('Safe account storage locking is unavailable in this browser.')

    return locks.request('leofcoin:wallet-accounts:v1', async () => {
      if (!this.#wallet?.hdnode?.chainCode) throw new Error('This wallet cannot derive additional accounts from its backup.')
      const accounts: WalletAccount[] = await this.accounts()
      if (!Array.isArray(accounts) || accounts.length === 0 || accounts.length >= 0x7fffffff)
        throw new Error('The saved wallet accounts are invalid.')
      for (const offset of [1, 0]) {
        let matches = true
        for (const [index, account] of accounts.entries()) {
          if (!Array.isArray(account) || account.length !== 3) { matches = false; break }
          const derived = this.#wallet.account(index + offset)
          if (await (await derived.external(offset)).address !== account[1] ||
              await (await derived.internal(offset)).address !== account[2]) {
            matches = false
            break
          }
        }
        if (!matches) continue
        const derived = this.#wallet.account(accounts.length + offset)
        const external = await (await derived.external(offset)).address
        const internal = await (await derived.internal(offset)).address
        if (!external || !internal) throw new Error('Could not derive the new account addresses.')
        const updated: WalletAccount[] = [...accounts, [label, external, internal]]
        const store = await walletStoreForIdentity(this.#walletInput, this.#store ?? getWalletStore())
        await store.put('accounts', JSON.stringify(updated))
        return updated
      }
      throw new Error('Saved accounts do not match a supported wallet derivation scheme.')
    })
  }

  async exportQR(password) {
    const exported = await this.export(password)
    return globalThis.navigator
      ? await qrcode.toDataURL(exported)
      : await qrcode.toString(exported, { type: 'terminal' })
  }

  async importQR(image, password) {
    const multiWIF = QrScanner.scanImage(image)
    return this.import(password, multiWIF)
  }

  async export(password) {
    return this.#wallet.export(password)
  }

  async import(password, encrypted) {
    this.#wallet = new MultiWallet(this.network)
    await this.#wallet.import(password, encrypted)
    return this.#wallet
  }

  async accounts() {
    const store = await walletStoreForIdentity(this.#walletInput, this.#store ?? getWalletStore())
    return JSON.parse(await new TextDecoder().decode(await store.get('accounts')))
  }
}
