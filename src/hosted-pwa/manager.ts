import { X509Certificate } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { isOfficialGatewayHost, signHostedPeerAuth } from '../peer/crypto.js'
export { isOfficialGatewayHost }
import {
  normalizeIceServerList,
  normalizeStunServerList,
  parseNonNegativeSafeInt,
  sanitizeHostedPublicUrl,
  type HostedIceServer,
  type HostedPwaGuidance,
  type HostedPwaTunnelMode,
} from './guidance.js'
import { buildEcdsaCsrPem, ensureHostedKeyMaterial, loadCertMatchingFqdn, writeFileAtomic0600 } from './csr.js'

export interface HostedAssignment {
  enabled: boolean
  mode?: HostedPwaTunnelMode
  status?: string
  reason?: string | null
  tlsMode?: string | null
  baseDomain?: string | null
  suggestedBaseDomain?: string | null
  tutorialUrl?: string | null
  gatewayConsoleUrl?: string | null
  hostedRoutesUsed?: number | null
  hostedRoutesLimit?: number | null
  publicUrl?: string | null
  routeId?: string
  generation?: number
  fqdn?: string
  homeRelayId?: string | null
  leaseUntil?: number
  ready?: boolean
  authorizeUrl?: string
  statusUrl?: string
  vapidSubject?: string
  stunServers?: string[]
  iceServers?: HostedIceServer[]
}

export interface HostedCertOrder {
  orderId: string
  routeId: string
  fqdn: string
  status: 'queued' | 'dns_pending' | 'validating' | 'ready' | 'failed'
  certId: string | null
  certPem: string | null
  certChainPem?: string | null
  ariId?: string | null
  ariCertId?: string | null
  expiresAt: number | null
  error: string | null
}

export function isOfficialGatewayOrigin(
  gatewayOrigin: string | null | undefined,
  expectedOrigin: string | null | undefined,
): boolean {
  if (!gatewayOrigin || !expectedOrigin) return false
  try {
    return new URL(gatewayOrigin).origin === new URL(expectedOrigin).origin
  } catch {
    return false
  }
}

export interface HostedPwaManagerOptions {
  dshHome: string
  identity: { nodeId: string; publicKeyHex: string; privateKeyHex: string }
  getContext: () => {
    gatewayOrigin: string | null
    networkId: string | null
    relayId: string | null
    generation: number | undefined
  }
  getLocalGatewayPort: () => number | null
  getHostedSecret: () => string
  allowedGatewayOrigin?: string
  disallowedGatewayOrigin?: string
  allowedModes?: readonly HostedPwaTunnelMode[]
  isActive?: () => boolean
  fetchImpl?: typeof fetch
  now?: () => number
  syncIntervalMs?: number
  pollIntervalMs?: number
  clearRetryDelayMs?: number
  onAssignment?: (assignment: HostedAssignment) => void
  onGuidance?: (guidance: HostedPwaGuidance | null) => void
  locale?: () => 'zh' | 'en'
  onLog?: (line: string) => void
  onTelemetryError?: (ev: {
    subsystem: 'hosted_pwa'
    errorCode:
      | 'hosted_cert_failed'
      | 'hosted_local_reload_failed'
      | 'network_error'
      | 'gateway_unavailable'
    httpStatus?: number
  }) => void
}

const DEFAULT_SYNC_INTERVAL_MS = 10 * 60_000
const CERT_RENEW_BUFFER_MS = 14 * 24 * 3600_000
const MAX_PENDING_CLEAR_RETRIES = 5
const DEFAULT_CLEAR_RETRY_BASE_MS = 500

type PeerRequestResult<T> =
  | { ok: true; data: T }
  | { ok: false; kind: 'network'; error: unknown }
  | { ok: false; kind: 'server_5xx'; status: number }
  | { ok: false; kind: 'http_4xx'; status: number; errorCode?: string }

export class HostedPwaManager {
  #timer: ReturnType<typeof setInterval> | null = null
  #retryTimer: ReturnType<typeof setTimeout> | null = null
  #clearRetryTimer: ReturnType<typeof setTimeout> | null = null
  #retryDelayMs = 300
  #clearRetryCount = 0
  #syncing: ReturnType<HostedPwaManagerOptions['getContext']> | null = null
  #clearInFlight: Promise<boolean> | null = null
  #resync = false
  #stopped = false
  #routeEpoch = 0
  #pendingClear = false
  #pendingDisabledAssignment: HostedAssignment | null = null
  #lastAssignment: HostedAssignment | null = null
  #lastCertId: string | null = null
  #lastAriId: string | null = null
  #lastCertScope: { networkId: string; routeId: string; fqdn: string } | null = null
  #lastEdgeGeneration: number | undefined = undefined
  #loadedNetworkId: string | null = null
  #loadedGatewayOrigin: string | null = null
  #reloadingLocalRoute = false
  #clearDeferredDuringReload = false

  constructor(private readonly opts: HostedPwaManagerOptions) {}

