import { randomBytes } from 'node:crypto'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { homedir } from 'node:os'
import { admitRejectionCode, peerOverview } from './admin-routes.js'
import type { AdminAdmission } from './admin-routes.js'
import { classifyClaimResponse, classifyProbe, CLAIM_PATH, normalizeServerUrl, RELAY_PING_PATH } from './client-pairing.js'
import type { ClaimOutcome, ProbeState } from './client-pairing.js'
import { readFileConfig, resolveConfig, unwrapVolatile } from './config.js'
import { resolveCompatPolicy, serializeCompatPolicyBundle } from './compat-policy.js'
import { assembleDebugReport } from './debug-report.js'
import type { LogRingEntry } from './log-ring.js'
import type { FetchRouteInterceptDiagnostics } from './fetch-route-intercept.js'
import type { CurrentSessionRead, InterceptDiagnostics } from './intercept.js'
import type { PluginRouteInterceptDiagnostics } from './plugin-route-intercept.js'
import { isOfficialGatewayOrigin } from './hosted-pwa/manager.js'
import { OFFICIAL_PAIRING_ORIGIN } from './official-pairing-origin.js'
import { sanitizeConsoleOrigin } from './peer/version-sync.js'
import {
  assembleInviteUri,
  buildKeylessInviteUri,
  formatInviteUri,
  isLoopbackOrPrivateHostname,
  isOfficialGatewayHost,
  parseGatewayJoinInput,
  parseInviteUri,
} from './peer/crypto.js'
import type { PeerEngine, PeerEngineStatus } from './peer/engine.js'
import type { PeerMemberPath, PeerMemberState } from './peer/engine.js'
import { PairingError, PairingOAuthClient } from './peer/pairing-oauth.js'
import { responseJson, sameOriginPost } from './http.js'
import { readJsonObjectBody } from './http-json-body.js'
import type { BridgeStatus } from './plugin-bridge.js'
import { RELAY_HTTP_ROUTES } from './relay-access.js'
import { relayCredentialsDigest, RelayError } from './relay-client.js'
import type { RelayClient, RelayDirResourceInput, RelayHttpResult, RelayJsonResult } from './relay-client.js'
import { MAX_PAIRED_SERVERS } from './relay-pool.js'
import type { RelayPool, RelayPoolEntryView } from './relay-pool.js'
import { canonicalHome, resolveDshVersion } from './relay-server.js'
import { clearPairingOAuthIfMatches, readPairingOAuth, writePairingOAuth } from './state-store.js'
import type { TelemetryClient } from './telemetry/client.js'
import {
  HEX_16_RE,
  TELEMETRY_DURATION_BUCKETS,
  TELEMETRY_ERROR_CODES,
  TELEMETRY_ROLES,
  TELEMETRY_SETUP_OUTCOMES,
  TELEMETRY_SETUP_PATHS,
  TELEMETRY_SETUP_STAGES,
  TELEMETRY_SUBSYSTEMS,
  TELEMETRY_SURFACES,
  type TelemetryDailyCounters,
  type TelemetryDurationBucket,
  type TelemetryErrorCode,
  type TelemetryRole,
  type TelemetrySetupOutcome,
  type TelemetrySetupPath,
  type TelemetrySetupStage,
  type TelemetrySubsystem,
  type TelemetrySurface,
} from './telemetry/schema.js'
import { isPlainObject } from './plain-object.js'
import { fromVirtual, toVirtual } from './virtual-id.js'

export const CLIENT_ROUTE_PREFIX = '/_dsh/zen-remote/client'

export const CLIENT_CLAIM_ROUTE = `${CLIENT_ROUTE_PREFIX}/claim`

export const CLIENT_STATUS_ROUTE = `${CLIENT_ROUTE_PREFIX}/status`

export const CLIENT_RECONNECT_ROUTE = `${CLIENT_ROUTE_PREFIX}/reconnect`

/** POST: the browser's NETWORK-RESTORED hint.
 *
 * Why this route exists: the host half runs in a plain Node process with no
 * OS network events, and the browser half cannot touch the relay client's
 * memory across the HTTP boundary. So the browser — the only place that can
 * observe `online`/`visibilitychange` — reports the hint here, and the host
 * turns it into ONE controlled probe + reconnect.
 *
 * Deliberately narrower than `reconnect`:
 *  - it first runs `probeHealth()` (authenticated GET /ping); a hint NEVER
 *    alone proves the link is back (`navigator.onLine === true` is not
 *    evidence);
 *  - only a successful probe advances to `networkRestored()`, which itself
 *    refuses outside `offline` and inside its 3s anti-storm gap;
 *  - it answers the probe outcome so the page can log/annotate it.
 *
 * It NEVER changes state by itself: `probeHealth` is read-only, and
 * `networkRestored` is the same controlled path the settings button uses. */
export const CLIENT_NETWORK_HINT_ROUTE = `${CLIENT_ROUTE_PREFIX}/network-hint`

export const CLIENT_REMOTE_STATUS_ROUTE = `${CLIENT_ROUTE_PREFIX}/remote-status`

/** GET: the redacted diagnostic report (CU-3, SPEC 方案 C) — `_meta`,
 * `config`, `status`, optional `gateway`, `logs` plates, assembled by
 * {@link assembleDebugReport} and safe to paste into a GitHub issue. Mounted
 * on BOTH roles (each answers its own report); a request that arrived
 * through the gateway is refused BEFORE dispatch (the wizard's via wall) —
 * diagnostics are a machine-local export, and the gateway must never be able
 * to fetch this machine's report for its own device table either. */
export const CLIENT_DEBUG_REPORT_ROUTE = `${CLIENT_ROUTE_PREFIX}/debug-report`

export const CLIENT_TELEMETRY_PREVIEW_ROUTE = `${CLIENT_ROUTE_PREFIX}/telemetry-preview`

export const CLIENT_TELEMETRY_ACK_ROUTE = `${CLIENT_ROUTE_PREFIX}/telemetry-ack`

export const CLIENT_TELEMETRY_STEP_ROUTE = `${CLIENT_ROUTE_PREFIX}/telemetry-step`

export const CLIENT_UNSHARE_ROUTE = `${CLIENT_ROUTE_PREFIX}/unshare`

export const CLIENT_CURRENT_SESSION_ROUTE = `${CLIENT_ROUTE_PREFIX}/current-session`

const CLIENT_LOCAL_SAVED_PATH_ROUTE = `${CLIENT_ROUTE_PREFIX}/local-saved-path`

export const CLIENT_UNPAIR_ROUTE = `${CLIENT_ROUTE_PREFIX}/unpair`

/** Prefix of the peer-role management routes. All of them sit behind
 * the same walls as the rest of the prefix, PLUS the via-marker wall before
 * dispatch: a request wearing the gateway's marker came from a remote
 * device, and NO remote device may read or write this machine's peer state.
 * The POSTs additionally run the same-origin gate; every answer is free of
 * key material (`privateKeyHex`, the invite's `joinKey`). */
export const CLIENT_PEER_PREFIX = `${CLIENT_ROUTE_PREFIX}/peer`

export const CLIENT_PEER_STATUS_ROUTE = `${CLIENT_PEER_PREFIX}/status`

export const CLIENT_PEER_JOIN_ROUTE = `${CLIENT_PEER_PREFIX}/join`

export const CLIENT_PEER_LEAVE_ROUTE = `${CLIENT_PEER_PREFIX}/leave`

export const CLIENT_PEER_TOGGLE_MOUNT_ROUTE = `${CLIENT_PEER_PREFIX}/toggle-mount`

export const CLIENT_PEER_TRUST_ROUTE = `${CLIENT_PEER_PREFIX}/trust`

export const CLIENT_PEER_REPROBE_ROUTE = `${CLIENT_PEER_PREFIX}/reprobe`

export const CLIENT_PEER_DISMISS_REVOKED_ROUTE = `${CLIENT_PEER_PREFIX}/dismiss-revoked`
export const CLIENT_PEER_PAIRING_ROUTE = `${CLIENT_PEER_PREFIX}/pairing`

/** Longest `sessionId` the current-session route accepts (T62): real ids —
 * a local `session-<uuid>` or a `zr~<serverId>~<id>` virtual id — are far
 * shorter; the cap bounds garbage, not reality. */
const MAX_CURRENT_SESSION_ID = 512

export const CLIENT_HTTP_ROUTE_PREFIX = `${CLIENT_ROUTE_PREFIX}/http/`

export const CLIENT_SERVERS_PREFIX = `${CLIENT_ROUTE_PREFIX}/servers/`

const CLAIM_TIMEOUT_MS = 10_000

const PROBE_TIMEOUT_MS = 5_000

const MAX_BODY_BYTES = 16 * 1024

export type FetchLike = (url: string | URL, init?: RequestInit) => Promise<Response>

export interface ClientHandlerOptions {
  admit: (req: IncomingMessage) => AdminAdmission
  /** The plugin ROW as apply() received it — `serverUrl` / `deviceToken` are
   * volatile, so they must be read through this at request time, never
   * snapshotted at registration. */
  getRowConfig: () => unknown
  fetchImpl?: FetchLike
  probeTimeoutMs?: number
  getServiceProbe?: () => Record<string, unknown>
  getRelayClient?: () => RelayClient | undefined
  /** MS-5 POOL mode: the multi-server relay pool. When present it REPLACES
   * the row-driven single-client facts everywhere: the paired list (not the
   * row's serverUrl/deviceToken) is the truth, claim pairs straight into the
   * pool (the token never reaches the browser), unpair/reconnect address
   * pool entries, and status / remote-status report the whole list (the
   * top level keeps the FIRST entry's fields so the existing page keeps
   * rendering). The single-`getRelayClient` form above stays exactly as it
   * was for the old wiring and the tests. */
  pool?: RelayPool
  getPluginBridgeStatusForServer?: (serverId: string | undefined, client: RelayClient) => BridgeStatus[]
  getIntercept?: () => InterceptDiagnostics | undefined
  getFetchRouteIntercept?: () => FetchRouteInterceptDiagnostics | undefined
  getPluginRouteIntercept?: () => PluginRouteInterceptDiagnostics | undefined
  getPluginBridgeStatus?: () => BridgeStatus[]
  getLocalPlugins?: () => readonly { plugin: string; version: string; adapted?: boolean; stagedVersion?: string }[]
  remoteStatusOnly?: boolean
  onCurrentSession?: (read: CurrentSessionRead, reportedLang?: 'zh' | 'en') => void
  onLocalSavedPath?: (savedPath: string) => void
  lang?: 'zh' | 'en' | (() => 'zh' | 'en') | undefined
  getLogSnapshot?: () => readonly LogRingEntry[]
  getGatewaySummary?: () => Record<string, unknown> | Promise<Record<string, unknown>>
  getProfileName?: () => string | undefined
  getPluginVersion?: () => string
  /** The live pairing cap (`resolveConfig`'s `maxServers`), read PER
   * REQUEST — the field is volatile and deliberately not a restart field, so
   * a change reaches the next request without any reload. POOL-mode mounts
   * do NOT read this for the cap: status and the claim pre-check
   * follow {@link effectiveMaxServers}, i.e. `pool.maxServers()` — the one
   * synthesis that folds the peer mode's network cap in, matching what
   * `pool.pair()` enforces. This getter answers only as the fallback for a
   * mount without a pool, or a pool predating the getter (test stubs).
   * Missing answers the historic constant 8. */
  getMaxServers?: () => number
  getPeerEngine?: () => PeerEngine | undefined
  getPeerIdentityError?: () => string | undefined
  getPeerNetwork?: () => { gatewayHttpOrigin: string; joinKey?: string | undefined } | undefined
  getPeerNetworkOrigin?: () => string | undefined
  officialPairingOrigin?: string | undefined
  pairingStateFile?: string | undefined
  /** Shared renewable pairing-credential manager. When supplied, every
   * client handler (web + CLI IPC + VAPID sync) coordinates refreshes through
   * this one instance instead of constructing a private client. */
  pairingClient?: PairingOAuthClient | undefined
  getHostedDiagnostics?: () => Record<string, unknown> | undefined
  /** Live volatile toggle reporting whether this host allows remote/PWA
   * workspace management. Defaults to `true` when omitted. */
  getAllowRemoteWorkspaceManage?: () => boolean
  /** Compute the live epoch-qualified virtual workspace ID for a server. */
  virtualizeWorkspaceId?: (serverId: string, rawWorkspaceId: string) => string
  telemetry?: TelemetryClient | undefined
}

const TELEMETRY_COUNTER_KEYS: ReadonlySet<keyof TelemetryDailyCounters> = new Set([
  'mobileVisits',
  'shareImageExports',
  'remoteUploads',
  'pushesSent',
  'cliSetupRuns',
  'cliStatusRuns',
])

function isAllowedEnum<T extends string>(value: unknown, allowed: readonly T[]): value is T {
  return typeof value === 'string' && (allowed as readonly string[]).includes(value)
}

function mapPairingErrorToTelemetry(code: string): TelemetryErrorCode {
  const lower = code.toLowerCase()
  if (lower.includes('denied') || lower.includes('reject')) return 'oauth_denied'
  if (lower.includes('expir')) return 'oauth_expired'
  if (lower.includes('cancel')) return 'oauth_canceled'
  if (lower.includes('timeout')) return 'timeout'
  if (lower.includes('network') || lower.includes('unreach') || lower.includes('unavailable')) return 'network_error'
  return 'oauth_failed'
}

function mapClaimOutcomeToTelemetry(code: string): TelemetryErrorCode {
  if (code === 'role-mismatch') return 'claim_role_mismatch'
  if (code === 'bad-code' || code === 'locked') return 'claim_rejected'
  return 'unknown'
}

export type ClientHandler = (req: IncomingMessage, res: ServerResponse) => Promise<void>

class ClientRouteError extends Error {
  readonly status: number
  readonly code: string

