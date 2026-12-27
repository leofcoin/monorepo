// The chat wire version and topic are never negotiated by remote peers.
export const CHAT_VERSION = 2
export const CHAT_SUITE = 'ML-KEM-1024+ML-DSA-87+HKDF-SHA512+AES-256-GCM:v2'
export const MAX_SPACE_INVITATION_BYTES = 64 * 1024
export const MAX_SPACE_INVITATION_TEXT = 4 * Math.ceil(MAX_SPACE_INVITATION_BYTES / 3) + 4096
export const MAX_SPACE_CONTROL_BYTES = 512 * 1024
export const MAX_CHAT_PACKET_BYTES = 1024 * 1024
// Only the explicitly designated classical testnet retains legacy account proofs.
// Device signatures and message encryption are PQ even there. Mainnet and every
// other network fail closed until a local validated PQ chain context is provided.
export const requiresPqChatAccount = network => network !== 'leofcoin:peach'

export function chatTopic(network, chainId) {
  if (typeof network !== 'string' || !/^[a-z0-9][a-z0-9:-]{0,79}$/.test(network)) throw Error('A valid chat network is required.')
  if (requiresPqChatAccount(network) ? !/^lfc:[0-9a-f]{64}$/.test(chainId ?? '') : chainId !== undefined)
    throw Error('Chat requires its configured local chain context.')
  return `leofcoin:chat:v2:${network}:${chainId ?? ''}`
}
