import { html, css, LiteElement, property, customElement, map } from '@vandeurenglenn/lite'
import { render } from 'lit-html'
import generateAccount from '@leofcoin/generate-account'
import IdentityController from '../controllers/identity.js'
import { bindWalletToNode } from '../controllers/wallet-bootstrap.js'
import { getBrowserTestnetResetFailure } from '../controllers/browser-testnet-reset.js'
import { acquireBrowserStorageLease } from '../controllers/browser-storage.js'
import { createBrowserNodeTabs, TAB_STORES } from '../controllers/browser-node-tabs.js'
import { createBrowserNodeFollower } from '../controllers/browser-node-follower.js'
import { discoverLocalNode } from '../controllers/public-explorer.js'
import { WalletPasskeys, passkeyError, walletIdentityFingerprint } from '../controllers/wallet-passkeys.js'
import { activeWalletProfile, addWalletProfile, listWalletProfiles, selectWalletProfile, walletProfileStore } from '../controllers/wallet-profiles.js'
import {
  assertNetworkAvailable,
  getExplorerSourcePreference,
  getSelectedNetwork,
  installNetworkStoreScope,
  setExplorerSourcePreference
} from '../network-selection.js'
import '@material/web/button/elevated-button.js'
import networks from '@leofcoin/networks'
import QrScanner from 'qr-scanner'
import { decrypt, encrypt } from '@leofcoin/identity-utils'
import base58 from '@vandeurenglenn/base58'
import type Client from '@leofcoin/endpoint-clients/direct'
import type Chain from '@leofcoin/chain/chain'
import Router from '../router.js'
import './../elements/hero.js'
import '@vandeurenglenn/lite-elements/button.js'
import '@vandeurenglenn/lite-elements/tabs.js'
import '@vandeurenglenn/lite-elements/pages.js'
import '@vandeurenglenn/lite-elements/tab.js'
import '@vandeurenglenn/flex-elements/wrap-between.js'

declare global {
  var client: Client
  var chain: Chain
}

type LocalNodeInfo = {
  endpoint: string
  network: string
  chainId: string
  synced: boolean
  tipIndex: number | bigint
  connectedPeers: number
}

@customElement('login-screen')
export class LoginScreen extends LiteElement {
  @property({ type: Boolean, reflect: true })
  accessor shown: boolean
  @property()
  accessor mnemonic: string
  @property({ type: Boolean })
  accessor hasWallet: boolean
  @property()
  accessor importing: boolean
  @property()
  accessor headline
  @property()
  accessor subline
  @property() accessor loginError = ''
  @property({ type: Boolean }) accessor busy = false
  @property({ type: Boolean }) accessor passkeyEnabled = false
  @property({ type: Array }) accessor wallets: Array<{ id: string; name: string }> = []
  @property({ type: String }) accessor selectedWalletId = 'legacy'
  @property() accessor explorerSourcePreference: 'local-first' | 'browser' = 'local-first'
  @property() accessor localNodeStatus: 'checking' | 'connected' | 'unavailable' | 'error' = 'unavailable'
  @property() accessor localNode: LocalNodeInfo | undefined
  @property() accessor localNodeError = ''
  #passkeyRequest: AbortController | undefined
  #localNodeProbe = 0

  @property()
  accessor decodedMnemonic: string
  @property({ type: Boolean })
  accessor mnemonicShowed: boolean

  @property({ type: Boolean })
  accessor passwordShowed: boolean

  #viewPassword: () => void

  disconnectedCallback() {
    this.#passkeyRequest?.abort()
    this.#localNodeProbe++
    this.shadowRoot.querySelector('input:focus')?.blur()
    super.disconnectedCallback()
  }

