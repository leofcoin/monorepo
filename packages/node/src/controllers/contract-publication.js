import { calculateFee, signTransaction } from '@leofcoin/lib'
import { networkStatus } from './transfer.js'

export const H3_CONTRACT_EXAMPLE = `export default class Note {
  constructor(title, description) {
    this.title = title
    this.description = description
  }
  get state() {
    return { title: this.title, description: this.description }
  }
}`
export const LEGACY_CONTRACT_EXAMPLE = `class Note {
  constructor(title, state) {
    this.creator = state?.creator ?? msg.sender
    this.title = state?.title ?? title
  }
  get state() {
    return { creator: this.creator, title: this.title }
  }
}
return Note`
const SUPPORTED_TEST_NETWORKS=new Set(['leofcoin:peach','leofcoin:pq','leofcoin:pq-research-h3'])
const encoder=new TextEncoder()
const check=(condition,message)=>{if(!condition)throw Error(message)}
export function publicationStatus(chain,peernet,account,network){
 if(!SUPPORTED_TEST_NETWORKS.has(network))return {ready:false,reason:'Contract publishing from this editor is testnet-only.'}
 if(network==='leofcoin:pq-research-h3'&&(!chain||chain.contractPublicationEnabled!==true))return {ready:false,reason:'This pinned H3 testnet does not enable contract publication. A separate immutable-record test genesis is required.'}
 if(!account)return {ready:false,reason:'Unlock your wallet and select the contract creator.'}
 const status=networkStatus(chain,peernet)
 if(!status.ready)return {ready:false,reason:status.label}
 if(typeof chain.createContractAddress!=='function'||typeof chain.deployContract!=='function')return {ready:false,reason:'This node cannot publish contracts.'}
 return {ready:true,reason:'Connected and synced'}
}
export function parseContractParameters(text){
 check(typeof text==='string'&&encoder.encode(text).length<=8192,'Constructor parameters are too large.')
 const value=JSON.parse(text)
 check(Array.isArray(value)&&value.length<=32,'Enter constructor parameters as a JSON array, with at most 32 entries.')
 return value
}
function boundedInteger(value){
 const result=BigInt(value)
 check(result>=0n&&result<(1n<<256n),'Invalid on-chain amount')
 return result
}
async function assertActive(options){
 const {chain,peernet,account,network}=options,status=publicationStatus(chain,peernet,account,network)
 check(status.ready,status.reason)
 options.checkCurrent?.()
 const identity=await chain.getChainIdentity()
 check(identity?.network===network&&typeof identity.chainId==='string'&&identity.genesisContracts?.contractFactory,'The connected node is not the selected test chain.')
 if(options.chainId)check(identity.chainId===options.chainId,'Chain identity changed. Review the contract again.')
 options.checkCurrent?.()
 return identity
}
export async function reviewContractPublication(options){
 const source=options.source,params=parseContractParameters(options.parametersText)
 check(typeof source==='string'&&source.trim().length>0&&encoder.encode(source).length<=65536,'Enter a nonempty contract source of at most 64 KiB.')
 const identity=await assertActive(options),factory=identity.genesisContracts.contractFactory
 const address=await options.chain.createContractAddress(options.account,source,params)
 check(typeof address==='string'&&address.length>0&&address.length<=256,'Node returned an invalid contract address.')
 const registered=await options.chain.staticCall(factory,'isRegistered',[address])
 check(typeof registered==='boolean','Cannot independently determine contract registration state.')
 check(!registered,'This exact contract is already published.')
 let cost=0n,allowance=0n
 if(!options.chain.h3){
  const token=await options.chain.staticCall(factory,'tokenToReceive',[])
  check(token===identity.genesisContracts.nativeToken,'Unsupported registration payment token.')
  cost=boundedInteger(await options.chain.staticCall(factory,'tokenAmountToReceive',[]))
  allowance=boundedInteger(await options.chain.staticCall(token,'allowance',[options.account,factory]))
  check(boundedInteger(await options.chain.balanceOf(options.account))>=cost,'Insufficient test LFC for the registration payment.')
 }else{
  check(boundedInteger(await options.chain.balanceOf(options.account))>0n,'H3 contract creator needs a positive verified test balance.')
 }
 options.checkCurrent?.()
 return Object.freeze({chainId:identity.chainId,network:identity.network,account:options.account,address,factory,nativeToken:identity.genesisContracts.nativeToken,
  source,parametersText:options.parametersText,params:structuredClone(params),cost,allowance,h3:options.chain.h3===true})
}
function confirmationHandle(value){
 check(value&&typeof value.hash==='string'&&value.hash&&typeof value.wait?.then==='function','The node did not return a confirmation handle. Check the chain before retrying.')
 return value
}
export async function submitContractPublication(options,reviewed,onState=()=>{}){
 check(reviewed?.account===options.account&&reviewed.network===options.network&&reviewed.source===options.source&&reviewed.parametersText===options.parametersText,'Contract or account changed. Review again.')
 const active={...options,chainId:reviewed.chainId}
 const fresh=await reviewContractPublication(active)
 check(fresh.address===reviewed.address&&fresh.factory===reviewed.factory&&fresh.nativeToken===reviewed.nativeToken&&fresh.cost===reviewed.cost&&fresh.h3===reviewed.h3,'Deployment details changed. Review again.')
 check(fresh.allowance>=fresh.cost||reviewed.allowance<reviewed.cost,'Approval requirements changed. Review again.')
 const signer=await options.identity.signer(options.account)
 await assertActive(active)
 let approvalConfirmed=false
 try{
 if(!fresh.h3&&fresh.allowance<fresh.cost){
  // Confirm only the exact displayed registration allowance; never unlimited approval.
  const raw=await options.chain.createTransaction({from:options.account,to:fresh.nativeToken,method:'approve',params:[fresh.factory,fresh.cost.toString()]})
  const signed=await signTransaction(raw,signer),fee=boundedInteger(await calculateFee(signed))
  check(boundedInteger(await options.chain.balanceOf(options.account))>=fresh.cost+fee,'Insufficient test LFC for registration and approval network fee.')
  await assertActive(active)
  onState({phase:'approving'})
  const approval=confirmationHandle(await options.chain.sendTransaction(signed))
  onState({phase:'approval-pending',hash:approval.hash})
  await approval.wait
  approvalConfirmed=true
  await assertActive(active)
  const after=await reviewContractPublication(active)
  check(after.address===fresh.address&&after.cost===fresh.cost&&after.allowance>=after.cost,'Registration requirements changed after approval. Review before publishing.')
 }
 await assertActive(active)
 onState({phase:'publishing'})
 const pending=confirmationHandle(await options.chain.deployContract(fresh.h3?signer:{address:options.account,sign:async hash=>{await assertActive(active);const signature=await signer.sign(hash);await assertActive(active);return signature}},fresh.source,structuredClone(fresh.params)))
 onState({phase:'pending',hash:pending.hash})
 await pending.wait
 await assertActive(active)
 check(await options.chain.staticCall(fresh.factory,'isRegistered',[fresh.address])===true,'Transaction finalized, but contract registration was not independently confirmed. Check certified history before retrying.')
 onState({phase:'confirmed',hash:pending.hash,address:fresh.address})
 return {hash:pending.hash,address:fresh.address}
 }catch(error){
  if(approvalConfirmed)throw Error(String(error?.message??error)+' The registration allowance was confirmed; check its remaining balance before retrying.',{cause:error})
  throw error
 }
}
