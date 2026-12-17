import { type HostedIceServer } from './guidance.js';
interface NdcIceServerObject {
    hostname: string;
    port: number;
    username?: string;
    password?: string;
    relayType?: 'TurnUdp' | 'TurnTcp' | 'TurnTls';
}
export interface HostedDirectSignalRequest {
    deviceId: string;
    offerSdp: string;
    offerType?: string;
    candidates?: Array<{
        candidate: string;
        sdpMid?: string | null;
    }>;
    stunServers?: string[];
    iceServers?: HostedIceServer[];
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
    getIceServers?: () => HostedIceServer[];
    gatherTimeoutMs?: number;
    onLog?: (msg: string) => void;
}
/**
 * Convert WebRTC-shaped iceServers into node-datachannel's config shape:
 * STUN stays a URL string, TURN becomes a native object so credentials are
 * never re-encoded into the URL and TLS/TCP/UDP relay type is explicit.
 */
export declare function toNdcIceServers(servers: HostedIceServer[]): (string | NdcIceServerObject)[];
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
export {};
//# sourceMappingURL=direct-bridge.d.ts.map