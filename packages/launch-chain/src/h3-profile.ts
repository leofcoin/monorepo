/** Native offline H3 wallet commands. Never opens, converts or replaces legacy state. */
import { homedir } from 'node:os'
import { resolve, join, dirname } from 'node:path'
import { lstat, readdir, realpath, readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { randomBytes } from 'node:crypto'
import QRCode from 'qrcode'
import { PqH3Wallet, assertPqH3ChainId, PQ_H3_SCHEME } from '@leofcoin/multi-wallet/pq-h3'
import { assertPqH3Address } from '@leofcoin/lib/pq-h3-address'
import { privateDirectory, readBoundedFile, writePrivateExclusive } from './pq-profile.js'
import type { CliOptions } from './cli-options.js'

const profileName = 'h3-wallet.json'
const passwordName = '.h3-wallet-password'
export async function ownerRoot(root: string) {
  if (process.platform === 'win32') throw Error('H3 wallet requires private POSIX permissions')
  const s = await lstat(root)
  if (!s.isDirectory() || s.isSymbolicLink() || (s.mode & 0o077) || s.uid !== process.getuid?.() ||
      await realpath(root) !== root) throw Error('H3 wallet root must be a private canonical directory')
}
export async function resolveH3WalletPackageDir(override = process.env.LEOFCOIN_PQ_H3_WALLET_PACKAGE_DIR) {
  const dir = await realpath(override || dirname(dirname(fileURLToPath(import.meta.resolve('@leofcoin/multi-wallet/pq-h3')))))
  const manifest = JSON.parse(await readBoundedFile(join(dir,'package.json'),65536))
  if (manifest.name !== '@leofcoin/multi-wallet' || manifest.version !== '10.2.0' ||
      manifest.exports?.['./pq-h3']?.import !== './exports/pq-h3-wallet.js')
    throw Error('Exact @leofcoin/multi-wallet@10.2.0 H3 provider required')
  return dir
}
async function freshWalletRoot(root: string) {
  try { await ownerRoot(root);return (await readdir(root)).length===0 }
  catch(e){if((e as NodeJS.ErrnoException).code==='ENOENT')return true;throw e}
}
export async function defaultH3OperatorConfig(options: CliOptions){
  const root=resolve(homedir(),options.root??'.leofcoin/h3-lfc')
  const config=join(root,'validator-config.json')
  try{await readBoundedFile(config,32768,true);return config}
  catch(e){if((e as NodeJS.ErrnoException).code!=='ENOENT')throw e}
  if(!options.initialize)throw Error('Fresh H3 validator: run leofcoin validator --initialize once; existing signing journals are never reset')
  await runH3WalletCli({command:'account',positionals:[],root,passwordFile:options.passwordFile,httpPort:false,wsPort:false,shell:false})
  await ownerRoot(root)
  const {publicChainId,publicGenesisBase64,publicStars}=await import('@leofcoin/lib/pq-h3-public-profile')
  const profileFile=join(root,profileName),passwordFile=options.passwordFile?resolve(options.passwordFile):join(root,passwordName)
  const w=new PqH3Wallet()
  try{
    await w.importProfile((await readBoundedFile(passwordFile,4096,true)).trim(),JSON.parse(await readBoundedFile(profileFile,24000,true)),publicChainId)
    assertPqH3Address(w.selectedAccount)
    const account=w.selectedAccount,genesisFile=join(root,'genesis.bin')
    const bytes=Buffer.from(publicGenesisBase64,'base64')
    // An interrupted commissioning can reuse only its exact public genesis.
    try{const existing=await readFile(genesisFile);if(!existing.equals(bytes))throw Error('Existing H3 genesis differs; choose another root')}
    catch(e){if((e as NodeJS.ErrnoException).code!=='ENOENT')throw e;await writePrivateExclusive(genesisFile,bytes)}
    await writePrivateExclusive(config,JSON.stringify({schema:'leofcoin:h3-discovered-validator:v1',genesisFile,expectedChainId:publicChainId,account,walletProfileFile:profileFile,passwordFile,dataRoot:join(root,'lfc-h3-discovered-'+account),stars:[...publicStars],allowLoopback:false,minimumTip:null},null,2)+'\n')
    return config
  }finally{w.destroy()}
}
export async function runH3WalletCli(options: CliOptions) {
  if(options.command==='h3-genesis'){
    if(!options.outputFile||!options.outputFile.toLowerCase().endsWith('.bin')||options.root||options.passwordFile||options.chainId||
       options.operatorConfig||options.initialize||options.genesisFile||options.positionals.length||options.stars||options.experimentalPqNetwork)
      throw Error('Use h3-genesis --output <new.bin> to export the pinned public genesis')
    const { publicChainId,publicGenesisBase64 }=await import('@leofcoin/lib/pq-h3-public-profile')
    const {validatePqH3Genesis}=await import('@leofcoin/lib/pq-h3-genesis')
    const bytes=Buffer.from(publicGenesisBase64,'base64'),g=validatePqH3Genesis(bytes,publicChainId)
    await writePrivateExclusive(resolve(options.outputFile),bytes)
    process.stdout.write(`H3 genesis: ${resolve(options.outputFile)}\nH3 chain ID: ${g.chainId}\n`)
    return
  }

  if (!['pq-wallet-init', 'account', 'wallet-qr'].includes(options.command))
    throw Error('H3 validator/observer uses the separate H3 operator runtime, not the legacy launcher. See docs/h3-validator-admission.md.')
  if (options.outputFile && options.command!=='wallet-qr') throw Error('--output is only for wallet-qr')
  if (options.positionals.length || options.genesisFile || options.experimentalPqNetwork || options.stars)
    throw Error('H3 offline wallet accepts only --root, --password-file and --chain-id')
  if (PQ_H3_SCHEME !== 'ML-DSA-87:pure:h3-research:v1') throw Error('Unexpected H3 wallet provider')
  await resolveH3WalletPackageDir('')
  const { publicChainId } = await import('@leofcoin/lib/pq-h3-public-profile')
  let chainId = options.chainId ?? publicChainId
  let operatorAccount: string|undefined
  // Never reuse ~/.leofcoin/pq, including via a symlink.
  const root = resolve(homedir(), options.root ?? '.leofcoin/h3-lfc')
  let profileFile = join(root, profileName)
  let passwordFile = options.passwordFile ? resolve(options.passwordFile) : join(root,passwordName)
  if (options.operatorConfig) {
    if (options.command!=='wallet-qr'||options.root||options.passwordFile||options.chainId)
      throw Error('Use either --operator-config or the standalone H3 wallet root, not both')
    const config=JSON.parse(await readBoundedFile(resolve(options.operatorConfig),32768,true))
    if (!['leofcoin:h3-discovered-validator:v1','leofcoin:h3-controlled-validator:v1'].includes(config?.schema)||
        typeof config.walletProfileFile!=='string'||typeof config.passwordFile!=='string'||
        resolve(config.walletProfileFile)!==config.walletProfileFile||resolve(config.passwordFile)!==config.passwordFile)
      throw Error('Invalid H3 operator wallet configuration')
    chainId=config.expectedChainId
    profileFile=config.walletProfileFile;passwordFile=config.passwordFile
    if(config.schema==='leofcoin:h3-discovered-validator:v1'){
      assertPqH3Address(config.account);operatorAccount=config.account
    }
  }
  assertPqH3ChainId(chainId)
  if(options.command==='wallet-qr'&&!options.outputFile&&!process.stdout.isTTY)
    throw Error('Show QR in an interactive terminal or use --output <new.png>; never print wallet backup to logs')

  if(options.command==='account'&&!options.operatorConfig&&await freshWalletRoot(root))
    return runH3WalletCli({...options,command:'pq-wallet-init'})
  const wallet = new PqH3Wallet()
  try {
    if (options.command === 'pq-wallet-init') {
      await privateDirectory(root)
      await ownerRoot(root)
      if ((await readdir(root)).length) throw Error('H3 wallet initialization requires an empty dedicated root; existing data is never modified')
      const password = options.passwordFile
        ? (await readBoundedFile(passwordFile,4096,true)).trim()
        : randomBytes(32).toString('base64url')
      if (password.length < 16) throw Error('Use a strong private wallet password')
      if (!options.passwordFile) await writePrivateExclusive(passwordFile,password+'\n')
      await wallet.generate()
      wallet.bindChainId(chainId)
      assertPqH3Address(wallet.selectedAccount)
      await writePrivateExclusive(profileFile, JSON.stringify(await wallet.exportProfile(password))+'\n')
      process.stdout.write('OFFLINE H3 wallet created\n')
    } else {
      if(!options.operatorConfig)await ownerRoot(root)
      const password = (await readBoundedFile(passwordFile,4096,true)).trim()
      await wallet.importProfile(password,JSON.parse(await readBoundedFile(profileFile,24000,true)),chainId)
      assertPqH3Address(wallet.selectedAccount)
      if(operatorAccount&&operatorAccount!==wallet.selectedAccount)throw Error('Operator account does not match encrypted wallet')
      if(options.command==='wallet-qr'){
        if(password.length<16)throw Error('Use a strong private wallet password before exporting QR')
        const payload=JSON.stringify(await wallet.exportProfile(password))
        if(Buffer.byteLength(payload)>1800)throw Error('Encrypted backup exceeds a single scannable QR; use the encrypted profile file instead')
        if(options.outputFile){
          const output=resolve(options.outputFile)
          if(!output.toLowerCase().endsWith('.png'))throw Error('QR output must be a new .png file')
          const png=await QRCode.toBuffer(payload,{type:'png',errorCorrectionLevel:'M',margin:4,scale:6})
          await writePrivateExclusive(output,png)
          process.stdout.write(`Encrypted wallet QR saved: ${output}\n`)
        }else process.stdout.write(await QRCode.toString(payload,{type:'terminal',small:true,errorCorrectionLevel:'M'}))
        process.stdout.write('Private backup QR: open Import wallet in the H3 browser and scan or upload it. Enter your wallet password separately. Never share this QR or password.\n')
        return
      }
    }
    process.stdout.write(`H3 chain ID: ${chainId}\naccount: ${wallet.selectedAccount}\n`)
    if (options.command === 'pq-wallet-init')
      process.stdout.write(`profile: ${profileFile}\npassword file: ${passwordFile}\nKeep the profile and password file private.\n`)
  } finally { wallet.destroy() }
}
