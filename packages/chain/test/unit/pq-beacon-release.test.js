import assert from 'node:assert/strict'
import test from 'node:test'
import { createHash, randomBytes } from 'node:crypto'
import { PqIdentity, PQ_NETWORK } from '@leofcoin/lib/pq'
import { bytesToHex } from '@noble/hashes/utils.js'
import { PQ_BEACON_RELEASE_SCHEMA, PQ_BEACON_MAX_COMMITTEE, pqBeaconReleaseDigest,
  verifyPqBeaconReleaseCertificate } from '../../src/consensus/pq-beacon-release.ts'

const chainId = 'lfc:' + '12'.repeat(32)
const otherChain = 'lfc:' + '34'.repeat(32)
const hex = byte => byte.repeat(32)
const wideHex = byte => byte.repeat(64)
const digest = value => createHash('sha256').update(JSON.stringify(value)).digest()
const sorted = identities => identities.toSorted((a, b) => a.selectedAccount < b.selectedAccount ? -1 : 1)
const identity = (boundChain = chainId) => {
  const seed = randomBytes(64)
  try {
    const result = new PqIdentity(seed)
    result.bindChainId(boundChain)
    return result
  } finally { seed.fill(0) }
}
const fixture = t => {
  const signers = sorted(Array.from({ length: 4 }, () => identity()))
  const outsider = identity()
  t.after(() => { signers.forEach(signer => signer.destroy()); outsider.destroy() })
  const context = { network: PQ_NETWORK, chainId, sessionId: hex('56'), epoch: '2', round: '4',
    batchSize: 3, tau: wideHex('ab'), committee: signers.map(signer => signer.selectedAccount) }
  const output = wideHex('cd')
  const sign = async (ctx = context, participants = signers.slice(0, 3), result = output) => {
    const { network, chainId, sessionId, epoch, round, tau } = ctx
    return { schema: PQ_BEACON_RELEASE_SCHEMA, network, chainId, sessionId, epoch, round, tau, output: result,
      releases: await Promise.all(participants.map(async signer => ({ validator: signer.selectedAccount,
        signature: bytesToHex(await signer.sign(pqBeaconReleaseDigest(ctx, result))) }))) }
  }
  return { signers, outsider, context, output, sign }
}

test('three of four genuine ML-DSA-87 identities attest to one output, different quorum subsets agree', async t => {
  const { signers, context, sign, output } = fixture(t)
  const cert = await sign()
  assert.equal(verifyPqBeaconReleaseCertificate(context, cert), true)
  const otherQuorum = await sign(context, signers.slice(1))
  assert.equal(verifyPqBeaconReleaseCertificate(context, otherQuorum), true)
  assert.equal(cert.output, otherQuorum.output)
  // Independent canonical-preimage computation using the Node SHA256 implementation.
  const committeeHash = digest(['leofcoin:pq-beacon-committee:v1', PQ_NETWORK, chainId, context.sessionId, '3', context.committee]).toString('hex')
  assert.equal(bytesToHex(pqBeaconReleaseDigest(context, output)), digest([
    PQ_BEACON_RELEASE_SCHEMA, PQ_NETWORK, chainId, context.sessionId, committeeHash, '3', '2', '4', context.tau, output
  ]).toString('hex'))
})

test('below/above exact quorum, reordered, repeated, unknown and malformed signatures are rejected', async t => {
  const { signers, outsider, context, sign } = fixture(t)
  const cert = await sign()
  assert.equal(verifyPqBeaconReleaseCertificate(context, { ...cert, releases: cert.releases.slice(1) }), false)
  assert.equal(verifyPqBeaconReleaseCertificate(context, await sign(context, signers)), false)
  assert.equal(verifyPqBeaconReleaseCertificate(context, { ...cert, releases: cert.releases.toReversed() }), false)
  assert.equal(verifyPqBeaconReleaseCertificate(context, { ...cert, releases: [cert.releases[0], cert.releases[0], cert.releases[2]] }), false)
  assert.equal(verifyPqBeaconReleaseCertificate(context, await sign(context, sorted([signers[0],signers[1],outsider]))), false)
  for (const signature of [cert.releases[0].signature.slice(2), `00${cert.releases[0].signature}`, 'g'.repeat(cert.releases[0].signature.length),
    cert.releases[0].signature.toUpperCase(), '00'.repeat(4627), 'A'.repeat(128)]) {
    const releases = [{ validator: cert.releases[0].validator, signature }, ...cert.releases.slice(1)]
    assert.equal(verifyPqBeaconReleaseCertificate(context, { ...cert, releases }), false)
  }
  assert.equal(verifyPqBeaconReleaseCertificate(context, { ...cert, releases: [
    { ...cert.releases[0], signature: cert.releases[1].signature }, ...cert.releases.slice(1)] }), false)
})

