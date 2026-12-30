import {H3PeerReplica,H3_PEER_RECORD_MAX} from './replica.js'
import {openH3PeerLink} from './link-browser.js'
import {publicChainId,publicGenesisBase64} from '@leofcoin/lib/pq-h3-public-profile'
const $=id=>document.getElementById(id)
let replica,link,busy=false
const report=message=>{$('status').textContent=message}
const controls=()=>{const connected=!!link;$('connect').disabled=busy||connected;$('sync').disabled=busy||!connected;$('disconnect').disabled=busy||!connected;$('send').disabled=busy||!connected;$('peer').disabled=busy||!connected}
const refresh=()=>{
 const select=$('peer'),current=select.value,peers=link?.peers??[]
 const options=peers.map(id=>{const option=document.createElement('option');option.value=id;option.textContent=id.slice(0,22)+'…'+id.slice(-10);return option})
 select.replaceChildren(...options);if(peers.includes(current))select.value=current
 $('peer-count').textContent=String(peers.length);$('own-peer').textContent=link?.peerId??'Not connected';$('balance').disabled=busy||!replica?.tip
 $('tip').textContent=replica?.tip?String(replica.tip.index)+' · '+replica.tip.id:'No independently verified block yet'
 controls()
}
const run=async action=>{if(busy)return;busy=true;controls();try{await action()}catch(e){report(String(e.message??e))}finally{busy=false;refresh()}}
$('connect').onclick=()=>run(async()=>{
 if(!globalThis.isSecureContext||window.top!==window)throw Error('Use a trusted top-level secure origin')
 const file=$('genesis').files[0],expectedChainId=$('chain').value.trim(),star=$('star').value.trim()
 if(file&&(file.size<1||file.size>4*1024*1024))throw Error('Select the bounded canonical H3 genesis binary')
 if(!file&&expectedChainId!==publicChainId)throw Error('Custom chains require their own canonical genesis file')
 const raw=file?new Uint8Array(await file.arrayBuffer()):Uint8Array.from(atob(publicGenesisBase64),c=>c.charCodeAt(0))
 const r=await H3PeerReplica.open({genesisBytes:raw,expectedChainId,workerURL:new URL('./workers/machine-worker.js',import.meta.url)})
 try{
  const next=await openH3PeerLink({replica:r,genesisBytes:raw,expectedChainId,stars:[star],allowLoopback:star.startsWith('ws://127.0.0.1:')&&(location.hostname==='127.0.0.1'||location.hostname==='localhost')})
  replica=r;link=next
  report('H3 peer started. Only authenticated PQ peers are visible. Sync certified records from any available peer.')
 }catch(e){r.close();throw e}
})
$('sync').onclick=()=>run(async()=>{if(!$('peer').value)throw Error('Wait for an authenticated peer');const result=await link.syncFrom($('peer').value);if(!result){report('Verified '+replica.count+' records so far. Continue syncing to verify the remaining prefix.');return}report('Independently executed certified H3 prefix. Tip '+result.index)})
$('send').onclick=()=>run(async()=>{const f=$('transfer').files[0];if(!f||f.size<1||f.size>16384)throw Error('Select an exact signed H3 binary transfer, never a wallet profile');const result=await link.submitTo($('peer').value,new Uint8Array(await f.arrayBuffer()));report('Peer queued '+result.id+'; not durable or finalized. Verify against the certified chain.');$('transfer').value=''})
$('balance').onclick=()=>run(async()=>{const address=$('account-query').value.trim(),amount=await replica.balance(address);$('balance-result').textContent=String(amount)+' base units in independently executed state.'})
$('disconnect').onclick=()=>run(async()=>{const old=link;link=undefined;replica?.close();replica=undefined;await old?.close();report('Disconnected. Session keys and temporary replica closed.')})
const timer=setInterval(()=>{if(!busy&&link)refresh()},1000)
addEventListener('pagehide',()=>{clearInterval(timer);replica?.close();void link?.close()})
$('chain').value=publicChainId
refresh()
report('H3 peer-to-peer research browsernode ready. This is a separate, experimental network profile; no classical fallback.')
