import { withPeer } from '../owner-peer.js'
import type { ShareStore } from '../share-store.js'
import { createDeferredRewindTracker, type DeferredRewindTracker } from '../share-ops.js'
import type { ServerPluginEntry, BridgeRegistry } from '../plugin-bridge.js'
import type { PluginTunnelRoutes } from '../plugin-tunnel.js'
import type { PluginLoopback } from '../plugin-loopback.js'
import type { NormalizedAdapter } from '../plugin-adapter-core.js'
import { MAX_INVOKE_BODY_BYTES, MAX_UPLOAD_BYTES } from '../upload-limits.js'
import { isPlainObject } from '../plain-object.js'
import { DRAIN_DEADLINE_MS, DRAIN_SLACK_BYTES, gzipAsync } from './http-utils.js'

export const MAX_STREAM_UPLINK_BYTES = 262_144
export const MAX_STREAMS_PER_DEVICE = 32
export const MAX_INVOKES_PER_DEVICE = 32
export const MAX_UPLOADS_PER_DEVICE = 8
export const MAX_PLUGIN_REQUESTS_PER_DEVICE = 8
export const MAX_SNAPSHOTS_PER_DEVICE = 2
export const MAX_SNAPSHOTS_GLOBAL = 3

const EVENT_REGISTRY_LIMIT = 500
const DEFAULT_HEARTBEAT_MS = 15_000
const DEFAULT_END_DRAIN_TIMEOUT_MS = 5_000
const JOB_CACHE_LIMIT = 1024

export interface RelayUplinkWindow {
  maxBytes: number
  frameOverheadBytes: number
}

export interface RelayGateway {
  invoke(call: { namespace: string; method: string; args: unknown; signal?: AbortSignal; peer?: unknown }): Promise<unknown>
  stream(call: {
    namespace: string
    method: string
    args: unknown
    signal?: AbortSignal
    peer?: unknown
    uplink?: AsyncIterable<unknown>
    uplinkWindow?: RelayUplinkWindow
  }): Promise<AsyncIterable<unknown>>
  wireStream?: {
    open(endpoint: string, payload: unknown, uplink: unknown, peer: unknown, signal: AbortSignal | undefined): unknown
  }
  dispatchRpc?(
    endpoint: string,
    payload: unknown,
    signal: AbortSignal | undefined,
    peer: unknown,
  ): Promise<unknown>
}

export interface RelayServerInfo {
  serverId: string
  serverName: () => string
  dshVersion: string
  fingerprints?: () => Record<string, string> | Promise<Record<string, string>>
  plugins?: (device?: string) => Record<string, ServerPluginEntry>
}

export interface RelayPluginBridgeOptions {
  registry: BridgeRegistry
  getConsent: (device?: string) => Record<string, boolean>
  loopback: PluginLoopback
  tunnel?: PluginTunnelRoutes
  adapters?: readonly NormalizedAdapter[]
}

export interface RelayHandlerOptions {
  secret: string
  store: ShareStore
  gateway: RelayGateway
  serverInfo: RelayServerInfo
  parentOf?: (id: string) => string | undefined
  deferredRewinds?: DeferredRewindTracker
  hasRewind?: () => boolean
  getAllowRemoteEnvironments?: () => boolean
  getApiFetch?: () => ((request: Request) => Promise<Response>) | undefined
  getPeer?: () => unknown
  heartbeatMs?: number
  endDrainTimeoutMs?: number
  uploadCapBytes?: number
  maxInvokeBodyBytes?: number
  drainDeadlineMs?: number
  drainSlackBytes?: number
  compressFrame?: (input: Buffer) => Promise<Buffer>
  pluginBridge?: RelayPluginBridgeOptions
}

export class RelayUplinkQueue {
  private readonly items: Array<{ value: unknown; bytes: number }> = []
  private bufferedBytes = 0
  private ended = false
  private closed = false
  private failure: Error | undefined
  private waiter: (() => void) | undefined

  constructor(
    private readonly maxBytes: number,
    private readonly onFail: () => void,
  ) {}

  push(value: unknown, frameBytes: number): 'ok' | 'after-end' | 'overflow' {
    if (this.closed || this.failure !== undefined) return 'ok'
    if (this.ended) {
      this.failure = new Error('uplink frame arrived after end')
      this.wake()
      this.onFail()
      return 'after-end'
    }
    if (this.bufferedBytes + frameBytes > this.maxBytes) {
      this.failure = new Error('uplink buffer overflow')
      this.wake()
      this.onFail()
      return 'overflow'
    }
    this.items.push({ value, bytes: frameBytes })
    this.bufferedBytes += frameBytes
    this.wake()
    return 'ok'
  }

