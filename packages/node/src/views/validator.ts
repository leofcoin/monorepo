import { LitElement, html } from 'lit'
import { customElement, state } from 'lit/decorators.js'
import type Client from '@leofcoin/endpoint-clients/direct'
import { errorMessage } from '../controllers/transfer.js'
import { getSelectedNetwork } from '../network-selection.js'
import { viewHeader, viewIllustration, viewPolish } from './view-polish.js'

declare global {
  var client: Client
}

@customElement('validator-view')
export class ValidatorView extends LitElement {
  @state() accessor validators: string[] = []
  @state() accessor selectedAccount = ''
  @state() accessor loading = true
  @state() accessor participating = false
  @state() accessor loaded = false
  @state() accessor error = ''
  @state() accessor message = ''
  @state() accessor query = ''
  @state() accessor h3Status: {enabled:boolean;active:boolean;committee:string[];epoch?:bigint;minimumStake?:string;unbondingEpochs?:number;stake?:bigint;exitRequested?:boolean;removedAt?:bigint|null;claimable?:boolean}|null = null
  @state() accessor stakeInput = ''
  get #h3Chain(){const chain=globalThis.chain as any;return chain?.h3===true?chain:null}
  get #h3Selected(){return (globalThis.peernet as any)?.selectedAccount}
  #h3Scope: {chain:any;account:string;height:number}|null = null
  #h3Ready(){const scope=this.#h3Scope,chain=this.#h3Chain;return !!(this.h3Status&&scope&&chain===scope.chain&&chain?.state?.sync==='synced'&&this.#h3Selected===scope.account&&chain.lastBlockHeight===scope.height&&getSelectedNetwork().key==='h3')}
  #onContextChange=()=>{if(getSelectedNetwork().key!=='h3')return;this.requestUpdate();if(!this.#h3Ready()&&!this.loading&&!this.participating)void this.refresh()}


  #request = 0
  #blockBus: typeof globalThis.pubsub | undefined
  #lastH3Tip = ''
  #onCertifiedBlock = (block: {hash?:string}) => {
    if (this.#h3Chain?.state?.sync !== 'synced' || typeof block?.hash !== 'string' || block.hash === this.#lastH3Tip) return
    this.#lastH3Tip = block.hash
    // A completed action already refreshes after its certified receipt.
    if (!this.participating) void this.refresh()
  }

  static styles = viewPolish

  connectedCallback() {
    super.connectedCallback()
    this.#lastH3Tip = ''
    this.#blockBus = globalThis.pubsub
    this.#blockBus?.subscribe?.('lastBlock', this.#onCertifiedBlock)
    this.#blockBus?.subscribe?.('connection-status',this.#onContextChange)
    this.#blockBus?.subscribe?.('identity-change',this.#onContextChange)
    void this.refresh()
  }

  disconnectedCallback() {
    this.#request++
    this.#blockBus?.unsubscribe?.('lastBlock', this.#onCertifiedBlock)
    this.#blockBus?.unsubscribe?.('connection-status',this.#onContextChange)
    this.#blockBus?.unsubscribe?.('identity-change',this.#onContextChange)
    this.#blockBus = undefined
    super.disconnectedCallback()
  }

