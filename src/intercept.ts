/**
 * The local gateway interception facade: re-exports the pure protocol
 * rewriting helpers, local-only passthrough gateway, merged stream state
 * machines, and startup self-check from `./intercept/*`, and wires
 * `installIntercept` on the raw `typertGateway` instance.
 */

import { RelayError, defaultClock } from './relay-client.js'
import type { RelayClient, RelayState } from './relay-client.js'
import { checkGatewayShape } from './intercept-shape.js'
import { CATALOG_V2_CAPABILITY, invokeCatalogCompat, isEndpointMissingError } from './catalog-compat.js'
import { isPlainObject } from './plain-object.js'
import { fromVirtual, isVirtual, toVirtual } from './virtual-id.js'
import { encodeSessionReferenceUri } from './session-reference.js'
import {
  createSessionHistoryCache,
  normalizeSessionAddress,
  type SessionAddressInput,
  type SessionHistoryCache,
} from './session-history-cache.js'
import {
  createSessionPrewarmScheduler,
  type SessionPrewarmScheduler,
} from './session-prewarm.js'
import {
  createForgeStatesMerger,
  createSessionStatusMerger,
  mergeAgentPresetRosters,
  mergeModelCatalogs,
  mergeSessionList,
  mergeSessionSearch,
  resolveRemotePresetName,
  virtualizeModelSelectionValue,
} from './merge-streams.js'
import type { MergerIdentity } from './merge-streams.js'
import {
  CLIENT_METHOD_FIELDS,
  CodedStreamError,
  INCOMPATIBLE_CALL_CODES,
  INTERCEPT_COPY,
  MAX_CLOSED_SESSIONS,
  MAX_FAILURES,
  MAX_INCOMPATIBLE_CALLS,
  OPTIONAL_CLIENT_METHOD_FIELDS,
  REMOTE_READ_METHODS,
  REMOTE_REOPEN_FIRST_MS,
  REMOTE_REOPEN_MAX_MS,
  REMOTE_UPLINK_STREAM_METHODS,
  SESSION_STREAM_HOLD_ENDPOINTS,
  adjustAssistantRevision,
  allClientFields,
  argsOf,
  normalizeUplinkWindow,
  releaseUplink,
  collectVirtuals,
  deepEqualJson,
  deepScanVirtualIds,
  extractContiguousDelta,
  isAsyncIterable,
  isRemoteWrite,
  messageOf,
  pathMatchesCwd,
  prepareSnapshotForYield,
  relayIdentityOf,
  relaySnapshotOf,
  resolveInterceptLang,
  restoreRegisteredFields,
  rewriteFrame,
  rewriteRemoteEventFrame,
  rewriteResult,
  unwrapFollowSeq,
  virtualizeProjectionValues,
} from './intercept/protocol.js'
import type {
  ClosedSessionRecord,
  CurrentSessionRead,
  DispatchEnvelope,
  IncompatibleCallRecord,
  InstallInterceptOptions,
  InterceptDiagnostics,
  InterceptFailureRecord,
  InterceptHandle,
  InterceptLang,
  PoolEventDetail,
  SelfCheckResult,
  SessionField,
  SessionInventorySlot,
  VirtualParts,
} from './intercept/protocol.js'
import {
  createCatalogTracker,
  createForwardInvoker,
  createLocalOnlyGateway,
  createOnlineWaiter,
  interceptBypass,
  runWithoutIntercept,
} from './intercept/local-gateway.js'
import {
  createSessionSummarySync,
  getGatewayWorkspaceEpochState,
  mergedEventsStream,
  mergedEventsStreamMulti,
  mergedGlobalStream,
  mergedGlobalStreamMulti,
  mergedMultiSnapshotStream,
  removedWorkspaceEpochsFor,
} from './intercept/merged-streams.js'
import type { SessionSummarySync } from './intercept/merged-streams.js'
import {
  behaviorSelfCheck,
  probePayloads,
  runSelfCheck,
} from './intercept/self-check.js'
import type { RunSelfCheckOptions, SelfCheckOptions } from './intercept/self-check.js'

export {
  CLIENT_METHOD_FIELDS,
  INCOMPATIBLE_CALL_CODES,
  OPTIONAL_CLIENT_METHOD_FIELDS,
  REMOTE_READ_METHODS,
  REMOTE_UPLINK_STREAM_METHODS,
  SESSION_STREAM_HOLD_ENDPOINTS,
  behaviorSelfCheck,
  createLocalOnlyGateway,
  isRemoteWrite,
  pathMatchesCwd,
  rewriteFrame,
  rewriteRemoteEventFrame,
  rewriteResult,
  runSelfCheck,
  runWithoutIntercept,
  virtualizeProjectionValues,
}
export type {
  ClosedSessionRecord,
  CurrentSessionRead,
  DispatchEnvelope,
  IncompatibleCallRecord,
  InstallInterceptOptions,
  InterceptDiagnostics,
  InterceptFailureRecord,
  InterceptHandle,
  InterceptLang,
  PoolEventDetail,
  RunSelfCheckOptions,
  SelfCheckOptions,
  SelfCheckResult,
  SessionField,
  SessionInventorySlot,
  SessionSummarySync,
}

// Keep reference codec linked for cross-module contract checks.
void encodeSessionReferenceUri

