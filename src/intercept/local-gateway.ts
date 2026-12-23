/**
 * Local-only passthrough gateway and remote call forwarding helpers for the
 * sub-client gateway interceptor.
 */

import { AsyncLocalStorage } from 'node:async_hooks'
import { RelayError } from '../relay-client.js'
import type { RelayClient, RelayClock } from '../relay-client.js'
import type { RelayPool } from '../relay-pool.js'
import { CATALOG_V2_CAPABILITY, invokeCatalogCompat } from '../catalog-compat.js'
import { isPlainObject } from '../plain-object.js'
import { fromVirtual, isVirtual, toVirtual } from '../virtual-id.js'
import { INVOKE_BINARY_RESULT_METHODS, extractResultAttachments, restoreInvokeBinary } from '../invoke-binary.js'
import type { SessionAddressInput, SessionHistoryCache } from '../session-history-cache.js'
import { parseWorkspaceEpoch, virtualizeWorkspace } from '../merge-streams.js'
import type { MergerIdentity } from '../merge-streams.js'
import type { SessionSummarySync } from './merged-streams.js'
import {
  CLIENT_METHOD_FIELDS,
  CodedStreamError,
  INTERCEPT_COPY,
  LINK_DOWN_CODES,
  REMOTE_REOPEN_MAX_MS,
  SESSION_STREAM_HOLD_ENDPOINTS,
  allClientFields,
  argsOf,
  closedReasonOf,
  isAsyncIterable,
  isRemoteWrite,
  messageOf,
  resolveInterceptLang,
  restoreRegisteredFields,
  restoreSessionReferences,
  rewriteResult,
  untilAborted,
} from './protocol.js'
import type {
  ClosedSessionRecord,
  DispatchEnvelope,
  InterceptLang,
  VirtualParts,
} from './protocol.js'

export const interceptBypass = new AsyncLocalStorage<boolean>()

/**
 * Execute `fn` while bypassing `installIntercept` on this process's
 * `typertGateway` so server-side handlers (`relayHandler`, `admin-routes`) in
 * dual-role `peer` mode read/mutate ONLY local sessions and never re-enter
 * outbound merged streams (anti-daisy-chaining + stream-storm prevention).
 */
export function runWithoutIntercept<T>(fn: () => T): T {
  return interceptBypass.run(true, fn)
}

function wrapLocalOnlyAsyncIterable<T>(iterable: AsyncIterable<T>): AsyncIterable<T> {
  return {
    [Symbol.asyncIterator](): AsyncIterator<T> {
      const iterator = runWithoutIntercept(() => iterable[Symbol.asyncIterator]())
      return {
        next: (...args) => runWithoutIntercept(() => iterator.next(...args)),
        ...(typeof iterator.return === 'function'
          ? { return: (value?: unknown) => runWithoutIntercept(() => iterator.return!(value)) }
          : {}),
        ...(typeof iterator.throw === 'function'
          ? { throw: (e?: unknown) => runWithoutIntercept(() => iterator.throw!(e)) }
          : {}),
      }
    },
  }
}

function wrapMaybePromisedIterable(result: unknown): unknown {
  if (result !== null && typeof result === 'object' && typeof (result as PromiseLike<unknown>).then === 'function') {
    return (result as Promise<unknown>).then((resolved) =>
      isAsyncIterable(resolved) ? wrapLocalOnlyAsyncIterable(resolved) : resolved,
    )
  }
  return isAsyncIterable(result) ? wrapLocalOnlyAsyncIterable(result) : result
}

/**
 * Build a local-only view over `typertGateway` whose `invoke`, `stream`,
 * `wireStream.open` and `dispatchEventResult` bypass `installIntercept`.
 */
