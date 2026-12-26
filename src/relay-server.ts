import { withPeer } from './owner-peer.js'
import { controlProjectionFrame, normalizeLegacySearchItem } from './merge-streams.js'
import { randomBytes, timingSafeEqual } from 'node:crypto'
import { Readable, Transform } from 'node:stream'
import { realpathSync } from 'node:fs'
import { createRequire } from 'node:module'
import { homedir } from 'node:os'
import { join, posix, resolve, win32 } from 'node:path'
import { pathToFileURL } from 'node:url'
import { promisify } from 'node:util'
import { gzip } from 'node:zlib'
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { ShareStore } from './share-store.js'
import { createDeferredRewindTracker, type DeferredRewindTracker } from './share-ops.js'
import { ensureServerIdMigrated, readStateFile, STATE_FILE_NAME, writeStateFile } from './state-store.js'
import { decideHttpRoute, decideInvoke, decideStream, decideUploadQuery, parseEventResultBody } from './relay-access.js'
import { isEndpointMissingError } from './catalog-compat.js'
import {
  isEventId,
  isForwardableCancel,
  isForwardableWaterfall,
  parseForwardableSessionEmit,
} from './shared/events-forward-guard.js'
import {
  createForgeStatesState,
  createWorkspaceFollowState,
  filterControlFrame,
  filterJobListFrame,
  filterModelCatalogResult,
  filterSessionListResult,
  filterSessionSearchResult,
  filterSessionSearchStreamFrame,
  filterSessionStatusFrame,
  filterWorkspaceFrame,
  filterWorkspaceValueResult,
  type ForgeStatesState,
  type SessionReadState,
} from './relay-filter.js'
import { SESSION_REFERENCE_URI, collectReferenceTexts, decodeSessionReferenceUri } from './session-reference.js'
import type { ServerPluginEntry, BridgeRegistry, PluginIdentityDescriptor } from './plugin-bridge.js'
import { matchPluginIdentity, routeMethodsOf, routeMaxBodyOf } from './plugin-bridge.js'
import { createPluginTunnel, validatePluginCall, type PluginTunnelRoutes } from './plugin-tunnel.js'
import type { PluginLoopback } from './plugin-loopback.js'
import { isLoopbackAuthError } from './plugin-loopback.js'
import {
  BINARY_ENVELOPE_ENCODING,
  BINARY_ENVELOPE_REQUEST_HEADER,
  INVOKE_BINARY_RESULT_METHODS,
  encodeBinaryEnvelope,
  markInvokeBinary,
} from './invoke-binary.js'
import { IF_VERSION_HEADER } from './preview-cache.js'
import { MAX_INVOKE_BODY_BYTES, MAX_UPLOAD_BYTES } from './upload-limits.js'
import type { NormalizedAdapter, AdapterVerdict } from './plugin-adapter-core.js'
import { matchAdapterRoute, adapterTailShapeViolation, locateAdapterIds, adapterOwnsRegistryEntry, AdapterMultiValueQueryError } from './plugin-adapter-core.js'
import { createRelayWorkspaceHandler } from './relay-workspace.js'
import type { RemoteFsLimiter } from './remote-fs.js'
import { isPlainObject } from './plain-object.js'

/**
 * Registration prefix on the host webServer. Deliberately WITHOUT the
 * trailing slash: the webserver matches a prefix route as `pathname === p ||
 * pathname.startsWith(p + '/')`, so a trailing slash here would match only
 * `…/relay//…` shapes and never `…/relay/ping`.
 */
export const RELAY_PREFIX = '/_dsh/zen-remote/relay'

const RELAY_PROTOCOL = 1

const MAX_BODY_BYTES = 1024 * 1024

export { MAX_UPLOAD_BYTES }

/** The `/api` route the upload channel dispatches into, verbatim from the
 * host's own registration (RT dsh-client-file-upload lib/index.js:73). */
export const UPLOAD_HTTP_PATH = '/api/session/uploadFileBinary'

/**
 * The duplex uplink's buffering ceiling (TA-1): how many bytes of
 * not-yet-consumed uplink frames one live stream may hold — the same budget
 * the host's own stream inbox applies (`DEFAULT_STREAM_INBOX_BYTES`), so a
 * stalled terminal consumer backs up at exactly the point the local session
 * would have. Past it the `/v1/stream-uplink` route answers 413
 * `uplink-overflow` and the stream is aborted.
 */
export const MAX_STREAM_UPLINK_BYTES = 262_144

/** The per-stream uplink window the client may advertise (TA-1): how many
 * bytes the host's uplink inbox buffers before it stops draining, and the
 * per-frame framing overhead it charges against that budget. The relay
 * forwards it verbatim — only the shape is validated, the numbers are the
 * host's own contract with itself. */
export interface RelayUplinkWindow {
  maxBytes: number
  frameOverheadBytes: number
}

const MAX_MESSAGE_CHARS = 500

const DSH_ERROR_CODE = /^[a-z][a-zA-Z-]*\/[a-zA-Z-]+$/

const MAX_STREAMS_PER_DEVICE = 32

const MAX_INVOKES_PER_DEVICE = 32

const MAX_UPLOADS_PER_DEVICE = 8

const MAX_PLUGIN_REQUESTS_PER_DEVICE = 8

const MAX_SNAPSHOTS_PER_DEVICE = 2

const MAX_SNAPSHOTS_GLOBAL = 3

const EVENT_REGISTRY_LIMIT = 500

const DEFAULT_HEARTBEAT_MS = 15_000

const DEFAULT_END_DRAIN_TIMEOUT_MS = 5_000

const DEFAULT_UPLOAD_CAP_BYTES = MAX_UPLOAD_BYTES

function deviceNameHeaderOf(req: IncomingMessage): string | undefined {
  const raw = headerValue(req, 'x-zen-remote-device-name')
  if (raw === undefined || raw === '') return undefined
  try {
    const decoded = decodeURIComponent(raw)
    return decoded === '' ? undefined : decoded
  } catch {
    return undefined
  }
}

const JOB_CACHE_LIMIT = 1024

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

export interface RelayHandlerOptions {
  /** The per-apply shared secret; an empty one refuses every request. */
  secret: string
  /** The shared-session table deciding reachability. */
  store: ShareStore
  /** The host gateway service invokes and streams go through. */
  gateway: RelayGateway
  serverInfo: RelayServerInfo
  /** Ancestor lookup for subagent reachability; defaults to "no parent". */
  parentOf?: (id: string) => string | undefined
  /** Shared coordinator pausing `onSessionCreated` while relay `rewind/rewind` awaits. */
  deferredRewinds?: DeferredRewindTracker
  hasRewind?: () => boolean
  /** Live volatile toggle authorizing paired remote clients to inspect and
   * select this host's remote execution environments (`environmentOption/*`).
   * Defaults to `false` (off). */
  getAllowRemoteEnvironments?: () => boolean
  /** Live volatile toggle authorizing paired remote clients to browse
   * directories and manage workspaces. Defaults to `false` when omitted. */
  getAllowRemoteWorkspaceManage?: () => boolean
  /** Live volatile optional directory allowlist for remote workspace browsing
   * and management. Empty means full account-readable filesystem. */
  getRemoteWorkspaceRoots?: () => readonly string[]
  /** Live probe reporting whether this Host exposes workspace create, rename,
   * delete, and updateEnvironment RPCs. */
  hasWorkspaceManageSupport?: () => boolean
  /** Shared concurrency limiter guarding Host filesystem operations. */
  fsLimiter?: RemoteFsLimiter
  /** Authoritative Host session activity probe (e.g. Cordis `workspace/session-activity`
   * waterfall) consulted before deleting a workspace. */
  checkSessionActivity?: (sessionId: string, signal: AbortSignal) => Promise<readonly unknown[]>
  /** Resolve the local workspace root directory for a session when bridging
   * cross-version `workspaceFiles/*` payloads. */
  resolveWorkspaceLocalRoot?: (
    sessionId: string,
    signal: AbortSignal,
  ) => Promise<string | undefined> | string | undefined
  /** Read archived session IDs for `session/searchStream` unary fallback filtering. */
  getArchivedSessionIds?: (
    signal: AbortSignal,
  ) => Promise<ReadonlySet<string> | readonly string[] | undefined> | ReadonlySet<string> | readonly string[] | undefined
  /** The host's `/api` shared-fetch dispatcher (T41b), probed lazily per
   * request: `undefined` — no connection service, or no shared handler —
   * answers 501 `unsupported` instead of touching the network. The wiring
   * builds it from `connection.createSharedFetchHandler('/api').fetch`
   * (dsh-client-connection), the in-process entry that dispatches a
   * synthetic Request to the same exact-fetch route table the browser's
   * `/api` transport uses — no loopback HTTP, no login state. */
  getApiFetch?: () => ((request: Request) => Promise<Response>) | undefined
  /** The owner Peer every gateway call is made as (DSH 0.2.1-alpha.3+
   * requires one; `$events` and `$events/result` need an owner Peer with
   * `interactions: 'answer'`, the SAME one for both). Built by
   * {@link createOwnerPeerSource}; absent or answering undefined keeps the
   * pre-alpha.3 behavior (the host defaults the Peer). */
  getPeer?: () => unknown
  /** Stream heartbeat interval in ms (a `{"type":"ping"}` line that keeps
   * reverse proxies from timing the idle stream away); defaults to 15000.
   * Tests inject a small value. */
  heartbeatMs?: number
  /** How long a stream's finish may wait for a backed-up write buffer to
   * drain before the response is destroyed (T43-A: a client that stopped
   * reading must not pin the viewer count and the device budget forever);
   * defaults to 5000. Tests inject a small value. */
  endDrainTimeoutMs?: number
  /** The binary upload channel's byte cap (T51); defaults to
   * {@link MAX_UPLOAD_BYTES} (500 MiB). Tests inject a small value so the
   * Content-Length and streaming-count refusals stay cheap to drive. */
  uploadCapBytes?: number
  /** The JSON invoke route's body byte cap; defaults to
   * {@link MAX_INVOKE_BODY_BYTES} (72 MiB). Tests inject a small value so
   * accept/413 checks stay cheap to drive. */
  maxInvokeBodyBytes?: number
  /** How long an upload refusal's tail drain may run before the socket is
   * destroyed (the {@link DRAIN_DEADLINE_MS} bound); defaults to 10000.
   * Tests inject a small value so the deadline path stays cheap to drive. */
  drainDeadlineMs?: number
  /** How many extra bytes past `fromBytes` an upload refusal's tail drain
   * swallows before destroying the socket (the {@link DRAIN_SLACK_BYTES}
   * bound); defaults to 8 MiB. Tests inject a small value. */
  drainSlackBytes?: number
  /** Stream frame compressor; defaults to zlib gzip level 1. Tests inject a
   * controllable implementation. */
  compressFrame?: (input: Buffer) => Promise<Buffer>
  /** The plugin bridge's server half (PB-3). Absent — a wiring that never
   * mounted it, old tests — and `POST relay/v1/plugin` answers 501
   * `unsupported`, exactly like the `/api` passthrough without a dispatcher. */
  pluginBridge?: {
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
  }
}

/**
 * The relay route handler plus its introspection surface. A function WITH
 * properties on purpose: the webServer registration wants exactly a request
 * handler, and the "who is looking" badge (a later UI task) wants the
 * per-session viewer counts — while the row-reload path (T22b-fix) needs to
 * tear every open stream down with the handler that owns it.
 */
export interface RelayHandler {
  (req: IncomingMessage, res: ServerResponse): Promise<void>
  /** How many session-scoped relay streams currently reference the session
   * (across all devices). */
  viewerCount(sessionId: string): number
  /** End every currently open stream: each client gets one
   * `error{code:'server-restart'}` line, then the response ends (a client
   * that stopped reading is destroyed after {@link RelayHandlerOptions.endDrainTimeoutMs}),
   * the upstream subscription aborts and every counter/listener cleans up —
   * including the handler's own share-table subscriptions, so a table change
   * after the close never reaches this handler again (T43-B). A plugin row
   * reload builds a new handler and share table; without this the streams of
   * the OLD handler would keep pushing, unreachable by any unshare. */
  closeAll(reason: string): void
}

const SERVER_ID_PATTERN = /^[0-9a-f]{8}$/

const SERVER_ID_FILE = STATE_FILE_NAME

/**
 * Read the persisted server id, creating (and persisting) one on first use.
 * A pre-multi-server `zen-remote-server.json` identity migrates in first
 * (and its file is deleted) — an upgraded host keeps its id, so paired
 * devices never see a stranger. A missing file is the normal first run; an
 * unreadable or damaged file must never take the host down, so every failure
 * degrades to a fresh per-process id that simply is not remembered across
 * restarts.
 */
export function loadServerId(home: string): string {
  const file = join(home, SERVER_ID_FILE)
  ensureServerIdMigrated(file)
  try {
    const state = readStateFile(file)
    if (state.serverId !== undefined && SERVER_ID_PATTERN.test(state.serverId)) return state.serverId
  } catch {
  }
  const id = randomBytes(4).toString('hex')
  try {
    writeStateFile(file, (current) => ({ ...current, version: 1, serverId: id }))
  } catch {
  }
  return id
}

