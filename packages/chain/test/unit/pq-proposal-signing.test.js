import assert from 'node:assert/strict'
import test from 'node:test'
import ts from 'typescript'
import { methods } from '../helpers/canonical-state-harness.js'

// Exercise the exact production guard without a key, store, network or signing
// API. Any absent/mismatched verified proposal must refuse a vote coordinate.
const source=methods('../../src/chain.ts','Chain',['#requireVerifiedPqProposal'])
const js=ts.transpileModule(`class Guard {
  #verifiedPqProposal; #consensusRound;
  constructor(proposal,round){this.#verifiedPqProposal=proposal;this.#consensusRound=round}
  require(index,round,hash){return this.#requireVerifiedPqProposal(index,round,hash)}
  ${source}
}`,{compilerOptions:{target:ts.ScriptTarget.ES2022}}).outputText
const Guard=new Function(`${js};return Guard`)()
test('PQ vote eligibility requires its exact locally verified proposal and current round',()=>{
  const proposal={index:8,round:2,hash:'fixture-block'}
  assert.doesNotThrow(()=>new Guard(proposal,2).require(8n,2n,'fixture-block'))
  for(const [guard,index,round,hash] of [[new Guard(undefined,2),8n,2n,'fixture-block'],[new Guard(proposal,3),8n,2n,'fixture-block'],[new Guard(proposal,2),9n,2n,'fixture-block'],[new Guard(proposal,2),8n,3n,'fixture-block'],[new Guard(proposal,2),8n,2n,'wrong']])
    assert.throws(()=>guard.require(index,round,hash),/locally verified proposal/)
})
