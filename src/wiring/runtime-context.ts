/**
 * Stage 1 wiring: runtime environment, log ring, volatile config access,
 * telemetry client, plugin bridge registry & adapter loading, and shared
 * cross-stage state for one `apply(ctx, config)` generation.
 */

import { randomBytes } from 'node:crypto'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import type { IncomingMessage } from 'node:http'
import type { Context } from '@deepseek-ai/cordis'
import { readFileConfig, resolveConfig } from '../config.js'
import type { AdminAdmission } from '../admin-routes.js'
import { checkFetchRouteShape } from '../fetch-route-intercept.js'
import type { FetchRouteShapeCheck } from '../fetch-route-intercept.js'
import { createLogRing, createPluginLog } from '../log-ring.js'
import { OFFICIAL_PAIRING_ORIGIN } from '../official-pairing-origin.js'
import { isOfficialGatewayOrigin } from '../hosted-pwa/manager.js'
import type { HostedPwaGuidance } from '../hosted-pwa/guidance.js'
import type { HostedDirectSignalRequest, HostedDirectSignalResponse } from '../hosted-pwa/direct-bridge.js'
import type { PeerEngine } from '../peer/engine.js'
import { normalizeAdapter } from '../plugin-adapter-core.js'
import type { AdapterRefusalDeclaration, NormalizedAdapter } from '../plugin-adapter-core.js'
import { createBridgeRegistry } from '../plugin-bridge.js'
import type { BridgeDeclaration, BridgeRegistry, ZenRemoteService } from '../plugin-bridge.js'
import type { RelayHandler } from '../relay-server.js'
import { resolveDshVersion } from '../relay-server.js'
import type { RelayPool } from '../relay-pool.js'
import { readPeerNetwork } from '../state-store.js'
import { applyUnshadowedRowKeys, writeCliConfig } from '../cli/config-writer.js'
import type { CliRouteHandler } from '../cli/ipc-server.js'
import { createTelemetryClient, type TelemetryClient, type TelemetryGatewayDevice } from '../telemetry/client.js'
import {
  bucketCount,
  normalizeArch,
  normalizeDshMinor,
  normalizePlatform,
  normalizePluginVersion,
  type TelemetryErrorCode,
} from '../telemetry/schema.js'

export interface GatewayControlHandle {
  ensureStarted(opts?: { hosted?: boolean }): void
  stop(): void
  isRunning(): boolean
}

export interface RawAdapterInput extends AdapterRefusalDeclaration {
  readonly plugin: string
  readonly versions: readonly string[]
  readonly routes: readonly { readonly requiresSurface?: unknown }[]
  readonly defaultConsent?: boolean
  readonly surfaceExtractor?: unknown
}

export interface RuntimeContextOptions {
  /** Plugin package version string. */
  pluginVersion: string
  /** Recommended gateway version string. */
  recommendedGatewayVersion: string
  /** Adapter declarations passed from `src/index.ts`. */
  rawAdapters: readonly RawAdapterInput[]
  /** Surface digest resolver passed from `src/index.ts`. */
  resolveAdapterSurfaceDigest: (
    adapter: {
      plugin: string
      versions: readonly string[]
      routes: readonly { requiresSurface?: unknown }[]
      surfaceExtractor?: unknown
    },
    installedVersion: string,
    found: { dir?: unknown } | undefined,
    warn: (text: string) => void,
  ) => string | undefined
  /** Module-slot setter for `bridgeRegistry`. */
  setBridgeRegistry: (registry: BridgeRegistry | undefined) => void
  /** Module-slot getter for `bridgeRegistry` (for identity-guarded disposal). */
  getBridgeRegistry: () => BridgeRegistry | undefined
  /** Module-slot getter for `livePeerEngine` (for telemetry snapshot). */
  getLivePeerEngine: () => PeerEngine | undefined
  /** Module-slot getter for `clientRelayPool` (for telemetry snapshot). */
  getClientRelayPool: () => RelayPool | undefined
}

/**
 * Per-`apply` runtime context produced by Stage 1 and threaded through
 * Stages 2, 3, and 4. Holds no global singletons — every field is scoped to
 * one plugin row generation.
 */
