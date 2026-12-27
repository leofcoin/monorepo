import assert from 'node:assert/strict'
import test from 'node:test'
import { PqIdentity } from '@leofcoin/lib/pq'
import { ml_kem1024 } from '@noble/post-quantum/ml-kem.js'
import { ml_dsa87 } from '@noble/post-quantum/ml-dsa.js'
import { encodeWire, decodeWire } from '@leofcoin/binary'
import {
  CHAT_VERSION, CHAT_SUITE, MAX_CHAT_PACKET_BYTES, approveDevice, createDeviceCertificate, createDeviceKeys,
  createDeliveryReceipt, createInboxRequest, isTrustedChatDevice, openDirectMessage, openSpaceMessage,
  sealDirectMessage, sealSpaceMessage, validateDeviceKeyPairs, verifyChatInboxRequest, verifyDeliveryReceipt,
  verifyDeviceCertificate, verifyDirectEnvelope, verifySpaceEnvelope
} from '../src/controllers/chat-security.js'
import { ChatSpaces, parseSpaceInvitation, spaceInvitationLink, spaceChannels, canReceiveSpaceMessage } from '../src/controllers/chat-spaces.js'
import { createChatTransport } from '../src/controllers/chat-transport.js'
import { loadOrCreateChatDevice, saveChatDeviceCertificate, loadManagedChatSpaces, saveManagedChatSpaces } from '../src/controllers/chat-device-store.js'
const network = 'leofcoin:pq', chainId = 'lfc:' + '12'.repeat(32), otherChain = 'lfc:' + '34'.repeat(32)
const fromBase64 = value => new Uint8Array(Buffer.from(value, 'base64'))
const mutateBase64 = value => { const bytes = fromBase64(value); bytes[0] ^= 1; return Buffer.from(bytes).toString('base64') }
class MemoryStorage {
  values = new Map()
  async getItem(key) { return this.values.get(key) ?? null }
  async setItem(key, value) { if (this.fail) throw new Error('injected quota failure'); this.values.set(key, value) }
  removeItem(key) { this.values.delete(key) }
}
async function device(index, identity) {
  identity ??= new PqIdentity(new Uint8Array(64).fill(index))
  identity.bindChainId(chainId)
  const account = identity.selectedAccount, deviceId = 'device-' + index, keys = await createDeviceKeys()
  const certificate = await createDeviceCertificate({ account, network, chainId, deviceId,
    peerId: `peer-${index}`, keys, signWithAccount: hash => identity.sign(hash) })
  return { account, deviceId, network, chainId, keys, certificate, signingKey: keys.signing.privateKey, identity }
}
const seal = (sender, recipient, text = 'Private PQ text') => sealDirectMessage({
  id: crypto.randomUUID(), text, sender, senderCertificate: sender.certificate,
  senderSigningKey: sender.signingKey, recipient, recipientCertificate: recipient.certificate,
  recipientEncryptionKey: recipient.keys.encryption.publicKey, chainId
})
const open = (envelope, sender, recipient, context = chainId) => openDirectMessage({
  envelope, recipientAccount: recipient.account, recipientDeviceId: recipient.deviceId,
  recipientPrivateKey: recipient.keys.encryption.privateKey,
  network, chainId: context, trustedCertificates: [sender.certificate]
})

