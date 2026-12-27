/** Test-only research participant in an actual private PQ validator process.
 * Uses the existing lease-gated mutual TLS connection for private rows. The
 * extra signed request binds exact sender, receiver, epoch and payload to
 * fixture ledger identities because the Peernet request handler receives
 * bytes, not a peer identity. These synthetic keys/rows and this research
 * protocol are NOT approved production cryptography or a live beacon. */
import { mkdir, lstat, open } from 'node:fs/promises'
import { constants } from 'node:fs'
import { randomBytes } from 'node:crypto'
import { join,dirname } from 'node:path'
import { sha256 } from '@noble/hashes/sha2.js'
import { bytesToHex, hexToBytes } from '@noble/hashes/utils.js'
import { encodeWire,decodeWire } from '@leofcoin/binary'
import { PQ_NETWORK, PQ_SIGNATURE_BYTES, verifyPqDigest, pqPublicKey, isPqIdentityProvider, type PqIdentityProvider } from '@leofcoin/lib/pq'
import { makeResearchDealer, researchTranscriptDigest, verifyResearchRow, researchOpening } from './pq-mulberry.ts'
import { researchApprovalDigest, researchSelectionDigest, recoverResearchBeacon } from './pq-beacon-flow.ts'
import { reserveResearchDigest, reserveResearchRelease } from './pq-beacon-journal.ts'
import { ResearchBeaconRowVault } from './pq-beacon-row-vault.ts'
import { replayExecutedResearchBeacon } from './pq-beacon-executed-source.ts'
import type { ResearchBeaconSession, ResearchEvidence, SelectionEvidence } from './pq-beacon-state.ts'

const METHOD='research-beacon-actual-private-v1',MAX=2*1024*1024
const same=(a:unknown,b:unknown)=>JSON.stringify(a)===JSON.stringify(b)
const exact=(v:unknown,keys:string[])=>!!v&&typeof v==='object'&&!Array.isArray(v)&&Object.keys(v).length===keys.length&&keys.every(k=>Object.hasOwn(v,k))
const syncDir=async(path:string)=>{const fd=await open(path,'r');try{await fd.sync()}finally{await fd.close()}}
const privateDirectory=async(path:string)=>{await mkdir(path,{mode:0o700,recursive:true});const stat=await lstat(path);if(!stat.isDirectory()||(stat.mode&0o077)!==0)throw Error('private research participant directory required')}
/** Canonical application-wire preimage, rather than object insertion-order
 * JSON. This is only the test context; the production hash suite remains open. */
export const researchPrivateRequestDigest=(session:ResearchBeaconSession,from:string,to:string,kind:string,payload:unknown)=>
  sha256(encodeWire('chain-benchmark',{scope:['leofcoin:test-only:executed-beacon-request:v1',session.chainId,session.sessionId,session.validatorsAddress,session.commitmentContract,'1',String(session.batchSize),session.committee,from,to,kind],payload}))
/** Fixture-only key supply so a killed synthetic validator can reopen its
 * encrypted rows. Real deployment MUST use a separately secured key source,
 * not this adjacent test key file. The vault itself never stores the key. */
async function fixtureVaultKey(root:string){
  const path=join(root,'synthetic-vault-master.bin'),vaultRoot=join(root,'encrypted-rows')
  const read=async()=>{const f=await open(path,constants.O_RDONLY|constants.O_NOFOLLOW);try{
    const stat=await f.stat()
    if(!stat.isFile()||(stat.mode&0o077)!==0||stat.size!==32||typeof process.getuid==='function'&&stat.uid!==process.getuid())throw Error('invalid synthetic vault key file')
    const key=await f.readFile();if(key.length!==32)throw Error('invalid synthetic vault key length');return key
  }finally{await f.close()}}
  try{return await read()}catch(error){if((error as NodeJS.ErrnoException).code!=='ENOENT')throw error}
  try{await lstat(vaultRoot);throw Error('encrypted research rows exist but synthetic vault key is unavailable')}
  catch(error){if((error as NodeJS.ErrnoException).code!=='ENOENT')throw error}
  const generated=randomBytes(32)
  try{
    const f=await open(path,'wx',0o600);try{await f.writeFile(generated);await f.sync()}finally{await f.close()}
    await syncDir(root);return Buffer.from(generated)
  }finally{generated.fill(0)}
}
type ResearchIdentity=PqIdentityProvider & {readonly locked?:boolean;readonly chainId?:string;deriveBeaconStorageKey?():Uint8Array}
type ResearchKeySource='synthetic-fixture-only'|'wallet-v8'
/** The requested live wallet binding must be exact; never create a substitute
 * key or read a persisted fixture key if this capability is absent. */