export function createLocalOnlyGateway<G extends object>(gateway: G): G {
  const cachedWireStream = (() => {
    const ws = (gateway as { wireStream?: unknown }).wireStream
    if (ws === null || typeof ws !== 'object') return undefined
    return new Proxy(ws as object, {
      get(target, prop, receiver) {
        const value = Reflect.get(target, prop, receiver)
        if (prop === 'open' && typeof value === 'function') {
          return (...args: unknown[]) => wrapMaybePromisedIterable(runWithoutIntercept(() => Reflect.apply(value, target, args)))
        }
        return typeof value === 'function' ? value.bind(target) : value
      },
    })
  })()

  return new Proxy(gateway, {
    get(target, prop, receiver) {
      if (prop === 'wireStream' && cachedWireStream !== undefined) return cachedWireStream
      const value = Reflect.get(target, prop, receiver)
      if ((prop === 'invoke' || prop === 'dispatchRpc' || prop === 'dispatchEventResult') && typeof value === 'function') {
        return (...args: unknown[]) => runWithoutIntercept(() => Reflect.apply(value, target, args))
      }
      if ((prop === 'stream' || prop === 'openWireStream') && typeof value === 'function') {
        return (...args: unknown[]) => wrapMaybePromisedIterable(runWithoutIntercept(() => Reflect.apply(value, target, args)))
      }
      return typeof value === 'function' ? value.bind(target) : value
    },
  })
}

export interface CatalogTrackerDeps {
  pool: RelayPool | undefined
  singleRelay: RelayClient
  recordFailure: (endpoint: string, code: string) => void
}

export interface CatalogTracker {
  getSingleCache(): { identity: MergerIdentity; value: unknown } | undefined
  getSingleGeneration(): number
  bumpSingleGeneration(): void
  clearSingleCache(): void
  rememberServerCatalog(identity: MergerIdentity, value: unknown, generation: number): void
  serverCatalogCaches: Map<string, { identity: MergerIdentity; value: unknown }>
  catalogGenerations: Map<string, number>
  remoteDefaultOf(serverId: string): unknown
  fetchServerCatalog(identity: MergerIdentity, capabilities?: readonly string[]): void
  fetchServerCatalogFor(entry: { serverId: string; displayName: string; client: RelayClient }): void
}

export function createCatalogTracker(deps: CatalogTrackerDeps): CatalogTracker {
  const { pool, singleRelay, recordFailure } = deps
  let serverCatalogCache: { identity: MergerIdentity; value: unknown } | undefined
  let catalogGeneration = 0
  const serverCatalogCaches = new Map<string, { identity: MergerIdentity; value: unknown }>()
  const catalogGenerations = new Map<string, number>()

  const rememberServerCatalog = (identity: MergerIdentity, value: unknown, generation: number): void => {
    if (generation !== catalogGeneration) return
    serverCatalogCache = { identity, value }
  }

  const remoteDefaultOf = (serverId: string): unknown => {
    if (pool !== undefined) {
      const cached = serverCatalogCaches.get(serverId)
      return isPlainObject(cached?.value) ? cached.value.default : undefined
    }
    return serverCatalogCache?.identity.serverId === serverId && isPlainObject(serverCatalogCache.value)
      ? serverCatalogCache.value.default
      : undefined
  }

  const fetchServerCatalog = (identity: MergerIdentity, capabilities?: readonly string[]): void => {
    const generation = catalogGeneration
    const attempted = capabilities?.includes(CATALOG_V2_CAPABILITY) === true ? 'models/catalog' : 'session/modelCatalog'
    void invokeCatalogCompat((ns, m, a, s) => singleRelay.invoke(ns, m, a, s), {}, undefined, capabilities).then(
      ({ value }) => {
        rememberServerCatalog(identity, value, generation)
      },
      (error: unknown) => {
        recordFailure(attempted, error instanceof RelayError ? error.code : 'internal')
      },
    )
  }

  const fetchServerCatalogFor = (entry: { serverId: string; displayName: string; client: RelayClient }): void => {
    const serverId = entry.serverId
    const generation = catalogGenerations.get(serverId) ?? 0
    let capabilities: readonly string[] | undefined
    try {
      capabilities = entry.client.handshakeInfo?.capabilities
    } catch (error) {
      recordFailure('models/catalog', error instanceof RelayError ? error.code : 'internal')
      return
    }
    const attempted = capabilities?.includes(CATALOG_V2_CAPABILITY) === true ? 'models/catalog' : 'session/modelCatalog'
    void invokeCatalogCompat((ns, m, a, s) => entry.client.invoke(ns, m, a, s), {}, undefined, capabilities).then(
      ({ value }) => {
        if ((catalogGenerations.get(serverId) ?? 0) !== generation) return
        serverCatalogCaches.set(serverId, { identity: { serverId, serverName: entry.displayName }, value })
      },
      (error: unknown) => {
        recordFailure(attempted, error instanceof RelayError ? error.code : 'internal')
      },
    )
  }

  return {
    getSingleCache: () => serverCatalogCache,
    getSingleGeneration: () => catalogGeneration,
    bumpSingleGeneration: () => {
      catalogGeneration += 1
    },
    clearSingleCache: () => {
      serverCatalogCache = undefined
    },
    rememberServerCatalog,
    serverCatalogCaches,
    catalogGenerations,
    remoteDefaultOf,
    fetchServerCatalog,
    fetchServerCatalogFor,
  }
}

