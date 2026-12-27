import { createDeviceCertificate, createDeviceKeys, verifyDeviceCertificate, validChatStorageKey, validateDeviceKeyPairs, CHAT_SUITE, requiresPqChatAccount } from './chat-security.js'
import { encodeWire, decodeWire } from '@leofcoin/binary'

const DATABASE_NAME = 'leofcoin-chat-devices-pq-v2'
const DATABASE_VERSION = 3
const STORE_NAME = 'devices'
const SPACE_STORE_NAME = 'spaces'
const LARGE_STATE_STORE_NAME = 'encrypted-state'
const MAX_MANAGED_SPACE_BYTES = 16 * 1024 * 1024
const MAX_LARGE_STATE_STRING = 48 * 1024 * 1024
const KNOWN_DEVICES_LIMIT = 200
const KNOWN_DEVICE_CACHE_MAX_CHARS = 512 * 1024
const CHAT_HISTORY_LIMIT = 2_000
const encoder = new TextEncoder()
const decoder = new TextDecoder()

function knownDevicesKey(network, chainId) {
  return `${network}:${chainId ?? ''}:chat-known-devices:v2`
}

function friendsKey(network, account) {
  return `${network}:chat-friends:v2:${account}`
}

function historyIndexKey(device) {
  return `${device.network}:${device.chainId ?? ''}:chat-history:v2:${device.account}:${device.deviceId}:index`
}

function historyMessageKey(device, messageId) {
  return `${device.network}:${device.chainId ?? ''}:chat-history:v2:${device.account}:${device.deviceId}:message:${messageId}`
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

function validateChatMessage(message) {
  if (
    !message ||
    typeof message.id !== 'string' ||
    !message.id ||
    typeof message.sender !== 'string' ||
    typeof message.text !== 'string' ||
    message.text.length > 4_000 ||
    !Number.isFinite(message.timestamp) ||
    typeof message.outgoing !== 'boolean' ||
    (message.channelId !== undefined && (!message.spaceId || typeof message.channelId !== 'string' ||
      !/^[A-Za-z0-9_-]{1,80}$/.test(message.channelId))) ||
    !(typeof message.conversationId === 'string' && message.conversationId) &&
      !(typeof message.spaceId === 'string' && message.spaceId)
  )
    throw new Error('Chat history contains an invalid message.')
  return message
}

function openDatabase(indexedDB) {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(DATABASE_NAME, DATABASE_VERSION)
    request.onupgradeneeded = () => {
      if (!request.result.objectStoreNames.contains(STORE_NAME))
        request.result.createObjectStore(STORE_NAME, { keyPath: 'id' })
      if (!request.result.objectStoreNames.contains(SPACE_STORE_NAME))
        request.result.createObjectStore(SPACE_STORE_NAME, { keyPath: 'id' })
      if (!request.result.objectStoreNames.contains(LARGE_STATE_STORE_NAME))
        request.result.createObjectStore(LARGE_STATE_STORE_NAME, { keyPath: 'id' })
    }
    request.onerror = () => reject(request.error || new Error('Could not open secure chat device storage.'))
    request.onsuccess = () => resolve(request.result)
  })
}

function requestValue(request) {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result)
    request.onerror = () => reject(request.error || new Error('Could not access secure chat device storage.'))
  })
}

function createDeviceId() {
  return Array.from(crypto.getRandomValues(new Uint8Array(16)), (byte) => byte.toString(16).padStart(2, '0')).join('')
}

async function readDevice(database, id) {
  const transaction = database.transaction(STORE_NAME, 'readonly')
  const record = await requestValue(transaction.objectStore(STORE_NAME).get(id))
  await new Promise((resolve, reject) => {
    transaction.oncomplete = resolve
    transaction.onerror = () => reject(transaction.error || new Error('Could not read the chat device identity.'))
    transaction.onabort = () => reject(transaction.error || new Error('Chat device identity read was aborted.'))
  })
  return record
}

async function addDevice(database, record) {
  return new Promise((resolve, reject) => {
    const transaction = database.transaction(STORE_NAME, 'readwrite')
    transaction.objectStore(STORE_NAME).add(record)
    transaction.oncomplete = () => resolve(true)
    transaction.onerror = () => {
      if (transaction.error?.name === 'ConstraintError') resolve(false)
      else reject(transaction.error || new Error('Could not save the chat device identity.'))
    }
    transaction.onabort = () => reject(transaction.error || new Error('Chat device identity save was aborted.'))
  })
}

