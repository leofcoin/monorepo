import assert from 'node:assert/strict'
import test from 'node:test'

import MultiWallet from '@leofcoin/multi-wallet'
import { createTransactionHash } from '@leofcoin/lib'
import { verifyIdentityDigest } from '@leofcoin/lib/identity-signature'
import { PqIdentity, PQ_NETWORK } from '@leofcoin/lib/pq'
import { bls12_381 as bls } from '@noble/curves/bls12-381.js'
import { toBase58 } from '@vandeurenglenn/typed-array-utils'
import { signBeaconRound } from '../../src/consensus/beacon.ts'

import {
  signBeaconActivationMessage,
  signBeaconCommitmentMessage,
  signBeaconShareMessage,
  validateBeaconActivationData,
  validateBeaconCommitmentData,
  validateBeaconShareData,
  verifyBeaconActivationMessage,
  verifyBeaconCommitmentMessage,
  verifyBeaconShareMessage
} from '../../src/consensus/beacon-wire.ts'

const identity = async () => {
  const wallet = new MultiWallet('leofcoin')
  await wallet.generate('test BIP39 passphrase')
  return (await wallet.account(0)).external(0)
}

test('authenticates every public DKG commitment field', async () => {
  const signer = await identity()
  const message = {
    epoch: 3n,
    threshold: 2n,
    participant: 1n,
    from: await signer.address,
    commitments: [11n, 13n].map(value => toBase58(bls.G1.Point.BASE.multiply(value).toBytes(true)))
  }
  const signature = await signBeaconCommitmentMessage('validators', message, signer)
  assert.equal(await verifyBeaconCommitmentMessage('validators', { ...message, signature }, 'leofcoin'), true)
  assert.equal(
    await verifyBeaconCommitmentMessage('validators', { ...message, epoch: 4n, signature }, 'leofcoin'),
    false
  )
})

test('authenticates and bounds threshold signature shares', async () => {
  const signer = await identity()
  const message = {
    epoch: 3n,
    round: 9n,
    participant: 1n,
    from: await signer.address,
    signatureShare: toBase58(signBeaconRound(11n, new Uint8Array([1, 2, 3])))
  }
  const signature = await signBeaconShareMessage('validators', message, signer)
  assert.equal(await verifyBeaconShareMessage('validators', { ...message, signature }, 'leofcoin'), true)
  assert.equal(await verifyBeaconShareMessage('validators', { ...message, round: 10n, signature }, 'leofcoin'), false)
  assert.equal(validateBeaconShareData({ ...message, signatureShare: 'bad' }), false)
  assert.equal(validateBeaconCommitmentData({ ...message, threshold: 2n, commitments: [] }), false)
})

test('authenticates an epoch activation config digest', async () => {
  const signer = await identity()
  const message = {
    epoch: 7n,
    configDigest: toBase58(new Uint8Array(32).fill(9)),
    from: await signer.address
  }
  const signature = await signBeaconActivationMessage('validators', message, signer)
  assert.equal(await verifyBeaconActivationMessage('validators', { ...message, signature }, 'leofcoin'), true)
  assert.equal(
    await verifyBeaconActivationMessage('validators', { ...message, epoch: 8n, signature }, 'leofcoin'),
    false
  )
  assert.equal(validateBeaconActivationData({ ...message, configDigest: 'bad' }), false)
})

test('PQ network rejects authenticated classical DKG commitments and shares', async () => {
  const signer = new PqIdentity(new Uint8Array(64).fill(27))
  const chainId = `lfc:${'12'.repeat(32)}`
  signer.bindChainId(chainId)
  try {
    const commitment = {
      epoch: 3n, threshold: 2n, participant: 1n, from: signer.selectedAccount,
      commitments: [11n, 13n].map(value => toBase58(bls.G1.Point.BASE.multiply(value).toBytes(true)))
    }
    const share = {
      epoch: 3n, round: 9n, participant: 1n, from: signer.selectedAccount,
      signatureShare: toBase58(signBeaconRound(11n, new Uint8Array([1, 2, 3])))
    }
    const commitmentSignature = await signBeaconCommitmentMessage('validators', commitment, signer)
    const shareSignature = await signBeaconShareMessage('validators', share, signer)
    const commitmentHash = await createTransactionHash({
      from: commitment.from, to: 'validators', method: 'beacon:commitment',
      params: [String(commitment.epoch), String(commitment.threshold), String(commitment.participant), ...commitment.commitments],
      timestamp: 0
    })
    const shareHash = await createTransactionHash({
      from: share.from, to: 'validators', method: 'beacon:share',
      params: [String(share.epoch), String(share.round), String(share.participant), share.signatureShare],
      timestamp: 0
    })
    assert.equal(await verifyIdentityDigest(commitment.from, commitmentSignature, commitmentHash, PQ_NETWORK, chainId), true)
    assert.equal(await verifyIdentityDigest(share.from, shareSignature, shareHash, PQ_NETWORK, chainId), true)
    assert.equal(await verifyBeaconCommitmentMessage('validators',
      { ...commitment, signature: commitmentSignature }, PQ_NETWORK, chainId), false)
    assert.equal(await verifyBeaconShareMessage('validators',
      { ...share, signature: shareSignature }, PQ_NETWORK, chainId), false)
  } finally { signer.destroy() }
})
