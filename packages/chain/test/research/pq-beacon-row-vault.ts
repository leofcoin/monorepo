/** Native research-only encrypted row vault. Standard Node/OpenSSL HKDF-SHA512
 * and AES-256-GCM; caller supplies a high-entropy 32-byte master key. This
 * module never creates/writes the master key and never activates a beacon.
 * Production key custody, constant-time AVSS arithmetic, rollback protection
 * and independently reviewed lifecycle remain separate requirements. */
import { constants } from 'node:fs'
import { open, link, unlink, mkdir, lstat, realpath } from 'node:fs/promises'
import { join,dirname } from 'node:path'
import { createHash, createCipheriv, createDecipheriv, hkdfSync, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import { pqPublicKey } from '@leofcoin/lib/pq'

type Scope=Readonly<{chainId:string;sessionId:string;epoch:string;recipient:string}>
const SCHEMA='leofcoin:research-beacon-encrypted-row:v1'
const MAX_ROW=2*1024*1024,MAX_RECORD=3*1024*1024
const enc=(value:unknown)=>Buffer.from(JSON.stringify(value),'utf8')
const equal=(a:Uint8Array,b:Uint8Array)=>a.length===b.length&&timingSafeEqual(a,b)
const hex=(value:unknown,length:number):value is string=>typeof value==='string'&&value.length===length&&/^[0-9a-f]+$/.test(value)
const uint64=(value:unknown):value is string=>typeof value==='string'&&/^[1-9][0-9]{0,19}$/.test(value)&&BigInt(value)<=0xffffffffffffffffn&&BigInt(value).toString()===value
const validScope=(s:Scope)=>{
  if(!s||Object.keys(s).length!==4||typeof s.chainId!=='string'||s.chainId.length!==68||!/^lfc:[0-9a-f]{64}$/.test(s.chainId)||!hex(s.sessionId,64)||!uint64(s.epoch))throw Error('invalid research row scope')
  pqPublicKey(s.recipient)
}
const ownedPrivate=(mode:number,uid:number)=>!(mode&0o077)&&(typeof process.getuid!=='function'||uid===process.getuid())
const syncDir=async(path:string)=>{const dir=await open(path,'r');try{await dir.sync()}finally{await dir.close()}}
const decodeB64=(value:unknown,max:number,expected?:number)=>{
  if(typeof value!=='string'||!value.length||value.length>Math.ceil(max*4/3)||!/^[A-Za-z0-9_-]+$/.test(value))throw Error('invalid encrypted research row encoding')
  const bytes=Buffer.from(value,'base64url')
  if(bytes.length>max||expected!==undefined&&bytes.length!==expected||bytes.toString('base64url')!==value)throw Error('invalid encrypted research row encoding')
  return bytes
}
const readPrivate=async(path:string)=>{
  const fd=await open(path,constants.O_RDONLY|constants.O_NOFOLLOW)
  try{
    const stat=await fd.stat()
    if(!stat.isFile()||!ownedPrivate(stat.mode,stat.uid)||stat.size<1||stat.size>MAX_RECORD)throw Error('invalid encrypted research row file')
    const bytes=await fd.readFile();if(bytes.length!==stat.size)throw Error('encrypted research row size changed')
    return bytes
  }finally{await fd.close()}
}
export class ResearchBeaconRowVault{
  #root:string
  #scope:Scope
  #master:Buffer|undefined
  private constructor(root:string,scope:Scope,key:Uint8Array){this.#root=root;this.#scope=Object.freeze({...scope});this.#master=Buffer.from(key)}
  static async open(root:string,scope:Scope,key:Uint8Array){
    const pinned={...scope}
    validScope(pinned);if(!(key instanceof Uint8Array)||key.length!==32)throw Error('research row vault needs an external 256-bit storage key')
    const supplied=Buffer.from(key)
    try{
      try{await mkdir(root,{mode:0o700})}catch(error){if((error as NodeJS.ErrnoException).code!=='EEXIST')throw error}
      const stat=await lstat(root)
      if(!stat.isDirectory()||!ownedPrivate(stat.mode,stat.uid))throw Error('private owner-controlled research vault required')
      const canonical=await realpath(root);await syncDir(dirname(canonical))
      return new ResearchBeaconRowVault(canonical,pinned,supplied)
    }finally{supplied.fill(0)}
  }
  close(){this.#master?.fill(0);this.#master=undefined}
  #coordinate(dealer:number){
    if(!this.#master)throw Error('research vault closed')
    if(!Number.isInteger(dealer)||dealer<1||dealer>128)throw Error('invalid research dealer coordinate')
    const {chainId,sessionId,epoch,recipient}=this.#scope
    const scope=[chainId,sessionId,epoch,recipient,String(dealer)]
    const path=join(this.#root,createHash('sha512').update(enc([SCHEMA,...scope])).digest('hex')+'.row')
    return {scope,path}
  }
  #key(scope:string[]){
    if(!this.#master)throw Error('research vault closed')
    // Separate storage encryption keys per exact chain/session/epoch/recipient/
    // dealer. The public domain salt is not a secret or a replacement for the
    // high-entropy caller-owned master key.
    const salt=createHash('sha512').update('leofcoin:research-row-vault-salt:v1').digest()
    // PQ public addresses exceed Node's HKDF info limit; hash the exact
    // canonical scope into a fixed-width, domain-separated HKDF info value.
    const info=createHash('sha512').update(enc(['leofcoin:research-row-vault-key:v1',...scope])).digest()
    return Buffer.from(hkdfSync('sha512',this.#master,salt,info,32))
  }
  #aad(scope:string[],digest:string){if(!hex(digest,128))throw Error('invalid public research transcript digest');return enc([SCHEMA,scope,digest])}
  async load(dealer:number,publicDigest:string):Promise<Uint8Array>{
    const {scope,path}=this.#coordinate(dealer),aad=this.#aad(scope,publicDigest)
    const raw=await readPrivate(path),record=JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(raw))
    if(!record||typeof record!=='object'||Array.isArray(record)||Object.keys(record).length!==6||
      record.schema!==SCHEMA||!Array.isArray(record.scope)||JSON.stringify(record.scope)!==JSON.stringify(scope)||record.publicDigest!==publicDigest)throw Error('encrypted research row scope or digest mismatch')
    const {nonce,ciphertext,tag}=record
    if(!equal(raw,enc({schema:SCHEMA,scope,publicDigest,nonce,ciphertext,tag})))throw Error('noncanonical encrypted research row')
    const iv=decodeB64(nonce,12,12),body=decodeB64(ciphertext,MAX_ROW),auth=decodeB64(tag,16,16),key=this.#key(scope)
    try{
      const cipher=createDecipheriv('aes-256-gcm',key,iv,{authTagLength:16})
      cipher.setAAD(aad,{plaintextLength:body.length});cipher.setAuthTag(auth)
      // Authentication covers the entire ciphertext + exact scope and digest.
      // No unauthenticated partial plaintext becomes available to the caller.
      const first=cipher.update(body)
      try{const last=cipher.final();try{return Buffer.concat([first,last])}finally{last.fill(0)}}finally{first.fill(0)}
    }catch{throw Error('encrypted research row authentication failed')}
    finally{key.fill(0)}
  }
  async reserve(dealer:number,publicDigest:string,plaintext:Uint8Array):Promise<'new'|'existing'>{
    const {scope,path}=this.#coordinate(dealer),aad=this.#aad(scope,publicDigest)
    if(!(plaintext instanceof Uint8Array)||!plaintext.length||plaintext.length>MAX_ROW)throw Error('invalid private research row size')
    // Snapshot caller-owned bytes before the first filesystem await.
    const copy=Buffer.from(plaintext)
    try{
      // Normal retries authenticate and compare the existing ciphertext without
      // encrypting the same coordinate again or using another nonce.
      try{
        const current=await this.load(dealer,publicDigest)
        try{if(!equal(current,copy))throw Error('conflicting encrypted research row')}finally{current.fill(0)}
        await syncDir(this.#root);return 'existing'
      }catch(error){if((error as NodeJS.ErrnoException).code!=='ENOENT')throw error}
      const key=this.#key(scope),iv=randomBytes(12),temp=join(this.#root,'.pending-'+randomUUID())
      let published=false
      try{
        const cipher=createCipheriv('aes-256-gcm',key,iv,{authTagLength:16})
        cipher.setAAD(aad,{plaintextLength:copy.length})
        const ciphertext=Buffer.concat([cipher.update(copy),cipher.final()])
        const bytes=enc({schema:SCHEMA,scope,publicDigest,nonce:iv.toString('base64url'),ciphertext:ciphertext.toString('base64url'),tag:cipher.getAuthTag().toString('base64url')})
        if(bytes.length>MAX_RECORD)throw Error('encrypted research row exceeds bound')
        const fd=await open(temp,'wx',0o600);published=true
        try{await fd.writeFile(bytes);await fd.sync()}finally{await fd.close()}
        try{await link(temp,path)}catch(error){
          if((error as NodeJS.ErrnoException).code!=='EEXIST')throw error
          const current=await this.load(dealer,publicDigest)
          try{if(!equal(current,copy))throw Error('conflicting encrypted research row')}finally{current.fill(0)}
          await syncDir(this.#root);return 'existing'
        }
        await syncDir(this.#root);return 'new'
      }finally{
        key.fill(0)
        if(published)await unlink(temp)
      }
    }finally{copy.fill(0)}

  }
}
