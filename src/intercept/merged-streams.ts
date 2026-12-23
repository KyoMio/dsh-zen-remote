import { RelayError, defaultClock } from '../relay-client.js'
import type { RelayClient, RelayClock, RelayState } from '../relay-client.js'
import { isEndpointMissingError } from '../catalog-compat.js'
import type { RelayPool } from '../relay-pool.js'
import { isPlainObject } from '../plain-object.js'
import { fromVirtual, toVirtual } from '../virtual-id.js'
import type { SessionHistoryCache } from '../session-history-cache.js'
import type { SessionPrewarmScheduler } from '../session-prewarm.js'
import {
  composeMergedWorkspaceFrames,
  createControlMerger,
  createForgeStatesMerger,
  createSessionStatusMerger,
  createWorkspaceMerger,
  localWorkspaceLists,
  sessionSummaryAddedFrames,
  virtualSessionIdsInWorkspaceFrames,
} from '../merge-streams.js'
import type {
  ControlMerger,
  MergerAnnotation,
  MergerIdentity,
  RemoteWorkspaceContribution,
  WorkspaceMerger,
} from '../merge-streams.js'
import {
  CURRENT_SESSION_POLL_MS,
  LINK_DOWN_CODES,
  messageOf,
  waitReopen,
  REMOTE_REOPEN_FIRST_MS,
  REMOTE_REOPEN_MAX_MS,
  catalogRefreshFrame,
  createFrameChannel,
  isForwardableCancel,
  isForwardableWaterfall,
  parseForwardableSessionEmit,
  relayIdentityOf,
  relaySnapshotOf,
  resolveInterceptLang,
  rewriteRemoteEventFrame,
} from './protocol.js'
import type {
  CurrentSessionRead,
  InterceptLang,
  SessionInventorySlot,
} from './protocol.js'

export interface GatewayWorkspaceEpochState {
  server: Map<string, number>
  perWorkspace: Map<string, Map<string, number>>
}

const workspaceEpochsByGateway = new WeakMap<object, GatewayWorkspaceEpochState>()

export function getGatewayWorkspaceEpochState(raw: object): GatewayWorkspaceEpochState {
  let state = workspaceEpochsByGateway.get(raw)
  if (state === undefined) {
    state = { server: new Map(), perWorkspace: new Map() }
    workspaceEpochsByGateway.set(raw, state)
  }
  return state
}

export function removedWorkspaceEpochsFor(
  perWorkspace: Map<string, Map<string, number>>,
  serverId: string,
): Map<string, number> {
  let map = perWorkspace.get(serverId)
  if (map === undefined) {
    map = new Map()
    perWorkspace.set(serverId, map)
  }
  return map
}

export interface MergedGlobalStreamDeps {
  endpoint: 'workspace/follow' | 'session/control'
  namespace: string
  method: string
  local: AsyncIterable<unknown>
  relay: RelayClient
  signal: AbortSignal | undefined
  recordFailure: (endpoint: string, code: string) => void
  log: ((format: string, ...args: unknown[]) => void) | undefined
  clock: RelayClock
  getCurrentSession: () => CurrentSessionRead
  /** Subscribe one callback to "the browser reported a new current
   * session" (T62); the merged stream re-judges immediately instead of
   * waiting for a frame or the fallback poll. Returns the disposer. */
  watchCurrentSession(fn: () => void): () => void
  watchUninstall(fn: () => void): () => void
  summarySync: SessionSummarySync
  createSessionInventorySlot?: () => SessionInventorySlot
  workspaceEpochState?: GatewayWorkspaceEpochState
  onRemoteFrame?: (serverId: string, endpoint: 'workspace/follow' | 'session/control', frame: unknown) => void
  lang?: InterceptLang | (() => InterceptLang) | undefined
}

export async function* mergedGlobalStream(deps: MergedGlobalStreamDeps): AsyncGenerator<unknown, void, undefined> {
  const { endpoint, namespace, method, local, relay, signal, recordFailure, log, clock } = deps
  if (signal?.aborted === true) return
  const onDiagnostic = (message: string): void => {
    log?.('client merge dropped a frame on %s: %s', endpoint, message)
  }
  const initial = relayIdentityOf(relay)
  const sessionSlot = deps.createSessionInventorySlot?.()
  const makeMerger = (identity: MergerIdentity): WorkspaceMerger | ControlMerger =>
    endpoint === 'session/control'
      ? createControlMerger({ serverId: identity.serverId, serverName: identity.serverName, onDiagnostic })
      : createWorkspaceMerger({
          serverId: identity.serverId,
          serverName: identity.serverName,
          ...(deps.workspaceEpochState !== undefined && identity.serverId !== ''
            ? {
                workspaceEpoch: deps.workspaceEpochState.server.get(identity.serverId) ?? 0,
                removedWorkspaceEpochs: removedWorkspaceEpochsFor(deps.workspaceEpochState.perWorkspace, identity.serverId),
              }
            : {}),
          onDiagnostic,
          now: clock.now,
          lang: deps.lang,
          ...(sessionSlot !== undefined ? { onKnownSessions: (ids: ReadonlySet<string>) => sessionSlot.replace(ids) } : {}),
        })
  let merger: WorkspaceMerger | ControlMerger = makeMerger({ serverId: initial?.serverId ?? '', serverName: initial?.serverName ?? '' })
  let localBaselineFrame: unknown = undefined

  const annotationOf = (state: RelayState): MergerAnnotation => {
    if (state === 'revoked') return 'revoked'
    if (state === 'unpaired') return 'unpaired'
    if (state !== 'online') return 'offline'
    const different = relay.compat?.different
    return different !== undefined && different.length > 0 ? 'mismatch' : 'none'
  }
  let currentAnnotation: MergerAnnotation = annotationOf(relay.state)
  merger.setStatus(currentAnnotation)
  const applyAnnotation = (next: MergerAnnotation): void => {
    if (next === currentAnnotation) return
    currentAnnotation = next
    merger.setStatus(next)
    for (const frame of merger.onStatusChanged()) channel.push(frame)
  }

  const channel = createFrameChannel()
  let alive = true
  let currentController: AbortController | undefined
  let lastLang: InterceptLang = resolveInterceptLang(deps.lang)
  const informCurrentSession = (): void => {
    const nextLang = resolveInterceptLang(deps.lang)
    if (nextLang !== lastLang) {
      lastLang = nextLang
      for (const frame of merger.onStatusChanged()) channel.push(frame)
    }
    const read = deps.getCurrentSession()
    if (read.kind === 'unavailable') return
    for (const frame of merger.setCurrentSession(read.kind === 'open' ? read.sessionId : undefined)) channel.push(frame)
  }
  const offCurrentSession = deps.watchCurrentSession(informCurrentSession)
  const offUninstall = deps.watchUninstall(() => {
    try {
      const read = deps.getCurrentSession()
      merger.setCurrentSession(read.kind === 'open' ? read.sessionId : undefined)
      applyAnnotation('unpaired')
      merger.onRemoteDown()
      currentController?.abort()
    } catch {
    } finally {
      flushWaiters()
    }
  })
  let sessionPoll: unknown = undefined
  const pollCurrentSession = (): void => {
    sessionPoll = undefined
    if (!alive) return
    if (merger.hasPendingHide) informCurrentSession()
    if (alive && merger.hasPendingHide) sessionPoll = clock.setTimeout(pollCurrentSession, CURRENT_SESSION_POLL_MS)
  }
  const ensureSessionPoll = (): void => {
    if (sessionPoll === undefined && alive && merger.hasPendingHide) {
      sessionPoll = clock.setTimeout(pollCurrentSession, CURRENT_SESSION_POLL_MS)
    }
  }
  informCurrentSession()
  let reopenNow = false
  const onlineWaiters: (() => void)[] = []
  const flushWaiters = (): void => {
    for (const wake of onlineWaiters.splice(0)) wake()
  }

  const onState = (state: RelayState): void => {
    try {
      if (state === 'unpaired' || state === 'revoked') {
        const read = deps.getCurrentSession()
        if (state === 'unpaired' && read.kind === 'unavailable') {
          merger.setCurrentSession(undefined)
        } else {
          informCurrentSession()
        }
        applyAnnotation(annotationOf(state))
        merger.onRemoteDown()
        ensureSessionPoll()
        currentController?.abort()
        return
      }
      if (state !== 'online') {
        applyAnnotation(annotationOf(state))
        return
      }
      const next = relayIdentityOf(relay)
      if (next === undefined) return
      if (next.serverId !== merger.serverId) {
        currentAnnotation = 'none'
        if (currentController !== undefined) {
          reopenNow = true
          currentController.abort()
        }
        return
      }
      applyAnnotation(annotationOf(state))
      if (next.serverName !== merger.serverName) {
        merger.retarget(next)
        for (const frame of merger.onServerRenamed()) channel.push(frame)
      }
    } catch (error) {
      log?.('client merge state handler failed on %s: %s', endpoint, messageOf(error))
    } finally {
      flushWaiters()
    }
  }
  let offState: () => void
  try {
    offState = relay.subscribe(onState)
  } catch (error) {
    log?.('client merge on %s degraded to local-only: %s', endpoint, messageOf(error))
    sessionSlot?.dispose()
    yield* localOnly(local)
    return
  }

  const onExternalAbort = (): void => {
    alive = false
    currentController?.abort()
    flushWaiters()
    channel.end()
  }
  if (signal !== undefined) signal.addEventListener('abort', onExternalAbort)

  const waitOnline = async (): Promise<void> => {
    await new Promise<void>((resolve) => {
      onlineWaiters.push(resolve)
    })
  }

  const localIterator = local[Symbol.asyncIterator]()
  const noteForwardedSessions = (frames: readonly unknown[]): void => {
    if (endpoint !== 'workspace/follow') return
    const ids = virtualSessionIdsInWorkspaceFrames(frames)
    if (ids.length > 0) deps.summarySync.noteForwardedSessionIds(ids)
  }
  const pumpLocal = async (): Promise<void> => {
    try {
      while (alive) {
        const result = await localIterator.next()
        if (result.done === true) break
        informCurrentSession()
        if (isPlainObject(result.value) && (result.value.type === 'baseline' || result.value.type === 'replace')) {
          localBaselineFrame = result.value
        }
        const out = merger.onLocal(result.value)
        for (const frame of out) channel.push(frame)
        noteForwardedSessions(out)
        ensureSessionPoll()
      }
    } catch (error) {
      if (alive) channel.fail(error)
      return
    }
    if (!alive) return
    alive = false
    currentController?.abort()
    flushWaiters()
    channel.end()
  }

  const pumpRemote = async (): Promise<void> => {
    let reopenDelayMs = REMOTE_REOPEN_FIRST_MS
    try {
      while (alive) {
        const identity = relayIdentityOf(relay)
        if (identity === undefined || relay.state !== 'online') {
          await waitOnline()
          continue
        }
        if (identity.serverId !== merger.serverId) {
          const prevServerId = merger.serverId
          const gone = merger.onRemoteGone()
          const removes = gone.filter((frame) => isPlainObject(frame) && frame.type === 'remove')
          if (endpoint === 'workspace/follow' && prevServerId !== '' && removes.length > 0 && deps.workspaceEpochState !== undefined) {
            deps.workspaceEpochState.server.set(prevServerId, (deps.workspaceEpochState.server.get(prevServerId) ?? 0) + 1)
          }
          for (const frame of gone) channel.push(frame)
          merger = makeMerger(identity)
          if (localBaselineFrame !== undefined) {
            for (const out of merger.onLocal(localBaselineFrame)) void out
          }
          currentAnnotation = annotationOf(relay.state)
          merger.setStatus(currentAnnotation)
        }
        const controller = new AbortController()
        currentController = controller
        try {
          const stream = relay.openStream(namespace, method, {}, controller.signal)
          let served = false
          for await (const frame of stream) {
            if (!alive || controller.signal.aborted) break
            if (!served) {
              served = true
              reopenDelayMs = REMOTE_REOPEN_FIRST_MS
            }
            informCurrentSession()
            deps.onRemoteFrame?.(identity.serverId, endpoint, frame)
            const out = merger.onRemote(frame)
            for (const outFrame of out) channel.push(outFrame)
            noteForwardedSessions(out)
            ensureSessionPoll()
          }
        } catch (error) {
          if (alive && !controller.signal.aborted && signal?.aborted !== true) {
            recordFailure(endpoint, error instanceof RelayError ? error.code : 'internal')
          }
        } finally {
          if (currentController === controller) currentController = undefined
        }
        if (!alive) return
        merger.onRemoteDown()
        if (reopenNow) {
          reopenNow = false
          continue
        }
        if (relay.state === 'online') {
          await waitReopen(clock, waitOnline, reopenDelayMs)
          reopenDelayMs = Math.min(reopenDelayMs * 2, REMOTE_REOPEN_MAX_MS)
          continue
        }
        await waitOnline()
      }
    } catch (error) {
      if (alive) onDiagnostic(`remote leg stopped: ${messageOf(error)}`)
    }
  }

  void pumpLocal()
  void pumpRemote().catch(() => {})
  try {
    while (true) {
      const result = await channel.next()
      if (result.done === true) break
      yield result.value
    }
  } finally {
    alive = false
    if (sessionPoll !== undefined) clock.clearTimeout(sessionPoll)
    offCurrentSession()
    offUninstall()
    offState()
    if (signal !== undefined) signal.removeEventListener('abort', onExternalAbort)
    currentController?.abort()
    flushWaiters()
    sessionSlot?.dispose()
    void Promise.resolve(localIterator.return?.(undefined)).catch(() => {})
  }
}

