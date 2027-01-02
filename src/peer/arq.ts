/**
 * Peer-gateway ARQ (PG-7, tasks/peer-gateway/PG-7.md): a lightweight
 * reliable ordered stream running on top of the ≤1200B sealed frames of
 * `./wire.js`. Pure state machine — no I/O, no third-party deps; every
 * outgoing byte leaves through the `sendFrame` callback and every
 * incoming byte enters through `handleFrame`.
 *
 * Each bidirectional logical stream is identified by `streamId`
 * (uint32 ≥ 1; 0 is reserved for the punch layer's PING/PONG). The
 * session sits on ONE frame-sending interface
 * `(frameType, streamId, payload, ack) => void` that both physical
 * paths share — UDP direct and the gateway WS relay seal the same
 * frames — so when the physical path swaps mid-flight, unacked
 * fragments retransmit over the new path and the byte stream never
 * notices. That is why `sendFrame` is read at every (re)transmit:
 * swapping the property is the hot-switch.
 *
 * Wire layout inside one frame payload:
 *
 *     [flags:1B][streamSeq:4B BE][data…]      DATA  (≤ 5 + 1151 = 1156B)
 *     [bitmap:8B]                             SACK  (bit i = cumAck + i seen)
 *
 * `flags` bit 0 is FIN. Reliability: the receiver caches out-of-order
 * fragments, delivers them in strict streamSeq order and answers every
 * DATA with a SACK whose header `ack` is the cumulative progress (next
 * expected seq — everything below is confirmed) plus a 64-bit selective
 * bitmap for the buffered gaps. Senders keep ≤ windowSize (default 64)
 * unacked fragments in flight — `write()` returns a backpressure
 * Promise that resolves only once every fragment of that write is
 * confirmed — and each in-flight fragment carries an RTO timer
 * (default 120ms, ×2 exponential backoff, 1000ms cap). FIN half-closes
 * the stream (merged onto the last queued fragment when one exists, a
 * dedicated zero-length fragment otherwise); RST aborts; `closeAll()`
 * clears every timer and rejects every pending write.
 *
 * Admission is bounded (256KiB/stream, 4MiB/session, 128 live streams by
 * default). Large callers use tryWrite + waitWritable in bounded pieces;
 * write still confirms delivery, but rejects rather than queues over budget.
 * RST payload 1 requests an ACK, 2 acknowledges; empty remains legacy RST.
 * DATA with no cumulative progress and RST retries expire after 30s; idle
 * streams have no deadline. Retired IDs never reopen in this session.
 * Final ACKs are cached for 60s (4096 reserved records/ranges). A legacy peer
 * retrying FIN later receives RST, not successful completion; legacy RST
 * has no confirmation, so remote cleanup cannot be guaranteed. Capacity
 * exhaustion refuses new streams instead of evicting fresh terminal state.
 * Cancel/refusal IDs are retired even when the active-stream limit is full.
 * If permanent history itself cannot reserve another ID, admission closes
 * permanently (existing streams continue), reports onAdmissionClosed, and
 * new local writes explicitly require leaving/rejoining the peer network.
 * No timer or range eviction silently reopens that admission boundary.
 */

import { PeerFrameType, PEER_MAX_PLAINTEXT_BYTES, PEER_WS_MAX_PLAINTEXT_BYTES } from './wire.js'

export const STREAM_HEADER_BYTES = 5
export const STREAM_FLAG_FIN = 0x01
export const ARQ_CHUNK_MAX_BYTES = PEER_MAX_PLAINTEXT_BYTES - STREAM_HEADER_BYTES
export const ARQ_WS_CHUNK_MAX_BYTES = PEER_WS_MAX_PLAINTEXT_BYTES - STREAM_HEADER_BYTES
export const ARQ_DEFAULT_CHUNK_BYTES = 1100
export const ARQ_DEFAULT_WINDOW = 64
export const ARQ_MAX_WINDOW = 2048
export const ARQ_DEFAULT_RTO_MS = 120
export const ARQ_DEFAULT_RTO_MAX_MS = 1000
export const DEFAULT_STALL_SUSPECT_MS = 3_500
const DEFAULT_TELEMETRY_WINDOW_MS = 4_000
const TELEMETRY_MAX_ENTRIES = 4_096

const SACK_BITMAP_MIN_BYTES = 8
const SACK_BITMAP_MAX_BYTES = 192
const SACK_BITMAP_MAX_BITS = SACK_BITMAP_MAX_BYTES * 8
/** Shared zeroed SACK bitmap passed read-only to `ArqFrameSender` when no OOO frames are buffered. */
const EMPTY_SACK_BITMAP = Buffer.alloc(SACK_BITMAP_MIN_BYTES)
const RX_BUFFER_MAX = 2560

export interface ArqClock {
  now(): number
  setTimeout(fn: () => void, ms: number): unknown
  clearTimeout(handle: unknown): void
}

const realClock: ArqClock = {
  now: () => Date.now(),
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  clearTimeout: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
}

/**
 * The one-frame-sending seam between the ARQ session and whatever
 * physical path is current (UDP direct socket or gateway WS relay).
 * Read at every (re)transmit — replace the property to hot-swap paths;
 * unconfirmed fragments then retransmit over the new path untouched.
 *
 * Implementations MUST treat `payload` as read-only: the session may retain
 * and reuse the underlying buffer across transmissions (e.g. inflight DATA
 * fragments for retransmit and the shared zero `EMPTY_SACK_BITMAP`).
 */
export type ArqFrameSender = (frameType: number, streamId: number, payload: Uint8Array, ack: number) => string | null | void

export interface PeerArqOptions {
  sendFrame: ArqFrameSender
  onStreamData?: (streamId: number, chunk: Uint8Array, final: boolean) => boolean | void
  onStreamClosed?: (streamId: number, error?: Error) => void
  onAdmissionClosed?: (error: Error) => void
  retryTimeoutMs?: number
  terminalTtlMs?: number
  maxStreams?: number
  maxRetiredRanges?: number
  maxTerminalRecords?: number
  maxStreamBytes?: number
  maxSessionBytes?: number
  onStreamReset?: (streamId: number) => void
  onStallSuspected?: (streamId: number) => void
  stallSuspectMs?: number
  clock?: ArqClock
  chunkSize?: number
  maxChunkSize?: number
  windowSize?: number
  rtoMs?: number
  rtoMaxMs?: number
  sackCoalesceFrames?: number
  sackCoalesceMs?: number
  pacing?: boolean
  reliableTransport?: boolean
  telemetryWindowMs?: number
}

export interface ArqTelemetry {
  sentFrames: number
  lostFrames: number
  lossRate: number
  retransmits: number
  windowMs: number
}

interface ArqTelemetryEntry {
  at: number
  lost: boolean
  retransmits: number
  line: string | null
}

interface TxWaiter {
  promise: Promise<void>
  remaining: number
  settled: boolean
  resolve: () => void
  reject: (err: Error) => void
}

interface TxFragment {
  seq: number
  payload: Buffer
  waiters: TxWaiter[]
  finWaiter: TxWaiter | null
  rto: number
  firstSentAt: number
  lastSentAt: number
  txCount: number
  retransmitted: boolean
  deadline: number
  telemetry: ArqTelemetryEntry
}

interface QueuedWaiterSpan {
  waiter: TxWaiter
  start: number
  end: number
}

interface QueuedFragment {
  payload: Buffer
  fin: boolean
  waiters: TxWaiter[]
  waiterSpans?: QueuedWaiterSpan[]
  finWaiter: TxWaiter | null
}

interface TxStream {
  nextSeq: number
  queue: (QueuedFragment | undefined)[]
  queueHead: number
  inflight: Map<number, TxFragment>
  finQueued: boolean
  finPromise: Promise<void> | null
  finAcked: boolean
  cumulative: number
  highestSacked: number
  lastProgressAt: number
  progressTimer: unknown
  progressDeadline: number | undefined
  progressTimerAt: number
  rtoTimer: unknown
  rtoTimerAt: number
  pacingTimer: unknown
  nextPaceAt: number
  inflightSince: number | null
  lastAckOrSackAt: number
  stallReported: boolean
  pendingBytes: number
  pendingWrites: number
}

interface RxBuffered {
  data: Buffer
  fin: boolean
}

interface RxStream {
  expected: number
  buffered: Map<number, RxBuffered>
  gotFin: boolean
  flushing: boolean
  pendingAckFrames: number
  sackTimer: unknown
}

function makeWaiter(): TxWaiter {
  let resolve!: () => void
  let reject!: (err: Error) => void
  const promise = new Promise<void>((res, rej) => {
    resolve = res
    reject = rej
  })
  promise.catch(() => {})
  const waiter: TxWaiter = {
    promise,
    remaining: 0,
    settled: false,
    resolve() {
      if (waiter.settled) return
      waiter.settled = true
      resolve()
    },
    reject(err: Error) {
      if (waiter.settled) return
      waiter.settled = true
      reject(err)
    },
  }
  return waiter
}

function requireStreamId(value: unknown): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1 || value > 0xffffffff) {
    throw new RangeError('streamId must be an integer in [1, 2^32)')
  }
  return value
}

function asBufferView(bytes: Uint8Array): Buffer {
  return Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength)
}

export class PeerArqSession {
  sendFrame: ArqFrameSender

