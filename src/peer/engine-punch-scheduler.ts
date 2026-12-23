import type { Socket as DgramSocket } from 'node:dgram'

import type { PeerIdentityKeyPair } from './crypto.js'
import { MAX_PUNCH_START_AFTER_MS, PeerPunchManager } from './punch.js'
import type { DirectReadyInfo, PeerNatType, PunchFallbackReason, PunchPeerInfo } from './punch.js'
import type { PeerMux } from './mux.js'
import { PeerFrameType } from './wire.js'
import { readPeerNetwork } from '../state-store.js'
import type { NetworkInterfacesDict } from '../network-interfaces.js'

export type PeerMemberState = 'eligible' | 'identity-mismatch' | 'disabled'
export type PeerMemberPath = 'lan' | 'p2p' | 'relay' | 'blocked' | 'none'
export type PeerDirectDemoteReason = 'rtt-cap' | 'path-lost' | 'peer-relay'
export type PeerDirectDemoteDetailReason = PeerDirectDemoteReason | 'arq-stalled'

export interface PeerPunchCounters {
  stunProbes: number
  stunFailures: number
  punchAttempts: number
  punchSuccesses: number
  punchFallbacks: number
  zeroCandidatePunches: number
  symmetricMismatches: number
  helloTimeouts: number
  ackTimeouts: number
  udpKeepaliveTimeouts: number
  directDemotions: {
    rttCap: number
    pathLost: number
    arqStalled: number
    peerRelay: number
  }
  directLost: number
}

export interface PeerEnginePunchTimings {
  punchIntervalMs?: number
  punchRounds?: number
  punchWindowMs?: number
  reprobeIntervalMs?: number
  reprobeInitialDelaysMs?: readonly [number, number]
  keepAliveMs?: number
  keepAliveLostFrames?: number
  fastConfirmDelayMs?: number
  pingRetryDelayMs?: number
  enableIpv6?: boolean
}

export interface PeerMemberRecord {
  nodeId: string
  publicKeyHex: string
  name: string
  state: PeerMemberState
  path: PeerMemberPath
  natType: PeerNatType | null
  mounted: boolean
  lastLanEndpoints: string[]
  lastReflexive: string | null
  portDelta: number | null | undefined
  directMode: 'lan' | 'p2p' | null
  directSmoothedRtt: number | null
  directGoodStreak: number
  directDemoted: boolean
  directDemoteReason: PeerDirectDemoteReason | null
  lastDirectDemoteReason: PeerDirectDemoteDetailReason | null
  punchCycleOpen: boolean
  directActive: boolean
  directMissedPings: number
  lastConnSeq: number | null
  reanchoredAtSelfWsEpoch: number
  continuityId: string | null
  reanchoredAtSelfLanEpoch: number
  lastArqWindow: number | null
  lastArqInitialWindow: number | null
  lastArqMinWindow: number | null
  lastArqRtoMs: number | null
  lastArqReliable: boolean | null
  pluginVersion: string | null
  peerRelayHoldUntil: number
  peerRelayDemotedAt: number
  relayHoldStep: number
  relayHoldCharged: boolean
  directPromotedAt: number
}

export interface PeerTuningConfig {
  p2pWindowMax: number
  p2pWindowInitial: number
  p2pWindowMin: number
  lanWindowMax: number
  relayWindowMax: number
  relayWindowInitial: number
  sackCoalesceFrames: number
  directStallSuspectMs: number
  relayHoldBaseMs: number
  relayHoldMaxMs: number
  directPromoteStreak: number
  directPromoteRatio: number
  wsReorderGraceMs: number
}

export const DEFAULT_PEER_TUNING: Readonly<PeerTuningConfig> = {
  p2pWindowMax: 512,
  p2pWindowInitial: 64,
  p2pWindowMin: 32,
  lanWindowMax: 512,
  relayWindowMax: 1024,
  relayWindowInitial: 256,
  sackCoalesceFrames: 8,
  directStallSuspectMs: 3500,
  relayHoldBaseMs: 30_000,
  relayHoldMaxMs: 300_000,
  directPromoteStreak: 2,
  directPromoteRatio: 0.7,
  wsReorderGraceMs: 2_000,
}

const PEER_TUNING_INT_BOUNDS: Readonly<
  Record<Exclude<keyof PeerTuningConfig, 'directPromoteRatio'>, readonly [number, number]>
> = {
  p2pWindowMax: [16, 2048],
  p2pWindowInitial: [8, 1024],
  p2pWindowMin: [8, 256],
  lanWindowMax: [32, 2048],
  relayWindowMax: [64, 2048],
  relayWindowInitial: [32, 2048],
  sackCoalesceFrames: [1, 32],
  directStallSuspectMs: [1500, 15_000],
  relayHoldBaseMs: [10_000, 120_000],
  relayHoldMaxMs: [30_000, 1_800_000],
  directPromoteStreak: [1, 10],
  wsReorderGraceMs: [500, 10_000],
}