async function* localOnly(local: AsyncIterable<unknown>): AsyncGenerator<unknown, void, undefined> {
  for await (const frame of local) yield frame
}

/**
 * T63: the shared summary-sync hub between the merged streams. The sidebar
 * renders a session row only when the UI's `sessions.list` snapshot holds a
 * summary for it (RT dsh-client-ui-workspace orderByRecency drops a member
 * with `summaries[id] === void 0`, groupByWorkspace skips
 * `list.byId[id] === undefined`), and that snapshot is written only by the
 * `session/list` pull — which runs once per page load, when the relay may
 * still be offline — and by the `api-session/added` event. The events leg
 * consumes the sync (fetches the server list and synthesizes one
 * `api-session/added` emit per row); the workspace route produces the
 * mid-page nudges (a forwarded frame carrying a session id no sync has
 * announced yet).
 *
 * T65: the hub is pure broadcast. The announced/asked bookkeeping lives in
 * EACH merged `$events` stream (a new page's stream starts with empty sets,
 * so its first online sync is never skipped by the previous page's
 * knowledge), and a forwarded batch reaches EVERY live stream — a page
 * refresh's old and new generations each judge for themselves.
 */
export interface SessionSummarySync {
  noteForwardedSessionIds(ids: readonly string[]): void
  onForwardedSessionIds(fn: (ids: readonly string[]) => void): () => void
  consumePendingRequest(): readonly string[]
}

export function createSessionSummarySync(): SessionSummarySync {
  const MAX_PENDING_IDS = 512
  const listeners = new Set<(ids: readonly string[]) => void>()
  const pending = new Set<string>()
  return {
    noteForwardedSessionIds(ids: readonly string[]): void {
      for (const id of ids) {
        pending.delete(id)
        if (pending.size >= MAX_PENDING_IDS) {
          const oldest = pending.keys().next()
          if (oldest.done !== true) pending.delete(oldest.value)
        }
        pending.add(id)
      }
      for (const listener of [...listeners]) listener(ids)
    },
    onForwardedSessionIds(fn: (ids: readonly string[]) => void): () => void {
      listeners.add(fn)
      return () => {
        listeners.delete(fn)
      }
    },
    consumePendingRequest(): readonly string[] {
      const was = [...pending]
      pending.clear()
      return was
    },
  }
}

export interface MergedEventsStreamDeps {
  local: AsyncIterable<unknown>
  relay: RelayClient
  signal: AbortSignal | undefined
  recordFailure: (endpoint: string, code: string) => void
  log: ((format: string, ...args: unknown[]) => void) | undefined
  clock: RelayClock
  summarySync: SessionSummarySync
  getRemoteDefault: (serverId: string) => unknown
  onSessionStatus?: (serverId: string, sessionId: string, running: boolean) => void
}

