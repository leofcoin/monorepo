/** Direct restricted native transfer for H3; canonical raw key/signature,
 * compact fixed-width account digests and raw dependency digests. */
import {encodeValue,decodeValue} from '@leofcoin/binary'
import {ml_dsa87} from '@noble/post-quantum/ml-dsa.js'
import {bytesToHex,hexToBytes} from '@noble/hashes/utils.js'
import {PQ_H3_ACCOUNT_DIGEST_BYTES,decodePqH3Address,encodePqH3AddressDigest,pqH3BoundPublicKey} from './pq-h3-address.js'
import {PQ_H3_MAX_TRANSACTION_BYTES,PQ_H3_NETWORK,PQ_H3_SCHEME,PQ_H3_ID_PREFIX,assertPqH3Id,pqH3ContentId,createPqH3SignaturePreimage,pqH3SignatureContext} from './pq-h3-profile.js'
import {assertPinnedPqH3Genesis,type PqH3Genesis} from './pq-h3-genesis.js'
const MAX=PQ_H3_MAX_TRANSACTION_BYTES, limits={maxBytes:MAX,maxDepth:6,maxNodes:64}
const same=(a:Uint8Array,b:Uint8Array)=>a.length===b.length&&a.every((v,i)=>v===b[i])
const check=(x:unknown,msg:string)=>{if(!x)throw new TypeError(msg)}
function bytes(x:unknown,max:number,exact=false){if(!(x instanceof Uint8Array)||!x.length||(exact?x.length!==max:x.length>max))throw new TypeError('Invalid bounded H3 transfer bytes');return Uint8Array.from(x)}
export interface H3TransferInput {from:string;recipient:string;amount:bigint;nonce:number;timestamp:number;priority?:boolean;dependsOn?:readonly string[]}
export interface H3TransferSigner {readonly network:typeof PQ_H3_NETWORK;readonly scheme:typeof PQ_H3_SCHEME;readonly chainId:string|undefined;readonly selectedAccount:string;readonly publicKey:Uint8Array;readonly locked:boolean;signPreimage(purpose:'transaction',preimage:Uint8Array):Uint8Array|Promise<Uint8Array>}
export type VerifiedH3Transfer=Readonly<{chainId:string;id:string;from:string;recipient:string;to:string;method:'transfer';amount:bigint;nonce:number;timestamp:number;priority:boolean|undefined;dependsOn:readonly string[];size:number}>
const verified=new WeakMap<object,Uint8Array>()
const dependencyPrefix=PQ_H3_ID_PREFIX+'transaction:'
export function encodeH3UnsignedTransfer(input:H3TransferInput):Uint8Array {
 check(input&&Object.keys(input).every(k=>['from','recipient','amount','nonce','timestamp','priority','dependsOn'].includes(k)),'Unknown H3 transfer field')
 const sender=decodePqH3Address(input.from),recipient=decodePqH3Address(input.recipient)
 check(typeof input.amount==='bigint'&&input.amount>0n&&input.amount<(1n<<256n),'Invalid H3 transfer amount')
 check(Number.isSafeInteger(input.nonce)&&input.nonce>=1&&Number.isSafeInteger(input.timestamp)&&input.timestamp>=0&&!Object.is(input.timestamp,-0),'Invalid H3 transfer coordinates')
 check(input.priority===undefined||typeof input.priority==='boolean','Invalid H3 transfer priority')
 const deps=input.dependsOn??[]
 check(Array.isArray(deps)&&deps.length<=8&&new Set(deps).size===deps.length,'Invalid H3 dependency list')
 const rawDeps=deps.map(id=>hexToBytes(assertPqH3Id(id,'transaction').slice(dependencyPrefix.length)))
 return encodeValue(['h3-transfer:v1',sender,recipient,input.amount,input.nonce,input.timestamp,input.priority??null,rawDeps],limits)
}
export function decodeH3UnsignedTransfer(encoded:Uint8Array):H3TransferInput {
 const raw=bytes(encoded,MAX),d=decodeValue(raw,limits)
 if(!Array.isArray(d)||d.length!==8||d[0]!=='h3-transfer:v1'||!Array.isArray(d[7])||!(d[6]===null||typeof d[6]==='boolean'))throw new TypeError('Invalid direct H3 transfer')
 const input:H3TransferInput={from:encodePqH3AddressDigest(bytes(d[1],PQ_H3_ACCOUNT_DIGEST_BYTES,true)),recipient:encodePqH3AddressDigest(bytes(d[2],PQ_H3_ACCOUNT_DIGEST_BYTES,true)),amount:d[3],nonce:d[4],timestamp:d[5],priority:d[6]===null?undefined:d[6],dependsOn:d[7].map(x=>dependencyPrefix+bytesToHex(bytes(x,64,true)))}
 check(same(encodeH3UnsignedTransfer(input),raw),'Noncanonical H3 transfer')
 return input
}
export function verifyH3Transfer(genesis:PqH3Genesis,encoded:Uint8Array):VerifiedH3Transfer {
 assertPinnedPqH3Genesis(genesis)
 const wire=bytes(encoded,MAX),d=decodeValue(wire,limits)
 if(!Array.isArray(d)||d.length!==4||d[0]!=='h3-signed-transfer:v1')throw new TypeError('Invalid H3 signed transfer')
 const content=bytes(d[1],MAX),input=decodeH3UnsignedTransfer(content),key=pqH3BoundPublicKey(input.from,bytes(d[2],2592,true)),sig=bytes(d[3],4627,true)
 check(same(encodeValue(['h3-signed-transfer:v1',content,key,sig],limits),wire),'Noncanonical H3 signed transfer')
 const preimage=createPqH3SignaturePreimage('transaction',genesis.chainId,content)
 check(ml_dsa87.verify(sig,preimage,key,{context:pqH3SignatureContext(genesis.chainId)}),'Invalid H3 signature')
 const id=pqH3ContentId('transaction',wire,genesis.chainId)
 check(!input.dependsOn?.includes(id),'Self-dependent H3 transaction')
 const result:VerifiedH3Transfer=Object.freeze({chainId:genesis.chainId,id,from:input.from,recipient:input.recipient,to:genesis.addresses.nativeToken,method:'transfer',amount:input.amount,nonce:input.nonce,timestamp:input.timestamp,priority:input.priority,dependsOn:Object.freeze([...(input.dependsOn??[])]),size:wire.length})
 verified.set(result,wire);return result
}
export function verifiedH3TransferBytes(tx:VerifiedH3Transfer):Uint8Array {
 const b=verified.get(tx);if(!b)throw new Error('Locally verified H3 transfer required');return Uint8Array.from(b)
}
export async function signH3Transfer(genesis:PqH3Genesis,encoded:Uint8Array,signer:H3TransferSigner):Promise<VerifiedH3Transfer> {
 assertPinnedPqH3Genesis(genesis)
 const content=bytes(encoded,MAX),input=decodeH3UnsignedTransfer(content)
 const key=()=>{
  check(signer&&signer.network===PQ_H3_NETWORK&&signer.scheme===PQ_H3_SCHEME&&signer.chainId===genesis.chainId&&signer.selectedAccount===input.from&&!signer.locked&&typeof signer.signPreimage==='function','Matching explicit H3 signer required')
  return pqH3BoundPublicKey(input.from,signer.publicKey)
 }
 const publicKey=key(),signature=bytes(await signer.signPreimage('transaction',createPqH3SignaturePreimage('transaction',genesis.chainId,content)),4627,true)
 check(same(publicKey,key()),'H3 signer changed')
 return verifyH3Transfer(genesis,encodeValue(['h3-signed-transfer:v1',content,publicKey,signature],limits))
}