export interface RuntimeStageContext {
  readonly ctx: Context
  readonly config: Record<string, unknown>
  readonly home: string
  readonly sharedPairingStateFile: string
  readonly pluginVersion: string
  readonly recommendedGatewayVersion: string
  readonly pluginLoopbackSecret: string
  readonly rawAdapters: readonly RawAdapterInput[]
  readonly adapters: NormalizedAdapter[]
  readonly registry: BridgeRegistry
  readonly ring: ReturnType<typeof createLogRing>
  readonly logWarn: (format: string, ...args: unknown[]) => void
  readonly logInfo: (format: string, ...args: unknown[]) => void
  readonly logDebug: (format: string, ...args: unknown[]) => void
  readonly getConfig: () => ReturnType<typeof resolveConfig>
  readonly effective: ReturnType<typeof resolveConfig>
  readonly profileName: () => string | undefined
  readonly noopAdmit: (req: IncomingMessage) => AdminAdmission
  readonly reflectNow: () => { get(name: string): unknown } | undefined
  readonly resolveActiveLang: () => 'zh' | 'en'
  readonly setReportedBrowserLang: (lang: 'zh' | 'en') => void
  readonly effectivePluginConsent: (_device?: string) => Record<string, boolean>
  readonly hasExplicitLocalIngress: (values: { ingressMode: string; host: string; ingressPublicUrl: string }) => boolean
  readonly mapWizardTunnelError: (reason: unknown) => TelemetryErrorCode
  readonly mapWizardCaddyError: (error: unknown) => TelemetryErrorCode
  readonly toTelemetryGatewayDevices: (rawDevices: unknown) => TelemetryGatewayDevice[]
  readonly telemetryClient: TelemetryClient
  readonly cliManagedChildren: Array<{ stop(): void }>
  readonly uploadServiceProbe: (probeCtx: Context) => () => Record<string, unknown>

