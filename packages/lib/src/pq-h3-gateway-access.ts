/** Explicitly opt-in, deterministic bounded gateway-access contract. No guest
 * code, routing identifiers, bearer credentials or per-tunnel transactions.
 * Account nonces and finality are the ordinary certified H3 transaction path. */
import {encodeValue,decodeValue} from '@leofcoin/binary'
import {ml_dsa87} from '@noble/post-quantum/ml-dsa.js'
import {bytesToHex,hexToBytes} from '@noble/hashes/utils.js'
import {sha3_512} from '@noble/hashes/sha3.js'
import {assertPqH3Address,decodePqH3Address,encodePqH3AddressDigest,pqH3BoundPublicKey,pqH3Address} from './pq-h3-address.js'
import {assertPinnedPqH3Genesis,H3_GATEWAY_ACCESS_POLICY,type PqH3Genesis} from './pq-h3-genesis.js'
import {assertPqH3Id,pqH3ContentId,createPqH3SignaturePreimage,pqH3SignatureContext,PQ_H3_NETWORK,PQ_H3_SCHEME,PQ_H3_MAX_TRANSACTION_BYTES,PQ_H3_MAX_BLOCK_TRANSACTIONS,PQ_H3_HEIGHT_LIMIT,PQ_H3_ID_PREFIX} from './pq-h3-profile.js'
import {publicChainId} from './pq-h3-public-profile.js'
import type {H3TransferSigner} from './pq-h3-transactions.js'
const MAX=PQ_H3_MAX_TRANSACTION_BYTES,limits={maxBytes:MAX,maxDepth:6,maxNodes:64}
const check=(x:unknown,msg:string)=>{if(!x)throw new TypeError(msg)}
const same=(a:Uint8Array,b:Uint8Array)=>a.length===b.length&&a.every((v,i)=>v===b[i])
const bytes=(x:unknown,n:number,exact=true)=>{if(!(x instanceof Uint8Array)||!x.length||(exact?x.length!==n:x.length>n))throw TypeError('Invalid bounded gateway bytes');return Uint8Array.from(x)}
const text=new TextEncoder(),dependencyPrefix=PQ_H3_ID_PREFIX+'transaction:'
const peer=(x:unknown):x is string=>typeof x==='string'&&/^pq-peer1:[0-9a-f]{128}$/.test(x)
export const H3_GATEWAY_MAX_DURATION=4096n
// An active owner or grant requires a finalized transaction within its lease.
// This is the protocol's natural bound, not an arbitrary admission cap.
export const H3_GATEWAY_MAX_ACTIVE_RECORDS=Number(H3_GATEWAY_MAX_DURATION)*PQ_H3_MAX_BLOCK_TRANSACTIONS
export const H3_GATEWAY_REGISTRY_MAX_BYTES=3*1024*1024
export const H3_GATEWAY_PROOF_BYTES=2592+4627
export type H3GatewayKind='register'|'grant'|'revoke'
export type H3GatewayInput={from:string;kind:H3GatewayKind;client:string|null;expiresAt:bigint|null;nonce:number;timestamp:number;dependsOn?:readonly string[]}
export type VerifiedH3GatewayAccess=Readonly<{chainId:string;id:string;from:string;to:string;method:'gateway-access';kind:H3GatewayKind;client:string|null;expiresAt:bigint|null;amount:0n;nonce:number;timestamp:number;priority:undefined;dependsOn:readonly string[];size:number}>
export type H3GatewayGrant=Readonly<{client:string;expiresAt:bigint}>
export type H3GatewayRegistration=Readonly<{owner:string;expiresAt:bigint;grants:readonly H3GatewayGrant[]}>
export type H3GatewayRegistry=Readonly<{chainId:string;registrations:readonly H3GatewayRegistration[]}>
const verified=new WeakMap<object,Uint8Array>()
type RegistryMeta={count:number;earliest:bigint;digest?:Uint8Array}
const states=new WeakMap<object,RegistryMeta>(),rows=new WeakMap<object,{count:number;earliest:bigint}>(),packedRows=new WeakMap<object,unknown>(),packedGrants=new WeakMap<object,readonly [Uint8Array,bigint]>()
const search=<T>(values:readonly T[],key:string,get:(x:T)=>string)=>{let lo=0,hi=values.length;while(lo<hi){const mid=(lo+hi)>>>1;if(get(values[mid])<key)lo=mid+1;else hi=mid}return lo}
const ownerOf=(r:H3GatewayRegistration)=>r.owner,clientOf=(g:H3GatewayGrant)=>g.client
const kinds=['register','grant','revoke'] as const
const coord=(x:unknown):x is bigint=>typeof x==='bigint'&&x>=0n&&x<PQ_H3_HEIGHT_LIMIT
// Deliberately disabled for the EXISTING public genesis in development. A
// coordinated release must replace this with an independently reviewed future
// certified height AFTER checking the actual live height and upgrade readiness.
export const H3_PUBLIC_GATEWAY_ACTIVATION_HEIGHT:bigint|undefined=undefined
export function h3GatewayActivationHeight(genesis:PqH3Genesis):bigint|undefined{
 assertPinnedPqH3Genesis(genesis)
 if(genesis.chainId===publicChainId)return H3_PUBLIC_GATEWAY_ACTIVATION_HEIGHT
 // Explicit synthetic local fixture only; exercises the activation boundary.
 return genesis.gatewayPolicy===H3_GATEWAY_ACCESS_POLICY?2n:undefined
}
export function h3GatewayEnabledAt(genesis:PqH3Genesis,height:bigint){const activation=h3GatewayActivationHeight(genesis);return coord(height)&&activation!==undefined&&height>=activation}
function policy(genesis:PqH3Genesis){check(h3GatewayActivationHeight(genesis)!==undefined,'H3 gateway contract is not scheduled for this pinned chain')}
export function gatewayContractAddress(genesis:PqH3Genesis){policy(genesis);return pqH3ContentId('contract',encodeValue(['h3-gateway-access-contract:v1',hexToBytes(genesis.chainId.slice(-128))]))}
export function encodeH3UnsignedGatewayAccess(input:H3GatewayInput):Uint8Array{
 check(input&&Object.keys(input).every(k=>['from','kind','client','expiresAt','nonce','timestamp','dependsOn'].includes(k)),'Unknown H3 gateway field')
 const index=kinds.indexOf(input.kind),from=decodePqH3Address(input.from)
 check(index>=0&&Number.isSafeInteger(input.nonce)&&input.nonce>=1&&Number.isSafeInteger(input.timestamp)&&input.timestamp>=0&&!Object.is(input.timestamp,-0),'Invalid gateway coordinates')
 if(input.kind==='register')check(input.client===null&&coord(input.expiresAt)&&input.expiresAt>0n,'Invalid gateway registration')
 else {check(typeof input.client==='string'&&input.client!==input.from,'Invalid gateway client');if(input.kind==='grant')check(coord(input.expiresAt)&&input.expiresAt>0n,'Invalid gateway expiry');else check(input.expiresAt===null,'Revocation cannot set expiry')}
 const deps=input.dependsOn??[];check(Array.isArray(deps)&&deps.length<=8&&new Set(deps).size===deps.length,'Invalid gateway dependency list')
 return encodeValue(['h3-gateway-access:v1',index,from,input.client===null?null:decodePqH3Address(input.client),input.expiresAt,input.nonce,input.timestamp,deps.map(id=>hexToBytes(assertPqH3Id(id,'transaction').slice(dependencyPrefix.length)))],limits)
}
export function decodeH3UnsignedGatewayAccess(encoded:Uint8Array):H3GatewayInput{
 const raw=bytes(encoded,MAX,false),d=decodeValue(raw,limits)
 check(Array.isArray(d)&&d.length===8&&d[0]==='h3-gateway-access:v1'&&Number.isInteger(d[1])&&d[1]>=0&&d[1]<3&&Array.isArray(d[7]),'Invalid gateway transaction frame')
 const input:H3GatewayInput={kind:kinds[d[1]],from:encodePqH3AddressDigest(bytes(d[2],48)),client:d[3]===null?null:encodePqH3AddressDigest(bytes(d[3],48)),expiresAt:d[4],nonce:d[5],timestamp:d[6],dependsOn:d[7].map((x:unknown)=>dependencyPrefix+bytesToHex(bytes(x,64)))}
 check(same(encodeH3UnsignedGatewayAccess(input),raw),'Noncanonical H3 gateway access');return input
}
export function verifyH3GatewayAccess(genesis:PqH3Genesis,encoded:Uint8Array):VerifiedH3GatewayAccess{
 policy(genesis);const wire=bytes(encoded,MAX,false),d=decodeValue(wire,limits)
 check(Array.isArray(d)&&d.length===4&&d[0]==='h3-signed-gateway-access:v1','Invalid signed gateway transaction')
 const content=bytes(d[1],MAX,false),input=decodeH3UnsignedGatewayAccess(content),key=pqH3BoundPublicKey(input.from,bytes(d[2],2592)),sig=bytes(d[3],4627)
 check(same(encodeValue(['h3-signed-gateway-access:v1',content,key,sig],limits),wire),'Noncanonical signed gateway access')
 check(ml_dsa87.verify(sig,createPqH3SignaturePreimage('transaction',genesis.chainId,content),key,{context:pqH3SignatureContext(genesis.chainId)}),'Invalid gateway wallet signature')
 const id=pqH3ContentId('transaction',wire,genesis.chainId);check(!input.dependsOn?.includes(id),'Self-dependent gateway request')
 const result:VerifiedH3GatewayAccess=Object.freeze({chainId:genesis.chainId,id,from:input.from,to:gatewayContractAddress(genesis),method:'gateway-access',kind:input.kind,client:input.client,expiresAt:input.expiresAt,amount:0n,nonce:input.nonce,timestamp:input.timestamp,priority:undefined,dependsOn:Object.freeze([...(input.dependsOn??[])]),size:wire.length});verified.set(result,wire);return result
}
export function verifiedH3GatewayAccessBytes(tx:VerifiedH3GatewayAccess){const raw=verified.get(tx);if(!raw)throw Error('Verified gateway access required');return Uint8Array.from(raw)}
export async function signH3GatewayAccess(genesis:PqH3Genesis,encoded:Uint8Array,signer:H3TransferSigner){
 policy(genesis);const content=bytes(encoded,MAX,false),input=decodeH3UnsignedGatewayAccess(content)
 const key=()=>{check(signer&&signer.network===PQ_H3_NETWORK&&signer.scheme===PQ_H3_SCHEME&&signer.chainId===genesis.chainId&&signer.selectedAccount===input.from&&!signer.locked&&typeof signer.signPreimage==='function','Matching explicit gateway signer required');return pqH3BoundPublicKey(input.from,signer.publicKey)}
 const publicKey=key(),signature=bytes(await signer.signPreimage('transaction',createPqH3SignaturePreimage('transaction',genesis.chainId,content)),4627)
 check(same(publicKey,key()),'Gateway signer changed');return verifyH3GatewayAccess(genesis,encodeValue(['h3-signed-gateway-access:v1',content,publicKey,signature],limits))
}
function immutableRow(owner:string,expiresAt:bigint,grants:readonly H3GatewayGrant[]):H3GatewayRegistration{
 let earliest=expiresAt;for(const grant of grants)if(grant.expiresAt<earliest)earliest=grant.expiresAt
 const row=Object.freeze({owner,expiresAt,grants:Object.freeze([...grants])});rows.set(row,{count:grants.length+1,earliest});return row
}
function state(genesis:PqH3Genesis,registrations:readonly H3GatewayRegistration[]):H3GatewayRegistry{
 let count=0,earliest=PQ_H3_HEIGHT_LIMIT;for(const r of registrations){const meta=rows.get(r)!;count+=meta.count;if(meta.earliest<earliest)earliest=meta.earliest}
 check(count<=H3_GATEWAY_MAX_ACTIVE_RECORDS,'Gateway registry exceeds protocol transaction/lease budget')
 const result=Object.freeze({chainId:genesis.chainId,registrations:Object.freeze([...registrations])});states.set(result,{count,earliest});return result
}
export function initializeH3GatewayRegistry(genesis:PqH3Genesis){policy(genesis);return state(genesis,[])}
function validateState(genesis:PqH3Genesis,current:H3GatewayRegistry){
 policy(genesis);if(current?.chainId===genesis.chainId&&states.has(current))return;check(current?.chainId===genesis.chainId&&Array.isArray(current.registrations)&&current.registrations.length<=H3_GATEWAY_MAX_ACTIVE_RECORDS,'Invalid gateway registry state')
 let prior='',count=0;for(const r of current.registrations){decodePqH3Address(r.owner);check(r.owner>prior&&coord(r.expiresAt)&&Array.isArray(r.grants)&&r.grants.length<=H3_GATEWAY_MAX_ACTIVE_RECORDS-count-1,'Invalid gateway owner registration');prior=r.owner;count+=1+r.grants.length;let client='';for(const g of r.grants){decodePqH3Address(g.client);check(g.client>client&&g.client!==r.owner&&coord(g.expiresAt)&&g.expiresAt<=r.expiresAt,'Invalid gateway grant state');client=g.client}}
}
function canonicalState(genesis:PqH3Genesis,current:H3GatewayRegistry){
 validateState(genesis,current);if(states.has(current))return current
 return state(genesis,current.registrations.map(r=>immutableRow(r.owner,r.expiresAt,r.grants.map(g=>Object.freeze({client:g.client,expiresAt:g.expiresAt})))))
}
/** Expiry is an exclusive certified height; pruning is deterministic. Reuse an
 * unchanged immutable registry until its earliest expiry, and unaffected rows. */
