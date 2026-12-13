import assert from 'node:assert/strict'
import test from 'node:test'
import { previewTransfer, createTransferPreview, prepareTransfer, submitTransfer, networkStatus, validateRecipientAddress } from '../src/controllers/transfer.js'
import { parseUnits } from '@leofcoin/utils'
import { PqWallet } from '@leofcoin/pq-wallet'
import { formatShareableAddress, PQ_NETWORK, verifyPqDigest } from '@leofcoin/lib/pq'
import { createTransactionHash } from '@leofcoin/lib'
import base58 from '@vandeurenglenn/base58'
import qrcode from 'qrcode'

const account = 'YTqzdvFjFnk7uX3tA54GaS1FyJXuAqRgnWZESKAsY19FDDDnHRdSN'
const options = () => ({
  chain: {
    state: { sync: 'synced' },
    nativeToken: account,
    createTransaction: async (tx) => ({ ...tx, timestamp: Date.now(), nonce: 1 }),
    balanceOf: async () => 10n ** 20n
  },
  peernet: { ledgerNetwork: 'leofcoin:peach', connections: { a: { connected: true } } },
  identity: {
    signer: async (address) => {
      assert.equal(address, account)
      return { sign: async () => new Uint8Array(64) }
    }
  },
  from: account,
  to: account,
  amount: '1.25'
})
test('prepares the authenticated two-argument transfer with exact units and signed fee', async () => {
  const prepared = await prepareTransfer(options())
  assert.deepEqual(prepared.signed.params, [account, '1250000000000000000'])
  assert.equal(prepared.signed.from, account)
  assert.equal(prepared.amount, '1.25')
  assert.ok(BigInt(prepared.signed.nonce) > 0n)
  assert.ok(Number(prepared.fee) > 0)
})
test('blocks disconnected or unsynced nodes rather than trusting startup readiness', async () => {
  assert.equal(
    networkStatus({ state: { sync: 'connectionless' } }, { connections: { a: { connected: true } } }).ready,
    false
  )
  const o = options()
  o.peernet.connections = {}
  await assert.rejects(prepareTransfer(o), /connected and synced/)
})
test('rejects zero, negative, exponent and over-precise amounts and invalid recipients', async () => {
  for (const amount of ['0', '-1', '1e3', '0.1234567890123456789'])
    await assert.rejects(prepareTransfer({ ...options(), amount }))
  await assert.rejects(prepareTransfer({ ...options(), to: 'not-an-address' }), /valid Leofcoin address/)
})
test('requires enough balance for amount plus the signed transaction fee', async () => {
  const o = options()
  o.chain.balanceOf = async () => 1250000000000000000n
  await assert.rejects(prepareTransfer(o), /including the fee/)
})
test('stays pending until the canonical completion handle resolves', async () => {
  let resolve
  const wait = new Promise((r) => (resolve = r))
  const states = []
  const sending = submitTransfer({ sendTransaction: async () => ({ hash: 'tx', wait }) }, { signed: {} }, (s) =>
    states.push(s.phase)
  )
  await new Promise((r) => setImmediate(r))
  assert.deepEqual(states, ['submitting', 'pending'])
  resolve('tx')
  await sending
  assert.deepEqual(states, ['submitting', 'pending', 'confirmed'])
})
test('does not show confirmation for rejected execution or a missing completion handle', async () => {
  const states = []
  await assert.rejects(
    submitTransfer(
      { sendTransaction: async () => ({ hash: 'tx', wait: Promise.reject(new Error('execution failed')) }) },
      { signed: {} },
      (s) => states.push(s.phase)
    ),
    /execution failed/
  )
  assert.deepEqual(states, ['submitting', 'pending'])
  await assert.rejects(
    submitTransfer({ sendTransaction: async () => ({ hash: 'tx' }) }, { signed: {} }, () => {}),
    /confirmation handle/
  )
})

