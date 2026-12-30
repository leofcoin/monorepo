/** Compact account identity for the separately versioned H3 research network.
 * An address is a digest, not a public key or proof of its possession. */
import {sha3_384} from '@noble/hashes/sha3.js'
export const PQ_H3_ADDRESS_PREFIX='lfc:'
export const PQ_H3_ACCOUNT_DIGEST_BYTES=48
export const PQ_H3_ACCOUNT_KEY_BYTES=2592
const CHECKSUM_BYTES=4, ALPHABET='123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz'
const utf8=new TextEncoder()
const ADDRESS_DOMAIN=utf8.encode('leofcoin:pq-research-h3:account:ml-dsa87:sha3-384:v1\0')
const CHECKSUM_DOMAIN=utf8.encode('leofcoin:pq-research-h3:account:checksum:v1\0')
const equal=(a:Uint8Array,b:Uint8Array)=>a.length===b.length&&a.every((v,i)=>v===b[i])
const concat=(a:Uint8Array,b:Uint8Array)=>{const out=new Uint8Array(a.length+b.length);out.set(a);out.set(b,a.length);return out}
function bounded(x:unknown,n:number):Uint8Array{
 if(!(x instanceof Uint8Array)||x.length!==n)throw new TypeError('Invalid H3 account bytes')
 return Uint8Array.from(x)
}
function base58(bytes:Uint8Array):string{
 let n=0n,zero=0,out=''
 for(const v of bytes)n=(n<<8n)|BigInt(v)
 while(zero<bytes.length&&bytes[zero]===0)zero++
 while(n){out=ALPHABET[Number(n%58n)]+out;n/=58n}
 return '1'.repeat(zero)+out
}
function unbase58(text:string):Uint8Array{
 if(!/^[1-9A-HJ-NP-Za-km-z]{1,72}$/.test(text))throw new TypeError('Invalid H3 account encoding')
 let n=0n,zero=0;const digits:number[]=[]
 for(const c of text)n=n*58n+BigInt(ALPHABET.indexOf(c))
 while(n){digits.push(Number(n&255n));n>>=8n}
 while(zero<text.length&&text[zero]==='1')zero++
 const out=new Uint8Array(zero+digits.length);out.set(digits.reverse(),zero)
 if(base58(out)!==text)throw new TypeError('Noncanonical H3 account encoding')
 return out
}
export function pqH3AccountDigest(publicKey:Uint8Array):Uint8Array{
 return sha3_384(concat(ADDRESS_DOMAIN,bounded(publicKey,PQ_H3_ACCOUNT_KEY_BYTES)))
}
export function encodePqH3AddressDigest(digest:Uint8Array):string{
 const d=bounded(digest,PQ_H3_ACCOUNT_DIGEST_BYTES)
 return PQ_H3_ADDRESS_PREFIX+base58(concat(d,sha3_384(concat(CHECKSUM_DOMAIN,d)).subarray(0,CHECKSUM_BYTES)))
}
export function decodePqH3Address(address:unknown):Uint8Array{
 if(typeof address!=='string'||!address.startsWith(PQ_H3_ADDRESS_PREFIX)||address.length>76)throw new TypeError('Invalid H3 account address')
 const b=unbase58(address.slice(PQ_H3_ADDRESS_PREFIX.length))
 if(b.length!==PQ_H3_ACCOUNT_DIGEST_BYTES+CHECKSUM_BYTES)throw new TypeError('Invalid H3 address length')
 const digest=b.subarray(0,PQ_H3_ACCOUNT_DIGEST_BYTES),checksum=b.subarray(PQ_H3_ACCOUNT_DIGEST_BYTES)
 if(!equal(checksum,sha3_384(concat(CHECKSUM_DOMAIN,digest)).subarray(0,CHECKSUM_BYTES))||encodePqH3AddressDigest(digest)!==address)
  throw new TypeError('Invalid H3 account checksum')
 return Uint8Array.from(digest)
}
export function pqH3Address(publicKey:Uint8Array):string{return encodePqH3AddressDigest(pqH3AccountDigest(publicKey))}
export function assertPqH3Address(address:unknown):asserts address is string{decodePqH3Address(address)}
/** Verify the full witness-to-address binding before handing key bytes to a signature verifier. */
export function pqH3BoundPublicKey(address:unknown,publicKey:Uint8Array):Uint8Array{
 const key=bounded(publicKey,PQ_H3_ACCOUNT_KEY_BYTES)
 if(!equal(decodePqH3Address(address),pqH3AccountDigest(key)))throw new TypeError('H3 public key does not match account address')
 return key
}
