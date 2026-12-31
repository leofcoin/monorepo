/** Shared deterministic state projection for independent host/worker replay.
 * Escrow baseline preserves pre-activation unspendable donations rather than
 * allowing a pre-fork transfer to halt activation or credit it to a channel. */
import {encodeValue} from '@leofcoin/binary'
import {sha3_512} from '@noble/hashes/sha3.js'
import type {PqH3Genesis} from './pq-h3-genesis.js'
import {h3PaymentsEnabledAt} from './pq-h3-payment-policy.js'
import {initializeH3PaymentMandates,applyH3PaymentMandate,advanceH3PaymentMandates,h3PaymentMandate,h3PaymentMandatesDigest,encodeH3PaymentMandates,decodeH3PaymentMandates,type H3PaymentMandateRegistry,type H3MandateMovement,type VerifiedH3PaymentMandate} from './pq-h3-payment-mandates.js'
import {initializeH3PaymentChannels,applyH3PaymentChannel,h3PaymentEscrow,h3PaymentEscrowTotal,advanceH3PaymentChannels,digestH3PaymentChannels,encodeH3PaymentChannels,decodeH3PaymentChannels,type H3PaymentRegistry,type VerifiedH3PaymentChannel,type H3PaymentMovement} from './pq-h3-payment-channels.js'
import type {VerifiedH3Transaction} from './pq-h3-transactions.js'
const MAX=(1n<<256n)-1n
const check=(v:unknown,message:string)=>{if(!v)throw Error(message)}
export type H3CertifiedPayments=Readonly<{mandates:H3PaymentMandateRegistry;channels:H3PaymentRegistry;escrowBaseline:bigint}>
export type H3PaymentOperation=VerifiedH3PaymentMandate|VerifiedH3PaymentChannel
export const isH3PaymentOperation=(tx:VerifiedH3Transaction):tx is H3PaymentOperation=>tx.method==='payment-channel'||tx.method==='payment-mandate'
export function initializeH3CertifiedPayments(genesis:PqH3Genesis,escrowBaseline:bigint):H3CertifiedPayments{
 check(typeof escrowBaseline==='bigint'&&escrowBaseline>=0n&&escrowBaseline<=MAX,'Invalid unassigned escrow baseline')
 return Object.freeze({mandates:initializeH3PaymentMandates(genesis),channels:initializeH3PaymentChannels(genesis),escrowBaseline})
}
export function normalizeH3CertifiedPayments(genesis:PqH3Genesis,value:H3CertifiedPayments):H3CertifiedPayments{
 check(value&&Object.keys(value).length===3&&typeof value.escrowBaseline==='bigint'&&value.escrowBaseline>=0n&&value.escrowBaseline<=MAX,'Malformed certified payments')
 const mandates=decodeH3PaymentMandates(genesis,encodeH3PaymentMandates(genesis,value.mandates))
 const channels=decodeH3PaymentChannels(genesis,encodeH3PaymentChannels(genesis,value.channels))
 check(value.escrowBaseline+h3PaymentEscrowTotal(channels)<=MAX,'Escrow amount overflow')
 return Object.freeze({mandates,channels,escrowBaseline:value.escrowBaseline})
}
export function h3CertifiedPaymentsDigest(genesis:PqH3Genesis,state:H3CertifiedPayments){
 return sha3_512(encodeValue(['h3-certified-payments:v1',genesis.chainId,state.escrowBaseline,h3PaymentMandatesDigest(genesis,state.mandates),digestH3PaymentChannels(genesis,state.channels)]))
}
export function h3CertifiedPaymentEscrowBalance(state:H3CertifiedPayments){return state.escrowBaseline+h3PaymentEscrowTotal(state.channels)}
export function h3PaymentDebitAccount(genesis:PqH3Genesis,state:H3CertifiedPayments,tx:H3PaymentOperation){
 if(tx.method==='payment-channel')return tx.kind==='open'?tx.from:undefined
 if(tx.kind==='charge')return h3PaymentMandate(genesis,state.mandates,tx.mandateId)?.owner
 return undefined
}
export function applyH3CertifiedPayment(genesis:PqH3Genesis,state:H3CertifiedPayments,tx:H3PaymentOperation,height:bigint,time:number,spendable:bigint):{state:H3CertifiedPayments;movements:readonly (H3PaymentMovement|H3MandateMovement)[]}{
 check(h3PaymentsEnabledAt(genesis,height),'Native payments are not active')
 if(tx.method==='payment-mandate'){
  const result=applyH3PaymentMandate(genesis,state.mandates,tx,height,time,spendable)
  return {state:Object.freeze({...state,mandates:result.registry}),movements:result.movement?[result.movement]:[]}
 }
 if(tx.kind==='open')check(spendable>=tx.amount,'Insufficient native funds for channel deposit')
 const result=applyH3PaymentChannel(genesis,state.channels,tx,height,time)
 check(state.escrowBaseline+h3PaymentEscrowTotal(result.registry)<=MAX,'Escrow overflow')
 return {state:Object.freeze({...state,channels:result.registry}),movements:result.movements}
}
export function advanceH3CertifiedPayments(genesis:PqH3Genesis,state:H3CertifiedPayments,height:bigint,time:number,previousTime:number=time):H3CertifiedPayments{
 return Object.freeze({...state,mandates:advanceH3PaymentMandates(genesis,state.mandates,height,time),channels:advanceH3PaymentChannels(genesis,state.channels,height,previousTime,time)})
}
export function assertH3PaymentTransferAllowed(genesis:PqH3Genesis,height:bigint,from:string,recipient:string){
 if(h3PaymentsEnabledAt(genesis,height)){const escrow=h3PaymentEscrow(genesis);check(from!==escrow&&recipient!==escrow,'Reserved native payment escrow, use certified channel funding/settlement')}
}

/** Independently derive registry commitments after the actual verified worker
 * has executed the same transaction sequence and verified native balances. */
export function replayH3CertifiedPayments(genesis:PqH3Genesis,previous:H3CertifiedPayments|undefined,transactions:readonly VerifiedH3Transaction[],height:bigint,time:number,previousTime:number=time,baseline:bigint=0n){
 if(!h3PaymentsEnabledAt(genesis,height)){
  check(!previous&&!transactions.some(isH3PaymentOperation),'Unexpected preactivation native payments');return undefined
 }
 let state=advanceH3CertifiedPayments(genesis,previous??initializeH3CertifiedPayments(genesis,baseline),height,time,previousTime)
 for(const tx of transactions)if(isH3PaymentOperation(tx))state=applyH3CertifiedPayment(genesis,state,tx,height,time,MAX).state
 return state
}
