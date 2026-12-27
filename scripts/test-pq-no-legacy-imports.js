/** Runs the actual private v8 four-validator distributed research fixture
 * under an opt-in import deny guard. No real wallet data, public networking,
 * production randomness or claim of a legacy-free installed graph. */
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtemp,readdir,readFile,rm,writeFile,mkdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname,join,resolve,isAbsolute } from 'node:path'
import { fileURLToPath,pathToFileURL } from 'node:url'

const args=process.argv.slice(2)
assert(!args.length||(args.length===2&&args[0]==='--output'&&args[1]),'Usage: node scripts/test-pq-no-legacy-imports.js [--output path]')
const candidate=process.env.LEOFCOIN_PQ_WALLET_PACKAGE_DIR
assert(candidate&&isAbsolute(candidate),'Explicit exact local v8 candidate is required')
const output=resolve(args[1]??'node_modules/.cache/pq-no-legacy-imports-report.json')
const root=fileURLToPath(new URL('../',import.meta.url))
const preload=pathToFileURL(join(root,'test/helpers/pq-legacy-import-guard.mjs')).href
const env=directory=>({...process.env,NODE_OPTIONS:'--import='+preload,LEOFCOIN_TEST_PQ_NO_LEGACY_IMPORTS:'1',LEOFCOIN_TEST_PQ_IMPORT_AUDIT_DIR:directory})
const collect=async directory=>(await Promise.all((await readdir(directory)).filter(f=>f.endsWith('.jsonl')).map(async f=>(await readFile(join(directory,f),'utf8')).trim().split('\n').map(line=>JSON.parse(line))))).flat()
const negative=await mkdtemp(join(tmpdir(),'leofcoin-pq-import-audit-')),positive=await mkdtemp(join(tmpdir(),'leofcoin-pq-import-audit-'))
let report={schema:'leofcoin:pq-legacy-import-isolation-test:v1',status:'failed'}
try{
  // Exercise the guard on this monorepo's known installed classical wallet
  // before requesting a positive PQ run. A guard that never intercepts fails.
  const refused=spawnSync(process.execPath,['--input-type=module','-e','await import("@leofcoin/multi-wallet")'],{cwd:root,env:env(negative),encoding:'utf8',timeout:20000})
  assert.notEqual(refused.status,0);assert.match(refused.stderr,/PQ import audit rejected a classical wallet dependency/)
  assert((await collect(negative)).some(row=>row.event==='blocked-legacy'),'Negative control never hit import guard')
  const runtimeOutput=join(positive,'runtime.json')
  const run=spawnSync(process.execPath,[join(root,'scripts/test-pq-beacon-distributed-runtime.js'),'--wallet-v8','true','--output',runtimeOutput],{cwd:root,env:env(positive),stdio:'inherit',timeout:300000})
  assert.equal(run.status,0,'Guarded distributed PQ fixture failed')
  const runtime=JSON.parse(await readFile(runtimeOutput,'utf8'));assert.equal(runtime.status,'passed')
  const rows=await collect(positive)
  assert(!rows.some(row=>row.event==='blocked-legacy'),'A guarded PQ realm attempted a legacy import')
  const validators=rows.filter(row=>row.event==='guard-ready'&&row.role==='validator-or-observer'&&row.threadId===0)
  const pids=new Set(validators.map(row=>row.pid)),workerPids=new Set(rows.filter(row=>row.event==='guard-ready'&&row.role==='worker').map(row=>row.pid))
  // Initial 4, crashed/restarted, withheld/rejoined, cold and restarted observer.
  assert(pids.size>=8,'Expected guard coverage of every validator/observer process')
  for(const pid of pids)assert(rows.some(row=>row.pid===pid&&row.event==='v8-load'&&row.role==='validator-or-observer'),'Expected real explicit v8 load in each validator or observer')
  assert(workerPids.size>=8,'Expected import guard in actual state-machine worker processes')
  report={...report,status:'passed',negativeControl:'Classical package denied',validatorsAndObservers:pids.size,guardedWorkers:workerPids.size,legacyAttempts:0,runtime}
  console.log('[PQ isolation]',pids.size,'validator/observer processes;',workerPids.size,'workers; zero classical import attempts')
}catch(error){report.error=String(error.stack??error);console.error(report.error);process.exitCode=1}
finally{
  await mkdir(dirname(output),{recursive:true});await writeFile(output,JSON.stringify(report,null,2)+'\n')
  await rm(negative,{recursive:true,force:true});await rm(positive,{recursive:true,force:true})
}
