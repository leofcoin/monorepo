/** H3 implementation of the existing browser-node read/send interface.
 * No alternate UI, legacy hash reconstruction, remote endpoint or validator keys. */
import {H3PeerReplica,parseH3PeerRecord} from '../pq-h3-peer/replica.js'
import {openH3PeerLink} from '../pq-h3-peer/link-browser.js'
import {verifiedFreshH3Tip} from '../pq-h3-peer/link.js'
import {getPairedNativePeer,selectedH3SyncPeers,setNativePeerConnection,subscribeNativePeerPairing} from './native-peer-pairing.ts'
import {publicChainId,publicGenesisBase64,publicStars} from '@leofcoin/lib/pq-h3-public-profile'
import {validatePqH3Genesis} from '@leofcoin/lib/pq-h3-genesis'
import {verifyH3Block,verifyH3Certificate} from '@leofcoin/lib/pq-h3-consensus'
import {encodeH3Admission,signH3Admission,verifiedH3AdmissionBytes} from '@leofcoin/lib/pq-h3-validator-admission'
import {verifyH3Transaction,h3RecordContractAddress,encodeH3UnsignedDeployment,signH3Deployment,verifiedH3DeploymentBytes,assertH3DeploymentAdmissible} from '@leofcoin/lib/pq-h3-transactions'
import {assertPqH3Address} from '@leofcoin/lib/pq-h3-address'
import {decodeValue} from '@leofcoin/binary'
import {h3PaymentsEnabledAt,h3PaymentTransactionTimeAcceptable} from '@leofcoin/lib/pq-h3-payment-policy'
import {isH3PaymentOperation,applyH3CertifiedPayment,advanceH3CertifiedPayments,h3PaymentDebitAccount,assertH3PaymentTransferAllowed} from '@leofcoin/lib/pq-h3-payment-registry'
import {encodeH3UnsignedPaymentMandate,signH3PaymentMandate,verifiedH3PaymentMandateBytes} from '@leofcoin/lib/pq-h3-payment-mandates'
import {encodeH3UnsignedPaymentChannel,signH3PaymentChannel,verifiedH3PaymentChannelBytes,signH3PaymentState,verifiedH3PaymentStateBytes,verifyH3PaymentState} from '@leofcoin/lib/pq-h3-payment-channels'
import {openH3ReceiptStore} from './payment-receipt-store.ts'
import {pendingKey,verifyPendingRecord,irreversiblePaymentReason,archiveRetiredPayment} from './payment-pending.ts'
const sameBytes=(a,b)=>a instanceof Uint8Array&&b instanceof Uint8Array&&a.length===b.length&&a.every((v,i)=>v===b[i])
const b64=bytes=>btoa(String.fromCharCode(...bytes))
const unb64=value=>Uint8Array.from(atob(value),c=>c.charCodeAt(0))