  async refresh() {
    const request = ++this.#request
    this.loading = true
    this.error = ''
    try {
      const h3=this.#h3Chain
      if(getSelectedNetwork().key==='h3'){
        this.h3Status=null;this.#h3Scope=null;this.loaded=false;this.validators=[];this.selectedAccount=''
        const account=this.#h3Selected,height=h3?.lastBlockHeight
        if(typeof account!=='string'||!account)throw new Error('Unlock your wallet before viewing validator participation.')
        if(!h3||h3.state?.sync!=='synced'||!Number.isSafeInteger(height)||height<0)throw new Error('Wait for your node to synchronize and verify the chain.')
        const status=await h3.validatorStatus(account)
        if(request!==this.#request)return
        if(h3!==this.#h3Chain||account!==this.#h3Selected||h3.state?.sync!=='synced'||height!==h3.lastBlockHeight||getSelectedNetwork().key!=='h3')throw new Error('Node or wallet changed. Refresh verified status.')
        this.#h3Scope={chain:h3,account,height};this.h3Status=status;this.validators=status.committee;this.selectedAccount=account;this.loaded=true
        if(!this.stakeInput&&status.minimumStake)this.stakeInput=status.minimumStake
        return
      }
      this.h3Status=null
      const contract = await client.lookup('LeofcoinValidators')
      const [validators, account] = await Promise.all([
        client.staticCall(contract.address, 'validators', []),
        client.selectedAccount()
      ])
      if (!Array.isArray(validators) || validators.some(address => typeof address !== 'string' || !address))
        throw new Error('The node returned an invalid validator list.')
      if (typeof account !== 'string' || !account)
        throw new Error('Select a wallet account before managing participation.')
      if (request !== this.#request) return
      this.validators = validators
      this.selectedAccount = account
      this.loaded = true
    } catch (error) {
      if (request === this.#request) {if(getSelectedNetwork().key==='h3'){this.h3Status=null;this.#h3Scope=null;this.loaded=false;this.validators=[];this.selectedAccount=''}this.error = errorMessage(error)}
    } finally {
      if (request === this.#request) this.loading = false
    }
  }

  async #participate() {
    if (this.participating || this.loading) return
    this.participating = true
    this.message = ''
    this.error = ''
    try {
      const account = await client.selectedAccount()
      if (typeof account !== 'string' || !account) throw new Error('Select a wallet account before managing participation.')
      this.selectedAccount = account
      if (!window.confirm(`Enable validator participation for ${account}? If it is not registered, this can submit approval and registration transactions and lock the required stake.`)) return
      const enabled = await client.participate(account)
      if (typeof enabled !== 'boolean') throw new Error('The node returned an unknown participation status. Refresh before trying again.')
      this.message = enabled
        ? 'Participation enabled for this node. Keep it online; this does not guarantee selection or rewards.'
        : 'Registration submitted. Wait for on-chain confirmation, refresh, then enable participation again.'
      await this.refresh()
    } catch (error) {
      this.error = errorMessage(error)
    } finally {
      this.participating = false
    }
  }

  async #h3Action(kind:'bond'|'exit'|'claim'){
    if(this.participating||this.loading||!this.h3Status?.enabled||!this.#h3Ready())return
    const reviewed=this.#h3Scope!,status=this.h3Status,amount=this.stakeInput.trim()
    if(kind==='bond'&&(!/^[1-9][0-9]{0,77}$/.test(amount)||!status.minimumStake||BigInt(amount)<BigInt(status.minimumStake))){
      this.error='Enter a whole number at or above the minimum stake.';return
    }
    const label=kind==='bond'?`Lock ${amount} test LFC and register as a candidate? Selection is not guaranteed.`:kind==='exit'?'Request to leave? Stake remains locked until certified removal and the unbonding period.':'Claim your unlocked test LFC?'
    if(!window.confirm(`${label}\nAccount: ${reviewed.account}`))return
    this.participating=true;this.error='';this.message=''
    try{
      if(!this.#h3Ready()||this.#h3Scope!==reviewed)throw Error('Wallet or verified status changed. Review the action again.')
      const fresh=await reviewed.chain.validatorStatus(reviewed.account)
      if(!this.#h3Ready()||this.#h3Scope!==reviewed||!fresh.enabled||fresh.stake!==status.stake||fresh.exitRequested!==status.exitRequested||fresh.claimable!==status.claimable||fresh.minimumStake!==status.minimumStake)throw Error('Wallet or verified status changed. Review the action again.')
      const result=await reviewed.chain.submitH3Validator(kind,amount)
      this.message='Submitted. Waiting for an independently certified block…'
      await result.wait
      if(!this.isConnected||this.#h3Chain!==reviewed.chain||this.#h3Selected!==reviewed.account){this.message='The reviewed account changed. Check its certified activity before retrying.';return}
      this.message=kind==='bond'?'Stake confirmed. Your candidate is now registered.':kind==='exit'?'Exit request confirmed. Review the unlock status below.':'Stake released by a certified block.'
      await this.refresh()
    }catch(error){this.error=errorMessage(error)}finally{this.participating=false;if(this.isConnected&&!this.#h3Ready())void this.refresh()}
  }

  #renderH3(){
    const s=this.#h3Ready()?this.h3Status:null,stake=s?.stake??0n
    const label=!s?'Waiting for certified state':!s.enabled?'Registration unavailable':s.active?(s.exitRequested?'Active · exit requested':'Active committee member'):s.exitRequested?(s.claimable?'Stake ready to claim':'Unbonding'):stake>0n?'Registered candidate':'Not registered'
    return html`<main>
      ${viewHeader('validator','LEOFCOIN TESTNET','Validator participation','Register test stake and follow your status from independently certified blocks.')}
      <section class="metrics" aria-label="Validator overview">
        <article class="card metric">${viewIllustration('validator')}<span class="muted">Active committee</span><strong>${s?.committee.length??'—'}</strong></article>
        <article class="card metric">${viewIllustration('identity')}<span class="muted">Your status</span><strong class="account-status">${label}</strong></article>
      </section>
      <section class="card">
        <h2>Your validator stake</h2><p class="address">${s?this.selectedAccount:''}</p>
        ${s?.enabled?html`
          <p>Locked stake: <strong>${stake.toString()} test LFC</strong></p><p class="muted">Epoch ${s.epoch?.toString()} · Minimum stake ${s.minimumStake} · Unlock delay ${s.unbondingEpochs} epochs after removal.</p>
          ${stake===0n?html`<label class="muted" for="stake">Stake (whole test LFC)</label><input id="stake" inputmode="numeric" .value=${this.stakeInput} @input=${(event:InputEvent)=>{this.stakeInput=(event.target as HTMLInputElement).value}}><button @click=${()=>this.#h3Action('bond')} ?disabled=${this.participating||this.loading}>Lock stake and register</button>`:
            s.exitRequested?html`<button @click=${()=>this.#h3Action('claim')} ?disabled=${!s.claimable||this.participating||this.loading}>Claim unlocked stake</button>`:
              html`<button @click=${()=>this.#h3Action('exit')} ?disabled=${this.participating||this.loading}>Request exit</button>`}
          <p class="muted">Registration and selection do not start a validator process or prove it is online. Run your own compatible validator node separately. No rewards on this test profile.</p>
        `:s?html`<p class="muted">Public validator registration is not enabled on this network.</p>`:html`<p class="muted" role="status">${this.loading?'Reading verified validator status…':'Wait until your node is synchronized. Registration and stake information are unavailable.'}</p>`}
        <button class="secondary" @click=${()=>this.refresh()} ?disabled=${this.loading||this.participating}>Refresh certified status</button>
        <p role="status">${this.message}</p>${this.error?html`<p class="error" role="alert">${this.error}</p>`:''}
      </section>
      <section class="card"><h2>Certified active committee</h2>${(s?.committee??[]).map(a=>html`<details><summary><code title=${a}>${a.slice(0,12)}…${a.slice(-10)}</code></summary><p class="address">${a}</p><button class="secondary" @click=${()=>this.#copy(a)}>Copy address</button></details>`)}</section>
    </main>`
  }

  async #copy(address: string) {
    this.error = ''
    try {
      await navigator.clipboard.writeText(address)
      this.message = 'Validator address copied.'
    } catch (error) {
      this.error = `Could not copy address: ${errorMessage(error)}`
    }
  }

  render() {
    if(getSelectedNetwork().key==='h3')return this.#renderH3()
    const registered = this.validators.includes(this.selectedAccount)
    const filtered = this.validators.filter(address => address.toLowerCase().includes(this.query.toLowerCase().trim()))
    return html`<main>
      ${viewHeader('validator', 'NETWORK PARTICIPATION', 'Help secure the network', 'Explore the registered validator set and manage participation for your selected wallet account.')}
      <section class="metrics" aria-label="Validator overview">
        <article class="card metric">${viewIllustration('validator')}<span class="muted">Registered validators</span>
          <strong class=${this.loading ? 'loading' : ''}>${this.loaded ? this.validators.length : '—'}</strong></article>
        <article class="card metric">${viewIllustration('identity')}<span class="muted">Selected account</span>
          <strong class="account-status">${!this.loaded ? 'Not loaded' : registered ? 'Registered' : 'Not registered'}</strong></article>
      </section>
      <section class="card">
        <div class="section-title"><span class="avatar" aria-hidden="true">✓</span><h2>Your participation</h2></div>
        ${this.selectedAccount ? html`<p class="address">${this.selectedAccount}</p>` : ''}
        <p class="muted">Registration is on-chain membership, not proof that a validator is online. Participation runs on this node and may require stake and transaction fees.</p>
        <div class="actions">
          <button @click=${this.#participate} ?disabled=${this.participating || this.loading || !this.loaded} aria-busy=${this.participating}>
            ${this.participating ? 'Enabling participation...' : 'Enable participation'}<span aria-hidden="true">↗</span>
          </button>
          <button class="secondary" @click=${() => this.refresh()} ?disabled=${this.loading || this.participating} aria-busy=${this.loading}>${this.loading ? 'Refreshing...' : 'Refresh status'}</button>
        </div>
        <p class="feedback" role="status">${this.message}</p>
        ${this.error ? html`<p class="error" role="alert">${this.error}</p>` : ''}
      </section>
      <section class="card">
        <div class="section-title"><h2>Registered validators</h2><span class="badge">${this.loaded ? this.validators.length : '—'}</span></div>
        ${this.loading && !this.loaded ? html`<p class="muted loading" role="status">Loading validator registry...</p>`
          : !this.loaded ? html`<p class="muted">Registry unavailable. Use Refresh status to try again.</p>`
          : !this.validators.length ? html`<div class="empty">${viewIllustration('validator')}<h3>No validators registered</h3><p class="muted">The current registry contains no validator addresses.</p></div>`
          : html`
            <label class="muted" for="validator-search">Find a validator</label>
            <input id="validator-search" type="search" placeholder="Search by public address" .value=${this.query}
              @input=${(event: InputEvent) => { this.query = (event.target as HTMLInputElement).value }}>
            ${filtered.length ? filtered.map((address, index) => html`<details>
              <summary><span class="row"><span class="avatar" aria-hidden="true">${index + 1}</span><span class="row-info">
                <code title=${address}>${address.length > 28 ? `${address.slice(0, 12)}...${address.slice(-10)}` : address}</code>
                <span class="muted">${address === this.selectedAccount ? 'Your selected account' : 'Registered validator'}</span>
              </span><span class="chevron" aria-hidden="true">›</span></span></summary>
              <div class="detail-body"><code>${address}</code><div><button class="secondary" @click=${() => this.#copy(address)}>Copy address</button></div></div>
            </details>`) : html`<p class="muted" role="status">No matching validators.</p>`}
          `}
      </section>
      <section class="card security-note"><h2>Know before you participate</h2><p class="muted">Opening this view never starts participation or submits a transaction. Review your node's network and account before enabling it.</p>
        <details><summary class="row"><span class="row-info">What this status means</span><span class="chevron" aria-hidden="true">›</span></summary>
          <div class="detail-body muted"><p>This list comes from the validator contract on your local chain. It can be incomplete while your node syncs.</p><p>Online status and rewards are not inferred from registration. Keep your node connected and synced to participate.</p></div>
        </details>
      </section>
    </main>`
  }
}
