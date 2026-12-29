/**
 * PeerEngine — 本机作为 peer 节点加入虚拟网络的完整生命周期。
 * 四件东西在这里接线：
 *
 * 1. **网关 WS 控制连接**：`src/peer/ws-client.ts` 的零依赖 RFC6455 客户端
 *    连 `/peer/v1/ws`，走 challenge → auth 挑战应答握手（口令邀请带
 *    joinKeyProofHex 自动准入；无口令挂 pending 等管理员 REST approve 后
 *    原地升级）。断线指数退避重连（1s 起、2 倍增长、30s 封顶）。
 * 2. **本机独立 TOFU 锚定**：每个对端公告（welcome.peers / peer-joined /
 *    punch-coordinate）先过 `verifyOrPinPeerKey`——返回 `key-mismatch` 就把
 *    该对端标为 `identity-mismatch`：绝不握手、绝不挂载，即便网关状态是
 *    authorized。放行只有一条路：本机用户显式 `trustPeer()`（内部走
 *    `repinPeerKey` 换锚）。
 * 3. **RelayPool 自动编排**：通过 TOFU 且未被本机 `disabledNodes` 忽略的
 *    对端（按公告顺序、最多生效 `maxServers` 台）在 pool 里挂载**内存态**
 *    虚拟服务端条目：`mountVirtual` 的 client 用 `mux.createFetchForPeer()`
 *    当 fetch，于是 intercept / merge-streams / 插件桥 / 文件上传对同网
 *    节点天然生效，而纯 client 模式的 `servers` 列表一字不写。
 * 4. **路径与打洞**：`PeerPunchManager` 先跑 1000ms 优先 UDP 打洞
 *    （`onDirectReady` → mux 路径切 UDP、拓扑记 `lan`/`p2p`）；窗口过期
 *    `onPunchFallback` → mux 起网关 WS 中转握手、路径记 `relay`；直连事后
 *    打通/丢失各自热切换路径，ARQ 在途分片随新路径重传不断流。每 15s 和
 *    任意路径变化向网关发 `path-report` 控制帧（`/topology` 的数据源）：
 *    本机 TOFU 阻断的对端如实报 `blocked`，RTT 未知为 null、实测 0 原样
 *    保留，中继路径绝不沿用过期 UDP 延迟。
 */

import { randomBytes } from 'node:crypto'
import type { Socket as DgramSocket } from 'node:dgram'
import { hostname as osHostname } from 'node:os'

import {
  computeJoinKeyProof,
  parseInviteUri,
  signGatewayChallenge,
  signGatewayLeave,
} from './crypto.js'
import type { PeerIdentityKeyPair } from './crypto.js'
import { egressTagForEndpoint, MAX_PUNCH_START_AFTER_MS, probeStunNatType } from './punch.js'
import type { PeerNatType, PunchFallbackReason, PunchFrameSender, StunProbeStatus } from './punch.js'
import { capDualStackEndpoints, MAX_LAN_ENDPOINTS, PeerPunchManager } from './punch.js'
import type { DirectReadyInfo, PunchPeerInfo } from './punch.js'
import { PeerMux } from './mux.js'
import type { PeerPath } from './mux.js'
import { decodeFrameHeader, PeerFrameType } from './wire.js'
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
import { createPeerMountLifecycle } from './engine-mounts.js'
import type { PeerOfflineRecord } from './engine-mounts.js'
import { WsClient } from './ws-client.js'
import { classifyWsHandshakeError } from './ws-error.js'
import { PeerEdgeRelay, RelayLineReporter, relayLineKey } from './edge-relay.js'
import type { RelayEdgeProbe } from './edge-relay.js'
import { parseHostedPwaGuidance, type HostedPwaGuidance } from '../hosted-pwa/guidance.js'
import { isHostedFrameBuffer } from '../hosted-pwa/protocol.js'
import { safeNetworkInterfaces } from '../network-interfaces.js'
import type { NetworkInterfacesDict } from '../network-interfaces.js'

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