  constructor(status: number, code: string, message: string) {
    super(message)
    this.name = 'ClientRouteError'
    this.status = status
    this.code = code
  }
}

/**
 * Read the whole body under the cap and demand one JSON object. Same contract
 * as the admin routes' reader: an empty body counts as `{}`, a declared
 * oversized body length is refused before a byte is read, and the streaming
 * cap stays as the chunked-body guard.
 */
async function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  const result = await readJsonObjectBody(req, {
    maxBytes: MAX_BODY_BYTES,
    emptyBodyMode: 'trimmed-whitespace',
    oversizeMode: 'abort',
  })
  if (result.kind === 'too-large') {
    throw new ClientRouteError(400, 'bad-request', `request body exceeds the ${MAX_BODY_BYTES}-byte limit`)
  }
  if (result.kind === 'invalid') {
    throw new ClientRouteError(
      400,
      'bad-request',
      result.reason === 'not-object' ? 'request body must be a JSON object' : 'request body must be valid JSON',
    )
  }
  return result.body
}

function stringOrEmpty(value: unknown): string {
  return typeof value === 'string' ? value : ''
}

/**
 * Write one relayed upstream answer (T41b): the underlying `/api` route's
 * status with its body as received, and a content type held to JSON — the
 * two registered routes answer JSON, and a compromised server must not land
 * a scriptable type (`text/html`) on this same-origin browser path (T41b-fix),
 * so anything else downgrades to inert `text/plain`. `nosniff` backs the
 * downgrade up, and the no-store discipline every route here answers with.
 */
function respondUpstream(res: ServerResponse, result: RelayHttpResult): void {
  const bytes = Buffer.from(result.body, 'utf8')
  const mediaType = result.contentType?.split(';', 1)[0]?.trim().toLowerCase()
  const contentType =
    mediaType === 'application/json' && result.contentType !== undefined ? result.contentType : 'text/plain; charset=utf-8'
  res.setHeader('Content-Type', contentType)
  res.setHeader('Content-Length', String(bytes.length))
  res.setHeader('Cache-Control', 'no-store')
  res.setHeader('X-Content-Type-Options', 'nosniff')
  res.writeHead(result.status)
  res.end(bytes)
}

/**
 * Map one relay failure onto the plain-HTTP answer (T41b): the four
 * link-level codes mean "the server chain is not usable" (503
 * `remote-offline`); a refusal the relay route itself answered keeps ITS
 * status and code (an unshared session is the relay's 403 `not-shared`,
 * verbatim); anything else is a bug and answers a bare 502.
 */
function handshakeExtras(info: RelayClient['handshakeInfo']): Record<string, unknown> {
  if (info === undefined) return {}
  return {
    ...(info.capabilities !== undefined ? { capabilities: [...info.capabilities] } : {}),
    ...(info.hostPlatform !== undefined ? { hostPlatform: info.hostPlatform } : {}),
    ...(info.hostHome !== undefined ? { hostHome: info.hostHome } : {}),
    ...(typeof info.dshVersion === 'string' && info.dshVersion !== '' ? { dshVersion: info.dshVersion } : {}),
  }
}

function serializeRemoteBridgeStatus(status: BridgeStatus): Record<string, unknown> {
  return {
    plugin: status.plugin,
    bridged: status.bridged,
    ...(status.reason !== undefined ? { reason: status.reason } : {}),
    localVersion: typeof status.localVersion === 'string' ? status.localVersion : '',
    ...(status.serverVersion !== undefined ? { serverVersion: status.serverVersion } : {}),
    ...(status.compatibility !== undefined ? { compatibility: status.compatibility } : {}),
  }
}

type WorkspaceProxyAction =
  | 'fs/list'
  | 'fs/mkdir'
  | 'workspaces/create'
  | 'workspaces/check-resources'
  | 'workspaces/edit'
  | 'workspaces/delete'

interface WorkspaceProxySpec {
  readonly requiredCapability: 'directory-picker/browse' | 'workspace/manage'
  readonly unsupportedMessage: string
  readonly hasWorkspaceId: boolean
}

const WORKSPACE_PROXY_SPECS: Record<WorkspaceProxyAction, WorkspaceProxySpec> = {
  'fs/list': {
    requiredCapability: 'directory-picker/browse',
    unsupportedMessage: 'Remote directory browsing is not available on this server',
    hasWorkspaceId: false,
  },
  'fs/mkdir': {
    requiredCapability: 'directory-picker/browse',
    unsupportedMessage: 'Remote directory browsing is not available on this server',
    hasWorkspaceId: false,
  },
  'workspaces/create': {
    requiredCapability: 'workspace/manage',
    unsupportedMessage: 'Remote workspace management is not available on this server',
    hasWorkspaceId: false,
  },
  'workspaces/check-resources': {
    requiredCapability: 'workspace/manage',
    unsupportedMessage: 'Remote workspace management is not available on this server',
    hasWorkspaceId: true,
  },
  'workspaces/edit': {
    requiredCapability: 'workspace/manage',
    unsupportedMessage: 'Remote workspace management is not available on this server',
    hasWorkspaceId: true,
  },
  'workspaces/delete': {
    requiredCapability: 'workspace/manage',
    unsupportedMessage: 'Remote workspace management is not available on this server',
    hasWorkspaceId: true,
  },
}

const WORKSPACE_PROXY_ROUTE_RE = /^([^/]+)\/(fs\/list|fs\/mkdir|workspaces\/create|workspaces\/check-resources|workspaces\/edit|workspaces\/delete)$/

function isWorkspaceProxyRoute(route: string): boolean {
  if (!route.startsWith(CLIENT_SERVERS_PREFIX)) return false
  const match = WORKSPACE_PROXY_ROUTE_RE.exec(route.slice(CLIENT_SERVERS_PREFIX.length))
  if (match === null) return false
  const action = match[2] as WorkspaceProxyAction
  return Object.prototype.hasOwnProperty.call(WORKSPACE_PROXY_SPECS, action)
}

function isDirResourceArray(value: unknown): value is readonly RelayDirResourceInput[] {
  return (
    Array.isArray(value) &&
    value.every((entry) => isPlainObject(entry) && entry.kind === 'dir' && typeof entry.path === 'string')
  )
}

function respondWorkspaceRelayError(res: ServerResponse, error: unknown): void {
  if (error instanceof RelayError) {
    if (error.code === 'aborted') return
    if (error.code === 'offline' || error.code === 'unpaired') {
      responseJson(res, 409, { ok: false, error: { code: 'remote-offline', message: error.message } })
      return
    }
    if (error.code === 'revoked') {
      responseJson(res, 401, { ok: false, error: { code: 'revoked', message: error.message } })
      return
    }
    if (error.code === 'incompatible') {
      responseJson(res, 409, { ok: false, error: { code: 'incompatible', message: error.message } })
      return
    }
    if (error.code === 'timeout' || error.code === 'request-timeout') {
      responseJson(res, 504, { ok: false, error: { code: 'timeout', message: error.message } })
      return
    }
    if (error.status !== undefined && error.status >= 400 && error.status <= 599) {
      responseJson(res, error.status, { ok: false, error: { code: error.code, message: error.message } })
      return
    }
  }
  responseJson(res, 502, { ok: false, error: { code: 'internal', message: 'Unexpected relay error' } })
}

function mapWorkspaceProxyFailure(res: ServerResponse, error: unknown): void {
  if (res.writableEnded || res.destroyed) return
  respondWorkspaceRelayError(res, error)
}

async function dispatchWorkspaceProxy(
  client: RelayClient,
  action: WorkspaceProxyAction,
  body: Record<string, unknown>,
  rawWorkspaceId: string | undefined,
  signal: AbortSignal,
): Promise<{ status: number; body: Record<string, unknown> } | { badRequest: string }> {
  switch (action) {
    case 'fs/list': {
      if (body.path !== undefined && typeof body.path !== 'string') {
        return { badRequest: 'path must be a string' }
      }
      if (body.includeHidden !== undefined && typeof body.includeHidden !== 'boolean') {
        return { badRequest: 'includeHidden must be a boolean' }
      }
      return await client.fsList(
        {
          ...(body.path !== undefined ? { path: body.path } : {}),
          ...(body.includeHidden !== undefined ? { includeHidden: body.includeHidden } : {}),
        },
        signal,
      )
    }
    case 'fs/mkdir': {
      if (typeof body.path !== 'string' || typeof body.name !== 'string') {
        return { badRequest: 'path and name must be strings' }
      }
      return await client.fsMkdir({ path: body.path, name: body.name }, signal)
    }
    case 'workspaces/create': {
      if (typeof body.path !== 'string') {
        return { badRequest: 'path must be a string' }
      }
      if (body.title !== undefined && typeof body.title !== 'string') {
        return { badRequest: 'title must be a string' }
      }
      return await client.workspaceCreate(
        {
          path: body.path,
          ...(body.title !== undefined ? { title: body.title } : {}),
        },
        signal,
      )
    }
    case 'workspaces/check-resources': {
      if (!isDirResourceArray(body.resources)) {
        return { badRequest: 'resources must be an array of dir entries' }
      }
      return await client.workspaceCheckResources({ workspaceId: rawWorkspaceId!, resources: body.resources }, signal)
    }
    case 'workspaces/edit': {
      if (body.title !== undefined && typeof body.title !== 'string') {
        return { badRequest: 'title must be a string' }
      }
      if (body.resources !== undefined && !isDirResourceArray(body.resources)) {
        return { badRequest: 'resources must be an array of dir entries' }
      }
      return await client.workspaceEdit(
        {
          workspaceId: rawWorkspaceId!,
          ...(body.title !== undefined ? { title: body.title } : {}),
          ...(body.resources !== undefined ? { resources: body.resources } : {}),
        },
        signal,
      )
    }
    case 'workspaces/delete': {
      return await client.workspaceDelete({ workspaceId: rawWorkspaceId! }, signal)
    }
  }
}

function rewriteWorkspaceProxyBody(
  action: WorkspaceProxyAction,
  serverId: string,
  requestBody: Record<string, unknown>,
  result: RelayJsonResult,
  virtualizeWorkspaceId: ((serverId: string, rawWorkspaceId: string) => string) | undefined,
  targetVirtualWorkspaceId?: string,
): Record<string, unknown> {
  if (result.body.ok !== true) return result.body
  const virtWs = (rawId: string): string => virtualizeWorkspaceId?.(serverId, rawId) ?? toVirtual(serverId, rawId)
  if (action === 'workspaces/create') {
    const workspace = isPlainObject(result.body.workspace) ? result.body.workspace : undefined
    const rawWsId = workspace !== undefined && typeof workspace.workspaceId === 'string' && workspace.workspaceId !== ''
      ? workspace.workspaceId
      : undefined
    const rawSessionId = typeof result.body.sessionId === 'string' && result.body.sessionId !== ''
      ? result.body.sessionId
      : undefined
    return {
      ...result.body,
      ...(rawWsId !== undefined ? { virtualWorkspaceId: virtWs(rawWsId) } : {}),
      virtualSessionId: rawSessionId !== undefined ? toVirtual(serverId, rawSessionId) : null,
    }
  }
  if (action === 'workspaces/edit') {
    const workspace = isPlainObject(result.body.workspace) ? result.body.workspace : undefined
    const rawWsId = workspace !== undefined && typeof workspace.workspaceId === 'string' && workspace.workspaceId !== ''
      ? workspace.workspaceId
      : undefined
    return {
      ...result.body,
      ...(rawWsId !== undefined
        ? {
            virtualWorkspaceId:
              targetVirtualWorkspaceId !== undefined && fromVirtual(targetVirtualWorkspaceId)?.id.replace(/^#\d+~/, '') === rawWsId
                ? targetVirtualWorkspaceId
                : virtWs(rawWsId),
          }
        : {}),
    }
  }
  if (action === 'workspaces/delete') {
    const unsharedIds = Array.isArray(result.body.unsharedSessionIds)
      ? result.body.unsharedSessionIds.filter((id): id is string => typeof id === 'string' && id !== '')
      : []
    return {
      ...result.body,
      virtualWorkspaceId: targetVirtualWorkspaceId ?? requestBody.workspaceId,
      unsharedVirtualSessionIds: unsharedIds.map((id) => toVirtual(serverId, id)),
    }
  }
  return result.body
}

function respondRelayFailure(res: ServerResponse, error: unknown): void {
  if (error instanceof RelayError) {
    if (error.code === 'offline' || error.code === 'unpaired' || error.code === 'revoked' || error.code === 'incompatible') {
      responseJson(res, 503, { ok: false, error: { code: 'remote-offline' } })
      return
    }
    if (error.status !== undefined && error.status >= 400 && error.status <= 599) {
      responseJson(res, error.status, { ok: false, error: { code: error.code } })
      return
    }
  }
  responseJson(res, 502, { ok: false, error: { code: 'internal' } })
}

async function probe(fetchImpl: FetchLike, serverUrl: string, token: string, timeoutMs = PROBE_TIMEOUT_MS): Promise<ProbeState> {
  let response: Response
  try {
    response = await fetchImpl(serverUrl.replace(/\/+$/u, '') + RELAY_PING_PATH, {
      method: 'GET',
      headers: { authorization: `Bearer ${token}` },
      // A wrong server must not walk the probe through a redirect chain.
      redirect: 'manual',
      signal: AbortSignal.timeout(timeoutMs),
    })
  } catch {
    return classifyProbe({ kind: 'error' })
  }
  const text = await response.text().catch(() => undefined)
  let body: unknown
  if (text !== undefined) {
    try {
      body = JSON.parse(text)
    } catch {
      body = undefined
    }
  }
  return classifyProbe({ kind: 'response', status: response.status, body })
}

function respondClaim(res: ServerResponse, outcome: ClaimOutcome, serverUrl: string): void {
  if (outcome.ok) {
    responseJson(res, 200, { ...outcome, serverUrl })
    return
  }
  responseJson(res, 200, outcome)
}

/**
 * Map one relay failure onto the status vocabulary (T23a-fix, extended by
 * T43): ONLY the gateway's unpaired wall is `revoked`. A server that refuses
 * the relay prefix or speaks another protocol version answers
 * `incompatible` — the settings page renders it with its own "upgrade both
 * ends" copy. The relay route's own 401 `relay-unauthorized` is a
 * server-side secret fault, and every other odd shape lands in `unexpected`
 * — never in a verdict that would unpair a validly-paired device. Transport
 * death is `unreachable`.
 */
function probeStateOfRelayError(error: unknown): ProbeState | 'unpaired' | 'incompatible' {
  if (error instanceof RelayError) {
    if (error.code === 'revoked') return 'revoked'
    if (error.code === 'offline') return 'unreachable'
    if (error.code === 'unpaired') return 'unpaired'
    if (error.code === 'incompatible') return 'incompatible'
  }
  return 'unexpected'
}

function deviceStatusBody(
  state: string,
  info: { serverName: string; deviceName?: string; dshVersion?: string },
  serverUrl: string,
  deviceNameSyncing: boolean,
): Record<string, unknown> {
  return {
    state,
    serverName: info.serverName,
    serverUrl,
    deviceName: !deviceNameSyncing && typeof info.deviceName === 'string' ? info.deviceName : '',
    ...(typeof info.dshVersion === 'string' && info.dshVersion !== '' ? { dshVersion: info.dshVersion } : {}),
  }
}

/**
 * One live handshake bounded by the probe timeout. An abandoned connect
 * keeps running in the background — its result lands in the relay client's
 * state and digest either way — but the status answer never waits longer
 * than a probe would have.
 */
async function withProbeTimeout<T>(promise: Promise<T>, timeoutMs = PROBE_TIMEOUT_MS): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new RelayError('offline', `no handshake within ${timeoutMs} ms`)), timeoutMs)
        if (typeof timer.unref === 'function') timer.unref()
      }),
    ])
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}

