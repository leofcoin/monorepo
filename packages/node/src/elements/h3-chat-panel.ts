import { LitElement, html, css } from 'lit'
import { customElement, property, state, query } from 'lit/decorators.js'
import { publicChainId } from '@leofcoin/lib/pq-h3-public-profile'
import { assertPqH3Address } from '@leofcoin/lib/pq-h3-address'
import { H3ChatSession, H3_CHAT_CERT_BYTES, H3_CHAT_MAX_MESSAGE_BYTES, verifyH3ChatCertificate } from '../controllers/pq-h3-chat.js'

interface Message { text: string; outgoing: boolean; timestamp: number }
interface Contact { address: string; certificate: Uint8Array; expires: number; messages: Message[]; draft: string }
const abbreviate = (address: string) => `${address.slice(0, 12)}…${address.slice(-6)}`

// Deliberately separate from the legacy network's chat transport. Only the
// existing H3 authenticated encryption and public device-certificate exchange
// are enabled here; there is no automatic delivery, storage, or crypto fallback.
@customElement('h3-chat-panel')
export class H3ChatPanel extends LitElement {
  @property({ type: String }) accessor account = ''
  @state() accessor active = false
  @state() accessor expires = 0
  @state() accessor busy = false
  @state() accessor error = ''
  @state() accessor status = ''
  @state() accessor contacts: Contact[] = []
  @state() accessor selected = ''
  @state() accessor showContact = false
  @state() accessor contactAddress = ''
  @state() accessor confirmed = false
  @state() accessor contactFile: File | undefined
  @state() accessor replyFile: File | undefined
  @query('#own-address') accessor addressInput: HTMLInputElement | undefined
  #session: H3ChatSession | undefined
  #revision = 0

