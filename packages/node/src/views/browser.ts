import { LitElement, css, html } from 'lit'
import { customElement, state } from 'lit/decorators.js'
import { viewPolish } from './view-polish.js'

type GatewayOwners = {fresh:boolean;owners:string[];total:number}
type BrowserState = { peerId: string; active: boolean; url: string; width: number; height: number; mode: string; gateways:GatewayOwners }
type BrowserInput = { kind: 'click'; x: number; y: number } | { kind: 'scroll'; x: number; y: number; deltaX: number; deltaY: number } | { kind: 'text'; text: string } | { kind: 'key'; key: string }
type Pairing = { origin: string; token: string; link: string }
const peerId = /^pq-peer1:[0-9a-f]{128}$/
const peerAlias = /^(?:peer|pq-peer1):[0-9a-f]{128}$/
const canonicalPeer = (value:string) => peerAlias.test(value) ? value.replace(/^peer:/,'pq-peer1:') : undefined
const displayPeer = (value:string) => peerId.test(value) ? value.replace(/^pq-peer1:/,'peer:') : ''
const gatewayWallet = /^lfc:[1-9A-HJ-NP-Za-km-z]{1,72}$/
const specialKeys = new Set(['Enter', 'Backspace', 'Delete', 'Tab', 'Escape', 'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'Home', 'End', 'PageUp', 'PageDown'])
const clamp = (n: number, min: number, max: number) => Math.min(max, Math.max(min, n))
const wait = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))

export function parseBrowserPairing(value: string): Pairing | undefined {
  const match = /^http:\/\/127\.0\.0\.1:([1-9][0-9]{0,4})\/#([A-Za-z0-9_-]{43})$/.exec(value.trim())
  if (!match || Number(match[1]) > 65535) return
  return { origin: `http://127.0.0.1:${match[1]}`, token: match[2], link: match[0] }
}
function httpsAddress(value: string): string | undefined {
  if (typeof value !== 'string' || value.length > 2048) return
  try {
    const url = new URL(value.trim())
    if (url.protocol !== 'https:' || !url.hostname || url.username || url.password || (url.port && url.port !== '443')) return
    return url.href
  } catch { return }
}
function parseState(value: unknown): BrowserState {
  const v = value as BrowserState
  if (!v || typeof v !== 'object' || !peerId.test(v.peerId) || typeof v.active !== 'boolean' || typeof v.url !== 'string' || v.url.length > 2048 || !Number.isInteger(v.width) || !Number.isInteger(v.height) || v.width < 0 || v.height < 0 || v.width > 1280 || v.height > 900 || (v.active && (v.width < 320 || v.height < 240))) throw Error('Invalid local browser state')
  if (!['inactive','exit','client'].includes(v.mode)) throw Error('Invalid local browser mode')
  const g=v.gateways
  const gateways:GatewayOwners=g?.fresh===true&&Array.isArray(g.owners)&&g.owners.length<=20&&g.owners.every(o=>typeof o==='string'&&gatewayWallet.test(o))&&new Set(g.owners).size===g.owners.length&&Number.isSafeInteger(g.total)&&g.total>=g.owners.length
    ?{fresh:true,owners:g.owners,total:g.total}:{fresh:false,owners:[],total:0}
  return { peerId: v.peerId, active: v.active, url: httpsAddress(v.url) ?? '', width: v.width, height: v.height, mode: v.mode, gateways }
}
async function boundedBody(response: Response, max: number): Promise<Uint8Array> {
  const length = response.headers.get('content-length')
  if (length && Number(length) > max) throw Error('Local response too large')
  const reader = response.body?.getReader()
  if (!reader) throw Error('Missing local response')
  const chunks: Uint8Array[] = []
  let size = 0
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      size += value.byteLength
      if (size > max) { await reader.cancel(); throw Error('Local response too large') }
      chunks.push(value)
    }
  } finally { reader.releaseLock() }
  const out = new Uint8Array(size)
  let offset = 0
  for (const chunk of chunks) { out.set(chunk, offset); offset += chunk.byteLength }
  return out
}

