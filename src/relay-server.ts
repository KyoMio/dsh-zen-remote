import { randomBytes, timingSafeEqual } from 'node:crypto'
import { realpathSync } from 'node:fs'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { createRequire } from 'node:module'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { createRelayWorkspaceHandler } from './relay-workspace.js'
import type { RemoteFsLimiter } from './remote-fs.js'
import { createDeferredRewindTracker, type DeferredRewindTracker } from './share-ops.js'
import type { ShareStore } from './share-store.js'
import { ensureServerIdMigrated, readStateFile, STATE_FILE_NAME, writeStateFile } from './state-store.js'
import { MAX_INVOKE_BODY_BYTES, MAX_UPLOAD_BYTES } from './upload-limits.js'
import {
  createControlRoutesHandler,
  type ControlRoutesHandlerOptions,
} from './relay/control-routes.js'
import {
  DEFAULT_END_DRAIN_TIMEOUT_MS,
  DRAIN_DEADLINE_MS,
  DRAIN_SLACK_BYTES,
  acceptsZrGzip,
  deviceNameHeaderOf,
  evaluateKnownCursor,
  gzipAsync,
  headerValue,
  readBodyOrRespond,
  responseCompressedJson,
  responseJson,
  type KnownCursorEvalResult,
  type RelayGateway,
  type RelayPluginBridge,
  type RelayServerInfo,
  type RelaySubHandler,
  type RelayUplinkWindow,
} from './relay/http-helpers.js'
import {
  alternateWorkspaceFilesArgs,
  createInvokeRouteHandler,
  createOwnsJob,
  createResolveAltWorkspaceFilesArgs,
  createResolveArchivedSessionIds,
  createWorkspaceExists,
  type InvokeRouteHandlerOptions,
} from './relay/invoke-route.js'
import { createPluginRoutesHandler, type PluginRoutesHandlerOptions } from './relay/plugin-routes.js'
import { MAX_STREAM_UPLINK_BYTES, RelayRuntimeState } from './relay/runtime-state.js'
import { createSnapshotRouteHandler, type SnapshotRouteHandlerOptions } from './relay/snapshot-route.js'
import { createStreamRouteHandler, type StreamRouteHandlerOptions } from './relay/stream-route.js'
import { createUploadRoutesHandler, type UploadRoutesHandlerOptions } from './relay/upload-routes.js'

/**
 * Registration prefix on the host webServer. Deliberately WITHOUT the
 * trailing slash: the webserver matches a prefix route as `pathname === p ||
 * pathname.startsWith(p + '/')`, so a trailing slash here would match only
 * `…/relay//…` shapes and never `…/relay/ping`.
 */
export const RELAY_PREFIX = '/_dsh/zen-remote/relay'

const RELAY_PROTOCOL = 1
const DEFAULT_HEARTBEAT_MS = 15_000
const DEFAULT_UPLOAD_CAP_BYTES = MAX_UPLOAD_BYTES
const SERVER_ID_PATTERN = /^[0-9a-f]{8}$/
const SERVER_ID_FILE = STATE_FILE_NAME

export {
  MAX_STREAM_UPLINK_BYTES,
  MAX_UPLOAD_BYTES,
  acceptsZrGzip,
  alternateWorkspaceFilesArgs,
  evaluateKnownCursor,
  responseCompressedJson,
}
export type { KnownCursorEvalResult, RelayGateway, RelayServerInfo, RelayUplinkWindow }

/** The `/api` route the upload channel dispatches into, verbatim from the
 * host's own registration (RT dsh-client-file-upload lib/index.js:73). */
export const UPLOAD_HTTP_PATH = '/api/session/uploadFileBinary'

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
  pluginBridge?: RelayPluginBridge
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

/**
 * The DSH version reported in the handshake: the profile context's
 * `runtimeVersion` (web profiles), then `DSH_CLIENT_VERSION` / `DSH_APP_VERSION`,
 * else the version of the `@deepseek-ai/dsh` package resolved from here
 * (compositions without that package installed — tests, Electron — report
 * `'unknown'`). Never throws.
 */
