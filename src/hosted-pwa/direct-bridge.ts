import { randomBytes } from 'node:crypto'
import http from 'node:http'
import type net from 'node:net'
import { ChunkedByteQueue } from '../chunked-byte-queue.js'
import { isExcludedVirtualInterface, safeNetworkInterfaces } from '../network-interfaces.js'
export { isExcludedVirtualInterface } from '../network-interfaces.js'
import { encodeRfc6455Frame, readNextRfc6455Frame } from '../rfc6455-frame-parser.js'
import { createAttemptMetricGuard } from '../timer-primitives.js'
import {
  hasSharedTurnIceServer,
  normalizeIceServerList,
  normalizeStunServerList,
  parseIceUrl,
  type HostedIceServer,
} from './guidance.js'

export interface NdcDataChannel {
  getLabel(): string
  isOpen(): boolean
  onOpen(cb: () => void): void
  onClosed(cb: () => void): void
  onError(cb: (err: string) => void): void
  onMessage(cb: (msg: string | Buffer | ArrayBufferView | ArrayBuffer) => void): void
  sendMessage(msg: string): boolean
  sendMessageBinary?(msg: Buffer | Uint8Array): boolean
  bufferedAmount?: () => number
  setBufferedAmountLowThreshold?: (newSize: number) => void
  onBufferedAmountLow?: (cb: () => void) => void
  close(): void
}

export interface NdcPeerConnection {
  onLocalDescription(cb: (sdp: string, type: string) => void): void
  onLocalCandidate(cb: (candidate: string, mid: string) => void): void
  onGatheringStateChange(cb: (state: string) => void): void
  onStateChange(cb: (state: string) => void): void
  onIceStateChange?(cb: (state: string) => void): void
  onDataChannel(cb: (dc: NdcDataChannel) => void): void
  setRemoteDescription(sdp: string, type: string): void
  addRemoteCandidate(candidate: string, mid: string): void
  close(): void
}

export interface NdcIceServerObject {
  hostname: string
  port: number
  username?: string
  password?: string
  relayType?: 'TurnUdp' | 'TurnTcp' | 'TurnTls'
}

export interface NdcModule {
  PeerConnection: new (peerName: string, config: { iceServers: (string | NdcIceServerObject)[]; portRangeBegin?: number; portRangeEnd?: number }) => NdcPeerConnection
  cleanup?: () => void
}

export interface HostedDirectSignalRequest {
  deviceId: string
  offerSdp: string
  offerType?: string
  candidates?: Array<{ candidate: string; sdpMid?: string | null }>
  stunServers?: string[]
  sessionId?: string
  iceRestart?: boolean
  authCookie?: string
}

export interface HostedDirectSignalResponse {
  ok: boolean
  sessionId?: string
  answerSdp?: string
  answerType?: string
  candidates?: Array<{ candidate: string; mid: string }>
  desktopHostIps?: string[]
  reason?: string
}

export interface HostedDirectBridgeOptions {
  getTargetPort: () => number | null
  getStunServers?: () => string[]
  getIceServers?: () => HostedIceServer[]
  gatherTimeoutMs?: number
  ndcModule?: NdcModule
  gatherSettleMs?: number
  answerTimeoutMs?: number
  handshakeTimeoutMs?: number
  idleTimeoutMs?: number
  disconnectGraceMs?: number
  maxSessions?: number
  maxSessionsPerDevice?: number
  onLog?: (msg: string) => void
  loadNdc?: () => Promise<NdcModule | { default?: NdcModule } | null>
  onTelemetryError?: (ev: {
    subsystem: 'hosted_webrtc'
    errorCode:
      | 'webrtc_failed'
      | 'webrtc_signal_failed'
      | 'webrtc_ice_timeout'
      | 'webrtc_ice_failed'
      | 'webrtc_dc_error'
      | 'webrtc_dc_disconnected'
  }) => void
  onTelemetryMetric?: (ev: {
    metricKey: 'hosted_webrtc'
    dimension: 'connected' | 'failed'
  }) => void
}

/**
 * Closed set of `handleSignal` failure reasons. The client response, the
 * `signalFailures` diagnostic map, and the telemetry code all come from this
 * one vocabulary, so an arbitrary `err.message` never reaches either surface.
 */
export const HOSTED_DIRECT_SIGNAL_FAILURE_REASONS = [
  'bridge-closed',
  'revoked',
  'device-revoked',
  'datachannel-unavailable',
  'missing-offer',
  'invalid-offer',
  'pc-init-failed',
  'session-closed',
  'answer-timeout',
  'other',
] as const

export type HostedDirectSignalFailureReason = (typeof HOSTED_DIRECT_SIGNAL_FAILURE_REASONS)[number]

/** Expected in a healthy deployment: counted locally, never reported. */
const NON_ERROR_SIGNAL_REASONS: ReadonlySet<HostedDirectSignalFailureReason> = new Set([
  'datachannel-unavailable',
])

const signalFailureErrorCode = (
  reason: HostedDirectSignalFailureReason,
): 'webrtc_signal_failed' | 'webrtc_ice_timeout' =>
  reason === 'answer-timeout' ? 'webrtc_ice_timeout' : 'webrtc_signal_failed'

export interface HostedDirectCandidateCounts {
  host: number
  srflx: number
  relay: number
  prflx: number
  other: number
}

export interface HostedDirectBridgeStats {
  available: boolean
  activeSessions: number
  directRequests: number
  blockedRequests: number
  wsOpened: number
  signalAttempts: number
  signalSucceeded: number
  signalFailures: Record<string, number>
  gatherTimeouts: number
  handshakeTimeouts: number
  disconnectGraceTimeouts: number
  lastGatherTurnConfigured: boolean
  lastGatherHasRelay: boolean
  unsupportedTurnServersDropped: number
  candidatesByType: HostedDirectCandidateCounts
  iceFailed: number
  pcFailed: number
  pcClosed: number
  dcErrors: number
  dcClosed: number
  callbackErrors: number
  remoteCandidateErrors: number
}

const DEFAULT_HANDSHAKE_TIMEOUT_MS = 15_000
const DEFAULT_IDLE_TIMEOUT_MS = 120_000
const DEFAULT_DISCONNECT_GRACE_MS = 5_000
const DEFAULT_MAX_SESSIONS = 16
const DEFAULT_MAX_SESSIONS_PER_DEVICE = 2

export type IceCandidateType = 'host' | 'srflx' | 'prflx' | 'relay'

export const DEFAULT_ICE_GATHER_SETTLE_MS = 400
export const DEFAULT_ICE_GATHER_MAX_MS = 2200
export const DEFAULT_ICE_ANSWER_TIMEOUT_MS = 3500

const ICE_CANDIDATE_TYPE_RE = /\btyp\s+(host|srflx|prflx|relay)\b/i
const ICE_MDNS_HOST_RE = /\.local\b/i
const KNOWN_ICE_STATES: ReadonlySet<string> = new Set([
  'new',
  'checking',
  'connected',
  'completed',
  'failed',
  'disconnected',
  'closed',
])

export function classifyIceCandidateType(candidate: string): IceCandidateType | null {
  if (typeof candidate !== 'string' || candidate.length === 0) return null
  const match = ICE_CANDIDATE_TYPE_RE.exec(candidate)
  if (match && match[1]) {
    return match[1].toLowerCase() as IceCandidateType
  }
  if (ICE_MDNS_HOST_RE.test(candidate)) return 'host'
  return null
}

export function isRemoteIceCandidateType(type: IceCandidateType | null): boolean {
  return type === 'srflx' || type === 'relay' || type === 'prflx'
}

export function hasTurnIceServer(servers: ReadonlyArray<string | NdcIceServerObject>): boolean {
  return hasSharedTurnIceServer(servers, { udpOnly: true })
}

export interface NdcIceServerDiagnostics {
  unsupportedTurnDropped: number
}

/**
 * Convert WebRTC-shaped iceServers into node-datachannel's native object
 * shape: STUN becomes `{ hostname, port }` (with IPv6 brackets stripped by
 * `parseIceUrl`), unsupported `stuns:` entries are skipped, and only UDP TURN
 * (`TurnUdp`) is emitted because node-datachannel's libjuice backend silently
 * drops TCP and TLS TURN transports.
 */
export function toNdcIceServers(
  servers: HostedIceServer[],
  diagnostics?: NdcIceServerDiagnostics,
): NdcIceServerObject[] {
  const out: NdcIceServerObject[] = []
  for (const server of servers) {
    const urls = Array.isArray(server.urls) ? server.urls : [server.urls]
    for (const raw of urls) {
      const parsed = parseIceUrl(raw)
      if (parsed === null) continue
      if (parsed.scheme === 'stuns') continue
      if (parsed.scheme === 'stun') {
        out.push({
          hostname: parsed.host,
          port: parsed.port,
        })
        continue
      }
      if (parsed.scheme === 'turns' || parsed.transport === 'tcp') {
        if (diagnostics) diagnostics.unsupportedTurnDropped += 1
        continue
      }
      out.push({
        hostname: parsed.host,
        port: parsed.port,
        username: server.username ?? '',
        password: server.credential ?? '',
        relayType: 'TurnUdp',
      })
    }
  }
  return out
}

const MAX_LEGACY_CLIENT_STUN_SERVERS = 8

function toNdcStunServers(raw: readonly unknown[], maxServers?: number): NdcIceServerObject[] {
  const out: NdcIceServerObject[] = []
  const seen = new Set<string>()
  for (const item of raw) {
    if (maxServers !== undefined && out.length >= maxServers) break
    const parsed = parseIceUrl(item)
    if (parsed === null || parsed.scheme !== 'stun') continue
    const key = `${parsed.host.toLowerCase()}:${parsed.port}`
    if (seen.has(key)) continue
    seen.add(key)
    out.push({
      hostname: parsed.host,
      port: parsed.port,
    })
  }
  return out
}

function sanitizeLegacyClientStunServers(raw: unknown): NdcIceServerObject[] {
  if (!Array.isArray(raw)) return []
  return toNdcStunServers(raw, MAX_LEGACY_CLIENT_STUN_SERVERS)
}

/**
 * Desktop ICE/STUN configuration is authoritative. Client-supplied ICE is
 * never read; legacy client stunServers only apply when desktop has neither
 * ICE nor STUN configured, and are restricted to STUN-only URLs.
 */
