import { displayIdentifier } from '../../identifier-display.js'
import { LitElement, html, css } from 'lit'
import { property, customElement, state } from 'lit/decorators.js'
import { parseWalletUnits as parseUnits, formatWalletUnits as formatUnits } from '../../controllers/transfer.js'
import { createTransferPreview, prepareTransfer, submitTransfer, errorMessage, networkStatus } from '../../controllers/transfer.js'
import { listContacts } from '../../controllers/address-book.js'
import { saveActivity } from '../../controllers/activity.js'
import { getSelectedNetwork } from '../../network-selection.js'
import QrScanner from 'qr-scanner'
import '../../elements/payment-recipient.js'

type Scanner={start():Promise<void>;stop():void;destroy():void}
type ScanRegion={x:number;y:number;width:number;height:number;downScaledWidth:number;downScaledHeight:number}
const ScannerConstructor=QrScanner as unknown as new(video:HTMLVideoElement,callback:(decoded:{data:string})=>void,options:{returnDetailedScanResult:true;preferredCamera:'environment';maxScansPerSecond:number;calculateScanRegion:(video:HTMLVideoElement)=>ScanRegion})=>Scanner
type TransferQuote={from:string;to:string;amount:string;fee:string;total:string;balance:string;affordable:boolean}
type TransferPreview={state:'idle'|'loading'|'ready'|'error';quote?:TransferQuote;error?:string}
const displayBalance=(value:string)=>/^\d+$/.test(value)?BigInt(value).toLocaleString('en-US'):value

@customElement('wallet-pay')
export class WalletPay extends LitElement {
  static get expectedNetwork() { return getSelectedNetwork().network }
  @property({ type: Object }) accessor wallet: any
  @property({type:Boolean,reflect:true}) accessor embedded=false
  @state() accessor balance='—'
  @state() accessor connection=networkStatus(undefined,undefined)
  @state() accessor contacts:{name:string;address:string}[]=[]
  @state() accessor contactSearch=''
  @state() accessor contactError=''
  #balanceGeneration=0
  #scannerGeneration=0
  @property() accessor amount = ''
  @property() accessor to = ''
  @property() accessor description = ''
  @property() accessor protocol = ''
  @property() accessor requestInput = ''
  @property({ type: Boolean }) accessor submitting = false
  @property() accessor validationError = ''
  @property({ type: Boolean }) accessor scannerOpen = false
  @property() accessor paymentState: 'entry' | 'review' | 'submitted' | 'confirmed' | 'failed' = 'entry'
  @property() accessor txHash = ''
  @property() accessor requestedNetwork = ''
  @property() accessor requestedChainId = ''
  @state() accessor preview: TransferPreview = { state: 'idle' }
  #scanner?: Scanner
  #timer?: ReturnType<typeof setInterval>
  #preview = createTransferPreview((value:TransferPreview) => { this.preview = value })

