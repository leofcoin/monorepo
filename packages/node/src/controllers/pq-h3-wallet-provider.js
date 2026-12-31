/** Pure package contract: safe to validate immediately after npm ci, before workspace builds. */
export const H3_PROFILE_FORMAT='leofcoin:pq-h3-research-wallet-profile'
const NETWORK='leofcoin:pq-research-h3',SCHEME='ML-DSA-87:pure:h3-research:v1'
export function assertPqH3WalletPackage(provider){
  if(provider?.PQ_H3_NETWORK!==NETWORK||provider.PQ_H3_SCHEME!==SCHEME||provider.PQ_H3_RECOVERY_FORMAT!=='LFR4'||
    provider.PQ_H3_WALLET_PROFILE_FORMAT!==H3_PROFILE_FORMAT||typeof provider.PqH3Wallet!=='function'||
    typeof provider.PqH3Wallet.prototype.authorizeGatewayPeer!=='function'||typeof provider.PqH3Wallet.prototype.signPreimage!=='function'||typeof provider.PqH3Wallet.prototype.importProfile!=='function')
    throw new Error('Exact built H3 compact-address wallet is required. No legacy fallback.')
  return provider.PqH3Wallet
}
