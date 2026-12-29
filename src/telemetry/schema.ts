import { createHash } from 'node:crypto'
import { isPlainObject as isSharedPlainObject } from '../plain-object.js'

export const TELEMETRY_SCHEMA_VERSION = 1 as const
export const MAX_TELEMETRY_BATCH_EVENTS = 20
export const MAX_TELEMETRY_BATCH_BYTES = 16 * 1024

export const HEX_16_RE = /^[0-9a-f]{16}$/
export const PLUGIN_VERSION_RE = /^\d{1,3}\.\d{1,3}\.\d{1,3}(?:-[0-9a-zA-Z.-]{1,24})?$/
export const DSH_MINOR_RE = /^\d{1,3}\.\d{1,3}$/

export const TELEMETRY_PLATFORMS = ['darwin', 'linux', 'win32', 'other'] as const
export type TelemetryPlatform = (typeof TELEMETRY_PLATFORMS)[number]

export const TELEMETRY_ARCHS = ['arm64', 'x64', 'other'] as const
export type TelemetryArch = (typeof TELEMETRY_ARCHS)[number]

export const TELEMETRY_ROLES = ['host', 'client', 'peer'] as const
export type TelemetryRole = (typeof TELEMETRY_ROLES)[number]

export const TELEMETRY_GATEWAY_KINDS = ['official', 'self_hosted', 'none'] as const
export type TelemetryGatewayKind = (typeof TELEMETRY_GATEWAY_KINDS)[number]

export const TELEMETRY_INGRESS_MODES = ['off', 'caddy', 'external', 'cloudflared'] as const
export type TelemetryIngressMode = (typeof TELEMETRY_INGRESS_MODES)[number]

export const PAIRED_SERVERS_BUCKETS = ['0', '1', '2-3', '4+'] as const
export type PairedServersBucket = (typeof PAIRED_SERVERS_BUCKETS)[number]

export const SHARED_SESSIONS_BUCKETS = ['0', '1-5', '6-20', '21+'] as const
export type SharedSessionsBucket = (typeof SHARED_SESSIONS_BUCKETS)[number]

export const PEER_DEVICES_BUCKETS = ['0', '1', '2-3', '4+'] as const
export type PeerDevicesBucket = (typeof PEER_DEVICES_BUCKETS)[number]

export const TELEMETRY_SURFACES = ['web_wizard', 'cli_setup', 'cli_cmd'] as const
export type TelemetrySurface = (typeof TELEMETRY_SURFACES)[number]

export const TELEMETRY_SETUP_PATHS = [
  'official_oauth',
  'self_hosted_invite',
  'caddy',
  'cloudflared',
  'external',
  'lan',
  'desktop_pair',
] as const
export type TelemetrySetupPath = (typeof TELEMETRY_SETUP_PATHS)[number]

export const TELEMETRY_SETUP_STAGES = [
  'preflight_install',
  'preflight_start_dsh',
  'role_picked',
  'oauth_started',
  'oauth_completed',
  'invite_entered',
  'caddy_setup',
  'cf_setup',
  'verify_started',
  'verify_completed',
  'device_paired',
  'setup_completed',
] as const
export type TelemetrySetupStage = (typeof TELEMETRY_SETUP_STAGES)[number]

export const TELEMETRY_SETUP_OUTCOMES = ['enter', 'ok', 'fail', 'cancel'] as const
export type TelemetrySetupOutcome = (typeof TELEMETRY_SETUP_OUTCOMES)[number]

export const TELEMETRY_DURATION_BUCKETS = ['lt1s', '1-5s', '5-30s', '30-120s', 'gt120s'] as const
export type TelemetryDurationBucket = (typeof TELEMETRY_DURATION_BUCKETS)[number]

export const TELEMETRY_SUBSYSTEMS = [
  'setup_preflight',
  'oauth',
  'wizard_caddy',
  'wizard_cf',
  'wizard_verify',
  'client_claim',
  'peer_ws',
  'peer_punch',
  'peer_relay',
  'hosted_pwa',
  'hosted_webrtc',
  'intercept_shape',
  'plugin_bridge',
  'push',
  'share_export',
  'sw_cache',
] as const
export type TelemetrySubsystem = (typeof TELEMETRY_SUBSYSTEMS)[number]

