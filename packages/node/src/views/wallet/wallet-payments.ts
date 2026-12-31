import { LitElement, html, css, nothing } from 'lit'
import { customElement, property, state } from 'lit/decorators.js'
import { getSelectedNetwork } from '../../network-selection.js'
import { h3MandatePeriodBoundary, h3MandatePeriodIndex, H3_MANDATE_MAX_MONTHS, H3_MANDATE_MAX_FUTURE_MONTHS } from '@leofcoin/lib/pq-h3-payment-mandates'
import { displayIdentifier, compactIdentifier } from '../../identifier-display.js'
import * as QRCode from 'qrcode'
import QrScanner from 'qr-scanner'
import './wallet-pay.js'
import './wallet-receive.js'
import {
 paymentChain, checkedPaymentCapabilities, checkedMandates, checkedChannels, positivePaymentUnits, paymentAddress, channelPaid,
 createStorePaymentRequest, parseStorePaymentRequest, assertReceipt, MAX_REQUEST_BYTES, MAX_RECEIPT_BYTES,
 type PaymentChain, type PaymentScope, type PaymentCapabilities, type PaymentMandateRow, type PaymentChannelRow,
 type PaymentReceipt, type PaymentOperation, type ChannelPaymentRequest, type StorePaymentRequest, type PaymentReceiptVerification
} from '../../controllers/payment-ui-contract.js'

type Tab='once'|'receive'|'recurring'|'shop'
type Scanner={start():Promise<void>;stop():void;destroy():void}
const ScannerConstructor=QrScanner as unknown as new(video:HTMLVideoElement,callback:(decoded:string)=>void)=>Scanner
type Review=Readonly<{scope:PaymentScope;chain:PaymentChain;title:string;details:readonly [string,string][];note:string;operation?:PaymentOperation;payment?:ChannelPaymentRequest}>
const moment=(ms:number)=>new Date(ms).toLocaleString()
const localDate=(ms:number)=>{const d=new Date(ms);return new Date(ms-d.getTimezoneOffset()*60_000).toISOString().slice(0,16)}
const utc=(ms:number)=>new Date(ms).toISOString().replace('T',' ').slice(0,16)+' UTC'
const dateValue=(value:FormDataEntryValue|null)=>{const ms=new Date(String(value??'')).getTime();if(!Number.isSafeInteger(ms)||ms<0)throw Error('Choose a valid date and time.');return ms}
const units=(n:bigint)=>n.toLocaleString('en-US')+' LFC'
const form=(event:SubmitEvent)=>{event.preventDefault();return new FormData(event.currentTarget as HTMLFormElement)}
const issue=(error:unknown)=>error instanceof Error?error.message:String(error)
const min=(a:bigint,b:bigint)=>a<b?a:b
const download=(fileName:string,value:string|Uint8Array,type:string)=>{
 const data=typeof value==='string'?value:Uint8Array.from(value)
 const url=URL.createObjectURL(new Blob([data],{type})),a=document.createElement('a')
 a.href=url;a.download=fileName;a.click();setTimeout(()=>URL.revokeObjectURL(url),1000)
}

@customElement('wallet-payments')
export class WalletPayments extends LitElement {
 @property({attribute:false}) accessor wallet:{selectedAccount?:string}|undefined=undefined
 @state() accessor tab:Tab='once'
 @state() accessor directBusy=false
 @state() accessor capabilities:PaymentCapabilities|null=null
 @state() accessor mandates:readonly PaymentMandateRow[]=[]
 @state() accessor channels:readonly PaymentChannelRow[]=[]
 @state() accessor availability:'loading'|'inactive'|'active'|'unavailable'='loading'
 @state() accessor status=''
 @state() accessor error=''
 @state() accessor busy=false
 @state() accessor review:Review|null=null
 @state() accessor pendingHash=''
 @state() accessor receipt:PaymentReceipt|null=null
 @state() accessor verification:PaymentReceiptVerification|null=null
 @state() accessor request:StorePaymentRequest|null=null
 @state() accessor requestQr=''
 @state() accessor incomingRequest:StorePaymentRequest|null=null
 @state() accessor requestInput=''
 @state() accessor chosenChannel=''
 @state() accessor scanOpen=false
 @state() accessor verifyFile:Uint8Array|null=null
 @state() accessor restoreFile:Uint8Array|null=null
 @state() accessor restoreConfirmed=false
 #refreshGeneration=0
 #qrGeneration=0
 #timer?:ReturnType<typeof setInterval>
 #scanner?:Scanner
 #chain:PaymentChain|null=null
 #account=''
 #refreshing=false

