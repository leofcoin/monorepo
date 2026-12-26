import { secp256k1 } from '@noble/curves/secp256k1.js'
import { hkdf } from '@noble/hashes/hkdf.js'
import { sha256 } from '@noble/hashes/sha2.js'
import { assertLegacyBeaconNetwork, assertLegacyBeaconParticipant } from './legacy-beacon-policy.js'

const encoder = new TextEncoder()
const SCALAR_BYTES = 32

export type BeaconShareEnvelope = {
  ciphertext: Uint8Array
  ephemeralPublicKey: Uint8Array
  nonce: Uint8Array
}

const context = (network: string, epoch: bigint, sender: string, recipient: string) => {
  assertLegacyBeaconNetwork(network)
  assertLegacyBeaconParticipant(sender)
  assertLegacyBeaconParticipant(recipient)
  if (epoch < 0n || !sender || !recipient || sender === recipient) {
    throw new TypeError('invalid beacon share envelope context')
  }
  return encoder.encode(`leofcoin-beacon-share-v1:${network}:${epoch}:${sender}:${recipient}`)
}

const scalarBytes = (share: bigint) => {
  if (share <= 0n || share >= secp256k1.Point.Fn.ORDER) throw new RangeError('invalid beacon secret share')
  const output = new Uint8Array(SCALAR_BYTES)
  let value = share
  for (let index = output.length - 1; index >= 0; index -= 1) {
    output[index] = Number(value & 0xffn)
    value >>= 8n
  }
  return output
}

const bytesScalar = (bytes: Uint8Array) => {
  if (bytes.length !== SCALAR_BYTES) throw new Error('invalid decrypted beacon share length')
  let value = 0n
  for (const byte of bytes) value = (value << 8n) | BigInt(byte)
  if (value <= 0n || value >= secp256k1.Point.Fn.ORDER) throw new Error('invalid decrypted beacon share')
  return value
}

const encryptionKey = (privateKey: Uint8Array, publicKey: Uint8Array, aad: Uint8Array) => {
  if (!secp256k1.utils.isValidSecretKey(privateKey)) throw new Error('invalid beacon encryption private key')
  const sharedSecret = secp256k1.getSharedSecret(privateKey, publicKey, true)
  return hkdf(sha256, sharedSecret, sha256(aad), aad, 32)
}

const importAesKey = (key: Uint8Array, usage: KeyUsage) =>
  globalThis.crypto.subtle.importKey('raw', Uint8Array.from(key), { name: 'AES-GCM' }, false, [usage])

export const createBeaconEncryptionKey = (randomPrivateKey: () => Uint8Array = () => secp256k1.utils.randomSecretKey()) => {
  const privateKey = randomPrivateKey()
  if (!secp256k1.utils.isValidSecretKey(privateKey)) throw new Error('invalid generated beacon encryption key')
  return { privateKey, publicKey: secp256k1.getPublicKey(privateKey, true) }
}

export const encryptBeaconShare = async (
  share: bigint,
  recipientPublicKey: Uint8Array,
  network: string,
  epoch: bigint,
  sender: string,
  recipient: string,
  randomPrivateKey?: () => Uint8Array,
  randomNonce: () => Uint8Array = () => globalThis.crypto.getRandomValues(new Uint8Array(12))
): Promise<BeaconShareEnvelope> => {
  const aad = context(network, epoch, sender, recipient)
  const ephemeral = createBeaconEncryptionKey(randomPrivateKey)
  const nonce = randomNonce()
  if (nonce.length !== 12) throw new Error('beacon share nonce must contain 12 bytes')
  const key = await importAesKey(encryptionKey(ephemeral.privateKey, recipientPublicKey, aad), 'encrypt')
  const ciphertext = await globalThis.crypto.subtle.encrypt(
    { name: 'AES-GCM', iv: Uint8Array.from(nonce), additionalData: aad, tagLength: 128 },
    key,
    scalarBytes(share)
  )
  return { ciphertext: new Uint8Array(ciphertext), ephemeralPublicKey: ephemeral.publicKey, nonce }
}

export const decryptBeaconShare = async (
  envelope: BeaconShareEnvelope,
  recipientPrivateKey: Uint8Array,
  network: string,
  epoch: bigint,
  sender: string,
  recipient: string
): Promise<bigint> => {
  assertLegacyBeaconNetwork(network)
  if (envelope.ephemeralPublicKey.length !== 33 || envelope.nonce.length !== 12 || envelope.ciphertext.length !== 48) {
    throw new Error('invalid beacon share envelope')
  }
  const aad = context(network, epoch, sender, recipient)
  const key = await importAesKey(encryptionKey(recipientPrivateKey, envelope.ephemeralPublicKey, aad), 'decrypt')
  const plaintext = await globalThis.crypto.subtle.decrypt(
    { name: 'AES-GCM', iv: Uint8Array.from(envelope.nonce), additionalData: aad, tagLength: 128 },
    key,
    Uint8Array.from(envelope.ciphertext)
  )
  return bytesScalar(new Uint8Array(plaintext))
}
