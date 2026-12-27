import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp,writeFile,rm } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { rollup } from 'rollup'
import { resolvePqWalletEntry,pqWalletPlugins } from '../scripts/pq-wallet-bundle.js'

test('only the explicit PQ entry may select H3; unrelated legacy-style wallet import fails the build', {
  skip:!process.env.LEOFCOIN_PQ_H3_WALLET_PACKAGE_DIR
},async t=>{
  const dir=await mkdtemp(join(tmpdir(),'pq-wallet-build-boundary-'))
  t.after(()=>rm(dir,{recursive:true,force:true}))
  const file=join(dir,'unexpected-import.js')
  await writeFile(file,"import wallet from '@leofcoin/multi-wallet'; export default wallet")
  const entry=await resolvePqWalletEntry({required:true})
  await assert.rejects(rollup({input:file,plugins:pqWalletPlugins(entry)}),/Only the explicit PQ wallet entry may select the H3 provider/)
})
