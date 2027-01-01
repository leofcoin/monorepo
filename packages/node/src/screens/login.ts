import '../elements/local-native-node.js'
import { displayIdentifier, compactIdentifier } from '../identifier-display.js'
import { html, css, LiteElement, property, customElement, map } from '@vandeurenglenn/lite'
import { render } from 'lit-html'
import generateAccount from '@leofcoin/generate-account'
import { PqWallet } from '@leofcoin/pq-wallet'
import { assertPqStartup, loadPqGenesis, startPqBrowserNode } from '../controllers/pq-browser.js'
import IdentityController, { getH3Wallet } from '../controllers/identity.js'
import { H3_CHAIN_ID, startH3BrowserNode } from '../controllers/pq-h3-node.js'
import { assertClassicalWalletStartup, assertPqWalletSelection, bindWalletToNode } from '../controllers/wallet-bootstrap.js'
import { getBrowserTestnetResetFailure } from '../controllers/browser-testnet-reset.js'
import { acquireBrowserStorageLease } from '../controllers/browser-storage.js'
import { createBrowserNodeTabs, TAB_STORES } from '../controllers/browser-node-tabs.js'
import { createBrowserNodeFollower } from '../controllers/browser-node-follower.js'
import { discoverLocalNode } from '../controllers/public-explorer.js'
import { WalletPasskeys, passkeyError, walletIdentityFingerprint } from '../controllers/wallet-passkeys.js'
import {
  getExplorerSourcePreference,
  getSelectedNetwork,
  installNetworkStoreScope,
  setExplorerSourcePreference
} from '../network-selection.js'
import '@material/web/button/elevated-button.js'
import networks from '@leofcoin/networks'
import QrScanner from 'qr-scanner'
import { decodeH3WalletQrImage, parseH3WalletQr } from '../controllers/wallet-import-qr.js'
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
  @property() accessor explorerSourcePreference: 'local-first' | 'browser' = 'local-first'
  @property() accessor localNodeStatus: 'checking' | 'connected' | 'unavailable' | 'error' = 'unavailable'
  @property() accessor localNode: LocalNodeInfo | undefined
  @property() accessor localNodeError = ''
  #passkeyRequest: AbortController | undefined
  #localNodeProbe = 0
  @property({ type: Boolean }) accessor awaitingImportBackup = false
  @property({ type: Boolean }) accessor qrCameraOpen = false
  @property({ type: Boolean }) accessor qrReadingImage = false
  @property() accessor qrImportAddress = ''
  @property() accessor qrImportStatus = ''
  #qrScanner: QrScanner | undefined
  #qrGeneration = 0
  #importRequest: AbortController | undefined
  #loginClick: ((event: Event) => void) | undefined

  @property()
  accessor decodedMnemonic: string
  @property({ type: Boolean })
  accessor mnemonicShowed: boolean

  @property({ type: Boolean })
  accessor passwordShowed: boolean

  #viewPassword: () => void

  connectedCallback() {
    super.connectedCallback()
    globalThis.addEventListener('pagehide', this.#abortImport)
    globalThis.addEventListener('hashchange', this.#abortImport)
  }

  onChange(name: string) {
    if (name === 'shown' && !this.shown) this.#abortImport()
  }

  disconnectedCallback() {
    globalThis.removeEventListener('pagehide', this.#abortImport)
    globalThis.removeEventListener('hashchange', this.#abortImport)
    this.#abortImport()
    if (this.#loginClick) this.removeEventListener('click',this.#loginClick)
    this.#loginClick = undefined
    this.removeEventListener('keydown', this._keydown)
    this.#passkeyRequest?.abort()
    this.#localNodeProbe++
    this.shadowRoot.querySelector('input:focus')?.blur()
    super.disconnectedCallback()
  }

  get #walletStore() {
    return ['pq','h3'].includes(getSelectedNetwork().key) ? globalThis.pqWalletStore : globalThis.walletStore
  }

  async _hasWallet() {
    return Boolean(await this.#walletStore?.has('identity'))
  }

  get #pages() {
    return this.shadowRoot.querySelector('custom-pages')
  }

  _keydown(event: KeyboardEvent) {
    if (event.composedPath().some(element => (element as HTMLElement)?.classList?.contains('browse-explorer'))) return
    // Native buttons handle Enter themselves, including the passkey action.
    if (event.composedPath().some(element => element instanceof HTMLButtonElement)) return
    const { key } = event
    if(key==='Enter'&&this.awaitingImportBackup&&event.composedPath().some(element=>(element as HTMLElement)?.classList?.contains('wallet-import-backup'))){
      event.preventDefault();this.shadowRoot.querySelector<HTMLButtonElement>('.wallet-import-confirm')?.click();return
    }
    if (key === 'Enter' && !this.busy) {
      event.preventDefault()
      this.shadowRoot.querySelector(`[data-route-action="${this.hasWallet ? 'login' : 'create'}"]`)?.click()
    }
  }

  async requestLogin(hasWallet) {
    return new Promise(async (resolve, reject) => {
      this.#abortImport()
      if (this.#loginClick) this.removeEventListener('click',this.#loginClick)
      this.addEventListener('keydown', this._keydown)
      this.shown = true
      this.loginError = ''
      this.explorerSourcePreference = getExplorerSourcePreference()
      this.localNodeStatus = 'checking'
      this.localNode = undefined
      this.localNodeError = ''
      this.hasWallet = await this._hasWallet()
      this.passkeyEnabled = this.hasWallet && (await new WalletPasskeys().status()).enabled
      if (this.hasWallet) {
        this.headline = 'Welcome back!'
        this.subline = this.passkeyEnabled ? 'Use a passkey or your wallet password' : 'Enter password to unlock wallet'
      } else {
        this.headline = 'Welcome!'
        this.subline = 'Create a wallet or import one to continue'
      }
      await this.requestRender()
      if (!['pq','h3'].includes(getSelectedNetwork().key)) void this.#probeLocalNode()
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
          this.busy = true
          this.loginError = ''
          if (routeAction) {
            if ((routeAction === 'create' || routeAction === 'import') && password.length < 8)
              throw new Error('Use a password with at least 8 characters.')
            if (routeAction === 'passkey') {
              this.#passkeyRequest = new AbortController()
              const unlocked = await new WalletPasskeys().unlock({ signal: this.#passkeyRequest.signal })
              password = unlocked.password
              unlocked.password = undefined
              await this.#handleLogin(password, unlocked.walletHash)
            }
            if (routeAction === 'create') await this.#handleCreate(password)
            if (routeAction === 'import' && !await this.#handleImport(password)) return
            if (routeAction === 'login') await this.#handleLogin(password)
            this.removeEventListener('click', onClick)
            if (this.#loginClick === onClick) this.#loginClick = undefined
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
      this.#loginClick = onClick
      this.addEventListener('click', onClick)
    })
  }

  #probeLocalNode = async () => {
    const probe = ++this.#localNodeProbe
    this.localNodeStatus = 'checking'
    this.localNode = undefined
    this.localNodeError = ''
    try {
      const localNode = await discoverLocalNode(getSelectedNetwork())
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

  async #storeNewWallet(wallet, network: string, guard = () => {}) {
    await navigator.locks.request('leofcoin:wallet-create:v1', async () => {
      if (getSelectedNetwork().network !== network) throw new Error('Network changed. Reload before continuing.')
      const store = this.#walletStore
      if (await store.has('identity')) throw new Error('A wallet already exists. Reload to unlock it.')
      guard()
      await store.put('accounts', JSON.stringify(wallet.accounts))
      await store.put('selectedAccount', wallet.selectedAccount || wallet.accounts[0][1])
      await store.put('selectedAccountIndex', String(wallet.selectedAccountIndex ?? 0))
      await store.put('identity', JSON.stringify(wallet.identity))
    })
  }

  async #handleBeforeLogin(password) {
    await acquireBrowserStorageLease()
    this.shadowRoot.querySelector<HTMLInputElement>('.wallet-password').value = null
    let wallet
    const { network } = getSelectedNetwork()
    this.hasWallet = await this._hasWallet()

    if (!this.hasWallet && !this.importing) {
      if(network==='leofcoin:pq-research-h3'){
        const Wallet=await getH3Wallet(),pq=new Wallet();try{this.decodedMnemonic=await pq.generate();pq.bindChainId(H3_CHAIN_ID);wallet={identity:await pq.exportProfile(password),accounts:[['Leofcoin account',pq.selectedAccount,pq.selectedAccount]],selectedAccount:pq.selectedAccount,selectedAccountIndex:0}}finally{pq.destroy()}
      } else if (network === 'leofcoin:pq') {
        const pq = new PqWallet()
        try {
          this.decodedMnemonic = await pq.generate()
          wallet = { identity: await pq.exportProfile(password), accounts: await pq.accounts,
            selectedAccount: pq.selectedAccount, selectedAccountIndex: 0 }
        } finally { pq.destroy() }
      } else wallet = await generateAccount(password, network)
      await this.#storeNewWallet(wallet, network)
    } else if (this.hasWallet) {
      const identity = JSON.parse(await new TextDecoder().decode(await this.#walletStore.get('identity')))
      const accounts = JSON.parse(await new TextDecoder().decode(await this.#walletStore.get('accounts')))
      const selectedAccount = await new TextDecoder().decode(await this.#walletStore.get('selectedAccount'))
      const selectedAccountIndexText = await new TextDecoder().decode(await this.#walletStore.get('selectedAccountIndex'))
      const selectedAccountIndex = ['leofcoin:pq-wallet-profile','leofcoin:pq-h3-research-wallet-profile'].includes(identity.format) && selectedAccountIndexText !== '0'
        ? NaN : Number(selectedAccountIndexText)
      wallet = { identity, accounts, selectedAccount, selectedAccountIndex }
    }
    if((wallet.identity?.format==='leofcoin:pq-h3-research-wallet-profile') !== (network==='leofcoin:pq-research-h3'))throw new Error('Saved wallet does not match this network')
    if ((wallet.identity?.format === 'leofcoin:pq-wallet-profile') !== (network === 'leofcoin:pq'))
      throw new Error('The saved wallet does not match this network.')
    if (['leofcoin:pq-wallet-profile','leofcoin:pq-h3-research-wallet-profile'].includes(wallet.identity?.format)) {
      assertPqWalletSelection(wallet)
    } else {
      wallet.selectedAccountIndex = Number.isInteger(wallet.selectedAccountIndex) ? wallet.selectedAccountIndex : 0
      wallet.selectedAccount = wallet.selectedAccount || wallet.accounts[wallet.selectedAccountIndex][1]
    }
    globalThis.identityController = new IdentityController(network, wallet)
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
    if (this.mnemonicShowed && this.passwordShowed) {
      this.decodedMnemonic = this.mnemonic = ''
      this.#viewPassword = undefined
      this.#dismiss()
    }
  }

  #dismiss() {
    this.#abortImport()
    this.#passkeyRequest?.abort()
    this.shadowRoot.querySelector('input:focus')?.blur()
    this.shown = false
    this.dispatchEvent(new CustomEvent('login-dismiss', { bubbles: true, composed: true }))
  }

  async #handleCreate(password) {
    const wallet = await this.#handleBeforeLogin(password)

    try {
      await globalThis.identityController.unlock(password)
      const pq = ['leofcoin:pq-wallet-profile','leofcoin:pq-h3-research-wallet-profile'].includes(wallet.identity.format)
      if (!pq) {
        this.mnemonic = wallet.identity.mnemonic
        this.decodedMnemonic = await decrypt(password, base58.decode(wallet.identity.mnemonic))
      }
      this.#viewPassword = () => this.#viewPasswordMethod(password)
      this.headline = pq ? 'Back up your PQ wallet' : ''
      this.subline = pq ? 'Keep your 30 recovery words private.' : ''
      this.shadowRoot.querySelector('input:focus')?.blur()
      this.#pages.select('create')
      await this.#handleAfterLogin(wallet)
      this.loadChain(pq ? undefined : password)
    } catch (e) {
      console.error(e)
      throw e
    }
  }

  #stopQrScanner = () => {
    this.#qrGeneration++
    const scanner = this.#qrScanner
    this.#qrScanner = undefined
    // Stop immediately, including when a camera permission is still pending.
    if (scanner) {
      const stream=scanner.$video.srcObject
      if(stream instanceof MediaStream)stream.getTracks().forEach(track=>track.stop())
      scanner.$video.srcObject=null
      scanner.destroy()
    }
    this.qrCameraOpen = false
    this.qrReadingImage = false
  }

  #clearQrImport = () => {
    this.#stopQrScanner()
    this.qrImportAddress = ''
    this.qrImportStatus = ''
    const input = this.shadowRoot?.querySelector<HTMLInputElement>('.wallet-import-backup')
    if (input) input.value = ''
    const file = this.shadowRoot?.querySelector<HTMLInputElement>('.wallet-qr-file')
    if (file) file.value = ''
  }

  #abortImport = () => {
    if(this.#importRequest){
      const password=this.shadowRoot?.querySelector<HTMLInputElement>('.wallet-password')
      if(password)password.value=''
      this.#importRequest.abort()
    }
    this.#clearQrImport()
  }

  #qrReady(generation: number) {
    return generation === this.#qrGeneration && this.awaitingImportBackup && this.shown && this.isConnected &&
      !this.#importRequest?.signal.aborted && getSelectedNetwork().key === 'h3'
  }

  #stageQrProfile(profile) {
    const input=this.shadowRoot?.querySelector<HTMLInputElement>('.wallet-import-backup')
    if(!input)throw Error('Return to the import screen to scan again.')
    // Only the normalized, encrypted record is staged; do not unlock or save
    // anything until the user expressly confirms with the password they entered.
    input.value=JSON.stringify(profile)
    this.qrImportAddress=profile.address
    this.qrImportStatus='QR verified for this Leofcoin testnet. Review the address, then choose Import wallet. Nothing has been imported yet.'
  }

  #clearQrOnManualInput = () => {
    this.#stopQrScanner(); this.qrImportAddress=''; this.qrImportStatus=''
  }

  #startWalletQr = async () => {
    if (!this.awaitingImportBackup || getSelectedNetwork().key !== 'h3') return
    this.#clearQrImport(); this.loginError=''
    const generation=this.#qrGeneration
    if (!globalThis.isSecureContext || window.top!==window || !navigator.mediaDevices?.getUserMedia) {
      this.qrImportStatus='Camera unavailable. Choose a QR image or paste your encrypted profile instead.'
      return
    }
    this.qrCameraOpen=true; this.qrImportStatus='Point your camera at the entire wallet QR code.'
    await this.requestRender()
    if (!this.#qrReady(generation)) return
    const video=this.shadowRoot.querySelector<HTMLVideoElement>('.wallet-qr-camera')
    if(!video)return
    try {
      const scanner=new QrScanner(video,result=>{
      if(!this.#qrReady(generation))return
      this.#stopQrScanner()
      try{this.#stageQrProfile(parseH3WalletQr(result.data,H3_CHAIN_ID))}
      catch(error){this.qrImportStatus=error instanceof Error?error.message:'Invalid encrypted wallet QR code.'}
    },{returnDetailedScanResult:true,preferredCamera:'environment',maxScansPerSecond:3,
      calculateScanRegion:video=>{
        const width=video.videoWidth,height=video.videoHeight,scale=Math.min(1,1800/Math.max(width,height))
        return {x:0,y:0,width,height,downScaledWidth:Math.max(1,Math.round(width*scale)),downScaledHeight:Math.max(1,Math.round(height*scale))}
      }})
      this.#qrScanner=scanner
      await scanner.start()
    } catch{if(this.#qrReady(generation)){this.#stopQrScanner();this.qrImportStatus='Camera access failed. Choose an image or paste your encrypted profile.'}}
  }

  #readWalletQrFile = async (event: Event) => {
    if (!this.awaitingImportBackup || getSelectedNetwork().key !== 'h3') return
    const file=(event.currentTarget as HTMLInputElement).files?.[0]
    if (!file) return
    this.#clearQrImport(); this.loginError=''
    const generation=this.#qrGeneration
    this.qrReadingImage=true; this.qrImportStatus='Reading QR image locally…'
    try {
      const profile=await decodeH3WalletQrImage(file,H3_CHAIN_ID)
      if(this.#qrReady(generation))this.#stageQrProfile(profile)
    } catch(error) {
      if(this.#qrReady(generation))this.qrImportStatus=error instanceof Error?error.message:'Invalid encrypted wallet QR code.'
    } finally {if(this.#qrReady(generation))this.qrReadingImage=false}
  }

  #waitForKey = (request: AbortController) => new Promise<string | undefined>(resolve => {
    const importSection=this.shadowRoot.querySelector('[data-route="import"]')
    const input=importSection.querySelector<HTMLInputElement>('.wallet-import-backup')
    const button=importSection.querySelector<HTMLButtonElement>('.wallet-import-confirm')
    const finish=(value?:string)=>{
      request.signal.removeEventListener('abort',cancel)
      button.removeEventListener('click',confirm)
      this.awaitingImportBackup=false
      this.#clearQrImport()
      resolve(value)
    }
    const cancel=()=>finish()
    const confirm=()=>{
      if(this.qrReadingImage || this.qrCameraOpen || request.signal.aborted)return
      if(!input.value.trim()){this.loginError='Enter your encrypted backup or recovery phrase first.';return}
      finish(input.value)
    }
    request.signal.addEventListener('abort',cancel,{once:true})
    button.addEventListener('click',confirm)
    if(request.signal.aborted)cancel()
  })

  async #handleImport(password) {
    const network=getSelectedNetwork().network
    const request=new AbortController()
    this.#importRequest=request
    const assertCurrent=()=>{
      if(request.signal.aborted||!this.shown||!this.isConnected||network!==getSelectedNetwork().network)throw Error('Import cancelled; nothing was saved.')
    }
    try {
      await acquireBrowserStorageLease()
      assertCurrent()
      this.importing=true;this.awaitingImportBackup=true
      this.#clearQrImport()
      this.shadowRoot.querySelector<HTMLInputElement>('.wallet-password').value=''
      this.shadowRoot.querySelector('input:focus')?.blur()
      this.headline='Import wallet';this.subline=network==='leofcoin:pq-research-h3'?'Scan your encrypted wallet QR, choose an image or paste a backup.':'Paste your encrypted backup or PQ recovery phrase'
      await this.requestRender()
      assertCurrent()
      this.#pages.select('import')
      const encrypted=await this.#waitForKey(request)
      if(encrypted===undefined||request.signal.aborted)return false
      assertCurrent()
      const identityController = new IdentityController(network)

      if(network==='leofcoin:pq-research-h3'){
        const Wallet=await getH3Wallet(),phrase=typeof encrypted==='string'&&!encrypted.trimStart().startsWith('{')
        const imported=phrase?new Wallet():await identityController.import(password,encrypted)
        try{
          if(phrase)await imported.recover(encrypted.trim())
          imported.bindChainId(H3_CHAIN_ID)
          const wallet={identity:await imported.exportProfile(password),accounts:[['Leofcoin account',imported.selectedAccount,imported.selectedAccount]],selectedAccount:imported.selectedAccount,selectedAccountIndex:0}
          await this.#storeNewWallet(wallet,identityController.network,assertCurrent)
        }finally{imported.destroy()}
        this.importing=false;await this.#handleLogin(password);return true
      }
      const pq = network === 'leofcoin:pq'
      const phrase = pq && typeof encrypted === 'string' && !encrypted.trimStart().startsWith('{')
      const imported = phrase ? new PqWallet() : await identityController.import(password, encrypted)
      if (pq !== (imported instanceof PqWallet)) {
        if (imported instanceof PqWallet) imported.destroy()
        throw new Error('Select the matching network before importing this wallet.')
      }
      let wallet
      if (imported instanceof PqWallet) {
        try {
          if (phrase) await imported.recover(encrypted.trim())
          wallet = { identity: await imported.exportProfile(password), accounts: await imported.accounts,
            selectedAccount: imported.selectedAccount, selectedAccountIndex: 0 }
        } finally { imported.destroy() }
      } else {
        const multiWIF = new Uint8Array(await encrypt(password, await imported.multiWIF))
        const external = await imported.account(1).external(1)
        const externalAddress = await external.address
        const internal = await imported.account(1).internal(1)
        const internalAddress = await internal.address
        wallet = {
          identity: {
            multiWIF: base58.encode(multiWIF),
            walletId: await external.id
          },
          accounts: [['main account', externalAddress, internalAddress]],
          selectedAccount: externalAddress,
          selectedAccountIndex: 0
        }
      }
      await this.#storeNewWallet(wallet, identityController.network, assertCurrent)
      this.importing = false
      await this.#handleLogin(password)
      return true
    } catch (error) {
      if(request.signal.aborted)return false
      throw error
    } finally {
      if(this.#importRequest===request){
        this.#importRequest=undefined;this.importing=false;this.awaitingImportBackup=false;this.#clearQrImport()
        if(this.shown){
          this.headline='Welcome!';this.subline='Create a wallet or import one to continue'
          this.shadowRoot.querySelector('input:focus')?.blur();this.#pages?.select('login')
        }
      }
    }
  }

  async #startOwnedChain(password) {
    assertClassicalWalletStartup(document.querySelector('app-shell').wallet)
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
    await acquireBrowserStorageLease()
    const network = getSelectedNetwork()
    const wallet = document.querySelector('app-shell').wallet
    const genesis = network.key === 'pq' ? await loadPqGenesis() : undefined
    const identity = genesis ? globalThis.identityController.bindPqNode(genesis.chainId, wallet.selectedAccount) : undefined
    let startupPassword = password
    password = undefined
    let follower
    const session = createBrowserNodeTabs({
      network: network.network,
      scope: genesis ? `${network.network}:${genesis.chainId}:${identity.id}` : network.network,
      start: async () => {
        follower?.uninstall()
        pubsub.publish('node:starting', true)
        const credential = startupPassword
        startupPassword = undefined
        if (getSelectedNetwork().key !== network.key) throw new Error('Network changed. Reload your browser node.')
        if (genesis) {
          const selected = document.querySelector('app-shell').wallet
          assertPqStartup(selected, credential)
          if (globalThis.identityController.bindPqNode(genesis.chainId, selected.selectedAccount) !== identity)
            throw new Error('Wallet changed while waiting for the main tab.')
          await startPqBrowserNode(genesis, identity)
          return { chain: globalThis.chain, peernet: globalThis.peernet, pubsub: globalThis.pubsub,
            stores: Object.fromEntries(TAB_STORES.map(name => [name, globalThis[`${name}Store`]])) }
        }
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
    const { networkVersion } = getSelectedNetwork()
    let importee
    if (direct) {
      importee = await import('@leofcoin/endpoint-clients/direct')
      globalThis.client = new importee.default('', networkVersion)
    } else {
      importee = await import('@leofcoin/endpoint-clients/ws')
      globalThis.client = await new importee.default('wss://ws-remote.leofcoin.org', networkVersion)
      // @ts-ignore
      globalThis.client.init && (await globalThis.client.init())
    }
  }

  async loadChain(password, direct = true) {
    try {
      const wallet = document.querySelector('app-shell').wallet
      const network = getSelectedNetwork()
      if(network.key==='h3'){if(password!==undefined||!direct)throw new Error('This testnet requires its local browser node');assertPqWalletSelection(wallet);globalThis.identityController.bindPqNode(H3_CHAIN_ID,wallet.selectedAccount);await startH3BrowserNode();return}
      if (network.key === 'pq') {
        assertPqStartup(wallet, password, direct)
        if (globalThis.chain) {
          const current = await globalThis.chain.getChainIdentity()
          if (current.network !== network.network || current.chainId !== network.chainId ||
              globalThis.peernet?.selectedAccount !== wallet.selectedAccount)
            throw new Error('Reload to switch PQ chains or accounts.')
        }
      } else assertClassicalWalletStartup(wallet)
      if (globalThis.chain) return
      pubsub.publish('node:starting', true)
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
      await globalThis.identityController.unlock(password)

      await this.#handleAfterLogin(wallet)
      this.#dismiss()
      if (['leofcoin:pq-wallet-profile','leofcoin:pq-h3-research-wallet-profile'].includes(wallet.identity.format)) {
        this.loadChain(undefined)
      } else {
        this.loadChain(password)
      }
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
      </form>
    `
  }

  get #nodeSourceTemplate() {
    const network = getSelectedNetwork()
    if (['pq','h3'].includes(network.key)) return html`
      <section class="node-source" aria-label="Chain information source">
        <p class="node-source-heading">${network.label} · Browser node</p>
        <p class="source-note">This network uses a separate PQ wallet. Switch networks to open your classical wallet.</p>
        <code title=${displayIdentifier(network.chainId)}>${compactIdentifier(network.chainId, 15, 8)}</code>
        ${network.key==='h3'?html`<local-native-node></local-native-node>`:''}
      </section>
    `
    return html`
      <section class="node-source" aria-label="Chain information source">
        <p class="node-source-heading">Chain information source</p>
        ${this.localNode ? html`
          <button class="source-option" type="button" data-node-preference="local-first"
            aria-pressed=${this.explorerSourcePreference === 'local-first'} ?disabled=${this.busy}>
            <span>Local node · connected</span>
            <small>${network.label} · ${this.localNode.synced ? 'Synced' : 'Syncing'} · block ${String(this.localNode.tipIndex)} · ${this.localNode.connectedPeers} peers</small>
            <code title=${displayIdentifier(this.localNode.chainId)}>${compactIdentifier(this.localNode.chainId, 15, 8)}</code>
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

      .wallet-import, .wallet-qr-options { box-sizing:border-box; display:grid; gap:12px; min-width:0; width:100%; }
      .wallet-import label { display:grid; gap:6px; min-width:0; font-size:12px; color:var(--md-sys-color-on-surface-variant); }
      .wallet-qr-options { padding:12px; border:1px solid var(--md-sys-color-outline-variant); border-radius:14px; }
      .wallet-qr-options p { margin:0; font-size:12px; line-height:1.55; overflow-wrap:anywhere; }
      .wallet-qr-camera { display:block; width:100%; max-height:220px; background:#161616; border-radius:10px; object-fit:contain; }
      .wallet-qr-camera[hidden] { display:none; }
      .wallet-qr-file { padding:8px; font-size:12px; }
      .wallet-qr-address { display:grid; gap:5px; } .wallet-qr-address code { font-size:11px; overflow-wrap:anywhere; }
      .wallet-qr-feedback { color:var(--md-sys-color-primary); }
      .passkey-hint { margin: 0 0 8px; font-size: 13px; text-align: center; line-height: 1.5; }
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
        ${this.mnemonic ? '<custom-tab type="round" data-route="encrypted">Encrypted</custom-tab>' : ''}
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
          <p>${this.mnemonic || ''}</p>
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
        ${this.busy && !this.awaitingImportBackup ? html`<p role="status">Working…</p>` : ''}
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

          <flex-column data-route="import" class="wallet-import">
            ${getSelectedNetwork().key==='h3'?html`<section class="wallet-qr-options" aria-label="Encrypted wallet QR import">
              <p>Scan the QR from your Leofcoin CLI. Only an encrypted H3 backup for this exact chain is accepted. Camera and image decoding stay on this device.</p>
              <button type="button" class="secondary-button" ?disabled=${!this.awaitingImportBackup||this.qrReadingImage} @click=${()=>{if(this.qrCameraOpen){this.#stopQrScanner();this.qrImportStatus='Camera stopped. Choose an image or paste your encrypted profile.'}else void this.#startWalletQr()}}>${this.qrCameraOpen?'Stop camera':'Scan wallet QR with camera'}</button>
              <video class="wallet-qr-camera" ?hidden=${!this.qrCameraOpen} muted playsinline aria-label="Wallet QR camera preview"></video>
              <label>Or choose a QR image (PNG or JPEG, max 4 MB)<input class="wallet-qr-file" type="file" accept="image/png,image/jpeg" ?disabled=${!this.awaitingImportBackup||this.qrReadingImage} @change=${this.#readWalletQrFile}></label>
              ${this.qrImportStatus?html`<p role="status" class="wallet-qr-feedback">${this.qrImportStatus}</p>`:''}
              ${this.qrImportAddress?html`<p class="wallet-qr-address"><strong>Wallet address</strong><code>${this.qrImportAddress}</code></p>`:''}
            </section>`:''}
            <label>Paste your encrypted backup or recovery phrase<input class="wallet-import-backup" type="password" placeholder="Wallet backup or PQ recovery phrase" aria-label="Wallet backup or recovery phrase" tabindex="0" autocomplete="off" ?disabled=${!this.awaitingImportBackup} @input=${this.#clearQrOnManualInput}/></label>
            <div class="entry-actions"><button class="secondary-button" type="button" ?disabled=${!this.awaitingImportBackup} @click=${this.#abortImport}>Cancel</button><button class="primary-button wallet-import-confirm" type="button" ?disabled=${!this.awaitingImportBackup||this.qrCameraOpen||this.qrReadingImage}>Import wallet</button></div>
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
