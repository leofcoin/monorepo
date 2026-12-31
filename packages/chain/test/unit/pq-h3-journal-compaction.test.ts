import test from 'node:test'
import assert from 'node:assert/strict'
import {mkdtemp,rm,readdir,stat} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {randomBytes} from 'node:crypto'
import Store from '@leofcoin/storage/store'
import {encodePqH3AddressDigest} from '@leofcoin/lib/pq-h3-address'
import {PQ_H3_ID_PREFIX} from '@leofcoin/lib/pq-h3-profile'
import {
 compactH3FinalizedJournal,decodeH3JournalPruneFloor,encodeH3JournalPruneFloor,
 H3_JOURNAL_PRUNE_FLOOR_KEY,isH3JournalRowPrunable,parseH3JournalRow,reclaimH3JournalDisk,
 verifyH3JournalPruneFloor,type H3JournalAnchor,type H3JournalScope
} from '../../src/pq-h3-journal-compaction.ts'
const scope:H3JournalScope={chainId:PQ_H3_ID_PREFIX+'chain:'+'a'.repeat(128),validator:encodePqH3AddressDigest(new Uint8Array(48).fill(42)),dynamicRoster:true}
const anchor=(height:bigint):H3JournalAnchor=>({height,blockId:PQ_H3_ID_PREFIX+'block:'+height.toString(16).padStart(128,'0'),rosterDigest:(height+1n).toString(16).padStart(128,'0')})
const lookup=async(height:bigint)=>anchor(height)
const pad=(n:number)=>String(n).padStart(4,'0'),block='f'.repeat(128)
const rowKeys=(h:number)=>['vote:'+pad(h)+':0000:prevote','wire:'+pad(h)+':0000:prevote','body:'+pad(h)+':'+block,'candidate:'+pad(h)+':0000:'+block,'valid:'+pad(h)+':0000','lock:'+pad(h)+':0000']
const all=(h:number)=>['height:'+pad(h),'enter:'+pad(h)+':0000',...rowKeys(h)]
const metadata=(h:number)=>['height:'+pad(h),'enter:'+pad(h)+':0000']
const checkpointKeys=['checkpoint-decision:0002','checkpoint-wire:0002']
const tiny=Uint8Array.of(1,2,3)

async function fixture(fn:(store:Store,root:string)=>Promise<void>){
 const root=await mkdtemp(join(tmpdir(),'h3-journal-compaction-')),store=new Store()
 try{await store.init('h3-votes',root,1,false,false);await store.db.open();await store.reserveUnique('root',tiny);await fn(store,root)}
 finally{await store.db.close().catch(()=>{});await rm(root,{recursive:true,force:true})}
}
const keys=async(store:Store)=>new Set(await store.keys())
async function dirBytes(dir:string):Promise<number>{let n=0;for(const entry of await readdir(dir,{withFileTypes:true})){const path=join(dir,entry.name);n+=entry.isDirectory()?await dirBytes(path):(await stat(path)).size}return n}

test('canonical journal key eligibility preserves all height, enter, checkpoint, current and future rows',()=>{
 for(const key of rowKeys(5))assert.equal(isH3JournalRowPrunable(key,5n),true,key)
 for(const key of [...metadata(5),...checkpointKeys,...all(6),...all(7),'root',H3_JOURNAL_PRUNE_FLOOR_KEY])assert.equal(isH3JournalRowPrunable(key,5n),false,key)
 assert.deepEqual(parseH3JournalRow('wire:10000:0127:precommit'),{kind:'wire',height:10000n})
 for(const key of ['vote:00001:0000:prevote','wire:0001:0128:prevote','body:0001:'+block+'\n','candidate:0001:0000:'+block+'\n','bogus:0001','height:9007199254740991','height:0001\n'])assert.throws(()=>parseH3JournalRow(key),{message:/H3/})
})
test('floor binds canonical chain, validator, block and next roster; fixed-roster scope is distinct',()=>{
 const raw=encodeH3JournalPruneFloor(scope,anchor(5n))
 assert.deepEqual(decodeH3JournalPruneFloor(scope,raw),anchor(5n))
 assert.throws(()=>decodeH3JournalPruneFloor({...scope,chainId:PQ_H3_ID_PREFIX+'chain:'+'b'.repeat(128)},raw))
 assert.throws(()=>decodeH3JournalPruneFloor({...scope,validator:encodePqH3AddressDigest(new Uint8Array(48).fill(1))},raw))
 assert.throws(()=>decodeH3JournalPruneFloor({...scope,dynamicRoster:false},raw))
 assert.throws(()=>encodeH3JournalPruneFloor(scope,{...anchor(5n),rosterDigest:'a'.repeat(127)+'\n'}))
 const fixed={...scope,dynamicRoster:false},a={...anchor(5n),rosterDigest:null}
 assert.deepEqual(decodeH3JournalPruneFloor(fixed,encodeH3JournalPruneFloor(fixed,a)),a)
})