  get #chainMismatch() { return Boolean(this.requestedChainId && this.requestedChainId!==getSelectedNetwork().chainId) }
  get #networkMismatch() { return this.#chainMismatch||Boolean(this.requestedNetwork && this.requestedNetwork !== WalletPay.expectedNetwork) }
  get #busy() { return this.submitting || this.paymentState === 'submitted' }
  get #canPay() {
    const quote = this.preview.quote
    if (this.#busy || this.#networkMismatch || !networkStatus(globalThis.chain,globalThis.peernet).ready || this.preview.state !== 'ready' || !quote?.affordable) return false
    try { return quote.from === this.wallet?.selectedAccount && quote.to === this.to && parseUnits(quote.amount) === parseUnits(this.amount) }
    catch { return false }
  }
  #short(value = '') { return value.length > 22 ? `${value.slice(0, 12)}…${value.slice(-8)}` : value || 'Not selected' }
  #options() { return { chain: globalThis.chain, peernet: globalThis.peernet, identity: globalThis.identityController,
    from: this.wallet?.selectedAccount, to: this.to, amount: this.amount } }

  connectedCallback() {
    super.connectedCallback()
    void this.#refreshBalance()
    this.#timer = setInterval(() => {
      void this.#refreshBalance()
      if (this.paymentState === 'review' && !this.#busy && this.preview.state !== 'loading') void this.#updatePreview()
    }, 5000)
  }
  disconnectedCallback() {
    super.disconnectedCallback()
    clearInterval(this.#timer)
    this.#balanceGeneration++
    this.shadowRoot?.querySelector('dialog')?.close()
    this.#preview.cancel()
    this.#stopScanner()
  }
  updated(changed:Map<string,unknown>) {
    if(changed.has('wallet')){this.balance='—';void this.#refreshBalance()}
    if(changed.has('paymentState')||changed.has('submitting'))this.dispatchEvent(new CustomEvent('payment-busy-change',{detail:{busy:this.#busy},bubbles:true,composed:true}))
    if (['amount', 'to', 'wallet', 'requestedNetwork','requestedChainId'].some(key => changed.has(key))) void this.#updatePreview()
  }
  async #refreshBalance(){
    const generation=++this.#balanceGeneration,chain=globalThis.chain,account=this.wallet?.selectedAccount,network=getSelectedNetwork().network
    this.connection=networkStatus(chain,globalThis.peernet)
    if(!this.connection.ready||!account||!chain){this.balance='—';return}
    try{
      const balanceSource=chain as unknown as {balanceOf(address:string):Promise<bigint|string|number|undefined|null>}
      const value=await balanceSource.balanceOf(account)
      if(generation!==this.#balanceGeneration||!this.isConnected||chain!==globalThis.chain||account!==this.wallet?.selectedAccount||network!==getSelectedNetwork().network)return
      this.connection=networkStatus(chain,globalThis.peernet)
      this.balance=this.connection.ready&&value!==undefined&&value!==null?formatUnits(BigInt(value),network):'—'
    }catch{if(generation===this.#balanceGeneration)this.balance='—'}
  }
  #openContacts=()=>{
    this.contactSearch='';this.contactError=''
    try{this.contacts=listContacts()}catch(error){this.contacts=[];this.contactError=errorMessage(error)}
    this.shadowRoot?.querySelector<HTMLDialogElement>('dialog')?.showModal()
  }
  #chooseContact=(address:string)=>{this.requestInput=address;this.validationError='';this.shadowRoot?.querySelector<HTMLDialogElement>('dialog')?.close();void this.updateComplete.then(()=>this.shadowRoot?.querySelector<HTMLTextAreaElement>('textarea')?.focus())}
  async #updatePreview() {
    this.#preview.cancel()
    if (this.#networkMismatch || !this.to || !this.amount || this.paymentState !== 'review' || this.#busy) {
      this.preview = { state: 'idle' }
      return
    }
    await this.#preview.update(this.#options())
  }
  #reset = () => {
    if (this.#busy) return
    this.#preview.cancel()
    this.requestInput = ''; this.to = ''; this.amount = ''; this.description = ''; this.protocol = ''
    this.requestedNetwork = ''; this.requestedChainId=''; this.validationError = ''; this.paymentState = 'entry'; this.txHash = ''
    this.preview = { state: 'idle' }; this.#stopScanner()
  }
  #cancel = () => {
    if (this.#busy) return
    if(this.embedded){this.#preview.cancel();this.preview={state:'idle'};this.paymentState='entry';this.validationError='';this.#stopScanner();return}
    this.#reset()
    location.hash = getSelectedNetwork().key==='h3'?'#!/wallet/payments':'#!/wallet/send'
  }
  #applyRequest(payload: { to: string; amount?: string; description?: string; protocol?: string; network?: string; chainId?:string }) {
    if (this.#busy) return
    if(payload.protocol&&!['manual','url','json'].includes(payload.protocol)){
      this.#reset();this.validationError='Unsupported payment protocol. Store payment requests belong in Payments → Shop.';return
    }
    this.#stopScanner();this.#preview.cancel(); this.preview = { state: 'idle' }
    this.to = payload.to; this.amount = payload.amount || ''; this.description = payload.description || ''
    this.protocol = payload.protocol || 'manual'; this.requestedNetwork = payload.network || '';this.requestedChainId=payload.chainId||''
    this.validationError = ''; this.txHash = ''; this.paymentState = 'review'
    void this.#updatePreview()
  }
  applyRouteParameters(params: Record<string, string>) {
    if (!params.to) { this.#reset(); return }
    this.#applyRequest({ to: params.to, amount: params.amount, description: params.description,
      protocol: params.protocol || 'url', network: params.network || params.networkName, chainId:params.chainId })
  }
  #parseInput(input: string) {
    if(input.length>16384)throw Error('Payment input is too long.')
    if (input.startsWith('{')) {
      const parsed = JSON.parse(input)
      if(!parsed||typeof parsed!=='object'||Array.isArray(parsed)||parsed.type!==undefined||(parsed.action!==undefined&&parsed.action!=='pay'))throw new Error('Unsupported request type. Store payment requests belong in Payments → Shop.')
      const to = parsed.to || parsed.from
      if (typeof to !== 'string' || !to) throw new Error('Missing recipient address.')
      for (const key of ['amount', 'description', 'network', 'networkName', 'protocol','chainId'])
        if (parsed[key] !== undefined && typeof parsed[key] !== 'string') throw new Error(`Invalid ${key} in request.`)
      return { to, amount: parsed.amount, description: parsed.description, protocol: parsed.protocol || 'json', network: parsed.network || parsed.networkName,chainId:parsed.chainId }
    }
    const marker = '#!/wallet/pay?'
    const index = input.indexOf(marker)
    if (index !== -1) {
      const params = new URLSearchParams(input.slice(index + marker.length))
      const to = params.get('to')
      if (!to) throw new Error('Missing recipient address.')
      return { to, amount: params.get('amount') || '', description: params.get('description') || '',
        protocol: params.get('protocol') || 'url', network: params.get('network') || params.get('networkName') || '',chainId:params.get('chainId')||'' }
    }
    return { to: input, amount: this.amount, protocol: 'manual' }
  }
  #parseRequest = () => {
    try {
      if (!this.requestInput.trim()) throw new Error('Enter a recipient or payment link first.')
      this.#applyRequest(this.#parseInput(this.requestInput.trim()))
    } catch (error) { this.validationError = errorMessage(error) }
  }
  #stopScanner = () => { this.#scannerGeneration++;this.#scanner?.stop(); this.#scanner?.destroy(); this.#scanner = undefined; this.scannerOpen = false }
  #startScanner = async () => {
    this.validationError = ''; this.#stopScanner();if(!globalThis.isSecureContext||window.top!==window||!navigator.mediaDevices?.getUserMedia){this.validationError='Camera unavailable. Paste an address or payment link instead.';return}this.scannerOpen = true
    const generation=++this.#scannerGeneration
    await this.updateComplete
    const video = this.shadowRoot?.querySelector('video')
    if (!video||!this.isConnected||generation!==this.#scannerGeneration) return
    const scanner=new ScannerConstructor(video, decoded => {
      if(!this.isConnected||generation!==this.#scannerGeneration)return
      this.requestInput = decoded.data; this.#stopScanner(); this.#parseRequest()
    },{returnDetailedScanResult:true,preferredCamera:'environment',maxScansPerSecond:3,calculateScanRegion:video=>{const width=video.videoWidth,height=video.videoHeight,scale=Math.min(1,1800/Math.max(1,width,height));return{x:0,y:0,width,height,downScaledWidth:Math.max(1,Math.round(width*scale)),downScaledHeight:Math.max(1,Math.round(height*scale))}}});this.#scanner=scanner
    try { await scanner.start();if(!this.isConnected||generation!==this.#scannerGeneration){scanner.stop();scanner.destroy()} }
    catch { if(generation===this.#scannerGeneration){this.validationError = 'Camera access failed. Paste the address or payment link instead.'; this.#stopScanner()} }
  }
  #accept = async () => {
    if (!this.#canPay) return
    const options = this.#options(), reviewed = this.preview.quote, network = WalletPay.expectedNetwork, chainId=getSelectedNetwork().chainId, requestedChainId=this.requestedChainId
    if(!reviewed)return
    this.submitting = true; this.validationError = ''; this.#preview.cancel()
    try {
      const prepared = await prepareTransfer(options)
      if (!this.isConnected || globalThis.chain !== options.chain || this.wallet?.selectedAccount !== options.from || this.to !== options.to || this.amount !== options.amount || WalletPay.expectedNetwork !== network || getSelectedNetwork().chainId!==chainId || this.requestedChainId!==requestedChainId)
        throw new Error('Payment details changed. Review them again before sending.')
      if (!networkStatus(globalThis.chain, globalThis.peernet).ready) throw new Error('Connection lost. Wait for sync before sending.')
      if (parseUnits(prepared.total) > parseUnits(reviewed.total)) throw new Error('The fee increased. Review the payment again before sending.')
      await submitTransfer(options.chain, prepared, (event:{phase:string;hash?:string}) => {
        this.txHash = event.hash || this.txHash
        this.paymentState = event.phase === 'pending' ? 'submitted' : event.phase === 'confirmed' ? 'confirmed' : 'review'
        if (event.hash) saveActivity({ ...prepared, signed: undefined, hash: event.hash, phase: event.phase, timestamp: Date.now() })
      })
    } catch (error) { this.validationError = errorMessage(error); this.paymentState = 'failed' }
    finally { this.submitting = false }
  }

  static styles = css`
    :host { display:block; width:100%; height:100%; min-width:0; box-sizing:border-box; overflow:auto;
      padding:clamp(14px,2vw,24px) 16px; color:var(--md-sys-color-on-surface,#f0edf0); }
    * { box-sizing:border-box; } main { width:100%;max-width:640px;margin:0 auto;align-self:flex-start;display:grid;align-content:start;gap:12px;min-width:0; }
    :host([embedded]){height:auto;overflow:visible;padding:0}:host([embedded]) main{max-width:760px}
    .balance-summary{display:flex;align-items:center;justify-content:space-between;gap:10px;padding:9px 14px;border:1px solid var(--lfc-glass-border,#3c3942);border-radius:14px;background:var(--lfc-glass-surface,#242126)}
    .balance-summary>div{display:grid;gap:2px;min-width:0}.balance-summary small{color:var(--md-sys-color-on-surface-variant,#bbc);font-size:12px}.balance-summary strong{font-size:clamp(19px,4vw,24px);font-variant-numeric:tabular-nums;letter-spacing:-.025em;overflow-wrap:anywhere}.balance-summary .connection{font-size:12px;display:flex;align-items:center;gap:6px;max-width:45%;text-align:right;color:var(--md-sys-color-on-surface-variant,#bbc)}.connection i{display:block;width:8px;height:8px;border-radius:50%;background:var(--md-sys-color-outline,#c2b9c9);flex:none}.connection.ready i{background:#75d7a5}.entry-actions{display:flex;gap:8px;flex-wrap:wrap}.entry-actions button{flex:1;display:flex;align-items:center;justify-content:center;gap:7px}.entry-actions svg{width:18px;height:18px;fill:none;stroke:currentColor;stroke-width:1.75;stroke-linecap:round;stroke-linejoin:round}.entry-card form{display:grid;gap:9px}.entry-card textarea{min-height:54px;resize:vertical}.entry-card footer{padding:0;border-top:0}:host([embedded]) .review-card{gap:9px}:host([embedded]) .review-heading{font-size:17px;margin:0}:host([embedded]) .review-card .amount{padding:0 0 6px}:host([embedded]) .review-card .amount input{font-size:28px;line-height:1.2}:host([embedded]) .review-card dl{gap:6px}:host([embedded]) .review-card .total{padding-top:8px}:host([embedded]) .review-card footer{position:static;padding:8px 0 0;z-index:auto}:host([embedded]) .review-card .muted{font-size:12px;line-height:1.35}.entry-card .amount{padding:0 0 6px}.entry-card .amount input{font-size:26px;line-height:1.2}.entry-card .amount input:focus-visible{outline-offset:3px}.entry-card h2{margin:0;font-size:17px}.entry-card footer button.primary{flex:1}.contact-dialog{width:min(440px,calc(100vw - 24px));max-height:85dvh;overflow:auto;background:var(--md-sys-color-surface-container,#222127);color:inherit;border:1px solid var(--lfc-glass-border,#3c3942);border-radius:16px;padding:16px}.contact-dialog::backdrop{background:#0009}.contact-dialog h2{margin:0;font-size:20px}.contact-dialog header{display:flex;justify-content:space-between;align-items:center}.contact-list{display:grid;gap:6px;margin:10px 0}.contact-list button{text-align:left;display:grid;gap:5px;overflow-wrap:anywhere}.contact-list span{font-size:11px;color:var(--md-sys-color-on-surface-variant,#bbc)}.contact-dialog a,.activity-link{color:var(--md-sys-color-primary,#c1c1ff);text-decoration:none;font-size:13px}.contact-dialog a{display:inline-flex;align-items:center;min-height:44px}
    h1,p { margin:0; } h1 { font-size:clamp(26px,4vw,34px); letter-spacing:-.04em; font-weight:650; }
    .eyebrow { font-size:11px; letter-spacing:.12em; text-transform:uppercase; color:var(--md-sys-color-primary,#b5b9ff); font-weight:700; }
    header { display:grid; gap:9px; } .muted { color:var(--md-sys-color-on-surface-variant,#b8b4be); font-size:13px; line-height:1.6; }
    .card { border:1px solid var(--lfc-glass-border,#3c3942); background:var(--md-sys-color-surface-container,#222127); border-radius:16px; padding:16px; display:grid; gap:14px; }
    .recipient { display:grid; grid-template-columns:42px 1fr; align-items:start; gap:12px; }
    .avatar { width:42px; height:42px; display:grid; place-items:center; border-radius:14px; background:var(--md-sys-color-primary-container,#34365b); color:var(--md-sys-color-on-primary-container,#e2e1ff); font-size:20px; }
    .recipient strong { font-size:14px; display:block; margin:3px 0 7px; } .address { font:12px/1.6 ui-monospace,monospace; overflow-wrap:anywhere; user-select:all; color:var(--md-sys-color-on-surface-variant,#c0bbc6); }
    label { display:grid; gap:6px; font-size:13px; font-weight:600; } input,textarea { width:100%; min-width:0; padding:10px 12px; border-radius:10px; border:1px solid var(--md-sys-color-outline-variant,#55505e); background:var(--md-sys-color-surface,#19181d); color:inherit; font:inherit; }
    .amount { display:flex; align-items:center; border-bottom:1px solid var(--md-sys-color-outline-variant,#45414c); padding:4px 0 16px; gap:12px; }
    .amount input { font-size:clamp(32px,6vw,44px); font-weight:550; letter-spacing:-.04em; padding:0; border:0; background:none; border-radius:0; }
    .amount span { font-size:16px; font-weight:600; color:var(--md-sys-color-on-surface-variant,#c0bbc6); }
    .note { padding:12px 14px; border-left:3px solid var(--md-sys-color-primary,#b5b9ff); background:var(--md-sys-color-surface-container-high,#29272f); border-radius:0 10px 10px 0; font-size:14px; line-height:1.6; overflow-wrap:anywhere; }
    dl { margin:0; display:grid; gap:9px; } dl>div { display:flex; justify-content:space-between; gap:20px; font-size:13px; } dt { color:var(--md-sys-color-on-surface-variant,#c0bbc6); } dd { margin:0; text-align:right; overflow-wrap:anywhere; }
    .total { padding-top:16px; border-top:1px solid var(--md-sys-color-outline-variant,#45414c); font-weight:650; font-size:16px; }
    .notice,.error,.network-warning { font-size:13px; line-height:1.6; padding:12px 14px; border-radius:12px; background:var(--md-sys-color-surface-container-high,#2d2933); overflow-wrap:anywhere; }
    .error,.network-warning { color:var(--md-sys-color-error,#ffb4ab); border:1px solid color-mix(in srgb,var(--md-sys-color-error,#ffb4ab) 30%,transparent); }
    footer { display:flex; gap:12px; align-items:center; position:sticky; bottom:0; z-index:1; padding:12px 0;
      background:var(--md-sys-color-surface-container,#222127); border-top:1px solid var(--md-sys-color-outline-variant,#45414c); }
    footer button { flex:1; } footer button.primary { flex:2; }
    button { cursor:pointer; min-height:46px; padding:10px 18px; border:1px solid var(--md-sys-color-outline-variant,#55505e); border-radius:12px; font-family:inherit; font-size:13px; font-weight:600; background:transparent; color:inherit; }
    button.primary { margin-left:auto; background:var(--md-sys-color-primary,#c1c1ff); border-color:transparent; color:var(--md-sys-color-on-primary,#282759); }
    button:disabled { opacity:.45; cursor:not-allowed; } button.small { min-height:36px; padding:6px 10px; }
    :is(button,input,textarea):focus-visible { outline:2px solid var(--md-sys-color-primary,#c1c1ff); outline-offset:4px; }
    video { width:100%; max-height:260px; border-radius:12px; background:#000; }
    @media(max-width:480px) { :host { padding:12px 10px; } :host([embedded]){padding:0}.card { padding:12px; gap:12px; }.balance-summary{padding:8px 10px}.balance-summary .connection{max-width:50%;font-size:11px}.entry-actions button{padding:7px 10px;font-size:12px} .recipient { grid-template-columns:36px 1fr; } .recipient button { grid-column:2; justify-self:start; } footer { flex-wrap:wrap; } footer button { flex:1; } }
  `
  render() {
    const quote = this.preview.quote
    const terminal = ['submitted', 'confirmed', 'failed'].includes(this.paymentState)
    const network=getSelectedNetwork(),contacts=this.contacts.filter(c=>`${c.name} ${c.address}`.toLowerCase().includes(this.contactSearch.toLowerCase()))
    return html`<main>
      ${this.embedded&&(this.paymentState==='entry'||this.paymentState==='review')?'':html`<header>${!this.embedded?html`<span class="eyebrow">${network.key==='h3'?'Testnet':network.label}</span>`:''}
        <h1>${this.paymentState === 'confirmed' ? 'Payment confirmed' : this.paymentState === 'submitted' ? 'Payment sent' : this.paymentState === 'failed' ? 'Payment not completed' : this.paymentState === 'entry' ? 'Make a payment' : 'Review payment'}</h1>
        <p class="muted">${terminal ? this.paymentState === 'submitted' ? 'Waiting for confirmation on the chain. You can keep this page open.' : this.paymentState === 'confirmed' ? 'Your transaction is confirmed on the chain.' : 'No automatic retry. Check the details before trying again.' : 'Check who you’re paying and what will leave your account.'}</p>
      </header>`}
      ${this.paymentState === 'entry' ? html`<div class="balance-summary"><div><small>Available balance</small><strong>${this.balance==='—'?'—':`${displayBalance(this.balance)} LFC`}</strong></div><span class="connection ${this.connection.ready?'ready':''}" role="status" title=${this.connection.label}><i></i>${this.connection.ready?'Connected':!this.connection.peers?'Waiting for peers':'Syncing'}</span></div><section class="card entry-card"><form @submit=${(event:SubmitEvent)=>{event.preventDefault();this.#parseRequest()}} @keydown=${(event:KeyboardEvent)=>{if(event.key==='Enter'&&!event.isComposing&&event.target instanceof HTMLInputElement){event.preventDefault();(event.currentTarget as HTMLFormElement).requestSubmit()}}}>
        ${this.embedded?'':html`<h2>Send a payment</h2>`}
        <label>Recipient or payment link<textarea aria-label="Payment request or recipient address" rows="2" .value=${this.requestInput} maxlength="16384"
          placeholder=${network.key==='h3'?'lfc:… or payment link':'Paste address or payment link'} @input=${(event:Event)=>{this.requestInput=(event.target as HTMLTextAreaElement).value;this.validationError=''}}></textarea></label>
        ${this.scannerOpen ? html`<p class="muted" role="status">Point your camera at the entire payment QR.</p><video playsinline></video><button type="button" @click=${this.#stopScanner}>Stop scanner</button>` : html`<div class="entry-actions"><button type="button" @click=${this.#startScanner}><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M3 9V3h6M15 3h6v6M21 15v6h-6M9 21H3v-6M8 8h3v3H8zM15 8h1v3h-1M8 15h3v1H8zM15 15h2v2h-2z"/></svg>Scan QR code</button><button type="button" @click=${this.#openContacts}><svg viewBox="0 0 24 24" aria-hidden="true"><rect x="5" y="3" width="15" height="18" rx="2"/><path d="M3 7h4M3 12h4M3 17h4M9 17c0-2 2-3 4-3s4 1 4 3"/><circle cx="13" cy="9" r="2.5"/></svg>Contacts</button></div>`}
        <label>Amount <div class="amount"><input aria-label="Payment amount in LFC" inputmode=${network.key==='h3'?'numeric':'decimal'} .value=${this.amount} placeholder=${network.key==='h3'?'0':'0.00'} @input=${(event:Event)=>this.amount=(event.target as HTMLInputElement).value}><span>LFC</span></div></label>
        ${!this.connection.ready?html`<small class="muted">Connect and sync your node before sending.</small>`:''}
        ${this.validationError ? html`<p class="error" role="alert">${this.validationError}</p>` : ''}
        <footer>${!this.embedded?html`<button type="button" @click=${this.#cancel}>Cancel</button>`:''}<button type="submit" class="primary">Review payment</button></footer>
      </form></section>` : html`<section class="card review-card">
        ${this.embedded&&this.paymentState==='review'?html`<h2 class="review-heading">Review payment</h2>`:''}<payment-recipient .address=${this.to} .network=${WalletPay.expectedNetwork} .disabled=${this.#busy || this.#networkMismatch}></payment-recipient>
        ${this.description ? html`<p class="note">${this.description}</p>` : ''}
        <label>Amount<div class="amount"><input aria-label="Payment amount in LFC" inputmode=${getSelectedNetwork().key==='h3'?'numeric':'decimal'} placeholder=${getSelectedNetwork().key==='h3'?'0':'0.00'} .value=${this.amount}
          ?disabled=${this.#busy || terminal} @input=${(event:Event) => { this.#preview.cancel(); this.preview = { state: 'idle' }; this.amount = (event.target as HTMLInputElement).value }}><span>LFC</span></div></label>
        <dl><div><dt>From account</dt><dd title=${this.wallet?.selectedAccount || ''}>${this.#short(this.wallet?.selectedAccount)}</dd></div>
          ${!this.embedded?html`<div><dt>Network</dt><dd>${network.key==='h3'?'Testnet':network.label}</dd></div>`:''}
          ${!terminal ? html`<div><dt>Available balance</dt><dd>${quote ? `${displayBalance(quote.balance)} LFC` : '—'}</dd></div>
            <div><dt>Estimated fee</dt><dd>${quote ? `${displayBalance(quote.fee)} LFC` : '—'}</dd></div><div class="total"><dt>Total to send</dt><dd>${quote?`${displayBalance(quote.total)} LFC`:'—'}</dd></div>
            ` : ''}</dl>
        ${this.#networkMismatch ? html`<div class="network-warning" role="alert">${this.#chainMismatch?'This payment request is pinned to a different chain. No payment can be made.':'This request belongs to a different network. Switch networks or ask for a new request.'}</div>` : ''}
        ${!terminal && !this.#networkMismatch ? html`<div aria-live="polite">
          ${this.preview.state === 'loading' ? html`<p class="notice">Checking balance and estimating fee…</p>` : this.preview.state === 'error' ? html`<p class="error">${this.preview.error}</p>` : quote && !quote.affordable ? html`<p class="error">Insufficient balance for the amount and estimated fee.</p>` : !this.amount ? html`<p class="notice">Enter an amount to see the estimated fee.</p>` : quote ? html`<p class="muted">A higher fee requires another review. Confirm only when the details are correct.</p>` : ''}
        </div>` : ''}
        ${this.validationError ? html`<p class="error" role="alert">${this.validationError}</p>` : ''}
        ${this.txHash ? html`<div><p class="muted">Transaction hash</p><div class="address">${displayIdentifier(this.txHash)}</div></div>` : ''}
        ${terminal ? this.paymentState==='confirmed'?html`<button class="primary" @click=${this.#reset}>New payment</button>`:this.paymentState==='failed'?html`<a class="activity-link" href="#!/wallet/transactions">Check payment activity before trying again</a><button @click=${this.#reset}>Return to payment entry</button>`:'' : html`<footer><button ?disabled=${this.#busy} @click=${this.#cancel}>${this.embedded?'Back':'Cancel'}</button><button class="primary" ?disabled=${!this.#canPay} @click=${this.#accept}>Confirm</button></footer>`}
      </section>`}
      <dialog class="contact-dialog" aria-labelledby="payment-contacts-title"><header><h2 id="payment-contacts-title">Choose recipient</h2><button class="small" @click=${()=>this.shadowRoot?.querySelector<HTMLDialogElement>('dialog')?.close()}>Close</button></header><label>Search contacts<input type="search" autofocus .value=${this.contactSearch} @input=${(e:Event)=>this.contactSearch=(e.target as HTMLInputElement).value}></label>${this.contactError?html`<p class="error" role="alert">${this.contactError}</p>`:''}<div class="contact-list">${contacts.length?contacts.map(c=>html`<button @click=${()=>this.#chooseContact(c.address)}><strong>${c.name}</strong><span>${c.address}</span></button>`):html`<p class="muted">${this.contacts.length?'No matching contacts.':'No saved contacts yet.'}</p>`}</div><a href="#!/address-book" @click=${()=>this.shadowRoot?.querySelector<HTMLDialogElement>('dialog')?.close()}>Manage address book</a></dialog>
    </main>`
  }
}
