/**
 * PeerEngine — 本机作为 peer 节点加入虚拟网络的薄协调门面。
 * 四个同目录协作者按协议职责边界分工：
 * - `engine-network-stun.ts`：网卡枚举、本地地址变更监测与 STUN 探测生命周期
 * - `engine-control-channel.ts`：网关 `/peer/v1/ws` 信令、退避重连与控制消息分发
 * - `engine-punch-scheduler.ts`：UDP 打洞调度、直连升降级状态机与 ARQ 传输配置
 * - `engine-mounts.ts`：远端虚拟服务端挂载、容量封顶与离线节点追踪
 */

import { randomBytes } from 'node:crypto'
import type { Socket as DgramSocket } from 'node:dgram'
import { hostname as osHostname } from 'node:os'

import { parseInviteUri, signGatewayLeave } from './crypto.js'
import type { PeerIdentityKeyPair } from './crypto.js'
import type { PeerNatType } from './punch.js'
import { PeerMux } from './mux.js'
import {
  evaluatePeerVersionSync,
  maxSemver,
  parseSemver,
  PEER_WIRE_COMPAT_LEVEL,
} from './version-sync.js'
import type { PeerVersionSyncEvaluation } from './version-sync.js'
import {
  readPeerNetwork,
  readPeerRevokedNotice,
  repinPeerKey,
  setPeerNodeDisabled,
  setPeerPreferredRelay,
  verifyOrPinPeerKey,
  writePeerNetwork,
  writePeerRevokedNotice,
} from '../state-store.js'
import type { PeerRevokedNotice } from '../state-store.js'
import type { RelayPool } from '../relay-pool.js'
import { PeerEdgeRelay, RelayLineReporter, relayLineKey } from './edge-relay.js'
import type { RelayEdgeProbe } from './edge-relay.js'
import type { HostedPwaGuidance } from '../hosted-pwa/guidance.js'
import type { NetworkInterfacesDict } from '../network-interfaces.js'
import { createPeerMountLifecycle } from './engine-mounts.js'
import type { PeerOfflineRecord } from './engine-mounts.js'
import { createPeerNetworkStunController } from './engine-network-stun.js'
import type { PeerStunProbeStatus } from './engine-network-stun.js'
import {
  arqProfileForPath,
  canonicalEndpoints,
  createEmptyPunchCounters,
  createPeerPunchScheduler,
  DEFAULT_PEER_TUNING,
  hasRemovedOrReplacedEndpoint,
  parsePeerTuning,
} from './engine-punch-scheduler.js'
import type {
  ArqTransportProfile,
  PeerDirectDemoteDetailReason,
  PeerDirectDemoteReason,
  PeerEnginePunchTimings,
  PeerMemberPath,
  PeerMemberRecord,
  PeerMemberState,
  PeerPunchCounters,
  PeerTuningConfig,
} from './engine-punch-scheduler.js'
import {
  createPeerControlChannel,
  parseConnSeq,
} from './engine-control-channel.js'
import type {
  AnnouncePeerPayload,
  PeerControlChannel,
  PeerGatewayState,
} from './engine-control-channel.js'

export { arqProfileForPath, DEFAULT_PEER_TUNING, parsePeerTuning }
export type {
  ArqTransportProfile,
  PeerDirectDemoteDetailReason,
  PeerDirectDemoteReason,
  PeerEnginePunchTimings,
  PeerGatewayState,
  PeerMemberPath,
  PeerMemberState,
  PeerOfflineRecord,
  PeerPunchCounters,
  PeerStunProbeStatus,
  PeerTuningConfig,
}

export interface PeerEnginePeerStatus {
  nodeId: string
  name: string
  state: PeerMemberState
  path: PeerMemberPath
  natType: PeerNatType | null
  rttMs: number | null
  mounted: boolean
  directRttMs: number | null
  directDemoted: boolean
  directDemoteReason: PeerDirectDemoteReason | null
  lastDirectDemoteReason: PeerDirectDemoteDetailReason | null
  pluginVersion: string | null
}

export interface PeerEngineStatus {
  nodeId: string
  gatewayState: PeerGatewayState
  deniedReason?: string | null
  pauseReason?: 'member' | 'quota' | null
  relayQuotaExhausted?: boolean
  revokedNotice?: PeerRevokedNotice | null
  networkId: string | null
  maxPeers: number | null
  natType: PeerNatType | null
  stunProbeStatus: PeerStunProbeStatus
  stunProbeLatencyMs: number | null
  punchCounters: PeerPunchCounters
  peers: PeerEnginePeerStatus[]
  directCapMs: number
  directCapSource: 'gateway' | 'default'
  forceRelay: boolean
  relayRoute: string | null
  preferredRelayId?: string | null
  relayEdgeProbes?: readonly RelayEdgeProbe[]
  peerTuning: PeerTuningConfig
  versionSync: PeerVersionSyncEvaluation
}

export interface PeerEngineOptions {
  stateFile: string
  identity: Pick<PeerIdentityKeyPair, 'publicKeyHex' | 'privateKeyHex' | 'nodeId'>
  relayPool: RelayPool
  relayHandler: () => ((req: import('node:http').IncomingMessage, res: import('node:http').ServerResponse) => Promise<void>) | undefined
  relaySecret: () => string
  serverName: () => string
  udpSocket?: DgramSocket
  udpProbe?: { primaryPort: number; altPort?: number } | null
  punch?: PeerEnginePunchTimings
  pathReportMs?: number
  stunKeepFreshMs?: number
  stunProbeTimeoutMs?: number
  leaveTimeoutMs?: number
  wsReconnectBaseMs?: number
  wsReconnectMaxMs?: number
  wsAuthTimeoutMs?: number
  fetchImpl?: typeof fetch
  clock?: { now(): number; setTimeout(fn: () => void, ms: number): unknown; clearTimeout(handle: unknown): void }
  log?: (line: string) => void
  debug?: (line: string) => void
  /** 测试注入的网卡读取器——生产不传，默认走 safeNetworkInterfaces()。 */
  networkInterfaces?: () => NetworkInterfacesDict
  directMaxRttMs?: () => number
  pluginVersion?: () => string
  recommendedGatewayVersion?: () => string
  relayHandlerWaitMs?: number
  /** When set, restricts multi-edge relay probing and routing strictly to the matching official gateway origin. */
  edgeRelayOrigin?: string | null
  onHostedFrame?: (bytes: Buffer) => void
  onHostedReceiveReady?: (edge: { origin: string; generation: number }) => void
  onHostedGuidance?: (guidance: HostedPwaGuidance | null) => void
  onHostedUpdated?: () => void
  onLeave?: () => void
  onTelemetryError?: (ev: {
    subsystem: 'peer_ws' | 'peer_punch' | 'peer_relay'
    errorCode:
      | 'key_mismatch'
      | 'ws_handshake_failed'
      | 'ws_keepalive_timeout'
      | 'ws_denied'
      | 'version_incompatible'
      | 'punch_timeout'
      | 'stun_probe_failed'
      | 'punch_zero_candidates'
      | 'punch_symmetric_mismatch'
      | 'punch_hello_timeout'
      | 'punch_ack_timeout'
      | 'udp_keepalive_timeout'
      | 'direct_demoted_rtt'
      | 'direct_demoted_path_lost'
      | 'direct_demoted_arq_stalled'
      | 'direct_lost'
      | 'quota_exceeded'
  }) => void
}