async function updateDevice(database, record) {
  return new Promise((resolve, reject) => {
    const transaction = database.transaction(STORE_NAME, 'readwrite')
    transaction.objectStore(STORE_NAME).put(record)
    transaction.oncomplete = () => resolve(true)
    transaction.onerror = () => reject(transaction.error || new Error('Could not update the chat device identity.'))
    transaction.onabort = () => reject(transaction.error || new Error('Chat device identity update was aborted.'))
  })
}

function transactionComplete(transaction, message) {
  return new Promise((resolve, reject) => {
    transaction.oncomplete = resolve
    transaction.onerror = () => reject(transaction.error || new Error(message))
    transaction.onabort = () => reject(transaction.error || new Error(`${message} (aborted)`))
  })
}

async function deriveLocalSpaceKey(device) {
  const key = device?.keys?.storageKey
  if (!validChatStorageKey(key)) throw Error('A local PQ chat AES-256 storage key is required.')
  return key
}

async function deriveLocalChatHistoryKey(device) {
  return deriveLocalSpaceKey(device)
}

function deviceKeyAad(record, role) {
  return encoder.encode(JSON.stringify([CHAT_SUITE, record.network, record.chainId ?? '', record.account,
    record.deviceId, role]))
}

// Persist encrypted private key bytes alongside a nonextractable wrapping key;
// do not save raw ML-DSA or ML-KEM key bytes in IndexedDB/localStorage.
async function wrapDevice(record) {
  const { keys, ...metadata } = record
  if (!validChatStorageKey(keys?.wrappingKey) || !validChatStorageKey(keys?.storageKey))
    throw Error('Local chat key storage is invalid.')
  const storedKeys = { storageKey: keys.storageKey, wrappingKey: keys.wrappingKey }
  for (const role of ['encryption', 'signing']) {
    const iv = crypto.getRandomValues(new Uint8Array(12))
    const ciphertext = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv,
      additionalData: deviceKeyAad(record, role) }, keys.wrappingKey, keys[role].privateKey))
    storedKeys[role] = { publicKey: keys[role].publicKey, iv, ciphertext }
  }
  return { ...metadata, keys: storedKeys }
}

async function unwrapDevice(record) {
  const { keys, ...metadata } = record
  if (!validChatStorageKey(keys?.wrappingKey) || !validChatStorageKey(keys?.storageKey))
    throw Error('Saved PQ chat keys are invalid.')
  const deviceKeys = { storageKey: keys.storageKey, wrappingKey: keys.wrappingKey }
  for (const role of ['encryption', 'signing']) {
    const { iv, ciphertext, publicKey } = keys[role]
    const privateKey = new Uint8Array(await crypto.subtle.decrypt({ name: 'AES-GCM', iv,
      additionalData: deviceKeyAad(record, role) }, keys.wrappingKey, ciphertext))
    // The certificate's public values are account-signed; do not trust separate
    // unauthenticated stored key data if the persisted record has diverged.
    if (encodeBase64(publicKey) !== record.certificate[`${role}Key`]) throw Error('Saved chat public key differs from certificate.')
    deviceKeys[role] = { publicKey, privateKey }
  }
  if (!validateDeviceKeyPairs(deviceKeys)) {
    deviceKeys.encryption.privateKey.fill(0); deviceKeys.signing.privateKey.fill(0)
    throw Error('Saved chat private keys do not match their public keys.')
  }
  return { ...metadata, keys: deviceKeys }
}

// PQ certificates and encrypted membership updates are much larger than v1.
// Keep large encrypted records in IndexedDB rather than exhausting the small
// synchronous localStorage quota. No old record is migrated or removed.
export function createChatStateStorage(indexedDB = globalThis.indexedDB) {
  return {
    async getItem(id) {
      if (!indexedDB) throw Error('IndexedDB is required for PQ chat state.')
      const database = await openDatabase(indexedDB)
      try {
        const transaction = database.transaction(LARGE_STATE_STORE_NAME, 'readonly')
        const complete = transactionComplete(transaction, 'Could not load encrypted chat state.')
        const record = await requestValue(transaction.objectStore(LARGE_STATE_STORE_NAME).get(id))
        await complete
        if (!record) return null
        if (typeof record.value !== 'string' || record.value.length > MAX_LARGE_STATE_STRING)
          throw Error('Saved encrypted chat state exceeds its byte limit.')
        return record.value
      } finally { database.close() }
    },
    async setItem(id, value) {
      if (!indexedDB) throw Error('IndexedDB is required for PQ chat state.')
      if (typeof value !== 'string' || value.length > MAX_LARGE_STATE_STRING)
        throw Error('Encrypted chat state exceeds its byte limit.')
      const database = await openDatabase(indexedDB)
      try {
        const transaction = database.transaction(LARGE_STATE_STORE_NAME, 'readwrite')
        const complete = transactionComplete(transaction, 'Could not persist encrypted chat state.')
        transaction.objectStore(LARGE_STATE_STORE_NAME).put({ id, value })
        await complete
      } finally { database.close() }
    }
  }
}

