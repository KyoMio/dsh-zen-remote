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
  type RelaySubHandler,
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

export const UPLOAD_HTTP_PATH = '/api/session/uploadFileBinary'

export interface RelayHandlerOptions {
  secret: string
  store: ShareStore
  gateway: RelayGateway
  serverInfo: RelayServerInfo
  parentOf?: (id: string) => string | undefined
  deferredRewinds?: DeferredRewindTracker
  hasRewind?: () => boolean
  getAllowRemoteEnvironments?: () => boolean
  getAllowRemoteWorkspaceManage?: () => boolean
  getRemoteWorkspaceRoots?: () => readonly string[]
  hasWorkspaceManageSupport?: () => boolean
  fsLimiter?: RemoteFsLimiter
  checkSessionActivity?: (sessionId: string, signal: AbortSignal) => Promise<readonly unknown[]>
  resolveWorkspaceLocalRoot?: (
    sessionId: string,
    signal: AbortSignal,
  ) => Promise<string | undefined> | string | undefined
  getArchivedSessionIds?: (
    signal: AbortSignal,
  ) => Promise<ReadonlySet<string> | readonly string[] | undefined> | ReadonlySet<string> | readonly string[] | undefined
  getApiFetch?: () => ((request: Request) => Promise<Response>) | undefined
  getPeer?: () => unknown
  heartbeatMs?: number
  endDrainTimeoutMs?: number
  uploadCapBytes?: number
  maxInvokeBodyBytes?: number
  drainDeadlineMs?: number
  drainSlackBytes?: number
  compressFrame?: (input: Buffer) => Promise<Buffer>
  pluginBridge?: RelayPluginBridge
}

export interface RelayHandler {
  (req: IncomingMessage, res: ServerResponse): Promise<void>
  viewerCount(sessionId: string): number
  closeAll(reason: string): void
}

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

function secretsMatch(provided: string | undefined, secret: string): boolean {
  if (secret === '' || provided === undefined) return false
  const left = Buffer.from(provided, 'utf8')
  const right = Buffer.from(secret, 'utf8')
  if (left.length !== right.length) return false
  return timingSafeEqual(left, right)
}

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
