type EdgeObservation = {
    origin: string;
    generation: number;
    stun: unknown;
    maxFrameBytes: number;
};
export type RelayEdgeProbe = {
    relayId: string;
    name?: string;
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
        onHostedFrame?: (bytes: Buffer) => void;
        routeChanged: (nodeId: string) => void;
        receiveRouteChanged: (edge: EdgeObservation | null) => void;
        onSenderFrameLimit?: (maxFrameBytes: number) => void;
        probeImpl?: (origin: string) => Promise<number | null>;
    });
    get relayId(): string | null;
    get preferredRelayId(): string | null;
    get generation(): number | undefined;
    get stunRoute(): EdgeObservation | null;
    get maxFrameBytes(): number;
    get probes(): readonly RelayEdgeProbe[];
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
    trySend(bytes: Uint8Array): boolean;
    reset(): void;
}
export {};
//# sourceMappingURL=edge-relay.d.ts.map