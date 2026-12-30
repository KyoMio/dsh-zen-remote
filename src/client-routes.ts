/**
 * Client HTTP route facade: preserves the external route constants,
 * `FetchLike`, `ClientHandlerOptions`, `ClientHandler`, and
 * `createClientHandler()` contracts while delegating domain route handling to
 * `./client-routes/*`.
 */

import type { IncomingMessage, ServerResponse } from 'node:http'
import { admitRejectionCode } from './admin-routes.js'
import type { AdminAdmission } from './admin-routes.js'
import type { FetchRouteInterceptDiagnostics } from './fetch-route-intercept.js'
import { responseJson } from './http.js'
import type { CurrentSessionRead, InterceptDiagnostics } from './intercept.js'
import type { LogRingEntry } from './log-ring.js'
import type { PeerEngine } from './peer/engine.js'
import { PairingError, PairingOAuthClient } from './peer/pairing-oauth.js'
import type { BridgeStatus } from './plugin-bridge.js'
import type { PluginRouteInterceptDiagnostics } from './plugin-route-intercept.js'
import type { RelayClient } from './relay-client.js'
import type { RelayPool } from './relay-pool.js'
import { clearPairingOAuthIfMatches, readPairingOAuth, writePairingOAuth } from './state-store.js'
import type { TelemetryClient } from './telemetry/client.js'
import {
  CLIENT_CLAIM_ROUTE,
  CLIENT_CURRENT_SESSION_ROUTE,
  CLIENT_DEBUG_REPORT_ROUTE,
  CLIENT_HTTP_ROUTE_PREFIX,
  CLIENT_NETWORK_HINT_ROUTE,
  CLIENT_PEER_DISMISS_REVOKED_ROUTE,
  CLIENT_PEER_JOIN_ROUTE,
  CLIENT_PEER_LEAVE_ROUTE,
  CLIENT_PEER_PAIRING_ROUTE,
  CLIENT_PEER_PREFIX,
  CLIENT_PEER_REPROBE_ROUTE,
  CLIENT_PEER_STATUS_ROUTE,
  CLIENT_PEER_TOGGLE_MOUNT_ROUTE,
  CLIENT_PEER_TRUST_ROUTE,
  CLIENT_RECONNECT_ROUTE,
  CLIENT_REMOTE_STATUS_ROUTE,
  CLIENT_ROUTE_PREFIX,
  CLIENT_SERVERS_PREFIX,
  CLIENT_STATUS_ROUTE,
  CLIENT_TELEMETRY_ACK_ROUTE,
  CLIENT_TELEMETRY_PREVIEW_ROUTE,
  CLIENT_TELEMETRY_STEP_ROUTE,
  CLIENT_UNPAIR_ROUTE,
  CLIENT_UNSHARE_ROUTE,
} from './client-routes/constants.js'
import {
  ClientRouteError,
  createLangResolver,
  createMismatchMessage,
  mapPairingErrorToTelemetry,
  respondNotFound,
  type FetchLike,
} from './client-routes/http-helpers.js'
import { handlePairingRoute, type PairingRoutesContext } from './client-routes/pairing-routes.js'
import type { GatewaySelectionEntry } from './client-routes/peer-join.js'
import { handlePeerRoute, type PeerRoutesContext } from './client-routes/peer-routes.js'
import { handleStatusRoute, type StatusRoutesContext } from './client-routes/status-routes.js'
import { handleTelemetryRoute, isTelemetryRoute, type TelemetryRoutesContext } from './client-routes/telemetry-routes.js'
import {
  handleWorkspaceProxyRoute,
  isWorkspaceProxyRoute,
  type WorkspaceProxyContext,
} from './client-routes/workspace-proxy.js'

