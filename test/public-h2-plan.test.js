import {test} from 'node:test'
import assert from 'node:assert/strict'
import {createHash,randomBytes} from 'node:crypto'
import {execFileSync} from 'node:child_process'
import {mkdtemp,readFile,writeFile,rm} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join,resolve} from 'node:path'
import {pathToFileURL} from 'node:url'
import {prepareH2PublicTestnet,verifyH2PublicTestnet,PLAN_SCHEMA} from '../scripts/prepare-pq-h2-testnet.js'
import {validatePqH2Genesis} from '@leofcoin/lib/pq-h2-genesis'
const {PqH2Wallet}=await import(pathToFileURL(join(process.env.LEOFCOIN_PQ_H2_WALLET_PACKAGE_DIR,'exports/pq-h2-wallet.js')).href)
const hash=v=>createHash('sha512').update(JSON.stringify(v)).digest('hex')
const clone=structuredClone

test('public-only commission uses independently generated test identities and deterministic verified genesis, no activation',async()=>{
 const dir=await mkdtemp(join(tmpdir(),'lfc-h2-commission-test-'))
 try{
  const cert=async(name,subject=name,algo='ML-DSA-87')=>{
   const key=join(dir,name+'.key'),pem=join(dir,name+'.pem')
   execFileSync('openssl',['req','-x509','-newkey',algo,'-noenc','-keyout',key,'-out',pem,'-days','1','-subj','/CN='+subject,'-addext','subjectAltName=DNS:localhost','-addext','basicConstraints=critical,CA:FALSE','-addext','keyUsage=critical,digitalSignature'],{stdio:'pipe'});return readFile(pem,'utf8')
  }
  const validators=[]
  for(let i=0;i<4;i++){const seed=randomBytes(64),w=PqH2Wallet.fromSeed(seed,i);seed.fill(0);try{validators.push({peerId:'node-'+i,account:w.selectedAccount,certificate:await cert('node-'+i)})}finally{w.destroy()}}
  const input={schema:PLAN_SCHEMA,creator:validators[0].account,initial:'1000',target:'1000',allocations:validators.map(v=>({address:v.account,amount:'250'})),dexFactory:true,validators}
  const p=prepareH2PublicTestnet(input),again=prepareH2PublicTestnet({...input,allocations:[...input.allocations].reverse(),validators:[...validators].reverse()});assert.deepEqual(p,again)
  assert.equal(p.bundle.policy.publicActivation,false);assert.equal(p.bundle.policy.quorum,3);assert.equal(p.bundle.policy.zeroFees,true)
  const g=validatePqH2Genesis(Buffer.from(p.bundle.genesisBase64,'base64'),p.bundle.chainId);assert.deepEqual(g.committee,[...validators.map(v=>v.account)].sort());assert.deepEqual(verifyH2PublicTestnet(p,p.bundle.chainId,p.bundleSha512),p)
  assert.throws(()=>verifyH2PublicTestnet(p,p.bundle.chainId,'0'.repeat(128)));assert.throws(()=>verifyH2PublicTestnet(p,'wrong',p.bundleSha512))
  for(const field of ['publicActivation','zeroFees','quorum']){const bad=clone(p);bad.bundle.policy[field]=field==='quorum'?2:!bad.bundle.policy[field];bad.bundleSha512=hash(bad.bundle);assert.throws(()=>verifyH2PublicTestnet(bad,bad.bundle.chainId,bad.bundleSha512))}
  const badCert=clone(input);badCert.validators[1].certificate=badCert.validators[0].certificate;assert.throws(()=>prepareH2PublicTestnet(badCert),/distinct/)
  const badSubject=clone(input);badSubject.validators[1].certificate=await cert('same-subject','node-0');assert.throws(()=>prepareH2PublicTestnet(badSubject),/distinct/)
  const badIdentity=clone(input);badIdentity.validators[1].account=badIdentity.validators[0].account;assert.throws(()=>prepareH2PublicTestnet(badIdentity),/distinct/)
  const badAlias=clone(input);badAlias.validators[1].peerId=badAlias.validators[0].peerId;assert.throws(()=>prepareH2PublicTestnet(badAlias),/duplicate/)
  const classical=clone(input);classical.validators[1].certificate=await cert('classical','classical','rsa:2048');assert.throws(()=>prepareH2PublicTestnet(classical),/ML-DSA/)
  const demoSeed=createHash('sha512').update('leofcoin:test-only:h2:native-validator:0').digest(),demo=PqH2Wallet.fromSeed(demoSeed,0);demoSeed.fill(0);const badDemo=clone(input);badDemo.validators[1].account=demo.selectedAccount;demo.destroy();assert.throws(()=>prepareH2PublicTestnet(badDemo),/demonstration/)
  assert.throws(()=>prepareH2PublicTestnet({...input,target:'2000'}),/Zero-issuance/)
  assert.throws(()=>prepareH2PublicTestnet({...input,privateKey:'not public'}),/fields/)
  const planPath=join(dir,'plan.json'),bundlePath=join(dir,'bundle.json');await writeFile(planPath,JSON.stringify(input));const script=resolve('scripts/prepare-pq-h2-testnet.js')
  const cli=JSON.parse(execFileSync(process.execPath,[script,'prepare',planPath],{encoding:'utf8'}));assert.deepEqual(cli,p);await writeFile(bundlePath,JSON.stringify(cli));const v=JSON.parse(execFileSync(process.execPath,[script,'verify',bundlePath,p.bundle.chainId,p.bundleSha512],{encoding:'utf8'}));assert.equal(v.valid,true);assert.equal(v.publicActivation,false)
  await writeFile(planPath,JSON.stringify(input).replace('{','{"schema":"duplicate",'));assert.throws(()=>execFileSync(process.execPath,[script,'prepare',planPath],{stdio:'pipe'}))
 }finally{await rm(dir,{recursive:true,force:true})}
})
