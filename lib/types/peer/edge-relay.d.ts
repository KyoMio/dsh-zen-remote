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
}
export type EdgeProbeInput = number | Partial<EdgePingSample>;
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
};
export interface EdgeDataPlaneSample {
    relayId?: string;
    generation?: number;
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
    sendHostedFrame(bytes: Uint8Array): boolean;
    trySendLine(bytes: Uint8Array): RelaySendLine | null;
    trySend(bytes: Uint8Array): boolean;
    reset(): void;
}
export {};
//# sourceMappingURL=edge-relay.d.ts.map