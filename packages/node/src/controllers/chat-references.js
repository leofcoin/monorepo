import { sha256 } from '@noble/hashes/sha2.js'
import { bytesToHex } from '@noble/hashes/utils.js'
import { isPqChat, assertSupportedChatNetwork } from './chat-crypto.js'

// Wire references are content addresses, not trust decisions. Expand against
// local public records only, then perform the normal signature checks.
const encoder = new TextEncoder()
const hash = text => bytesToHex(sha256(encoder.encode(text)))
export const certificateId = cert => hash(cert.signature)
const accountId = account => hash(account)

function lookup(devices, id, key = certificateId) {
  const match = devices.find(item => key(item) === id)
  if (!match) throw new Error('Waiting for a PQ device announcement. Retry when all members are online.')
  return match
}

function spaceDocument(doc, devices) {
  if (!doc) return doc
  assertSupportedChatNetwork(doc.network)
  if (!isPqChat(doc.network)) return doc
  const certificate = value => devices ? lookup(devices, value) : certificateId(value)
  const account = value => devices ? lookup(devices, value, item => accountId(item.account)).account : accountId(value)
  const entries = list => list.map(item => ({ ...item, account: account(item.account) }))
  const result = { ...doc, authority: certificate(doc.authority), ownerAccount: account(doc.ownerAccount) }
  if (doc.members) result.members = doc.members.map(certificate)
  if (doc.grants) result.grants = entries(doc.grants)
  if (doc.roles) result.roles = entries(doc.roles)
  return result
}

export const compactDocument = doc => spaceDocument(doc, null)
export const expandDocument = (doc, devices = []) => spaceDocument(doc, devices)

export function spaceControl(control, devices) {
  if (control.invitation) return { ...control, invitation: spaceDocument(control.invitation, devices) }
  if (control.manifest) return { ...control, manifest: spaceDocument(control.manifest, devices) }
  return control
}

export function chatPayload(type, payload, devices) {
  const certificate = value => devices ? lookup(devices, value) : certificateId(value)
  if (type === 'direct' || type === 'archive-delivery' || type === 'space') {
    const envelope = { ...payload.envelope }
    envelope.senderCertificate = certificate(envelope.senderCertificate)
    if (devices) envelope.senderAccount = envelope.senderCertificate.account
    else delete envelope.senderAccount
    if (type !== 'space') {
      envelope.recipientCertificate = certificate(envelope.recipientCertificate)
      if (devices) envelope.recipientAccount = envelope.recipientCertificate.account
      else delete envelope.recipientAccount
    }
    return { envelope }
  }
  if (type === 'inbox-request') {
    const result = { ...payload, certificate: certificate(payload.certificate) }
    if (devices) result.account = result.certificate.account
    else delete result.account
    return result
  }
  if (type === 'device-approval') {
    return { approval: payload.approval, existingCertificate: certificate(payload.existingCertificate),
      newCertificate: certificate(payload.newCertificate) }
  }
  return payload
}
