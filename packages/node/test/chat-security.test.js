import assert from 'node:assert/strict'
import test from 'node:test'
import { PqIdentity, PQ_NETWORK } from '@leofcoin/lib/pq'
import { PQ_CHAIN_ID } from '@leofcoin/launch-chain/pq-defaults'
import { decodeWire } from '@leofcoin/binary'
import { signChat, verifyChat, isSupportedChatNetwork } from '../src/controllers/chat-crypto.js'
import { chatPayload } from '../src/controllers/chat-references.js'
import { ChatSpaces, parseSpaceInvitation, encodeSpaceInvitation } from '../src/controllers/chat-spaces.js'
import generateAccount from '@leofcoin/generate-account'
import IdentityController from '../src/controllers/identity.ts'
import { createChatTransport } from '../src/controllers/chat-transport.js'
import {
  addChatFriend,
  loadOrCreateChatDevice,
  loadManagedChatSpaces,
  listChatMessages,
  listChatFriends,
  listKnownChatDevices,
  listTrustedChatDevices,
  trustChatDevice,
  rememberChatDevice,
  saveChatMessage
} from '../src/controllers/chat-device-store.js'
import {
  approveDevice,
  createDeviceCertificate,
  createDeviceKeys,
  createDeliveryReceipt,
  createInboxRequest,
  createSpaceKey,
  isTrustedChatDevice,
  openDirectMessage,
  openSpaceMessage,
  sealDirectMessage,
  sealSpaceMessage,
  verifyDeviceApproval,
  verifyChatInboxRequest,
  verifyDeviceCertificate,
  verifyDeliveryReceipt
} from '../src/controllers/chat-security.js'

const network = 'leofcoin:peach'

class MemoryStorage {
  #values = new Map()

  getItem(key) {
    return this.#values.get(key) ?? null
  }

  setItem(key, value) {
    this.#values.set(key, String(value))
  }

  removeItem(key) {
    this.#values.delete(key)
  }

