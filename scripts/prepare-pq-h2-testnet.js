/** Public-input-only H2 testnet commissioning candidate. No network/key access or activation. */
import {createHash,X509Certificate} from 'node:crypto'
import {pathToFileURL} from 'node:url'
import {resolve} from 'node:path'
import {createPqH2Genesis,encodePqH2Genesis,validatePqH2Genesis} from '@leofcoin/lib/pq-h2-genesis'
import {readPublicJson} from './validate-pq-genesis.js'

export const PLAN_SCHEMA='leofcoin:h2-public-testnet-plan:v1'
export const BUNDLE_SCHEMA='leofcoin:h2-public-testnet-bundle:v1'
const digest=(bytes,algorithm='sha512')=>createHash(algorithm).update(bytes).digest('hex')
// Public fingerprints of the known deterministic local-demo wallets. Never commission them.
const DEMO_ACCOUNTS=new Set(['0da901471d9922ea1675d4a2ffc71bdd2c8122df31253c2ecbe030507a61ea76','2cb36059b3724961d40269eec29b810a24aa96878fbab08dea7472e22b43622f','c33a0f17616ad61873f96bda108fb795e3f332e506136f0271e22e55f609f484','e22d67151571556bbecaba9131e0cc11701616d737054324b54d8e599333ca2c'])
const fields=(value,keys,label)=>{
 if(!value||Object.getPrototypeOf(value)!==Object.prototype||Object.keys(value).length!==keys.length||keys.some(k=>!Object.hasOwn(value,k)))throw Error('Invalid public '+label+' fields')
}
const order=(a,b)=>a<b?-1:a>b?1:0
const amount=value=>{if(typeof value!=='string'||!(/^[1-9][0-9]{0,77}$/).test(value)||BigInt(value).toString()!==value)throw Error('Expected canonical positive base units');return value}
const account=value=>{if(typeof value!=='string'||!(/^lfc-pq1:[0-9a-f]{5184}$/).test(value)||DEMO_ACCOUNTS.has(digest(value,'sha256')))throw Error('Invalid, noncanonical or public demonstration identity');return value}
function certificate(value){
 if(typeof value!=='string'||Buffer.byteLength(value)>32768||!/^-----BEGIN CERTIFICATE-----\r?\n[A-Za-z0-9+/=\r\n]+-----END CERTIFICATE-----\r?\n?$/.test(value))throw Error('Expected exactly one public certificate PEM')
 const cert=new X509Certificate(value)
 if(cert.ca||cert.publicKey.asymmetricKeyType!=='ml-dsa-87'||cert.subject!==cert.issuer||!cert.verify(cert.publicKey)||!cert.checkHost('localhost',{subject:'never'}))throw Error('Expected self-signed ML-DSA-87 leaf with localhost SAN')
 return {certificate:cert.toString(),certificateSha512:digest(cert.raw),subject:cert.subject}
}
export function prepareH2PublicTestnet(input){
 fields(input,['schema','creator','initial','target','allocations','dexFactory','validators'],'plan')
 if(input.schema!==PLAN_SCHEMA||typeof input.dexFactory!=='boolean'||!Array.isArray(input.validators)||input.validators.length!==4||!Array.isArray(input.allocations)||input.allocations.length<4||input.allocations.length>100)throw Error('Only fixed four-validator research testnet plans are supported')
 const creator=account(input.creator),initial=amount(input.initial),target=amount(input.target)
 if(target!==initial)throw Error('Zero-issuance research testnet requires equal target and initial supply')
 const ids=new Set(),addresses=new Set(),pins=new Set(),subjects=new Set(),pubkeys=new Set()
 const validators=input.validators.map(v=>{
  fields(v,['peerId','account','certificate'],'validator')
  if(typeof v.peerId!=='string'||!(/^[a-z][a-z0-9-]{0,47}$/).test(v.peerId)||['server','constructor','prototype'].includes(v.peerId)||ids.has(v.peerId))throw Error('Invalid or duplicate peer ID')
  const address=account(v.account),c=certificate(v.certificate),key=digest(new X509Certificate(c.certificate).publicKey.export({type:'spki',format:'der'}))
  if(addresses.has(address)||pins.has(c.certificateSha512)||subjects.has(c.subject)||pubkeys.has(key))throw Error('Validator accounts, certificates, subjects and transport keys must be distinct')
  ids.add(v.peerId);addresses.add(address);pins.add(c.certificateSha512);subjects.add(c.subject);pubkeys.add(key)
  return {peerId:v.peerId,account:address,certificate:c.certificate,certificateSha512:c.certificateSha512}
 }).sort((a,b)=>order(a.account,b.account))
 const allocations=input.allocations.map(a=>{fields(a,['address','amount'],'allocation');return {address:account(a.address),amount:amount(a.amount)}}).sort((a,b)=>order(a.address,b.address))
 const committee=validators.map(v=>v.account)
 const genesis=createPqH2Genesis({creator,target,initial,allocations,committee,dexFactory:input.dexFactory})
 const bytes=Buffer.from(encodePqH2Genesis(genesis));validatePqH2Genesis(bytes,genesis.chainId)
 const publicBundle={schema:BUNDLE_SCHEMA,scope:'public-testnet-preparation-only',network:genesis.network,version:genesis.version,chainId:genesis.chainId,genesisSha512:digest(bytes),genesisBase64:bytes.toString('base64'),policy:{committeeSize:4,quorum:3,nativeTransfersOnly:true,zeroFees:true,zeroRewards:true,syntheticUnitsOnly:true,validatorTransport:'pinned-loopback-over-controlled-overlay',publicActivation:false},creator,target,initial,allocations,dexFactory:input.dexFactory,validators}
 return {bundle:publicBundle,bundleSha512:digest(JSON.stringify(publicBundle))}
}
export function verifyH2PublicTestnet(input,expectedChainId,expectedBundleSha512){
 fields(input,['bundle','bundleSha512'],'bundle wrapper')
 const b=input.bundle
 fields(b,['schema','scope','network','version','chainId','genesisSha512','genesisBase64','policy','creator','target','initial','allocations','dexFactory','validators'],'bundle')
 if(typeof expectedBundleSha512!=='string'||!(/^[0-9a-f]{128}$/).test(expectedBundleSha512)||typeof expectedChainId!=='string'||expectedChainId!==b.chainId||typeof input.bundleSha512!=='string'||input.bundleSha512!==expectedBundleSha512||!Array.isArray(b.validators))throw Error('Independent chain and bundle pins required')
 const rebuilt=prepareH2PublicTestnet({schema:PLAN_SCHEMA,creator:b.creator,target:b.target,initial:b.initial,allocations:b.allocations,dexFactory:b.dexFactory,validators:b.validators.map(v=>{fields(v,['peerId','account','certificate','certificateSha512'],'public validator');return {peerId:v.peerId,account:v.account,certificate:v.certificate}})})
 if(rebuilt.bundleSha512!==expectedBundleSha512||JSON.stringify(rebuilt)!==JSON.stringify(input))throw Error('Bundle differs from canonical independently rebuilt public plan')
 return rebuilt
}
async function main(args){
 if(args.length===2&&args[0]==='prepare'){console.log(JSON.stringify(prepareH2PublicTestnet(await readPublicJson(args[1],1024*1024)),null,2));return}
 if(args.length===4&&args[0]==='verify'){const result=verifyH2PublicTestnet(await readPublicJson(args[1],8*1024*1024),args[2],args[3]);console.log(JSON.stringify({valid:true,chainId:result.bundle.chainId,bundleSha512:result.bundleSha512,publicActivation:false}));return}
 throw Error('Usage: prepare-pq-h2-testnet.js prepare <public-plan.json> | verify <bundle.json> <independent-chain-id> <independent-bundle-sha512>')
}
if(process.argv[1]&&pathToFileURL(resolve(process.argv[1])).href===import.meta.url)main(process.argv.slice(2)).catch(error=>{console.error(error.message);process.exitCode=1})