export {
  CLIENT_CLAIM_ROUTE,
  CLIENT_CURRENT_SESSION_ROUTE,
  CLIENT_DEBUG_REPORT_ROUTE,
  CLIENT_HTTP_ROUTE_PREFIX,
  CLIENT_NETWORK_HINT_ROUTE,
  CLIENT_PEER_DISMISS_REVOKED_ROUTE,
  CLIENT_PEER_JOIN_ROUTE,
  CLIENT_PEER_LEAVE_ROUTE,
  CLIENT_PEER_PAIRING_ROUTE,
  CLIENT_PEER_PREFIX,
  CLIENT_PEER_REPROBE_ROUTE,
  CLIENT_PEER_STATUS_ROUTE,
  CLIENT_PEER_TOGGLE_MOUNT_ROUTE,
  CLIENT_PEER_TRUST_ROUTE,
  CLIENT_RECONNECT_ROUTE,
  CLIENT_REMOTE_STATUS_ROUTE,
  CLIENT_ROUTE_PREFIX,
  CLIENT_SERVERS_PREFIX,
  CLIENT_STATUS_ROUTE,
  CLIENT_TELEMETRY_ACK_ROUTE,
  CLIENT_TELEMETRY_PREVIEW_ROUTE,
  CLIENT_TELEMETRY_STEP_ROUTE,
  CLIENT_UNPAIR_ROUTE,
  CLIENT_UNSHARE_ROUTE,
}
export type { FetchLike }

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
   * follow `effectiveMaxServers`, i.e. `pool.maxServers()` — the one
   * synthesis that folds the peer mode's network cap in, matching what
   * `pool.pair()` enforces. This getter answers only as the fallback for a
   * mount without a pool, or a pool predating the getter (test stubs).
   * Missing answers the historic constant 8. */
  getMaxServers?: () => number
  getPeerEngine?: () => PeerEngine | undefined
  getPeerIdentityError?: () => string | undefined
  getPeerNetwork?: () => { gatewayHttpOrigin: string; gatewayConsoleOrigin?: string | undefined; joinKey?: string | undefined } | undefined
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

export type ClientHandler = (req: IncomingMessage, res: ServerResponse) => Promise<void>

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
  const resolveLang = createLangResolver(options.lang)
  const mismatchMessage = createMismatchMessage(resolveLang)

  const telemetryCtx: TelemetryRoutesContext = { telemetry: options.telemetry }
  const pairingCtx: PairingRoutesContext = {
    fetchImpl,
    pool: options.pool,
    getMaxServers: options.getMaxServers,
    telemetry: options.telemetry,
  }
  const statusCtx: StatusRoutesContext = {
    getRowConfig: options.getRowConfig,
    fetchImpl,
    probeTimeoutMs: options.probeTimeoutMs,
    getServiceProbe: options.getServiceProbe,
    getRelayClient: options.getRelayClient,
    pool: options.pool,
    getPluginBridgeStatusForServer: options.getPluginBridgeStatusForServer,
    getIntercept: options.getIntercept,
    getFetchRouteIntercept: options.getFetchRouteIntercept,
    getPluginRouteIntercept: options.getPluginRouteIntercept,
    getPluginBridgeStatus: options.getPluginBridgeStatus,
    getLocalPlugins: options.getLocalPlugins,
    onCurrentSession: options.onCurrentSession,
    onLocalSavedPath: options.onLocalSavedPath,
    getLogSnapshot: options.getLogSnapshot,
    getGatewaySummary: options.getGatewaySummary,
    getProfileName: options.getProfileName,
    getPluginVersion: options.getPluginVersion,
    getMaxServers: options.getMaxServers,
    getPeerEngine: options.getPeerEngine,
    getPeerNetwork: options.getPeerNetwork,
    getPeerNetworkOrigin: options.getPeerNetworkOrigin,
    getHostedDiagnostics: options.getHostedDiagnostics,
    getAllowRemoteWorkspaceManage: options.getAllowRemoteWorkspaceManage,
    mismatchMessage,
  }
  const workspaceProxyCtx: WorkspaceProxyContext = {
    pool: options.pool,
    getRelayClient: options.getRelayClient,
    virtualizeWorkspaceId: options.virtualizeWorkspaceId,
    mismatchMessage,
  }
  const peerCtx: PeerRoutesContext = {
    fetchImpl,
    pool: options.pool,
    getMaxServers: options.getMaxServers,
    getPeerEngine: options.getPeerEngine,
    getPeerIdentityError: options.getPeerIdentityError,
    getPeerNetwork: options.getPeerNetwork,
    getPeerNetworkOrigin: options.getPeerNetworkOrigin,
    officialPairingOrigin: options.officialPairingOrigin,
    pairing,
    selectionCache,
    telemetry: options.telemetry,
  }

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
      if (
        options.remoteStatusOnly === true
        && route !== CLIENT_REMOTE_STATUS_ROUTE
        && route !== CLIENT_DEBUG_REPORT_ROUTE
        && !isTelemetryRoute(route)
      ) {
        respondNotFound(res)
        return
      }
      if (await handleTelemetryRoute(req, res, route, method, telemetryCtx)) return
      if (await handlePairingRoute(req, res, route, method, pairingCtx)) return
      if (await handleStatusRoute(req, res, route, method, statusCtx)) return
      if (await handleWorkspaceProxyRoute(req, res, route, method, workspaceProxyCtx)) return
      if (await handlePeerRoute(req, res, route, method, peerCtx)) return
      respondNotFound(res)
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
