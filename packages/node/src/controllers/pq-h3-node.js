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
    const key='leofcoin:h3:pending:'+H3_CHAIN_ID+':'+from
    const saved=JSON.parse(localStorage.getItem(key)||'null')
    let bytes
    if(saved&&!replica.hasCommitted(saved.id)&&replica.nonce(from)<saved.nonce){
     if(typeof saved.bytes!=='string'||saved.bytes.length>22000)throw Error('Pending signed transaction requires review')
     bytes=Uint8Array.from(atob(saved.bytes),c=>c.charCodeAt(0))
     const tx=verifyH3Transaction(genesis,bytes)
     if(tx.method!=='deploy-contract'||tx.id!==saved.id||tx.from!==from||tx.nonce!==saved.nonce||tx.contract.address!==address)throw Error('Another signed transaction is still pending. Check certified history before retrying.')
    }else{
     const tx=await signH3Deployment(genesis,encodeH3UnsignedDeployment({from,source,constructorParameters,nonce:replica.nonce(from)+1,timestamp:Date.now()}),signer)
     bytes=verifiedH3DeploymentBytes(tx)
    }
    const pending=await chain.sendTransaction({bytes})
    return {...pending,address}
   },
   pendingH3Transfer(from,to,amount){
    assertPqH3Address(from);const key='leofcoin:h3:pending:'+H3_CHAIN_ID+':'+from
    const saved=JSON.parse(localStorage.getItem(key)||'null')
    if(!saved)return undefined
    if(replica.hasCommitted(saved.id)||replica.nonce(from)>=saved.nonce){localStorage.removeItem(key);return undefined}
    if(typeof saved.bytes!=='string'||saved.bytes.length>22000)throw Error('Pending signed transfer requires review of certified history')
    const bytes=Uint8Array.from(atob(saved.bytes),c=>c.charCodeAt(0)),tx=verifyH3Transaction(genesis,bytes)
    if(tx.method!=='transfer'||tx.id!==saved.id||tx.from!==from||tx.nonce!==saved.nonce||tx.recipient!==to||tx.amount!==amount)
     throw Error('A different signed transfer is still pending. Check certified history before retrying.')
    return {bytes,id:tx.id,from}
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
    const key='leofcoin:h3:pending:'+H3_CHAIN_ID+':'+account
    const saved=JSON.parse(localStorage.getItem(key)||'null')
    if(saved&&!replica.hasCommitted(saved.id)&&replica.nonce(account)<saved.nonce){
     if(typeof saved.bytes!=='string'||saved.bytes.length>22000)throw Error('Pending signed transaction requires review')
     const bytes=Uint8Array.from(atob(saved.bytes),c=>c.charCodeAt(0)),tx=verifyH3Transaction(genesis,bytes)
     if(tx.method!=='validator-admission'||tx.id!==saved.id||tx.from!==account||tx.nonce!==saved.nonce||tx.kind!==kind||tx.amount!==amount)throw Error('Another signed transaction is still pending. Check certified history before retrying.')
     return chain.sendTransaction({bytes})
    }
    const signer=await globalThis.identityController.signer(account)
    const tx=await signH3Admission(genesis,encodeH3Admission({kind,account,amount,nonce:replica.nonce(account)+1,timestamp:Date.now()}),signer)
    return chain.sendTransaction({bytes:verifiedH3AdmissionBytes(tx)})
   },
   async sendTransaction(signed){
    if(!selected()||!link.peers.length||!certifiedCurrent()||!navigator.locks)throw Error('Wait for a synced node and unlock your wallet')
    const tx=verifyH3Transaction(genesis,signed?.bytes)
    if(tx.from!==selected())throw Error('Transaction signer does not match the unlocked account')
    const key='leofcoin:h3:pending:'+H3_CHAIN_ID+':'+tx.from
    return navigator.locks.request(key,async()=>{
     if(!certifiedCurrent())throw Error('Wait for independently certified state')
     const prior=JSON.parse(localStorage.getItem(key)||'null')
     if(prior&&prior.id!==tx.id&&!replica.hasCommitted(prior.id)&&replica.nonce(tx.from)<prior.nonce)throw Error('A signed transaction is still pending. Check certified history before retrying.')
     const spendable=await chain.balanceOf(tx.from)
     if(!certifiedCurrent()||tx.nonce!==replica.nonce(tx.from)+1||tx.amount>spendable)throw Error('Verified nonce or balance changed; review again.')
     if(tx.method==='deploy-contract'){if(!verifiedState?.contracts)throw Error('Missing certified contract registry');assertH3DeploymentAdmissible(genesis,tx,verifiedState.contracts,spendable)}
     localStorage.setItem(key,JSON.stringify({id:tx.id,nonce:tx.nonce,bytes:btoa(String.fromCharCode(...signed.bytes))}))
     let accepted=false;for(const peer of link.peers.slice(0,8))try{await link.submitTo(peer,signed.bytes);accepted=true;break}catch{}
     if(!accepted)throw Error('No peer acknowledged this signed transaction; outcome may be unknown. Check the certified chain.')
     if(pending.has(tx.id))return {hash:tx.id,wait:pending.get(tx.id).wait}
     const wait=new Promise((resolve,reject)=>{const timeout=setTimeout(()=>{pending.delete(tx.id);reject(Error('Confirmation timed out; check certified history before retrying'))},60000);pending.set(tx.id,{from:tx.from,size:signed.bytes.length,resolve:x=>{clearTimeout(timeout);resolve(x)},reject})})
     pending.get(tx.id).wait=wait;wait.catch(()=>{})
     void sync();return {hash:tx.id,wait}
    })
   },
   hasTransactionToHandle(){return pending.size>0},
   async close(){closed=true;stopPairingListener();clearInterval(timer);replica.close();await link.close()}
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