  async getIdentity() {
    if (!globalThis.walletStore) {
      if (!globalThis.LeofcoinStorage) {
        const storage = (await import('@leofcoin/storage')).default
        globalThis.LeofcoinStorage = globalThis.LeofcoinStorage || storage
      }
      globalThis.walletStore = new LeofcoinStorage('wallet')
    }
  }
  async _hasWallet() {
    const has = await (await this.#selectedStore()).has('identity')
    console.log(has)

    return has as boolean
  }

  get #pages() {
    return this.shadowRoot.querySelector('custom-pages')
  }
  #selectedStore() {
    return walletProfileStore(this.selectedWalletId)
  }
  #changeWallet = async (event: Event) => {
    if (this.busy) return
    this.busy = true
    this.loginError = ''
    const previous = this.selectedWalletId
    try {
      this.selectedWalletId = (event.target as HTMLSelectElement).value
      const input = this.shadowRoot?.querySelector<HTMLInputElement>('.wallet-password')
      if (!input) throw new Error('The wallet password field is unavailable. Reopen the login dialog.')
      input.value = ''
      this.passkeyEnabled = (await new WalletPasskeys({ store: await this.#selectedStore() }).status()).enabled
    } catch (error) {
      this.selectedWalletId = previous
      this.loginError = error instanceof Error ? error.message : String(error)
    } finally { this.busy = false }
  }

  _keydown(event: KeyboardEvent) {
    if (event.composedPath().some(element => (element as HTMLElement)?.classList?.contains('browse-explorer'))) return
    // Native buttons handle Enter themselves, including the passkey action.
    if (event.composedPath().some(element => element instanceof HTMLButtonElement)) return
    const { key } = event
    if (key === 'Enter' && !this.busy) {
      event.preventDefault()
      this.shadowRoot.querySelector(`[data-route-action="${this.hasWallet ? 'login' : 'create'}"]`)?.click()
    }
  }

  async requestLogin(hasWallet) {
    assertNetworkAvailable(getSelectedNetwork())
    this.addEventListener('keydown', this._keydown)
    this.shown = true
    this.loginError = ''
    this.explorerSourcePreference = getExplorerSourcePreference()
    this.localNodeStatus = 'checking'
    this.localNode = undefined
    this.localNodeError = ''
    const profiles = await listWalletProfiles()
    this.wallets = profiles.wallets
    this.selectedWalletId = activeWalletProfile() ?? profiles.selected
    this.hasWallet = await this._hasWallet()
    this.passkeyEnabled = this.hasWallet && (await new WalletPasskeys({ store: await this.#selectedStore() }).status()).enabled
    if (this.hasWallet) {
      this.headline = 'Welcome back!'
      this.subline = this.passkeyEnabled ? 'Use a passkey or your wallet password' : 'Enter password to unlock wallet'
    } else {
      this.headline = 'Welcome!'
      this.subline = 'Create a wallet or import one to continue'
    }
    await this.requestRender()
    void this.#probeLocalNode()
    return new Promise<void>((resolve) => {
      const onClick = async (event) => {
        const nodePreferenceTarget = event.composedPath().find((element: any) => element?.dataset?.nodePreference) as HTMLElement
        if (nodePreferenceTarget) {
          if (this.busy) return
          try {
            this.explorerSourcePreference = setExplorerSourcePreference(nodePreferenceTarget.dataset.nodePreference)
            this.loginError = ''
          } catch (error) {
            this.loginError = error instanceof Error ? error.message : String(error)
          }
          return
        }
        const probeTarget = event.composedPath().find((element: any) => element?.dataset?.probeLocalNode === 'true')
        if (probeTarget) {
          if (!this.busy) void this.#probeLocalNode()
          return
        }
        const target = event.composedPath().find((element: any) => element?.dataset?.routeAction) as HTMLElement
        const routeAction = target?.dataset.routeAction
        if (!['create', 'import', 'login', 'passkey'].includes(routeAction) || this.busy) return
        let password = this.shadowRoot.querySelector<HTMLInputElement>('.wallet-password').value
        try {
          assertNetworkAvailable(getSelectedNetwork())
          this.busy = true
          this.loginError = ''
          if (routeAction) {
            if ((routeAction === 'create' || routeAction === 'import') && password.length < 8)
              throw new Error('Use a password with at least 8 characters.')
            if (routeAction === 'passkey') {
              this.#passkeyRequest = new AbortController()
              const unlocked = await new WalletPasskeys({ store: await this.#selectedStore() }).unlock({ signal: this.#passkeyRequest.signal })
              password = unlocked.password
              unlocked.password = undefined
              await this.#handleLogin(password, unlocked.walletHash)
            }
            if (routeAction === 'create') await this.#handleCreate(password)
            if (routeAction === 'import') await this.#handleImport(password)
            if (routeAction === 'login') await this.#handleLogin(password)
            this.removeEventListener('click', onClick)
            resolve()
          }
        } catch (error) {
          this.loginError = routeAction === 'passkey' ? passkeyError(error) :
            error instanceof Error ? error.message : 'Could not unlock the wallet. Check your password or backup.'
        } finally {
          password = undefined
          this.#passkeyRequest = undefined
          this.busy = false
        }
      }
      this.addEventListener('click', onClick)
    })
  }

  #probeLocalNode = async () => {
    const probe = ++this.#localNodeProbe
    this.localNodeStatus = 'checking'
    this.localNode = undefined
    this.localNodeError = ''
    try {
      const localNode = await discoverLocalNode(assertNetworkAvailable(getSelectedNetwork()))
      if (probe !== this.#localNodeProbe) return
      this.localNode = localNode
      this.localNodeStatus = localNode ? 'connected' : 'unavailable'
    } catch (error) {
      if (probe !== this.#localNodeProbe) return
      this.localNodeStatus = 'error'
      this.localNodeError = error instanceof Error ? error.message : String(error)
    }
  }

  async requestPassword(hasWallet) {
    this.headline = 'Encrypt your backup'
    this.subline = 'Keep this password and the encrypted backup safely. Both are needed to restore.'
    this.shown = true
    await this.requestRender()
    this.#pages.select('backup')
    const section = this.shadowRoot.querySelector('[data-route="backup"]')
    const input = section.querySelector('input')
    input.focus()
    return new Promise((resolve) => {
      const button = section.querySelector('button')
      button.onclick = () => {
        if (input.value.length < 8) {
          this.loginError = 'Use a password with at least 8 characters.'
          return
        }
        const password = input.value
        input.value = ''
        input.blur()
        this.shown = false
        this.loginError = ''
        button.onclick = null
        resolve(password)
      }
    })
  }

  async #handleBeforeLogin(password) {
    assertNetworkAvailable(getSelectedNetwork())
    await acquireBrowserStorageLease()
    this.shadowRoot.querySelector<HTMLInputElement>('.wallet-password').value = null
    let wallet
    const store = await this.#selectedStore()
    const { network } = getSelectedNetwork()
    this.hasWallet = await this._hasWallet()

    if (!this.hasWallet && !this.importing) {
      wallet = await generateAccount(password, network)
      await store.put('identity', JSON.stringify(wallet.identity))
      await store.put('accounts', JSON.stringify(wallet.accounts))
      await store.put('selectedAccount', wallet.accounts[0][1])
      await store.put('selectedAccountIndex', '0')
    } else if (this.hasWallet) {
      const identity = JSON.parse(await new TextDecoder().decode(await store.get('identity')))
      const accounts = JSON.parse(await new TextDecoder().decode(await store.get('accounts')))
      const selectedAccount = await new TextDecoder().decode(await store.get('selectedAccount'))
      const selectedAccountIndex = Number(
        await new TextDecoder().decode(await store.get('selectedAccountIndex'))
      )
      wallet = { identity, accounts, selectedAccount, selectedAccountIndex }
    }
    wallet.selectedAccountIndex = Number.isInteger(wallet.selectedAccountIndex) ? wallet.selectedAccountIndex : 0
    wallet.selectedAccount = wallet.selectedAccount || wallet.accounts[wallet.selectedAccountIndex][1]
    return wallet
  }

  async #handleAfterLogin(wallet) {
    document.querySelector('app-shell').wallet = wallet

    this.removeEventListener('keydown', this._keydown)

    if (!this.hasWallet) {
      location.hash = Router.bang('identity/dashboard')
    }
    document.querySelector('app-shell').navRailShown = true
    pubsub.publish('identity-change', {
      accounts: wallet.accounts,
      selectedAccount: wallet.selectedAccount,
      selectedAccountIndex: wallet.selectedAccountIndex
    })
  }

  #iUnderstand = () => {
    if (this.mnemonicShowed && this.passwordShowed) this.#dismiss()
  }

  #dismiss() {
    this.#passkeyRequest?.abort()
    this.shadowRoot.querySelector('input:focus')?.blur()
    this.shown = false
    this.dispatchEvent(new CustomEvent('login-dismiss', { bubbles: true, composed: true }))
  }

  async #handleCreate(password) {
    const wallet = await this.#handleBeforeLogin(password)

    try {
      const controller = new IdentityController(getSelectedNetwork().network, wallet, await this.#selectedStore())
      await controller.unlock(password)
      globalThis.identityController = controller
      this.mnemonic = wallet.identity.mnemonic
      this.decodedMnemonic = await decrypt(password, base58.decode(wallet.identity.mnemonic))
      this.#viewPassword = () => this.#viewPasswordMethod(password)
      this.headline = ''
      this.subline = ''
      this.shadowRoot.querySelector('input:focus')?.blur()
      this.#pages.select('create')
      await this.#handleAfterLogin(wallet)
      this.loadChain(password)
    } catch (e) {
      console.error(e)
      throw e
    }
  }

  #waitForKey = () =>
    new Promise<string>((resolve, reject) => {
      const importSection = this.shadowRoot?.querySelector('[data-route="import"]')
      const button = importSection?.querySelector('[data-import-confirm]')
      const cancel = importSection?.querySelector('[data-import-cancel]')
      const input = importSection?.querySelector<HTMLInputElement>('.wallet-backup')
      if (!button || !cancel || !input) throw new Error('The wallet import form is unavailable. Reopen the login dialog.')
      const cleanup = () => {
        button.removeEventListener('click', onImport)
        cancel.removeEventListener('click', onCancel)
      }
      const onImport = () => {
        cleanup()
        const encrypted = input.value.trim()
        input.value = ''
        resolve(encrypted)
      }
      const onCancel = () => {
        cleanup()
        input.value = ''
        reject(new Error('Wallet import cancelled. Your saved wallets are unchanged.'))
      }
      button.addEventListener('click', onImport)
      cancel.addEventListener('click', onCancel)
    })

  async #handleImport(password) {
    assertNetworkAvailable(getSelectedNetwork())
    await acquireBrowserStorageLease()
    this.importing = true
    this.shadowRoot.querySelector('input:focus')?.blur()
    this.#pages.select('import')
    this.headline = 'Import Wallet!'
    this.subline = 'Paste your encrypted backup. Existing wallets stay saved.'
    try {
      const encrypted = await this.#waitForKey()
      assertNetworkAvailable(getSelectedNetwork())
      const identityController = new IdentityController(getSelectedNetwork().network)

      let wallet = await identityController.import(password, encrypted)
      const multiWIF = new Uint8Array(await encrypt(password, await wallet.multiWIF))

      const external = await wallet.account(1).external(1)
      const externalAddress = await external.address
      const internal = await wallet.account(1).internal(1)
      const internalAddress = await internal.address

      wallet = {
        identity: {
          multiWIF: base58.encode(multiWIF),
          walletId: await external.id
        },
        accounts: [['main account', externalAddress, internalAddress]]
      }
      const name = this.shadowRoot?.querySelector<HTMLInputElement>('.wallet-name')
      if (!name) throw new Error('The wallet name field is unavailable. Reopen the login dialog.')
      this.selectedWalletId = await addWalletProfile(wallet, name.value)
      this.wallets = (await listWalletProfiles()).wallets
      this.importing = false
      await this.#handleLogin(password)
    } catch (error) {
      console.error(error)
      this.importing = false
      this.shadowRoot.querySelector('input:focus')?.blur()
      this.#pages.select('login')
      this.headline = this.hasWallet ? 'Welcome back!' : 'Welcome!'
      throw error
    }
  }

  async #startOwnedChain(password) {
    assertNetworkAvailable(getSelectedNetwork())
    await acquireBrowserStorageLease()
    console.time('loading chain')
    const network = getSelectedNetwork()
    if (!globalThis.accountStore) {
      const Storage = (await import('@leofcoin/storage')).default
      globalThis.accountStore = new Storage(`account-${network.key}`, network.storageRoot)
      await globalThis.accountStore.init()
      Object.assign(globalThis, { [`account-${network.key}Store`]: globalThis.accountStore })
    }
    await bindWalletToNode(document.querySelector('app-shell').wallet, globalThis.walletStore, globalThis.accountStore)
    let importee
    const nodeBrowserUrl = new URL('./chain/node-browser.js', document.baseURI).href
    importee = await import(nodeBrowserUrl)
    installNetworkStoreScope(network.key)
    await new importee.default(
      {
        network: network.network,
        networkName: network.network,
        networkVersion: network.networkVersion,
        routingAccount: document.querySelector('app-shell').wallet.selectedAccount,
        stars: networks.leofcoin[network.key].stars,
        autoStart: false
      },
      password
    )
    await selectWalletProfile(this.selectedWalletId)

    importee = await import('@leofcoin/lib/node-config')
    const config = await importee.default()

    const chainUrl = new URL('./chain/chain.js', document.baseURI).href
    importee = await import(chainUrl)
    globalThis.chain = await new importee.default({ resolveTimeout: 30_000 })
    let timer
    try {
      await Promise.race([
        globalThis.chain.ready,
        new Promise((_, reject) => {
          timer = setTimeout(() => reject(new Error('Browser node startup timed out. Reload to try again.')), 30_000)
        })
      ])
    } finally {
      clearTimeout(timer)
    }
    console.timeEnd('loading chain')
    return { chain: globalThis.chain, peernet: globalThis.peernet, pubsub: globalThis.pubsub,
      stores: Object.fromEntries(TAB_STORES.map(name => [name, globalThis[`${name}Store`]])) }
  }

  async #spawnChain(password) {
    assertNetworkAvailable(getSelectedNetwork())
    await acquireBrowserStorageLease()
    const network = getSelectedNetwork()
    let startupPassword = password
    password = undefined
    let follower
    const session = createBrowserNodeTabs({
      network: network.network,
      start: async () => {
        follower?.uninstall()
        pubsub.publish('node:starting', true)
        const credential = startupPassword
        startupPassword = undefined
        return this.#startOwnedChain(credential)
      },
      onFollower: shared => {
        follower ||= createBrowserNodeFollower(shared, { account: () => document.querySelector('app-shell').wallet.selectedAccount })
        follower.install()
      },
      onUpdate: (snapshot, role) => {
        document.querySelector('app-shell').browserNodeRole = role
        if (snapshot) {
          pubsub.publish('node:ready', true)
          pubsub.publish('connection-status', { connected: snapshot.peers.length,
            compatible: snapshot.peers.length, healthy: snapshot.peers.length > 0 })
          pubsub.publish('lastBlock', snapshot.lastBlock)
          if (role === 'follower' && snapshot.syncProgress) pubsub.publish('sync-progress', snapshot.syncProgress)
        }
      },
      onError: error => pubsub.publish('node:start-error', error.message)
    })
    Object.assign(globalThis, { browserNodeSession: session })
    await session.ready
    await this.#spawnEndpoint()
  }

  async #spawnEndpoint(direct = true) {
    assertNetworkAvailable(getSelectedNetwork())
    const { networkVersion } = getSelectedNetwork()
    let importee
    if (direct) {
      importee = await import('@leofcoin/endpoint-clients/direct')
      globalThis.client = await new importee.default('wss://ws-remote.leofcoin.org', networkVersion)
    } else {
      importee = await import('@leofcoin/endpoint-clients/ws')
      globalThis.client = await new importee.default('wss://ws-remote.leofcoin.org', networkVersion)
      // @ts-ignore
      globalThis.client.init && (await globalThis.client.init())
    }
  }

  async loadChain(password, direct = true) {
    if (globalThis.chain) return
    pubsub.publish('node:starting', true)
    try {
      if (getBrowserTestnetResetFailure()) throw new Error(getBrowserTestnetResetFailure())
      if (direct) await this.#spawnChain(password)
      else await this.#spawnEndpoint(false)
    } catch (error) {
      console.log(error)
      pubsub.publish('node:start-error', error instanceof Error ? error.message : String(error))
      // A remote client cannot stand in for this wallet's local signer,
      // state and canonical confirmation handle. Keep the error visible.
    }
  }

  async #handleLogin(password, expectedWalletHash?: string) {
    const wallet = await this.#handleBeforeLogin(password)

    try {
      if (expectedWalletHash && expectedWalletHash !== await walletIdentityFingerprint(wallet.identity))
        throw new Error('Wallet changed during passkey unlock. Use your wallet password.')
      const controller = new IdentityController(getSelectedNetwork().network, wallet, await this.#selectedStore())
      await controller.unlock(password)
      await selectWalletProfile(this.selectedWalletId)
      globalThis.identityController = controller

      await this.#handleAfterLogin(wallet)
      this.#dismiss()
      this.loadChain(password)
    } catch (e) {
      console.error(e)
      throw e
    }
  }
  // Password managers only treat a field as a login when it sits in a real form with a username.
  #preventSubmit = (event: SubmitEvent) => event.preventDefault()

  get #walletUsername() {
    return html`<input
      class="wallet-username"
      type="text"
      name="username"
      value="Leofcoin wallet"
      autocomplete="username"
      readonly
      tabindex="-1"
      aria-hidden="true" />`
  }

  get #defaultTemplate() {
    return html`
      <form class="entry-form" method="post" action="#" @submit=${this.#preventSubmit}>
        ${this.#walletUsername}
        <input
          class="wallet-password"
          type="password"
          name="new-password"
          placeholder="Choose a wallet password"
          aria-label="Wallet password"
          tabindex="0"
          autocomplete="new-password" />
        <div class="entry-actions">
          <button class="secondary-button" type="button" data-route-action="import">Import wallet</button>
          <button class="primary-button" type="submit" data-route-action="create">Create wallet</button>
        </div>
      </form>
    `
  }

  get #hasWalletTemplate() {
    return html`
      <form class="entry-form" method="post" action="#" @submit=${this.#preventSubmit}>
        ${this.wallets.length > 1 ? html`<label>Wallet
          <select aria-label="Wallet" .value=${this.selectedWalletId} @change=${this.#changeWallet} ?disabled=${this.busy}>
            ${this.wallets.map(wallet => html`<option value=${wallet.id} ?selected=${wallet.id === this.selectedWalletId}>${wallet.name}</option>`)}
          </select>
        </label>` : ''}
        ${this.passkeyEnabled ? html`<button class="primary-button" type="button" data-route-action="passkey" ?disabled=${this.busy}>
          ${this.busy ? 'Unlocking…' : 'Unlock with passkey'}
        </button><p class="passkey-hint">Use Face ID, Touch ID, a fingerprint or your device PIN.</p>` : ''}
        ${this.busy && this.#passkeyRequest ? html`<button class="secondary-button" type="button" @click=${() => this.#passkeyRequest?.abort()}>Cancel passkey unlock</button>` : ''}
        ${this.#walletUsername}
        <input
          class="wallet-password"
          type="password"
          name="current-password"
          placeholder="Wallet password"
          aria-label="Wallet password"
          tabindex="0"
          autocomplete="current-password" />
        <button class=${this.passkeyEnabled ? 'secondary-button' : 'primary-button'} type="submit" data-route-action="login" ?disabled=${this.busy}>Unlock with password</button>
        <button class="secondary-button" type="button" data-route-action="import" ?disabled=${this.busy}>Import another wallet</button>
        <p class="passkey-hint">For import, enter the password of the encrypted backup. Your existing wallets stay saved.</p>
      </form>
    `
  }

  get #nodeSourceTemplate() {
    const network = getSelectedNetwork()
    return html`
      <section class="node-source" aria-label="Chain information source">
        <p class="node-source-heading">Chain information source</p>
        ${this.localNode ? html`
          <button class="source-option" type="button" data-node-preference="local-first"
            aria-pressed=${this.explorerSourcePreference === 'local-first'} ?disabled=${this.busy}>
            <span>Local node · connected</span>
            <small>${network.label} · ${this.localNode.synced ? 'Synced' : 'Syncing'} · block ${String(this.localNode.tipIndex)} · ${this.localNode.connectedPeers} peers</small>
            <code title=${this.localNode.chainId}>${this.localNode.chainId.slice(0, 15)}…${this.localNode.chainId.slice(-8)}</code>
          </button>
        ` : html`
          <p class="source-status" role=${this.localNodeStatus === 'error' ? 'alert' : 'status'}>
            ${this.localNodeStatus === 'checking' ? 'Checking for a matching local node…' :
              this.localNodeStatus === 'error' ? `Local node not selected: ${this.localNodeError}` :
                'No matching local node found at localhost:8080.'}
          </p>
        `}
        <button class="source-option" type="button" data-node-preference="browser"
          aria-pressed=${this.explorerSourcePreference === 'browser'} ?disabled=${this.busy}>
          <span>Browser node</span>
          <small>Use the browser’s node for explorer data.</small>
        </button>
        <button class="source-refresh" type="button" data-probe-local-node="true" ?disabled=${this.busy || this.localNodeStatus === 'checking'}>
          ${this.localNodeStatus === 'checking' ? 'Checking…' : 'Check local node again'}
        </button>
        <p class="source-note">This only selects read-only explorer data. Your wallet and signing stay in the browser; unlocking still starts the browser node.</p>
      </section>
    `
  }

  static styles = [
    css`
      :host {
        display: flex;
        flex-direction: column;
        position: fixed;
        inset: 0;
        align-items: center;
        justify-content: center;
        pointer-events: none;
        opacity: 0;
        background: rgb(10 12 17 / 72%);
        backdrop-filter: blur(10px);
        transition: opacity 180ms ease, background 180ms ease;
        z-index: -1;
      }

      .passkey-hint { margin: 0 0 8px; font-size: 13px; text-align: center; line-height: 1.5; }
      .entry-form label { display:grid; gap:6px; text-align:left; font-size:13px; }
      select { width:100%; min-height:48px; padding:10px; border-radius:14px; color:var(--md-sys-color-on-surface); background:var(--md-sys-color-surface-container); }
      .node-source { display:grid; gap:8px; width:100%; margin:12px 0; text-align:left; }
      .node-source-heading { margin:0; font-size:12px; font-weight:700; }
      .source-option { display:grid; gap:4px; min-width:0; padding:10px 12px; border-color:var(--md-sys-color-outline-variant);
        color:var(--md-sys-color-on-surface); background:color-mix(in srgb,var(--md-sys-color-surface-container-high) 70%,transparent);
        text-align:left; font-size:13px; }
      .source-option[aria-pressed="true"] { border-color:var(--md-sys-color-primary); background:color-mix(in srgb,var(--md-sys-color-primary) 12%,transparent); }
      .source-option small, .source-status, .source-note { margin:0; color:var(--md-sys-color-on-surface-variant); font-size:11px; font-weight:400; line-height:1.45; }
      .source-option code { overflow-wrap:anywhere; font-size:10px; font-weight:400; }
      .source-refresh { min-height:34px; padding:6px; border:0; color:var(--md-sys-color-primary); background:transparent; font-size:12px; }
      .source-option:disabled, .source-refresh:disabled { opacity:.55; cursor:default; }

      :host([shown]) {
        opacity: 1;
        pointer-events: auto;
        z-index: 1200;
      }

      hero-element {
        width: min(420px, calc(100vw - 32px));
        height: auto;
        max-width: 420px;
        max-height: calc(100vh - 32px);
        min-height: min(360px, calc(100vh - 32px));
        overflow-y: auto;
        box-sizing: border-box;
        padding: 24px 28px 28px;
        border-radius: 28px;
        border-color: color-mix(in srgb, var(--md-sys-color-primary) 34%, transparent);
        background:
          radial-gradient(ellipse at 100% 0%, color-mix(in srgb, var(--md-sys-color-primary) 22%, transparent), transparent 45%),
          radial-gradient(ellipse at 0% 100%, color-mix(in srgb, var(--md-sys-color-tertiary) 12%, transparent), transparent 48%),
          color-mix(in srgb, var(--md-sys-color-surface-container-high, #292f39) 92%, transparent);
        -webkit-backdrop-filter: blur(28px) saturate(1.4);
        backdrop-filter: blur(28px) saturate(1.4);
        box-shadow:
          0 24px 80px rgb(0 0 0 / 42%),
          0 0 48px color-mix(in srgb, var(--md-sys-color-primary) 10%, transparent),
          inset 0 1px rgb(255 255 255 / 12%);
      }

      hero-element.welcome-dialog {
        --md-sys-color-outline: color-mix(in srgb, var(--md-sys-color-primary) 30%, transparent);
      }

      hero-element input {
        appearance: none;
        -webkit-appearance: none;
        box-sizing: border-box;
        min-height: 48px;
        margin: 0;
        border: 1px solid var(--md-sys-color-outline-variant);
        border-radius: 14px;
        color: var(--md-sys-color-on-surface);
        background: color-mix(in srgb, var(--md-sys-color-surface-container) 84%, transparent);
        padding: 13px 15px;
        transition: border-color 160ms ease, box-shadow 160ms ease;
      }

      input::placeholder {
        color: var(--md-sys-color-on-surface-variant);
        opacity: .78;
      }

      input:focus-visible {
        border-color: var(--md-sys-color-primary);
        outline: 2px solid color-mix(in srgb, var(--md-sys-color-primary) 32%, transparent);
        outline-offset: 1px;
        box-shadow: 0 0 0 4px color-mix(in srgb, var(--md-sys-color-primary) 12%, transparent);
      }

      button {
        min-height: 48px;
        border: 1px solid transparent;
        border-radius: 14px;
        box-sizing: border-box;
        pointer-events: auto;
        font: inherit;
        font-weight: 700;
        cursor: pointer;
        transition: transform 140ms ease, background 140ms ease, box-shadow 140ms ease;
      }

      input {
        width: 100%;
        font-size: 16px;
      }

      .entry-actions {
        display: grid;
        grid-template-columns: 1fr 1fr;
        gap: 12px;
        width: 100%;
        margin-top: 8px;
      }

      .primary-button {
        padding: 11px 18px;
        color: var(--lfc-on-action, #ffffff);
        background: var(--lfc-action, #1d64d8);
        box-shadow: none;
        font-size: 15px;
        font-weight: 700;
        letter-spacing: 0.01em;
        -webkit-font-smoothing: antialiased;
      }

      .primary-button:hover {
        background: var(--lfc-action-hover, #1652b5);
        box-shadow: 0 2px 8px rgb(29 100 216 / 18%);
      }

      .secondary-button {
        padding: 11px 14px;
        border-color: var(--md-sys-color-outline-variant);
        color: var(--md-sys-color-on-surface);
        background: color-mix(in srgb, var(--md-sys-color-surface-container-high) 70%, transparent);
      }

      button:active {
        transform: translateY(1px) scale(.99);
      }

      button:focus-visible {
        outline: 2px solid var(--md-sys-color-primary);
        outline-offset: 3px;
      }

      .login-error {
        width: 100%;
        margin: 0;
        color: var(--md-sys-color-error);
        font-size: 13px;
      }
      .browse-explorer {
        min-height: 44px; padding: 10px 16px; border: 1px solid var(--md-sys-color-outline-variant);
        border-radius: 12px; background: transparent; color: var(--md-sys-color-primary);
        font: inherit; font-size: 13px; cursor: pointer;
      }
      .browse-explorer:focus-visible { outline: 2px solid var(--md-sys-color-primary); outline-offset: 3px; }
      .browse-explorer:disabled { opacity: .45; cursor: default; }

      custom-pages {
        width: 100%;
        height: auto;
        flex: none;
        overflow: visible;
      }

      /* Absolute pages cannot size an auto-height dialog to its backup steps. */
      custom-pages > [data-route] {
        position: static;
        transform: none;
      }

      custom-pages > [data-route]:not(.custom-selected) {
        display: none;
      }

      custom-pages > .custom-selected {
        display: flex;
        max-height: none;
      }

      flex-column[data-route='login'] {
        display: flex;
        width: 100%;
        min-height: 150px;
        align-items: center;
        justify-content: center;
        gap: 12px;
      }

      flex-column[data-route='login'] > flex-it {
        display: none;
      }

      .entry-form {
        display: flex;
        flex-direction: column;
        align-items: stretch;
        gap: 12px;
        width: 100%;
        margin: 0;
      }

      .entry-form > .primary-button {
        width: 100%;
      }

      hero-element input.wallet-username {
        position: absolute;
        width: 1px;
        height: 1px;
        min-height: 0;
        padding: 0;
        border: 0;
        opacity: 0;
        overflow: hidden;
        pointer-events: none;
        clip-path: inset(50%);
      }

      [data-route='create'] {
        align-items: stretch;
        justify-content: flex-start;
        gap: 4px;
        overflow-y: auto;
        overscroll-behavior: contain;
        padding-bottom: 8px;
        box-sizing: border-box;
      }

      flex-row {
        width: 100%;
        align-items: center;
        justify-content: space-between;
      }

      .backup-action {
        min-height: 44px;
        padding: 8px 10px;
        border: 0;
        border-radius: 10px;
        color: var(--md-sys-color-primary);
        background: transparent;
        font: inherit;
        font-weight: 600;
      }

      .backup-action:hover {
        background: color-mix(in srgb, var(--md-sys-color-primary) 10%, transparent);
      }

      .backup-confirm {
        border-color: var(--md-sys-color-outline-variant);
        color: var(--md-sys-color-on-surface);
        background: color-mix(in srgb, var(--md-sys-color-surface-container-high) 70%, transparent);
      }

      .create-item {
        align-items: center;
        gap: 12px;
        padding: 4px 0;
      }

      .step-marker {
        display: grid;
        width: 30px;
        height: 30px;
        flex: 0 0 30px;
        place-items: center;
        border: 1px solid rgb(255 255 255 / 24%);
        border-radius: 50%;
        color: var(--md-sys-color-primary, #3477d2);
      }

      .step-marker[data-complete] {
        color: var(--md-sys-color-on-primary);
        background: var(--md-sys-color-primary);
        border-color: var(--md-sys-color-primary);
      }

      .backup-guide {
        display: grid;
        grid-template-columns: 48px 1fr;
        align-items: center;
        gap: 10px;
        margin: 2px 0 8px;
        padding: 10px;
        border: 1px solid color-mix(in srgb, var(--md-sys-color-primary) 22%, transparent);
        border-radius: 16px;
        background: color-mix(in srgb, var(--md-sys-color-primary) 7%, transparent);
      }

      .backup-guide svg {
        width: 48px;
        height: 48px;
        color: var(--md-sys-color-primary, #3477d2);
      }

      .backup-guide p {
        margin: 0;
        font-size: 13px;
        line-height: 1.45;
      }

      @media (max-width: 480px) {
        hero-element {
          padding: 20px 20px 24px;
          border-radius: 22px;
        }
        .entry-actions { gap: 8px; }
        .entry-actions button { padding-inline: 8px; font-size: 13px; }
      }
    `
  ]

  #viewMnemonic() {
    const words = this.decodedMnemonic?.trim().split(/\s+/).filter(Boolean)
    if (!words?.length) {
      this.loginError = 'The recovery phrase is unavailable. Unlock the wallet and try again.'
      return
    }

    const dialog = document.createElement('dialog')
    document.body.appendChild(dialog)
    dialog.innerHTML = `
      <custom-tabs>
        <custom-tab type="round" data-route="json">JSON</custom-tab>
        <custom-tab type="round" data-route="string">String</custom-tab>
        <custom-tab type="round" data-route="encrypted">Encrypted</custom-tab>
      </custom-tabs>
      <custom-pages attr-for-selected="data-route">
        <flex-wrap-between data-route="json">
          ${map(
            words,
            (word, index) =>
              `<flex-row class="word">
                <strong>${index + 1}</strong>
                <p>${word}</p></flex-row
              >`
          ).join('')}
        </flex-wrap-between>
        <flex-column data-route="string">
          <p>${this.decodedMnemonic}</p>
        </flex-column>

        <flex-column data-route="encrypted">
          <h2>Encrypted</h2>
          <p>This is the encrypted version of your mnemonic, requiring your password to unlock.</p>
          <p>${this.mnemonic}</p>
        </flex-column>
      </custom-pages>

      <button type="button">scroll down</button>
    `

    dialog.style.cssText =
      'position:fixed;inset:50% auto auto 50%;transform:translate(-50%,-50%);width:min(520px,calc(100vw - 32px));max-height:calc(100vh - 32px);overflow:auto;margin:0;box-sizing:border-box;padding:24px;border:1px solid var(--md-sys-color-outline-variant);border-radius:24px;color:var(--md-sys-color-on-surface);background:var(--md-sys-color-surface-container-high);box-shadow:0 24px 80px rgb(0 0 0 / 48%)'
    dialog.dataset.walletBackup = 'recovery-phrase'
    dialog.showModal()

    const container = dialog.querySelector('custom-pages').querySelector('flex-wrap-between')
    const confirmButton = dialog.querySelector('button')
    confirmButton.style.cssText =
      'display:block;margin:16px auto 0;padding:10px 20px;border:1px solid transparent;border-radius:999px;color:var(--lfc-on-action,#ffffff);background:var(--lfc-action,#1d64d8);font:inherit;font-weight:700;cursor:pointer'
    container.style.maxHeight = 'min(60vh, 320px)'
    container.style.overflowY = 'auto'
    container.style.overscrollBehavior = 'contain'
    container.tabIndex = 0
    container.setAttribute('aria-label', 'Recovery phrase')
    const isAtEnd = () => container.scrollTop + container.clientHeight >= container.scrollHeight - 1
    const updateConfirmLabel = () => {
      if (isAtEnd()) confirmButton.textContent = 'confirm'
    }
    container.addEventListener('scroll', updateConfirmLabel, { passive: true })
    const removeDialog = () => {
      dialog.removeEventListener('close', removeDialog)
      container.removeEventListener('scroll', updateConfirmLabel)
      confirmButton.onclick = null
      dialog.remove()
    }
    const ondialogClick = () => {
      if (isAtEnd()) {
        this.mnemonicShowed = true
        dialog.close()
        removeDialog()
      } else {
        container.scrollTop = Math.min(
          container.scrollTop + Math.max(1, container.clientHeight - 8),
          container.scrollHeight
        )
        updateConfirmLabel()
      }
    }

    dialog.addEventListener('close', removeDialog, { once: true })
    confirmButton.onclick = ondialogClick
  }

  #viewPasswordMethod = (password: string) => {
    const dialog = document.createElement('dialog')
    document.body.appendChild(dialog)
    dialog.innerHTML = `
        <p></p>
        <button type="button">confirm</button>
      `

    dialog.style.cssText =
      'position:fixed;inset:50% auto auto 50%;transform:translate(-50%,-50%);width:min(520px,calc(100vw - 32px));max-height:calc(100vh - 32px);overflow:auto;margin:0;box-sizing:border-box;padding:24px;border:1px solid var(--md-sys-color-outline-variant);border-radius:24px;color:var(--md-sys-color-on-surface);background:var(--md-sys-color-surface-container-high);box-shadow:0 24px 80px rgb(0 0 0 / 48%)'
    dialog.querySelector('p').textContent = password
    dialog.querySelector('p').style.cssText = 'overflow-wrap:anywhere;user-select:text'
    dialog.dataset.walletBackup = 'password'
    dialog.showModal()

    const confirmButton = dialog.querySelector('button')
    confirmButton.style.cssText =
      'display:block;margin:16px auto 0;padding:10px 20px;border:1px solid transparent;border-radius:999px;color:var(--lfc-on-action,#ffffff);background:var(--lfc-action,#1d64d8);font:inherit;font-weight:700;cursor:pointer'
    const ondialogClick = () => {
      this.passwordShowed = true
      dialog.close()
      removeDialog()
    }

    const removeDialog = () => {
      dialog.removeEventListener('close', removeDialog)
      confirmButton.onclick = null
      dialog.remove()
    }
    dialog.addEventListener('close', removeDialog, { once: true })
    confirmButton.onclick = ondialogClick
  }

  render() {
    return html`
      <hero-element
        class="welcome-dialog"
        .brand=${true}
        .headline=${this.headline}
        .subline=${this.subline}>
        ${this.loginError ? html`<p class="login-error" role="alert">${this.loginError}</p>` : ''}
        ${this.busy ? html`<p role="status">Working…</p>` : ''}
        <custom-pages attr-for-selected="data-route">
          <flex-column data-route="login" center>
            <flex-it flex="2"></flex-it>
            ${this.hasWallet ? this.#hasWalletTemplate : this.#defaultTemplate}
            ${this.#nodeSourceTemplate}
            <button class="browse-explorer" type="button" ?disabled=${this.busy}
              @click=${() => { if (!this.busy) { this.#dismiss(); location.hash = '#!/explorer/blocks' } }}>
              Browse explorer without unlocking
            </button>
          </flex-column>

          <flex-column data-route="create">
            <div class="backup-guide">
              <svg viewBox="0 0 64 64" fill="none" aria-hidden="true">
                <path d="M32 5 53 13v16c0 13-8.7 23.8-21 30C19.7 52.8 11 42 11 29V13L32 5Z" stroke="currentColor" stroke-width="2.5" stroke-linejoin="round"/>
                <path d="m23 31 6 6 13-14" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"/>
                <path d="M21 15h22" stroke="currentColor" stroke-width="2" stroke-linecap="round" opacity=".55"/>
              </svg>
              <p>Keep both recovery details somewhere private. You’ll need them to restore access to this wallet.</p>
            </div>
            <flex-row class="create-item">
              <span class="step-marker" data-complete=${this.mnemonicShowed} aria-hidden="true">
                ${this.mnemonicShowed ? '✓' : '1'}
              </span>
              <button class="backup-action" type="button" @click=${() => this.#viewMnemonic()}>
                view recovery phrase
              </button>
            </flex-row>

            <flex-row class="create-item">
              <span class="step-marker" data-complete=${this.passwordShowed} aria-hidden="true">
                ${this.passwordShowed ? '✓' : '2'}
              </span>
              <button class="backup-action" type="button" @click=${() => this.#viewPassword()}>
                view wallet password
              </button>
            </flex-row>
            <button
              class="backup-confirm"
              type="button"
              @click=${this.#iUnderstand}
              ?disabled=${!this.mnemonicShowed || !this.passwordShowed}>
              I Understand
            </button>
          </flex-column>

          <flex-column data-route="import">
            <flex-column data-route="qr"> </flex-column>

            <label>Wallet name<input class="wallet-name" type="text" maxlength="64" .value=${`Wallet ${this.wallets.length + 1}`} autocomplete="off" /></label>
            <label>Encrypted backup<input class="wallet-backup" type="password" placeholder="Encrypted wallet backup" tabindex="0" autocomplete="off" /></label>
            <button class="primary-button" type="button" data-import-confirm>Import wallet</button>
            <button class="secondary-button" type="button" data-import-cancel>Cancel</button>
          </flex-column>
          <flex-column data-route="backup">
            <label>Backup password<input type="password" autocomplete="new-password" /></label>
            <button type="button">Export encrypted backup</button>
          </flex-column>
        </custom-pages>
      </hero-element>
    `
  }
}
