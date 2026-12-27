import MultiWallet from '@leofcoin/multi-wallet'
import { encodeWire, decodeWire } from '@leofcoin/binary'
import { verifyPqDigest, pqPublicKey, PQ_SIGNATURE_BYTES } from '@leofcoin/lib/pq'
import { assertChainId } from '@leofcoin/lib/chain-identity'
import { ml_kem1024 } from '@noble/post-quantum/ml-kem.js'
import { ml_dsa87 } from '@noble/post-quantum/ml-dsa.js'

const encoder = new TextEncoder()
const decoder = new TextDecoder()
import { CHAT_VERSION, CHAT_SUITE, MAX_SPACE_CONTROL_BYTES, requiresPqChatAccount } from './chat-protocol.js'
export { CHAT_VERSION, CHAT_SUITE, MAX_SPACE_CONTROL_BYTES, MAX_CHAT_PACKET_BYTES, requiresPqChatAccount } from './chat-protocol.js'
const certificateDigest = payload => digest({ domain: 'leofcoin:chat:device-certificate:v2', payload })
const signingContext = domain => encoder.encode(`Leofcoin:chat:v2:${domain}`)
const exactBytes = (value, length) => value instanceof Uint8Array && value.length === length
const exactBase64 = (value, length) => {
  if (typeof value !== 'string' || value.length !== 4 * Math.ceil(length / 3)) throw Error('Invalid chat key or signature length.')
  const bytes = decodeBase64(value)
  if (bytes.length !== length || encodeBase64(bytes) !== value) throw Error('Non-canonical chat key or signature.')
  return bytes
}
const boundedText = (value, max = 256) => typeof value === 'string' && value.length > 0 && value.length <= max

export function signChatBytes(bytes, privateKey, domain) {
  if (!exactBytes(privateKey, ml_dsa87.lengths.secretKey)) throw Error('An ML-DSA-87 device signing key is required.')
  return ml_dsa87.sign(bytes, privateKey, { context: signingContext(domain) })
}

export function verifyChatBytes(bytes, signature, publicKey, domain) {
  try {
    if (!exactBytes(signature, ml_dsa87.lengths.signature) || !exactBytes(publicKey, ml_dsa87.lengths.publicKey)) return false
    return ml_dsa87.verify(signature, bytes, publicKey, { context: signingContext(domain) })
  } catch { return false }
}

function signPayload(payload, key, domain) {
  return encodeBase64(signChatBytes(encoder.encode(canonical(payload)), key, domain))
}

function verifyPayload(payload, signature, publicKey, domain) {
  try {
    return verifyChatBytes(encoder.encode(canonical(payload)), exactBase64(signature, ml_dsa87.lengths.signature),
      exactBase64(publicKey, ml_dsa87.lengths.publicKey), domain)
  } catch { return false }
}

function sameChain(certificate, network, chainId) {
  return certificate?.network === network && (requiresPqChatAccount(network)
    ? certificate.chainId === chainId && Boolean(assertChainId(chainId))
    : certificate.chainId === undefined && chainId === undefined)
}

// Only local browser storage keys are CryptoKeys; PQ secret bytes are wrapped
// before persistence. Nonextractable keys are not a defence against origin XSS.
export function validChatStorageKey(key) {
  return typeof CryptoKey !== 'undefined' && key instanceof CryptoKey && !key.extractable &&
    key.algorithm?.name === 'AES-GCM' && key.algorithm.length === 256 &&
    key.usages.includes('encrypt') && key.usages.includes('decrypt')
}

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

export function validateDeviceKeyPairs(keys) {
  try {
    return exactBytes(keys?.encryption?.privateKey, ml_kem1024.lengths.secretKey) &&
      exactBytes(keys?.signing?.privateKey, ml_dsa87.lengths.secretKey) &&
      exactBytes(keys?.encryption?.publicKey, ml_kem1024.lengths.publicKey) &&
      exactBytes(keys?.signing?.publicKey, ml_dsa87.lengths.publicKey) &&
      encodeBase64(ml_kem1024.getPublicKey(keys.encryption.privateKey)) === encodeBase64(keys.encryption.publicKey) &&
      encodeBase64(ml_dsa87.getPublicKey(keys.signing.privateKey)) === encodeBase64(keys.signing.publicKey)
  } catch { return false }
}

