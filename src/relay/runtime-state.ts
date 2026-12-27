import { isPlainObject } from '../plain-object.js'
import type { ShareStore } from '../share-store.js'

/**
 * The duplex uplink's buffering ceiling (TA-1): how many bytes of
 * not-yet-consumed uplink frames one live stream may hold — the same budget
 * the host's own stream inbox applies (`DEFAULT_STREAM_INBOX_BYTES`), so a
 * stalled terminal consumer backs up at exactly the point the local session
 * would have. Past it the `/v1/stream-uplink` route answers 413
 * `uplink-overflow` and the stream is aborted.
 */
export const MAX_STREAM_UPLINK_BYTES = 262_144

const MAX_INVOKES_PER_DEVICE = 32
const JOB_CACHE_LIMIT = 1024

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

export interface ActiveUplinkStream {
  streamId: string
  device: string
  sessionIds: readonly string[]
  nextSeq: number
  queue: RelayUplinkQueue
  abort: () => void
}

export interface EventsSubscription {
  device: string
  token: string
  clientId: string | undefined
  events: Map<string, string>
}

/**
 * Explicit runtime state container for cross-subdomain relay state and
 * shutdown lifecycle cleanup. Single-subdomain concurrency maps live inside
 * their owning sub-handlers instead of here.
 */
export class RelayRuntimeState {
  readonly viewers = new Map<string, number>()
  readonly deviceNames = new Map<string, string>()
  readonly liveEventSubscriptions = new Set<EventsSubscription>()
  readonly liveUplinkStreams = new Map<string, ActiveUplinkStream>()
  readonly recentJobs = new Map<string, Map<string, string | undefined>>()
  readonly tableUnsubscribers = new Set<() => void>()
  readonly openStreamKills = new Set<() => void>()
  readonly invokesByDevice = new Map<string, number>()
  private serverClosedReason: string | null = null

  constructor(store: ShareStore) {
    this.tableUnsubscribers.add(
      store.subscribe((event) => {
        if (event.type === 'unshared') this.recentJobs.delete(event.sessionId)
      }),
    )
  }

  getServerClosedReason(): string | null {
    return this.serverClosedReason
  }

  viewerCount(sessionId: string): number {
    return this.viewers.get(sessionId) ?? 0
  }

  acquireInvokeSlot(device: string): (() => void) | null {
    if ((this.invokesByDevice.get(device) ?? 0) >= MAX_INVOKES_PER_DEVICE) return null
    this.invokesByDevice.set(device, (this.invokesByDevice.get(device) ?? 0) + 1)
    let released = false
    return () => {
      if (released) return
      released = true
      const remaining = (this.invokesByDevice.get(device) ?? 1) - 1
      if (remaining <= 0) this.invokesByDevice.delete(device)
      else this.invokesByDevice.set(device, remaining)
    }
  }

  rememberJobs(sessionId: string, frame: unknown): void {
    if (!isPlainObject(frame) || frame.type !== 'rows' || !Array.isArray(frame.jobs)) return
    const jobs = new Map<string, string | undefined>()
    for (const job of frame.jobs) {
      if (jobs.size >= JOB_CACHE_LIMIT) break
      if (isPlainObject(job) && typeof job.id === 'string' && job.id !== '') {
        jobs.set(job.id, typeof job.owner === 'string' ? job.owner : undefined)
      }
    }
    this.recentJobs.set(sessionId, jobs)
  }

  closeAll(reason: string): void {
    for (const detach of [...this.tableUnsubscribers]) detach()
    this.tableUnsubscribers.clear()
    for (const sub of this.liveEventSubscriptions) {
      sub.clientId = undefined
      sub.events.clear()
    }
    this.liveEventSubscriptions.clear()
    for (const entry of this.liveUplinkStreams.values()) entry.queue.close()
    this.liveUplinkStreams.clear()
    this.serverClosedReason = typeof reason === 'string' ? reason : ''
    for (const kill of [...this.openStreamKills]) kill()
    this.openStreamKills.clear()
  }
}