export const parsePeerTuning = (raw: unknown): PeerTuningConfig => {
  const result: PeerTuningConfig = { ...DEFAULT_PEER_TUNING }
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return result
  const obj = raw as Record<string, unknown>
  for (const key of Object.keys(PEER_TUNING_INT_BOUNDS) as Array<Exclude<keyof PeerTuningConfig, 'directPromoteRatio'>>) {
    const [min, max] = PEER_TUNING_INT_BOUNDS[key]
    const v = obj[key]
    if (typeof v === 'number' && Number.isInteger(v)) {
      result[key] = Math.min(max, Math.max(min, v))
    }
  }
  const ratio = obj['directPromoteRatio']
  if (typeof ratio === 'number' && Number.isFinite(ratio)) {
    const clamped = Math.min(0.95, Math.max(0.5, ratio))
    result.directPromoteRatio = Math.round(clamped * 100) / 100
  }
  result.p2pWindowInitial = Math.min(result.p2pWindowInitial, result.p2pWindowMax)
  result.p2pWindowMin = Math.min(result.p2pWindowMin, result.p2pWindowInitial)
  result.relayWindowInitial = Math.min(result.relayWindowInitial, result.relayWindowMax)
  result.relayHoldMaxMs = Math.max(result.relayHoldMaxMs, result.relayHoldBaseMs)
  return result
}

export interface ArqTransportProfile {
  windowSize: number
  initialWindowSize?: number
  minWindowSize?: number
  rtoMs: number
  rtoMaxMs?: number
  pacing?: boolean
  reliableTransport?: boolean
}

export const arqProfileForPath = (
  mode: 'lan' | 'p2p' | 'relay',
  smoothedRttMs: number | null,
  tuning: PeerTuningConfig = DEFAULT_PEER_TUNING,
): ArqTransportProfile => {
  if (mode === 'relay') {
    return {
      windowSize: tuning.relayWindowMax,
      initialWindowSize: tuning.relayWindowInitial,
      minWindowSize: Math.min(64, tuning.relayWindowInitial),
      rtoMs: 3000,
      rtoMaxMs: 8000,
      pacing: false,
      reliableTransport: true,
    }
  }
  if (mode !== 'p2p') {
    return {
      windowSize: tuning.lanWindowMax,
      rtoMs: 120,
      rtoMaxMs: 1000,
      pacing: false,
      reliableTransport: false,
    }
  }
  const rtt = smoothedRttMs ?? 50
  const rtoMs = Math.min(1000, Math.max(120, Math.ceil(rtt * 2 + 50)))
  return {
    windowSize: tuning.p2pWindowMax,
    initialWindowSize: tuning.p2pWindowInitial,
    minWindowSize: tuning.p2pWindowMin,
    rtoMs,
    rtoMaxMs: 1000,
    pacing: true,
    reliableTransport: false,
  }
}

export const createEmptyPunchCounters = (): PeerPunchCounters => ({
  stunProbes: 0,
  stunFailures: 0,
  punchAttempts: 0,
  punchSuccesses: 0,
  punchFallbacks: 0,
  zeroCandidatePunches: 0,
  symmetricMismatches: 0,
  helloTimeouts: 0,
  ackTimeouts: 0,
  udpKeepaliveTimeouts: 0,
  directDemotions: {
    rttCap: 0,
    pathLost: 0,
    arqStalled: 0,
    peerRelay: 0,
  },
  directLost: 0,
})

export const parseStartAfterMs = (value: unknown): number => {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return 0
  return Math.min(Math.round(value), MAX_PUNCH_START_AFTER_MS)
}

export const canonicalEndpoints = (lan: string[], reflexive: string | null): string => {
  const set = new Set<string>()
  for (const ep of lan) if (typeof ep === 'string' && ep !== '') set.add(ep)
  if (typeof reflexive === 'string' && reflexive !== '') set.add(reflexive)
  return [...set].sort().join(' ')
}

export const hasRemovedOrReplacedEndpoint = (
  oldLan: string[],
  oldReflexive: string | null,
  newLan: string[],
  newReflexive: string | null,
): boolean => {
  const nextSet = new Set<string>()
  for (const ep of newLan) if (typeof ep === 'string' && ep !== '') nextSet.add(ep)
  if (typeof newReflexive === 'string' && newReflexive !== '') nextSet.add(newReflexive)
  for (const ep of oldLan) {
    if (typeof ep === 'string' && ep !== '' && !nextSet.has(ep)) return true
  }
  if (typeof oldReflexive === 'string' && oldReflexive !== '' && !nextSet.has(oldReflexive)) return true
  return false
}

export const parsePeerNatType = (raw: unknown): PeerNatType | null | undefined => {
  if (raw === undefined) return undefined
  if (raw === null) return null
  return raw === 'public' || raw === 'cone' || raw === 'symmetric' || raw === 'unknown' ? raw : null
}

export const parsePortDelta = (raw: unknown): number | null | undefined => {
  if (raw === undefined) return undefined
  if (raw === null) return null
  if (typeof raw === 'number' && Number.isSafeInteger(raw) && raw !== 0 && Math.abs(raw) <= 65534) {
    return raw
  }
  return null
}

const DIRECT_EWMA_ALPHA = 0.3
const DIRECT_STABLE_RESET_MS = 120_000

