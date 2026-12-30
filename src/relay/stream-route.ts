import { randomBytes } from 'node:crypto'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { isEndpointMissingError } from '../catalog-compat.js'
import { normalizeLegacySearchItem } from '../merge-streams.js'
import { withPeer } from '../owner-peer.js'
import { isPlainObject } from '../plain-object.js'
import { decideStream } from '../relay-access.js'
import {
  createForgeStatesState,
  createWorkspaceFollowState,
  filterControlFrame,
  filterJobListFrame,
  filterSessionSearchStreamFrame,
  filterSessionStatusFrame,
  filterWorkspaceFrame,
  type ForgeStatesState,
  type SessionReadState,
} from '../relay-filter.js'
import {
  buildCatalogInvalidationFrame,
  isForwardableCancel,
  isForwardableWaterfall,
  isHostCatalogInvalidationEmit,
  parseForwardableSessionEmit,
} from '../shared/events-forward-guard.js'
import type { ShareStore } from '../share-store.js'
import {
  acceptsZrGzip,
  errorEnvelopeOf,
  evaluateKnownCursor,
  hangUpOf,
  headerValue,
  isValidKnownCursor,
  ZR_GZIP_MIN_BYTES,
  type RelayGateway,
  type RelaySubHandler,
  type RelayUplinkWindow,
} from './http-helpers.js'
import {
  gatewayWorkspaceFilesStyle,
  isArgumentsInvalidError,
  wireStyleOfWorkspaceFilesArgs,
  type WorkspaceFilesWireStyle,
} from './invoke-route.js'
import {
  MAX_STREAM_UPLINK_BYTES,
  RelayUplinkQueue,
  type EventsSubscription,
  type RelayRuntimeState,
} from './runtime-state.js'

const MAX_STREAMS_PER_DEVICE = 32
const EVENT_REGISTRY_LIMIT = 500

function ownerSessionIdOf(args: unknown): string {
  const request = isPlainObject(args) ? args.request : undefined
  return isPlainObject(request) && typeof request.sessionId === 'string' ? request.sessionId : ''
}

async function* streamWithZeroFrameFallback(
  openPrimary: () => Promise<AsyncIterable<unknown>>,
  shouldFallback: (error: unknown) => boolean,
  openFallback: (error: unknown) => Promise<AsyncIterable<unknown>>,
): AsyncGenerator<unknown> {
  let yielded = false
  let primaryError: unknown
  try {
    const primary = await openPrimary()
    for await (const frame of primary) {
      yielded = true
      yield frame
    }
    return
  } catch (error) {
    if (yielded || !shouldFallback(error)) throw error
    primaryError = error
  }
  const fallback = await openFallback(primaryError)
  for await (const frame of fallback) {
    yield frame
  }
}

function parseUplinkWindow(candidate: unknown): RelayUplinkWindow | undefined {
  if (!isPlainObject(candidate)) return undefined
  if (
    typeof candidate.maxBytes === 'number' &&
    Number.isSafeInteger(candidate.maxBytes) &&
    candidate.maxBytes > 0 &&
    typeof candidate.frameOverheadBytes === 'number' &&
    Number.isSafeInteger(candidate.frameOverheadBytes) &&
    candidate.frameOverheadBytes >= 0
  ) {
    return { maxBytes: candidate.maxBytes, frameOverheadBytes: candidate.frameOverheadBytes }
  }
  return undefined
}

function rememberEvent(sub: EventsSubscription, eventId: string, agentId: string): void {
  if (sub.events.size >= EVENT_REGISTRY_LIMIT) {
    const oldest = sub.events.keys().next().value
    if (oldest !== undefined) sub.events.delete(oldest)
  }
  sub.events.set(eventId, agentId)
}