  private readonly clock: ArqClock
  private chunkSize: number
  private readonly maxChunkSize: number
  private readonly maxPayloadBytes: number
  private windowSize: number
  private cwnd: number
  private ssthresh: number
  private minWindow: number
  private profileInitialWindow: number | null = null
  private profileMinWindow: number | null = null
  private lastLossAt = -Infinity
  private rtoMs: number
  private rtoMaxMs: number
  private sackCoalesceFrames: number
  private readonly sackCoalesceMs: number
  private readonly onStreamData: PeerArqOptions['onStreamData']
  private readonly onStreamReset: PeerArqOptions['onStreamReset']
  private readonly txStreams = new Map<number, TxStream>()
  private readonly rxStreams = new Map<number, RxStream>()
  private closed = false
  private srttMs: number | null = null
  private rttvarMs = 0
  private minRttMs: number | null = null
  private minRttSetAt = -Infinity
  private rtoBackoffFactor = 1
  private consecutiveRtoEpisodes = 0
  private wMax = 0
  private lossEpochAt = -Infinity
  private prevCwndBeforeLoss: number | null = null
  private prevSsthreshBeforeLoss: number | null = null
  private lastLossRtoOnly = false
  private pacing: boolean
  private reliableTransport: boolean
  private readonly telemetryWindowMs: number
  private readonly txTelemetry: (ArqTelemetryEntry | undefined)[] = new Array<ArqTelemetryEntry | undefined>(TELEMETRY_MAX_ENTRIES)
  private txTelemetryHead = 0
  private txTelemetryCount = 0
  private readonly onStreamClosed: PeerArqOptions['onStreamClosed']
  private readonly onAdmissionClosed: PeerArqOptions['onAdmissionClosed']
  private readonly onStallSuspected: PeerArqOptions['onStallSuspected']
  private stallSuspectMs: number
  private admissionClosed = false
  private readonly retryTimeoutMs: number
  private readonly terminalTtlMs: number
  private readonly maxStreams: number
  private readonly maxRetiredRanges: number
  private readonly maxTerminalRecords: number
  private maxStreamBytes: number
  private maxSessionBytes: number
  private sendBytes = 0
  private receiveBytes = 0
  private readonly writable = new Map<number, { bytes: number; waiter: TxWaiter }>()
  private readonly active = new Set<number>()
  private readonly retired: [number, number][][] = [[], []]
  private readonly terminal = new Map<number, { ack: number; until: number }>()
  private readonly resets = new Map<number, { timer: unknown; until: number; rto: number }>()

  constructor(options: PeerArqOptions) {
    if (typeof options.sendFrame !== 'function') throw new TypeError('sendFrame must be a function')
    const maxChunkSize = options.maxChunkSize ?? ARQ_CHUNK_MAX_BYTES
    if (!Number.isInteger(maxChunkSize) || maxChunkSize < 1 || maxChunkSize > ARQ_WS_CHUNK_MAX_BYTES) {
      throw new RangeError(`maxChunkSize must be an integer in [1, ${ARQ_WS_CHUNK_MAX_BYTES}]`)
    }
    const chunkSize = options.chunkSize ?? ARQ_DEFAULT_CHUNK_BYTES
    if (!Number.isInteger(chunkSize) || chunkSize < 1 || chunkSize > maxChunkSize) {
      throw new RangeError(`chunkSize must be an integer in [1, ${maxChunkSize}]`)
    }
    const windowSize = options.windowSize ?? ARQ_DEFAULT_WINDOW
    if (!Number.isInteger(windowSize) || windowSize < 1) throw new RangeError('windowSize must be an integer ≥ 1')
    const rtoMs = options.rtoMs ?? ARQ_DEFAULT_RTO_MS
    if (!Number.isInteger(rtoMs) || rtoMs < 1) throw new RangeError('rtoMs must be an integer ≥ 1')
    const rtoMaxMs = options.rtoMaxMs ?? ARQ_DEFAULT_RTO_MAX_MS
    if (!Number.isInteger(rtoMaxMs) || rtoMaxMs < rtoMs) {
      throw new RangeError('rtoMaxMs must be an integer ≥ rtoMs')
    }
    this.sendFrame = options.sendFrame
    this.clock = options.clock ?? realClock
    this.maxChunkSize = maxChunkSize
    this.maxPayloadBytes = maxChunkSize + STREAM_HEADER_BYTES
    this.chunkSize = chunkSize
    this.windowSize = windowSize
    this.cwnd = windowSize
    this.ssthresh = windowSize
    this.minWindow = windowSize
    this.rtoMs = rtoMs
    this.rtoMaxMs = rtoMaxMs
    const sackCoalesceFrames = options.sackCoalesceFrames ?? 0
    if (!Number.isSafeInteger(sackCoalesceFrames) || sackCoalesceFrames < 0) {
      throw new RangeError('sackCoalesceFrames must be a non-negative integer')
    }
    const sackCoalesceMs = options.sackCoalesceMs ?? 2
    if (!Number.isSafeInteger(sackCoalesceMs) || sackCoalesceMs < 0) {
      throw new RangeError('sackCoalesceMs must be a non-negative integer')
    }
    this.sackCoalesceFrames = sackCoalesceFrames
    this.sackCoalesceMs = sackCoalesceMs
    this.onStreamData = options.onStreamData
    this.onStreamReset = options.onStreamReset
    this.onStreamClosed = options.onStreamClosed
    this.onAdmissionClosed = options.onAdmissionClosed
    this.onStallSuspected = options.onStallSuspected
    const stallSuspectMs = options.stallSuspectMs ?? DEFAULT_STALL_SUSPECT_MS
    if (!Number.isSafeInteger(stallSuspectMs) || stallSuspectMs < 0) {
      throw new RangeError('stallSuspectMs must be a non-negative integer')
    }
    this.stallSuspectMs = stallSuspectMs
    this.pacing = options.pacing ?? false
    this.reliableTransport = options.reliableTransport ?? false
    const telemetryWindowMs = options.telemetryWindowMs ?? DEFAULT_TELEMETRY_WINDOW_MS
    if (!Number.isSafeInteger(telemetryWindowMs) || telemetryWindowMs < 1) {
      throw new RangeError('telemetryWindowMs must be a positive integer')
    }
    this.telemetryWindowMs = telemetryWindowMs
    this.retryTimeoutMs = options.retryTimeoutMs ?? 30_000
    this.terminalTtlMs = options.terminalTtlMs ?? 60_000
    this.maxStreams = options.maxStreams ?? 128
    this.maxRetiredRanges = options.maxRetiredRanges ?? 4096
    this.maxTerminalRecords = options.maxTerminalRecords ?? 4096
    this.maxStreamBytes = options.maxStreamBytes ?? 4 * 1024 * 1024
    this.maxSessionBytes = options.maxSessionBytes ?? 16 * 1024 * 1024
    for (const value of [this.retryTimeoutMs, this.terminalTtlMs, this.maxStreams, this.maxRetiredRanges, this.maxTerminalRecords, this.maxStreamBytes, this.maxSessionBytes]) {
      if (!Number.isSafeInteger(value) || value < 1) throw new RangeError('ARQ limits must be positive integers')
    }
    if (this.terminalTtlMs < this.retryTimeoutMs) throw new RangeError('terminal TTL must cover retry timeout')
  }

  write(streamId: number, bytes: Uint8Array): Promise<void> {
    const sid = requireStreamId(streamId)
    if (!ArrayBuffer.isView(bytes)) throw new TypeError('bytes must be a Uint8Array')
    if (this.closed) return Promise.reject(new Error('arq session closed'))
    if (!this.admit(sid)) return Promise.reject(this.admissionError())
    const tx = this.ensureTx(sid)
    if (tx.finQueued) return Promise.reject(new Error(`stream ${sid} already finished`))
    const data = asBufferView(bytes)
    if (data.byteLength === 0) return Promise.resolve()
    if (!this.hasCapacity(sid, data.byteLength)) return Promise.reject(new Error('ARQ byte budget exhausted; split writes and await admission'))
    const waiter = makeWaiter()
    const byteLength = data.byteLength
    tx.pendingBytes += byteLength
    tx.pendingWrites++
    this.sendBytes += byteLength
    const release = (): void => {
      tx.pendingBytes -= byteLength
      tx.pendingWrites--
      this.sendBytes -= byteLength
      this.wakeWritable()
    }
    void waiter.promise.then(release, release)
    waiter.remaining = 0
    for (let offset = 0; offset < data.byteLength; offset += this.chunkSize) {
      const sliceEnd = Math.min(offset + this.chunkSize, data.byteLength)
      const sliceLen = sliceEnd - offset
      const tail = tx.queue.length > tx.queueHead ? tx.queue[tx.queue.length - 1]! : null
      const tailDataLen = tail ? tail.payload.byteLength - STREAM_HEADER_BYTES : 0
      if (tail && !tail.fin && tailDataLen + sliceLen <= this.chunkSize) {
        const merged = Buffer.allocUnsafe(tail.payload.byteLength + sliceLen)
        tail.payload.copy(merged, STREAM_HEADER_BYTES, STREAM_HEADER_BYTES)
        data.copy(merged, tail.payload.byteLength, offset, sliceEnd)
        tail.payload = merged
        if (tail.waiterSpans === undefined) {
          tail.waiterSpans = tail.waiters.length > 0 && tailDataLen > 0
            ? tail.waiters.map((w) => ({ waiter: w, start: 0, end: tailDataLen }))
            : []
        }
        tail.waiterSpans.push({ waiter, start: tailDataLen, end: tailDataLen + sliceLen })
        tail.waiters.push(waiter)
        waiter.remaining += 1
      } else {
        const payload = Buffer.allocUnsafe(STREAM_HEADER_BYTES + sliceLen)
        data.copy(payload, STREAM_HEADER_BYTES, offset, sliceEnd)
        tx.queue.push({
          payload,
          fin: false,
          waiters: [waiter],
          finWaiter: null,
        })
        waiter.remaining += 1
      }
    }
    this.pump(sid, tx)
    return waiter.promise
  }

