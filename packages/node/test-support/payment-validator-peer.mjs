/** Synthetic-only native peer. Real SPQ link, separately verified replay and
 * authentic validator wallet challenge signature at the exact local tip.
 * Test orchestrator alone produces real 3/4 certificates, not this adapter. */
import {readFile} from 'node:fs/promises'
import {createHash} from 'node:crypto'
import {fileURLToPath} from 'node:url'
import {H3PeerReplica} from '../src/pq-h3-peer/replica.js'
import {MemoryH3RecordStorage} from '../src/pq-h3-peer/record-storage.js'
import {openH3PeerLink} from '../src/pq-h3-peer/link-native.js'
import {PqH3Wallet} from '@leofcoin/multi-wallet/pq-h3'
import {validatePqH3Genesis} from '@leofcoin/lib/pq-h3-genesis'
import {verifyH3Transaction} from '@leofcoin/lib/pq-h3-transactions'
const f=JSON.parse(await readFile(process.env.H3_PAYMENT_FIXTURE,'utf8'))
const bytes=x=>new Uint8Array(Buffer.from(x,'base64'))
const genesisBytes=bytes(f.genesisBytes),expectedChainId=f.chainId
const genesis=validatePqH3Genesis(genesisBytes,expectedChainId)
const wallet=PqH3Wallet.fromSeed(createHash('sha512').update('synthetic-h3-payment-ui-'+process.env.H3_PAYMENT_VALIDATOR).digest(),0)
wallet.bindChainId(expectedChainId)
if(!genesis.committee.includes(wallet.selectedAccount)||!/^ws:\/\/127\.0\.0\.1:[0-9]+$/.test(process.env.H3_PEER_STAR))throw Error('Synthetic loopback committee only')
const replica=await H3PeerReplica.open({genesisBytes,expectedChainId,workerURL:fileURLToPath(import.meta.resolve('@leofcoin/workers/machine-worker')),recordStorage:new MemoryH3RecordStorage()})
for(const r of f.records)await replica.append(bytes(r))
const link=await openH3PeerLink({replica,genesisBytes,expectedChainId,stars:[process.env.H3_PEER_STAR],allowLoopback:true,validator:{
 wallet,receive:()=>{},submit:raw=>{const tx=verifyH3Transaction(genesis,raw);process.send({queued:tx.id,bytes:Buffer.from(raw).toString('base64')});return tx.id},
 attestCurrentTip:async(index,id,sign)=>{if(replica.tip?.index!==index||replica.tip?.id!==id)throw Error('Invalid local tip');return sign()}
}})
process.send({ready:true})
process.on('message',async m=>{
 try{
  if(m.op==='append'){await replica.append(bytes(m.bytes));process.send({id:m.id,result:true})}
  else if(m.op==='close'){await link.close();replica.close();wallet.destroy();process.send({id:m.id,result:true});process.disconnect()}
  else throw Error('Unknown fixture command')
 }catch(e){process.send({id:m.id,error:e.message})}
})