@customElement('browser-view')
export class BrowserView extends LitElement {
  @state() accessor paired = false
  @state() accessor connecting = false
  @state() accessor busy = false
  @state() accessor gateway = ''
  @state() accessor starting = false
  @state() accessor cancelling = false
  #selectedCertified = ''
  @state() accessor address = 'https://example.com'
  @state() accessor remote: BrowserState | null = null
  @state() accessor frame = ''
  @state() accessor message = ''
  @state() accessor error = ''
  @state() accessor localFallback = false
  #pair: Pairing | null = null
  #abort: AbortController | null = null
  #pollTimer: ReturnType<typeof setTimeout> | null = null
  #epoch = 0
  #frameEpoch = 0
  #inputs: BrowserInput[] = []
  #inputRunning = false
  #frames = 0
  #polling = false
  #lastFrameAt = 0
  #touch: { id: number; x: number; y: number; moved: boolean } | null = null
  #lastTouch = 0

  static styles = [viewPolish, css`
    :host { width:100%; min-width:0; display:block; }
    .browser-main { max-width: 1440px; margin:0 auto; padding:24px; box-sizing:border-box; display:grid; gap:16px; }
    .browser-header { display:flex; align-items:center; justify-content:space-between; gap:12px; flex-wrap:wrap; }
    .browser-header h1 { margin:0 0 6px; font-size:clamp(23px,3vw,34px); }
    .browser-header p, .muted { color:var(--md-sys-color-on-surface-variant,#c5c6cf); margin:0; font-size:13px; }
    .connection-card { display:grid; gap:12px; padding:20px; }
    .connection-card h2 {margin:0;font-size:17px;}
    .control-row { display:flex; gap:8px; align-items:end; min-width:0; }
    .control-row:has(#certified-gateways){flex-wrap:wrap;}
    .control-row:has(#certified-gateways) .manual,.control-row:has(#certified-gateways) .muted{flex-basis:100%;}
    .control-row label {flex:1; min-width:0; font-size:12px; }
    .control-row select { width:100%;margin-top:5px;font:inherit;min-height:42px;border-radius:8px; }
    .manual {font-size:12px;min-width:0; }
    .manual input {width:100%;box-sizing:border-box;}
    .control-row input { margin:5px 0 0; box-sizing:border-box; width:100%; }
    .control-row button {flex:none; min-width:90px;}
    .status-line {font-size:12px; line-height:1.55; overflow-wrap:anywhere;}
    .window { overflow:hidden; min-width:0; border-radius:16px; border:1px solid var(--lfc-glass-border,#51474e); background:var(--md-sys-color-surface-container,#171619); }
    .toolbar {display:flex; align-items:center; gap:6px; padding:10px; background:var(--md-sys-color-surface-container-high,#24242b); border-bottom:1px solid var(--lfc-glass-border,#51474e); min-width:0; }
    .toolbar button {min-width:40px;padding:8px;flex:none; font-size:18px; line-height:1; }
    .toolbar .go {font-size:13px;min-width:44px;}
    .address-bar {flex:1;min-width:0;display:flex;gap:6px; align-items:center;}
    .address-bar input {margin:0; box-sizing:border-box; min-width:0; padding:10px; flex:1; }
    .viewport {min-height:clamp(230px,45vh,560px); display:grid; place-items:center; background:#101116; outline-offset:-4px; overflow:hidden; position:relative; }
    .viewport.focused {outline:1px solid var(--md-sys-color-primary,#8dbbff);}
    .viewport img {display:block;max-width:100%;width:100%;height:auto;object-fit:contain;touch-action:none;cursor:crosshair;user-select:none;-webkit-user-drag:none;}
    .placeholder {text-align:center;max-width:35ch;padding:28px;display:grid;gap:10px;color:#c5c8d1;}
    .placeholder strong{color:#f3f5fc;font-size:20px;}
    .placeholder svg{width:64px;height:64px;margin:auto;color:#8dbbff;}
    .toolbar-footer {padding:8px 12px; display:flex; gap:8px;align-items:center;justify-content:space-between;flex-wrap:wrap;font-size:12px;color:var(--md-sys-color-on-surface-variant,#c5c6cf);}
    .mobile-input {display:flex;gap:8px;padding:8px 12px 12px;align-items:center;}
    .mobile-input input{flex:1;margin:0;min-width:0;box-sizing:border-box;}
    .error {margin:0;}
    .peer {display:block;font:10px monospace;overflow-wrap:anywhere;color:var(--md-sys-color-on-surface-variant,#c5c6cf);}
    .warning {font-size:12px;line-height:1.5;color:var(--md-sys-color-on-surface-variant,#c5c6cf);}
    @media(max-width:600px){.browser-main{padding:10px;gap:12px}.connection-card{padding:14px}.control-row{flex-wrap:wrap}.control-row button{width:100%;}.toolbar{gap:4px;padding:6px;flex-wrap:wrap}.toolbar button{min-width:34px}.address-bar{flex-basis:100%}.viewport{min-height:220px}.mobile-input{padding:6px}.browser-header p{font-size:12px;}}
  `]

