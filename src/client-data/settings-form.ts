import { RESTART_FIELDS } from '../restart-fields.ts'
import { isPlainObject } from '../plain-object.ts'
import {
  parseCompatPolicyBundle,
  type AdapterCompatWindowPolicy,
  type CompatPolicyBundle,
} from '../compat-policy.ts'
import {
  derivePluginBridgeStatuses,
  parseLocalPlugins,
  type LocalPluginInfo,
  type PluginBridgeStatusView,
} from './plugin-bridge.ts'
import { isValidWorkspaceRootSyntax } from './remote-path.ts'
import {
  classifyRelayQuotaState,
  parseRelayQuotaState,
  safeQuotaActionHref,
  type RelayQuotaState,
} from '../peer/version-sync.ts'
import type { HostedPwaGuidance, HostedPwaTunnelMode } from '../hosted-pwa/guidance-types.ts'
export type { HostedPwaGuidance, HostedPwaTunnelMode, LocalPluginInfo }

export type ConfigSource = 'env' | 'row' | 'file' | 'default'

export interface AdminDevice {
  id: string
  name: string
  role: 'web' | 'desktop-client'
  kind: 'auto' | 'phone' | 'desktop'
  createdAt: number
  lastSeen: number
  ua?: string
  hasPush: boolean
  pushEnabled?: boolean
}

export interface AdminPairing {
  code: string
  expiresAt: number
  role: 'web' | 'desktop-client'
}

export interface HostedPendingApproval {
  id: string
  name: string
  ua: string
  ip: string
  createdAt: number
  expiresAt: number
}

export interface GatewayHostedStatus {
  enabled: boolean
  mode?: HostedPwaTunnelMode
  port?: number | null
  maxConns?: number
  activeConns?: number
  certLoaded?: boolean
  ready?: boolean
  networkId?: string | null
  routeId?: string | null
  fqdn?: string | null
  publicUrl?: string | null
  autoApproveSameAccount?: boolean
  pendingApprovals?: HostedPendingApproval[]
}

export interface GatewayStatus {
  state?: string
  port?: number
  target?: string
  devices?: AdminDevice[]
  pairing?: AdminPairing | null
  pushSubscriptions?: number
  vapidSubject?: string
  vapidSubjectStatus?: VapidSubjectStatus
  hosted?: GatewayHostedStatus | null
}

export type VapidSubjectStatus = 'configured' | 'oauth-auto' | 'hosted-fallback' | 'missing'

const VAPID_DOMAIN_LABEL = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?$/
const VAPID_MAILTO_LOCAL = /^[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]+$/
const VAPID_NON_ROUTABLE_TLDS = new Set(['localhost', 'local', 'invalid', 'example'])

function isRoutableVapidHost(value: string): boolean {
  if (value.length === 0 || value.length > 253) return false
  const host = value.toLowerCase()
  if (host === 'localhost' || host.endsWith('.localhost')) return false
  const labels = host.split('.')
  if (labels.length < 2) return false
  for (const label of labels) {
    if (!VAPID_DOMAIN_LABEL.test(label)) return false
  }
  const tld = labels[labels.length - 1] as string
  if (/^\d+$/.test(tld)) return false
  return !VAPID_NON_ROUTABLE_TLDS.has(tld)
}

/** Client-side mirror of the host/gateway RFC 8292 contact check
 * (`src/config.ts`, `lan-gate-server.cjs`): a routable `mailto:` or
 * `https://` subject, rejecting empty/whitespace values, single-label hosts,
 * `localhost`/`*.localhost`, `*.local`, `*.invalid`, `*.example`, IP literals
 * and malformed URLs. `localhost` is judged on the host segment only. */
export function isRoutableVapidSubject(value: unknown): boolean {
  if (typeof value !== 'string' || value === '') return false
  if (/[\s\u0000-\u001f\u007f]/.test(value)) return false
  if (value.startsWith('mailto:')) {
    const address = value.slice('mailto:'.length)
    const at = address.indexOf('@')
    if (at <= 0 || at !== address.lastIndexOf('@') || at === address.length - 1) return false
    const local = address.slice(0, at)
    const host = address.slice(at + 1)
    if (!VAPID_MAILTO_LOCAL.test(local)) return false
    if (local.startsWith('.') || local.endsWith('.') || local.includes('..')) return false
    return isRoutableVapidHost(host)
  }
  if (value.startsWith('https://')) {
    let parsed: URL
    try {
      parsed = new URL(value)
    } catch {
      return false
    }
    if (parsed.protocol !== 'https:') return false
    if (parsed.username !== '' || parsed.password !== '') return false
    return isRoutableVapidHost(parsed.hostname)
  }
  return false
}

function vapidSubjectStatusOf(value: unknown): VapidSubjectStatus | undefined {
  return value === 'configured' || value === 'oauth-auto' || value === 'hosted-fallback' || value === 'missing'
    ? value
    : undefined
}

export interface AdminStatusBody {
  ok?: boolean
  gateway?: GatewayStatus | null
  gatewayReachable?: boolean
  gatewayStatus?: number | null
  config?: {
    values?: Record<string, unknown>
    sources?: Record<string, string>
  }
  vapidSubjectStatus?: VapidSubjectStatus
  vapidSubject?: string
  ingressMode?: unknown
  viaGateway?: boolean
  peerOverview?: {
    gatewayState: string
    networkId?: string
    networkName?: string
    peerCount: number
    directCount: number
    relayCount: number
    mountedCount: number
  }
  dshVersion?: string
  localPlugins?: readonly LocalPluginInfo[]
  compatPolicy?: CompatPolicyBundle
  remoteEnvironmentsSupported?: boolean
  hostedGuidance?: HostedPwaGuidance | null
}

export const ADMIN_STATUS_ROUTE = '/_dsh/zen-remote/admin/status'
export const ADMIN_PAIR_ROUTE = '/_dsh/zen-remote/admin/pair'
export const ADMIN_ACTION_ROUTE = '/_dsh/zen-remote/admin/action'
export const ADMIN_PUSH_TEST_ROUTE = '/_dsh/zen-remote/admin/push-test'
export const ADMIN_PLUGIN_BRIDGE_ROUTE = '/_dsh/zen-remote/admin/plugin-bridge'
export const ADMIN_HOSTED_TICKET_ROUTE = '/_dsh/zen-remote/admin/hosted-ticket'

export const CLIENT_CLAIM_ROUTE = '/_dsh/zen-remote/client/claim'
export const CLIENT_STATUS_ROUTE = '/_dsh/zen-remote/client/status'
export const CLIENT_RECONNECT_ROUTE = '/_dsh/zen-remote/client/reconnect'
export const CLIENT_UNPAIR_ROUTE = '/_dsh/zen-remote/client/unpair'
export const CLIENT_DEBUG_REPORT_ROUTE = '/_dsh/zen-remote/client/debug-report'
export const CLIENT_TELEMETRY_PREVIEW_ROUTE = '/_dsh/zen-remote/client/telemetry-preview'
export const CLIENT_TELEMETRY_ACK_ROUTE = '/_dsh/zen-remote/client/telemetry-ack'
export const CLIENT_TELEMETRY_STEP_ROUTE = '/_dsh/zen-remote/client/telemetry-step'

export interface TelemetryPreviewPayloadItem {
  sentAt: number
  endpoint: string
  outcome?: 'ok' | 'http_error' | 'network_error'
  httpStatus?: number
  batch: Record<string, unknown>
}

export interface TelemetryPreviewBody {
  ok?: boolean
  enabled?: boolean
  effectiveEnabled?: boolean
  optedOut?: boolean
  prompted?: boolean
  envDisabled?: boolean
  envDisabledReason?: string
  endpoint?: string | null
  installHashPreview?: string
  recentPayloads?: TelemetryPreviewPayloadItem[]
  pendingCount?: number
  nextSampleBatch?: Record<string, unknown> | null
  persisted?: boolean
  applied?: boolean
}

export const CLIENT_PEER_STATUS_ROUTE = '/_dsh/zen-remote/client/peer/status'
export const CLIENT_PEER_JOIN_ROUTE = '/_dsh/zen-remote/client/peer/join'
export const CLIENT_PEER_PAIRING_ROUTE = '/_dsh/zen-remote/client/peer/pairing'
export const CLIENT_PEER_LEAVE_ROUTE = '/_dsh/zen-remote/client/peer/leave'
export const CLIENT_PEER_TOGGLE_MOUNT_ROUTE = '/_dsh/zen-remote/client/peer/toggle-mount'
export const CLIENT_PEER_TRUST_ROUTE = '/_dsh/zen-remote/client/peer/trust'
export const CLIENT_PEER_REPROBE_ROUTE = '/_dsh/zen-remote/client/peer/reprobe'
export const CLIENT_PEER_DISMISS_REVOKED_ROUTE = '/_dsh/zen-remote/client/peer/dismiss-revoked'

export const MAX_PAIRED_SERVERS = 8

export const CLIENT_CONFIG_ROUTE = '/_dsh/mobile-nav/client-config'

export interface ClientConfigBody {
  role?: unknown
  turnFoldDesktop?: boolean
  keyboardLiftRatio?: number
  keyboardLiftMaxPx?: number
  keyboardSafetyPadPx?: number
}

export const DEVICE_TOKEN_FIELD = 'deviceToken'

/**
 * The `GET /_dsh/zen-remote/client/status` body, exactly as
 * src/client-routes.ts answers it: `serverUrl` is present only once a token
 * exists (the unpaired answer is `{ state: 'unpaired' }` alone). The token
 * itself never rides any status response. The T43 diagnostics fields ride
 * only on a failed live connect of a wired relay client; `intercept` (T23b)
 * and `compat` (T42) are rendered only when the body carries them — earlier
 * servers answer neither.
 */
export interface ClientStatusBody {
  /** The probe vocabulary (`connected` / `unreachable` / `revoked` /
   * `unexpected`), the row's two own answers (`unpaired` / `invalid-url`),
   * the relay verdicts (`revoked` / `incompatible`) — and, since the
   * relay-wired route reports the relay client's own state verbatim, the
   * `online` / `offline` words too ({@link deriveClientStatusView} maps
   * them; T55). */
  state?: string
  serverUrl?: string
  serverName?: unknown
  nextRetryAt?: unknown
  lastError?: unknown
  /**
   * The SERVER's record of THIS device's name (T59, presence-gated like the
   * diagnostics fields — older servers answer without it). The settings page
   * follows it into the row while the user is not editing the field.
   */
  deviceName?: unknown
  /** T23b request-interceptor diagnostics (provisional shape; presence-gated). */
  intercept?: unknown
  /** T42 relay compat diagnostics: `{ identical: string[], different:
   * string[], unavailable: string[], incompatibleCalls: { time: number,
   * endpoint: string, code: string }[] }` (presence-gated). */
  compat?: unknown
  /** PB-2: the per-plugin bridge verdicts (`BridgeStatus[]` verbatim,
   * presence-gated — older servers answer without it). */
  pluginBridge?: unknown
  /** PB-4: the plugin-route interception's diagnostics (presence-gated —
   * a host role or a refused install may still answer it; a server without
   * the field never does). */
  pluginRouteIntercept?: unknown
  /** RD-6: the upload-redirect service probe (presence-gated — an older
   * plugin answers without it). */
  serviceProbe?: unknown
  /** MS-6: the pool list, one row per paired server (`poolStatusBodyOf`'s
   * `servers`), presence-gated like every diagnostic field — a pre-MS-5
   * server (or the row-probe fallback) answers without it. */
  servers?: unknown
  maxServers?: unknown
  dshVersion?: unknown
  localDshVersion?: unknown
  localPlugins?: unknown
  compatPolicy?: unknown
}

export interface ClientDiagFailureView {
  time: number
  method: string
  code: string
}

export interface ClientInterceptView {
  installed: boolean
  reasons: string[]
  recentFailures: ClientDiagFailureView[]
}

export interface ClientCompatView {
  mismatchedGroups: string[]
  recentCalls: ClientDiagFailureView[]
}

export interface ClientServerView {
  entryId: string
  serverId: string
  serverUrl: string
  serverName: string
  displayName: string
  state: ClientConnectionView['state']
  nextRetryAt: number | undefined
  lastError: string
  compat: ClientCompatView | undefined
  pluginBridge: PluginBridgeStatusView[]
  dshVersion?: string
}

