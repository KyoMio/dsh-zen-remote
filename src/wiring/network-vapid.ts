/**
 * Stage 2 wiring: LAN & Tailscale network probing, OAuth VAPID subject sync,
 * host gateway/push sub-plugin mounting, share-store & session activity hooks,
 * and managed ingress (Caddy/cloudflared) + verification managers.
 */

import { randomBytes } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { rename, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { IncomingMessage } from 'node:http'
import type { Context } from '@deepseek-ai/cordis'
import { readFileConfig, resolveConfig, vapidSubjectFromEmail } from '../config.js'
import type { VapidSubjectStatus } from '../config.js'
import { safeNetworkInterfaces } from '../network-interfaces.js'
import { createActivityTracker, createParentIndex, seedParentIndexFromSnapshots, startSweeper, type PersistedSessionSnapshot } from '../activity.js'
import type { AdminAdmission, AdminHandlerOptions, SessionQueryLike } from '../admin-routes.js'
import { createRemoteConnectionGuard } from '../http.js'
import { createDeferredRewindTracker, isBlankSession, isFirstTurnStart, onSessionCreated, restoreBusy } from '../share-ops.js'
import type { AgentStatusLike, TurnBoundaryLike } from '../share-ops.js'
import { createShareStore, type ShareStore } from '../share-store.js'
import { createOwnerPeerSource } from '../owner-peer.js'
import { OFFICIAL_PAIRING_ORIGIN } from '../official-pairing-origin.js'
import { isOfficialGatewayOrigin } from '../hosted-pwa/manager.js'
import type { PairingOAuthClient } from '../peer/pairing-oauth.js'
import { readPairingOAuth, readPeerNetwork } from '../state-store.js'
import { createLocalOnlyGateway } from '../intercept.js'
import { adapterOwnsRegistryEntry, collectViaGatewayRefusals } from '../plugin-adapter-core.js'
import { resolveDshVersion, type RelayGateway, type RelayHandler } from '../relay-server.js'
import { createCaddyManager } from '../wizard/caddy-process.js'
import type { SubprocessServiceLike } from '../wizard/caddy-process.js'
import { cfTokenConfigured, deleteCfTokenFile, readCfTokenFile, writeCfTokenFile } from '../wizard/token-store.js'
import { createCloudflaredManager, tunnelTokenConfigured, writeTunnelTokenFile } from '../wizard/cloudflared.js'
import { checkDomainOnCloudflare as runTunnelCheck, setupTunnel } from '../wizard/tunnel-orchestrator.js'
import { detectForwardedSource, parseProxyList } from '../wizard/source-detect.js'
import { createVerificationManager, type VerificationManager } from '../wizard/verify.js'
import type { WizardHandlerOptions } from '../wizard/routes.js'
import type { RuntimeStageContext } from './runtime-context.js'

export interface LanCandidate {
  ip: string
  kind: 'tailscale' | 'lan'
  iface: string
}

/**
 * Probe local IPv4 network interfaces, returning Tailscale CGNAT addresses
 * first, then primary private LAN addresses, then container bridge addresses.
 */
export function detectLanCandidates(): LanCandidate[] {
  try {
    const nets = safeNetworkInterfaces()
    if (nets === null) return []
    const tailscale: LanCandidate[] = []
    const primaryLan: LanCandidate[] = []
    const bridgeLan: LanCandidate[] = []
    for (const [iface, entries] of Object.entries(nets)) {
      if (!Array.isArray(entries)) continue
      const isContainerBridge = /^(?:docker\d*|br-|veth|cni\d*|flannel|virbr\d*|cali)/i.test(iface)
      for (const entry of entries) {
        if (!entry || entry.internal || entry.family !== 'IPv4') continue
        const addr = entry.address
        if (/^100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(addr)) {
          tailscale.push({ ip: addr, kind: 'tailscale', iface })
        } else if (
          /^192\.168\./.test(addr)
          || /^10\./.test(addr)
          || /^172\.(?:1[6-9]|2\d|3[01])\./.test(addr)
        ) {
          if (isContainerBridge) bridgeLan.push({ ip: addr, kind: 'lan', iface })
          else primaryLan.push({ ip: addr, kind: 'lan', iface })
        }
      }
    }
    return [...tailscale, ...primaryLan, ...bridgeLan]
  } catch {
    return []
  }
}

export interface VapidSyncControllerOptions {
  stateFile: string
  oauthClient: PairingOAuthClient
  relaySecret: string
  ring: RuntimeStageContext['ring']
  vapidConfigBlocksOAuth: () => boolean
  buildOAuthVapidPayload: (vapidSubject: string) => Record<string, unknown>
}

export interface VapidSyncController {
  sync: () => Promise<void>
  dispose: () => void
  getOAuthVapidSubject: () => string | undefined
  onGatewaySpawn: (reportedGen: number | undefined) => boolean
  onGatewayExit: (reportedGen: number | undefined) => boolean
  onGatewayPort: (port: number, gen: unknown) => boolean
}

function isVapidStatusValue(value: unknown): value is VapidSubjectStatus {
  return value === 'configured' || value === 'oauth-auto' || value === 'hosted-fallback' || value === 'missing'
}

function oauthRecordKey(record: { gateway: string; token: string; grantId?: string }): string {
  return `${record.gateway}|${record.grantId ?? record.token}`
}

/**
 * Create the per-`apply` OAuth VAPID subject auto-fill controller.
 * Synchronizes the active official account email as a hot-IPC VAPID subject
 * on the running gateway without mutating config files or triggering restarts.
 */
export function createVapidSyncController(options: VapidSyncControllerOptions): VapidSyncController {
  const { stateFile, oauthClient, relaySecret, ring, vapidConfigBlocksOAuth, buildOAuthVapidPayload } = options
  let oauthVapidSubject: string | undefined
  let confirmedOAuthVapid: string | undefined
  let possibleAppliedOAuthVapidKeys = new Set<string>()
  let oauthVapidMaybeDirty = false
  let oauthVapidWritePending = false
  let gatewayInstanceGen = 0
  let gatewayBindingKey: string | undefined
  let servingVapidAlive = true
  let oauthProfileCache: {
    key: string
    gateway: string
    token: string
    email: string | undefined
    attemptedAt: number
  } | undefined
  let oauthProfileInFlight: { key: string; requestId: number } | undefined
  let oauthProfileRequestSeq = 0
  let oauthVapidSyncRunning = false
  let oauthVapidSyncQueued = false
  let oauthVapidSyncPromise: Promise<void> | undefined

  const confirmedGatewayBinding = (): { key: string; port: number } | undefined => {
    if (gatewayBindingKey === undefined) return undefined
    const sep = gatewayBindingKey.indexOf(':')
    if (sep <= 0) return undefined
    const gen = Number(gatewayBindingKey.slice(0, sep))
    const port = Number(gatewayBindingKey.slice(sep + 1))
    if (!Number.isInteger(gen) || !Number.isInteger(port) || gen !== gatewayInstanceGen || port < 1 || port > 65535) return undefined
    return { key: gatewayBindingKey, port }
  }

  const postVapidSubject = async (
    binding: { key: string; port: number },
    payload: Record<string, unknown>,
  ): Promise<{ ok: boolean; vapidSubjectStatus?: VapidSubjectStatus; vapidSubject?: string }> => {
    try {
      const response = await fetch(`http://127.0.0.1:${binding.port}/lan-gate/vapid-subject`, {
        method: 'POST',
        redirect: 'manual',
        headers: {
          'Content-Type': 'application/json',
          ...(relaySecret !== '' ? { 'X-Lan-Gate-Relay-Secret': relaySecret } : {}),
        },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(3000),
      })
      if (response.status < 200 || response.status >= 300) return { ok: false }
      const body = await response.json().catch(() => null) as Record<string, unknown> | null
      if (body === null || typeof body !== 'object' || body.ok !== true) return { ok: false }
      const status = body.vapidSubjectStatus
      const subject = body.vapidSubject
      if (!isVapidStatusValue(status) || typeof subject !== 'string') return { ok: false }
      return { ok: true, vapidSubjectStatus: status, vapidSubject: subject }
    } catch {
      return { ok: false }
    }
  }

  const runVapidSyncOnce = async (): Promise<boolean> => {
    if (!servingVapidAlive) return true
    try {
      const configBlocksOAuthAtStart = vapidConfigBlocksOAuth()
      let desired: string | undefined
      let desiredKey: string | undefined
      if (!configBlocksOAuthAtStart) {
        const readiness = await oauthClient.ensureReady({ respectBackoff: true })
        if (!servingVapidAlive) return true
        const record = readPairingOAuth(stateFile)
        const nowMs = Date.now()
        if (readiness.state === 'ready' && record !== undefined && record.expiresAt > nowMs) {
          const key = oauthRecordKey(record)
          desiredKey = key
          if (oauthProfileCache !== undefined && oauthProfileCache.key !== key) {
            oauthProfileCache = undefined
            oauthVapidSubject = undefined
          }
          if (oauthProfileInFlight !== undefined && oauthProfileInFlight.key !== key) {
            oauthProfileInFlight = undefined
          }
          if (oauthProfileCache !== undefined && oauthProfileCache.key === key && oauthProfileCache.email !== undefined) {
            desired = vapidSubjectFromEmail(oauthProfileCache.email)
          } else if (oauthProfileCache !== undefined && oauthProfileCache.key === key && nowMs - oauthProfileCache.attemptedAt < 60_000) {
            desired = undefined
          } else if (oauthProfileInFlight !== undefined && oauthProfileInFlight.key === key) {
            return true
          } else {
            const requestId = ++oauthProfileRequestSeq
            oauthProfileInFlight = { key, requestId }
            try {
              const profile = await oauthClient.profile({ respectBackoff: true })
              if (
                servingVapidAlive
                && oauthProfileRequestSeq === requestId
                && oauthProfileInFlight?.requestId === requestId
              ) {
                const currentRecord = readPairingOAuth(stateFile)
                if (
                  currentRecord !== undefined
                  && currentRecord.expiresAt > Date.now()
                  && oauthRecordKey(currentRecord) === key
                  && !vapidConfigBlocksOAuth()
                ) {
                  const rawEmail = typeof profile.email === 'string' ? profile.email.trim() : ''
                  const valid = vapidSubjectFromEmail(rawEmail) !== undefined
                  oauthProfileCache = { key, gateway: record.gateway, token: record.token, email: valid ? rawEmail : undefined, attemptedAt: Date.now() }
                }
              }
            } catch {
              if (
                servingVapidAlive
                && oauthProfileRequestSeq === requestId
                && oauthProfileInFlight?.requestId === requestId
              ) {
                const currentRecord = readPairingOAuth(stateFile)
                if (
                  currentRecord !== undefined
                  && currentRecord.expiresAt > Date.now()
                  && oauthRecordKey(currentRecord) === key
                  && !vapidConfigBlocksOAuth()
                ) {
                  oauthProfileCache = { key, gateway: record.gateway, token: record.token, email: undefined, attemptedAt: Date.now() }
                }
              }
            } finally {
              if (oauthProfileInFlight?.requestId === requestId) oauthProfileInFlight = undefined
            }
            if (oauthProfileCache !== undefined && oauthProfileCache.key === key) {
              desired = oauthProfileCache.email === undefined ? undefined : vapidSubjectFromEmail(oauthProfileCache.email)
            }
          }
        } else if (readiness.state === 'ready' && record !== undefined) {
          const currentKey = oauthRecordKey(record)
          if (possibleAppliedOAuthVapidKeys.size === 1 && possibleAppliedOAuthVapidKeys.has(currentKey)) {
            if (oauthProfileInFlight !== undefined) {
              oauthProfileRequestSeq += 1
              oauthProfileInFlight = undefined
            }
            return true
          }
          oauthProfileCache = undefined
          oauthVapidSubject = undefined
          if (oauthProfileInFlight !== undefined) {
            oauthProfileRequestSeq += 1
            oauthProfileInFlight = undefined
          }
        } else {
          oauthProfileCache = undefined
          if (oauthProfileInFlight !== undefined) {
            oauthProfileRequestSeq += 1
            oauthProfileInFlight = undefined
          }
        }
      } else {
        oauthProfileCache = undefined
        desired = undefined
      }

      if (!servingVapidAlive) return true
      const configBlocksOAuthNow = vapidConfigBlocksOAuth()
      if (configBlocksOAuthNow) desired = undefined
      const currentRecordNow = readPairingOAuth(stateFile)
      const currentStatusNow = oauthClient.status()
      const currentKeyNow = currentStatusNow.state === 'ready'
        && currentRecordNow !== undefined
        && currentRecordNow.expiresAt > Date.now()
        ? oauthRecordKey(currentRecordNow)
        : undefined
      const expectedKey = configBlocksOAuthNow ? currentKeyNow : desiredKey
      if (expectedKey !== currentKeyNow) return true
      if (oauthProfileInFlight !== undefined) return true
      oauthVapidSubject = desired

      const binding = confirmedGatewayBinding()
      if (binding === undefined) return true

      if (desired !== undefined) {
        if (desiredKey === undefined) return false
        if (
          confirmedOAuthVapid === desired
          && !oauthVapidMaybeDirty
          && possibleAppliedOAuthVapidKeys.size === 1
          && possibleAppliedOAuthVapidKeys.has(desiredKey)
        ) {
          return true
        }
        oauthVapidMaybeDirty = true
        oauthVapidWritePending = true
        possibleAppliedOAuthVapidKeys.add(desiredKey)
        let result: Awaited<ReturnType<typeof postVapidSubject>>
        try {
          result = await postVapidSubject(binding, buildOAuthVapidPayload(desired))
        } finally {
          if (gatewayBindingKey === binding.key) oauthVapidWritePending = false
        }
        if (!servingVapidAlive) return true
        if (gatewayBindingKey !== binding.key) return true
        const latestRecord = readPairingOAuth(stateFile)
        const latestKey = latestRecord !== undefined && latestRecord.expiresAt > Date.now()
          ? oauthRecordKey(latestRecord)
          : undefined
        const stateChanged = vapidConfigBlocksOAuth() || latestKey !== desiredKey
        const applied = result.ok
          && result.vapidSubjectStatus === 'oauth-auto'
          && result.vapidSubject === desired
        if (!applied) return false
        if (stateChanged) {
          oauthVapidSyncQueued = true
          return true
        }
        if (oauthVapidSubject !== desired) return false
        confirmedOAuthVapid = desired
        possibleAppliedOAuthVapidKeys = new Set([desiredKey])
        oauthVapidMaybeDirty = false
        ring.push('info', 'vapid subject auto-filled from the official account email')
        return true
      }

      if (confirmedOAuthVapid === undefined && possibleAppliedOAuthVapidKeys.size === 0 && !oauthVapidMaybeDirty) return true
      oauthVapidMaybeDirty = true
      oauthVapidWritePending = true
      let clearResult: Awaited<ReturnType<typeof postVapidSubject>>
      try {
        clearResult = await postVapidSubject(binding, { clearOAuth: true })
      } finally {
        if (gatewayBindingKey === binding.key) oauthVapidWritePending = false
      }
      if (!servingVapidAlive) return true
      if (gatewayBindingKey !== binding.key) return true
      if (!clearResult.ok || clearResult.vapidSubjectStatus === 'oauth-auto') return false
      confirmedOAuthVapid = undefined
      possibleAppliedOAuthVapidKeys.clear()
      oauthVapidMaybeDirty = false
      const afterClearRecord = readPairingOAuth(stateFile)
      const afterClearStatus = oauthClient.status()
      const afterClearKey = afterClearStatus.state === 'ready'
        && afterClearRecord !== undefined
        && afterClearRecord.expiresAt > Date.now()
        ? oauthRecordKey(afterClearRecord)
        : undefined
      if (vapidConfigBlocksOAuth() !== configBlocksOAuthNow || afterClearKey !== currentKeyNow) {
        oauthVapidSyncQueued = true
      }
      return true
    } catch {
      return false
    }
  }

  const sync = (): Promise<void> => {
    if (oauthVapidSyncRunning) {
      oauthVapidSyncQueued = true
      return oauthVapidSyncPromise ?? Promise.resolve()
    }
    oauthVapidSyncRunning = true
    const run = (async () => {
      try {
        do {
          oauthVapidSyncQueued = false
          if (!(await runVapidSyncOnce())) {
            oauthVapidSyncQueued = false
            break
          }
        } while (oauthVapidSyncQueued && servingVapidAlive)
      } finally {
        oauthVapidSyncRunning = false
        oauthVapidSyncPromise = undefined
      }
    })()
    oauthVapidSyncPromise = run
    return run
  }

  const dispose = (): void => {
    servingVapidAlive = false
    oauthProfileRequestSeq += 1
    oauthProfileInFlight = undefined
    oauthVapidSyncQueued = false
    oauthVapidWritePending = false
  }

  // Keep write-pending state reachable for future diagnostics without lint noise.
  void oauthVapidWritePending

  return {
    sync,
    dispose,
    getOAuthVapidSubject: () => oauthVapidSubject,
    onGatewaySpawn: (reportedGen) => {
      if (reportedGen !== undefined && reportedGen <= gatewayInstanceGen) return false
      gatewayInstanceGen = reportedGen ?? gatewayInstanceGen + 1
      gatewayBindingKey = undefined
      confirmedOAuthVapid = undefined
      oauthVapidMaybeDirty = false
      oauthVapidWritePending = false
      return true
    },
    onGatewayExit: (reportedGen) => {
      if (reportedGen !== undefined && reportedGen !== gatewayInstanceGen) return false
      gatewayBindingKey = undefined
      confirmedOAuthVapid = undefined
      oauthVapidMaybeDirty = false
      oauthVapidWritePending = false
      return true
    },
    onGatewayPort: (port, gen) => {
      if (typeof gen === 'number' && Number.isInteger(gen) && gen !== gatewayInstanceGen) return false
      const key = `${gatewayInstanceGen}:${port}`
      if (gatewayBindingKey !== key) {
        gatewayBindingKey = key
        confirmedOAuthVapid = undefined
        oauthVapidMaybeDirty = false
        oauthVapidWritePending = false
      }
      return true
    },
  }
}

export interface ServingStageResult {
  relaySecret: string
  hostedSecret: string
  store: ShareStore
  parentIndex: ReturnType<typeof createParentIndex>
  deferredRewinds: ReturnType<typeof createDeferredRewindTracker>
  caddyManager: ReturnType<typeof createCaddyManager> | undefined
  cloudflaredManager: ReturnType<typeof createCloudflaredManager> | undefined
  verification: VerificationManager
  resolveLiveGatewayPort: (fallbackPort: number) => number
  liveGatewayBase: () => string
  gatewaySummary: () => Promise<Record<string, unknown>>
  getRelayHandler: () => RelayHandler | undefined
  setRelayHandler: (handler: RelayHandler | undefined) => void
  wizardOptionsFor: (
    admit: (req: IncomingMessage) => AdminAdmission,
    verifyCheck: NonNullable<WizardHandlerOptions['verify']>['check'],
  ) => WizardHandlerOptions
  adminOptionsFor: (
    admit: (req: IncomingMessage) => AdminAdmission,
    getVapidSubjectStatus: NonNullable<AdminHandlerOptions['getVapidSubjectStatus']>,
  ) => AdminHandlerOptions
  vapidSync: VapidSyncController
}

export interface InitServingStageOptions {
  gatewayPlugin: unknown
  pushPlugin: unknown
  oauthClient: PairingOAuthClient
  getVapidSubjectExplicit: () => boolean
  vapidConfigBlocksOAuth: () => boolean
  buildOAuthVapidPayload: (vapidSubject: string) => Record<string, unknown>
  detectRemoteEnvironmentsSupported: (
    dshVersion: string,
    reflect: () => { get(name: string): unknown } | undefined,
  ) => boolean | undefined
  clearStaleClientSlots: () => void
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/**
 * Stage 2 (serving role): install remote connection guard, mount gateway &
 * push sub-plugins, wire share store & activity tracking, create VAPID sync
 * controller, and initialize managed ingress + verification managers.
 */
export function initServingNetworkAndVapid(
  rt: RuntimeStageContext,
  options: InitServingStageOptions,
): ServingStageResult {
  const { ctx, config, home, ring, logWarn, logInfo, getConfig, effective, reflectNow, telemetryClient } = rt

  const adapterViaGatewayRefusals = collectViaGatewayRefusals(rt.rawAdapters)
  ctx.on('webserver/request', createRemoteConnectionGuard({ extraRefusals: adapterViaGatewayRefusals }), { prepend: true })
  options.clearStaleClientSlots()

  const relaySecret = randomBytes(32).toString('hex')
  rt.servingRelaySecret = relaySecret
  const hostedSecret = randomBytes(32).toString('hex')
  rt.servingHostedSecret = hostedSecret

  const vapidSync = createVapidSyncController({
    stateFile: rt.sharedPairingStateFile,
    oauthClient: options.oauthClient,
    relaySecret,
    ring,
    vapidConfigBlocksOAuth: options.vapidConfigBlocksOAuth,
    buildOAuthVapidPayload: options.buildOAuthVapidPayload,
  })
  rt.syncServingVapidSubject = vapidSync.sync
  rt.disposeVapidSync = vapidSync.dispose

  let liveGatewayPort: number | undefined
  const resolveLiveGatewayPort = (fallbackPort: number): number => {
    if (liveGatewayPort !== undefined && Number.isInteger(liveGatewayPort) && liveGatewayPort >= 1 && liveGatewayPort <= 65535) {
      return liveGatewayPort
    }
    try {
      const meta = JSON.parse(readFileSync(join(home, 'lan-gate-runtime.json'), 'utf8')) as { pid?: unknown; port?: unknown }
      const p = Number(meta?.port)
      const pid = meta?.pid
      if (Number.isInteger(p) && p >= 1 && p <= 65535 && typeof pid === 'number' && Number.isInteger(pid) && pid > 0) {
        try {
          process.kill(pid, 0)
          return p
        } catch (err) {
          if ((err as NodeJS.ErrnoException)?.code === 'EPERM') return p
        }
      }
    } catch { /* runtime port file optional; fall back to configured port */ }
    return fallbackPort
  }

  const gatewayEvent = (event: 'spawn' | 'exit' | 'crash-loop', detail: Record<string, unknown>): void => {
    try {
      const reportedGen = typeof detail.generation === 'number' && Number.isInteger(detail.generation) && detail.generation > 0
        ? detail.generation
        : undefined
      if (event === 'spawn') {
        if (!vapidSync.onGatewaySpawn(reportedGen)) return
        liveGatewayPort = undefined
        ring.push('info', 'gateway spawned (port=%s)', String(detail.port ?? '?'))
      } else {
        if (!vapidSync.onGatewayExit(reportedGen)) return
        liveGatewayPort = undefined
        if (event === 'crash-loop') {
          ring.push('warn', 'gateway crash loop circuit open (crashes=%s)', String(detail.crashes ?? '?'))
        } else {
          ring.push('warn', 'gateway exited (code=%s signal=%s error=%s)', String(detail.code ?? '—'), String(detail.signal ?? '—'), String(detail.error ?? '—'))
        }
      }
    } catch { /* the ring must never break the wiring */ }
  }

  const isPeerRole = effective.values.role === 'peer'
  const initialPeerNet = isPeerRole ? readPeerNetwork(join(home, 'zen-remote-state.json')) : undefined
  const officialAtBoot = isPeerRole && isOfficialGatewayOrigin(initialPeerNet?.gatewayHttpOrigin, OFFICIAL_PAIRING_ORIGIN)
  const deferStart = isPeerRole && !officialAtBoot && !rt.hasExplicitLocalIngress(effective.values)
  const hostedActive = officialAtBoot

  const gatewayConfig: Record<string, unknown> = { ...effective.values, relaySecret }
  Object.defineProperty(gatewayConfig, 'vapidSubject', {
    get: () => getConfig().values.vapidSubject,
    enumerable: true,
  })
  Object.defineProperty(gatewayConfig, 'getVapidSubjectExplicit', {
    value: options.getVapidSubjectExplicit,
    enumerable: false,
  })
  Object.defineProperty(gatewayConfig, 'hostedSecret', { value: hostedSecret, enumerable: false })
  Object.defineProperty(gatewayConfig, 'deferStart', { value: deferStart, enumerable: false })
  Object.defineProperty(gatewayConfig, 'hostedActive', { value: hostedActive, enumerable: false })
  Object.defineProperty(gatewayConfig, 'onGatewayControl', {
    value: (ctrl: { ensureStarted(opts?: { hosted?: boolean }): void; stop(): void; isRunning(): boolean }) => {
      rt.gatewayControl = ctrl
    },
    enumerable: false,
  })
  Object.defineProperty(gatewayConfig, 'gatewayEvent', { value: gatewayEvent, enumerable: false })
  Object.defineProperty(gatewayConfig, 'supervise', { value: true, enumerable: false })
  Object.defineProperty(gatewayConfig, 'getHostedVapidSubject', {
    value: () => rt.servingHostedVapidSubject?.(),
    enumerable: false,
  })
  Object.defineProperty(gatewayConfig, 'onGatewayPort', {
    value: (p: unknown, gen?: unknown) => {
      if (typeof p !== 'number' || !Number.isInteger(p) || p < 1 || p > 65535) return
      if (!vapidSync.onGatewayPort(p, gen)) return
      liveGatewayPort = p
      void rt.syncServingVapidSubject?.()
    },
    enumerable: false,
  })

  rt.servingHostedGatewayPort = () => resolveLiveGatewayPort(getConfig().values.port)
  rt.servingHostedPort = (): number | null => {
    try {
      const meta = JSON.parse(readFileSync(join(home, 'lan-gate-runtime.json'), 'utf8')) as { pid?: unknown; hostedPort?: unknown }
      const hp = Number(meta?.hostedPort)
      const pid = meta?.pid
      if (Number.isInteger(hp) && hp >= 1 && hp <= 65535 && typeof pid === 'number' && Number.isInteger(pid) && pid > 0) {
        try {
          process.kill(pid, 0)
          return hp
        } catch (err) {
          if ((err as NodeJS.ErrnoException)?.code === 'EPERM') return hp
        }
      }
    } catch { /* runtime port file optional */ }
    return null
  }

  ctx.plugin(options.gatewayPlugin as Parameters<Context['plugin']>[0], gatewayConfig)
  const pushConfig: Record<string, unknown> = { ...effective.values }
  Object.defineProperty(pushConfig, 'onPushTelemetry', {
    value: (ev: { ok: boolean; sent?: number }) => {
      if (ev.ok) {
        if ((ev.sent ?? 0) > 0) telemetryClient.incrementCounter('pushesSent')
      } else {
        telemetryClient.recordError({ subsystem: 'push', errorCode: 'push_failed' })
      }
    },
    enumerable: false,
  })
  ctx.plugin(options.pushPlugin as Parameters<Context['plugin']>[0], pushConfig)

  const store = createShareStore({
    file: join(home, 'zen-remote-state.json'),
    idleHours: effective.values.idleHours,
  })
  rt.servingShareCount = () => store.list().length

  let relayHandler: RelayHandler | undefined
  const parentIndex = createParentIndex()
  const deferredRewinds = createDeferredRewindTracker()
  const tracker = createActivityTracker(store, parentIndex.parentOf)
  const manuallyUnshared = new Set<string>()
  store.subscribe((ev) => {
    if (ev.type === 'shared') manuallyUnshared.delete(ev.sessionId)
    else if (ev.type === 'unshared' && (ev.reason === 'manual' || ev.reason === 'client')) {
      manuallyUnshared.add(ev.sessionId)
    }
  })

  try {
    ctx.on('session/event', (session, event) => {
      parentIndex.observe(session)
      const sessionId: unknown = session?.id
      if (typeof sessionId !== 'string' || sessionId === '') return
      if (isFirstTurnStart(session, event) && !manuallyUnshared.has(sessionId) && !store.isShared(sessionId)) {
        try {
          onSessionCreated(session.header, {
            store,
            autoShare: resolveConfig(config, readFileConfig(), process.env).values.autoShareNewSessions,
            parentOf: parentIndex.parentOf,
            isDeferredRewindParent: deferredRewinds.has,
          })
        } catch (error) {
          logWarn('dsh-zen-remote cannot share new session "%s": %s', sessionId, errorMessage(error))
        }
      }
      tracker.onEvent(sessionId, event.type)
    })
  } catch (error) {
    logWarn('dsh-zen-remote cannot listen on "session/event": %s', errorMessage(error))
  }

  try {
    ctx.on('agent/created', ({ agent, source }) => {
      try {
        parentIndex.observe(agent.session)
        const turnBoundaryOf = (s: unknown): TurnBoundaryLike | undefined => {
          const ag = reflectNow()?.get('agents') as { turnBoundaryOf?: (sess: unknown) => TurnBoundaryLike } | undefined
          return typeof ag?.turnBoundaryOf === 'function' ? ag.turnBoundaryOf(s) : undefined
        }
        if (source !== 'startup' && !(source === 'resume' && isBlankSession(agent.session, turnBoundaryOf))) return
        if (typeof agent.id === 'string') manuallyUnshared.delete(agent.id)
        onSessionCreated(agent.session.header, {
          store,
          autoShare: resolveConfig(config, readFileConfig(), process.env).values.autoShareNewSessions,
          parentOf: parentIndex.parentOf,
          isDeferredRewindParent: deferredRewinds.has,
        })
      } catch (error) {
        logWarn('dsh-zen-remote cannot share new session "%s": %s', agent.id, errorMessage(error))
      }
    })
  } catch (error) {
    logWarn('dsh-zen-remote cannot listen on "agent/created": %s', errorMessage(error))
  }

  ctx.inject(['agents'], (agentsCtx) => {
    const agents = (agentsCtx as Context & { agents: { list(): readonly AgentStatusLike[] } }).agents
    restoreBusy(store, () => agents.list())
  })

  try {
    ctx.inject(['sessionPersistence'], (persistenceCtx) => {
      const persistence = (persistenceCtx as Context & {
        sessionPersistence?: { list(): Promise<readonly PersistedSessionSnapshot[]> } | undefined
      }).sessionPersistence
      if (persistence === undefined) {
        logWarn('dsh-zen-remote: no sessionPersistence service — pre-restart subagent sessions stay not-shared until they emit an event')
        return
      }
      void persistence
        .list()
        .then((snapshots) => {
          const recorded = seedParentIndexFromSnapshots(parentIndex, snapshots)
          if (recorded > 0) logInfo('dsh-zen-remote: restored %d persisted parent links', recorded)
        })
        .catch((error: unknown) => logWarn('dsh-zen-remote cannot seed parent links from persisted sessions: %s', errorMessage(error)))
    })
  } catch (error) {
    logWarn('dsh-zen-remote cannot listen on "sessionPersistence": %s', errorMessage(error))
  }

  const subprocessService = reflectNow()?.get('subprocess') as SubprocessServiceLike | undefined
  const caddyManager = subprocessService === undefined
    ? undefined
    : createCaddyManager({
        subprocess: subprocessService,
        dshHome: home,
        autoRestart: true,
        onCrashLoop: (detail) => ring.push('warn', 'caddy crash loop: %s', detail),
      })
  const cloudflaredManager = subprocessService === undefined
    ? undefined
    : createCloudflaredManager({
        subprocess: subprocessService,
        dshHome: home,
        autoRestart: true,
        onCrashLoop: (detail) => ring.push('warn', 'cloudflared crash loop: %s', detail),
      })
  for (const child of [caddyManager, cloudflaredManager]) {
    if (child !== undefined) rt.cliManagedChildren.push(child)
  }

  const currentMode = (): string => getConfig().values.ingressMode
  const liveGatewayBase = (): string => `http://127.0.0.1:${resolveLiveGatewayPort(getConfig().values.port)}`

  const buildRuntime = async () => {
    const lanAddresses = detectLanCandidates()
    const lanAddress = (lanAddresses.find((c) => c.kind === 'lan') ?? lanAddresses[0])?.ip
    try {
      const response = await fetch(`${liveGatewayBase()}/lan-gate/status`, { signal: AbortSignal.timeout(3000) })
      if (!response.ok) return { caddyRunning: caddyManager?.isRunning() === true, lanAddress, lanAddresses }
      const body = (await response.json()) as { host?: unknown; port?: unknown; lastForwardedSource?: unknown; devices?: unknown }
      if (Array.isArray(body?.devices)) {
        telemetryClient.observeGatewayDevices(rt.toTelemetryGatewayDevices(body.devices))
      }
      return {
        lastForwardedSource: detectForwardedSource(body),
        gatewayActualPort: typeof body?.port === 'number' ? body.port : undefined,
        gatewayActualHost: typeof body?.host === 'string' ? body.host : undefined,
        lanAddress,
        lanAddresses,
        caddyRunning: caddyManager?.isRunning() === true,
        cloudflaredRunning: cloudflaredManager?.isRunning() === true,
        tunnelTokenConfigured: cloudflaredManager !== undefined,
        cfTokenConfigured: cfTokenConfigured(home),
      }
    } catch {
      return {
        lanAddress,
        lanAddresses,
        caddyRunning: caddyManager?.isRunning() === true,
        cloudflaredRunning: cloudflaredManager?.isRunning() === true,
        tunnelTokenConfigured: tunnelTokenConfigured(home),
        cfTokenConfigured: cfTokenConfigured(home),
      }
    }
  }

  const verification = createVerificationManager({
    gatewayBase: liveGatewayBase,
    getValues: () => getConfig().values,
    runtimeReady: () => {
      const mode = currentMode()
      if (mode === 'caddy') return caddyManager?.isRunning() === true
      if (mode === 'cloudflared') return cloudflaredManager?.isRunning() === true
      return true
    },
  })

  const wizardOptionsFor = (
    admit: (req: IncomingMessage) => AdminAdmission,
    verifyCheck: NonNullable<WizardHandlerOptions['verify']>['check'],
  ): WizardHandlerOptions => ({
    admit,
    getConfig,
    tokenStore: {
      writeCfToken: (token) => { writeCfTokenFile(home, token) },
      deleteCfToken: () => {
        caddyManager?.stop()
        cloudflaredManager?.stop()
        deleteCfTokenFile(home)
      },
      cfTokenConfigured: () => cfTokenConfigured(home),
      writeTunnelToken: (token) => { writeTunnelTokenFile(home, token) },
    },
    ...(caddyManager === undefined ? {} : {
      caddy: {
        start: async (input: { domain: string; httpsPort: number; gatewayPort: number }) => {
          cloudflaredManager?.stop()
          if (caddyManager.isRunning()) caddyManager.stop()
          const token = readCfTokenFile(home)
          if (token === undefined) {
            telemetryClient.recordError({ subsystem: 'wizard_caddy', errorCode: 'caddy_start_failed' })
            return { ok: false as const, error: 'missing-token' as const }
          }
          const started = await caddyManager.start({ ...input, cfToken: token })
          if (!started.ok) {
            telemetryClient.recordError({ subsystem: 'wizard_caddy', errorCode: rt.mapWizardCaddyError(started.error) })
          }
          return started
        },
        stop: () => caddyManager.stop(),
        status: () => (caddyManager.isRunning() ? 'running' as const : caddyManager.hasStarted() ? 'stopped' as const : 'never-started' as const),
      },
    }),
    ...(cloudflaredManager === undefined ? {} : {
      tunnel: {
        checkDomain: async (domain: string) => {
          const out = await runTunnelCheck({ readToken: () => readCfTokenFile(home) }, domain)
          if (!out.ok) {
            telemetryClient.recordError({ subsystem: 'wizard_cf', errorCode: rt.mapWizardTunnelError(out.reason) })
          }
          return out
        },
        setup: async (input: { domain: string; tunnelId?: string }) => {
          const out = await setupTunnel(
            {
              dshHome: home,
              readToken: () => readCfTokenFile(home),
              gatewayPort: async () => {
                const fallbackPort = resolveLiveGatewayPort(getConfig().values.port)
                try {
                  const response = await fetch(`http://127.0.0.1:${fallbackPort}/lan-gate/status`, { signal: AbortSignal.timeout(3000) })
                  if (response.ok) {
                    const body = (await response.json()) as { port?: unknown }
                    if (typeof body?.port === 'number') return body.port
                  }
                } catch { /* fall through to the resolved/configured port */ }
                return fallbackPort
              },
              cloudflared: {
                start: async (startInput: { tunnelToken: string }) => {
                  if (cloudflaredManager.isRunning()) cloudflaredManager.stop()
                  const started = await cloudflaredManager.start({ tunnelToken: startInput.tunnelToken })
                  return started.ok ? ({ ok: true } as const) : ({ ok: false, error: started.error ?? 'spawn-failed' } as const)
                },
                stopCaddy: () => caddyManager?.stop(),
              },
            },
            input,
          )
          if (!out.ok) {
            telemetryClient.recordError({ subsystem: 'wizard_cf', errorCode: rt.mapWizardTunnelError(out.reason) })
          }
          return out
        },
        stop: () => cloudflaredManager.stop(),
        status: () => (cloudflaredManager.isRunning() ? 'running' as const : cloudflaredManager.hasStarted() ? 'stopped' as const : 'never-started' as const),
      },
    }),
    verify: {
      start: async (input) => {
        const out = await verification.start(input)
        if (!out.ok) {
          telemetryClient.recordError({ subsystem: 'wizard_verify', errorCode: 'probe_failed' })
        }
        return out
      },
      check: verifyCheck,
    },
    getRuntime: () => buildRuntime(),
    trustProxy: {
      resolved: () => {
        const snapshot = resolveConfig(config, readFileConfig(), process.env)
        return { value: snapshot.values.trustedProxies, source: snapshot.sources.trustedProxies }
      },
      write: async (expected, list) => {
        const file = join(home, 'lan-gate.config.json')
        const current = readFileConfig()
        const now = typeof current.trustedProxies === 'string' ? current.trustedProxies : ''
        if (parseProxyList(now).join(',') !== parseProxyList(expected).join(',')) return false
        const tmp = `${file}.tmp-${process.pid}-${Date.now()}`
        await writeFile(tmp, `${JSON.stringify({ ...current, trustedProxies: list }, null, 2)}\n`, { mode: 0o600 })
        await rename(tmp, file)
        return true
      },
    },
  })

  const adminOptionsFor = (
    admit: (req: IncomingMessage) => AdminAdmission,
    getVapidSubjectStatus: NonNullable<AdminHandlerOptions['getVapidSubjectStatus']>,
  ): AdminHandlerOptions => ({
    admit,
    gatewayBase: liveGatewayBase,
    getConfig,
    store,
    typert: () => {
      const g = reflectNow()?.get('typertGateway') as RelayGateway | undefined
      return g !== undefined ? createLocalOnlyGateway(g) : undefined
    },
    getPeer: createOwnerPeerSource(() => reflectNow()?.get('connection')),
    listAgents: () => (reflectNow()?.get('agents') as { list(): readonly AgentStatusLike[] } | undefined)?.list() ?? [],
    viewerCount: (id: string) => relayHandler?.viewerCount(id) ?? 0,
    sessionQuery: () => reflectNow()?.get('sessionQuery') as SessionQueryLike | undefined,
    pluginBridge: {
      registry: rt.registry,
      getConsent: rt.effectivePluginConsent,
      adaptedPlugins: () => new Set(rt.adapters.filter((adapter) => adapterOwnsRegistryEntry(adapter, rt.registry.get(adapter.plugin))).map((adapter) => adapter.plugin)),
    },
    getDshVersion: () => resolveDshVersion(),
    getRemoteEnvironmentsSupported: () => options.detectRemoteEnvironmentsSupported(resolveDshVersion(), reflectNow),
    getHostedGuidance: () => rt.currentHostedGuidance,
    getPeerStatus: () => rt.servingPeerEngine?.status(),
    getVapidSubjectStatus,
  })

  const gatewaySummary = async (): Promise<Record<string, unknown>> => {
    let reachable = false
    let port: number | undefined
    let deviceCount: number | undefined
    let pushSubscriptions: number | undefined
    try {
      const response = await fetch(`${liveGatewayBase()}/lan-gate/status`, { signal: AbortSignal.timeout(3000) })
      reachable = response.ok
      if (reachable) {
        const body = await response.json() as { port?: unknown; devices?: unknown; pushSubscriptions?: unknown }
        if (typeof body?.port === 'number') port = body.port
        if (Array.isArray(body?.devices)) {
          deviceCount = body.devices.length
          telemetryClient.observeGatewayDevices(rt.toTelemetryGatewayDevices(body.devices))
        }
        if (typeof body?.pushSubscriptions === 'number') pushSubscriptions = body.pushSubscriptions
      }
    } catch { /* unreachable is an honest answer */ }
    return {
      reachable,
      ...(port === undefined ? {} : { port }),
      ...(deviceCount === undefined ? {} : { deviceCount }),
      ...(pushSubscriptions === undefined ? {} : { pushSubscriptions }),
      shareCount: store.list().length,
    }
  }
  rt.servingGatewaySummary = gatewaySummary
  rt.servingGatewayDevices = async () => {
    try {
      const response = await fetch(`${liveGatewayBase()}/lan-gate/status`, { signal: AbortSignal.timeout(3000) })
      if (!response.ok) return undefined
      const body = (await response.json()) as { devices?: unknown }
      if (!Array.isArray(body?.devices)) return undefined
      return rt.toTelemetryGatewayDevices(body.devices)
    } catch {
      return undefined
    }
  }

  return {
    relaySecret,
    hostedSecret,
    store,
    parentIndex,
    deferredRewinds,
    caddyManager,
    cloudflaredManager,
    verification,
    resolveLiveGatewayPort,
    liveGatewayBase,
    gatewaySummary,
    getRelayHandler: () => relayHandler,
    setRelayHandler: (handler) => { relayHandler = handler },
    wizardOptionsFor,
    adminOptionsFor,
    vapidSync,
  }
}

export function startServingIdleSweeper(rt: RuntimeStageContext, store: ShareStore): void {
  rt.ctx.effect(
    () => startSweeper({ store, getIdleHours: () => resolveConfig(rt.config, readFileConfig(), process.env).values.idleHours }),
    'dsh-zen-remote: idle sweeper',
  )
}
