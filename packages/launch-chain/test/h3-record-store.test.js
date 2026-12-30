import test from 'node:test'
import assert from 'node:assert/strict'
import {mkdtemp,rm,writeFile,symlink,unlink} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {openNativeCertifiedRecordStorage} from '../src/h3-record-store.ts'

test('native certified cache survives reopen, detects gaps/conflicts and never follows file symlinks',async t=>{
 const root=await mkdtemp(join(tmpdir(),'lfc-record-cache-'));t.after(()=>rm(root,{recursive:true,force:true}))
 const a=await openNativeCertifiedRecordStorage(root),first=Uint8Array.of(1,2),second=Uint8Array.of(3,4)
 assert.equal(await a.count(),0);await assert.rejects(a.append(1,second),/Noncontiguous/)
 await a.append(0,first);await a.append(0,first);await assert.rejects(a.append(0,second),/Conflicting/);await a.append(1,second)
 a.close();const b=await openNativeCertifiedRecordStorage(root);assert.equal(await b.count(),2);assert.deepEqual([...await b.read(0)],[1,2]);assert.deepEqual([...await b.read(1)],[3,4])
 await unlink(join(root,'0000000000000000.bin'));await assert.rejects(b.count(),/Noncontiguous/)
 await writeFile(join(root,'target'),first);await symlink(join(root,'target'),join(root,'0000000000000000.bin'))
 await assert.rejects(b.read(0));await assert.rejects(b.count(),/Unknown/);b.close()
})
