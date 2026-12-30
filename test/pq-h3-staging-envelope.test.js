import {test} from 'node:test'
import assert from 'node:assert/strict'
import {join} from 'node:path'
import {readFile} from 'node:fs/promises'
import {pathToFileURL} from 'node:url'
import {resolveH3WalletPackageDir} from '@leofcoin/launch-chain/h3-profile'
import base58check from '@vandeurenglenn/base58check'
import {encryptCustodyStaging,decryptCustodyStaging} from '../scripts/pq-h3-staging-envelope.js'

// Fixed synthetic vector from the released v9 custody format, not a real wallet.
const password='synthetic-staging-password',payload=JSON.stringify({synthetic:true})
const legacy='4963n4kDnUriZVmi9qesXMSFKushWZZBW29BH17djAadg1bJHkmoCfPs4pmPtkNi3EdwbNJhdFTZ2EwYVTiYVeGg1egP2jWRhRzc'
const magic=new TextEncoder().encode('LFT3')
const chain='lfc-pq-research-h3:chain:'+'a'.repeat(128)
const provider=await resolveH3WalletPackageDir()
const walletFrom=async dir=>(await import(pathToFileURL(join(dir,'exports/pq-h3-wallet.js')).href)).PqH3Wallet

test('fixed v9 LFT3 vector opens; bounded canonical authentication rejects malformed input',async()=>{
 assert.equal(await decryptCustodyStaging(password,legacy),payload)
 const fresh=await encryptCustodyStaging(password,payload)
 assert.equal(await decryptCustodyStaging(password,fresh),payload)
 assert.notEqual(fresh,await encryptCustodyStaging(password,payload))
 await assert.rejects(decryptCustodyStaging('wrong-synthetic-password',fresh))
 const {data}=await base58check.decode(fresh)
 for(const i of [0,4,5,21,33,data.length-1]){
  const altered=Uint8Array.from(data);altered[i]^=1
  await assert.rejects(decryptCustodyStaging(password,await base58check.encode(altered)))
 }
 await assert.rejects(decryptCustodyStaging(password,'1'+fresh))
 await assert.rejects(decryptCustodyStaging(password,'x'.repeat(8193)))
 await assert.rejects(encryptCustodyStaging(password,'x'.repeat(4097)))
 await assert.rejects(encryptCustodyStaging('short',payload))
})

const providerManifest=JSON.parse(await readFile(join(provider,'package.json'),'utf8'))
const v9dir=process.env.LEOFCOIN_TEST_V9_WALLET_PACKAGE_DIR??(providerManifest.version==='9.0.0'?provider:undefined)
const v10dir=process.env.LEOFCOIN_TEST_V10_WALLET_PACKAGE_DIR
if(v9dir)assert.equal(JSON.parse(await readFile(join(v9dir,'package.json'),'utf8')).version,'9.0.0')
if(v10dir)assert.equal(JSON.parse(await readFile(join(v10dir,'package.json'),'utf8')).version,'10.0.0')
test('released v9 wallet private LFT3 helpers and isolated native custody are bidirectionally compatible',{skip:!v9dir},async()=>{
 const {encryptBackup,decryptBackup}=await import(pathToFileURL(join(v9dir,'exports/pq-wallet.js')).href)
 const V9=await walletFrom(v9dir),w=new V9(),restored=new V9()
 try{
  const recovery=await w.generate()
  const staging=JSON.stringify({schema:'leofcoin:h3-operator-staging:v1',peerId:'synthetic',account:w.selectedAccount,certificateSha512:'0'.repeat(128),recovery})
  const old=await encryptBackup(password,staging,magic)
  assert.equal(await decryptCustodyStaging(password,old),staging)
  const fresh=await encryptCustodyStaging(password,staging)
  assert.equal(await decryptBackup(password,fresh,magic,true),staging)
  await restored.recover(JSON.parse(await decryptCustodyStaging(password,old)).recovery)
  assert.equal(restored.selectedAccount,w.selectedAccount)
  assert.deepEqual(restored.publicKey,w.publicKey)
  w.bindChainId(chain)
  await assert.rejects(decryptCustodyStaging(password,await w.export(password)))
  await assert.rejects(restored.import(password,fresh,chain))
 }finally{w.destroy();restored.destroy()}
})

test('v10 candidate restores v9 LFT3 identity through custody only, profile compatible with released v9',{skip:!v9dir||!v10dir},async()=>{
 const {encryptBackup}=await import(pathToFileURL(join(v9dir,'exports/pq-wallet.js')).href)
 const V9=await walletFrom(v9dir),V10=await walletFrom(v10dir)
 const oldWallet=new V9(),newWallet=new V10(),roundTrip=new V9()
 try{
  const recovery=await oldWallet.generate(),staging=JSON.stringify({recovery})
  const old=await encryptBackup(password,staging,magic),fresh=await encryptCustodyStaging(password,staging)
  await assert.rejects(newWallet.import(password,old,chain))
  await assert.rejects(newWallet.import(password,fresh,chain))
  await newWallet.recover(JSON.parse(await decryptCustodyStaging(password,old)).recovery)
  assert.equal(newWallet.selectedAccount,oldWallet.selectedAccount)
  assert.deepEqual(newWallet.publicKey,oldWallet.publicKey)
  newWallet.bindChainId(chain)
  const profile=await newWallet.exportProfile(password)
  await roundTrip.importProfile(password,profile,chain)
  assert.equal(roundTrip.selectedAccount,oldWallet.selectedAccount)
  assert.deepEqual(roundTrip.publicKey,oldWallet.publicKey)
  await assert.rejects(decryptCustodyStaging(password,await newWallet.export(password)))
 }finally{oldWallet.destroy();newWallet.destroy();roundTrip.destroy()}
})
