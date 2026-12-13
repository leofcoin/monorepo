import addresses from '@leofcoin/addresses'
import Chain from '@leofcoin/chain/chain'
import { PQ_NETWORK } from '@leofcoin/lib/pq'
import { startNode } from './node.js'

export type ValidatorOptions = {
  network?: string
  networkVersion?: string
  stars?: string[]
  root?: string
  password?: string
  genesisFile?: string
  experimentalPqNetwork?: boolean
  intervalMinutes?: number
  registrationTimeoutMs?: number
  httpPort?: number | false
  wsPort?: number | false
  heartbeat?: boolean
  signal?: AbortSignal
  logger?: Pick<Console, 'log' | 'warn' | 'error'>
}

export type ValidatorHandle = {
  account: string
  chain: Chain
  endpoints: { http: string[]; ws: string[] }
  transfer: (to: string, amount: bigint) => Promise<string>
  batch: import('./node.js').LocalNodeHandle['batch']
  walletBusy: boolean
  withWalletLock: import('./node.js').LocalNodeHandle['withWalletLock']
  stop: () => void
}

const delay = (milliseconds: number, signal?: AbortSignal) =>
  new Promise<void>((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason ?? new Error('validator stopped'))
    const onAbort = () => {
      clearTimeout(timeout)
      reject(signal?.reason ?? new Error('validator stopped'))
    }
    const timeout = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, milliseconds)
    signal?.addEventListener('abort', onAbort, { once: true })
  })

export const validateIntervalMinutes = (value: number): number => {
  if (!Number.isFinite(value) || value < 1) throw new Error('validator interval must be at least one minute')
  return value
}

export const startValidator = async (options: ValidatorOptions = {}): Promise<ValidatorHandle> => {
  if (options.signal?.aborted) throw options.signal.reason ?? new Error('validator startup aborted')
  const network = options.network ?? PQ_NETWORK
  const networkVersion = options.networkVersion ?? network.split(':')[1] ?? 'peach'
  const intervalMinutes = validateIntervalMinutes(options.intervalMinutes ?? 5)
  const registrationTimeoutMs = options.registrationTimeoutMs ?? 5 * 60_000
  const logger = options.logger ?? console
  const controller = new AbortController()
  options.signal?.addEventListener('abort', () => controller.abort(options.signal?.reason), { once: true })

  const node = await startNode({
    initializeObserver: false,
    network,
    networkVersion,
    stars: options.stars,
    root: options.root,
    password: options.password,
    genesisFile: options.genesisFile,
    experimentalPqNetwork: options.experimentalPqNetwork,
    httpPort: options.httpPort,
    wsPort: options.wsPort,
    signal: controller.signal
  })
  try {
  const chain = node.chain
  const chainRuntime = chain as any
  const peernet = (globalThis as any).peernet

  const account = peernet?.selectedAccount
  if (!account) throw new Error('validator identity has no selected account')
  logger.log(`validator account: ${account}`)

  const validators = network === PQ_NETWORK ? peernet.pqGenesis.addresses.validators : addresses.validators
  const isRegistered = () => chainRuntime.staticCall(validators, 'has', [account])
  if (!(await isRegistered())) {
    const [balanceValue, minimumValue] = await Promise.all([
      chainRuntime.balanceOf(account),
      chainRuntime.staticCall(validators, 'minimumBalance')
    ])
    const balance = BigInt(balanceValue)
    const minimumBalance = BigInt(minimumValue)
    if (balance < minimumBalance) {
      throw new Error(
        `validator account ${account} has balance ${balance}; registration requires at least ${minimumBalance}`
      )
    }

    const submitted = await chainRuntime.participate(account)
    if (submitted) throw new Error('validator registration state changed unexpectedly')
    logger.log('validator registration submitted; waiting for finalization...')
    const deadline = Date.now() + registrationTimeoutMs
    while (Date.now() < deadline && !(await isRegistered())) await delay(5_000, controller.signal)
    if (!(await isRegistered())) {
      throw new Error(
        'validator registration was not finalized; at least one existing validator must be online to produce it'
      )
    }
  }

  if (!(await chainRuntime.participate(account))) {
    throw new Error('validator is registered but participation did not activate')
  }
  logger.log('validator participation active')

  const transfer = node.transfer

  let sending = false
  const heartbeat = async () => {
    if (controller.signal.aborted || sending || node.walletBusy) return
    sending = true
    try {
      const balance = BigInt(await chainRuntime.balanceOf(account))
      if (balance <= 1n) {
        logger.warn(`heartbeat skipped: balance ${balance} is too low`)
        return
      }
      const hash = await transfer(account, 1n)
      logger.log(`heartbeat transaction finalized: ${hash}`)
    } catch (error) {
      logger.error(`heartbeat transaction failed: ${(error as Error)?.message ?? error}`)
    } finally {
      sending = false
    }
  }

  // Startup must not wait for a transaction to finalize. In particular, the
  // interactive wallet shell and API endpoints must remain available while a
  // single-node validator is still trying to produce/finalize its heartbeat.
  if (options.heartbeat !== false) void heartbeat()
  const interval = options.heartbeat === false ? undefined : setInterval(heartbeat, intervalMinutes * 60_000)
  const stop = () => {
    if (controller.signal.aborted) return
    controller.abort(new Error('validator stopped'))
    node.stop()
    if (interval) clearInterval(interval)
  }
  controller.signal.addEventListener('abort', () => interval && clearInterval(interval), { once: true })

  return { account, chain, endpoints: node.endpoints, transfer,
    batch: node.batch, withWalletLock: node.withWalletLock, get walletBusy() { return node.walletBusy }, stop }
  } catch (error) {
    controller.abort(error)
    node.stop()
    throw error
  }
}
