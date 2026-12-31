// Synthetic only: real browser pairing helper and the production H3 Swarm
// transport/independent replay. No production wallet, network or state.
import { pairNativePeer, getPairedNativePeer, selectedH3SyncPeers, nativePeerPairingState } from '../../src/controllers/native-peer-pairing.ts'
import { H3PeerReplica } from '../../src/pq-h3-peer/replica.js'
import { MemoryH3RecordStorage } from '../../src/pq-h3-peer/record-storage.js'
import { openH3PeerLink } from '../../src/pq-h3-peer/link-browser.js'
let link,replica
globalThis.fixturePair=async({url,chainId})=>pairNativePeer(url,chainId)
globalThis.fixtureConnect=async({genesisBase64,chainId,star})=>{
 const genesisBytes=Uint8Array.from(atob(genesisBase64),c=>c.charCodeAt(0))
 replica=await H3PeerReplica.open({genesisBytes,expectedChainId:chainId,workerURL:new URL('/workers/machine-worker.js',location.origin),recordStorage:new MemoryH3RecordStorage()})
 link=await openH3PeerLink({replica,genesisBytes,expectedChainId:chainId,stars:[star],allowLoopback:true})
 return link.peerId
}
globalThis.fixturePeers=()=>link?.peers??[]
globalThis.fixtureSync=async address=>{
 const candidates=selectedH3SyncPeers(link.peers)
 if(candidates.length!==1||candidates[0]!==getPairedNativePeer())throw Error('Selected native peer unavailable; no fallback')
 await link.syncFrom(candidates[0])
 return {source:candidates[0],tip:replica.tip?.id,balance:String(await replica.balance(address)),pairing:nativePeerPairingState()}
}
globalThis.fixtureClose=async()=>{await link?.close();replica?.close()}
globalThis.fixtureReady=true
