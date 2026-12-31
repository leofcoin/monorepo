/** Finalized signing-journal compaction. Not ledger pruning or checkpoint trust.
 * Caller MUST hold the journal's exclusive serialized operation lock AND the
 * independently replayed ledger's current-tip lock while invoking this module.
 * No signing, recovery or alternate writer may interleave with its synced batch.
 * Historical certified block records themselves are never touched here. */
import { encodeValue,decodeValue } from '@leofcoin/binary'
import { assertPqH3Address } from '@leofcoin/lib/pq-h3-address'
import { assertPqH3Id,PQ_H3_HEIGHT_LIMIT } from '@leofcoin/lib/pq-h3-profile'
import type Store from '@leofcoin/storage/store'

type DB = Pick<Store['db'],'get'|'keys'|'batch'|'compactRange'>
export const H3_JOURNAL_PRUNE_FLOOR_KEY='prune-floor:v1'
const SCHEMA='h3-journal-prune-floor:v1'
const limits={maxBytes:2048,maxDepth:4,maxNodes:16}
const check=(v:unknown,message:string)=>{if(!v)throw new Error(message)}
const equal=(a:Uint8Array,b:Uint8Array)=>a.length===b.length&&a.every((v,i)=>v===b[i])
const coordinate=(x:unknown):x is bigint=>typeof x==='bigint'&&x>=0n&&x<PQ_H3_HEIGHT_LIMIT
const pad=(n:bigint)=>String(n).padStart(4,'0')
const roster=(x:unknown):x is string=>typeof x==='string'&&x.length===128&&/^[0-9a-f]{128}$/.test(x)

export type H3JournalScope=Readonly<{chainId:string;validator:string;dynamicRoster:boolean}>
/** rosterDigest binds the next signing roster at height+1; fixed-roster genesis
 * instead supplies null (the pinned genesis already binds its validator set). */
export type H3JournalAnchor=Readonly<{height:bigint;blockId:string;rosterDigest:string|null}>
export type H3JournalAnchorLookup=(height:bigint)=>Promise<H3JournalAnchor>
type RowKind='height'|'enter'|'valid'|'lock'|'vote'|'wire'|'body'|'candidate'|'checkpoint-decision'|'checkpoint-wire'
type Row=Readonly<{kind:RowKind;height:bigint}>

/** Strictly parse every journal data-row key, including canonical decimal
 * padding and bounded round. Never normalize malformed names into valid keys. */
export function parseH3JournalRow(key:string):Row{
 const m=/^(height|checkpoint-decision|checkpoint-wire):([0-9]{4,16})$/.exec(key)
  ??/^(enter|valid|lock):([0-9]{4,16}):([0-9]{4})$/.exec(key)
  ??/^(vote|wire):([0-9]{4,16}):([0-9]{4}):(proposal|prevote|precommit)$/.exec(key)
  ??/^(body):([0-9]{4,16}):([0-9a-f]{128})$/.exec(key)
  ??/^(candidate):([0-9]{4,16}):([0-9]{4}):([0-9a-f]{128})$/.exec(key)
 check(m&&m[0]===key,'Unknown or noncanonical H3 journal row')
 const kind=m![1] as RowKind,height=BigInt(m![2])
 check(coordinate(height)&&pad(height)===m![2],'Noncanonical H3 journal height')
 if(['enter','valid','lock','vote','wire','candidate'].includes(kind))check(BigInt(m![3])<128n,'Invalid H3 journal round')
 return Object.freeze({kind,height})
}
const removable=new Set<RowKind>(['vote','wire','body','candidate','valid','lock'])
/** Keep tiny historical height and enter reservations for additional forensic
 * metadata and compatibility with existing journal invariant checks. Preserve
 * every checkpoint decision/signature permanently: different finalized state
 * snapshots must never be signed at the same checkpoint height. */
export function isH3JournalRowPrunable(key:string,floorHeight:bigint):boolean{
 if(key==='root'||key===H3_JOURNAL_PRUNE_FLOOR_KEY)return false
 check(coordinate(floorHeight),'Invalid H3 journal floor height')
 const row=parseH3JournalRow(key)
 return row.height<=floorHeight&&removable.has(row.kind)
}

function validateScope(scope:H3JournalScope){
 assertPqH3Id(scope.chainId,'chain');assertPqH3Address(scope.validator)
 check(typeof scope.dynamicRoster==='boolean','Invalid H3 journal roster mode')
}
function validateAnchor(scope:H3JournalScope,anchor:H3JournalAnchor){
 check(anchor&&coordinate(anchor.height),'Invalid H3 prune anchor height')
 assertPqH3Id(anchor.blockId,'block')
 check(scope.dynamicRoster?roster(anchor.rosterDigest):anchor.rosterDigest===null,'Invalid H3 prune anchor roster')
}
function sameAnchor(a:H3JournalAnchor,b:H3JournalAnchor){return a.height===b.height&&a.blockId===b.blockId&&a.rosterDigest===b.rosterDigest}
export function encodeH3JournalPruneFloor(scope:H3JournalScope,anchor:H3JournalAnchor):Uint8Array{
 validateScope(scope);validateAnchor(scope,anchor)
 return encodeValue([SCHEMA,scope.chainId,scope.validator,anchor.height,anchor.blockId,anchor.rosterDigest],limits)
}
export function decodeH3JournalPruneFloor(scope:H3JournalScope,raw:Uint8Array):H3JournalAnchor{
 validateScope(scope)
 check(raw instanceof Uint8Array&&raw.length>0&&raw.length<=limits.maxBytes,'Invalid H3 journal prune floor bytes')
 const d=decodeValue(raw,limits)
 check(Array.isArray(d)&&d.length===6&&d[0]===SCHEMA&&d[1]===scope.chainId&&d[2]===scope.validator,'H3 journal prune floor scope mismatch')
 const anchor=Object.freeze({height:d[3],blockId:d[4],rosterDigest:d[5]}) as H3JournalAnchor
 check(equal(encodeH3JournalPruneFloor(scope,anchor),raw),'Noncanonical H3 journal prune floor')
 return anchor
}
async function readOptional(db:DB,key:string):Promise<Uint8Array|undefined>{
 try{return await db.get(key)}catch(error){if((error as {code?:string})?.code==='LEVEL_NOT_FOUND')return undefined;throw error}
}
/** On EVERY journal open/recovery (before reserving any new slot), verify the
 * floor against an exact independently replayed certified anchor and its
 * next-height roster. A stale/foreign ledger, malformed marker or mismatched
 * roster fails closed. If no marker exists, retain existing reservation checks. */