 connectedCallback(){
  super.connectedCallback()
  void this.refresh()
  this.#timer=setInterval(()=>{if(!this.busy)void this.refresh()},5000)
 }
 disconnectedCallback(){
  super.disconnectedCallback();clearInterval(this.#timer);this.#refreshGeneration++;this.#qrGeneration++;this.#stopScanner()
  this.directBusy=false;this.review=null;this.receipt=null;this.verification=null;this.verifyFile=null;this.restoreFile=null;this.restoreConfirmed=false;this.request=null;this.requestQr='';this.incomingRequest=null;this.requestInput=''
 }
 updated(changes:Map<string,unknown>){if(changes.has('wallet'))void this.refresh()}
 get #selectedAccount(){return this.wallet?.selectedAccount??''}
 get #ready(){return this.isConnected&&getSelectedNetwork().key==='h3'&&this.capabilities?.chainId===getSelectedNetwork().chainId&&this.availability==='active'&&this.#chain?.state?.sync==='synced'&&this.#chain===(globalThis.chain as unknown)&&this.#account===this.#selectedAccount&&!this.busy}
 get #scope():PaymentScope{const cap=this.capabilities;if(!cap||!this.#account)throw Error('Wait for a verified payment scope.');return Object.freeze({chainId:cap.chainId,account:this.#account,certifiedHeight:cap.certifiedHeight})}
 #switchTab=(tab:Tab)=>{if(this.busy||this.directBusy)return;this.tab=tab;this.review=null;this.error='';this.#stopScanner()}
 #directBusyChanged=(event:CustomEvent<{busy:boolean}>)=>{this.directBusy=event.detail.busy}
 #clearTransient(){this.review=null;this.receipt=null;this.verification=null;this.request=null;this.requestQr='';this.incomingRequest=null;this.requestInput='';this.verifyFile=null;this.restoreFile=null;this.restoreConfirmed=false;this.chosenChannel='';this.#qrGeneration++;this.#stopScanner();this.pendingHash='';this.status=''}
 async refresh(){
  const network=getSelectedNetwork(),account=this.#selectedAccount,chain=paymentChain(globalThis.chain)
  if(chain!==this.#chain||account!==this.#account){this.#clearTransient();this.#chain=chain;this.#account=account;this.capabilities=null;this.mandates=[];this.channels=[];this.availability='loading';this.#refreshGeneration++;this.#refreshing=false}
  if(this.#refreshing)return
  const generation=++this.#refreshGeneration;this.#refreshing=true
  try{
   if(network.key!=='h3'){this.availability='inactive';return}
   if(!chain||!account||!network.chainId){this.availability='unavailable';return}
   paymentAddress(account)
   const cap=checkedPaymentCapabilities(await chain.paymentCapabilities(),network.chainId)
   if(generation!==this.#refreshGeneration||chain!==(globalThis.chain as unknown)||account!==this.#selectedAccount)return
   this.capabilities=cap
   if(!cap.active){this.availability='inactive';this.mandates=[];this.channels=[];this.review=null;return}
   const [mandates,channels]=await Promise.all([chain.paymentMandates(account),chain.paymentChannels(account)])
   if(generation!==this.#refreshGeneration||chain!==(globalThis.chain as unknown)||account!==this.#selectedAccount)return
   this.mandates=checkedMandates(mandates,account);this.channels=checkedChannels(channels,account);this.availability='active'
  }catch(error){if(generation===this.#refreshGeneration){this.availability='unavailable';this.capabilities=null;this.mandates=[];this.channels=[];this.error=issue(error)}}
  finally{if(generation===this.#refreshGeneration)this.#refreshing=false}
 }
 #requireReady(){if(!this.#ready||!this.#chain||!this.capabilities?.active)throw Error('Wait until your independently verified payment node is connected and synced.');return {chain:this.#chain,scope:this.#scope,cap:this.capabilities}}
 #operation(title:string,details:readonly [string,string][],note:string,operation:PaymentOperation){
  const {chain,scope}=this.#requireReady();this.review=Object.freeze({title,details,note,operation,chain,scope});this.error='';this.status=''
 }
 #payment(title:string,details:readonly [string,string][],payment:ChannelPaymentRequest){
  const {chain,scope}=this.#requireReady()
  this.review=Object.freeze({title,details,note:'This signs a cumulative off-chain claim against your funded channel. Send the binary receipt to the merchant. It is not a new on-chain transfer or settlement. An uncertain attempt must be retried with the same request ID.',payment,chain,scope})
  this.error='';this.status=''
 }
 async #confirm(){
  const reviewed=this.review;if(!reviewed||this.busy)return
  try{
   const {chain,scope,cap}=this.#requireReady()
   if(reviewed.payment&&this.incomingRequest?.requestId===reviewed.payment.requestId&&this.incomingRequest.expiresAt<=cap.certifiedTime)throw Error('The store request expired before confirmation. Request a new payment code.')
   if(chain!==reviewed.chain||scope.account!==reviewed.scope.account||scope.chainId!==reviewed.scope.chainId)throw Error('Wallet or chain changed. Review the operation again.')
   this.busy=true;this.error='';this.status=reviewed.payment?'Signing the reviewed channel payment…':'Submitting the reviewed operation…';this.pendingHash=''
   if(reviewed.payment){
    const value=assertReceipt(await chain.signChannelPayment(reviewed.payment,reviewed.scope),reviewed.scope,reviewed.payment.channelId)
    if(chain!==(globalThis.chain as unknown)||scope.account!==this.#selectedAccount||!this.isConnected)throw Error('Wallet changed; check the durable channel receipt before trying again.')
    this.receipt=value;this.review=null;this.status='Signed receipt saved by your node. Download it and send it to the merchant. No on-chain settlement has occurred.'
   }else if(reviewed.operation){
    const result=await chain.submitPaymentOperation(reviewed.operation,reviewed.scope)
    if(typeof result?.hash!=='string'||!result.hash||!result.wait||typeof result.wait.then!=='function')throw Error('No certified transaction handle was returned. Check the chain before retrying.')
    if(chain!==(globalThis.chain as unknown)||scope.account!==this.#selectedAccount||!this.isConnected){result.wait.catch(()=>{});throw Error('Wallet changed; check payment activity before trying again.')}
    this.pendingHash=result.hash;this.review=null;this.status='Submitted · waiting for certified confirmation. Do not retry automatically.'
    try{await result.wait; if(chain===(globalThis.chain as unknown)&&scope.account===this.#selectedAccount&&this.isConnected)this.status='Operation certified on the chain.'}
    catch{if(chain===(globalThis.chain as unknown)&&scope.account===this.#selectedAccount&&this.isConnected)this.status='Confirmation not observed. Check certified state and activity before retrying.'}
   }
  }catch(error){this.error=issue(error);this.status='Outcome may be uncertain. Check the latest certified state; for a signed receipt retry the same reviewed request only.'}
  finally{this.busy=false;if(this.isConnected)await this.refresh()}
 }
 #createMandate=(event:SubmitEvent)=>{
  try{
   const data=form(event),{cap}=this.#requireReady(),merchant=paymentAddress(data.get('merchant'))
   if(merchant===this.#account)throw Error('Choose another wallet as merchant.')
   const perPeriodLimit=positivePaymentUnits(data.get('monthly')),totalLimit=positivePaymentUnits(data.get('total')),startsAt=dateValue(data.get('startsAt')),expiresAt=dateValue(data.get('expiresAt'))
   if(totalLimit<perPeriodLimit)throw Error('Lifetime limit must cover at least one full monthly limit.')
   if(startsAt>h3MandatePeriodBoundary(cap.certifiedTime,H3_MANDATE_MAX_FUTURE_MONTHS)||startsAt<=cap.certifiedTime&&h3MandatePeriodIndex(startsAt,cap.certifiedTime)!==0||expiresAt<=Math.max(startsAt,cap.certifiedTime)||expiresAt>h3MandatePeriodBoundary(startsAt,H3_MANDATE_MAX_MONTHS))throw Error('Choose a current or future start and an explicit end within the allowed mandate period (up to 36 months).')
   this.#operation('Review monthly mandate',[['Merchant',merchant],['Maximum per calendar period',units(perPeriodLimit)],['Maximum lifetime amount',units(totalLimit)],['Start',utc(startsAt)],['End (exclusive)',utc(expiresAt)]],'A merchant may charge at most once per calendar period up to your signed limits. No catch-up, no automatic renewal and no automatic browser-side charge. You can revoke the mandate on-chain.',{type:'mandate',kind:'create',merchant,perPeriodLimit,totalLimit,startsAt,expiresAt})
  }catch(e){this.error=issue(e)}
 }
 #chargeMandate=(row:PaymentMandateRow,event:SubmitEvent)=>{
  try{
   const data=form(event),{cap}=this.#requireReady(),period=h3MandatePeriodIndex(row.startsAt,cap.certifiedTime),amount=positivePaymentUnits(data.get('charge'))
   if(row.merchant!==this.#account||period<0||cap.certifiedTime>=row.expiresAt||row.lastPeriod!==null&&period<=row.lastPeriod||amount>min(row.perPeriodLimit,row.totalLimit-row.totalSpent))throw Error('This mandate is not chargeable for the requested period or amount.')
   this.#operation('Review monthly charge',[['Payer',row.owner],['Period',String(period+1)],['Charge amount',units(amount)],['Remaining lifetime after charge',units(row.totalLimit-row.totalSpent-amount)]],'This is a merchant-signed native charge under an existing payer mandate, not a new approval.',{type:'mandate',kind:'charge',mandateId:row.id,period,amount})
  }catch(e){this.error=issue(e)}
 }
 #revokeMandate=(row:PaymentMandateRow)=>{
  try{if(row.owner!==this.#account)throw Error('Only the payer can revoke this mandate.');this.#operation('Review permanent revocation',[['Merchant',row.merchant],['Mandate',displayIdentifier(row.id)],['Already charged',units(row.totalSpent)]],'Revocation prevents future charges after certified confirmation. It does not reverse earlier payments.',{type:'mandate',kind:'revoke',mandateId:row.id})}catch(e){this.error=issue(e)}
 }
 #fundChannel=(event:SubmitEvent)=>{
  try{
   const data=form(event),{cap}=this.#requireReady(),payee=paymentAddress(data.get('merchant')),deposit=positivePaymentUnits(data.get('deposit')),expiresAt=dateValue(data.get('expiresAt'))
   if(payee===this.#account||expiresAt<=cap.certifiedTime)throw Error('Choose another wallet and a future expiry.')
   this.#operation('Review shop channel funding',[['Merchant',payee],['Deposit locked on-chain',units(deposit)],['Stop new payments after',utc(expiresAt)]],'You lock the deposit in native escrow. Expiry does not automatically refund funds. Close the channel, allow the dispute period, then settle to distribute the certified paid amount and refund the remainder.',{type:'channel',kind:'open',channelId:null,payee,deposit,expiresAt,proof:null})
  }catch(e){this.error=issue(e)}
 }
 #reviewChannelPayment=(row:PaymentChannelRow,amount:bigint,requestId:string)=>{
  const {cap}=this.#requireReady(),balance=channelPaid(row)
  if(row.payer!==this.#account||row.closeAt!==null||row.expiresAt<=cap.certifiedTime||amount<=0n||amount>balance.available)throw Error('Choose an active funded channel with sufficient available balance.')
  this.#payment('Review off-chain shop payment',[['Merchant',row.payee],['Payment',units(amount)],['New cumulative claim',units(balance.paid+amount)],['Remaining channel funds',units(balance.available-amount)],['Request ID',requestId]],{channelId:row.channelId,amount,requestId})
 }
 #manualPayment=(row:PaymentChannelRow,event:SubmitEvent)=>{try{const data=form(event);this.#reviewChannelPayment(row,positivePaymentUnits(data.get('amount')),crypto.randomUUID())}catch(e){this.error=issue(e)}}
 async #channelAction(row:PaymentChannelRow,kind:'close'|'challenge'|'settle'){
  try{
   const {chain,scope,cap}=this.#requireReady(),balance=channelPaid(row)
   if(row.payer!==this.#account&&row.payee!==this.#account)throw Error('You are not a party to this channel.')
   let proof:Uint8Array|null=null,claim=row.paid
   if(kind==='close'||kind==='challenge'){
    const receipt=await chain.getChannelReceipt(row.channelId)
    if(chain!==(globalThis.chain as unknown)||scope.account!==this.#selectedAccount)throw Error('Wallet changed; review again.')
    if(receipt){assertReceipt(receipt,scope,row.channelId)
     const state=receipt.state
     if(state.payer!==row.payer||state.payee!==row.payee||state.deposit!==row.deposit||state.expiresAt!==row.expiresAt||state.paid<balance.local)throw Error('Receipt does not match the funded channel or highest local claim.')
     proof=Uint8Array.from(receipt.bytes);claim=state.paid
     if(kind==='challenge'&&(state.paid<row.paid||state.paid===row.paid&&state.sequence<=row.sequence))throw Error('Receipt is not a higher claim.')
    }
    if(balance.higher&&!proof)throw Error('Your highest signed receipt is unavailable. Recover the exact receipt before closing or challenging.')
   }
   if(kind==='close'&&row.closeAt!==null)throw Error('This channel is already closing.')
   if(kind==='challenge'&&(row.closeAt===null||cap.certifiedTime>=row.closeAt||!proof||!balance.higher))throw Error('Challenge requires a higher signed receipt before the dispute deadline.')
   if(kind==='settle'&&(row.closeAt===null||cap.certifiedTime<row.closeAt))throw Error('Wait until the certified dispute deadline.')
   const note=kind==='close'?'Starts a 24-hour certified dispute window. Either party may submit a higher signed receipt before the deadline. Closing does not yet release escrow.':kind==='challenge'?'Submit your highest verified receipt to update the cumulative claim before the deadline. The deadline does not change.':'After the dispute period, distribute the certified claim to the merchant and return the remainder to the payer. Higher off-chain claims submitted too late cannot change this payout.'
   this.#operation(kind==='close'?'Review channel close':kind==='challenge'?'Review channel challenge':'Review settlement',[['Merchant',row.payee],['Payer',row.payer],['Funded deposit',units(row.deposit)],['Cumulative claim',units(kind==='settle'?row.paid:claim)],...(kind==='settle'?[['Merchant payout',units(row.paid)],['Payer refund',units(row.deposit-row.paid)]] as [string,string][]:[])],note,{type:'channel',kind,channelId:row.channelId,payee:null,deposit:null,expiresAt:null,proof})
  }catch(e){this.error=issue(e)}
 }
 async #makeRequest(event:SubmitEvent){
  try{
   const data=form(event),{cap,scope}=this.#requireReady(),value=createStorePaymentRequest({chainId:scope.chainId,merchant:scope.account,amount:positivePaymentUnits(data.get('requestAmount')),requestId:crypto.randomUUID(),expiresAt:cap.certifiedTime+10*60_000},cap.certifiedTime)
   const generation=++this.#qrGeneration;this.request=value;this.requestQr='';this.error=''
   const qr=await QRCode.toDataURL(JSON.stringify(value),{errorCorrectionLevel:'M',width:320,margin:2})
   if(generation===this.#qrGeneration&&scope.account===this.#selectedAccount)this.requestQr=qr
  }catch(e){this.error=issue(e)}
 }
 #parseIncoming=()=>{
  try{
   const {cap,scope}=this.#requireReady(),request=parseStorePaymentRequest(this.requestInput.trim(),scope.chainId,cap.certifiedTime)
   if(request.merchant===this.#account)throw Error('This is your own merchant request.')
   this.incomingRequest=request;this.chosenChannel='';this.error='';this.#stopScanner()
  }catch(e){this.error=issue(e)}
 }
 get #matchingChannels(){
  const request=this.incomingRequest,cap=this.capabilities;if(!request||!cap)return []
  return this.channels.filter(row=>row.payer===this.#account&&row.payee===request.merchant&&(!request.channelId||row.channelId===request.channelId)&&row.closeAt===null&&row.expiresAt>cap.certifiedTime&&channelPaid(row).available>=BigInt(request.amount))
 }
 #reviewIncoming=()=>{
  try{
   const {cap}=this.#requireReady(),request=this.incomingRequest;if(!request||request.expiresAt<=cap.certifiedTime)throw Error('The store request expired.')
   const candidates=this.#matchingChannels,row=candidates.find(c=>c.channelId===this.chosenChannel)??(candidates.length===1?candidates[0]:undefined)
   if(!row)throw Error('Select or fund a matching store channel first.')
   this.#reviewChannelPayment(row,BigInt(request.amount),request.requestId)
  }catch(e){this.error=issue(e)}
 }
 async #readRequest(event:Event){
  const input=event.currentTarget as HTMLInputElement,file=input.files?.[0];input.value=''
  if(!file)return
  try{if(!file.size||file.size>MAX_REQUEST_BYTES)throw Error('Choose a bounded store payment request file.');const account=this.#selectedAccount,text=await file.text();if(!this.isConnected||account!==this.#selectedAccount)return;this.requestInput=text;this.#parseIncoming()}catch(e){this.error=issue(e)}
 }
 async #readReceipt(event:Event){
  const input=event.currentTarget as HTMLInputElement,file=input.files?.[0];input.value='';this.verifyFile=null;this.verification=null
  if(!file)return
  try{if(file.size<1||file.size>MAX_RECEIPT_BYTES)throw Error('Choose the exact signed channel receipt binary file (maximum 16 KiB).');const account=this.#selectedAccount,bytes=new Uint8Array(await file.arrayBuffer());if(!this.isConnected||account!==this.#selectedAccount)return;this.verifyFile=bytes;this.error=''}catch(e){this.error=issue(e)}
 }
 async #verifyReceipt(){
  try{
   const {chain,scope}=this.#requireReady(),data=this.verifyFile;if(!data)throw Error('Select a signed receipt first.')
   this.error='';this.busy=true;this.verification=null
   const result=await chain.verifyChannelReceipt(Uint8Array.from(data),scope)
   if(scope.account!==this.#selectedAccount||chain!==(globalThis.chain as unknown)||!this.isConnected)throw Error('Wallet changed during receipt verification.')
   if(!result?.state||result.state.payee!==scope.account||result.state.chainId!==scope.chainId||typeof result.state.paid!=='bigint'||typeof result.state.deposit!=='bigint'||result.state.paid<0n||result.state.paid>result.state.deposit)throw Error('Receipt is not for this merchant and chain.')
   this.verification=result;this.verifyFile=null;this.status=result.settlementOnly?'Receipt saved as settlement evidence only. Do not treat it as a new sale.':result.accepted?'Receipt verified and stored. This is a cumulative merchant claim, not yet settled on-chain.':'Receipt already known or not a higher claim; no additional payment accepted.'
  }catch(e){this.error=issue(e)}
  finally{this.busy=false;if(this.isConnected)await this.refresh()}
 }
 async #readOwnReceipt(event:Event){
  const input=event.currentTarget as HTMLInputElement,file=input.files?.[0];input.value='';this.restoreFile=null;this.restoreConfirmed=false
  if(!file)return
  try{if(file.size<1||file.size>MAX_RECEIPT_BYTES)throw Error('Choose the exact latest signed receipt binary (maximum 16 KiB).');const account=this.#selectedAccount,bytes=new Uint8Array(await file.arrayBuffer());if(!this.isConnected||account!==this.#selectedAccount)return;this.restoreFile=bytes;this.error=''}catch(e){this.error=issue(e)}
 }
 async #restoreOwnReceipt(){
  try{
   const {chain,scope}=this.#requireReady(),data=this.restoreFile;if(!data||!this.restoreConfirmed)throw Error('Select and review your latest receipt first.')
   this.busy=true;this.error='';const value=await chain.importChannelReceipt(Uint8Array.from(data),scope)
   if(!this.isConnected||scope.account!==this.#selectedAccount||chain!==(globalThis.chain as unknown))throw Error('Wallet changed; check the restored receipt in the original wallet.')
   assertReceipt(value,scope,value.state.channelId);if(value.state.payer!==scope.account)throw Error('Receipt is not for this payer.')
   this.restoreFile=null;this.restoreConfirmed=false;this.receipt=value;this.status='Latest payer receipt restored. Verify the cumulative amount before signing another payment.'
  }catch(e){this.error=issue(e)}
  finally{this.busy=false;if(this.isConnected)await this.refresh()}
 }
 async #downloadHighest(row:PaymentChannelRow){
  try{const {chain,scope}=this.#requireReady(),value=await chain.getChannelReceipt(row.channelId);if(!this.isConnected||scope.account!==this.#selectedAccount||chain!==(globalThis.chain as unknown))throw Error('Wallet changed; select the receipt again.');if(!value)throw Error('No locally verified receipt for this channel.');assertReceipt(value,scope,row.channelId);download('leofcoin-channel-receipt.bin',value.bytes,'application/octet-stream')}catch(e){this.error=issue(e)}
 }
 #stopScanner(){this.#scanner?.stop();this.#scanner?.destroy();this.#scanner=undefined;this.scanOpen=false}
 async #scan(){
  this.#stopScanner();this.error='';this.scanOpen=true;await this.updateComplete
  const video=this.renderRoot.querySelector<HTMLVideoElement>('video');if(!video)return
  this.#scanner=new ScannerConstructor(video,(decoded:string)=>{this.requestInput=decoded;this.#stopScanner();this.#parseIncoming()})
  try{await this.#scanner.start()}catch{this.#stopScanner();this.error='Camera unavailable. Paste or upload the compact request instead.'}
 }
 #once(){return html`<wallet-pay embedded .wallet=${this.wallet} @payment-busy-change=${this.#directBusyChanged}></wallet-pay>`}
 #receive(){return html`<wallet-receive embedded .wallet=${this.wallet}></wallet-receive>`}
 #inactive(){return html`<section class="card unavailable" role="status"><span class="badge">${this.availability==='loading'?'Checking…':this.availability==='inactive'?'Not available yet':'Waiting for node'}</span><h2>${this.tab==='recurring'?'Recurring payments':'Shop payments'}</h2><p class="muted">${this.availability==='loading'?'Checking what your connected node supports…':this.availability==='inactive'?'These payment features are not activated on this testnet. You can still send and receive ordinary payments.':'Waiting for matching, independently certified payment state. Actions are unavailable.'}</p><button class="primary" @click=${()=>this.#switchTab('once')}>Make a payment</button></section>`}
 #mandate(row:PaymentMandateRow){
  const cap=this.capabilities!,period=h3MandatePeriodIndex(row.startsAt,cap.certifiedTime),remaining=row.totalLimit-row.totalSpent,chargeable=row.merchant===this.#account&&period>=0&&cap.certifiedTime<row.expiresAt&&(row.lastPeriod===null||period>row.lastPeriod)&&remaining>0n
  return html`<details class="card item"><summary><span><strong>${row.owner===this.#account?'To merchant':'From payer'} · ${compactIdentifier(row.owner===this.#account?row.merchant:row.owner,10,6)}</strong><small>${units(row.perPeriodLimit)} / period · ${units(remaining)} left</small></span><span class="badge">${period<0?'Scheduled':cap.certifiedTime>=row.expiresAt?'Expired':row.lastPeriod===period?'Charged this period':'Active'}</span></summary><dl><div><dt>Payer</dt><dd>${row.owner}</dd></div><div><dt>Merchant</dt><dd>${row.merchant}</dd></div><div><dt>Lifetime</dt><dd>${units(row.totalSpent)} / ${units(row.totalLimit)}</dd></div><div><dt>Start → end</dt><dd>${moment(row.startsAt)} → ${moment(row.expiresAt)}</dd></div><div><dt>Mandate</dt><dd>${displayIdentifier(row.id)}</dd></div></dl>${chargeable?html`<form class="inline" @submit=${(e:SubmitEvent)=>this.#chargeMandate(row,e)}><label>Charge amount<input name="charge" inputmode="numeric" value=${min(row.perPeriodLimit,remaining).toString()} required></label><button ?disabled=${!this.#ready}>Review charge</button></form>`:nothing}${row.owner===this.#account?html`<button class="secondary" ?disabled=${!this.#ready} @click=${()=>this.#revokeMandate(row)}>Revoke mandate</button>`:nothing}</details>`
 }
 #recurring(){
  const cap=this.capabilities!
  return html`<section class="card"><h2>Allow monthly payments</h2><p class="muted">Set a maximum per calendar period and for the entire mandate. The merchant must submit each charge; no automatic renewal.</p><details><summary>Create mandate</summary><form @submit=${this.#createMandate}><label>Merchant wallet<input name="merchant" placeholder="lfc:…" required></label><div class="grid"><label>Maximum per period<input name="monthly" inputmode="numeric" placeholder="0" required></label><label>Total maximum<input name="total" inputmode="numeric" placeholder="0" required></label></div><div class="grid"><label>Start (local time)<input type="datetime-local" name="startsAt" value=${localDate(cap.certifiedTime+5*60_000)} required></label><label>End (local time)<input type="datetime-local" name="expiresAt" value=${localDate(h3MandatePeriodBoundary(cap.certifiedTime,12))} required></label></div><button class="primary" ?disabled=${!this.#ready}>Review mandate</button></form></details></section><div class="section-title"><h2>Your mandates</h2><small>${this.mandates.length} certified</small></div>${this.mandates.length?this.mandates.map(row=>this.#mandate(row)):html`<section class="card muted">No active mandates for this wallet.</section>`}`
 }
 #channel(row:PaymentChannelRow){
  const b=channelPaid(row),cap=this.capabilities!,payer=row.payer===this.#account,open=row.closeAt===null,expired=cap.certifiedTime>=row.expiresAt
  return html`<details class="card item"><summary><span><strong>${payer?'To shop':'From customer'} · ${compactIdentifier(payer?row.payee:row.payer,10,6)}</strong><small>${units(b.available)} available · ${units(row.deposit)} funded</small></span><span class="badge">${open?(expired?'Expired':'Open'):cap.certifiedTime>=row.closeAt!?'Settle ready':'Dispute window'}</span></summary><div class="numbers"><div><small>Locked</small><strong>${units(row.deposit)}</strong></div><div><small>Signed / certified claim</small><strong>${units(b.paid)}</strong></div><div><small>Available</small><strong>${units(b.available)}</strong></div></div><dl><div><dt>Certified claim</dt><dd>${units(row.paid)}</dd></div><div><dt>Highest local receipt</dt><dd>${units(b.local)}</dd></div><div><dt>Merchant</dt><dd>${row.payee}</dd></div><div><dt>Payer</dt><dd>${row.payer}</dd></div><div><dt>Expiry</dt><dd>${moment(row.expiresAt)}</dd></div>${row.closeAt!==null?html`<div><dt>Dispute deadline</dt><dd>${moment(row.closeAt)}</dd></div>`:nothing}<div><dt>Channel</dt><dd>${displayIdentifier(row.channelId)}</dd></div></dl>${payer&&open&&!expired&&b.available>0n?html`<form class="inline" @submit=${(e:SubmitEvent)=>this.#manualPayment(row,e)}><label>Shop payment (LFC)<input name="amount" inputmode="numeric" placeholder="0" required></label><button ?disabled=${!this.#ready}>Review payment</button></form>`:nothing}<div class="actions">${b.local>0n||row.signedSequence?html`<button ?disabled=${!this.#ready} @click=${()=>void this.#downloadHighest(row)}>Download latest receipt</button>`:nothing}${open?html`<button ?disabled=${!this.#ready} @click=${()=>void this.#channelAction(row,'close')}>Close channel</button>`:cap.certifiedTime<row.closeAt!?html`<button ?disabled=${!this.#ready||!b.higher} @click=${()=>void this.#channelAction(row,'challenge')}>Challenge with higher receipt</button>`:html`<button ?disabled=${!this.#ready} @click=${()=>void this.#channelAction(row,'settle')}>Review settlement</button>`}</div>${!open&&cap.certifiedTime<row.closeAt!&&!b.higher?html`<small>Upload a newer valid receipt before the challenge deadline if one exists.</small>`:nothing}</details>`
 }
 #shop(){
  const cap=this.capabilities!,request=this.incomingRequest,candidates=this.#matchingChannels
  return html`<section class="card"><h2>Pay a shop</h2><p class="muted">Scan or paste a compact store request, or upload its file. Review before signing. The signed receipt is a separate binary file, not a single QR.</p><label>Store payment request<textarea rows="2" .value=${this.requestInput} @input=${(event:Event)=>{this.requestInput=(event.target as HTMLTextAreaElement).value;this.incomingRequest=null}} placeholder="Paste store request"></textarea></label><div class="actions"><button ?disabled=${!this.#ready} @click=${this.#parseIncoming}>Read request</button><button ?disabled=${!this.#ready} @click=${()=>void this.#scan()}>Scan QR</button><label class="file">Upload request<input type="file" accept=".json,application/json,text/plain" ?disabled=${!this.#ready} @change=${this.#readRequest}></label></div>${this.scanOpen?html`<video></video><button @click=${this.#stopScanner}>Stop scanner</button>`:nothing}${request?html`<div class="note"><strong>${units(BigInt(request.amount))}</strong><small>Merchant: ${request.merchant}</small><small>Request expires ${moment(request.expiresAt)}</small>${candidates.length?html`<label>Funded channel<select .value=${this.chosenChannel||(candidates.length===1?candidates[0].channelId:'')} @change=${(e:Event)=>this.chosenChannel=(e.target as HTMLSelectElement).value}>${candidates.length>1?html`<option value="">Choose a funded channel</option>`:nothing}${candidates.map(c=>html`<option value=${c.channelId}>${compactIdentifier(c.channelId,8,6)} · ${units(channelPaid(c).available)} available</option>`)}</select></label><button class="primary" ?disabled=${!this.#ready} @click=${this.#reviewIncoming}>Review shop payment</button>`:html`<p>No active funded channel matches this request. Fund a channel to this merchant first.</p>`}</div>`:nothing}</section>
  <section class="card"><h2>Fund a shop channel</h2><p class="muted">Lock LFC for a particular merchant. The balance stays in escrow until settlement.</p><details><summary>Open a funded channel</summary><form @submit=${this.#fundChannel}><label>Merchant wallet<input name="merchant" placeholder="lfc:…" .value=${request?.merchant??''} required></label><div class="grid"><label>Deposit (LFC)<input name="deposit" inputmode="numeric" placeholder="0" required></label><label>Expiry (local time)<input name="expiresAt" type="datetime-local" value=${localDate(cap.certifiedTime+30*24*60*60*1000)} required></label></div><button class="primary" ?disabled=${!this.#ready}>Review funding</button></form></details></section>
  ${this.channels.some(row=>row.payer===this.#account)?html`<section class="card"><details><summary>Import own latest receipt</summary><p class="muted">Restore the latest cumulative receipt from your other device before signing again. An older or missing receipt cannot safely establish your total paid; export the latest proof from the original device. This imports evidence only and moves no funds.</p><label class="file">Own latest receipt<input type="file" accept=".bin,application/octet-stream" data-own-receipt ?disabled=${!this.#ready} @change=${this.#readOwnReceipt}></label><label><input type="checkbox" .checked=${this.restoreConfirmed} ?disabled=${!this.restoreFile||!this.#ready} @change=${(e:Event)=>this.restoreConfirmed=(e.target as HTMLInputElement).checked}> I have reviewed that this is my latest cumulative receipt.</label><button ?disabled=${!this.#ready||!this.restoreFile||!this.restoreConfirmed} @click=${()=>void this.#restoreOwnReceipt()}>Import reviewed receipt</button></details></section>`:nothing}
  <section class="card"><h2>Receive shop payments</h2><details><summary>Create payment request QR</summary><form @submit=${(e:SubmitEvent)=>void this.#makeRequest(e)}><label>Request amount (LFC)<input name="requestAmount" inputmode="numeric" placeholder="0" required></label><button ?disabled=${!this.#ready}>Create compact request</button></form>${this.request?html`<div class="note"><small>Unsigned request · expires ${moment(this.request.expiresAt)}</small>${this.requestQr?html`<img class="qr" src=${this.requestQr} alt="Store payment request QR code">`:nothing}<div class="actions"><button @click=${()=>void navigator.clipboard.writeText(JSON.stringify(this.request)).catch(e=>{this.error=issue(e)})}>Copy request</button><button @click=${()=>download('leofcoin-shop-request.json',JSON.stringify(this.request),'application/json')}>Download request</button></div></div>`:nothing}</details><details><summary>Verify a customer receipt</summary><small>Upload the customer's exact signed binary receipt. Verification does not move funds or create a settlement. Independently verify funding, merchant and expiry before handing over goods. Keep the highest verified receipt and monitor the 24-hour dispute window; no watchtower is included and a network halt may prevent timely challenges.</small><label class="file">Signed receipt file<input type="file" accept=".bin,application/octet-stream" ?disabled=${!this.#ready} @change=${this.#readReceipt}></label><button ?disabled=${!this.#ready||!this.verifyFile} @click=${()=>void this.#verifyReceipt()}>Verify receipt</button>${this.verification?html`<div class="note"><strong>${this.verification.settlementOnly?'Settlement evidence only — not a sale':this.verification.accepted?'Higher receipt accepted':'No higher receipt'}</strong><small>Cumulative claim: ${units(this.verification.state.paid)}</small>${!this.verification.settlementOnly&&this.verification.delta!==undefined?html`<small>New accepted increase: ${units(this.verification.delta)}</small>`:nothing}<small>Compare the accepted increase to the invoice. The receipt is cumulative and does not sign the unsigned request ID. Not settled on-chain.</small></div>`:nothing}</details></section>
  <div class="section-title"><h2>Your channels</h2><small>${this.channels.length} certified</small></div>${this.channels.length?this.channels.map(row=>this.#channel(row)):html`<section class="card muted">No funded channels for this wallet.</section>`}`
 }
 #reviewTemplate(){
  const r=this.review;if(!r)return nothing
  return html`<section class="card review" role="dialog" aria-label="Review payment operation"><h2>${r.title}</h2><dl>${r.details.map(([label,value])=>html`<div><dt>${label}</dt><dd>${value}</dd></div>`)}</dl><p class="note">${r.note}</p><div class="actions"><button ?disabled=${this.busy} @click=${()=>this.review=null}>Cancel</button><button class="primary" ?disabled=${!this.#ready} @click=${()=>void this.#confirm()}>${this.busy?'Processing…':r.payment?'Sign reviewed receipt':'Confirm reviewed operation'}</button></div></section>`
 }
 static styles=css`
 :host{display:block;width:100%;height:100%;min-width:0;overflow:auto;box-sizing:border-box;padding:16px 14px 28px;color:var(--md-sys-color-on-surface,#eee)}
 *{box-sizing:border-box}main{width:100%;max-width:760px;margin:0 auto;align-self:flex-start;display:grid;align-content:start;gap:10px;min-width:0}h1,h2,p{margin:0}h1{font-size:clamp(23px,4vw,32px);letter-spacing:-.03em}h2{font-size:16px}small,.muted{color:var(--md-sys-color-on-surface-variant,#bbc);font-size:12px;line-height:1.55;overflow-wrap:anywhere}header,.section-title{display:flex;justify-content:space-between;align-items:center;gap:10px}
 nav{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:6px;padding:4px;border:1px solid var(--lfc-glass-border,#51474e);border-radius:14px;background:var(--lfc-glass-surface,#242126)}
 nav button{border:0;border-radius:10px;background:transparent;padding:8px 6px;display:flex;align-items:center;justify-content:center;gap:9px;font-size:15px}nav button[aria-pressed=true]{background:var(--md-sys-color-primary,#b5b9ff);color:var(--md-sys-color-on-primary,#262759)}nav svg,.advanced svg{width:19px;height:19px;fill:none;stroke:currentColor;stroke-width:1.75;stroke-linecap:round;stroke-linejoin:round;flex:none}
 .network-badge{background:var(--md-sys-color-secondary-container,#333);padding:5px 10px;border-radius:999px;font-size:12px;color:var(--md-sys-color-on-secondary-container,#ece);white-space:nowrap}.advanced{display:flex;align-items:center;gap:8px;flex-wrap:wrap;padding:6px 0 0}.advanced>small{margin-right:auto}.advanced button{display:inline-flex;align-items:center;justify-content:center;gap:6px;background:transparent;border-radius:10px;font-size:12px;min-height:44px}.advanced button[aria-pressed=true]{color:var(--md-sys-color-primary,#b5b9ff);border-color:var(--md-sys-color-primary,#b5b9ff)}.advanced button:disabled{opacity:.55}.unavailable{justify-items:start}.unavailable .primary{min-width:150px}.unavailable .badge{justify-self:start}.feature-status{font-size:11px;color:var(--md-sys-color-on-surface-variant,#bbc)}wallet-pay,wallet-receive{display:block;width:100%;min-width:0;height:auto}
 .card{min-width:0;border:1px solid var(--lfc-glass-border,#51474e);border-radius:16px;padding:14px;background:var(--md-sys-color-surface-container,#242126);display:grid;gap:10px}.cards{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:10px}.cards a:last-child{grid-column:1/-1}
 a{color:var(--md-sys-color-primary,#b5b9ff);text-decoration:none}.link{color:inherit;min-height:84px;align-content:center}.link strong{font-size:15px}.link:hover{border-color:var(--md-sys-color-primary,#b5b9ff)}
 button,input,select,textarea,.file{min-height:44px;border:1px solid var(--lfc-glass-border,#51474e);border-radius:9px;padding:9px 10px;color:inherit;background:var(--md-sys-color-surface,#19181d);font:inherit;font-size:13px;width:100%;min-width:0}
 button{width:auto;cursor:pointer;font-weight:600;white-space:normal}.primary{background:var(--md-sys-color-primary,#b5b9ff);color:var(--md-sys-color-on-primary,#262759);border-color:transparent}.secondary{background:transparent}button:disabled{opacity:.5;cursor:default}:focus-visible{outline:2px solid var(--md-sys-color-primary,#b5b9ff);outline-offset:2px}
 form, label, details[open]{display:grid;gap:8px;min-width:0}form{margin-top:5px}label{font-size:12px}summary{cursor:pointer;min-height:44px;font-weight:600;display:flex;align-items:center;justify-content:space-between;gap:8px;min-width:0}summary::after{content:'▾';color:var(--md-sys-color-on-surface-variant,#bbc);font-size:12px;flex-shrink:0}details[open]>summary::after{content:'▴'}summary small{display:block;font-weight:400}summary span{min-width:0;overflow-wrap:anywhere}
 .item[open] summary{border-bottom:1px solid var(--lfc-glass-border,#51474e);padding-bottom:8px}.item:not([open]){display:block}.grid,.numbers{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:8px}.numbers{grid-template-columns:repeat(3,minmax(0,1fr))}.numbers>div{background:var(--md-sys-color-surface,#19181d);border-radius:8px;padding:8px;display:grid;gap:3px;overflow-wrap:anywhere;min-width:0}.numbers strong{font-size:13px}
 dl{margin:0;display:grid;gap:5px;min-width:0}dl>div{display:grid;grid-template-columns:minmax(90px,1fr) minmax(0,2fr);gap:8px;font-size:12px;padding:5px 0;border-bottom:1px solid var(--lfc-glass-border,#51474e)}dt{color:var(--md-sys-color-on-surface-variant,#bbc)}dd{margin:0;overflow-wrap:anywhere;text-align:right}.actions,.inline{display:flex;flex-wrap:wrap;gap:8px;align-items:end}.actions>*{flex:1;min-width:0}.inline label{flex:1}.file{cursor:pointer;display:flex;align-items:center;justify-content:center;text-align:center}.file input{position:absolute;width:1px;height:1px;opacity:0}.file:focus-within{outline:2px solid var(--md-sys-color-primary,#b5b9ff)}
 .badge{border-radius:8px;background:var(--md-sys-color-secondary-container,#333);padding:4px 7px;font-size:11px;white-space:nowrap;flex-shrink:0}.note{display:grid;gap:6px;padding:10px;border-radius:10px;background:var(--md-sys-color-surface-container-high,#333);font-size:12px;line-height:1.5;overflow-wrap:anywhere}.error{color:var(--md-sys-color-error,#ffb4ab);font-size:13px;overflow-wrap:anywhere}.review{border-color:var(--md-sys-color-primary,#b5b9ff)}.qr{width:min(100%,240px);height:auto;justify-self:center;image-rendering:pixelated;background:white;border-radius:8px}video{width:100%;max-height:250px;background:#000}.receipt{border-color:var(--md-sys-color-primary,#b5b9ff)}
 @media(max-width:460px){:host{padding:10px 10px 18px}main{gap:10px}.card{padding:12px}.grid{grid-template-columns:1fr}.numbers strong{font-size:11px}.actions>*{min-width:90px}nav button{font-size:14px}.advanced{padding:3px 0;gap:6px}.advanced>small{flex:1;margin:0;font-size:11px;line-height:1.2;min-width:50px}.advanced button{flex:none;min-width:0;padding:7px 9px}.feature-status{display:block;font-size:10px;margin-top:3px}}
 `
 render(){const network=getSelectedNetwork(),advanced=this.tab==='recurring'||this.tab==='shop',off=this.busy||this.directBusy;return html`<main><header><h1>Payments</h1><span class="network-badge">${network.key==='h3'?'Testnet':network.label}</span></header>
 <nav aria-label="Payment actions"><button type="button" data-tab="once" aria-pressed=${String(this.tab==='once')} ?disabled=${off} @click=${()=>this.#switchTab('once')}><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M5 19 19 5M8 5h11v11"/></svg>Pay</button><button type="button" data-tab="receive" aria-pressed=${String(this.tab==='receive')} ?disabled=${off} @click=${()=>this.#switchTab('receive')}><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M19 5 5 19M5 8v11h11"/></svg>Receive</button></nav>
 ${this.status&&advanced?html`<p class="note" role="status">${this.status}${this.pendingHash?html`<span>Transaction: ${displayIdentifier(this.pendingHash)}</span>`:nothing}</p>`:nothing}${this.error&&advanced?html`<p class="error" role="alert">${this.error}</p>`:nothing}
 ${this.review?this.#reviewTemplate():this.tab==='once'?this.#once():this.tab==='receive'?this.#receive():this.availability!=='active'?this.#inactive():html`${!this.#ready?html`<p class="note">Certified state is visible. Actions require a connected and synced node.</p>`:nothing}${this.tab==='recurring'?this.#recurring():this.#shop()}`}
 ${this.receipt&&advanced?html`<section class="card receipt"><h2>Signed channel receipt</h2><p class="muted">Cumulative claim: ${units(this.receipt.state.paid)} · sequence ${this.receipt.state.sequence.toString()}. Not settled on-chain.</p><button class="primary" @click=${()=>download('leofcoin-channel-receipt.bin',this.receipt!.bytes,'application/octet-stream')}>Download signed receipt</button></section>`:nothing}
 <div class="advanced" role="group" aria-label="More payment options"><small>More payment options${this.availability==='inactive'?html` <span class="feature-status">· Not available yet</span>`:nothing}</small><button type="button" data-tab="recurring" ?disabled=${off} aria-pressed=${String(this.tab==='recurring')} @click=${()=>this.#switchTab('recurring')}><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M20 5v5h-5M4 19v-5h5M5 9a7 7 0 0 1 12-4l3 5M19 15A7 7 0 0 1 7 19l-3-5"/></svg>Recurring</button><button type="button" data-tab="shop" ?disabled=${off} aria-pressed=${String(this.tab==='shop')} @click=${()=>this.#switchTab('shop')}><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 9 6 4h12l2 5M4 9v3a2 2 0 0 0 4 0 2 2 0 0 0 4 0 2 2 0 0 0 4 0 2 2 0 0 0 4 0V9M6 14v6h12v-6M10 20v-4h4v4"/></svg>Shop</button>${advanced?html`<button ?disabled=${this.busy} @click=${()=>void this.refresh()}>Refresh</button>`:nothing}</div>
 </main>`}
}
