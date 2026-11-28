/**
 * The owner Peer this plugin speaks as when it calls the typert gateway on
 * its own behalf (relay routes, admin projections, the intercept
 * self-check, the `$events` relay subscription).
 *
 * DSH 0.2.1-alpha.3 removed the gateway's implicit operator fallback
 * (`gateway.operatorPeer()`, `connection.operator` and the `OperatorPeer`
 * export are gone): every gateway call — `invoke`, `stream`,
 * `openWireStream`, `dispatchRpc` — now asserts a live Peer, and `$events` /
 * `$events/result` additionally demand `principal.kind === 'owner'` and
 * `interactions === 'answer'`, with the result answered by the SAME Peer that
 * opened the stream. The sanctioned in-process door is
 * `connection.createPeer({ principal: { kind: 'owner' }, interactions:
 * 'answer' })` (docs/upgrade-guide/v0.2.1-alpha.2/operator-connect), whose
 * Peer is disposed with the Context that read `connection`.
 *
 * Resolution order: a cached `createPeer` Peer (recreated once its scope is
 * disposed), else `connection.browserPeer` (also an owner/answer Peer),
 * else `undefined` — the pre-alpha.3 behavior, where the gateway itself
 * defaulted a missing Peer to its operator.
 */

export interface PeerLike {
  readonly signal?: AbortSignal
}

export interface PeerConnectionLike {
  createPeer?: (options: { principal: { kind: 'owner' }; interactions?: 'answer' | 'none' }) => unknown
  browserPeer?: unknown
}

function isLive(peer: unknown): boolean {
  if (peer === null || typeof peer !== 'object') return false
  const signal = (peer as PeerLike).signal
  return !(signal instanceof AbortSignal) || !signal.aborted
}

export function createOwnerPeerSource(getConnection: () => unknown): () => unknown {
  let cached: unknown
  return () => {
    let connection: PeerConnectionLike | undefined
    try {
      const value = getConnection()
      connection = value !== null && typeof value === 'object' ? (value as PeerConnectionLike) : undefined
    } catch {
      connection = undefined
    }
    if (connection === undefined) return undefined
    if (typeof connection.createPeer === 'function') {
      if (isLive(cached)) return cached
      cached = connection.createPeer({ principal: { kind: 'owner' }, interactions: 'answer' })
      return cached
    }
    const browser = connection.browserPeer
    return browser !== null && typeof browser === 'object' ? browser : undefined
  }
}

export function withPeer<T extends object>(request: T, getPeer: (() => unknown) | undefined): T & { peer?: unknown } {
  const peer = getPeer?.()
  return peer === undefined ? request : { ...request, peer }
}

export function createSharedApiFetchGetter(
  getConnection: () => unknown,
  getPeer: () => unknown = createOwnerPeerSource(getConnection),
): () => ((request: Request) => Promise<Response>) | undefined {
  return () => {
    let connection:
      | {
          createSharedFetchHandler?: (channel: string) => {
            fetch?: (request: Request, peer?: unknown) => Promise<Response>
          }
        }
      | undefined
    try {
      const value = getConnection()
      connection = value !== null && typeof value === 'object' ? (value as typeof connection) : undefined
    } catch {
      connection = undefined
    }
    const handler = connection?.createSharedFetchHandler?.('/api')
    const fetch = handler?.fetch
    return typeof fetch === 'function' ? (request) => fetch.call(handler, request, getPeer()) : undefined
  }
}