export function managedSpacesStorageKey(device) {
  return `${device.network}:${device.chainId ?? ''}:chat-managed-spaces:v2:${device.account}:${device.deviceId}`
}

// Membership, invitation records and group keys are encrypted, not UI preferences.
export async function loadManagedChatSpaces(device, storage = createChatStateStorage()) {
  const id = managedSpacesStorageKey(device)
  const value = await storage.getItem(id)
  if (value === null) return []
  if (value.length > 4 * Math.ceil(MAX_MANAGED_SPACE_BYTES / 3) + 128) throw new Error('Saved Space management data is too large.')
  const record = JSON.parse(value)
  const key = await deriveLocalChatHistoryKey(device)
  const plaintext = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: decodeBase64(record.iv),
    additionalData: encoder.encode(id) }, key, decodeBase64(record.ciphertext))
  const states = decodeWire('space-storage', new Uint8Array(plaintext), { maxBytes: MAX_MANAGED_SPACE_BYTES })
  if (!Array.isArray(states) || states.length > 20) throw new Error('Saved Space management data is invalid.')
  return states
}

export async function saveManagedChatSpaces(device, states, storage = createChatStateStorage()) {
  if (!Array.isArray(states) || states.length > 20) throw new Error('At most 20 managed Spaces can be saved.')
  const body = encodeWire('space-storage', states, { maxBytes: MAX_MANAGED_SPACE_BYTES })
  if (body.byteLength > MAX_MANAGED_SPACE_BYTES) throw new Error('Saved Space management data is too large.')
  const key = await deriveLocalChatHistoryKey(device)
  const id = managedSpacesStorageKey(device)
  const iv = crypto.getRandomValues(new Uint8Array(12))
  const ciphertext = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv,
    additionalData: encoder.encode(id) }, key, body))
  await storage.setItem(id, JSON.stringify({ iv: encodeBase64(iv), ciphertext: encodeBase64(ciphertext) }))
}

export async function listChatMessages(device, storage = globalThis.localStorage) {
  if (!device?.account || !device.network || !device.deviceId)
    throw new Error('A local chat device is required to read message history.')
  if (!storage || typeof storage.getItem !== 'function')
    throw new Error('Encrypted chat history storage is unavailable.')
  const indexValue = storage.getItem(historyIndexKey(device))
  if (indexValue === null) return []
  const ids = JSON.parse(indexValue)
  if (!Array.isArray(ids) || ids.some((id) => typeof id !== 'string' || !id))
    throw new Error('Saved chat history index is invalid.')
  const key = await deriveLocalChatHistoryKey(device)
  const messages = []
  for (const id of ids) {
    const encodedRecord = storage.getItem(historyMessageKey(device, id))
    if (encodedRecord === null) throw new Error(`Saved chat message ${id} is missing.`)
    const record = JSON.parse(encodedRecord)
    if (typeof record?.iv !== 'string' || typeof record?.ciphertext !== 'string')
      throw new Error(`Saved chat message ${id} is invalid.`)
    const additionalData = encoder.encode(`${device.network}:${device.chainId ?? ''}:${device.account}:${device.deviceId}:${id}`)
    const plaintext = await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv: decodeBase64(record.iv), additionalData },
      key,
      decodeBase64(record.ciphertext)
    )
    const message = validateChatMessage(JSON.parse(decoder.decode(plaintext)))
    if (message.id !== id) throw new Error(`Saved chat message ${id} has a mismatched identity.`)
    messages.push(message)
  }
  return messages.sort((left, right) => left.timestamp - right.timestamp)
}