/**
 * The relay client's live state in the `remote-status` vocabulary (T34):
 * `connecting` and `incompatible` report as `offline` — both are "the link
 * is not serving, recovery pending" as far as a remote session is concerned.
 * No relay client wired (a host role) is `unpaired`, the honest "no
 * connection configured".
 */
function remoteStatusStateOf(relay: RelayClient | undefined): 'online' | 'offline' | 'revoked' | 'unpaired' {
  if (relay === undefined) return 'unpaired'
  switch (relay.state) {
    case 'online':
      return 'online'
    case 'revoked':
      return 'revoked'
    case 'unpaired':
      return 'unpaired'
    default:
      return 'offline'
  }
}

function diagnosticsDecorator(
  options: ClientHandlerOptions,
  compatRelay: RelayClient | undefined,
  pluginBridgeOverride?: BridgeStatus[],
): (body: Record<string, unknown>) => Record<string, unknown> {
  const intercept = options.getIntercept?.()
  const fetchRouteIntercept = options.getFetchRouteIntercept?.()
  const serviceProbe = options.getServiceProbe?.()
  const pluginRouteIntercept = options.getPluginRouteIntercept?.()
  const compat =
    compatRelay?.compat !== undefined || (intercept?.incompatibleCalls.length ?? 0) > 0
      ? {
          identical: compatRelay?.compat?.identical ?? [],
          different: compatRelay?.compat?.different ?? [],
          unavailable: compatRelay?.compat?.unavailable ?? [],
          incompatibleCalls: intercept?.incompatibleCalls ?? [],
        }
      : undefined
  const localDshVersion = resolveDshVersion()
  const localPlugins = options.getLocalPlugins?.()
  const compatPolicy = serializeCompatPolicyBundle(resolveCompatPolicy(process.env))
  return (body: Record<string, unknown>): Record<string, unknown> => {
    let next: Record<string, unknown> = {
      ...body,
      pluginBridge: pluginBridgeOverride ?? options.getPluginBridgeStatus?.() ?? [],
      ...(localDshVersion !== '' ? { localDshVersion } : {}),
      ...(localPlugins !== undefined
        ? {
            localPlugins: localPlugins.map((entry) => ({
              plugin: entry.plugin,
              version: entry.version,
              ...(entry.adapted !== undefined ? { adapted: entry.adapted } : {}),
              ...(typeof entry.stagedVersion === 'string' && entry.stagedVersion !== ''
                ? { stagedVersion: entry.stagedVersion }
                : {}),
            })),
          }
        : {}),
      compatPolicy,
    }
    if (intercept !== undefined) next = { ...next, intercept }
    if (fetchRouteIntercept !== undefined) next = { ...next, fetchRouteIntercept }
    if (serviceProbe !== undefined) next = { ...next, serviceProbe }
    if (pluginRouteIntercept !== undefined) next = { ...next, pluginRouteIntercept }
    return compat === undefined ? next : { ...next, compat }
  }
}

function poolServerStatus(entry: RelayPoolEntryView, options: ClientHandlerOptions): Record<string, unknown> {
  const client = entry.client
  const dshVersion = client.handshakeInfo?.dshVersion
  const body: Record<string, unknown> = {
    entryId: entry.entryId,
    serverId: entry.serverId,
    serverUrl: entry.serverUrl,
    serverName: entry.serverName ?? '',
    displayName: entry.displayName,
    state: client.state,
    nextRetryAt: client.nextRetryAt ?? null,
    ...(typeof dshVersion === 'string' && dshVersion !== '' ? { dshVersion } : {}),
    ...(client.lastError !== undefined ? { lastError: client.lastError } : {}),
    ...(client.compat !== undefined
      ? { compat: { identical: client.compat.identical, different: client.compat.different, unavailable: client.compat.unavailable } }
      : {}),
    pluginBridge: options.getPluginBridgeStatusForServer?.(entry.serverId, client) ?? [],
  }
  return body
}

/**
 * The EFFECTIVE pairing cap for a pool-mode mount: the pool's own
 * `maxServers()` is the one synthesis point that folds the peer mode's
 * network-reported `maxPeersFromGateway` into the configured value, and
 * `pool.pair()` enforces exactly that number — so the status body and the
 * claim pre-check must read the SAME source, not the raw config value (two
 * truths would let the pre-check admit what pair refuses, or the reverse).
 * The live config getter (then the historic constant) answers only when
 * there is no pool, or the pool predates the getter (test stubs).
 */
function effectiveMaxServers(pool: RelayPool | undefined, options: ClientHandlerOptions): number {
  if (pool !== undefined && typeof pool.maxServers === 'function') return pool.maxServers()
  return options.getMaxServers?.() ?? MAX_PAIRED_SERVERS
}

async function poolStatusBodyOf(options: ClientHandlerOptions): Promise<Record<string, unknown>> {
  const pool = options.pool as RelayPool
  const entries = pool.entries()
  const first = entries[0]
  const bridgeOverride = first !== undefined
    ? options.getPluginBridgeStatusForServer?.(first.serverId, first.client) ?? []
    : []
  const withDiagnostics = diagnosticsDecorator(options, first?.client, bridgeOverride)
  const servers = entries.map((entry) => poolServerStatus(entry, options))
  const maxServers = effectiveMaxServers(pool, options)
  if (first === undefined) {
    return withDiagnostics({ state: 'unpaired', maxServers, servers })
  }
  const body = deviceStatusBody(
    first.client.state,
    {
      serverName: first.serverName ?? '',
      deviceName: first.client.handshakeInfo?.deviceName,
      dshVersion: first.client.handshakeInfo?.dshVersion,
    },
    first.serverUrl,
    first.client.deviceNameSyncing,
  )
  if (first.client.nextRetryAt !== null && first.client.nextRetryAt !== undefined) body.nextRetryAt = first.client.nextRetryAt
  if (first.client.lastError !== undefined) body.lastError = first.client.lastError
  return withDiagnostics({ ...body, maxServers, servers })
}

function peerViewPath(state: PeerMemberState, path: PeerMemberPath): 'lan' | 'p2p' | 'relay' | 'mismatch' | 'offline' {
  if (state === 'identity-mismatch') return 'mismatch'
  if (state === 'disabled') return 'offline'
  if (path === 'lan' || path === 'p2p' || path === 'relay') return path
  return 'offline'
}

/**
 * The peer/status body's `sync` object (PS-3a): five non-negative integer
 * counts derived directly from the engine snapshot and pool state — no 7×14
 * derived state/reason matrix. No pool (or a double lacking entry lookups)
 * means the field stays absent rather than guessing.
 */
function peerSyncBodyOf(status: PeerEngineStatus, pool: RelayPool | undefined): Record<string, number> | undefined {
  if (pool === undefined) return undefined
  if (typeof pool.getByEntryId !== 'function' || typeof pool.isVirtual !== 'function') return undefined
  let readyCount = 0
  let mountedCandidateCount = 0
  let candidateCount = 0
  let ignoredCount = 0
  let mismatchCount = 0
  for (const peer of status.peers) {
    if (peer.state === 'identity-mismatch') {
      mismatchCount += 1
      continue
    }
    if (peer.state === 'disabled') {
      ignoredCount += 1
      continue
    }
    candidateCount += 1
    const view = peer.mounted ? pool.getByEntryId(peer.nodeId) : undefined
    if (view === undefined || !pool.isVirtual(peer.nodeId)) continue
    mountedCandidateCount += 1
    if (view.client.state === 'online') readyCount += 1
  }
  return { readyCount, mountedCandidateCount, candidateCount, ignoredCount, mismatchCount }
}

function peerStatusBodyOf(engine: PeerEngine, options: ClientHandlerOptions): Record<string, unknown> {
  const status = engine.status()
  const peers = status.peers.map((peer) => ({
    nodeId: peer.nodeId,
    name: peer.name,
    mounted: peer.mounted,
    path: peerViewPath(peer.state, peer.path),
    rttMs: peer.rttMs,
    directRttMs: peer.directRttMs,
    directDemoted: peer.directDemoted,
    directDemoteReason: peer.directDemoteReason,
    ...(peer.pluginVersion !== undefined ? { pluginVersion: peer.pluginVersion } : {}),
  }))
  const peerNet = options.getPeerNetwork?.()
  const gatewayOrigin = peerNet?.gatewayHttpOrigin ?? options.getPeerNetworkOrigin?.()
  const officialOrigin = options.officialPairingOrigin ?? OFFICIAL_PAIRING_ORIGIN
  const joinedOfficialViaInvite =
    status.networkId !== null
    && peerNet !== undefined
    && isOfficialGatewayHost(peerNet.gatewayHttpOrigin, officialOrigin)
    && (!isOfficialGatewayOrigin(peerNet.gatewayHttpOrigin, officialOrigin) || peerNet.joinKey !== undefined)
  const maxServers = effectiveMaxServers(options.pool, options)
  const mountedCount = status.peers.filter((peer) => peer.mounted).length
  const sync = peerSyncBodyOf(status, options.pool)
  const versionSync =
    status.versionSync !== undefined
      ? {
          ...status.versionSync,
          gatewayConsoleUrl: sanitizeConsoleOrigin(gatewayOrigin ?? ''),
        }
      : undefined
  return {
    configured: status.networkId !== null,
    nodeId: status.nodeId,
    gatewayState: status.gatewayState,
    ...(typeof status.deniedReason === 'string' && status.deniedReason !== '' ? { deniedReason: status.deniedReason } : {}),
    ...(status.clockSkew === true ? { clockSkew: true } : {}),
    ...(status.pauseReason === 'member' || status.pauseReason === 'quota' ? { pauseReason: status.pauseReason } : {}),
    ...(status.relayQuotaExhausted === true ? { relayQuotaExhausted: true } : {}),
    ...(status.revokedNotice !== undefined && status.revokedNotice !== null ? { revokedNotice: status.revokedNotice } : {}),
    ...(status.networkId !== null ? { networkId: status.networkId } : {}),
    ...(gatewayOrigin !== undefined && status.networkId !== null ? { gatewayOrigin } : {}),
    maxPeers: status.maxPeers,
    directCapMs: status.directCapMs,
    directCapSource: status.directCapSource,
    ...(typeof status.forceRelay === 'boolean' ? { forceRelay: status.forceRelay } : {}),
    ...(typeof status.relayRoute === 'string' ? { relayRoute: status.relayRoute } : {}),
    ...(status.preferredRelayId !== undefined ? { preferredRelayId: status.preferredRelayId } : {}),
    ...(status.relayEdgeProbes !== undefined ? { relayEdgeProbes: status.relayEdgeProbes } : {}),
    ...(status.natType !== undefined ? { natType: status.natType } : {}),
    maxServers,
    mountedCount,
    limitReached: mountedCount >= maxServers,
    peers,
    ...(sync !== undefined ? { sync } : {}),
    ...(versionSync !== undefined ? { versionSync } : {}),
    ...(joinedOfficialViaInvite ? { joinedOfficialViaInvite: true } : {}),
  }
}