export type Verdict = { ok: true; client: RelayClient; serverId: string } | { ok: false; code: string; message: string }

export interface ForwardInvokerDeps {
  raw: object
  chainTarget: Record<string, unknown>
  pool: RelayPool | undefined
  singleRelay: RelayClient
  singleGetServerId: () => string | undefined
  transientOfflineServers: ReadonlySet<string>
  lang: InterceptLang | (() => InterceptLang) | undefined
  historyCache: SessionHistoryCache | undefined
  summarySync: SessionSummarySync
  workspaceEpochs: Map<string, number>
  removedWorkspaceEpochsByServer: Map<string, Map<string, number>>
  recordFailure: (endpoint: string, code: string) => void
  failEnvelope: (endpoint: string, code: string, message: string, details?: Record<string, unknown>) => DispatchEnvelope
  clearClosed: (virtuals: VirtualParts[]) => void
  enterForeground: (serverId: string) => () => void
  remoteDefaultOf: (serverId: string) => unknown
  serverDisplayNameOf: (serverId: string) => string | undefined
  rememberVirtualSessionId: (virtualId: unknown) => void
}

export interface ForwardInvoker {
  validate(endpoint: string, virtuals: VirtualParts[]): Verdict
  forwardEventResult(payload: unknown, signal: AbortSignal | undefined, peer: unknown): unknown
  forwardInvoke(
    endpoint: string,
    args: unknown,
    virtuals: VirtualParts[],
    signal: AbortSignal | undefined,
  ): Promise<DispatchEnvelope>
  throwRecorded(endpoint: string, code: string, text: string): never
}

