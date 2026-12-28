import { createPqDeviceKeys, isPqChat, isSupportedChatNetwork, assertSupportedChatNetwork, signChat, verifyChat, encapsulate, decapsulate } from './chat-crypto.js'
import { verifyPqDigest } from '@leofcoin/lib/pq'
import { PQ_CHAIN_ID } from '@leofcoin/launch-chain/pq-defaults'
import MultiWallet from '@leofcoin/multi-wallet-legacy'
import { encodeWire, decodeWire } from '@leofcoin/binary'

const encoder = new TextEncoder()
const decoder = new TextDecoder()
const ECDH = { name: 'ECDH', namedCurve: 'P-256' }
const ECDSA = { name: 'ECDSA', namedCurve: 'P-256' }

function encodeBase64(value) {
  let binary = ''
  for (const byte of value) binary += String.fromCharCode(byte)
  return btoa(binary)
}

function decodeBase64(value) {
  const binary = atob(value)
  return Uint8Array.from(binary, (character) => character.charCodeAt(0))
}

function canonical(value) {
  // Approval is detached metadata. It has its own signature and may be
  // attached locally after an envelope has been sealed.
  if (value?.version === 2 && isPqChat(value.network) && value.approval && value.encryptionKey) {
    const { approval, ...certificate } = value
    return canonical(certificate)
  }
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`
  if (value && typeof value === 'object') {
    return `{${Object.keys(value)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonical(value[key])}`)
      .join(',')}}`
  }
  return JSON.stringify(value)
}

async function digest(value) {
  return new Uint8Array(await crypto.subtle.digest('SHA-256', encoder.encode(canonical(value))))
}

function certificatePayload(certificate) {
  const { signature, approval, ...payload } = certificate
  return payload
}

function envelopePayload(envelope) {
  const { signature, ...payload } = envelope
  return payload
}

export async function createDeviceKeys(network) {
  assertSupportedChatNetwork(network)
  if (isPqChat(network)) return createPqDeviceKeys()
  const [encryption, signing] = await Promise.all([
    crypto.subtle.generateKey(ECDH, false, ['deriveKey']),
    crypto.subtle.generateKey(ECDSA, false, ['sign', 'verify'])
  ])
  return {
    encryption: {
      privateKey: encryption.privateKey,
      publicKey: new Uint8Array(await crypto.subtle.exportKey('raw', encryption.publicKey))
    },
    signing: {
      privateKey: signing.privateKey,
      publicKey: new Uint8Array(await crypto.subtle.exportKey('raw', signing.publicKey))
    }
  }
}

export async function createDeviceCertificate({ account, network, deviceId, peerId, keys, signWithAccount }) {
  if (!account || !network || !deviceId || !keys?.encryption?.publicKey || !keys?.signing?.publicKey)
    throw new Error('Account, network, device ID and device keys are required.')
  if (peerId !== undefined && (typeof peerId !== 'string' || !peerId.trim()))
    throw new Error('Peer ID must be a non-empty string.')
  assertSupportedChatNetwork(network)
  if (typeof signWithAccount !== 'function') throw new Error('An unlocked account signer is required.')
  const payload = {
    version: isPqChat(network) ? 2 : 1,
    account,
    network,
    deviceId,
    ...(peerId ? { peerId: peerId.trim() } : {}),
    encryptionKey: encodeBase64(keys.encryption.publicKey),
    signingKey: encodeBase64(keys.signing.publicKey)
  }
  const signature = await signWithAccount(await certificateDigest(payload))
  if (isPqChat(network) && !await verifyDeviceCertificate({ ...payload, signature: encodeBase64(signature) }, network))
    throw new Error('Invalid PQ account signature or device key.')
  return { ...payload, signature: encodeBase64(signature) }
}

const certificateDigest = payload => digest(isPqChat(payload.network)
  ? ['leofcoin:chat:certificate:v2', PQ_CHAIN_ID, payload] : payload)

