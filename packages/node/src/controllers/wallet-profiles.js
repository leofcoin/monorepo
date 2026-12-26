const KEY = 'wallet-profiles-v1'
const LEGACY = 'legacy'
const fields = ['identity', 'accounts', 'selectedAccount', 'selectedAccountIndex', 'selected-account', 'version', 'passkey-unlock-v1']
const decoder = new TextDecoder('utf-8', { fatal: true })
const encoder = new TextEncoder()
let active

const text = value => typeof value === 'string' ? value : decoder.decode(value)
async function catalog(store) {
  if (!await store.has(KEY)) return { version: 1, selected: LEGACY, wallets: [] }
  const value = JSON.parse(text(await store.get(KEY)))
  if (value?.version !== 1 || !Array.isArray(value.wallets) ||
      value.wallets.some(wallet => !wallet || typeof wallet.id !== 'string' || typeof wallet.name !== 'string' ||
        !wallet.values || typeof wallet.values.identity !== 'string' || typeof wallet.values.accounts !== 'string') ||
      new Set(value.wallets.map(wallet => wallet.id)).size !== value.wallets.length ||
      !value.wallets.some(wallet => wallet.id === value.selected))
    throw new Error('Saved wallet profiles are invalid. Preserve your backups and browser storage.')
  return value
}
function exclusive(action) {
  if (!globalThis.navigator?.locks?.request) throw new Error('Safe wallet storage locking is unavailable in this browser.')
  return navigator.locks.request('leofcoin:wallet-profiles:v1', action)
}
export async function listWalletProfiles(store = globalThis.walletStore) {
  const value = await catalog(store)
  if (!value.wallets.length && await store.has('identity'))
    return { selected: LEGACY, wallets: [{ id: LEGACY, name: 'Wallet 1' }] }
  return { selected: value.selected, wallets: value.wallets.map(({ id, name }) => ({ id, name })) }
}
export async function walletProfileStore(id, store = globalThis.walletStore) {
  const value = await catalog(store)
  if (!value.wallets.length && id === LEGACY) return store
  if (!value.wallets.some(wallet => wallet.id === id)) throw new Error('The selected wallet is no longer available.')
  const read = async () => {
    const wallet = (await catalog(store)).wallets.find(wallet => wallet.id === id)
    if (!wallet) throw new Error('The selected wallet is no longer available.')
    return wallet.values
  }
  const update = action => exclusive(async () => {
    const value = await catalog(store)
    const wallet = value.wallets.find(wallet => wallet.id === id)
    if (!wallet) throw new Error('The selected wallet is no longer available.')
    action(wallet.values)
    await store.put(KEY, JSON.stringify(value))
  })
  return {
    has: async key => Object.hasOwn(await read(), key),
    get: async key => {
      const values = await read()
      if (!Object.hasOwn(values, key)) throw new Error(`Saved wallet field is missing: ${key}`)
      return encoder.encode(values[key])
    },
    put: (key, value) => update(values => { values[key] = text(value) }),
    delete: key => update(values => { delete values[key] })
  }
}
export function getWalletStore() {
  const store = active && active.base === globalThis.walletStore ? active.store : globalThis.walletStore
  if (!store) throw new Error('Load your wallet before accessing wallet storage.')
  return store
}
export async function walletStoreForIdentity(wallet, store = getWalletStore()) {
  const value = await catalog(store)
  if (!value.wallets.length) return store
  const profile = value.wallets.find(profile => JSON.parse(profile.values.identity).walletId === wallet?.identity?.walletId)
  if (!profile) throw new Error('The unlocked wallet is no longer available in this store.')
  return walletProfileStore(profile.id, store)
}
export async function selectWalletProfile(id, base = globalThis.walletStore) {
  const store = await walletProfileStore(id, base)
  await exclusive(async () => {
    const value = await catalog(base)
    if (value.wallets.length) {
      if (!value.wallets.some(wallet => wallet.id === id)) throw new Error('The selected wallet is no longer available.')
      value.selected = id
      await base.put(KEY, JSON.stringify(value))
    }
  })
  active = { id, base, store }
}
export function activeWalletProfile() {
  return active && active.base === globalThis.walletStore ? active.id : undefined
}
export async function addWalletProfile(wallet, name, store = globalThis.walletStore) {
  const label = name.trim()
  if (!label || label.length > 64) throw new Error('Enter a wallet name of at most 64 characters.')
  if (!wallet?.identity?.multiWIF || !wallet.identity.walletId || !wallet.accounts?.length)
    throw new Error('The imported wallet is incomplete.')
  if (!globalThis.navigator?.locks?.request) throw new Error('Safe wallet storage locking is unavailable in this browser.')
  const save = async () => {
    const value = await catalog(store)
    if (!value.wallets.length && await store.has('identity')) {
      const values = {}
      for (const key of fields) if (await store.has(key)) values[key] = text(await store.get(key))
      value.wallets.push({ id: LEGACY, name: 'Wallet 1', values })
    }
    if (value.wallets.some(profile =>
      JSON.parse(profile.values.identity).walletId === wallet.identity.walletId ||
      JSON.parse(profile.values.accounts)[0][1] === wallet.accounts[0][1]))
      throw new Error('This wallet is already saved. Select it from the wallet list.')
    const id = crypto.randomUUID()
    value.wallets.push({ id, name: label, values: {
      identity: JSON.stringify(wallet.identity), accounts: JSON.stringify(wallet.accounts),
      selectedAccount: wallet.accounts[0][1], selectedAccountIndex: '0'
    } })
    if (value.wallets.length === 1) value.selected = id
    await store.put(KEY, JSON.stringify(value))
    return id
  }
  return navigator.locks.request('leofcoin:wallet-accounts:v1', () =>
    navigator.locks.request('leofcoin:wallet-passkey', () => exclusive(save)))
}