export interface ClientConnectionView {
  state: 'unpaired' | 'connected' | 'revoked' | 'unreachable' | 'unexpected' | 'invalid-url' | 'incompatible'
  serverUrl: string
  serverName: string
  /** Verbatim from the body when it carried a finite number; the countdown
   * math happens at render time against the live clock. */
  nextRetryAt: number | undefined
  lastError: string
  deviceName: string
  intercept: ClientInterceptView | undefined
  compat: ClientCompatView | undefined
  pluginBridge: PluginBridgeStatusView[] | undefined
  pluginRouteIntercept: { installed: boolean; reasons: string[] } | undefined
  uploadProbe: Readonly<Record<string, unknown>> | undefined
  servers: readonly ClientServerView[]
  maxServers: number
  limitReached: boolean
  dshVersion?: string
  localDshVersion?: string
  localPlugins?: readonly LocalPluginInfo[]
  compatPolicy?: CompatPolicyBundle
}

const CLIENT_STATES: readonly ClientConnectionView['state'][] = ['unpaired', 'connected', 'revoked', 'unreachable', 'unexpected', 'invalid-url', 'incompatible']

const WIRE_STATE_ALIASES: Readonly<Record<string, ClientConnectionView['state']>> = {
  online: 'connected',
  offline: 'unreachable',
}

function clientStateOf(raw: unknown): ClientConnectionView['state'] {
  const word = typeof raw === 'string' ? raw : ''
  return CLIENT_STATES.includes(word as ClientConnectionView['state'])
    ? word as ClientConnectionView['state']
    : WIRE_STATE_ALIASES[word] ?? 'unpaired'
}

