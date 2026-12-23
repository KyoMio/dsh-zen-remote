/**
 * Stage 4 wiring: HTTP route registration (admin, hosted internal, wizard,
 * relay, client, file-download, share-export), installation of the three
 * client-side interceptors (typertGateway, fetch-route, plugin-route),
 * restart watcher, CLI IPC server, and unified disposal.
 */

import { timingSafeEqual } from 'node:crypto'
import type { IncomingMessage } from 'node:http'
import type { Context } from '@deepseek-ai/cordis'
import { ADMIN_ROUTE_PREFIX, createAdminHandler, type AdminAdmission, type AdminHandlerOptions } from '../admin-routes.js'
import { CLIENT_ROUTE_PREFIX, createClientHandler, type ClientHandlerOptions } from '../client-routes.js'
import { clearUnshadowedRowKeys, writeCliConfig } from '../cli/config-writer.js'
import { acquireCliIpcServer, type CliIpcDelegate } from '../cli/ipc-server.js'
import { connectsRole, readFileConfig, resolveConfig, servesRole, type VapidSubjectStatus } from '../config.js'
import { createFileDownloadBackend, FILE_DOWNLOAD_ROUTE, FILE_TICKET_ROUTE } from '../file-download.js'
import { computeFingerprints } from '../fingerprint.js'
import { checkFetchRouteShape, installFetchRouteIntercept, shouldFallbackInstall } from '../fetch-route-intercept.js'
import type { FetchRouteInterceptDiagnostics, FetchRouteInterceptHandle, FetchRouteShapeCheck } from '../fetch-route-intercept.js'
import type { HostedDirectSignalRequest } from '../hosted-pwa/direct-bridge.js'
import { responseJson } from '../http.js'
import { createLocalOnlyGateway, installIntercept, runSelfCheck } from '../intercept.js'
import type { CurrentSessionRead, InterceptDiagnostics, InterceptHandle } from '../intercept.js'
import { checkGatewayShape, type GatewayShapeCheck } from '../intercept-shape.js'
import { createOwnerPeerSource, createSharedApiFetchGetter } from '../owner-peer.js'
import type { PairingOAuthClient } from '../peer/pairing-oauth.js'
import { collectRefusalTelemetry } from '../plugin-adapter-core.js'
import type { ServerPluginEntry } from '../plugin-bridge.js'
import { createPluginLoopback } from '../plugin-loopback.js'
import { checkWebServerShape, installPluginRouteIntercept } from '../plugin-route-intercept.js'
import type { PluginRouteInterceptDiagnostics, PluginRouteInterceptHandle, WebServerShapeCheck } from '../plugin-route-intercept.js'
import { createPluginTunnel } from '../plugin-tunnel.js'
import { createRelayHandler, loadServerId, RELAY_PREFIX, resolveDshVersion, type RelayGateway } from '../relay-server.js'
import { startRestartWatcher } from '../restart-watcher.js'
import { handleShareExport, SHARE_EXPORT_ROUTE } from '../share-export.js'
import { readPeerNetwork } from '../state-store.js'
import { mapBridgeRefusalToTelemetryCode } from '../telemetry/bridge-refusal.js'
import { resolveUpstreamTokenUrl } from '../upstream-token.js'
import { readTunnelTokenFile, tunnelTokenConfigured } from '../wizard/cloudflared.js'
import { createWizardHandler, WIZARD_ROUTE_PREFIX, type WizardHandlerOptions } from '../wizard/routes.js'
import { cfTokenConfigured, readCfTokenFile } from '../wizard/token-store.js'
import type { ServingStageResult } from './network-vapid.js'
import { startServingIdleSweeper } from './network-vapid.js'
import type { PeerRelayHostedStageResult } from './peer-relay-hosted.js'
import type { RuntimeStageContext } from './runtime-context.js'

const symbols = { original: Symbol.for('cordis.original') } as const

