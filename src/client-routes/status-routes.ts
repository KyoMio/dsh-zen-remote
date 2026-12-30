import type { IncomingMessage, ServerResponse } from 'node:http'
import { homedir } from 'node:os'
import { peerOverview } from '../admin-routes.js'
import { classifyProbe, normalizeServerUrl, RELAY_PING_PATH } from '../client-pairing.js'
import type { ProbeState } from '../client-pairing.js'
import { readFileConfig, resolveConfig, unwrapVolatile } from '../config.js'
import { resolveCompatPolicy, serializeCompatPolicyBundle } from '../compat-policy.js'
import { assembleDebugReport } from '../debug-report.js'
import type { FetchRouteInterceptDiagnostics } from '../fetch-route-intercept.js'
import { responseJson } from '../http.js'
import type { CurrentSessionRead, InterceptDiagnostics } from '../intercept.js'
import type { LogRingEntry } from '../log-ring.js'
import type { PeerEngine } from '../peer/engine.js'
import type { BridgeStatus } from '../plugin-bridge.js'
import type { PluginRouteInterceptDiagnostics } from '../plugin-route-intercept.js'
import { relayCredentialsDigest, RelayError } from '../relay-client.js'
import type { RelayClient } from '../relay-client.js'
import type { RelayPool, RelayPoolEntryView } from '../relay-pool.js'
import { canonicalHome, resolveDshVersion } from '../relay-server.js'
import { fromVirtual } from '../virtual-id.js'
import {
  CLIENT_CURRENT_SESSION_ROUTE,
  CLIENT_DEBUG_REPORT_ROUTE,
  CLIENT_LOCAL_SAVED_PATH_ROUTE,
  CLIENT_NETWORK_HINT_ROUTE,
  CLIENT_RECONNECT_ROUTE,
  CLIENT_REMOTE_STATUS_ROUTE,
  CLIENT_STATUS_ROUTE,
  CLIENT_UNSHARE_ROUTE,
} from './constants.js'
import { configuredConsoleOriginOf, relayQuotaStatusFieldsOf } from './peer-routes.js'
import {
  effectiveMaxServers,
  PROBE_TIMEOUT_MS,
  readJsonBody,
  requireMethod,
  requireSameOriginPost,
  respondNotFound,
  stringOrEmpty,
  type FetchLike,
} from './http-helpers.js'

/** Longest `sessionId` the current-session route accepts (T62): real ids —
 * a local `session-<uuid>` or a `zr~<serverId>~<id>` virtual id — are far
 * shorter; the cap bounds garbage, not reality. */
const MAX_CURRENT_SESSION_ID = 512

