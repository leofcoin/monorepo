import { LitElement, css, html } from 'lit'
import { customElement, property, state } from 'lit/decorators.js'
import './../../elements/hero.js'
import * as qrcode from 'qrcode'
import { write, NFC_SUPPORT } from './../../integrations/nfc.js'
import { getSelectedNetwork } from '../../network-selection.js'
import { positivePaymentUnits } from '../../controllers/payment-ui-contract.js'
import { formatShareableAddress, PQ_NETWORK, PQ_PAYMENT_PREFIX } from '@leofcoin/lib/pq'

type WalletState = {
  selectedAccount?: string
  selectedAccountIndex?: number
  accounts?: Array<[string, string, string]>
}

@customElement('wallet-receive')
export class WalletReceive extends LitElement {
  @property({ type: Object })
  accessor wallet: WalletState|undefined=undefined

  @property({type:Boolean,reflect:true})
  accessor embedded=false

  @property()
  accessor amount = ''

  @property()
  accessor note = ''

  @state()
  accessor address = ''

  @state()
  accessor requestUrl = ''

  @state()
  accessor requestText = ''

  @state()
  accessor qrCodeDataUrl = ''

  @state()
  accessor shareSupported = Boolean(navigator.share)
  @state()
  accessor message = ''
  @state()
  accessor qrError = ''
  #requestRevision = 0

  protected willUpdate(changedProperties: Map<string, unknown>) {
    if (changedProperties.has('wallet')) {
      this.#syncAddressFromWallet()
    }

    if (changedProperties.has('amount') || changedProperties.has('note') || changedProperties.has('address')) {
      this.#buildRequest()
    }
  }

  async #buildRequest() {
    const revision = ++this.#requestRevision
    if (!this.address) {
      this.requestUrl = ''
      this.requestText = ''
      this.qrCodeDataUrl = ''
      this.qrError = ''
      return
    }

    const selected=getSelectedNetwork()
    const network = this.address.startsWith(PQ_PAYMENT_PREFIX) ? PQ_NETWORK : selected.network
    let amount=this.amount.trim()
    if (selected.key==='h3'&&amount)try{amount=positivePaymentUnits(amount).toString()}catch{
      this.requestUrl='';this.requestText='';this.qrCodeDataUrl='';this.qrError='Enter a positive whole LFC amount, or leave it empty to request an address.'
      return
    }
    const params = new URLSearchParams({
      to: this.address,
      protocol: 'url',
      network
    })

    if (selected.key==='h3'&&selected.chainId) params.set('chainId', selected.chainId)
    if (amount) params.set('amount', amount)
    if (this.note) params.set('description', this.note)

    this.requestUrl = `${new URL(document.baseURI).origin}${
      new URL(document.baseURI).pathname
    }#!/wallet/pay?${params.toString()}`
    this.requestText = JSON.stringify(
      {
        action: 'pay',
        network,
        ...(selected.key==='h3'&&selected.chainId?{chainId:selected.chainId}:{}),
        to: this.address,
        amount: amount || undefined,
        description: this.note || undefined,
        protocol: 'json'
      },
      null,
      2
    )

