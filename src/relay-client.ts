/**
 * Relay client for the sub-client half (T23a): the `client`-role side of the
 * 2.0.0 relay protocol. A DSH process on another machine pairs with a relay
 * server's gateway (Bearer device token, T16) and reaches the server's
 * shared sessions through `POST relay/v1/handshake|invoke|stream` — this
 * module orchestrates the connection state machine, backoff retry ladder,
 * credential lifecycle, and subdomain wiring (`src/relay-client/*`).
 *
 * Every call re-reads the credentials through the injected getters, so a
 * re-pair in the settings page applies to the NEXT request without touching
 * this module (the same volatile-row discipline src/client-routes.ts keeps).
 * Missing credentials never touch the network: the client reports
 * `unpaired` and every entry point throws immediately.
 */

import { compareFingerprints } from './fingerprint.js'
import type { RelayCompatVerdict } from './fingerprint.js'
import { isPlainObject as isRecord } from './plain-object.js'
import type { ServerPluginEntry } from './plugin-bridge.js'
import { PreviewCache } from './preview-cache.js'
import { createRelayHealthProbe } from './relay-client/health-probe.js'
import { createRelayInfoSync } from './relay-client/info-sync.js'
import { createRelayPluginTunnel } from './relay-client/plugin-tunnel.js'
import { createRelayStreamClient } from './relay-client/stream-client.js'
import {
  DEFAULT_REQUEST_TIMEOUT_MS,
  PEER_UPLOAD_RECOVERY_MARGIN_MS,
  RelayError,
  createRelayTransport,
  infoString,
  relayCredentialsDigest,
  uploadBudgetMs,
} from './relay-client/transport.js'
import type {
  FetchSessionSnapshotResult,
  RelayCredentials,
  RelayHttpResult,
  RelayJsonResult,
  RelayState,
  RelayUploadOptions,
  SessionSnapshotRequest,
} from './relay-client/transport.js'

export {
  PEER_UPLOAD_RECOVERY_MARGIN_MS,
  RelayError,
  relayCredentialsDigest,
  uploadBudgetMs,
}
export type {
  FetchSessionSnapshotResult,
  RelayHttpResult,
  RelayJsonResult,
  RelayState,
  RelayUploadOptions,
  SessionSnapshotRequest,
}

const RELAY_PROTOCOL = 1

const HANDSHAKE_PATH = '/_dsh/zen-remote/relay/v1/handshake'
const FS_LIST_PATH = '/_dsh/zen-remote/relay/v1/fs/list'
const FS_MKDIR_PATH = '/_dsh/zen-remote/relay/v1/fs/mkdir'
const WORKSPACES_CREATE_PATH = '/_dsh/zen-remote/relay/v1/workspaces/create'
const WORKSPACES_CHECK_RESOURCES_PATH = '/_dsh/zen-remote/relay/v1/workspaces/check-resources'
const WORKSPACES_EDIT_PATH = '/_dsh/zen-remote/relay/v1/workspaces/edit'
const WORKSPACES_DELETE_PATH = '/_dsh/zen-remote/relay/v1/workspaces/delete'

/** How long a stream may stay line-silent before it is judged dead. */
const DEFAULT_IDLE_TIMEOUT_MS = 45_000

/** How often an ONLINE client re-runs the handshake to refresh names and bridge metadata. */
const INFO_REFRESH_MS = 30_000

/** The automatic reconnect ladder (T43): 1s -> 2s -> 5s -> 10s -> 30s with 0-20% jitter. */
const RETRY_STEPS_MS = [1_000, 2_000, 5_000, 10_000, 30_000] as const
const RETRY_JITTER = 0.2

function infoRefreshDelay(options: CreateRelayClientOptions): number {
  return options.infoRefreshMs ?? INFO_REFRESH_MS
}

export interface RelayClock {
  now(): number
  setTimeout(fn: () => void, ms: number): unknown
  clearTimeout(handle: unknown): void
  random(): number
}

export const defaultClock: RelayClock = {
  now: () => Date.now(),
  setTimeout: (fn, ms) => {
    const handle = setTimeout(fn, ms)
    if (typeof handle.unref === 'function') handle.unref()
    return handle
  },
  clearTimeout: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
  random: () => Math.random(),
}

