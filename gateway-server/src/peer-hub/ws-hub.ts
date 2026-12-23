// 节点信令与零明文二进制帧中转中心（PG-5）。
// 挂在宿主 http.Server 的 upgrade 事件路径 /peer/v1/ws 上（WebSocketServer
// noServer 模式），一条连接的生命周期由 ConnState.state 表达：
//   hanging    → 挑战应答通过但五态判定为 pending / mismatch：连接挂起在
//                等待池，转发全阻断；管理员 REST approve / repin 后原地升级
//                为 authorized（无需重连），拿到 peers 快照。
//   authorized → 进内存路由表；二进制帧按 28B 明文头查表原样转发
//                （srcNodeId 严格等于连接自身 nodeId，网关绝不解密载荷）。
//   paused     → PC-03：已认证成员被暂停。连接降级为受限控制通道留在
//                pausedConns 池（不路由帧、不受 path-report、STUN 准入拒绝），
//                仅承载 {type:'paused'} 通知与 resume 后的原地恢复；auth 带
//                pauseHold 能力位的新版节点才保留，旧版节点维持 deny + 关闭。
//   关闭        → authorized 广播 peer-left，路由表摘除；挂起/暂停池摘除。
// 与 PG-4 的打通全部经 GatewayHooks：approve/reject/pause/resume/repin/
// remove/deleteNetwork/disableUser/settings 变更实时反映到内存路由表与
// 在线连接。中转字节经 PeerRateLimiter 限速（超限丢弃背压）并累计
// pendingRelayBytes，由串行化 flush 取批次快照经 store.flushMemberTelemetry
// 落库、成功后才确认该批（PC-19：失败保留待写累计，不丢字节）。
// 拓扑订阅（SSE）在成员变动、path-report、3s 速率跳动时重渲染快照推送。
import { randomBytes } from 'node:crypto';
import type { Server as HttpServer, IncomingMessage } from 'node:http';
import { isIP } from 'node:net';
import type { Duplex } from 'node:stream';
import type { VerifyJoinPermit } from './owner-permits.js';

import { WebSocketServer } from 'ws';
import type { RawData, WebSocket } from 'ws';

import {
  DEFAULT_SETTINGS,
  PEER_DIRECT_MAX_RTT_MS_MAX,
  PEER_DIRECT_MAX_RTT_MS_MIN,
  currentUtcYearMonth,
} from '../store/types.js';
import {
  DEFAULT_ADVANCED_TUNING,
  DEFAULT_PEER_TUNING,
  parseStoredAdvancedTuning,
} from '../store/advanced-tuning.js';
import type { AdvancedTuningSettings, PeerTuningSettings } from '../store/advanced-tuning.js';
import type {
  GatewayStore,
  MemberRecord,
  NatType,
  NetworkRecord,
  TelemetryUpdate,
} from '../store/types.js';
import type {
  GatewayHooks,
  MemberChangedEvent,
  NetworkTopologySnapshot,
  RuntimeStatsSnapshot,
  TopologyLink,
  TopologyMemberRow,
  TopologyPwaTunnelSummary,
  ParsedCidr,
} from '../http/auth.js';
import { ipInCidr, parseTrustedProxyCidrs } from '../http/auth.js';
import { isHostedFrameBuffer } from '../pwa-tunnel/protocol.js';
import type { MemberPwaTopologyFields } from '../pwa-tunnel/routes.js';
import { decryptSecret } from '../master-key.js';
import {
  normalizeNetworkId,
  normalizeNodeId,
  normalizePublicKeyHex,
  verifyGatewayChallengeSignature,
  verifyJoinKeyProofHex,
} from './peer-crypto.js';
import {
  RELAY_FRAME_TYPE_HELLO,
  RELAY_MAX_NON_HELLO_CONTROL_FRAME_BYTES,
  readRelayHeader,
} from './relay-frame.js';
import { PeerRateLimiter } from './rate-limiter.js';
import type { RelayAdmission, RelayAuthority, RelayResidence } from './relay-authority.js';
import type { RelayUsageMeter } from './relay-usage-meter.js';
import type { NatObservation } from './udp-stun.js';
import {
  GATEWAY_WIRE_COMPAT_LEVEL,
  maxSemver,
  parseSemver,
  readPackageVersion,
  resolveAppRootPackagePath,
} from '../update/version.js';

const WS_PATH = '/peer/v1/ws';
/** auth/path-report 时间戳的新鲜度窗口（±） */
const TIMESTAMP_WINDOW_MS = 5 * 60_000;
const DEFAULT_WS_PING_INTERVAL_MS = 10_000;
const DEFAULT_WS_PONG_TIMEOUT_MS = 15_000;
const MAX_PATH_REPORTS_PER_NODE = 64;
const MAX_LAN_ENDPOINTS = 16;
/** PC-19 第二片：关停末批的收尾轮数上界（追平在途/尾轮 + 写库在途期间的少量新增） */
const MAX_CLOSE_FLUSH_ROUNDS = 8;
/** GC-3：中转数据帧类型（relay-frame.ts 的 PeerFrameType.DATA），月度配额门禁只拦这一种 */
const RELAY_FRAME_TYPE_DATA = 0x03;
/** T8：目标 WS 发送缓冲上限（默认 4 MiB），超限丢弃 DATA 帧以防慢接收端拖垮网关内存 */
const DEFAULT_MAX_TARGET_BUFFERED_BYTES = 4 * 1024 * 1024;
const DEFAULT_PRE_AUTH_TIMEOUT_MS = 15_000;
const DEFAULT_MAX_PRE_AUTH_SOCKETS = 256;
const DEFAULT_MAX_PRE_AUTH_PER_IP = 16;

/**
 * GC-3：网络属主的有效配额快照（内存缓存）。relayBinary 是同步热路径，月度
 * 门禁与按组限速都只读这里的内存值；缓存由首帧/入网注册惰性加载，UTC 月份
 * 切换、组配额到期（expiresAtMs，GC-fix-batch1 R2）、refreshQuota、
 * onSettingsChanged（默认组配额随 settings 双向同步）时失效重拉。store 才是
 * 事实来源——快照只为避免每帧三次 store 查询。
 */
interface OwnerQuotaSnapshot {
  ownerId: string;
  isAdmin: boolean;
  /** 有效组的实时中继速率（admin 同样按所在组速率） */
  relayRateKbps: number;
  /** null = 不限月度中转流量；admin 恒不受月度门禁拦截 */
  monthlyRelayQuotaBytes: number | null;
  /** 快照时刻该属主当月（UTC）已落库的中转字节 */
  dbUsedBytes: number;
  /** 快照对应的 UTC 年月（YYYY-MM），跨月即失效重拉 */
  yearMonth: string;
  /**
   * 组配额到期时刻的毫秒值（GC-fix-batch1 R2）；null = 不跟踪（未设到期，或
   * 已是到期回退态——回退后 groupExpiresAt 仍是过去时间，设 null 防止每帧
   * 都触发过期重查）。
   */
  expiresAtMs: number | null;
  /**
   * 读取 DB 使用量之前捕获的 flush 提交序号（GC-fix-batch1 R5）：快照的
   * dbUsedBytes 只包含该序号之前的落库字节；flush 推进时仅当
   * seqBeforeRead < flushSeq 才叠加本批字节，防止「flush 前查到的旧值 +
   * flush 后增量」重复叠加。
   */
  seqBeforeRead: number;
}

/**
 * path-report 行的合法路径枚举（PC-16a）：节点自报的既有 lan/p2p/relay 三值
 * 加 blocked（本机 TOFU 身份阻断——对端在网关侧在线，但本机拒绝一切握手）。
 * 枚举外的值整行拒绝，绝不默认翻译成 relay：网关存储的是节点声明的观测，
 * 不是网关的猜测。
 */
const PATH_REPORT_PATHS: readonly string[] = ['lan', 'p2p', 'relay', 'blocked'];
type PeerReportPath = (typeof PATH_REPORT_PATHS)[number];

export interface PeerWsHubOptions {
  store: GatewayStore;
  reconnectGraceMs?: number;
  verifyJoinPermit?: VerifyJoinPermit;
  relayAuthority?: RelayAuthority;
  relayMeter?: RelayUsageMeter;
  /** 秘密加密主密钥：入网时解密 joinKey 验证口令证明 */
  masterKey: Buffer;
  /** SSE 速率跳动推送间隔；缺省 3000ms，传 null 关闭 */
  rateTickMs?: number | null;
  /** 遥测刷盘（flushMemberTelemetry）间隔；缺省 5000ms，传 null 关闭 */
  flushMs?: number | null;
  /** 时间戳窗口，缺省 ±5 分钟 */
  timestampWindowMs?: number;
  /** 控制面 WS 心跳发送间隔（ms）；默认 10_000，传 0 禁用 */
  pingIntervalMs?: number;
  /** 控制面 WS 心跳 Pong 超时（ms）；默认 15_000 */
  pongTimeoutMs?: number;
  /** 目标 WS 接收缓冲上限（bytes，默认 4 MiB），超限丢弃 DATA 帧 */
  maxTargetBufferedBytes?: number;
  /** 未认证 WS 连接超时时间（ms，默认 15_000） */
  preAuthTimeoutMs?: number;
  /** 全局最大并发未认证 WS 连接数（默认 256） */
  maxPreAuthSockets?: number;
  /** 单 IP 最大并发未认证 WS 连接数（默认 16） */
  maxPreAuthPerIp?: number;
  /** 受信任反代 IP 列表（默认空 = 不采信任何代理头，直取 socket.remoteAddress） */
  trustedProxies?: readonly string[];
  now?: () => number;
  /** 生产实例的真实 UDP STUN 端口供给器：组合根在 UdpStunService.bind() 完成后才返回
   * 实际绑定值（不得用配置值或 HTTP 端口冒充）；返回 null 或缺省时 welcome 不带 stun 字段 */
  stunPorts?: () => { primaryPort: number; altPort: number | null } | null;
  /** 动态网关版本号覆写（缺省从当前运行根目录 package.json#version 读取） */
  gatewayVersion?: string | (() => string | null);
  /** 外部感知的最新主插件版本号提供器（如 UpdateManager 查到的 GitHub Releases） */
  getLatestKnownPluginVersion?: () => string | null;
  /** 协议兼容代次范围（缺省 level=1, [1, 1]；单测可覆写驱动不兼容拒绝） */
  wireCompatRange?: { level?: number; minClientLevel?: number; maxClientLevel?: number };
  hostedPwa?: {
    getWelcomeSummary: () => Promise<Record<string, unknown>> | Record<string, unknown>;
    onHostedFrame: (networkId: string, nodeId: string, buf: Buffer) => void;
    onPeerDisconnected: (networkId: string, nodeId: string) => void;
    getTopologyExtension?: (networkId: string, members: MemberRecord[]) => Promise<{
      pwaTunnel: TopologyPwaTunnelSummary;
      byNodeId: Map<string, MemberPwaTopologyFields>;
    }>;
  };
  onUnhandledUpgrade?: (req: IncomingMessage, socket: Duplex, head: Buffer) => void;
}

/**
 * 一条已通过挑战应答的连接。state = 'hanging' 时在挂起池（pending/mismatch
 * 共用，具体等哪个动作看挂起原因——approve 与 repin 都通向同一升级路径）；
 * state = 'authorized' 时在路由表；state = 'paused' 时在暂停池（PC-03 受限
 * 控制连接，等待 resume 原地恢复）；state = 'closed' 为终态（被踢/替换），
 * RFC6455 close 握手窗口内任何帧一律拒收（见 killConn）。
 */
interface ConnState {
  relayCapable: boolean;
  runtimeId?: string;
  continuityId?: string;
  relayAdmission?: RelayAdmission;
  ws: WebSocket;
  /** Opaque STUN generation; replacements with the same identity get a new token. */
  stunAdmission: symbol;
  /** 进程内单调递增的连接代次（auth 通过生成 ConnState 时分配，含 replaceExisting） */
  connSeq: number;
  lastAliveAt: number;
  pingTimer: NodeJS.Timeout | null;
  pongTimer: NodeJS.Timeout | null;
  state: 'hanging' | 'authorized' | 'paused' | 'closed';
  networkId: string;
  nodeId: string;
  ownerId: string;
  deviceRole: MemberRecord['deviceRole'];
  maxPeers: number;
  /** welcome / network-updated 下发的节点直连 RTT 上限（ms）；与 maxPeers 同一份网络行快照 */
  peerDirectMaxRttMs: number;
  /** 认证通过的 64 hex 公钥；repin 晋级时随 store 同步为新公钥 */
  publicKeyHex: string;
  name: string | null;
  lanEndpoints: string[];
  natType: NatType;
  portDelta: number | null;
  reflexive: { ip: string; port: number } | null;
  remoteIp: string | null;
  connectedAt: number;
  pluginVersion: string | null;
  recommendedGatewayVersion: string | null;
  /** 该节点上报到各 peer 的路径观测（PC-16a：路径限合法枚举，RTT 可为 null=未知） */
  pathReports: Map<string, { path: PeerReportPath; rttMs: number | null }>;
}

interface PeerView {
  nodeId: string;
  publicKeyHex: string;
  name: string | null;
  lanEndpoints: string[];
  natType: NatType;
  portDelta?: number | null;
  reflexiveEndpoint: string | null;
  connSeq: number;
  continuityId?: string;
  pluginVersion: string | null;
}

const connKey = (networkId: string, nodeId: string): string => `${networkId}|${nodeId}`;

/** A port stride is the difference between two 16-bit UDP ports, so it can
 *  never exceed ±65534. Anything else is corrupt input, not an observation. */
function isValidPortDelta(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value !== 0 && Math.abs(value) <= 65534;
}

function endpointString(reflexive: { ip: string; port: number } | null): string | null {
  if (reflexive === null) return null;
  const host = reflexive.ip.includes(':') && !(reflexive.ip.startsWith('[') && reflexive.ip.endsWith(']'))
    ? `[${reflexive.ip}]`
    : reflexive.ip;
  return `${host}:${reflexive.port}`;
}

function peerView(conn: ConnState, stripDirectEndpoints = false): PeerView {
  return {
    nodeId: conn.nodeId,
    publicKeyHex: conn.publicKeyHex,
    name: conn.name,
    lanEndpoints: stripDirectEndpoints ? [] : conn.lanEndpoints,
    natType: conn.natType,
    ...(conn.natType === 'symmetric' ? { portDelta: stripDirectEndpoints ? null : conn.portDelta } : {}),
    reflexiveEndpoint: stripDirectEndpoints ? null : endpointString(conn.reflexive),
    connSeq: conn.connSeq,
    ...(conn.continuityId !== undefined ? { continuityId: conn.continuityId } : {}),
    pluginVersion: conn.pluginVersion,
  };
}

function sendJson(ws: WebSocket, message: Record<string, unknown>): void {
  if (ws.readyState !== ws.OPEN) return;
  ws.send(JSON.stringify(message), () => {/* 写失败由 close/error 事件兜底 */});
}

/** 拒绝并关闭：先发原因再发 close 帧，同一条 TCP 流上按序到达（仅限未入网连接） */
function deny(ws: WebSocket, reason: string): void {
  sendJson(ws, { type: 'denied', reason });
  ws.close(1008, reason.slice(0, 120));
}

function denyWithVersion(ws: WebSocket, reason: string, gatewayVersion: string | null): void {
  sendJson(ws, {
    type: 'denied',
    reason,
    ...(gatewayVersion !== null ? { gatewayVersion } : {}),
  });
  ws.close(1008, reason.slice(0, 120));
}

function parseVersionField(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim().slice(0, 32);
  return parseSemver(trimmed)?.normalized ?? null;
}

/** 被踢连接的宽限毫秒数：够 denied 消息冲出内核缓冲，也封死 close 握手挂住的可能 */
const KICK_GRACE_MS = 250;

function toBuffer(data: RawData): Buffer {
  if (Array.isArray(data)) return Buffer.concat(data);
  if (data instanceof Buffer) return data;
  return Buffer.from(data as ArrayBuffer);
}

function parseJsonObject(data: RawData): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(toBuffer(data).toString('utf8'));
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return null;
    return parsed as Record<string, unknown>;
  } catch {
    return null;
  }
}

/** lanEndpoints：≤16 条、每条 1..64 字符的字符串（`ip:port` 形态由节点侧保证） */
function parseLanEndpoints(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const out: string[] = [];
  for (const item of value) {
    if (typeof item !== 'string') continue;
    const trimmed = item.trim();
    if (trimmed.length < 1 || trimmed.length > 64) continue;
    out.push(trimmed);
    if (out.length >= MAX_LAN_ENDPOINTS) break;
  }
  return out;
}

function parseName(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (trimmed.length < 1 || trimmed.length > 64) return null;
  return trimmed;
}

function normalizeIp(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (trimmed.length === 0) return null;
  if (trimmed.toLowerCase().startsWith('::ffff:')) {
    const stripped = trimmed.slice(7);
    return isIP(stripped) === 4 ? stripped : null;
  }
  return isIP(trimmed) !== 0 ? trimmed : null;
}

