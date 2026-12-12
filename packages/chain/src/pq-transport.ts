export type PqSession = {
  readonly routingId: string
  readonly security: { readonly mode: 'required-pq'; readonly provider: { readonly peerId: string } }
  destroy(): void
}

// Keep offline and classical operation available with pre-SPQ SDKs. Online
// startup must use the exact SDK instance that issued the session handle.
type SessionSDK = {
  createPqSession?(seed: Uint8Array, options: { allowExperimental: true }): Promise<PqSession>
  isPqSession?(session: unknown): boolean
}

export function sessionFactory(sdk: unknown) {
  return async (seed: Uint8Array, options: { allowExperimental: true }): Promise<PqSession> => {
    const api = sdk as SessionSDK
    if (!api.createPqSession || !api.isPqSession)
      throw new Error('Install SPQ-enabled Peernet and Swarm; refusing plaintext fallback')
    return api.createPqSession(seed, options)
  }
}

export function assertSession(sdk: unknown, session: PqSession) {
  if (!(sdk as SessionSDK).isPqSession?.(session) || session.security.mode !== 'required-pq' ||
      session.security.provider.peerId !== session.routingId || !/^pq-peer1:[0-9a-f]{128}$/.test(session.routingId))
    throw new Error('PQ networking requires a live local SPQ session')
}

export function pqStars(input: unknown): string[] {
  if (!Array.isArray(input) || !input.length || input.length > 16)
    throw new Error('Specify 1–16 explicit PQ discovery stars')
  const stars = [...input]
  for (const value of stars) {
    if (typeof value !== 'string' || value.length > 2048) throw new Error('Invalid PQ star URL')
    const url = new URL(value)
    const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)
    if (url.username || url.password || url.hash ||
        !(url.protocol === 'wss:' || (loopback && url.protocol === 'ws:')))
      throw new Error('PQ discovery requires wss: or a loopback ws: Star')
  }
  Object.freeze(stars)
  return stars
}