export function resolveHostedIceServers(
  desktopIceRaw: unknown,
  desktopStunRaw: unknown,
  clientStunRaw?: unknown,
  diagnostics?: NdcIceServerDiagnostics,
): NdcIceServerObject[] {
  const desktopIce = normalizeIceServerList(desktopIceRaw)
  if (desktopIce.length > 0) return toNdcIceServers(desktopIce, diagnostics)
  if (Array.isArray(desktopStunRaw) && desktopStunRaw.length > 0) {
    return toNdcStunServers(normalizeStunServerList(desktopStunRaw))
  }
  return sanitizeLegacyClientStunServers(clientStunRaw)
}

export const MAX_CHUNK_BYTES = 16 * 1024
export const MAX_DC_MESSAGE_BYTES = 128 * 1024
export const COMPLETE_DRAIN_CAP_MS = 150
export const COMPLETE_DRAIN_DEBOUNCE_MS = 40
const MAX_WS_INBOUND_BYTES = 32 * 1024 * 1024
export const MAX_WS_INBOUND_CHUNKS = 4096
const MAX_WS_OUTBOUND_BYTES = 64 * 1024 * 1024

export const BINARY_PROTOCOL_VERSION = 2
export const BIN_MAGIC_0 = 0x5a // 'Z'
export const BIN_MAGIC_1 = 0x52 // 'R'
export const BIN_FRAME_REQ_CHUNK = 0x01
export const BIN_FRAME_RES_CHUNK = 0x02
export const BIN_FRAME_WS_FRAME = 0x03
export const BIN_FRAME_WS_FRAME_CHUNK = 0x04
export const BIN_FLAG_WS_BINARY = 0x01

export type BinaryDataFrame =
  | { type: typeof BIN_FRAME_REQ_CHUNK; id: string; payload: Buffer }
  | { type: typeof BIN_FRAME_RES_CHUNK; id: string; payload: Buffer }
  | { type: typeof BIN_FRAME_WS_FRAME; id: string; binary: boolean; payload: Buffer }
  | { type: typeof BIN_FRAME_WS_FRAME_CHUNK; id: string; binary: boolean; seq: number; total: number; payload: Buffer }

export function encodeBinaryDataFrame(
  type: typeof BIN_FRAME_REQ_CHUNK | typeof BIN_FRAME_RES_CHUNK | typeof BIN_FRAME_WS_FRAME | typeof BIN_FRAME_WS_FRAME_CHUNK,
  flags: number,
  id: string,
  payload: Uint8Array,
  seq = 0,
  total = 0,
): Buffer | null {
  const idBytes = Buffer.from(id, 'utf8')
  if (idBytes.length === 0 || idBytes.length > 255) return null
  const isChunk = type === BIN_FRAME_WS_FRAME_CHUNK
  const headerLen = 5 + idBytes.length + (isChunk ? 8 : 0)
  const out = Buffer.allocUnsafe(headerLen + payload.byteLength)
  out[0] = BIN_MAGIC_0
  out[1] = BIN_MAGIC_1
  out[2] = type
  out[3] = flags & 0xff
  out[4] = idBytes.length
  idBytes.copy(out, 5)
  let off = 5 + idBytes.length
  if (isChunk) {
    out.writeUInt32BE(seq >>> 0, off)
    out.writeUInt32BE(total >>> 0, off + 4)
    off += 8
  }
  if (payload.byteLength > 0) {
    if (Buffer.isBuffer(payload)) payload.copy(out, off)
    else out.set(payload, off)
  }
  return out
}

export function decodeBinaryDataFrame(buf: Buffer): BinaryDataFrame | null {
  if (buf.length < 6 || buf[0] !== BIN_MAGIC_0 || buf[1] !== BIN_MAGIC_1) return null
  const type = buf[2]!
  const flags = buf[3]!
  const idLen = buf[4]!
  if (idLen === 0 || 5 + idLen > buf.length) return null
  const id = buf.toString('utf8', 5, 5 + idLen)
  const off = 5 + idLen
  if (type === BIN_FRAME_REQ_CHUNK) {
    return { type, id, payload: buf.subarray(off) }
  }
  if (type === BIN_FRAME_RES_CHUNK) {
    return { type, id, payload: buf.subarray(off) }
  }
  if (type === BIN_FRAME_WS_FRAME) {
    return { type, id, binary: (flags & BIN_FLAG_WS_BINARY) !== 0, payload: buf.subarray(off) }
  }
  if (type === BIN_FRAME_WS_FRAME_CHUNK) {
    if (off + 8 > buf.length) return null
    const seq = buf.readUInt32BE(off)
    const total = buf.readUInt32BE(off + 4)
    return { type, id, binary: (flags & BIN_FLAG_WS_BINARY) !== 0, seq, total, payload: buf.subarray(off + 8) }
  }
  return null
}

const DIRECT_PATH_FORBIDDEN_CHAR_RE = /[\u0000-\u001f\u007f\s\\]/
const DIRECT_PATH_DECODED_CTL_RE = /[\u0000-\u001f\u007f]/
const HOSTED_ALLOWED_ADMIN_PATH = '/_dsh/zen-remote/admin/shares'
const HTTP_METHOD_TOKEN_RE = /^[A-Z]{2,16}$/
const HTTP_HEADER_NAME_RE = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/
const HTTP_HEADER_VALUE_BAD_RE = /[\r\n\u0000]/

export function sanitizeDirectPath(rawUrl: unknown): string | null {
  if (typeof rawUrl !== 'string' || rawUrl.length === 0) return null
  if (!rawUrl.startsWith('/') || rawUrl.startsWith('//')) return null
  if (DIRECT_PATH_FORBIDDEN_CHAR_RE.test(rawUrl)) return null
  return rawUrl
}

export function isHostedForbiddenPath(rawUrl: string, options?: { isUpgrade?: boolean }): boolean {
  const full = typeof rawUrl === 'string' && rawUrl.length > 0 ? rawUrl : '/'
  if (sanitizeDirectPath(full) === null) return true
  const raw = full.split('?')[0] ?? '/'
  let norm: string
  let decoded: string
  let decodedNorm: string
  try {
    norm = new URL(raw, 'http://x').pathname
    decoded = decodeURIComponent(raw)
    if (DIRECT_PATH_DECODED_CTL_RE.test(decoded)) return true
    decodedNorm = new URL(decoded.replace(/[\\/]+/g, '/'), 'http://x').pathname
  } catch {
    return true
  }
  const collapsedNorm = norm.replace(/\/+/g, '/')
  if (
    options?.isUpgrade !== true &&
    raw === HOSTED_ALLOWED_ADMIN_PATH &&
    norm === HOSTED_ALLOWED_ADMIN_PATH &&
    collapsedNorm === HOSTED_ALLOWED_ADMIN_PATH &&
    decoded === HOSTED_ALLOWED_ADMIN_PATH &&
    decodedNorm === HOSTED_ALLOWED_ADMIN_PATH
  ) {
    return false
  }
  const check = (p: string): boolean => {
    if (
      p === '/lan-gate/status' ||
      p === '/lan-gate/action' ||
      p === '/lan-gate/admin' ||
      p === '/lan-gate/pair' ||
      p === '/lan-gate/pair/claim-desktop' ||
      p === '/lan-gate/hosted/preapproved-ticket' ||
      p === '/lan-gate/hosted/reload-cert' ||
      p === '/pwa/push/send'
    ) {
      return true
    }
    if (p === '/_dsh/zen-remote/admin' || p.startsWith('/_dsh/zen-remote/admin/')) return true
    if (p === '/_dsh/zen-remote/wizard' || p.startsWith('/_dsh/zen-remote/wizard/')) return true
    if (p === '/_dsh/zen-remote/hosted' || p.startsWith('/_dsh/zen-remote/hosted/')) return true
    return false
  }
  for (const candidate of [raw, norm, collapsedNorm, decoded, decodedNorm]) {
    if (check(candidate) || check(candidate.toLowerCase())) return true
  }
  return false
}

export function listDesktopDirectHostIps(): string[] {
  const out: string[] = []
  try {
    const ifaces = safeNetworkInterfaces()
    if (ifaces === null) return []
    for (const [name, entries] of Object.entries(ifaces)) {
      if (!Array.isArray(entries)) continue
      if (isExcludedVirtualInterface(name)) continue
      for (const entry of entries) {
        if (!entry || entry.internal) continue
        if (entry.family === 'IPv4') {
          if (
            /^192\.168\./.test(entry.address) ||
            /^10\./.test(entry.address) ||
            /^172\.(?:1[6-9]|2\d|3[01])\./.test(entry.address) ||
            /^100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(entry.address)
          ) {
            out.push(entry.address)
          }
        } else if (entry.family === 'IPv6') {
          const lower = entry.address.toLowerCase().split('%')[0] ?? ''
          if (!lower.startsWith('fe80:') && !lower.startsWith('::1')) {
            out.push(lower)
          }
        }
      }
    }
  } catch { /* ignore */ }
  return [...new Set(out)]
}

interface WsInboundAssembly {
  total: number
  binary: boolean
  chunks: Buffer[]
  bytes: number
}

interface ActiveUpstreamHttp {
  proxyReq: http.ClientRequest
  proxyRes: http.IncomingMessage | null
  cancelled: boolean
  headersSent: boolean
  ended: boolean
}

interface OutboundQueueItem {
  frame: string | Uint8Array
  httpId?: string
  cancelled?: boolean
}

interface DirectSession {
  sessionId: string
  deviceId: string
  authCookie?: string
  pc: NdcPeerConnection
  dc: NdcDataChannel | null
  wsSockets: Map<string, net.Socket>
  wsPendingReqs: Map<string, http.ClientRequest>
  wsInChunks: Map<string, WsInboundAssembly>
  reqInStreams: Map<string, http.ClientRequest>
  activeHttp: Map<string, ActiveUpstreamHttp>
  upstreamReqs: Set<http.ClientRequest>
  upstreamResponses: Set<http.IncomingMessage>
  pauseTargets: Set<{ pause(): void; resume(): void }>
  outQueue: Array<OutboundQueueItem | null>
  outQueueHead: number
  outQueueCount: number
  binaryEnabled: boolean
  helloSent: boolean
  drainTimer: ReturnType<typeof setTimeout> | null
  handshakeTimer: ReturnType<typeof setTimeout> | null
  idleTimer: ReturnType<typeof setTimeout> | null
  disconnectGraceTimer: ReturnType<typeof setTimeout> | null
  pumping: boolean
  closed: boolean
  pcDisconnected: boolean
  gatherTimedOut: boolean
  everOpened: boolean
  metricGuard: ReturnType<typeof createAttemptMetricGuard<'connected' | 'failed'>>
  /** One terminal PC/DC telemetry event per session; late callbacks stay silent. */
  telemetryEmitted: boolean
  /** A datachannel closed cleanly (screen lock, tab close, idle) before signaling finished. */
  closedCleanly: boolean
  cancelGather?: () => void
}