export async function createDeviceKeys() {
  const encryption = ml_kem1024.keygen(), signing = ml_dsa87.keygen()
  const [storageKey, wrappingKey] = await Promise.all([
    crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']),
    crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt'])
  ])
  return {
    encryption: { privateKey: encryption.secretKey, publicKey: encryption.publicKey },
    signing: { privateKey: signing.secretKey, publicKey: signing.publicKey },
    storageKey, wrappingKey
  }
}

export async function createDeviceCertificate({ account, network, chainId, deviceId, peerId, keys, signWithAccount }) {
  if (!boundedText(account, 5300) || !boundedText(network, 80) || !boundedText(deviceId) ||
    !exactBytes(keys?.encryption?.publicKey, ml_kem1024.lengths.publicKey) ||
    !exactBytes(keys?.signing?.publicKey, ml_dsa87.lengths.publicKey) || !validateDeviceKeyPairs(keys))
    throw new Error('Account, network, device ID and PQ device keys are required.')
  if (peerId !== undefined && !boundedText(peerId, 5300)) throw new Error('Peer ID is invalid.')
  if (typeof signWithAccount !== 'function') throw new Error('An unlocked account signer is required.')
  const pq = requiresPqChatAccount(network)
  if (pq) { assertChainId(chainId); pqPublicKey(account) }
  else if (chainId !== undefined) throw Error('Classical testnet chat has no PQ chain context.')
  const payload = {
    version: CHAT_VERSION, suite: CHAT_SUITE,
    ...(pq ? { chainId } : {}),
    account,
    network,
    deviceId,
    ...(peerId ? { peerId: peerId.trim() } : {}),
    encryptionKey: encodeBase64(keys.encryption.publicKey),
    signingKey: encodeBase64(keys.signing.publicKey)
  }
  const signature = await signWithAccount(await certificateDigest(payload))
  const certificate = { ...payload, signature: encodeBase64(signature) }
  if (!(await verifyDeviceCertificate(certificate, network, chainId))) throw Error('Account proof did not verify for this chat device.')
  return certificate
}

function validApprovalShape(approval) {
  try {
    return approval?.version === CHAT_VERSION && boundedText(approval.account, 5300) &&
      boundedText(approval.network, 80) && (approval.chainId === undefined || /^lfc:[0-9a-f]{64}$/.test(approval.chainId)) &&
      boundedText(approval.approvedDeviceId) && boundedText(approval.approverDeviceId) &&
      validExactBase64(approval.approvedEncryptionKey, ml_kem1024.lengths.publicKey) &&
      validExactBase64(approval.approvedSigningKey, ml_dsa87.lengths.publicKey) &&
      validExactBase64(approval.approverSigningKey, ml_dsa87.lengths.publicKey) &&
      validExactBase64(approval.signature, ml_dsa87.lengths.signature) &&
      Object.keys(approval).every(key => ['version', 'account', 'network', 'chainId', 'approvedDeviceId',
        'approvedEncryptionKey', 'approvedSigningKey', 'approverDeviceId', 'approverSigningKey', 'signature'].includes(key))
  } catch { return false }
}

export async function verifyDeviceCertificate(certificate, network, chainId) {
  try {
    if (certificate?.version !== CHAT_VERSION || certificate.suite !== CHAT_SUITE ||
      !sameChain(certificate, network, chainId) ||
      !boundedText(certificate.account, 5300) || !boundedText(certificate.deviceId) ||
      (certificate.peerId !== undefined && !boundedText(certificate.peerId, 5300)) ||
      typeof certificate.signature !== 'string' || certificate.signature.length > 6500 ||
      (certificate.approval !== undefined && (!validApprovalShape(certificate.approval) ||
        certificate.approval.chainId !== chainId || certificate.approval.network !== network ||
        certificate.approval.account !== certificate.account || certificate.approval.approvedDeviceId !== certificate.deviceId ||
        certificate.approval.approvedEncryptionKey !== certificate.encryptionKey || certificate.approval.approvedSigningKey !== certificate.signingKey)) ||
      Object.keys(certificate).some(key => !['version', 'suite', 'chainId', 'account', 'network', 'deviceId', 'peerId',
        'encryptionKey', 'signingKey', 'signature', 'approval'].includes(key))) return false
    exactBase64(certificate.encryptionKey, ml_kem1024.lengths.publicKey)
    exactBase64(certificate.signingKey, ml_dsa87.lengths.publicKey)
    const hash = await certificateDigest(certificatePayload(certificate))
    if (requiresPqChatAccount(network)) {
      return verifyPqDigest(certificate.account, exactBase64(certificate.signature, PQ_SIGNATURE_BYTES), hash, chainId)
    }
    const verifier = new MultiWallet(network)
    await verifier.fromAddress(certificate.account, null, network)
    return await verifier.verify(decodeBase64(certificate.signature), hash)
  } catch { return false }
}