  end(): void {
    if (this.ended) return
    this.ended = true
    this.wake()
  }

  close(): void {
    if (this.closed) return
    this.closed = true
    this.items.length = 0
    this.bufferedBytes = 0
    this.wake()
  }

  private wake(): void {
    const wake = this.waiter
    this.waiter = undefined
    wake?.()
  }

  [Symbol.asyncIterator](): AsyncIterator<unknown> {
    return {
      next: () => this.next(),
      return: () => {
        this.close()
        return Promise.resolve({ value: undefined, done: true })
      },
    }
  }

  private async next(): Promise<IteratorResult<unknown>> {
    while (true) {
      if (this.closed) return { value: undefined, done: true }
      const entry = this.items.shift()
      if (entry !== undefined) {
        this.bufferedBytes -= entry.bytes
        return { value: entry.value, done: false }
      }
      if (this.failure !== undefined) throw this.failure
      if (this.ended) return { value: undefined, done: true }
      await new Promise<void>((resolve) => {
        this.waiter = resolve
      })
    }
  }
}

export interface EventsSubscription {
  device: string
  token: string
  clientId: string | undefined
  events: Map<string, string>
}

export interface ActiveUplinkStream {
  streamId: string
  device: string
  sessionIds: readonly string[]
  nextSeq: number
  queue: RelayUplinkQueue
  abort: () => void
}

function isEventId(value: unknown): value is string {
  return typeof value === 'string' && value !== ''
}

interface ForwardableWaterfallFrame extends Record<string, unknown> {
  type: 'waterfall'
  event: string
  eventId: string
  agentId: string
  request: Record<string, unknown>
}

interface ForwardableCancelFrame extends Record<string, unknown> {
  type: 'cancel'
  eventId: string
}

interface ForwardableSessionEmit {
  sessionId: string
  buildFrame: () => { type: 'emit'; event: string; args: unknown[] }
}

function parseForwardableSessionEmit(frame: Record<string, unknown>): ForwardableSessionEmit | null {
  if (
    Reflect.ownKeys(frame).length !== 3 ||
    !['type', 'event', 'args'].every((key) => Object.hasOwn(frame, key)) ||
    !Array.isArray(frame.args)
  ) {
    return null
  }
  const event = frame.event
  const args = frame.args
  if (event === 'goal/activation-changed') {
    if (args.length !== 1 || !isPlainObject(args[0])) return null
    const payload = args[0]
    const sessionId = payload.sessionId
    if (!isEventId(sessionId)) return null
    const keys = Reflect.ownKeys(payload)
    const hasGoal = Object.hasOwn(payload, 'goal')
    if (keys.length !== (hasGoal ? 2 : 1)) return null
    if (hasGoal && !isPlainObject(payload.goal)) return null
    const goal = hasGoal ? { ...(payload.goal as Record<string, unknown>) } : undefined
    return {
      sessionId,
      buildFrame: () => ({
        type: 'emit',
        event,
        args: [hasGoal ? { sessionId, goal } : { sessionId }],
      }),
    }
  }
  if (args.length !== 2 || !isEventId(args[0])) return null
  const sessionId = args[0]
  const value = args[1]
  const valid =
    event === 'api-session/status'
      ? typeof value === 'boolean'
      : event === 'api-session/activity'
        ? typeof value === 'number' && Number.isFinite(value)
        : event === 'api-session/error'
          ? typeof value === 'string'
          : event === 'agent-preset/selected'
            ? isEventId(value)
            : false
  if (!valid || typeof event !== 'string') return null
  return {
    sessionId,
    buildFrame: () => ({ type: 'emit', event, args: [sessionId, value] }),
  }
}

function isForwardableWaterfall(frame: Record<string, unknown>): frame is ForwardableWaterfallFrame {
  return (
    Reflect.ownKeys(frame).length === 5 &&
    ['type', 'event', 'eventId', 'agentId', 'request'].every((key) => Object.hasOwn(frame, key)) &&
    isEventId(frame.event) &&
    isEventId(frame.eventId) &&
    isEventId(frame.agentId) &&
    isPlainObject(frame.request) &&
    !Object.hasOwn(frame.request, 'agent') &&
    !Object.hasOwn(frame.request, 'signal')
  )
}