export const TELEMETRY_ERROR_CODES = [
  'unknown',
  'timeout',
  'network_error',
  'gateway_unavailable',
  'probe_failed',
  'dns_failed',
  'tls_error',
  'auth_failed',
  'token_invalid',
  'token_revoked',
  'token_expired',
  'permission_denied',
  'rate_limited',
  'version_incompatible',
  'key_mismatch',
  'quota_exceeded',
  'oauth_denied',
  'oauth_expired',
  'oauth_canceled',
  'oauth_failed',
  'caddy_install_failed',
  'caddy_start_failed',
  'caddy_crash_loop',
  'cf_install_failed',
  'cf_start_failed',
  'cf_crash_loop',
  'claim_rejected',
  'claim_role_mismatch',
  'ws_handshake_failed',
  'ws_handshake_timeout',
  'ws_handshake_tls_error',
  'ws_handshake_auth_failed',
  'ws_handshake_protocol_error',
  'ws_handshake_network_error',
  'ws_keepalive_timeout',
  'ws_denied',
  'ws_clock_skew',
  'punch_timeout',
  'stun_probe_failed',
  'punch_zero_candidates',
  'punch_symmetric_mismatch',
  'punch_hello_timeout',
  'punch_ack_timeout',
  'udp_keepalive_timeout',
  'direct_demoted_rtt',
  'direct_demoted_path_lost',
  'direct_demoted_arq_stalled',
  'direct_lost',
  'relay_failed',
  'hosted_cert_failed',
  'hosted_grant_failed',
  'hosted_splice_failed',
  'hosted_local_reload_failed',
  'webrtc_failed',
  'webrtc_signal_failed',
  'webrtc_ice_timeout',
  'webrtc_ice_failed',
  'webrtc_dc_error',
  'webrtc_dc_closed',
  'webrtc_dc_disconnected',
  'shape_mismatch',
  'bridge_refused',
  'bridge_not_consented',
  'bridge_version_mismatch',
  'bridge_not_on_server',
  'bridge_route_denied',
  'bridge_offline',
  'push_failed',
  'share_export_failed',
  'upload_failed',
  'sw_cache_error',
  'dsh_not_running',
  'install_failed',
  'config_invalid',
] as const
export type TelemetryErrorCode = (typeof TELEMETRY_ERROR_CODES)[number]

export const TELEMETRY_METRIC_KEYS = [
  'peer_stun',
  'peer_punch',
  'hosted_webrtc',
  'peer_ws',
] as const
export type TelemetryMetricKey = (typeof TELEMETRY_METRIC_KEYS)[number]

export const TELEMETRY_METRIC_DIMENSIONS = {
  peer_stun: ['ok', 'partial', 'fail'],
  peer_punch: ['direct_lan', 'direct_p2p', 'fallback_relay'],
  hosted_webrtc: ['connected', 'failed'],
  peer_ws: ['connected', 'handshake_failed'],
} as const
export type TelemetryMetricDimension<K extends TelemetryMetricKey = TelemetryMetricKey> =
  (typeof TELEMETRY_METRIC_DIMENSIONS)[K][number]

export interface TelemetryMetricEvent {
  type: 'metric'
  metricKey: TelemetryMetricKey
  dimension: TelemetryMetricDimension
  count: number
  pluginVersion: string
  dshMinor: string
}

export interface TelemetryHeartbeatFlags {
  pushEnabled: boolean
  pushTurnEnd: boolean
  pushSummary: boolean
  pushTool: boolean
  autoShareNewSessions: boolean
  allowRemoteEnvironments: boolean
  hostedAutoApproveSameAccount: boolean
  hasPluginBridgeConsent: boolean
  hasMobilePaired: boolean
  hasDesktopClientPaired: boolean
}

