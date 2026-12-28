import { ml_kem1024 } from '@noble/post-quantum/ml-kem.js'
import { ml_dsa87 } from '@noble/post-quantum/ml-dsa.js'
import { PQ_NETWORK } from '@leofcoin/lib/pq'
import { PQ_CHAIN_ID } from '@leofcoin/launch-chain/pq-defaults'

const encoder = new TextEncoder()
const domain = purpose => encoder.encode('leofcoin:chat:v2:' + PQ_CHAIN_ID + ':' + purpose)
const aes = { name: 'AES-GCM', length: 256 }
const localKey = () => crypto.subtle.generateKey(aes, false, ['encrypt', 'decrypt'])
const ecdsa = { name: 'ECDSA', hash: 'SHA-256' }
// Only these existing certificate/chain profiles have a chat implementation.
// In particular, H3 compact accounts do not carry the v2 account public key.
// A new/unknown network must not inherit classical ECDSA/ECDH.
export const isPqChat = network => network === PQ_NETWORK
export const isSupportedChatNetwork = network =>
  isPqChat(network) || network === 'leofcoin:peach' || network === 'leofcoin:mainnet'

export function assertSupportedChatNetwork(network) {
  if (!isSupportedChatNetwork(network))
    throw new Error('Chat is unavailable for this network: no compatible device certificate and encryption profile.')
}

async function wrap(pair, purpose) {
  try {
    const key = await localKey()
    const iv = crypto.getRandomValues(new Uint8Array(12))
    const sealed = await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: domain(purpose) },
      key, pair.secretKey)
    return { publicKey: pair.publicKey, privateKey: { key, iv, sealed } }
  } finally { pair.secretKey.fill(0) }
}

async function usingSecret({ key, iv, sealed }, purpose, operation) {
  if (!key || key.extractable) throw new Error('Invalid local PQ key')
  const bytes = new Uint8Array(await crypto.subtle.decrypt({
    name: 'AES-GCM', iv, additionalData: domain(purpose)
  }, key, sealed))
  try { return operation(bytes) } finally { bytes.fill(0) }
}

export async function createPqDeviceKeys() {
  return {
    signing: await wrap(ml_dsa87.keygen(), 'signing'),
    encryption: await wrap(ml_kem1024.keygen(), 'encryption'),
    history: await localKey()
  }
}

export async function signChat(network, key, bytes, purpose) {
  assertSupportedChatNetwork(network)
  if (isPqChat(network)) return usingSecret(key, 'signing',
    secret => ml_dsa87.sign(bytes, secret, { context: domain(purpose) }))
  return new Uint8Array(await crypto.subtle.sign(ecdsa, key, bytes))
}

export async function verifyChat(network, publicKey, signature, bytes, purpose) {
  if (!isSupportedChatNetwork(network)) return false
  if (isPqChat(network))
    return ml_dsa87.verify(signature, bytes, publicKey, { context: domain(purpose) })
  const key = await crypto.subtle.importKey('raw', publicKey,
    { name: 'ECDSA', namedCurve: 'P-256' }, false, ['verify'])
  return crypto.subtle.verify(ecdsa, key, signature, bytes)
}

async function messageKey(sharedSecret, cipherText) {
  try {
    const key = await crypto.subtle.importKey('raw', sharedSecret, 'HKDF', false, ['deriveKey'])
    return await crypto.subtle.deriveKey({ name: 'HKDF', hash: 'SHA-512', salt: cipherText,
      info: domain('direct') }, key, aes, false, ['encrypt', 'decrypt'])
  } finally { sharedSecret.fill(0) }
}

export async function encapsulate(publicKey) {
  const { cipherText, sharedSecret } = ml_kem1024.encapsulate(publicKey)
  return { ephemeralPublicKey: cipherText, key: await messageKey(sharedSecret, cipherText) }
}

export async function decapsulate(privateKey, cipherText) {
  const secret = await usingSecret(privateKey, 'encryption', key => ml_kem1024.decapsulate(cipherText, key))
  return messageKey(secret, cipherText)
}
