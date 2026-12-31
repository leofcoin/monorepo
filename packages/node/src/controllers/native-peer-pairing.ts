/** A browser-selected native data source. The secret never becomes an app
 * setting, cookie, URL navigation or wallet credential. Only the authenticated
 * peer ID remains in memory; certified H3 data still travels over Swarm. */
const peerPattern=/^pq-peer1:[0-9a-f]{128}$/
const chainPattern=/^lfc-pq-research-h3:chain:[0-9a-f]{128}$/
export type NativePeerConnection='none'|'waiting'|'connected'|'verified'|'fresh'
export type NativePeerPairingState=Readonly<{peerId:string|null;connection:NativePeerConnection}>
let selection:string|null=null,connection:NativePeerConnection='none'
const listeners=new Set<(state:NativePeerPairingState)=>void>()
function notify(){const state=nativePeerPairingState();for(const f of [...listeners])try{f(state)}catch{}}
export function nativePeerPairingState():NativePeerPairingState{return Object.freeze({peerId:selection,connection})}
export function getPairedNativePeer(){return selection}
export function subscribeNativePeerPairing(listener:(state:NativePeerPairingState)=>void){listeners.add(listener);return ()=>listeners.delete(listener)}
export function clearNativePeerPairing(){pairingGeneration++;selection=null;connection='none';notify()}
export function setNativePeerConnection(peerId:string|null,value:Exclude<NativePeerConnection,'none'>){
 if(selection!==peerId||!selection||!['waiting','connected','verified','fresh'].includes(value)||connection===value)return
 connection=value;notify()
}
/** With a selected native peer, never quietly switch sources. */
export function selectedH3SyncPeers(peers:readonly string[],paired:string|null=selection){
 if(!paired)return [...peers].slice(0,5)
 return peers.includes(paired)?[paired]:[]
}
export function parseNativePeerPairing(value:unknown){
 const match=/^http:\/\/127\.0\.0\.1:([1-9]\d{0,4})\/#([A-Za-z0-9_-]{43})$/.exec(String(value??'').trim())
 if(!match||Number(match[1])>65535)throw Error('Use the complete private pairingUrl from your native node.')
 return {origin:'http://127.0.0.1:'+match[1],token:match[2]}
}
async function boundedResponse(response:Response):Promise<unknown>{
 if(!response.ok||response.headers.get('content-type')?.split(';')[0]!=='application/json')throw Error('Node pairing rejected. Open the current pairing file from your running native node.')
 const reader=response.body?.getReader()
 if(!reader)throw Error('Invalid node pairing response')
 const chunks:Uint8Array[]=[];let total=0
 try{while(true){const {done,value}=await reader.read();if(done)break;total+=value.byteLength;if(total>2048)throw Error('Invalid node pairing response');chunks.push(value)}}
 catch(error){await reader.cancel().catch(()=>{});throw error}
 const bytes=new Uint8Array(total);let offset=0;for(const value of chunks){bytes.set(value,offset);offset+=value.byteLength}
 return JSON.parse(new TextDecoder().decode(bytes))
}
let pairingGeneration=0
export async function pairNativePeer(value:unknown,expectedChainId:string,{fetcher=globalThis.fetch,signal}:{fetcher?:typeof fetch;signal?:AbortSignal}={}){
 if(!chainPattern.test(expectedChainId))throw Error('Invalid expected H3 network')
 const {origin,token}=parseNativePeerPairing(value),generation=++pairingGeneration
 const request=AbortSignal.timeout(6000),combined=signal?AbortSignal.any([signal,request]):request
 let result:unknown
 try {
  result=await boundedResponse(await fetcher(origin+'/pair',{method:'POST',headers:{Authorization:'Bearer '+token,'Content-Type':'application/json'},body:'{}',credentials:'omit',cache:'no-store',redirect:'error',referrerPolicy:'no-referrer',signal:combined}))
 }catch(error){if(combined.aborted)throw Error('Local node pairing timed out or was cancelled.');throw error}
 const valueRecord=result&&typeof result==='object'&&!Array.isArray(result)?result as Record<string,unknown>:null
 if(!valueRecord||Object.keys(valueRecord).sort().join(',')!=='chainId,peerId,protocol'||valueRecord.protocol!=='h3-native-peer-v1'||typeof valueRecord.peerId!=='string'||!peerPattern.test(valueRecord.peerId)||valueRecord.chainId!==expectedChainId)throw Error('Local node belongs to a different chain or returned an invalid peer identity.')
 if(generation!==pairingGeneration||combined.aborted)throw Error('Node pairing was superseded.')
 selection=valueRecord.peerId;connection='waiting';notify()
 return nativePeerPairingState()
}
