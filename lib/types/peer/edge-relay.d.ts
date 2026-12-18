import type { ArqTelemetry } from './arq.js';
type EdgeObservation = {
    origin: string;
    generation: number;
    stun: unknown;
    maxFrameBytes: number;
};
export interface RelaySendLine {
    relayId: string;
    generation: number;
}
export interface EdgePingSample {
    rttMs: number;
    p50Ms: number;
    rttvarMs: number;
    lossRate: number;
    scoreMs: number;
    egressTag: string | null;
    relayId: string | null;
    identityVerified: boolean;
}
export interface EdgeProbeRejection {
    identityRejected: true;
}
export type EdgeProbeInput = number | Partial<EdgePingSample> | EdgeProbeRejection;
export type RelayEdgeProbe = {
    relayId: string;
    name?: string;
    rttMs: number | null;
    p50Ms?: number;
    rttvarMs?: number;
    lossRate?: number;
    scoreMs?: number;
    vantageMismatch?: boolean;
    stickyPenaltyMs?: number;
    ejected?: boolean;
    identityRejected?: boolean;
};
export interface EdgeDataPlaneSample {
    relayId?: string;
    generation?: number;
    lineKey?: string;
    lossRate?: number;
    sentFrames?: number;
    lostFrames?: number;
    retransmits?: number;
    windowMs?: number;
}
export interface EdgeTransportStall {
    relayId?: string;
    idleMs?: number;
    reason?: string;
}
export interface ProbeContext {
    relayId: string;
    signal: AbortSignal;
    deadlineAt: number;
}
export interface EdgeProbeResult {
    sample: EdgePingSample | null;
    identityRejected: boolean;
}
export declare function relayLineKey(relayId: string, generation: number): string;
export interface RelayLineReporterHost {
    readonly relayId: string | null;
    readonly generation: number | undefined;
    activeSendLines(relayId: string): RelaySendLine[];
    routeLine(nodeId: string): RelaySendLine | null;
    resetDataPlaneWindow(relayId: string): void;
    reportDataPlaneSample(sample: EdgeDataPlaneSample): void;
}
/**
 * Keeps ARQ telemetry bookkeeping keyed by the actual send route line
 * (relayId + route generation). Only lines matching the current receive edge
 * are queried; route/local generation changes clear stale windows and reset
 * the edge-relay sustained-loss timer.
 */
export declare class RelayLineReporter {
    #private;
    constructor(host: RelayLineReporterHost, collect: (lineKey: string) => ArqTelemetry | null, forget: (lineKey: string) => void);
    routeChanged(nodeId: string): void;
    report(): void;
    reset(): void;
}
/**
 * Measure edge RTT directly over node:http/https (bypassing HTTP_PROXY/HTTPS_PROXY).
 * Runs two sequential pings on a dedicated keep-alive socket and returns the second
 * sample when available so cold-start TCP/TLS handshake latency does not skew selection.
 */
export declare function probeEdgePing(origin: string): Promise<number | null>;
/**
 * Warm up the keep-alive connection, then take a small burst of timed pings.
 * Returns the composite score `p50 + 2 * rttvar + lossRate * 1000` plus the
 * edge headers observed on the responses. A slow-but-healthy edge stops the
 * burst early instead of counting budget exhaustion as loss.
 */
export declare function probeEdgeSampleResult(origin: string, options?: {
    samples?: number;
    perSampleTimeoutMs?: number;
    budgetMs?: number;
    expectedRelayId?: string;
    signal?: AbortSignal;
    deadlineAt?: number;
}): Promise<EdgeProbeResult>;
export declare function probeEdgeSample(origin: string, options?: {
    samples?: number;
    perSampleTimeoutMs?: number;
    budgetMs?: number;
    expectedRelayId?: string;
    signal?: AbortSignal;
    deadlineAt?: number;
}): Promise<EdgePingSample | null>;
export declare class PeerEdgeRelay {
    #private;
    private readonly opts;
    constructor(opts: {
        identity: {
            nodeId: string;
            publicKeyHex: string;
            privateKeyHex: string;
        };
        control: (message: Record<string, unknown>) => void;
        receive: (bytes: Buffer) => void;
        onHostedFrame?: (bytes: Buffer) => void;
        routeChanged: (nodeId: string) => void;
        receiveRouteChanged: (edge: EdgeObservation | null) => void;
        onSenderFrameLimit?: (maxFrameBytes: number) => void;
        probeImpl?: (origin: string, context?: ProbeContext) => Promise<EdgeProbeInput | null>;
        vantagePenaltyMs?: number;
        happyEyeballsDelayMs?: number;
        probeRoundDeadlineMs?: number;
    });
    get relayId(): string | null;
    get preferredRelayId(): string | null;
    get generation(): number | undefined;
    get stunRoute(): EdgeObservation | null;
    get maxFrameBytes(): number;
    get probes(): readonly RelayEdgeProbe[];
    /**
     * The client's own STUN-mapped egress tag. Edges whose ping header tag
     * differs from it are observed through a proxy egress (split tunnel).
     */
    setLocalEgressTag(tag: string | null): void;
    /**
     * Closed-loop data-plane loss report for the active receiver. A sustained
     * >=8% loss over 10s adds a sticky strike; brief hiccups reset cleanly.
     */
    reportDataPlaneSample(sample: EdgeDataPlaneSample): void;
    /** Repeated keepalive pong timeouts on the active receiver count as a strike. */
    reportTransportStall(sample?: EdgeTransportStall): void;
    /**
     * Pin a manually chosen relay edge (`relayId`) or restore automatic RTT
     * selection (`null`), triggering an immediate switch when the catalog is
     * already loaded.
     */
    setPreferredRelay(relayId: string | null): void;
    handle(message: Record<string, unknown>): boolean;
    removePeer(nodeId: string): void;
    refresh(): void;
    /** Reset the sustained-loss window for a relay edge (generation/route change). */
    resetDataPlaneWindow(relayId: string): void;
    /** Current valid send-route line for one peer node, if any. */
    routeLine(nodeId: string): RelaySendLine | null;
    /** Active send-route lines whose relay matches the given edge. */
    activeSendLines(relayId: string): RelaySendLine[];
    sendHostedFrame(bytes: Uint8Array): boolean;
    trySendLine(bytes: Uint8Array): RelaySendLine | null;
    trySend(bytes: Uint8Array): boolean;
    reset(): void;
}
export {};
//# sourceMappingURL=edge-relay.d.ts.map