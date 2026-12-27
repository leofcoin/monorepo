import assert from 'node:assert/strict'
import test from 'node:test'
import { randomBytes } from 'node:crypto'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PqIdentity, PQ_NETWORK } from '@leofcoin/lib/pq'
import { createPqGenesis } from '@leofcoin/lib/pq-genesis'
import { signConsensusMessage, verifyConsensusMessage } from '../../src/consensus/signature.ts'
import { signBeaconActivationMessage, verifyBeaconActivationMessage } from '../../exports/beacon-wire.js'
import { chainDiscoveryOptions } from '../../exports/star-namespace.js'
import { toBase58 } from '@vandeurenglenn/typed-array-utils'

const run = promisify(execFile)
const chainId = 'lfc:' + '12'.repeat(32)
const otherId = 'lfc:' + '34'.repeat(32)

test('all consensus vote kinds enforce PQ context and type separation; legacy beacon signing is blocked', async () => {
  const identity = new PqIdentity(randomBytes(64))
  identity.bindChainId(chainId)
  try {
    const message = { from: identity.selectedAccount, blockHash: 'block', index: 0n, round: 0n }
    for (const type of ['proposal', 'prevote', 'precommit']) {
      const signature = await signConsensusMessage('validators', type, message, identity)
      const signed = { ...message, signature }
      assert.equal(await verifyConsensusMessage('validators', type, signed, PQ_NETWORK, chainId), true)
      assert.equal(await verifyConsensusMessage('validators', type, signed, PQ_NETWORK, otherId), false)
      assert.equal(await verifyConsensusMessage('validators', type, signed, 'leofcoin', chainId), false)
      assert.equal(await verifyConsensusMessage('validators', type, { ...signed, round: 1n }, PQ_NETWORK, chainId), false)
      assert.equal(await verifyConsensusMessage('foreign', type, signed, PQ_NETWORK, chainId), false)
      assert.equal(await verifyConsensusMessage('validators', type === 'prevote' ? 'precommit' : 'prevote',
        signed, PQ_NETWORK, chainId), false)
    }
    const activation = { epoch: 1n, configDigest: toBase58(new Uint8Array(32)), from: identity.selectedAccount }
    await assert.rejects(() => signBeaconActivationMessage('validators', activation, identity), /Legacy BLS beacon/)
    assert.equal(await verifyBeaconActivationMessage('validators', activation, PQ_NETWORK, chainId), false)
  } finally { identity.destroy() }
})

test('PQ discovery validates the bundle, defaults to no stars and rejects public bootstrap/foreign genesis', async () => {
  const identity = new PqIdentity(randomBytes(64))
  try {
    await assert.rejects(chainDiscoveryOptions({ network: PQ_NETWORK }), /requires a genesis bundle/)
    const genesis = await createPqGenesis({ creator: identity.selectedAccount, target: '100', initial: '100',
      allocations: [{ address: identity.selectedAccount, amount: '100' }] })
    const config = await chainDiscoveryOptions({ network: PQ_NETWORK, genesis })
    assert.deepEqual(config.stars, [])
    assert.equal(config.chainId, genesis.chainId)
    assert.equal(config.protocolVersion,'0.12.0')
    await assert.rejects(chainDiscoveryOptions({network:PQ_NETWORK,genesis,protocolVersion:'0.11.0'}),/version mismatch/)
    await assert.rejects(chainDiscoveryOptions({ network: PQ_NETWORK, genesis, stars: ['wss://star.leofcoin.org'] }), /local/)
    await assert.rejects(chainDiscoveryOptions({ network: PQ_NETWORK, genesis, chainId: otherId }), /genesis/)
    await assert.rejects(chainDiscoveryOptions({ network: 'leofcoin:peach', genesis }), /forbidden/)
    await assert.rejects(chainDiscoveryOptions({network:PQ_NETWORK,genesis,pqDiscoveryDirectory:{}}),/pq-tls/)
    await assert.rejects(chainDiscoveryOptions({network:'leofcoin:peach',pqDiscoveryDirectory:{}}),/pq-tls/)
    const native={network:PQ_NETWORK,genesis,stars:[],routingId:'fixture-routing',transport:{kind:'pq-tls',pqTls:{}}}
    await assert.rejects(chainDiscoveryOptions({...native,pqDiscoveryDirectory:{namespace:{network:'foreign',protocolVersion:'0.12.0',chainId:genesis.chainId},assertCurrentCertificate(){}}}),/validated private chain namespace/)
    const directory={namespace:{network:'e0e759e2-3f0b-4d6b-9bb6-b547f655545b:pq',protocolVersion:'0.12.0',chainId:genesis.chainId},assertCurrentCertificate(){}}
    assert.equal((await chainDiscoveryOptions({...native,pqDiscoveryDirectory:directory})).pqDiscoveryDirectory,directory)
  } finally { identity.destroy() }
})

test('real PQ node commits through votes/producer proof, restores, replays, and refuses conflicting roots', { timeout: 100000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'leofcoin-pq-'))
  const seed = randomBytes(64)
  try {
    for (const mode of ['create', 'restore', 'replay', 'conflict', 'missing-finality', 'bad-proof']) {
      try {
        const { stdout } = await run(process.execPath, ['test/pq-runtime-smoke.js', mode], {
          cwd: new URL('../..', import.meta.url),
          env: { ...process.env, LEOFCOIN_PQ_TEST_ROOT: root, LEOFCOIN_PQ_TEST_SEED: seed.toString('hex') },
          timeout: 30000, maxBuffer: 1024 * 1024
        })
        assert.match(stdout, mode === 'conflict' ? /PQ_CONFLICT_REJECTED/
          : mode === 'bad-proof' ? /PQ_BAD_PROOF_REJECTED/ : mode === 'missing-finality' ? /PQ_MISSING_FINALITY_REJECTED/ : /PQ_RUNTIME_OK/)
      } catch (error) {
        // Public diagnostics only; never include the child environment/seed.
        throw new Error(`PQ ${mode} failed:\n${error.stdout ?? ''}\n${error.stderr ?? ''}`)
      }
    }
  } finally { seed.fill(0); await rm(root, { recursive: true, force: true }) }
})


test('single PQ validator resumes each interrupted non-nil signing decision', {timeout:140000}, async()=>{
  for(const phase of ['proposal','prevote','precommit']){
    const root=await mkdtemp(join(tmpdir(),'leofcoin-pq-reservation-')),seed=randomBytes(64)
    try{
      for(const mode of ['interrupt-'+phase,'resume-'+phase]){
        try{
          const {stdout}=await run(process.execPath,['test/pq-runtime-smoke.js',mode],{
            cwd:new URL('../..',import.meta.url),
            env:{...process.env,LEOFCOIN_PQ_TEST_ROOT:root,LEOFCOIN_PQ_TEST_SEED:seed.toString('hex')},
            timeout:30000,maxBuffer:1024*1024
          })
          assert.match(stdout,mode.startsWith('interrupt')?/PQ_RESERVATION_INTERRUPTED/:/PQ_RUNTIME_OK/)
        }catch(error){throw new Error(`PQ ${mode} failed:
${error.stdout??''}
${error.stderr??''}`)}
      }
    }finally{seed.fill(0);await rm(root,{recursive:true,force:true})}
  }
})
