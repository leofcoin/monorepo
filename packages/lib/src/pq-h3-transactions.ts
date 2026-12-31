/** Direct restricted native transfer for H3; canonical raw key/signature,
 * compact fixed-width account digests and raw dependency digests. */
import {encodeValue,decodeValue} from '@leofcoin/binary'
import {parse} from 'acorn'
import {ContractMessage} from '@leofcoin/messages'
import {ml_dsa87} from '@noble/post-quantum/ml-dsa.js'
import {bytesToHex,hexToBytes} from '@noble/hashes/utils.js'
import {PQ_H3_ACCOUNT_DIGEST_BYTES,decodePqH3Address,encodePqH3AddressDigest,pqH3BoundPublicKey} from './pq-h3-address.js'
import {PQ_H3_MAX_TRANSACTION_BYTES,PQ_H3_NETWORK,PQ_H3_SCHEME,PQ_H3_ID_PREFIX,assertPqH3Id,pqH3ContentId,createPqH3SignaturePreimage,pqH3SignatureContext} from './pq-h3-profile.js'
import {assertPinnedPqH3Genesis,H3_IMMUTABLE_CONTRACT_POLICY,type PqH3Genesis} from './pq-h3-genesis.js'
import {verifyH3GatewayAccess,verifiedH3GatewayAccessBytes,type VerifiedH3GatewayAccess} from './pq-h3-gateway-access.js'
import {verifyH3Admission,verifiedH3AdmissionBytes,h3StakeEscrow,type VerifiedH3Admission} from './pq-h3-validator-admission.js'
import {verifyH3PaymentMandate,verifiedH3PaymentMandateBytes,type VerifiedH3PaymentMandate} from './pq-h3-payment-mandates.js'
import {verifyH3PaymentChannel,verifiedH3PaymentChannelBytes,type VerifiedH3PaymentChannel} from './pq-h3-payment-channels.js'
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
 if(genesis.validatorPolicy){const escrow=h3StakeEscrow(genesis);check(input.from!==escrow&&input.recipient!==escrow,'H3 escrow reserved for certified stake movements')}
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

/** Explicitly dispatched, canonical transaction union. Legacy genesis remains
 * native-transfer-only; admission requests use the same account nonce space. */
export type VerifiedH3Transaction=VerifiedH3Transfer|VerifiedH3Admission|VerifiedH3Deployment|VerifiedH3GatewayAccess|VerifiedH3PaymentMandate|VerifiedH3PaymentChannel
export function verifyH3Transaction(genesis:PqH3Genesis,encoded:Uint8Array):VerifiedH3Transaction {
 assertPinnedPqH3Genesis(genesis)
 const wire=bytes(encoded,MAX),d=decodeValue(wire,limits)
 if(Array.isArray(d)&&d[0]==='h3-signed-payment-mandate:v1')return verifyH3PaymentMandate(genesis,wire)
 if(Array.isArray(d)&&d[0]==='h3-signed-payment-channel:v1')return verifyH3PaymentChannel(genesis,wire)
 if(Array.isArray(d)&&d[0]==='h3-signed-gateway-access:v1')return verifyH3GatewayAccess(genesis,wire)
 if(Array.isArray(d)&&d[0]==='h3-signed-deploy:v1')return verifyH3Deployment(genesis,wire)
 if(Array.isArray(d)&&d[0]==='h3-signed-admission:v1')return verifyH3Admission(genesis,wire)
 return verifyH3Transfer(genesis,wire)
}
export function verifiedH3TransactionBytes(tx:VerifiedH3Transaction):Uint8Array {
 if(tx?.method==='payment-mandate')return verifiedH3PaymentMandateBytes(tx)
 if(tx?.method==='payment-channel')return verifiedH3PaymentChannelBytes(tx)
 if(tx?.method==='gateway-access')return verifiedH3GatewayAccessBytes(tx)
 if(tx?.method==='validator-admission')return verifiedH3AdmissionBytes(tx)
 if(tx?.method==='deploy-contract')return verifiedH3DeploymentBytes(tx)
 return verifiedH3TransferBytes(tx as VerifiedH3Transfer)
}

/** Independently pinned experiment: immutable JS record declaration ONLY.
 * Never evaluate guest JavaScript. Interpret the exact finite grammar below
 * into bounded scalar state, without SES, host globals, methods or effects. */
