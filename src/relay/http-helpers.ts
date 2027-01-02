import type { IncomingMessage, ServerResponse } from 'node:http'
import { promisify } from 'node:util'
import { gzip } from 'node:zlib'
import {
  readJsonObjectBody,
  type JsonObjectBodyResult,
  type ReadJsonObjectBodyOptions,
} from '../http-json-body.js'
import { isPlainObject } from '../plain-object.js'
import type { NormalizedAdapter } from '../plugin-adapter-core.js'
import type { BridgePolicyEvaluator, BridgeRegistry, ServerPluginEntry } from '../plugin-bridge.js'
import type { PluginLoopback } from '../plugin-loopback.js'
import type { PluginTunnelRoutes } from '../plugin-tunnel.js'

const MAX_BODY_BYTES = 1024 * 1024
export const ZR_GZIP_MIN_BYTES = 1024
export const DEFAULT_END_DRAIN_TIMEOUT_MS = 5_000
export const DRAIN_SLACK_BYTES = 8 * 1024 * 1024
export const DRAIN_DEADLINE_MS = 10_000

const MAX_MESSAGE_CHARS = 500
const DSH_ERROR_CODE = /^[a-z][a-zA-Z-]*\/[a-zA-Z-]+$/

export const gzipAsync = promisify(gzip)

export const PAYLOAD_TOO_LARGE = Object.freeze({
  ok: false,
  error: { code: 'payload-too-large', details: {} },
})

/** The per-stream uplink window the client may advertise (TA-1): how many
 * bytes the host's uplink inbox buffers before it stops draining, and the
 * per-frame framing overhead it charges against that budget. The relay
 * forwards it verbatim — only the shape is validated, the numbers are the
 * host's own contract with itself. */
export interface RelayUplinkWindow {
  maxBytes: number
  frameOverheadBytes: number
}

/** Shape of the `typertGateway` service this route needs (measured live,
 * docs/spike-relay.md §2.1: invoke returns the unwrapped business value and
 * throws errors carrying a string `code`; stream opens one `mode: 'stream'`
 * method and resolves to an async iterable of its frames). Declared
 * structurally instead of augmenting `Context`: the providing package is not
 * a devDependency here, and a local augmentation could collide with its own
 * once that changes.
 *
 * T32 adds the two event surfaces, both OPTIONAL: only `$zr/events` and
 * `relay/v1/event-result` touch them, so a composition (or test fake) without
 * them keeps every other route working and the event routes answer
 * `gateway/service-unavailable`.
 *
 * - `wireStream.open('$events', …)` is the ONLY way to the forwarded-event
 *   stream — `gw.stream({namespace:'$events'})` refuses with
 *   `gateway/invocation-unavailable` (docs/spike-relay.md §2.1 坑 1). It
 *   resolves to an async iterable whose first frame is the `ready` frame.
 * - `dispatchRpc('$events/result', payload, signal, peer)` is the only way to
 *   answer a forwarded waterfall — the gateway special-cases the endpoint
 *   before its typert dispatch — and returns the `{ok,…}` envelope itself.
 */
export interface RelayGateway {
  invoke(call: { namespace: string; method: string; args: unknown; signal?: AbortSignal; peer?: unknown }): Promise<unknown>
  stream(call: {
    namespace: string
    method: string
    args: unknown
    signal?: AbortSignal
    peer?: unknown
    /** TA-1: the duplex uplink queue (a duplex method like `terminal/attach`
     * reads keystrokes/resize frames from it). Absent on one-direction
     * streams — the field's presence IS the duplex flag. */
    uplink?: AsyncIterable<unknown>
    /** TA-1: the client's advertised uplink window, forwarded verbatim. */
    uplinkWindow?: RelayUplinkWindow
  }): Promise<AsyncIterable<unknown>>
  /** The host's wire adapter, shared by the WebSocket mux and the local
   * transports. `open` is the async 0.2.0 method. */
  wireStream?: {
    open(endpoint: string, payload: unknown, uplink: unknown, peer: unknown, signal: AbortSignal | undefined): unknown
  }
  /** The host's `/api` dispatch, owning the `$events/result` special case. */
  dispatchRpc?(
    endpoint: string,
    payload: unknown,
    signal: AbortSignal | undefined,
    peer: unknown,
  ): Promise<unknown>
}

