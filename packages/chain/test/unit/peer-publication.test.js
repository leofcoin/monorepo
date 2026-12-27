import test from 'node:test'
import assert from 'node:assert/strict'
import { publishPeerAnnouncement } from '../../src/peer-publication.ts'

const turn = () => new Promise(resolve => setImmediate(resolve))
test('best-effort peer send reports synchronous and asynchronous failures once without retry', async () => {
  const errors = [], sent = []
  publishPeerAnnouncement(() => { sent.push('first'); throw Error('sync failure') }, error => errors.push(error.message))
  publishPeerAnnouncement(() => { sent.push('second'); return Promise.reject(Error('disconnected')) }, error => errors.push(error.message))
  publishPeerAnnouncement(() => { sent.push('third'); return Promise.resolve() }, error => errors.push(error.message))
  assert.deepEqual(sent, ['first', 'second', 'third'])
  await turn()
  assert.deepEqual(errors, ['sync failure', 'disconnected'])
  assert.deepEqual(sent, ['first', 'second', 'third'])
})
test('an error reporter cannot cause an uncaught transport failure', async () => {
  const report = () => { throw Error('report failed') }
  assert.doesNotThrow(() => publishPeerAnnouncement(() => { throw Error('send failed') }, report))
  publishPeerAnnouncement(() => Promise.reject(Error('rejected')), report)
  await turn()
})
