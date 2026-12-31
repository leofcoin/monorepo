/** Native H3 transfer: independent certified replay, exact durable signed
 * outbox, authenticated Swarm only. A receipt is not a finality proof. */
import {homedir} from 'node:os'
import {resolve,join} from 'node:path'
import {open,readdir} from 'node:fs/promises'
import {setTimeout as delay} from 'node:timers/promises'
import {PqH3Wallet} from '@leofcoin/multi-wallet/pq-h3'
import {encodeH3UnsignedTransfer,signH3Transfer,verifyH3Transaction,verifiedH3TransactionBytes,type VerifiedH3Transfer} from '@leofcoin/lib/pq-h3-transactions'
import {encodeH3UnsignedGatewayAccess,signH3GatewayAccess,h3GatewayEnabledAt,h3GatewayRegistration,H3_GATEWAY_MAX_DURATION,type VerifiedH3GatewayAccess,type H3GatewayKind,type H3GatewayRegistry} from '@leofcoin/lib/pq-h3-gateway-access'
import {assertPqH3Address} from '@leofcoin/lib/pq-h3-address'
import {assertPqH3Id} from '@leofcoin/lib/pq-h3-profile'
import {h3PaymentsEnabledAt} from '@leofcoin/lib/pq-h3-payment-policy'
import {encodeH3UnsignedPaymentMandate,signH3PaymentMandate,h3MandatePeriodIndex,h3PaymentMandate,type VerifiedH3PaymentMandate} from '@leofcoin/lib/pq-h3-payment-mandates'
import {applyH3CertifiedPayment,type H3CertifiedPayments} from '@leofcoin/lib/pq-h3-payment-registry'

import {PQ_H3_NETWORK,PQ_H3_SCHEME} from '@leofcoin/lib/pq-h3-profile'
import type {PqH3Genesis} from '@leofcoin/lib/pq-h3-genesis'
import {readBoundedFile,privateDirectory,writePrivateExclusive} from './pq-profile.js'
import {ownerRoot,resolveH3WalletPackageDir} from './h3-profile.js'
import type {CliOptions} from './cli-options.js'
import {awaitCertifiedPrefix,syncCertifiedPrefix,assertFreshGatewayTip} from './h3-transfer-sync.js'
import {verifiedFreshH3Tip} from '../../../packages/node/src/pq-h3-peer/link.js'