export interface PunchSchedulerClock {
  now(): number
  setTimeout(fn: () => void, ms: number): unknown
  clearTimeout(handle: unknown): void
}

export interface PeerPunchSchedulerDeps {
  stateFile: string
  identity: PeerIdentityKeyPair
  clock: PunchSchedulerClock
  udpSocket?: DgramSocket
  punchTimings?: PeerEnginePunchTimings
  networkInterfaces?: () => NetworkInterfacesDict
  directMaxRttMs?: () => number
  members: Map<string, PeerMemberRecord>
  punchCounters: PeerPunchCounters
  log: (line: string) => void
  onTelemetryError?: (ev: {
    subsystem: 'peer_punch'
    errorCode:
      | 'punch_zero_candidates'
      | 'punch_symmetric_mismatch'
      | 'punch_hello_timeout'
      | 'punch_ack_timeout'
      | 'udp_keepalive_timeout'
      | 'direct_demoted_rtt'
      | 'direct_demoted_path_lost'
      | 'direct_demoted_arq_stalled'
      | 'direct_lost'
  }) => void
  isStopped: () => boolean
  isAuthorized: () => boolean
  isForceRelay: () => boolean
  getConnEpoch: () => number
  getLocalNatType: () => PeerNatType | null
  getCapFromGateway: () => number | null
  getMux: () => PeerMux | null
  schedulePathReport: () => void
  onDirectLostRefreshStun: () => void
  onSocketRecoveredRefreshStun: () => void
  cancelStunProbeFlight: () => void
  resetLossStunCooldown: () => void
}

export interface PeerPunchScheduler {
  getPunch(): PeerPunchManager | null
  buildPunch(): PeerPunchManager | null
  closePunch(): void
  directCap(): number
  getActivePeerTuning(): PeerTuningConfig
  resetPeerTuning(): void
  applyGatewayPeerTuning(raw: unknown): void
  applyArqProfile(member: PeerMemberRecord, mode: 'lan' | 'p2p' | 'relay', force?: boolean): void
  buildPunchPeerInfo(member: PeerMemberRecord, resetWindow?: boolean): PunchPeerInfo
  refreshSymmetricPeersForLocalNat(): void
  repunchEligiblePeers(opts?: { resetHold?: boolean; logPunch?: boolean; excludeNodeId?: string }): void
  resetPeerForReanchor(member: PeerMemberRecord, reason: string, resetMux: boolean): void
  switchAllPeersToRelay(): void
  clearPendingPunchTimer(nodeId: string, releaseHold?: boolean): void
  clearAllPendingPunchTimers(): void
  scheduleDelayedPunch(
    peerId: string,
    publicKeyHex: string,
    reflexiveEndpoint: string | null,
    delayMs: number,
    onReady: () => void,
  ): void
  demoteDirect(
    member: PeerMemberRecord,
    reason: PeerDirectDemoteReason,
    why: string,
    detailReason?: PeerDirectDemoteDetailReason,
    keepaliveTimeout?: boolean,
  ): void
  handleDirectStalled(peerNodeId: string): void
  handlePeerRelayDemoted(peerNodeId: string): void
  currentPathRttMs(member: PeerMemberRecord): number | null
  currentPeerPaths(): Array<{ peerNodeId: string; path: string; rttMs: number | null }>
}

class PeerPunchSchedulerImpl implements PeerPunchScheduler {
  private readonly deps: PeerPunchSchedulerDeps
  private punch: PeerPunchManager | null = null
  private activePeerTuning: PeerTuningConfig = { ...DEFAULT_PEER_TUNING }
  private readonly pendingPunchTimers = new Map<string, unknown>()

  constructor(deps: PeerPunchSchedulerDeps) {
    this.deps = deps
  }

  getPunch = (): PeerPunchManager | null => this.punch

  closePunch = (): void => {
    this.punch?.close()
    this.punch = null
  }

  getActivePeerTuning = (): PeerTuningConfig => this.activePeerTuning

  resetPeerTuning = (): void => {
    this.activePeerTuning = { ...DEFAULT_PEER_TUNING }
  }

  clearPendingPunchTimer = (nodeId: string, releaseHold = true): void => {
    const timer = this.pendingPunchTimers.get(nodeId)
    if (timer !== undefined) {
      this.deps.clock.clearTimeout(timer)
      this.pendingPunchTimers.delete(nodeId)
      if (releaseHold) this.punch?.releaseDelayedCoordinateHold(nodeId)
    }
  }

  clearAllPendingPunchTimers = (): void => {
    if (this.pendingPunchTimers.size === 0) return
    const entries = [...this.pendingPunchTimers.entries()]
    this.pendingPunchTimers.clear()
    for (const [nodeId, timer] of entries) {
      this.deps.clock.clearTimeout(timer)
      if (!this.deps.isStopped()) this.punch?.releaseDelayedCoordinateHold(nodeId)
    }
  }

  directCap = (): number => {
    const capFromGateway = this.deps.getCapFromGateway()
    if (capFromGateway !== null) return capFromGateway
    const raw = this.deps.directMaxRttMs?.()
    return typeof raw === 'number' && Number.isSafeInteger(raw) && raw >= 0 && raw <= 10_000 ? raw : 300
  }