export async function verifyDeviceCertificate(certificate, network) {
  if (!isSupportedChatNetwork(network)) return false
  if (
    certificate?.version !== (isPqChat(network) ? 2 : 1) ||
    certificate.network !== network ||
    typeof certificate.account !== 'string' ||
    typeof certificate.deviceId !== 'string' ||
    (certificate.peerId !== undefined && typeof certificate.peerId !== 'string') ||
    typeof certificate.encryptionKey !== 'string' ||
    typeof certificate.signingKey !== 'string' ||
    typeof certificate.signature !== 'string'
  )
    return false

  try {
    if (isPqChat(network)) return decodeBase64(certificate.signingKey).length === 2592 &&
      decodeBase64(certificate.encryptionKey).length === 1568 &&
      verifyPqDigest(certificate.account, decodeBase64(certificate.signature),
        await certificateDigest(certificatePayload(certificate)), PQ_CHAIN_ID)
    const verifier = new MultiWallet(network)
    await verifier.fromAddress(certificate.account, null, network)
    return await verifier.verify(decodeBase64(certificate.signature), await digest(certificatePayload(certificate)))
  } catch {
    return false
  }
}

export async function approveDevice({ existingCertificate, existingSigningKey, newCertificate }) {
  if (!existingCertificate || !existingSigningKey || !newCertificate)
    throw new Error('Existing device keys and the new device certificate are required.')
  if (
    existingCertificate.account !== newCertificate.account ||
    existingCertificate.network !== newCertificate.network ||
    newCertificate.version !== (isPqChat(newCertificate.network) ? 2 : 1)
  )
    throw new Error('Devices must belong to the same account and network.')
  const payload = {
    version: 1,
    account: newCertificate.account,
    network: newCertificate.network,
    approvedDeviceId: newCertificate.deviceId,
    approvedEncryptionKey: newCertificate.encryptionKey,
    approvedSigningKey: newCertificate.signingKey,
    approverDeviceId: existingCertificate.deviceId,
    approverSigningKey: existingCertificate.signingKey
  }
  const signature = await signChat(existingCertificate.network, existingSigningKey, encoder.encode(canonical(payload)), 'approval')
  return { ...payload, signature: encodeBase64(new Uint8Array(signature)) }
}

export async function verifyDeviceApproval(approval, existingCertificate, newCertificate) {
  if (
    !approval ||
    !existingCertificate ||
    !newCertificate ||
    approval.account !== newCertificate.account ||
    approval.network !== newCertificate.network ||
    approval.approvedDeviceId !== newCertificate.deviceId ||
    approval.approvedEncryptionKey !== newCertificate.encryptionKey ||
    approval.approvedSigningKey !== newCertificate.signingKey ||
    approval.approverDeviceId !== existingCertificate.deviceId ||
    approval.approverSigningKey !== existingCertificate.signingKey
  )
    return false

  if (!isSupportedChatNetwork(existingCertificate.network) || existingCertificate.network !== newCertificate.network) return false
  const { signature, ...payload } = approval
  try {
    return await verifyChat(existingCertificate.network, decodeBase64(existingCertificate.signingKey),
      decodeBase64(signature), encoder.encode(canonical(payload)), 'approval')
  } catch {
    return false
  }
}

export async function isTrustedChatDevice(certificate, trustedCertificates, network) {
  if (!(await verifyDeviceCertificate(certificate, network))) return false
  for (const trusted of trustedCertificates || []) {
    if (
      trusted.account === certificate.account &&
      trusted.network === certificate.network &&
      trusted.deviceId === certificate.deviceId &&
      trusted.signingKey === certificate.signingKey &&
      trusted.encryptionKey === certificate.encryptionKey
    )
      return true
    if (
      trusted.account === certificate.account &&
      trusted.network === certificate.network &&
      (await verifyDeviceApproval(certificate.approval, trusted, certificate))
    )
      return true
  }
  return false
}

