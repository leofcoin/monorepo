import test from 'tape'
import Mnemonic from './index.js'
import { validateMnemonic } from '@scure/bip39'
import { wordlist } from '@scure/bip39/wordlists/english.js'

const expectedLength = 24

const mnemonicgenerator = new Mnemonic()
let mnemonic
test('can generate', async tape => {
  tape.plan(1)
  mnemonic = await mnemonicgenerator.generate(256)
  tape.ok(mnemonic.split(' ').length === expectedLength)
})

test('generated mnemonic is valid bip39', async tape => {
  tape.plan(1)
  const generated = await mnemonicgenerator.generate(256)
  tape.ok(validateMnemonic(generated, wordlist))
})

test('can seed', async tape => {
  tape.plan(1)
  const seed = await mnemonicgenerator.seedFromMnemonic(mnemonic, 'password', 512, 4096)
  tape.ok(seed instanceof ArrayBuffer)
})