  finish(streamId: number): Promise<void> {
    const sid = requireStreamId(streamId)
    if (this.closed) return Promise.reject(new Error('arq session closed'))
    if (!this.admit(sid)) return Promise.reject(this.admissionError())
    const tx = this.ensureTx(sid)
    if (tx.finQueued) return tx.finPromise!
    tx.finQueued = true
    const finWaiter = makeWaiter()
    tx.finPromise = finWaiter.promise
    finWaiter.remaining = 1
    const last = tx.queue.length > tx.queueHead ? tx.queue[tx.queue.length - 1]! : null
    if (last && !last.fin) {
      last.fin = true
      last.finWaiter = finWaiter
    } else {
      tx.queue.push({ payload: Buffer.allocUnsafe(STREAM_HEADER_BYTES), fin: true, waiters: [], finWaiter })
    }
    this.pump(sid, tx)
    return finWaiter.promise
  }

  reset(streamId: number): void {
    const sid = requireStreamId(streamId)
    if (this.closed) return
    if (this.isRetired(sid)) return
    if (!this.admit(sid)) {
      this.rememberRetired(sid)
      this.trySendFrame(PeerFrameType.RST, sid, Buffer.alloc(0), 0)
      return
    }
    this.retire(sid, new Error(`stream ${sid} reset`))
    this.startReset(sid)
  }

  handleFrame(frameType: number, streamId: number, payload: Uint8Array, ack: number): void {
    if (this.closed) return
    if (typeof streamId !== 'number' || !Number.isInteger(streamId) || streamId < 0 || streamId > 0xffffffff) return
    const ackValue = typeof ack === 'number' && Number.isInteger(ack) && ack >= 0 ? ack : 0
    if (frameType === PeerFrameType.RST) {
      if (streamId === 0) return
      if (!ArrayBuffer.isView(payload) || payload.byteLength > 1) return
      const kind = payload[0] ?? 0
      if (kind === 2) {
        const reset = this.resets.get(streamId)
        if (reset) this.clock.clearTimeout(reset.timer)
        this.resets.delete(streamId)
        return
      }
      if (kind !== 0 && kind !== 1) return
      if (this.active.has(streamId)) {
        this.retire(streamId, new Error(`stream ${streamId} reset by peer`))
        this.onStreamReset?.(streamId)
      } else {
        const retired = this.isRetired(streamId)
        this.rememberRetired(streamId)
        if (!retired && this.isRetired(streamId)) this.onStreamReset?.(streamId)
      }
      if (kind === 1) this.trySendFrame(PeerFrameType.RST, streamId, Buffer.from([2]), 0)
      return
    }
    if (streamId === 0) return
    switch (frameType) {
      case PeerFrameType.DATA:
        this.onData(streamId, payload, ackValue)
        return
      case PeerFrameType.SACK:
        this.onSack(streamId, payload, ackValue)
        return
      case PeerFrameType.ACK:
        this.applyCumulative(streamId, ackValue)
        return
      default:
        return
    }
  }

  closeAll(): void {
    if (this.closed) return
    this.closed = true
    for (const sid of [...this.active]) this.retire(sid, new Error('arq session closed'))
    for (const reset of this.resets.values()) this.clock.clearTimeout(reset.timer)
    this.resets.clear()
    this.terminal.clear()
    this.retired[0].length = this.retired[1].length = 0
    this.txStreams.clear()
    this.clearTelemetry()
    for (const rx of this.rxStreams.values()) this.clearSackTimer(rx)
    this.rxStreams.clear()
  }

  inflightTotal(): number {
    let total = 0
    for (const tx of this.txStreams.values()) total += tx.inflight.size
    return total
  }

  queuedTotal(): number {
    let total = 0
    for (const tx of this.txStreams.values()) total += tx.queue.length - tx.queueHead
    return total
  }

  isRxComplete(streamId: number): boolean {
    return this.rxStreams.get(streamId)?.gotFin === true
  }

  setTransportProfile(
    profile: {
      windowSize?: number
      initialWindowSize?: number
      minWindowSize?: number
      rtoMs?: number
      rtoMaxMs?: number
      sackCoalesceFrames?: number
      stallSuspectMs?: number
      pacing?: boolean
      reliableTransport?: boolean
    },
    options?: { deferPump?: boolean },
  ): void {
    if (this.closed) return
    if (profile.pacing !== undefined) {
      this.pacing = profile.pacing
    }
    if (profile.reliableTransport !== undefined) {
      this.reliableTransport = profile.reliableTransport
    }
    if (profile.sackCoalesceFrames !== undefined) {
      if (!Number.isInteger(profile.sackCoalesceFrames)) {
        throw new RangeError('sackCoalesceFrames must be a finite integer')
      }
      this.sackCoalesceFrames = Math.min(32, Math.max(0, profile.sackCoalesceFrames))
      for (const [streamId, rx] of this.rxStreams) {
        if (rx.sackTimer !== null && (this.sackCoalesceFrames <= 1 || rx.pendingAckFrames + 1 >= this.sackCoalesceFrames)) {
          this.clock.clearTimeout(rx.sackTimer)
          this.flushPendingSack(streamId, rx)
        }
      }
    }
    if (profile.stallSuspectMs !== undefined) {
      if (!Number.isInteger(profile.stallSuspectMs)) {
        throw new RangeError('stallSuspectMs must be a finite integer')
      }
      this.stallSuspectMs = Math.min(60_000, Math.max(0, profile.stallSuspectMs))
    }
    const hasWindowOrRto =
      profile.windowSize !== undefined ||
      profile.initialWindowSize !== undefined ||
      profile.minWindowSize !== undefined ||
      profile.rtoMs !== undefined ||
      profile.rtoMaxMs !== undefined
    if (!hasWindowOrRto) return

    let nextWindow = this.windowSize
    let nextRto = this.rtoMs
    let nextRtoMax = this.rtoMaxMs
    if (profile.windowSize !== undefined) {
      if (!Number.isInteger(profile.windowSize)) {
        throw new RangeError('windowSize must be a finite integer')
      }
      nextWindow = Math.min(ARQ_MAX_WINDOW, Math.max(1, profile.windowSize))
    }
    if (
      profile.initialWindowSize !== undefined &&
      (!Number.isInteger(profile.initialWindowSize) || profile.initialWindowSize < 1)
    ) {
      throw new RangeError('initialWindowSize must be an integer >= 1')
    }
    if (
      profile.minWindowSize !== undefined &&
      (!Number.isInteger(profile.minWindowSize) || profile.minWindowSize < 1)
    ) {
      throw new RangeError('minWindowSize must be an integer >= 1')
    }
    if (profile.rtoMaxMs !== undefined) {
      if (!Number.isInteger(profile.rtoMaxMs)) {
        throw new RangeError('rtoMaxMs must be a finite integer')
      }
      nextRtoMax = Math.min(10_000, Math.max(ARQ_DEFAULT_RTO_MS, profile.rtoMaxMs))
    }
    if (profile.rtoMs !== undefined) {
      if (!Number.isInteger(profile.rtoMs)) {
        throw new RangeError('rtoMs must be a finite integer')
      }
      const floor = Math.min(ARQ_DEFAULT_RTO_MS, nextRtoMax)
      nextRto = Math.min(nextRtoMax, Math.max(floor, profile.rtoMs))
    } else if (nextRto > nextRtoMax) {
      nextRto = nextRtoMax
    }
    const prevEffective = Math.min(this.windowSize, Math.max(1, Math.floor(this.cwnd)))
    this.windowSize = nextWindow
    this.rtoMs = nextRto
    this.rtoMaxMs = nextRtoMax
    this.srttMs = null
    this.rttvarMs = 0
    this.minRttMs = null
    this.minRttSetAt = -Infinity
    this.rtoBackoffFactor = 1
    this.consecutiveRtoEpisodes = 0
    this.wMax = 0
    this.lossEpochAt = -Infinity
    this.prevCwndBeforeLoss = null
    this.prevSsthreshBeforeLoss = null
    this.lastLossRtoOnly = false
    this.lastLossAt = -Infinity
    if (profile.initialWindowSize !== undefined) {
      const baseMin = Math.min(nextWindow, Math.max(1, profile.minWindowSize ?? 16))
      const baseInitial = Math.min(nextWindow, Math.max(baseMin, profile.initialWindowSize))
      this.profileMinWindow = baseMin
      this.profileInitialWindow = baseInitial
      this.minWindow = baseMin
      this.cwnd = baseInitial
      this.ssthresh = nextWindow
      this.applyChunkScaledWindows(true)
    } else if (profile.windowSize !== undefined || profile.minWindowSize !== undefined) {
      this.profileMinWindow = null
      this.profileInitialWindow = null
      this.minWindow = nextWindow
      this.cwnd = nextWindow
      this.ssthresh = nextWindow
    }
    const nextEffective = Math.min(this.windowSize, Math.max(1, Math.floor(this.cwnd)))
    if (!options?.deferPump && nextEffective > prevEffective) {
      for (const [sid, tx] of this.txStreams) {
        this.pump(sid, tx)
      }
    }
  }

