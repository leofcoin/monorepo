import { decrypt } from '@leofcoin/identity-utils'
import base58 from '@vandeurenglenn/base58'
import { PqWallet, PQ_ADDRESS_PREFIX, PQ_NETWORK, PQ_PUBLIC_KEY_BYTES, PQ_SCHEME } from '@leofcoin/pq-wallet'
import MultiWallet from '@leofcoin/multi-wallet-legacy'
import * as qrcode from 'qrcode'
import QrScanner from 'qr-scanner'

import { normalizeH3Profile } from './pq-h3-wallet-session.js'
import { publicChainId } from '@leofcoin/lib/pq-h3-public-profile'
const H3_NETWORK='leofcoin:pq-research-h3'
const H3_FORMAT='leofcoin:pq-h3-research-wallet-profile'
let H3Wallet
export async function getH3Wallet(){return H3Wallet ??= (await import('@leofcoin/multi-wallet/pq-h3')).PqH3Wallet}
const isH3Wallet = wallet => Boolean(H3Wallet && wallet instanceof H3Wallet)
async function restoreH3(value,password){const profile=normalizeH3Profile(value);if(profile.chainId!==publicChainId)throw new Error('Different H3 chain');const Wallet=await getH3Wallet(),w=new Wallet();try{await w.importProfile(password,profile,publicChainId);return w}catch(e){w.destroy();throw e}}
const PQ_PROFILE_FORMAT = 'leofcoin:pq-wallet-profile'
const PQ_PROFILE_VERSION = 1

type PqWalletProfile = {
  format: string
  version: number
  network: string
  scheme: string
  accountIndex: number
  walletId: string
  address: string
  encryptedBackup: string
}

function parsePqWalletProfile(value: unknown): PqWalletProfile {
  let profile = value
  if (typeof value === 'string') {
    if (value.length > 16000) throw new TypeError('Invalid PQ wallet profile')
    try {
      profile = JSON.parse(value)
    } catch (error) {
      throw new TypeError('Invalid PQ wallet profile', { cause: error })
    }
  }
  if (!profile || typeof profile !== 'object' || Array.isArray(profile))
    throw new TypeError('Invalid PQ wallet profile')

  const record = profile as Record<string, unknown>
  const { accountIndex, walletId, address, encryptedBackup } = record
  if (
    Object.keys(record).sort().join(',') !==
      'accountIndex,address,encryptedBackup,format,network,scheme,version,walletId' ||
    record.format !== PQ_PROFILE_FORMAT ||
    record.version !== PQ_PROFILE_VERSION ||
    record.network !== PQ_NETWORK ||
    record.scheme !== PQ_SCHEME ||
    typeof accountIndex !== 'number' ||
    !Number.isSafeInteger(accountIndex) ||
    accountIndex < 0 ||
    accountIndex > 0xffffffff ||
    typeof walletId !== 'string' ||
    !/^lfc-pq-id-v1-[0-9a-f]{64}$/.test(walletId) ||
    typeof address !== 'string' ||
    address.length !== PQ_ADDRESS_PREFIX.length + PQ_PUBLIC_KEY_BYTES * 2 ||
    !address.startsWith(PQ_ADDRESS_PREFIX) ||
    !/^[0-9a-f]+$/.test(address.slice(PQ_ADDRESS_PREFIX.length)) ||
    typeof encryptedBackup !== 'string' ||
    encryptedBackup.length === 0 ||
    encryptedBackup.length > 8192
  )
    throw new TypeError('Invalid PQ wallet profile')

  return {
    format: PQ_PROFILE_FORMAT,
    version: PQ_PROFILE_VERSION,
    network: PQ_NETWORK,
    scheme: PQ_SCHEME,
    accountIndex,
    walletId,
    address,
    encryptedBackup
  }
}

async function restorePqWallet(profile: PqWalletProfile, password: string) {
  const wallet = new PqWallet(profile.accountIndex)
  try {
    await wallet.import(password, profile.encryptedBackup)
    if (
      wallet.accountIndex !== profile.accountIndex ||
      wallet.id !== profile.walletId ||
      wallet.selectedAccount !== profile.address
    )
      throw new TypeError('Encrypted PQ wallet backup does not match its profile')
    return wallet
  } catch (error) {
    wallet.destroy()
    throw error
  }
}

export type WalletAccount = [name: string, external: string, internal: string]

export default class IdentityController {
  readonly network: string
  #walletInput
  #wallet
  #walletRevision = 0

  constructor(network, walletInput) {
    if (network !== H3_NETWORK && network !== PQ_NETWORK && network !== 'leofcoin:peach' && network !== 'leofcoin:mainnet')
      throw new Error('Unsupported wallet network; use the dedicated wallet for this profile.')
    this.network = network
    this.#walletInput = walletInput
  }

  #replaceWallet(wallet: PqWallet | InstanceType<typeof MultiWallet> | undefined) {
    if ((this.#wallet instanceof PqWallet || isH3Wallet(this.#wallet)) && this.#wallet !== wallet) this.#wallet.destroy()
    this.#wallet = wallet
  }

  #installWallet(wallet: PqWallet | InstanceType<typeof MultiWallet>, revision: number) {
    if (revision !== this.#walletRevision) {
      if (wallet instanceof PqWallet || isH3Wallet(wallet)) wallet.destroy()
      throw new Error('Wallet changed while the operation was in progress.')
    }
    this.#replaceWallet(wallet)
  }