interface MemberRec {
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

const sameStunProbeContext = (a: StunProbeContext, b: StunProbeContext): boolean =>
  a.socket === b.socket &&
  a.connEpoch === b.connEpoch &&
  a.lanEpoch === b.lanEpoch &&
  a.edgeGeneration === b.edgeGeneration &&
  a.edgeOrigin === b.edgeOrigin &&
  a.hostname === b.hostname &&
  a.primaryPort === b.primaryPort &&
  a.altPort === b.altPort

const realClock = {
  now: () => Date.now(),
  setTimeout: (fn: () => void, ms: number) => setTimeout(fn, ms),
  clearTimeout: (handle: unknown) => clearTimeout(handle as ReturnType<typeof setTimeout>),
}

const DIRECT_EWMA_ALPHA = 0.3
const DIRECT_PROMOTE_RATIO = 0.7
const DIRECT_PROMOTE_STREAK = 2
const PEER_RELAY_HOLD_MS = 30_000
const PEER_RELAY_HOLD_MAX_MS = 300_000
const DIRECT_STABLE_RESET_MS = 120_000
const EDGE_HEALTH_INTERVAL_MS = 1_500
const STUN_KEEP_FRESH_MS = 60_000
const STUN_LOSS_REFRESH_COOLDOWN_MS = 2_500
const STUN_FAIL_BACKOFF_MS = [15_000, 30_000, 60_000, 120_000, 300_000] as const
const DEFAULT_REPROBE_BACKOFF_MS = [3_000, 8_000, 25_000, 60_000, 120_000, 300_000] as const
const CLOCK_SKEW_BACKOFF_MS = [60_000, 120_000, 300_000, 600_000] as const

const resolvePositiveMs = (value: unknown, fallback: number): number =>
  typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : fallback

const parseStartAfterMs = (value: unknown): number => {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return 0
  return Math.min(Math.round(value), MAX_PUNCH_START_AFTER_MS)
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

const parseConnSeq = (value: unknown): number | null =>
  typeof value === 'number' && Number.isInteger(value) && value > 0 ? value : null

const parseContinuityId = (value: unknown): string | null =>
  typeof value === 'string' && /^[0-9a-f]{32}$/.test(value) ? value : null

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

const parseWelcomeStun = (value: unknown): { primaryPort: number; altPort: number | null } | null => {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null
  const stun = value as Record<string, unknown>
  const primaryPort = stun['primaryPort']
  if (typeof primaryPort !== 'number' || !Number.isInteger(primaryPort) || primaryPort < 1 || primaryPort > 65535) return null
  const altPort = stun['altPort']
  if (altPort !== null && (typeof altPort !== 'number' || !Number.isInteger(altPort) || altPort < 1 || altPort > 65535)) return null
  return { primaryPort, altPort }
}

const sameWelcomeStun = (a: unknown, b: unknown): boolean => {
  const left = parseWelcomeStun(a)
  const right = parseWelcomeStun(b)
  if (left === null || right === null) return left === right
  return left.primaryPort === right.primaryPort && left.altPort === right.altPort
}

const normalizeLanEndpoints = (endpoints: readonly string[]): string[] => {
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

export function createPeerEngine(options: PeerEngineOptions): PeerEngine {
  const runtimeId = randomBytes(16).toString('hex')
  const clock = options.clock ?? realClock
  const fetchImpl = options.fetchImpl ?? globalThis.fetch
  const log = options.log ?? (() => {})
  const readNetworkInterfaces = (): NetworkInterfacesDict | null => safeNetworkInterfaces(options.networkInterfaces)
  const TRANSIENT_DENIED_REASONS = new Set([
    'gateway storage unavailable',
    'timestamp out of range',
    'admission changed',
  ])
  const identity: PeerIdentityKeyPair = {
    publicKeyHex: options.identity.publicKeyHex,
    privateKeyHex: options.identity.privateKeyHex,
    nodeId: options.identity.nodeId.toLowerCase(),
  }
  const stateFile = options.stateFile
  const pathReportMs = options.pathReportMs ?? 15_000
  const stunKeepFreshMs = resolvePositiveMs(options.stunKeepFreshMs, STUN_KEEP_FRESH_MS)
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
  let maxPeers: number | null = null
  let natType: PeerNatType | null = null
  let stunProbeStatus: PeerStunProbeStatus = 'idle'
  let stunProbeLatencyMs: number | null = null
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
  const punchCounters: PeerPunchCounters = createEmptyPunchCounters()
  let capFromGateway: number | null = null
  let connEpoch = 0
  let stunProbedAtEpoch = -1
  let nextStunRefreshAt = 0
  let nextStunKeepFreshAt = 0
  let stunFailStreak = 0
  let stunHealthState: 'init' | 'ok' | 'partial' | 'failing' = 'init'
  let stunProbeFlight: StunProbeFlight | null = null
  let lastLossStunProbeAt: number | null = null
  const resetStunBackoff = (): void => {
    stunFailStreak = 0
    stunHealthState = 'init'
  }
  const recordStunFailure = (): void => {
    punchCounters.stunFailures += 1
    stunFailStreak += 1
    const backoffMs = STUN_FAIL_BACKOFF_MS[Math.min(stunFailStreak - 1, STUN_FAIL_BACKOFF_MS.length - 1)]!
    nextStunRefreshAt = clock.now() + Math.max(backoffMs, options.stunProbeTimeoutMs ?? 2000)
    const transitionedToFailing = stunHealthState !== 'failing'
    stunHealthState = 'failing'
    if (transitionedToFailing) {
      try { options.onTelemetryError?.({ subsystem: 'peer_punch', errorCode: 'stun_probe_failed' }) } catch {}
      try { options.onTelemetryMetric?.({ metricKey: 'peer_stun', dimension: 'fail' }) } catch {}
    }
  }
  const cancelStunProbeFlight = (): void => {
    const flight = stunProbeFlight
    stunProbeFlight = null
    flight?.controller.abort()
  }
  let ws: WsClient | null = null
  let wsAttempt = 0
  let wsReconnectTimer: unknown = null
  let incompatibleRetryTimer: unknown = null
  let wsAuthTimer: unknown = null
  let clockSkewDetected = false
  let clockSkewStreak = 0
  let wsConnectedMetricEmitted = false
  const goneGraceTimers = new Map<string, unknown>()
  const clearGoneGrace = (nodeId: string): void => {
    const key = nodeId.toLowerCase()
    const timer = goneGraceTimers.get(key)
    if (timer !== undefined) {
      clock.clearTimeout(timer)
      goneGraceTimers.delete(key)
    }
  }
  let wsReconnectable = true
  let wsHadOpen = false
  let wsClosedAfterOpen = false
  let selfWsReanchorEpoch = 0
  let selfContinuityId: string | null = null
  let selfWsResumed = false
  let addressWatch: unknown = undefined
  const stopAddressWatch = (): void => {
    if (addressWatch !== undefined) clock.clearTimeout(addressWatch)
    addressWatch = undefined
  }
  let selfLanReanchorEpoch = 0
  let lastSelfLanKey: string | null = null
  let lastReportedLanEndpointsKey: string | null = null
  let punch: PeerPunchManager | null = null
  let mux: PeerMux | null = null
  let pathReportTimer: unknown = null
  let edgeHealthTimer: unknown = null
  let hasReceivedWelcome = false
  let gatewayVersionFromGateway: string | null = null
  let recommendedPluginVersionFromGateway: string | null = null
  let gatewayWireCompatLevel: number | null = null
  let forceRelayFromGateway = false
  let edgeRelayEnabled = true
  let gatewayMaxRelayFrameBytes = 1200
  let edgeMaxRelayFrameBytes = 1200
  let lastWelcomeStun: unknown = null
  let relayLineReporter: RelayLineReporter | null = null
  let activePeerTuning: PeerTuningConfig = { ...DEFAULT_PEER_TUNING }
  const members = new Map<string, MemberRec>()
  const pendingPunchTimers = new Map<string, unknown>()

  const clearPendingPunchTimer = (nodeId: string, releaseHold = true): void => {
    const timer = pendingPunchTimers.get(nodeId)
    if (timer !== undefined) {
      clock.clearTimeout(timer)
      pendingPunchTimers.delete(nodeId)
      if (releaseHold) punch?.releaseDelayedCoordinateHold(nodeId)
    }
  }

  const clearAllPendingPunchTimers = (): void => {
    if (pendingPunchTimers.size === 0) return
    const entries = [...pendingPunchTimers.entries()]
    pendingPunchTimers.clear()
    for (const [nodeId, timer] of entries) {
      clock.clearTimeout(timer)
      if (!stopped) punch?.releaseDelayedCoordinateHold(nodeId)
    }
  }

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

  const sendGatewayBinary = (bytes: Uint8Array): string | null => {
    if (edgeRelayEnabled) {
      const line = edgeRelay.trySendLine(bytes)
      if (line !== null) return relayLineKey(line.relayId, line.generation)
    }
    if (ws === null || ws.state !== 'open') return null
    try {
      ws.send(bytes, bytes[3] !== PeerFrameType.DATA)
      return null
    } catch (err) {
      if (err instanceof Error && 'code' in err && err.code === 'ERR_PEER_BACKPRESSURE') return null
      log(`peer engine: gateway ws send failed: ${err instanceof Error ? err.message : String(err)}`)
      return null
    }
  }

  const sendControl = (message: Record<string, unknown>): boolean => {
    if (ws === null || ws.state !== 'open') return false
    try {
      ws.send(JSON.stringify(message))
      return true
    } catch {
      return false
    }
  }

  const syncReportedLanEndpoints = (prefetched?: NetworkInterfacesDict | null): boolean => {
    if (stopped || gatewayState !== 'authorized' || punch === null) return false
    const lanEndpoints = normalizeLanEndpoints(punch.lanEndpoints(prefetched))
    const key = lanEndpointsSnapshotKey(lanEndpoints)
    if (key === lastReportedLanEndpointsKey) return false
    if (!sendControl({ type: 'lan-endpoints-update', lanEndpoints })) return false
    lastReportedLanEndpointsKey = key
    return true
  }

  const receiveRelayFrame = (data: Buffer): void => {
    if (mux === null || (gatewayState !== 'authorized' && gatewayState !== 'offline' && gatewayState !== 'connecting')) return
    const header = decodeFrameHeader(data)
    if (header === null || members.get(header.srcNodeId)?.state !== 'eligible') return
    mux.handleGatewayFrame(data)
  }
  const edgeRelay = new PeerEdgeRelay({
    identity,
    control: sendControl,
    receive: receiveRelayFrame,
    onHostedFrame: options.onHostedFrame,
    routeChanged: (nodeId) => {
      relayLineReporter?.routeChanged(nodeId)
      mux?.relayRouteChanged(nodeId)
    },
    receiveRouteChanged: (edge) => {
      edgeMaxRelayFrameBytes = edge === null ? 1200 : edge.maxFrameBytes
      syncMuxRelayFrameLimit()
      cancelStunProbeFlight()
      lastLossStunProbeAt = null
      if (edge === null) {
        stunProbedAtEpoch = -1
        runStunProbeOnce(lastWelcomeStun)
      } else {
        runStunProbeOnce(edge.stun, edge)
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

  const markMismatch = (member: MemberRec): void => {
    member.state = 'identity-mismatch'
    member.path = 'blocked'
    unmountPeer(member, false)
    mux?.dropSession(member.nodeId)
    punch?.dropPeer(member.nodeId)
    schedulePathReport()
    log(`peer engine: TOFU key-mismatch for ${member.nodeId} — blocked locally until trustPeer()`)
    try { options.onTelemetryError?.({ subsystem: 'peer_ws', errorCode: 'key_mismatch' }) } catch {}
  }

  const selfLanIpSignature = (prefetched?: NetworkInterfacesDict): string => {
    if (punch === null) return ''
    const ips = new Set<string>()
    for (const ep of punch.lanEndpoints(prefetched)) {
      const colon = ep.lastIndexOf(':')
      if (colon > 0) ips.add(ep.slice(0, colon))
    }
    return [...ips].sort().join(' ')
  }

  const parsePeerNatType = (raw: unknown): PeerNatType | null | undefined => {
    if (raw === undefined) return undefined
    if (raw === null) return null
    return raw === 'public' || raw === 'cone' || raw === 'symmetric' || raw === 'unknown' ? raw : null
  }

  const parsePortDelta = (raw: unknown): number | null | undefined => {
    if (raw === undefined) return undefined
    if (raw === null) return null
    if (typeof raw === 'number' && Number.isSafeInteger(raw) && raw !== 0 && Math.abs(raw) <= 65534) {
      return raw
    }
    return null
  }

  const buildPunchPeerInfo = (member: MemberRec, resetWindow = false): PunchPeerInfo => ({
    peerNodeId: member.nodeId,
    peerPublicKeyHex: member.publicKeyHex,
    lanEndpoints: member.lastLanEndpoints,
    reflexiveEndpoint: member.lastReflexive,
    candidateSyncMode: 'replace',
    ...(natType !== null ? { localNatType: natType } : {}),
    ...(member.natType !== null ? { peerNatType: member.natType } : {}),
    ...(member.portDelta !== undefined ? { peerPortDelta: member.portDelta } : {}),
    ...(resetWindow ? { resetWindow: true } : {}),
  })

  const refreshSymmetricPeersForLocalNat = (): void => {
    if (stopped || forceRelayFromGateway || punch === null) return
    const predictsPorts = natType === 'cone' || natType === 'public'
    for (const member of members.values()) {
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
    if (stopped || forceRelayFromGateway || gatewayState !== 'authorized' || punch === null) return
    for (const member of members.values()) {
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
          log(`peer engine: beginPunch(${member.nodeId}) candidates=${member.lastLanEndpoints.length + (member.lastReflexive !== null ? 1 : 0)} ours=${punch.lanEndpoints().length}`)
        }
      } catch {}
    }
  }

  const syncSelfLanKey = (
    prefetched?: NetworkInterfacesDict | null,
    opts: { triggerRepunch?: boolean } = {},
  ): boolean => {
    if (punch === null) return false
    if (prefetched === null) return false
    const nets = prefetched !== undefined ? prefetched : readNetworkInterfaces()
    if (nets === null) return false
    const cur = selfLanIpSignature(nets)
    if (lastSelfLanKey === null) {
      lastSelfLanKey = cur
      return false
    }
    if (cur !== lastSelfLanKey) {
      lastSelfLanKey = cur
      selfLanReanchorEpoch += 1
      cancelStunProbeFlight()
      resetStunBackoff()
      lastLossStunProbeAt = null
      if (gatewayState === 'authorized') {
        syncReportedLanEndpoints(nets)
      }
      if (edgeRelayEnabled && gatewayState === 'authorized') edgeRelay.refresh()
      if (gatewayState === 'authorized' && !forceRelayFromGateway && cur !== '') {
        const edge = edgeRelayEnabled ? edgeRelay.stunRoute : null
        runStunProbeOnce(edge === null ? lastWelcomeStun : edge.stun, edge ?? undefined, true)
        if (opts.triggerRepunch !== false) reconcilePeersForSelfLanChange(undefined, nets)
      }
      return true
    }
    return false
  }

  const resetPeerForReanchor = (member: MemberRec, reason: string, resetMux: boolean): void => {
    punch?.dropPeer(member.nodeId)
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
      applyArqProfile(member, 'relay', true)
      mux?.setRelayPath(member.nodeId, false)
    }
    log(`peer engine: re-anchored ${member.nodeId} (${reason})`)
    schedulePathReport()
  }

  const getDirectOrPunchingState = (nodeId: string) => {
    const keepAliveMs = options.punch?.keepAliveMs ?? 5_000
    const pState = punch?.peerState(nodeId) ?? null
    const keepDirectOrPunching =
      pState !== null &&
      (pState.state === 'punching' ||
        (pState.state === 'direct' && pState.recentRxAgeMs !== null && pState.recentRxAgeMs <= keepAliveMs))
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
    if (punch === null || activeEndpoint === null || activeEndpoint === '') return
    updateDirectMode(member, punch.classifyEndpoint(activeEndpoint, prefetchedNets))
  }

  const reconcilePeersForSelfLanChange = (
    excludeNodeId?: string,
    prefetchedNets?: NetworkInterfacesDict | null,
  ): void => {
    if (stopped || forceRelayFromGateway || gatewayState !== 'authorized' || punch === null) return
    for (const other of members.values()) {
      if (excludeNodeId !== undefined && other.nodeId === excludeNodeId) continue
      if (other.state !== 'eligible' || other.reanchoredAtSelfLanEpoch === selfLanReanchorEpoch) continue
      other.reanchoredAtSelfLanEpoch = selfLanReanchorEpoch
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

  const announcePeer = (info: {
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
  }): void => {
    if (stopped || networkId === null) return
    const nodeId = info.nodeId.toLowerCase()
    if (nodeId === identity.nodeId) return
    clearPendingPunchTimer(nodeId)
    clearGoneGrace(nodeId)
    if (mux === null) return
    const nets = info.prefetchedNets !== undefined ? info.prefetchedNets : readNetworkInterfaces()
    const selfLanChanged = syncSelfLanKey(nets, { triggerRepunch: false })
    const net = readPeerNetwork(stateFile)
    const disabled = net?.disabledNodes?.includes(nodeId) === true
    let member = members.get(nodeId)
    const isNewMember = member === undefined
    const oldLan = member !== undefined ? member.lastLanEndpoints : []
    const oldReflexive = member !== undefined ? member.lastReflexive : null
    const oldEndpointSet = !isNewMember
      ? canonicalEndpoints(oldLan, oldReflexive)
      : null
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
        reanchoredAtSelfWsEpoch: selfWsReanchorEpoch,
        reanchoredAtSelfLanEpoch: selfLanReanchorEpoch,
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
      members.set(nodeId, member)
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
    const selfWsEpochChanged = !isNewMember && member.reanchoredAtSelfWsEpoch !== selfWsReanchorEpoch
    const selfLanEpochChanged = !isNewMember && member.reanchoredAtSelfLanEpoch !== selfLanReanchorEpoch
    member.reanchoredAtSelfWsEpoch = selfWsReanchorEpoch
    member.reanchoredAtSelfLanEpoch = selfLanReanchorEpoch
    const keepAliveWindow = options.punch?.keepAliveMs ?? 5_000
    const existingPunchState = !forceRelayFromGateway ? punch?.peerState(nodeId) ?? null : null
    const hasWorkingDirect =
      member.directActive ||
      (existingPunchState !== null &&
        (existingPunchState.state === 'punching' ||
          (existingPunchState.state === 'direct' &&
            existingPunchState.recentRxAgeMs !== null &&
            existingPunchState.recentRxAgeMs <= keepAliveWindow)))
    const liveDirectAcrossGatewayRestart =
      previousContinuity !== null && member.continuityId !== null && hasWorkingDirect
    const resetMux =
      (continuityChanged && !liveDirectAcrossGatewayRestart) ||
      (connSeqChanged && !sameRuntime && !liveDirectAcrossGatewayRestart) ||
      (selfWsEpochChanged && !(selfWsResumed && sameRuntime) && !liveDirectAcrossGatewayRestart)
    const endpointsChanged = oldEndpointSet !== null
      && canonicalEndpoints(member.lastLanEndpoints, member.lastReflexive) !== oldEndpointSet

    if (disabled) {
      member.state = 'disabled'
      unmountPeer(member, false)
      mux.dropSession(nodeId)
      punch?.dropPeer(nodeId)
      if (!info.deferMount) refreshMounts()
      if (selfLanChanged && !info.deferMount) reconcilePeersForSelfLanChange(nodeId, nets)
      return
    }

    // 本机独立 TOFU：锚定不一致立刻阻断，绝不握手、绝不挂载。
    const tofu = verifyOrPinPeerKey(stateFile, nodeId, info.publicKeyHex)
    if (!tofu.ok) {
      member.publicKeyHex = info.publicKeyHex
      markMismatch(member)
      if (!info.deferMount) refreshMounts()
      if (selfLanChanged && !info.deferMount) reconcilePeersForSelfLanChange(nodeId, nets)
      return
    }
    mounts.deleteOfflinePeer(nodeId)
    member.publicKeyHex = info.publicKeyHex
    member.state = 'eligible'
    mux.ensureSession(nodeId, info.publicKeyHex, member.name)
    mux.setPeerName(nodeId, member.name)
    if (member.mounted) mounts.updateMountedName(nodeId, member.name)
    if (!info.deferMount) refreshMounts()
    if (forceRelayFromGateway) {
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
        log(`peer engine: beginPunch(${nodeId}) candidates=${member.lastLanEndpoints.length + (member.lastReflexive !== null ? 1 : 0)} ours=${punch.lanEndpoints(nets).length}`)
      } catch (err) {
        log(`peer engine: beginPunch refused for ${nodeId}: ${err instanceof Error ? err.message : String(err)}`)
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
    edgeRelay.removePeer(nodeId)
    const member = members.get(normalizedId)
    if (member === undefined) return
    unmountPeer(member, transient)
    mux?.dropSession(member.nodeId)
    punch?.dropPeer(member.nodeId)
    members.delete(member.nodeId)
    schedulePathReport()
  }

  const clearAuthDeadline = (): void => {
    if (wsAuthTimer !== null) clock.clearTimeout(wsAuthTimer)
    wsAuthTimer = null
  }

  const connectWs = (): void => {
    if (stopped || ws !== null) return
    const net = readPeerNetwork(stateFile)
    if (net === undefined) {
      gatewayState = 'unconfigured'
      return
    }
    networkId = net.networkId
    gatewayState = 'connecting'
    wsConnectedMetricEmitted = false
    let client: WsClient
    try {
      client = new WsClient(`${net.gatewayWsUrl.replace(/\/+$/, '')}/peer/v1/ws`, {}, { maxPendingBytes: 16 * 1024 * 1024 })
    } catch (err) {
      log(`peer engine: ws dial failed: ${err instanceof Error ? err.message : String(err)}`)
      try { options.onTelemetryError?.({ subsystem: 'peer_ws', errorCode: classifyWsHandshakeError(err) }) } catch {}
      try { options.onTelemetryMetric?.({ metricKey: 'peer_ws', dimension: 'handshake_failed' }) } catch {}
      gatewayState = 'offline'
      scheduleReconnect()
      return
    }
    ws = client
    let authTimedOut = false
    client.on('open', () => {
      if (ws !== client) return
      resetStunBackoff()
      if (wsClosedAfterOpen) {
        wsClosedAfterOpen = false
        selfWsReanchorEpoch += 1
      }
      wsHadOpen = true
      if (gatewayState !== 'connecting') return
      wsAuthTimer = clock.setTimeout(() => {
        if (stopped || ws !== client || gatewayState !== 'connecting') return
        clearAuthDeadline()
        authTimedOut = true
        gatewayState = 'offline'
        log('peer engine: gateway authentication timeout')
        try { options.onTelemetryError?.({ subsystem: 'peer_ws', errorCode: 'ws_keepalive_timeout' }) } catch {}
        client.close(1000, 'authentication timeout')
      }, wsAuthTimeoutMs)
    })
    client.on('message', (data, isBinary) => {
      if (ws !== client || authTimedOut) return
      if (isBinary) {
        if (gatewayState !== 'authorized') return
        const buf = Buffer.isBuffer(data) ? data : Buffer.from(data as ArrayBuffer)
        if (isHostedFrameBuffer(buf)) {
          options.onHostedFrame?.(buf)
          return
        }
        // 二进制帧只属于已入网连接；网关对挂起连接本来就不路由，这里再
        // 过一遍 TOFU 闸：非 eligible 成员的帧一律不进 mux。
        if (mux === null) return
        receiveRelayFrame(data)
        return
      }
      let message: Record<string, unknown>
      try {
        const parsed: unknown = JSON.parse(data.toString('utf8'))
        if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return
        message = parsed as Record<string, unknown>
      } catch {
        return
      }
      handleControl(message)
    })
    client.on('close', (code, reason) => {
      log(`peer engine: gateway ws closed (code=${code} reason=${reason || '—'} state=${gatewayState})`)
      if (ws !== client) return
      stopAddressWatch()
      clearAuthDeadline()
      clearAllPendingPunchTimers()
      ws = null
      lastReportedLanEndpointsKey = null
      relayQuotaExhausted = false
      if (wsHadOpen) wsClosedAfterOpen = true
      connEpoch += 1
      cancelStunProbeFlight()
      lastLossStunProbeAt = null
      if (stopped) return
      // paused 不再豁免重连——暂停期间保持的是受限控制连接，断线后
      // 沿既有有界退避恢复控制通道（auth 时按网关最新授权决定挂起或放行）。
      // 旧网关 deny 出的 paused 由 wsReconnectable=false 兜底，不在此重连。
      if (wsReconnectable && gatewayState !== 'revoked' && gatewayState !== 'unconfigured') {
        gatewayState = 'offline'
        scheduleReconnect()
      }
    })
    client.on('error', (err) => {
      log(`peer engine: gateway ws error: ${err.message}`)
      if (ws !== client) return
      const errCode = typeof (err as { code?: unknown }).code === 'string' ? (err as { code: string }).code : ''
      if (errCode === 'WS_KEEPALIVE_TIMEOUT') {
        try { options.onTelemetryError?.({ subsystem: 'peer_ws', errorCode: 'ws_keepalive_timeout' }) } catch {}
        return
      }
      if (client.state !== 'connecting') return
      try { options.onTelemetryError?.({ subsystem: 'peer_ws', errorCode: classifyWsHandshakeError(err) }) } catch {}
      try { options.onTelemetryMetric?.({ metricKey: 'peer_ws', dimension: 'handshake_failed' }) } catch {}
    })
  }

  const scheduleReconnect = (): void => {
    if (stopped || !wsReconnectable || wsReconnectTimer !== null) return
    const baseDelay = clockSkewDetected && clockSkewStreak > 0
      ? CLOCK_SKEW_BACKOFF_MS[Math.min(clockSkewStreak - 1, CLOCK_SKEW_BACKOFF_MS.length - 1)]!
      : Math.min(wsBase * 2 ** wsAttempt, wsMax)
    const delay = options.clock === undefined
      ? Math.max(50, Math.round(baseDelay * (0.7 + Math.random() * 0.3)))
      : baseDelay
    wsAttempt += 1
    wsReconnectTimer = clock.setTimeout(() => {
      wsReconnectTimer = null
      if (!stopped) connectWs()
    }, delay)
  }

  const handleControl = (message: Record<string, unknown>): void => {
    const type = message['type']
    if (type === 'challenge') {
      const net = readPeerNetwork(stateFile)
      const challengeHex = message['challengeHex']
      if (net === undefined || typeof challengeHex !== 'string' || !/^(?:[0-9a-f]{2})+$/i.test(challengeHex)) return
      const timestamp = clock.now()
      const selfPluginVer = parseSemver(options.pluginVersion?.())?.normalized
      const recGwVer = parseSemver(options.recommendedGatewayVersion?.())?.normalized
      const lanEndpoints = normalizeLanEndpoints(punch?.lanEndpoints() ?? [])
      const sent = sendControl({
        type: 'auth',
        networkId: net.networkId,
        nodeId: identity.nodeId,
        publicKeyHex: identity.publicKeyHex,
        name: options.serverName(),
        lanEndpoints,
        pauseHold: true,
        relayEdgeVersion: 1,
        reconnect: net.everAdmitted === true,
        wireCompatLevel: PEER_WIRE_COMPAT_LEVEL,
        ...(selfPluginVer !== undefined ? { pluginVersion: selfPluginVer } : {}),
        ...(recGwVer !== undefined ? { recommendedGatewayVersion: recGwVer } : {}),
        timestamp,
        signatureHex: signGatewayChallenge({
          privateKeyHex: identity.privateKeyHex,
          publicKeyHex: identity.publicKeyHex,
          challengeHex,
          networkId: net.networkId,
          nodeId: identity.nodeId,
          timestamp,
          ...(message['peerReconnectVersion'] === 1 ? { runtimeId } : {}),
        }),
        ...(message['peerReconnectVersion'] === 1 ? { runtimeId } : {}),
        ...(net.joinKey !== undefined
          ? { joinKeyProofHex: computeJoinKeyProof({ joinKey: net.joinKey, challengeHex, networkId: net.networkId, nodeId: identity.nodeId }) }
          : {}),
        ...(pendingJoinPermit !== undefined ? { joinPermit: pendingJoinPermit } : {}),
      })
      if (sent) lastReportedLanEndpointsKey = lanEndpointsSnapshotKey(lanEndpoints)
      return
    }
    if (type === 'welcome') {
      const status = message['status']
      if (status !== 'authorized' && status !== 'pending' && status !== 'mismatch' && status !== 'paused') return
      const nextAuthorized = status === 'authorized'
      const nextForceRelay = message['forceRelay'] === true
      const nextStun = message['stun'] ?? null
      const authorizationChanged = nextAuthorized !== (gatewayState === 'authorized')
      const forceRelayChanged = nextAuthorized && nextForceRelay !== forceRelayFromGateway
      const stunChanged = !sameWelcomeStun(nextStun, lastWelcomeStun)
      // A welcome may re-announce forceRelay, authorization, or STUN ports on
      // the same connection; any such change invalidates an in-flight probe.
      if (authorizationChanged || forceRelayChanged || stunChanged) cancelStunProbeFlight()
      if (stunChanged) stunProbedAtEpoch = -1
      clearAllPendingPunchTimers()
      pendingJoinPermit = undefined
      if (!edgeRelayEnabled || gatewayState !== 'authorized' || status !== 'authorized') {
        edgeRelay.reset()
        relayLineReporter?.reset()
      }
      if (wsClosedAfterOpen) {
        wsClosedAfterOpen = false
        selfWsReanchorEpoch += 1
      }
      wsHadOpen = true
      wsAttempt = 0
      clockSkewDetected = false
      clockSkewStreak = 0
      clearAuthDeadline()
      deniedReason = null
      hasReceivedWelcome = true
      gatewayVersionFromGateway = parseSemver(message['gatewayVersion'])?.normalized ?? null
      recommendedPluginVersionFromGateway = parseSemver(message['recommendedPluginVersion'])?.normalized ?? null
      gatewayWireCompatLevel =
        typeof message['wireCompatLevel'] === 'number' && Number.isInteger(message['wireCompatLevel'])
          ? (message['wireCompatLevel'] as number)
          : null
      const announcedCap = message['maxPeers']
      const validCap =
        typeof announcedCap === 'number' && Number.isSafeInteger(announcedCap) && announcedCap >= 2
          ? announcedCap
          : undefined
      if (validCap !== undefined) maxPeers = validCap
      const announcedRtt = message['peerDirectMaxRttMs']
      const validRtt =
        typeof announcedRtt === 'number' && Number.isSafeInteger(announcedRtt) && announcedRtt >= 0 && announcedRtt <= 10_000
          ? announcedRtt
          : undefined
      if (validRtt !== undefined) capFromGateway = validRtt
      const markAdmitted = status === 'authorized' || status === 'paused'
      const net = readPeerNetwork(stateFile)
      if (net !== undefined) {
        const needCap = validCap !== undefined && net.maxPeersFromGateway !== validCap
        const needRtt = validRtt !== undefined && net.peerDirectMaxRttMsFromGateway !== validRtt
        const needAdmit = markAdmitted && net.everAdmitted !== true
        if (needCap || needRtt || needAdmit) {
          writePeerNetwork(stateFile, {
            ...net,
            ...(validCap !== undefined ? { maxPeersFromGateway: validCap } : {}),
            ...(validRtt !== undefined ? { peerDirectMaxRttMsFromGateway: validRtt } : {}),
            ...(markAdmitted ? { everAdmitted: true } : {}),
          })
        }
      }
      if (markAdmitted && readPeerRevokedNotice(stateFile) !== undefined) {
        writePeerRevokedNotice(stateFile, undefined)
      }
      if (status === 'authorized') {
        const continuity = parseContinuityId(message['continuityId'])
        selfWsResumed = continuity !== null && continuity === selfContinuityId
        selfContinuityId = continuity
        const activeWs = ws
        stopAddressWatch()
        const address = activeWs?.localAddress?.replace(/^::ffff:/, '')
        const initialNets = readNetworkInterfaces()
        const addressPresent = (nets: NetworkInterfacesDict): boolean =>
          Object.values(nets).some((interfaces) => interfaces?.some((entry) => entry.address === address))
        if (initialNets === null) log('peer engine: networkInterfaces() failed transiently; keeping gateway ws alive until readable')
        if (continuity !== null && activeWs !== null && address !== undefined && (initialNets === null || addressPresent(initialNets))) {
          let readFailed = initialNets === null
          const scheduleAddressWatch = (): void => {
            const timer = clock.setTimeout(function tick() {
              addressWatch = undefined
              if (ws !== activeWs) return
              const nets = readNetworkInterfaces()
              if (nets === null) {
                if (!readFailed) {
                  readFailed = true
                  log('peer engine: networkInterfaces() failed transiently; keeping gateway ws alive until readable')
                }
              } else {
                readFailed = false
                if (!addressPresent(nets)) activeWs.abandon()
                else if (gatewayState === 'authorized') syncSelfLanKey(nets)
              }
              if (ws === activeWs) scheduleAddressWatch()
            }, 500)
            ;(timer as { unref?: () => void } | undefined)?.unref?.()
            addressWatch = timer
          }
          scheduleAddressWatch()
        }
        gatewayState = 'authorized'
        if (!wsConnectedMetricEmitted) {
          wsConnectedMetricEmitted = true
          try { options.onTelemetryMetric?.({ metricKey: 'peer_ws', dimension: 'connected' }) } catch {}
        }
        deniedReason = null
        pauseReason = null
        relayQuotaExhausted = message['relayQuotaExhausted'] === true
        forceRelayFromGateway = message['forceRelay'] === true
        if (forceRelayFromGateway) switchAllPeersToRelay()
        const rawFrameLimit = message['maxRelayFrameBytes']
        gatewayMaxRelayFrameBytes =
          typeof rawFrameLimit === 'number' && Number.isInteger(rawFrameLimit) && rawFrameLimit >= 1200
            ? rawFrameLimit
            : 1200
        syncMuxRelayFrameLimit()
        lastWelcomeStun = message['stun'] ?? null
        applyGatewayPeerTuning(message['peerTuning'])
        // Reconcile membership/endpoints first: announcePeer below drives
        // punching for the live peers only, never stale members.
        syncSelfLanKey(initialNets, { triggerRepunch: false })
        syncReportedLanEndpoints(initialNets)
        const livePeerIds = new Set<string>()
        for (const peer of Array.isArray(message['peers']) ? (message['peers'] as Array<Record<string, unknown>>) : []) {
          if (typeof peer?.nodeId !== 'string' || typeof peer?.publicKeyHex !== 'string') continue
          const pid = peer.nodeId.toLowerCase()
          livePeerIds.add(pid)
          const peerNat = parsePeerNatType(peer.natType)
          const peerDelta = parsePortDelta(peer.portDelta)
          announcePeer({
            nodeId: peer.nodeId,
            publicKeyHex: peer.publicKeyHex,
            name: typeof peer.name === 'string' ? peer.name : null,
            lanEndpoints: Array.isArray(peer.lanEndpoints) ? (peer.lanEndpoints as string[]) : null,
            reflexiveEndpoint: typeof peer.reflexiveEndpoint === 'string' ? peer.reflexiveEndpoint : null,
            ...(peerNat !== undefined ? { natType: peerNat } : {}),
            ...(peerDelta !== undefined ? { portDelta: peerDelta } : {}),
            connSeq: parseConnSeq(peer.connSeq),
            continuityId: parseContinuityId(peer.continuityId),
            pluginVersion: parseSemver(peer.pluginVersion)?.normalized ?? null,
            startPunch: !forceRelayFromGateway,
            deferMount: true,
            prefetchedNets: initialNets,
          })
        }
        for (const existingId of [...members.keys()]) {
          if (livePeerIds.has(existingId)) {
            clearGoneGrace(existingId)
            continue
          }
          const existing = members.get(existingId)
          if (existing !== undefined && (existing.directActive || existing.path === 'lan' || existing.path === 'p2p')) {
            if (!goneGraceTimers.has(existingId)) {
              const timer = clock.setTimeout(() => {
                goneGraceTimers.delete(existingId)
                if (!stopped && gatewayState === 'authorized' && members.has(existingId)) {
                  memberGone(existingId)
                }
              }, 20_000)
              ;(timer as { unref?: () => void } | undefined)?.unref?.()
              goneGraceTimers.set(existingId, timer)
            }
          } else {
            memberGone(existingId)
          }
        }
        refreshMounts()
        if (!forceRelayFromGateway) {
          runStunProbeOnce(message['stun'])
        }
        armPathReport()
        armEdgeHealth()
        schedulePathReport()
        options.onHostedGuidance?.(parseHostedPwaGuidance(message['hostedPwa']))
      } else {
        options.onHostedGuidance?.(null)
        selfContinuityId = null
        for (const existingId of [...members.keys()]) memberGone(existingId)
        if (status === 'pending') {
          pauseReason = null
          relayQuotaExhausted = false
          gatewayState = 'pending-approval'
        } else if (status === 'mismatch') {
          pauseReason = null
          relayQuotaExhausted = false
          gatewayState = 'mismatch'
        } else {
          pauseReason = message['pauseReason'] === 'quota' ? 'quota' : 'member'
          relayQuotaExhausted = false
          gatewayState = 'paused'
        }
      }
      return
    }
    if (type === 'hosted-pwa-updated' && gatewayState === 'authorized') {
      options.onHostedUpdated?.()
      return
    }
    if (edgeRelayEnabled && gatewayState === 'authorized' && edgeRelay.handle(message)) return
    if (!edgeRelayEnabled && (type === 'relay-catalog' || type === 'relay-ticket' || type === 'relay-residence')) return
    if (type === 'nat-updated' && gatewayState === 'authorized' && !forceRelayFromGateway) {
      const nextNat = message['natType']
      if (nextNat === 'public' || nextNat === 'cone' || nextNat === 'symmetric') {
        const prevNat = natType
        natType = nextNat
        const prevCanPredict = prevNat === 'cone' || prevNat === 'public'
        const nextCanPredict = natType === 'cone' || natType === 'public'
        if (prevCanPredict !== nextCanPredict) refreshSymmetricPeersForLocalNat()
      }
      return
    }
    if (type === 'denied') {
      clearAuthDeadline()
      clearAllPendingPunchTimers()
      cancelStunProbeFlight()
      lastLossStunProbeAt = null
      // 拒绝在握手前后都可能到达（挂起时被踢 / 入网后被暂停）——必须在
      // authorized 闸之前处理，否则挂在 connecting/pending 的连接会把拒绝
      // 静默吞掉，永远停在旧状态；同时卸载全部已挂载的远端工作区。
      const reason = typeof message['reason'] === 'string' ? message['reason'] : ''
      if (reason.startsWith('version-incompatible:')) {
        deniedReason = reason
        wsReconnectable = false
        gatewayState = 'incompatible'
        const gwVer = parseSemver(message['gatewayVersion'])?.normalized ?? null
        if (gwVer !== null) gatewayVersionFromGateway = gwVer
        for (const existingId of [...members.keys()]) memberGone(existingId, false)
        mounts.clearOfflinePeers(true)
        log(`peer engine: gateway version incompatible (${reason}) — retrying in 5m`)
        try { options.onTelemetryError?.({ subsystem: 'peer_ws', errorCode: 'version_incompatible' }) } catch {}
        if (incompatibleRetryTimer !== null) clock.clearTimeout(incompatibleRetryTimer)
        incompatibleRetryTimer = clock.setTimeout(() => {
          incompatibleRetryTimer = null
          if (!stopped && gatewayState === 'incompatible') {
            wsReconnectable = true
            gatewayState = 'offline'
            connectWs()
          }
        }, 5 * 60_000)
        ;(incompatibleRetryTimer as { unref?: () => void } | undefined)?.unref?.()
        try { ws?.close() } catch {}
        return
      }
      if (reason.includes('paused')) {
        deniedReason = reason !== '' ? reason : null
        pauseReason = /quota|suspended|entitlement/i.test(reason) ? 'quota' : 'member'
        relayQuotaExhausted = false
        wsReconnectable = false
        gatewayState = 'paused'
        for (const existingId of [...members.keys()]) memberGone(existingId)
        log(`peer engine: gateway paused (${reason})`)
        try { ws?.close() } catch {}
        return
      }
      if (TRANSIENT_DENIED_REASONS.has(reason)) {
        deniedReason = reason
        wsReconnectable = true
        gatewayState = 'offline'
        if (reason === 'timestamp out of range') {
          clockSkewDetected = true
          clockSkewStreak += 1
          if (clockSkewStreak === 1) {
            try { options.onTelemetryError?.({ subsystem: 'peer_ws', errorCode: 'ws_clock_skew' }) } catch {}
          }
        }
        for (const existingId of [...members.keys()]) memberGone(existingId)
        log(`peer engine: gateway transient denial (${reason}) — retaining credentials for retry`)
        try { ws?.close() } catch {}
        return
      }
      // PAS-3：区分“从未入网首次遭拒”与“已入网后遭撤销/移除”：
      // 两者都要断开全部对端并清除本地 peerNetwork 凭据防重启复活，但仅后者写入
      // 非凭据的撤销横幅供设置页/向导提示（“设备 xxx 网关已撤销授权”）。
      const prevNet = readPeerNetwork(stateFile)
      const wasAdmitted =
        prevNet?.everAdmitted === true ||
        gatewayState === 'authorized' ||
        gatewayState === 'paused' ||
        gatewayState === 'mismatch'
      if (wasAdmitted) {
        const deviceName = options.serverName().trim() || osHostname().trim() || identity.nodeId
        writePeerRevokedNotice(stateFile, {
          deviceName,
          gatewayHost: prevNet?.gatewayHttpOrigin ?? '',
          networkId: prevNet?.networkId ?? networkId ?? '',
          reason: reason || 'revoked',
          revokedAt: clock.now(),
        })
      }
      resetActiveSession()
      networkId = null
      writePeerNetwork(stateFile, undefined)
      deniedReason = reason !== '' ? reason : null
      pauseReason = null
      relayQuotaExhausted = false
      gatewayState = 'revoked'
      log(`peer engine: gateway denied (${reason || 'no reason'})`)
      try { options.onTelemetryError?.({ subsystem: 'peer_ws', errorCode: 'ws_denied' }) } catch {}
      return
    }
    if (type === 'paused') {
      clearAllPendingPunchTimers()
      selfContinuityId = null
      stopAddressWatch()
      edgeRelay.reset()
      relayLineReporter?.reset()
      relayQuotaExhausted = false
      if (gatewayState !== 'authorized') return
      connEpoch += 1
      cancelStunProbeFlight()
      lastLossStunProbeAt = null
      natType = null
      pauseReason = message['pauseReason'] === 'quota' ? 'quota' : 'member'
      gatewayState = 'paused'
      for (const existingId of [...members.keys()]) memberGone(existingId)
      log(`peer engine: paused by gateway (${pauseReason}) — control connection held for resume`)
      return
    }
    if (type === 'relay-quota-status' && gatewayState === 'authorized') {
      const nextExhausted = message['exhausted'] === true
      if (nextExhausted && !relayQuotaExhausted) {
        try { options.onTelemetryError?.({ subsystem: 'peer_relay', errorCode: 'quota_exceeded' }) } catch {}
      }
      relayQuotaExhausted = nextExhausted
      return
    }
    if (gatewayState !== 'authorized') return
    if (type === 'peer-joined') {
      if (typeof message['nodeId'] !== 'string' || typeof message['publicKeyHex'] !== 'string') return
      const peerNat = parsePeerNatType(message['natType'])
      const peerDelta = parsePortDelta(message['portDelta'])
      announcePeer({
        nodeId: message['nodeId'] as string,
        publicKeyHex: message['publicKeyHex'] as string,
        name: typeof message['name'] === 'string' ? message['name'] : null,
        lanEndpoints: Array.isArray(message['lanEndpoints']) ? (message['lanEndpoints'] as string[]) : null,
        reflexiveEndpoint: typeof message['reflexiveEndpoint'] === 'string' ? message['reflexiveEndpoint'] : null,
        ...(peerNat !== undefined ? { natType: peerNat } : {}),
        ...(peerDelta !== undefined ? { portDelta: peerDelta } : {}),
        connSeq: parseConnSeq(message['connSeq']),
        continuityId: parseContinuityId(message['continuityId']),
        pluginVersion: parseSemver(message['pluginVersion'])?.normalized ?? null,
        startPunch: !forceRelayFromGateway,
      })
      return
    }
    if (type === 'peer-renamed') {
      if (typeof message['nodeId'] !== 'string' || typeof message['name'] !== 'string') return
      const rid = (message['nodeId'] as string).toLowerCase()
      const newName = (message['name'] as string).trim()
      if (newName === '') return
      const member = members.get(rid)
      if (member !== undefined) {
        member.name = newName
        mux?.setPeerName(rid, newName)
        options.relayPool.updateVirtualName(rid, newName)
      }
      return
    }
    if (type === 'peer-left') {
      if (typeof message['nodeId'] === 'string') memberGone(message['nodeId'])
      refreshMounts()
      return
    }
    if (type === 'peer-paused') {
      if (typeof message['nodeId'] === 'string') memberGone(message['nodeId'])
      refreshMounts()
      return
    }
    if (type === 'punch-coordinate') {
      if (forceRelayFromGateway) return
      if (typeof message['peerNodeId'] !== 'string' || typeof message['publicKeyHex'] !== 'string') return
      const peerId = (message['peerNodeId'] as string).toLowerCase()
      const ver = parseSemver(message['pluginVersion'])?.normalized
      const peerNat = parsePeerNatType(message['natType'])
      const peerDelta = parsePortDelta(message['portDelta'])
      const delayMs = parseStartAfterMs(message['startAfterMs'])
      const payload = {
        nodeId: message['peerNodeId'] as string,
        publicKeyHex: message['publicKeyHex'] as string,
        name: null,
        lanEndpoints: Array.isArray(message['lanEndpoints']) ? (message['lanEndpoints'] as string[]) : null,
        reflexiveEndpoint: typeof message['reflexiveEndpoint'] === 'string' ? message['reflexiveEndpoint'] : null,
        ...(peerNat !== undefined ? { natType: peerNat } : {}),
        ...(peerDelta !== undefined ? { portDelta: peerDelta } : {}),
        connSeq: parseConnSeq(message['connSeq']),
        ...(ver !== undefined ? { pluginVersion: ver } : {}),
        startPunch: true,
      }
      clearPendingPunchTimer(peerId, false)
      if (delayMs === 0) {
        punch?.releaseDelayedCoordinateHold(peerId)
        announcePeer(payload)
        return
      }
      const scheduledEpoch = connEpoch
      const timer = clock.setTimeout(() => {
        pendingPunchTimers.delete(peerId)
        if (stopped || forceRelayFromGateway || gatewayState !== 'authorized' || scheduledEpoch !== connEpoch) {
          if (!stopped) punch?.releaseDelayedCoordinateHold(peerId)
          return
        }
        announcePeer(payload)
      }, delayMs)
      ;(timer as { unref?: () => void } | undefined)?.unref?.()
      pendingPunchTimers.set(peerId, timer)
      const member = members.get(peerId)
      const reflexiveArrived = member !== undefined &&
        member.lastReflexive === null &&
        typeof payload.reflexiveEndpoint === 'string' &&
        payload.reflexiveEndpoint !== ''
      const held = punch?.holdPunchWindowForDelayedCoordinate(
        peerId,
        payload.publicKeyHex,
        payload.reflexiveEndpoint,
        delayMs,
        reflexiveArrived,
      ) === true
      if (!held) punch?.releaseDelayedCoordinateHold(peerId)
      return
    }
    if (type === 'network-updated') {
      if (message['networkId'] !== networkId) return
      const stunChanged = message['stun'] !== undefined && !sameWelcomeStun(message['stun'], lastWelcomeStun)
      if (message['stun'] !== undefined) lastWelcomeStun = message['stun']
      const announcedForceRelay = typeof message['forceRelay'] === 'boolean' ? (message['forceRelay'] as boolean) : undefined
      const forceRelayChanged = announcedForceRelay !== undefined && announcedForceRelay !== forceRelayFromGateway
      if (forceRelayChanged || stunChanged) cancelStunProbeFlight()
      if (stunChanged) stunProbedAtEpoch = -1
      if (forceRelayChanged) {
        forceRelayFromGateway = announcedForceRelay
        if (forceRelayFromGateway) {
          switchAllPeersToRelay()
        } else {
          log('peer engine: gateway disabled forceRelay — restoring direct punch')
          stunProbedAtEpoch = -1
          lastLossStunProbeAt = null
          if (lastWelcomeStun !== null) {
            runStunProbeOnce(lastWelcomeStun)
          }
          repunchEligiblePeers({ logPunch: true })
        }
      }
      if (message['peerTuning'] !== undefined) {
        applyGatewayPeerTuning(message['peerTuning'])
      }
      const announced = message['maxPeers']
      const capOk = typeof announced === 'number' && Number.isSafeInteger(announced) && announced >= 2 && announced <= 64
      const announcedRtt = message['peerDirectMaxRttMs']
      const rttOk = typeof announcedRtt === 'number' && Number.isSafeInteger(announcedRtt) && announcedRtt >= 0 && announcedRtt <= 10_000
      if (!capOk && !rttOk) return
      const capChanged = capOk && announced !== maxPeers
      const rttChanged = rttOk && announcedRtt !== capFromGateway
      if (!capChanged && !rttChanged) return
      if (capChanged) maxPeers = announced as number
      if (rttChanged) capFromGateway = announcedRtt as number
      const net = readPeerNetwork(stateFile)
      if (net !== undefined && net.networkId === networkId) {
        const needCap = capChanged && net.maxPeersFromGateway !== announced
        const needRtt = rttChanged && net.peerDirectMaxRttMsFromGateway !== announcedRtt
        if (needCap || needRtt) {
          writePeerNetwork(stateFile, {
            ...net,
            ...(needCap ? { maxPeersFromGateway: announced as number } : {}),
            ...(needRtt ? { peerDirectMaxRttMsFromGateway: announcedRtt as number } : {}),
          })
        }
      }
      refreshMounts()
      return
    }
  }

  const runStunProbeOnce = (welcomeStun: unknown, edge?: { origin: string; generation: number }, refresh = false): void => {
    if (stopped || punch === null || forceRelayFromGateway) return
    const punchManager = punch
    const primarySocket = punchManager.getPrimarySocket()
    if (primarySocket === null) return
    if (options.udpProbe === null) return
    if (edge === undefined) {
      if ((!refresh && stunProbedAtEpoch === connEpoch) || edgeRelay.generation !== undefined) return
      stunProbedAtEpoch = connEpoch
    }
    const epoch = connEpoch
    const generation = edge?.generation
    const explicit = edge === undefined ? options.udpProbe : undefined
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
        const now = clock.now()
        nextStunRefreshAt = now + Math.max(15_000, options.stunProbeTimeoutMs ?? 2000)
        nextStunKeepFreshAt = now + Math.max(stunKeepFreshMs, options.stunProbeTimeoutMs ?? 2000)
        log('peer engine: STUN probe unavailable — authorized welcome carries no usable stun ports')
      }
      return
    }
    const net = readPeerNetwork(stateFile)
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
      cancelStunProbeFlight()
    }
    const controller = new AbortController()
    const flight: StunProbeFlight = { context, punchManager, controller }
    stunProbeFlight = flight
    nextStunRefreshAt = clock.now() + Math.max(15_000, options.stunProbeTimeoutMs ?? 2000)
    nextStunKeepFreshAt = clock.now() + Math.max(stunKeepFreshMs, options.stunProbeTimeoutMs ?? 2000)
    punchCounters.stunProbes += 1
    const probeStartedAt = clock.now()
    void probeStunNatType({
      primaryHost: hostname,
      primaryPort: probe.primaryPort,
      ...(effectiveAltPort !== null ? { altPort: effectiveAltPort } : {}),
      networkId: networkId ?? net.networkId,
      identity,
      ...(generation === undefined ? {} : { generation }),
      // 承重墙：从打洞层自己的 socket 发探测——网关记录并广播的
      // reflexiveEndpoint 必须是 peers 真能打到的那个端口。临时探测 socket
      // 一关，反射端口就成了黑洞，同机回环与真实 cone NAT 都打不通。
      socket: primarySocket,
      timeoutMs: options.stunProbeTimeoutMs ?? 2000,
      ...(options.networkInterfaces !== undefined ? { interfaces: options.networkInterfaces } : {}),
      signal: controller.signal,
    })
      .then((result) => {
        if (
          stopped ||
          gatewayState !== 'authorized' ||
          forceRelayFromGateway ||
          epoch !== connEpoch ||
          edgeRelay.generation !== generation ||
          punch !== punchManager
        ) {
          return
        }
        if (stunProbeFlight !== flight || punchManager.getPrimarySocket() !== primarySocket) {
          if (result.transportError === true) {
            if (stunProbeFlight === flight) {
              stunProbeStatus = 'error'
              stunProbeLatencyMs = Math.max(0, clock.now() - probeStartedAt)
              if (natType === null) natType = 'unknown'
            }
            recordStunFailure()
          }
          return
        }
        const latencyMs = Math.max(0, clock.now() - probeStartedAt)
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
          nextStunRefreshAt = clock.now() + Math.max(15_000, options.stunProbeTimeoutMs ?? 2000)
          if (prevHealth !== status) {
            try { options.onTelemetryMetric?.({ metricKey: 'peer_stun', dimension: status }) } catch {}
          }
        }
        const prevNat = natType
        if (result.natType !== 'unknown' || natType === null) natType = result.natType
        edgeRelay.setLocalEgressTag(egressTagForEndpoint(result.reflexiveEndpoint))
        log(`peer engine: STUN probe → ${result.natType} (reflexive=${result.reflexiveEndpoint !== null ? 'yes' : 'no'}, status=${status}, ${latencyMs}ms)`)
        const prevCanPredict = prevNat === 'cone' || prevNat === 'public'
        const nextCanPredict = natType === 'cone' || natType === 'public'
        if (prevCanPredict !== nextCanPredict) refreshSymmetricPeersForLocalNat()
      })
      .catch(() => {
        if (
          stopped ||
          gatewayState !== 'authorized' ||
          forceRelayFromGateway ||
          stunProbeFlight !== flight ||
          epoch !== connEpoch ||
          edgeRelay.generation !== generation ||
          punch !== punchManager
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
    return punch?.sessionRttMs(member.nodeId) ?? null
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
    for (const member of members.values()) {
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
    if (stopped || gatewayState !== 'authorized' || ws === null || ws.state !== 'open') return
    sendControl({ type: 'path-report', peers: currentPeerPaths() })
  }

  const pathReportArmed = { timer: null as unknown }
  const schedulePathReport = (): void => {
    if (stopped || pathReportArmed.timer !== null) return
    pathReportArmed.timer = clock.setTimeout(() => {
      pathReportArmed.timer = null
      sendPathReport()
    }, 200)
  }

  const armPathReport = (): void => {
    if (pathReportTimer !== null || stopped) return
    pathReportTimer = clock.setTimeout(function tick() {
      pathReportTimer = null
      sendPathReport()
      if (!stopped && gatewayState === 'authorized') {
        if (!forceRelayFromGateway) {
          const now = clock.now()
          const needsUrgentRefresh =
            natType === null ||
            natType === 'unknown' ||
            [...members.values()].some((member) => member.state === 'eligible' && !member.directActive)
          if (needsUrgentRefresh ? now >= nextStunRefreshAt : now >= nextStunKeepFreshAt) {
            const edge = edgeRelayEnabled ? edgeRelay.stunRoute : null
            runStunProbeOnce(edge === null ? lastWelcomeStun : edge.stun, edge ?? undefined, true)
          }
        }
        pathReportTimer = clock.setTimeout(tick, pathReportMs)
      }
    }, pathReportMs)
  }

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

  const applyArqProfile = (member: MemberRec, mode: 'lan' | 'p2p' | 'relay', force = false): void => {
    if (mux === null) return
    const profile = arqProfileForPath(mode, member.directSmoothedRtt, activePeerTuning)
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

  const switchAllPeersToRelay = (): void => {
    clearAllPendingPunchTimers()
    cancelStunProbeFlight()
    lastLossStunProbeAt = null
    for (const member of members.values()) {
      if (member.state !== 'eligible') continue
      punch?.dropPeer(member.nodeId)
      applyArqProfile(member, 'relay', true)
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
      member.directPreservedAcrossLanChange = false
    }
    log('peer engine: gateway enabled forceRelay — switching all peers to relay')
    schedulePathReport()
  }

  const onDirectReady = (nodeId: string, info: DirectReadyInfo): void => {
    log(`peer engine: direct ready ${nodeId} via ${info.mode} ${info.endpoint} rtt=${info.rttMs}`)
    const member = members.get(nodeId)
    if (member === undefined) return
    if (member.punchCycleOpen) {
      member.punchCycleOpen = false
      punchCounters.punchSuccesses += 1
      if (!member.initialPunchMetricReported) {
        member.initialPunchMetricReported = true
        try {
          options.onTelemetryMetric?.({
            metricKey: 'peer_punch',
            dimension: info.mode === 'lan' ? 'direct_lan' : 'direct_p2p',
          })
        } catch {}
      }
    }
    if (forceRelayFromGateway) {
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
    if (clock.now() >= member.peerRelayHoldUntil && directCap() <= 0) {
      member.path = info.mode
      member.directActive = true
      member.directPromotedAt = clock.now()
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
    if (forceRelayFromGateway) return
    const member = members.get(nodeId.toLowerCase())
    if (member === undefined || member.state !== 'eligible') return
    updateDirectMode(member, info.mode)
  }

  const onPunchFallback = (
    nodeId: string,
    reason: PunchFallbackReason = 'hello-timeout',
    meta?: { isReprobe: boolean; isIdleRevival: boolean },
  ): void => {
    const member = members.get(nodeId)
    if (member !== undefined) member.punchCycleOpen = false
    punchCounters.punchFallbacks += 1
    let errorCode:
      | 'punch_zero_candidates'
      | 'punch_symmetric_mismatch'
      | 'punch_hello_timeout'
      | 'punch_ack_timeout'
    // Observed failure evidence outranks the NAT heuristic: an empty candidate
    // set and an inbound HELLO that never completed its ACK both explain the
    // failure better than "both sides look symmetric".
    if (reason === 'zero-candidates') {
      punchCounters.zeroCandidatePunches += 1
      errorCode = 'punch_zero_candidates'
    } else if (reason === 'ack-timeout') {
      punchCounters.ackTimeouts += 1
      errorCode = 'punch_ack_timeout'
    } else if (natType === 'symmetric' && member?.natType === 'symmetric') {
      punchCounters.symmetricMismatches += 1
      errorCode = 'punch_symmetric_mismatch'
    } else {
      punchCounters.helloTimeouts += 1
      errorCode = 'punch_hello_timeout'
    }
    log(`peer engine: punch fallback ${nodeId} (window expired) reason=${errorCode}`)
    const isBackgroundRetry = meta?.isReprobe === true || meta?.isIdleRevival === true
    if (!isBackgroundRetry) {
      try { options.onTelemetryError?.({ subsystem: 'peer_punch', errorCode }) } catch {}
      if (member === undefined || !member.initialPunchMetricReported) {
        if (member !== undefined) member.initialPunchMetricReported = true
        try { options.onTelemetryMetric?.({ metricKey: 'peer_punch', dimension: 'fallback_relay' }) } catch {}
      }
    }
    if (member === undefined) return
    member.path = 'relay'
    applyArqProfile(member, 'relay', true)
    mux?.enableRelayPath(nodeId)
    schedulePathReport()
  }

  const directCap = (): number => {
    if (capFromGateway !== null) return capFromGateway
    const raw = options.directMaxRttMs?.()
    return typeof raw === 'number' && Number.isSafeInteger(raw) && raw >= 0 && raw <= 10_000 ? raw : 300
  }

  const applyGatewayPeerTuning = (raw: unknown): void => {
    const next = parsePeerTuning(raw)
    const changed = (Object.keys(DEFAULT_PEER_TUNING) as Array<keyof PeerTuningConfig>).some(
      (k) => activePeerTuning[k] !== next[k],
    )
    activePeerTuning = next
    mux?.setPeerTuning({
      wsReorderGraceMs: next.wsReorderGraceMs,
      sackCoalesceFrames: next.sackCoalesceFrames,
      stallSuspectMs: next.directStallSuspectMs,
    })
    if (!changed) return
    for (const member of members.values()) {
      if (member.state !== 'eligible') continue
      const activeMode: 'lan' | 'p2p' | 'relay' =
        member.directActive && member.directMode !== null ? member.directMode : 'relay'
      applyArqProfile(member, activeMode, true)
    }
  }

  const armRelayHold = (member: MemberRec): void => {
    // One continuous outage charges one hold: keepalive/rtt demotion and the
    // later onDirectLost for the same loss must not stack or escalate, even
    // when the first hold expires before the loss deadline lands.
    if (member.relayHoldCharged) return
    const now = clock.now()
    if (member.directActive && member.directPromotedAt > 0 && now - member.directPromotedAt >= DIRECT_STABLE_RESET_MS) {
      member.relayHoldStep = 0
    }
    const holdMs = Math.min(activePeerTuning.relayHoldMaxMs, activePeerTuning.relayHoldBaseMs * (2 ** member.relayHoldStep))
    member.peerRelayHoldUntil = Math.max(member.peerRelayHoldUntil, now + holdMs)
    member.relayHoldStep = Math.min(member.relayHoldStep + 1, 4)
    member.relayHoldCharged = true
    member.directPromotedAt = 0
  }

  const promoteDirect = (member: MemberRec): void => {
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
    member.directPromotedAt = clock.now()
    member.relayHoldCharged = false
    member.directDemoted = false
    member.directDemoteReason = null
    member.directGoodStreak = 0
    log(`peer engine: direct ${member.nodeId} rtt ok — switching to ${member.path}`)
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
    try { options.onTelemetryError?.({ subsystem: 'peer_punch', errorCode }) } catch {}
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
      punchCounters.directDemotions.rttCap += 1
      reportDirectDrop(member, 'direct_demoted_rtt')
    } else if (effectiveDetail === 'arq-stalled') {
      punchCounters.directDemotions.arqStalled += 1
      reportDirectDrop(member, 'direct_demoted_arq_stalled')
    } else if (effectiveDetail === 'path-lost') {
      punchCounters.directDemotions.pathLost += 1
      reportDirectDrop(member, keepaliveTimeout ? 'udp_keepalive_timeout' : 'direct_demoted_path_lost')
    } else {
      punchCounters.directDemotions.peerRelay += 1
    }
    armRelayHold(member)
    applyArqProfile(member, 'relay', true)
    mux?.setRelayPath(member.nodeId, true)
    member.path = 'relay'
    member.directActive = false
    member.directDemoted = true
    member.directDemoteReason = reason
    member.lastDirectDemoteReason = effectiveDetail
    member.directGoodStreak = 0
    log(`peer engine: direct ${member.nodeId} ${why} — relaying`)
    schedulePathReport()
  }

  const onPingUnanswered = (nodeId: string): void => {
    const member = members.get(nodeId.toLowerCase())
    if (member === undefined || member.state !== 'eligible') return
    member.directMissedPings += 1
    if (member.directMissedPings < 2) return
    if (member.directActive) {
      punchCounters.udpKeepaliveTimeouts += 1
      demoteDirect(member, 'path-lost', 'keepalive unanswered ×2', 'path-lost', true)
    } else {
      member.directGoodStreak = 0
    }
  }

  const onRttSample = (nodeId: string, rtt: number): void => {
    if (forceRelayFromGateway) return
    const member = members.get(nodeId.toLowerCase())
    if (member === undefined || member.state !== 'eligible') return
    member.directMissedPings = 0
    const cap = directCap()
    const busy = member.directActive && (mux?.hasActiveTraffic(member.nodeId) ?? false)
    if (member.directActive && busy && cap > 0 && rtt > cap) {
      if (member.directPromotedAt > 0 && clock.now() - member.directPromotedAt >= DIRECT_STABLE_RESET_MS) {
        member.relayHoldStep = 0
      }
      return
    }
    const prevSmoothed = member.directSmoothedRtt
    member.directSmoothedRtt =
      prevSmoothed === null ? rtt : prevSmoothed * (1 - DIRECT_EWMA_ALPHA) + rtt * DIRECT_EWMA_ALPHA
    if (member.directActive) {
      if (member.directPromotedAt > 0 && clock.now() - member.directPromotedAt >= DIRECT_STABLE_RESET_MS) {
        member.relayHoldStep = 0
      }
      if (cap > 0 && rtt > cap && prevSmoothed !== null && prevSmoothed > cap) {
        demoteDirect(member, 'rtt-cap', `rtt ${rtt}ms over cap ${cap}ms`)
        return
      }
      if (member.directMode === 'p2p') applyArqProfile(member, 'p2p', false)
      return
    }
    if (clock.now() < member.peerRelayHoldUntil) {
      member.directGoodStreak = 0
      return
    }
    if (cap <= 0) {
      promoteDirect(member)
      return
    }
    if (rtt <= cap * activePeerTuning.directPromoteRatio) {
      member.directGoodStreak += 1
      if (member.directGoodStreak >= activePeerTuning.directPromoteStreak) {
        promoteDirect(member)
      } else {
        punch?.triggerFastProbe(member.nodeId, false)
      }
      return
    }
    member.directGoodStreak = 0
    if (!member.directDemoted && rtt > cap) {
      member.directDemoted = true
      member.directDemoteReason = 'rtt-cap'
      member.lastDirectDemoteReason = 'rtt-cap'
      member.path = 'relay'
      punchCounters.directDemotions.rttCap += 1
      reportDirectDrop(member, 'direct_demoted_rtt')
      log(`peer engine: direct ${member.nodeId} rtt ${rtt}ms over cap ${cap}ms — relaying`)
      schedulePathReport()
    }
  }

  const onDirectLost = (nodeId: string): void => {
    const member = members.get(nodeId)
    if (member === undefined) return
    log(`peer engine: direct lost ${nodeId} — relaying`)
    punchCounters.directLost += 1
    reportDirectDrop(member, 'direct_lost')
    armRelayHold(member)
    member.path = 'relay'
    applyArqProfile(member, 'relay', true)
    mux?.setRelayPath(nodeId, true)
    // A specific demote (rtt-cap / arq-stalled) that already fired in this
    // outage owns the history; the later loss deadline must not flatten it to
    // the generic path-lost. A fresh outage after recovery starts clean.
    if (!(member.directDemoted && member.lastDirectDemoteReason !== null)) {
      member.lastDirectDemoteReason = member.directDemoteReason ?? 'path-lost'
    }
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
    if (!stopped && gatewayState === 'authorized' && !forceRelayFromGateway) {
      const now = clock.now()
      if (lastLossStunProbeAt === null || now - lastLossStunProbeAt >= STUN_LOSS_REFRESH_COOLDOWN_MS) {
        lastLossStunProbeAt = now
        const edge = edgeRelayEnabled ? edgeRelay.stunRoute : null
        runStunProbeOnce(edge === null ? lastWelcomeStun : edge.stun, edge ?? undefined, true)
      }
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

  const onSocketRecovered = (family: 4 | 6): void => {
    cancelStunProbeFlight()
    resetStunBackoff()
    lastLossStunProbeAt = null
    if (stopped || gatewayState !== 'authorized') return
    syncReportedLanEndpoints()
    if (forceRelayFromGateway) return
    log(`peer engine: udp${family} socket recovered — refreshing STUN and re-punching eligible peers`)
    const edge = edgeRelayEnabled ? edgeRelay.stunRoute : null
    runStunProbeOnce(edge === null ? lastWelcomeStun : edge.stun, edge ?? undefined, true)
    repunchEligiblePeers()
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
    const hasCustomReprobe =
      options.punch?.reprobeBackoffMs !== undefined ||
      options.punch?.reprobeInitialDelaysMs !== undefined ||
      options.punch?.reprobeIntervalMs !== undefined
    punch = new PeerPunchManager({
      networkId: net.networkId,
      identity,
      ...(injectedSocket !== undefined ? { socket: injectedSocket } : { bindHost: '0.0.0.0' }),
      enableIpv6: options.punch?.enableIpv6 ?? true,
      clock,
      ...(!hasCustomReprobe
        ? { reprobeBackoffMs: DEFAULT_REPROBE_BACKOFF_MS }
        : { reprobeInitialDelaysMs: [3_000, 8_000] as const, reprobeIntervalMs: 25_000 }),
      fastConfirmDelayMs,
      ...(options.punch?.pingRetryDelayMs === undefined && fastConfirmDelayMs > 0
        ? { pingRetryDelayMs: Math.min(1_500, Math.floor(keepAliveMs * 0.4)) }
        : {}),
      ...(options.punch ?? {}),
      ...(options.networkInterfaces !== undefined ? { interfaces: options.networkInterfaces } : {}),
      onDirectReady,
      onDirectEndpointChanged,
      onPunchFallback,
      onPunchAttempt: (peerNodeId) => {
        const member = members.get(peerNodeId)
        if (member !== undefined) member.punchCycleOpen = true
        punchCounters.punchAttempts += 1
      },
      onDirectLost,
      onRttSample,
      onPingUnanswered,
      onSocketRecovered,
      onEncryptedFrame: (header, plaintext) => {
        const m = members.get(header.srcNodeId.toLowerCase())
        mux?.handleOpenedFrame(header, plaintext)
        if (m !== undefined && !forceRelayFromGateway) {
          const now = clock.now()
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
          const cap = directCap()
          if (
            !m.directActive &&
            now >= m.peerRelayHoldUntil &&
            (cap <= 0 || m.directSmoothedRtt === null || m.directSmoothedRtt <= cap * activePeerTuning.directPromoteRatio)
          ) {
            punch?.triggerFastProbe(m.nodeId, true)
          }
        }
      },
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
      onDirectStalled: (peerNodeId) => {
        if (stopped) return
        const m = members.get(peerNodeId.toLowerCase())
        if (m !== undefined && m.state === 'eligible' && m.directActive) {
          demoteDirect(m, 'path-lost', 'direct arq stalled', 'arq-stalled')
        }
      },
      onPathChanged: (peerNodeId, path) => {
        if (path === 'ws' || path === 'udp') {
          void options.relayPool.reconnect?.(peerNodeId)
        }
      },
      onPeerRelayDemoted: (peerNodeId) => {
        if (stopped) return
        const member = members.get(peerNodeId.toLowerCase())
        if (member === undefined) return
        armRelayHold(member)
        member.peerRelayDemotedAt = clock.now()
        member.path = 'relay'
        member.directActive = false
        member.directDemoted = true
        member.directDemoteReason = 'peer-relay'
        member.lastDirectDemoteReason = 'peer-relay'
        member.directGoodStreak = 0
        punchCounters.directDemotions.peerRelay += 1
        applyArqProfile(member, 'relay', true)
        schedulePathReport()
        log(`peer engine: peer ${member.nodeId} demoted to relay — syncing local path`)
      },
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

  const resetActiveSession = (): void => {
    edgeRelay.reset()
    relayLineReporter?.reset()
    pendingJoinPermit = undefined
    pauseReason = null
    relayQuotaExhausted = false
    clearAuthDeadline()
    clearAllPendingPunchTimers()
    for (const member of [...members.values()]) {
      unmountPeer(member, false)
      mux?.dropSession(member.nodeId)
      punch?.dropPeer(member.nodeId)
    }
    members.clear()
    mounts.clearOfflinePeers(true)
    if (wsReconnectTimer !== null) {
      clock.clearTimeout(wsReconnectTimer)
      wsReconnectTimer = null
    }
    if (incompatibleRetryTimer !== null) {
      clock.clearTimeout(incompatibleRetryTimer)
      incompatibleRetryTimer = null
    }
    for (const timer of goneGraceTimers.values()) clock.clearTimeout(timer)
    goneGraceTimers.clear()
    if (pathReportTimer !== null) {
      clock.clearTimeout(pathReportTimer)
      pathReportTimer = null
    }
    if (edgeHealthTimer !== null) {
      clock.clearTimeout(edgeHealthTimer)
      edgeHealthTimer = null
    }
    if (pathReportArmed.timer !== null) {
      clock.clearTimeout(pathReportArmed.timer)
      pathReportArmed.timer = null
    }
    wsReconnectable = false
    wsHadOpen = false
    wsClosedAfterOpen = false
    selfWsReanchorEpoch = 0
    selfContinuityId = null
    selfWsResumed = false
    stopAddressWatch()
    selfLanReanchorEpoch = 0
    lastSelfLanKey = null
    lastReportedLanEndpointsKey = null
    activePeerTuning = { ...DEFAULT_PEER_TUNING }
    try { ws?.close() } catch {}
    ws = null
    mux?.close()
    mux = null
    punch?.close()
    punch = null
    // 换代：resetActiveSession 先把 ws 置 null，旧连接的 close 事件因此不会
    // 走到 close 回调里的换代（ws !== client 早退）——这里必须自己换代，
    // 换网/leave 之后在途探测的迟到结果才不会写进新会话。
    connEpoch += 1
    nextStunRefreshAt = 0
    nextStunKeepFreshAt = 0
    resetStunBackoff()
    clockSkewDetected = false
    clockSkewStreak = 0
    wsConnectedMetricEmitted = false
    cancelStunProbeFlight()
    lastLossStunProbeAt = null
    natType = null
    stunProbeStatus = 'idle'
    stunProbeLatencyMs = null
    maxPeers = null
    deniedReason = null
    hasReceivedWelcome = false
    gatewayVersionFromGateway = null
    recommendedPluginVersionFromGateway = null
    gatewayWireCompatLevel = null
    forceRelayFromGateway = false
    lastWelcomeStun = null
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
      const sameNet = existing?.networkId === parsed.networkId
      const allowEdge = isEdgeRelayAllowed(parsed.httpOrigin)
      const nextPreferred = joinOptions?.preferredRelayId !== undefined
        ? joinOptions.preferredRelayId
        : (sameNet ? (existing?.preferredRelayId ?? null) : null)
      const resolvedPreferred = allowEdge && typeof nextPreferred === 'string' && /^[a-z0-9][a-z0-9-]{0,47}$/.test(nextPreferred)
        ? nextPreferred
        : null
      resetActiveSession()
      edgeRelayEnabled = allowEdge
      pendingJoinPermit = joinPermit
      writePeerRevokedNotice(stateFile, undefined)
      writePeerNetwork(stateFile, {
        inviteUri: invite,
        gatewayWsUrl: parsed.wsUrl,
        gatewayHttpOrigin: parsed.httpOrigin,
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
      wsReconnectable = true
      wsAttempt = 0
      const manager = buildPunch()
      if (manager !== null) await manager.ready()
      buildMux()
      connectWs()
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
      wsReconnectable = true
      wsAttempt = 0
      void (async () => {
        try {
          const manager = buildPunch()
          if (manager !== null) await manager.ready()
          if (stopped || punch !== manager) return
          buildMux()
          connectWs()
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
          schedulePathReport()
        } else if (mounts.deleteOfflinePeer(id)) {
          options.relayPool.unmountVirtual(id)
        }
      } else if (member !== undefined && gatewayState === 'authorized') {
        announcePeer({
          nodeId: id,
          publicKeyHex: member.publicKeyHex,
          name: member.name,
          lanEndpoints: member.lastLanEndpoints,
          reflexiveEndpoint: member.lastReflexive,
          startPunch: !forceRelayFromGateway,
        })
        if (member.state === 'eligible') mux?.enableRelayPath(id)
        schedulePathReport()
      }
    },

    announceSelfName(name) {
      if (stopped) return
      const trimmed = typeof name === 'string' ? name.trim().slice(0, 64) : ''
      if (trimmed === '') return
      if (gatewayState === 'authorized' || gatewayState === 'pending-approval') {
        sendControl({ type: 'rename', name: trimmed })
      }
    },

    trustPeer(nodeId) {
      const id = nodeId.toLowerCase()
      const member = members.get(id)
      if (member === undefined) return false
      const moved = repinPeerKey(stateFile, id, member.publicKeyHex)
      if (!moved) return false
      announcePeer({
        nodeId: id,
        publicKeyHex: member.publicKeyHex,
        name: member.name,
        lanEndpoints: member.lastLanEndpoints,
        reflexiveEndpoint: member.lastReflexive,
        startPunch: !forceRelayFromGateway,
      })
      mux?.enableRelayPath(id)
      schedulePathReport()
      return true
    },

    reprobePunch() {
      if (!stopped && ws === null && readPeerNetwork(stateFile) !== undefined && (gatewayState === 'paused' || gatewayState === 'offline')) {
        if (wsReconnectTimer !== null) {
          clock.clearTimeout(wsReconnectTimer)
          wsReconnectTimer = null
        }
        wsAttempt = 0
        wsReconnectable = true
        connectWs()
      }
      if (edgeRelayEnabled) edgeRelay.refresh()
      if (stopped || forceRelayFromGateway) return
      if (gatewayState === 'authorized') {
        resetStunBackoff()
        const edge = edgeRelayEnabled ? edgeRelay.stunRoute : null
        runStunProbeOnce(edge === null ? lastWelcomeStun : edge.stun, edge ?? undefined, true)
        repunchEligiblePeers({ resetHold: true })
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
          rttMs: currentPathRttMs(member),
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
      return {
        nodeId: identity.nodeId,
        gatewayState,
        deniedReason,
        clockSkew: clockSkewDetected,
        ...(pauseReason !== null ? { pauseReason } : {}),
        ...(relayQuotaExhausted ? { relayQuotaExhausted: true } : {}),
        revokedNotice: readPeerRevokedNotice(stateFile) ?? null,
        networkId,
        maxPeers,
        natType,
        stunProbeStatus,
        stunProbeLatencyMs,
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
      if (ws !== null && ws.state === 'open' && gatewayState === 'authorized') {
        try {
          ws.send(bytes)
          return true
        } catch {
          return false
        }
      }
      return false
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
      stopAddressWatch()
      clearAuthDeadline()
      clearAllPendingPunchTimers()
      deniedReason = null
      clockSkewDetected = false
      clockSkewStreak = 0
      pauseReason = null
      relayQuotaExhausted = false
      edgeRelay.reset()
      relayLineReporter?.reset()
      for (const member of [...members.values()]) unmountPeer(member, false)
      members.clear()
      mounts.clearOfflinePeers(false)
      if (wsReconnectTimer !== null) {
        clock.clearTimeout(wsReconnectTimer)
        wsReconnectTimer = null
      }
      if (pathReportTimer !== null) {
        clock.clearTimeout(pathReportTimer)
        pathReportTimer = null
      }
      if (edgeHealthTimer !== null) {
        clock.clearTimeout(edgeHealthTimer)
        edgeHealthTimer = null
      }
      if (pathReportArmed.timer !== null) {
        clock.clearTimeout(pathReportArmed.timer)
        pathReportArmed.timer = null
      }
      if (incompatibleRetryTimer !== null) {
        clock.clearTimeout(incompatibleRetryTimer)
        incompatibleRetryTimer = null
      }
      for (const timer of goneGraceTimers.values()) clock.clearTimeout(timer)
      goneGraceTimers.clear()
      cancelStunProbeFlight()
      lastLossStunProbeAt = null
      try { ws?.close() } catch {}
      ws = null
      mux?.close()
      mux = null
      punch?.close()
      punch = null
      gatewayState = 'unconfigured'
    },
  }
}
