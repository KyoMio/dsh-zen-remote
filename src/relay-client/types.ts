import { createHash } from 'node:crypto'
import type { RelayCompatVerdict } from '../fingerprint.js'
import type { ServerPluginEntry } from '../plugin-bridge.js'
import { isPlainObject as isRecord } from '../plain-object.js'

export const RELAY_PROTOCOL = 1

export const HANDSHAKE_PATH = '/_dsh/zen-remote/relay/v1/handshake'
export const INVOKE_PATH = '/_dsh/zen-remote/relay/v1/invoke'
export const STREAM_PATH = '/_dsh/zen-remote/relay/v1/stream'
export const SESSION_SNAPSHOT_PATH = '/_dsh/zen-remote/relay/v1/session-snapshot'
export const STREAM_UPLINK_PATH = '/_dsh/zen-remote/relay/v1/stream-uplink'
export const PING_PATH = '/_dsh/zen-remote/relay/ping'
export const UNSHARE_PATH = '/_dsh/zen-remote/relay/v1/unshare'
export const EVENT_RESULT_PATH = '/_dsh/zen-remote/relay/v1/event-result'
export const HTTP_PATH = '/_dsh/zen-remote/relay/v1/http'
export const UPLOAD_PATH = '/_dsh/zen-remote/relay/v1/upload'
export const PLUGIN_PATH = '/_dsh/zen-remote/relay/v1/plugin'
export const PLUGIN_TUNNEL_OPEN_PATH = '/_dsh/zen-remote/relay/v1/plugin-tunnel/open'
export const PLUGIN_TUNNEL_SEND_PATH = '/_dsh/zen-remote/relay/v1/plugin-tunnel/send'
export const PLUGIN_TUNNEL_CLOSE_PATH = '/_dsh/zen-remote/relay/v1/plugin-tunnel/close'
export const DEVICE_NAME_PATH = '/_dsh/zen-remote/relay/v1/device/name'

export const DEFAULT_IDLE_TIMEOUT_MS = 45_000
export const MAX_STREAM_LINE_BYTES = 64 * 1024 * 1024
export const MAX_GUNZIP_BYTES = 64 * 1024 * 1024
export const DEFAULT_REQUEST_TIMEOUT_MS = 15_000
export const INVOKE_TIMEOUT_PER_MIB_MS = 10_000
export const INVOKE_TIMEOUT_CAP_MS = 900_000
export const INFO_REFRESH_MS = 30_000
export const PEER_UPLOAD_RECOVERY_MARGIN_MS = 20_000
export const RETRY_STEPS_MS = [1_000, 2_000, 5_000, 10_000, 30_000] as const
export const RETRY_JITTER = 0.2
export const NETWORK_HINT_MIN_GAP_MS = 3_000

export interface RelayCredentials {
  url: string
  token: string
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

export type RelayState = 'unpaired' | 'connecting' | 'online' | 'offline' | 'revoked' | 'incompatible'

export interface RelayHandshake {
  relayProtocol: number
  serverId: string
  serverName: string
  dshVersion: string
  fingerprints: Record<string, string>
  deviceName?: string
  plugins?: Record<string, ServerPluginEntry>
  capabilities?: readonly string[]
}

export class RelayError extends Error {
  code: string
  status?: number
  reason?: string
  details?: Record<string, unknown>