test('actual synced LevelDB batch deletes finalized rows only; exact anchor verified after reopen',()=>fixture(async(store,root)=>{
 for(const h of [1,2,3,4,5,6])for(const key of all(h))await store.reserveUnique(key,tiny)
 for(const key of checkpointKeys)await store.reserveUnique(key,tiny)
 const result=await compactH3FinalizedJournal(store.db,scope,5n,3n,lookup)
 assert.equal(result.deleted,18);assert.equal(result.syncBatches,1)
 const left=await keys(store)
 for(const h of [1,2,3]){for(const key of rowKeys(h))assert(!left.has(key));for(const key of metadata(h))assert(left.has(key))}
 for(const key of [...all(4),...all(5),...all(6),...checkpointKeys,'root'])assert(left.has(key))
 assert.deepEqual(await verifyH3JournalPruneFloor(store.db,scope,5n,lookup),anchor(3n))
 await store.db.close()
 const reopened=new Store()
 await reopened.init('h3-votes',root,1,false,false);await reopened.db.open()
 try{
  assert.deepEqual(await verifyH3JournalPruneFloor(reopened.db,scope,5n,lookup),anchor(3n))
  await assert.rejects(verifyH3JournalPruneFloor(reopened.db,scope,2n,lookup),/rollback/)
  await assert.rejects(verifyH3JournalPruneFloor(reopened.db,scope,5n,async h=>({...anchor(h),blockId:PQ_H3_ID_PREFIX+'block:'+'b'.repeat(128)})),/mismatched/)
  await assert.rejects(verifyH3JournalPruneFloor(reopened.db,scope,5n,async h=>({...anchor(h),rosterDigest:'a'.repeat(128)})),/mismatched/)
  await assert.rejects(compactH3FinalizedJournal(reopened.db,scope,5n,2n,lookup),/regress/)
  assert.equal((await compactH3FinalizedJournal(reopened.db,scope,5n,4n,lookup)).deleted,6)
  assert.deepEqual(await verifyH3JournalPruneFloor(reopened.db,scope,5n,lookup),anchor(4n))
 }finally{await reopened.db.close()}
}))

test('preflight rejects future or corrupt namespace and never removes anything',()=>fixture(async store=>{
 for(const key of all(1))await store.reserveUnique(key,tiny)
 await store.reserveUnique('height:0008',tiny)
 await assert.rejects(compactH3FinalizedJournal(store.db,scope,4n,1n,lookup),/rollback/)
 assert(!(await store.has(H3_JOURNAL_PRUNE_FLOOR_KEY)));for(const key of all(1))assert(await store.has(key))
 await store.db.del('height:0008')
 await store.reserveUnique('body:0002:'+block,tiny)
 await assert.rejects(compactH3FinalizedJournal(store.db,scope,4n,1n,lookup),/Missing historical/)
 assert(!(await store.has(H3_JOURNAL_PRUNE_FLOOR_KEY)))
}))

test('actual atomic batch failure before commit and lost response after commit resume safely across restart',()=>fixture(async(store,root)=>{
 const entries=[{type:'put' as const,key:'checkpoint-decision:0002',value:tiny}]
 for(let h=1;h<=100;h++)for(const key of all(h))entries.push({type:'put',key,value:tiny})
 await store.db.batch(entries,{sync:true})
 const original=store.db.batch.bind(store.db)
 let calls=0
 const db=store.db
 const invoke=async(mode:'before'|'after')=>{
  // Fault inject only at real batch boundary; actual native DB commits or does
  // not commit atomically. No fake storage, and restart reads actual disk.
  db.batch=(async(ops:any,options:any)=>{assert.equal(options.sync,true);calls++;if(mode==='before'||calls===2)throw Error('synthetic before commit');await original(ops,options);throw Error('synthetic lost response after durable commit')}) as typeof db.batch
  try{await assert.rejects(compactH3FinalizedJournal(db,scope,99n,98n,lookup),/synthetic/)}finally{db.batch=original}
 }
 await invoke('before')
 assert(!(await store.has(H3_JOURNAL_PRUNE_FLOOR_KEY)));assert(await store.has(rowKeys(1)[0]))
 calls=0;await invoke('after')
 assert.deepEqual(await verifyH3JournalPruneFloor(db,scope,99n,lookup),anchor(98n))
 const before=await keys(store)
 const remaining=[...before].filter(key=>isH3JournalRowPrunable(key,98n)).length
 assert.equal(remaining,588-512)
 await db.close()
 const reopened=new Store();await reopened.init('h3-votes',root,1,false,false);await reopened.db.open()
 try{
  const result=await compactH3FinalizedJournal(reopened.db,scope,99n,98n,lookup)
  assert.equal(result.deleted,remaining)
  const left=await keys(reopened)
  for(const key of [...all(99),...all(100),'checkpoint-decision:0002'])assert(left.has(key))
  assert.equal([...left].filter(key=>isH3JournalRowPrunable(key,98n)).length,0)
 }finally{await reopened.db.close()}
}))

test('real LevelDB compaction reclaims large finalized payloads without changing current rows',()=>fixture(async(store,root)=>{
 const entries:{type:'put';key:string;value:Uint8Array}[]=[]
 for(let h=1;h<=80;h++){for(const key of metadata(h))entries.push({type:'put',key,value:tiny});for(const key of rowKeys(h))entries.push({type:'put',key,value:randomBytes(12*1024)})}
 await store.db.batch(entries,{sync:true})
 const currentBefore=await store.get(rowKeys(80)[1])
 const directory=join(root,'h3-votes')
 // Flush initial WAL into SSTables, then measure actual disk bytes.
 await store.db.compactRange('','~')
 const before=await dirBytes(directory)
 const result=await compactH3FinalizedJournal(store.db,scope,79n,78n,lookup)
 assert.equal(result.deleted,78*6)
 await reclaimH3JournalDisk(store.db)
 await store.db.compactRange('','~')
 const after=await dirBytes(directory)
 assert.deepEqual(await store.get(rowKeys(80)[1]),currentBefore)
 assert(after<before/2,`Expected real disk reclamation: ${before} -> ${after}`)
 console.log(`Actual synthetic LevelDB storage: ${before} -> ${after} bytes, ${result.deleted} finalized rows pruned`)
}))