export function advanceH3GatewayRegistry(genesis:PqH3Genesis,current:H3GatewayRegistry,height:bigint){
 check(h3GatewayEnabledAt(genesis,height),'Gateway contract not active at certified height');current=canonicalState(genesis,current)
 if(states.get(current)!.earliest>height)return current
 const next=[];for(const r of current.registrations){if(r.expiresAt<=height)continue;if(rows.get(r)!.earliest>height){next.push(r);continue}next.push(immutableRow(r.owner,r.expiresAt,r.grants.filter(g=>g.expiresAt>height)))}
 return state(genesis,next)
}
export function applyH3GatewayAccess(genesis:PqH3Genesis,current:H3GatewayRegistry,tx:VerifiedH3GatewayAccess,height:bigint){
 verifiedH3GatewayAccessBytes(tx);check(tx.chainId===genesis.chainId,'Wrong gateway transaction chain')
 const active=advanceH3GatewayRegistry(genesis,current,height),registrations=[...active.registrations],i=search(registrations,tx.from,ownerOf),existing=registrations[i]?.owner===tx.from?registrations[i]:undefined
 if(tx.expiresAt!==null)check(tx.expiresAt>height&&tx.expiresAt-height<=H3_GATEWAY_MAX_DURATION,'Gateway expiry outside certified-height policy')
 if(tx.kind==='register'){
  if(existing)check(existing.grants.every(g=>g.expiresAt<=tx.expiresAt!),'Registration renewal cannot shorten granted access')
  const owner=immutableRow(tx.from,tx.expiresAt!,existing?.grants??[]);if(existing)registrations[i]=owner;else registrations.splice(i,0,owner)
 }else{
  if(!existing)throw Error('Active gateway owner registration required')
  const grants=[...existing.grants],g=search(grants,tx.client!,clientOf),found=grants[g]?.client===tx.client
  if(tx.kind==='grant'){
   check(tx.expiresAt!<=existing.expiresAt,'Grant exceeds owner registration expiry')
   const entry=Object.freeze({client:tx.client!,expiresAt:tx.expiresAt!});if(found)grants[g]=entry;else grants.splice(g,0,entry)
  }else {check(found,'No active gateway grant to revoke');grants.splice(g,1)}
  registrations[i]=immutableRow(existing.owner,existing.expiresAt,grants)
 }
 return state(genesis,registrations)
}
export function h3GatewayRegistration(genesis:PqH3Genesis,current:H3GatewayRegistry,owner:string,height:bigint){
 validateState(genesis,current);check(h3GatewayEnabledAt(genesis,height),'Gateway contract not active at certified height');const r=current.registrations[search(current.registrations,owner,ownerOf)];return r?.owner===owner&&r.expiresAt>height?r:undefined
}
export function isH3GatewayRegistered(genesis:PqH3Genesis,current:H3GatewayRegistry,owner:string,height:bigint){return !!h3GatewayRegistration(genesis,current,owner,height)}
export function isH3GatewayAllowed(genesis:PqH3Genesis,current:H3GatewayRegistry,owner:string,client:string,height:bigint){const r=h3GatewayRegistration(genesis,current,owner,height);if(!r)return false;const grant=r.grants[search(r.grants,client,clientOf)];return grant?.client===client&&grant.expiresAt>height}
/** Wallet-local discovery, not an admission cap. All matches are counted;
 * callers may display a bounded sorted prefix and enter another wallet. */