export async function* mergedEventsStream(deps: MergedEventsStreamDeps): AsyncGenerator<unknown, void, undefined> {
  const { local, relay, signal, recordFailure, log, clock } = deps
  if (signal?.aborted === true) return
  const channel = createFrameChannel()
  let alive = true
  let currentController: AbortController | undefined
  let legServerId: string | undefined
  let shownEvents = new Set<string>()
  let localOpened = false
  let refreshKey: string | undefined
  let deferredRefresh = false
  let stateSeen: RelayState | undefined
  const pushRefresh = (): void => {
    if (!localOpened) {
      deferredRefresh = true
      return
    }
    channel.push(catalogRefreshFrame())
  }
  /**
   * T63: fetch the server's `session/list` once and announce every row as a
   * synthesized `api-session/added` emit ({@link sessionSummaryAddedFrames}) —
   * the list rows the UI never received because its one pull ran while the
   * relay was offline. Deferred past the local `ready` like the catalog
   * frame, single-flight (a nudge burst collapses into the running fetch),
   * and a failure is diagnostics only — the next nudge or serving period
   * retries.
   *
   * T65: only ids NOT announced yet are pushed (a re-pushed row races the
   * host's own applyMutation — a late snapshot can flip a just-idle session
   * back to running), and the ids this round ASKED ABOUT — the triggering
   * batches, tombstones the server list will never return among them — are
   * marked on success, so a kept tombstone nudges exactly once instead of
   * re-pulling the whole list on every workspace frame.
   */
  let deferredSummarySync = false
  const deferredIds = new Set<string>()
  let summarySyncInFlight = false
  const announced = new Set<string>()
  const askAttempts = new Map<string, number>()
  const askedForGood = new Set<string>()
  const retryAt = new Map<string, number>()
  const pendingOfflineIds = new Set<string>()
  const MAX_ASK_ATTEMPTS = 3
  const ASK_RETRY_FIRST_MS = 2_000
  const ASK_RETRY_SECOND_MS = 10_000
  let retryTimer: unknown = undefined
  let retryTimerAt: number | undefined = undefined
  let midFlightBatches: string[] = []
  let pendingFullRefresh = false
  let askingNow: string[] = []
  const latestLiveStatus = new Map<string, boolean>()
  const scheduleRetry = (): void => {
    if (!alive || retryAt.size === 0) {
      if (retryTimer !== undefined) {
        clock.clearTimeout(retryTimer)
        retryTimer = undefined
        retryTimerAt = undefined
      }
      return
    }
    const earliest = Math.min(...retryAt.values())
    if (retryTimer !== undefined && retryTimerAt === earliest) return
    if (retryTimer !== undefined) {
      clock.clearTimeout(retryTimer)
      retryTimer = undefined
      retryTimerAt = undefined
    }
    retryTimerAt = earliest
    retryTimer = clock.setTimeout(() => {
      retryTimer = undefined
      retryTimerAt = undefined
      if (!alive) return
      const nowMs = clock.now()
      const due: string[] = []
      for (const [id, at] of retryAt) {
        if (at <= nowMs) {
          retryAt.delete(id)
          due.push(id)
        }
      }
      if (due.length > 0) runSummarySync(due)
      scheduleRetry()
    }, Math.max(0, earliest - clock.now()))
  }
  const runSummarySync = (triggerIds: readonly string[] = [], fullRefresh = triggerIds.length === 0): void => {
    if (!alive) return
    if (!localOpened) {
      deferredSummarySync = true
      for (const id of triggerIds) deferredIds.add(id)
      if (fullRefresh) pendingFullRefresh = true
      return
    }
    if (summarySyncInFlight) {
      midFlightBatches.push(...triggerIds)
      if (fullRefresh) pendingFullRefresh = true
      return
    }
    const identity = relayIdentityOf(relay)
    if (identity === undefined || relay.state !== 'online') {
      for (const id of triggerIds) {
        if (!announced.has(id) && !askedForGood.has(id)) pendingOfflineIds.add(id)
      }
      return
    }
    summarySyncInFlight = true
    askingNow = [...new Set(triggerIds)]
    for (const id of askingNow) askAttempts.set(id, (askAttempts.get(id) ?? 0) + 1)
    void relay.invoke('session', 'list', { _request: {} }, undefined).then(
      (value) => {
        summarySyncInFlight = false
        if (!alive) return
        const round = askingNow
        askingNow = []
        const frames = sessionSummaryAddedFrames(value, identity.serverId, deps.getRemoteDefault(identity.serverId))
        const returned = new Set<string>()
        for (const frame of frames) {
          const row = (frame as { args: unknown[] }).args[0]
          const rowId = isPlainObject(row) && typeof row.sessionId === 'string' ? row.sessionId : undefined
          if (rowId === undefined) continue
          returned.add(rowId)
          retryAt.delete(rowId)
          pendingOfflineIds.delete(rowId)
          if (announced.has(rowId)) continue
          announced.add(rowId)
          channel.push(frame)
          const liveRunning = latestLiveStatus.get(rowId)
          if (liveRunning !== undefined && liveRunning !== (isPlainObject(row) && row.running === true)) {
            channel.push({ type: 'emit', event: 'api-session/status', args: [rowId, liveRunning] })
          }
        }
        for (const id of round) {
          if (returned.has(id)) {
            retryAt.delete(id)
            pendingOfflineIds.delete(id)
            continue
          }
          const attempts = askAttempts.get(id) ?? 0
          if (attempts >= MAX_ASK_ATTEMPTS) {
            askedForGood.add(id)
            pendingOfflineIds.delete(id)
          } else {
            retryAt.set(id, clock.now() + (attempts <= 1 ? ASK_RETRY_FIRST_MS : ASK_RETRY_SECOND_MS))
          }
        }
        scheduleRetry()
        const queued = midFlightBatches
        midFlightBatches = []
        const needsFull = pendingFullRefresh
        pendingFullRefresh = false
        if (queued.length > 0 || needsFull) runSummarySync(queued, needsFull)
      },
      (error: unknown) => {
        summarySyncInFlight = false
        const round = askingNow
        askingNow = []
        const queued = midFlightBatches
        midFlightBatches = []
        const needsFull = pendingFullRefresh
        pendingFullRefresh = false
        recordFailure('session/list', error instanceof RelayError ? error.code : 'internal')
        if (!alive) return
        if (relay.state !== 'online') {
          for (const id of round) {
            if (!announced.has(id) && !askedForGood.has(id)) pendingOfflineIds.add(id)
          }
          for (const id of queued) {
            if (!announced.has(id) && !askedForGood.has(id)) pendingOfflineIds.add(id)
          }
          return
        }
        for (const id of round) {
          if (announced.has(id)) {
            retryAt.delete(id)
            pendingOfflineIds.delete(id)
            continue
          }
          const attempts = askAttempts.get(id) ?? 0
          if (attempts >= MAX_ASK_ATTEMPTS) {
            askedForGood.add(id)
            pendingOfflineIds.delete(id)
          } else {
            retryAt.set(id, clock.now() + (attempts <= 1 ? ASK_RETRY_FIRST_MS : ASK_RETRY_SECOND_MS))
          }
        }
        scheduleRetry()
        const nextQueued = queued.filter((id) => !announced.has(id) && !askedForGood.has(id) && !retryAt.has(id))
        if (nextQueued.length > 0 || needsFull) runSummarySync(nextQueued, needsFull)
      },
    )
  }
  const handleForwardedBatch = (ids: readonly string[]): void => {
    if (!ids.some((id) => !announced.has(id) && !askedForGood.has(id) && !retryAt.has(id))) return
    runSummarySync(ids)
  }
  let statusSeq = 0
  const liveStatusSeq = new Map<string, number>()
  let statusSyncInFlight = false
  let pendingStatusSync = false
  let deferredStatusSync = false
  const runStatusSync = (): void => {
    if (!alive) return
    if (!localOpened) {
      deferredStatusSync = true
      return
    }
    if (statusSyncInFlight) {
      pendingStatusSync = true
      return
    }
    const identity = relayIdentityOf(relay)
    if (identity === undefined || relay.state !== 'online') return
    statusSyncInFlight = true
    liveStatusSeq.clear()
    const startSeq = ++statusSeq
    void relay.invoke('session', 'list', { _request: {} }, undefined).then(
      (value) => {
        statusSyncInFlight = false
        if (!alive) return
        const rows = isPlainObject(value) && Array.isArray(value.items) ? value.items : []
        for (const row of rows) {
          if (!isPlainObject(row) || typeof row.sessionId !== 'string' || row.sessionId === '') continue
          if ((liveStatusSeq.get(row.sessionId) ?? 0) > startSeq) continue
          channel.push({
            type: 'emit',
            event: 'api-session/status',
            args: [toVirtual(identity.serverId, row.sessionId), row.running === true],
          })
        }
        if (pendingStatusSync) {
          pendingStatusSync = false
          runStatusSync()
        }
      },
      (error: unknown) => {
        statusSyncInFlight = false
        if (!alive) return
        recordFailure('session/list', error instanceof RelayError ? error.code : 'internal')
        if (pendingStatusSync) {
          pendingStatusSync = false
          runStatusSync()
        }
      },
    )
  }
  const noteOnlineIdentity = (identity: MergerIdentity, firstOnline: boolean): void => {
    const key = `${identity.serverId}\u0000${identity.serverName}`
    if (!firstOnline && key === refreshKey) return
    refreshKey = key
    pushRefresh()
    let carryIds: string[] = []
    if (firstOnline) {
      carryIds = [...new Set([...retryAt.keys(), ...pendingOfflineIds, ...askAttempts.keys()])].filter(
        (id) => fromVirtual(id)?.serverId === identity.serverId && !announced.has(id) && !askedForGood.has(id),
      )
      askedForGood.clear()
      askAttempts.clear()
      retryAt.clear()
      pendingOfflineIds.clear()
      latestLiveStatus.clear()
      scheduleRetry()
      runStatusSync()
    }
    runSummarySync(carryIds, true)
  }
  const onlineWaiters: (() => void)[] = []
  const flushWaiters = (): void => {
    for (const wake of onlineWaiters.splice(0)) wake()
  }

  const onState = (state: RelayState): void => {
    const firstOnline = state === 'online' && stateSeen !== 'online'
    stateSeen = state
    try {
      if (state === 'unpaired' || state === 'revoked') {
        currentController?.abort()
        refreshKey = undefined
        return
      }
      if (state !== 'online') {
        refreshKey = undefined
        return
      }
      const next = relayIdentityOf(relay)
      if (next === undefined) return
      if (next.serverId !== legServerId) currentController?.abort()
      noteOnlineIdentity(next, firstOnline)
    } catch (error) {
      log?.('client events merge state handler failed: %s', messageOf(error))
    } finally {
      flushWaiters()
    }
  }
  let offState: () => void
  try {
    offState = relay.subscribe(onState)
  } catch (error) {
    log?.('client events merge degraded to local-only: %s', messageOf(error))
    yield* localOnly(local)
    return
  }

  const onExternalAbort = (): void => {
    alive = false
    currentController?.abort()
    flushWaiters()
    channel.end()
  }
  if (signal !== undefined) signal.addEventListener('abort', onExternalAbort)
  const offSyncRequest = deps.summarySync.onForwardedSessionIds(handleForwardedBatch)

  const waitOnline = async (): Promise<void> => {
    await new Promise<void>((resolve) => {
      onlineWaiters.push(resolve)
    })
  }

  const localIterator = local[Symbol.asyncIterator]()
  const pumpLocal = async (): Promise<void> => {
    try {
      while (alive) {
        const result = await localIterator.next()
        if (result.done === true) break
        channel.push(result.value)
        if (!localOpened) {
          localOpened = true
          if (deferredRefresh) {
            deferredRefresh = false
            channel.push(catalogRefreshFrame())
          }
          const pendingBatch = deps.summarySync.consumePendingRequest()
          const deferredBatch = [...deferredIds]
          deferredIds.clear()
          const initialIds = [...new Set([...pendingBatch, ...deferredBatch])]
          const needsFull = pendingFullRefresh
          pendingFullRefresh = false
          if (deferredSummarySync || initialIds.length > 0 || needsFull) {
            deferredSummarySync = false
            runSummarySync(initialIds, needsFull || initialIds.length === 0)
          }
          if (deferredStatusSync) {
            deferredStatusSync = false
            runStatusSync()
          }
        }
      }
    } catch (error) {
      if (alive) channel.fail(error)
      return
    }
    if (!alive) return
    alive = false
    currentController?.abort()
    flushWaiters()
    channel.end()
  }

  const pumpRemote = async (): Promise<void> => {
    let reopenDelayMs = REMOTE_REOPEN_FIRST_MS
    try {
      while (alive) {
        const identity = relayIdentityOf(relay)
        if (identity === undefined || relay.state !== 'online') {
          await waitOnline()
          continue
        }
        legServerId = identity.serverId
        const controller = new AbortController()
        currentController = controller
        try {
          const stream = relay.openStream('$zr', 'events', {}, controller.signal)
          let served = false
          for await (const frame of stream) {
            if (!alive || controller.signal.aborted) break
            if (!served) {
              served = true
              reopenDelayMs = REMOTE_REOPEN_FIRST_MS
            }
            const rewritten = rewriteRemoteEventFrame(frame, identity.serverId)
            if (rewritten === null) continue
            if (isPlainObject(frame) && frame.type === 'emit' && frame.event === 'api-session/status') {
              const rowId = Array.isArray(frame.args) ? frame.args[0] : undefined
              const rawRunning = Array.isArray(frame.args) ? frame.args[1] : undefined
              if (typeof rowId === 'string' && rowId !== '') {
                liveStatusSeq.set(rowId, ++statusSeq)
                if (typeof rawRunning === 'boolean') deps.onSessionStatus?.(identity.serverId, rowId, rawRunning)
              }
              const args = isPlainObject(rewritten) && Array.isArray(rewritten.args) ? rewritten.args : undefined
              const virtualId = args?.[0]
              const running = args?.[1]
              if (typeof virtualId === 'string' && typeof running === 'boolean') {
                latestLiveStatus.set(virtualId, running)
                if (!announced.has(virtualId)) handleForwardedBatch([virtualId])
              }
            }
            const eventId =
              isPlainObject(rewritten) && typeof rewritten.eventId === 'string' ? rewritten.eventId : undefined
            if (eventId !== undefined) {
              if (isPlainObject(frame) && frame.type === 'waterfall') {
                if (shownEvents.has(eventId)) continue
                shownEvents.add(eventId)
              } else if (isPlainObject(frame) && frame.type === 'cancel') {
                shownEvents.delete(eventId)
              }
            }
            channel.push(rewritten)
          }
        } catch (error) {
          if (alive && !controller.signal.aborted && signal?.aborted !== true) {
            recordFailure('$zr/events', error instanceof RelayError ? error.code : 'internal')
          }
        } finally {
          if (currentController === controller) currentController = undefined
        }
        for (const eventId of shownEvents) channel.push({ type: 'cancel', eventId })
        shownEvents = new Set()
        if (!alive) return
        const next = relayIdentityOf(relay)
        if (next !== undefined && next.serverId !== legServerId) continue
        if (relay.state === 'online') {
          await waitReopen(clock, waitOnline, reopenDelayMs)
          reopenDelayMs = Math.min(reopenDelayMs * 2, REMOTE_REOPEN_MAX_MS)
          continue
        }
        await waitOnline()
      }
    } catch (error) {
      if (alive) log?.('client events remote leg stopped: %s', messageOf(error))
    }
  }

  void pumpLocal()
  void pumpRemote().catch(() => {})
  try {
    while (true) {
      const result = await channel.next()
      if (result.done === true) break
      yield result.value
    }
  } finally {
    alive = false
    if (retryTimer !== undefined) {
      clock.clearTimeout(retryTimer)
      retryTimer = undefined
      retryTimerAt = undefined
    }
    offState()
    offSyncRequest()
    if (signal !== undefined) signal.removeEventListener('abort', onExternalAbort)
    currentController?.abort()
    flushWaiters()
    void Promise.resolve(localIterator.return?.(undefined)).catch(() => {})
  }
}