  applyArqProfile = (member: PeerMemberRecord, mode: 'lan' | 'p2p' | 'relay', force = false): void => {
    const mux = this.deps.getMux()
    if (mux === null) return
    const profile = arqProfileForPath(mode, member.directSmoothedRtt, this.activePeerTuning)
    const initialWindow = profile.initialWindowSize ?? null
    const minWindow = profile.minWindowSize ?? null
    const reliable = profile.reliableTransport ?? false
    if (
      !force
      && member.lastArqWindow === profile.windowSize
      && member.lastArqInitialWindow === initialWindow
      && member.lastArqMinWindow === minWindow
      && member.lastArqReliable === reliable
      && member.lastArqRtoMs !== null
      && Math.abs(profile.rtoMs - member.lastArqRtoMs) < 25
    ) {
      return
    }
    member.lastArqWindow = profile.windowSize
    member.lastArqInitialWindow = initialWindow
    member.lastArqMinWindow = minWindow
    member.lastArqRtoMs = profile.rtoMs
    member.lastArqReliable = reliable
    mux.setPeerTransportProfile(member.nodeId, profile)
  }

  applyGatewayPeerTuning = (raw: unknown): void => {
    const next = parsePeerTuning(raw)
    const changed = (Object.keys(DEFAULT_PEER_TUNING) as Array<keyof PeerTuningConfig>).some(
      (k) => this.activePeerTuning[k] !== next[k],
    )
    this.activePeerTuning = next
    this.deps.getMux()?.setPeerTuning({
      wsReorderGraceMs: next.wsReorderGraceMs,
      sackCoalesceFrames: next.sackCoalesceFrames,
      stallSuspectMs: next.directStallSuspectMs,
    })
    if (!changed) return
    for (const member of this.deps.members.values()) {
      if (member.state !== 'eligible') continue
      const activeMode: 'lan' | 'p2p' | 'relay' =
        member.directActive && member.directMode !== null ? member.directMode : 'relay'
      this.applyArqProfile(member, activeMode, true)
    }
  }

  buildPunchPeerInfo = (member: PeerMemberRecord, resetWindow = false): PunchPeerInfo => {
    const localNat = this.deps.getLocalNatType()
    return {
      peerNodeId: member.nodeId,
      peerPublicKeyHex: member.publicKeyHex,
      lanEndpoints: member.lastLanEndpoints,
      ...(member.lastReflexive !== null ? { reflexiveEndpoint: member.lastReflexive } : {}),
      ...(localNat !== null ? { localNatType: localNat } : {}),
      ...(member.natType !== null ? { peerNatType: member.natType } : {}),
      ...(member.portDelta !== undefined ? { peerPortDelta: member.portDelta } : {}),
      ...(resetWindow ? { resetWindow: true } : {}),
    }
  }

  refreshSymmetricPeersForLocalNat = (): void => {
    if (this.deps.isStopped() || this.deps.isForceRelay() || this.punch === null) return
    const localNat = this.deps.getLocalNatType()
    const predictsPorts = localNat === 'cone' || localNat === 'public'
    for (const member of this.deps.members.values()) {
      if (member.state !== 'eligible' || member.directActive) continue
      if (member.natType !== 'symmetric' || member.lastReflexive === null) continue
      if (!predictsPorts && this.punch.peerState(member.nodeId)?.state !== 'punching') continue
      try {
        this.punch.beginPunch(this.buildPunchPeerInfo(member))
      } catch {
      }
    }
  }

  repunchEligiblePeers = (opts: { resetHold?: boolean; logPunch?: boolean; excludeNodeId?: string } = {}): void => {
    if (this.deps.isStopped() || this.deps.isForceRelay() || !this.deps.isAuthorized() || this.punch === null) return
    for (const member of this.deps.members.values()) {
      if (member.state !== 'eligible') continue
      if (opts.excludeNodeId !== undefined && member.nodeId === opts.excludeNodeId) continue
      if (opts.resetHold === true) {
        member.peerRelayHoldUntil = 0
        member.relayHoldStep = 0
        member.relayHoldCharged = false
        member.directGoodStreak = 0
      }
      if (member.directActive) {
        try { this.punch.probeDirectPeer(member.nodeId) } catch {}
        continue
      }
      if (member.lastLanEndpoints.length === 0 && member.lastReflexive === null) continue
      try {
        this.punch.beginPunch(this.buildPunchPeerInfo(member))
        if (opts.logPunch === true) {
          this.deps.log(`peer engine: beginPunch(${member.nodeId}) candidates=${member.lastLanEndpoints.length + (member.lastReflexive !== null ? 1 : 0)} ours=${this.punch.lanEndpoints().length}`)
        }
      } catch {}
    }
  }

