export function assertPqWalletSelection(wallet) {
  if (!['leofcoin:pq-wallet-profile','leofcoin:pq-h3-research-wallet-profile'].includes(wallet?.identity?.format)) return
  const address = wallet.identity.address
  if (typeof address !== 'string' || !Array.isArray(wallet.accounts) || wallet.accounts.length !== 1 ||
    !Array.isArray(wallet.accounts[0]) || wallet.accounts[0].length !== 3 ||
    wallet.accounts[0][1] !== address || wallet.accounts[0][2] !== address ||
    wallet.selectedAccount !== address || wallet.selectedAccountIndex !== 0)
    throw new Error('Saved PQ account selection does not match the wallet profile')
}

export function assertClassicalWalletStartup(wallet) {
  if (['leofcoin:pq-wallet-profile','leofcoin:pq-h3-research-wallet-profile'].includes(wallet?.identity?.format) ||
    (typeof wallet?.selectedAccount === 'string' && wallet.selectedAccount.startsWith('lfc-pq')))
    throw new Error('Switch to PQ testnet: a reviewed genesis and an isolated, chain-scoped runtime are required.')
}

// account/public is Peernet's existing-identity marker. Write it last, after
// the encrypted wallet and selected account are durable, to avoid generating
// a different identity when the browser node starts for the first time.
export async function bindWalletToNode(wallet, walletStore, accountStore) {
  if (
    !wallet?.identity?.walletId ||
    !wallet.identity.multiWIF ||
    !wallet.accounts?.length ||
    !wallet.accounts.some(
      ([, external, internal]) => wallet.selectedAccount === external || wallet.selectedAccount === internal
    )
  ) {
    throw new Error('Wallet identity or selected account is incomplete')
  }
  await walletStore.put('identity', JSON.stringify(wallet.identity))
  await walletStore.put('accounts', JSON.stringify(wallet.accounts))
  await walletStore.put('version', '1')
  await walletStore.put('selected-account', wallet.selectedAccount)
  await accountStore.put('public', JSON.stringify({ walletId: wallet.identity.walletId }))
}
