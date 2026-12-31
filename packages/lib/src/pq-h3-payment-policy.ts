/** Native payments are a coordinated, explicit future protocol upgrade.
 * Existing preactivation artifact bytes and historical execution are unchanged.
 * Only independently pinned opted-in synthetic genesis enables local tests. */
import {assertPinnedPqH3Genesis,H3_PAYMENT_POLICY,type PqH3Genesis} from './pq-h3-genesis.js'
import {publicChainId} from './pq-h3-public-profile.js'
import {PQ_H3_HEIGHT_LIMIT} from './pq-h3-profile.js'
// Never choose the public boundary before full package qualification and quorum readiness.
export const H3_PUBLIC_PAYMENTS_ACTIVATION_HEIGHT:bigint|undefined=undefined
export function h3PaymentsActivationHeight(genesis:PqH3Genesis):bigint|undefined{
 assertPinnedPqH3Genesis(genesis)
 if(genesis.chainId===publicChainId)return H3_PUBLIC_PAYMENTS_ACTIVATION_HEIGHT
 return genesis.paymentPolicy===H3_PAYMENT_POLICY?2n:undefined
}
export function h3PaymentsEnabledAt(genesis:PqH3Genesis,height:bigint){
 const activation=h3PaymentsActivationHeight(genesis)
 return typeof height==='bigint'&&height>=0n&&height<PQ_H3_HEIGHT_LIMIT&&activation!==undefined&&height>=activation
}
export const H3_PAYMENT_CLOCK_TOLERANCE_MS=120_000
const validTime=(time:number)=>Number.isSafeInteger(time)&&time>=0&&!Object.is(time,-0)
/** Local validator admission of a NEW proposal only. Never apply during
 * historical certificate verification, replay, or already-quorum-supported
 * valid-round re-proposal. The quorum, not an arbitrary clock of a merchant,
 * authenticates the block timestamp used by payment state transitions. */
export function h3PaymentProposalClockAcceptable(genesis:PqH3Genesis,height:bigint,timestamp:number,now:number){
 if(!h3PaymentsEnabledAt(genesis,height))return true
 return validTime(timestamp)&&validTime(now)&&Math.abs(timestamp-now)<=H3_PAYMENT_CLOCK_TOLERANCE_MS
}
/** Prevent a malicious future-dated tx from advancing a payment clock. This
 * restriction is applied when proposing or admitting, never on historical replay. */
export function h3PaymentTransactionTimeAcceptable(genesis:PqH3Genesis,height:bigint,timestamp:number,now:number){
 if(!h3PaymentsEnabledAt(genesis,height))return true
 return validTime(timestamp)&&validTime(now)&&timestamp<=now+H3_PAYMENT_CLOCK_TOLERANCE_MS
}