function finiteOrUndefined(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

function deriveClientServerView(
  value: unknown,
  adapterPolicies?: Readonly<Record<string, AdapterCompatWindowPolicy>>,
): ClientServerView | undefined {
  const record = asRecord(value)
  const entryId = asStringSet(record.entryId)
  if (entryId === '') return undefined
  const dshVersion = asStringSet(record.dshVersion)
  return {
    entryId,
    serverId: asStringSet(record.serverId),
    serverUrl: asStringSet(record.serverUrl),
    serverName: asStringSet(record.serverName),
    displayName: asStringSet(record.displayName),
    state: clientStateOf(record.state),
    nextRetryAt: finiteOrUndefined(record.nextRetryAt),
    lastError: asStringSet(record.lastError),
    compat: deriveCompatView(record.compat),
    pluginBridge: derivePluginBridgeStatuses(record.pluginBridge, adapterPolicies),
    ...(dshVersion !== '' ? { dshVersion } : {}),
  }
}

function stringListOf(value: unknown, cap: number): string[] {
  if (!Array.isArray(value)) return []
  return value.filter((entry): entry is string => typeof entry === 'string').slice(0, cap)
}

/**
 * The MOST RECENT 10 diagnostics failure rows out of an array-shaped value
 * (the rings are oldest-first, so the tail is the fresh end). Both wire
 * dialects render: the T42 compat ring stamps epoch-millisecond numbers
 * under `endpoint`, the T23b interceptor ring ISO strings under the same
 * key — times parse leniently either way, and an unparseable value renders
 * as 0 rather than dropping the row.
 */
function failureListOf(value: unknown): ClientDiagFailureView[] {
  if (!Array.isArray(value)) return []
  const rows: ClientDiagFailureView[] = []
  for (const entry of value.slice(-10)) {
    const record = asRecord(entry)
    let time = 0
    if (typeof record.time === 'number' && Number.isFinite(record.time)) time = record.time
    else if (typeof record.time === 'string') {
      const parsed = Date.parse(record.time)
      if (Number.isFinite(parsed)) time = parsed
    }
    rows.push({
      time,
      method: asStringSet(record.method ?? record.endpoint),
      code: asStringSet(record.code),
    })
  }
  return rows
}

function deriveInterceptView(value: unknown): ClientInterceptView | undefined {
  if (value === undefined || value === null) return undefined
  const record = asRecord(value)
  return {
    installed: record.installed === true,
    reasons: stringListOf(record.reasons, 20),
    recentFailures: failureListOf(record.recentFailures),
  }
}

function derivePluginRouteInterceptView(value: unknown): { installed: boolean; reasons: string[] } | undefined {
  if (value === undefined || value === null) return undefined
  const record = asRecord(value)
  return {
    installed: record.installed === true,
    reasons: stringListOf(record.reasons, 20),
  }
}

function deriveCompatView(value: unknown): ClientCompatView | undefined {
  if (value === undefined || value === null) return undefined
  const record = asRecord(value)
  return {
    mismatchedGroups: stringListOf(record.different, 20),
    recentCalls: failureListOf(record.incompatibleCalls),
  }
}

export function deriveClientStatusView(body: ClientStatusBody): ClientConnectionView {
  const safe = body !== null && typeof body === 'object' ? body : {}
  const state = clientStateOf(safe.state)
  const compatPolicy = safe.compatPolicy !== undefined && isPlainObject(safe.compatPolicy)
    ? parseCompatPolicyBundle(safe.compatPolicy)
    : undefined
  const adapterPolicies = compatPolicy?.adapters
  const servers = (Array.isArray(safe.servers) ? safe.servers : [])
    .map((row) => deriveClientServerView(row, adapterPolicies))
    .filter((row): row is ClientServerView => row !== undefined)
  const maxServersRaw = finiteOrUndefined(safe.maxServers)
  const maxServers = maxServersRaw !== undefined && maxServersRaw >= 1 ? maxServersRaw : MAX_PAIRED_SERVERS
  const dshVersion = typeof safe.dshVersion === 'string' && safe.dshVersion !== '' ? safe.dshVersion : undefined
  const localDshVersion = typeof safe.localDshVersion === 'string' && safe.localDshVersion !== '' ? safe.localDshVersion : undefined
  const localPlugins = parseLocalPlugins(safe.localPlugins)
  return {
    state,
    serverUrl: typeof safe.serverUrl === 'string' ? safe.serverUrl : '',
    serverName: typeof safe.serverName === 'string' ? safe.serverName : '',
    nextRetryAt: finiteOrUndefined(safe.nextRetryAt),
    lastError: typeof safe.lastError === 'string' ? safe.lastError : '',
    deviceName: typeof safe.deviceName === 'string' ? safe.deviceName : '',
    intercept: deriveInterceptView(safe.intercept),
    compat: deriveCompatView(safe.compat),
    pluginBridge: derivePluginBridgeStatuses(safe.pluginBridge, adapterPolicies),
    pluginRouteIntercept: derivePluginRouteInterceptView(safe.pluginRouteIntercept),
    uploadProbe: safe.serviceProbe !== null && typeof safe.serviceProbe === 'object'
      ? Object.freeze({ ...(safe.serviceProbe as Record<string, unknown>) })
      : undefined,
    servers,
    maxServers,
    limitReached: servers.length >= maxServers,
    ...(dshVersion !== undefined ? { dshVersion } : {}),
    ...(localDshVersion !== undefined ? { localDshVersion } : {}),
    ...(localPlugins !== undefined ? { localPlugins } : {}),
    ...(compatPolicy !== undefined ? { compatPolicy } : {}),
  }
}

/**
 * The peer/status body's sync-readiness counts (PS-3a). Additive and optional —
 * an older body without the block stays `undefined`; invalid counts degrade
 * field-by-field to `undefined`.
 */
export interface PeerSyncReadinessView {
  readyCount?: number | undefined
  mountedCandidateCount?: number | undefined
  candidateCount?: number | undefined
  ignoredCount?: number | undefined
  mismatchCount?: number | undefined
}

export interface PeerStatusView {
  configured: boolean
  nodeId: string
  gatewayState: string
  identityError?: string | undefined
  deniedReason?: string | undefined
  clockSkew?: boolean | undefined
  pauseReason?: 'member' | 'quota' | undefined
  relayQuotaExhausted?: boolean | undefined
  relayQuotaState?: RelayQuotaState | undefined
  networkId: string | undefined
  networkName?: string | undefined
  gatewayOrigin: string | undefined
  relayRoute?: string
  preferredRelayId?: string | null
  natType?: string
  relayEdgeProbes?: Array<{
    relayId: string
    name?: string
    rttMs: number | null
    p50Ms?: number
    rttvarMs?: number
    lossRate?: number
    scoreMs?: number
    vantageMismatch?: boolean
    stickyPenaltyMs?: number
    ejected?: boolean
  }>
  maxPeers: number | undefined
  /** This machine's EFFECTIVE remote-mount cap, verbatim from the
   * body when it carried a safe integer in the config's own 1..64 band.
   * `undefined` on an older body — or a fractional/out-of-band
   * one — means UNKNOWN, never derived from `maxPeers - 1` (which would paper
   * over a local explicit cap the old answer simply did not carry) and never
   * the settings constant either. */
  maxServers: number | undefined
  /** This machine's actual mounted remotes — the body's count when it
   * carried a non-negative safe integer, otherwise the explicit `mounted`
   * flags of the rows, and only when EVERY row carries one (a
   * list with missing/ambiguous flags stays unknown instead of reading its
   * unknowns as unmounted; an explicit empty list is a real zero). Never the
   * discovered-online rows and never the network's occupied seats. */
  mountedCount: number | undefined
  /** `mountedCount >= maxServers` once BOTH facts are known (an
   * over-cap stock after a downscale reads `true`); `undefined` while the
   * cap is unknown — `false` would claim room that may not exist. */
  limitReached: boolean | undefined
  peers: PeerStatusDeviceView[]
  directCapMs: number | undefined
  /** The sync-readiness block (the third light's data). `undefined`
   * on an older body — never guessed from the peers rows. */
  sync: PeerSyncReadinessView | undefined
  revokedNotice?: PeerRevokedNoticeView | undefined
  versionSync?: PeerVersionSyncView | undefined
  joinedOfficialViaInvite?: boolean | undefined
}

export interface PeerVersionSyncView {
  pluginVersion: string
  gatewayVersion: string | null
  recommendedGatewayVersion: string
  wireCompatLevel: number
  gatewayOutdated: boolean
  pluginOutdated: boolean
  newerPluginVersion: string | null
  inferredLegacyGateway: boolean
  gatewayConsoleUrl: string | null
}

export interface PeerRevokedNoticeView {
  deviceName: string
  gatewayHost: string
  networkId: string
  reason: string
  revokedAt: number
}

export interface PeerStatusDeviceView {
  nodeId: string
  name: string
  mounted: boolean
  path: PeerDevicePathView
  rttMs: number | null
  /** The smoothed UDP measurement while a peer is (or was) direct-ready —
   *  null before the first sample. Rides the demoted note. */
  directRttMs: number | null
  directDemoted: boolean
  /** Why it was demoted; null when not demoted or on an older host. Only
   *  `rtt-cap` (or null with directDemoted) reads as "over the cap". */
  directDemoteReason: PeerDirectDemoteReasonView | null
}

export type PeerDirectDemoteReasonView = 'rtt-cap' | 'path-lost' | 'peer-relay'

const PEER_DIRECT_DEMOTE_REASONS: readonly string[] = ['rtt-cap', 'path-lost', 'peer-relay']

export function isRttCapDemotion(device: Pick<PeerStatusDeviceView, 'directDemoted' | 'directRttMs' | 'directDemoteReason'>): boolean {
  return device.directDemoted && device.directRttMs !== null &&
    (device.directDemoteReason === null || device.directDemoteReason === 'rtt-cap')
}

export type PeerDevicePathView = 'lan' | 'p2p' | 'relay' | 'mismatch' | 'offline'

const PEER_VIEW_PATHS: readonly PeerDevicePathView[] = ['lan', 'p2p', 'relay', 'mismatch', 'offline']

function peerViewPathOf(raw: unknown): PeerDevicePathView {
  const word = typeof raw === 'string' ? raw : ''
  return PEER_VIEW_PATHS.includes(word as PeerDevicePathView) ? (word as PeerDevicePathView) : 'offline'
}

export function derivePeerStatusView(body: unknown): PeerStatusView {
  const safe = asRecord(body)
  const peers = (Array.isArray(safe.peers) ? safe.peers : [])
    .map((row): PeerStatusDeviceView | undefined => {
      const record = asRecord(row)
      const nodeId = asStringSet(record.nodeId)
      if (nodeId === '') return undefined
      return {
        nodeId,
        name: asStringSet(record.name),
        mounted: record.mounted === true,
        path: peerViewPathOf(record.path),
        rttMs: typeof record.rttMs === 'number' && Number.isFinite(record.rttMs) ? record.rttMs : null,
        directRttMs: typeof record.directRttMs === 'number' && Number.isFinite(record.directRttMs) && record.directRttMs >= 0 ? record.directRttMs : null,
        directDemoted: record.directDemoted === true,
        directDemoteReason: record.directDemoted === true && typeof record.directDemoteReason === 'string' &&
          PEER_DIRECT_DEMOTE_REASONS.includes(record.directDemoteReason)
          ? record.directDemoteReason as PeerDirectDemoteReasonView
          : null,
      }
    })
    .filter((row): row is PeerStatusDeviceView => row !== undefined)
  const maxPeers = finiteOrUndefined(safe.maxPeers)
  const directCapMs = typeof safe.directCapMs === 'number' && Number.isSafeInteger(safe.directCapMs) && safe.directCapMs >= 0
    ? safe.directCapMs
    : undefined
  // The capacity facts count DEVICES — safe integers only. A
  // fractional cap (1.5) or a 65th slot is protocol junk and stays UNKNOWN,
  // never rounded or clamped into a plausible-looking lie; the cap mirrors
  // the config's own 1..64 band (the pool clamps the gateway's word to the
  // same band), while the count stays unclamped so an over-cap stock after a
  // downscale remains visible. maxPeers keeps its raw finite-number gate.
  const maxServersRaw = safe.maxServers
  const maxServers = typeof maxServersRaw === 'number' && Number.isSafeInteger(maxServersRaw) && maxServersRaw >= 1 && maxServersRaw <= 64
    ? maxServersRaw
    : undefined
  // The row fallback counts ONLY a list that is explicitly
  // countable — every row a record carrying a boolean `mounted`. A list with
  // missing or ambiguous flags must not read its unknowns as unmounted (a
  // pre-fix derivation reported "0 mounts" for exactly those bodies); no
  // list at all has nothing to count. An explicit empty list is a real zero.
  const hasList = Array.isArray(safe.peers)
  const rawRows = hasList ? (safe.peers as unknown[]) : []
  const listCountable = hasList && rawRows.every((row) => {
    const record = row !== null && typeof row === 'object' && !Array.isArray(row) ? (row as Record<string, unknown>) : undefined
    return record !== undefined && typeof record.mounted === 'boolean'
  })
  const mountedRaw = safe.mountedCount
  const mountedCount = typeof mountedRaw === 'number' && Number.isSafeInteger(mountedRaw) && mountedRaw >= 0
    ? mountedRaw
    : listCountable
      ? rawRows.filter((row) => (row as Record<string, unknown>).mounted === true).length
      : undefined
  // PS-3a: the sync counts degrade field-by-field — an absent block (an
  // older body, a plain-client 503 JSON) stays undefined; only finite
  // non-negative safe integers pass.
  const syncRaw = safe.sync !== null && typeof safe.sync === 'object' && !Array.isArray(safe.sync)
    ? (safe.sync as Record<string, unknown>)
    : undefined
  const syncCount = (value: unknown): number | undefined =>
    typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined
  const sync = syncRaw === undefined
    ? undefined
    : {
      readyCount: syncCount(syncRaw.readyCount),
      mountedCandidateCount: syncCount(syncRaw.mountedCandidateCount),
      candidateCount: syncCount(syncRaw.candidateCount),
      ignoredCount: syncCount(syncRaw.ignoredCount),
      mismatchCount: syncCount(syncRaw.mismatchCount),
    }
  const noticeRaw = safe.revokedNotice !== null && typeof safe.revokedNotice === 'object' && !Array.isArray(safe.revokedNotice)
    ? (safe.revokedNotice as Record<string, unknown>)
    : undefined
  const noticeDeviceName = noticeRaw !== undefined ? asStringSet(noticeRaw.deviceName) : ''
  const noticeRevokedAt = noticeRaw !== undefined ? noticeRaw.revokedAt : undefined
  const revokedNotice: PeerRevokedNoticeView | undefined =
    noticeRaw !== undefined &&
    noticeDeviceName !== '' &&
    typeof noticeRevokedAt === 'number' &&
    Number.isFinite(noticeRevokedAt) &&
    noticeRevokedAt >= 0
      ? {
          deviceName: noticeDeviceName,
          gatewayHost: asStringSet(noticeRaw.gatewayHost),
          networkId: asStringSet(noticeRaw.networkId),
          reason: asStringSet(noticeRaw.reason),
          revokedAt: noticeRevokedAt,
        }
      : undefined
  const vsRaw = safe.versionSync !== null && typeof safe.versionSync === 'object' && !Array.isArray(safe.versionSync)
    ? (safe.versionSync as Record<string, unknown>)
    : undefined
  const nullableStr = (v: unknown): string | null | undefined =>
    v === null ? null : typeof v === 'string' ? v : undefined
  const parseConsoleUrl = (v: unknown): string | null => {
    if (typeof v !== 'string' || v.trim() === '') return null
    try {
      const parsed = new URL(v.trim())
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null
      return parsed.origin
    } catch {
      return null
    }
  }
  let versionSync: PeerVersionSyncView | undefined
  if (
    vsRaw !== undefined &&
    typeof vsRaw.pluginVersion === 'string' &&
    typeof vsRaw.recommendedGatewayVersion === 'string' &&
    typeof vsRaw.wireCompatLevel === 'number' &&
    Number.isSafeInteger(vsRaw.wireCompatLevel) &&
    typeof vsRaw.gatewayOutdated === 'boolean' &&
    typeof vsRaw.pluginOutdated === 'boolean' &&
    typeof vsRaw.inferredLegacyGateway === 'boolean'
  ) {
    const gatewayVersion = nullableStr(vsRaw.gatewayVersion)
    const newerPluginVersion = nullableStr(vsRaw.newerPluginVersion)
    if (gatewayVersion !== undefined && newerPluginVersion !== undefined) {
      versionSync = {
        pluginVersion: vsRaw.pluginVersion,
        gatewayVersion,
        recommendedGatewayVersion: vsRaw.recommendedGatewayVersion,
        wireCompatLevel: vsRaw.wireCompatLevel,
        gatewayOutdated: vsRaw.gatewayOutdated,
        pluginOutdated: vsRaw.pluginOutdated,
        newerPluginVersion,
        inferredLegacyGateway: vsRaw.inferredLegacyGateway,
        gatewayConsoleUrl: parseConsoleUrl(vsRaw.gatewayConsoleUrl),
      }
    }
  }
  const relayRoute = asStringSet(safe.relayRoute)
  const rawPreferred = safe.preferredRelayId
  const preferredRelayId = rawPreferred === null
    ? null
    : (typeof rawPreferred === 'string' && /^[a-z0-9][a-z0-9-]{0,47}$/.test(rawPreferred) ? rawPreferred : undefined)
  const natType = asStringSet(safe.natType)
  const relayEdgeProbes = Array.isArray(safe.relayEdgeProbes) ? safe.relayEdgeProbes.flatMap((value: unknown) => {
    const probe = asRecord(value)
    const relayId = asStringSet(probe.relayId)
    const name = asStringSet(probe.name)
    const rttMs = probe.rttMs
    if (relayId === '' || !(rttMs === null || (typeof rttMs === 'number' && Number.isFinite(rttMs) && rttMs >= 0))) return []
    const nonNeg = (input: unknown): number | undefined =>
      typeof input === 'number' && Number.isFinite(input) && input >= 0 ? input : undefined
    const p50Ms = nonNeg(probe.p50Ms)
    const rttvarMs = nonNeg(probe.rttvarMs)
    const lossRate = typeof probe.lossRate === 'number' && Number.isFinite(probe.lossRate) && probe.lossRate >= 0 && probe.lossRate <= 1
      ? probe.lossRate
      : undefined
    const scoreMs = nonNeg(probe.scoreMs)
    const stickyPenaltyMs = nonNeg(probe.stickyPenaltyMs)
    return [{
      relayId,
      ...(name !== '' ? { name } : {}),
      rttMs,
      ...(p50Ms !== undefined ? { p50Ms } : {}),
      ...(rttvarMs !== undefined ? { rttvarMs } : {}),
      ...(lossRate !== undefined ? { lossRate } : {}),
      ...(scoreMs !== undefined ? { scoreMs } : {}),
      ...(probe.vantageMismatch === true ? { vantageMismatch: true } : {}),
      ...(stickyPenaltyMs !== undefined ? { stickyPenaltyMs } : {}),
      ...(probe.ejected === true ? { ejected: true } : {}),
    }]
  }) : undefined
  const pauseReason = safe.pauseReason === 'member' || safe.pauseReason === 'quota' ? safe.pauseReason : undefined
  const relayQuotaExhausted = safe.relayQuotaExhausted === true
  const clockSkew = safe.clockSkew === true
  const networkName = asStringSet(safe.networkName) || undefined
  const gatewayOrigin = asStringSet(safe.gatewayOrigin) || undefined
  const relayQuotaState = parseRelayQuotaState(safe.relayQuotaState, [
    gatewayOrigin,
    versionSync?.gatewayConsoleUrl,
  ]) ?? undefined
  return {
    configured: safe.configured === true,
    nodeId: asStringSet(safe.nodeId),
    gatewayState: typeof safe.gatewayState === 'string' && safe.gatewayState !== '' ? safe.gatewayState : 'unconfigured',
    identityError: asStringSet(safe.identityError) || undefined,
    deniedReason: asStringSet(safe.deniedReason) || undefined,
    ...(clockSkew ? { clockSkew: true } : {}),
    ...(pauseReason !== undefined ? { pauseReason } : {}),
    ...(relayQuotaExhausted ? { relayQuotaExhausted: true } : {}),
    ...(relayQuotaState !== undefined ? { relayQuotaState } : {}),
    networkId: asStringSet(safe.networkId) || undefined,
    ...(networkName !== undefined ? { networkName } : {}),
    gatewayOrigin,
    ...(relayRoute !== '' ? { relayRoute } : {}),
    ...(preferredRelayId !== undefined ? { preferredRelayId } : {}),
    ...(natType !== '' ? { natType } : {}),
    ...(relayEdgeProbes !== undefined ? { relayEdgeProbes } : {}),
    maxPeers,
    directCapMs,
    maxServers,
    mountedCount,
    limitReached: mountedCount !== undefined && maxServers !== undefined ? mountedCount >= maxServers : undefined,
    peers,
    sync,
    ...(revokedNotice !== undefined ? { revokedNotice } : {}),
    ...(versionSync !== undefined ? { versionSync } : {}),
    ...(safe.joinedOfficialViaInvite === true ? { joinedOfficialViaInvite: true } : {}),
  }
}

export type RelayQuotaWarningLevel = 'warning' | 'critical' | 'exhausted'

export interface RelayQuotaWarningView {
  readonly tone: 'caution' | 'danger'
  readonly level: RelayQuotaWarningLevel
  readonly activePool: 'base' | 'pack' | 'exhausted'
  readonly pct: number | null
  readonly usedBytes: number | null
  readonly baseQuotaBytes: number | null
  readonly packRemainingBytes: number | null
  readonly packTotalBytes: number | null
  readonly softThrottled: boolean
  readonly hardStopped: boolean
  readonly softThrottleRateKbps: number | null
  readonly actionHref: string | null
  readonly actionKind: 'topup' | 'upgrade'
  readonly legacy: boolean
}

export type RelayQuotaCopyKey =
  | 'quota.pill.warning'
  | 'quota.pill.critical'
  | 'quota.pill.packWarning'
  | 'quota.pill.packCritical'
  | 'quota.pill.exhaustedSoft'
  | 'quota.pill.exhausted'
  | 'quota.meta.usedBase'
  | 'quota.meta.packRemaining'
  | 'quota.meta.baseUsedPackOf'
  | 'quota.meta.baseUsedPackOnly'
  | 'quota.meta.softThrottle'
  | 'quota.meta.softThrottleUpgrade'
  | 'quota.meta.softThrottleNoRate'
  | 'quota.meta.hardStop'
  | 'wizard.peer.relayQuotaExhaustedBanner'

export interface RelayQuotaCopyParts {
  readonly titleKey: RelayQuotaCopyKey
  readonly titleParams?: Readonly<Record<string, string>>
  readonly detailKey: RelayQuotaCopyKey
  readonly detailParams?: Readonly<Record<string, string>>
}

export function deriveRelayQuotaWarning(
  quota: RelayQuotaState | undefined | null,
  relayQuotaExhausted: boolean | undefined,
  allowedOrigins?: readonly (string | null | undefined)[],
): RelayQuotaWarningView | null {
  const base = {
    softThrottled: false,
    hardStopped: false,
    softThrottleRateKbps: null,
    actionHref: null,
    actionKind: 'upgrade' as const,
    legacy: false,
  }
  if (quota === undefined || quota === null) {
    if (relayQuotaExhausted !== true) return null
    return {
      ...base,
      tone: 'danger',
      level: 'exhausted',
      activePool: 'exhausted',
      pct: null,
      usedBytes: null,
      baseQuotaBytes: null,
      packRemainingBytes: null,
      packTotalBytes: null,
      hardStopped: true,
      legacy: true,
    }
  }
  const classified = classifyRelayQuotaState(quota, relayQuotaExhausted === true)
  if (classified.level === 'ok') return null
  const warningLevel: RelayQuotaWarningLevel = classified.level === 'exhausted'
    ? 'exhausted'
    : classified.level === 'critical'
      ? 'critical'
      : 'warning'
  const activePool: 'base' | 'pack' | 'exhausted' = warningLevel === 'exhausted'
    ? 'exhausted'
    : quota.usedBytes >= quota.baseQuotaBytes && quota.packRemainingBytes > 0
      ? 'pack'
      : 'base'
  const packTotalBytes = warningLevel === 'exhausted'
    ? null
    : quota.packRemainingBytes > 0
      && typeof quota.packTotalBytes === 'number'
      && Number.isSafeInteger(quota.packTotalBytes)
      && quota.packTotalBytes > 0
      && quota.packTotalBytes >= quota.packRemainingBytes
      ? quota.packTotalBytes
      : null
  const actionHref = safeQuotaActionHref(quota.actionUrl, allowedOrigins)
  return {
    tone: warningLevel === 'exhausted' ? 'danger' : 'caution',
    level: warningLevel,
    activePool,
    pct: quota.pct,
    usedBytes: quota.usedBytes,
    baseQuotaBytes: quota.baseQuotaBytes,
    packRemainingBytes: quota.packRemainingBytes,
    packTotalBytes,
    softThrottled: classified.softThrottle,
    hardStopped: classified.hardStop,
    softThrottleRateKbps: classified.softThrottle ? (quota.softThrottleRateKbps ?? null) : null,
    actionHref,
    actionKind: quota.actionKind === 'topup' ? 'topup' : 'upgrade',
    legacy: false,
  }
}

export function relayQuotaCopyParts(warning: RelayQuotaWarningView): RelayQuotaCopyParts {
  if (warning.legacy) {
    return {
      titleKey: 'quota.pill.exhausted',
      detailKey: 'wizard.peer.relayQuotaExhaustedBanner',
    }
  }
  if (warning.softThrottled) {
    return {
      titleKey: 'quota.pill.exhaustedSoft',
      detailKey: warning.actionHref !== null
        ? (warning.actionKind === 'upgrade' ? 'quota.meta.softThrottleUpgrade' : 'quota.meta.softThrottle')
        : 'quota.meta.softThrottleNoRate',
    }
  }
  if (warning.hardStopped || warning.activePool === 'exhausted') {
    return {
      titleKey: 'quota.pill.exhausted',
      detailKey: 'quota.meta.hardStop',
    }
  }
  if (warning.activePool === 'pack') {
    const pack = formatQuotaBytes(warning.packRemainingBytes ?? 0)
    return {
      titleKey: warning.level === 'critical' ? 'quota.pill.packCritical' : 'quota.pill.packWarning',
      titleParams: { pct: String(warning.pct ?? 0) },
      ...(warning.packTotalBytes !== null
        ? {
            detailKey: 'quota.meta.baseUsedPackOf' as const,
            detailParams: {
              pack,
              total: formatQuotaBytes(warning.packTotalBytes),
            },
          }
        : {
            detailKey: 'quota.meta.baseUsedPackOnly' as const,
            detailParams: { pack },
          }),
    }
  }
  if (warning.level === 'critical') {
    return {
      titleKey: 'quota.pill.critical',
      titleParams: { pct: String(warning.pct ?? 0) },
      detailKey: 'quota.meta.usedBase',
      detailParams: {
        used: formatQuotaBytes(warning.usedBytes ?? 0),
        base: formatQuotaBytes(warning.baseQuotaBytes ?? 0),
      },
    }
  }
  return {
    titleKey: 'quota.pill.warning',
    titleParams: { pct: String(warning.pct ?? 0) },
    detailKey: 'quota.meta.usedBase',
    detailParams: {
      used: formatQuotaBytes(warning.usedBytes ?? 0),
      base: formatQuotaBytes(warning.baseQuotaBytes ?? 0),
    },
  }
}

export function formatQuotaBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return '—'
  const units = ['B', 'KB', 'MB', 'GB', 'TB', 'PB']
  let value = bytes
  let unitIndex = 0
  while (value >= 1024 && unitIndex < units.length - 1) {
    value /= 1024
    unitIndex += 1
  }
  const digits = unitIndex === 0 ? 0 : value >= 100 ? 0 : value >= 10 ? 1 : 2
  return `${value.toFixed(digits)} ${units[unitIndex]}`
}

