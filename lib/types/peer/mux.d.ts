/**
 * PeerMux — 虚拟 HTTP-over-E2EE 多路复用（PG-8，tasks/peer-gateway/PG-8.md）。
 * 每个 engine 一个 {@link PeerMux}：对每个对端在**一套** ARQ 会话上跑多条
 * 双向流，并把普通 `fetch(url, init)` 的两端适配上去，让原生 `RelayClient`
 * 把远端 peer 的 `relayHandler` 当作一个 HTTP 源站访问。
 *
 * 路径无关（本模块的承重墙）：每个帧都从 `PeerArqSession` 的唯一 `sendFrame`
 * 接缝发出，而该接缝在**每次（重）发送时**读取会话的当前路径：
 *
 *   - `udp` — 打洞层的 `frameSenderFor`（帧用打洞握手的密码器封口；对端的
 *     punch 用同一套密码器开封后把明文交给 mux）；
 *   - `ws`  — mux 用「网关中转握手」的密码器自己封口，网关按 28B 明文头路由、
 *     永远看不到载荷明文。
 *
 * 1000ms 打洞失败（或之后的 `onDirectLost`）把路径切到 `ws`；UDP 随后打通时
 * 路径切回，在途 ARQ 分片直接沿新物理路径重传——流毫无察觉。物理路径重建、
 * 新握手尚未完成的瞬态里，底层发送可能未就绪：这里**捕获并丢弃该次发送**，
 * 由 ARQ 重传定时器在路径恢复后自动补发，绝不让同步抛错崩掉流。
 *
 * 网关中转握手沿用 UDP 路径的同一套已签名 `zr-peer-hs-v2` hello/ack JSON，
 * 外面套 28B 路由头（`HELLO`，streamId 0，明文载荷）让网关能路由而无需解密。
 * DATA/SACK/ACK/RST/PING/PONG 永远走密封载荷——`(HELLO, streamId 0)` 形态因此
 * 无歧义。载荷不足 44B（网关中转的最小帧）时补零，接收侧剥掉。
 *
 * 流内协议（一条 ARQ 流内）：
 *
 *     发起方 → 应答方   分片 0：`{"t":"req","m":method,"p":path,"h":{…}}`
 *                       分片 1+：请求体原始字节，FIN 结束
 *     应答方 → 发起方   分片 0：`{"t":"res","s":status,"st":statusText,"h":{…}}`
 *                       分片 1+：响应体原始字节，FIN 结束
 *     任意一侧 RST 即中止该流（对端 req/res 被销毁）
 *
 * 两端都可能发起 fetch：nodeId 字典序较小的一方分配奇数 streamId，较大一方
 * 分配偶数，永不冲突。双向 FIN 或 RST 之后流表条目立即清理，不长期驻留。
 */
