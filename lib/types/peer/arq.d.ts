/**
 * Peer-gateway ARQ (PG-7, tasks/peer-gateway/PG-7.md): a lightweight
 * reliable ordered stream running on top of the ≤1200B sealed frames of
 * `./wire.js`. Pure state machine — no I/O, no third-party deps; every
 * outgoing byte leaves through the `sendFrame` callback and every
 * incoming byte enters through `handleFrame`.
 *
 * Each bidirectional logical stream is identified by `streamId`
 * (uint32 ≥ 1; 0 is reserved for the punch layer's PING/PONG). The
 * session sits on ONE frame-sending interface
 * `(frameType, streamId, payload, ack) => void` that both physical
 * paths share — UDP direct and the gateway WS relay seal the same
 * frames — so when the physical path swaps mid-flight, unacked
 * fragments retransmit over the new path and the byte stream never
 * notices. That is why `sendFrame` is read at every (re)transmit:
 * swapping the property is the hot-switch.
 *
 * Wire layout inside one frame payload:
 *
 *     [flags:1B][streamSeq:4B BE][data…]      DATA  (≤ 5 + 1151 = 1156B)
 *     [bitmap:8B]                             SACK  (bit i = cumAck + i seen)
 *
 * `flags` bit 0 is FIN. Reliability: the receiver caches out-of-order
 * fragments, delivers them in strict streamSeq order and answers every
 * DATA with a SACK whose header `ack` is the cumulative progress (next
 * expected seq — everything below is confirmed) plus a 64-bit selective
 * bitmap for the buffered gaps. Senders keep ≤ windowSize (default 64)
 * unacked fragments in flight — `write()` returns a backpressure
 * Promise that resolves only once every fragment of that write is
 * confirmed — and each in-flight fragment carries an RTO timer
 * (default 120ms, ×2 exponential backoff, 1000ms cap). FIN half-closes
 * the stream (merged onto the last queued fragment when one exists, a
 * dedicated zero-length fragment otherwise); RST aborts; `closeAll()`
 * clears every timer and rejects every pending write.
 *
 * Admission is bounded (256KiB/stream, 4MiB/session, 128 live streams by
 * default). Large callers use tryWrite + waitWritable in bounded pieces;
 * write still confirms delivery, but rejects rather than queues over budget.
 * RST payload 1 requests an ACK, 2 acknowledges; empty remains legacy RST.
 * DATA with no cumulative progress and RST retries expire after 30s; idle
 * streams have no deadline. Retired IDs never reopen in this session.
 * Final ACKs are cached for 60s (4096 reserved records/ranges). A legacy peer
 * retrying FIN later receives RST, not successful completion; legacy RST
 * has no confirmation, so remote cleanup cannot be guaranteed. Capacity
 * exhaustion refuses new streams instead of evicting fresh terminal state.
 * Cancel/refusal IDs are retired even when the active-stream limit is full.
 * If permanent history itself cannot reserve another ID, admission closes
 * permanently (existing streams continue), reports onAdmissionClosed, and
 * new local writes explicitly require leaving/rejoining the peer network.
 * No timer or range eviction silently reopens that admission boundary.
 */
export declare const STREAM_HEADER_BYTES = 5;
export declare const STREAM_FLAG_FIN = 1;
export declare const ARQ_CHUNK_MAX_BYTES: number;
export declare const ARQ_WS_CHUNK_MAX_BYTES: number;
export declare const ARQ_DEFAULT_CHUNK_BYTES = 1100;
export declare const ARQ_DEFAULT_WINDOW = 64;
export declare const ARQ_MAX_WINDOW = 2048;
export declare const ARQ_DEFAULT_RTO_MS = 120;
export declare const ARQ_DEFAULT_RTO_MAX_MS = 1000;
export declare const DEFAULT_STALL_SUSPECT_MS = 3500;
export interface ArqClock {
    now(): number;
    setTimeout(fn: () => void, ms: number): unknown;
    clearTimeout(handle: unknown): void;
}
/**
 * The one-frame-sending seam between the ARQ session and whatever
 * physical path is current (UDP direct socket or gateway WS relay).
 * Read at every (re)transmit — replace the property to hot-swap paths;
 * unconfirmed fragments then retransmit over the new path untouched.
 */
