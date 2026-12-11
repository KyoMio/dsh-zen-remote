export type HostedPwaTunnelMode = 'tls-passthrough' | 'gateway-tls';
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
//# sourceMappingURL=guidance.d.ts.map