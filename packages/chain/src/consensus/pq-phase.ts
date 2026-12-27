/** Local phase and authenticated-message accounting for the experimental PQ
 * driver, following the phase/timeout rules of Tendermint Algorithm 1
 * (https://arxiv.org/abs/1807.04938). The caller must independently verify each
 * vote signature and canonical membership before observeVerifiedVote. This
 * class never signs, decides a block, or clears a lock. */
export const PQ_NIL='nil'
export type PqStep='propose'|'prevote'|'precommit'
export type PqVoteKind='prevote'|'precommit'
export type PqTimeout={phase:PqStep;round:number}
export const MAX_PQ_FUTURE_ROUNDS=64
const coordinate=(n:unknown):n is number=>typeof n==='number'&&Number.isSafeInteger(n)&&n>=0
export const canonicalPqVoteValue=(v:unknown):v is string=>typeof v==='string'&&v.length>0&&v.length<=256&&!/[^A-Za-z0-9:._-]/.test(v)&&v!=='0x0'
type RoundVotes={prevote:Map<string,Set<string>>;precommit:Map<string,Set<string>>;all:Set<string>}
export class PqPhaseBook{
  readonly height:number
  readonly quorum:number
  readonly catchUp:number
  #members:Set<string>
  #round:number
  #step:PqStep
  #rounds=new Map<number,RoundVotes>()
  constructor(height:number,committee:readonly string[],round=0,step:PqStep='propose'){
    if(!coordinate(height)||!coordinate(round)||!Array.isArray(committee)||!committee.length||committee.length>128||new Set(committee).size!==committee.length||!['propose','prevote','precommit'].includes(step))throw Error('Invalid PQ phase scope')
    this.height=height;this.#members=new Set(committee);this.#round=round;this.#step=step;this.quorum=Math.floor(committee.length*2/3)+1;this.catchUp=committee.length-this.quorum+1
  }
  get round(){return this.#round}
  get step(){return this.#step}
  enter(round:number,restored:PqStep='propose'){
    if(!coordinate(round)||round<this.#round||!['propose','prevote','precommit'].includes(restored))throw Error('Cannot regress PQ phase round')
    if(round===this.#round){const order=['propose','prevote','precommit'];if(order.indexOf(restored)>order.indexOf(this.#step))this.#step=restored;return}
    this.#round=round;this.#step=restored
    for(const r of this.#rounds.keys())if(r<round-2||r>round+MAX_PQ_FUTURE_ROUNDS)this.#rounds.delete(r)
  }
  observeVerifiedVote(type:PqVoteKind,round:number,value:string,validator:string):boolean{
    if(!['prevote','precommit'].includes(type)||!coordinate(round)||!canonicalPqVoteValue(value)||!this.#members.has(validator)||round<this.#round-2||round>this.#round+MAX_PQ_FUTURE_ROUNDS)return false
    let entry=this.#rounds.get(round);if(!entry){entry={prevote:new Map(),precommit:new Map(),all:new Set()};this.#rounds.set(round,entry)}
    // Per member, per phase, retain a first authenticated value for phase counts.
    // Actual block certificates are verified independently from this accounting.
    const values=entry[type];for(const set of values.values())if(set.has(validator))return false
    let members=values.get(value);if(!members){members=new Set();values.set(value,members)}members.add(validator);entry.all.add(validator);return true
  }
  count(type:PqVoteKind,round=this.#round,value?:string){
    const m=this.#rounds.get(round)?.[type];if(!m)return 0
    if(value!==undefined)return m.get(value)?.size??0
    return new Set([...m.values()].flatMap(set=>[...set])).size
  }
  higherRound():number|undefined{
    // f+1 distinct authenticated participants at the same higher round, not
    // unauthenticated requests or a single proposer declaring a future round.
    let next:number|undefined
    for(const [round,votes] of this.#rounds)if(round>this.#round&&votes.all.size>=this.catchUp&&(next===undefined||round>next))next=round
    return next
  }
  canSign(type:PqVoteKind,round:number){return round===this.#round&&(type==='prevote'?this.#step==='propose':this.#step==='prevote')}
  recordOwnVote(type:PqVoteKind,round:number){if(!this.canSign(type,round))throw Error('PQ vote outside current phase');this.#step=type}
  shouldArm(phase:PqStep,round:number){
    if(round!==this.#round)return false
    if(phase==='propose')return this.#step==='propose'
    if(phase==='prevote')return this.#step==='prevote'&&this.count('prevote')>=this.quorum
    return this.count('precommit')>=this.quorum
  }
  timeout(phase:PqStep,round:number):{type:PqVoteKind;value:typeof PQ_NIL}|{type:'advance';round:number}|undefined{
    if(!this.shouldArm(phase,round))return
    if(phase==='propose')return {type:'prevote',value:PQ_NIL}
    if(phase==='prevote')return {type:'precommit',value:PQ_NIL}
    if(!coordinate(round+1))throw Error('PQ round limit reached')
    return {type:'advance',round:round+1}
  }
}
