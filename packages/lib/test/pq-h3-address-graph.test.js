import {test} from 'node:test'
import assert from 'node:assert/strict'
import {createHash} from 'node:crypto'
import {pathToFileURL} from 'node:url'
import {join} from 'node:path'
import {decodeValue,encodeValue} from '@leofcoin/binary'
import {TransactionMessage} from '@leofcoin/messages'
import {createPqH3Genesis,encodePqH3Genesis,validatePqH3Genesis,pqH3GenesisValidatorKey} from '../exports/pq-h3-genesis.js'
import {pqH3Address,pqH3BoundPublicKey} from '../exports/pq-h3-address.js'
import {encodeH3UnsignedTransfer,decodeH3UnsignedTransfer,signH3Transfer,verifyH3Transfer,verifiedH3TransferBytes} from '../exports/pq-h3-transactions.js'
import {createPqH2Genesis,encodePqH2Genesis,validatePqH2Genesis} from '../exports/pq-h2-genesis.js'
import {signPqH2Transaction,pqH2VerifiedTransactionBytes} from '../exports/pq-h2-transactions.js'
const wallet=process.env.LEOFCOIN_H3_WALLET_CANDIDATE
const {PqH3Wallet}=wallet?await import(pathToFileURL(join(wallet,'exports/pq-h3-wallet.js')).href):{}
const {PqH2Wallet}=wallet?await import(pathToFileURL(join(wallet,'exports/pq-h2-wallet.js')).href):{}
const seeds=Array.from({length:5},(_,i)=>createHash('sha512').update('synthetic-only-h3-fixture-'+i).digest())
const fixture=(Wallet)=>seeds.map((s,i)=>Wallet.fromSeed(s,i))
const plan=wallets=>({creator:wallets[0].selectedAccount,target:'1000',initial:'1000',allocations:wallets.slice(0,4).map(w=>({address:w.selectedAccount,amount:'250'})),dexFactory:true})
const sort=(a,b)=>a.selectedAccount<b.selectedAccount?-1:a.selectedAccount>b.selectedAccount?1:0
test('compact H3 genesis pins one raw validator key each and direct signed transfer reduces wire bytes',{skip:!wallet},async()=>{
 const wallets=fixture(PqH3Wallet),old=fixture(PqH2Wallet)
 try{
  const ordered=wallets.slice(0,4).sort(sort),input={...plan(wallets),committee:ordered.map(w=>w.publicKey)},built=createPqH3Genesis(input),wire=encodePqH3Genesis(built),genesis=validatePqH3Genesis(wire,built.chainId)
  assert.deepEqual(genesis.committee,ordered.map(w=>w.selectedAccount))
  const decoded=decodeValue(wire);assert.equal(decoded.committee.length,4);for(let i=0;i<4;i++){assert.deepEqual(decoded.committee[i],ordered[i].publicKey);assert.equal(pqH3Address(ordered[i].publicKey),ordered[i].selectedAccount);assert.deepEqual(pqH3GenesisValidatorKey(genesis,ordered[i].selectedAccount),ordered[i].publicKey)}
  assert.throws(()=>pqH3GenesisValidatorKey(genesis,wallets[4].selectedAccount));assert.throws(()=>pqH3GenesisValidatorKey(built,wallets[0].selectedAccount))
  assert.throws(()=>createPqH3Genesis({...input,committee:[...input.committee].reverse()}));assert.throws(()=>createPqH3Genesis({...input,committee:[input.committee[0],input.committee[0],...input.committee.slice(2)]}))
  assert.throws(()=>validatePqH3Genesis(wire,'lfc-pq-research-h3:chain:'+'00'.repeat(64)))
  const tampered=structuredClone(decoded);tampered.committee[0][0]^=1;assert.throws(()=>validatePqH3Genesis(encodeValue(tampered),genesis.chainId))
  wallets.forEach(w=>w.bindChainId(genesis.chainId))
  const from=wallets[0],to=wallets[4],transfer={from:from.selectedAccount,recipient:to.selectedAccount,amount:4n,nonce:1,timestamp:2}
  const unsigned=encodeH3UnsignedTransfer(transfer);assert.deepEqual(decodeH3UnsignedTransfer(unsigned),{...transfer,priority:undefined,dependsOn:[]})
  const tx=await signH3Transfer(genesis,unsigned,from),signed=verifiedH3TransferBytes(tx)
  assert.equal(verifyH3Transfer(genesis,signed).id,tx.id);assert.equal(tx.recipient,to.selectedAccount);assert.equal(tx.amount,4n);assert.equal(tx.to,genesis.addresses.nativeToken)
  const envelope=decodeValue(signed);assert.equal(envelope.length,4);assert.deepEqual(envelope[2],from.publicKey);assert.equal(envelope[3].length,4627)
  const badKey=structuredClone(envelope);badKey[2]=to.publicKey;assert.throws(()=>verifyH3Transfer(genesis,encodeValue(badKey)))
  const badSignature=structuredClone(envelope);badSignature[3][0]^=1;assert.throws(()=>verifyH3Transfer(genesis,encodeValue(badSignature)))
  const tamperedRecipient=structuredClone(envelope);tamperedRecipient[1]=encodeH3UnsignedTransfer({...transfer,recipient:wallets[1].selectedAccount});assert.throws(()=>verifyH3Transfer(genesis,encodeValue(tamperedRecipient)))
  await assert.rejects(signH3Transfer(genesis,unsigned,to));assert.throws(()=>verifiedH3TransferBytes({...tx}));assert.throws(()=>verifyH3Transfer(genesis,signed.subarray(0,-1)))
  const dep='lfc-pq-research-h3:transaction:'+'aa'.repeat(64),withDep=encodeH3UnsignedTransfer({...transfer,priority:true,dependsOn:[dep]});assert.deepEqual(decodeH3UnsignedTransfer(withDep),{...transfer,priority:true,dependsOn:[dep]});assert.throws(()=>encodeH3UnsignedTransfer({...transfer,dependsOn:[dep,dep]}))
  const oldBuilt=createPqH2Genesis({...plan(old),committee:old.slice(0,4).sort(sort).map(w=>w.selectedAccount)}),oldWire=encodePqH2Genesis(oldBuilt),oldGenesis=validatePqH2Genesis(oldWire,oldBuilt.chainId);old.forEach(w=>w.bindChainId(oldGenesis.chainId))
  const ot=await signPqH2Transaction(oldGenesis,new TransactionMessage({from:old[0].selectedAccount,to:oldGenesis.addresses.nativeToken,method:'transfer',params:[old[4].selectedAccount,4n],nonce:1,timestamp:2,signature:''}).encode(),old[0])
  const oldSigned=pqH2VerifiedTransactionBytes(ot)
  assert.throws(()=>verifyH3Transfer(genesis,oldSigned));assert.throws(()=>validatePqH3Genesis(oldWire,genesis.chainId));assert(signed.length<oldSigned.length&&wire.length<oldWire.length)
  console.log(JSON.stringify({oldAddress:old[0].selectedAccount.length,newAddress:from.selectedAccount.length,oldGenesis:oldWire.length,newGenesis:wire.length,oldTransaction:oldSigned.length,newTransaction:signed.length}))
 }finally{[...wallets,...old].forEach(w=>w.destroy())}
})
