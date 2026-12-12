export type PqSession = {
  readonly routingId: string
  readonly security: { readonly mode: 'required-pq'; readonly provider: { readonly peerId: string } }
  destroy(): void
}

export type NodeOptions = {
  genesis?: import('@leofcoin/lib/pq-genesis').PqGenesis
  identity?: object
  pqSession?: PqSession
  protocolVersion?: string
  chainId?: string
  network?: string
  networkVersion?: string
  version?: string
  stars?: string[]
  autoStart?: boolean
  root?: string
  storePrefix?: string
  storeNamespace?: string
  /** Optional explicit transport ID; otherwise generated and persisted per node. Not a wallet/account ID. */
  routingId?: string
  /** Browser account scope for the shared main-tab node's transport ID. */
  routingAccount?: string
}

export default class Node {
  static createPqSession(seed: Uint8Array, options: { allowExperimental: true }): Promise<PqSession>
  constructor(config?: NodeOptions, password?: string)
  ready: Promise<this>
}