  resetPeerForReanchor = (member: PeerMemberRecord, reason: string, resetMux: boolean): void => {
    const mux = this.deps.getMux()
    this.punch?.dropPeer(member.nodeId)
    if (resetMux) mux?.resetSession(member.nodeId)
    member.path = 'relay'
    member.directMode = null
    member.directSmoothedRtt = null
    member.directGoodStreak = 0
    member.directDemoted = false
    member.directDemoteReason = null
    member.directActive = false
    member.directMissedPings = 0
    member.lastArqWindow = null
    member.lastArqInitialWindow = null
    member.lastArqMinWindow = null
    member.lastArqRtoMs = null
    member.lastArqReliable = null
    member.peerRelayHoldUntil = 0
    member.relayHoldStep = 0
    member.relayHoldCharged = false
    member.directPromotedAt = 0
    if (resetMux) {
      mux?.enableRelayPath(member.nodeId)
    } else {
      this.applyArqProfile(member, 'relay', true)
      mux?.setRelayPath(member.nodeId, false)
    }
    this.deps.log(`peer engine: re-anchored ${member.nodeId} (${reason})`)
    this.deps.schedulePathReport()
  }

  switchAllPeersToRelay = (): void => {
    const mux = this.deps.getMux()
    this.clearAllPendingPunchTimers()
    this.deps.cancelStunProbeFlight()
    this.deps.resetLossStunCooldown()
    for (const member of this.deps.members.values()) {
      if (member.state !== 'eligible') continue
      this.punch?.dropPeer(member.nodeId)
      this.applyArqProfile(member, 'relay', true)
      mux?.setRelayPath(member.nodeId, false)
      member.path = 'relay'
      member.directActive = false
      member.directMode = null
      member.directSmoothedRtt = null
      member.directGoodStreak = 0
      member.directMissedPings = 0
      member.directDemoted = false
      member.directDemoteReason = null
      member.peerRelayHoldUntil = 0
      member.relayHoldStep = 0
      member.relayHoldCharged = false
      member.directPromotedAt = 0
    }
    this.deps.log('peer engine: gateway enabled forceRelay — switching all peers to relay')
    this.deps.schedulePathReport()
  }

  private armRelayHold(member: PeerMemberRecord): void {
    if (member.relayHoldCharged) return
    const now = this.deps.clock.now()
    if (member.directActive && member.directPromotedAt > 0 && now - member.directPromotedAt >= DIRECT_STABLE_RESET_MS) {
      member.relayHoldStep = 0
    }
    const holdMs = Math.min(this.activePeerTuning.relayHoldMaxMs, this.activePeerTuning.relayHoldBaseMs * (2 ** member.relayHoldStep))
    member.peerRelayHoldUntil = Math.max(member.peerRelayHoldUntil, now + holdMs)
    member.relayHoldStep = Math.min(member.relayHoldStep + 1, 4)
    member.relayHoldCharged = true
    member.directPromotedAt = 0
  }

  private promoteDirect(member: PeerMemberRecord): void {
    const mux = this.deps.getMux()
    if (mux === null || this.punch === null) return
    const mode = member.directMode ?? 'p2p'
    this.applyArqProfile(member, mode, true)
    const sender = this.punch.frameSenderFor(member.nodeId)
    mux.setDirectPath(member.nodeId, sender)
    try {
      sender(PeerFrameType.ACK, 0, Buffer.alloc(0), 0)
    } catch {
    }
    member.path = mode
    member.directActive = true
    member.directPromotedAt = this.deps.clock.now()
    member.relayHoldCharged = false
    member.directDemoted = false
    member.directDemoteReason = null
    member.directGoodStreak = 0
    this.deps.log(`peer engine: direct ${member.nodeId} rtt ok — switching to ${member.path}`)
    this.deps.schedulePathReport()
  }

  private reportDirectDrop(
    member: PeerMemberRecord,
    errorCode:
      | 'udp_keepalive_timeout'
      | 'direct_lost'
      | 'direct_demoted_rtt'
      | 'direct_demoted_path_lost'
      | 'direct_demoted_arq_stalled',
  ): void {
    if (!member.directActive) return
    try { this.deps.onTelemetryError?.({ subsystem: 'peer_punch', errorCode }) } catch {}
  }

  demoteDirect = (
    member: PeerMemberRecord,
    reason: PeerDirectDemoteReason,
    why: string,
    detailReason?: PeerDirectDemoteDetailReason,
    keepaliveTimeout = false,
  ): void => {
    const effectiveDetail: PeerDirectDemoteDetailReason = detailReason ?? reason
    if (effectiveDetail === 'rtt-cap') {
      this.deps.punchCounters.directDemotions.rttCap += 1
      this.reportDirectDrop(member, 'direct_demoted_rtt')
    } else if (effectiveDetail === 'arq-stalled') {
      this.deps.punchCounters.directDemotions.arqStalled += 1
      this.reportDirectDrop(member, 'direct_demoted_arq_stalled')
    } else if (effectiveDetail === 'path-lost') {
      this.deps.punchCounters.directDemotions.pathLost += 1
      this.reportDirectDrop(member, keepaliveTimeout ? 'udp_keepalive_timeout' : 'direct_demoted_path_lost')
    } else {
      this.deps.punchCounters.directDemotions.peerRelay += 1
    }
    this.armRelayHold(member)
    this.applyArqProfile(member, 'relay', true)
    this.deps.getMux()?.setRelayPath(member.nodeId, true)
    member.path = 'relay'
    member.directActive = false
    member.directDemoted = true
    member.directDemoteReason = reason
    member.lastDirectDemoteReason = effectiveDetail
    member.directGoodStreak = 0
    this.deps.log(`peer engine: direct ${member.nodeId} ${why} — relaying`)
    this.deps.schedulePathReport()
  }

