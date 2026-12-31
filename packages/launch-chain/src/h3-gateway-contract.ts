/** Local policy for private gateway sessions. Consensus state is replayed by
 * the ordinary H3 node; time is used only to fail closed on stale networking,
 * never to change the chain's deterministic register/grant/revoke transition. */
import {join,resolve} from 'node:path'
import {PqH3Wallet} from '@leofcoin/multi-wallet/pq-h3'
import {assertPqH3Address} from '@leofcoin/lib/pq-h3-address'
import {h3GatewayEnabledAt,h3GatewayAuthorizedOwners,isH3GatewayRegistered,isH3GatewayAllowed,verifyH3GatewayPeerProof,type H3GatewayRegistry} from '@leofcoin/lib/pq-h3-gateway-access'
import type {PqH3Genesis} from '@leofcoin/lib/pq-h3-genesis'
import {readBoundedFile} from './pq-profile.js'
import {ownerRoot,resolveH3WalletPackageDir} from './h3-profile.js'
import {verifiedFreshH3Tip} from '../../../packages/node/src/pq-h3-peer/link.js'
type CertifiedView={chainId:string;index:bigint;id:string;registry:H3GatewayRegistry}
type GatewayReplica={chainId:string;closed:boolean;tip:{index:bigint;id:string}|null;gatewayState():CertifiedView|undefined}
type FreshTip={chainId:string;index:bigint;id:string;startedAt:number;expiresAt:number}
export type GatewayProofRequest={role:'owner'|'client';localPeer:string;remotePeer:string;challenge:Uint8Array}
export type GatewayContractAccess={owner:string;chainId:string;account?:string;prove(request:GatewayProofRequest):Promise<Uint8Array>;verify(request:GatewayProofRequest&{proof:Uint8Array}):Promise<string|undefined>;stillAllowed(account:string):boolean}
type GatewayWallet=PqH3Wallet&{authorizeGatewayPeer(role:'owner'|'client',owner:string,localPeer:string,remotePeer:string,challenge:Uint8Array):Uint8Array}
export function createH3GatewayContractContext(genesis:PqH3Genesis,replica:GatewayReplica,root:string,passwordFile?:string){
 let wallet:GatewayWallet|undefined,opening:Promise<GatewayWallet>|undefined,closed=false
 let certified:FreshTip|undefined,lastAttempt=-Infinity
 const available=(requireCurrent=false)=>{
  const view=replica.gatewayState(),proof=certified,now=performance.now()
  // The same append-only independently verified replica cannot roll back. New
  // certified blocks apply immediately; ancestor evidence keeps ONLY its
  // original deadline while a new exact-tip quorum is being requested.
  return !closed&&!replica.closed&&view&&proof&&view.chainId===genesis.chainId&&view.index>=proof.index&&(view.index!==proof.index||view.id===proof.id)&&now>=proof.startedAt&&now<proof.expiresAt&&h3GatewayEnabledAt(genesis,view.index)&&(!requireCurrent||view.id===proof.id&&verifiedFreshH3Tip(proof,replica))?view:undefined
 }
 const registered=(owner:string,requireCurrent=false)=>{const s=available(requireCurrent);return !!s&&isH3GatewayRegistered(genesis,s.registry,owner,s.index)}
 const allowed=(owner:string,client:string,requireCurrent=false)=>{const s=available(requireCurrent);return !!s&&isH3GatewayAllowed(genesis,s.registry,owner,client,s.index)}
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
  needsFreshness(){
   const now=performance.now(),tip=replica.tip
   if(closed||!tip||now-lastAttempt<3000)return false
   const needed=!certified||certified.id!==tip.id||certified.expiresAt-now<20000
   if(needed)lastAttempt=now
   return needed
  },
  update(evidence:FreshTip|undefined){
   if(!closed&&evidence&&verifiedFreshH3Tip(evidence,replica)&&replica.gatewayState())certified=evidence
  },
  fresh(){return !!available(true)},
  async authorizedOwners():Promise<{fresh:boolean;owners:string[];total:number}>{
   try{if(!available(true))return {fresh:false,owners:[],total:0};const w=await open(),s=available(true);if(!s)return {fresh:false,owners:[],total:0};return {fresh:true,...h3GatewayAuthorizedOwners(genesis,s.registry,w.selectedAccount,s.index)}}catch{return {fresh:false,owners:[],total:0}}
  },
  async access(mode:'exit'|'client',target?:string):Promise<GatewayContractAccess>{
   const w=await open(),account=w.selectedAccount,owner=mode==='exit'?account:target!;assertPqH3Address(owner)
   if(mode==='exit'?!registered(owner,true):!allowed(owner,account,true))throw Error('No fresh certified gateway registration/grant for this wallet')
   return {owner,chainId:genesis.chainId,...(mode==='client'?{account}:{}),
    async prove({role,localPeer,remotePeer,challenge}){
     if(role!==(mode==='exit'?'owner':'client')||(mode==='exit'?!registered(owner,true):!allowed(owner,account,true)))throw Error('Fresh certified gateway permission required')
     const signature=w.authorizeGatewayPeer(role,owner,localPeer,remotePeer,challenge),proof=new Uint8Array(7219);proof.set(w.publicKey);proof.set(signature,2592);return proof
    },
    async verify({role,localPeer,remotePeer,challenge,proof}){
     if(role!==(mode==='exit'?'client':'owner'))return undefined
     try{const signer=verifyH3GatewayPeerProof(genesis.chainId,role,owner,remotePeer,localPeer,challenge,proof)
      return (mode==='exit'?allowed(owner,signer,true):signer===owner&&allowed(owner,account,true))?signer:undefined
     }catch{return undefined}
    },
    stillAllowed(client){return allowed(owner,client)&&(mode==='exit'||client===account)}
   }
  },
  async close(){closed=true;certified=undefined;await opening?.catch(()=>{});wallet?.destroy();wallet=undefined}
 }
}
export type H3GatewayContractContext=ReturnType<typeof createH3GatewayContractContext>
