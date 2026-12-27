import assert from 'node:assert/strict'
import test from 'node:test'
import { startBrowserApp } from '../src/browser-bootstrap.js'
import { NETWORK_STORAGE_KEY } from '../src/network-selection.js'
import { H3_PROFILE_CATALOG_KEY } from '../src/controllers/pq-h3-profile-catalog.js'
import { ml_dsa87 } from '@noble/post-quantum/ml-dsa.js'
import { pqH3Address } from '@leofcoin/lib/pq-h3-address'
import {createPqH3Genesis,encodePqH3Genesis,validatePqH3Genesis} from '@leofcoin/lib/pq-h3-genesis'
import {verifyH3Transfer} from '@leofcoin/lib/pq-h3-transactions'

const integratedMode = process.env.LEOFCOIN_TEST_INTEGRATED_PQ_MODE
function memory(key = null) {
  const records = new Map([['classical-wallet', 'classical fixture — untouched']])
  if (key !== null) records.set(NETWORK_STORAGE_KEY, key)
  const accessed = []
  return { records, accessed, getItem(name) { accessed.push(name); return records.get(name) ?? null },
    setItem(name, value) { accessed.push(name); records.set(name, value) } }
}
function page(key = null, { hostname = '127.0.0.1', protocol = 'http:', storage = memory(key) } = {}) {
  const controls = new Map(), downloads = []
  const makeElement = id => ({ id, textContent: '', value: '', files: [], disabled: false, removed: false, children: [],
    hidden: true, remove() { this.removed = true }, append(child) { this.children.push(child) },
    replaceChildren(...children) { this.children = children; this.value = '' },
    querySelectorAll() { return [...controls.values()].filter(control => id !== 'pq-wallet-main' || control.id !== 'return-to-peach') } })
  const control = id => {
    if (!controls.has(id)) controls.set(id, makeElement(id))
    return controls.get(id)
  }
  const shell = control('app-shell'), root = control('pq-workspace'), template = control('pq-wallet-template')
  const returnButton = control('return-to-peach')
  template.content = { cloneNode: () => ({ cloned: true }) }
  const location = { hostname, protocol, reloadCount: 0, reload() { this.reloadCount++ } }
  const document = { baseURI: new URL('../www/index.html', import.meta.url).href, head: makeElement('head'),
    querySelector: name => name === 'app-shell' ? shell : undefined,
    getElementById: control, createElement(tag) {
      const element = makeElement(tag)
      if (tag === 'a') element.click = () => downloads.push(element.href)
      return element
    } }
  return { document, location, storage, control, shell, root, template, returnButton, downloads }
}

// The entry branches are tested independently of Chrome or any real wallet store.
test('normal boot dispatches one wallet realm, and stored Mainnet or invalid selection loads no wallet module', async () => {
  for (const [key, expected] of [[null, 'classical-shell'], ['peach', 'classical-shell'], ['pq', 'pq-workspace'], ['mainnet', 'pq-blocked'], ['invalid', 'pq-blocked']]) {
    const f = page(key), imported = []
    const mode = await startBrowserApp({ ...f, secureContext: true,
      importModule: async url => { imported.push(url); return { PQ_ENTRY_AVAILABLE: true, mountPqWallet: async () => true } } })
    assert.equal(mode, expected)
    if (expected === 'classical-shell') {
      assert.deepEqual(imported.map(url => url.split('/').pop()), ['shell.js'])
      assert.equal(f.root.removed, true)
      assert.equal(f.shell.removed, false)
    } else {
      assert.equal(f.shell.removed, true)
      assert.equal(f.root.hidden, false)
      assert.equal(f.template.removed, true)
      assert.equal(f.returnButton.disabled, false)
      if (key === 'pq') assert.deepEqual(imported.map(url => url.split('/').pop()), ['pq-wallet.js'])
      else assert.deepEqual(imported, [], 'no classical shell or PQ wallet bundle on blocked boot')
      assert.equal(f.storage.records.get(NETWORK_STORAGE_KEY), key, 'preserve explicit saved selection')
    }
  }
})

