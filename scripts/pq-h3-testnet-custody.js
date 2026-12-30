/** Operator-local two-stage identity commissioning. No network, no secret stdout.
 * Uses the exact wallet's existing scrypt/AES-GCM envelope with separate magic.
 * Testnet-only; production key custody and this wrapper need independent review. */
import {resolveH3WalletPackageDir} from '@leofcoin/launch-chain/h3-profile'
import {createHash,X509Certificate,createPrivateKey,createPublicKey} from 'node:crypto'
import {constants} from 'node:fs'
import {open,mkdir,lstat,realpath} from 'node:fs/promises'
import {dirname,basename,join,resolve} from 'node:path'
import {pathToFileURL} from 'node:url'
import {execFileSync} from 'node:child_process'
import {parsePublicJson,readPublicJson} from './pq-h3-public-json.js'
import {verifyH3PublicTestnet,resolveH3PublicValidators,decodePublicBase64} from './prepare-pq-h3-testnet.js'
import {pqH3Address,PQ_H3_ACCOUNT_KEY_BYTES} from '@leofcoin/lib/pq-h3-address'
const magic=new TextEncoder().encode('LFT3'),schema='leofcoin:h3-operator-staging:v1'
const check=(x,m)=>{if(!x)throw Error(m)}
const decode=b=>new TextDecoder('utf-8',{fatal:true}).decode(b)
const fields=(x,keys)=>check(x&&Object.getPrototypeOf(x)===Object.prototype&&Object.keys(x).length===keys.length&&keys.every(k=>Object.hasOwn(x,k)),'Invalid operator staging fields')
async function read(path,max,secret=true){
 check(typeof path==='string'&&resolve(path)===path&&await realpath(path)===path,'Canonical input path required');const h=await open(path,constants.O_RDONLY|constants.O_NONBLOCK|constants.O_NOFOLLOW)
 try{const s=await h.stat();check(s.isFile()&&s.nlink===1&&s.size>0&&s.size<=max&&(!secret||((s.mode&0o077)===0&&s.uid===process.getuid())),'Expected bounded owner-only regular input');const data=Buffer.alloc(max+1);let n=0;try{while(n<data.length){const r=await h.read(data,n,data.length-n,n);if(!r.bytesRead)break;n+=r.bytesRead}check(n===s.size&&n<=max,'Input changed or exceeds bound');return Buffer.from(data.subarray(0,n))}finally{data.fill(0)}}finally{await h.close()}
}
async function save(path,data){const h=await open(path,constants.O_WRONLY|constants.O_CREAT|constants.O_EXCL|constants.O_NOFOLLOW,0o600);try{await h.writeFile(data);await h.sync()}finally{await h.close()};const d=await open(dirname(path),constants.O_RDONLY);try{await d.sync()}finally{await d.close()}}
async function main(args){
 const [mode,dir,peerId,passwordFile,bundlePath,chainPin,bundlePin]=args
 check((mode==='generate'&&args.length===4||mode==='bind'&&args.length===7)&&typeof peerId==='string'&&/^[a-z][a-z0-9-]{0,47}$/.test(peerId)&&!['server','constructor','prototype'].includes(peerId),'Usage: custody generate <absolute new directory> <peer-id> <password-file> | custody bind <directory> <peer-id> <password-file> <bundle-file> <chain-pin> <bundle-pin>')
 check(resolve(dir)===dir&&basename(dir)==='lfc-h3-identity-'+peerId&&await realpath(dirname(dir))===dirname(dir),'Use a dedicated canonical identity directory')
 const pwdBytes=await read(passwordFile,4096);let wallet
 try{
  const password=decode(pwdBytes).replace(/\r?\n$/,'');check(password.length>=16&&!/[\r\n]/.test(password),'Use a strong private wallet password file')
  const walletDir=await resolveH3WalletPackageDir(),manifest=JSON.parse(decode(await read(join(walletDir,'package.json'),65536,false)))
  check(manifest.name==='@leofcoin/multi-wallet'&&manifest.version==='9.0.0'&&manifest.exports?.['./pq-h3']?.import==='./exports/pq-h3-wallet.js','Explicit qualified H3 provider required')
  const {PqH3Wallet,PQ_H3_SCHEME}=await import(pathToFileURL(join(walletDir,'exports/pq-h3-wallet.js')).href);check(PQ_H3_SCHEME==='ML-DSA-87:pure:h3-research:v1','Unexpected wallet scheme')
  const {encryptBackup,decryptBackup}=await import(pathToFileURL(join(walletDir,'exports/pq-wallet.js')).href)
  wallet=new PqH3Wallet();process.umask(0o077)
  if(mode==='generate'){
   await mkdir(dir,{mode:0o700});const key=join(dir,'tls.key'),certPath=join(dir,'tls.cert.pem')
   execFileSync('openssl',['req','-x509','-newkey','ML-DSA-87','-noenc','-keyout',key,'-out',certPath,'-days','30','-subj','/CN='+peerId,'-addext','subjectAltName=DNS:localhost','-addext','basicConstraints=critical,CA:FALSE','-addext','keyUsage=critical,digitalSignature'],{stdio:'pipe'})
   let phrase=await wallet.generate();try{const cert=new X509Certificate(decode(await read(certPath,32768,false))),fingerprint=createHash('sha512').update(cert.raw).digest('hex');const descriptor={peerId,publicKeyBase64:Buffer.from(wallet.publicKey).toString('base64'),certificate:cert.toString()};const encrypted=await encryptBackup(password,JSON.stringify({schema,peerId,account:wallet.selectedAccount,certificateSha512:fingerprint,recovery:phrase}),magic);await save(join(dir,'staging.encrypted'),encrypted+'\n');await save(join(dir,'descriptor.json'),JSON.stringify(descriptor,null,2)+'\n');console.log(JSON.stringify({type:'public-descriptor-ready',peerId,path:join(dir,'descriptor.json')}))}finally{phrase=''}
  }else{
   const stat=await lstat(dir);check(stat.isDirectory()&&!stat.isSymbolicLink()&&(stat.mode&0o077)===0&&stat.uid===process.getuid()&&await realpath(dir)===dir,'Invalid protected identity directory')
   const verified=verifyH3PublicTestnet(await readPublicJson(bundlePath,8*1024*1024),chainPin,bundlePin),self=resolveH3PublicValidators(verified,chainPin,bundlePin).find(v=>v.peerId===peerId);check(self,'Operator not in pinned bundle')
   const descriptor=parsePublicJson(decode(await read(join(dir,'descriptor.json'),65536)));fields(descriptor,['peerId','publicKeyBase64','certificate']);const descriptorKey=decodePublicBase64(descriptor.publicKeyBase64,PQ_H3_ACCOUNT_KEY_BYTES,PQ_H3_ACCOUNT_KEY_BYTES);check(descriptor.peerId===self.peerId&&pqH3Address(descriptorKey)===self.account&&new X509Certificate(descriptor.certificate).raw.equals(new X509Certificate(self.certificate).raw),'Public descriptor does not match pinned bundle')
   const k=await read(join(dir,'tls.key'),32768);try{const key=createPrivateKey(k),cert=new X509Certificate(self.certificate);check(key.asymmetricKeyType==='ml-dsa-87'&&createPublicKey(key).export({format:'der',type:'spki'}).equals(cert.publicKey.export({format:'der',type:'spki'})),'Local TLS key mismatches pinned descriptor')}finally{k.fill(0)}
   const encrypted=decode(await read(join(dir,'staging.encrypted'),24000)).trimEnd();let clear=await decryptBackup(password,encrypted,magic,true),staged
   try{staged=parsePublicJson(clear);fields(staged,['schema','peerId','account','certificateSha512','recovery']);check(staged.schema===schema&&staged.peerId===peerId&&staged.account===self.account&&staged.certificateSha512===self.certificateSha512,'Staged recovery identity mismatch');await wallet.recover(staged.recovery);check(wallet.selectedAccount===self.account&&Buffer.from(wallet.publicKey).equals(descriptorKey),'Recovered wallet does not match pinned public account and witness');wallet.bindChainId(chainPin);await save(join(dir,'wallet.json'),JSON.stringify(await wallet.exportProfile(password),null,2)+'\n');console.log(JSON.stringify({type:'bound-encrypted-wallet-ready',peerId,chainId:chainPin,path:join(dir,'wallet.json')}))}finally{if(staged)staged.recovery='';clear=''}
  }
 }finally{wallet?.destroy();pwdBytes.fill(0)}
}
main(process.argv.slice(2)).catch(()=>{console.error('Controlled H3 custody operation failed; check local inputs, permission, identity and independent pins. No existing files are overwritten.');process.exitCode=1})
