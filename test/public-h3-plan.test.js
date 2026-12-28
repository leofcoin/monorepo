import {test} from 'node:test'
import assert from 'node:assert/strict'
import {createHash,randomBytes} from 'node:crypto'
import {execFileSync} from 'node:child_process'
import {mkdtemp,readFile,writeFile,rm} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join,resolve} from 'node:path'
import {pathToFileURL} from 'node:url'
import {prepareH3PublicTestnet,verifyH3PublicTestnet,resolveH3PublicValidators,PLAN_SCHEMA} from '../scripts/prepare-pq-h3-testnet.js'
import {validatePqH3Genesis,pqH3GenesisValidatorKey} from '@leofcoin/lib/pq-h3-genesis'
import {pqH3Address} from '@leofcoin/lib/pq-h3-address'
const {PqH3Wallet}=await import(pathToFileURL(join(process.env.LEOFCOIN_PQ_H3_WALLET_PACKAGE_DIR,'exports/pq-h3-wallet.js')).href)
const hash=v=>createHash('sha512').update(JSON.stringify(v)).digest('hex')

test('public H3 plan retains raw roster keys once and verifies independent pins without activation',async()=>{
 const dir=await mkdtemp(join(tmpdir(),'lfc-h3-commission-test-'))
 try{
  const cert=async(name,subject=name,algo='ML-DSA-87')=>{
   const key=join(dir,name+'.key'),pem=join(dir,name+'.pem')
   execFileSync('openssl',['req','-x509','-newkey',algo,'-noenc','-keyout',key,'-out',pem,'-days','1','-subj','/CN='+subject,'-addext','subjectAltName=DNS:localhost','-addext','basicConstraints=critical,CA:FALSE','-addext','keyUsage=critical,digitalSignature'],{stdio:'pipe'});return readFile(pem,'utf8')
  }
  const validators=[],allocations=[]
  for(let i=0;i<4;i++){const seed=randomBytes(64),w=PqH3Wallet.fromSeed(seed,i);seed.fill(0);try{validators.push({peerId:'node-'+i,publicKeyBase64:Buffer.from(w.publicKey).toString('base64'),certificate:await cert('node-'+i)});allocations.push({address:w.selectedAccount,amount:'250'})}finally{w.destroy()}}
  const input={schema:PLAN_SCHEMA,creator:allocations[0].address,initial:'1000',target:'1000',allocations,dexFactory:true,validators}
  const p=prepareH3PublicTestnet(input);assert.deepEqual(p,prepareH3PublicTestnet({...input,allocations:[...allocations].reverse(),validators:[...validators].reverse()}))
  assert.equal(p.bundle.policy.publicActivation,false);assert.equal(p.bundle.policy.quorum,3);assert.equal(p.bundle.policy.zeroFees,true)
  const g=validatePqH3Genesis(Buffer.from(p.bundle.genesisBase64,'base64'),p.bundle.chainId)
  assert.deepEqual(g.committee,allocations.map(v=>v.address).sort());assert.deepEqual(verifyH3PublicTestnet(p,p.bundle.chainId,p.bundleSha512),p)
  assert.ok(p.bundle.validators.every(v=>Object.keys(v).join(',')==='peerId,certificate'));assert.equal('allocations' in p.bundle,false)
  for(const [i,v] of resolveH3PublicValidators(p,p.bundle.chainId,p.bundleSha512).entries()){
    const original=validators.find(x=>x.peerId===v.peerId);assert.equal(v.account,pqH3Address(Buffer.from(original.publicKeyBase64,'base64')));assert.deepEqual(Buffer.from(pqH3GenesisValidatorKey(g,g.committee[i])),Buffer.from(original.publicKeyBase64,'base64'));assert.equal(v.certificateSha512.length,128)
  }
  assert.throws(()=>verifyH3PublicTestnet(p,p.bundle.chainId,'0'.repeat(128)));assert.throws(()=>verifyH3PublicTestnet(p,'wrong',p.bundleSha512))
  for(const field of ['publicActivation','zeroFees','quorum']){const bad=structuredClone(p);bad.bundle.policy[field]=field==='quorum'?2:!bad.bundle.policy[field];bad.bundleSha512=hash(bad.bundle);assert.throws(()=>verifyH3PublicTestnet(bad,bad.bundle.chainId,bad.bundleSha512))}
  const badCert=structuredClone(input);badCert.validators[1].certificate=badCert.validators[0].certificate;assert.throws(()=>prepareH3PublicTestnet(badCert),/distinct/)
  const badSubject=structuredClone(input);badSubject.validators[1].certificate=await cert('same-subject','node-0');assert.throws(()=>prepareH3PublicTestnet(badSubject),/distinct/)
  const badIdentity=structuredClone(input);badIdentity.validators[1].publicKeyBase64=badIdentity.validators[0].publicKeyBase64;assert.throws(()=>prepareH3PublicTestnet(badIdentity),/distinct/)
  const badAlias=structuredClone(input);badAlias.validators[1].peerId=badAlias.validators[0].peerId;assert.throws(()=>prepareH3PublicTestnet(badAlias),/duplicate/)
  const classical=structuredClone(input);classical.validators[1].certificate=await cert('classical','classical','rsa:2048');assert.throws(()=>prepareH3PublicTestnet(classical),/ML-DSA/)
  const demoSeed=createHash('sha512').update('leofcoin:test-only:h3:native-validator:0').digest(),demo=PqH3Wallet.fromSeed(demoSeed,0);demoSeed.fill(0);const badDemo=structuredClone(input);badDemo.validators[1].publicKeyBase64=Buffer.from(demo.publicKey).toString('base64');demo.destroy();assert.throws(()=>prepareH3PublicTestnet(badDemo),/demonstration/)
  const badBase64=structuredClone(input);badBase64.validators[1].publicKeyBase64+='=';assert.throws(()=>prepareH3PublicTestnet(badBase64),/base64/)
  assert.throws(()=>prepareH3PublicTestnet({...input,target:'2000'}),/Zero-issuance/);assert.throws(()=>prepareH3PublicTestnet({...input,privateKey:'not public'}),/fields/)
  const planPath=join(dir,'plan.json'),bundlePath=join(dir,'bundle.json');await writeFile(planPath,JSON.stringify(input));const script=resolve('scripts/prepare-pq-h3-testnet.js')
  const cli=JSON.parse(execFileSync(process.execPath,[script,'prepare',planPath],{encoding:'utf8'}));assert.deepEqual(cli,p);await writeFile(bundlePath,JSON.stringify(cli));const v=JSON.parse(execFileSync(process.execPath,[script,'verify',bundlePath,p.bundle.chainId,p.bundleSha512],{encoding:'utf8'}));assert.equal(v.valid,true);assert.equal(v.publicActivation,false)
  await writeFile(planPath,JSON.stringify(input).replace('{','{"schema":"duplicate",'));assert.throws(()=>execFileSync(process.execPath,[script,'prepare',planPath],{stdio:'pipe'}))
 }finally{await rm(dir,{recursive:true,force:true})}
})
