import {normalizeH3Profile} from './pq-h3-wallet-session.js'
export const H3_PROFILE_CATALOG_KEY='leofcoin:pq-h3:encrypted-wallet-profiles:lfc-v2'
const MAX=20,MAX_CATALOG=MAX*16000+1024
const key=p=>p.chainId+'/'+p.address
/** Encrypted files only, chain+address identity, no v8 or classical cache read. */
export class H3ProfileCatalog{
 #storage;#locks
 constructor({storage,locks}){if(!storage?.getItem||!storage?.setItem)throw new Error('Encrypted local profile storage unavailable');this.#storage=storage;this.#locks=locks}
 #read(){
  const raw=this.#storage.getItem(H3_PROFILE_CATALOG_KEY);if(raw==null)return []
  if(typeof raw!=='string'||raw.length>MAX_CATALOG)throw new Error('Invalid H3 catalog; preserved unchanged')
  const d=JSON.parse(raw)
  if(!d||Object.keys(d).sort().join(',')!=='profiles,version'||d.version!==1||!Array.isArray(d.profiles)||d.profiles.length>MAX)throw new Error('Invalid H3 catalog; preserved unchanged')
  const profiles=d.profiles.map(normalizeH3Profile);if(new Set(profiles.map(key)).size!==profiles.length)throw new Error('Duplicate H3 profiles; preserved unchanged');return profiles
 }
 list(){return this.#read().map(p=>({key:key(p),chainId:p.chainId,address:p.address,accountIndex:p.accountIndex}))}
 load(id){const p=this.#read().find(x=>key(x)===id);if(!p)throw new Error('Saved H3 profile not found');return p}
 async save(profile,active){
  const p=normalizeH3Profile(profile)
  if(active?.state!=='bound'||p.chainId!==active.chainId||p.address!==active.address||p.accountIndex!==active.accountIndex)throw new Error('Only the live verified H3 wallet profile can be saved')
  if(!this.#locks?.request)throw new Error('Web Locks required for local profile storage; download the encrypted backup instead')
  return this.#locks.request(H3_PROFILE_CATALOG_KEY,{mode:'exclusive'},lock=>{
   if(!lock)throw new Error('Exclusive H3 profile lock unavailable')
   const current=this.#read(),old=current.find(x=>key(x)===key(p))
   if(old){if(JSON.stringify(old)!==JSON.stringify(p))throw new Error('Existing encrypted backup preserved; download the new one separately');return false}
   if(current.length>=MAX)throw new Error('H3 profile catalog full')
   current.push(p);const raw=JSON.stringify({version:1,profiles:current});if(raw.length>MAX_CATALOG)throw new Error('H3 profile catalog too large')
   this.#storage.setItem(H3_PROFILE_CATALOG_KEY,raw);return true
  })
 }
}
