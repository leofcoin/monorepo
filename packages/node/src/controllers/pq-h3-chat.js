/** Isolated H3 direct-message research profile. No legacy crypto, no network fallback.
 * Certificates and messages are fixed binary frames. Only public certificates
 * leave the wallet; device private keys are session-local and never exported. */
import {ml_dsa87} from '@noble/post-quantum/ml-dsa.js'
import {ml_kem1024} from '@noble/post-quantum/ml-kem.js'
import {sha3_512} from '@noble/hashes/sha3.js'
import {hexToBytes,bytesToHex} from '@noble/hashes/utils.js'
import {pqH3Address,pqH3BoundPublicKey} from '@leofcoin/lib/pq-h3-address'
import {assertPqH3Id} from '@leofcoin/lib/pq-h3-profile'

const utf8=new TextEncoder(), text=new TextDecoder('utf-8',{fatal:true})
const CERT_CONTEXT=utf8.encode('Leofcoin:H3:chat-device:v1')
const MSG_CONTEXT=utf8.encode('Leofcoin:H3:chat-direct:v1')
const CERT_FRAME=4244, CERT_SIZE=CERT_FRAME+2592+4627
const HEADER=4+64+64+16+8+1568+12, SIG=4627, MAX_TEXT=16000, MAX_AGE=86400000
export const H3_CHAT_CERT_BYTES=CERT_SIZE
export const H3_CHAT_MAX_MESSAGE_BYTES=HEADER+MAX_TEXT+16+SIG
const same=(a,b)=>a.length===b.length&&a.every((v,i)=>v===b[i])
const concat=(...parts)=>{const a=new Uint8Array(parts.reduce((n,b)=>n+b.length,0));let at=0;for(const b of parts){a.set(b,at);at+=b.length}return a}
const checked=(x,min,max=min)=>{if(!(x instanceof Uint8Array)||x.length<min||x.length>max)throw new TypeError('Invalid bounded H3 chat bytes');return Uint8Array.from(x)}
const time=(x,offset)=>{const n=Number(new DataView(x.buffer,x.byteOffset,x.byteLength).getBigUint64(offset));if(!Number.isSafeInteger(n)||n<1)throw new Error('Invalid H3 chat timestamp');return n}
const putTime=(x,offset,n)=>new DataView(x.buffer,x.byteOffset,x.byteLength).setBigUint64(offset,BigInt(n))
const checkMagic=(x,magic)=>{if(!same(x.subarray(0,4),utf8.encode(magic)))throw new Error('Wrong H3 chat format')}
const checkDates=(issued,expires,now=Date.now())=>{if(issued>now+60000||expires<=now||expires<=issued||expires-issued>MAX_AGE)throw new Error('Expired or invalid H3 chat authorization')}
const chainBytes=id=>hexToBytes(assertPqH3Id(id,'chain').slice(-128))

export function verifyH3ChatCertificate(raw,chainId,expectedAddress) {
  const b=checked(raw,CERT_SIZE);checkMagic(b,'LHC1')
  if(!same(b.subarray(4,68),chainBytes(chainId)))throw new Error('H3 chat certificate belongs to another chain')
  const issued=time(b,68),expires=time(b,76);checkDates(issued,expires)
  const signingKey=b.slice(84,2676),encryptionKey=b.slice(2676,CERT_FRAME)
  const witness=b.slice(CERT_FRAME,CERT_FRAME+2592),address=pqH3Address(witness)
  if(expectedAddress!==address)throw new Error('H3 chat account witness mismatch')
  const key=pqH3BoundPublicKey(expectedAddress,witness)
  if(!ml_dsa87.verify(b.subarray(CERT_FRAME+2592),b.subarray(0,CERT_FRAME),key,{context:CERT_CONTEXT}))throw new Error('Invalid H3 wallet authorization')
  return {bytes:b,address,chainId,issued,expires,signingKey,encryptionKey,id:sha3_512(b)}
}
/** Public-only relay validation. Never gives relay a device secret. */
export function inspectH3ChatCertificate(raw,chainId){
  const b=checked(raw,CERT_SIZE)
  return verifyH3ChatCertificate(b,chainId,pqH3Address(b.subarray(CERT_FRAME,CERT_FRAME+2592)))
}
export function inspectH3ChatSender(raw,sender){
  const b=checked(raw,HEADER+17+SIG,H3_CHAT_MAX_MESSAGE_BYTES);checkMagic(b,'LHM1')
  const h=b.subarray(0,HEADER),stamp=time(h,148)
  checkDates(sender.issued,sender.expires)
  if(!same(h.subarray(4,68),sender.id)||stamp<sender.issued||stamp>=sender.expires||stamp>Date.now()+60000)
    throw new Error('Invalid H3 message sender')
  if(!ml_dsa87.verify(b.subarray(-SIG),b.subarray(0,-SIG),sender.signingKey,{context:MSG_CONTEXT}))throw new Error('Invalid H3 chat message signature')
  return {id:bytesToHex(h.subarray(132,148)),recipient:h.slice(68,132),stamp}
}
export function inspectH3ChatMessage(raw,sender,recipient){
  const result=inspectH3ChatSender(raw,sender)
  checkDates(recipient.issued,recipient.expires)
  if(sender.chainId!==recipient.chainId||!same(result.recipient,recipient.id)||result.stamp<recipient.issued||result.stamp>=recipient.expires)
    throw new Error('Invalid H3 message routing')
  return result.id
}
async function messageKey(shared,header){
  try{
    const key=await crypto.subtle.importKey('raw',shared,'HKDF',false,['deriveKey'])
    return await crypto.subtle.deriveKey({name:'HKDF',hash:'SHA-512',salt:sha3_512(header),info:MSG_CONTEXT},key,{name:'AES-GCM',length:256},false,['encrypt','decrypt'])
  }finally{shared.fill(0)}
}