export interface PeerEngineLeaveResult {
  ok: true
  gatewaySynced: boolean
}

export interface PeerEngine {
  joinNetwork(inviteUri: string, joinPermit?: string, options?: { preferredRelayId?: string | null }): Promise<{ ok: true } | { ok: false; code: string }>
  pairingIdentity(): { publicKeyHex: string; deviceName: string }
  resumeFromState(): boolean
  leaveNetwork(): Promise<PeerEngineLeaveResult>
  dismissRevokedNotice(): void
  setNodeDisabled(nodeId: string, disabled: boolean): void
  setPreferredRelay?(relayId: string | null): void
  trustPeer(nodeId: string): boolean
  announceSelfName(name: string): void
  reprobePunch(): void
  refreshMounts(): void
  sendHostedFrame?(bytes: Uint8Array): boolean
  hostedContext?(): { gatewayOrigin: string | null; networkId: string | null; relayId: string | null; generation: number | undefined }
  offlinePeers?(): readonly PeerOfflineRecord[]
  status(): PeerEngineStatus
  stop(): void
}

const realClock = {
  now: () => Date.now(),
  setTimeout: (fn: () => void, ms: number) => setTimeout(fn, ms),
  clearTimeout: (handle: unknown) => clearTimeout(handle as ReturnType<typeof setTimeout>),
}

const EDGE_HEALTH_INTERVAL_MS = 1_500
const STUN_KEEP_FRESH_MS = 60_000

const resolvePositiveMs = (value: unknown, fallback: number): number =>
  typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : fallback

function buildVersionSync(
  options: PeerEngineOptions,
  control: PeerControlChannel,
  peerVersions: Array<string | null>,
): PeerVersionSyncEvaluation {
  const selfPluginVersion = parseSemver(options.pluginVersion?.())?.normalized ?? (options.pluginVersion?.() ?? '')
  const recommendedGatewayVersion =
    parseSemver(options.recommendedGatewayVersion?.())?.normalized ?? (options.recommendedGatewayVersion?.() ?? '')
  const maxPeerPluginVersion = maxSemver(...peerVersions)
  const gatewayVersion = control.getGatewayVersion()
  const recommendedPluginVersion = control.getRecommendedPluginVersion()
  const gatewayWireCompatLevel = control.getGatewayWireCompatLevel()
  if (control.hasReceivedWelcome() || gatewayVersion !== null) {
    return evaluatePeerVersionSync({
      pluginVersion: selfPluginVersion,
      recommendedGatewayVersion,
      gatewayVersion,
      recommendedPluginVersion,
      maxPeerPluginVersion,
      gatewayWireCompatLevel,
    })
  }
  const hasSelf = parseSemver(selfPluginVersion) !== null
  const fallbackEval = hasSelf
    ? evaluatePeerVersionSync({
        pluginVersion: selfPluginVersion,
        recommendedGatewayVersion,
        gatewayVersion: recommendedGatewayVersion || '0.0.0',
        recommendedPluginVersion,
        maxPeerPluginVersion,
        gatewayWireCompatLevel,
      })
    : null
  return {
    pluginVersion: selfPluginVersion,
    gatewayVersion: null,
    recommendedGatewayVersion,
    wireCompatLevel: gatewayWireCompatLevel ?? PEER_WIRE_COMPAT_LEVEL,
    gatewayOutdated: false,
    pluginOutdated:
      fallbackEval !== null &&
      maxSemver(recommendedPluginVersion, maxPeerPluginVersion) !== null &&
      fallbackEval.pluginOutdated,
    newerPluginVersion: fallbackEval?.newerPluginVersion ?? null,
    inferredLegacyGateway: false,
  }
}

function createInitialMemberRecord(
  nodeId: string,
  info: AnnouncePeerPayload,
  selfWsEpoch: number,
  selfLanEpoch: number,
): PeerMemberRecord {
  return {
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
  }
}

function updateMemberFieldsFromAnnouncement(member: PeerMemberRecord, info: AnnouncePeerPayload): void {
  if (typeof info.name === 'string' && info.name.trim() !== '') member.name = info.name.trim()
  if ('pluginVersion' in info && info.pluginVersion !== undefined) {
    member.pluginVersion = parseSemver(info.pluginVersion)?.normalized ?? null
  }
  member.lastLanEndpoints = Array.isArray(info.lanEndpoints)
    ? info.lanEndpoints.filter((e) => typeof e === 'string')
    : member.lastLanEndpoints
  if ('reflexiveEndpoint' in info && info.reflexiveEndpoint !== undefined) {
    member.lastReflexive = typeof info.reflexiveEndpoint === 'string' && info.reflexiveEndpoint !== ''
      ? info.reflexiveEndpoint
      : null
  }
  if ('natType' in info && info.natType !== undefined) {
    member.natType = info.natType
    member.portDelta = info.natType === 'symmetric' && 'portDelta' in info ? info.portDelta : undefined
  } else if ('portDelta' in info && info.portDelta !== undefined) {
    member.portDelta = info.portDelta
  }
}

class PeerEngineImpl implements PeerEngine {
  private readonly options: PeerEngineOptions
  private readonly runtimeId = randomBytes(16).toString('hex')
  private readonly clock: NonNullable<PeerEngineOptions['clock']>
  private readonly fetchImpl: typeof fetch
  private readonly log: (msg: string) => void
  private readonly identity: PeerEngineOptions['identity']
  private readonly stateFile: string
  private readonly pathReportMs: number
  private readonly stunKeepFreshMs: number
  private readonly wsAuthTimeoutMs: number

  private stopped = false
  private mux: PeerMux | null = null
  private edgeRelayEnabled = true
  private gatewayMaxRelayFrameBytes = 1200
  private edgeMaxRelayFrameBytes = 1200
  private pathReportTimer: unknown = null
  private edgeHealthTimer: unknown = null
  private readonly pathReportArmed = { timer: null as unknown }
  private readonly goneGraceTimers = new Map<string, unknown>()
  private readonly members = new Map<string, PeerMemberRecord>()
  private readonly punchCounters: PeerPunchCounters = createEmptyPunchCounters()

