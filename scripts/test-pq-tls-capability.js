// Capability probe only: this does not connect through Peernet and does not
// authorize mainnet. Generates disposable certificates, binds loopback, and
// tests both end-to-end TLS peers. No existing key or secret is read.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { readFile, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { connect } from 'node:tls'
import { PQ_TLS_PROFILE as options, createPinnedPqServer, connectPinnedPqPeer } from '../test/helpers/pq-tls-reference.js'
import { once } from 'node:events'
import test from 'node:test'

async function certificate(directory, name, extra = []) {
  const key = join(directory, `${name}.key.pem`), cert = join(directory, `${name}.cert.pem`)
  // Temporary synthetic keys; exclusively inside the private mkdtemp directory.
  execFileSync('openssl', ['req','-x509','-newkey','ML-DSA-87','-noenc',
    '-keyout',key,'-out',cert,'-days','1','-subj',`/CN=${name}`,
    '-addext','basicConstraints=critical,CA:FALSE','-addext','keyUsage=critical,digitalSignature',...extra],
  { timeout: 10000, stdio: 'pipe' })
  return { key: await readFile(key), cert: await readFile(cert) }
}

function exchange(options, sockets) {
  return new Promise((resolve, reject) => {
    const socket = connect(options)
    sockets.add(socket)
    const chunks = []
    socket.setTimeout(5000, () => socket.destroy(new Error('TLS probe timed out')))
    socket.once('error', reject)
    socket.once('close', () => { sockets.delete(socket); reject(new Error('TLS closed before authenticated data')) })
    socket.on('data', data => chunks.push(data))
    socket.once('end', () => {
      try {
        assert.equal(socket.authorized, true)
        assert.equal(socket.getProtocol(), 'TLSv1.3')
        assert.equal(socket.getCipher().standardName, 'TLS_AES_256_GCM_SHA384')
        // Node versions that expose negotiated-group introspection must agree.
        if (typeof socket.getNegotiatedGroup === 'function')
          assert.equal(socket.getNegotiatedGroup().toLowerCase(), 'secp384r1mlkem1024')
        assert.ok(socket.getSharedSigalgs().some(name => /ml-dsa-87|mldsa87/i.test(name)))
        assert.equal(Buffer.concat(chunks).toString(), 'disposable-secure-tls-fixture')
        resolve()
      } catch (error) { reject(error) }
    })
  })
}

test('native TLS1.3 supports mutual ML-DSA-87 authentication and an enforced ML-KEM1024 hybrid key agreement', { timeout: 30000 }, async t => {
  const directory = await mkdtemp(join(tmpdir(), 'leofcoin-pq-tls-'))
  const sockets = new Set()
  let server
  t.after(async () => {
    for (const socket of sockets) socket.destroy()
    if (server?.listening) await new Promise(resolve => server.close(resolve))
    await rm(directory, { recursive:true, force:true })
  })
  const serverKey = await certificate(directory, 'localhost',['-addext','subjectAltName=DNS:localhost'])
  const clientKey = await certificate(directory, 'client')
  const outsiderKey = await certificate(directory, 'outsider')
  const trustedWrongKey = await certificate(directory, 'trusted-but-wrong-peer')
  let admitted = 0
  const serverRejections = []
  const pinRejections = []
  server = createPinnedPqServer({ identity:serverKey, peerCertificate:clientKey.cert,
    ca:[clientKey.cert,trustedWrongKey.cert], onReject:error => pinRejections.push(error.message) }, socket => {
    sockets.add(socket)
    socket.once('close', () => sockets.delete(socket))
    socket.once('error', () => {})
    if (!socket.authorized) { socket.destroy(); return }
    admitted++
    socket.end('disposable-secure-tls-fixture')
  })
  // Broken/unauthorized sessions are expected below and must never reach the
  // secure application callback.
  server.on('tlsClientError', error => serverRejections.push(error.code ?? error.message))
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const client = {...options, ...clientKey, ca:serverKey.cert, host:'127.0.0.1',
    port:server.address().port, servername:'localhost'}
  const trustedSocket = await connectPinnedPqPeer({ identity:clientKey, peerCertificate:serverKey.cert,
    host:client.host, port:client.port, servername:client.servername })
  sockets.add(trustedSocket)
  const chunks = []
  for await (const chunk of trustedSocket) chunks.push(chunk)
  sockets.delete(trustedSocket)
  assert.equal(Buffer.concat(chunks).toString(), 'disposable-secure-tls-fixture')
  assert.equal(admitted,1)
  for (const override of [
    {ecdhCurve:'X25519'}, {ecdhCurve:'P-384'}, {sigalgs:'ecdsa_secp256r1_sha256'},
    {key:undefined,cert:undefined}, outsiderKey,
    {minVersion:'TLSv1.2',maxVersion:'TLSv1.2'}
  ]) {
    const priorRejections = serverRejections.length
    const error = await exchange({...client,...override},sockets).then(() => null, error => error)
    // The local client may see EOF rather than a TLS alert for an untrusted
    // client certificate; require an explicit server handshake rejection then.
    await new Promise(resolve => setImmediate(resolve))
    assert.ok(error, 'unsafe alternative must be rejected')
    // Timeout or a merely empty application response is not evidence that TLS
    // rejected the unsupported credentials/algorithms during its handshake.
    const tlsFailure = /ERR_SSL|ERR_TLS|ECONNRESET|certificate|alert/i
    assert.ok(tlsFailure.test(String(error.code ?? error.message)) ||
      serverRejections.slice(priorRejections).some(reason => tlsFailure.test(reason)),
    `missing TLS rejection: ${error.code ?? error.message}; ${serverRejections.slice(priorRejections)}`)
    assert.equal(admitted,1, 'unsafe alternative reached the application')
  }
  // This alternate certificate is explicitly trusted as a TLS anchor, but is
  // not the pinned peer. The application cannot be reached through PKI alone.
  const alternate = await exchange({...client,...trustedWrongKey},sockets).then(() => null, error => error)
  assert.ok(alternate)
  assert.deepEqual(pinRejections,['Peer certificate pin mismatch'])
  assert.equal(admitted,1)
  // Pin verification is bilateral: a trusted server certificate other than
  // the expected server must not become an authenticated client stream.
  await assert.rejects(connectPinnedPqPeer({ identity:clientKey, peerCertificate:trustedWrongKey.cert,
    ca:serverKey.cert, host:client.host, port:client.port, servername:client.servername }), /pin mismatch/)
  t.diagnostic(`Node ${process.version}; OpenSSL ${process.versions.openssl}; synthetic loopback only`)
})