export function createForwardInvoker(deps: ForwardInvokerDeps): ForwardInvoker {
  const {
    raw,
    chainTarget,
    pool,
    singleRelay,
    singleGetServerId,
    transientOfflineServers,
    lang,
    historyCache,
    summarySync,
    workspaceEpochs,
    removedWorkspaceEpochsByServer,
    recordFailure,
    failEnvelope,
    clearClosed,
    enterForeground,
    remoteDefaultOf,
    serverDisplayNameOf,
    rememberVirtualSessionId,
  } = deps

  const copy = () => INTERCEPT_COPY[resolveInterceptLang(lang)]

  function validate(endpoint: string, virtuals: VirtualParts[]): Verdict {
    const first = virtuals[0].serverId
    const c = copy()
    if (pool === undefined) {
      const current = singleGetServerId()
      if (current === undefined) return { ok: false, code: 'remote-offline', message: c.notConnected }
      if (virtuals.some((parts) => parts.serverId !== first) || current !== first) {
        return { ok: false, code: 'remote-mismatch', message: c.mismatch }
      }
      if (CLIENT_METHOD_FIELDS[endpoint] === undefined) {
        return { ok: false, code: 'remote-unsupported', message: c.unsupported }
      }
      return { ok: true, client: singleRelay, serverId: first }
    }
    if (virtuals.some((parts) => parts.serverId !== first)) {
      return { ok: false, code: 'remote-mismatch', message: c.mismatch }
    }
    const known = pool.entries().filter((entry) => entry.serverId !== undefined)
    if (known.length === 0) return { ok: false, code: 'remote-offline', message: c.notConnected }
    const target = known.find((entry) => entry.serverId === first)
    if (target === undefined) {
      if (transientOfflineServers.has(first)) return { ok: false, code: 'remote-offline', message: c.notConnected }
      return { ok: false, code: 'remote-mismatch', message: c.mismatch }
    }
    if (CLIENT_METHOD_FIELDS[endpoint] === undefined) {
      return { ok: false, code: 'remote-unsupported', message: c.unsupported }
    }
    return { ok: true, client: target.client, serverId: first }
  }

  function forwardEventResult(payload: unknown, signal: AbortSignal | undefined, peer: unknown): unknown {
    const args = argsOf(payload)
    const eventId = isPlainObject(args) ? args.eventId : undefined
    const virtual = fromVirtual(eventId)
    if (virtual === undefined) {
      return (chainTarget.dispatchRpc as (this: unknown, ...callArgs: unknown[]) => unknown).call(
        raw,
        '$events/result',
        payload,
        signal,
        peer,
      )
    }
    const endpoint = '$events/result'
    const route = ((): { client: RelayClient } | 'offline' | 'missing' | 'mismatch' => {
      if (pool === undefined) {
        const current = singleGetServerId()
        if (current === undefined || singleRelay.state !== 'online') return 'offline'
        if (virtual.serverId !== current) return 'mismatch'
        return { client: singleRelay }
      }
      const target = pool.getByServerId(virtual.serverId)
      if (target === undefined) return 'missing'
      if (target.client.state !== 'online') return 'offline'
      return { client: target.client }
    })()
    if (route === 'offline') {
      failEnvelope(endpoint, 'remote-offline', copy().writeOffline)
      return { ok: true, value: undefined }
    }
    if (route === 'missing') {
      failEnvelope(endpoint, 'remote-mismatch', copy().mismatch)
      return { ok: true, value: undefined }
    }
    if (route === 'mismatch') return failEnvelope(endpoint, 'remote-mismatch', copy().mismatch)
    const client = route.client
    return (async (): Promise<DispatchEnvelope> => {
      try {
        await client.postEventResult(virtual.id, isPlainObject(args) ? args.outcome : undefined, signal)
        return { ok: true, value: undefined }
      } catch (error) {
        const code = error instanceof RelayError ? error.code : 'internal'
        if (
          error instanceof RelayError &&
          error.status === 403 &&
          (code === 'unknown-event' || code === 'not-shared')
        ) {
          return { ok: true, value: undefined }
        }
        recordFailure(endpoint, code)
        return {
          ok: false,
          error: {
            code,
            message: messageOf(error),
            details: error instanceof RelayError && isPlainObject(error.details) ? error.details : {},
          },
        }
      }
    })()
  }

  async function forwardInvoke(
    endpoint: string,
    args: unknown,
    virtuals: VirtualParts[],
    signal: AbortSignal | undefined,
  ): Promise<DispatchEnvelope> {
    const verdict = validate(endpoint, virtuals)
    if (!verdict.ok) return failEnvelope(endpoint, verdict.code, verdict.message)
    if (isRemoteWrite(endpoint) && verdict.client.state !== 'online') {
      return failEnvelope(endpoint, 'remote-offline', copy().writeOffline)
    }
    const serverId = verdict.serverId
    const client = verdict.client
    const slash = endpoint.indexOf('/')
    const namespace = slash === -1 ? endpoint : endpoint.slice(0, slash)
    const method = slash === -1 ? '' : endpoint.slice(slash + 1)
    try {
      let clone: unknown = structuredClone(args)
      const fields = allClientFields(endpoint)
      if (fields !== undefined) restoreRegisteredFields(fields, clone)
      if (endpoint === 'session/create') {
        const request = isPlainObject(clone) ? clone.request : undefined
        if (isPlainObject(request)) delete request.sessionId
      }
      const references = restoreSessionReferences(clone, namespace, method, serverId)
      clone = references.args
      if (!references.ok) {
        return failEnvelope(endpoint, 'remote-unsupported', copy().referenceNotOnServer)
      }
      const pageRequest =
        endpoint === 'session/page' && isPlainObject(clone) && isPlainObject(clone.request) ? clone.request : undefined
      const pageBeforeSeq = pageRequest?.beforeSeq
      const pageThroughSeq = pageRequest?.throughSeq
      const pageTurnWindow = isPlainObject(pageRequest?.turnWindow) ? pageRequest.turnWindow : undefined
      const pageAddress = pageRequest?.address
      const pageCacheable =
        historyCache !== undefined &&
        pageRequest !== undefined &&
        pageAddress !== undefined &&
        typeof pageBeforeSeq === 'number' &&
        Number.isSafeInteger(pageBeforeSeq) &&
        pageBeforeSeq >= 0 &&
        typeof pageThroughSeq === 'number' &&
        Number.isSafeInteger(pageThroughSeq) &&
        pageBeforeSeq <= pageThroughSeq + 1
      const pageParams = pageCacheable
        ? {
            beforeSeq: pageBeforeSeq,
            ...(typeof pageRequest.maxMessages === 'number' && Number.isSafeInteger(pageRequest.maxMessages)
              ? { maxMessages: pageRequest.maxMessages }
              : {}),
            ...(pageTurnWindow !== undefined &&
            typeof pageTurnWindow.minMessages === 'number' &&
            Number.isSafeInteger(pageTurnWindow.minMessages)
              ? { minMessages: pageTurnWindow.minMessages }
              : {}),
            ...(pageTurnWindow !== undefined &&
            typeof pageTurnWindow.minTurns === 'number' &&
            Number.isSafeInteger(pageTurnWindow.minTurns)
              ? { minTurns: pageTurnWindow.minTurns }
              : {}),
          }
        : undefined
      if (pageCacheable && pageParams !== undefined) {
        const cachedPage = historyCache.getPage(serverId, pageAddress as SessionAddressInput, pageParams)
        if (cachedPage !== undefined) {
          clearClosed(virtuals)
          return { ok: true, value: structuredClone(cachedPage) }
        }
      }
      const leaveFg = enterForeground(serverId)
      let value: unknown
      try {
        value = await client.invoke(namespace, method, clone, signal)
      } finally {
        leaveFg()
      }
      clearClosed(virtuals)
      const restored = INVOKE_BINARY_RESULT_METHODS.has(endpoint) ? restoreInvokeBinary(value) : value
      if (INVOKE_BINARY_RESULT_METHODS.has(endpoint)) {
        const extracted = extractResultAttachments(restored)
        return {
          ok: true,
          value: rewriteResult(endpoint, extracted.value, serverId, remoteDefaultOf(serverId)),
          ...(extracted.attachments.length > 0 ? { attachments: extracted.attachments } : {}),
        }
      }
      if (endpoint === 'workspace/insertSessionBefore' && isPlainObject(restored) && isPlainObject(restored.workspace)) {
        const requestedWsId =
          isPlainObject(args) && isPlainObject(args.request) && typeof args.request.workspaceId === 'string'
            ? args.request.workspaceId
            : undefined
        const requestedParts = requestedWsId !== undefined ? fromVirtual(requestedWsId) : undefined
        const rawWsId = typeof restored.workspace.workspaceId === 'string' ? restored.workspace.workspaceId : undefined
        const effectiveEpoch = Math.max(
          workspaceEpochs.get(serverId) ?? 0,
          requestedParts !== undefined && requestedParts.serverId === serverId ? parseWorkspaceEpoch(requestedParts.id) : 0,
          rawWsId !== undefined ? (removedWorkspaceEpochsByServer.get(serverId)?.get(rawWsId) ?? 0) : 0,
        )
        const ws = virtualizeWorkspace(
          restored.workspace,
          { serverId, serverName: serverDisplayNameOf(serverId) ?? serverId },
          'none',
          resolveInterceptLang(lang),
          effectiveEpoch,
        )
        return { ok: true, value: { ...restored, workspace: ws } }
      }
      const rewrittenValue = rewriteResult(endpoint, restored, serverId, remoteDefaultOf(serverId))
      if (pageCacheable && pageParams !== undefined) {
        historyCache?.putPage(serverId, pageAddress as SessionAddressInput, pageParams, structuredClone(rewrittenValue))
      }
      if ((endpoint === 'session/create' || endpoint === 'session/fork' || endpoint === 'sidechat/fork') && isPlainObject(rewrittenValue)) {
        rememberVirtualSessionId(rewrittenValue.sessionId)
      } else if (endpoint === 'rewind/rewind' && isPlainObject(rewrittenValue)) {
        const newSessionId = rewrittenValue.newSessionId
        if (typeof newSessionId === 'string' && newSessionId !== '' && isVirtual(newSessionId)) {
          rememberVirtualSessionId(newSessionId)
          summarySync.noteForwardedSessionIds([newSessionId])
        }
      }
      return { ok: true, value: rewrittenValue }
    } catch (error) {
      const code = error instanceof RelayError ? error.code : 'internal'
      if (error instanceof RelayError && (code === 'unshared' || code === 'not-shared')) {
        for (const parts of virtuals) historyCache?.deleteSessionFamily(parts.serverId, parts.id)
      }
      recordFailure(endpoint, code)
      const message = code === 'not-shared' ? copy().closed : messageOf(error)
      const rawDetails = error instanceof RelayError && isPlainObject(error.details) ? error.details : {}
      let details = rawDetails
      if (endpoint === 'rewind/rewind' && code === 'session/workspace-attach-failed') {
        return {
          ok: false,
          error: { code: 'gateway/internal', message: 'rewind failed: workspace attachment failed', details: {} },
        }
      }
      if (
        (endpoint === 'session/create' || endpoint === 'session/fork' || endpoint === 'sidechat/fork') &&
        code === 'session/workspace-attach-failed' &&
        typeof rawDetails.sessionId === 'string' &&
        rawDetails.sessionId !== ''
      ) {
        const virtualChild = toVirtual(serverId, rawDetails.sessionId)
        rememberVirtualSessionId(virtualChild)
        details = {
          ...rawDetails,
          sessionId: virtualChild,
          ...(typeof rawDetails.workspaceId === 'string' && rawDetails.workspaceId !== ''
            ? { workspaceId: toVirtual(serverId, rawDetails.workspaceId) }
            : {}),
        }
      } else if (
        (code === 'session/not-found' ||
          code === 'rewind/in-flight' ||
          code === 'session/fork-unavailable' ||
          endpoint.startsWith('messageFeedback/')) &&
        typeof rawDetails.sessionId === 'string' &&
        rawDetails.sessionId !== ''
      ) {
        details = {
          ...rawDetails,
          sessionId: toVirtual(serverId, rawDetails.sessionId),
        }
      } else if (endpoint.startsWith('environmentOption/') || endpoint.startsWith('execHostOption/')) {
        const hasHandle = typeof rawDetails.handle === 'string' && rawDetails.handle !== ''
        const hasHost = typeof rawDetails.host === 'string' && rawDetails.host !== ''
        if (hasHandle || hasHost) {
          details = {
            ...rawDetails,
            ...(hasHandle ? { handle: toVirtual(serverId, rawDetails.handle as string) } : {}),
            ...(hasHost ? { host: toVirtual(serverId, rawDetails.host as string) } : {}),
          }
        }
      }
      return { ok: false, error: { code, message, details } }
    }
  }

  function throwRecorded(endpoint: string, code: string, text: string): never {
    failEnvelope(endpoint, code, text)
    throw new CodedStreamError(code, text)
  }

  return {
    validate,
    forwardEventResult,
    forwardInvoke,
    throwRecorded,
  }
}