interface PoolGlobalSlot {
  kind: 'workspace' | 'control'
  serverId: string
  entryId: string
  client: RelayClient
  merger: WorkspaceMerger | ControlMerger
  viewName: string
  controller: AbortController | undefined
  offState: () => void
  annotation: MergerAnnotation
  reopenDelayMs: number
  removed: boolean
  pausedOffline: boolean
  inventory: SessionInventorySlot | undefined
}

export interface MergedGlobalStreamMultiDeps {
  endpoint: 'workspace/follow' | 'session/control'
  namespace: string
  method: string
  local: AsyncIterable<unknown>
  pool: RelayPool
  signal: AbortSignal | undefined
  recordFailure: (endpoint: string, code: string) => void
  log: ((format: string, ...args: unknown[]) => void) | undefined
  clock: RelayClock
  getCurrentSession: () => CurrentSessionRead
  watchCurrentSession(fn: () => void): () => void
  watchUninstall(fn: () => void): () => void
  summarySync: SessionSummarySync
  createSessionInventorySlot?: (serverId?: string) => SessionInventorySlot
  watchPool(fn: () => void): () => void
  isServerTransientOffline?: (serverId: string) => boolean
  workspaceEpochs?: Map<string, number>
  removedWorkspaceEpochsByServer?: Map<string, Map<string, number>>
  onRemoteFrame?: (serverId: string, endpoint: 'workspace/follow' | 'session/control', frame: unknown) => void
  lang?: InterceptLang | (() => InterceptLang) | undefined
}

/**
 * The pool-mode merged global stream. Per server slot the same rules as the
 * single-server merged stream apply; the slots' outputs differ only in the
 * GLOBAL frames (`order` / `archived` / `pinned` and the baseline's merged
 * lists), which are never taken from a slot's own merger — they are
 * composed canonically from every slot's contribution in pairing order
 * (composeMergedWorkspaceFrames). Per-workspace frames (upserts and
 * removes) are slot-local facts and pass as the merger produced them.
 */