type WebRouteWithAuth = Parameters<Context['webServer']['register']>[0] & {
  auth?: 'anonymous' | 'required' | 'deny'
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

export interface HostRoutesOptions {
  createAdmitFn: (routeCtx: Context) => (req: IncomingMessage) => AdminAdmission
  getVapidSubjectStatus: NonNullable<AdminHandlerOptions['getVapidSubjectStatus']>
  verifyCheck: NonNullable<WizardHandlerOptions['verify']>['check']
}

/**
 * Stage 4a (serving role): register admin, hosted-internal, wizard, idle
 * sweeper, relay, and host-only client routes.
 */
export function wireHostRoutes(
  rt: RuntimeStageContext,
  serving: ServingStageResult,
  options: HostRoutesOptions,
): void {
  const { ctx, config, home, effective, getConfig, reflectNow, telemetryClient } = rt
  const { createAdmitFn, getVapidSubjectStatus, verifyCheck } = options

  rt.cliAdminHandler = createAdminHandler(serving.adminOptionsFor(rt.noopAdmit, getVapidSubjectStatus))
  rt.cliWizardHandler = createWizardHandler(serving.wizardOptionsFor(rt.noopAdmit, verifyCheck))

  ctx.inject(['webServer', 'connection'], (webCtx) => {
    const admit = createAdmitFn(webCtx)
    const wsPort = (webCtx.webServer as unknown as { port?: number } | undefined)?.port
    if (typeof wsPort === 'number' && Number.isInteger(wsPort) && wsPort > 0) rt.servingWebServerPort = wsPort
    webCtx.effect(() => {
      const stopAdmin = webCtx.webServer.register({
        kind: 'prefix',
        path: ADMIN_ROUTE_PREFIX,
        handler: createAdminHandler(serving.adminOptionsFor(admit, getVapidSubjectStatus)),
      })
      const stopHosted = effective.values.role === 'peer'
        ? webCtx.webServer.register({
            kind: 'prefix',
            path: '/_dsh/zen-remote/hosted',
            auth: 'anonymous',
            handler: async (req, res) => {
              const supplied = Buffer.from(String(req.headers['x-zen-remote-hosted-secret'] || ''))
              const expected = Buffer.from(rt.servingHostedSecret ?? '')
              if (!expected.length || supplied.length !== expected.length || !timingSafeEqual(supplied, expected)) {
                responseJson(res, 403, { ok: false, reason: 'forbidden' })
                return
              }
              const subPath = String(req.url || '').split('?')[0]
              if (
                subPath === '/_dsh/zen-remote/hosted/redeem-grant'
                || subPath === '/_dsh/zen-remote/hosted/direct-signal'
                || subPath === '/_dsh/zen-remote/hosted/direct-revoke'
              ) {
                if (req.method !== 'POST') {
                  responseJson(res, 405, { ok: false, reason: 'post-only' })
                  return
                }
                const chunks: Buffer[] = []
                let size = 0
                for await (const c of req) {
                  const b = Buffer.isBuffer(c) ? c : Buffer.from(c)
                  size += b.length
                  if (size > 32768) { responseJson(res, 413, { ok: false }); return }
                  chunks.push(b)
                }
                let body: Record<string, unknown> = {}
                try { body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}') as Record<string, unknown> } catch {}
                if (subPath === '/_dsh/zen-remote/hosted/direct-revoke') {
                  const deviceId = typeof body.deviceId === 'string' && body.deviceId !== '' ? body.deviceId : undefined
                  rt.servingHostedDirectRevoke?.(deviceId)
                  responseJson(res, 200, { ok: true })
                  return
                }
                if (subPath === '/_dsh/zen-remote/hosted/direct-signal') {
                  if (rt.servingHostedDirectSignal === undefined || webCtx.webServer.protocol === 'https:') {
                    responseJson(res, 503, { ok: false, reason: 'direct-unavailable' })
                    return
                  }
                  const reqPayload: HostedDirectSignalRequest = {
                    deviceId: typeof body.deviceId === 'string' ? body.deviceId : 'web',
                    offerSdp: typeof body.offerSdp === 'string' ? body.offerSdp : '',
                    ...(typeof body.offerType === 'string' ? { offerType: body.offerType } : {}),
                    ...(Array.isArray(body.candidates) ? { candidates: body.candidates as HostedDirectSignalRequest['candidates'] } : {}),
                    ...(Array.isArray(body.stunServers) ? { stunServers: body.stunServers as string[] } : {}),
                    ...(typeof body.sessionId === 'string' ? { sessionId: body.sessionId } : {}),
                    ...(typeof body.authCookie === 'string' && body.authCookie !== '' ? { authCookie: body.authCookie } : {}),
                  }
                  const out = await rt.servingHostedDirectSignal(reqPayload)
                  const capReached = !out.ok && out.reason === 'session-cap-reached'
                  responseJson(res, out.ok ? 200 : (capReached ? 503 : 400), out)
                  return
                }
                const grant = typeof body.grant === 'string' ? body.grant : ''
                const routeId = typeof body.routeId === 'string' ? body.routeId : undefined
                if (!grant || rt.servingHostedGrantRedeemer === undefined) {
                  telemetryClient.recordError({ subsystem: 'hosted_pwa', errorCode: 'hosted_grant_failed', httpStatus: 403 })
                  responseJson(res, 403, { ok: false, reason: 'grant-unavailable' })
                  return
                }
                const out = await rt.servingHostedGrantRedeemer(grant, routeId)
                if (!out.ok) {
                  telemetryClient.recordError({ subsystem: 'hosted_pwa', errorCode: 'hosted_grant_failed', httpStatus: 403 })
                }
                responseJson(res, out.ok ? 200 : 403, out)
                return
              }
              responseJson(res, 404, { ok: false, reason: 'not-found' })
            },
          })
        : () => {}
      return () => { stopHosted(); stopAdmin() }
    }, 'dsh-zen-remote: admin routes')
  })

  ctx.inject(['webServer', 'connection'], (wizardCtx) => {
    const admit = createAdmitFn(wizardCtx)
    wizardCtx.effect(() => {
      const unregister = wizardCtx.webServer.register({
        kind: 'prefix',
        path: WIZARD_ROUTE_PREFIX,
        handler: createWizardHandler(serving.wizardOptionsFor(admit, verifyCheck)),
      })
      let cancelled = false
      const restoreTimer = setTimeout(() => {
        if (cancelled) return
        const snap = getConfig().values
        if (snap.ingressMode === 'cloudflared' && serving.cloudflaredManager !== undefined && !serving.cloudflaredManager.isRunning() && tunnelTokenConfigured(home)) {
          const token = readTunnelTokenFile(home)
          if (token !== undefined) void serving.cloudflaredManager.start({ tunnelToken: token }).catch(() => {})
        } else if (snap.ingressMode === 'caddy' && serving.caddyManager !== undefined && !serving.caddyManager.isRunning() && cfTokenConfigured(home)) {
          const token = readCfTokenFile(home)
          if (token !== undefined && snap.ingressPublicUrl !== '') {
            try {
              const parsed = new URL(snap.ingressPublicUrl)
              if (parsed.protocol === 'https:' && parsed.hostname) {
                const httpsPort = parsed.port ? Number(parsed.port) : 443
                const gatewayPort = serving.resolveLiveGatewayPort(snap.port)
                void serving.caddyManager.start({ domain: parsed.hostname, httpsPort, gatewayPort, cfToken: token }).catch(() => {})
              }
            } catch { /* ignore malformed public url */ }
          }
        }
      }, 500)
      restoreTimer.unref?.()
      return () => {
        cancelled = true
        clearTimeout(restoreTimer)
        serving.caddyManager?.stop()
        serving.cloudflaredManager?.stop()
        unregister()
      }
    }, 'dsh-zen-remote: wizard routes')
  })

  startServingIdleSweeper(rt, serving.store)

  ctx.inject(['webServer', 'typertGateway'], (relayCtx) => {
    const gatewayService = (relayCtx as Context & { typertGateway: RelayGateway }).typertGateway
    const relayPeer = createOwnerPeerSource(() => relayCtx.reflect.get('connection'))
    const getApiFetch = createSharedApiFetchGetter(() => relayCtx.reflect.get('connection'), relayPeer)
    relayCtx.effect(() => {
      const getLoopbackTarget = () => {
        const webServer = relayCtx.reflect.get('webServer') as { protocol?: unknown; port?: unknown } | undefined
        const port = typeof webServer?.port === 'number' && webServer.port > 0 ? webServer.port : undefined
        if (port === undefined) throw new Error('the web server exposes no loopback port')
        return { protocol: webServer?.protocol === 'https:' ? ('https:' as const) : ('http:' as const), port }
      }
      const getTokenUrl = () => {
        const webServerObj = relayCtx.reflect.get('webServer')
        const { protocol, port } = getLoopbackTarget()
        return resolveUpstreamTokenUrl(relayCtx, webServerObj, `${protocol}//127.0.0.1:${port}`)
      }
      const pluginLoopback = createPluginLoopback({ getTarget: getLoopbackTarget, getTokenUrl, loopbackSecret: rt.pluginLoopbackSecret })
      const pluginConsent = rt.effectivePluginConsent
      const handler = createRelayHandler({
        secret: serving.relaySecret,
        store: serving.store,
        gateway: createLocalOnlyGateway(gatewayService),
        getApiFetch,
        getPeer: relayPeer,
        parentOf: serving.parentIndex.parentOf,
        deferredRewinds: serving.deferredRewinds,
        hasRewind: () => typeof (reflectNow()?.get('rewind') as { rewind?: unknown } | undefined)?.rewind === 'function',
        getAllowRemoteEnvironments: () => resolveConfig(config, readFileConfig(), process.env).values.allowRemoteEnvironments,
        serverInfo: {
          serverId: loadServerId(home),
          serverName: () => resolveConfig(config, readFileConfig(), process.env).values.serverName,
          dshVersion: resolveDshVersion(),
          fingerprints: () => computeFingerprints(relayCtx),
          plugins: (device?: string) => {
            const consent = pluginConsent(device)
            const table: Record<string, ServerPluginEntry> = {}
            for (const declaration of rt.registry.list()) {
              table[declaration.plugin] = {
                version: declaration.version,
                digest: declaration.digest,
                serverScopeConsent: consent[declaration.plugin] === true,
              }
            }
            return table
          },
        },
        pluginBridge: {
          registry: rt.registry,
          getConsent: pluginConsent,
          loopback: pluginLoopback,
          adapters: rt.adapters,
          tunnel: createPluginTunnel({
            bridge: { registry: rt.registry, getConsent: pluginConsent, loopback: pluginLoopback },
            getTarget: getLoopbackTarget,
            isAccessible: (sessionId) => serving.store.isAccessible(sessionId, serving.parentIndex.parentOf),
            heartbeatMs: 15_000,
            loopbackSecret: rt.pluginLoopbackSecret,
          }),
        },
      })
      const relayRoute: WebRouteWithAuth = {
        kind: 'prefix',
        path: RELAY_PREFIX,
        auth: 'anonymous',
        handler,
      }
      const unregister = relayCtx.webServer.register(relayRoute)
      serving.setRelayHandler(handler)
      rt.servingRelayHandler = handler
      return () => {
        handler.closeAll('plugin row reloaded')
        unregister()
        if (serving.getRelayHandler() === handler) serving.setRelayHandler(undefined)
        if (rt.servingRelayHandler === handler) rt.servingRelayHandler = undefined
      }
    }, 'dsh-zen-remote: relay route')
  })

  if (!connectsRole(effective.values.role)) {
    ctx.inject(['webServer', 'connection'], (clientCtx) => {
      const admit = createAdmitFn(clientCtx)
      clientCtx.effect(() => clientCtx.webServer.register({
        kind: 'prefix',
        path: CLIENT_ROUTE_PREFIX,
        handler: createClientHandler({
          admit,
          getRowConfig: () => config,
          remoteStatusOnly: true,
          getServiceProbe: rt.uploadServiceProbe(clientCtx),
          getLogSnapshot: () => rt.ring.snapshot(),
          getGatewaySummary: serving.gatewaySummary,
          getProfileName: rt.profileName,
          getPluginVersion: () => rt.pluginVersion,
          lang: rt.resolveActiveLang,
          telemetry: telemetryClient,
        }),
      }), 'dsh-zen-remote: client routes (host)')
    })
    rt.cliClientHandler = createClientHandler({
      admit: rt.noopAdmit,
      getRowConfig: () => config,
      remoteStatusOnly: true,
      getServiceProbe: rt.uploadServiceProbe(ctx),
      getLogSnapshot: () => rt.ring.snapshot(),
      getGatewaySummary: serving.gatewaySummary,
      getProfileName: rt.profileName,
      getPluginVersion: () => rt.pluginVersion,
      lang: rt.resolveActiveLang,
      telemetry: telemetryClient,
    })
  }
}

export interface ClientInterceptorsAndRoutesOptions {
  createAdmitFn: (routeCtx: Context) => (req: IncomingMessage) => AdminAdmission
  getInterceptHandle: () => InterceptHandle | undefined
  setInterceptHandle: (handle: InterceptHandle | undefined) => void
  /**
   * Partial client options supplied by `src/index.ts` (including `pairingClient`)
   * merged with the stage's options.
   */
  extraClientOptions: Pick<ClientHandlerOptions, 'pairingClient'>
}

/**
 * Stage 4b (connects role): install the three client-side interceptors
 * (`typertGateway`, `fetch-route` with fallback timer, `plugin-route`) and
 * register client HTTP routes + CLI client handler.
 */
export function wireClientInterceptorsAndRoutes(
  rt: RuntimeStageContext,
  peerStage: PeerRelayHostedStageResult,
  options: ClientInterceptorsAndRoutesOptions,
): void {
  const { ctx, config, ring, logWarn, logInfo, logDebug, telemetryClient, resolveActiveLang } = rt
  const { relayPool, peerEngine, peerIdentityError, hostedSplice, hostedManager, selfHostedManager, hostedDirectBridge } = peerStage

  let interceptRefused: GatewayShapeCheck | undefined
  let reportedCurrentSession: CurrentSessionRead = { kind: 'unavailable' }
  const onCurrentSession = (read: CurrentSessionRead, reportedLang?: 'zh' | 'en'): void => {
    reportedCurrentSession = read
    if (reportedLang !== undefined) rt.setReportedBrowserLang(reportedLang)
    options.getInterceptHandle()?.currentSessionChanged()
  }

  const interceptDiagnostics = (): InterceptDiagnostics | undefined => {
    const handle = options.getInterceptHandle()
    if (handle !== undefined) return handle.diagnostics()
    if (interceptRefused !== undefined) {
      return { installed: false, shape: interceptRefused, recentFailures: [], incompatibleCalls: [], closedSessions: [] }
    }
    return undefined
  }

  ctx.inject(['typertGateway', 'connection'], (gatewayCtx) => {
    const proxy = (gatewayCtx as Context & { typertGateway?: unknown }).typertGateway
    const raw = proxy !== null && typeof proxy === 'object'
      ? (proxy as Record<PropertyKey, unknown>)[symbols.original]
      : undefined
    if (raw === null || typeof raw !== 'object') {
      interceptRefused = { ok: false, reasons: ['original: typertGateway[symbols.original] is not an object'] }
      logWarn('dsh-zen-remote client intercept not installed: %s', interceptRefused.reasons[0])
      telemetryClient.recordError({ subsystem: 'intercept_shape', errorCode: 'shape_mismatch' })
      return
    }
    const shape = checkGatewayShape(raw)
    if (!shape.ok) {
      interceptRefused = shape
      logWarn('dsh-zen-remote client intercept not installed: %s', shape.reasons.join('; '))
      telemetryClient.recordError({ subsystem: 'intercept_shape', errorCode: 'shape_mismatch' })
      return
    }
    const handle = installIntercept({
      raw,
      pool: relayPool,
      getCurrentSession: () => reportedCurrentSession,
      lang: resolveActiveLang,
      createSessionInventorySlot: peerStage.createSessionInventorySlot,
      log: (format, ...args) => { logInfo(`dsh-zen-remote ${format}`, ...args) },
    })
    options.setInterceptHandle(handle)
    gatewayCtx.effect(() => () => {
      handle.uninstall()
      if (options.getInterceptHandle() === handle) options.setInterceptHandle(undefined)
    }, 'dsh-zen-remote: typert intercept')
    void runSelfCheck(raw, {
      handle,
      log: logWarn,
      info: (format, ...args) => { logInfo(`dsh-zen-remote ${format}`, ...args) },
      getPeer: createOwnerPeerSource(() => gatewayCtx.reflect.get('connection')),
    })
  })

  let fetchRouteHandle: FetchRouteInterceptHandle | undefined
  let fetchRouteRefused: FetchRouteShapeCheck | undefined
  const fetchRouteDiagnostics = (): FetchRouteInterceptDiagnostics | undefined => {
    if (fetchRouteHandle !== undefined) return fetchRouteHandle.diagnostics()
    if (fetchRouteRefused !== undefined) {
      return {
        installed: false,
        shape: fetchRouteRefused,
        uploadWrapped: false,
        exportWrapped: false,
        uploadPending: false,
        exportPending: false,
        uploadAttachRefused: undefined,
        exportAttachRefused: undefined,
        uploadCalls: 0,
        uploadForwarded: 0,
        uploadRefused: 0,
        exportBlocked: 0,
        recentFailures: [],
      }
    }
    return undefined
  }
  rt.fetchRouteDiagnosticsRef = fetchRouteDiagnostics

  const buildFetchRouteOptions = (raw: object) => ({
    connection: raw,
    getRelayForServer: (serverId: string) => relayPool.getByServerId(serverId)?.client,
    resolveRemoteFileScope: (filePath: string) => options.getInterceptHandle()?.resolveRemoteFileScope(filePath),
    lang: resolveActiveLang,
    log: (format: string, ...args: unknown[]) => { logInfo(`dsh-zen-remote ${format}`, ...args) },
    onUploadTelemetry: (ev: { ok: boolean; errorCode?: 'network_error' | 'upload_failed'; httpStatus?: number }) => {
      if (ev.ok) {
        telemetryClient.incrementCounter('remoteUploads')
      } else {
        telemetryClient.recordError({
          subsystem: 'intercept_shape',
          errorCode: ev.errorCode ?? 'upload_failed',
          ...(ev.httpStatus !== undefined ? { httpStatus: ev.httpStatus } : {}),
        })
      }
    },
  })

  ctx.inject(['connection', 'fileUploads'], (connectionCtx) => {
    rt.fetchRouteInjectSeen = true
    if (fetchRouteHandle !== undefined || fetchRouteRefused !== undefined) return
    const proxy = (connectionCtx as Context & { connection?: unknown }).connection
    const raw = proxy !== null && typeof proxy === 'object'
      ? (proxy as unknown as Record<PropertyKey, unknown>)[symbols.original]
      : undefined
    if (raw === null || typeof raw !== 'object') {
      fetchRouteRefused = { ok: false, reasons: ['original: connection[symbols.original] is not an object'] }
      logWarn('dsh-zen-remote fetch-route intercept not installed: %s', fetchRouteRefused.reasons[0])
      telemetryClient.recordError({ subsystem: 'intercept_shape', errorCode: 'shape_mismatch' })
      return
    }
    const shape = checkFetchRouteShape(raw, true)
    if (!shape.ok) {
      fetchRouteRefused = shape
      logWarn('dsh-zen-remote fetch-route intercept not installed: %s', shape.reasons.join('; '))
      telemetryClient.recordError({ subsystem: 'intercept_shape', errorCode: 'shape_mismatch' })
      return
    }
    const handle = installFetchRouteIntercept(buildFetchRouteOptions(raw))
    fetchRouteHandle = handle
    rt.fetchRouteInstalledVia = 'inject'
    ring.push('info', 'fetch-route intercept attached (via=inject)')
    connectionCtx.effect(() => () => {
      handle.uninstall()
      if (fetchRouteHandle === handle) {
        fetchRouteHandle = undefined
        rt.fetchRouteInstalledVia = undefined
      }
    }, 'dsh-zen-remote: fetch-route intercept')
  })

  let fallbackTimer: ReturnType<typeof setInterval> | undefined
  let fallbackAttempts = 0
  const stopFallbackTimer = (): void => {
    if (fallbackTimer !== undefined) {
      clearInterval(fallbackTimer)
      fallbackTimer = undefined
    }
  }
  fallbackTimer = setInterval(() => {
    fallbackAttempts += 1
    if (fallbackAttempts >= 20) stopFallbackTimer()
    const reflect = (ctx as Context & { reflect?: { get(name: string): unknown } }).reflect
    const connection = reflect?.get('connection')
    const fileUploads = reflect?.get('fileUploads')
    if (!shouldFallbackInstall({
      injectSeen: rt.fetchRouteInjectSeen,
      handleSet: fetchRouteHandle !== undefined,
      refused: fetchRouteRefused !== undefined,
      servicesPresent: connection !== undefined && fileUploads !== undefined,
    })) {
      if (rt.fetchRouteInjectSeen || fetchRouteHandle !== undefined || fetchRouteRefused !== undefined) stopFallbackTimer()
      return
    }
    const shape = checkFetchRouteShape(connection, true)
    if (!shape.ok) {
      rt.fetchRouteFallbackTriedAt = new Date().toISOString()
      stopFallbackTimer()
      logWarn('dsh-zen-remote fetch-route fallback declined: %s', shape.reasons.join('; '))
      telemetryClient.recordError({ subsystem: 'intercept_shape', errorCode: 'shape_mismatch' })
      return
    }
    const raw = connection !== null && typeof connection === 'object'
      ? (connection as unknown as Record<PropertyKey, unknown>)[symbols.original]
      : undefined
    if (raw === null || typeof raw !== 'object') {
      rt.fetchRouteFallbackTriedAt = new Date().toISOString()
      stopFallbackTimer()
      logWarn('dsh-zen-remote fetch-route fallback declined: %s', 'original: connection[symbols.original] is not an object')
      telemetryClient.recordError({ subsystem: 'intercept_shape', errorCode: 'shape_mismatch' })
      return
    }
    const handle = installFetchRouteIntercept(buildFetchRouteOptions(raw))
    fetchRouteHandle = handle
    rt.fetchRouteInstalledVia = 'fallback'
    stopFallbackTimer()
    logInfo('dsh-zen-remote fetch-route intercept installed via the fallback timer (inject never fired)')
    ctx.effect(() => () => {
      handle.uninstall()
      if (fetchRouteHandle === handle) {
        fetchRouteHandle = undefined
        rt.fetchRouteInstalledVia = undefined
      }
    }, 'dsh-zen-remote: fetch-route intercept (fallback)')
  }, 3_000)
  if (typeof fallbackTimer.unref === 'function') fallbackTimer.unref()
  ctx.effect(() => () => { stopFallbackTimer() }, 'dsh-zen-remote: fetch-route fallback timer')

  let pluginRouteHandle: PluginRouteInterceptHandle | undefined
  let pluginRouteRefused: WebServerShapeCheck | undefined
  const pluginRouteDiagnostics = (): PluginRouteInterceptDiagnostics | undefined => {
    if (pluginRouteHandle !== undefined) return pluginRouteHandle.diagnostics()
    if (pluginRouteRefused !== undefined) {
      return {
        installed: false,
        shape: pluginRouteRefused,
        forwarded: 0,
        refused: 0,
        refusalsByReason: {},
        recentFailures: [],
        adapterForwarded: 0,
        adapterResponseRewrites: 0,
        adapterResponsePassthroughs: 0,
        tunnelsCurrent: 0,
        tunnelsOpened: 0,
        tunnelsClosed: 0,
      }
    }
    return undefined
  }

  ctx.inject(['webServer'], (wsCtx) => {
    const proxy = (wsCtx as Context & { webServer?: unknown }).webServer
    const raw = proxy !== null && typeof proxy === 'object'
      ? (proxy as unknown as Record<PropertyKey, unknown>)[symbols.original]
      : undefined
    if (raw === null || typeof raw !== 'object') {
      pluginRouteRefused = { ok: false, reasons: ['original: webServer[symbols.original] is not an object'] }
      logWarn('dsh-zen-remote plugin-route intercept not installed: %s', pluginRouteRefused.reasons[0])
      telemetryClient.recordError({ subsystem: 'plugin_bridge', errorCode: 'shape_mismatch' })
      return
    }
    const shape = checkWebServerShape(raw)
    if (!shape.ok) {
      pluginRouteRefused = shape
      logWarn('dsh-zen-remote plugin-route intercept not installed: %s', shape.reasons.join('; '))
      telemetryClient.recordError({ subsystem: 'plugin_bridge', errorCode: 'shape_mismatch' })
      return
    }
    const adapterRefusalTelemetry = collectRefusalTelemetry(rt.rawAdapters)
    const handle = installPluginRouteIntercept({
      webServer: raw,
      registry: rt.registry,
      loopbackSecret: rt.pluginLoopbackSecret,
      getRelayForServer: (serverId) => relayPool.getByServerId(serverId)?.client,
      getStatusForServer: (serverId) => {
        const entry = relayPool.getByServerId(serverId)
        return entry !== undefined ? peerStage.pluginBridgeStatusFor(entry.serverId, entry.client) : []
      },
      getKnownRealIdsForServer: peerStage.knownRealIdsForServer,
      adapters: rt.adapters,
      getCurrentSession: () => (reportedCurrentSession.kind === 'open' ? reportedCurrentSession.sessionId : undefined),
      getKnownRealIds: () => peerStage.knownRealIds,
      onMintedVirtualIds: (ids) => { options.getInterceptHandle()?.nudgeSummarySync(ids) },
      log: (format, ...args) => { logInfo(`dsh-zen-remote ${format}`, ...args) },
      debug: (format, ...args) => { logDebug(`dsh-zen-remote ${format}`, ...args) },
      onTelemetryRefusal: (reason) => {
        telemetryClient.recordError({
          subsystem: 'plugin_bridge',
          errorCode: mapBridgeRefusalToTelemetryCode(reason, adapterRefusalTelemetry),
        })
      },
    })
    pluginRouteHandle = handle
    wsCtx.effect(() => () => {
      handle.uninstall()
      if (pluginRouteHandle === handle) pluginRouteHandle = undefined
    }, 'dsh-zen-remote: plugin route intercept')
  })

  const clientOptionsFor = (admit: (req: IncomingMessage) => AdminAdmission, probeCtx: Context): ClientHandlerOptions => ({
    admit,
    getRowConfig: () => config,
    pool: relayPool,
    getMaxServers: peerStage.maxServersCap,
    getPeerEngine: () => peerEngine,
    getPeerIdentityError: () => peerIdentityError,
    getPeerNetwork: () => readPeerNetwork(peerStage.clientStateFile),
    getPeerNetworkOrigin: () => readPeerNetwork(peerStage.clientStateFile)?.gatewayHttpOrigin,
    pairingStateFile: peerStage.clientStateFile,
    ...options.extraClientOptions,
    getPluginBridgeStatusForServer: peerStage.pluginBridgeStatusFor,
    getIntercept: interceptDiagnostics,
    getFetchRouteIntercept: fetchRouteDiagnostics,
    getServiceProbe: rt.uploadServiceProbe(probeCtx),
    getPluginRouteIntercept: pluginRouteDiagnostics,
    onCurrentSession,
    getLogSnapshot: () => ring.snapshot(),
    ...(rt.servingGatewaySummary === undefined ? {} : { getGatewaySummary: rt.servingGatewaySummary }),
    ...(hostedManager === undefined && selfHostedManager === undefined && hostedDirectBridge === undefined && hostedSplice === undefined ? {} : {
      getHostedDiagnostics: () => {
        const active = peerStage.activeHostedManager()
        return {
          enabled: active?.assignment?.enabled === true,
          ready: active?.assignment?.ready === true,
          routeId: active?.assignment?.routeId ?? null,
          homeRelayId: active?.assignment?.homeRelayId ?? null,
          edgeGeneration: active?.assignment?.generation ?? null,
          ...(hostedSplice === undefined ? {} : { spliceStreams: hostedSplice.activeStreamCount }),
          ...(hostedDirectBridge === undefined ? {} : { directBridge: hostedDirectBridge.stats() }),
        }
      },
    }),
    getProfileName: rt.profileName,
    getPluginVersion: () => rt.pluginVersion,
    lang: resolveActiveLang,
    telemetry: telemetryClient,
  })

  rt.cliClientHandler = createClientHandler(clientOptionsFor(rt.noopAdmit, ctx))
  ctx.inject(['webServer', 'connection'], (clientCtx) => {
    const admit = options.createAdmitFn(clientCtx)
    clientCtx.effect(() => clientCtx.webServer.register({
      kind: 'prefix',
      path: CLIENT_ROUTE_PREFIX,
      handler: createClientHandler(clientOptionsFor(admit, clientCtx)),
    }), 'dsh-zen-remote: client routes')
  })
}

export interface RestartWatcherOptions {
  getExtra: () => Record<string, unknown>
}

/**
 * Stage 4c: wire the restart watcher, CLI IPC server, VAPID sync timer, and
 * unified disposal cleanup for all managed resources.
 */
export function wireRestartWatcherAndCliIpc(
  rt: RuntimeStageContext,
  options: RestartWatcherOptions,
): void {
  const { ctx, config, home, ring, logWarn, getConfig, effective, telemetryClient } = rt

  const reload = (): void => {
    ring.push('info', 'row reload: a restart-required setting changed, reloading the plugin row')
    const fiber = (ctx as { fiber?: { restart?: () => Promise<unknown> } }).fiber
    if (fiber?.restart === undefined) {
      logWarn('dsh-zen-remote: a restart-required setting changed, but no fiber is available to reload the plugin row')
      return
    }
    try {
      Promise.resolve(fiber.restart()).catch((error) => {
        logWarn('dsh-zen-remote: plugin row reload failed: %s', errorMessage(error))
      })
    } catch (error) {
      logWarn('dsh-zen-remote: plugin row reload failed: %s', errorMessage(error))
    }
  }

  ctx.effect(() => {
    const watcher = startRestartWatcher({
      getValues: () => getConfig().values,
      getExtra: options.getExtra,
      onChange: reload,
    })
    try {
      ctx.on('loader/volatile-update', (paths) => {
        if (Array.isArray(paths)) {
          const topKeys = paths
            .map((p) => (Array.isArray(p) && typeof p[0] === 'string' ? p[0] : undefined))
            .filter((k): k is string => k !== undefined)
          if (topKeys.length > 0) clearUnshadowedRowKeys(home, topKeys)
        }
        watcher.checkNow()
        telemetryClient.refreshConfig()
      })
    } catch (error) {
      logWarn('dsh-zen-remote: cannot listen on "loader/volatile-update": %s', errorMessage(error))
    }
    rt.watcherCheckNow = () => watcher.checkNow()
    telemetryClient.start()

    const syncVapid = servesRole(effective.values.role) ? rt.syncServingVapidSubject : undefined
    const vapidTimer = syncVapid === undefined
      ? undefined
      : setInterval(() => { void syncVapid() }, 5_000)
    if (vapidTimer !== undefined && typeof (vapidTimer as { unref?: () => void }).unref === 'function') {
      (vapidTimer as { unref: () => void }).unref()
    }
    if (syncVapid !== undefined) void syncVapid()

    const delegate: CliIpcDelegate = {
      role: () => resolveConfig(config, readFileConfig(), process.env).values.role,
      serverName: () => resolveConfig(config, readFileConfig(), process.env).values.serverName,
      profileName: rt.profileName,
      pluginVersion: () => rt.pluginVersion,
      writeConfig: (input) => writeCliConfig({
        dshHome: home,
        row: config,
        env: process.env,
        set: input.set,
        unset: input.unset,
        onAfterWrite: () => {
          watcher.checkNow()
          telemetryClient.refreshConfig()
        },
      }),
      wizardHandler: rt.cliWizardHandler,
      adminHandler: rt.cliAdminHandler,
      clientHandler: rt.cliClientHandler,
    }
    const cliIpc = acquireCliIpcServer(home, delegate)
    return () => {
      telemetryClient.stop()
      rt.watcherCheckNow = undefined
      if (vapidTimer !== undefined) clearInterval(vapidTimer)
      if (rt.syncServingVapidSubject === syncVapid) {
        rt.syncServingVapidSubject = undefined
        rt.disposeVapidSync?.()
        rt.disposeVapidSync = undefined
      }
      cliIpc.release()
      watcher.stop()
      for (const child of rt.cliManagedChildren) child.stop()
    }
  }, 'dsh-zen-remote: restart watcher')
}

/**
 * Stage 4d: register file-download (ticket + streaming download) and
 * share-export routes shared across all roles.
 */
export function wireFileDownloadAndShareExportRoutes(
  rt: RuntimeStageContext,
  createAdmitFn: (routeCtx: Context) => (req: IncomingMessage) => AdminAdmission,
): void {
  const { ctx, telemetryClient } = rt
  ctx.inject(['webServer', 'sessions', 'connection'], (webCtx) => {
    const admit = createAdmitFn(webCtx)
    const fileDownloads = createFileDownloadBackend(webCtx, (req) => admit(req))
    webCtx.effect(() => () => fileDownloads.dispose(), 'dsh-zen-remote: file downloads cleanup')
    webCtx.effect(() => webCtx.webServer.register({
      kind: 'exact',
      path: FILE_TICKET_ROUTE,
      handler: (req, res) => fileDownloads.handleTicket(req, res),
    }), 'dsh-zen-remote: file ticket route')
    webCtx.effect(() => webCtx.webServer.register({
      kind: 'exact',
      path: FILE_DOWNLOAD_ROUTE,
      handler: (req, res) => fileDownloads.handleDownload(req, res),
    }), 'dsh-zen-remote: file download route')
  })

  ctx.inject(['webServer', 'sessionQuery', 'connection'], (webCtx) => {
    const admit = createAdmitFn(webCtx)
    webCtx.effect(() => webCtx.webServer.register({
      kind: 'exact',
      path: SHARE_EXPORT_ROUTE,
      handler: (req, res) => handleShareExport(webCtx, req, res, admit, (ev) => {
        if (ev.ok) telemetryClient.incrementCounter('shareImageExports')
        else telemetryClient.recordError({ subsystem: 'share_export', errorCode: 'share_export_failed' })
      }),
    }), 'dsh-mobile-nav: share export route')
  })
}

export type { PairingOAuthClient }
