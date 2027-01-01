import {assertPqH3Address} from '@leofcoin/lib/pq-h3-address'
import {assertPqH3Id} from '@leofcoin/lib/pq-h3-profile'
import {boundedRead,safeHeight} from './explorer-data.js'

export const ACCOUNT_HISTORY_BLOCKS=128
export type ExplorerAccountTransfer={hash:string;blockIndex:number;blockHash:string;direction:'sent'|'received'|'self';counterparty:string;amount:bigint}
export type ExplorerAccountResult={address:string;balance:bigint;nonce:bigint;height:number;blockHash:string;start:number;transfers:ExplorerAccountTransfer[];missing:number;historyAvailable:boolean}
const units=(value:unknown):bigint=>{if(typeof value==='bigint'&&value>=0n)return value;if(typeof value==='number'&&Number.isSafeInteger(value)&&value>=0)return BigInt(value);if(typeof value==='string'&&/^(?:0|[1-9][0-9]{0,77})$/.test(value))return BigInt(value);throw Error('Verified account amount unavailable.')}
const verifiedTip=async(chain:any)=>{if(chain?.h3!==true||chain.state?.sync!=='synced'||typeof chain.getNonce!=='function'||typeof chain.balanceOf!=='function')throw Error('Wait until your node has synchronized and verified the chain.');const block=await boundedRead(()=>chain.lastBlock),height=safeHeight(block?.index);assertPqH3Id(block?.hash,'block');if(height<0||chain.lastBlockHeight!==height||chain.state?.sync!=='synced')throw Error('Verified chain changed; try again.');return {height,hash:block.hash as string}}

/** Read only the existing independently executed browser projection. A zero
 * balance is accepted only after the nonce read confirms current certified
 * state. Do not equate missing history with absence of transactions. */
export async function readExplorerAccount(chain:any,address:string,network:{network:string;chainId:string}):Promise<ExplorerAccountResult>{
 assertPqH3Address(address);assertPqH3Id(network.chainId,'chain')
 const first=await verifiedTip(chain),identity=await boundedRead(()=>chain.getChainIdentity())
 if(identity?.network!==network.network||identity.chainId!==network.chainId||typeof identity.genesisContracts?.nativeToken!=='string'||identity.genesisContracts.nativeToken!==chain.nativeToken)throw Error('Explorer node belongs to a different chain.')
 const nonce=units(await boundedRead(()=>chain.getNonce(address))),balance=units(await boundedRead(()=>chain.balanceOf(address)))
 const start=Math.max(0,first.height-ACCOUNT_HISTORY_BLOCKS+1),transfers:ExplorerAccountTransfer[]=[];let missing=0,historyAvailable=false
 if(typeof chain.getBlocks==='function'&&typeof chain.readH3Transaction==='function')try{
  const blocks=await boundedRead(()=>chain.getBlocks(start,first.height+1));if(!Array.isArray(blocks)||blocks.length>ACCOUNT_HISTORY_BLOCKS)throw Error('Account history unavailable.')
  const seen=new Set<number>(),seenTransactions=new Set<string>()
  for(const block of blocks){const index=safeHeight(block?.index);if(index<start||index>first.height||seen.has(index)||block.loaded===false||!Array.isArray(block.transactions)||block.transactions.length>256)throw Error('Account history unavailable.');assertPqH3Id(block.hash,'block');seen.add(index)
   for(const hash of block.transactions){assertPqH3Id(hash,'transaction');if(seenTransactions.has(hash))throw Error('Account history unavailable.');seenTransactions.add(hash);const row=chain.readH3Transaction(hash);if(!row||row.hash!==hash||!row.transaction){missing++;continue}const tx=row.transaction;if(tx.method!=='transfer'||tx.to!==chain.nativeToken)continue
    const recipient=tx.params?.[0];assertPqH3Address(tx.from);assertPqH3Address(recipient);const amount=units(tx.params?.[1]);if(tx.from!==address&&recipient!==address)continue
    transfers.push({hash,blockIndex:index,blockHash:block.hash,direction:tx.from===address&&recipient===address?'self':tx.from===address?'sent':'received',counterparty:tx.from===address?recipient:tx.from,amount})
   }
  }
  missing+=first.height-start+1-seen.size;historyAvailable=true;transfers.reverse();transfers.sort((a,b)=>b.blockIndex-a.blockIndex)
 }catch{transfers.length=0;missing=0;historyAvailable=false}
 // The second nonce check is also the runtime's current-certified-state gate.
 const afterNonce=units(await boundedRead(()=>chain.getNonce(address))),last=await verifiedTip(chain)
 if(afterNonce!==nonce||last.hash!==first.hash||last.height!==first.height)throw Error('Verified account state changed. Refresh and try again.')
 return {address,balance,nonce,height:first.height,blockHash:first.hash,start,transfers,missing,historyAvailable}
}