function resolvePreAuthClientIp(
  req: IncomingMessage,
  trustedProxies: readonly ParsedCidr[],
): string | null {
  const socketIp = normalizeIp(req.socket.remoteAddress);
  if (socketIp === null || !trustedProxies.some((cidr) => ipInCidr(socketIp, cidr))) {
    return socketIp;
  }
  const realIpRaw = req.headers['x-real-ip'];
  if (typeof realIpRaw !== 'string') return socketIp;
  const realIp = normalizeIp(realIpRaw);
  return realIp ?? socketIp;
}

export class PeerWsHub {
  readonly limiter: PeerRateLimiter;
  private readonly store: GatewayStore;
  private readonly verifyJoinPermit: VerifyJoinPermit | undefined;
  private readonly relayAuthority: RelayAuthority | undefined;
  private readonly relayMeter: RelayUsageMeter | undefined;
  private readonly masterKey: Buffer;
  private readonly timestampWindowMs: number;
  private pingIntervalMs: number;
  private pongTimeoutMs: number;
  private maxTargetBufferedBytes: number;
  private preAuthTimeoutMs: number;
  private maxPreAuthSockets: number;
  private maxPreAuthPerIp: number;
  private controlRateMaxBytesPerSec: number = DEFAULT_ADVANCED_TUNING.gateway.controlRateMaxKbps * 1024;
  private readonly hasPingIntervalOverride: boolean;
  private readonly hasPongTimeoutOverride: boolean;
  private readonly hasMaxTargetBufferedOverride: boolean;
  private readonly hasPreAuthTimeoutOverride: boolean;
  private readonly hasMaxPreAuthSocketsOverride: boolean;
  private readonly hasMaxPreAuthPerIpOverride: boolean;
  private readonly trustedProxies: readonly ParsedCidr[];
  private readonly now: () => number;
  private nextConnSeq = 0;
  /** 真实 UDP STUN 端口供给器；null 表示组合根未接入（welcome 不带 stun 字段） */
  private readonly stunPorts: (() => { primaryPort: number; altPort: number | null } | null) | null;
  private readonly gatewayVersionProvider: () => string | null;
  private readonly getLatestKnownPluginVersion: (() => string | null) | null;
  private readonly wireCompatLevel: number;
  private readonly minClientWireCompatLevel: number;
  private readonly maxClientWireCompatLevel: number;
  private readonly hostedPwa: PeerWsHubOptions['hostedPwa'];
  private readonly onUnhandledUpgrade: PeerWsHubOptions['onUnhandledUpgrade'];
  private cachedHostedPwaWelcome: Record<string, unknown> | null = null;
  private observedRecommendedGatewayVersion: string | null = null;
  private readonly wss = new WebSocketServer({ noServer: true, maxPayload: 64 * 1024 });
  /** 已授权在线路由表：networkId → nodeId → 连接 */
  private readonly conns = new Map<string, Map<string, ConnState>>();
  private readonly reconnectGraceMs: number;
  private readonly reconnecting = new Map<string, { conn: ConnState; deadline: number; timer: NodeJS.Timeout }>();
  /** 挂起池：pending / mismatch 共用，等待 approve / repin */
  private readonly hanging = new Map<string, ConnState>();
  /** 暂停池（PC-03）：已认证成员被暂停后保留的受限控制连接，等待 resume 原地恢复 */
  private readonly pausedConns = new Map<string, ConnState>();
  /** 本 hub 接纳的全部 socket（含尚未发 auth 的 preauth），close 时统一 terminate */
  private readonly acceptedSockets = new Set<WebSocket>();
  /** 尚未发 auth 的空闲连接集合与按源 IP 计数（防慢速占位耗尽） */
  readonly preAuthSockets = new Set<WebSocket>();
  readonly preAuthCountByIp = new Map<string, number>();
  /** 正在执行异步 handleAuth 验库/验签的在途槽位（超时关闭后仍占位直至 handleAuth settle） */
  private inFlightAuthGlobal = 0;
  private readonly inFlightAuthByIp = new Map<string, number>();
  private readonly preAuthTimers = new Map<WebSocket, NodeJS.Timeout>();
  /** SSE 订阅者：networkId → 回调集合 */
  private readonly subscribers = new Map<string, Set<(snapshot: NetworkTopologySnapshot) => void>>();
  /** 上一次速率跳动推走的每网总速率（恒零不推） */
  private readonly lastPublishedKbps = new Map<string, number>();
  /** 待刷盘的 natType/lastIp 变更（flush 时与限速字节合并落库） */
  private readonly pendingNat = new Map<string, { networkId: string; nodeId: string; natType?: NatType; lastIp?: string }>();
  /** 系统实时 relayRateKbps；构造时异步拉一次，onSettingsChanged 钩子热更新 */
  private rateKbps: number = DEFAULT_SETTINGS.relayRateKbps;
  /** 网关全局强制中转开关；构造时异步加载、handleAuth 惰性等待、onForceRelayChanged 热更新 */
  private forceRelay = false;
  private forceRelayLoaded = false;
  /** 高级运行参数与节点端调优参数；构造时异步加载、handleAuth 惰性等待、onAdvancedTuningChanged 热更新 */
  private peerTuning: PeerTuningSettings = { ...DEFAULT_PEER_TUNING };
  private advancedTuningLoaded = false;
  private startupSettingsLoadPromise: Promise<void> | null = null;
  private rateTimer: NodeJS.Timeout | null = null;
  private flushTimer: NodeJS.Timeout | null = null;
  // PS-5：单通道刷盘合流——同一时刻至多一个在途 flushTelemetry，重叠调用共享同一 Promise 并通过 flushQueued 续刷一轮。
  private flushInFlight: Promise<void> | null = null;
  private flushQueued = false;
  /** PC-19 第二片：close 共享同一真实结果——重复/并发调用不得提前成功 */
  private closePromise: Promise<void> | null = null;
  private closed = false;
  // In-flight reads may carry pre-disable snapshots (including PostgreSQL queries).
  private admissionEpoch = 0;
  // Retain the last disable across re-enable: only newer attempts may join again.
  private readonly ownerDisabledEpoch = new Map<string, number>();
  // PC-03 fix1/fix2：每成员授权代次（与 ownerDisabledEpoch 同一代次模式）。
  // 除 rename 外的成员动作在 onMemberChanged 入口递增；两类在途快照以捕获值
  // 做同步复核：(1) 池中连接的 resume/approve 晋升；(2) 尚未落地的在途认证
  // （handleAuth）。任何后到的状态变化都使旧快照失效。生命周期 = hub 进程
  // 生命周期：条目是每成员一个小整数，刻意不删——删除会让「已删代次」与
  // 「从未变化」（0）重新相等，放过过期快照；增长上界是本进程见过的
  // (network|node) 身份数，不落库、进程重启即清零。
  private readonly memberEpochs = new Map<string, number>();
  // PS-5：各网络已同步的 (maxPeers, peerDirectMaxRttMs) 缓存（seq 抗 A->B->A 并发 PATCH 乱序），网络删除时清理。
  private readonly networkMaxPeers = new Map<string, { maxPeers: number; peerDirectMaxRttMs: number; seq: number }>();
  // GC-3：networkId → 属主配额快照（OwnerQuotaSnapshot；惰性加载，跨月/refreshQuota/settings 变更失效）
  private readonly ownerQuotaByNetwork = new Map<string, OwnerQuotaSnapshot>();
  // GC-3：在途快照加载去重——并发帧与 refreshQuota 共享同一次 store 读，不重复查询
  private readonly ownerQuotaLoading = new Map<string, Promise<OwnerQuotaSnapshot | null>>();
  // GC-3：受月度配额约束的属主尚未刷盘的中转字节（relayBinary 放行时累计、flush 落库成功后扣减）
  private readonly pendingRelayBytesByOwner = new Map<string, number>();
  // GC-3：月度配额耗尽被静默丢弃的 DATA 帧计数（按网络；单测与排障观测量）
  private readonly monthlyQuotaDroppedByNetwork = new Map<string, number>();
  // GC-fix-batch1 R5：networkId → 属主 id 的最近观测（handleAuth/入网注册/中继/快照加载
  // 任意路径拿到 ownerId 都回写）。快照缺失（冷缓存/被停用清掉）时 flush 仍能按它找到
  // 属主扣减 pending；属主被停用后刻意保留，让在途尾批 flush 也能正确对账清零。
  private readonly networkOwnerById = new Map<string, string>();
  private readonly topologyPublish = new Map<string, { promise: Promise<void>; dirty: boolean }>();
  // GC-fix-batch1 R5：flush 提交序号（每次成功落库 +1）。快照记录读取时的序号，
  // flush 推进 dbUsedBytes 前比对，防止异步读取与 flush 交错时重复叠加/漏加。
  private committedFlushSeq = 0;

  constructor(options: PeerWsHubOptions) {
    this.store = options.store;
    this.verifyJoinPermit = options.verifyJoinPermit;
    this.relayAuthority = options.relayAuthority;
    this.relayMeter = options.relayMeter;
    this.masterKey = options.masterKey;
    this.timestampWindowMs = options.timestampWindowMs ?? TIMESTAMP_WINDOW_MS;
    const pingIntervalMs = options.pingIntervalMs ?? DEFAULT_WS_PING_INTERVAL_MS;
    if (!Number.isInteger(pingIntervalMs) || pingIntervalMs < 0 || pingIntervalMs > 2_147_483_647) {
      throw new TypeError('PeerWsHub: invalid pingIntervalMs');
    }
    const pongTimeoutMs = options.pongTimeoutMs ?? DEFAULT_WS_PONG_TIMEOUT_MS;
    if (!Number.isInteger(pongTimeoutMs) || pongTimeoutMs < 1 || pongTimeoutMs > 2_147_483_647) {
      throw new TypeError('PeerWsHub: invalid pongTimeoutMs');
    }
    this.hasPingIntervalOverride = options.pingIntervalMs !== undefined;
    this.hasPongTimeoutOverride = options.pongTimeoutMs !== undefined;
    this.pingIntervalMs = pingIntervalMs;
    this.pongTimeoutMs = pongTimeoutMs;
    this.reconnectGraceMs = options.reconnectGraceMs ?? 15_000;
    if (!Number.isInteger(this.reconnectGraceMs) || this.reconnectGraceMs < 0 || this.reconnectGraceMs > 2_147_483_647) {
      throw new TypeError('PeerWsHub: invalid reconnectGraceMs');
    }
    const maxBuf = options.maxTargetBufferedBytes ?? DEFAULT_MAX_TARGET_BUFFERED_BYTES;
    if (!Number.isInteger(maxBuf) || maxBuf < 0) {
      throw new TypeError('PeerWsHub: invalid maxTargetBufferedBytes');
    }
    this.hasMaxTargetBufferedOverride = options.maxTargetBufferedBytes !== undefined;
    this.maxTargetBufferedBytes = maxBuf;
    const preAuthTimeoutMs = options.preAuthTimeoutMs ?? DEFAULT_PRE_AUTH_TIMEOUT_MS;
    if (!Number.isInteger(preAuthTimeoutMs) || preAuthTimeoutMs < 1 || preAuthTimeoutMs > 2_147_483_647) {
      throw new TypeError('PeerWsHub: invalid preAuthTimeoutMs');
    }
    const maxPreAuthSockets = options.maxPreAuthSockets ?? DEFAULT_MAX_PRE_AUTH_SOCKETS;
    if (!Number.isInteger(maxPreAuthSockets) || maxPreAuthSockets < 1) {
      throw new TypeError('PeerWsHub: invalid maxPreAuthSockets');
    }
    const maxPreAuthPerIp = options.maxPreAuthPerIp ?? DEFAULT_MAX_PRE_AUTH_PER_IP;
    if (!Number.isInteger(maxPreAuthPerIp) || maxPreAuthPerIp < 1) {
      throw new TypeError('PeerWsHub: invalid maxPreAuthPerIp');
    }
    this.hasPreAuthTimeoutOverride = options.preAuthTimeoutMs !== undefined;
    this.hasMaxPreAuthSocketsOverride = options.maxPreAuthSockets !== undefined;
    this.hasMaxPreAuthPerIpOverride = options.maxPreAuthPerIp !== undefined;
    this.preAuthTimeoutMs = preAuthTimeoutMs;
    this.maxPreAuthSockets = maxPreAuthSockets;
    this.maxPreAuthPerIp = maxPreAuthPerIp;
    this.trustedProxies = parseTrustedProxyCidrs(options.trustedProxies);
    this.now = options.now ?? Date.now;
    this.stunPorts = options.stunPorts ?? null;
    if (typeof options.gatewayVersion === 'function') {
      this.gatewayVersionProvider = () => parseSemver(options.gatewayVersion && (options.gatewayVersion as () => string | null)())?.normalized ?? null;
    } else if (typeof options.gatewayVersion === 'string') {
      const fixed = parseSemver(options.gatewayVersion)?.normalized ?? null;
      this.gatewayVersionProvider = () => fixed;
    } else {
      const pkgPath = resolveAppRootPackagePath(import.meta.url);
      this.gatewayVersionProvider = () => readPackageVersion(pkgPath);
    }
    this.getLatestKnownPluginVersion = options.getLatestKnownPluginVersion ?? null;
    this.wireCompatLevel = options.wireCompatRange?.level ?? GATEWAY_WIRE_COMPAT_LEVEL;
    this.minClientWireCompatLevel = options.wireCompatRange?.minClientLevel ?? GATEWAY_WIRE_COMPAT_LEVEL;
    this.maxClientWireCompatLevel = options.wireCompatRange?.maxClientLevel ?? GATEWAY_WIRE_COMPAT_LEVEL;
    this.hostedPwa = options.hostedPwa;
    this.onUnhandledUpgrade = options.onUnhandledUpgrade;
    this.refreshHostedPwaWelcome();
    this.limiter = new PeerRateLimiter({ now: this.now });
    void this.store
      .getSettings()
      .then((settings) => {
        if (!this.closed) this.rateKbps = settings.relayRateKbps;
      })
      .catch(() => {/* 库暂不可用时用默认速率，settings 变更钩子会再喂 */});
    this.startupSettingsLoadPromise = this.store
      .getExtendedSettings()
      .then((ext) => {
        if (this.closed) return;
        if (!this.forceRelayLoaded) {
          this.forceRelay = ext.forceRelay;
          this.forceRelayLoaded = true;
        }
        if (!this.advancedTuningLoaded) {
          this.applyStartupAdvancedTuning(parseStoredAdvancedTuning(ext.advancedTuningJson));
          this.advancedTuningLoaded = true;
        }
      })
      .catch(() => {/* 暂不可用时维持默认，handleAuth 再惰性重试 */})
      .finally(() => {
        this.startupSettingsLoadPromise = null;
      });
    const rateTickMs = options.rateTickMs === undefined ? 3000 : options.rateTickMs;
    if (rateTickMs !== null && rateTickMs > 0) {
      this.rateTimer = setInterval(() => this.tickRates(), rateTickMs);
      this.rateTimer.unref?.();
    }
    const flushMs = options.flushMs === undefined ? 5000 : options.flushMs;
    if (flushMs !== null && flushMs > 0) {
      this.flushTimer = setInterval(() => {
        void this.flushTelemetry().catch(() => {/* 单次刷盘失败等下一轮 */});
      }, flushMs);
      this.flushTimer.unref?.();
    }
  }

  /** 挂到宿主 server 的 upgrade 事件；放行 /peer/v1/ws，其余路径转交可选回调或销毁 */
  attach(server: HttpServer, onUnhandledUpgrade?: (req: IncomingMessage, socket: Duplex, head: Buffer) => void): void {
    const unhandledHandler = onUnhandledUpgrade ?? this.onUnhandledUpgrade;
    server.on('upgrade', (req: IncomingMessage, socket: Duplex, head: Buffer) => {
      let pathname = '';
      try {
        pathname = new URL(req.url ?? '/', 'http://gateway.internal').pathname;
      } catch {
        pathname = '';
      }
      if (pathname !== WS_PATH) {
        if (unhandledHandler !== undefined) {
          unhandledHandler(req, socket, head);
          return;
        }
        socket.destroy();
        return;
      }
      (socket as { setKeepAlive?: (enable: boolean, initialDelay?: number) => unknown }).setKeepAlive?.(true, 10_000);
      const remoteIp = resolvePreAuthClientIp(req, this.trustedProxies);
      this.wss.handleUpgrade(req, socket, head, (ws) => this.setupConnection(ws, remoteIp));
    });
  }

  /**
   * 关停（PC-19 第二片）：先停止接收与周期写入（closed 闸 + 定时器 + 摘除全部
   * 连接），再经 flushTelemetry **同一串行入口**补末批——追平在途轮与已合并
   * 尾轮，并有界收尾写库在途期间到达的少量新增；末批确认后才 resolve（组合根
   * 据此保证关 store 前无待确认批次）。末批自身的墙钟预算由调用方施加（见
   * StartGatewayOptions.closeBudgetMs）；重复/并发 close 共享同一真实结果。
   */
  close(telemetryBudgetMs = 3_000): Promise<void> {
    if (this.closePromise !== null) return this.closePromise;
    this.closePromise = this.doClose(telemetryBudgetMs);
    return this.closePromise;
  }