async function verifyEnvelopeSignature(envelope, certificate, network, purpose) {
  if (!(await verifyDeviceCertificate(certificate, network))) return false
  try {
    return await verifyChat(certificate.network, decodeBase64(certificate.signingKey),
      decodeBase64(envelope.signature), encoder.encode(canonical(envelopePayload(envelope))), purpose)
  } catch {
    return false
  }
}

export async function verifyDirectEnvelope(envelope, network) {
  if (
    envelope?.version !== 1 ||
    typeof envelope.id !== 'string' ||
    !Number.isFinite(envelope.timestamp) ||
    envelope.senderCertificate?.account !== envelope.senderAccount ||
    envelope.senderCertificate?.deviceId !== envelope.senderDeviceId ||
    envelope.recipientCertificate?.account !== envelope.recipientAccount ||
    envelope.recipientCertificate?.deviceId !== envelope.recipientDeviceId ||
    envelope.senderCertificate?.network !== network ||
    envelope.recipientCertificate?.network !== network ||
    typeof envelope.ciphertext !== 'string' ||
    typeof envelope.signature !== 'string'
  )
    return false
  return (
    (await verifyEnvelopeSignature(envelope, envelope.senderCertificate, network, 'direct')) &&
    (await verifyDeviceCertificate(envelope.recipientCertificate, network))
  )
}

export async function verifySpaceEnvelope(envelope, network) {
  if (
    envelope?.version !== 1 ||
    typeof envelope.id !== 'string' ||
    !Number.isFinite(envelope.timestamp) ||
    typeof envelope.spaceId !== 'string' ||
    !envelope.spaceId ||
    envelope.senderCertificate?.account !== envelope.senderAccount ||
    envelope.senderCertificate?.deviceId !== envelope.senderDeviceId ||
    envelope.senderCertificate?.network !== network ||
    typeof envelope.ciphertext !== 'string' ||
    typeof envelope.signature !== 'string'
  )
    return false
  return verifyEnvelopeSignature(envelope, envelope.senderCertificate, network, 'space')
}

async function deriveMessageKey(privateKey, publicKeyBytes) {
  const publicKey = await crypto.subtle.importKey('raw', publicKeyBytes, ECDH, false, [])
  return crypto.subtle.deriveKey(
    { name: 'ECDH', public: publicKey },
    privateKey,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt']
  )
}

async function classicalMessageKey(recipientEncryptionKey) {
  const ephemeral = await crypto.subtle.generateKey(ECDH, true, ['deriveKey'])
  const ephemeralPublicKey = new Uint8Array(await crypto.subtle.exportKey('raw', ephemeral.publicKey))
  return { ephemeralPublicKey, key: await deriveMessageKey(ephemeral.privateKey, recipientEncryptionKey) }
}