test('preview never requests a private signer and bounds the actual fee', async () => {
  const o = options()
  const preview = await previewTransfer({ ...o, identity: { signer: () => { throw new Error('Preview must not sign') } } })
  const actual = await prepareTransfer(o)
  assert.equal(preview.affordable, true)
  assert.equal(preview.amount, actual.amount)
  assert.ok(parseUnits(preview.fee) >= parseUnits(actual.fee))
  assert.equal(parseUnits(preview.total), parseUnits(preview.amount) + parseUnits(preview.fee))
  assert.equal('signed' in preview, false)
})

test('PQ transfers validate canonical addresses and preview fees without signing', async () => {
  const wallet = new PqWallet()
  await wallet.generate()
  const chainId = 'lfc:' + '12'.repeat(32)
  wallet.bindChainId(chainId)
  try {
    const address = wallet.selectedAccount
    const paymentAddress = formatShareableAddress(address)
    assert.ok(qrcode.create(paymentAddress, { errorCorrectionLevel: 'L' }).version <= 40)
    assert.equal(await validateRecipientAddress(` ${paymentAddress} `, PQ_NETWORK), paymentAddress)
    await assert.rejects(validateRecipientAddress(address, PQ_NETWORK), /checksummed/)
    await assert.rejects(validateRecipientAddress(account, PQ_NETWORK), /post-quantum/)
    await assert.rejects(validateRecipientAddress(paymentAddress.toLowerCase(), PQ_NETWORK), /post-quantum/)
    await assert.rejects(validateRecipientAddress(paymentAddress, 'leofcoin:peach'), /valid Leofcoin address/)
    const altered = paymentAddress.slice(0, -1) + (paymentAddress.endsWith('A') ? 'B' : 'A')
    await assert.rejects(validateRecipientAddress(altered, PQ_NETWORK), /checksummed/)
    const o = options()
    o.from = address
    o.to = paymentAddress
    o.peernet.ledgerNetwork = PQ_NETWORK
    o.identity = { signer: async () => wallet }
    const quote = await previewTransfer({ ...o, identity: { signer: () => { throw new Error('Preview must not sign') } } })
    const prepared = await prepareTransfer(o)
    assert.equal(prepared.to, paymentAddress)
    assert.equal(prepared.signed.params[0], address)
    assert.ok(parseUnits(quote.fee) >= parseUnits(prepared.fee))
    assert.equal(verifyPqDigest(address, base58.decode(prepared.signed.signature),
      await createTransactionHash(prepared.signed), chainId), true)
  } finally { wallet.destroy() }
})

test('preview keeps known balance and fee visible when funds are insufficient', async () => {
  const o = options()
  o.chain.balanceOf = async () => 1n
  const quote = await previewTransfer(o)
  assert.equal(quote.affordable, false)
  assert.equal(parseUnits(quote.balance), 1n)
  assert.ok(parseUnits(quote.fee) > 0n)
  o.chain.balanceOf = async () => undefined
  await assert.rejects(previewTransfer(o), /balance is not available/)
})

test('stale preview replies, stale failures and cancelled requests cannot overwrite new input', async () => {
  const changes = []
  const controller = createTransferPreview(change => changes.push(change))
  let resolveOld, rejectOld
  const old = options()
  old.chain.createTransaction = () => new Promise((resolve, reject) => { resolveOld = resolve; rejectOld = reject })
  const pending = controller.update(old)
  while (!resolveOld) await new Promise(resolve => setImmediate(resolve))
  await controller.update({ ...options(), amount: '2' })
  const current = changes.at(-1)
  assert.equal(parseUnits(current.quote.amount), parseUnits('2'))
  rejectOld(new Error('Old request failed'))
  await pending
  assert.equal(changes.at(-1), current)
  let finish
  const cancelled = options()
  cancelled.chain.createTransaction = tx => new Promise(resolve => { finish = () => resolve({ ...tx, timestamp: 1, nonce: 1 }) })
  const request = controller.update(cancelled)
  while (!finish) await new Promise(resolve => setImmediate(resolve))
  controller.cancel()
  const at = changes.length
  finish(); await request
  assert.equal(changes.length, at)
})
