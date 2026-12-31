export type CliCommand = 'node' | 'validator' | 'account' | 'balance' | 'status' | 'transfer' | 'gateway' | 'mandate' | 'batch' | 'pq-wallet-init' | 'wallet-qr' | 'h3-genesis' | 'help' | 'version'

export type CliOptions = {
  command: CliCommand
  positionals: string[]
  network?: string
  root?: string
  passwordFile?: string
  genesisFile?: string
  chainId?: string
  operatorConfig?: string
  initialize?: boolean
  newTransfer?: boolean
  renewGateway?: boolean
  nodeUi?: boolean
  autoBilling?: boolean
  gateway?: boolean
  gatewayUi?: boolean
  gatewayAutoOpen?: boolean
  gatewayExit?: boolean
  gatewayClient?: string
  gatewayAllow?: string[]
  gatewayBrowser?: boolean
  gatewayPort?: number
  gatewayChrome?: string
  gatewayUrl?: string
  outputFile?: string
  experimentalPqNetwork?: boolean
  intervalMinutes?: number
  httpPort: number | false
  wsPort: number | false
  shell: boolean
  stars?: string[]
}

const commands = new Set<CliCommand>(['node', 'validator', 'account', 'balance', 'status', 'transfer', 'gateway', 'mandate', 'batch', 'pq-wallet-init', 'wallet-qr', 'h3-genesis', 'help', 'version'])

const port = (name: string, value: string): number => {
  const parsed = Number(value)
  if (!Number.isSafeInteger(parsed) || parsed < 1 || parsed > 65_535) throw new Error(`${name} must be a valid port`)
  return parsed
}

export const parseCliOptions = (args: string[]): CliOptions => {
  let command: CliCommand | undefined
  const positionals: string[] = []
  const stars: string[] = []
  const options: CliOptions = { command: 'help', positionals, httpPort: 8080, wsPort: 4040, shell: true }
  const value = (index: number, name: string) => {
    const result = args[index + 1]
    if (!result || result.startsWith('-')) throw new Error(`${name} requires a value`)
    return result
  }

  for (let index = 0; index < args.length; index += 1) {
    const argument = args[index]
    if (argument === '-h' || argument === '--help') command = 'help'
    else if (argument === '-v' || argument === '--version') command = 'version'
    else if (argument === '--network') options.network = value(index++, argument)
    else if (argument === '--root') options.root = value(index++, argument)
    else if (argument === '--password-file') options.passwordFile = value(index++, argument)
    else if (argument === '--output') options.outputFile = value(index++, argument)
    else if (argument === '--operator-config') options.operatorConfig = value(index++, argument)
    else if (argument === '--initialize') options.initialize = true
    else if (argument === '--new-transfer') options.newTransfer = true
    else if (argument === '--renew') options.renewGateway = true
    else if (argument === '--node-ui') options.nodeUi = true
    else if (argument === '--auto-billing') options.autoBilling = true
    else if (argument === '--gateway' || argument === '--gateway-ui') { options.gateway = true; options.gatewayUi = true; if(argument==='--gateway-ui')options.gatewayAutoOpen=true }
    else if (argument === '--gateway-id') options.gateway = true
    else if (argument === '--gateway-exit') options.gatewayExit = true
    else if (argument === '--gateway-client') options.gatewayClient = value(index++, argument)
    else if (argument === '--gateway-allow') (options.gatewayAllow ??= []).push(value(index++, argument))
    else if (argument === '--gateway-browser') options.gatewayBrowser = true
    else if (argument === '--gateway-port') options.gatewayPort = port(argument, value(index++, argument))
    else if (argument === '--gateway-chrome') options.gatewayChrome = value(index++, argument)
    else if (argument === '--gateway-url') options.gatewayUrl = value(index++, argument)
    else if (argument === '--chain-id') options.chainId = value(index++, argument)
    else if (argument === '--genesis') options.genesisFile = value(index++, argument)
    else if (argument === '--experimental-pq-network') options.experimentalPqNetwork = true
    else if (argument === '--interval') {
      options.intervalMinutes = Number(value(index++, argument))
      if (!Number.isFinite(options.intervalMinutes) || options.intervalMinutes < 1) throw new Error('--interval must be at least one minute')
    } else if (argument === '--http-port') options.httpPort = port(argument, value(index++, argument))
    else if (argument === '--ws-port') options.wsPort = port(argument, value(index++, argument))
    else if (argument === '--no-endpoints') { options.httpPort = false; options.wsPort = false }
    else if (argument === '--no-shell') options.shell = false
    else if (argument === '--star') stars.push(value(index++, argument))
    else if (argument === '--no-stars') options.stars = []
    else if (argument.startsWith('-')) throw new Error(`unknown option: ${argument}`)
    else if (!command) {
      if (!commands.has(argument as CliCommand)) throw new Error(`unknown command: ${argument}`)
      command = argument as CliCommand
    } else positionals.push(argument)
  }

  options.command = command ?? 'help'
  if (options.experimentalPqNetwork && args.includes('--no-stars'))
    throw new Error('--experimental-pq-network conflicts with --no-stars')
  if (stars.length && args.includes('--no-stars')) throw new Error('--star conflicts with --no-stars')
  if (stars.length > 0) options.stars = stars
  return options
}

