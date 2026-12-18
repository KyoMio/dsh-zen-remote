import { isOfficialGatewayHost } from '../peer/crypto.js';
export { isOfficialGatewayHost };
import { type HostedIceServer, type HostedPwaGuidance, type HostedPwaTunnelMode } from './guidance.js';
export interface HostedAssignment {
    enabled: boolean;
    mode?: HostedPwaTunnelMode;
    status?: string;
    reason?: string | null;
    tlsMode?: string | null;
    baseDomain?: string | null;
    suggestedBaseDomain?: string | null;
    tutorialUrl?: string | null;
    publicUrl?: string | null;
    routeId?: string;
    generation?: number;
    fqdn?: string;
    homeRelayId?: string | null;
    leaseUntil?: number;
    ready?: boolean;
    authorizeUrl?: string;
    statusUrl?: string;
    vapidSubject?: string;
    stunServers?: string[];
    iceServers?: HostedIceServer[];
}
export interface HostedCertOrder {
    orderId: string;
    routeId: string;
    fqdn: string;
    status: 'queued' | 'dns_pending' | 'validating' | 'ready' | 'failed';
    certId: string | null;
    certPem: string | null;
    certChainPem?: string | null;
    ariId?: string | null;
    ariCertId?: string | null;
    expiresAt: number | null;
    error: string | null;
}
export declare function isOfficialGatewayOrigin(gatewayOrigin: string | null | undefined, expectedOrigin: string | null | undefined): boolean;
export interface HostedPwaManagerOptions {
    dshHome: string;
    identity: {
        nodeId: string;
        publicKeyHex: string;
        privateKeyHex: string;
    };
    getContext: () => {
        gatewayOrigin: string | null;
        networkId: string | null;
        relayId: string | null;
        generation: number | undefined;
    };
    getLocalGatewayPort: () => number | null;
    getHostedSecret: () => string;
    allowedGatewayOrigin?: string;
    allowedModes?: readonly HostedPwaTunnelMode[];
    fetchImpl?: typeof fetch;
    now?: () => number;
    syncIntervalMs?: number;
    pollIntervalMs?: number;
    onAssignment?: (assignment: HostedAssignment) => void;
    onGuidance?: (guidance: HostedPwaGuidance | null) => void;
    locale?: () => 'zh' | 'en';
    onLog?: (line: string) => void;
}
export declare class HostedPwaManager {
    #private;
    private readonly opts;
    constructor(opts: HostedPwaManagerOptions);
    get assignment(): HostedAssignment | null;
    start(): void;
    stop(): void;
    syncNow(): Promise<HostedAssignment | null>;
    clearLocalRoute(): Promise<void>;
    syncOnce(): Promise<HostedAssignment | null>;
    redeemGrant(grant: string, routeIdOverride?: string): Promise<{
        ok: boolean;
        sameAccount?: boolean;
        autoApprove?: boolean;
        deviceLabel?: string | null;
        reason?: string;
    }>;
}
//# sourceMappingURL=manager.d.ts.map