export async function* mergedGlobalStreamMulti(deps: MergedGlobalStreamMultiDeps): AsyncGenerator<unknown, void, undefined> {
  const { endpoint, namespace, method, local, pool, signal, recordFailure, log, clock } = deps
  if (signal?.aborted === true) return
  const isWorkspace = endpoint === 'workspace/follow'
  const onDiagnostic = (message: string): void => {
    log?.('client multi merge dropped a frame on %s: %s', endpoint, message)
  }
  const channel = createFrameChannel()
  let alive = true
  const slots = new Map<string, PoolGlobalSlot>()
  const onlineWaiters: (() => void)[] = []
  const flushWaiters = (): void => {
    for (const wake of onlineWaiters.splice(0)) wake()
  }
  const waitAny = async (): Promise<void> => {
    await new Promise<void>((resolve) => {
      onlineWaiters.push(resolve)
    })
  }
  let localSeen = false
  let localBaselineFrame: unknown = undefined
  let localLists = { orderIds: [], archivedIds: [], pinnedIds: [] } as { orderIds: string[]; archivedIds: string[]; pinnedIds: string[] }

  const annotationOf = (client: RelayClient): MergerAnnotation => {
    const state = client.state
    if (state === 'revoked') return 'revoked'
    if (state === 'unpaired') return 'unpaired'
    if (state !== 'online') return 'offline'
    const different = client.compat?.different
    return different !== undefined && different.length > 0 ? 'mismatch' : 'none'
  }
  const workspaceMergerOf = (slot: PoolGlobalSlot): WorkspaceMerger | undefined =>
    slot.kind === 'workspace' ? (slot.merger as WorkspaceMerger) : undefined

  const pushOut = (frames: readonly unknown[]): void => {
    if (frames.length === 0) return
    for (const frame of frames) channel.push(frame)
    if (isWorkspace) {
      const ids = virtualSessionIdsInWorkspaceFrames(frames)
      if (ids.length > 0) deps.summarySync.noteForwardedSessionIds(ids)
    }
  }
  const orderedRemoteParts = (): { slot: PoolGlobalSlot; remote: RemoteWorkspaceContribution }[] => {
    const out: { slot: PoolGlobalSlot; remote: RemoteWorkspaceContribution }[] = []
    if (!isWorkspace) return out
    const included = new Set<string>()
    for (const entry of pool.entries()) {
      if (entry.serverId === undefined) continue
      const slot = slots.get(entry.serverId)
      const merger = slot !== undefined ? workspaceMergerOf(slot) : undefined
      if (slot === undefined || merger === undefined) continue
      included.add(entry.serverId)
      out.push({ slot, remote: merger.parts().remote })
    }
    for (const slot of slots.values()) {
      if (!slot.pausedOffline || included.has(slot.serverId)) continue
      const merger = workspaceMergerOf(slot)
      if (merger === undefined) continue
      included.add(slot.serverId)
      out.push({ slot, remote: merger.parts().remote })
    }
    return out
  }
  const composedFrames = (): { order: unknown; archived: unknown; pinned: unknown } | undefined => {
    if (!localSeen || !isWorkspace) return undefined
    const parts = orderedRemoteParts()
    return composeMergedWorkspaceFrames(localLists, parts.map((part) => part.remote))
  }
  const pushCanonicalTrio = (): void => {
    const composed = composedFrames()
    if (composed !== undefined) pushOut([composed.order, composed.archived, composed.pinned])
  }

  let lastLang: InterceptLang = resolveInterceptLang(deps.lang)
  const informCurrentSession = (): void => {
    const nextLang = resolveInterceptLang(deps.lang)
    if (nextLang !== lastLang) {
      lastLang = nextLang
      if (isWorkspace) {
        let langUpserted = false
        for (const slot of [...slots.values()]) {
          const merger = workspaceMergerOf(slot)
          if (merger === undefined) continue
          const frames = merger.onStatusChanged()
          if (frames.length > 0) {
            pushOut(frames.filter((frame) => isPlainObject(frame) && frame.type === 'upsert'))
            langUpserted = true
          }
        }
        if (langUpserted) pushCanonicalTrio()
      }
    }
    const read = deps.getCurrentSession()
    if (read.kind === 'unavailable') return
    let changed = false
    for (const slot of [...slots.values()]) {
      if (slot.merger.setCurrentSession(read.kind === 'open' ? read.sessionId : undefined).length > 0) changed = true
    }
    if (!changed || !localSeen || !isWorkspace) return
    const parts = orderedRemoteParts()
    pushOut([composeMergedWorkspaceFrames(localLists, parts.map((part) => part.remote)).archived])
  }
  const anyPendingHide = (): boolean => {
    for (const slot of [...slots.values()]) {
      if (slot.merger.hasPendingHide) return true
    }
    return false
  }
  let sessionPoll: unknown = undefined
  const pollCurrentSession = (): void => {
    sessionPoll = undefined
    if (!alive) return
    if (anyPendingHide()) informCurrentSession()
    if (alive && anyPendingHide()) sessionPoll = clock.setTimeout(pollCurrentSession, CURRENT_SESSION_POLL_MS)
  }
  const ensureSessionPoll = (): void => {
    if (sessionPoll === undefined && alive && anyPendingHide()) {
      sessionPoll = clock.setTimeout(pollCurrentSession, CURRENT_SESSION_POLL_MS)
    }
  }

  const removeSlot = (serverId: string, slot: PoolGlobalSlot): void => {
    slots.delete(serverId)
    slot.removed = true
    slot.offState()
    slot.controller?.abort()
    if (slot.inventory !== undefined) {
      slot.inventory.dispose()
      slot.inventory = undefined
    }
    if (!isWorkspace) return
    const merger = slot.merger as WorkspaceMerger
    const gone = merger.onRemoteGone()
    const removes = gone.filter((frame) => isPlainObject(frame) && frame.type === 'remove')
    if (removes.length > 0 && deps.workspaceEpochs !== undefined) {
      deps.workspaceEpochs.set(serverId, (deps.workspaceEpochs.get(serverId) ?? 0) + 1)
    }
    pushOut(removes)
    pushCanonicalTrio()
  }
  const applySlotAnnotation = (slot: PoolGlobalSlot, next: MergerAnnotation): void => {
    if (next === slot.annotation) return
    slot.annotation = next
    slot.merger.setStatus(next)
    if (!isWorkspace) return
    const merger = slot.merger as WorkspaceMerger
    const frames = merger.onStatusChanged()
    if (frames.length > 0) {
      pushOut(frames.filter((frame) => isPlainObject(frame) && frame.type === 'upsert'))
      pushCanonicalTrio()
    }
  }
  const refreshOneViewName = (slot: PoolGlobalSlot, nextName: string): void => {
    slot.viewName = nextName
    slot.merger.retarget({ serverId: slot.serverId, serverName: nextName })
    if (!isWorkspace) return
    const merger = slot.merger as WorkspaceMerger
    const frames = merger.onServerRenamed()
    if (frames.length > 0) {
      pushOut(frames)
      pushCanonicalTrio()
    }
  }
  const refreshViewNames = (): void => {
    for (const entry of pool.entries()) {
      const slot = entry.serverId !== undefined ? slots.get(entry.serverId) : undefined
      if (slot !== undefined && slot.viewName !== entry.displayName) refreshOneViewName(slot, entry.displayName)
    }
  }

  const pauseSlotOffline = (slot: PoolGlobalSlot): void => {
    if (slot.pausedOffline) return
    slot.pausedOffline = true
    slot.offState()
    slot.offState = () => {}
    slot.controller?.abort()
    applySlotAnnotation(slot, 'offline')
    slot.merger.onRemoteDown()
  }
  const subscribeSlotState = (slot: PoolGlobalSlot): void => {
    slot.offState = slot.client.subscribe((state) => {
      try {
        scanSlots()
        if (slot.pausedOffline) return
        if (state === 'unpaired' || state === 'revoked') {
          applySlotAnnotation(slot, annotationOf(slot.client))
          slot.merger.onRemoteDown()
          slot.controller?.abort()
          return
        }
        applySlotAnnotation(slot, annotationOf(slot.client))
        if (state === 'online') refreshViewNames()
      } catch (error) {
        log?.('client multi merge slot state handler failed on %s: %s', slot.serverId, messageOf(error))
      } finally {
        flushWaiters()
      }
    })
  }

  const pumpSlot = async (slot: PoolGlobalSlot): Promise<void> => {
    try {
      while (alive && !slot.removed) {
        if (slot.pausedOffline || slot.client.state !== 'online') {
          await waitAny()
          continue
        }
        const controller = new AbortController()
        slot.controller = controller
        try {
          const stream = slot.client.openStream(namespace, method, {}, controller.signal)
          let served = false
          for await (const frame of stream) {
            if (!alive || slot.removed || slot.pausedOffline || controller.signal.aborted) break
            if (!served) {
              served = true
              slot.reopenDelayMs = REMOTE_REOPEN_FIRST_MS
            }
            informCurrentSession()
            deps.onRemoteFrame?.(slot.serverId, endpoint, frame)
            const out = slot.merger.onRemote(frame)
            if (out.length > 0) {
              if (isWorkspace) {
                pushOut(out.filter((outFrame) => isPlainObject(outFrame) && (outFrame.type === 'upsert' || outFrame.type === 'remove')))
                pushCanonicalTrio()
              } else {
                pushOut(out)
              }
            }
            ensureSessionPoll()
          }
        } catch (error) {
          if (alive && !slot.removed && !slot.pausedOffline && !controller.signal.aborted && signal?.aborted !== true) {
            recordFailure(endpoint, error instanceof RelayError ? error.code : 'internal')
          }
        } finally {
          if (slot.controller === controller) slot.controller = undefined
        }
        if (!alive || slot.removed) return
        slot.merger.onRemoteDown()
        if (!slot.pausedOffline && slot.client.state === 'online') {
          await waitReopen(clock, waitAny, slot.reopenDelayMs)
          slot.reopenDelayMs = Math.min(slot.reopenDelayMs * 2, REMOTE_REOPEN_MAX_MS)
          continue
        }
        await waitAny()
      }
    } catch (error) {
      if (alive) onDiagnostic(`remote leg of ${slot.serverId} stopped: ${messageOf(error)}`)
    }
  }

  const scanSlots = (): void => {
    const seen = new Set<string>()
    for (const entry of pool.entries()) {
      const serverId = entry.serverId
      if (serverId === undefined) continue
      seen.add(serverId)
      const existing = slots.get(serverId)
      if (existing !== undefined) {
        if (existing.pausedOffline || existing.client !== entry.client) {
          existing.offState()
          existing.controller?.abort()
          existing.client = entry.client
          existing.entryId = entry.entryId
          existing.pausedOffline = false
          existing.reopenDelayMs = REMOTE_REOPEN_FIRST_MS
          subscribeSlotState(existing)
          applySlotAnnotation(existing, annotationOf(existing.client))
          if (existing.viewName !== entry.displayName) refreshOneViewName(existing, entry.displayName)
          flushWaiters()
        } else if (existing.viewName !== entry.displayName) {
          refreshOneViewName(existing, entry.displayName)
        }
        continue
      }
      const inventory = isWorkspace && deps.createSessionInventorySlot !== undefined
        ? deps.createSessionInventorySlot(serverId)
        : undefined
      const merger = isWorkspace
        ? createWorkspaceMerger({
            serverId,
            serverName: entry.displayName,
            workspaceEpoch: deps.workspaceEpochs?.get(serverId) ?? 0,
            ...(deps.removedWorkspaceEpochsByServer !== undefined
              ? { removedWorkspaceEpochs: removedWorkspaceEpochsFor(deps.removedWorkspaceEpochsByServer, serverId) }
              : {}),
            onDiagnostic,
            now: clock.now,
            lang: deps.lang,
            ...(inventory !== undefined ? { onKnownSessions: (ids: ReadonlySet<string>) => inventory.replace(ids) } : {}),
          })
        : createControlMerger({ serverId, serverName: entry.displayName, onDiagnostic })
      const slot: PoolGlobalSlot = {
        kind: isWorkspace ? 'workspace' : 'control',
        serverId,
        entryId: entry.entryId,
        client: entry.client,
        merger,
        viewName: entry.displayName,
        controller: undefined,
        offState: () => {},
        annotation: annotationOf(entry.client),
        reopenDelayMs: REMOTE_REOPEN_FIRST_MS,
        removed: false,
        pausedOffline: false,
        inventory,
      }
      merger.setStatus(slot.annotation)
      subscribeSlotState(slot)
      slots.set(serverId, slot)
      if (localBaselineFrame !== undefined) {
        for (const out of slot.merger.onLocal(localBaselineFrame)) void out
      }
      void pumpSlot(slot)
    }
    for (const [serverId, slot] of [...slots]) {
      if (!seen.has(serverId)) {
        if (deps.isServerTransientOffline?.(serverId) === true) pauseSlotOffline(slot)
        else removeSlot(serverId, slot)
      }
    }
  }

  const pushLocalWorkspace = (frame: unknown): void => {
    localLists = localWorkspaceLists(frame, localLists)
    for (const slot of [...slots.values()]) {
      for (const out of slot.merger.onLocal(frame)) void out
    }
    if (!isPlainObject(frame)) {
      pushOut([frame])
      return
    }
    if (frame.type === 'baseline' || frame.type === 'replace') {
      localSeen = true
      localBaselineFrame = frame
      const parts = orderedRemoteParts()
      const remotes = parts.map((part) => part.remote)
      const hasRemote = remotes.some(
        (remote) => remote.orderIds.length + remote.archivedIds.length + remote.pinnedIds.length + remote.workspaces.length > 0,
      )
      if (!hasRemote) {
        pushOut([frame])
        return
      }
      const value = isPlainObject(frame.value) ? frame.value : {}
      const items = Array.isArray(value.items) ? value.items : []
      const composed = composeMergedWorkspaceFrames(localLists, remotes)
      pushOut([
        {
          ...frame,
          value: {
            ...value,
            items: [...composed.workspaces, ...items],
            archivedSessionIds: composed.archived.archivedSessionIds,
            pinnedSessionIds: composed.pinned.pinnedSessionIds,
          },
        },
        ...composed.workspaces.map((workspace) => ({ type: 'upsert', workspace })),
      ])
      return
    }
    const remotes = orderedRemoteParts().map((part) => part.remote)
    if (frame.type === 'order') {
      if (!remotes.some((remote) => remote.orderIds.length > 0)) {
        pushOut([frame])
        return
      }
      pushOut([composeMergedWorkspaceFrames(localLists, remotes).order])
      return
    }
    if (frame.type === 'archived') {
      if (!remotes.some((remote) => remote.archivedIds.length > 0)) {
        pushOut([frame])
        return
      }
      pushOut([composeMergedWorkspaceFrames(localLists, remotes).archived])
      return
    }
    if (frame.type === 'pinned') {
      if (!remotes.some((remote) => remote.pinnedIds.length > 0)) {
        pushOut([frame])
        return
      }
      pushOut([composeMergedWorkspaceFrames(localLists, remotes).pinned])
      return
    }
    pushOut([frame])
  }
  const pushLocalControl = (frame: unknown): void => {
    if (isPlainObject(frame) && frame.type === 'baseline') {
      localSeen = true
      localBaselineFrame = frame
      pushOut([frame])
      for (const slot of [...slots.values()]) {
        for (const out of slot.merger.onLocal(frame)) {
          if (out !== frame) pushOut([out])
        }
      }
      return
    }
    pushOut([frame])
    for (const slot of [...slots.values()]) slot.merger.onLocal(frame)
  }

  const offCurrentSession = deps.watchCurrentSession(informCurrentSession)
  const offUninstall = deps.watchUninstall(() => {
    try {
      const read = deps.getCurrentSession()
      for (const slot of [...slots.values()]) {
        slot.merger.setCurrentSession(read.kind === 'open' ? read.sessionId : undefined)
        applySlotAnnotation(slot, 'unpaired')
        slot.merger.onRemoteDown()
        slot.controller?.abort()
      }
    } catch {
    } finally {
      flushWaiters()
    }
  })
  const offPool = deps.watchPool(() => {
    try {
      scanSlots()
      refreshViewNames()
    } catch (error) {
      log?.('client multi merge pool rescan failed on %s: %s', endpoint, messageOf(error))
    } finally {
      flushWaiters()
    }
  })

  const onExternalAbort = (): void => {
    alive = false
    for (const slot of [...slots.values()]) slot.controller?.abort()
    flushWaiters()
    channel.end()
  }
  if (signal !== undefined) signal.addEventListener('abort', onExternalAbort)

  scanSlots()
  informCurrentSession()

  const localIterator = local[Symbol.asyncIterator]()
  const pumpLocal = async (): Promise<void> => {
    try {
      while (alive) {
        const result = await localIterator.next()
        if (result.done === true) break
        informCurrentSession()
        if (isWorkspace) pushLocalWorkspace(result.value)
        else pushLocalControl(result.value)
        ensureSessionPoll()
      }
    } catch (error) {
      if (alive) channel.fail(error)
      return
    }
    if (!alive) return
    alive = false
    for (const slot of [...slots.values()]) slot.controller?.abort()
    flushWaiters()
    channel.end()
  }

  void pumpLocal()
  try {
    while (true) {
      const result = await channel.next()
      if (result.done === true) break
      yield result.value
    }
  } finally {
    alive = false
    if (sessionPoll !== undefined) clock.clearTimeout(sessionPoll)
    offCurrentSession()
    offUninstall()
    offPool()
    if (signal !== undefined) signal.removeEventListener('abort', onExternalAbort)
    for (const slot of [...slots.values()]) {
      slot.removed = true
      slot.offState()
      slot.controller?.abort()
      slot.inventory?.dispose()
    }
    slots.clear()
    flushWaiters()
    void Promise.resolve(localIterator.return?.(undefined)).catch(() => {})
  }
}

interface MultiSnapshotMerger {
  onLocal(frame: unknown): unknown[]
  onRemote(serverId: string, frame: unknown): unknown[]
  onRemoteGone(serverId: string): unknown[]
}

export interface MultiSnapshotStreamDeps {
  namespace: string
  method: string
  endpoint: string
  createMerger: () => MultiSnapshotMerger
  local: AsyncIterable<unknown>
  singleRelay?: RelayClient
  pool?: RelayPool
  signal: AbortSignal | undefined
  recordFailure: (endpoint: string, code: string) => void
  log?: (format: string, ...args: unknown[]) => void
  clock: RelayClock
  watchUninstall: (fn: () => void) => () => void
  watchPool?: (fn: () => void) => () => void
  isEndpointUnsupported?: (client: RelayClient, endpoint: string) => boolean
  markEndpointUnsupported?: (client: RelayClient, endpoint: string) => void
  clearUnsupported?: (client: RelayClient) => void
}