export type ServeWait = 'online' | 'aborted' | 'revoked' | 'unpaired' | 'swapped'

export interface OnlineWaiterDeps {
  pool: RelayPool | undefined
  clock: RelayClock
  lang: InterceptLang | (() => InterceptLang) | undefined
  historyCache: SessionHistoryCache | undefined
  closedClearWaiters: Set<() => void>
  watchPool: (fn: () => void) => () => void
  registerClosed: (sessionId: string, reason: ClosedSessionRecord['reason']) => void
  recordFailure: (endpoint: string, code: string) => void
}

export interface OnlineWaiter {
  waitForOnline(client: RelayClient | undefined, signal: AbortSignal | undefined, serverId?: string): Promise<ServeWait>
  delayWait(signal: AbortSignal | undefined, ms: number): Promise<void>
  waitServeAgain(client: RelayClient, signal: AbortSignal | undefined, backoffMs: number, serverId?: string): Promise<ServeWait>
  handleStreamError(
    endpoint: string,
    error: unknown,
    client: RelayClient,
    serverId: string,
    claimed: VirtualParts[],
    signal: AbortSignal | undefined,
    first: boolean,
    reopenDelayMs: number,
  ): Promise<{ action: 'hold-return' } | { action: 'reopen'; client: RelayClient; nextDelayMs: number }>
}