export async function approveDevice({ existingCertificate, existingSigningKey, newCertificate, chainId }) {
  if (!(await verifyDeviceCertificate(existingCertificate, existingCertificate?.network, chainId)) ||
      !(await verifyDeviceCertificate(newCertificate, existingCertificate.network, chainId)) ||
      existingCertificate.account !== newCertificate.account)
    throw new Error('Devices must belong to the same account and chain.')
  const payload = {
    version: CHAT_VERSION,
    account: newCertificate.account,
    network: newCertificate.network,
    ...(chainId === undefined ? {} : { chainId }),
    approvedDeviceId: newCertificate.deviceId,
    approvedEncryptionKey: newCertificate.encryptionKey,
    approvedSigningKey: newCertificate.signingKey,
    approverDeviceId: existingCertificate.deviceId,
    approverSigningKey: existingCertificate.signingKey
  }
  return { ...payload, signature: signPayload(payload, existingSigningKey, 'device-approval') }
}

export async function verifyDeviceApproval(approval, existingCertificate, newCertificate, chainId) {
  if (
    !validApprovalShape(approval) ||
    !(await verifyDeviceCertificate(existingCertificate, newCertificate?.network, chainId)) ||
    !(await verifyDeviceCertificate(newCertificate, newCertificate.network, chainId)) ||
    existingCertificate.account !== newCertificate.account ||
    approval.account !== newCertificate.account ||
    approval.network !== newCertificate.network || approval.chainId !== chainId ||
    approval.approvedDeviceId !== newCertificate.deviceId ||
    approval.approvedEncryptionKey !== newCertificate.encryptionKey ||
    approval.approvedSigningKey !== newCertificate.signingKey ||
    approval.approverDeviceId !== existingCertificate.deviceId ||
    approval.approverSigningKey !== existingCertificate.signingKey
  ) return false
  const { signature, ...payload } = approval
  return verifyPayload(payload, signature, existingCertificate.signingKey, 'device-approval')
}

export async function isTrustedChatDevice(certificate, trustedCertificates, network, chainId) {
  if (!(await verifyDeviceCertificate(certificate, network, chainId))) return false
  for (const trusted of trustedCertificates || []) {
    if (
      trusted.account === certificate.account &&
      trusted.network === certificate.network && trusted.chainId === certificate.chainId &&
      trusted.deviceId === certificate.deviceId &&
      trusted.signingKey === certificate.signingKey &&
      trusted.encryptionKey === certificate.encryptionKey
    )
      return true
    if (
      trusted.account === certificate.account &&
      trusted.network === certificate.network && trusted.chainId === certificate.chainId &&
      (await verifyDeviceApproval(certificate.approval, trusted, certificate, chainId))
    )
      return true
  }
  return false
}

async function verifyEnvelopeSignature(envelope, certificate, network, chainId, domain) {
  if (!(await verifyDeviceCertificate(certificate, network, chainId))) return false
  return verifyPayload(envelopePayload(envelope), envelope.signature, certificate.signingKey, domain)
}

function validCiphertext(value, maximum) {
  try {
    if (typeof value !== 'string' || value.length > 4 * Math.ceil((maximum + 16) / 3)) return false
    const bytes = decodeBase64(value)
    return bytes.length >= 16 && bytes.length <= maximum + 16 && encodeBase64(bytes) === value
  } catch { return false }
}