export const H3_CHAIN_ID=publicChainId
export const H3_NETWORK='leofcoin:pq-research-h3'
export const H3_PROTOCOL='h3-peer-v1'
export const H3_WALLET_PROFILE='leofcoin:pq-h3-research-wallet-profile'
const raw=Uint8Array.from(atob(publicGenesisBase64),c=>c.charCodeAt(0))
export const h3Genesis=()=>validatePqH3Genesis(raw,H3_CHAIN_ID)
const sleep=ms=>new Promise(r=>setTimeout(r,ms))
let startup
export async function startH3BrowserNode(){
 if(globalThis.chain?.h3===true)return globalThis.chain
 if(globalThis.chain)throw Error('Reload before switching chains')
 if(startup)return startup
 startup=(async()=>{
  if(!globalThis.isSecureContext||window.top!==window)throw Error('A trusted top-level H3 browser is required')
  const genesis=h3Genesis(),pubsub=globalThis.pubsub
  pubsub.publish('node:starting',true)
  let replay={verified:0,total:null,peers:[]},replayActive=true
  const progress=update=>{if(!replayActive)return;replay={...replay,...update};pubsub.publish('node:local-replay',replay)}
  progress({})
  const replicaReady=H3PeerReplica.open({genesisBytes:raw,expectedChainId:H3_CHAIN_ID,workerURL:new URL('./workers/machine-worker.js',document.baseURI),onReplayProgress:(verified,total)=>progress({verified,total})})
  const linkReady=openH3PeerLink({replicaReady,genesisBytes:raw,expectedChainId:H3_CHAIN_ID,stars:[...publicStars],allowLoopback:!!genesis.validatorPolicy&&publicStars.every(s=>/^ws:\/\/127\.0\.0\.1:[0-9]+$/.test(s)),onDiscovery:peers=>progress({peers})})
  let replica,link,closed=false,syncing=false,verifiedState,parent=null,timer
  const blocks=[],transactions=new Map(),pending=new Map()
  try{[replica,link]=await Promise.all([replicaReady,linkReady])}
  catch(e){replayActive=false;void replicaReady.then(value=>value.close()).catch(()=>{});void linkReady.then(value=>value.close()).catch(()=>{});pubsub.publish('node:local-replay',null);throw e}
  const state={chain:'loading',sync:'syncing'}
  const selected=()=>document.querySelector('app-shell')?.wallet?.selectedAccount
  const native=()=>{if(!verifiedState)throw Error('Waiting for certified state');return verifiedState.snapshot.states[genesis.addresses.nativeToken]}
  let pairedPeer=getPairedNativePeer(),pairedFresh
  let stopPairingListener=()=>{}
  const certifiedCurrent=()=>verifiedState&&state.sync==='synced'&&verifiedState.tip===(replica.tip?.id??'0x0')&&
   (!getPairedNativePeer()||pairedPeer===getPairedNativePeer()&&verifiedFreshH3Tip(pairedFresh,replica))
  const sync=async()=>{
   if(closed||syncing)return
   const selectedPeer=getPairedNativePeer(),candidates=selectedH3SyncPeers(link.peers,selectedPeer)
   if(!candidates.length){if(selectedPeer)setNativePeerConnection(selectedPeer,'waiting');pairedFresh=undefined;state.sync='syncing';pubsub.publish('connection-status',{});return}
   if(selectedPeer&&!verifiedFreshH3Tip(pairedFresh,replica))setNativePeerConnection(selectedPeer,'connected')
   syncing=true
   try{
    let syncedCount=-1
    for(const peer of candidates)try{if(await link.syncFrom(peer))syncedCount=replica.count}catch{}
    const served=syncedCount===replica.count&&getPairedNativePeer()===selectedPeer
    // Build only the missing projection. Do not publish a new height,
    // transaction or event while membership/balance still describe the old
    // certified tip. The independently executed snapshot is authoritative.
    const stagedBlocks=[],stagedTransactions=[];let stagedParent=parent
    if(!blocks.length&&replica.checkpointHeight>=0){
     const history=await replica.checkpointHistory()
     for(const row of history.rows){const h=row.header,block={index:h.index,hash:h.id,previousHash:h.previousHash,timestamp:h.timestamp,producer:h.producer,transactions:[...h.transactionIds],validators:row.signers.map(address=>({address,reward:0n})),proofSource:row.proofSource,fees:0n,reward:0n,size:row.size,loaded:true,protocolVersion:H3_PROTOCOL}
      for(const [i,t] of row.txs.entries())stagedTransactions.push([t.id,{hash:t.id,transaction:{from:t.from,to:t.method==='validator-admission'?genesis.addresses.validators:t.to,method:t.method==='validator-admission'?t.kind:t.method,params:t.method==='transfer'?[t.recipient,t.amount.toString()]:t.method==='deploy-contract'?[t.contract.address]:[t.amount.toString()],nonce:t.nonce,timestamp:t.timestamp},size:row.sizes[i]}]);stagedBlocks.push(block)
     }
     stagedParent=history.parent
    }
    for(let index=blocks.length+stagedBlocks.length;index<replica.count;index++){
     const record=await replica.record(index),p=parseH3PeerRecord(genesis,record),txs=p.input.transactions.map(b=>verifyH3Transaction(genesis,b))
     const context=replica.proofContextAt(p.index),verified=verifyH3Block(context,p.input.block,stagedParent,txs),certificate=verifyH3Certificate(context,verified,p.input.round,p.input.certificate)
     const block={index:verified.index,hash:verified.id,previousHash:verified.previousHash,timestamp:verified.timestamp,producer:verified.producer,transactions:[...verified.transactionIds],validators:certificate.signers.map(address=>({address,reward:0n})),fees:0n,reward:0n,size:record.length,loaded:true,protocolVersion:H3_PROTOCOL}
     for(const [i,t] of txs.entries())stagedTransactions.push([t.id,{hash:t.id,transaction:{from:t.from,to:t.method==='validator-admission'?genesis.addresses.validators:t.to,method:t.method==='validator-admission'?t.kind:t.method,params:t.method==='transfer'?[t.recipient,t.amount.toString()]:t.method==='deploy-contract'?[t.contract.address]:[t.amount.toString()],nonce:t.nonce,timestamp:t.timestamp},size:p.input.transactions[i].length}])
     stagedParent=certificate;stagedBlocks.push(block)
    }
    const snapshot=await replica.snapshot(),expectedTip=stagedParent?.block.id??'0x0'
    if(snapshot.tip!==expectedTip||expectedTip!==(replica.tip?.id??'0x0')||blocks.length+stagedBlocks.length!==replica.count||(stagedParent&&(snapshot.snapshot?.lastBlock?.hash!==expectedTip||BigInt(snapshot.snapshot.lastBlock.index)!==stagedParent.block.index)))throw Error('Certified browser projection does not match executed tip')
    if(closed)return
    // One synchronous commit: every observer of a newly published block sees
    // the same verified snapshot, membership, transactions and height.
    for(const entry of stagedTransactions)transactions.set(...entry)
    for(const block of stagedBlocks)blocks.push(block)
    parent=stagedParent;verifiedState=snapshot;state.chain=blocks.length?'loaded':'loading'
    // Native peer pairing selects only the certified record source. It does
    // not establish live quorum by itself, and an unavailable/stale selected
    // node is never silently replaced. Browser sign/read state verification
    // remains independent. Ask validators for fresh tip attestation.
    let ready=served
    if(selectedPeer){
     ready=false
     if(served&&!closed){
      if(!verifiedFreshH3Tip(pairedFresh,replica)){
       setNativePeerConnection(selectedPeer,'verified')
       state.sync='syncing'
       pairedFresh=await link.attestFreshTip()
      }
      ready=getPairedNativePeer()===selectedPeer&&link.peers.includes(selectedPeer)&&verifiedFreshH3Tip(pairedFresh,replica)
      if(ready)setNativePeerConnection(selectedPeer,'fresh')
     }else pairedFresh=undefined
    }
    if(getPairedNativePeer()!==selectedPeer){ready=false;pairedFresh=undefined}
    state.sync=ready?'synced':'syncing'
    for(const block of stagedBlocks)pubsub.publish('block-loaded',block)
    for(const [id,p] of pending)if(replica.hasCommitted(id)){pending.delete(id);p.resolve(true);try{const key='leofcoin:h3:pending:'+H3_CHAIN_ID+':'+p.from;const saved=JSON.parse(localStorage.getItem(key)||'null');if(saved?.id===id)localStorage.removeItem(key)}catch{}}
    if(blocks.length)pubsub.publish('lastBlock',blocks.at(-1));if(ready)pubsub.publish('node:ready',true)
   }catch(error){state.sync='errored';pubsub.publish('node:start-error',error.message)}
   finally{syncing=false;pubsub.publish('connection-status',{})}
  }
  const receiptStores=new Map()
  const receiptStore=account=>{
   let store=receiptStores.get(account)
   if(!store){store=openH3ReceiptStore(H3_CHAIN_ID,account);receiptStores.set(account,store);store.catch(()=>receiptStores.delete(account))}
   return store
  }
  const paymentCapabilities=()=>({chainId:H3_CHAIN_ID,certifiedHeight:replica.tip?.index??0n,certifiedTime:verifiedState?.snapshot?.lastBlock?.timestamp??0,active:!!(certifiedCurrent()&&replica.tip&&h3PaymentsEnabledAt(genesis,replica.tip.index)&&verifiedState?.payments)})
  let paymentFreshness,paymentFreshnessPending
  const freshPaymentProof=async()=>{
   if(!link.peers.length)throw Error('Authenticated peers required.')
   // Reuse only the local, branded quorum proof for this exact tip within its
   // short validity window. Never reuse a serialized claim or bypass a changed
   // tip; this also respects the validators' per-peer freshness rate limit.
   if(verifiedFreshH3Tip(pairedFresh,replica))return pairedFresh
   if(verifiedFreshH3Tip(paymentFreshness,replica))return paymentFreshness
   if(!paymentFreshnessPending){
    paymentFreshnessPending=link.attestFreshTip().then(value=>{paymentFreshness=value;return value}).finally(()=>{paymentFreshnessPending=undefined})
   }
   return paymentFreshnessPending
  }
  const requireFreshPayments=async(scope)=>{
   if(!scope||scope.chainId!==H3_CHAIN_ID||scope.account!==selected()||!paymentCapabilities().active)throw Error('Payment feature, account or certified chain changed; review again.')
   const proof=await freshPaymentProof()
   if(!certifiedCurrent()||!verifiedFreshH3Tip(proof,replica)||selected()!==scope.account||scope.certifiedHeight!==undefined&&scope.certifiedHeight!==replica.tip.index||!verifiedState?.payments)throw Error('Current certified quorum or reviewed payment state changed; review again.')
   return {account:scope.account,height:replica.tip.index,time:verifiedState.snapshot.lastBlock.timestamp,id:replica.tip.id,registry:verifiedState.payments}
  }
  const paymentRow=(registry,id,account)=>{const row=registry.channels.channels.find(c=>c.channelId===id&&(c.payer===account||c.payee===account));if(!row)throw Error('Certified funded channel not found for this account');return row}
  const scopedPaymentState=account=>{if(account!==selected()||!paymentCapabilities().active)throw Error('Matching active certified wallet required');return verifiedState.payments}
  const paymentUnsigned=(op,from,nonce,timestamp)=>{
   if(!op||!['mandate','channel'].includes(op.type))throw Error('Invalid reviewed payment operation')
   const {type,...input}=op
   return type==='mandate'?encodeH3UnsignedPaymentMandate({...input,from,nonce,timestamp}):encodeH3UnsignedPaymentChannel({...input,from,nonce,timestamp})
  }
  // All pending replacement, verification, signing and publication happen
  // under the same per-account Web Lock. Unknown/possibly valid bytes survive.
  const readPending=account=>{
   const raw=localStorage.getItem(pendingKey(H3_CHAIN_ID,account))
   return raw===null?null:{raw,...verifyPendingRecord(genesis,account,raw)}
  }
  const retirePending=async(account,prior)=>{
   if(!isH3PaymentOperation(prior.tx))return false
   const checked=await requireFreshPayments({chainId:H3_CHAIN_ID,account,certifiedHeight:replica.tip?.index})
   const tip={...checked,nonce:replica.nonce(account)},reason=irreversiblePaymentReason(genesis,prior,tip,id=>replica.hasCommitted(id))
   if(!reason)return false
   if(!certifiedCurrent()||replica.tip?.id!==tip.id||selected()!==account||replica.nonce(account)!==tip.nonce)throw Error('Certified payment state changed; review again.')
   archiveRetiredPayment(localStorage,genesis,account,prior.raw,prior,tip,reason)
   const waiter=pending.get(prior.tx.id)
   if(waiter){pending.delete(prior.tx.id);waiter.reject(Error('The signed payment became permanently invalid in certified history and was archived.'))}
   return true
  }
  const prepareOutbox=async(account,prior,nextId)=>{
   if(!prior||prior.tx.id===nextId||replica.hasCommitted(prior.tx.id))return
   if(isH3PaymentOperation(prior.tx)&&await retirePending(account,prior))return
   if(replica.nonce(account)>=prior.tx.nonce&&!isH3PaymentOperation(prior.tx))return
   throw Error('A signed transaction is still pending and may remain valid. It was retained. Check certified history or retry the exact operation.')
  }
  const sendLockedTransaction=async(tx,signed,key)=>{
   if(!certifiedCurrent()||selected()!==tx.from)throw Error('Wait for independently certified state and matching unlocked wallet')
   await prepareOutbox(tx.from,readPending(tx.from),tx.id)
     let spendable=0n
     if(isH3PaymentOperation(tx)){
      const scope={chainId:H3_CHAIN_ID,account:tx.from,certifiedHeight:replica.tip?.index}
      const checked=await requireFreshPayments(scope),now=Date.now(),candidateTime=Math.max(checked.time,now,tx.timestamp)
      const projected=advanceH3CertifiedPayments(genesis,checked.registry,checked.height+1n,candidateTime,checked.time),debit=h3PaymentDebitAccount(genesis,projected,tx)
      spendable=debit?await chain.balanceOf(debit):0n
      if(!certifiedCurrent()||replica.tip?.id!==checked.id||selected()!==tx.from)throw Error('Certified payment state changed; review again.')
      if(!h3PaymentTransactionTimeAcceptable(genesis,checked.height+1n,tx.timestamp,now))throw Error('Payment timestamp outside voting window')
      applyH3CertifiedPayment(genesis,projected,tx,checked.height+1n,candidateTime,spendable)
     }else{
      spendable=await chain.balanceOf(tx.from)
      if(tx.amount>spendable)throw Error('Verified balance changed; review again.')
      if(tx.method==='transfer')assertH3PaymentTransferAllowed(genesis,replica.tip.index+1n,tx.from,tx.recipient)
     }
     if(!certifiedCurrent()||selected()!==tx.from||tx.nonce!==replica.nonce(tx.from)+1)throw Error('Verified nonce or balance changed; review again.')
     if(tx.method==='deploy-contract'){if(!verifiedState?.contracts)throw Error('Missing certified contract registry');assertH3DeploymentAdmissible(genesis,tx,verifiedState.contracts,spendable)}
     localStorage.setItem(key,JSON.stringify({id:tx.id,nonce:tx.nonce,bytes:btoa(String.fromCharCode(...signed.bytes))}))
     let accepted=false;for(const peer of link.peers.slice(0,8))try{await link.submitTo(peer,signed.bytes);accepted=true;break}catch{}
     if(!accepted)throw Error('No peer acknowledged this signed transaction; outcome may be unknown. Check the certified chain.')
     if(pending.has(tx.id))return {hash:tx.id,wait:pending.get(tx.id).wait}
     const wait=new Promise((resolve,reject)=>{const timeout=setTimeout(()=>{pending.delete(tx.id);reject(Error('Confirmation timed out; check certified history before retrying'))},60000);pending.set(tx.id,{from:tx.from,size:signed.bytes.length,resolve:x=>{clearTimeout(timeout);resolve(x)},reject:e=>{clearTimeout(timeout);reject(e)}})})
     pending.get(tx.id).wait=wait;wait.catch(()=>{})
     void sync();return {hash:tx.id,wait}
  }
  const chain={
   h3:true,version:H3_PROTOCOL,state,nativeToken:genesis.addresses.nativeToken,ready:Promise.resolve(true),contractPublicationEnabled:!!genesis.contractPolicy,
   get loaded(){return state.chain==='loaded'},get lastBlock(){return Promise.resolve(blocks.at(-1))},
   get lastBlockHeight(){return blocks.length-1},get totalBlocks(){return blocks.length},
   get totalTransactions(){return transactions.size},get nativeTransfers(){return Number(verifiedState?.snapshot?.info?.nativeTransfers??0n)},get nativeCalls(){return Number(verifiedState?.snapshot?.info?.nativeCalls??0n)},get nativeMints(){return 0},get nativeBurns(){return 0},get totalContracts(){return Object.keys(genesis.addresses).length+Object.keys(verifiedState?.contracts??{}).length},
   get balances(){return Promise.resolve({...native().balances})},
   get totalMintAmountWithRewards(){return Promise.resolve(native().totalSupply)},
   async getChainIdentity(){return {network:H3_NETWORK,chainId:H3_CHAIN_ID,genesisContracts:genesis.addresses}},
   async balanceOf(address){assertPqH3Address(address);return native().balances[address]??0n},
   async getNonce(address){assertPqH3Address(address);if(!certifiedCurrent())throw Error('Wait for independently certified state');return replica.nonce(address)},
   async getBlocks(from,to){if(!Number.isSafeInteger(from)||!Number.isSafeInteger(to)||from<0||to<from||to-from>256)throw Error('Invalid bounded block range');return blocks.slice(from,to)},
   async getBlock(index){return typeof index==='number'?blocks[index]:blocks.find(x=>x.hash===index)},
   readH3Block(hash){return blocks.find(x=>x.hash===hash)},
   readH3Transaction(hash){return transactions.get(hash)},
   async staticCall(contract,method,args=[]){
    if(contract===genesis.addresses.nativeToken&&['totalSupply','initialSupply'].includes(method))return native()[method]??native().totalSupply
    if(contract===genesis.addresses.nativeToken&&method==='balanceOf')return chain.balanceOf(args[0])
    if(contract===genesis.addresses.validators&&method==='validators')return [...(verifiedState?.membership?.committee??genesis.committee)]
    if(contract===genesis.addresses.contractFactory&&method==='totalContracts')return chain.totalContracts
    if(contract===genesis.addresses.contractFactory&&method==='isRegistered')return Object.values(genesis.addresses).includes(args[0])||Object.hasOwn(verifiedState?.contracts??{},args[0])
    if(contract===genesis.addresses.contractFactory&&method==='contracts')return [...Object.values(genesis.addresses),...Object.keys(verifiedState?.contracts??{})]
    if(genesis.contractPolicy&&Object.hasOwn(verifiedState?.contracts??{},contract)&&args.length===0&&['state','creator','source','constructorParameters'].includes(method))return structuredClone(verifiedState.contracts[contract][method])
    throw Error('This contract action is not available on the restricted H3 testnet')
   },
   async contractInfo(address){
    if(!certifiedCurrent()||!genesis.contractPolicy||!verifiedState.contracts)throw Error('Waiting for certified contract state')
    return Object.hasOwn(verifiedState.contracts,address)?structuredClone(verifiedState.contracts[address]):undefined
   },
   async createContractAddress(from,source,constructorParameters=[]){
    return h3RecordContractAddress(genesis,{from,source,constructorParameters})
   },
   async deployContract(signer,source,constructorParameters=[]){
    if(!genesis.contractPolicy||!selected()||!navigator.locks||!certifiedCurrent()||!verifiedState?.contracts)throw Error('H3 contract publication is unavailable on this chain')
    const from=selected()
    if(signer?.selectedAccount!==from)throw Error('Contract creator must match the unlocked H3 wallet')
    const address=await chain.createContractAddress(from,source,constructorParameters)
    if(await chain.staticCall(genesis.addresses.contractFactory,'isRegistered',[address]))throw Error('This immutable contract is already published')
    const key=pendingKey(H3_CHAIN_ID,from)
    return navigator.locks.request(key,async()=>{
     const saved=readPending(from)
     let bytes,tx
     if(saved&&!replica.hasCommitted(saved.tx.id)&&replica.nonce(from)<saved.tx.nonce&&saved.tx.method==='deploy-contract'&&saved.tx.contract.address===address){
      bytes=saved.bytes;tx=saved.tx
     }else{
      await prepareOutbox(from,saved)
      if(!certifiedCurrent()||selected()!==from)throw Error('Wallet or certified state changed.')
      tx=await signH3Deployment(genesis,encodeH3UnsignedDeployment({from,source,constructorParameters,nonce:replica.nonce(from)+1,timestamp:Date.now()}),signer)
      bytes=verifiedH3DeploymentBytes(tx)
     }
     const pending=await sendLockedTransaction(tx,{bytes},key)
     return {...pending,address}
    })
   },
   async pendingH3Transfer(from,to,amount){
    assertPqH3Address(from)
    if(from!==selected()||!certifiedCurrent()||!navigator.locks)throw Error('Wait for a synced node and matching unlocked wallet.')
    const key=pendingKey(H3_CHAIN_ID,from)
    return navigator.locks.request(key,async()=>{
     if(from!==selected()||!certifiedCurrent())throw Error('Wallet or certified state changed.')
     const saved=readPending(from)
     if(!saved||replica.hasCommitted(saved.tx.id))return undefined
     const {tx,bytes}=saved
     if(tx.method==='transfer'&&replica.nonce(from)<tx.nonce&&tx.recipient===to&&tx.amount===amount)return {bytes,id:tx.id,from}
     await prepareOutbox(from,saved)
     return undefined
    })
   },
   async validatorStatus(address){
    assertPqH3Address(address)
    if(!certifiedCurrent())throw Error('Wait for independently certified state')
    const m=verifiedState.membership,p=genesis.validatorPolicy
    if(p&&!m)throw Error('Missing certified validator admission state')
    if(!p)return {enabled:false,active:genesis.committee.includes(address),committee:[...genesis.committee]}
    const c=m.candidates.find(x=>x.account===address)
    return {enabled:true,active:m.committee.includes(address),committee:[...m.committee],epoch:m.epoch,minimumStake:p.minimumStake,unbondingEpochs:p.unbondingEpochs,stake:c?.stake??0n,exitRequested:c?.exitRequested??false,removedAt:c?.removedAt??null,claimable:!!c&&c.exitRequested&&c.removedAt!==null&&!m.committee.includes(address)&&m.epoch>=c.removedAt+BigInt(p.unbondingEpochs)}
   },
   async submitH3Validator(kind,amountText){
    if(!genesis.validatorPolicy||!selected()||!navigator.locks||!certifiedCurrent())throw Error('Validator registration is unavailable on this chain')
    const account=selected(),status=await chain.validatorStatus(account)
    const amount=kind==='bond'&&/^[1-9][0-9]{0,77}$/.test(String(amountText))?BigInt(amountText):0n
    if(!['bond','exit','claim'].includes(kind)||(kind==='bond'&&(status.stake>0n||amount<BigInt(status.minimumStake)||amount>await chain.balanceOf(account)))||(kind==='exit'&&(status.stake===0n||status.exitRequested))||(kind==='claim'&&!status.claimable))throw Error('This validator action is not currently available')
    const key=pendingKey(H3_CHAIN_ID,account)
    return navigator.locks.request(key,async()=>{
     const saved=readPending(account)
     if(saved&&!replica.hasCommitted(saved.tx.id)&&replica.nonce(account)<saved.tx.nonce&&saved.tx.method==='validator-admission'&&saved.tx.kind===kind&&saved.tx.amount===amount)return sendLockedTransaction(saved.tx,{bytes:saved.bytes},key)
     await prepareOutbox(account,saved)
     if(!certifiedCurrent()||selected()!==account)throw Error('Wallet or certified state changed.')
     const signer=await globalThis.identityController.signer(account)
     const tx=await signH3Admission(genesis,encodeH3Admission({kind,account,amount,nonce:replica.nonce(account)+1,timestamp:Date.now()}),signer)
     return sendLockedTransaction(tx,{bytes:verifiedH3AdmissionBytes(tx)},key)
    })
   },
   async paymentCapabilities(){return paymentCapabilities()},
   async paymentMandates(account){return scopedPaymentState(account).mandates.mandates.filter(row=>row.owner===account||row.merchant===account).map(row=>({...row}))},
   async paymentChannels(account){
    const registry=scopedPaymentState(account),rows=registry.channels.channels.filter(row=>row.payer===account||row.payee===account)
    const store=await receiptStore(account)
    const result=[]
    for(const row of rows){const local=await store.getChannelReceipt(genesis,row);result.push({...row,signedPaid:local.paid,signedSequence:local.sequence})}
    if(account!==selected()||scopedPaymentState(account)!==registry)throw Error('Current payment state changed; refresh.')
    return result
   },
   async submitPaymentOperation(input,scope){
    const op=structuredClone(input),checked=await requireFreshPayments(scope),from=checked.account
    if(!navigator.locks)throw Error('A secure browser transaction lock is required')
    const key=pendingKey(H3_CHAIN_ID,from)
    return navigator.locks.request(key,async()=>{
     await requireFreshPayments(scope)
     const saved=readPending(from)
     let bytes,tx
     if(saved&&!replica.hasCommitted(saved.tx.id)&&replica.nonce(from)<saved.tx.nonce&&isH3PaymentOperation(saved.tx)&&sameBytes(decodeValue(saved.bytes)[1],paymentUnsigned(op,from,saved.tx.nonce,saved.tx.timestamp))){
      if(await retirePending(from,saved))throw Error('This old signed payment permanently expired and was archived. Review a new operation with current terms.')
      bytes=saved.bytes;tx=saved.tx
     }else{
      await prepareOutbox(from,saved)
      const signer=await globalThis.identityController.signer(from),timestamp=Date.now(),unsigned=paymentUnsigned(op,from,replica.nonce(from)+1,timestamp)
      tx=op.type==='mandate'?await signH3PaymentMandate(genesis,unsigned,signer):await signH3PaymentChannel(genesis,unsigned,signer)
      bytes=op.type==='mandate'?verifiedH3PaymentMandateBytes(tx):verifiedH3PaymentChannelBytes(tx)
      // Persist origin before any publication of the freshly authored OPEN.
      if(tx.method==='payment-channel'&&tx.kind==='open'){
       const store=await receiptStore(from)
       await store.markChannelOpen({channelId:tx.id,payer:from,payee:tx.payee,deposit:tx.deposit,expiresAt:tx.expiresAt})
      }
     }
     await requireFreshPayments(scope)
     return sendLockedTransaction(tx,{bytes},key)
    })
   },
   async signChannelPayment(input,scope){
    const {channelId,amount,requestId}=structuredClone(input),checked=await requireFreshPayments(scope),row=paymentRow(checked.registry,channelId,checked.account)
    if(row.payer!==checked.account||row.closeAt!==null||Math.max(Date.now(),checked.time)>=row.expiresAt)throw Error('Channel is not available for a new sale')
    const store=await receiptStore(checked.account)
    const result=await store.signChannelPayment(genesis,row,requestId,amount,async state=>{
      const current=await requireFreshPayments(scope)
      const nowRow=paymentRow(current.registry,channelId,current.account)
      if(nowRow.closeAt!==null||Math.max(Date.now(),current.time)>=nowRow.expiresAt||nowRow.paid>state.paid)throw Error('Channel changed; review again')
      const signer=await globalThis.identityController.signer(current.account)
      const signed=await signH3PaymentState(genesis,state,signer)
      return verifiedH3PaymentStateBytes(signed)
    })
    // Durable store committed first. If a wallet changes, do not expose its
    // proof in the next wallet. Exact request retry can retrieve it later.
    if(selected()!==checked.account)throw Error('Selected wallet changed; receipt saved for original wallet')
    return {bytes:result.proof,state:verifyH3PaymentState(genesis,result.proof)}
   },
   async verifyChannelReceipt(bytes,scope){
    const proof=Uint8Array.from(bytes),checked=await requireFreshPayments(scope),state=verifyH3PaymentState(genesis,proof),row=paymentRow(checked.registry,state.channelId,checked.account)
    if(row.payee!==checked.account)throw Error('Only the named merchant can accept this receipt.')
    const store=await receiptStore(checked.account),result=await store.acceptMerchantReceipt(genesis,row,proof)
    if(selected()!==checked.account)throw Error('Selected wallet changed; receipt saved for original wallet')
    return {state,accepted:true,delta:result.delta,previousPaid:result.paid-result.delta,settlementOnly:row.closeAt!==null||Math.max(Date.now(),checked.time)>=row.expiresAt}
   },
   async importChannelReceipt(bytes,scope){
    const proof=Uint8Array.from(bytes),checked=await requireFreshPayments(scope),state=verifyH3PaymentState(genesis,proof),row=paymentRow(checked.registry,state.channelId,checked.account)
    if(row.payer!==checked.account)throw Error('Only the original payer can restore this receipt.')
    const store=await receiptStore(checked.account)
    await store.importPayerReceipt(genesis,row,proof,true)
    return {bytes:proof,state}
   },
   async getChannelReceipt(channelId){
    const account=selected(),registry=scopedPaymentState(account),row=paymentRow(registry,channelId,account)
    const local=await (await receiptStore(account)).getChannelReceipt(genesis,row)
    if(account!==selected())throw Error('Selected wallet changed.')
    return local.proof?{bytes:local.proof,state:verifyH3PaymentState(genesis,local.proof)}:null
   },
   async sendTransaction(signed){
    if(!selected()||!link.peers.length||!certifiedCurrent()||!navigator.locks)throw Error('Wait for a synced node and unlock your wallet')
    const bytes=Uint8Array.from(signed?.bytes??[]),tx=verifyH3Transaction(genesis,bytes)
    if(tx.from!==selected())throw Error('Transaction signer does not match the unlocked account')
    const key=pendingKey(H3_CHAIN_ID,tx.from)
    return navigator.locks.request(key,()=>sendLockedTransaction(tx,{bytes},key))
   },
   hasTransactionToHandle(){return pending.size>0},
   async close(){closed=true;stopPairingListener();clearInterval(timer);replica.close();for(const store of receiptStores.values())void store.then(value=>value.close()).catch(()=>{});await link.close()}
  }
  const peernet={ledgerNetwork:H3_NETWORK,get id(){return link.peerId},get peerId(){return link.peerId},get selectedAccount(){return selected()},get connections(){return Object.fromEntries(link.peers.map(id=>[id,{connected:true,version:H3_PROTOCOL}]))},get peers(){return Object.entries(peernet.connections)}}
  const client={balances:()=>chain.balances,balanceOf:a=>chain.balanceOf(a),staticCall:(...args)=>chain.staticCall(...args),nativeTransfers:()=>chain.nativeTransfers,nativeBurns:()=>0,nativeMints:()=>0,nativeCalls:()=>chain.nativeCalls,totalContracts:()=>chain.totalContracts,lastBlockHeight:()=>chain.lastBlockHeight,totalTransactions:()=>chain.totalTransactions,totalSize:()=>blocks.reduce((n,b)=>n+b.size,0),transactionsInPool:()=>pending.size,transactionPoolSize:()=>[...pending.values()].reduce((n,p)=>n+p.size,0),peers:()=>peernet.peers,blocks:amount=>chain.getBlocks(Math.max(0,blocks.length-Math.abs(amount)),blocks.length)}
  Object.assign(globalThis,{chain,peernet,client,transactionPoolStore:{keys:async(limit=101)=>[...pending.keys()].slice(0,limit),has:async id=>pending.has(id)}})
  replayActive=false;pubsub.publish('node:local-replay',null)
  stopPairingListener=subscribeNativePeerPairing(next=>{
   if(next.peerId===pairedPeer)return
   pairedPeer=next.peerId;pairedFresh=undefined;state.sync='syncing';pubsub.publish('connection-status',{});void sync()
  })
  timer=setInterval(()=>void sync(),5000);addEventListener('pagehide',()=>void chain.close(),{once:true})
  await sync();return chain
 })().catch(e=>{globalThis.pubsub?.publish('node:start-error',e.message);throw e}).finally(()=>{startup=undefined})
 return startup
}
