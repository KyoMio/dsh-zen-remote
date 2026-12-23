import { randomBytes } from 'node:crypto'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { withPeer } from '../owner-peer.js'
import { controlProjectionFrame } from '../merge-streams.js'
import { decideStream } from '../relay-access.js'
import {
  createForgeStatesState,
  createWorkspaceFollowState,
  filterControlFrame,
  filterJobListFrame,
  filterSessionStatusFrame,
  filterWorkspaceFrame,
  type ForgeStatesState,
  type SessionReadState,
} from '../relay-filter.js'
import { isPlainObject } from '../plain-object.js'
import {
  MAX_STREAMS_PER_DEVICE,
  MAX_STREAM_UPLINK_BYTES,
  RelayUplinkQueue,
  acquireDeviceSlot,
  releaseDeviceSlot,
  type EventsSubscription,
  type RelayServerContext,
  type RelayUplinkWindow,
} from './context.js'
import {
  ZR_GZIP_MIN_BYTES,
  acceptsZrGzip,
  errorEnvelopeOf,
  evaluateKnownCursor,
  hangUpOf,
  isValidKnownCursor,
  ownerSessionIdOf,
  readBodyOrRespond,
  responseJson,
} from './http-utils.js'
import type { RelayRequestContext, RelayRoute } from './router.js'

type StreamDecision = Extract<ReturnType<typeof decideStream>, { allow: true }>

type WriteLineFn = (
  value: unknown,
  tail?: boolean,
  prepare?: (current: unknown) => unknown | null,
) => Promise<void>

interface StreamWriter {
  writeLine: WriteLineFn
  closeWith(line: Record<string, unknown> | null): void
  isFinished(): boolean
  stopHeartbeat(): void
}

function parseUplinkWindow(raw: unknown): RelayUplinkWindow | undefined {
  if (!isPlainObject(raw)) return undefined
  if (
    typeof raw.maxBytes === 'number' &&
    Number.isSafeInteger(raw.maxBytes) &&
    raw.maxBytes > 0 &&
    typeof raw.frameOverheadBytes === 'number' &&
    Number.isSafeInteger(raw.frameOverheadBytes) &&
    raw.frameOverheadBytes >= 0
  ) {
    return { maxBytes: raw.maxBytes, frameOverheadBytes: raw.frameOverheadBytes }
  }
  return undefined
}

function writeWithBackpressure(res: ServerResponse, outBytes: Buffer): Promise<void> {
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
}

function createNdjsonStreamWriter(
  req: IncomingMessage,
  res: ServerResponse,
  device: string,
  ctx: RelayServerContext,
  isClientGone: () => boolean,
): StreamWriter {
  let finished = false
  const clientAcceptsGzip = acceptsZrGzip(req)
  let writeChain: Promise<void> = Promise.resolve()

  const heartbeat = setInterval(() => {
    if (finished || isClientGone()) return
    const deviceName = ctx.deviceNames.get(device)
    const line = JSON.stringify({
      type: 'ping',
      serverName: ctx.currentServerName(),
      ...(deviceName !== undefined ? { deviceName } : {}),
    })
    res.write(Buffer.from(`${line}\n`, 'utf8'))
  }, ctx.heartbeatMs)
  if (typeof heartbeat.unref === 'function') heartbeat.unref()

  const isClosed = (tail: boolean): boolean => (!tail && finished) || isClientGone() || res.destroyed || res.writableEnded

  const writeLine: WriteLineFn = (value, tail = false, prepare) => {
    const run = writeChain.then(async () => {
      if (isClosed(tail)) return
      let current: unknown = value
      if (prepare !== undefined) {
        const prepared = prepare(current)
        if (prepared === null) return
        current = prepared
      }
      let outBytes = Buffer.from(`${JSON.stringify(current)}\n`, 'utf8')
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
          gzBuf = await ctx.compressFrame(outBytes.subarray(0, outBytes.byteLength - 1))
        } catch {
          gzBuf = undefined
        }
      }
      if (isClosed(tail)) return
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
        if (wrapped.length < outBytes.byteLength) outBytes = Buffer.from(wrapped, 'utf8')
      }
      if (isClosed(tail)) return
      await writeWithBackpressure(res, outBytes)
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
    const onSettled = (): void => {
      res.off('finish', onSettled)
      res.off('close', onSettled)
      if (watchdog !== undefined) {
        clearTimeout(watchdog)
        watchdog = undefined
      }
    }
    if (!isClientGone() && !res.destroyed && !res.writableEnded) {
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
      }, ctx.endDrainTimeoutMs)
      if (typeof watchdog.unref === 'function') watchdog.unref()
    }
    const tailLine = line === null ? Promise.resolve() : writeLine(line, true)
    void tailLine.then(() => {
      if (!isClientGone() && !res.destroyed && !res.writableEnded) res.end()
    })
  }

  return {
    writeLine,
    closeWith,
    isFinished: () => finished,
    stopHeartbeat: () => clearInterval(heartbeat),
  }
}