export interface QuotaDismissStorageLike {
  getItem(key: string): string | null
  setItem(key: string, value: string): void
}

function quotaLocalDateStamp(now: number): string {
  const date = new Date(now)
  const pad = (n: number): string => String(n).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`
}

export function quotaBannerDismissKey(
  origin: string,
  level: 'warning' | 'critical',
  now: number = Date.now(),
): string {
  return `dsh-zen-quota-banner-dismissed:${origin}:${quotaLocalDateStamp(now)}:${level}`
}

export function isQuotaBannerDismissed(
  storage: QuotaDismissStorageLike | null | undefined,
  origin: string,
  level: 'warning' | 'critical',
  now: number = Date.now(),
): boolean {
  if (!storage) return false
  try {
    return storage.getItem(quotaBannerDismissKey(origin, level, now)) === '1'
  } catch {
    return false
  }
}

export function dismissQuotaBanner(
  storage: QuotaDismissStorageLike | null | undefined,
  origin: string,
  level: 'warning' | 'critical',
  now: number = Date.now(),
): void {
  if (!storage) return
  try {
    storage.setItem(quotaBannerDismissKey(origin, level, now), '1')
  } catch {
  }
}

const QUOTA_DISMISS_MEMORY_KEY = '__DSH_ZEN_QUOTA_DISMISSED__'
let fallbackQuotaDismissMemory: Record<string, unknown> = Object.create(null)

function quotaDismissMemoryStore(): Record<string, unknown> {
  const host = (typeof window !== 'undefined' ? window : (typeof globalThis !== 'undefined' ? globalThis : undefined)) as
    | (Record<string, unknown> & { __DSH_ZEN_QUOTA_DISMISSED__?: unknown })
    | undefined
  if (host === undefined) return fallbackQuotaDismissMemory
  try {
    const existing = host[QUOTA_DISMISS_MEMORY_KEY]
    if (existing !== null && typeof existing === 'object' && !Array.isArray(existing)) {
      return existing as Record<string, unknown>
    }
    const created = Object.create(null) as Record<string, unknown>
    host[QUOTA_DISMISS_MEMORY_KEY] = created
    return created
  } catch {
    return fallbackQuotaDismissMemory
  }
}

export function getSafeLocalStorage(): QuotaDismissStorageLike | null {
  try {
    if (typeof window === 'undefined') return null
    const storage = window.localStorage
    if (storage === null || typeof storage !== 'object') return null
    if (typeof storage.getItem !== 'function' || typeof storage.setItem !== 'function') return null
    return storage
  } catch {
    return null
  }
}

export function isQuotaWarningDismissed(
  origin: string,
  level: 'warning' | 'critical',
  now: number = Date.now(),
): boolean {
  const key = quotaBannerDismissKey(origin, level, now)
  if (quotaDismissMemoryStore()[key] === true) return true
  const storage = getSafeLocalStorage()
  if (storage !== null) {
    try {
      return storage.getItem(key) === '1'
    } catch {
    }
  }
  return false
}

export function dismissQuotaWarning(
  origin: string,
  level: 'warning' | 'critical',
  now: number = Date.now(),
): void {
  const key = quotaBannerDismissKey(origin, level, now)
  quotaDismissMemoryStore()[key] = true
  const storage = getSafeLocalStorage()
  if (storage !== null) {
    try {
      storage.setItem(key, '1')
    } catch {
    }
  }
}

export function debugExportFileName(role: 'host' | 'client' | 'peer', now: Date): string {
  const pad = (n: number): string => String(n).padStart(2, '0')
  const stamp = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}`
  return `zen-remote-debug-${role}-${stamp}.json`
}

export type ClientStatusLine =
  | { kind: 'connectedName', serverName: string }
  | { kind: 'connected', serverUrl: string }
  | { kind: 'offlineRetry', seconds: number }
  | { kind: 'offlineRetrySoon' }
  | { kind: 'unreachable' }
  | { kind: 'revoked' }
  | { kind: 'incompatible' }
  | { kind: 'unexpected' }
  | { kind: 'invalidUrl' }
  | { kind: 'unpaired' }

export function clientStatusLineOf(view: ClientConnectionView, now: number): ClientStatusLine {
  switch (view.state) {
    case 'connected':
      return view.serverName !== ''
        ? { kind: 'connectedName', serverName: view.serverName }
        : { kind: 'connected', serverUrl: view.serverUrl }
    case 'unreachable':
    case 'unexpected':
      if (view.nextRetryAt !== undefined) {
        const seconds = Math.max(0, Math.ceil((view.nextRetryAt - now) / 1000))
        return seconds > 0 ? { kind: 'offlineRetry', seconds } : { kind: 'offlineRetrySoon' }
      }
      return view.state === 'unexpected' ? { kind: 'unexpected' } : { kind: 'unreachable' }
    case 'revoked': return { kind: 'revoked' }
    case 'incompatible': return { kind: 'incompatible' }
    case 'invalid-url': return { kind: 'invalidUrl' }
    default: return { kind: 'unpaired' }
  }
}

export interface ClaimRouteBody {
  ok?: boolean
  token?: unknown
  deviceId?: unknown
  deviceName?: unknown
  /** MS-8: the pool entry the pairing landed in (pool-mode answers carry it;
   * the legacy single-server answer carries `token` instead and no
   * `entryId` — the token never reaches the browser in pool mode). The
   * wizard records it as the step-3 selected server. */
  entryId?: unknown
  serverUrl?: unknown
  code?: string
  message?: string
  retryAfterMs?: number
}

/** The gateway's 32-character unambiguous pairing-code alphabet (no 0/O/1/I/L)
 * and fixed 8-character length (`lan-gate-server.cjs:330-335`). */
export const PAIRING_CODE_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789'
export const PAIRING_CODE_LENGTH = 8

/** What the pairing-code box keeps as its draft: uppercase, restricted to the
 * 32-character pairing-code alphabet (excluding 0/O/1/I/L and symbols), and
 * capped at 8 characters. */
export function normalizePairingCode(input: string): string {
  return input
    .toUpperCase()
    .replace(/[^ABCDEFGHJKMNPQRSTUVWXYZ23456789]/g, '')
    .slice(0, PAIRING_CODE_LENGTH)
}

function normalizedPairAddress(url: string): string {
  return url.trim().replace(/\/+$/u, '')
}

export interface CanSubmitClientPairingVerdict {
  allowed: boolean
  /** The typed address names an already-paired server — the claim will
   * UPDATE that entry's token in place, not add a ninth one. */
  isOverwrite: boolean
  /** A NEW address while the pool is full (`servers.length >= maxServers`):
   * the claim must not even leave the page (the route would answer
   * `limit-reached`). An overwrite never sets this. */
  blockedByLimit: boolean
}

export function canSubmitClientPairing(input: {
  pairUrl: string
  pairCode: string
  servers: readonly ClientServerView[]
  maxServers?: number
  busy?: boolean
  deviceNameInvalid?: boolean
}): CanSubmitClientPairingVerdict {
  const maxServers = input.maxServers ?? MAX_PAIRED_SERVERS
  const address = normalizedPairAddress(input.pairUrl)
  const isOverwrite = address !== ''
    && input.servers.some((server) => normalizedPairAddress(server.serverUrl) === address)
  const blockedByLimit = !isOverwrite && input.servers.length >= maxServers
  const allowed = address !== ''
    && normalizePairingCode(input.pairCode).length === PAIRING_CODE_LENGTH
    && !blockedByLimit
    && input.busy !== true
    && input.deviceNameInvalid !== true
  return { allowed, isOverwrite, blockedByLimit }
}