/** What the handshake reports about this server. `serverName` is a CALLBACK
 * on purpose: the row value is a volatile (`{ get() }` wrapped) setting that
 * can change without restarting the plugin row, so it must be recomputed at
 * handshake time, not snapshotted at registration. `fingerprints` is a
 * callback too (T42), awaited per handshake so a just-restarted server never
 * serves a stale map; a THROWN compute degrades to the empty map here so a
 * broken fingerprint source can never fail the handshake itself — the
 * client's comparison judges every group `unavailable`, never `different`.
 * `plugins` is the same discipline for the plugin bridge (PB-2): computed
 * FRESH per handshake (the local registry and the row's consent map are both
 * live), a THROWN compute degrades to the empty table — the handshake still
 * succeeds and the client reads every local plugin `not-on-server`. */
export interface RelayServerInfo {
  serverId: string
  serverName: () => string
  dshVersion: string
  fingerprints?: () => Record<string, string> | Promise<Record<string, string>>
  plugins?: (device?: string) => Record<string, ServerPluginEntry>
}

export interface RelayPluginBridge {
  /** THIS process's bridge declaration registry (the `zenRemote` service's
   * backing table) — the source of truth for "which plugin, which version,
   * which routes". */
  registry: BridgeRegistry
  /** The row's per-plugin whole-machine-data consent, read LIVE per request
   * (a volatile row field — never snapshotted). */
  getConsent: (device?: string) => Record<string, boolean>
  /** The loopback executor performing the actual plugin GET. */
  loopback: PluginLoopback
  /** The WebSocket byte tunnel's server half (PB-10). Absent — a wiring
   * that predates the tunnels — and the three `plugin-tunnel` routes
   * answer 501 `unsupported` like an unwired bridge. */
  tunnel?: PluginTunnelRoutes
  /** The validated adapters (PB-11), as the wiring registered them.
   * Absent/empty — the pluggable default — and `v1/plugin` serves
   * cooperative declarations only, exactly as before. */
  adapters?: readonly NormalizedAdapter[]
  /** Live adapter reader so runtime reconciliation swaps adapters without
   * rebuilding the relay handler. Takes precedence over `adapters`. */
  getAdapters?: () => readonly NormalizedAdapter[]
  /** Optional policy evaluator enforcing server-side allow/deny rules. */
  evaluatePolicy?: BridgePolicyEvaluator
}

export type RelaySubHandler = (req: IncomingMessage, res: ServerResponse, pathname: string) => Promise<void> | false

export type KnownCursorEvalResult =
  | { mode: 'full'; snapshot: Record<string, unknown> }
  | {
      mode: 'unchanged'
      cursor: number
      header?: unknown
      hasMore: boolean
      projections?: unknown
      assistantStream?: unknown
    }
  | {
      mode: 'delta'
      baseCursor: number
      cursor: number
      header?: unknown
      records: unknown[]
      hasMore: boolean
      projections?: unknown
      assistantStream?: unknown
    }

export function headerValue(req: IncomingMessage, name: string): string | undefined {
  const raw = req.headers[name]
  const value = Array.isArray(raw) ? raw[0] : raw
  return typeof value === 'string' ? value : undefined
}

export function deviceNameHeaderOf(req: IncomingMessage): string | undefined {
  const raw = headerValue(req, 'x-zen-remote-device-name')
  if (raw === undefined || raw === '') return undefined
  try {
    const decoded = decodeURIComponent(raw)
    return decoded === '' ? undefined : decoded
  } catch {
    return undefined
  }
}

function responseJsonBytes(res: ServerResponse, status: number, bytes: Buffer): void {
  res.setHeader('Content-Type', 'application/json; charset=utf-8')
  res.setHeader('Content-Length', String(bytes.length))
  res.setHeader('Cache-Control', 'no-store')
  res.setHeader('X-Content-Type-Options', 'nosniff')
  res.setHeader('Content-Security-Policy', "default-src 'none'; frame-ancestors 'none'")
  res.writeHead(status)
  res.end(bytes)
}

export function responseJson(res: ServerResponse, status: number, body: unknown): void {
  responseJsonBytes(res, status, Buffer.from(JSON.stringify(body)))
}