export interface TelemetryHeartbeatBuckets {
  pairedServers: PairedServersBucket
  sharedSessions: SharedSessionsBucket
  peerDevices: PeerDevicesBucket
}

export interface TelemetryDailyCounters {
  mobileVisits: number
  shareImageExports: number
  remoteUploads: number
  pushesSent: number
  cliSetupRuns: number
  cliStatusRuns: number
}

export interface TelemetryHeartbeatEvent {
  type: 'heartbeat'
  pluginVersion: string
  dshMinor: string
  platform: TelemetryPlatform
  arch: TelemetryArch
  role: TelemetryRole
  gatewayKind: TelemetryGatewayKind
  ingressMode: TelemetryIngressMode
  flags: TelemetryHeartbeatFlags
  buckets: TelemetryHeartbeatBuckets
  dailyCounters: TelemetryDailyCounters
}

export interface TelemetrySetupStepEvent {
  type: 'setup_step'
  flowId: string
  surface: TelemetrySurface
  role: TelemetryRole
  path: TelemetrySetupPath
  stage: TelemetrySetupStage
  outcome: TelemetrySetupOutcome
  errorCode?: TelemetryErrorCode
  durationBucket?: TelemetryDurationBucket
}

export interface TelemetryErrorEvent {
  type: 'error'
  subsystem: TelemetrySubsystem
  errorCode: TelemetryErrorCode
  httpStatus?: number
  count: number
  pluginVersion: string
  dshMinor: string
  platform: TelemetryPlatform
  role: TelemetryRole
}

export type TelemetryEvent =
  | TelemetryHeartbeatEvent
  | TelemetrySetupStepEvent
  | TelemetryErrorEvent
  | TelemetryMetricEvent

export interface TelemetryBatch {
  schemaVersion: 1
  installHash: string
  events: TelemetryEvent[]
}

const FLAG_KEYS: readonly (keyof TelemetryHeartbeatFlags)[] = [
  'pushEnabled',
  'pushTurnEnd',
  'pushSummary',
  'pushTool',
  'autoShareNewSessions',
  'allowRemoteEnvironments',
  'hostedAutoApproveSameAccount',
  'hasPluginBridgeConsent',
  'hasMobilePaired',
  'hasDesktopClientPaired',
]

const COUNTER_KEYS: readonly (keyof TelemetryDailyCounters)[] = [
  'mobileVisits',
  'shareImageExports',
  'remoteUploads',
  'pushesSent',
  'cliSetupRuns',
  'cliStatusRuns',
]

function isStrictPlainObject(value: unknown): value is Record<string, unknown> {
  if (!isSharedPlainObject(value)) return false
  const proto = Object.getPrototypeOf(value)
  if (proto === null || proto === Object.prototype) return true
  return proto.constructor?.name === 'Object' && Object.getPrototypeOf(proto) === null
}

function hasAllowedKeys(
  obj: Record<string, unknown>,
  required: readonly string[],
  optional: readonly string[] = [],
): boolean {
  if (Object.getOwnPropertySymbols(obj).length > 0) return false
  const allowed = new Set([...required, ...optional])
  const ownKeys = Object.getOwnPropertyNames(obj)
  for (const k of ownKeys) {
    if (k === '__proto__' || k === 'constructor' || k === 'prototype') return false
    if (!allowed.has(k)) return false
  }
  for (const k of required) {
    if (!Object.prototype.hasOwnProperty.call(obj, k)) return false
  }
  return true
}

function isEnumValue<T extends string>(value: unknown, allowed: readonly T[]): value is T {
  return typeof value === 'string' && (allowed as readonly string[]).includes(value)
}

function isValidPluginVersion(value: unknown): value is string {
  return typeof value === 'string' && value.length <= 32 && PLUGIN_VERSION_RE.test(value)
}

function isValidDshMinor(value: unknown): value is string {
  return typeof value === 'string' && value.length <= 16 && (value === 'unknown' || DSH_MINOR_RE.test(value))
}

function isIntIn(value: unknown, min: number, max: number): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= min && value <= max
}