  private async doClose(telemetryBudgetMs: number): Promise<void> {
    this.closed = true;
    for (const { timer } of this.reconnecting.values()) clearTimeout(timer);
    this.reconnecting.clear();
    if (this.rateTimer !== null) clearInterval(this.rateTimer);
    if (this.flushTimer !== null) clearInterval(this.flushTimer);
    this.rateTimer = null;
    this.flushTimer = null;
    // preauth socket 不在路由表/挂起池里，必须单独 terminate，
    // 否则 wss.close 会等它永远不触发回调
    for (const timer of this.preAuthTimers.values()) clearTimeout(timer);
    this.preAuthTimers.clear();
    this.preAuthSockets.clear();
    this.preAuthCountByIp.clear();
    for (const ws of this.acceptedSockets) ws.terminate();
    this.acceptedSockets.clear();
    for (const client of this.wss.clients) client.terminate();
    for (const net of this.conns.values()) {
      for (const conn of net.values()) {
        this.clearConnHeartbeat(conn);
        if (conn.relayAdmission !== undefined) this.relayAuthority?.remove(conn.relayAdmission);
        conn.ws.terminate();
      }
    }
    for (const conn of this.hanging.values()) {
      this.clearConnHeartbeat(conn);
      conn.ws.terminate();
    }
    for (const conn of this.pausedConns.values()) {
      this.clearConnHeartbeat(conn);
      conn.ws.terminate();
    }
    this.conns.clear();
    this.hanging.clear();
    this.pausedConns.clear();
    this.subscribers.clear();
    this.lastPublishedKbps.clear();
    await new Promise<void>((resolve) => this.wss.close(() => resolve()));
    await this.finalFlushOnClose(telemetryBudgetMs);
  }

  private warnIncompleteFinalFlush(reason: string): void {
    const summary = this.pendingTelemetrySummary();
    console.warn(
      `[gateway] final telemetry flush incomplete: ${reason}; unconfirmed: ${summary.bytes} bytes across ${summary.members} members, ${summary.natObservations} NAT observations`,
    );
  }

  /**
   * 关停末批（PS-5）：在有界时间预算内尽力完成遥测刷盘。遇到存储错误、超时
   * 或轮数耗尽时不再拒绝关停流程，改为记录 warning 告警并正常收尾放行。
   */
  private async finalFlushOnClose(telemetryBudgetMs: number): Promise<void> {
    const budgetMs = Math.max(1, telemetryBudgetMs);
    let timer: NodeJS.Timeout | undefined;
    let finished = false;
    const timeoutSentinel = Symbol('telemetry-timeout');
    const flushLoop = (async (): Promise<symbol | null> => {
      for (let round = 1; ; round++) {
        if (finished) return null;
        try {
          await this.flushTelemetry();
        } catch (error) {
          if (!finished) {
            const msg = error instanceof Error ? error.message : String(error);
            this.warnIncompleteFinalFlush(`flush failed (${msg})`);
          }
          return null;
        }
        if (finished) return null;
        const pending = this.limiter.snapshotAllPending();
        if (pending.length === 0 && this.pendingNat.size === 0) return null;
        if (round >= MAX_CLOSE_FLUSH_ROUNDS) {
          if (!finished) {
            this.warnIncompleteFinalFlush(`did not settle after ${MAX_CLOSE_FLUSH_ROUNDS} rounds`);
          }
          return null;
        }
      }
    })();
    try {
      const outcome = await Promise.race([
        flushLoop,
        new Promise<symbol>((resolve) => {
          timer = setTimeout(() => resolve(timeoutSentinel), budgetMs);
          timer.unref?.();
        }),
      ]);
      if (outcome === timeoutSentinel) {
        finished = true;
        this.warnIncompleteFinalFlush(`exceeded ${budgetMs}ms shutdown telemetry budget`);
      }
    } finally {
      finished = true;
      if (timer !== undefined) clearTimeout(timer);
    }
  }

  /** 待确认遥测摘要（关停失败报告与诊断用）：字节累计、涉及成员数、NAT 观测条数 */
  pendingTelemetrySummary(): { bytes: number; members: number; natObservations: number } {
    const pending = this.limiter.snapshotAllPending();
    return {
      bytes: pending.reduce((sum, p) => sum + p.bytes, 0),
      members: pending.length,
      natObservations: this.pendingNat.size,
    };
  }

  private setupConnection(ws: WebSocket, remoteIp: string | null): void {
    if (this.closed) {
      ws.close(1013, 'gateway shutting down');
      return;
    }
    const ipKey = remoteIp ?? 'unknown';
    const idleIpCount = this.preAuthCountByIp.get(ipKey) ?? 0;
    const inFlightIpCount = this.inFlightAuthByIp.get(ipKey) ?? 0;
    if (
      this.preAuthSockets.size + this.inFlightAuthGlobal >= this.maxPreAuthSockets ||
      idleIpCount + inFlightIpCount >= this.maxPreAuthPerIp
    ) {
      ws.close(1013, 'too many pending connections');
      return;
    }
    this.acceptedSockets.add(ws);
    this.preAuthSockets.add(ws);
    this.preAuthCountByIp.set(ipKey, idleIpCount + 1);
    const challengeHex = randomBytes(32).toString('hex');
    /** auth 通过后的连接状态；断开清理据此分流 */
    let conn: ConnState | null = null;
    let phase: 'preauth' | 'authenticating' | 'authed' | 'closed' = 'preauth';
    const clearPreAuthTimer = (): void => {
      const timer = this.preAuthTimers.get(ws);
      if (timer !== undefined) {
        clearTimeout(timer);
        this.preAuthTimers.delete(ws);
      }
    };
    let releasedIdle = false;
    const releaseIdlePreAuth = (): void => {
      if (releasedIdle) return;
      releasedIdle = true;
      this.preAuthSockets.delete(ws);
      const count = this.preAuthCountByIp.get(ipKey) ?? 0;
      if (count <= 1) this.preAuthCountByIp.delete(ipKey);
      else this.preAuthCountByIp.set(ipKey, count - 1);
    };
    let acquiredInFlight = false;
    let releasedInFlight = false;
    const acquireInFlightAuth = (): void => {
      if (acquiredInFlight) return;
      acquiredInFlight = true;
      this.inFlightAuthGlobal += 1;
      this.inFlightAuthByIp.set(ipKey, (this.inFlightAuthByIp.get(ipKey) ?? 0) + 1);
    };
    const releaseInFlightAuth = (): void => {
      if (!acquiredInFlight || releasedInFlight) return;
      releasedInFlight = true;
      if (this.inFlightAuthGlobal > 0) this.inFlightAuthGlobal -= 1;
      const count = this.inFlightAuthByIp.get(ipKey) ?? 0;
      if (count <= 1) this.inFlightAuthByIp.delete(ipKey);
      else this.inFlightAuthByIp.set(ipKey, count - 1);
    };
    const preAuthTimer = setTimeout(() => {
      this.preAuthTimers.delete(ws);
      if (phase !== 'preauth' && phase !== 'authenticating') return;
      phase = 'closed';
      releaseIdlePreAuth();
      ws.close(1008, 'auth timeout');
    }, this.preAuthTimeoutMs);
    preAuthTimer.unref?.();
    this.preAuthTimers.set(ws, preAuthTimer);
    sendJson(ws, { type: 'challenge', challengeHex, ...(this.reconnectGraceMs > 0 ? { peerReconnectVersion: 1 } : {}) });

    ws.on('message', (data: RawData, isBinary: boolean) => {
      if (phase === 'closed') return;
      if (conn !== null && conn.state === 'closed') return; // 终态连接（close 握手窗口内）一律拒收
      if (conn !== null) this.touchConnAlive(conn);
      if (isBinary) {
        if (phase !== 'authed') return;
        const buf = toBuffer(data);
        if (isHostedFrameBuffer(buf)) {
          if (conn !== null && conn.state === 'authorized' && this.hostedPwa !== undefined) {
            this.hostedPwa.onHostedFrame(conn.networkId, conn.nodeId, buf);
          }
          return;
        }
        this.relayBinary(conn, buf);
        return;
      }
      const message = parseJsonObject(data);
      if (message === null) return;
      if (phase === 'preauth') {
        if (message['type'] !== 'auth') return;
        phase = 'authenticating'; // 一条连接只受理一次 auth；异步认证期间仍受 preAuthTimer 与在途槽位约束
        acquireInFlightAuth();
        releaseIdlePreAuth();
        const isAborted = (): boolean => phase === 'closed' || this.closed || ws.readyState !== ws.OPEN;
        void this.handleAuth(ws, message, challengeHex, remoteIp, isAborted)
          .then((state) => {
            if (state !== null && !isAborted()) {
              phase = 'authed';
              conn = state;
            } else if (phase === 'authenticating') {
              phase = 'closed';
            }
          })
          .finally(() => {
            clearPreAuthTimer();
            releaseInFlightAuth();
          });
        return;
      }
      if (phase !== 'authed') return;
      if (conn !== null && conn.state === 'authorized' && conn.relayAdmission !== undefined &&
          (message['type'] === 'relay-catalog' || message['type'] === 'relay-ticket')) {
        this.handleRelayControl(conn, conn.relayAdmission, message);
        return;
      }
      if (conn !== null && conn.state === 'authorized' && message['type'] === 'path-report') {
        this.handlePathReport(conn, message);
        return;
      }
      if (conn !== null && conn.state === 'authorized' && message['type'] === 'rename') {
        void this.handleRename(conn, message);
      }
      // 其余类型（含已认证后再发 auth）一律忽略
    });

    ws.on('pong', () => {
      if (conn !== null && conn.state !== 'closed') this.touchConnAlive(conn);
    });

    ws.on('error', () => {
      ws.terminate();
    });

    ws.on('close', (code) => {
      phase = 'closed';
      this.acceptedSockets.delete(ws);
      clearPreAuthTimer();
      releaseIdlePreAuth();
      if (conn !== null) this.clearConnHeartbeat(conn);
      this.teardown(conn, code);
    });
  }

  private clearConnHeartbeat(conn: ConnState): void {
    if (conn.pingTimer !== null) {
      clearInterval(conn.pingTimer);
      conn.pingTimer = null;
    }
    if (conn.pongTimer !== null) {
      clearTimeout(conn.pongTimer);
      conn.pongTimer = null;
    }
  }

  private touchConnAlive(conn: ConnState): void {
    conn.lastAliveAt = this.now();
    if (conn.pongTimer !== null) {
      clearTimeout(conn.pongTimer);
      conn.pongTimer = null;
    }
  }

  private startConnHeartbeat(conn: ConnState): void {
    if (this.pingIntervalMs === 0 || this.closed || conn.state === 'closed' || conn.ws.readyState !== conn.ws.OPEN) return;
    conn.lastAliveAt = this.now();
    const checkTimeout = (): void => {
      if (this.closed || conn.state === 'closed' || conn.ws.readyState !== conn.ws.OPEN) return;
      if (this.now() - conn.lastAliveAt > this.pingIntervalMs + this.pongTimeoutMs) {
        console.warn(`[gateway] ws keepalive timeout; terminating peer=${conn.nodeId} net=${conn.networkId}`);
        this.clearConnHeartbeat(conn);
        conn.ws.terminate();
      }
    };
    conn.pingTimer = setInterval(() => {
      if (this.closed || conn.state === 'closed' || conn.ws.readyState !== conn.ws.OPEN) return;
      const elapsed = this.now() - conn.lastAliveAt;
      const deadlineMs = this.pingIntervalMs + this.pongTimeoutMs;
      if (elapsed > deadlineMs) {
        checkTimeout();
        return;
      }
      try {
        conn.ws.ping();
      } catch {
        /* close/error handler will clean up */
      }
      if (conn.pongTimer === null) {
        const waitMs = Math.max(1, deadlineMs - elapsed + 5);
        conn.pongTimer = setTimeout(() => {
          conn.pongTimer = null;
          checkTimeout();
        }, waitMs);
        conn.pongTimer.unref?.();
      }
    }, this.pingIntervalMs);
    conn.pingTimer.unref?.();
  }

  /** 连接断开：路由表/挂起池/暂停池摘除、离线广播、对方拓扑里的过期路径清掉 */
  private teardown(conn: ConnState | null, code: number): void {
    if (conn === null) return; // preauth 就断开，无状态可清
    this.clearConnHeartbeat(conn);
    if (conn.state === 'authorized') {
      const net = this.conns.get(conn.networkId);
      if (net !== undefined && net.get(conn.nodeId) === conn) {
        this.removeFromRouting(conn);
        this.limiter.removeNode(conn.networkId, conn.nodeId);
        // 该节点下线后，其他成员上报的指向它的路径不再是可观测事实
        for (const other of this.conns.get(conn.networkId)?.values() ?? []) {
          other.pathReports.delete(conn.nodeId);
        }
        const left = { type: 'peer-left', nodeId: conn.nodeId };
        if (!this.closed && (code === 1006 || code === 1012) && conn.continuityId !== undefined) {
          const key = connKey(conn.networkId, conn.nodeId);
          const timer = setTimeout(() => this.finishReconnectGrace(key, true), this.reconnectGraceMs);
          timer.unref();
          this.reconnecting.set(key, { conn, timer, deadline: this.now() + this.reconnectGraceMs });
          this.broadcast(conn.networkId, left, conn.nodeId, 'legacy');
        } else {
          this.broadcast(conn.networkId, left, conn.nodeId);
        }
        void this.publishTopology(conn.networkId);
      }
      return;
    }
    if (conn.state === 'paused') {
      // 暂停连接断开：对端早已被撤下业务（收过 peer-paused），拓扑无可见变化，
      // 摘出暂停池即可；重连由节点自己的退避驱动（auth 后重新挂回本池）
      const key = connKey(conn.networkId, conn.nodeId);
      if (this.pausedConns.get(key) === conn) this.pausedConns.delete(key);
      return;
    }
    const key = connKey(conn.networkId, conn.nodeId);
    if (this.hanging.get(key) === conn) {
      this.hanging.delete(key);
      void this.publishTopology(conn.networkId);
    }
  }

  private finishReconnectGrace(key: string, notify: boolean, type: 'peer-left' | 'peer-paused' = 'peer-left'): void {
    const entry = this.reconnecting.get(key);
    if (entry === undefined) return;
    clearTimeout(entry.timer);
    this.reconnecting.delete(key);
    if (notify) this.broadcast(entry.conn.networkId, { type, nodeId: entry.conn.nodeId }, entry.conn.nodeId, 'continuity');
  }

  private assignContinuity(conn: ConnState): void {
    const key = connKey(conn.networkId, conn.nodeId);
    const live = this.conns.get(conn.networkId)?.get(conn.nodeId);
    const grace = this.reconnecting.get(key);
    const previous = live ?? (grace !== undefined && this.now() < grace.deadline ? grace.conn : undefined);
    if (conn.runtimeId !== undefined) {
      const same = previous?.runtimeId === conn.runtimeId && previous.publicKeyHex === conn.publicKeyHex;
      conn.continuityId = (same ? previous.continuityId : undefined) ?? randomBytes(16).toString('hex');
    }
    const resumed = conn.continuityId !== undefined && previous?.continuityId === conn.continuityId;
    this.finishReconnectGrace(key, !resumed);
  }

  /** 登记进内存路由表并通知全网（welcome 已由调用方先行下发） */
  private registerAndAnnounce(conn: ConnState): void {
    try { this.relayMeter?.prepareNetwork(conn.networkId, !this.relayAuthority?.metersNetwork(conn.networkId)); }
    catch { /* The data path fails closed. */ }
    conn.state = 'authorized';
    // GC-fix-batch1 R5：属主表随入网注册回写（对账兜底）
    this.networkOwnerById.set(conn.networkId, conn.ownerId);
    let net = this.conns.get(conn.networkId);
    if (net === undefined) {
      net = new Map();
      this.conns.set(conn.networkId, net);
    }
    net.set(conn.nodeId, conn);
    if (conn.relayCapable && this.relayAuthority !== undefined) {
      const admission = this.relayAuthority.register({
        networkId: conn.networkId, nodeId: conn.nodeId, publicKeyHex: conn.publicKeyHex,
      });
      if (admission !== null) {
        conn.relayAdmission = admission;
        this.handleRelayControl(conn, admission, { type: 'relay-catalog' });
      }
    }
    const others = [...net.values()].filter((c) => c !== conn);
    this.broadcast(conn.networkId, {
      type: 'peer-joined',
      nodeId: conn.nodeId,
      publicKeyHex: conn.publicKeyHex,
      name: conn.name,
      lanEndpoints: this.forceRelay ? [] : conn.lanEndpoints,
      natType: conn.natType,
      ...(conn.natType === 'symmetric' ? { portDelta: this.forceRelay ? null : conn.portDelta } : {}),
      reflexiveEndpoint: this.forceRelay ? null : endpointString(conn.reflexive),
      connSeq: conn.connSeq,
      ...(conn.continuityId !== undefined ? { continuityId: conn.continuityId } : {}),
      pluginVersion: conn.pluginVersion,
    }, conn.nodeId);
    // 打洞协调：向配对节点对（新节点 ↔ 每个在线成员）同时下发；
    // 强制中转模式跳过打洞坐标下发；publicKeyHex 供对端做 TOFU 锚定与 E2EE 握手
    if (!this.forceRelay) {
      for (const other of others) {
        sendJson(conn.ws, {
          type: 'punch-coordinate',
          peerNodeId: other.nodeId,
          publicKeyHex: other.publicKeyHex,
          lanEndpoints: other.lanEndpoints,
          reflexiveEndpoint: endpointString(other.reflexive),
          natType: other.natType,
          ...(other.natType === 'symmetric' ? { portDelta: other.portDelta } : {}),
          connSeq: other.connSeq,
          startAfterMs: 20,
        });
        sendJson(other.ws, {
          type: 'punch-coordinate',
          peerNodeId: conn.nodeId,
          publicKeyHex: conn.publicKeyHex,
          lanEndpoints: conn.lanEndpoints,
          reflexiveEndpoint: endpointString(conn.reflexive),
          natType: conn.natType,
          ...(conn.natType === 'symmetric' ? { portDelta: conn.portDelta } : {}),
          connSeq: conn.connSeq,
          startAfterMs: 20,
        });
      }
    }
    // GC-3：入网注册即预热属主配额快照——首条业务帧大概率已可按组速率/月度门禁判定
    void this.loadOwnerQuota(conn.networkId).then((snapshot) => this.storeOwnerQuota(conn.networkId, snapshot));
    void this.publishTopology(conn.networkId);
  }