export async function sealDirectMessage({
  id,
  text,
  sender,
  senderCertificate,
  senderSigningKey,
  recipient,
  recipientCertificate,
  recipientEncryptionKey,
  control
}) {
  assertSupportedChatNetwork(recipient?.network)
  const message = String(text ?? '').trim()
  const body = control === undefined ? encoder.encode(message) : encodeWire('space-control', control, { maxBytes: 12000 })
  if (control === undefined && !message) throw new Error('Enter a message.')
  if (control === undefined && message.length > 4000) throw new Error('Messages must be 4,000 characters or fewer.')
  if (control !== undefined && (!control || control.protocol !== 'lfc-spaces:1' || body.byteLength > 12000))
    throw new Error('Space control payload is invalid or too large.')
  if (!id || !sender?.account || !sender?.deviceId || !recipient?.account || !recipient?.deviceId)
    throw new Error('Message and device identities are required.')
  if (
    senderCertificate?.account !== sender.account ||
    senderCertificate?.deviceId !== sender.deviceId ||
    !senderSigningKey ||
    senderCertificate.network !== recipient.network ||
    recipientCertificate?.account !== recipient.account ||
    recipientCertificate?.deviceId !== recipient.deviceId ||
    recipientCertificate?.network !== recipient.network ||
    !(recipientEncryptionKey instanceof Uint8Array) ||
    recipientEncryptionKey.length !== (isPqChat(recipient.network) ? 1568 : 65) ||
    recipientCertificate.encryptionKey !== encodeBase64(recipientEncryptionKey)
  )
    throw new Error('A matching sender certificate, signing key and recipient key are required.')

  const { key, ephemeralPublicKey } = isPqChat(recipient.network)
    ? await encapsulate(recipientEncryptionKey) : await classicalMessageKey(recipientEncryptionKey)
  const iv = crypto.getRandomValues(new Uint8Array(12))
  const payload = {
    version: 1,
    ...(control === undefined ? {} : { contentType: 'lfc-spaces:1' }),
    id,
    timestamp: Date.now(),
    senderAccount: sender.account,
    senderDeviceId: sender.deviceId,
    recipientAccount: recipient.account,
    recipientDeviceId: recipient.deviceId,
    senderCertificate,
    recipientCertificate,
    ephemeralPublicKey: encodeBase64(ephemeralPublicKey),
    iv: encodeBase64(iv)
  }
  const additionalData = encoder.encode(canonical(payload))
  const ciphertext = new Uint8Array(
    await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData }, key, body)
  )
  const unsignedEnvelope = { ...payload, ciphertext: encodeBase64(ciphertext) }
  const signature = await signChat(senderCertificate.network, senderSigningKey, encoder.encode(canonical(unsignedEnvelope)), 'direct')
  return { ...unsignedEnvelope, signature: encodeBase64(new Uint8Array(signature)) }
}

export async function openDirectMessage({
  envelope,
  recipientAccount,
  recipientDeviceId,
  recipientPrivateKey,
  network,
  trustedCertificates
}) {
  if (
    envelope?.version !== 1 ||
    envelope.recipientAccount !== recipientAccount ||
    envelope.recipientDeviceId !== recipientDeviceId ||
    envelope.recipientCertificate?.account !== recipientAccount ||
    envelope.recipientCertificate?.deviceId !== recipientDeviceId ||
    envelope.recipientCertificate?.network !== network
  )
    throw new Error('This message is not addressed to this device.')
  if (!(await verifyDeviceCertificate(envelope.recipientCertificate, network)))
    throw new Error('The recipient device certificate is invalid.')
  if (!(await isTrustedChatDevice(envelope.senderCertificate, trustedCertificates, network)))
    throw new Error('The sender device is not approved for this account.')
  if (
    envelope.senderCertificate?.account !== envelope.senderAccount ||
    envelope.senderCertificate?.deviceId !== envelope.senderDeviceId ||
    envelope.senderCertificate?.network !== network
  )
    throw new Error('The sender device certificate does not match the message.')

  if (!(await verifyDirectEnvelope(envelope, network))) throw new Error('Message signature is invalid.')
  const payload = envelopePayload(envelope)
  const derive = isPqChat(network) ? decapsulate : deriveMessageKey
  const key = await derive(recipientPrivateKey, decodeBase64(envelope.ephemeralPublicKey))
  const authenticatedPayload = { ...payload }
  delete authenticatedPayload.ciphertext
  const plaintext = await crypto.subtle.decrypt(
    {
      name: 'AES-GCM',
      iv: decodeBase64(envelope.iv),
      additionalData: encoder.encode(canonical(authenticatedPayload))
    },
    key,
    decodeBase64(envelope.ciphertext)
  )
  if (envelope.contentType === 'lfc-spaces:1' && plaintext.byteLength > 12000)
    throw new Error('Space control payload is too large.')
  return {
    id: envelope.id,
    timestamp: envelope.timestamp,
    sender: { address: envelope.senderAccount, deviceId: envelope.senderDeviceId },
    recipient: { address: envelope.recipientAccount, deviceId: envelope.recipientDeviceId },
    ...(envelope.contentType === 'lfc-spaces:1'
      ? { text: '', control: decodeWire('space-control', new Uint8Array(plaintext), { maxBytes: 12000 }) }
      : envelope.contentType === undefined
        ? { text: decoder.decode(plaintext) }
        : (() => { throw new Error('Unsupported encrypted message content type.') })())
  }
}