  serialized() {
    return JSON.stringify([...this.#values.entries()])
  }
}

function createPeer(peerId) {
  const listeners = new Map()
  const connections = new Set()
  return {
    peerId,
    listeners,
    connections,
    published: [],
    async subscribe(topic, handler) {
      const handlers = listeners.get(topic) || new Set()
      handlers.add(handler)
      listeners.set(topic, handlers)
      return () => handlers.delete(handler)
    },
    async publish(topic, packet) {
      this.published.push({ topic, packet: Uint8Array.from(packet) })
      for (const peer of connections) {
        for (const handler of peer.listeners.get(topic) || []) {
          setTimeout(() => handler(packet), 0)
        }
      }
    }
  }
}

function connectPeers(left, right) {
  left.connections.add(right)
  right.connections.add(left)
}

const waitForNetwork = () => new Promise((resolve) => setTimeout(resolve, 50))

test('PQ devices bind the account, exchange bounded binary packets and approve Space membership', async t => {
  const network = PQ_NETWORK
  const devices = []
  async function participant() {
    const wallet = new PqIdentity(crypto.getRandomValues(new Uint8Array(64)))
    t.after(() => wallet.destroy())
    wallet.bindChainId(PQ_CHAIN_ID)
    const keys = structuredClone(await createDeviceKeys(network))
    assert.equal(keys.encryption.privateKey.key.extractable, false)
    assert.equal(keys.history.extractable, false)
    const device = { network, keys, deviceId: crypto.randomUUID(), account: wallet.selectedAccount }
    const certificate = await createDeviceCertificate({ ...device, peerId: crypto.randomUUID(),
      signWithAccount: digest => wallet.sign(digest) })
    assert.equal(await verifyDeviceCertificate({ ...certificate, version: 1 }, network), false)
    devices.push(certificate)
    const peer = createPeer(certificate.peerId)
    const identity = { ...device, certificate, devices, signingKey: keys.signing.privateKey }
    const transport = createChatTransport({ network, peernet: peer, storage: new MemoryStorage(),
      identityProvider: async () => identity })
    t.after(() => transport.stop())
    await transport.start()
    let states = []
    const spaces = new ChatSpaces({ device: identity, send: envelope => transport.sendDirect(envelope),
      load: async () => structuredClone(states), save: async value => { states = structuredClone(value) } })
    await spaces.refresh()
    return { ...identity, peer, transport, spaces }
  }
  const alice = await participant(), bob = await participant()
  async function deliver(from, to) {
    const { packet } = from.peer.published.at(-1)
    assert.ok(packet.byteLength <= 32000)
    const wire = decodeWire('chat', packet)
    assert.equal(wire.type, 'direct')
    assert.throws(() => chatPayload(wire.type, wire.payload, []), /announcement/)
    const { envelope } = chatPayload(wire.type, wire.payload, devices)
    const opened = await openDirectMessage({ envelope, recipientAccount: to.account, recipientDeviceId: to.deviceId,
      recipientPrivateKey: to.keys.encryption.privateKey, network, trustedCertificates: [from.certificate] })
    const receipt = await createDeliveryReceipt({ messageId: envelope.id, recipientCertificate: to.certificate,
      signingKey: to.signingKey })
    assert.equal(await verifyDeliveryReceipt(receipt, envelope), true)
    if (opened.control) await to.spaces.receive(opened.control, from.certificate, devices)
    return opened.text
  }
  await alice.transport.sendDirect(await sealDirectMessage({ id: crypto.randomUUID(), sender: alice,
    senderCertificate: alice.certificate, senderSigningKey: alice.signingKey, text: 'Private PQ message',
    recipient: bob, recipientCertificate: bob.certificate, recipientEncryptionKey: bob.keys.encryption.publicKey }))
  assert.equal(await deliver(alice, bob), 'Private PQ message')
  const approved = { ...alice.certificate, approval: { signature: 'detached' } }
  const request = await createInboxRequest({ certificate: approved, signingKey: alice.signingKey })
  const inbox = chatPayload('inbox-request', chatPayload('inbox-request', request), devices)
  assert.equal(await verifyChatInboxRequest(inbox, network), true)
  assert.equal(await verifyChatInboxRequest({ ...inbox, deviceId: bob.deviceId }, network), false)
  const id = await alice.spaces.create('Team')
  const code = encodeSpaceInvitation(await alice.spaces.createInvitation(id))
  const invite = await parseSpaceInvitation(code, network, { devices })
  await bob.spaces.requestJoin(invite)
  await deliver(bob, alice)
  await alice.spaces.approve(id, alice.spaces.spaces[0].requests[0].requestId)
  await deliver(alice, bob)
  assert.equal(bob.spaces.spaces[0].status, 'joined')
  const envelope = await sealSpaceMessage({ id: crypto.randomUUID(), spaceId: id, text: 'Team update',
    sender: alice, certificate: alice.certificate, signingKey: alice.signingKey, spaceKey: alice.spaces.spaces[0].keyBytes })
  await alice.transport.sendSpace(envelope)
  const wire = decodeWire('chat', alice.peer.published.at(-1).packet)
  const opened = await openSpaceMessage({ ...chatPayload('space', wire.payload, devices), spaceId: id,
    network, spaceKey: bob.spaces.spaces[0].keyBytes, trustedCertificates: [alice.certificate] })
  assert.equal(opened.text, 'Team update')
})

async function setupDevice(wallet, deviceId, peerId) {
  globalThis.walletStore = {
    get: async () => new TextEncoder().encode(JSON.stringify(wallet.accounts))
  }
  const keys = await createDeviceKeys(network)
  const identity = new IdentityController(network, wallet)
  await identity.unlock('chat-security-test-password')
  const account = wallet.accounts[0][1]
  const signer = await identity.signer(account)
  const certificate = await createDeviceCertificate({
    account,
    network,
    deviceId,
    peerId: peerId || account,
    keys,
    signWithAccount: signer.sign
  })
  return {
    account,
    network,
    peerId: peerId || account,
    deviceId,
    keys,
    certificate,
    identity,
    signingKey: keys.signing.privateKey,
    encryptionPrivateKey: keys.encryption.privateKey
  }
}

test('creates wallet-bound device certificates and requires explicit device approval', async () => {
  const wallet = await generateAccount('chat-security-test-password', network)
  const existing = await setupDevice(wallet, 'device-one')
  const requested = await setupDevice(wallet, 'device-two')

  assert.equal(await verifyDeviceCertificate(existing.certificate, network), true)
  assert.equal(existing.certificate.peerId, existing.peerId)
  assert.equal(await verifyDeviceCertificate({ ...existing.certificate, peerId: 'forged-peer-id' }, network), false)
  assert.equal(await verifyDeviceCertificate(requested.certificate, network), true)
  assert.equal(await isTrustedChatDevice(requested.certificate, [existing.certificate], network), false)

  const approval = await approveDevice({
    existingCertificate: existing.certificate,
    existingSigningKey: existing.keys.signing.privateKey,
    newCertificate: requested.certificate
  })
  assert.equal(await verifyDeviceApproval(approval, existing.certificate, requested.certificate), true)
  assert.equal(
    await isTrustedChatDevice({ ...requested.certificate, approval }, [existing.certificate], network),
    true
  )
  assert.equal(
    await verifyDeviceApproval(
      { ...approval, approvedDeviceId: 'unapproved-device' },
      existing.certificate,
      requested.certificate
    ),
    false
  )
  assert.equal(await verifyDeviceCertificate({ ...requested.certificate, network: 'leofcoin:mainnet' }, network), false)
})

test('remembers verified chat devices for offline addressing without marking them trusted', async () => {
  const wallet = await generateAccount('chat-security-test-password', network)
  const device = await setupDevice(wallet, 'known-device')
  const storage = new MemoryStorage()

  assert.deepEqual(await rememberChatDevice(device, device.certificate, storage), [device.certificate])
  assert.deepEqual(await listKnownChatDevices(device, storage), [device.certificate])
  assert.equal(await isTrustedChatDevice(device.certificate, [], network), false)
  const unsafe = { ...device.certificate, privateKey: 'not-public', toJSON: () => ({ secret: 'not-public' }) }
  assert.deepEqual(await rememberChatDevice(device, unsafe, storage), [device.certificate])
  assert.deepEqual(await listKnownChatDevices(device, storage), [device.certificate])
  assert.deepEqual(await trustChatDevice(device, unsafe, storage), [device.certificate])
  assert.deepEqual(await listTrustedChatDevices(device, storage), [device.certificate])
  await assert.rejects(rememberChatDevice(device, { ...unsafe, signingKey: {} }, storage), /public chat certificate/)
  assert.ok(!storage.serialized().includes(device.certificate.signingKey))
  assert.ok(!storage.serialized().includes('not-public'))
  const wrongKey = { ...device, keys: await createDeviceKeys(network) }
  await assert.rejects(listKnownChatDevices(wrongKey, storage))
  await assert.rejects(listTrustedChatDevices(wrongKey, storage))
  assert.deepEqual(await listKnownChatDevices({ ...device, account: 'different' }, storage), [])
})

test('chat directory migration commits ciphertext before removing legacy data and serializes updates', async () => {
  const wallet = await generateAccount('chat-security-test-password', network)
  const device = await setupDevice(wallet, 'first')
  const second = await setupDevice(wallet, 'second')
  const third = await setupDevice(wallet, 'third')
  const storage = new MemoryStorage()
  const legacy = `${network}:chat-known-devices:v1`
  const old = JSON.stringify([device.certificate])
  storage.setItem(legacy, old)
  const failWrite = { getItem: key => storage.getItem(key), setItem() { throw new Error('full') },
    removeItem: key => storage.removeItem(key) }
  await assert.rejects(listKnownChatDevices(device, failWrite), /full/)
  assert.equal(storage.getItem(legacy), old)
  assert.deepEqual(await listKnownChatDevices(device, storage), [device.certificate])
  assert.equal(storage.getItem(legacy), null)
  await Promise.all([second, third].map(peer => rememberChatDevice(device, peer.certificate, storage)))
  const reloaded = await listKnownChatDevices({ ...device }, storage)
  assert.deepEqual(reloaded.map(entry => entry.deviceId).sort(), ['first', 'second', 'third'])
  assert.ok(!storage.serialized().includes(second.certificate.signature))
})

test('saves friends by wallet Peernet ID per account and network', () => {
  const storage = new MemoryStorage()
  const account = 'my-wallet-peer-id'
  const friend = 'friend-wallet-peer-id'

  assert.deepEqual(listChatFriends(network, account, storage), [])
  assert.deepEqual(addChatFriend(network, account, friend, storage, account), [friend])
  assert.deepEqual(addChatFriend(network, account, friend, storage, account), [friend])
  assert.deepEqual(listChatFriends('leofcoin:mainnet', account, storage), [])
  assert.throws(() => addChatFriend(network, account, account, storage), /cannot add your own account/)
  assert.throws(() => addChatFriend(network, account, 'my-peer-id', storage, 'my-peer-id'), /cannot add your own account/)
  assert.throws(() => addChatFriend(network, account, '  ', storage), /friend Peernet ID/)
})

test('stores local chat history encrypted and restores it only with the device key', async () => {
  const device = await setupDevice(
    await generateAccount('chat-security-test-password', network),
    'history-device',
    'history-peer-id'
  )
  const storage = new MemoryStorage()
  const message = {
    id: 'history-message',
    sender: device.account,
    conversationId: 'friend-peer-id',
    text: 'This must stay encrypted at rest',
    timestamp: Date.now(),
    outgoing: true,
    deliveryState: 'queued'
  }

  await saveChatMessage(device, message, storage)
  assert.equal(storage.serialized().includes(message.text), false)
  assert.deepEqual(await listChatMessages(device, storage), [message])

  const otherDevice = {
    ...device,
    keys: await createDeviceKeys(network)
  }
  await assert.rejects(listChatMessages(otherDevice, storage))
  assert.deepEqual(await listChatMessages({ ...device, network: 'leofcoin:mainnet' }, storage), [])
})

test('can retry Peernet subscription after startup fails', async () => {
  let attempts = 0
  const transport = createChatTransport({
    peernet: {
      peerId: 'retrying-node',
      async subscribe() {
        attempts += 1
        if (attempts === 1) throw new Error('temporary subscription error')
        return () => {}
      },
      async publish() {}
    },
    network,
    storage: new MemoryStorage(),
    identityProvider: async () => undefined
  })

  await assert.rejects(transport.start(), /temporary subscription error/)
  await transport.start()
  assert.equal(attempts, 2)
  transport.stop()
})

test('uses Peernet archive mode for signed inbox requests, delivery and receipts', async () => {
  const sender = await setupDevice(await generateAccount('chat-security-test-password', network), 'sender-device')
  const recipient = await setupDevice(await generateAccount('chat-security-test-password', network), 'recipient-device')
  const peer = createPeer('native-archive-peer')
  const calls = { enabled: [], sent: [], receipts: [], inboxRequests: [] }
  let archiveOptions
  const archiveMode = {
    enabled: false,
    archiveCount: 2,
    pendingCount: 1,
    onMessage(handler) {
      this.handler = handler
      return () => {
        this.handler = undefined
      }
    },
    async start(identity) {
      assert.deepEqual(identity, { account: recipient.account, deviceId: recipient.deviceId })
    },
    async requestInbox(request) {
      assert.equal(await verifyChatInboxRequest(request, network), true)
      calls.inboxRequests.push(request)
    },
    async setEnabled(enabled) {
      this.enabled = enabled
      calls.enabled.push(enabled)
    },
    async send(envelope) {
      calls.sent.push(envelope)
    },
    async acknowledge(receipt) {
      calls.receipts.push(receipt)
    },
    stop() {}
  }
  peer.binaryArchiveVersion = 1
  peer.createArchiveMode = (options) => {
    archiveOptions = options
    assert.equal(typeof options.verifyEnvelope, 'function')
    assert.equal(typeof options.verifyInboxRequest, 'function')
    assert.equal(typeof options.verifyReceipt, 'function')
    return archiveMode
  }
  const transport = createChatTransport({
    peernet: peer,
    network,
    storage: new MemoryStorage(),
    identityProvider: async () => ({
      account: recipient.account,
      deviceId: recipient.deviceId,
      certificate: recipient.certificate,
      signingKey: recipient.signingKey
    })
  })
  await transport.start()
  assert.equal(calls.inboxRequests.length, 1)
  assert.equal(transport.archiveCount, 2)
  assert.equal(transport.pendingCount, 1)

  await transport.setArchiveEnabled(true)
  assert.deepEqual(calls.enabled, [true])
  const envelope = await sealDirectMessage({
    id: 'native-archive-send',
    text: 'Encrypted delivery',
    sender: { account: sender.account, deviceId: sender.deviceId },
    senderCertificate: sender.certificate,
    senderSigningKey: sender.signingKey,
    recipient: { account: recipient.account, deviceId: recipient.deviceId, network },
    recipientCertificate: recipient.certificate,
    recipientEncryptionKey: recipient.keys.encryption.publicKey
  })
  assert.equal(await archiveOptions.verifyEnvelope(envelope), true)
  await transport.sendDirect(envelope)
  assert.deepEqual(calls.sent, [envelope])

  const receipt = await createDeliveryReceipt({
    messageId: envelope.id,
    recipientCertificate: recipient.certificate,
    signingKey: recipient.signingKey
  })
  assert.equal(await archiveOptions.verifyReceipt(receipt, envelope), true)
  await transport.acknowledgeDelivery(receipt)
  assert.deepEqual(calls.receipts, [receipt])
  transport.stop()
})

test('encrypts Space messages for members with the Space key', async () => {
  const wallet = await generateAccount('chat-security-test-password', network)
  const sender = await setupDevice(wallet, 'space-member-device')
  const spaceKey = createSpaceKey()
  const envelope = await sealSpaceMessage({
    id: 'space-message-1',
    spaceId: 'space-1',
    text: 'Members only',
    sender: { account: sender.account, deviceId: sender.certificate.deviceId },
    certificate: sender.certificate,
    signingKey: sender.keys.signing.privateKey,
    spaceKey
  })

  const opened = await openSpaceMessage({
    envelope,
    spaceId: 'space-1',
    spaceKey,
    network,
    trustedCertificates: [sender.certificate]
  })
  assert.equal(opened.text, 'Members only')

  const nonExportableKey = await crypto.subtle.importKey(
    'raw',
    spaceKey,
    { name: 'AES-GCM' },
    false,
    ['encrypt', 'decrypt']
  )
  const protectedEnvelope = await sealSpaceMessage({
    id: 'space-message-2',
    spaceId: 'space-1',
    text: 'Protected key object',
    sender: { account: sender.account, deviceId: sender.certificate.deviceId },
    certificate: sender.certificate,
    signingKey: sender.keys.signing.privateKey,
    spaceKey: nonExportableKey
  })
  assert.equal(
    (await openSpaceMessage({
      envelope: protectedEnvelope,
      spaceId: 'space-1',
      spaceKey: nonExportableKey,
      network,
      trustedCertificates: [sender.certificate]
    })).text,
    'Protected key object'
  )

  await assert.rejects(
    openSpaceMessage({
      envelope,
      spaceId: 'space-1',
      spaceKey: createSpaceKey(),
      network,
      trustedCertificates: [sender.certificate]
    })
  )
})

test('invites a Space member over encrypted DM and exchanges encrypted Space messages live', async () => {
  const aliceWallet = await generateAccount('chat-security-test-password', network)
  const bobWallet = await generateAccount('chat-security-test-password', network)
  const alice = await setupDevice(aliceWallet, 'space-owner-device')
  const bob = await setupDevice(bobWallet, 'space-member-device')
  const alicePeer = createPeer('space-owner-peer')
  const bobPeer = createPeer('space-member-peer')
  connectPeers(alicePeer, bobPeer)
  const aliceTransport = createChatTransport({
    peernet: alicePeer,
    network,
    storage: new MemoryStorage(),
    identityProvider: async () => ({
      account: alice.account,
      deviceId: alice.deviceId,
      certificate: alice.certificate,
      signingKey: alice.signingKey
    })
  })
  const bobTransport = createChatTransport({
    peernet: bobPeer,
    network,
    storage: new MemoryStorage(),
    identityProvider: async () => ({
      account: bob.account,
      deviceId: bob.deviceId,
      certificate: bob.certificate,
      signingKey: bob.signingKey
    })
  })
  const bobEvents = []
  bobTransport.subscribe((event) => bobEvents.push(event))
  await aliceTransport.start()
  await bobTransport.start()

  const spaceId = 'space-e2e'
  const spaceName = 'Today'
  const spaceKey = createSpaceKey()
  const invite = `LFCSPACE1:${btoa(
    JSON.stringify({
      version: 1,
      spaceId,
      name: spaceName,
      ownerAccount: alice.account,
      key: btoa(String.fromCharCode(...spaceKey))
    })
  )}`
  const inviteEnvelope = await sealDirectMessage({
    id: 'space-invitation-e2e',
    text: invite,
    sender: { account: alice.account, deviceId: alice.deviceId },
    senderCertificate: alice.certificate,
    senderSigningKey: alice.signingKey,
    recipient: { account: bob.account, deviceId: bob.deviceId, network },
    recipientCertificate: bob.certificate,
    recipientEncryptionKey: bob.keys.encryption.publicKey
  })
  await aliceTransport.sendDirect(inviteEnvelope)
  await waitForNetwork()
  const receivedInvite = bobEvents.find((event) => event.type === 'direct')?.envelope
  assert.ok(receivedInvite, 'member receives the encrypted invitation over Peernet')
  const openedInvite = await openDirectMessage({
    envelope: receivedInvite,
    recipientAccount: bob.account,
    recipientDeviceId: bob.deviceId,
    recipientPrivateKey: bob.encryptionPrivateKey,
    network,
    trustedCertificates: [alice.certificate]
  })
  assert.equal(openedInvite.text, invite)

  const spaceEnvelope = await sealSpaceMessage({
    id: 'space-message-e2e',
    spaceId,
    text: 'Encrypted message for Space members',
    sender: { account: alice.account, deviceId: alice.deviceId },
    certificate: alice.certificate,
    signingKey: alice.signingKey,
    spaceKey
  })
  await aliceTransport.sendSpace(spaceEnvelope)
  await waitForNetwork()
  const receivedSpace = bobEvents.find((event) => event.type === 'space')?.envelope
  assert.ok(receivedSpace, 'member receives the encrypted Space message over Peernet')
  const openedSpace = await openSpaceMessage({
    envelope: receivedSpace,
    spaceId,
    spaceKey,
    network,
    trustedCertificates: [alice.certificate]
  })
  assert.equal(openedSpace.text, 'Encrypted message for Space members')
  assert.ok(
    alicePeer.published.every(({ packet }) => !new TextDecoder().decode(packet).includes(openedSpace.text)),
    'Space plaintext is never published to Peernet'
  )
  aliceTransport.stop()
  bobTransport.stop()
})

test('encrypts direct messages to one approved device and rejects tampering or unapproved senders', async () => {
  const wallet = await generateAccount('chat-security-test-password', network)
  const sender = await setupDevice(wallet, 'sender-device')
  const recipient = await setupDevice(wallet, 'recipient-device')
  const envelope = await sealDirectMessage({
    id: 'message-1',
    text: 'Private message',
    sender: { account: sender.account, deviceId: sender.certificate.deviceId },
    senderCertificate: sender.certificate,
    senderSigningKey: sender.keys.signing.privateKey,
    recipient: { account: recipient.account, deviceId: recipient.certificate.deviceId, network },
    recipientCertificate: recipient.certificate,
    recipientEncryptionKey: recipient.keys.encryption.publicKey
  })

  const opened = await openDirectMessage({
    envelope,
    recipientAccount: recipient.account,
    recipientDeviceId: recipient.certificate.deviceId,
    recipientPrivateKey: recipient.keys.encryption.privateKey,
    network,
    trustedCertificates: [sender.certificate]
  })
  assert.equal(opened.text, 'Private message')
  assert.equal(opened.sender.deviceId, 'sender-device')

  const receipt = await createDeliveryReceipt({
    messageId: envelope.id,
    recipientCertificate: recipient.certificate,
    signingKey: recipient.keys.signing.privateKey
  })
  assert.equal(await verifyDeliveryReceipt(receipt, envelope), true)
  assert.equal(await verifyDeliveryReceipt({ ...receipt, recipientDeviceId: 'other-device' }, envelope), false)
  assert.equal(await verifyDeliveryReceipt({ ...receipt, network: 'leofcoin:mainnet' }, envelope), false)

  const inboxRequest = await createInboxRequest({
    certificate: recipient.certificate,
    signingKey: recipient.keys.signing.privateKey
  })
  assert.equal(await verifyChatInboxRequest(inboxRequest, network), true)
  assert.equal(await verifyChatInboxRequest({ ...inboxRequest, network: 'leofcoin:mainnet' }, network), false)
  assert.equal(
    await verifyChatInboxRequest({ ...inboxRequest, deviceId: 'another-device' }, network),
    false
  )

  await assert.rejects(
    openDirectMessage({
      envelope: { ...envelope, ciphertext: `${envelope.ciphertext.slice(0, -4)}AAAA` },
      recipientAccount: recipient.account,
      recipientDeviceId: recipient.certificate.deviceId,
      recipientPrivateKey: recipient.keys.encryption.privateKey,
      network,
      trustedCertificates: [sender.certificate]
    }),
    /signature is invalid/
  )
  await assert.rejects(
    openDirectMessage({
      envelope,
      recipientAccount: recipient.account,
      recipientDeviceId: recipient.certificate.deviceId,
      recipientPrivateKey: recipient.keys.encryption.privateKey,
      network,
      trustedCertificates: []
    }),
    /not approved/
  )
})

test('routes encrypted DMs through opt-in archives and deletes them after a signed receipt', async (t) => {
  const wallet = await generateAccount('chat-security-test-password', network)
  const sender = await setupDevice(wallet, 'sender-device')
  const archive = await setupDevice(wallet, 'archive-device')
  const recipient = await setupDevice(wallet, 'recipient-device')
  const senderPeer = createPeer('sender-peernet-id')
  const archivePeer = createPeer('archive-peernet-id')
  const recipientPeer = createPeer('recipient-peernet-id')
  const senderTransport = createChatTransport({
    peernet: senderPeer,
    network,
    storage: new MemoryStorage(),
    identityProvider: async () => sender
  })
  const archiveStorage = new MemoryStorage()
  const archiveTransport = createChatTransport({
    peernet: archivePeer,
    network,
    storage: archiveStorage,
    identityProvider: async () => archive
  })
  const recipientTransport = createChatTransport({
    peernet: recipientPeer,
    network,
    storage: new MemoryStorage(),
    identityProvider: async () => recipient
  })
  t.after(() => {
    senderTransport.stop()
    archiveTransport.stop()
    recipientTransport.stop()
  })

  const received = []
  recipientTransport.subscribe((event) => received.push(event))
  await Promise.all([senderTransport.start(), archiveTransport.start(), recipientTransport.start()])
  await archiveTransport.setArchiveEnabled(true)
  connectPeers(senderPeer, archivePeer)
  const envelope = await sealDirectMessage({
    id: 'offline-message',
    text: 'Store this until I return',
    sender: { account: sender.account, deviceId: sender.certificate.deviceId },
    senderCertificate: sender.certificate,
    senderSigningKey: sender.keys.signing.privateKey,
    recipient: { account: recipient.account, deviceId: recipient.certificate.deviceId, network },
    recipientCertificate: recipient.certificate,
    recipientEncryptionKey: recipient.keys.encryption.publicKey
  })

  await senderTransport.sendDirect(envelope)
  await waitForNetwork()
  assert.equal(archiveTransport.archiveCount, 1)
  assert.equal(recipientTransport.pendingCount, 0)
  assert.equal(received.length, 0)

  connectPeers(archivePeer, recipientPeer)
  assert.equal(await recipientTransport.requestInbox(), true)
  for (let attempt = 0; attempt < 20 && !received.length; attempt += 1) await waitForNetwork()
  assert.equal(received.filter(({ type }) => type === 'direct').length, 1)

  const receipt = await createDeliveryReceipt({
    messageId: envelope.id,
    recipientCertificate: recipient.certificate,
    signingKey: recipient.keys.signing.privateKey
  })
  await recipientTransport.acknowledgeDelivery(receipt)
  await waitForNetwork()
  assert.equal(archiveTransport.archiveCount, 0)
  assert.equal(senderTransport.pendingCount, 0)
  assert.equal(
    JSON.parse(archiveStorage.getItem(`${network}:leofcoin-chat-transport:v1`)).receipts[envelope.id].messageId,
    envelope.id
  )
})

test('H3 and unknown network profiles cannot fall through to classical chat or wallet identity', async () => {
  const account = 'synthetic-account'
  const candidates = ['leofcoin:pq-research-h3', 'leofcoin:pq-future', 'unknown']
  const touched = () => { throw new Error('Unexpected browser storage or account signer access') }
  const storage = { getItem: touched, setItem: touched }
  const peernet = { publish: touched, subscribe: touched, binaryArchiveVersion: 1, createArchiveMode: touched }
  const bytes = new Uint8Array(65)
  const unavailable = /Chat is unavailable/
  for (const network of candidates) {
    const device = { account, network, deviceId: 'test-device' }
    const certificate = { ...device, version: 1, encryptionKey: 'key', signingKey: 'key', signature: 'sig' }
    assert.equal(isSupportedChatNetwork(network), false)
    await assert.rejects(createDeviceKeys(network), unavailable)
    await assert.rejects(createDeviceCertificate({ ...device, keys: {
      encryption: { publicKey: bytes }, signing: { publicKey: bytes }
    }, signWithAccount: touched }), unavailable)
    await assert.rejects(signChat(network, undefined, bytes, 'direct'), unavailable)
    assert.equal(await verifyChat(network, bytes, bytes, bytes, 'direct'), false)
    assert.equal(await verifyDeviceCertificate(certificate, network), false)
    await assert.rejects(loadOrCreateChatDevice({ ...device, signWithAccount: touched,
      indexedDB: { open: touched } }), unavailable)
    await assert.rejects(listChatMessages(device, storage), unavailable)
    await assert.rejects(loadManagedChatSpaces(device, storage), unavailable)
    assert.throws(() => listChatFriends(network, account, storage), unavailable)
    assert.throws(() => createChatTransport({ network, peernet, storage, identityProvider: touched }), unavailable)
    assert.throws(() => new ChatSpaces({ device, send: touched }), unavailable)
    await assert.rejects(sealDirectMessage({ recipient: device }), unavailable)
    await assert.rejects(sealSpaceMessage({ certificate }), unavailable)
    if(network==='leofcoin:pq-research-h3')await assert.rejects(new IdentityController(network,{identity:{format:'leofcoin:pq-wallet-profile'}}).unlock('synthetic-password'), /Check your password/)
    else assert.throws(() => new IdentityController(network), /Unsupported wallet network/)
  }
  for (const network of [PQ_NETWORK, 'leofcoin:peach', 'leofcoin:mainnet']) {
    assert.equal(isSupportedChatNetwork(network), true)
  }
})
