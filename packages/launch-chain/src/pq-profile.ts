import { constants } from 'node:fs'
import { link, lstat, mkdir, open, readdir, unlink } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { PqWallet, generateSecurePassword } from '@leofcoin/pq-wallet'
import type { PqIdentityProvider } from '@leofcoin/lib/pq'

export interface PqOperatorWallet extends PqIdentityProvider {
  readonly paymentAddress: string
  nodeIdentity(chainId: string): PqIdentityProvider
  deriveRoutingStorageKey(): Uint8Array
  destroy(): void
}

export const PQ_PROFILE_FILENAME = 'pq-wallet.json'
export const PQ_PASSWORD_FILENAME = '.pq-wallet-password'
const MAX_PROFILE_BYTES = 64 * 1024
const requirePrivateFilesystem = () => {
  if (process.platform === 'win32')
    throw new Error('PQ filesystem profiles require verified private POSIX permissions; Windows ACL support is not implemented')
}

export const pqDataDirectory = (root?: string) => resolve(homedir(), root || '.leofcoin/pq')

const assertPrivate = (metadata: Awaited<ReturnType<typeof lstat>>, label: string) => {
  if (process.platform !== 'win32' && ((Number(metadata.mode) & 0o077) !== 0 ||
    (typeof process.getuid === 'function' && metadata.uid !== process.getuid())))
    throw new Error(`${label} must be owned by this user and accessible only to this user`)
}

export async function readBoundedFile(file: string, maximumBytes: number, privateFile = false): Promise<string> {
  if (privateFile) requirePrivateFilesystem()
  const metadata = await lstat(file)
  if (!metadata.isFile() || metadata.isSymbolicLink()) throw new Error('Expected a regular file, not a symlink')
  if (privateFile) assertPrivate(metadata, 'PQ credential file')
  const handle = await open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0))
  try {
    const opened = await handle.stat()
    if (!opened.isFile() || opened.ino !== metadata.ino || opened.dev !== metadata.dev)
      throw new Error('Credential or genesis file changed while opening')
    if (privateFile) assertPrivate(opened, 'PQ credential file')
    if (opened.size > maximumBytes) throw new Error('Credential or genesis file is too large')
    const buffer = Buffer.alloc(maximumBytes + 1)
    try {
      let total = 0
      while (total < buffer.length) {
        const { bytesRead } = await handle.read(buffer, total, buffer.length - total, total)
        if (!bytesRead) break
        total += bytesRead
      }
      if (total > maximumBytes) throw new Error('Credential or genesis file is too large')
      return new TextDecoder('utf-8', { fatal: true }).decode(buffer.subarray(0, total))
    } finally { buffer.fill(0) }
  } finally { await handle.close() }
}

export async function privateDirectory(root: string) {
  await mkdir(root, { recursive: true, mode: 0o700 })
  const metadata = await lstat(root)
  if (!metadata.isDirectory() || metadata.isSymbolicLink()) throw new Error('PQ data root must be a real directory')
  assertPrivate(metadata, 'PQ data root')
}

// Hard-link publication is atomic and refuses an existing destination, unlike rename.
export async function writePrivateExclusive(file: string, content: string | Uint8Array) {
  const temporary = `${file}.tmp-${globalThis.crypto.randomUUID()}`
  const handle = await open(temporary, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o600)
  try {
    await handle.writeFile(content)
    await handle.sync()
    await handle.close()
    await link(temporary, file)
  } finally {
    await handle.close().catch(() => {})
    await unlink(temporary).catch(() => {})
  }
}