export interface ClientActivationReloadInput {
  wasEffectiveClient: boolean
  nowClientRole: boolean
  savedOrPaired: boolean
  streamInterceptAlreadyActive?: boolean
}

export function shouldReloadAfterClientActivation(input: ClientActivationReloadInput): boolean {
  if (!input.savedOrPaired || !input.nowClientRole) return false
  if (!input.wasEffectiveClient) return true
  if (input.streamInterceptAlreadyActive === false) return true
  return false
}

export async function awaitClientStatusReady(fetchFn: typeof fetch = fetch, maxMs = 3000, intervalMs = 250): Promise<void> {
  const deadline = Date.now() + maxMs
  while (true) {
    try {
      if ((await fetchFn(CLIENT_STATUS_ROUTE)).ok) return
    } catch {
    }
    if (Date.now() >= deadline) return
    await new Promise((resolve) => setTimeout(resolve, intervalMs))
  }
}

/**
 * Latest-wins sequencing for the status loads: every request takes a ticket,
 * and only the newest ticket may still apply its result. An earlier request
 * that answers LATE is dropped, so a stale body can never overwrite a fresh
 * one (a revoked device reappearing, an old "no pairing code" answer wiping
 * a just-minted code, an unpair racing a refresh).
 */
export interface LatestGate {
  next(): number
  isLatest(ticket: number): boolean
}

export function createLatestGate(): LatestGate {
  let current = 0
  return {
    next: () => { current += 1; return current },
    isLatest: (ticket) => ticket === current,
  }
}

/**
 * The SAVED role of the plugin row, read from the configForms snapshot's row
 * document — the settings page's FIRST role signal (T16-fix 3). The resolved
 * role an admin/status body reports is unusable here: a client deployment has
 * no admin route at all, and a stale kept body pinned the page to the old
 * role after a switch. `value` is the schema-resolved section the Host
 * accepted; a row value that only lives in the raw user layer reads from
 * there. Since T17 every row field is volatile, so the form (and this
 * snapshot) carries every stored field — `role` included, with any volatile
 * wrapper already peeled by the host's plainConfig (the dsh-settings
 * describe path calls `value.get()` recursively before the wire).
 *
 * `undefined` when NEITHER layer carries a role: the field's value lives only
 * in a lower layer (`lan-gate.config.json`) or nowhere. That is not "host" —
 * the caller falls back to the effective role the client-config route
 * reports ({@link settingsPollOf}), because a file-layer client row must
 * still render the client page.
 */
export function savedRowRole(snapshot: { value?: unknown, user?: unknown }): 'host' | 'client' | 'peer' | undefined {
  if (asRecord(snapshot.value).role === 'client') return 'client'
  if (asRecord(snapshot.user).role === 'client') return 'client'
  if (asRecord(snapshot.value).role === 'peer') return 'peer'
  if (asRecord(snapshot.user).role === 'peer') return 'peer'
  if (asRecord(snapshot.value).role === 'host') return 'host'
  if (asRecord(snapshot.user).role === 'host') return 'host'
  return undefined
}

export function settingsRoleOf(
  status: 'loading' | 'ready' | 'unavailable',
  snapshot: { value?: unknown, user?: unknown },
  probed?: 'host' | 'client' | 'peer',
): 'unknown' | 'host' | 'client' | 'peer' {
  if (status === 'loading') return 'unknown'
  return savedRowRole(snapshot) ?? probed ?? 'unknown'
}

export function settingsPollOf(
  status: 'loading' | 'ready' | 'unavailable',
  snapshot: { value?: unknown, user?: unknown },
  probed?: 'host' | 'client' | 'peer',
): 'none' | 'admin' | 'client' {
  const role = settingsRoleOf(status, snapshot, probed)
  if (role === 'unknown') return 'none'
  // A peer row polls the ADMIN source too: it serves its own admin routes
  // (the PWA half — pairing, devices, gateway status all exist there), so
  // `peer` never reads like a client here.
  return role === 'client' ? 'client' : 'admin'
}

/**
 * The row fields whose changed value reloads the plugin row after a save —
 * re-exported from src/restart-fields.ts, the single list the host half's
 * restart watcher fingerprints too (T17b collapsed the two copies; the leaf
 * module is dependency-free so the client bundler can inline it). Only the
 * fields this page edits can ever stage a draft here — `targetPort` /
 * `pushEvents` are not page fields — but the list is the full shared set so
 * a host-side change surfaces in the diff.
 */
export { RESTART_FIELDS } from '../restart-fields.ts'

export type SettingsFormOp =
  | { op: 'set', path: string[], value: unknown }
  | { op: 'unset', path: string[] }

export interface SettingsFormScopeSnapshot {
  status: 'loading' | 'ready' | 'unavailable'
  value: Record<string, unknown> | undefined
  base: unknown
  user: unknown
  /** Revision fencing the next write; sent back as `expectedRevision`. */
  revision: number | undefined
  writable: boolean
}

export interface SettingsFormScope {
  getSnapshot(): SettingsFormScopeSnapshot
  subscribe(listener: () => void): () => void
  mutate(ops: readonly SettingsFormOp[], expectedRevision?: number): Promise<boolean>
}

export interface DescribeSecret {
  path: string[]
  set: boolean
}

export interface ConfigFormsDescribe {
  getSnapshot(): {
    view?: { namespaces?: ReadonlyArray<{ ns: string, secrets?: ReadonlyArray<DescribeSecret> }> }
  }
  subscribe(listener: () => void): () => void
}

export interface ConfigFormsLike {
  get(entryId: string): SettingsFormScope
  describe(): ConfigFormsDescribe
  whileServed(namespaces: readonly string[], register: (served: ReadonlySet<string>) => () => void): () => void
}

export type SettingsFieldWrite = { kind: 'set', value: unknown } | { kind: 'clear' }

export interface SettingsFieldSpec {
  field: string
  format(value: unknown): string
  parse(text: string): SettingsFieldWrite | undefined
}

export function textField(field: string): SettingsFieldSpec {
  return {
    field,
    format: (value) => (typeof value === 'string' ? value : ''),
    parse: (text) => (text === '' ? { kind: 'clear' } : { kind: 'set', value: text }),
  }
}

export function intField(field: string, min: number, max: number): SettingsFieldSpec {
  return {
    field,
    format: (value) => (typeof value === 'number' && Number.isFinite(value) ? String(value) : ''),
    parse: (text) => {
      if (text.trim() === '') return { kind: 'clear' }
      const n = Number(text)
      if (!Number.isInteger(n) || n < min || n > max) return undefined
      return { kind: 'set', value: n }
    },
  }
}

export function hoursField(field: string, max: number): SettingsFieldSpec {
  return {
    field,
    format: (value) => (typeof value === 'number' && Number.isFinite(value) ? String(value) : ''),
    parse: (text) => {
      if (text.trim() === '') return { kind: 'clear' }
      const n = Number(text)
      if (!Number.isFinite(n) || n <= 0 || n > max) return undefined
      return { kind: 'set', value: n }
    },
  }
}

export function nameField(field: string, max: number): SettingsFieldSpec {
  return {
    field,
    format: (value) => (typeof value === 'string' ? value : ''),
    parse: (text) => {
      if (text === '') return { kind: 'clear' }
      if (text.trim() === '' || text.length > max) return undefined
      return { kind: 'set', value: text }
    },
  }
}

export function claimDeviceNameOf(displayText: string, fallback: string): string {
  const trimmed = displayText.trim()
  return nameField('serverName', SERVER_NAME_MAX).parse(trimmed)?.kind === 'set'
    ? trimmed
    : fallback
}

export function oneOfField(field: string, options: readonly string[]): SettingsFieldSpec {
  return {
    field,
    format: (value) => (typeof value === 'string' && options.includes(value) ? value : options[0] ?? ''),
    parse: (text) => (options.includes(text) ? { kind: 'set', value: text } : undefined),
  }
}

export function boolField(field: string, defaultValue = false): SettingsFieldSpec {
  return {
    field,
    format: (value) => ((defaultValue ? value !== false : value === true) ? 'true' : 'false'),
    parse: (text) => (text === 'true' || text === 'false' ? { kind: 'set', value: text === 'true' } : undefined),
  }
}

export function normalizeValidWorkspaceRoots(value: unknown): string[] | undefined {
  if (Array.isArray(value) && value.every((item) => typeof item === 'string')) {
    if (value.length === 0) return []
    const cleaned = value.map((item) => item.trim()).filter((item) => item.length > 0)
    if (cleaned.length === 0 || !cleaned.every(isValidWorkspaceRootSyntax)) return undefined
    return cleaned
  }
  if (typeof value === 'string') {
    const cleaned = value.split(/[,;\r\n]+/).map((item) => item.trim()).filter((item) => item.length > 0)
    if (cleaned.length === 0 || !cleaned.every(isValidWorkspaceRootSyntax)) return undefined
    return cleaned
  }
  return undefined
}

export function workspaceRootsField(field: string): SettingsFieldSpec {
  return {
    field,
    format: (value) => {
      if (Array.isArray(value)) return value.filter((item): item is string => typeof item === 'string').join('\n')
      if (typeof value === 'string') return value
      return ''
    },
    parse: (text) => {
      if (text.trim() === '') return { kind: 'clear' }
      const cleaned = text.split(/[\r\n,;]+/).map((item) => item.trim()).filter((item) => item.length > 0)
      if (cleaned.length === 0) return { kind: 'clear' }
      if (!cleaned.every(isValidWorkspaceRootSyntax)) return undefined
      return { kind: 'set', value: cleaned }
    },
  }
}

function sameFieldValue(a: unknown, b: unknown): boolean {
  if (Array.isArray(a) && Array.isArray(b)) {
    if (a.length !== b.length) return false
    return a.every((item, idx) => item === b[idx])
  }
  return Object.is(a, b)
}

export function consentField(field: string): SettingsFieldSpec {
  const format = (value: unknown): string => {
    if (value === null || typeof value !== 'object' || Array.isArray(value)) return '{}'
    const out: Record<string, boolean> = {}
    for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
      if (typeof entry === 'boolean') out[key] = entry
    }
    return JSON.stringify(out)
  }
  return {
    field,
    format,
    parse: (text) => {
      let parsed: unknown
      try {
        parsed = JSON.parse(text)
      } catch {
        return undefined
      }
      if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return undefined
      const out: Record<string, boolean> = {}
      for (const [key, entry] of Object.entries(parsed as Record<string, unknown>)) {
        if (typeof entry !== 'boolean') return undefined
        out[key] = entry
      }
      return { kind: 'set', value: out }
    },
  }
}

export type SettingsFieldName =
  | 'role'
  | 'host'
  | 'port'
  | 'trustedProxies'
  | 'rateLimit'
  | 'vapidSubject'
  | 'pushSummary'
  | 'pushTurnEnd'
  | 'pushTool'
  | 'pushEnabled'
  | 'pushSessionName'
  | 'pushDebounceMs'
  | 'lang'
  | 'logLevel'
  | 'serverName'
  | 'idleHours'
  | 'autoShareNewSessions'
  | 'allowRemoteEnvironments'
  | 'allowRemoteWorkspaceManage'
  | 'remoteWorkspaceRoots'
  | 'hideInactiveRemoteWorkspaces'
  | 'telemetryEnabled'
  | 'pluginBridgeConsent'

export const SERVER_NAME_MAX = 40

export const IDLE_HOURS_MAX = 8760