export function createOnlineWaiter(deps: OnlineWaiterDeps): OnlineWaiter {
  const { pool, clock, lang, historyCache, closedClearWaiters, watchPool, registerClosed, recordFailure } = deps
  const copy = () => INTERCEPT_COPY[resolveInterceptLang(lang)]

  function waitForOnline(client: RelayClient | undefined, signal: AbortSignal | undefined, serverId?: string): Promise<ServeWait> {
    return new Promise<ServeWait>((resolve) => {
      if (signal?.aborted === true) {
        resolve('aborted')
        return
      }
      if (pool !== undefined && serverId !== undefined) {
        const current = pool.getByServerId(serverId)?.client
        if (current !== undefined && current !== client) {
          resolve('swapped')
          return
        }
        if (client !== undefined && current === client && client.state === 'online') {
          resolve('online')
          return
        }
        if (client !== undefined && current === client && (client.state === 'revoked' || client.state === 'unpaired')) {
          resolve(client.state)
          return
        }
        let settled = false
        let off: (() => void) | undefined
        let offPool: (() => void) | undefined
        const settle = (verdict: ServeWait): void => {
          if (settled) return
          settled = true
          off?.()
          offPool?.()
          signal?.removeEventListener('abort', onAbort)
          resolve(verdict)
        }
        const onAbort = (): void => settle('aborted')
        if (current === client && client !== undefined) {
          off = client.subscribe((state) => {
            if (state === 'online') settle('online')
            else if (state === 'revoked' || state === 'unpaired') settle(state)
          })
        }
        offPool = watchPool(() => {
          const now = pool.getByServerId(serverId)?.client
          if (now !== undefined && now !== client) settle('swapped')
        })
        signal?.addEventListener('abort', onAbort, { once: true })
        return
      }
      if (client === undefined) {
        resolve('unpaired')
        return
      }
      if (client.state === 'online') {
        resolve('online')
        return
      }
      if (client.state === 'revoked' || client.state === 'unpaired') {
        resolve(client.state)
        return
      }
      let off: (() => void) | undefined
      const settle = (verdict: ServeWait): void => {
        if (off === undefined) return
        off()
        off = undefined
        signal?.removeEventListener('abort', onAbort)
        resolve(verdict)
      }
      const onAbort = (): void => settle('aborted')
      off = client.subscribe((state) => {
        if (state === 'online') settle('online')
        else if (state === 'revoked' || state === 'unpaired') settle(state)
      })
      signal?.addEventListener('abort', onAbort, { once: true })
    })
  }

  function delayWait(signal: AbortSignal | undefined, ms: number): Promise<void> {
    return new Promise<void>((resolve) => {
      const done = (): void => {
        clock.clearTimeout(timer)
        signal?.removeEventListener('abort', onAbort)
        resolve()
      }
      const onAbort = (): void => done()
      const timer = clock.setTimeout(done, ms)
      signal?.addEventListener('abort', onAbort, { once: true })
    })
  }

  async function waitServeAgain(
    client: RelayClient,
    signal: AbortSignal | undefined,
    backoffMs: number,
    serverId?: string,
  ): Promise<ServeWait> {
    if (pool !== undefined && serverId !== undefined) {
      const current = pool.getByServerId(serverId)?.client
      if (current !== undefined && current !== client) return 'swapped'
      if (current !== undefined) client = current
      if (client.state === 'online' && current === client) {
        await delayWait(signal, backoffMs)
        if (signal?.aborted === true) return 'aborted'
        const after = pool.getByServerId(serverId)?.client
        if (after !== undefined && after !== client) return 'swapped'
        if (after === undefined) return waitForOnline(client, signal, serverId)
        if (client.state !== 'online') return waitForOnline(client, signal, serverId)
        return 'online'
      }
      return waitForOnline(client, signal, serverId)
    }
    if (client.state === 'online') {
      await delayWait(signal, backoffMs)
      if (signal?.aborted === true) return 'aborted'
      if (client.state !== 'online') return waitForOnline(client, signal)
      return 'online'
    }
    return waitForOnline(client, signal)
  }

  async function handleStreamError(
    endpoint: string,
    error: unknown,
    client: RelayClient,
    serverId: string,
    claimed: VirtualParts[],
    signal: AbortSignal | undefined,
    first: boolean,
    reopenDelayMs: number,
  ): Promise<{ action: 'hold-return' } | { action: 'reopen'; client: RelayClient; nextDelayMs: number }> {
    const code = error instanceof RelayError ? error.code : 'internal'
    if (error instanceof RelayError && (code === 'unshared' || code === 'not-shared')) {
      for (const parts of claimed) {
        registerClosed(toVirtual(parts.serverId, parts.id), closedReasonOf(error))
        historyCache?.deleteSessionFamily(parts.serverId, parts.id)
      }
      recordFailure(endpoint, code)
      if (endpoint === 'session/follow' && !first && signal !== undefined) {
        let onCleared: (() => void) | undefined
        await Promise.race([
          untilAborted(signal),
          new Promise<void>((resolve) => {
            const waiter = (): void => {
              closedClearWaiters.delete(waiter)
              onCleared = undefined
              resolve()
            }
            onCleared = waiter
            closedClearWaiters.add(waiter)
          }),
        ])
        if (onCleared !== undefined) closedClearWaiters.delete(onCleared)
        return { action: 'hold-return' }
      }
      throw new CodedStreamError(code, copy().closed)
    }
    recordFailure(endpoint, code)
    if (!(error instanceof RelayError) || !LINK_DOWN_CODES.has(code)) {
      throw new CodedStreamError(code, messageOf(error))
    }
    if (!SESSION_STREAM_HOLD_ENDPOINTS.has(endpoint)) {
      throw new CodedStreamError(code, messageOf(error))
    }
    let currentClient = client
    let serve = await waitServeAgain(currentClient, signal, reopenDelayMs, serverId)
    while (serve === 'swapped') {
      const next = pool?.getByServerId(serverId)?.client ?? currentClient
      currentClient = next
      serve = await waitServeAgain(currentClient, signal, reopenDelayMs, serverId)
    }
    if (serve === 'aborted') return { action: 'hold-return' }
    if (serve !== 'online') {
      recordFailure(endpoint, serve)
      const c = copy()
      throw new CodedStreamError(serve, serve === 'revoked' ? c.revoked : c.unpaired)
    }
    return {
      action: 'reopen',
      client: currentClient,
      nextDelayMs: Math.min(reopenDelayMs * 2, REMOTE_REOPEN_MAX_MS),
    }
  }

  return {
    waitForOnline,
    delayWait,
    waitServeAgain,
    handleStreamError,
  }
}