  private onDirectReady = (nodeId: string, info: DirectReadyInfo): void => {
    this.deps.log(`peer engine: direct ready ${nodeId} via ${info.mode} ${info.endpoint} rtt=${info.rttMs}`)
    const member = this.deps.members.get(nodeId)
    if (member === undefined) return
    if (member.punchCycleOpen) {
      member.punchCycleOpen = false
      this.deps.punchCounters.punchSuccesses += 1
    }
    const mux = this.deps.getMux()
    if (this.deps.isForceRelay()) {
      this.punch?.dropPeer(nodeId)
      member.path = 'relay'
      member.directActive = false
      member.directMode = null
      member.directPromotedAt = 0
      this.applyArqProfile(member, 'relay', true)
      mux?.enableRelayPath(nodeId)
      this.deps.schedulePathReport()
      return
    }
    member.directMode = info.mode
    member.directSmoothedRtt = null
    member.directGoodStreak = 0
    member.directDemoted = false
    member.directDemoteReason = null
    member.directActive = false
    member.directMissedPings = 0
    member.lastArqWindow = null
    member.lastArqInitialWindow = null
    member.lastArqMinWindow = null
    member.lastArqRtoMs = null
    member.lastArqReliable = null
    member.directPromotedAt = 0
    if (this.deps.clock.now() >= member.peerRelayHoldUntil && this.directCap() <= 0) {
      member.path = info.mode
      member.directActive = true
      member.directPromotedAt = this.deps.clock.now()
      member.relayHoldCharged = false
      this.applyArqProfile(member, info.mode, true)
      if (mux !== null && this.punch !== null) {
        mux.setDirectPath(nodeId, this.punch.frameSenderFor(nodeId))
      }
    } else {
      member.path = 'relay'
      this.applyArqProfile(member, 'relay', true)
      mux?.enableRelayPath(nodeId)
    }
    this.deps.schedulePathReport()
  }

  private onPunchFallback = (nodeId: string, reason: PunchFallbackReason = 'hello-timeout'): void => {
    const member = this.deps.members.get(nodeId)
    if (member !== undefined) member.punchCycleOpen = false
    this.deps.punchCounters.punchFallbacks += 1
    let errorCode:
      | 'punch_zero_candidates'
      | 'punch_symmetric_mismatch'
      | 'punch_hello_timeout'
      | 'punch_ack_timeout'
    if (reason === 'zero-candidates') {
      this.deps.punchCounters.zeroCandidatePunches += 1
      errorCode = 'punch_zero_candidates'
    } else if (reason === 'ack-timeout') {
      this.deps.punchCounters.ackTimeouts += 1
      errorCode = 'punch_ack_timeout'
    } else if (this.deps.getLocalNatType() === 'symmetric' && member?.natType === 'symmetric') {
      this.deps.punchCounters.symmetricMismatches += 1
      errorCode = 'punch_symmetric_mismatch'
    } else {
      this.deps.punchCounters.helloTimeouts += 1
      errorCode = 'punch_hello_timeout'
    }
    this.deps.log(`peer engine: punch fallback ${nodeId} (window expired) reason=${errorCode}`)
    try { this.deps.onTelemetryError?.({ subsystem: 'peer_punch', errorCode }) } catch {}
    if (member === undefined) return
    member.path = 'relay'
    this.applyArqProfile(member, 'relay', true)
    this.deps.getMux()?.enableRelayPath(nodeId)
    this.deps.schedulePathReport()
  }

  private onPingUnanswered = (nodeId: string): void => {
    const member = this.deps.members.get(nodeId.toLowerCase())
    if (member === undefined || member.state !== 'eligible') return
    member.directMissedPings += 1
    if (member.directMissedPings < 2) return
    if (member.directActive) {
      this.deps.punchCounters.udpKeepaliveTimeouts += 1
      this.demoteDirect(member, 'path-lost', 'keepalive unanswered ×2', 'path-lost', true)
    } else {
      member.directGoodStreak = 0
    }
  }

