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
export interface EdgeProbePingOptions {
    timeoutMs: number;
    signal?: AbortSignal;
    deadlineAt: number;
}
export interface EdgeProbePingReply {
    rttMs: number;
    relayId: string | null;
    egressTag: string | null;
}
export type EdgeProbePingImpl = (origin: URL, options: EdgeProbePingOptions) => Promise<EdgeProbePingReply | null>;
export interface EdgeProbeOptions {
    samples?: number;
    warmupTimeoutMs?: number;
    perSampleTimeoutMs?: number;
    budgetMs?: number;
    expectedRelayId?: string;
    publicOnly?: boolean;
    pingImpl?: EdgeProbePingImpl;
    signal?: AbortSignal;
    deadlineAt?: number;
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
 * Validate one edge origin before probing. Only canonical origins are
 * accepted: `https:` with no credentials/path/query/hash, or loopback `http:`
 * for local edges and tests. `requirePublic` additionally refuses loopback,
 * private, link-local, metadata and single-label/local hostnames; the server
 * routes that accept browser-supplied relay lists use it together with the
 * public-address-only DNS lookup below so DNS rebinding cannot reach private
 * networks.
 */
export declare function validateEdgeProbeOrigin(origin: string, options?: {
    requirePublic?: boolean;
}): URL | null;
/**
 * Measure edge RTT directly over node:http/https (bypassing HTTP_PROXY/HTTPS_PROXY).
 * Runs a cold warm-up with its own budget (DNS + TCP + TLS handshake) whose
 * latency is discarded, then returns the first steady keep-alive sample when
 * available.
 */
export declare function probeEdgePing(origin: string): Promise<number | null>;
/**
 * B2 probe: a cold-connection warm-up phase with its own budget (DNS + TCP +
 * TLS handshake, first-packet cold latency discarded) followed by a steady
 * keep-alive phase sampling the requested number of hot RTTs (default 3) on
 * the same HTTP/1.1 connection. Returns the composite score
 * `p50 + 2 * rttvar + lossRate * 1000` plus the edge headers observed on the
 * responses. A slow-but-healthy edge stops the burst early instead of
 * counting budget exhaustion as loss.
 */
export declare function probeEdgeSampleResult(origin: string, options?: EdgeProbeOptions): Promise<EdgeProbeResult>;
export declare function probeEdgeSample(origin: string, options?: EdgeProbeOptions): Promise<EdgePingSample | null>;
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