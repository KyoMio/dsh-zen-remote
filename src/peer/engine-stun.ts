import type { Socket as DgramSocket } from 'node:dgram'

import type { PeerIdentityKeyPair } from './crypto.js'
import {
  capDualStackEndpoints,
  egressTagForEndpoint,
  MAX_LAN_ENDPOINTS,
  probeStunNatType,
} from './punch.js'
import type { PeerNatType, PeerPunchManager, StunProbeStatus } from './punch.js'
import { readPeerNetwork } from '../state-store.js'
import type { NetworkInterfacesDict } from '../network-interfaces.js'
import { computeBackoffDelay } from '../timer-primitives.js'
import type {
  PeerEngineOptions,
  PeerGatewayState,
  PeerPunchCounters,
  PeerStunProbeStatus,
} from './engine.js'

interface StunProbeContext {
  socket: DgramSocket
  connEpoch: number
  lanEpoch: number
  edgeGeneration: number | undefined
  edgeOrigin: string | null
  hostname: string
  primaryPort: number
  altPort: number | null
}

interface StunProbeFlight {
  context: StunProbeContext
  punchManager: PeerPunchManager
  controller: AbortController
}

interface StunEdgeRoute {
  origin: string
  generation: number
  stun: unknown
}

export interface StunWatchSocket {
  readonly localAddress: string | undefined
  abandon(): void
}

export interface PeerStunControllerDeps {
  stateFile: string
  identity: PeerIdentityKeyPair
  clock: { now(): number; setTimeout(fn: () => void, ms: number): unknown; clearTimeout(handle: unknown): void }
  udpProbe?: { primaryPort: number; altPort?: number } | null
  stunKeepFreshMs?: number
  stunProbeTimeoutMs?: number
  networkInterfaces?: () => NetworkInterfacesDict
  readNetworkInterfaces: () => NetworkInterfacesDict | null
  getNetworkId: () => string | null
  isStopped: () => boolean
  getGatewayState: () => PeerGatewayState
  isForceRelay: () => boolean
  getConnEpoch: () => number
  getPunch: () => PeerPunchManager | null
  isEdgeRelayEnabled: () => boolean
  getEdgeGeneration: () => number | undefined
  getEdgeStunRoute: () => StunEdgeRoute | null
  refreshEdgeRelay: () => void
  setEdgeLocalEgressTag: (tag: string | null) => void
  sendControl: (message: Record<string, unknown>) => boolean
  punchCounters: PeerPunchCounters
  onLocalNatPredictabilityChanged: () => void
  onSelfLanChangedForPeers: (nets: NetworkInterfacesDict) => void
  onTelemetryError?: PeerEngineOptions['onTelemetryError']
  onTelemetryMetric?: PeerEngineOptions['onTelemetryMetric']
  log: (line: string) => void
  probeStunNatTypeImpl?: typeof probeStunNatType
}

export interface PeerStunController {
  probeOnce(welcomeStun: unknown, edge?: { origin: string; generation: number }, refresh?: boolean): void
  probeCurrentRoute(refresh?: boolean): void
  cancelFlight(): void
  resetEpoch(): void
  resetRetryBackoff(): void
  invalidateProbedEpoch(): void
  clearLossProbeCooldown(): void
  maybeProbeOnDirectLost(): void
  maybeRefreshOnTick(hasIndirectEligiblePeer: boolean): void
  syncLan(prefetched?: NetworkInterfacesDict | null, opts?: { triggerRepunch?: boolean }): boolean
  syncReportedLanEndpoints(prefetched?: NetworkInterfacesDict | null): boolean
  markReportedLanEndpoints(endpoints: readonly string[]): void
  clearReportedLanEndpoints(): void
  startAddressWatch(activeWs: StunWatchSocket | null, isCurrentWs: () => boolean, initialNets: NetworkInterfacesDict | null): void
  stopAddressWatch(): void
  getNatType(): PeerNatType | null
  applyGatewayNatUpdate(nextNat: unknown): void
  clearNatType(): void
  getSelfLanReanchorEpoch(): number
  getWelcomeStun(): unknown
  setWelcomeStun(stun: unknown): boolean
  statusSnapshot(): {
    natType: PeerNatType | null
    stunProbeStatus: PeerStunProbeStatus
    stunProbeLatencyMs: number | null
  }
  resetLanState(): void
  resetProbeState(): void
  resetSession(): void
  stop(): void
}

