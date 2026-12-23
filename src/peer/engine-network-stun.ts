import type { Socket as DgramSocket } from 'node:dgram'

import type { PeerIdentityKeyPair } from './crypto.js'
import { egressTagForEndpoint, probeStunNatType } from './punch.js'
import type { PeerNatType, PeerPunchManager, StunProbeStatus } from './punch.js'
import { readPeerNetwork } from '../state-store.js'
import { safeNetworkInterfaces } from '../network-interfaces.js'
import type { NetworkInterfacesDict } from '../network-interfaces.js'

export type PeerStunProbeStatus = 'idle' | StunProbeStatus | 'error' | 'unavailable'

export interface StunProbeClock {
  now(): number
  setTimeout(fn: () => void, ms: number): unknown
  clearTimeout(handle: unknown): void
}

export interface StunEdgeRoute {
  origin: string
  generation: number
  stun?: unknown
}

export interface WatchedWsHandle {
  readonly localAddress?: string
  abandon(): void
}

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

export interface PeerNetworkStunDeps {
  stateFile: string
  identity: PeerIdentityKeyPair
  clock: StunProbeClock
  udpProbe?: { primaryPort: number; altPort?: number } | null
  stunProbeTimeoutMs?: number
  stunKeepFreshMs: number
  networkInterfaces?: () => NetworkInterfacesDict
  log: (line: string) => void
  onStunProbeStarted: () => void
  onStunProbeFailed: () => void
  isStopped: () => boolean
  isAuthorized: () => boolean
  isForceRelay: () => boolean
  getConnEpoch: () => number
  getNetworkId: () => string | null
  getPunch: () => PeerPunchManager | null
  isEdgeRelayEnabled: () => boolean
  getEdgeRelayGeneration: () => number | undefined
  getEdgeStunRoute: () => StunEdgeRoute | null
  onEdgeLocalEgressTag: (tag: string | null) => void
  onEdgeRefresh: () => void
  onLocalNatPredictionChanged: () => void
  onLanChangedRepunch: () => void
  hasInactiveEligiblePeer: () => boolean
}

export interface PeerNetworkStunController {
  readNetworkInterfaces(): NetworkInterfacesDict | null
  selfLanIpSignature(prefetched?: NetworkInterfacesDict): string
  syncSelfLanKey(prefetched?: NetworkInterfacesDict | null, opts?: { triggerRepunch?: boolean }): boolean
  startAddressWatch(activeWs: WatchedWsHandle, continuity: string | null, initialNets: NetworkInterfacesDict | null, isCurrentWs: () => boolean): void
  stopAddressWatch(): void
  cancelStunProbeFlight(): void
  resetLossStunCooldown(): void
  invalidateStunEpoch(): void
  runStunProbeOnce(welcomeStun: unknown, edge?: { origin: string; generation: number }, refresh?: boolean): void
  maybeRefreshStunOnTick(): void
  triggerLossStunRefresh(): void
  getNatType(): PeerNatType | null
  setNatType(next: PeerNatType | null): void
  applyNatUpdated(rawNat: unknown): void
  getStunProbeStatus(): PeerStunProbeStatus
  getStunProbeLatencyMs(): number | null
  getLastWelcomeStun(): unknown
  setLastWelcomeStun(stun: unknown): void
  getSelfLanReanchorEpoch(): number
  resetSessionState(): void
  stop(): void
}

const STUN_LOSS_REFRESH_COOLDOWN_MS = 2_500

const sameStunProbeContext = (a: StunProbeContext, b: StunProbeContext): boolean =>
  a.socket === b.socket &&
  a.connEpoch === b.connEpoch &&
  a.lanEpoch === b.lanEpoch &&
  a.edgeGeneration === b.edgeGeneration &&
  a.edgeOrigin === b.edgeOrigin &&
  a.hostname === b.hostname &&
  a.primaryPort === b.primaryPort &&
  a.altPort === b.altPort