/** Only an unlocked, chain-bound wallet can issue a device. Device signing is
 * distinct from account signing and the certificate cannot authorize transfers. */
export class H3ChatSession {
  #sign;#kem;#cert;#closed=false;#seen=new Set();#busy=false
  constructor(wallet,chainId){
    if(wallet?.locked||wallet?.chainId!==chainId||wallet?.network!=='leofcoin:pq-research-h3'||wallet?.scheme!=='ML-DSA-87:pure:h3-research:v1'||typeof wallet?.authorizeChatDevice!=='function')throw new Error('Explicit unlocked H3 chat wallet required')
    const address=wallet.selectedAccount,witness=pqH3BoundPublicKey(address,wallet.publicKey)
    try{
      this.#sign=ml_dsa87.keygen();this.#kem=ml_kem1024.keygen()
      const issued=Date.now(),expires=issued+MAX_AGE,frame=new Uint8Array(CERT_FRAME)
      frame.set(utf8.encode('LHC1'));frame.set(chainBytes(chainId),4);putTime(frame,68,issued);putTime(frame,76,expires)
      frame.set(this.#sign.publicKey,84);frame.set(this.#kem.publicKey,2676)
      const signature=wallet.authorizeChatDevice(this.#sign.publicKey,this.#kem.publicKey,issued,expires)
      this.#cert=verifyH3ChatCertificate(concat(frame,witness,checked(signature,SIG)),chainId,address)
    }catch(e){this.destroy();throw e}
  }
  #live(){if(this.#closed)throw new Error('H3 chat device closed');checkDates(this.#cert.issued,this.#cert.expires)}
  get certificate(){this.#live();return this.#cert.bytes.slice()}
  get address(){this.#live();return this.#cert.address}
  async #exclusive(action){this.#live();if(this.#busy)throw new Error('Wait for the current H3 chat operation');this.#busy=true;try{return await action()}finally{this.#busy=false}}
  async seal(recipientCert,recipientAddress,message){return this.#exclusive(async()=>{
    const r=verifyH3ChatCertificate(recipientCert,this.#cert.chainId,recipientAddress)
    if(same(r.id,this.#cert.id))throw new Error('Select a different chat device')
    if(typeof message!=='string'||!message.trim()||message.length>4000)throw new Error('Enter a nonempty message of at most 4000 characters')
    const body=utf8.encode(message);if(body.length>MAX_TEXT)throw new Error('Message too large')
    const header=new Uint8Array(HEADER);header.set(utf8.encode('LHM1'));header.set(this.#cert.id,4);header.set(r.id,68)
    header.set(crypto.getRandomValues(new Uint8Array(16)),132);putTime(header,148,Date.now())
    const {cipherText,sharedSecret}=ml_kem1024.encapsulate(r.encryptionKey)
    header.set(cipherText,156);header.set(crypto.getRandomValues(new Uint8Array(12)),1724)
    try{
      const key=await messageKey(sharedSecret,header);this.#live()
      const sealed=new Uint8Array(await crypto.subtle.encrypt({name:'AES-GCM',iv:header.subarray(1724),additionalData:header},key,body))
      this.#live();const signed=concat(header,sealed)
      return concat(signed,ml_dsa87.sign(signed,this.#sign.secretKey,{context:MSG_CONTEXT}))
    }finally{body.fill(0);sharedSecret.fill(0)}
  })}
  async open(senderCert,senderAddress,raw){return this.#exclusive(async()=>{
    const s=verifyH3ChatCertificate(senderCert,this.#cert.chainId,senderAddress)
    const b=checked(raw,HEADER+17+SIG,H3_CHAT_MAX_MESSAGE_BYTES);checkMagic(b,'LHM1')
    const header=b.subarray(0,HEADER),stamp=time(header,148)
    if(!same(header.subarray(4,68),s.id)||!same(header.subarray(68,132),this.#cert.id))throw new Error('Wrong H3 sender or recipient device')
    if(stamp<s.issued||stamp<this.#cert.issued||stamp>=s.expires||stamp>=this.#cert.expires||stamp>Date.now()+60000)throw new Error('Invalid H3 chat message time')
    const id=bytesToHex(header.subarray(4,68))+':'+bytesToHex(header.subarray(132,148))
    if(this.#seen.has(id))throw new Error('H3 chat message already received')
    if(this.#seen.size>=10000)throw new Error('H3 chat session replay capacity reached; renew device')
    const signed=b.subarray(0,-SIG)
    if(!ml_dsa87.verify(b.subarray(-SIG),signed,s.signingKey,{context:MSG_CONTEXT}))throw new Error('Invalid H3 chat message signature')
    const key=await messageKey(ml_kem1024.decapsulate(header.subarray(156,1724),this.#kem.secretKey),header);this.#live()
    const plaintext=new Uint8Array(await crypto.subtle.decrypt({name:'AES-GCM',iv:header.subarray(1724),additionalData:header},key,b.subarray(HEADER,-SIG)))
    try{this.#live();const message=text.decode(plaintext);if(!message.trim()||message.length>4000)throw new Error('Invalid H3 chat text');this.#seen.add(id);return {message,sender:s.address,timestamp:stamp}}
    finally{plaintext.fill(0)}
  })}
  destroy(){this.#closed=true;this.#sign?.secretKey.fill(0);this.#kem?.secretKey.fill(0);this.#sign=undefined;this.#kem=undefined;this.#cert=undefined;this.#seen.clear()}
}