  getGatewayVersion(): string | null {
    return this.gatewayVersionProvider();
  }

  getObservedRecommendedGatewayVersion(): string | null {
    return this.observedRecommendedGatewayVersion;
  }

  getRecommendedPluginVersion(networkId?: string, extraPluginVersion?: string | null): string | null {
    const candidates: Array<string | null> = [
      this.getLatestKnownPluginVersion?.() ?? null,
      extraPluginVersion ?? null,
    ];
    if (networkId !== undefined) {
      for (const peer of this.conns.get(networkId)?.values() ?? []) {
        candidates.push(peer.pluginVersion);
      }
    } else {
      for (const net of this.conns.values()) {
        for (const peer of net.values()) {
          candidates.push(peer.pluginVersion);
        }
      }
    }
    return maxSemver(...candidates);
  }

  private welcomeVersionFields(networkId: string, selfPluginVersion?: string | null): Record<string, unknown> {
    const gatewayVersion = this.getGatewayVersion();
    const recommendedPluginVersion = this.getRecommendedPluginVersion(networkId, selfPluginVersion);
    return {
      ...(gatewayVersion !== null ? { gatewayVersion } : {}),
      recommendedPluginVersion,
      wireCompatLevel: this.wireCompatLevel,
    };
  }

  private welcomeAuthorized(conn: ConnState): void {
    const peers = [...(this.conns.get(conn.networkId)?.values() ?? [])]
      .filter((c) => c !== conn)
      .map((c) => peerView(c, this.forceRelay));
    if (conn.continuityId !== undefined) {
      for (const { conn: peer, deadline } of this.reconnecting.values()) {
        if (peer.networkId === conn.networkId && peer !== conn && this.now() < deadline) {
          peers.push(peerView(peer, true));
        }
      }
    }
    // stun 为增量字段：真实 UDP 端口供节点打洞，旧节点忽略；端口未就绪或强制中转时整字段缺席
    const stunPorts = this.forceRelay ? null : (this.stunPorts?.() ?? null);
    sendJson(conn.ws, {
      type: 'welcome',
      status: 'authorized',
      connSeq: conn.connSeq,
      ...(conn.continuityId !== undefined ? { continuityId: conn.continuityId } : {}),
      maxPeers: conn.maxPeers,
      peerDirectMaxRttMs: conn.peerDirectMaxRttMs,
      forceRelay: this.forceRelay,
      peerTuning: this.peerTuning,
      peers,
      ...this.welcomeVersionFields(conn.networkId, conn.pluginVersion),
      ...(stunPorts !== null ? { stun: stunPorts } : {}),
      ...(this.cachedHostedPwaWelcome !== null ? { hostedPwa: this.cachedHostedPwaWelcome } : {}),
    });
  }

  private applyStartupAdvancedTuning(tuning: AdvancedTuningSettings): void {
    const gw = tuning.gateway;
    if (!this.hasMaxTargetBufferedOverride) {
      this.maxTargetBufferedBytes = gw.wsMaxTargetBufferedKib * 1024;
    }
    if (!this.hasPingIntervalOverride) {
      this.pingIntervalMs = gw.wsPingIntervalMs;
    }
    if (!this.hasPongTimeoutOverride) {
      this.pongTimeoutMs = gw.wsPongTimeoutMs;
    }
    if (!this.hasPreAuthTimeoutOverride) {
      this.preAuthTimeoutMs = gw.preAuthTimeoutMs;
    }
    if (!this.hasMaxPreAuthSocketsOverride) {
      this.maxPreAuthSockets = gw.maxPreAuthSockets;
    }
    if (!this.hasMaxPreAuthPerIpOverride) {
      this.maxPreAuthPerIp = gw.maxPreAuthPerIp;
    }
    this.controlRateMaxBytesPerSec = gw.controlRateMaxKbps * 1024;
    this.peerTuning = { ...tuning.peer };
  }

  private async ensureStartupSettingsLoaded(): Promise<void> {
    if (this.forceRelayLoaded && this.advancedTuningLoaded) return;
    if (this.startupSettingsLoadPromise !== null) {
      await this.startupSettingsLoadPromise;
      return;
    }
    this.startupSettingsLoadPromise = this.store
      .getExtendedSettings()
      .then((ext) => {
        if (this.closed) return;
        if (!this.forceRelayLoaded) {
          this.forceRelay = ext.forceRelay;
          this.forceRelayLoaded = true;
        }
        if (!this.advancedTuningLoaded) {
          this.applyStartupAdvancedTuning(parseStoredAdvancedTuning(ext.advancedTuningJson));
          this.advancedTuningLoaded = true;
        }
      })
      .catch(() => {/* 暂不可用维持当前状态 */})
      .finally(() => {
        this.startupSettingsLoadPromise = null;
      });
    await this.startupSettingsLoadPromise;
  }

  /** 挑战应答判定。拒绝路径发 denied 并关闭（返回 null）；通过则登记并返回连接 */
  private async handleAuth(
    ws: WebSocket,
    message: Record<string, unknown>,
    challengeHex: string,
    remoteIp: string | null,
    isAborted: () => boolean,
  ): Promise<ConnState | null> {
    const epoch = this.admissionEpoch;
    const networkId = normalizeNetworkId(message['networkId']);
    const nodeId = normalizeNodeId(message['nodeId']);
    const publicKeyHex = normalizePublicKeyHex(message['publicKeyHex']);
    const timestamp = message['timestamp'];
    const signatureHex = message['signatureHex'];
    const runtimeId = message['runtimeId'];
    if (
      networkId === null || nodeId === null || publicKeyHex === null ||
      typeof timestamp !== 'number' || !Number.isInteger(timestamp) ||
      typeof signatureHex !== 'string' ||
      (runtimeId !== undefined && (this.reconnectGraceMs === 0 || typeof runtimeId !== 'string' || !/^[0-9a-f]{32}$/.test(runtimeId)))
    ) {
      deny(ws, 'malformed auth message');
      return null;
    }
    if (Math.abs(this.now() - timestamp) > this.timestampWindowMs) {
      deny(ws, 'timestamp out of range');
      return null;
    }
    if (!verifyGatewayChallengeSignature({
      networkId, nodeId, publicKeyHex, challengeHex, timestamp, signatureHex, ...(runtimeId !== undefined ? { runtimeId } : {}),
    })) {
      deny(ws, 'challenge signature verification failed');
      return null;
    }
    const clientWireCompat =
      typeof message['wireCompatLevel'] === 'number' && Number.isInteger(message['wireCompatLevel'])
        ? (message['wireCompatLevel'] as number)
        : null;
    const clientMinReq =
      typeof message['minRequiredWireCompatLevel'] === 'number' && Number.isInteger(message['minRequiredWireCompatLevel'])
        ? (message['minRequiredWireCompatLevel'] as number)
        : null;
    if (clientMinReq !== null && this.wireCompatLevel < clientMinReq) {
      denyWithVersion(ws, 'version-incompatible:gateway-too-old', this.getGatewayVersion());
      return null;
    }
    if (clientWireCompat !== null) {
      if (clientWireCompat < this.minClientWireCompatLevel) {
        denyWithVersion(ws, 'version-incompatible:plugin-too-old', this.getGatewayVersion());
        return null;
      }
      if (clientWireCompat > this.maxClientWireCompatLevel) {
        denyWithVersion(ws, 'version-incompatible:gateway-too-old', this.getGatewayVersion());
        return null;
      }
    }
    const pluginVersion = parseVersionField(message['pluginVersion']);
    const recommendedGatewayVersion = parseVersionField(message['recommendedGatewayVersion']);
    // PS-5：读库前记录缓存容量代次，用于末尾同步判别并发 PATCH 是否已推送新上限。
    const preReadSeq = this.networkMaxPeers.get(networkId)?.seq ?? 0;
    let network: NetworkRecord | null;
    try {
      network = await this.store.getNetwork(networkId);
    } catch {
      if (!isAborted()) deny(ws, 'gateway storage unavailable');
      return null;
    }
    if (isAborted()) return null;
    if (network === null) {
      deny(ws, 'network not found');
      return null;
    }
    // GC-fix-batch1 R5：拿到属主即登记（flush 对账与冷缓存扣减依赖这张表）
    this.networkOwnerById.set(networkId, network.ownerId);
    // GC-fix-batch1 R1：非管理员属主的用户组每网设备上限原子压进入网事务——
    // 网络 maxPeers 高于组上限时，超出组额的新席位在这里（同一事务内）被拒。
    // 管理员属主不传 cap（豁免组上限）。
    let maxPeersCap: number | undefined;
    try {
      const owner = await this.store.findUserById(network.ownerId);
      if (isAborted()) return null;
      if (owner !== null && owner.role !== 'admin') {
        const quota = await this.store.resolveEffectiveUserQuota(network.ownerId, this.now());
        if (isAborted()) return null;
        maxPeersCap = quota.group.maxPeersPerNetwork;
      }
    } catch {
      if (!isAborted()) deny(ws, 'gateway storage unavailable');
      return null;
    }
    if (isAborted() || !await this.checkOwnerAdmission(ws, network.ownerId, epoch) || isAborted() || !this.admissionCurrent(ws, network.ownerId, epoch)) return null;
    const proof = message['joinKeyProofHex'];
    // PC-03 能力位：节点声明「被暂停时可保留受限控制连接」。旧版节点不带此
    // 字段，维持既有 deny + 关闭语义；多余字段对旧网关无影响（additive）。
    const pauseHold = message['pauseHold'] === true;
    let joinKeyMatched = false;
    if (typeof proof === 'string' && network.joinKeyEnc !== '') {
      try {
        const joinKey = decryptSecret(network.joinKeyEnc, this.masterKey);
        joinKeyMatched = verifyJoinKeyProofHex({ joinKey, networkId, nodeId, challengeHex, proofHex: proof });
      } catch {
        joinKeyMatched = false; // 密文损坏视同口令不匹配
      }
    }

    const name = parseName(message['name']);
    const isReconnect = message['reconnect'] === true;
    // PC-03 fix2：关键成员读写（upsertMemberJoinAttempt）之前捕获成员代次——
    // 此后到注册之间的所有 await 窗口内，管理员的 pause/remove 等正常操作
    // 都会递增它（见 onMemberChanged），末尾同步复核使过期快照失效。
    const memberEpoch = this.memberEpochs.get(connKey(networkId, nodeId)) ?? 0;
    let member: MemberRecord | null;
    try {
      let pairingOwnerId: string | undefined;
      if (message['joinPermit'] !== undefined) {
        if (typeof message['joinPermit'] !== 'string' || proof !== undefined || isReconnect || this.verifyJoinPermit === undefined) {
          deny(ws, 'pairing permit rejected');
          return null;
        }
        const ownerId = await this.verifyJoinPermit(message['joinPermit'], { networkId, publicKeyHex });
        if (isAborted()) return null;
        if (ownerId !== network.ownerId || !this.admissionCurrent(ws, network.ownerId, epoch) ||
            (this.memberEpochs.get(connKey(networkId, nodeId)) ?? 0) !== memberEpoch) {
          deny(ws, 'pairing permit rejected');
          return null;
        }
        pairingOwnerId = ownerId;
      }
      member = await this.store.upsertMemberJoinAttempt({
        networkId,
        nodeId,
        name,
        publicKeyHex,
        joinKeyMatched,
        verifiedJoinKeyEnc: joinKeyMatched ? network.joinKeyEnc : undefined,
        pairingOwnerId,
        isReconnect,
        maxPeersCap,
      });
    } catch (error) {
      if (isAborted()) return null;
      const code = (error as { code?: string }).code;
      if (code === 'invite-expired') {
        deny(ws, 'invite link expired or exhausted');
        return null;
      }
      if (code === 'member-removed') {
        deny(ws, 'removed from network');
        return null;
      }
      deny(ws, code === 'limit-reached' ? 'network is full' : 'join attempt rejected by gateway');
      return null;
    }
    if (isAborted()) return null;
    if (member === null) {
      deny(ws, message['joinPermit'] === undefined ? 'join key rejected' : 'pairing permit rejected');
      return null;
    }

    await this.ensureStartupSettingsLoaded();
    if (isAborted()) return null;
    // Revalidate after the async join write, before any routing/hanging registration.
    if (!await this.checkOwnerAdmission(ws, network.ownerId, epoch) || isAborted() || !this.admissionCurrent(ws, network.ownerId, epoch)) return null;
    if ((this.memberEpochs.get(connKey(networkId, nodeId)) ?? 0) !== memberEpoch) {
      ws.close(1013, 'membership changed during authentication');
      return null;
    }
    if (isAborted()) return null;
    const limits = this.resolveNetworkLimits(networkId, preReadSeq, network, {
      maxPeers: network.maxPeers,
      peerDirectMaxRttMs: network.peerDirectMaxRttMs,
    });
    const conn: ConnState = {
      relayCapable: message['relayEdgeVersion'] === 1,
      ...(runtimeId !== undefined ? { runtimeId } : {}),
      ws,
      stunAdmission: Symbol(),
      connSeq: ++this.nextConnSeq,
      lastAliveAt: this.now(),
      pingTimer: null,
      pongTimer: null,
      state: 'hanging',
      networkId,
      nodeId,
      ownerId: network.ownerId,
      deviceRole: member.deviceRole,
      maxPeers: limits.maxPeers,
      peerDirectMaxRttMs: limits.peerDirectMaxRttMs,
      publicKeyHex,
      name: member.name ?? name,
      lanEndpoints: parseLanEndpoints(message['lanEndpoints']),
      natType: member.natType,
      portDelta: null,
      reflexive: null,
      remoteIp,
      connectedAt: this.now(),
      pluginVersion,
      recommendedGatewayVersion,
      pathReports: new Map(),
    };

    if ((member.status === 'authorized' || member.status === 'paused') && recommendedGatewayVersion !== null) {
      this.observedRecommendedGatewayVersion = maxSemver(
        this.observedRecommendedGatewayVersion,
        recommendedGatewayVersion,
      );
    }

    if (this.hostedPwa !== undefined && this.cachedHostedPwaWelcome === null) {
      try {
        this.cachedHostedPwaWelcome = await this.hostedPwa.getWelcomeSummary();
      } catch (err) {
        console.warn('[gateway] hosted pwa welcome summary load failed:', err instanceof Error ? err.message : String(err));
      }
    }

    switch (member.status) {
      case 'authorized': {
        this.assignContinuity(conn);
        this.replaceExisting(networkId, nodeId);
        this.welcomeAuthorized(conn);
        this.registerAndAnnounce(conn);
        this.startConnHeartbeat(conn);
        return conn;
      }
      case 'pending': {
        this.finishReconnectGrace(connKey(networkId, nodeId), true);
        const hangKey = connKey(networkId, nodeId);
        const oldHang = this.hanging.get(hangKey);
        if (oldHang !== undefined) this.killConn(oldHang, 'replaced by a new connection');
        sendJson(ws, {
          type: 'welcome',
          status: 'pending',
          maxPeers: conn.maxPeers,
          peerDirectMaxRttMs: conn.peerDirectMaxRttMs,
          ...this.welcomeVersionFields(networkId, conn.pluginVersion),
        });
        this.hanging.set(hangKey, conn);
        this.startConnHeartbeat(conn);
        void this.publishTopology(networkId);
        return conn;
      }
      case 'mismatch': {
        this.finishReconnectGrace(connKey(networkId, nodeId), true);
        const hangKey = connKey(networkId, nodeId);
        const oldHang = this.hanging.get(hangKey);
        if (oldHang !== undefined) this.killConn(oldHang, 'replaced by a new connection');
        sendJson(ws, {
          type: 'welcome',
          status: 'mismatch',
          peerDirectMaxRttMs: conn.peerDirectMaxRttMs,
          ...this.welcomeVersionFields(networkId, conn.pluginVersion),
        });
        this.hanging.set(hangKey, conn);
        this.startConnHeartbeat(conn);
        void this.publishTopology(networkId);
        return conn;
      }
      case 'paused': {
        this.finishReconnectGrace(connKey(networkId, nodeId), true);
        // PC-03：新版节点（pauseHold 能力位）保留受限控制连接等待管理员
        // resume（原地恢复，无需重新入网）；旧版节点维持既有语义——告知
        // 原因并关闭，由节点重启/手工入网恢复。
        if (!pauseHold) {
          deny(ws, `membership ${member.status}`);
          return null;
        }
        const hangKey = connKey(networkId, nodeId);
        const oldPaused = this.pausedConns.get(hangKey);
        if (oldPaused !== undefined) this.killConn(oldPaused, 'replaced by a new connection');
        const oldHang = this.hanging.get(hangKey);
        if (oldHang !== undefined) this.killConn(oldHang, 'replaced by a new connection');
        conn.state = 'paused';
        sendJson(ws, {
          type: 'welcome',
          status: 'paused',
          maxPeers: conn.maxPeers,
          peerDirectMaxRttMs: conn.peerDirectMaxRttMs,
          ...this.welcomeVersionFields(networkId, conn.pluginVersion),
        });
        this.pausedConns.set(hangKey, conn);
        this.startConnHeartbeat(conn);
        return conn;
      }
      default: {
        // revoked（以及未带 pauseHold 能力位的旧版 paused）：告知原因并关闭
        deny(ws, `membership ${member.status}`);
        return null;
      }
    }
  }

