export interface HostedSpliceClientOptions {
    getHostedPort: () => number | null;
    getHostedSecret: () => string;
    sendFrame: (frame: Buffer) => boolean;
    maxStreams?: number;
    initialWindowBytes?: number;
    onLog?: (msg: string) => void;
}
export declare class HostedSpliceClient {
    #private;
    private readonly opts;
    constructor(opts: HostedSpliceClientOptions);
    get activeStreamCount(): number;
    handleFrame(raw: Uint8Array): boolean;
    get activeStreams(): number;
    reset(): void;
}
//# sourceMappingURL=splice-client.d.ts.map