export function installIntercept(options: InstallInterceptOptions): InterceptHandle {
  const { raw, log } = options
  const clock = options.clock ?? defaultClock
  const pool = options.pool
  const relay = options.relay
  const getServerId = options.getServerId
  if (pool === undefined && (relay === undefined || getServerId === undefined)) {
    throw new Error('installIntercept requires either `relay` + `getServerId` (single server) or `pool`')
  }
  const singleRelay = relay as RelayClient
  const singleGetServerId = getServerId as () => string | undefined
  const summarySync = createSessionSummarySync()
  const historyCache: SessionHistoryCache | undefined =
    options.historyCache === false
      ? undefined
      : options.historyCache !== undefined &&
          'putSnapshot' in options.historyCache &&
          typeof options.historyCache.putSnapshot === 'function'
        ? options.historyCache
        : createSessionHistoryCache({
            clock,
            ...(options.historyCache ?? {}),
          })
  const foregroundActiveByServer = new Map<string, number>()
  const foregroundBusyListeners = new Set<(serverId: string, busy: boolean) => void>()
  const enterForeground = (serverId: string): (() => void) => {
    const prev = foregroundActiveByServer.get(serverId) ?? 0
    foregroundActiveByServer.set(serverId, prev + 1)
    if (prev === 0) {
      for (const listener of [...foregroundBusyListeners]) listener(serverId, true)
    }
    let left = false
    return () => {
      if (left) return
      left = true
      const next = (foregroundActiveByServer.get(serverId) ?? 1) - 1
      if (next <= 0) {
        foregroundActiveByServer.delete(serverId)
        for (const listener of [...foregroundBusyListeners]) listener(serverId, false)
      } else {
        foregroundActiveByServer.set(serverId, next)
      }
    }
  }
  const createSessionInventorySlot = options.createSessionInventorySlot
  const poolListeners = new Set<() => void>()
  const epochState = getGatewayWorkspaceEpochState(raw)
  const workspaceEpochs = epochState.server
  const removedWorkspaceEpochsByServer = epochState.perWorkspace
  const transientOfflineServers = new Set<string>()
  const watchPool = (fn: () => void): (() => void) => {
    poolListeners.add(fn)
    return () => {
      poolListeners.delete(fn)
    }
  }
  const getCurrentSession = options.getCurrentSession ?? (() => ({ kind: 'unavailable' }) as const)
  const currentSessionListeners = new Set<() => void>()
  const watchCurrentSession = (fn: () => void): (() => void) => {
    currentSessionListeners.add(fn)
    return () => { currentSessionListeners.delete(fn) }
  }
  const uninstallListeners = new Set<() => void>()
  const watchUninstall = (fn: () => void): (() => void) => {
    uninstallListeners.add(fn)
    return () => { uninstallListeners.delete(fn) }
  }
  const gateway = raw as Record<string | symbol, unknown>
  const shape = checkGatewayShape(raw)
  const counters = { openWireStream: 0, dispatchRpc: 0 }
  const failures: InterceptFailureRecord[] = []
  const incompatible: IncompatibleCallRecord[] = []
  const closedSessions = new Map<string, ClosedSessionRecord['reason']>()
  const closedClearWaiters = new Set<() => void>()
  // P55-2: the /api/file attribution state. `remoteSessionCwds` maps each
  // remote session's VIRTUAL id to its cwd as last seen (snapshot header,
  // session/list rows); `activeRemoteFollows` holds every live remote
  // `session/follow` this process opened (symbol-keyed so concurrent pages
  // each hold their own); `lastFollowedSession` is the follow the wrapper
  // answered MOST RECENTLY, local or remote — together they resolve a
  // path-only image request to its owning session without waiting for the
  // browser's 1s current-session report. All in-memory, session-scale
  // (the cwd map is capped like the closed-session registry). The
  // `session/control` merge is deliberately NOT a source: its frame
  // vocabulary (RT dsh-api-session-controller lib/typert.remote-client.js —
  // `baseline` with value.projections, `projection` with sessionId/seq/
  // changes) carries no session summary and no cwd, so a scan there could
  // never record anything.
  type RemoteSessionCwd = { serverId: string; sessionId: string; cwd: string }
  const remoteSessionCwds = new Map<string, RemoteSessionCwd>()
  const knownVirtualSessionsByServer = new Map<string, Set<string>>()
  const MAX_KNOWN_VIRTUAL_SESSIONS_PER_SERVER = 2000
  const rememberVirtualSessionId = (virtualId: unknown): void => {
    if (typeof virtualId !== 'string') return
    const parts = fromVirtual(virtualId)
    if (parts === undefined) return
    const canonical = toVirtual(parts.serverId, parts.id)
    let bucket = knownVirtualSessionsByServer.get(parts.serverId)
    if (bucket === undefined) {
      bucket = new Set<string>()
      knownVirtualSessionsByServer.set(parts.serverId, bucket)
    }
    bucket.delete(canonical)
    if (bucket.size >= MAX_KNOWN_VIRTUAL_SESSIONS_PER_SERVER) {
      const oldest = bucket.keys().next()
      if (oldest.done !== true) bucket.delete(oldest.value)
    }
    bucket.add(canonical)
  }
  const eventRemovalSinks = new Set<(serverId: string, virtualIds: readonly string[]) => void>()
  const offRememberSummary = summarySync.onForwardedSessionIds((ids) => {
    for (const id of ids) rememberVirtualSessionId(id)
  })
  const activeRemoteFollows = new Map<symbol, { serverId: string; sessionId: string }>()
  let lastFollowedSession: { kind: 'remote'; serverId: string; sessionId: string } | { kind: 'local' } | undefined
  const MAX_REMOTE_SESSION_CWDS = 200
  const recordRemoteSessionCwd = (serverId: string, rawSessionId: unknown, cwd: unknown): void => {
    if (typeof rawSessionId !== 'string' || rawSessionId === '') return
    if (typeof cwd !== 'string' || cwd === '') return
    const key = toVirtual(serverId, rawSessionId)
    remoteSessionCwds.delete(key)
    if (remoteSessionCwds.size >= MAX_REMOTE_SESSION_CWDS) {
      const oldest = remoteSessionCwds.keys().next()
      if (oldest.done !== true) remoteSessionCwds.delete(oldest.value)
    }
    remoteSessionCwds.set(key, { serverId, sessionId: rawSessionId, cwd })
  }
  const noteRemoteSessionListCwds = (remoteResult: unknown, serverId: string): void => {
    if (!isPlainObject(remoteResult) || !Array.isArray(remoteResult.items)) return
    for (const item of remoteResult.items) {
      if (!isPlainObject(item)) continue
      const id = typeof item.sessionId === 'string' && item.sessionId !== ''
        ? item.sessionId
        : typeof item.id === 'string' && item.id !== ''
          ? item.id
          : undefined
      if (id === undefined) continue
      rememberVirtualSessionId(toVirtual(serverId, id))
      recordRemoteSessionCwd(serverId, id, item.cwd)
    }
  }
  const resolveRemoteFileScope = (rawPath: string): { serverId: string; sessionId: string } | undefined => {
    if (typeof rawPath !== 'string' || rawPath === '') return undefined
    let activeRemote: { serverId: string; sessionId: string } | undefined
    const current = getCurrentSession()
    if (current.kind === 'open') {
      const parts = fromVirtual(current.sessionId)
      if (parts !== undefined && lastFollowedSession?.kind !== 'local') {
        activeRemote = { serverId: parts.serverId, sessionId: parts.id }
      }
    }
    if (activeRemote === undefined && lastFollowedSession?.kind === 'remote') {
      activeRemote = { serverId: lastFollowedSession.serverId, sessionId: lastFollowedSession.sessionId }
    }
    if (activeRemote === undefined && activeRemoteFollows.size > 0) {
      const values = [...activeRemoteFollows.values()]
      const last = values[values.length - 1]
      if (last !== undefined) activeRemote = { ...last }
    }
    if (activeRemote !== undefined) {
      const own = remoteSessionCwds.get(toVirtual(activeRemote.serverId, activeRemote.sessionId))
      if (own !== undefined && pathMatchesCwd(rawPath, own.cwd)) {
        return { serverId: own.serverId, sessionId: own.sessionId }
      }
    }
    const followedVirtuals = new Set([...activeRemoteFollows.values()].map((entry) => toVirtual(entry.serverId, entry.sessionId)))
    let latestMatch: RemoteSessionCwd | undefined
    let followedMatch: RemoteSessionCwd | undefined
    for (const entry of remoteSessionCwds.values()) {
      if (!pathMatchesCwd(rawPath, entry.cwd)) continue
      latestMatch = entry
      if (followedVirtuals.has(toVirtual(entry.serverId, entry.sessionId))) followedMatch = entry
    }
    if (followedMatch !== undefined) return { serverId: followedMatch.serverId, sessionId: followedMatch.sessionId }
    if (latestMatch !== undefined) return { serverId: latestMatch.serverId, sessionId: latestMatch.sessionId }
    return activeRemote
  }
  const catalogTracker = createCatalogTracker({
    pool,
    singleRelay,
    recordFailure: (endpoint, code) => recordFailure(endpoint, code),
  })
  const {
    rememberServerCatalog,
    serverCatalogCaches,
    catalogGenerations,
    remoteDefaultOf,
    fetchServerCatalog,
    fetchServerCatalogFor,
  } = catalogTracker
  let offCatalogWatch: (() => void) | undefined
  const catalogWatched = new Map<string, () => void>()
  const entryServerIds = new Map<string, string>()
  const prewarmScheduler: SessionPrewarmScheduler | undefined =
    historyCache !== undefined && options.prewarm !== false
      ? createSessionPrewarmScheduler({
          cache: historyCache,
          getOnlineTargets: () => {
            try {
              if (pool !== undefined) {
                return pool
                  .entries()
                  .filter(
                    (e): e is typeof e & { serverId: string } =>
                      typeof (e.client as { fetchSessionSnapshot?: unknown }).fetchSessionSnapshot === 'function' &&
                      e.serverId !== undefined &&
                      e.client.state === 'online',
                  )
                  .map((e) => ({ serverId: e.serverId, client: e.client }))
              }
              if (
                typeof (singleRelay as { fetchSessionSnapshot?: unknown }).fetchSessionSnapshot !== 'function' ||
                singleRelay.state !== 'online'
              ) {
                return []
              }
              const identity = relayIdentityOf(singleRelay)
              return identity !== undefined ? [{ serverId: identity.serverId, client: singleRelay }] : []
            } catch {
              return []
            }
          },
          isForegroundBusy: (sid) => (foregroundActiveByServer.get(sid) ?? 0) > 0,
          isSessionActivelyFollowed: (sid, sessId) => {
            for (const rec of activeRemoteFollows.values()) {
              if (rec.serverId === sid && rec.sessionId === sessId) return true
            }
            return false
          },
          ...(options.prewarm ?? {}),
        })
      : undefined
  if (prewarmScheduler !== undefined) {
    foregroundBusyListeners.add((sid, busy) => prewarmScheduler.notifyForegroundBusy(sid, busy))
  }
  const purgeRemovedServer = (oldServerId: string): void => {
    const drained = new Set<string>()
    const known = knownVirtualSessionsByServer.get(oldServerId)
    if (known !== undefined) {
      for (const vid of known) drained.add(vid)
      knownVirtualSessionsByServer.delete(oldServerId)
    }
    for (const [vid, rec] of [...remoteSessionCwds]) {
      if (rec.serverId === oldServerId) {
        drained.add(vid)
        remoteSessionCwds.delete(vid)
      }
    }
    let closedCleared = false
    for (const vid of [...closedSessions.keys()]) {
      if (fromVirtual(vid)?.serverId === oldServerId) {
        drained.add(vid)
        closedSessions.delete(vid)
        closedCleared = true
      }
    }
    if (closedCleared) {
      for (const waiter of [...closedClearWaiters]) waiter()
    }
    for (const [token, rec] of [...activeRemoteFollows]) {
      if (rec.serverId === oldServerId) {
        drained.add(toVirtual(rec.serverId, rec.sessionId))
        activeRemoteFollows.delete(token)
      }
    }
    if (lastFollowedSession?.kind === 'remote' && lastFollowedSession.serverId === oldServerId) {
      lastFollowedSession = undefined
    }
    catalogGenerations.set(oldServerId, (catalogGenerations.get(oldServerId) ?? 0) + 1)
    serverCatalogCaches.delete(oldServerId)
    historyCache?.deleteServer(oldServerId)
    prewarmScheduler?.onServerRemoved(oldServerId)
    for (const sink of [...eventRemovalSinks]) sink(oldServerId, [...drained])
  }
  if (pool === undefined) {
    let lastSingleServerId = singleGetServerId()
    try {
      offCatalogWatch = singleRelay.subscribe((state) => {
        const sid = singleRelay.handshakeInfo?.serverId ?? singleGetServerId() ?? lastSingleServerId
        if (state === 'unpaired' || state === 'revoked') {
          catalogTracker.bumpSingleGeneration()
          catalogTracker.clearSingleCache()
          if (sid !== undefined) {
            historyCache?.deleteServer(sid)
            prewarmScheduler?.onServerRemoved(sid)
          }
          if (lastSingleServerId !== undefined && lastSingleServerId !== sid) {
            historyCache?.deleteServer(lastSingleServerId)
            prewarmScheduler?.onServerRemoved(lastSingleServerId)
          }
          lastSingleServerId = undefined
          return
        }
        if (state === 'offline') {
          if (sid !== undefined) {
            historyCache?.markServerOffline(sid)
            prewarmScheduler?.onServerOffline(sid)
          }
          return
        }
        if (state !== 'online') return
        if (sid !== undefined) {
          lastSingleServerId = sid
          historyCache?.markServerOnline(sid)
          prewarmScheduler?.onServerOnline(sid)
        }
        const snap = relaySnapshotOf(singleRelay)
        if (snap !== undefined) fetchServerCatalog(snap.identity, snap.capabilities)
      })
      if (singleRelay.state === 'online') {
        const snap = relaySnapshotOf(singleRelay)
        if (snap !== undefined) {
          lastSingleServerId = snap.identity.serverId
          fetchServerCatalog(snap.identity, snap.capabilities)
        }
      }
    } catch (error) {
      log?.('client catalog watcher unavailable: %s', messageOf(error))
    }
  } else {
    offCatalogWatch = watchPool(() => {
      const seen = new Set<string>()
      const entries = pool.entries()
      for (const entry of entries) {
        seen.add(entry.entryId)
        if (entry.serverId !== undefined) {
          const prevServerId = entryServerIds.get(entry.entryId)
          if (
            prevServerId !== undefined &&
            prevServerId !== entry.serverId &&
            !entries.some((candidate) => candidate.serverId === prevServerId)
          ) {
            purgeRemovedServer(prevServerId)
          }
          entryServerIds.set(entry.entryId, entry.serverId)
        }
        if (catalogWatched.has(entry.entryId)) continue
        const unsubscribe = entry.client.subscribe((state) => {
          const liveEntries = pool.entries()
          const live = liveEntries.find((candidate) => candidate.entryId === entry.entryId)
          const serverId = live?.serverId
          if (serverId === undefined) return
          const prevServerId = entryServerIds.get(entry.entryId)
          if (
            prevServerId !== undefined &&
            prevServerId !== serverId &&
            !liveEntries.some((candidate) => candidate.serverId === prevServerId)
          ) {
            purgeRemovedServer(prevServerId)
          }
          entryServerIds.set(entry.entryId, serverId)
          if (state === 'unpaired' || state === 'revoked') {
            catalogGenerations.set(serverId, (catalogGenerations.get(serverId) ?? 0) + 1)
            serverCatalogCaches.delete(serverId)
            historyCache?.deleteServer(serverId)
            prewarmScheduler?.onServerRemoved(serverId)
            return
          }
          if (state === 'offline') {
            historyCache?.markServerOffline(serverId)
            prewarmScheduler?.onServerOffline(serverId)
            return
          }
          if (state !== 'online') return
          historyCache?.markServerOnline(serverId)
          prewarmScheduler?.onServerOnline(serverId)
          const current = live ?? entry
          if (current.serverId !== undefined) {
            fetchServerCatalogFor({ serverId: current.serverId, displayName: current.displayName, client: current.client })
          }
        })
        catalogWatched.set(entry.entryId, unsubscribe)
        if (entry.client.state === 'online' && entry.serverId !== undefined) {
          historyCache?.markServerOnline(entry.serverId)
          prewarmScheduler?.onServerOnline(entry.serverId)
          fetchServerCatalogFor({ serverId: entry.serverId, displayName: entry.displayName, client: entry.client })
        }
      }
      for (const [entryId, unsubscribe] of [...catalogWatched]) {
        if (!seen.has(entryId)) {
          unsubscribe()
          catalogWatched.delete(entryId)
          const oldServerId = entryServerIds.get(entryId)
          entryServerIds.delete(entryId)
          if (oldServerId !== undefined && !entries.some((candidate) => candidate.serverId === oldServerId)) {
            if (transientOfflineServers.has(oldServerId)) {
              historyCache?.markServerOffline(oldServerId)
              prewarmScheduler?.onServerOffline(oldServerId)
            } else {
              purgeRemovedServer(oldServerId)
            }
          }
        }
      }
    })
    for (const listener of [...poolListeners]) listener()
  }
  prewarmScheduler?.syncTargets()
  const registerClosed = (sessionId: string, reason: ClosedSessionRecord['reason']): void => {
    closedSessions.delete(sessionId)
    if (closedSessions.size >= MAX_CLOSED_SESSIONS) {
      const oldest = closedSessions.keys().next()
      if (oldest.done !== true) closedSessions.delete(oldest.value)
    }
    closedSessions.set(sessionId, reason)
  }
  const clearClosed = (virtuals: VirtualParts[]): void => {
    let cleared = false
    for (const parts of virtuals) {
      if (closedSessions.delete(toVirtual(parts.serverId, parts.id))) cleared = true
    }
    if (cleared) for (const waiter of [...closedClearWaiters]) waiter()
  }
  let installed = true
  let selfCheck: SelfCheckResult | undefined

  /**
   * Reload overlay, for the record (CP4): the theoretical hazard is installing
   * a NEW wrapper while an OLD one is still installed, so each captures the
   * other and the older survives as a live layer. Cordis `fiber.restart()`
   * disposes the old fiber FIRST (its effect calls {@link InterceptHandle.uninstall},
   * restoring the saved property) and only then applies the new row — the
   * overlay ordering never happens today, so there is nothing to absorb at
   * install time. Detection is also not cheaply implementable: a reloaded row
   * loads a FRESH module instance, so a stale wrapper shares no mark with the
   * new one — telling "ours, from a dead generation" apart from another
   * plugin's wrapper would take a process-wide registry, which the comment
   * above argues is not worth it while the ordering cannot occur. The
   * `installed === false → inert passthrough` rule below is the safety net
   * for the ordering that CAN happen: a later plugin wrapping OVER us and
   * keeping a reference past our uninstall.
   *
   * Save the CURRENT value per property (possibly another plugin's wrapper —
   * shape note "own-property"), falling back to the prototype method only
   * when the current value is not callable. Uninstall restores the saved
   * own state verbatim: value if there was one, absence if not.
   */
  const saved: Record<string, { existed: boolean; value: unknown }> = {}
  const chainTarget: Record<string, unknown> = {}
  for (const name of ['openWireStream', 'dispatchRpc']) {
    const existed = Object.prototype.hasOwnProperty.call(gateway, name)
    const value = existed ? gateway[name] : undefined
    saved[name] = { existed, value }
    chainTarget[name] = typeof value === 'function' ? value : Object.getPrototypeOf(raw)?.[name]
  }
  const wrappers: Record<string, unknown> = {}

  const recordFailure = (endpoint: string, code: string): void => {
    if (failures.length >= MAX_FAILURES) failures.shift()
    failures.push({ time: new Date().toISOString(), endpoint, code })
    // T42: validation-shaped refusals additionally land in the incompatible
    // ring — every remote failure funnels through this one function, so the
    // classification cannot drift between the invoke and stream routes.
    if (!INCOMPATIBLE_CALL_CODES.has(code)) return
    if (incompatible.length >= MAX_INCOMPATIBLE_CALLS) incompatible.shift()
    incompatible.push({ time: Date.now(), endpoint, code })
  }

  const failEnvelope = (
    endpoint: string,
    code: string,
    text: string,
  ): { ok: false; error: { code: string; message: string; details: Record<string, unknown> } } => {
    recordFailure(endpoint, code)
    return { ok: false, error: { code, message: text, details: {} } }
  }

  const copy = () => INTERCEPT_COPY[resolveInterceptLang(options.lang)]
  const forwardInvoker = createForwardInvoker({
    raw,
    chainTarget,
    pool,
    singleRelay,
    singleGetServerId,
    transientOfflineServers,
    lang: options.lang,
    historyCache,
    summarySync,
    workspaceEpochs,
    removedWorkspaceEpochsByServer,
    recordFailure,
    failEnvelope,
    clearClosed,
    enterForeground,
    remoteDefaultOf,
    serverDisplayNameOf: (serverId) => serverDisplayNameOf(serverId),
    rememberVirtualSessionId,
  })
  const { validate, forwardEventResult, forwardInvoke } = forwardInvoker
  const throwRecorded: (endpoint: string, code: string, text: string) => never = (endpoint, code, text) =>
    forwardInvoker.throwRecorded(endpoint, code, text)
  const { waitForOnline, waitServeAgain, handleStreamError } = createOnlineWaiter({
    pool,
    clock,
    lang: options.lang,
    historyCache,
    closedClearWaiters,
    watchPool,
    registerClosed,
    recordFailure,
  })

  async function* rewriteUpstream(
    endpoint: string,
    initialClient: RelayClient,
    upstream: AsyncIterable<unknown>,
    serverId: string,
    claimed: VirtualParts[],
    signal: AbortSignal | undefined,
    reopen: (client: RelayClient) => AsyncIterable<unknown>,
    rawAddress?: SessionAddressInput,
  ): AsyncGenerator<unknown> {
    let client = initialClient
    let first = true
    let current = upstream
    let leaveFg: (() => void) | undefined = enterForeground(serverId)
    let reopenDelayMs = REMOTE_REOPEN_FIRST_MS
    const callerAborted = (): boolean => signal?.aborted === true
    try {
      while (true) {
        try {
          for await (const frame of current) {
            if (first) {
              first = false
              reopenDelayMs = REMOTE_REOPEN_FIRST_MS
              leaveFg?.()
              leaveFg = undefined
              clearClosed(claimed)
              if (endpoint === 'session/follow' && historyCache !== undefined && rawAddress !== undefined && isPlainObject(frame) && frame.type === 'snapshot') {
                historyCache.putSnapshot(serverId, rawAddress, frame, 'visited')
              }
            } else if (endpoint === 'session/follow' && historyCache !== undefined && rawAddress !== undefined && isPlainObject(frame) && frame.type === 'event') {
              historyCache.appendRecord(serverId, rawAddress, frame)
            }
            if (endpoint === 'session/follow' && isPlainObject(frame) && frame.type === 'snapshot' && isPlainObject(frame.header)) {
              recordRemoteSessionCwd(serverId, frame.header.id, frame.header.cwd)
            }
            yield rewriteFrame(endpoint, frame, serverId, remoteDefaultOf(serverId))
          }
          return
        } catch (error) {
          leaveFg?.()
          leaveFg = undefined
          if (callerAborted()) return
          const decision = await handleStreamError(endpoint, error, client, serverId, claimed, signal, first, reopenDelayMs)
          if (decision.action === 'hold-return') return
          if (callerAborted()) return
          if (!first) return
          client = decision.client
          reopenDelayMs = decision.nextDelayMs
          leaveFg = enterForeground(serverId)
          current = reopen(client)
        }
      }
    } finally {
      leaveFg?.()
    }
  }

  async function* followSessionSwr(
    initialClient: RelayClient,
    serverId: string,
    claimed: VirtualParts[],
    signal: AbortSignal | undefined,
    clone: unknown,
    rawAddress: SessionAddressInput,
    handoffInitial: ReturnType<SessionHistoryCache['takeHandoff']>,
    cachedInitial: ReturnType<SessionHistoryCache['getSnapshot']>,
  ): AsyncGenerator<unknown> {
    if (historyCache === undefined) return
    const wantsAssistantStream = isPlainObject(clone) && isPlainObject(clone.request) && clone.request.assistantStream === true
    const callerAborted = (): boolean => signal?.aborted === true

    const consumeTail = async function* (
      iter: AsyncIterator<unknown>,
      revOffset: number,
      activeClient: RelayClient,
      onAbortCleanup: () => void,
    ): AsyncGenerator<unknown> {
      try {
        while (true) {
          const step = await iter.next()
          if (step.done) return
          const frame = step.value
          if (isPlainObject(frame) && frame.type === 'event') {
            historyCache.appendRecord(serverId, rawAddress, frame)
          }
          yield rewriteFrame('session/follow', adjustAssistantRevision(frame, revOffset), serverId, remoteDefaultOf(serverId))
        }
      } catch (error) {
        onAbortCleanup()
        if (callerAborted()) return
        const decision = await handleStreamError('session/follow', error, activeClient, serverId, claimed, signal, false, REMOTE_REOPEN_FIRST_MS)
        if (decision.action === 'hold-return') return
        return
      }
    }

    if (handoffInitial !== undefined) {
      const leaveFg = enterForeground(serverId)
      let fgLeft = false
      const releaseFg = (): void => {
        if (!fgLeft) {
          fgLeft = true
          leaveFg()
        }
      }
      const rawSnap = isPlainObject(handoffInitial.snapshot) ? handoffInitial.snapshot : { type: 'snapshot', cursor: 0, records: [] }
      historyCache.putSnapshot(serverId, rawAddress, rawSnap, 'visited')
      const snapToYield = prepareSnapshotForYield(rawSnap, wantsAssistantStream, true)
      clearClosed(claimed)
      if (isPlainObject(snapToYield.header)) {
        recordRemoteSessionCwd(serverId, snapToYield.header.id, snapToYield.header.cwd)
      }
      const abortParked = (): void => {
        if (typeof handoffInitial.abortUpstream === 'function') (handoffInitial.abortUpstream as () => void)()
        else void Promise.resolve(handoffInitial.upstreamIterator?.return?.()).catch(() => {})
      }
      if (callerAborted()) {
        releaseFg()
        abortParked()
        return
      }
      signal?.addEventListener('abort', abortParked, { once: true })
      try {
        yield rewriteFrame('session/follow', snapToYield, serverId, remoteDefaultOf(serverId))
        releaseFg()
        const yieldedRev = isPlainObject(snapToYield.assistantStream) && typeof snapToYield.assistantStream.revision === 'number'
          ? snapToYield.assistantStream.revision
          : 0
        const upstreamRev = typeof handoffInitial.upstreamRevision === 'number' ? handoffInitial.upstreamRevision : yieldedRev
        const revOffset = yieldedRev - upstreamRev
        if (callerAborted()) return
        const iter = handoffInitial.upstreamIterator
        if (iter !== undefined) {
          yield* consumeTail(iter as AsyncIterator<unknown>, revOffset, initialClient, abortParked)
        }
      } finally {
        releaseFg()
        signal?.removeEventListener('abort', abortParked)
        abortParked()
      }
      return
    }

    if (cachedInitial === undefined) return
    const cachedSnapYield = prepareSnapshotForYield(cachedInitial.snapshot, wantsAssistantStream)
    clearClosed(claimed)
    if (isPlainObject(cachedSnapYield.header)) {
      recordRemoteSessionCwd(serverId, cachedSnapYield.header.id, cachedSnapYield.header.cwd)
    }

    let client = initialClient
    let reopenDelayMs = REMOTE_REOPEN_FIRST_MS
    let upstreamAbort = new AbortController()
    let onGen1Abort = (): void => {
      upstreamAbort.abort()
    }
    signal?.addEventListener('abort', onGen1Abort, { once: true })
    let handedOff = false
    let iter: AsyncIterator<unknown> | undefined
    let leaveFg: (() => void) | undefined

    const kickOffBg = (): Promise<IteratorResult<unknown>> => {
      leaveFg = enterForeground(serverId)
      try {
        const upstream = client.openStream(
          'session',
          'follow',
          clone,
          upstreamAbort.signal,
          cachedInitial.stale ? undefined : { knownCursor: cachedInitial.cursor },
        )
        iter = upstream[Symbol.asyncIterator]()
        return iter.next()
      } catch (err) {
        return Promise.reject(err)
      }
    }

    try {
      let pendingFirstStep: Promise<IteratorResult<unknown>> | undefined = callerAborted() ? undefined : kickOffBg()
      pendingFirstStep?.catch(() => {})

      yield rewriteFrame('session/follow', cachedSnapYield, serverId, remoteDefaultOf(serverId))
      if (callerAborted()) return

      while (true) {
        let bgFirstReceived = false
        try {
          const stepPromise = pendingFirstStep ?? kickOffBg()
          pendingFirstStep = undefined
          const firstStep = await stepPromise
          bgFirstReceived = true
          leaveFg?.()
          leaveFg = undefined

          if (firstStep.done || iter === undefined) return
          const activeIter = iter
          const firstFrame = firstStep.value
          if (!isPlainObject(firstFrame) || (firstFrame.type !== 'snapshot' && firstFrame.type !== 'snapshot-sync')) {
            yield rewriteFrame('session/follow', firstFrame, serverId, remoteDefaultOf(serverId))
            yield* consumeTail(activeIter, 0, client, () => upstreamAbort.abort())
            return
          }

          const upstreamAsstRev =
            isPlainObject(firstFrame.assistantStream) && typeof firstFrame.assistantStream.revision === 'number'
              ? firstFrame.assistantStream.revision
              : 0
          const hasActiveAttempt =
            isPlainObject(firstFrame.assistantStream) && firstFrame.assistantStream.activeAttempt !== undefined
          const projectionsSame = deepEqualJson(cachedInitial.snapshot.projections, firstFrame.projections)
          const revOffset = 0 - upstreamAsstRev

          const isUnchangedSync =
            firstFrame.type === 'snapshot-sync' &&
            firstFrame.mode === 'unchanged' &&
            firstFrame.cursor === cachedInitial.cursor
          const isUnchangedFull =
            firstFrame.type === 'snapshot' &&
            firstFrame.cursor === cachedInitial.cursor
          if (!cachedInitial.stale && !hasActiveAttempt && projectionsSame && (isUnchangedSync || isUnchangedFull)) {
            yield* consumeTail(activeIter, revOffset, client, () => upstreamAbort.abort())
            return
          }

          const remoteCursor = typeof firstFrame.cursor === 'number' ? firstFrame.cursor : undefined
          if (
            !cachedInitial.stale &&
            !hasActiveAttempt &&
            projectionsSame &&
            remoteCursor !== undefined &&
            remoteCursor > cachedInitial.cursor
          ) {
            let deltaRecords: unknown[] | undefined
            if (
              firstFrame.type === 'snapshot-sync' &&
              firstFrame.mode === 'delta' &&
              firstFrame.baseCursor === cachedInitial.cursor &&
              Array.isArray(firstFrame.records)
            ) {
              deltaRecords = extractContiguousDelta(firstFrame.records, cachedInitial.cursor, remoteCursor)
            } else if (firstFrame.type === 'snapshot' && Array.isArray(firstFrame.records)) {
              deltaRecords = extractContiguousDelta(firstFrame.records, cachedInitial.cursor, remoteCursor)
            }
            if (deltaRecords !== undefined) {
              const merged = historyCache.applyDelta(serverId, rawAddress, {
                baseCursor: cachedInitial.cursor,
                cursor: remoteCursor,
                records: deltaRecords,
                hasMore: Boolean(firstFrame.hasMore),
                projections: firstFrame.projections,
                assistantStream: firstFrame.assistantStream,
              })
              if (merged !== undefined) {
                for (const ev of deltaRecords) {
                  yield rewriteFrame('session/follow', ev, serverId, remoteDefaultOf(serverId))
                }
                yield* consumeTail(activeIter, revOffset, client, () => upstreamAbort.abort())
                return
              }
            }
          }

          let freshSnapshot: Record<string, unknown> | undefined
          let freshFromDelta = false
          if (firstFrame.type === 'snapshot') {
            freshSnapshot = firstFrame
          } else if (firstFrame.type === 'snapshot-sync' && firstFrame.mode === 'unchanged') {
            const firstCachedSeq =
              cachedInitial.snapshot.records.length > 0 ? unwrapFollowSeq(cachedInitial.snapshot.records[0]) : undefined
            const hasMore = firstCachedSeq === 0 ? false : Boolean(firstFrame.hasMore || cachedInitial.snapshot.hasMore)
            freshSnapshot = {
              ...cachedInitial.snapshot,
              ...(firstFrame.header !== undefined ? { header: firstFrame.header } : {}),
              hasMore,
              ...(firstFrame.projections !== undefined ? { projections: firstFrame.projections } : {}),
              ...(firstFrame.assistantStream !== undefined ? { assistantStream: firstFrame.assistantStream } : {}),
            }
          } else if (firstFrame.type === 'snapshot-sync' && firstFrame.mode === 'delta' && Array.isArray(firstFrame.records)) {
            const merged = historyCache.applyDelta(serverId, rawAddress, {
              baseCursor: typeof firstFrame.baseCursor === 'number' ? firstFrame.baseCursor : cachedInitial.cursor,
              cursor: typeof firstFrame.cursor === 'number' ? firstFrame.cursor : cachedInitial.cursor,
              records: firstFrame.records,
              hasMore: Boolean(firstFrame.hasMore),
              projections: firstFrame.projections,
              assistantStream: firstFrame.assistantStream,
            })
            if (merged !== undefined) {
              freshFromDelta = true
              freshSnapshot = {
                ...merged,
                ...(firstFrame.header !== undefined ? { header: firstFrame.header } : {}),
                ...(firstFrame.assistantStream !== undefined ? { assistantStream: firstFrame.assistantStream } : {}),
              }
            }
          }

          if (freshSnapshot === undefined) {
            return
          }
          if (!freshFromDelta) {
            historyCache.putSnapshot(serverId, rawAddress, freshSnapshot, 'visited')
          }

          signal?.removeEventListener('abort', onGen1Abort)
          handedOff = true
          const abortParked = (): void => upstreamAbort.abort()
          historyCache.parkHandoff(serverId, rawAddress, {
            snapshot: freshSnapshot,
            upstreamIterator: iter,
            upstreamRevision: upstreamAsstRev,
            abortUpstream: abortParked,
            cleanup: abortParked,
          })
          return
        } catch (error) {
          leaveFg?.()
          leaveFg = undefined
          if (callerAborted()) return
          const decision = await handleStreamError('session/follow', error, client, serverId, claimed, signal, false, reopenDelayMs)
          if (decision.action === 'hold-return') return
          if (callerAborted()) return
          if (bgFirstReceived) return
          client = decision.client
          reopenDelayMs = decision.nextDelayMs
          signal?.removeEventListener('abort', onGen1Abort)
          upstreamAbort = new AbortController()
          onGen1Abort = (): void => upstreamAbort.abort()
          signal?.addEventListener('abort', onGen1Abort, { once: true })
          iter = undefined
        }
      }
    } finally {
      leaveFg?.()
      signal?.removeEventListener('abort', onGen1Abort)
      if (!handedOff) {
        upstreamAbort.abort()
        void Promise.resolve(iter?.return?.()).catch(() => {})
      }
    }
  }

  async function mergedSessionListCall(
    endpoint: string,
    payload: unknown,
    args: unknown,
    signal: AbortSignal | undefined,
    peer: unknown,
  ): Promise<unknown> {
    const localEnvelope = (await (chainTarget.dispatchRpc as (this: unknown, ...callArgs: unknown[]) => unknown).call(
      raw,
      endpoint,
      payload,
      signal,
      peer,
    )) as unknown
    if (!isPlainObject(localEnvelope) || localEnvelope.ok !== true) return localEnvelope
    const request = isPlainObject(args) ? args._request : undefined
    if (isPlainObject(request) && request.cursor !== undefined) return localEnvelope
    if (pool !== undefined) {
      const online = pool.entries().filter((entry) => entry.serverId !== undefined && entry.client.state === 'online')
      if (online.length === 0) return localEnvelope
      const settled = await Promise.all(
        online.map((entry) =>
          entry.client.invoke('session', 'list', isPlainObject(args) ? args : {}, signal).then(
            (value) => ({ ok: true as const, value, serverId: entry.serverId as string }),
            (error: unknown) => ({ ok: false as const, error, serverId: entry.serverId as string }),
          ),
        ),
      )
      let value = localEnvelope.value
      for (const result of settled) {
        if (!result.ok) {
          recordFailure(endpoint, result.error instanceof RelayError ? result.error.code : 'internal')
          continue
        }
        noteRemoteSessionListCwds(result.value, result.serverId)
        prewarmScheduler?.noteSessionList(result.serverId, result.value)
        value = mergeSessionList(value, result.value, result.serverId, remoteDefaultOf(result.serverId))
      }
      return { ok: true, value }
    }
    const identity = relayIdentityOf(singleRelay)
    if (identity === undefined || singleRelay.state !== 'online') return localEnvelope
    try {
      const remote = await singleRelay.invoke('session', 'list', isPlainObject(args) ? args : {}, signal)
      noteRemoteSessionListCwds(remote, identity.serverId)
      prewarmScheduler?.noteSessionList(identity.serverId, remote)
      return { ok: true, value: mergeSessionList(localEnvelope.value, remote, identity.serverId, remoteDefaultOf(identity.serverId)) }
    } catch (error) {
      recordFailure(endpoint, error instanceof RelayError ? error.code : 'internal')
      return localEnvelope
    }
  }

  async function mergedModelCatalogCall(
    endpoint: string,
    payload: unknown,
    signal: AbortSignal | undefined,
    peer: unknown,
  ): Promise<unknown> {
    const localEnvelope = (await (chainTarget.dispatchRpc as (this: unknown, ...callArgs: unknown[]) => unknown).call(
      raw,
      endpoint,
      payload,
      signal,
      peer,
    )) as unknown
    if (!isPlainObject(localEnvelope) || localEnvelope.ok !== true) return localEnvelope
    if (pool !== undefined) {
      const entries = pool.entries().filter((entry) => entry.serverId !== undefined)
      if (entries.length === 0) return localEnvelope
      const online = entries.filter((entry) => entry.client.state === 'online')
      const settled =
        online.length === 0
          ? []
          : await Promise.all(
              online.map((entry) =>
                Promise.resolve()
                  .then(() =>
                    invokeCatalogCompat(
                      (ns, m, a, s) => entry.client.invoke(ns, m, a, s),
                      {},
                      signal,
                      entry.client.handshakeInfo?.capabilities,
                    ),
                  )
                  .then(
                    ({ value }) => ({ ok: true as const, value, serverId: entry.serverId as string }),
                    (error: unknown) => ({ ok: false as const, error, serverId: entry.serverId as string }),
                  ),
              ),
            )
      const resultsByServer = new Map(settled.map((result) => [result.serverId, result]))
      let acc = localEnvelope.value
      for (const entry of entries) {
        const serverId = entry.serverId as string
        const identity: MergerIdentity = { serverId, serverName: entry.displayName }
        const result = resultsByServer.get(serverId)
        if (result === undefined) {
          const cached = serverCatalogCaches.get(serverId)
          if (cached !== undefined) acc = mergeModelCatalogs(acc, cached.value, cached.identity)
          continue
        }
        if (!result.ok) {
          recordFailure(endpoint, result.error instanceof RelayError ? result.error.code : 'internal')
          const cached = serverCatalogCaches.get(serverId)
          if (cached !== undefined) acc = mergeModelCatalogs(acc, cached.value, cached.identity)
          continue
        }
        serverCatalogCaches.set(serverId, { identity, value: result.value })
        acc = mergeModelCatalogs(acc, result.value, identity)
      }
      for (const serverId of [...serverCatalogCaches.keys()]) {
        if (!entries.some((entry) => entry.serverId === serverId)) serverCatalogCaches.delete(serverId)
      }
      return { ok: true, value: acc }
    }
    const snap = relaySnapshotOf(singleRelay)
    const identity = snap?.identity
    if (identity !== undefined && singleRelay.state === 'online') {
      try {
        const generation = catalogTracker.getSingleGeneration()
        const { value: remote } = await invokeCatalogCompat((ns, m, a, s) => singleRelay.invoke(ns, m, a, s), {}, signal, snap?.capabilities)
        rememberServerCatalog(identity, remote, generation)
        return { ok: true, value: mergeModelCatalogs(localEnvelope.value, remote, identity) }
      } catch (error) {
        recordFailure(endpoint, error instanceof RelayError ? error.code : 'internal')
        return localEnvelope
      }
    }
    if (singleRelay.state === 'unpaired' || singleRelay.state === 'revoked') {
      catalogTracker.clearSingleCache()
      return localEnvelope
    }
    const cached = catalogTracker.getSingleCache()
    if (cached !== undefined && (identity === undefined || identity.serverId === cached.identity.serverId)) {
      return { ok: true, value: mergeModelCatalogs(localEnvelope.value, cached.value, cached.identity) }
    }
    return localEnvelope
  }

  /**
   * The T52 `session/selectModel` split. The merged catalog puts the
   * SERVER's groups in every dropdown as `zr~<serverId>~<group>` entries, so
   * the provider a selection carries must be routed by CONTEXT, and the
   * provider field is NOT a registered session field — this route reads it
   * explicitly, before the generic virtual-id scan (which would see only the
   * sessionId and let a virtual provider slip into the local gateway, where
   * DSH would answer a bare "provider not found"):
   *
   * - remote session (virtual sessionId) + provider of the SAME server → the
   *   provider is restored to the original group id and the call travels the
   *   normal forward path;
   * - remote session + a LOCAL (non-virtual) provider → refused: the local
   *   group does not exist on the server. The message names the server so
   *   the user knows which group heading to pick from;
   * - local session + a virtual provider → refused the mirror way: the
   *   server's models cannot run in a local session;
   * - anything crossing servers (or naming a session of another server) →
   *   undefined, so the generic path's `validate` answers the accurate
   *   `remote-mismatch` instead of this route guessing.
   *
   * KNOWN BOUNDARY: a call with NO attributable pair — no `request.sessionId`
   * at all (or a local one) paired with a virtual provider is refused, but a
   * request whose sessionId is missing entirely (the schema demands both,
   * RT lib/typert.remote-client.js:709-714 — a malformed call) falls through
   * to the LOCAL gateway with the virtual provider untouched, and the host's
   * own "provider not found"-class error answers it. This route judges only
   * pairs it can attribute; inventing refusals for unattributable shapes
   * would mean duplicating the host's argument validation.
   *
   * Verified against RT dsh-api-session-controller
   * lib/typert.remote-client.js:709-714 — `{sessionId, provider, model,
   * reasoningEffort?}`; no OTHER registered method carries a provider/model
   * pair (`session/create` is `{workspaceId?, cwd?, sessionId?,
   * agentPreset?}` at :162-167, `agentPresets/select` names a preset by id),
   * so this is the one call that needs the translation.
   */
  function serverDisplayNameOf(serverId: string): string | undefined {
    if (pool !== undefined) return pool.getByServerId(serverId)?.displayName
    if (singleGetServerId() !== serverId) return undefined
    return relayIdentityOf(singleRelay)?.serverName
  }

  function checkInsertSessionBeforeOrigin(args: unknown): { code: string; message: string } | undefined {
    if (!isPlainObject(args) || !isPlainObject(args.request)) return undefined
    const candidates: string[] = []
    for (const rawField of [args.request.workspaceId, args.request.sessionId, args.request.beforeSessionId]) {
      if (typeof rawField === 'string' && rawField !== '') candidates.push(rawField)
    }
    if (candidates.length === 0) return undefined
    const anyVirtual = candidates.some((id) => isVirtual(id))
    const anyLocal = candidates.some((id) => !isVirtual(id))
    if (anyVirtual && anyLocal) {
      return { code: 'remote-mismatch', message: copy().mismatch }
    }
    return undefined
  }

  function routeSelectAgentPreset(
    endpoint: 'agentPresets/select' | 'session/create',
    args: unknown,
  ): { args: unknown } | { code: string; message: string } | undefined {
    if (!isPlainObject(args)) return undefined
    const c = copy()
    if (endpoint === 'agentPresets/select') {
      const agentId = args.agentId
      const agentPreset = args.agentPreset
      if (typeof agentId !== 'string' || typeof agentPreset !== 'string') return undefined
      const targetParts = fromVirtual(agentId)
      const presetParts = fromVirtual(agentPreset)
      if (targetParts === undefined && presetParts === undefined) return undefined
      if (targetParts === undefined) {
        return { code: 'remote-unsupported', message: c.presetRemoteOnLocal }
      }
      const displayName = serverDisplayNameOf(targetParts.serverId)
      if (displayName === undefined) return undefined
      if (presetParts === undefined) {
        return { code: 'remote-unsupported', message: c.presetPickServer(displayName) }
      }
      if (presetParts.serverId !== targetParts.serverId) {
        return { code: 'remote-mismatch', message: c.presetMismatch }
      }
      return { args: { ...args, agentPreset: presetParts.id } }
    }
    const request = args.request
    if (!isPlainObject(request) || typeof request.agentPreset !== 'string' || request.agentPreset === '') {
      return undefined
    }
    const targetParts = typeof request.workspaceId === 'string' ? fromVirtual(request.workspaceId) : undefined
    const presetParts = fromVirtual(request.agentPreset)
    if (targetParts === undefined && presetParts === undefined) return undefined
    if (targetParts === undefined) {
      return { code: 'remote-unsupported', message: c.presetRemoteOnLocal }
    }
    const displayName = serverDisplayNameOf(targetParts.serverId)
    if (displayName === undefined) return undefined
    if (presetParts === undefined) {
      return { code: 'remote-unsupported', message: c.presetPickServer(displayName) }
    }
    if (presetParts.serverId !== targetParts.serverId) {
      return { code: 'remote-mismatch', message: c.presetMismatch }
    }
    return { args: { ...args, request: { ...request, agentPreset: presetParts.id } } }
  }

  async function mergedSessionSearchCall(
    endpoint: string,
    payload: unknown,
    args: unknown,
    signal: AbortSignal | undefined,
    peer: unknown,
  ): Promise<unknown> {
    const localEnvelope = (await (chainTarget.dispatchRpc as (this: unknown, ...callArgs: unknown[]) => unknown).call(
      raw,
      endpoint,
      payload,
      signal,
      peer,
    )) as unknown
    if (!isPlainObject(localEnvelope) || localEnvelope.ok !== true) return localEnvelope
    if (pool !== undefined) {
      const online = pool.entries().filter((entry) => entry.serverId !== undefined && entry.client.state === 'online')
      if (online.length === 0) return localEnvelope
      const settled = await Promise.all(
        online.map((entry) =>
          entry.client.invoke('session', 'search', isPlainObject(args) ? args : {}, signal).then(
            (value) => ({ ok: true as const, value, serverId: entry.serverId as string }),
            (error: unknown) => ({ ok: false as const, error, serverId: entry.serverId as string }),
          ),
        ),
      )
      let acc = localEnvelope.value
      for (const result of settled) {
        if (!result.ok) {
          recordFailure(endpoint, result.error instanceof RelayError ? result.error.code : 'internal')
          continue
        }
        acc = mergeSessionSearch(acc, result.value, result.serverId)
      }
      return { ok: true, value: acc }
    }
    const identity = relayIdentityOf(singleRelay)
    if (identity === undefined || singleRelay.state !== 'online') return localEnvelope
    try {
      const remote = await singleRelay.invoke('session', 'search', isPlainObject(args) ? args : {}, signal)
      return { ok: true, value: mergeSessionSearch(localEnvelope.value, remote, identity.serverId) }
    } catch (error) {
      recordFailure(endpoint, error instanceof RelayError ? error.code : 'internal')
      return localEnvelope
    }
  }

  async function mergedAgentPresetsListCall(
    endpoint: string,
    payload: unknown,
    signal: AbortSignal | undefined,
    peer: unknown,
  ): Promise<unknown> {
    const localEnvelope = (await (chainTarget.dispatchRpc as (this: unknown, ...callArgs: unknown[]) => unknown).call(
      raw,
      endpoint,
      payload,
      signal,
      peer,
    )) as unknown
    if (!isPlainObject(localEnvelope) || localEnvelope.ok !== true) return localEnvelope
    const lang = resolveInterceptLang(options.lang)
    if (pool !== undefined) {
      const online = pool.entries().filter((entry) => entry.serverId !== undefined && entry.client.state === 'online')
      if (online.length === 0) return localEnvelope
      const settled = await Promise.all(
        online.map((entry) =>
          entry.client.invoke('agentPresets', 'list', {}, signal).then(
            (value) => ({
              ok: true as const,
              value,
              identity: { serverId: entry.serverId as string, serverName: entry.displayName },
            }),
            (error: unknown) => ({ ok: false as const, error }),
          ),
        ),
      )
      let acc = localEnvelope.value
      for (const result of settled) {
        if (!result.ok) {
          recordFailure(endpoint, result.error instanceof RelayError ? result.error.code : 'internal')
          continue
        }
        acc = mergeAgentPresetRosters(acc, result.value, result.identity, lang)
      }
      return { ok: true, value: acc }
    }
    const identity = relayIdentityOf(singleRelay)
    if (identity === undefined || singleRelay.state !== 'online') return localEnvelope
    try {
      const remote = await singleRelay.invoke('agentPresets', 'list', {}, signal)
      return { ok: true, value: mergeAgentPresetRosters(localEnvelope.value, remote, identity, lang) }
    } catch (error) {
      recordFailure(endpoint, error instanceof RelayError ? error.code : 'internal')
      return localEnvelope
    }
  }

  async function forwardAgentPresetRead(
    args: unknown,
    signal: AbortSignal | undefined,
    payload: unknown,
    peer: unknown,
  ): Promise<unknown> {
    const rawPreset = isPlainObject(args) ? args.agentPreset : undefined
    const parts = typeof rawPreset === 'string' ? fromVirtual(rawPreset) : undefined
    if (parts === undefined) {
      return (chainTarget.dispatchRpc as (...callArgs: unknown[]) => unknown).call(raw, 'agentPresets/read', payload, signal, peer)
    }
    const verdict = validate('agentPresets/read', [parts])
    if (!verdict.ok) return failEnvelope('agentPresets/read', verdict.code, verdict.message)
    try {
      const remoteArgs = { ...(args as Record<string, unknown>), agentPreset: parts.id }
      const value = await verdict.client.invoke('agentPresets', 'read', remoteArgs, signal)
      if (!isPlainObject(value)) return { ok: true, value }
      const rawId = typeof value.agentPreset === 'string' && value.agentPreset !== '' ? value.agentPreset : parts.id
      const displayName = serverDisplayNameOf(verdict.serverId) ?? verdict.serverId
      const lang = resolveInterceptLang(options.lang)
      return {
        ok: true,
        value: {
          ...value,
          agentPreset: toVirtual(verdict.serverId, rawId),
          name: resolveRemotePresetName(rawId, value.name, displayName, lang),
        },
      }
    } catch (error) {
      const code = error instanceof RelayError ? error.code : 'internal'
      recordFailure('agentPresets/read', code)
      const message = code === 'not-shared' ? copy().closed : messageOf(error)
      return { ok: false, error: { code, message, details: error instanceof RelayError && isPlainObject(error.details) ? error.details : {} } }
    }
  }

  async function forwardEnvironmentListDirectories(
    namespace: 'environmentOption' | 'execHostOption',
    args: unknown,
    signal: AbortSignal | undefined,
    payload: unknown,
    peer: unknown,
  ): Promise<unknown> {
    const endpoint = `${namespace}/listDirectories`
    const rawHandle = isPlainObject(args) ? args.handle : undefined
    const parts = typeof rawHandle === 'string' ? fromVirtual(rawHandle) : undefined
    if (parts === undefined) {
      return (chainTarget.dispatchRpc as (...callArgs: unknown[]) => unknown).call(
        raw,
        endpoint,
        payload,
        signal,
        peer,
      )
    }
    const verdict = validate(endpoint, [parts])
    if (!verdict.ok) return failEnvelope(endpoint, verdict.code, verdict.message)
    try {
      const remoteArgs = { ...(args as Record<string, unknown>), handle: parts.id }
      const value = await verdict.client.invoke(namespace, 'listDirectories', remoteArgs, signal)
      return { ok: true, value }
    } catch (error) {
      const code = error instanceof RelayError ? error.code : 'internal'
      recordFailure(endpoint, code)
      const message = code === 'not-shared' ? copy().closed : messageOf(error)
      const rawDetails = error instanceof RelayError && isPlainObject(error.details) ? error.details : {}
      const hasHandle = typeof rawDetails.handle === 'string' && rawDetails.handle !== ''
      const hasHost = typeof rawDetails.host === 'string' && rawDetails.host !== ''
      const details =
        hasHandle || hasHost
          ? {
              ...rawDetails,
              ...(hasHandle ? { handle: toVirtual(verdict.serverId, rawDetails.handle as string) } : {}),
              ...(hasHost ? { host: toVirtual(verdict.serverId, rawDetails.host as string) } : {}),
            }
          : rawDetails
      return { ok: false, error: { code, message, details } }
    }
  }

  function routeEnvironmentSetSelection(args: unknown): { args: unknown } | { code: string; message: string } | undefined {
    if (!isPlainObject(args)) return undefined
    const sessionParts = typeof args.sessionId === 'string' ? fromVirtual(args.sessionId) : undefined
    const handleParts = typeof args.handle === 'string' ? fromVirtual(args.handle) : undefined
    if (sessionParts === undefined && handleParts === undefined) return undefined
    const c = copy()
    if (sessionParts === undefined || handleParts === undefined) {
      return { code: 'remote-unsupported', message: c.unsupported }
    }
    if (handleParts.serverId !== sessionParts.serverId) {
      return { code: 'remote-mismatch', message: c.mismatch }
    }
    return { args: { ...args, handle: handleParts.id } }
  }

  function routeSelectModel(
    args: unknown,
    idField: 'sessionId' | 'childSessionId' = 'sessionId',
  ): { args: unknown } | { code: string; message: string } | undefined {
    if (!isPlainObject(args)) return undefined
    const request = args.request
    if (!isPlainObject(request)) return undefined
    const sessionId = request[idField]
    const provider = request.provider
    if (typeof sessionId !== 'string' || typeof provider !== 'string') return undefined
    const sessionParts = fromVirtual(sessionId)
    const providerParts = fromVirtual(provider)
    if (sessionParts === undefined && providerParts === undefined) return undefined
    const c = copy()
    if (sessionParts === undefined) {
      return { code: 'remote-unsupported', message: c.modelGroupRemote }
    }
    const displayName = ((): string | undefined => {
      if (pool !== undefined) return pool.getByServerId(sessionParts.serverId)?.displayName
      if (singleGetServerId() !== sessionParts.serverId) return undefined
      return relayIdentityOf(singleRelay)?.serverName
    })()
    if (displayName === undefined) return undefined
    if (providerParts === undefined) {
      return { code: 'remote-unsupported', message: c.modelGroupPickServer(displayName) }
    }
    if (providerParts.serverId !== sessionParts.serverId) {
      return { code: 'remote-mismatch', message: c.modelGroupMismatch }
    }
    return { args: { ...args, request: { ...request, provider: providerParts.id } } }
  }

  const unsupportedEndpoints = new WeakMap<
    RelayClient,
    { dshVersion: string | undefined; fingerprints: unknown; endpoints: Set<string> }
  >()
  const clearUnsupported = (client: RelayClient): void => {
    unsupportedEndpoints.delete(client)
  }
  const isEndpointUnsupported = (client: RelayClient, endpoint: string): boolean => {
    if (client.state !== 'online') {
      unsupportedEndpoints.delete(client)
      return false
    }
    const entry = unsupportedEndpoints.get(client)
    if (entry === undefined) return false
    const info = client.handshakeInfo
    if (info?.dshVersion !== entry.dshVersion || info?.fingerprints !== entry.fingerprints) {
      unsupportedEndpoints.delete(client)
      return false
    }
    return entry.endpoints.has(endpoint)
  }
  const markEndpointUnsupported = (client: RelayClient, endpoint: string): void => {
    const info = client.handshakeInfo
    let entry = unsupportedEndpoints.get(client)
    if (
      entry === undefined ||
      info?.dshVersion !== entry.dshVersion ||
      info?.fingerprints !== entry.fingerprints
    ) {
      entry = { dshVersion: info?.dshVersion, fingerprints: info?.fingerprints, endpoints: new Set() }
      unsupportedEndpoints.set(client, entry)
    }
    entry.endpoints.add(endpoint)
  }

  const isNonOwnerPeer = (peer: unknown): boolean => {
    if (!isPlainObject(peer)) return false
    const principal = peer.principal
    if (!isPlainObject(principal)) return false
    return principal.kind !== 'owner'
  }

  const wrappedDispatch = function wrappedDispatch(
    this: unknown,
    endpoint: string,
    payload: unknown,
    signal: AbortSignal | undefined,
    peer: unknown,
  ): unknown {
    if (!installed || interceptBypass.getStore() === true || isNonOwnerPeer(peer)) {
      return (chainTarget.dispatchRpc as (...callArgs: unknown[]) => unknown).call(raw, endpoint, payload, signal, peer)
    }
    counters.dispatchRpc += 1
    if (endpoint === '$events/result') return forwardEventResult(payload, signal, peer)
    let args = argsOf(payload)
    if (endpoint === 'session/selectModel' || endpoint === 'subagents/selectModelByUser') {
      const idField = endpoint === 'subagents/selectModelByUser' ? 'childSessionId' : 'sessionId'
      const routed = routeSelectModel(args, idField)
      if (routed !== undefined) {
        if ('code' in routed) return failEnvelope(endpoint, routed.code, routed.message)
        args = routed.args
      }
    }
    if (endpoint === 'agentPresets/select' || endpoint === 'session/create') {
      const routed = routeSelectAgentPreset(endpoint, args)
      if (routed !== undefined) {
        if ('code' in routed) return failEnvelope(endpoint, routed.code, routed.message)
        args = routed.args
      }
    }
    if (endpoint === 'workspace/insertSessionBefore') {
      const bad = checkInsertSessionBeforeOrigin(args)
      if (bad !== undefined) return failEnvelope(endpoint, bad.code, bad.message)
    }
    if (endpoint === 'settings/update') {
      const found: VirtualParts[] = []
      deepScanVirtualIds(args, 10, found)
      if (found.length > 0) return failEnvelope('settings/update', 'remote-unsupported', copy().presetRemoteDefault)
    }
    if (endpoint === 'agentPresets/read') {
      return forwardAgentPresetRead(args, signal, payload, peer)
    }
    if (endpoint === 'environmentOption/listDirectories' || endpoint === 'execHostOption/listDirectories') {
      const namespace = endpoint === 'execHostOption/listDirectories' ? 'execHostOption' : 'environmentOption'
      return forwardEnvironmentListDirectories(namespace, args, signal, payload, peer)
    }
    if (endpoint === 'environmentOption/setSelection' || endpoint === 'execHostOption/setSelection') {
      const routed = routeEnvironmentSetSelection(args)
      if (routed !== undefined) {
        if ('code' in routed) return failEnvelope(endpoint, routed.code, routed.message)
        args = routed.args
      }
    }
    const fields = allClientFields(endpoint)
    const virtuals = collectVirtuals(fields, args)
    if (virtuals.length === 0) {
      if (endpoint === 'session/list') {
        return mergedSessionListCall(endpoint, payload, args, signal, peer)
      }
      if (endpoint === 'session/modelCatalog' || endpoint === 'models/catalog') {
        return mergedModelCatalogCall(endpoint, payload, signal, peer)
      }
      if (endpoint === 'session/search') {
        return mergedSessionSearchCall(endpoint, payload, args, signal, peer)
      }
      if (endpoint === 'agentPresets/list') {
        return mergedAgentPresetsListCall(endpoint, payload, signal, peer)
      }
      return (chainTarget.dispatchRpc as (...callArgs: unknown[]) => unknown).call(raw, endpoint, payload, signal, peer)
    }
    return forwardInvoke(endpoint, args, virtuals, signal)
  }

  const wrappedOpen = function wrappedOpenWireStream(
    this: unknown,
    endpoint: string,
    payload: unknown,
    uplink: unknown,
    peer: unknown,
    signal: AbortSignal | undefined,
    control: unknown,
    uplinkWindow?: unknown,
  ): unknown {
    if (!installed || interceptBypass.getStore() === true || isNonOwnerPeer(peer)) {
      return (chainTarget.openWireStream as (...callArgs: unknown[]) => unknown).call(
        raw,
        endpoint,
        payload,
        uplink,
        peer,
        signal,
        control,
        uplinkWindow,
      )
    }
    counters.openWireStream += 1
    const probe = isPlainObject(payload) ? probePayloads.get(payload) : undefined
    if (probe !== undefined) probe.entered = true
    if (endpoint === '$events') {
      const open = chainTarget.openWireStream as (this: unknown, ...callArgs: unknown[]) => unknown
      return (async (): Promise<unknown> => {
        const local = await open.call(raw, endpoint, payload, uplink, peer, signal, control, uplinkWindow)
        if (!isAsyncIterable(local)) return local
        if (pool !== undefined) {
          return mergedEventsStreamMulti({
            local,
            pool,
            signal,
            recordFailure,
            log,
            clock,
            summarySync,
            getRemoteDefault: remoteDefaultOf,
            watchPool,
            isServerTransientOffline: (sid) => transientOfflineServers.has(sid),
            onServerSessionsRemoved: (fn) => {
              eventRemovalSinks.add(fn)
              return () => {
                eventRemovalSinks.delete(fn)
              }
            },
            rememberSession: rememberVirtualSessionId,
            onSessionStatus: (sid, sessId, running) => prewarmScheduler?.noteSessionStatus(sid, sessId, running),
          })
        }
        return mergedEventsStream({
          local,
          relay: singleRelay,
          signal,
          recordFailure,
          log,
          clock,
          summarySync,
          getRemoteDefault: remoteDefaultOf,
          onSessionStatus: (sid, sessId, running) => prewarmScheduler?.noteSessionStatus(sid, sessId, running),
        })
      })()
    }
    const args = argsOf(payload)
    const fields = allClientFields(endpoint)
    const virtuals = collectVirtuals(fields, args)
    if (virtuals.length === 0) {
      if (endpoint === 'session/follow') {
        const address = isPlainObject(args) && isPlainObject(args.request) ? args.request.address : undefined
        if (
          isPlainObject(address) &&
          address.kind === 'session' &&
          typeof address.sessionId === 'string' &&
          address.sessionId !== '' &&
          !isVirtual(address.sessionId)
        ) {
          lastFollowedSession = { kind: 'local' }
        }
      }
      if (endpoint === 'forgePanel/changeRequestStates' || endpoint === 'sessionStatus/follow') {
        if (probe !== undefined) {
          return (chainTarget.openWireStream as (...callArgs: unknown[]) => unknown).call(
            raw,
            endpoint,
            payload,
            uplink,
            peer,
            signal,
            control,
            uplinkWindow,
          )
        }
        const open = chainTarget.openWireStream as (this: unknown, ...callArgs: unknown[]) => unknown
        const isSessionStatus = endpoint === 'sessionStatus/follow'
        return (async (): Promise<unknown> => {
          const local = await open.call(raw, endpoint, payload, uplink, peer, signal, control, uplinkWindow)
          if (!isAsyncIterable(local)) return local
          return mergedMultiSnapshotStream({
            namespace: isSessionStatus ? 'sessionStatus' : 'forgePanel',
            method: isSessionStatus ? 'follow' : 'changeRequestStates',
            endpoint,
            createMerger: isSessionStatus ? createSessionStatusMerger : createForgeStatesMerger,
            local,
            ...(pool !== undefined ? { pool, watchPool } : { singleRelay }),
            signal,
            recordFailure,
            log,
            clock,
            watchUninstall,
            isEndpointUnsupported,
            markEndpointUnsupported,
            clearUnsupported,
          })
        })()
      }
      if (endpoint === 'workspace/follow' || endpoint === 'session/control') {
        if (probe !== undefined) {
          return (chainTarget.openWireStream as (...callArgs: unknown[]) => unknown).call(
            raw,
            endpoint,
            payload,
            uplink,
            peer,
            signal,
            control,
            uplinkWindow,
          )
        }
        const slash = endpoint.indexOf('/')
        const namespace = slash === -1 ? endpoint : endpoint.slice(0, slash)
        const method = slash === -1 ? '' : endpoint.slice(slash + 1)
        const open = chainTarget.openWireStream as (this: unknown, ...callArgs: unknown[]) => unknown
        return (async (): Promise<unknown> => {
          const local = await open.call(raw, endpoint, payload, uplink, peer, signal, control, uplinkWindow)
          if (!isAsyncIterable(local)) return local
          if (pool !== undefined) {
            return mergedGlobalStreamMulti({
              endpoint,
              namespace,
              method,
              local,
              pool,
              signal,
              recordFailure,
              log,
              clock,
              getCurrentSession,
              watchCurrentSession,
              watchUninstall,
              summarySync,
              createSessionInventorySlot,
              watchPool,
              isServerTransientOffline: (sid) => transientOfflineServers.has(sid),
              workspaceEpochs,
              removedWorkspaceEpochsByServer,
              lang: options.lang,
              onRemoteFrame: (sid, ep, frame) => {
                if (ep === 'workspace/follow') prewarmScheduler?.noteWorkspaceFrame(sid, frame)
                else prewarmScheduler?.noteControlFrame(sid, frame)
              },
            })
          }
          return mergedGlobalStream({
            endpoint,
            namespace,
            method,
            local,
            relay: singleRelay,
            signal,
            recordFailure,
            log,
            clock,
            getCurrentSession,
            watchCurrentSession,
            watchUninstall,
            summarySync,
            workspaceEpochState: epochState,
            lang: options.lang,
            onRemoteFrame: (sid, ep, frame) => {
              if (ep === 'workspace/follow') prewarmScheduler?.noteWorkspaceFrame(sid, frame)
              else prewarmScheduler?.noteControlFrame(sid, frame)
            },
            ...(createSessionInventorySlot !== undefined
              ? { createSessionInventorySlot: () => createSessionInventorySlot(undefined) }
              : {}),
          })
        })()
      }
      return (chainTarget.openWireStream as (...callArgs: unknown[]) => unknown).call(
        raw,
        endpoint,
        payload,
        uplink,
        peer,
        signal,
        control,
        uplinkWindow,
      )
    }
    const verdict = validate(endpoint, virtuals)
    if (!verdict.ok) {
      const offlineFollowServerId = virtuals[0].serverId
      if (
        verdict.code === 'remote-offline' &&
        endpoint === 'session/follow' &&
        pool !== undefined &&
        historyCache !== undefined &&
        transientOfflineServers.has(offlineFollowServerId)
      ) {
        let offlineClone: unknown
        let offlineAddress: SessionAddressInput | undefined
        try {
          offlineClone = structuredClone(args)
          const fields = allClientFields(endpoint)
          if (fields !== undefined) restoreRegisteredFields(fields, offlineClone)
          offlineAddress =
            isPlainObject(offlineClone) && isPlainObject(offlineClone.request)
              ? (offlineClone.request.address as SessionAddressInput | undefined)
              : undefined
        } catch {
          offlineAddress = undefined
        }
        const cached =
          offlineAddress !== undefined && normalizeSessionAddress(offlineAddress) !== undefined
            ? historyCache.getSnapshot(offlineFollowServerId, offlineAddress, { promoteToVisited: true })
            : undefined
        if (cached !== undefined) {
          releaseUplink(uplink)
          const wantsAssistantStream =
            isPlainObject(offlineClone) && isPlainObject(offlineClone.request) && offlineClone.request.assistantStream === true
          const cachedSnapYield = prepareSnapshotForYield(cached.snapshot, wantsAssistantStream)
          clearClosed(virtuals)
          if (isPlainObject(cachedSnapYield.header)) {
            recordRemoteSessionCwd(offlineFollowServerId, cachedSnapYield.header.id, cachedSnapYield.header.cwd)
          }
          const claimed = virtuals[0]
          rememberVirtualSessionId(toVirtual(claimed.serverId, claimed.id))
          lastFollowedSession = { kind: 'remote', serverId: claimed.serverId, sessionId: claimed.id }
          const token = Symbol()
          activeRemoteFollows.set(token, { serverId: claimed.serverId, sessionId: claimed.id })
          return (async function* () {
            try {
              yield rewriteFrame('session/follow', cachedSnapYield, offlineFollowServerId, remoteDefaultOf(offlineFollowServerId))
              let serve = await waitForOnline(undefined, signal, offlineFollowServerId)
              let currentClient: RelayClient | undefined = undefined
              let reopenDelayMs = REMOTE_REOPEN_FIRST_MS
              while (serve === 'swapped' || (serve === 'online' && currentClient === undefined)) {
                const next = pool.getByServerId(offlineFollowServerId)?.client
                if (next === undefined) {
                  serve = await waitForOnline(undefined, signal, offlineFollowServerId)
                  continue
                }
                currentClient = next
                if (currentClient.state === 'online') {
                  serve = await waitServeAgain(currentClient, signal, reopenDelayMs, offlineFollowServerId)
                  reopenDelayMs = Math.min(reopenDelayMs * 2, REMOTE_REOPEN_MAX_MS)
                } else {
                  serve = await waitForOnline(currentClient, signal, offlineFollowServerId)
                }
              }
              if (serve === 'aborted') return
              if (serve !== 'online') {
                recordFailure(endpoint, serve)
                const c = copy()
                throw new CodedStreamError(serve, serve === 'revoked' ? c.revoked : c.unpaired)
              }
            } finally {
              activeRemoteFollows.delete(token)
            }
          })()
        }
      }
      releaseUplink(uplink)
      throwRecorded(endpoint, verdict.code, verdict.message)
    }
    if (isRemoteWrite(endpoint) && verdict.client.state !== 'online') {
      releaseUplink(uplink)
      throwRecorded(endpoint, 'remote-offline', copy().writeOffline)
    }
    const forwardsUplink = REMOTE_UPLINK_STREAM_METHODS.has(endpoint) && isAsyncIterable(uplink)
    if (!forwardsUplink) releaseUplink(uplink)
    const normalizedWindow = forwardsUplink ? normalizeUplinkWindow(uplinkWindow) : undefined
    const serverId = verdict.serverId
    const client = verdict.client
    const slash = endpoint.indexOf('/')
    const namespace = slash === -1 ? endpoint : endpoint.slice(0, slash)
    const method = slash === -1 ? '' : endpoint.slice(slash + 1)
    let upstream: AsyncIterable<unknown>
    let clone: unknown
    let held: AsyncGenerator<unknown>
    try {
      clone = structuredClone(args)
      const fields = allClientFields(endpoint)
      if (fields !== undefined) restoreRegisteredFields(fields, clone)

      const rawFollowAddress =
        endpoint === 'session/follow' && isPlainObject(clone) && isPlainObject(clone.request)
          ? (clone.request.address as SessionAddressInput | undefined)
          : undefined
      const followAddressValid = rawFollowAddress !== undefined && normalizeSessionAddress(rawFollowAddress) !== undefined

      if (endpoint === 'session/follow' && historyCache !== undefined && followAddressValid) {
        const handoff = historyCache.takeHandoff(serverId, rawFollowAddress)
        const cached = handoff === undefined ? historyCache.getSnapshot(serverId, rawFollowAddress, { promoteToVisited: true }) : undefined
        if (handoff !== undefined || cached !== undefined) {
          held = followSessionSwr(client, serverId, virtuals, signal, clone, rawFollowAddress, handoff, cached)
        } else {
          upstream = client.openStream(namespace, method, clone, signal)
          held = rewriteUpstream(
            endpoint,
            client,
            upstream,
            serverId,
            virtuals,
            signal,
            (serving) => serving.openStream(namespace, method, clone, signal),
            rawFollowAddress,
          )
        }
      } else {
        upstream = forwardsUplink
          ? client.openStream(
              namespace,
              method,
              clone,
              signal,
              {
                uplink: uplink as AsyncIterable<unknown>,
                ...(normalizedWindow !== undefined ? { uplinkWindow: normalizedWindow } : {}),
              },
            )
          : client.openStream(namespace, method, clone, signal)
        held = rewriteUpstream(
          endpoint,
          client,
          upstream,
          serverId,
          virtuals,
          signal,
          (serving) => serving.openStream(namespace, method, clone, signal),
          followAddressValid ? rawFollowAddress : undefined,
        )
      }
    } catch (error) {
      if (forwardsUplink) releaseUplink(uplink)
      const code = error instanceof RelayError ? error.code : 'internal'
      throwRecorded(endpoint, code, messageOf(error))
    }
    if (endpoint === 'session/follow') {
      const claimed = virtuals[0]
      rememberVirtualSessionId(toVirtual(claimed.serverId, claimed.id))
      lastFollowedSession = { kind: 'remote', serverId: claimed.serverId, sessionId: claimed.id }
      const token = Symbol()
      activeRemoteFollows.set(token, { serverId: claimed.serverId, sessionId: claimed.id })
      return (async function* () {
        try {
          yield* held
        } finally {
          activeRemoteFollows.delete(token)
        }
      })()
    }
    return held
  }

  gateway.openWireStream = wrappedOpen as unknown
  gateway.dispatchRpc = wrappedDispatch as unknown
  wrappers.openWireStream = wrappedOpen
  wrappers.dispatchRpc = wrappedDispatch
  log?.('intercept installed (shape notes: %s)', shape.ok ? shape.notes.join('; ') || 'none' : 'n/a')

  return {
    uninstall() {
      if (!installed) return
      installed = false
      offRememberSummary()
      remoteSessionCwds.clear()
      knownVirtualSessionsByServer.clear()
      eventRemovalSinks.clear()
      entryServerIds.clear()
      transientOfflineServers.clear()
      activeRemoteFollows.clear()
      lastFollowedSession = undefined
      prewarmScheduler?.dispose()
      historyCache?.clearAll()
      foregroundActiveByServer.clear()
      foregroundBusyListeners.clear()
      for (const listener of [...uninstallListeners]) listener()
      offCatalogWatch?.()
      offCatalogWatch = undefined
      for (const unsubscribe of catalogWatched.values()) unsubscribe()
      catalogWatched.clear()
      for (const name of ['openWireStream', 'dispatchRpc']) {
        if (gateway[name] !== wrappers[name]) continue
        if (saved[name].existed) gateway[name] = saved[name].value
        else delete gateway[name]
      }
    },
    diagnostics(): InterceptDiagnostics {
      return {
        installed,
        shape,
        ...(selfCheck !== undefined ? { selfCheck } : {}),
        recentFailures: [...failures],
        incompatibleCalls: [...incompatible],
        closedSessions: [...closedSessions].map(([sessionId, reason]) => ({ sessionId, reason })),
      }
    },
    wrappedCalls() {
      return { ...counters }
    },
    noteSelfCheck(result: SelfCheckResult) {
      selfCheck = result
    },
    currentSessionChanged() {
      for (const listener of [...currentSessionListeners]) listener()
    },
    nudgeSummarySync(ids: readonly string[]) {
      const virtualIds = ids.filter((id) => typeof id === 'string' && id !== '' && isVirtual(id))
      if (virtualIds.length > 0) summarySync.noteForwardedSessionIds(virtualIds)
    },
    notePoolEvent(detail?: PoolEventDetail) {
      if (detail?.transientOfflineServerId !== undefined) {
        const stillLive = pool?.entries().some((entry) => entry.serverId === detail.transientOfflineServerId) === true
        if (!stillLive) transientOfflineServers.add(detail.transientOfflineServerId)
      }
      if (detail?.removedServerId !== undefined) {
        transientOfflineServers.delete(detail.removedServerId)
      }
      if (pool !== undefined) {
        for (const entry of pool.entries()) {
          if (entry.serverId !== undefined) transientOfflineServers.delete(entry.serverId)
        }
      }
      const wasPreviouslyTransient =
        detail?.removedServerId !== undefined &&
        pool?.entries().some((entry) => entry.serverId === detail.removedServerId) !== true &&
        ![...entryServerIds.values()].includes(detail.removedServerId)
      if (wasPreviouslyTransient && detail?.removedServerId !== undefined) {
        purgeRemovedServer(detail.removedServerId)
      }
      for (const listener of [...poolListeners]) listener()
    },
    resolveRemoteFileScope,
    ...(historyCache !== undefined ? { historyCacheStats: () => historyCache.stats() } : {}),
  }
}