test('PQ is loopback-only, missing/failing provider blocks and explicit return does not import classical code in the same realm', async () => {
  const remote = page('pq', { hostname: 'public.example', protocol: 'https:' })
  let calls = 0
  assert.equal(await startBrowserApp({ ...remote, secureContext: true, importModule: async () => { calls++ } }), 'pq-blocked')
  assert.equal(calls, 0)
  assert.match(remote.control('status').textContent, /loopback/)
  const framed = page('pq')
  assert.equal(await startBrowserApp({ ...framed, secureContext: true, topLevel: false, importModule: async () => { calls++ } }), 'pq-blocked')
  assert.equal(calls, 0)
  for (const importer of [async () => ({ PQ_ENTRY_AVAILABLE: false }), async () => { throw new Error('module missing') },
    async () => ({ PQ_ENTRY_AVAILABLE: true, mountPqWallet: async () => false })]) {
    const f = page('pq')
    assert.equal(await startBrowserApp({ ...f, secureContext: true, importModule: importer }), 'pq-blocked')
    assert.equal(f.shell.removed, true)
    assert.equal(f.returnButton.disabled, false)
    f.returnButton.onclick()
    assert.equal(f.storage.records.get(NETWORK_STORAGE_KEY), 'peach')
    assert.equal(f.location.reloadCount, 1)
  }
})

test('ordinary built browser bootstrap exposes a fail-closed PQ stub without H3', { skip: integratedMode !== 'stub' }, async () => {
  const { startBrowserApp: built } = await import('../www/browser-bootstrap.js')
  const f = page('pq'), imported = []
  assert.equal(await built({ ...f, secureContext: true, importModule: async url => { imported.push(url); return import(url) } }), 'pq-blocked')
  assert.deepEqual(imported.map(url => url.split('/').pop()), ['pq-wallet.js'])
  assert.match(f.control('status').textContent, /no exact H3 compact wallet candidate/)
  assert.equal(f.storage.records.get(NETWORK_STORAGE_KEY), 'pq')
  assert.equal(f.shell.removed, true)
  assert.equal(f.returnButton.disabled, false)
})