function filterEventsFrame(
  sub: EventsSubscription,
  frame: unknown,
  isAccessible: (sessionId: string) => boolean,
): unknown {
  if (!isPlainObject(frame)) return null
  if (frame.type === 'ready') {
    if (typeof frame.clientId === 'string' && frame.clientId !== '') sub.clientId = frame.clientId
    return { type: 'ready' }
  }
  if (frame.type === 'waterfall') {
    if (!isForwardableWaterfall(frame) || !isAccessible(frame.agentId)) return null
    rememberEvent(sub, frame.eventId, frame.agentId)
    return { ...frame, eventId: `${sub.token}.${frame.eventId}` }
  }
  if (frame.type === 'cancel') {
    if (!isForwardableCancel(frame) || !sub.events.has(frame.eventId)) return null
    sub.events.delete(frame.eventId)
    return { ...frame, eventId: `${sub.token}.${frame.eventId}` }
  }
  if (frame.type === 'emit') {
    const parsed = parseForwardableSessionEmit(frame)
    if (parsed !== null) {
      return isAccessible(parsed.sessionId) ? parsed.buildFrame() : null
    }
    if (isHostCatalogInvalidationEmit(frame)) return buildCatalogInvalidationFrame()
    return null
  }
  return null
}

export interface StreamRouteHandlerOptions {
  readonly prefix: string
  readonly store: ShareStore
  readonly gateway: RelayGateway
  readonly serverName: () => string
  readonly state: Pick<
    RelayRuntimeState,
    | 'viewers'
    | 'deviceNames'
    | 'liveEventSubscriptions'
    | 'liveUplinkStreams'
    | 'tableUnsubscribers'
    | 'openStreamKills'
    | 'getServerClosedReason'
    | 'rememberJobs'
  >
  readonly isAccessible: (sessionId: string) => boolean
  readonly getPeer?: () => unknown
  readonly heartbeatMs: number
  readonly endDrainTimeoutMs: number
  readonly compressFrame: (input: Buffer) => Promise<Buffer>
  readonly ownsJob: (sessionId: string, jobId: string, signal: AbortSignal) => Promise<boolean>
  readonly resolveAltWorkspaceFilesArgs: (
    method: string,
    args: unknown,
    signal: AbortSignal,
  ) => Promise<unknown | undefined>
  readonly resolveArchivedSessionIds: (signal: AbortSignal) => Promise<Set<string>>
  readonly readBody: (req: IncomingMessage, res: ServerResponse) => Promise<Record<string, unknown> | undefined>
  readonly sendJson: (res: ServerResponse, status: number, body: unknown) => void
}