/** Whether the client opted into negotiated `x-zr-content-encoding: gzip`. */
export function acceptsZrGzip(req: IncomingMessage): boolean {
  const raw = req.headers['x-zr-accept-encoding']
  const text = Array.isArray(raw) ? raw.join(',') : raw
  if (typeof text !== 'string' || text === '') return false
  return text.split(',').some((part) => {
    const [encoding, ...params] = part.split(';')
    if (encoding?.trim().toLowerCase() !== 'gzip') return false
    return !params.some((p) => /^q=0(?:\.0+)?$/i.test(p.trim()))
  })
}

export async function responseCompressedJson(
  req: IncomingMessage,
  res: ServerResponse,
  status: number,
  payload: unknown,
): Promise<void> {
  const raw = Buffer.from(JSON.stringify(payload), 'utf8')
  if (status !== 200 || !acceptsZrGzip(req) || raw.byteLength < ZR_GZIP_MIN_BYTES) {
    responseJsonBytes(res, status, raw)
    return
  }
  let compressed: Buffer
  try {
    compressed = await gzipAsync(raw, { level: 1 })
  } catch {
    if (!res.writableEnded && !res.destroyed && !res.headersSent) responseJsonBytes(res, status, raw)
    return
  }
  if (res.writableEnded || res.destroyed || res.headersSent) return
  if (compressed.byteLength >= raw.byteLength) {
    responseJsonBytes(res, status, raw)
    return
  }
  res.setHeader('Content-Type', 'application/octet-stream')
  res.setHeader('Content-Length', String(compressed.byteLength))
  res.setHeader('Cache-Control', 'no-store')
  res.setHeader('X-Content-Type-Options', 'nosniff')
  res.setHeader('Content-Security-Policy', "default-src 'none'; frame-ancestors 'none'")
  res.setHeader('x-zr-content-encoding', 'gzip')
  res.writeHead(status)
  res.end(compressed)
}

export async function readBodyOrRespond(
  req: IncomingMessage,
  res: ServerResponse,
  cap = MAX_BODY_BYTES,
): Promise<Record<string, unknown> | undefined> {
  const opts: ReadJsonObjectBodyOptions = {
    maxBytes: cap,
    emptyBodyMode: 'zero-bytes',
    oversizeMode: 'drain',
  }
  const read: JsonObjectBodyResult = await readJsonObjectBody(req, opts)
  if (read.kind === 'too-large') {
    responseJson(res, 413, PAYLOAD_TOO_LARGE)
    return undefined
  }
  if (read.kind === 'invalid') {
    responseJson(res, 400, { ok: false, error: { code: 'bad-request' } })
    return undefined
  }
  return read.body
}

export function isValidKnownCursor(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= -1
}

function unwrapSnapshotRecordSeq(record: unknown): number | undefined {
  if (!isPlainObject(record)) return undefined
  const ev = record.type === 'event' && isPlainObject(record.event) ? record.event : record
  return typeof ev.seq === 'number' && Number.isSafeInteger(ev.seq) ? ev.seq : undefined
}

/**
 * Shared pure evaluator for `knownCursor` incremental snapshot negotiation
 * across `/v1/session-snapshot` and `/v1/stream` (`session/follow`).
 */
export function evaluateKnownCursor(frame: unknown, knownCursor: unknown): KnownCursorEvalResult {
  if (!isPlainObject(frame) || frame.type !== 'snapshot') {
    return { mode: 'full', snapshot: isPlainObject(frame) ? frame : {} }
  }
  const cursor = frame.cursor
  const records = frame.records
  const hasActiveAttempt = isPlainObject(frame.assistantStream) && frame.assistantStream.activeAttempt !== undefined
  if (
    !isValidKnownCursor(knownCursor) ||
    !isValidKnownCursor(cursor) ||
    !Array.isArray(records) ||
    hasActiveAttempt
  ) {
    return { mode: 'full', snapshot: frame }
  }
  if (cursor === knownCursor) {
    return {
      mode: 'unchanged',
      cursor,
      ...(frame.header !== undefined ? { header: frame.header } : {}),
      hasMore: Boolean(frame.hasMore),
      ...(frame.projections !== undefined ? { projections: frame.projections } : {}),
      ...(frame.assistantStream !== undefined ? { assistantStream: frame.assistantStream } : {}),
    }
  }
  if (cursor > knownCursor) {
    let expectedSeq = knownCursor + 1
    const deltaRecords: unknown[] = []
    let contiguous = true
    for (const rec of records) {
      const seq = unwrapSnapshotRecordSeq(rec)
      if (seq === undefined) {
        contiguous = false
        break
      }
      if (seq <= knownCursor) continue
      if (seq === expectedSeq && seq <= cursor) {
        deltaRecords.push(rec)
        expectedSeq += 1
      } else {
        contiguous = false
        break
      }
    }
    if (contiguous && expectedSeq === cursor + 1) {
      return {
        mode: 'delta',
        baseCursor: knownCursor,
        cursor,
        ...(frame.header !== undefined ? { header: frame.header } : {}),
        records: deltaRecords,
        hasMore: Boolean(frame.hasMore),
        ...(frame.projections !== undefined ? { projections: frame.projections } : {}),
        ...(frame.assistantStream !== undefined ? { assistantStream: frame.assistantStream } : {}),
      }
    }
  }
  return { mode: 'full', snapshot: frame }
}