function parseHeartbeatEvent(raw: Record<string, unknown>): TelemetryHeartbeatEvent | null {
  if (!hasAllowedKeys(raw, [
    'type',
    'pluginVersion',
    'dshMinor',
    'platform',
    'arch',
    'role',
    'gatewayKind',
    'ingressMode',
    'flags',
    'buckets',
    'dailyCounters',
  ])) return null

  if (!isValidPluginVersion(raw.pluginVersion)) return null
  if (!isValidDshMinor(raw.dshMinor)) return null
  if (!isEnumValue(raw.platform, TELEMETRY_PLATFORMS)) return null
  if (!isEnumValue(raw.arch, TELEMETRY_ARCHS)) return null
  if (!isEnumValue(raw.role, TELEMETRY_ROLES)) return null
  if (!isEnumValue(raw.gatewayKind, TELEMETRY_GATEWAY_KINDS)) return null
  if (!isEnumValue(raw.ingressMode, TELEMETRY_INGRESS_MODES)) return null

  if (!isStrictPlainObject(raw.flags) || !hasAllowedKeys(raw.flags, FLAG_KEYS)) return null
  const flags = {} as TelemetryHeartbeatFlags
  for (const key of FLAG_KEYS) {
    const val = raw.flags[key]
    if (typeof val !== 'boolean') return null
    flags[key] = val
  }

  if (!isStrictPlainObject(raw.buckets) || !hasAllowedKeys(raw.buckets, ['pairedServers', 'sharedSessions', 'peerDevices'])) {
    return null
  }
  if (!isEnumValue(raw.buckets.pairedServers, PAIRED_SERVERS_BUCKETS)) return null
  if (!isEnumValue(raw.buckets.sharedSessions, SHARED_SESSIONS_BUCKETS)) return null
  if (!isEnumValue(raw.buckets.peerDevices, PEER_DEVICES_BUCKETS)) return null

  if (!isStrictPlainObject(raw.dailyCounters) || !hasAllowedKeys(raw.dailyCounters, COUNTER_KEYS)) return null
  const dailyCounters = {} as TelemetryDailyCounters
  for (const key of COUNTER_KEYS) {
    const val = raw.dailyCounters[key]
    if (!isIntIn(val, 0, 999)) return null
    dailyCounters[key] = val
  }

  return {
    type: 'heartbeat',
    pluginVersion: raw.pluginVersion,
    dshMinor: raw.dshMinor,
    platform: raw.platform,
    arch: raw.arch,
    role: raw.role,
    gatewayKind: raw.gatewayKind,
    ingressMode: raw.ingressMode,
    flags,
    buckets: {
      pairedServers: raw.buckets.pairedServers,
      sharedSessions: raw.buckets.sharedSessions,
      peerDevices: raw.buckets.peerDevices,
    },
    dailyCounters,
  }
}

function parseSetupStepEvent(raw: Record<string, unknown>): TelemetrySetupStepEvent | null {
  if (!hasAllowedKeys(
    raw,
    ['type', 'flowId', 'surface', 'role', 'path', 'stage', 'outcome'],
    ['errorCode', 'durationBucket'],
  )) return null

  if (typeof raw.flowId !== 'string' || !HEX_16_RE.test(raw.flowId)) return null
  if (!isEnumValue(raw.surface, TELEMETRY_SURFACES)) return null
  if (!isEnumValue(raw.role, TELEMETRY_ROLES)) return null
  if (!isEnumValue(raw.path, TELEMETRY_SETUP_PATHS)) return null
  if (!isEnumValue(raw.stage, TELEMETRY_SETUP_STAGES)) return null
  if (!isEnumValue(raw.outcome, TELEMETRY_SETUP_OUTCOMES)) return null

  let errorCode: TelemetryErrorCode | undefined
  if (Object.prototype.hasOwnProperty.call(raw, 'errorCode')) {
    if (!isEnumValue(raw.errorCode, TELEMETRY_ERROR_CODES)) return null
    errorCode = raw.errorCode
  }
  let durationBucket: TelemetryDurationBucket | undefined
  if (Object.prototype.hasOwnProperty.call(raw, 'durationBucket')) {
    if (!isEnumValue(raw.durationBucket, TELEMETRY_DURATION_BUCKETS)) return null
    durationBucket = raw.durationBucket
  }

  return {
    type: 'setup_step',
    flowId: raw.flowId,
    surface: raw.surface,
    role: raw.role,
    path: raw.path,
    stage: raw.stage,
    outcome: raw.outcome,
    ...(errorCode !== undefined ? { errorCode } : {}),
    ...(durationBucket !== undefined ? { durationBucket } : {}),
  }
}