export class HostedDirectBridge {
  #ndcPromise: Promise<NdcModule | null> | null = null
  readonly #sessions = new Map<string, DirectSession>()
  readonly #deviceRevokeEpochs = new Map<string, number>()
  #revokeEpoch = 0
  #closed = false
  #available = false
  #directRequests = 0
  #blockedRequests = 0
  #wsOpened = 0
  #signalAttempts = 0
  #signalSucceeded = 0
  readonly #signalFailures = new Map<string, number>()
  #gatherTimeouts = 0
  #handshakeTimeouts = 0
  #disconnectGraceTimeouts = 0
  #lastGatherTurnConfigured = false
  #lastGatherHasRelay = false
  #unsupportedTurnServersDropped = 0
  readonly #candidatesByType: HostedDirectCandidateCounts = {
    host: 0,
    srflx: 0,
    relay: 0,
    prflx: 0,
    other: 0,
  }
  #iceFailed = 0
  #pcFailed = 0
  #pcClosed = 0
  #dcErrors = 0
  #dcClosed = 0
  #callbackErrors = 0
  #remoteCandidateErrors = 0

  constructor(private readonly opts: HostedDirectBridgeOptions) {}

  async isAvailable(): Promise<boolean> {
    const ndc = await this.#loadNdc()
    return ndc !== null
  }

  stats(): HostedDirectBridgeStats {
    const signalFailures: Record<string, number> = {}
    for (const [reason, count] of this.#signalFailures) {
      signalFailures[reason] = count
    }
    return {
      available: this.#available,
      activeSessions: this.#sessions.size,
      directRequests: this.#directRequests,
      blockedRequests: this.#blockedRequests,
      wsOpened: this.#wsOpened,
      signalAttempts: this.#signalAttempts,
      signalSucceeded: this.#signalSucceeded,
      signalFailures,
      gatherTimeouts: this.#gatherTimeouts,
      handshakeTimeouts: this.#handshakeTimeouts,
      disconnectGraceTimeouts: this.#disconnectGraceTimeouts,
      lastGatherTurnConfigured: this.#lastGatherTurnConfigured,
      lastGatherHasRelay: this.#lastGatherHasRelay,
      unsupportedTurnServersDropped: this.#unsupportedTurnServersDropped,
      candidatesByType: { ...this.#candidatesByType },
      iceFailed: this.#iceFailed,
      pcFailed: this.#pcFailed,
      pcClosed: this.#pcClosed,
      dcErrors: this.#dcErrors,
      dcClosed: this.#dcClosed,
      callbackErrors: this.#callbackErrors,
      remoteCandidateErrors: this.#remoteCandidateErrors,
    }
  }

  /**
   * The single telemetry emitter for a failed `handleSignal`. One failure
   * records one closed-enum key and, unless it is an expected deployment
   * condition, emits exactly one error event. Callers never pass `err.message`.
   */
  #recordSignalFailure(reason: HostedDirectSignalFailureReason, emitTelemetry = true): void {
    this.#signalFailures.set(reason, (this.#signalFailures.get(reason) ?? 0) + 1)
    this.opts.onLog?.(`signal failed: ${reason}`)
    if (!emitTelemetry || NON_ERROR_SIGNAL_REASONS.has(reason)) return
    try {
      this.opts.onTelemetryError?.({
        subsystem: 'hosted_webrtc',
        errorCode: signalFailureErrorCode(reason),
      })
    } catch {}
  }

  /**
   * Terminal per-session error emitter. The first PC failure or DC error owns
   * the session's only event; everything after it (including a second
   * detector on the same dead connection) stays silent.
   */
  #emitSessionTelemetry(
    session: DirectSession,
    errorCode: 'webrtc_ice_timeout' | 'webrtc_ice_failed' | 'webrtc_dc_error' | 'webrtc_dc_disconnected',
  ): void {
    if (session.closed || session.closedCleanly || session.telemetryEmitted) return
    session.telemetryEmitted = true
    try { this.opts.onTelemetryError?.({ subsystem: 'hosted_webrtc', errorCode }) } catch {}
  }

  #emitSessionMetric(session: DirectSession, dimension: 'connected' | 'failed'): void {
    session.metricGuard.emit(dimension)
  }

  #recordCallbackError(stage: string): void {
    this.#callbackErrors += 1
    this.opts.onLog?.(`callback error (${stage})`)
  }

  async #loadNdc(): Promise<NdcModule | null> {
    if (this.opts.ndcModule) {
      this.#available = true
      return this.opts.ndcModule
    }
    if (this.#ndcPromise !== null) return this.#ndcPromise
    this.#ndcPromise = (async () => {
      try {
        const mod = (await (this.opts.loadNdc ? this.opts.loadNdc() : import('node-datachannel'))) as unknown as (NdcModule & { default?: NdcModule }) | null | undefined
        const resolved = mod && typeof mod.PeerConnection === 'function' ? mod : mod?.default
        if (resolved && typeof resolved.PeerConnection === 'function') {
          this.#available = true
          return resolved
        }
        this.#available = false
        return null
      } catch {
        this.#available = false
        return null
      }
    })()
    return this.#ndcPromise
  }

  #handshakeTimeoutMs(): number {
    const v = this.opts.handshakeTimeoutMs
    return typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : DEFAULT_HANDSHAKE_TIMEOUT_MS
  }

  #idleTimeoutMs(): number {
    const v = this.opts.idleTimeoutMs
    return typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : DEFAULT_IDLE_TIMEOUT_MS
  }

  #disconnectGraceMs(): number {
    const v = this.opts.disconnectGraceMs
    return typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : DEFAULT_DISCONNECT_GRACE_MS
  }

  #maxSessions(): number {
    const v = this.opts.maxSessions
    return typeof v === 'number' && Number.isFinite(v) && v >= 1 ? Math.floor(v) : DEFAULT_MAX_SESSIONS
  }

  #maxSessionsPerDevice(): number {
    const v = this.opts.maxSessionsPerDevice
    return typeof v === 'number' && Number.isFinite(v) && v >= 1 ? Math.floor(v) : DEFAULT_MAX_SESSIONS_PER_DEVICE
  }

  #clearHandshakeTimer(session: DirectSession): void {
    if (session.handshakeTimer !== null) {
      clearTimeout(session.handshakeTimer)
      session.handshakeTimer = null
    }
  }

  #armHandshakeTimer(session: DirectSession): void {
    if (session.closed || session.handshakeTimer !== null) return
    const timer = setTimeout(() => {
      session.handshakeTimer = null
      if (!session.closed) {
        this.#handshakeTimeouts += 1
        this.opts.onLog?.(`handshake timeout session=${session.sessionId.slice(0, 8)}`)
        this.#emitSessionTelemetry(session, 'webrtc_ice_timeout')
        if (!session.everOpened) this.#emitSessionMetric(session, 'failed')
        this.#closeSession(session.sessionId)
      }
    }, this.#handshakeTimeoutMs())
    if (typeof timer.unref === 'function') timer.unref()
    session.handshakeTimer = timer
  }

  #refreshIdleTimer(session: DirectSession): void {
    if (session.closed) return
    if (session.idleTimer !== null) {
      clearTimeout(session.idleTimer)
      session.idleTimer = null
    }
    const timer = setTimeout(() => {
      session.idleTimer = null
      if (!session.closed) {
        this.#closeSession(session.sessionId)
      }
    }, this.#idleTimeoutMs())
    if (typeof timer.unref === 'function') timer.unref()
    session.idleTimer = timer
  }

  #clearDisconnectGraceTimer(session: DirectSession): void {
    if (session.disconnectGraceTimer !== null) {
      clearTimeout(session.disconnectGraceTimer)
      session.disconnectGraceTimer = null
    }
  }

  #armDisconnectGraceTimer(session: DirectSession): void {
    if (session.closed || session.disconnectGraceTimer !== null) return
    const timer = setTimeout(() => {
      session.disconnectGraceTimer = null
      if (!session.closed) {
        this.#disconnectGraceTimeouts += 1
        this.opts.onLog?.(`disconnect grace timeout session=${session.sessionId.slice(0, 8)}`)
        if (session.everOpened) {
          this.#emitSessionTelemetry(session, 'webrtc_dc_disconnected')
        } else {
          this.#emitSessionTelemetry(session, 'webrtc_ice_timeout')
          this.#emitSessionMetric(session, 'failed')
        }
        this.#closeSession(session.sessionId)
      }
    }, this.#disconnectGraceMs())
    if (typeof timer.unref === 'function') timer.unref()
    session.disconnectGraceTimer = timer
  }

  #onDataChannelOpen(session: DirectSession, dc: NdcDataChannel): void {
    if (session.closed || session.dc !== dc) return
    session.everOpened = true
    this.#emitSessionMetric(session, 'connected')
    this.#clearHandshakeTimer(session)
    this.#refreshIdleTimer(session)
    if (!session.helloSent && typeof dc.sendMessageBinary === 'function') {
      if (this.#sendJson(session, dc, { t: 'hello', v: BINARY_PROTOCOL_VERSION, binary: true, reqCancel: true })) {
        session.helloSent = true
      }
    }
  }

  #isHealthyOpenSession(session: DirectSession): boolean {
    if (session.closed || session.pcDisconnected) return false
    return session.dc !== null && session.dc.isOpen()
  }

  #planAdmission(
    deviceId: string,
    ignoreSessionId?: string,
  ): { ok: true; victims: DirectSession[] } | { ok: false } {
    const active = new Map<string, DirectSession>()
    for (const [id, s] of this.#sessions) {
      if (ignoreSessionId !== undefined && id === ignoreSessionId) continue
      active.set(id, s)
    }
    const victims: DirectSession[] = []
    const pickVictim = (candidates: DirectSession[]): DirectSession | null => {
      for (const s of candidates) {
        if (!this.#isHealthyOpenSession(s)) return s
      }
      return null
    }
    const maxPerDevice = this.#maxSessionsPerDevice()
    const deviceSessions = (): DirectSession[] => [...active.values()].filter((s) => s.deviceId === deviceId)
    while (deviceSessions().length >= maxPerDevice) {
      const victim = pickVictim(deviceSessions())
      if (victim === null) return { ok: false }
      victims.push(victim)
      active.delete(victim.sessionId)
    }
    const maxGlobal = this.#maxSessions()
    while (active.size >= maxGlobal) {
      const victim = pickVictim([...active.values()])
      if (victim === null) return { ok: false }
      victims.push(victim)
      active.delete(victim.sessionId)
    }
    return { ok: true, victims }
  }

  async handleSignal(input: HostedDirectSignalRequest): Promise<HostedDirectSignalResponse> {
    this.#signalAttempts += 1
    const deviceId = input.deviceId || 'direct'
    const bridgeClosedAtStart = this.#closed
    const globalRevokeEpochAtStart = this.#revokeEpoch
    const deviceRevokeEpochAtStart = this.#deviceRevokeEpochs.get(deviceId) ?? 0

    const ndc = await this.#loadNdc()
    if (this.#closed || bridgeClosedAtStart) {
      this.#recordSignalFailure('bridge-closed')
      return { ok: false, reason: 'bridge-closed' }
    }
    if (this.#revokeEpoch !== globalRevokeEpochAtStart) {
      this.#recordSignalFailure('revoked')
      return { ok: false, reason: 'revoked' }
    }
    if ((this.#deviceRevokeEpochs.get(deviceId) ?? 0) !== deviceRevokeEpochAtStart) {
      this.#recordSignalFailure('device-revoked')
      return { ok: false, reason: 'device-revoked' }
    }
    if (ndc === null) {
      this.#recordSignalFailure('datachannel-unavailable')
      return { ok: false, reason: 'datachannel-unavailable' }
    }
    if (!input.offerSdp || typeof input.offerSdp !== 'string') {
      this.#recordSignalFailure('missing-offer')
      return { ok: false, reason: 'missing-offer' }
    }

    const sessionId = randomBytes(12).toString('hex')
    const iceDiag: NdcIceServerDiagnostics = { unsupportedTurnDropped: 0 }
    const iceServers = resolveHostedIceServers(
      this.opts.getIceServers?.(),
      this.opts.getStunServers?.(),
      input.stunServers,
      iceDiag,
    )
    const turnConfigured = hasTurnIceServer(iceServers)
    if (iceDiag.unsupportedTurnDropped > 0) {
      this.#unsupportedTurnServersDropped += iceDiag.unsupportedTurnDropped
      const udpHint = turnConfigured ? '' : ' (add turn:...?transport=udp for desktop relay)'
      this.opts.onLog?.(
        `dropped ${iceDiag.unsupportedTurnDropped} unsupported TCP/TLS TURN URL(s) for libjuice${udpHint} session=${sessionId.slice(0, 8)}`,
      )
    }
    let gatherHasRelay = false
    this.#lastGatherTurnConfigured = turnConfigured
    this.#lastGatherHasRelay = false

    let pc: NdcPeerConnection
    try {
      pc = new ndc.PeerConnection(`zr-direct-${sessionId.slice(0, 8)}`, { iceServers })
    } catch {
      this.#recordSignalFailure('pc-init-failed')
      return { ok: false, reason: 'pc-init-failed' }
    }
    const session: DirectSession = {
      sessionId,
      deviceId,
      ...(typeof input.authCookie === 'string' && input.authCookie !== '' ? { authCookie: input.authCookie } : {}),
      pc,
      dc: null,
      wsSockets: new Map(),
      wsPendingReqs: new Map(),
      wsInChunks: new Map(),
      reqInStreams: new Map(),
      activeHttp: new Map(),
      upstreamReqs: new Set(),
      upstreamResponses: new Set(),
      pauseTargets: new Set(),
      outQueue: [],
      outQueueHead: 0,
      outQueueCount: 0,
      binaryEnabled: false,
      helloSent: false,
      drainTimer: null,
      handshakeTimer: null,
      idleTimer: null,
      disconnectGraceTimer: null,
      pumping: false,
      closed: false,
      pcDisconnected: false,
      gatherTimedOut: false,
      everOpened: false,
      metricGuard: createAttemptMetricGuard<'connected' | 'failed'>((dimension) => {
        this.opts.onTelemetryMetric?.({ metricKey: 'hosted_webrtc', dimension })
      }),
      telemetryEmitted: false,
      closedCleanly: false,
    }

    const localCandidates: Array<{ candidate: string; mid: string }> = []
    let answerSdp: string | null = null
    let answerType = 'answer'
    let gathered = false
    let gatherTimedOut = false
    let candidateBudgetExpired = false

    const maxGatherMs = this.opts.gatherTimeoutMs ?? DEFAULT_ICE_GATHER_MAX_MS
    const settleMs = Math.min(this.opts.gatherSettleMs ?? DEFAULT_ICE_GATHER_SETTLE_MS, maxGatherMs)
    const answerTimeoutMs = this.opts.answerTimeoutMs ?? Math.max(DEFAULT_ICE_ANSWER_TIMEOUT_MS, maxGatherMs)

    const gatherPromise = new Promise<void>((resolve) => {
      let settled = false
      let completeDrainTimer: ReturnType<typeof setTimeout> | null = null
      let completeDrainDeadline: number | null = null
      let settleTimer: ReturnType<typeof setTimeout> | null = null
      const clearSettleTimer = () => {
        if (settleTimer === null) return
        clearTimeout(settleTimer)
        settleTimer = null
      }
      const done = () => {
        if (settled) return
        settled = true
        clearTimeout(maxGatherTimer)
        clearTimeout(answerTimer)
        clearSettleTimer()
        if (completeDrainTimer !== null) {
          clearTimeout(completeDrainTimer)
          completeDrainTimer = null
        }
        resolve()
      }
      session.cancelGather = done
      const scheduleCompleteDrain = (delayMs: number) => {
        if (settled) return
        if (completeDrainTimer !== null) {
          clearTimeout(completeDrainTimer)
          completeDrainTimer = null
        }
        if (delayMs <= 0) {
          done()
          return
        }
        completeDrainTimer = setTimeout(done, delayMs)
        if (typeof completeDrainTimer.unref === 'function') completeDrainTimer.unref()
      }
      const onCandidateBudgetExpired = () => {
        if (settled || candidateBudgetExpired) return
        candidateBudgetExpired = true
        clearTimeout(maxGatherTimer)
        clearSettleTimer()
        if (answerSdp !== null) done()
      }
      const armSettleTimer = () => {
        if (settled || gathered || candidateBudgetExpired || settleTimer !== null) return
        settleTimer = setTimeout(onCandidateBudgetExpired, settleMs)
        if (typeof settleTimer.unref === 'function') settleTimer.unref()
      }
      const finishWhenReady = () => {
        if (settled || answerSdp === null) return
        if (!gathered) {
          if (candidateBudgetExpired) done()
          return
        }
        // The complete drain owns settlement from here: clear the adaptive,
        // max-gather, and answer timers so they cannot cut it short.
        clearTimeout(maxGatherTimer)
        clearTimeout(answerTimer)
        clearSettleTimer()
        const now = Date.now()
        if (completeDrainDeadline === null) {
          completeDrainDeadline = now + COMPLETE_DRAIN_CAP_MS
        }
        const remainingMs = completeDrainDeadline - now
        if (remainingMs <= 0) {
          done()
          return
        }
        // On Windows, node-datachannel can deliver gathering 'complete' on its
        // own callback before queued onLocalCandidate callbacks drain. Keep a
        // short trailing window after each candidate up to the 150 ms cap so
        // staggered host, srflx, and relay candidates are all returned.
        const delayMs = localCandidates.length === 0
          ? remainingMs
          : Math.min(COMPLETE_DRAIN_DEBOUNCE_MS, remainingMs)
        scheduleCompleteDrain(delayMs)
      }
      const maxGatherTimer = setTimeout(() => {
        if (!settled && !gathered) gatherTimedOut = true
        onCandidateBudgetExpired()
      }, maxGatherMs)
      if (typeof maxGatherTimer.unref === 'function') maxGatherTimer.unref()

      const answerTimer = setTimeout(() => {
        if (!settled && !gathered) gatherTimedOut = true
        done()
      }, answerTimeoutMs)
      if (typeof answerTimer.unref === 'function') answerTimer.unref()

      pc.onLocalDescription((sdp, type) => {
        try {
          if (session.closed) return
          answerSdp = sdp
          answerType = type || 'answer'
          finishWhenReady()
        } catch {
          this.#recordCallbackError('onLocalDescription')
        }
      })
      pc.onLocalCandidate((candidate, mid) => {
        try {
          if (session.closed) return
          const candType = classifyIceCandidateType(candidate)
          this.#candidatesByType[candType ?? 'other'] += 1
          if (settled) return
          localCandidates.push({ candidate, mid })
          if (candType === 'relay') {
            gatherHasRelay = true
            this.#lastGatherHasRelay = true
          }
          const shouldArmSettle = turnConfigured ? candType === 'relay' : isRemoteIceCandidateType(candType)
          if (shouldArmSettle) {
            armSettleTimer()
          }
          if (completeDrainDeadline !== null) finishWhenReady()
        } catch {
          this.#recordCallbackError('onLocalCandidate')
        }
      })
      pc.onGatheringStateChange((state) => {
        try {
          if (session.closed) return
          if (state === 'complete') {
            gathered = true
            finishWhenReady()
          }
        } catch {
          this.#recordCallbackError('onGatheringStateChange')
        }
      })
    })

    pc.onStateChange((state) => {
      try {
        if (session.closed) return
        if (state === 'connected') session.pcDisconnected = false
        else if (state === 'disconnected' || state === 'failed' || state === 'closed') session.pcDisconnected = true
        if (state === 'failed') {
          this.#pcFailed += 1
          this.opts.onLog?.(`pc state failed session=${sessionId.slice(0, 8)}`)
          this.#emitSessionTelemetry(session, 'webrtc_ice_failed')
          if (!session.everOpened) this.#emitSessionMetric(session, 'failed')
          queueMicrotask(() => this.#closeOrDiscardSession(session))
        } else if (state === 'closed') {
          this.#pcClosed += 1
          this.opts.onLog?.(`pc state closed session=${sessionId.slice(0, 8)}`)
          if (!session.everOpened && session.gatherTimedOut) {
            this.#emitSessionTelemetry(session, 'webrtc_ice_timeout')
            this.#emitSessionMetric(session, 'failed')
          }
          queueMicrotask(() => this.#closeOrDiscardSession(session))
        } else if (state === 'disconnected') {
          queueMicrotask(() => this.#armDisconnectGraceTimer(session))
        } else if (state === 'connected') {
          queueMicrotask(() => this.#clearDisconnectGraceTimer(session))
        }
      } catch {
        this.#recordCallbackError('onStateChange')
      }
    })

    pc.onIceStateChange?.((state) => {
      try {
        if (session.closed) return
        const normalized = typeof state === 'string' ? state.toLowerCase() : ''
        const safeState = KNOWN_ICE_STATES.has(normalized) ? normalized : 'unknown'
        this.opts.onLog?.(`ice state ${safeState} session=${sessionId.slice(0, 8)}`)
        if (safeState === 'failed') {
          this.#iceFailed += 1
          this.#emitSessionTelemetry(session, 'webrtc_ice_failed')
          if (!session.everOpened) this.#emitSessionMetric(session, 'failed')
        }
      } catch {
        this.#recordCallbackError('onIceStateChange')
      }
    })

    pc.onDataChannel((dc) => {
      try {
        if (session.closed) {
          try { dc.close() } catch { /* ignore */ }
          return
        }
        const prevDc = session.dc
        session.dc = dc
        if (prevDc !== null && prevDc !== dc) {
          this.#resetDataChannelState(session)
        }
        try {
          dc.setBufferedAmountLowThreshold?.(64 * 1024)
          dc.onBufferedAmountLow?.(() => {
            if (session.closed || session.dc !== dc) return
            queueMicrotask(() => this.#pumpOutQueue(session))
          })
        } catch {
          this.#recordCallbackError('onBufferedAmountLow')
        }
        dc.onOpen(() => {
          if (session.closed || session.dc !== dc) return
          queueMicrotask(() => this.#onDataChannelOpen(session, dc))
        })
        if (dc.isOpen()) {
          this.#onDataChannelOpen(session, dc)
        }
        dc.onMessage((raw) => {
          if (session.closed || session.dc !== dc) return
          if (typeof raw === 'string') {
            queueMicrotask(() => {
              if (session.closed || session.dc !== dc) return
              this.#clearHandshakeTimer(session)
              this.#refreshIdleTimer(session)
              void this.#handleDcMessage(session, dc, raw)
            })
            return
          }
          const buf = Buffer.isBuffer(raw)
            ? raw
            : ArrayBuffer.isView(raw)
              ? Buffer.from(raw.buffer, raw.byteOffset, raw.byteLength)
              : Buffer.from(raw)
          queueMicrotask(() => {
            if (session.closed || session.dc !== dc) return
            this.#clearHandshakeTimer(session)
            this.#refreshIdleTimer(session)
            this.#handleDcBinaryMessage(session, dc, buf)
          })
        })
        dc.onError(() => {
          if (session.closed || session.dc !== dc) return
          this.#dcErrors += 1
          this.opts.onLog?.(`dc error session=${sessionId.slice(0, 8)}`)
          this.#emitSessionTelemetry(session, 'webrtc_dc_error')
          if (!session.everOpened) this.#emitSessionMetric(session, 'failed')
          queueMicrotask(() => {
            if (session.closed || session.dc !== dc) return
            this.#closeOrDiscardSession(session)
          })
        })
        dc.onClosed(() => {
          if (session.closed || session.dc !== dc) return
          // Screen locks, tab closes, and idle disconnects all land here. The
          // counter and log keep the diagnostic visible without counting a
          // normal teardown as an error.
          session.closedCleanly = true
          this.#dcClosed += 1
          this.opts.onLog?.(`dc closed session=${sessionId.slice(0, 8)}`)
          queueMicrotask(() => {
            if (session.closed || session.dc !== dc) return
            this.#closeOrDiscardSession(session)
          })
        })
      } catch {
        this.#recordCallbackError('onDataChannel')
      }
    })

    try {
      pc.setRemoteDescription(input.offerSdp, input.offerType || 'offer')
    } catch {
      this.#recordSignalFailure('invalid-offer', !session.telemetryEmitted && !session.closedCleanly)
      this.#discardUnregisteredSession(session)
      return { ok: false, reason: 'invalid-offer' }
    }

    if (Array.isArray(input.candidates)) {
      for (const c of input.candidates) {
        if (c && typeof c.candidate === 'string' && c.candidate.length > 0) {
          try {
            pc.addRemoteCandidate(c.candidate, c.sdpMid || '0')
          } catch {
            this.#remoteCandidateErrors += 1
            this.opts.onLog?.(`remote candidate error session=${sessionId.slice(0, 8)} count=${this.#remoteCandidateErrors}`)
          }
        }
      }
    }

    const admission = this.#planAdmission(deviceId, input.sessionId)
    if (!admission.ok) {
      this.#discardUnregisteredSession(session)
      return { ok: false, reason: 'session-cap-reached' }
    }
    if (input.sessionId && this.#sessions.has(input.sessionId)) {
      this.#closeSession(input.sessionId)
    }
    for (const victim of admission.victims) {
      this.#closeSession(victim.sessionId)
    }
    this.#sessions.set(sessionId, session)

    await gatherPromise
    this.#lastGatherTurnConfigured = turnConfigured
    this.#lastGatherHasRelay = gatherHasRelay
    if (session.closed) {
      // A terminal PC/DC error already owns this session's single telemetry
      // event, and a clean DC close during gathering is not an unexpected
      // signaling failure; neither may emit a second `webrtc_signal_failed`.
      this.#recordSignalFailure('session-closed', !session.telemetryEmitted && !session.closedCleanly)
      return { ok: false, reason: 'session-closed' }
    }
    if (gatherTimedOut && !gathered) {
      this.#gatherTimeouts += 1
      session.gatherTimedOut = true
      this.opts.onLog?.(`ice gather timeout session=${sessionId.slice(0, 8)} candidates=${localCandidates.length} turn=${turnConfigured} relay=${gatherHasRelay}`)
    }
    if (answerSdp === null) {
      this.#recordSignalFailure('answer-timeout', !session.telemetryEmitted && !session.closedCleanly)
      if (!session.everOpened && !session.closedCleanly) this.#emitSessionMetric(session, 'failed')
      this.#closeSession(sessionId)
      return { ok: false, reason: 'answer-timeout' }
    }

    this.#signalSucceeded += 1
    if (!session.dc || !session.dc.isOpen()) {
      this.#armHandshakeTimer(session)
    }
    return {
      ok: true,
      sessionId,
      answerSdp,
      answerType,
      candidates: localCandidates,
      desktopHostIps: listDesktopDirectHostIps(),
    }
  }

  close(): void {
    this.#closed = true
    this.#revokeEpoch += 1
    for (const id of [...this.#sessions.keys()]) {
      this.#closeSession(id)
    }
  }

  revokeDevice(deviceId: string): number {
    this.#deviceRevokeEpochs.set(deviceId, (this.#deviceRevokeEpochs.get(deviceId) ?? 0) + 1)
    let closed = 0
    for (const s of [...this.#sessions.values()]) {
      if (s.deviceId === deviceId) {
        this.#closeSession(s.sessionId)
        closed += 1
      }
    }
    return closed
  }

  revokeAllDevices(): number {
    this.#revokeEpoch += 1
    let closed = 0
    for (const id of [...this.#sessions.keys()]) {
      this.#closeSession(id)
      closed += 1
    }
    return closed
  }

  #closeSession(sessionId: string): void {
    const s = this.#sessions.get(sessionId)
    if (!s) return
    s.closed = true
    this.#sessions.delete(sessionId)
    this.#disposeSession(s)
  }

  /**
   * A session that fails or loses its DataChannel while still gathering is not
   * in `#sessions` yet, so `#closeSession` would be a no-op. Mark it closed and
   * dispose it directly; `cancelGather` resolves the pending wait.
   */
  #closeOrDiscardSession(session: DirectSession): void {
    if (session.closed) return
    if (this.#sessions.get(session.sessionId) === session) {
      this.#closeSession(session.sessionId)
      return
    }
    session.closed = true
    this.#disposeSession(session)
  }

  #discardUnregisteredSession(session: DirectSession): void {
    session.closed = true
    this.#disposeSession(session)
  }

  #resetDataChannelState(s: DirectSession): void {
    if (s.drainTimer !== null) {
      clearTimeout(s.drainTimer)
      s.drainTimer = null
    }
    s.outQueue.length = 0
    s.outQueueHead = 0
    s.outQueueCount = 0
    s.pumping = false
    s.binaryEnabled = false
    s.helloSent = false
    for (const entry of s.activeHttp.values()) {
      entry.cancelled = true
    }
    s.activeHttp.clear()
    const responses = [...s.upstreamResponses]
    s.upstreamResponses.clear()
    const reqs = [...s.upstreamReqs]
    s.upstreamReqs.clear()
    s.pauseTargets.clear()
    const wsSockets = [...s.wsSockets.values()]
    s.wsSockets.clear()
    const wsPending = [...s.wsPendingReqs.values()]
    s.wsPendingReqs.clear()
    s.wsInChunks.clear()
    const reqInStreams = [...s.reqInStreams.values()]
    s.reqInStreams.clear()
    for (const res of responses) {
      try { res.destroy() } catch { /* ignore */ }
    }
    for (const req of reqs) {
      try { req.destroy() } catch { /* ignore */ }
    }
    for (const sock of wsSockets) {
      try { sock.destroy() } catch { /* ignore */ }
    }
    for (const req of wsPending) {
      try { req.destroy() } catch { /* ignore */ }
    }
    for (const req of reqInStreams) {
      try { req.destroy() } catch { /* ignore */ }
    }
  }

  #disposeSession(s: DirectSession): void {
    s.cancelGather?.()
    this.#clearHandshakeTimer(s)
    if (s.idleTimer !== null) {
      clearTimeout(s.idleTimer)
      s.idleTimer = null
    }
    this.#clearDisconnectGraceTimer(s)
    this.#resetDataChannelState(s)
    try { s.dc?.close() } catch { /* ignore */ }
    try { s.pc.close() } catch { /* ignore */ }
  }

  #outQueueLength(session: DirectSession): number {
    return session.outQueueCount
  }

  #purgeOutboundHttp(session: DirectSession, id: string): void {
    if (session.outQueueHead >= session.outQueue.length) {
      if (session.outQueue.length > 0) {
        session.outQueue.length = 0
        session.outQueueHead = 0
      }
      session.outQueueCount = 0
      return
    }
    let removed = 0
    if (session.pumping) {
      for (let i = session.outQueueHead; i < session.outQueue.length; i += 1) {
        const item = session.outQueue[i]
        if (item && !item.cancelled && item.httpId === id) {
          item.cancelled = true
          session.outQueue[i] = null
          removed += 1
        }
      }
      if (removed > 0) {
        session.outQueueCount = Math.max(0, session.outQueueCount - removed)
      }
    } else {
      const next: Array<OutboundQueueItem | null> = []
      for (let i = session.outQueueHead; i < session.outQueue.length; i += 1) {
        const item = session.outQueue[i]
        if (!item || item.cancelled) continue
        if (item.httpId === id) {
          removed += 1
          continue
        }
        next.push(item)
      }
      if (removed > 0 || session.outQueueHead > 0) {
        session.outQueue = next
        session.outQueueHead = 0
      }
      session.outQueueCount = next.length
    }
    if (session.outQueueCount === 0 && session.drainTimer !== null) {
      clearTimeout(session.drainTimer)
      session.drainTimer = null
    }
    if (removed > 0 && session.outQueueCount <= 16) {
      for (const target of session.pauseTargets) {
        try { target.resume() } catch { /* ignore */ }
      }
    }
  }

  #pumpOutQueue(session: DirectSession): void {
    if (session.pumping || session.closed) return
    const dc = session.dc
    if (!dc || !dc.isOpen()) return
    session.pumping = true
    try {
      while (session.outQueueHead < session.outQueue.length && !session.closed) {
        const item = session.outQueue[session.outQueueHead]
        if (!item || item.cancelled) {
          session.outQueue[session.outQueueHead] = null
          session.outQueueHead += 1
          continue
        }
        if (!dc.isOpen()) {
          this.#closeSession(session.sessionId)
          return
        }
        const curBuf = typeof dc.bufferedAmount === 'function' ? dc.bufferedAmount() : 0
        if (curBuf >= 256 * 1024) {
          if (session.drainTimer === null) {
            const timer = setTimeout(() => {
              session.drainTimer = null
              this.#pumpOutQueue(session)
            }, 15)
            if (typeof timer.unref === 'function') timer.unref()
            session.drainTimer = timer
          }
          break
        }
        session.outQueue[session.outQueueHead] = null
        session.outQueueHead += 1
        session.outQueueCount = Math.max(0, session.outQueueCount - 1)
        const head = item.frame
        try {
          if (typeof head === 'string') {
            dc.sendMessage(head)
          } else if (typeof dc.sendMessageBinary === 'function') {
            dc.sendMessageBinary(head)
          } else {
            this.opts.onLog?.(`datachannel sendMessageBinary unavailable session=${session.sessionId.slice(0, 8)}`)
            this.#closeSession(session.sessionId)
            return
          }
        } catch {
          this.opts.onLog?.(`datachannel sendMessage failed session=${session.sessionId.slice(0, 8)}`)
          this.#closeSession(session.sessionId)
          return
        }
      }
      if (session.outQueueHead >= session.outQueue.length) {
        session.outQueue.length = 0
        session.outQueueHead = 0
        session.outQueueCount = 0
      } else if (session.outQueueHead >= 256 && session.outQueueHead * 2 >= session.outQueue.length) {
        session.outQueue = session.outQueue.slice(session.outQueueHead)
        session.outQueueHead = 0
      }
      if (session.outQueueCount === 0 && session.drainTimer !== null) {
        clearTimeout(session.drainTimer)
        session.drainTimer = null
      }
      if (this.#outQueueLength(session) <= 16) {
        for (const target of session.pauseTargets) {
          try { target.resume() } catch { /* ignore */ }
        }
      }
    } finally {
      session.pumping = false
    }
  }

  #enqueueOutbound(
    session: DirectSession,
    dc: NdcDataChannel,
    frame: string | Uint8Array,
    wireBytes: number,
    httpId?: string,
  ): boolean {
    if (session.closed || session.dc !== dc || !dc.isOpen()) return false
    if (wireBytes > MAX_DC_MESSAGE_BYTES) {
      this.opts.onLog?.(`datachannel message exceeds safe wire limit (${wireBytes} > ${MAX_DC_MESSAGE_BYTES}), closing session ${session.sessionId}`)
      this.#closeSession(session.sessionId)
      return false
    }
    const queued = this.#outQueueLength(session)
    if (queued >= 4096) {
      this.opts.onLog?.(`datachannel outbound queue full (${queued}), closing session ${session.sessionId}`)
      this.#closeSession(session.sessionId)
      return false
    }
    session.outQueue.push(httpId !== undefined ? { frame, httpId } : { frame })
    session.outQueueCount += 1
    if (this.#outQueueLength(session) >= 64) {
      for (const target of session.pauseTargets) {
        try { target.pause() } catch { /* ignore */ }
      }
    }
    this.#pumpOutQueue(session)
    return !session.closed
  }

  #sendJson(session: DirectSession, dc: NdcDataChannel, obj: Record<string, unknown>, httpId?: string): boolean {
    if (session.closed || session.dc !== dc || !dc.isOpen()) return false
    const serialized = JSON.stringify(obj)
    const wireBytes = Buffer.byteLength(serialized, 'utf8')
    return this.#enqueueOutbound(session, dc, serialized, wireBytes, httpId)
  }

  #sendBinary(session: DirectSession, dc: NdcDataChannel, frame: Uint8Array, httpId?: string): boolean {
    if (session.closed || session.dc !== dc || !dc.isOpen() || typeof dc.sendMessageBinary !== 'function') return false
    return this.#enqueueOutbound(session, dc, frame, frame.byteLength, httpId)
  }

  #sendResChunk(session: DirectSession, dc: NdcDataChannel, id: string, chunk: Buffer): boolean {
    if (session.binaryEnabled && typeof dc.sendMessageBinary === 'function') {
      const bin = encodeBinaryDataFrame(BIN_FRAME_RES_CHUNK, 0, id, chunk)
      if (bin !== null) return this.#sendBinary(session, dc, bin, id)
    }
    return this.#sendJson(session, dc, { t: 'resChunk', id, dataB64: chunk.toString('base64') }, id)
  }

  #sendWsFrame(session: DirectSession, dc: NdcDataChannel, id: string, payload: Buffer, binary: boolean): void {
    const useBin = session.binaryEnabled && typeof dc.sendMessageBinary === 'function'
    const flags = binary ? BIN_FLAG_WS_BINARY : 0
    if (payload.length <= MAX_CHUNK_BYTES) {
      if (useBin) {
        const bin = encodeBinaryDataFrame(BIN_FRAME_WS_FRAME, flags, id, payload)
        if (bin !== null) {
          this.#sendBinary(session, dc, bin)
          return
        }
      }
      this.#sendJson(session, dc, { t: 'wsFrame', id, dataB64: payload.toString('base64'), binary })
      return
    }
    const total = Math.ceil(payload.length / MAX_CHUNK_BYTES)
    for (let seq = 0, off = 0; off < payload.length; seq += 1, off += MAX_CHUNK_BYTES) {
      const slice = payload.subarray(off, off + MAX_CHUNK_BYTES)
      if (useBin) {
        const bin = encodeBinaryDataFrame(BIN_FRAME_WS_FRAME_CHUNK, flags, id, slice, seq, total)
        if (bin !== null) {
          if (!this.#sendBinary(session, dc, bin)) break
          continue
        }
      }
      if (!this.#sendJson(session, dc, {
        t: 'wsFrameChunk',
        id,
        seq,
        total,
        binary,
        dataB64: slice.toString('base64'),
      })) {
        break
      }
    }
  }

  #openUpstreamHttp(
    session: DirectSession,
    dc: NdcDataChannel,
    id: string,
    reqPath: string,
    method: string,
    inHeaders: Record<string, unknown>,
    contentLength?: number,
  ): http.ClientRequest | null {
    const safePath = sanitizeDirectPath(reqPath)
    if (safePath === null || isHostedForbiddenPath(safePath)) {
      this.#blockedRequests += 1
      const forbidden = Buffer.from(JSON.stringify({ ok: false, reason: 'hosted-forbidden' }), 'utf8')
      this.#sendJson(session, dc, {
        t: 'res',
        id,
        status: 403,
        headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
      }, id)
      this.#sendResChunk(session, dc, id, forbidden)
      this.#sendJson(session, dc, { t: 'resEnd', id }, id)
      return null
    }
    if (!HTTP_METHOD_TOKEN_RE.test(method)) {
      this.#sendJson(session, dc, {
        t: 'res',
        id,
        status: 400,
        headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
      }, id)
      this.#sendJson(session, dc, { t: 'resEnd', id }, id)
      return null
    }
    const targetPort = this.opts.getTargetPort()
    if (targetPort === null || !Number.isInteger(targetPort) || targetPort < 1) {
      this.#sendJson(session, dc, { t: 'res', id, status: 502, headers: { 'content-type': 'text/plain' } }, id)
      this.#sendJson(session, dc, { t: 'resEnd', id }, id)
      return null
    }
    this.#directRequests += 1
    const cleanHeaders: Record<string, string> = {
      host: `127.0.0.1:${targetPort}`,
      'x-zen-remote-via': 'gateway',
      'x-zen-remote-role': 'web',
      'x-zen-remote-device': session.deviceId,
    }
    let hasOrigin = false
    for (const [k, v] of Object.entries(inHeaders)) {
      if (!HTTP_HEADER_NAME_RE.test(k)) continue
      const lk = k.toLowerCase()
      if (lk === 'origin') {
        if (typeof v === 'string' && !HTTP_HEADER_VALUE_BAD_RE.test(v)) hasOrigin = true
        continue
      }
      if (lk === 'host' || lk === 'connection' || lk === 'content-length' || lk === 'transfer-encoding' || lk.startsWith(':') || lk.startsWith('x-zen-remote-')) continue
      if (typeof v === 'string' && !HTTP_HEADER_VALUE_BAD_RE.test(v)) cleanHeaders[k] = v
    }
    if (hasOrigin) {
      cleanHeaders['origin'] = `http://127.0.0.1:${targetPort}`
    }
    if (session.authCookie && !Object.keys(cleanHeaders).some((k) => k.toLowerCase() === 'cookie')) {
      cleanHeaders['cookie'] = session.authCookie
    }
    if (contentLength !== undefined) cleanHeaders['content-length'] = String(contentLength)

    if (session.activeHttp.has(id)) {
      this.#cancelUpstreamHttp(session, id)
    }

    let proxyReq: http.ClientRequest
    let activeEntry: ActiveUpstreamHttp | null = null
    const cleanupActiveEntry = (): void => {
      if (activeEntry && session.activeHttp.get(id) === activeEntry) {
        session.activeHttp.delete(id)
      }
    }
    const sendResponseEnd = (error?: string): void => {
      if (!activeEntry || activeEntry.cancelled || activeEntry.ended) return
      activeEntry.ended = true
      const msg: Record<string, unknown> = error ? { t: 'resEnd', id, error } : { t: 'resEnd', id }
      this.#sendJson(session, dc, msg, id)
    }
    try {
      proxyReq = http.request({
        host: '127.0.0.1',
        port: targetPort,
        method,
        path: safePath,
        headers: cleanHeaders,
      }, (proxyRes) => {
        if (session.closed || session.dc !== dc || activeEntry?.cancelled || activeEntry?.headersSent || activeEntry?.ended) {
          cleanupActiveEntry()
          session.upstreamReqs.delete(proxyReq)
          if (session.reqInStreams.get(id) === proxyReq) {
            session.reqInStreams.delete(id)
          }
          try { proxyRes.destroy() } catch { /* ignore */ }
          return
        }
        if (activeEntry) {
          activeEntry.proxyRes = proxyRes
          activeEntry.headersSent = true
        }
        session.upstreamResponses.add(proxyRes)
        const releaseResponse = (): void => {
          session.upstreamResponses.delete(proxyRes)
          session.pauseTargets.delete(proxyRes)
          session.upstreamReqs.delete(proxyReq)
          const hadReqIn = session.reqInStreams.get(id) === proxyReq
          if (hadReqIn) {
            session.reqInStreams.delete(id)
          }
          cleanupActiveEntry()
          if (hadReqIn && !proxyReq.writableFinished && !proxyReq.destroyed) {
            try { proxyReq.destroy() } catch { /* ignore */ }
          }
        }
        const outHeaders: Record<string, string> = {}
        for (const [hk, hv] of Object.entries(proxyRes.headers)) {
          if (typeof hv === 'string') outHeaders[hk] = hv
          else if (Array.isArray(hv)) outHeaders[hk] = hv.join(', ')
        }
        if (!this.#sendJson(session, dc, { t: 'res', id, status: proxyRes.statusCode ?? 502, headers: outHeaders }, id)) {
          if (activeEntry) activeEntry.ended = true
          try { proxyRes.destroy() } catch { /* ignore */ }
          releaseResponse()
          return
        }
        session.pauseTargets.add(proxyRes)
        proxyRes.on('data', (chunk) => {
          if (activeEntry?.cancelled || activeEntry?.ended) return
          const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
          for (let off = 0; off < buf.length; off += MAX_CHUNK_BYTES) {
            const slice = buf.subarray(off, off + MAX_CHUNK_BYTES)
            if (!this.#sendResChunk(session, dc, id, slice)) {
              proxyRes.destroy()
              return
            }
          }
        })
        proxyRes.on('end', () => {
          const shouldSendEnd = Boolean(activeEntry && !activeEntry.cancelled && !activeEntry.ended)
          releaseResponse()
          if (shouldSendEnd) {
            sendResponseEnd()
          }
        })
        proxyRes.on('close', () => {
          const shouldSendAbortedEnd = Boolean(activeEntry && !activeEntry.cancelled && !activeEntry.ended && !proxyRes.complete)
          releaseResponse()
          if (shouldSendAbortedEnd) {
            sendResponseEnd('upstream-error')
          }
        })
        proxyRes.on('error', () => {
          const shouldSendEnd = Boolean(activeEntry && !activeEntry.cancelled && !activeEntry.ended)
          releaseResponse()
          if (shouldSendEnd) {
            sendResponseEnd('upstream-error')
          }
        })
      })
    } catch {
      this.#sendJson(session, dc, { t: 'res', id, status: 400, headers: { 'content-type': 'text/plain' } }, id)
      this.#sendJson(session, dc, { t: 'resEnd', id }, id)
      return null
    }
    activeEntry = { proxyReq, proxyRes: null, cancelled: false, headersSent: false, ended: false }
    session.activeHttp.set(id, activeEntry)
    session.upstreamReqs.add(proxyReq)
    proxyReq.on('error', () => {
      const wasCancelled = Boolean(activeEntry?.cancelled)
      const alreadyEnded = Boolean(activeEntry?.ended)
      const alreadyHeadersSent = Boolean(activeEntry?.headersSent)
      session.upstreamReqs.delete(proxyReq)
      if (session.reqInStreams.get(id) === proxyReq) {
        session.reqInStreams.delete(id)
      }
      if (activeEntry?.proxyRes) {
        session.upstreamResponses.delete(activeEntry.proxyRes)
        session.pauseTargets.delete(activeEntry.proxyRes)
        try { activeEntry.proxyRes.destroy() } catch { /* ignore */ }
      }
      cleanupActiveEntry()
      if (wasCancelled || alreadyEnded) return
      if (alreadyHeadersSent) {
        sendResponseEnd('upstream-error')
        return
      }
      if (activeEntry) activeEntry.headersSent = true
      this.#sendJson(session, dc, { t: 'res', id, status: 502, headers: { 'content-type': 'text/plain' } }, id)
      sendResponseEnd()
    })
    proxyReq.on('close', () => {
      session.upstreamReqs.delete(proxyReq)
      if (session.reqInStreams.get(id) === proxyReq) {
        session.reqInStreams.delete(id)
      }
      if (!activeEntry?.proxyRes) {
        cleanupActiveEntry()
      }
    })
    return proxyReq
  }

  #cancelUpstreamHttp(session: DirectSession, id: string): void {
    if (!id) return
    this.#purgeOutboundHttp(session, id)
    const entry = session.activeHttp.get(id)
    if (!entry) {
      const reqIn = session.reqInStreams.get(id)
      if (reqIn) {
        session.reqInStreams.delete(id)
        session.upstreamReqs.delete(reqIn)
        try { reqIn.destroy() } catch { /* ignore */ }
      }
      return
    }
    entry.cancelled = true
    session.activeHttp.delete(id)
    if (session.reqInStreams.get(id) === entry.proxyReq) {
      session.reqInStreams.delete(id)
    }
    session.upstreamReqs.delete(entry.proxyReq)
    if (entry.proxyRes) {
      session.upstreamResponses.delete(entry.proxyRes)
      session.pauseTargets.delete(entry.proxyRes)
      try { entry.proxyRes.destroy() } catch { /* ignore */ }
    }
    try { entry.proxyReq.destroy() } catch { /* ignore */ }
  }

  #handleReqChunk(session: DirectSession, id: string, payload: Buffer): void {
    const proxyReq = session.reqInStreams.get(id)
    if (!proxyReq || proxyReq.destroyed || proxyReq.writableEnded || payload.length === 0) return
    try {
      proxyReq.write(payload)
    } catch { /* ignore */ }
  }

  #handleWsFrame(session: DirectSession, id: string, payload: Buffer, binary: boolean): void {
    const sock = session.wsSockets.get(id)
    if (!sock || sock.destroyed) return
    sock.write(encodeRfc6455Frame(binary ? 0x2 : 0x1, payload, true))
  }

  #handleWsFrameChunk(
    session: DirectSession,
    dc: NdcDataChannel,
    id: string,
    seq: number,
    total: number,
    chunkBuf: Buffer,
    binary: boolean,
  ): void {
    const sock = session.wsSockets.get(id)
    if (!sock || sock.destroyed) return
    if (!Number.isInteger(seq) || !Number.isInteger(total) || total <= 0 || seq < 0 || seq >= total) {
      session.wsInChunks.delete(id)
      return
    }
    if (total > MAX_WS_INBOUND_CHUNKS || (total > 1 && chunkBuf.length === 0)) {
      session.wsInChunks.delete(id)
      if (session.wsSockets.get(id) === sock) session.wsSockets.delete(id)
      sock.destroy()
      this.#sendJson(session, dc, { t: 'wsClose', id, code: 1009, reason: 'message-too-big' })
      return
    }
    let entry = session.wsInChunks.get(id)
    if (!entry) {
      if (seq !== 0) return
      entry = { total, binary, chunks: [], bytes: 0 }
      session.wsInChunks.set(id, entry)
    }
    if (entry.total !== total || seq !== entry.chunks.length || entry.bytes + chunkBuf.length > MAX_WS_INBOUND_BYTES) {
      session.wsInChunks.delete(id)
      if (session.wsSockets.get(id) === sock) session.wsSockets.delete(id)
      sock.destroy()
      this.#sendJson(session, dc, { t: 'wsClose', id, code: 1009, reason: 'message-too-big' })
      return
    }
    entry.chunks.push(chunkBuf)
    entry.bytes += chunkBuf.length
    if (entry.chunks.length === entry.total) {
      session.wsInChunks.delete(id)
      sock.write(encodeRfc6455Frame(entry.binary ? 0x2 : 0x1, Buffer.concat(entry.chunks, entry.bytes), true))
    }
  }

  #handleDcBinaryMessage(session: DirectSession, dc: NdcDataChannel, buf: Buffer): void {
    if (!session.binaryEnabled) return
    const frame = decodeBinaryDataFrame(buf)
    if (frame === null) return
    if (frame.type === BIN_FRAME_REQ_CHUNK) {
      this.#handleReqChunk(session, frame.id, frame.payload)
      return
    }
    if (frame.type === BIN_FRAME_WS_FRAME) {
      this.#handleWsFrame(session, frame.id, frame.payload, frame.binary)
      return
    }
    if (frame.type === BIN_FRAME_WS_FRAME_CHUNK) {
      this.#handleWsFrameChunk(session, dc, frame.id, frame.seq, frame.total, frame.payload, frame.binary)
    }
  }

  async #handleDcMessage(session: DirectSession, dc: NdcDataChannel, text: string): Promise<void> {
    let msg: Record<string, unknown>
    try {
      msg = JSON.parse(text) as Record<string, unknown>
    } catch {
      return
    }
    const t = msg['t']
    if (t === 'hello') {
      const canBin =
        msg['v'] === BINARY_PROTOCOL_VERSION &&
        msg['binary'] === true &&
        typeof dc.sendMessageBinary === 'function'
      const ackSent = this.#sendJson(session, dc, { t: 'helloAck', v: BINARY_PROTOCOL_VERSION, binary: canBin, reqCancel: true })
      session.binaryEnabled = canBin && ackSent
      return
    }
    if (t === 'helloAck') {
      if (!session.helloSent) return
      session.binaryEnabled =
        msg['v'] === BINARY_PROTOCOL_VERSION &&
        msg['binary'] === true &&
        typeof dc.sendMessageBinary === 'function'
      return
    }
    if (t === 'ping') {
      this.#sendJson(session, dc, { t: 'pong', ts: msg['ts'] ?? Date.now() })
      return
    }
    if (t === 'req') {
      const id = String(msg['id'] ?? '')
      const reqPath = String(msg['path'] ?? '/')
      const method = String(msg['method'] ?? 'GET').toUpperCase()
      if (!id) return
      const inHeaders = (msg['headers'] && typeof msg['headers'] === 'object') ? (msg['headers'] as Record<string, unknown>) : {}
      const reqBody = typeof msg['bodyB64'] === 'string' && msg['bodyB64'].length > 0
        ? Buffer.from(msg['bodyB64'], 'base64')
        : null
      const proxyReq = this.#openUpstreamHttp(session, dc, id, reqPath, method, inHeaders, reqBody !== null ? reqBody.length : undefined)
      if (!proxyReq) return
      if (reqBody !== null) proxyReq.end(reqBody)
      else proxyReq.end()
      return
    }
    if (t === 'reqStart') {
      const id = String(msg['id'] ?? '')
      const reqPath = String(msg['path'] ?? '/')
      const method = String(msg['method'] ?? 'GET').toUpperCase()
      if (!id) return
      const inHeaders = (msg['headers'] && typeof msg['headers'] === 'object') ? (msg['headers'] as Record<string, unknown>) : {}
      const proxyReq = this.#openUpstreamHttp(session, dc, id, reqPath, method, inHeaders)
      if (proxyReq) session.reqInStreams.set(id, proxyReq)
      return
    }
    if (t === 'reqChunk') {
      const id = String(msg['id'] ?? '')
      if (typeof msg['dataB64'] !== 'string' || msg['dataB64'].length === 0) return
      this.#handleReqChunk(session, id, Buffer.from(msg['dataB64'], 'base64'))
      return
    }
    if (t === 'reqEnd') {
      const id = String(msg['id'] ?? '')
      const proxyReq = session.reqInStreams.get(id)
      if (!proxyReq) return
      session.reqInStreams.delete(id)
      if (!proxyReq.destroyed && !proxyReq.writableEnded) {
        try { proxyReq.end() } catch { /* ignore */ }
      }
      return
    }
    if (t === 'reqCancel') {
      const rawId = msg['id']
      if (typeof rawId !== 'string' || rawId.length === 0 || rawId.length > 255) return
      this.#cancelUpstreamHttp(session, rawId)
      return
    }

    if (t === 'wsOpen') {
      const id = String(msg['id'] ?? '')
      if (!id) return
      const safePath = sanitizeDirectPath(msg['path'] ?? '/')
      if (safePath === null || isHostedForbiddenPath(safePath, { isUpgrade: true })) {
        this.#blockedRequests += 1
        this.#sendJson(session, dc, { t: 'wsClose', id, code: 4403, reason: 'hosted-forbidden' })
        return
      }
      const targetPort = this.opts.getTargetPort()
      if (targetPort === null || !Number.isInteger(targetPort) || targetPort < 1) {
        this.#sendJson(session, dc, { t: 'wsClose', id, code: 1011, reason: 'upstream-unavailable' })
        return
      }
      this.#wsOpened += 1
      const wsKey = randomBytes(16).toString('base64')
      const upgradeHeaders: Record<string, string> = {
        host: `127.0.0.1:${targetPort}`,
        upgrade: 'websocket',
        connection: 'Upgrade',
        'sec-websocket-key': wsKey,
        'sec-websocket-version': '13',
        'x-zen-remote-via': 'gateway',
        'x-zen-remote-role': 'web',
        'x-zen-remote-device': session.deviceId,
      }
      if (session.authCookie) upgradeHeaders['cookie'] = session.authCookie
      let upgradeReq: http.ClientRequest
      try {
        upgradeReq = http.request({
          host: '127.0.0.1',
          port: targetPort,
          method: 'GET',
          path: safePath,
          headers: upgradeHeaders,
          agent: false,
        })
      } catch {
        this.#sendJson(session, dc, { t: 'wsClose', id, code: 1008, reason: 'upgrade-failed' })
        return
      }
      session.wsPendingReqs.set(id, upgradeReq)
      upgradeReq.once('upgrade', (_res, sock, head) => {
        if (session.wsPendingReqs.get(id) === upgradeReq) {
          session.wsPendingReqs.delete(id)
        }
        if (session.closed || session.dc !== dc) {
          sock.destroy()
          return
        }
        session.wsSockets.set(id, sock)
        session.pauseTargets.add(sock)
        const rxQueue = new ChunkedByteQueue()
        let fragOpcode: number | null = null
        let fragChunks: Buffer[] = []
        let fragBytes = 0
        let wsClosed = false
        const closeSocket = (code: number, reason: string): void => {
          if (wsClosed) return
          wsClosed = true
          rxQueue.clear()
          fragOpcode = null
          fragChunks = []
          fragBytes = 0
          session.pauseTargets.delete(sock)
          if (session.wsSockets.get(id) === sock) {
            session.wsSockets.delete(id)
            session.wsInChunks.delete(id)
          }
          sock.destroy()
          this.#sendJson(session, dc, { t: 'wsClose', id, code, reason })
        }
        const processData = (chunk: Buffer | string): void => {
          if (wsClosed) return
          if (session.closed || session.dc !== dc) {
            closeSocket(1000, '')
            return
          }
          const b = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
          rxQueue.push(b)
          for (;;) {
            const parsed = readNextRfc6455Frame(rxQueue, { maxPayloadBytes: MAX_WS_OUTBOUND_BYTES })
            if (parsed.status === 'incomplete') break
            if (parsed.status === 'oversize') {
              closeSocket(1009, 'message-too-big')
              return
            }
            const f = parsed.frame
            if (f.opcode === 0x8) {
              closeSocket(1000, '')
              return
            }
            if (f.opcode === 0x9) {
              sock.write(encodeRfc6455Frame(0x0a, f.payload, true))
              continue
            }
            if (f.opcode === 0x0a) continue
            if (f.opcode === 0x1 || f.opcode === 0x2) {
              if (f.fin) {
                fragOpcode = null
                fragChunks = []
                fragBytes = 0
                this.#sendWsFrame(session, dc, id, f.payload, f.opcode === 0x2)
              } else {
                fragOpcode = f.opcode
                fragChunks = [f.payload]
                fragBytes = f.payload.length
                if (fragBytes > MAX_WS_OUTBOUND_BYTES) {
                  closeSocket(1009, 'message-too-big')
                  return
                }
              }
            } else if (f.opcode === 0x0 && fragOpcode !== null) {
              fragBytes += f.payload.length
              if (fragBytes > MAX_WS_OUTBOUND_BYTES) {
                closeSocket(1009, 'message-too-big')
                return
              }
              fragChunks.push(f.payload)
              if (f.fin) {
                const full = Buffer.concat(fragChunks, fragBytes)
                const binary = fragOpcode === 0x2
                fragOpcode = null
                fragChunks = []
                fragBytes = 0
                this.#sendWsFrame(session, dc, id, full, binary)
              }
            }
            if (wsClosed) return
          }
        }
        this.#sendJson(session, dc, { t: 'wsOpenAck', id })
        sock.on('data', processData)
        sock.on('close', () => closeSocket(1000, ''))
        sock.on('error', () => closeSocket(1011, 'upstream-error'))
        if (head && head.length > 0) processData(head)
      })
      upgradeReq.once('response', (res) => {
        if (session.wsPendingReqs.get(id) !== upgradeReq) {
          res.resume()
          return
        }
        session.wsPendingReqs.delete(id)
        res.resume()
        upgradeReq.destroy()
        this.#sendJson(session, dc, { t: 'wsClose', id, code: 1008, reason: 'upgrade-failed' })
      })
      upgradeReq.once('error', () => {
        if (session.wsPendingReqs.get(id) !== upgradeReq) return
        session.wsPendingReqs.delete(id)
        this.#sendJson(session, dc, { t: 'wsClose', id, code: 1011, reason: 'upstream-error' })
      })
      upgradeReq.end()
      return
    }

    if (t === 'wsFrame') {
      const id = String(msg['id'] ?? '')
      const payload = typeof msg['dataB64'] === 'string' ? Buffer.from(msg['dataB64'], 'base64') : Buffer.alloc(0)
      this.#handleWsFrame(session, id, payload, msg['binary'] === true)
      return
    }

    if (t === 'wsFrameChunk') {
      const id = String(msg['id'] ?? '')
      const seq = Number(msg['seq'])
      const total = Number(msg['total'])
      const chunkBuf = typeof msg['dataB64'] === 'string' ? Buffer.from(msg['dataB64'], 'base64') : Buffer.alloc(0)
      this.#handleWsFrameChunk(session, dc, id, seq, total, chunkBuf, msg['binary'] === true)
      return
    }

    if (t === 'wsClose') {
      const id = String(msg['id'] ?? '')
      session.wsInChunks.delete(id)
      const pending = session.wsPendingReqs.get(id)
      if (pending) {
        session.wsPendingReqs.delete(id)
        try { pending.destroy() } catch { /* ignore */ }
      }
      const sock = session.wsSockets.get(id)
      if (sock) {
        session.wsSockets.delete(id)
        try { sock.write(encodeRfc6455Frame(0x8, Buffer.alloc(0), true)) } catch { /* ignore */ }
        sock.destroy()
      }
    }
  }
}