function validExactBase64(value, length) {
  try { exactBase64(value, length); return true } catch { return false }
}

export async function verifyDirectEnvelope(envelope, network, chainId) {
  if (
    envelope?.version !== CHAT_VERSION ||
    !boundedText(envelope.id) ||
    !Number.isFinite(envelope.timestamp) ||
    envelope.senderCertificate?.account !== envelope.senderAccount ||
    envelope.senderCertificate?.deviceId !== envelope.senderDeviceId ||
    envelope.recipientCertificate?.account !== envelope.recipientAccount ||
    envelope.recipientCertificate?.deviceId !== envelope.recipientDeviceId ||
    envelope.senderCertificate?.network !== network ||
    envelope.recipientCertificate?.network !== network ||
    !validExactBase64(envelope.kemCiphertext, ml_kem1024.lengths.cipherText) ||
    (envelope.contentType !== undefined && envelope.contentType !== 'lfc-spaces:1') ||
    !validExactBase64(envelope.iv, 12) ||
    !validCiphertext(envelope.ciphertext, envelope.contentType === 'lfc-spaces:1' ? MAX_SPACE_CONTROL_BYTES : 16_000) ||
    !validExactBase64(envelope.signature, ml_dsa87.lengths.signature)
  )
    return false
  return (
    (await verifyEnvelopeSignature(envelope, envelope.senderCertificate, network, chainId, 'direct-envelope')) &&
    (await verifyDeviceCertificate(envelope.recipientCertificate, network, chainId))
  )
}

export async function verifySpaceEnvelope(envelope, network, chainId) {
  if (
    envelope?.version !== CHAT_VERSION ||
    !boundedText(envelope.id) ||
    !Number.isFinite(envelope.timestamp) ||
    !boundedText(envelope.spaceId) || envelope.contentType !== undefined ||
    envelope.senderCertificate?.account !== envelope.senderAccount ||
    envelope.senderCertificate?.deviceId !== envelope.senderDeviceId ||
    envelope.senderCertificate?.network !== network ||
    !validExactBase64(envelope.iv, 12) ||
    !validCiphertext(envelope.ciphertext, envelope.contentType === 'lfc-spaces:1' ? MAX_SPACE_CONTROL_BYTES : 16_000) ||
    !validExactBase64(envelope.signature, ml_dsa87.lengths.signature)
  )
    return false
  return verifyEnvelopeSignature(envelope, envelope.senderCertificate, network, chainId, 'space-envelope')
}

async function deriveMessageKey(sharedSecret, authenticatedPayload) {
  try {
    const material = await crypto.subtle.importKey('raw', sharedSecret, 'HKDF', false, ['deriveKey'])
    const salt = await crypto.subtle.digest('SHA-512', authenticatedPayload)
    return await crypto.subtle.deriveKey({ name: 'HKDF', hash: 'SHA-512', salt,
      info: encoder.encode('Leofcoin:chat:v2:direct:ML-KEM-1024:AES-256-GCM') },
      material, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt'])
  } finally { sharedSecret.fill(0) }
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
  chainId,
  control
}) {
  const message = String(text ?? '').trim()
  const body = control === undefined ? encoder.encode(message) : encodeWire('space-control', control, { maxBytes: MAX_SPACE_CONTROL_BYTES })
  if (control === undefined && !message) throw new Error('Enter a message.')
  if (control === undefined && message.length > 4000) throw new Error('Messages must be 4,000 characters or fewer.')
  if (control !== undefined && (!control || control.protocol !== 'lfc-spaces:1' || body.byteLength > MAX_SPACE_CONTROL_BYTES))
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
    recipientEncryptionKey.length !== ml_kem1024.lengths.publicKey ||
    recipientCertificate.encryptionKey !== encodeBase64(recipientEncryptionKey)
  )
    throw new Error('A matching sender certificate, signing key and ML-KEM-1024 recipient key are required.')

  if (!(await verifyDeviceCertificate(senderCertificate, recipient.network, chainId)) ||
      !(await verifyDeviceCertificate(recipientCertificate, recipient.network, chainId)))
    throw Error('A valid sender and recipient certificate on the configured chat chain is required.')
  const { cipherText, sharedSecret } = ml_kem1024.encapsulate(recipientEncryptionKey)
  const iv = crypto.getRandomValues(new Uint8Array(12))
  const payload = {
    version: CHAT_VERSION,
    ...(control === undefined ? {} : { contentType: 'lfc-spaces:1' }),
    id,
    timestamp: Date.now(),
    senderAccount: sender.account,
    senderDeviceId: sender.deviceId,
    recipientAccount: recipient.account,
    recipientDeviceId: recipient.deviceId,
    senderCertificate,
    recipientCertificate,
    kemCiphertext: encodeBase64(cipherText),
    iv: encodeBase64(iv)
  }
  const additionalData = encoder.encode(canonical(payload))
  const key = await deriveMessageKey(sharedSecret, additionalData)
  const ciphertext = new Uint8Array(
    await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData }, key, body)
  )
  const unsignedEnvelope = { ...payload, ciphertext: encodeBase64(ciphertext) }
  return { ...unsignedEnvelope, signature: signPayload(unsignedEnvelope, senderSigningKey, 'direct-envelope') }
}

