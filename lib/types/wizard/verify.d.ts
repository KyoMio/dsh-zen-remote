import type { ZenRemoteConfig } from '../config.js';
import { type HostPathOutcome } from './probe.js';
export interface VerificationManagerOptions {
    gatewayBase: string | (() => string);
    getValues: () => ZenRemoteConfig;
    probe?: (publicUrl: string) => Promise<HostPathOutcome>;
    runtimeReady?: () => boolean | Promise<boolean>;
    fetchImpl?: typeof fetch;
    timeoutMs?: number;
    now?: () => number;
}
export type VerificationStartResult = {
    ok: true;
    pairingCode: string;
    desktopPairingCode?: string;
    publicUrl: string;
    expiresAt: number;
    probeWarning?: unknown;
} | {
    ok: false;
    reason: 'no-public-url' | 'bad-public-url' | 'runtime-not-ready' | 'gateway-unreachable' | 'probe-failed' | 'pair-refused';
    detail?: unknown;
};
export type VerificationCheckResult = {
    result: 'not-started';
} | {
    result: 'stale';
} | {
    result: 'code-expired';
} | {
    result: 'pending';
} | {
    result: 'cookie-insecure';
    deviceId: string;
} | {
    result: 'pass';
    deviceId: string;
    at: number;
};
/**
 * The config fingerprint a session binds to: any drift between start and
 * check means the verified URL is no longer the deployed URL.
 */
export declare function verificationFingerprint(values: ZenRemoteConfig, gatewayPort: number | null): string;
export interface VerificationManager {
    start(input: {
        publicUrl: unknown;
        probeOnly?: boolean;
        allowUnprobed?: boolean;
    }): Promise<VerificationStartResult>;
    check(options?: {
        code?: string;
    }): Promise<VerificationCheckResult>;
    hasSession(): boolean;
}
export declare function createVerificationManager(options: VerificationManagerOptions): VerificationManager;
//# sourceMappingURL=verify.d.ts.map