export function h3GatewayAuthorizedOwners(genesis:PqH3Genesis,current:H3GatewayRegistry,client:string,height:bigint,limit=128){
 validateState(genesis,current);check(h3GatewayEnabledAt(genesis,height),'Gateway contract not active at certified height');assertPqH3Address(client);check(Number.isSafeInteger(limit)&&limit>=0&&limit<=128,'Invalid gateway discovery display limit')
 const owners:string[]=[];let total=0
 for(const r of current.registrations){if(r.expiresAt<=height)continue;const grant=r.grants[search(r.grants,client,clientOf)];if(grant?.client!==client||grant.expiresAt<=height)continue;total++;if(owners.length<limit)owners.push(r.owner)}
 return {owners,total}
}
/** Canonical compact state bytes for independent snapshot commitment. The
 * original address checksum is verified before deriving the raw 48-byte key.
 * Registry is not serialized on every request or copied via worker IPC. */
export function encodeH3GatewayRegistry(genesis:PqH3Genesis,current:H3GatewayRegistry){
 current=canonicalState(genesis,current)
 const registrations=current.registrations.map(r=>{let packed=packedRows.get(r);if(!packed){packed=[decodePqH3Address(r.owner),r.expiresAt,r.grants.map(g=>{let entry=packedGrants.get(g);if(!entry){entry=[decodePqH3Address(g.client),g.expiresAt];packedGrants.set(g,entry)}return entry})];packedRows.set(r,packed)}return packed})
 return encodeValue(['h3-gateway-registry:v1',hexToBytes(genesis.chainId.slice(-128)),registrations],{maxBytes:H3_GATEWAY_REGISTRY_MAX_BYTES,maxDepth:8,maxNodes:4*H3_GATEWAY_MAX_ACTIVE_RECORDS+16})
}
export function h3GatewayRegistryDigest(genesis:PqH3Genesis,current:H3GatewayRegistry){
 current=canonicalState(genesis,current);const meta=states.get(current)!;if(!meta.digest)meta.digest=sha3_512(encodeH3GatewayRegistry(genesis,current));return Uint8Array.from(meta.digest)
}
/** Private, challenge-bound wallet proof carried only by the authenticated PQ
 * gateway session. Never a transaction, bearer credential or public peer ID. */