import {assertPqH3Address} from '@leofcoin/lib/pq-h3-address'
/** Presentation alias only: the digest and canonical PQ routing identifier
 * remain unchanged on the transport, in signatures and machine records. */
export function normalizeGatewayPeerId(value:unknown):string|undefined{
 if(typeof value!=='string')return
 const match=/^(?:peer|pq-peer1):([0-9a-f]{128})$/.exec(value)
 if(match&&match[0]===value)return 'pq-peer1:'+match[1]
}
export function displayGatewayPeerId(value:unknown):string|undefined{
 const canonical=normalizeGatewayPeerId(value)
 return canonical&&'peer:'+canonical.slice('pq-peer1:'.length)
}
const gatewayPeer=(id:unknown)=>normalizeGatewayPeerId(id)!==undefined
const gatewayAccount=(id:unknown)=>{try{assertPqH3Address(id);return true}catch{return false}}
const gatewayTarget=(id:unknown)=>gatewayPeer(id)||gatewayAccount(id)
const gatewayHttpsAddress=(value:string)=>{if(value.length>2048)throw Error('Enter an HTTPS URL');const url=new URL(value);if(url.protocol!=='https:'||url.username||url.password||url.port&&url.port!=='443')throw Error('Enter an HTTPS URL')}
export function validateGatewayOptions(o:CliOptions){
 if(o.gatewayClient)o.gatewayClient=normalizeGatewayPeerId(o.gatewayClient)??o.gatewayClient
 if(o.gatewayAllow)o.gatewayAllow=o.gatewayAllow.map(id=>normalizeGatewayPeerId(id)??id)
 if(!(o.gateway||o.gatewayExit||o.gatewayClient))throw Error('Use --gateway, --gateway-exit or --gateway-client')
 if(o.gatewayExit&&o.gatewayClient||o.gatewayClient&&!gatewayTarget(o.gatewayClient))throw Error('Choose one gateway role and a wallet address or explicit static peer ID')
 if(o.gatewayExit&&o.gatewayAllow&&(!o.gatewayAllow.length||o.gatewayAllow.length>32||new Set(o.gatewayAllow).size!==o.gatewayAllow.length||o.gatewayAllow.some(id=>!gatewayPeer(id)))||o.gatewayAllow&&!o.gatewayExit)throw Error('Gateway exit requires explicit unique --gateway-allow peer IDs')
 if(o.gatewayBrowser&&!o.gatewayClient||o.gatewayPort!==undefined&&!o.gatewayClient)throw Error('Gateway browser/port requires --gateway-client')
 if((o.gatewayChrome||o.gatewayUrl)&&!o.gatewayBrowser&&!o.gateway)throw Error('Browser settings require --gateway-browser or --gateway')
 if(o.gatewayUrl)gatewayHttpsAddress(o.gatewayUrl)
 if(o.stars?.length===0&&(o.gatewayExit||o.gatewayClient))throw Error('Gateway requires an authenticated discovery Star')
}

/** Auto-open only after the user explicitly requests the desktop Browser UI.
 * Headless services and the existing --gateway shell never launch a window. */
export function shouldOpenGatewayCompanion(o:CliOptions,platform:string,stdinTTY:boolean,stdoutTTY:boolean,desktopSession:boolean){
 return !!(o.gatewayAutoOpen&&o.gatewayUi&&o.shell&&!o.gatewayExit&&!o.gatewayBrowser&&stdinTTY&&stdoutTTY&&(platform==='darwin'||platform==='linux'&&desktopSession))
}