export function resolveDshVersion(ctx?: { get?: (name: string) => unknown }): string {
  try {
    const profile = ctx?.get?.('profileContext') as { runtimeVersion?: unknown } | undefined
    if (profile !== undefined && typeof profile.runtimeVersion === 'string' && profile.runtimeVersion !== '') {
      return profile.runtimeVersion
    }
  } catch {
  }
  const fromEnv = process.env.DSH_CLIENT_VERSION ?? process.env.DSH_APP_VERSION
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

function secretsMatch(provided: string | undefined, secret: string): boolean {
  if (secret === '' || provided === undefined) return false
  const left = Buffer.from(provided, 'utf8')
  const right = Buffer.from(secret, 'utf8')
  if (left.length !== right.length) return false
  return timingSafeEqual(left, right)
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

  const state = new RelayRuntimeState(store)
  const acquireInvokeSlot = (device: string): (() => void) | null => state.acquireInvokeSlot(device)
  const ownsJob = createOwnsJob(state, gateway, options.getPeer)
  const workspaceExists = createWorkspaceExists(gateway, options.getPeer)
  const resolveAltWorkspaceFilesArgs = createResolveAltWorkspaceFilesArgs(options.resolveWorkspaceLocalRoot)
  const resolveArchivedSessionIds = createResolveArchivedSessionIds(
    gateway,
    options.getPeer,
    options.getArchivedSessionIds,
  )

  const controlOptions: ControlRoutesHandlerOptions = {
    prefix: RELAY_PREFIX,
    relayProtocol: RELAY_PROTOCOL,
    store,
    gateway,
    serverInfo,
    liveEventSubscriptions: state.liveEventSubscriptions,
    isAccessible,
    getPeer: options.getPeer,
    getAllowRemoteWorkspaceManage: options.getAllowRemoteWorkspaceManage,
    hasWorkspaceManageSupport: options.hasWorkspaceManageSupport,
    getApiFetch: options.getApiFetch,
    canonicalHome,
    readBody: readBodyOrRespond,
    sendJson: responseJson,
  }
  const invokeOptions: InvokeRouteHandlerOptions = {
    prefix: RELAY_PREFIX,
    store,
    gateway,
    isAccessible,
    deferredRewinds,
    maxInvokeBodyBytes,
    getPeer: options.getPeer,
    hasRewind: options.hasRewind,
    getAllowRemoteEnvironments: options.getAllowRemoteEnvironments,
    ownsJob,
    workspaceExists,
    resolveAltWorkspaceFilesArgs,
    acquireInvokeSlot,
    readBody: readBodyOrRespond,
    sendJson: responseJson,
    sendCompressedJson: responseCompressedJson,
  }
  const pluginOptions: PluginRoutesHandlerOptions = {
    prefix: RELAY_PREFIX,
    pluginBridge: options.pluginBridge,
    isAccessible,
    endDrainTimeoutMs,
    drainDeadlineMs,
    drainSlackBytes,
    sendJson: responseJson,
  }
  const uploadOptions: UploadRoutesHandlerOptions = {
    prefix: RELAY_PREFIX,
    uploadHttpPath: UPLOAD_HTTP_PATH,
    uploadCapBytes,
    drainDeadlineMs,
    drainSlackBytes,
    isAccessible,
    getApiFetch: options.getApiFetch,
    liveUplinkStreams: state.liveUplinkStreams,
    readBody: readBodyOrRespond,
    sendJson: responseJson,
  }
  const snapshotOptions: SnapshotRouteHandlerOptions = {
    prefix: RELAY_PREFIX,
    gateway,
    openStreamKills: state.openStreamKills,
    getServerClosedReason: () => state.getServerClosedReason(),
    isAccessible,
    getPeer: options.getPeer,
    readBody: readBodyOrRespond,
    sendJson: responseJson,
    sendCompressedJson: responseCompressedJson,
  }
  const streamOptions: StreamRouteHandlerOptions = {
    prefix: RELAY_PREFIX,
    store,
    gateway,
    serverName: () => serverInfo.serverName(),
    state,
    isAccessible,
    getPeer: options.getPeer,
    heartbeatMs,
    endDrainTimeoutMs,
    compressFrame,
    ownsJob,
    resolveAltWorkspaceFilesArgs,
    resolveArchivedSessionIds,
    readBody: readBodyOrRespond,
    sendJson: responseJson,
  }

  const subHandlers: readonly RelaySubHandler[] = [
    createControlRoutesHandler(controlOptions),
    createInvokeRouteHandler(invokeOptions),
    createPluginRoutesHandler(pluginOptions),
    createUploadRoutesHandler(uploadOptions),
    createSnapshotRouteHandler(snapshotOptions),
    createStreamRouteHandler(streamOptions),
  ]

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
    acquireInvokeSlot,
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
      state.deviceNames.set(gateDeviceId, deviceNameHeader)
    }

    let pathname = ''
    try {
      pathname = new URL(req.url ?? '/', 'http://dsh.internal').pathname
    } catch {
      responseJson(res, 404, { ok: false, error: { code: 'not-found' } })
      return
    }

    for (const routeHandler of subHandlers) {
      const handled = routeHandler(req, res, pathname)
      if (handled !== false) {
        await handled
        return
      }
    }

    if (await handleRelayWorkspace(req, res, pathname)) return

    responseJson(res, 404, { ok: false, error: { code: 'not-found' } })
  }

  handle.viewerCount = (sessionId: string): number => state.viewerCount(sessionId)
  handle.closeAll = (reason: string): void => {
    state.closeAll(reason)
  }
  return handle
}

export {
  SESSION_REFERENCE_URI,
  collectReferenceTexts,
  decodeSessionReferenceUri,
  encodeSessionReferenceUri,
  mapReferenceTexts,
} from './session-reference.js'
