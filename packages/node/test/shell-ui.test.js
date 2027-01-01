import assert from 'node:assert/strict'
import test from 'node:test'
import { createServer } from 'node:http'
import { readFile, mkdtemp, rm, writeFile, realpath } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { resolve, join, extname, sep } from 'node:path'
import { fork, spawn, execFileSync } from 'node:child_process'
import { once } from 'node:events'
import { fileURLToPath } from 'node:url'
import { encodeWire, BINARY_CONTENT_TYPE } from '@leofcoin/binary'

// Opt in after `npm run build`; uses only a local fixture and native CDP.
// RUN_SHELL_UI_TESTS=1 CHROME_BIN="/path/to/chrome" node --test test/shell-ui.test.js
const runShellUiTests = process.env.RUN_SHELL_UI_TESTS === '1' && Boolean(process.env.CHROME_BIN)

test('passkey settings and unlock use real WebAuthn PRF, retain accounts and preserve password fallback', {
  skip: !runShellUiTests, timeout: 45000
}, async t => {
  const { default: generateAccount } = await import('@leofcoin/generate-account')
  const password = 'isolated-passkey-ui-password'
  const wallet = await generateAccount(password, 'leofcoin:peach')
  const { evaluate, waitFor, call, resize, errors } = await createShellFixture(t)
  await call('WebAuthn.enable', { enableUI: false })
  const { authenticatorId } = await call('WebAuthn.addVirtualAuthenticator', { options: {
    protocol: 'ctap2', ctap2Version: 'ctap2_1', transport: 'internal',
    hasResidentKey: true, hasUserVerification: true, hasPrf: true,
    isUserVerified: true, automaticPresenceSimulation: true
  } })
  await evaluate(`const fixtureCreateCredential = navigator.credentials.create.bind(navigator.credentials);
    const fixtureGetCredential = navigator.credentials.get.bind(navigator.credentials);
    globalThis.fixturePasskeyAssertionGestures = [];
    navigator.credentials.create = async options => {
      const credential = await fixtureCreateCredential(options);
      if (navigator.userActivation.isActive) {
        const popup = window.open('about:blank');
        if (!popup) throw Error('Could not consume fixture user activation');
        popup.close();
      }
      if (navigator.userActivation.isActive) throw Error('Fixture user activation was not consumed');
      return credential;
    };
    navigator.credentials.get = options => {
      const active = navigator.userActivation.isActive;
      fixturePasskeyAssertionGestures.push(active);
      if (!active) return Promise.reject(new DOMException('Fresh user gesture required', 'NotAllowedError'));
      return fixtureGetCredential(options);
    }; true`)
  await evaluate(`globalThis.fixturePasskeyWallet = ${JSON.stringify(wallet)};
    globalThis.fixturePasskeyData = new Map(Object.entries({
      identity: JSON.stringify(fixturePasskeyWallet.identity), accounts: JSON.stringify(fixturePasskeyWallet.accounts),
      selectedAccount: fixturePasskeyWallet.accounts[0][1], selectedAccountIndex: '0'
    }));
    globalThis.walletStore = { has: async key => fixturePasskeyData.has(key),
      get: async key => new TextEncoder().encode(fixturePasskeyData.get(key)),
      put: async (key,value) => fixturePasskeyData.set(key,value), delete: async key => fixturePasskeyData.delete(key) };
    location.hash = '#!/settings'; true`)
  await waitFor(`shell.shadowRoot.querySelector('settings-view')?.passkeyStatus`)
  await evaluate(`globalThis.settings = shell.shadowRoot.querySelector('settings-view'); true`)
  assert.equal(await evaluate('settings.passkeyStatus.reason'), '')
  await evaluate(`settings.shadowRoot.querySelector('[name="passkey-password"]').value = 'wrong-password';
    settings.shadowRoot.querySelector('.passkey-form').requestSubmit(); true`)
  await waitFor('!settings.passkeyBusy && settings.passkeyFailure')
  assert.match(await evaluate('settings.passkeyFailure'), /Check your password/)
  assert.equal((await call('WebAuthn.getCredentials', { authenticatorId })).credentials.length, 0)
  await evaluate(`settings.shadowRoot.querySelector('[name="passkey-password"]').value = ${JSON.stringify(password)};
    settings.shadowRoot.querySelector('.passkey-form').requestSubmit(); true`)
  await waitFor('settings.passkeyVerificationPending || settings.passkeyFailure')
  assert.equal(await evaluate('settings.passkeyFailure'), '')
  assert.equal(await evaluate(`fixturePasskeyData.has('passkey-unlock-v1')`), false)
  await call('Runtime.evaluate', { expression: `if (navigator.userActivation.isActive) window.open('about:blank')?.close();
    settings.shadowRoot.querySelector('[data-action="verify-passkey"]').click()`, userGesture: false })
  await waitFor('!settings.passkeyBusy && settings.passkeyFailure')
  assert.match(await evaluate('settings.passkeyFailure'), /Passkey created, but verification was blocked/)
  assert.equal(await evaluate('settings.passkeyStatus.enabled'), false)
  assert.equal(await evaluate(`fixturePasskeyData.has('passkey-unlock-v1')`), false)
  await evaluate(`settings.shadowRoot.querySelector('[name="passkey-password"]').value = ${JSON.stringify(password)};
    settings.shadowRoot.querySelector('.passkey-form').requestSubmit(); true`)
  await waitFor('settings.passkeyVerificationPending || settings.passkeyFailure')
  assert.equal(await evaluate('settings.passkeyFailure'), '')
  await evaluate(`settings.shadowRoot.querySelector('[data-action="verify-passkey"]').click(); true`)
  await waitFor('!settings.passkeyBusy && (settings.passkeyStatus.enabled || settings.passkeyFailure)')
  assert.equal(await evaluate('settings.passkeyFailure'), '')
  assert.equal(await evaluate('settings.passkeyStatus.enabled'), true)
  assert.equal((await call('WebAuthn.getCredentials', { authenticatorId })).credentials.length, 2)
  assert.equal(await evaluate(`fixturePasskeyData.get('passkey-unlock-v1').includes(${JSON.stringify(password)})`), false)
  for (const width of [1280, 390, 320]) {
    await resize(width)
    assert.equal(await evaluate('settings.scrollWidth <= settings.clientWidth'), true, `Passkey settings overflow at ${width}`)
  }
  await evaluate(`globalThis.passkeyLogin = document.createElement('login-screen'); document.body.append(passkeyLogin);
    globalThis.fixtureUnlocks = 0;
    passkeyLogin.loadChain = async password => { if(password !== ${JSON.stringify(password)}) throw Error('Unexpected fixture password'); fixtureUnlocks++ };
    void passkeyLogin.requestLogin(true); true`)
  await waitFor(`passkeyLogin.passkeyEnabled && passkeyLogin.shadowRoot.querySelector('[data-route-action="passkey"]')`)
  await evaluate(`passkeyLogin.shadowRoot.querySelector('[data-route-action="passkey"]').click(); true`)
  await waitFor('!passkeyLogin.busy && (!passkeyLogin.shown || passkeyLogin.loginError)')
  assert.equal(await evaluate('passkeyLogin.loginError'), '')
  assert.equal(await evaluate('fixtureUnlocks'), 1)
  assert.equal(await evaluate('shell.wallet.selectedAccount'), wallet.accounts[0][1])
  const signatureLength = await evaluate(`const signer = await identityController.signer(shell.wallet.selectedAccount);
    (await signer.sign(new Uint8Array(32))).length`)
  assert.ok(signatureLength >= 64, 'real original wallet is usable, not just a dismissed login screen')
  await evaluate(`void passkeyLogin.requestLogin(true); true`)
  await waitFor('passkeyLogin.shown && !passkeyLogin.busy')
  await call('WebAuthn.setAutomaticPresenceSimulation', { authenticatorId, enabled: false })
  await evaluate(`passkeyLogin.shadowRoot.querySelector('[data-route-action="passkey"]').click(); true`)
  await waitFor(`passkeyLogin.busy && passkeyLogin.shadowRoot.textContent.includes('Cancel passkey unlock')`)
  await evaluate(`Array.from(passkeyLogin.shadowRoot.querySelectorAll('button')).find(button => button.textContent === 'Cancel passkey unlock').click(); true`)
  await waitFor('!passkeyLogin.busy && passkeyLogin.loginError')
  assert.match(await evaluate('passkeyLogin.loginError'), /cancelled or timed out/)
  assert.equal(await evaluate('fixtureUnlocks'), 1)
  await evaluate(`passkeyLogin.shadowRoot.querySelector('.wallet-password').value = ${JSON.stringify(password)};
    passkeyLogin.shadowRoot.querySelector('[data-route-action="login"]').click(); true`)
  await waitFor('!passkeyLogin.busy && !passkeyLogin.shown')
  assert.equal(await evaluate('fixtureUnlocks'), 2)
  await evaluate(`window.confirm = () => true; settings.shadowRoot.querySelector('[data-action="remove-passkey"]').click(); true`)
  await waitFor('!settings.passkeyBusy && !settings.passkeyStatus.configured')
  assert.equal(await evaluate(`fixturePasskeyData.has('identity') && fixturePasskeyData.has('accounts') && !fixturePasskeyData.has('passkey-unlock-v1')`), true)
  assert.equal((await call('WebAuthn.getCredentials', { authenticatorId })).credentials.length, 2, 'removal does not silently delete the OS credential')
  await call('WebAuthn.setAutomaticPresenceSimulation', { authenticatorId, enabled: true })
  await evaluate(`settings.shadowRoot.querySelector('[name="passkey-password"]').value = ${JSON.stringify(password)};
    settings.shadowRoot.querySelector('.passkey-form').requestSubmit(); true`)
  await waitFor('settings.passkeyVerificationPending || settings.passkeyFailure')
  assert.equal(await evaluate('settings.passkeyVerificationPending'), true)
  await evaluate(`settings.shadowRoot.querySelector('[data-action="cancel-passkey"]').click(); true`)
  await waitFor('!settings.passkeyBusy && settings.passkeyFailure')
  assert.match(await evaluate('settings.passkeyFailure'), /cancelled or timed out/)
  assert.equal(await evaluate('settings.passkeyVerificationPending'), false)
  assert.equal(await evaluate(`Boolean(settings.shadowRoot.querySelector('[data-action="verify-passkey"]'))`), false)
  assert.equal(await evaluate(`fixturePasskeyData.has('passkey-unlock-v1')`), false)
  assert.deepEqual(await evaluate('fixturePasskeyAssertionGestures'), [false, true, true, true])
  assert.deepEqual(errors, [])
})

test('browser login unlocks a workspace v8 PQ profile without forwarding its password', {
  skip: !runShellUiTests, timeout: 30000
}, async t => {
  const { PqWallet, PQ_NETWORK, PQ_SCHEME } = await import('@leofcoin/pq-wallet')
  const password = 'isolated-pq-v8-login-password'
  const wallet = PqWallet.fromSeed(new Uint8Array(64).fill(17), 7)
  t.after(() => wallet.destroy())
  const profile = {
    format: 'leofcoin:pq-wallet-profile', version: 1, network: PQ_NETWORK, scheme: PQ_SCHEME,
    accountIndex: wallet.accountIndex, walletId: wallet.id, address: wallet.selectedAccount,
    encryptedBackup: await wallet.export(password)
  }
  const { evaluate, waitFor, errors } = await createShellFixture(t)
  await evaluate(`
    localStorage.setItem('leofcoin:selected-network:v2', 'pq')
    globalThis.pqLoginData = new Map(Object.entries({
      identity: JSON.stringify(${JSON.stringify(profile)}),
      accounts: JSON.stringify([['PQ account', ${JSON.stringify(profile.address)}, ${JSON.stringify(profile.address)}]]),
      selectedAccount: ${JSON.stringify(profile.address)}, selectedAccountIndex: '0'
    }));
    globalThis.pqWalletStore = { has: async key => pqLoginData.has(key),
      get: async key => new TextEncoder().encode(pqLoginData.get(key)),
      put: async (key, value) => pqLoginData.set(key, value), delete: async key => pqLoginData.delete(key) };
    globalThis.pqLogin = document.createElement('login-screen'); document.body.append(pqLogin);
    globalThis.pqLoginCalls = [];
    pqLogin.loadChain = async credential => pqLoginCalls.push(credential === undefined ? 'none' : 'forwarded');
    void pqLogin.requestLogin(true); true
  `)
  await waitFor(`pqLogin.shown && pqLogin.shadowRoot.querySelector('[data-route-action="login"]')`)
  await evaluate(`pqLogin.shadowRoot.querySelector('.wallet-password').value = ${JSON.stringify(password)};
    pqLogin.shadowRoot.querySelector('[data-route-action="login"]').click(); true`)
  await waitFor('!pqLogin.busy && (!pqLogin.shown || pqLogin.loginError)')
  assert.equal(await evaluate('pqLogin.loginError'), '')
  assert.deepEqual(await evaluate('pqLoginCalls'), ['none'])
  assert.equal(await evaluate('shell.wallet.selectedAccount'), profile.address)
  assert.match(await evaluate(`try {
    await (await identityController.signer(shell.wallet.selectedAccount)).sign(new Uint8Array(32))
  } catch (error) { error.message }`), /validated chain binding/)
  assert.deepEqual(errors, [])
})

