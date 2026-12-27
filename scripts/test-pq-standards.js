/** Offline reproducibility check against public NIST ACVP sample vectors and
 * the independently implemented native OpenSSL used by Node. No user keys,
 * network requests or provider switching. This is NOT FIPS validation, an
 * audit, a production backend selection, or a full ACVP registration. */
import assert from 'node:assert/strict'
import { readFile,mkdir,writeFile,lstat } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { join,resolve,dirname } from 'node:path'
import { createHash,createPublicKey,generateKeyPairSync,sign,verify,encapsulate,decapsulate,randomBytes } from 'node:crypto'
import { ml_dsa87 } from '@noble/post-quantum/ml-dsa.js'
import { ml_kem1024 } from '@noble/post-quantum/ml-kem.js'
import { PqIdentity,pqAddress,pqPublicKey,verifyPqDigest,PQ_NETWORK } from '@leofcoin/lib/pq'
import { createTransactionHash,signTransaction } from '@leofcoin/lib'
import { verifyIdentityDigest } from '@leofcoin/lib/identity-signature'
import { createPqGenesis } from '@leofcoin/lib/pq-genesis'
import { toBase58,fromBase58 } from '@vandeurenglenn/typed-array-utils'
import { fixtureIdentity,fixtureWalletV8Identity } from '../test/helpers/pq-fixture-identity.js'

const revision='c719d09ba78c58c8a2083f0967c23fafb2e088bc'
const vectors={
  'ML-DSA-keyGen-FIPS204':'d4f2771fcb883f8cb77503b6e10416b0e2d4f7c20f5cd4998fa387a3b8ac9c8c',
  'ML-DSA-sigGen-FIPS204':'ba88872cab864233a00a440bd8702fc6592ab28c46f556d608c82e36a6b0d3b6',
  'ML-DSA-sigVer-FIPS204':'4854f7925098fab1a5d934ad9d18c7173588257fded326749977630d5fe9173a',
  'ML-KEM-keyGen-FIPS203':'1708c2d54d17a53577cd56694c002ef7a6687baaf05d567a077fee770a56d713',
  'ML-KEM-encapDecap-FIPS203':'42d4cf0816c9998fd43259ffd28773944be096a94dff2140346fa3f6de75f055'
}
let directory,walletMode=false,output=resolve('node_modules/.cache/pq-standards-report.json')
const args=process.argv.slice(2)
for(let i=0;i<args.length;i+=2){
  if(!args[i+1]||args[i+1].startsWith('--'))throw Error('Usage: node scripts/test-pq-standards.js --vectors DIRECTORY [--output FILE] [--wallet-v8 true|false]')
  if(args[i]==='--vectors')directory=resolve(args[i+1])
  else if(args[i]==='--output')output=resolve(args[i+1])
  else if(args[i]==='--wallet-v8'&&['true','false'].includes(args[i+1]))walletMode=args[i+1]==='true'
  else throw Error('Unknown standards test option')
}
if(!directory)throw Error('Supply the five explicitly pinned public NIST ACVP files via --vectors; no network/fallback')
if(walletMode&&!process.env.LEOFCOIN_PQ_WALLET_PACKAGE_DIR)throw Error('Explicit LEOFCOIN_PQ_WALLET_PACKAGE_DIR required for wallet-v8 interoperability')
const report={schema:'leofcoin:research-pq-standards:v1',status:'failed',nist:{revision,files:vectors},runtime:{node:process.version,openssl:process.versions.openssl},counts:{},interop:{}}
const digest=bytes=>createHash('sha256').update(bytes).digest('hex')
const bytes=(hex,length)=>{
  assert(typeof hex==='string'&&/^(?:[0-9a-fA-F]{2})*(?![\s\S])/.test(hex),'invalid pinned vector hex')
  const b=Buffer.from(hex,'hex');if(length!==undefined)assert.equal(b.length,length);return b
}
const equals=(a,b,label)=>assert(Buffer.from(a).equals(Buffer.from(b)),label)
const nativePublic=(alg,pk)=>createPublicKey({format:'jwk',key:{kty:'AKP',alg,pub:Buffer.from(pk).toString('base64url')}})
const bool=(f)=>{try{return f()}catch{return false}}
const count=(name,expected)=>assert.equal(report.counts[name],expected,`unexpected ${name} vector count`)
function add(name){report.counts[name]=(report.counts[name]??0)+1}
async function load(name){
  const path=join(directory,name+'.json'),info=await lstat(path)
  assert(info.isFile()&&info.size>0&&info.size<=15*1024*1024,'NIST sample size outside bound or not a regular file')
  const raw=await readFile(path)
  assert(raw.length===info.size,'NIST sample size changed')
  assert.equal(digest(raw),vectors[name],`NIST sample digest mismatch: ${name}`)
  const parsed=JSON.parse(raw.toString('utf8'));assert(Array.isArray(parsed.testGroups));return parsed.testGroups
}

