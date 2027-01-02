import type { PeerNatType, PunchFallbackReason, DirectReadyInfo, PunchPeerInfo, PeerPunchManager } from './punch.js'
import { MAX_PUNCH_START_AFTER_MS } from './punch.js'
import type { PeerMux } from './mux.js'
import { PeerFrameType } from './wire.js'
import type { PeerFrameHeader } from './wire.js'
import { parseSemver } from './version-sync.js'
import { readPeerNetwork, verifyOrPinPeerKey } from '../state-store.js'
import type { NetworkInterfacesDict } from '../network-interfaces.js'
import { createTimerSlot } from '../timer-primitives.js'
import type {
  PeerDirectDemoteDetailReason,
  PeerDirectDemoteReason,
  PeerEngineOptions,
  PeerGatewayState,
  PeerMemberPath,
  PeerMemberState,
  PeerPunchCounters,
} from './engine.js'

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

export interface MemberRec {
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
  initialPunchMetricReported: boolean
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
  directPreservedAcrossLanChange: boolean
}

export interface AnnouncePeerInfo {
  nodeId: string
  publicKeyHex: string
  name?: string | null
  lanEndpoints?: string[] | null
  reflexiveEndpoint?: string | null
  natType?: PeerNatType | null
  portDelta?: number | null
  connSeq?: number | null
  continuityId?: string | null
  pluginVersion?: string | null
  startPunch: boolean
  deferMount?: boolean
  prefetchedNets?: NetworkInterfacesDict | null
}

export interface PeerDirectPolicyDeps {
  stateFile: string
  selfNodeId: string
  clock: { now(): number; setTimeout(fn: () => void, ms: number): unknown; clearTimeout(handle: unknown): void }
  pathReportMs: number
  keepAliveMs: number
  members: Map<string, MemberRec>
  punchCounters: PeerPunchCounters
  readNetworkInterfaces: () => NetworkInterfacesDict | null
  isStopped: () => boolean
  getNetworkId: () => string | null
  getGatewayState: () => PeerGatewayState
  isForceRelay: () => boolean
  isWsOpen: () => boolean
  getConnEpoch: () => number
  getSelfWsReanchorEpoch: () => number
  isSelfWsResumed: () => boolean
  getSelfLanReanchorEpoch: () => number
  getNatType: () => PeerNatType | null
  getActivePeerTuning: () => PeerTuningConfig
  setActivePeerTuning: (next: PeerTuningConfig) => void
  directCap: () => number
  getPunch: () => PeerPunchManager | null
  getMux: () => PeerMux | null
  sendControl: (message: Record<string, unknown>) => boolean
  syncSelfLanKey: (prefetched?: NetworkInterfacesDict | null, opts?: { triggerRepunch?: boolean }) => boolean
  cancelStunFlight: () => void
  clearLossStunCooldown: () => void
  maybeProbeStunOnDirectLost: () => void
  maybeRefreshStunOnTick: (hasIndirectEligiblePeer: boolean) => void
  removeEdgeRelayPeer: (nodeId: string) => void
  refreshMounts: () => void
  unmountPeer: (member: MemberRec, transient?: boolean) => void
  deleteOfflinePeer: (nodeId: string) => boolean
  updateMountedName: (nodeId: string, name: string) => void
  onTelemetryError?: PeerEngineOptions['onTelemetryError']
  onTelemetryMetric?: PeerEngineOptions['onTelemetryMetric']
  log: (line: string) => void
}

export interface PeerDirectPolicy {
  clearPendingPunchTimer(nodeId: string, releaseHold?: boolean): void
  clearAllPendingPunchTimers(): void
  scheduleDelayedPunchCoordinate(peerId: string, payload: AnnouncePeerInfo, delayMs: number): void
  clearGoneGrace(nodeId: string): void
  armGoneGrace(nodeId: string): void
  currentPathRttMs(member: MemberRec): number | null
  sendPathReport(): void
  schedulePathReport(): void
  armPathReport(): void
  refreshSymmetricPeersForLocalNat(): void
  repunchEligiblePeers(opts?: { resetHold?: boolean; logPunch?: boolean; excludeNodeId?: string }): void
  resetPeerForReanchor(member: MemberRec, reason: string, resetMux: boolean): void
  reconcilePeersForSelfLanChange(excludeNodeId?: string, prefetchedNets?: NetworkInterfacesDict | null): void
  announcePeer(info: AnnouncePeerInfo): void
  memberGone(nodeId: string, transient?: boolean): void
  applyArqProfile(member: MemberRec, mode: 'lan' | 'p2p' | 'relay', force?: boolean): void
  applyGatewayPeerTuning(raw: unknown): void
  switchAllPeersToRelay(): void
  onDirectReady(nodeId: string, info: DirectReadyInfo): void
  onDirectEndpointChanged(nodeId: string, info: { mode: 'lan' | 'p2p'; endpoint: string }): void
  onPunchFallback(nodeId: string, reason?: PunchFallbackReason, meta?: { isReprobe: boolean; isIdleRevival: boolean }): void
  onPunchAttempt(peerNodeId: string): void
  onRttSample(nodeId: string, rtt: number): void
  onPingUnanswered(nodeId: string): void
  onDirectLost(nodeId: string): void
  onEncryptedFrame(header: PeerFrameHeader, plaintext: Uint8Array): void
  onDirectStalled(peerNodeId: string): void
  onPeerRelayDemoted(peerNodeId: string): void
  resetSession(): void
  dispose(): void
}

const DIRECT_EWMA_ALPHA = 0.3
const DIRECT_STABLE_RESET_MS = 120_000

export const parseStartAfterMs = (value: unknown): number => {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return 0
  return Math.min(Math.round(value), MAX_PUNCH_START_AFTER_MS)
}

export const parseConnSeq = (value: unknown): number | null =>
  typeof value === 'number' && Number.isInteger(value) && value > 0 ? value : null

export const parseContinuityId = (value: unknown): string | null =>
  typeof value === 'string' && /^[0-9a-f]{32}$/.test(value) ? value : null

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

const canonicalEndpoints = (lan: string[], reflexive: string | null): string => {
  const set = new Set<string>()
  for (const ep of lan) if (typeof ep === 'string' && ep !== '') set.add(ep)
  if (typeof reflexive === 'string' && reflexive !== '') set.add(reflexive)
  return [...set].sort().join(' ')
}