  private applyChunkScaledWindows(resetInitial: boolean): void {
    if (this.profileInitialWindow === null || this.profileMinWindow === null) return
    if (this.chunkSize > ARQ_CHUNK_MAX_BYTES) {
      const scaledMin = Math.min(
        this.windowSize,
        Math.max(4, Math.floor((this.profileMinWindow * ARQ_CHUNK_MAX_BYTES) / this.chunkSize)),
      )
      const scaledInitial = Math.min(this.windowSize, Math.max(scaledMin, Math.min(this.profileInitialWindow, 64)))
      this.minWindow = scaledMin
      if (resetInitial) {
        this.cwnd = scaledInitial
      } else {
        this.cwnd = Math.min(this.windowSize, Math.max(scaledMin, Math.min(this.cwnd, scaledInitial)))
      }
    } else {
      this.minWindow = Math.min(this.windowSize, this.profileMinWindow)
      if (resetInitial) {
        this.cwnd = Math.min(this.windowSize, Math.max(this.minWindow, this.profileInitialWindow))
      }
    }
  }

  seedRtt(rttMs: number): void {
    if (this.closed || !Number.isFinite(rttMs) || rttMs < 0 || rttMs > 30_000) return
    if (this.srttMs === null) {
      this.srttMs = rttMs
      this.rttvarMs = Math.max(15, rttMs * 0.5)
      this.minRttMs = rttMs
      this.minRttSetAt = this.clock.now()
      this.rtoBackoffFactor = 1
    }
  }

  setLimits(maxStreamBytes: number, maxSessionBytes: number): void {
    if (this.closed) return
    if (!Number.isSafeInteger(maxStreamBytes) || maxStreamBytes < 1 ||
        !Number.isSafeInteger(maxSessionBytes) || maxSessionBytes < maxStreamBytes) {
      throw new RangeError('ARQ limits must be positive integers with maxSessionBytes >= maxStreamBytes')
    }
    this.maxStreamBytes = maxStreamBytes
    this.maxSessionBytes = maxSessionBytes
    this.wakeWritable()
  }

  setChunkSize(nextChunkSize: number): void {
    if (this.closed) return
    if (!Number.isInteger(nextChunkSize) || nextChunkSize < 1 || nextChunkSize > this.maxChunkSize) {
      throw new RangeError(`chunkSize must be an integer in [1, ${this.maxChunkSize}]`)
    }
    if (nextChunkSize === this.chunkSize) return
    const shrunk = nextChunkSize < this.chunkSize
    this.chunkSize = nextChunkSize
    this.applyChunkScaledWindows(false)
    if (!shrunk) {
      for (const tx of this.txStreams.values()) {
        if (tx.queue.length - tx.queueHead <= 1) continue
        let rebuilt: QueuedFragment[] | null = null
        let i = tx.queueHead
        while (i < tx.queue.length) {
          const first = tx.queue[i]!
          let groupEnd = i
          let totalDataBytes = first.payload.byteLength - STREAM_HEADER_BYTES
          let hasFin = first.fin
          while (!hasFin && groupEnd + 1 < tx.queue.length) {
            const next = tx.queue[groupEnd + 1]!
            const nextDataBytes = next.payload.byteLength - STREAM_HEADER_BYTES
            if (totalDataBytes + nextDataBytes > nextChunkSize) break
            totalDataBytes += nextDataBytes
            groupEnd += 1
            if (next.fin) hasFin = true
          }
          if (groupEnd === i) {
            if (rebuilt !== null) rebuilt.push(first)
            i += 1
            continue
          }
          if (rebuilt === null) {
            rebuilt = []
            for (let k = tx.queueHead; k < i; k += 1) {
              rebuilt.push(tx.queue[k]!)
            }
          }
          const mergedPayload = Buffer.allocUnsafe(STREAM_HEADER_BYTES + totalDataBytes)
          let writeOffset = STREAM_HEADER_BYTES
          let dataOffset = 0
          const waiterSet = new Set<TxWaiter>()
          const mergedSpans: QueuedWaiterSpan[] = []
          const pushSpan = (waiter: TxWaiter, start: number, end: number): void => {
            if (end <= start) return
            const last = mergedSpans.length > 0 ? mergedSpans[mergedSpans.length - 1]! : null
            if (last !== null && last.waiter === waiter && last.end === start) {
              last.end = end
            } else {
              mergedSpans.push({ waiter, start, end })
            }
          }
          for (let j = i; j <= groupEnd; j += 1) {
            const entry = tx.queue[j]!
            const dataLen = entry.payload.byteLength - STREAM_HEADER_BYTES
            if (dataLen > 0) {
              entry.payload.copy(mergedPayload, writeOffset, STREAM_HEADER_BYTES)
              writeOffset += dataLen
            }
            for (const waiter of entry.waiters) {
              if (waiterSet.has(waiter)) {
                waiter.remaining -= 1
              } else {
                waiterSet.add(waiter)
              }
            }
            if (entry.waiterSpans !== undefined) {
              for (const span of entry.waiterSpans) {
                pushSpan(span.waiter, dataOffset + span.start, dataOffset + span.end)
              }
            } else if (dataLen > 0) {
              for (const waiter of entry.waiters) {
                pushSpan(waiter, dataOffset, dataOffset + dataLen)
              }
            }
            dataOffset += dataLen
          }
          const tail = tx.queue[groupEnd]!
          rebuilt.push({
            payload: mergedPayload,
            fin: tail.fin,
            waiters: [...waiterSet],
            ...(waiterSet.size > 1 ? { waiterSpans: mergedSpans } : {}),
            finWaiter: tail.finWaiter,
          })
          i = groupEnd + 1
        }
        if (rebuilt !== null) {
          tx.queue = rebuilt
          tx.queueHead = 0
        }
      }
      return
    }
    for (const tx of this.txStreams.values()) {
      if (tx.queueHead >= tx.queue.length) continue
      let modified = false
      const rebuilt: QueuedFragment[] = []
      for (let i = tx.queueHead; i < tx.queue.length; i += 1) {
        const entry = tx.queue[i]!
        const dataLen = entry.payload.byteLength - STREAM_HEADER_BYTES
        if (dataLen <= nextChunkSize) {
          rebuilt.push(entry)
          continue
        }
        modified = true
        const slices: Array<{ buf: Buffer; start: number; end: number }> = []
        for (let off = 0; off < dataLen; off += nextChunkSize) {
          const end = Math.min(off + nextChunkSize, dataLen)
          const buf = Buffer.allocUnsafe(STREAM_HEADER_BYTES + (end - off))
          entry.payload.copy(buf, STREAM_HEADER_BYTES, STREAM_HEADER_BYTES + off, STREAM_HEADER_BYTES + end)
          slices.push({ buf, start: off, end })
        }
        const spans = entry.waiterSpans
        if (spans === undefined) {
          for (let idx = 0; idx < slices.length; idx++) {
            if (idx === slices.length - 1) {
              rebuilt.push({ payload: slices[idx]!.buf, fin: entry.fin, waiters: entry.waiters, finWaiter: entry.finWaiter })
            } else {
              for (const waiter of entry.waiters) waiter.remaining += 1
              rebuilt.push({ payload: slices[idx]!.buf, fin: false, waiters: [...entry.waiters], finWaiter: null })
            }
          }
        } else {
          for (const waiter of entry.waiters) waiter.remaining -= 1
          for (let idx = 0; idx < slices.length; idx++) {
            const { buf, start, end } = slices[idx]!
            const sliceWaiters = new Set<TxWaiter>()
            const sliceSpans: QueuedWaiterSpan[] = []
            for (const span of spans) {
              if (span.end <= start || span.start >= end) continue
              sliceWaiters.add(span.waiter)
              sliceSpans.push({
                waiter: span.waiter,
                start: Math.max(span.start, start) - start,
                end: Math.min(span.end, end) - start,
              })
            }
            for (const waiter of sliceWaiters) waiter.remaining += 1
            const isLast = idx === slices.length - 1
            rebuilt.push({
              payload: buf,
              fin: isLast ? entry.fin : false,
              waiters: [...sliceWaiters],
              ...(sliceWaiters.size > 1 ? { waiterSpans: sliceSpans } : {}),
              finWaiter: isLast ? entry.finWaiter : null,
            })
          }
        }
      }
      if (modified) {
        tx.queue = rebuilt
        tx.queueHead = 0
      }
    }
  }