  private readonly mounts: ReturnType<typeof createPeerMountLifecycle>
  private readonly networkStun: ReturnType<typeof createPeerNetworkStunController>
  private readonly punchScheduler: ReturnType<typeof createPeerPunchScheduler>
  private readonly control: PeerControlChannel
  private readonly edgeRelay: PeerEdgeRelay
  private readonly relayLineReporter: RelayLineReporter

  constructor(options: PeerEngineOptions) {
    this.options = options
    this.clock = options.clock ?? realClock
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch
    this.log = options.log ?? (() => {})
    this.identity = {
      publicKeyHex: options.identity.publicKeyHex,
      privateKeyHex: options.identity.privateKeyHex,
      nodeId: options.identity.nodeId.toLowerCase(),
    }
    this.stateFile = options.stateFile
    this.pathReportMs = options.pathReportMs ?? 15_000
    this.stunKeepFreshMs = resolvePositiveMs(options.stunKeepFreshMs, STUN_KEEP_FRESH_MS)
    this.wsAuthTimeoutMs = options.wsAuthTimeoutMs ?? 10_000
    if (!Number.isInteger(this.wsAuthTimeoutMs) || this.wsAuthTimeoutMs < 1 || this.wsAuthTimeoutMs > 2_147_483_647) {
      throw new TypeError('peer engine: invalid wsAuthTimeoutMs')
    }

    this.mounts = createPeerMountLifecycle({
      stateFile: this.stateFile,
      selfNodeId: this.identity.nodeId,
      relayPool: options.relayPool,
      getMembers: () => this.members,
      createFetchForPeer: (nodeId) => (this.mux === null ? null : (this.mux.createFetchForPeer(nodeId) as unknown) as typeof fetch),
      isStopped: () => this.stopped,
      getGatewayState: () => this.control.getGatewayState(),
      log: this.log,
    })

    this.networkStun = createPeerNetworkStunController({
      stateFile: this.stateFile,
      identity: this.identity,
      clock: this.clock,
      udpProbe: options.udpProbe,
      stunProbeTimeoutMs: options.stunProbeTimeoutMs,
      stunKeepFreshMs: this.stunKeepFreshMs,
      networkInterfaces: options.networkInterfaces,
      log: this.log,
      onStunProbeStarted: () => { this.punchCounters.stunProbes += 1 },
      onStunProbeFailed: () => {
        this.punchCounters.stunFailures += 1
        try { options.onTelemetryError?.({ subsystem: 'peer_punch', errorCode: 'stun_probe_failed' }) } catch {}
      },
      isStopped: () => this.stopped,
      isAuthorized: () => this.control.getGatewayState() === 'authorized',
      isForceRelay: () => this.control.getForceRelay(),
      getConnEpoch: () => this.control.getConnEpoch(),
      getNetworkId: () => this.control.getNetworkId(),
      getPunch: () => this.punchScheduler.getPunch(),
      isEdgeRelayEnabled: () => this.edgeRelayEnabled,
      getEdgeRelayGeneration: () => this.edgeRelay.generation,
      getEdgeStunRoute: () => this.edgeRelay.stunRoute,
      onEdgeLocalEgressTag: (tag) => { this.edgeRelay.setLocalEgressTag(tag) },
      onEdgeRefresh: () => { this.edgeRelay.refresh() },
      onLocalNatPredictionChanged: () => { this.punchScheduler.refreshSymmetricPeersForLocalNat() },
      onLanChangedRepunch: () => { this.punchScheduler.repunchEligiblePeers() },
      hasInactiveEligiblePeer: () => [...this.members.values()].some((m) => m.state === 'eligible' && !m.directActive),
    })

    this.punchScheduler = createPeerPunchScheduler({
      stateFile: this.stateFile,
      identity: this.identity,
      clock: this.clock,
      udpSocket: options.udpSocket,
      punchTimings: options.punch,
      networkInterfaces: options.networkInterfaces,
      directMaxRttMs: options.directMaxRttMs,
      members: this.members,
      punchCounters: this.punchCounters,
      log: this.log,
      onTelemetryError: options.onTelemetryError,
      isStopped: () => this.stopped,
      isAuthorized: () => this.control.getGatewayState() === 'authorized',
      isForceRelay: () => this.control.getForceRelay(),
      getConnEpoch: () => this.control.getConnEpoch(),
      getLocalNatType: () => this.networkStun.getNatType(),
      getCapFromGateway: () => this.control.getCapFromGateway(),
      getMux: () => this.mux,
      schedulePathReport: this.schedulePathReport,
      onDirectLostRefreshStun: () => { this.networkStun.triggerLossStunRefresh() },
      onSocketRecoveredRefreshStun: () => {
        const edge = this.edgeRelayEnabled ? this.edgeRelay.stunRoute : null
        this.networkStun.runStunProbeOnce(edge === null ? this.networkStun.getLastWelcomeStun() : edge.stun, edge ?? undefined, true)
      },
      cancelStunProbeFlight: () => { this.networkStun.cancelStunProbeFlight() },
      resetLossStunCooldown: () => { this.networkStun.resetLossStunCooldown() },
    })

    this.control = createPeerControlChannel({
      runtimeId: this.runtimeId,
      stateFile: this.stateFile,
      identity: this.identity,
      clock: this.clock,
      hasCustomClock: options.clock !== undefined,
      wsReconnectBaseMs: options.wsReconnectBaseMs ?? 1_000,
      wsReconnectMaxMs: options.wsReconnectMaxMs ?? 30_000,
      wsAuthTimeoutMs: this.wsAuthTimeoutMs,
      edgeRelayOrigin: options.edgeRelayOrigin,
      serverName: options.serverName,
      pluginVersion: options.pluginVersion,
      recommendedGatewayVersion: options.recommendedGatewayVersion,
      log: this.log,
      onHostedFrame: options.onHostedFrame,
      onHostedGuidance: options.onHostedGuidance,
      onHostedUpdated: options.onHostedUpdated,
      onTelemetryError: options.onTelemetryError,
      isStopped: () => this.stopped,
      getLanEndpoints: () => this.punchScheduler.getPunch()?.lanEndpoints() ?? [],
      isEdgeRelayEnabled: () => this.edgeRelayEnabled,
      handleEdgeControl: (msg) => this.edgeRelay.handle(msg),
      resetEdgeRelay: () => { this.edgeRelay.reset(); this.relayLineReporter?.reset() },
      trySendEdgeHostedFrame: (bytes) => this.edgeRelay.sendHostedFrame(bytes),
      hasEdgeRelayRoute: () => this.edgeRelay.relayId !== null,
      hasMux: () => this.mux !== null,
      handleMuxGatewayFrame: (data) => { this.mux?.handleGatewayFrame(data) },
      setMuxPeerName: (id, name) => { this.mux?.setPeerName(id, name) },
      syncMuxRelayFrameLimit: this.syncMuxRelayFrameLimit,
      setGatewayMaxRelayFrameBytes: (bytes) => { this.gatewayMaxRelayFrameBytes = bytes },
      getMembers: () => this.members,
      announcePeer: this.announcePeer,
      memberGone: this.memberGone,
      clearOfflinePeersAndUnmount: () => { this.mounts.clearOfflinePeers(true) },
      updateMountedName: (id, name) => { this.mounts.updateMountedName(id, name) },
      refreshMounts: () => { this.mounts.refreshMounts() },
      clearGoneGrace: this.clearGoneGrace,
      armGoneGrace: this.armGoneGrace,
      clearAllPendingPunchTimers: () => { this.punchScheduler.clearAllPendingPunchTimers() },
      scheduleDelayedPunch: (peerId, pubHex, reflexive, delayMs, onReady) => {
        this.punchScheduler.scheduleDelayedPunch(peerId, pubHex, reflexive, delayMs, onReady)
      },
      switchAllPeersToRelay: () => { this.punchScheduler.switchAllPeersToRelay() },
      applyGatewayPeerTuning: (raw) => { this.punchScheduler.applyGatewayPeerTuning(raw) },
      repunchEligiblePeers: (opts) => { this.punchScheduler.repunchEligiblePeers(opts) },
      readNetworkInterfaces: () => this.networkStun.readNetworkInterfaces(),
      syncSelfLanKey: (nets, opts) => this.networkStun.syncSelfLanKey(nets, opts),
      startAddressWatch: (activeWs, continuity, initialNets, isCurrent) => {
        this.networkStun.startAddressWatch(activeWs, continuity, initialNets, isCurrent)
      },
      stopAddressWatch: () => { this.networkStun.stopAddressWatch() },
      cancelStunProbeFlight: () => { this.networkStun.cancelStunProbeFlight() },
      resetLossStunCooldown: () => { this.networkStun.resetLossStunCooldown() },
      invalidateStunEpoch: () => { this.networkStun.invalidateStunEpoch() },
      getLastWelcomeStun: () => this.networkStun.getLastWelcomeStun(),
      setLastWelcomeStun: (stun) => { this.networkStun.setLastWelcomeStun(stun) },
      runStunProbeOnce: (stun) => { this.networkStun.runStunProbeOnce(stun) },
      applyNatUpdated: (rawNat) => { this.networkStun.applyNatUpdated(rawNat) },
      clearLocalNatType: () => { this.networkStun.setNatType(null) },
      armPathReport: this.armPathReport,
      armEdgeHealth: this.armEdgeHealth,
      schedulePathReport: this.schedulePathReport,
      resetActiveSession: this.resetActiveSession,
    })

    this.edgeRelay = new PeerEdgeRelay({
      identity: this.identity,
      control: this.control.sendControl,
      receive: this.control.receiveRelayFrame,
      onHostedFrame: options.onHostedFrame,
      routeChanged: (nodeId) => {
        this.relayLineReporter?.routeChanged(nodeId)
        this.mux?.relayRouteChanged(nodeId)
      },
      receiveRouteChanged: (edge) => {
        this.edgeMaxRelayFrameBytes = edge === null ? 1200 : edge.maxFrameBytes
        this.syncMuxRelayFrameLimit()
        this.networkStun.cancelStunProbeFlight()
        this.networkStun.resetLossStunCooldown()
        if (edge === null) {
          this.networkStun.invalidateStunEpoch()
          this.networkStun.runStunProbeOnce(this.networkStun.getLastWelcomeStun())
        } else {
          this.networkStun.runStunProbeOnce(edge.stun, edge)
          options.onHostedReceiveReady?.({ origin: edge.origin, generation: edge.generation })
        }
      },
      onSenderFrameLimit: (maxFrameBytes) => {
        this.edgeMaxRelayFrameBytes = maxFrameBytes
        this.syncMuxRelayFrameLimit()
      },
    })

    const getMux = (): PeerMux | null => this.mux
    this.relayLineReporter = new RelayLineReporter({
      get relayId() { return edgeRelayRef.relayId },
      get generation() { return edgeRelayRef.generation },
      activeSendLines: (relayId) => this.edgeRelay.activeSendLines(relayId),
      routeLine: (nodeId) => this.edgeRelay.routeLine(nodeId),
      resetDataPlaneWindow: (relayId) => this.edgeRelay.resetDataPlaneWindow(relayId),
      reportDataPlaneSample: (sample) => this.edgeRelay.reportDataPlaneSample(sample),
    }, (lineKey) => {
      const mux = getMux()
      return mux?.collectRelayArqTelemetry(lineKey) ?? null
    }, (lineKey) => {
      const mux = getMux()
      mux?.forgetRelayArqTelemetry(lineKey)
    })
    const edgeRelayRef = this.edgeRelay
  }

