import State from './state.js'
import { PROTOCOL_VERSION, PQ_FINALITY_PROTOCOL_VERSION } from './constants.js'
import { isBlockProtocolCompatible } from './consensus/protocol-version.js'
import type { ChainConfig } from './types.js'

export class VersionControl extends State {
  constructor(config?: ChainConfig) {
    super(config)
    // Startup recovery validates historical blocks before init() returns.
    this.#currentVersion = this.genesis ? PQ_FINALITY_PROTOCOL_VERSION : PROTOCOL_VERSION
    this.version = this.#currentVersion
  }
  #currentVersion: string = PROTOCOL_VERSION

  async #setCurrentVersion() {
    this.version = this.#currentVersion
    await globalThis.chainStore.put('version', this.version)
  }
  async init() {
    super.init && (await super.init())

    if (!(await globalThis.chainStore.has('version'))) {
      await this.#setCurrentVersion()
      return
    }
    const storedVersion = new TextDecoder('utf-8', { fatal: true }).decode(await globalThis.chainStore.get('version'))
    if (!(this.genesis ? storedVersion === this.#currentVersion : isBlockProtocolCompatible(storedVersion, this.#currentVersion)))
      throw new Error(`Stored protocol ${storedVersion} is incompatible with ${this.#currentVersion}; explicit ledger migration or testnet reset required`)
    if (storedVersion !== this.#currentVersion) await this.#setCurrentVersion()
  }

  protected isVersionCompatible(peerVersion?: string) {
    return typeof peerVersion === 'string' && typeof this.version === 'string' &&
      (this.genesis ? peerVersion === this.version : isBlockProtocolCompatible(peerVersion, this.version))
  }
}

export default VersionControl