export async function* mergedMultiSnapshotStream(deps: MultiSnapshotStreamDeps): AsyncGenerator<unknown, void, undefined> {
  const {
    namespace,
    method,
    endpoint,
    createMerger,
    local,
    singleRelay,
    pool,
    signal,
    recordFailure,
    log,
    clock,
    isEndpointUnsupported,
    markEndpointUnsupported,
    clearUnsupported,
  } = deps
  if (signal?.aborted === true) return
  const merger = createMerger()
  const channel = createFrameChannel()
  let alive = true
  const waiters: (() => void)[] = []
  const flushWaiters = (): void => {
    for (const wake of waiters.splice(0)) wake()
  }
  const waitAny = async (): Promise<void> => {
    await new Promise<void>((resolve) => {
      waiters.push(resolve)
    })
  }
  const pushAll = (frames: readonly unknown[]): void => {
    for (const f of frames) channel.push(f)
  }

  type ForgeSlot = {
    serverId: string
    client: RelayClient
    controller: AbortController | undefined
    offState: () => void
    reopenDelayMs: number
    removed: boolean
  }
  const slots = new Map<string, ForgeSlot>()
  let singleServerId: string | undefined = undefined

  const removeSlot = (serverId: string): void => {
    const slot = slots.get(serverId)
    if (slot === undefined) return
    slots.delete(serverId)
    slot.removed = true
    slot.offState()
    slot.controller?.abort()
    pushAll(merger.onRemoteGone(serverId))
  }

  const pumpSlot = async (slot: ForgeSlot): Promise<void> => {
    try {
      while (alive && !slot.removed) {
        if (slot.client.state !== 'online' || isEndpointUnsupported?.(slot.client, endpoint) === true) {
          await waitAny()
          continue
        }
        const controller = new AbortController()
        slot.controller = controller
        let unsupported = false
        try {
          const stream = slot.client.openStream(namespace, method, {}, controller.signal)
          let served = false
          for await (const frame of stream) {
            if (!alive || slot.removed || controller.signal.aborted) break
            if (!served) {
              served = true
              slot.reopenDelayMs = REMOTE_REOPEN_FIRST_MS
            }
            pushAll(merger.onRemote(slot.serverId, frame))
          }
        } catch (error) {
          if (error instanceof RelayError && (error.code === 'forbidden-method' || isEndpointMissingError(error))) {
            markEndpointUnsupported?.(slot.client, endpoint)
            unsupported = true
          } else if (alive && !slot.removed && !controller.signal.aborted && signal?.aborted !== true) {
            recordFailure(endpoint, error instanceof RelayError ? error.code : 'internal')
          }
        } finally {
          if (slot.controller === controller) slot.controller = undefined
        }
        if (!alive || slot.removed) return
        if (unsupported) {
          await waitAny()
          continue
        }
        if (slot.client.state === 'online') {
          await waitReopen(clock, waitAny, slot.reopenDelayMs)
          slot.reopenDelayMs = Math.min(slot.reopenDelayMs * 2, REMOTE_REOPEN_MAX_MS)
          continue
        }
        await waitAny()
      }
    } catch (error) {
      if (alive) log?.('%s remote leg stopped: %s', endpoint, messageOf(error))
    }
  }

  const attachSlot = (serverId: string, client: RelayClient): void => {
    const slot: ForgeSlot = {
      serverId,
      client,
      controller: undefined,
      offState: () => {},
      reopenDelayMs: REMOTE_REOPEN_FIRST_MS,
      removed: false,
    }
    try {
      slot.offState = client.subscribe((state) => {
        try {
          if (state === 'unpaired' || state === 'revoked') {
            clearUnsupported?.(client)
            slot.controller?.abort()
            pushAll(merger.onRemoteGone(serverId))
          } else if (state === 'offline' || state === 'connecting' || state === 'incompatible') {
            clearUnsupported?.(client)
            slot.controller?.abort()
          }
        } finally {
          flushWaiters()
        }
      })
    } catch {
      slot.offState = () => {}
    }
    slots.set(serverId, slot)
    void pumpSlot(slot)
  }

  const scan = (): void => {
    if (pool !== undefined) {
      const seen = new Set<string>()
      for (const entry of pool.entries()) {
        const sid = entry.serverId
        if (sid === undefined) continue
        seen.add(sid)
        const existing = slots.get(sid)
        if (existing !== undefined && existing.client !== entry.client) {
          removeSlot(sid)
        }
        if (!slots.has(sid)) attachSlot(sid, entry.client)
      }
      for (const sid of [...slots.keys()]) {
        if (!seen.has(sid)) removeSlot(sid)
      }
      return
    }
    if (singleRelay !== undefined) {
      const identity = relayIdentityOf(singleRelay)
      if (identity === undefined) return
      if (singleServerId !== undefined && singleServerId !== identity.serverId) {
        removeSlot(singleServerId)
      }
      if (!slots.has(identity.serverId)) {
        singleServerId = identity.serverId
        attachSlot(identity.serverId, singleRelay)
      }
    }
  }

  let offSingleScan: (() => void) | undefined
  if (pool === undefined && singleRelay !== undefined) {
    try {
      offSingleScan = singleRelay.subscribe(() => {
        try { scan() } finally { flushWaiters() }
      })
    } catch {
      offSingleScan = undefined
    }
  }

  const offPool = deps.watchPool?.(() => {
    try { scan() } finally { flushWaiters() }
  })
  const offUninstall = deps.watchUninstall(() => {
    for (const slot of [...slots.values()]) {
      slot.controller?.abort()
      pushAll(merger.onRemoteGone(slot.serverId))
    }
    flushWaiters()
  })
  const onAbort = (): void => {
    alive = false
    for (const slot of [...slots.values()]) slot.controller?.abort()
    flushWaiters()
    channel.end()
  }
  if (signal !== undefined) signal.addEventListener('abort', onAbort)

  scan()

  const localIterator = local[Symbol.asyncIterator]()
  const pumpLocal = async (): Promise<void> => {
    try {
      while (alive) {
        const next = await localIterator.next()
        if (next.done === true) break
        pushAll(merger.onLocal(next.value))
      }
    } catch (error) {
      if (alive) channel.fail(error)
      return
    }
    if (!alive) return
    alive = false
    for (const slot of [...slots.values()]) slot.controller?.abort()
    flushWaiters()
    channel.end()
  }

  void pumpLocal()
  try {
    while (true) {
      const next = await channel.next()
      if (next.done === true) break
      yield next.value
    }
  } finally {
    alive = false
    offSingleScan?.()
    offPool?.()
    offUninstall()
    if (signal !== undefined) signal.removeEventListener('abort', onAbort)
    for (const slot of [...slots.values()]) {
      slot.removed = true
      slot.offState()
      slot.controller?.abort()
    }
    slots.clear()
    flushWaiters()
    void Promise.resolve(localIterator.return?.(undefined)).catch(() => {})
  }
}

interface PoolEventSlot {
  serverId: string
  client: RelayClient
  controller: AbortController | undefined
  offState: () => void
  shownEvents: Set<string>
  reopenDelayMs: number
  removed: boolean
  displayName: string
  notedIdentity: string | undefined
  stateSeen: RelayState | undefined
  statusInFlight: boolean
  statusPending: boolean
  statusDeferred: boolean
}

export interface MergedEventsStreamMultiDeps {
  local: AsyncIterable<unknown>
  pool: RelayPool
  signal: AbortSignal | undefined
  recordFailure: (endpoint: string, code: string) => void
  log: ((format: string, ...args: unknown[]) => void) | undefined
  clock: RelayClock
  summarySync: SessionSummarySync
  getRemoteDefault: (serverId: string) => unknown
  watchPool(fn: () => void): () => void
  isServerTransientOffline?: (serverId: string) => boolean
  onServerSessionsRemoved?: (fn: (serverId: string, virtualIds: readonly string[]) => void) => () => void
  rememberSession?: (virtualId: string) => void
  onSessionStatus?: (serverId: string, sessionId: string, running: boolean) => void
}

