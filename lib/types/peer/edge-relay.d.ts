type EdgeObservation = {
    origin: string;
    generation: number;
    stun: unknown;
};
export type RelayEdgeProbe = {
    relayId: string;
    rttMs: number | null;
};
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