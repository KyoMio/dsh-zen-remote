// 跨层共享的网关运行时契约与拓扑快照类型定义。
// 位于中立基础层（shared/），供 http/、peer-hub/、pwa-tunnel/ 与 server.ts 单向引用，
// 避免实时通信与启动装配层反向依赖 HTTP 鉴权模块。
import type { GatewayIceServer } from '../config.js';
import type {
  PwaTunnelMode,
  PwaTunnelReason,
  PwaTunnelStatus,
  PwaTunnelTlsMode,
} from '../pwa-tunnel/domain.js';
import type { AdvancedTuningSettings } from '../store/advanced-tuning.js';
import type {
  AdmissionMode,
  MemberStatus,
  NatType,
  SystemSettings,
} from '../store/types.js';

/** 只读运行态元信息：main.ts 组装网关时注入，/admin/runtime 展示与告警用 */
export interface GatewayRuntimeMeta {
  /** HTTP 主端口（配置值；port=0 内核分配时以 GatewayInstance.port 为准） */
  listenPort: number;
  /** UDP STUN 主端口（实际绑定值） */
  udpPort: number;
  /** UDP 辅助探测端口；0 = 已关闭 */
  udpAltPort: number;
  storageDriver: 'sqlite' | 'postgres';
  /** 主密钥来源：env ZR_GATEWAY_SECRET 派生或 master.key 文件 */
  secretSource: 'env' | 'file';
  /** 启动环境变量的对外地址（settings 未配 publicUrl 时的回退） */
  publicUrlFromEnv?: string;
  /** Optional live UDP STUN drop & reply counters for gateway diagnostics. */
  getUdpStunStats?: () => import('../peer-hub/udp-stun.js').UdpStunStats;
}

export interface ApiServerConfig {
  /** 对外可达基础 URL（缺省时 joinUri 的 host 取请求 Host 头）；逐请求热读 settings.publicUrl 覆盖 */
  publicUrl: string | undefined;
  /** 只读运行态元信息；缺省时 /admin/runtime 按保守值呈现 */
  runtimeMeta?: GatewayRuntimeMeta;
  /** Optional public STUN hostname/IP fallback when consoleHost is null */
  publicStunHost?: string;
  /** Optional static ICE/TURN server entries for hosted PWA assignments */
  iceServers?: readonly GatewayIceServer[];
}

/** 单遍运行时快照：全网在线设备总数、总实时中转速率以及按用户聚合表 */
export interface RuntimeStatsSnapshot {
  totalOnlineDevices: number;
  totalLiveRelayKbps: number;
  onlineByUser: Map<string, number>;
  relayKbpsByUser: Map<string, number>;
}

/** 运行时注入：WS 在线表与实时中继速率的查询口；缺省全 0 */
export interface GatewayRuntimeStats {
  getOnlineCountByNetwork(networkId: string): number;
  getOnlineCountByUser(userId: string): number;
  getRelayKbpsByUser(userId: string): number;
  snapshotRuntimeStats?(): RuntimeStatsSnapshot;
}

export const NOOP_RUNTIME_STATS: GatewayRuntimeStats = {
  getOnlineCountByNetwork: () => 0,
  getOnlineCountByUser: () => 0,
  getRelayKbpsByUser: () => 0,
  snapshotRuntimeStats: () => ({
    totalOnlineDevices: 0,
    totalLiveRelayKbps: 0,
    onlineByUser: new Map(),
    relayKbpsByUser: new Map(),
  }),
};

/** 成员五态操作（含 DELETE 彻底移除与 PATCH 改名）后的事件，供实时层通知 WS 与 SSE */
export interface MemberChangedEvent {
  networkId: string;
  nodeId: string;
  action: 'approve' | 'reject' | 'pause' | 'resume' | 'repin' | 'remove' | 'rename';
  /** 迁移后的成员状态；remove（行已删除）记为 revoked */
  status: MemberStatus;
  /** action === 'rename' 时的新显示名 */
  name?: string | null;
}