test('PQ certificates require trusted chain context, canonical PQ account proof, exact lengths and no downgrade', async () => {
  const alice = await device(1)
  assert.equal(alice.certificate.version, CHAT_VERSION)
  assert.equal(alice.certificate.suite, CHAT_SUITE)
  assert.equal(fromBase64(alice.certificate.encryptionKey).length, ml_kem1024.lengths.publicKey)
  assert.equal(fromBase64(alice.certificate.signingKey).length, ml_dsa87.lengths.publicKey)
  assert.equal(await verifyDeviceCertificate(alice.certificate, network, chainId), true)
  assert.equal(await verifyDeviceCertificate(alice.certificate, network), false)
  assert.equal(await verifyDeviceCertificate(alice.certificate, network, otherChain), false)
  assert.equal(await verifyDeviceCertificate({...alice.certificate, version: 1}, network, chainId), false)
  assert.equal(await verifyDeviceCertificate({...alice.certificate, suite: 'legacy'}, network, chainId), false)
  assert.equal(await verifyDeviceCertificate({...alice.certificate, signingKey: mutateBase64(alice.certificate.signingKey)}, network, chainId), false)
  assert.equal(await verifyDeviceCertificate({...alice.certificate, signature: alice.certificate.signature.slice(4)}, network, chainId), false)
  assert.equal(await verifyDeviceCertificate({...alice.certificate, chainId: otherChain}, network, otherChain), false)
  await assert.rejects(createDeviceCertificate({ account:'classical-wallet', network:'leofcoin:mainnet', chainId,
    deviceId:'test', keys:alice.keys, signWithAccount:hash=>alice.identity.sign(hash) }), /canonical PQ address/)
  await assert.rejects(createDeviceCertificate({ account:alice.account, network, deviceId:'test',
    keys:alice.keys, signWithAccount:hash=>alice.identity.sign(hash) }), /Invalid chain ID/)
  assert.equal(validateDeviceKeyPairs(alice.keys), true)
  assert.equal(validateDeviceKeyPairs({...alice.keys, encryption:{...alice.keys.encryption, publicKey: crypto.getRandomValues(new Uint8Array(1568))}}), false)
})

test('PQ DMs, receipts, approvals, inbox requests and Space messages use strict authenticated domains', async () => {
  const alice = await device(2), bob = await device(3), second = await device(4, alice.identity)
  const envelope = await seal(alice, bob)
  assert.equal(fromBase64(envelope.kemCiphertext).length, ml_kem1024.lengths.cipherText)
  assert.equal(fromBase64(envelope.signature).length, ml_dsa87.lengths.signature)
  assert.equal(Object.hasOwn(envelope, 'ephemeralPublicKey'), false)
  assert.equal(await verifyDirectEnvelope(envelope, network, chainId), true)
  assert.equal(await verifyDirectEnvelope(envelope, network, otherChain), false)
  assert.equal(await verifyDirectEnvelope({...envelope, kemCiphertext:mutateBase64(envelope.kemCiphertext)}, network, chainId), false)
  assert.equal(await verifyDirectEnvelope({...envelope, iv:mutateBase64(envelope.iv)}, network, chainId), false)
  assert.equal(await verifyDirectEnvelope({...envelope, ciphertext:mutateBase64(envelope.ciphertext)}, network, chainId), false)
  assert.equal(await verifyDirectEnvelope({...envelope, signature:envelope.signature.slice(4)}, network, chainId), false)
  assert.equal(await verifyDirectEnvelope({...envelope, version:1}, network, chainId), false)
  assert.equal((await open(envelope, alice, bob)).text, 'Private PQ text')
  await assert.rejects(open(envelope, alice, bob, otherChain), /certificate/)
  await assert.rejects(open(envelope, alice, {...bob, keys:second.keys}))
  const again = await seal(alice,bob)
  assert.notEqual(again.kemCiphertext, envelope.kemCiphertext)
  const receipt = await createDeliveryReceipt({ messageId:envelope.id, recipientCertificate:bob.certificate, signingKey:bob.signingKey })
  assert.equal(await verifyDeliveryReceipt(receipt,envelope,chainId),true)
  assert.equal(await verifyDeliveryReceipt(receipt,envelope,otherChain),false)
  assert.equal(await verifyDeliveryReceipt({...receipt, signature:envelope.signature},envelope,chainId),false)
  const inbox = await createInboxRequest({ certificate:bob.certificate, signingKey:bob.signingKey })
  assert.equal(await verifyChatInboxRequest(inbox,network,chainId),true)
  assert.equal(await verifyChatInboxRequest({...inbox, signature:receipt.signature},network,chainId),false)
  const approved = {...second.certificate, approval:await approveDevice({ existingCertificate:alice.certificate,
    existingSigningKey:alice.signingKey, newCertificate:second.certificate, chainId })}
  assert.equal(await isTrustedChatDevice(second.certificate,[alice.certificate],network,chainId),false)
  assert.equal(await isTrustedChatDevice(approved,[alice.certificate],network,chainId),true)
  assert.equal(await isTrustedChatDevice({...approved, approval:{...approved.approval,signature:receipt.signature}},[alice.certificate],network,chainId),false)
  const spaceKey = crypto.getRandomValues(new Uint8Array(32))
  const space = await sealSpaceMessage({ id:'space-message',spaceId:'space',text:'PQ space', sender:alice,
    certificate:alice.certificate, signingKey:alice.signingKey, spaceKey, chainId })
  assert.equal(await verifySpaceEnvelope(space,network,chainId),true)
  assert.equal(await verifySpaceEnvelope({...space,signature:envelope.signature},network,chainId),false)
  assert.equal((await openSpaceMessage({ envelope:space,spaceId:'space',spaceKey,network,chainId,trustedCertificates:[alice.certificate] })).text,'PQ space')
})

