/** Test-only Node preload. A dedicated disposable PQ runtime must not even
 * resolve or load classical wallet modules. This is instrumentation, not a
 * production loader, security sandbox or replacement for reviewed packages. */
import { registerHooks } from 'node:module'
import { appendFileSync,readFileSync,realpathSync } from 'node:fs'
import { isAbsolute,join,relative,sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { tmpdir } from 'node:os'
import { threadId } from 'node:worker_threads'
import assert from 'node:assert/strict'

assert.equal(process.env.LEOFCOIN_TEST_PQ_NO_LEGACY_IMPORTS,'1','Explicit private import audit required')
const candidate=process.env.LEOFCOIN_PQ_WALLET_PACKAGE_DIR
assert(candidate&&isAbsolute(candidate),'Exact local v8 candidate required')
const wallet=realpathSync.native(candidate)
const pkg=JSON.parse(readFileSync(join(wallet,'package.json'),'utf8'))
assert.equal(pkg.name,'@leofcoin/multi-wallet')
assert.equal(pkg.version,'8.0.0')
assert.equal(pkg.exports?.['.']?.import,'./exports/index.js')
const audit=realpathSync.native(process.env.LEOFCOIN_TEST_PQ_IMPORT_AUDIT_DIR??'')
const rel=relative(realpathSync.native(tmpdir()),audit)
assert(rel.startsWith('leofcoin-pq-import-audit-')&&!rel.includes(sep),'Explicit synthetic temporary audit directory required')
const output=join(audit,`${process.pid}-${threadId}.jsonl`)
const fixture=process.env.LEOFCOIN_PQ_TEST_NAME??'coordinator'
const role=process.argv.includes('easy-worker-child')?'worker':fixture==='coordinator'?'coordinator':'validator-or-observer'
const record=(event)=>appendFileSync(output,JSON.stringify({event,pid:process.pid,threadId,fixture,role})+'\n',{mode:0o600})
const under=(root,path)=>{const r=relative(root,path);return Boolean(r)&&r!=='..'&&!r.startsWith('..'+sep)&&!isAbsolute(r)}
const legacy=id=>/(?:^|\/)(?:@leofcoin\/(?:multi-wallet(?:-legacy)?|generate-account|identity-utils)|multi-signature)(?:\/|$)/i.test(id)||
  /(?:^|\/)@leofcoin\/peernet\/(?:exports\/)?(?:browser\/)?identity(?:[-.]|$)/i.test(id)
let seenV8=false
function check(url,specifier='',loading=false,parent=''){
  let path
  if(url.startsWith('file:'))path=realpathSync.native(fileURLToPath(url))
  const forbidden=legacy(specifier)||legacy(path??'')
  // Only the explicit exact v8 package is allowed, including its relative
  // modules; a same-name installed legacy copy never becomes an exception.
  if(path&&(path.startsWith(wallet+sep)||forbidden)){
    if(under(wallet,path)){
      if(loading&&!seenV8){seenV8=true;record('v8-load')}
      return
    }
  }
  if(forbidden){record('blocked-legacy');throw Error('PQ import audit rejected a classical wallet dependency: '+(specifier||url)+' from '+parent)}
}
record('guard-ready')
registerHooks({
  resolve(specifier,context,next){const result=next(specifier,context);check(result.url,specifier,false,context.parentURL);return result},
  load(url,context,next){check(url,'',true);return next(url,context)}
})