/** 网关生命周期钩子：HTTP 侧状态变更后通知实时层；钩子抛错不回滚 HTTP 操作 */
export interface GatewayHooks {
  onMemberChanged?: (event: MemberChangedEvent) => void | Promise<void>;
  onNetworkDeleted?: (networkId: string) => void | Promise<void>;
  /** 网络 PATCH（maxPeers / peerDirectMaxRttMs）持久化成功后直传新值给 hub */
  onNetworkUpdated?: (networkId: string, maxPeers: number, peerDirectMaxRttMs: number) => void | Promise<void>;
  onSettingsChanged?: (settings: SystemSettings) => void | Promise<void>;
  onForceRelayChanged?: (forceRelay: boolean) => void | Promise<void>;
  onAdvancedTuningChanged?: (tuning: AdvancedTuningSettings) => void | Promise<void>;
  onUserDisabled?: (userId: string) => void | Promise<void>;
  /** 配额变化（默认组创建/切换/更新）后通知实时层；userId 缺省 = 全量失效 */
  onQuotaChanged?: (userId?: string) => void | Promise<void>;
  /** 用户删除后通知实时层断开其全部在线节点 */
  onUserDeleted?: (userId: string) => void | Promise<void>;
  /** Notify online peers and topology subscribers after PWA tunnel or subdomain changes */
  onHostedPwaUpdated?: (networkId?: string, nodeId?: string) => void | Promise<void>;
}

/** 一对节点间的路径观测 + 该节点对的实时中转速率 */
export interface TopologyLink {
  srcNodeId: string;
  peerNodeId: string;
  /** 节点自报路径（'lan' / 'p2p' / 'relay' / 'blocked'，含本机身份阻断），原样透传给控制台 */
  path: string;
  /** 实测往返延迟；null = 未知（中继/阻断路径没有测速协议，未知与实测 0 是两种观测） */
  rttMs: number | null;
  liveRelayKbps: number;
}

/** 拓扑页的成员行：库中五态 + 内存在线状态合并视图 */
export interface TopologyMemberRow {
  nodeId: string;
  name: string | null;
  /** 归属者给设备写的备注（控制台设备列表展示） */
  note: string | null;
  status: MemberStatus;
  /** 在线（WS 已认证入网）优先取内存 natType/lastIp，离线回落库值 */
  natType: NatType;
  lastIp: string | null;
  online: boolean;
  /** 该成员作为发送方的实时中转速率 */
  liveRelayKbps: number;
  cumulativeRelayBytes: number;
  /** 最后一次遥测/入网落库时间；从未上报过为 null（控制台显示「刚刚」） */
  lastSeenAt: string | null;
  /** 在线节点上报的插件语义版本号；离线或旧客户端为 null */
  pluginVersion: string | null;
  pwaRouteId?: string;
  pwaSubdomain?: string | null;
  pwaFqdn?: string | null;
  pwaUrl?: string | null;
}

export interface TopologyPwaTunnelSummary {
  mode: PwaTunnelMode;
  status: PwaTunnelStatus;
  reason: PwaTunnelReason;
  tlsMode: PwaTunnelTlsMode;
  baseDomain: string | null;
  suggestedBaseDomain: string | null;
  consoleHost: string | null;
  publicPort: number | null;
  allowUserSubdomain: boolean;
  tutorialUrl: string;
}

/** GET /networks/:id/topology 与 SSE 共用的完整快照 */
export interface NetworkTopologySnapshot {
  network: { id: string; name: string; admissionMode: AdmissionMode; maxPeers: number };
  summary: { onlineDevices: number; pendingCount: number; totalLiveRelayKbps: number };
  pending: Array<{ nodeId: string; name: string | null; lastIp: string | null }>;
  members: TopologyMemberRow[];
  links: TopologyLink[];
  pwaTunnel?: TopologyPwaTunnelSummary;
}

/** 拓扑数据的窄接口：ws-hub 实现，routes-topology 只依赖这里 */
export interface TopologyProvider {
  renderTopology(networkId: string): Promise<NetworkTopologySnapshot | null>;
  /** 订阅某网络的快照推送（SSE）；返回退订函数。回调抛错由订阅方自行兜住 */
  subscribe(networkId: string, cb: (snapshot: NetworkTopologySnapshot) => void): () => void;
}