async function participant(index) {
  const who = await device(index), storage = new MemoryStorage(), outgoing = []
  const options = { device:who, send:async envelope=>outgoing.push(envelope),
    load:()=>loadManagedChatSpaces(who,storage),save:states=>saveManagedChatSpaces(who,states,storage) }
  const manager = new ChatSpaces(options); await manager.refresh()
  return {who,storage,outgoing,options,manager}
}
async function deliver(from,to) {
  for (const envelope of from.outgoing.splice(0)) {
    if (envelope.recipientAccount !== to.who.account) { from.outgoing.push(envelope); continue }
    const opened = await open(envelope, from.who, to.who)
    await to.manager.receive(opened.control,envelope.senderCertificate)
  }
}

test('eight full-PQ account Space members and signed invitations fit bounded envelopes and persist encrypted state', async () => {
  const owner = await participant(7)
  const id = await owner.manager.create('Post-quantum Space')
  const invite = await owner.manager.createInvitation(id)
  const link = spaceInvitationLink(invite, 'https://node.example/monorepo/')
  assert.ok(link.length > 2000, 'full signed PQ invite cannot be represented by one QR code')
  assert.equal((await parseSpaceInvitation(link,network,{chainId})).spaceId,id)
  await assert.rejects(parseSpaceInvitation(link,network,{chainId:otherChain}), /signature/)
  const others = []
  for (let index=8;index<15;index++) {
    const next = await participant(index); others.push(next)
    await next.manager.requestJoin(invite); await deliver(next,owner)
    const request = owner.manager.spaces[0].requests.at(-1)
    await owner.manager.approve(id,request.requestId)
    for (const envelope of owner.outgoing) {
      assert.ok(encodeWire('chat',{version:2,id:'packet',network,payload:{envelope}}).byteLength < MAX_CHAT_PACKET_BYTES,
        'full PQ roster has bounded outer packet including certificate proofs')
    }
    for (const member of others) await deliver(owner,member)
  }
  assert.equal(owner.manager.spaces[0].manifest.members.length,8)
  for (const member of others) assert.equal(member.manager.spaces[0].manifest.members.length,8)
  await owner.manager.changeChannel(id,{action:'create',name:'post-quantum'})
  for (const member of others) await deliver(owner,member)
  assert.equal(spaceChannels(others[0].manager.spaces[0]).some(channel=>channel.name==='post-quantum'),true)
  const persisted = new ChatSpaces(owner.options); await persisted.refresh()
  assert.deepEqual(persisted.spaces,owner.manager.spaces)
  assert.equal(JSON.stringify([...owner.storage.values]).includes('Post-quantum Space'),false)
  const removed = others[0]
  await owner.manager.remove(id,removed.who.account)
  for (const member of others) await deliver(owner,member)
  assert.equal(removed.manager.spaces[0].status,'removed')
  assert.equal(removed.manager.spaces[0].keyBytes,null)
  assert.equal(owner.manager.spaces[0].manifest.members.length,7)
})

