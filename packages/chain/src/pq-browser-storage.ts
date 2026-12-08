import { assertChainId } from '@leofcoin/lib/chain-identity'
import Peernet from '@leofcoin/peernet/browser'
import Storage from '@leofcoin/storage'

export async function acquirePqBrowserStorageLease(chainId: string, locks = globalThis.navigator?.locks): Promise<void> {
  const id = assertChainId(chainId)
  if (!locks?.request) throw new Error('PQ browser storage requires Web Locks')
  await new Promise<void>((resolve, reject) => {
    locks.request(`leofcoin:pq-browser-storage:v1:${id}`, { mode: 'exclusive', ifAvailable: true }, async lock => {
      if (!lock) throw new Error('Another browser realm owns this PQ chain; close it before starting')
      resolve()
      // The node and its workers have no complete shutdown API. Keep the lease
      // until the browser destroys this realm, including after failed startup.
      await new Promise<void>(() => {})
    }).catch(reject)
  })
}

export function pqBrowserPeernet(chainId: string): typeof Peernet {
  const namespace = `pq-${assertChainId(chainId).slice(4)}`
  class ScopedStorage extends Storage {
    constructor(name?: string, root?: string, options?: ConstructorParameters<typeof Storage>[2]) {
      super(name, root, { ...options, browserNamespace: namespace })
    }
  }
  globalThis.LeofcoinStorage = ScopedStorage
  return class extends Peernet {
    async addStore(name: string, prefix: string, root: string, isPrivate?: boolean): Promise<void> {
      if (this.hasDaemon) throw new Error('PQ browser storage cannot use the unscoped local daemon')
      if (globalThis.LeofcoinStorage !== ScopedStorage)
        throw new Error('PQ browser storage constructor changed during startup')
      const realm = globalThis as typeof globalThis & Record<string, unknown>
      const existing = realm[`${name}Store`]
      if (existing && !(existing instanceof ScopedStorage))
        throw new Error(`PQ browser store ${name} is not chain-scoped`)
      await super.addStore(name, prefix, root, isPrivate)
      if (!(realm[`${name}Store`] instanceof ScopedStorage))
        throw new Error(`PQ browser store ${name} is not chain-scoped`)
    }
  }
}