export async function saveChatMessage(device, message, storage = globalThis.localStorage) {
  if (!device?.account || !device.network || !device.deviceId)
    throw new Error('A local chat device is required to save message history.')
  if (
    !storage ||
    typeof storage.getItem !== 'function' ||
    typeof storage.setItem !== 'function' ||
    typeof storage.removeItem !== 'function'
  )
    throw new Error('Encrypted chat history storage is unavailable.')
  validateChatMessage(message)
  const key = await deriveLocalChatHistoryKey(device)
  const iv = crypto.getRandomValues(new Uint8Array(12))
  const additionalData = encoder.encode(
    `${device.network}:${device.chainId ?? ''}:${device.account}:${device.deviceId}:${message.id}`
  )
  const ciphertext = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv, additionalData },
    key,
    encoder.encode(JSON.stringify(message))
  )
  const recordKey = historyMessageKey(device, message.id)
  storage.setItem(recordKey, JSON.stringify({
    iv: encodeBase64(iv),
    ciphertext: encodeBase64(new Uint8Array(ciphertext))
  }))

  const indexKey = historyIndexKey(device)
  const storedIndex = storage.getItem(indexKey)
  const ids = storedIndex === null ? [] : JSON.parse(storedIndex)
  if (!Array.isArray(ids) || ids.some((id) => typeof id !== 'string' || !id))
    throw new Error('Saved chat history index is invalid.')
  const updatedIds = [...ids.filter((id) => id !== message.id), message.id]
  const removedIds = updatedIds.splice(0, Math.max(0, updatedIds.length - CHAT_HISTORY_LIMIT))
  for (const id of removedIds) storage.removeItem(historyMessageKey(device, id))
  storage.setItem(indexKey, JSON.stringify(updatedIds))
  return message
}

async function readSpace(database, id) {
  const transaction = database.transaction(SPACE_STORE_NAME, 'readonly')
  const record = await requestValue(transaction.objectStore(SPACE_STORE_NAME).get(id))
  await transactionComplete(transaction, 'Could not read the saved Space.')
  return record
}

async function readSpaces(database) {
  const transaction = database.transaction(SPACE_STORE_NAME, 'readonly')
  const records = await requestValue(transaction.objectStore(SPACE_STORE_NAME).getAll())
  await transactionComplete(transaction, 'Could not read saved Spaces.')
  return records
}

async function writeSpace(database, record) {
  return new Promise((resolve, reject) => {
    const transaction = database.transaction(SPACE_STORE_NAME, 'readwrite')
    transaction.objectStore(SPACE_STORE_NAME).put(record)
    transaction.oncomplete = () => resolve(true)
    transaction.onerror = () => reject(transaction.error || new Error('Could not save the Space.'))
    transaction.onabort = () => reject(transaction.error || new Error('Space save was aborted.'))
  })
}

export async function loadOrCreateChatDevice({
  account,
  network,
  chainId,
  peerId = account,
  signWithAccount,
  indexedDB = globalThis.indexedDB
}) {
  if (!account || !network || typeof signWithAccount !== 'function')
    throw new Error('Account, network and unlocked wallet signer are required.')
  if (!indexedDB) throw new Error('Secure browser storage is unavailable for chat device keys.')
  if (requiresPqChatAccount(network) && typeof chainId !== 'string') throw Error('A validated PQ chain ID is required for chat setup.')
  const id = `${network}:${chainId ?? ''}:${account}`
  const database = await openDatabase(indexedDB)

  try {
    const existing = await readDevice(database, id)
    if (existing) {
      if (!(await verifyDeviceCertificate(existing.certificate, network, chainId)))
        throw new Error('The saved chat device certificate is invalid.')
      if (
        existing.account !== account ||
        existing.network !== network || existing.chainId !== chainId ||
        existing.certificate.account !== account ||
        existing.certificate.network !== network ||
        existing.certificate.deviceId !== existing.deviceId
      )
        throw new Error('The saved chat device identity does not match this wallet and network.')
      const device = await unwrapDevice(existing)
      if (existing.certificate.peerId === peerId) return device
      const certificate = await createDeviceCertificate({
        account,
        network,
        chainId,
        deviceId: existing.deviceId,
        peerId,
        keys: device.keys,
        signWithAccount
      })
      const migrated = { ...existing, peerId, certificate }
      await updateDevice(database, migrated)
      return { ...device, peerId, certificate }
    }

    const deviceId = createDeviceId()
    const keys = await createDeviceKeys()
    const certificate = await createDeviceCertificate({ account, network, chainId, deviceId, peerId, keys, signWithAccount })
    const record = { id, account, network, chainId, peerId, deviceId, keys, certificate }
    if (await addDevice(database, await wrapDevice(record))) return record

    const concurrentRecord = await readDevice(database, id)
    if (
      !concurrentRecord ||
      !(await verifyDeviceCertificate(concurrentRecord.certificate, network, chainId)) ||
      concurrentRecord.certificate.account !== account || concurrentRecord.chainId !== chainId ||
      concurrentRecord.certificate.deviceId !== concurrentRecord.deviceId
    )
      throw new Error('A concurrent chat-device registration produced an invalid identity.')
    return unwrapDevice(concurrentRecord)
  } finally {
    database.close()
  }
}

