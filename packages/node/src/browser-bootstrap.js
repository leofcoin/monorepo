import { freezeDocumentNetwork, getSelectedNetwork, setSelectedNetwork } from './network-selection.js'

/** A new document is the network boundary. Never import both wallet entry points. */
export async function startBrowserApp({ document, location, storage, network = getSelectedNetwork(storage),
  secureContext, topLevel = true, confirmSwitch = () => true, importModule = url => import(url) } = {}) {
  const shell = document.querySelector('app-shell')
  const pqRoot = document.getElementById('pq-workspace')
  if (network.mode !== 'pq-private' && !network.unavailableReason) {
    pqRoot.remove()
    await importModule(new URL('./shell.js', document.baseURI).href)
    return 'classical-shell'
  }

  // Do not define, mount, unlock or even load the classical shell in PQ mode.
  shell.remove()
  pqRoot.hidden = false
  document.getElementById('pq-mode-label').textContent = `Leofcoin · ${network.label}`
  const template = document.getElementById('pq-wallet-template')
  pqRoot.append(template.content.cloneNode(true))
  template.remove()
  const style = document.createElement('link')
  style.rel = 'stylesheet'
  style.href = new URL('./pq-wallet.css', document.baseURI).href
  document.head.append(style)
  const returnButton = document.getElementById('return-to-peach')
  const error = document.getElementById('pq-mode-error')
  returnButton.onclick = () => {
    if (!confirmSwitch('Close the PQ private wallet and reload into Peach testnet? Any unsaved work will be lost.')) return
    try { setSelectedNetwork('peach', storage); location.reload() }
    catch (failure) { error.textContent = failure instanceof Error ? failure.message : String(failure) }
  }
  const blocked = message => {
    document.getElementById('status').textContent = message
    for (const control of pqRoot.querySelectorAll('button, input, textarea, select'))
      if (control !== returnButton) control.disabled = true
    return 'pq-blocked'
  }
  if (network.unavailableReason) return blocked(network.unavailableReason)
  const local = location.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(location.hostname)
  if (!local || !secureContext || !topLevel) return blocked('PQ mode is blocked outside a trusted top-level loopback origin. No wallet has been opened.')
  // The normal server also serves the classical UI. Tighten this fresh PQ
  // document before importing any wallet code, without affecting Peach.
  const policy = document.createElement('meta')
  policy.httpEquiv = 'Content-Security-Policy'
  policy.content = "default-src 'none'; script-src 'self' 'wasm-unsafe-eval'; style-src 'self'; worker-src 'self' blob:; connect-src 'self'; img-src 'self' data:; base-uri 'none'; form-action 'none'"
  document.head.append(policy)
  try {
    const entry = await importModule(new URL('./pq-wallet.js', document.baseURI).href)
    if (entry?.PQ_ENTRY_AVAILABLE !== true) return blocked('This build has no exact H3 compact wallet candidate. Rebuild with the trusted H3 package before unlocking. No classical fallback.')
    if (await entry.mountPqWallet({ document, location, secureContext, topLevel, storage, mode: 'integrated' }) !== true)
      return blocked(document.getElementById('status').textContent || 'The PQ wallet could not initialize safely. No classical fallback.')
    return 'pq-workspace'
  } catch (failure) {
    return blocked(`PQ wallet blocked: ${failure instanceof Error ? failure.message : 'could not initialize'}. No classical fallback.`)
  }
}

if (typeof window !== 'undefined' && globalThis.document) {
  let storage, network
  try { storage = globalThis.localStorage; network = freezeDocumentNetwork() }
  catch { network = { key: 'unavailable', label: 'Network unavailable', unavailableReason: 'Browser network storage is unavailable. No wallet has been opened.' } }
  await startBrowserApp({ document: globalThis.document, location: globalThis.location, storage,
    network, secureContext: globalThis.isSecureContext, topLevel: window.top === window, confirmSwitch: message => window.confirm(message) })
}