  private admissionCurrent(ws: WebSocket, ownerId: string, epoch: number): boolean {
    if (this.closed || ws.readyState !== ws.OPEN) return false;
    if ((this.ownerDisabledEpoch.get(ownerId) ?? 0) <= epoch) return true;
    deny(ws, 'admission changed');
    return false;
  }

  private async checkOwnerAdmission(ws: WebSocket, ownerId: string, epoch: number): Promise<boolean> {
    try {
      const owner = await this.store.findUserById(ownerId);
      if (this.closed || ws.readyState !== ws.OPEN) return false;
      if (owner?.active && (this.ownerDisabledEpoch.get(ownerId) ?? 0) <= epoch) return true;
      deny(ws, 'account disabled or admission changed');
    } catch {
      deny(ws, 'gateway storage unavailable');
    }
    return false;
  }

  /** 踢掉同 (networkId, nodeId) 的旧连接（authorized / 挂起 / 暂停各查一遍） */
  private replaceExisting(networkId: string, nodeId: string): void {
    const net = this.conns.get(networkId);
    const old = net?.get(nodeId);
    if (old !== undefined) {
      this.killConn(old, 'replaced by a new connection');
    }
    const hangKey = connKey(networkId, nodeId);
    const oldHang = this.hanging.get(hangKey);
    if (oldHang !== undefined) {
      this.killConn(oldHang, 'replaced by a new connection');
    }
    const oldPaused = this.pausedConns.get(hangKey);
    if (oldPaused !== undefined) {
      this.killConn(oldPaused, 'replaced by a new connection');
    }
  }

  /**
   * 零明文转发：只读 28B 明文头做路由判定（magic/version/长度/帧类型 +
   * srcNodeId 严格等于本连接身份——源地址欺骗在这一步被丢弃），载荷
   * 原样转交，网关永远没有明文。经令牌桶限速（速率取属主有效组的
   * relayRateKbps，快照缺失时回退全局 rateKbps），超限丢弃（背压由发送端
   * 的可靠层负责），转发字节计入滑窗与待刷盘计数。
   *
   * GC-3 月度中转门禁：属主非 admin 且组设了 monthlyRelayQuotaBytes 时，
   * 已落库字节 + 本机未刷盘字节达到上限后**静默丢弃 DATA (0x03) 帧**——
   * 不转发、不计限速桶、不断开连接（信令与控制帧照常，配额恢复或跨月后
   * 自行恢复转发）。HELLO/ACK/SACK/PING/PONG/RST 控制帧、WS 文本信令与
   * UDP STUN 探测完全不受门禁影响。
   */
  private relayBinary(conn: ConnState | null, buf: Buffer, allowDefer = true): void {
    if (conn === null || conn.state !== 'authorized') return;
    if (conn.ws.readyState !== conn.ws.OPEN) return;
    const header = readRelayHeader(buf);
    if (header === null) return;
    if (header.srcNodeId !== conn.nodeId) return; // 严禁源地址欺骗
    if (header.dstNodeId === conn.nodeId) return; // 自环不发
    const target = this.conns.get(conn.networkId)?.get(header.dstNodeId);
    if (target === undefined || target.ws.readyState !== target.ws.OPEN) return;
    const quota = this.currentOwnerQuota(conn.networkId);
    const isDataFrame = header.frameType === RELAY_FRAME_TYPE_DATA;
    const isHelloFrame = header.frameType === RELAY_FRAME_TYPE_HELLO;
    if (!isDataFrame && !isHelloFrame && buf.length > RELAY_MAX_NON_HELLO_CONTROL_FRAME_BYTES) {
      return;
    }
    if (isDataFrame && target.ws.bufferedAmount > this.maxTargetBufferedBytes) {
      return;
    }
    if (!isDataFrame) {
      const maxControlBufferedBytes = Math.max(this.maxTargetBufferedBytes * 2, 1024 * 1024);
      if (target.ws.bufferedAmount > maxControlBufferedBytes) {
        return;
      }
    }
    const traffic = this.authorizeRelayTraffic({
      conn,
      networkId: conn.networkId,
      bytes: buf.length,
      isDataFrame,
      scope: { networkId: conn.networkId, nodeId: conn.nodeId, peerNodeId: header.dstNodeId },
    });
    if (traffic.kind === 'defer_or_quota') {
      if (allowDefer) {
        const sourceAdmission = conn.stunAdmission;
        const targetAdmission = target.stunAdmission;
        if (this.relayMeter?.deferFrame(conn.networkId, buf.length, isDataFrame, () => {
          if (conn.stunAdmission !== sourceAdmission || target.stunAdmission !== targetAdmission ||
              this.conns.get(conn.networkId)?.get(conn.nodeId) !== conn ||
              this.conns.get(conn.networkId)?.get(target.nodeId) !== target) return;
          this.relayBinary(conn, buf, false);
        })) return;
      }
      this.recordMonthlyQuotaDrop(conn.networkId);
      return;
    }
    if (traffic.kind !== 'ok') {
      return;
    }
    target.ws.send(buf, { binary: true }, () => {/* 写失败由 close 事件兜底 */});
    if (traffic.usedMeter) {
      return;
    }
    this.recordPendingRelayBytes(conn.networkId, conn.ownerId, buf.length);
  }

  private recordMonthlyQuotaDrop(networkId: string): void {
    this.monthlyQuotaDroppedByNetwork.set(
      networkId,
      (this.monthlyQuotaDroppedByNetwork.get(networkId) ?? 0) + 1,
    );
  }

  private recordPendingRelayBytes(networkId: string, ownerId: string, bytes: number): void {
    // GC-fix-batch1 R5：放行的帧无条件记账——不限于 DATA、不要求快照已加载，保证与 flushMemberTelemetry 同口径。
    this.networkOwnerById.set(networkId, ownerId);
    this.pendingRelayBytesByOwner.set(
      ownerId,
      (this.pendingRelayBytesByOwner.get(ownerId) ?? 0) + bytes,
    );
  }

  private authorizeRelayTraffic(opts: {
    conn: ConnState;
    networkId: string;
    bytes: number;
    isDataFrame: boolean;
    scope: { networkId: string; nodeId: string; peerNodeId: string };
  }):
    | { kind: 'ok'; usedMeter: boolean }
    | { kind: 'defer_or_quota' }
    | { kind: 'quota' }
    | { kind: 'rate' }
    | { kind: 'unavailable' } {
    const quota = this.currentOwnerQuota(opts.networkId);
    const meteredQuota =
      quota !== null && !quota.isAdmin && quota.monthlyRelayQuotaBytes !== null ? quota : null;
    let charge: (() => void) | null | undefined;
    try {
      charge = this.relayMeter?.reserveFrame(opts.networkId, opts.bytes, opts.isDataFrame, this.relayDirection(opts.conn));
    } catch (err) {
      console.warn('[gateway] relay usage reserve failed:', err instanceof Error ? err.message : String(err));
      return { kind: 'unavailable' };
    }
    if (charge === null) {
      return { kind: 'defer_or_quota' };
    }
    if (
      this.relayMeter === undefined &&
      opts.isDataFrame &&
      meteredQuota !== null &&
      meteredQuota.monthlyRelayQuotaBytes !== null &&
      meteredQuota.dbUsedBytes + (this.pendingRelayBytesByOwner.get(meteredQuota.ownerId) ?? 0) >=
        meteredQuota.monthlyRelayQuotaBytes
    ) {
      this.recordMonthlyQuotaDrop(opts.networkId);
      return { kind: 'quota' };
    }
    const configuredRateKbps = quota === null ? this.rateKbps : quota.relayRateKbps;
    const distributed = this.relayAuthority?.metersNetwork(opts.networkId) ?? false;
    const effectiveRateKbps =
      distributed && this.relayAuthority !== undefined
        ? this.relayAuthority.rateShare(configuredRateKbps)
        : configuredRateKbps;
    const controlRateBytesPerSec = Math.min(
      this.controlRateMaxBytesPerSec,
      Math.max(64 * 1024, Math.ceil(effectiveRateKbps * 1024 * 0.12)),
    );
    const allowed = opts.isDataFrame
      ? this.limiter.tryRelay(opts.scope, opts.bytes, effectiveRateKbps, distributed)
      : this.limiter.tryRelayControl(opts.scope, opts.bytes, controlRateBytesPerSec);
    if (!allowed) {
      return { kind: 'rate' };
    }
    if (charge !== undefined) {
      try {
        charge();
      } catch (err) {
        console.warn('[gateway] primary relay usage journal failed:', err instanceof Error ? err.message : String(err));
        return { kind: 'unavailable' };
      }
      return { kind: 'ok', usedMeter: true };
    }
    return { kind: 'ok', usedMeter: false };
  }

  /** 拉取并返回一个网络的属主配额快照；网络/属主不存在或 store 暂不可用返回 null（不缓存） */
  private async loadOwnerQuota(networkId: string): Promise<OwnerQuotaSnapshot | null> {
    const inFlight = this.ownerQuotaLoading.get(networkId);
    if (inFlight !== undefined) return inFlight;
    const load = (async (): Promise<OwnerQuotaSnapshot | null> => {
      try {
        const network = await this.store.getNetwork(networkId);
        if (network === null) return null;
        this.networkOwnerById.set(networkId, network.ownerId);
        const owner = await this.store.findUserById(network.ownerId);
        if (owner === null) return null;
        // GC-fix-batch1 R5：DB 使用量读取之前捕获 flush 序号与属主停用代次——
        // 读取在途期间若 flush 提交 / 属主被停用，据此判定快照是否仍然有效
        const seqBeforeRead = this.committedFlushSeq;
        const disabledEpochAtRead = this.ownerDisabledEpoch.get(network.ownerId) ?? 0;
        const quota = await this.store.resolveEffectiveUserQuota(network.ownerId, this.now());
        // 异步读取期间属主被停用/重触发：快照已失效，绝不把过期值写回缓存
        if ((this.ownerDisabledEpoch.get(network.ownerId) ?? 0) !== disabledEpochAtRead) return null;
        // GC-fix-batch1 R2：仅「未回退且确实设了到期时刻」时跟踪到期；已回退的
        // groupExpiresAt 仍是过去时间，设 null 防止每帧都触发过期重查
        const parsedExpiresAt = quota.groupExpiresAt !== null ? Date.parse(quota.groupExpiresAt) : Number.NaN;
        const expiresAtMs =
          !quota.isExpiredFallback && quota.groupExpiresAt !== null && Number.isFinite(parsedExpiresAt)
            ? parsedExpiresAt
            : null;
        return {
          ownerId: network.ownerId,
          isAdmin: owner.role === 'admin',
          relayRateKbps: quota.group.relayRateKbps,
          monthlyRelayQuotaBytes: quota.group.monthlyRelayQuotaBytes,
          dbUsedBytes: quota.monthlyRelayUsedBytes,
          yearMonth: quota.yearMonth,
          expiresAtMs,
          seqBeforeRead,
        };
      } catch {
        return null; // store 暂不可用：本帧按无快照放行，下一帧重试
      } finally {
        this.ownerQuotaLoading.delete(networkId);
      }
    })();
    this.ownerQuotaLoading.set(networkId, load);
    return load;
  }

  /** 写回快照；hub 已关停或快照为 null（网络/属主已消失）时不缓存 */
  private storeOwnerQuota(networkId: string, snapshot: OwnerQuotaSnapshot | null): void {
    if (snapshot === null || this.closed) return;
    this.ownerQuotaByNetwork.set(networkId, snapshot);
  }

  /**
   * 同步取当前有效快照（relayBinary 热路径用）；缓存缺失、UTC 月份已切换
   * （旧月用量对新月无意义）或组配额已到到期时刻（GC-fix-batch1 R2：回落默认组
   * 配额必须准时生效）时视作未命中——本帧按无快照放行，同时触发后台加载，
   * 下一帧起按新值生效。并发帧共享同一在途加载。
   */
  private currentOwnerQuota(networkId: string): OwnerQuotaSnapshot | null {
    const cached = this.ownerQuotaByNetwork.get(networkId);
    if (cached !== undefined) {
      const expired =
        currentUtcYearMonth(this.now()) !== cached.yearMonth ||
        (cached.expiresAtMs !== null && this.now() >= cached.expiresAtMs);
      if (!expired) return cached;
      this.ownerQuotaByNetwork.delete(networkId); // 跨月 / 组配额已到期：作废重拉
    }
    void this.loadOwnerQuota(networkId).then((snapshot) => this.storeOwnerQuota(networkId, snapshot));
    return null;
  }

  /**
   * GC-3：管理动作（改组 / 续期 / 改组配额 / 月度限额调整）后的失效入口，供
   * GC-6a 接线。传 userId 时重拉该属主名下全部已缓存网络的快照，不传时全量
   * 重拉；await 返回后下一帧即按新速率 / 新月度上限生效。从未加载过的网络
   * 没有旧值可失效，首帧本就走惰性加载。
   */
  async refreshQuota(userId?: string): Promise<void> {
    const targets: string[] = [];
    for (const [networkId, entry] of this.ownerQuotaByNetwork) {
      if (userId === undefined || entry.ownerId === userId) targets.push(networkId);
    }
    for (const networkId of targets) this.ownerQuotaByNetwork.delete(networkId);
    await Promise.all(
      targets.map((networkId) =>
        this.loadOwnerQuota(networkId).then((snapshot) => this.storeOwnerQuota(networkId, snapshot)),
      ),
    );
  }

  /**
   * GC-3：与 onUserDisabled 同语义的公共入口（GC-6a 接线）——递增属主准入
   * 代次并断开该用户全部名下网络的在线 / 挂起 / 暂停 WS 连接。
   */
  async evictUser(userId: string): Promise<void> {
    this.onUserDisabled(userId);
  }

  /** GC-3：月度配额耗尽被静默丢弃的 DATA 帧计数；不传 networkId 返回全网关总数 */
  getMonthlyQuotaDroppedCount(networkId?: string): number {
    if (networkId === undefined) {
      let total = 0;
      for (const count of this.monthlyQuotaDroppedByNetwork.values()) total += count;
      return total;
    }
    return this.monthlyQuotaDroppedByNetwork.get(networkId) ?? 0;
  }

  private async handleRename(conn: ConnState, message: Record<string, unknown>): Promise<void> {
    if (conn.state !== 'authorized') return;
    if (typeof message['name'] !== 'string') return;
    const trimmed = message['name'].trim();
    if (trimmed.length < 1 || trimmed.length > 64) return;
    if (conn.name === trimmed) return;
    conn.name = trimmed;
    try {
      await this.store.updateMemberProfile(conn.networkId, conn.nodeId, { name: trimmed });
    } catch {
      return;
    }
    if (conn.state === 'authorized') {
      this.broadcast(conn.networkId, { type: 'peer-renamed', nodeId: conn.nodeId, name: trimmed }, conn.nodeId);
    }
    void this.publishTopology(conn.networkId);
  }

