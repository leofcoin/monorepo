import {test} from 'node:test'
import assert from 'node:assert/strict'
import {randomBytes} from 'node:crypto'
import {execFileSync} from 'node:child_process'
import {mkdtemp,readFile,writeFile,rm,realpath,stat} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join,resolve} from 'node:path'
import {pathToFileURL} from 'node:url'
import {prepareH2PublicTestnet,PLAN_SCHEMA} from '../scripts/prepare-pq-h2-testnet.js'
const {PqH2Wallet}=await import(pathToFileURL(join(process.env.LEOFCOIN_PQ_H2_WALLET_PACKAGE_DIR,'exports/pq-h2-wallet.js')).href)
const script=resolve('scripts/pq-h2-testnet-custody.js'),invoke=args=>JSON.parse(execFileSync(process.execPath,[script,...args],{encoding:'utf8',stdio:['ignore','pipe','pipe']}))
test('four operator-local staged identities stay encrypted, bind verified genesis, reject foreign pins, wrong password and overwrite',async()=>{
 const dir=await realpath(await mkdtemp(join(tmpdir(),'lfc-h2-custody-test-'))),validators=[],ops=[]
 try{
  for(let i=0;i<4;i++){const peer='custody-'+i,root=join(dir,'lfc-h2-identity-'+peer),pwd=randomBytes(24).toString('hex'),passwordFile=join(dir,'password-'+i);await writeFile(passwordFile,pwd,{mode:0o600,flag:'wx'});const r=invoke(['generate',root,peer,passwordFile]);assert.equal(r.type,'public-descriptor-ready');assert.deepEqual(Object.keys(r).sort(),['path','peerId','type']);const descriptor=JSON.parse(await readFile(r.path,'utf8'));assert.deepEqual(Object.keys(descriptor).sort(),['account','certificate','peerId']);validators.push(descriptor);ops.push({peer,root,pwd,passwordFile});assert.equal((await stat(join(root,'staging.encrypted'))).mode&0o077,0);assert.equal((await stat(join(root,'tls.key'))).mode&0o077,0);assert.throws(()=>invoke(['generate',root,peer,passwordFile]))}
  const plan=prepareH2PublicTestnet({schema:PLAN_SCHEMA,creator:validators[0].account,initial:'1000',target:'1000',allocations:validators.map(v=>({address:v.account,amount:'250'})),dexFactory:true,validators}),bundle=join(dir,'bundle.json');await writeFile(bundle,JSON.stringify(plan),{mode:0o600});const bind=(o,p=o.passwordFile,c=plan.bundle.chainId,h=plan.bundleSha512)=>invoke(['bind',o.root,o.peer,p,bundle,c,h]);assert.throws(()=>bind(ops[0],ops[1].passwordFile));assert.throws(()=>bind(ops[0],ops[0].passwordFile,plan.bundle.chainId,'0'.repeat(128)))
  for(let i=0;i<4;i++){const o=ops[i],r=bind(o);assert.equal(r.type,'bound-encrypted-wallet-ready');assert.equal(r.chainId,plan.bundle.chainId);const profile=JSON.parse(await readFile(r.path,'utf8'));assert.equal(profile.address,validators[i].account);assert.equal(profile.chainId,plan.bundle.chainId);assert(!Object.hasOwn(profile,'seed')&&!Object.hasOwn(profile,'recovery'));const w=new PqH2Wallet();try{await w.importProfile(o.pwd,profile,plan.bundle.chainId);assert.equal(w.selectedAccount,validators[i].account)}finally{w.destroy()}assert.equal((await stat(r.path)).mode&0o077,0);assert.throws(()=>bind(o))}
 }finally{await rm(dir,{recursive:true,force:true})}
})