const MAX_DETAIL_STRING_ARRAY_ITEMS = 256

export interface ErrorEnvelopeOptions {
  readonly allowStringArrayKeys?: ReadonlySet<string>
}

function errorOf(
  error: unknown,
  options?: ErrorEnvelopeOptions,
): { code: string; message?: string; details?: Record<string, unknown> } {
  const code =
    error !== null && typeof error === 'object' && typeof (error as { code?: unknown }).code === 'string'
      ? (error as { code: string }).code
      : ''
  if (!DSH_ERROR_CODE.test(code)) return { code: 'internal' }
  if (code.endsWith('/internal')) return { code }
  const text = error instanceof Error ? error.message : String(error)
  const raw = (error as { details?: unknown }).details
  const details: Record<string, unknown> = {}
  const allowStringArrayKeys = options?.allowStringArrayKeys
  if (isPlainObject(raw)) {
    for (const [key, value] of Object.entries(raw).slice(0, 16)) {
      if (typeof value === 'string') details[key] = value.slice(0, MAX_MESSAGE_CHARS)
      else if (typeof value === 'number' || typeof value === 'boolean' || value === null) details[key] = value
      else if (
        allowStringArrayKeys?.has(key) === true &&
        Array.isArray(value) &&
        value.every((item): item is string => typeof item === 'string' && item !== '')
      ) {
        details[key] = value.slice(0, MAX_DETAIL_STRING_ARRAY_ITEMS).map((item) => item.slice(0, MAX_MESSAGE_CHARS))
      }
    }
  }
  const out: { code: string; message?: string; details?: Record<string, unknown> } = {
    code,
    message: text.slice(0, MAX_MESSAGE_CHARS),
  }
  if (Object.keys(details).length > 0) out.details = details
  return out
}

export function errorEnvelopeOf(
  error: unknown,
  options?: ErrorEnvelopeOptions,
): { ok: false; error: Record<string, unknown> } {
  const { code, message, details } = errorOf(error, options)
  const inner: Record<string, unknown> = message === undefined ? { code } : { code, message }
  if (details !== undefined) inner.details = details
  return { ok: false, error: inner }
}

export function hangUpOf(res: ServerResponse): AbortSignal {
  const controller = new AbortController()
  res.once('close', () => {
    if (!res.writableEnded) controller.abort()
  })
  return controller.signal
}

export function drainUpload(
  req: IncomingMessage,
  fromBytes: number,
  deadlineMs: number,
  slackBytes = DRAIN_SLACK_BYTES,
): Promise<void> {
  return new Promise((resolve) => {
    let size = fromBytes
    let settled = false
    const timer = setTimeout(() => {
      req.destroy()
      finish()
    }, deadlineMs)
    if (typeof timer.unref === 'function') timer.unref()
    const onData = (chunk: Buffer): void => {
      size += chunk.byteLength
      if (size - fromBytes > slackBytes) {
        req.destroy()
        finish()
      }
    }
    const finish = (): void => {
      if (settled) return
      settled = true
      req.off('data', onData)
      req.off('end', finish)
      req.off('error', finish)
      req.off('close', finish)
      clearTimeout(timer)
      resolve()
    }
    req.on('data', onData)
    req.once('end', finish)
    req.once('error', finish)
    req.once('close', finish)
    req.resume()
  })
}