  private onRttSample = (nodeId: string, rtt: number): void => {
    if (this.deps.isForceRelay()) return
    const member = this.deps.members.get(nodeId.toLowerCase())
    if (member === undefined || member.state !== 'eligible') return
    member.directMissedPings = 0
    const cap = this.directCap()
    const busy = member.directActive && (this.deps.getMux()?.hasActiveTraffic(member.nodeId) ?? false)
    if (member.directActive && busy && cap > 0 && rtt > cap) {
      if (member.directPromotedAt > 0 && this.deps.clock.now() - member.directPromotedAt >= DIRECT_STABLE_RESET_MS) {
        member.relayHoldStep = 0
      }
      return
    }
    const prevSmoothed = member.directSmoothedRtt
    member.directSmoothedRtt =
      prevSmoothed === null ? rtt : prevSmoothed * (1 - DIRECT_EWMA_ALPHA) + rtt * DIRECT_EWMA_ALPHA
    if (member.directActive) {
      if (member.directPromotedAt > 0 && this.deps.clock.now() - member.directPromotedAt >= DIRECT_STABLE_RESET_MS) {
        member.relayHoldStep = 0
      }
      if (cap > 0 && rtt > cap && prevSmoothed !== null && prevSmoothed > cap) {
        this.demoteDirect(member, 'rtt-cap', `rtt ${rtt}ms over cap ${cap}ms`)
        return
      }
      if (member.directMode === 'p2p') this.applyArqProfile(member, 'p2p', false)
      return
    }
    if (this.deps.clock.now() < member.peerRelayHoldUntil) {
      member.directGoodStreak = 0
      return
    }
    if (cap <= 0) {
      this.promoteDirect(member)
      return
    }
    if (rtt <= cap * this.activePeerTuning.directPromoteRatio) {
      member.directGoodStreak += 1
      if (member.directGoodStreak >= this.activePeerTuning.directPromoteStreak) {
        this.promoteDirect(member)
      } else {
        this.punch?.triggerFastProbe(member.nodeId, false)
      }
      return
    }
    member.directGoodStreak = 0
    if (!member.directDemoted && rtt > cap) {
      member.directDemoted = true
      member.directDemoteReason = 'rtt-cap'
      member.lastDirectDemoteReason = 'rtt-cap'
      member.path = 'relay'
      this.deps.punchCounters.directDemotions.rttCap += 1
      this.reportDirectDrop(member, 'direct_demoted_rtt')
      this.deps.log(`peer engine: direct ${member.nodeId} rtt ${rtt}ms over cap ${cap}ms — relaying`)
      this.deps.schedulePathReport()
    }
  }

  private onDirectLost = (nodeId: string): void => {
    const member = this.deps.members.get(nodeId)
    if (member === undefined) return
    this.deps.log(`peer engine: direct lost ${nodeId} — relaying`)
    this.deps.punchCounters.directLost += 1
    this.reportDirectDrop(member, 'direct_lost')
    this.armRelayHold(member)
    member.path = 'relay'
    this.applyArqProfile(member, 'relay', true)
    this.deps.getMux()?.setRelayPath(nodeId, true)
    if (!(member.directDemoted && member.lastDirectDemoteReason !== null)) {
      member.lastDirectDemoteReason = member.directDemoteReason ?? 'path-lost'
    }
    member.directMode = null
    member.directSmoothedRtt = null
    member.directGoodStreak = 0
    member.directDemoted = false
    member.directDemoteReason = null
    member.directActive = false
    member.directMissedPings = 0
    this.deps.schedulePathReport()
    this.deps.onDirectLostRefreshStun()
  }

  private onSocketRecovered = (family: 4 | 6): void => {
    this.deps.cancelStunProbeFlight()
    this.deps.resetLossStunCooldown()
    if (this.deps.isStopped() || this.deps.isForceRelay() || !this.deps.isAuthorized()) return
    this.deps.log(`peer engine: udp${family} socket recovered — refreshing STUN and re-punching eligible peers`)
    this.deps.onSocketRecoveredRefreshStun()
    this.repunchEligiblePeers()
  }

  private resolveInjectedSocket(): DgramSocket | undefined {
    if (this.deps.udpSocket === undefined) return undefined
    let bound = true
    try {
      bound = this.deps.udpSocket.address().port > 0
    } catch {
      bound = false
    }
    if (bound) return this.deps.udpSocket
    try {
      this.deps.udpSocket.bind({ port: 0, address: '0.0.0.0' }, () => {})
      return this.deps.udpSocket
    } catch {
      return undefined
    }
  }

  buildPunch = (): PeerPunchManager | null => {
    if (this.deps.isStopped()) return null
    if (this.punch !== null) return this.punch
    const net = readPeerNetwork(this.deps.stateFile)
    if (net === undefined) return null
    const injectedSocket = this.resolveInjectedSocket()
    const fastConfirmDelayMs = this.deps.punchTimings?.fastConfirmDelayMs ?? 200
    const keepAliveMs = this.deps.punchTimings?.keepAliveMs ?? 5_000
    this.punch = new PeerPunchManager({
      networkId: net.networkId,
      identity: this.deps.identity,
      ...(injectedSocket !== undefined ? { socket: injectedSocket } : { bindHost: '0.0.0.0' }),
      enableIpv6: this.deps.punchTimings?.enableIpv6 ?? true,
      clock: this.deps.clock,
      reprobeInitialDelaysMs: [3_000, 8_000],
      reprobeIntervalMs: 25_000,
      fastConfirmDelayMs,
      ...(this.deps.punchTimings?.pingRetryDelayMs === undefined && fastConfirmDelayMs > 0
        ? { pingRetryDelayMs: Math.min(1_500, Math.floor(keepAliveMs * 0.4)) }
        : {}),
      ...(this.deps.punchTimings ?? {}),
      ...(this.deps.networkInterfaces !== undefined ? { interfaces: this.deps.networkInterfaces } : {}),
      onDirectReady: this.onDirectReady,
      onPunchFallback: this.onPunchFallback,
      onPunchAttempt: (peerNodeId) => {
        const member = this.deps.members.get(peerNodeId)
        if (member !== undefined) member.punchCycleOpen = true
        this.deps.punchCounters.punchAttempts += 1
      },
      onDirectLost: this.onDirectLost,
      onRttSample: this.onRttSample,
      onPingUnanswered: this.onPingUnanswered,
      onSocketRecovered: this.onSocketRecovered,
      onEncryptedFrame: (header, plaintext) => {
        const m = this.deps.members.get(header.srcNodeId.toLowerCase())
        this.deps.getMux()?.handleOpenedFrame(header, plaintext)
        if (m === undefined || this.deps.isForceRelay()) return
        const now = this.deps.clock.now()
        if (
          !m.directActive &&
          m.directDemoteReason === 'peer-relay' &&
          header.frameType === PeerFrameType.ACK &&
          header.streamId === 0 &&
          now - m.peerRelayDemotedAt >= 2_000
        ) {
          m.peerRelayHoldUntil = 0
          m.relayHoldCharged = false
        }
        const cap = this.directCap()
        if (
          !m.directActive &&
          now >= m.peerRelayHoldUntil &&
          (cap <= 0 || m.directSmoothedRtt === null || m.directSmoothedRtt <= cap * this.activePeerTuning.directPromoteRatio)
        ) {
          this.punch?.triggerFastProbe(m.nodeId, true)
        }
      },
    })
    return this.punch
  }

