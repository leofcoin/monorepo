import { displayIdentifier } from '../identifier-display.js'
import { LitElement, html, css } from 'lit'
import { customElement, state } from 'lit/decorators.js'
import { getSelectedNetwork } from '../network-selection.js'
import { errorMessage } from '../controllers/transfer.js'
import { H3_CONTRACT_EXAMPLE, LEGACY_CONTRACT_EXAMPLE, publicationStatus, reviewContractPublication, submitContractPublication } from '../controllers/contract-publication.js'
import { viewHeader, viewPolish } from './view-polish.js'

/** Source stays in the normal node. No remote compiler, HTML injection, or
 * optimistic success; only explicit, signed and independently confirmed work. */
@customElement('editor-view')
export class ContractEditorView extends LitElement {
  @state() accessor source = getSelectedNetwork().key==='h3'?H3_CONTRACT_EXAMPLE:LEGACY_CONTRACT_EXAMPLE
  @state() accessor parametersText = getSelectedNetwork().key==='h3'?'["Example", "Published immutable record"]':'["Example"]'
  @state() accessor busy = false
  @state() accessor review: Awaited<ReturnType<typeof reviewContractPublication>>|undefined
  @state() accessor receipt:{address:string;hash:string}|undefined
  @state() accessor message = ''
  @state() accessor error = ''
  #revision=0
  #events=['node:ready','identity-change','connection-status','lastBlock']
  #refresh=()=>this.requestUpdate()
  static styles=[viewPolish,css`
    main { max-width:1100px; }
    .layout { display:grid; grid-template-columns:minmax(0,1.4fr) minmax(0,1fr); gap:18px; align-items:start; }
    .stack { display:grid; gap:14px; }
    label { display:grid; gap:8px; font-size:13px; font-weight:600; }
    textarea { box-sizing:border-box; width:100%; min-width:0; resize:vertical; border:1px solid var(--lfc-glass-border,#51474e); border-radius:12px;
      background:var(--md-sys-color-surface-container,#171619); color:inherit; font:14px/1.6 ui-monospace,SFMono-Regular,Consolas,monospace; padding:14px; }
    .source { min-height:300px; tab-size:2; }
    .parameters { min-height:86px; }
    .address { overflow-wrap:anywhere; font:13px/1.5 ui-monospace,monospace; }
    dl { display:grid; gap:9px; margin:0; font-size:13px; }
    dt { color:var(--md-sys-color-on-surface-variant,#ccc); }
    dd { margin:2px 0 0; overflow-wrap:anywhere; }
    .error { color:var(--md-sys-color-error,#ffb4ab); }
    .confirmation { border-color:var(--md-sys-color-primary,#8dbbff); }
    @media(max-width:800px){.layout{grid-template-columns:1fr}.source{min-height:240px}}
  `]
  connectedCallback(){
    super.connectedCallback()
    for(const event of this.#events)globalThis.pubsub?.subscribe(event,this.#refresh)
  }
  disconnectedCallback(){
    for(const event of this.#events)globalThis.pubsub?.unsubscribe(event,this.#refresh)
    this.#revision++;super.disconnectedCallback()
  }
  #context(){
    const shell=document.querySelector('app-shell') as any
    return {chain:globalThis.chain,peernet:globalThis.peernet,identity:globalThis.identityController,account:shell?.wallet?.selectedAccount||'',network:getSelectedNetwork().network}
  }
  #invalidate(){
    this.#revision++;this.review=undefined;this.receipt=undefined;this.error='';this.message=''
  }
  #edit(field:'source'|'parametersText',event:InputEvent){
    this[field]=(event.target as HTMLTextAreaElement).value;this.#invalidate()
  }
  async #review(){
    if(this.busy)return
    this.#invalidate();this.busy=true
    const context=this.#context(),source=this.source,parametersText=this.parametersText,revision=this.#revision
    const checkCurrent=()=>{const current=this.#context();if(!this.isConnected||revision!==this.#revision||current.chain!==context.chain||current.account!==context.account||current.network!==context.network)throw Error('Account, network or contract changed. Review again.')}
    try{this.review=await reviewContractPublication({...context,source,parametersText,checkCurrent});checkCurrent()}
    catch(error){this.error=errorMessage(error)}
    finally{this.busy=false}
  }
  async #publish(){
    if(this.busy||!this.review)return
    const reviewed=this.review,revision=this.#revision,context=this.#context(),source=this.source,parametersText=this.parametersText
    this.busy=true;this.error='';this.message=''
    const checkCurrent=()=>{const current=this.#context();if(!this.isConnected||revision!==this.#revision||current.chain!==context.chain||current.account!==context.account||current.network!==context.network)throw Error('Account, network or contract changed. Check the chain before retrying.')}
    try{
      this.receipt=await submitContractPublication({...context,source,parametersText,checkCurrent},reviewed,p=>{
        this.message=p.phase==='approving'?'Signing the exact registration allowance…':p.phase==='approval-pending'?'Waiting for approval confirmation…':p.phase==='publishing'?'Submitting signed contract…':p.phase==='pending'?'Submitted. Waiting for verified confirmation…':'Contract publication confirmed.'
      })
      this.review=undefined
    }catch(error){this.error=errorMessage(error);this.review=undefined}
    finally{this.busy=false}
  }
  #template(){
    const h3=getSelectedNetwork().key==='h3'
    this.source=h3?H3_CONTRACT_EXAMPLE:LEGACY_CONTRACT_EXAMPLE
    this.parametersText=h3?'["Example", "Published immutable record"]':'["Example"]'
    this.#invalidate()
  }
  render(){
    const context=this.#context(),status=publicationStatus(context.chain,context.peernet,context.account,context.network),h3=getSelectedNetwork().key==='h3'
    return html`<main>
      ${viewHeader('accounts','TESTNET · DEVELOPMENT','Contracts','Write a contract, review its exact address and parameters, then sign and publish from your own node.')}
      <section class="layout">
       <article class="card stack">
        <div class="section-title"><h2>1. Contract source</h2><button class="secondary" ?disabled=${this.busy} @click=${()=>this.#template()}>Load example</button></div>
        <p class="muted">${h3?'H3 supports only bounded immutable record declarations on an explicitly enabled test chain. Arbitrary code execution and mutation are unavailable.':'Use a self-contained JavaScript class. The PQ chain also supports its pinned contract linker. No remote compiler is contacted.'}</p>
        <label>JavaScript source<textarea class="source" spellcheck="false" .value=${this.source} ?disabled=${this.busy} @input=${(event:InputEvent)=>this.#edit('source',event)}></textarea></label>
        <label>Constructor arguments (JSON array)<textarea class="parameters" spellcheck="false" .value=${this.parametersText} ?disabled=${this.busy} @input=${(event:InputEvent)=>this.#edit('parametersText',event)}></textarea></label>
        <p class="muted">Published source and arguments are public. Never put secrets in them.</p>
        <button ?disabled=${this.busy||!status.ready} @click=${()=>this.#review()}>Review contract</button>
       </article>
       <article class="card stack">
        <h2>2. Review and publish</h2>
        <p role="status">${status.reason}</p>
        <dl><div><dt>Network</dt><dd>${getSelectedNetwork().label}</dd></div><div><dt>Creator</dt><dd class="address">${context.account||'Wallet locked'}</dd></div></dl>
        ${this.review?html`
          <dl><div><dt>Contract address</dt><dd class="address">${this.review.address}</dd></div>
          <div><dt>Registration payment</dt><dd>${this.review.cost.toString()} base units${this.review.h3?' · no fees in this isolated research profile':' + network fees'}</dd></div>
          <div><dt>Approval</dt><dd>${this.review.allowance<this.review.cost?'One exact registration allowance will also be signed and confirmed.':'No additional allowance required.'}</dd></div></dl>
          <button ?disabled=${this.busy||!status.ready} @click=${()=>this.#publish()}>Sign and publish contract</button>
        `:html`<p class="muted">Review the source first to obtain the exact address and current registration requirements. Publishing is not available until the node is synced.</p>`}
        ${this.message?html`<p role="status">${this.message}</p>`:''}
        ${this.error?html`<p role="alert" class="error">${this.error}</p>`:''}
        ${this.receipt?html`<div class="stack"><h3>Verified publication</h3><span class="address">${displayIdentifier(this.receipt.address)}</span><span class="muted address">Transaction: ${displayIdentifier(this.receipt.hash)}</span><button class="secondary" @click=${()=>navigator.clipboard.writeText(this.receipt!.address).catch(error=>this.error=errorMessage(error))}>Copy contract address</button></div>`:''}
       </article>
      </section>
    </main>`
  }
}