export async function createDeliveryReceipt({ messageId, recipientCertificate, signingKey }) {
  if (!messageId || !recipientCertificate?.account || !recipientCertificate?.deviceId || !signingKey)
    throw new Error('A message ID and recipient device signing key are required.')
  const payload = {
    version: 1,
    messageId,
    recipientAccount: recipientCertificate.account,
    recipientDeviceId: recipientCertificate.deviceId,
    network: recipientCertificate.network,
    timestamp: Date.now()
  }
  const signature = await signChat(recipientCertificate.network, signingKey, encoder.encode(canonical(payload)), 'receipt')
  return { ...payload, signature: encodeBase64(new Uint8Array(signature)) }
}

export async function verifyDeliveryReceipt(receipt, envelope) {
  if (
    receipt?.version !== 1 ||
    receipt.messageId !== envelope?.id ||
    receipt.recipientAccount !== envelope?.recipientAccount ||
    receipt.recipientDeviceId !== envelope?.recipientDeviceId ||
    (receipt.network !== undefined && receipt.network !== envelope?.recipientCertificate?.network) ||
    envelope.recipientCertificate?.account !== receipt.recipientAccount ||
    envelope.recipientCertificate?.deviceId !== receipt.recipientDeviceId ||
    typeof receipt.signature !== 'string'
  )
    return false
  if (!(await verifyDeviceCertificate(envelope.recipientCertificate, envelope.recipientCertificate.network)))
    return false
  const { signature, ...payload } = receipt
  try {
    return await verifyChat(envelope.recipientCertificate.network, decodeBase64(envelope.recipientCertificate.signingKey),
      decodeBase64(signature), encoder.encode(canonical(payload)), 'receipt')
  } catch {
    return false
  }
}

export async function createInboxRequest({ certificate, signingKey }) {
  if (!certificate?.account || !certificate?.deviceId || !certificate?.network || !signingKey)
    throw new Error('A device certificate and signing key are required for an inbox request.')
  const payload = {
    version: 1,
    network: certificate.network,
    account: certificate.account,
    deviceId: certificate.deviceId,
    certificate,
    timestamp: Date.now()
  }
  const signature = await signChat(certificate.network, signingKey, encoder.encode(canonical(payload)), 'inbox')
  return { ...payload, signature: encodeBase64(new Uint8Array(signature)) }
}

export async function verifyChatInboxRequest(request, network) {
  if (
    request?.version !== 1 ||
    request.network !== network ||
    request.account !== request.certificate?.account ||
    request.deviceId !== request.certificate?.deviceId ||
    request.certificate?.network !== network ||
    typeof request.signature !== 'string' ||
    !Number.isFinite(request.timestamp) ||
    Math.abs(Date.now() - request.timestamp) > 10 * 60 * 1000 ||
    !(await verifyDeviceCertificate(request.certificate, network))
  )
    return false
  const { signature, ...payload } = request
  try {
    return await verifyChat(request.certificate.network, decodeBase64(request.certificate.signingKey),
      decodeBase64(signature), encoder.encode(canonical(payload)), 'inbox')
  } catch {
    return false
  }
}

export function createSpaceKey() {
  return crypto.getRandomValues(new Uint8Array(32))
}