export const SETTINGS_FIELDS: readonly SettingsFieldSpec[] = [
  oneOfField('role', ['host', 'client', 'peer']),
  textField('host'),
  intField('port', 1, 65535),
  textField('trustedProxies'),
  intField('rateLimit', 1, Number.MAX_SAFE_INTEGER),
  textField('vapidSubject'),
  boolField('pushEnabled'),
  boolField('pushSessionName'),
  boolField('pushSummary'),
  boolField('pushTurnEnd'),
  boolField('pushTool'),
  intField('pushDebounceMs', 0, Number.MAX_SAFE_INTEGER),
  oneOfField('lang', ['auto', 'zh', 'en']),
  oneOfField('logLevel', ['info', 'debug', 'warn']),
  nameField('serverName', SERVER_NAME_MAX),
  hoursField('idleHours', IDLE_HOURS_MAX),
  boolField('autoShareNewSessions'),
  boolField('allowRemoteEnvironments'),
  boolField('allowRemoteWorkspaceManage', true),
  workspaceRootsField('remoteWorkspaceRoots'),
  boolField('hideInactiveRemoteWorkspaces', true),
  boolField('telemetryEnabled', true),
  consentField('pluginBridgeConsent'),
]

export function localOpsAllowed(view: SettingsView | undefined): boolean {
  return view?.viaGateway === false
}

export interface SettingsFieldView {
  value: unknown
  source: ConfigSource
  locked: boolean
  fromFile: boolean
  savedRowInvalid: boolean
}

export interface SettingsDeviceView {
  id: string
  name: string
  role: 'web' | 'desktop-client'
  kind: 'auto' | 'phone' | 'desktop'
  lastSeen: number
  hasPush: boolean
  pushEnabled: boolean
}

export interface SettingsPairingView {
  code: string
  role: 'web' | 'desktop-client'
  remainingSeconds: number
}

export interface SettingsView {
  available: boolean
  role: 'host' | 'client' | 'peer'
  viaGateway: boolean
  gatewayReachable: boolean
  gatewayPort: number | undefined
  gatewayTarget: string | undefined
  gatewayStatus: number | null
  gatewayAbnormal: boolean
  vapidSubjectStatus: VapidSubjectStatus
  vapidSubject: string
  fields: Record<SettingsFieldName, SettingsFieldView>
  devices: SettingsDeviceView[]
  pairing: SettingsPairingView | null
  dshVersion?: string
  localPlugins?: readonly LocalPluginInfo[]
  compatPolicy?: CompatPolicyBundle
}

export interface DeriveSettingsOptions {
  now?: number
  rowUser?: unknown
}

const asRecord = (value: unknown): Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : {}

const asStringSet = (value: unknown): string =>
  typeof value === 'string' ? value : ''

export function deriveSettingsView(status: AdminStatusBody, options: DeriveSettingsOptions = {}): SettingsView {
  const now = options.now ?? Date.now()
  const values = asRecord(status.config?.values)
  const sources = asRecord(status.config?.sources)
  const rowUser = asRecord(options.rowUser)
  // The gateway payload rides NESTED (`gateway` = /lan-gate/status verbatim);
  // null means the gateway did not answer healthily — devices and the pairing
  // code both render as empty then.
  const gateway = status.gateway === null || typeof status.gateway !== 'object' ? undefined : status.gateway

  const fields = {} as Record<SettingsFieldName, SettingsFieldView>
  for (const spec of SETTINGS_FIELDS) {
    const rawSource = sources[spec.field]
    const source: ConfigSource =
      rawSource === 'env' || rawSource === 'row' || rawSource === 'file' || rawSource === 'default'
        ? rawSource
        : 'default'
    fields[spec.field as SettingsFieldName] = {
      value: values[spec.field],
      source,
      locked: source === 'env',
      fromFile: source === 'file',
      // Being shadowed by an environment variable is not "invalid" (the lock
      // badge already says so) — only a skipped row value under a non-env
      // winner marks the saved value as rejected by resolveConfig.
      savedRowInvalid: Object.hasOwn(rowUser, spec.field) && source !== 'row' && source !== 'env',
    }
  }

  const devices: SettingsDeviceView[] = (Array.isArray(gateway?.devices) ? gateway.devices : [])
    .map((device) => {
      const record = asRecord(device)
      const kind = record.kind === 'phone' ? 'phone' as const : record.kind === 'desktop' ? 'desktop' as const : 'auto' as const
      return {
        id: asStringSet(record.id),
        name: asStringSet(record.name),
        role: record.role === 'desktop-client' ? 'desktop-client' as const : 'web' as const,
        kind,
        lastSeen: typeof record.lastSeen === 'number' && Number.isFinite(record.lastSeen) ? record.lastSeen : 0,
        hasPush: record.hasPush === true,
        pushEnabled: record.pushEnabled !== false,
      }
    })
    .filter((device) => device.id !== '')

  const rawPairing = asRecord(gateway?.pairing)
  const code = asStringSet(rawPairing.code)
  const expiresAt = rawPairing.expiresAt
  const pairing: SettingsPairingView | null =
    code !== '' && typeof expiresAt === 'number' && Number.isFinite(expiresAt) && expiresAt > now
      ? {
          code,
          role: rawPairing.role === 'desktop-client' ? 'desktop-client' : 'web',
          remainingSeconds: Math.max(0, Math.ceil((expiresAt - now) / 1000)),
        }
      : null

  const gatewayStatus = typeof status.gatewayStatus === 'number' && Number.isFinite(status.gatewayStatus)
    ? status.gatewayStatus
    : null
  const configuredVapidSubject = typeof values.vapidSubject === 'string' ? values.vapidSubject : ''
  const vapidSubjectStatus: VapidSubjectStatus = vapidSubjectStatusOf(status.vapidSubjectStatus)
    ?? vapidSubjectStatusOf(gateway?.vapidSubjectStatus)
    ?? (isRoutableVapidSubject(configuredVapidSubject) ? 'configured' : 'missing')
  const vapidSubject = typeof status.vapidSubject === 'string' && status.vapidSubject !== ''
    ? status.vapidSubject
    : typeof gateway?.vapidSubject === 'string' && gateway.vapidSubject !== ''
      ? gateway.vapidSubject
      : configuredVapidSubject
  const dshVersion = typeof status.dshVersion === 'string' && status.dshVersion !== '' ? status.dshVersion : undefined
  const localPlugins = parseLocalPlugins(status.localPlugins)
  const compatPolicy = status.compatPolicy !== undefined && isPlainObject(status.compatPolicy)
    ? parseCompatPolicyBundle(status.compatPolicy)
    : undefined
  return {
    available: status.ok === true,
    role: values.role === 'client' ? 'client' : values.role === 'peer' ? 'peer' : 'host',
    viaGateway: status.viaGateway === true,
    gatewayReachable: status.gatewayReachable === true,
    gatewayPort: typeof gateway?.port === 'number' && Number.isFinite(gateway.port) ? gateway.port : undefined,
    gatewayTarget: typeof gateway?.target === 'string' ? gateway.target : undefined,
    gatewayStatus,
    gatewayAbnormal: gatewayStatus !== null && !(gatewayStatus >= 200 && gatewayStatus < 300),
    vapidSubjectStatus,
    vapidSubject,
    fields,
    devices,
    pairing,
    ...(dshVersion !== undefined ? { dshVersion } : {}),
    ...(localPlugins !== undefined ? { localPlugins } : {}),
    ...(compatPolicy !== undefined ? { compatPolicy } : {}),
  }
}

export interface SettingsFormShellState {
  available: boolean
  writable: boolean
  dirty: boolean
  invalid: boolean
  saving: boolean
  failed: boolean
}

export interface SettingsFieldState {
  text: string
  overridden: boolean
  invalid: boolean
  /** A clear is staged: the box keeps showing the CURRENT value — the next
   * layer's value only exists after the save — and the field renders the
   * "reverts on save" hint instead of a fake preview. */
  cleared: boolean
  locked: boolean
}

export interface SettingsSecretFieldState {
  configured: boolean
}

export interface ZenRemoteFormState extends SettingsFormShellState {
  scopeStatus: 'loading' | 'ready' | 'unavailable'
  role: SettingsFieldState
  host: SettingsFieldState
  port: SettingsFieldState
  trustedProxies: SettingsFieldState
  rateLimit: SettingsFieldState
  vapidSubject: SettingsFieldState
  pushSummary: SettingsFieldState
  pushTurnEnd: SettingsFieldState
  pushTool: SettingsFieldState
  pushEnabled: SettingsFieldState
  pushSessionName: SettingsFieldState
  pushDebounceMs: SettingsFieldState
  lang: SettingsFieldState
  logLevel: SettingsFieldState
  serverName: SettingsFieldState
  idleHours: SettingsFieldState
  autoShareNewSessions: SettingsFieldState
  allowRemoteEnvironments: SettingsFieldState
  allowRemoteWorkspaceManage: SettingsFieldState
  remoteWorkspaceRoots: SettingsFieldState
  hideInactiveRemoteWorkspaces: SettingsFieldState
  telemetryEnabled: SettingsFieldState
  /** The consent map's staged state (PB-5). No text control renders it — the
   * 插件桥 toggles stage the next map wholesale — but its `invalid` flag
   * (a malformed draft) still gates the save like any field's. */
  pluginBridgeConsent: SettingsFieldState
  deviceToken: SettingsSecretFieldState
  /** A restart-required field ({@link RESTART_FIELDS}) has a staged change a
   * save would actually write: the save will move the row and the host
   * reloads it, briefly restarting the gateway — the page shows the reload
   * note while this is true. Since T17b it is not merely "a draft exists":
   * a draft equal to the displayed effective value is no change at all, an
   * invalid draft blocks the save instead of saving anything, and an
   * env-locked field never stages (nor counts if locked after staging). */
  restartPending: boolean
}

type Staged = { text: string } | { clear: true }

export class ZenRemoteSettingsForm {
  private readonly listeners = new Set<() => void>()
  private readonly staged = new Map<string, Staged>()
  private readonly lockedFields = new Set<string>()
  /** Fields whose saved row value `admin/status` reported invalid
   * (savedRowInvalid): those display the RAW stored value instead of the
   * resolved one, so the user can see (and fix) what they actually wrote. */
  private readonly rowInvalidFields = new Set<string>()
  private readonly scope: SettingsFormScope
  private readonly secretConfigured: () => boolean
  private baseline: Record<string, unknown> = {}
  private probedRole: 'host' | 'client' | 'peer' | undefined = undefined
  private saving = false
  private failed = false
  private stagedRevision: number | undefined
  private cache: ZenRemoteFormState | undefined
  private readonly unsubscribe: () => void

  constructor(scope: SettingsFormScope, secretConfigured: () => boolean = () => false) {
    this.scope = scope
    this.secretConfigured = secretConfigured
    this.unsubscribe = scope.subscribe(() => { this.publish() })
  }

  getSnapshot(): ZenRemoteFormState {
    if (this.cache === undefined) this.cache = this.project()
    return this.cache
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }

  refresh(): void {
    this.publish()
  }

  setLockedFields(fields: Iterable<string>): void {
    this.lockedFields.clear()
    for (const field of fields) this.lockedFields.add(field)
    this.publish()
  }

  setRowInvalidFields(fields: Iterable<string>): void {
    this.rowInvalidFields.clear()
    for (const field of fields) this.rowInvalidFields.add(field)
    this.publish()
  }

  rowValue(field: string): unknown {
    return this.scope.getSnapshot().value?.[field]
  }

  scopeStatus(): 'loading' | 'ready' | 'unavailable' {
    return this.scope.getSnapshot().status
  }

  statusPoll(): 'none' | 'admin' | 'client' {
    const snap = this.scope.getSnapshot()
    return settingsPollOf(snap.status, snap, this.probedRole)
  }

  setProbedRole(role: 'host' | 'client' | 'peer' | undefined): void {
    this.probedRole = role
    this.publish()
  }

  savedRoleIsClient(): boolean {
    return (savedRowRole(this.scope.getSnapshot()) ?? this.probedRole ?? 'host') === 'client'
  }

  savedRoleIsPeer(): boolean {
    return (savedRowRole(this.scope.getSnapshot()) ?? this.probedRole ?? 'host') === 'peer'
  }

  rowRoleKnown(): boolean {
    return savedRowRole(this.scope.getSnapshot()) !== undefined
  }

  async writeClientPairing(serverUrl: string, token: string, deviceName: string): Promise<boolean> {
    return this.directWrite([
      { op: 'set', path: ['serverUrl'], value: serverUrl },
      { op: 'set', path: [DEVICE_TOKEN_FIELD], value: token },
      { op: 'set', path: ['serverName'], value: deviceName },
    ])
  }

  async clearDeviceToken(): Promise<boolean> {
    return this.directWrite([{ op: 'unset', path: [DEVICE_TOKEN_FIELD] }])
  }