export function createStreamRouteHandler(options: StreamRouteHandlerOptions): RelaySubHandler {
  const {
    prefix,
    store,
    gateway,
    serverName,
    state,
    isAccessible,
    getPeer,
    heartbeatMs,
    endDrainTimeoutMs,
    compressFrame,
    ownsJob,
    resolveAltWorkspaceFilesArgs,
    resolveArchivedSessionIds,
    readBody,
    sendJson,
  } = options

  const streamsByDevice = new Map<string, number>()
  let cachedServerName: string | undefined
  let cachedServerNameAt = 0

  function currentServerName(): string {
    const now = Date.now()
    if (cachedServerName === undefined || now - cachedServerNameAt >= 1_000) {
      cachedServerName = serverName()
      cachedServerNameAt = now
    }
    return cachedServerName
  }

  async function openEventsStream(signal: AbortSignal): Promise<AsyncIterable<unknown>> {
    const open = gateway.wireStream?.open
    if (typeof open !== 'function') {
      throw Object.assign(new Error('forwarded Remote event source is unavailable'), {
        code: 'gateway/service-unavailable',
      })
    }
    const opened = (await (open as (this: unknown, ...openArgs: unknown[]) => unknown).call(
      gateway.wireStream,
      '$events',
      { args: {} },
      undefined,
      getPeer?.(),
      signal,
    )) as unknown
    if (
      opened === null ||
      typeof opened !== 'object' ||
      typeof (opened as Record<symbol, unknown>)[Symbol.asyncIterator] !== 'function'
    ) {
      throw Object.assign(new Error('forwarded Remote event stream did not open'), {
        code: 'gateway/service-unavailable',
      })
    }
    return opened as AsyncIterable<unknown>
  }

  function trackWorkspaceFilesStyleOnSuccess(
    openStream: () => Promise<AsyncIterable<unknown>>,
    style: WorkspaceFilesWireStyle | undefined,
  ): () => Promise<AsyncIterable<unknown>> {
    return async () => {
      const iterable = await openStream()
      if (style === undefined) return iterable
      const prevStyle = gatewayWorkspaceFilesStyle.get(gateway)
      gatewayWorkspaceFilesStyle.set(gateway, style)
      return (async function* () {
        let yielded = false
        try {
          for await (const frame of iterable) {
            yielded = true
            yield frame
          }
        } catch (error) {
          if (!yielded && isArgumentsInvalidError(error)) {
            if (prevStyle === undefined) gatewayWorkspaceFilesStyle.delete(gateway)
            else gatewayWorkspaceFilesStyle.set(gateway, prevStyle)
          }
          throw error
        }
      })()
    }
  }

  async function openWorkspaceFilesChangesStream(
    args: unknown,
    signal: AbortSignal,
  ): Promise<AsyncIterable<unknown>> {
    const incomingStyle = wireStyleOfWorkspaceFilesArgs('changes', args)
    const knownStyle = gatewayWorkspaceFilesStyle.get(gateway)
    const openChanges = (streamArgs: unknown): Promise<AsyncIterable<unknown>> =>
      gateway.stream(withPeer({ namespace: 'workspaceFiles', method: 'changes', args: streamArgs, signal }, getPeer))

    if (knownStyle !== undefined && incomingStyle !== undefined && knownStyle !== incomingStyle) {
      const preTranslated = await resolveAltWorkspaceFilesArgs('changes', args, signal)
      if (preTranslated === undefined) return openChanges(args)
      return streamWithZeroFrameFallback(
        () => openChanges(preTranslated),
        isArgumentsInvalidError,
        trackWorkspaceFilesStyleOnSuccess(() => openChanges(args), incomingStyle),
      )
    }
    return streamWithZeroFrameFallback(
      () => openChanges(args),
      isArgumentsInvalidError,
      async (primaryError) => {
        const altArgs = await resolveAltWorkspaceFilesArgs('changes', args, signal)
        if (altArgs === undefined) throw primaryError
        const altStyle = wireStyleOfWorkspaceFilesArgs('changes', altArgs)
        return trackWorkspaceFilesStyleOnSuccess(() => openChanges(altArgs), altStyle)()
      },
    )
  }

  function openSessionSearchStream(args: unknown, signal: AbortSignal): Promise<AsyncIterable<unknown>> {
    return Promise.resolve(
      streamWithZeroFrameFallback(
        () => gateway.stream(withPeer({ namespace: 'session', method: 'searchStream', args, signal }, getPeer)),
        isEndpointMissingError,
        async () => {
          async function* fallbackFromUnary(): AsyncGenerator<unknown> {
            const request = isPlainObject(args) && isPlainObject(args.request) ? args.request : {}
            const archivedMode: 'exclude' | 'include' | 'only' =
              request.archived === 'include' || request.archived === 'only' ? request.archived : 'exclude'
            const query = typeof request.query === 'string' ? request.query : ''
            const seenSet = new Set(
              Array.isArray(request.seen)
                ? request.seen.filter((id): id is string => typeof id === 'string')
                : [],
            )
            const archivedSet =
              archivedMode === 'include' ? undefined : await resolveArchivedSessionIds(signal)
            const value = await gateway.invoke(
              withPeer({ namespace: 'session', method: 'search', args: { request: { query } }, signal }, getPeer),
            )
            const rawItems = isPlainObject(value) && Array.isArray(value.items) ? value.items : []
            const items: Record<string, unknown>[] = []
            for (const item of rawItems) {
              if (!isPlainObject(item) || typeof item.sessionId !== 'string' || item.sessionId === '') continue
              if (seenSet.has(item.sessionId)) continue
              if (archivedMode === 'exclude' && archivedSet!.has(item.sessionId)) continue
              if (archivedMode === 'only' && !archivedSet!.has(item.sessionId)) continue
              items.push(normalizeLegacySearchItem(item))
            }
            if (items.length > 0) yield { type: 'matches', items }
            const hasMore = isPlainObject(value) ? Boolean(value.hasMore) : false
            yield { type: 'done', hasMore, available: true, complete: true }
          }
          return fallbackFromUnary()
        },
      ),
    )
  }

  async function handleStream(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const body = await readBody(req, res)
    if (body === undefined) return
    const namespace = body.namespace
    const method = body.method
    const args = body.args
    if (
      typeof namespace !== 'string' ||
      namespace === '' ||
      typeof method !== 'string' ||
      method === '' ||
      !isPlainObject(args)
    ) {
      sendJson(res, 400, { ok: false, error: { code: 'bad-request' } })
      return
    }
    const decision = decideStream(namespace, method, args, isAccessible)
    const streamKnownCursor =
      namespace === 'session' && method === 'follow' && isValidKnownCursor(body.knownCursor)
        ? body.knownCursor
        : undefined
    if (!decision.allow) {
      sendJson(res, 403, { ok: false, error: { code: decision.reason } })
      return
    }
    const uplinkWindow = parseUplinkWindow(body.uplinkWindow)
    const device = headerValue(req, 'x-zen-remote-device') ?? ''
    if ((streamsByDevice.get(device) ?? 0) >= MAX_STREAMS_PER_DEVICE) {
      sendJson(res, 429, { ok: false, error: { code: 'too-many-streams' } })
      return
    }
    streamsByDevice.set(device, (streamsByDevice.get(device) ?? 0) + 1)

    try {
      if (namespace === 'job' && method === 'follow') {
        const request = isPlainObject(args.request) ? args.request : undefined
        const jobId =
          request !== undefined && typeof request.jobId === 'string' && request.jobId !== ''
            ? request.jobId
            : undefined
        const sessionId = decision.sessionIds[0] ?? ''
        if (jobId === undefined || sessionId === '' || !(await ownsJob(sessionId, jobId, hangUpOf(res)))) {
          sendJson(res, 403, { ok: false, error: { code: 'forbidden' } })
          return
        }
      }

      res.setHeader('Content-Type', 'application/x-ndjson; charset=utf-8')
      res.setHeader('Cache-Control', 'no-store, no-transform')
      res.setHeader('X-Accel-Buffering', 'no')
      res.setHeader('X-Content-Type-Options', 'nosniff')
      res.flushHeaders()

      let clientGone = false
      let finished = false
      const hangUp = new AbortController()
      const onClientGone = (): void => {
        if (!res.writableEnded) {
          clientGone = true
          hangUp.abort()
        }
      }
      res.on('close', onClientGone)
      res.on('error', onClientGone)

      const heartbeat = setInterval(() => {
        if (!finished && !clientGone) {
          const deviceName = state.deviceNames.get(device)
          const line = JSON.stringify({
            type: 'ping',
            serverName: currentServerName(),
            ...(deviceName !== undefined ? { deviceName } : {}),
          })
          res.write(Buffer.from(`${line}\n`, 'utf8'))
        }
      }, heartbeatMs)
      if (typeof heartbeat.unref === 'function') heartbeat.unref()

      const clientAcceptsGzip = acceptsZrGzip(req)
      let writeChain: Promise<void> = Promise.resolve()
      const writeLine = (
        value: unknown,
        tail = false,
        prepare?: (current: unknown) => unknown | null,
      ): Promise<void> => {
        const run = writeChain.then(async () => {
          if ((!tail && finished) || clientGone || res.destroyed || res.writableEnded) return
          let current: unknown = value
          if (prepare !== undefined) {
            const prepared = prepare(current)
            if (prepared === null) return
            current = prepared
          }
          const lineText = JSON.stringify(current)
          let outBytes = Buffer.from(`${lineText}\n`, 'utf8')
          let gzBuf: Buffer | undefined
          let didAsyncWork = false
          if (
            clientAcceptsGzip &&
            !tail &&
            outBytes.byteLength - 1 >= ZR_GZIP_MIN_BYTES &&
            isPlainObject(current) &&
            current.type === 'frame'
          ) {
            didAsyncWork = true
            try {
              gzBuf = await compressFrame(outBytes.subarray(0, outBytes.byteLength - 1))
            } catch {
              gzBuf = undefined
            }
          }
          if ((!tail && finished) || clientGone || res.destroyed || res.writableEnded) return
          if (didAsyncWork && prepare !== undefined) {
            const rechecked = prepare(current)
            if (rechecked === null) return
            if (rechecked !== current) {
              gzBuf = undefined
              outBytes = Buffer.from(`${JSON.stringify(rechecked)}\n`, 'utf8')
            }
          }
          if (gzBuf !== undefined) {
            const wrapped = `${JSON.stringify({ type: 'gz', b64: gzBuf.toString('base64') })}\n`
            if (wrapped.length < outBytes.byteLength) {
              outBytes = Buffer.from(wrapped, 'utf8')
            }
          }
          if ((!tail && finished) || clientGone || res.destroyed || res.writableEnded) return
          return new Promise<void>((resolve) => {
            if (res.write(outBytes)) {
              resolve()
              return
            }
            let settle = (): void => {}
            const onDrain = (): void => settle()
            const onClose = (): void => settle()
            settle = (): void => {
              res.off('drain', onDrain)
              res.off('close', onClose)
              resolve()
            }
            res.on('drain', onDrain)
            res.on('close', onClose)
          })
        })
        writeChain = run.then(
          () => undefined,
          () => undefined,
        )
        return run
      }

      const closeWith = (line: Record<string, unknown> | null): void => {
        if (finished) return
        finished = true
        clearInterval(heartbeat)
        let watchdog: ReturnType<typeof setTimeout> | undefined
        const stopWatchdog = (): void => {
          res.off('finish', onSettled)
          res.off('close', onSettled)
          if (watchdog !== undefined) {
            clearTimeout(watchdog)
            watchdog = undefined
          }
        }
        const onSettled = (): void => {
          stopWatchdog()
        }
        if (!clientGone && !res.destroyed && !res.writableEnded) {
          res.once('finish', onSettled)
          res.once('close', onSettled)
          watchdog = setTimeout(() => {
            watchdog = undefined
            res.off('finish', onSettled)
            res.off('close', onSettled)
            try {
              res.destroy()
            } catch {
            }
          }, endDrainTimeoutMs)
          if (typeof watchdog.unref === 'function') watchdog.unref()
        }
        const tailLine = line === null ? Promise.resolve() : writeLine(line, true)
        void tailLine.then(() => {
          if (!clientGone && !res.destroyed && !res.writableEnded) res.end()
        })
      }

      let uplinkStreamId: string | undefined
      let uplinkQueue: RelayUplinkQueue | undefined
      if (decision.uplink === true && body.uplink === true) {
        uplinkStreamId = randomBytes(16).toString('hex')
        uplinkQueue = new RelayUplinkQueue(MAX_STREAM_UPLINK_BYTES, () => hangUp.abort())
        state.liveUplinkStreams.set(uplinkStreamId, {
          streamId: uplinkStreamId,
          device,
          sessionIds: decision.sessionIds,
          nextSeq: 1,
          queue: uplinkQueue,
          abort: () => hangUp.abort(),
        })
        void writeLine({ type: 'uplink', streamId: uplinkStreamId })
      }

      const eventsSub: EventsSubscription | undefined =
        decision.events === true
          ? { device, token: randomBytes(8).toString('hex'), clientId: undefined, events: new Map() }
          : undefined
      if (eventsSub !== undefined) state.liveEventSubscriptions.add(eventsSub)

      let unsubscribe = (): void => {}
      let applyToState: ((frame: unknown) => void) | undefined
      let forgeState: ForgeStatesState | undefined
      let sessionStatusFilter: ((frame: unknown) => Record<string, unknown> | null) | undefined
      let sessionStatusPrepare: ((current: unknown) => unknown | null) | undefined
      let sessionSearchPrepare: ((current: unknown) => unknown | null) | undefined
      let companionAbort: AbortController | undefined

      if (decision.filter === 'workspace') {
        const wsState = createWorkspaceFollowState()
        applyToState = (frame) => wsState.apply(frame)
        unsubscribe = store.subscribe((event) => {
          if (event.type !== 'shared' && event.type !== 'unshared') return
          if (finished || clientGone) return
          for (const frame of wsState.onShareChange(event.sessionId, isAccessible)) {
            void writeLine({ type: 'frame', frame })
          }
        })
      } else if (decision.filter === 'control') {
        const syncProjections = async (sessionId: string): Promise<void> => {
          let result: unknown
          try {
            result = await gateway.invoke(
              withPeer(
                {
                  namespace: 'session',
                  method: 'projections',
                  args: { request: { sessionId } },
                  signal: hangUp.signal,
                },
                getPeer,
              ),
            )
          } catch {
            return
          }
          if (!isPlainObject(result) || finished || clientGone || !isAccessible(sessionId)) return
          if (typeof result.asOfSeq !== 'number' || !Number.isSafeInteger(result.asOfSeq) || result.asOfSeq < 0) return
          const values = isPlainObject(result.values) ? result.values : {}
          const seq = result.asOfSeq
          const keys = Object.keys(values)
          if (keys.length === 0) return
          void writeLine({
            type: 'frame',
            frame: {
              type: 'projection',
              sessionId,
              seq,
              changes: keys.map((key) => ({ key, val: values[key] })),
            },
          })
        }
        unsubscribe = store.subscribe((event) => {
          if (event.type !== 'shared' || finished || clientGone) return
          void syncProjections(event.sessionId)
        })
      } else if (decision.filter === 'forge-states') {
        const fsState = createForgeStatesState()
        forgeState = fsState
        unsubscribe = store.subscribe((event) => {
          if (event.type !== 'shared' && event.type !== 'unshared') return
          if (finished || clientGone) return
          for (const frame of fsState.onShareChange(isAccessible)) {
            void writeLine({ type: 'frame', frame })
          }
        })
      } else if (decision.filter === 'session-status') {
        const cache = new Map<string, SessionReadState>()
        const exposed = new Set<string>()
        sessionStatusPrepare = (current) => {
          if (!isPlainObject(current) || current.type !== 'frame' || !isPlainObject(current.frame)) return current
          const frame = current.frame
          if (frame.type === 'changed') {
            if (
              isPlainObject(frame.state) &&
              typeof frame.state.sessionId === 'string' &&
              !isAccessible(frame.state.sessionId)
            ) {
              exposed.delete(frame.state.sessionId)
              return null
            }
            return current
          }
          if (frame.type === 'baseline' && Array.isArray(frame.items)) {
            const allAccessible = frame.items.every(
              (item) => isPlainObject(item) && typeof item.sessionId === 'string' && isAccessible(item.sessionId),
            )
            if (allAccessible) return current
            const nextItems = frame.items.filter(
              (item) => isPlainObject(item) && typeof item.sessionId === 'string' && isAccessible(item.sessionId),
            )
            for (const item of frame.items) {
              if (isPlainObject(item) && typeof item.sessionId === 'string' && !isAccessible(item.sessionId)) {
                exposed.delete(item.sessionId)
              }
            }
            return { ...current, frame: { type: 'baseline', items: nextItems } }
          }
          return current
        }
        sessionStatusFilter = (frame) => {
          const out = filterSessionStatusFrame(frame, isAccessible, cache)
          if (out === undefined) return null
          if (out.type === 'baseline' && Array.isArray(out.items)) {
            exposed.clear()
            for (const item of out.items) {
              if (isPlainObject(item) && typeof item.sessionId === 'string') exposed.add(item.sessionId)
            }
          } else if (out.type === 'changed' && isPlainObject(out.state) && typeof out.state.sessionId === 'string') {
            exposed.add(out.state.sessionId)
          }
          return out
        }
        unsubscribe = store.subscribe((event) => {
          if (event.type !== 'shared' && event.type !== 'unshared') return
          if (finished || clientGone) return
          for (const id of exposed) {
            if (!isAccessible(id)) {
              exposed.clear()
              const items: SessionReadState[] = []
              for (const itemState of cache.values()) {
                if (!isAccessible(itemState.sessionId)) continue
                exposed.add(itemState.sessionId)
                items.push(itemState)
              }
              void writeLine({ type: 'frame', frame: { type: 'baseline', items } }, false, sessionStatusPrepare)
              return
            }
          }
          for (const [id, itemState] of cache) {
            if (!isAccessible(id) || exposed.has(id)) continue
            exposed.add(id)
            void writeLine({ type: 'frame', frame: { type: 'changed', state: itemState } }, false, sessionStatusPrepare)
          }
        })
      } else if (decision.filter === 'session-search') {
        sessionSearchPrepare = (current) => {
          if (!isPlainObject(current) || current.type !== 'frame' || !isPlainObject(current.frame)) return current
          const frame = current.frame
          if (frame.type !== 'matches' || !Array.isArray(frame.items)) return current
          const allAccessible = frame.items.every(
            (item) =>
              isPlainObject(item) &&
              typeof item.sessionId === 'string' &&
              item.sessionId !== '' &&
              isAccessible(item.sessionId),
          )
          if (allAccessible) return current
          const filtered = filterSessionSearchStreamFrame(frame, isAccessible)
          if (filtered === null) return null
          return { ...current, frame: filtered }
        }
      } else if (eventsSub !== undefined) {
        unsubscribe = store.subscribe((event) => {
          if (event.type !== 'unshared' || finished || clientGone) return
          for (const [eventId, agentId] of [...eventsSub.events]) {
            if (isAccessible(agentId)) continue
            eventsSub.events.delete(eventId)
            void writeLine({
              type: 'frame',
              frame: { type: 'cancel', eventId: `${eventsSub.token}.${eventId}` },
            })
          }
        })
      } else if (decision.filter === undefined) {
        for (const id of decision.sessionIds) state.viewers.set(id, (state.viewers.get(id) ?? 0) + 1)
        unsubscribe = store.subscribe((event) => {
          if (event.type !== 'unshared' || finished || clientGone) return
          if (decision.sessionIds.every((id) => isAccessible(id))) return
          closeWith({
            type: 'error',
            error: {
              code: 'unshared',
              message: `shared session ${event.sessionId} was unshared (${event.reason})`,
              reason: event.reason,
            },
          })
          hangUp.abort()
        })
      }

      const filterFrame: (frame: unknown) => unknown =
        eventsSub !== undefined
          ? (frame) => filterEventsFrame(eventsSub, frame, isAccessible)
          : decision.filter === 'workspace'
            ? (frame) => filterWorkspaceFrame(frame, isAccessible)
            : decision.filter === 'control'
              ? (frame) => filterControlFrame(frame, isAccessible)
              : decision.filter === 'forge-states'
                ? (frame) => forgeState!.filterUpstreamFrame(frame, isAccessible)
                : decision.filter === 'session-status'
                  ? (frame) => sessionStatusFilter!(frame)
                  : decision.filter === 'session-search'
                    ? (frame) => filterSessionSearchStreamFrame(frame, isAccessible)
                    : namespace === 'job' && method === 'list'
                      ? (frame) => filterJobListFrame(frame, ownerSessionIdOf(args))
                      : (frame) => frame

      const killThisStream = (): void => {
        hangUp.abort()
        const reason = state.getServerClosedReason()
        closeWith(
          reason === null || reason === ''
            ? { type: 'error', error: { code: 'server-restart' } }
            : { type: 'error', error: { code: 'server-restart', message: reason } },
        )
      }
      state.openStreamKills.add(killThisStream)
      state.tableUnsubscribers.add(unsubscribe)

      const firstInaccessible = decision.sessionIds.find((id) => !isAccessible(id))
      const restartReason = state.getServerClosedReason()

      try {
        if (restartReason !== null) {
          killThisStream()
        } else if (firstInaccessible !== undefined) {
          hangUp.abort()
          closeWith({
            type: 'error',
            error: {
              code: 'unshared',
              reason: 'manual',
              message: `shared session ${firstInaccessible} is no longer shared`,
            },
          })
        } else {
          if (forgeState !== undefined) {
            companionAbort = new AbortController()
            if (hangUp.signal.aborted) companionAbort.abort()
            else hangUp.signal.addEventListener('abort', () => companionAbort?.abort(), { once: true })
            try {
              const listValue = await gateway.invoke(
                withPeer(
                  {
                    namespace: 'session',
                    method: 'list',
                    args: { _request: {} },
                    signal: companionAbort.signal,
                  },
                  getPeer,
                ),
              )
              forgeState.seedFromSessionList(listValue)
            } catch {
            }
            void (async () => {
              try {
                const ctrl = await gateway.stream(
                  withPeer(
                    {
                      namespace: 'session',
                      method: 'control',
                      args: {},
                      signal: companionAbort!.signal,
                    },
                    getPeer,
                  ),
                )
                for await (const cf of ctrl) {
                  if (finished || clientGone || companionAbort!.signal.aborted) break
                  for (const out of forgeState!.applyControlFrame(cf, isAccessible)) {
                    void writeLine({ type: 'frame', frame: out })
                  }
                }
              } catch {
              }
            })()
          }

          const iterable =
            eventsSub !== undefined
              ? await openEventsStream(hangUp.signal)
              : namespace === 'workspaceFiles' && method === 'changes'
                ? await openWorkspaceFilesChangesStream(args, hangUp.signal)
                : namespace === 'session' && method === 'searchStream'
                  ? await openSessionSearchStream(args, hangUp.signal)
                  : await gateway.stream(
                      withPeer(
                        {
                          namespace,
                          method,
                          args,
                          signal: hangUp.signal,
                          ...(uplinkQueue !== undefined ? { uplink: uplinkQueue } : {}),
                          ...(uplinkWindow !== undefined ? { uplinkWindow } : {}),
                        },
                        getPeer,
                      ),
                    )

          const framePrepare = sessionStatusPrepare ?? sessionSearchPrepare
          let isFirstFrame = true
          for await (const frame of iterable) {
            if (finished || clientGone) break
            if (namespace === 'job' && method === 'list') state.rememberJobs(ownerSessionIdOf(args), frame)
            applyToState?.(frame)
            const filtered = filterFrame(frame)
            if (filtered === null) continue
            let outFrame = filtered
            if (isFirstFrame) {
              isFirstFrame = false
              if (streamKnownCursor !== undefined) {
                const evaluated = evaluateKnownCursor(filtered, streamKnownCursor)
                if (evaluated.mode !== 'full') {
                  outFrame = { type: 'snapshot-sync', ...evaluated }
                }
              }
            }
            await writeLine({ type: 'frame', frame: outFrame }, false, framePrepare)
          }
          closeWith({ type: 'end' })
        }
      } catch (error) {
        if (hangUp.signal.aborted || clientGone) {
          closeWith(null)
        } else {
          closeWith({ type: 'error', error: errorEnvelopeOf(error).error })
        }
      } finally {
        companionAbort?.abort()
        state.openStreamKills.delete(killThisStream)
        clearInterval(heartbeat)
        unsubscribe()
        state.tableUnsubscribers.delete(unsubscribe)
        if (uplinkStreamId !== undefined) state.liveUplinkStreams.delete(uplinkStreamId)
        uplinkQueue?.close()
        if (eventsSub !== undefined) {
          state.liveEventSubscriptions.delete(eventsSub)
          eventsSub.events.clear()
        }
        res.off('close', onClientGone)
        res.off('error', onClientGone)
        if (decision.filter === undefined) {
          for (const id of decision.sessionIds) {
            const remaining = (state.viewers.get(id) ?? 1) - 1
            if (remaining <= 0) state.viewers.delete(id)
            else state.viewers.set(id, remaining)
          }
        }
      }
    } finally {
      const remaining = (streamsByDevice.get(device) ?? 1) - 1
      if (remaining <= 0) streamsByDevice.delete(device)
      else streamsByDevice.set(device, remaining)
    }
  }

  return function handleStreamRoute(req, res, pathname): Promise<void> | false {
    if (req.method !== 'POST' || pathname !== `${prefix}/v1/stream`) return false
    return handleStream(req, res)
  }
}
