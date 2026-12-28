import { H3ChatSession } from './pq-h3-chat.js'
import { assertPqH3Address } from '@leofcoin/lib/pq-h3-address'
import { assertPqH3Id } from '@leofcoin/lib/pq-h3-profile'
import { validatePqH3Genesis } from '@leofcoin/lib/pq-h3-genesis'
import { encodeH3UnsignedTransfer, signH3Transfer, verifiedH3TransferBytes } from '@leofcoin/lib/pq-h3-transactions'

export const H3_PROFILE_FORMAT='leofcoin:pq-h3-research-wallet-profile'
const NETWORK='leofcoin:pq-research-h3',SCHEME='ML-DSA-87:pure:h3-research:v1'
export function assertPqH3WalletPackage(provider){
  if(provider?.PQ_H3_NETWORK!==NETWORK||provider.PQ_H3_SCHEME!==SCHEME||provider.PQ_H3_RECOVERY_FORMAT!=='LFR4'||
    provider.PQ_H3_WALLET_PROFILE_FORMAT!==H3_PROFILE_FORMAT||typeof provider.PqH3Wallet!=='function'||
    typeof provider.PqH3Wallet.prototype.signPreimage!=='function'||typeof provider.PqH3Wallet.prototype.importProfile!=='function')
    throw new Error('Exact built H3 compact-address wallet is required. No legacy fallback.')
  return provider.PqH3Wallet
}
export function normalizeH3Profile(input){
  if(typeof input==='string'){if(!input.length||input.length>16000)throw new Error('Invalid bounded H3 profile');input=JSON.parse(input)}
  if(!input||typeof input!=='object'||Array.isArray(input)||Object.keys(input).sort().join(',')!=='accountIndex,address,chainId,encryptedBackup,format,network,scheme,version'||
    input.format!==H3_PROFILE_FORMAT||input.network!==NETWORK||input.scheme!==SCHEME||input.version!==1||
    !Number.isSafeInteger(input.accountIndex)||input.accountIndex<0||input.accountIndex>0xffffffff||
    typeof input.encryptedBackup!=='string'||input.encryptedBackup.length<1||input.encryptedBackup.length>8192||!/^[1-9A-HJ-NP-Za-km-z]+$/.test(input.encryptedBackup))
    throw new Error('Invalid H3 encrypted profile; no old wallet or plaintext data accepted')
  assertPqH3Address(input.address);assertPqH3Id(input.chainId,'chain')
  return {format:H3_PROFILE_FORMAT,version:1,network:NETWORK,scheme:SCHEME,chainId:input.chainId,accountIndex:input.accountIndex,address:input.address,encryptedBackup:input.encryptedBackup}
}
export class PqH3WalletSession{
  #Wallet;#wallet;#genesis;#chat;#busy=false;#closed=false
  constructor(provider){this.#Wallet=assertPqH3WalletPackage(provider)}
  get status(){return Object.freeze({state:this.#closed?'closed':this.#wallet?(this.#genesis?'bound':'unbound'):(this.#genesis?'genesis-ready':'idle'),address:this.#wallet?.selectedAccount,accountIndex:this.#wallet?.accountIndex,chainId:this.#genesis?.chainId})}
  #live(){if(this.#closed)throw new Error('H3 wallet session closed; reload to open a fresh realm')}
  async #exclusive(action){this.#live();if(this.#busy)throw new Error('Another H3 wallet operation is in progress');this.#busy=true;try{return await action()}finally{this.#busy=false}}
  #adopt(candidate){this.#live();assertPqH3Address(candidate.selectedAccount);if(this.#genesis&&candidate.chainId!==this.#genesis.chainId)throw new Error('H3 candidate chain mismatch');this.#chat?.destroy();this.#chat=undefined;this.#wallet?.destroy();this.#wallet=candidate}
  async create(index=0){return this.#exclusive(async()=>{const c=new this.#Wallet(index);try{const recovery=await c.generate();if(this.#genesis)c.bindChainId(this.#genesis.chainId);this.#adopt(c);return {recovery,status:this.status}}catch(e){c.destroy();throw e}})}
  async recover(phrase){return this.#exclusive(async()=>{const c=new this.#Wallet();try{await c.recover(phrase);if(this.#genesis)c.bindChainId(this.#genesis.chainId);this.#adopt(c);return this.status}catch(e){c.destroy();throw e}})}
  async bindGenesis(raw,expectedChainId){return this.#exclusive(async()=>{
    assertPqH3Id(expectedChainId,'chain');if(!(raw instanceof Uint8Array)||!raw.length||raw.length>4*1024*1024)throw new Error('Select the bounded canonical H3 genesis binary')
    const g=validatePqH3Genesis(Uint8Array.from(raw),expectedChainId)
    this.#live();if(this.#genesis&&this.#genesis.chainId!==g.chainId)throw new Error('Close this page before selecting a different chain')
    if(this.#wallet)this.#wallet.bindChainId(g.chainId);this.#genesis=g;return this.status
  })}
  async selectProfile(input,password){return this.#exclusive(async()=>{
    if(!this.#genesis)throw new Error('Verify the independently pinned H3 genesis first')
    const record=normalizeH3Profile(input),c=new this.#Wallet()
    if(record.chainId!==this.#genesis.chainId)throw new Error('Encrypted profile belongs to a different H3 chain')
    try{await c.importProfile(password,record,this.#genesis.chainId);this.#adopt(c);return record}catch(e){c.destroy();throw e}
  })}
  async exportProfile(password){return this.#exclusive(async()=>{
    if(!this.#wallet||!this.#genesis)throw new Error('Bind a verified H3 genesis before exporting an encrypted profile')
    const profile=await this.#wallet.exportProfile(password);this.#live();return normalizeH3Profile(profile)
  })}
  async signTransfer({recipient,amount,nonce,timestamp}){return this.#exclusive(async()=>{
    if(!this.#wallet||!this.#genesis)throw new Error('Verified H3 genesis and live wallet are required')
    assertPqH3Address(recipient)
    if(typeof amount!=='string'||! /^[1-9][0-9]{0,77}$/.test(amount)||BigInt(amount).toString()!==amount)throw new Error('Enter positive integer base units')
    if(!Number.isSafeInteger(nonce)||nonce<1||!Number.isSafeInteger(timestamp)||timestamp<1)throw new Error('Enter explicit positive integer nonce and timestamp')
    const unsigned=encodeH3UnsignedTransfer({from:this.#wallet.selectedAccount,recipient,amount:BigInt(amount),nonce,timestamp})
    const tx=await signH3Transfer(this.#genesis,unsigned,this.#wallet);this.#live()
    return {id:tx.id,bytes:verifiedH3TransferBytes(tx),nonce}
  })}
  async startChat(){return this.#exclusive(async()=>{
    if(!this.#wallet||!this.#genesis)throw new Error('Verified H3 genesis and unlocked wallet required')
    this.#chat?.destroy();this.#chat=undefined
    const device=new H3ChatSession(this.#wallet,this.#genesis.chainId);this.#live();this.#chat=device;return device
  })}
  destroy(){this.#closed=true;this.#chat?.destroy();this.#chat=undefined;this.#wallet?.destroy();this.#wallet=undefined;this.#genesis=undefined}
}