/** The handshake reply, verbatim from `POST relay/v1/handshake`. */
export interface RelayHandshake {
  relayProtocol: number
  serverId: string
  serverName: string
  dshVersion: string
  fingerprints: Record<string, string>
  deviceName?: string
  plugins?: Record<string, ServerPluginEntry>
  capabilities?: readonly string[]
  hostPlatform?: string
  hostHome?: string
}

export interface RelayDirResourceInput {
  readonly kind: 'dir'
  readonly path: string
}

export interface CreateRelayClientOptions {
  getServerUrl: () => string | undefined
  getToken: () => string | undefined
  fetchImpl?: typeof fetch
  idleTimeoutMs?: number
  requestTimeoutMs?: number
  clock?: RelayClock
  infoRefreshMs?: number
  computeOwnFingerprints?: () => Promise<Record<string, string>> | Record<string, string>
  peerRecoveryMarginMs?: number
  uploadRecoveryMarginMs?: number
  firstFrameTimeoutMs?: number
}

export interface RelayClient {
  readonly state: RelayState
  readonly handshakeInfo: RelayHandshake | undefined
  readonly lastHandshakeDigest: string | undefined
  readonly nextRetryAt: number | null
  readonly lastError: string | undefined
  readonly compat: RelayCompatVerdict | undefined
  subscribe(listener: (state: RelayState) => void): () => void
  queueDeviceName(name: string): void
  readonly deviceNameSyncing: boolean
  connect(): Promise<RelayHandshake>
  reconnect(): boolean
  probeHealth(): Promise<boolean>
  networkRestored(): boolean
  credentialsChanged(): void
  stop(): void
  refreshInfoNow(): void
  invoke(namespace: string, method: string, args: unknown, signal?: AbortSignal): Promise<unknown>
  unshare(sessionId: string, signal?: AbortSignal): Promise<void>
  postEventResult(eventId: string, result: unknown, signal?: AbortSignal): Promise<unknown>
  openStream(namespace: string, method: string, args: unknown, signal?: AbortSignal, options?: RelayStreamOptions): AsyncIterable<unknown>
  fetchSessionSnapshot(request: SessionSnapshotRequest, signal?: AbortSignal): Promise<FetchSessionSnapshotResult>
  http(route: string, query: string, signal?: AbortSignal): Promise<RelayHttpResult>
  upload(options: RelayUploadOptions, signal?: AbortSignal): Promise<RelayHttpResult>
  pluginRequest(request: RelayPluginRequest, signal?: AbortSignal): Promise<Response>
  pluginTunnelOpen(
    request: RelayPluginRequest & {
      wsHeaders: { 'sec-websocket-key': string; 'sec-websocket-version': string; 'sec-websocket-protocol'?: string; 'sec-websocket-extensions'?: string }
      head?: string
    },
    signal?: AbortSignal,
  ): Promise<{ tunnel: string; frames: AsyncIterable<Uint8Array> }>
  pluginTunnelSend(tunnel: string, seq: number, bytes: Uint8Array, signal?: AbortSignal): Promise<void>
  pluginTunnelClose(tunnel: string, signal?: AbortSignal): Promise<void>
  fsList(body: { path?: string; includeHidden?: boolean }, signal?: AbortSignal): Promise<RelayJsonResult>
  fsMkdir(body: { path: string; name: string }, signal?: AbortSignal): Promise<RelayJsonResult>
  workspaceCreate(body: { path: string; title?: string }, signal?: AbortSignal): Promise<RelayJsonResult>
  workspaceCheckResources(body: { workspaceId: string; resources: readonly RelayDirResourceInput[] }, signal?: AbortSignal): Promise<RelayJsonResult>
  workspaceEdit(body: { workspaceId: string; title?: string; resources?: readonly RelayDirResourceInput[] }, signal?: AbortSignal): Promise<RelayJsonResult>
  workspaceDelete(body: { workspaceId: string }, signal?: AbortSignal): Promise<RelayJsonResult>
}

export interface RelayPluginRequest {
  plugin: string
  version: string
  digest: string
  adapterCompat?: boolean
  routeTableDigest?: string
  surfaceDigest?: string
  backendDigest?: string
  path: string
  query: string
  method?: string
  body?: ReadableStream<Uint8Array> | null
  contentType?: string
  contentLength?: number
  accept?: string
  range?: string
  headerTimeoutMs?: number
  requestHeaders?: Record<string, string>
}

