// Test-only, direct native TLS channel. Not Peernet/Swarm, not a discovery
// protocol, not a browser transport. The caller must provision known peer
// certificates through a trusted channel; a Star announcement is not trust.
import { X509Certificate } from 'node:crypto'
import { createServer, connect } from 'node:tls'

export const PQ_TLS_PROFILE = Object.freeze({
  minVersion:'TLSv1.3', maxVersion:'TLSv1.3',
  ecdhCurve:'SecP384r1MLKEM1024', // RFC 10024: no classical fallback
  sigalgs:'mldsa87', ciphers:'TLS_AES_256_GCM_SHA384', rejectUnauthorized:true
})

function mlDsaLeaf(certificate) {
  const parsed = new X509Certificate(certificate)
  if (parsed.ca || parsed.publicKey.asymmetricKeyType !== 'ml-dsa-87')
    throw new Error('Expected an ML-DSA-87 end-entity certificate')
  return parsed.raw
}

function assertPinnedPeer(socket, pinnedPeer) {
  if (!socket.authorized || socket.getProtocol() !== 'TLSv1.3' ||
    socket.getCipher().standardName !== 'TLS_AES_256_GCM_SHA384' ||
    !socket.getSharedSigalgs().some(name => /ml-dsa-87|mldsa87/i.test(name)))
    throw new Error('Peer did not authenticate with the required PQ TLS profile')
  const peer = socket.getPeerCertificate().raw
  // Compare exact public certificate DER. A valid certificate chain or host
  // name alone is not the expected peer identity; no TOFU or trust-on-discovery.
  if (!peer || !peer.equals(pinnedPeer)) throw new Error('Peer certificate pin mismatch')
  mlDsaLeaf(peer)
  // Newer Node provides negotiated-group introspection. Older supported test
  // builds still enforce the identical single configured key agreement group.
  if (typeof socket.getNegotiatedGroup === 'function' &&
    socket.getNegotiatedGroup()?.toLowerCase() !== 'secp384r1mlkem1024')
    throw new Error('Peer negotiated an unexpected TLS key agreement group')
}

export function createPinnedPqServer({identity, peerCertificate, ca = peerCertificate, onReject = () => {}}, onPeer) {
  const pinned = mlDsaLeaf(peerCertificate)
  mlDsaLeaf(identity.cert)
  return createServer({...PQ_TLS_PROFILE, key:identity.key, cert:identity.cert, ca,
    requestCert:true, handshakeTimeout:5000}, socket => {
    try { assertPinnedPeer(socket,pinned) }
    catch (error) { onReject(error); socket.destroy(); return }
    onPeer(socket)
  })
}

export async function connectPinnedPqPeer({identity, peerCertificate, ca = peerCertificate, host, port, servername}) {
  const pinned = mlDsaLeaf(peerCertificate)
  mlDsaLeaf(identity.cert)
  if (typeof servername !== 'string' || !servername) throw new Error('Expected TLS server name is required')
  const socket = connect({...PQ_TLS_PROFILE, key:identity.key, cert:identity.cert, ca, host, port, servername})
  try {
    await new Promise((resolve,reject) => {
      const finish = error => {
        clearTimeout(timer)
        socket.off('secureConnect',onConnect); socket.off('error',finish); socket.off('close',onClose)
        error instanceof Error ? reject(error) : resolve()
      }
      const onConnect = () => finish()
      const onClose = () => finish(new Error('PQ TLS closed during handshake'))
      const timer = setTimeout(() => finish(new Error('PQ TLS handshake timed out')),5000)
      socket.once('secureConnect',onConnect); socket.once('error',finish); socket.once('close',onClose)
    })
    assertPinnedPeer(socket,pinned)
    return socket
  } catch (error) { socket.destroy(); throw error }
}