  flushInflight(): void {
    if (this.closed) return
    const now = this.clock.now()
    this.rtoBackoffFactor = 1
    this.consecutiveRtoEpisodes = 0
    for (const [streamId, tx] of this.txStreams) {
      tx.nextPaceAt = -Infinity
      if (tx.inflight.size > 0) {
        tx.inflightSince = now
        tx.lastAckOrSackAt = now
        tx.stallReported = false
      }
      for (const frag of tx.inflight.values()) {
        frag.rto = this.effectiveInitialRto()
        frag.retransmitted = true
        frag.txCount += 1
        this.noteRetransmit(frag, now, false)
        frag.lastSentAt = now
        frag.deadline = now + frag.rto
        this.trySendFrame(PeerFrameType.DATA, streamId, frag.payload, this.currentAck(streamId))
      }
      if (tx.inflight.size > 0) {
        if (tx.rtoTimer !== null) {
          this.clock.clearTimeout(tx.rtoTimer)
          tx.rtoTimer = null
          tx.rtoTimerAt = Infinity
        }
        this.armRto(streamId, tx)
      }
      this.pump(streamId, tx)
    }
  }

  tryWrite(streamId: number, bytes: Uint8Array): boolean {
    requireStreamId(streamId)
    if (!(bytes instanceof Uint8Array)) throw new TypeError('bytes must be a Uint8Array')
    if (!this.admit(streamId)) throw this.admissionError()
    if (this.txStreams.get(streamId)?.finQueued) throw new Error('ARQ stream already finished')
    if (!this.hasCapacity(streamId, bytes.byteLength)) return false
    void this.write(streamId, bytes).catch(() => {})
    return true
  }

  waitWritable(streamId: number, bytes = 1): Promise<void> {
    if (!Number.isSafeInteger(bytes) || bytes < 1 || bytes > Math.min(this.maxStreamBytes, this.maxSessionBytes)) return Promise.reject(new Error('ARQ write exceeds byte budget'))
    if (!this.admit(requireStreamId(streamId))) return Promise.reject(this.admissionError())
    if (this.hasCapacity(streamId, bytes)) return Promise.resolve()
    let pending = this.writable.get(streamId)
    if (!pending) { pending = { bytes, waiter: makeWaiter() }; this.writable.set(streamId, pending) }
    return pending.waiter.promise
  }

  bufferedSendBytes(): number { return this.sendBytes }
  bufferedReceiveBytes(): number { return this.receiveBytes }

  /** Rolling-window data-plane loss telemetry; optional line filter. */
  telemetry(line?: string): ArqTelemetry {
    const now = this.clock.now()
    this.pruneTelemetry(now)
    let lostFrames = 0
    let retransmits = 0
    let sentFrames = 0
    for (let i = 0; i < this.txTelemetryCount; i += 1) {
      const entry = this.txTelemetry[(this.txTelemetryHead + i) % TELEMETRY_MAX_ENTRIES]!
      if (line !== undefined && entry.line !== line) continue
      sentFrames += 1
      if (entry.lost) lostFrames += 1
      retransmits += entry.retransmits
    }
    return {
      sentFrames,
      lostFrames,
      lossRate: sentFrames > 0 ? lostFrames / sentFrames : 0,
      retransmits,
      windowMs: this.telemetryWindowMs,
    }
  }

  /** Drop rolling-window entries for one line (or all lines when omitted). */
  forgetTelemetry(line?: string): void {
    if (line === undefined) {
      this.clearTelemetry()
      return
    }
    let kept = 0
    for (let i = 0; i < this.txTelemetryCount; i += 1) {
      const readIdx = (this.txTelemetryHead + i) % TELEMETRY_MAX_ENTRIES
      const entry = this.txTelemetry[readIdx]!
      if (entry.line === line) continue
      const writeIdx = (this.txTelemetryHead + kept) % TELEMETRY_MAX_ENTRIES
      if (writeIdx !== readIdx) this.txTelemetry[writeIdx] = entry
      kept += 1
    }
    for (let i = kept; i < this.txTelemetryCount; i += 1) {
      this.txTelemetry[(this.txTelemetryHead + i) % TELEMETRY_MAX_ENTRIES] = undefined
    }
    this.txTelemetryCount = kept
    if (kept === 0) this.txTelemetryHead = 0
  }

  private clearTelemetry(): void {
    for (let i = 0; i < this.txTelemetryCount; i += 1) {
      this.txTelemetry[(this.txTelemetryHead + i) % TELEMETRY_MAX_ENTRIES] = undefined
    }
    this.txTelemetryHead = 0
    this.txTelemetryCount = 0
  }

  private recordTelemetry(entry: ArqTelemetryEntry, now: number): void {
    if (this.txTelemetryCount === TELEMETRY_MAX_ENTRIES) {
      this.txTelemetry[this.txTelemetryHead] = entry
      this.txTelemetryHead = (this.txTelemetryHead + 1) % TELEMETRY_MAX_ENTRIES
    } else {
      const tail = (this.txTelemetryHead + this.txTelemetryCount) % TELEMETRY_MAX_ENTRIES
      this.txTelemetry[tail] = entry
      this.txTelemetryCount += 1
    }
    this.pruneTelemetry(now)
  }

  private pruneTelemetry(now: number): void {
    const cutoff = now - this.telemetryWindowMs
    while (this.txTelemetryCount > 0) {
      const entry = this.txTelemetry[this.txTelemetryHead]!
      if (entry.at >= cutoff) break
      this.txTelemetry[this.txTelemetryHead] = undefined
      this.txTelemetryHead = (this.txTelemetryHead + 1) % TELEMETRY_MAX_ENTRIES
      this.txTelemetryCount -= 1
    }
    if (this.txTelemetryCount === 0) this.txTelemetryHead = 0
  }

  private noteRetransmit(frag: TxFragment, now: number, loss: boolean): void {
    if (loss) frag.telemetry.lost = true
    frag.telemetry.retransmits += 1
    this.pruneTelemetry(now)
  }

  private hasCapacity(id: number, bytes: number): boolean {
    const tx = this.txStreams.get(id)
    return (tx?.pendingBytes ?? 0) + bytes <= this.maxStreamBytes && this.sendBytes + bytes <= this.maxSessionBytes && (tx?.pendingWrites ?? 0) < 1024
  }

  private wakeWritable(): void {
    for (const [id, pending] of this.writable) {
      if (this.hasCapacity(id, pending.bytes)) { this.writable.delete(id); pending.waiter.resolve() }
    }
  }

  resume(streamId: number): void {
    const rx = this.rxStreams.get(streamId)
    if (!rx) return
    const beforeExpected = rx.expected
    const beforeBuffered = rx.buffered.size
    this.flush(streamId, rx)
    if (this.closed || (!rx.gotFin && this.rxStreams.get(streamId) !== rx)) return
    if (rx.expected !== beforeExpected || rx.buffered.size !== beforeBuffered) {
      this.sendImmediateSack(streamId, rx)
    }
  }

  private isRetired(id: number): boolean {
    return this.retired[id & 1].some(([lo, hi]) => id >= lo && id <= hi)
  }

  private admit(id: number): boolean {
    if (this.closed || this.isRetired(id)) return false
    if (this.active.has(id)) return true
    if (this.admissionClosed) return false
    const now = this.clock.now()
    for (const [sid, entry] of this.terminal) if (entry.until <= now) this.terminal.delete(sid)
    if (this.active.size >= this.maxStreams || this.terminal.size + this.active.size >= this.maxTerminalRecords ||
        this.retired[0].length + this.retired[1].length + this.active.size >= this.maxRetiredRanges) return false
    this.active.add(id)
    return true
  }

  private retire(id: number, error?: Error): void {
    if (!this.active.delete(id)) return
    const ack = error ? 0 : this.currentAck(id)
    this.teardownTx(id, this.txStreams.get(id), error ?? new Error('stream finished'))
    const rx = this.rxStreams.get(id)
    if (rx) {
      this.clearSackTimer(rx)
      for (const fragment of rx.buffered.values()) this.receiveBytes -= fragment.data.length
    }
    this.rxStreams.delete(id)
    const pending = this.writable.get(id)
    this.writable.delete(id)
    pending?.waiter.reject(error ?? new Error('stream finished'))
    this.rememberRetired(id)
    this.terminal.set(id, { ack, until: this.clock.now() + this.terminalTtlMs })
    this.onStreamClosed?.(id, error)
  }

  private admissionError(): Error {
    return new Error(this.admissionClosed
      ? 'ARQ admission exhausted; leave and rejoin the peer network'
      : 'ARQ stream retired or capacity exhausted')
  }

  private rememberRetired(id: number): void {
    if (this.isRetired(id) || this.admissionClosed) return
    if (this.retired[0].length + this.retired[1].length + this.active.size >= this.maxRetiredRanges) {
      this.admissionClosed = true
      this.onAdmissionClosed?.(this.admissionError())
      return
    }
    const ranges = this.retired[id & 1]
    ranges.push([id, id])
    ranges.sort((a, b) => a[0] - b[0])
    for (let i = 1; i < ranges.length;) {
      if (ranges[i][0] <= ranges[i - 1][1] + 2) {
        ranges[i - 1][1] = Math.max(ranges[i - 1][1], ranges[i][1])
        ranges.splice(i, 1)
      } else i++
    }
  }

  private maybeClose(id: number): void {
    const tx = this.txStreams.get(id)
    if (tx?.finAcked && tx.queueHead >= tx.queue.length && !tx.inflight.size && this.rxStreams.get(id)?.gotFin) this.retire(id)
  }

