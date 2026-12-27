import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp,readFile,readdir,writeFile,truncate,mkdir,symlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomBytes } from 'node:crypto'
import { PqIdentity } from '@leofcoin/lib/pq'
import { ResearchBeaconRowVault } from '../research/pq-beacon-row-vault.ts'
import { rm } from 'node:fs/promises'

async function fixture(t){
  const root=await mkdtemp(join(tmpdir(),'lfc-research-encrypted-row-'));const seed=randomBytes(64),id=new PqIdentity(seed);seed.fill(0)
  const key=randomBytes(32),scope={chainId:'lfc:'+'9b'.repeat(32),sessionId:'a1'.repeat(32),epoch:'1',recipient:id.selectedAccount}
  const vault=await ResearchBeaconRowVault.open(root,scope,key)
  t.after(async()=>{vault.close();id.destroy();key.fill(0);await rm(root,{recursive:true,force:true})})
  return {root,key,scope,vault,digest:'ae'.repeat(64),row:Buffer.from('synthetic private row: do not expose this string')}
}

test('encrypted native research row survives restart, rejects conflict, wrong key and altered public scope; storage key is external',async t=>{
  const {root,key,scope,vault,digest,row}=await fixture(t)
  assert.equal(await vault.reserve(1,digest,row),'new')
  assert.equal(await vault.reserve(1,digest,row),'existing')
  const files=await readdir(root);assert.equal(files.length,1);const path=join(root,files[0]),record=JSON.parse(await readFile(path,'utf8'))
  assert(!JSON.stringify(record).includes(row.toString()));assert(!JSON.stringify(record).includes(key.toString('base64url')))
  assert.equal(record.schema,'leofcoin:research-beacon-encrypted-row:v1')
  assert.equal(Buffer.from(record.nonce,'base64url').length,12);assert.equal(Buffer.from(record.tag,'base64url').length,16)
  await assert.rejects(vault.reserve(1,digest,Buffer.from('different synthetic row')),/conflicting/)
  await assert.rejects(vault.load(1,'bc'.repeat(64)),/scope or digest mismatch/)
  await assert.rejects(vault.reserve(1,'bc'.repeat(64),row),/scope or digest mismatch/)
  const original=await readFile(path)
  await writeFile(path,JSON.stringify({...record,publicDigest:'bc'.repeat(64)}))
  await assert.rejects(vault.load(1,'bc'.repeat(64)),/authentication failed/)
  await writeFile(path,original)
  await writeFile(path,JSON.stringify(record,null,2))
  await assert.rejects(vault.load(1,digest),/noncanonical/)
  await writeFile(path,original)
  vault.close();await assert.rejects(vault.load(1,digest),/vault closed/)
  const resumed=await ResearchBeaconRowVault.open(root,scope,key);t.after(()=>resumed.close())
  assert.deepEqual(await resumed.load(1,digest),row)
  const wrongKey=randomBytes(32),wrongVault=await ResearchBeaconRowVault.open(root,scope,wrongKey);wrongKey.fill(0);t.after(()=>wrongVault.close())
  await assert.rejects(wrongVault.load(1,digest),/authentication failed/)
  const foreign=await ResearchBeaconRowVault.open(root,{...scope,epoch:'2'},key);t.after(()=>foreign.close())
  await assert.rejects(foreign.load(1,digest),/ENOENT/)
  await foreign.reserve(1,digest,row)
  const other=(await readdir(root)).find(f=>f!==files[0]);await writeFile(join(root,other),await readFile(path))
  await assert.rejects(foreign.load(1,digest),/scope or digest mismatch/)
  const substituted=JSON.parse(await readFile(path,'utf8'));substituted.scope[2]='2'
  await writeFile(join(root,other),JSON.stringify(substituted))
  await assert.rejects(foreign.load(1,digest),/authentication failed/)
})

test('row ciphertext modification, torn files, conflicting concurrent reservations and symlinks fail closed',async t=>{
  const {root,vault,digest,row}=await fixture(t)
  const reservations=await Promise.allSettled([vault.reserve(1,digest,row),vault.reserve(1,digest,Buffer.from('other synthetic row'))])
  assert.equal(reservations.filter(r=>r.status==='fulfilled').length,1)
  assert.equal(reservations.filter(r=>r.status==='rejected').length,1)
  const file=join(root,(await readdir(root))[0]),bytes=await readFile(file),rec=JSON.parse(bytes)
  const cipher=Buffer.from(rec.ciphertext,'base64url');cipher[0]^=1;rec.ciphertext=cipher.toString('base64url')
  await writeFile(file,JSON.stringify(rec));await assert.rejects(vault.load(1,digest),/authentication failed/)
  await writeFile(file,bytes);await truncate(file,10);await assert.rejects(vault.load(1,digest))
  await writeFile(file,bytes)
  await vault.reserve(2,digest,row)
  const files=await readdir(root),other=join(root,files.find(f=>join(root,f)!==file))
  const {unlink}=await import('node:fs/promises');await unlink(other);await symlink(file,other)
  await assert.rejects(vault.load(2,digest),/ELOOP|symbolic link/i)
  const insecure=join(root,'insecure');await mkdir(insecure,{mode:0o755})
  const key=randomBytes(32)
  try{const seed=randomBytes(64);const id=new PqIdentity(seed);seed.fill(0);try{await assert.rejects(ResearchBeaconRowVault.open(insecure,{chainId:'lfc:'+'9b'.repeat(32),sessionId:'a1'.repeat(32),epoch:'1',recipient:id.selectedAccount},key),/private owner-controlled/)}finally{id.destroy()}}finally{key.fill(0)}
})


test('vault snapshots caller-owned key, scope and row before asynchronous IO',async t=>{
  const {root,key,scope,digest,row}=await fixture(t)
  const nested=join(root,'extra-vault'),originalKey=Buffer.from(key),mutableKey=Buffer.from(key),mutableScope={...scope}
  const opening=ResearchBeaconRowVault.open(nested,mutableScope,mutableKey)
  mutableKey.fill(0);mutableScope.epoch='2'
  const opened=await opening;t.after(()=>opened.close())
  const expected=Buffer.from(row),caller=Buffer.from(row),writing=opened.reserve(1,digest,caller)
  caller.fill(0);assert.equal(await writing,'new')
  const restarted=await ResearchBeaconRowVault.open(nested,scope,originalKey);originalKey.fill(0);t.after(()=>restarted.close())
  assert.deepEqual(await restarted.load(1,digest),expected)
})