    try {
      const qrCodeDataUrl = this.address.startsWith(PQ_PAYMENT_PREFIX)
        ? await qrcode.toDataURL(this.address, { errorCorrectionLevel: 'L' })
        : await qrcode.toDataURL(this.requestUrl)
      if (revision === this.#requestRevision) {
        this.qrCodeDataUrl = qrCodeDataUrl
        this.qrError = ''
      }
    } catch {
      if (revision === this.#requestRevision) {
        this.qrCodeDataUrl = ''
        this.qrError = 'The payment QR code could not be generated. You can still copy your address or request link.'
      }
    }
  }

  #syncAddressFromWallet() {
    const account = this.wallet?.selectedAccount || this.wallet?.accounts?.[this.wallet.selectedAccountIndex || 0]?.[1] || ''
    this.address = formatShareableAddress(account)
  }

  static styles = [
    css`
      :host {
        width: 100%;
        height: 100%;
        display: block;
        overflow: auto;
        box-sizing: border-box;
        padding: 16px 14px;
        color: var(--md-sys-color-on-surface, #eee);
      }

      main {width:100%;max-width:760px;margin:0 auto;align-self:flex-start;display:grid;align-content:start;gap:12px;min-width:0} :host([embedded]){padding:0;height:auto;overflow:visible}
      h1 { margin: 0; font-size: clamp(28px, 4vw, 36px); letter-spacing: -.035em; }
      .intro { margin: 0 0 6px; color: var(--md-sys-color-on-surface-variant, #ccc); }
      .card {
        display: grid;
        gap: 12px;
        padding: 14px; border-radius: 16px;
        border: 1px solid var(--lfc-glass-border, #51474e);
        background: var(--lfc-glass-surface, #242126);
        backdrop-filter: blur(18px); -webkit-backdrop-filter: blur(18px);
      }
      label { display: grid; gap: 8px; font-size: 14px; color: var(--md-sys-color-on-surface-variant, #ccc); }
      input:focus-visible { outline: 2px solid var(--md-sys-color-primary, #3477d2); outline-offset: 2px; }

      .receive-layout{display:grid;grid-template-columns: minmax(0, .9fr) minmax(0,1.1fr);gap:14px;align-items:start;min-width:0}.receive-details{display:grid;gap:10px;min-width:0}.receive-details h2{margin:0;font-size:17px}.request-options{border-top:1px solid var(--lfc-glass-border,#51474e);padding-top:2px}.request-options summary{min-height:44px;display:flex;align-items:center;justify-content:space-between;font-size:13px;font-weight:600;cursor:pointer;gap:6px}.request-options summary::after{content:'+';font-size:20px;color:var(--md-sys-color-primary,#3477d2)}.request-options[open] summary::after{content:'−'}.request-options[open] .request-fields{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:8px}.request-options summary:focus-visible{outline:2px solid var(--md-sys-color-primary,#3477d2);outline-offset:2px}.request-fields label{font-size:12px;gap:4px}.request-fields .hint{display:none}.request-fields input{min-height:44px;font-size:14px}.receive-details p{margin:0}.qr-stack{display:grid;gap:8px;min-width:0}.qr-stack .hint{text-align:center}.amount-field{display:flex;align-items:center;gap:8px}.amount-field input{min-width:0}.amount-field span{font-size:13px;font-weight:600}.actions .primary{background:var(--md-sys-color-primary,#3477d2);color:var(--md-sys-color-on-primary,#fff);border-color:transparent}.actions .primary:hover:not(:disabled){filter:brightness(.95)}.share-hint{text-align:center;font-size:12px}.message,.error{margin:0;overflow-wrap:anywhere}
      @media(max-width:520px){:host{padding:12px 10px}:host([embedded]){padding:0}.card{padding:12px}.receive-layout{grid-template-columns:1fr;gap:10px}.qr{max-width:166px!important}.qr-container{padding:8px!important}:host .actions button{flex:1;min-width:0;font-size:13px;padding:8px}}
      @media(max-width:350px){.qr{max-width:145px!important}.qr-stack>.hint{display:none}}

      .qr-container {
        width: 100%;
        display: flex;
        justify-content: center;
        align-items: center;
        background: var(--md-sys-color-surface-container-high);
        border: 1px solid var(--border-color);
        border-radius: 18px;
        padding: 10px;
        box-sizing: border-box;
      }

      .qr {
        width: 100%;
        max-width: 200px;
        aspect-ratio: 1 / 1;
        object-fit: contain;
      }

      .qr-empty {
        display: grid;
        justify-items: center;
        gap: 12px;
        max-width: 220px;
        padding: 12px;
        text-align: center;
      }

      .qr-empty svg {
        width: 62px;
        height: 62px;
        color: var(--md-sys-color-primary, #3477d2);
      }

      .qr-empty strong {
        font-size: 15px;
      }

      .qr-empty span {
        color: var(--md-sys-color-on-surface-variant, #ccc);
        font-size: 13px;
        line-height: 1.5;
      }

      .address {
        width: 100%;
        box-sizing: border-box;
        word-break: break-all;
        font-size: 12px;
        color: var(--md-sys-color-on-surface-variant);
        border: 1px solid var(--border-color);
        border-radius: 12px;
        padding: 10px 12px;
        background: var(--md-sys-color-surface-container-high);
      }

      flex-row {
        width: 100%;
        gap: 8px;
        flex-wrap: wrap;
      }

      input {
        box-sizing: border-box;
        width: 100%;
        pointer-events: auto;
        background: var(--md-sys-color-surface-container-highest);
        border: 1px solid var(--border-color);
        font-size: 16px;
        color: var(--md-sys-color-on-surface,#eee);
        border-radius: 12px;
        padding: 10px 12px;
      }

      .hint {
        color: var(--md-sys-color-on-surface-variant);
        font-size: 12px;
      }

      button {
        min-height: 44px;
        padding: 10px 14px;
        border: 1px solid var(--lfc-glass-border, #51474e);
        border-radius: 12px;
        color: var(--md-sys-color-on-surface, #eee);
        background: rgb(255 255 255 / 4%);
        font: inherit;
        cursor: pointer;
      }
      button:hover:not(:disabled) { background: var(--md-sys-color-surface-container-high); }
      button:disabled { opacity: .45; cursor: default; }
      button:focus-visible { outline: 2px solid var(--md-sys-color-primary, #3477d2); outline-offset: 2px; }
      .actions {
        display: flex;
        flex-wrap: wrap;
        gap: 8px;
      }
      .actions button { flex: 1 1 140px; }
      .message {
        color: var(--md-sys-color-primary, #3477d2);
        font-size: 13px;
      }
      .error {
        color: var(--md-sys-color-error, #ffb4ab);
        font-size: 13px;
      }
    `
  ]

  async #copyAddress() {
    if (!this.address) return
    try {
      await navigator.clipboard.writeText(this.address)
      this.message = 'Address copied'
    } catch {
      this.message = 'Could not copy the address. Select and copy it manually.'
    }
  }

  async #copyRequest() {
    if (!this.requestUrl) return
    try {
      await navigator.clipboard.writeText(this.requestUrl)
      this.message = 'Payment request copied'
    } catch {
      this.message = 'Could not copy the request. Try sharing it instead.'
    }
  }

  async #shareRequest() {
    if (!this.requestUrl || !this.shareSupported) return
    try {
      await navigator.share({
        title: 'Payment Request',
        text: this.requestText,
        url: this.requestUrl
      })
      this.message = 'Payment request shared'
    } catch (error) {
      if (error instanceof Error && error.name !== 'AbortError') this.message = 'Could not share the payment request.'
    }
  }

  render() {
    return html`
      <main>
        ${this.embedded?'':html`<h1>Receive</h1>`}
        <section class="card"><div class="receive-layout"><div class="qr-stack">
          <div class="qr-container">
            ${this.qrCodeDataUrl
              ? html`<img class="qr" src=${this.qrCodeDataUrl} alt="Payment QR code" />`
              : html`<div class="qr-empty" role="status">
                  <svg viewBox="0 0 120 120" fill="none" aria-hidden="true">
                    <rect x="19" y="24" width="82" height="72" rx="18" stroke="currentColor" stroke-width="3"/>
                    <path d="M34 44h52M34 57h31" stroke="currentColor" stroke-width="3" stroke-linecap="round" opacity=".55"/>
                    <circle cx="79" cy="75" r="15" fill="var(--md-sys-color-surface-container-high, #29262a)" stroke="currentColor" stroke-width="3"/>
                    <path d="M79 66v18M73 70h9a4 4 0 0 1 0 8h-9" stroke="currentColor" stroke-width="2.5" stroke-linecap="round"/>
                  </svg>
                  <strong>${this.address?'Payment request QR unavailable':'Unlock your wallet to receive'}</strong>
                  <span>${this.address?'Correct the request details or copy the receive address below.':'Your address and payment QR will appear here when the wallet is ready.'}</span>
                </div>`}
          </div>
          <span class="hint">Scan to receive LFC</span></div><div class="receive-details">${this.embedded?'':html`<h2>Receive a payment</h2>`}<p class="hint">Your receive address</p>${this.qrError ? html`<p class="error" role="alert">${this.qrError}</p>` : ''}
          <div class="address">${this.address || 'No address available yet'}</div>



          ${this.address.startsWith(PQ_PAYMENT_PREFIX)?html`<span class="hint">The QR contains only the address. Amount and note are included only in the request link.</span>`:''}</div></div>

          <div class="actions">
            <button class=${this.amount?'':'primary'} ?disabled=${!this.address} @click=${this.#copyAddress}>Copy address</button>
            <button class=${this.amount?'primary':''} ?disabled=${!this.requestUrl} @click=${this.#copyRequest}>Copy link</button>
            ${this.shareSupported?html`<button ?disabled=${!this.requestUrl} @click=${this.#shareRequest}>Share</button>`:''}
            ${NFC_SUPPORT && getSelectedNetwork().key!=='h3'
              ? html`<button aria-label="Share request using NFC" ?disabled=${!this.address} @click=${() => write({ amount: this.amount, to: this.address })}
                  >Share with NFC</button>`
              : ''}
          </div>
          <details class="request-options"><summary>Request a specific amount or note</summary><div class="request-fields"><label>Amount <div class="amount-field"><input
            class="amount"
            inputmode=${getSelectedNetwork().key==='h3'?'numeric':'decimal'}
            placeholder="Optional"
            .value=${this.amount}
            @input=${(event: Event) => {
              this.amount = (event.target as HTMLInputElement).value
            }} /><span>LFC</span></div></label>

          <label>Note<input
            class="note"
            placeholder="Optional"
            .value=${this.note}
            @input=${(event: Event) => {
              this.note = (event.target as HTMLInputElement).value
            }} /></label></div></details>
          ${this.message ? html`<p class="message" role="status">${this.message}</p>` : ''}
        </section>
      </main>
    `
  }
}