export async function saveChatDeviceCertificate(certificate, indexedDB = globalThis.indexedDB) {
  if (!certificate?.account || !certificate.network || !certificate.deviceId)
    throw new Error('A valid chat device certificate is required.')
  if (!indexedDB) throw new Error('Secure browser storage is unavailable for chat device keys.')
  const database = await openDatabase(indexedDB)
  try {
    const id = `${certificate.network}:${certificate.chainId ?? ''}:${certificate.account}`
    const record = await readDevice(database, id)
    if (!record || record.deviceId !== certificate.deviceId ||
      !(await verifyDeviceCertificate(certificate, record.network, record.chainId)) ||
      certificate.encryptionKey !== record.certificate.encryptionKey || certificate.signingKey !== record.certificate.signingKey)
      throw new Error('The approved certificate does not match this saved device.')
    await updateDevice(database, { ...record, certificate })
    return certificate
  } finally {
    database.close()
  }
}

export async function saveChatSpace(
  { account, network, spaceId, name, ownerAccount, keyBytes },
  device,
  indexedDB = globalThis.indexedDB
) {
  if (
    !account ||
    !network ||
    !spaceId ||
    !name ||
    name.length > 80 ||
    !ownerAccount ||
    !(keyBytes instanceof Uint8Array) ||
    keyBytes.length !== 32 ||
    device?.account !== account ||
    device?.network !== network
  )
    throw new Error('A valid Space identity, name and key are required.')
  if (!indexedDB) throw new Error('Secure browser storage is unavailable for chat Spaces.')
  const id = `${network}:${device.chainId ?? ''}:${account}:${spaceId}`
  const database = await openDatabase(indexedDB)
  try {
    const existing = await readSpace(database, id)
    if (existing) {
      const spaces = await listChatSpaces(account, network, device, indexedDB)
      const saved = spaces.find((space) => space.spaceId === spaceId)
      if (!saved || saved.ownerAccount !== ownerAccount || saved.name !== name)
        throw new Error('This Space ID is already registered with different details.')
      if (saved.keyBytes.some((byte, index) => byte !== keyBytes[index]))
        throw new Error('This Space ID is already registered with a different encryption key.')
      return saved
    }
    const key = await deriveLocalSpaceKey(device)
    const iv = crypto.getRandomValues(new Uint8Array(12))
    const ciphertext = new Uint8Array(
      await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, keyBytes)
    )
    const record = {
      id,
      account,
      network,
      chainId: device.chainId,
      spaceId,
      name,
      ownerAccount,
      iv,
      ciphertext
    }
    await writeSpace(database, record)
    return { ...record, keyBytes }
  } finally {
    database.close()
  }
}

export async function listChatSpaces(account, network, device, indexedDB = globalThis.indexedDB) {
  if (!account || !network || device?.account !== account || device?.network !== network)
    throw new Error('A matching chat device is required to load Spaces.')
  if (!indexedDB) throw new Error('Secure browser storage is unavailable for chat Spaces.')
  const database = await openDatabase(indexedDB)
  try {
    const records = await readSpaces(database)
    const localRecords = records.filter((record) => record.account === account && record.network === network && record.chainId === device.chainId)
    const key = await deriveLocalSpaceKey(device)
    return await Promise.all(
      localRecords.map(async (record) => ({
        ...record,
        keyBytes: new Uint8Array(
          await crypto.subtle.decrypt(
            { name: 'AES-GCM', iv: record.iv },
            key,
            record.ciphertext
          )
        )
      }))
    )
  } finally {
    database.close()
  }
}

export function listTrustedChatDevices(storage = globalThis.localStorage, network, account, chainId) {
  if (!storage || typeof storage.getItem !== 'function') throw new Error('Chat device preferences are unavailable.')
  if (!network || !account) throw new Error('Network and wallet address are required.')
  const value = storage.getItem(`${network}:${chainId ?? ''}:chat-trusted-devices:v2:${account}`)
  if (value === null) return []
  const parsed = JSON.parse(value)
  if (!Array.isArray(parsed) || parsed.some((certificate) => certificate?.account !== account || certificate.network !== network || certificate.chainId !== chainId))
    throw new Error('Saved trusted chat devices are invalid.')
  return parsed
}

