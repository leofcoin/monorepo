// Public, deterministic *test-only* seeds. Never use these accounts for funds.
import { createHash } from 'node:crypto'
import { PqIdentity,isPqIdentityProvider } from '@leofcoin/lib/pq'
import { readFile,realpath } from 'node:fs/promises'
import { isAbsolute,join,relative } from 'node:path'
import { pathToFileURL } from 'node:url'

export function fixtureSeed(name) {
  if (!['validator-0','validator-1','validator-2','validator-3','recipient','observer'].includes(name)) throw new Error('Invalid PQ fixture identity')
  return createHash('sha512').update(`leofcoin-test-only:pq-consensus:${name}`).digest()
}
export function fixtureIdentity(name) {
  const seed=fixtureSeed(name)
  try { return new PqIdentity(seed) } finally { seed.fill(0) }
}

/** Explicit synthetic-only v8 candidate lookup. Never uses normal installed
 * wallet resolution, stored profiles, user seed phrases or a fallback. */
export async function fixtureWalletV8Identity(name,chainId,packageDirectory){
  if(typeof packageDirectory!=='string'||!isAbsolute(packageDirectory))throw Error('Explicit absolute LEOFCOIN_PQ_WALLET_PACKAGE_DIR required for v8 fixture')
  const dir=await realpath(packageDirectory)
  const pkg=JSON.parse(await readFile(join(dir,'package.json'),'utf8'))
  if(pkg.name!=='@leofcoin/multi-wallet'||pkg.version!=='8.0.0'||pkg.exports?.['.']?.import!=='./exports/index.js')
    throw Error('Exact compatible v8 wallet fixture candidate required')
  const entry=await realpath(join(dir,'exports','index.js')),rel=relative(dir,entry)
  if(rel!=='exports/index.js')throw Error('Wallet candidate entry escaped the package')
  const {PqWallet}=await import(pathToFileURL(entry).href)
  if(typeof PqWallet?.fromSeed!=='function')throw Error('v8 wallet fixture provider unavailable')
  const seed=fixtureSeed(name),expected=fixtureIdentity(name);let wallet
  try{
    wallet=PqWallet.fromSeed(seed)
    if(!isPqIdentityProvider(wallet)||wallet.selectedAccount!==expected.selectedAccount||wallet.id!==expected.id||
      wallet.locked!==false||typeof wallet.deriveBeaconStorageKey!=='function')throw Error('v8 wallet fixture identity/capability mismatch')
    wallet.bindChainId(chainId)
    if(wallet.chainId!==chainId)throw Error('v8 wallet fixture chain binding mismatch')
    return wallet
  }catch(error){wallet?.destroy();throw error}finally{seed.fill(0);expected.destroy()}
}