  private clearGoneGrace = (nodeId: string): void => {
    const key = nodeId.toLowerCase()
    const timer = this.goneGraceTimers.get(key)
    if (timer !== undefined) {
      this.clock.clearTimeout(timer)
      this.goneGraceTimers.delete(key)
    }
  }

  private effectiveRelayFrameBytes(): number {
    if (!this.edgeRelayEnabled || this.edgeRelay.relayId === null) return this.gatewayMaxRelayFrameBytes
    return Math.min(this.gatewayMaxRelayFrameBytes, this.edgeMaxRelayFrameBytes)
  }

  private syncMuxRelayFrameLimit = (): void => {
    this.mux?.setGatewayMaxRelayFrameBytes(this.effectiveRelayFrameBytes())
  }

  private sendGatewayBinary = (bytes: Uint8Array): string | null => {
    if (this.edgeRelayEnabled) {
      const line = this.edgeRelay.trySendLine(bytes)
      if (line !== null) return relayLineKey(line.relayId, line.generation)
    }
    this.control.sendWsBinary(bytes)
    return null
  }

  private sendPathReport = (): void => {
    if (this.stopped || this.control.getGatewayState() !== 'authorized' || !this.control.isWsOpen()) return
    this.control.sendControl({ type: 'path-report', peers: this.punchScheduler.currentPeerPaths() })
  }

  private schedulePathReport = (): void => {
    if (this.stopped || this.pathReportArmed.timer !== null) return
    this.pathReportArmed.timer = this.clock.setTimeout(() => {
      this.pathReportArmed.timer = null
      this.sendPathReport()
    }, 200)
  }

  private markMismatch(member: PeerMemberRecord): void {
    member.state = 'identity-mismatch'
    member.path = 'blocked'
    this.mounts.unmountPeer(member, false)
    this.mux?.dropSession(member.nodeId)
    this.punchScheduler.getPunch()?.dropPeer(member.nodeId)
    this.schedulePathReport()
    this.log(`peer engine: TOFU key-mismatch for ${member.nodeId} — blocked locally until trustPeer()`)
    try { this.options.onTelemetryError?.({ subsystem: 'peer_ws', errorCode: 'key_mismatch' }) } catch {}
  }