export const H3_MAX_CONTRACT_SOURCE_BYTES=4096
export const H3_MAX_CONTRACT_FIELDS=8
export const H3_MAX_PUBLISHED_CONTRACTS=64
export const H3_MAX_CONTRACTS_PER_CREATOR=4
type H3ContractScalar = null | boolean | number | string
export type H3DeploymentInput={from:string;source:string;constructorParameters:readonly H3ContractScalar[];nonce:number;timestamp:number;dependsOn?:readonly string[]}
export type H3PublishedContract=Readonly<{address:string;creator:string;source:string;constructorParameters:readonly H3ContractScalar[];state:Readonly<Record<string,H3ContractScalar>>;transactionId:string}>
export type VerifiedH3Deployment=Readonly<{chainId:string;id:string;from:string;to:string;method:'deploy-contract';amount:0n;nonce:number;timestamp:number;priority:undefined;dependsOn:readonly string[];size:number;contract:H3PublishedContract}>
const encoder=new TextEncoder(),decoder=new TextDecoder('utf-8',{fatal:true,ignoreBOM:true})
const publishedBytes=new WeakMap<object,Uint8Array>()
const reserved=new Set(['constructor','prototype','__proto__','state','creator','then','toJSON','toString','valueOf','hasOwnProperty','isPrototypeOf','propertyIsEnumerable'])
const name=(value:unknown):value is string=>typeof value==='string'&&/^[A-Za-z][A-Za-z0-9_]{0,31}$/.test(value)&&!reserved.has(value)
function boundedText(value:unknown,max:number):value is string{
 return typeof value==='string'&&value.length<=max&&encoder.encode(value).length<=max&&decoder.decode(encoder.encode(value))===value
}
function scalar(value:unknown):H3ContractScalar{
 if(value===null||typeof value==='boolean'||typeof value==='number'&&Number.isSafeInteger(value)&&!Object.is(value,-0)||boundedText(value,256))return value as H3ContractScalar
 throw new TypeError('H3 immutable contract values must be bounded scalar strings, booleans, null or safe integers')
}
const invalidRecord=()=>{throw new TypeError('H3 immutable contract must declare a constructor of scalar field assignments and a read-only get state() record; arbitrary JavaScript is unavailable')}
export function inspectH3RecordContract(source:unknown,parameters:unknown){
 if(!boundedText(source,H3_MAX_CONTRACT_SOURCE_BYTES)||!source.length||source.charCodeAt(0)===0xfeff||!Array.isArray(parameters)||parameters.length>H3_MAX_CONTRACT_FIELDS)throw new TypeError('Invalid bounded H3 contract declaration')
 check(Object.getOwnPropertySymbols(parameters).length===0&&Object.keys(parameters).length===parameters.length&&Object.getOwnPropertyNames(parameters).length===parameters.length+1,'H3 constructor arguments must be a dense array')
 const args:H3ContractScalar[]=[]
 for(let i=0;i<parameters.length;i++){
  const entry=Object.getOwnPropertyDescriptor(parameters,String(i))
  check(entry&&'value' in entry,'Invalid H3 constructor argument')
  args.push(scalar(entry!.value))
 }
 // Parse only. No user source is evaluated by the worker or browser.
 const ast:any=parse(source,{ecmaVersion:2022,sourceType:'module',allowReturnOutsideFunction:true})
 let declaration:any
 if(ast.body.length===1&&ast.body[0].type==='ExportDefaultDeclaration')declaration=ast.body[0].declaration
 else if(ast.body.length===2&&ast.body[0].type==='ClassDeclaration'&&ast.body[1].type==='ReturnStatement'&&ast.body[1].argument?.type==='Identifier'&&ast.body[1].argument.name===ast.body[0].id?.name)declaration=ast.body[0]
 if(!declaration||declaration.type!=='ClassDeclaration'||!name(declaration.id?.name)||declaration.superClass||declaration.body.body.length!==2)invalidRecord()
 const methods=declaration.body.body
 if(methods.some((m:any)=>m.type!=='MethodDefinition'||m.static||m.computed||m.key.type!=='Identifier'||m.value.async||m.value.generator))invalidRecord()
 const constructor=methods.find((m:any)=>m.kind==='constructor'),getter=methods.find((m:any)=>m.kind==='get'&&m.key.name==='state')
 if(!constructor||!getter||getter.value.params.length!==0||constructor.value.params.length!==args.length||
   constructor.value.params.some((p:any)=>p.type!=='Identifier'||!name(p.name)))invalidRecord()
 const parametersByName=new Map<string,H3ContractScalar>(constructor.value.params.map((p:any,i:number)=>[p.name,args[i]]))
 if(parametersByName.size!==args.length)invalidRecord()
 const statements=constructor.value.body.body
 if(statements.length<1||statements.length>H3_MAX_CONTRACT_FIELDS)invalidRecord()
 const field=(node:any):string=>{
  if(node?.type!=='MemberExpression'||node.computed||node.optional||node.object.type!=='ThisExpression'||node.property.type!=='Identifier'||!name(node.property.name))return invalidRecord()
  return node.property.name
 }
 const fields=new Map<string,H3ContractScalar>()
 for(const statement of statements){
  const n=statement.expression
  if(statement.type!=='ExpressionStatement'||n?.type!=='AssignmentExpression'||n.operator!=='=')invalidRecord()
  const key=field(n.left)
  if(fields.has(key))invalidRecord()
  const v=n.right
  let value:H3ContractScalar
  if(v.type==='Identifier'&&parametersByName.has(v.name))value=parametersByName.get(v.name)!
  else if(v.type==='Literal'&&v.regex===undefined&&v.bigint===undefined)value=scalar(v.value)
  else if(v.type==='UnaryExpression'&&v.operator==='-'&&v.argument.type==='Literal'&&typeof v.argument.value==='number')value=scalar(-v.argument.value)
  else return invalidRecord()
  fields.set(key,value)
 }
 const body=getter.value.body.body
 if(body.length!==1||body[0].type!=='ReturnStatement'||body[0].argument?.type!=='ObjectExpression')invalidRecord()
 const members=body[0].argument.properties,reported=new Set<string>()
 if(members.length!==fields.size)invalidRecord()
 for(const member of members){
  const key=member.key?.name
  if(member.type!=='Property'||member.computed||member.method||member.shorthand||member.kind!=='init'||member.key?.type!=='Identifier'||!fields.has(key)||reported.has(key)||field(member.value)!==key)invalidRecord()
  reported.add(key)
 }
 return Object.freeze({name:declaration.id.name,constructorParameters:Object.freeze(args),state:Object.freeze(Object.fromEntries(fields))})
}
function assertContractPolicy(genesis:PqH3Genesis){
 assertPinnedPqH3Genesis(genesis)
 check(genesis.contractPolicy===H3_IMMUTABLE_CONTRACT_POLICY,'H3 contract publication is not enabled by this genesis')
}
export function h3RecordContractAddress(genesis:PqH3Genesis,input:Pick<H3DeploymentInput,'from'|'source'|'constructorParameters'>):string{
 assertContractPolicy(genesis);decodePqH3Address(input.from)
 const validated=inspectH3RecordContract(input.source,input.constructorParameters)
 return pqH3ContentId('contract',new ContractMessage({creator:input.from,contract:encoder.encode(input.source),constructorParameters:[...validated.constructorParameters]}).encode())
}
export function encodeH3UnsignedDeployment(input:H3DeploymentInput):Uint8Array{
 check(input&&Object.keys(input).every(k=>['from','source','constructorParameters','nonce','timestamp','dependsOn'].includes(k)),'Unknown H3 deployment field')
 const sender=decodePqH3Address(input.from),validated=inspectH3RecordContract(input.source,input.constructorParameters)
 check(Number.isSafeInteger(input.nonce)&&input.nonce>=1&&Number.isSafeInteger(input.timestamp)&&input.timestamp>=0&&!Object.is(input.timestamp,-0),'Invalid H3 deployment coordinates')
 const deps=input.dependsOn??[]
 check(Array.isArray(deps)&&deps.length<=8&&new Set(deps).size===deps.length,'Invalid H3 dependency list')
 return encodeValue(['h3-deploy:v1',sender,encoder.encode(input.source),[...validated.constructorParameters],input.nonce,input.timestamp,deps.map(id=>hexToBytes(assertPqH3Id(id,'transaction').slice(dependencyPrefix.length)))],limits)
}
export function decodeH3UnsignedDeployment(encoded:Uint8Array):H3DeploymentInput{
 const raw=bytes(encoded,MAX),d=decodeValue(raw,limits)
 check(Array.isArray(d)&&d.length===7&&d[0]==='h3-deploy:v1'&&Array.isArray(d[3])&&Array.isArray(d[6]),'Invalid direct H3 deployment')
 const input:H3DeploymentInput={from:encodePqH3AddressDigest(bytes(d[1],PQ_H3_ACCOUNT_DIGEST_BYTES,true)),source:decoder.decode(bytes(d[2],H3_MAX_CONTRACT_SOURCE_BYTES)),constructorParameters:d[3],nonce:d[4],timestamp:d[5],dependsOn:d[6].map((x:unknown)=>dependencyPrefix+bytesToHex(bytes(x,64,true)))}
 check(same(encodeH3UnsignedDeployment(input),raw),'Noncanonical H3 deployment');return input
}
export function verifyH3Deployment(genesis:PqH3Genesis,encoded:Uint8Array):VerifiedH3Deployment{
 assertContractPolicy(genesis)
 const wire=bytes(encoded,MAX),d=decodeValue(wire,limits)
 if(!Array.isArray(d)||d.length!==4||d[0]!=='h3-signed-deploy:v1')throw new TypeError('Invalid signed H3 deployment')
 const content=bytes(d[1],MAX),input=decodeH3UnsignedDeployment(content),key=pqH3BoundPublicKey(input.from,bytes(d[2],2592,true)),sig=bytes(d[3],4627,true)
 check(same(encodeValue(['h3-signed-deploy:v1',content,key,sig],limits),wire),'Noncanonical signed H3 deployment')
 check(ml_dsa87.verify(sig,createPqH3SignaturePreimage('transaction',genesis.chainId,content),key,{context:pqH3SignatureContext(genesis.chainId)}),'Invalid H3 deployment signature')
 const id=pqH3ContentId('transaction',wire,genesis.chainId)
 check(!input.dependsOn?.includes(id),'Self-dependent H3 deployment')
 const validated=inspectH3RecordContract(input.source,input.constructorParameters)
 const contract=Object.freeze({address:h3RecordContractAddress(genesis,input),creator:input.from,source:input.source,constructorParameters:validated.constructorParameters,state:validated.state,transactionId:id})
 const result:VerifiedH3Deployment=Object.freeze({chainId:genesis.chainId,id,from:input.from,to:genesis.addresses.contractFactory,method:'deploy-contract',amount:0n,nonce:input.nonce,timestamp:input.timestamp,priority:undefined,dependsOn:Object.freeze([...(input.dependsOn??[])]),size:wire.length,contract})
 publishedBytes.set(result,wire);return result
}
export function verifiedH3DeploymentBytes(tx:VerifiedH3Deployment):Uint8Array{
 const b=publishedBytes.get(tx);if(!b)throw Error('Verified H3 deployment required');return Uint8Array.from(b)
}
export async function signH3Deployment(genesis:PqH3Genesis,encoded:Uint8Array,signer:H3TransferSigner):Promise<VerifiedH3Deployment>{
 assertContractPolicy(genesis)
 const content=bytes(encoded,MAX),input=decodeH3UnsignedDeployment(content)
 const key=()=>{
  check(signer&&signer.network===PQ_H3_NETWORK&&signer.scheme===PQ_H3_SCHEME&&signer.chainId===genesis.chainId&&signer.selectedAccount===input.from&&!signer.locked&&typeof signer.signPreimage==='function','Matching explicit H3 signer required')
  return pqH3BoundPublicKey(input.from,signer.publicKey)
 }
 const publicKey=key(),signature=bytes(await signer.signPreimage('transaction',createPqH3SignaturePreimage('transaction',genesis.chainId,content)),4627,true)
 check(same(publicKey,key()),'H3 signer changed')
 return verifyH3Deployment(genesis,encodeValue(['h3-signed-deploy:v1',content,publicKey,signature],limits))
}
/** Same deterministic capacity/funding check for intake and certified execution.
 * No fees or calls are introduced on this research profile. Positive funding
 * and per-creator/chain caps bound the registry; this is not production economics. */
export function assertH3DeploymentAdmissible(genesis:PqH3Genesis,tx:VerifiedH3Deployment,registry:Readonly<Record<string,H3PublishedContract>>,spendable:bigint){
 assertContractPolicy(genesis);verifiedH3DeploymentBytes(tx)
 check(tx.chainId===genesis.chainId&&spendable>0n,'H3 contract creator must have positive verified test balance')
 const address=tx.contract.address
 check(!Object.hasOwn(registry,address)&&!Object.values(genesis.addresses).includes(address),'Duplicate H3 contract')
 const entries=Object.values(registry)
 check(entries.length<H3_MAX_PUBLISHED_CONTRACTS&&entries.filter(c=>c.creator===tx.from).length<H3_MAX_CONTRACTS_PER_CREATOR,'H3 immutable contract capacity exceeded')
}
