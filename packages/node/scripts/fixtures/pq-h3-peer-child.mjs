import {readFile} from 'node:fs/promises'
import {fileURLToPath} from 'node:url'
import {H3PeerReplica} from '../../src/pq-h3-peer/replica.js'
import {MemoryH3RecordStorage} from '../../src/pq-h3-peer/record-storage.js'
import {openH3PeerLink} from '../../src/pq-h3-peer/link-native.js'
const f=JSON.parse(await readFile(process.env.H3_PEER_FIXTURE,'utf8')),bytes=x=>new Uint8Array(Buffer.from(x,'base64'))
const genesisBytes=bytes(f.genesisBytes),expectedChainId=f.chainId
const recordStorage=new MemoryH3RecordStorage(),workerURL=fileURLToPath(import.meta.resolve('@leofcoin/workers/machine-worker'));let replica=await H3PeerReplica.open({genesisBytes,expectedChainId,workerURL,recordStorage})
if(process.env.H3_PEER_SEED==='1')for(const raw of f.records)await replica.append(bytes(raw))
if(process.env.H3_PEER_SEED==='1'&&f.checkpoint)await replica.saveCheckpoint(bytes(f.checkpoint))
let link=await openH3PeerLink({replica,genesisBytes,expectedChainId,stars:[process.env.H3_PEER_STAR],allowLoopback:true,acceptTransfers:process.env.H3_PEER_SEED==='1'})
process.send({ready:true,peerId:link.peerId})
process.on('message',async m=>{
 try{
  let result
  switch(m.op){
   case 'peers':result=link.peers;break
   case 'sync':{const tip=await link.syncFrom(m.peer);if(!tip){result={partial:true,count:replica.count};break}const s=await replica.snapshot();result={index:String(tip.index),id:tip.id,creator:String(s.snapshot.states[f.nativeToken].balances[f.creator]),recipient:String(s.snapshot.states[f.nativeToken].balances[f.recipient])};break}
   case 'submit':result=await link.submitTo(m.peer,bytes(m.bytes));break
   case 'checkpoint-status':result={saved:String(replica.savedCheckpointHeight),restored:replica.checkpointHeight};break
   case 'checkpoint-restart':{await link.close();replica.close();replica=await H3PeerReplica.open({genesisBytes,expectedChainId,workerURL,recordStorage});link=await openH3PeerLink({replica,genesisBytes,expectedChainId,stars:[process.env.H3_PEER_STAR],allowLoopback:true});result={saved:String(replica.savedCheckpointHeight),restored:replica.checkpointHeight,id:replica.tip?.id};break}
   case 'queue':result=link.queuedTransfers;break
   case 'take':{const raw=link.takeTransfer(m.tx);result=raw?Buffer.from(raw).toString('base64'):null;break}
   case 'append':result=await replica.append(bytes(m.bytes));result={index:String(result.index),id:result.id};break
   case 'close':await link.close();replica.close();process.send({id:m.id,result:true});process.disconnect();return
   default:throw Error('Unknown fixture command')
  }
  process.send({id:m.id,result})
 }catch(e){process.send({id:m.id,error:e.message})}
})
