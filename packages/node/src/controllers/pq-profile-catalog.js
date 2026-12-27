// Encrypted PQ profile storage only. Never read old walletStore, MultiWIF,
// Peach OPFS directories, account caches, passkey records or private seeds.
export const PQ_PROFILE_CATALOG_KEY = 'leofcoin:pq:encrypted-wallet-profiles:v1'
export const PQ_PROFILE_CATALOG_LOCK = 'leofcoin:pq:encrypted-wallet-profiles:v1'
const MAX_PROFILES = 20
const MAX_RECORD = 16_000
const MAX_CATALOG = MAX_PROFILES * MAX_RECORD + 1024
const WALLET_ID = /^lfc-pq-id-v1-[0-9a-f]{64}$/
const ADDRESS = /^lfc-pq1:[0-9a-f]{5184}$/
const validWalletId = value => typeof value === 'string' && value.length === 'lfc-pq-id-v1-'.length + 64 && WALLET_ID.test(value)
const validAddress = value => typeof value === 'string' && value.length === 'lfc-pq1:'.length + 5184 && ADDRESS.test(value)
const validBackup = value => typeof value === 'string' && value.length > 0 && value.length <= 8192 && !/[^1-9A-HJ-NP-Za-km-z]/.test(value)
const FIELDS = 'accountIndex,address,encryptedBackup,format,network,scheme,version,walletId'

function profileRecord(profile) {
  // Public structural validation only. PqWallet.importProfile authenticates
  // the encrypted backup against the account, public address and wallet ID
  // on every selection, before it becomes the live signer.
  if (!profile || typeof profile !== 'object' || Array.isArray(profile) || Object.keys(profile).sort().join(',') !== FIELDS ||
    profile.format !== 'leofcoin:pq-wallet-profile' || profile.version !== 1 ||
    profile.network !== 'leofcoin:pq' || profile.scheme !== 'ML-DSA-87:v1' ||
    !Number.isSafeInteger(profile.accountIndex) || profile.accountIndex < 0 || profile.accountIndex > 0xffffffff ||
    !validWalletId(profile.walletId) || !validAddress(profile.address) || !validBackup(profile.encryptedBackup) ||
    JSON.stringify(profile).length > MAX_RECORD) throw new Error('Invalid encrypted PQ wallet profile; no classical or plaintext records accepted')
  return { format: profile.format, version: 1, network: 'leofcoin:pq', scheme: 'ML-DSA-87:v1',
    accountIndex: profile.accountIndex, walletId: profile.walletId, address: profile.address, encryptedBackup: profile.encryptedBackup }
}

export class PqProfileCatalog {
  #storage
  #locks
  constructor({ storage, locks } = {}) {
    if (!storage?.getItem || !storage?.setItem) throw new Error('Browser encrypted profile storage is unavailable')
    this.#storage = storage
    this.#locks = locks
  }
  #read() {
    const encoded = this.#storage.getItem(PQ_PROFILE_CATALOG_KEY)
    if (encoded == null) return { version: 1, profiles: [] }
    if (typeof encoded !== 'string' || encoded.length > MAX_CATALOG) throw new Error('Saved PQ profile catalog is invalid or too large; nothing was cleared')
    let value
    try { value = JSON.parse(encoded) } catch { throw new Error('Saved PQ profile catalog is malformed; nothing was cleared') }
    if (value?.version !== 1 || !Array.isArray(value.profiles) || value.profiles.length > MAX_PROFILES ||
        Object.keys(value).sort().join(',') !== 'profiles,version') throw new Error('Saved PQ profile catalog is invalid; nothing was cleared')
    const records = value.profiles.map(profileRecord)
    if (new Set(records.map(record => record.walletId)).size !== records.length) throw new Error('Duplicate PQ wallet profile; nothing was cleared')
    return { version: 1, profiles: records }
  }
  list() { return this.#read().profiles.map(({ walletId, address, accountIndex }) => ({ walletId, address, accountIndex })) }
  load(walletId) {
    if (!validWalletId(walletId)) throw new Error('Select a saved PQ wallet profile')
    const profile = this.#read().profiles.find(record => record.walletId === walletId)
    if (!profile) throw new Error('The saved PQ wallet profile was not found')
    return profile
  }
  async save(profile, activeWallet) {
    const record = profileRecord(profile)
    // The UI can only save the current unlocked and v8-validated wallet,
    // never an arbitrary imported JSON file or a different account.
    if (!activeWallet || !['unbound', 'bound', 'running'].includes(activeWallet.state) ||
        activeWallet.walletId !== record.walletId || activeWallet.accountIndex !== record.accountIndex ||
        activeWallet.address !== record.address) throw new Error('Only the currently verified PQ wallet profile can be saved')
    if (!this.#locks?.request) throw new Error('Web Locks are required to save PQ profiles safely. Download the encrypted profile instead.')
    return this.#locks.request(PQ_PROFILE_CATALOG_LOCK, { mode: 'exclusive' }, lock => {
      if (!lock) throw new Error('The exclusive PQ profile lock was not granted; nothing was saved')
      const current = this.#read()
      const prior = current.profiles.find(item => item.walletId === record.walletId)
      if (prior) {
        if (JSON.stringify(prior) !== JSON.stringify(record)) throw new Error('This wallet already has a saved backup. The original was preserved; download the new encrypted profile separately.')
        return false
      }
      if (current.profiles.length >= MAX_PROFILES) throw new Error('Saved PQ profile limit reached; download this encrypted profile instead.')
      current.profiles.push(record)
      const encoded = JSON.stringify(current)
      if (encoded.length > MAX_CATALOG) throw new Error('Saved PQ profile catalog is too large')
      this.#storage.setItem(PQ_PROFILE_CATALOG_KEY, encoded)
      return true
    })
  }
}