  private clearProgressTimer(tx: TxStream): void {
    if (tx.progressTimer !== null) {
      this.clock.clearTimeout(tx.progressTimer)
      tx.progressTimer = null
    }
    tx.progressTimerAt = Infinity
    tx.progressDeadline = undefined
  }

  private armProgress(id: number, tx: TxStream, timeoutMs = this.retryTimeoutMs): void {
    const now = this.clock.now()
    const targetDeadline = now + timeoutMs
    tx.progressDeadline = targetDeadline
    if (tx.progressTimer !== null && targetDeadline >= tx.progressTimerAt) {
      return
    }
    if (tx.progressTimer !== null) {
      this.clock.clearTimeout(tx.progressTimer)
      tx.progressTimer = null
      tx.progressTimerAt = Infinity
    }
    this.scheduleProgressTimer(id, tx, targetDeadline, now)
  }

  private scheduleProgressTimer(id: number, tx: TxStream, deadline: number, now: number): void {
    const delay = Math.max(0, deadline - now)
    tx.progressTimerAt = deadline
    tx.progressTimer = this.clock.setTimeout(() => {
      if (this.closed || this.txStreams.get(id) !== tx) return
      tx.progressTimer = null
      tx.progressTimerAt = Infinity
      if (tx.progressDeadline === undefined) return
      const firedAt = this.clock.now()
      const remaining = tx.progressDeadline - firedAt
      if (remaining > 0) {
        this.scheduleProgressTimer(id, tx, tx.progressDeadline, firedAt)
        return
      }
      this.retire(id, new Error(`stream ${id} DATA no-progress timeout`))
      this.startReset(id)
    }, delay)
  }

  private startReset(id: number): void {
    if (this.closed || this.resets.has(id)) return
    const state = { timer: null as unknown, until: this.clock.now() + this.retryTimeoutMs, rto: this.rtoMs }
    this.resets.set(id, state)
    const send = (): void => {
      if (this.resets.get(id) !== state) return
      if (this.clock.now() >= state.until) { this.resets.delete(id); return }
      state.timer = this.clock.setTimeout(send, Math.min(state.rto, state.until - this.clock.now()))
      state.rto = Math.min(state.rto * 2, this.rtoMaxMs)
      this.trySendFrame(PeerFrameType.RST, id, Buffer.from([1]), 0)
    }
    send()
  }

  private trySendFrame(frameType: number, streamId: number, payload: Uint8Array, ack: number): string | null {
    try {
      const line = this.sendFrame(frameType, streamId, payload, ack)
      return typeof line === 'string' ? line : null
    } catch {
      return null
    }
  }

  private ensureTx(streamId: number): TxStream {
    let tx = this.txStreams.get(streamId)
    if (!tx) {
      tx = {
        nextSeq: 0,
        queue: [],
        queueHead: 0,
        inflight: new Map(),
        finQueued: false,
        finPromise: null,
        finAcked: false,
        cumulative: 0,
        highestSacked: -1,
        lastProgressAt: this.clock.now(),
        progressTimer: null,
        progressDeadline: undefined,
        progressTimerAt: Infinity,
        rtoTimer: null,
        rtoTimerAt: Infinity,
        pacingTimer: null,
        nextPaceAt: -Infinity,
        inflightSince: null,
        lastAckOrSackAt: this.clock.now(),
        stallReported: false,
        pendingBytes: 0,
        pendingWrites: 0,
      }
      this.txStreams.set(streamId, tx)
    }
    return tx
  }

  private currentAck(streamId: number): number {
    return this.rxStreams.get(streamId)?.expected ?? 0
  }

  private effectiveInitialRto(): number {
    if (this.srttMs === null) {
      return Math.min(this.rtoMaxMs, Math.ceil(this.rtoMs * this.rtoBackoffFactor))
    }
    const rfcRto = this.srttMs + Math.max(50, 4 * this.rttvarMs)
    const floorRto = this.reliableTransport ? this.srttMs * 3 + 1500 : this.srttMs * 1.5 + 60
    return Math.min(this.rtoMaxMs, Math.max(this.rtoMs, Math.ceil(Math.max(rfcRto, floorRto))))
  }

  private recordRttSampleValue(sample: number, now: number): void {
    if (this.srttMs === null) {
      this.srttMs = sample
      this.rttvarMs = Math.max(15, sample * 0.25)
    } else {
      const err = Math.abs(this.srttMs - sample)
      this.rttvarMs = this.rttvarMs * 0.75 + err * 0.25
      this.srttMs = this.srttMs * 0.875 + sample * 0.125
    }
    if (this.minRttMs === null || sample <= this.minRttMs || now - this.minRttSetAt >= 30_000) {
      this.minRttMs = sample
      this.minRttSetAt = now
    }
    this.rtoBackoffFactor = 1
    this.consecutiveRtoEpisodes = 0
  }

  private onFragmentAcked(frag: TxFragment, now: number): void {
    if (frag.retransmitted) {
      const sinceLast = now - frag.lastSentAt
      const threshold = this.minRttMs !== null ? this.minRttMs * 0.5 : frag.rto * 0.4
      if (frag.txCount === 2 && sinceLast > 0 && sinceLast < threshold) {
        this.recordRttSampleValue(Math.max(0, now - frag.firstSentAt), now)
        if (this.lastLossRtoOnly && this.prevCwndBeforeLoss !== null) {
          this.cwnd = Math.min(this.windowSize, Math.max(this.cwnd, this.prevCwndBeforeLoss))
          this.ssthresh = Math.min(
            this.windowSize,
            Math.max(this.ssthresh, this.prevSsthreshBeforeLoss ?? this.ssthresh),
          )
          this.lastLossRtoOnly = false
        }
      }
      return
    }
    this.recordRttSampleValue(Math.max(0, now - frag.firstSentAt), now)
    this.lastLossRtoOnly = false
    if (this.minWindow >= this.windowSize) return
    if (this.cwnd < this.ssthresh) {
      this.cwnd = Math.min(this.windowSize, this.cwnd + 1)
    } else if (this.wMax > 0 && this.lossEpochAt > -Infinity) {
      const t = Math.max(0, (now - this.lossEpochAt) / 1000)
      const betaDrop = this.reliableTransport ? 0.3 : 0.2
      const k = Math.cbrt((this.wMax * betaDrop) / 0.4)
      const wCubic = 0.4 * Math.pow(t - k, 3) + this.wMax
      const renoInc = 1 / Math.max(1, Math.floor(this.cwnd))
      const cubicInc = wCubic > this.cwnd ? Math.min(1, (wCubic - this.cwnd) / Math.max(1, this.cwnd)) : renoInc
      this.cwnd = Math.min(this.windowSize, this.cwnd + Math.max(cubicInc, renoInc))
    } else {
      this.cwnd = Math.min(this.windowSize, this.cwnd + 1 / Math.max(1, Math.floor(this.cwnd)))
    }
  }

  private armRto(streamId: number, tx: TxStream, candidateDeadline?: number): void {
    if (this.closed || this.txStreams.get(streamId) !== tx) return
    if (tx.inflight.size === 0) {
      if (tx.rtoTimer !== null) {
        this.clock.clearTimeout(tx.rtoTimer)
        tx.rtoTimer = null
        tx.rtoTimerAt = Infinity
      }
      return
    }
    if (candidateDeadline !== undefined && tx.rtoTimer !== null && candidateDeadline >= tx.rtoTimerAt) {
      return
    }
    let earliest = Infinity
    for (const frag of tx.inflight.values()) {
      if (frag.deadline < earliest) earliest = frag.deadline
    }
    if (tx.rtoTimer !== null && tx.rtoTimerAt <= earliest) return
    if (tx.rtoTimer !== null) this.clock.clearTimeout(tx.rtoTimer)
    const delay = Math.max(0, earliest - this.clock.now())
    tx.rtoTimerAt = earliest
    tx.rtoTimer = this.clock.setTimeout(() => this.onStreamRto(streamId, tx), delay)
  }

  private onStreamRto(streamId: number, tx: TxStream): void {
    if (this.closed || this.txStreams.get(streamId) !== tx) return
    tx.rtoTimer = null
    tx.rtoTimerAt = Infinity
    const now = this.clock.now()
    const expired: number[] = []
    for (const [seq, frag] of tx.inflight) {
      if (frag.deadline <= now) expired.push(seq)
    }
    for (const seq of expired) {
      if (this.closed || this.txStreams.get(streamId) !== tx) return
      const current = tx.inflight.get(seq)
      if (current && current.deadline <= now) this.onRto(streamId, seq)
    }
    if (!this.closed && this.txStreams.get(streamId) === tx) {
      this.armRto(streamId, tx)
    }
  }

