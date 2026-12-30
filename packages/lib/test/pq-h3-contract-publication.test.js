import test from 'node:test'
import assert from 'node:assert/strict'
import {createHash} from 'node:crypto'
import {pathToFileURL} from 'node:url'
import {join} from 'node:path'
import {encodeValue,decodeValue} from '@leofcoin/binary'
import {createPqH3Genesis,encodePqH3Genesis,validatePqH3Genesis,H3_IMMUTABLE_CONTRACT_POLICY} from '../exports/pq-h3-genesis.js'
import {publicChainId,publicGenesisBase64} from '../exports/pq-h3-public-profile.js'
import * as C from '../exports/pq-h3-transactions.js'
const source='export default class Note { constructor(title,revision){this.title=title;this.revision=revision} get state(){return {title:this.title,revision:this.revision}} }'
test('immutable record parser accepts only finite scalar initialization and never executes guest JavaScript',()=>{
 assert.deepEqual(C.inspectH3RecordContract(source,['hello',2]).state,{title:'hello',revision:2})
 assert.deepEqual(C.inspectH3RecordContract('class Note { constructor(){this.title="hello";this.value=-2;this.active=true;this.empty=null} get state(){return {title:this.title,value:this.value,active:this.active,empty:this.empty}} } return Note',[]).state,{title:'hello',value:-2,active:true,empty:null})
 const bad=[
  source.replace('this.title=title','this.title=fetch("https://example.test")'),
  source.replace('this.title=title','this.title=new Array(1e9)'),
  source.replace('this.title=title','while(true){};this.title=title'),
  source.replace('this.title=title','this.title=msg.sender'),
  source.replace('this.title=title','this["title"]=title'),
  source.replace('this.title=title','this.__proto__=title'),
  source.replace('this.title=title','this.title=Math.random()'),
  source.replace('return {title:this.title,revision:this.revision}','return {title:this.revision,revision:this.revision}'),
  source.replace('constructor(title,revision)','async constructor(title,revision)'),
  source.replace(' get state()', ' change(){ this.revision++ } get state()'),
  source.replace('class Note','class Note extends Other'),
  source+'; fetch("https://example.test")',
  'export default class Note { constructor(){this.x=1} get state(){return {x:this.x}} static value=42 }',
 ]
 for(const code of bad)assert.throws(()=>C.inspectH3RecordContract(code,['hello',2]),undefined,code)
 for(const args of [[{},2],[[],2],['x'.repeat(257),2],['hello',NaN],['hello',Infinity],['hello',-0],['hello',1.25],['\ud800',2],['hello'],['hello',2,3]])assert.throws(()=>C.inspectH3RecordContract(source,args))
 assert.throws(()=>C.inspectH3RecordContract(source+' '.repeat(4096),['a',1]))
})
const wallet=process.env.LEOFCOIN_H3_WALLET_CANDIDATE
test('contract publication is independently pinned, signed, bounded and content addressed',{skip:!wallet},async t=>{
 const {PqH3Wallet}=await import(pathToFileURL(join(wallet,'exports/pq-h3-wallet.js')).href)
 const ws=Array.from({length:5},(_,i)=>PqH3Wallet.fromSeed(createHash('sha512').update('synthetic-only-h3-contract-'+i).digest(),i))
 t.after(()=>ws.forEach(w=>w.destroy()))
 const ms=ws.slice(0,4).sort((a,b)=>a.selectedAccount<b.selectedAccount?-1:1)
 const input={creator:ms[0].selectedAccount,target:'1000',initial:'1000',allocations:ms.map(w=>({address:w.selectedAccount,amount:'250'})),committee:ms.map(w=>w.publicKey),dexFactory:false}
 const original=createPqH3Genesis(input),enabled=createPqH3Genesis({...input,contractPolicy:H3_IMMUTABLE_CONTRACT_POLICY})
 const old=validatePqH3Genesis(encodePqH3Genesis(original),original.chainId),g=validatePqH3Genesis(encodePqH3Genesis(enabled),enabled.chainId)
 assert.notEqual(g.chainId,old.chainId);assert.equal(g.contractPolicy,H3_IMMUTABLE_CONTRACT_POLICY);assert.equal(old.contractPolicy,undefined)
 assert.throws(()=>validatePqH3Genesis(encodePqH3Genesis(enabled),old.chainId))
 const altered=decodeValue(encodePqH3Genesis(enabled));delete altered.contractPolicy;assert.throws(()=>validatePqH3Genesis(encodeValue(altered),g.chainId))
 assert.throws(()=>createPqH3Genesis({...input,contractPolicy:'arbitrary-js'}))
 ws.forEach(w=>w.bindChainId(g.chainId))
 const data={from:ms[0].selectedAccount,source,constructorParameters:['hello',2],nonce:1,timestamp:2}
 const unsigned=C.encodeH3UnsignedDeployment(data),tx=await C.signH3Deployment(g,unsigned,ms[0]),wire=C.verifiedH3DeploymentBytes(tx)
 assert.deepEqual(tx.contract.state,{title:'hello',revision:2});assert.equal(tx.contract.address,C.h3RecordContractAddress(g,data));assert.equal(tx.from,ms[0].selectedAccount);assert.equal(tx.method,'deploy-contract')
 assert.equal(C.verifyH3Transaction(g,wire).id,tx.id);assert.deepEqual(C.verifiedH3TransactionBytes(tx),wire);assert(wire.length<16000)
 assert.throws(()=>C.verifyH3Transaction(old,wire),/not enabled/)
 const pinned=validatePqH3Genesis(Buffer.from(publicGenesisBase64,'base64'),publicChainId);assert.notEqual(pinned.chainId,g.chainId);assert.throws(()=>C.verifyH3Transaction(pinned,wire),/not enabled|signature/)
 await assert.rejects(C.signH3Deployment(old,unsigned,ms[0]),/not enabled/)
 await assert.rejects(C.signH3Deployment(g,unsigned,ms[1]),/signer/)
 const tampered=decodeValue(wire);tampered[1]=C.encodeH3UnsignedDeployment({...data,nonce:2});assert.throws(()=>C.verifyH3Deployment(g,encodeValue(tampered)),/signature/)
 const sig=decodeValue(wire);sig[3][0]^=1;assert.throws(()=>C.verifyH3Deployment(g,encodeValue(sig)),/signature/)
 const forged={...tx};assert.throws(()=>C.verifiedH3TransactionBytes(forged))
 C.assertH3DeploymentAdmissible(g,tx,{},1n)
 assert.throws(()=>C.assertH3DeploymentAdmissible(g,tx,{},0n),/positive/)
 assert.throws(()=>C.assertH3DeploymentAdmissible(g,tx,{[tx.contract.address]:tx.contract},1n),/Duplicate/)
 const registry=Object.fromEntries(Array.from({length:4},(_,i)=>['dummy'+i,tx.contract]))
 assert.throws(()=>C.assertH3DeploymentAdmissible(g,tx,registry,1n),/capacity/)
 assert.throws(()=>C.encodeH3UnsignedDeployment({...data,nonce:0}));assert.throws(()=>C.encodeH3UnsignedDeployment({...data,dependsOn:['bad']}))
})
