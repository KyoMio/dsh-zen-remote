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
import type { Socket as DgramSocket } from 'node:dgram';
import type { PeerIdentityKeyPair } from './crypto.js';
import type { PeerNatType } from './punch.js';
import type { PeerVersionSyncEvaluation } from './version-sync.js';
import type { PeerRevokedNotice } from '../state-store.js';
import type { RelayPool } from '../relay-pool.js';
import type { RelayEdgeProbe } from './edge-relay.js';
import { type HostedPwaGuidance } from '../hosted-pwa/guidance.js';
import type { NetworkInterfacesDict } from '../network-interfaces.js';
export type PeerGatewayState = 'unconfigured' | 'connecting' | 'pending-approval' | 'authorized' | 'mismatch' | 'paused' | 'revoked' | 'incompatible' | 'offline';
export type PeerMemberState = 'eligible' | 'identity-mismatch' | 'disabled';
export type PeerMemberPath = 'lan' | 'p2p' | 'relay' | 'blocked' | 'none';
export type PeerDirectDemoteReason = 'rtt-cap' | 'path-lost' | 'peer-relay';
export interface PeerEnginePeerStatus {
    nodeId: string;
    name: string;
    state: PeerMemberState;
    path: PeerMemberPath;
    rttMs: number | null;
    mounted: boolean;
    directRttMs: number | null;
    directDemoted: boolean;
    directDemoteReason: PeerDirectDemoteReason | null;
    pluginVersion: string | null;
}
export interface PeerEngineStatus {
    nodeId: string;
    gatewayState: PeerGatewayState;
    deniedReason?: string | null;
    pauseReason?: 'member' | 'quota' | null;
    relayQuotaExhausted?: boolean;
    revokedNotice?: PeerRevokedNotice | null;
    networkId: string | null;
    maxPeers: number | null;
    natType: PeerNatType | null;
    peers: PeerEnginePeerStatus[];
    directCapMs: number;
    directCapSource: 'gateway' | 'default';
    forceRelay: boolean;
    relayRoute: string | null;
    preferredRelayId?: string | null;
    relayEdgeProbes?: readonly RelayEdgeProbe[];
    peerTuning: PeerTuningConfig;
    versionSync: PeerVersionSyncEvaluation;
}
export interface PeerEnginePunchTimings {
    punchIntervalMs?: number;
    punchRounds?: number;
    punchWindowMs?: number;
    reprobeIntervalMs?: number;
    reprobeInitialDelaysMs?: readonly [number, number];
    keepAliveMs?: number;
    keepAliveLostFrames?: number;
    fastConfirmDelayMs?: number;
    pingRetryDelayMs?: number;
    enableIpv6?: boolean;
}
export interface PeerEngineOptions {
    stateFile: string;
    identity: Pick<PeerIdentityKeyPair, 'publicKeyHex' | 'privateKeyHex' | 'nodeId'>;
    relayPool: RelayPool;
    relayHandler: () => ((req: import('node:http').IncomingMessage, res: import('node:http').ServerResponse) => Promise<void>) | undefined;
    relaySecret: () => string;
    serverName: () => string;
    udpSocket?: DgramSocket;
    udpProbe?: {
        primaryPort: number;
        altPort?: number;
    } | null;
    punch?: PeerEnginePunchTimings;
    pathReportMs?: number;
    stunProbeTimeoutMs?: number;
    leaveTimeoutMs?: number;
    wsReconnectBaseMs?: number;
    wsReconnectMaxMs?: number;
    wsAuthTimeoutMs?: number;
    fetchImpl?: typeof fetch;
    clock?: {
        now(): number;
        setTimeout(fn: () => void, ms: number): unknown;
        clearTimeout(handle: unknown): void;
    };
    log?: (line: string) => void;
    debug?: (line: string) => void;
    /** 测试注入的网卡读取器——生产不传，默认走 safeNetworkInterfaces()。 */
    networkInterfaces?: () => NetworkInterfacesDict;
    /** 直连 RTT 上限（ms）的测试注入通道——生产不接：上限的唯一来源是网关
     *  下发（welcome / network-updated 落 `peerNetwork.peerDirectMaxRttMsFromGateway`）。
     *  解析序 `capFromGateway ?? options.directMaxRttMs?.() ?? 300`；每次样本
     *  现场调用，非法值（非整数、负数、>10000）按 300。上限大于 0 时
     *  onDirectReady 不再立即切 UDP，等保活样本连续达标才升直连；已直连的
     *  会话在「当前样本与 EWMA 双双超限」时才降级回中转；0 = 不限制（保留
     *  旧行为）。 */
    directMaxRttMs?: () => number;
    pluginVersion?: () => string;
    recommendedGatewayVersion?: () => string;
    relayHandlerWaitMs?: number;
    /** When set, restricts multi-edge relay probing and routing strictly to the matching official gateway origin. */
    edgeRelayOrigin?: string | null;
    onHostedFrame?: (bytes: Buffer) => void;
    onHostedReceiveReady?: (edge: {
        origin: string;
        generation: number;
    }) => void;
    onHostedGuidance?: (guidance: HostedPwaGuidance | null) => void;
    onHostedUpdated?: () => void;
    onLeave?: () => void;
    onTelemetryError?: (ev: {
        subsystem: 'peer_ws' | 'peer_punch' | 'peer_relay';
        errorCode: 'key_mismatch' | 'ws_handshake_failed' | 'ws_keepalive_timeout' | 'ws_denied' | 'version_incompatible' | 'punch_timeout' | 'quota_exceeded';
    }) => void;
}
export interface PeerEngineLeaveResult {
    ok: true;
    gatewaySynced: boolean;
}
export interface PeerOfflineRecord {
    nodeId: string;
    name: string;
}
export interface PeerEngine {
    joinNetwork(inviteUri: string, joinPermit?: string, options?: {
        preferredRelayId?: string | null;
    }): Promise<{
        ok: true;
    } | {
        ok: false;
        code: string;
    }>;
    pairingIdentity(): {
        publicKeyHex: string;
        deviceName: string;
    };
    resumeFromState(): boolean;
    leaveNetwork(): Promise<PeerEngineLeaveResult>;
    dismissRevokedNotice(): void;
    setNodeDisabled(nodeId: string, disabled: boolean): void;
    setPreferredRelay?(relayId: string | null): void;
    trustPeer(nodeId: string): boolean;
    announceSelfName(name: string): void;
    reprobePunch(): void;
    refreshMounts(): void;
    sendHostedFrame?(bytes: Uint8Array): boolean;
    hostedContext?(): {
        gatewayOrigin: string | null;
        networkId: string | null;
        relayId: string | null;
        generation: number | undefined;
    };
    offlinePeers?(): readonly PeerOfflineRecord[];
    status(): PeerEngineStatus;
    stop(): void;
}
export interface PeerTuningConfig {
    p2pWindowMax: number;
    p2pWindowInitial: number;
    p2pWindowMin: number;
    lanWindowMax: number;
    relayWindowMax: number;
    relayWindowInitial: number;
    sackCoalesceFrames: number;
    directStallSuspectMs: number;
    relayHoldBaseMs: number;
    relayHoldMaxMs: number;
    directPromoteStreak: number;
    directPromoteRatio: number;
    wsReorderGraceMs: number;
}
export declare const DEFAULT_PEER_TUNING: Readonly<PeerTuningConfig>;
export declare const parsePeerTuning: (raw: unknown) => PeerTuningConfig;
export interface ArqTransportProfile {
    windowSize: number;
    initialWindowSize?: number;
    minWindowSize?: number;
    rtoMs: number;
    rtoMaxMs?: number;
    pacing?: boolean;
    reliableTransport?: boolean;
}
export declare const arqProfileForPath: (mode: "lan" | "p2p" | "relay", smoothedRttMs: number | null, tuning?: PeerTuningConfig) => ArqTransportProfile;
export declare function createPeerEngine(options: PeerEngineOptions): PeerEngine;
//# sourceMappingURL=engine.d.ts.map