  connectedCallback() {
    super.connectedCallback()
    globalThis.addEventListener('pagehide', this.#clear)
    globalThis.pubsub?.subscribe('identity-change', this.#clear)
  }
  disconnectedCallback() {
    globalThis.removeEventListener('pagehide', this.#clear)
    globalThis.pubsub?.unsubscribe('identity-change', this.#clear)
    this.#clear()
    super.disconnectedCallback()
  }
  protected updated(changed: Map<PropertyKey, unknown>) {
    if (changed.has('account') && changed.get('account') !== this.account) this.#clear()
    if (changed.has('contacts') || changed.has('selected')) {
      const log = this.shadowRoot?.querySelector('.messages')
      if (log) log.scrollTop = log.scrollHeight
    }
  }
  #clear = () => {
    this.#revision++
    this.#session?.destroy()
    this.#session = undefined
    this.active = false; this.expires = 0; this.busy = false
    this.contacts = []; this.selected = ''; this.showContact = false
    this.contactAddress = ''; this.confirmed = false; this.contactFile = undefined; this.replyFile = undefined
    this.error = ''; this.status = ''
  }
  #current(revision: number) {
    if (!this.isConnected || revision !== this.#revision) throw new Error('Chat session changed; start again.')
  }
  #run = async (action: (revision: number) => Promise<void> | void) => {
    if (this.busy) return
    this.busy = true; this.error = ''; this.status = ''
    const revision = this.#revision
    try { await action(revision) }
    catch (error) { if (revision === this.#revision) this.error = error instanceof Error ? error.message : 'Chat operation failed. Try again.' }
    finally { if (revision === this.#revision) this.busy = false }
  }
  #start = () => this.#run(revision => {
    if (!(globalThis.isSecureContext && window.top === window)) throw new Error('Open the trusted top-level node before starting chat.')
    assertPqH3Address(this.account)
    // Existing identity controller enforces the selected account and pinned
    // chain. The wallet object is not retained or exported by this component.
    const identity = (globalThis as any).identityController
    if (!identity || identity.network !== 'leofcoin:pq-research-h3') throw new Error('Unlock your wallet before starting chat.')
    const session = new H3ChatSession(identity.bindPqNode(publicChainId, this.account), publicChainId)
    try {
      this.#current(revision)
      const certificate = verifyH3ChatCertificate(session.certificate, publicChainId, this.account)
      this.#session = session; this.expires = certificate.expires; this.active = true; this.showContact = true
      this.status = 'Chat device created. Share your address and public certificate with the person you want to message.'
    } catch (error) { session.destroy(); throw error }
  })
  #end = () => {
    if (this.contacts.some(contact => contact.messages.length || contact.draft) && !window.confirm('End this chat session and clear all temporary messages and drafts?')) return
    this.#clear()
  }
  #download(bytes: Uint8Array, filename: string) {
    const url = URL.createObjectURL(new Blob([Uint8Array.from(bytes)], { type: 'application/octet-stream' }))
    const link = document.createElement('a'); link.href = url; link.download = filename
    try { link.click() } finally { setTimeout(() => URL.revokeObjectURL(url), 1000) }
  }
  #shareCertificate = () => this.#run(() => {
    if (!this.#session) throw new Error('Create a chat device first.')
    this.#download(this.#session.certificate, 'leofcoin-chat-certificate.bin')
    this.status = 'Public certificate downloaded. Share it together with your full address.'
  })
  #copyAddress = () => this.#run(async revision => {
    if (!this.active) throw new Error('Create a chat device first.')
    const address = this.account
    try {
      if (!navigator.clipboard) throw new Error('Clipboard unavailable')
      await navigator.clipboard.writeText(address)
      this.#current(revision)
      this.status = 'Full address copied.'
    } catch {
      this.#current(revision)
      this.addressInput?.focus(); this.addressInput?.select()
      this.status = 'Address selected. Copy it manually.'
    }
  })
  #read = async (file: File | undefined, max: number, exact = false) => {
    if (!file || file.size < 1 || file.size > max || exact && file.size !== max) throw new Error(exact ? 'Select a valid H3 public chat certificate (.bin).' : 'Select a bounded encrypted H3 message file (.bin).')
    return new Uint8Array(await file.arrayBuffer())
  }
  #addContact = (event: SubmitEvent) => {
    event.preventDefault()
    void this.#run(async revision => {
      if (!this.#session || !this.confirmed) throw new Error('Verify your contact’s address independently before adding them.')
      const address = this.contactAddress.trim(), file = this.contactFile
      assertPqH3Address(address)
      if (address === this.account) throw new Error('Enter another person’s H3 address.')
      const bytes = await this.#read(file, H3_CHAT_CERT_BYTES, true)
      this.#current(revision)
      const certificate = verifyH3ChatCertificate(bytes, publicChainId, address)
      const previous = this.contacts.find(contact => contact.address === address)
      if (!previous && this.contacts.length >= 32) throw new Error('This temporary session supports up to 32 contacts.')
      const contact: Contact = { address, certificate: bytes, expires: certificate.expires, messages: previous?.messages || [], draft: previous?.draft || '' }
      this.contacts = [...this.contacts.filter(item => item.address !== address), contact]
      this.selected = address; this.showContact = false; this.contactAddress = ''; this.contactFile = undefined; this.confirmed = false; this.replyFile = undefined
      this.status = 'Contact certificate verified against their address and this Leofcoin chain.'
    })
  }
  #select(address: string) {
    if (this.busy) return
    this.selected = address; this.replyFile = undefined; this.showContact = false; this.error = ''; this.status = ''
    const input = this.shadowRoot?.querySelector<HTMLInputElement>('#reply-file'); if (input) input.value = ''
  }
  #changeContact(address: string, change: (contact: Contact) => Contact) {
    this.contacts = this.contacts.map(contact => contact.address === address ? change(contact) : contact)
  }
  #addMessage(address: string, message: Message) {
    this.#changeContact(address, contact => ({ ...contact, messages: [...contact.messages, message].slice(-100) }))
  }
  #encrypt = (event: SubmitEvent) => {
    event.preventDefault()
    void this.#run(async revision => {
      const contact = this.contacts.find(item => item.address === this.selected), session = this.#session
      if (!session || !contact || !contact.draft.trim()) throw new Error('Choose a verified contact and write a message.')
      const text = contact.draft
      const bytes = await session.seal(contact.certificate, contact.address, text)
      this.#current(revision)
      this.#download(bytes, `leofcoin-encrypted-message-${Date.now()}.bin`)
      this.#addMessage(contact.address, { text, outgoing: true, timestamp: Date.now() })
      this.#changeContact(contact.address, item => ({ ...item, draft: '' }))
      this.status = 'Encrypted file downloaded. Share the file with your contact. It has not been sent or delivered automatically.'
    })
  }
  #decrypt = (event: SubmitEvent) => {
    event.preventDefault()
    void this.#run(async revision => {
      const contact = this.contacts.find(item => item.address === this.selected), session = this.#session
      if (!session || !contact) throw new Error('Choose the contact who sent the encrypted message.')
      const bytes = await this.#read(this.replyFile, H3_CHAT_MAX_MESSAGE_BYTES)
      this.#current(revision)
      const message = await session.open(contact.certificate, contact.address, bytes)
      this.#current(revision)
      this.#addMessage(contact.address, { text: message.message, timestamp: message.timestamp, outgoing: false })
      this.replyFile = undefined
      const input = this.shadowRoot?.querySelector<HTMLInputElement>('#reply-file'); if (input) input.value = ''
      this.status = 'Message decrypted and sender signature verified.'
    })
  }

  static styles = css`
    :host { display: block; min-width: 0; min-height: 0; overflow: auto; color: var(--md-sys-color-on-surface,#eceef4);
      --border: var(--lfc-glass-border,#363941); --surface: var(--lfc-glass-surface,#20242b); --accent: var(--md-sys-color-primary,#8dbbff); --muted: var(--md-sys-color-on-surface-variant,#aeb6c6); }
    *, *::before, *::after { box-sizing: border-box; }
    h1,h2,h3,p { margin: 0; } h1 { font-size: clamp(24px, 3vw, 32px); letter-spacing: -.03em; } h2 { font-size: 17px; } h3 { font-size: 14px; }
    main { display: grid; gap: 14px; max-width: 1100px; margin: auto; padding: 2px; min-width: 0; }
    header.page-header { display: flex; align-items: flex-start; justify-content: space-between; gap: 12px; flex-wrap: wrap; }
    .badge { display: inline-block; font-size: 11px; color: var(--accent); background: color-mix(in srgb,var(--accent) 13%,transparent); padding: 6px 9px; border-radius: 7px; margin-bottom: 6px; }
    .card { display: grid; gap: 12px; min-width: 0; padding: 16px; border: 1px solid var(--border); border-radius: 16px; background: var(--surface); }
    .muted,.feedback { color: var(--muted); font-size: 13px; overflow-wrap: anywhere; line-height: 1.5; }
    .warning { border-left: 3px solid var(--accent); }
    .error { color: var(--md-sys-color-error,#ffb4ab); overflow-wrap: anywhere; }
    button,input,textarea { font: inherit; color: inherit; min-width: 0; }
    button { display: inline-flex; align-items: center; justify-content: center; gap: 6px; border: 1px solid var(--border); border-radius: 10px; padding: 10px 12px; min-height: 44px; cursor: pointer; background: transparent; font-size: 13px; }
    button:not(:disabled):hover { background: color-mix(in srgb,var(--accent) 10%,transparent); }
    button:disabled { opacity: .46; cursor: default; }
    .primary { color: var(--md-sys-color-on-primary,#142b49); background: var(--accent); border-color: transparent; font-weight: 700; }
    .primary:not(:disabled):hover { background: var(--accent); filter: brightness(1.08); }
    :focus-visible { outline: 2px solid var(--accent); outline-offset: 3px; }
    .actions { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; }
    .address-row { display: flex; gap: 8px; min-width: 0; } .address-row input { flex: 1; }
    input:not([type=checkbox]),textarea { width: 100%; max-width: 100%; background: transparent; border: 1px solid var(--border); border-radius: 9px; padding: 10px 11px; font-size: 14px; }
    input[type=file] { min-height: 44px; } textarea { min-height: 76px; resize: vertical; }
    label { display: grid; gap: 6px; font-size: 13px; color: var(--muted); }
    .confirmation { display: flex; gap: 10px; align-items: flex-start; line-height: 1.5; } .confirmation input { flex-shrink: 0; margin-top: 3px; accent-color: var(--accent); }
    .workspace { display: grid; grid-template-columns: minmax(195px, 245px) minmax(0, 1fr); gap: 12px; min-width: 0; }
    .contacts { align-content: start; }.contacts button { justify-content: flex-start; overflow-wrap: anywhere; text-align: left; }.contacts button[aria-current=true] { border-color: var(--accent); background: color-mix(in srgb,var(--accent) 14%,transparent); }
    .conversation { display: flex; flex-direction: column; min-width: 0; gap: 12px; }
    .messages { min-height: 125px; max-height: min(34dvh, 360px); overflow: auto; display: flex; flex-direction: column; gap: 8px; border: 1px solid var(--border); border-radius: 12px; padding: 12px; }
    .message { align-self: flex-start; width: fit-content; max-width: 87%; background: color-mix(in srgb,var(--accent) 7%,var(--surface)); border-radius: 12px 12px 12px 3px; padding: 10px 12px; overflow-wrap: anywhere; }
    .message.outgoing { align-self: flex-end; background: color-mix(in srgb,var(--accent) 17%,var(--surface)); border-radius: 12px 12px 3px 12px; }
    .message p { white-space: pre-wrap; font-size: 14px; line-height: 1.5; }
    .message small { display: block; font-size: 10px; margin-top: 5px; color: var(--muted); }
    .composer,.incoming,.contact-form { display: grid; gap: 10px; min-width: 0; }
    .incoming { border-top: 1px solid var(--border); padding-top: 12px; }
    .address { overflow-wrap: anywhere; font-size: 12px; line-height: 1.5; color: var(--muted); }
    @media (max-width: 680px) { .workspace { grid-template-columns: minmax(0,1fr); } .address-row { flex-wrap: wrap; }.address-row input { flex-basis: 100%; }.card { padding: 13px; } .contacts { display: flex; flex-wrap: wrap; align-items: center; } .contacts h2,.contacts .muted { flex-basis: 100%; }.contacts button { min-width: 0; max-width: 100%; } .message { max-width: 93%; } }
  `

  render() {
    const contact = this.contacts.find(item => item.address === this.selected)
    return html`<main aria-label="H3 chat">
      <header class="page-header"><div><span class="badge">H3 · Offline encrypted file exchange</span><h1>Chat</h1></div>
        ${this.active ? html`<button type="button" @click=${this.#end}>End & clear session</button>` : ''}</header>
      <section class="card warning"><h2>Private messages, manually shared</h2><p class="muted">Public live chat and group Spaces are not enabled for H3 yet. Exchange encrypted message files with a verified contact using a channel you choose. This page never sends or stores a message automatically.</p></section>
      ${this.error ? html`<p class="feedback error" role="alert">${this.error}</p>` : ''}
      ${this.status ? html`<p class="feedback" role="status">${this.status}</p>` : ''}
      ${!this.active ? html`<section class="card"><h2>1. Create a temporary chat device</h2><p class="muted">Use your unlocked wallet to authorize a separate post-quantum messaging device. Your wallet keys and recovery phrase are not shared. The device expires within 24 hours; leaving Chat clears its keys and all temporary messages.</p>
        <div class="actions"><button class="primary" type="button" ?disabled=${this.busy || !this.account} @click=${this.#start}>Create chat device</button></div>
        ${!this.account ? html`<p class="muted">Unlock your wallet to get started.</p>` : ''}</section>` : html`
      <section class="card"><h2>Your chat device</h2><p class="muted">Expires ${new Date(this.expires).toLocaleString()} · temporary history only. Share both your exact address and the public certificate, not your wallet backup.</p>
        <label>Your complete H3 address<div class="address-row"><input id="own-address" readonly .value=${this.account} aria-label="Your H3 chat address"><button type="button" ?disabled=${this.busy} @click=${this.#copyAddress}>Copy address</button></div></label>
        <div class="actions"><button type="button" ?disabled=${this.busy} @click=${this.#shareCertificate}>Download public certificate (.bin)</button></div></section>
      <div class="workspace">
        <aside class="card contacts" aria-label="Contacts"><h2>Contacts</h2><button class="primary" type="button" ?disabled=${this.busy} @click=${() => {this.showContact = true;this.error = '';this.status = ''}}>+ Add contact</button>
          ${this.contacts.map(item => html`<button type="button" ?disabled=${this.busy} aria-current=${item.address === this.selected ? 'true' : 'false'} title=${item.address} @click=${() => this.#select(item.address)}>${abbreviate(item.address)}</button>`)}
          ${!this.contacts.length ? html`<p class="muted">Add the address and public chat certificate of the person you want to message.</p>` : ''}</aside>
        <section class="card conversation" aria-label="Conversation">
          ${this.showContact ? html`<form class="contact-form" @submit=${this.#addContact}><h2>Verify a contact</h2>
            <label>Contact's full H3 address<input maxlength="76" required .value=${this.contactAddress} spellcheck="false" autocomplete="off" @input=${(event: Event) => {this.contactAddress = (event.currentTarget as HTMLInputElement).value; this.confirmed = false}}></label>
            <label>Public chat certificate (.bin)<input type="file" accept=".bin,application/octet-stream" required @change=${(event: Event) => {this.contactFile = (event.currentTarget as HTMLInputElement).files?.[0]; this.confirmed = false}}></label>
            <label class="confirmation"><input type="checkbox" .checked=${this.confirmed} @change=${(event: Event) => this.confirmed = (event.currentTarget as HTMLInputElement).checked}>I confirmed this full address with my contact through a trusted channel.</label>
            <div class="actions"><button class="primary" type="submit" ?disabled=${this.busy || !this.confirmed || !this.contactAddress.trim() || !this.contactFile}>Verify & add contact</button><button type="button" ?disabled=${this.busy} @click=${() => {this.showContact = false; this.contactFile = undefined; this.contactAddress = ''; this.confirmed = false}}>Cancel</button></div></form>` : contact ? html`
            <div><h2>Conversation</h2><p class="address">${contact.address}</p><p class="muted">Certificate expires ${new Date(contact.expires).toLocaleString()}</p></div>
            <div class="messages" role="log" aria-label="Messages" aria-live="polite">${contact.messages.length ? contact.messages.map(message => html`<article class=${message.outgoing ? 'message outgoing' : 'message'}><p>${message.text}</p><small>${message.outgoing ? 'You · File downloaded, not delivered' : 'Received · Signature verified'} · ${new Date(message.timestamp).toLocaleTimeString([], { hour:'2-digit', minute:'2-digit' })}</small></article>`) : html`<p class="muted">No messages yet. Write an encrypted file or open one received from this contact.</p>`}</div>
            <form class="composer" @submit=${this.#encrypt}><label>Message<textarea rows="2" maxlength="4000" .value=${contact.draft} ?disabled=${this.busy} @input=${(event: Event) => this.#changeContact(contact.address,item => ({...item,draft:(event.currentTarget as HTMLTextAreaElement).value}))} placeholder="Write your private message…"></textarea></label>
              <div class="actions"><button class="primary" type="submit" ?disabled=${this.busy || !contact.draft.trim()}>Encrypt & download message</button><span class="muted">${contact.draft.length} / 4000</span></div></form>
            <form class="incoming" @submit=${this.#decrypt}><h3>Open an encrypted reply</h3><label>Message from this contact (.bin)<input id="reply-file" type="file" accept=".bin,application/octet-stream" ?disabled=${this.busy} @change=${(event: Event) => this.replyFile = (event.currentTarget as HTMLInputElement).files?.[0]}></label>
              <div class="actions"><button type="submit" ?disabled=${this.busy || !this.replyFile}>Verify & decrypt message</button></div></form>` : html`<h2>Choose or add a contact</h2><p class="muted">Start by verifying their address and temporary device certificate.</p>`}
        </section>
      </div>`}
    </main>`
  }
}
