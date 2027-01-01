/**
 * PeerEngine — 本机作为 peer 节点加入虚拟网络的薄装配根节点。
 * 四个协议域由显式依赖注入子控制器各自托管：
 * - `engine-ws-session.ts`：网关 `/peer/v1/ws` 建连、鉴权超时、退避重连与连接代际
 * - `engine-control.ts`：按消息类型索引的 16 类控制面信令分派
 * - `engine-stun.ts`：STUN NAT 探测、网卡变更检测、`lan-endpoints-update` 与 `addressWatch`
 * - `engine-direct-policy.ts`：对端公告重锚、打洞与直连升降级、ARQ 档位与路径上报
 * - `engine-mounts.ts`：RelayPool 内存态虚拟服务端挂载与离线对端跟踪
 */

import { randomBytes } from 'node:crypto'
import type { Socket as DgramSocket } from 'node:dgram'
import { hostname as osHostname } from 'node:os'

import { parseInviteUri, signGatewayLeave } from './crypto.js'
import type { PeerIdentityKeyPair } from './crypto.js'
import { PeerPunchManager } from './punch.js'
import type { PeerNatType, StunProbeStatus } from './punch.js'
import { PeerMux } from './mux.js'
import { decodeFrameHeader, PeerFrameType } from './wire.js'
import {
  evaluatePeerVersionSync,
  maxSemver,
  parseSemver,
  PEER_WIRE_COMPAT_LEVEL,
  sanitizeConsoleOrigin,
} from './version-sync.js'
import type { PeerVersionSyncEvaluation } from './version-sync.js'
import {
  readPeerNetwork,
  readPeerRevokedNotice,
  repinPeerKey,
  setPeerNodeDisabled,
  setPeerPreferredRelay,
  writePeerNetwork,
  writePeerRevokedNotice,
} from '../state-store.js'
import type { PeerRevokedNotice } from '../state-store.js'
import type { RelayPool } from '../relay-pool.js'
import { createPeerMountLifecycle } from './engine-mounts.js'
import type { PeerOfflineRecord } from './engine-mounts.js'
import { PeerEdgeRelay, RelayLineReporter, relayLineKey } from './edge-relay.js'
import type { RelayEdgeProbe } from './edge-relay.js'
import type { HostedPwaGuidance } from '../hosted-pwa/guidance.js'
import { safeNetworkInterfaces } from '../network-interfaces.js'
import type { NetworkInterfacesDict } from '../network-interfaces.js'
import { createPeerStunController } from './engine-stun.js'
import type { PeerStunController, PeerStunControllerDeps } from './engine-stun.js'
import {
  arqProfileForPath,
  createPeerDirectPolicy,
  DEFAULT_PEER_TUNING,
  parsePeerTuning,
} from './engine-direct-policy.js'
import type {
  ArqTransportProfile,
  MemberRec,
  PeerDirectPolicy,
  PeerDirectPolicyDeps,
  PeerTuningConfig,
} from './engine-direct-policy.js'
import { createPeerWsSession } from './engine-ws-session.js'
import type { PeerWsSession, PeerWsSessionDeps, WsClientLike } from './engine-ws-session.js'
import { createPeerControlDispatcher } from './engine-control.js'
import type { PeerControlDispatcher, PeerControlDispatcherDeps } from './engine-control.js'
import type { RelayQuotaState } from './version-sync.js'

export { arqProfileForPath, DEFAULT_PEER_TUNING, parsePeerTuning }
export type { ArqTransportProfile, PeerTuningConfig }

export type PeerGatewayState =
  | 'unconfigured'
  | 'connecting'
  | 'pending-approval'
  | 'authorized'
  | 'mismatch'
  | 'paused'
  | 'revoked'
  | 'incompatible'
  | 'offline'

export type PeerMemberState = 'eligible' | 'identity-mismatch' | 'disabled'
export type PeerMemberPath = 'lan' | 'p2p' | 'relay' | 'blocked' | 'none'
export type PeerDirectDemoteReason = 'rtt-cap' | 'path-lost' | 'peer-relay'
export type PeerDirectDemoteDetailReason = PeerDirectDemoteReason | 'arq-stalled'
export type PeerStunProbeStatus = 'idle' | StunProbeStatus | 'error' | 'unavailable'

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
  clockSkew: boolean
  pauseReason?: 'member' | 'quota' | null
  relayQuotaExhausted?: boolean
  relayQuotaState?: RelayQuotaState
  gatewayConsoleOrigin?: string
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