/**
 * The DSH version reported in the handshake: `DSH_CLIENT_VERSION` when the
 * host sets it, else the version of the `@deepseek-ai/dsh` package resolved
 * from here (compositions without that package installed — tests, Electron —
 * report `'unknown'`). Never throws.
 */
/**
 * Return the OS home directory with symlinks and Windows 8.3 short names
 * resolved (matching `fs.promises.realpath`) so `~/` abbreviation matches
 * realpathed paths.
 */
export function canonicalHome(): string {
  const home = homedir()
  try {
    return realpathSync.native(home)
  } catch {
    return home
  }
}

export function resolveDshVersion(): string {
  const fromEnv = process.env.DSH_CLIENT_VERSION
  if (typeof fromEnv === 'string' && fromEnv !== '') return fromEnv
  const anchors: string[] = []
  const entry = process.argv[1]
  if (typeof entry === 'string' && entry !== '') {
    try {
      anchors.push(pathToFileURL(realpathSync(resolve(entry))).href)
    } catch {
    }
  }
  anchors.push(import.meta.url)
  for (const anchor of anchors) {
    try {
      const require = createRequire(anchor)
      const pkg = require('@deepseek-ai/dsh/package.json') as { version?: unknown }
      if (pkg !== null && typeof pkg === 'object' && typeof pkg.version === 'string') return pkg.version
    } catch {
    }
  }
  return 'unknown'
}

const ZR_GZIP_MIN_BYTES = 1024
const gzipAsync = promisify(gzip)

function responseJsonBytes(res: ServerResponse, status: number, bytes: Buffer): void {
  res.setHeader('Content-Type', 'application/json; charset=utf-8')
  res.setHeader('Content-Length', String(bytes.length))
  res.setHeader('Cache-Control', 'no-store')
  res.setHeader('X-Content-Type-Options', 'nosniff')
  res.setHeader('Content-Security-Policy', "default-src 'none'; frame-ancestors 'none'")
  res.writeHead(status)
  res.end(bytes)
}

function responseJson(res: ServerResponse, status: number, body: unknown): void {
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

function isValidKnownCursor(value: unknown): value is number {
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

function relayPluginError(res: ServerResponse, status: number, code: string): void {
  res.setHeader('x-zen-remote-error', code)
  responseJson(res, status, { ok: false, error: { code } })
}

function headerValue(req: IncomingMessage, name: string): string | undefined {
  const raw = req.headers[name]
  const value = Array.isArray(raw) ? raw[0] : raw
  return typeof value === 'string' ? value : undefined
}

const PLUGIN_STREAM_CHUNK_BYTES = 65_536

async function streamPluginResponse(
  upstream: import('node:stream').Readable,
  res: ServerResponse,
  isClientGone: () => boolean,
  endDrainTimeoutMs: number,
): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    let writing = false
    let upstreamEnded = false
    let settled = false
    let cleanupWait: (() => void) | undefined

    const finish = (err?: Error): void => {
      if (settled) return
      settled = true
      cleanupWait?.()
      res.off('close', onResClose)
      upstream.off('data', onData)
      upstream.off('end', onEnd)
      upstream.off('error', onError)
      if (err !== undefined) reject(err)
      else resolve()
    }

    const onResClose = (): void => {
      upstream.destroy()
      finish()
    }

    const writeSliceLoop = (buf: Buffer, offset: number): void => {
      while (offset < buf.length) {
        if (settled || isClientGone() || res.destroyed || res.writableEnded) {
          upstream.destroy()
          finish()
          return
        }
        const end = Math.min(offset + PLUGIN_STREAM_CHUNK_BYTES, buf.length)
        const slice = offset === 0 && end === buf.length ? buf : buf.subarray(offset, end)
        offset = end
        if (!res.write(slice)) {
          upstream.pause()
          const onDrain = (): void => {
            cleanupWait?.()
            cleanupWait = undefined
            writeSliceLoop(buf, offset)
          }
          cleanupWait = () => res.off('drain', onDrain)
          res.once('drain', onDrain)
          return
        }
      }
      writing = false
      if (upstreamEnded) {
        finish()
      } else if (!settled) {
        upstream.resume()
      }
    }

    const onData = (chunk: Buffer): void => {
      if (settled || isClientGone() || res.destroyed || res.writableEnded) {
        upstream.destroy()
        finish()
        return
      }
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
      if (buf.length > PLUGIN_STREAM_CHUNK_BYTES) {
        writing = true
        upstream.pause()
      }
      writeSliceLoop(buf, 0)
    }

    const onEnd = (): void => {
      upstreamEnded = true
      if (!writing) finish()
    }

    const onError = (err: Error): void => {
      finish(err)
    }

    res.once('close', onResClose)
    upstream.on('data', onData)
    upstream.on('end', onEnd)
    upstream.on('error', onError)
  })

  await new Promise<void>((resolve) => {
    if (res.writableEnded || res.destroyed) {
      resolve()
      return
    }
    const hardCapMs =
      endDrainTimeoutMs >= 1000 ? Math.max(endDrainTimeoutMs * 12, 120_000) : endDrainTimeoutMs * 12
    const deadlineAt = Date.now() + hardCapMs
    const socket = res.socket
    let watchdog: ReturnType<typeof setTimeout> | undefined
    const destroyRes = (): void => {
      try {
        res.destroy()
      } catch {
      }
    }
    const armWatchdog = (): void => {
      if (watchdog !== undefined) clearTimeout(watchdog)
      const remaining = deadlineAt - Date.now()
      if (remaining <= 0) {
        destroyRes()
        return
      }
      watchdog = setTimeout(destroyRes, Math.min(endDrainTimeoutMs, remaining))
      if (typeof watchdog.unref === 'function') watchdog.unref()
    }
    const onDrain = (): void => {
      if (!res.destroyed) armWatchdog()
    }
    const settled = (): void => {
      if (watchdog !== undefined) clearTimeout(watchdog)
      res.off('drain', onDrain)
      if (socket && socket !== (res as unknown)) socket.off('drain', onDrain)
      res.off('finish', settled)
      res.off('close', settled)
      resolve()
    }
    res.on('drain', onDrain)
    if (socket && socket !== (res as unknown)) socket.on('drain', onDrain)
    res.once('finish', settled)
    res.once('close', settled)
    armWatchdog()
    res.end()
  })
}

interface PumpedUploadBody {
  body: ReadableStream<Uint8Array>
  received: () => number
  tooLarge: () => boolean
  detach: () => void
}

function pumpUploadBody(
  req: IncomingMessage,
  res: ServerResponse,
  cap: number,
  hangUp: AbortController,
): PumpedUploadBody {
  let received = 0
  let tooLarge = false
  let ended = false
  const onClientGone = (): void => {
    if (!res.writableEnded) hangUp.abort()
  }
  res.on('close', onClientGone)
  const body = new ReadableStream<Uint8Array>({
    start: (controller) => {
      req.pause()
      req.on('data', (chunk: Buffer) => {
        if (tooLarge) return
        received += chunk.byteLength
        if (received > cap) {
          tooLarge = true
          req.pause()
          hangUp.abort()
          try {
            controller.error(new Error('payload-too-large'))
          } catch {
          }
          return
        }
        try {
          controller.enqueue(new Uint8Array(chunk))
        } catch {
          req.destroy()
          return
        }
        if (controller.desiredSize !== null && controller.desiredSize <= 0) req.pause()
      })
      req.on('end', () => {
        ended = true
        if (tooLarge) return
        try {
          controller.close()
        } catch {
        }
      })
      req.on('error', () => {
        if (tooLarge) return
        try {
          controller.error(new Error('upload stream failed'))
        } catch {
        }
      })
      req.on('close', () => {
        if (tooLarge || ended) return
        if (!req.complete) {
          try {
            controller.error(new Error('upload stream closed prematurely'))
          } catch {
          }
          return
        }
        try {
          controller.close()
        } catch {
        }
      })
    },
    pull: () => {
      req.resume()
    },
    cancel: () => {
      req.pause()
    },
  }, new ByteLengthQueuingStrategy({ highWaterMark: 512 * 1024 }))
  return {
    body,
    received: () => received,
    tooLarge: () => tooLarge,
    detach: () => {
      res.off('close', onClientGone)
    },
  }
}

function secretsMatch(provided: string | undefined, secret: string): boolean {
  if (secret === '' || provided === undefined) return false
  const left = Buffer.from(provided, 'utf8')
  const right = Buffer.from(secret, 'utf8')
  if (left.length !== right.length) return false
  return timingSafeEqual(left, right)
}

type JsonBody =
  | { kind: 'ok'; body: Record<string, unknown> }
  | { kind: 'invalid' }
  | { kind: 'too-large' }

const PAYLOAD_TOO_LARGE = Object.freeze({ ok: false, error: { code: 'payload-too-large', details: {} } })

async function readBodyOrRespond(
  req: IncomingMessage,
  res: ServerResponse,
  cap = MAX_BODY_BYTES,
): Promise<Record<string, unknown> | undefined> {
  const read = await readJsonObject(req, cap)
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

async function readJsonObject(req: IncomingMessage, cap = MAX_BODY_BYTES): Promise<JsonBody> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = []
    let tooLarge = Number(req.headers['content-length']) > cap
    let size = 0
    let done = false
    const finish = (value: JsonBody): void => {
      if (!done) {
        done = true
        resolve(value)
      }
    }
    req.on('data', (chunk: Buffer) => {
      if (done || tooLarge) return
      size += chunk.length
      if (size > cap) {
        tooLarge = true
        chunks.length = 0
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => {
      if (done) return
      if (tooLarge) {
        finish({ kind: 'too-large' })
        return
      }
      if (size === 0) {
        finish({ kind: 'ok', body: {} })
        return
      }
      let parsed: unknown
      try {
        parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'))
      } catch {
        finish({ kind: 'invalid' })
        return
      }
      finish(
        parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)
          ? { kind: 'ok', body: parsed as Record<string, unknown> }
          : { kind: 'invalid' },
      )
    })
    req.on('error', () => finish({ kind: 'invalid' }))
  })
}

const DRAIN_SLACK_BYTES = 8 * 1024 * 1024
const DRAIN_DEADLINE_MS = 10_000