export interface RelayStreamOptions {
  uplink?: AsyncIterable<unknown>
  uplinkWindow?: { maxBytes: number; frameOverheadBytes: number }
  knownCursor?: number
  firstFrameTimeoutMs?: number
}

/**
 * Whether the loader's `loader/volatile-update` announcement names the
 * device's own `serverName` field.
 */
export function volatileUpdateTouchesServerName(paths: unknown): boolean {
  return Array.isArray(paths) && paths.some((entry) => Array.isArray(entry) && entry[0] === 'serverName')
}

/**
 * Build one relay client. Owns the core connection state machine, retry
 * scheduler, credential digest tracking, and delegates transport, streaming,
 * plugin tunneling, info sync, and health probing to focused submodules.
 */
export function createRelayClient(options: CreateRelayClientOptions): RelayClient {
  const idleTimeoutMs = options.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS
  const requestTimeoutMs = options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS
  const peerRecoveryMarginMs = Math.max(
    0,
    Number.isFinite(options.peerRecoveryMarginMs) ? options.peerRecoveryMarginMs! : 0,
    Number.isFinite(options.uploadRecoveryMarginMs) ? options.uploadRecoveryMarginMs! : 0,
  )
  const defaultFirstFrameTimeoutMs =
    options.firstFrameTimeoutMs ?? Math.max(requestTimeoutMs, 30_000) + peerRecoveryMarginMs
  const fetchImpl: typeof fetch = options.fetchImpl ?? ((url, init) => fetch(url, init))
  const clock: RelayClock = options.clock ?? defaultClock

  let state: RelayState = 'unpaired'
  let handshakeInfo: RelayHandshake | undefined
  let compat: RelayCompatVerdict | undefined
  let lastHandshakeDigest: string | undefined
  let connectInFlight: Promise<RelayHandshake> | undefined
  let snapshotUnsupported = false
  const previewCache = new PreviewCache()
  let retryTimer: unknown | undefined
  let retryAttempt = 0
  let nextRetryAt: number | null = null
  let lastError: string | undefined
  let stopped = false
  let connectionGeneration = 0
  const initialCredentials = currentCredentials()
  let credentialsDigest =
    initialCredentials === undefined ? undefined : relayCredentialsDigest(initialCredentials.url, initialCredentials.token)
  const listeners = new Set<(state: RelayState) => void>()

  function notify(): void {
    for (const listener of [...listeners]) {
      try {
        listener(state)
      } catch {
        // One broken listener never blocks the rest.
      }
    }
  }

  function sanitizeCode(code: string): string {
    return /^[a-z0-9/_-]{1,64}$/i.test(code) ? code : 'unexpected'
  }

  function noteFailure(code: string): void {
    lastError = sanitizeCode(code)
  }

  function cancelRetry(): void {
    if (retryTimer !== undefined) {
      clock.clearTimeout(retryTimer)
      retryTimer = undefined
    }
    retryAttempt = 0
    nextRetryAt = null
  }

  function resetRetry(): void {
    cancelRetry()
    lastError = undefined
  }

  function scheduleRetry(): void {
    if (stopped || retryTimer !== undefined) return
    const base = RETRY_STEPS_MS[Math.min(retryAttempt, RETRY_STEPS_MS.length - 1)]
    const delay = Math.round(base * (1 + clock.random() * RETRY_JITTER))
    retryAttempt += 1
    nextRetryAt = clock.now() + delay
    retryTimer = clock.setTimeout(fireRetry, delay)
  }

  function fireRetry(): void {
    retryTimer = undefined
    nextRetryAt = null
    if (stopped || state !== 'offline') return
    void connect().catch(() => {})
  }

  function currentCredentials(): RelayCredentials | undefined {
    const url = options.getServerUrl()
    const token = options.getToken()
    if (url === undefined || url.trim() === '' || token === undefined || token === '') return undefined
    return { url: url.trim().replace(/\/+$/u, ''), token }
  }

  function requireCredentials(): RelayCredentials {
    const creds = currentCredentials()
    if (creds === undefined) {
      setState('unpaired')
      throw new RelayError('unpaired', 'no server address or pairing token is configured')
    }
    const nextDigest = relayCredentialsDigest(creds.url, creds.token)
    if (credentialsDigest !== undefined && credentialsDigest !== nextDigest) {
      previewCache.clear()
    }
    credentialsDigest = nextDigest
    return creds
  }

  function setState(next: RelayState): void {
    if (state === next) return
    const wasOnline = state === 'online'
    state = next
    if (next === 'online' || wasOnline) {
      connectionGeneration += 1
    }
    if (next === 'offline') scheduleRetry()
    else if (next === 'online') {
      resetRetry()
      infoSync.onOnline()
    } else if (next === 'unpaired' || next === 'revoked' || next === 'incompatible') {
      cancelRetry()
    }
    if (next === 'unpaired' || next === 'revoked') {
      compat = undefined
      previewCache.clear()
    }
    notify()
  }

  function subscribe(listener: (state: RelayState) => void): () => void {
    listeners.add(listener)
    return () => {
      listeners.delete(listener)
    }
  }

  const transport = createRelayTransport({
    fetchImpl,
    requestTimeoutMs,
    peerRecoveryMarginMs,
    previewCache,
    currentCredentials,
    requireCredentials,
    getState: () => state,
    isStopped: () => stopped,
    getCredentialsDigest: () => credentialsDigest,
    getConnectionGeneration: () => connectionGeneration,
    setState,
    noteFailure,
    clearLastError: () => {
      lastError = undefined
    },
    isSnapshotUnsupported: () => snapshotUnsupported,
    setSnapshotUnsupported: (value) => {
      snapshotUnsupported = value
    },
  })

  const infoSync = createRelayInfoSync({
    clock,
    infoRefreshMs: infoRefreshDelay(options),
    relayProtocol: RELAY_PROTOCOL,
    transport,
    currentCredentials,
    getCredentialsDigest: () => credentialsDigest,
    getState: () => state,
    isStopped: () => stopped,
    isConnectInFlight: () => connectInFlight !== undefined,
    getHandshakeInfo: () => handshakeInfo,
    setHandshakeInfo: (next) => {
      handshakeInfo = next
    },
    notify,
  })

  const healthProbe = createRelayHealthProbe({
    clock,
    transport,
    requireCredentials,
    getState: () => state,
    isStopped: () => stopped,
    cancelRetry,
    triggerConnect: () => {
      void connect().catch(() => {})
    },
  })

  const pluginTunnel = createRelayPluginTunnel({
    transport,
    requireCredentials,
  })

  const streamClient = createRelayStreamClient({
    transport,
    idleTimeoutMs,
    defaultFirstFrameTimeoutMs,
    requireCredentials,
    setState,
    noteFailure,
    applyInfoDelta: infoSync.applyInfoDelta,
  })

  function connect(): Promise<RelayHandshake> {
    if (connectInFlight !== undefined) return connectInFlight
    const attempt = (async (): Promise<RelayHandshake> => {
      const creds = requireCredentials()
      const previous = state
      const handshakePushSeq = infoSync.beginHandshake()
      setState('connecting')
      let payload: Record<string, unknown>
      try {
        payload = await transport.exchange(HANDSHAKE_PATH, '{}', undefined, false, creds, {
          timeoutMs: requestTimeoutMs + peerRecoveryMarginMs,
        })
      } catch (error) {
        if (state === 'connecting') setState(previous === 'unpaired' ? 'offline' : previous)
        if (error instanceof RelayError) lastError = sanitizeCode(error.code)
        throw error
      }
      if (payload.relayProtocol !== RELAY_PROTOCOL) {
        setState('incompatible')
        lastError = 'incompatible'
        throw new RelayError(
          'incompatible',
          `the server speaks relay protocol ${String(payload.relayProtocol)}, this client speaks ${RELAY_PROTOCOL}`,
        )
      }
      handshakeInfo = {
        relayProtocol: RELAY_PROTOCOL,
        serverId: typeof payload.serverId === 'string' ? payload.serverId : '',
        serverName: typeof payload.serverName === 'string' ? payload.serverName : '',
        dshVersion: typeof payload.dshVersion === 'string' ? payload.dshVersion : '',
        fingerprints: isRecord(payload.fingerprints) ? (payload.fingerprints as Record<string, string>) : {},
        ...(infoString(payload.deviceName) !== undefined ? { deviceName: infoString(payload.deviceName) } : {}),
        ...(isRecord(payload.plugins) ? { plugins: payload.plugins as Record<string, ServerPluginEntry> } : {}),
        ...(Array.isArray(payload.capabilities)
          ? { capabilities: payload.capabilities.filter((item): item is string => typeof item === 'string') }
          : {}),
        ...(infoString(payload.hostPlatform) !== undefined ? { hostPlatform: infoString(payload.hostPlatform) } : {}),
        ...(infoString(payload.hostHome) !== undefined ? { hostHome: infoString(payload.hostHome) } : {}),
      }
      if (options.computeOwnFingerprints !== undefined) {
        let own: Record<string, string> = {}
        try {
          own = (await options.computeOwnFingerprints()) ?? {}
        } catch {
        }
        compat = compareFingerprints(handshakeInfo.fingerprints, own)
      }
      lastHandshakeDigest = relayCredentialsDigest(creds.url, creds.token)
      snapshotUnsupported = false
      infoSync.confirmHandshake(handshakePushSeq)
      setState('online')
      return handshakeInfo
    })()
    connectInFlight = attempt
    const clear = (): void => {
      if (connectInFlight !== attempt) return
      connectInFlight = undefined
      if (state === 'offline') scheduleRetry()
    }
    attempt.then(clear, clear)
    return attempt
  }

  function reconnect(): boolean {
    if (stopped || state !== 'offline') return false
    cancelRetry()
    void connect().catch(() => {})
    return true
  }

  function credentialsChanged(): void {
    const creds = currentCredentials()
    const digest = creds === undefined ? undefined : relayCredentialsDigest(creds.url, creds.token)
    if (digest === credentialsDigest) return
    credentialsDigest = digest
    healthProbe.invalidate()
    snapshotUnsupported = false
    previewCache.clear()
    compat = undefined
    cancelRetry()
    if (stopped) return
    if (creds === undefined) {
      setState('unpaired')
      return
    }
    const inFlight = connectInFlight
    if (inFlight === undefined) {
      void connect().catch(() => {})
      return
    }
    void inFlight.catch(() => {}).then(() => {
      if (stopped) return
      const latest = currentCredentials()
      if (latest === undefined || relayCredentialsDigest(latest.url, latest.token) !== digest) return
      void connect().catch(() => {})
    })
  }

  function stop(): void {
    stopped = true
    healthProbe.invalidate()
    previewCache.clear()
    cancelRetry()
    infoSync.stop()
  }

  return {
    get state(): RelayState {
      return state
    },
    get handshakeInfo(): RelayHandshake | undefined {
      return handshakeInfo
    },
    get lastHandshakeDigest(): string | undefined {
      return lastHandshakeDigest
    },
    get nextRetryAt(): number | null {
      return nextRetryAt
    },
    get lastError(): string | undefined {
      return lastError
    },
    get compat(): RelayCompatVerdict | undefined {
      return compat
    },
    get deviceNameSyncing(): boolean {
      return infoSync.deviceNameSyncing
    },
    subscribe,
    queueDeviceName: infoSync.queueDeviceName,
    connect,
    reconnect,
    probeHealth: healthProbe.probeHealth,
    networkRestored: healthProbe.networkRestored,
    credentialsChanged,
    stop,
    refreshInfoNow: infoSync.refreshInfoNow,
    invoke: transport.invoke,
    fetchSessionSnapshot: transport.fetchSessionSnapshot,
    unshare: transport.unshare,
    postEventResult: transport.postEventResult,
    openStream: streamClient.openStream,
    http: transport.http,
    upload: transport.upload,
    pluginRequest: pluginTunnel.pluginRequest,
    pluginTunnelOpen: pluginTunnel.pluginTunnelOpen,
    pluginTunnelSend: pluginTunnel.pluginTunnelSend,
    pluginTunnelClose: pluginTunnel.pluginTunnelClose,
    fsList: (body, signal) => transport.postRelayJson(FS_LIST_PATH, body, signal),
    fsMkdir: (body, signal) => transport.postRelayJson(FS_MKDIR_PATH, body, signal),
    workspaceCreate: (body, signal) => transport.postRelayJson(WORKSPACES_CREATE_PATH, body, signal),
    workspaceCheckResources: (body, signal) => transport.postRelayJson(WORKSPACES_CHECK_RESOURCES_PATH, body, signal),
    workspaceEdit: (body, signal) => transport.postRelayJson(WORKSPACES_EDIT_PATH, body, signal),
    workspaceDelete: (body, signal) => transport.postRelayJson(WORKSPACES_DELETE_PATH, body, signal),
  }
}