export async function initializePqWallet(options: { root?: string; password?: string } = {}) {
  requirePrivateFilesystem()
  const root = pqDataDirectory(options.root)
  await privateDirectory(root)
  const profileFile = join(root, PQ_PROFILE_FILENAME)
  const passwordFile = join(root, PQ_PASSWORD_FILENAME)
  try {
    await lstat(profileFile)
    throw new Error('PQ wallet profile already exists; initialization never replaces it')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  }
  if ((await readdir(root)).some(name => name !== PQ_PASSWORD_FILENAME))
    throw new Error('PQ wallet initialization requires an empty dedicated root; existing data is never modified')
  let password = options.password
  if (password === undefined) {
    try { password = (await readBoundedFile(passwordFile, 4096, true)).trim() }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
      password = generateSecurePassword()
      await writePrivateExclusive(passwordFile, `${password}\n`)
    }
  }
  const wallet = new PqWallet()
  try {
    // The encrypted profile is the recovery artifact. Never print recovery phrases.
    await wallet.generate()
    const profile = await wallet.exportProfile(password)
    await writePrivateExclusive(profileFile, `${JSON.stringify(profile)}\n`)
    return { account: wallet.selectedAccount, paymentAddress: wallet.paymentAddress,
      profileFile, passwordFile: options.password === undefined ? passwordFile : undefined }
  } finally { wallet.destroy() }
}

// Only bootstrap a brand-new observer. Missing or damaged files in a used
// directory are a recovery problem, never a reason to mint a new identity.
export async function provisionPqObserver(options: { root?: string; password?: string }) {
  requirePrivateFilesystem()
  const root = pqDataDirectory(options.root)
  await privateDirectory(root)
  if ((await readdir(root)).length === 0) await initializePqWallet(options)
}

export async function loadPqWallet(options: { root?: string; password?: string }): Promise<PqOperatorWallet> {
  requirePrivateFilesystem()
  const root = pqDataDirectory(options.root)
  const metadata = await lstat(root)
  if (!metadata.isDirectory() || metadata.isSymbolicLink()) throw new Error('PQ data root must be a real directory')
  assertPrivate(metadata, 'PQ data root')
  const password = options.password ?? (await readBoundedFile(join(root, PQ_PASSWORD_FILENAME), 4096, true)).trim()
  const profile = JSON.parse(await readBoundedFile(join(root, PQ_PROFILE_FILENAME), MAX_PROFILE_BYTES, true))
  const wallet = new PqWallet()
  try {
    await wallet.importProfile(password, profile)
    return wallet
  } catch (error) { wallet.destroy(); throw error }
}

// Each host gets an independent random signing seed, even with a cloned wallet.
// The wrapping key (not the seed) is tied to the wallet account and genesis.
export async function loadRoutingSeed(root: string, wallet: PqOperatorWallet): Promise<Uint8Array> {
  requirePrivateFilesystem()
  const directory = pqDataDirectory(root)
  await privateDirectory(directory)
  const file = join(directory, 'pq-routing.key')
  const raw = wallet.deriveRoutingStorageKey()
  const { subtle } = globalThis.crypto
  let key: CryptoKey
  try { key = await subtle.importKey('raw', new Uint8Array(raw), 'AES-GCM', false, ['encrypt', 'decrypt']) }
  finally { raw.fill(0) }
  const additionalData = new TextEncoder().encode('leofcoin:pq-routing:v1')
  const read = async () => {
    const record = await readBoundedFile(file, 128, true)
    if (!/^v1:[0-9a-f]{120}$/.test(record)) throw new Error('Invalid PQ routing key file; refusing replacement')
    const bytes = Buffer.from(record.slice(3), 'hex')
    const iv = bytes.subarray(0, 12)
    return new Uint8Array(await subtle.decrypt({ name: 'AES-GCM', iv, additionalData }, key, bytes.subarray(12)))
  }
  try { return await read() }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error }
  const iv = crypto.getRandomValues(new Uint8Array(12))
  const seed = crypto.getRandomValues(new Uint8Array(32))
  try {
    const sealed = await subtle.encrypt({ name: 'AES-GCM', iv, additionalData }, key, seed)
    const record = Buffer.concat([iv, new Uint8Array(sealed)])
    try { await writePrivateExclusive(file, 'v1:' + record.toString('hex')) }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error }
  } finally { seed.fill(0) }
  return read()
}
