/** Local policy for private gateway sessions. Consensus state is replayed by
 * the ordinary H3 node; time is used only to fail closed on stale networking,
 * never to change the chain's deterministic register/grant/revoke transition. */
import {join,resolve} from 'node:path'
import {PqH3Wallet} from '@leofcoin/multi-wallet/pq-h3'
import {assertPqH3Address} from '@leofcoin/lib/pq-h3-address'
import {h3GatewayEnabledAt,advanceH3GatewayRegistry,isH3GatewayRegistered,isH3GatewayAllowed,verifyH3GatewayPeerProof,type H3GatewayRegistry} from '@leofcoin/lib/pq-h3-gateway-access'
import type {PqH3Genesis} from '@leofcoin/lib/pq-h3-genesis'
import {readBoundedFile} from './pq-profile.js'
import {ownerRoot,resolveH3WalletPackageDir} from './h3-profile.js'
const MAX_FINALITY_AGE=120_000,MAX_SYNC_AGE=45_000,MAX_FUTURE=15_000
export type GatewayProofRequest={role:'owner'|'client';localPeer:string;remotePeer:string;challenge:Uint8Array}
export type GatewayContractAccess={owner:string;chainId:string;account?:string;prove(request:GatewayProofRequest):Promise<Uint8Array>;verify(request:GatewayProofRequest&{proof:Uint8Array}):Promise<string|undefined>;stillAllowed(account:string):boolean}
type GatewayWallet=PqH3Wallet&{authorizeGatewayPeer(role:'owner'|'client',owner:string,localPeer:string,remotePeer:string,challenge:Uint8Array):Uint8Array}
export function createH3GatewayContractContext(genesis:PqH3Genesis,root:string,passwordFile?:string){
 let wallet:GatewayWallet|undefined,opening:Promise<GatewayWallet>|undefined,closed=false
 let certified:{registry:H3GatewayRegistry;height:bigint;timestamp:number;checkedAt:number}|undefined
 const available=()=>{const s=certified,age=Date.now()-(s?.timestamp??0);return !closed&&s&&performance.now()-s.checkedAt<=MAX_SYNC_AGE&&age>=-MAX_FUTURE&&age<=MAX_FINALITY_AGE?s:undefined}
 const registered=(owner:string)=>{const s=available();return !!s&&isH3GatewayRegistered(genesis,s.registry,owner,s.height)}
 const allowed=(owner:string,client:string)=>{const s=available();return !!s&&isH3GatewayAllowed(genesis,s.registry,owner,client,s.height)}
 const open=async()=>{
  if(closed)throw Error('Gateway contract context closed')
  if(wallet)return wallet
  if(!opening)opening=(async()=>{
   await resolveH3WalletPackageDir('');await ownerRoot(root)
   const w=new PqH3Wallet() as GatewayWallet
   try{await w.importProfile((await readBoundedFile(passwordFile?resolve(passwordFile):join(root,'.h3-wallet-password'),4096,true)).trim(),JSON.parse(await readBoundedFile(join(root,'h3-wallet.json'),24000,true)),genesis.chainId);if(typeof w.authorizeGatewayPeer!=='function')throw Error('Qualified gateway wallet proof provider required');if(closed)throw Error('Gateway contract context closed');wallet=w;return w}catch(error){w.destroy();throw error}
  })().finally(()=>{opening=undefined})
  return opening
 }
 return {
  // Called only after an authenticated peer completely synchronizes the
  // independently verified replica; the previous state ages out on failure.
  update(snapshot:{gatewayAccess?:H3GatewayRegistry;snapshot?:{lastBlock?:{index:number|bigint;timestamp?:number}}}){
   if(closed)return
   const registry=snapshot.gatewayAccess,last=snapshot.snapshot?.lastBlock,timestamp=last?.timestamp
   if(!last||!registry||registry.chainId!==genesis.chainId||typeof timestamp!=='number'||!Number.isSafeInteger(timestamp)){certified=undefined;return}
   const height=BigInt(last.index);if(!h3GatewayEnabledAt(genesis,height)||(certified&&height<certified.height)){certified=undefined;return}
   try{certified={registry:advanceH3GatewayRegistry(genesis,registry,height),height,timestamp,checkedAt:performance.now()}}catch{certified=undefined}
  },
  async access(mode:'exit'|'client',target?:string):Promise<GatewayContractAccess>{
   const w=await open(),account=w.selectedAccount,owner=mode==='exit'?account:target!;assertPqH3Address(owner)
   if(mode==='exit'?!registered(owner):!allowed(owner,account))throw Error('No fresh certified gateway registration/grant for this wallet')
   return {owner,chainId:genesis.chainId,...(mode==='client'?{account}:{}),
    async prove({role,localPeer,remotePeer,challenge}){
     if(role!==(mode==='exit'?'owner':'client')||(mode==='exit'?!registered(owner):!allowed(owner,account)))throw Error('Fresh certified gateway permission required')
     const signature=w.authorizeGatewayPeer(role,owner,localPeer,remotePeer,challenge),proof=new Uint8Array(7219);proof.set(w.publicKey);proof.set(signature,2592);return proof
    },
    async verify({role,localPeer,remotePeer,challenge,proof}){
     if(role!==(mode==='exit'?'client':'owner'))return undefined
     try{const signer=verifyH3GatewayPeerProof(genesis.chainId,role,owner,remotePeer,localPeer,challenge,proof)
      return (mode==='exit'?allowed(owner,signer):signer===owner&&allowed(owner,account))?signer:undefined
     }catch{return undefined}
    },
    stillAllowed(client){return allowed(owner,client)&&(mode==='exit'||client===account)}
   }
  },
  async close(){closed=true;certified=undefined;await opening?.catch(()=>{});wallet?.destroy();wallet=undefined}
 }
}
export type H3GatewayContractContext=ReturnType<typeof createH3GatewayContractContext>