function parseErrorEvent(raw: Record<string, unknown>): TelemetryErrorEvent | null {
  if (!hasAllowedKeys(
    raw,
    ['type', 'subsystem', 'errorCode', 'count', 'pluginVersion', 'dshMinor', 'platform', 'role'],
    ['httpStatus'],
  )) return null

  if (!isEnumValue(raw.subsystem, TELEMETRY_SUBSYSTEMS)) return null
  if (!isEnumValue(raw.errorCode, TELEMETRY_ERROR_CODES)) return null
  if (!isIntIn(raw.count, 1, 1000)) return null
  if (!isValidPluginVersion(raw.pluginVersion)) return null
  if (!isValidDshMinor(raw.dshMinor)) return null
  if (!isEnumValue(raw.platform, TELEMETRY_PLATFORMS)) return null
  if (!isEnumValue(raw.role, TELEMETRY_ROLES)) return null

  let httpStatus: number | undefined
  if (Object.prototype.hasOwnProperty.call(raw, 'httpStatus')) {
    if (!isIntIn(raw.httpStatus, 100, 599)) return null
    httpStatus = raw.httpStatus
  }

  return {
    type: 'error',
    subsystem: raw.subsystem,
    errorCode: raw.errorCode,
    ...(httpStatus !== undefined ? { httpStatus } : {}),
    count: raw.count,
    pluginVersion: raw.pluginVersion,
    dshMinor: raw.dshMinor,
    platform: raw.platform,
    role: raw.role,
  }
}

function parseMetricEvent(raw: Record<string, unknown>): TelemetryMetricEvent | null {
  if (!hasAllowedKeys(
    raw,
    ['type', 'metricKey', 'dimension', 'count', 'pluginVersion', 'dshMinor'],
  )) return null

  if (!isEnumValue(raw.metricKey, TELEMETRY_METRIC_KEYS)) return null
  const allowedDimensions = TELEMETRY_METRIC_DIMENSIONS[raw.metricKey] as readonly string[]
  if (!isEnumValue(raw.dimension, allowedDimensions)) return null
  if (!isIntIn(raw.count, 1, 1000)) return null
  if (!isValidPluginVersion(raw.pluginVersion)) return null
  if (!isValidDshMinor(raw.dshMinor)) return null

  return {
    type: 'metric',
    metricKey: raw.metricKey,
    dimension: raw.dimension as TelemetryMetricDimension,
    count: raw.count,
    pluginVersion: normalizePluginVersion(raw.pluginVersion),
    dshMinor: normalizeDshMinor(raw.dshMinor),
  }
}

export function parseTelemetryBatch(input: unknown): TelemetryBatch | null {
  if (!isStrictPlainObject(input)) return null
  if (!hasAllowedKeys(input, ['schemaVersion', 'installHash', 'events'])) return null
  if (input.schemaVersion !== TELEMETRY_SCHEMA_VERSION) return null
  if (typeof input.installHash !== 'string' || !HEX_16_RE.test(input.installHash)) return null
  if (!Array.isArray(input.events)) return null
  if (input.events.length < 1 || input.events.length > MAX_TELEMETRY_BATCH_EVENTS) return null

  const events: TelemetryEvent[] = []
  for (const item of input.events) {
    if (!isStrictPlainObject(item)) return null
    let parsed: TelemetryEvent | null = null
    if (item.type === 'heartbeat') parsed = parseHeartbeatEvent(item)
    else if (item.type === 'setup_step') parsed = parseSetupStepEvent(item)
    else if (item.type === 'error') parsed = parseErrorEvent(item)
    else if (item.type === 'metric') parsed = parseMetricEvent(item)
    if (parsed === null) return null
    events.push(parsed)
  }

  const normalized: TelemetryBatch = {
    schemaVersion: 1,
    installHash: input.installHash,
    events,
  }
  if (Buffer.byteLength(JSON.stringify(normalized), 'utf8') > MAX_TELEMETRY_BATCH_BYTES) return null
  return normalized
}