  async writeField(field: SettingsFieldName, value: unknown): Promise<boolean> {
    if (this.lockedFields.has(field)) return false
    return this.directWrite([{ op: 'set', path: [field], value }])
  }

  discardField(field: string): void {
    if (!this.staged.delete(field)) return
    if (this.staged.size === 0) this.stagedRevision = undefined
    this.publish()
  }

  hasDraft(field: string): boolean {
    return this.staged.has(field)
  }

  private async directWrite(ops: SettingsFormOp[]): Promise<boolean> {
    const snap = this.scope.getSnapshot()
    if (snap.status !== 'ready' || !snap.writable || this.saving) return false
    this.saving = true
    this.publish()
    try {
      const landed = await this.scope.mutate(ops, snap.revision)
      if (!landed) return false
      // The row moved underneath any staged drafts: their revision fence is
      // stale, so the next save fences from the fresh revision instead of
      // being refused by a conflict it did not cause.
      this.stagedRevision = undefined
      return true
    } catch {
      return false
    } finally {
      this.saving = false
      this.publish()
    }
  }

  setBaseline(values: unknown): void {
    this.baseline = asRecord(values)
    this.publish()
  }

  stage(field: string, text: string): void {
    if (this.lockedFields.has(field)) return
    this.staged.set(field, { text })
    this.noteStage()
  }

  resetField(field: string): void {
    if (this.lockedFields.has(field)) return
    this.staged.set(field, { clear: true })
    this.noteStage()
  }

  discard(): void {
    if (this.staged.size === 0 && !this.failed) return
    this.staged.clear()
    this.stagedRevision = undefined
    this.failed = false
    this.publish()
  }

  rowUser(): Record<string, unknown> {
    return asRecord(this.scope.getSnapshot().user)
  }

  canSave(): boolean {
    const snap = this.scope.getSnapshot()
    return snap.status === 'ready'
      && snap.writable
      && !this.saving
      && this.plan().length > 0
      && !this.anyInvalid()
  }

  async save(): Promise<boolean> {
    const ops = this.plan()
    const snap = this.scope.getSnapshot()
    if (ops.length === 0 || this.saving || snap.status !== 'ready' || !snap.writable || this.anyInvalid()) return false
    this.saving = true
    this.failed = false
    this.publish()
    try {
      const landed = await this.scope.mutate(ops, this.stagedRevision ?? snap.revision)
      if (!landed) {
        this.failed = true
        return false
      }
      this.staged.clear()
      this.stagedRevision = undefined
      return true
    } catch {
      this.failed = true
      return false
    } finally {
      this.saving = false
      this.publish()
    }
  }

  dispose(): void {
    this.unsubscribe()
    this.listeners.clear()
  }

  private noteStage(): void {
    if (this.stagedRevision === undefined) this.stagedRevision = this.scope.getSnapshot().revision
    this.failed = false
    this.publish()
  }

  private stored(field: string): boolean {
    return Object.hasOwn(asRecord(this.scope.getSnapshot().user), field)
  }

  private displayValue(field: string): unknown {
    const staleAdmin = this.statusPoll() === 'client'
    if (this.lockedFields.has(field)) {
      // Lock sets only ever arrive from an admin/status load; while a stale
      // set lingers after a switch, the row document stands in.
      return staleAdmin ? this.scope.getSnapshot().value?.[field] : this.baseline[field]
    }
    const user = asRecord(this.scope.getSnapshot().user)
    const rowStored = Object.hasOwn(user, field)
    if (rowStored && this.rowInvalidFields.has(field)) return user[field]
    if (!staleAdmin && Object.hasOwn(this.baseline, field)) return this.baseline[field]
    if (rowStored) return user[field]
    return this.scope.getSnapshot().value?.[field]
  }

  private isWorkspaceRootsDisabled(): boolean {
    const draft = this.staged.get('allowRemoteWorkspaceManage')
    if (draft !== undefined && 'text' in draft) return draft.text === 'false'
    if (draft !== undefined && 'clear' in draft) return false
    return this.displayValue('allowRemoteWorkspaceManage') === false
  }

  private anyInvalid(): boolean {
    return SETTINGS_FIELDS.some((spec) => {
      if (spec.field === 'remoteWorkspaceRoots' && this.isWorkspaceRootsDisabled()) return false
      const draft = this.staged.get(spec.field)
      return draft !== undefined && 'text' in draft && spec.parse(draft.text) === undefined
    })
  }

  private plan(): SettingsFormOp[] {
    const ops: SettingsFormOp[] = []
    for (const spec of SETTINGS_FIELDS) {
      if (this.lockedFields.has(spec.field)) continue
      const draft = this.staged.get(spec.field)
      if (draft === undefined) continue
      if ('clear' in draft) {
        if (this.stored(spec.field)) ops.push({ op: 'unset', path: [spec.field] })
        continue
      }
      const currentVal = this.displayValue(spec.field)
      if (draft.text === spec.format(currentVal)) continue
      const write = spec.parse(draft.text)
      if (write === undefined) continue
      if (write.kind === 'set' && sameFieldValue(write.value, currentVal)) continue
      if (write.kind === 'clear' && Array.isArray(currentVal) && currentVal.length === 0) continue
      ops.push(write.kind === 'clear'
        ? { op: 'unset', path: [spec.field] }
        : { op: 'set', path: [spec.field], value: write.value })
    }
    return ops
  }

  private project(): ZenRemoteFormState {
    const snap = this.scope.getSnapshot()
    const user = asRecord(snap.user)
    const fields = {} as Record<SettingsFieldName, SettingsFieldState>
    for (const spec of SETTINGS_FIELDS) {
      const draft = this.staged.get(spec.field)
      const stagedClear = draft !== undefined && 'clear' in draft
      const stagedText = draft !== undefined && 'text' in draft ? draft.text : undefined
      // A staged clear keeps showing the CURRENT value: the next layer's
      // value does not exist yet (and base is empty for a plugin row), so
      // there is nothing honest to preview — the field instead renders the
      // "reverts on save" hint off `cleared`.
      const text = stagedText ?? spec.format(this.displayValue(spec.field))
      const overridden = draft === undefined
        ? Object.hasOwn(user, spec.field)
        : 'clear' in draft
          ? false
          : spec.parse(draft.text)?.kind === 'set'
      const invalid = !(spec.field === 'remoteWorkspaceRoots' && this.isWorkspaceRootsDisabled())
        && stagedText !== undefined
        && spec.parse(stagedText) === undefined
      fields[spec.field as SettingsFieldName] = {
        text,
        overridden,
        invalid,
        cleared: stagedClear,
        locked: this.lockedFields.has(spec.field),
      }
    }
    const ops = this.plan()
    const restartFields = RESTART_FIELDS as readonly string[]
    return {
      available: snap.status === 'ready',
      writable: snap.writable,
      scopeStatus: snap.status,
      dirty: ops.length > 0,
      invalid: this.anyInvalid(),
      saving: this.saving,
      failed: this.failed,
      restartPending: ops.some((op) => op.path[0] !== undefined && restartFields.includes(op.path[0])),
      ...fields,
      deviceToken: { configured: this.secretConfigured() },
    }
  }

  private publish(): void {
    this.cache = this.project()
    for (const listener of this.listeners) listener()
  }
}

interface ClientParsedSemver {
  major: number
  minor: number
  patch: number
  prerelease: readonly string[]
  normalized: string
}

function parseClientSemver(raw: string | null | undefined): ClientParsedSemver | null {
  if (typeof raw !== 'string') return null
  const trimmed = raw.trim().replace(/^v/i, '').split('+')[0] ?? ''
  const [corePart = '', prePart] = trimmed.split('-', 2)
  const match = /^(\d+)\.(\d+)\.(\d+)$/.exec(corePart)
  if (match === null) return null
  const prerelease = prePart !== undefined && prePart !== '' ? prePart.split('.') : []
  const core = `${Number(match[1])}.${Number(match[2])}.${Number(match[3])}`
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
    prerelease,
    normalized: prerelease.length > 0 ? `${core}-${prerelease.join('.')}` : core,
  }
}

function compareClientSemver(a: string | null | undefined, b: string | null | undefined): number {
  const pa = parseClientSemver(a)
  const pb = parseClientSemver(b)
  if (pa === null || pb === null) return 0
  if (pa.major !== pb.major) return pa.major < pb.major ? -1 : 1
  if (pa.minor !== pb.minor) return pa.minor < pb.minor ? -1 : 1
  if (pa.patch !== pb.patch) return pa.patch < pb.patch ? -1 : 1
  if (pa.prerelease.length === 0 && pb.prerelease.length === 0) return 0
  if (pa.prerelease.length === 0) return 1
  if (pb.prerelease.length === 0) return -1
  const len = Math.max(pa.prerelease.length, pb.prerelease.length)
  for (let i = 0; i < len; i += 1) {
    const segA = pa.prerelease[i]
    const segB = pb.prerelease[i]
    if (segA === undefined) return -1
    if (segB === undefined) return 1
    const numA = /^\d+$/.test(segA) ? Number(segA) : null
    const numB = /^\d+$/.test(segB) ? Number(segB) : null
    if (numA !== null && numB !== null) {
      if (numA !== numB) return numA < numB ? -1 : 1
    } else if (numA !== null || numB !== null) {
      return numA !== null ? -1 : 1
    } else if (segA !== segB) {
      return segA < segB ? -1 : 1
    }
  }
  return 0
}

function sanitizeClientOrigin(raw: string | null | undefined): string | null {
  if (typeof raw !== 'string' || raw.trim() === '') return null
  try {
    const url = new URL(raw.trim())
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return null
    if (!url.hostname || url.origin === 'null') return null
    return url.origin
  } catch {
    return null
  }
}

export function versionDismissKey(
  kind: 'gateway' | 'plugin',
  consoleOrigin: string,
  targetVersion: string,
): string {
  const originPart = sanitizeClientOrigin(consoleOrigin) ?? 'global'
  const versionPart = parseClientSemver(targetVersion)?.normalized ?? targetVersion.trim()
  return `zr:version-dismiss:${kind}:${originPart}:${versionPart}`
}

export interface PeerVersionPromptPlan {
  showGateway: boolean
  showPlugin: boolean
  gatewayVersion: string | null
  gatewayTarget: string
  gatewayDismissKey: string | null
  pluginVersion: string
  pluginTarget: string | null
  pluginDismissKey: string | null
  consoleUrl: string | null
  inferredLegacyGateway: boolean
}

export function shouldShowPeerVersionPrompt(
  view: PeerStatusView | undefined,
  isDismissed: (key: string) => boolean,
): PeerVersionPromptPlan {
  const vs = view?.versionSync
  const consoleUrl = vs?.gatewayConsoleUrl ?? null
  if (view?.configured !== true || view.gatewayState === 'incompatible' || vs === undefined) {
    return {
      showGateway: false,
      showPlugin: false,
      gatewayVersion: vs?.gatewayVersion ?? null,
      gatewayTarget: vs?.recommendedGatewayVersion ?? '',
      gatewayDismissKey: null,
      pluginVersion: vs?.pluginVersion ?? '',
      pluginTarget: vs?.newerPluginVersion ?? null,
      pluginDismissKey: null,
      consoleUrl,
      inferredLegacyGateway: vs?.inferredLegacyGateway === true,
    }
  }

  const gatewayTarget = parseClientSemver(vs.recommendedGatewayVersion)?.normalized ?? vs.recommendedGatewayVersion
  const gatewayDismissKey =
    vs.gatewayOutdated && gatewayTarget !== ''
      ? versionDismissKey('gateway', consoleUrl ?? '', gatewayTarget)
      : null
  const showGateway = gatewayDismissKey !== null && !isDismissed(gatewayDismissKey)

  const pluginTarget =
    vs.newerPluginVersion !== null
      ? (parseClientSemver(vs.newerPluginVersion)?.normalized ?? vs.newerPluginVersion)
      : null
  const pluginDismissKey =
    vs.pluginOutdated && pluginTarget !== null && pluginTarget !== ''
      ? versionDismissKey('plugin', consoleUrl ?? '', pluginTarget)
      : null
  const showPlugin = pluginDismissKey !== null && !isDismissed(pluginDismissKey)

  return {
    showGateway,
    showPlugin,
    gatewayVersion: vs.gatewayVersion,
    gatewayTarget,
    gatewayDismissKey,
    pluginVersion: vs.pluginVersion,
    pluginTarget,
    pluginDismissKey,
    consoleUrl,
    inferredLegacyGateway: vs.inferredLegacyGateway,
  }
}

