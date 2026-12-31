/** A certified prefix can make progress without reaching the peer's advertised
 * tip. Only a successful full sync at the current local count permits signing
 * or sending; a later partial append invalidates an earlier peer's sync. */
type Prefix={count:number,tip:unknown}
type PeerSync={peers:string[],syncFrom(id:string):Promise<unknown>}
export async function syncCertifiedPrefix(replica:Prefix,link:PeerSync,stopped:()=>boolean,onError?:(error:unknown)=>void){
 const before=replica.count
 let syncedCount=-1
 for(const peer of link.peers.slice(0,5)){
  if(stopped())break
  try{if(await link.syncFrom(peer))syncedCount=replica.count}catch(error){onError?.(error)}
 }
 return {synced:!stopped()&&Boolean(replica.tip)&&syncedCount===replica.count,progress:replica.count>before}
}
export async function awaitCertifiedPrefix(replica:Prefix,link:PeerSync,stopped:()=>boolean,clock=()=>performance.now(),pause=()=>new Promise<void>(r=>setTimeout(r,400)),stallMs=30000,onProgress?:(count:number,peers:number)=>void){
 let lastProgress=clock()
 while(!stopped()){
  const {synced,progress}=await syncCertifiedPrefix(replica,link,stopped)
  if(synced)return
  onProgress?.(replica.count,link.peers.length)
  if(progress)lastProgress=clock()
  if(clock()-lastProgress>=stallMs)break
  await pause()
 }
 throw Error('No current certified H3 history available; no new transfer signed or sent')
}

/** Operational freshness is a verified live quorum and exact local tip,
 * never the historical block's timestamp or one peer's sync receipt. */
export function assertFreshGatewayTip(tip:{index:bigint;id:string}|null,last:{index:number|bigint;hash?:string}|undefined,verifiedQuorum:boolean){
 if(!verifiedQuorum||!tip||!last||BigInt(last.index)!==tip.index||last.hash!==tip.id)throw Error('Fresh certified H3 quorum required for gateway access or expired-signature recovery')
}
