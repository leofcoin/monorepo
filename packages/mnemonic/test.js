import { test } from 'node:test'
import assert from 'node:assert/strict'
import Mnemonic from './index.js'
import { validateMnemonic } from '@scure/bip39'
import { wordlist } from '@scure/bip39/wordlists/english.js'

const expectedLength = 24

const mnemonicgenerator = new Mnemonic()
test('can generate', async () => {
  const mnemonic = await mnemonicgenerator.generate(256)
  assert.ok(mnemonic.split(' ').length === expectedLength)
})

test('generated mnemonic is valid bip39', async () => {
  const generated = await mnemonicgenerator.generate(256)
  assert.ok(validateMnemonic(generated, wordlist))
})

test('can seed', async () => {
  const mnemonic = await mnemonicgenerator.generate(256)
  const seed = await mnemonicgenerator.seedFromMnemonic(mnemonic, 'password', 512, 4096)
  assert.ok(seed instanceof ArrayBuffer)
})
