import assert from 'node:assert/strict'
import test from 'node:test'
import ts from 'typescript'
import { BinaryFormat, BlockMessage, LastBlockMessage } from '@leofcoin/messages'
import { ResolveError } from '@leofcoin/errors'
import { methods } from '../helpers/canonical-state-harness.js'
import { appendKnownBlockHints, decodeKnownBlockHints } from '../../src/helpers/known-blocks.ts'
import { decodeResponsePayload } from '../../src/helpers/response.ts'
import { resolveLastBlockMessage } from '../../src/helpers/last-block.ts'

const proto = (name, schema) => class extends BinaryFormat {
  constructor(input) { super(input, schema, { name }) }
}
const Request = proto('peernet-request', { request: '' })
const Response = proto('peernet-response', { response: undefined })
const block = new BlockMessage({ index: 9n, previousHash: 'BA5PREVIOUS', timestamp: 1785703291262, reward: 150n,
  fees: 0n, transactions: [], validators: [{ address: 'validator', reward: 150n }], producer: 'validator', producerProof: 'proof', protocolVersion: '0.2.0' })
const hash = await block.hash()
const tipBytes = (index = 9n, advertisedHash = hash) => new LastBlockMessage({ hash: advertisedHash, index }).encoded
const wrap = response => new Response({ response }).encoded
const peer = (lastBlock, knownBlocks = () => wrap({ blocks: [] })) => ({ connected: true, version: 'fixture',
  async request(data) { return new Request(data).decoded.request === 'lastBlock' ? lastBlock() : knownBlocks() } })

const source = `class Harness {
  version = 'fixture'; requestTimeout = 30; wantList = ['waiting']; knownBlocks = ['local'];
  isVersionCompatible(version) { return version === 'fixture' }
  ${methods('../../src/state.ts', 'State', ['getLatestBlock', '#getLatestBlock', 'promiseRequests'])}
}`
const js = ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText
const makeHarness = connections => {
  globalThis.peernet = { connections, protos: { 'peernet-request': Request, 'peernet-response': Response },
    prepareMessage: async message => ({ encoded: message.encoded }),
    get: async requested => { assert.equal(requested, hash); return block.encoded } }
  const logs = []
  const bindings = { BlockMessage, ResolveError, resolveLastBlockMessage, decodeResponsePayload, appendKnownBlockHints, decodeKnownBlockHints, debug: m => logs.push(m), console: { log() {} } }
  const Harness = new Function(...Object.keys(bindings), js + '\nreturn Harness;')(...Object.values(bindings))
  return { instance: new Harness(), logs }
}
test.afterEach(() => { delete globalThis.peernet })

test('a valid wrapped tip survives a malformed and stalled peer; known-block hints are optional and deduplicated', async () => {
  const { instance } = makeHarness({
    malformed: peer(() => Uint8Array.of(1,2,3)),
    stalled: peer(() => new Promise(() => {})),
    healthy: peer(() => wrap(tipBytes()), () => wrap({ blocks: ['local', 'waiting', 'new', 'new', 'other'] }))
  })
  const tip = await instance.getLatestBlock()
  assert.equal(tip.hash, hash)
  assert.equal(tip.index, 9n)
  assert.deepEqual(instance.wantList, ['waiting', 'new', 'other'])
})

test('hint decode or timeout does not discard an independently hash-verified tip', async () => {
  for (const known of [() => wrap({ bad: true }), () => new Promise(() => {})]) {
    const { instance } = makeHarness({ healthy: peer(() => tipBytes(), known) })
    assert.equal((await instance.getLatestBlock()).hash, hash)
    assert.deepEqual(instance.wantList, ['waiting'])
  }
})

test('a claimed height must match the fetched hash-verified block', async () => {
  const { instance } = makeHarness({ inconsistent: peer(() => tipBytes(11n)) })
  await assert.rejects(instance.getLatestBlock(), /height|index/i)
})

test('all bad compatible responses fail explicitly rather than reporting an empty chain', async () => {
  const { instance } = makeHarness({ malformed: peer(() => Uint8Array.of(1,2,3)) })
  await assert.rejects(instance.getLatestBlock(), /compatible peers|valid.*response/i)
})

test('canonical and legacy hint shapes are accepted, but malformed or oversized hints are not', () => {
  assert.deepEqual(decodeKnownBlockHints({ blocks: ['a', 'b'] }), { blocks: ['a', 'b'] })
  assert.deepEqual(decodeKnownBlockHints(['a', 'b']), { blocks: ['a', 'b'] })
  for (const value of [{ blocks: [42] }, { blocks: [''] }, { blocks: ['a '] }, { blocks: ['x'.repeat(513)] }, Array(100001).fill('a')])
    assert.equal(decodeKnownBlockHints(value), null)
  const list = Array.from({ length: 998 }, (_, i) => `already-${i}`)
  appendKnownBlockHints(list, ['local'], [...Array(1050).fill('local'), ...Array(1050).fill('already-0'), 'x', 'x', 'y', 'z'])
  assert.deepEqual(list.slice(-2), ['x', 'y'])
  assert.equal(list.length, 1000)
})