  disconnectedCallback() { this.#forget(); super.disconnectedCallback() }
  #forget() {
    ++this.#epoch; ++this.#frameEpoch
    this.#abort?.abort(); this.#abort = null; this.#frames = 0; this.#lastFrameAt = 0; this.#touch = null
    if (this.#pollTimer) clearTimeout(this.#pollTimer)
    this.#pollTimer = null; this.#pair = null; this.#inputs = []; this.#inputRunning = false
    this.paired = false; this.connecting = false; this.busy = false; this.starting=false; this.cancelling=false; this.#selectedCertified='';this.gateway=''; this.remote = null; this.localFallback = false
    this.#clearFrame()
    const input = this.renderRoot?.querySelector<HTMLInputElement>('#pairing')
    if (input) input.value = ''
    const text = this.renderRoot?.querySelector<HTMLInputElement>('#browser-text')
    if (text) text.value = ''
  }
  #clearFrame() { if (this.frame) URL.revokeObjectURL(this.frame); this.frame = '' }
  async #request(op: string, body: object = {}, frame = false): Promise<BrowserState | Blob> {
    const pair = this.#pair, controller = this.#abort
    if (!pair || !controller || controller.signal.aborted) throw Error('Not paired')
    const request = new AbortController()
    const abort = () => request.abort()
    controller.signal.addEventListener('abort', abort, { once: true })
    const timeout = setTimeout(abort, frame ? 7000 : op === 'start' || op === 'stop' ? 65000 : 35000)
    try {
      const response = await fetch(`${pair.origin}/api/${op}`, { method:'POST', headers: { Authorization:`Bearer ${pair.token}`, 'Content-Type':'application/json' }, body:JSON.stringify(body), mode:'cors', credentials:'omit', cache:'no-store', redirect:'error', referrerPolicy:'no-referrer', signal:request.signal })
      if (!response.ok) throw Error('Local request rejected')
      const type = response.headers.get('content-type')?.split(';')[0].trim().toLowerCase()
      if (frame) {
        if (type !== 'image/jpeg') throw Error('Invalid frame')
        const bytes = await boundedBody(response, 512 * 1024)
        if (bytes.length < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8 || bytes.at(-2) !== 0xff || bytes.at(-1) !== 0xd9) throw Error('Invalid JPEG')
        return new Blob([bytes.buffer as ArrayBuffer], {type:'image/jpeg'})
      }
      if (type !== 'application/json') throw Error('Invalid response')
      return parseState(JSON.parse(new TextDecoder().decode(await boundedBody(response, 4096))))
    } finally { clearTimeout(timeout); controller.signal.removeEventListener('abort', abort) }
  }
  #apply(value: BrowserState, forceAddress = false) {
    const changed = this.remote?.url !== value.url
    this.remote = value
    const list=value.gateways
    if(!value.active){
      if(this.#selectedCertified&&(!list.fresh||!list.owners.includes(this.#selectedCertified))){if(this.gateway===this.#selectedCertified)this.gateway='';this.#selectedCertified=''}
      if(!this.gateway&&list.fresh&&list.total===1&&list.owners.length===1){this.gateway=list.owners[0];this.#selectedCertified=this.gateway}
    }
    if (value.url && (forceAddress || (changed && this.shadowRoot?.activeElement?.id !== 'browser-address'))) this.address = value.url
    if (!value.active) { this.#clearFrame(); this.#inputs = []; ++this.#frameEpoch }
  }
  async #connect(event: Event) {
    event.preventDefault()
    if (this.connecting || this.paired) return
    const input = this.renderRoot.querySelector<HTMLInputElement>('#pairing')!
    const pair = parseBrowserPairing(input.value)
    if (!pair) { this.error = 'Paste the complete loopback pairing link from the private pairing file shown by the local node.'; return }
    this.#forget(); this.#pair = pair; input.value = ''; this.#abort = new AbortController()
    const epoch = this.#epoch
    this.connecting = true; this.error = ''; this.message = 'Pairing with the running native node…'
    try {
      const value = await this.#request('pair') as BrowserState
      if (epoch !== this.#epoch) return
      this.#apply(value, true); this.paired = true; this.message = 'Local node paired.'
      this.#schedulePoll(0)
    } catch { if (epoch === this.#epoch) { this.error = 'Could not pair. Check that the local node is running and the pairing link is current. The browser may also block local requests.'; this.message = ''; this.localFallback = true } }
    finally { if (epoch === this.#epoch) this.connecting = false }
  }
  #openCompanion() { if (this.#pair) window.open(this.#pair.link, '_blank', 'noopener,noreferrer') }
  async #control(op: string, body: object = {}, success = '') {
    if (!this.paired || this.busy) return
    const epoch = this.#epoch
    this.busy = true; this.error = ''; this.#inputs = []; ++this.#frameEpoch
    if(op==='start'){this.starting=true;this.cancelling=false;this.message='Finding and authenticating the gateway. The first connection can take a moment…'}
    try {
      const value = await this.#request(op, body) as BrowserState
      if (epoch !== this.#epoch || this.cancelling) return
      this.#apply(value, true); this.message = success
    } catch { if (epoch === this.#epoch && !this.cancelling) this.error = 'The local node did not complete that action. Check the node and gateway invitation; there is no direct browsing fallback.' }
    finally { if (epoch === this.#epoch && !this.cancelling) { this.starting=false;this.busy = false; this.#schedulePoll(0) } }
  }
  async #cancelStart(){
    if(!this.starting||this.cancelling)return
    this.cancelling=true;this.message='Cancelling the connection…'
    const epoch=this.#epoch
    try{const value=await this.#request('stop') as BrowserState;if(epoch===this.#epoch){this.#apply(value,true);this.message='Connection cancelled.'}}
    catch{if(epoch===this.#epoch)this.error='Cancellation could not be confirmed. Retry Stop or close the local node.'}
    finally{if(epoch===this.#epoch){this.starting=false;this.cancelling=false;this.busy=false;this.#schedulePoll(0)}}
  }
  #chooseGateway(event:Event){
    const value=(event.target as HTMLSelectElement).value
    if(value&&this.remote?.gateways.fresh&&this.remote.gateways.owners.includes(value)){this.gateway=value;this.#selectedCertified=value}
    else if(!value){this.gateway='';this.#selectedCertified=''}
  }
  #start(event: Event) {
    event.preventDefault()
    const entered = this.gateway.trim(), gateway = canonicalPeer(entered)??entered, url = httpsAddress(this.address)
    if (!peerId.test(gateway) && !gatewayWallet.test(gateway)) { this.error = 'Enter the registered gateway wallet address or invited static peer ID.'; return }
    if(this.#selectedCertified&&(!this.remote?.gateways.fresh||!this.remote.gateways.owners.includes(this.#selectedCertified))){this.error='That gateway grant is no longer certified. Select an available gateway.';return}
    if (!url) { this.error = 'Enter an HTTPS website address.'; return }
    const width = Math.round(clamp(this.clientWidth - 48, 360, 1280)), height = clamp(Math.round(width * .67), 480, 850)
    void this.#control('start', {gateway,url,width,height}, 'Local browser running through the invited gateway.')
  }
  #navigate(event: Event) {
    event.preventDefault()
    const url = httpsAddress(this.address)
    if (!url) { this.error = 'Only HTTPS website addresses without embedded credentials are accepted.'; return }
    if (this.remote?.active) void this.#control('navigate', {url})
  }
  async #disconnect() {
    if (this.busy) return
    if (this.remote?.active) await this.#control('stop')
    this.#forget(); this.error = ''; this.message = 'Local pairing cleared.'
  }
  #schedulePoll(ms = 550) {
    if (!this.isConnected || !this.paired) return
    if (this.#pollTimer) clearTimeout(this.#pollTimer)
    this.#pollTimer = setTimeout(() => { this.#pollTimer = null; void this.#poll() }, ms)
  }
  async #poll() {
    const epoch = this.#epoch, frameEpoch = this.#frameEpoch
    if (!this.paired || this.busy || document.hidden || this.#polling) { this.#schedulePoll(); return }
    this.#polling = true
    try {
      if (this.remote?.active && performance.now() - this.#lastFrameAt >= 500) {
        this.#lastFrameAt = performance.now()
        const blob = await this.#request('frame', {}, true) as Blob
        if (epoch !== this.#epoch || frameEpoch !== this.#frameEpoch || this.busy) return
        const next = URL.createObjectURL(blob)
        this.#clearFrame(); this.frame = next
      }
      if (++this.#frames % 4 === 0 || !this.remote?.active) {
        const value = await this.#request('state') as BrowserState
        if (epoch === this.#epoch && frameEpoch === this.#frameEpoch && !this.busy) this.#apply(value)
      }
    } catch { if (epoch === this.#epoch && frameEpoch === this.#frameEpoch) { this.error = 'Local browser connection interrupted. Check the running node; no direct fallback is used.'; this.#clearFrame() } }
    finally { this.#polling = false; if (epoch === this.#epoch) this.#schedulePoll() }
  }
  #queue(input: BrowserInput) {
    if (!this.remote?.active || !this.paired || this.busy || this.#inputs.length >= 24) return
    const last = this.#inputs.at(-1)
    if (input.kind === 'text' && last?.kind === 'text' && last.text.length + input.text.length <= 128) last.text += input.text
    else this.#inputs.push(input)
    if (!this.#inputRunning) void this.#drainInputs()
  }
  async #drainInputs() {
    const epoch = this.#epoch, frameEpoch = this.#frameEpoch
    this.#inputRunning = true
    try {
      while (epoch === this.#epoch && frameEpoch === this.#frameEpoch && this.remote?.active && !this.busy && this.#inputs.length) {
        const value = await this.#request('input', this.#inputs.shift()!) as BrowserState
        if (epoch !== this.#epoch || frameEpoch !== this.#frameEpoch) break
        this.#apply(value)
        await wait(125)
      }
    } catch { if (epoch === this.#epoch) { this.error = 'Browser input was rejected or the connection closed.'; this.#inputs = [] } }
    finally { if (epoch === this.#epoch) { this.#inputRunning = false; if (this.#inputs.length && !this.busy) void this.#drainInputs() } }
  }
  #point(event: MouseEvent | WheelEvent) {
    const img = event.currentTarget as HTMLImageElement, rect = img.getBoundingClientRect(), view = this.remote
    if (!view?.active || !rect.width || !rect.height) return
    return {x: clamp(Math.floor((event.clientX - rect.left) / rect.width * view.width), 0, view.width-1), y: clamp(Math.floor((event.clientY - rect.top) / rect.height * view.height), 0, view.height-1)}
  }
  #click(event: MouseEvent) { if (performance.now() - this.#lastTouch < 500) return; const point = this.#point(event); if (!point) return; this.renderRoot.querySelector<HTMLElement>('#browser-viewport')?.focus(); this.#queue({kind:'click',...point}) }
  #touchDown(event: PointerEvent) {
    if (event.pointerType !== 'touch' || !this.remote?.active || this.busy) return
    event.preventDefault(); (event.currentTarget as HTMLElement).setPointerCapture(event.pointerId)
    this.#touch = { id:event.pointerId, x:event.clientX, y:event.clientY, moved:false }
  }
  #touchMove(event: PointerEvent) {
    const touch=this.#touch,point=this.#point(event),view=this.remote
    if (!touch || touch.id!==event.pointerId || !point || !view?.active) return
    event.preventDefault()
    const rect=(event.currentTarget as HTMLElement).getBoundingClientRect()
    const dx=touch.x-event.clientX,dy=touch.y-event.clientY
    if (!touch.moved && Math.abs(dx)+Math.abs(dy)<8) return
    touch.moved=true;touch.x=event.clientX;touch.y=event.clientY
    this.#queue({kind:'scroll',...point,deltaX:Math.round(clamp(dx*view.width/rect.width,-600,600)),deltaY:Math.round(clamp(dy*view.height/rect.height,-600,600))})
  }
  #touchUp(event: PointerEvent) {
    if(this.#touch?.id!==event.pointerId)return
    const moved=this.#touch.moved;this.#touch=null;this.#lastTouch=performance.now();event.preventDefault()
    const point=this.#point(event);if(!moved&&point)this.#queue({kind:'click',...point})
  }
  #wheel(event: WheelEvent) { const point = this.#point(event); if (!point || !this.remote?.active || this.busy) return; event.preventDefault(); const mult = event.deltaMode === 1 ? 24 : event.deltaMode === 2 ? 300 : 1; this.#queue({kind:'scroll',...point,deltaX:Math.round(clamp(event.deltaX*mult,-600,600)),deltaY:Math.round(clamp(event.deltaY*mult,-600,600))}) }
  #key(event: KeyboardEvent) {
    if (!this.remote?.active || this.busy || event.ctrlKey || event.metaKey || event.altKey || event.isComposing) return
    if (specialKeys.has(event.key)) { event.preventDefault(); this.#queue({kind:'key',key:event.key}) }
    else if (Array.from(event.key).length === 1) { event.preventDefault(); this.#queue({kind:'text',text:event.key}) }
  }
  #text(event: Event) {
    event.preventDefault()
    const input = this.renderRoot.querySelector<HTMLInputElement>('#browser-text')!
    const text = input.value.slice(0,128); input.value = ''
    if (text) this.#queue({kind:'text',text})
  }
  render() {
    const active = Boolean(this.remote?.active), locked = !this.paired || this.busy || !active
    return html`<main class="browser-main">
      <header class="browser-header"><div><h1>Browser</h1><p>Browse HTTPS websites through your invited gateway, using your own local node.</p></div><span class="badge" role="status">${active?'● Browser running':this.paired?'● Node paired':'○ Not paired'}</span></header>
      <section class="card connection-card">
        <h2>Local node connection</h2>
        ${!this.paired?html`<p class="muted">Start your native node with <code>leofcoin node --gateway-ui</code> then open the private pairing file path shown in your terminal and paste its pairingUrl here. Never share that link.</p>
          <form class="control-row" @submit=${this.#connect}><label>Pairing link<input id="pairing" type="password" autocomplete="off" autocapitalize="off" spellcheck="false" placeholder="http://127.0.0.1:…/#…" ?disabled=${this.connecting}></label><button ?disabled=${this.connecting}>${this.connecting?'Connecting…':'Connect node'}</button></form>
          ${this.localFallback?html`<button class="secondary" @click=${this.#openCompanion}>Open local browser companion ↗</button>`:''}`:html`
          <form class="control-row" @submit=${this.#start}><label>Available gateways
           <select id="certified-gateways" .value=${this.#selectedCertified} @change=${this.#chooseGateway} ?disabled=${active||this.busy||!this.remote?.gateways.fresh}><option value="">${!this.remote?.gateways.fresh?'Waiting for certified gateways…':this.remote.gateways.owners.length?'Choose a gateway':'No current wallet grants'}</option>${(this.remote?.gateways.owners??[]).map(owner=>html`<option value=${owner} title=${owner} ?selected=${owner===this.#selectedCertified}>${owner.slice(0,13)}…${owner.slice(-8)}</option>`)}</select>
           </label><button ?disabled=${active||this.busy||!this.gateway}>Start browser</button><button type="button" class="secondary" ?disabled=${this.starting?this.cancelling:!active||this.busy} @click=${()=>this.starting?this.#cancelStart():this.#control('stop',{},'Browser stopped.')}>${this.starting?'Cancel':'Stop'}</button><button type="button" class="secondary" ?disabled=${this.busy} @click=${this.#disconnect}>Disconnect</button>

           <p class="muted">${this.remote?.gateways.fresh?(this.remote.gateways.total>this.remote.gateways.owners.length?'More grants exist; enter the registered wallet manually below.':'Only current certified grants for your wallet are shown.'):'Waiting for the local node to certify current gateway access. Static invitations still work.'}</p>
           <details class="manual" ?open=${!this.remote?.gateways.owners.length||Boolean(this.gateway&&!this.#selectedCertified)}><summary>Manual wallet or static invitation (optional)</summary><div class="peer">Your static peer ID: ${displayPeer(this.remote?.peerId??'')}</div><input id="gateway-id" type="text" aria-label="Manual gateway wallet or static peer ID" autocomplete="off" autocapitalize="off" spellcheck="false" maxlength="137" placeholder="lfc:… or peer:…" .value=${this.#selectedCertified?'':this.gateway} @input=${(e:Event)=>{this.#selectedCertified='';this.gateway=(e.target as HTMLInputElement).value}} ?disabled=${active||this.busy}></details></form>`}
        <p class="warning">HTTPS only · authenticated gateway · no direct fallback. The page renders in your local Chromium process, not at the exit gateway. Pairing is kept in memory only. Use Stop before leaving this view.</p>
        ${this.message?html`<p class="status-line" role="status">${this.message}</p>`:''}${this.error?html`<p class="error" role="alert">${this.error}</p>`:''}
      </section>
      <section class="window" aria-label="Local gateway browser">
        <div class="toolbar"><button class="secondary" aria-label="Back" title="Back" ?disabled=${locked} @click=${()=>this.#control('back')}>←</button><button class="secondary" aria-label="Forward" title="Forward" ?disabled=${locked} @click=${()=>this.#control('forward')}>→</button><button class="secondary" aria-label="Reload" title="Reload" ?disabled=${locked} @click=${()=>this.#control('reload')}>↻</button>
          <form class="address-bar" @submit=${this.#navigate}><input id="browser-address" type="url" inputmode="url" autocomplete="off" spellcheck="false" autocapitalize="off" aria-label="Website address" placeholder="https://example.com" .value=${this.address} @input=${(e:Event)=>this.address=(e.target as HTMLInputElement).value} ?disabled=${!this.paired||this.busy}><button class="go" ?disabled=${locked}>Go</button></form>
        </div>
        <div class="viewport" id="browser-viewport" tabindex=${locked?-1:0} aria-label="Remote page, click to focus and type" @keydown=${this.#key}>
          ${active&&this.frame?html`<img id="browser-frame" src=${this.frame} alt="Live view of the website rendered on your local node" draggable="false" @click=${this.#click} @wheel=${this.#wheel} @pointerdown=${this.#touchDown} @pointermove=${this.#touchMove} @pointerup=${this.#touchUp} @pointercancel=${()=>{this.#touch=null}}>`:html`<div class="placeholder"><svg viewBox="0 0 64 64" fill="none" aria-hidden="true"><circle cx="32" cy="32" r="26" stroke="currentColor" stroke-width="2"/><ellipse cx="32" cy="32" rx="12" ry="26" stroke="currentColor" stroke-width="2"/><path d="M6 32h52M11 18h42M11 46h42" stroke="currentColor" stroke-width="2"/></svg><strong>${active?'Waiting for local browser frame':'Your browser is ready to connect'}</strong><span>${active?'The first frame will appear here.':'Pair your running native node and enter an invited gateway to begin.'}</span></div>`}
        </div>
        <div class="toolbar-footer"><span>${active?'Click the page to focus; scroll and type normally.':'Local Chromium · HTTPS gateway'}</span><span>${active?`${this.remote!.width} × ${this.remote!.height}`:'No page loaded'}</span></div>
        ${active?html`<form class="mobile-input" @submit=${this.#text}><input id="browser-text" type="password" autocomplete="off" autocapitalize="off" spellcheck="false" maxlength="128" aria-label="Type into the selected website field" placeholder="Type into the selected website field" ?disabled=${locked}><button class="secondary" ?disabled=${locked}>Send text</button></form>`:''}
      </section>
    </main>`
  }
}