export function h3GatewayProofFrame(chainId:string,role:'owner'|'client',owner:string,signerPeer:string,verifierPeer:string,challenge:Uint8Array){
 assertPqH3Id(chainId,'chain');check(role==='owner'||role==='client','Invalid gateway proof role');check(peer(signerPeer)&&peer(verifierPeer)&&signerPeer!==verifierPeer,'Invalid gateway peer scope')
 const frame=new Uint8Array(4+64*4+48+1);frame.set(text.encode('LGW1'));frame.set(hexToBytes(chainId.slice(-128)),4);frame.set(hexToBytes(signerPeer.slice(-128)),68);frame.set(hexToBytes(verifierPeer.slice(-128)),132);frame.set(bytes(challenge,64),196);frame.set(decodePqH3Address(owner),260);frame[308]=role==='owner'?0:1;return frame
}
export function verifyH3GatewayPeerProof(chainId:string,role:'owner'|'client',owner:string,signerPeer:string,verifierPeer:string,challenge:Uint8Array,proof:Uint8Array){
 const raw=bytes(proof,H3_GATEWAY_PROOF_BYTES),key=raw.slice(0,2592),signature=raw.slice(2592),account=pqH3Address(key)
 check(role!=='owner'||account===owner,'Gateway owner key mismatch')
 check(ml_dsa87.verify(signature,h3GatewayProofFrame(chainId,role,owner,signerPeer,verifierPeer,challenge),key,{context:text.encode('Leofcoin:H3:gateway-peer:v1')}),'Invalid gateway wallet peer proof');return account
}
