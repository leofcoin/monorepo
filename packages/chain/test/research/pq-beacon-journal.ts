/** Node-only synthetic research journal. Reserves a canonical signing digest
 * durably before a fixture signs, with no overwrite or alternate digest after
 * restart. NOT the production wallet/consensus journal: real encrypted private
 * row storage, verified epoch finality, browser persistence and fault review are
 * required before this boundary can be integrated. */
import { open, link, unlink, readFile, lstat } from 'node:fs/promises'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { sha512 } from '@noble/hashes/sha2.js'
import { bytesToHex } from '@noble/hashes/utils.js'
import { pqBeaconReleaseDigest, verifyPqBeaconReleaseCertificate, type PqBeaconReleaseContext, type PqBeaconReleaseCertificate } from '../../src/consensus/pq-beacon-release.ts'

const enc = new TextEncoder()
const scopePath = (root: string, scope: string[]) => join(root, bytesToHex(sha512(enc.encode(JSON.stringify(['leofcoin:research-sign-lock:v1', ...scope])))) + '.json')
const canonicalRecord = (scope: string[], digest: Uint8Array) => {
  if (!(digest instanceof Uint8Array) || digest.length !== 32) throw new Error('invalid research signing digest')
  return JSON.stringify({ version: 1, scope, digest: bytesToHex(digest) })
}
const checkRoot = async (root: string) => {
  const info = await lstat(root)
  if (!info.isDirectory() || (info.mode & 0o077) !== 0) throw new Error('research journal requires a private directory')
}
const syncDir = async (root: string) => { const dir = await open(root, 'r'); try { await dir.sync() } finally { await dir.close() } }
const existingRecord = async (path: string, wanted: string) => {
  const info = await lstat(path)
  if (!info.isFile() || info.size !== Buffer.byteLength(wanted) || (info.mode & 0o077) !== 0) throw new Error('corrupt or conflicting research signing reservation')
  if (await readFile(path, 'utf8') !== wanted) throw new Error('conflicting research signing reservation')
}

/** Atomic no-overwrite publication: write and sync a private temporary file,
 * hard-link it as the immutable reservation, then sync the containing directory
 * before allowing the caller to sign. A crash before publication leaves only an
 * unused temp file; after publication, retries must match the exact record. */
export const reserveResearchDigest = async (root: string, scope: string[], digest: Uint8Array): Promise<'new' | 'existing'> => {
  await checkRoot(root)
  const wanted = canonicalRecord(scope, digest), final = scopePath(root, scope)
  const temp = join(root, '.pending-' + randomUUID())
  const handle = await open(temp, 'wx', 0o600)
  try { await handle.writeFile(wanted, 'utf8'); await handle.sync() } finally { await handle.close() }
  try {
    try { await link(temp, final) } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
      await existingRecord(final, wanted); await syncDir(root); return 'existing'
    }
    await syncDir(root); return 'new'
  } finally { await unlink(temp) }
}

const releaseScope = (context: PqBeaconReleaseContext, validator: string) => ['release', context.chainId, context.sessionId, validator, context.round]
export type PreviousResearchRelease = { context: PqBeaconReleaseContext; certificate: PqBeaconReleaseCertificate }

/** Read-only confirmation of a previously reserved local release. A valid
 * public certificate alone cannot manufacture a missing local reservation. */
export const checkResearchReservedRelease = async (root: string, validator: string, previous: PreviousResearchRelease) => {
  const { context, certificate } = previous
  if (!context.committee.includes(validator) || !verifyPqBeaconReleaseCertificate(context, certificate))
    throw new Error('valid previous release certificate required')
  const scope = releaseScope(context, validator)
  const digest = pqBeaconReleaseDigest(context, certificate.output)
  await checkRoot(root)
  await existingRecord(scopePath(root, scope), canonicalRecord(scope, digest))
}


/** Research release preparation: context must be independently finalized; the
 * caller must already have reconstructed all committed dealers locally. Round
 * r>1 additionally requires matching prior durable reservation and a genuine
 * prior quorum certificate. No signature is produced by this helper. */
export const reserveResearchRelease = async (root: string, context: PqBeaconReleaseContext, validator: string, output: string,
  previous?: PreviousResearchRelease) => {
  if (!context.committee.includes(validator)) throw new Error('release signer not a committee member')
  const digest = pqBeaconReleaseDigest(context, output)
  const round = BigInt(context.round)
  if (round === 1n) { if (previous) throw new Error('unexpected previous release') }
  else {
    if (!previous || previous.context.chainId !== context.chainId || previous.context.sessionId !== context.sessionId ||
      previous.context.network !== context.network || previous.context.batchSize !== context.batchSize ||
      previous.context.round !== (round - 1n).toString() || JSON.stringify(previous.context.committee) !== JSON.stringify(context.committee) ||
      !verifyPqBeaconReleaseCertificate(previous.context, previous.certificate)) throw new Error('valid previous release certificate required')
    await checkResearchReservedRelease(root, validator, previous)
  }
  await reserveResearchDigest(root, releaseScope(context, validator), digest)
  return digest
}