const STUN_KEEP_FRESH_MS = 60_000
const STUN_LOSS_REFRESH_COOLDOWN_MS = 2_500
const STUN_FAIL_BACKOFF_MS = [15_000, 30_000, 60_000, 120_000, 300_000] as const

const resolvePositiveMs = (value: unknown, fallback: number): number =>
  typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : fallback

const sameStunProbeContext = (a: StunProbeContext, b: StunProbeContext): boolean =>
  a.socket === b.socket &&
  a.connEpoch === b.connEpoch &&
  a.lanEpoch === b.lanEpoch &&
  a.edgeGeneration === b.edgeGeneration &&
  a.edgeOrigin === b.edgeOrigin &&
  a.hostname === b.hostname &&
  a.primaryPort === b.primaryPort &&
  a.altPort === b.altPort

const parseWelcomeStun = (value: unknown): { primaryPort: number; altPort: number | null } | null => {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null
  const stun = value as Record<string, unknown>
  const primaryPort = stun['primaryPort']
  if (typeof primaryPort !== 'number' || !Number.isInteger(primaryPort) || primaryPort < 1 || primaryPort > 65535) return null
  const altPort = stun['altPort']
  if (altPort !== null && (typeof altPort !== 'number' || !Number.isInteger(altPort) || altPort < 1 || altPort > 65535)) return null
  return { primaryPort, altPort }
}

export const sameWelcomeStun = (a: unknown, b: unknown): boolean => {
  const left = parseWelcomeStun(a)
  const right = parseWelcomeStun(b)
  if (left === null || right === null) return left === right
  return left.primaryPort === right.primaryPort && left.altPort === right.altPort
}

export const normalizeLanEndpoints = (endpoints: readonly string[]): string[] => {
  const deduped: string[] = []
  const seen = new Set<string>()
  for (const item of endpoints) {
    if (typeof item !== 'string') continue
    const trimmed = item.trim()
    if (trimmed.length < 1 || trimmed.length > 64 || seen.has(trimmed)) continue
    seen.add(trimmed)
    deduped.push(trimmed)
  }
  return capDualStackEndpoints(deduped, MAX_LAN_ENDPOINTS)
}

const lanEndpointsSnapshotKey = (endpoints: readonly string[]): string =>
  [...endpoints].sort().join('\n')