test('actual integrated H3 bundle copies full compact address, verifies genesis, persists and signs binary transfer', {
  skip: integratedMode !== 'h3'
}, async t => {
  const {startBrowserApp:built}=await import('../www/browser-bootstrap.js')
  const globalNames=['navigator','addEventListener'],previous=new Map(globalNames.map(k=>[k,Object.getOwnPropertyDescriptor(globalThis,k)]))
  t.after(()=>{for(const [k,d] of previous){if(d)Object.defineProperty(globalThis,k,d);else delete globalThis[k]}})
  let copied;const events=new Map()
  Object.defineProperty(globalThis,'navigator',{configurable:true,value:{locks:{request:async(_k,_o,cb)=>cb({})},clipboard:{writeText:async text=>{copied=text}}}})
  Object.defineProperty(globalThis,'addEventListener',{configurable:true,value:(k,cb)=>events.set(k,cb)})
  const storage=memory('pq'),imported=[],oldKey='leofcoin:pq:encrypted-wallet-profiles:v1';storage.records.set(oldKey,'old encrypted fixture untouched')
  const open=async()=>{const f=page('pq',{storage});assert.equal(await built({...f,secureContext:true,importModule:async url=>{imported.push(url);return import(url)}}),'pq-workspace');return f}
  const password='Synthetic test fixture password only!',f=await open()
  assert.match(f.document.head.children.find(x=>x.httpEquiv==='Content-Security-Policy').content,/connect-src 'self'/)
  f.control('account-index').value='23';await f.control('create').onclick()
  assert.match(f.control('status').textContent,/New H3 test wallet/)
  const active=JSON.parse(f.control('wallet-info').textContent),recovery=f.control('generated-recovery').textContent
  assert.equal(active.accountIndex,23);assert.equal(recovery.split(' ').length,30);assert(active.address.length<=76&&active.address.startsWith('lfc3'))
  assert.equal(f.control('receive-address').value,active.address);await f.control('copy-address').onclick();assert.equal(copied,active.address)
  assert.equal(f.control('sign-transfer').disabled,true);assert.equal(f.control('download-profile').disabled,true)
  const members=Array.from({length:4},(_,i)=>{const k=ml_dsa87.keygen(new Uint8Array(32).fill(44+i));k.secretKey.fill(0);return {address:pqH3Address(k.publicKey),key:k.publicKey}}).sort((a,b)=>a.address<b.address?-1:1)
  const g=createPqH3Genesis({creator:members[0].address,target:'1000',initial:'1000',committee:members.map(m=>m.key),allocations:[...members.map(m=>({address:m.address,amount:'200'})),{address:active.address,amount:'200'}]})
  const raw=encodePqH3Genesis(g),genesis=validatePqH3Genesis(raw,g.chainId)
  const bind=async(view,expected=g.chainId)=>{view.control('genesis-file').files=[{size:raw.length,arrayBuffer:async()=>raw.slice().buffer}];view.control('expected-chain-id').value=expected;await view.control('bind-genesis').onclick()}
  await bind(f,'lfc-pq-research-h3:chain:'+'0'.repeat(128));assert.equal(JSON.parse(f.control('wallet-info').textContent).state,'unbound')
  await bind(f);assert.equal(JSON.parse(f.control('wallet-info').textContent).chainId,g.chainId)
  f.control('password').value=password;await f.control('save-profile').onclick();assert.match(f.control('status').textContent,/Encrypted chain-bound profile saved/)
  const data=storage.records.get(H3_PROFILE_CATALOG_KEY),saved=JSON.parse(data).profiles[0]
  assert(data&&!data.includes(recovery)&&!data.includes(password)&&!data.includes('"seed"'));assert.equal(saved.address,active.address);assert(!Object.hasOwn(saved,'walletId'));assert(!Object.hasOwn(saved,'publicKey'));assert.equal(saved.chainId,g.chainId)
  f.control('close-wallet').onclick();assert.equal(f.location.reloadCount,1);assert.equal(f.control('receive-address').value,'')
  const reopened=await open();assert.equal(JSON.parse(reopened.control('wallet-info').textContent).state,'idle')
  await bind(reopened);reopened.control('saved-profile').value=g.chainId+'/'+active.address
  reopened.control('password').value='Wrong synthetic test password';await reopened.control('unlock-saved-profile').onclick();assert.equal(JSON.parse(reopened.control('wallet-info').textContent).state,'genesis-ready')
  reopened.control('password').value=password;await reopened.control('unlock-saved-profile').onclick();assert.equal(JSON.parse(reopened.control('wallet-info').textContent).address,active.address)
  reopened.control('recipient').value='lfc-old';reopened.control('amount').value='5';reopened.control('nonce').value='1';reopened.control('timestamp').value='1000';await reopened.control('sign-transfer').onclick();assert.equal(reopened.downloads.length,0)
  reopened.control('recipient').value=members[0].address;await reopened.control('sign-transfer').onclick()
  assert.match(reopened.control('status').textContent,/not broadcast or finalized/);assert.equal(reopened.downloads.length,1)
  const rawTransfer=new Uint8Array(await(await fetch(reopened.downloads[0])).arrayBuffer()),tx=verifyH3Transfer(genesis,rawTransfer)
  assert.equal(tx.from,active.address);assert.equal(tx.recipient,members[0].address);assert.equal(tx.amount,5n);assert(rawTransfer.length<8000)
  reopened.returnButton.onclick();assert.equal(storage.records.get(NETWORK_STORAGE_KEY),'peach');assert.equal(reopened.location.reloadCount,1);events.get('pagehide')();assert.equal(reopened.control('receive-address').value,'')
  assert(storage.accessed.every(k=>[NETWORK_STORAGE_KEY,H3_PROFILE_CATALOG_KEY].includes(k)));assert.equal(storage.records.get(oldKey),'old encrypted fixture untouched');assert.equal(storage.records.get('classical-wallet'),'classical fixture — untouched')
  assert(imported.every(url=>url.endsWith('/pq-wallet.js')))
})
