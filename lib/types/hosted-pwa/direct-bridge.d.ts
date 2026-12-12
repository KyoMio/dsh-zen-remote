export interface HostedDirectSignalRequest {
    deviceId: string;
    offerSdp: string;
    offerType?: string;
    candidates?: Array<{
        candidate: string;
        sdpMid?: string | null;
    }>;
    stunServers?: string[];
    sessionId?: string;
    iceRestart?: boolean;
    authCookie?: string;
}
export interface HostedDirectSignalResponse {
    ok: boolean;
    sessionId?: string;
    answerSdp?: string;
    answerType?: string;
    candidates?: Array<{
        candidate: string;
        mid: string;
    }>;
    desktopHostIps?: string[];
    reason?: string;
}
export interface HostedDirectBridgeOptions {
    getTargetPort: () => number | null;
    getStunServers?: () => string[];
    gatherTimeoutMs?: number;
    onLog?: (msg: string) => void;
}
export declare const MAX_CHUNK_BYTES: number;
export declare const MAX_DC_MESSAGE_BYTES: number;
export declare function sanitizeDirectPath(rawUrl: unknown): string | null;
export declare function isHostedForbiddenPath(rawUrl: string, options?: {
    isUpgrade?: boolean;
}): boolean;
export declare function listDesktopDirectHostIps(): string[];
export declare class HostedDirectBridge {
    #private;
    private readonly opts;
    constructor(opts: HostedDirectBridgeOptions);
    isAvailable(): Promise<boolean>;
    stats(): {
        available: boolean;
        activeSessions: number;
        directRequests: number;
        blockedRequests: number;
        wsOpened: number;
    };
    handleSignal(input: HostedDirectSignalRequest): Promise<HostedDirectSignalResponse>;
    close(): void;
    revokeDevice(deviceId: string): number;
    revokeAllDevices(): number;
}
//# sourceMappingURL=direct-bridge.d.ts.map