test('Spaces UI joins, manages moderator channels, keeps histories separate and revokes future access', {
  skip: !runShellUiTests, timeout: 30000
}, async t => {
  const { default: generateAccount } = await import('@leofcoin/generate-account')
  const { default: IdentityController } = await import('../src/controllers/identity.ts')
  const { createDeviceCertificate } = await import('../src/controllers/chat-security.js')
  const network = 'leofcoin:peach'
  async function testDevice() {
    const password = 'isolated-spaces-browser-test'
    const wallet = await generateAccount(password, network)
    globalThis.walletStore = { get: async () => new TextEncoder().encode(JSON.stringify(wallet.accounts)) }
    const identity = new IdentityController(network, wallet); await identity.unlock(password)
    const account = wallet.accounts[0][1], deviceId = crypto.randomUUID(), peerId = `test-${deviceId}`
    // Extractable keys exist only in this synthetic fixture, never a real wallet or saved device.
    const encryption = await crypto.subtle.generateKey({name:'ECDH',namedCurve:'P-256'},true,['deriveKey'])
    const signing = await crypto.subtle.generateKey({name:'ECDSA',namedCurve:'P-256'},true,['sign','verify'])
    const keys = {encryption:{privateKey:encryption.privateKey,publicKey:new Uint8Array(await crypto.subtle.exportKey('raw',encryption.publicKey))},
      signing:{privateKey:signing.privateKey,publicKey:new Uint8Array(await crypto.subtle.exportKey('raw',signing.publicKey))}}
    const signer = await identity.signer(account)
    const certificate = await createDeviceCertificate({account,network,deviceId,peerId,keys,signWithAccount:signer.sign})
    return {account,network,deviceId,peerId,certificate,
      encryption:await crypto.subtle.exportKey('jwk',encryption.privateKey),signing:await crypto.subtle.exportKey('jwk',signing.privateKey),
      encryptionPublic:[...keys.encryption.publicKey],signingPublic:[...keys.signing.publicKey]}
  }
  const ownerDevice = await testDevice(), memberDevice = await testDevice()
  const fixture = await createShellFixture(t)
  const member = await fixture.newTab()
  const memberWait = expression => member.evaluate(`await new Promise((resolve,reject)=>{let tries=0;const timer=setInterval(()=>{
    if(${expression}){clearInterval(timer);resolve()}else if(++tries>150){clearInterval(timer);reject(Error(chat.error||'Member UI timed out'))}},20)});true`)
  async function seed(evaluate, device) {
    await evaluate(`
      await import('/chat.js'); shell.style.display='none';
      const fixtureDevice = ${JSON.stringify(device)};
      fixtureDevice.keys = {encryption:{privateKey:await crypto.subtle.importKey('jwk',fixtureDevice.encryption,{name:'ECDH',namedCurve:'P-256'},false,['deriveKey']),publicKey:new Uint8Array(fixtureDevice.encryptionPublic)},
        signing:{privateKey:await crypto.subtle.importKey('jwk',fixtureDevice.signing,{name:'ECDSA',namedCurve:'P-256'},false,['sign']),publicKey:new Uint8Array(fixtureDevice.signingPublic)}};
      await new Promise((resolve,reject)=>{
        const request=indexedDB.open('leofcoin-chat-devices',2);
        request.onupgradeneeded=()=>{request.result.createObjectStore('devices',{keyPath:'id'});request.result.createObjectStore('spaces',{keyPath:'id'})};
        request.onerror=()=>reject(request.error);
        request.onsuccess=()=>{const db=request.result,tx=db.transaction('devices','readwrite');
          tx.objectStore('devices').put({id:fixtureDevice.network+':'+fixtureDevice.account,...fixtureDevice});
          tx.oncomplete=()=>{db.close();resolve()};tx.onerror=()=>reject(tx.error)};
      });
      globalThis.fixturePackets=[]; globalThis.fixtureHeldPackets=[];globalThis.fixtureHoldPackets=false;
      globalThis.chatBroker=new BroadcastChannel('isolated-chat-spaces-test');
      globalThis.peernet={id:fixtureDevice.peerId,
        subscribe:async(topic,handler)=>{chatBroker.onmessage=event=>handler(event.data);return()=>chatBroker.onmessage=null},
        publish:async(topic,packet)=>{if(!(packet instanceof Uint8Array))throw Error('Non-binary packet');fixturePackets.push(packet);
          if(fixtureHoldPackets)fixtureHeldPackets.push(packet);else chatBroker.postMessage(packet)}};
      globalThis.identityController={signer:async()=>({sign:async()=>{throw Error('Saved fixture device must not request wallet signing')}})};
      globalThis.chat=document.createElement('chat-view');chat.style.cssText='position:fixed;inset:0;font-family:system-ui;background:#191b20';
      chat.wallet={selectedAccount:fixtureDevice.account};document.body.append(chat);true;
    `)
    await evaluate(`await new Promise((resolve,reject)=>{let tries=0;const timer=setInterval(()=>{
      if(chat.connected){clearInterval(timer);resolve()}else if(++tries>150){clearInterval(timer);reject(Error(chat.error||'Chat startup timeout'))}},20)});true`)
  }
  await seed(fixture.evaluate, ownerDevice); await seed(member.evaluate, memberDevice)
  await fixture.evaluate(`chat.shadowRoot.querySelector('[aria-label="New conversation"]').click();await chat.updateComplete;
    const friend=chat.shadowRoot.querySelector('dialog input');friend.value=${JSON.stringify(memberDevice.peerId)};friend.dispatchEvent(new Event('input'));
    await chat.updateComplete;chat.shadowRoot.querySelector('dialog form').requestSubmit();true`)
  await fixture.waitFor(`chat.friends.includes(${JSON.stringify(memberDevice.peerId)}) && !chat.shadowRoot.querySelector('dialog')`)
  await fixture.evaluate(`chat.shadowRoot.querySelector('.space-actions button').click();await chat.updateComplete;
    const input=chat.shadowRoot.querySelector('dialog input');input.value='Community Space';input.dispatchEvent(new Event('input'));
    await chat.updateComplete;chat.shadowRoot.querySelector('dialog form').requestSubmit();true`)
  await fixture.waitFor(`chat.shadowRoot.querySelector('dialog')?.textContent.includes('Generate invitation')`)
  await fixture.evaluate(`[...chat.shadowRoot.querySelectorAll('dialog button')].find(button=>button.textContent.trim()==='Generate invitation').click();true`)
  await fixture.waitFor(`chat.generatedInvite && chat.inviteQr`)
  const link = await fixture.evaluate('chat.generatedInvite')
  assert.match(link, /#!\/chat\?invite=/)
  assert.equal(await fixture.evaluate(`chat.shadowRoot.querySelector('img.invite-qr').src.startsWith('data:image/png')`), true)
  await member.evaluate(`chat.applyRouteParameters({invite:${JSON.stringify(new URLSearchParams(new URL(link).hash.split('?')[1]).get('invite'))}});true`)
  await memberWait('chat.invitePreview')
  assert.equal(await member.evaluate(`chat.spaces.length`), 0, 'a valid link only opens a preview')
  assert.equal(await member.evaluate(`chat.shadowRoot.querySelector('dialog').textContent.includes('Community Space')`), true)
  await member.evaluate(`[...chat.shadowRoot.querySelectorAll('dialog button')].find(button=>button.textContent.trim()==='Request to join').click();true`)
  await fixture.waitFor(`chat.spaces[0]?.requests?.length === 1`)
  assert.equal(await member.evaluate(`chat.spaces[0].status`), 'requested')
  await fixture.evaluate(`[...chat.shadowRoot.querySelectorAll('dialog button')].find(button=>button.textContent.trim()==='Approve').click();true`)
  await member.evaluate(`await new Promise((resolve,reject)=>{let n=0;const timer=setInterval(()=>{
    if(chat.spaces[0]?.status==='joined'){clearInterval(timer);resolve()}else if(++n>150){clearInterval(timer);reject(Error(chat.error))}},20)});true`)
  await fixture.evaluate(`chat.shadowRoot.querySelector('[aria-label="Close dialog"]').click();await chat.updateComplete;
    const input=chat.shadowRoot.querySelector('.composer textarea');input.value='Hello, invited member!';input.dispatchEvent(new Event('input'));
    await chat.updateComplete;chat.shadowRoot.querySelector('.composer').requestSubmit();true`)
  await member.evaluate(`await new Promise((resolve,reject)=>{let n=0;const timer=setInterval(()=>{
    if(chat.messages.some(message=>message.text==='Hello, invited member!')){clearInterval(timer);resolve()}else if(++n>150){clearInterval(timer);reject(Error(chat.error))}},20)});true`)
  assert.equal(await fixture.evaluate(`fixturePackets.every(packet=>!new TextDecoder().decode(packet).includes('Hello, invited member!'))`), true)
  await fixture.evaluate(`chat.shadowRoot.querySelector('[aria-label="Conversation settings"]').click();true`)
  await fixture.waitFor(`chat.shadowRoot.querySelector('dialog')?.open`)
  await fixture.evaluate(`chat.shadowRoot.querySelector('.moderator-role').click();true`)
  await memberWait(`chat.spaces[0]?.manifest.roles?.length === 1`)
  await member.evaluate(`chat.shadowRoot.querySelector('[aria-label="Conversation settings"]').click();true`)
  await memberWait(`chat.shadowRoot.querySelector('dialog')?.open`)
  assert.equal(await member.evaluate(`chat.shadowRoot.querySelectorAll('.moderator-role').length`), 0, 'moderators cannot assign roles')
  assert.equal(await member.evaluate(`chat.shadowRoot.querySelector('dialog').textContent.includes('Generate invitation')`), false)
  await fixture.evaluate(`fixtureHoldPackets=true;true`)
  await member.evaluate(`const name=chat.shadowRoot.querySelector('[aria-label="Channel name"]');name.value='development';name.dispatchEvent(new Event('input'));
    const topic=chat.shadowRoot.querySelector('[aria-label="Channel topic"]');topic.value='Build together';topic.dispatchEvent(new Event('input'));
    await chat.updateComplete;chat.shadowRoot.querySelector('.channel-form').requestSubmit();true`)
  await fixture.waitFor(`chat.spaces[0].manifest.channels.length === 2`)
  assert.equal(await member.evaluate(`chat.spaces[0].manifest.channels.length`), 1, 'moderator change is pending until owner-signed update arrives')
  assert.equal(await member.evaluate(`chat.spaces[0].channelRequests.at(-1).status`), 'pending')
  await fixture.evaluate(`fixtureHoldPackets=false;for(const packet of fixtureHeldPackets.splice(0))chatBroker.postMessage(packet);true`)
  await memberWait(`chat.spaces[0].manifest.channels.length === 2 && chat.spaces[0].channelRequests.at(-1).status === 'applied'`)
  const developmentId = await fixture.evaluate(`chat.spaces[0].manifest.channels.find(channel=>channel.name==='development').id`)
  for (const page of [fixture,member]) await page.evaluate(`chat.shadowRoot.querySelector('[aria-label="Close dialog"]').click();await chat.updateComplete;
    chat.shadowRoot.querySelector('[data-channel="${developmentId}"]').click();await chat.updateComplete;true`)
  await fixture.evaluate(`const input=chat.shadowRoot.querySelector('.composer textarea');input.value='Only in development';input.dispatchEvent(new Event('input'));
    await chat.updateComplete;chat.shadowRoot.querySelector('.composer').requestSubmit();true`)
  await memberWait(`chat.messages.some(message=>message.text==='Only in development')`)
  assert.equal(await member.evaluate(`chat.shadowRoot.querySelector('.messages').textContent.includes('Only in development')`),true)
  assert.equal(await member.evaluate(`chat.shadowRoot.querySelector('.messages').textContent.includes('Hello, invited member!')`),false)
  assert.equal(await member.evaluate(`Boolean(chat.shadowRoot.querySelector('[aria-label="Current Space channel"]'))`), true)
  await member.evaluate(`const selectChannel=chat.shadowRoot.querySelector('[aria-label="Current Space channel"]');selectChannel.value='general';selectChannel.dispatchEvent(new Event('change'));await chat.updateComplete;
    const input=chat.shadowRoot.querySelector('.composer textarea');input.value='General draft';input.dispatchEvent(new Event('input'));
    chat.shadowRoot.querySelector('[data-channel="${developmentId}"]').click();await chat.updateComplete;true`)
  assert.equal(await member.evaluate('chat.draft'),'')
  await member.evaluate(`const input=chat.shadowRoot.querySelector('.composer textarea');input.value='Development draft';input.dispatchEvent(new Event('input'));
    chat.shadowRoot.querySelector('[data-channel="general"]').click();await chat.updateComplete;true`)
  assert.equal(await member.evaluate('chat.draft'),'General draft')
  assert.equal(await member.evaluate(`chat.shadowRoot.querySelector('.messages').textContent.includes('Only in development')`),false)
  assert.equal(await member.evaluate(`chat.shadowRoot.querySelector('.messages').textContent.includes('Hello, invited member!')`),true)
  await member.evaluate(`chat.shadowRoot.querySelector('[data-channel="${developmentId}"]').click();await chat.updateComplete;
    chat.shadowRoot.querySelector('[aria-label="Conversation settings"]').click();true`)
  await memberWait(`chat.shadowRoot.querySelector('dialog')?.open`)
  await member.evaluate(`chat.shadowRoot.querySelector('[aria-label="Archive channel development"]').click();true`)
  await memberWait(`chat.spaces[0].manifest.channels.find(channel=>channel.name==='development').archived`)
  await member.evaluate(`chat.shadowRoot.querySelector('[aria-label="Close dialog"]').click();await chat.updateComplete;true`)
  assert.equal(await member.evaluate(`chat.shadowRoot.querySelector('.composer') === null`),true)
  assert.equal(await member.evaluate(`chat.shadowRoot.querySelector('.messages').textContent.includes('Only in development')`),true, 'archiving preserves history')
  await fixture.evaluate(`chat.shadowRoot.querySelector('[aria-label="Conversation settings"]').click();true`)
  await fixture.waitFor(`chat.shadowRoot.querySelector('dialog')?.open`)
  await fixture.evaluate(`chat.shadowRoot.querySelector('.moderator-role').click();true`)
  await memberWait(`chat.spaces[0].manifest.roles.length === 0`)
  await member.evaluate(`chat.shadowRoot.querySelector('[aria-label="Conversation settings"]').click();true`)
  await memberWait(`chat.shadowRoot.querySelector('dialog')?.open`)
  assert.equal(await member.evaluate(`chat.shadowRoot.querySelector('.channel-form') === null`),true,'demoted member has no channel controls')
  await fixture.evaluate(`chat.shadowRoot.querySelector('[aria-label="Restore channel development"]').click();true`)
  await memberWait(`!chat.spaces[0].manifest.channels.find(channel=>channel.name==='development').archived`)
  await member.evaluate(`chat.shadowRoot.querySelector('[aria-label="Close dialog"]').click();await chat.updateComplete;true`)
  assert.equal(await member.evaluate(`chat.shadowRoot.querySelector('.composer') !== null`),true)
  if (process.env.LFC_UI_SCREENSHOTS) {
    await fixture.evaluate(`chat.shadowRoot.querySelector('[aria-label="Close dialog"]').click();await chat.updateComplete;true`)
    const shot = await fixture.call('Page.captureScreenshot',{format:'png'})
    await writeFile(join(process.env.LFC_UI_SCREENSHOTS,'space-channels-desktop.png'),Buffer.from(shot.data,'base64'))
    await fixture.evaluate(`chat.shadowRoot.querySelector('[aria-label="Conversation settings"]').click();true`)
    await fixture.waitFor(`chat.shadowRoot.querySelector('dialog')?.open`)
  }
  await fixture.evaluate(`[...chat.shadowRoot.querySelectorAll('dialog button')].find(button=>button.textContent.trim()==='Remove').click();await chat.updateComplete;true`)
  assert.equal(await fixture.evaluate(`chat.spaces[0].manifest.members.length`), 2, 'removal requires confirmation')
  await fixture.evaluate(`[...chat.shadowRoot.querySelectorAll('dialog button')].find(button=>button.textContent.trim()==='Confirm').click();true`)
  await member.evaluate(`await new Promise((resolve,reject)=>{let n=0;const timer=setInterval(()=>{
    if(chat.spaces[0]?.status==='removed'){clearInterval(timer);resolve()}else if(++n>150){clearInterval(timer);reject(Error(chat.error))}},20)});true`)
  assert.equal(await member.evaluate(`chat.shadowRoot.querySelector('.composer') === null`), true)
  assert.equal(await fixture.evaluate(`chat.spaces[0].invites.length`), 0)
  await fixture.resize(390, 844)
  await fixture.waitFor(`chat.shadowRoot.querySelector('dialog')?.open && !chat.busy`)
  assert.equal(await fixture.evaluate(`chat.shadowRoot.querySelector('dialog').getBoundingClientRect().right <= innerWidth`), true)
  if (process.env.LFC_UI_SCREENSHOTS) {
    const shot = await fixture.call('Page.captureScreenshot',{format:'png'})
    await writeFile(join(process.env.LFC_UI_SCREENSHOTS,'space-members-mobile.png'),Buffer.from(shot.data,'base64'))
  }
  assert.deepEqual(fixture.errors, [])
})

test('chat has compact safe messages, conversation drafts, accessible settings and single-pane mobile navigation', {
  skip: !runShellUiTests, timeout: 20000
}, async t => {
  const { evaluate, waitFor, resize, click, call, errors } = await createShellFixture(t)
  // Render-only data. No wallet, keys, transport, real peers or outbound messages.
  await evaluate(`
    await import('/chat.js');
    shell.style.display = 'none';
    globalThis.chat = document.createElement('chat-view');
    chat.style.cssText = 'position:fixed;inset:0;z-index:1000;font-family:system-ui;background:#191b20';
    document.body.append(chat);
    chat.device = { account: 'fixture-me', peerId: 'fixture-own-peer', deviceId: 'fixture-self', certificate:{account:'fixture-me',deviceId:'fixture-self',signingKey:'fixture-sign',encryptionKey:'fixture-encryption'} };
    chat.connected = true;
    chat.friends = ['fixture-alice', 'fixture-bob'];
    chat.devices = [{account:'fixture-alice',peerId:'fixture-alice',deviceId:'fixture-alice-device'},
      {account:'fixture-bob',peerId:'fixture-bob',deviceId:'fixture-bob-device'}];
    chat.spaces = [{spaceId:'fixture-space',name:'Friends & family',ownerAccount:'fixture-me',status:'joined',keyBytes:new Uint8Array(32),
      manifest:{members:[chat.device.certificate],authority:chat.device.certificate,revision:1}}];
    chat.messages = [
      {id:'1',sender:'fixture-me',spaceId:'fixture-space',text:'test',timestamp:Date.now(),outgoing:true},
      {id:'2',sender:'fixture-alice',spaceId:'fixture-space',text:'A much better place to catch up.\\nEven with a second line.',timestamp:Date.now(),outgoing:false},
      {id:'3',sender:'fixture-alice',conversationId:'fixture-alice',text:'Coffee tomorrow?',timestamp:Date.now(),outgoing:false},
      {id:'4',sender:'fixture-me',conversationId:'fixture-alice',text:'<img src=x onerror=alert(1)>',timestamp:Date.now(),outgoing:true,deliveryState:'queued'}
    ];
    await chat.updateComplete;
    chat.shadowRoot.querySelector('.space-item').click(); await chat.updateComplete; true;
  `)
  assert.equal(await evaluate(`chat.shadowRoot.querySelector('.message').getBoundingClientRect().height < 90`), true)
  assert.equal(await evaluate(`chat.shadowRoot.querySelector('.message-text').textContent`), 'test')
  assert.equal(await evaluate(`getComputedStyle(chat.shadowRoot.querySelector('.message')).whiteSpace`), 'normal')
  assert.equal(await evaluate(`getComputedStyle(chat.shadowRoot.querySelector('.message-text')).whiteSpace`), 'pre-wrap')
  assert.equal(await evaluate(`chat.shadowRoot.querySelectorAll('.day').length`), 1)
  assert.equal(await evaluate(`chat.shadowRoot.querySelector('.sidebar').textContent.includes('Offline delivery')`), false)
  assert.equal(await evaluate(`chat.shadowRoot.querySelector('dialog') === null`), true)
  await evaluate(`chat.conversationFilter = 'direct';await chat.updateComplete;true`)
  assert.equal(await evaluate(`chat.shadowRoot.querySelectorAll('.space-item').length`), 0)
  await evaluate(`chat.conversationFilter = 'space';await chat.updateComplete;true`)
  assert.equal(await evaluate(`chat.shadowRoot.querySelectorAll('.friend-item').length`), 0)
  await evaluate(`chat.conversationFilter = 'all';await chat.updateComplete;true`)
  assert.equal(await evaluate(`chat.shadowRoot.querySelector('.contact-actions').textContent.includes('Share my chat ID')`), true)
  if (process.env.LFC_UI_SCREENSHOTS) {
    const shot = await call('Page.captureScreenshot', { format: 'png' })
    await writeFile(join(process.env.LFC_UI_SCREENSHOTS, 'chat-desktop.png'), Buffer.from(shot.data, 'base64'))
  }
  await click(`chat.shadowRoot.querySelector('.friend-item')`)
  await evaluate(`await chat.updateComplete; true`)
  assert.equal(await evaluate(`chat.shadowRoot.querySelectorAll('img').length`), 0)
  await evaluate(`chat.devices=[...chat.devices,{account:'fixture-alice',peerId:'alice-other-peer',deviceId:'alice-other-device'}];chat.friends=[...chat.friends,'alice-other-peer'];await chat.updateComplete;true`)
  assert.equal(await evaluate(`chat.shadowRoot.querySelectorAll('.friend-item').length`),2,'one conversation per proven account')
  assert.equal(await evaluate(`chat.shadowRoot.querySelectorAll('[aria-label="Recipient device"] option').length`),2)
  await evaluate(`chat.selectedDeviceId='fixture-bob-device';chat.draft='Wrong-device guard';await chat.updateComplete;true`)
  assert.equal(await evaluate(`chat.shadowRoot.querySelector('.send').disabled`),true,'stale selection cannot send to another contact')
  await evaluate(`chat.selectedDeviceId='fixture-alice-device';chat.draft='';await chat.updateComplete;true`)
  await evaluate(`chat.shadowRoot.querySelector('[aria-label="Conversation settings"]').click();await chat.updateComplete;true`)
  assert.equal(await evaluate(`chat.shadowRoot.querySelector('dialog').textContent.includes('Contact details')`),true)
  assert.equal(await evaluate(`chat.shadowRoot.querySelector('dialog').textContent.includes('Verified account')`),true)
  await evaluate(`chat.shadowRoot.querySelector('[aria-label="Close dialog"]').click();await chat.updateComplete;true`)
  assert.equal(await evaluate(`chat.shadowRoot.querySelector('.message-state').textContent`), 'Pending delivery')
  await evaluate(`chat.shadowRoot.querySelector('textarea').value = 'Only for Alice';
    chat.shadowRoot.querySelector('textarea').dispatchEvent(new Event('input', {bubbles:true}));
    chat.shadowRoot.querySelectorAll('.friend-item')[1].click(); await chat.updateComplete; true`)
  assert.equal(await evaluate(`chat.draft`), '')
  await evaluate(`chat.shadowRoot.querySelectorAll('.friend-item')[0].click(); await chat.updateComplete; true`)
  assert.equal(await evaluate(`chat.draft`), 'Only for Alice')
  await evaluate(`globalThis.chatSubmitCount = 0;
    chat.shadowRoot.querySelector('.composer').addEventListener('submit', event => {
      event.preventDefault(); event.stopImmediatePropagation(); chatSubmitCount++;
    }, {capture:true});
    chat.shadowRoot.querySelector('textarea').dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',shiftKey:true,bubbles:true}));
    chat.shadowRoot.querySelector('textarea').dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',isComposing:true,bubbles:true})); true`)
  assert.equal(await evaluate('chatSubmitCount'), 0)
  await evaluate(`chat.shadowRoot.querySelector('textarea').dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',bubbles:true})); true`)
  assert.equal(await evaluate('chatSubmitCount'), 1)
  await evaluate(`chat.sending = true; await chat.updateComplete; true`)
  assert.equal(await evaluate(`chat.shadowRoot.querySelector('.send').disabled && chat.shadowRoot.querySelector('textarea').disabled`), true)
  await evaluate(`chat.sending = false; chat.connected = false; await chat.updateComplete; true`)
  assert.equal(await evaluate(`chat.shadowRoot.querySelector('.send').disabled`), true)
  await evaluate(`chat.connected = true; await chat.updateComplete; true`)
  await click(`chat.shadowRoot.querySelector('[aria-label="Chat settings"]')`)
  await waitFor(`chat.shadowRoot.querySelector('dialog')?.open`)
  assert.equal(await evaluate(`chat.shadowRoot.querySelector('dialog input[type=checkbox]').checked`), false)
  assert.equal(await evaluate(`chat.shadowRoot.querySelector('dialog').textContent.includes('verified receipt')`), true)
  await call('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 })
  await call('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 })
  await waitFor(`!chat.shadowRoot.querySelector('dialog')`)
  await resize(390, 844)
  assert.equal(await evaluate(`getComputedStyle(chat.shadowRoot.querySelector('.sidebar')).display`), 'none')
  assert.equal(await evaluate(`chat.shadowRoot.querySelector('.conversation').getBoundingClientRect().width <= innerWidth`), true)
  await click(`chat.shadowRoot.querySelector('[aria-label="Back to conversations"]')`)
  await waitFor(`getComputedStyle(chat.shadowRoot.querySelector('.conversation')).display === 'none'`)
  assert.equal(await evaluate(`getComputedStyle(chat.shadowRoot.querySelector('.sidebar')).display`), 'flex')
  await evaluate(`chat.search = 'Coffee'; await chat.updateComplete; true`)
  assert.equal(await evaluate(`chat.shadowRoot.querySelectorAll('.friend-item').length`), 1)
  await evaluate(`chat.search = ''; await chat.updateComplete;
    chat.shadowRoot.querySelector('.space-item').click(); await chat.updateComplete; true`)
  if (process.env.LFC_UI_SCREENSHOTS) {
    const shot = await call('Page.captureScreenshot', { format: 'png' })
    await writeFile(join(process.env.LFC_UI_SCREENSHOTS, 'chat-mobile.png'), Buffer.from(shot.data, 'base64'))
  }
  for (const width of [320, 390, 700, 900, 1280]) {
    await resize(width)
    assert.equal(await evaluate(`chat.shadowRoot.querySelector('.layout').scrollWidth <= innerWidth`), true, `No horizontal overflow at ${width}px`)
    assert.equal(await evaluate(`chat.shadowRoot.querySelector('.composer').getBoundingClientRect().bottom <= innerHeight`), true)
  }
  // Also verify the real shell's header/footer layout, without requesting a signer.
  await evaluate(`
    globalThis.chatFixtureState = {friends:chat.friends,devices:chat.devices,spaces:chat.spaces,messages:chat.messages};
    chat.remove(); shell.style.display = '';
    globalThis.identityController = {signer:async()=>{throw new Error('No signing in this UI fixture')}};
    location.hash = '#!/chat'; true;
  `)
  await waitFor(`shell.shadowRoot.querySelector('chat-view')?.status === 'Chat could not connect.'`)
  await evaluate(`globalThis.chat = shell.shadowRoot.querySelector('chat-view');
    Object.assign(chat,chatFixtureState,{connected:true,error:'',device:{account:'fixture-me',peerId:'fixture-own-peer',deviceId:'fixture-self',certificate:chatFixtureState.spaces[0].manifest.authority}});
    await chat.updateComplete; chat.shadowRoot.querySelector('.space-item').click(); await chat.updateComplete; true;`)
  for (const [width, name] of [[1280, 'desktop'], [390, 'mobile']]) {
    await resize(width, 900)
    // Measure the settled page, rather than its translateY entry transition.
    await evaluate(`await Promise.all(chat.getAnimations().filter(animation =>
      animation.effect?.getComputedTiming().iterations !== Infinity
    ).map(animation => animation.finished.catch(() => {}))); true`)
    const bounds = await evaluate(`(() => {
      const page = chat.getBoundingClientRect(), composer = chat.shadowRoot.querySelector('.composer').getBoundingClientRect();
      return { overflow: chat.shadowRoot.querySelector('.layout').scrollWidth > page.width,
        bottom: composer.bottom, pageBottom: page.bottom, viewport: innerHeight };
    })()`)
    assert.equal(bounds.overflow, false)
    assert.ok(bounds.bottom <= bounds.pageBottom && bounds.pageBottom <= bounds.viewport, JSON.stringify({ width, ...bounds }))
    if (process.env.LFC_UI_SCREENSHOTS) {
      const shot = await call('Page.captureScreenshot', {format:'png'})
      await writeFile(join(process.env.LFC_UI_SCREENSHOTS, `chat-shell-${name}.png`), Buffer.from(shot.data, 'base64'))
    }
  }
  assert.deepEqual(errors, [])
})

test('legacy PQ browser wallet negotiates SPQ and syncs its pinned ledger with a native observer', {
  skip: !runShellUiTests, timeout: 120000
}, async t => {
  const { default: Server } = await import('@netpeer/swarm/server')
  const { PQ_CHAIN_ID } = await import('@leofcoin/launch-chain/pq-defaults')
  const star = new Server(0)
  t.after(() => star.close())
  await star.ready
  const { evaluate, waitFor, errors } = await createShellFixture(t, star.address().port)
  await evaluate(`
    globalThis.app = document.querySelector('app-shell')
    globalThis.login = app.shadowRoot.querySelector('login-screen')
    await login.rendered
    login.shadowRoot.querySelector('.wallet-password').value = 'disposable-browser-profile'
    login.shadowRoot.querySelector('[data-route-action="create"]').click()
    true
  `)
  try {
    await waitFor('app.nodeStartError || login.loginError || (globalThis.chain?.loaded && globalThis.client)', 1200)
  } catch (error) {
    const status = await evaluate(`({
      shown: login.shown, busy: login.busy, wallet: !!app.wallet, started: app.nodeStarted,
      hasSession: !!globalThis.browserNodeSession, role: app.browserNodeRole, hasPeer: !!globalThis.peernet,
      hasChain: !!globalThis.chain, hasClient: !!globalThis.client, loaded: globalThis.chain?.loaded
    })`)
    assert.fail(error.message + ': ' + JSON.stringify({ status, errors, registrations: star.peers.size }))
  }
  assert.equal(await evaluate('app.nodeStartError || login.loginError'), '')
  assert.equal(await evaluate('(await chain.getChainIdentity()).chainId'), PQ_CHAIN_ID)
  assert.equal(await evaluate('peernet.ledgerNetwork'), 'leofcoin:pq')
  assert.equal(await evaluate('peernet.pqSessionEnabled'), true)
  assert.equal(await evaluate("await pqWalletStore.has('identity') && pqWalletStore !== walletStore"), true)
  assert.equal(await evaluate('app.wallet.selectedAccount === peernet.selectedAccount'), true)
  const id = await evaluate('peernet.id')
  assert.match(id, /^pq-peer1:[0-9a-f]{128}$/)
  for (let i = 0; i < 100 && !star.peers.has(id); i++) await new Promise(resolve => setTimeout(resolve, 50))
  assert.ok(star.peers.has(id))
  const observer = fork(new URL('../../../test/fixtures/pq-browser-peer.js', import.meta.url),
    [String(star.address().port), id], { execArgv: [], timeout: 75000 })
  t.after(async () => {
    if (observer.exitCode !== null || observer.signalCode !== null) return
    const exited = once(observer, 'exit')
    if (observer.connected) observer.disconnect()
    const timer = setTimeout(() => observer.kill('SIGKILL'), 5000)
    try { await exited } finally { clearTimeout(timer) }
  })
  const native = await new Promise((resolve, reject) => {
    observer.once('error', reject)
    observer.once('exit', (code, signal) => reject(Error('Observer exited before sync: ' + (signal || code))))
    observer.once('message', resolve)
  })
  assert.match(native.id, /^pq-peer1:[0-9a-f]{128}$/)
  assert.notEqual(native.id, id)
  assert.ok(star.peers.has(native.id))
  await waitFor(`peernet.connections['${native.id}']?.connected &&
    peernet.connections['${native.id}'].version === chain.version && chain.state.sync === 'synced'`, 500)
  assert.equal(await evaluate('peernet.security.mode'), 'required-pq')
  assert.equal(await evaluate('(await chain.lastBlock).hash'), native.hash)
  assert.equal(await evaluate('Number((await chain.lastBlock).index)'), native.height)
  const balance = "app.shadowRoot.querySelector('account-select')?.shadowRoot?.querySelector('address-amount')?.amount"
  await waitFor(`Number(${balance}) === 0`)
  assert.deepEqual(errors, [])
})

test('normal H3 Browser tab pairs in memory and controls a local renderer without a wallet', {
  skip: !runShellUiTests, timeout: 30000
}, async t => {
  const {evaluate,waitFor,resize,errors}=await createShellFixture(t)
  const token='A'.repeat(43),identity='pq-peer1:'+'b'.repeat(128),gateway='pq-peer1:'+'c'.repeat(128)
  await evaluate(`localStorage.setItem('leofcoin:selected-network:v2','h3');shell.wallet=null;shell.selectedNetworkKey='h3';
    const fixtureFetch=globalThis.fetch;globalThis.gatewayCalls=[];globalThis.gatewayState={peerId:${JSON.stringify(identity)},active:false,url:'',width:0,height:0,mode:'inactive'};
    const canvas=document.createElement('canvas');canvas.width=640;canvas.height=480;const context=canvas.getContext('2d');context.fillStyle='#336699';context.fillRect(0,0,640,480);globalThis.gatewayJpeg=await new Promise(r=>canvas.toBlob(r,'image/jpeg',.65));
    globalThis.fetch=async (input,init)=>{
      const url=new URL(input instanceof Request?input.url:input,location.href);if(url.origin!=='http://127.0.0.1:23456')return fixtureFetch(input,init);
      if(init.method!=='POST'||new Headers(init.headers).get('authorization')!=='Bearer '+${JSON.stringify(token)}||init.credentials!=='omit'||init.redirect!=='error')return new Response('',{status:403});
      const op=url.pathname.split('/').at(-1),body=JSON.parse(init.body);gatewayCalls.push({op,body});
      if(op==='start')Object.assign(gatewayState,{active:true,url:body.url,width:body.width,height:body.height,mode:'client'});
      if(op==='navigate')gatewayState.url=body.url;
      if(op==='stop')Object.assign(gatewayState,{active:false,url:'',width:0,height:0,mode:'inactive'});
      if(op==='frame')return new Response(gatewayJpeg,{headers:{'Content-Type':'image/jpeg'}});
      return new Response(JSON.stringify(gatewayState),{headers:{'Content-Type':'application/json'}});
    };location.hash='#!/browser';true`)
  await waitFor(`shell.shadowRoot.querySelector('browser-view')?.shadowRoot?.querySelector('#pairing')`)
  await evaluate(`globalThis.browserTab=shell.shadowRoot.querySelector('browser-view');globalThis.browserRoot=browserTab.shadowRoot;true`)
  assert.equal(await evaluate('shell.requiresWallet'),false)
  assert.equal(await evaluate(`browserRoot.querySelector('#browser-address').disabled`),true)
  await evaluate(`browserRoot.querySelector('#pairing').value='http://localhost:23456/#'+${JSON.stringify(token)};browserRoot.querySelector('#pairing').form.requestSubmit();true`)
  await waitFor('browserTab.error')
  assert.equal(await evaluate('gatewayCalls.length'),0)
  await evaluate(`browserRoot.querySelector('#pairing').value='http://127.0.0.1:23456/#'+${JSON.stringify(token)};browserRoot.querySelector('#pairing').form.requestSubmit();true`)
  await waitFor('browserTab.paired && !browserTab.connecting')
  assert.equal(await evaluate(`JSON.stringify(localStorage).includes(${JSON.stringify(token)})||JSON.stringify(sessionStorage).includes(${JSON.stringify(token)})`),false)
  assert.equal(await evaluate(`browserRoot.textContent.includes(${JSON.stringify(token)})`),false)
  assert.equal(await evaluate(`browserRoot.textContent.includes(${JSON.stringify(identity.replace(/^pq-peer1:/,'peer:'))})`),true)
  assert.equal(await evaluate(`browserRoot.textContent.includes(${JSON.stringify(identity)})`),false)
  const owner1='lfc:'+'2'.repeat(65),owner2='lfc:'+'3'.repeat(65)
  assert.equal(await evaluate("browserRoot.querySelector('#certified-gateways').disabled"),true)
  await evaluate(`gatewayState.gateways={fresh:true,owners:[${JSON.stringify(owner1)}],total:1};true`)
  await waitFor(`browserTab.gateway===${JSON.stringify(owner1)}`)
  assert.equal(await evaluate("gatewayCalls.some(x=>x.op==='start')"),false,'preselect must not connect automatically')
  await evaluate(`gatewayState.gateways={fresh:true,owners:[${JSON.stringify(owner1)},${JSON.stringify(owner2)}],total:2};true`)
  await waitFor("browserRoot.querySelector('#certified-gateways').options.length===3")
  await evaluate(`const select=browserRoot.querySelector('#certified-gateways');select.value=${JSON.stringify(owner2)};select.dispatchEvent(new Event('change'));true`)
  await waitFor(`browserTab.gateway===${JSON.stringify(owner2)}`)
  await evaluate("gatewayState.gateways={fresh:false,owners:[],total:0};true")
  await waitFor("browserTab.gateway===''&&browserRoot.querySelector('#certified-gateways').disabled")
  await evaluate("gatewayState.gateways={fresh:true,owners:[],total:0};true")
  await waitFor("browserRoot.querySelector('#certified-gateways').textContent.includes('No current wallet grants')")
  await evaluate(`const gatewayField=browserRoot.querySelector('#gateway-id');gatewayField.value=${JSON.stringify(gateway.replace(/^pq-peer1:/,'peer:'))};gatewayField.dispatchEvent(new Event('input'));gatewayField.form.requestSubmit();true`)
  await waitFor(`browserTab.remote?.active&&browserRoot.querySelector('#browser-frame')?.complete`,200)
  const start=await evaluate(`gatewayCalls.find(x=>x.op==='start').body`)
  assert.equal(start.gateway,gateway);assert.equal(start.url,'https://example.com/');assert.ok(start.width>=320&&start.width<=1280)
  await evaluate(`const frame=browserRoot.querySelector('#browser-frame');const rect=frame.getBoundingClientRect();frame.dispatchEvent(new MouseEvent('click',{clientX:rect.left+rect.width/2,clientY:rect.top+rect.height/2,bubbles:true}));true`)
  await waitFor(`gatewayCalls.some(x=>x.op==='input'&&x.body.kind==='click')`)
  const point=await evaluate(`gatewayCalls.find(x=>x.op==='input'&&x.body.kind==='click').body`)
  assert.ok(Math.abs(point.x-start.width/2)<=2&&Math.abs(point.y-start.height/2)<=2)
  await evaluate(`browserRoot.querySelector('#browser-viewport').dispatchEvent(new KeyboardEvent('keydown',{key:'a',bubbles:true,cancelable:true}));true`)
  await waitFor(`gatewayCalls.some(x=>x.op==='input'&&x.body.kind==='text'&&x.body.text==='a')`)
  await evaluate(`const address=browserRoot.querySelector('#browser-address');address.value='http://example.org';address.dispatchEvent(new Event('input'));address.form.requestSubmit();true`)
  await waitFor(`browserTab.error.includes('Only HTTPS')`)
  assert.equal(await evaluate(`gatewayCalls.some(x=>x.op==='navigate')`),false)
  await evaluate(`const address=browserRoot.querySelector('#browser-address');address.value='https://example.org';address.dispatchEvent(new Event('input'));address.form.requestSubmit();true`)
  await waitFor(`browserTab.remote.url==='https://example.org/'&&!browserTab.busy`)
  await resize(390,844)
  assert.ok(await evaluate(`browserTab.getBoundingClientRect().width<=390`))
  await evaluate(`[...browserRoot.querySelectorAll('button')].find(x=>x.textContent.trim()==='Stop').click();true`)
  await waitFor(`!browserTab.remote.active&&!browserTab.busy`)
  assert.equal(await evaluate(`browserTab.frame`),'')
  const walletGateway='lfc:8AVDNDrXqxbJLpGUnDvxCvtRiWbpNC7MggTJ3b874tb94gpQEtAgHW9LsYH6xrGdQ3XdLvG'
  await evaluate(`const target=browserRoot.querySelector('#gateway-id');target.value=${JSON.stringify(walletGateway)};target.dispatchEvent(new Event('input'));target.form.requestSubmit();true`)
  await waitFor(`browserTab.remote?.active&&!browserTab.busy`)
  assert.equal(await evaluate(`gatewayCalls.filter(x=>x.op==='start').at(-1).body.gateway`),walletGateway)
  await evaluate(`[...browserRoot.querySelectorAll('button')].find(x=>x.textContent.trim()==='Stop').click();true`)
  await waitFor(`!browserTab.remote.active&&!browserTab.busy`)
  await evaluate(`location.hash='#!/explorer';true`)
  await waitFor('!browserTab.isConnected')
  assert.equal(await evaluate('browserTab.paired'),false)
  assert.equal(await evaluate('browserTab.frame'),'')
  assert.deepEqual(errors,[])
})

test('normal H3 Chat route verifies contacts, exchanges real encrypted files and clears temporary session', {
  skip: !runShellUiTests, timeout: 30000
}, async t => {
  const { PqH3Wallet } = await import('@leofcoin/multi-wallet/pq-h3')
  const { publicChainId } = await import('@leofcoin/lib/pq-h3-public-profile')
  const { H3ChatSession, verifyH3ChatCertificate } = await import('../src/controllers/pq-h3-chat.js')
  const alice = PqH3Wallet.fromSeed(new Uint8Array(64).fill(111)), bob = PqH3Wallet.fromSeed(new Uint8Array(64).fill(112))
  t.after(() => { alice.destroy(); bob.destroy() })
  alice.bindChainId(publicChainId); bob.bindChainId(publicChainId)
  const password = 'isolated-H3-chat-ui-password', profile = await alice.exportProfile(password)
  const bobSession = new H3ChatSession(bob, publicChainId); t.after(() => bobSession.destroy())
  const { evaluate, waitFor, resize, errors } = await createShellFixture(t)
  // The actual login opens an encrypted synthetic H3 wallet; networking is
  // never started by this fixture. Capture only the explicitly downloaded files.
  await evaluate(`localStorage.setItem('leofcoin:selected-network:v2','h3');
    const fixtureData = new Map(Object.entries({ identity: JSON.stringify(${JSON.stringify(profile)}),
      accounts: JSON.stringify([['H3 account',${JSON.stringify(profile.address)},${JSON.stringify(profile.address)}]]),
      selectedAccount: ${JSON.stringify(profile.address)}, selectedAccountIndex:'0' }));
    globalThis.pqWalletStore = { has:async key=>fixtureData.has(key),get:async key=>new TextEncoder().encode(fixtureData.get(key)),put:async(key,value)=>fixtureData.set(key,value) };
    globalThis.loginChat=document.createElement('login-screen');document.body.append(loginChat);
    loginChat.loadChain=async()=>{};void loginChat.requestLogin(true);true`)
  await waitFor(`loginChat.shown && loginChat.shadowRoot.querySelector('[data-route-action="login"]')`)
  await evaluate(`loginChat.shadowRoot.querySelector('.wallet-password').value=${JSON.stringify(password)};
    loginChat.shadowRoot.querySelector('[data-route-action="login"]').click();true`)
  await waitFor(`!loginChat.busy && !loginChat.shown && shell.wallet?.selectedAccount===${JSON.stringify(profile.address)}`)
  await evaluate(`globalThis.downloads=[];URL.createObjectURL=blob=>{downloads.push(blob);return 'blob:fixture'};
    URL.revokeObjectURL=()=>{};HTMLAnchorElement.prototype.click=()=>{};location.hash='#!/chat';true`)
  await waitFor(`shell.shadowRoot.querySelector('chat-view')?.shadowRoot?.querySelector('h3-chat-panel')?.shadowRoot`)
  await evaluate(`globalThis.panel=shell.shadowRoot.querySelector('chat-view').shadowRoot.querySelector('h3-chat-panel');
    globalThis.btn=text=>[...panel.shadowRoot.querySelectorAll('button')].find(button=>button.textContent.trim()===text);
    await panel.updateComplete;btn('Create chat device').click();true`)
  await waitFor('panel.active && !panel.busy')
  assert.equal(await evaluate(`panel.shadowRoot.textContent.includes('Public live chat and group Spaces are not enabled')`),true)
  assert.equal(await evaluate(`panel.shadowRoot.querySelector('#own-address').value`),profile.address)
  await evaluate(`btn('Download public certificate (.bin)').click();true`)
  await waitFor('downloads.length===1 && !panel.busy')
  const aliceCert=Uint8Array.from(await evaluate(`Array.from(new Uint8Array(await downloads[0].arrayBuffer()))`))
  assert.equal(verifyH3ChatCertificate(aliceCert,publicChainId,profile.address).address,profile.address)
  await evaluate(`globalThis.setFile=(input,bytes)=>{const d=new DataTransfer();d.items.add(new File([Uint8Array.from(bytes)],'test.bin'));input.files=d.files;input.dispatchEvent(new Event('change'))};
    const addr=panel.shadowRoot.querySelector('.contact-form input[autocomplete=off]');addr.value=${JSON.stringify(bob.selectedAccount)};addr.dispatchEvent(new Event('input'));
    setFile(panel.shadowRoot.querySelector('.contact-form input[type=file]'),${JSON.stringify(Array.from(bobSession.certificate))});await panel.updateComplete;true`)
  assert.equal(await evaluate(`btn('Verify & add contact').disabled`),true,'independent address confirmation is explicit')
  await evaluate(`panel.shadowRoot.querySelector('.contact-form input[type=checkbox]').click();await panel.updateComplete;btn('Verify & add contact').click();true`)
  await waitFor('panel.contacts.length===1 && !panel.busy')
  const outgoing='Hello H3 🔐 <img src=x onerror=alert(1)>'
  await evaluate(`const text=panel.shadowRoot.querySelector('.composer textarea');text.value=${JSON.stringify(outgoing)};text.dispatchEvent(new Event('input'));await panel.updateComplete;panel.shadowRoot.querySelector('.composer').requestSubmit();true`)
  await waitFor('downloads.length===2 && !panel.busy')
  const cipher=Uint8Array.from(await evaluate(`Array.from(new Uint8Array(await downloads[1].arrayBuffer()))`))
  assert.equal((await bobSession.open(aliceCert,profile.address,cipher)).message,outgoing)
  assert.equal(await evaluate(`panel.shadowRoot.querySelector('.messages img')===null`),true)
  assert.equal(await evaluate(`panel.shadowRoot.querySelector('.messages').textContent.includes('not delivered')`),true)
  const incoming=await bobSession.seal(aliceCert,profile.address,'Reply from the verified contact')
  await evaluate(`setFile(panel.shadowRoot.querySelector('#reply-file'),${JSON.stringify(Array.from(incoming))});await panel.updateComplete;panel.shadowRoot.querySelector('.incoming').requestSubmit();true`)
  await waitFor('panel.contacts[0]?.messages.length===2 && !panel.busy')
  assert.equal(await evaluate(`panel.shadowRoot.querySelector('.messages').textContent.includes('Reply from the verified contact')`),true)
  for(const width of [320,390,1280]) {
    await resize(width)
    assert.equal(await evaluate(`panel.scrollWidth<=panel.clientWidth`),true,`H3 chat should fit ${width}px`)
  }
  await evaluate(`window.dispatchEvent(new Event('pagehide'));await panel.updateComplete;true`)
  assert.equal(await evaluate(`panel.active || panel.contacts.length!==0`),false,'pagehide also destroys temporary session')
  await evaluate(`btn('Create chat device').click();true`)
  await waitFor('panel.active && !panel.busy')
  await evaluate(`location.hash='#!/wallet';true`)
  await waitFor('!panel.isConnected && !panel.active')
  assert.equal(await evaluate(`panel.contacts.length===0`),true)
  assert.deepEqual(errors,[])
})

test('CLI encrypted H3 wallet QR imports in the normal browser after explicit password and confirmation', {
  skip: !runShellUiTests, timeout: 30000
}, async t => {
  const { publicChainId }=await import('@leofcoin/lib/pq-h3-public-profile')
  const { PqH3Wallet }=await import('@leofcoin/multi-wallet/pq-h3')
  const QRCode=(await import('qrcode')).default
  const dir=await realpath(await mkdtemp(join(tmpdir(),'h3-qr-ui-')));t.after(()=>rm(dir,{recursive:true,force:true}))
  const root=join(dir,'wallet'),png=join(dir,'wallet.png'),cli=fileURLToPath(new URL('../../launch-chain/exports/cli.js',import.meta.url))
  execFileSync(process.execPath,[cli,'pq-wallet-init','--network','leofcoin:pq-research-h3','--root',root],{stdio:'pipe'})
  execFileSync(process.execPath,[cli,'wallet-qr','--root',root,'--output',png],{stdio:'pipe'})
  const profile=JSON.parse(await readFile(join(root,'h3-wallet.json'),'utf8')),password=(await readFile(join(root,'.h3-wallet-password'),'utf8')).trim()
  assert.equal(profile.chainId,publicChainId)
  const other=PqH3Wallet.fromSeed(new Uint8Array(64).fill(91));other.bindChainId('lfc-pq-research-h3:chain:'+'12'.repeat(64));t.after(()=>other.destroy())
  const foreign=await QRCode.toBuffer(JSON.stringify(await other.exportProfile(password)),{type:'png',errorCorrectionLevel:'M',margin:4,scale:6})
  const plaintext=await QRCode.toBuffer('word '.repeat(30),{type:'png',errorCorrectionLevel:'M',margin:4,scale:6})
  // Feed Chromium's actual getUserMedia path a synthetic QR frame. No real camera access.
  const cameraFile=join(dir,'camera.y4m'),modules=QRCode.create(JSON.stringify(profile),{errorCorrectionLevel:'M'}).modules
  const w=1280,h=960,scale=Math.floor((h-80)/(modules.size+8)),x0=Math.floor((w-modules.size*scale)/2),y0=Math.floor((h-modules.size*scale)/2)
  const frame=Buffer.alloc(w*h*3/2,128);frame.fill(235,0,w*h)
  for(let y=0;y<modules.size;y++)for(let x=0;x<modules.size;x++)if(modules.get(y,x))for(let dy=0;dy<scale;dy++){const offset=(y0+y*scale+dy)*w+x0+x*scale;frame.fill(16,offset,offset+scale)}
  await writeFile(cameraFile,Buffer.concat([Buffer.from(`YUV4MPEG2 W${w} H${h} F10:1 Ip A1:1 C420jpeg\nFRAME\n`),frame]),{mode:0o600})
  const { evaluate, waitFor, resize, errors }=await createShellFixture(t,undefined,cameraFile)
  await evaluate(`localStorage.setItem('leofcoin:selected-network:v2','h3');
    globalThis.fixtureImportData=new Map();globalThis.pqWalletStore={has:async key=>fixtureImportData.has(key),get:async key=>new TextEncoder().encode(fixtureImportData.get(key)),put:async(key,value)=>fixtureImportData.set(key,value)};
    globalThis.loginQr=document.createElement('login-screen');document.body.append(loginQr); loginQr.loadChain=async()=>{};void loginQr.requestLogin(false);true`)
  const start=async()=>{
    await waitFor(`loginQr.shown && !loginQr.busy && loginQr.shadowRoot.querySelector('[data-route-action="import"]')`)
    await evaluate(`loginQr.shadowRoot.querySelector('.wallet-password').value=${JSON.stringify(password)};loginQr.shadowRoot.querySelector('[data-route-action="import"]').click();true`)
    await waitFor(`loginQr.awaitingImportBackup && loginQr.shadowRoot.querySelector('.wallet-qr-file')`)
  }
  await start()
  await evaluate(`globalThis.uploadQr=base64=>{const bytes=Uint8Array.from(atob(base64),s=>s.charCodeAt(0));const data=new DataTransfer();data.items.add(new File([bytes],'wallet.png',{type:'image/png'}));const input=loginQr.shadowRoot.querySelector('.wallet-qr-file');input.files=data.files;input.dispatchEvent(new Event('change'));return true};true`)
  const upload=async bytes=>{
    await evaluate(`uploadQr(${JSON.stringify(Buffer.from(bytes).toString('base64'))})`)
    await waitFor('!loginQr.qrReadingImage && loginQr.qrImportStatus')
  }
  await upload(plaintext)
  assert.match(await evaluate('loginQr.qrImportStatus'),/not an encrypted wallet backup/)
  assert.equal(await evaluate(`fixtureImportData.size===0 && loginQr.shadowRoot.querySelector('.wallet-import-backup').value===''`),true)
  await upload(foreign)
  assert.match(await evaluate('loginQr.qrImportStatus'),/different chain/)
  assert.equal(await evaluate('fixtureImportData.size'),0)
  await upload(await readFile(png))
  assert.equal(await evaluate('loginQr.qrImportAddress'),profile.address)
  assert.equal(await evaluate(`fixtureImportData.size===0 && loginQr.awaitingImportBackup`),true,'QR decoding alone must not import anything')
  for(const width of [320,390,1280]) {
    await resize(width)
    const widthInfo=await evaluate(`(()=>{const root=loginQr.shadowRoot,hero=root.querySelector('hero-element');return {client:hero.clientWidth,scroll:hero.scrollWidth,children:[...root.querySelectorAll('.wallet-import,.wallet-import *')].filter(e=>e.scrollWidth>e.clientWidth+1).map(e=>[e.tagName,e.className,e.scrollWidth,e.clientWidth])}})()`);assert.equal(widthInfo.scroll<=widthInfo.client,true,`QR import should fit ${width}px: ${JSON.stringify(widthInfo)}`)
  }
  // Use the explicit Cancel control; no backup or password remains after it.
  await evaluate(`[...loginQr.shadowRoot.querySelectorAll('.wallet-import button')].find(button=>button.textContent.trim()==='Cancel').click();true`)
  await waitFor('!loginQr.busy && !loginQr.awaitingImportBackup')
  assert.equal(await evaluate(`fixtureImportData.size===0 && loginQr.shadowRoot.querySelector('.wallet-import-backup').value==='' && loginQr.shadowRoot.querySelector('.wallet-password').value===''`),true)
  await start()
  await evaluate(`globalThis.fixtureCameraStreams=[];const getCamera=navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);navigator.mediaDevices.getUserMedia=async(...args)=>{const stream=await getCamera(...args);fixtureCameraStreams.push(stream);return stream};
    [...loginQr.shadowRoot.querySelectorAll('.wallet-qr-options button')].find(button=>button.textContent.trim()==='Scan wallet QR with camera').click();true`)
  await waitFor('loginQr.qrCameraOpen || loginQr.qrImportAddress')
  await waitFor(`loginQr.qrImportAddress===${JSON.stringify(profile.address)} && !loginQr.qrCameraOpen`,300)
  await waitFor(`fixtureCameraStreams.length>0 && fixtureCameraStreams.every(stream=>stream.getTracks().every(track=>track.readyState==='ended'))`)
  assert.equal(await evaluate('fixtureImportData.size'),0,'camera decoding also waits for confirmation')
  assert.equal(await evaluate('loginQr.qrImportAddress'),profile.address)
  await evaluate(`loginQr.shadowRoot.querySelector('.wallet-import-confirm').click();true`)
  await waitFor(`!loginQr.busy && (!loginQr.shown || loginQr.loginError)`)
  assert.equal(await evaluate('loginQr.loginError'),'')
  assert.equal(await evaluate('shell.wallet.selectedAccount'),profile.address)
  assert.equal(await evaluate(`JSON.parse(fixtureImportData.get('identity')).address`),profile.address)
  assert.equal(await evaluate(`JSON.parse(fixtureImportData.get('identity')).chainId`),publicChainId)
  const signer=await evaluate(`(await identityController.signer(shell.wallet.selectedAccount)).selectedAccount`)
  assert.equal(signer,profile.address)
  assert.equal(await evaluate(`loginQr.qrImportAddress==='' && loginQr.shadowRoot.querySelector('.wallet-import-backup').value===''`),true)
  assert.deepEqual(errors,[])
})

async function createShellFixture(t, pqPort, cameraFile) {
  const root = resolve(fileURLToPath(new URL('../www/', import.meta.url)))
  const fixture = new URL('./shell-ui-fixture.html', import.meta.url)
  const server = createServer(async (request, response) => {
    try {
      const pathname = new URL(request.url, 'http://localhost').pathname
      const path = resolve(root, pathname.slice(1))
      if (pathname !== '/' && !path.startsWith(root + sep)) {
        response.writeHead(403).end()
        return
      }
      let content = await readFile(pathname === '/' ? fixture : path)
      if (pqPort && pathname === '/') {
        // Use the real app in a clean browser profile. Redirect discovery only
        // in this test document; never contact the public Star from CI.
        content = `<!doctype html><body><app-shell></app-shell><script>
          localStorage.setItem('leofcoin:selected-network:v2','pq')
          const NativeSocket = WebSocket
          window.WebSocket = class extends NativeSocket {
            constructor(url, ...args) {
              const target = new URL(url)
              if (target.hostname !== 'star.leofcoin.org') throw new Error('Unexpected discovery host')
              super('ws://127.0.0.1:${pqPort}' + target.pathname + target.search, ...args)
            }
          }
        </script><script type="module" src="/shell.js"></script></body>`
      }
      response.setHeader('Content-Type', pathname === '/' ? 'text/html' : {
        '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json'
      }[extname(path)] || 'application/octet-stream')
      response.end(content)
    } catch { response.writeHead(404).end() }
  }).listen(0, '127.0.0.1')
  t.after(() => { server.closeAllConnections(); server.close() })
  await once(server, 'listening')
  // WebAuthn RP IDs must be domains. Loopback IPs are secure contexts but are
  // not valid RP IDs; localhost is the supported development exception.
  const fixtureOrigin = `http://localhost:${server.address().port}`
  const profile = await mkdtemp(join(tmpdir(), 'leofcoin-shell-ui-'))
  const chrome = spawn(process.env.CHROME_BIN, [
    '--headless=new', '--no-first-run', '--no-default-browser-check',
    '--disable-background-networking', '--remote-debugging-port=0',
    ...(cameraFile?['--use-fake-device-for-media-stream','--use-fake-ui-for-media-stream',
      '--use-file-for-fake-video-capture='+cameraFile]:[]),
    // Both tabs in the Spaces fixture exchange and poll messages. Keep hidden
    // test tabs scheduled on CI, just like the foreground tab.
    '--disable-background-timer-throttling', '--disable-renderer-backgrounding',
    '--disable-backgrounding-occluded-windows',
    // Only the disposable CI fixture opts out of the Linux runner sandbox.
    ...(process.env.SHELL_UI_CHROME_NO_SANDBOX === '1' ? ['--no-sandbox'] : []),
    `--user-data-dir=${profile}`, 'about:blank'
  ], { stdio: ['ignore', 'ignore', 'pipe'] })
  const closed = new Promise(resolve => chrome.once('close', resolve))
  t.after(async () => {
    if (chrome.exitCode === null && chrome.signalCode === null) {
      chrome.kill()
    }
    // exit precedes closed stdio/child processes; removing the profile earlier
    // races Chromium's final file writes, particularly on Linux CI runners.
    await closed
    await rm(profile, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 })
  })
  const endpoint = await new Promise((accept, reject) => {
    let output = ''
    const timeout = setTimeout(() => reject(new Error('Chrome did not start')), 10000)
    chrome.on('error', error => { clearTimeout(timeout); reject(error) })
    chrome.stderr.on('data', chunk => {
      output += chunk
      const match = output.match(/DevTools listening on (ws:\/\/[^\s]+)/)
      if (match) { clearTimeout(timeout); accept(match[1]) }
    })
  })
  const targets = await (await fetch(`${endpoint.replace('ws:', 'http:').split('/devtools/')[0]}/json/list`)).json()
  const socket = new WebSocket(targets.find(target => target.type === 'page').webSocketDebuggerUrl)
  await once(socket, 'open')
  t.after(() => socket.close())
  let nextId = 0
  const pending = new Map()
  const errors = []
  socket.addEventListener('message', event => {
    const message = JSON.parse(event.data)
    if (message.id) {
      const request = pending.get(message.id)
      pending.delete(message.id)
      if (message.error) request.reject(new Error(`${request.method}: ${message.error.message} ${message.error.data || ''}`))
      else request.accept(message.result)
    }
    if (message.method === 'Runtime.exceptionThrown') {
      const details = message.params.exceptionDetails
      const frame = details.stackTrace?.callFrames?.[0]
      errors.push([details.text, details.exception?.className, frame?.functionName,
        frame?.url?.split('?')[0], frame?.lineNumber].filter(Boolean).join(' '))
    }
  })
  const call = (method, params = {}) => new Promise((accept, reject) => {
    const id = ++nextId
    pending.set(id, { accept, reject, method })
    socket.send(JSON.stringify({ id, method, params }))
  })
  const evaluate = async expression => {
    const result = await call('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true, replMode: true, userGesture: true })
    if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description || result.exceptionDetails.text)
    return result.result.value
  }
  const waitFor = async (expression, attempts = 100) => {
    for (let i = 0; i < attempts; i++) {
      if (await evaluate(`Boolean(${expression})`)) return
      await new Promise(accept => setTimeout(accept, 30))
    }
    throw new Error(`Timed out: ${expression}`)
  }
  const resize = async (width, height = 900) => {
    await call('Page.bringToFront')
    await call('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: false })
    await evaluate('await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))); true')
  }
  const click = async expression => {
    const coordinates = await evaluate(`await (async () => {
      const target = (${expression});
      if (!target) throw new Error('Click target is missing');
      // Follow composed ancestors too: a drawer can be transitioning while its
      // link has no animation of its own. Never wait on decorative infinite animations.
      const animations = [];
      for (let node = target; node; node = node.parentElement || node.getRootNode()?.host) {
        for (const animation of node.getAnimations?.() || []) {
          if (animation.effect?.getComputedTiming().iterations !== Infinity) animations.push(animation.finished.catch(() => {}));
        }
      }
      await Promise.all(animations);
      await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      if (!target.isConnected) throw new Error('Click target was replaced');
      const rect = target.getBoundingClientRect();
      return JSON.stringify({ x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 });
    })()`)
    const { x, y } = JSON.parse(coordinates)
    await call('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', clickCount: 1 })
    await call('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', clickCount: 1 })
  }
  await call('Runtime.enable')
  await resize(1280)
  await call('Page.navigate', { url: `${fixtureOrigin}/` })
  if (pqPort) await waitFor(`(() => {
    const screen = document.querySelector('app-shell')?.shadowRoot?.querySelector('login-screen')
    return screen?.shown && screen.hasWallet === false && !!screen.headline && screen.shadowRoot?.querySelector('[data-route-action="create"]')
  })()`, 300)
  else await waitFor(`globalThis.fixtureReady && shell.shadowRoot.querySelector('wallet-view')?.shadowRoot?.querySelector('wallet-send')?.shadowRoot`)
  const newTab = async () => {
    const { targetId } = await call('Target.createTarget', { url: 'about:blank' })
    const list = await (await fetch(`${endpoint.replace('ws:', 'http:').split('/devtools/')[0]}/json/list`)).json()
    const other = new WebSocket(list.find(target => target.id === targetId).webSocketDebuggerUrl)
    await once(other, 'open')
    t.after(() => other.close())
    const requests = new Map(); let id = 0
    other.addEventListener('message', event => {
      const message = JSON.parse(event.data)
      if (message.id) {
        const task = requests.get(message.id); requests.delete(message.id)
        if (task) message.error ? task.reject(new Error(message.error.message)) : task.resolve(message.result)
      }
      if (message.method === 'Runtime.exceptionThrown') errors.push(message.params.exceptionDetails.text)
    })
    const invoke = (method, params = {}) => new Promise((resolve, reject) => {
      const requestId = ++id; requests.set(requestId, { resolve, reject }); other.send(JSON.stringify({ id: requestId, method, params }))
    })
    const evaluateOther = async expression => {
      const result = await invoke('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true, replMode: true })
      if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description || result.exceptionDetails.text)
      return result.result.value
    }
    await invoke('Runtime.enable')
    await invoke('Page.navigate', { url: `${fixtureOrigin}/` })
    for (let i = 0; i < 100; i++) { if (await evaluateOther('Boolean(globalThis.fixtureReady)')) break; await new Promise(resolve => setTimeout(resolve, 30)) }
    assert.equal(await evaluateOther('Boolean(globalThis.fixtureReady)'), true)
    return { evaluate: evaluateOther, call: invoke, close: () => call('Target.closeTarget', { targetId }) }
  }
  return { evaluate, waitFor, resize, click, call, errors, newTab }
}

test('payment links preserve query text and enforce the requested network', {
  skip: !runShellUiTests, timeout: 20000
}, async t => {
  const { evaluate, waitFor, errors } = await createShellFixture(t)
  await evaluate(`location.hash = '#!/wallet/pay?to=recipient&protocol=url&network=leofcoin%3Apeach&amount=10000&description=hallo+test'`)
  await waitFor(`shell.shadowRoot.querySelector('wallet-view')?.shadowRoot?.querySelector('wallet-pay')?.requestedNetwork === 'leofcoin:peach'`)
  await evaluate(`globalThis.payPage = shell.shadowRoot.querySelector('wallet-view').shadowRoot.querySelector('wallet-pay'); await payPage.rendered`)
  assert.equal(await evaluate(`payPage.description`), 'hallo test')
  assert.equal(await evaluate(`payPage.amount`), '10000')
  assert.equal(await evaluate(`payPage.to`), 'recipient')
  assert.equal(await evaluate(`payPage.paymentState`), 'review')
  const note = 'coffee + (test)? * : {value} & café ☕ #!/explorer'
  const query = new URLSearchParams({ to: 'recipient', network: 'leofcoin:mainnet', amount: '1.25', description: note,
    innerHTML: '<img src=x onerror=alert(1)>', paymentState: 'confirmed', wallet: 'fake' })
  await evaluate(`location.hash = ${JSON.stringify(`#!/wallet/pay?${query}`)}`)
  await waitFor(`payPage.requestedNetwork === 'leofcoin:mainnet' && payPage.shadowRoot.querySelector('.network-warning')`)
  assert.equal(await evaluate(`payPage.description`), note)
  assert.equal(await evaluate(`payPage.paymentState`), 'review')
  assert.equal(await evaluate(`payPage.wallet.selectedAccount === shell.wallet.selectedAccount`), true)
  assert.equal(await evaluate(`[...payPage.shadowRoot.querySelectorAll('button')].find(button => button.textContent.trim() === 'Confirm').disabled`), true)
  assert.equal(await evaluate(`payPage.querySelector('img') === null`), true)
  await evaluate(`location.hash = '#!/wallet/pay'`)
  await waitFor(`payPage.to === '' && payPage.requestedNetwork === ''`)
  assert.deepEqual(errors, [])
})

test('PQ receive shows a checksummed address and an address-only QR', {
  skip: !runShellUiTests, timeout: 20000
}, async t => {
  const { PqIdentity, encodePqPaymentAddress, pqPublicKey } = await import('@leofcoin/lib/pq')
  const identity = new PqIdentity(new Uint8Array(64).fill(42))
  t.after(() => identity.destroy())
  const account = identity.selectedAccount
  const address = encodePqPaymentAddress(pqPublicKey(account))
  const { evaluate, waitFor, errors } = await createShellFixture(t)
  await evaluate(`shell.wallet = { selectedAccount: ${JSON.stringify(account)}, selectedAccountIndex: 0,
    accounts: [['PQ', ${JSON.stringify(account)}, ${JSON.stringify(account)}]] };
    location.hash = '#!/wallet/receive'; true`)
  await waitFor(`shell.shadowRoot.querySelector('wallet-view')?.shadowRoot?.querySelector('wallet-receive')?.qrCodeDataUrl`)
  await evaluate(`globalThis.receivePage = shell.shadowRoot.querySelector('wallet-view').shadowRoot.querySelector('wallet-receive'); true`)
  assert.equal(await evaluate('receivePage.address'), address)
  assert.equal(await evaluate(`new URL(receivePage.requestUrl).hash.includes('network=leofcoin%3Apq')`), true)
  assert.equal(await evaluate(`receivePage.qrError`), '')
  assert.match(await evaluate(`receivePage.shadowRoot.textContent`),
    /QR contains only the address/)
  const decoded = await evaluate(`await (async () => {
    if (!globalThis.BarcodeDetector || !(await BarcodeDetector.getSupportedFormats()).includes('qr_code')) return null;
    const image = new Image(); image.src = receivePage.qrCodeDataUrl; await image.decode();
    return (await new BarcodeDetector({ formats: ['qr_code'] }).detect(image))[0]?.rawValue || '';
  })()`)
  if (decoded !== null) assert.equal(decoded, address)
  assert.deepEqual(errors, [])
})

test('payment review is responsive, does not sign previews and signs once on explicit confirmation', {
  skip: !runShellUiTests, timeout: 20000
}, async t => {
  const { evaluate, waitFor, resize, click, call, errors } = await createShellFixture(t)
  const account = 'YTqzdvFjFnk7uX3tA54GaS1FyJXuAqRgnWZESKAsY19FDDDnHRdSN'
  await evaluate(`
    globalThis.fixtureSignatures = 0; globalThis.fixtureSubmissions = 0;
    chain.nativeToken = ${JSON.stringify(account)};
    chain.createTransaction = async raw => ({ ...raw, nonce: 1, timestamp: 1 });
    globalThis.identityController = { signer: async () => ({ sign: async () => { fixtureSignatures++; return new Uint8Array(67) } }) };
    chain.sendTransaction = async () => { fixtureSubmissions++; return { hash: 'fixture-transaction', wait: new Promise(resolve => { globalThis.finishFixturePayment = resolve }) } };
    location.hash = ${JSON.stringify(`#!/wallet/pay?${new URLSearchParams({ to: account, amount: '1.25', network: 'leofcoin:peach', description: 'Coffee with the team' })}`)};
  `)
  await waitFor(`shell.shadowRoot.querySelector('wallet-view')?.shadowRoot?.querySelector('wallet-pay')?.preview?.state === 'ready'`)
  await evaluate(`globalThis.payPage = shell.shadowRoot.querySelector('wallet-view').shadowRoot.querySelector('wallet-pay'); await payPage.updateComplete`)
  assert.equal(await evaluate('fixtureSignatures'), 0)
  assert.equal(await evaluate('fixtureSubmissions'), 0)
  assert.deepEqual(await evaluate(`[...payPage.shadowRoot.querySelectorAll('footer button')].map(button => button.textContent.trim())`), ['Cancel', 'Confirm'])
  assert.equal(await evaluate(`shell.shadowRoot.querySelector('wallet-view').shadowRoot.querySelector('.wallet-nav') === null`), true)
  await evaluate(`globalThis.fixturePaymentRoute = location.hash; payPage.shadowRoot.querySelector('footer button').click()`)
  await waitFor(`shell.shadowRoot.querySelector('wallet-view').selectedRoute === 'send'`)
  assert.equal(await evaluate('fixtureSignatures'), 0)
  assert.equal(await evaluate('fixtureSubmissions'), 0)
  await evaluate(`location.hash = fixturePaymentRoute`)
  await waitFor(`payPage.preview.state === 'ready' && shell.shadowRoot.querySelector('wallet-view').selectedRoute === 'pay'`)
  await evaluate('await payPage.updateComplete')
  assert.equal(await evaluate(`payPage.shadowRoot.querySelector('.protocol') === null`), true)
  assert.equal(await evaluate(`payPage.shadowRoot.querySelector('hero-element') === null`), true)
  assert.equal(await evaluate(`payPage.shadowRoot.querySelector('main').getBoundingClientRect().width <= 640`), true)
  assert.equal(await evaluate(`payPage.shadowRoot.querySelector('main').getBoundingClientRect().top < 220`), true)
  if (process.env.LFC_UI_SCREENSHOTS) {
    const shot = await call('Page.captureScreenshot', { format: 'png' })
    await writeFile(join(process.env.LFC_UI_SCREENSHOTS, 'payment-review-desktop.png'), Buffer.from(shot.data, 'base64'))
  }
  await resize(390, 844)
  await evaluate('await payPage.updateComplete')
  assert.equal(await evaluate(`payPage.scrollWidth <= payPage.clientWidth + 1`), true)
  assert.equal(await evaluate(`payPage.shadowRoot.querySelector('main').scrollWidth <= payPage.clientWidth + 1`), true)
  assert.equal(await evaluate(`(() => {
    const page = payPage.getBoundingClientRect();
    return [...payPage.shadowRoot.querySelectorAll('footer button')].every(button => {
      const rect = button.getBoundingClientRect(); return rect.top >= page.top && rect.bottom <= page.bottom + 1;
    });
  })()`), true, 'Confirm and Cancel remain visible on a small screen')
  if (process.env.LFC_UI_SCREENSHOTS) {
    const shot = await call('Page.captureScreenshot', { format: 'png' })
    await writeFile(join(process.env.LFC_UI_SCREENSHOTS, 'payment-review-mobile.png'), Buffer.from(shot.data, 'base64'))
  }
  await evaluate(`payPage.amount = '2.5'`)
  await waitFor(`payPage.preview.state === 'ready' && payPage.preview.quote.amount === '2.5'`)
  assert.equal(await evaluate('fixtureSignatures'), 0)
  await evaluate(`peernet.connections = {}; payPage.amount = '3'`)
  await waitFor(`payPage.preview.state === 'error'`)
  assert.match(await evaluate('payPage.preview.error'), /connected and synced/)
  assert.equal(await evaluate(`[...payPage.shadowRoot.querySelectorAll('button')].find(button => button.textContent === 'Confirm').disabled`), true)
  await evaluate(`peernet.connections = { fixture: { connected: true } }; payPage.amount = '4'`)
  await waitFor(`payPage.preview.state === 'ready' && payPage.preview.quote.amount === '4.0'`)
  await evaluate(`await payPage.updateComplete; [...payPage.shadowRoot.querySelectorAll('button')].find(button => button.textContent === 'Confirm').scrollIntoView({ block: 'center' })`)
  assert.equal(await evaluate(`[...payPage.shadowRoot.querySelectorAll('button')].find(button => button.textContent === 'Confirm').disabled`), false)
  await click(`[...payPage.shadowRoot.querySelectorAll('button')].find(button => button.textContent === 'Confirm')`)
  await waitFor(`payPage.paymentState === 'submitted' || payPage.paymentState === 'failed'`)
  assert.equal(await evaluate('payPage.paymentState'), 'submitted', await evaluate('payPage.validationError'))
  assert.equal(await evaluate('fixtureSignatures'), 1)
  assert.equal(await evaluate('fixtureSubmissions'), 1)
  await evaluate(`finishFixturePayment('fixture-transaction')`)
  await waitFor(`payPage.paymentState === 'confirmed'`)
  assert.deepEqual(errors, [])
})

test('payment confirmation rejects a node replacement while signing', {
  skip: !runShellUiTests, timeout: 15000
}, async t => {
  const { evaluate, waitFor, errors } = await createShellFixture(t)
  const account = 'YTqzdvFjFnk7uX3tA54GaS1FyJXuAqRgnWZESKAsY19FDDDnHRdSN'
  await evaluate(`globalThis.fixtureSubmissions = 0;
    chain.nativeToken = ${JSON.stringify(account)};
    chain.createTransaction = async raw => ({ ...raw, nonce: 1, timestamp: 1 });
    chain.sendTransaction = async () => { fixtureSubmissions++; throw new Error('Must not submit') };
    globalThis.identityController = { signer: async () => ({ sign: () => new Promise(resolve => { globalThis.finishFixtureSignature = resolve }) }) };
    location.hash = ${JSON.stringify(`#!/wallet/pay?to=${account}&amount=1`)};`)
  await waitFor(`shell.shadowRoot.querySelector('wallet-view')?.shadowRoot?.querySelector('wallet-pay')?.preview?.state === 'ready'`)
  await evaluate(`globalThis.payPage = shell.shadowRoot.querySelector('wallet-view').shadowRoot.querySelector('wallet-pay');
    await payPage.updateComplete; payPage.shadowRoot.querySelector('button.primary').click()`)
  await waitFor(`globalThis.finishFixtureSignature`)
  await evaluate(`globalThis.chain = { ...chain }; finishFixtureSignature(new Uint8Array(67))`)
  await waitFor(`payPage.paymentState === 'failed'`)
  assert.equal(await evaluate('fixtureSubmissions'), 0)
  assert.match(await evaluate('payPage.validationError'), /details changed/)
  assert.deepEqual(errors, [])
})

test('payment recipients can be saved without sending and resolve trusted address-book names', {
  skip: !runShellUiTests, timeout: 20000
}, async t => {
  const { evaluate, waitFor, resize, errors } = await createShellFixture(t)
  const address = 'YTqzdvFjFnk7uX3tA54GaS1FyJXuAqRgnWZESKAsY19FDDDnHRdSN'
  const name = 'Alice <b>team</b>'
  await evaluate(`globalThis.fixtureSignatures = 0; globalThis.fixtureSubmissions = 0;
    chain.nativeToken = ${JSON.stringify(address)};
    chain.createTransaction = async raw => ({ ...raw, nonce: 1, timestamp: 1 });
    globalThis.identityController = { signer: async () => { fixtureSignatures++; throw new Error('Saving a contact must never sign') } };
    chain.sendTransaction = async () => { fixtureSubmissions++; throw new Error('Saving a contact must never send') };
    location.hash = ${JSON.stringify(`#!/wallet/pay?to=${address}&amount=1&name=Untrusted-request-name`)};`)
  await waitFor(`shell.shadowRoot.querySelector('wallet-view')?.shadowRoot?.querySelector('wallet-pay')?.preview?.state === 'ready'`)
  await evaluate(`globalThis.payPage = shell.shadowRoot.querySelector('wallet-view').shadowRoot.querySelector('wallet-pay');
    globalThis.recipient = payPage.shadowRoot.querySelector('payment-recipient'); await recipient.updateComplete`)
  assert.equal(await evaluate(`recipient.contact`), null)
  assert.equal(await evaluate(`recipient.shadowRoot.querySelector('.contact-name')`), null)
  assert.equal(await evaluate(`payPage.shadowRoot.textContent.includes('Balance after payment')`), false)
  assert.equal(await evaluate(`payPage.shadowRoot.textContent.includes('Total, including fee')`), false)
  await evaluate(`recipient.shadowRoot.querySelector('.add-contact').click()`)
  await waitFor(`recipient.shadowRoot.querySelector('dialog').open`)
  await resize(390, 844)
  assert.equal(await evaluate(`recipient.shadowRoot.querySelector('dialog').getBoundingClientRect().right <= innerWidth`), true)
  await evaluate(`recipient.shadowRoot.querySelector('dialog button[type="button"]').click()`)
  assert.equal(await evaluate(`localStorage.getItem('leofcoin:peach:wallet-address-book:v1')`), null)
  await evaluate(`recipient.shadowRoot.querySelector('.add-contact').click()`)
  await waitFor(`recipient.shadowRoot.querySelector('dialog').open`)
  await evaluate(`const input = recipient.shadowRoot.querySelector('input'); input.value = ${JSON.stringify(name)};
    input.dispatchEvent(new Event('input', { bubbles: true })); await recipient.updateComplete;
    recipient.shadowRoot.querySelector('form').requestSubmit()`)
  await waitFor(`recipient.contact?.name === ${JSON.stringify(name)} && !recipient.shadowRoot.querySelector('dialog').open`)
  assert.equal(await evaluate(`recipient.shadowRoot.querySelector('.contact-name').textContent`), name)
  assert.equal(await evaluate(`recipient.shadowRoot.querySelector('b') === null`), true, 'contact labels are escaped text')
  assert.equal(await evaluate(`recipient.shadowRoot.querySelector('details').open`), false)
  assert.equal(await evaluate(`recipient.shadowRoot.querySelector('.add-contact') === null`), true)
  await evaluate(`recipient.shadowRoot.querySelector('summary').click()`)
  assert.equal(await evaluate(`recipient.shadowRoot.querySelector('.address').textContent`), address)
  assert.equal(await evaluate('fixtureSignatures'), 0)
  assert.equal(await evaluate('fixtureSubmissions'), 0)
  assert.equal(await evaluate(`localStorage.getItem('leofcoin:mainnet:wallet-address-book:v1')`), null)
  await evaluate(`location.hash = '#!/wallet/send'`)
  await waitFor(`shell.shadowRoot.querySelector('wallet-view').selectedRoute === 'send'`)
  await evaluate(`globalThis.sendPage = shell.shadowRoot.querySelector('wallet-view').shadowRoot.querySelector('wallet-send');
    sendPage.to = ${JSON.stringify(address)}; sendPage.amount = '2'; await sendPage.updateComplete;
    sendPage.shadowRoot.querySelector('.review-button').click()`)
  await waitFor(`sendPage.phase === 'review' && sendPage.shadowRoot.querySelector('payment-recipient')?.contact?.name === ${JSON.stringify(name)}`)
  assert.equal(await evaluate('fixtureSignatures'), 0)
  await evaluate(`location.hash = ${JSON.stringify(`#!/wallet/pay?to=${address}&amount=1`)}`)
  await waitFor(`payPage.isConnected && payPage.shadowRoot.querySelector('payment-recipient')?.contact?.name === ${JSON.stringify(name)}`)
  await evaluate(`globalThis.recipient = payPage.shadowRoot.querySelector('payment-recipient');
    localStorage.setItem('leofcoin:peach:wallet-address-book:v1', '{');
    window.dispatchEvent(new StorageEvent('storage', { key: 'leofcoin:peach:wallet-address-book:v1' }))`)
  await waitFor(`recipient.error && !recipient.contact`)
  assert.equal(await evaluate(`recipient.shadowRoot.querySelector('.add-contact').disabled`), true)
  assert.deepEqual(errors, [])
})

test('two real browser tabs share one main runtime and closing the main tab hands ownership to the follower', {
  skip: !runShellUiTests, timeout: 20000
}, async t => {
  const { evaluate, call, newTab, errors } = await createShellFixture(t)
  const setup = `
    globalThis.tabStarts = 0;
    globalThis.tabsModule = await import('/browser-node-tabs.js');
    globalThis.followerModule = await import('/browser-node-follower.js');
    globalThis.routingModule = await import('/chain/routing-identity-browser.js');
    globalThis.sharedTabs = tabsModule.createBrowserNodeTabs({ network: 'leofcoin:ui-shared-fixture', heartbeatMs: 50,
      onFollower: session => {
        globalThis.followerAdapter ||= followerModule.createBrowserNodeFollower(session, { account: () => shell.wallet.selectedAccount });
        followerAdapter.install();
      },
      start: async () => {
        globalThis.followerAdapter?.uninstall();
        tabStarts++;
        const routing = await routingModule.browserRoutingId({ network: 'leofcoin:ui-shared-fixture', routingAccount: shell.wallet.selectedAccount });
        globalThis.chain = { version: '0.5.0', nativeToken: 'fixture-token', state: { chain: 'loaded', sync: 'synced' },
          lastBlock: { index: 20n, hash: 'fixture-tip' }, balanceOf: async () => 77n };
        globalThis.peernet = { id: routing, peerId: 'fixture-wallet-peer', selectedAccount: shell.wallet.selectedAccount,
          connections: { fixture: { connected: true, version: '0.5.0' } }, subscribe: async () => {} };
        return { chain, peernet, stores: {} };
      }
    }); await sharedTabs.ready; true;`
  await evaluate(setup)
  const routing = await evaluate('sharedTabs.status.routingPeer')
  assert.equal(await evaluate('tabStarts'), 1)
  const other = await newTab()
  await other.evaluate(setup)
  assert.equal(await other.evaluate('sharedTabs.role'), 'follower')
  assert.equal(await other.evaluate('tabStarts'), 0, 'following tab does not start workers or P2P runtime')
  assert.equal(await other.evaluate('String(await chain.balanceOf(shell.wallet.selectedAccount))'), '77')
  assert.equal(await other.evaluate('peernet.id'), routing)
  const { targetInfo } = await call('Target.getTargetInfo')
  await other.call('Target.closeTarget', { targetId: targetInfo.targetId })
  for (let i = 0; i < 100; i++) {
    if (await other.evaluate('sharedTabs.role === "leader" && sharedTabs.available && tabStarts === 1')) break
    await new Promise(resolve => setTimeout(resolve, 30))
  }
  assert.equal(await other.evaluate('sharedTabs.role'), 'leader')
  assert.equal(await other.evaluate('tabStarts'), 1)
  assert.equal(await other.evaluate('sharedTabs.status.routingPeer'), routing, 'same account keeps its routing ID after handoff')
  assert.deepEqual(errors, [])
})

test('browser routing identity is shared by account across tabs and survives reload without touching the wallet', {
  skip: !runShellUiTests, timeout: 20000
}, async t => {
  const { evaluate, waitFor, call, errors } = await createShellFixture(t)
  const wallet = await evaluate('shell.wallet.selectedAccount')
  await evaluate(`globalThis.routingModule = await import('/chain/routing-identity-browser.js');
    globalThis.firstRouting = routingModule.createBrowserRoutingIdentity();
    globalThis.routingConfig = { network: 'leofcoin:peach', routingAccount: shell.wallet.selectedAccount };
    globalThis.firstRoutingId = await firstRouting(routingConfig);
    globalThis.secondRoutingId = await routingModule.createBrowserRoutingIdentity()(routingConfig);`)
  const first = await evaluate('firstRoutingId'), second = await evaluate('secondRoutingId')
  assert.match(first, /^lfc-peer-[a-f0-9]{32}$/)
  assert.equal(first, second, 'tabs of one account share the main node’s routing ID')
  assert.equal(await evaluate('await firstRouting(routingConfig)'), first)
  assert.equal(await evaluate('shell.wallet.selectedAccount'), wallet)
  const previousDocument = await evaluate('performance.timeOrigin')
  await call('Page.reload')
  await waitFor(`performance.timeOrigin !== ${previousDocument} && globalThis.fixtureReady`)
  await evaluate(`globalThis.routingModule = await import('/chain/routing-identity-browser.js');
    globalThis.reloadedRoutingId = await routingModule.browserRoutingId({ network: 'leofcoin:peach', routingAccount: shell.wallet.selectedAccount });`)
  assert.equal(await evaluate('reloadedRoutingId'), second, 'reload reuses the account’s persisted ID')
  assert.equal(await evaluate('shell.wallet.selectedAccount'), wallet)
  assert.deepEqual(errors, [])
})

test('settings storage management confirms, reloads, clears real OPFS chain data and preserves the wallet', {
  skip: !runShellUiTests, timeout: 20000
}, async t => {
  const { evaluate, waitFor, resize, call, errors } = await createShellFixture(t)
  await evaluate(`globalThis.FixtureStorage = (await import('/storage.js')).default;
    for (const name of ['block-peach', 'state-peach', 'chain-peach', 'transactionPool-peach', 'block-mainnet', 'wallet']) {
      const store = new FixtureStorage(name); await store.init(); await store.put('fixture-record', new Uint8Array([7, 8, 9]));
      if (name === 'wallet') await store.put('identity', new Uint8Array([42, 43]));
    }
    localStorage.setItem('leofcoin:peach:wallet-address-book:v1', JSON.stringify({ version: 1, contacts: [] }));
    shell.wallet = undefined; location.hash = '#!/settings?action=chain&confirm=DELETE%20BLOCKS';`)
  await waitFor(`shell.currentRoute === 'settings' && shell.shadowRoot.querySelector('settings-view')?.overview`)
  await evaluate(`globalThis.settings = shell.shadowRoot.querySelector('settings-view'); await settings.updateComplete`)
  assert.equal(await evaluate(`shell.shadowRoot.querySelector('login-screen') === null`), true)
  assert.equal(await evaluate('settings.action'), '', 'URL parameters cannot schedule deletion')
  assert.equal(await evaluate(`settings.overview.stores.find(store => store.name === 'block-peach').count`), 1)
  assert.equal(await evaluate(`settings.overview.stores.find(store => store.name === 'block-peach').bytes`), 3)
  assert.equal(await evaluate('settings.overview.bytes'), 12)
  assert.equal(await evaluate(`settings.shadowRoot.textContent.includes('Memory & processing')`), true)
  assert.equal(await evaluate(`settings.shadowRoot.querySelector('[data-action="memory"]').disabled`), true, 'Non-isolated fixture cannot measure app memory')
  for (const width of [1280, 390]) {
    await resize(width)
    assert.equal(await evaluate('settings.scrollWidth <= settings.clientWidth + 1'), true)
    if (process.env.LFC_UI_SCREENSHOTS) {
      const shot = await call('Page.captureScreenshot', { format: 'png' })
      await writeFile(join(process.env.LFC_UI_SCREENSHOTS, `settings-${width}.png`), Buffer.from(shot.data, 'base64'))
    }
  }
  // Simulated API samples verify UI behavior; the real fixture is not isolated
  // and cannot provide an actual application-memory measurement.
  await evaluate(`globalThis.originalIsolation = Object.getOwnPropertyDescriptor(globalThis, 'crossOriginIsolated');
    globalThis.originalMemory = Object.getOwnPropertyDescriptor(performance, 'measureUserAgentSpecificMemory');
    Object.defineProperty(globalThis, 'crossOriginIsolated', { configurable: true, value: true });
    Object.defineProperty(performance, 'measureUserAgentSpecificMemory', { configurable: true, value: async () => ({ bytes: 42 * 1024 ** 2 }) });
    settings.requestUpdate(); await settings.updateComplete;
    settings.shadowRoot.querySelector('[data-action="memory"]').click()`)
  await waitFor('settings.memoryBytes === 42 * 1024 ** 2 && !settings.measuring')
  assert.equal(await evaluate(`settings.shadowRoot.textContent.includes('42.0 MB')`), true)
  await evaluate(`Object.defineProperty(performance, 'measureUserAgentSpecificMemory', { configurable: true, value: async () => { throw new Error('Measurement denied') } });
    settings.shadowRoot.querySelector('[data-action="memory"]').click()`)
  await waitFor(`settings.memoryError === 'Measurement denied' && !settings.measuring`)
  assert.equal(await evaluate('settings.memoryBytes'), 42 * 1024 ** 2, 'Failed refresh retains the labeled previous sample')
  await evaluate(`if (originalIsolation) Object.defineProperty(globalThis, 'crossOriginIsolated', originalIsolation); else delete globalThis.crossOriginIsolated;
    if (originalMemory) Object.defineProperty(performance, 'measureUserAgentSpecificMemory', originalMemory); else delete performance.measureUserAgentSpecificMemory;
    settings.requestUpdate(); await settings.updateComplete;`)
  await evaluate(`settings.shadowRoot.querySelector('[data-action="chain"]').click()`)
  await waitFor(`settings.shadowRoot.querySelector('dialog').open`)
  assert.equal(await evaluate(`settings.shadowRoot.querySelector('button[type="submit"]').disabled`), true)
  await evaluate(`const input = settings.shadowRoot.querySelector('input'); input.value = 'DELETE'; input.dispatchEvent(new Event('input'));
    await settings.updateComplete; settings.shadowRoot.querySelector('form').requestSubmit()`)
  assert.equal(await evaluate(`sessionStorage.getItem('leofcoin:storage-request:v1')`), null)
  await evaluate(`settings.shadowRoot.querySelector('dialog button[type="button"]').click()`)
  assert.equal(await evaluate(`settings.shadowRoot.querySelector('dialog').open`), false)
  await evaluate(`settings.shadowRoot.querySelector('[data-action="chain"]').click()`)
  await waitFor(`settings.shadowRoot.querySelector('dialog').open`)
  const previousDocument = await evaluate('performance.timeOrigin')
  await evaluate(`settings.confirmation = 'DELETE BLOCKS'; await settings.updateComplete;
    settings.shadowRoot.querySelector('form').requestSubmit()`)
  await waitFor(`performance.timeOrigin !== ${previousDocument} && globalThis.fixtureReady && globalThis.shell?.currentRoute === 'wallet' &&
    sessionStorage.getItem('leofcoin:storage-request:v1') === null && localStorage.getItem('leofcoin:storage-incomplete:v1') === null`)
  const records = JSON.parse(await evaluate(`
    globalThis.StorageCheck = (await import('/storage.js')).default;
    globalThis.checkedRecords = {};
    for (const name of ['block-peach', 'state-peach', 'chain-peach', 'transactionPool-peach', 'block-mainnet', 'wallet']) {
      const store = new StorageCheck(name); await store.init(); checkedRecords[name] = await store.keys();
    }
    const checkedWallet = new StorageCheck('wallet'); await checkedWallet.init(); checkedRecords.walletValue = [...await checkedWallet.get('fixture-record')];
    checkedRecords.identityValue = [...await checkedWallet.get('identity')];
    JSON.stringify(checkedRecords);
  `))
  for (const name of ['block-peach', 'state-peach', 'chain-peach', 'transactionPool-peach']) assert.deepEqual(records[name], [], JSON.stringify(records))
  assert.deepEqual(records['block-mainnet'], ['fixture-record'])
  assert.deepEqual(records.wallet.sort(), ['fixture-record', 'identity'])
  assert.deepEqual(records.walletValue, [7, 8, 9])
  assert.deepEqual(records.identityValue, [42, 43])
  assert.equal(await evaluate(`Boolean(localStorage.getItem('leofcoin:peach:wallet-address-book:v1'))`), true)
  assert.deepEqual(errors, [])
})

test('removed manager route returns to wallet without loading a manager view', {
  skip: !runShellUiTests, timeout: 15000
}, async t => {
  const { evaluate, waitFor, errors } = await createShellFixture(t)
  await evaluate(`location.hash = '#!/manager'`)
  await waitFor(`location.hash === '#!/wallet' && shell.currentRoute === 'wallet'`)
  assert.equal(await evaluate(`shell.shadowRoot.querySelector('manager-view') === null`), true)
  assert.equal(await evaluate(`shell.notificationController.entries.some(entry =>
    entry.message === 'Chain manager is now a separate app.')`), true)
  assert.deepEqual(errors, [])
})

test('responsive shell, wallet navigation and notification lifecycle', {
  skip: !runShellUiTests, timeout: 45000
}, async t => {
  const { evaluate, waitFor, resize, click, call, errors } = await createShellFixture(t)
  assert.equal(await evaluate(`shell.isDesktop`), true)
  const routes = await evaluate(`[...shell.shadowRoot.querySelectorAll('.primary-nav a')].map(link => link.dataset.route)`)
  assert.ok(routes.includes('wallet') && routes.includes('explorer') && routes.includes('settings'))
  assert.equal(routes.includes('faucet'), false, 'Peach must not expose the PQ faucet')
  assert.equal(await evaluate(`shell.shadowRoot.querySelector('account-select').networkKey`), 'peach')
  await evaluate(`globalThis.originalConfirm = window.confirm;
    window.confirm = message => { window.networkSwitchPrompt = message; return false };
    shell.shadowRoot.querySelector('account-select').dispatchEvent(new CustomEvent('network-change', { detail: { key: 'mainnet' }, bubbles: true, composed: true }));
    window.confirm = originalConfirm`)
  assert.equal(await evaluate(`shell.shadowRoot.querySelector('account-select').networkKey`), 'peach')
  assert.equal(await evaluate(`window.networkSwitchPrompt.includes('pending transactions')`), true)
  assert.equal(await evaluate(`shell.shadowRoot.querySelector('a[aria-current="page"]').dataset.route`), 'wallet')
  assert.equal(await evaluate(`!shell.shadowRoot.querySelector('login-screen')`), true)
  assert.equal(await evaluate(`!shell.shadowRoot.querySelector('export-screen')`), true)
  assert.equal(await evaluate(`!shell.shadowRoot.querySelector('sync-info')`), true)
  assert.equal(await evaluate(`getComputedStyle(shell.shadowRoot.querySelector('.menu-toggle')).display`), 'none')
  assert.equal(await evaluate(`shell.shadowRoot.querySelector('#main-content').children.length`), 1)
  await evaluate(`shell.shadowRoot.querySelector('.sync-status-pill').click()`)
  await waitFor(`shell.shadowRoot.querySelector('sync-info')?.open`)
  await evaluate(`globalThis.cachedSyncInfo = shell.shadowRoot.querySelector('sync-info');
    cachedSyncInfo.shadowRoot.querySelector('dialog').dispatchEvent(new Event('cancel', { cancelable: true }))`)
  await waitFor(`!shell.shadowRoot.querySelector('sync-info')`)
  await evaluate(`shell.shadowRoot.querySelector('.sync-status-pill').click()`)
  await waitFor(`shell.shadowRoot.querySelector('sync-info') === cachedSyncInfo && cachedSyncInfo.open`)
  await waitFor(`cachedSyncInfo.shadowRoot.querySelector('dialog').open`)
  await evaluate(`cachedSyncInfo.shadowRoot.querySelector('dialog').dispatchEvent(new Event('close')); await cachedSyncInfo.updateComplete`)
  assert.equal(await evaluate('cachedSyncInfo.open'), true, 'a stale queued close cannot dismiss a reopened drawer')
  await evaluate(`cachedSyncInfo.shadowRoot.querySelector('dialog').dispatchEvent(new Event('cancel', { cancelable: true }))`)
  await waitFor(`!shell.shadowRoot.querySelector('sync-info')`)
  await evaluate(`globalThis.fixtureWallet = shell.wallet;
    shell.wallet = undefined;
    shell.currentRoute = 'identity';
    shell.loginOpen = true`)
  await waitFor(`shell.shadowRoot.querySelector('login-screen')`)
  await evaluate(`globalThis.cachedLoginScreen = shell.shadowRoot.querySelector('login-screen');
    shell.currentRoute = 'stats'; shell.loginOpen = false`)
  await waitFor(`!shell.shadowRoot.querySelector('login-screen')`)
  await evaluate(`shell.currentRoute = 'identity'; shell.loginOpen = true`)
  await waitFor(`shell.shadowRoot.querySelector('login-screen') === cachedLoginScreen`)
  await evaluate(`cachedLoginScreen.setAttribute('shown', '');
    shell.wallet = fixtureWallet;
    await shell.select('identity')`)
  await waitFor(`shell.shadowRoot.querySelector('login-screen') === cachedLoginScreen`)
  await evaluate(`cachedLoginScreen.shadowRoot.querySelector('input').focus()`)
  assert.equal(
    await evaluate(`cachedLoginScreen.shadowRoot.activeElement === cachedLoginScreen.shadowRoot.querySelector('input')`),
    true
  )
  await evaluate(`cachedLoginScreen.dispatchEvent(new CustomEvent('login-dismiss', { bubbles: true, composed: true }))`)
  await waitFor(`!shell.shadowRoot.querySelector('login-screen')`)
  assert.equal(
    await evaluate(`cachedLoginScreen.shadowRoot.activeElement !== cachedLoginScreen.shadowRoot.querySelector('input')`),
    true
  )
  await evaluate(`shell.wallet = fixtureWallet;
    shell.currentRoute = 'wallet'`)
  await waitFor(`!shell.shadowRoot.querySelector('login-screen')`)
  await evaluate(`shell.passwordPromptOpen = true`)
  await waitFor(`shell.shadowRoot.querySelector('login-screen') === cachedLoginScreen`)
  await evaluate(`globalThis.backupPasswordRequest = cachedLoginScreen.requestPassword()`)
  await waitFor(`cachedLoginScreen.shadowRoot.activeElement === cachedLoginScreen.shadowRoot.querySelector('[data-route="backup"] input')`)
  await evaluate(`const backupInput = cachedLoginScreen.shadowRoot.querySelector('[data-route="backup"] input');
    backupInput.value = 'test-backup-password';
    cachedLoginScreen.shadowRoot.querySelector('[data-route="backup"] button').click()`)
  assert.equal(await evaluate(`await globalThis.backupPasswordRequest`), 'test-backup-password')
  assert.equal(
    await evaluate(`cachedLoginScreen.shadowRoot.activeElement !== cachedLoginScreen.shadowRoot.querySelector('[data-route="backup"] input')`),
    true
  )
  await evaluate(`shell.passwordPromptOpen = false`)
  await waitFor(`!shell.shadowRoot.querySelector('login-screen')`)
  await evaluate(`globalThis.walletView = shell.shadowRoot.querySelector('wallet-view');
    globalThis.cachedSendView = walletView.shadowRoot.querySelector('wallet-send');
    await walletView.select('receive')`)
  await waitFor(`walletView.selectedRoute === 'receive' && walletView.pages.children.length === 1`)
  await evaluate(`await walletView.select('send')`)
  await waitFor(`walletView.selectedRoute === 'send' && walletView.pages.children.length === 1`)
  assert.equal(await evaluate(`walletView.shadowRoot.querySelector('wallet-send') === cachedSendView`), true)
  await evaluate(`await shell.select('identity')`)
  await waitFor(`shell.currentRoute === 'identity' && shell.shadowRoot.querySelector('#main-content').querySelector('.custom-selected')?.dataset.route === 'identity'`)
  await evaluate(`globalThis.identityView = shell.shadowRoot.querySelector('identity-view');
    await identityView.select('accounts')`)
  await waitFor(`identityView.selectedRoute === 'accounts' && identityView.pages.children.length === 1`)
  await evaluate(`globalThis.cachedAccountsView = identityView.shadowRoot.querySelector('identity-accounts');
    await identityView.select('dashboard');
    await identityView.select('accounts')`)
  await waitFor(`identityView.selectedRoute === 'accounts' && identityView.shadowRoot.querySelector('identity-accounts') === cachedAccountsView`)
  await evaluate(`await shell.select('wallet')`)
  await waitFor(`shell.currentRoute === 'wallet'`)
  await evaluate(`shell.showExport('data:image/png;base64,', 'fixture backup')`)
  await waitFor(`shell.shadowRoot.querySelector('export-screen')`)
  await evaluate(`globalThis.cachedExportScreen = shell.shadowRoot.querySelector('export-screen');
    cachedExportScreen.click()`)
  await waitFor(`!shell.shadowRoot.querySelector('export-screen')`)
  await evaluate(`shell.showExport('data:image/png;base64,', 'fixture backup')`)
  await waitFor(`shell.shadowRoot.querySelector('export-screen') === cachedExportScreen`)
  await evaluate(`cachedExportScreen.click()`)
  await waitFor(`!shell.shadowRoot.querySelector('export-screen')`)
  await evaluate(`globalThis.initialWalletView = walletView;
    await shell.select('stats')`)
  await waitFor(`shell.currentRoute === 'stats' && shell.shadowRoot.querySelector('#main-content').querySelector('.custom-selected')?.dataset.route === 'stats'`)
  assert.equal(await evaluate(`shell.shadowRoot.querySelector('#main-content').children.length`), 1)
  await evaluate(`await shell.select('wallet')`)
  await waitFor(`shell.currentRoute === 'wallet' && shell.shadowRoot.querySelector('#main-content').querySelector('.custom-selected')?.dataset.route === 'wallet'`)
  assert.equal(await evaluate(`shell.shadowRoot.querySelector('wallet-view') === initialWalletView`), true)

  await resize(390)
  await waitFor(`!shell.isDesktop`)
  await click(`shell.shadowRoot.querySelector('.menu-toggle')`)
  await waitFor(`shell.drawerOpen && shell.shadowRoot.querySelector('.main').inert`)
  assert.equal(await evaluate(`shell.shadowRoot.activeElement.dataset.route`), 'wallet')
  await evaluate(`shell.shadowRoot.querySelector('.drawer-close').focus()`)
  await call('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Tab', code: 'Tab', modifiers: 8 })
  await call('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Tab', code: 'Tab', modifiers: 8 })
  assert.equal(await evaluate(`shell.shadowRoot.activeElement.classList.contains('network-card')`), true)
  await call('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 })
  await call('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 })
  await waitFor(`!shell.drawerOpen`)
  assert.equal(await evaluate(`shell.shadowRoot.activeElement.classList.contains('menu-toggle')`), true)
  await evaluate(`shell.shadowRoot.querySelector('.menu-toggle').click()`)
  await waitFor(`shell.drawerOpen`)
  await resize(1100)
  await waitFor(`shell.isDesktop && !shell.drawerOpen`)
  await resize(390)
  await waitFor(`!shell.isDesktop`)
  assert.equal(await evaluate(`shell.shadowRoot.querySelector('#app-navigation').inert`), true)
  await click(`shell.shadowRoot.querySelector('.menu-toggle')`)
  await waitFor(`shell.drawerOpen`)
  await evaluate(`shell.shadowRoot.querySelector('.drawer-backdrop').click()`)
  await waitFor(`!shell.drawerOpen`)

  await evaluate(`globalThis.account = shell.shadowRoot.querySelector('account-select');
    account.shadowRoot.querySelector('.trigger').click()`)
  await waitFor(`account.selecting`)
  assert.equal(await evaluate(`account.shadowRoot.querySelector('.menu').getBoundingClientRect().right <= innerWidth`), true)
  await evaluate(`account.shadowRoot.querySelector('.trigger').dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }))`)
  await waitFor(`!account.selecting`)

  await evaluate(`globalThis.notices = shell.notificationController;
    notices.createNotification({ title: 'Dismiss early', message: 'No timer exception' }, 250);
    notices.createNotification({ title: 'Persistent', message: 'Saved in session', type: 'warning' }, 0);`)
  await waitFor(`notices.shadowRoot.querySelectorAll('.recents notification-child').length === 2`)
  await evaluate(`notices.shadowRoot.querySelectorAll('.recents notification-child')[1].shadowRoot.querySelector('button').click()`)
  await new Promise(accept => setTimeout(accept, 300))
  assert.equal(await evaluate(`notices.entries.length`), 1)
  await evaluate(`notices.createNotification({ title: 'Pause', message: 'Readable long message' }, 100)`)
  await waitFor(`notices.entries.length === 2`)
  await evaluate(`notices.shadowRoot.querySelector('.recents notification-child').shadowRoot.querySelector('article').dispatchEvent(new Event('pointerenter'))`)
  await new Promise(accept => setTimeout(accept, 150))
  assert.equal(await evaluate(`notices.entries[0].recent`), true)
  await evaluate(`notices.shadowRoot.querySelector('.recents notification-child').shadowRoot.querySelector('article').dispatchEvent(new Event('pointerleave'))`)
  await waitFor(`!notices.entries[0].recent`)
  assert.equal(await evaluate(`notices.unread`), 2)
  await evaluate(`shell.shadowRoot.querySelector('.notification-toggle').focus(); shell.shadowRoot.querySelector('.notification-toggle').click()`)
  await waitFor(`notices.shadowRoot.querySelector('dialog').open`)
  assert.equal(await evaluate(`notices.unread`), 0)
  assert.equal(await evaluate(`notices.shadowRoot.querySelectorAll('.list notification-child').length`), 2)
  await call('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 })
  await call('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 })
  await waitFor(`!notices.open && !shell.notificationsOpen`)
  assert.equal(await evaluate(`shell.shadowRoot.activeElement.classList.contains('notification-toggle')`), true)
  await evaluate(`shell.shadowRoot.querySelector('.notification-toggle').click()`)
  await waitFor(`notices.open`)
  await evaluate(`notices.shadowRoot.querySelector('footer button').click()`)
  await waitFor(`notices.entries.length === 0`)
  assert.equal(await evaluate(`notices.shadowRoot.querySelector('.empty strong').textContent`), "You're all caught up")
  await evaluate(`notices.shadowRoot.querySelector('.close').click()`)
  await waitFor(`!notices.open`)

  await evaluate(`globalThis.walletView = shell.shadowRoot.querySelector('wallet-view'); undefined`)
  await click(`walletView.shadowRoot.querySelector('a[href="#!/wallet/receive"]')`)
  await waitFor(`walletView.selectedRoute === 'receive' && walletView.shadowRoot.querySelector('wallet-receive')?.shadowRoot?.querySelector('input')`)
  assert.equal(await evaluate(`walletView.shadowRoot.querySelector('a[aria-current="page"]').textContent.trim()`), 'Receive')
  assert.equal(await evaluate(`walletView.shadowRoot.querySelector('wallet-receive').shadowRoot.querySelectorAll('label input').length`), 2)
  await evaluate(`location.hash = '#!/wallet/pay'`)
  await waitFor(`walletView.selectedRoute === 'pay' && walletView.shadowRoot.querySelector('wallet-pay')?.shadowRoot?.querySelector('textarea')`)
  assert.equal(await evaluate(`shell.pages.style.position`), '')
  assert.equal(await evaluate(`walletView.shadowRoot.querySelector('.wallet-nav') === null`), true)
  await click(`[...walletView.shadowRoot.querySelector('wallet-pay').shadowRoot.querySelectorAll('button')].find(button => button.textContent === 'Cancel')`)
  await waitFor(`walletView.selectedRoute === 'send'`)
  await click(`walletView.shadowRoot.querySelector('a[href="#!/wallet/transactions"]')`)
  await waitFor(`walletView.selectedRoute === 'transactions'`)
  assert.equal(await evaluate(`shell.pages.style.position`), '')
  await click(`walletView.shadowRoot.querySelector('a[href="#!/wallet/send"]')`)
  await waitFor(`walletView.selectedRoute === 'send'`)
  for (const width of [320, 390, 768, 1280]) {
    await resize(width)
    await waitFor(`innerWidth === ${width}`)
    assert.equal(await evaluate(`document.documentElement.scrollWidth <= innerWidth`), true, `document overflow at ${width}px`)
    assert.equal(await evaluate(`shell.shadowRoot.querySelector('header').scrollWidth <= shell.shadowRoot.querySelector('header').clientWidth`), true, `header overflow at ${width}px`)
    assert.equal(await evaluate(`walletView.shadowRoot.querySelector('nav').getBoundingClientRect().right <= innerWidth`), true, `wallet navigation overflow at ${width}px`)
  }
  await click(`shell.shadowRoot.querySelector('.notification-toggle')`)
  await waitFor(`notices.open`)
  assert.equal(await evaluate(`notices.shadowRoot.querySelector('dialog').getBoundingClientRect().right <= innerWidth`), true)
  await click(`notices.shadowRoot.querySelector('.close')`)
  await waitFor(`!notices.open`)
  assert.deepEqual(errors, [])
})

test('DEX tab discovers pools, quotes without signing and confirms approval before swap', {
  skip: !runShellUiTests, timeout: 30000
}, async t => {
  const { evaluate, waitFor, resize, errors } = await createShellFixture(t)
  await evaluate(`
    localStorage.setItem('leofcoin:dex-factory:peach', 'fixture-factory');
    globalThis.dexSent = []; globalThis.dexSignatures = 0; globalThis.dexNonce = 0;
    Object.assign(chain, {
      contracts: Promise.resolve(['fixture-factory']),
      getNonce: async () => dexNonce++,
      staticCall: async (contract, method) => {
        const values = {
          'fixture-factory:pools': ['fixture-pool'], 'fixture-factory:totalPools': 1n,
          'fixture-pool:token0': 'fixture-lfc', 'fixture-pool:token1': 'fixture-usd',
          'fixture-pool:feeBasisPoints': 30n, 'fixture-pool:reserve0': 1000000000000000000000n,
          'fixture-pool:reserve1': 2000000000n, 'fixture-pool:totalLiquidity': 1000000n,
          'fixture-pool:liquidityOf': 1000n, 'fixture-pool:getAmountOut': 1990000n,
          'fixture-lfc:name': 'Leofcoin', 'fixture-lfc:symbol': 'LFC', 'fixture-lfc:decimals': 18,
          'fixture-lfc:balanceOf': 50000000000000000000n, 'fixture-lfc:allowance': 0n,
          'fixture-usd:name': 'Test USD', 'fixture-usd:symbol': 'tUSD', 'fixture-usd:decimals': 6,
          'fixture-usd:balanceOf': 100000000n
        };
        const key = contract + ':' + method;
        if (!(key in values)) throw Error('Missing fixture call ' + key);
        return values[key];
      },
      sendTransaction: async transaction => {
        dexSent.push(transaction);
        return { hash: 'fixture-dex-' + dexSent.length, wait: Promise.resolve() };
      }
    });
    globalThis.identityController = { signer: async () => ({ sign: async () => { dexSignatures++; return new Uint8Array(64) } }) };
    location.hash = '#!/dex'; true`)
  await waitFor(`shell.currentRoute === 'dex' && shell.shadowRoot.querySelector('dex-view')?.pools.length === 1`)
  await evaluate(`globalThis.dexView = shell.shadowRoot.querySelector('dex-view'); true`)
  assert.equal(await evaluate(`dexView.shadowRoot.querySelector('select').textContent.includes('LFC / tUSD')`), true)
  assert.equal(await evaluate('dexSignatures'), 0)
  await evaluate(`const input = dexView.shadowRoot.querySelector('[aria-label="Swap input amount"]');
    input.value = '1'; input.dispatchEvent(new Event('input')); true`)
  await waitFor(`dexView.quote && dexView.shadowRoot.textContent.includes('1.99 tUSD')`)
  assert.equal(await evaluate('dexSignatures'), 0, 'quotes never request a private signer')
  await evaluate(`dexView.shadowRoot.querySelector('.swap-action').click(); await dexView.updateComplete; true`)
  assert.equal(await evaluate(`dexView.shadowRoot.querySelector('.review').textContent.includes('Minimum received')`), true)
  assert.equal(await evaluate('dexSignatures'), 0)
  await evaluate(`[...dexView.shadowRoot.querySelectorAll('button')].find(button => button.textContent.trim() === 'Confirm swap').click(); true`)
  await waitFor(`dexSent.length === 2 && dexView.message.includes('Swap confirmed')`)
  assert.deepEqual(await evaluate(`dexSent.map(transaction => transaction.method)`), ['approve', 'swapExactTokensForTokens'])
  assert.equal(await evaluate('dexSignatures'), 2)
  for (const width of [1280, 390, 320]) {
    await resize(width)
    assert.equal(await evaluate('dexView.scrollWidth <= dexView.clientWidth + 1'), true, `DEX overflow at ${width}`)
  }
  assert.deepEqual(errors, [])
})

test('wallet-required views automatically open the unlock dialog and preserve deep links', {
  skip: !runShellUiTests, timeout: 30000
}, async t => {
  const { evaluate, waitFor, errors } = await createShellFixture(t)
  await evaluate(`globalThis.lockedFixtureWallet = shell.wallet; shell.wallet = undefined;
    globalThis.walletStore = { has: async () => true }; location.hash = '#!/stats'`)
  await waitFor(`shell.currentRoute === 'stats'`)
  for (const route of ['wallet/send', 'dex', 'identity/accounts', 'chat', 'validator']) {
    await evaluate(`location.hash = '#!/${route}'`)
    await waitFor(`shell.currentRoute === '${route.split('/')[0]}' && shell.shadowRoot.querySelector('login-screen')?.shown`)
    assert.equal(await evaluate(`shell.shadowRoot.querySelector('wallet-required') === null`), true)
    assert.equal(await evaluate(`shell.shadowRoot.querySelector('#main-content').querySelector('${route.split('/')[0]}-view') === null`), true)
  }
  await evaluate(`location.hash = '#!/identity/accounts'`)
  await waitFor(`shell.currentRoute === 'identity'`)
  await waitFor(`shell.shadowRoot.querySelector('login-screen')?.shown`)
  await evaluate(`globalThis.unlockScreen = shell.shadowRoot.querySelector('login-screen');
    unlockScreen.dispatchEvent(new CustomEvent('login-dismiss', { bubbles: true, composed: true }))`)
  await waitFor(`!shell.loginOpen`)
  await evaluate(`location.hash = '#!/stats'`)
  await waitFor(`shell.currentRoute === 'stats'`)
  assert.equal(await evaluate(`shell.shadowRoot.querySelector('login-screen') === null`), true)
  await evaluate(`location.hash = '#!/identity/accounts'`)
  await waitFor(`shell.shadowRoot.querySelector('login-screen')?.shown`)
  await evaluate(`shell.wallet = lockedFixtureWallet;
    unlockScreen.shown = false;
    unlockScreen.dispatchEvent(new CustomEvent('login-dismiss', { bubbles: true, composed: true }))`)
  await waitFor(`shell.shadowRoot.querySelector('identity-view')?.selectedRoute === 'accounts'`)
  assert.equal(await evaluate(`location.hash`), '#!/identity/accounts')
  await evaluate(`shell.wallet = undefined; location.hash = '#!/stats'`)
  await waitFor(`shell.currentRoute === 'stats' && shell.shadowRoot.querySelector('stats-view')`)
  assert.equal(await evaluate(`shell.shadowRoot.querySelector('wallet-required') === null`), true)
  assert.deepEqual(errors, [])
})

test('wallet creation keeps both backup actions and confirmation reachable', {
  skip: !runShellUiTests, timeout: 30000
}, async t => {
  const { evaluate, waitFor, resize, click, errors } = await createShellFixture(t)
  await resize(604, 536)
  await evaluate(`globalThis.fixtureWalletData = new Map();
    globalThis.walletStore = {
      has: async key => fixtureWalletData.has(key),
      put: async (key, value) => fixtureWalletData.set(key, value),
      get: async key => fixtureWalletData.get(key)
    };
    shell.loginOpen = true`)
  await waitFor(`shell.shadowRoot.querySelector('login-screen')`)
  await evaluate(`globalThis.backupScreen = shell.shadowRoot.querySelector('login-screen');
    void backupScreen.requestLogin(false)`)
  await waitFor(`backupScreen.headline === 'Welcome!'`)
  await evaluate(`await backupScreen.requestRender();
    backupScreen.shadowRoot.querySelector('.wallet-password').value = 'fixture-backup-password'`)
  await click(`backupScreen.shadowRoot.querySelector('[data-route-action="create"]')`)
  await waitFor(`!backupScreen.busy && (backupScreen.shadowRoot.querySelector('[data-route="create"]').classList.contains('custom-selected') || backupScreen.loginError)`)
  assert.equal(await evaluate(`backupScreen.loginError`), '')
  await waitFor(`backupScreen.shadowRoot.querySelector('[data-route="create"]').classList.contains('custom-selected')`)
  assert.equal(await evaluate(`backupScreen.shadowRoot.querySelector('hero-element').shadowRoot.querySelector('custom-typography[type="headline"], custom-typography[type="subline"]') === null`), true)

  for (const [width, height] of [[604, 536], [390, 420], [320, 568], [1280, 900]]) {
    await resize(width, height)
    for (const selector of ['button.backup-action', 'flex-row:nth-of-type(2) button.backup-action', 'button.backup-confirm']) {
      // Check every clipping ancestor, not just the taller create section.
      assert.equal(await evaluate(`(() => {
        const create = backupScreen.shadowRoot.querySelector('[data-route="create"]');
        const button = create.querySelector('${selector}');
        button.scrollIntoView({ block: 'center' });
        const rect = button.getBoundingClientRect();
        return rect.width > 0 && rect.height > 0 && rect.top >= 0 && rect.bottom <= innerHeight &&
          [...backupScreen.shadowRoot.querySelectorAll('hero-element, custom-pages, [data-route="create"]')]
            .every(ancestor => {
              if (getComputedStyle(ancestor).overflowY === 'visible') return true;
              const bounds = ancestor.getBoundingClientRect();
              return rect.top >= bounds.top && rect.bottom <= bounds.bottom;
            });
      })()`), true, `${selector} must be reachable at ${width}x${height}`)
    }
  }
  await resize(604, 536)
  assert.equal(await evaluate(`backupScreen.shadowRoot.querySelector('button.backup-confirm').disabled`), true)
  await evaluate(`backupScreen.shadowRoot.querySelector('button.backup-action').scrollIntoView({ block: 'center' })`)
  await click(`backupScreen.shadowRoot.querySelector('[data-route="create"] button.backup-action')`)
  await waitFor(`document.querySelector('dialog[data-wallet-backup="recovery-phrase"]')?.open`)
  await evaluate(`const phraseDialog = document.querySelector('dialog[data-wallet-backup="recovery-phrase"]');
    const phrase = phraseDialog.querySelector('flex-wrap-between');
    phrase.scrollTop = phrase.scrollHeight`)
  await click(`document.querySelector('dialog[data-wallet-backup="recovery-phrase"] button')`)
  await waitFor(`!document.querySelector('dialog[data-wallet-backup="recovery-phrase"]')`)
  assert.equal(await evaluate(`backupScreen.shadowRoot.querySelector('[data-route="create"] .step-marker').hasAttribute('data-complete')`), true)
  assert.equal(await evaluate(`backupScreen.shadowRoot.querySelector('button.backup-confirm').disabled`), true)
  await evaluate(`backupScreen.shadowRoot.querySelectorAll('button.backup-action')[1].scrollIntoView({ block: 'center' })`)
  await click(`backupScreen.shadowRoot.querySelectorAll('button.backup-action')[1]`)
  await waitFor(`document.querySelector('dialog[data-wallet-backup="password"]')?.open`)
  assert.equal(await evaluate(`document.querySelector('dialog[data-wallet-backup="password"] p').textContent === 'fixture-backup-password'`), true)
  await click(`document.querySelector('dialog[data-wallet-backup="password"] button')`)
  await waitFor(`!document.querySelector('dialog[data-wallet-backup="password"]')`)
  await waitFor(`!backupScreen.shadowRoot.querySelector('button.backup-confirm').disabled`)
  await evaluate(`backupScreen.shadowRoot.querySelector('button.backup-confirm').scrollIntoView({ block: 'center' })`)
  await click(`backupScreen.shadowRoot.querySelector('button.backup-confirm')`)
  await waitFor(`!backupScreen.shown && !shell.loginOpen`)
  assert.deepEqual(errors, [])
})

test('faucet has its own testnet-only route and never mounts on mainnet', {
  skip: !runShellUiTests, timeout: 30000
}, async t => {
  const { evaluate, waitFor, resize, errors } = await createShellFixture(t)
  assert.equal(await evaluate(`shell.shadowRoot.querySelector('aside testnet-faucet') === null`), true)
  const { PQ_CHAIN_ID } = await import('@leofcoin/launch-chain/pq-defaults')
  const { pqAddress, encodePqPaymentAddress } = await import('@leofcoin/lib/pq')
  const first = new Uint8Array(2592).fill(1)
  const second = new Uint8Array(2592).fill(2)
  await evaluate(`localStorage.setItem('leofcoin:selected-network:v2', 'pq');
    shell.selectedNetworkKey = 'pq';
    globalThis.unlocked = shell.wallet;
    shell.wallet = undefined; await shell.rendered;
    location.hash = '#!/faucet'`)
  await waitFor(`shell.currentRoute === 'faucet' && shell.shadowRoot.querySelector('login-screen')?.shown`)
  await evaluate(`shell.shadowRoot.querySelector('login-screen').dispatchEvent(new CustomEvent('login-dismiss', { bubbles: true, composed: true }))`)
  await waitFor(`!shell.loginOpen`)
  await evaluate(`globalThis.faucetReads = 0; globalThis.originalFaucetFetch = fetch;
    globalThis.fetch = async (url, options) => {
      if (String(url).endsWith('/status')) {
        faucetReads++;
        return new Response(new Uint8Array(${JSON.stringify([...encodeWire('rpc', { network: 'leofcoin:pq', chainId: PQ_CHAIN_ID, testnet: true, ready: true, amount: '10' })])}),
          { headers: { 'Content-Type': ${JSON.stringify(BINARY_CONTENT_TYPE)} } });
      }
      return originalFaucetFetch(url, options);
    };
    shell.wallet = { ...unlocked, selectedAccount: '${pqAddress(first)}' };
    await shell.rendered; shell.shadowRoot.querySelector('a[data-route="faucet"]').click()`)
  await waitFor(`shell.currentRoute === 'faucet' && shell.shadowRoot.querySelector('faucet-view')?.shadowRoot?.querySelector('testnet-faucet')?.info?.ready`)
  assert.equal(await evaluate(`location.hash`), '#!/faucet')
  assert.equal(await evaluate(`shell.shadowRoot.querySelector('faucet-view').shadowRoot.querySelector('testnet-faucet').address`), encodePqPaymentAddress(first))
  await evaluate(`shell.wallet = { ...shell.wallet, selectedAccount: '${pqAddress(second)}' }`)
  await waitFor(`shell.shadowRoot.querySelector('faucet-view').shadowRoot.querySelector('testnet-faucet').address === '${encodePqPaymentAddress(second)}'`)
  for (const width of [1280, 320]) {
    await resize(width)
    assert.equal(await evaluate(`(() => { const view = shell.shadowRoot.querySelector('faucet-view'); return view.scrollWidth <= view.clientWidth })()`), true)
  }
  await evaluate(`const view = shell.shadowRoot.querySelector('faucet-view'); view.wallet = undefined; await view.updateComplete`)
  assert.equal(await evaluate(`shell.shadowRoot.querySelector('faucet-view').shadowRoot.querySelector('testnet-faucet') === null`), true)
  await evaluate(`await shell.select('wallet');
    localStorage.setItem('leofcoin:selected-network:v2', 'mainnet');
    shell.selectedNetworkKey = 'mainnet'; await shell.rendered;
    globalThis.readsBeforeMainnet = faucetReads;
    location.hash = '#!/faucet'`)
  await waitFor(`location.hash === '#!/wallet' && shell.currentRoute === 'wallet'`)
  assert.equal(await evaluate(`shell.shadowRoot.querySelector('a[data-route="faucet"]') === null`), true)
  await evaluate(`globalThis.mainnetFaucet = document.createElement('faucet-view');
    mainnetFaucet.wallet = shell.wallet; document.body.append(mainnetFaucet); await mainnetFaucet.updateComplete`)
  assert.equal(await evaluate(`mainnetFaucet.shadowRoot.querySelector('testnet-faucet') === null`), true)
  assert.equal(await evaluate(`faucetReads === readsBeforeMainnet`), true)
  assert.deepEqual(errors, [])
})

test('adds and selects a second wallet account without restarting the node', {
  skip: !runShellUiTests, timeout: 30000
}, async t => {
  const { default: generateAccount } = await import('@leofcoin/generate-account')
  const password = 'isolated-multiple-accounts-test'
  const wallet = await generateAccount(password, 'leofcoin:peach')
  const { evaluate, waitFor, errors } = await createShellFixture(t)
  await evaluate(`globalThis.accountData = new Map(Object.entries({
      identity: JSON.stringify(${JSON.stringify(wallet.identity)}), accounts: JSON.stringify(${JSON.stringify(wallet.accounts)}),
      selectedAccount: ${JSON.stringify(wallet.accounts[0][1])}, selectedAccountIndex: '0'
    }));
    globalThis.walletStore = { has: async key => accountData.has(key),
      get: async key => new TextEncoder().encode(accountData.get(key)),
      put: async (key, value) => accountData.set(key, value) };
    globalThis.accountLogin = document.createElement('login-screen'); document.body.append(accountLogin);
    globalThis.nodeStarts = 0; accountLogin.loadChain = async () => { nodeStarts++ };
    void accountLogin.requestLogin(true); true`)
  await waitFor(`accountLogin.shown && accountLogin.shadowRoot.querySelector('[data-route-action="login"]')`)
  await evaluate(`accountLogin.shadowRoot.querySelector('.wallet-password').value = ${JSON.stringify(password)};
    accountLogin.shadowRoot.querySelector('[data-route-action="login"]').click(); true`)
  await waitFor(`!accountLogin.busy && !accountLogin.shown && nodeStarts === 1`)
  await evaluate(`location.hash = '#!/identity/accounts'; true`)
  await waitFor(`shell.shadowRoot.querySelector('identity-view')?.shadowRoot?.querySelector('identity-accounts')?.shadowRoot?.querySelector('[name="account-name"]')`)
  await evaluate(`globalThis.accountPage = shell.shadowRoot.querySelector('identity-view').shadowRoot.querySelector('identity-accounts');
    accountPage.shadowRoot.querySelector('[name="account-name"]').value = 'Savings';
    accountPage.shadowRoot.querySelector('form').requestSubmit(); true`)
  await waitFor(`!accountPage.adding && (accountPage.message || accountPage.error)`)
  assert.equal(await evaluate('accountPage.error'), '')
  assert.equal(await evaluate('shell.wallet.accounts.length'), 2)
  assert.equal(await evaluate(`JSON.parse(accountData.get('accounts'))[1][0]`), 'Savings')
  assert.equal(await evaluate('nodeStarts'), 1)
  await evaluate(`globalThis.accountMenu = shell.shadowRoot.querySelector('account-select');
    accountMenu.shadowRoot.querySelector('.trigger').click(); true`)
  await waitFor(`accountMenu.shadowRoot.querySelectorAll('.account .option').length === 2`)
  await evaluate(`accountMenu.shadowRoot.querySelectorAll('.account .option')[1].click(); true`)
  await waitFor(`shell.wallet.selectedAccountIndex === 1 && accountData.get('selectedAccountIndex') === '1'`)
  assert.equal(await evaluate(`shell.wallet.selectedAccount === shell.wallet.accounts[1][1]`), true)
  assert.equal(await evaluate(`(await identityController.signer(shell.wallet.selectedAccount)) !== undefined`), true)
  assert.equal(await evaluate('nodeStarts'), 1)
  assert.deepEqual(errors, [])
})

test('identity refresh covers every subview, account copying, export and reduced motion', {
  skip: !runShellUiTests, timeout: 30000
}, async t => {
  const { evaluate, waitFor, resize, call, errors } = await createShellFixture(t)
  await call('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'no-preference' }] })
  await evaluate(`location.hash = '#!/identity/dashboard'`)
  await waitFor(`shell.shadowRoot.querySelector('identity-view')?.shadowRoot?.querySelector('identity-dashboard')?.shadowRoot?.querySelector('.hero')`)
  await evaluate(`globalThis.identityView = shell.shadowRoot.querySelector('identity-view');
    globalThis.identityPage = identityView.shadowRoot.querySelector('identity-dashboard'); undefined`)
  assert.equal(await evaluate(`identityPage.shadowRoot.querySelector('.metric strong').textContent`), '1')
  assert.equal(await evaluate(`identityPage.shadowRoot.querySelectorAll('.metric strong')[1].textContent`), '1')
  assert.equal(await evaluate(`getComputedStyle(identityPage.shadowRoot.querySelector('.spark')).animationName !== 'none'`), true)
  await evaluate(`identityPage.shadowRoot.querySelector('a[href="#!/identity/accounts"]').click()`)
  await waitFor(`identityView.selectedRoute === 'accounts' && identityView.shadowRoot.querySelector('identity-accounts')?.shadowRoot?.querySelector('details')`)
  await evaluate(`globalThis.accountPage = identityView.shadowRoot.querySelector('identity-accounts');
    accountPage.shadowRoot.querySelector('summary').click();
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: {
      writeText: async address => { globalThis.copiedIdentityAddress = address }
    } }); undefined`)
  assert.equal(await evaluate(`accountPage.shadowRoot.querySelector('details').open`), true)
  await evaluate(`accountPage.shadowRoot.querySelector('button').click()`)
  await waitFor(`accountPage.message === 'Address copied.'`)
  assert.equal(await evaluate(`copiedIdentityAddress === shell.wallet.accounts[0][1]`), true)
  await evaluate(`navigator.clipboard.writeText = async () => { throw new Error('Clipboard denied') };
    accountPage.shadowRoot.querySelector('button').click()`)
  await waitFor(`accountPage.shadowRoot.querySelector('[role="alert"]')`)
  assert.match(await evaluate(`accountPage.error`), /Clipboard denied/)
  await evaluate(`globalThis.exportReads = 0; globalThis.exportShows = 0;
    shell.requestWalletPassword = async () => 'backup-password';
    globalThis.identityController = { export: () => { exportReads++; return new Promise(resolve => { globalThis.resolveBackup = resolve }) } };
    shell.showExport = (qr, exported) => { exportShows++; globalThis.exportedBackup = exported; globalThis.backupQR = qr };
    location.hash = '#!/identity/actions'`)
  await waitFor(`identityView.shadowRoot.querySelector('identity-actions')?.shadowRoot?.querySelector('button')`)
  await evaluate(`globalThis.backupPage = identityView.shadowRoot.querySelector('identity-actions');
    backupPage.shadowRoot.querySelector('button').click(); backupPage.shadowRoot.querySelector('button').click()`)
  await waitFor(`backupPage.exporting && globalThis.resolveBackup`)
  assert.equal(await evaluate(`exportReads`), 1)
  assert.equal(await evaluate(`backupPage.shadowRoot.querySelector('button').disabled`), true)
  await evaluate(`resolveBackup('encrypted-backup-fixture')`)
  await waitFor(`!backupPage.exporting && exportShows === 1`)
  assert.equal(await evaluate(`exportedBackup`), 'encrypted-backup-fixture')
  assert.match(await evaluate(`backupQR`), /^data:image\/png;base64,/)
  await evaluate(`identityController.export = async () => { throw new Error('Export failed') };
    backupPage.shadowRoot.querySelector('button').click()`)
  await waitFor(`backupPage.shadowRoot.querySelector('[role="alert"]')`)
  assert.match(await evaluate(`backupPage.error`), /Export failed/)
  assert.equal(await evaluate(`backupPage.shadowRoot.querySelector('button').disabled`), false)
  await call('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] })
  for (const route of ['dashboard', 'accounts', 'account', 'actions']) {
    await evaluate(`location.hash = '#!/identity/${route}'`)
    await waitFor(`identityView.selectedRoute === '${route}' && identityView.shadowRoot.querySelector('identity-${route}')?.shadowRoot?.querySelector('.hero')`)
    await evaluate(`globalThis.activeIdentityPage = identityView.shadowRoot.querySelector('identity-${route}'); undefined`)
    assert.equal(await evaluate(`activeIdentityPage.shadowRoot.querySelector('.hero-art rect').namespaceURI`), 'http://www.w3.org/2000/svg')
    assert.equal(await evaluate(`getComputedStyle(activeIdentityPage.shadowRoot.querySelector('.spark')).animationName`), 'none')
    assert.equal(await evaluate(`getComputedStyle(activeIdentityPage.shadowRoot.querySelector('.card')).animationName`), 'none')
    if (route === 'account')
      assert.equal(await evaluate(`activeIdentityPage.shadowRoot.querySelector('details').open`), true)
    for (const width of [1280, 390, 320]) {
      await resize(width)
      assert.equal(await evaluate(`activeIdentityPage.scrollWidth <= activeIdentityPage.clientWidth`), true, `${route} overflow at ${width}`)
      assert.equal(await evaluate(`identityView.shadowRoot.querySelector('nav').getBoundingClientRect().right <= innerWidth`), true)
    }
  }
  await evaluate(`identityView.accounts = []; await identityView.select('accounts')`)
  await waitFor(`identityView.shadowRoot.querySelector('identity-accounts')?.shadowRoot?.querySelector('.empty')`)
  assert.equal(await evaluate(`identityView.shadowRoot.querySelector('identity-accounts') === accountPage`), true)
  await evaluate(`await identityView.select('dashboard')`)
  await waitFor(`identityView.shadowRoot.querySelector('identity-dashboard')?.shadowRoot?.querySelector('.empty')`)
  assert.deepEqual(errors, [])
})

test('validator refresh shows registry, explicit participation, failures and responsive motion', {
  skip: !runShellUiTests, timeout: 30000
}, async t => {
  const { evaluate, waitFor, resize, call, errors } = await createShellFixture(t)
  await evaluate(`globalThis.participationCalls = 0; globalThis.lookupReads = 0;
    globalThis.validatorAddresses = [shell.wallet.selectedAccount, 'another-validator-address'];
    client.lookup = async () => { lookupReads++; return { address: 'validator-contract' } };
    client.staticCall = async () => validatorAddresses;
    client.selectedAccount = async () => shell.wallet.selectedAccount;
    client.participate = async () => { participationCalls++; return false };
    location.hash = '#!/validator'`)
  await waitFor(`shell.shadowRoot.querySelector('validator-view')?.loaded`)
  await evaluate(`globalThis.validatorPage = shell.shadowRoot.querySelector('validator-view'); undefined`)
  assert.equal(await evaluate(`participationCalls`), 0)
  assert.equal(await evaluate(`validatorPage.shadowRoot.querySelector('.hero-art path').namespaceURI`), 'http://www.w3.org/2000/svg')
  assert.equal(await evaluate(`validatorPage.shadowRoot.querySelector('.metric strong').textContent.trim()`), '2')
  assert.equal(await evaluate(`validatorPage.shadowRoot.querySelectorAll('.metric strong')[1].textContent.trim()`), 'Registered')
  await evaluate(`validatorPage.shadowRoot.querySelector('input').value = 'another';
    validatorPage.shadowRoot.querySelector('input').dispatchEvent(new Event('input'))`)
  await waitFor(`validatorPage.query === 'another'`)
  assert.equal(await evaluate(`validatorPage.shadowRoot.querySelectorAll('details').length`), 2)
  await evaluate(`Object.defineProperty(navigator, 'clipboard', { configurable: true, value: {
    writeText: async address => { globalThis.copiedValidatorAddress = address }
  } });
    validatorPage.shadowRoot.querySelector('details summary').click();
    validatorPage.shadowRoot.querySelector('details button').click()`)
  await waitFor(`validatorPage.message === 'Validator address copied.'`)
  assert.equal(await evaluate(`copiedValidatorAddress`), 'another-validator-address')
  await evaluate(`validatorPage.shadowRoot.querySelector('input').value = 'nothing';
    validatorPage.shadowRoot.querySelector('input').dispatchEvent(new Event('input'))`)
  await waitFor(`validatorPage.shadowRoot.textContent.includes('No matching validators.')`)
  await evaluate(`window.confirm = () => false; validatorPage.shadowRoot.querySelector('button').click()`)
  assert.equal(await evaluate(`participationCalls`), 0)
  await evaluate(`window.confirm = () => true;
    client.participate = () => { participationCalls++; return new Promise(resolve => { globalThis.resolveParticipation = resolve }) };
    validatorPage.shadowRoot.querySelector('button').click();
    validatorPage.shadowRoot.querySelector('button').click()`)
  await waitFor(`globalThis.resolveParticipation && validatorPage.participating`)
  assert.equal(await evaluate(`participationCalls`), 1)
  assert.equal(await evaluate(`validatorPage.shadowRoot.querySelector('button').disabled`), true)
  await evaluate(`resolveParticipation(false)`)
  await waitFor(`!validatorPage.participating && validatorPage.message.includes('Registration submitted')`)
  await evaluate(`client.participate = async () => { participationCalls++; return true };
    validatorPage.shadowRoot.querySelector('button').click()`)
  await waitFor(`!validatorPage.participating && validatorPage.message.includes('Participation enabled')`)
  await evaluate(`client.participate = async () => { throw new Error('Insufficient stake') };
    validatorPage.shadowRoot.querySelector('button').click()`)
  await waitFor(`validatorPage.shadowRoot.querySelector('[role="alert"]')`)
  assert.match(await evaluate(`validatorPage.error`), /Insufficient stake/)
  await evaluate(`client.participate = async () => undefined;
    validatorPage.shadowRoot.querySelector('button').click()`)
  await waitFor(`validatorPage.error.includes('unknown participation status')`)
  await evaluate(`client.staticCall = async () => ({ invalid: true }); await validatorPage.refresh()`)
  assert.match(await evaluate(`validatorPage.error`), /invalid validator list/)
  await evaluate(`client.staticCall = async () => []; await validatorPage.refresh()`)
  await waitFor(`validatorPage.shadowRoot.querySelector('.empty')`)
  assert.equal(await evaluate(`validatorPage.shadowRoot.querySelectorAll('.metric strong')[1].textContent.trim()`), 'Not registered')
  await evaluate(`client.staticCall = async () => validatorAddresses; await validatorPage.refresh()`)
  await call('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] })
  assert.equal(await evaluate(`getComputedStyle(validatorPage.shadowRoot.querySelector('.spark')).animationName`), 'none')
  for (const width of [1280, 390, 320]) {
    await resize(width)
    assert.equal(await evaluate(`validatorPage.scrollWidth <= validatorPage.clientWidth`), true, `validator overflow at ${width}`)
  }
  await evaluate(`client.staticCall = async () => { throw new Error('Registry unavailable') }; await validatorPage.refresh()`)
  assert.match(await evaluate(`validatorPage.error`), /Registry unavailable/)
  assert.deepEqual(errors, [])
})

test('explorer dashboard wires holder rankings and responsive activity cards', {
  skip: !runShellUiTests, timeout: 30000
}, async t => {
  const { evaluate, waitFor, resize, errors } = await createShellFixture(t)
  const { default: systemAddresses } = await import('@leofcoin/addresses')
  const { createChainIdentity } = await import('@leofcoin/lib/chain-identity')
  const explorerIdentity = await createChainIdentity('leofcoin:peach', systemAddresses)
  await evaluate(`globalThis.fixtureClient = client;
    globalThis.balanceReads = 0;
    chain.getChainIdentity = async () => (${JSON.stringify(explorerIdentity)});
    globalThis.client = {
      lookup: async name => ({ address: name === 'LeofcoinContractFactory' ? ${JSON.stringify(systemAddresses.nameService)} : ${JSON.stringify(systemAddresses.validators)} }),
      staticCall: async (address, method, params = []) => {
        if (!Array.isArray(params)) throw new Error('Invalid read-only contract query');
        if (method === 'totalContracts' && address !== ${JSON.stringify(systemAddresses.contractFactory)})
          throw new Error('ContractFactory query reached the wrong contract');
        return method === 'validators' ? [] : 0;
      },
      nativeTransfers: async () => 0, nativeBurns: async () => 0, nativeMints: async () => 0,
      nativeCalls: async () => 0, totalContracts: async () => 0, lastBlockHeight: async () => 0,
      totalTransactions: async () => 0, totalSize: async () => 0,
      transactionsInPool: async () => 0, transactionPoolSize: async () => 0,
      peers: async () => [], blocks: async amount => { if (amount !== -128) throw new Error('Unbounded read'); return [] },
      balances: async () => { balanceReads++; return { Alice: 2000000000000000000n, Bob: 1000000000000000000n } },
      pubsub: fixtureClient.pubsub || pubsub
    };
    await import('/explorer-dashboard.js');
    pubsub.publish('node:ready', true);
    globalThis.rankDashboard = document.createElement('explorer-dashboard');
    rankDashboard.nodeStarted = true;
    rankDashboard.isNodeReady = true;
    shell.shadowRoot.querySelector('#main-content').replaceChildren(rankDashboard);
    undefined`)
  await waitFor(`rankDashboard.dashboardError || rankDashboard.shadowRoot.querySelector('explorer-dashboard-rankings')?.shadowRoot?.querySelector('ol')`)
  assert.equal(await evaluate('rankDashboard.dashboardError'), '', 'dashboard contract parameters must use the read-only array schema')
  assert.equal(await evaluate(`balanceReads`), 1)
  await evaluate(`globalThis.rankCards = rankDashboard.shadowRoot.querySelector('explorer-dashboard-rankings'); undefined`)
  assert.equal(await evaluate(`rankCards.shadowRoot.querySelector('ol li .address').textContent`), 'Alice')
  assert.match(await evaluate(`rankCards.shadowRoot.querySelector('ol li strong').textContent`), /^2(?:\.0+)? LFC$/)
  assert.equal(await evaluate(`rankCards.shadowRoot.textContent.includes('No contract calls in this sample.')`), true)
  await evaluate(`rankCards.activity = {
    blocks: 128, start: 10, end: 137,
    contracts: [{ address: 'TokenContract', count: 12, callers: 3 }],
    addresses: [{ address: 'Alice', count: 7 }]
  }; await rankCards.updateComplete`)
  assert.equal(await evaluate(`rankCards.shadowRoot.textContent.includes('128 sampled blocks')`), true)
  assert.equal(await evaluate(`rankCards.shadowRoot.textContent.includes('12 calls')`), true)
  await evaluate(`rankCards.holders = { total: 1, holders: [{
    address: 'YTqyQkkaMKMTShz7LQh8XdxdZ2GPsXkd1bYHpqQWEF7tQy12345678',
    balance: 5000226027397260273972572n, share: 100
  }] }; await rankCards.updateComplete`)
  assert.equal(await evaluate(`rankCards.shadowRoot.querySelector('ol li strong').textContent`), '5,000,226.0273… LFC')
  assert.equal(await evaluate(`rankCards.shadowRoot.querySelector('ol li strong').title`), '5000226.027397260273972572 LFC')
  assert.equal(await evaluate(`rankCards.shadowRoot.querySelector('ol li .address').textContent.length <= 22`), true)
  await evaluate(`globalThis.alignmentCharts = document.createElement('explorer-dashboard-charts');
    rankCards.before(alignmentCharts); undefined`)
  for (const width of [1600, 1280, 390]) {
    await resize(width)
    await evaluate(`new Promise(requestAnimationFrame)`)
    assert.equal(await evaluate(`rankCards.scrollWidth <= rankCards.clientWidth`), true)
    assert.equal(await evaluate(`(() => {
      const ranks = rankCards.shadowRoot.querySelector('.rankings').getBoundingClientRect();
      const charts = alignmentCharts.getBoundingClientRect();
      const padding = parseFloat(getComputedStyle(alignmentCharts).paddingLeft);
      return Math.abs(ranks.left - charts.left - padding) < 1 &&
        Math.abs(ranks.right - charts.right + padding) < 1;
    })()`), true, `Ranking cards must align with chart content at ${width}px`)
  }
  await evaluate(`alignmentCharts.remove()`)
  await evaluate(`client.balances = async () => { throw new Error('Balance lookup failed') }; await rankDashboard.updateInfo()`)
  await waitFor(`rankCards.shadowRoot.querySelector('[role="alert"]')`)
  assert.equal(await evaluate(`rankCards.shadowRoot.querySelector('[role="alert"]').textContent.includes('Balance lookup failed')`), true)
  assert.deepEqual(errors, [])
})

test('explorer block details show encoded size, transactions, recovery and latest selection', {
  skip: !runShellUiTests, timeout: 30000
}, async t => {
  const { BlockMessage } = await import('@leofcoin/messages')
  const block = {
    index: 594n, previousHash: 'previous-block-hash', timestamp: Date.now(),
    fees: 123456789012345678n, reward: 2000000000000000000n,
    producer: 'producer-address', producerProof: '', protocolVersion: '1',
    validators: [{ address: 'validator-address', reward: 2000000000000000000n }],
    transactions: [{
      from: 'sender-address', to: 'contract-address', method: 'transfer',
      params: ['recipient-address', '100'], timestamp: Date.now(), signature: ''
    }]
  }
  const encoded = new BlockMessage(block).encode()
  const empty = new BlockMessage({ ...block, index: 0n, previousHash: '', transactions: [], validators: [] }).encode()
  const blockHash = await new BlockMessage(encoded).hash()
  const emptyHash = await new BlockMessage(empty).hash()
  const { evaluate, waitFor, resize, errors, call } = await createShellFixture(t)
  const { result } = await call('Runtime.evaluate', { expression: 'globalThis' })
  const { exceptionDetails } = await call('Runtime.callFunctionOn', {
    objectId: result.objectId,
    functionDeclaration: `function (block, empty, hash, emptyHash) {
      this.blockBytes = new Uint8Array(block)
      this.emptyBlockBytes = new Uint8Array(empty)
      this.fixtureHash = hash
      this.emptyFixtureHash = emptyHash
    }`,
    arguments: [[...encoded], [...empty], blockHash, emptyHash].map(value => ({ value }))
  })
  assert.equal(exceptionDetails, undefined)
  await evaluate(`globalThis.peernet = { get: async () => blockBytes };
    await import('/explorer-block.js');
    globalThis.blockPage = document.createElement('explorer-block');
    shell.shadowRoot.querySelector('#main-content').replaceChildren(blockPage);
    blockPage.selected = fixtureHash; undefined`)
  await waitFor(`blockPage.block && blockPage.shadowRoot.querySelector('table')`)
  assert.equal(await evaluate(`blockPage.shadowRoot.querySelector('h1').textContent`), 'Block #594')
  assert.equal(await evaluate(`blockPage.size`), encoded.byteLength)
  assert.equal(await evaluate(`blockPage.shadowRoot.querySelector('tbody tr').textContent.includes('transfer')`), true)
  assert.equal(await evaluate(`blockPage.shadowRoot.querySelector('tbody tr').textContent.includes('sender-address')`), true)
  assert.equal(await evaluate(`blockPage.shadowRoot.querySelectorAll('.metrics article').length`), 6)
  assert.equal(await evaluate(`blockPage.shadowRoot.textContent.includes('fees burnt')`), false)
  assert.equal(await evaluate(`blockPage.shadowRoot.querySelector('nav a:last-child').getAttribute('href')`),
    '#!/explorer/block?selected=previous-block-hash')
  await evaluate(`Object.defineProperty(navigator, 'clipboard', { configurable: true, value: {
    writeText: async value => { globalThis.copiedBlockValue = value }
  } });
  blockPage.shadowRoot.querySelector('[aria-label="Copy block hash"]').click()`)
  await waitFor(`blockPage.copyStatus === 'Block hash copied.'`)
  assert.equal(await evaluate(`copiedBlockValue === blockPage.hash`), true)
  await evaluate(`navigator.clipboard.writeText = async () => { throw new Error('Permission denied') };
    blockPage.shadowRoot.querySelector('[aria-label="Copy block hash"]').click()`)
  await waitFor(`blockPage.copyStatus.includes('Permission denied')`)
  for (const width of [1280, 390, 320]) {
    await resize(width)
    assert.equal(await evaluate(`blockPage.scrollWidth <= blockPage.clientWidth`), true,
      `Block details overflow at ${width}px`)
  }
  await evaluate(`peernet.get = async () => undefined; blockPage.selected = 'missing-block'`)
  await waitFor(`blockPage.shadowRoot.querySelector('[role="alert"]')`)
  assert.equal(await evaluate(`blockPage.shadowRoot.textContent.includes('Block not found.')`), true)
  await evaluate(`peernet.get = async () => { throw new Error('Peer unavailable') }; blockPage.selected = 'failed-block'`)
  await waitFor(`blockPage.error === 'Peer unavailable' && blockPage.shadowRoot.querySelector('[role="alert"]')`)
  assert.equal(await evaluate(`blockPage.shadowRoot.textContent.includes('Peer unavailable')`), true)
  await evaluate(`peernet.get = async () => undefined; blockPage.selected = emptyFixtureHash`)
  await waitFor(`blockPage.error === 'Block not found.'`)
  await evaluate(`peernet.get = async () => emptyBlockBytes;
    blockPage.shadowRoot.querySelector('[role="alert"] button').click()`)
  await waitFor(`blockPage.block && blockPage.shadowRoot.textContent.includes('No transactions')`)
  assert.equal(await evaluate(`blockPage.shadowRoot.querySelectorAll('nav a').length`), 1)
  assert.equal(await evaluate(`blockPage.shadowRoot.textContent.includes('No validators recorded')`), true)
  await evaluate(`peernet.get = hash => hash === 'slow' ? new Promise(resolve => { globalThis.resolveSlowBlock = resolve })
    : Promise.resolve(blockBytes); blockPage.selected = 'slow'`)
  await waitFor(`globalThis.resolveSlowBlock`)
  await evaluate(`blockPage.selected = fixtureHash`)
  await waitFor(`blockPage.block && blockPage.shadowRoot.querySelector('h1').textContent === 'Block #594'`)
  await evaluate(`resolveSlowBlock(emptyBlockBytes); new Promise(resolve => setTimeout(resolve, 50))`)
  assert.equal(await evaluate(`blockPage.shadowRoot.querySelector('h1').textContent`), 'Block #594')
  assert.deepEqual(errors, [])
})

test('node activity dashboard shows real observed traffic, filters and sync status', {
  skip: !runShellUiTests, timeout: 30000
}, async t => {
  const { evaluate, waitFor, resize, errors } = await createShellFixture(t)
  await evaluate(`shell.shadowRoot.querySelector('a[data-route="stats"]').click()`)
  await waitFor(`shell.currentRoute === 'stats' && shell.shadowRoot.querySelector('stats-view')?.shadowRoot`)
  assert.equal(await evaluate(`location.hash`), '#!/stats')
  await evaluate(`globalThis.activity = shell.shadowRoot.querySelector('stats-view');
    globalThis.requestResult = Promise.resolve(new Uint8Array(7));
    globalThis.peernet = {
      connections: { 'activity-peer': { id: 'activity-peer', version: '0.4.0', connected: true, request: () => requestResult } },
      _protoHandler: message => message,
      sendMessage: () => Promise.resolve('id')
    }; undefined`)
  await waitFor(`activity.nodeStatus.peers.includes('activity-peer')`)
  await evaluate(`activity.shadowRoot.querySelectorAll('button')[1].click();
    peernet.connections['activity-peer'].request(new Uint8Array(4));
    peernet._protoHandler({ proto: { name: 'peernet-data', encoded: new Uint8Array(9) } }, { id: 'activity-peer' }, 'activity-peer');
    peernet.sendMessage({ id: 'activity-peer' }, 'id', new Uint8Array(5));
    fetch('/not-an-endpoint?token=do-not-retain')`)
  await waitFor(`activity.snapshot.totals.outgoing >= 3 && activity.snapshot.totals.errors >= 1`)
  assert.equal(await evaluate(`activity.snapshot.events.some(event => event.transport === 'HTTP' && event.outcome === 'error')`), true)
  assert.equal(await evaluate(`activity.shadowRoot.textContent.includes('do-not-retain')`), false)
  await evaluate(`activity.shadowRoot.querySelector('[aria-label="Traffic transport"]').value = 'P2P';
    activity.shadowRoot.querySelector('[aria-label="Traffic transport"]').dispatchEvent(new Event('change'))`)
  await waitFor(`activity.transport === 'P2P'`)
  assert.equal(await evaluate(`Array.from(activity.shadowRoot.querySelectorAll('tbody tr')).every(row => row.cells[2].textContent === 'P2P')`), true)
  await evaluate(`activity.shadowRoot.querySelector('[aria-label="Traffic direction"]').value = 'in';
    activity.shadowRoot.querySelector('[aria-label="Traffic direction"]').dispatchEvent(new Event('change'))`)
  await waitFor(`activity.direction === 'in'`)
  assert.equal(await evaluate(`activity.shadowRoot.querySelectorAll('tbody tr').length`), 2)
  await evaluate(`activity.shadowRoot.querySelectorAll('button')[0].click()`)
  await waitFor(`activity.paused`)
  const count = await evaluate(`activity.snapshot.totals.incoming`)
  await evaluate(`peernet._protoHandler({ proto: { name: 'peernet-data', encoded: new Uint8Array(9) } }, {}, 'activity-peer')`)
  await new Promise((resolve) => setTimeout(resolve, 1100))
  assert.equal(await evaluate(`activity.snapshot.totals.incoming`), count)
  await evaluate(`activity.shadowRoot.querySelectorAll('button')[0].click()`)
  await waitFor(`activity.snapshot.totals.incoming > ${count}`)
  await evaluate(`chain.lastBlock = Promise.resolve({ index: 150 });
    pubsub.publish('sync-progress', { startIndex: 100, localIndex: 150, targetIndex: 200 });
    chain.state.sync = 'syncing'`)
  await waitFor(`activity.nodeStatus.progress === 50 && activity.nodeStatus.local === 150`)
  assert.equal(await evaluate(`activity.shadowRoot.querySelector('progress').value`), 50)
  await resize(390)
  assert.equal(await evaluate(`activity.scrollWidth <= activity.clientWidth`), true)
  await evaluate(`activity.shadowRoot.querySelectorAll('button')[1].click()`)
  await waitFor(`activity.snapshot.events.length === 0`)
  assert.deepEqual(errors, [])
})

test('bottom status bar shows sync, peers and blocks across views and screen sizes', {
  skip: !runShellUiTests, timeout: 30000
}, async t => {
  const { evaluate, waitFor, resize, call, errors } = await createShellFixture(t)
  assert.equal(await evaluate(`shell.shadowRoot.querySelector('header .sync-status-pill') === null`), true)
  assert.equal(await evaluate(`shell.shadowRoot.querySelector('wallet-view').shadowRoot.querySelector('wallet-send').shadowRoot.querySelector('.network') === null`), true)
  await waitFor(`shell.connectedPeers === 1 && shell.isNodeReady`)
  await evaluate(`shell.chainId = 'lfc:fixture-chain-id'; await shell.rendered`)
  assert.equal(await evaluate(`shell.shadowRoot.querySelector('.extra-nav-rail').textContent.includes('Chain ID')`), false)
  assert.equal(await evaluate(`shell.shadowRoot.querySelector('.extra-nav-rail code') === null`), true)
  assert.equal(await evaluate(`shell.shadowRoot.querySelector('.node-status-bar').textContent.includes('Node synced')`), true)
  await evaluate(`chain.lastBlock = Promise.resolve({ index: 123 }); shell.lastBlockIndex = 123; await shell.rendered`)
  assert.equal(await evaluate(`shell.shadowRoot.querySelector('.block-status').textContent`), '#123')
  await evaluate(`shell.shadowRoot.querySelector('.node-status-bar button').click()`)
  await waitFor(`shell.shadowRoot.querySelector('sync-info')?.open`)
  await evaluate(`shell.shadowRoot.querySelector('sync-info').dispatchEvent(new CustomEvent('sync-info-close'))`)
  await waitFor(`!shell.syncInfoOpen`)
  await evaluate(`chain.state.sync = 'syncing'; shell.syncTargetIndex = 200; shell.syncStartIndex = 100`)
  await waitFor(`!shell.isNodeReady && shell.syncLabel === 'Syncing 23%'`)
  await evaluate(`peernet.connections.fixture.connected = false`)
  await waitFor(`shell.connectedPeers === 0 && shell.syncLabel === 'Waiting for peers'`)
  await evaluate(`shell.nodeStartError = 'Fixture node failed'; await shell.rendered`)
  assert.equal(await evaluate(`shell.shadowRoot.querySelector('.sync-status-pill').dataset.state`), 'error')
  await evaluate(`shell.nodeStartError = ''; shell.nodeStarted = false; await shell.rendered`)
  await waitFor(`shell.syncLabel === 'Wallet locked'`)
  await evaluate(`await shell.select('address-book')`)
  for (const width of [1280, 390, 320]) {
    await resize(width)
    await call('Runtime.evaluate', { expression: 'new Promise(requestAnimationFrame)', awaitPromise: true })
    assert.equal(await evaluate(`(() => {
      const bar = shell.shadowRoot.querySelector('.node-status-bar')
      const rect = bar.getBoundingClientRect()
      const content = shell.shadowRoot.querySelector('#main-content').getBoundingClientRect()
      const drawer = shell.shadowRoot.querySelector('#app-navigation').getBoundingClientRect()
      return Math.abs(rect.left) < 1 && Math.abs(rect.right - innerWidth) < 1
        && Math.abs(rect.bottom - innerHeight) < 1
        && (!shell.isDesktop || drawer.bottom <= rect.top + 1)
        && content.bottom <= rect.top + 1 && bar.scrollWidth <= bar.clientWidth
    })()`), true, `status bar layout at ${width}px`)
  }
  await evaluate(`shell.shadowRoot.querySelector('.menu-toggle').click()`)
  await waitFor(`shell.drawerOpen`)
  assert.equal(await evaluate(`shell.shadowRoot.querySelector('.node-status-bar').inert`), true)
  await evaluate(`shell.shadowRoot.querySelector('.drawer-close').click()`)
  await waitFor(`!shell.drawerOpen`)
  assert.equal(await evaluate(`shell.shadowRoot.querySelector('.node-status-bar').inert`), false)
  assert.deepEqual(errors, [])
})

test('drawer address book CRUD and searchable recipient dialog', {
  skip: !runShellUiTests, timeout: 30000
}, async t => {
  const { evaluate, waitFor, resize, click, call, errors } = await createShellFixture(t)
  await evaluate(`globalThis.walletView = shell.shadowRoot.querySelector('wallet-view');
    globalThis.cachedSendView = walletView.shadowRoot.querySelector('wallet-send'); undefined`)
  const assertRecipientPicker = async () => {
    assert.equal(await evaluate(`(() => {
      const button = cachedSendView.shadowRoot.querySelector('.recipient-picker')
      const input = cachedSendView.shadowRoot.querySelector('#recipient-address')
      const buttonRect = button.getBoundingClientRect()
      const inputRect = input.getBoundingClientRect()
      return button.getAttribute('aria-label') === 'Choose from address book'
        && Boolean(button.querySelector('svg'))
        && buttonRect.width >= 44 && buttonRect.height >= 44
        && buttonRect.left > inputRect.left && buttonRect.right <= inputRect.right
        && buttonRect.top >= inputRect.top && buttonRect.bottom <= inputRect.bottom
        && parseFloat(getComputedStyle(input).paddingRight) >= buttonRect.width
    })()`), true)
  }
  await assertRecipientPicker()
  assert.equal(await evaluate(`cachedSendView.shadowRoot.querySelector('form') === null`), true)
  await evaluate(`cachedSendView.to = 'manual-address'; cachedSendView.amount = '1.25';
    shell.shadowRoot.querySelector('a[data-route="address-book"]').click()`)
  await waitFor(`shell.currentRoute === 'address-book' && shell.shadowRoot.querySelector('address-book-view')?.shadowRoot`)
  assert.equal(await evaluate(`location.hash`), '#!/address-book')
  assert.equal(await evaluate(`Boolean(shell.shadowRoot.querySelector('address-book-view').shadowRoot.querySelector('.hero-art[aria-hidden="true"]'))`), true)
  assert.equal(await evaluate(`shell.shadowRoot.querySelector('a[data-route="address-book"]').getAttribute('aria-current')`), 'page')
  await evaluate(`globalThis.book = shell.shadowRoot.querySelector('address-book-view');
    book.shadowRoot.querySelector('[aria-label="Contact name"]').value = 'Alice';
    book.shadowRoot.querySelector('[aria-label="Contact name"]').dispatchEvent(new Event('input'));
    Array.from(book.shadowRoot.querySelectorAll('button')).find(button => button.textContent === 'Use my address').click();
    await book.updateComplete;
    book.shadowRoot.querySelector('form').requestSubmit()`)
  await waitFor(`book.contacts.length === 1 && !book.saving`)
  assert.equal(await evaluate(`book.contacts[0].address === shell.wallet.selectedAccount`), true)
  await evaluate(`book.shadowRoot.querySelector('[aria-label="Rename Alice"]').click()`)
  await waitFor(`book.shadowRoot.querySelector('[aria-label="Rename contact"]')`)
  await evaluate(`book.shadowRoot.querySelector('[aria-label="Rename contact"]').value = 'Alice Wallet';
    book.shadowRoot.querySelector('[aria-label="Rename contact"]').dispatchEvent(new Event('input'));
    book.shadowRoot.querySelector('.contact form').requestSubmit()`)
  await waitFor(`book.contacts[0].name === 'Alice Wallet' && !book.editingAddress`)
  await evaluate(`shell.shadowRoot.querySelector('a[data-route="wallet"]').click()`)
  await waitFor(`shell.currentRoute === 'wallet' && walletView.shadowRoot.querySelector('wallet-send') === cachedSendView`)
  await click(`cachedSendView.shadowRoot.querySelector('[aria-haspopup="dialog"]')`)
  await waitFor(`cachedSendView.shadowRoot.querySelector('dialog').open && cachedSendView.contacts.length === 1`)
  await call('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] })
  assert.equal(await evaluate(`getComputedStyle(cachedSendView.shadowRoot.querySelector('dialog')).animationName`), 'none')
  await call('Emulation.setEmulatedMedia', { features: [] })
  assert.equal(await evaluate(`cachedSendView.shadowRoot.querySelector('dialog .contact-choice strong').textContent`), 'Alice Wallet')
  await evaluate(`cachedSendView.shadowRoot.querySelector('[aria-label="Search contacts"]').value = 'missing';
    cachedSendView.shadowRoot.querySelector('[aria-label="Search contacts"]').dispatchEvent(new Event('input'))`)
  await waitFor(`!cachedSendView.shadowRoot.querySelector('.contact-choice')`)
  await call('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 })
  await call('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 })
  await waitFor(`!cachedSendView.shadowRoot.querySelector('dialog').open`)
  assert.equal(await evaluate(`cachedSendView.to`), 'manual-address')
  assert.equal(await evaluate(`cachedSendView.shadowRoot.activeElement.getAttribute('aria-haspopup')`), 'dialog')
  await evaluate(`cachedSendView.shadowRoot.querySelector('[aria-haspopup="dialog"]').click()`)
  await waitFor(`cachedSendView.shadowRoot.querySelector('.contact-choice')`)
  await evaluate(`cachedSendView.shadowRoot.querySelector('.contact-choice').click()`)
  await waitFor(`!cachedSendView.shadowRoot.querySelector('dialog').open`)
  assert.equal(await evaluate(`cachedSendView.to === shell.wallet.selectedAccount`), true)
  assert.equal(await evaluate(`cachedSendView.amount`), '1.25')
  assert.equal(await evaluate(`cachedSendView.shadowRoot.activeElement.getAttribute('aria-label')`), 'Recipient address')

  await resize(390)
  await waitFor(`!shell.isDesktop`)
  await click(`shell.shadowRoot.querySelector('.menu-toggle')`)
  await waitFor(`shell.drawerOpen`)
  await click(`shell.shadowRoot.querySelector('a[data-route="address-book"]')`)
  await waitFor(`shell.currentRoute === 'address-book' && book.isConnected && !shell.drawerOpen`)
  assert.equal(await evaluate(`book.scrollWidth <= book.clientWidth`), true)
  await evaluate(`globalThis.savedConfirm = window.confirm;
    window.confirm = () => false;
    book.shadowRoot.querySelector('[aria-label="Remove Alice Wallet"]').click();
    window.confirm = savedConfirm`)
  assert.equal(await evaluate(`book.contacts.length`), 1)
  await evaluate(`window.confirm = () => true;
    book.shadowRoot.querySelector('[aria-label="Remove Alice Wallet"]').click();
    window.confirm = savedConfirm`)
  await waitFor(`book.contacts.length === 0`)
  await click(`shell.shadowRoot.querySelector('.menu-toggle')`)
  await waitFor(`shell.drawerOpen`)
  await click(`shell.shadowRoot.querySelector('a[data-route="wallet"]')`)
  await waitFor(`shell.currentRoute === 'wallet' && cachedSendView.isConnected && !shell.drawerOpen`)
  await assertRecipientPicker()
  await click(`cachedSendView.shadowRoot.querySelector('[aria-haspopup="dialog"]')`)
  await waitFor(`cachedSendView.shadowRoot.querySelector('dialog').open && cachedSendView.contacts.length === 0`)
  assert.equal(await evaluate(`cachedSendView.shadowRoot.querySelector('dialog').textContent.includes('No saved contacts yet')`), true)
  assert.equal(await evaluate(`cachedSendView.shadowRoot.querySelector('dialog').getBoundingClientRect().right <= innerWidth`), true)
  await evaluate(`cachedSendView.shadowRoot.querySelector('dialog a').click()`)
  await waitFor(`shell.currentRoute === 'address-book' && !cachedSendView.shadowRoot.querySelector('dialog').open`)
  assert.deepEqual(errors, [])
})

test('H3 explorer displays bare digests, copies searchable hashes and retains canonical routes at phone and desktop sizes', {
  skip: !runShellUiTests, timeout: 30000
}, async t => {
  const { evaluate, waitFor, resize, errors, call } = await createShellFixture(t)
  const blockDigest = 'ab'.repeat(64), txDigest = 'cd'.repeat(64), previousDigest = 'ef'.repeat(64)
  const prefix = 'lfc-pq-research-h3:'
  const blockHash = prefix+'block:'+blockDigest, txHash=prefix+'transaction:'+txDigest
  await evaluate(`localStorage.setItem('leofcoin:selected-network:v2','h3');
    const address = 'lfc:' + 'A'.repeat(71);
    globalThis.fixtureH3Tx = {hash:${JSON.stringify(txHash)},size:384,transaction:{from:address,to:address,method:'transfer',params:[address,'4'],nonce:1,timestamp:Date.now()}};
    globalThis.fixtureH3Block = {hash:${JSON.stringify(blockHash)},index:1,previousHash:${JSON.stringify(prefix+'block:'+previousDigest)},timestamp:Date.now(),producer:address,validators:[{address,reward:0n}],transactions:[fixtureH3Tx.hash],size:600,fees:0n,reward:0n,loaded:true,protocolVersion:'h3'};
    chain.h3 = true; chain.nativeToken=address; chain.lastBlock=Promise.resolve(fixtureH3Block);
    chain.readH3Block = id => id===fixtureH3Block.hash ? fixtureH3Block : undefined;
    chain.readH3Transaction = id => id===fixtureH3Tx.hash ? fixtureH3Tx : undefined;
    chain.getBlocks = async (start,end) => start<=1 && end>1 ? [fixtureH3Block] : [];
    peernet.ledgerNetwork='leofcoin:pq-research-h3';
    Object.defineProperty(navigator,'clipboard',{configurable:true,value:{writeText: async value => globalThis.fixtureCopied=value}});
    location.hash='#!/explorer/blocks'; true`)
  await waitFor(`shell.shadowRoot.querySelector('explorer-view')?.shadowRoot?.querySelector('explorer-blocks')?.shadowRoot?.querySelector('tbody tr')`)
  await evaluate(`globalThis.explore=shell.shadowRoot.querySelector('explorer-view');globalThis.list=explore.shadowRoot.querySelector('explorer-blocks');true`)
  assert.equal(await evaluate(`list.shadowRoot.querySelector('.row-hash').title`),blockDigest)
  assert.equal(await evaluate(`list.shadowRoot.querySelector('.row-hash').textContent`),blockDigest.slice(0,8)+'…'+blockDigest.slice(-6))
  assert.equal(await evaluate(`new URLSearchParams(list.shadowRoot.querySelector('tbody a').getAttribute('href').split('?')[1]).get('selected')`),blockHash)
  for(const width of [1280,390]) {
    await resize(width)
    assert.equal(await evaluate(`list.scrollWidth<=list.clientWidth && explore.scrollWidth<=explore.clientWidth`),true)
    if(process.env.EXPLORER_SCREENSHOT_DIR) {
      const screenshot=await call('Page.captureScreenshot',{format:'png'})
      await writeFile(join(process.env.EXPLORER_SCREENSHOT_DIR,`explorer-block-list-${width}.png`),Buffer.from(screenshot.data,'base64'))
    }
  }
  await resize(1280)
  await evaluate(`list.shadowRoot.querySelector('tbody a').click();true`)
  await waitFor(`explore.shadowRoot.querySelector('explorer-block')?.block?.hash === fixtureH3Block.hash`)
  await evaluate(`globalThis.blockDetail=explore.shadowRoot.querySelector('explorer-block');true`)
  await waitFor(`blockDetail.shadowRoot.querySelector('tbody tr a')`)
  assert.equal(await evaluate(`blockDetail.shadowRoot.querySelector('.identifier code').textContent`),blockDigest)
  assert.equal(await evaluate(`blockDetail.shadowRoot.querySelector('.identifier code').title`),blockDigest)
  assert.equal(await evaluate(`blockDetail.shadowRoot.textContent.includes('lfc-pq-research-h3:')`),false)
  await evaluate(`blockDetail.shadowRoot.querySelector('[aria-label="Copy block hash"]').click();true`)
  await waitFor(`globalThis.fixtureCopied === ${JSON.stringify(blockDigest)}`)
  await evaluate(`blockDetail.shadowRoot.querySelector('tbody a').click();true`)
  await waitFor(`explore.shadowRoot.querySelector('explorer-transaction')?.hash === fixtureH3Tx.hash`)
  await evaluate(`globalThis.txDetail=explore.shadowRoot.querySelector('explorer-transaction');true`)
  await waitFor(`txDetail.shadowRoot.querySelector('.fields code')`)
  assert.equal(await evaluate(`txDetail.shadowRoot.querySelector('.fields code').textContent`),txDigest)
  assert.equal(await evaluate(`txDetail.shadowRoot.textContent.includes('lfc-pq-research-h3:')`),false)
  assert.equal(await evaluate(`txDetail.shadowRoot.textContent.includes('lfc:')`),true)
  await evaluate(`txDetail.shadowRoot.querySelector('[aria-label="Copy transaction hash"]').click();true`)
  await waitFor(`globalThis.fixtureCopied === ${JSON.stringify(txDigest)}`)
  for (const width of [1280,390]) {
    await resize(width)
    assert.equal(await evaluate(`txDetail.scrollWidth<=txDetail.clientWidth && explore.scrollWidth<=explore.clientWidth`),true)
    const screenshot=await call('Page.captureScreenshot',{format:'png'})
    // Optional screenshot output is for local visual inspection, not repository files.
    if(process.env.EXPLORER_SCREENSHOT_DIR)await writeFile(join(process.env.EXPLORER_SCREENSHOT_DIR,`explorer-${width}.png`),Buffer.from(screenshot.data,'base64'))
  }
  const submit = async query => {
    await evaluate(`explore.searchQuery=${JSON.stringify(query)};await explore.rendered;explore.shadowRoot.querySelector('form').requestSubmit();true`)
  }
  await submit(blockDigest)
  await waitFor(`explore.selected==='block' && blockDetail.block?.hash===fixtureH3Block.hash`)
  assert.equal(await evaluate(`new URLSearchParams(location.hash.split('?')[1]).get('selected')`),blockHash)
  await resize(390)
  assert.equal(await evaluate(`blockDetail.scrollWidth<=blockDetail.clientWidth`),true)
  await submit(txDigest)
  await waitFor(`explore.selected==='transaction' && txDetail.hash===fixtureH3Tx.hash`)
  assert.equal(await evaluate(`new URLSearchParams(location.hash.split('?')[1]).get('selected')`),txHash)
  await submit(blockHash)
  await waitFor(`explore.selected==='block' && blockDetail.block?.hash===fixtureH3Block.hash`)
  await submit('a1'.repeat(64))
  await waitFor(`explore.searchError.includes('not found')`)
  assert.deepEqual(errors,[])
})

test('normal H3 Settings exposes native pairing instead of the obsolete localhost explorer preference', {
  skip: !runShellUiTests, timeout: 30000
}, async t=>{
 const {publicChainId}=await import('@leofcoin/lib/pq-h3-public-profile')
 const {evaluate,waitFor,resize,errors}=await createShellFixture(t)
 const peerId='pq-peer1:'+'aa'.repeat(64),link='http://127.0.0.1:12345/#'+'X'.repeat(43)
 await evaluate(`localStorage.setItem('leofcoin:selected-network:v2','h3');const fixtureFetch=globalThis.fetch;
 globalThis.fixturePairCalls=[];globalThis.fetch=(url,options)=>{
  if(String(url)==='http://127.0.0.1:12345/pair'){fixturePairCalls.push({url:String(url),body:options.body,credentials:options.credentials});return Promise.resolve(new Response(JSON.stringify({protocol:'h3-native-peer-v1',peerId:${JSON.stringify(peerId)},chainId:${JSON.stringify(publicChainId)}}),{headers:{'Content-Type':'application/json'}}))}
  return fixtureFetch(url,options)
 };location.hash='#!/settings';true`)
 await waitFor(`shell.shadowRoot.querySelector('settings-view')?.shadowRoot?.querySelector('local-native-node')?.shadowRoot?.querySelector('form')`)
 await evaluate(`globalThis.nativeSettings=shell.shadowRoot.querySelector('settings-view');globalThis.nativeControl=nativeSettings.shadowRoot.querySelector('local-native-node');true`)
 assert.equal(await evaluate(`nativeSettings.shadowRoot.querySelector('[data-action="explorer-source"]')===null`),true)
 assert.match(await evaluate(`nativeControl.shadowRoot.textContent`),/leofcoin node --node-ui/)
 await evaluate(`nativeControl.shadowRoot.querySelector('input').value=${JSON.stringify(link)};nativeControl.shadowRoot.querySelector('form').requestSubmit();true`)
 await waitFor(`nativeControl.paired.peerId===${JSON.stringify(peerId)}`)
 assert.deepEqual(await evaluate('fixturePairCalls'),[{url:'http://127.0.0.1:12345/pair',body:'{}',credentials:'omit'}])
 assert.equal(await evaluate(`JSON.stringify(localStorage).includes(${JSON.stringify(link.slice(-43))})`),false)
 assert.match(await evaluate(`nativeControl.shadowRoot.textContent`),/Waiting for the selected authenticated native peer/)
 for(const width of [390,1280]){await resize(width);assert.equal(await evaluate(`nativeControl.scrollWidth<=nativeControl.clientWidth`),true)}
 await evaluate(`nativeControl.shadowRoot.querySelector('button').click();true`)
 await waitFor('nativeControl.paired.peerId===null')
 assert.deepEqual(errors,[])
})

test('H3 Payments keeps inactive features unavailable and requires explicit review for recurring and shop operations, QR and signed binary receipt', {
 skip:!runShellUiTests,timeout:30000
},async t=>{
 const {publicChainId}=await import('@leofcoin/lib/pq-h3-public-profile')
 const {encodePqH3AddressDigest}=await import('@leofcoin/lib/pq-h3-address')
 const owner=encodePqH3AddressDigest(new Uint8Array(48).fill(11)),merchant=encodePqH3AddressDigest(new Uint8Array(48).fill(12))
 const channelId='lfc-pq-research-h3:transaction:'+'11'.repeat(64),incomingId='lfc-pq-research-h3:transaction:'+'22'.repeat(64),settleId='lfc-pq-research-h3:transaction:'+'33'.repeat(64),mandateId='lfc-pq-research-h3:transaction:'+'44'.repeat(64)
 const now=Date.now(),requestId='12345678-1234-4234-8234-123456789abc'
 const {evaluate,waitFor,resize,click,call,errors}=await createShellFixture(t)
 await evaluate(`localStorage.setItem('leofcoin:selected-network:v2','h3');
  globalThis.paymentsActive=false;globalThis.paymentCalls=[];globalThis.certifiedHeight=500n;const H=3600000;
  globalThis.payFixtureOwner=${JSON.stringify(owner)};globalThis.payFixtureMerchant=${JSON.stringify(merchant)};globalThis.payFixtureChain=${JSON.stringify(publicChainId)};globalThis.payFixtureNow=${now};
  globalThis.payFixtureChannels=[{channelId:${JSON.stringify(channelId)},payer:payFixtureOwner,payee:payFixtureMerchant,deposit:100n,paid:0n,sequence:0n,expiresAt:payFixtureNow+48*H,closeAt:null,signedPaid:20n,signedSequence:1n},{channelId:${JSON.stringify(incomingId)},payer:payFixtureMerchant,payee:payFixtureOwner,deposit:80n,paid:10n,sequence:1n,expiresAt:payFixtureNow+48*H,closeAt:payFixtureNow+H,signedPaid:20n,signedSequence:2n},{channelId:${JSON.stringify(settleId)},payer:payFixtureMerchant,payee:payFixtureOwner,deposit:60n,paid:25n,sequence:2n,expiresAt:payFixtureNow+48*H,closeAt:payFixtureNow-1}];
  globalThis.payFixtureMandates=[{id:${JSON.stringify(mandateId)},owner:payFixtureMerchant,merchant:payFixtureOwner,perPeriodLimit:10n,totalLimit:100n,totalSpent:0n,startsAt:payFixtureNow-60000,expiresAt:payFixtureNow+20*24*H,lastPeriod:null},{id:'lfc-pq-research-h3:transaction:'+'66'.repeat(64),owner:payFixtureOwner,merchant:payFixtureMerchant,perPeriodLimit:10n,totalLimit:100n,totalSpent:0n,startsAt:payFixtureNow-60000,expiresAt:payFixtureNow+20*24*H,lastPeriod:null}];
  const clean=value=>JSON.parse(JSON.stringify(value,(_,v)=>typeof v==='bigint'?String(v):v instanceof Uint8Array?{binaryLength:v.length}:v));
  const resultState=row=>({chainId:payFixtureChain,escrow:payFixtureMerchant,channelId:row.channelId,payer:row.payer,payee:row.payee,deposit:row.deposit,expiresAt:row.expiresAt,sequence:row.signedSequence??row.sequence,paid:row.signedPaid??row.paid});
  chain.h3=true;chain.state.sync='synced';chain.balanceOf=async()=>1250n;shell.chainName='Testnet';shell.selectedNetworkKey='h3';chain.paymentCapabilities=async()=>({chainId:payFixtureChain,certifiedHeight,certifiedTime:payFixtureNow,active:paymentsActive});
  chain.paymentMandates=async account=>{if(account!==payFixtureOwner)throw Error('wrong account');return payFixtureMandates};
  chain.paymentChannels=async account=>{if(account!==payFixtureOwner)throw Error('wrong account');return payFixtureChannels};
  chain.submitPaymentOperation=async(op,scope)=>{paymentCalls.push({kind:'submit',op:clean(op),scope:clean(scope)});return {hash:'lfc-pq-research-h3:transaction:'+'55'.repeat(64),wait:new Promise(resolve=>globalThis.finishPaymentOperation=resolve)}};
  chain.signChannelPayment=async(input,scope)=>{paymentCalls.push({kind:'sign',input:clean(input),scope:clean(scope)});const row=payFixtureChannels.find(c=>c.channelId===input.channelId);row.signedPaid=(row.signedPaid??0n)+input.amount;row.signedSequence=(row.signedSequence??0n)+1n;return {bytes:new Uint8Array(7500),state:resultState(row)}};
  chain.getChannelReceipt=async id=>{const row=payFixtureChannels.find(c=>c.channelId===id);return row?{bytes:new Uint8Array(7500),state:resultState(row)}:null};
  chain.importChannelReceipt=async(bytes,scope)=>{paymentCalls.push({kind:'restore',size:bytes.length,scope:clean(scope)});return {bytes,state:resultState(payFixtureChannels[0])}};
  chain.verifyChannelReceipt=async(bytes,scope)=>{paymentCalls.push({kind:'verify',size:bytes.length,scope:clean(scope)});return {state:resultState(payFixtureChannels[1]),accepted:true,delta:10n,previousPaid:10n}};
  shell.wallet={selectedAccount:payFixtureOwner,selectedAccountIndex:0,accounts:[['Synthetic',payFixtureOwner,payFixtureOwner]]};location.hash='#!/wallet/payments';true`)
 await waitFor(`shell.shadowRoot.querySelector('wallet-view')?.shadowRoot?.querySelector('wallet-payments')?.shadowRoot?.querySelector('nav')`)
 await evaluate(`globalThis.paymentWallet=shell.shadowRoot.querySelector('wallet-view');globalThis.payments=paymentWallet.shadowRoot.querySelector('wallet-payments');true`)
 assert.deepEqual(await evaluate(`[...paymentWallet.shadowRoot.querySelectorAll('.wallet-nav a')].map(a=>a.textContent.trim())`),['Payments','Activity'])
 await waitFor(`payments.shadowRoot.querySelector('wallet-pay')?.shadowRoot?.querySelector('textarea')`)
 assert.deepEqual(await evaluate(`[...payments.shadowRoot.querySelectorAll('nav button')].map(b=>b.textContent.trim())`),['Pay','Receive'])
 assert.equal(await evaluate(`payments.shadowRoot.querySelectorAll('.advanced button[data-tab]').length`),2)
 assert.equal(await evaluate(`payments.shadowRoot.textContent.includes('H3 PQ testnet')`),false)
 for(const width of [320,390,1280]){
  await resize(width,844);await waitFor(`payments.shadowRoot.querySelector('wallet-pay').shadowRoot.querySelector('textarea').getBoundingClientRect().width>0`)
  assert.equal(await evaluate(`(()=>{const w=payments.shadowRoot.querySelector('wallet-pay'),m=payments.shadowRoot.querySelector('main');return payments.scrollWidth<=payments.clientWidth+1&&w.scrollWidth<=w.clientWidth+1&&m.getBoundingClientRect().top-payments.getBoundingClientRect().top<40&&m.getBoundingClientRect().top<220})()`),true,`Payment form layout at ${width}`)
  if(process.env.LFC_UI_SCREENSHOTS){const shot=await call('Page.captureScreenshot',{format:'png'});await writeFile(join(process.env.LFC_UI_SCREENSHOTS,`payments-entry-${width}.png`),Buffer.from(shot.data,'base64'))}
 }
 await evaluate(`globalThis.inlinePay=payments.shadowRoot.querySelector('wallet-pay');inlinePay.requestInput=payFixtureMerchant;inlinePay.amount='7';await inlinePay.updateComplete;inlinePay.shadowRoot.querySelector('input[aria-label="Payment amount in LFC"]').focus();true`)
 await call('Input.dispatchKeyEvent',{type:'keyDown',key:'Enter',code:'Enter',windowsVirtualKeyCode:13})
 await call('Input.dispatchKeyEvent',{type:'keyUp',key:'Enter',code:'Enter',windowsVirtualKeyCode:13})
 await waitFor(`inlinePay.paymentState==='review'&&inlinePay.preview.state==='ready'`)
 assert.equal(await evaluate(`inlinePay.preview.quote.amount`),'7');assert.equal(await evaluate(`inlinePay.preview.quote.to`),merchant);assert.equal(await evaluate(`paymentCalls.length`),0)
 assert.match(await evaluate(`inlinePay.shadowRoot.textContent`),/Total to send/)
 await resize(390,844)
 assert.equal(await evaluate(`(()=>{const r=inlinePay.shadowRoot,total=r.querySelector('.total').getBoundingClientRect(),footer=r.querySelector('footer').getBoundingClientRect();return total.bottom<=footer.top&&footer.bottom<=payments.getBoundingClientRect().bottom+1})()`),true,'Review total visible above Confirm at mobile size')
 if(process.env.LFC_UI_SCREENSHOTS){const shot=await call('Page.captureScreenshot',{format:'png'});await writeFile(join(process.env.LFC_UI_SCREENSHOTS,'payments-review-mobile.png'),Buffer.from(shot.data,'base64'))}
 await evaluate(`inlinePay.shadowRoot.querySelector('footer button').click();true`)
 await waitFor(`inlinePay.paymentState==='entry'`);assert.equal(await evaluate(`inlinePay.requestInput`),merchant)
 await click(`payments.shadowRoot.querySelector('nav [data-tab="receive"]')`)
 await waitFor(`payments.shadowRoot.querySelector('wallet-receive')?.qrCodeDataUrl`)
 await resize(320,740);assert.equal(await evaluate(`(()=>{const w=payments.shadowRoot.querySelector('wallet-receive'),b=w.shadowRoot.querySelector('.actions button');return w.scrollWidth<=payments.clientWidth+1&&b.getBoundingClientRect().bottom<=payments.getBoundingClientRect().bottom+1})()`),true,'Copy address available immediately at 320px')
 if(process.env.LFC_UI_SCREENSHOTS){const shot=await call('Page.captureScreenshot',{format:'png'});await writeFile(join(process.env.LFC_UI_SCREENSHOTS,'payments-receive-320.png'),Buffer.from(shot.data,'base64'))}
 await resize(390,844);assert.equal(await evaluate(`payments.shadowRoot.querySelector('wallet-receive').scrollWidth<=payments.clientWidth+1`),true)
 if(process.env.LFC_UI_SCREENSHOTS){const shot=await call('Page.captureScreenshot',{format:'png'});await writeFile(join(process.env.LFC_UI_SCREENSHOTS,'payments-receive-mobile.png'),Buffer.from(shot.data,'base64'))}
 assert.equal(await evaluate(`(()=>{const w=payments.shadowRoot.querySelector('wallet-receive'),b=w.shadowRoot.querySelector('.actions button');return b.getBoundingClientRect().bottom<=payments.getBoundingClientRect().bottom+1})()`),true,'Copy address available immediately on mobile')
 await evaluate(`globalThis.inlineReceive=payments.shadowRoot.querySelector('wallet-receive');inlineReceive.shadowRoot.querySelector('.request-options').open=true;inlineReceive.amount='5';true`)
 await waitFor(`inlineReceive.qrCodeDataUrl&&JSON.parse(inlineReceive.requestText).amount==='5'`)
 assert.equal(await evaluate(`JSON.parse(inlineReceive.requestText).chainId`),publicChainId)
 await evaluate(`inlineReceive.amount='';inlineReceive.shadowRoot.querySelector('.request-options').open=false;true`)
 await resize(1280,844)
 if(process.env.LFC_UI_SCREENSHOTS){const shot=await call('Page.captureScreenshot',{format:'png'});await writeFile(join(process.env.LFC_UI_SCREENSHOTS,'payments-receive-desktop.png'),Buffer.from(shot.data,'base64'))}
 await evaluate(`payments.shadowRoot.querySelector('.advanced [data-tab=recurring]').click();true`)
 await waitFor(`payments.availability==='inactive'&&payments.shadowRoot.textContent.includes('not activated')`)
 assert.equal(await evaluate(`payments.shadowRoot.querySelector('form')===null&&paymentCalls.length===0`),true)
 await evaluate(`payments.shadowRoot.querySelector('.advanced [data-tab=shop]').click();true`)
 assert.match(await evaluate(`payments.shadowRoot.textContent`),/not activated/)
 assert.equal(await evaluate(`payments.shadowRoot.querySelector('form')===null`),true)
 await evaluate(`paymentsActive=true;await payments.refresh();payments.shadowRoot.querySelector('.advanced [data-tab=recurring]').click();true`)
 await waitFor(`payments.availability==='active'&&payments.shadowRoot.querySelector('input[name="monthly"]')`)
 for(const width of [320,390,1280]){await resize(width);assert.equal(await evaluate(`payments.scrollWidth<=payments.clientWidth`),true,`Payments overflow at ${width}`)}
 await evaluate(`var f=payments.shadowRoot.querySelector('input[name="monthly"]').form;f.closest('details').open=true;f.elements.namedItem('merchant').value=payFixtureMerchant;f.elements.namedItem('monthly').value='12';f.elements.namedItem('total').value='144';f.requestSubmit();true`)
 await waitFor(`payments.review?.operation?.kind==='create'`)
 assert.equal(await evaluate('paymentCalls.length'),0)
 await evaluate(`payments.shadowRoot.querySelector('.review button.primary').click();true`)
 await waitFor(`payments.pendingHash&&payments.status.includes('waiting for certified')`)
 assert.equal(await evaluate(`paymentCalls[0].op.perPeriodLimit`),'12')
 assert.equal(await evaluate(`paymentCalls[0].scope.account`),owner)
 await evaluate(`finishPaymentOperation(true);true`)
 await waitFor(`payments.status.includes('Operation certified')&&!payments.busy`)
 await evaluate(`var f=payments.shadowRoot.querySelector('input[name="charge"]').form;f.closest('details').open=true;f.requestSubmit();true`)
 await waitFor(`payments.review?.operation?.kind==='charge'&&payments.review.operation.period===0`)
 assert.equal(await evaluate('paymentCalls.length'),1)
 await evaluate(`[...payments.shadowRoot.querySelectorAll('.review button')].find(b=>b.textContent==='Cancel').click();true`)
 await evaluate(`var b=[...payments.shadowRoot.querySelectorAll('button')].find(b=>b.textContent==='Revoke mandate');b.closest('details').open=true;b.click();true`)
 await waitFor(`payments.review?.operation?.kind==='revoke'`)
 assert.equal(await evaluate('paymentCalls.length'),1)
 await evaluate(`[...payments.shadowRoot.querySelectorAll('.review button')].find(b=>b.textContent==='Cancel').click();payments.shadowRoot.querySelector('.advanced [data-tab=shop]').click();true`)
 await waitFor(`payments.shadowRoot.querySelector('input[name="deposit"]')`)
 await evaluate(`var f=payments.shadowRoot.querySelector('input[name="deposit"]').form;f.closest('details').open=true;f.elements.namedItem('merchant').value=payFixtureMerchant;f.elements.namedItem('deposit').value='50';f.requestSubmit();true`)
 await waitFor(`payments.review?.operation?.kind==='open'`)
 assert.equal(await evaluate('paymentCalls.length'),1)
 await evaluate(`[...payments.shadowRoot.querySelectorAll('.review button')].find(b=>b.textContent==='Cancel').click();true`)
 await evaluate(`const r={type:'leofcoin-store-payment:v1',chainId:payFixtureChain,merchant:payFixtureMerchant,amount:'7',requestId:${JSON.stringify(requestId)},expiresAt:payFixtureNow+60000,channelId:${JSON.stringify(channelId)}};payments.requestInput=JSON.stringify(r);await payments.updateComplete;[...payments.shadowRoot.querySelectorAll('button')].find(b=>b.textContent==='Read request').click();true`)
 await waitFor(`payments.incomingRequest?.requestId===${JSON.stringify(requestId)}`)
 await evaluate(`[...payments.shadowRoot.querySelectorAll('button')].find(b=>b.textContent==='Review shop payment').click();true`)
 await waitFor(`payments.review?.payment?.requestId===${JSON.stringify(requestId)}`)
 assert.equal(await evaluate('paymentCalls.length'),1)
 assert.match(await evaluate(`payments.shadowRoot.querySelector('.review').textContent`),/New cumulative claim/)
 await evaluate(`payments.shadowRoot.querySelector('.review button.primary').click();true`)
 await waitFor(`payments.receipt?.state?.paid===27n&&!payments.busy`)
 assert.equal(await evaluate('paymentCalls[1].input.amount'),'7')
 assert.equal(await evaluate('paymentCalls[1].input.requestId'),requestId)
 assert.match(await evaluate(`payments.shadowRoot.textContent`),/Not settled on-chain/)
 assert.ok(await evaluate(`[...payments.shadowRoot.querySelectorAll('button')].some(b=>b.textContent==='Download signed receipt')`))
 await evaluate(`var own=payments.shadowRoot.querySelector('[data-own-receipt]');own.closest('details').open=true;var recoveryFiles=new DataTransfer();recoveryFiles.items.add(new File([new Uint8Array(7500)],'latest.bin',{type:'application/octet-stream'}));own.files=recoveryFiles.files;own.dispatchEvent(new Event('change'));true`)
 await waitFor('payments.restoreFile?.length===7500')
 assert.equal(await evaluate(`[...payments.shadowRoot.querySelectorAll('button')].find(b=>b.textContent==='Import reviewed receipt').disabled`),true)
 await evaluate(`own.closest('details').querySelector('input[type="checkbox"]').click();true`)
 await waitFor(`![...payments.shadowRoot.querySelectorAll('button')].find(b=>b.textContent==='Import reviewed receipt').disabled`)
 await evaluate(`[...payments.shadowRoot.querySelectorAll('button')].find(b=>b.textContent==='Import reviewed receipt').click();true`)
 await waitFor(`payments.status.includes('Latest payer receipt restored')&&!payments.busy`)
 assert.equal(await evaluate('paymentCalls[2].kind'),'restore')
 await evaluate('paymentCalls.pop();true')
 // Merchant request QR is an unsigned different format, not a huge signature QR.
 await evaluate(`var f=payments.shadowRoot.querySelector('input[name="requestAmount"]').form;f.closest('details').open=true;f.elements.namedItem('requestAmount').value='5';f.requestSubmit();true`)
 await waitFor(`payments.requestQr&&payments.request?.type==='leofcoin-store-payment:v1'`)
 assert.equal(await evaluate(`payments.request.merchant`),owner)
 assert.equal(await evaluate(`payments.request.amount`),'5')
 await evaluate(`const input=payments.shadowRoot.querySelector('input[accept=".bin,application/octet-stream"]:not([data-own-receipt])');input.closest('details').open=true;const data=new DataTransfer();data.items.add(new File([new Uint8Array(7500)],'fixture.bin',{type:'application/octet-stream'}));input.files=data.files;input.dispatchEvent(new Event('change'));true`)
 await waitFor('payments.verifyFile?.length===7500')
 assert.equal(await evaluate('paymentCalls.length'),2)
 await evaluate(`[...payments.shadowRoot.querySelectorAll('button')].find(b=>b.textContent==='Verify receipt').click();true`)
 await waitFor(`payments.verification?.accepted===true&&!payments.busy`)
 assert.equal(await evaluate('paymentCalls[2].kind'),'verify')
 assert.match(await evaluate(`payments.shadowRoot.textContent`),/New accepted increase: 10 LFC/)
 // Challenge uses prior locally verified receipt, still explicit confirmation.
 await evaluate(`var b=[...payments.shadowRoot.querySelectorAll('button')].find(b=>b.textContent==='Challenge with higher receipt');b.closest('details').open=true;b.click();true`)
 await waitFor(`payments.review?.operation?.kind==='challenge'`)
 assert.equal(await evaluate('paymentCalls.length'),3)
 assert.equal(await evaluate('payments.review.operation.proof.length'),7500)
 await evaluate(`payments.shadowRoot.querySelector('.review button.primary').click();true`)
 await waitFor(`payments.status.includes('waiting for certified')`)
 assert.equal(await evaluate('paymentCalls[3].op.kind'),'challenge')
 await evaluate('finishPaymentOperation(true)')
 await waitFor('!payments.busy')
 await evaluate(`var b=[...payments.shadowRoot.querySelectorAll('button')].find(b=>b.textContent==='Review settlement');b.closest('details').open=true;b.click();true`)
 await waitFor(`payments.review?.operation?.kind==='settle'`)
 assert.match(await evaluate(`payments.shadowRoot.querySelector('.review').textContent`),/Merchant payout/)
 assert.equal(await evaluate('paymentCalls.length'),4)
 await evaluate(`[...payments.shadowRoot.querySelectorAll('.review button')].find(b=>b.textContent==='Cancel').click();location.hash='#!/wallet/pay';true`)
 await waitFor(`paymentWallet.shadowRoot.querySelector('wallet-pay')?.shadowRoot?.querySelector('textarea')`)
 await evaluate(`globalThis.l1Pay=paymentWallet.shadowRoot.querySelector('wallet-pay');l1Pay.requestInput=JSON.stringify({type:'leofcoin-store-payment:v1',to:payFixtureMerchant,amount:'5'});await l1Pay.updateComplete;[...l1Pay.shadowRoot.querySelectorAll('button')].find(b=>b.textContent==='Review payment').click();true`)
 await waitFor(`l1Pay.validationError.includes('Unsupported request type')`)
 assert.equal(await evaluate('l1Pay.paymentState'),'entry')
 assert.equal(await evaluate('paymentCalls.length'),4)
 // Existing one-time H3 receive uses a real QR, exact chain pin and whole units.
 await evaluate(`location.hash='#!/wallet/receive';true`)
 await waitFor(`paymentWallet.shadowRoot.querySelector('wallet-receive')?.qrCodeDataUrl`)
 await evaluate(`globalThis.h3Receive=paymentWallet.shadowRoot.querySelector('wallet-receive');h3Receive.amount='1.25';true`)
 await waitFor(`h3Receive.qrError.includes('whole LFC')&&!h3Receive.requestUrl&&!h3Receive.qrCodeDataUrl`)
 await evaluate(`h3Receive.amount='7';true`)
 await waitFor(`h3Receive.requestUrl.includes('chainId=')&&h3Receive.qrCodeDataUrl`)
 assert.equal(await evaluate(`new URLSearchParams(new URL(h3Receive.requestUrl).hash.split('?')[1]).get('chainId')`),publicChainId)
 assert.equal(await evaluate(`JSON.parse(h3Receive.requestText).amount`),'7')
 assert.equal(await evaluate(`JSON.parse(h3Receive.requestText).chainId`),publicChainId)
 const decoded=await evaluate(`await (async()=>{if(!globalThis.BarcodeDetector||!(await BarcodeDetector.getSupportedFormats()).includes('qr_code'))return null;const image=new Image();image.src=h3Receive.qrCodeDataUrl;await image.decode();return (await new BarcodeDetector({formats:['qr_code']}).detect(image))[0]?.rawValue||''})()`)
 if(decoded!==null)assert.equal(decoded,await evaluate('h3Receive.requestUrl'))
 await evaluate(`location.hash='#!/wallet/pay?'+new URLSearchParams({to:payFixtureMerchant,amount:'7',network:'leofcoin:pq-research-h3',chainId:'lfc-pq-research-h3:chain:'+'99'.repeat(64)});true`)
 await waitFor(`l1Pay.shadowRoot.querySelector('.network-warning')?.textContent.includes('different chain')`)
 assert.equal(await evaluate(`l1Pay.shadowRoot.querySelector('footer button.primary').disabled`),true)
 await evaluate(`location.hash='#!/wallet/pay?'+new URLSearchParams({to:payFixtureMerchant,amount:'7',network:'leofcoin:pq-research-h3'});true`)
 await waitFor(`l1Pay.requestedChainId===''&&l1Pay.preview.state==='ready'`)
 // Legacy unpinned links remain reviewable on the selected pinned H3 profile.
 assert.equal(await evaluate(`l1Pay.paymentState`),'review')
 assert.equal(await evaluate('paymentCalls.length'),4)
 assert.deepEqual(errors,[])
})


test('Unified Payments accepts a real scanned QR into review, scoped contacts and never signs before explicit confirmation', {skip:!runShellUiTests,timeout:30000},async t=>{
 const {publicChainId}=await import('@leofcoin/lib/pq-h3-public-profile')
 const {encodePqH3AddressDigest}=await import('@leofcoin/lib/pq-h3-address')
 const owner=encodePqH3AddressDigest(new Uint8Array(48).fill(21)),merchant=encodePqH3AddressDigest(new Uint8Array(48).fill(22))
 const QRCode=(await import('qrcode')).default,dir=await realpath(await mkdtemp(join(tmpdir(),'lfc-pay-camera-')));t.after(()=>rm(dir,{recursive:true,force:true}))
 const request=JSON.stringify({action:'pay',protocol:'json',network:'leofcoin:pq-research-h3',chainId:publicChainId,to:merchant,amount:'8'}),modules=QRCode.create(request,{errorCorrectionLevel:'M'}).modules
 const w=1280,h=960,scale=Math.floor((h-80)/(modules.size+8)),x0=Math.floor((w-modules.size*scale)/2),y0=Math.floor((h-modules.size*scale)/2),frame=Buffer.alloc(w*h*3/2,128);frame.fill(235,0,w*h)
 for(let y=0;y<modules.size;y++)for(let x=0;x<modules.size;x++)if(modules.get(y,x))for(let dy=0;dy<scale;dy++){const offset=(y0+y*scale+dy)*w+x0+x*scale;frame.fill(16,offset,offset+scale)}
 const cameraFile=join(dir,'camera.y4m');await writeFile(cameraFile,Buffer.concat([Buffer.from(`YUV4MPEG2 W${w} H${h} F10:1 Ip A1:1 C420jpeg\nFRAME\n`),frame]),{mode:0o600})
 const {evaluate,waitFor,click,resize,errors}=await createShellFixture(t,undefined,cameraFile)
 await evaluate(`localStorage.setItem('leofcoin:selected-network:v2','h3');shell.selectedNetworkKey='h3';shell.chainName='Leofcoin testnet';chain.h3=true;chain.balanceOf=async()=>100n;chain.paymentCapabilities=async()=>({chainId:${JSON.stringify(publicChainId)},active:false,certifiedHeight:10n,certifiedTime:Date.now()});globalThis.paymentSignatures=0;globalThis.identityController={signer:async()=>{paymentSignatures++;throw Error('No signature permitted in this fixture')}};shell.wallet={selectedAccount:${JSON.stringify(owner)},selectedAccountIndex:0,accounts:[['Synthetic',${JSON.stringify(owner)},${JSON.stringify(owner)}]]};localStorage.setItem('leofcoin:pq-research-h3:wallet-address-book:v1',JSON.stringify({version:1,contacts:[{name:'Store',address:${JSON.stringify(merchant)}}]}));location.hash='#!/wallet/payments';true`)
 await waitFor(`shell.shadowRoot.querySelector('wallet-view')?.shadowRoot?.querySelector('wallet-payments')?.shadowRoot?.querySelector('wallet-pay')?.shadowRoot?.querySelector('textarea')`)
 await evaluate(`globalThis.payPage=shell.shadowRoot.querySelector('wallet-view').shadowRoot.querySelector('wallet-payments').shadowRoot.querySelector('wallet-pay');globalThis.fixtureTracks=[];const getMedia=navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);navigator.mediaDevices.getUserMedia=async options=>{const stream=await getMedia(options);fixtureTracks.push(...stream.getTracks());return stream};true`)
 await resize(390,844)
 await click(`[...payPage.shadowRoot.querySelectorAll('button')].find(b=>b.textContent.trim()==='Contacts')`)
 await waitFor(`payPage.shadowRoot.querySelector('dialog').open`)
 assert.equal(await evaluate(`payPage.contacts.length`),1)
 await click(`payPage.shadowRoot.querySelector('.contact-list button')`)
 assert.equal(await evaluate('payPage.requestInput'),merchant)
 await click(`[...payPage.shadowRoot.querySelectorAll('button')].find(b=>b.textContent.trim()==='Scan QR code')`)
 await waitFor(`payPage.paymentState==='review'&&payPage.preview.state==='ready'`,260)
 assert.equal(await evaluate('payPage.to'),merchant);assert.equal(await evaluate('payPage.amount'),'8');assert.equal(await evaluate('payPage.requestedChainId'),publicChainId);assert.equal(await evaluate('paymentSignatures'),0)
 await waitFor(`fixtureTracks.length>0&&fixtureTracks.every(track=>track.readyState==='ended')&&!payPage.scannerOpen&&payPage.shadowRoot.querySelector('video')===null`)
 assert.deepEqual(errors,[])
})

// Pass synthetic addresses and identifiers via CDP's structured arguments,
// never construct executable source from remotely obtained strings.
async function installInterfaceFixtureValues(call, values) {
  const target=await call('Runtime.evaluate',{expression:'globalThis',returnByValue:false})
  const result=await call('Runtime.callFunctionOn',{objectId:target.result.objectId,
    functionDeclaration:'function(values) { this.interfaceFixtureValues = values; }',
    arguments:[{value:values}],returnByValue:true})
  if(result.exceptionDetails)throw Error('Could not install synthetic fixture values')
}

test('ordinary testnet validator waits for verified status, clears stale state and binds confirmation to the reviewed account and tip', {skip:!runShellUiTests,timeout:30000},async t=>{
 const {encodePqH3AddressDigest}=await import('@leofcoin/lib/pq-h3-address');const account=encodePqH3AddressDigest(new Uint8Array(48).fill(1)),other=encodePqH3AddressDigest(new Uint8Array(48).fill(2));const {evaluate,waitFor,resize,errors,call}=await createShellFixture(t)
 await installInterfaceFixtureValues(call,{account,other})
 await evaluate(`localStorage.setItem('leofcoin:selected-network:v2','h3');chain.h3=true;chain.lastBlockHeight=12;chain.state.sync='syncing';peernet.selectedAccount=interfaceFixtureValues.account;globalThis.validatorSubmits=0;chain.submitH3Validator=async()=>{validatorSubmits++;throw Error('Synthetic submission forbidden')};chain.validatorStatus=async()=>{throw Error('Not certified')};location.hash='#!/validator';true`)
 await waitFor(`shell.shadowRoot.querySelector('validator-view')?.shadowRoot?.textContent.includes('Registration and stake information are unavailable')`)
 await evaluate(`globalThis.validator=shell.shadowRoot.querySelector('validator-view');true`)
 assert.equal(await evaluate(`validator.shadowRoot.textContent.includes('fixed genesis committee')`),false)
 assert.equal(await evaluate(`validator.shadowRoot.querySelector('#stake')===null`),true)
 await evaluate(`chain.state.sync='synced';globalThis.fixtureValidatorStatus={enabled:true,active:false,committee:[],epoch:1n,minimumStake:'10',unbondingEpochs:2,stake:0n,exitRequested:false,claimable:false};chain.validatorStatus=async()=>({...fixtureValidatorStatus});await validator.refresh();true`)
 await waitFor(`validator.shadowRoot.querySelector('#stake')&&!validator.shadowRoot.querySelector('button').disabled`)
 await evaluate(`chain.state.sync='syncing';pubsub.publish('connection-status',{});true`)
 await waitFor(`validator.shadowRoot.querySelector('#stake')===null`)
 assert.equal(await evaluate(`validatorSubmits`),0)
 await evaluate(`chain.state.sync='synced';await validator.refresh();window.confirm=()=>{peernet.selectedAccount=interfaceFixtureValues.other;return true};validator.shadowRoot.querySelector('button').click();true`)
 await waitFor(`!validator.participating`)
 assert.equal(await evaluate('validatorSubmits'),0)
 await evaluate(`peernet.selectedAccount=interfaceFixtureValues.account;await validator.refresh();window.confirm=()=>true;globalThis.statusReads=0;chain.validatorStatus=async()=>{statusReads++;chain.lastBlockHeight++;return {...fixtureValidatorStatus}};validator.shadowRoot.querySelector('button').click();true`)
 await waitFor(`!validator.participating`)
 assert.equal(await evaluate('validatorSubmits'),0)
 for(const width of [320,390,1280]){await resize(width);assert.equal(await evaluate(`validator.scrollWidth<=validator.clientWidth`),true)}
 assert.deepEqual(errors,[])
})

test('ordinary Explorer searches checksummed accounts, shows current whole-unit balance and recent transfer projection, overview preserves canonical chart hashes and mobile settings fit', {skip:!runShellUiTests,timeout:30000},async t=>{
 const {encodePqH3AddressDigest}=await import('@leofcoin/lib/pq-h3-address'),{publicChainId}=await import('@leofcoin/lib/pq-h3-public-profile');const address=encodePqH3AddressDigest(new Uint8Array(48).fill(1)),other=encodePqH3AddressDigest(new Uint8Array(48).fill(2)),nativeToken='lfc-pq-research-h3:contract:'+'aa'.repeat(64),blockHash='lfc-pq-research-h3:block:'+'ab'.repeat(64),genesisHash='lfc-pq-research-h3:block:'+'ac'.repeat(64),txHash='lfc-pq-research-h3:transaction:'+'bc'.repeat(64);const {evaluate,waitFor,resize,errors,call}=await createShellFixture(t)
 await installInterfaceFixtureValues(call,{address,other,nativeToken,publicChainId,blockHash,genesisHash,txHash})
 await evaluate(`localStorage.setItem('leofcoin:selected-network:v2','h3');const addr=interfaceFixtureValues.address,other=interfaceFixtureValues.other,token=interfaceFixtureValues.nativeToken,chainId=interfaceFixtureValues.publicChainId;globalThis.fixtureTx={hash:interfaceFixtureValues.txHash,transaction:{from:other,to:token,method:'transfer',params:[addr,'4'],nonce:1,timestamp:Date.now()},size:384};globalThis.fixtureBlock={index:1n,hash:interfaceFixtureValues.blockHash,previousHash:interfaceFixtureValues.genesisHash,timestamp:Date.now(),producer:addr,transactions:[fixtureTx.hash],validators:[{address:addr,reward:0n}],fees:0n,reward:0n,size:800,loaded:true,protocolVersion:'h3-peer-v1'};globalThis.fixtureGenesis={...fixtureBlock,index:0n,hash:interfaceFixtureValues.genesisHash,transactions:[],timestamp:fixtureBlock.timestamp-30000};Object.assign(chain,{h3:true,nativeToken:token,lastBlock:Promise.resolve(fixtureBlock),lastBlockHeight:1,getChainIdentity:async()=>({network:'leofcoin:pq-research-h3',chainId,genesisContracts:{nativeToken:token,validators:'validators',contractFactory:'factory'}}),getBlocks:async(start,end)=>[fixtureGenesis,fixtureBlock].slice(start,end),readH3Transaction:hash=>hash===fixtureTx.hash?fixtureTx:undefined,getNonce:async()=>3,balanceOf:async()=>996000n,totalMintAmountWithRewards:1000000n});Object.assign(client,{staticCall:async(c,m)=>m==='validators'?[addr]:m==='totalSupply'?1000000n:m==='initialSupply'?1000000n:3n,nativeTransfers:()=>1,nativeBurns:()=>0,nativeMints:()=>0,nativeCalls:()=>1,totalContracts:()=>3,lastBlockHeight:()=>1,totalTransactions:()=>1,totalSize:()=>800,transactionsInPool:()=>0,transactionPoolSize:()=>0,peers:()=>[],blocks:()=>[fixtureGenesis,fixtureBlock],balances:()=>({[addr]:996000n})});peernet.ledgerNetwork='leofcoin:pq-research-h3';shell.wallet=undefined;location.hash='#!/explorer/dashboard';true`)
 await waitFor(`shell.shadowRoot.querySelector('explorer-view')?.shadowRoot?.querySelector('explorer-dashboard')?.chartBlocks?.length===2`)
 await evaluate(`globalThis.explore=shell.shadowRoot.querySelector('explorer-view');globalThis.dashboard=explore.shadowRoot.querySelector('explorer-dashboard');true`)
 assert.equal(await evaluate(`dashboard.chartBlocks.at(-1).hash`),blockHash)
 assert.equal(await evaluate(`dashboard.activityRankings.addresses[0].address`),other)
 assert.equal(await evaluate(`dashboard.totalMintAmount===undefined`),true)
 await waitFor(`dashboard.shadowRoot.querySelector('explorer-dashboard-rankings')?.shadowRoot?.querySelector('.values strong')`)
 assert.match(await evaluate(`dashboard.shadowRoot.querySelector('explorer-dashboard-rankings').shadowRoot.querySelector('.values strong').textContent`),/996,000/)
 await evaluate(`explore.searchQuery=interfaceFixtureValues.address;await explore.rendered;explore.shadowRoot.querySelector('form').requestSubmit();true`)
 await waitFor(`explore.shadowRoot.querySelector('explorer-account')?.result?.address===interfaceFixtureValues.address`)
 await evaluate(`globalThis.accountView=explore.shadowRoot.querySelector('explorer-account');true`)
 assert.match(await evaluate(`accountView.shadowRoot.textContent`),/996,000 LFC/)
 assert.match(await evaluate(`accountView.shadowRoot.textContent`),/Received/)
 assert.equal(await evaluate(`accountView.result.transfers[0].hash`),txHash)
 assert.equal(await evaluate(`shell.requiresWallet`),false)
 for(const width of [320,390,1280]){await resize(width);assert.equal(await evaluate(`accountView.scrollWidth<=accountView.clientWidth&&explore.scrollWidth<=explore.clientWidth`),true)}
 await evaluate(`chain.state.sync='syncing';pubsub.publish('connection-status',{});true`)
 await waitFor(`accountView.result===null&&accountView.shadowRoot.textContent.includes('Balance is not available')`)
 assert.equal(await evaluate(`accountView.shadowRoot.textContent.includes('996,000 LFC')`),false)
 await evaluate(`location.hash='#!/explorer/unknown';true`)
 await waitFor(`location.hash==='#!/explorer/dashboard'`)
 await evaluate(`location.hash='#!/settings';true`)
 await waitFor(`shell.shadowRoot.querySelector('settings-view')?.shadowRoot?.querySelector('.storage-numbers')`)
 await resize(320);assert.equal(await evaluate(`(()=>{const v=shell.shadowRoot.querySelector('settings-view');return v.scrollWidth<=v.clientWidth})()`),true)
 await evaluate(`shell.selectedNetworkKey='h3';shell.nodeStarted=false;location.hash='#!/stats';true`)
 await waitFor(`shell.shadowRoot.querySelector('stats-view')?.shadowRoot?.textContent.includes('browser node is starting')`)
 assert.equal(await evaluate(`shell.nodeStatus.label`),'Starting node…')
 assert.equal(await evaluate(`shell.shadowRoot.querySelector('stats-view').shadowRoot.textContent.includes('Your wallet is locked')`),false)
 assert.deepEqual(errors,[])
})