  private pump(streamId: number, tx: TxStream): void {
    if (this.closed) return
    const effectiveWindow = Math.min(this.windowSize, Math.max(1, Math.floor(this.cwnd)))
    const pacingRtt = this.minRttMs ?? this.srttMs
    const shouldPace = this.pacing && pacingRtt !== null && pacingRtt >= 5 && effectiveWindow >= 16
    if (shouldPace && tx.pacingTimer !== null) {
      if (tx.queueHead < tx.queue.length && tx.progressTimer === null) {
        tx.lastProgressAt = this.clock.now()
        this.armProgress(streamId, tx)
      }
      return
    }
    const pacingGain = this.cwnd < this.ssthresh ? 1.25 : 1.05
    const framesPerMs = shouldPace ? (effectiveWindow * pacingGain) / Math.max(5, pacingRtt as number) : Infinity
    const sliceMs = 2
    const maxCatchupMs = 4
    let pushed = false
    let minNewDeadline = Infinity
    while (tx.inflight.size < effectiveWindow && tx.nextSeq - tx.cumulative < effectiveWindow && tx.queueHead < tx.queue.length) {
      const now = this.clock.now()
      if (shouldPace) {
        if (tx.nextPaceAt < now - maxCatchupMs) tx.nextPaceAt = now
        if (tx.nextPaceAt > now + sliceMs) {
          if (pushed) this.armRto(streamId, tx, minNewDeadline)
          if (tx.progressTimer === null) {
            tx.lastProgressAt = now
            this.armProgress(streamId, tx)
          }
          const delayMs = Math.max(1, Math.min(20, Math.ceil(tx.nextPaceAt - now)))
          tx.pacingTimer = this.clock.setTimeout(() => {
            if (this.closed || this.txStreams.get(streamId) !== tx) return
            tx.pacingTimer = null
            this.pump(streamId, tx)
          }, delayMs)
          return
        }
      }
      const queued = tx.queue[tx.queueHead]!
      tx.queue[tx.queueHead] = undefined
      tx.queueHead += 1
      if (tx.queueHead === tx.queue.length) {
        tx.queue.length = 0
        tx.queueHead = 0
      } else if (tx.queueHead >= 256 && tx.queueHead * 2 >= tx.queue.length) {
        tx.queue = tx.queue.slice(tx.queueHead)
        tx.queueHead = 0
      }
      const seq = tx.nextSeq++
      const payload = queued.payload
      payload[0] = queued.fin ? STREAM_FLAG_FIN : 0
      payload.writeUInt32BE(seq, 1)
      const rto = this.effectiveInitialRto()
      const frag: TxFragment = {
        seq,
        payload,
        waiters: queued.waiters,
        finWaiter: queued.finWaiter,
        rto,
        firstSentAt: now,
        lastSentAt: now,
        txCount: 1,
        retransmitted: false,
        deadline: now + rto,
        telemetry: { at: now, lost: false, retransmits: 0, line: null },
      }
      if (frag.deadline < minNewDeadline) minNewDeadline = frag.deadline
      this.recordTelemetry(frag.telemetry, now)
      pushed = true
      const wasEmpty = tx.inflight.size === 0
      tx.inflight.set(seq, frag)
      if (wasEmpty) {
        tx.inflightSince = now
        tx.lastAckOrSackAt = now
        tx.stallReported = false
      }
      if (tx.progressTimer === null) {
        tx.lastProgressAt = now
        this.armProgress(streamId, tx)
      }
      frag.telemetry.line = this.trySendFrame(PeerFrameType.DATA, streamId, frag.payload, this.currentAck(streamId))
      if (shouldPace) {
        tx.nextPaceAt += 1 / framesPerMs
      }
    }
    if (pushed) this.armRto(streamId, tx, minNewDeadline)
    if (!this.closed && this.txStreams.get(streamId) === tx && tx.queueHead < tx.queue.length && tx.progressTimer === null) {
      tx.lastProgressAt = this.clock.now()
      this.armProgress(streamId, tx)
    }
  }

  private onRto(streamId: number, seq: number): void {
    if (this.closed) return
    const tx = this.txStreams.get(streamId)
    const frag = tx?.inflight.get(seq)
    if (!tx || !frag) return
    const now = this.clock.now()
    if (
      !tx.stallReported &&
      this.onStallSuspected !== undefined &&
      this.stallSuspectMs > 0 &&
      tx.inflightSince !== null &&
      now - tx.inflightSince >= this.stallSuspectMs &&
      now - tx.lastAckOrSackAt >= this.stallSuspectMs
    ) {
      tx.stallReported = true
      try {
        this.onStallSuspected(streamId)
      } catch {
      }
      if (this.closed || this.txStreams.get(streamId) !== tx || !tx.inflight.has(seq) || !tx.stallReported) {
        return
      }
    }
    const episodeWindow = this.effectiveInitialRto()
    if (now - this.lastLossAt >= episodeWindow) {
      if (this.srttMs === null) {
        this.consecutiveRtoEpisodes += 1
        if (this.consecutiveRtoEpisodes >= 2) {
          this.rtoBackoffFactor = Math.min(Math.max(1, this.rtoMaxMs / this.rtoMs), this.rtoBackoffFactor * 2)
        }
      }
      if (this.minWindow < this.windowSize) {
        this.prevCwndBeforeLoss = this.cwnd
        this.prevSsthreshBeforeLoss = this.ssthresh
        this.lastLossRtoOnly = true
        this.wMax = this.cwnd
        this.lossEpochAt = now
        this.ssthresh = Math.max(this.minWindow, Math.floor(this.cwnd / 2))
        this.cwnd = this.ssthresh
      }
      this.lastLossAt = now
    }
    frag.retransmitted = true
    frag.txCount += 1
    this.noteRetransmit(frag, now, true)
    frag.lastSentAt = now
    frag.rto = Math.min(frag.rto * 2, this.rtoMaxMs)
    frag.deadline = now + frag.rto
    this.trySendFrame(PeerFrameType.DATA, streamId, frag.payload, this.currentAck(streamId))
  }

  private onData(streamId: number, payload: Uint8Array, piggyAck: number): void {
    if (piggyAck > 0) this.applyCumulative(streamId, piggyAck)
    if (!ArrayBuffer.isView(payload) || payload.byteLength < STREAM_HEADER_BYTES || payload.byteLength > this.maxPayloadBytes) return
    if (this.isRetired(streamId) || (this.admissionClosed && !this.active.has(streamId))) {
      const terminal = this.terminal.get(streamId)
      if (terminal && terminal.until > this.clock.now() && terminal.ack > 0) {
        this.trySendFrame(PeerFrameType.SACK, streamId, EMPTY_SACK_BITMAP, terminal.ack)
      } else this.trySendFrame(PeerFrameType.RST, streamId, Buffer.alloc(0), 0)
      return
    }
    if (!this.admit(streamId)) {
      this.rememberRetired(streamId)
      this.trySendFrame(PeerFrameType.RST, streamId, Buffer.alloc(0), 0)
      return
    }
    const view = asBufferView(payload)
    const flags = view[0]
    const seq = view.readUInt32BE(1)
    const data = view.subarray(STREAM_HEADER_BYTES)
    const fin = (flags & STREAM_FLAG_FIN) !== 0
    let rx = this.rxStreams.get(streamId)
    if (!rx) {
      rx = { expected: 0, buffered: new Map(), gotFin: false, flushing: false, pendingAckFrames: 0, sackTimer: null }
      this.rxStreams.set(streamId, rx)
    }
    if (rx.gotFin || seq < rx.expected) {
      this.sendImmediateSack(streamId, rx)
      return
    }
    const expectedBefore = rx.expected
    const isDuplicate = rx.buffered.has(seq)
    if (!isDuplicate) {
      const reserve = seq === rx.expected ? 0 : Math.min(this.maxSessionBytes, this.maxStreams * ARQ_CHUNK_MAX_BYTES)
      if (rx.buffered.size >= RX_BUFFER_MAX - (seq === rx.expected ? 0 : 1) ||
          this.receiveBytes + data.length > this.maxSessionBytes - reserve) {
        this.sendImmediateSack(streamId, rx)
        return
      }
      rx.buffered.set(seq, { data: Buffer.from(data), fin })
      this.receiveBytes += data.length
    }
    this.flush(streamId, rx)
    if (this.closed || (!rx.gotFin && this.rxStreams.get(streamId) !== rx)) return
    if (
      this.sackCoalesceFrames > 1 &&
      !isDuplicate &&
      seq === expectedBefore &&
      rx.expected > expectedBefore &&
      rx.buffered.size === 0 &&
      !rx.gotFin &&
      this.rxStreams.get(streamId) === rx &&
      rx.pendingAckFrames + 1 < this.sackCoalesceFrames
    ) {
      rx.pendingAckFrames += 1
      if (rx.sackTimer === null) {
        rx.sackTimer = this.clock.setTimeout(() => {
          this.flushPendingSack(streamId, rx)
        }, this.sackCoalesceMs)
      }
      return
    }
    this.sendImmediateSack(streamId, rx)
  }

  private clearSackTimer(rx: RxStream): void {
    if (rx.sackTimer !== null) {
      this.clock.clearTimeout(rx.sackTimer)
      rx.sackTimer = null
    }
    rx.pendingAckFrames = 0
  }

  private flushPendingSack(streamId: number, rx: RxStream): void {
    if (this.closed || this.rxStreams.get(streamId) !== rx) return
    rx.sackTimer = null
    rx.pendingAckFrames = 0
    this.sendSack(streamId, rx)
  }

  private sendImmediateSack(streamId: number, rx: RxStream): void {
    this.clearSackTimer(rx)
    this.sendSack(streamId, rx)
  }