export function utcMonthKey(date: Date = new Date()): string {
  const year = date.getUTCFullYear()
  const month = String(date.getUTCMonth() + 1).padStart(2, '0')
  return `${year}-${month}`
}

export function utcDayKey(date: Date = new Date()): string {
  const year = date.getUTCFullYear()
  const month = String(date.getUTCMonth() + 1).padStart(2, '0')
  const day = String(date.getUTCDate()).padStart(2, '0')
  return `${year}-${month}-${day}`
}

export function computeInstallHash(salt: string, date: Date = new Date()): string {
  const ym = utcMonthKey(date)
  return createHash('sha256').update(`${salt}:${ym}`).digest('hex').slice(0, 16)
}

export function bucketCount(n: number, kind: 'sessions'): SharedSessionsBucket
export function bucketCount(n: number, kind?: 'small' | 'servers' | 'devices'): PairedServersBucket
export function bucketCount(
  n: number,
  kind: 'small' | 'servers' | 'devices' | 'sessions' = 'small',
): PairedServersBucket | SharedSessionsBucket {
  const safe = Number.isFinite(n) && n > 0 ? Math.floor(n) : 0
  if (kind === 'sessions') {
    if (safe === 0) return '0'
    if (safe <= 5) return '1-5'
    if (safe <= 20) return '6-20'
    return '21+'
  }
  if (safe === 0) return '0'
  if (safe === 1) return '1'
  if (safe <= 3) return '2-3'
  return '4+'
}

export function bucketDurationMs(ms: number): TelemetryDurationBucket {
  if (!Number.isFinite(ms) || ms < 1000) return 'lt1s'
  if (ms < 5000) return '1-5s'
  if (ms < 30_000) return '5-30s'
  if (ms < 120_000) return '30-120s'
  return 'gt120s'
}

export function normalizeDshMinor(raw: unknown): string {
  if (typeof raw !== 'string') return 'unknown'
  const cleaned = raw.trim().replace(/^v/i, '')
  const match = /^(\d{1,3})\.(\d{1,3})(?:[.\-+].*)?$/.exec(cleaned)
  if (match === null) return 'unknown'
  const minor = `${Number(match[1])}.${Number(match[2])}`
  return minor.length <= 16 && DSH_MINOR_RE.test(minor) ? minor : 'unknown'
}

export function normalizePluginVersion(raw: unknown): string {
  if (typeof raw !== 'string') return '0.0.0'
  const cleaned = raw.trim().replace(/^v/i, '').split('+')[0] ?? ''
  if (cleaned.length <= 32 && PLUGIN_VERSION_RE.test(cleaned)) return cleaned
  const match = /^(\d{1,3}\.\d{1,3}\.\d{1,3})(?:-([0-9a-zA-Z.-]{1,24}))?/.exec(cleaned)
  if (match !== null) {
    const candidate = match[2] !== undefined ? `${match[1]}-${match[2]}` : match[1]!
    if (candidate.length <= 32 && PLUGIN_VERSION_RE.test(candidate)) return candidate
  }
  return '0.0.0'
}

export function normalizePlatform(raw: string = process.platform): TelemetryPlatform {
  if (raw === 'darwin' || raw === 'linux' || raw === 'win32') return raw
  return 'other'
}

export function normalizeArch(raw: string = process.arch): TelemetryArch {
  if (raw === 'arm64' || raw === 'x64') return raw
  return 'other'
}

export function clampCounter(n: number, min = 0, max = 999): number {
  if (!Number.isFinite(n)) return min
  return Math.min(max, Math.max(min, Math.trunc(n)))
}