  private memberGone = (nodeId: string, transient = true): void => {
    const normalizedId = nodeId.toLowerCase()
    this.punchScheduler.clearPendingPunchTimer(normalizedId)
    this.edgeRelay.removePeer(nodeId)
    const member = this.members.get(normalizedId)
    if (member === undefined) return
    this.mounts.unmountPeer(member, transient)
    this.mux?.dropSession(member.nodeId)
    this.punchScheduler.getPunch()?.dropPeer(member.nodeId)
    this.members.delete(member.nodeId)
    this.schedulePathReport()
  }

  private armGoneGrace = (existingId: string): void => {
    if (this.goneGraceTimers.has(existingId)) return
    const timer = this.clock.setTimeout(() => {
      this.goneGraceTimers.delete(existingId)
      if (!this.stopped && this.control.getGatewayState() === 'authorized' && this.members.has(existingId)) {
        this.memberGone(existingId)
      }
    }, 20_000)
    ;(timer as { unref?: () => void } | undefined)?.unref?.()
    this.goneGraceTimers.set(existingId, timer)
  }

  private armPathReport = (): void => {
    if (this.pathReportTimer !== null || this.stopped) return
    const tick = (): void => {
      this.pathReportTimer = null
      this.sendPathReport()
      if (!this.stopped && this.control.getGatewayState() === 'authorized') {
        this.networkStun.maybeRefreshStunOnTick()
        this.pathReportTimer = this.clock.setTimeout(tick, this.pathReportMs)
      }
    }
    this.pathReportTimer = this.clock.setTimeout(tick, this.pathReportMs)
  }

  private armEdgeHealth = (): void => {
    if (this.edgeHealthTimer !== null || this.stopped) return
    const schedule = (): void => {
      const timer = this.clock.setTimeout(() => {
        this.edgeHealthTimer = null
        if (this.stopped || this.control.getGatewayState() !== 'authorized') return
        if (this.edgeRelayEnabled && this.mux !== null) this.relayLineReporter?.report()
        schedule()
      }, EDGE_HEALTH_INTERVAL_MS)
      ;(timer as { unref?: () => void } | undefined)?.unref?.()
      this.edgeHealthTimer = timer
    }
    schedule()
  }

  private startPunchForAnnouncedPeer(
    member: PeerMemberRecord,
    ctx: {
      isNewMember: boolean
      oldLan: string[]
      oldReflexive: string | null
      endpointsChanged: boolean
      connSeqChanged: boolean
      continuityChanged: boolean
      selfWsEpochChanged: boolean
      selfLanEpochChanged: boolean
      liveDirectAcrossGatewayRestart: boolean
      resetMux: boolean
      nets: NetworkInterfacesDict | null
    },
  ): void {
    const punch = this.punchScheduler.getPunch()
    if (punch === null || this.mux === null) return
    const keepAliveMs = this.options.punch?.keepAliveMs ?? 5_000
    const pState = punch.peerState(member.nodeId)
    const keepDirectOrPunching =
      pState !== null &&
      (pState.state === 'punching' ||
        (pState.state === 'direct' && pState.recentRxAgeMs !== null && pState.recentRxAgeMs <= keepAliveMs))
    const endpointReplacedOrRemoved = ctx.endpointsChanged
      && hasRemovedOrReplacedEndpoint(ctx.oldLan, ctx.oldReflexive, member.lastLanEndpoints, member.lastReflexive)
    const reflexiveArrived = !ctx.isNewMember && ctx.oldReflexive === null && member.lastReflexive !== null
    const shouldReanchor = (ctx.selfWsEpochChanged && !ctx.liveDirectAcrossGatewayRestart)
      || ctx.selfLanEpochChanged
      || (ctx.connSeqChanged && !ctx.liveDirectAcrossGatewayRestart)
      || (ctx.continuityChanged && !ctx.liveDirectAcrossGatewayRestart)
      || endpointReplacedOrRemoved
      || (ctx.endpointsChanged && pState?.state === 'direct' && !keepDirectOrPunching)
    if (shouldReanchor) {
      const reason = ctx.connSeqChanged
        ? 'connSeq changed'
        : ctx.selfWsEpochChanged || ctx.selfLanEpochChanged
          ? 'local network changed'
          : 'endpoints changed'
      this.punchScheduler.resetPeerForReanchor(member, reason, ctx.resetMux)
      if (!ctx.resetMux) this.mux.relayRouteChanged(member.nodeId)
    }
    try {
      punch.beginPunch(this.punchScheduler.buildPunchPeerInfo(member, reflexiveArrived))
      this.log(`peer engine: beginPunch(${member.nodeId}) candidates=${member.lastLanEndpoints.length + (member.lastReflexive !== null ? 1 : 0)} ours=${punch.lanEndpoints(ctx.nets).length}`)
    } catch (err) {
      this.log(`peer engine: beginPunch refused for ${member.nodeId}: ${err instanceof Error ? err.message : String(err)}`)
    }
  }