function isForwardableCancel(frame: Record<string, unknown>): frame is ForwardableCancelFrame {
  return (
    Reflect.ownKeys(frame).length === 2 &&
    Object.hasOwn(frame, 'type') &&
    Object.hasOwn(frame, 'eventId') &&
    isEventId(frame.eventId)
  )
}

function rememberEvent(sub: EventsSubscription, eventId: string, agentId: string): void {
  if (sub.events.size >= EVENT_REGISTRY_LIMIT) {
    const oldest = sub.events.keys().next().value
    if (oldest !== undefined) sub.events.delete(oldest)
  }
  sub.events.set(eventId, agentId)
}

export function acquireDeviceSlot(counter: Map<string, number>, device: string, limit: number): boolean {
  const current = counter.get(device) ?? 0
  if (current >= limit) return false
  counter.set(device, current + 1)
  return true
}

export function releaseDeviceSlot(counter: Map<string, number>, device: string): void {
  const remaining = (counter.get(device) ?? 1) - 1
  if (remaining <= 0) counter.delete(device)
  else counter.set(device, remaining)
}

/**
 * Explicit runtime context shared across all Relay server routes, replacing
 * the implicit closure state of `createRelayHandler`.
 */
export interface RelayServerContext {
  readonly options: RelayHandlerOptions
  readonly secret: string
  readonly store: ShareStore
  readonly gateway: RelayGateway
  readonly serverInfo: RelayServerInfo
  readonly heartbeatMs: number
  readonly endDrainTimeoutMs: number
  readonly uploadCapBytes: number
  readonly maxInvokeBodyBytes: number
  readonly drainDeadlineMs: number
  readonly drainSlackBytes: number
  readonly parentOf: (id: string) => string | undefined
  readonly deferredRewinds: DeferredRewindTracker
  readonly compressFrame: (input: Buffer) => Promise<Buffer>
  readonly viewers: Map<string, number>
  readonly streamsByDevice: Map<string, number>
  readonly invokesByDevice: Map<string, number>
  readonly uploadsByDevice: Map<string, number>
  readonly pluginsByDevice: Map<string, number>
  readonly snapshotsByDevice: Map<string, number>
  activeSnapshotsTotal: number
  readonly deviceNames: Map<string, string>
  readonly liveEventSubscriptions: Set<EventsSubscription>
  readonly liveUplinkStreams: Map<string, ActiveUplinkStream>
  readonly recentJobs: Map<string, Map<string, string | undefined>>
  readonly tableUnsubscribers: Set<() => void>
  readonly openStreamKills: Set<() => void>
  serverClosedReason: string | null
  isAccessible(sessionId: string): boolean
  currentServerName(): string
  rememberJobs(sessionId: string, frame: unknown): void
  ownsJob(sessionId: string, jobId: string, signal: AbortSignal): Promise<boolean>
  workspaceExists(workspaceId: string, signal: AbortSignal): Promise<boolean>
  openEventsStream(signal: AbortSignal): Promise<AsyncIterable<unknown>>
  filterEventsFrame(sub: EventsSubscription, frame: unknown): unknown
  viewerCount(sessionId: string): number
  closeAll(reason: string): void
}