type Replica={chainId:string,closed:boolean,count:number,tip:{index:bigint,id:string}|null,nonce(account:string):number,balance(account:string):Promise<bigint>,hasCommitted(id:string):boolean,snapshot():Promise<{gatewayAccess?:H3GatewayRegistry;payments?:H3CertifiedPayments;snapshot?:{lastBlock?:{index:number|bigint;hash?:string;timestamp?:number}}}>}
type Link={peers:string[],syncFrom(id:string):Promise<unknown>,submitTo(id:string,bytes:Uint8Array):Promise<{id:string,queued:boolean}>,attestFreshTip():Promise<unknown>}
type OutboxTx=VerifiedH3Transfer|VerifiedH3GatewayAccess|VerifiedH3PaymentMandate
type Pending={tx:OutboxTx,bytes:Uint8Array,generation:number}
const outboxFile=(nonce:number,generation:number)=>nonce+(generation?'.'+generation:'')+'.signed'
function expired(tx:OutboxTx,height:bigint,snapshot?:Awaited<ReturnType<Replica['snapshot']>>){
 if(tx.method==='gateway-access')return tx.expiresAt!==null&&tx.expiresAt<=height+1n
 if(tx.method!=='payment-mandate'||tx.kind!=='charge'||!snapshot?.payments||!Number.isSafeInteger(snapshot.snapshot?.lastBlock?.timestamp))return false
 const row=snapshot.payments.mandates.mandates.find(m=>m.id===tx.mandateId),time=snapshot.snapshot!.lastBlock!.timestamp!
 // A certified revoked/expired/exhausted or elapsed period can never be
 // reopened. A temporarily insufficient balance does NOT expire a signature.
 return !row||time>=row.expiresAt||row.lastPeriod!==null&&row.lastPeriod>=tx.period||time>=row.startsAt&&h3MandatePeriodIndex(row.startsAt,time)>tx.period
}
const MAX_WIRE=16384
const amountFor=(s:string)=>{if(!/^[1-9][0-9]{0,77}$/.test(s)||BigInt(s)>=(1n<<256n))throw Error('Enter positive whole H3 test base units');return BigInt(s)}
async function freshGatewaySnapshot(replica:Replica,link:Link,stopped:()=>boolean){
 const deadline=performance.now()+45000
 while(!stopped()&&!replica.closed&&performance.now()<deadline){
  const evidence=await link.attestFreshTip()
  if(verifiedFreshH3Tip(evidence,replica)){const result=await replica.snapshot();assertFreshGatewayTip(replica.tip,result.snapshot?.lastBlock,verifiedFreshH3Tip(evidence,replica));return result}
  await syncCertifiedPrefix(replica,link,stopped);await delay(400)
 }
 throw Error('Fresh certified H3 quorum required for gateway access or expired-signature recovery')
}
async function flushDirectory(path:string){const h=await open(path,'r');try{await h.sync()}finally{await h.close()}}
async function latestPending(root:string,genesis:PqH3Genesis,account:string,replica:Replica):Promise<Pending|undefined>{
 let latest=0,files:{name:string,generation:number}[]=[]
 for(const name of await readdir(root)){
  // Temporary files from a previous interrupted exclusive write never authorize sending.
  const match=/^([1-9][0-9]{0,15})(?:\.([1-9][0-9]{0,15}))?\.signed$/.exec(name)
  if(match){const n=Number(match[1]),generation=Number(match[2]??0);if(!Number.isSafeInteger(n)||!Number.isSafeInteger(generation))throw Error('Invalid H3 outbox nonce or generation');if(n>latest){latest=n;files=[]}if(n===latest)files.push({name,generation})}
 }
 if(!latest)return
 files.sort((a,b)=>a.generation-b.generation)
 if(files.some((v,i)=>v.generation!==i))throw Error('Missing H3 outbox generation')
 let pending:Pending|undefined
 for(const [index,file] of files.entries()){
  const encoded=await readBoundedFile(join(root,file.name),Math.ceil(MAX_WIRE/3)*4,true),bytes=Buffer.from(encoded,'base64')
  if(!bytes.length||bytes.length>MAX_WIRE||bytes.toString('base64')!==encoded)throw Error('Invalid canonical H3 outbox bytes')
  const tx=verifyH3Transaction(genesis,bytes)
  if(tx.method!=='transfer'&&tx.method!=='gateway-access'&&tx.method!=='payment-mandate')throw Error('Unsupported signed outbox transaction')
  if(tx.from!==account||tx.nonce!==latest)throw Error('H3 outbox identity or nonce mismatch')
  // Only permanent certified expiry permits a later generation. No transfer,
  // revoke, future-valid signature or finalized transaction can be replaced.
  if(index<files.length-1&&(!replica.tip||!expired(tx,replica.tip.index,tx.method==='payment-mandate'?await replica.snapshot():undefined)||replica.hasCommitted(tx.id)))throw Error('Unsafe H3 outbox generation history')
  pending={tx,bytes,generation:file.generation}
 }
 return pending
}
export async function runH3Transfer({options,genesis,replica,link,stopped}:{options:CliOptions,genesis:PqH3Genesis,replica:Replica,link:Link,stopped:()=>boolean}){
 if(!link)throw Error('Authenticated H3 peer link required')
 const gateway=options.command==='gateway',mandate=options.command==='mandate'
 const [target,second,third,fourth]=options.positionals
 const recipient=gateway?second:mandate?undefined:target,amount=gateway?0n:amountFor(mandate?fourth:second)
 const period=mandate?Number(third):0
 if(mandate){if(target!=='charge'||options.positionals.length!==4||!/^\d+$/.test(third)||!Number.isSafeInteger(period)||period<0)throw Error('Usage: leofcoin mandate charge <id> <period> <whole base units>');assertPqH3Id(second,'transaction')}
 const kind=gateway?target as H3GatewayKind:undefined
 if(gateway){if(!['register','grant','revoke'].includes(target)||options.positionals.length!==(target==='register'?1:2))throw Error('Usage: leofcoin gateway register | grant <wallet> | revoke <wallet> | status');if(target!=='register')assertPqH3Address(recipient)}
 await resolveH3WalletPackageDir('')
 const root=resolve(homedir(),options.root??'.leofcoin/h3-lfc')
 // Never create a wallet while transferring.
 await ownerRoot(root)
 const passwordFile=options.passwordFile?resolve(options.passwordFile):join(root,'.h3-wallet-password')
 const wallet=new PqH3Wallet()
 try{
  await wallet.importProfile((await readBoundedFile(passwordFile,4096,true)).trim(),JSON.parse(await readBoundedFile(join(root,'h3-wallet.json'),24000,true)),genesis.chainId)
  const account=wallet.selectedAccount
  if(recipient!==undefined&&recipient===account)throw Error('Recipient must differ from sender')
  const outbox=join(root,'h3-transfers')
  await privateDirectory(outbox);await ownerRoot(outbox);await flushDirectory(root)
  let lastProgressAt=0
  await awaitCertifiedPrefix(replica,link,stopped,undefined,undefined,60000,(count,peers)=>{
   if(process.stderr.isTTY&&Date.now()-lastProgressAt>=2000){lastProgressAt=Date.now();process.stderr.write(peers?`Verifying certified history: ${count} records; ${peers} peers\n`:'Waiting for compatible authenticated peers…\n')}
  })
  let gatewaySnapshot:Awaited<ReturnType<Replica['snapshot']>>|undefined
  if(gateway){if(!replica.tip||!h3GatewayEnabledAt(genesis,replica.tip.index+1n))throw Error('Gateway contract not active on the certified chain');gatewaySnapshot=await freshGatewaySnapshot(replica,link,stopped)}
  if(mandate){if(!replica.tip||!h3PaymentsEnabledAt(genesis,replica.tip.index))throw Error('Payment mandates not active on the certified chain');gatewaySnapshot=await freshGatewaySnapshot(replica,link,stopped)}
  let previous=await latestPending(outbox,genesis,account,replica)
  if(previous&&!replica.hasCommitted(previous.tx.id)&&replica.tip&&expired(previous.tx,replica.tip.index,previous.tx.method==='payment-mandate'?await replica.snapshot():undefined)){gatewaySnapshot=await freshGatewaySnapshot(replica,link,stopped);previous=await latestPending(outbox,genesis,account,replica)}
  let pending:Pending|undefined,generation=0
  const report=(tx:OutboxTx)=>process.stdout.write(tx.method==='payment-mandate'?`finalized: ${tx.id}\ncertified height: ${replica.tip?.index}\nmandate ${tx.kind}: ${tx.kind==='create'?tx.id:tx.mandateId}\namount: ${tx.amount} base units\n`:tx.method==='transfer'?`finalized: ${tx.id}\ncertified height: ${replica.tip?.index}\namount: ${tx.amount} base units\nrecipient: ${tx.recipient}\n`:`finalized: ${tx.id}\ncertified height: ${replica.tip?.index}\ngateway ${tx.kind}: ${tx.client??tx.from}\nexpiry height: ${tx.expiresAt??'revoked'}\n`)
  let requestedExpiry:bigint|null=null,currentExpiry:bigint|null=null
  if(gateway){
   const height=replica.tip?.index;if(height===undefined||!h3GatewayEnabledAt(genesis,height+1n))throw Error('Gateway contract not active on the certified chain')
   const registry=gatewaySnapshot?.gatewayAccess,registration=registry?h3GatewayRegistration(genesis,registry,account,height):undefined
   if(kind==='register'){requestedExpiry=height+H3_GATEWAY_MAX_DURATION;currentExpiry=registration?.expiresAt??null}
   else{const grant=registration?.grants.find(g=>g.client===recipient&&g.expiresAt>height)
    if(kind==='grant'){if(!registration||registration.expiresAt<=height+1n)throw Error('Register or renew your gateway wallet first; registration must remain valid at the next certified height');requestedExpiry=registration.expiresAt;currentExpiry=grant?.expiresAt??null}
    else if(!grant||grant.expiresAt<=height+1n){
     if(previous&&!replica.hasCommitted(previous.tx.id)&&!expired(previous.tx,height,gatewaySnapshot))throw Error('An unresolved signed H3 operation is pending; retry its original command first')
     process.stdout.write('Gateway grant already absent or expires at the next certified height.\n');return
    }
   }
  }
  if(previous){
   const same=mandate?previous.tx.method==='payment-mandate'&&previous.tx.kind==='charge'&&previous.tx.mandateId===second&&previous.tx.period===period&&previous.tx.amount===amount:gateway?previous.tx.method==='gateway-access'&&previous.tx.kind===kind&&previous.tx.client===(kind==='register'?null:recipient):previous.tx.method==='transfer'&&previous.tx.recipient===recipient&&previous.tx.amount===amount
   if(replica.hasCommitted(previous.tx.id)){
    if(same&&!options.newTransfer&&!gateway){report(previous.tx);return}
    if(same&&gateway&&!options.renewGateway&&previous.tx.method==='gateway-access'&&kind!=='revoke'&&previous.tx.expiresAt!==null&&currentExpiry===previous.tx.expiresAt&&previous.tx.expiresAt>(replica.tip?.index??0n)+128n){report(previous.tx);return}
   }else{
    if(replica.nonce(account)!==previous.tx.nonce-1)throw Error('Previous outbox transfer conflicts with certified nonce; review the signed outbox before spending again')
    if(replica.tip&&expired(previous.tx,replica.tip.index,gatewaySnapshot)){
     generation=previous.generation+1;if(!Number.isSafeInteger(generation))throw Error('H3 outbox generation exhausted')
     process.stdout.write('Previous signed operation has permanently expired in certified state; retaining it and creating an exclusive new generation.\n')
    }else{
     if(!same||options.newTransfer)throw Error('A different or unresolved signed H3 transfer or gateway operation is pending; retry its original command first')
     pending=previous
    }
   }
  }
  if(!pending&&gateway&&kind==='grant'&&currentExpiry!==null&&currentExpiry===requestedExpiry){process.stdout.write(`Gateway grant already active until owner expiry height ${currentExpiry}. Renew the owner registration first to extend it.\n`);return}
  if(!pending){
   if(!mandate&&await replica.balance(account)<amount)throw Error('Insufficient certified H3 balance; no transfer signed')
   const nonce=replica.nonce(account)+1
   if(wallet.network!==PQ_H3_NETWORK||wallet.scheme!==PQ_H3_SCHEME)throw Error('Unexpected H3 wallet profile')
   const signer={network:'leofcoin:pq-research-h3' as const,scheme:'ML-DSA-87:pure:h3-research:v1' as const,chainId:wallet.chainId,selectedAccount:account,publicKey:wallet.publicKey,locked:wallet.locked,signPreimage:wallet.signPreimage.bind(wallet)}
   const tx=mandate?await signH3PaymentMandate(genesis,encodeH3UnsignedPaymentMandate({from:account,kind:'charge',mandateId:second,period,amount,nonce,timestamp:Date.now()}),signer):gateway?await signH3GatewayAccess(genesis,encodeH3UnsignedGatewayAccess({from:account,kind:kind!,client:kind==='register'?null:recipient!,expiresAt:requestedExpiry,nonce,timestamp:Date.now()}),signer):await signH3Transfer(genesis,encodeH3UnsignedTransfer({from:account,recipient:recipient!,amount,nonce,timestamp:Date.now()}),signer)
   if(tx.method==='payment-mandate'){
    const state=gatewaySnapshot?.payments,time=gatewaySnapshot?.snapshot?.lastBlock?.timestamp
    if(!state||!replica.tip||!Number.isSafeInteger(time))throw Error('Missing fresh certified payment registry')
    const row=h3PaymentMandate(genesis,state.mandates,tx.kind==='create'?tx.id:tx.mandateId)
    if(!row||row.merchant!==account||tx.kind!=='charge')throw Error('Merchant mandate not available')
    applyH3CertifiedPayment(genesis,state,tx,replica.tip.index+1n,Math.max(time!,Date.now()),await replica.balance(row.owner))
   }
   const bytes=verifiedH3TransactionBytes(tx)
   // Concurrent signing attempts can never publish a second identity for this
   // nonce: exclusive destination, file sync and directory sync precede send.
   await writePrivateExclusive(join(outbox,outboxFile(nonce,generation)),Buffer.from(bytes).toString('base64'))
   pending={tx,bytes,generation}
  }
  await flushDirectory(outbox)
  wallet.destroy()
  const {tx,bytes}=pending
  process.stdout.write(`pending: ${tx.id}\n`)
  let lastSubmit=0,lastSyncError='',lastSubmitError='';const syncErrors=new Set<string>()
  const describe=(error:unknown)=>String(error instanceof Error?error.message:error).replace(/[\r\n\x00-\x1f]/g,' ').slice(0,160)
  let finalDeadline=Date.now()+60000
  while(!stopped()&&Date.now()<finalDeadline){
   const {synced,progress}=await syncCertifiedPrefix(replica,link,stopped,error=>{lastSyncError=describe(error);if(syncErrors.size<8)syncErrors.add(lastSyncError)})
   if(!synced&&progress)finalDeadline=Date.now()+60000
   if(replica.hasCommitted(tx.id)){report(tx);return}
   if(replica.nonce(account)>=tx.nonce)throw Error('Certified nonce consumed by a different transaction; signed outbox retained')
   if(synced&&replica.nonce(account)===tx.nonce-1&&Date.now()-lastSubmit>=2000){
    lastSubmit=Date.now()
    for(const peer of link.peers.slice(0,5))try{const receipt=await link.submitTo(peer,bytes);if(receipt.id!==tx.id||!receipt.queued)throw Error('Invalid H3 receipt')}catch(error){lastSubmitError=describe(error)}
   }
   await delay(400)
  }
  throw Error('H3 operation not yet certified; exact signed outbox retained. Retry the same command (without --new-transfer).'+(lastSyncError?' Sync errors: '+[...syncErrors].join('; ')+'; last: '+lastSyncError+'.':'')+(lastSubmitError?' Last submission: '+lastSubmitError+'.':''))
 }finally{wallet.destroy()}
}

