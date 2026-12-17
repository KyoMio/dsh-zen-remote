export type HostedPwaTunnelMode = 'tls-passthrough' | 'gateway-tls';
export interface HostedIceServer {
    urls: string | string[];
    username?: string;
    credential?: string;
}
export interface ParsedIceUrl {
    scheme: 'stun' | 'stuns' | 'turn' | 'turns';
    host: string;
    port: number;
    transport: 'udp' | 'tcp';
}
export interface HostedPwaGuidance {
    mode: HostedPwaTunnelMode;
    status: 'ready' | 'unconfigured_external' | 'disabled' | 'misconfigured' | string;
    reason: string | null;
    tlsMode: 'native' | 'external' | string | null;
    baseDomain: string | null;
    suggestedBaseDomain: string | null;
    tutorialUrl: string | null;
    gatewayConsoleUrl?: string | null;
    fqdn?: string | null;
    publicUrl?: string | null;
    updatedAt?: number;
}
export declare function parseHostedPwaGuidance(raw: unknown): HostedPwaGuidance | null;
export declare function normalizeStunServerList(raw: unknown): string[];
export declare const MAX_ICE_SERVERS = 16;
export declare const MAX_ICE_URLS_PER_SERVER = 8;
export declare const MAX_STUN_SERVERS = 16;
export declare function parseIceUrl(raw: unknown): ParsedIceUrl | null;
export declare function normalizeIceServerList(raw: unknown): HostedIceServer[];
//# sourceMappingURL=guidance.d.ts.map