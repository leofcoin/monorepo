export interface WalletProfileStore {
  has(key: string): Promise<boolean>
  get(key: string): Promise<Uint8Array>
  put(key: string, value: string | Uint8Array): Promise<void | boolean>
  delete(key: string): Promise<void | boolean>
}
export interface WalletProfile {
  id: string
  name: string
}
export interface SavedWallet {
  identity: { walletId: string; multiWIF: string; mnemonic?: string }
  accounts: Array<[string, string, string]>
}
export function listWalletProfiles(store?: WalletProfileStore): Promise<{ selected: string; wallets: WalletProfile[] }>
export function walletProfileStore(id: string, store?: WalletProfileStore): Promise<WalletProfileStore>
export function getWalletStore(): WalletProfileStore
export function walletStoreForIdentity(wallet: { identity?: { walletId?: string } }, store?: WalletProfileStore): Promise<WalletProfileStore>
export function selectWalletProfile(id: string, base?: WalletProfileStore): Promise<void>
export function activeWalletProfile(): string | undefined
export function addWalletProfile(wallet: SavedWallet, name: string, store?: WalletProfileStore): Promise<string>