export interface StatusRoutesContext {
  readonly getRowConfig: () => unknown
  readonly fetchImpl: FetchLike
  readonly probeTimeoutMs?: number
  readonly getServiceProbe?: () => Record<string, unknown>
  readonly getRelayClient?: () => RelayClient | undefined
  readonly pool?: RelayPool
  readonly getPluginBridgeStatusForServer?: (serverId: string | undefined, client: RelayClient) => BridgeStatus[]
  readonly getIntercept?: () => InterceptDiagnostics | undefined
  readonly getFetchRouteIntercept?: () => FetchRouteInterceptDiagnostics | undefined
  readonly getPluginRouteIntercept?: () => PluginRouteInterceptDiagnostics | undefined
  readonly getPluginBridgeStatus?: () => BridgeStatus[]
  readonly getLocalPlugins?: () => readonly { plugin: string; version: string; adapted?: boolean; stagedVersion?: string }[]
  readonly onCurrentSession?: (read: CurrentSessionRead, reportedLang?: 'zh' | 'en') => void
  readonly onLocalSavedPath?: (savedPath: string) => void
  readonly getLogSnapshot?: () => readonly LogRingEntry[]
  readonly getGatewaySummary?: () => Record<string, unknown> | Promise<Record<string, unknown>>
  readonly getProfileName?: () => string | undefined
  readonly getPluginVersion?: () => string
  readonly getMaxServers?: () => number
  readonly getPeerEngine?: () => PeerEngine | undefined
  readonly getPeerNetwork?: () => { gatewayHttpOrigin: string; gatewayConsoleOrigin?: string | undefined; joinKey?: string | undefined } | undefined
  readonly getPeerNetworkOrigin?: () => string | undefined
  readonly getHostedDiagnostics?: () => Record<string, unknown> | undefined
  readonly getAllowRemoteWorkspaceManage?: () => boolean
  readonly mismatchMessage: () => string
}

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
  ctx: StatusRoutesContext,
  compatRelay: RelayClient | undefined,
  pluginBridgeOverride?: BridgeStatus[],
): (body: Record<string, unknown>) => Record<string, unknown> {
  const intercept = ctx.getIntercept?.()
  const fetchRouteIntercept = ctx.getFetchRouteIntercept?.()
  const serviceProbe = ctx.getServiceProbe?.()
  const pluginRouteIntercept = ctx.getPluginRouteIntercept?.()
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
  const localPlugins = ctx.getLocalPlugins?.()
  const compatPolicy = serializeCompatPolicyBundle(resolveCompatPolicy(process.env))
  return (body: Record<string, unknown>): Record<string, unknown> => {
    let next: Record<string, unknown> = {
      ...body,
      pluginBridge: pluginBridgeOverride ?? ctx.getPluginBridgeStatus?.() ?? [],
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

function poolServerStatus(entry: RelayPoolEntryView, ctx: StatusRoutesContext): Record<string, unknown> {
  const client = entry.client
  const dshVersion = client.handshakeInfo?.dshVersion
  return {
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
    pluginBridge: ctx.getPluginBridgeStatusForServer?.(entry.serverId, client) ?? [],
  }
}

async function poolStatusBodyOf(ctx: StatusRoutesContext): Promise<Record<string, unknown>> {
  const pool = ctx.pool as RelayPool
  const entries = pool.entries()
  const first = entries[0]
  const bridgeOverride = first !== undefined
    ? ctx.getPluginBridgeStatusForServer?.(first.serverId, first.client) ?? []
    : []
  const withDiagnostics = diagnosticsDecorator(ctx, first?.client, bridgeOverride)
  const servers = entries.map((entry) => poolServerStatus(entry, ctx))
  const maxServers = effectiveMaxServers(pool, ctx.getMaxServers)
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

async function statusBodyOf(ctx: StatusRoutesContext): Promise<Record<string, unknown>> {
  if (ctx.pool !== undefined) return poolStatusBodyOf(ctx)
  const compatRelay = ctx.getRelayClient?.()
  const withDiagnostics = diagnosticsDecorator(ctx, compatRelay)
  const row = ctx.getRowConfig()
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
  const relay = ctx.getRelayClient?.()
  if (relay === undefined) {
    const state = await probe(ctx.fetchImpl, normalized.url, token, ctx.probeTimeoutMs)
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
    const info = await withProbeTimeout(relay.connect(), ctx.probeTimeoutMs)
    return withDiagnostics(deviceStatusBody('online', info, normalized.url, relay.deviceNameSyncing))
  } catch (error) {
    const body: Record<string, unknown> = { state: probeStateOfRelayError(error), serverUrl: normalized.url }
    if (relay.nextRetryAt !== null && relay.nextRetryAt !== undefined) body.nextRetryAt = relay.nextRetryAt
    if (relay.lastError !== undefined) body.lastError = relay.lastError
    return withDiagnostics(body)
  }
}

async function handleDebugReportRoute(res: ServerResponse, method: string, ctx: StatusRoutesContext): Promise<void> {
  const logs = ctx.getLogSnapshot?.()
  if (logs === undefined) {
    respondNotFound(res)
    return
  }
  requireMethod(res, method, 'GET')
  const row = ctx.getRowConfig()
  const record = row !== null && typeof row === 'object' && !Array.isArray(row) ? row as Record<string, unknown> : {}
  const values = resolveConfig(record, readFileConfig(), process.env).values
  const rawMaxUpload: unknown = unwrapVolatile(record.maxUploadBytes)
  const maxUploadBytes = typeof rawMaxUpload === 'number' && Number.isFinite(rawMaxUpload) && rawMaxUpload > 0
    ? rawMaxUpload
    : undefined
  const rawProfile = ctx.getProfileName?.()
  const peerStatus = ctx.getPeerEngine?.()?.status()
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
  const hostedDiagnostics = ctx.getHostedDiagnostics?.()
  const report = assembleDebugReport({
    meta: {
      generatedAt: new Date().toISOString(),
      pluginVersion: ctx.getPluginVersion?.() ?? 'unknown',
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
    statusBody: await statusBodyOf(ctx),
    ...(ctx.getGatewaySummary === undefined ? {} : { gatewaySummary: await ctx.getGatewaySummary() }),
    ...(peerDiagnostics === undefined ? {} : { peerDiagnostics }),
    ...(hostedDiagnostics === undefined ? {} : { hostedDiagnostics }),
    logs,
    home: homedir(),
  })
  responseJson(res, 200, report)
}

async function handleReconnectRoute(
  req: IncomingMessage,
  res: ServerResponse,
  method: string,
  ctx: StatusRoutesContext,
): Promise<void> {
  requireSameOriginPost(req, res, method)
  const relay = ctx.getRelayClient?.()
  const pool = ctx.pool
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
}

async function handleNetworkHintRoute(
  req: IncomingMessage,
  res: ServerResponse,
  method: string,
  ctx: StatusRoutesContext,
): Promise<void> {
  requireSameOriginPost(req, res, method)
  const relay = ctx.getRelayClient?.()
  const pool = ctx.pool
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
}

function handleRemoteStatusRoute(
  req: IncomingMessage,
  res: ServerResponse,
  method: string,
  ctx: StatusRoutesContext,
): void {
  requireMethod(res, method, 'GET')
  const pool = ctx.pool
  const intercept = ctx.getIntercept?.()
  const localDshVersion = resolveDshVersion()
  const localPluginsRaw = ctx.getLocalPlugins?.()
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
    ctx.getPluginBridgeStatusForServer?.(serverId, client) ?? []
  const bridgedOf = (statuses: readonly BridgeStatus[]): string[] =>
    statuses
      .filter((status) => status.bridged)
      .map((status) => status.plugin)
      .sort()
  if (pool !== undefined) {
    const entries = pool.entries()
    const first = entries[0]
    const peerEngine = ctx.getPeerEngine?.()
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
        ...(ctx.getPluginBridgeStatusForServer !== undefined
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
    const workspaceManage = ctx.getAllowRemoteWorkspaceManage?.() ?? true
    const remotePeerNet = ctx.getPeerNetwork?.()
    const peerGatewayOrigin = remotePeerNet?.gatewayHttpOrigin ?? ctx.getPeerNetworkOrigin?.()
    const peerConsoleOrigin = configuredConsoleOriginOf(peerStatus, peerGatewayOrigin, remotePeerNet?.gatewayConsoleOrigin)
    responseJson(res, 200, {
      state: topState,
      versionMismatch: (first?.client.compat?.different?.length ?? 0) > 0,
      serverName: first?.displayName || first?.serverName || '',
      closed: Object.fromEntries((intercept?.closedSessions ?? []).map((record) => [record.sessionId, record.reason])),
      bridgedPlugins: bridgedOf(firstStatuses),
      ...(ctx.getPluginBridgeStatusForServer !== undefined
        ? { pluginBridge: firstStatuses.map(serializeRemoteBridgeStatus) }
        : {}),
      ...(typeof firstDshVersion === 'string' && firstDshVersion !== '' ? { dshVersion: firstDshVersion } : {}),
      servers,
      workspaceManage,
      ...(workspaceManage ? { hostHome: canonicalHome(), hostPlatform: process.platform } : {}),
      ...(peerEngine !== undefined ? { peerMode: true } : {}),
      ...(peerStatus !== undefined ? relayQuotaStatusFieldsOf(peerStatus, peerGatewayOrigin, peerConsoleOrigin ?? undefined) : {}),
      ...(peerStatus !== undefined && req.headers['x-zen-remote-via'] !== undefined
        ? { peerOverview: peerOverview(peerStatus) } : {}),
      ...localMeta,
    })
    return
  }
  const relay = ctx.getRelayClient?.()
  const extras = handshakeExtras(relay?.handshakeInfo)
  const singleStatuses = ctx.getPluginBridgeStatus?.() ?? []
  const workspaceManage = ctx.getAllowRemoteWorkspaceManage?.() ?? true
  responseJson(res, 200, {
    state: remoteStatusStateOf(relay),
    versionMismatch: (relay?.compat?.different?.length ?? 0) > 0,
    serverName: relay?.handshakeInfo?.serverName ?? '',
    closed: Object.fromEntries((intercept?.closedSessions ?? []).map((record) => [record.sessionId, record.reason])),
    bridgedPlugins: bridgedOf(singleStatuses),
    ...(ctx.getPluginBridgeStatus !== undefined
      ? { pluginBridge: singleStatuses.map(serializeRemoteBridgeStatus) }
      : {}),
    ...extras,
    workspaceManage,
    ...(workspaceManage && relay === undefined
      ? { hostHome: canonicalHome(), hostPlatform: process.platform }
      : {}),
    ...localMeta,
  })
}

async function handleCurrentSessionRoute(
  req: IncomingMessage,
  res: ServerResponse,
  method: string,
  ctx: StatusRoutesContext,
): Promise<void> {
  const sink = ctx.onCurrentSession
  if (sink === undefined) {
    respondNotFound(res)
    return
  }
  requireSameOriginPost(req, res, method)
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
}

async function handleLocalSavedPathRoute(
  req: IncomingMessage,
  res: ServerResponse,
  method: string,
  ctx: StatusRoutesContext,
): Promise<void> {
  const sink = ctx.onLocalSavedPath
  if (sink === undefined) {
    respondNotFound(res)
    return
  }
  requireSameOriginPost(req, res, method)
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
}

async function handleUnshareRoute(
  req: IncomingMessage,
  res: ServerResponse,
  method: string,
  ctx: StatusRoutesContext,
): Promise<void> {
  requireSameOriginPost(req, res, method)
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
  const pool = ctx.pool
  if (pool !== undefined) {
    const entry = pool.getByServerId(parts.serverId)
    if (entry === undefined) {
      responseJson(res, 200, { ok: false, error: { code: 'remote-mismatch', message: ctx.mismatchMessage() } })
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
  const relay = ctx.getRelayClient?.()
  if (relay === undefined) {
    responseJson(res, 503, { ok: false, error: { code: 'unavailable', message: 'No relay client is running' } })
    return
  }
  // A session of a DIFFERENT server than the current handshake would
  // just answer not-shared out there — the mismatch is answerable
  // locally, with the code the interceptor uses for the same fact.
  if (relay.handshakeInfo === undefined || relay.handshakeInfo.serverId !== parts.serverId) {
    responseJson(res, 200, { ok: false, error: { code: 'remote-mismatch', message: ctx.mismatchMessage() } })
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
}

export async function handleStatusRoute(
  req: IncomingMessage,
  res: ServerResponse,
  route: string,
  method: string,
  ctx: StatusRoutesContext,
): Promise<boolean> {
  if (route === CLIENT_STATUS_ROUTE) {
    requireMethod(res, method, 'GET')
    responseJson(res, 200, await statusBodyOf(ctx))
    return true
  }
  if (route === CLIENT_DEBUG_REPORT_ROUTE) {
    await handleDebugReportRoute(res, method, ctx)
    return true
  }
  if (route === CLIENT_RECONNECT_ROUTE) {
    await handleReconnectRoute(req, res, method, ctx)
    return true
  }
  if (route === CLIENT_NETWORK_HINT_ROUTE) {
    await handleNetworkHintRoute(req, res, method, ctx)
    return true
  }
  if (route === CLIENT_REMOTE_STATUS_ROUTE) {
    handleRemoteStatusRoute(req, res, method, ctx)
    return true
  }
  if (route === CLIENT_CURRENT_SESSION_ROUTE) {
    await handleCurrentSessionRoute(req, res, method, ctx)
    return true
  }
  if (route === CLIENT_LOCAL_SAVED_PATH_ROUTE) {
    await handleLocalSavedPathRoute(req, res, method, ctx)
    return true
  }
  if (route === CLIENT_UNSHARE_ROUTE) {
    await handleUnshareRoute(req, res, method, ctx)
    return true
  }
  return false
}
