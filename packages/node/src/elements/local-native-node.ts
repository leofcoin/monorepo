import { LitElement, html, css } from 'lit'
import { customElement, state } from 'lit/decorators.js'
import { publicChainId } from '@leofcoin/lib/pq-h3-public-profile'
import { nativePeerPairingState, subscribeNativePeerPairing, pairNativePeer, clearNativePeerPairing } from '../controllers/native-peer-pairing.js'

@customElement('local-native-node')
export class LocalNativeNode extends LitElement {
 @state() accessor paired=nativePeerPairingState()
 @state() accessor busy=false
 @state() accessor error=''
 #unsubscribe?:()=>void
 #abort?:AbortController
 connectedCallback(){super.connectedCallback();this.paired=nativePeerPairingState();this.#unsubscribe=subscribeNativePeerPairing(state=>{this.paired=state})}
 disconnectedCallback(){this.#abort?.abort();this.#unsubscribe?.();super.disconnectedCallback()}
 async #connect(event:SubmitEvent){
  event.preventDefault();event.stopPropagation()
  if(this.busy)return
  const input=this.renderRoot.querySelector<HTMLInputElement>('#native-pairing')!,value=input.value
  input.value='';this.error='';this.busy=true;this.#abort=new AbortController()
  try{await pairNativePeer(value,publicChainId,{signal:this.#abort.signal})}
  catch(e){this.error=e instanceof Error?e.message:'Could not pair with the local node.'}
  finally{this.busy=false;this.#abort=undefined}
 }
 static styles=css`
  :host{display:block;color:inherit;min-width:0}section{display:grid;gap:8px;min-width:0}h3,p{margin:0}h3{font-size:14px}p,label{font-size:12px;line-height:1.55}.muted{color:var(--md-sys-color-on-surface-variant,#aaa)}code{overflow-wrap:anywhere}form,.bar{display:flex;gap:8px;align-items:end;flex-wrap:wrap}label{flex:1;min-width:120px;display:grid;gap:4px}input,button{box-sizing:border-box;font:inherit;color:inherit;border:1px solid var(--lfc-glass-border,#51474e);border-radius:8px;padding:8px 10px;min-height:44px;background:var(--md-sys-color-surface-container-low,#1d1b20)}input{width:100%;min-width:0}button{cursor:pointer}button:disabled{opacity:.5;cursor:default}.error{color:var(--md-sys-color-error,#ffb4ab)}.badge{font-size:12px;color:var(--md-sys-color-primary,#9fc4ff)}@media(max-width:500px){form button{width:100%}}
 `
 render(){
  const {peerId,connection}=this.paired
  const status=connection==='fresh'?'Local native node · current certified tip':connection==='verified'?'Local native node · verified history, checking live quorum':connection==='connected'?'Connected to local native peer · synchronizing':'Waiting for the selected authenticated native peer'
  return html`<section aria-label="Local native node"><h3>Local native node</h3>
   ${peerId?html`<p class="badge" role="status">${status}</p><p class="muted"><code title=${'peer:'+peerId.slice('pq-peer1:'.length)}>${'peer:'+peerId.slice(9,21)+'…'+peerId.slice(-8)}</code></p><button @click=${()=>{clearNativePeerPairing();this.error=''}}>Use browser peers instead</button>`:
    html`<p class="muted">Run <code>leofcoin node --node-ui</code> and open its private pairing file. Paste its current pairingUrl to select that exact native node.</p><form @keydown=${(event:KeyboardEvent)=>event.stopPropagation()} @submit=${this.#connect}><label>Private pairing link<input id="native-pairing" type="password" spellcheck="false" autocomplete="off" placeholder="http://127.0.0.1:…/#…" required ?disabled=${this.busy}></label><button ?disabled=${this.busy}>${this.busy?'Connecting…':'Connect local node'}</button></form>`}
   <p class="muted">Your browser independently validates history and signs with its own wallet; signed transactions go to the network. No automatic history-source fallback while a native node is selected. Pairing is kept in memory; after refresh, use the newly issued link.</p>
   ${this.error?html`<p class="error" role="alert">${this.error} The local browser permission may also need approval.</p>`:''}</section>`
 }
}
