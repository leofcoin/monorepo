/** Testnet operator custody only. Canonical LFT3 v2, byte-compatible with
 * staging files created by multi-wallet v9, but not a wallet backup format.
 * No caller-selected magic, algorithms or parameters. */
import {createCipheriv,createDecipheriv,randomBytes,scrypt} from 'node:crypto'
import {promisify} from 'node:util'
import base58check from '@vandeurenglenn/base58check'

const derive=promisify(scrypt)
const header=Buffer.from([76,70,84,51,2]) // LFT3 + version 2
const kdf={N:2**15,r:8,p:1,maxmem:64*1024*1024}
const saltLength=16,ivLength=12,tagLength=16
const dataOffset=header.length+saltLength+ivLength
const maxPayload=4096,maxEncoded=8192
const utf8=new TextDecoder('utf-8',{fatal:true})
function passwordBytes(password){
 if(typeof password!=='string'||password.length<16||/[\r\n]/.test(password)||Buffer.byteLength(password,'utf8')>4096)throw Error('Invalid staging password')
 return Buffer.from(password,'utf8')
}
export async function encryptCustodyStaging(password,payload){
 if(typeof payload!=='string'||Buffer.byteLength(payload,'utf8')<1||Buffer.byteLength(payload,'utf8')>maxPayload)throw Error('Invalid staging payload')
 const pwd=passwordBytes(password)
 let clear,key
 try{
  clear=Buffer.from(payload,'utf8')
  const salt=randomBytes(saltLength),iv=randomBytes(ivLength)
  key=await derive(pwd,salt,32,kdf)
  const cipher=createCipheriv('aes-256-gcm',key,iv,{authTagLength:tagLength})
  cipher.setAAD(header)
  return await base58check.encode(Buffer.concat([header,salt,iv,cipher.update(clear),cipher.final(),cipher.getAuthTag()]))
 }finally{pwd.fill(0);clear?.fill(0);key?.fill(0)}
}
export async function decryptCustodyStaging(password,encoded){
 if(typeof encoded!=='string'||!encoded.length||encoded.length>maxEncoded)throw Error('Invalid staging envelope')
 const {data,prefix}=await base58check.decode(encoded)
 if(prefix.length!==2||prefix[0]!==48||prefix[1]!==48||await base58check.encode(data)!==encoded)throw Error('Noncanonical staging envelope')
 const envelope=Buffer.from(data)
 if(envelope.length<=dataOffset+tagLength||envelope.length>dataOffset+tagLength+maxPayload||!envelope.subarray(0,header.length).equals(header))throw Error('Invalid staging envelope')
 const pwd=passwordBytes(password)
 let key,first,last,clear
 try{
  key=await derive(pwd,envelope.subarray(header.length,header.length+saltLength),32,kdf)
  const decipher=createDecipheriv('aes-256-gcm',key,envelope.subarray(header.length+saltLength,dataOffset),{authTagLength:tagLength})
  decipher.setAAD(header)
  decipher.setAuthTag(envelope.subarray(-tagLength))
  first=decipher.update(envelope.subarray(dataOffset,-tagLength))
  last=decipher.final() // authenticate before returning or decoding any plaintext
  clear=Buffer.concat([first,last])
  return utf8.decode(clear)
 }finally{pwd.fill(0);key?.fill(0);first?.fill(0);last?.fill(0);clear?.fill(0)}
}