  scheduleDelayedPunch = (
    peerId: string,
    publicKeyHex: string,
    reflexiveEndpoint: string | null,
    delayMs: number,
    onReady: () => void,
  ): void => {
    this.clearPendingPunchTimer(peerId, false)
    if (delayMs === 0) {
      this.punch?.releaseDelayedCoordinateHold(peerId)
      onReady()
      return
    }
    const scheduledEpoch = this.deps.getConnEpoch()
    const timer = this.deps.clock.setTimeout(() => {
      this.pendingPunchTimers.delete(peerId)
      if (this.deps.isStopped() || this.deps.isForceRelay() || !this.deps.isAuthorized() || scheduledEpoch !== this.deps.getConnEpoch()) {
        if (!this.deps.isStopped()) this.punch?.releaseDelayedCoordinateHold(peerId)
        return
      }
      onReady()
    }, delayMs)
    ;(timer as { unref?: () => void } | undefined)?.unref?.()
    this.pendingPunchTimers.set(peerId, timer)
    const member = this.deps.members.get(peerId)
    const reflexiveArrived = member !== undefined &&
      member.lastReflexive === null &&
      typeof reflexiveEndpoint === 'string' &&
      reflexiveEndpoint !== ''
    const held = this.punch?.holdPunchWindowForDelayedCoordinate(
      peerId,
      publicKeyHex,
      reflexiveEndpoint,
      delayMs,
      reflexiveArrived,
    ) === true
    if (!held) this.punch?.releaseDelayedCoordinateHold(peerId)
  }

  handleDirectStalled = (peerNodeId: string): void => {
    if (this.deps.isStopped()) return
    const m = this.deps.members.get(peerNodeId.toLowerCase())
    if (m !== undefined && m.state === 'eligible' && m.directActive) {
      this.demoteDirect(m, 'path-lost', 'direct arq stalled', 'arq-stalled')
    }
  }

  handlePeerRelayDemoted = (peerNodeId: string): void => {
    if (this.deps.isStopped()) return
    const member = this.deps.members.get(peerNodeId.toLowerCase())
    if (member === undefined) return
    this.armRelayHold(member)
    member.peerRelayDemotedAt = this.deps.clock.now()
    member.path = 'relay'
    member.directActive = false
    member.directDemoted = true
    member.directDemoteReason = 'peer-relay'
    member.lastDirectDemoteReason = 'peer-relay'
    member.directGoodStreak = 0
    this.deps.punchCounters.directDemotions.peerRelay += 1
    this.applyArqProfile(member, 'relay', true)
    this.deps.schedulePathReport()
    this.deps.log(`peer engine: peer ${member.nodeId} demoted to relay — syncing local path`)
  }

  currentPathRttMs = (member: PeerMemberRecord): number | null => {
    if (member.state !== 'eligible') return null
    if (member.path !== 'lan' && member.path !== 'p2p') return null
    return this.punch?.sessionRttMs(member.nodeId) ?? null
  }

  currentPeerPaths = (): Array<{ peerNodeId: string; path: string; rttMs: number | null }> => {
    const out: Array<{ peerNodeId: string; path: string; rttMs: number | null }> = []
    for (const member of this.deps.members.values()) {
      if (member.state === 'identity-mismatch') {
        out.push({ peerNodeId: member.nodeId, path: 'blocked', rttMs: this.currentPathRttMs(member) })
        continue
      }
      if (member.state !== 'eligible') continue
      let path: PeerMemberPath = member.path
      if (path === 'none') path = 'relay'
      out.push({ peerNodeId: member.nodeId, path, rttMs: this.currentPathRttMs(member) })
    }
    return out
  }
}

export function createPeerPunchScheduler(deps: PeerPunchSchedulerDeps): PeerPunchScheduler {
  return new PeerPunchSchedulerImpl(deps)
}