export type ArqFrameSender = (frameType: number, streamId: number, payload: Uint8Array, ack: number) => string | null | void;
export interface PeerArqOptions {
    sendFrame: ArqFrameSender;
    onStreamData?: (streamId: number, chunk: Uint8Array, final: boolean) => boolean | void;
    onStreamClosed?: (streamId: number, error?: Error) => void;
    onAdmissionClosed?: (error: Error) => void;
    retryTimeoutMs?: number;
    terminalTtlMs?: number;
    maxStreams?: number;
    maxRetiredRanges?: number;
    maxTerminalRecords?: number;
    maxStreamBytes?: number;
    maxSessionBytes?: number;
    onStreamReset?: (streamId: number) => void;
    onStallSuspected?: (streamId: number) => void;
    stallSuspectMs?: number;
    clock?: ArqClock;
    chunkSize?: number;
    maxChunkSize?: number;
    windowSize?: number;
    rtoMs?: number;
    rtoMaxMs?: number;
    sackCoalesceFrames?: number;
    sackCoalesceMs?: number;
    pacing?: boolean;
    reliableTransport?: boolean;
    telemetryWindowMs?: number;
}
export interface ArqTelemetry {
    sentFrames: number;
    lostFrames: number;
    lossRate: number;
    retransmits: number;
    windowMs: number;
}
export declare class PeerArqSession {
    sendFrame: ArqFrameSender;
    private readonly clock;
    private chunkSize;
    private readonly maxChunkSize;
    private readonly maxPayloadBytes;
    private windowSize;
    private cwnd;
    private ssthresh;
    private minWindow;
    private profileInitialWindow;
    private profileMinWindow;
    private lastLossAt;
    private rtoMs;
    private rtoMaxMs;
    private sackCoalesceFrames;
    private readonly sackCoalesceMs;
    private readonly onStreamData;
    private readonly onStreamReset;
    private readonly txStreams;
    private readonly rxStreams;
    private closed;
    private srttMs;
    private rttvarMs;
    private minRttMs;
    private minRttSetAt;
    private rtoBackoffFactor;
    private consecutiveRtoEpisodes;
    private wMax;
    private lossEpochAt;
    private prevCwndBeforeLoss;
    private prevSsthreshBeforeLoss;
    private lastLossRtoOnly;
    private pacing;
    private reliableTransport;
    private readonly telemetryWindowMs;
    private readonly txTelemetry;
    private readonly onStreamClosed;
    private readonly onAdmissionClosed;
    private readonly onStallSuspected;
    private stallSuspectMs;
    private admissionClosed;
    private readonly retryTimeoutMs;
    private readonly terminalTtlMs;
    private readonly maxStreams;
    private readonly maxRetiredRanges;
    private readonly maxTerminalRecords;
    private maxStreamBytes;
    private maxSessionBytes;
    private sendBytes;
    private receiveBytes;
    private readonly writable;
    private readonly active;
    private readonly retired;
    private readonly terminal;
    private readonly resets;
    constructor(options: PeerArqOptions);
    write(streamId: number, bytes: Uint8Array): Promise<void>;
    finish(streamId: number): Promise<void>;
    reset(streamId: number): void;
    handleFrame(frameType: number, streamId: number, payload: Uint8Array, ack: number): void;
    closeAll(): void;
    inflightTotal(): number;
    queuedTotal(): number;
    isRxComplete(streamId: number): boolean;
    setTransportProfile(profile: {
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
    private applyChunkScaledWindows;
    seedRtt(rttMs: number): void;
    setLimits(maxStreamBytes: number, maxSessionBytes: number): void;
    setChunkSize(nextChunkSize: number): void;
    flushInflight(): void;
    tryWrite(streamId: number, bytes: Uint8Array): boolean;
    waitWritable(streamId: number, bytes?: number): Promise<void>;
    bufferedSendBytes(): number;
    bufferedReceiveBytes(): number;
    /** Rolling-window data-plane loss telemetry; optional line filter. */
    telemetry(line?: string): ArqTelemetry;
    /** Drop rolling-window entries for one line (or all lines when omitted). */
    forgetTelemetry(line?: string): void;
    private pruneTelemetry;
    private noteRetransmit;
    private hasCapacity;
    private wakeWritable;
    resume(streamId: number): void;
    private isRetired;
    private admit;
    private retire;
    private admissionError;
    private rememberRetired;
    private maybeClose;
    private armProgress;
    private startReset;
    private trySendFrame;
    private ensureTx;
    private currentAck;
    private effectiveInitialRto;
    private recordRttSampleValue;
    private onFragmentAcked;
    private armRto;
    private onStreamRto;
    private pump;
    private onRto;
    private onData;
    private clearSackTimer;
    private flushPendingSack;
    private sendImmediateSack;
    private flush;
    private sendSack;
    private onSack;
    private applyCumulative;
    private settleFragment;
    private settle;
    private teardownTx;
}
//# sourceMappingURL=arq.d.ts.map