  /**
   * path-report（FIX-2 / PC-16a）：每条消息视为该节点当前路径视图的**完整
   * 快照**——构建新表整表替换旧表（空表 `peers: []` 同样整表生效，缺失的行
   * 直接消失，不合并保留幽灵边），且只接纳本网当前在线（authorized 且在
   * 路由表里）的对端，总量硬上限 MAX_PATH_REPORTS_PER_NODE。行形状严格校验
   * （PC-16a）：peerNodeId 必须是合法 8 hex 且**不指向自己**，path 必须在
   * PATH_REPORT_PATHS 枚举内，rttMs 为 null（未知——中继/阻断路径没有测速
   * 协议）或有限非负数；任一不符整行丢弃，绝不默认翻译成 relay。随机伪造
   * 的 peerNodeId 在这里被过滤，内存不随报文放大；内容与旧表一致时不触发
   * SSE 重渲染（null 与 0 是不同的观测，严格 !== 比较下不会互相吞掉）。
   */
  private handlePathReport(conn: ConnState, message: Record<string, unknown>): void {
    const peers = message['peers'];
    if (!Array.isArray(peers)) return;
    const online = this.conns.get(conn.networkId);
    const next = new Map<string, { path: PeerReportPath; rttMs: number | null }>();
    if (online !== undefined) {
      for (const item of peers) {
        if (next.size >= MAX_PATH_REPORTS_PER_NODE) break;
        if (typeof item !== 'object' || item === null) continue;
        const entry = item as Record<string, unknown>;
        const peerNodeId = normalizeNodeId(entry['peerNodeId']);
        const path = entry['path'];
        const rttMs = entry['rttMs'];
        const rttValid = rttMs === null || (typeof rttMs === 'number' && Number.isFinite(rttMs) && rttMs >= 0);
        if (
          peerNodeId === null || peerNodeId === conn.nodeId ||
          typeof path !== 'string' || !PATH_REPORT_PATHS.includes(path) || !rttValid
        ) {
          continue;
        }
        if (!online.has(peerNodeId)) continue; // 只留本网真实在线的对端
        next.set(peerNodeId, { path: path as PeerReportPath, rttMs });
      }
    }
    const changed =
      next.size !== conn.pathReports.size ||
      [...next].some(([peerId, report]) => {
        const old = conn.pathReports.get(peerId);
        return old === undefined || old.path !== report.path || old.rttMs !== report.rttMs;
      });
    conn.pathReports = next;
    if (changed) void this.publishTopology(conn.networkId);
  }

  applyNatObservation(record: NatObservation): void {
    // PC-19 shutdown fix1：close 开始后不再接纳观测——关闭后的观测不是「已接收」
    // 数据（组合根先关 UDP，正常路径不存在此类观测；库级调用方后关 UDP 时在途
    // 回调的迟到送达在此被拒收，绝不静默积累成未确认残余）。
    // 强制中转模式同样跳过 STUN 观测与打洞坐标广播。
    if (this.closed || this.forceRelay) return;
    const residence = this.relayAuthority?.currentResidence(record.networkId, record.nodeId);
    if (residence != null ? record.generation !== residence.generation : record.generation !== undefined) return;
    const key = connKey(record.networkId, record.nodeId);
    const conn = this.conns.get(record.networkId)?.get(record.nodeId) ?? this.hanging.get(key) ?? null;
    if (conn !== null) {
      const prevEndpoint = endpointString(conn.reflexive);
      const nextReflexive = { ip: record.reflexiveIp, port: record.reflexivePort };
      const nextEndpoint = endpointString(nextReflexive);
      // An unpaired primary-only STUN refresh (or an out-of-order edge report)
      // for the same reflexive endpoint must not downgrade a paired NAT/stride
      // back to unknown or rebroadcast punch coordinates and reset idle backoff.
      if (record.natType === 'unknown' && nextEndpoint === prevEndpoint && conn.natType !== 'unknown') {
        return;
      }
      const prevNatType = conn.natType;
      const prevPortDelta = conn.portDelta;
      conn.natType = record.natType;
      conn.reflexive = nextReflexive;
      conn.portDelta = record.natType === 'symmetric' && isValidPortDelta(record.portDelta)
        ? record.portDelta
        : null;
      const natChanged = conn.natType !== prevNatType || conn.portDelta !== prevPortDelta;
      // 在线节点反射端点、NAT 类型或端口步长确定/变更时向同网在线同伴补发打洞坐标
      if (conn.state === 'authorized' && (nextEndpoint !== prevEndpoint || natChanged)) {
        for (const other of this.conns.get(record.networkId)?.values() ?? []) {
          if (other === conn) continue;
          sendJson(other.ws, {
            type: 'punch-coordinate',
            peerNodeId: conn.nodeId,
            publicKeyHex: conn.publicKeyHex,
            lanEndpoints: conn.lanEndpoints,
            reflexiveEndpoint: nextEndpoint,
            natType: conn.natType,
            ...(conn.natType === 'symmetric' ? { portDelta: conn.portDelta } : {}),
            connSeq: conn.connSeq,
            startAfterMs: 20,
          });
          sendJson(conn.ws, {
            type: 'punch-coordinate',
            peerNodeId: other.nodeId,
            publicKeyHex: other.publicKeyHex,
            lanEndpoints: other.lanEndpoints,
            reflexiveEndpoint: endpointString(other.reflexive),
            natType: other.natType,
            ...(other.natType === 'symmetric' ? { portDelta: other.portDelta } : {}),
            connSeq: other.connSeq,
            startAfterMs: 20,
          });
        }
      }
    }
    // PC-19 fix1 R2：新观测落成新 record，绝不原地改旧 record——flush 快照持有
    // 的引用即观测身份，确认按引用相等只摘除确为本批的记录（同值复探或
    // 值变走又变回都会产生新对象，不会被旧批的确认误吞）
    this.pendingNat.set(key, {
      networkId: record.networkId,
      nodeId: record.nodeId,
      natType: record.natType,
      lastIp: record.reflexiveIp,
    });
    void this.publishTopology(record.networkId);
  }

  /** STUN observes only a live, owner-admitted identity; pending remains non-routing. */
  admitStunProbe(networkId: string, nodeId: string, publicKeyHex: string): symbol | null {
    if (this.forceRelay) return null;
    const conn = this.conns.get(networkId)?.get(nodeId) ?? this.hanging.get(connKey(networkId, nodeId));
    return !this.closed && conn !== undefined && conn.state !== 'closed' &&
      conn.ws.readyState === conn.ws.OPEN && conn.publicKeyHex === publicKeyHex ? conn.stunAdmission : null;
  }

  /** udp-stun 的 public 判定要用到节点上报的 lanEndpoints */
  getLanEndpoints(networkId: string, nodeId: string): readonly string[] {
    const conn = this.conns.get(networkId)?.get(nodeId) ?? this.hanging.get(connKey(networkId, nodeId));
    return conn?.lanEndpoints ?? [];
  }

  readonly hooks: GatewayHooks = {
    onMemberChanged: (event: MemberChangedEvent) => this.onMemberChanged(event),
    onNetworkDeleted: (networkId: string) => this.onNetworkDeleted(networkId),
    onNetworkUpdated: (networkId: string, maxPeers: number, peerDirectMaxRttMs: number) =>
      this.onNetworkUpdated(networkId, maxPeers, peerDirectMaxRttMs),
    onSettingsChanged: (settings) => {
      this.rateKbps = settings.relayRateKbps;
      // GC-3：三项配额键在 settings ↔ 默认组间双向同步——settings 变更意味着
      // 默认组配额可能已变，属主快照一律作废（下一帧惰性重拉新值）
      this.ownerQuotaByNetwork.clear();
    },
    onForceRelayChanged: (forceRelay: boolean) => this.onForceRelayChanged(forceRelay),
    onHostedPwaUpdated: (networkId?: string, nodeId?: string) => this.notifyHostedPwaUpdated(networkId, nodeId),
    onAdvancedTuningChanged: (tuning: AdvancedTuningSettings) => this.onAdvancedTuningChanged(tuning),
    onUserDisabled: (userId: string) => this.onUserDisabled(userId),
  };

  private async onMemberChanged(event: MemberChangedEvent): Promise<void> {
    const key = connKey(event.networkId, event.nodeId);
    // PC-03 fix2：除 rename（不改授权）外的成员动作都是授权事实变化——统一在
    // 入口递增成员代次，使两类在途快照失效：(1) fix1 的在途晋升（连接已在
    // 池中，等其 await 窗口过去后同步复核）；(2) 尚未落地（不在任何池里、钩子
    // 够不到）的在途认证（handleAuth 末尾同步复核）。pause/resume/approve/
    // reject/repin/remove 全部覆盖；重复动作幂等（代次递增本身无可见效果）。
    if (event.action !== 'rename') {
      this.memberEpochs.set(key, (this.memberEpochs.get(key) ?? 0) + 1);
      this.finishReconnectGrace(key, true, event.action === 'pause' ? 'peer-paused' : 'peer-left');
    }
    switch (event.action) {
      case 'approve':
      case 'repin': {
        // 两条动作通向同一升级路径：挂起连接原地升级为 authorized
        await this.promoteHangingConn(event);
        // PC-03：approve 对 paused 成员同样合法（paused→authorized），
        // 挂起的受限连接一并原地恢复
        if (event.action === 'approve') await this.promoteHeldPausedConn(event);
        break;
      }
      case 'reject': {
        const conn = this.hanging.get(key);
        if (conn === undefined) break;
        this.killConn(conn, 'rejected by administrator');
        void this.publishTopology(event.networkId);
        break;
      }
      case 'pause': {
        // fix1：无论连接在路由表还是暂停池，落在任何在途晋升（resume/approve
        // 提升的 await 窗口）之后的 pause 都使旧晋升失效；已在暂停池的重复
        // pause 幂等（代次递增本身无可见效果）
        const conn = this.conns.get(event.networkId)?.get(event.nodeId);
        if (conn === undefined) break; // 已离线或已在暂停池：无连接动作
        this.broadcast(event.networkId, { type: 'peer-paused', nodeId: event.nodeId }, event.nodeId);
        this.demoteToPaused(conn);
        void this.publishTopology(event.networkId);
        break;
      }
      case 'resume': {
        // PC-03：挂起的受限连接原地恢复（以数据库最新授权为准）；离线成员
        // 沿自己的有界退避重连回来，auth 时按最新状态放行
        await this.promoteHeldPausedConn(event);
        void this.publishTopology(event.networkId);
        break;
      }
      case 'remove': {
        this.limiter.removeNode(event.networkId, event.nodeId);
        const conn = this.conns.get(event.networkId)?.get(event.nodeId);
        if (conn !== undefined) {
          this.broadcast(event.networkId, { type: 'peer-left', nodeId: event.nodeId }, event.nodeId);
          this.killConn(conn, 'removed from network');
        }
        const hang = this.hanging.get(key);
        if (hang !== undefined) {
          this.killConn(hang, 'removed from network');
        }
        const paused = this.pausedConns.get(key);
        if (paused !== undefined) {
          this.killConn(paused, 'removed from network');
        }
        void this.publishTopology(event.networkId);
        break;
      }
      case 'rename': {
        const nextName = typeof event.name === 'string' && event.name.trim() !== '' ? event.name.trim() : null;
        const conn = this.conns.get(event.networkId)?.get(event.nodeId);
        if (conn !== undefined) {
          conn.name = nextName;
          if (nextName !== null) {
            this.broadcast(event.networkId, { type: 'peer-renamed', nodeId: event.nodeId, name: nextName }, event.nodeId);
          }
        }
        const hang = this.hanging.get(key);
        if (hang !== undefined) hang.name = nextName;
        const paused = this.pausedConns.get(key);
        if (paused !== undefined) paused.name = nextName;
        void this.publishTopology(event.networkId);
        break;
      }
    }
  }

  /** approve / repin 共用的挂起连接升级路径（原 onMemberChanged 的 case 体 + fix1 代次复核） */
  private async promoteHangingConn(event: MemberChangedEvent): Promise<void> {
    const key = connKey(event.networkId, event.nodeId);
    const conn = this.hanging.get(key);
    if (conn === undefined) return;
    const epoch = this.admissionEpoch;
    const memberEpoch = this.memberEpochs.get(key) ?? 0;
    const preReadSeq = this.networkMaxPeers.get(event.networkId)?.seq ?? 0;
    // Keep the connection visible to disable/delete hooks throughout async promotion.
    // repin 后库里生效公钥即挂起连接入网时呈验的那把（store 已把
    // candidate 提升为 publicKeyHex）；从库再同步一次，防判定路径变化
    try {
      const members = await this.store.listMembers(event.networkId);
      const member = members.find((m) => m.nodeId === event.nodeId);
      if (member?.status !== 'authorized') return;
      conn.publicKeyHex = member.publicKeyHex;
      conn.deviceRole = member.deviceRole;
    } catch {
      this.killConn(conn, 'gateway storage unavailable');
      return;
    }
    let freshCapacity: NetworkRecord | null = null;
    try {
      freshCapacity = await this.store.getNetwork(event.networkId);
    } catch {
      freshCapacity = null;
    }
    // fix1：代次复核是最后一个 await 之后的同步闸——这里到发送之间没有
    // await，落在 await 窗口内的 pause 已递增代次，旧晋升在此失效
    if (!await this.checkOwnerAdmission(conn.ws, conn.ownerId, epoch) ||
        !this.admissionCurrent(conn.ws, conn.ownerId, epoch) ||
        conn.state !== 'hanging' || this.hanging.get(key) !== conn ||
        (this.memberEpochs.get(key) ?? 0) !== memberEpoch) return;
    this.hanging.delete(key);
    const prevAuth = this.conns.get(event.networkId)?.get(event.nodeId);
    if (prevAuth !== undefined) this.killConn(prevAuth, 'replaced by a new connection');
    const limits = this.resolveNetworkLimits(event.networkId, preReadSeq, freshCapacity, {
      maxPeers: conn.maxPeers,
      peerDirectMaxRttMs: conn.peerDirectMaxRttMs,
    });
    conn.maxPeers = limits.maxPeers;
    conn.peerDirectMaxRttMs = limits.peerDirectMaxRttMs;
    if (conn.recommendedGatewayVersion !== null) {
      this.observedRecommendedGatewayVersion = maxSemver(
        this.observedRecommendedGatewayVersion,
        conn.recommendedGatewayVersion,
      );
    }
    this.assignContinuity(conn);
    this.welcomeAuthorized(conn);
    this.registerAndAnnounce(conn);
  }

  /**
   * PC-03：受限控制连接的恢复提升（resume 与 paused→approve 共用）。以数据库
   * 最新授权为准——authorized：原地升级（welcome peers 快照 + 全网公告，与
   * approve 晋级同一条路径）；仍 paused：保持挂起（重复/迟到恢复通知幂等，
   * 新一轮暂停优先）；已删除/撤销/改待审：拒绝并关闭，迟到的恢复消息绝不
   * 重新挂载。返回是否处理了一条挂起连接。
   */
  private async promoteHeldPausedConn(event: { networkId: string; nodeId: string }): Promise<boolean> {
    const key = connKey(event.networkId, event.nodeId);
    const conn = this.pausedConns.get(key);
    if (conn === undefined) return false;
    const epoch = this.admissionEpoch;
    const memberEpoch = this.memberEpochs.get(key) ?? 0;
    const preReadSeq = this.networkMaxPeers.get(event.networkId)?.seq ?? 0;
    let member: MemberRecord | null = null;
    try {
      member = (await this.store.listMembers(event.networkId)).find((m) => m.nodeId === event.nodeId) ?? null;
    } catch {
      this.killConn(conn, 'gateway storage unavailable');
      return true;
    }
    if (member === null || member.status === 'revoked' || member.status === 'mismatch' || member.status === 'pending') {
      // 注意 reason 不得含 "paused"：节点端按 reason 分类恢复语义
      this.killConn(conn, 'membership revoked or removed');
      return true;
    }
    if (member.status === 'paused') return true; // 新一轮暂停已生效：保持受限挂起
    let freshCapacity: NetworkRecord | null = null;
    try {
      freshCapacity = await this.store.getNetwork(event.networkId);
    } catch {
      freshCapacity = null;
    }
    // fix1：代次复核是最后一个 await 之后的同步闸——这里到发送之间没有
    // await，落在 await 窗口内的 pause 已递增代次，旧晋升在此失效
    if (!await this.checkOwnerAdmission(conn.ws, conn.ownerId, epoch) ||
        !this.admissionCurrent(conn.ws, conn.ownerId, epoch) ||
        conn.state !== 'paused' || this.pausedConns.get(key) !== conn ||
        (this.memberEpochs.get(key) ?? 0) !== memberEpoch) return true;
    this.pausedConns.delete(key);
    // 与挂起晋级同款：从库再同步一次公钥，防判定路径变化
    conn.publicKeyHex = member.publicKeyHex;
    conn.deviceRole = member.deviceRole;
    const limits = this.resolveNetworkLimits(event.networkId, preReadSeq, freshCapacity, {
      maxPeers: conn.maxPeers,
      peerDirectMaxRttMs: conn.peerDirectMaxRttMs,
    });
    conn.maxPeers = limits.maxPeers;
    conn.peerDirectMaxRttMs = limits.peerDirectMaxRttMs;
    // fix1：恢复即新的授权事实——换发 STUN 准入代次（与节点 connEpoch 的暂停
    // 换代一致）。恢复前在途观察的迟到回包按旧 token 复查不匹配，不落新观察；
    // 恢复后的探测以新 token 登记，主辅槽不跨暂停混配
    conn.stunAdmission = Symbol();
    conn.connSeq = ++this.nextConnSeq;
    this.assignContinuity(conn);
    this.welcomeAuthorized(conn);
    this.registerAndAnnounce(conn);
    return true;
  }

