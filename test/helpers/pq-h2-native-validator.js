/** Separate actual private H2 validator process. Synthetic fixture only. */
import assert from 'node:assert/strict'
import {readFile,realpath} from 'node:fs/promises'
import {dirname,basename,join,relative,sep,isAbsolute} from 'node:path'
import {tmpdir} from 'node:os'
import {pathToFileURL} from 'node:url'
import {createHash} from 'node:crypto'
import {encodeWire,decodeWire} from '@leofcoin/binary'
import {validatePqH2Genesis} from '@leofcoin/lib/pq-h2-genesis'
import {PQ_H2_VERSION} from '@leofcoin/lib/pq-h2-profile'
import {TransactionMessage} from '@leofcoin/messages'
import {signPqH2Transaction,pqH2VerifiedTransactionBytes} from '@leofcoin/lib/pq-h2-transactions'
import {PqH2Ledger} from '@leofcoin/chain/pq-h2-ledger'
import {PqH2ValidatorJournal} from '@leofcoin/chain/pq-h2-validator-journal'
import {PqH2PrivateConsensus} from '@leofcoin/chain/pq-h2-private-consensus'
import PqTlsClient from '@netpeer/swarm/pq-tls'
import PubSub from '@vandeurenglenn/little-pubsub'

globalThis.fetch=async()=>{throw new Error('Private H2 fixture forbids all fetches')}
const dataRoot=await realpath(process.env.LEOFCOIN_BENCH_DATA),base=dirname(dataRoot)
const rel=relative(await realpath(tmpdir()),base)
assert(rel.startsWith('lfc-h2-native-testnet-')&&!rel.includes(sep)&&!isAbsolute(rel))
assert(/^validator-[0-3]$/.test(basename(dataRoot)))
const configPath=process.env.LEOFCOIN_H2_TEST_CONFIG
assert.equal(dirname(await realpath(configPath)),base)
const config=JSON.parse(await readFile(configPath,'utf8'))
assert.equal(config.peerId,basename(dataRoot));assert.equal(config.transport.kind,'pq-tls')
assert.equal(config.transport.pqTls.listen.host,'127.0.0.1')
assert(config.transport.pqTls.peers.every(p=>p.host==='127.0.0.1'))
const artifact=await readFile(join(base,'genesis.bin')),genesis=validatePqH2Genesis(artifact,config.chainId)
const directory=await realpath(process.env.LEOFCOIN_PQ_H2_WALLET_PACKAGE_DIR),manifest=JSON.parse(await readFile(join(directory,'package.json'),'utf8'))
assert.equal(manifest.name,'@leofcoin/multi-wallet');assert.equal(manifest.exports?.['./pq-h2']?.import,'./exports/pq-h2-wallet.js')
const entry=await realpath(join(directory,manifest.exports['./pq-h2'].import));assert(!relative(directory,entry).startsWith('..'))
const {PqH2Wallet,PQ_H2_SCHEME}=await import(pathToFileURL(entry).href)
assert.equal(PQ_H2_SCHEME,'ML-DSA-87:pure:h2-research:v1')
const i=Number(config.peerId.slice(-1)),seed=createHash('sha512').update('leofcoin:test-only:h2:native-validator:'+i).digest()
let wallet;try{wallet=PqH2Wallet.fromSeed(seed,i)}finally{seed.fill(0)}
wallet.bindChainId(genesis.chainId)
assert.equal(wallet.selectedAccount,config.account)
const byPeer=new Map(Object.entries(config.accounts)),byAccount=new Map([...byPeer].map(([peer,account])=>[account,peer]))
assert.equal(byPeer.size,4);assert.deepEqual([...byAccount.keys()].sort(),[...genesis.committee])
assert.equal(byPeer.get(config.peerId),wallet.selectedAccount)
assert.deepEqual(config.transport.pqTls.peers.map(p=>p.peerId).sort(),[...byPeer.keys()].filter(p=>p!==config.peerId).sort())
const bus=new PubSub();globalThis.pubsub=bus
const client=new PqTlsClient({network:'e0e759e2-3f0b-4d6b-9bb6-b547f655545b:private-pqh2',
 protocolVersion:PQ_H2_VERSION,chainId:genesis.chainId,peerId:config.peerId,stars:[],transport:config.transport})