export async function* mergedEventsStreamMulti(deps: MergedEventsStreamMultiDeps): AsyncGenerator<unknown, void, undefined> {
  const { local, pool, signal, recordFailure, log, clock } = deps
  if (signal?.aborted === true) return
  const channel = createFrameChannel()
  let alive = true
  const slots = new Map<string, PoolEventSlot>()
  const onlineWaiters: (() => void)[] = []
  const flushWaiters = (): void => {
    for (const wake of onlineWaiters.splice(0)) wake()
  }
  const waitAny = async (): Promise<void> => {
    await new Promise<void>((resolve) => {
      onlineWaiters.push(resolve)
    })
  }
  let localOpened = false
  let deferredRefresh = false
  const pushRefresh = (): void => {
    if (!localOpened) {
      deferredRefresh = true
      return
    }
    channel.push(catalogRefreshFrame())
  }
  const noteSlotIdentity = (slot: PoolEventSlot): void => {
    const key = slot.client.state === 'online' ? `${slot.serverId}\u0000${slot.displayName}` : undefined
    if (key === slot.notedIdentity) return
    slot.notedIdentity = key
    if (key !== undefined) pushRefresh()
  }

  const announced = new Set<string>()
  const askAttempts = new Map<string, number>()
  const askedForGood = new Set<string>()
  const retryAt = new Map<string, number>()
  const pendingOfflineIds = new Set<string>()
  const MAX_ASK_ATTEMPTS = 3
  const ASK_RETRY_FIRST_MS = 2_000
  const ASK_RETRY_SECOND_MS = 10_000
  let retryTimer: unknown = undefined
  let retryTimerAt: number | undefined = undefined
  let midFlightBatches: string[] = []
  const pendingRefreshServers = new Set<string>()
  let askingNow: string[] = []
  let summarySyncInFlight = false
  let deferredSummarySync = false
  const deferredIds = new Set<string>()
  let deferredAllRefresh = false
  const latestLiveStatus = new Map<string, boolean>()
  let statusSeq = 0
  const liveStatusSeq = new Map<string, number>()
  const pendingRemovedIds = new Set<string>()
  const noteSessionSeen = (virtualId: unknown): void => {
    if (typeof virtualId !== 'string' || fromVirtual(virtualId) === undefined) return
    pendingRemovedIds.delete(virtualId)
    deps.rememberSession?.(virtualId)
  }

  const scheduleRetry = (): void => {
    if (!alive || retryAt.size === 0) {
      if (retryTimer !== undefined) {
        clock.clearTimeout(retryTimer)
        retryTimer = undefined
        retryTimerAt = undefined
      }
      return
    }
    const earliest = Math.min(...retryAt.values())
    if (retryTimer !== undefined && retryTimerAt === earliest) return
    if (retryTimer !== undefined) {
      clock.clearTimeout(retryTimer)
      retryTimer = undefined
      retryTimerAt = undefined
    }
    retryTimerAt = earliest
    retryTimer = clock.setTimeout(() => {
      retryTimer = undefined
      retryTimerAt = undefined
      if (!alive) return
      const nowMs = clock.now()
      const due: string[] = []
      for (const [id, at] of retryAt) {
        if (at <= nowMs) {
          retryAt.delete(id)
          due.push(id)
        }
      }
      if (due.length > 0) runSummarySync(due)
      scheduleRetry()
    }, Math.max(0, earliest - clock.now()))
  }
  const runSummarySync = (triggerIds: readonly string[] = [], refreshServerIds: readonly string[] = []): void => {
    if (!alive) return
    const isAllRefresh = triggerIds.length === 0 && refreshServerIds.length === 0
    if (!localOpened) {
      deferredSummarySync = true
      for (const id of triggerIds) deferredIds.add(id)
      if (isAllRefresh) {
        deferredAllRefresh = true
      } else {
        for (const sid of refreshServerIds) pendingRefreshServers.add(sid)
      }
      return
    }
    if (summarySyncInFlight) {
      midFlightBatches.push(...triggerIds)
      if (isAllRefresh) {
        for (const sid of slots.keys()) pendingRefreshServers.add(sid)
      } else {
        for (const sid of refreshServerIds) pendingRefreshServers.add(sid)
      }
      return
    }
    const rounds: { slot: PoolEventSlot; ids: string[] }[] = []
    const ensureRound = (slot: PoolEventSlot): { slot: PoolEventSlot; ids: string[] } => {
      let round = rounds.find((candidate) => candidate.slot === slot)
      if (round === undefined) {
        round = { slot, ids: [] }
        rounds.push(round)
      }
      return round
    }
    if (isAllRefresh) {
      for (const slot of [...slots.values()]) {
        if (slot.client.state === 'online') ensureRound(slot)
      }
    } else {
      for (const sid of new Set(refreshServerIds)) {
        const slot = slots.get(sid)
        if (slot !== undefined && slot.client.state === 'online') ensureRound(slot)
      }
      for (const id of new Set(triggerIds)) {
        const parts = fromVirtual(id)
        if (parts === undefined) continue
        const slot = slots.get(parts.serverId)
        if (slot === undefined || slot.removed) {
          if (
            deps.isServerTransientOffline?.(parts.serverId) === true &&
            !announced.has(id) &&
            !askedForGood.has(id)
          ) {
            pendingOfflineIds.add(id)
          }
          continue
        }
        if (slot.client.state !== 'online') {
          if (!announced.has(id) && !askedForGood.has(id)) pendingOfflineIds.add(id)
          continue
        }
        ensureRound(slot).ids.push(id)
      }
    }
    if (rounds.length === 0) return
    summarySyncInFlight = true
    askingNow = rounds.flatMap((round) => round.ids)
    for (const round of rounds) {
      for (const id of round.ids) askAttempts.set(id, (askAttempts.get(id) ?? 0) + 1)
    }
    void Promise.all(
      rounds.map((round) =>
        round.slot.client
          .invoke('session', 'list', { _request: {} }, undefined)
          .then(
            (value) => ({ round, value, error: undefined as unknown }),
            (error: unknown) => ({ round, value: undefined, error }),
          ),
      ),
    ).then((results) => {
      summarySyncInFlight = false
      if (!alive) return
      askingNow = []
      for (const result of results) {
        if (result.error !== undefined) {
          recordFailure('session/list', result.error instanceof RelayError ? result.error.code : 'internal')
          if (!result.round.slot.removed && slots.get(result.round.slot.serverId) === result.round.slot) {
            if (result.round.slot.client.state === 'online') {
              for (const id of result.round.ids) {
                if (announced.has(id)) {
                  retryAt.delete(id)
                  pendingOfflineIds.delete(id)
                  continue
                }
                const attempts = askAttempts.get(id) ?? 0
                if (attempts >= MAX_ASK_ATTEMPTS) {
                  askedForGood.add(id)
                  pendingOfflineIds.delete(id)
                } else {
                  retryAt.set(id, clock.now() + (attempts <= 1 ? ASK_RETRY_FIRST_MS : ASK_RETRY_SECOND_MS))
                }
              }
            } else {
              for (const id of result.round.ids) {
                if (!announced.has(id) && !askedForGood.has(id)) pendingOfflineIds.add(id)
              }
            }
          } else if (deps.isServerTransientOffline?.(result.round.slot.serverId) === true) {
            for (const id of result.round.ids) {
              if (!announced.has(id) && !askedForGood.has(id)) pendingOfflineIds.add(id)
            }
          }
          continue
        }
        if (result.round.slot.removed || slots.get(result.round.slot.serverId) !== result.round.slot) {
          if (deps.isServerTransientOffline?.(result.round.slot.serverId) === true) {
            for (const id of result.round.ids) {
              if (!announced.has(id) && !askedForGood.has(id)) pendingOfflineIds.add(id)
            }
          }
          continue
        }
        const frames = sessionSummaryAddedFrames(
          result.value,
          result.round.slot.serverId,
          deps.getRemoteDefault(result.round.slot.serverId),
        )
        const returned = new Set<string>()
        for (const frame of frames) {
          const row = (frame as { args: unknown[] }).args[0]
          const rowId = isPlainObject(row) && typeof row.sessionId === 'string' ? row.sessionId : undefined
          if (rowId === undefined) continue
          noteSessionSeen(rowId)
          returned.add(rowId)
          retryAt.delete(rowId)
          pendingOfflineIds.delete(rowId)
          if (announced.has(rowId)) continue
          announced.add(rowId)
          channel.push(frame)
          const liveRunning = latestLiveStatus.get(rowId)
          if (liveRunning !== undefined && liveRunning !== (isPlainObject(row) && row.running === true)) {
            channel.push({ type: 'emit', event: 'api-session/status', args: [rowId, liveRunning] })
          }
        }
        for (const id of result.round.ids) {
          if (returned.has(id)) {
            retryAt.delete(id)
            pendingOfflineIds.delete(id)
            continue
          }
          const attempts = askAttempts.get(id) ?? 0
          if (attempts >= MAX_ASK_ATTEMPTS) {
            askedForGood.add(id)
            pendingOfflineIds.delete(id)
          } else {
            retryAt.set(id, clock.now() + (attempts <= 1 ? ASK_RETRY_FIRST_MS : ASK_RETRY_SECOND_MS))
          }
        }
      }
      scheduleRetry()
      const queued = midFlightBatches
      midFlightBatches = []
      const queuedRefresh = [...pendingRefreshServers]
      pendingRefreshServers.clear()
      const nextQueued = queued.filter((id) => !askedForGood.has(id) && !retryAt.has(id))
      if (nextQueued.length > 0 || queuedRefresh.length > 0) runSummarySync(nextQueued, queuedRefresh)
    })
  }
  const handleForwardedBatch = (ids: readonly string[]): void => {
    if (!ids.some((id) => !announced.has(id) && !askedForGood.has(id) && !retryAt.has(id))) return
    runSummarySync(ids)
  }
  const runStatusSync = (slot: PoolEventSlot): void => {
    if (!alive) return
    if (!localOpened) {
      slot.statusDeferred = true
      return
    }
    if (slot.statusInFlight) {
      slot.statusPending = true
      return
    }
    if (slot.client.state !== 'online') return
    slot.statusInFlight = true
    const startSeq = ++statusSeq
    void slot.client.invoke('session', 'list', { _request: {} }, undefined).then(
      (value) => {
        slot.statusInFlight = false
        if (!alive || slot.removed || slots.get(slot.serverId) !== slot) return
        const rows = isPlainObject(value) && Array.isArray(value.items) ? value.items : []
        for (const row of rows) {
          if (!isPlainObject(row) || typeof row.sessionId !== 'string' || row.sessionId === '') continue
          if ((liveStatusSeq.get(row.sessionId) ?? 0) > startSeq) continue
          const virtualId = toVirtual(slot.serverId, row.sessionId)
          noteSessionSeen(virtualId)
          channel.push({
            type: 'emit',
            event: 'api-session/status',
            args: [virtualId, row.running === true],
          })
        }
        if (slot.statusPending) {
          slot.statusPending = false
          runStatusSync(slot)
        }
      },
      (error: unknown) => {
        slot.statusInFlight = false
        if (!alive) return
        recordFailure('session/list', error instanceof RelayError ? error.code : 'internal')
        if (slot.statusPending) {
          slot.statusPending = false
          runStatusSync(slot)
        }
      },
    )
  }
  const noteFirstOnline = (slot: PoolEventSlot): void => {
    const belongsHere = (id: string): boolean => fromVirtual(id)?.serverId === slot.serverId
    const carryIds = [...new Set([...retryAt.keys(), ...pendingOfflineIds, ...askAttempts.keys()])].filter(
      (id) => belongsHere(id) && !announced.has(id) && !askedForGood.has(id),
    )
    for (const id of [...askedForGood]) {
      if (belongsHere(id)) askedForGood.delete(id)
    }
    for (const id of [...askAttempts.keys()]) {
      if (belongsHere(id)) askAttempts.delete(id)
    }
    for (const id of [...retryAt.keys()]) {
      if (belongsHere(id)) retryAt.delete(id)
    }
    for (const id of [...pendingOfflineIds]) {
      if (belongsHere(id)) pendingOfflineIds.delete(id)
    }
    for (const id of [...latestLiveStatus.keys()]) {
      if (belongsHere(id)) latestLiveStatus.delete(id)
    }
    scheduleRetry()
    runStatusSync(slot)
    runSummarySync(carryIds, [slot.serverId])
  }

  const pumpSlot = async (slot: PoolEventSlot): Promise<void> => {
    try {
      while (alive && !slot.removed) {
        if (slot.client.state !== 'online') {
          await waitAny()
          continue
        }
        const controller = new AbortController()
        slot.controller = controller
        try {
          const stream = slot.client.openStream('$zr', 'events', {}, controller.signal)
          let served = false
          for await (const frame of stream) {
            if (!alive || slot.removed || controller.signal.aborted) break
            if (!served) {
              served = true
              slot.reopenDelayMs = REMOTE_REOPEN_FIRST_MS
            }
            const rewritten = rewriteRemoteEventFrame(frame, slot.serverId)
            if (rewritten === null) continue
            if (
              isPlainObject(rewritten) &&
              rewritten.type === 'emit' &&
              typeof rewritten.event === 'string' &&
              rewritten.event.startsWith('api-session/') &&
              Array.isArray(rewritten.args)
            ) {
              if (
                rewritten.event === 'api-session/added' &&
                isPlainObject(rewritten.args[0]) &&
                typeof rewritten.args[0].sessionId === 'string'
              ) {
                noteSessionSeen(rewritten.args[0].sessionId)
              } else if (rewritten.event !== 'api-session/removed' && typeof rewritten.args[0] === 'string') {
                noteSessionSeen(rewritten.args[0])
              }
            }
            if (isPlainObject(frame) && frame.type === 'emit' && frame.event === 'api-session/status') {
              const rowId = Array.isArray(frame.args) ? frame.args[0] : undefined
              const rawRunning = Array.isArray(frame.args) ? frame.args[1] : undefined
              if (typeof rowId === 'string' && rowId !== '') {
                liveStatusSeq.set(rowId, ++statusSeq)
                if (typeof rawRunning === 'boolean') deps.onSessionStatus?.(slot.serverId, rowId, rawRunning)
              }
              const args = isPlainObject(rewritten) && Array.isArray(rewritten.args) ? rewritten.args : undefined
              const virtualId = args?.[0]
              const running = args?.[1]
              if (typeof virtualId === 'string' && typeof running === 'boolean') {
                latestLiveStatus.set(virtualId, running)
                if (!announced.has(virtualId)) handleForwardedBatch([virtualId])
              }
            }
            const eventId =
              isPlainObject(rewritten) && typeof rewritten.eventId === 'string' ? rewritten.eventId : undefined
            if (eventId !== undefined) {
              if (isPlainObject(frame) && frame.type === 'waterfall') {
                if (slot.shownEvents.has(eventId)) continue
                slot.shownEvents.add(eventId)
              } else if (isPlainObject(frame) && frame.type === 'cancel') {
                slot.shownEvents.delete(eventId)
              }
            }
            channel.push(rewritten)
          }
        } catch (error) {
          if (alive && !slot.removed && !controller.signal.aborted && signal?.aborted !== true) {
            recordFailure('$zr/events', error instanceof RelayError ? error.code : 'internal')
          }
        } finally {
          if (slot.controller === controller) slot.controller = undefined
        }
        for (const eventId of slot.shownEvents) channel.push({ type: 'cancel', eventId })
        slot.shownEvents = new Set()
        if (!alive || slot.removed) return
        if (slot.client.state === 'online') {
          await waitReopen(clock, waitAny, slot.reopenDelayMs)
          slot.reopenDelayMs = Math.min(slot.reopenDelayMs * 2, REMOTE_REOPEN_MAX_MS)
          continue
        }
        await waitAny()
      }
    } catch (error) {
      if (alive) log?.('client events remote leg of %s stopped: %s', slot.serverId, messageOf(error))
    }
  }

  const retireSlot = (serverId: string, slot: PoolEventSlot): void => {
    slots.delete(serverId)
    slot.removed = true
    slot.offState()
    slot.controller?.abort()
    for (const eventId of slot.shownEvents) channel.push({ type: 'cancel', eventId })
    slot.shownEvents.clear()
  }
  const retireServerSessions = (serverId: string, extraVirtualIds: readonly string[]): void => {
    const belongsHere = (id: string): boolean => fromVirtual(id)?.serverId === serverId
    const toRemove = new Set<string>()
    for (const id of extraVirtualIds) {
      if (belongsHere(id)) toRemove.add(id)
    }
    for (const id of [...announced]) {
      if (belongsHere(id)) {
        toRemove.add(id)
        announced.delete(id)
      }
    }
    for (const id of [...askAttempts.keys()]) {
      if (belongsHere(id)) askAttempts.delete(id)
    }
    for (const id of [...askedForGood]) {
      if (belongsHere(id)) askedForGood.delete(id)
    }
    for (const id of [...retryAt.keys()]) {
      if (belongsHere(id)) retryAt.delete(id)
    }
    for (const id of [...pendingOfflineIds]) {
      if (belongsHere(id)) pendingOfflineIds.delete(id)
    }
    for (const id of [...deferredIds]) {
      if (belongsHere(id)) deferredIds.delete(id)
    }
    scheduleRetry()
    for (const id of [...latestLiveStatus.keys()]) {
      if (belongsHere(id)) {
        toRemove.add(id)
        latestLiveStatus.delete(id)
      }
    }
    midFlightBatches = midFlightBatches.filter((id) => !belongsHere(id))
    pendingRefreshServers.delete(serverId)
    askingNow = askingNow.filter((id) => !belongsHere(id))
    if (toRemove.size === 0) return
    if (!localOpened) {
      for (const id of toRemove) pendingRemovedIds.add(id)
      return
    }
    for (const id of toRemove) {
      channel.push({ type: 'emit', event: 'api-session/removed', args: [id] })
    }
  }

  const scanSlots = (): void => {
    const seen = new Set<string>()
    for (const entry of pool.entries()) {
      const serverId = entry.serverId
      if (serverId === undefined) continue
      seen.add(serverId)
      const existing = slots.get(serverId)
      if (existing !== undefined) {
        if (existing.client !== entry.client) {
          retireSlot(serverId, existing)
        } else {
          if (existing.displayName !== entry.displayName) {
            existing.displayName = entry.displayName
            noteSlotIdentity(existing)
          }
          continue
        }
      }
      const slot: PoolEventSlot = {
        serverId,
        client: entry.client,
        controller: undefined,
        offState: () => {},
        shownEvents: new Set(),
        reopenDelayMs: REMOTE_REOPEN_FIRST_MS,
        removed: false,
        displayName: entry.displayName,
        notedIdentity: undefined,
        stateSeen: undefined,
        statusInFlight: false,
        statusPending: false,
        statusDeferred: false,
      }
      slot.offState = slot.client.subscribe((state) => {
        try {
          const firstOnline = state === 'online' && slot.stateSeen !== 'online'
          slot.stateSeen = state
          if (state === 'unpaired' || state === 'revoked') {
            slot.controller?.abort()
            noteSlotIdentity(slot)
            return
          }
          noteSlotIdentity(slot)
          if (state === 'online' && firstOnline) noteFirstOnline(slot)
        } catch (error) {
          log?.('client events merge slot state handler failed on %s: %s', serverId, messageOf(error))
        } finally {
          flushWaiters()
        }
      })
      slots.set(serverId, slot)
      void pumpSlot(slot)
      if (slot.client.state === 'online') {
        slot.stateSeen = 'online'
        noteSlotIdentity(slot)
        noteFirstOnline(slot)
      }
    }
    for (const [serverId, slot] of [...slots]) {
      if (!seen.has(serverId)) {
        retireSlot(serverId, slot)
        if (deps.isServerTransientOffline?.(serverId) === true) {
          for (const [id, running] of [...latestLiveStatus]) {
            if (fromVirtual(id)?.serverId === serverId && running) {
              latestLiveStatus.set(id, false)
              if (localOpened) channel.push({ type: 'emit', event: 'api-session/status', args: [id, false] })
            }
          }
        } else {
          retireServerSessions(serverId, [])
        }
      }
    }
  }

  const offSyncRequest = deps.summarySync.onForwardedSessionIds(handleForwardedBatch)
  const offPool = deps.watchPool(() => {
    try {
      scanSlots()
    } catch (error) {
      log?.('client events merge pool rescan failed: %s', messageOf(error))
    } finally {
      flushWaiters()
    }
  })
  const offServerRemoved = deps.onServerSessionsRemoved?.((serverId, ids) => {
    const slot = slots.get(serverId)
    if (slot !== undefined) retireSlot(serverId, slot)
    retireServerSessions(serverId, ids)
    flushWaiters()
  }) ?? (() => {})

  const onExternalAbort = (): void => {
    alive = false
    for (const slot of [...slots.values()]) slot.controller?.abort()
    flushWaiters()
    channel.end()
  }
  if (signal !== undefined) signal.addEventListener('abort', onExternalAbort)

  scanSlots()

  const localIterator = local[Symbol.asyncIterator]()
  const pumpLocal = async (): Promise<void> => {
    try {
      while (alive) {
        const result = await localIterator.next()
        if (result.done === true) break
        channel.push(result.value)
        if (!localOpened) {
          localOpened = true
          if (pendingRemovedIds.size > 0) {
            for (const id of pendingRemovedIds) {
              channel.push({ type: 'emit', event: 'api-session/removed', args: [id] })
            }
            pendingRemovedIds.clear()
          }
          if (deferredRefresh) {
            deferredRefresh = false
            channel.push(catalogRefreshFrame())
          }
          const pendingBatch = deps.summarySync.consumePendingRequest()
          const deferredBatch = [...deferredIds]
          deferredIds.clear()
          const initialIds = [...new Set([...pendingBatch, ...deferredBatch])]
          const refreshServers = deferredAllRefresh
            ? [...new Set([...slots.keys(), ...pendingRefreshServers])]
            : [...pendingRefreshServers]
          deferredAllRefresh = false
          pendingRefreshServers.clear()
          if (deferredSummarySync || initialIds.length > 0 || refreshServers.length > 0) {
            deferredSummarySync = false
            runSummarySync(initialIds, refreshServers)
          }
          for (const slot of [...slots.values()]) {
            if (slot.statusDeferred) {
              slot.statusDeferred = false
              runStatusSync(slot)
            }
          }
        }
      }
    } catch (error) {
      if (alive) channel.fail(error)
      return
    }
    if (!alive) return
    alive = false
    for (const slot of [...slots.values()]) slot.controller?.abort()
    flushWaiters()
    channel.end()
  }

  void pumpLocal()
  try {
    while (true) {
      const result = await channel.next()
      if (result.done === true) break
      yield result.value
    }
  } finally {
    alive = false
    if (retryTimer !== undefined) {
      clock.clearTimeout(retryTimer)
      retryTimer = undefined
      retryTimerAt = undefined
    }
    offSyncRequest()
    offPool()
    offServerRemoved()
    if (signal !== undefined) signal.removeEventListener('abort', onExternalAbort)
    for (const slot of [...slots.values()]) {
      slot.removed = true
      slot.offState()
      slot.controller?.abort()
    }
    slots.clear()
    flushWaiters()
    void Promise.resolve(localIterator.return?.(undefined)).catch(() => {})
  }
}

/**
 * Install the two own-property wrappers on the raw gateway. Assumes
 * {@link checkGatewayShape} passed (the wiring gates on it) — this function
 * records the verdict but does not re-gate, so it stays usable in tests
 * that install over deliberately odd shapes.
 */
/**
 * P55-2: whether `filePath` lives at or under `cwd` — the /api/file
 * attribution test. Both paths are compared backslash-folded to `/` (a
 * server-Windows cwd meets a server-Windows image path, and the Markdown
 * renderer may hand either separator over), trailing separators of `cwd`
 * are dropped, and the match is exact-or-subpath (`cwd + '/'` prefix — a
 * directory merely PREFIXED by the cwd string is not a match). Windows
 * drive-rooted pairs compare case-insensitively WHOLE (`C:\Users` vs
 * `c:\users` — the drive letter is the visible case hazard, but NTFS is
 * case-insensitive end to end, and a missed match costs a permanently
 * broken image while an over-match needs two same-server cwds differing
 * only by case); everything else stays case-sensitive (POSIX is).
 * Deliberately NOT node:path — the two ends may run on different platforms,
 * so the rule is pure string arithmetic over the server's paths.
 */