export const parseWelcomeStun = (value: unknown): { primaryPort: number; altPort: number | null } | null => {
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

class PeerNetworkStunControllerImpl implements PeerNetworkStunController {
  private readonly deps: PeerNetworkStunDeps
  private natType: PeerNatType | null = null
  private stunProbeStatus: PeerStunProbeStatus = 'idle'
  private stunProbeLatencyMs: number | null = null
  private stunProbedAtEpoch = -1
  private nextStunRefreshAt = 0
  private nextStunKeepFreshAt = 0
  private stunProbeFlight: StunProbeFlight | null = null
  private lastLossStunProbeAt: number | null = null
  private lastWelcomeStun: unknown = null
  private addressWatch: unknown = undefined
  private selfLanReanchorEpoch = 0
  private lastSelfLanKey: string | null = null

  constructor(deps: PeerNetworkStunDeps) {
    this.deps = deps
  }

  readNetworkInterfaces = (): NetworkInterfacesDict | null =>
    safeNetworkInterfaces(this.deps.networkInterfaces)

  cancelStunProbeFlight = (): void => {
    const flight = this.stunProbeFlight
    this.stunProbeFlight = null
    flight?.controller.abort()
  }

  stopAddressWatch = (): void => {
    if (this.addressWatch !== undefined) this.deps.clock.clearTimeout(this.addressWatch)
    this.addressWatch = undefined
  }

  selfLanIpSignature = (prefetched?: NetworkInterfacesDict): string => {
    const punch = this.deps.getPunch()
    if (punch === null) return ''
    const ips = new Set<string>()
    for (const ep of punch.lanEndpoints(prefetched)) {
      const colon = ep.lastIndexOf(':')
      if (colon > 0) ips.add(ep.slice(0, colon))
    }
    return [...ips].sort().join(' ')
  }

  private resolveProbeTarget(
    welcomeStun: unknown,
    edge?: { origin: string; generation: number },
  ): { primaryPort: number; altPort: number | null } | null {
    const explicit = edge === undefined ? this.deps.udpProbe : undefined
    const probe = explicit !== undefined && explicit !== null
      ? { primaryPort: explicit.primaryPort, altPort: explicit.altPort ?? null }
      : parseWelcomeStun(welcomeStun)
    if (probe === null || probe.primaryPort < 1) {
      if (explicit === undefined) {
        if (this.natType === null) this.natType = 'unknown'
        this.stunProbeStatus = 'unavailable'
        this.stunProbeLatencyMs = null
        // A welcome with no usable STUN ports is a deployment fact, not a
        // failed probe. Advancing both refresh clocks keeps the 15s path-report
        // tick from re-entering this branch and reporting bogus failures.
        const now = this.deps.clock.now()
        const timeoutMs = this.deps.stunProbeTimeoutMs ?? 2000
        this.nextStunRefreshAt = now + Math.max(15_000, timeoutMs)
        this.nextStunKeepFreshAt = now + Math.max(this.deps.stunKeepFreshMs, timeoutMs)
        this.deps.log('peer engine: STUN probe unavailable — authorized welcome carries no usable stun ports')
      }
      return null
    }
    return probe
  }

  private isProbeStillValid(
    epoch: number,
    generation: number | undefined,
    punchManager: PeerPunchManager,
  ): boolean {
    return (
      !this.deps.isStopped() &&
      this.deps.isAuthorized() &&
      !this.deps.isForceRelay() &&
      epoch === this.deps.getConnEpoch() &&
      this.deps.getEdgeRelayGeneration() === generation &&
      this.deps.getPunch() === punchManager
    )
  }

  private handleProbeResolved(
    flight: StunProbeFlight,
    primarySocket: DgramSocket,
    hasAltPort: boolean,
    probeStartedAt: number,
    result: Awaited<ReturnType<typeof probeStunNatType>>,
  ): void {
    const { connEpoch: epoch, edgeGeneration: generation } = flight.context
    if (!this.isProbeStillValid(epoch, generation, flight.punchManager)) return
    if (this.stunProbeFlight !== flight || flight.punchManager.getPrimarySocket() !== primarySocket) {
      if (result.transportError === true) {
        if (this.stunProbeFlight === flight) {
          this.stunProbeStatus = 'error'
          this.stunProbeLatencyMs = Math.max(0, this.deps.clock.now() - probeStartedAt)
          if (this.natType === null) this.natType = 'unknown'
        }
        this.deps.onStunProbeFailed()
      }
      return
    }
    const latencyMs = Math.max(0, this.deps.clock.now() - probeStartedAt)
    const status: StunProbeStatus | 'error' = result.reflexiveEndpoint === null
      ? (result.transportError === true ? 'error' : 'timeout')
      : (hasAltPort && result.natType === 'unknown')
        ? 'partial'
        : 'ok'
    this.stunProbeStatus = status
    this.stunProbeLatencyMs = latencyMs
    if (status === 'timeout' || status === 'error') {
      this.deps.onStunProbeFailed()
    }
    const prevNat = this.natType
    if (result.natType !== 'unknown' || this.natType === null) this.natType = result.natType
    this.deps.onEdgeLocalEgressTag(egressTagForEndpoint(result.reflexiveEndpoint))
    this.deps.log(`peer engine: STUN probe → ${result.natType} (reflexive=${result.reflexiveEndpoint !== null ? 'yes' : 'no'}, status=${status}, ${latencyMs}ms)`)
    const prevCanPredict = prevNat === 'cone' || prevNat === 'public'
    const nextCanPredict = this.natType === 'cone' || this.natType === 'public'
    if (prevCanPredict !== nextCanPredict) this.deps.onLocalNatPredictionChanged()
  }

  runStunProbeOnce = (welcomeStun: unknown, edge?: { origin: string; generation: number }, refresh = false): void => {
    const punchManager = this.deps.getPunch()
    if (this.deps.isStopped() || punchManager === null || this.deps.isForceRelay()) return
    const primarySocket = punchManager.getPrimarySocket()
    if (primarySocket === null || this.deps.udpProbe === null) return
    const epoch = this.deps.getConnEpoch()
    if (edge === undefined) {
      if ((!refresh && this.stunProbedAtEpoch === epoch) || this.deps.getEdgeRelayGeneration() !== undefined) return
      this.stunProbedAtEpoch = epoch
    }
    const probe = this.resolveProbeTarget(welcomeStun, edge)
    if (probe === null) return
    const net = readPeerNetwork(this.deps.stateFile)
    if (net === undefined) return
    let hostname = '127.0.0.1'
    try {
      hostname = new URL(edge?.origin ?? net.gatewayHttpOrigin).hostname
    } catch {}
    const effectiveAltPort = probe.altPort !== null && probe.altPort > 0 ? probe.altPort : null
    const generation = edge?.generation
    const context: StunProbeContext = {
      socket: primarySocket,
      connEpoch: epoch,
      lanEpoch: this.selfLanReanchorEpoch,
      edgeGeneration: generation,
      edgeOrigin: edge?.origin ?? null,
      hostname,
      primaryPort: probe.primaryPort,
      altPort: effectiveAltPort,
    }
    if (this.stunProbeFlight !== null) {
      if (sameStunProbeContext(this.stunProbeFlight.context, context)) return
      this.cancelStunProbeFlight()
    }
    const controller = new AbortController()
    const flight: StunProbeFlight = { context, punchManager, controller }
    this.stunProbeFlight = flight
    const timeoutMs = this.deps.stunProbeTimeoutMs ?? 2000
    this.nextStunRefreshAt = this.deps.clock.now() + Math.max(15_000, timeoutMs)
    this.nextStunKeepFreshAt = this.deps.clock.now() + Math.max(this.deps.stunKeepFreshMs, timeoutMs)
    this.deps.onStunProbeStarted()
    const probeStartedAt = this.deps.clock.now()
    void probeStunNatType({
      primaryHost: hostname,
      primaryPort: probe.primaryPort,
      ...(effectiveAltPort !== null ? { altPort: effectiveAltPort } : {}),
      networkId: this.deps.getNetworkId() ?? net.networkId,
      identity: this.deps.identity,
      ...(generation === undefined ? {} : { generation }),
      // 承重墙：从打洞层自己的 socket 发探测——网关记录并广播的
      // reflexiveEndpoint 必须是 peers 真能打到的那个端口。临时探测 socket
      // 一关，反射端口就成了黑洞，同机回环与真实 cone NAT 都打不通。
      socket: primarySocket,
      timeoutMs,
      ...(this.deps.networkInterfaces !== undefined ? { interfaces: this.deps.networkInterfaces } : {}),
      signal: controller.signal,
    })
      .then((result) => this.handleProbeResolved(flight, primarySocket, effectiveAltPort !== null, probeStartedAt, result))
      .catch(() => {
        if (this.stunProbeFlight !== flight || !this.isProbeStillValid(epoch, generation, punchManager)) return
        this.stunProbeStatus = 'error'
        this.stunProbeLatencyMs = null
        this.deps.onStunProbeFailed()
        if (this.natType === null) this.natType = 'unknown'
      })
      .finally(() => {
        if (this.stunProbeFlight === flight) this.stunProbeFlight = null
      })
  }

  syncSelfLanKey = (
    prefetched?: NetworkInterfacesDict | null,
    opts: { triggerRepunch?: boolean } = {},
  ): boolean => {
    if (this.deps.getPunch() === null || prefetched === null) return false
    const nets = prefetched !== undefined ? prefetched : this.readNetworkInterfaces()
    if (nets === null) return false
    const cur = this.selfLanIpSignature(nets)
    if (this.lastSelfLanKey === null) {
      this.lastSelfLanKey = cur
      return false
    }
    if (cur === this.lastSelfLanKey) return false
    this.lastSelfLanKey = cur
    this.selfLanReanchorEpoch += 1
    this.cancelStunProbeFlight()
    this.lastLossStunProbeAt = null
    if (this.deps.isEdgeRelayEnabled() && this.deps.isAuthorized()) this.deps.onEdgeRefresh()
    if (this.deps.isAuthorized() && !this.deps.isForceRelay() && cur !== '') {
      const edge = this.deps.isEdgeRelayEnabled() ? this.deps.getEdgeStunRoute() : null
      this.runStunProbeOnce(edge === null ? this.lastWelcomeStun : edge.stun, edge ?? undefined, true)
      if (opts.triggerRepunch !== false) this.deps.onLanChangedRepunch()
    }
    return true
  }

  startAddressWatch = (
    activeWs: WatchedWsHandle,
    continuity: string | null,
    initialNets: NetworkInterfacesDict | null,
    isCurrentWs: () => boolean,
  ): void => {
    this.stopAddressWatch()
    const address = activeWs.localAddress?.replace(/^::ffff:/, '')
    const addressPresent = (nets: NetworkInterfacesDict): boolean =>
      Object.values(nets).some((interfaces) => interfaces?.some((entry) => entry.address === address))
    if (initialNets === null) {
      this.deps.log('peer engine: networkInterfaces() failed transiently; keeping gateway ws alive until readable')
    }
    if (continuity === null || address === undefined) return
    if (initialNets !== null && !addressPresent(initialNets)) return
    let readFailed = initialNets === null
    const scheduleAddressWatch = (): void => {
      const timer = this.deps.clock.setTimeout(() => {
        this.addressWatch = undefined
        if (!isCurrentWs()) return
        const nets = this.readNetworkInterfaces()
        if (nets === null) {
          if (!readFailed) {
            readFailed = true
            this.deps.log('peer engine: networkInterfaces() failed transiently; keeping gateway ws alive until readable')
          }
        } else {
          readFailed = false
          if (!addressPresent(nets)) activeWs.abandon()
          else if (this.deps.isAuthorized()) this.syncSelfLanKey(nets)
        }
        if (isCurrentWs()) scheduleAddressWatch()
      }, 500)
      ;(timer as { unref?: () => void } | undefined)?.unref?.()
      this.addressWatch = timer
    }
    scheduleAddressWatch()
  }

  maybeRefreshStunOnTick = (): void => {
    if (this.deps.isStopped() || !this.deps.isAuthorized() || this.deps.isForceRelay()) return
    const now = this.deps.clock.now()
    const needsUrgentRefresh = this.natType === null || this.natType === 'unknown' || this.deps.hasInactiveEligiblePeer()
    if (needsUrgentRefresh ? now >= this.nextStunRefreshAt : now >= this.nextStunKeepFreshAt) {
      const edge = this.deps.isEdgeRelayEnabled() ? this.deps.getEdgeStunRoute() : null
      this.runStunProbeOnce(edge === null ? this.lastWelcomeStun : edge.stun, edge ?? undefined, true)
    }
  }

  triggerLossStunRefresh = (): void => {
    if (this.deps.isStopped() || !this.deps.isAuthorized() || this.deps.isForceRelay()) return
    const now = this.deps.clock.now()
    if (this.lastLossStunProbeAt !== null && now - this.lastLossStunProbeAt < STUN_LOSS_REFRESH_COOLDOWN_MS) return
    this.lastLossStunProbeAt = now
    const edge = this.deps.isEdgeRelayEnabled() ? this.deps.getEdgeStunRoute() : null
    this.runStunProbeOnce(edge === null ? this.lastWelcomeStun : edge.stun, edge ?? undefined, true)
  }

  resetLossStunCooldown = (): void => {
    this.lastLossStunProbeAt = null
  }

  invalidateStunEpoch = (): void => {
    this.stunProbedAtEpoch = -1
  }

  getNatType = (): PeerNatType | null => this.natType

  setNatType = (next: PeerNatType | null): void => {
    this.natType = next
  }

  applyNatUpdated = (rawNat: unknown): void => {
    if (rawNat !== 'public' && rawNat !== 'cone' && rawNat !== 'symmetric') return
    const prevNat = this.natType
    this.natType = rawNat
    const prevCanPredict = prevNat === 'cone' || prevNat === 'public'
    const nextCanPredict = this.natType === 'cone' || this.natType === 'public'
    if (prevCanPredict !== nextCanPredict) this.deps.onLocalNatPredictionChanged()
  }

  getStunProbeStatus = (): PeerStunProbeStatus => this.stunProbeStatus

  getStunProbeLatencyMs = (): number | null => this.stunProbeLatencyMs

  getLastWelcomeStun = (): unknown => this.lastWelcomeStun

  setLastWelcomeStun = (stun: unknown): void => {
    this.lastWelcomeStun = stun
  }

  getSelfLanReanchorEpoch = (): number => this.selfLanReanchorEpoch

  resetSessionState = (): void => {
    this.stopAddressWatch()
    this.selfLanReanchorEpoch = 0
    this.lastSelfLanKey = null
    this.nextStunRefreshAt = 0
    this.nextStunKeepFreshAt = 0
    this.cancelStunProbeFlight()
    this.lastLossStunProbeAt = null
    this.natType = null
    this.stunProbeStatus = 'idle'
    this.stunProbeLatencyMs = null
    this.lastWelcomeStun = null
  }

  stop = (): void => {
    this.stopAddressWatch()
    this.cancelStunProbeFlight()
    this.lastLossStunProbeAt = null
  }
}

export function createPeerNetworkStunController(deps: PeerNetworkStunDeps): PeerNetworkStunController {
  return new PeerNetworkStunControllerImpl(deps)
}
