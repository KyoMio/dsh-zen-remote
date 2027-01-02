/**
 * Shared public and internal types for the plugin route interception pipeline.
 */

import type { IncomingMessage, ServerResponse } from 'node:http'
import type { Socket } from 'node:net'
import type { RelayClient } from '../relay-client.js'
import type { BridgeLocator, BridgeRegistry, BridgeStatus } from '../plugin-bridge.js'
import type { AdapterIdHit, NormalizedAdapter, NormalizedAdapterRoute } from '../plugin-adapter-core.js'

export type WebServerShapeCheck = { ok: true } | { ok: false; reasons: string[] }

export interface PluginRouteFailureRecord {
  time: string
  plugin: string
  reason: string
}

export interface PluginRouteInterceptDiagnostics {
  installed: boolean
  shape: WebServerShapeCheck
  forwarded: number
  refused: number
  refusalsByReason: Record<string, number>
  recentFailures: PluginRouteFailureRecord[]
  adapterForwarded: number
  adapterResponseRewrites: number
  adapterResponsePassthroughs: number
  tunnelsCurrent: number
  tunnelsOpened: number
  tunnelsClosed: number
}

export interface InstallPluginRouteInterceptOptions {
  /** The host's raw webServer (`ctx.webServer[symbols.original]`). */
  webServer: unknown
  registry: BridgeRegistry
  /** Single-server face (row-wide relay client). */
  relay?: RelayClient
  /** Single-server face: the connected relay's current serverId, or `undefined` while not handshook. */
  getServerId?: () => string | undefined
  /** Single-server face: current `compareBridges` rows, read per request. */
  getStatus?: () => BridgeStatus[]
  /** Multi-server pool face: resolve the relay client serving one serverId. */
  getRelayForServer?: (serverId: string) => RelayClient | undefined
  /** Multi-server pool face: current `compareBridges` rows for one serverId. */
  getStatusForServer?: (serverId: string) => BridgeStatus[]
  /** Multi-server pool face: known real session ids for one serverId. */
  getKnownRealIdsForServer?: (serverId: string) => ReadonlySet<string> | undefined
  /** Optional list of normalized adapters for non-cooperative plugins. */
  adapters?: readonly NormalizedAdapter[]
  /** Optional live adapter getter so runtime reconciliation updates active
   * adapters without reinstalling the route interceptor. */
  getAdapters?: () => readonly NormalizedAdapter[]
  /** Optional browser-reported current session id (used by `deny: true` routes). */
  getCurrentSession?: () => string | undefined
  /** Optional known real session ids (single-server face). */
  getKnownRealIds?: () => ReadonlySet<string>
  /** Optional callback notified whenever response rewriting mints new virtual session ids. */
  onMintedVirtualIds?: (virtualIds: readonly string[]) => void
  /** Per-apply secret allowing loopback proxy calls to bypass interception. */
  loopbackSecret?: string
  log?: (format: string, ...args: unknown[]) => void
  debug?: (format: string, ...args: unknown[]) => void
  /** Window in ms for throttling repeated identical refusal log lines. */
  refusalLogWindowMs?: number
  /** Window in ms for throttling repeated WS upgrade refusal telemetry. */
  refusalTelemetryWindowMs?: number
  now?: () => number
  onTelemetryRefusal?: (reason: string) => void
}

export interface PluginRouteInterceptHandle {
  uninstall(): void
  diagnostics(): PluginRouteInterceptDiagnostics
}

export interface DeclaredHit {
  plugin: string
  version: string
  digest: string
  path: string
  locator: BridgeLocator
  prefix: boolean
  methods: readonly string[]
  maxBody: number
  deny: boolean
  rewriteIds: boolean
  rewriteFields: readonly string[] | undefined
  headerTimeoutMs: number | undefined
  requestHeaders: readonly string[]
  responseHeaders: readonly string[]
  view: NormalizedAdapterRoute
}

export interface DeclaredUpgrade {
  plugin: string
  version: string
  digest: string
  adapterCompat?: boolean
  routeTableDigest?: string
  surfaceDigest?: string
  backendDigest?: string
  path: string
  sessionParam: string
  deny: boolean
  locator: BridgeLocator
  rewriteIds: boolean
  rewriteFields: readonly string[] | undefined
  headerTimeoutMs: number | undefined
  requestHeaders: readonly string[]
  view: NormalizedAdapterRoute
  adapter: NormalizedAdapter | undefined
  adapterDeny?: NormalizedAdapterRoute['deny']
}

export type OriginalHttpHandler = (
  req: IncomingMessage,
  res: ServerResponse,
  peer?: unknown,
) => Promise<void> | void

export type OriginalResource = (request: Request, peer?: unknown) => Promise<Response> | Response

export interface ProxyContext {
  readonly adapters: readonly NormalizedAdapter[]
  readonly registry: BridgeRegistry
  readonly getCurrentSession: (() => string | undefined) | undefined
  readonly onMintedVirtualIds: ((virtualIds: readonly string[]) => void) | undefined
  readonly log: ((format: string, ...args: unknown[]) => void) | undefined
  readonly debug: ((format: string, ...args: unknown[]) => void) | undefined
  isInstalled(): boolean
  setInstalled(value: boolean): void
  incForwarded(): void
  incAdapterForwarded(): void
  incAdapterResponseRewrites(): void
  incAdapterResponsePassthroughs(): void
  noteTunnelOpened(): void
  noteTunnelClosed(): void
  relayOfServer(serverId: string): RelayClient | undefined
  statusesOfServer(serverId: string): BridgeStatus[]
  knownRealIdsOfServer(serverId: string): ReadonlySet<string> | undefined
  serverOfHits(hits: readonly AdapterIdHit[]): { serverId: string; relay: RelayClient } | 'bad-query' | 'server-changed'
  isLoopbackSecretValid(rawHeader: string | string[] | undefined): boolean
  isLoopbackBypass(req: { headers: Record<string, string | string[] | undefined> }): boolean
  recordRefusal(plugin: string, reason: string, emitTelemetry?: boolean): void
  logRefusal(kind: 'route' | 'upgrade', plugin: string, reason: string): void
  emitTelemetryWsRefusal(plugin: string, reason: string): void
  answerUnbridged(res: ServerResponse, plugin: string, reason: string): void
  answerUnbridgedSocket(socket: Socket, plugin: string, reason: string): void
  refuseUpgradedSocket(socket: Socket, plugin: string, reason: string): void
  answerBodyTooLarge(res: ServerResponse, plugin: string): void
  handleHttpProxyError(params: {
    res: ServerResponse
    plugin: string
    error: unknown
    bodyGateFailed: boolean
    aborted: boolean
  }): void
  callOriginalHttp(
    handler: OriginalHttpHandler,
    req: IncomingMessage,
    res: ServerResponse,
    peer: unknown,
  ): Promise<void>
  passthroughOr404(
    originalHandler: OriginalHttpHandler | undefined,
    req: IncomingMessage,
    res: ServerResponse,
    peer: unknown,
  ): Promise<void>
  diagnostics(): PluginRouteInterceptDiagnostics
}