  // Cross-stage mutable slots populated by Stages 2–4:
  fetchRouteInjectSeen: boolean
  fetchRouteInstalledVia: 'inject' | 'fallback' | undefined
  fetchRouteFallbackTriedAt: string | undefined
  fetchRouteDiagnosticsRef: (() => unknown) | undefined
  cliWizardHandler: CliRouteHandler | undefined
  cliAdminHandler: CliRouteHandler | undefined
  cliClientHandler: CliRouteHandler | undefined
  servingRelaySecret: string | undefined
  servingRelayHandler: RelayHandler | undefined
  servingGatewaySummary: (() => Promise<Record<string, unknown>>) | undefined
  servingHostedSecret: string | undefined
  servingHostedPort: (() => number | null) | undefined
  servingHostedGatewayPort: (() => number | null) | undefined
  servingHostedGrantRedeemer: ((grant: string, routeId?: string) => Promise<Record<string, unknown>>) | undefined
  servingHostedDirectSignal: ((body: HostedDirectSignalRequest) => Promise<HostedDirectSignalResponse>) | undefined
  servingHostedDirectRevoke: ((deviceId?: string) => void) | undefined
  servingHostedVapidSubject: (() => string | undefined) | undefined
  syncServingVapidSubject: (() => Promise<void>) | undefined
  disposeVapidSync: (() => void) | undefined
  servingWebServerPort: number | undefined
  servingShareCount: (() => number) | undefined
  servingGatewayDevices: (() => Promise<readonly TelemetryGatewayDevice[] | undefined>) | undefined
  currentHostedGuidance: HostedPwaGuidance | null
  servingPeerEngine: PeerEngine | undefined
  gatewayControl: GatewayControlHandle | undefined
  watcherCheckNow: (() => void) | undefined
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

export function mapWizardTunnelError(reason: unknown): TelemetryErrorCode {
  const msg = typeof reason === 'string' ? reason.toLowerCase() : ''
  if (msg.includes('dns') || msg === 'bad-domain') return 'dns_failed'
  if (msg === 'auth' || msg === 'no-token' || msg === 'zone-not-found') return 'auth_failed'
  if (msg.includes('install')) return 'cf_install_failed'
  if (msg.includes('crash')) return 'cf_crash_loop'
  if (msg === 'network' || msg.includes('timeout')) return 'network_error'
  return 'cf_start_failed'
}

export function mapWizardCaddyError(error: unknown): TelemetryErrorCode {
  const msg = typeof error === 'string' ? error.toLowerCase() : ''
  if (msg.includes('install')) return 'caddy_install_failed'
  if (msg.includes('crash')) return 'caddy_crash_loop'
  return 'caddy_start_failed'
}

export function toTelemetryGatewayDevices(rawDevices: unknown): TelemetryGatewayDevice[] {
  if (!Array.isArray(rawDevices)) return []
  const out: TelemetryGatewayDevice[] = []
  for (const item of rawDevices) {
    if (item === null || typeof item !== 'object') continue
    const rec = item as Record<string, unknown>
    if (typeof rec.id !== 'string' || rec.id === '') continue
    out.push({
      id: rec.id,
      role: rec.role === 'desktop-client' ? 'desktop-client' : 'web',
      kind: rec.kind === 'phone' ? 'phone' : rec.kind === 'desktop' ? 'desktop' : 'auto',
      ...(typeof rec.lastSeen === 'number' && Number.isFinite(rec.lastSeen) ? { lastSeen: rec.lastSeen } : {}),
    })
  }
  return out
}

export function hasExplicitLocalIngress(values: {
  ingressMode: string
  host: string
  ingressPublicUrl: string
}): boolean {
  return values.ingressMode !== 'off' || values.host !== '127.0.0.1' || values.ingressPublicUrl !== ''
}

/**
 * Stage 1: initialize per-`apply` runtime environment, log ring, volatile
 * config resolution, telemetry client, bridge registry, and adapters.
 */
export function initRuntimeContext(
  ctx: Context,
  config: Record<string, unknown>,
  options: RuntimeContextOptions,
): RuntimeStageContext {
  const home = process.env.DSH_HOME ?? join(homedir(), '.dsh')
  applyUnshadowedRowKeys(home, config)

  let levelMemo: { at: number; level: 'debug' | 'info' | 'warn' } | undefined
  const getLevel = (): 'debug' | 'info' | 'warn' => {
    const now = Date.now()
    if (levelMemo !== undefined && now - levelMemo.at < 1000) return levelMemo.level
    let level: 'debug' | 'info' | 'warn' = 'info'
    try {
      level = resolveConfig(config, readFileConfig(), process.env).values.logLevel
    } catch { /* keep 'info' */ }
    levelMemo = { at: now, level }
    return level
  }
  const ring = createLogRing(undefined, getLevel)
  const pluginLog = createPluginLog(ring, ctx.logger as Parameters<typeof createPluginLog>[1], getLevel)
  const logWarn = pluginLog.warn
  const logInfo = pluginLog.info
  const logDebug = pluginLog.debug

  const getConfig = (): ReturnType<typeof resolveConfig> => resolveConfig(config, readFileConfig(), process.env)
  const effective = getConfig()
  ring.push('info', 'row apply: role=%s plugin=%s dsh=%s', effective.values.role, options.pluginVersion, resolveDshVersion())

  const registry = createBridgeRegistry({
    warn: (text) => { logWarn('dsh-zen-remote plugin bridge: %s', text) },
  })
  options.setBridgeRegistry(registry)
  try {
    const service: ZenRemoteService = {
      bridge: (declaration: BridgeDeclaration) => registry.register(declaration),
    }
    ctx.provide('zenRemote', service)
  } catch (error) {
    logWarn('dsh-zen-remote: cannot provide the "zenRemote" service: %s', errorMessage(error))
  }
  ctx.effect(() => () => {
    if (options.getBridgeRegistry() === registry) options.setBridgeRegistry(undefined)
  }, 'dsh-zen-remote: plugin bridge registry disposal')

  const adapters: NormalizedAdapter[] = []
  {
    const adapterWarn = (text: string): void => { logWarn('dsh-zen-remote adapter: %s', text) }
    for (const adapter of options.rawAdapters) {
      try {
        const holder = ctx as unknown as { get?: (name: string) => unknown; baseUrl?: string }
        const packages = holder.get?.('pluginPackages') as { packageOf?: (specifier: string, parentURL: string) => unknown } | undefined
        const found = packages?.packageOf?.(adapter.plugin, holder.baseUrl ?? '') as { version?: unknown; dir?: unknown } | undefined
        const installedVersion = found !== null && typeof found === 'object' && typeof (found as { version?: unknown }).version === 'string'
          ? (found as { version: string }).version
          : undefined
        if (installedVersion === undefined || installedVersion === '') {
          adapterWarn(`${adapter.plugin}: target package (or its version) not found; not registered`)
          continue
        }
        const unlisted = !adapter.versions.includes(installedVersion)
        const surfaceDigest = options.resolveAdapterSurfaceDigest(adapter, installedVersion, found, adapterWarn)
        const normalized = normalizeAdapter(adapter, installedVersion, surfaceDigest === undefined ? undefined : { surfaceDigest })
        if (registry.get(normalized.plugin) !== undefined) {
          adapterWarn(`${normalized.plugin}: the plugin registers its own bridge declaration; the adapter yields`)
          continue
        }
        registry.registerNormalized(normalized.declaration)
        adapters.push(normalized)
        if (unlisted && surfaceDigest !== undefined) {
          logInfo('dsh-zen-remote adapter: %s bridged by surface digest %s (version %s unlisted)', normalized.plugin, surfaceDigest, installedVersion)
        } else {
          logInfo('dsh-zen-remote adapter: %s adapted at version %s', normalized.plugin, installedVersion)
        }
      } catch (error) {
        adapterWarn(`${adapter.plugin} refused: ${errorMessage(error)}`)
      }
    }
  }

  const profileName = (): string | undefined => {
    try {
      const holder = ctx as unknown as { get?: (name: string) => unknown }
      const profile = holder.get?.('profileContext') as { name?: unknown } | undefined
      return typeof profile?.name === 'string' && profile.name !== '' ? profile.name : undefined
    } catch {
      return undefined
    }
  }

  const noopAdmit: (req: IncomingMessage) => AdminAdmission = () => ({ peer: {} })
  const reflectNow = (): { get(name: string): unknown } | undefined =>
    (ctx as Context & { reflect?: { get(name: string): unknown } }).reflect

  let reportedBrowserLang: 'zh' | 'en' | undefined
  const resolveActiveLang = (): 'zh' | 'en' => {
    const cfg = resolveConfig(config, readFileConfig(), process.env).values.lang
    if (cfg === 'en') return 'en'
    if (cfg === 'zh') return 'zh'
    if (reportedBrowserLang !== undefined) return reportedBrowserLang
    return 'zh'
  }

  const sharedPairingStateFile = resolve(home, 'zen-remote-state.json')
  const telemetryStateFile = join(home, 'zen-remote-state.json')
  const pluginLoopbackSecret = randomBytes(32).toString('hex')
  const defaultConsentPlugins = new Set(
    options.rawAdapters.filter((adapter) => adapter.defaultConsent === true).map((adapter) => adapter.plugin),
  )
  const effectivePluginConsent = (_device?: string): Record<string, boolean> => {
    const resolved = resolveConfig(config, readFileConfig(), process.env)
    const rawConsent = resolved.values.pluginBridgeConsent
    const merged: Record<string, boolean> = { ...rawConsent }
    for (const plugin of defaultConsentPlugins) {
      if (!Object.hasOwn(merged, plugin)) merged[plugin] = true
    }
    return merged
  }

  const rt: RuntimeStageContext = {
    ctx,
    config,
    home,
    sharedPairingStateFile,
    pluginVersion: options.pluginVersion,
    recommendedGatewayVersion: options.recommendedGatewayVersion,
    pluginLoopbackSecret,
    rawAdapters: options.rawAdapters,
    adapters,
    registry,
    ring,
    logWarn,
    logInfo,
    logDebug,
    getConfig,
    effective,
    profileName,
    noopAdmit,
    reflectNow,
    resolveActiveLang,
    setReportedBrowserLang: (lang) => { reportedBrowserLang = lang },
    effectivePluginConsent,
    hasExplicitLocalIngress,
    mapWizardTunnelError,
    mapWizardCaddyError,
    toTelemetryGatewayDevices,
    telemetryClient: undefined as unknown as TelemetryClient,
    cliManagedChildren: [],
    uploadServiceProbe: (probeCtx: Context): (() => Record<string, unknown>) => {
      let cached: {
        connectionService: string
        fileUploadsService: string
        connectionShape?: FetchRouteShapeCheck
      } | undefined
      return () => {
        if (cached === undefined) {
          const reflect = (probeCtx as Context & { reflect?: { get(name: string): unknown } }).reflect
          const connection = reflect?.get('connection')
          const fileUploads = reflect?.get('fileUploads')
          cached = {
            connectionService: connection === undefined ? 'absent' : 'present',
            fileUploadsService: fileUploads === undefined ? 'absent' : 'present',
            ...(connection === undefined ? {} : { connectionShape: checkFetchRouteShape(connection) }),
          }
        }
        const fetchRoute = rt.fetchRouteDiagnosticsRef?.()
        return {
          uploadInjectSeen: rt.fetchRouteInjectSeen,
          installedVia: rt.fetchRouteInstalledVia,
          ...(rt.fetchRouteFallbackTriedAt === undefined ? {} : { fallbackTriedAt: rt.fetchRouteFallbackTriedAt }),
          ...cached,
          ...(fetchRoute === undefined ? {} : { fetchRoute }),
        }
      }
    },

    fetchRouteInjectSeen: false,
    fetchRouteInstalledVia: undefined,
    fetchRouteFallbackTriedAt: undefined,
    fetchRouteDiagnosticsRef: undefined,
    cliWizardHandler: undefined,
    cliAdminHandler: undefined,
    cliClientHandler: undefined,
    servingRelaySecret: undefined,
    servingRelayHandler: undefined,
    servingGatewaySummary: undefined,
    servingHostedSecret: undefined,
    servingHostedPort: undefined,
    servingHostedGatewayPort: undefined,
    servingHostedGrantRedeemer: undefined,
    servingHostedDirectSignal: undefined,
    servingHostedDirectRevoke: undefined,
    servingHostedVapidSubject: undefined,
    syncServingVapidSubject: undefined,
    disposeVapidSync: undefined,
    servingWebServerPort: undefined,
    servingShareCount: undefined,
    servingGatewayDevices: undefined,
    currentHostedGuidance: null,
    servingPeerEngine: undefined,
    gatewayControl: undefined,
    watcherCheckNow: undefined,
  }

  const telemetryClient = createTelemetryClient({
    stateFile: telemetryStateFile,
    env: process.env,
    officialOrigin: OFFICIAL_PAIRING_ORIGIN,
    getEnabled: () => resolveConfig(config, readFileConfig(), process.env).values.telemetryEnabled,
    setEnabled: (enabled) => {
      const res = writeCliConfig({
        dshHome: home,
        row: config,
        env: process.env,
        set: { telemetryEnabled: enabled },
        onAfterWrite: () => {
          rt.watcherCheckNow?.()
          telemetryClient.refreshConfig()
        },
      })
      return res.ok
    },
    getSnapshot: () => {
      const values = resolveConfig(config, readFileConfig(), process.env).values
      const peerNet = values.role === 'peer' ? readPeerNetwork(telemetryStateFile) : undefined
      const gatewayKind = values.role === 'peer'
        ? (peerNet === undefined
            ? 'none'
            : isOfficialGatewayOrigin(peerNet.gatewayHttpOrigin, OFFICIAL_PAIRING_ORIGIN)
              ? 'official'
              : 'self_hosted')
        : values.role === 'host'
          ? (values.ingressMode === 'off' ? 'none' : 'self_hosted')
          : 'none'
      const peerCount = options.getLivePeerEngine()?.status().peers.length ?? 0
      const serverCount = options.getClientRelayPool()?.entries().length ?? 0
      const shareCount = rt.servingShareCount?.() ?? 0
      return {
        pluginVersion: normalizePluginVersion(options.pluginVersion),
        dshMinor: normalizeDshMinor(resolveDshVersion()),
        platform: normalizePlatform(),
        arch: normalizeArch(),
        role: values.role,
        gatewayKind,
        ingressMode: values.ingressMode,
        flags: {
          pushEnabled: values.pushEnabled,
          pushTurnEnd: values.pushTurnEnd,
          pushSummary: values.pushSummary,
          pushTool: values.pushTool,
          autoShareNewSessions: values.autoShareNewSessions,
          allowRemoteEnvironments: values.allowRemoteEnvironments,
          hostedAutoApproveSameAccount: values.hostedAutoApproveSameAccount,
          hasPluginBridgeConsent: Object.values(effectivePluginConsent()).some(Boolean),
          hasMobilePaired: false,
          hasDesktopClientPaired: false,
        },
        buckets: {
          pairedServers: bucketCount(serverCount, 'servers'),
          sharedSessions: bucketCount(shareCount, 'sessions'),
          peerDevices: bucketCount(peerCount, 'devices'),
        },
      }
    },
    refreshGatewayDevices: () => rt.servingGatewayDevices?.() ?? Promise.resolve(undefined),
  })

  ;(rt as { telemetryClient: TelemetryClient }).telemetryClient = telemetryClient
  return rt
}
