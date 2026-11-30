type EdgeObservation = {
    origin: string;
    generation: number;
    stun: unknown;
};
export type RelayEdgeProbe = {
    relayId: string;
    rttMs: number | null;
};
/**
 * Measure edge RTT directly over node:http/https (bypassing HTTP_PROXY/HTTPS_PROXY).
 * Runs two sequential pings on a dedicated keep-alive socket and returns the second
 * sample when available so cold-start TCP/TLS handshake latency does not skew selection.
 */
export declare function probeEdgePing(origin: string): Promise<number | null>;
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
        routeChanged: (nodeId: string) => void;
        receiveRouteChanged: (edge: EdgeObservation | null) => void;
        probeImpl?: (origin: string) => Promise<number | null>;
    });
    get relayId(): string | null;
    get generation(): number | undefined;
    get stunRoute(): EdgeObservation | null;
    get probes(): readonly RelayEdgeProbe[];
    handle(message: Record<string, unknown>): boolean;
    removePeer(nodeId: string): void;
    refresh(): void;
    trySend(bytes: Uint8Array): boolean;
    reset(): void;
}
export {};
//# sourceMappingURL=edge-relay.d.ts.map