async function importSpaceKey(spaceKey, usage) {
  if (spaceKey instanceof Uint8Array && spaceKey.length === 32)
    return crypto.subtle.importKey('raw', spaceKey, { name: 'AES-GCM' }, false, [usage])
  if (
    typeof CryptoKey !== 'undefined' &&
    spaceKey instanceof CryptoKey &&
    spaceKey.algorithm.name === 'AES-GCM' &&
    spaceKey.algorithm.length === 256 &&
    spaceKey.usages.includes(usage)
  )
    return spaceKey
  throw new Error('A valid 32-byte Space key is required.')
}

export async function sealSpaceMessage({ id, spaceId, text, sender, certificate, signingKey, spaceKey, spaceEpoch, channelId }) {
  assertSupportedChatNetwork(certificate?.network)
  const message = String(text ?? '').trim()
  if (!message) throw new Error('Enter a message.')
  if (message.length > 4000) throw new Error('Messages must be 4,000 characters or fewer.')
  if (
    !id ||
    !spaceId ||
    sender?.account !== certificate?.account ||
    sender?.deviceId !== certificate?.deviceId ||
    !signingKey ||
    !spaceKey
  )
    throw new Error('A valid Space, sender device and Space key are required.')

  const iv = crypto.getRandomValues(new Uint8Array(12))
  const key = await importSpaceKey(spaceKey, 'encrypt')
  const payload = {
    version: 1,
    id,
    spaceId,
    ...(spaceEpoch === undefined ? {} : { spaceEpoch }),
    ...(channelId === undefined ? {} : { channelId }),
    timestamp: Date.now(),
    senderAccount: sender.account,
    senderDeviceId: sender.deviceId,
    senderCertificate: certificate,
    iv: encodeBase64(iv)
  }
  const ciphertext = new Uint8Array(
    await crypto.subtle.encrypt(
      { name: 'AES-GCM', iv, additionalData: encoder.encode(canonical(payload)) },
      key,
      encoder.encode(message)
    )
  )
  const unsignedEnvelope = { ...payload, ciphertext: encodeBase64(ciphertext) }
  const signature = await signChat(certificate.network, signingKey, encoder.encode(canonical(unsignedEnvelope)), 'space')
  return { ...unsignedEnvelope, signature: encodeBase64(new Uint8Array(signature)) }
}

export async function openSpaceMessage({ envelope, spaceId, spaceKey, network, trustedCertificates }) {
  if (envelope?.version !== 1 || envelope.spaceId !== spaceId)
    throw new Error('This message belongs to a different Space.')
  const key = await importSpaceKey(spaceKey, 'decrypt')
  if (!(await isTrustedChatDevice(envelope.senderCertificate, trustedCertificates, network)))
    throw new Error('The sender device is not approved for this account.')
  if (
    envelope.senderCertificate?.account !== envelope.senderAccount ||
    envelope.senderCertificate?.deviceId !== envelope.senderDeviceId ||
    envelope.senderCertificate?.network !== network
  )
    throw new Error('The sender device certificate does not match the message.')

  const unsignedEnvelope = envelopePayload(envelope)
  const valid = await verifyChat(envelope.senderCertificate.network, decodeBase64(envelope.senderCertificate.signingKey),
      decodeBase64(envelope.signature), encoder.encode(canonical(unsignedEnvelope)), 'space')
  if (!valid) throw new Error('Message signature is invalid.')

  const authenticatedPayload = { ...unsignedEnvelope }
  delete authenticatedPayload.ciphertext
  const plaintext = await crypto.subtle.decrypt(
    {
      name: 'AES-GCM',
      iv: decodeBase64(envelope.iv),
      additionalData: encoder.encode(canonical(authenticatedPayload))
    },
    key,
    decodeBase64(envelope.ciphertext)
  )
  return {
    id: envelope.id,
    timestamp: envelope.timestamp,
    spaceId: envelope.spaceId,
    sender: { address: envelope.senderAccount, deviceId: envelope.senderDeviceId },
    text: decoder.decode(plaintext)
  }
}