export function createPeerStunController(deps: PeerStunControllerDeps): PeerStunController {
  const stunKeepFreshMs = resolvePositiveMs(deps.stunKeepFreshMs, STUN_KEEP_FRESH_MS)
  const probeStun = deps.probeStunNatTypeImpl ?? probeStunNatType

  let natType: PeerNatType | null = null
  let stunProbeStatus: PeerStunProbeStatus = 'idle'
  let stunProbeLatencyMs: number | null = null
  let stunProbedAtEpoch = -1
  let nextStunRefreshAt = 0
  let nextStunKeepFreshAt = 0
  let stunFailStreak = 0
  let stunHealthState: 'init' | 'ok' | 'partial' | 'failing' = 'init'
  let stunProbeFlight: StunProbeFlight | null = null
  let lastLossStunProbeAt: number | null = null
  let addressWatch: unknown = undefined
  let selfLanReanchorEpoch = 0
  let lastSelfLanKey: string | null = null
  let lastReportedLanEndpointsKey: string | null = null
  let lastWelcomeStun: unknown = null

  const resetRetryBackoff = (): void => {
    stunFailStreak = 0
  }

  const resetEpoch = (): void => {
    stunFailStreak = 0
    stunHealthState = 'init'
  }

  const cancelFlight = (): void => {
    const flight = stunProbeFlight
    stunProbeFlight = null
    flight?.controller.abort()
  }

  const stopAddressWatch = (): void => {
    if (addressWatch !== undefined) deps.clock.clearTimeout(addressWatch)
    addressWatch = undefined
  }

  const recordStunFailure = (): void => {
    deps.punchCounters.stunFailures += 1
    stunFailStreak += 1
    const backoffMs = computeBackoffDelay(STUN_FAIL_BACKOFF_MS, stunFailStreak, {
      minMs: deps.stunProbeTimeoutMs ?? 2000,
      jitter: 'none',
    })
    const nextDue = deps.clock.now() + backoffMs
    nextStunRefreshAt = nextDue
    nextStunKeepFreshAt = Math.max(nextStunKeepFreshAt, nextDue)
    const transitionedToFailing = stunHealthState !== 'failing'
    stunHealthState = 'failing'
    if (transitionedToFailing) {
      try { deps.onTelemetryError?.({ subsystem: 'peer_punch', errorCode: 'stun_probe_failed' }) } catch {}
      try { deps.onTelemetryMetric?.({ metricKey: 'peer_stun', dimension: 'fail' }) } catch {}
    }
  }

  const selfLanIpSignature = (prefetched?: NetworkInterfacesDict): string => {
    const punch = deps.getPunch()
    if (punch === null) return ''
    const ips = new Set<string>()
    for (const ep of punch.lanEndpoints(prefetched)) {
      const colon = ep.lastIndexOf(':')
      if (colon > 0) ips.add(ep.slice(0, colon))
    }
    return [...ips].sort().join(' ')
  }

  const syncReportedLanEndpoints = (prefetched?: NetworkInterfacesDict | null): boolean => {
    const punch = deps.getPunch()
    if (deps.isStopped() || deps.getGatewayState() !== 'authorized' || punch === null) return false
    const lanEndpoints = normalizeLanEndpoints(punch.lanEndpoints(prefetched))
    const key = lanEndpointsSnapshotKey(lanEndpoints)
    if (key === lastReportedLanEndpointsKey) return false
    if (!deps.sendControl({ type: 'lan-endpoints-update', lanEndpoints })) return false
    lastReportedLanEndpointsKey = key
    return true
  }

  const markReportedLanEndpoints = (endpoints: readonly string[]): void => {
    lastReportedLanEndpointsKey = lanEndpointsSnapshotKey(endpoints)
  }

  const clearReportedLanEndpoints = (): void => {
    lastReportedLanEndpointsKey = null
  }

  const probeOnce = (welcomeStun: unknown, edge?: { origin: string; generation: number }, refresh = false): void => {
    const punchManager = deps.getPunch()
    if (deps.isStopped() || punchManager === null || deps.isForceRelay()) return
    const primarySocket = punchManager.getPrimarySocket()
    if (primarySocket === null) return
    if (deps.udpProbe === null) return
    const epoch = deps.getConnEpoch()
    if (edge === undefined) {
      if ((!refresh && stunProbedAtEpoch === epoch) || deps.getEdgeGeneration() !== undefined) return
      stunProbedAtEpoch = epoch
    }
    const generation = edge?.generation
    const explicit = edge === undefined ? deps.udpProbe : undefined
    const probe = explicit !== undefined
      ? { primaryPort: explicit.primaryPort, altPort: explicit.altPort ?? null }
      : parseWelcomeStun(welcomeStun)
    if (probe === null || probe.primaryPort < 1) {
      if (explicit === undefined) {
        if (natType === null) natType = 'unknown'
        stunProbeStatus = 'unavailable'
        stunProbeLatencyMs = null
        // A welcome with no usable STUN ports is a deployment fact, not a
        // failed probe. Advancing both refresh clocks keeps the 15s path-report
        // tick from re-entering this branch and reporting bogus failures.
        const now = deps.clock.now()
        nextStunRefreshAt = now + Math.max(15_000, deps.stunProbeTimeoutMs ?? 2000)
        nextStunKeepFreshAt = now + Math.max(stunKeepFreshMs, deps.stunProbeTimeoutMs ?? 2000)
        deps.log('peer engine: STUN probe unavailable — authorized welcome carries no usable stun ports')
      }
      return
    }
    const net = readPeerNetwork(deps.stateFile)
    if (net === undefined) return
    let hostname = '127.0.0.1'
    try {
      hostname = new URL(edge?.origin ?? net.gatewayHttpOrigin).hostname
    } catch {}
    const effectiveAltPort = probe.altPort !== null && probe.altPort > 0 ? probe.altPort : null
    const hasAltPort = effectiveAltPort !== null
    const context: StunProbeContext = {
      socket: primarySocket,
      connEpoch: epoch,
      lanEpoch: selfLanReanchorEpoch,
      edgeGeneration: generation,
      edgeOrigin: edge?.origin ?? null,
      hostname,
      primaryPort: probe.primaryPort,
      altPort: effectiveAltPort,
    }
    if (stunProbeFlight !== null) {
      if (sameStunProbeContext(stunProbeFlight.context, context)) return
      cancelFlight()
    }
    const controller = new AbortController()
    const flight: StunProbeFlight = { context, punchManager, controller }
    stunProbeFlight = flight
    nextStunRefreshAt = deps.clock.now() + Math.max(15_000, deps.stunProbeTimeoutMs ?? 2000)
    nextStunKeepFreshAt = deps.clock.now() + Math.max(stunKeepFreshMs, deps.stunProbeTimeoutMs ?? 2000)
    deps.punchCounters.stunProbes += 1
    const probeStartedAt = deps.clock.now()
    void probeStun({
      primaryHost: hostname,
      primaryPort: probe.primaryPort,
      ...(effectiveAltPort !== null ? { altPort: effectiveAltPort } : {}),
      networkId: deps.getNetworkId() ?? net.networkId,
      identity: deps.identity,
      ...(generation === undefined ? {} : { generation }),
      // 承重墙：从打洞层自己的 socket 发探测——网关记录并广播的
      // reflexiveEndpoint 必须是 peers 真能打到的那个端口。临时探测 socket
      // 一关，反射端口就成了黑洞，同机回环与真实 cone NAT 都打不通。
      socket: primarySocket,
      timeoutMs: deps.stunProbeTimeoutMs ?? 2000,
      ...(deps.networkInterfaces !== undefined ? { interfaces: deps.networkInterfaces } : {}),
      signal: controller.signal,
    })
      .then((result) => {
        if (
          deps.isStopped() ||
          deps.getGatewayState() !== 'authorized' ||
          deps.isForceRelay() ||
          epoch !== deps.getConnEpoch() ||
          deps.getEdgeGeneration() !== generation ||
          deps.getPunch() !== punchManager
        ) {
          return
        }
        if (stunProbeFlight !== flight || punchManager.getPrimarySocket() !== primarySocket) {
          if (result.transportError === true) {
            if (stunProbeFlight === flight) {
              stunProbeStatus = 'error'
              stunProbeLatencyMs = Math.max(0, deps.clock.now() - probeStartedAt)
              if (natType === null) natType = 'unknown'
            }
            recordStunFailure()
          }
          return
        }
        const latencyMs = Math.max(0, deps.clock.now() - probeStartedAt)
        const status: StunProbeStatus | 'error' = result.reflexiveEndpoint === null
          ? (result.transportError === true ? 'error' : 'timeout')
          : (hasAltPort && result.natType === 'unknown')
            ? 'partial'
            : 'ok'
        stunProbeStatus = status
        stunProbeLatencyMs = latencyMs
        if (status === 'timeout' || status === 'error') {
          recordStunFailure()
        } else {
          const prevHealth = stunHealthState
          stunFailStreak = 0
          stunHealthState = status
          nextStunRefreshAt = deps.clock.now() + Math.max(15_000, deps.stunProbeTimeoutMs ?? 2000)
          if (prevHealth !== status) {
            try { deps.onTelemetryMetric?.({ metricKey: 'peer_stun', dimension: status }) } catch {}
          }
        }
        const prevNat = natType
        if (result.natType !== 'unknown' || natType === null) natType = result.natType
        deps.setEdgeLocalEgressTag(egressTagForEndpoint(result.reflexiveEndpoint))
        deps.log(`peer engine: STUN probe → ${result.natType} (reflexive=${result.reflexiveEndpoint !== null ? 'yes' : 'no'}, status=${status}, ${latencyMs}ms)`)
        const prevCanPredict = prevNat === 'cone' || prevNat === 'public'
        const nextCanPredict = natType === 'cone' || natType === 'public'
        if (prevCanPredict !== nextCanPredict) deps.onLocalNatPredictabilityChanged()
      })
      .catch(() => {
        if (
          deps.isStopped() ||
          deps.getGatewayState() !== 'authorized' ||
          deps.isForceRelay() ||
          stunProbeFlight !== flight ||
          epoch !== deps.getConnEpoch() ||
          deps.getEdgeGeneration() !== generation ||
          deps.getPunch() !== punchManager
        ) {
          return
        }
        stunProbeStatus = 'error'
        stunProbeLatencyMs = null
        recordStunFailure()
        if (natType === null) natType = 'unknown'
      })
      .finally(() => {
        if (stunProbeFlight === flight) stunProbeFlight = null
      })
  }

  const probeCurrentRoute = (refresh = true): void => {
    const edge = deps.isEdgeRelayEnabled() ? deps.getEdgeStunRoute() : null
    probeOnce(edge === null ? lastWelcomeStun : edge.stun, edge ?? undefined, refresh)
  }

  const syncLan = (
    prefetched?: NetworkInterfacesDict | null,
    opts: { triggerRepunch?: boolean } = {},
  ): boolean => {
    if (deps.getPunch() === null) return false
    if (prefetched === null) return false
    const nets = prefetched !== undefined ? prefetched : deps.readNetworkInterfaces()
    if (nets === null) return false
    const cur = selfLanIpSignature(nets)
    if (lastSelfLanKey === null) {
      lastSelfLanKey = cur
      return false
    }
    if (cur !== lastSelfLanKey) {
      lastSelfLanKey = cur
      selfLanReanchorEpoch += 1
      cancelFlight()
      resetEpoch()
      lastLossStunProbeAt = null
      if (deps.getGatewayState() === 'authorized') {
        syncReportedLanEndpoints(nets)
      }
      if (deps.isEdgeRelayEnabled() && deps.getGatewayState() === 'authorized') deps.refreshEdgeRelay()
      if (deps.getGatewayState() === 'authorized' && !deps.isForceRelay() && cur !== '') {
        probeCurrentRoute(true)
        if (opts.triggerRepunch !== false) deps.onSelfLanChangedForPeers(nets)
      }
      return true
    }
    return false
  }

  const startAddressWatch = (
    activeWs: StunWatchSocket | null,
    isCurrentWs: () => boolean,
    initialNets: NetworkInterfacesDict | null,
  ): void => {
    stopAddressWatch()
    const address = activeWs?.localAddress?.replace(/^::ffff:/, '')
    const addressPresent = (nets: NetworkInterfacesDict): boolean =>
      Object.values(nets).some((interfaces) => interfaces?.some((entry) => entry.address === address))
    if (initialNets === null) {
      deps.log('peer engine: networkInterfaces() failed transiently; keeping gateway ws alive until readable')
    }
    if (activeWs === null || address === undefined || (initialNets !== null && !addressPresent(initialNets))) {
      return
    }
    let readFailed = initialNets === null
    const scheduleAddressWatch = (): void => {
      const timer = deps.clock.setTimeout(function tick() {
        addressWatch = undefined
        if (!isCurrentWs()) return
        const nets = deps.readNetworkInterfaces()
        if (nets === null) {
          if (!readFailed) {
            readFailed = true
            deps.log('peer engine: networkInterfaces() failed transiently; keeping gateway ws alive until readable')
          }
        } else {
          readFailed = false
          if (!addressPresent(nets)) activeWs.abandon()
          else if (deps.getGatewayState() === 'authorized') syncLan(nets)
        }
        if (isCurrentWs()) scheduleAddressWatch()
      }, 500)
      ;(timer as { unref?: () => void } | undefined)?.unref?.()
      addressWatch = timer
    }
    scheduleAddressWatch()
  }

  const maybeProbeOnDirectLost = (): void => {
    if (deps.isStopped() || deps.getGatewayState() !== 'authorized' || deps.isForceRelay()) return
    const now = deps.clock.now()
    if (lastLossStunProbeAt === null || now - lastLossStunProbeAt >= STUN_LOSS_REFRESH_COOLDOWN_MS) {
      lastLossStunProbeAt = now
      probeCurrentRoute(true)
    }
  }

  const maybeRefreshOnTick = (hasIndirectEligiblePeer: boolean): void => {
    if (deps.isStopped() || deps.getGatewayState() !== 'authorized' || deps.isForceRelay()) return
    const now = deps.clock.now()
    const needsUrgentRefresh =
      natType === null ||
      natType === 'unknown' ||
      hasIndirectEligiblePeer
    if (needsUrgentRefresh ? now >= nextStunRefreshAt : now >= nextStunKeepFreshAt) {
      probeCurrentRoute(true)
    }
  }

  const applyGatewayNatUpdate = (nextNat: unknown): void => {
    if (nextNat !== 'public' && nextNat !== 'cone' && nextNat !== 'symmetric') return
    const prevNat = natType
    natType = nextNat
    const prevCanPredict = prevNat === 'cone' || prevNat === 'public'
    const nextCanPredict = natType === 'cone' || natType === 'public'
    if (prevCanPredict !== nextCanPredict) deps.onLocalNatPredictabilityChanged()
  }

  const setWelcomeStun = (stun: unknown): boolean => {
    const changed = !sameWelcomeStun(stun, lastWelcomeStun)
    lastWelcomeStun = stun
    return changed
  }

  const resetLanState = (): void => {
    stopAddressWatch()
    selfLanReanchorEpoch = 0
    lastSelfLanKey = null
    lastReportedLanEndpointsKey = null
  }

  const resetProbeState = (): void => {
    nextStunRefreshAt = 0
    nextStunKeepFreshAt = 0
    resetEpoch()
    cancelFlight()
    lastLossStunProbeAt = null
    natType = null
    stunProbeStatus = 'idle'
    stunProbeLatencyMs = null
    lastWelcomeStun = null
  }

  const resetSession = (): void => {
    resetLanState()
    resetProbeState()
  }

  const stop = (): void => {
    stopAddressWatch()
    cancelFlight()
    lastLossStunProbeAt = null
  }

  return {
    probeOnce,
    probeCurrentRoute,
    cancelFlight,
    resetEpoch,
    resetRetryBackoff,
    invalidateProbedEpoch: () => { stunProbedAtEpoch = -1 },
    clearLossProbeCooldown: () => { lastLossStunProbeAt = null },
    maybeProbeOnDirectLost,
    maybeRefreshOnTick,
    syncLan,
    syncReportedLanEndpoints,
    markReportedLanEndpoints,
    clearReportedLanEndpoints,
    startAddressWatch,
    stopAddressWatch,
    getNatType: () => natType,
    applyGatewayNatUpdate,
    clearNatType: () => { natType = null },
    getSelfLanReanchorEpoch: () => selfLanReanchorEpoch,
    getWelcomeStun: () => lastWelcomeStun,
    setWelcomeStun,
    statusSnapshot: () => ({
      natType,
      stunProbeStatus,
      stunProbeLatencyMs,
    }),
    resetLanState,
    resetProbeState,
    resetSession,
    stop,
  }
}
