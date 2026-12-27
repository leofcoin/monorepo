/** Separate actual private H3 validator process. Synthetic fixture only. */
import assert from 'node:assert/strict'
import {readFile,realpath} from 'node:fs/promises'
import {dirname,basename,join,relative,sep,isAbsolute} from 'node:path'
import {tmpdir} from 'node:os'
import {pathToFileURL} from 'node:url'
import {createHash} from 'node:crypto'
import {encodeWire,decodeWire} from '@leofcoin/binary'
import {validatePqH3Genesis} from '@leofcoin/lib/pq-h3-genesis'
import {PQ_H3_VERSION} from '@leofcoin/lib/pq-h3-profile'
import {encodeH3UnsignedTransfer,signH3Transfer,verifiedH3TransferBytes} from '@leofcoin/lib/pq-h3-transactions'
import {PqH3Ledger} from '@leofcoin/chain/pq-h3-ledger'
import {PqH3ValidatorJournal} from '@leofcoin/chain/pq-h3-validator-journal'
import {PqH3PrivateConsensus} from '@leofcoin/chain/pq-h3-private-consensus'
import PqTlsClient from '@netpeer/swarm/pq-tls'
import PubSub from '@vandeurenglenn/little-pubsub'

globalThis.fetch=async()=>{throw new Error('Private H3 fixture forbids all fetches')}
const dataRoot=await realpath(process.env.LEOFCOIN_BENCH_DATA),base=dirname(dataRoot)
const rel=relative(await realpath(tmpdir()),base)
assert(rel.startsWith('lfc-h3-native-testnet-')&&!rel.includes(sep)&&!isAbsolute(rel))
assert(/^validator-[0-3]$/.test(basename(dataRoot)))
const configPath=process.env.LEOFCOIN_H3_TEST_CONFIG
assert.equal(dirname(await realpath(configPath)),base)
const config=JSON.parse(await readFile(configPath,'utf8'))
assert.equal(config.peerId,basename(dataRoot));assert.equal(config.transport.kind,'pq-tls')
assert.equal(config.transport.pqTls.listen.host,'127.0.0.1')
assert(config.transport.pqTls.peers.every(p=>p.host==='127.0.0.1'))
const artifact=await readFile(join(base,'genesis.bin')),genesis=validatePqH3Genesis(artifact,config.chainId)
const directory=await realpath(process.env.LEOFCOIN_PQ_H3_WALLET_PACKAGE_DIR),manifest=JSON.parse(await readFile(join(directory,'package.json'),'utf8'))
assert.equal(manifest.name,'@leofcoin/multi-wallet');assert.equal(manifest.exports?.['./pq-h3']?.import,'./exports/pq-h3-wallet.js')
const entry=await realpath(join(directory,manifest.exports['./pq-h3'].import));assert(!relative(directory,entry).startsWith('..'))
const {PqH3Wallet,PQ_H3_SCHEME}=await import(pathToFileURL(entry).href)
assert.equal(PQ_H3_SCHEME,'ML-DSA-87:pure:h3-research:v1')
const i=Number(config.peerId.slice(-1)),seed=createHash('sha512').update('leofcoin:test-only:h3:native-validator:'+i).digest()
let wallet;try{wallet=PqH3Wallet.fromSeed(seed,i)}finally{seed.fill(0)}
wallet.bindChainId(genesis.chainId)
assert.equal(wallet.selectedAccount,config.account)
const byPeer=new Map(Object.entries(config.accounts)),byAccount=new Map([...byPeer].map(([peer,account])=>[account,peer]))
assert.equal(byPeer.size,4);assert.deepEqual([...byAccount.keys()].sort(),[...genesis.committee])
assert.equal(byPeer.get(config.peerId),wallet.selectedAccount)
assert.deepEqual(config.transport.pqTls.peers.map(p=>p.peerId).sort(),[...byPeer.keys()].filter(p=>p!==config.peerId).sort())
const bus=new PubSub();globalThis.pubsub=bus
const client=new PqTlsClient({network:'e0e759e2-3f0b-4d6b-9bb6-b547f655545b:private-pqh3',
 protocolVersion:PQ_H3_VERSION,chainId:genesis.chainId,peerId:config.peerId,stars:[],transport:config.transport})
await client.ready
assert.equal(client.transportSecurity.postQuantum,true)
assert.equal(client.transportSecurity.profile,'native-pinned-pq-tls-v1')
assert.equal(client.namespace.chainId,genesis.chainId)
const restart=process.env.LEOFCOIN_H3_TEST_RESTART==='1'
const ledgerRoot=join(dataRoot,'ledger'),journalRoot=join(dataRoot,'journal')
const anchor=restart?JSON.parse(process.env.LEOFCOIN_H3_MINIMUM_TIP):undefined
if(anchor)anchor.index=BigInt(anchor.index)
const ledger=restart?await PqH3Ledger.open(ledgerRoot,artifact,genesis.chainId,anchor):await PqH3Ledger.create(ledgerRoot,artifact,genesis.chainId)
const journal=restart?await PqH3ValidatorJournal.open(journalRoot,artifact,genesis.chainId,wallet.selectedAccount,wallet,ledger):
 await PqH3ValidatorJournal.create(journalRoot,artifact,genesis.chainId,wallet.selectedAccount,wallet,ledger)
const adapter={async send(account,bytes){
 const peerId=byAccount.get(account),peer=client.getPeer(peerId)
 if(!peer?.connected||peer.peerId!==peerId||peer.transportSecurity.postQuantum!==true||peer.transportSecurity.profile!=='native-pinned-pq-tls-v1')throw new Error('H3 pinned peer unavailable')
 await peer.send(bytes)
}}
const driver=await PqH3PrivateConsensus.create(genesis,wallet,ledger,journal,adapter)
let invalidTransport=0
bus.subscribe('peer:data',message=>{
 const account=byPeer.get(message.from)
 if(!account||message.peer!==client.getPeer(message.from)||message.peer.transportSecurity.postQuantum!==true||
   message.peer.transportSecurity.profile!=='native-pinned-pq-tls-v1'){invalidTransport++;return}
 void driver.receive(account,message.data).catch(error=>console.error('H3 receive',String(error)))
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
    const tx=await signH3Transfer(genesis,encodeH3UnsignedTransfer({from:wallet.selectedAccount,recipient:to,amount,timestamp:Number(snapshot.snapshot.lastBlock.index)+2,nonce}),wallet)
    value=await driver.submit(verifiedH3TransferBytes(tx));break
   }
   case 'shutdown':await shutdown();send({id,value:true});process.exit(0);return
   default:throw new Error('Unknown synthetic H3 fixture command')
  }
  send({id,value})
 }catch(error){send({id,error:String(error.message??error)})}
})
send({type:'node-ready',account:wallet.selectedAccount,chainId:genesis.chainId,transport:client.transportSecurity})
