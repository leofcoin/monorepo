/** Public certified data only. Transport receipt is not a substitute for ledger execution. */
import {constants} from 'node:fs'
import {open,realpath,lstat,link,unlink} from 'node:fs/promises'
import {join,resolve} from 'node:path'
import {randomBytes} from 'node:crypto'
import {encodeValue,decodeValue} from '@leofcoin/binary'
import {BlockMessage} from '@leofcoin/messages'
import {PQ_H2_PROFILE,PQ_H2_MAX_TRANSACTION_BYTES,assertPqH2Id,pqH2ContentId} from '@leofcoin/lib/pq-h2-profile'
import {PQ_H2_MAX_BLOCK_BYTES,PQ_H2_MAX_CERTIFICATE_BYTES,PQ_H2_MAX_BLOCK_TRANSACTIONS} from '@leofcoin/lib/pq-h2-consensus'

export const MAX_RECORD_BYTES=512*1024
const limits={maxBytes:MAX_RECORD_BYTES,maxDepth:8,maxNodes:64}
const check=(x,msg)=>{if(!x)throw Error(msg)}
const same=(a,b)=>Buffer.from(a).equals(Buffer.from(b))
export function parseIndex(s){check(typeof s==='string'&&/^(0|[1-9][0-9]{0,3})$/.test(s)&&Number(s)<1024,'Invalid H2 record index');return BigInt(s)}
const bounded=(x,n)=>{check(x instanceof Uint8Array&&x.length>0&&x.length<=n,'Invalid bounded H2 record bytes');return Uint8Array.from(x)}
export function encodeRecord(chainId,index,input){
 assertPqH2Id(chainId,'chain');check(typeof index==='bigint'&&index>=0n&&index<1024n,'Invalid record index')
 check(input&&Object.keys(input).length===4&&['block','round','certificate','transactions'].every(k=>Object.hasOwn(input,k)),'Invalid record fields')
 check(typeof input.round==='bigint'&&input.round>=0n&&input.round<=0xffffffffffffffffn&&Array.isArray(input.transactions)&&input.transactions.length<=PQ_H2_MAX_BLOCK_TRANSACTIONS,'Invalid round or transactions')
 const block=bounded(input.block,PQ_H2_MAX_BLOCK_BYTES),message=new BlockMessage(block)
 check(message.decoded.index===index&&same(message.encode(),block),'Noncanonical record block or index')
 const certificate=bounded(input.certificate,PQ_H2_MAX_CERTIFICATE_BYTES),transactions=input.transactions.map(x=>bounded(x,PQ_H2_MAX_TRANSACTION_BYTES))
 return encodeValue([PQ_H2_PROFILE,'ledger-block:v1',chainId,index,pqH2ContentId('block',block,chainId),block,input.round,certificate,transactions],limits)
}
export function decodeRecord(chainId,raw){
 const bytes=bounded(raw,MAX_RECORD_BYTES),d=decodeValue(bytes,limits)
 check(Array.isArray(d)&&d.length===9&&d[0]===PQ_H2_PROFILE&&d[1]==='ledger-block:v1'&&d[2]===chainId,'Invalid H2 certified record scope')
 const input={block:d[5],round:d[6],certificate:d[7],transactions:d[8]}
 check(same(encodeRecord(chainId,d[3],input),bytes),'Noncanonical H2 certified record')
 return {index:d[3],id:d[4],input}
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
export async function exportRecord(ledger,chainId,index,dir){
 check(resolve(dir)===dir&&await realpath(dir)===dir,'Canonical export directory required')
 const s=await lstat(dir);check(s.isDirectory()&&!s.isSymbolicLink()&&(s.mode&0o077)===0&&s.uid===process.getuid(),'Owner-only export directory required')
 const bytes=encodeRecord(chainId,index,await ledger.record(index)),path=join(dir,'block-'+String(index).padStart(4,'0')+'.bin'),temp=join(dir,'.record-'+randomBytes(16).toString('hex'))
 const f=await open(temp,'wx',0o600)
 try{
  try{await f.writeFile(bytes);await f.sync()}finally{await f.close()}
  await link(temp,path)
  const directory=await open(dir,'r');try{await directory.sync()}finally{await directory.close()}
 }finally{await unlink(temp)}
 return path
}
