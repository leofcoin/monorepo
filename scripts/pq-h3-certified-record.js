/** Public certified data only. Transport receipt is not a substitute for ledger execution. */
import {constants} from 'node:fs'
import {open,realpath,lstat,link,unlink} from 'node:fs/promises'
import {join,resolve} from 'node:path'
import {randomBytes} from 'node:crypto'
import {decodeValue} from '@leofcoin/binary'
import {inspectH3BlockIdentity} from '@leofcoin/lib/pq-h3-consensus'
import {encodeH3LedgerRecord,decodeH3LedgerRecord,MAX_H3_RECORD_BYTES} from '@leofcoin/chain/pq-h3-ledger'
export const MAX_RECORD_BYTES=MAX_H3_RECORD_BYTES
const check=(x,msg)=>{if(!x)throw Error(msg)}
export function parseIndex(s){check(typeof s==='string'&&/^(0|[1-9][0-9]{0,15})$/.test(s)&&Number.isSafeInteger(Number(s)),'Invalid H3 record index');return BigInt(s)}
export function encodeRecord(genesis,index,input){
 check(inspectH3BlockIdentity(genesis,input.block).index===index,'Invalid H3 record position');return encodeH3LedgerRecord(genesis,input)
}
export function decodeRecord(genesis,raw){
 check(raw instanceof Uint8Array&&raw.length>0&&raw.length<=MAX_RECORD_BYTES,'Invalid bounded H3 record bytes')
 const d=decodeValue(Uint8Array.from(raw),{maxBytes:MAX_RECORD_BYTES,maxDepth:8,maxNodes:64})
 check(Array.isArray(d)&&d.length===6&&d[0]==='h3-ledger-block:v1','Invalid portable H3 record')
 const index=inspectH3BlockIdentity(genesis,d[2]).index
 const result=decodeH3LedgerRecord(genesis,index,raw)
 return {...result.tip,input:result.input}
}
export async function readRecordFile(path){
 check(typeof path==='string'&&resolve(path)===path,'Absolute canonical record path required')
 const f=await open(path,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK)
 try{
  const s=await f.stat();check(s.isFile()&&s.size>0&&s.size<=MAX_RECORD_BYTES,'Invalid record file')
  const b=Buffer.alloc(MAX_RECORD_BYTES+1);let n=0
  while(n<b.length){const {bytesRead}=await f.read(b,n,b.length-n,n);if(!bytesRead)break;n+=bytesRead}
  check(n===s.size&&n<=MAX_RECORD_BYTES,'Record file changed or exceeds bound');return b.subarray(0,n)
 }finally{await f.close()}
}
/** Owner-only local export directory. Never replace existing evidence. */
export async function exportRecord(ledger,genesis,index,dir){
 check(resolve(dir)===dir&&await realpath(dir)===dir,'Canonical export directory required')
 const s=await lstat(dir);check(s.isDirectory()&&!s.isSymbolicLink()&&(s.mode&0o077)===0&&s.uid===process.getuid(),'Owner-only export directory required')
 const bytes=encodeRecord(genesis,index,await ledger.record(index)),path=join(dir,'block-'+String(index).padStart(4,'0')+'.bin'),temp=join(dir,'.record-'+randomBytes(16).toString('hex'))
 const f=await open(temp,'wx',0o600)
 try{
  try{await f.writeFile(bytes);await f.sync()}finally{await f.close()}
  await link(temp,path)
  const directory=await open(dir,'r');try{await directory.sync()}finally{await directory.close()}
 }finally{await unlink(temp)}
 return path
}