try{
  const noblePackage=JSON.parse(await readFile(join(dirname(fileURLToPath(import.meta.resolve('@noble/post-quantum/ml-dsa.js'))),'package.json'),'utf8'))
  assert.equal(noblePackage.name,'@noble/post-quantum')
  report.runtime.noble=noblePackage.version
  for(const g of await load('ML-DSA-keyGen-FIPS204'))if(g.parameterSet==='ML-DSA-87')for(const v of g.tests){
    const seed=bytes(v.seed,32),expectedSK=bytes(v.sk,4896),keys=ml_dsa87.keygen(seed)
    try{equals(keys.publicKey,bytes(v.pk,2592),`ML-DSA keygen public ${v.tcId}`);equals(keys.secretKey,expectedSK,`ML-DSA keygen secret ${v.tcId}`);add('mldsa87KeyGen')}finally{seed.fill(0);expectedSK.fill(0);keys.secretKey.fill(0)}
  }
  count('mldsa87KeyGen',25)
  for(const g of await load('ML-DSA-sigGen-FIPS204'))if(g.parameterSet==='ML-DSA-87'&&g.signatureInterface==='external'&&g.preHash==='pure'&&!g.externalMu)for(const v of g.tests){
    const message=bytes(v.message),ctx=bytes(v.context),sk=bytes(v.sk,4896),pk=bytes(v.pk,2592),expected=bytes(v.signature,4627),entropy=g.deterministic?false:bytes(v.rnd,32)
    try{
      assert(ctx.length<=255)
      const actual=ml_dsa87.sign(message,sk,{context:ctx,extraEntropy:entropy})
      equals(actual,expected,`ML-DSA pure sigGen ${v.tcId}`)
      assert.equal(ml_dsa87.verify(expected,message,pk,{context:ctx}),true,`ML-DSA pure verifies generated KAT ${v.tcId}`)
      assert.equal(verify(null,message,{key:nativePublic('ML-DSA-87',pk),context:ctx},expected),true,`OpenSSL verifies KAT ${v.tcId}`)
      add(g.deterministic?'mldsa87PureDeterministicSigGen':'mldsa87PureHedgedSigGen')
      add('opensslNistValidSigGenVerify')
    }finally{sk.fill(0);if(entropy instanceof Uint8Array)entropy.fill(0)}
  }
  count('mldsa87PureDeterministicSigGen',15);count('mldsa87PureHedgedSigGen',15);count('opensslNistValidSigGenVerify',30)
  for(const g of await load('ML-DSA-sigVer-FIPS204'))if(g.parameterSet==='ML-DSA-87'&&g.signatureInterface==='external'&&g.preHash==='pure'&&!g.externalMu)for(const v of g.tests){
    const pk=bytes(v.pk,2592),message=bytes(v.message),ctx=bytes(v.context),sig=bytes(v.signature,4627)
    assert.equal(bool(()=>ml_dsa87.verify(sig,message,pk,{context:ctx})),v.testPassed,`ML-DSA external pure sigVer ${v.tcId}`)
    assert.equal(bool(()=>verify(null,message,{key:nativePublic('ML-DSA-87',pk),context:ctx},sig)),v.testPassed,`OpenSSL external pure sigVer ${v.tcId}`)
    add('mldsa87NistSigVer');add('opensslNistSigVer')
  }
  count('mldsa87NistSigVer',15);count('opensslNistSigVer',15)
  for(const g of await load('ML-KEM-keyGen-FIPS203'))if(g.parameterSet==='ML-KEM-1024')for(const v of g.tests){
    const seed=Buffer.concat([bytes(v.d,32),bytes(v.z,32)]),expectedDK=bytes(v.dk,3168),keys=ml_kem1024.keygen(seed)
    try{equals(keys.publicKey,bytes(v.ek,1568),`ML-KEM keygen public ${v.tcId}`);equals(keys.secretKey,expectedDK,`ML-KEM keygen secret ${v.tcId}`);add('mlkem1024KeyGen')}finally{seed.fill(0);expectedDK.fill(0);keys.secretKey.fill(0)}
  }
  count('mlkem1024KeyGen',25)
  for(const g of await load('ML-KEM-encapDecap-FIPS203'))if(g.parameterSet==='ML-KEM-1024')for(const v of g.tests){
    if(g.function==='encapsulation'){
      const m=bytes(v.m,32),dk=bytes(v.dk,3168),expected=bytes(v.k,32),res=ml_kem1024.encapsulate(bytes(v.ek,1568),m)
      let recovered
      try{equals(res.cipherText,bytes(v.c,1568),`ML-KEM encapsulation ciphertext ${v.tcId}`);equals(res.sharedSecret,expected,`ML-KEM encapsulation secret ${v.tcId}`);recovered=ml_kem1024.decapsulate(res.cipherText,dk);equals(recovered,expected,`ML-KEM paired decapsulation ${v.tcId}`);add('mlkem1024Encapsulation')}finally{m.fill(0);dk.fill(0);expected.fill(0);res.sharedSecret.fill(0);recovered?.fill(0)}
    }else if(g.function==='decapsulation'){
      const dk=bytes(v.dk,3168),expected=bytes(v.k,32);let recovered
      try{recovered=ml_kem1024.decapsulate(bytes(v.c,1568),dk);equals(recovered,expected,`ML-KEM decapsulation/implicit rejection ${v.tcId}`);add(v.testPassed?'mlkem1024ValidDecapsulation':'mlkem1024ImplicitRejection')}finally{dk.fill(0);expected.fill(0);recovered?.fill(0)}
    }else if(g.function==='encapsulationKeyCheck'){
      const valid=bool(()=>{const prepared=ml_kem1024.prepare(bytes(v.ek,1568));prepared.clean();return true})
      assert.equal(valid,v.testPassed,`ML-KEM external encapsulation key check ${v.tcId}`);add('mlkem1024EncapsulationKeyCheck')
    }else if(g.function==='decapsulationKeyCheck'){
      const dk=bytes(v.dk,3168),enc=ml_kem1024.encapsulate(bytes(v.ek,1568),new Uint8Array(32));let recovered
      try{assert.equal(bool(()=>{recovered=ml_kem1024.decapsulate(enc.cipherText,dk);return true}),v.testPassed,`ML-KEM external decapsulation key check ${v.tcId}`);add('mlkem1024DecapsulationKeyCheck')}finally{dk.fill(0);enc.sharedSecret.fill(0);recovered?.fill(0)}
    }else throw Error('unrecognized ML-KEM-1024 test group')
  }
  count('mlkem1024Encapsulation',25);count('mlkem1024ValidDecapsulation',5);count('mlkem1024ImplicitRejection',5);count('mlkem1024EncapsulationKeyCheck',10);count('mlkem1024DecapsulationKeyCheck',10)

  // Actual current chain pure-ML-DSA context. This tests that OpenSSL's
  // separate implementation agrees with the existing protocol, NOT that a
  // 32-byte protocol digest gives a category-5 end-to-end security target.
  const chainId='lfc:'+'9b'.repeat(32),other='lfc:'+'6c'.repeat(32),context=Buffer.from('Leofcoin:ML-DSA-87:v1:'+chainId),otherCtx=Buffer.from('Leofcoin:ML-DSA-87:v1:'+other)
  const seed=randomBytes(64),message=randomBytes(32),mutated=Buffer.from(message);mutated[0]^=1
  const identity=new PqIdentity(seed);seed.fill(0)
  try{
    identity.bindChainId(chainId)
    const chainPub=nativePublic('ML-DSA-87',pqPublicKey(identity.selectedAccount)),chainSignature=await identity.sign(message)
    assert.equal(verify(null,message,{key:chainPub,context},chainSignature),true)
    assert.equal(verify(null,message,{key:chainPub,context:otherCtx},chainSignature),false)
    assert.equal(verify(null,message,{key:chainPub,context:Buffer.alloc(0)},chainSignature),false)
    assert.equal(verify(null,mutated,{key:chainPub,context},chainSignature),false)
    const native=generateKeyPairSync('ml-dsa-87'),nativePub=native.publicKey.export({format:'jwk'})
    assert.equal(nativePub.alg,'ML-DSA-87');assert.equal(nativePub.kty,'AKP')
    const nativeAddress=pqAddress(Buffer.from(nativePub.pub,'base64url')),nativeSignature=sign(null,message,{key:native.privateKey,context})
    assert.equal(verifyPqDigest(nativeAddress,nativeSignature,message,chainId),true)
    assert.equal(verifyPqDigest(nativeAddress,nativeSignature,message,other),false)
    assert.equal(verifyPqDigest(nativeAddress,nativeSignature,mutated,chainId),false)
    assert.equal(verifyPqDigest(nativeAddress,nativeSignature,message.subarray(0,31),chainId),false)
    report.interop.leofcoinMldsa87Context='bidirectional; wrong message, wrong chain, empty context and wrong digest length rejected'
  }finally{identity.destroy();message.fill(0);mutated.fill(0)}
  if(walletMode){
    const fixture=fixtureIdentity('validator-0'),recipientProvider=fixtureIdentity('recipient')
    let wallet
    try{
      const creator=fixture.selectedAccount,recipient=recipientProvider.selectedAccount
      const genesis=await createPqGenesis({creator,target:'1000000',initial:'1000000',allocations:[{address:creator,amount:'1000000'}]})
      wallet=await fixtureWalletV8Identity('validator-0',genesis.chainId,process.env.LEOFCOIN_PQ_WALLET_PACKAGE_DIR)
      const artifactFiles=['package.json','exports/index.js','exports/pq-wallet.js','exports/pq-recovery.js','exports/password.js']
      report.walletCandidate={version:'8.0.0',sha256:Object.fromEntries(await Promise.all(artifactFiles.map(async file=>[file,digest(await readFile(join(process.env.LEOFCOIN_PQ_WALLET_PACKAGE_DIR,file)))])))}
      const canonical={from:creator,to:genesis.addresses.nativeToken,method:'transfer',params:[recipient,10n],timestamp:123,nonce:1}
      const hash=await createTransactionHash(canonical)
      assert.equal(hash.length,32,'current protocol digest width; not a security-category claim')
      const tx=await signTransaction(canonical,wallet),sig=fromBase58(tx.signature),ctx=Buffer.from('Leofcoin:ML-DSA-87:v1:'+genesis.chainId)
      assert.equal(verify(null,hash,{key:nativePublic('ML-DSA-87',pqPublicKey(creator)),context:ctx},sig),true)
      const changed=await createTransactionHash({...canonical,params:[recipient,11n]})
      assert.equal(verify(null,changed,{key:nativePublic('ML-DSA-87',pqPublicKey(creator)),context:ctx},sig),false)
      assert(await verifyIdentityDigest(creator,tx.signature,hash,PQ_NETWORK,genesis.chainId))
      assert.equal(await verifyIdentityDigest(creator,tx.signature,hash,PQ_NETWORK,other),false)
      const signer=generateKeyPairSync('ml-dsa-87'),jwk=signer.publicKey.export({format:'jwk'})
      const from=pqAddress(Buffer.from(jwk.pub,'base64url')),nativeHash=await createTransactionHash({...canonical,from})
      const nativeSig=toBase58(sign(null,nativeHash,{key:signer.privateKey,context:ctx}))
      assert(await verifyIdentityDigest(from,nativeSig,nativeHash,PQ_NETWORK,genesis.chainId))
      assert.equal(await verifyIdentityDigest(from,nativeSig,await createTransactionHash({...canonical,from,nonce:2}),PQ_NETWORK,genesis.chainId),false)
      report.interop.walletV8Canonical='actual exact local v8 provider and OpenSSL agree on canonical transaction digest; native signature verified by chain path; modified amount/nonce/chain rejected'
    }finally{wallet?.destroy();fixture.destroy();recipientProvider.destroy()}
  }
  const nativeKem=generateKeyPairSync('ml-kem-1024'),nativeKemJwk=nativeKem.publicKey.export({format:'jwk'})
  assert.equal(nativeKemJwk.alg,'ML-KEM-1024');assert.equal(nativeKemJwk.kty,'AKP')
  const fromNoble=ml_kem1024.encapsulate(Buffer.from(nativeKemJwk.pub,'base64url'));let nativeSecret,badNative
  try{
    nativeSecret=decapsulate(nativeKem.privateKey,fromNoble.cipherText);equals(nativeSecret,fromNoble.sharedSecret,'Noble ML-KEM to native decapsulation')
    const altered=Buffer.from(fromNoble.cipherText);altered[0]^=1
    badNative=decapsulate(nativeKem.privateKey,altered);assert.equal(badNative.length,32);assert(!Buffer.from(badNative).equals(nativeSecret))
  }finally{fromNoble.sharedSecret.fill(0);nativeSecret?.fill(0);badNative?.fill(0)}
  const kemSeed=randomBytes(64),nobleKem=ml_kem1024.keygen(kemSeed);kemSeed.fill(0)
  const nativeEnc=encapsulate(nativePublic('ML-KEM-1024',nobleKem.publicKey));let nobleSecret,badNoble
  try{
    nobleSecret=ml_kem1024.decapsulate(nativeEnc.ciphertext,nobleKem.secretKey);equals(nobleSecret,nativeEnc.sharedKey,'Native ML-KEM to Noble decapsulation')
    const altered=Buffer.from(nativeEnc.ciphertext);altered[0]^=1
    badNoble=ml_kem1024.decapsulate(altered,nobleKem.secretKey);assert.equal(badNoble.length,32);assert(!Buffer.from(badNoble).equals(Buffer.from(nobleSecret)))
    report.interop.mlkem1024='bidirectional; corrupted ciphertext yields different implicit-rejection secret in both implementations'
  }finally{nobleKem.secretKey.fill(0);nativeEnc.sharedKey.fill(0);nobleSecret?.fill(0);badNoble?.fill(0)}
  report.status='passed'
}catch(error){report.error=String(error?.message??error);process.exitCode=1}
await mkdir(dirname(output),{recursive:true});await writeFile(output,JSON.stringify(report,null,2)+'\n')
console.log(JSON.stringify({status:report.status,counts:report.counts,interop:report.interop,error:report.error},null,2))