export function createRelayServerContext(options: RelayHandlerOptions): RelayServerContext {
  const { secret, store, gateway, serverInfo } = options
  const parentOf = options.parentOf ?? (() => undefined)
  const isAccessible = (sessionId: string): boolean => store.isAccessible(sessionId, parentOf)

  let cachedServerName: string | undefined
  let cachedServerNameAt = 0

  const viewers = new Map<string, number>()
  const streamsByDevice = new Map<string, number>()
  const invokesByDevice = new Map<string, number>()
  const uploadsByDevice = new Map<string, number>()
  const pluginsByDevice = new Map<string, number>()
  const snapshotsByDevice = new Map<string, number>()
  const deviceNames = new Map<string, string>()
  const liveEventSubscriptions = new Set<EventsSubscription>()
  const liveUplinkStreams = new Map<string, ActiveUplinkStream>()
  const recentJobs = new Map<string, Map<string, string | undefined>>()
  const tableUnsubscribers = new Set<() => void>()
  const openStreamKills = new Set<() => void>()

  tableUnsubscribers.add(
    store.subscribe((event) => {
      if (event.type === 'unshared') recentJobs.delete(event.sessionId)
    }),
  )

  const ctx: RelayServerContext = {
    options,
    secret,
    store,
    gateway,
    serverInfo,
    heartbeatMs: options.heartbeatMs ?? DEFAULT_HEARTBEAT_MS,
    endDrainTimeoutMs: options.endDrainTimeoutMs ?? DEFAULT_END_DRAIN_TIMEOUT_MS,
    uploadCapBytes: options.uploadCapBytes ?? MAX_UPLOAD_BYTES,
    maxInvokeBodyBytes: options.maxInvokeBodyBytes ?? MAX_INVOKE_BODY_BYTES,
    drainDeadlineMs: options.drainDeadlineMs ?? DRAIN_DEADLINE_MS,
    drainSlackBytes: options.drainSlackBytes ?? DRAIN_SLACK_BYTES,
    parentOf,
    deferredRewinds: options.deferredRewinds ?? createDeferredRewindTracker(),
    compressFrame: options.compressFrame ?? ((input: Buffer) => gzipAsync(input, { level: 1 })),
    viewers,
    streamsByDevice,
    invokesByDevice,
    uploadsByDevice,
    pluginsByDevice,
    snapshotsByDevice,
    activeSnapshotsTotal: 0,
    deviceNames,
    liveEventSubscriptions,
    liveUplinkStreams,
    recentJobs,
    tableUnsubscribers,
    openStreamKills,
    serverClosedReason: null,

    isAccessible,

    currentServerName(): string {
      const now = Date.now()
      if (cachedServerName === undefined || now - cachedServerNameAt >= 1_000) {
        cachedServerName = serverInfo.serverName()
        cachedServerNameAt = now
      }
      return cachedServerName
    },

    rememberJobs(sessionId: string, frame: unknown): void {
      if (!isPlainObject(frame) || frame.type !== 'rows' || !Array.isArray(frame.jobs)) return
      const jobs = new Map<string, string | undefined>()
      for (const job of frame.jobs) {
        if (jobs.size >= JOB_CACHE_LIMIT) break
        if (isPlainObject(job) && typeof job.id === 'string' && job.id !== '') {
          jobs.set(job.id, typeof job.owner === 'string' ? job.owner : undefined)
        }
      }
      recentJobs.set(sessionId, jobs)
    },

    async ownsJob(sessionId: string, jobId: string, signal: AbortSignal): Promise<boolean> {
      const cached = recentJobs.get(sessionId)
      if (cached !== undefined && cached.has(jobId)) return cached.get(jobId) === sessionId
      try {
        const iterable = await gateway.stream(
          withPeer({ namespace: 'job', method: 'list', args: { request: { sessionId } }, signal }, options.getPeer),
        )
        for await (const frame of iterable) {
          ctx.rememberJobs(sessionId, frame)
          const jobs = recentJobs.get(sessionId)
          return jobs !== undefined && jobs.has(jobId) && jobs.get(jobId) === sessionId
        }
        return false
      } catch {
        return false
      }
    },

    async workspaceExists(workspaceId: string, signal: AbortSignal): Promise<boolean> {
      try {
        const iterable = await gateway.stream(
          withPeer({ namespace: 'workspace', method: 'follow', args: {}, signal }, options.getPeer),
        )
        for await (const frame of iterable) {
          if (!isPlainObject(frame) || frame.type !== 'baseline') return false
          const value = isPlainObject(frame.value) ? frame.value : undefined
          const items = value !== undefined && Array.isArray(value.items) ? value.items : []
          return items.some((item) => isPlainObject(item) && item.workspaceId === workspaceId)
        }
        return false
      } catch {
        return false
      }
    },

    async openEventsStream(signal: AbortSignal): Promise<AsyncIterable<unknown>> {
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
        options.getPeer?.(),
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
    },

    filterEventsFrame(sub: EventsSubscription, frame: unknown): unknown {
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
        if (parsed === null || !isAccessible(parsed.sessionId)) return null
        return parsed.buildFrame()
      }
      return null
    },

    viewerCount(sessionId: string): number {
      return viewers.get(sessionId) ?? 0
    },

    closeAll(reason: string): void {
      for (const detach of [...tableUnsubscribers]) detach()
      tableUnsubscribers.clear()
      for (const sub of liveEventSubscriptions) {
        sub.clientId = undefined
        sub.events.clear()
      }
      liveEventSubscriptions.clear()
      for (const entry of liveUplinkStreams.values()) entry.queue.close()
      liveUplinkStreams.clear()
      ctx.serverClosedReason = typeof reason === 'string' ? reason : ''
      for (const kill of [...openStreamKills]) kill()
      openStreamKills.clear()
    },
  }

  return ctx
}