  /**
   *
   * @param {string} password
   * @param {Number | Boolean} keepUnlocked
   */
  async unlock(password: string, keepUnlocked = false) {
    const revision = ++this.#walletRevision
    try {
      if (this.network===H3_NETWORK){
        this.#installWallet(await restoreH3(this.#walletInput?.identity,password),revision);return
      }
      if (this.#walletInput?.identity?.format === PQ_PROFILE_FORMAT) {
        const profile = parsePqWalletProfile(this.#walletInput.identity)
        const wallet = await restorePqWallet(profile, password)
        this.#installWallet(wallet, revision)
        return
      }
      const decrypted = await decrypt(password, base58.decode(this.#walletInput.identity.multiWIF))
      const wallet = new MultiWallet(this.network)
      await wallet.fromMultiWif(decrypted)
      this.#installWallet(wallet, revision)
      // if (keepUnlocked) {
      //   setTimeout(() => {
      //     this.#wallet = undefined
      //   }, keepUnlocked)
      // } else {

      // }
    } catch (error) {
      if (revision !== this.#walletRevision)
        throw new Error('Wallet changed while unlocking. Retry.', { cause: error })
      this.#replaceWallet(undefined)
      throw new Error('Could not unlock the wallet. Check your password.', { cause: error })
    }
  }

  sign(hash) {
    if(isH3Wallet(this.#wallet))throw new Error('H3 requires scoped transaction signing')
    return this.#wallet.sign(hash)
  }

  bindPqNode(chainId: string, address: string) {
    const wallet = this.#wallet
    if(this.network===H3_NETWORK){if(!isH3Wallet(wallet)||wallet.selectedAccount!==address||chainId!==publicChainId)throw new Error('Unlock matching H3 account');wallet.bindChainId(chainId);return wallet}
    if (this.network !== PQ_NETWORK || !(wallet instanceof PqWallet) || wallet.selectedAccount !== address)
      throw new Error('Unlock the matching PQ account before starting the node.')
    wallet.bindChainId(chainId)
    return wallet
  }

  async signer(address: string) {
    if (!this.#wallet) throw new Error('Unlock your wallet before signing.')
    if(isH3Wallet(this.#wallet)){
      const wallet=this.#wallet,revision=this.#walletRevision;if(address!==wallet.selectedAccount)throw new Error('Selected account does not belong to unlocked H3 wallet')
      return {get network(){return wallet.network},get scheme(){return wallet.scheme},get chainId(){return wallet.chainId},get selectedAccount(){return wallet.selectedAccount},get publicKey(){return wallet.publicKey},get locked(){return wallet.locked},signPreimage:async(purpose,bytes,contract?)=>{if(this.#walletRevision!==revision||this.#wallet!==wallet)throw new Error('Wallet changed; review again');return wallet.signPreimage(purpose,bytes,contract)}}
    }
    if (this.#wallet instanceof PqWallet) {
      if (address !== this.#wallet.selectedAccount)
        throw new Error('Selected account does not belong to the unlocked wallet.')
      const wallet = this.#wallet
      const revision = this.#walletRevision
      return { sign: async (hash: Uint8Array) => {
        if (this.#walletRevision !== revision || this.#wallet !== wallet || wallet.selectedAccount !== address)
          throw new Error('Wallet changed; select the account again before signing.')
        return wallet.sign(hash)
      } }
    }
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
        await (globalThis.pqWalletStore ?? globalThis.walletStore).put('accounts', JSON.stringify(updated))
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
    if(isH3Wallet(this.#wallet))return JSON.stringify(await this.#wallet.exportProfile(password))
    if (this.#wallet instanceof PqWallet) {
      return JSON.stringify({
        format: PQ_PROFILE_FORMAT,
        version: PQ_PROFILE_VERSION,
        network: PQ_NETWORK,
        scheme: PQ_SCHEME,
        accountIndex: this.#wallet.accountIndex,
        walletId: this.#wallet.id,
        address: this.#wallet.selectedAccount,
        encryptedBackup: await this.#wallet.export(password)
      })
    }
    return this.#wallet.export(password)
  }

  async import(password, encrypted) {
    if(this.network===H3_NETWORK){const revision=++this.#walletRevision,w=await restoreH3(encrypted,password);this.#installWallet(w,revision);return w}
    if (typeof encrypted === 'string' && encrypted.trimStart().startsWith('{'))
      return this.importProfile(password, encrypted)
    const revision = ++this.#walletRevision
    const wallet = new MultiWallet(this.network)
    await wallet.import(password, encrypted)
    this.#installWallet(wallet, revision)
    return wallet
  }

  async importProfile(password, value) {
    const revision = ++this.#walletRevision
    const profile = parsePqWalletProfile(value)
    const wallet = await restorePqWallet(profile, password)
    this.#installWallet(wallet, revision)
    this.#walletInput = { identity: profile }
    return wallet
  }

  async accounts() {
    return JSON.parse(await new TextDecoder().decode(await (globalThis.pqWalletStore ?? globalThis.walletStore).get('accounts')))
  }
}