export async function openDirectMessage({
  envelope,
  recipientAccount,
  recipientDeviceId,
  recipientPrivateKey,
  network,
  chainId,
  trustedCertificates
}) {
  if (
    envelope?.version !== CHAT_VERSION ||
    envelope.recipientAccount !== recipientAccount ||
    envelope.recipientDeviceId !== recipientDeviceId ||
    envelope.recipientCertificate?.account !== recipientAccount ||
    envelope.recipientCertificate?.deviceId !== recipientDeviceId ||
    envelope.recipientCertificate?.network !== network
  )
    throw new Error('This message is not addressed to this device.')
  if (!(await verifyDeviceCertificate(envelope.recipientCertificate, network, chainId)))
    throw new Error('The recipient device certificate is invalid.')
  if (!(await isTrustedChatDevice(envelope.senderCertificate, trustedCertificates, network, chainId)))
    throw new Error('The sender device is not approved for this account.')
  if (
    envelope.senderCertificate?.account !== envelope.senderAccount ||
    envelope.senderCertificate?.deviceId !== envelope.senderDeviceId ||
    envelope.senderCertificate?.network !== network
  )
    throw new Error('The sender device certificate does not match the message.')

  if (!(await verifyDirectEnvelope(envelope, network, chainId))) throw new Error('Message signature is invalid.')
  const payload = envelopePayload(envelope)
  const authenticatedPayload = { ...payload }
  delete authenticatedPayload.ciphertext
  const key = await deriveMessageKey(ml_kem1024.decapsulate(exactBase64(envelope.kemCiphertext, ml_kem1024.lengths.cipherText), recipientPrivateKey), encoder.encode(canonical(authenticatedPayload)))
  const plaintext = await crypto.subtle.decrypt(
    {
      name: 'AES-GCM',
      iv: decodeBase64(envelope.iv),
      additionalData: encoder.encode(canonical(authenticatedPayload))
    },
    key,
    decodeBase64(envelope.ciphertext)
  )
  if (envelope.contentType === 'lfc-spaces:1' && plaintext.byteLength > MAX_SPACE_CONTROL_BYTES)
    throw new Error('Space control payload is too large.')
  return {
    id: envelope.id,
    timestamp: envelope.timestamp,
    sender: { address: envelope.senderAccount, deviceId: envelope.senderDeviceId },
    recipient: { address: envelope.recipientAccount, deviceId: envelope.recipientDeviceId },
    ...(envelope.contentType === 'lfc-spaces:1'
      ? { text: '', control: decodeWire('space-control', new Uint8Array(plaintext), { maxBytes: MAX_SPACE_CONTROL_BYTES }) }
      : envelope.contentType === undefined
        ? { text: decoder.decode(plaintext) }
        : (() => { throw new Error('Unsupported encrypted message content type.') })())
  }
}