  constructor(code: string, message?: string, httpStatus?: number, reason?: string, details?: Record<string, unknown>) {
    super(message === undefined ? code : message)
    this.name = 'RelayError'
    this.code = code
    if (httpStatus !== undefined) this.status = httpStatus
    if (reason !== undefined) this.reason = reason
    if (details !== undefined) this.details = details
  }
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

export interface RelayPluginRequest {
  plugin: string
  version: string
  digest: string
  path: string
  query: string
  method?: string
  body?: ReadableStream<Uint8Array> | null
  contentType?: string
  contentLength?: number
  accept?: string
  range?: string
  headerTimeoutMs?: number
}

export interface RelayUploadOptions {
  sessionId: string
  name?: string
  mediaType?: string
  body: ReadableStream<Uint8Array> | null
  bytes?: number
}

export interface RelayHttpResult {
  status: number
  contentType: string | undefined
  body: string
}

export interface RelayStreamOptions {
  uplink?: AsyncIterable<unknown>
  uplinkWindow?: { maxBytes: number; frameOverheadBytes: number }
  knownCursor?: number
  firstFrameTimeoutMs?: number
}

export interface SessionSnapshotRequest {
  address: unknown
  maxMessages?: number
  turnWindow?: unknown
  assistantStream?: boolean
  knownCursor?: number
}

export type FetchSessionSnapshotResult =
  | { ok: true; mode: 'full'; snapshot: unknown }
  | {
      ok: true
      mode: 'unchanged'
      cursor: number
      header?: unknown
      hasMore: boolean
      projections?: unknown
      assistantStream?: unknown
    }
  | {
      ok: true
      mode: 'delta'
      baseCursor: number
      cursor: number
      header?: unknown
      records: unknown[]
      hasMore: boolean
      projections?: unknown
      assistantStream?: unknown
    }
  | { ok: false; reason: 'unsupported' }

export interface RelayClient {
  readonly state: RelayState
  readonly handshakeInfo: RelayHandshake | undefined
  readonly lastHandshakeDigest: string | undefined
  readonly nextRetryAt: number | null
  readonly lastError: string | undefined
  readonly compat: RelayCompatVerdict | undefined
  readonly deviceNameSyncing: boolean
  subscribe(listener: (state: RelayState) => void): () => void
  queueDeviceName(name: string): void
  connect(): Promise<RelayHandshake>
  reconnect(): boolean
  probeHealth(): Promise<boolean>
  networkRestored(): boolean
  credentialsChanged(): void
  stop(): void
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
}

export function sizeBackedTimeoutMs(requestTimeoutMs: number, bytes: number | undefined): number {
  const mib = bytes === undefined ? Number.POSITIVE_INFINITY : Math.floor(bytes / (1024 * 1024))
  return Math.min(requestTimeoutMs + INVOKE_TIMEOUT_PER_MIB_MS * mib, Math.max(requestTimeoutMs, INVOKE_TIMEOUT_CAP_MS))
}

export function invokeTimeoutMs(requestTimeoutMs: number, bodyJson: string, recoveryMarginMs = 0): number {
  const base = sizeBackedTimeoutMs(requestTimeoutMs, Buffer.byteLength(bodyJson, 'utf8'))
  if (recoveryMarginMs <= 0) return base
  return Math.min(base + recoveryMarginMs, Math.max(requestTimeoutMs, INVOKE_TIMEOUT_CAP_MS))
}

export function uploadBudgetMs(requestTimeoutMs: number, bytes: number | undefined, recoveryMarginMs = 0): number {
  const base = sizeBackedTimeoutMs(requestTimeoutMs, bytes)
  if (bytes === undefined || recoveryMarginMs <= 0) return base
  return Math.min(base + recoveryMarginMs, Math.max(requestTimeoutMs, INVOKE_TIMEOUT_CAP_MS))
}

export function relayCredentialsDigest(serverUrl: string, token: string): string {
  return createHash('sha256').update(`${serverUrl}\n${token}`).digest('hex').slice(0, 16)
}

export function volatileUpdateTouchesServerName(paths: unknown): boolean {
  return Array.isArray(paths) && paths.some((entry) => Array.isArray(entry) && entry[0] === 'serverName')
}

export function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

export function infoString(value: unknown): string | undefined {
  return typeof value === 'string' && value !== '' ? value : undefined
}

export function sanitizeCode(code: string): string {
  return /^[a-z0-9/_-]{1,64}$/i.test(code) ? code : 'unexpected'
}

export function detailsOf(error: Record<string, unknown>): Record<string, unknown> | undefined {
  const raw = error.details
  if (!isRecord(raw)) return undefined
  const out: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(raw)) {
    if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean' || value === null) out[key] = value
  }
  return Object.keys(out).length > 0 ? out : undefined
}

export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`
  if (value !== null && typeof value === 'object') {
    const record = value as Record<string, unknown>
    return `{${Object.keys(record)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`)
      .join(',')}}`
  }
  return JSON.stringify(value)
}

export function abortedError(): RelayError {
  return new RelayError('aborted', 'the caller aborted the request')
}
