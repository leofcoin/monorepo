/** H3 implementation of the existing browser-node read/send interface.
 * No alternate UI, legacy hash reconstruction, remote endpoint or validator keys. */
import {H3PeerReplica,parseH3PeerRecord} from '../pq-h3-peer/replica.js'
import {openH3PeerLink} from '../pq-h3-peer/link-browser.js'
import {publicChainId,publicGenesisBase64} from '../pq-h3-peer/public-profile.js'
import {validatePqH3Genesis} from '@leofcoin/lib/pq-h3-genesis'
import {verifyH3Block,verifyH3Certificate} from '@leofcoin/lib/pq-h3-consensus'
import {verifyH3Transfer} from '@leofcoin/lib/pq-h3-transactions'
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
  const replica=await H3PeerReplica.open({genesisBytes:raw,expectedChainId:H3_CHAIN_ID,workerURL:new URL('./workers/machine-worker.js',document.baseURI)})
  let link,closed=false,syncing=false,verifiedState,parent=null,timer
  const blocks=[],transactions=new Map(),pending=new Map()
  try{link=await openH3PeerLink({replica,genesisBytes:raw,expectedChainId:H3_CHAIN_ID,stars:['wss://star.leofcoin.org']})}
  catch(e){replica.close();throw e}
  const state={chain:'loading',sync:'syncing'}
  const selected=()=>document.querySelector('app-shell')?.wallet?.selectedAccount
  const native=()=>{if(!verifiedState)throw Error('Waiting for certified state');return verifiedState.snapshot.states[genesis.addresses.nativeToken]}
  const sync=async()=>{
   if(closed||syncing)return
   if(!link.peers.length){state.sync='syncing';pubsub.publish('connection-status',{});return}
   syncing=true
   try{
    let served=false
    for(const peer of link.peers.slice(0,5))try{if(await link.syncFrom(peer))served=true}catch{}
    if(!served){state.sync='syncing';return}
    while(blocks.length<replica.count){
     const record=replica.record(blocks.length),p=parseH3PeerRecord(genesis,record),txs=p.input.transactions.map(b=>verifyH3Transfer(genesis,b))
     const verified=verifyH3Block(genesis,p.input.block,parent,txs),certificate=verifyH3Certificate(genesis,verified,p.input.round,p.input.certificate)
     const block={index:verified.index,hash:verified.id,previousHash:verified.previousHash,timestamp:verified.timestamp,producer:verified.producer,transactions:[...verified.transactionIds],validators:certificate.signers.map(address=>({address,reward:0n})),fees:0n,reward:0n,size:record.length,loaded:true,protocolVersion:H3_PROTOCOL}
     for(const [i,t] of txs.entries())transactions.set(t.id,{hash:t.id,transaction:{from:t.from,to:t.to,method:t.method,params:[t.recipient,t.amount.toString()],nonce:t.nonce,timestamp:t.timestamp},size:p.input.transactions[i].length})
     parent=certificate;blocks.push(block);pubsub.publish('block-loaded',block)
    }
    verifiedState=await replica.snapshot();state.chain='loaded';state.sync='synced'
    for(const [id,p] of pending)if(replica.hasCommitted(id)){pending.delete(id);p.resolve(true);try{const key='leofcoin:h3:pending:'+H3_CHAIN_ID+':'+p.from;const saved=JSON.parse(localStorage.getItem(key)||'null');if(saved?.id===id)localStorage.removeItem(key)}catch{}}
    pubsub.publish('lastBlock',blocks.at(-1));pubsub.publish('node:ready',true)
   }catch(error){state.sync='errored';pubsub.publish('node:start-error',error.message)}
   finally{syncing=false;pubsub.publish('connection-status',{})}
  }
  const chain={
   h3:true,version:H3_PROTOCOL,state,nativeToken:genesis.addresses.nativeToken,ready:Promise.resolve(true),
   get loaded(){return state.chain==='loaded'},get lastBlock(){return Promise.resolve(blocks.at(-1))},
   get lastBlockHeight(){return blocks.length-1},get totalBlocks(){return blocks.length},
   get totalTransactions(){return transactions.size},get nativeTransfers(){return transactions.size},get nativeCalls(){return transactions.size},get nativeMints(){return 0},get nativeBurns(){return 0},get totalContracts(){return Object.keys(genesis.addresses).length},
   get balances(){return Promise.resolve({...native().balances})},
   get totalMintAmountWithRewards(){return Promise.resolve(native().totalSupply)},
   async getChainIdentity(){return {network:H3_NETWORK,chainId:H3_CHAIN_ID,genesisContracts:genesis.addresses}},
   async balanceOf(address){assertPqH3Address(address);return native().balances[address]??0n},
   async getNonce(address){assertPqH3Address(address);return replica.nonce(address)},
   async getBlocks(from,to){if(!Number.isSafeInteger(from)||!Number.isSafeInteger(to)||from<0||to<from||to-from>256)throw Error('Invalid bounded block range');return blocks.slice(from,to)},
   async getBlock(index){return typeof index==='number'?blocks[index]:blocks.find(x=>x.hash===index)},
   readH3Block(hash){return blocks.find(x=>x.hash===hash)},
   readH3Transaction(hash){return transactions.get(hash)},
   async staticCall(contract,method,args=[]){
    if(contract===genesis.addresses.nativeToken&&['totalSupply','initialSupply'].includes(method))return native()[method]??native().totalSupply
    if(contract===genesis.addresses.nativeToken&&method==='balanceOf')return chain.balanceOf(args[0])
    if(contract===genesis.addresses.validators&&method==='validators')return [...genesis.committee]
    if(contract===genesis.addresses.contractFactory&&method==='totalContracts')return Object.keys(genesis.addresses).length
    throw Error('This contract action is not available on the restricted H3 testnet')
   },
   pendingH3Transfer(from,to,amount){
    assertPqH3Address(from);const key='leofcoin:h3:pending:'+H3_CHAIN_ID+':'+from
    const saved=JSON.parse(localStorage.getItem(key)||'null')
    if(!saved)return undefined
    if(replica.hasCommitted(saved.id)||replica.nonce(from)>=saved.nonce){localStorage.removeItem(key);return undefined}
    if(typeof saved.bytes!=='string'||saved.bytes.length>22000)throw Error('Pending signed transfer requires review of certified history')
    const bytes=Uint8Array.from(atob(saved.bytes),c=>c.charCodeAt(0)),tx=verifyH3Transfer(genesis,bytes)
    if(tx.id!==saved.id||tx.from!==from||tx.nonce!==saved.nonce||tx.recipient!==to||tx.amount!==amount)
     throw Error('A different signed transfer is still pending. Check certified history before retrying.')
    return {bytes,id:tx.id,from}
   },
   async sendTransaction(signed){
    if(!selected()||!link.peers.length||state.sync!=='synced'||!navigator.locks)throw Error('Wait for a synced node and unlock your wallet')
    const tx=verifyH3Transfer(genesis,signed?.bytes)
    if(tx.from!==selected())throw Error('Transfer signer does not match the unlocked account')
    const key='leofcoin:h3:pending:'+H3_CHAIN_ID+':'+tx.from
    return navigator.locks.request(key,async()=>{
     const prior=JSON.parse(localStorage.getItem(key)||'null')
     if(prior&&prior.id!==tx.id&&!replica.hasCommitted(prior.id)&&replica.nonce(tx.from)<prior.nonce)throw Error('A signed transfer is still pending. Check certified history before retrying.')
     if(tx.nonce!==replica.nonce(tx.from)+1||tx.amount>await chain.balanceOf(tx.from))throw Error('Verified nonce or balance changed; review again.')
     localStorage.setItem(key,JSON.stringify({id:tx.id,nonce:tx.nonce,bytes:btoa(String.fromCharCode(...signed.bytes))}))
     let accepted=false;for(const peer of link.peers.slice(0,8))try{await link.submitTo(peer,signed.bytes);accepted=true;break}catch{}
     if(!accepted)throw Error('No peer acknowledged this signed transfer; outcome may be unknown. Check the certified chain.')
     if(pending.has(tx.id))return {hash:tx.id,wait:pending.get(tx.id).wait}
     const wait=new Promise((resolve,reject)=>{const timeout=setTimeout(()=>{pending.delete(tx.id);reject(Error('Confirmation timed out; check certified history before retrying'))},60000);pending.set(tx.id,{from:tx.from,size:signed.bytes.length,resolve:x=>{clearTimeout(timeout);resolve(x)},reject})})
     pending.get(tx.id).wait=wait;wait.catch(()=>{})
     void sync();return {hash:tx.id,wait}
    })
   },
   hasTransactionToHandle(){return pending.size>0},
   async close(){closed=true;clearInterval(timer);replica.close();await link.close()}
  }
  const peernet={ledgerNetwork:H3_NETWORK,get id(){return link.peerId},get peerId(){return link.peerId},get selectedAccount(){return selected()},get connections(){return Object.fromEntries(link.peers.map(id=>[id,{connected:true,version:H3_PROTOCOL}]))},get peers(){return Object.entries(peernet.connections)}}
  const client={balances:()=>chain.balances,balanceOf:a=>chain.balanceOf(a),staticCall:(...args)=>chain.staticCall(...args),nativeTransfers:()=>chain.nativeTransfers,nativeBurns:()=>0,nativeMints:()=>0,nativeCalls:()=>chain.nativeCalls,totalContracts:()=>chain.totalContracts,lastBlockHeight:()=>chain.lastBlockHeight,totalTransactions:()=>chain.totalTransactions,totalSize:()=>blocks.reduce((n,b)=>n+b.size,0),transactionsInPool:()=>pending.size,transactionPoolSize:()=>[...pending.values()].reduce((n,p)=>n+p.size,0),peers:()=>peernet.peers,blocks:amount=>chain.getBlocks(Math.max(0,blocks.length-Math.abs(amount)),blocks.length)}
  Object.assign(globalThis,{chain,peernet,client,transactionPoolStore:{keys:async(limit=101)=>[...pending.keys()].slice(0,limit),has:async id=>pending.has(id)}})
  timer=setInterval(()=>void sync(),5000);addEventListener('pagehide',()=>void chain.close(),{once:true})
  await sync();return chain
 })().catch(e=>{globalThis.pubsub?.publish('node:start-error',e.message);throw e}).finally(()=>{startup=undefined})
 return startup
}