  private flush(streamId: number, rx: RxStream): void {
    if (rx.flushing) return
    rx.flushing = true
    try {
      for (;;) {
        const next = rx.buffered.get(rx.expected)
        if (!next) return
        if (this.onStreamData?.(streamId, next.data, next.fin) === false) return
        if (this.rxStreams.get(streamId) !== rx) return
        rx.buffered.delete(rx.expected)
        this.receiveBytes -= next.data.length
        rx.expected += 1
        const final = next.fin
        if (final) {
          rx.gotFin = true
          for (const fragment of rx.buffered.values()) this.receiveBytes -= fragment.data.length
          rx.buffered.clear()
        }
        if (final) { this.maybeClose(streamId); return }
      }
    } finally { rx.flushing = false }
  }

  private sendSack(streamId: number, rx: RxStream): void {
    if (rx.buffered.size === 0) {
      this.trySendFrame(PeerFrameType.SACK, streamId, EMPTY_SACK_BITMAP, rx.expected)
      return
    }
    let maxDelta = 0
    for (const [seq, fragment] of rx.buffered) {
      const delta = seq - rx.expected
      if (!fragment.fin && delta > maxDelta && delta < SACK_BITMAP_MAX_BITS) maxDelta = delta
    }
    const bitmapBytes =
      maxDelta < 64
        ? SACK_BITMAP_MIN_BYTES
        : Math.min(SACK_BITMAP_MAX_BYTES, ((maxDelta >> 3) + 8) & ~7)
    const bitmap = Buffer.alloc(bitmapBytes)
    for (const [seq, fragment] of rx.buffered) {
      const delta = seq - rx.expected
      if (!fragment.fin && delta > 0 && delta < SACK_BITMAP_MAX_BITS) bitmap[delta >> 3] |= 1 << (delta & 7)
    }
    this.trySendFrame(PeerFrameType.SACK, streamId, bitmap, rx.expected)
  }

  private onSack(streamId: number, payload: Uint8Array, ack: number): void {
    const tx = this.txStreams.get(streamId)
    const beforeCumulative = tx?.cumulative ?? 0
    const cumulativeAccepted = this.applyCumulative(streamId, ack, true)
    let settledAny = false
    if (ArrayBuffer.isView(payload) && ack >= 0) {
      const view = asBufferView(payload)
      const maxBytes = Math.min(view.byteLength, SACK_BITMAP_MAX_BYTES)
      if (tx && this.txStreams.get(streamId) === tx) {
        let sackNow: number | null = null
        for (let byteIdx = 0; byteIdx < maxBytes; byteIdx++) {
          const byte = view[byteIdx]
          if (byte === 0) continue
          const baseSeq = ack + (byteIdx << 3)
          for (let subBit = 0; subBit < 8; subBit++) {
            if ((byte & (1 << subBit)) !== 0) {
              const sackedSeq = baseSeq + subBit
              if (sackedSeq > tx.highestSacked) tx.highestSacked = sackedSeq
              const frag = tx.inflight.get(sackedSeq)
              if (!frag || frag.finWaiter) continue
              if (sackNow === null) sackNow = this.clock.now()
              this.onFragmentAcked(frag, sackNow)
              tx.inflight.delete(sackedSeq)
              this.settle(tx, frag)
              settledAny = true
            }
          }
        }
        if (settledAny && tx.inflight.size === 0) {
          if (tx.rtoTimer !== null) {
            this.clock.clearTimeout(tx.rtoTimer)
            tx.rtoTimer = null
            tx.rtoTimerAt = Infinity
          }
          tx.inflightSince = null
          tx.stallReported = false
        }
      }
    }
    if (tx && this.txStreams.get(streamId) === tx) {
      if (cumulativeAccepted || settledAny) this.pump(streamId, tx)
      if (this.txStreams.get(streamId) === tx && tx.inflight.size === 0 && tx.queueHead >= tx.queue.length) {
        this.clearProgressTimer(tx)
      }
    }
    const dupThresh = this.reliableTransport ? 1 : 3
    if (
      tx &&
      this.txStreams.get(streamId) === tx &&
      tx.highestSacked >= dupThresh &&
      tx.highestSacked >= tx.cumulative &&
      tx.inflight.size > 0
    ) {
      let inflightUpToHighest = 0
      for (const seq of tx.inflight.keys()) {
        if (seq > tx.highestSacked) break
        inflightUpToHighest += 1
      }
      if (inflightUpToHighest > 0) {
        const now = this.clock.now()
        const fastCooldownMs = Math.max(20, (this.srttMs ?? this.rtoMs) * 0.75)
        let idx = 0
        let fastSent = 0
        let minFastDeadline = Infinity
        for (const [seq, frag] of tx.inflight) {
          if (seq > tx.highestSacked) break
          const unackedAbove = inflightUpToHighest - 1 - idx
          const sackedAbove = tx.highestSacked - seq - unackedAbove
          idx += 1
          if (sackedAbove < dupThresh) break
          if (frag.txCount > 1 && now - frag.lastSentAt < fastCooldownMs) continue
          frag.retransmitted = true
          frag.txCount += 1
          this.noteRetransmit(frag, now, true)
          frag.lastSentAt = now
          frag.rto = this.effectiveInitialRto()
          frag.deadline = now + frag.rto
          if (frag.deadline < minFastDeadline) minFastDeadline = frag.deadline
          this.trySendFrame(PeerFrameType.DATA, streamId, frag.payload, this.currentAck(streamId))
          fastSent += 1
          if (fastSent >= 8) break
        }
        if (fastSent > 0) this.armRto(streamId, tx, minFastDeadline)
        if (
          fastSent > 0 &&
          this.minWindow < this.windowSize &&
          now - this.lastLossAt >= Math.max(20, this.srttMs ?? this.rtoMs)
        ) {
          this.wMax = this.cwnd
          this.lossEpochAt = now
          this.lastLossRtoOnly = false
          const beta = this.reliableTransport ? 0.7 : 0.8
          this.ssthresh = Math.max(this.minWindow, Math.floor(this.cwnd * beta))
          this.cwnd = this.ssthresh
          this.lastLossAt = now
        }
      }
    }
    if (
      tx &&
      this.txStreams.get(streamId) === tx &&
      ack === beforeCumulative &&
      ack === tx.cumulative &&
      ack <= tx.nextSeq &&
      (tx.inflight.size > 0 || tx.queueHead < tx.queue.length)
    ) {
      tx.lastAckOrSackAt = this.clock.now()
      tx.stallReported = false
      const remaining = tx.lastProgressAt + 3 * this.retryTimeoutMs - this.clock.now()
      if (remaining > 0) {
        this.armProgress(streamId, tx, Math.min(this.retryTimeoutMs, remaining))
      }
    }
  }

  private applyCumulative(streamId: number, ack: number, deferPump = false): boolean {
    if (ack <= 0) return false
    const tx = this.txStreams.get(streamId)
    if (!tx || ack < tx.cumulative || ack > tx.nextSeq) return false
    const now = this.clock.now()
    tx.lastAckOrSackAt = now
    tx.stallReported = false
    if (ack - 1 > tx.highestSacked) tx.highestSacked = ack - 1
    if (ack > tx.cumulative) {
      tx.cumulative = ack
      tx.lastProgressAt = now
      this.armProgress(streamId, tx)
    }
    for (const [seq, frag] of tx.inflight) {
      if (seq >= ack) break
      this.onFragmentAcked(frag, now)
      tx.inflight.delete(seq)
      this.settle(tx, frag)
    }
    if (!deferPump) this.pump(streamId, tx)
    if (this.txStreams.get(streamId) !== tx) return true
    if (tx.inflight.size === 0 && tx.queueHead >= tx.queue.length) {
      this.clearProgressTimer(tx)
    }
    if (tx.inflight.size === 0) {
      if (tx.rtoTimer !== null) {
        this.clock.clearTimeout(tx.rtoTimer)
        tx.rtoTimer = null
        tx.rtoTimerAt = Infinity
      }
      tx.inflightSince = null
      tx.stallReported = false
    }
    this.maybeClose(streamId)
    return true
  }

  private settle(tx: TxStream, frag: TxFragment): void {
    for (const waiter of frag.waiters) {
      waiter.remaining -= 1
      if (waiter.remaining <= 0) waiter.resolve()
    }
    frag.waiters = []
    if (frag.finWaiter) {
      tx.finAcked = true
      frag.finWaiter.remaining -= 1
      if (frag.finWaiter.remaining <= 0) frag.finWaiter.resolve()
      frag.finWaiter = null
    }
  }

  private teardownTx(streamId: number, tx: TxStream | undefined, error: Error): void {
    if (!tx) return
    this.clearProgressTimer(tx)
    this.clock.clearTimeout(tx.rtoTimer)
    tx.rtoTimer = null
    tx.rtoTimerAt = Infinity
    this.clock.clearTimeout(tx.pacingTimer)
    tx.pacingTimer = null
    for (const frag of tx.inflight.values()) {
      for (const waiter of frag.waiters) waiter.reject(error)
      frag.finWaiter?.reject(error)
    }
    for (let i = tx.queueHead; i < tx.queue.length; i += 1) {
      const queued = tx.queue[i]!
      for (const waiter of queued.waiters) waiter.reject(error)
      queued.finWaiter?.reject(error)
    }
    tx.inflight.clear()
    tx.queue.length = 0
    tx.queueHead = 0
    this.txStreams.delete(streamId)
  }
}