test('cross-chain, session, epoch, round, dealer-set digest, output and membership substitution are rejected', async t => {
  const { signers, outsider, context, sign } = fixture(t)
  const cert = await sign()
  for (const delta of [ { network: 'leofcoin:peach' }, { chainId: otherChain }, { sessionId: hex('78') },
    { epoch: '1' }, { round: '5' }, { tau: wideHex('ef') }, { output: wideHex('10') }, { batchSize: 1 }, { fallback: true }]) {
    assert.equal(verifyPqBeaconReleaseCertificate(context, { ...cert, ...delta }), false)
  }
  for (const delta of [{ network: 'leofcoin:peach' }, { chainId: otherChain }, { sessionId: hex('78') },
    { epoch: '1', round: '3' }, { round: '5' }, { tau: wideHex('ef') }, { batchSize: 2 },
    { committee: sorted([...signers.slice(0,3), outsider]).map(signer => signer.selectedAccount) }]) {
    const modifiedContext = { ...context, ...delta }
    // Change all corresponding proof fields as well; old signatures still must fail.
    const modifiedProof = { ...cert, ...Object.fromEntries(Object.entries(delta).filter(([field]) => field in cert)) }
    assert.equal(verifyPqBeaconReleaseCertificate(modifiedContext, modifiedProof), false)
  }
  assert.equal(verifyPqBeaconReleaseCertificate(context, { ...cert, releases: cert.releases.map(release => ({ ...release, signature: '00'.repeat(4627) })) }), false)
})

test('wrong chain signing context cannot authenticate a correctly formed proof', async t => {
  const { context, signers, output } = fixture(t)
  // Derive the same public key with a fresh fixture seed but bind it to a different chain.
  const seed = randomBytes(64)
  let correct, wrong
  try {
    correct = new PqIdentity(seed); correct.bindChainId(chainId)
    wrong = new PqIdentity(seed); wrong.bindChainId(otherChain)
  } finally { seed.fill(0) }
  t.after(() => { correct.destroy(); wrong.destroy() })
  const committee = sorted([correct, ...signers.slice(0,3)]).map(signer => signer.selectedAccount)
  const trusted = { ...context, committee }
  const { network, chainId: chain, sessionId, epoch, round, tau } = trusted
  const proof = { schema: PQ_BEACON_RELEASE_SCHEMA, network, chainId: chain, sessionId, epoch, round, tau, output,
    releases: await Promise.all(sorted([wrong, ...signers.slice(0,2)]).map(async signer => ({ validator: signer.selectedAccount,
      signature: bytesToHex(await signer.sign(pqBeaconReleaseDigest(trusted, output))) }))) }
  assert.equal(verifyPqBeaconReleaseCertificate(trusted, proof), false)
})

test('canonical and bounded independently supplied context and proof shape are enforced', async t => {
  const { context, sign, output } = fixture(t)
  const cert = await sign()
  for (const value of [undefined, null, [], {}, 'bad', { ...cert, releases: Array(500).fill(cert.releases[0]) }]) {
    assert.equal(verifyPqBeaconReleaseCertificate(context, value), false)
  }
  for (const delta of [{ epoch: 2 }, { epoch: '02' }, { round: '0' }, { round: '04' }, { round: '4\n' }, { epoch: '2\n' }, { round: ' 4' }, { round: '18446744073709551616' },
    { round: '3' }, { round: '7' }, { batchSize: 0 }, { batchSize: Infinity }, { batchSize: 0xffffffff + 1 },
    { sessionId: hex('AB') }, { tau: 'a'.repeat(65) }, { chainId: 'legacy' }, { committee: context.committee.toReversed() },
    { committee: context.committee.slice(1) }, { committee: Array(PQ_BEACON_MAX_COMMITTEE + 1).fill(context.committee[0]) },
    { committee: [context.committee[0], context.committee[0], ...context.committee.slice(2)] },
    { committee: ['legacy-address', ...context.committee.slice(1)] }]) {
    const modified = { ...context, ...delta }
    assert.throws(() => pqBeaconReleaseDigest(modified, output))
    assert.equal(verifyPqBeaconReleaseCertificate(modified, cert), false)
  }
  assert.throws(() => pqBeaconReleaseDigest(context, 'ABC'))
  assert.throws(() => pqBeaconReleaseDigest(context, hex('cd')))
  assert.equal(verifyPqBeaconReleaseCertificate(context, { ...cert, output: hex('cd') }), false)
  assert.equal(verifyPqBeaconReleaseCertificate(context, { ...cert, releases: [{ ...cert.releases[0], extra: true }, ...cert.releases.slice(1)] }), false)
})

// n=7, t=2, so the exact quorum is five; membership is not inferred from proof count.
test('seven-member committee uses five distinct releases, never four', async t => {
  const signers = sorted(Array.from({ length: 7 }, () => identity()))
  t.after(() => signers.forEach(signer => signer.destroy()))
  const context = { network: PQ_NETWORK, chainId, sessionId: hex('56'), epoch: '1', round: '1',
    batchSize: 1, tau: wideHex('ab'), committee: signers.map(signer => signer.selectedAccount) }
  const output = wideHex('cd')
  const { network, sessionId, epoch, round, tau } = context
  const signatures = await Promise.all(signers.map(async signer => ({ validator: signer.selectedAccount,
    signature: bytesToHex(await signer.sign(pqBeaconReleaseDigest(context, output))) })))
  const proof = { schema: PQ_BEACON_RELEASE_SCHEMA, network, chainId, sessionId, epoch, round, tau, output, releases: signatures.slice(0,5) }
  assert.equal(verifyPqBeaconReleaseCertificate(context, proof), true)
  assert.equal(verifyPqBeaconReleaseCertificate(context, { ...proof, releases: signatures.slice(0,4) }), false)
  assert.equal(verifyPqBeaconReleaseCertificate(context, { ...proof, releases: signatures.slice(0,6) }), false)
})