  /**
   * PC-03：pause 不断连——在线连接降级为受限控制连接（pausedConns 池）：
   * 广播 peer-paused 后摘出路由表、清路径遥测，仅承载状态/恢复通知；
   * 帧转发、path-report、rename、STUN 准入全部受限。
   */
  private demoteToPaused(conn: ConnState): void {
    conn.state = 'paused';
    this.removeFromRouting(conn);
    conn.pathReports.clear();
    // fix1：旧授权代次的 STUN 准入随暂停失效（暂停期间 admitStunProbe 本就
    // 查不到此连接；这里换发保证 resume 换代后旧 token 一定不匹配）
    conn.stunAdmission = Symbol();
    sendJson(conn.ws, { type: 'paused' });
    if (conn.continuityId !== undefined) {
      conn.state = 'closed';
      this.clearConnHeartbeat(conn);
      conn.ws.close(1000, 'membership paused');
      const timer = setTimeout(() => conn.ws.terminate(), KICK_GRACE_MS);
      timer.unref();
      return;
    }
    this.pausedConns.set(connKey(conn.networkId, conn.nodeId), conn);
  }

  private removeFromRouting(conn: ConnState): void {
    const net = this.conns.get(conn.networkId);
    if (net !== undefined && net.get(conn.nodeId) === conn) {
      net.delete(conn.nodeId);
      if (net.size === 0) this.conns.delete(conn.networkId);
      this.hostedPwa?.onPeerDisconnected(conn.networkId, conn.nodeId);
    }
    if (conn.relayAdmission !== undefined) {
      this.relayAuthority?.remove(conn.relayAdmission);
      conn.relayAdmission = undefined;
    }
  }

  private relayDirection(conn: ConnState): 'out' | 'in' {
    if (conn.deviceRole === 'owner') return 'out';
    if (conn.deviceRole === 'member') return 'in';
    const netOwnerId = this.networkOwnerById.get(conn.networkId) ?? this.ownerQuotaByNetwork.get(conn.networkId)?.ownerId;
    return netOwnerId !== undefined && conn.ownerId === netOwnerId ? 'out' : 'in';
  }

  private handleRelayControl(conn: ConnState, admission: RelayAdmission, message: Record<string, unknown>): void {
    const authority = this.relayAuthority;
    if (authority === undefined) return;
    if (message['type'] === 'relay-catalog') {
      sendJson(conn.ws, { type: 'relay-catalog', relays: authority.catalog(admission), residences: authority.residences(admission) });
      return;
    }
    const relayId = message['relayId'];
    const purpose = message['purpose'];
    const requestId = message['requestId'];
    if (typeof relayId !== 'string' || (purpose !== 'send' && purpose !== 'receive') ||
        typeof requestId !== 'string' || !/^[a-zA-Z0-9_-]{1,48}$/.test(requestId)) return;
    const ticket = authority.issue(admission, relayId, purpose, this.relayDirection(conn));
    sendJson(conn.ws, { type: 'relay-ticket', requestId, ticket });
  }

  announceRelayResidence(residence: RelayResidence | null, admission: RelayAdmission): void {
    const message = { type: 'relay-residence', nodeId: admission.nodeId, residence };
    for (const conn of this.conns.get(admission.networkId)?.values() ?? []) {
      if (conn.relayAdmission !== undefined) sendJson(conn.ws, message);
    }
  }

  /**
   * 统一断连（FIX-1）：先把 state 置为终态 'closed' 并从路由表/挂起池摘除——
   * RFC6455 close 握手窗口内（恶意客户端不回 close 帧时 ws 库最长 30s 仍会
   * 触发 message 事件），state 闸门 + readyState 双重校验让后续帧一律丢弃；
   * 再发 denied、走 close 握手，并安排宽限期后 terminate 强拆，防止恶意
   * 客户端挂住握手让 socket 迟迟不释放。
   */
  private killConn(conn: ConnState, reason: string): void {
    if (conn.state === 'closed') return;
    conn.state = 'closed';
    this.clearConnHeartbeat(conn);
    this.removeFromRouting(conn);
    const key = connKey(conn.networkId, conn.nodeId);
    if (this.hanging.get(key) === conn) this.hanging.delete(key);
    if (this.pausedConns.get(key) === conn) this.pausedConns.delete(key);
    conn.pathReports.clear();
    sendJson(conn.ws, { type: 'denied', reason });
    conn.ws.close(1008, reason.slice(0, 120));
    const killer = setTimeout(() => {
      try {
        conn.ws.terminate();
      } catch {
      }
    }, KICK_GRACE_MS);
    killer.unref?.();
  }

  private onNetworkDeleted(networkId: string): void {
    for (const [key, entry] of this.reconnecting) {
      if (entry.conn.networkId === networkId) this.finishReconnectGrace(key, true);
    }
    const net = this.conns.get(networkId);
    if (net !== undefined) {
      for (const conn of [...net.values()]) this.killConn(conn, 'network deleted');
    }
    for (const [, conn] of [...this.hanging]) {
      if (conn.networkId === networkId) this.killConn(conn, 'network deleted');
    }
    for (const [, conn] of [...this.pausedConns]) {
      if (conn.networkId === networkId) this.killConn(conn, 'network deleted');
    }
    this.subscribers.delete(networkId);
    this.lastPublishedKbps.delete(networkId);
    this.networkMaxPeers.delete(networkId);
    this.limiter.removeNetwork(networkId);
    // GC-3：网络的属主配额快照与丢弃计数随网络消失（loadOwnerQuota 在途完成时
    // 若网络已删会返回 null，不会把孤儿条目写回）
    this.ownerQuotaByNetwork.delete(networkId);
    this.monthlyQuotaDroppedByNetwork.delete(networkId);
  }

  private resolveNetworkLimits(
    networkId: string,
    preReadSeq: number,
    db: NetworkRecord | null,
    fallback: { maxPeers: number; peerDirectMaxRttMs: number },
  ): { maxPeers: number; peerDirectMaxRttMs: number } {
    const currentCached = this.networkMaxPeers.get(networkId);
    if (currentCached !== undefined && currentCached.seq !== preReadSeq) {
      return { maxPeers: currentCached.maxPeers, peerDirectMaxRttMs: currentCached.peerDirectMaxRttMs };
    }
    if (currentCached === undefined && db !== null) {
      this.networkMaxPeers.set(networkId, { maxPeers: db.maxPeers, peerDirectMaxRttMs: db.peerDirectMaxRttMs, seq: 0 });
    }
    return db !== null
      ? { maxPeers: db.maxPeers, peerDirectMaxRttMs: db.peerDirectMaxRttMs }
      : (currentCached ?? fallback);
  }

  /**
   * PS-5：网络容量/RTT 上限变更（PATCH 持久化成功后同一 event-loop turn 同步
   * 直传）。同值幂等去重——两个字段都一致才跳过；authorized 连接收增量
   * {type:'network-updated'}，hanging/paused 池同步刷新快照。
   */
  private onNetworkUpdated(networkId: string, maxPeers: number, peerDirectMaxRttMs: number): void {
    if (
      this.closed
      || typeof maxPeers !== 'number' || !Number.isInteger(maxPeers) || maxPeers < 2
      || typeof peerDirectMaxRttMs !== 'number' || !Number.isInteger(peerDirectMaxRttMs)
      || peerDirectMaxRttMs < PEER_DIRECT_MAX_RTT_MS_MIN || peerDirectMaxRttMs > PEER_DIRECT_MAX_RTT_MS_MAX
    ) return;
    const prev = this.networkMaxPeers.get(networkId);
    if (prev?.maxPeers === maxPeers && prev?.peerDirectMaxRttMs === peerDirectMaxRttMs) return;
    this.networkMaxPeers.set(networkId, { maxPeers, peerDirectMaxRttMs, seq: (prev?.seq ?? 0) + 1 });
    const net = this.conns.get(networkId);
    if (net !== undefined) {
      for (const conn of net.values()) {
        conn.maxPeers = maxPeers;
        conn.peerDirectMaxRttMs = peerDirectMaxRttMs;
      }
    }
    for (const [, conn] of this.hanging) {
      if (conn.networkId === networkId) {
        conn.maxPeers = maxPeers;
        conn.peerDirectMaxRttMs = peerDirectMaxRttMs;
      }
    }
    for (const [, conn] of this.pausedConns) {
      if (conn.networkId === networkId) {
        conn.maxPeers = maxPeers;
        conn.peerDirectMaxRttMs = peerDirectMaxRttMs;
      }
    }
    this.broadcast(networkId, { type: 'network-updated', networkId, maxPeers, peerDirectMaxRttMs });
  }

  private onForceRelayChanged(next: boolean): void {
    if (this.closed) return;
    const unchanged = this.forceRelayLoaded && this.forceRelay === next;
    this.forceRelay = next;
    this.forceRelayLoaded = true;
    if (unchanged) return;
    const stunPorts = !next ? (this.stunPorts?.() ?? null) : null;
    for (const [networkId, net] of this.conns) {
      const first = net.values().next().value as ConnState | undefined;
      const cached = this.networkMaxPeers.get(networkId);
      const maxPeers = first?.maxPeers ?? cached?.maxPeers ?? 8;
      const peerDirectMaxRttMs = first?.peerDirectMaxRttMs ?? cached?.peerDirectMaxRttMs ?? 300;
      this.broadcast(networkId, {
        type: 'network-updated',
        networkId,
        maxPeers,
        peerDirectMaxRttMs,
        forceRelay: next,
        ...(!next && stunPorts !== null ? { stun: stunPorts } : {}),
      });
      if (!next) {
        const members = [...net.values()];
        for (let i = 0; i < members.length; i += 1) {
          for (let j = i + 1; j < members.length; j += 1) {
            const a = members[i]!;
            const b = members[j]!;
            sendJson(a.ws, {
              type: 'punch-coordinate',
              peerNodeId: b.nodeId,
              publicKeyHex: b.publicKeyHex,
              lanEndpoints: b.lanEndpoints,
              reflexiveEndpoint: endpointString(b.reflexive),
              natType: b.natType,
              ...(b.natType === 'symmetric' ? { portDelta: b.portDelta } : {}),
              connSeq: b.connSeq,
              startAfterMs: 20,
            });
            sendJson(b.ws, {
              type: 'punch-coordinate',
              peerNodeId: a.nodeId,
              publicKeyHex: a.publicKeyHex,
              lanEndpoints: a.lanEndpoints,
              reflexiveEndpoint: endpointString(a.reflexive),
              natType: a.natType,
              ...(a.natType === 'symmetric' ? { portDelta: a.portDelta } : {}),
              connSeq: a.connSeq,
              startAfterMs: 20,
            });
          }
        }
      }
    }
  }

  private onAdvancedTuningChanged(tuning: AdvancedTuningSettings): void {
    if (this.closed) return;
    const prevPingIntervalMs = this.pingIntervalMs;
    const prevPongTimeoutMs = this.pongTimeoutMs;
    const gw = tuning.gateway;
    this.maxTargetBufferedBytes = gw.wsMaxTargetBufferedKib * 1024;
    this.pingIntervalMs = gw.wsPingIntervalMs;
    this.pongTimeoutMs = gw.wsPongTimeoutMs;
    this.controlRateMaxBytesPerSec = gw.controlRateMaxKbps * 1024;
    this.maxPreAuthPerIp = gw.maxPreAuthPerIp;
    this.maxPreAuthSockets = gw.maxPreAuthSockets;
    this.preAuthTimeoutMs = gw.preAuthTimeoutMs;

    if (prevPingIntervalMs !== this.pingIntervalMs || prevPongTimeoutMs !== this.pongTimeoutMs) {
      for (const net of this.conns.values()) {
        for (const conn of net.values()) {
          this.clearConnHeartbeat(conn);
          this.startConnHeartbeat(conn);
        }
      }
      for (const conn of this.hanging.values()) {
        this.clearConnHeartbeat(conn);
        this.startConnHeartbeat(conn);
      }
      for (const conn of this.pausedConns.values()) {
        this.clearConnHeartbeat(conn);
        this.startConnHeartbeat(conn);
      }
    }

    const nextPeer = tuning.peer;
    const peerChanged = !this.advancedTuningLoaded || (Object.keys(DEFAULT_PEER_TUNING) as Array<keyof PeerTuningSettings>).some(
      (k) => this.peerTuning[k] !== nextPeer[k],
    );
    this.peerTuning = { ...nextPeer };
    this.advancedTuningLoaded = true;
    if (!peerChanged) return;

    for (const [networkId, net] of this.conns) {
      const first = net.values().next().value as ConnState | undefined;
      const cached = this.networkMaxPeers.get(networkId);
      const maxPeers = first?.maxPeers ?? cached?.maxPeers ?? 8;
      const peerDirectMaxRttMs = first?.peerDirectMaxRttMs ?? cached?.peerDirectMaxRttMs ?? 300;
      this.broadcast(networkId, {
        type: 'network-updated',
        networkId,
        maxPeers,
        peerDirectMaxRttMs,
        forceRelay: this.forceRelay,
        peerTuning: this.peerTuning,
      });
    }
  }

  private onUserDisabled(userId: string): void {
    this.ownerDisabledEpoch.set(userId, ++this.admissionEpoch);
    for (const [key, entry] of this.reconnecting) {
      if (entry.conn.ownerId === userId) this.finishReconnectGrace(key, true);
    }
    // 连接的 ownerId 是「网络归属者」：停用某租户即踢掉其名下全部网络的
    // 全部在线节点——收 peer-left 的对象自己也在被踢，广播没有意义，
    // 直接逐一拒绝即可（避免互踢消息穿插在 denied 之前）
    const affected = new Set<string>();
    for (const [networkId, net] of this.conns) {
      for (const conn of [...net.values()]) {
        if (conn.ownerId !== userId) continue;
        this.killConn(conn, 'account disabled');
        affected.add(networkId);
      }
    }
    for (const [, conn] of [...this.hanging]) {
      if (conn.ownerId !== userId) continue;
      this.killConn(conn, 'account disabled');
      affected.add(conn.networkId);
    }
    for (const [, conn] of [...this.pausedConns]) {
      if (conn.ownerId !== userId) continue;
      this.killConn(conn, 'account disabled');
      affected.add(conn.networkId);
    }
    // GC-fix-batch1 R5：停用即清该属主的配额快照、月度丢弃计数与待刷字节——
    // 快照留着会在重新启用后用旧值判定，pending 留着会污染后续月度门禁；
    // networkOwnerById 刻意保留：停用瞬间 rateLimiter 里可能还有未刷完的在途帧，
    // 保留让最终 flush 仍能按属主找到账目、把 pending 正确清零。
    for (const [networkId, entry] of [...this.ownerQuotaByNetwork]) {
      if (entry.ownerId !== userId) continue;
      this.ownerQuotaByNetwork.delete(networkId);
      this.monthlyQuotaDroppedByNetwork.delete(networkId);
    }
    this.pendingRelayBytesByOwner.delete(userId);
    for (const networkId of affected) void this.publishTopology(networkId);
  }

  /** 向同网其他 authorized 连接广播；excludeNodeId 为发起者 */
  private broadcast(networkId: string, message: Record<string, unknown>, excludeNodeId?: string, audience?: 'legacy' | 'continuity'): void {
    for (const conn of this.conns.get(networkId)?.values() ?? []) {
      if (excludeNodeId !== undefined && conn.nodeId === excludeNodeId) continue;
      if (audience !== undefined && (conn.continuityId !== undefined) !== (audience === 'continuity')) continue;
      sendJson(conn.ws, message);
    }
  }

  /** TopologyProvider：渲染某网络的完整拓扑快照；网络不存在返回 null */
  async renderTopology(networkId: string): Promise<NetworkTopologySnapshot | null> {
    let network: NetworkRecord | null;
    try {
      network = await this.store.getNetwork(networkId);
    } catch {
      return null;
    }
    if (network === null) return null;
    const members = await this.store.listMembers(networkId);
    const online = this.conns.get(networkId) ?? new Map<string, ConnState>();
    const rates = this.limiter.snapshotNetworkRates(networkId);

    const topologyExtension =
      this.hostedPwa?.getTopologyExtension !== undefined
        ? await this.hostedPwa.getTopologyExtension(networkId, members).catch((err) => {
            console.warn('[gateway] hosted pwa topology extension failed:', err instanceof Error ? err.message : String(err));
            return undefined;
          })
        : undefined;

    const rows: TopologyMemberRow[] = members.map((member) => {
      const conn = online.get(member.nodeId);
      const pwaFields = topologyExtension?.byNodeId.get(member.nodeId);
      return {
        nodeId: member.nodeId,
        name: member.name,
        note: member.note,
        status: member.status,
        natType: conn?.natType ?? member.natType,
        lastIp: conn?.reflexive?.ip ?? member.lastIp,
        online: conn !== undefined,
        liveRelayKbps: rates.byNodeKbps.get(member.nodeId) ?? 0,
        cumulativeRelayBytes: member.cumulativeRelayBytes,
        lastSeenAt: member.lastSeenAt,
        pluginVersion: conn?.pluginVersion ?? null,
        ...(pwaFields !== undefined ? pwaFields : {}),
      };
    });
    const links: TopologyLink[] = [];
    for (const conn of online.values()) {
      for (const [peerNodeId, report] of conn.pathReports) {
        const pk = conn.nodeId < peerNodeId ? `${networkId}|${conn.nodeId}|${peerNodeId}` : `${networkId}|${peerNodeId}|${conn.nodeId}`;
        links.push({
          srcNodeId: conn.nodeId,
          peerNodeId,
          path: report.path,
          rttMs: report.rttMs,
          liveRelayKbps: rates.byPairKbps.get(pk) ?? 0,
        });
      }
    }
    const pendingRows = rows
      .filter((row) => row.status === 'pending')
      .map((row) => ({ nodeId: row.nodeId, name: row.name, lastIp: row.lastIp }));
    return {
      network: {
        id: network.id,
        name: network.name,
        admissionMode: network.admissionMode,
        maxPeers: network.maxPeers,
      },
      summary: {
        onlineDevices: online.size,
        pendingCount: pendingRows.length,
        totalLiveRelayKbps: rates.totalKbps,
      },
      pending: pendingRows,
      members: rows,
      links,
      ...(topologyExtension !== undefined ? { pwaTunnel: topologyExtension.pwaTunnel } : {}),
    };
  }

