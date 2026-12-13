import { LitElement, html } from 'lit'
import { customElement, property, state } from 'lit/decorators.js'
import { viewHeader, viewIllustration, viewPolish, type IdentityAccount } from '../view-polish.js'
import { errorMessage } from '../../controllers/transfer.js'
import { formatShareableAddress } from '@leofcoin/lib/pq'

@customElement('identity-accounts')
export class IdentityAccounts extends LitElement {
  @property({ type: Array }) accessor accounts: IdentityAccount[] = []
  @property({ type: Boolean }) accessor expanded = false
  @state() accessor message = ''
  @state() accessor error = ''
  @state() accessor adding = false

  static styles = viewPolish

  async #copy(address: string) {
    this.error = ''
    this.message = ''
    try {
      await navigator.clipboard.writeText(formatShareableAddress(address))
      this.message = 'Address copied.'
    } catch (error) {
      this.error = `Could not copy address: ${errorMessage(error)}`
    }
  }

  async #add(event: SubmitEvent) {
    event.preventDefault()
    if (this.adding) return
    const input = this.shadowRoot!.querySelector<HTMLInputElement>('[name="account-name"]')!
    const name = input.value.trim()
    this.error = ''
    this.message = ''
    this.adding = true
    try {
      const shell = document.querySelector<HTMLElement & { addWalletAccount(name: string): Promise<void> }>('app-shell')
      if (!shell) throw new Error('Application shell is unavailable.')
      await shell.addWalletAccount(name)
      input.value = ''
      this.message = 'Account added. Select it from the wallet menu to use it.'
    } catch (error) {
      this.error = errorMessage(error)
    } finally {
      this.adding = false
    }
  }

  #address(label: string, address: string, name: string) {
    return html`<div class="address-row"><div><span class="muted">${label}</span><code>${formatShareableAddress(address)}</code></div>
      <button class="secondary" aria-label=${`Copy ${label.toLowerCase()} for ${name}`} @click=${() => this.#copy(address)}>Copy address</button></div>`
  }

  render() {
    const accounts = this.accounts ?? []
    const pq = accounts[0]?.[1]?.startsWith('lfc-pq1:')
    return html`<main>
      ${viewHeader('accounts', 'PUBLIC ADDRESSES', this.expanded ? 'Account details' : 'Your accounts', pq ? 'Use the checksummed payment address to receive LFC.' : 'Each account has external and internal addresses. Expand an account to explore and copy its public addresses.')}
      <section class="card">
        <div class="section-title"><h2>Wallet accounts</h2><span class="badge">${accounts.length}</span></div>
        ${accounts.length ? accounts.map(([name, external, internal], index) => html`<details ?open=${this.expanded}>
          <summary><span class="row"><span class="avatar" aria-hidden="true">${index + 1}</span><span class="row-info"><strong>${name}</strong><span class="muted">${pq ? 'PQ payment address' : 'External & internal addresses'}</span></span><span class="chevron" aria-hidden="true">›</span></span></summary>
          <div class="detail-body">
            ${this.#address(pq ? 'Payment address' : 'External address', external, name)}
            ${pq ? '' : this.#address('Internal address', internal, name)}
          </div>
        </details>`) : html`<div class="empty">${viewIllustration('accounts')}<h3>No accounts available</h3><p class="muted">Unlock your wallet to see its public addresses.</p></div>`}
        ${pq ? '' : html`<form @submit=${this.#add}>
          <label for="account-name">New account name</label>
          <input id="account-name" name="account-name" maxlength="64" required autocomplete="off" ?disabled=${this.adding || !accounts.length} />
          <button type="submit" ?disabled=${this.adding || !accounts.length}>${this.adding ? 'Adding account...' : 'Add account'}</button>
        </form>`}
        <p class="feedback" role="status">${this.message}</p>
        ${this.error ? html`<p class="error" role="alert">${this.error}</p>` : ''}
      </section>
      ${pq ? '' : html`<section class="card security-note"><h2>One wallet, multiple accounts</h2><p class="muted">Accounts use the same wallet backup and node. To restore additional accounts from a backup, add them again in the same order. Their names are stored only in this browser.</p><p class="muted">Switching wallet accounts does not change the running node's validator account. When the node restarts, it uses the selected account.</p></section>`}
    </main>`
  }
}