export async function verifyH3JournalPruneFloor(db:DB,scope:H3JournalScope,verifiedTip:bigint,lookup:H3JournalAnchorLookup):Promise<H3JournalAnchor|undefined>{
 validateScope(scope)
 check(verifiedTip===-1n||coordinate(verifiedTip),'Invalid H3 verified journal tip')
 const raw=await readOptional(db,H3_JOURNAL_PRUNE_FLOOR_KEY)
 if(raw===undefined)return undefined
 const stored=decodeH3JournalPruneFloor(scope,raw)
 check(stored.height<=verifiedTip,'H3 signer refuses ledger rollback behind durable prune floor')
 const replay=await lookup(stored.height);validateAnchor(scope,replay)
 check(sameAnchor(stored,replay),'H3 signer refuses mismatched certified prune floor')
 return stored
}
export type H3JournalCompactionResult=Readonly<{floor:H3JournalAnchor;deleted:number;syncBatches:number}>

/** Bounded atomic synced batches. First validate complete namespace before
 * deleting anything. Every batch writes the exact same monotonic certified
 * floor and the selected deletes atomically; partial completion is safe
 * because the floor precedes/commits with all deletions and leftover rows
 * are valid. A retry or restart verifies the same floor and resumes.
 * Store.batch() currently lacks sync:true, so use the privately locked
 * ClassicLevel handle directly. Never invoke against an open concurrent writer. */
export async function compactH3FinalizedJournal(
 db:DB,scope:H3JournalScope,verifiedTip:bigint,requestedHeight:bigint,lookup:H3JournalAnchorLookup
):Promise<H3JournalCompactionResult>{
 check(coordinate(verifiedTip)&&coordinate(requestedHeight)&&requestedHeight<=verifiedTip,'H3 journal compaction requires a finalized anchor')
 const prior=await verifyH3JournalPruneFloor(db,scope,verifiedTip,lookup)
 check(!prior||requestedHeight>=prior.height,'H3 prune floor cannot regress')
 const floor=await lookup(requestedHeight);validateAnchor(scope,floor)
 check(floor.height===requestedHeight&&(!prior||prior.height!==floor.height||sameAnchor(prior,floor)),'Invalid H3 journal compaction anchor')
 const bytes=encodeH3JournalPruneFloor(scope,floor)
 check((await readOptional(db,'root'))?.length,'Missing H3 signing journal root')
 // The current signing height is tip+1. Anything beyond it is evidence of
 // rollback, not garbage. Never compact a namespace with unknown keys.
 for await(const key of db.keys()){
  if(key==='root'||key===H3_JOURNAL_PRUNE_FLOOR_KEY)continue
  const row=parseH3JournalRow(key)
  check(row.height<=verifiedTip+1n,'H3 signer refuses rollback behind durable signing height')
  if(row.kind==='checkpoint-decision'||row.kind==='checkpoint-wire'){
   check(row.height<=verifiedTip,'H3 checkpoint reservation is not finalized');continue
  }
  if(row.kind!=='height') check((await readOptional(db,'height:'+pad(row.height)))?.length,'Missing historical H3 journal height reservation')
 }
 const batchSize=512
 let keys:string[]=[],deleted=0,syncBatches=0
 const flush=async()=>{
  // The iterator is a stable snapshot; every delete applies only to a parsed
  // row at a finalized height no greater than the exact durable floor.
  const operations:({type:'put';key:string;value:Uint8Array}|{type:'del';key:string})[]=[
   {type:'put',key:H3_JOURNAL_PRUNE_FLOOR_KEY,value:bytes},...keys.map(key=>({type:'del' as const,key}))
  ]
  await db.batch(operations,{sync:true})
  const readback=await readOptional(db,H3_JOURNAL_PRUNE_FLOOR_KEY)
  check(readback&&equal(readback,bytes),'H3 prune floor readback failed')
  deleted+=keys.length;syncBatches++;keys=[]
 }
 for await(const key of db.keys()){
  if(!isH3JournalRowPrunable(key,floor.height))continue
  keys.push(key)
  if(keys.length===batchSize)await flush()
 }
 if(keys.length||!prior||prior.height<floor.height)await flush()
 return Object.freeze({floor,deleted,syncBatches})
}

/** Optional explicit maintenance after successful durable deletion, outside the
 * voting hot path. Rewrites LSM ranges; does not delete live logical rows.
 * Requires the same exclusive journal lock and sufficient temporary disk space. */
export async function reclaimH3JournalDisk(db:DB):Promise<void>{
 for(const kind of removable)await db.compactRange(kind+':',kind+':~')
}