  private announcePeer = (info: AnnouncePeerPayload): void => {
    if (this.stopped || this.control.getNetworkId() === null || this.mux === null) return
    const nodeId = info.nodeId.toLowerCase()
    if (nodeId === this.identity.nodeId) return
    this.punchScheduler.clearPendingPunchTimer(nodeId)
    this.clearGoneGrace(nodeId)
    const nets = info.prefetchedNets !== undefined ? info.prefetchedNets : this.networkStun.readNetworkInterfaces()
    const selfLanChanged = this.networkStun.syncSelfLanKey(nets, { triggerRepunch: false })
    if (selfLanChanged) this.punchScheduler.repunchEligiblePeers({ excludeNodeId: nodeId })
    const disabled = readPeerNetwork(this.stateFile)?.disabledNodes?.includes(nodeId) === true
    let member = this.members.get(nodeId)
    const isNewMember = member === undefined
    const oldLan = member?.lastLanEndpoints ?? []
    const oldReflexive = member?.lastReflexive ?? null
    const oldEndpointSet = !isNewMember ? canonicalEndpoints(oldLan, oldReflexive) : null
    if (member === undefined) {
      member = createInitialMemberRecord(nodeId, info, this.control.getSelfWsReanchorEpoch(), this.networkStun.getSelfLanReanchorEpoch())
      this.members.set(nodeId, member)
    }
    updateMemberFieldsFromAnnouncement(member, info)
    const incomingConnSeq = parseConnSeq(info.connSeq)
    const connSeqChanged = !isNewMember && incomingConnSeq !== null && member.lastConnSeq !== null && incomingConnSeq !== member.lastConnSeq
    const previousContinuity = member.continuityId
    if (info.continuityId !== undefined) member.continuityId = info.continuityId
    const sameRuntime = previousContinuity !== null && previousContinuity === member.continuityId
    const continuityChanged = !isNewMember && previousContinuity !== member.continuityId
    if (incomingConnSeq !== null) member.lastConnSeq = incomingConnSeq
    const selfWsEpoch = this.control.getSelfWsReanchorEpoch()
    const selfLanEpoch = this.networkStun.getSelfLanReanchorEpoch()
    const selfWsEpochChanged = !isNewMember && member.reanchoredAtSelfWsEpoch !== selfWsEpoch
    const selfLanEpochChanged = !isNewMember && member.reanchoredAtSelfLanEpoch !== selfLanEpoch
    member.reanchoredAtSelfWsEpoch = selfWsEpoch
    member.reanchoredAtSelfLanEpoch = selfLanEpoch
    const forceRelay = this.control.getForceRelay()
    const keepAliveWindow = this.options.punch?.keepAliveMs ?? 5_000
    const existingPunchState = !forceRelay ? this.punchScheduler.getPunch()?.peerState(nodeId) ?? null : null
    const hasWorkingDirect = member.directActive || (existingPunchState !== null && (
      existingPunchState.state === 'punching' ||
      (existingPunchState.state === 'direct' && existingPunchState.recentRxAgeMs !== null && existingPunchState.recentRxAgeMs <= keepAliveWindow)
    ))
    const liveDirectAcrossGatewayRestart = previousContinuity !== null && member.continuityId !== null && hasWorkingDirect
    const resetMux =
      (continuityChanged && !liveDirectAcrossGatewayRestart) ||
      (connSeqChanged && !sameRuntime && !liveDirectAcrossGatewayRestart) ||
      (selfWsEpochChanged && !(this.control.isSelfWsResumed() && sameRuntime) && !liveDirectAcrossGatewayRestart)
    const endpointsChanged = oldEndpointSet !== null && canonicalEndpoints(member.lastLanEndpoints, member.lastReflexive) !== oldEndpointSet

    if (disabled) {
      member.state = 'disabled'
      this.mounts.unmountPeer(member, false)
      this.mux.dropSession(nodeId)
      this.punchScheduler.getPunch()?.dropPeer(nodeId)
      if (!info.deferMount) this.mounts.refreshMounts()
      return
    }
    const tofu = verifyOrPinPeerKey(this.stateFile, nodeId, info.publicKeyHex)
    if (!tofu.ok) {
      member.publicKeyHex = info.publicKeyHex
      this.markMismatch(member)
      if (!info.deferMount) this.mounts.refreshMounts()
      return
    }
    this.mounts.deleteOfflinePeer(nodeId)
    member.publicKeyHex = info.publicKeyHex
    member.state = 'eligible'
    this.mux.ensureSession(nodeId, info.publicKeyHex, member.name)
    this.mux.setPeerName(nodeId, member.name)
    if (member.mounted) this.mounts.updateMountedName(nodeId, member.name)
    if (!info.deferMount) this.mounts.refreshMounts()
    if (forceRelay) {
      if (connSeqChanged || selfWsEpochChanged || continuityChanged) {
        this.punchScheduler.resetPeerForReanchor(member, connSeqChanged ? 'connSeq changed' : 'local network changed', resetMux)
      }
      member.path = 'relay'
      this.punchScheduler.applyArqProfile(member, 'relay', true)
      this.mux.enableRelayPath(nodeId)
      if (!resetMux && (connSeqChanged || selfWsEpochChanged)) this.mux.relayRouteChanged(nodeId)
      return
    }
    if (info.startPunch) {
      this.startPunchForAnnouncedPeer(member, {
        isNewMember, oldLan, oldReflexive, endpointsChanged, connSeqChanged, continuityChanged,
        selfWsEpochChanged, selfLanEpochChanged, liveDirectAcrossGatewayRestart, resetMux, nets,
      })
    }
    const punch = this.punchScheduler.getPunch()
    if (selfLanChanged && !info.deferMount && punch !== null) {
      for (const other of this.members.values()) {
        if (other === member || other.state !== 'eligible' || other.reanchoredAtSelfLanEpoch === selfLanEpoch) continue
        other.reanchoredAtSelfLanEpoch = selfLanEpoch
        this.punchScheduler.resetPeerForReanchor(other, 'local network changed', false)
        try { punch.beginPunch(this.punchScheduler.buildPunchPeerInfo(other)) } catch {}
      }
    }
  }

  private resetActiveSession = (): void => {
    this.edgeRelay.reset()
    this.relayLineReporter?.reset()
    this.punchScheduler.clearAllPendingPunchTimers()
    for (const member of [...this.members.values()]) {
      this.mounts.unmountPeer(member, false)
      this.mux?.dropSession(member.nodeId)
      this.punchScheduler.getPunch()?.dropPeer(member.nodeId)
    }
    this.members.clear()
    this.mounts.clearOfflinePeers(true)
    for (const timer of this.goneGraceTimers.values()) this.clock.clearTimeout(timer)
    this.goneGraceTimers.clear()
    if (this.pathReportTimer !== null) { this.clock.clearTimeout(this.pathReportTimer); this.pathReportTimer = null }
    if (this.edgeHealthTimer !== null) { this.clock.clearTimeout(this.edgeHealthTimer); this.edgeHealthTimer = null }
    if (this.pathReportArmed.timer !== null) { this.clock.clearTimeout(this.pathReportArmed.timer); this.pathReportArmed.timer = null }
    this.punchScheduler.resetPeerTuning()
    this.control.resetSessionState()
    this.mux?.close()
    this.mux = null
    this.punchScheduler.closePunch()
    this.networkStun.resetSessionState()
  }

  private buildMux(): PeerMux {
    if (this.mux !== null) return this.mux
    const net = readPeerNetwork(this.stateFile)
    const tuning = this.punchScheduler.getActivePeerTuning()
    this.mux = new PeerMux({
      networkId: net?.networkId ?? '0000000000000000',
      identity: this.identity,
      sendGatewayBinary: this.sendGatewayBinary,
      relayHandler: this.options.relayHandler,
      relaySecret: this.options.relaySecret,
      clock: this.clock,
      relayHandlerWaitMs: this.options.relayHandlerWaitMs ?? 3_000,
      stallSuspectMs: tuning.directStallSuspectMs,
      gatewayMaxRelayFrameBytes: this.effectiveRelayFrameBytes(),
      directPromoteGraceMs: () =>
        this.punchScheduler.directCap() > 0
          ? Math.max(6_000, (this.options.punch?.keepAliveMs ?? 5_000) + 1_000)
          : 400,
      onDirectStalled: (peerNodeId) => { this.punchScheduler.handleDirectStalled(peerNodeId) },
      onPathChanged: (peerNodeId, path) => {
        if (path === 'ws' || path === 'udp') void this.options.relayPool.reconnect?.(peerNodeId)
      },
      onPeerRelayDemoted: (peerNodeId) => { this.punchScheduler.handlePeerRelayDemoted(peerNodeId) },
      log: this.log,
      debug: this.options.debug,
    })
    this.mux.setPeerTuning({
      wsReorderGraceMs: tuning.wsReorderGraceMs,
      sackCoalesceFrames: tuning.sackCoalesceFrames,
      stallSuspectMs: tuning.directStallSuspectMs,
    })
    return this.mux
  }