import { ServerResponse } from 'node:http';
import type { IncomingMessage } from 'node:http';
import type { ArqTelemetry } from './arq.js';
import type { PeerIdentityKeyPair } from './crypto.js';
import type { PunchFrameSender } from './punch.js';
import type { PeerFrameHeader } from './wire.js';
export type PeerPath = 'none' | 'udp' | 'ws';
export interface PeerMuxOptions {
    networkId: string;
    identity: PeerIdentityKeyPair;
    sendGatewayBinary: ((bytes: Uint8Array) => string | null | void) | null;
    relayHandler: () => ((req: IncomingMessage, res: ServerResponse) => Promise<void>) | undefined;
    relaySecret: () => string;
    clock?: MuxClock;
    onPathChanged?: (nodeId: string, path: PeerPath) => void;
    onPeerRelayDemoted?: (nodeId: string) => void;
    directPromoteGraceMs?: number | (() => number);
    onDirectStalled?: (nodeId: string) => void;
    stallSuspectMs?: number;
    relayHandlerWaitMs?: number;
    gatewayMaxRelayFrameBytes?: number;
    log?: (line: string) => void;
    debug?: (line: string) => void;
}
export interface MuxClock {
    now(): number;
    setTimeout(fn: () => void, ms: number): unknown;
    clearTimeout(handle: unknown): void;
}
export declare class PeerMux {
    private readonly options;
    private readonly clock;
    private readonly sessions;
    private readonly nextStreamIds;
    private closed;
    private readonly createdAt;
    private wsReorderGraceMs;
    private sackCoalesceFrames;
    private stallSuspectMs;
    private gatewayMaxRelayFrameBytes;
    constructor(options: PeerMuxOptions);
    setGatewayMaxRelayFrameBytes(maxBytes: number): void;
    ensureSession(nodeId: string, peerPublicKeyHex: string, peerName: string): void;
    setPeerName(nodeId: string, peerName: string): void;
    setPeerTransportProfile(nodeId: string, profile: {
        windowSize?: number;
        initialWindowSize?: number;
        minWindowSize?: number;
        rtoMs?: number;
        rtoMaxMs?: number;
        sackCoalesceFrames?: number;
        stallSuspectMs?: number;
        pacing?: boolean;
        reliableTransport?: boolean;
    }): void;
    setPeerTuning(tuning: {
        wsReorderGraceMs?: number;
        sackCoalesceFrames?: number;
        stallSuspectMs?: number;
    }): void;
    private teardownSession;
    dropSession(nodeId: string): void;
    resetSession(nodeId: string): void;
    hasSession(nodeId: string): boolean;
    sessionPath(nodeId: string): PeerPath;
    hasActiveTraffic(nodeId: string): boolean;
    sessionIds(): string[];
    /**
     * Aggregate rolling-window data-plane telemetry over the sessions riding
     * the gateway WS relay path. Returns null until a relay session has sampled
     * traffic, so callers never report an empty sample as healthy.
     */
    collectRelayArqTelemetry(line?: string): ArqTelemetry | null;
    /** Forget rolling-window ARQ samples belonging to one transport line. */
    forgetRelayArqTelemetry(line: string): void;
    close(): void;
    /**
     * 打洞窗口过期（或直连路径事后失效）：把 WS 中转路径备好——还没有中转
     * 密码器就现在跑网关中转握手；已有则直接把路径落在 `ws`。
     */
    enableRelayPath(nodeId: string): void;
    setDirectPath(nodeId: string, sender: PunchFrameSender): void;
    /**
     * 直连路径死亡（keepalive 掉线）：帧改走网关 WS 中转。
     * `sendDemoteBeacon`（默认 true）：已有 WS 密码器时，无论是否有在途分片，
     * 立即经 WS 发一帧密封 `PING(streamId=0)`，让对端 0ms 同步降级（旧版忽略 streamId 0）。
     */
    setRelayPath(nodeId: string, sendDemoteBeacon?: boolean): void;
    handleOpenedFrame(header: PeerFrameHeader, plaintext: Uint8Array): void;
    handleGatewayFrame(bytes: Uint8Array): void;
    relayRouteChanged(nodeId: string): void;
    /**
     * 出站虚拟 HTTP 适配：绑定一个对端的原生 `fetch(url, init)`。应答带
     * `ReadableStream` 体；`init.signal` 中止会对远端流发 RST。
     */
    createFetchForPeer(nodeId: string): typeof fetch;
    /** Pipeline into a bounded byte budget; await capacity, never each frame's RTT. */
    private writeArq;
    /**
     * ARQ 的 sendFrame 接缝：发送时读取当前路径。UDP → punch 层封口；WS →
     * mux 用中转握手密码器封口经网关发出；两者都未就绪 → 抛错（上层捕获丢弃）。
     */
    private dispatchFrame;
    private sendEncryptedWsFrame;
    private syncSessionChunkSize;
    private sendWsMtuProbe;
    private onArqStallSuspected;
    private beginHello;
    private clearHelloTimer;
    private sendHelloEnvelope;
    private sendHelloAckEnvelope;
    private sendEnvelope;
    private handleEnvelope;
    private integratePeerEphemeral;
    /** ARQ 顺序送达的一个入站分片（0 = 元数据，1+ = 体，fin = 结束）。 */
    private onStreamData;
    private onFragment;
    private abortStream;
    private resetStream;
    private openInbound;
    private materializeInboundRequest;
    private parseCapture;
    private finishResponse;
}
export interface VirtualFetchInit {
    method?: string;
    headers?: HeadersInit;
    body?: BodyInit | null;
    signal?: AbortSignal | null;
}
//# sourceMappingURL=mux.d.ts.map