import test from 'node:test'
import assert from 'node:assert/strict'
import {publicationStatus,reviewContractPublication,submitContractPublication,parseContractParameters,H3_CONTRACT_EXAMPLE,LEGACY_CONTRACT_EXAMPLE} from '../src/controllers/contract-publication.js'
function fixture(h3=false){
 const network=h3?'leofcoin:pq-research-h3':'leofcoin:pq',account='test-account',state={registered:false,submitted:0,signed:0}
 const chain={h3,contractPublicationEnabled:h3,state:{sync:'synced'},
  getChainIdentity:async()=>({network,chainId:'pinned',genesisContracts:{contractFactory:'factory',nativeToken:'token'}}),
  createContractAddress:async(from,source,params)=>{assert.equal(from,account);assert.match(source,/class Note/);assert.deepEqual(params,h3?['hello','world']:['hello']);return 'contract'},
  staticCall:async(_contract,method)=>method==='isRegistered'?state.registered:method==='tokenToReceive'?'token':method==='tokenAmountToReceive'||method==='allowance'?5n:undefined,
  balanceOf:async()=>100n,
  deployContract:async(signer,source,params)=>{state.submitted++;assert.match(source,/class Note/);assert.equal(h3?signer.selectedAccount:signer.address,account);return {hash:'tx',wait:new Promise(resolve=>state.finish=()=>{state.registered=true;resolve(true)})}}
 }
 const options={chain,peernet:{connections:{peer:{connected:true}}},identity:{signer:async a=>{assert.equal(a,account);state.signed++;return {selectedAccount:a,sign:()=>new Uint8Array(64)}}},account,network,source:h3?H3_CONTRACT_EXAMPLE:LEGACY_CONTRACT_EXAMPLE,parametersText:h3?'["hello","world"]':'["hello"]'}
 return {options,state}
}
test('legacy and H3 editor review is read-only, scoped and remains pending until verified registration',async()=>{
 for(const h3 of [false,true]){
  const {options,state}=fixture(h3),reviewed=await reviewContractPublication(options)
  assert.equal(state.signed,0);assert.equal(state.submitted,0);assert.equal(reviewed.address,'contract')
  const phases=[],operation=submitContractPublication(options,reviewed,p=>phases.push(p.phase))
  await new Promise(resolve=>setImmediate(resolve))
  assert.equal(state.signed,1);assert.equal(state.submitted,1);assert.deepEqual(phases,['publishing','pending'])
  state.finish()
  assert.deepEqual(await operation,{hash:'tx',address:'contract'})
  assert.deepEqual(phases,['publishing','pending','confirmed'])
  await assert.rejects(reviewContractPublication(options),/already published/)
 }
})
test('editor blocks contracts-off H3, wrong test chain, changed review, mainnet, and malformed parameters',async()=>{
 const {options}=fixture(true)
 options.chain.contractPublicationEnabled=false;assert.equal(publicationStatus(options.chain,options.peernet,options.account,options.network).ready,false);await assert.rejects(reviewContractPublication(options),/does not enable/)
 options.chain.contractPublicationEnabled=true
 const reviewed=await reviewContractPublication(options)
 await assert.rejects(submitContractPublication({...options,parametersText:'["changed","world"]'},reviewed),/changed/)
 await assert.rejects(submitContractPublication({...options,checkCurrent(){throw Error('account changed')}},reviewed),/account changed/)
 await assert.rejects(reviewContractPublication({...options,network:'leofcoin:mainnet'}),/testnet-only/)
 for(const text of ['{}','null','"foo"','oops','["'+ 'x'.repeat(9000)+'"]'])assert.throws(()=>parseContractParameters(text))
})
test('editor never announces success for transaction without confirmed registration',async()=>{
 const {options,state}=fixture(true)
 const reviewed=await reviewContractPublication(options)
 options.chain.deployContract=async()=>({hash:'tx',wait:Promise.resolve(true)})
 const states=[]
 await assert.rejects(submitContractPublication(options,reviewed,p=>states.push(p.phase)),/registration was not independently confirmed/)
 assert.deepEqual(states,['publishing','pending']);assert.equal(state.registered,false)
})
test('legacy registration confirms only an exact allowance before deployment',{timeout:10000},async()=>{
 const {options,state}=fixture(false)
 let allowance=0n,approvalResolve,approvedRaw
 options.chain.staticCall=async(_contract,method)=>method==='isRegistered'?state.registered:method==='tokenToReceive'?'token':method==='tokenAmountToReceive'?5n:method==='allowance'?allowance:undefined
 options.chain.balanceOf=async()=>10n**24n
 options.chain.createTransaction=async tx=>{approvedRaw=tx;return {...tx,nonce:1,timestamp:123}}
 options.chain.sendTransaction=async signed=>{
  assert.deepEqual(signed.params,['factory','5']);assert.equal(signed.method,'approve')
  return {hash:'approval',wait:new Promise(resolve=>approvalResolve=()=>{allowance=5n;resolve(true)})}
 }
 const review=await reviewContractPublication(options),phases=[]
 assert.equal(review.allowance,0n);assert.equal(review.cost,5n)
 let approvalPending,publicationPending
 const reachedApproval=new Promise(resolve=>approvalPending=resolve),reachedPublication=new Promise(resolve=>publicationPending=resolve)
 const pending=submitContractPublication(options,review,p=>{phases.push(p.phase);if(p.phase==='approval-pending')approvalPending();if(p.phase==='pending')publicationPending()})
 // Signature/fee calculations can cross async crypto turn boundaries (Node24
 // and Node26 differ). Observe the actual state transition, not one tick.
 const premature=pending.then(()=>{throw Error('Deployment completed before expected confirmation')})
 await Promise.race([reachedApproval,premature])
 assert.deepEqual(approvedRaw,{from:options.account,to:'token',method:'approve',params:['factory','5']})
 assert.deepEqual(phases,['approving','approval-pending']);assert.equal(state.submitted,0)
 approvalResolve()
 await Promise.race([reachedPublication,premature])
 assert.deepEqual(phases,['approving','approval-pending','publishing','pending']);assert.equal(state.submitted,1)
 state.finish();await pending
 assert.equal(phases.at(-1),'confirmed')
})