await client.ready
assert.equal(client.transportSecurity.postQuantum,true)
assert.equal(client.transportSecurity.profile,'native-pinned-pq-tls-v1')
assert.equal(client.namespace.chainId,genesis.chainId)
const restart=process.env.LEOFCOIN_H2_TEST_RESTART==='1'
const ledgerRoot=join(dataRoot,'ledger'),journalRoot=join(dataRoot,'journal')
const ledger=restart?await PqH2Ledger.open(ledgerRoot,artifact,genesis.chainId):await PqH2Ledger.create(ledgerRoot,artifact,genesis.chainId)
const journal=restart?await PqH2ValidatorJournal.open(journalRoot,artifact,genesis.chainId,wallet.selectedAccount,wallet,ledger):
 await PqH2ValidatorJournal.create(journalRoot,artifact,genesis.chainId,wallet.selectedAccount,wallet,ledger)
const adapter={async send(account,bytes){
 const peerId=byAccount.get(account),peer=client.getPeer(peerId)
 if(!peer?.connected||peer.peerId!==peerId||peer.transportSecurity.postQuantum!==true||peer.transportSecurity.profile!=='native-pinned-pq-tls-v1')throw new Error('H2 pinned peer unavailable')
 await peer.send(bytes)
}}
const driver=await PqH2PrivateConsensus.create(genesis,wallet,ledger,journal,adapter)
let invalidTransport=0
bus.subscribe('peer:data',message=>{
 const account=byPeer.get(message.from)
 if(!account||message.peer!==client.getPeer(message.from)||message.peer.transportSecurity.postQuantum!==true||
   message.peer.transportSecurity.profile!=='native-pinned-pq-tls-v1'){invalidTransport++;return}
 void driver.receive(account,message.data).catch(error=>console.error('H2 receive',String(error)))
})
const send=value=>process.send?.(encodeWire('chain-benchmark',value))
let closing=false
const shutdown=async()=>{if(closing)return;closing=true;await driver.close();await client.close();wallet.destroy()}
process.on('disconnect',()=>void shutdown().finally(()=>process.exit(0)))
process.on('SIGTERM',()=>void shutdown().finally(()=>process.exit(0)))
process.on('message',async bytes=>{
 const {id,action,input}=decodeWire('chain-benchmark',bytes)
 try{
  let value
  switch(action){
   case 'run':driver.start();value=true;break
   case 'status':value={...await driver.status(),peerId:config.peerId,connected:Object.keys(client.connections).sort(),transport:client.transportSecurity,invalidTransport};break
   case 'offline':await client.close();value=true;break
   case 'online':await client.reinit();value=true;break
   case 'transfer':{
    const snapshot=await ledger.snapshot(),nonce=(snapshot.nonces.find(([account])=>account===wallet.selectedAccount)?.[1]??0)+1
    const to=input.to,amount=BigInt(input.amount)
    assert(genesis.committee.includes(to))
    const tx=await signPqH2Transaction(genesis,new TransactionMessage({from:wallet.selectedAccount,to:genesis.addresses.nativeToken,
      method:'transfer',params:[to,amount],timestamp:Number(snapshot.snapshot.lastBlock.index)+2,nonce,signature:''}).encode(),wallet)
    value=await driver.submit(pqH2VerifiedTransactionBytes(tx));break
   }
   case 'send-malformed':{
    const peer=client.getPeer(input.peerId);assert(peer?.connected)
    await peer.send(Uint8Array.of(1,2,3,4));value=true;break
   }
   case 'shutdown':await shutdown();send({id,value:true});process.exit(0);return
   default:throw new Error('Unknown synthetic H2 fixture command')
  }
  send({id,value})
 }catch(error){send({id,error:String(error.message??error)})}
})
send({type:'node-ready',account:wallet.selectedAccount,chainId:genesis.chainId,transport:client.transportSecurity})
