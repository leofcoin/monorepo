/** Certified record cache. Records are NOT trusted on reopen: the replica
 * replays every record with its independent execution worker. IndexedDB
 * stores raw certified records off the JS heap; no artificial total size cap.
 * Per-record limits remain enforced at the verifier boundary. */
import {H3_CHECKPOINT_CACHE_MAX_BYTES} from '@leofcoin/lib/pq-h3-checkpoint'
const same=(a,b)=>a instanceof Uint8Array&&b instanceof Uint8Array&&a.length===b.length&&a.every((v,i)=>v===b[i])
const checkIndex=index=>{if(!Number.isSafeInteger(index)||index<0)throw Error('Invalid H3 record index')}
const checkCheckpoint=(bytes,m)=>{if(!(bytes instanceof Uint8Array)||!bytes.length||bytes.length>H3_CHECKPOINT_CACHE_MAX_BYTES||!Number.isSafeInteger(m?.height)||m.height<0||typeof m.id!=='string'||!/^[0-9a-f]{128}$/.test(m.id))throw Error('Invalid checkpoint cache artifact')}
const checkMonotonic=(old,next)=>{if(next.height<old.height||next.height===old.height&&next.id!==old.id)throw Error('Checkpoint cache rollback or conflict')}
const requestValue=req=>new Promise((resolve,reject)=>{req.onsuccess=()=>resolve(req.result);req.onerror=()=>reject(req.error??Error('H3 record storage request failed'))})
const complete=tx=>new Promise((resolve,reject)=>{tx.oncomplete=resolve;tx.onerror=()=>reject(tx.error??Error('H3 record transaction failed'));tx.onabort=()=>reject(tx.error??Error('H3 record transaction aborted'))})
export class MemoryH3RecordStorage {
 #records=new Map();#checkpoint;#checkpointMetadata
 async count(){return this.#records.size}
 async read(index){checkIndex(index);return this.#records.get(index)?.slice()}
 async append(index,bytes,verifyExisting){checkIndex(index);const existing=this.#records.get(index);if(existing){if(!same(existing,bytes)&&verifyExisting?.(existing.slice())!==true)throw Error('Conflicting H3 cache record');return existing.slice()}if(index!==this.#records.size)throw Error('Noncontiguous H3 record cache append');this.#records.set(index,bytes.slice());return bytes.slice()}
 async readCheckpoint(){return this.#checkpoint?.slice()}
 async writeCheckpoint(bytes,metadata){checkCheckpoint(bytes,metadata);if(this.#checkpointMetadata)checkMonotonic(this.#checkpointMetadata,metadata);this.#checkpoint=bytes.slice();this.#checkpointMetadata={...metadata}}
 close(){}
}
export async function openH3BrowserRecordStorage(chainId,storage=globalThis.indexedDB){
 if(!storage)return new MemoryH3RecordStorage()
 const opening=storage.open('leofcoin:certified-h3:'+chainId,2)
 opening.onupgradeneeded=()=>{const db=opening.result;for(const name of ['records','meta','checkpoint'])if(!db.objectStoreNames.contains(name))db.createObjectStore(name)}
 const db=await requestValue(opening)
 db.onversionchange=()=>db.close()
 return {
  async count(){const tx=db.transaction(['records','meta'],'readonly'),done=complete(tx);const rows=await requestValue(tx.objectStore('records').count()),count=await requestValue(tx.objectStore('meta').get('count'))??0;await done;if(!Number.isSafeInteger(count)||count!==rows)throw Error('Missing or inconsistent H3 record cache metadata');return count},
  async read(index){checkIndex(index);const tx=db.transaction('records','readonly'),done=complete(tx);const value=await requestValue(tx.objectStore('records').get(index));await done;return value===undefined?undefined:Uint8Array.from(value)},
  async append(index,bytes,verifyExisting){
   checkIndex(index)
   const tx=db.transaction(['records','meta'],'readwrite'),done=complete(tx),store=tx.objectStore('records'),meta=tx.objectStore('meta')
   try{
    const existing=await requestValue(store.get(index)),count=await requestValue(meta.get('count'))??0
    if(!Number.isSafeInteger(count)||count<0)throw Error('Invalid H3 record cache count')
    let stored=bytes
    if(existing!==undefined){stored=Uint8Array.from(existing);if(index>=count||!same(stored,bytes)&&verifyExisting?.(stored)!==true)throw Error('Conflicting H3 cache record')}
    else {if(count!==index)throw Error('Noncontiguous H3 record cache append');await requestValue(store.add(bytes.slice(),index));await requestValue(meta.put(count+1,'count'))}
    await done;return stored
   }catch(error){try{tx.abort()}catch{}await done.catch(()=>{});throw error}
  },
  async readCheckpoint(){const tx=db.transaction('checkpoint','readonly'),done=complete(tx),value=await requestValue(tx.objectStore('checkpoint').get('latest'));await done;if(value!==undefined)checkCheckpoint(value.bytes,value.metadata);return value?.bytes},
  async writeCheckpoint(bytes,metadata){checkCheckpoint(bytes,metadata);const tx=db.transaction('checkpoint','readwrite'),done=complete(tx),store=tx.objectStore('checkpoint');try{const old=await requestValue(store.get('latest'));if(old!==undefined){checkCheckpoint(old.bytes,old.metadata);checkMonotonic(old.metadata,metadata)}await requestValue(store.put({bytes:bytes.slice(),metadata:{...metadata}},'latest'));await done}catch(error){try{tx.abort()}catch{}await done.catch(()=>{});throw error}},
  close(){db.close()}
 }
}