  pairingIdentity = (): { publicKeyHex: string; deviceName: string } => ({
    publicKeyHex: this.identity.publicKeyHex,
    deviceName: this.options.serverName().trim() || osHostname().trim() || this.identity.nodeId,
  })

  async joinNetwork(
    invite: string,
    joinPermit?: string,
    joinOptions?: { preferredRelayId?: string | null },
  ): Promise<{ ok: true } | { ok: false; code: string }> {
    if (this.stopped) return { ok: false, code: 'stopped' }
    const parsed = parseInviteUri(invite)
    if (parsed === null) return { ok: false, code: 'invalid-invite' }
    if (joinPermit !== undefined && (parsed.joinKey !== undefined || !/^[A-Za-z0-9_-]{43}$/.test(joinPermit))) {
      return { ok: false, code: 'invalid-permit' }
    }
    const existing = readPeerNetwork(this.stateFile)
    const sameNet = existing?.networkId === parsed.networkId
    const allowEdge = this.control.isEdgeRelayAllowed(parsed.httpOrigin)
    const nextPreferred = joinOptions?.preferredRelayId !== undefined
      ? joinOptions.preferredRelayId
      : (sameNet ? (existing?.preferredRelayId ?? null) : null)
    const resolvedPreferred = allowEdge && typeof nextPreferred === 'string' && /^[a-z0-9][a-z0-9-]{0,47}$/.test(nextPreferred)
      ? nextPreferred
      : null
    this.resetActiveSession()
    this.edgeRelayEnabled = allowEdge
    this.control.setPendingJoinPermit(joinPermit)
    writePeerRevokedNotice(this.stateFile, undefined)
    writePeerNetwork(this.stateFile, {
      inviteUri: invite,
      gatewayWsUrl: parsed.wsUrl,
      gatewayHttpOrigin: parsed.httpOrigin,
      networkId: parsed.networkId,
      joinedAt: this.clock.now(),
      ...(parsed.joinKey !== undefined ? { joinKey: parsed.joinKey } : {}),
      ...(sameNet && existing?.disabledNodes !== undefined ? { disabledNodes: existing.disabledNodes } : {}),
      ...(resolvedPreferred !== null ? { preferredRelayId: resolvedPreferred } : {}),
      ...(sameNet && existing?.maxPeersFromGateway !== undefined ? { maxPeersFromGateway: existing.maxPeersFromGateway } : {}),
      ...(sameNet && existing?.peerDirectMaxRttMsFromGateway !== undefined ? { peerDirectMaxRttMsFromGateway: existing.peerDirectMaxRttMsFromGateway } : {}),
    })
    this.edgeRelay.setPreferredRelay(resolvedPreferred)
    this.control.prepareForConnect(parsed.networkId, sameNet ? (existing?.peerDirectMaxRttMsFromGateway ?? null) : null)
    const manager = this.punchScheduler.buildPunch()
    if (manager !== null) await manager.ready()
    this.buildMux()
    this.control.connectWs()
    return { ok: true }
  }

  resumeFromState(): boolean {
    if (this.stopped) return false
    const net = readPeerNetwork(this.stateFile)
    if (net === undefined) return false
    this.edgeRelayEnabled = this.control.isEdgeRelayAllowed(net.gatewayHttpOrigin)
    if (!this.edgeRelayEnabled) {
      this.edgeRelay.reset()
      this.relayLineReporter.reset()
    }
    this.edgeRelay.setPreferredRelay(this.edgeRelayEnabled ? (net.preferredRelayId ?? null) : null)
    this.control.prepareForConnect(net.networkId, net.peerDirectMaxRttMsFromGateway ?? null)
    void (async () => {
      try {
        const manager = this.punchScheduler.buildPunch()
        if (manager !== null) await manager.ready()
        if (this.stopped || this.punchScheduler.getPunch() !== manager) return
        this.buildMux()
        this.control.connectWs()
      } catch (err) {
        this.log(`peer engine: resumeFromState failed: ${err instanceof Error ? err.message : String(err)}`)
      }
    })()
    return true
  }

