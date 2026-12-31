/** Native chain-scoped, public certified record cache. Always replayed and
 * independently verified, never a trusted checkpoint. Atomically link a
 * synced temporary file so concurrent observers cannot replace a record. */
import { constants } from 'node:fs'
import { mkdir, lstat, open, opendir, link, unlink, realpath } from 'node:fs/promises'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
const MAX=256*1024
const equal=(a:Uint8Array,b:Uint8Array)=>a.length===b.length&&a.every((v,i)=>v===b[i])
const filename=(index:number)=>{if(!Number.isSafeInteger(index)||index<0)throw Error('Invalid certified record index');return String(index).padStart(16,'0')+'.bin'}
export async function openNativeCertifiedRecordStorage(path:string){
 await mkdir(path,{recursive:true,mode:0o700})
 const info=await lstat(path)
 if(!info.isDirectory()||info.isSymbolicLink()||(info.mode&0o077)!==0)throw Error('Private certified cache directory required')
 const root=await realpath(path)
 const read=async(index:number)=>{
  let file
  try{file=await open(join(root,filename(index)),constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK)}catch(e){if((e as NodeJS.ErrnoException).code==='ENOENT')return undefined;throw e}
  try{const s=await file.stat();if(!s.isFile()||s.size<1||s.size>MAX)throw Error('Invalid certified cache record');const b=await file.readFile();if(b.length!==s.size)throw Error('Certified cache record changed');return b}finally{await file.close()}
 }
 return {
  async count(){let count=0,max=-1;for await(const entry of await opendir(root)){if(/^\.tmp-[a-f0-9-]{36}$/.test(entry.name)&&entry.isFile())continue;if(!entry.isFile()||!/^\d{16}\.bin$/.test(entry.name))throw Error('Unknown certified cache record');const index=Number(entry.name.slice(0,16));if(filename(index)!==entry.name)throw Error('Invalid certified cache index');count++;max=Math.max(index,max)}if(max!==count-1)throw Error('Noncontiguous certified cache');return count},
  read,
  async append(index:number,bytes:Uint8Array,verifyExisting?:(stored:Uint8Array)=>boolean){
   if(!(bytes instanceof Uint8Array)||!bytes.length||bytes.length>MAX)throw Error('Invalid bounded certified cache record')
   const accept=(stored:Uint8Array)=>{if(!equal(stored,bytes)&&verifyExisting?.(stored)!==true)throw Error('Conflicting certified cache record');return stored}
   const target=join(root,filename(index));const existing=await read(index);if(existing)return accept(existing)
   if(index>0&&!await read(index-1))throw Error('Noncontiguous certified cache append')
   let stored=bytes;const temporary=join(root,'.tmp-'+randomUUID()),file=await open(temporary,'wx',0o600)
   try{try{await file.writeFile(bytes);await file.sync()}finally{await file.close()};try{await link(temporary,target)}catch(e){if((e as NodeJS.ErrnoException).code!=='EEXIST')throw e;const previous=await read(index);if(!previous)throw Error('Conflicting certified cache record');stored=accept(previous)};const dir=await open(root,'r');try{await dir.sync()}finally{await dir.close()}}finally{await unlink(temporary)}
   return stored
  },
  close(){}
 }
}
