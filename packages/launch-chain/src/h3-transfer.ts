/** Native H3 transfer: independent certified replay, exact durable signed
 * outbox, authenticated Swarm only. A receipt is not a finality proof. */
import {homedir} from 'node:os'
import {resolve,join} from 'node:path'
import {open,readdir} from 'node:fs/promises'
import {setTimeout as delay} from 'node:timers/promises'
import {PqH3Wallet} from '@leofcoin/multi-wallet/pq-h3'
import {encodeH3UnsignedTransfer,signH3Transfer,verifyH3Transfer,verifiedH3TransferBytes,type VerifiedH3Transfer} from '@leofcoin/lib/pq-h3-transactions'
import {PQ_H3_NETWORK,PQ_H3_SCHEME} from '@leofcoin/lib/pq-h3-profile'
import type {PqH3Genesis} from '@leofcoin/lib/pq-h3-genesis'
import {readBoundedFile,privateDirectory,writePrivateExclusive} from './pq-profile.js'
import {ownerRoot,resolveH3WalletPackageDir} from './h3-profile.js'
import type {CliOptions} from './cli-options.js'
import {awaitCertifiedPrefix,syncCertifiedPrefix} from './h3-transfer-sync.js'

type Replica={count:number,tip:{index:bigint,id:string}|null,nonce(account:string):number,balance(account:string):Promise<bigint>,hasCommitted(id:string):boolean}
type Link={peers:string[],syncFrom(id:string):Promise<unknown>,submitTo(id:string,bytes:Uint8Array):Promise<{id:string,queued:boolean}>}
type Pending={tx:VerifiedH3Transfer,bytes:Uint8Array}
const MAX_WIRE=16384
const amountFor=(s:string)=>{if(!/^[1-9][0-9]{0,77}$/.test(s)||BigInt(s)>=(1n<<256n))throw Error('Enter positive whole H3 test base units');return BigInt(s)}
async function flushDirectory(path:string){const h=await open(path,'r');try{await h.sync()}finally{await h.close()}}
async function latestPending(root:string,genesis:PqH3Genesis,account:string):Promise<Pending|undefined>{
 let latest=0
 for(const name of await readdir(root)){
  // Temporary files from a previous interrupted exclusive write never authorize sending.
  const match=/^([1-9][0-9]{0,15})\.signed$/.exec(name)
  if(match){const n=Number(match[1]);if(!Number.isSafeInteger(n))throw Error('Invalid H3 outbox nonce');latest=Math.max(latest,n)}
 }
 if(!latest)return
 const encoded=await readBoundedFile(join(root,latest+'.signed'),Math.ceil(MAX_WIRE/3)*4,true)
 const bytes=Buffer.from(encoded,'base64')
 if(!bytes.length||bytes.length>MAX_WIRE||bytes.toString('base64')!==encoded)throw Error('Invalid canonical H3 outbox bytes')
 const tx=verifyH3Transfer(genesis,bytes)
 if(tx.from!==account||tx.nonce!==latest)throw Error('H3 outbox identity or nonce mismatch')
 return {tx,bytes}
}
export async function runH3Transfer({options,genesis,replica,link,stopped}:{options:CliOptions,genesis:PqH3Genesis,replica:Replica,link:Link,stopped:()=>boolean}){
 if(!link)throw Error('Authenticated H3 peer link required')
 const [recipient,amountText]=options.positionals,amount=amountFor(amountText)
 await resolveH3WalletPackageDir('')
 const root=resolve(homedir(),options.root??'.leofcoin/h3-lfc')
 // Never create a wallet while transferring.
 await ownerRoot(root)
 const passwordFile=options.passwordFile?resolve(options.passwordFile):join(root,'.h3-wallet-password')
 const wallet=new PqH3Wallet()
 try{
  await wallet.importProfile((await readBoundedFile(passwordFile,4096,true)).trim(),JSON.parse(await readBoundedFile(join(root,'h3-wallet.json'),24000,true)),genesis.chainId)
  const account=wallet.selectedAccount
  if(recipient===account)throw Error('Recipient must differ from sender')
  const outbox=join(root,'h3-transfers')
  await privateDirectory(outbox);await ownerRoot(outbox);await flushDirectory(root)
  let lastProgressAt=0
  await awaitCertifiedPrefix(replica,link,stopped,undefined,undefined,60000,(count,peers)=>{
   if(process.stderr.isTTY&&Date.now()-lastProgressAt>=2000){lastProgressAt=Date.now();process.stderr.write(peers?`Verifying certified history: ${count} records; ${peers} peers\n`:'Waiting for compatible authenticated peers…\n')}
  })
  const previous=await latestPending(outbox,genesis,account)
  let pending:Pending|undefined
  const report=(tx:VerifiedH3Transfer)=>process.stdout.write(`finalized: ${tx.id}\ncertified height: ${replica.tip?.index}\namount: ${tx.amount} base units\nrecipient: ${tx.recipient}\n`)
  if(previous){
   const same=previous.tx.recipient===recipient&&previous.tx.amount===amount
   if(replica.hasCommitted(previous.tx.id)){
    if(same&&!options.newTransfer){report(previous.tx);return}
   }else{
    if(replica.nonce(account)!==previous.tx.nonce-1)throw Error('Previous outbox transfer conflicts with certified nonce; review the signed outbox before spending again')
    if(!same||options.newTransfer)throw Error('A different or unresolved signed H3 transfer is pending; retry its original recipient and amount first')
    pending=previous
   }
  }
  if(!pending){
   if(await replica.balance(account)<amount)throw Error('Insufficient certified H3 balance; no transfer signed')
   const nonce=replica.nonce(account)+1
   if(wallet.network!==PQ_H3_NETWORK||wallet.scheme!==PQ_H3_SCHEME)throw Error('Unexpected H3 wallet profile')
   const signer={network:'leofcoin:pq-research-h3' as const,scheme:'ML-DSA-87:pure:h3-research:v1' as const,chainId:wallet.chainId,selectedAccount:account,publicKey:wallet.publicKey,locked:wallet.locked,signPreimage:wallet.signPreimage.bind(wallet)}
   const tx=await signH3Transfer(genesis,encodeH3UnsignedTransfer({from:account,recipient,amount,nonce,timestamp:Date.now()}),signer)
   const bytes=verifiedH3TransferBytes(tx)
   // Concurrent signing attempts can never publish a second identity for this
   // nonce: exclusive destination, file sync and directory sync precede send.
   await writePrivateExclusive(join(outbox,nonce+'.signed'),Buffer.from(bytes).toString('base64'))
   pending={tx,bytes}
  }
  await flushDirectory(outbox)
  wallet.destroy()
  const {tx,bytes}=pending
  process.stdout.write(`pending: ${tx.id}\n`)
  let lastSubmit=0
  let finalDeadline=Date.now()+60000
  while(!stopped()&&Date.now()<finalDeadline){
   const {synced,progress}=await syncCertifiedPrefix(replica,link,stopped)
   if(!synced&&progress)finalDeadline=Date.now()+60000
   if(replica.hasCommitted(tx.id)){report(tx);return}
   if(replica.nonce(account)>=tx.nonce)throw Error('Certified nonce consumed by a different transaction; signed outbox retained')
   if(synced&&replica.nonce(account)===tx.nonce-1&&Date.now()-lastSubmit>=2000){
    lastSubmit=Date.now()
    for(const peer of link.peers.slice(0,5))try{const receipt=await link.submitTo(peer,bytes);if(receipt.id!==tx.id||!receipt.queued)throw Error('Invalid H3 receipt')}catch{}
   }
   await delay(400)
  }
  throw Error('H3 transfer not yet certified; exact signed outbox retained. Retry the same recipient and amount (without --new-transfer).')
 }finally{wallet.destroy()}
}
