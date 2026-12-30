/** Public input only. Produces a review artifact; never activates a network. */
import {createHash,X509Certificate} from 'node:crypto'
import {pathToFileURL} from 'node:url'
import {resolve} from 'node:path'
import {ContractMessage} from '@leofcoin/messages'
import {createPqH3Genesis,encodePqH3Genesis,validatePqH3Genesis,pqH3GenesisContractBytes,pqH3GenesisValidatorKey} from '@leofcoin/lib/pq-h3-genesis'
import {assertPqH3Address,pqH3Address,PQ_H3_ACCOUNT_KEY_BYTES} from '@leofcoin/lib/pq-h3-address'
import {readPublicJson} from './pq-h3-public-json.js'

export const PLAN_SCHEMA='leofcoin:h3-public-testnet-plan:v1'
export const BUNDLE_SCHEMA='leofcoin:h3-public-testnet-bundle:v1'
export const ADMISSION_PLAN_SCHEMA='leofcoin:h3-admission-controlled-plan:v1'
export const ADMISSION_BUNDLE_SCHEMA='leofcoin:h3-admission-controlled-bundle:v1'
const digest=bytes=>createHash('sha512').update(bytes).digest('hex')
const demo=new Set([
 'lfc:qSoqSaWu6THa8iG8ueHiNwvgnUuY77D5MTzMQMvW1kHT8veRQofhMcrPrUyUVe3abAUrD7H',
 'lfc:xwDGmkGh3zeHE6EhAXnRv5TJVX11DceYvQFBESehPiPYDXQGAXH7eqhKPb7yKUEBLX8CdQQ',
 'lfc:66XFBrpChgwjJoxNvAqhkycEW9seKVNfJfT2VGTpRHEpDEn58LyN8GCXBnLbanMGHSTufX5',
 'lfc:RL74kazoSxqhpbVYpWS4uUoYkXuCrmSe24yivAJ1dS3Gad3t1JfzuFQYP57CyQbw2AFk2Fa'
])
const fields=(value,keys,label)=>{
 if(!value||Object.getPrototypeOf(value)!==Object.prototype||Object.keys(value).length!==keys.length||Reflect.ownKeys(value).length!==keys.length||keys.some(k=>!Object.hasOwn(value,k)||!('value' in Object.getOwnPropertyDescriptor(value,k))))throw Error('Invalid public '+label+' fields')
}
const order=(a,b)=>a<b?-1:a>b?1:0
const amount=value=>{if(typeof value!=='string'||!(/^[1-9][0-9]{0,77}$/).test(value))throw Error('Expected canonical positive base units');return value}
const account=value=>{assertPqH3Address(value);if(demo.has(value))throw Error('Public demonstration identity is not eligible');return value}
export function decodePublicBase64(value,max,exact){
 if(typeof value!=='string'||value.length>Math.ceil(max/3)*4||!value.length||!(/^[A-Za-z0-9+/]+={0,2}$/).test(value))throw Error('Invalid public base64')
 const bytes=Buffer.from(value,'base64');if(bytes.length>max||exact!==undefined&&bytes.length!==exact||bytes.toString('base64')!==value)throw Error('Noncanonical public base64 length or encoding');return bytes
}
function certificate(value){
 if(typeof value!=='string'||Buffer.byteLength(value)>32768||!/^-----BEGIN CERTIFICATE-----\r?\n[A-Za-z0-9+/=\r\n]+-----END CERTIFICATE-----\r?\n?$/.test(value))throw Error('Expected one public certificate PEM')
 const cert=new X509Certificate(value)
 if(cert.ca||cert.publicKey.asymmetricKeyType!=='ml-dsa-87'||cert.subject!==cert.issuer||!cert.verify(cert.publicKey)||!cert.checkHost('localhost',{subject:'never'}))throw Error('Expected self-signed ML-DSA-87 leaf with localhost SAN')
 return {pem:cert.toString(),pin:digest(cert.raw),key:digest(cert.publicKey.export({type:'spki',format:'der'})),subject:cert.subject}
}
// A distinct pinned admission testnet. The peer certificates are still
// operator-provisioned; this does NOT enable untrusted public peer enrollment.
export function prepareH3AdmissionTestnet(input){
 fields(input,['schema','chainId','genesisBase64','peers'],'admission plan')
 if(input.schema!==ADMISSION_PLAN_SCHEMA)throw Error('Unsupported controlled admission plan')
 const bytes=decodePublicBase64(input.genesisBase64,2*1024*1024),g=validatePqH3Genesis(bytes,input.chainId),policy=g.validatorPolicy
 if(!policy||!Array.isArray(input.peers)||input.peers.length<4||input.peers.length>policy.maxCandidates)throw Error('Separately pinned admission genesis and bounded peer list required')
 const ids=new Set(),addresses=new Set(),pins=new Set(),subjects=new Set(),keys=new Set()
 const peers=input.peers.map(v=>{
  fields(v,['peerId','account','certificate'],'admission peer')
  const address=account(v.account),c=certificate(v.certificate)
  if(typeof v.peerId!=='string'||!(/^[a-z][a-z0-9-]{0,47}$/).test(v.peerId)||['server','constructor','prototype'].includes(v.peerId)||ids.has(v.peerId)||addresses.has(address)||pins.has(c.pin)||subjects.has(c.subject)||keys.has(c.key))throw Error('Admission peer IDs, account addresses and transport keys must be distinct')
  ids.add(v.peerId);addresses.add(address);pins.add(c.pin);subjects.add(c.subject);keys.add(c.key)
  return {peerId:v.peerId,account:address,certificate:c.pem}
 }).sort((a,b)=>order(a.account,b.account))
 if(!g.committee.every(a=>addresses.has(a)))throw Error('Every initial validator needs an independently pinned peer certificate')
 const bundle={schema:ADMISSION_BUNDLE_SCHEMA,scope:'controlled-admission-testnet-only',chainId:g.chainId,genesisBase64:Buffer.from(encodePqH3Genesis(g)).toString('base64'),policy:{committeeSize:4,quorum:3,nativeTransfersOnly:false,validatorAdmission:true,...(g.contractPolicy?{contractPolicy:g.contractPolicy}:{}),zeroFees:true,zeroRewards:true,syntheticUnitsOnly:true,validatorTransport:'pinned-loopback-over-controlled-overlay',publicActivation:false},validators:peers}
 return {bundle,bundleSha512:digest(JSON.stringify(bundle))}
}
export function prepareH3PublicTestnet(input){
 if(input?.schema===ADMISSION_PLAN_SCHEMA)return prepareH3AdmissionTestnet(input)
 fields(input,['schema','creator','initial','target','allocations','dexFactory','validators'],'plan')
 if(input.schema!==PLAN_SCHEMA||typeof input.dexFactory!=='boolean'||!Array.isArray(input.validators)||input.validators.length!==4||!Array.isArray(input.allocations)||input.allocations.length<4||input.allocations.length>100)throw Error('Only fixed four-validator H3 research plans are supported')
 const creator=account(input.creator),initial=amount(input.initial),target=amount(input.target)
 if(target!==initial)throw Error('Zero-issuance research testnet requires equal target and initial supply')
 const ids=new Set(),addresses=new Set(),pins=new Set(),subjects=new Set(),keys=new Set()
 const validators=input.validators.map(v=>{
  fields(v,['peerId','publicKeyBase64','certificate'],'validator')
  if(typeof v.peerId!=='string'||!(/^[a-z][a-z0-9-]{0,47}$/).test(v.peerId)||['server','constructor','prototype'].includes(v.peerId)||ids.has(v.peerId))throw Error('Invalid or duplicate peer ID')
  const key=decodePublicBase64(v.publicKeyBase64,PQ_H3_ACCOUNT_KEY_BYTES,PQ_H3_ACCOUNT_KEY_BYTES),address=account(pqH3Address(key)),c=certificate(v.certificate)
  if(addresses.has(address)||pins.has(c.pin)||subjects.has(c.subject)||keys.has(c.key))throw Error('Validator accounts, certificates, subjects and transport keys must be distinct')
  ids.add(v.peerId);addresses.add(address);pins.add(c.pin);subjects.add(c.subject);keys.add(c.key)
  return {peerId:v.peerId,key,address,certificate:c.pem}
 }).sort((a,b)=>order(a.address,b.address))
 const allocations=input.allocations.map(a=>{fields(a,['address','amount'],'allocation');return {address:account(a.address),amount:amount(a.amount)}})
 const genesis=createPqH3Genesis({creator,target,initial,allocations,committee:validators.map(v=>v.key),dexFactory:input.dexFactory})
 const bytes=Buffer.from(encodePqH3Genesis(genesis));validatePqH3Genesis(bytes,genesis.chainId)
 // Roster index binds each transport entry; account witnesses and allocations occur only in genesis.
 const bundle={schema:BUNDLE_SCHEMA,scope:'public-testnet-preparation-only',chainId:genesis.chainId,genesisBase64:bytes.toString('base64'),policy:{committeeSize:4,quorum:3,nativeTransfersOnly:true,zeroFees:true,zeroRewards:true,syntheticUnitsOnly:true,validatorTransport:'pinned-loopback-over-controlled-overlay',publicActivation:false},validators:validators.map(v=>({peerId:v.peerId,certificate:v.certificate}))}
 return {bundle,bundleSha512:digest(JSON.stringify(bundle))}
}
export function verifyH3PublicTestnet(input,expectedChainId,expectedBundleSha512){
 fields(input,['bundle','bundleSha512'],'bundle wrapper');const b=input.bundle
 fields(b,['schema','scope','chainId','genesisBase64','policy','validators'],'bundle')
 if(typeof expectedBundleSha512!=='string'||!(/^[0-9a-f]{128}$/).test(expectedBundleSha512)||typeof expectedChainId!=='string'||expectedChainId!==b.chainId||input.bundleSha512!==expectedBundleSha512||!Array.isArray(b.validators))throw Error('Independent chain and bundle pins required')
 const genesis=validatePqH3Genesis(decodePublicBase64(b.genesisBase64,2*1024*1024),expectedChainId)
 if(b.schema===ADMISSION_BUNDLE_SCHEMA){
  const rebuilt=prepareH3AdmissionTestnet({schema:ADMISSION_PLAN_SCHEMA,chainId:expectedChainId,genesisBase64:b.genesisBase64,peers:b.validators})
  if(rebuilt.bundleSha512!==expectedBundleSha512||JSON.stringify(rebuilt)!==JSON.stringify(input))throw Error('Controlled admission bundle differs from its independent pin')
  return rebuilt
 }
 if(genesis.validatorPolicy||genesis.contractPolicy||b.validators.length!==4)throw Error('Static H3 bundle requires fixed roster and native transfer-only genesis')

 const native=new ContractMessage(pqH3GenesisContractBytes(genesis,'nativeToken')).decoded
 const [target,initial,allocations]=native.constructorParameters
 const rebuilt=prepareH3PublicTestnet({schema:PLAN_SCHEMA,creator:native.creator,target,initial,allocations,dexFactory:Object.hasOwn(genesis.addresses,'dexFactory'),validators:b.validators.map((v,i)=>{fields(v,['peerId','certificate'],'public validator');return {peerId:v.peerId,publicKeyBase64:Buffer.from(pqH3GenesisValidatorKey(genesis,genesis.committee[i])).toString('base64'),certificate:v.certificate}})})
 if(rebuilt.bundleSha512!==expectedBundleSha512||JSON.stringify(rebuilt)!==JSON.stringify(input))throw Error('Bundle differs from canonical independently rebuilt public plan')
 return rebuilt
}
export function resolveH3PublicValidators(input,chainPin,bundlePin){
 const verified=verifyH3PublicTestnet(input,chainPin,bundlePin),genesis=validatePqH3Genesis(decodePublicBase64(verified.bundle.genesisBase64,2*1024*1024),chainPin)
 return verified.bundle.validators.map((v,i)=>({peerId:v.peerId,account:genesis.validatorPolicy?v.account:genesis.committee[i],certificate:v.certificate,certificateSha512:certificate(v.certificate).pin}))
}
async function main(args){
 if(args.length===2&&args[0]==='prepare'){console.log(JSON.stringify(prepareH3PublicTestnet(await readPublicJson(args[1],1024*1024)),null,2));return}
 if(args.length===4&&args[0]==='verify'){const result=verifyH3PublicTestnet(await readPublicJson(args[1],8*1024*1024),args[2],args[3]);console.log(JSON.stringify({valid:true,chainId:result.bundle.chainId,bundleSha512:result.bundleSha512,publicActivation:false}));return}
 throw Error('Usage: prepare-pq-h3-testnet.js prepare <public-plan.json> | verify <bundle.json> <independent-chain-id> <independent-bundle-sha512>')
}
if(process.argv[1]&&pathToFileURL(resolve(process.argv[1])).href===import.meta.url)main(process.argv.slice(2)).catch(error=>{console.error(error.message);process.exitCode=1})
