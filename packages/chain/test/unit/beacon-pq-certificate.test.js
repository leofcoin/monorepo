import assert from 'node:assert/strict'
import test from 'node:test'
import { bls12_381 as bls } from '@noble/curves/bls12-381.js'
import { toBase58 } from '@vandeurenglenn/typed-array-utils'
import { PqIdentity, PQ_NETWORK } from '@leofcoin/lib/pq'
import { beaconEpochDigest } from '../../exports/beacon-epoch.js'
import { BeaconLifecycle, loadPublicBeaconEpoch, persistPublicBeaconEpoch, restoreBeaconLifecycle } from '../../exports/beacon-lifecycle.js'
import { signBeaconActivationMessage } from '../../src/consensus/beacon-wire.ts'
import { verifyPqBeaconActivationCertificate } from '../../exports/beacon-certificate.js'

const chainId = `lfc:${'12'.repeat(32)}`
const validatorsAddress = 'validators'
const commitment = toBase58(bls.G1.Point.BASE.toBytes(true))

test('PQ certificates require trusted membership and valid chain-bound quorum signatures', async () => {
  const identities = Array.from({ length: 5 }, (_, i) => new PqIdentity(new Uint8Array(64).fill(i + 1)))
  identities.forEach(identity => identity.bindChainId(chainId))
  try {
    const validators = identities.slice(0, 4).map(identity => identity.selectedAccount)
    const config = {
      epoch: 2n, threshold: 3, validators,
      dealers: validators.map(validator => ({ validator, commitments: [commitment, commitment, commitment] }))
    }
    const snapshot = { epoch: 2n, validators: [...validators] }
    const digest = beaconEpochDigest(config)
    const certificate = await Promise.all(identities.slice(0, 3).map(async identity => {
      const vote = { epoch: 2n, configDigest: digest, from: identity.selectedAccount }
      return { ...vote, signature: await signBeaconActivationMessage(validatorsAddress, vote, identity) }
    }))
    const input = { config, certificate }
    const verify = (value = input, state = snapshot, address = validatorsAddress, chain = chainId) =>
      verifyPqBeaconActivationCertificate(address, chain, state, value)

    const result = await verify()
    assert.ok(result)
    let written = false
    await assert.rejects(persistPublicBeaconEpoch({ put: async () => { written = true } },
      PQ_NETWORK, result, chainId), /verified certificates/)
    assert.equal(written, false)
    await assert.rejects(persistPublicBeaconEpoch({ put: async () => { written = true } },
      'leofcoin', result), /post-quantum beacon/)
    for (const network of [undefined, 'leofcoin', PQ_NETWORK]) {
      const lifecycle = new BeaconLifecycle(10, network)
      assert.throws(() => lifecycle.stage(result), /post-quantum beacon/)
      assert.throws(() => lifecycle.restore(result), /post-quantum beacon/)
      assert.equal(lifecycle.advance(20), undefined)
    }
    const oldConfig = {
      epoch: 1n, threshold: 2, validators: ['a', 'b'],
      dealers: ['a', 'b'].map(validator => ({ validator, commitments: [commitment, commitment] }))
    }
    const oldDigest = beaconEpochDigest(oldConfig)
    const old = {
      config: oldConfig, certificate: ['a', 'b'].map(from =>
        ({ epoch: 1n, from, configDigest: oldDigest, signature: 'classical-signature' }))
    }
    const lifecycle = new BeaconLifecycle(10, 'leofcoin')
    lifecycle.stage(old)
    assert.equal(lifecycle.advance(10).config.epoch, 1n)
    assert.throws(() => lifecycle.stage(result), /post-quantum beacon/)
    assert.throws(() => lifecycle.restore(result), /post-quantum beacon/)
    assert.equal(lifecycle.advance(20).config.epoch, 1n)
    const key = 'beacon/public/leofcoin/2'
    const persisted = new TextEncoder().encode(JSON.stringify(result,
      (_, value) => typeof value === 'bigint' ? `${value}n` : value))
    const publicStore = {
      has: async candidate => candidate === key,
      get: async () => persisted,
      keys: async () => [key]
    }
    await assert.rejects(loadPublicBeaconEpoch(publicStore, 'leofcoin', 2n), /post-quantum beacon/)
    await assert.rejects(restoreBeaconLifecycle(publicStore, {}, 'leofcoin',
      'validator', 20, 10, async () => new Uint8Array(64)), /post-quantum beacon/)
    assert.equal(Object.isFrozen(result.config.dealers[0].commitments), true)
    assert.equal(Object.isFrozen(result.certificate[0]), true)
    assert.equal(await verify(input, { ...snapshot, validators: [...validators].reverse() }) !== undefined, true)
    assert.equal(await verify({ ...input, certificate: certificate.slice(0, 2) }), undefined)
    assert.equal(await verify({ ...input, certificate: [certificate[0], certificate[0], certificate[1]] }), undefined)
    assert.equal(await verify({ ...input, certificate: [...certificate, certificate[0], certificate[1]] }), undefined)
    assert.equal(await verify(input, { ...snapshot, epoch: 3n }), undefined)
    assert.equal(await verify(input, { ...snapshot, validators: [validators[0], validators[0], ...validators.slice(2)] }), undefined)
    assert.equal(await verify(input, { ...snapshot, validators: [...validators.slice(0, 3), identities[4].selectedAccount] }), undefined)
    assert.equal(await verify(input, snapshot, 'other-contract'), undefined)
    assert.equal(await verify(input, snapshot, validatorsAddress, `lfc:${'34'.repeat(32)}`), undefined)
    assert.equal(await verify(input, snapshot, validatorsAddress, 'invalid'), undefined)
    assert.equal(await verify(null), undefined)
    assert.equal(await verify(input, null), undefined)
    assert.equal(await verify(input, { ...snapshot, validators: [Symbol(), ...validators.slice(1)] }), undefined)
    assert.equal(await verify({ ...input, config: null }), undefined)
    const oversizedEpoch = 0x10000000000000000n
    assert.equal(await verify({ ...input, config: { ...config, epoch: oversizedEpoch } },
      { ...snapshot, epoch: oversizedEpoch }), undefined)
    assert.equal(await verify({ ...input, certificate: [{ ...certificate[0], signature: certificate[1].signature }, ...certificate.slice(1)] }), undefined)
    assert.equal(await verify({ ...input, certificate: [{ ...certificate[0], epoch: 3n }, ...certificate.slice(1)] }), undefined)
    assert.equal(await verify({ ...input, certificate: [{ ...certificate[0], configDigest: 'forged' }, ...certificate.slice(1)] }), undefined)
    assert.equal(await verify({ ...input, certificate: [{ ...certificate[0], from: identities[4].selectedAccount }, ...certificate.slice(1)] }), undefined)
    assert.equal(await verify({ ...input, config: { ...config, epoch: 3n } }), undefined)
    const changedCommitment = toBase58(bls.G1.Point.BASE.multiply(2n).toBytes(true))
    assert.equal(await verify({ ...input, config: { ...config, dealers: [
      { ...config.dealers[0], commitments: [changedCommitment, commitment, commitment] }, ...config.dealers.slice(1)
    ] } }), undefined)
    const unexpected = new Error('unexpected vote access failure')
    const brokenVote = { ...certificate[0], get signature() { throw unexpected } }
    await assert.rejects(verify({ ...input, certificate: [brokenVote, ...certificate.slice(1)] }),
      error => error === unexpected)

    // A quorum signed by an attacker-controlled config must not choose its own membership.
    const hostileValidators = [validators[0], identities[4].selectedAccount]
    const hostile = {
      epoch: 2n, threshold: 2, validators: hostileValidators,
      dealers: hostileValidators.map(validator => ({ validator, commitments: [commitment, commitment] }))
    }
    const hostileDigest = beaconEpochDigest(hostile)
    const hostileCertificate = await Promise.all([identities[0], identities[4]].map(async identity => {
      const vote = { epoch: 2n, configDigest: hostileDigest, from: identity.selectedAccount }
      return { ...vote, signature: await signBeaconActivationMessage(validatorsAddress, vote, identity) }
    }))
    assert.equal(await verify({ config: hostile, certificate: hostileCertificate }), undefined)

    // Inputs modified while verification is pending cannot change its result.
    const pending = verify()
    config.validators[0] = identities[4].selectedAccount
    config.dealers[0].commitments[0] = changedCommitment
    certificate[0].signature = 'tampered'
    const detached = await pending
    assert.ok(detached)
    assert.equal(detached.certificate[0].signature, result.certificate[0].signature)
    assert.deepEqual(detached.config.validators, result.config.validators)
    assert.deepEqual(detached.config.dealers, result.config.dealers)
  } finally {
    identities.forEach(identity => identity.destroy())
  }
})