export interface PeerEnginePunchTimings {
  punchIntervalMs?: number
  punchRounds?: number
  punchWindowMs?: number
  reprobeIntervalMs?: number
  reprobeInitialDelaysMs?: readonly [number, number]
  reprobeBackoffMs?: readonly number[]
  keepAliveMs?: number
  keepAliveLostFrames?: number
  fastConfirmDelayMs?: number
  pingRetryDelayMs?: number
  enableIpv6?: boolean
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
  /** 直连 RTT 上限（ms）的测试注入通道——生产不接：上限的唯一来源是网关
   *  下发（welcome / network-updated 落 `peerNetwork.peerDirectMaxRttMsFromGateway`）。
   *  解析序 `capFromGateway ?? options.directMaxRttMs?.() ?? 300`；每次样本
   *  现场调用，非法值（非整数、负数、>10000）按 300。上限大于 0 时
   *  onDirectReady 不再立即切 UDP，等保活样本连续达标才升直连；已直连的
   *  会话在「当前样本与 EWMA 双双超限」时才降级回中转；0 = 不限制（保留
   *  旧行为）。 */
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
  onNetworkIdentityChange?: (next: { gatewayOrigin: string; networkId: string }) => void
  onLeave?: () => void
  onTelemetryError?: (ev: {
    subsystem: 'peer_ws' | 'peer_punch' | 'peer_relay'
    errorCode:
      | 'key_mismatch'
      | 'ws_handshake_failed'
      | 'ws_handshake_timeout'
      | 'ws_handshake_tls_error'
      | 'ws_handshake_auth_failed'
      | 'ws_handshake_protocol_error'
      | 'ws_handshake_network_error'
      | 'gateway_unavailable'
      | 'rate_limited'
      | 'ws_keepalive_timeout'
      | 'ws_denied'
      | 'ws_clock_skew'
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
  onTelemetryMetric?: (ev:
    | { metricKey: 'peer_stun'; dimension: 'ok' | 'partial' | 'fail' }
    | { metricKey: 'peer_punch'; dimension: 'direct_lan' | 'direct_p2p' | 'fallback_relay' }
    | { metricKey: 'peer_ws'; dimension: 'connected' | 'handshake_failed' }
  ) => void
}

export interface PeerEngineLeaveResult {
  ok: true
  gatewaySynced: boolean
}

export type { PeerOfflineRecord } from './engine-mounts.js'

export interface PeerEngine {
  joinNetwork(inviteUri: string, joinPermit?: string, options?: { preferredRelayId?: string | null; gatewayConsoleOrigin?: string }): Promise<{ ok: true } | { ok: false; code: string }>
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

const createEmptyPunchCounters = (): PeerPunchCounters => ({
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

export function createPeerEngine(options: PeerEngineOptions): PeerEngine {
  const runtimeId = randomBytes(16).toString('hex')
  const clock = options.clock ?? realClock
  const fetchImpl = options.fetchImpl ?? globalThis.fetch
  const log = (line: string): void => { options.log?.(line) }
  const readNetworkInterfaces = (): NetworkInterfacesDict | null => safeNetworkInterfaces(options.networkInterfaces)
  const identity: PeerIdentityKeyPair = {
    publicKeyHex: options.identity.publicKeyHex,
    privateKeyHex: options.identity.privateKeyHex,
    nodeId: options.identity.nodeId.toLowerCase(),
  }
  const stateFile = options.stateFile
  const pathReportMs = options.pathReportMs ?? 15_000
  const wsBase = options.wsReconnectBaseMs ?? 1_000
  const wsMax = options.wsReconnectMaxMs ?? 30_000
  const wsAuthTimeoutMs = options.wsAuthTimeoutMs ?? 10_000
  if (!Number.isInteger(wsAuthTimeoutMs) || wsAuthTimeoutMs < 1 || wsAuthTimeoutMs > 2_147_483_647) {
    throw new TypeError('peer engine: invalid wsAuthTimeoutMs')
  }

  let stopped = false
  let networkId: string | null = null
  let pendingJoinPermit: string | undefined
  let gatewayState: PeerGatewayState = 'unconfigured'
  let deniedReason: string | null = null
  let pauseReason: 'member' | 'quota' | null = null
  let relayQuotaExhausted = false
  let relayQuotaState: RelayQuotaState | null = null
  const clearRelayQuota = (): void => {
    relayQuotaExhausted = false
    relayQuotaState = null
  }
  let maxPeers: number | null = null
  let capFromGateway: number | null = null
  let punch: PeerPunchManager | null = null
  let mux: PeerMux | null = null
  let edgeHealthTimer: unknown = null
  let hasReceivedWelcome = false
  let gatewayVersionFromGateway: string | null = null
  let recommendedPluginVersionFromGateway: string | null = null
  let gatewayWireCompatLevel: number | null = null
  let forceRelayFromGateway = false
  let edgeRelayEnabled = true
  let gatewayMaxRelayFrameBytes = 1200
  let edgeMaxRelayFrameBytes = 1200
  let relayLineReporter: RelayLineReporter | null = null
  let activePeerTuning: PeerTuningConfig = { ...DEFAULT_PEER_TUNING }
  const punchCounters: PeerPunchCounters = createEmptyPunchCounters()
  const members = new Map<string, MemberRec>()

  // Forward references resolved synchronously right below.
  let stun!: PeerStunController
  let directPolicy!: PeerDirectPolicy
  let wsSession!: PeerWsSession
  let control!: PeerControlDispatcher

  const effectiveRelayFrameBytes = (): number => {
    if (!edgeRelayEnabled || edgeRelay.relayId === null) return gatewayMaxRelayFrameBytes
    return Math.min(gatewayMaxRelayFrameBytes, edgeMaxRelayFrameBytes)
  }

  const syncMuxRelayFrameLimit = (): void => {
    mux?.setGatewayMaxRelayFrameBytes(effectiveRelayFrameBytes())
  }

  const isEdgeRelayAllowed = (gatewayHttpOrigin: string): boolean => {
    if (options.edgeRelayOrigin === undefined) return true
    if (options.edgeRelayOrigin === null || options.edgeRelayOrigin.trim() === '') return false
    try {
      return new URL(gatewayHttpOrigin).origin === new URL(options.edgeRelayOrigin).origin
    } catch {
      return false
    }
  }

  const directCap = (): number => {
    if (capFromGateway !== null) return capFromGateway
    const raw = options.directMaxRttMs?.()
    return typeof raw === 'number' && Number.isSafeInteger(raw) && raw >= 0 && raw <= 10_000 ? raw : 300
  }

  const sendGatewayBinary = (bytes: Uint8Array): string | null => {
    if (edgeRelayEnabled) {
      const line = edgeRelay.trySendLine(bytes)
      if (line !== null) return relayLineKey(line.relayId, line.generation)
    }
    wsSession.sendBinary(bytes, bytes[3] !== PeerFrameType.DATA)
    return null
  }

  const receiveRelayFrame = (data: Buffer): void => {
    if (mux === null || (gatewayState !== 'authorized' && gatewayState !== 'offline' && gatewayState !== 'connecting')) return
    const header = decodeFrameHeader(data)
    if (header === null || members.get(header.srcNodeId)?.state !== 'eligible') return
    mux.handleGatewayFrame(data)
  }

  const edgeRelay = new PeerEdgeRelay({
    identity,
    control: (message) => wsSession.sendControl(message),
    receive: receiveRelayFrame,
    onHostedFrame: (bytes) => options.onHostedFrame?.(bytes),
    routeChanged: (nodeId) => {
      relayLineReporter?.routeChanged(nodeId)
      mux?.relayRouteChanged(nodeId)
    },
    receiveRouteChanged: (edge) => {
      edgeMaxRelayFrameBytes = edge === null ? 1200 : edge.maxFrameBytes
      syncMuxRelayFrameLimit()
      stun.cancelFlight()
      stun.clearLossProbeCooldown()
      if (edge === null) {
        stun.invalidateProbedEpoch()
        stun.probeOnce(stun.getWelcomeStun())
      } else {
        stun.probeOnce(edge.stun, edge)
        options.onHostedReceiveReady?.({ origin: edge.origin, generation: edge.generation })
      }
    },
    onSenderFrameLimit: (maxFrameBytes) => {
      edgeMaxRelayFrameBytes = maxFrameBytes
      syncMuxRelayFrameLimit()
    },
  })

  relayLineReporter = new RelayLineReporter({
    get relayId() { return edgeRelay.relayId },
    get generation() { return edgeRelay.generation },
    activeSendLines: (relayId) => edgeRelay.activeSendLines(relayId),
    routeLine: (nodeId) => edgeRelay.routeLine(nodeId),
    resetDataPlaneWindow: (relayId) => edgeRelay.resetDataPlaneWindow(relayId),
    reportDataPlaneSample: (sample) => edgeRelay.reportDataPlaneSample(sample),
  }, (lineKey) => mux?.collectRelayArqTelemetry(lineKey) ?? null, (lineKey) => mux?.forgetRelayArqTelemetry(lineKey))

  const mounts = createPeerMountLifecycle({
    stateFile,
    selfNodeId: identity.nodeId,
    relayPool: options.relayPool,
    getMembers: () => members,
    createFetchForPeer: (nodeId) => (mux === null ? null : (mux.createFetchForPeer(nodeId) as unknown) as typeof fetch),
    isStopped: () => stopped,
    getGatewayState: () => gatewayState,
    log,
  })
  const refreshMounts = (): void => mounts.refreshMounts()
  const unmountPeer = (member: MemberRec, transient = false): void => mounts.unmountPeer(member, transient)

  const stunDeps: PeerStunControllerDeps = {
    stateFile,
    identity,
    clock,
    udpProbe: options.udpProbe,
    stunKeepFreshMs: options.stunKeepFreshMs,
    stunProbeTimeoutMs: options.stunProbeTimeoutMs,
    networkInterfaces: options.networkInterfaces,
    readNetworkInterfaces,
    getNetworkId: () => networkId,
    isStopped: () => stopped,
    getGatewayState: () => gatewayState,
    isForceRelay: () => forceRelayFromGateway,
    getConnEpoch: () => wsSession.getConnEpoch(),
    getPunch: () => punch,
    isEdgeRelayEnabled: () => edgeRelayEnabled,
    getEdgeGeneration: () => edgeRelay.generation,
    getEdgeStunRoute: () => edgeRelay.stunRoute,
    refreshEdgeRelay: () => edgeRelay.refresh(),
    setEdgeLocalEgressTag: (tag) => edgeRelay.setLocalEgressTag(tag),
    sendControl: (message) => wsSession.sendControl(message),
    punchCounters,
    onLocalNatPredictabilityChanged: () => directPolicy.refreshSymmetricPeersForLocalNat(),
    onSelfLanChangedForPeers: (nets) => directPolicy.reconcilePeersForSelfLanChange(undefined, nets),
    onTelemetryError: (event) => options.onTelemetryError?.(event),
    onTelemetryMetric: (event) => options.onTelemetryMetric?.(event),
    log,
  }
  stun = createPeerStunController(stunDeps)

  const directPolicyDeps: PeerDirectPolicyDeps = {
    stateFile,
    selfNodeId: identity.nodeId,
    clock,
    pathReportMs,
    keepAliveMs: options.punch?.keepAliveMs ?? 5_000,
    members,
    punchCounters,
    readNetworkInterfaces,
    isStopped: () => stopped,
    getNetworkId: () => networkId,
    getGatewayState: () => gatewayState,
    isForceRelay: () => forceRelayFromGateway,
    isWsOpen: () => wsSession.isOpen(),
    getConnEpoch: () => wsSession.getConnEpoch(),
    getSelfWsReanchorEpoch: () => wsSession.getSelfWsReanchorEpoch(),
    isSelfWsResumed: () => wsSession.isSelfWsResumed(),
    getSelfLanReanchorEpoch: () => stun.getSelfLanReanchorEpoch(),
    getNatType: () => stun.getNatType(),
    getActivePeerTuning: () => activePeerTuning,
    setActivePeerTuning: (next) => { activePeerTuning = next },
    directCap,
    getPunch: () => punch,
    getMux: () => mux,
    sendControl: (message) => wsSession.sendControl(message),
    syncSelfLanKey: (prefetched, opts) => stun.syncLan(prefetched, opts),
    cancelStunFlight: () => stun.cancelFlight(),
    clearLossStunCooldown: () => stun.clearLossProbeCooldown(),
    maybeProbeStunOnDirectLost: () => stun.maybeProbeOnDirectLost(),
    maybeRefreshStunOnTick: (hasIndirect) => stun.maybeRefreshOnTick(hasIndirect),
    removeEdgeRelayPeer: (nodeId) => edgeRelay.removePeer(nodeId),
    refreshMounts,
    unmountPeer,
    deleteOfflinePeer: (nodeId) => mounts.deleteOfflinePeer(nodeId),
    updateMountedName: (nodeId, name) => mounts.updateMountedName(nodeId, name),
    onTelemetryError: (event) => options.onTelemetryError?.(event),
    onTelemetryMetric: (event) => options.onTelemetryMetric?.(event),
    log,
  }
  directPolicy = createPeerDirectPolicy(directPolicyDeps)

  const wsSessionDeps: PeerWsSessionDeps = {
    stateFile,
    clock,
    hasCustomClock: options.clock !== undefined,
    wsBaseMs: wsBase,
    wsMaxMs: wsMax,
    wsAuthTimeoutMs,
    isStopped: () => stopped,
    setNetworkId: (id) => { networkId = id },
    getGatewayState: () => gatewayState,
    setGatewayState: (state) => { gatewayState = state },
    onControlMessage: (message) => control.handleControl(message),
    onBinaryRelayFrame: receiveRelayFrame,
    onHostedFrame: (bytes) => options.onHostedFrame?.(bytes),
    hasMux: () => mux !== null,
    onWsOpenResetStunEpoch: () => stun.resetEpoch(),
    onWsCloseCleanup: () => {
      stun.stopAddressWatch()
      directPolicy.clearAllPendingPunchTimers()
      stun.clearReportedLanEndpoints()
      clearRelayQuota()
      stun.cancelFlight()
      stun.clearLossProbeCooldown()
    },
    onTelemetryError: (event) => options.onTelemetryError?.(event),
    onTelemetryMetric: (event) => options.onTelemetryMetric?.(event),
    log,
  }
  wsSession = createPeerWsSession(wsSessionDeps)

  const reportRelayDataPlaneHealth = (): void => {
    if (!edgeRelayEnabled || mux === null) return
    relayLineReporter?.report()
  }

  const armEdgeHealth = (): void => {
    if (edgeHealthTimer !== null || stopped) return
    const schedule = (): void => {
      const timer = clock.setTimeout(function tick() {
        edgeHealthTimer = null
        if (stopped || gatewayState !== 'authorized') return
        reportRelayDataPlaneHealth()
        schedule()
      }, EDGE_HEALTH_INTERVAL_MS)
      ;(timer as { unref?: () => void } | undefined)?.unref?.()
      edgeHealthTimer = timer
    }
    schedule()
  }

  const stopEdgeHealth = (): void => {
    if (edgeHealthTimer !== null) {
      clock.clearTimeout(edgeHealthTimer)
      edgeHealthTimer = null
    }
  }

  const resetActiveSession = (): void => {
    edgeRelay.reset()
    relayLineReporter?.reset()
    pendingJoinPermit = undefined
    pauseReason = null
    clearRelayQuota()
    wsSession.clearAuthDeadline()
    directPolicy.clearAllPendingPunchTimers()
    for (const member of [...members.values()]) {
      unmountPeer(member, false)
      mux?.dropSession(member.nodeId)
      punch?.dropPeer(member.nodeId)
    }
    members.clear()
    mounts.clearOfflinePeers(true)
    wsSession.cancelScheduling()
    directPolicy.resetSession()
    stopEdgeHealth()
    stun.resetLanState()
    activePeerTuning = { ...DEFAULT_PEER_TUNING }
    wsSession.closeTransport()
    mux?.close()
    mux = null
    punch?.close()
    punch = null
    wsSession.resetPostCloseState()
    stun.resetProbeState()
    maxPeers = null
    deniedReason = null
    hasReceivedWelcome = false
    gatewayVersionFromGateway = null
    recommendedPluginVersionFromGateway = null
    gatewayWireCompatLevel = null
    forceRelayFromGateway = false
  }

  const controlDeps: PeerControlDispatcherDeps = {
    stateFile,
    runtimeId,
    identity,
    clock,
    serverName: () => options.serverName(),
    pluginVersion: () => options.pluginVersion?.(),
    recommendedGatewayVersion: () => options.recommendedGatewayVersion?.(),
    readNetworkInterfaces,
    getNetworkId: () => networkId,
    setNetworkId: (id) => { networkId = id },
    getPendingJoinPermit: () => pendingJoinPermit,
    clearPendingJoinPermit: () => { pendingJoinPermit = undefined },
    getGatewayState: () => gatewayState,
    setGatewayState: (state) => { gatewayState = state },
    setDeniedReason: (reason) => { deniedReason = reason },
    setPauseReason: (reason) => { pauseReason = reason },
    getRelayQuotaExhausted: () => relayQuotaExhausted,
    setRelayQuotaExhausted: (exhausted) => { relayQuotaExhausted = exhausted },
    setRelayQuotaState: (state) => { relayQuotaState = state },
    getMaxPeers: () => maxPeers,
    setMaxPeers: (cap) => { maxPeers = cap },
    getCapFromGateway: () => capFromGateway,
    setCapFromGateway: (cap) => { capFromGateway = cap },
    isForceRelay: () => forceRelayFromGateway,
    setForceRelay: (forceRelay) => { forceRelayFromGateway = forceRelay },
    setHasReceivedWelcome: (received) => { hasReceivedWelcome = received },
    setGatewayVersionFromGateway: (ver) => { gatewayVersionFromGateway = ver },
    setRecommendedPluginVersionFromGateway: (ver) => { recommendedPluginVersionFromGateway = ver },
    setGatewayWireCompatLevel: (level) => { gatewayWireCompatLevel = level },
    setGatewayMaxRelayFrameBytes: (bytes) => { gatewayMaxRelayFrameBytes = bytes },
    syncMuxRelayFrameLimit,
    isEdgeRelayEnabled: () => edgeRelayEnabled,
    handleEdgeRelay: (message) => edgeRelay.handle(message),
    resetEdgeRelay: () => {
      edgeRelay.reset()
      relayLineReporter?.reset()
    },
    getMembers: () => members,
    getLanEndpoints: () => punch?.lanEndpoints() ?? [],
    sendControl: (message) => wsSession.sendControl(message),
    getActiveWs: (): WsClientLike | null => wsSession.getWs(),
    onWelcomeAccepted: (status, continuity) => wsSession.onWelcomeAccepted(status, continuity),
    emitConnectedMetric: () => wsSession.emitConnectedMetric(),
    clearSelfContinuity: () => wsSession.clearSelfContinuity(),
    clearAuthDeadline: () => wsSession.clearAuthDeadline(),
    setWsReconnectable: (reconnectable) => wsSession.setReconnectable(reconnectable),
    closeCurrentWs: () => wsSession.closeCurrent(),
    scheduleIncompatibleRetry: () => wsSession.scheduleIncompatibleRetry(),
    recordClockSkew: () => wsSession.recordClockSkew(),
    bumpConnEpoch: () => wsSession.bumpConnEpoch(),
    getWelcomeStun: () => stun.getWelcomeStun(),
    setWelcomeStun: (value) => stun.setWelcomeStun(value),
    probeStunOnce: (welcomeStun) => stun.probeOnce(welcomeStun),
    cancelStunFlight: () => stun.cancelFlight(),
    invalidateStunProbedEpoch: () => stun.invalidateProbedEpoch(),
    clearLossStunCooldown: () => stun.clearLossProbeCooldown(),
    markReportedLanEndpoints: (endpoints) => stun.markReportedLanEndpoints(endpoints),
    syncSelfLanKey: (prefetched, opts) => stun.syncLan(prefetched, opts),
    syncReportedLanEndpoints: (prefetched) => stun.syncReportedLanEndpoints(prefetched),
    startAddressWatch: (activeWs, isCurrentWs, initialNets) => stun.startAddressWatch(activeWs, isCurrentWs, initialNets),
    stopAddressWatch: () => stun.stopAddressWatch(),
    applyGatewayNatUpdate: (nextNat) => stun.applyGatewayNatUpdate(nextNat),
    clearNatType: () => stun.clearNatType(),
    clearAllPendingPunchTimers: () => directPolicy.clearAllPendingPunchTimers(),
    clearGoneGrace: (nodeId) => directPolicy.clearGoneGrace(nodeId),
    armGoneGrace: (nodeId) => directPolicy.armGoneGrace(nodeId),
    announcePeer: (info) => directPolicy.announcePeer(info),
    memberGone: (nodeId, transient) => directPolicy.memberGone(nodeId, transient),
    scheduleDelayedPunchCoordinate: (peerId, payload, delayMs) =>
      directPolicy.scheduleDelayedPunchCoordinate(peerId, payload, delayMs),
    switchAllPeersToRelay: () => directPolicy.switchAllPeersToRelay(),
    repunchEligiblePeers: (opts) => directPolicy.repunchEligiblePeers(opts),
    applyGatewayPeerTuning: (raw) => directPolicy.applyGatewayPeerTuning(raw),
    armPathReport: () => directPolicy.armPathReport(),
    schedulePathReport: () => directPolicy.schedulePathReport(),
    armEdgeHealth,
    refreshMounts,
    clearOfflinePeers: (unmountFromPool) => mounts.clearOfflinePeers(unmountFromPool),
    setMuxPeerName: (nodeId, name) => mux?.setPeerName(nodeId, name),
    updateVirtualName: (nodeId, name) => options.relayPool.updateVirtualName(nodeId, name),
    resetActiveSession,
    onHostedGuidance: (guidance) => options.onHostedGuidance?.(
      guidance === null
        ? null
        : { ...guidance, networkId: guidance.networkId ?? networkId },
    ),
    onHostedUpdated: () => options.onHostedUpdated?.(),
    onTelemetryError: (event) => options.onTelemetryError?.(event),
    log,
  }
  control = createPeerControlDispatcher(controlDeps)

  const onSocketRecovered = (family: 4 | 6): void => {
    stun.cancelFlight()
    stun.resetEpoch()
    stun.clearLossProbeCooldown()
    if (stopped || gatewayState !== 'authorized') return
    stun.syncReportedLanEndpoints()
    if (forceRelayFromGateway) return
    log(`peer engine: udp${family} socket recovered — refreshing STUN and re-punching eligible peers`)
    stun.probeCurrentRoute(true)
    directPolicy.repunchEligiblePeers()
  }

  const buildPunch = (): PeerPunchManager | null => {
    if (stopped) return null
    if (punch !== null) return punch
    const net = readPeerNetwork(stateFile)
    if (net === undefined) return null
    // Socket 归一：打洞与 STUN 探测共用 PeerPunchManager 持有的 UDP socket——
    // 网关记录并广播的 reflexiveEndpoint 只有在探测帧真的出自打洞 socket 时才指向
    // peers 可达的端口。生产路径不传 socket，由 PeerPunchManager 拥有并在致命错误时
    // 自愈重建；测试注入 options.udpSocket 时沿用代绑或回退自建路径。
    let injectedSocket: DgramSocket | undefined
    if (options.udpSocket !== undefined) {
      let bound = true
      try {
        bound = options.udpSocket.address().port > 0
      } catch {
        bound = false
      }
      if (bound) {
        injectedSocket = options.udpSocket
      } else {
        try {
          options.udpSocket.bind({ port: 0, address: '0.0.0.0' }, () => {})
          injectedSocket = options.udpSocket
        } catch {
          // 前一轮 resetActiveSession 中 PeerPunchManager.close() 已关闭注入的 socket，
          // dgram.Socket 关闭后不可重绑（ERR_SOCKET_DGRAM_NOT_RUNNING），交由 PeerPunchManager 自建新 socket。
          injectedSocket = undefined
        }
      }
    }
    const fastConfirmDelayMs = options.punch?.fastConfirmDelayMs ?? 200
    const keepAliveMs = options.punch?.keepAliveMs ?? 5_000
    punch = new PeerPunchManager({
      networkId: net.networkId,
      identity,
      ...(injectedSocket !== undefined ? { socket: injectedSocket } : { bindHost: '0.0.0.0' }),
      enableIpv6: options.punch?.enableIpv6 ?? true,
      clock,
      fastConfirmDelayMs,
      ...(options.punch?.pingRetryDelayMs === undefined && fastConfirmDelayMs > 0
        ? { pingRetryDelayMs: Math.min(1_500, Math.floor(keepAliveMs * 0.4)) }
        : {}),
      ...(options.punch ?? {}),
      ...(options.networkInterfaces !== undefined ? { interfaces: options.networkInterfaces } : {}),
      onDirectReady: (nodeId, info) => directPolicy.onDirectReady(nodeId, info),
      onDirectEndpointChanged: (nodeId, info) => directPolicy.onDirectEndpointChanged(nodeId, info),
      onPunchFallback: (nodeId, reason, meta) => directPolicy.onPunchFallback(nodeId, reason, meta),
      onPunchAttempt: (peerNodeId) => directPolicy.onPunchAttempt(peerNodeId),
      onDirectLost: (nodeId) => directPolicy.onDirectLost(nodeId),
      onRttSample: (nodeId, rtt) => directPolicy.onRttSample(nodeId, rtt),
      onPingUnanswered: (nodeId) => directPolicy.onPingUnanswered(nodeId),
      onSocketRecovered,
      onEncryptedFrame: (header, plaintext) => directPolicy.onEncryptedFrame(header, plaintext),
    })
    return punch
  }

  const buildMux = (): PeerMux => {
    if (mux !== null) return mux
    const net = readPeerNetwork(stateFile)
    mux = new PeerMux({
      networkId: net?.networkId ?? '0000000000000000',
      identity,
      sendGatewayBinary,
      relayHandler: options.relayHandler,
      relaySecret: options.relaySecret,
      clock,
      relayHandlerWaitMs: options.relayHandlerWaitMs ?? 3_000,
      stallSuspectMs: activePeerTuning.directStallSuspectMs,
      gatewayMaxRelayFrameBytes: effectiveRelayFrameBytes(),
      directPromoteGraceMs: () =>
        directCap() > 0
          ? Math.max(6_000, (options.punch?.keepAliveMs ?? 5_000) + 1_000)
          : 400,
      onDirectStalled: (peerNodeId) => directPolicy.onDirectStalled(peerNodeId),
      onPathChanged: (peerNodeId, path) => {
        if (path === 'ws' || path === 'udp') {
          void options.relayPool.reconnect?.(peerNodeId)
        }
      },
      onPeerRelayDemoted: (peerNodeId) => directPolicy.onPeerRelayDemoted(peerNodeId),
      log,
      debug: options.debug,
    })
    mux.setPeerTuning({
      wsReorderGraceMs: activePeerTuning.wsReorderGraceMs,
      sackCoalesceFrames: activePeerTuning.sackCoalesceFrames,
      stallSuspectMs: activePeerTuning.directStallSuspectMs,
    })
    return mux
  }

  return {
    pairingIdentity: () => ({
      publicKeyHex: identity.publicKeyHex, deviceName: options.serverName().trim() || osHostname().trim() || identity.nodeId,
    }),

    async joinNetwork(invite, joinPermit, joinOptions) {
      if (stopped) return { ok: false, code: 'stopped' }
      const parsed = parseInviteUri(invite)
      if (parsed === null) return { ok: false, code: 'invalid-invite' }
      if (joinPermit !== undefined && (parsed.joinKey !== undefined || !/^[A-Za-z0-9_-]{43}$/.test(joinPermit))) return { ok: false, code: 'invalid-permit' }
      const existing = readPeerNetwork(stateFile)
      const prevMemoryNetworkId = networkId
      const sameNet = existing?.networkId === parsed.networkId
      const allowEdge = isEdgeRelayAllowed(parsed.httpOrigin)
      const nextPreferred = joinOptions?.preferredRelayId !== undefined
        ? joinOptions.preferredRelayId
        : (sameNet ? (existing?.preferredRelayId ?? null) : null)
      const resolvedPreferred = allowEdge && typeof nextPreferred === 'string' && /^[a-z0-9][a-z0-9-]{0,47}$/.test(nextPreferred)
        ? nextPreferred
        : null
      const nextConsoleOrigin = joinOptions?.gatewayConsoleOrigin !== undefined
        ? sanitizeConsoleOrigin(joinOptions.gatewayConsoleOrigin)
        : (sameNet ? (existing?.gatewayConsoleOrigin ?? null) : null)
      resetActiveSession()
      edgeRelayEnabled = allowEdge
      pendingJoinPermit = joinPermit
      writePeerRevokedNotice(stateFile, undefined)
      writePeerNetwork(stateFile, {
        inviteUri: invite,
        gatewayWsUrl: parsed.wsUrl,
        gatewayHttpOrigin: parsed.httpOrigin,
        ...(nextConsoleOrigin !== null ? { gatewayConsoleOrigin: nextConsoleOrigin } : {}),
        networkId: parsed.networkId,
        joinedAt: clock.now(),
        ...(parsed.joinKey !== undefined ? { joinKey: parsed.joinKey } : {}),
        ...(sameNet && existing?.disabledNodes !== undefined ? { disabledNodes: existing.disabledNodes } : {}),
        ...(resolvedPreferred !== null ? { preferredRelayId: resolvedPreferred } : {}),
        ...(sameNet && existing?.maxPeersFromGateway !== undefined ? { maxPeersFromGateway: existing.maxPeersFromGateway } : {}),
        ...(sameNet && existing?.peerDirectMaxRttMsFromGateway !== undefined ? { peerDirectMaxRttMsFromGateway: existing.peerDirectMaxRttMsFromGateway } : {}),
      })
      edgeRelay.setPreferredRelay(resolvedPreferred)
      capFromGateway = sameNet ? (existing?.peerDirectMaxRttMsFromGateway ?? null) : null
      networkId = parsed.networkId
      const prevOrigin = existing?.gatewayHttpOrigin !== undefined
        ? sanitizeConsoleOrigin(existing.gatewayHttpOrigin)?.toLowerCase() ?? null
        : null
      const nextOrigin = sanitizeConsoleOrigin(parsed.httpOrigin)?.toLowerCase() ?? null
      const prevNetId = existing?.networkId ?? prevMemoryNetworkId
      const identityChanged =
        (prevNetId !== null && prevNetId !== parsed.networkId)
        || (prevOrigin !== null && nextOrigin !== null && prevOrigin !== nextOrigin)
      if (identityChanged) {
        options.onNetworkIdentityChange?.({ gatewayOrigin: parsed.httpOrigin, networkId: parsed.networkId })
      }
      wsSession.prepareJoinOrResume()
      const manager = buildPunch()
      if (manager !== null) await manager.ready()
      buildMux()
      wsSession.connect()
      return { ok: true }
    },

    resumeFromState() {
      if (stopped) return false
      const net = readPeerNetwork(stateFile)
      if (net === undefined) return false
      edgeRelayEnabled = isEdgeRelayAllowed(net.gatewayHttpOrigin)
      if (!edgeRelayEnabled) {
        edgeRelay.reset()
        relayLineReporter?.reset()
      }
      edgeRelay.setPreferredRelay(edgeRelayEnabled ? (net.preferredRelayId ?? null) : null)
      capFromGateway = net.peerDirectMaxRttMsFromGateway ?? null
      networkId = net.networkId
      wsSession.prepareJoinOrResume()
      void (async () => {
        try {
          const manager = buildPunch()
          if (manager !== null) await manager.ready()
          if (stopped || punch !== manager) return
          buildMux()
          wsSession.connect()
        } catch (err) {
          log(`peer engine: resumeFromState failed: ${err instanceof Error ? err.message : String(err)}`)
        }
      })()
      return true
    },

    leaveNetwork() {
      // 必须在首个 await 之前同步完成本地拆除与凭据抹除：保留既往调用方的
      // 同步断言与并发 joinNetwork 安全，再尽最大努力通知网关注销本机成员。
      const prevNet = readPeerNetwork(stateFile)
      resetActiveSession()
      edgeRelay.setPreferredRelay(null)
      networkId = null
      gatewayState = 'unconfigured'
      writePeerNetwork(stateFile, undefined)
      options.onLeave?.()
      if (prevNet === undefined) return Promise.resolve({ ok: true as const, gatewaySynced: true })
      return (async (): Promise<PeerEngineLeaveResult> => {
        try {
          const timestamp = clock.now()
          const signatureHex = signGatewayLeave({
            privateKeyHex: identity.privateKeyHex,
            publicKeyHex: identity.publicKeyHex,
            networkId: prevNet.networkId,
            nodeId: identity.nodeId,
            timestamp,
          })
          const leaveUrl = `${prevNet.gatewayHttpOrigin.replace(/\/+$/, '')}/peer/v1/leave`
          const res = await fetchImpl(leaveUrl, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              networkId: prevNet.networkId,
              nodeId: identity.nodeId,
              publicKeyHex: identity.publicKeyHex,
              timestamp,
              signatureHex,
            }),
            signal: AbortSignal.timeout(options.leaveTimeoutMs ?? 3000),
          })
          return { ok: true, gatewaySynced: res.ok }
        } catch {
          return { ok: true, gatewaySynced: false }
        }
      })()
    },

    dismissRevokedNotice() {
      writePeerRevokedNotice(stateFile, undefined)
      if (networkId === null && gatewayState === 'revoked') {
        gatewayState = 'unconfigured'
        deniedReason = null
      }
    },

    setPreferredRelay(relayId) {
      if (!edgeRelayEnabled) {
        setPeerPreferredRelay(stateFile, null)
        edgeRelay.setPreferredRelay(null)
        return
      }
      if (relayId !== null && !/^[a-z0-9][a-z0-9-]{0,47}$/.test(relayId)) return
      setPeerPreferredRelay(stateFile, relayId)
      edgeRelay.setPreferredRelay(relayId)
    },

    setNodeDisabled(nodeId, disabled) {
      const id = nodeId.toLowerCase()
      setPeerNodeDisabled(stateFile, id, disabled)
      const member = members.get(id)
      if (disabled) {
        if (member !== undefined) {
          member.state = 'disabled'
          member.path = 'none'
          unmountPeer(member, false)
          mux?.dropSession(id)
          punch?.dropPeer(id)
          refreshMounts()
          directPolicy.schedulePathReport()
        } else if (mounts.deleteOfflinePeer(id)) {
          options.relayPool.unmountVirtual(id)
        }
      } else if (member !== undefined && gatewayState === 'authorized') {
        directPolicy.announcePeer({
          nodeId: id,
          publicKeyHex: member.publicKeyHex,
          name: member.name,
          lanEndpoints: member.lastLanEndpoints,
          reflexiveEndpoint: member.lastReflexive,
          startPunch: !forceRelayFromGateway,
        })
        if (member.state === 'eligible') mux?.enableRelayPath(id)
        directPolicy.schedulePathReport()
      }
    },

    announceSelfName(name) {
      if (stopped) return
      const trimmed = typeof name === 'string' ? name.trim().slice(0, 64) : ''
      if (trimmed === '') return
      if (gatewayState === 'authorized' || gatewayState === 'pending-approval') {
        wsSession.sendControl({ type: 'rename', name: trimmed })
      }
    },

    trustPeer(nodeId) {
      const id = nodeId.toLowerCase()
      const member = members.get(id)
      if (member === undefined) return false
      const moved = repinPeerKey(stateFile, id, member.publicKeyHex)
      if (!moved) return false
      directPolicy.announcePeer({
        nodeId: id,
        publicKeyHex: member.publicKeyHex,
        name: member.name,
        lanEndpoints: member.lastLanEndpoints,
        reflexiveEndpoint: member.lastReflexive,
        startPunch: !forceRelayFromGateway,
      })
      mux?.enableRelayPath(id)
      directPolicy.schedulePathReport()
      return true
    },

    reprobePunch() {
      if (!stopped && wsSession.getWs() === null && readPeerNetwork(stateFile) !== undefined && (gatewayState === 'paused' || gatewayState === 'offline')) {
        wsSession.reconnectNow()
      }
      if (edgeRelayEnabled) edgeRelay.refresh()
      if (stopped || forceRelayFromGateway) return
      if (gatewayState === 'authorized') {
        stun.resetRetryBackoff()
        stun.probeCurrentRoute(true)
        directPolicy.repunchEligiblePeers({ resetHold: true })
      }
    },

    refreshMounts,

    offlinePeers: () => mounts.offlinePeers(),

    status() {
      const peers: PeerEnginePeerStatus[] = []
      const peerVersions: Array<string | null> = []
      for (const member of members.values()) {
        peerVersions.push(member.pluginVersion)
        peers.push({
          nodeId: member.nodeId,
          name: member.name,
          state: member.state,
          path: member.path,
          natType: member.natType,
          rttMs: directPolicy.currentPathRttMs(member),
          mounted: member.mounted,
          directRttMs:
            member.directSmoothedRtt === null ? null : Math.round(member.directSmoothedRtt),
          directDemoted: member.directDemoted,
          directDemoteReason: member.directDemoted ? member.directDemoteReason : null,
          lastDirectDemoteReason: member.lastDirectDemoteReason,
          pluginVersion: member.pluginVersion,
        })
      }
      const selfPluginVersion = parseSemver(options.pluginVersion?.())?.normalized ?? (options.pluginVersion?.() ?? '')
      const recommendedGatewayVersion =
        parseSemver(options.recommendedGatewayVersion?.())?.normalized ?? (options.recommendedGatewayVersion?.() ?? '')
      const maxPeerPluginVersion = maxSemver(...peerVersions)
      const versionSync: PeerVersionSyncEvaluation =
        hasReceivedWelcome || gatewayVersionFromGateway !== null
          ? evaluatePeerVersionSync({
              pluginVersion: selfPluginVersion,
              recommendedGatewayVersion,
              gatewayVersion: gatewayVersionFromGateway,
              recommendedPluginVersion: recommendedPluginVersionFromGateway,
              maxPeerPluginVersion,
              gatewayWireCompatLevel,
            })
          : {
              pluginVersion: selfPluginVersion,
              gatewayVersion: null,
              recommendedGatewayVersion,
              wireCompatLevel: gatewayWireCompatLevel ?? PEER_WIRE_COMPAT_LEVEL,
              gatewayOutdated: false,
              pluginOutdated:
                parseSemver(selfPluginVersion) !== null &&
                maxSemver(recommendedPluginVersionFromGateway, maxPeerPluginVersion) !== null &&
                evaluatePeerVersionSync({
                  pluginVersion: selfPluginVersion,
                  recommendedGatewayVersion,
                  gatewayVersion: recommendedGatewayVersion || '0.0.0',
                  recommendedPluginVersion: recommendedPluginVersionFromGateway,
                  maxPeerPluginVersion,
                  gatewayWireCompatLevel,
                }).pluginOutdated,
              newerPluginVersion:
                parseSemver(selfPluginVersion) !== null
                  ? evaluatePeerVersionSync({
                      pluginVersion: selfPluginVersion,
                      recommendedGatewayVersion,
                      gatewayVersion: recommendedGatewayVersion || '0.0.0',
                      recommendedPluginVersion: recommendedPluginVersionFromGateway,
                      maxPeerPluginVersion,
                      gatewayWireCompatLevel,
                    }).newerPluginVersion
                  : null,
              inferredLegacyGateway: false,
            }
      const stunSnapshot = stun.statusSnapshot()
      const persistedNetwork = readPeerNetwork(stateFile)
      return {
        nodeId: identity.nodeId,
        gatewayState,
        deniedReason,
        clockSkew: wsSession.isClockSkewDetected(),
        ...(pauseReason !== null ? { pauseReason } : {}),
        ...(relayQuotaExhausted ? { relayQuotaExhausted: true } : {}),
        ...(relayQuotaState !== null ? { relayQuotaState: { ...relayQuotaState } } : {}),
        ...(persistedNetwork?.gatewayConsoleOrigin !== undefined
          ? { gatewayConsoleOrigin: persistedNetwork.gatewayConsoleOrigin }
          : {}),
        revokedNotice: readPeerRevokedNotice(stateFile) ?? null,
        networkId,
        maxPeers,
        natType: stunSnapshot.natType,
        stunProbeStatus: stunSnapshot.stunProbeStatus,
        stunProbeLatencyMs: stunSnapshot.stunProbeLatencyMs,
        punchCounters: {
          ...punchCounters,
          directDemotions: { ...punchCounters.directDemotions },
        },
        peers,
        directCapMs: directCap(),
        directCapSource: capFromGateway === null ? 'default' : 'gateway',
        forceRelay: forceRelayFromGateway,
        relayRoute: edgeRelayEnabled ? edgeRelay.relayId : null,
        preferredRelayId: edgeRelayEnabled ? edgeRelay.preferredRelayId : null,
        relayEdgeProbes: edgeRelayEnabled ? edgeRelay.probes : [],
        peerTuning: { ...activePeerTuning },
        versionSync,
      }
    },

    sendHostedFrame(bytes: Uint8Array): boolean {
      if (edgeRelayEnabled && edgeRelay.relayId !== null) {
        return edgeRelay.sendHostedFrame(bytes)
      }
      return wsSession.sendRawBinary(bytes)
    },

    hostedContext() {
      const net = readPeerNetwork(options.stateFile)
      return {
        gatewayOrigin: net?.gatewayHttpOrigin ?? null,
        networkId,
        relayId: edgeRelay.relayId,
        generation: edgeRelay.generation,
      }
    },

    stop() {
      if (stopped) return
      stopped = true
      stun.stopAddressWatch()
      wsSession.clearAuthDeadline()
      directPolicy.clearAllPendingPunchTimers()
      deniedReason = null
      pauseReason = null
      clearRelayQuota()
      edgeRelay.reset()
      relayLineReporter?.reset()
      try {
        for (const member of [...members.values()]) unmountPeer(member, false)
      } finally {
        members.clear()
        mounts.clearOfflinePeers(false)
        wsSession.disposeScheduling()
        directPolicy.dispose()
        stopEdgeHealth()
        stun.cancelFlight()
        stun.clearLossProbeCooldown()
        wsSession.closeTransport()
        mux?.close()
        mux = null
        punch?.close()
        punch = null
        gatewayState = 'unconfigured'
      }
    },
  }
}