test('PQ transport refuses legacy topics/adapters and does not mark failed durable writes pending', async t => {
  const alice=await device(15),bob=await device(16), storage=new MemoryStorage(), packets=[], subscriptions=[]
  const peernet={id:'synthetic',binaryArchiveVersion:1,createArchiveMode(){throw Error('Legacy archive must not initialize')},
    async subscribe(topic,handler){subscriptions.push({topic,handler});return()=>{}},
    async publish(topic,value){packets.push({topic,value});return true}}
  assert.throws(()=>createChatTransport({ network,peernet,storage,identityProvider:()=>alice }),/chain context/)
  const transport=createChatTransport({ network,chainId,peernet,storage,identityProvider:()=>alice })
  await transport.start();t.after(()=>transport.stop())
  assert.equal(subscriptions[0].topic,`leofcoin:chat:v2:${network}:${chainId}`)
  const envelope=await seal(alice,bob)
  storage.fail=true
  await assert.rejects(transport.sendDirect(envelope), /quota/)
  assert.equal(transport.hasPendingMessage(envelope.id),false)
  storage.fail=false
  await transport.sendDirect(envelope)
  assert.equal(transport.hasPendingMessage(envelope.id),true)
  assert.ok(packets.some(({value})=>decodeWire('chat',value).payload.envelope?.id===envelope.id))
  await assert.rejects(transport.sendDirect({...envelope,version:1}),/invalid/)
})

// A minimal synthetic IndexedDB API: records are structured-cloned just like
// browser IndexedDB, so CryptoKeys remain nonextractable after a reload. No
// real browser, existing storage, wallet or network is accessed in this test.
function fakeIndexedDB() {
  const stores = new Map()
  const database = {
    objectStoreNames: { contains: name=>stores.has(name) },
    createObjectStore(name) {stores.set(name,new Map())}, close(){},
    transaction(name) {
      const records=stores.get(name), tx={ error:undefined }
      const complete=()=>setTimeout(()=>tx.oncomplete?.(),0)
      tx.objectStore=()=>({
        get(id){const request={};setTimeout(()=>{request.result=structuredClone(records.get(id));request.onsuccess?.();complete()},0);return request},
        add(value){records.set(value.id,structuredClone(value));complete()},
        put(value){records.set(value.id,structuredClone(value));complete()},
        getAll(){const request={};setTimeout(()=>{request.result=structuredClone([...records.values()]);request.onsuccess?.();complete()},0);return request}
      })
      return tx
    }
  }
  let first=true
  return {stores,open(){const request={result:database};setTimeout(()=>{if(first){first=false;request.onupgradeneeded?.()}request.onsuccess?.()},0);return request}}
}

test('PQ key storage wraps secrets and reloads authenticated device keys without silently downgrading', async () => {
  const identity=new PqIdentity(new Uint8Array(64).fill(17));identity.bindChainId(chainId)
  const indexedDB=fakeIndexedDB(), options={account:identity.selectedAccount,network,chainId,
    signWithAccount:hash=>identity.sign(hash),peerId:'synthetic-peer',indexedDB}
  const first=await loadOrCreateChatDevice(options)
  const persisted=[...indexedDB.stores.get('devices').values()][0]
  assert.equal(persisted.keys.encryption.privateKey,undefined)
  assert.equal(persisted.keys.signing.privateKey,undefined)
  assert.ok(persisted.keys.encryption.ciphertext instanceof Uint8Array)
  assert.equal(persisted.keys.storageKey.extractable,false)
  const reloaded=await loadOrCreateChatDevice(options)
  assert.equal(reloaded.deviceId,first.deviceId)
  assert.deepEqual(reloaded.keys.signing.privateKey,first.keys.signing.privateKey)
  assert.equal(validateDeviceKeyPairs(reloaded.keys),true)
  const newPeer=await loadOrCreateChatDevice({...options,peerId:'new-synthetic-peer'})
  assert.equal(newPeer.deviceId,first.deviceId)
  assert.equal(newPeer.certificate.peerId,'new-synthetic-peer')
  assert.equal(await verifyDeviceCertificate(newPeer.certificate,network,chainId),true)
  await assert.rejects(saveChatDeviceCertificate({...newPeer.certificate,version:1},indexedDB),/does not match/)
  const tampered=[...indexedDB.stores.get('devices').values()][0]
  tampered.keys.signing.ciphertext[0]^=1
  indexedDB.stores.get('devices').set(tampered.id,tampered)
  await assert.rejects(loadOrCreateChatDevice({...options,peerId:'new-synthetic-peer'}))
})
