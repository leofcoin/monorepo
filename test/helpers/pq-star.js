// The current Swarm Server has no bind-address option. Restrict its test
// listener to loopback during construction; use its actual discovery protocol.
import assert from 'node:assert/strict'
import { Server as NetServer } from 'node:net'
import Server from '@netpeer/swarm/server'

const port = Number(process.env.LEOFCOIN_E2E_STAR_PORT)
assert(Number.isInteger(port) && port > 0 && port <= 65535)
const listen = NetServer.prototype.listen
NetServer.prototype.listen = function (requestedPort, callback) {
  assert.equal(requestedPort, port)
  assert.equal(typeof callback, 'function')
  return listen.call(this, requestedPort, '127.0.0.1', callback)
}
let star
try { star = new Server(port, 'pq', { legacy: false }) }
finally { NetServer.prototype.listen = listen }
await star.ready
assert.equal(star.address().address, '127.0.0.1')
process.stdout.write('E2E_STAR_READY\n')
process.once('SIGTERM', () => { void star.close().finally(() => process.exit()) })