interface StreamStrategy {
  unsubscribe: () => void
  applyToState?: (frame: unknown) => void
  forgeState?: ForgeStatesState
  prepare?: (current: unknown) => unknown | null
  filterFrame: (frame: unknown) => unknown
}

function createSessionStatusStrategy(
  ctx: RelayServerContext,
  writer: StreamWriter,
  isClientGone: () => boolean,
): StreamStrategy {
  const cache = new Map<string, SessionReadState>()
  const exposed = new Set<string>()

  const prepare = (current: unknown): unknown | null => {
    if (!isPlainObject(current) || current.type !== 'frame' || !isPlainObject(current.frame)) return current
    const frame = current.frame
    if (frame.type === 'changed') {
      if (isPlainObject(frame.state) && typeof frame.state.sessionId === 'string' && !ctx.isAccessible(frame.state.sessionId)) {
        exposed.delete(frame.state.sessionId)
        return null
      }
      return current
    }
    if (frame.type === 'baseline' && Array.isArray(frame.items)) {
      const isItemAccessible = (item: unknown): boolean =>
        isPlainObject(item) && typeof item.sessionId === 'string' && ctx.isAccessible(item.sessionId)
      if (frame.items.every(isItemAccessible)) return current
      const nextItems = frame.items.filter(isItemAccessible)
      for (const item of frame.items) {
        if (isPlainObject(item) && typeof item.sessionId === 'string' && !ctx.isAccessible(item.sessionId)) {
          exposed.delete(item.sessionId)
        }
      }
      return { ...current, frame: { type: 'baseline', items: nextItems } }
    }
    return current
  }

  const filterFrame = (frame: unknown): Record<string, unknown> | null => {
    const out = filterSessionStatusFrame(frame, ctx.isAccessible, cache)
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

  const unsubscribe = ctx.store.subscribe((event) => {
    if ((event.type !== 'shared' && event.type !== 'unshared') || writer.isFinished() || isClientGone()) return
    for (const id of exposed) {
      if (!ctx.isAccessible(id)) {
        exposed.clear()
        const items: SessionReadState[] = []
        for (const state of cache.values()) {
          if (!ctx.isAccessible(state.sessionId)) continue
          exposed.add(state.sessionId)
          items.push(state)
        }
        void writer.writeLine({ type: 'frame', frame: { type: 'baseline', items } }, false, prepare)
        return
      }
    }
    for (const [id, state] of cache) {
      if (!ctx.isAccessible(id) || exposed.has(id)) continue
      exposed.add(id)
      void writer.writeLine({ type: 'frame', frame: { type: 'changed', state } }, false, prepare)
    }
  })

  return { unsubscribe, prepare, filterFrame }
}

function createStreamStrategy(
  ctx: RelayServerContext,
  decision: StreamDecision,
  namespace: string,
  method: string,
  args: Record<string, unknown>,
  eventsSub: EventsSubscription | undefined,
  writer: StreamWriter,
  hangUp: AbortController,
  isClientGone: () => boolean,
): StreamStrategy {
  if (decision.filter === 'workspace') {
    const state = createWorkspaceFollowState()
    const unsubscribe = ctx.store.subscribe((event) => {
      if ((event.type !== 'shared' && event.type !== 'unshared') || writer.isFinished() || isClientGone()) return
      for (const frame of state.onShareChange(event.sessionId, ctx.isAccessible)) {
        void writer.writeLine({ type: 'frame', frame })
      }
    })
    return {
      unsubscribe,
      applyToState: (frame) => state.apply(frame),
      filterFrame: (frame) => filterWorkspaceFrame(frame, ctx.isAccessible),
    }
  }

  if (decision.filter === 'control') {
    const syncProjections = async (sessionId: string): Promise<void> => {
      let result: unknown
      try {
        result = await ctx.gateway.invoke(
          withPeer({ namespace: 'session', method: 'projections', args: { request: { sessionId } }, signal: hangUp.signal }, ctx.options.getPeer),
        )
      } catch {
        return
      }
      if (!isPlainObject(result) || writer.isFinished() || isClientGone() || !ctx.isAccessible(sessionId)) return
      if (typeof result.asOfSeq !== 'number' || !Number.isSafeInteger(result.asOfSeq) || result.asOfSeq < 0) return
      const values = isPlainObject(result.values) ? result.values : {}
      for (const key of Object.keys(values)) {
        void writer.writeLine({ type: 'frame', frame: controlProjectionFrame(sessionId, key, values[key], result.asOfSeq) })
      }
    }
    const unsubscribe = ctx.store.subscribe((event) => {
      if (event.type !== 'shared' || writer.isFinished() || isClientGone()) return
      void syncProjections(event.sessionId)
    })
    return {
      unsubscribe,
      filterFrame: (frame) => filterControlFrame(frame, ctx.isAccessible),
    }
  }

  if (decision.filter === 'forge-states') {
    const forgeState = createForgeStatesState()
    const unsubscribe = ctx.store.subscribe((event) => {
      if ((event.type !== 'shared' && event.type !== 'unshared') || writer.isFinished() || isClientGone()) return
      for (const frame of forgeState.onShareChange(ctx.isAccessible)) {
        void writer.writeLine({ type: 'frame', frame })
      }
    })
    return {
      unsubscribe,
      forgeState,
      filterFrame: (frame) => forgeState.filterUpstreamFrame(frame, ctx.isAccessible),
    }
  }

  if (decision.filter === 'session-status') {
    return createSessionStatusStrategy(ctx, writer, isClientGone)
  }

  if (eventsSub !== undefined) {
    const unsubscribe = ctx.store.subscribe((event) => {
      if (event.type !== 'unshared' || writer.isFinished() || isClientGone()) return
      for (const [eventId, agentId] of [...eventsSub.events]) {
        if (ctx.isAccessible(agentId)) continue
        eventsSub.events.delete(eventId)
        void writer.writeLine({ type: 'frame', frame: { type: 'cancel', eventId: `${eventsSub.token}.${eventId}` } })
      }
    })
    return {
      unsubscribe,
      filterFrame: (frame) => ctx.filterEventsFrame(eventsSub, frame),
    }
  }

  for (const id of decision.sessionIds) ctx.viewers.set(id, (ctx.viewers.get(id) ?? 0) + 1)
  const unsubscribe = ctx.store.subscribe((event) => {
    if (event.type !== 'unshared' || writer.isFinished() || isClientGone()) return
    if (decision.sessionIds.every((id) => ctx.isAccessible(id))) return
    writer.closeWith({
      type: 'error',
      error: {
        code: 'unshared',
        message: `shared session ${event.sessionId} was unshared (${event.reason})`,
        reason: event.reason,
      },
    })
    hangUp.abort()
  })
  return {
    unsubscribe,
    filterFrame:
      namespace === 'job' && method === 'list'
        ? (frame) => filterJobListFrame(frame, ownerSessionIdOf(args))
        : (frame) => frame,
  }
}

async function startForgeCompanion(
  ctx: RelayServerContext,
  forgeState: ForgeStatesState,
  writer: StreamWriter,
  hangUp: AbortController,
  isClientGone: () => boolean,
): Promise<AbortController> {
  const companionAbort = new AbortController()
  if (hangUp.signal.aborted) companionAbort.abort()
  else hangUp.signal.addEventListener('abort', () => companionAbort.abort(), { once: true })
  try {
    const listValue = await ctx.gateway.invoke(
      withPeer({ namespace: 'session', method: 'list', args: { _request: {} }, signal: companionAbort.signal }, ctx.options.getPeer),
    )
    forgeState.seedFromSessionList(listValue)
  } catch {
  }
  void (async () => {
    try {
      const ctrl = await ctx.gateway.stream(
        withPeer({ namespace: 'session', method: 'control', args: {}, signal: companionAbort.signal }, ctx.options.getPeer),
      )
      for await (const cf of ctrl) {
        if (writer.isFinished() || isClientGone() || companionAbort.signal.aborted) break
        for (const out of forgeState.applyControlFrame(cf, ctx.isAccessible)) {
          void writer.writeLine({ type: 'frame', frame: out })
        }
      }
    } catch {
    }
  })()
  return companionAbort
}

async function pumpRelayStreamFrames(params: {
  ctx: RelayServerContext
  namespace: string
  method: string
  args: Record<string, unknown>
  streamKnownCursor: number | undefined
  uplinkQueue: RelayUplinkQueue | undefined
  uplinkWindow: RelayUplinkWindow | undefined
  eventsSub: EventsSubscription | undefined
  strategy: StreamStrategy
  writer: StreamWriter
  hangUp: AbortController
  isClientGone: () => boolean
  onCompanionAbort: (ac: AbortController) => void
}): Promise<void> {
  const { ctx, namespace, method, args, streamKnownCursor, uplinkQueue, uplinkWindow, eventsSub, strategy, writer, hangUp, isClientGone, onCompanionAbort } = params
  if (strategy.forgeState !== undefined) {
    onCompanionAbort(await startForgeCompanion(ctx, strategy.forgeState, writer, hangUp, isClientGone))
  }
  const iterable =
    eventsSub !== undefined
      ? await ctx.openEventsStream(hangUp.signal)
      : await ctx.gateway.stream(
          withPeer(
            {
              namespace,
              method,
              args,
              signal: hangUp.signal,
              ...(uplinkQueue !== undefined ? { uplink: uplinkQueue } : {}),
              ...(uplinkWindow !== undefined ? { uplinkWindow } : {}),
            },
            ctx.options.getPeer,
          ),
        )
  let isFirstFrame = true
  for await (const frame of iterable) {
    if (writer.isFinished() || isClientGone()) break
    if (namespace === 'job' && method === 'list') ctx.rememberJobs(ownerSessionIdOf(args), frame)
    strategy.applyToState?.(frame)
    const filtered = strategy.filterFrame(frame)
    if (filtered === null) continue
    let outFrame: unknown = filtered
    if (isFirstFrame) {
      isFirstFrame = false
      outFrame = applyFirstFrameKnownCursor(filtered, streamKnownCursor)
    }
    await writer.writeLine({ type: 'frame', frame: outFrame }, false, strategy.prepare)
  }
  writer.closeWith({ type: 'end' })
}

function applyFirstFrameKnownCursor(filtered: unknown, streamKnownCursor: number | undefined): unknown {
  if (streamKnownCursor === undefined) return filtered
  const evaluated = evaluateKnownCursor(filtered, streamKnownCursor)
  return evaluated.mode !== 'full' ? { type: 'snapshot-sync', ...evaluated } : filtered
}

async function runAuthorizedStream(
  request: RelayRequestContext,
  decision: StreamDecision,
  namespace: string,
  method: string,
  args: Record<string, unknown>,
  body: Record<string, unknown>,
  streamKnownCursor: number | undefined,
  uplinkWindow: RelayUplinkWindow | undefined,
): Promise<void> {
  const { req, res, device, ctx } = request
  if (namespace === 'job' && method === 'follow') {
    const reqObj = args.request
    const jobId = isPlainObject(reqObj) && typeof reqObj.jobId === 'string' && reqObj.jobId !== '' ? reqObj.jobId : undefined
    const sessionId = decision.sessionIds[0] ?? ''
    if (jobId === undefined || sessionId === '' || !(await ctx.ownsJob(sessionId, jobId, hangUpOf(res)))) {
      responseJson(res, 403, { ok: false, error: { code: 'forbidden' } })
      return
    }
  }

  res.setHeader('Content-Type', 'application/x-ndjson; charset=utf-8')
  res.setHeader('Cache-Control', 'no-store, no-transform')
  res.setHeader('X-Accel-Buffering', 'no')
  res.setHeader('X-Content-Type-Options', 'nosniff')
  res.flushHeaders()

  let clientGone = false
  const hangUp = new AbortController()
  const onClientGone = (): void => {
    if (!res.writableEnded) {
      clientGone = true
      hangUp.abort()
    }
  }
  res.on('close', onClientGone)
  res.on('error', onClientGone)

  const writer = createNdjsonStreamWriter(req, res, device, ctx, () => clientGone)

  let uplinkStreamId: string | undefined
  let uplinkQueue: RelayUplinkQueue | undefined
  if (decision.uplink === true && body.uplink === true) {
    uplinkStreamId = randomBytes(16).toString('hex')
    uplinkQueue = new RelayUplinkQueue(MAX_STREAM_UPLINK_BYTES, () => hangUp.abort())
    ctx.liveUplinkStreams.set(uplinkStreamId, {
      streamId: uplinkStreamId,
      device,
      sessionIds: decision.sessionIds,
      nextSeq: 1,
      queue: uplinkQueue,
      abort: () => hangUp.abort(),
    })
    void writer.writeLine({ type: 'uplink', streamId: uplinkStreamId })
  }

  const eventsSub: EventsSubscription | undefined =
    decision.events === true
      ? { device, token: randomBytes(8).toString('hex'), clientId: undefined, events: new Map() }
      : undefined
  if (eventsSub !== undefined) ctx.liveEventSubscriptions.add(eventsSub)

  const strategy = createStreamStrategy(ctx, decision, namespace, method, args, eventsSub, writer, hangUp, () => clientGone)
  const killThisStream = (): void => {
    hangUp.abort()
    const reason = ctx.serverClosedReason
    writer.closeWith(
      reason === null || reason === ''
        ? { type: 'error', error: { code: 'server-restart' } }
        : { type: 'error', error: { code: 'server-restart', message: reason } },
    )
  }
  ctx.openStreamKills.add(killThisStream)
  ctx.tableUnsubscribers.add(strategy.unsubscribe)

  const firstInaccessible = decision.sessionIds.find((id) => !ctx.isAccessible(id))
  let companionAbort: AbortController | undefined

  try {
    if (ctx.serverClosedReason !== null) {
      killThisStream()
    } else if (firstInaccessible !== undefined) {
      hangUp.abort()
      writer.closeWith({
        type: 'error',
        error: { code: 'unshared', reason: 'manual', message: `shared session ${firstInaccessible} is no longer shared` },
      })
    } else {
      await pumpRelayStreamFrames({
        ctx,
        namespace,
        method,
        args,
        streamKnownCursor,
        uplinkQueue,
        uplinkWindow,
        eventsSub,
        strategy,
        writer,
        hangUp,
        isClientGone: () => clientGone,
        onCompanionAbort: (ac) => {
          companionAbort = ac
        },
      })
    }
  } catch (error) {
    if (hangUp.signal.aborted || clientGone) writer.closeWith(null)
    else writer.closeWith({ type: 'error', error: errorEnvelopeOf(error).error })
  } finally {
    companionAbort?.abort()
    ctx.openStreamKills.delete(killThisStream)
    writer.stopHeartbeat()
    strategy.unsubscribe()
    ctx.tableUnsubscribers.delete(strategy.unsubscribe)
    if (uplinkStreamId !== undefined) ctx.liveUplinkStreams.delete(uplinkStreamId)
    uplinkQueue?.close()
    if (eventsSub !== undefined) {
      ctx.liveEventSubscriptions.delete(eventsSub)
      eventsSub.events.clear()
    }
    res.off('close', onClientGone)
    res.off('error', onClientGone)
    if (decision.filter === undefined) {
      for (const id of decision.sessionIds) releaseDeviceSlot(ctx.viewers, id)
    }
  }
}

export async function handleStream(request: RelayRequestContext): Promise<void> {
  const { req, res, device, ctx } = request
  const body = await readBodyOrRespond(req, res)
  if (body === undefined) return
  const namespace = body.namespace
  const method = body.method
  const args = body.args
  if (typeof namespace !== 'string' || namespace === '' || typeof method !== 'string' || method === '' || !isPlainObject(args)) {
    responseJson(res, 400, { ok: false, error: { code: 'bad-request' } })
    return
  }
  const decision = decideStream(namespace, method, args, ctx.isAccessible)
  if (!decision.allow) {
    responseJson(res, 403, { ok: false, error: { code: decision.reason } })
    return
  }
  const streamKnownCursor =
    namespace === 'session' && method === 'follow' && isValidKnownCursor(body.knownCursor) ? body.knownCursor : undefined
  const uplinkWindow = parseUplinkWindow(body.uplinkWindow)

  if (!acquireDeviceSlot(ctx.streamsByDevice, device, MAX_STREAMS_PER_DEVICE)) {
    responseJson(res, 429, { ok: false, error: { code: 'too-many-streams' } })
    return
  }
  try {
    await runAuthorizedStream(request, decision, namespace, method, args, body, streamKnownCursor, uplinkWindow)
  } finally {
    releaseDeviceSlot(ctx.streamsByDevice, device)
  }
}

export function createStreamRoutes(): readonly RelayRoute[] {
  return [{ method: 'POST', path: '/v1/stream', handler: handleStream }]
}
