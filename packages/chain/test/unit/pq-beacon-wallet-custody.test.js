import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp,writeFile,rm,lstat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fixtureIdentity,fixtureWalletV8Identity } from '../../../../test/helpers/pq-fixture-identity.js'
import { researchWalletVaultKey,requireLiveResearchWallet } from '../research/pq-beacon-chain-participant.ts'

const chainId='lfc:'+'9b'.repeat(32),other='lfc:'+'6c'.repeat(32)
test('required research wallet custody rejects missing, locked, foreign and malformed provider without fixture-key fallback',async t=>{
  const root=await mkdtemp(join(tmpdir(),'lfc-v8-custody-unit-'));t.after(()=>rm(root,{recursive:true,force:true}))
  const identity=fixtureIdentity('validator-0');t.after(()=>identity.destroy());identity.bindChainId(chainId)
  const address=identity.selectedAccount
  const mock={network:identity.network,scheme:identity.scheme,id:identity.id,selectedAccount:address,bindChainId:()=>{},sign:identity.sign.bind(identity),chainId,locked:false,deriveBeaconStorageKey:()=>new Uint8Array(32).fill(13)}
  const use=provider=>researchWalletVaultKey(provider,chainId,address,root)
  await assert.rejects(use(identity),/live chain-bound v8/)
  await assert.rejects(use({...mock,locked:true}),/live chain-bound v8/)
  await assert.rejects(use({...mock,chainId:other}),/live chain-bound v8/)
  const different=fixtureIdentity('validator-1');t.after(()=>different.destroy())
  await assert.rejects(use({...mock,selectedAccount:different.selectedAccount}),/research wallet identity mismatch/)
  const invalid=new Uint8Array(31).fill(5)
  await assert.rejects(use({...mock,deriveBeaconStorageKey:()=>invalid}),/invalid wallet-derived research storage key/)
  assert(invalid.every(x=>x===0))
  const key=await use(mock);assert.equal(key.length,32);key.fill(0)
  await assert.rejects(lstat(join(root,'synthetic-vault-master.bin')),error=>error.code==='ENOENT')
  await writeFile(join(root,'synthetic-vault-master.bin'),Buffer.alloc(32,7),{mode:0o600})
  await assert.rejects(use(mock),/adjacent fixture master key forbidden/)
  await assert.rejects(fixtureWalletV8Identity('validator-0',chainId,undefined),/Explicit absolute/)
})

test('explicit local v8 candidate custody is chain/account bound and refuses a real locked wallet', {skip:!process.env.LEOFCOIN_PQ_WALLET_PACKAGE_DIR},async t=>{
  const root=await mkdtemp(join(tmpdir(),'lfc-v8-custody-real-'));t.after(()=>rm(root,{recursive:true,force:true}))
  const directory=process.env.LEOFCOIN_PQ_WALLET_PACKAGE_DIR
  const wallet=await fixtureWalletV8Identity('validator-0',chainId,directory)
  const recovered=await fixtureWalletV8Identity('validator-0',chainId,directory)
  const foreign=await fixtureWalletV8Identity('validator-0',other,directory)
  const different=await fixtureWalletV8Identity('validator-1',chainId,directory)
  t.after(()=>{for(const w of [wallet,recovered,foreign,different])w.destroy()})
  const address=wallet.selectedAccount,keys=[]
  try{
    keys.push(await researchWalletVaultKey(wallet,chainId,address,root))
    keys.push(await researchWalletVaultKey(recovered,chainId,address,root))
    keys.push(await researchWalletVaultKey(foreign,other,address,root))
    keys.push(await researchWalletVaultKey(different,chainId,different.selectedAccount,root))
    assert.deepEqual(keys[0],keys[1]);assert.notDeepEqual(keys[0],keys[2]);assert.notDeepEqual(keys[0],keys[3])
    await wallet.lock('synthetic wallet fixture password')
    assert.throws(()=>requireLiveResearchWallet(wallet,chainId,address),/live chain-bound/)
    await assert.rejects(researchWalletVaultKey(wallet,chainId,address,root),/live chain-bound/)
    await wallet.unlock('synthetic wallet fixture password')
    keys.push(await researchWalletVaultKey(wallet,chainId,address,root));assert.deepEqual(keys[0],keys[4])
    await assert.rejects(lstat(join(root,'synthetic-vault-master.bin')),error=>error.code==='ENOENT')
  }finally{for(const key of keys)key.fill(0)}
})