  leaveNetwork(): Promise<PeerEngineLeaveResult> {
    const prevNet = readPeerNetwork(this.stateFile)
    this.resetActiveSession()
    this.edgeRelay.setPreferredRelay(null)
    this.control.setNetworkId(null)
    this.control.setGatewayState('unconfigured')
    writePeerNetwork(this.stateFile, undefined)
    this.options.onLeave?.()
    if (prevNet === undefined) return Promise.resolve({ ok: true as const, gatewaySynced: true })
    return (async (): Promise<PeerEngineLeaveResult> => {
      try {
        const timestamp = this.clock.now()
        const signatureHex = signGatewayLeave({
          privateKeyHex: this.identity.privateKeyHex,
          publicKeyHex: this.identity.publicKeyHex,
          networkId: prevNet.networkId,
          nodeId: this.identity.nodeId,
          timestamp,
        })
        const leaveUrl = `${prevNet.gatewayHttpOrigin.replace(/\/+$/, '')}/peer/v1/leave`
        const res = await this.fetchImpl(leaveUrl, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            networkId: prevNet.networkId,
            nodeId: this.identity.nodeId,
            publicKeyHex: this.identity.publicKeyHex,
            timestamp,
            signatureHex,
          }),
          signal: AbortSignal.timeout(this.options.leaveTimeoutMs ?? 3000),
        })
        return { ok: true, gatewaySynced: res.ok }
      } catch {
        return { ok: true, gatewaySynced: false }
      }
    })()
  }

  dismissRevokedNotice(): void {
    writePeerRevokedNotice(this.stateFile, undefined)
    if (this.control.getNetworkId() === null && this.control.getGatewayState() === 'revoked') {
      this.control.setGatewayState('unconfigured')
      this.control.setDeniedReason(null)
    }
  }

  setPreferredRelay(relayId: string | null): void {
    if (!this.edgeRelayEnabled) {
      setPeerPreferredRelay(this.stateFile, null)
      this.edgeRelay.setPreferredRelay(null)
      return
    }
    if (relayId !== null && !/^[a-z0-9][a-z0-9-]{0,47}$/.test(relayId)) return
    setPeerPreferredRelay(this.stateFile, relayId)
    this.edgeRelay.setPreferredRelay(relayId)
  }

  setNodeDisabled(nodeId: string, disabled: boolean): void {
    const id = nodeId.toLowerCase()
    setPeerNodeDisabled(this.stateFile, id, disabled)
    const member = this.members.get(id)
    if (disabled) {
      if (member !== undefined) {
        member.state = 'disabled'
        member.path = 'none'
        this.mounts.unmountPeer(member, false)
        this.mux?.dropSession(id)
        this.punchScheduler.getPunch()?.dropPeer(id)
        this.mounts.refreshMounts()
        this.schedulePathReport()
      } else if (this.mounts.deleteOfflinePeer(id)) {
        this.options.relayPool.unmountVirtual(id)
      }
    } else if (member !== undefined && this.control.getGatewayState() === 'authorized') {
      this.announcePeer({
        nodeId: id,
        publicKeyHex: member.publicKeyHex,
        name: member.name,
        lanEndpoints: member.lastLanEndpoints,
        reflexiveEndpoint: member.lastReflexive,
        startPunch: !this.control.getForceRelay(),
      })
      if (member.state === 'eligible') this.mux?.enableRelayPath(id)
      this.schedulePathReport()
    }
  }

  announceSelfName = (name: string): void => this.control.announceSelfName(name)

  trustPeer(nodeId: string): boolean {
    const id = nodeId.toLowerCase()
    const member = this.members.get(id)
    if (member === undefined) return false
    if (!repinPeerKey(this.stateFile, id, member.publicKeyHex)) return false
    this.announcePeer({
      nodeId: id,
      publicKeyHex: member.publicKeyHex,
      name: member.name,
      lanEndpoints: member.lastLanEndpoints,
      reflexiveEndpoint: member.lastReflexive,
      startPunch: !this.control.getForceRelay(),
    })
    this.mux?.enableRelayPath(id)
    this.schedulePathReport()
    return true
  }

  reprobePunch(): void {
    this.control.reconnectIfIdle()
    if (this.edgeRelayEnabled) this.edgeRelay.refresh()
    if (this.stopped || this.control.getForceRelay()) return
    if (this.control.getGatewayState() === 'authorized') {
      const edge = this.edgeRelayEnabled ? this.edgeRelay.stunRoute : null
      this.networkStun.runStunProbeOnce(edge === null ? this.networkStun.getLastWelcomeStun() : edge.stun, edge ?? undefined, true)
      this.punchScheduler.repunchEligiblePeers({ resetHold: true })
    }
  }

  refreshMounts = (): void => this.mounts.refreshMounts()

  offlinePeers = (): readonly PeerOfflineRecord[] => this.mounts.offlinePeers()

  status(): PeerEngineStatus {
    const peers: PeerEnginePeerStatus[] = []
    const peerVersions: Array<string | null> = []
    for (const member of this.members.values()) {
      peerVersions.push(member.pluginVersion)
      peers.push({
        nodeId: member.nodeId,
        name: member.name,
        state: member.state,
        path: member.path,
        natType: member.natType,
        rttMs: this.punchScheduler.currentPathRttMs(member),
        mounted: member.mounted,
        directRttMs: member.directSmoothedRtt === null ? null : Math.round(member.directSmoothedRtt),
        directDemoted: member.directDemoted,
        directDemoteReason: member.directDemoted ? member.directDemoteReason : null,
        lastDirectDemoteReason: member.lastDirectDemoteReason,
        pluginVersion: member.pluginVersion,
      })
    }
    const pauseReason = this.control.getPauseReason()
    return {
      nodeId: this.identity.nodeId,
      gatewayState: this.control.getGatewayState(),
      deniedReason: this.control.getDeniedReason(),
      ...(pauseReason !== null ? { pauseReason } : {}),
      ...(this.control.getRelayQuotaExhausted() ? { relayQuotaExhausted: true } : {}),
      revokedNotice: readPeerRevokedNotice(this.stateFile) ?? null,
      networkId: this.control.getNetworkId(),
      maxPeers: this.control.getMaxPeers(),
      natType: this.networkStun.getNatType(),
      stunProbeStatus: this.networkStun.getStunProbeStatus(),
      stunProbeLatencyMs: this.networkStun.getStunProbeLatencyMs(),
      punchCounters: {
        ...this.punchCounters,
        directDemotions: { ...this.punchCounters.directDemotions },
      },
      peers,
      directCapMs: this.punchScheduler.directCap(),
      directCapSource: this.control.getCapFromGateway() === null ? 'default' : 'gateway',
      forceRelay: this.control.getForceRelay(),
      relayRoute: this.edgeRelayEnabled ? this.edgeRelay.relayId : null,
      preferredRelayId: this.edgeRelayEnabled ? this.edgeRelay.preferredRelayId : null,
      relayEdgeProbes: this.edgeRelayEnabled ? this.edgeRelay.probes : [],
      peerTuning: { ...this.punchScheduler.getActivePeerTuning() },
      versionSync: buildVersionSync(this.options, this.control, peerVersions),
    }
  }

  sendHostedFrame = (bytes: Uint8Array): boolean => this.control.sendHostedFrame(bytes)

  hostedContext(): { gatewayOrigin: string | null; networkId: string | null; relayId: string | null; generation: number | undefined } {
    const net = readPeerNetwork(this.options.stateFile)
    return {
      gatewayOrigin: net?.gatewayHttpOrigin ?? null,
      networkId: this.control.getNetworkId(),
      relayId: this.edgeRelay.relayId,
      generation: this.edgeRelay.generation,
    }
  }

  stop(): void {
    if (this.stopped) return
    this.stopped = true
    this.punchScheduler.clearAllPendingPunchTimers()
    this.edgeRelay.reset()
    this.relayLineReporter.reset()
    for (const member of [...this.members.values()]) this.mounts.unmountPeer(member, false)
    this.members.clear()
    this.mounts.clearOfflinePeers(false)
    if (this.pathReportTimer !== null) { this.clock.clearTimeout(this.pathReportTimer); this.pathReportTimer = null }
    if (this.edgeHealthTimer !== null) { this.clock.clearTimeout(this.edgeHealthTimer); this.edgeHealthTimer = null }
    if (this.pathReportArmed.timer !== null) { this.clock.clearTimeout(this.pathReportArmed.timer); this.pathReportArmed.timer = null }
    for (const timer of this.goneGraceTimers.values()) this.clock.clearTimeout(timer)
    this.goneGraceTimers.clear()
    this.networkStun.stop()
    this.control.stop()
    this.mux?.close()
    this.mux = null
    this.punchScheduler.closePunch()
  }
}

export function createPeerEngine(options: PeerEngineOptions): PeerEngine {
  return new PeerEngineImpl(options)
}