async function statusBodyOf(options: ClientHandlerOptions): Promise<Record<string, unknown>> {
  const fetchImpl: FetchLike = options.fetchImpl ?? ((url, init) => fetch(url, init))
  if (options.pool !== undefined) return poolStatusBodyOf(options)
  const compatRelay = options.getRelayClient?.()
  const withDiagnostics = diagnosticsDecorator(options, compatRelay)
  const row = options.getRowConfig()
  const record = row !== null && typeof row === 'object' && !Array.isArray(row) ? row as Record<string, unknown> : {}
  const serverUrl = stringOrEmpty(unwrapVolatile(record.serverUrl)).trim()
  const token = stringOrEmpty(unwrapVolatile(record.deviceToken))
  if (token === '' || serverUrl === '') {
    return withDiagnostics({ state: 'unpaired' })
  }
  const normalized = normalizeServerUrl(serverUrl)
  if (!normalized.ok) {
    return withDiagnostics({ state: 'invalid-url' })
  }
  const relay = options.getRelayClient?.()
  if (relay === undefined) {
    const state = await probe(fetchImpl, normalized.url, token, options.probeTimeoutMs)
    return withDiagnostics({ state, serverUrl: normalized.url })
  }
  if (
    relay.state === 'online' &&
    relay.handshakeInfo !== undefined &&
    relay.lastHandshakeDigest !== undefined &&
    relay.lastHandshakeDigest === relayCredentialsDigest(normalized.url, token)
  ) {
    return withDiagnostics(deviceStatusBody(relay.state, relay.handshakeInfo, normalized.url, relay.deviceNameSyncing))
  }
  try {
    const info = await withProbeTimeout(relay.connect(), options.probeTimeoutMs)
    return withDiagnostics(deviceStatusBody('online', info, normalized.url, relay.deviceNameSyncing))
  } catch (error) {
    const body: Record<string, unknown> = { state: probeStateOfRelayError(error), serverUrl: normalized.url }
    if (relay.nextRetryAt !== null && relay.nextRetryAt !== undefined) body.nextRetryAt = relay.nextRetryAt
    if (relay.lastError !== undefined) body.lastError = relay.lastError
    return withDiagnostics(body)
  }
}

const GATEWAY_SELECTION_TTL_MS = 5 * 60_000
const MAX_GATEWAY_SELECTIONS = 32

interface GatewayNetworkCandidate {
  id: string
  name: string
  admissionMode: string
  joinKey?: string
  ownerPermit?: string
}

interface GatewaySelectionEntry {
  expiresAt: number
  rawHost: string
  hostname: string
  port: number
  tls: boolean
  networks: GatewayNetworkCandidate[]
}

async function isValidGatewayPing(res: Response): Promise<boolean> {
  if (res.status !== 200) return false
  try {
    const rawJson = JSON.parse(await res.text()) as unknown
    if (rawJson === null || typeof rawJson !== 'object' || Array.isArray(rawJson)) return false
    const record = rawJson as Record<string, unknown>
    if (record.ok !== true) return false
    if (record.gateway === true) return true
    const data = record.data
    return data !== null && typeof data === 'object' && !Array.isArray(data) && (data as Record<string, unknown>).gateway === true
  } catch {
    return false
  }
}

function extractGatewaySessionCookie(headers: Headers): string | undefined {
  const withGetSetCookie = headers as unknown as { getSetCookie?: () => string[] }
  const lines = typeof withGetSetCookie.getSetCookie === 'function'
    ? withGetSetCookie.getSetCookie()
    : (() => {
        const single = headers.get('set-cookie')
        return single !== null && single !== '' ? [single] : []
      })()
  for (const line of lines) {
    const match = /(?:^|[,\s])(zr_gw_session=[^;\s,]+)/u.exec(line)
    if (match) return match[1]
  }
  for (const line of lines) {
    const first = line.split(';', 1)[0]?.trim()
    if (first && first.includes('=') && !/^(expires|path|domain|max-age|samesite|secure|httponly)=/i.test(first)) {
      return first
    }
  }
  return undefined
}

function parseGatewayNetworkList(rawJson: unknown): GatewayNetworkCandidate[] | null {
  if (rawJson === null) return null
  let rawList: unknown
  if (Array.isArray(rawJson)) {
    rawList = rawJson
  } else if (typeof rawJson === 'object') {
    const record = rawJson as Record<string, unknown>
    if (record.ok === true && Array.isArray(record.data)) {
      rawList = record.data
    } else if (
      record.ok === true
      && record.data !== null
      && typeof record.data === 'object'
      && !Array.isArray(record.data)
      && Array.isArray((record.data as Record<string, unknown>).networks)
    ) {
      rawList = (record.data as Record<string, unknown>).networks
    } else if (Array.isArray(record.networks)) {
      rawList = record.networks
    }
  }
  if (!Array.isArray(rawList)) return null
  const networks: GatewayNetworkCandidate[] = []
  for (const item of rawList) {
    if (
      item === null
      || typeof item !== 'object'
      || Array.isArray(item)
      || typeof (item as { id?: unknown }).id !== 'string'
      || !/^[0-9a-f]{16}$/i.test((item as { id: string }).id)
      || typeof (item as { name?: unknown }).name !== 'string'
    ) {
      return null
    }
    const row = item as Record<string, unknown>
    const admissionMode = typeof row.admissionMode === 'string' && row.admissionMode !== '' ? row.admissionMode : 'manual'
    const joinKey =
      admissionMode === 'manual'
        ? undefined
        : typeof row.joinKey === 'string' && row.joinKey !== ''
          ? row.joinKey
          : typeof row.joinUri === 'string'
            ? parseInviteUri(row.joinUri)?.joinKey
            : undefined
    networks.push({
      id: (row.id as string).toLowerCase(),
      name: row.name as string,
      admissionMode,
      ...(joinKey !== undefined && joinKey !== '' ? { joinKey } : {}),
    })
  }
  return networks
}

function synthesizeGatewayInvite(
  host: { rawHost: string; hostname: string; port: number; tls: boolean },
  network: GatewayNetworkCandidate,
): string {
  if (network.ownerPermit === undefined && network.admissionMode !== 'manual' && network.joinKey !== undefined && network.joinKey !== '') {
    return formatInviteUri({
      host: `${host.rawHost}:${host.port}`,
      networkId: network.id,
      tls: host.tls,
      joinKey: network.joinKey,
    })
  }
  return buildKeylessInviteUri({
    rawHost: host.rawHost,
    hostname: host.hostname,
    port: host.port,
    tls: host.tls,
    networkId: network.id,
  })
}

/**
 * Build the client route handler for one plugin row. The returned handler
 * owns the full response lifecycle of every request under
 * {@link CLIENT_ROUTE_PREFIX} and never throws.
 */
