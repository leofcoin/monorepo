import assert from 'node:assert/strict'
import test from 'node:test'
import { PqIdentity, PQ_NETWORK } from '@leofcoin/lib/pq'
import { signTransaction } from '@leofcoin/lib'
import { toBase58 } from '@vandeurenglenn/typed-array-utils'
import { beaconMessage } from '../../exports/beacon.js'
import { encryptBeaconShare, decryptBeaconShare } from '../../exports/beacon-envelope.js'
import { BeaconRound } from '../../exports/beacon-round.js'
import { persistPublicBeaconEpoch, loadPublicBeaconEpoch, persistPrivateBeaconEpoch, loadPrivateBeaconEpoch,
  restoreBeaconLifecycle } from '../../exports/beacon-lifecycle.js'
import { signBeaconActivationMessage, verifyBeaconActivationMessage, verifyBeaconCommitmentMessage,
  verifyBeaconShareMessage } from '../../exports/beacon-wire.js'

const blocked = /legacy.*beacon.*test network/i
const forbiddenNetworks = [PQ_NETWORK, 'leofcoin:mainnet', 'mainnet', 'leofcoin:future']
const forbiddenStore = new Proxy({}, { get() { throw new Error('beacon store must not be accessed') } })
const forbiddenSigner = () => { throw new Error('beacon signer must not be accessed') }

test('classical beacon round and encrypted share APIs reject PQ, mainnet, and unknown network names before crypto', async () => {
  for (const network of forbiddenNetworks) {
    assert.throws(() => beaconMessage(network, 1n, 0n, new Uint8Array(96)), blocked)
    assert.throws(() => new BeaconRound(network, {}, 0n, new Uint8Array(96)), blocked)
    await assert.rejects(() => encryptBeaconShare(1n, new Uint8Array(33), network, 1n, 'a', 'b', forbiddenSigner), blocked)
    await assert.rejects(() => decryptBeaconShare({ ephemeralPublicKey: new Uint8Array(33), nonce: new Uint8Array(12),
      ciphertext: new Uint8Array(48) }, new Uint8Array(32), network, 1n, 'a', 'b'), blocked)
  }
})

test('classical beacon persistence is unavailable on PQ, mainnet, and unknown networks before state or signer access', async () => {
  for (const network of forbiddenNetworks) {
    await assert.rejects(() => persistPublicBeaconEpoch(forbiddenStore, network, {}), blocked)
    await assert.rejects(() => loadPublicBeaconEpoch(forbiddenStore, network, 1n), blocked)
    await assert.rejects(() => persistPrivateBeaconEpoch(forbiddenStore, network, 'a', { epoch: 1n }, forbiddenSigner), blocked)
    await assert.rejects(() => loadPrivateBeaconEpoch(forbiddenStore, network, 'a', 1n, forbiddenSigner), blocked)
    await assert.rejects(() => restoreBeaconLifecycle(forbiddenStore, forbiddenStore, network, 'a', 1, 10, forbiddenSigner), blocked)
  }
})

test('a valid PQ signature must not authenticate a classical beacon activation or other beacon message', async () => {
  const identity = new PqIdentity(new Uint8Array(64).fill(91))
  const chainId = 'lfc:' + '12'.repeat(32)
  identity.bindChainId(chainId)
  try {
    const from = identity.selectedAccount
    const configDigest = toBase58(new Uint8Array(32))
    const activation = { epoch: 1n, configDigest, from }
    const signature = (await signTransaction({ from, to: 'validators', method: 'beacon:activation',
      params: ['1', configDigest], timestamp: 0 }, identity)).signature
    await assert.rejects(() => signBeaconActivationMessage('validators', activation, identity), blocked)
    for (const network of forbiddenNetworks) {
      assert.equal(await verifyBeaconActivationMessage('validators', { ...activation, signature }, network, chainId), false)
      assert.equal(await verifyBeaconCommitmentMessage('validators', { from, epoch: 1n, participant: 1n,
        threshold: 2n, commitments: [toBase58(new Uint8Array(48)), toBase58(new Uint8Array(48))], signature }, network, chainId), false)
      assert.equal(await verifyBeaconShareMessage('validators', { from, epoch: 1n, participant: 1n,
        round: 0n, signatureShare: toBase58(new Uint8Array(96)), signature }, network, chainId), false)
    }
  } finally { identity.destroy() }
})
