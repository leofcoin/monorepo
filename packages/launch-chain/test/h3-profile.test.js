import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, writeFile, readFile, stat, rm, realpath } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { fileURLToPath } from 'node:url'
import { assertPqH3Address } from '@leofcoin/lib/pq-h3-address'
import { publicChainId, publicGenesisBase64 } from '@leofcoin/lib/pq-h3-public-profile'
import { resolveH3WalletPackageDir } from '../exports/h3-profile.js'
const run=promisify(execFile), cli=fileURLToPath(new URL('../exports/cli.js',import.meta.url))
const env={...process.env}
delete env.LEOFCOIN_PQ_H3_WALLET_PACKAGE_DIR
delete env.LEOFCOIN_NETWORK
const call=(command,root,...flags)=>run(process.execPath,[cli,command,'--network','leofcoin:pq-research-h3','--root',root,...flags],{env,timeout:30000})
test('native H3 CLI uses exact installed provider, creates compact account and never overwrites',async()=>{
 const root=await realpath(await mkdtemp(join(tmpdir(),'h3-cli-')))
 try{
  const path=join(root,'new')
  assert.match(await resolveH3WalletPackageDir(''),/multi-wallet$/)
  const {stdout}=await run(process.execPath,[cli,'account','--root',path],{env,timeout:30000})
  const addr=stdout.match(/^account: (lfc:\S+)$/m)?.[1]
  assertPqH3Address(addr);assert.ok(addr.length<=76);assert.match(stdout,/H3 chain ID:/)
  const profile=JSON.parse(await readFile(join(path,'h3-wallet.json'),'utf8'))
  assert.equal(profile.address,addr);assert.equal(profile.chainId,publicChainId)
  assert.equal((await stat(join(path,'h3-wallet.json'))).mode&0o077,0)
  assert.equal((await stat(join(path,'.h3-wallet-password'))).mode&0o077,0)
  assert.equal((await call('account',path)).stdout.match(/^account: (lfc:\S+)$/m)?.[1],addr)
  const before=await readFile(join(path,'h3-wallet.json'))
  await assert.rejects(call('pq-wallet-init',path),/empty dedicated root/)
  assert.deepEqual(await readFile(join(path,'h3-wallet.json')),before)
  await assert.rejects(call('account',path,'--chain-id','lfc-pq-research-h3:chain:'+'0'.repeat(128)),/chain/i)
  const legacy=join(root,'legacy');await mkdir(legacy,{mode:0o700});await writeFile(join(legacy,'pq-wallet.json'),'legacy fixture',{mode:0o600})
  await assert.rejects(call('pq-wallet-init',legacy),/empty dedicated root/)
  assert.equal(await readFile(join(legacy,'pq-wallet.json'),'utf8'),'legacy fixture')
  // A QR is a private encrypted backup, never a recovery phrase/password or
  // raw JSON in redirected terminal output. Generated files are exclusive.
  const qr=join(root,'wallet.png'),qrOutput=await call('wallet-qr',path,'--output',qr)
  assert.match(qrOutput.stdout,/Encrypted wallet QR saved/)
  assert(!qrOutput.stdout.includes(profile.encryptedBackup))
  assert.equal((await readFile(qr)).subarray(0,8).toString('hex'),'89504e470d0a1a0a')
  assert.equal((await stat(qr)).mode&0o077,0)
  await assert.rejects(call('wallet-qr',path,'--output',qr),/EEXIST/)
  await assert.rejects(call('wallet-qr',path),/interactive terminal/)
  const config=join(root,'operator.json'),operatorQr=join(root,'operator.png')
  await writeFile(config,JSON.stringify({schema:'leofcoin:h3-discovered-validator:v1',account:addr,expectedChainId:publicChainId,walletProfileFile:join(path,'h3-wallet.json'),passwordFile:join(path,'.h3-wallet-password')}),{mode:0o600})
  await run(process.execPath,[cli,'wallet-qr','--operator-config',config,'--output',operatorQr],{env,timeout:30000})
  assert.equal((await readFile(operatorQr)).subarray(0,8).toString('hex'),'89504e470d0a1a0a')
  const genesisFile=join(root,'new-genesis.bin')
  await run(process.execPath,[cli,'h3-genesis','--output',genesisFile],{env,timeout:30000})
  assert.deepEqual(await readFile(genesisFile),Buffer.from(publicGenesisBase64,'base64'))
  await assert.rejects(run(process.execPath,[cli,'h3-genesis','--output',genesisFile],{env,timeout:30000}),/EEXIST/)
  await assert.rejects(call('validator',path),/validator --initialize/)
  const init=await run(process.execPath,[cli,'validator','--root',path,'--initialize'],{env,timeout:30000})
  assert.match(init.stdout,/"type":"initialized"/)
  const auto=JSON.parse(await readFile(join(path,'validator-config.json'),'utf8'))
  assert.equal(auto.account,addr);assert.equal(auto.expectedChainId,publicChainId)
  assert.equal((await stat(auto.dataRoot)).mode&0o077,0)
  await assert.rejects(run(process.execPath,[cli,'validator','--root',path,'--initialize'],{env,timeout:30000}),/EEXIST|exists/)

 }finally{await rm(root,{recursive:true,force:true})}
})