export function trustChatDevice(certificate, storage = globalThis.localStorage) {
  if (!storage || typeof storage.getItem !== 'function' || typeof storage.setItem !== 'function')
    throw new Error('Chat device preferences are unavailable.')
  if (!certificate?.account || !certificate.network || !certificate.deviceId)
    throw new Error('A valid chat device certificate is required.')
  const key = `${certificate.network}:${certificate.chainId ?? ''}:chat-trusted-devices:v2:${certificate.account}`
  const saved = storage.getItem(key)
  const devices = saved === null ? [] : JSON.parse(saved)
  if (!Array.isArray(devices)) throw new Error('Saved trusted chat devices are invalid.')
  if (
    !devices.some(
      (device) =>
        device.deviceId === certificate.deviceId &&
        device.signingKey === certificate.signingKey &&
        device.encryptionKey === certificate.encryptionKey
    )
  )
    devices.push(certificate)
  storage.setItem(key, JSON.stringify(devices))
  return devices
}

export function listKnownChatDevices(network, storage = globalThis.localStorage, chainId) {
  if (!storage || typeof storage.getItem !== 'function') throw new Error('Chat device preferences are unavailable.')
  if (!network) throw new Error('A chat network is required.')
  const value = storage.getItem(knownDevicesKey(network, chainId))
  if (value === null) return []
  const devices = JSON.parse(value)
  if (
    !Array.isArray(devices) ||
    devices.some((device) => device?.network !== network || device.chainId !== chainId || !device.account || !device.deviceId)
  )
    throw new Error('Saved known chat devices are invalid.')
  return devices
}

export function rememberChatDevice(certificate, storage = globalThis.localStorage) {
  if (!storage || typeof storage.getItem !== 'function' || typeof storage.setItem !== 'function')
    throw new Error('Chat device preferences are unavailable.')
  if (!certificate?.account || !certificate.network || !certificate.deviceId)
    throw new Error('A valid chat device certificate is required.')
  const key = knownDevicesKey(certificate.network, certificate.chainId)
  const saved = storage.getItem(key)
  const devices = saved === null ? [] : JSON.parse(saved)
  if (!Array.isArray(devices)) throw new Error('Saved known chat devices are invalid.')
  const index = devices.findIndex(
    (device) => device.account === certificate.account && device.deviceId === certificate.deviceId
  )
  if (index === -1) devices.push(certificate)
  else devices[index] = certificate
  if (devices.length > KNOWN_DEVICES_LIMIT) devices.splice(0, devices.length - KNOWN_DEVICES_LIMIT)
  // Discovery is an expendable cache, unlike trusted-device approvals.
  while (JSON.stringify(devices).length > KNOWN_DEVICE_CACHE_MAX_CHARS && devices.length > 1) devices.shift()
  storage.setItem(key, JSON.stringify(devices))
  return devices
}

export function listChatFriends(network, account, storage = globalThis.localStorage) {
  if (!storage || typeof storage.getItem !== 'function') throw new Error('Chat friend preferences are unavailable.')
  if (!network || !account) throw new Error('Network and wallet address are required.')
  const value = storage.getItem(friendsKey(network, account))
  if (value === null) return []
  const friends = JSON.parse(value)
  if (!Array.isArray(friends) || friends.some((friend) => typeof friend !== 'string' || !friend.trim()))
    throw new Error('Saved chat friends are invalid.')
  return friends
}

export function addChatFriend(
  network,
  account,
  friendPeerId,
  storage = globalThis.localStorage,
  ownPeerId = account
) {
  if (!storage || typeof storage.getItem !== 'function' || typeof storage.setItem !== 'function')
    throw new Error('Chat friend preferences are unavailable.')
  if (!network || !account || typeof friendPeerId !== 'string' || !friendPeerId.trim())
    throw new Error('Network, wallet address and friend Peernet ID are required.')
  const friend = friendPeerId.trim()
  if (friend === ownPeerId || friend === account) throw new Error('You cannot add your own account as a friend.')
  const friends = listChatFriends(network, account, storage)
  if (!friends.includes(friend)) friends.push(friend)
  storage.setItem(friendsKey(network, account), JSON.stringify(friends))
  return friends
}