function drainUpload(req: IncomingMessage, fromBytes: number, deadlineMs: number, slackBytes = DRAIN_SLACK_BYTES): Promise<void> {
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

function errorEnvelopeOf(error: unknown): { ok: false; error: Record<string, unknown> } {
  const { code, message, details } = errorOf(error)
  const inner: Record<string, unknown> = message === undefined ? { code } : { code, message }
  if (details !== undefined) inner.details = details
  return { ok: false, error: inner }
}

const FORGE_TO_WORKTREE_UI_METHODS: ReadonlySet<string> = new Set([
  'worktreeCleanup',
  'worktreeBases',
  'cancelWorktree',
  'stopCreation',
  'retryWorktree',
  'continueInProject',
])

function isArgumentsInvalidError(error: unknown): boolean {
  if (error === null || typeof error !== 'object') return false
  const code = (error as { code?: unknown }).code
  return code === 'gateway/arguments-invalid' || code === 'arguments-invalid'
}

type WorkspaceFilesWireStyle = 'path' | 'location'

const gatewayWorkspaceFilesStyle = new WeakMap<object, WorkspaceFilesWireStyle>()

function isWindowsWorkspacePath(p: string): boolean {
  return p.startsWith('\\\\') || /^[A-Za-z]:[/\\]/u.test(p)
}

function isAbsoluteWorkspacePath(p: unknown): p is string {
  if (typeof p !== 'string' || p === '' || p.includes('\0')) return false
  return p.startsWith('/') || isWindowsWorkspacePath(p)
}

function resolveWorkspacePath(rootDir: string, relPath: string): string {
  return isWindowsWorkspacePath(rootDir) ? win32.resolve(rootDir, relPath) : posix.resolve(rootDir, relPath)
}

function expandWorkspaceHomePrefix(requested: string, homeDir: string): string {
  if (!isAbsoluteWorkspacePath(homeDir)) return requested
  const isWinHome = isWindowsWorkspacePath(homeDir)
  if (requested !== '~' && !requested.startsWith('~/') && !(isWinHome && requested.startsWith('~\\'))) {
    return requested
  }
  if (requested === '~') return homeDir
  const suffix = requested.slice(1)
  const trimmed = isWinHome ? homeDir.replace(/[/\\]+$/u, '') : homeDir.replace(/\/+$/u, '')
  return `${trimmed}${suffix}`
}

function normalizeWorkspaceRoot(p: string): string {
  if (isWindowsWorkspacePath(p)) {
    let norm = win32.normalize(p)
    while (norm.length > 3 && norm.endsWith('\\')) {
      const candidate = norm.slice(0, -1)
      if (candidate === '\\\\') break
      norm = candidate
    }
    return norm.toLowerCase()
  }
  let norm = posix.normalize(p)
  while (norm.length > 1 && norm.endsWith('/')) norm = norm.slice(0, -1)
  return norm
}

function sameWorkspaceRoot(a: string, b: string): boolean {
  if (!isAbsoluteWorkspacePath(a) || !isAbsoluteWorkspacePath(b)) return false
  if (isWindowsWorkspacePath(a) !== isWindowsWorkspacePath(b)) return false
  return normalizeWorkspaceRoot(a) === normalizeWorkspaceRoot(b)
}

function wireStyleOfWorkspaceFilesArgs(method: string, args: unknown): WorkspaceFilesWireStyle | undefined {
  if (!isPlainObject(args)) return undefined
  if ('location' in args) return 'location'
  if ('path' in args || (method === 'search' && 'request' in args && !('location' in args))) return 'path'
  return undefined
}

function workspaceFilesAltNeedsLocalRoot(method: string, args: unknown, homeDir: string = homedir()): boolean {
  if (!isPlainObject(args)) return false
  if (method === 'search') {
    if ('request' in args && !('location' in args) && !('path' in args)) return true
    return (
      isPlainObject(args.location) &&
      typeof args.location.path === 'string' &&
      args.location.hostId === undefined &&
      !('path' in args)
    )
  }
  if (typeof args.path === 'string' && !('location' in args)) {
    if (method === 'readBytes' && isPlainObject(args.options) && typeof args.options.baseFile === 'string') {
      return (
        args.options.baseFile !== '' &&
        !args.options.baseFile.includes('\0') &&
        !isAbsoluteWorkspacePath(expandWorkspaceHomePrefix(args.options.baseFile, homeDir))
      )
    }
    return !args.path.includes('\0') && !isAbsoluteWorkspacePath(expandWorkspaceHomePrefix(args.path, homeDir))
  }
  return false
}

export function alternateWorkspaceFilesArgs(
  method: string,
  args: unknown,
  localRoot?: string,
  homeDir: string = homedir(),
): unknown | undefined {
  if (!isPlainObject(args)) return undefined
  const validLocalRoot = isAbsoluteWorkspacePath(localRoot) ? localRoot : undefined

  if (method === 'search') {
    if ('request' in args && !('location' in args) && !('path' in args)) {
      if (validLocalRoot === undefined) return undefined
      return { ...args, location: { path: validLocalRoot } }
    }
    if (isPlainObject(args.location) && typeof args.location.path === 'string' && !('path' in args)) {
      if (args.location.hostId !== undefined) return undefined
      if (validLocalRoot === undefined || !sameWorkspaceRoot(args.location.path, validLocalRoot)) return undefined
      const { location: _location, ...rest } = args
      return { ...rest }
    }
    return undefined
  }

  if (typeof args.path === 'string' && !('location' in args)) {
    if (args.path.includes('\0')) return undefined
    const { path: filePath, ...rest } = args
    if (method === 'readBytes' && isPlainObject(args.options) && typeof args.options.baseFile === 'string') {
      const rawBaseFile = args.options.baseFile
      if (rawBaseFile === '' || rawBaseFile.includes('\0')) return undefined
      const expandedBaseFile = expandWorkspaceHomePrefix(rawBaseFile, homeDir)
      if (isAbsoluteWorkspacePath(expandedBaseFile)) {
        return {
          ...rest,
          location: { path: filePath },
          ...(expandedBaseFile !== rawBaseFile ? { options: { ...args.options, baseFile: expandedBaseFile } } : {}),
        }
      }
      if (validLocalRoot === undefined) return undefined
      return {
        ...rest,
        location: { path: filePath },
        options: { ...args.options, baseFile: resolveWorkspacePath(validLocalRoot, expandedBaseFile) },
      }
    }
    const expandedPath = expandWorkspaceHomePrefix(filePath, homeDir)
    if (isAbsoluteWorkspacePath(expandedPath)) {
      return { ...rest, location: { path: expandedPath } }
    }
    if (validLocalRoot === undefined) return undefined
    return { ...rest, location: { path: resolveWorkspacePath(validLocalRoot, expandedPath) } }
  }

  if (
    isPlainObject(args.location) &&
    typeof args.location.path === 'string' &&
    !('path' in args)
  ) {
    if (args.location.hostId !== undefined) return undefined
    const { location, ...rest } = args
    return { ...rest, path: location.path }
  }
  return undefined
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

function remapWorktreeErrorToForge(error: unknown): unknown {
  if (error === null || typeof error !== 'object') return error
  const code = (error as { code?: unknown }).code
  if (typeof code !== 'string' || !code.startsWith('worktreeUi/')) return error
  const mapped = new Error(error instanceof Error ? error.message : String(error)) as Error & {
    code: string
    details?: unknown
  }
  mapped.code = `forgePanel/${code.slice('worktreeUi/'.length)}`
  if ('details' in error) mapped.details = (error as { details?: unknown }).details
  return mapped
}

function errorOf(error: unknown): { code: string; message?: string; details?: Record<string, unknown> } {
  const code =
    error !== null && typeof error === 'object' && typeof (error as { code?: unknown }).code === 'string'
      ? (error as { code: string }).code
      : ''
  if (!DSH_ERROR_CODE.test(code)) return { code: 'internal' }
  if (code.endsWith('/internal')) return { code }
  const text = error instanceof Error ? error.message : String(error)
  const raw = (error as { details?: unknown }).details
  const details: Record<string, unknown> = {}
  if (isPlainObject(raw)) {
    for (const [key, value] of Object.entries(raw).slice(0, 16)) {
      if (typeof value === 'string') details[key] = value.slice(0, MAX_MESSAGE_CHARS)
      else if (typeof value === 'number' || typeof value === 'boolean' || value === null) details[key] = value
    }
  }
  const out: { code: string; message?: string; details?: Record<string, unknown> } = { code, message: text.slice(0, MAX_MESSAGE_CHARS) }
  if (Object.keys(details).length > 0) out.details = details
  return out
}

class RelayUplinkQueue {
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

interface EventsSubscription {
  device: string
  token: string
  clientId: string | undefined
  events: Map<string, string>
}

/**
 * Build the relay route handler mounted under {@link RELAY_PREFIX}. Exported
 * as a factory so the route tests can drive it against a plain node:http
 * server with a fake gateway and a real share store — no harness required.
 *
 * Every request passes the same gate first: gateway secret, then the two
 * marking headers. Failures answer a uniform 401 that does not say WHICH
 * check failed — the difference would only help someone probing the wall.
 * After the gate, `x-zen-remote-device` is the caller's device id (the
 * per-device stream budget hangs off it).
 *
 * @param options - secret, share store, gateway service and server facts.
 * @returns the handler owning the full response lifecycle of one request,
 *   with `viewerCount` alongside for the "who is looking" surface.
 */
export function createRelayHandler(options: RelayHandlerOptions): RelayHandler {
  const { secret, store, gateway, serverInfo } = options
  const heartbeatMs = options.heartbeatMs ?? DEFAULT_HEARTBEAT_MS
  const endDrainTimeoutMs = options.endDrainTimeoutMs ?? DEFAULT_END_DRAIN_TIMEOUT_MS
  const uploadCapBytes = options.uploadCapBytes ?? DEFAULT_UPLOAD_CAP_BYTES
  const maxInvokeBodyBytes = options.maxInvokeBodyBytes ?? MAX_INVOKE_BODY_BYTES
  const drainDeadlineMs = options.drainDeadlineMs ?? DRAIN_DEADLINE_MS
  const drainSlackBytes = options.drainSlackBytes ?? DRAIN_SLACK_BYTES
  const parentOf = options.parentOf ?? (() => undefined)
  const deferredRewinds = options.deferredRewinds ?? createDeferredRewindTracker()
  const compressFrame = options.compressFrame ?? ((input: Buffer) => gzipAsync(input, { level: 1 }))
  const isAccessible = (sessionId: string): boolean => store.isAccessible(sessionId, parentOf)

  let cachedServerName: string | undefined
  let cachedServerNameAt = 0
  const currentServerName = (): string => {
    const now = Date.now()
    if (cachedServerName === undefined || now - cachedServerNameAt >= 1_000) {
      cachedServerName = serverInfo.serverName()
      cachedServerNameAt = now
    }
    return cachedServerName
  }

  const viewers = new Map<string, number>()

  const streamsByDevice = new Map<string, number>()

  const invokesByDevice = new Map<string, number>()

  const uploadsByDevice = new Map<string, number>()

  const pluginsByDevice = new Map<string, number>()

  const snapshotsByDevice = new Map<string, number>()

  let activeSnapshotsTotal = 0

  const deviceNames = new Map<string, string>()

  const liveEventSubscriptions = new Set<EventsSubscription>()

  interface ActiveUplinkStream {
    streamId: string
    device: string
    sessionIds: readonly string[]
    nextSeq: number
    queue: RelayUplinkQueue
    abort: () => void
  }
  const liveUplinkStreams = new Map<string, ActiveUplinkStream>()

  const recentJobs = new Map<string, Map<string, string | undefined>>()
  const tableUnsubscribers = new Set<() => void>()
  tableUnsubscribers.add(
    store.subscribe((event) => {
      if (event.type === 'unshared') recentJobs.delete(event.sessionId)
    }),
  )

  const openStreamKills = new Set<() => void>()
  let serverClosedReason: string | null = null

  const rememberJobs = (sessionId: string, frame: unknown): void => {
    if (!isPlainObject(frame) || frame.type !== 'rows' || !Array.isArray(frame.jobs)) return
    const jobs = new Map<string, string | undefined>()
    for (const job of frame.jobs) {
      if (jobs.size >= JOB_CACHE_LIMIT) break
      if (isPlainObject(job) && typeof job.id === 'string' && job.id !== '') {
        jobs.set(job.id, typeof job.owner === 'string' ? job.owner : undefined)
      }
    }
    recentJobs.set(sessionId, jobs)
  }

  const ownsJob = async (sessionId: string, jobId: string, signal: AbortSignal): Promise<boolean> => {
    const cached = recentJobs.get(sessionId)
    if (cached !== undefined && cached.has(jobId)) return cached.get(jobId) === sessionId
    try {
      const iterable = await gateway.stream(withPeer({
        namespace: 'job',
        method: 'list',
        args: { request: { sessionId } },
        signal,
      }, options.getPeer))
      for await (const frame of iterable) {
        rememberJobs(sessionId, frame)
        const jobs = recentJobs.get(sessionId)
        return jobs !== undefined && jobs.has(jobId) && jobs.get(jobId) === sessionId
      }
      return false
    } catch {
      return false
    }
  }

  const workspaceExists = async (workspaceId: string, signal: AbortSignal): Promise<boolean> => {
    try {
      const iterable = await gateway.stream(withPeer({ namespace: 'workspace', method: 'follow', args: {}, signal }, options.getPeer))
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
  }

  const resolveAltWorkspaceFilesArgs = async (
    method: string,
    args: unknown,
    signal: AbortSignal,
  ): Promise<unknown | undefined> => {
    const homeDir = homedir()
    let localRoot: string | undefined
    if (workspaceFilesAltNeedsLocalRoot(method, args, homeDir)) {
      const sessionId =
        isPlainObject(args) && typeof args.workspaceFileScopeId === 'string' ? args.workspaceFileScopeId : ''
      if (sessionId !== '' && options.resolveWorkspaceLocalRoot !== undefined) {
        try {
          localRoot = await options.resolveWorkspaceLocalRoot(sessionId, signal)
        } catch {
          localRoot = undefined
        }
      }
    }
    return alternateWorkspaceFilesArgs(method, args, localRoot, homeDir)
  }

  const resolveArchivedSessionIds = async (signal: AbortSignal): Promise<Set<string>> => {
    if (options.getArchivedSessionIds !== undefined) {
      try {
        const direct = await options.getArchivedSessionIds(signal)
        if (direct !== undefined) {
          const set = new Set<string>()
          for (const id of direct) {
            if (typeof id === 'string' && id !== '') set.add(id)
          }
          return set
        }
      } catch {
      }
    }
    const snapshotAbort = new AbortController()
    const onParentAbort = (): void => snapshotAbort.abort()
    if (signal.aborted) snapshotAbort.abort()
    else signal.addEventListener('abort', onParentAbort, { once: true })
    let iterator: AsyncIterator<unknown> | undefined
    try {
      const iterable = await gateway.stream(
        withPeer(
          { namespace: 'workspace', method: 'follow', args: {}, signal: snapshotAbort.signal },
          options.getPeer,
        ),
      )
      iterator = iterable[Symbol.asyncIterator]()
      while (!snapshotAbort.signal.aborted) {
        const step = await iterator.next()
        if (step.done) break
        const frame = step.value
        if (!isPlainObject(frame)) continue
        if (frame.type === 'baseline' || frame.type === 'replace' || frame.type === 'snapshot') {
          const set = new Set<string>()
          if (isPlainObject(frame.value) && Array.isArray(frame.value.archivedSessionIds)) {
            for (const id of frame.value.archivedSessionIds) {
              if (typeof id === 'string' && id !== '') set.add(id)
            }
          }
          return set
        }
      }
      return new Set<string>()
    } catch {
      return new Set<string>()
    } finally {
      snapshotAbort.abort()
      signal.removeEventListener('abort', onParentAbort)
      if (iterator !== undefined) {
        await Promise.resolve(iterator.return?.()).catch(() => {})
      }
    }
  }

  const openEventsStream = async (signal: AbortSignal): Promise<AsyncIterable<unknown>> => {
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
  }

  const rememberEvent = (sub: EventsSubscription, eventId: string, agentId: string): void => {
    if (sub.events.size >= EVENT_REGISTRY_LIMIT) {
      const oldest = sub.events.keys().next().value
      if (oldest !== undefined) sub.events.delete(oldest)
    }
    sub.events.set(eventId, agentId)
  }

  const filterEventsFrame = (sub: EventsSubscription, frame: unknown): unknown => {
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
  }

  const acquiresInvokeSlot = (device: string): (() => void) | null => {
    if ((invokesByDevice.get(device) ?? 0) >= MAX_INVOKES_PER_DEVICE) return null
    invokesByDevice.set(device, (invokesByDevice.get(device) ?? 0) + 1)
    let released = false
    return () => {
      if (released) return
      released = true
      const remaining = (invokesByDevice.get(device) ?? 1) - 1
      if (remaining <= 0) invokesByDevice.delete(device)
      else invokesByDevice.set(device, remaining)
    }
  }

  const handleRelayWorkspace = createRelayWorkspaceHandler({
    prefix: RELAY_PREFIX,
    gateway,
    store,
    getPeer: options.getPeer,
    getPolicy: () => ({
      allow: options.getAllowRemoteWorkspaceManage?.() === true,
      allowedRoots: options.getRemoteWorkspaceRoots?.() ?? [],
      platform: process.platform,
      homeDir: canonicalHome(),
    }),
    fsLimiter: options.fsLimiter,
    checkSessionActivity: options.checkSessionActivity,
    readBody: readBodyOrRespond,
    sendJson: responseJson,
    acquireInvokeSlot: acquiresInvokeSlot,
  })

  const handle: RelayHandler = async function handleRelay(req, res) {
    if (
      !secretsMatch(headerValue(req, 'x-zen-remote-secret'), secret) ||
      headerValue(req, 'x-zen-remote-via') !== 'gateway' ||
      headerValue(req, 'x-zen-remote-role') !== 'desktop-client'
    ) {
      responseJson(res, 401, { ok: false, error: { code: 'relay-unauthorized' } })
      return
    }
    const deviceNameHeader = deviceNameHeaderOf(req)
    const gateDeviceId = headerValue(req, 'x-zen-remote-device')
    if (gateDeviceId !== undefined && gateDeviceId !== '' && deviceNameHeader !== undefined) {
      deviceNames.set(gateDeviceId, deviceNameHeader)
    }

    let pathname = ''
    try {
      pathname = new URL(req.url ?? '/', 'http://dsh.internal').pathname
    } catch {
      responseJson(res, 404, { ok: false, error: { code: 'not-found' } })
      return
    }

    if (req.method === 'GET' && pathname === `${RELAY_PREFIX}/ping`) {
      responseJson(res, 200, { ok: true })
      return
    }

    if (req.method === 'POST' && pathname === `${RELAY_PREFIX}/v1/handshake`) {
      const body = await readBodyOrRespond(req, res)
      if (body === undefined) return
      let fingerprints: Record<string, string> = {}
      try {
        fingerprints = (await serverInfo.fingerprints?.()) ?? {}
      } catch {
        fingerprints = {}
      }
      const deviceHeader = headerValue(req, 'x-zen-remote-device') ?? ''
      let plugins: Record<string, ServerPluginEntry> = {}
      try {
        plugins = serverInfo.plugins?.(deviceHeader) ?? {}
      } catch {
        plugins = {}
      }
      const allowWorkspaceManage = options.getAllowRemoteWorkspaceManage?.() === true
      const capabilities = ['models/catalog']
      if (allowWorkspaceManage) {
        capabilities.push('directory-picker/browse')
        if (options.hasWorkspaceManageSupport?.() === true) {
          capabilities.push('workspace/manage')
        }
      }
      responseJson(res, 200, {
        ok: true,
        relayProtocol: RELAY_PROTOCOL,
        serverId: serverInfo.serverId,
        serverName: serverInfo.serverName(),
        dshVersion: serverInfo.dshVersion,
        fingerprints,
        plugins,
        // Advertise supported relay capabilities so upgraded clients can target
        // `models/catalog` directly while older relays stay on `session/modelCatalog`.
        capabilities,
        ...(allowWorkspaceManage ? { hostPlatform: process.platform, hostHome: canonicalHome() } : {}),
        ...(deviceNameHeaderOf(req) !== undefined ? { deviceName: deviceNameHeaderOf(req) } : {}),
      })
      return
    }

    if (req.method === 'POST' && pathname === `${RELAY_PREFIX}/v1/unshare`) {
      const body = await readBodyOrRespond(req, res)
      if (body === undefined) return
      const sessionId = body.sessionId
      if (typeof sessionId !== 'string' || sessionId === '') {
        responseJson(res, 400, { ok: false, error: { code: 'bad-request' } })
        return
      }
      if (!store.isShared(sessionId)) {
        responseJson(res, 403, { ok: false, error: { code: 'not-shared' } })
        return
      }
      store.unshare(sessionId, 'client')
      responseJson(res, 200, { ok: true })
      return
    }

    if (req.method === 'POST' && pathname === `${RELAY_PREFIX}/v1/event-result`) {
      const body = await readBodyOrRespond(req, res)
      if (body === undefined) return
      const parsed = parseEventResultBody(body)
      if (parsed === undefined) {
        responseJson(res, 400, { ok: false, error: { code: 'bad-request' } })
        return
      }
      const separator = parsed.eventId.indexOf('.')
      const token = separator === -1 ? '' : parsed.eventId.slice(0, separator)
      const originalEventId = separator === -1 ? '' : parsed.eventId.slice(separator + 1)
      let owner: { clientId: string; agentId: string } | undefined
      if (token !== '' && originalEventId !== '') {
        const device = headerValue(req, 'x-zen-remote-device') ?? ''
        for (const sub of liveEventSubscriptions) {
          if (sub.token !== token) continue
          if (sub.device !== device) break
          const agentId = sub.events.get(originalEventId)
          if (agentId !== undefined && sub.clientId !== undefined) {
            owner = { clientId: sub.clientId, agentId }
          }
          break
        }
      }
      if (owner === undefined) {
        responseJson(res, 403, { ok: false, error: { code: 'unknown-event' } })
        return
      }
      if (!isAccessible(owner.agentId)) {
        responseJson(res, 403, { ok: false, error: { code: 'not-shared' } })
        return
      }
      const dispatch = gateway.dispatchRpc
      if (typeof dispatch !== 'function') {
        responseJson(res, 200, {
          ok: false,
          error: { code: 'gateway/service-unavailable', message: 'forwarded Remote event source is unavailable' },
        })
        return
      }
      const hangUp = new AbortController()
      const onClientGone = (): void => {
        if (!res.writableEnded) hangUp.abort()
      }
      res.on('close', onClientGone)
      try {
        const envelope = (await dispatch.call(
          gateway,
          '$events/result',
          { args: { clientId: owner.clientId, eventId: originalEventId, outcome: parsed.result } },
          hangUp.signal,
          options.getPeer?.(),
        )) as unknown
        responseJson(res, 200, isPlainObject(envelope) ? envelope : { ok: false, error: { code: 'internal' } })
      } catch (error) {
        responseJson(res, 200, errorEnvelopeOf(error))
      } finally {
        res.off('close', onClientGone)
      }
      return
    }

    if (req.method === 'POST' && pathname === `${RELAY_PREFIX}/v1/invoke`) {
      const body = await readBodyOrRespond(req, res, maxInvokeBodyBytes)
      if (body === undefined) return
      const namespace = body.namespace
      const method = body.method
      const args = body.args
      if (
        typeof namespace !== 'string' ||
        namespace === '' ||
        typeof method !== 'string' ||
        method === '' ||
        args === null ||
        typeof args !== 'object' ||
        Array.isArray(args)
      ) {
        responseJson(res, 400, { ok: false, error: { code: 'bad-request' } })
        return
      }
      const decision = decideInvoke(namespace, method, args, isAccessible)
      if (!decision.allow) {
        responseJson(res, 403, { ok: false, error: { code: decision.reason } })
        return
      }
      const device = headerValue(req, 'x-zen-remote-device') ?? ''
      if ((invokesByDevice.get(device) ?? 0) >= MAX_INVOKES_PER_DEVICE) {
        responseJson(res, 429, { ok: false, error: { code: 'too-many-invokes' } })
        return
      }
      invokesByDevice.set(device, (invokesByDevice.get(device) ?? 0) + 1)
      const hangUp = new AbortController()
      const onClientGone = (): void => {
        if (!res.writableEnded) hangUp.abort()
      }
      res.on('close', onClientGone)
      let unsharedDuringRewind: Set<string> | undefined
      try {
        if (namespace === 'job' && method === 'kill') {
          const request = isPlainObject(args) ? args.request : undefined
          const jobId =
            isPlainObject(request) && typeof request.jobId === 'string' && request.jobId !== ''
              ? request.jobId
              : undefined
          const sessionId = isPlainObject(request) && typeof request.sessionId === 'string' ? request.sessionId : ''
          if (jobId === undefined || sessionId === '' || !(await ownsJob(sessionId, jobId, hangUp.signal))) {
            responseJson(res, 403, { ok: false, error: { code: 'forbidden' } })
            return
          }
          if (!isAccessible(sessionId)) {
            responseJson(res, 403, { ok: false, error: { code: 'not-shared' } })
            return
          }
        }
        if (namespace === 'agentPresets' && (method === 'list' || method === 'read')) {
          if (store.list().length === 0) {
            if (method === 'list') {
              responseJson(res, 200, { ok: true, value: { presets: [] } })
            } else {
              responseJson(res, 403, { ok: false, error: { code: 'not-shared' } })
            }
            return
          }
        }
        if (namespace === 'environmentOption' || namespace === 'execHostOption') {
          if (options.getAllowRemoteEnvironments?.() !== true) {
            responseJson(res, 403, { ok: false, error: { code: 'forbidden-method' } })
            return
          }
          if (method === 'listDirectories' && store.list().length === 0) {
            responseJson(res, 403, { ok: false, error: { code: 'not-shared' } })
            return
          }
        }
        if (namespace === 'workspace' && method === 'insertSessionBefore') {
          const request = isPlainObject(args) ? args.request : undefined
          const workspaceId =
            isPlainObject(request) && typeof request.workspaceId === 'string' && request.workspaceId !== ''
              ? request.workspaceId
              : undefined
          if (workspaceId === undefined || !(await workspaceExists(workspaceId, hangUp.signal))) {
            responseJson(res, 403, { ok: false, error: { code: 'workspace/not-found' } })
            return
          }
          if (!decideInvoke(namespace, method, args, isAccessible).allow) {
            responseJson(res, 403, { ok: false, error: { code: 'not-shared' } })
            return
          }
        }
        if (namespace === 'session' && method === 'create') {
          const request = isPlainObject(args) ? args.request : undefined
          const workspaceId =
            isPlainObject(request) && typeof request.workspaceId === 'string' && request.workspaceId !== ''
              ? request.workspaceId
              : undefined
          if (workspaceId === undefined || !(await workspaceExists(workspaceId, hangUp.signal))) {
            responseJson(res, 403, { ok: false, error: { code: 'workspace/not-found' } })
            return
          }
          ;(args as Record<string, unknown>).request = {
            workspaceId,
            ...(isPlainObject(request) && typeof request.agentPreset === 'string'
              ? { agentPreset: request.agentPreset }
              : {}),
          }
        }
        // T41a-fix: a canonical `dsh-session:` address in an injectable text
        // makes DSH inject the referenced session's content with no access
        // check of its own (dsh-session-reference prepareDirectMessages →
        // readSurface). Every referenced session must pass the share table
        // before the call is forwarded — the prompt-text sibling of the
        // job/kill ownership probe above. T41a-fix2 closed the two bypasses
        // the prompt-only scan left: a queue EDIT replaces a queued USER
        // message's content verbatim (RT dsh-api-session-controller
        // updateQueue), and a slash command's raw input is steered in as a
        // USER message by its handler (`/plan <text>` does exactly that, RT
        // dsh-plan-mode) — both are parsed at the next turn start, exactly
        // like prompt text. WHERE the injectable texts live is the shared
        // rule (session-reference.ts), the same one the sub-client rewrites
        // by; everything else in the arguments is not parsed by the host.
        if (referencedSessionIds(namespace, method, args).some((id) => !isAccessible(id))) {
          responseJson(res, 403, { ok: false, error: { code: 'not-shared' } })
          return
        }
        // Dual-endpoint translation between `models/catalog` ↔ `session/modelCatalog`
        // and `session/events` ↔ `session/page` (0.4.0 removed `session/page`):
        // retry with the sibling endpoint only on missing-endpoint codes so
        // business and permission errors pass through.
        let value: unknown
        if ((namespace === 'models' && method === 'catalog') || (namespace === 'session' && method === 'modelCatalog')) {
          const alt = namespace === 'models' ? { namespace: 'session', method: 'modelCatalog' } : { namespace: 'models', method: 'catalog' }
          try {
            value = await gateway.invoke(withPeer({ namespace, method, args, signal: hangUp.signal }, options.getPeer))
          } catch (error) {
            if (!isEndpointMissingError(error)) throw error
            value = await gateway.invoke(withPeer({ ...alt, args, signal: hangUp.signal }, options.getPeer))
          }
        } else if (namespace === 'session' && (method === 'events' || method === 'page')) {
          const alt = method === 'events' ? { namespace: 'session', method: 'page' } : { namespace: 'session', method: 'events' }
          try {
            value = await gateway.invoke(withPeer({ namespace, method, args, signal: hangUp.signal }, options.getPeer))
          } catch (error) {
            if (!isEndpointMissingError(error)) throw error
            value = await gateway.invoke(withPeer({ ...alt, args, signal: hangUp.signal }, options.getPeer))
          }
        } else if (namespace === 'forgePanel' && method === 'requestWorktree') {
          const hasExplicitWorktreeArgs =
            isPlainObject(args) &&
            (Object.prototype.hasOwnProperty.call(args, 'from') ||
              Object.prototype.hasOwnProperty.call(args, 'name'))
          if (hasExplicitWorktreeArgs) {
            try {
              value = await gateway.invoke(withPeer({ namespace, method, args, signal: hangUp.signal }, options.getPeer))
            } catch (error) {
              if (!isArgumentsInvalidError(error) && !isEndpointMissingError(error)) throw error
              try {
                value = await gateway.invoke(withPeer({ namespace: 'worktreeUi', method: 'requestWorktree', args, signal: hangUp.signal }, options.getPeer))
              } catch (fallbackError) {
                throw isEndpointMissingError(fallbackError) ? error : remapWorktreeErrorToForge(fallbackError)
              }
            }
          } else {
            // Try explicit null defaults first so 0.3 SRC hosts never receive
            // undefined args; only fall back on strict schema rejection.
            const expandedArgs = { ...(isPlainObject(args) ? args : {}), from: null, name: null }
            try {
              value = await gateway.invoke(withPeer({ namespace, method, args: expandedArgs, signal: hangUp.signal }, options.getPeer))
            } catch (error) {
              if (!isArgumentsInvalidError(error)) throw error
              value = await gateway.invoke(withPeer({ namespace, method, args, signal: hangUp.signal }, options.getPeer))
            }
          }
        } else if (namespace === 'forgePanel' && FORGE_TO_WORKTREE_UI_METHODS.has(method)) {
          try {
            value = await gateway.invoke(withPeer({ namespace, method, args, signal: hangUp.signal }, options.getPeer))
          } catch (error) {
            if (!isEndpointMissingError(error)) throw error
            try {
              value = await gateway.invoke(withPeer({ namespace: 'worktreeUi', method, args, signal: hangUp.signal }, options.getPeer))
            } catch (fallbackError) {
              throw isEndpointMissingError(fallbackError) ? error : remapWorktreeErrorToForge(fallbackError)
            }
          }
        } else if (namespace === 'workspaceFiles') {
          const incomingStyle = wireStyleOfWorkspaceFilesArgs(method, args)
          const knownStyle = gatewayWorkspaceFilesStyle.get(gateway)
          if (knownStyle !== undefined && incomingStyle !== undefined && knownStyle !== incomingStyle) {
            const preTranslated = await resolveAltWorkspaceFilesArgs(method, args, hangUp.signal)
            if (preTranslated === undefined) {
              value = await gateway.invoke(withPeer({ namespace, method, args, signal: hangUp.signal }, options.getPeer))
            } else {
              try {
                value = await gateway.invoke(
                  withPeer({ namespace, method, args: preTranslated, signal: hangUp.signal }, options.getPeer),
                )
              } catch (error) {
                if (!isArgumentsInvalidError(error)) throw error
                value = await gateway.invoke(withPeer({ namespace, method, args, signal: hangUp.signal }, options.getPeer))
                gatewayWorkspaceFilesStyle.set(gateway, incomingStyle)
              }
            }
          } else {
            try {
              value = await gateway.invoke(withPeer({ namespace, method, args, signal: hangUp.signal }, options.getPeer))
              if (knownStyle === undefined && incomingStyle !== undefined) {
                gatewayWorkspaceFilesStyle.set(gateway, incomingStyle)
              }
            } catch (error) {
              if (!isArgumentsInvalidError(error)) throw error
              const altArgs = await resolveAltWorkspaceFilesArgs(method, args, hangUp.signal)
              if (altArgs === undefined) throw error
              value = await gateway.invoke(withPeer({ namespace, method, args: altArgs, signal: hangUp.signal }, options.getPeer))
              const altStyle = wireStyleOfWorkspaceFilesArgs(method, altArgs)
              if (altStyle !== undefined) gatewayWorkspaceFilesStyle.set(gateway, altStyle)
            }
          }
        } else if (namespace === 'session' && method === 'search') {
          try {
            value = await gateway.invoke(withPeer({ namespace, method, args, signal: hangUp.signal }, options.getPeer))
          } catch (error) {
            if (!isEndpointMissingError(error)) throw error
            const request = isPlainObject(args) && isPlainObject(args.request) ? args.request : {}
            const query = typeof request.query === 'string' ? request.query : ''
            const stream = await gateway.stream(
              withPeer(
                {
                  namespace: 'session',
                  method: 'searchStream',
                  args: { request: { query, archived: 'include' } },
                  signal: hangUp.signal,
                },
                options.getPeer,
              ),
            )
            const items: Record<string, unknown>[] = []
            let hasMore = false
            for await (const frame of stream) {
              if (!isPlainObject(frame)) continue
              if (frame.type === 'matches' && Array.isArray(frame.items)) {
                for (const item of frame.items) {
                  if (isPlainObject(item) && typeof item.sessionId === 'string') items.push(item)
                }
              } else if (frame.type === 'done') {
                hasMore = Boolean(frame.hasMore)
              }
            }
            value = { items, hasMore }
          }
        } else if (namespace === 'rewind' && method === 'rewind') {
          if (options.hasRewind?.() === false) {
            responseJson(res, 200, { ok: false, error: { code: 'gateway/invocation-unavailable' } })
            return
          }
          const rewindSourceId =
            isPlainObject(args) && isPlainObject(args.request) && typeof args.request.sessionId === 'string'
              ? args.request.sessionId
              : ''
          const releaseRewind = deferredRewinds.acquire(rewindSourceId)
          const unshared = new Set<string>()
          unsharedDuringRewind = unshared
          const unsubRewind = store.subscribe((ev) => {
            if (ev.type === 'unshared') unshared.add(ev.sessionId)
            else if (ev.type === 'shared') unshared.delete(ev.sessionId)
          })
          try {
            value = await gateway.invoke(withPeer({ namespace, method, args, signal: hangUp.signal }, options.getPeer))
          } finally {
            unsubRewind()
            releaseRewind()
          }
        } else {
          value = await gateway.invoke(withPeer({ namespace, method, args, signal: hangUp.signal }, options.getPeer))
        }
        if (
          (namespace === 'session' && (method === 'create' || method === 'fork')) ||
          (namespace === 'sidechat' && method === 'fork')
        ) {
          const created = isPlainObject(value) && typeof value.sessionId === 'string' ? value.sessionId : undefined
          if (created !== undefined) store.share(created)
        } else if (namespace === 'rewind' && method === 'rewind') {
          if (!decideInvoke(namespace, method, args, isAccessible).allow) {
            responseJson(res, 403, { ok: false, error: { code: 'not-shared' } })
            return
          }
          const created =
            isPlainObject(value) && typeof value.newSessionId === 'string' && value.newSessionId !== ''
              ? value.newSessionId
              : undefined
          if (created === undefined) {
            await responseCompressedJson(req, res, 200, { ok: false, error: { code: 'gateway/internal' } })
            return
          }
          if (unsharedDuringRewind?.has(created)) {
            responseJson(res, 403, { ok: false, error: { code: 'not-shared' } })
            return
          }
          store.share(created)
          if (!isAccessible(created)) {
            responseJson(res, 403, { ok: false, error: { code: 'not-shared' } })
            return
          }
        }
        const travels =
          decision.filter === 'session-list'
            ? filterSessionListResult(value, isAccessible)
            : decision.filter === 'session-reference-candidates'
              ? filterAccessibleCandidateRows(value, isAccessible)
              : decision.filter === 'model-catalog'
                ? filterModelCatalogResult(value)
                : decision.filter === 'workspace-value'
                  ? filterWorkspaceValueResult(value, isAccessible)
                  : decision.filter === 'session-search'
                    ? filterSessionSearchResult(value, isAccessible)
                    : value
        const isBinaryMethod = INVOKE_BINARY_RESULT_METHODS.has(`${namespace}/${method}`)
        if (isBinaryMethod) {
          const ifVersion = headerValue(req, IF_VERSION_HEADER)?.trim()
          if (
            ifVersion !== undefined &&
            ifVersion !== '' &&
            isPlainObject(travels) &&
            typeof travels.version === 'string' &&
            travels.version !== '' &&
            travels.version === ifVersion
          ) {
            responseJson(res, 200, { ok: true, notModified: true, version: travels.version })
            return
          }
        }
        if (isBinaryMethod && headerValue(req, BINARY_ENVELOPE_REQUEST_HEADER) === '1') {
          let envelope: Buffer | null = null
          try {
            envelope = encodeBinaryEnvelope(travels)
          } catch {
            envelope = null
          }
          if (envelope !== null) {
            res.setHeader('Content-Type', 'application/octet-stream')
            res.setHeader('Content-Length', String(envelope.byteLength))
            res.setHeader('Cache-Control', 'no-store')
            res.setHeader('X-Content-Type-Options', 'nosniff')
            res.setHeader('Content-Security-Policy', "default-src 'none'; frame-ancestors 'none'")
            res.setHeader('x-zr-content-encoding', BINARY_ENVELOPE_ENCODING)
            res.writeHead(200)
            res.end(envelope)
            return
          }
        }
        const wire = isBinaryMethod ? markInvokeBinary(travels) : travels
        await responseCompressedJson(req, res, 200, { ok: true, value: wire })
      } catch (error) {
        if (namespace === 'rewind' && method === 'rewind') {
          if (!decideInvoke(namespace, method, args, isAccessible).allow) {
            responseJson(res, 403, { ok: false, error: { code: 'not-shared' } })
            return
          }
          const env = errorEnvelopeOf(error)
          if (env.error.code === 'session/workspace-attach-failed') {
            const partialChild =
              isPlainObject(env.error.details) &&
              typeof env.error.details.sessionId === 'string' &&
              env.error.details.sessionId !== ''
                ? env.error.details.sessionId
                : undefined
            if (partialChild !== undefined && unsharedDuringRewind?.has(partialChild)) {
              responseJson(res, 403, { ok: false, error: { code: 'not-shared' } })
              return
            }
            if (partialChild === undefined || !isAccessible(partialChild)) {
              await responseCompressedJson(req, res, 200, { ok: false, error: { code: 'gateway/internal' } })
              return
            }
          }
          await responseCompressedJson(req, res, 200, env)
          return
        }
        await responseCompressedJson(req, res, 200, errorEnvelopeOf(error))
      } finally {
        res.off('close', onClientGone)
        const remaining = (invokesByDevice.get(device) ?? 1) - 1
        if (remaining <= 0) invokesByDevice.delete(device)
        else invokesByDevice.set(device, remaining)
      }
      return
    }

    if (req.method === 'POST' && pathname === `${RELAY_PREFIX}/v1/http`) {
      const body = await readBodyOrRespond(req, res)
      if (body === undefined) return
      if (body.body !== undefined) {
        responseJson(res, 400, { ok: false, error: { code: 'bad-request' } })
        return
      }
      const route = body.route
      const query = body.query
      if (typeof route !== 'string' || typeof query !== 'string') {
        responseJson(res, 400, { ok: false, error: { code: 'bad-request' } })
        return
      }
      const decision = decideHttpRoute(route, query, isAccessible)
      if (!decision.allow) {
        const status =
          decision.reason === 'unknown-route'
            ? 404
            : decision.reason === 'not-shared'
              ? 403
              : 400
        responseJson(res, status, { ok: false, error: { code: decision.reason } })
        return
      }
      const dispatch = options.getApiFetch?.()
      if (dispatch === undefined) {
        responseJson(res, 501, { ok: false, error: { code: 'unsupported' } })
        return
      }
      let request: Request
      try {
        request = new Request(`http://relay.local/api/${route}?${decision.query}`, {
          method: 'GET',
          signal: hangUpOf(res),
        })
      } catch {
        responseJson(res, 400, { ok: false, error: { code: 'bad-request' } })
        return
      }
      try {
        const upstream = await dispatch(request)
        const bodyText = await upstream.text()
        const contentType = upstream.headers.get('content-type') ?? undefined
        responseJson(res, 200, {
          ok: true,
          value: { status: upstream.status, ...(contentType !== undefined ? { contentType } : {}), body: bodyText },
        })
      } catch {
        responseJson(res, 502, { ok: false, error: { code: 'internal' } })
      }
      return
    }

    if (req.method === 'POST' && pathname === `${RELAY_PREFIX}/v1/plugin`) {
      const bridge = options.pluginBridge
      if (bridge === undefined) {
        responseJson(res, 501, { ok: false, error: { code: 'unsupported' } })
        return
      }
      const pluginMethod = headerValue(req, 'x-zr-method') ?? 'GET'
      const bodylessMethod = pluginMethod === 'GET' || pluginMethod === 'HEAD'
      let bodyBytes = 0
      if (bodylessMethod) {
        for await (const chunk of req) {
          bodyBytes += (chunk as Buffer).length
          break
        }
        if (bodyBytes > 0) {
          relayPluginError(res, 400, 'bad-request')
          await drainUpload(req, 0, drainDeadlineMs, drainSlackBytes)
          return
        }
      }
      const pluginName = headerValue(req, 'x-zr-plugin')
      const pluginVersion = headerValue(req, 'x-zr-plugin-version')
      const pluginDigest = headerValue(req, 'x-zr-plugin-digest')
      const pluginAdapterCompat = headerValue(req, 'x-zr-plugin-adapter-compat') === '1'
      const pluginRouteDigest = headerValue(req, 'x-zr-plugin-route-digest')
      const pluginSurfaceDigest = headerValue(req, 'x-zr-plugin-surface-digest')
      const pluginBackendDigest = headerValue(req, 'x-zr-plugin-backend-digest')
      const routePath = headerValue(req, 'x-zr-path')
      const rawQuery = headerValue(req, 'x-zr-query') ?? ''
      if (
        pluginName === undefined || pluginName === '' ||
        pluginVersion === undefined || pluginVersion === '' ||
        pluginDigest === undefined || pluginDigest === '' ||
        routePath === undefined || !routePath.startsWith('/')
      ) {
        relayPluginError(res, 400, 'bad-request')
        return
      }
      const clientIdentity: PluginIdentityDescriptor = {
        version: pluginVersion,
        digest: pluginDigest,
        ...(pluginAdapterCompat ? { adapterCompat: true } : {}),
        ...(pluginRouteDigest !== undefined ? { routeTableDigest: pluginRouteDigest } : {}),
        ...(pluginSurfaceDigest !== undefined ? { surfaceDigest: pluginSurfaceDigest } : {}),
        ...(pluginBackendDigest !== undefined ? { backendDigest: pluginBackendDigest } : {}),
      }
      const adapterHit = matchAdapterRoute(options.pluginBridge?.adapters, routePath)
      if (adapterHit !== undefined) {
        const { adapter, route: adapterRoute } = adapterHit
        if (adapterOwnsRegistryEntry(adapter, bridge.registry.get(adapter.plugin))) {
          if (pluginName !== adapter.plugin || !matchPluginIdentity(adapter.declaration, clientIdentity).ok) {
            relayPluginError(res, 409, 'plugin-mismatch')
            return
          }
          if (adapterTailShapeViolation(adapterRoute, routePath)) {
            relayPluginError(res, 400, 'bad-request')
            return
          }
          let adapterConsent: Record<string, boolean> = {}
          try {
            adapterConsent = bridge.getConsent(headerValue(req, 'x-zen-remote-device') ?? '')
          } catch {
            adapterConsent = {}
          }
          if (adapterConsent[adapter.plugin] !== true) {
            relayPluginError(res, 403, 'consent-off')
            return
          }
          if (!adapterRoute.methods.includes(pluginMethod)) {
            relayPluginError(res, 405, 'method-undeclared')
            return
          }
          const adapterDevice = headerValue(req, 'x-zen-remote-device') ?? ''
          if ((pluginsByDevice.get(adapterDevice) ?? 0) >= MAX_PLUGIN_REQUESTS_PER_DEVICE) {
            relayPluginError(res, 429, 'busy')
            return
          }
          pluginsByDevice.set(adapterDevice, (pluginsByDevice.get(adapterDevice) ?? 0) + 1)
          let adapterGone = false
          let multiValueRefusal = false
          let adapterQueryOverride: string | undefined
          const adapterHangUp = new AbortController()
          const onAdapterGone = (): void => {
            adapterGone = true
            if (!res.writableEnded) adapterHangUp.abort()
          }
          res.on('close', onAdapterGone)
          res.on('error', onAdapterGone)
          try {
            const adapterSearch = new URLSearchParams(rawQuery)
            let parsedBody: unknown
            let bodyGiven = false
            let bufferedBody: Buffer | undefined
            if (!bodylessMethod && adapterRoute.locator.in === 'json-body') {
              const chunks: Buffer[] = []
              let size = 0
              let over = false
              for await (const chunk of req) {
                size += (chunk as Buffer).length
                if (size > adapterRoute.maxBody) {
                  over = true
                  break
                }
                chunks.push(Buffer.from(chunk as Uint8Array))
              }
              if (over) {
                relayPluginError(res, 413, 'body-too-large')
                void drainUpload(req, 0, drainDeadlineMs, drainSlackBytes)
                return
              }
              bufferedBody = Buffer.concat(chunks)
              if (bufferedBody.length > 0) {
                try {
                  parsedBody = JSON.parse(bufferedBody.toString('utf8'))
                  bodyGiven = true
                } catch {
                  relayPluginError(res, 400, 'bad-request')
                  return
                }
              }
            }
            const hits = (() => {
              try {
                return locateAdapterIds(adapterRoute, routePath, adapterSearch, bodyGiven ? parsedBody : undefined)
              } catch (error) {
                if (error instanceof AdapterMultiValueQueryError) {
                  multiValueRefusal = true
                  return []
                }
                throw error
              }
            })()
            if (multiValueRefusal) {
              relayPluginError(res, 400, 'bad-query')
              return
            }
            if (hits.length === 0) {
              relayPluginError(res, 400, 'bad-request')
              return
            }
            for (const hit of hits) {
              if (!isAccessible(hit.value)) {
                relayPluginError(res, 403, 'not-shared')
                return
              }
            }
            let loopbackBody: Buffer | undefined
            if (bodyGiven) loopbackBody = Buffer.from(JSON.stringify(parsedBody), 'utf8')
            const serverHook = adapter.hooks.server?.request
            if (serverHook !== undefined) {
              let verdict: AdapterVerdict
              try {
                verdict = serverHook({ method: pluginMethod, pathname: routePath, route: adapterRoute, query: adapterSearch, body: bodyGiven ? parsedBody : undefined })
              } catch {
                relayPluginError(res, 403, 'internal')
                return
              }
              if (!verdict.allow) {
                relayPluginError(res, 403, verdict.reason)
                return
              }
              if (bodyGiven && verdict.body !== undefined) {
                loopbackBody = Buffer.from(JSON.stringify(verdict.body), 'utf8')
              }
              adapterQueryOverride = verdict.query !== undefined ? verdict.query.toString() : undefined
            }
            const adapterAccept = headerValue(req, 'accept')
            const adapterRange = headerValue(req, 'range')
            const adapterContentType = headerValue(req, 'content-type')
            let adapterBodyStream: import('node:stream').Readable | null = null
            let adapterBodyGateError: Error | undefined
            if (!bodylessMethod && adapterRoute.locator.in === 'json-body') {
              adapterBodyStream = Readable.from(loopbackBody ?? Buffer.alloc(0))
            } else if (!bodylessMethod) {
              let pumped = 0
              const gate = new Transform({
                transform(chunk: Buffer, _encoding, callback) {
                  pumped += chunk.length
                  if (pumped > adapterRoute.maxBody) {
                    callback(new Error('body-too-large'))
                    return
                  }
                  callback(null, chunk)
                },
              })
              gate.on('error', (error) => {
                adapterBodyGateError = error
                adapterHangUp.abort()
              })
              req.pipe(gate)
              adapterBodyStream = gate
            }
            const outbound = await bridge.loopback.request(
              pluginMethod,
              routePath,
              adapterQueryOverride ?? rawQuery,
              {
                ...(adapterAccept !== undefined ? { accept: adapterAccept } : {}),
                ...(adapterRange !== undefined ? { range: adapterRange } : {}),
                ...(adapterContentType !== undefined ? { contentType: adapterContentType } : {}),
              },
              adapterBodyStream,
              adapterHangUp.signal,
            )
            if (adapterBodyGateError !== undefined && !res.headersSent) {
              relayPluginError(res, 413, 'body-too-large')
              void drainUpload(req, 0, drainDeadlineMs, drainSlackBytes)
              return
            }
            res.writeHead(outbound.status, {
              ...(outbound.contentType !== undefined ? { 'Content-Type': outbound.contentType } : {}),
              ...(outbound.contentLength !== undefined ? { 'Content-Length': outbound.contentLength } : {}),
              ...(outbound.cacheControl !== undefined ? { 'Cache-Control': outbound.cacheControl } : {}),
              ...outbound.extraHeaders,
            })
            await streamPluginResponse(outbound.stream, res, () => adapterGone, endDrainTimeoutMs)
          } catch (error) {
            if (adapterHangUp.signal.aborted) {
              try {
                res.destroy()
              } catch {
              }
            } else if (isLoopbackAuthError(error)) {
              relayPluginError(res, 502, 'loopback-auth')
            } else if (!res.headersSent) {
              relayPluginError(res, 502, 'internal')
            } else {
              try {
                res.destroy()
              } catch {
              }
            }
          } finally {
            res.off('close', onAdapterGone)
            res.off('error', onAdapterGone)
            const remaining = (pluginsByDevice.get(adapterDevice) ?? 1) - 1
            if (remaining <= 0) pluginsByDevice.delete(adapterDevice)
            else pluginsByDevice.set(adapterDevice, remaining)
          }
          return
        }
      }
      const validation = await validatePluginCall(
        bridge,
        {
          pluginName,
          pluginVersion,
          pluginDigest,
          ...(pluginAdapterCompat ? { adapterCompat: true } : {}),
          ...(pluginRouteDigest !== undefined ? { routeTableDigest: pluginRouteDigest } : {}),
          ...(pluginSurfaceDigest !== undefined ? { surfaceDigest: pluginSurfaceDigest } : {}),
          ...(pluginBackendDigest !== undefined ? { backendDigest: pluginBackendDigest } : {}),
          routePath,
          rawQuery,
        },
        isAccessible,
        async (maxBody) => {
          const chunks: Buffer[] = []
          let size = 0
          try {
            for await (const chunk of req) {
              size += (chunk as Buffer).length
              if (size > maxBody) return { kind: 'over' as const }
              chunks.push(Buffer.from(chunk as Uint8Array))
            }
          } catch {
            return { kind: 'corrupt' as const }
          }
          const buffered = Buffer.concat(chunks)
          if (buffered.length === 0) return { kind: 'body' as const, buffered }
          try {
            return { kind: 'body' as const, buffered, parsed: JSON.parse(buffered.toString('utf8')) }
          } catch {
            return { kind: 'corrupt' as const }
          }
        },
        headerValue(req, 'x-zen-remote-device') ?? '',
      )
      if (!validation.ok) {
        relayPluginError(res, validation.status, validation.code)
        if (validation.code === 'body-too-large') void drainUpload(req, 0, drainDeadlineMs, drainSlackBytes)
        return
      }
      const route = validation.route
      if (!routeMethodsOf(route).includes(pluginMethod)) {
        relayPluginError(res, 405, 'method-undeclared')
        return
      }
      const maxBody = routeMaxBodyOf(route)
      const declaredLength = Number(headerValue(req, 'content-length'))
      if (!bodylessMethod && validation.bufferedBody === undefined && Number.isFinite(declaredLength) && declaredLength > maxBody) {
        relayPluginError(res, 413, 'body-too-large')
        await drainUpload(req, 0, drainDeadlineMs, drainSlackBytes)
        return
      }
      const params = validation.params
      const normalizedQuery = validation.normalizedQuery
      const device = headerValue(req, 'x-zen-remote-device') ?? ''
      if ((pluginsByDevice.get(device) ?? 0) >= MAX_PLUGIN_REQUESTS_PER_DEVICE) {
        relayPluginError(res, 429, 'busy')
        return
      }
      pluginsByDevice.set(device, (pluginsByDevice.get(device) ?? 0) + 1)
      let clientGone = false
      let bodyGateError: Error | undefined
      const hangUp = new AbortController()
      const onClientGone = (): void => {
        clientGone = true
        if (!res.writableEnded) hangUp.abort()
      }
      res.on('close', onClientGone)
      res.on('error', onClientGone)
      try {
        const accept = headerValue(req, 'accept')
        const range = headerValue(req, 'range')
        const contentType = headerValue(req, 'content-type')
        let bodyStream: import('node:http').IncomingMessage | import('node:stream').Readable | null = null
        const bodyAbort = new AbortController()
        const bodySignal = AbortSignal.any([hangUp.signal, bodyAbort.signal])
        if (validation.bufferedBody !== undefined) {
          bodyStream = Readable.from(validation.bufferedBody)
        } else if (!bodylessMethod) {
          let pumped = 0
          const gate = new Transform({
            transform(chunk: Buffer, _encoding, callback) {
              pumped += chunk.length
              if (pumped > maxBody) {
                req.pause()
                callback(new Error('body-too-large'))
                return
              }
              callback(null, chunk)
            },
          })
          gate.on('error', (error) => {
            if (bodyGateError === undefined) bodyGateError = error
            bodyAbort.abort()
          })
          req.on('error', (error) => {
            if (bodyGateError === undefined) bodyGateError = error
            gate.destroy(error)
          })
          gate.on('close', () => { if (!res.writableEnded) req.pause() })
          bodyStream = gate
          req.pipe(gate)
        }
        const outbound = await bridge.loopback.request(
          pluginMethod,
          routePath,
          normalizedQuery,
          {
            ...(accept !== undefined ? { accept } : {}),
            ...(range !== undefined ? { range } : {}),
            ...(contentType !== undefined ? { contentType } : {}),
          },
          bodyStream,
          bodySignal,
        )
        res.writeHead(outbound.status, {
          ...(outbound.contentType !== undefined ? { 'Content-Type': outbound.contentType } : {}),
          ...(outbound.contentLength !== undefined ? { 'Content-Length': outbound.contentLength } : {}),
          ...(outbound.cacheControl !== undefined ? { 'Cache-Control': outbound.cacheControl } : {}),
        })
        await streamPluginResponse(outbound.stream, res, () => clientGone, endDrainTimeoutMs)
      } catch (error) {
        if (!res.headersSent && bodyGateError !== undefined && bodyGateError.message === 'body-too-large') {
          relayPluginError(res, 413, 'body-too-large')
          void drainUpload(req, 0, drainDeadlineMs, drainSlackBytes)
        } else if (hangUp.signal.aborted) {
          try {
            res.destroy()
          } catch {
          }
        } else if (isLoopbackAuthError(error)) {
          relayPluginError(res, 502, 'loopback-auth')
        } else if (!res.headersSent) {
          relayPluginError(res, 502, 'internal')
        } else {
          try {
            res.destroy()
          } catch {
          }
        }
      } finally {
        res.off('close', onClientGone)
        res.off('error', onClientGone)
        const remaining = (pluginsByDevice.get(device) ?? 1) - 1
        if (remaining <= 0) pluginsByDevice.delete(device)
        else pluginsByDevice.set(device, remaining)
      }
      return
    }

    if (req.method === 'POST' && pathname === `${RELAY_PREFIX}/v1/plugin-tunnel/open`) {
      const tunnel = options.pluginBridge?.tunnel
      if (tunnel === undefined) {
        responseJson(res, 501, { ok: false, error: { code: 'unsupported' } })
        return
      }
      await tunnel.open(req, res)
      return
    }

    if (req.method === 'POST' && pathname === `${RELAY_PREFIX}/v1/plugin-tunnel/send`) {
      const tunnel = options.pluginBridge?.tunnel
      if (tunnel === undefined) {
        responseJson(res, 501, { ok: false, error: { code: 'unsupported' } })
        return
      }
      await tunnel.send(req, res)
      return
    }

    if (req.method === 'POST' && pathname === `${RELAY_PREFIX}/v1/plugin-tunnel/close`) {
      const tunnel = options.pluginBridge?.tunnel
      if (tunnel === undefined) {
        responseJson(res, 501, { ok: false, error: { code: 'unsupported' } })
        return
      }
      await tunnel.close(req, res)
      return
    }

    if (req.method === 'POST' && pathname === `${RELAY_PREFIX}/v1/upload`) {
      if (Number(req.headers['content-length']) > uploadCapBytes) {
        res.setHeader('Connection', 'close')
        responseJson(res, 413, PAYLOAD_TOO_LARGE)
        await drainUpload(req, 0, drainDeadlineMs, drainSlackBytes)
        return
      }
      const decision = decideUploadQuery(new URL(req.url ?? '/', 'http://dsh.internal').search, isAccessible)
      if (!decision.allow) {
        await drainUpload(req, 0, drainDeadlineMs, drainSlackBytes)
        responseJson(res, decision.reason === 'not-shared' ? 403 : 400, { ok: false, error: { code: decision.reason } })
        return
      }
      const dispatch = options.getApiFetch?.()
      if (dispatch === undefined) {
        await drainUpload(req, 0, drainDeadlineMs, drainSlackBytes)
        responseJson(res, 501, { ok: false, error: { code: 'unsupported' } })
        return
      }
      const device = headerValue(req, 'x-zen-remote-device') ?? ''
      if ((uploadsByDevice.get(device) ?? 0) >= MAX_UPLOADS_PER_DEVICE) {
        await drainUpload(req, 0, drainDeadlineMs, drainSlackBytes)
        responseJson(res, 429, { ok: false, error: { code: 'too-many-uploads' } })
        return
      }
      const hangUp = new AbortController()
      const pump = pumpUploadBody(req, res, uploadCapBytes, hangUp)
      let request: Request
      try {
        const init: RequestInit = {
          method: 'POST',
          headers: { 'content-type': 'application/octet-stream' },
          body: pump.body,
          signal: hangUp.signal,
        }
        // `duplex: 'half'` is mandatory for a streaming request body; the
        // resolved RequestInit type hides the field (the DOM-vs-undici
        // conditional in @types/node), so the assignment carries its own
        // cast.
        ;(init as { duplex?: string }).duplex = 'half'
        request = new Request(`http://relay.local${UPLOAD_HTTP_PATH}?${decision.query}`, init)
      } catch {
        responseJson(res, 502, { ok: false, error: { code: 'internal' } })
        return
      }
      uploadsByDevice.set(device, (uploadsByDevice.get(device) ?? 0) + 1)
      try {
        const upstream = await dispatch(request)
        const bodyText = await upstream.text()
        if (pump.tooLarge()) {
          res.setHeader('Connection', 'close')
          responseJson(res, 413, PAYLOAD_TOO_LARGE)
          await drainUpload(req, pump.received(), drainDeadlineMs, drainSlackBytes)
          return
        }
        const contentType = upstream.headers.get('content-type') ?? undefined
        responseJson(res, 200, {
          ok: true,
          value: { status: upstream.status, ...(contentType !== undefined ? { contentType } : {}), body: bodyText },
        })
      } catch {
        if (pump.tooLarge()) {
          res.setHeader('Connection', 'close')
          responseJson(res, 413, PAYLOAD_TOO_LARGE)
          await drainUpload(req, pump.received(), drainDeadlineMs, drainSlackBytes)
          return
        }
        responseJson(res, 502, { ok: false, error: { code: 'internal' } })
      } finally {
        pump.detach()
        const remaining = (uploadsByDevice.get(device) ?? 1) - 1
        if (remaining <= 0) uploadsByDevice.delete(device)
        else uploadsByDevice.set(device, remaining)
      }
      return
    }

    if (req.method === 'POST' && pathname === `${RELAY_PREFIX}/v1/stream-uplink`) {
      const body = await readBodyOrRespond(req, res)
      if (body === undefined) return
      const streamId = body.streamId
      const seq = body.seq
      const items = body.items
      const end = body.end
      if (
        typeof streamId !== 'string' ||
        streamId === '' ||
        typeof seq !== 'number' ||
        !Number.isSafeInteger(seq) ||
        seq < 1 ||
        (items !== undefined && !Array.isArray(items)) ||
        (end !== undefined && typeof end !== 'boolean') ||
        !((Array.isArray(items) && items.length > 0) || end === true)
      ) {
        responseJson(res, 400, { ok: false, error: { code: 'bad-request' } })
        return
      }
      const device = headerValue(req, 'x-zen-remote-device') ?? ''
      const entry = liveUplinkStreams.get(streamId)
      if (entry === undefined || entry.device !== device) {
        responseJson(res, 404, { ok: false, error: { code: 'unknown-stream' } })
        return
      }
      if (!entry.sessionIds.every((id) => isAccessible(id))) {
        responseJson(res, 403, { ok: false, error: { code: 'not-shared' } })
        return
      }
      if (seq !== entry.nextSeq) {
        responseJson(res, 409, { ok: false, error: { code: 'out-of-order' } })
        return
      }
      entry.nextSeq += 1
      if (Array.isArray(items)) {
        for (const item of items) {
          const itemBytes = Buffer.byteLength(JSON.stringify(item) ?? '', 'utf8')
          const status = entry.queue.push(item, itemBytes)
          if (status === 'after-end') {
            responseJson(res, 400, { ok: false, error: { code: 'uplink-after-end' } })
            return
          }
          if (status === 'overflow') {
            responseJson(res, 413, { ok: false, error: { code: 'uplink-overflow' } })
            return
          }
        }
      }
      if (end === true) entry.queue.end()
      responseJson(res, 200, { ok: true })
      return
    }

    if (req.method === 'POST' && pathname === `${RELAY_PREFIX}/v1/session-snapshot`) {
      const body = await readBodyOrRespond(req, res)
      if (body === undefined) return
      const reqObj = isPlainObject(body.request) ? body.request : body
      let knownCursor: number | undefined
      if (body.knownCursor !== undefined) {
        if (!isValidKnownCursor(body.knownCursor)) {
          responseJson(res, 400, { ok: false, error: { code: 'bad-request' } })
          return
        }
        knownCursor = body.knownCursor
      }
      const cleanRequest: Record<string, unknown> = {
        address: reqObj.address,
      }
      if (reqObj.maxMessages !== undefined) {
        if (typeof reqObj.maxMessages !== 'number' || !Number.isSafeInteger(reqObj.maxMessages) || reqObj.maxMessages < 1) {
          responseJson(res, 400, { ok: false, error: { code: 'bad-request' } })
          return
        }
        cleanRequest.maxMessages = reqObj.maxMessages
      }
      if (reqObj.turnWindow !== undefined) {
        if (!isPlainObject(reqObj.turnWindow)) {
          responseJson(res, 400, { ok: false, error: { code: 'bad-request' } })
          return
        }
        const tw: Record<string, unknown> = {}
        if (reqObj.turnWindow.minMessages !== undefined) {
          if (
            typeof reqObj.turnWindow.minMessages !== 'number' ||
            !Number.isSafeInteger(reqObj.turnWindow.minMessages) ||
            reqObj.turnWindow.minMessages < 0
          ) {
            responseJson(res, 400, { ok: false, error: { code: 'bad-request' } })
            return
          }
          tw.minMessages = reqObj.turnWindow.minMessages
        }
        if (reqObj.turnWindow.minTurns !== undefined) {
          if (
            typeof reqObj.turnWindow.minTurns !== 'number' ||
            !Number.isSafeInteger(reqObj.turnWindow.minTurns) ||
            reqObj.turnWindow.minTurns < 0
          ) {
            responseJson(res, 400, { ok: false, error: { code: 'bad-request' } })
            return
          }
          tw.minTurns = reqObj.turnWindow.minTurns
        }
        cleanRequest.turnWindow = tw
      }
      if (reqObj.assistantStream !== undefined) {
        if (typeof reqObj.assistantStream !== 'boolean') {
          responseJson(res, 400, { ok: false, error: { code: 'bad-request' } })
          return
        }
        cleanRequest.assistantStream = reqObj.assistantStream
      } else {
        cleanRequest.assistantStream = true
      }

      const decision = decideStream('session', 'follow', { request: cleanRequest }, isAccessible)
      if (!decision.allow) {
        if (decision.reason === 'not-shared') {
          responseJson(res, 403, { ok: false, error: { code: 'not-shared' } })
        } else {
          responseJson(res, 400, { ok: false, error: { code: 'bad-request' } })
        }
        return
      }

      const device = headerValue(req, 'x-zen-remote-device') ?? ''
      if ((snapshotsByDevice.get(device) ?? 0) >= MAX_SNAPSHOTS_PER_DEVICE || activeSnapshotsTotal >= MAX_SNAPSHOTS_GLOBAL) {
        responseJson(res, 429, { ok: false, error: { code: 'too-many-snapshots' } })
        return
      }
      snapshotsByDevice.set(device, (snapshotsByDevice.get(device) ?? 0) + 1)
      activeSnapshotsTotal += 1

      const hangUp = new AbortController()
      const onClientGone = (): void => {
        if (!res.writableEnded) hangUp.abort()
      }
      res.on('close', onClientGone)
      res.on('error', onClientGone)
      const killSnapshot = (): void => {
        hangUp.abort()
      }
      openStreamKills.add(killSnapshot)

      let iterator: AsyncIterator<unknown> | undefined
      try {
        if (serverClosedReason !== null) {
          responseJson(res, 502, { ok: false, error: { code: 'internal' } })
          return
        }
        const iterable = await gateway.stream(
          withPeer(
            {
              namespace: 'session',
              method: 'follow',
              args: { request: cleanRequest },
              signal: hangUp.signal,
            },
            options.getPeer,
          ),
        )
        iterator = iterable[Symbol.asyncIterator]()
        const first = await iterator.next()
        await Promise.resolve(iterator.return?.()).catch(() => {})
        iterator = undefined

        if (hangUp.signal.aborted || res.writableEnded || res.destroyed) return
        if (serverClosedReason !== null) {
          responseJson(res, 502, { ok: false, error: { code: 'internal' } })
          return
        }
        if (!decision.sessionIds.every((id) => isAccessible(id))) {
          responseJson(res, 403, { ok: false, error: { code: 'not-shared' } })
          return
        }
        if (first.done || !isPlainObject(first.value) || first.value.type !== 'snapshot') {
          responseJson(res, 502, { ok: false, error: { code: 'internal' } })
          return
        }
        const evaluated = evaluateKnownCursor(first.value, knownCursor)
        const value = evaluated.mode === 'full' ? { mode: 'full', snapshot: evaluated.snapshot } : evaluated
        await responseCompressedJson(req, res, 200, { ok: true, value })
      } catch {
        if (!hangUp.signal.aborted && !res.writableEnded && !res.destroyed && !res.headersSent) {
          responseJson(res, 502, { ok: false, error: { code: 'internal' } })
        }
      } finally {
        if (iterator !== undefined) {
          await Promise.resolve(iterator.return?.()).catch(() => {})
        }
        openStreamKills.delete(killSnapshot)
        res.off('close', onClientGone)
        res.off('error', onClientGone)
        const remaining = (snapshotsByDevice.get(device) ?? 1) - 1
        if (remaining <= 0) snapshotsByDevice.delete(device)
        else snapshotsByDevice.set(device, remaining)
        activeSnapshotsTotal = Math.max(0, activeSnapshotsTotal - 1)
      }
      return
    }

    if (req.method === 'POST' && pathname === `${RELAY_PREFIX}/v1/stream`) {
      const body = await readBodyOrRespond(req, res)
      if (body === undefined) return
      const namespace = body.namespace
      const method = body.method
      const args = body.args
      if (
        typeof namespace !== 'string' ||
        namespace === '' ||
        typeof method !== 'string' ||
        method === '' ||
        args === null ||
        typeof args !== 'object' ||
        Array.isArray(args)
      ) {
        responseJson(res, 400, { ok: false, error: { code: 'bad-request' } })
        return
      }
      const decision = decideStream(namespace, method, args, isAccessible)
      const streamKnownCursor =
        namespace === 'session' && method === 'follow' && isValidKnownCursor(body.knownCursor)
          ? body.knownCursor
          : undefined
      if (!decision.allow) {
        responseJson(res, 403, { ok: false, error: { code: decision.reason } })
        return
      }
      let uplinkWindow: RelayUplinkWindow | undefined
      if (isPlainObject(body.uplinkWindow)) {
        const candidate = body.uplinkWindow
        if (
          typeof candidate.maxBytes === 'number' &&
          Number.isSafeInteger(candidate.maxBytes) &&
          candidate.maxBytes > 0 &&
          typeof candidate.frameOverheadBytes === 'number' &&
          Number.isSafeInteger(candidate.frameOverheadBytes) &&
          candidate.frameOverheadBytes >= 0
        ) {
          uplinkWindow = { maxBytes: candidate.maxBytes, frameOverheadBytes: candidate.frameOverheadBytes }
        }
      }
      const device = headerValue(req, 'x-zen-remote-device') ?? ''
      if ((streamsByDevice.get(device) ?? 0) >= MAX_STREAMS_PER_DEVICE) {
        responseJson(res, 429, { ok: false, error: { code: 'too-many-streams' } })
        return
      }
      streamsByDevice.set(device, (streamsByDevice.get(device) ?? 0) + 1)
      try {
        if (namespace === 'job' && method === 'follow') {
          const request = isPlainObject(args) ? args.request : undefined
          const jobId =
            isPlainObject(request) && typeof request.jobId === 'string' && request.jobId !== ''
              ? request.jobId
              : undefined
          const sessionId = decision.sessionIds[0] ?? ''
          if (jobId === undefined || sessionId === '' || !(await ownsJob(sessionId, jobId, hangUpOf(res)))) {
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
            const deviceName = deviceNames.get(device)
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
          liveUplinkStreams.set(uplinkStreamId, {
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
        if (eventsSub !== undefined) liveEventSubscriptions.add(eventsSub)

        let unsubscribe = (): void => {}
        let applyToState: ((frame: unknown) => void) | undefined
        let forgeState: ForgeStatesState | undefined
        let sessionStatusFilter: ((frame: unknown) => Record<string, unknown> | null) | undefined
        let sessionStatusPrepare: ((current: unknown) => unknown | null) | undefined
        let sessionSearchPrepare: ((current: unknown) => unknown | null) | undefined
        let companionAbort: AbortController | undefined

        if (decision.filter === 'workspace') {
          const state = createWorkspaceFollowState()
          applyToState = (frame) => state.apply(frame)
          unsubscribe = store.subscribe((event) => {
            if (event.type !== 'shared' && event.type !== 'unshared') return
            if (finished || clientGone) return
            for (const frame of state.onShareChange(event.sessionId, isAccessible)) {
              void writeLine({ type: 'frame', frame })
            }
          })
        } else if (decision.filter === 'control') {
          const syncProjections = async (sessionId: string): Promise<void> => {
            let result: unknown
            try {
              result = await gateway.invoke(withPeer({
                namespace: 'session',
                method: 'projections',
                args: { request: { sessionId } },
                signal: hangUp.signal,
              }, options.getPeer))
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
          const state = createForgeStatesState()
          forgeState = state
          unsubscribe = store.subscribe((event) => {
            if (event.type !== 'shared' && event.type !== 'unshared') return
            if (finished || clientGone) return
            for (const frame of state.onShareChange(isAccessible)) {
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
                for (const state of cache.values()) {
                  if (!isAccessible(state.sessionId)) continue
                  exposed.add(state.sessionId)
                  items.push(state)
                }
                void writeLine({ type: 'frame', frame: { type: 'baseline', items } }, false, sessionStatusPrepare)
                return
              }
            }
            for (const [id, state] of cache) {
              if (!isAccessible(id) || exposed.has(id)) continue
              exposed.add(id)
              void writeLine({ type: 'frame', frame: { type: 'changed', state } }, false, sessionStatusPrepare)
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
          for (const id of decision.sessionIds) viewers.set(id, (viewers.get(id) ?? 0) + 1)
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
            ? (frame) => filterEventsFrame(eventsSub, frame)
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
          const reason = serverClosedReason
          closeWith(
            reason === null || reason === ''
              ? { type: 'error', error: { code: 'server-restart' } }
              : { type: 'error', error: { code: 'server-restart', message: reason } },
          )
        }
        openStreamKills.add(killThisStream)
        tableUnsubscribers.add(unsubscribe)

        const firstInaccessible = decision.sessionIds.find((id) => !isAccessible(id))
        const restartReason = serverClosedReason

        try {
          if (restartReason !== null) {
            killThisStream()
          } else if (firstInaccessible !== undefined) {
            hangUp.abort()
            closeWith({
              type: 'error',
              error: { code: 'unshared', reason: 'manual', message: `shared session ${firstInaccessible} is no longer shared` },
            })
          } else {
            if (forgeState !== undefined) {
              companionAbort = new AbortController()
              if (hangUp.signal.aborted) companionAbort.abort()
              else hangUp.signal.addEventListener('abort', () => companionAbort?.abort(), { once: true })
              try {
                const listValue = await gateway.invoke(withPeer({
                  namespace: 'session',
                  method: 'list',
                  args: { _request: {} },
                  signal: companionAbort.signal,
                }, options.getPeer))
                forgeState.seedFromSessionList(listValue)
              } catch {
              }
              void (async () => {
                try {
                  const ctrl = await gateway.stream(withPeer({
                    namespace: 'session',
                    method: 'control',
                    args: {},
                    signal: companionAbort!.signal,
                  }, options.getPeer))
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
            const openGatewayStream = async (): Promise<AsyncIterable<unknown>> => {
              if (eventsSub !== undefined) return openEventsStream(hangUp.signal)
              if (namespace === 'workspaceFiles' && method === 'changes') {
                const incomingStyle = wireStyleOfWorkspaceFilesArgs(method, args)
                const knownStyle = gatewayWorkspaceFilesStyle.get(gateway)
                const openChanges = (streamArgs: unknown): Promise<AsyncIterable<unknown>> =>
                  gateway.stream(withPeer({ namespace, method, args: streamArgs, signal: hangUp.signal }, options.getPeer))
                const trackStyleOnSuccess = (
                  openStream: () => Promise<AsyncIterable<unknown>>,
                  style: WorkspaceFilesWireStyle | undefined,
                ): (() => Promise<AsyncIterable<unknown>>) => async () => {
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
                if (knownStyle !== undefined && incomingStyle !== undefined && knownStyle !== incomingStyle) {
                  const preTranslated = await resolveAltWorkspaceFilesArgs(method, args, hangUp.signal)
                  if (preTranslated === undefined) return openChanges(args)
                  return streamWithZeroFrameFallback(
                    () => openChanges(preTranslated),
                    isArgumentsInvalidError,
                    trackStyleOnSuccess(() => openChanges(args), incomingStyle),
                  )
                }
                return streamWithZeroFrameFallback(
                  () => openChanges(args),
                  isArgumentsInvalidError,
                  async (primaryError) => {
                    const altArgs = await resolveAltWorkspaceFilesArgs(method, args, hangUp.signal)
                    if (altArgs === undefined) throw primaryError
                    const altStyle = wireStyleOfWorkspaceFilesArgs(method, altArgs)
                    return trackStyleOnSuccess(() => openChanges(altArgs), altStyle)()
                  },
                )
              }
              if (namespace === 'session' && method === 'searchStream') {
                return streamWithZeroFrameFallback(
                  () => gateway.stream(withPeer({ namespace, method, args, signal: hangUp.signal }, options.getPeer)),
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
                        archivedMode === 'include' ? undefined : await resolveArchivedSessionIds(hangUp.signal)
                      const value = await gateway.invoke(
                        withPeer(
                          { namespace: 'session', method: 'search', args: { request: { query } }, signal: hangUp.signal },
                          options.getPeer,
                        ),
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
                )
              }
              return gateway.stream(
                withPeer(
                  {
                    namespace,
                    method,
                    args,
                    signal: hangUp.signal,
                    ...(uplinkQueue !== undefined ? { uplink: uplinkQueue } : {}),
                    ...(uplinkWindow !== undefined ? { uplinkWindow } : {}),
                  },
                  options.getPeer,
                ),
              )
            }
            const iterable = await openGatewayStream()
            const framePrepare = sessionStatusPrepare ?? sessionSearchPrepare
            let isFirstFrame = true
            for await (const frame of iterable) {
              if (finished || clientGone) break
              if (namespace === 'job' && method === 'list') rememberJobs(ownerSessionIdOf(args), frame)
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
          openStreamKills.delete(killThisStream)
          clearInterval(heartbeat)
          unsubscribe()
          tableUnsubscribers.delete(unsubscribe)
          if (uplinkStreamId !== undefined) liveUplinkStreams.delete(uplinkStreamId)
          uplinkQueue?.close()
          if (eventsSub !== undefined) {
            liveEventSubscriptions.delete(eventsSub)
            eventsSub.events.clear()
          }
          res.off('close', onClientGone)
          res.off('error', onClientGone)
          if (decision.filter === undefined) {
            for (const id of decision.sessionIds) {
              const remaining = (viewers.get(id) ?? 1) - 1
              if (remaining <= 0) viewers.delete(id)
              else viewers.set(id, remaining)
            }
          }
        }
      } finally {
        const remaining = (streamsByDevice.get(device) ?? 1) - 1
        if (remaining <= 0) streamsByDevice.delete(device)
        else streamsByDevice.set(device, remaining)
      }
      return
    }

    if (await handleRelayWorkspace(req, res, pathname)) return

    responseJson(res, 404, { ok: false, error: { code: 'not-found' } })
  }

  handle.viewerCount = (sessionId: string): number => viewers.get(sessionId) ?? 0
  handle.closeAll = (reason: string): void => {
    for (const detach of [...tableUnsubscribers]) detach()
    tableUnsubscribers.clear()
    for (const sub of liveEventSubscriptions) {
      sub.clientId = undefined
      sub.events.clear()
    }
    liveEventSubscriptions.clear()
    for (const entry of liveUplinkStreams.values()) entry.queue.close()
    liveUplinkStreams.clear()
    serverClosedReason = typeof reason === 'string' ? reason : ''
    for (const kill of [...openStreamKills]) kill()
    openStreamKills.clear()
  }
  return handle
}

function ownerSessionIdOf(args: unknown): string {
  const request = isPlainObject(args) ? args.request : undefined
  return isPlainObject(request) && typeof request.sessionId === 'string' ? request.sessionId : ''
}

export {
  SESSION_REFERENCE_URI,
  collectReferenceTexts,
  decodeSessionReferenceUri,
  encodeSessionReferenceUri,
  mapReferenceTexts,
} from './session-reference.js'

function referencedSessionIds(namespace: string, method: string, args: unknown): string[] {
  const ids: string[] = []
  for (const text of collectReferenceTexts(namespace, method, args)) {
    for (const match of text.matchAll(SESSION_REFERENCE_URI)) {
      const id = decodeSessionReferenceUri(match[1] ?? match[2])
      if (id !== undefined) ids.push(id)
    }
  }
  return ids
}

function filterAccessibleCandidateRows(value: unknown, isAccessible: (sessionId: string) => boolean): unknown {
  if (!Array.isArray(value)) return []
  return value.filter((row) => isPlainObject(row) && typeof row.sessionId === 'string' && isAccessible(row.sessionId))
}

function hangUpOf(res: ServerResponse): AbortSignal {
  const controller = new AbortController()
  res.once('close', () => {
    if (!res.writableEnded) controller.abort()
  })
  return controller.signal
}