/** Explicit opt-in merchant pull, using the same durable nonce outbox as every
 * ordinary native transaction. Local time merely selects a candidate month;
 * the independent quorum-certified block timestamp authorizes the charge. */
export async function h3MerchantAccount(options:CliOptions,genesis:PqH3Genesis){
 const root=resolve(homedir(),options.root??'.leofcoin/h3-lfc');await ownerRoot(root);await resolveH3WalletPackageDir('')
 const wallet=new PqH3Wallet()
 try{
  await wallet.importProfile((await readBoundedFile(options.passwordFile?resolve(options.passwordFile):join(root,'.h3-wallet-password'),4096,true)).trim(),JSON.parse(await readBoundedFile(join(root,'h3-wallet.json'),24000,true)),genesis.chainId)
  if(!wallet.selectedAccount)throw Error('Explicit merchant wallet required')
  return wallet.selectedAccount
 }finally{wallet.destroy()}
}
export async function runH3MerchantBillingTick({options,genesis,replica,link,stopped,account}:{options:CliOptions,genesis:PqH3Genesis,replica:Replica,link:Link,stopped:()=>boolean,account:string}){
 if(stopped()||!options.autoBilling||!replica.tip||!h3PaymentsEnabledAt(genesis,replica.tip.index))return false
 // Fresh quorum is mandatory even if the cached calendar shows a due charge.
 const snapshot=await freshGatewaySnapshot(replica,link,stopped)
 if(!snapshot.payments||!replica.tip||!Number.isSafeInteger(snapshot.snapshot?.lastBlock?.timestamp))throw Error('Missing certified mandate state')
 const root=resolve(homedir(),options.root??'.leofcoin/h3-lfc'),outbox=join(root,'h3-transfers')
 await privateDirectory(outbox);await ownerRoot(outbox)
 const previous=await latestPending(outbox,genesis,account,replica)
 if(previous&&!replica.hasCommitted(previous.tx.id)&&!expired(previous.tx,replica.tip.index,snapshot)){
  const tx=previous.tx
  if(tx.method!=='payment-mandate'||tx.kind!=='charge')return false
  await runH3Transfer({options:{...options,command:'mandate',positionals:['charge',tx.mandateId,String(tx.period),String(tx.amount)]},genesis,replica,link,stopped})
  return true
 }
 const time=Math.max(snapshot.snapshot!.lastBlock!.timestamp!,Date.now())
 for(const row of snapshot.payments.mandates.mandates){
  if(stopped())return false
  if(row.merchant!==account||time<row.startsAt||time>=row.expiresAt)continue
  const period=h3MandatePeriodIndex(row.startsAt,time)
  if(row.lastPeriod!==null&&row.lastPeriod>=period)continue
  const remaining=row.totalLimit-row.totalSpent,amount=remaining<row.perPeriodLimit?remaining:row.perPeriodLimit
  if(amount<=0n||await replica.balance(row.owner)<amount)continue
  await runH3Transfer({options:{...options,command:'mandate',positionals:['charge',row.id,String(period),String(amount)]},genesis,replica,link,stopped})
  return true
 }
 return false
}