export const REMOTE_ENVIRONMENTS_MIN_DSH_VERSION = '0.2.3-alpha.4'

export function shouldShowRemoteEnvironments(status: AdminStatusBody | undefined): boolean {
  return status?.ok === true
    && status.remoteEnvironmentsSupported === true
    && compareClientSemver(status.dshVersion, REMOTE_ENVIRONMENTS_MIN_DSH_VERSION) >= 0
}

export function shouldShowLegacyGatewayModal(
  view: PeerStatusView | undefined,
  options: { sessionDismissed: boolean; permanentDismissed: boolean },
): boolean {
  if (options.sessionDismissed || options.permanentDismissed) return false
  if (view === undefined || !view.configured || view.gatewayState !== 'authorized') return false
  const vs = view.versionSync
  if (vs === undefined) return false
  if (vs.inferredLegacyGateway) return true
  if (vs.gatewayVersion === null) return true
  return parseClientSemver(vs.gatewayVersion) !== null && compareClientSemver(vs.gatewayVersion, '0.2.0') < 0
}

export type HostedPwaGuidanceReasonKey =
  | 'wizard.peer.pwaGuideExternalUnconfigured'
  | 'wizard.peer.pwaGuideCertMissingWildcard'
  | 'wizard.peer.pwaGuideCertWildcardMismatch'
  | 'wizard.peer.pwaGuideHttpPublicUrl'
  | 'wizard.peer.pwaGuideRouteLimitReached'
  | 'wizard.peer.pwaGuideDisabledByUser'
  | 'wizard.peer.pwaGuideDisabled'

type HostedPwaGuidanceTitleKey =
  | 'wizard.peer.pwaMisconfiguredTitle'
  | 'wizard.peer.pwaRouteLimitTitle'
  | 'wizard.peer.pwaDisabledByUserTitle'
  | 'wizard.peer.pwaDisabledTitle'
  | 'wizard.peer.pwaNotConfiguredTitle'

export interface HostedPwaPresentation {
  readyUrl: string | null
  readyMode: HostedPwaTunnelMode | null
  guidanceReasonKey: HostedPwaGuidanceReasonKey | null
  guidanceTitleKey: HostedPwaGuidanceTitleKey | null
  showSelfHostedTutorial: boolean
  hostedRoutesUsed: number | null
  hostedRoutesLimit: number | null
  guidance: HostedPwaGuidance | null
  tutorialUrl: string | null
  consoleUrl: string | null
}

function nonNegativeSafeIntOrNull(value: unknown): number | null {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : null
}

function defaultGuidanceTitleKey(status: string): HostedPwaGuidanceTitleKey {
  if (status === 'misconfigured') return 'wizard.peer.pwaMisconfiguredTitle'
  if (status === 'disabled') return 'wizard.peer.pwaDisabledTitle'
  return 'wizard.peer.pwaNotConfiguredTitle'
}

function classifyHostedPwaGuidance(guidance: HostedPwaGuidance): {
  guidanceReasonKey: HostedPwaGuidanceReasonKey
  guidanceTitleKey: HostedPwaGuidanceTitleKey
  showSelfHostedTutorial: boolean
} {
  if (guidance.reason === 'hosted_route_limit_reached') {
    return {
      guidanceReasonKey: 'wizard.peer.pwaGuideRouteLimitReached',
      guidanceTitleKey: 'wizard.peer.pwaRouteLimitTitle',
      showSelfHostedTutorial: false,
    }
  }
  if (guidance.reason === 'disabled_by_user') {
    return {
      guidanceReasonKey: 'wizard.peer.pwaGuideDisabledByUser',
      guidanceTitleKey: 'wizard.peer.pwaDisabledByUserTitle',
      showSelfHostedTutorial: false,
    }
  }
  const titleKey = defaultGuidanceTitleKey(guidance.status)
  if (guidance.status === 'unconfigured_external' || guidance.reason === 'external_domain_required') {
    return {
      guidanceReasonKey: 'wizard.peer.pwaGuideExternalUnconfigured',
      guidanceTitleKey: titleKey,
      showSelfHostedTutorial: true,
    }
  }
  if (guidance.reason === 'cert_missing_wildcard') {
    return {
      guidanceReasonKey: 'wizard.peer.pwaGuideCertMissingWildcard',
      guidanceTitleKey: titleKey,
      showSelfHostedTutorial: true,
    }
  }
  if (guidance.reason === 'cert_wildcard_mismatch') {
    return {
      guidanceReasonKey: 'wizard.peer.pwaGuideCertWildcardMismatch',
      guidanceTitleKey: titleKey,
      showSelfHostedTutorial: true,
    }
  }
  if (guidance.reason === 'http_public_url') {
    return {
      guidanceReasonKey: 'wizard.peer.pwaGuideHttpPublicUrl',
      guidanceTitleKey: titleKey,
      showSelfHostedTutorial: true,
    }
  }
  return {
    guidanceReasonKey: 'wizard.peer.pwaGuideDisabled',
    guidanceTitleKey: titleKey,
    showSelfHostedTutorial: true,
  }
}

function parseSafeHttpUrl(raw: string | null | undefined): URL | null {
  if (typeof raw !== 'string') return null
  const trimmed = raw.trim()
  if (trimmed === '' || /[\s\u0000-\u001f\u007f]/.test(trimmed)) return null
  try {
    const parsed = new URL(trimmed)
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null
    if (!parsed.hostname) return null
    if (parsed.username !== '' || parsed.password !== '') return null
    return parsed
  } catch {
    return null
  }
}

function safeExternalHttpUrl(raw: string | null | undefined): string | null {
  const parsed = parseSafeHttpUrl(raw)
  if (parsed === null) return null
  return parsed.origin + parsed.pathname.replace(/\/+$/, '')
}

export function sanitizeHostedReadyUrl(raw: string | null | undefined): string | null {
  const parsed = parseSafeHttpUrl(raw)
  if (parsed === null) return null
  if (parsed.search !== '' || parsed.hash !== '') return null
  return `${parsed.origin}${parsed.pathname.replace(/\/+$/, '')}/`
}

export function sanitizeHostedLoginUrl(
  rawLoginUrl: unknown,
  readyUrl: string | null | undefined,
): string | null {
  if (typeof rawLoginUrl !== 'string') return null
  const trimmed = rawLoginUrl.trim()
  const loginParsed = parseSafeHttpUrl(trimmed)
  const readyParsed = parseSafeHttpUrl(readyUrl)
  if (loginParsed === null || readyParsed === null) return null
  if (loginParsed.origin.toLowerCase() !== readyParsed.origin.toLowerCase()) return null
  return trimmed
}

export interface HostedSuccessTicket {
  loginUrl: string
  qrDataUrl: string | null
  expiresAt: number
  networkId?: string | null | undefined
  routeId?: string | null | undefined
}

export function ticketMatchesReadyUrl(
  ticket: HostedSuccessTicket | null | undefined,
  readyUrl: string | null,
  expectedNetworkId?: string | null,
  expectedRouteId?: string | null,
): boolean {
  if (ticket === null || ticket === undefined || readyUrl === null) return false
  if (expectedNetworkId !== undefined && ticket.networkId !== undefined && ticket.networkId !== null) {
    if (ticket.networkId !== expectedNetworkId) return false
  }
  if (
    expectedRouteId !== undefined
    && expectedRouteId !== null
    && ticket.routeId !== undefined
    && ticket.routeId !== null
    && ticket.routeId !== expectedRouteId
  ) {
    return false
  }
  return sanitizeHostedLoginUrl(ticket.loginUrl, readyUrl) !== null
}

function resolveSafeHostedEntryUrl(hs: GatewayHostedStatus | null | undefined): string | null {
  if (hs === null || hs === undefined) return null
  const hasPublicUrl = typeof hs.publicUrl === 'string' && hs.publicUrl.trim() !== ''
  if (hasPublicUrl) {
    return sanitizeHostedReadyUrl(hs.publicUrl)
  }
  if (typeof hs.fqdn !== 'string' || hs.fqdn.trim() === '') return null
  const rawFqdn = hs.fqdn.trim()
  if (/[/?#\\@\s\u0000-\u001f\u007f]/.test(rawFqdn)) return null
  if (/^[a-z][a-z0-9+.-]*:(?!\d+$)/i.test(rawFqdn)) return null
  const parsed = parseSafeHttpUrl(`https://${rawFqdn}`)
  if (parsed === null || parsed.pathname !== '/' || parsed.search !== '' || parsed.hash !== '') return null
  return `${parsed.origin}/`
}

export function resolveHostedPwaPresentation(input: {
  role: 'host' | 'peer' | 'client' | string | undefined
  hostedStatus: GatewayHostedStatus | null | undefined
  hostedGuidance: HostedPwaGuidance | null | undefined
  peerNetworkId?: string | null | undefined
}): HostedPwaPresentation {
  const hs = input.hostedStatus
  const guidance = input.hostedGuidance ?? null
  const peerNetId = typeof input.peerNetworkId === 'string' && input.peerNetworkId !== ''
    ? input.peerNetworkId
    : null
  const statusNetId = typeof hs?.networkId === 'string' && hs.networkId !== ''
    ? hs.networkId
    : null
  const statusMatchesNetwork = input.role !== 'peer'
    || statusNetId === null
    || input.peerNetworkId === undefined
    || (peerNetId !== null && statusNetId === peerNetId)
  const guidanceNetId = typeof guidance?.networkId === 'string' && guidance.networkId !== ''
    ? guidance.networkId
    : null
  const guidanceMatchesNetwork = input.role !== 'peer'
    || guidance === null
    || guidanceNetId === null
    || input.peerNetworkId === undefined
    || (peerNetId !== null && guidanceNetId === peerNetId)
  const effectiveGuidance = guidanceMatchesNetwork ? guidance : null
  const guidanceOverridesReady = input.role === 'peer'
    && effectiveGuidance !== null
    && effectiveGuidance.status !== 'ready'
    && (effectiveGuidance.reason === 'hosted_route_limit_reached' || effectiveGuidance.reason === 'disabled_by_user')
  const candidateReadyUrl = statusMatchesNetwork
    && !guidanceOverridesReady
    && hs?.enabled === true
    && (hs.ready === true || hs.certLoaded === true)
    ? resolveSafeHostedEntryUrl(hs)
    : null
  if (candidateReadyUrl !== null) {
    const readyMode: HostedPwaTunnelMode = hs?.mode === 'gateway-tls' || effectiveGuidance?.mode === 'gateway-tls'
      ? 'gateway-tls'
      : 'tls-passthrough'
    return {
      readyUrl: candidateReadyUrl,
      readyMode,
      guidanceReasonKey: null,
      guidanceTitleKey: null,
      showSelfHostedTutorial: false,
      hostedRoutesUsed: null,
      hostedRoutesLimit: null,
      guidance: effectiveGuidance,
      tutorialUrl: safeExternalHttpUrl(effectiveGuidance?.tutorialUrl),
      consoleUrl: safeExternalHttpUrl(effectiveGuidance?.gatewayConsoleUrl),
    }
  }
  if (input.role !== 'peer' || effectiveGuidance === null || effectiveGuidance.status === 'ready') {
    return {
      readyUrl: null,
      readyMode: null,
      guidanceReasonKey: null,
      guidanceTitleKey: null,
      showSelfHostedTutorial: false,
      hostedRoutesUsed: null,
      hostedRoutesLimit: null,
      guidance: null,
      tutorialUrl: null,
      consoleUrl: null,
    }
  }
  const classified = classifyHostedPwaGuidance(effectiveGuidance)
  return {
    readyUrl: null,
    readyMode: null,
    guidanceReasonKey: classified.guidanceReasonKey,
    guidanceTitleKey: classified.guidanceTitleKey,
    showSelfHostedTutorial: classified.showSelfHostedTutorial,
    hostedRoutesUsed: nonNegativeSafeIntOrNull(effectiveGuidance.hostedRoutesUsed),
    hostedRoutesLimit: nonNegativeSafeIntOrNull(effectiveGuidance.hostedRoutesLimit),
    guidance: effectiveGuidance,
    tutorialUrl: safeExternalHttpUrl(effectiveGuidance.tutorialUrl),
    consoleUrl: safeExternalHttpUrl(effectiveGuidance.gatewayConsoleUrl),
  }
}
