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
import { randomBytes } from 'node:crypto';
import { ServerResponse } from 'node:http';
import { Readable, Writable } from 'node:stream';
import { ARQ_CHUNK_MAX_BYTES, ARQ_WS_CHUNK_MAX_BYTES, PeerArqSession, STREAM_HEADER_BYTES } from './arq.js';
import { buildPeerHandshakeEnvelope, derivePeerSessionCiphers, generateEphemeralX25519, parsePeerHandshakeEnvelope, verifySelfCertifyingNodeId, } from './crypto.js';
import { decodeFrameHeader, encodeFrameHeader, packEncryptedFrame, PEER_AEAD_TAG_BYTES, PEER_FRAME_MAGIC, PEER_FRAME_VERSION, PEER_HEADER_BYTES, PEER_MAX_FRAME_BYTES, PEER_MAX_PLAINTEXT_BYTES, PEER_WS_MAX_FRAME_BYTES, PeerFrameType, unpackEncryptedFrame, } from './wire.js';
const NODE_ID_PATTERN = /^[0-9a-f]{8}$/;
const ENVELOPE_TTL_MS = 300_000;
const GATEWAY_MIN_FRAME_BYTES = 44;
const HELLO_RETRY_MS = 400;
const HELLO_RETRY_MAX = 6;
const AUTO_HELLO_COOLDOWN_MS = 2_000;
const DEFAULT_DIRECT_PROMOTE_GRACE_MS = 400;
const WS_REORDER_GRACE_MS = 2_000;
const DIRECT_STALL_COOLDOWN_MS = 10_000;
const DEFAULT_STALL_SUSPECT_MS = 3_500;
const RELAY_HANDLER_POLL_MS = 50;
const BODY_HIGH_WATER_BYTES = 512 * 1024;
const ADMISSION_CHUNK_BYTES = 64 * 1024;
const MAX_META_BYTES = 65_536;
const WS_MTU_MAGIC = Buffer.from('ZRMT', 'ascii');
const realClock = {
    now: () => Date.now(),
    setTimeout: (fn, ms) => setTimeout(fn, ms),
    clearTimeout: (handle) => clearTimeout(handle),
};
export class PeerMux {
    options;
    clock;
    sessions = new Map();
    nextStreamIds = new Map();
    closed = false;
    createdAt;
    wsReorderGraceMs = WS_REORDER_GRACE_MS;
    sackCoalesceFrames = 8;
    stallSuspectMs;
    gatewayMaxRelayFrameBytes;
    constructor(options) {
        this.options = options;
        this.clock = options.clock ?? realClock;
        this.createdAt = this.clock.now();
        this.stallSuspectMs = options.stallSuspectMs ?? DEFAULT_STALL_SUSPECT_MS;
        this.gatewayMaxRelayFrameBytes = clampRelayFrameBytes(options.gatewayMaxRelayFrameBytes);
    }
    setGatewayMaxRelayFrameBytes(maxBytes) {
        if (this.closed)
            return;
        const next = clampRelayFrameBytes(maxBytes);
        if (next === this.gatewayMaxRelayFrameBytes)
            return;
        this.gatewayMaxRelayFrameBytes = next;
        for (const session of this.sessions.values()) {
            if (session.closed)
                continue;
            this.syncSessionChunkSize(session);
            if (session.ciphers !== null && session.path === 'ws' && next > PEER_MAX_FRAME_BYTES) {
                this.sendWsMtuProbe(session, PeerFrameType.PING);
            }
        }
    }
    ensureSession(nodeId, peerPublicKeyHex, peerName) {
        const id = nodeId.toLowerCase();
        if (this.closed)
            return;
        if (this.sessions.has(id))
            return;
        if (!NODE_ID_PATTERN.test(id))
            throw new TypeError('nodeId must be 8 hex characters');
        if (!verifySelfCertifyingNodeId(id, peerPublicKeyHex)) {
            throw new TypeError('peerNodeId is not the self-certifying hash of peerPublicKeyHex');
        }
        const session = {
            nodeId: id,
            peerPublicKeyHex,
            peerName,
            path: 'none',
            ciphers: null,
            myEph: null,
            nonce: null,
            peerEphPubHex: null,
            seq: 0n,
            envelopeSeq: 0n,
            lastInboundWsSeq: -1n,
            wsSeqAtDirectPromote: -1n,
            directPromotedAt: -Infinity,
            peerConfirmedDirect: false,
            firstDirectRxAt: null,
            lastDirectRxAt: null,
            lastStallReportAt: null,
            handlerWaitTimers: new Set(),
            arq: new PeerArqSession({
                sendFrame: (frameType, streamId, payload, ack) => this.dispatchFrame(session, frameType, streamId, payload, ack),
                onStreamData: (streamId, chunk, final) => this.onStreamData(session, streamId, chunk, final),
                clock: this.clock,
                chunkSize: ARQ_CHUNK_MAX_BYTES,
                maxChunkSize: ARQ_WS_CHUNK_MAX_BYTES,
                maxStreamBytes: 4 * 1024 * 1024,
                maxSessionBytes: 16 * 1024 * 1024,
                sackCoalesceFrames: this.sackCoalesceFrames,
                sackCoalesceMs: 2,
                stallSuspectMs: this.stallSuspectMs,
                onStallSuspected: () => this.onArqStallSuspected(session),
                onAdmissionClosed: error => this.options.log?.(`mux: ${session.nodeId}: ${error.message}`),
                onStreamClosed: (streamId, error) => {
                    const stream = session.streams.get(streamId);
                    if (!stream)
                        return;
                    stream.removeAbortListener?.();
                    stream.removeAbortListener = null;
                    if (error)
                        this.abortStream(session, stream, error);
                    else
                        session.streams.delete(streamId);
                },
            }),
            punchSender: null,
            streams: new Map(),
            nextStreamId: this.nextStreamIds.get(id) ?? (id < this.options.identity.nodeId ? 1 : 2),
            helloTimer: null,
            helloTries: 0,
            helloSentAt: null,
            lastRelayHsRttMs: null,
            lastAutoHelloAt: -AUTO_HELLO_COOLDOWN_MS,
            relayRequested: false,
            peerWsMaxFrameBytes: PEER_MAX_FRAME_BYTES,
            wsMaxFrameBytes: PEER_MAX_FRAME_BYTES,
            closed: false,
        };
        this.sessions.set(id, session);
    }
    setPeerName(nodeId, peerName) {
        const session = this.sessions.get(nodeId.toLowerCase());
        if (session && peerName.trim() !== '')
            session.peerName = peerName.trim();
    }
    setPeerTransportProfile(nodeId, profile) {
        const session = this.sessions.get(nodeId.toLowerCase());
        if (!session || session.closed || this.closed)
            return;
        session.arq.setTransportProfile(profile);
        if (session.path === 'ws' && session.lastRelayHsRttMs !== null) {
            session.arq.seedRtt(session.lastRelayHsRttMs);
        }
    }
    setPeerTuning(tuning) {
        if (this.closed)
            return;
        if (typeof tuning.wsReorderGraceMs === 'number' && Number.isInteger(tuning.wsReorderGraceMs)) {
            this.wsReorderGraceMs = Math.min(10_000, Math.max(500, tuning.wsReorderGraceMs));
        }
        if (typeof tuning.sackCoalesceFrames === 'number' && Number.isInteger(tuning.sackCoalesceFrames)) {
            this.sackCoalesceFrames = Math.min(32, Math.max(1, tuning.sackCoalesceFrames));
        }
        if (typeof tuning.stallSuspectMs === 'number' && Number.isInteger(tuning.stallSuspectMs)) {
            this.stallSuspectMs = Math.min(60_000, Math.max(0, tuning.stallSuspectMs));
        }
        for (const session of this.sessions.values()) {
            if (session.closed)
                continue;
            session.arq.setTransportProfile({
                sackCoalesceFrames: this.sackCoalesceFrames,
                stallSuspectMs: this.stallSuspectMs,
            });
        }
    }
    teardownSession(session, reason) {
        this.nextStreamIds.set(session.nodeId, session.nextStreamId);
        this.clearHelloTimer(session);
        session.closed = true;
        for (const stream of [...session.streams.values()]) {
            this.abortStream(session, stream, new Error(reason));
        }
        session.streams.clear();
        for (const timer of session.handlerWaitTimers)
            this.clock.clearTimeout(timer);
        session.handlerWaitTimers.clear();
        session.arq.closeAll();
        session.ciphers = null;
        session.myEph = null;
        session.nonce = null;
        session.peerEphPubHex = null;
        session.helloSentAt = null;
        session.lastRelayHsRttMs = null;
        session.seq = 0n;
        session.envelopeSeq = 0n;
        session.directPromotedAt = -Infinity;
        session.peerConfirmedDirect = false;
        session.firstDirectRxAt = null;
        session.lastDirectRxAt = null;
        session.lastStallReportAt = null;
        session.punchSender = null;
        this.sessions.delete(session.nodeId);
        if (session.path !== 'none') {
            session.path = 'none';
            this.options.onPathChanged?.(session.nodeId, 'none');
        }
    }
    dropSession(nodeId) {
        const session = this.sessions.get(nodeId.toLowerCase());
        if (!session)
            return;
        this.teardownSession(session, 'peer session closed');
    }
    resetSession(nodeId) {
        const id = nodeId.toLowerCase();
        const session = this.sessions.get(id);
        if (!session || this.closed)
            return;
        const { peerPublicKeyHex, peerName } = session;
        this.teardownSession(session, 'peer session reset');
        this.ensureSession(id, peerPublicKeyHex, peerName);
    }
    hasSession(nodeId) {
        return this.sessions.has(nodeId.toLowerCase());
    }
    sessionPath(nodeId) {
        return this.sessions.get(nodeId.toLowerCase())?.path ?? 'none';
    }
    hasActiveTraffic(nodeId) {
        const session = this.sessions.get(nodeId.toLowerCase());
        if (!session || session.closed || this.closed)
            return false;
        return session.arq.inflightTotal() > 0 || session.arq.queuedTotal() > 0;
    }
    sessionIds() {
        return [...this.sessions.keys()];
    }
    /**
     * Aggregate rolling-window data-plane telemetry over the sessions riding
     * the gateway WS relay path. Returns null until a relay session has sampled
     * traffic, so callers never report an empty sample as healthy.
     */
    collectRelayArqTelemetry(line) {
        let sentFrames = 0;
        let lostFrames = 0;
        let retransmits = 0;
        let windowMs = 0;
        for (const session of this.sessions.values()) {
            if (session.closed || session.path !== 'ws')
                continue;
            const sample = session.arq.telemetry(line);
            windowMs = Math.max(windowMs, sample.windowMs);
            if (sample.sentFrames === 0)
                continue;
            sentFrames += sample.sentFrames;
            lostFrames += sample.lostFrames;
            retransmits += sample.retransmits;
        }
        if (sentFrames === 0)
            return null;
        return {
            sentFrames,
            lostFrames,
            lossRate: sentFrames > 0 ? lostFrames / sentFrames : 0,
            retransmits,
            windowMs,
        };
    }
    /** Forget rolling-window ARQ samples belonging to one transport line. */
    forgetRelayArqTelemetry(line) {
        for (const session of this.sessions.values())
            session.arq.forgetTelemetry(line);
    }
    close() {
        if (this.closed)
            return;
        this.closed = true;
        for (const nodeId of [...this.sessions.keys()])
            this.dropSession(nodeId);
    }
    /**
     * 打洞窗口过期（或直连路径事后失效）：把 WS 中转路径备好——还没有中转
     * 密码器就现在跑网关中转握手；已有则直接把路径落在 `ws`。
     */
    enableRelayPath(nodeId) {
        const session = this.sessions.get(nodeId.toLowerCase());
        if (!session || session.closed || this.closed)
            return;
        if (session.ciphers !== null) {
            if (session.path !== 'ws') {
                session.path = 'ws';
                this.syncSessionChunkSize(session);
                session.arq.flushInflight();
                this.options.onPathChanged?.(session.nodeId, 'ws');
            }
            return;
        }
        if (session.path !== 'none') {
            session.path = 'none';
            this.syncSessionChunkSize(session);
            this.options.onPathChanged?.(session.nodeId, 'none');
        }
        this.beginHello(session);
    }
    setDirectPath(nodeId, sender) {
        const session = this.sessions.get(nodeId.toLowerCase());
        if (!session || session.closed || this.closed)
            return;
        session.punchSender = sender;
        session.wsSeqAtDirectPromote = session.lastInboundWsSeq;
        session.directPromotedAt = this.clock.now();
        session.peerConfirmedDirect = false;
        session.firstDirectRxAt = null;
        session.lastDirectRxAt = null;
        session.lastStallReportAt = null;
        const before = session.path;
        session.path = 'udp';
        this.syncSessionChunkSize(session);
        if (before === 'none')
            session.arq.flushInflight();
        if (before !== 'udp')
            this.options.onPathChanged?.(session.nodeId, 'udp');
    }
    /**
     * 直连路径死亡（keepalive 掉线）：帧改走网关 WS 中转。
     * `sendDemoteBeacon`（默认 true）：已有 WS 密码器时，无论是否有在途分片，
     * 立即经 WS 发一帧密封 `PING(streamId=0)`，让对端 0ms 同步降级（旧版忽略 streamId 0）。
     */
    setRelayPath(nodeId, sendDemoteBeacon = true) {
        const session = this.sessions.get(nodeId.toLowerCase());
        if (!session || session.closed || this.closed)
            return;
        const before = session.path;
        session.path = session.ciphers !== null ? 'ws' : 'none';
        this.syncSessionChunkSize(session);
        if (session.path === 'none')
            this.beginHello(session);
        else if (before !== session.path && session.path === 'ws') {
            if (before === 'udp' && sendDemoteBeacon) {
                try {
                    this.sendEncryptedWsFrame(session, PeerFrameType.PING, 0, Buffer.alloc(0), 0);
                }
                catch {
                    // 信标丢失由对端 keepalive / ARQ 停滞兜底。
                }
            }
            session.arq.flushInflight();
        }
        if (before !== session.path)
            this.options.onPathChanged?.(session.nodeId, session.path);
    }
    handleOpenedFrame(header, plaintext) {
        const session = this.sessions.get(header.srcNodeId);
        if (!session || session.closed)
            return;
        if (session.path === 'udp') {
            const now = this.clock.now();
            session.peerConfirmedDirect = true;
            if (session.firstDirectRxAt === null)
                session.firstDirectRxAt = now;
            session.lastDirectRxAt = now;
        }
        try {
            session.arq.handleFrame(header.frameType, header.streamId, plaintext, header.ack);
        }
        catch {
        }
    }
    handleGatewayFrame(bytes) {
        const header = decodeFrameHeader(bytes);
        if (header === null)
            return;
        const session = this.sessions.get(header.srcNodeId);
        if (!session || session.closed)
            return;
        if (header.frameType === PeerFrameType.HELLO && header.streamId === 0) {
            this.handleEnvelope(session, bytes.subarray(28));
            return;
        }
        if (session.ciphers === null)
            return;
        const opened = unpackEncryptedFrame(bytes, session.ciphers, PEER_WS_MAX_FRAME_BYTES);
        if (opened === null)
            return;
        if (opened.header.seq > session.lastInboundWsSeq) {
            session.lastInboundWsSeq = opened.header.seq;
        }
        const isMtuProbe = opened.header.streamId === 0 &&
            (opened.header.frameType === PeerFrameType.PING || opened.header.frameType === PeerFrameType.PONG) &&
            opened.plaintext.byteLength === 6 &&
            opened.plaintext[0] === 0x5a && opened.plaintext[1] === 0x52 &&
            opened.plaintext[2] === 0x4d && opened.plaintext[3] === 0x54;
        if (isMtuProbe) {
            const peerCap = clampRelayFrameBytes((opened.plaintext[4] << 8) | opened.plaintext[5]);
            if (session.peerWsMaxFrameBytes !== peerCap) {
                session.peerWsMaxFrameBytes = peerCap;
                this.syncSessionChunkSize(session);
            }
            if (opened.header.frameType === PeerFrameType.PING) {
                this.sendWsMtuProbe(session, PeerFrameType.PONG);
            }
            return;
        }
        const rawGrace = this.options.directPromoteGraceMs;
        const graceMs = typeof rawGrace === 'function' ? rawGrace() : (rawGrace ?? DEFAULT_DIRECT_PROMOTE_GRACE_MS);
        if (session.path === 'udp' && opened.header.seq > session.wsSeqAtDirectPromote) {
            const now = this.clock.now();
            const isExplicitDemoteBeacon = opened.header.frameType === PeerFrameType.PING && opened.header.streamId === 0;
            if (!isExplicitDemoteBeacon &&
                (now - session.directPromotedAt) < graceMs &&
                (!session.peerConfirmedDirect || (session.lastDirectRxAt !== null && (now - session.lastDirectRxAt) < this.wsReorderGraceMs))) {
                session.wsSeqAtDirectPromote = session.lastInboundWsSeq;
            }
            else {
                session.path = 'ws';
                session.peerConfirmedDirect = false;
                session.firstDirectRxAt = null;
                session.lastDirectRxAt = null;
                this.syncSessionChunkSize(session);
                session.arq.flushInflight();
                this.options.onPathChanged?.(session.nodeId, 'ws');
                this.options.onPeerRelayDemoted?.(session.nodeId);
            }
        }
        try {
            session.arq.handleFrame(opened.header.frameType, opened.header.streamId, opened.plaintext, opened.header.ack);
        }
        catch {
            // 同 handleOpenedFrame：重发撞上未就绪路径可由 RTO 恢复，不外抛。
        }
    }
    relayRouteChanged(nodeId) {
        const session = this.sessions.get(nodeId);
        if (session !== undefined && !session.closed && session.path === 'ws')
            session.arq.flushInflight();
    }
    /**
     * 出站虚拟 HTTP 适配：绑定一个对端的原生 `fetch(url, init)`。应答带
     * `ReadableStream` 体；`init.signal` 中止会对远端流发 RST。
     */
    createFetchForPeer(nodeId) {
        const id = nodeId.toLowerCase();
        return (url, init) => {
            const session = this.sessions.get(id);
            if (!session || session.closed || this.closed) {
                return Promise.reject(new Error(`no peer mux session for ${id}`));
            }
            const urlString = url instanceof globalThis.Request ? url.url : String(url);
            let parsed;
            try {
                parsed = new URL(urlString);
            }
            catch {
                return Promise.reject(new Error(`peer mux fetch: malformed url ${urlString}`));
            }
            const pathWithQuery = `${parsed.pathname}${parsed.search}`;
            const method = (init?.method ?? (url instanceof globalThis.Request ? url.method : 'GET') ?? 'GET').toUpperCase();
            const headers = flattenHeaders(init?.headers);
            const streamId = session.nextStreamId;
            session.nextStreamId += 2;
            const stream = newStream(streamId, true);
            session.streams.set(streamId, stream);
            let settled = false;
            return new Promise((resolve, reject) => {
                stream.responseResolve = (meta) => {
                    if (settled)
                        return;
                    try {
                        const resHeaders = new Headers();
                        for (const [name, value] of Object.entries(meta.headers)) {
                            // Response 自己管传输编码与长度；逐跳头不进适配层。
                            if (name === 'transfer-encoding' || name === 'content-length' || name === 'connection' || name === 'keep-alive')
                                continue;
                            resHeaders.set(name, value);
                        }
                        const body = method === 'HEAD' || [204, 205, 304].includes(meta.status) ? null : new ReadableStream({
                            start: (controller) => {
                                stream.bodyController = controller;
                            },
                            pull: () => { session.arq.resume(streamId); },
                            cancel: () => {
                                this.resetStream(session, stream);
                            },
                        }, { highWaterMark: BODY_HIGH_WATER_BYTES, size: chunk => chunk.byteLength });
                        const response = new Response(body, { status: meta.status, statusText: meta.statusText, headers: resHeaders });
                        // Commit only after validation: constructor failures must reject fetch.
                        settled = true;
                        stream.responseResolved = true;
                        resolve(response);
                    }
                    catch (error) {
                        this.resetStream(session, stream, error instanceof Error ? error : new Error(String(error)));
                    }
                };
                stream.responseReject = (err) => {
                    if (settled)
                        return;
                    settled = true;
                    reject(err);
                };
                const body = init?.body ?? (url instanceof globalThis.Request ? url.body : null);
                if (body && typeof body.getReader === 'function')
                    stream.bodySource = body;
                const onAbort = () => {
                    this.resetStream(session, stream, new Error('the caller aborted the request'));
                    if (stream.bodyController !== null) {
                        try {
                            stream.bodyController.error(new Error('aborted'));
                        }
                        catch { }
                    }
                };
                const signal = init?.signal;
                if (signal !== undefined && signal !== null) {
                    if (signal.aborted) {
                        onAbort();
                        return;
                    }
                    signal.addEventListener('abort', onAbort, { once: true });
                    stream.removeAbortListener = () => signal.removeEventListener('abort', onAbort);
                }
                const run = async () => {
                    const metaBytes = Buffer.from(`${JSON.stringify({ t: 'req', m: method, p: pathWithQuery, h: headers })}\n`, 'utf8');
                    await this.writeArq(session, stream, metaBytes);
                    if (session.streams.get(streamId) !== stream)
                        throw new Error('upload aborted before body admission');
                    if (body !== null && body !== undefined) {
                        if (typeof body === 'string' || body instanceof Uint8Array || body instanceof ArrayBuffer) {
                            const bytes = typeof body === 'string' ? Buffer.from(body) : body instanceof Uint8Array ? body : new Uint8Array(body);
                            await this.writeArq(session, stream, bytes);
                        }
                        else {
                            const source = typeof body.getReader === 'function'
                                ? body : new Response(body).body;
                            stream.bodySource = source;
                            const reader = source.getReader();
                            stream.bodyReader = reader;
                            try {
                                for (;;) {
                                    const { done, value } = await reader.read();
                                    if (session.streams.get(streamId) !== stream)
                                        throw new Error('upload aborted during read');
                                    if (done)
                                        break;
                                    await this.writeArq(session, stream, value);
                                }
                            }
                            finally {
                                reader.releaseLock();
                                stream.bodyReader = null;
                                stream.bodySource = null;
                            }
                        }
                    }
                    if (!stream.outboundFinished && session.streams.get(streamId) === stream) {
                        stream.outboundFinished = true;
                        await session.arq.finish(streamId);
                    }
                };
                run().catch((err) => {
                    this.resetStream(session, stream, err instanceof Error ? err : new Error(String(err)));
                });
            });
        };
    }
    /** Pipeline into a bounded byte budget; await capacity, never each frame's RTT. */
    async writeArq(session, stream, bytes) {
        const step = admissionChunkBytes(session);
        for (let offset = 0; offset < bytes.byteLength; offset += step) {
            const part = bytes.subarray(offset, offset + step);
            for (;;) {
                if (session.closed || session.streams.get(stream.streamId) !== stream)
                    throw new Error('mux stream closed');
                if (session.arq.tryWrite(stream.streamId, part))
                    break;
                await session.arq.waitWritable(stream.streamId, part.byteLength);
            }
        }
    }
    /**
     * ARQ 的 sendFrame 接缝：发送时读取当前路径。UDP → punch 层封口；WS →
     * mux 用中转握手密码器封口经网关发出；两者都未就绪 → 抛错（上层捕获丢弃）。
     */
    dispatchFrame(session, frameType, streamId, payload, ack) {
        if (session.closed || this.closed)
            throw new Error('mux session closed');
        if (session.path === 'udp' && session.punchSender !== null) {
            if (payload.byteLength <= PEER_MAX_PLAINTEXT_BYTES) {
                session.punchSender(frameType, streamId, payload, ack);
                return null;
            }
            if (session.ciphers !== null) {
                return this.sendEncryptedWsFrame(session, frameType, streamId, payload, ack);
            }
        }
        if (session.ciphers !== null) {
            return this.sendEncryptedWsFrame(session, frameType, streamId, payload, ack);
        }
        if (session.relayRequested && session.path !== 'udp' && session.helloTimer === null) {
            const now = this.clock.now();
            if (now - session.lastAutoHelloAt >= AUTO_HELLO_COOLDOWN_MS) {
                session.lastAutoHelloAt = now;
                this.beginHello(session);
            }
        }
        throw new Error(`no path ready for peer ${session.nodeId}`);
    }
    sendEncryptedWsFrame(session, frameType, streamId, payload, ack) {
        if (session.ciphers === null)
            throw new Error(`no ws ciphers for peer ${session.nodeId}`);
        const seq = session.seq;
        session.seq = seq + 1n;
        const needed = PEER_HEADER_BYTES + PEER_AEAD_TAG_BYTES + payload.byteLength;
        const maxFrameBytes = Math.min(PEER_WS_MAX_FRAME_BYTES, Math.max(session.wsMaxFrameBytes, needed));
        const frame = packEncryptedFrame({
            frameType,
            srcNodeId: this.options.identity.nodeId,
            dstNodeId: session.nodeId,
            streamId,
            seq,
            ack,
        }, payload, session.ciphers, maxFrameBytes);
        const line = this.options.sendGatewayBinary?.(frame);
        return typeof line === 'string' ? line : null;
    }
    syncSessionChunkSize(session) {
        if (session.path === 'ws') {
            session.wsMaxFrameBytes = Math.max(PEER_MAX_FRAME_BYTES, Math.min(this.gatewayMaxRelayFrameBytes, session.peerWsMaxFrameBytes));
            session.arq.setChunkSize(session.wsMaxFrameBytes - PEER_HEADER_BYTES - PEER_AEAD_TAG_BYTES - STREAM_HEADER_BYTES);
            if (session.wsMaxFrameBytes > PEER_MAX_FRAME_BYTES) {
                session.arq.setLimits(16 * 1024 * 1024, 32 * 1024 * 1024);
            }
            else {
                session.arq.setLimits(4 * 1024 * 1024, 16 * 1024 * 1024);
            }
        }
        else {
            session.wsMaxFrameBytes = PEER_MAX_FRAME_BYTES;
            session.arq.setChunkSize(ARQ_CHUNK_MAX_BYTES);
            session.arq.setLimits(4 * 1024 * 1024, 16 * 1024 * 1024);
        }
    }
    sendWsMtuProbe(session, frameType) {
        if (session.ciphers === null || session.closed || this.closed)
            return;
        const probe = Buffer.allocUnsafe(6);
        WS_MTU_MAGIC.copy(probe, 0);
        probe.writeUInt16BE(this.gatewayMaxRelayFrameBytes, 4);
        try {
            this.sendEncryptedWsFrame(session, frameType, 0, probe, 0);
        }
        catch {
        }
    }
    onArqStallSuspected(session) {
        if (session.closed || this.closed || session.path !== 'udp')
            return;
        const stallSuspectMs = this.stallSuspectMs;
        const now = this.clock.now();
        if (stallSuspectMs <= 0 || now - session.directPromotedAt < stallSuspectMs)
            return;
        if (session.lastStallReportAt !== null && now - session.lastStallReportAt < DIRECT_STALL_COOLDOWN_MS)
            return;
        session.lastStallReportAt = now;
        this.options.onDirectStalled?.(session.nodeId);
    }
    beginHello(session) {
        if (session.closed || this.closed)
            return;
        session.relayRequested = true;
        if (session.helloTimer !== null)
            return;
        ensureMyEphemeral(session);
        if (session.nonce === null)
            session.nonce = randomBytes(8).toString('hex');
        session.helloTries = 0;
        const tick = () => {
            session.helloTimer = null;
            if (session.closed || this.closed || session.nonce === null)
                return;
            session.helloTries += 1;
            if (session.helloTries > HELLO_RETRY_MAX) {
                session.nonce = null;
                return;
            }
            session.helloTimer = this.clock.setTimeout(tick, HELLO_RETRY_MS);
            this.sendHelloEnvelope(session);
        };
        session.helloTimer = this.clock.setTimeout(tick, HELLO_RETRY_MS);
        session.helloSentAt = this.clock.now();
        this.sendHelloEnvelope(session);
    }
    clearHelloTimer(session) {
        if (session.helloTimer !== null) {
            this.clock.clearTimeout(session.helloTimer);
            session.helloTimer = null;
        }
    }
    sendHelloEnvelope(session) {
        const myEph = session.myEph;
        const nonce = session.nonce;
        if (myEph === null || nonce === null)
            return;
        this.sendEnvelope(session, buildPeerHandshakeEnvelope({
            kind: 'hello',
            networkId: this.options.networkId,
            identity: this.options.identity,
            selfEphPubHex: myEph.publicKeyHex,
            peerNodeId: session.nodeId,
            peerEphPubHex: null,
            nonce,
            timestamp: this.clock.now(),
        }));
    }
    sendHelloAckEnvelope(session, echoNonce, initiatorEphPubHex) {
        const myEph = session.myEph;
        if (myEph === null)
            return;
        this.sendEnvelope(session, buildPeerHandshakeEnvelope({
            kind: 'ack',
            networkId: this.options.networkId,
            identity: this.options.identity,
            selfEphPubHex: myEph.publicKeyHex,
            peerNodeId: session.nodeId,
            peerEphPubHex: initiatorEphPubHex,
            nonce: echoNonce,
            timestamp: this.clock.now(),
        }));
    }
    sendEnvelope(session, payload) {
        const seq = session.envelopeSeq;
        session.envelopeSeq = seq + 1n;
        const header = encodeFrameHeader({
            magic: PEER_FRAME_MAGIC,
            version: PEER_FRAME_VERSION,
            frameType: PeerFrameType.HELLO,
            srcNodeId: this.options.identity.nodeId,
            dstNodeId: session.nodeId,
            streamId: 0,
            seq,
            ack: 0,
        });
        // 网关只路由不解密，但最小帧长必须满足（28+16）；不足补零，接收侧剥掉。
        const pad = Math.max(0, GATEWAY_MIN_FRAME_BYTES - header.length - payload.length);
        this.options.sendGatewayBinary?.(Buffer.concat([header, payload, Buffer.alloc(pad)]));
    }
    handleEnvelope(session, payloadBytes) {
        const parsed = parsePeerHandshakeEnvelope(payloadBytes, {
            networkId: this.options.networkId,
            selfNodeId: this.options.identity.nodeId,
            nowMs: this.clock.now(),
            timeWindowMs: ENVELOPE_TTL_MS,
        });
        if (!parsed)
            return;
        if (parsed.nodeId !== session.nodeId || parsed.publicKeyHex !== session.peerPublicKeyHex)
            return;
        if (parsed.kind === 'hello') {
            ensureMyEphemeral(session);
            this.sendHelloAckEnvelope(session, parsed.nonce, parsed.ephPubHex);
            // HELLO is replayable within its TTL. Only a fresh challenge response
            // may replace the working key; keep our DH key stable when unchanged.
            if (session.peerEphPubHex !== parsed.ephPubHex || session.ciphers === null)
                this.beginHello(session);
            if (session.path === 'udp') {
                const rawGrace = this.options.directPromoteGraceMs;
                const graceMs = typeof rawGrace === 'function' ? rawGrace() : (rawGrace ?? DEFAULT_DIRECT_PROMOTE_GRACE_MS);
                const withinGrace = (this.clock.now() - session.directPromotedAt) < graceMs;
                const sameKeyReplay = session.ciphers !== null && session.peerEphPubHex === parsed.ephPubHex;
                const coldStartLate = session.ciphers === null && !session.peerConfirmedDirect;
                if (withinGrace && (sameKeyReplay || coldStartLate))
                    return;
                if (session.ciphers !== null) {
                    session.path = 'ws';
                    session.arq.flushInflight();
                    this.options.onPathChanged?.(session.nodeId, 'ws');
                }
                else {
                    session.path = 'none';
                    this.options.onPathChanged?.(session.nodeId, 'none');
                }
                this.options.onPeerRelayDemoted?.(session.nodeId);
            }
            return;
        }
        // 回显 nonce 把 ack 绑定到我们在途的那一轮 hello。
        if (session.nonce === null || parsed.nonce !== session.nonce)
            return;
        // 回绑的 dstEph 必须是本机当前在途临时钥（v2 签名已覆盖，复核零成本）。
        if (session.myEph === null || parsed.peerEphPubHex !== session.myEph.publicKeyHex)
            return;
        this.integratePeerEphemeral(session, parsed.ephPubHex);
    }
    integratePeerEphemeral(session, peerEphPubHex) {
        if (session.closed)
            return;
        if (session.peerEphPubHex === peerEphPubHex && session.ciphers !== null) {
            session.nonce = null;
            this.clearHelloTimer(session);
            return;
        }
        const myEph = session.myEph;
        if (myEph === null)
            return;
        let ciphers;
        try {
            ciphers = derivePeerSessionCiphers({
                networkId: this.options.networkId,
                myNodeId: this.options.identity.nodeId,
                peerNodeId: session.nodeId,
                myEphPrivateKeyHex: myEph.privateKeyHex,
                myEphPublicKeyHex: myEph.publicKeyHex,
                peerEphPublicKeyHex: peerEphPubHex,
            });
        }
        catch {
            return;
        }
        session.peerEphPubHex = peerEphPubHex;
        session.ciphers = ciphers;
        session.peerWsMaxFrameBytes = PEER_MAX_FRAME_BYTES;
        session.nonce = null;
        session.lastInboundWsSeq = -1n;
        session.wsSeqAtDirectPromote = -1n;
        session.firstDirectRxAt = null;
        session.lastDirectRxAt = null;
        session.peerConfirmedDirect = false;
        if (session.helloSentAt !== null) {
            const hsRtt = this.clock.now() - session.helloSentAt;
            if (hsRtt >= 0 && hsRtt <= 10_000) {
                session.lastRelayHsRttMs = hsRtt;
                session.arq.seedRtt(hsRtt);
            }
            session.helloSentAt = null;
        }
        this.clearHelloTimer(session);
        this.options.log?.(`mux: relay handshake complete for ${session.nodeId} (path=${session.path}, hs=v2)`);
        if (session.path === 'none') {
            session.path = 'ws';
            this.syncSessionChunkSize(session);
            session.arq.flushInflight();
            this.options.onPathChanged?.(session.nodeId, 'ws');
        }
        else if (session.path === 'ws') {
            this.syncSessionChunkSize(session);
            session.arq.flushInflight();
        }
        else {
            this.syncSessionChunkSize(session);
        }
        if (session.path === 'ws' && this.gatewayMaxRelayFrameBytes > PEER_MAX_FRAME_BYTES) {
            this.sendWsMtuProbe(session, PeerFrameType.PING);
        }
    }
    /** ARQ 顺序送达的一个入站分片（0 = 元数据，1+ = 体，fin = 结束）。 */
    onStreamData(session, streamId, chunk, final) {
        const stream = session.streams.get(streamId);
        if (!stream) {
            this.openInbound(session, streamId, chunk, final);
            return true;
        }
        if (stream.inboundMetaDone && chunk.byteLength > 0) {
            if (stream.bodyController && (stream.bodyController.desiredSize ?? 0) < chunk.byteLength)
                return false;
            if (stream.req && !stream.reqPulling && stream.req.readableLength >= BODY_HIGH_WATER_BYTES)
                return false;
        }
        this.onFragment(session, stream, chunk, final);
        return true;
    }
    onFragment(session, stream, chunk, final) {
        if (stream.initiator) {
            if (!stream.inboundMetaDone) {
                stream.inboundMetaBuf = stream.inboundMetaBuf.length === 0
                    ? Buffer.from(chunk)
                    : Buffer.concat([stream.inboundMetaBuf, chunk]);
                const nl = stream.inboundMetaBuf.indexOf(0x0a);
                let meta = null;
                let remainder = Buffer.alloc(0);
                if (nl >= 0) {
                    meta = parseResponseMeta(stream.inboundMetaBuf.subarray(0, nl));
                    remainder = stream.inboundMetaBuf.subarray(nl + 1);
                    if (meta === null) {
                        this.resetStream(session, stream, new Error('malformed peer response metadata'));
                        return;
                    }
                }
                else {
                    meta = parseResponseMeta(stream.inboundMetaBuf);
                    if (meta === null) {
                        if (final || stream.inboundMetaBuf.length > MAX_META_BYTES) {
                            this.resetStream(session, stream, new Error('malformed peer response metadata'));
                        }
                        return;
                    }
                }
                stream.inboundMetaDone = true;
                stream.inboundMetaBuf = Buffer.alloc(0);
                stream.responseResolve?.(meta);
                stream.responseResolve = null;
                if (remainder.length > 0 && stream.bodyController !== null) {
                    enqueueInto(stream.bodyController, remainder);
                }
            }
            else if (stream.bodyController !== null && chunk.byteLength > 0) {
                enqueueInto(stream.bodyController, chunk);
            }
            if (final) {
                stream.inboundFinished = true;
                closeController(stream.bodyController);
                stream.bodyController = null;
            }
            return;
        }
        if (!stream.inboundMetaDone) {
            stream.inboundMetaBuf = stream.inboundMetaBuf.length === 0
                ? Buffer.from(chunk)
                : Buffer.concat([stream.inboundMetaBuf, chunk]);
            const nl = stream.inboundMetaBuf.indexOf(0x0a);
            let meta = null;
            let remainder = Buffer.alloc(0);
            if (nl >= 0) {
                meta = parseRequestMeta(stream.inboundMetaBuf.subarray(0, nl));
                remainder = stream.inboundMetaBuf.subarray(nl + 1);
                if (meta === null) {
                    this.resetStream(session, stream);
                    return;
                }
            }
            else {
                meta = parseRequestMeta(stream.inboundMetaBuf);
                if (meta === null) {
                    if (final || stream.inboundMetaBuf.length > MAX_META_BYTES) {
                        this.resetStream(session, stream);
                    }
                    return;
                }
            }
            stream.inboundMetaDone = true;
            stream.inboundMetaBuf = Buffer.alloc(0);
            this.options.debug?.(`mux: inbound request ${meta.m} ${meta.p} from ${session.nodeId} on stream ${stream.streamId}`);
            this.materializeInboundRequest(session, stream, meta);
            if (remainder.length > 0 && stream.req !== null) {
                stream.req.push(Buffer.from(remainder));
                stream.reqPulling = false;
            }
        }
        else if (stream.req !== null && chunk.byteLength > 0) {
            stream.req.push(Buffer.from(chunk));
            stream.reqPulling = false;
        }
        if (final && stream.req !== null && !stream.inboundFinished) {
            stream.inboundFinished = true;
            stream.req.push(null);
        }
    }
    abortStream(session, stream, err) {
        session.streams.delete(stream.streamId);
        stream.removeAbortListener?.();
        stream.removeAbortListener = null;
        stream.cancelHandlerWait?.();
        stream.cancelHandlerWait = null;
        if (stream.bodyReader) {
            void stream.bodyReader.cancel(err).catch(() => { });
            stream.bodyReader.releaseLock();
        }
        else if (stream.bodySource && !stream.bodySource.locked) {
            void stream.bodySource.cancel(err).catch(() => { });
        }
        stream.bodyReader = null;
        stream.bodySource = null;
        stream.responseReject?.(err);
        stream.responseReject = null;
        stream.responseResolve = null;
        stream.captureBody = Buffer.alloc(0);
        if (stream.bodyController !== null) {
            try {
                stream.bodyController.error(err);
            }
            catch { }
            stream.bodyController = null;
        }
        if (stream.req !== null) {
            stream.req.destroy(err);
            stream.req = null;
        }
        if (stream.res !== null) {
            try {
                stream.res.destroy();
            }
            catch { }
            stream.res = null;
        }
        session.streams.delete(stream.streamId);
    }
    resetStream(session, stream, error = new Error('mux stream reset')) {
        this.abortStream(session, stream, error);
        if (!session.closed) {
            try {
                session.arq.reset(stream.streamId);
            }
            catch {
            }
        }
        stream.responseResolve = null;
        session.streams.delete(stream.streamId);
    }
    openInbound(session, streamId, chunk, final) {
        const stream = newStream(streamId, false);
        session.streams.set(stream.streamId, stream);
        this.onFragment(session, stream, chunk, final);
    }
    materializeInboundRequest(session, stream, meta) {
        const req = new Readable({
            highWaterMark: BODY_HIGH_WATER_BYTES,
            read: () => {
                stream.reqPulling = true;
                try {
                    session.arq.resume(stream.streamId);
                }
                finally {
                    stream.reqPulling = false;
                }
            },
        });
        Object.assign(req, {
            method: meta.m,
            url: meta.p,
            httpVersion: '1.1',
            httpVersionMajor: 1,
            httpVersionMinor: 1,
            rawHeaders: [],
            headers: {
                ...meta.h,
                'x-zen-remote-secret': this.options.relaySecret(),
                'x-zen-remote-via': 'gateway',
                'x-zen-remote-role': 'desktop-client',
                'x-zen-remote-device': `peer:${session.nodeId}`,
                'x-zen-remote-device-name': encodeURIComponent(session.peerName),
            },
        });
        const socket = new Writable({
            highWaterMark: BODY_HIGH_WATER_BYTES,
            write: (chunk, _enc, cb) => {
                void this.parseCapture(session, stream, chunk).then(() => cb(), error => {
                    this.resetStream(session, stream, error instanceof Error ? error : new Error(String(error)));
                    cb(error instanceof Error ? error : new Error(String(error)));
                });
            },
            emitClose: true,
        });
        Object.assign(req, { socket, connection: socket });
        const res = new ServerResponse(req);
        res.assignSocket(socket);
        // A real http.Server forwards socket drain to its response; assignSocket
        // alone does not. Without this, a large snapshot reaches the peer but
        // relayHandler waits forever before pulling the next live frame.
        socket.on('drain', () => {
            if (!res.destroyed && !res.writableEnded && res.writableLength === 0) {
                res.emit('drain');
            }
        });
        stream.req = req;
        stream.res = res;
        socket.on('error', () => { });
        res.on('finish', () => {
            this.finishResponse(session, stream);
        });
        res.on('close', () => {
            if (!stream.outboundFinished && session.streams.get(stream.streamId) === stream) {
                this.resetStream(session, stream);
            }
        });
        req.on('error', () => {
            if (!stream.outboundFinished && session.streams.get(stream.streamId) === stream) {
                this.resetStream(session, stream);
            }
        });
        req.on('end', () => this.options.debug?.(`mux: inbound req body ended for ${session.nodeId} stream ${stream.streamId}`));
        req.on('error', (e) => this.options.debug?.(`mux: inbound req error ${String(e)}`));
        const dispatch = (handler) => {
            void handler(req, res).catch(() => {
                try {
                    if (!res.writableEnded)
                        res.destroy();
                }
                catch { }
            });
        };
        const unavailable = () => {
            res.writeHead(503, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ ok: false, error: { code: 'relay-unavailable' } }));
        };
        const handler = this.options.relayHandler();
        if (handler !== undefined) {
            dispatch(handler);
            return;
        }
        const waitMs = this.options.relayHandlerWaitMs ?? 0;
        const deadline = this.createdAt + waitMs;
        if (!(waitMs > 0 && this.clock.now() < deadline)) {
            unavailable();
            return;
        }
        let timer = null;
        const cancel = () => {
            if (timer !== null) {
                this.clock.clearTimeout(timer);
                session.handlerWaitTimers.delete(timer);
                timer = null;
            }
            stream.cancelHandlerWait = null;
        };
        stream.cancelHandlerWait = cancel;
        res.once('close', cancel);
        const poll = () => {
            if (timer !== null)
                session.handlerWaitTimers.delete(timer);
            timer = null;
            if (session.closed || this.closed || session.streams.get(stream.streamId) !== stream || res.destroyed) {
                cancel();
                return;
            }
            const ready = this.options.relayHandler();
            if (ready !== undefined) {
                cancel();
                dispatch(ready);
                return;
            }
            if (this.clock.now() >= deadline) {
                cancel();
                unavailable();
                return;
            }
            timer = this.clock.setTimeout(poll, RELAY_HANDLER_POLL_MS);
            session.handlerWaitTimers.add(timer);
        };
        timer = this.clock.setTimeout(poll, RELAY_HANDLER_POLL_MS);
        session.handlerWaitTimers.add(timer);
    }
    async parseCapture(session, stream, input) {
        const step = admissionChunkBytes(session);
        for (let offset = 0; offset < input.length; offset += step) {
            if (session.streams.get(stream.streamId) !== stream)
                throw new Error('mux stream closed');
            let buf = input.subarray(offset, offset + step);
            if (stream.captureBody.length)
                buf = Buffer.concat([stream.captureBody, buf]);
            stream.captureBody = Buffer.alloc(0);
            if (stream.captureHead === null) {
                const end = buf.indexOf('\r\n\r\n');
                if (end < 0) {
                    if (buf.length > MAX_META_BYTES)
                        throw new Error('virtual response head too large');
                    stream.captureBody = Buffer.from(buf);
                    continue;
                }
                if (end > MAX_META_BYTES)
                    throw new Error('virtual response head too large');
                const lines = buf.subarray(0, end).toString('utf8').split('\r\n');
                const match = /^HTTP\/1\.[01] (\d{3})(?: (.*))?$/.exec(lines.shift() ?? '');
                if (!match)
                    throw new Error('malformed virtual response head');
                const headers = {};
                for (const line of lines) {
                    const colon = line.indexOf(':');
                    if (colon > 0)
                        headers[line.slice(0, colon).trim().toLowerCase()] = line.slice(colon + 1).trim();
                }
                stream.captureHead = { status: Number(match[1]), statusText: match[2] ?? '', headers };
                await this.writeArq(session, stream, Buffer.from(`${JSON.stringify({ t: 'res', s: Number(match[1]), st: match[2] ?? '', h: headers })}\n`));
                buf = buf.subarray(end + 4);
            }
            const headers = stream.captureHead.headers;
            if (!/\bchunked\b/i.test(headers['transfer-encoding'] ?? '')) {
                if (buf.length)
                    await this.writeArq(session, stream, buf);
                continue;
            }
            while (buf.length) {
                if (stream.captureChunkState === 'idle' || stream.captureChunkState === 'size') {
                    const end = buf.indexOf('\r\n');
                    if (end < 0) {
                        if (buf.length > MAX_META_BYTES)
                            throw new Error('chunk header too large');
                        stream.captureBody = Buffer.from(buf);
                        break;
                    }
                    const hex = buf.subarray(0, end).toString('ascii').split(';')[0];
                    if (!/^[0-9a-f]+$/i.test(hex))
                        throw new Error('malformed chunk size');
                    const size = Number.parseInt(hex, 16);
                    if (!Number.isSafeInteger(size))
                        throw new Error('invalid chunk size');
                    buf = buf.subarray(end + 2);
                    stream.captureChunkSize = size;
                    stream.captureChunkState = size === 0 ? 'done' : 'data';
                }
                else if (stream.captureChunkState === 'data') {
                    const size = Math.min(buf.length, stream.captureChunkSize);
                    await this.writeArq(session, stream, buf.subarray(0, size));
                    buf = buf.subarray(size);
                    stream.captureChunkSize -= size;
                    if (stream.captureChunkSize === 0)
                        stream.captureChunkState = 'crlf';
                }
                else if (stream.captureChunkState === 'crlf') {
                    if (buf.length < 2) {
                        stream.captureBody = Buffer.from(buf);
                        break;
                    }
                    if (buf[0] !== 13 || buf[1] !== 10)
                        throw new Error('malformed chunk delimiter');
                    buf = buf.subarray(2);
                    stream.captureChunkState = 'size';
                }
                else
                    break;
            }
        }
    }
    finishResponse(session, stream) {
        if (session.streams.get(stream.streamId) !== stream || stream.outboundFinished)
            return;
        stream.outboundFinished = true;
        const rxIncomplete = !session.arq.isRxComplete(stream.streamId);
        void session.arq.finish(stream.streamId).then(() => {
            if (rxIncomplete && session.streams.get(stream.streamId) === stream && !session.arq.isRxComplete(stream.streamId)) {
                this.resetStream(session, stream, new Error('inbound response finished before request EOF'));
            }
        }, error => {
            this.resetStream(session, stream, error instanceof Error ? error : new Error(String(error)));
        });
    }
}
function newStream(streamId, initiator) {
    return {
        streamId,
        initiator,
        inboundMetaDone: false,
        inboundMetaBuf: Buffer.alloc(0),
        inboundFinished: false,
        responseResolved: false,
        responseResolve: null,
        responseReject: null,
        bodyController: null,
        req: null,
        reqPulling: false,
        res: null,
        outboundFinished: false,
        removeAbortListener: null,
        cancelHandlerWait: null,
        bodyReader: null,
        bodySource: null,
        captureHead: null,
        captureBody: Buffer.alloc(0),
        captureChunkSize: 0,
        captureChunkState: 'idle',
    };
}
function ensureMyEphemeral(session) {
    if (session.myEph === null) {
        session.myEph = generateEphemeralX25519();
        session.nonce = randomBytes(8).toString('hex');
    }
}
function flattenHeaders(init) {
    const out = {};
    if (init === undefined)
        return out;
    if (Array.isArray(init)) {
        for (const [name, value] of init)
            out[name.toLowerCase()] = value;
        return out;
    }
    if (init instanceof Headers) {
        init.forEach((value, name) => { out[name.toLowerCase()] = value; });
        return out;
    }
    for (const [name, value] of Object.entries(init)) {
        out[name.toLowerCase()] = value;
    }
    return out;
}
function parseRequestMeta(bytes) {
    try {
        const parsed = JSON.parse(Buffer.from(bytes).toString('utf8'));
        if (typeof parsed !== 'object' || parsed === null)
            return null;
        const record = parsed;
        if (record.t !== 'req')
            return null;
        const m = record.m;
        const p = record.p;
        if (typeof m !== 'string' || typeof p !== 'string' || p === '' || !p.startsWith('/'))
            return null;
        const headers = {};
        if (typeof record.h === 'object' && record.h !== null) {
            for (const [name, value] of Object.entries(record.h)) {
                if (typeof value === 'string')
                    headers[name.toLowerCase()] = value;
            }
        }
        return { m: m.toUpperCase(), p, h: headers };
    }
    catch {
        return null;
    }
}
function parseResponseMeta(bytes) {
    try {
        const parsed = JSON.parse(Buffer.from(bytes).toString('utf8'));
        if (typeof parsed !== 'object' || parsed === null)
            return null;
        const record = parsed;
        if (record.t !== 'res')
            return null;
        const status = record.s;
        if (typeof status !== 'number' || !Number.isInteger(status) || status < 100 || status > 599)
            return null;
        const headers = {};
        if (typeof record.h === 'object' && record.h !== null) {
            for (const [name, value] of Object.entries(record.h)) {
                if (typeof value === 'string')
                    headers[name.toLowerCase()] = value;
            }
        }
        return { status, statusText: typeof record.st === 'string' ? record.st : '', headers };
    }
    catch {
        return null;
    }
}
function enqueueInto(controller, bytes) {
    try {
        controller.enqueue(new Uint8Array(bytes));
    }
    catch {
    }
}
function closeController(controller) {
    if (controller === null)
        return;
    try {
        controller.close();
    }
    catch {
    }
}
function clampRelayFrameBytes(raw) {
    if (typeof raw !== 'number' || !Number.isInteger(raw))
        return PEER_MAX_FRAME_BYTES;
    return Math.min(PEER_WS_MAX_FRAME_BYTES, Math.max(PEER_MAX_FRAME_BYTES, raw));
}
function admissionChunkBytes(session) {
    if (session.wsMaxFrameBytes <= PEER_MAX_FRAME_BYTES)
        return ADMISSION_CHUNK_BYTES;
    return (session.wsMaxFrameBytes - PEER_HEADER_BYTES - PEER_AEAD_TAG_BYTES - STREAM_HEADER_BYTES) * 4;
}
//# sourceMappingURL=mux.js.map