export async function createDeliveryReceipt({ messageId, recipientCertificate, signingKey }) {
  if (!messageId || !recipientCertificate?.account || !recipientCertificate?.deviceId || !signingKey)
    throw new Error('A message ID and recipient device signing key are required.')
  const payload = {
    version: CHAT_VERSION,
    messageId,
    recipientAccount: recipientCertificate.account,
    recipientDeviceId: recipientCertificate.deviceId,
    network: recipientCertificate.network,
    ...(recipientCertificate.chainId === undefined ? {} : { chainId: recipientCertificate.chainId }),
    timestamp: Date.now()
  }
  return { ...payload, signature: signPayload(payload, signingKey, 'delivery-receipt') }
}

export async function verifyDeliveryReceipt(receipt, envelope, chainId) {
  if (
    receipt?.version !== CHAT_VERSION ||
    receipt.messageId !== envelope?.id ||
    receipt.recipientAccount !== envelope?.recipientAccount ||
    receipt.recipientDeviceId !== envelope?.recipientDeviceId ||
    receipt.network !== envelope?.recipientCertificate?.network || receipt.chainId !== chainId ||
    !Number.isFinite(receipt.timestamp) ||
    envelope.recipientCertificate?.account !== receipt.recipientAccount ||
    envelope.recipientCertificate?.deviceId !== receipt.recipientDeviceId ||
    typeof receipt.signature !== 'string'
  )
    return false
  if (!(await verifyDeviceCertificate(envelope.recipientCertificate, envelope.recipientCertificate.network, chainId)))
    return false
  const { signature, ...payload } = receipt
  return verifyPayload(payload, signature, envelope.recipientCertificate.signingKey, 'delivery-receipt')
}

export async function createInboxRequest({ certificate, signingKey, id }) {
  if (!certificate?.account || !certificate?.deviceId || !certificate?.network || !signingKey)
    throw new Error('A device certificate and signing key are required for an inbox request.')
  const payload = {
    version: CHAT_VERSION,
    network: certificate.network,
    account: certificate.account,
    deviceId: certificate.deviceId,
    certificate,
    ...(id === undefined ? {} : { id }),
    timestamp: Date.now()
  }
  return { ...payload, signature: signPayload(payload, signingKey, 'inbox-request') }
}

export async function verifyChatInboxRequest(request, network, chainId) {
  if (
    request?.version !== CHAT_VERSION ||
    request.network !== network ||
    request.account !== request.certificate?.account ||
    request.deviceId !== request.certificate?.deviceId ||
    request.certificate?.network !== network ||
    typeof request.signature !== 'string' ||
    !Number.isFinite(request.timestamp) ||
    Math.abs(Date.now() - request.timestamp) > 10 * 60 * 1000 ||
    !(await verifyDeviceCertificate(request.certificate, network, chainId))
  )
    return false
  const { signature, ...payload } = request
  return verifyPayload(payload, signature, request.certificate.signingKey, 'inbox-request')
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

export async function sealSpaceMessage({ id, spaceId, text, sender, certificate, signingKey, spaceKey, spaceEpoch, channelId, chainId }) {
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

  if (!(await verifyDeviceCertificate(certificate, certificate.network, chainId))) throw Error('Invalid sender certificate on this chat chain.')
  const iv = crypto.getRandomValues(new Uint8Array(12))
  const key = await importSpaceKey(spaceKey, 'encrypt')
  const payload = {
    version: CHAT_VERSION,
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
  return { ...unsignedEnvelope, signature: signPayload(unsignedEnvelope, signingKey, 'space-envelope') }
}

export async function openSpaceMessage({ envelope, spaceId, spaceKey, network, chainId, trustedCertificates }) {
  if (envelope?.version !== CHAT_VERSION || envelope.spaceId !== spaceId)
    throw new Error('This message belongs to a different Space.')
  const key = await importSpaceKey(spaceKey, 'decrypt')
  if (!(await isTrustedChatDevice(envelope.senderCertificate, trustedCertificates, network, chainId)))
    throw new Error('The sender device is not approved for this account.')
  if (
    envelope.senderCertificate?.account !== envelope.senderAccount ||
    envelope.senderCertificate?.deviceId !== envelope.senderDeviceId ||
    envelope.senderCertificate?.network !== network
  )
    throw new Error('The sender device certificate does not match the message.')

  const unsignedEnvelope = envelopePayload(envelope)
  const valid = await verifySpaceEnvelope(envelope, network, chainId)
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