export function createClientHandler(options: ClientHandlerOptions): ClientHandler {
  const fetchImpl: FetchLike = options.fetchImpl ?? ((url, init) => fetch(url, init))
  const selectionCache = new Map<string, GatewaySelectionEntry>()
  const pairingStorage = options.pairingStateFile === undefined ? undefined : {
    load: () => readPairingOAuth(options.pairingStateFile!),
    save: (record: Parameters<typeof writePairingOAuth>[1]) => writePairingOAuth(options.pairingStateFile!, record),
    clear: () => writePairingOAuth(options.pairingStateFile!, undefined),
    clearIfMatches: (expected: Parameters<typeof clearPairingOAuthIfMatches>[1]) => {
      clearPairingOAuthIfMatches(options.pairingStateFile!, expected)
    },
  }
  const pairing = options.pairingClient ?? new PairingOAuthClient((url, init) => fetchImpl(String(url), init), pairingStorage)
  const resolveLang = (): 'zh' | 'en' => {
    const value = typeof options.lang === 'function' ? options.lang() : options.lang
    return value === 'en' ? 'en' : 'zh'
  }
  const mismatchMessage = (): string =>
    resolveLang() === 'en' ? 'This remote session belongs to another server' : '此远程会话属于其他主服务端'
  return async (req, res) => {
    const admission = options.admit(req)
    if ('rejection' in admission) {
      responseJson(res, admission.rejection, {
        ok: false,
        error: { code: admitRejectionCode(admission.rejection) },
      })
      return
    }
    const route = new URL(req.url ?? '/', 'http://dsh.internal').pathname
    const method = req.method ?? 'GET'
    try {
      // Unified gateway-via wall BEFORE any dispatch (except
      // remote-status, which is the mobile/remote device's own read-only
      // status endpoint, and the 6 mounted-server workspace proxy routes).
      // For workspace proxy routes, via-gateway POST is NOT refused when
      // this node's allowRemoteWorkspaceManage is enabled; the route handler
      // still enforces admit, POST, sameOriginPost, pool lookup, online
      // state, target capability, and fromVirtual matching, while the
      // target host enforces its own allowRemoteWorkspaceManage and
      // remoteWorkspaceRoots. When this node's toggle is false, the wall
      // rejects 403 via-gateway BEFORE sameOriginPost and pool lookup.
      // Every other /client/* route remains unconditionally blocked.
      if (route !== CLIENT_REMOTE_STATUS_ROUTE && req.headers['x-zen-remote-via'] !== undefined) {
        const allowViaWorkspaceProxy = isWorkspaceProxyRoute(route)
          && (options.getAllowRemoteWorkspaceManage?.() ?? true)
        if (!allowViaWorkspaceProxy) {
          responseJson(res, 403, {
            ok: false,
            error: {
              code: 'via-gateway',
              message: resolveLang() === 'en' ? 'This setting can only be accessed on this machine' : '此设置只能在本机查看和修改',
            },
          })
          return
        }
      }
      const isTelemetryRoute = (
        route === CLIENT_TELEMETRY_PREVIEW_ROUTE
        || route === CLIENT_TELEMETRY_ACK_ROUTE
        || route === CLIENT_TELEMETRY_STEP_ROUTE
      )
      if (
        options.remoteStatusOnly === true
        && route !== CLIENT_REMOTE_STATUS_ROUTE
        && route !== CLIENT_DEBUG_REPORT_ROUTE
        && !isTelemetryRoute
      ) {
        responseJson(res, 404, { ok: false, error: { code: 'not-found', message: 'Unknown client route' } })
        return
      }
      if (route === CLIENT_TELEMETRY_PREVIEW_ROUTE) {
        const telemetry = options.telemetry
        if (telemetry === undefined) {
          responseJson(res, 404, { ok: false, error: { code: 'not-found', message: 'Unknown client route' } })
          return
        }
        if (method !== 'GET') {
          res.setHeader('Allow', 'GET')
          responseJson(res, 405, { ok: false, error: { code: 'method-not-allowed', message: 'Use GET' } })
          return
        }
        responseJson(res, 200, telemetry.preview())
        return
      }
      if (route === CLIENT_TELEMETRY_ACK_ROUTE) {
        const telemetry = options.telemetry
        if (telemetry === undefined) {
          responseJson(res, 404, { ok: false, error: { code: 'not-found', message: 'Unknown client route' } })
          return
        }
        if (method !== 'POST') {
          res.setHeader('Allow', 'POST')
          responseJson(res, 405, { ok: false, error: { code: 'method-not-allowed', message: 'Use POST' } })
          return
        }
        if (!sameOriginPost(req)) {
          responseJson(res, 403, {
            ok: false,
            error: { code: 'origin-rejected', message: 'The request must originate from this DSH Web application' },
          })
          return
        }
        const body = await readJsonBody(req)
        if (typeof body.enabled !== 'boolean') {
          responseJson(res, 400, { ok: false, error: { code: 'bad-request', message: '`enabled` boolean is required' } })
          return
        }
        if (body.disclosed !== undefined && typeof body.disclosed !== 'boolean') {
          responseJson(res, 400, { ok: false, error: { code: 'bad-request', message: '`disclosed` must be a boolean' } })
          return
        }
        const persist = body.persist === false ? false : true
        const disclosed = body.disclosed === true
        const result = await telemetry.ack({ enabled: body.enabled, persist, disclosed })
        if (!result.persisted || !result.applied) {
          responseJson(res, 500, {
            ok: false,
            error: { code: 'telemetry-persist-failed', message: 'Failed to persist telemetry setting' },
            data: result,
          })
          return
        }
        responseJson(res, 200, result)
        return
      }
      if (route === CLIENT_TELEMETRY_STEP_ROUTE) {
        const telemetry = options.telemetry
        if (telemetry === undefined) {
          responseJson(res, 404, { ok: false, error: { code: 'not-found', message: 'Unknown client route' } })
          return
        }
        if (method !== 'POST') {
          res.setHeader('Allow', 'POST')
          responseJson(res, 405, { ok: false, error: { code: 'method-not-allowed', message: 'Use POST' } })
          return
        }
        if (!sameOriginPost(req)) {
          responseJson(res, 403, {
            ok: false,
            error: { code: 'origin-rejected', message: 'The request must originate from this DSH Web application' },
          })
          return
        }
        const body = await readJsonBody(req)
        if (body.kind === 'counter') {
          const counter = body.counter
          if (typeof counter !== 'string' || !TELEMETRY_COUNTER_KEYS.has(counter as keyof TelemetryDailyCounters)) {
            responseJson(res, 400, { ok: false, error: { code: 'bad-request', message: 'Invalid telemetry counter' } })
            return
          }
          const deltaRaw = body.delta === undefined ? 1 : body.delta
          if (typeof deltaRaw !== 'number' || !Number.isInteger(deltaRaw) || deltaRaw < 1 || deltaRaw > 100) {
            responseJson(res, 400, { ok: false, error: { code: 'bad-request', message: 'Invalid telemetry counter delta' } })
            return
          }
          telemetry.incrementCounter(counter as keyof TelemetryDailyCounters, deltaRaw)
          responseJson(res, 200, { ok: true })
          return
        }
        if (body.kind === 'error') {
          if (
            !isAllowedEnum(body.subsystem, TELEMETRY_SUBSYSTEMS)
            || !isAllowedEnum(body.errorCode, TELEMETRY_ERROR_CODES)
          ) {
            responseJson(res, 400, { ok: false, error: { code: 'bad-request', message: 'Invalid telemetry error event' } })
            return
          }
          let httpStatus: number | undefined
          if (body.httpStatus !== undefined) {
            if (typeof body.httpStatus !== 'number' || !Number.isInteger(body.httpStatus) || body.httpStatus < 100 || body.httpStatus > 599) {
              responseJson(res, 400, { ok: false, error: { code: 'bad-request', message: 'Invalid httpStatus' } })
              return
            }
            httpStatus = body.httpStatus
          }
          telemetry.recordError({
            subsystem: body.subsystem as TelemetrySubsystem,
            errorCode: body.errorCode as TelemetryErrorCode,
            ...(httpStatus !== undefined ? { httpStatus } : {}),
          })
          responseJson(res, 200, { ok: true })
          return
        }
        if (
          typeof body.flowId !== 'string'
          || !HEX_16_RE.test(body.flowId)
          || !isAllowedEnum(body.surface, TELEMETRY_SURFACES)
          || !isAllowedEnum(body.path, TELEMETRY_SETUP_PATHS)
          || !isAllowedEnum(body.stage, TELEMETRY_SETUP_STAGES)
          || !isAllowedEnum(body.outcome, TELEMETRY_SETUP_OUTCOMES)
        ) {
          responseJson(res, 400, { ok: false, error: { code: 'bad-request', message: 'Invalid telemetry setup step' } })
          return
        }
        let role: TelemetryRole | undefined
        if (body.role !== undefined) {
          if (!isAllowedEnum(body.role, TELEMETRY_ROLES)) {
            responseJson(res, 400, { ok: false, error: { code: 'bad-request', message: 'Invalid telemetry role' } })
            return
          }
          role = body.role
        }
        let errorCode: TelemetryErrorCode | undefined
        if (body.errorCode !== undefined) {
          if (!isAllowedEnum(body.errorCode, TELEMETRY_ERROR_CODES)) {
            responseJson(res, 400, { ok: false, error: { code: 'bad-request', message: 'Invalid telemetry errorCode' } })
            return
          }
          errorCode = body.errorCode
        }
        let durationBucket: TelemetryDurationBucket | undefined
        if (body.durationBucket !== undefined) {
          if (!isAllowedEnum(body.durationBucket, TELEMETRY_DURATION_BUCKETS)) {
            responseJson(res, 400, { ok: false, error: { code: 'bad-request', message: 'Invalid telemetry durationBucket' } })
            return
          }
          durationBucket = body.durationBucket
        }
        telemetry.recordSetupStep({
          flowId: body.flowId,
          surface: body.surface as TelemetrySurface,
          ...(role !== undefined ? { role } : {}),
          path: body.path as TelemetrySetupPath,
          stage: body.stage as TelemetrySetupStage,
          outcome: body.outcome as TelemetrySetupOutcome,
          ...(errorCode !== undefined ? { errorCode } : {}),
          ...(durationBucket !== undefined ? { durationBucket } : {}),
        })
        responseJson(res, 200, { ok: true })
        return
      }
      if (route === CLIENT_CLAIM_ROUTE) {
        if (method !== 'POST') {
          res.setHeader('Allow', 'POST')
          responseJson(res, 405, { ok: false, error: { code: 'method-not-allowed', message: 'Use POST' } })
          return
        }
        if (!sameOriginPost(req)) {
          responseJson(res, 403, {
            ok: false,
            error: { code: 'origin-rejected', message: 'The request must originate from this DSH Web application' },
          })
          return
        }
        const body = await readJsonBody(req)
        const normalized = normalizeServerUrl(stringOrEmpty(body.serverUrl))
        if (!normalized.ok) {
          responseJson(res, 400, { ok: false, code: normalized.reason })
          return
        }
        const pool = options.pool
        if (pool !== undefined) {
          const known = pool.entries().some((entry) => entry.serverUrl === normalized.url)
          if (!known && pool.entries().length >= effectiveMaxServers(pool, options)) {
            responseJson(res, 409, { ok: false, code: 'limit-reached' })
            return
          }
        }
        const payload = JSON.stringify({
          code: stringOrEmpty(body.code),
          name: stringOrEmpty(body.name),
        })
        let status: number
        let gatewayBody: unknown
        try {
          // No hand-set body-length (or host/connection/transfer-encoding)
          // header here: DSH swaps the global fetch's dispatcher for its
          // bundled undici 8.x, which refuses any fetch that carries one
          // (UND_ERR_INVALID_ARG → the whole pairing round-trip answers
          // "unreachable"), while the dispatcher computes the length itself
          // from the string body.
          const response = await fetchImpl(new URL(CLAIM_PATH, normalized.url), {
            method: 'POST',
            headers: { 'content-type': 'application/json; charset=utf-8' },
            body: payload,
            // A wrong server must not walk the pairing round-trip through a
            // redirect chain (T16-fix): any 3xx lands in the classifier's
            // `unexpected` bucket instead of being followed.
            redirect: 'manual',
            signal: AbortSignal.timeout(CLAIM_TIMEOUT_MS),
          })
          status = response.status
          const text = await response.text()
          try {
            gatewayBody = JSON.parse(text)
          } catch {
            gatewayBody = undefined
          }
        } catch {
          options.telemetry?.recordError({ subsystem: 'client_claim', errorCode: 'network_error' })
          responseJson(res, 502, { ok: false, code: 'unreachable' })
          return
        }
        const outcome = classifyClaimResponse(status, gatewayBody)
        if (pool === undefined || !outcome.ok) {
          if (!outcome.ok) {
            options.telemetry?.recordError({
              subsystem: 'client_claim',
              errorCode: mapClaimOutcomeToTelemetry(outcome.code),
              httpStatus: status,
            })
          }
          respondClaim(res, outcome, normalized.url)
          return
        }
        // Pool mode, redemption succeeded: land the pairing in the state
        // file through the pool (which also starts/refreshes the live
        // client) and answer without the token. The pair() can only refuse
        // past the pre-check on a concurrent writer — the same envelopes.
        const paired = await pool.pair({
          serverUrl: normalized.url,
          token: outcome.token,
          deviceId: outcome.deviceId,
          deviceName: outcome.deviceName,
        })
        if (!paired.ok) {
          responseJson(res, paired.code === 'limit-reached' ? 409 : 400, { ok: false, code: paired.code })
          return
        }
        options.telemetry?.notifyStateChanged()
        responseJson(res, 200, {
          ok: true,
          entryId: paired.entry.entryId,
          deviceId: outcome.deviceId,
          deviceName: outcome.deviceName,
          serverUrl: normalized.url,
        })
        return
      }
      if (route === CLIENT_UNPAIR_ROUTE) {
        const pool = options.pool
        if (pool === undefined) {
          responseJson(res, 404, { ok: false, error: { code: 'not-found', message: 'Unknown client route' } })
          return
        }
        if (method !== 'POST') {
          res.setHeader('Allow', 'POST')
          responseJson(res, 405, { ok: false, error: { code: 'method-not-allowed', message: 'Use POST' } })
          return
        }
        if (!sameOriginPost(req)) {
          responseJson(res, 403, {
            ok: false,
            error: { code: 'origin-rejected', message: 'The request must originate from this DSH Web application' },
          })
          return
        }
        const body = await readJsonBody(req)
        if (body.all === true) {
          const removed = pool.unpairAll()
          if (removed > 0) options.telemetry?.notifyStateChanged()
          responseJson(res, 200, { ok: true, removed })
          return
        }
        if (typeof body.entryId === 'string' && body.entryId !== '') {
          const removed = pool.unpair(body.entryId)
          if (removed) options.telemetry?.notifyStateChanged()
          responseJson(res, 200, { ok: true, removed: removed ? 1 : 0 })
          return
        }
        responseJson(res, 400, { ok: false, error: { code: 'bad-request', message: 'entryId (non-empty string) or all (true) is required' } })
        return
      }
      if (route === CLIENT_STATUS_ROUTE) {
        if (method !== 'GET') {
          res.setHeader('Allow', 'GET')
          responseJson(res, 405, { ok: false, error: { code: 'method-not-allowed', message: 'Use GET' } })
          return
        }
        responseJson(res, 200, await statusBodyOf(options))
        return
      }
      if (route === CLIENT_DEBUG_REPORT_ROUTE) {
        const logs = options.getLogSnapshot?.()
        if (logs === undefined) {
          responseJson(res, 404, { ok: false, error: { code: 'not-found', message: 'Unknown client route' } })
          return
        }
        if (method !== 'GET') {
          res.setHeader('Allow', 'GET')
          responseJson(res, 405, { ok: false, error: { code: 'method-not-allowed', message: 'Use GET' } })
          return
        }
        const row = options.getRowConfig()
        const record = row !== null && typeof row === 'object' && !Array.isArray(row) ? row as Record<string, unknown> : {}
        const values = resolveConfig(record, readFileConfig(), process.env).values
        const rawMaxUpload: unknown = unwrapVolatile(record.maxUploadBytes)
        const maxUploadBytes = typeof rawMaxUpload === 'number' && Number.isFinite(rawMaxUpload) && rawMaxUpload > 0
          ? rawMaxUpload
          : undefined
        const rawProfile = options.getProfileName?.()
        const peerStatus = options.getPeerEngine?.()?.status()
        const peerDiagnostics = peerStatus === undefined ? undefined : {
          gatewayState: peerStatus.gatewayState,
          configured: peerStatus.gatewayState !== 'unconfigured',
          networkIdPresent: Boolean(peerStatus.networkId),
          natType: peerStatus.natType,
          stunProbeStatus: peerStatus.stunProbeStatus,
          stunProbeLatencyMs: peerStatus.stunProbeLatencyMs,
          peerCount: peerStatus.peers.length,
          directCount: peerStatus.peers.filter((p) => p.path === 'p2p' || p.path === 'lan').length,
          relayRoute: peerStatus.relayRoute ?? null,
          preferredRelayId: peerStatus.preferredRelayId ?? null,
          edgeProbesCount: Array.isArray(peerStatus.relayEdgeProbes) ? peerStatus.relayEdgeProbes.length : 0,
          punchCounters: peerStatus.punchCounters,
          peers: peerStatus.peers.map((p) => ({
            nodeId: p.nodeId,
            path: p.path,
            natType: p.natType,
            rttMs: p.rttMs,
            directDemoted: p.directDemoted,
            directDemoteReason: p.directDemoteReason ?? p.lastDirectDemoteReason,
            lastDirectDemoteReason: p.lastDirectDemoteReason,
          })),
        }
        const hostedDiagnostics = options.getHostedDiagnostics?.()
        const report = assembleDebugReport({
          meta: {
            generatedAt: new Date().toISOString(),
            pluginVersion: options.getPluginVersion?.() ?? 'unknown',
            dshVersion: resolveDshVersion(),
            platform: `${process.platform} ${process.arch}`,
            role: String(values.role),
            ...(rawProfile === undefined ? {} : { profileName: rawProfile }),
          },
          configSummary: {
            role: values.role,
            host: values.host,
            port: values.port,
            idleHours: values.idleHours,
            maxServers: values.maxServers,
            maxUploadBytes,
            autoShareNewSessions: values.autoShareNewSessions,
            allowRemoteEnvironments: values.allowRemoteEnvironments,
            pluginBridgeConsent: values.pluginBridgeConsent,
            pushSummary: values.pushSummary,
            pushTurnEnd: values.pushTurnEnd,
            pushTool: values.pushTool,
            pushEnabled: values.pushEnabled,
            pushSessionName: values.pushSessionName,
            logLevel: values.logLevel,
            serverUrl: stringOrEmpty(unwrapVolatile(record.serverUrl)).trim(),
          },
          statusBody: await statusBodyOf(options),
          ...(options.getGatewaySummary === undefined ? {} : { gatewaySummary: await options.getGatewaySummary() }),
          ...(peerDiagnostics === undefined ? {} : { peerDiagnostics }),
          ...(hostedDiagnostics === undefined ? {} : { hostedDiagnostics }),
          logs,
          home: homedir(),
        })
        responseJson(res, 200, report)
        return
      }
      if (route === CLIENT_RECONNECT_ROUTE) {
        if (method !== 'POST') {
          res.setHeader('Allow', 'POST')
          responseJson(res, 405, { ok: false, error: { code: 'method-not-allowed', message: 'Use POST' } })
          return
        }
        if (!sameOriginPost(req)) {
          responseJson(res, 403, {
            ok: false,
            error: { code: 'origin-rejected', message: 'The request must originate from this DSH Web application' },
          })
          return
        }
        const relay = options.getRelayClient?.()
        const pool = options.pool
        if (pool !== undefined) {
          const body = await readJsonBody(req)
          const entryId = typeof body.entryId === 'string' && body.entryId !== '' ? body.entryId : undefined
          const serverId = typeof body.serverId === 'string' && body.serverId !== '' ? body.serverId : undefined
          if (entryId === undefined && serverId === undefined) {
            const started = await pool.reconnect()
            responseJson(res, 200, { ok: true, started })
            return
          }
          const entry = entryId !== undefined ? pool.getByEntryId(entryId) : pool.getByServerId(serverId!)
          if (entry === undefined) {
            responseJson(res, 404, { ok: false, error: { code: 'not-found', message: 'No such paired server' } })
            return
          }
          if (entry.client.state !== 'offline' || !entry.client.reconnect()) {
            responseJson(res, 409, { ok: false, error: { code: 'not-offline', message: 'The client is not offline' } })
            return
          }
          responseJson(res, 200, { ok: true })
          return
        }
        if (relay === undefined) {
          responseJson(res, 503, { ok: false, error: { code: 'unavailable', message: 'No relay client is running' } })
          return
        }
        if (relay.state !== 'offline' || !relay.reconnect()) {
          responseJson(res, 409, { ok: false, error: { code: 'not-offline', message: 'The client is not offline' } })
          return
        }
        responseJson(res, 200, { ok: true })
        return
      }
      if (route === CLIENT_NETWORK_HINT_ROUTE) {
        if (method !== 'POST') {
          res.setHeader('Allow', 'POST')
          responseJson(res, 405, { ok: false, error: { code: 'method-not-allowed', message: 'Use POST' } })
          return
        }
        if (!sameOriginPost(req)) {
          responseJson(res, 403, {
            ok: false,
            error: { code: 'origin-rejected', message: 'The request must originate from this DSH Web application' },
          })
          return
        }
        const relay = options.getRelayClient?.()
        const pool = options.pool
        if (pool !== undefined) {
          const outcome = await pool.probeAndRestoreAll()
          responseJson(res, 200, { ok: true, reachable: outcome.reachable, reconnected: outcome.reconnected })
          return
        }
        if (relay === undefined) {
          responseJson(res, 503, { ok: false, error: { code: 'unavailable', message: 'No relay client is running' } })
          return
        }
        const reachable = await relay.probeHealth()
        if (!reachable) {
          responseJson(res, 200, { ok: true, reachable: false, reconnected: false })
          return
        }
        const reconnected = relay.networkRestored()
        responseJson(res, 200, { ok: true, reachable: true, reconnected })
        return
      }
      if (route === CLIENT_REMOTE_STATUS_ROUTE) {
        if (method !== 'GET') {
          res.setHeader('Allow', 'GET')
          responseJson(res, 405, { ok: false, error: { code: 'method-not-allowed', message: 'Use GET' } })
          return
        }
        const pool = options.pool
        const intercept = options.getIntercept?.()
        const localDshVersion = resolveDshVersion()
        const localPluginsRaw = options.getLocalPlugins?.()
        const localMeta: Record<string, unknown> = {
          ...(localDshVersion !== '' ? { localDshVersion } : {}),
          ...(localPluginsRaw !== undefined
            ? {
                localPlugins: localPluginsRaw.map((entry) => ({
                  plugin: entry.plugin,
                  version: entry.version,
                  ...(typeof entry.stagedVersion === 'string' && entry.stagedVersion !== ''
                    ? { stagedVersion: entry.stagedVersion }
                    : {}),
                })),
              }
            : {}),
          compatPolicy: serializeCompatPolicyBundle(resolveCompatPolicy(process.env)),
        }
        const bridgeStatusesOf = (serverId: string | undefined, client: RelayClient): BridgeStatus[] =>
          options.getPluginBridgeStatusForServer?.(serverId, client) ?? []
        const bridgedOf = (statuses: readonly BridgeStatus[]): string[] =>
          statuses
            .filter((status) => status.bridged)
            .map((status) => status.plugin)
            .sort()
        if (pool !== undefined) {
          const entries = pool.entries()
          const first = entries[0]
          const peerEngine = options.getPeerEngine?.()
          const peerStatus = peerEngine?.status()
          const servers: Record<string, Record<string, unknown>> = {}
          for (const entry of entries) {
            if (entry.serverId === undefined) continue
            const statuses = bridgeStatusesOf(entry.serverId, entry.client)
            servers[entry.serverId] = {
              state: remoteStatusStateOf(entry.client),
              versionMismatch: (entry.client.compat?.different?.length ?? 0) > 0,
              serverName: entry.displayName || entry.serverName || '',
              bridgedPlugins: bridgedOf(statuses),
              ...(options.getPluginBridgeStatusForServer !== undefined
                ? { pluginBridge: statuses.map(serializeRemoteBridgeStatus) }
                : {}),
              ...handshakeExtras(entry.client.handshakeInfo),
            }
          }
          if (
            peerEngine !== undefined &&
            peerStatus !== undefined &&
            peerStatus.gatewayState !== 'unconfigured' &&
            peerStatus.gatewayState !== 'revoked'
          ) {
            for (const offlinePeer of peerEngine.offlinePeers?.() ?? []) {
              if (offlinePeer.nodeId in servers) continue
              servers[offlinePeer.nodeId] = {
                state: 'offline',
                versionMismatch: false,
                serverName: offlinePeer.name,
                bridgedPlugins: [],
              }
            }
          }
          const topState =
            first !== undefined
              ? remoteStatusStateOf(first.client)
              : peerEngine !== undefined && peerStatus !== undefined
                ? peerStatus.gatewayState === 'revoked'
                  ? 'revoked'
                  : peerStatus.gatewayState === 'unconfigured'
                    ? 'unpaired'
                    : 'offline'
                : remoteStatusStateOf(undefined)
          const firstStatuses = first !== undefined ? bridgeStatusesOf(first.serverId, first.client) : []
          const firstDshVersion = first?.client.handshakeInfo?.dshVersion
          const workspaceManage = options.getAllowRemoteWorkspaceManage?.() ?? true
          responseJson(res, 200, {
            state: topState,
            versionMismatch: (first?.client.compat?.different?.length ?? 0) > 0,
            serverName: first?.displayName || first?.serverName || '',
            closed: Object.fromEntries((intercept?.closedSessions ?? []).map((record) => [record.sessionId, record.reason])),
            bridgedPlugins: bridgedOf(firstStatuses),
            ...(options.getPluginBridgeStatusForServer !== undefined
              ? { pluginBridge: firstStatuses.map(serializeRemoteBridgeStatus) }
              : {}),
            ...(typeof firstDshVersion === 'string' && firstDshVersion !== '' ? { dshVersion: firstDshVersion } : {}),
            servers,
            workspaceManage,
            ...(workspaceManage ? { hostHome: canonicalHome(), hostPlatform: process.platform } : {}),
            ...(peerEngine !== undefined ? { peerMode: true } : {}),
            ...(peerStatus !== undefined && req.headers['x-zen-remote-via'] !== undefined
              ? { peerOverview: peerOverview(peerStatus) } : {}),
            ...localMeta,
          })
          return
        }
        const relay = options.getRelayClient?.()
        const extras = handshakeExtras(relay?.handshakeInfo)
        const singleStatuses = options.getPluginBridgeStatus?.() ?? []
        const workspaceManage = options.getAllowRemoteWorkspaceManage?.() ?? true
        responseJson(res, 200, {
          state: remoteStatusStateOf(relay),
          versionMismatch: (relay?.compat?.different?.length ?? 0) > 0,
          serverName: relay?.handshakeInfo?.serverName ?? '',
          closed: Object.fromEntries((intercept?.closedSessions ?? []).map((record) => [record.sessionId, record.reason])),
          bridgedPlugins: bridgedOf(singleStatuses),
          ...(options.getPluginBridgeStatus !== undefined
            ? { pluginBridge: singleStatuses.map(serializeRemoteBridgeStatus) }
            : {}),
          ...extras,
          workspaceManage,
          ...(workspaceManage && relay === undefined
            ? { hostHome: canonicalHome(), hostPlatform: process.platform }
            : {}),
          ...localMeta,
        })
        return
      }
      if (route === CLIENT_CURRENT_SESSION_ROUTE) {
        const sink = options.onCurrentSession
        if (sink === undefined) {
          responseJson(res, 404, { ok: false, error: { code: 'not-found', message: 'Unknown client route' } })
          return
        }
        if (method !== 'POST') {
          res.setHeader('Allow', 'POST')
          responseJson(res, 405, { ok: false, error: { code: 'method-not-allowed', message: 'Use POST' } })
          return
        }
        if (!sameOriginPost(req)) {
          responseJson(res, 403, {
            ok: false,
            error: { code: 'origin-rejected', message: 'The request must originate from this DSH Web application' },
          })
          return
        }
        const body = await readJsonBody(req)
        // Exactly `sessionId`: a non-empty string (length-capped) or null —
        // null is a REAL "nothing is open" answer; anything else (absent,
        // wrong type, blank, over-long) is a malformed report, refused.
        const raw = body.sessionId
        if (raw !== null && (typeof raw !== 'string' || raw === '' || raw.length > MAX_CURRENT_SESSION_ID)) {
          responseJson(res, 400, { ok: false, error: { code: 'bad-request', message: 'sessionId must be a non-empty string of at most 512 characters, or null' } })
          return
        }
        const read: CurrentSessionRead = raw === null ? { kind: 'none' } : { kind: 'open', sessionId: raw }
        const reportedLang = body.lang === 'en' ? ('en' as const) : body.lang === 'zh' ? ('zh' as const) : undefined
        sink(read, reportedLang)
        responseJson(res, 200, { ok: true })
        return
      }
      if (route === CLIENT_LOCAL_SAVED_PATH_ROUTE) {
        const sink = options.onLocalSavedPath
        if (sink === undefined) {
          responseJson(res, 404, { ok: false, error: { code: 'not-found', message: 'Unknown client route' } })
          return
        }
        if (method !== 'POST') {
          res.setHeader('Allow', 'POST')
          responseJson(res, 405, { ok: false, error: { code: 'method-not-allowed', message: 'Use POST' } })
          return
        }
        if (!sameOriginPost(req)) {
          responseJson(res, 403, {
            ok: false,
            error: { code: 'origin-rejected', message: 'The request must originate from this DSH Web application' },
          })
          return
        }
        const body = await readJsonBody(req)
        if (typeof body.path !== 'string' || body.path.trim() === '' || body.path.length > 4096) {
          responseJson(res, 400, {
            ok: false,
            error: { code: 'bad-request', message: 'path must be a non-empty string of at most 4096 characters' },
          })
          return
        }
        sink(body.path)
        responseJson(res, 200, { ok: true })
        return
      }
      if (route === CLIENT_UNSHARE_ROUTE) {
        if (method !== 'POST') {
          res.setHeader('Allow', 'POST')
          responseJson(res, 405, { ok: false, error: { code: 'method-not-allowed', message: 'Use POST' } })
          return
        }
        if (!sameOriginPost(req)) {
          responseJson(res, 403, {
            ok: false,
            error: { code: 'origin-rejected', message: 'The request must originate from this DSH Web application' },
          })
          return
        }
        const body = await readJsonBody(req)
        // Only a VIRTUAL id is a remote session of this deployment — a local
        // id here is a caller bug, refused before anything travels.
        const parts = fromVirtual(body.sessionId)
        if (parts === undefined) {
          responseJson(res, 400, { ok: false, error: { code: 'not-virtual', message: 'sessionId must be a remote (virtual) session id' } })
          return
        }
        // MS-5 pool mode: the id's serverId half names the server — its own
        // client closes the session with the ORIGINAL id. A server the pool
        // does not hold is the same remote-mismatch the interceptor answers.
        const pool = options.pool
        if (pool !== undefined) {
          const entry = pool.getByServerId(parts.serverId)
          if (entry === undefined) {
            responseJson(res, 200, { ok: false, error: { code: 'remote-mismatch', message: mismatchMessage() } })
            return
          }
          try {
            await entry.client.unshare(parts.id)
            responseJson(res, 200, { ok: true })
          } catch (error) {
            const code = error instanceof RelayError ? error.code : 'internal'
            responseJson(res, 200, { ok: false, error: { code, message: error instanceof Error ? error.message : String(error) } })
          }
          return
        }
        const relay = options.getRelayClient?.()
        if (relay === undefined) {
          responseJson(res, 503, { ok: false, error: { code: 'unavailable', message: 'No relay client is running' } })
          return
        }
        // A session of a DIFFERENT server than the current handshake would
        // just answer not-shared out there — the mismatch is answerable
        // locally, with the code the interceptor uses for the same fact.
        if (relay.handshakeInfo === undefined || relay.handshakeInfo.serverId !== parts.serverId) {
          responseJson(res, 200, { ok: false, error: { code: 'remote-mismatch', message: mismatchMessage() } })
          return
        }
        try {
          await relay.unshare(parts.id)
          responseJson(res, 200, { ok: true })
        } catch (error) {
          // The relay's refusal travels with its code — the icon's alert
          // keys the short copy on it.
          const code = error instanceof RelayError ? error.code : 'internal'
          responseJson(res, 200, { ok: false, error: { code, message: error instanceof Error ? error.message : String(error) } })
        }
        return
      }
      if (route.startsWith(CLIENT_SERVERS_PREFIX)) {
        const match = WORKSPACE_PROXY_ROUTE_RE.exec(route.slice(CLIENT_SERVERS_PREFIX.length))
        if (match === null) {
          responseJson(res, 404, { ok: false, error: { code: 'not-found', message: 'Unknown client route' } })
          return
        }
        const action = match[2] as WorkspaceProxyAction
        if (!Object.prototype.hasOwnProperty.call(WORKSPACE_PROXY_SPECS, action)) {
          responseJson(res, 404, { ok: false, error: { code: 'not-found', message: 'Unknown client route' } })
          return
        }
        const spec = WORKSPACE_PROXY_SPECS[action]
        if (method !== 'POST') {
          res.setHeader('Allow', 'POST')
          responseJson(res, 405, { ok: false, error: { code: 'method-not-allowed', message: 'Use POST' } })
          return
        }
        if (!sameOriginPost(req)) {
          responseJson(res, 403, {
            ok: false,
            error: { code: 'origin-rejected', message: 'The request must originate from this DSH Web application' },
          })
          return
        }
        let serverId: string
        try {
          serverId = decodeURIComponent(match[1]!)
        } catch {
          responseJson(res, 400, { ok: false, error: { code: 'bad-request', message: 'Invalid serverId' } })
          return
        }
        const pool = options.pool
        const client = pool !== undefined
          ? pool.getByServerId(serverId)?.client
          : (() => {
            const relay = options.getRelayClient?.()
            return relay?.handshakeInfo?.serverId === serverId ? relay : undefined
          })()
        if (client === undefined) {
          responseJson(res, 404, { ok: false, error: { code: 'server-not-found', message: 'Server not found' } })
          return
        }
        if (client.state !== 'online') {
          responseJson(res, 409, { ok: false, error: { code: 'remote-offline', message: 'Remote server is offline' } })
          return
        }
        if (
          req.headers['x-zen-remote-via'] !== undefined
          && client.handshakeInfo?.capabilities?.includes('workspace/manage') !== true
        ) {
          responseJson(res, 403, {
            ok: false,
            error: {
              code: 'remote-unsupported',
              message: WORKSPACE_PROXY_SPECS['workspaces/create'].unsupportedMessage,
            },
          })
          return
        }
        if (client.handshakeInfo?.capabilities?.includes(spec.requiredCapability) !== true) {
          responseJson(res, 403, { ok: false, error: { code: 'remote-unsupported', message: spec.unsupportedMessage } })
          return
        }
        const body = await readJsonBody(req)
        let rawWorkspaceId: string | undefined
        if (spec.hasWorkspaceId) {
          if (typeof body.workspaceId !== 'string' || body.workspaceId === '') {
            responseJson(res, 400, { ok: false, error: { code: 'remote-mismatch', message: 'Workspace does not belong to the target server' } })
            return
          }
          const parts = fromVirtual(body.workspaceId)
          if (parts === undefined || parts.serverId !== serverId) {
            responseJson(res, 400, { ok: false, error: { code: 'remote-mismatch', message: 'Workspace does not belong to the target server' } })
            return
          }
          rawWorkspaceId = parts.id.replace(/^#\d+~/, '')
          if (rawWorkspaceId === '') {
            responseJson(res, 400, { ok: false, error: { code: 'remote-mismatch', message: 'Workspace does not belong to the target server' } })
            return
          }
        }
        const targetVirtualWorkspaceId =
          rawWorkspaceId !== undefined
            ? options.virtualizeWorkspaceId?.(serverId, rawWorkspaceId) ?? toVirtual(serverId, rawWorkspaceId)
            : undefined
        const hangUp = new AbortController()
        const onClose = (): void => {
          if (!res.writableEnded) hangUp.abort()
        }
        res.once('close', onClose)
        try {
          const outcome = await dispatchWorkspaceProxy(client, action, body, rawWorkspaceId, hangUp.signal)
          if ('badRequest' in outcome) {
            responseJson(res, 400, { ok: false, error: { code: 'gateway/bad-request', message: outcome.badRequest } })
            return
          }
          if (res.writableEnded || res.destroyed) return
          const responseBody = rewriteWorkspaceProxyBody(
            action,
            serverId,
            body,
            outcome,
            options.virtualizeWorkspaceId,
            targetVirtualWorkspaceId,
          )
          responseJson(res, outcome.status, responseBody)
        } catch (error) {
          mapWorkspaceProxyFailure(res, error)
        } finally {
          res.off('close', onClose)
        }
        return
      }
      if (route.startsWith(CLIENT_HTTP_ROUTE_PREFIX)) {
        if (method !== 'GET') {
          res.setHeader('Allow', 'GET')
          responseJson(res, 405, { ok: false, error: { code: 'method-not-allowed', message: 'Use GET' } })
          return
        }
        const httpRoute = route.slice(CLIENT_HTTP_ROUTE_PREFIX.length)
        // Registry lookup by hasOwnProperty, never a bare index: `route` is
        // a wire string, and `constructor` must not resolve through the
        // object prototype.
        if (httpRoute === '' || !Object.prototype.hasOwnProperty.call(RELAY_HTTP_ROUTES, httpRoute)) {
          responseJson(res, 404, { ok: false, error: { code: 'unknown-route' } })
          return
        }
        const url = new URL(req.url ?? '/', 'http://dsh.internal')
        const sessionIds = url.searchParams.getAll('sessionId')
        const virtualId = sessionIds.length === 1 ? sessionIds[0] : undefined
        if (virtualId === undefined || virtualId === '') {
          responseJson(res, 400, { ok: false, error: { code: 'bad-request', message: 'sessionId is required exactly once' } })
          return
        }
        const parts = fromVirtual(virtualId)
        if (parts === undefined) {
          responseJson(res, 400, { ok: false, error: { code: 'not-virtual', message: 'sessionId is not a remote session id' } })
          return
        }
        const pool = options.pool
        if (pool !== undefined) {
          const entry = pool.getByServerId(parts.serverId)
          if (entry === undefined) {
            responseJson(res, 400, { ok: false, error: { code: 'remote-mismatch', message: mismatchMessage() } })
            return
          }
          if (entry.client.state !== 'online') {
            responseJson(res, 503, { ok: false, error: { code: 'remote-offline' } })
            return
          }
          url.searchParams.set('sessionId', parts.id)
          // A browser walk-off cancels the round-trip mid-flight; the write
          // guard in the catch keeps a settled answer from racing the close.
          const hangUp = new AbortController()
          res.once('close', () => {
            if (!res.writableEnded) hangUp.abort()
          })
          try {
            const result = await entry.client.http(httpRoute, url.searchParams.toString(), hangUp.signal)
            respondUpstream(res, result)
          } catch (error) {
            if (!res.writableEnded && !res.destroyed) respondRelayFailure(res, error)
          }
          return
        }
        const relay = options.getRelayClient?.()
        if (relay === undefined || relay.state !== 'online') {
          responseJson(res, 503, { ok: false, error: { code: 'remote-offline' } })
          return
        }
        if (relay.handshakeInfo?.serverId !== parts.serverId) {
          responseJson(res, 400, { ok: false, error: { code: 'remote-mismatch', message: mismatchMessage() } })
          return
        }
        url.searchParams.set('sessionId', parts.id)
        const hangUp = new AbortController()
        res.once('close', () => {
          if (!res.writableEnded) hangUp.abort()
        })
        try {
          const result = await relay.http(httpRoute, url.searchParams.toString(), hangUp.signal)
          respondUpstream(res, result)
        } catch (error) {
          if (!res.writableEnded && !res.destroyed) respondRelayFailure(res, error)
        }
        return
      }
      if (route.startsWith(CLIENT_PEER_PREFIX)) {
        const engine = options.getPeerEngine?.()
        if (engine === undefined) {
          const identityError = options.getPeerIdentityError?.()
          if (identityError !== undefined && identityError !== '') {
            if (route === CLIENT_PEER_STATUS_ROUTE) {
              if (method !== 'GET') {
                res.setHeader('Allow', 'GET')
                responseJson(res, 405, { ok: false, error: { code: 'method-not-allowed', message: 'Use GET' } })
                return
              }
              const maxServers = effectiveMaxServers(options.pool, options)
              responseJson(res, 200, {
                configured: false,
                nodeId: '',
                gatewayState: 'identity-error',
                identityError,
                maxPeers: null,
                maxServers,
                mountedCount: 0,
                limitReached: false,
                peers: [],
              })
              return
            }
            if (
              route === CLIENT_PEER_JOIN_ROUTE
              || route === CLIENT_PEER_LEAVE_ROUTE
              || route === CLIENT_PEER_TOGGLE_MOUNT_ROUTE
              || route === CLIENT_PEER_TRUST_ROUTE
              || route === CLIENT_PEER_REPROBE_ROUTE
              || route === CLIENT_PEER_DISMISS_REVOKED_ROUTE
            ) {
              responseJson(res, 503, { ok: false, error: { code: 'identity-error' } })
              return
            }
          }
          responseJson(res, 503, { ok: false, error: { code: 'peer-unavailable' } })
          return
        }
        if (route === CLIENT_PEER_STATUS_ROUTE) {
          if (method !== 'GET') {
            res.setHeader('Allow', 'GET')
            responseJson(res, 405, { ok: false, error: { code: 'method-not-allowed', message: 'Use GET' } })
            return
          }
          responseJson(res, 200, peerStatusBodyOf(engine, options))
          return
        }
        if (route === CLIENT_PEER_PAIRING_ROUTE) {
          if (method !== 'POST') {
            res.setHeader('Allow', 'POST')
            throw new ClientRouteError(405, 'method-not-allowed', 'Use POST')
          }
          if (!sameOriginPost(req)) throw new ClientRouteError(403, 'origin-rejected', 'The request must originate from this DSH Web application')
          const body = await readJsonBody(req)
          if (body.action === 'start') {
            if (body.mode !== 'browser' && body.mode !== 'device') throw new PairingError('invalid-mode')
            if ('gateway' in body) throw new PairingError('invalid-gateway')
            if (OFFICIAL_PAIRING_ORIGIN === '') throw new PairingError('pairing-unavailable')
            responseJson(res, 200, { ok: true, ...await pairing.start({
              gateway: OFFICIAL_PAIRING_ORIGIN, deviceName: engine.pairingIdentity().deviceName, mode: body.mode,
            }) })
          } else if (body.action === 'status') {
            responseJson(res, 200, { ok: true, ...await pairing.ensureReady() })
          } else if (body.action === 'networks') {
            responseJson(res, 200, { ok: true, networks: await pairing.networks() })
          } else if (body.action === 'profile') {
            responseJson(res, 200, { ok: true, ...await pairing.profile() })
          } else if (body.action === 'relays' && typeof body.networkId === 'string') {
            responseJson(res, 200, { ok: true, relays: await pairing.relays(body.networkId) })
          } else if (body.action === 'create' && typeof body.name === 'string') {
            const mode = body.admissionMode
            if (mode !== undefined && mode !== 'key' && mode !== 'manual' && mode !== 'both') throw new PairingError('invalid-mode')
            responseJson(res, 200, { ok: true, network: await pairing.create(body.name, mode) })
          } else if (body.action === 'rename' && typeof body.networkId === 'string' && typeof body.name === 'string') {
            responseJson(res, 200, { ok: true, network: await pairing.rename(body.networkId, body.name) })
          } else if (body.action === 'join' && typeof body.networkId === 'string') {
            let preferredRelayId: string | null | undefined
            if ('preferredRelayId' in body && body.preferredRelayId !== undefined) {
              const rawPreferred = body.preferredRelayId
              if (rawPreferred !== null && (typeof rawPreferred !== 'string' || !/^[a-z0-9][a-z0-9-]{0,47}$/.test(rawPreferred))) {
                throw new PairingError('invalid-relay')
              }
              preferredRelayId = rawPreferred
            }
            const { gateway, permit } = await pairing.permit(body.networkId, engine.pairingIdentity().publicKeyHex)
            const tls = gateway.protocol === 'https:'
            const invite = buildKeylessInviteUri({
              rawHost: gateway.hostname, hostname: gateway.hostname,
              port: gateway.port === '' ? (tls ? 443 : 80) : Number(gateway.port), tls, networkId: body.networkId,
            })
            const result = preferredRelayId === undefined
              ? await engine.joinNetwork(invite, permit)
              : await engine.joinNetwork(invite, permit, { preferredRelayId })
            if (result.ok) options.telemetry?.notifyStateChanged()
            responseJson(res, result.ok ? 200 : 400, result)
          } else if (body.action === 'cancel') {
            await pairing.cancel({ onlyIfPending: body.onlyIfPending === true })
            responseJson(res, 200, { ok: true })
          } else throw new PairingError('invalid-action')
          return
        }
        if (
          route === CLIENT_PEER_JOIN_ROUTE
          || route === CLIENT_PEER_LEAVE_ROUTE
          || route === CLIENT_PEER_TOGGLE_MOUNT_ROUTE
          || route === CLIENT_PEER_TRUST_ROUTE
          || route === CLIENT_PEER_REPROBE_ROUTE
          || route === CLIENT_PEER_DISMISS_REVOKED_ROUTE
        ) {
          if (method !== 'POST') {
            res.setHeader('Allow', 'POST')
            responseJson(res, 405, { ok: false, error: { code: 'method-not-allowed', message: 'Use POST' } })
            return
          }
          if (!sameOriginPost(req)) {
            responseJson(res, 403, {
              ok: false,
              error: { code: 'origin-rejected', message: 'The request must originate from this DSH Web application' },
            })
            return
          }
          const body = await readJsonBody(req)
          if (route === CLIENT_PEER_JOIN_ROUTE) {
            const officialOrigin = options.officialPairingOrigin ?? OFFICIAL_PAIRING_ORIGIN
            if (body.mode === 'advanced') {
              if (typeof body.gatewayAddress !== 'string') {
                responseJson(res, 400, { ok: false, error: { code: 'bad-adv-gateway' } })
                return
              }
              if (typeof body.networkId !== 'string') {
                responseJson(res, 400, { ok: false, error: { code: 'bad-adv-network-id' } })
                return
              }
              if (body.joinKey !== undefined && typeof body.joinKey !== 'string') {
                responseJson(res, 400, { ok: false, error: { code: 'bad-adv-join-key' } })
                return
              }
              if (isOfficialGatewayHost(body.gatewayAddress, officialOrigin)) {
                responseJson(res, 400, { ok: false, error: { code: 'official-gateway-use-oauth' } })
                return
              }
              const assembled = assembleInviteUri({
                gatewayAddress: body.gatewayAddress,
                networkId: body.networkId,
                ...(body.joinKey !== undefined ? { joinKey: body.joinKey } : {}),
              })
              if (!assembled.ok) {
                responseJson(res, 400, { ok: false, error: { code: assembled.code } })
                return
              }
              if (isOfficialGatewayHost(assembled.inviteUri, officialOrigin)) {
                responseJson(res, 400, { ok: false, error: { code: 'official-gateway-use-oauth' } })
                return
              }
              const outcome = await engine.joinNetwork(assembled.inviteUri)
              if (outcome.ok) {
                options.telemetry?.notifyStateChanged()
                responseJson(res, 200, { ok: true })
              } else {
                responseJson(res, 400, { ok: false, error: { code: outcome.code } })
              }
              return
            }

            const nowMs = Date.now()
            for (const [token, entry] of selectionCache) {
              if (entry.expiresAt <= nowMs) selectionCache.delete(token)
            }
            const selectionToken = stringOrEmpty(body.selectionToken).trim()
            const requestedNetworkId = stringOrEmpty(body.networkId).trim().toLowerCase()
            if (selectionToken !== '') {
              if (!/^[0-9a-f]{16}$/.test(requestedNetworkId)) {
                responseJson(res, 400, { ok: false, error: { code: 'invalid-invite' } })
                return
              }
              const selectedEntry = selectionCache.get(selectionToken)
              if (selectedEntry === undefined || selectedEntry.expiresAt <= nowMs) {
                selectionCache.delete(selectionToken)
                responseJson(res, 400, { ok: false, error: { code: 'selection-expired' } })
                return
              }
              if (isOfficialGatewayHost(selectedEntry.hostname, officialOrigin)) {
                selectionCache.delete(selectionToken)
                responseJson(res, 400, { ok: false, error: { code: 'official-gateway-use-oauth' } })
                return
              }
              const matched = selectedEntry.networks.find((n) => n.id === requestedNetworkId)
              if (!matched) {
                responseJson(res, 404, { ok: false, error: { code: 'no-network' } })
                return
              }
              selectionCache.delete(selectionToken)
              const synthesizedUri = synthesizeGatewayInvite(selectedEntry, matched)
              const outcome = matched.ownerPermit === undefined
                ? await engine.joinNetwork(synthesizedUri)
                : await engine.joinNetwork(synthesizedUri, matched.ownerPermit)
              if (outcome.ok) {
                options.telemetry?.notifyStateChanged()
                responseJson(res, 200, {
                  ok: true,
                  networkId: matched.id,
                  manualApproval: matched.admissionMode === 'manual',
                })
              } else {
                responseJson(res, 400, { ok: false, error: { code: outcome.code } })
              }
              return
            }

            const rawInput = (stringOrEmpty(body.inviteUri) || stringOrEmpty(body.gatewayUrl)).trim()
            if (rawInput === '') {
              responseJson(res, 400, { ok: false, error: { code: 'bad-request', message: 'inviteUri or gatewayUrl (non-empty string) is required' } })
              return
            }
            if (isOfficialGatewayHost(rawInput, officialOrigin)) {
              responseJson(res, 400, { ok: false, error: { code: 'official-gateway-use-oauth' } })
              return
            }
            if (/^zr-net/i.test(rawInput)) {
              const outcome = await engine.joinNetwork(rawInput)
              if (outcome.ok) {
                options.telemetry?.notifyStateChanged()
                responseJson(res, 200, { ok: true })
              } else {
                responseJson(res, 400, { ok: false, error: { code: outcome.code } })
              }
              return
            }
            const parsed = parseGatewayJoinInput(rawInput)
            if (parsed === null || parsed.kind === 'invite') {
              responseJson(res, 400, { ok: false, error: { code: 'invalid-invite' } })
              return
            }
            if (isOfficialGatewayHost(parsed.hostname, officialOrigin)) {
              responseJson(res, 400, { ok: false, error: { code: 'official-gateway-use-oauth' } })
              return
            }

            // Path A: authenticate transiently with the gateway owner account,
            // fetch only that account's networks, and logout immediately in
            // `finally`. Bare public hostnames strictly require HTTPS so
            // credentials are never sent in plaintext HTTP.
            const email = stringOrEmpty(body.email).trim()
            const password = typeof body.password === 'string' ? body.password : ''
            if (email === '' || password === '') {
              responseJson(res, 400, { ok: false, error: { code: 'credentials-required' } })
              return
            }

            const candidates: Array<{ tls: boolean; origin: string }> =
              parsed.schemeMode === 'https'
                ? [{ tls: true, origin: `https://${parsed.rawHost}:${parsed.port}` }]
                : parsed.schemeMode === 'http'
                  ? [{ tls: false, origin: `http://${parsed.rawHost}:${parsed.port}` }]
                  : isLoopbackOrPrivateHostname(parsed.hostname)
                    ? [
                        { tls: true, origin: `https://${parsed.rawHost}:${parsed.port}` },
                        { tls: false, origin: `http://${parsed.rawHost}:${parsed.port}` },
                      ]
                    : [{ tls: true, origin: `https://${parsed.rawHost}:${parsed.port}` }]

            let reachable: { tls: boolean; origin: string } | null = null
            for (const candidate of candidates) {
              try {
                const probeRes = await fetchImpl(`${candidate.origin}/peer/v1/ping`, {
                  method: 'GET',
                  redirect: 'manual',
                  signal: AbortSignal.timeout(CLAIM_TIMEOUT_MS),
                })
                if (probeRes.status === 426 && !candidate.tls) {
                  const upgradedOrigin = `https://${parsed.rawHost}:${parsed.port}`
                  try {
                    const upgradedRes = await fetchImpl(`${upgradedOrigin}/peer/v1/ping`, {
                      method: 'GET',
                      redirect: 'manual',
                      signal: AbortSignal.timeout(CLAIM_TIMEOUT_MS),
                    })
                    if (await isValidGatewayPing(upgradedRes)) {
                      reachable = { tls: true, origin: upgradedOrigin }
                      break
                    }
                  } catch {
                  }
                  continue
                }
                if (await isValidGatewayPing(probeRes)) {
                  reachable = candidate
                  break
                }
              } catch {
              }
            }

            if (reachable === null) {
              responseJson(res, 502, { ok: false, error: { code: 'gateway-unreachable' } })
              return
            }

            const loginStartedAt = Date.now()
            let loginRes: Response
            try {
              loginRes = await fetchImpl(`${reachable.origin}/api/v1/auth/login`, {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({ email, password, devicePublicKeyHex: engine.pairingIdentity().publicKeyHex }),
                redirect: 'manual',
                signal: AbortSignal.timeout(CLAIM_TIMEOUT_MS),
              })
            } catch {
              responseJson(res, 502, { ok: false, error: { code: 'gateway-unreachable' } })
              return
            }

            if (loginRes.status === 401 || loginRes.status === 403) {
              responseJson(res, 401, { ok: false, error: { code: 'auth-failed' } })
              return
            }
            if (loginRes.status === 429) {
              responseJson(res, 429, { ok: false, error: { code: 'rate-limited' } })
              return
            }
            if (!loginRes.ok) {
              responseJson(res, 502, { ok: false, error: { code: 'gateway-unreachable' } })
              return
            }
            const sessionCookie = extractGatewaySessionCookie(loginRes.headers)
            if (sessionCookie === undefined) {
              responseJson(res, 502, { ok: false, error: { code: 'gateway-unreachable' } })
              return
            }

            let networks: GatewayNetworkCandidate[] | null = null
            let listFailureStatus: number | null = null
            let listFailureCode: string | null = null
            try {
              const login = await loginRes.json().catch(() => null) as { data?: { ownerPermits?: Record<string, unknown> } } | null
              const ownerPermits = login?.data?.ownerPermits
              const listRes = await fetchImpl(`${reachable.origin}/api/v1/networks`, {
                method: 'GET',
                headers: { cookie: sessionCookie },
                redirect: 'manual',
                signal: AbortSignal.timeout(CLAIM_TIMEOUT_MS),
              })
              if (listRes.status === 401 || listRes.status === 403) {
                listFailureStatus = 401
                listFailureCode = 'auth-failed'
              } else if (!listRes.ok) {
                listFailureStatus = 502
                listFailureCode = 'gateway-unreachable'
              } else {
                const rawJson = JSON.parse(await listRes.text()) as unknown
                networks = parseGatewayNetworkList(rawJson)
                if (networks !== null && ownerPermits !== undefined) {
                  const valid = networks.every((network) => {
                    const permit = ownerPermits?.[network.id]
                    if (typeof permit !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(permit)) return false
                    network.ownerPermit = permit
                    return true
                  })
                  if (!valid) networks = null
                }
                if (networks === null) {
                  listFailureStatus = 502
                  listFailureCode = 'gateway-unreachable'
                }
              }
            } catch {
              listFailureStatus = 502
              listFailureCode = 'gateway-unreachable'
            } finally {
              await fetchImpl(`${reachable.origin}/api/v1/auth/logout`, {
                method: 'POST',
                headers: { cookie: sessionCookie },
                redirect: 'manual',
                signal: AbortSignal.timeout(CLAIM_TIMEOUT_MS),
              }).catch(() => {})
            }

            if (networks === null) {
              responseJson(res, listFailureStatus ?? 502, { ok: false, error: { code: listFailureCode ?? 'gateway-unreachable' } })
              return
            }

            const explicitNetId = requestedNetworkId !== '' ? requestedNetworkId : (parsed.networkId ?? '')
            let matched: GatewayNetworkCandidate
            if (explicitNetId !== '') {
              if (!/^[0-9a-f]{16}$/.test(explicitNetId)) {
                responseJson(res, 400, { ok: false, error: { code: 'invalid-invite' } })
                return
              }
              const found = networks.find((n) => n.id === explicitNetId)
              if (!found) {
                responseJson(res, 404, { ok: false, error: { code: 'no-network' } })
                return
              }
              matched = found
            } else if (networks.length === 0) {
              responseJson(res, 404, { ok: false, error: { code: 'no-network' } })
              return
            } else if (networks.length === 1) {
              matched = networks[0]
            } else {
              if (selectionCache.size >= MAX_GATEWAY_SELECTIONS) {
                const oldestKey = selectionCache.keys().next().value
                if (oldestKey !== undefined) selectionCache.delete(oldestKey)
              }
              const nextToken = randomBytes(24).toString('hex')
              selectionCache.set(nextToken, {
                expiresAt: loginStartedAt + GATEWAY_SELECTION_TTL_MS,
                rawHost: parsed.rawHost,
                hostname: parsed.hostname,
                port: parsed.port,
                tls: reachable.tls,
                networks,
              })
              responseJson(res, 409, {
                ok: false,
                error: { code: 'select-network' },
                selectionToken: nextToken,
                networks: networks.map(({ id, name, admissionMode }) => ({ id, name, admissionMode })),
              })
              return
            }

            const synthesizedUri = synthesizeGatewayInvite(
              { rawHost: parsed.rawHost, hostname: parsed.hostname, port: parsed.port, tls: reachable.tls },
              matched,
            )
            const outcome = matched.ownerPermit === undefined
              ? await engine.joinNetwork(synthesizedUri)
              : await engine.joinNetwork(synthesizedUri, matched.ownerPermit)
            if (outcome.ok) {
              options.telemetry?.notifyStateChanged()
              responseJson(res, 200, {
                ok: true,
                networkId: matched.id,
                manualApproval: matched.admissionMode === 'manual',
              })
            } else {
              responseJson(res, 400, { ok: false, error: { code: outcome.code } })
            }
            return
          }
          if (route === CLIENT_PEER_LEAVE_ROUTE) {
            const expectedNetworkId =
              typeof body.expectedNetworkId === 'string' && body.expectedNetworkId.trim() !== ''
                ? body.expectedNetworkId.trim()
                : undefined
            if (expectedNetworkId !== undefined) {
              const currentNetworkId = engine.status().networkId ?? null
              if (currentNetworkId !== expectedNetworkId) {
                responseJson(res, 409, {
                  ok: false,
                  error: { code: 'network-changed', currentNetworkId },
                })
                return
              }
            }
            const out = await engine.leaveNetwork()
            options.telemetry?.notifyStateChanged()
            const gatewaySynced =
              out !== null && typeof out === 'object' && typeof (out as { gatewaySynced?: unknown }).gatewaySynced === 'boolean'
                ? (out as { gatewaySynced: boolean }).gatewaySynced
                : undefined
            responseJson(res, 200, gatewaySynced !== undefined ? { ok: true, gatewaySynced } : { ok: true })
            return
          }
          if (route === CLIENT_PEER_DISMISS_REVOKED_ROUTE) {
            engine.dismissRevokedNotice?.()
            responseJson(res, 200, { ok: true })
            return
          }
          if (route === CLIENT_PEER_TOGGLE_MOUNT_ROUTE) {
            const nodeId = body.nodeId
            const mounted = body.mounted
            if (typeof nodeId !== 'string' || nodeId === '' || typeof mounted !== 'boolean') {
              responseJson(res, 400, { ok: false, error: { code: 'bad-request', message: 'nodeId (non-empty string) and mounted (boolean) are required' } })
              return
            }
            // 引擎内部按小写 8-hex 存节点 id——路由层先归一，大小写粘贴无感。
            engine.setNodeDisabled(nodeId.toLowerCase(), !mounted)
            responseJson(res, 200, { ok: true })
            return
          }
          if (route === CLIENT_PEER_TRUST_ROUTE) {
            const nodeId = body.nodeId
            if (typeof nodeId !== 'string' || nodeId === '') {
              responseJson(res, 400, { ok: false, error: { code: 'bad-request', message: 'nodeId (non-empty string) is required' } })
              return
            }
            if (!engine.trustPeer(nodeId.toLowerCase())) {
              responseJson(res, 404, { ok: false, error: { code: 'unknown-peer' } })
              return
            }
            responseJson(res, 200, { ok: true })
            return
          }
          if ('preferredRelayId' in body) {
            const rawPreferred = body.preferredRelayId
            if (rawPreferred !== null && (typeof rawPreferred !== 'string' || !/^[a-z0-9][a-z0-9-]{0,47}$/.test(rawPreferred))) {
              responseJson(res, 400, { ok: false, error: { code: 'invalid-relay' } })
              return
            }
            engine.setPreferredRelay?.(rawPreferred)
            responseJson(res, 200, { ok: true })
            return
          }
          engine.reprobePunch()
          responseJson(res, 200, { ok: true })
          return
        }
      }
      responseJson(res, 404, { ok: false, error: { code: 'not-found', message: 'Unknown client route' } })
    } catch (error) {
      // Only the route's OWN refusals carry a message; anything else is a bug
      // and answers a bare 500 — internal error text (absolute paths, stack
      // fragments) never reaches the browser (T16-fix).
      if (error instanceof ClientRouteError) {
        responseJson(res, error.status, { ok: false, error: { code: error.code, message: error.message } })
        return
      }
      if (error instanceof PairingError) {
        options.telemetry?.recordError({
          subsystem: 'oauth',
          errorCode: mapPairingErrorToTelemetry(error.code),
          httpStatus: error.status,
        })
        responseJson(res, error.status, { ok: false, error: { code: error.code } })
        return
      }
      responseJson(res, 500, { ok: false, error: { code: 'internal' } })
    }
  }
}
