import * as walletPackage from '@leofcoin/multi-wallet/pq-h3'
import { PqH3WalletSession } from '../controllers/pq-h3-wallet-session.js'
import { H3ProfileCatalog } from '../controllers/pq-h3-profile-catalog.js'
export const PQ_ENTRY_AVAILABLE=true
export async function mountPqWallet({document=globalThis.document,location=globalThis.location,secureContext=globalThis.isSecureContext,
 topLevel=typeof window==='undefined'||window.top===window,mode='standalone',storage,locks=globalThis.navigator?.locks,
 clipboard=globalThis.navigator?.clipboard,events=globalThis}={}){
 const $=id=>document.getElementById(id),report=m=>{$('status').textContent=m}
 const controls=()=>[...$('pq-wallet-main').querySelectorAll('button,input,textarea,select')]
 const loopback=location.protocol==='http:'&&['localhost','127.0.0.1','[::1]'].includes(location.hostname)
 if(!loopback||!secureContext||!topLevel){report('Blocked: trusted top-level loopback H3 wallet only. No wallet opened.');controls().forEach(x=>x.disabled=true);return false}
 const download=(value,name,type)=>{const url=URL.createObjectURL(new Blob([value],{type})),a=document.createElement('a');a.href=url;a.download=name;a.click();setTimeout(()=>URL.revokeObjectURL(url),1000)}
 const file=(id,max)=>{const f=$(id).files[0];if(!f||f.size>max)throw new Error('Select a file within the stated size limit.');return f}
 let session,profile,catalog,busy=false
 try{
  session=new PqH3WalletSession(walletPackage)
  if(mode==='integrated'){$('saved-profiles-panel').hidden=false;try{catalog=new H3ProfileCatalog({storage:storage??globalThis.localStorage,locks})}catch(e){$('profile-catalog-status').textContent=e.message}}
  const clear=()=>{$('password').value='';$('recovery-input').value=''}
  const clearRecovery=()=>{$('generated-recovery').textContent=''}
  const refreshCatalog=()=>{
   if(!catalog)return
   try{const select=$('saved-profile'),chosen=select.value,records=catalog.list(),placeholder=document.createElement('option');placeholder.value='';placeholder.textContent='Select encrypted H3 profile';select.replaceChildren(placeholder)
    for(const record of records){const o=document.createElement('option');o.value=record.key;o.textContent=`Account ${record.accountIndex} · ${record.address.slice(0,12)}…${record.address.slice(-6)} · ${record.chainId.slice(-8)}`;select.append(o)}
    if(records.some(x=>x.key===chosen))select.value=chosen;$('profile-catalog-status').textContent=`${records.length} encrypted H3 profile(s) saved in this browser.`
   }catch(e){$('profile-catalog-status').textContent=e.message;$('saved-profile').replaceChildren()}
  }
  const refresh=()=>{
   const state=session.status,bound=state.state==='bound',hasWallet=Boolean(state.address),hasGenesis=Boolean(state.chainId)
   $('wallet-info').textContent=JSON.stringify(state,null,2);$('receive-address').value=state.address??''
   $('copy-address').disabled=!hasWallet;$('download-profile').disabled=!bound;$('sign-transfer').disabled=!bound
   $('select-profile').disabled=!hasGenesis;$('saved-profile').disabled=!catalog;$('unlock-saved-profile').disabled=!catalog||!hasGenesis||!$('saved-profile').value
   $('save-profile').disabled=!catalog||!bound;$('close-wallet').disabled=!hasWallet&&!hasGenesis
  }
  const run=async action=>{if(busy)return;busy=true;controls().forEach(x=>x.disabled=true);try{await action()}catch(e){report(e.message??'H3 wallet operation failed')}finally{clear();controls().forEach(x=>x.disabled=false);refresh();busy=false}}
  $('create').onclick=()=>run(async()=>{clearRecovery();const result=await session.create(Number($('account-index').value));profile=undefined;$('generated-recovery').textContent=result.recovery;report('New H3 test wallet. Save the complete LFR4 recovery phrase offline. Copy your complete compact receive address below.')})
  $('recover').onclick=()=>run(async()=>{clearRecovery();await session.recover($('recovery-input').value);profile=undefined;report('H3 LFR4 wallet recovered. Verify the trusted genesis before signing or exporting.')})
  $('bind-genesis').onclick=()=>run(async()=>{const raw=new Uint8Array(await file('genesis-file',4*1024*1024).arrayBuffer());await session.bindGenesis(raw,$('expected-chain-id').value.trim());report('Independently pinned H3 genesis verified. Create, recover or unlock an account; then export or sign when bound.')})
  $('select-profile').onclick=()=>run(async()=>{clearRecovery();profile=await session.selectProfile(await file('profile-file',16000).text(),$('password').value);$('profile-file').value='';report('Encrypted H3 profile verified against the independently pinned genesis.')})
  $('copy-address').onclick=()=>run(async()=>{const address=session.status.address;if(!address)throw new Error('Create or unlock an H3 account first')
   if(clipboard?.writeText){try{await clipboard.writeText(address);report('Complete compact H3 receive address copied.');return}catch{}}
   $('receive-address').focus?.();$('receive-address').select?.();report('Select and copy the complete receive address manually.')
  })
  $('download-profile').onclick=()=>run(async()=>{profile=await session.exportProfile($('password').value);download(JSON.stringify(profile,null,2),`${profile.address}.json`,'application/json');report('Encrypted chain-bound H3 profile downloaded. No private key or duplicate wallet ID in the public metadata.')})
  if(catalog){
   $('saved-profile').onchange=refresh
   $('unlock-saved-profile').onclick=()=>run(async()=>{clearRecovery();profile=await session.selectProfile(catalog.load($('saved-profile').value),$('password').value);report('Saved H3 encrypted profile verified and unlocked.')})
   $('save-profile').onclick=()=>run(async()=>{if(!profile)profile=await session.exportProfile($('password').value);await catalog.save(profile,session.status);refreshCatalog();$('saved-profile').value=profile.chainId+'/'+profile.address;report('Encrypted chain-bound profile saved locally. Existing backups are not overwritten.')})
   refreshCatalog()
  }
  $('sign-transfer').onclick=()=>run(async()=>{const tx=await session.signTransfer({recipient:$('recipient').value.trim(),amount:$('amount').value,nonce:Number($('nonce').value),timestamp:Number($('timestamp').value)});download(tx.bytes,`h3-transfer-${tx.nonce}.bin`,'application/octet-stream');report(`Signed ${tx.bytes.length}-byte H3 transfer downloaded; not broadcast or finalized.`)})
  $('hide-recovery').onclick=clearRecovery
  $('close-wallet').onclick=()=>{session.destroy();profile=undefined;clear();clearRecovery();$('receive-address').value='';location.reload()}
  events.addEventListener('pagehide',()=>{session.destroy();profile=undefined;clear();clearRecovery();$('receive-address').value=''})
  events.addEventListener('pageshow',e=>{if(e.persisted)location.reload()})
  refresh();report('Offline H3 compact-address wallet ready. No existing or classical account has been opened.');return true
 }catch(e){session?.destroy();report(e.message??'H3 wallet blocked');controls().forEach(x=>x.disabled=true);return false}
}