const computeRemovedEndpoints = (
  oldLan: string[],
  oldReflexive: string | null,
  newLan: string[],
  newReflexive: string | null,
): { removed: Set<string>; removedLan: boolean } => {
  const nextSet = new Set<string>()
  for (const ep of newLan) if (typeof ep === 'string' && ep !== '') nextSet.add(ep)
  if (typeof newReflexive === 'string' && newReflexive !== '') nextSet.add(newReflexive)
  const removed = new Set<string>()
  let removedLan = false
  for (const ep of oldLan) {
    if (typeof ep === 'string' && ep !== '' && !nextSet.has(ep)) {
      removed.add(ep)
      removedLan = true
    }
  }
  if (typeof oldReflexive === 'string' && oldReflexive !== '' && !nextSet.has(oldReflexive)) {
    removed.add(oldReflexive)
  }
  return { removed, removedLan }
}

export function createPeerDirectPolicy(deps: PeerDirectPolicyDeps): PeerDirectPolicy {
  const pendingPunchTimers = new Map<string, unknown>()
  const goneGraceTimers = new Map<string, unknown>()
  let pathReportTimer: unknown = null

  const clearPendingPunchTimer = (nodeId: string, releaseHold = true): void => {
    const timer = pendingPunchTimers.get(nodeId)
    if (timer !== undefined) {
      deps.clock.clearTimeout(timer)
      pendingPunchTimers.delete(nodeId)
      if (releaseHold) deps.getPunch()?.releaseDelayedCoordinateHold(nodeId)
    }
  }

  const clearAllPendingPunchTimers = (): void => {
    if (pendingPunchTimers.size === 0) return
    const entries = [...pendingPunchTimers.entries()]
    pendingPunchTimers.clear()
    for (const [nodeId, timer] of entries) {
      deps.clock.clearTimeout(timer)
      if (!deps.isStopped()) deps.getPunch()?.releaseDelayedCoordinateHold(nodeId)
    }
  }

  const clearGoneGrace = (nodeId: string): void => {
    const key = nodeId.toLowerCase()
    const timer = goneGraceTimers.get(key)
    if (timer !== undefined) {
      deps.clock.clearTimeout(timer)
      goneGraceTimers.delete(key)
    }
  }

  const clearAllGoneGraceTimers = (): void => {
    for (const timer of goneGraceTimers.values()) deps.clock.clearTimeout(timer)
    goneGraceTimers.clear()
  }

  /**
   * 当前路径 RTT 的唯一选择口径：`status()` 与 path-report
   * 共用同一份 RTT 事实——只在 UDP 直连（lan/p2p）路径读 punch 会话测量
   * （HELLO-ACK / PING→PONG，实测 0 合法保留，未测得 null）；中继/未定
   * （relay/none）、本机阻断（blocked）与非成员态（disabled）没有当前路径
   * 的测量，一律 null。直连降中继后 punch 会话里残留的过期 UDP 值不得从
   * 任何出口漏出去；不改 punch 内部诊断缓存，也不新增中继测速。
   */
  const currentPathRttMs = (member: MemberRec): number | null => {
    if (member.state !== 'eligible') return null
    if (member.path !== 'lan' && member.path !== 'p2p') return null
    return deps.getPunch()?.sessionRttMs(member.nodeId) ?? null
  }

  /**
   * path-report 行的生产口径。每行是 `{ peerNodeId, path, rttMs }`：
   * - eligible 成员：路径 lan/p2p（UDP 直连）或 relay（'none' 归一为中转面可用）；
   *   RTT 按 currentPathRttMs 的口径取值。
   * - identity-mismatch 成员：path 'blocked'、RTT null——本机 TOFU 阻断是
   *   对端仍在线时的真实观测，如实上报（不伪装 relay/offline，也不整行隐藏）。
   * - disabled 成员：不上报——本机显式停用，不进拓扑遥测。
   * - self 不在 members 里，天然不出现在表中。
   */
  const currentPeerPaths = (): Array<{ peerNodeId: string; path: string; rttMs: number | null }> => {
    const out: Array<{ peerNodeId: string; path: string; rttMs: number | null }> = []
    for (const member of deps.members.values()) {
      if (member.state === 'identity-mismatch') {
        out.push({ peerNodeId: member.nodeId, path: 'blocked', rttMs: currentPathRttMs(member) })
        continue
      }
      if (member.state !== 'eligible') continue
      let path: PeerMemberPath = member.path
      if (path === 'none') path = 'relay'
      out.push({ peerNodeId: member.nodeId, path, rttMs: currentPathRttMs(member) })
    }
    return out
  }

  const sendPathReport = (): void => {
    if (deps.isStopped() || deps.getGatewayState() !== 'authorized' || !deps.isWsOpen()) return
    deps.sendControl({ type: 'path-report', peers: currentPeerPaths() })
  }

  const pathReportDebounceSlot = createTimerSlot(() => {
    sendPathReport()
  }, deps.clock)

  const schedulePathReport = (): void => {
    if (deps.isStopped()) return
    pathReportDebounceSlot.scheduleIfIdle(200)
  }

  const armPathReport = (): void => {
    if (pathReportTimer !== null || deps.isStopped()) return
    pathReportTimer = deps.clock.setTimeout(function tick() {
      pathReportTimer = null
      sendPathReport()
      if (!deps.isStopped() && deps.getGatewayState() === 'authorized') {
        if (!deps.isForceRelay()) {
          const hasIndirectEligiblePeer = [...deps.members.values()].some(
            (member) => member.state === 'eligible' && !member.directActive,
          )
          deps.maybeRefreshStunOnTick(hasIndirectEligiblePeer)
        }
        pathReportTimer = deps.clock.setTimeout(tick, deps.pathReportMs)
      }
    }, deps.pathReportMs)
  }

  const recordArqProfile = (
    member: MemberRec,
    mode: 'lan' | 'p2p' | 'relay',
    force = false,
  ): ArqTransportProfile | null => {
    const profile = arqProfileForPath(mode, member.directSmoothedRtt, deps.getActivePeerTuning())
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
      return null
    }
    member.lastArqWindow = profile.windowSize
    member.lastArqInitialWindow = initialWindow
    member.lastArqMinWindow = minWindow
    member.lastArqRtoMs = profile.rtoMs
    member.lastArqReliable = reliable
    return profile
  }

  const applyArqProfile = (member: MemberRec, mode: 'lan' | 'p2p' | 'relay', force = false): void => {
    const mux = deps.getMux()
    if (mux === null) return
    const profile = recordArqProfile(member, mode, force)
    if (profile === null) return
    mux.setPeerTransportProfile(member.nodeId, profile)
  }

  const switchPeerToRelay = (member: MemberRec, sendDemoteBeacon: boolean): void => {
    const mux = deps.getMux()
    if (mux === null) return
    const profile = recordArqProfile(member, 'relay', true)
    mux.setRelayPath(member.nodeId, sendDemoteBeacon, profile ?? undefined)
  }

  const applyGatewayPeerTuning = (raw: unknown): void => {
    const next = parsePeerTuning(raw)
    const prev = deps.getActivePeerTuning()
    const changed = (Object.keys(DEFAULT_PEER_TUNING) as Array<keyof PeerTuningConfig>).some(
      (k) => prev[k] !== next[k],
    )
    deps.setActivePeerTuning(next)
    deps.getMux()?.setPeerTuning({
      wsReorderGraceMs: next.wsReorderGraceMs,
      sackCoalesceFrames: next.sackCoalesceFrames,
      stallSuspectMs: next.directStallSuspectMs,
    })
    if (!changed) return
    for (const member of deps.members.values()) {
      if (member.state !== 'eligible') continue
      const activeMode: 'lan' | 'p2p' | 'relay' =
        member.directActive && member.directMode !== null ? member.directMode : 'relay'
      applyArqProfile(member, activeMode, true)
    }
  }

  const markMismatch = (member: MemberRec): void => {
    member.state = 'identity-mismatch'
    member.path = 'blocked'
    deps.unmountPeer(member, false)
    deps.getMux()?.dropSession(member.nodeId)
    deps.getPunch()?.dropPeer(member.nodeId)
    schedulePathReport()
    deps.log(`peer engine: TOFU key-mismatch for ${member.nodeId} — blocked locally until trustPeer()`)
    try { deps.onTelemetryError?.({ subsystem: 'peer_ws', errorCode: 'key_mismatch' }) } catch {}
  }

  const buildPunchPeerInfo = (member: MemberRec, resetWindow = false): PunchPeerInfo => {
    const natType = deps.getNatType()
    return {
      peerNodeId: member.nodeId,
      peerPublicKeyHex: member.publicKeyHex,
      lanEndpoints: member.lastLanEndpoints,
      reflexiveEndpoint: member.lastReflexive,
      candidateSyncMode: 'replace',
      ...(natType !== null ? { localNatType: natType } : {}),
      ...(member.natType !== null ? { peerNatType: member.natType } : {}),
      ...(member.portDelta !== undefined ? { peerPortDelta: member.portDelta } : {}),
      ...(resetWindow ? { resetWindow: true } : {}),
    }
  }

  const refreshSymmetricPeersForLocalNat = (): void => {
    const punch = deps.getPunch()
    if (deps.isStopped() || deps.isForceRelay() || punch === null) return
    const natType = deps.getNatType()
    const predictsPorts = natType === 'cone' || natType === 'public'
    for (const member of deps.members.values()) {
      if (member.state !== 'eligible' || member.directActive) continue
      if (member.natType !== 'symmetric' || member.lastReflexive === null) continue
      // A local NAT that can no longer predict ports still has to refresh an
      // active window so it drops stale stride targets; an idle session only
      // re-opens when prediction is possible again.
      if (!predictsPorts) {
        punch.clearPredictedRetries(member.nodeId)
        if (punch.peerState(member.nodeId)?.state !== 'punching') continue
      }
      try {
        punch.beginPunch(buildPunchPeerInfo(member))
      } catch {
      }
    }
  }

  const repunchEligiblePeers = (opts: { resetHold?: boolean; logPunch?: boolean; excludeNodeId?: string } = {}): void => {
    const punch = deps.getPunch()
    if (deps.isStopped() || deps.isForceRelay() || deps.getGatewayState() !== 'authorized' || punch === null) return
    for (const member of deps.members.values()) {
      if (member.state !== 'eligible') continue
      if (opts.excludeNodeId !== undefined && member.nodeId === opts.excludeNodeId) continue
      if (opts.resetHold === true) {
        member.peerRelayHoldUntil = 0
        member.relayHoldStep = 0
        member.relayHoldCharged = false
        member.directGoodStreak = 0
      }
      // Established direct sessions ignore beginPunch and may have learned
      // their endpoint from an inbound handshake with no advertised candidates,
      // so probe them before applying the candidate-list guard.
      if (member.directActive) {
        try { punch.probeDirectPeer(member.nodeId) } catch {}
        continue
      }
      if (member.lastLanEndpoints.length === 0 && member.lastReflexive === null) continue
      try {
        punch.beginPunch(buildPunchPeerInfo(member))
        if (opts.logPunch === true) {
          deps.log(`peer engine: beginPunch(${member.nodeId}) candidates=${member.lastLanEndpoints.length + (member.lastReflexive !== null ? 1 : 0)} ours=${punch.lanEndpoints().length}`)
        }
      } catch {}
    }
  }

  const resetPeerForReanchor = (member: MemberRec, reason: string, resetMux: boolean): void => {
    deps.getPunch()?.dropPeer(member.nodeId)
    const mux = deps.getMux()
    if (resetMux) {
      mux?.resetSession(member.nodeId)
    }
    member.path = 'relay'
    member.directMode = null
    member.directSmoothedRtt = null
    member.directGoodStreak = 0
    member.directDemoted = false
    member.directDemoteReason = null
    member.directActive = false
    member.initialPunchMetricReported = false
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
    member.directPreservedAcrossLanChange = false
    if (resetMux) {
      mux?.enableRelayPath(member.nodeId)
    } else {
      switchPeerToRelay(member, false)
    }
    deps.log(`peer engine: re-anchored ${member.nodeId} (${reason})`)
    schedulePathReport()
  }

  const getDirectOrPunchingState = (nodeId: string) => {
    const pState = deps.getPunch()?.peerState(nodeId) ?? null
    const keepDirectOrPunching =
      pState !== null &&
      (pState.state === 'punching' ||
        (pState.state === 'direct' && pState.recentRxAgeMs !== null && pState.recentRxAgeMs <= deps.keepAliveMs))
    return { pState, keepDirectOrPunching }
  }

  const updateDirectMode = (member: MemberRec, nextMode: 'lan' | 'p2p'): void => {
    if (member.directMode === nextMode) return
    member.directMode = nextMode
    if (member.directActive) {
      member.path = nextMode
      applyArqProfile(member, nextMode, true)
      schedulePathReport()
    }
  }

  const reclassifyDirectMember = (
    member: MemberRec,
    activeEndpoint: string | null,
    prefetchedNets?: NetworkInterfacesDict | null,
  ): void => {
    const punch = deps.getPunch()
    if (punch === null || activeEndpoint === null || activeEndpoint === '') return
    updateDirectMode(member, punch.classifyEndpoint(activeEndpoint, prefetchedNets))
  }

  const reconcilePeersForSelfLanChange = (
    excludeNodeId?: string,
    prefetchedNets?: NetworkInterfacesDict | null,
  ): void => {
    const punch = deps.getPunch()
    if (deps.isStopped() || deps.isForceRelay() || deps.getGatewayState() !== 'authorized' || punch === null) return
    const selfLanEpoch = deps.getSelfLanReanchorEpoch()
    for (const other of deps.members.values()) {
      if (excludeNodeId !== undefined && other.nodeId === excludeNodeId) continue
      if (other.state !== 'eligible' || other.reanchoredAtSelfLanEpoch === selfLanEpoch) continue
      other.reanchoredAtSelfLanEpoch = selfLanEpoch
      const { pState: otherState, keepDirectOrPunching: keepOther } = getDirectOrPunchingState(other.nodeId)
      if (keepOther) {
        if (otherState?.state === 'direct') {
          other.directPreservedAcrossLanChange = true
          reclassifyDirectMember(other, otherState.activeEndpoint, prefetchedNets)
          try { punch.probeDirectPeer(other.nodeId) } catch {}
        }
        continue
      }
      resetPeerForReanchor(other, 'local network changed', false)
      if (other.lastLanEndpoints.length === 0 && other.lastReflexive === null) {
        try {
          punch.admitPassivePeer(other.nodeId, other.publicKeyHex)
        } catch {}
        continue
      }
      try {
        punch.beginPunch(buildPunchPeerInfo(other))
      } catch {}
    }
  }

  const announcePeer = (info: AnnouncePeerInfo): void => {
    if (deps.isStopped() || deps.getNetworkId() === null) return
    const nodeId = info.nodeId.toLowerCase()
    if (nodeId === deps.selfNodeId) return
    clearPendingPunchTimer(nodeId)
    clearGoneGrace(nodeId)
    const mux = deps.getMux()
    if (mux === null) return
    const nets = info.prefetchedNets !== undefined ? info.prefetchedNets : deps.readNetworkInterfaces()
    const selfLanChanged = deps.syncSelfLanKey(nets, { triggerRepunch: false })
    const net = readPeerNetwork(deps.stateFile)
    const disabled = net?.disabledNodes?.includes(nodeId) === true
    let member = deps.members.get(nodeId)
    const isNewMember = member === undefined
    const oldLan = member !== undefined ? member.lastLanEndpoints : []
    const oldReflexive = member !== undefined ? member.lastReflexive : null
    const oldEndpointSet = !isNewMember
      ? canonicalEndpoints(oldLan, oldReflexive)
      : null
    const selfWsEpoch = deps.getSelfWsReanchorEpoch()
    const selfLanEpoch = deps.getSelfLanReanchorEpoch()
    if (member === undefined) {
      member = {
        nodeId,
        publicKeyHex: info.publicKeyHex,
        name: typeof info.name === 'string' && info.name.trim() !== '' ? info.name.trim() : `peer-${nodeId}`,
        state: 'eligible',
        path: 'none',
        natType: null,
        mounted: false,
        lastLanEndpoints: [],
        lastReflexive: null,
        portDelta: undefined,
        directMode: null,
        directSmoothedRtt: null,
        directGoodStreak: 0,
        directDemoted: false,
        directDemoteReason: null,
        lastDirectDemoteReason: null,
        punchCycleOpen: false,
        initialPunchMetricReported: false,
        directActive: false,
        directMissedPings: 0,
        lastConnSeq: null,
        continuityId: null,
        reanchoredAtSelfWsEpoch: selfWsEpoch,
        reanchoredAtSelfLanEpoch: selfLanEpoch,
        lastArqWindow: null,
        lastArqInitialWindow: null,
        lastArqMinWindow: null,
        lastArqRtoMs: null,
        lastArqReliable: null,
        pluginVersion: null,
        peerRelayHoldUntil: 0,
        peerRelayDemotedAt: 0,
        relayHoldStep: 0,
        relayHoldCharged: false,
        directPromotedAt: 0,
        directPreservedAcrossLanChange: false,
      }
      deps.members.set(nodeId, member)
    }
    if (typeof info.name === 'string' && info.name.trim() !== '') member.name = info.name.trim()
    if ('pluginVersion' in info && info.pluginVersion !== undefined) {
      member.pluginVersion = parseSemver(info.pluginVersion)?.normalized ?? null
    }
    member.lastLanEndpoints = Array.isArray(info.lanEndpoints) ? info.lanEndpoints.filter((e) => typeof e === 'string') : member.lastLanEndpoints
    if ('reflexiveEndpoint' in info && info.reflexiveEndpoint !== undefined) {
      member.lastReflexive = typeof info.reflexiveEndpoint === 'string' && info.reflexiveEndpoint !== ''
        ? info.reflexiveEndpoint
        : null
    }
    if ('natType' in info && info.natType !== undefined) {
      member.natType = info.natType
      if (info.natType !== 'symmetric') {
        member.portDelta = undefined
      } else if ('portDelta' in info && info.portDelta !== undefined) {
        member.portDelta = info.portDelta
      } else {
        member.portDelta = undefined
      }
    } else if ('portDelta' in info && info.portDelta !== undefined) {
      member.portDelta = info.portDelta
    }
    const incomingConnSeq = parseConnSeq(info.connSeq)
    const connSeqChanged = !isNewMember && incomingConnSeq !== null && member.lastConnSeq !== null && incomingConnSeq !== member.lastConnSeq
    const previousContinuity = member.continuityId
    if (info.continuityId !== undefined) member.continuityId = info.continuityId
    const sameRuntime = previousContinuity !== null && previousContinuity === member.continuityId
    const continuityChanged = !isNewMember && previousContinuity !== member.continuityId
    if (incomingConnSeq !== null) member.lastConnSeq = incomingConnSeq
    const selfWsEpochChanged = !isNewMember && member.reanchoredAtSelfWsEpoch !== selfWsEpoch
    const selfLanEpochChanged = !isNewMember && member.reanchoredAtSelfLanEpoch !== selfLanEpoch
    member.reanchoredAtSelfWsEpoch = selfWsEpoch
    member.reanchoredAtSelfLanEpoch = selfLanEpoch
    const forceRelay = deps.isForceRelay()
    const punch = deps.getPunch()
    const existingPunchState = !forceRelay ? punch?.peerState(nodeId) ?? null : null
    const hasWorkingDirect =
      member.directActive ||
      (existingPunchState !== null &&
        (existingPunchState.state === 'punching' ||
          (existingPunchState.state === 'direct' &&
            existingPunchState.recentRxAgeMs !== null &&
            existingPunchState.recentRxAgeMs <= deps.keepAliveMs)))
    const liveDirectAcrossGatewayRestart =
      previousContinuity !== null && member.continuityId !== null && hasWorkingDirect
    const resetMux =
      (continuityChanged && !liveDirectAcrossGatewayRestart) ||
      (connSeqChanged && !sameRuntime && !liveDirectAcrossGatewayRestart) ||
      (selfWsEpochChanged && !(deps.isSelfWsResumed() && sameRuntime) && !liveDirectAcrossGatewayRestart)
    const endpointsChanged = oldEndpointSet !== null
      && canonicalEndpoints(member.lastLanEndpoints, member.lastReflexive) !== oldEndpointSet

    if (disabled) {
      member.state = 'disabled'
      deps.unmountPeer(member, false)
      mux.dropSession(nodeId)
      punch?.dropPeer(nodeId)
      if (!info.deferMount) deps.refreshMounts()
      if (selfLanChanged && !info.deferMount) reconcilePeersForSelfLanChange(nodeId, nets)
      return
    }

    // 本机独立 TOFU：锚定不一致立刻阻断，绝不握手、绝不挂载。
    const tofu = verifyOrPinPeerKey(deps.stateFile, nodeId, info.publicKeyHex)
    if (!tofu.ok) {
      member.publicKeyHex = info.publicKeyHex
      markMismatch(member)
      if (!info.deferMount) deps.refreshMounts()
      if (selfLanChanged && !info.deferMount) reconcilePeersForSelfLanChange(nodeId, nets)
      return
    }
    deps.deleteOfflinePeer(nodeId)
    member.publicKeyHex = info.publicKeyHex
    member.state = 'eligible'
    mux.ensureSession(nodeId, info.publicKeyHex, member.name)
    mux.setPeerName(nodeId, member.name)
    if (member.mounted) deps.updateMountedName(nodeId, member.name)
    if (!info.deferMount) deps.refreshMounts()
    if (forceRelay) {
      if (connSeqChanged || selfWsEpochChanged || continuityChanged) {
        resetPeerForReanchor(member, connSeqChanged ? 'connSeq changed' : 'local network changed', resetMux)
      }
      member.path = 'relay'
      applyArqProfile(member, 'relay', true)
      mux.enableRelayPath(nodeId)
      if (!resetMux && (connSeqChanged || selfWsEpochChanged)) mux.relayRouteChanged(nodeId)
      return
    }
    if (info.startPunch && punch !== null) {
      const { pState, keepDirectOrPunching } = getDirectOrPunchingState(nodeId)
      const removedInfo = endpointsChanged
        ? computeRemovedEndpoints(oldLan, oldReflexive, member.lastLanEndpoints, member.lastReflexive)
        : null
      const endpointRequiresReanchor = removedInfo !== null && removedInfo.removed.size > 0 && (
        pState === null || !keepDirectOrPunching
          ? true
          : pState.state === 'direct'
            ? pState.activeEndpoint === null || removedInfo.removed.has(pState.activeEndpoint)
            : removedInfo.removedLan
      )
      const reflexiveArrived = !isNewMember && oldReflexive === null && member.lastReflexive !== null
      const selfLanRequiresReanchor = selfLanEpochChanged && !keepDirectOrPunching
      const shouldReanchor = (selfWsEpochChanged && !liveDirectAcrossGatewayRestart)
        || selfLanRequiresReanchor
        || (connSeqChanged && !liveDirectAcrossGatewayRestart)
        || (continuityChanged && !liveDirectAcrossGatewayRestart)
        || endpointRequiresReanchor
        || (endpointsChanged && pState?.state === 'direct' && !keepDirectOrPunching)
      if (shouldReanchor) {
        const reason = connSeqChanged && !liveDirectAcrossGatewayRestart
          ? 'connSeq changed'
          : (selfWsEpochChanged && !liveDirectAcrossGatewayRestart) || selfLanRequiresReanchor
            ? 'local network changed'
            : 'endpoints changed'
        resetPeerForReanchor(member, reason, resetMux)
        if (!resetMux) mux.relayRouteChanged(nodeId)
      }
      try {
        punch.beginPunch(buildPunchPeerInfo(member, reflexiveArrived))
        deps.log(`peer engine: beginPunch(${nodeId}) candidates=${member.lastLanEndpoints.length + (member.lastReflexive !== null ? 1 : 0)} ours=${punch.lanEndpoints(nets).length}`)
      } catch (err) {
        deps.log(`peer engine: beginPunch refused for ${nodeId}: ${err instanceof Error ? err.message : String(err)}`)
      }
      if (!shouldReanchor && selfLanEpochChanged && pState?.state === 'direct') {
        member.directPreservedAcrossLanChange = true
        reclassifyDirectMember(member, pState.activeEndpoint, nets)
        try { punch.probeDirectPeer(nodeId) } catch {}
      }
    }
    if (selfLanChanged && !info.deferMount) {
      reconcilePeersForSelfLanChange(nodeId, nets)
    }
  }

  const memberGone = (nodeId: string, transient = true): void => {
    const normalizedId = nodeId.toLowerCase()
    clearPendingPunchTimer(normalizedId)
    deps.removeEdgeRelayPeer(nodeId)
    const member = deps.members.get(normalizedId)
    if (member === undefined) return
    deps.unmountPeer(member, transient)
    deps.getMux()?.dropSession(member.nodeId)
    deps.getPunch()?.dropPeer(member.nodeId)
    deps.members.delete(member.nodeId)
    schedulePathReport()
  }

  const armGoneGrace = (nodeId: string): void => {
    const key = nodeId.toLowerCase()
    if (goneGraceTimers.has(key)) return
    const timer = deps.clock.setTimeout(() => {
      goneGraceTimers.delete(key)
      if (!deps.isStopped() && deps.getGatewayState() === 'authorized' && deps.members.has(key)) {
        memberGone(key)
      }
    }, 20_000)
    ;(timer as { unref?: () => void } | undefined)?.unref?.()
    goneGraceTimers.set(key, timer)
  }

  const scheduleDelayedPunchCoordinate = (peerId: string, payload: AnnouncePeerInfo, delayMs: number): void => {
    const normalizedId = peerId.toLowerCase()
    clearPendingPunchTimer(normalizedId, false)
    const punch = deps.getPunch()
    if (delayMs === 0) {
      punch?.releaseDelayedCoordinateHold(normalizedId)
      announcePeer(payload)
      return
    }
    const scheduledEpoch = deps.getConnEpoch()
    const timer = deps.clock.setTimeout(() => {
      pendingPunchTimers.delete(normalizedId)
      if (deps.isStopped() || deps.isForceRelay() || deps.getGatewayState() !== 'authorized' || scheduledEpoch !== deps.getConnEpoch()) {
        if (!deps.isStopped()) deps.getPunch()?.releaseDelayedCoordinateHold(normalizedId)
        return
      }
      announcePeer(payload)
    }, delayMs)
    ;(timer as { unref?: () => void } | undefined)?.unref?.()
    pendingPunchTimers.set(normalizedId, timer)
    const member = deps.members.get(normalizedId)
    const reflexiveArrived = member !== undefined &&
      member.lastReflexive === null &&
      typeof payload.reflexiveEndpoint === 'string' &&
      payload.reflexiveEndpoint !== ''
    const held = punch?.holdPunchWindowForDelayedCoordinate(
      normalizedId,
      payload.publicKeyHex,
      payload.reflexiveEndpoint ?? null,
      delayMs,
      reflexiveArrived,
    ) === true
    if (!held) punch?.releaseDelayedCoordinateHold(normalizedId)
  }

  const switchAllPeersToRelay = (): void => {
    clearAllPendingPunchTimers()
    deps.cancelStunFlight()
    deps.clearLossStunCooldown()
    const punch = deps.getPunch()
    const mux = deps.getMux()
    for (const member of deps.members.values()) {
      if (member.state !== 'eligible') continue
      punch?.dropPeer(member.nodeId)
      switchPeerToRelay(member, false)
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
      member.directPreservedAcrossLanChange = false
    }
    deps.log('peer engine: gateway enabled forceRelay — switching all peers to relay')
    schedulePathReport()
  }

  const armRelayHold = (member: MemberRec): void => {
    // One continuous outage charges one hold: keepalive/rtt demotion and the
    // later onDirectLost for the same loss must not stack or escalate, even
    // when the first hold expires before the loss deadline lands.
    if (member.relayHoldCharged) return
    const now = deps.clock.now()
    if (member.directActive && member.directPromotedAt > 0 && now - member.directPromotedAt >= DIRECT_STABLE_RESET_MS) {
      member.relayHoldStep = 0
    }
    const tuning = deps.getActivePeerTuning()
    const holdMs = Math.min(tuning.relayHoldMaxMs, tuning.relayHoldBaseMs * (2 ** member.relayHoldStep))
    member.peerRelayHoldUntil = Math.max(member.peerRelayHoldUntil, now + holdMs)
    member.relayHoldStep = Math.min(member.relayHoldStep + 1, 4)
    member.relayHoldCharged = true
    member.directPromotedAt = 0
  }

  const promoteDirect = (member: MemberRec): void => {
    const mux = deps.getMux()
    const punch = deps.getPunch()
    if (mux === null || punch === null) return
    const mode = member.directMode ?? 'p2p'
    applyArqProfile(member, mode, true)
    const sender = punch.frameSenderFor(member.nodeId)
    mux.setDirectPath(member.nodeId, sender)
    try {
      sender(PeerFrameType.ACK, 0, Buffer.alloc(0), 0)
    } catch {
    }
    member.path = mode
    member.directActive = true
    member.directPromotedAt = deps.clock.now()
    member.relayHoldCharged = false
    member.directDemoted = false
    member.directDemoteReason = null
    member.directGoodStreak = 0
    deps.log(`peer engine: direct ${member.nodeId} rtt ok — switching to ${member.path}`)
    schedulePathReport()
  }

  /**
   * One dead direct path, one telemetry error. Keepalive misses, the punch
   * loss deadline, and ARQ stall all observe the same drop on different
   * clocks; whichever lands first clears `directActive` and owns the report,
   * so the rest only move counters.
   */
  const reportDirectDrop = (
    member: MemberRec,
    errorCode:
      | 'udp_keepalive_timeout'
      | 'direct_lost'
      | 'direct_demoted_rtt'
      | 'direct_demoted_path_lost'
      | 'direct_demoted_arq_stalled',
  ): void => {
    if (!member.directActive) return
    try { deps.onTelemetryError?.({ subsystem: 'peer_punch', errorCode }) } catch {}
  }

  const demoteDirect = (
    member: MemberRec,
    reason: PeerDirectDemoteReason,
    why: string,
    detailReason?: PeerDirectDemoteDetailReason,
    keepaliveTimeout = false,
  ): void => {
    const effectiveDetail: PeerDirectDemoteDetailReason = detailReason ?? reason
    if (effectiveDetail === 'rtt-cap') {
      deps.punchCounters.directDemotions.rttCap += 1
      reportDirectDrop(member, 'direct_demoted_rtt')
    } else if (effectiveDetail === 'arq-stalled') {
      deps.punchCounters.directDemotions.arqStalled += 1
      reportDirectDrop(member, 'direct_demoted_arq_stalled')
    } else if (effectiveDetail === 'path-lost') {
      deps.punchCounters.directDemotions.pathLost += 1
      reportDirectDrop(member, keepaliveTimeout ? 'udp_keepalive_timeout' : 'direct_demoted_path_lost')
    } else {
      deps.punchCounters.directDemotions.peerRelay += 1
    }
    armRelayHold(member)
    switchPeerToRelay(member, true)
    member.path = 'relay'
    member.directActive = false
    member.directDemoted = true
    member.directDemoteReason = reason
    member.lastDirectDemoteReason = effectiveDetail
    member.directGoodStreak = 0
    deps.log(`peer engine: direct ${member.nodeId} ${why} — relaying`)
    schedulePathReport()
  }

  const onDirectReady = (nodeId: string, info: DirectReadyInfo): void => {
    deps.log(`peer engine: direct ready ${nodeId} via ${info.mode} ${info.endpoint} rtt=${info.rttMs}`)
    const member = deps.members.get(nodeId)
    if (member === undefined) return
    if (member.punchCycleOpen) {
      member.punchCycleOpen = false
      deps.punchCounters.punchSuccesses += 1
      if (!member.initialPunchMetricReported) {
        member.initialPunchMetricReported = true
        try {
          deps.onTelemetryMetric?.({
            metricKey: 'peer_punch',
            dimension: info.mode === 'lan' ? 'direct_lan' : 'direct_p2p',
          })
        } catch {}
      }
    }
    const punch = deps.getPunch()
    const mux = deps.getMux()
    if (deps.isForceRelay()) {
      punch?.dropPeer(nodeId)
      member.path = 'relay'
      member.directActive = false
      member.directMode = null
      member.directPromotedAt = 0
      applyArqProfile(member, 'relay', true)
      mux?.enableRelayPath(nodeId)
      schedulePathReport()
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
    member.directPreservedAcrossLanChange = false
    if (deps.clock.now() >= member.peerRelayHoldUntil && deps.directCap() <= 0) {
      member.path = info.mode
      member.directActive = true
      member.directPromotedAt = deps.clock.now()
      member.relayHoldCharged = false
      applyArqProfile(member, info.mode, true)
      if (mux !== null && punch !== null) {
        mux.setDirectPath(nodeId, punch.frameSenderFor(nodeId))
      }
    } else {
      member.path = 'relay'
      applyArqProfile(member, 'relay', true)
      mux?.enableRelayPath(nodeId)
    }
    schedulePathReport()
  }

  const onDirectEndpointChanged = (nodeId: string, info: { mode: 'lan' | 'p2p'; endpoint: string }): void => {
    if (deps.isForceRelay()) return
    const member = deps.members.get(nodeId.toLowerCase())
    if (member === undefined || member.state !== 'eligible') return
    updateDirectMode(member, info.mode)
  }

  const onPunchFallback = (
    nodeId: string,
    reason: PunchFallbackReason = 'hello-timeout',
    meta?: { isReprobe: boolean; isIdleRevival: boolean },
  ): void => {
    const member = deps.members.get(nodeId)
    if (member !== undefined) member.punchCycleOpen = false
    deps.punchCounters.punchFallbacks += 1
    let errorCode:
      | 'punch_zero_candidates'
      | 'punch_symmetric_mismatch'
      | 'punch_hello_timeout'
      | 'punch_ack_timeout'
    // Observed failure evidence outranks the NAT heuristic: an empty candidate
    // set and an inbound HELLO that never completed its ACK both explain the
    // failure better than "both sides look symmetric".
    if (reason === 'zero-candidates') {
      deps.punchCounters.zeroCandidatePunches += 1
      errorCode = 'punch_zero_candidates'
    } else if (reason === 'ack-timeout') {
      deps.punchCounters.ackTimeouts += 1
      errorCode = 'punch_ack_timeout'
    } else if (deps.getNatType() === 'symmetric' && member?.natType === 'symmetric') {
      deps.punchCounters.symmetricMismatches += 1
      errorCode = 'punch_symmetric_mismatch'
    } else {
      deps.punchCounters.helloTimeouts += 1
      errorCode = 'punch_hello_timeout'
    }
    deps.log(`peer engine: punch fallback ${nodeId} (window expired) reason=${errorCode}`)
    const isBackgroundRetry = meta?.isReprobe === true || meta?.isIdleRevival === true
    if (!isBackgroundRetry) {
      try { deps.onTelemetryError?.({ subsystem: 'peer_punch', errorCode }) } catch {}
      if (member === undefined || !member.initialPunchMetricReported) {
        if (member !== undefined) member.initialPunchMetricReported = true
        try { deps.onTelemetryMetric?.({ metricKey: 'peer_punch', dimension: 'fallback_relay' }) } catch {}
      }
    }
    if (member === undefined) return
    member.path = 'relay'
    applyArqProfile(member, 'relay', true)
    deps.getMux()?.enableRelayPath(nodeId)
    schedulePathReport()
  }

  const onPunchAttempt = (peerNodeId: string): void => {
    const member = deps.members.get(peerNodeId)
    if (member !== undefined) member.punchCycleOpen = true
    deps.punchCounters.punchAttempts += 1
  }

  const onPingUnanswered = (nodeId: string): void => {
    const member = deps.members.get(nodeId.toLowerCase())
    if (member === undefined || member.state !== 'eligible') return
    member.directMissedPings += 1
    if (member.directMissedPings < 2) return
    if (member.directActive) {
      deps.punchCounters.udpKeepaliveTimeouts += 1
      demoteDirect(member, 'path-lost', 'keepalive unanswered ×2', 'path-lost', true)
    } else {
      member.directGoodStreak = 0
    }
  }

  const onRttSample = (nodeId: string, rtt: number): void => {
    if (deps.isForceRelay()) return
    const member = deps.members.get(nodeId.toLowerCase())
    if (member === undefined || member.state !== 'eligible') return
    member.directMissedPings = 0
    const cap = deps.directCap()
    const busy = member.directActive && (deps.getMux()?.hasActiveTraffic(member.nodeId) ?? false)
    if (member.directActive && busy && cap > 0 && rtt > cap) {
      if (member.directPromotedAt > 0 && deps.clock.now() - member.directPromotedAt >= DIRECT_STABLE_RESET_MS) {
        member.relayHoldStep = 0
      }
      return
    }
    const prevSmoothed = member.directSmoothedRtt
    member.directSmoothedRtt =
      prevSmoothed === null ? rtt : prevSmoothed * (1 - DIRECT_EWMA_ALPHA) + rtt * DIRECT_EWMA_ALPHA
    if (member.directActive) {
      if (member.directPromotedAt > 0 && deps.clock.now() - member.directPromotedAt >= DIRECT_STABLE_RESET_MS) {
        member.relayHoldStep = 0
      }
      if (cap > 0 && rtt > cap && prevSmoothed !== null && prevSmoothed > cap) {
        demoteDirect(member, 'rtt-cap', `rtt ${rtt}ms over cap ${cap}ms`)
        return
      }
      if (member.directMode === 'p2p') applyArqProfile(member, 'p2p', false)
      return
    }
    if (deps.clock.now() < member.peerRelayHoldUntil) {
      member.directGoodStreak = 0
      return
    }
    if (cap <= 0) {
      promoteDirect(member)
      return
    }
    const tuning = deps.getActivePeerTuning()
    if (rtt <= cap * tuning.directPromoteRatio) {
      member.directGoodStreak += 1
      if (member.directGoodStreak >= tuning.directPromoteStreak) {
        promoteDirect(member)
      } else {
        deps.getPunch()?.triggerFastProbe(member.nodeId, false)
      }
      return
    }
    member.directGoodStreak = 0
    if (!member.directDemoted && rtt > cap) {
      member.directDemoted = true
      member.directDemoteReason = 'rtt-cap'
      member.lastDirectDemoteReason = 'rtt-cap'
      member.path = 'relay'
      deps.punchCounters.directDemotions.rttCap += 1
      reportDirectDrop(member, 'direct_demoted_rtt')
      deps.log(`peer engine: direct ${member.nodeId} rtt ${rtt}ms over cap ${cap}ms — relaying`)
      schedulePathReport()
    }
  }

  const onDirectLost = (nodeId: string): void => {
    const member = deps.members.get(nodeId)
    if (member === undefined) return
    deps.log(`peer engine: direct lost ${nodeId} — relaying`)
    deps.punchCounters.directLost += 1
    reportDirectDrop(member, 'direct_lost')
    armRelayHold(member)
    member.path = 'relay'
    switchPeerToRelay(member, true)
    // A specific demote (rtt-cap / arq-stalled) that already fired in this
    // outage owns the history; the later loss deadline must not flatten it to
    // the generic path-lost. A fresh outage after recovery starts clean.
    if (!(member.directDemoted && member.lastDirectDemoteReason !== null)) {
      member.lastDirectDemoteReason = member.directDemoteReason ?? 'path-lost'
    }
    const natType = deps.getNatType()
    const needsRebuildPunch = member.directPreservedAcrossLanChange
      || (member.natType === 'symmetric' && member.lastReflexive !== null && (natType === 'cone' || natType === 'public'))
    member.directPreservedAcrossLanChange = false
    member.directMode = null
    member.directSmoothedRtt = null
    member.directGoodStreak = 0
    member.directDemoted = false
    member.directDemoteReason = null
    member.directActive = false
    member.directMissedPings = 0
    schedulePathReport()
    if (!deps.isStopped() && deps.getGatewayState() === 'authorized' && !deps.isForceRelay()) {
      deps.maybeProbeStunOnDirectLost()
      const punch = deps.getPunch()
      if (
        needsRebuildPunch
        && punch !== null
        && member.state === 'eligible'
        && (member.lastLanEndpoints.length > 0 || member.lastReflexive !== null)
      ) {
        try {
          punch.beginPunch({
            ...buildPunchPeerInfo(member),
            preserveLearnedEndpoint: true,
            predictedRetryBudget: 2,
          })
        } catch {}
      }
    }
  }

  const onEncryptedFrame = (header: PeerFrameHeader, plaintext: Uint8Array): void => {
    const m = deps.members.get(header.srcNodeId.toLowerCase())
    deps.getMux()?.handleOpenedFrame(header, plaintext)
    if (m !== undefined && !deps.isForceRelay()) {
      const now = deps.clock.now()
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
      const cap = deps.directCap()
      const tuning = deps.getActivePeerTuning()
      if (
        !m.directActive &&
        now >= m.peerRelayHoldUntil &&
        (cap <= 0 || m.directSmoothedRtt === null || m.directSmoothedRtt <= cap * tuning.directPromoteRatio)
      ) {
        deps.getPunch()?.triggerFastProbe(m.nodeId, true)
      }
    }
  }

  const onDirectStalled = (peerNodeId: string): void => {
    if (deps.isStopped()) return
    const m = deps.members.get(peerNodeId.toLowerCase())
    if (m !== undefined && m.state === 'eligible' && m.directActive) {
      demoteDirect(m, 'path-lost', 'direct arq stalled', 'arq-stalled')
    }
  }

  const onPeerRelayDemoted = (peerNodeId: string): void => {
    if (deps.isStopped()) return
    const member = deps.members.get(peerNodeId.toLowerCase())
    if (member === undefined) return
    armRelayHold(member)
    member.peerRelayDemotedAt = deps.clock.now()
    member.path = 'relay'
    member.directActive = false
    member.directDemoted = true
    member.directDemoteReason = 'peer-relay'
    member.lastDirectDemoteReason = 'peer-relay'
    member.directGoodStreak = 0
    deps.punchCounters.directDemotions.peerRelay += 1
    applyArqProfile(member, 'relay', true)
    schedulePathReport()
    deps.log(`peer engine: peer ${member.nodeId} demoted to relay — syncing local path`)
  }

  const stopPathReport = (): void => {
    if (pathReportTimer !== null) {
      deps.clock.clearTimeout(pathReportTimer)
      pathReportTimer = null
    }
  }

  const resetSession = (): void => {
    clearAllPendingPunchTimers()
    clearAllGoneGraceTimers()
    stopPathReport()
    pathReportDebounceSlot.cancel()
  }

  const dispose = (): void => {
    clearAllPendingPunchTimers()
    clearAllGoneGraceTimers()
    stopPathReport()
    pathReportDebounceSlot.dispose()
  }

  return {
    clearPendingPunchTimer,
    clearAllPendingPunchTimers,
    scheduleDelayedPunchCoordinate,
    clearGoneGrace,
    armGoneGrace,
    currentPathRttMs,
    sendPathReport,
    schedulePathReport,
    armPathReport,
    refreshSymmetricPeersForLocalNat,
    repunchEligiblePeers,
    resetPeerForReanchor,
    reconcilePeersForSelfLanChange,
    announcePeer,
    memberGone,
    applyArqProfile,
    applyGatewayPeerTuning,
    switchAllPeersToRelay,
    onDirectReady,
    onDirectEndpointChanged,
    onPunchFallback,
    onPunchAttempt,
    onRttSample,
    onPingUnanswered,
    onDirectLost,
    onEncryptedFrame,
    onDirectStalled,
    onPeerRelayDemoted,
    resetSession,
    dispose,
  }
}