  #emitTelemetryError(
    errorCode: 'hosted_cert_failed' | 'hosted_local_reload_failed' | 'network_error' | 'gateway_unavailable',
    httpStatus?: number,
  ): void {
    try {
      this.opts.onTelemetryError?.({
        subsystem: 'hosted_pwa',
        errorCode,
        ...(httpStatus !== undefined ? { httpStatus } : {}),
      })
    } catch {}
  }

  get assignment(): HostedAssignment | null {
    return this.#lastAssignment
  }

  get hasPendingClear(): boolean {
    return this.#pendingClear
  }

  hasLocalRouteState(): boolean {
    return this.#pendingClear
      || this.#loadedNetworkId !== null
      || this.#loadedGatewayOrigin !== null
      || this.#lastAssignment?.enabled === true
      || this.#clearInFlight !== null
  }

  #isContextAllowed(ctx: ReturnType<HostedPwaManagerOptions['getContext']>): boolean {
    if (this.opts.isActive !== undefined && !this.opts.isActive()) return false
    if (!ctx.gatewayOrigin || !ctx.networkId) return false
    if (
      this.opts.allowedGatewayOrigin !== undefined &&
      !isOfficialGatewayOrigin(ctx.gatewayOrigin, this.opts.allowedGatewayOrigin)
    ) {
      return false
    }
    if (
      this.opts.disallowedGatewayOrigin !== undefined &&
      isOfficialGatewayOrigin(ctx.gatewayOrigin, this.opts.disallowedGatewayOrigin)
    ) {
      return false
    }
    return true
  }

  #matchesSameScope(ctx: ReturnType<HostedPwaManagerOptions['getContext']>, syncEpoch: number): boolean {
    if (this.#stopped || this.#routeEpoch !== syncEpoch) return false
    const latestCtx = this.opts.getContext()
    return this.#isContextAllowed(latestCtx)
      && latestCtx.networkId === ctx.networkId
      && latestCtx.gatewayOrigin === ctx.gatewayOrigin
  }

  #matchesLiveContext(ctx: ReturnType<HostedPwaManagerOptions['getContext']>, syncEpoch: number): boolean {
    return !this.#resync && this.#matchesSameScope(ctx, syncEpoch)
  }

  start(): void {
    this.#stopped = false
    if (this.#timer !== null) return
    const interval = Math.max(5000, this.opts.syncIntervalMs ?? DEFAULT_SYNC_INTERVAL_MS)
    this.#timer = setInterval(() => {
      void this.syncOnce()
    }, interval)
    this.#timer.unref()
  }

  pausePolling(): void {
    if (this.#timer !== null) {
      clearInterval(this.#timer)
      this.#timer = null
    }
    if (this.#retryTimer !== null) {
      clearTimeout(this.#retryTimer)
      this.#retryTimer = null
    }
  }

  stop(): void {
    this.#stopped = true
    this.#resync = false
    this.#routeEpoch += 1
    this.#lastCertId = null
    this.#lastAriId = null
    this.#lastCertScope = null
    this.#lastEdgeGeneration = undefined
    this.#clearDeferredDuringReload = false
    this.pausePolling()
    this.#cancelClearRetryTimer()
  }

  relinquishLocalRoute(): void {
    this.#cancelClearRetryTimer()
    this.#pendingClear = false
    this.#pendingDisabledAssignment = null
    this.#loadedNetworkId = null
    this.#loadedGatewayOrigin = null
    this.#lastAssignment = null
    this.#clearRetryCount = 0
    this.#clearDeferredDuringReload = false
    this.#lastCertId = null
    this.#lastAriId = null
    this.#lastCertScope = null
    this.#lastEdgeGeneration = undefined
  }

  adoptPendingClear(options?: { scheduleRetry?: boolean }): void {
    this.#pendingClear = true
    this.#clearRetryCount = 0
    if (options?.scheduleRetry === true) {
      this.#stopped = false
      this.#schedulePendingClearRetry()
    }
  }

  async syncNow(): Promise<HostedAssignment | null> {
    this.#stopped = false
    return this.#runSync(true)
  }

  notifyLocalGatewayReady(): void {
    if (this.#stopped || !this.#pendingClear) return
    if (this.opts.isActive !== undefined && !this.opts.isActive()) return
    this.#clearRetryCount = 0
    this.#cancelClearRetryTimer()
    this.#runPendingClear()
  }

  #cancelClearRetryTimer(): void {
    if (this.#clearRetryTimer !== null) {
      clearTimeout(this.#clearRetryTimer)
      this.#clearRetryTimer = null
    }
  }

  #runPendingClear(): void {
    if (this.#stopped || !this.#pendingClear) return
    if (this.opts.isActive !== undefined && !this.opts.isActive()) return
    if (this.#reloadingLocalRoute) {
      this.#clearDeferredDuringReload = true
      return
    }
    if (this.#syncing !== null) {
      this.#resync = true
    }
    void this.clearLocalRoute().then((ok) => {
      if (!ok && this.#pendingClear && !this.#stopped) {
        this.#schedulePendingClearRetry()
      }
    })
  }

  #schedulePendingClearRetry(): void {
    if (this.#stopped || !this.#pendingClear || this.#clearRetryTimer !== null) return
    if (this.opts.isActive !== undefined && !this.opts.isActive()) return
    if (this.#clearRetryCount >= MAX_PENDING_CLEAR_RETRIES) return
    const base = Math.max(10, this.opts.clearRetryDelayMs ?? DEFAULT_CLEAR_RETRY_BASE_MS)
    const delay = Math.min(10_000, base * (2 ** this.#clearRetryCount))
    this.#clearRetryCount += 1
    this.#clearRetryTimer = setTimeout(() => {
      this.#clearRetryTimer = null
      this.#runPendingClear()
    }, delay)
    this.#clearRetryTimer.unref()
  }

  #scheduleRetry(): void {
    if (this.#stopped || this.#retryTimer !== null) return
    if (this.opts.isActive !== undefined && !this.opts.isActive()) return
    const delay = this.#retryDelayMs
    this.#retryDelayMs = Math.min(30_000, this.#retryDelayMs * 2)
    this.#retryTimer = setTimeout(() => {
      this.#retryTimer = null
      if (!this.#stopped) void this.syncOnce()
    }, delay)
    this.#retryTimer.unref()
  }

  async clearLocalRoute(options?: { force?: boolean; pendingAssignment?: HostedAssignment | null }): Promise<boolean> {
    const force = options?.force === true
    if (!force && this.opts.isActive !== undefined && !this.opts.isActive()) {
      return false
    }
    this.#routeEpoch += 1
    this.#lastCertId = null
    this.#lastAriId = null
    this.#lastCertScope = null
    this.#lastEdgeGeneration = undefined
    if (force) {
      this.#pendingDisabledAssignment = null
    } else if (options?.pendingAssignment !== undefined) {
      this.#pendingDisabledAssignment = options.pendingAssignment
    }

    if (this.#clearInFlight !== null) {
      return this.#clearInFlight
    }

    const hadLoadedRoute = this.#pendingClear
      || this.#loadedNetworkId !== null
      || this.#loadedGatewayOrigin !== null
      || this.#lastAssignment?.enabled === true
    const clearOp = (async (): Promise<boolean> => {
      let gwPort = this.opts.getLocalGatewayPort()
      if (gwPort === null) {
        try {
          const raw = JSON.parse(readFileSync(join(this.opts.dshHome, 'lan-gate-runtime.json'), 'utf8')) as { port?: unknown }
          if (typeof raw.port === 'number' && Number.isInteger(raw.port) && raw.port > 0) gwPort = raw.port
        } catch { /* ignore */ }
      }
      if (gwPort === null) {
        if (hadLoadedRoute) {
          this.#pendingClear = true
          return false
        }
        this.#lastAssignment = null
        this.#loadedNetworkId = null
        this.#loadedGatewayOrigin = null
        this.#pendingClear = false
        this.#pendingDisabledAssignment = null
        this.#clearRetryCount = 0
        this.#cancelClearRetryTimer()
        return true
      }
      if (!force && this.opts.isActive !== undefined && !this.opts.isActive()) {
        return false
      }
      const doFetch = this.opts.fetchImpl ?? fetch
      try {
        const res = await doFetch(`http://127.0.0.1:${gwPort}/lan-gate/hosted/reload-cert`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ clear: true }),
          signal: AbortSignal.timeout(5_000),
        })
        if (!res.ok) {
          if (hadLoadedRoute) this.#pendingClear = true
          return false
        }
        this.#loadedNetworkId = null
        this.#loadedGatewayOrigin = null
        this.#lastAssignment = this.#pendingDisabledAssignment
        this.#pendingDisabledAssignment = null
        this.#pendingClear = false
        this.#clearRetryCount = 0
        this.#cancelClearRetryTimer()
        return true
      } catch {
        if (hadLoadedRoute) this.#pendingClear = true
        return false
      }
    })()

    this.#clearInFlight = clearOp
    try {
      return await clearOp
    } finally {
      if (this.#clearInFlight === clearOp) {
        this.#clearInFlight = null
      }
      if (this.#resync && !this.#stopped && this.#syncing === null) {
        this.#resync = false
        void this.syncOnce()
      }
    }
  }

  async syncOnce(): Promise<HostedAssignment | null> {
    return this.#runSync(false)
  }

  async #runSync(forceResync: boolean): Promise<HostedAssignment | null> {
    if (this.#stopped) return this.#lastAssignment
    const ctx = this.opts.getContext()
    if (!this.#isContextAllowed(ctx) || !ctx.gatewayOrigin || !ctx.networkId) return null

    if (this.#clearInFlight !== null && this.#syncing === null) {
      this.#resync = true
      return this.#lastAssignment
    }

    // A receiver can change while discovery or a lease request is in flight.
    // Serialize writes, but never lose the new route until the next 10 min poll.
    const active = this.#syncing
    if (active !== null) {
      const contextChanged = ctx.gatewayOrigin !== active.gatewayOrigin
        || ctx.networkId !== active.networkId
        || ctx.relayId !== active.relayId
        || ctx.generation !== active.generation
      if (forceResync || contextChanged) {
        this.#resync = true
        if (ctx.networkId !== active.networkId || ctx.gatewayOrigin !== active.gatewayOrigin) {
          void this.clearLocalRoute()
        }
      }
      return this.#lastAssignment
    }
    if (this.#retryTimer !== null) {
      clearTimeout(this.#retryTimer)
      this.#retryTimer = null
    }
    this.#syncing = ctx
    try {
      if (
        (this.#loadedNetworkId !== null && this.#loadedNetworkId !== ctx.networkId)
        || (this.#loadedGatewayOrigin !== null && this.#loadedGatewayOrigin !== ctx.gatewayOrigin)
      ) {
        await this.clearLocalRoute()
      }
      if (this.#stopped || this.#resync) return this.#lastAssignment
      const syncEpoch = this.#routeEpoch
      const assignmentRes = await this.#peerRequestResult<HostedAssignment>(ctx.gatewayOrigin, ctx.networkId, 'GET', '/api/v1/hosted-pwa/assignment')
      if (!this.#matchesSameScope(ctx, syncEpoch)) return this.#lastAssignment
      const defaultMode: HostedPwaTunnelMode =
        this.opts.allowedModes !== undefined && this.opts.allowedModes.length === 1
          ? this.opts.allowedModes[0]!
          : 'tls-passthrough'
      if (!assignmentRes.ok) {
        if (assignmentRes.kind === 'network') throw assignmentRes.error
        if (
          assignmentRes.kind === 'http_4xx' &&
          assignmentRes.status === 403 &&
          assignmentRes.errorCode === 'HOSTED_ROUTE_LIMIT_REACHED'
        ) {
          const disabledAssignment: HostedAssignment = {
            enabled: false,
            mode: defaultMode,
            status: 'disabled',
            reason: 'hosted_route_limit_reached',
            gatewayConsoleUrl: ctx.gatewayOrigin,
            hostedRoutesUsed: null,
            hostedRoutesLimit: null,
            stunServers: [],
          }
          if (!this.#matchesSameScope(ctx, syncEpoch)) return this.#lastAssignment
          const needsClear = this.#pendingClear
            || this.#loadedNetworkId !== null
            || this.#loadedGatewayOrigin !== null
            || this.#lastAssignment?.enabled === true
          if (needsClear) {
            this.#pendingClear = true
            this.#pendingDisabledAssignment = disabledAssignment
          } else {
            this.#lastAssignment = disabledAssignment
            this.#pendingDisabledAssignment = null
          }
          this.opts.onAssignment?.(disabledAssignment)
          this.opts.onGuidance?.({
            mode: defaultMode,
            status: 'disabled',
            reason: 'hosted_route_limit_reached',
            tlsMode: null,
            baseDomain: null,
            suggestedBaseDomain: null,
            tutorialUrl: null,
            networkId: ctx.networkId,
            gatewayConsoleUrl: ctx.gatewayOrigin,
            fqdn: null,
            publicUrl: null,
            hostedRoutesUsed: null,
            hostedRoutesLimit: null,
            updatedAt: (this.opts.now ?? Date.now)(),
          })
          if (needsClear && !this.#stopped) {
            const clearOk = await this.clearLocalRoute({ pendingAssignment: disabledAssignment })
            if (!clearOk && this.#pendingClear && !this.#stopped) {
              this.#schedulePendingClearRetry()
            }
          }
          this.#retryDelayMs = 300
          return disabledAssignment
        }
        if (!this.#matchesLiveContext(ctx, syncEpoch)) return this.#lastAssignment
        this.#scheduleRetry()
        return null
      }
      const assignment = assignmentRes.data
      const resolvedMode: HostedPwaTunnelMode =
        assignment.mode === 'gateway-tls'
          ? 'gateway-tls'
          : assignment.mode === 'tls-passthrough'
            ? 'tls-passthrough'
            : (!assignment.enabled ? defaultMode : 'tls-passthrough')
      if (this.opts.allowedModes !== undefined && !this.opts.allowedModes.includes(resolvedMode)) {
        return null
      }
      const stunServers = normalizeStunServerList(assignment.stunServers)
      const iceServers = normalizeIceServerList(assignment.iceServers)
      const hostedRoutesUsed = parseNonNegativeSafeInt(assignment.hostedRoutesUsed)
      const hostedRoutesLimit = parseNonNegativeSafeInt(assignment.hostedRoutesLimit)
      const gatewayConsoleUrl =
        typeof assignment.gatewayConsoleUrl === 'string' && assignment.gatewayConsoleUrl.trim() !== ''
          ? assignment.gatewayConsoleUrl.trim()
          : ctx.gatewayOrigin
      const hasExplicitPublicUrl = typeof assignment.publicUrl === 'string' && assignment.publicUrl.trim() !== ''
      const safePublicUrl = hasExplicitPublicUrl
        ? sanitizeHostedPublicUrl(assignment.publicUrl)
        : (typeof assignment.fqdn === 'string' && assignment.fqdn.trim() !== ''
            ? sanitizeHostedPublicUrl(`https://${assignment.fqdn.trim()}`)
            : null)
      const normalizedAssignment: HostedAssignment = { ...assignment, stunServers }
      if (iceServers.length > 0) normalizedAssignment.iceServers = iceServers
      else delete normalizedAssignment.iceServers

      if (!assignment.enabled || !assignment.routeId || !assignment.fqdn) {
        if (!this.#matchesSameScope(ctx, syncEpoch)) return this.#lastAssignment
        const needsClear = this.#pendingClear
          || this.#loadedNetworkId !== null
          || this.#loadedGatewayOrigin !== null
          || this.#lastAssignment?.enabled === true
        if (needsClear) {
          this.#pendingClear = true
          this.#pendingDisabledAssignment = normalizedAssignment
        } else {
          this.#lastAssignment = normalizedAssignment
          this.#pendingDisabledAssignment = null
        }
        this.opts.onAssignment?.(normalizedAssignment)
        this.opts.onGuidance?.({
          mode: resolvedMode,
          status: assignment.status ?? 'disabled',
          reason: assignment.reason ?? null,
          tlsMode: assignment.tlsMode ?? null,
          baseDomain: assignment.baseDomain ?? null,
          suggestedBaseDomain: assignment.suggestedBaseDomain ?? null,
          tutorialUrl: assignment.tutorialUrl ?? null,
          networkId: ctx.networkId,
          gatewayConsoleUrl,
          fqdn: assignment.fqdn ?? null,
          publicUrl: safePublicUrl,
          hostedRoutesUsed,
          hostedRoutesLimit,
          updatedAt: (this.opts.now ?? Date.now)(),
        })
        if (needsClear && !this.#stopped) {
          const clearOk = await this.clearLocalRoute({ pendingAssignment: normalizedAssignment })
          if (!clearOk && this.#pendingClear && !this.#stopped) {
            this.#schedulePendingClearRetry()
          }
        }
        this.#retryDelayMs = 300
        return normalizedAssignment
      }

      if (hasExplicitPublicUrl && safePublicUrl === null) {
        this.opts.onLog?.('hosted manager rejected invalid assignment publicUrl scheme')
        return null
      }
      if (resolvedMode === 'gateway-tls' && safePublicUrl === null) {
        this.opts.onLog?.('hosted manager rejected invalid gateway-tls public entry URL')
        return null
      }

      if (!this.#matchesLiveContext(ctx, syncEpoch)) return this.#lastAssignment
      this.#pendingDisabledAssignment = null
      this.#lastAssignment = normalizedAssignment
      this.opts.onAssignment?.(normalizedAssignment)
      this.opts.onGuidance?.({
        mode: resolvedMode,
        status: assignment.status ?? 'ready',
        reason: assignment.reason ?? null,
        tlsMode: assignment.tlsMode ?? null,
        baseDomain: assignment.baseDomain ?? null,
        suggestedBaseDomain: assignment.suggestedBaseDomain ?? null,
        tutorialUrl: assignment.tutorialUrl ?? null,
        networkId: ctx.networkId,
        gatewayConsoleUrl,
        fqdn: assignment.fqdn,
        publicUrl: safePublicUrl,
        hostedRoutesUsed,
        hostedRoutesLimit,
        updatedAt: (this.opts.now ?? Date.now)(),
      })

      if (resolvedMode === 'gateway-tls') {
        const publicUrl = safePublicUrl!
        if (!this.#matchesLiveContext(ctx, syncEpoch)) {
          return this.#lastAssignment
        }
        this.#reloadingLocalRoute = true
        let reloadSucceeded = false
        try {
          await this.#reloadGatewayCert({
            mode: 'gateway-tls',
            networkId: ctx.networkId,
            routeId: assignment.routeId,
            fqdn: assignment.fqdn,
            publicUrl,
            statusUrl: assignment.statusUrl ?? '',
            stunServers,
            iceServers,
            vapidSubject: typeof assignment.vapidSubject === 'string' ? assignment.vapidSubject : '',
          })
          reloadSucceeded = true
        } finally {
          this.#reloadingLocalRoute = false
          if (reloadSucceeded && !this.#stopped) {
            this.#loadedNetworkId = ctx.networkId
            this.#loadedGatewayOrigin = ctx.gatewayOrigin
            this.#pendingClear = false
            this.#clearRetryCount = 0
            this.#clearDeferredDuringReload = false
            this.#cancelClearRetryTimer()
          } else if (!reloadSucceeded && this.#pendingClear && !this.#stopped) {
            if (this.#clearDeferredDuringReload) {
              this.#clearDeferredDuringReload = false
              this.#runPendingClear()
            } else {
              this.#schedulePendingClearRetry()
            }
          }
        }
        if (!this.#matchesLiveContext(ctx, syncEpoch)) return this.#lastAssignment
        const readinessRes = await this.#peerRequestResult<unknown>(
          ctx.gatewayOrigin,
          ctx.networkId,
          'PUT',
          `/api/v1/hosted-pwa/routes/${encodeURIComponent(assignment.routeId)}/readiness`,
          {
            ready: true,
            generation: typeof assignment.generation === 'number' && Number.isInteger(assignment.generation) ? assignment.generation : 1,
          },
        )
        if (!this.#matchesLiveContext(ctx, syncEpoch)) return this.#lastAssignment
        if (!readinessRes.ok) {
          if (readinessRes.kind === 'network') throw readinessRes.error
          this.#scheduleRetry()
          return null
        }
        this.#retryDelayMs = 300
        return normalizedAssignment
      }

      const nowMs = (this.opts.now ?? Date.now)()
      const leaseNearExpiry = typeof assignment.leaseUntil === 'number'
        && assignment.leaseUntil > 0
        && nowMs >= assignment.leaseUntil - 5 * 60_000
      const edgeGenerationChanged = typeof ctx.generation === 'number'
        && this.#lastEdgeGeneration !== undefined
        && ctx.generation !== this.#lastEdgeGeneration
      if (ctx.relayId !== null && (ctx.relayId !== assignment.homeRelayId || edgeGenerationChanged || leaseNearExpiry)) {
        const leasePath = `/api/v1/hosted-pwa/routes/${encodeURIComponent(assignment.routeId)}/leases`
        const leaseRes = await this.#peerRequestResult<{ ok?: boolean }>(ctx.gatewayOrigin, ctx.networkId, 'POST', leasePath, {
          homeRelayId: ctx.relayId,
          ...(typeof ctx.generation === 'number' ? { generation: ctx.generation } : {}),
        })
        if (!this.#matchesLiveContext(ctx, syncEpoch)) return this.#lastAssignment
        if (!leaseRes.ok) {
          if (leaseRes.kind === 'network') throw leaseRes.error
          this.#scheduleRetry()
          return null
        }
        if (leaseRes.data?.ok === false) {
          this.#scheduleRetry()
          return null
        }
      }
      if (!this.#matchesLiveContext(ctx, syncEpoch)) return this.#lastAssignment
      if (typeof ctx.generation === 'number') {
        this.#lastEdgeGeneration = ctx.generation
      }

      if (
        this.#lastCertScope !== null
        && (
          this.#lastCertScope.networkId !== ctx.networkId
          || this.#lastCertScope.routeId !== assignment.routeId
          || this.#lastCertScope.fqdn !== assignment.fqdn
        )
      ) {
        this.#lastCertId = null
        this.#lastAriId = null
        this.#lastCertScope = null
      }

      const material = ensureHostedKeyMaterial(this.opts.dshHome)
      let certPem = loadCertMatchingFqdn(material, assignment.fqdn, {
        networkId: ctx.networkId,
        routeId: assignment.routeId,
      })
      if (certPem !== null) {
        if (this.#lastCertId === null && material.certId !== null) this.#lastCertId = material.certId
        if (this.#lastAriId === null && material.ariId !== null) this.#lastAriId = material.ariId
        this.#lastCertScope = { networkId: ctx.networkId, routeId: assignment.routeId, fqdn: assignment.fqdn }
      } else {
        this.#lastCertId = null
        this.#lastAriId = null
        this.#lastCertScope = null
      }
      let needsOrder = certPem === null

      if (!needsOrder && certPem !== null) {
        needsOrder = this.#certNeedsRenewal(certPem, assignment.fqdn)
      }
      if (!needsOrder && this.#lastCertId !== null) {
        const ari = await this.#checkRenewalInfo(ctx.gatewayOrigin, ctx.networkId, this.#lastCertId)
        if (!this.#matchesLiveContext(ctx, syncEpoch)) return this.#lastAssignment
        if (ari?.renewNow) needsOrder = true
      }

      if (needsOrder) {
        let csrPem: string
        try {
          csrPem = buildEcdsaCsrPem(material.keyPem, assignment.fqdn)
        } catch (err) {
          this.#emitTelemetryError('hosted_cert_failed')
          throw err
        }
        const orderRes = await this.#peerRequestResult<{ order: HostedCertOrder }>(
          ctx.gatewayOrigin,
          ctx.networkId,
          'POST',
          '/api/v1/hosted-pwa/certificate-orders',
          {
            routeId: assignment.routeId,
            csrPem,
            ...(this.#lastAriId !== null ? { replacesAriId: this.#lastAriId } : {}),
          },
        )
        if (!this.#matchesLiveContext(ctx, syncEpoch)) return this.#lastAssignment
        if (!orderRes.ok && orderRes.kind === 'network') {
          throw orderRes.error
        }
        let order = orderRes.ok ? orderRes.data.order : undefined
        let certTerminalFailure = !orderRes.ok && orderRes.kind === 'http_4xx'
        const pollMs = Math.max(10, this.opts.pollIntervalMs ?? 1500)
        for (let attempt = 0; order && order.status !== 'ready' && order.status !== 'failed' && attempt < 20; attempt += 1) {
          await new Promise((r) => setTimeout(r, pollMs))
          if (!this.#matchesLiveContext(ctx, syncEpoch)) return this.#lastAssignment
          const poll = await this.#peerRequestResult<{ order: HostedCertOrder }>(
            ctx.gatewayOrigin,
            ctx.networkId,
            'GET',
            `/api/v1/hosted-pwa/certificate-orders/${encodeURIComponent(order.orderId)}`,
          )
          if (!this.#matchesLiveContext(ctx, syncEpoch)) return this.#lastAssignment
          if (!poll.ok) {
            if (poll.kind === 'network') throw poll.error
            if (poll.kind === 'http_4xx') certTerminalFailure = true
            order = undefined
            break
          }
          order = poll.data.order
        }
        if (!this.#matchesLiveContext(ctx, syncEpoch)) return this.#lastAssignment
        const issuedPem = order?.status === 'ready' ? (order.certChainPem || order.certPem) : null
        const ariId = order ? (order.ariId ?? order.ariCertId ?? null) : null
        if (order?.status === 'ready' && issuedPem) {
          certPem = issuedPem
          this.#lastCertId = order.certId
          this.#lastAriId = ariId
          this.#lastCertScope = { networkId: ctx.networkId, routeId: assignment.routeId, fqdn: assignment.fqdn }
          writeFileAtomic0600(material.certPath, certPem)
          writeFileAtomic0600(material.metaPath, JSON.stringify({
            networkId: ctx.networkId,
            routeId: assignment.routeId,
            fqdn: assignment.fqdn,
            certId: order.certId,
            ariId,
            expiresAt: order.expiresAt,
          }, null, 2))
        } else if (order?.status === 'failed' || (order?.status === 'ready' && !issuedPem) || certTerminalFailure) {
          this.#emitTelemetryError('hosted_cert_failed')
        }
      }

      if (certPem !== null) {
        if (!this.#matchesLiveContext(ctx, syncEpoch)) {
          return this.#lastAssignment
        }
        this.#reloadingLocalRoute = true
        let reloadSucceeded = false
        try {
          await this.#reloadGatewayCert({
            keyPem: material.keyPem,
            certPem,
            networkId: ctx.networkId,
            routeId: assignment.routeId,
            fqdn: assignment.fqdn,
            statusUrl: assignment.statusUrl ?? '',
            stunServers,
            iceServers,
            vapidSubject: typeof assignment.vapidSubject === 'string' ? assignment.vapidSubject : '',
          })
          reloadSucceeded = true
        } finally {
          this.#reloadingLocalRoute = false
          if (reloadSucceeded && !this.#stopped) {
            this.#loadedNetworkId = ctx.networkId
            this.#loadedGatewayOrigin = ctx.gatewayOrigin
            this.#pendingClear = false
            this.#clearRetryCount = 0
            this.#clearDeferredDuringReload = false
            this.#cancelClearRetryTimer()
          } else if (!reloadSucceeded && this.#pendingClear && !this.#stopped) {
            if (this.#clearDeferredDuringReload) {
              this.#clearDeferredDuringReload = false
              this.#runPendingClear()
            } else {
              this.#schedulePendingClearRetry()
            }
          }
        }
        if (!this.#matchesLiveContext(ctx, syncEpoch)) return this.#lastAssignment
        const readinessRes = await this.#peerRequestResult<unknown>(
          ctx.gatewayOrigin,
          ctx.networkId,
          'PUT',
          `/api/v1/hosted-pwa/routes/${encodeURIComponent(assignment.routeId)}/readiness`,
          {
            ready: true,
            ...(this.#lastCertId !== null ? { certId: this.#lastCertId } : {}),
            ...(this.#lastAriId !== null ? { certAriId: this.#lastAriId } : {}),
          },
        )
        if (!this.#matchesLiveContext(ctx, syncEpoch)) return this.#lastAssignment
        if (!readinessRes.ok) {
          if (readinessRes.kind === 'network') throw readinessRes.error
          this.#scheduleRetry()
          return null
        }
        this.#retryDelayMs = 5_000
      } else {
        this.#scheduleRetry()
      }
      return normalizedAssignment
    } catch (err) {
      this.opts.onLog?.(`hosted manager sync failed: ${err instanceof Error ? err.message : String(err)}`)
      if (this.#pendingClear && !this.#stopped) {
        this.#schedulePendingClearRetry()
      }
      this.#scheduleRetry()
      return null
    } finally {
      this.#syncing = null
      if (this.#resync && !this.#stopped && this.#clearInFlight === null) {
        this.#resync = false
        void this.syncOnce()
      }
    }
  }

  async redeemGrant(
    grant: string,
    routeIdOverride?: string,
  ): Promise<{ ok: boolean; sameAccount?: boolean; autoApprove?: boolean; deviceLabel?: string | null; reason?: string }> {
    const ctx = this.opts.getContext()
    const routeId = routeIdOverride || this.#lastAssignment?.routeId || ''
    if (!ctx.gatewayOrigin || !ctx.networkId || !routeId || !grant) {
      return { ok: false, reason: 'not-ready' }
    }
    const res = await this.#peerRequestResult<{
      grantId?: string
      routeId?: string
      autoApprove?: boolean
      deviceLabel?: string | null
    }>(ctx.gatewayOrigin, ctx.networkId, 'POST', '/api/v1/hosted-pwa/grants/redeem', {
      routeId,
      token: grant,
    })
    if (!res.ok) {
      if (res.kind === 'server_5xx') return { ok: false, reason: 'gateway-unavailable' }
      if (res.kind === 'network') return { ok: false, reason: 'network-error' }
      return { ok: false, reason: 'invalid-grant' }
    }
    return {
      ok: true,
      sameAccount: true,
      autoApprove: res.data.autoApprove === true,
      deviceLabel: res.data.deviceLabel ?? null,
    }
  }

  #certNeedsRenewal(certPem: string, expectedFqdn: string): boolean {
    try {
      const cert = new X509Certificate(certPem)
      const expiresMs = Date.parse(cert.validTo)
      if (!Number.isFinite(expiresMs)) return true
      const nowMs = (this.opts.now ?? Date.now)()
      if (expiresMs - nowMs <= CERT_RENEW_BUFFER_MS) return true
      if (cert.checkHost(expectedFqdn.trim().toLowerCase()) === undefined) return true
      return false
    } catch {
      return true
    }
  }

  async #checkRenewalInfo(
    gatewayOrigin: string,
    networkId: string,
    certId: string,
  ): Promise<{ renewNow: boolean; nextCheckAt?: number } | null> {
    const res = await this.#peerRequestResult<{
      renewalInfo?: { suggestedWindow?: { start: string; end: string }; retryAfterMs?: number }
    }>(gatewayOrigin, networkId, 'GET', `/api/v1/hosted-pwa/certificates/${encodeURIComponent(certId)}/renewal-info`)
    if (!res.ok) return null
    const start = res.data?.renewalInfo?.suggestedWindow?.start
    if (!start) return null
    const nowMs = (this.opts.now ?? Date.now)()
    return { renewNow: Date.parse(start) <= nowMs }
  }

  async #reloadGatewayCert(payload: {
    mode?: HostedPwaTunnelMode
    keyPem?: string
    certPem?: string
    networkId: string
    routeId: string
    fqdn: string
    publicUrl?: string
    statusUrl: string
    stunServers: string[]
    iceServers: HostedIceServer[]
    vapidSubject: string
  }): Promise<void> {
    if (this.#stopped || (this.opts.isActive !== undefined && !this.opts.isActive())) {
      return
    }
    let gwPort = this.opts.getLocalGatewayPort()
    if (gwPort === null) {
      try {
        const raw = JSON.parse(readFileSync(join(this.opts.dshHome, 'lan-gate-runtime.json'), 'utf8')) as { port?: unknown }
        if (typeof raw.port === 'number' && Number.isInteger(raw.port) && raw.port > 0) gwPort = raw.port
      } catch { /* ignore */ }
    }
    if (gwPort === null) {
      this.#emitTelemetryError('hosted_local_reload_failed')
      throw new Error('local lan-gate gateway port not ready')
    }
    const doFetch = this.opts.fetchImpl ?? fetch
    let res: Response
    try {
      res = await doFetch(`http://127.0.0.1:${gwPort}/lan-gate/hosted/reload-cert`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(15_000),
      })
    } catch (err) {
      this.#emitTelemetryError('hosted_local_reload_failed')
      throw err
    }
    if (!res.ok) {
      this.#emitTelemetryError('hosted_local_reload_failed')
      throw new Error(`reload-cert failed: HTTP ${res.status}`)
    }
  }

  async #peerRequestResult<T>(
    gatewayOrigin: string,
    networkId: string,
    method: 'GET' | 'POST' | 'PUT',
    pathname: string,
    body?: Record<string, unknown>,
  ): Promise<PeerRequestResult<T>> {
    const timestamp = (this.opts.now ?? Date.now)()
    const sig = signHostedPeerAuth(
      this.opts.identity.publicKeyHex,
      this.opts.identity.privateKeyHex,
      networkId,
      this.opts.identity.nodeId,
      method,
      pathname,
      timestamp,
    )
    const doFetch = this.opts.fetchImpl ?? fetch
    const url = new URL(pathname, gatewayOrigin).toString()
    const locale = this.opts.locale?.()
    let res: Response
    try {
      res = await doFetch(url, {
        method,
        headers: {
          'x-zr-network-id': networkId,
          'x-zr-node-id': this.opts.identity.nodeId,
          'x-zr-timestamp': String(timestamp),
          'x-zr-signature': sig,
          ...(locale ? { 'accept-language': locale } : {}),
          ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
        },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
        signal: AbortSignal.timeout(15_000),
      })
    } catch (err) {
      this.#emitTelemetryError('network_error')
      return { ok: false, kind: 'network', error: err }
    }
    if (!res.ok) {
      if (res.status >= 500 && res.status <= 599) {
        this.#emitTelemetryError('gateway_unavailable', res.status)
        return { ok: false, kind: 'server_5xx', status: res.status }
      }
      let errorCode: string | undefined
      try {
        const errBody = (await res.json()) as { error?: { code?: unknown }; code?: unknown } | null
        const rawCode = errBody && typeof errBody === 'object'
          ? (typeof errBody.error?.code === 'string'
              ? errBody.error.code
              : typeof errBody.code === 'string'
                ? errBody.code
                : undefined)
          : undefined
        if (rawCode !== undefined && rawCode !== '') errorCode = rawCode
      } catch {}
      return { ok: false, kind: 'http_4xx', status: res.status, ...(errorCode !== undefined ? { errorCode } : {}) }
    }
    let parsed: ({ ok?: boolean; data?: T } & T) | null
    try {
      parsed = (await res.json()) as { ok?: boolean; data?: T } & T
    } catch (err) {
      this.#emitTelemetryError('network_error')
      return { ok: false, kind: 'network', error: err }
    }
    if (parsed && typeof parsed === 'object' && 'data' in parsed && parsed.data !== undefined) {
      return { ok: true, data: parsed.data }
    }
    return { ok: true, data: parsed as T }
  }
}
