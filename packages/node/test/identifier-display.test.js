import assert from 'node:assert/strict'
import test from 'node:test'
import { displayIdentifier, compactIdentifier, copyExplorerIdentifier, stringifyDisplayedParameters } from '../src/identifier-display.js'
test('display strips only exact validated H3 typed digests and keeps wallet and peer prefixes', () => {
  const digest = 'ab'.repeat(64)
  for (const kind of ['block','transaction','chain','contract']) {
    const id = 'lfc-pq-research-h3:'+kind+':'+digest
    assert.equal(displayIdentifier(id), digest)
    assert.equal(compactIdentifier(id), digest.slice(0,12)+'…'+digest.slice(-8))
    assert.equal(copyExplorerIdentifier(id), kind === 'block' || kind === 'transaction' ? digest : id)
    assert.equal(JSON.parse(stringifyDisplayedParameters([id]))[0],digest)
  }
  for (const input of ['lfc:'+digest,'peer:'+digest,'block:'+digest,'tx:'+digest,'lfc-pq-research-h3:block:short','lfc-pq-research-h3:invalid:'+digest,'ordinary account'])
    assert.equal(displayIdentifier(input),input)
})