  /** TopologyProvider：订阅快照推送；返回退订函数 */
  subscribe(networkId: string, cb: (snapshot: NetworkTopologySnapshot) => void): () => void {
    let set = this.subscribers.get(networkId);
    if (set === undefined) {
      set = new Set();
      this.subscribers.set(networkId, set);
    }
    set.add(cb);
    return () => {
      const current = this.subscribers.get(networkId);
      if (current === undefined) return;
      current.delete(cb);
      if (current.size === 0) {
        this.subscribers.delete(networkId);
        this.lastPublishedKbps.delete(networkId);
      }
    };
  }

  /** 重渲染并推送快照（同网微任务合并 + 在途单飞，防止并发风暴与乱序）；渲染失败静默 */
  private publishTopology(networkId: string): Promise<void> {
    if (this.closed) return Promise.resolve();
    const set = this.subscribers.get(networkId);
    if (set === undefined || set.size === 0) return Promise.resolve();
    const existing = this.topologyPublish.get(networkId);
    if (existing !== undefined) {
      existing.dirty = true;
      return existing.promise;
    }
    const state: { promise: Promise<void>; dirty: boolean } = {
      promise: Promise.resolve(),
      dirty: true,
    };
    state.promise = new Promise<void>((resolve) => {
      queueMicrotask(() => {
        void (async () => {
          try {
            while (!this.closed && state.dirty) {
              state.dirty = false;
              const currentSubs = this.subscribers.get(networkId);
              if (currentSubs === undefined || currentSubs.size === 0) break;
              let snapshot: NetworkTopologySnapshot | null;
              try {
                snapshot = await this.renderTopology(networkId);
              } catch {
                continue;
              }
              if (snapshot === null || this.closed) continue;
              const latestSubs = this.subscribers.get(networkId);
              if (latestSubs === undefined || latestSubs.size === 0) continue;
              for (const cb of latestSubs) {
                try {
                  cb(snapshot);
                } catch {
                  /* 单个订阅者写失败不拖累其他订阅者 */
                }
              }
            }
          } finally {
            if (this.topologyPublish.get(networkId) === state) {
              this.topologyPublish.delete(networkId);
            }
            resolve();
          }
        })();
      });
    });
    this.topologyPublish.set(networkId, state);
    return state.promise;
  }

  /** 3s 速率跳动：每网总速率与上次推送值不同才推（恒零不推） */
  private tickRates(): void {
    if (this.subscribers.size === 0) return;
    const ratesByNetwork = this.limiter.snapshotAllNetworkRates();
    for (const networkId of this.subscribers.keys()) {
      const total = this.networkLiveRelayKbps(networkId, ratesByNetwork.get(networkId) ?? 0);
      const last = this.lastPublishedKbps.get(networkId);
      if (last !== undefined && Math.abs(total - last) < 1e-9) continue;
      this.lastPublishedKbps.set(networkId, total);
      void this.publishTopology(networkId);
    }
  }

  /** 单网实时中转速率唯一取数点：所有对外速率查询与快照都经此，扩展/替换只需改这里 */
  private networkLiveRelayKbps(networkId: string, precomputedPrimaryKbps?: number): number {
    return precomputedPrimaryKbps ?? this.limiter.liveRelayKbpsByNetwork(networkId);
  }

  /** Check if a peer currently holds an authorized active WS connection. */
  isPeerOnline(networkId: string, nodeId: string): boolean {
    const conn = this.conns.get(networkId)?.get(nodeId);
    return !this.closed && conn !== undefined && conn.state === 'authorized' && conn.ws.readyState === conn.ws.OPEN;
  }

  /** Forward a `0x5A48` tunnel frame over an active peer's `/peer/v1/ws` link. */
  sendHostedFrame(networkId: string, nodeId: string, buf: Buffer): boolean {
    if (this.closed) return false;
    const conn = this.conns.get(networkId)?.get(nodeId);
    if (conn === undefined || conn.state !== 'authorized' || conn.ws.readyState !== conn.ws.OPEN) {
      return false;
    }
    conn.ws.send(buf, { binary: true }, (err) => {
      if (err && !this.closed) {
        console.warn('[gateway] hosted pwa ws send failed:', err instanceof Error ? err.message : String(err));
      }
    });
    return true;
  }

  private refreshHostedPwaWelcome(): void {
    if (this.hostedPwa === undefined || this.closed) return;
    void Promise.resolve(this.hostedPwa.getWelcomeSummary())
      .then((summary) => {
        if (!this.closed) this.cachedHostedPwaWelcome = summary;
      })
      .catch((err) => {
        if (!this.closed) {
          console.warn('[gateway] hosted pwa welcome summary refresh failed:', err instanceof Error ? err.message : String(err));
        }
      });
  }

  /** Enforce gateway monthly quota and per-network/device rate cap for PWA tunnel bytes. */
  consumeTunnelTraffic(
    networkId: string,
    nodeId: string,
    bytes: number,
    onLeaseSettled?: (ready: boolean) => void,
  ): { allowed: boolean; retryAfterMs: number; deferred?: boolean; reason?: 'quota' | 'rate' | 'unavailable' } {
    if (this.closed || bytes <= 0) return { allowed: false, retryAfterMs: 0, reason: 'unavailable' };
    const conn = this.conns.get(networkId)?.get(nodeId);
    if (conn === undefined || conn.state !== 'authorized') {
      return { allowed: false, retryAfterMs: 0, reason: 'unavailable' };
    }
    const result = this.authorizeRelayTraffic({
      conn,
      networkId,
      bytes,
      isDataFrame: true,
      scope: { networkId, nodeId, peerNodeId: '__pwa__' },
    });
    if (result.kind === 'defer_or_quota') {
      if (onLeaseSettled !== undefined && this.relayMeter?.onLeaseSettled(networkId, true, onLeaseSettled)) {
        return { allowed: false, retryAfterMs: 0, deferred: true };
      }
      this.recordMonthlyQuotaDrop(networkId);
      return { allowed: false, retryAfterMs: 0, reason: 'quota' };
    }
    if (result.kind === 'quota') return { allowed: false, retryAfterMs: 0, reason: 'quota' };
    if (result.kind === 'rate') return { allowed: false, retryAfterMs: 50, reason: 'rate' };
    if (result.kind === 'unavailable') return { allowed: false, retryAfterMs: 0, reason: 'unavailable' };
    if (!result.usedMeter) {
      this.recordPendingRelayBytes(networkId, conn.ownerId, bytes);
    }
    return { allowed: true, retryAfterMs: 0 };
  }

  /** Push `{ type: 'hosted-pwa-updated' }` to peers and refresh open SSE topology streams. */
  notifyHostedPwaUpdated(networkId?: string, nodeId?: string): void {
    if (this.closed) return;
    this.refreshHostedPwaWelcome();
    if (networkId !== undefined && nodeId !== undefined) {
      const conn = this.conns.get(networkId)?.get(nodeId);
      if (conn !== undefined && conn.state === 'authorized') {
        sendJson(conn.ws, { type: 'hosted-pwa-updated' });
      }
      void this.publishTopology(networkId);
      return;
    }
    if (networkId !== undefined) {
      this.broadcast(networkId, { type: 'hosted-pwa-updated' });
      void this.publishTopology(networkId);
      return;
    }
    for (const net of this.conns.values()) {
      for (const conn of net.values()) {
        if (conn.state === 'authorized') {
          sendJson(conn.ws, { type: 'hosted-pwa-updated' });
        }
      }
    }
    for (const subscribedNetId of this.subscribers.keys()) {
      void this.publishTopology(subscribedNetId);
    }
  }

  /** 在线设备数（authorized 连接），供网络视图与管理员用户列表 */
  getOnlineCountByNetwork(networkId: string): number {
    return this.conns.get(networkId)?.size ?? 0;
  }

  getOnlineCountByUser(userId: string): number {
    let total = 0;
    for (const net of this.conns.values()) {
      for (const conn of net.values()) {
        if (conn.ownerId === userId) total += 1;
      }
    }
    return total;
  }

  getRelayKbpsByUser(userId: string): number {
    if (this.conns.size === 0) return 0;
    const ratesByNetwork = this.limiter.snapshotAllNetworkRates();
    let total = 0;
    for (const [networkId, net] of this.conns) {
      const owned = [...net.values()].some((conn) => conn.ownerId === userId);
      if (owned) total += this.networkLiveRelayKbps(networkId, ratesByNetwork.get(networkId) ?? 0);
    }
    return total;
  }

  getTotalLiveRelayKbps(): number {
    if (this.conns.size === 0) return 0;
    const ratesByNetwork = this.limiter.snapshotAllNetworkRates();
    let total = 0;
    for (const networkId of this.conns.keys()) {
      total += this.networkLiveRelayKbps(networkId, ratesByNetwork.get(networkId) ?? 0);
    }
    return total;
  }

  /** 单遍聚合在线设备总数、全网实时中转速率与按用户分项映射，复杂度 O(C + E) */
  snapshotRuntimeStats(): RuntimeStatsSnapshot {
    const ratesByNetwork = this.limiter.snapshotAllNetworkRates();
    let totalOnlineDevices = 0;
    let totalLiveRelayKbps = 0;
    const onlineByUser = new Map<string, number>();
    const relayKbpsByUser = new Map<string, number>();
    for (const [networkId, net] of this.conns) {
      const networkRate = this.networkLiveRelayKbps(networkId, ratesByNetwork.get(networkId) ?? 0);
      totalLiveRelayKbps += networkRate;
      let firstOwner: string | null = null;
      let ownersForNet: Set<string> | null = null;
      for (const conn of net.values()) {
        totalOnlineDevices += 1;
        onlineByUser.set(conn.ownerId, (onlineByUser.get(conn.ownerId) ?? 0) + 1);
        if (firstOwner === null) {
          firstOwner = conn.ownerId;
        } else if (firstOwner !== conn.ownerId) {
          if (ownersForNet === null) ownersForNet = new Set([firstOwner]);
          ownersForNet.add(conn.ownerId);
        }
      }
      if (networkRate > 0) {
        if (ownersForNet !== null) {
          for (const ownerId of ownersForNet) {
            relayKbpsByUser.set(ownerId, (relayKbpsByUser.get(ownerId) ?? 0) + networkRate);
          }
        } else if (firstOwner !== null) {
          relayKbpsByUser.set(firstOwner, (relayKbpsByUser.get(firstOwner) ?? 0) + networkRate);
        }
      }
    }
    return { totalOnlineDevices, totalLiveRelayKbps, onlineByUser, relayKbpsByUser };
  }

  /**
   * 触发一次刷盘（内部定时器、手动调用与未来关停补刷共用同一入口）。
   * PC-19 fix1 意图合并：空闲即开一轮；已有在途轮时全部重叠意图合并为至多
   * 一个尾轮（共享同一个 promise），绝不并发写库、不为每次调用排独立任务。
   * 每个调用方观察自己所属轮的完成/失败：开轮者得该轮结果，合并者共享尾轮
   * 结果（尾轮快照在开跑时取，覆盖登记前后到达的累计）。任何一轮失败只回给
   * 所属调用方，不毒化状态机（下一轮照常），也没有后台自动重试——失败批次
   * 原样保留待下一个正常入口。
   */
  flushTelemetry(): Promise<void> {
    if (this.flushInFlight !== null) {
      this.flushQueued = true;
      return this.flushInFlight;
    }
    const run = (async () => {
      try {
        do {
          this.flushQueued = false;
          await this.doFlushTelemetry();
        } while (this.flushQueued);
      } finally {
        this.flushInFlight = null;
        this.flushQueued = false;
      }
    })();
    this.flushInFlight = run;
    return run;
  }

  /** 单轮刷盘：取稳定批次快照（限速字节 + NAT 变更合并）→ 写库 → 成功才确认该批 */
  private async doFlushTelemetry(): Promise<void> {
    const byteBatch = this.limiter.snapshotAllPending();
    // NAT record 不可变（新观测永远换新对象，见 applyNatObservation）：快照持有
    // record 引用即观测身份，写库在途的新观测不影响本批内容
    const natBatch = [...this.pendingNat];
    const updates = new Map<string, TelemetryUpdate>();
    for (const item of byteBatch) {
      updates.set(connKey(item.networkId, item.nodeId), {
        networkId: item.networkId,
        nodeId: item.nodeId,
        relayBytesDelta: item.bytes,
        ...(this.relayMeter !== undefined ? { relayBytesSettledSeparately: true } : {}),
      });
    }
    for (const [, record] of natBatch) {
      const key = connKey(record.networkId, record.nodeId);
      const existing = updates.get(key) ?? { networkId: record.networkId, nodeId: record.nodeId };
      if (record.natType !== undefined) existing.natType = record.natType;
      if (record.lastIp !== undefined) existing.lastIp = record.lastIp;
      updates.set(key, existing);
    }
    if (updates.size === 0) return;
    const list = [...updates.values()];
    const seenAt = new Date(this.now()).toISOString();
    for (const update of list) {
      update.lastSeenAt = seenAt; // 只要这次有变更就顺手记 lastSeenAt
    }
    await this.store.flushMemberTelemetry(list);
    // DB 成功才确认该批：扣减快照字节；NAT 条目仅当仍是快照那份 record（引用
    // 相等）时摘除——在途新观测是新对象，保留待下轮。失败时确认整体不发生，
    // 待写累计原样保留待下轮。
    this.limiter.confirmFlushed(byteBatch);
    for (const [key, record] of natBatch) {
      if (this.pendingNat.get(key) === record) this.pendingNat.delete(key);
    }
    // GC-3 / GC-fix-batch1 R5：落库成功后（提交序号 +1）按属主对账——
    // 1) 无条件扣减未刷盘计数：属主经 networkOwnerById 找（快照缺失的冷缓存网络
    //    也必须扣），减到 <=0 删键，防 Map 泄漏与负值漂移；
    // 2) 推进配额快照 dbUsedBytes：同属主全部已缓存网络共享月度配额，一起推进；
    //    仅 entry.seqBeforeRead < flushSeq 时叠加（快照读取早于本批提交才算「旧值
    //    + 本批增量」，防止与异步加载交错时重复叠加），推进后序号同步前移。
    const flushSeq = ++this.committedFlushSeq;
    const confirmedByNetwork = new Map<string, number>();
    for (const item of byteBatch) {
      confirmedByNetwork.set(item.networkId, (confirmedByNetwork.get(item.networkId) ?? 0) + item.bytes);
    }
    const confirmedByOwner = new Map<string, number>();
    for (const [networkId, bytes] of confirmedByNetwork) {
      const ownerId = this.networkOwnerById.get(networkId) ?? this.ownerQuotaByNetwork.get(networkId)?.ownerId;
      if (ownerId === undefined) continue; // 网络/属主均已消失：字节已落库，无内存状态可对账
      confirmedByOwner.set(ownerId, (confirmedByOwner.get(ownerId) ?? 0) + bytes);
    }
    for (const [ownerId, delta] of confirmedByOwner) {
      const pending = this.pendingRelayBytesByOwner.get(ownerId);
      if (pending === undefined) continue; // 已被清掉（如属主停用）：不得减成负值
      const next = pending - delta;
      if (next > 0) this.pendingRelayBytesByOwner.set(ownerId, next);
      else this.pendingRelayBytesByOwner.delete(ownerId);
    }
    const yearMonth = seenAt.slice(0, 7);
    for (const entry of this.ownerQuotaByNetwork.values()) {
      const delta = confirmedByOwner.get(entry.ownerId);
      if (delta === undefined) continue;
      if (entry.yearMonth !== yearMonth) continue; // 跨月旧快照：作废重拉时不叠加
      if (entry.seqBeforeRead >= flushSeq) continue; // 读取晚于本批提交：db 值已含本批
      entry.dbUsedBytes += delta;
      entry.seqBeforeRead = flushSeq;
    }
  }
}