export function requireLiveResearchWallet(identity:unknown,chainId:string,recipient:string):asserts identity is ResearchIdentity{
  if(!isPqIdentityProvider(identity)||identity.selectedAccount!==recipient)throw Error('research wallet identity mismatch')
  const wallet=identity as ResearchIdentity
  if(wallet.chainId!==chainId||wallet.locked!==false||typeof wallet.deriveBeaconStorageKey!=='function')
    throw Error('live chain-bound v8 research wallet required')
}
export async function researchWalletVaultKey(identity:unknown,chainId:string,recipient:string,root:string){
  requireLiveResearchWallet(identity,chainId,recipient)
  // Even an existing synthetic key file may not be silently used/ignored.
  try{await lstat(join(root,'synthetic-vault-master.bin'));throw Error('adjacent fixture master key forbidden in wallet-v8 mode')}
  catch(error){if((error as NodeJS.ErrnoException).code!=='ENOENT')throw error}
  requireLiveResearchWallet(identity,chainId,recipient)
  const key=identity.deriveBeaconStorageKey!()
  if(!(key instanceof Uint8Array)||key.length!==32){if(key instanceof Uint8Array)key.fill(0);throw Error('invalid wallet-derived research storage key')}
  return key
}
type Roster=Readonly<Record<string,string>>
type Args=Parameters<typeof replayExecutedResearchBeacon>
export async function createResearchChainParticipant(input:{
  chain:Args[0];stores:Args[1];genesis:Args[2];session:ResearchBeaconSession;roster:Roster;identity:ResearchIdentity;peer:any;root:string;keySource?:ResearchKeySource;initialSidecars?:Record<string,ResearchEvidence>
}){
  const {chain,stores,genesis,identity,peer,root}=input
  const session=structuredClone(input.session),roster=Object.freeze({...input.roster}),address=identity.selectedAccount
  const currentMembers=(await chain.staticCall(genesis.addresses.validators,'validators',[]) as string[]).slice().sort()
  if(session.batchSize!==1||session.chainId!==genesis.chainId||session.validatorsAddress!==genesis.addresses.validators||
    !same(session.committee,currentMembers)||session.committee.length!==4||!session.committee.includes(address)||
    !same(Object.keys(roster).sort(),[...session.committee])||new Set(Object.values(roster)).size!==session.committee.length||
    roster[address]!==peer.id||peer.transportSecurity?.leaseAdmission!=='trusted-directory-v1')throw Error('invalid independently configured private research roster')
  for(const member of session.committee){
    pqPublicKey(member)
    if(!/^pq-peer-[A-Za-z0-9_-]{86}$/.test(roster[member])||member!==address&&peer.connections[roster[member]]?.transportSecurity?.leaseAdmission!=='trusted-directory-v1')
      throw Error('private authenticated research peer unavailable')
  }
  const initial=await replayExecutedResearchBeacon(chain,stores,genesis,session,input.initialSidecars??{})
  if(initial.snapshot.lastRelease)throw Error('research participant session already released')
  await privateDirectory(root);await syncDir(dirname(root));const journal=join(root,'journal');await privateDirectory(journal);await syncDir(root)
  const keySource=input.keySource??'synthetic-fixture-only'
  if(keySource!=='wallet-v8'&&keySource!=='synthetic-fixture-only')throw Error('invalid research custody mode')
  let closed=false
  const requireCustodyLive=()=>{
    if(closed)throw Error('research participant closed')
    if(keySource==='wallet-v8')requireLiveResearchWallet(identity,session.chainId,address)
  }
  // Acquire the chain-bound key only for a specific vault operation. The
  // participant does not retain a decrypted master key during idle periods;
  // wallet lock and participant close fail closed before/after async IO.
  const useVault=async<T>(operation:(vault:ResearchBeaconRowVault)=>Promise<T>)=>{
    requireCustodyLive()
    const key=keySource==='wallet-v8'?await researchWalletVaultKey(identity,session.chainId,address,root):await fixtureVaultKey(root)
    let opened:ResearchBeaconRowVault|undefined
    try{
      opened=await ResearchBeaconRowVault.open(join(root,'encrypted-rows'),{chainId:session.chainId,sessionId:session.sessionId,epoch:'1',recipient:address},key)
    }finally{key.fill(0)}
    try{
      requireCustodyLive()
      const result=await operation(opened)
      try{requireCustodyLive()}catch(error){if(result instanceof Uint8Array)result.fill(0);throw error}
      return result
    }finally{opened.close()}
  }
  await useVault(async()=>undefined)
  const epoch={chainId:session.chainId,sessionId:session.sessionId,epoch:'1',batchSize:1,committee:[...session.committee]}
  const self=epoch.committee.indexOf(address)+1,ctx=(dealer:number)=>({sessionId:epoch.sessionId,epoch:'1',dealer,members:epoch.committee.length,batchSize:1})
  let authorized:{tip:{index:string;hash:string};selection:SelectionEvidence}|undefined
  const scope=(from:string,to:string,kind:string,payload:unknown)=>researchPrivateRequestDigest(session,from,to,kind,payload)
  async function saveRow(dealer:number,transcript:any,row:any){
    requireCustodyLive()
    if(row?.receiver!==self||!verifyResearchRow(transcript,row,ctx(dealer)))throw Error('invalid private research row')
    const publicDigest=researchTranscriptDigest(transcript,ctx(dealer))
    const record=encodeWire('chain-benchmark',{transcript,row,publicDigest})
    try{await useVault(vault=>vault.reserve(dealer,publicDigest,record))}finally{record.fill(0)}
    const digest=researchApprovalDigest(epoch,dealer,publicDigest)
    requireCustodyLive()
    await reserveResearchDigest(journal,['approval',epoch.chainId,epoch.sessionId,address,epoch.epoch,String(dealer)],digest)
    requireCustodyLive()
    return {validator:address,signature:bytesToHex(await identity.sign(digest))}
  }
  async function currentAuthorization(){
    requireCustodyLive()
    const a=authorized,tip=await chain.lastBlock
    if(!a||String(tip.index)!==a.tip.index||tip.hash!==a.tip.hash)throw Error('opening not authorized by local finalized executed selection')
    requireCustodyLive()
    return a
  }
  async function openSlot(dealer:number,round:string){
    const a=await currentAuthorization(),selected=a.selection.selected.find(p=>p.dealer===dealer)
    if(round!=='1'||!selected)throw Error('opening not authorized by local finalized executed selection')
    const bytes=await useVault(vault=>vault.load(dealer,selected.digest))
    try{
      requireCustodyLive()
      const item=decodeWire('chain-benchmark',bytes)
      if(!exact(item,['transcript','row','publicDigest'])||item.publicDigest!==selected.digest||researchTranscriptDigest(item.transcript,ctx(dealer))!==selected.digest||
        item.row.receiver!==self||!verifyResearchRow(item.transcript,item.row,ctx(dealer)))throw Error('persisted private row does not match finalized selection')
      return researchOpening(item.row,1)
    }finally{bytes.fill(0)}
  }
  async function receive(message:any){
    if(!exact(message,['from','to','kind','payload','signature'])||!epoch.committee.includes(message.from)||message.to!==address||
      !['share','open'].includes(message.kind)||typeof message.signature!=='string'||message.signature.length!==PQ_SIGNATURE_BYTES*2||
      !/^[0-9a-f]+$/.test(message.signature)||!verifyPqDigest(message.from,hexToBytes(message.signature),scope(message.from,address,message.kind,message.payload),epoch.chainId))
      throw Error('unauthenticated private research request')
    if(message.kind==='share'){
      const tip=await chain.lastBlock
      if(authorized||initial.snapshot.selection||String(tip.index)!==initial.snapshot.tip.index||tip.hash!==initial.snapshot.tip.hash||!exact(message.payload,['transcript','row']))throw Error('research share phase closed')
      const dealer=epoch.committee.indexOf(message.from)+1
      return saveRow(dealer,message.payload.transcript,message.payload.row)
    }
    if(!exact(message.payload,['dealer','round'])||!Number.isInteger(message.payload.dealer))throw Error('invalid research opening request')
    return openSlot(message.payload.dealer,message.payload.round)
  }
  const response=(value:unknown)=>new peer.protos['peernet-response']({response:encodeWire('chain-benchmark',value)})
  peer.addRequestHandler(METHOD,async(bytes:Uint8Array)=>{
    try{
      if(!(bytes instanceof Uint8Array)||!bytes.length||bytes.length>MAX)throw Error('invalid private research frame')
      return response({ok:true,value:await receive(decodeWire('chain-benchmark',bytes))})
    }catch(error){return response({ok:false,error:/opening not authorized/.test(String((error as Error).message))?'opening not authorized by finalized local selection':'private research request rejected'})}
  })
  async function request(to:string,kind:string,payload:unknown){
    if(!epoch.committee.includes(to))throw Error('unknown research recipient')
    const message={from:address,to,kind,payload,signature:bytesToHex(await identity.sign(scope(address,to,kind,payload)))}
    if(to===address)return receive(message)
    const remote=peer.connections[roster[to]]
    if(!remote?.connected||remote.transportSecurity?.leaseAdmission!=='trusted-directory-v1')throw Error('private authenticated research recipient unavailable')
    const bytes=encodeWire('chain-benchmark',message)
    if(bytes.length>MAX)throw Error('oversized private research frame')
    const packet=await peer.prepareMessage(new peer.protos['peernet-request']({request:METHOD,requested:bytes}))
    const raw=await remote.request(packet.encoded)
    if(!(raw instanceof Uint8Array)||raw.length>MAX+65536)throw Error('invalid private research response')
    const value=new peer.protos['peernet-response'](raw).decoded.response
    if(!(value instanceof Uint8Array)||value.length>MAX)throw Error('invalid research response frame')
    const reply=decodeWire('chain-benchmark',value)
    if(!reply.ok)throw Error(String(reply.error??'research request denied'))
    return reply.value
  }
  return {
    storageProfile:'native-aes-256-gcm-hkdf-sha512-research-v1',
    keySource,
    close(){closed=true},
    async produce(){
      requireCustodyLive()
      if(authorized)throw Error('dealer phase closed')
      const empty=await replayExecutedResearchBeacon(chain,stores,genesis,session,{})
      if(empty.snapshot.selection||empty.snapshot.lastRelease)throw Error('dealer phase closed')
      const {transcript,privateRows}=makeResearchDealer(ctx(self)),digest=researchTranscriptDigest(transcript,ctx(self))
      const approvals=await Promise.all(epoch.committee.map((member,i)=>request(member,'share',{transcript,row:privateRows[i]})))
      approvals.sort((a,b)=>a.validator<b.validator?-1:1)
      if(!same(approvals.map(a=>a.validator),epoch.committee))throw Error('dealer approval identities mismatch')
      const approvalDigest=researchApprovalDigest(epoch,self,digest)
      if(!approvals.every(a=>verifyPqDigest(a.validator,hexToBytes(a.signature),approvalDigest,epoch.chainId)))throw Error('invalid dealer approval')
      return {dealer:self,digest,transcript,approvals:approvals.slice(0,3)}
    },
    async probeEarly(input:{peer:string;dealer:number}){
      try{await request(input.peer,'open',{dealer:input.dealer,round:'1'});return false}catch(error){if(!/opening not authorized/.test(String((error as Error).message)))throw error;return true}
    },
    async authorize(sidecars:Record<string,ResearchEvidence>){
      requireCustodyLive()
      const verified=await replayExecutedResearchBeacon(chain,stores,genesis,session,sidecars)
      const selection=Object.values(sidecars).find((s):s is SelectionEvidence=>s.kind==='select')
      if(!selection||verified.snapshot.selection?.epoch!=='1'||verified.snapshot.lastRelease||verified.preview!==null||!same(selection.selected,verified.snapshot.selection.selected))throw Error('missing local finalized executed selection')
      authorized={tip:verified.snapshot.tip,selection:structuredClone(selection)}
      return {tip:authorized.tip,tau:verified.snapshot.selection.tau}
    },
    async derive(holders:string[]){
      const a=await currentAuthorization()
      if(!Array.isArray(holders)||holders.length!==2||new Set(holders).size!==2||holders.some(h=>!epoch.committee.includes(h)))throw Error('invalid research holder subset')
      const contributions=await Promise.all(a.selection.selected.map(async(entry,i)=>({...a.selection.certified[i],
        openings:await Promise.all(holders.map(peer=>request(peer,'open',{dealer:entry.dealer,round:'1'})))})))
      const result=recoverResearchBeacon(epoch,'1',a.selection.selected,contributions)
      if(!result||result.tau!==researchSelectionDigest(epoch,a.selection.selected))throw Error('research output unavailable')
      await currentAuthorization()
      const context={network:PQ_NETWORK,chainId:epoch.chainId,sessionId:epoch.sessionId,epoch:'1',round:'1',batchSize:1,tau:result.tau,committee:epoch.committee}
      const digest=await reserveResearchRelease(journal,context,address,result.output)
      requireCustodyLive()
      return {context,output:result.output,openings:contributions.map(c=>c.openings),release:{validator:address,signature:bytesToHex(await identity.sign(digest))}}
    }
  }
}
