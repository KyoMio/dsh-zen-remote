import type { PairingOAuthRecord } from '../state-store.js';
export interface PairingOAuthStorage {
    load(): PairingOAuthRecord | undefined;
    save(record: PairingOAuthRecord): void;
    clear(): void;
    /** Optional atomic conditional clear inside one state-file write door. */
    clearIfMatches?(expected: PairingOAuthRecord): void;
}
export interface PairingOAuthClientOptions {
    now?: () => number;
    random?: () => number;
    heartbeatMs?: number;
    backoffMs?: readonly number[];
    earlyExpiryCapMs?: number;
}
export declare class PairingError extends Error {
    readonly code: string;
    readonly status: number;
    constructor(code: string, status?: number);
}
interface Flow {
    gateway: URL;
    abort: AbortController;
    deadline: number;
    state: 'pending' | 'ready' | 'denied' | 'expired' | 'canceled' | 'failed';
    timer?: ReturnType<typeof setTimeout>;
    requestId?: string;
    deviceCode?: string;
    token?: string;
    refreshToken?: string;
    refreshExpiresAt?: number;
    grantId?: string;
    generation: number;
    earlyExpiryMs: number;
    renewAt: number;
    /** Set after a failed/denied interactive handshake so syncFromStorage does
     * not resurrect older disk credentials as if the new handshake succeeded. */
    holdStorage?: boolean;
}
export interface PairingStatus {
    state: Flow['state'] | 'idle';
    expiresAt: number | null;
}
export interface PairingNetwork {
    id: string;
    name: string;
    admissionMode: 'key' | 'manual' | 'both';
    frozen?: boolean;
}
export declare function parsePairingGateway(value: unknown): URL;
export declare class PairingOAuthClient {
    #private;
    private readonly fetchImpl;
    private readonly storage?;
    constructor(fetchImpl?: typeof fetch, storage?: PairingOAuthStorage | undefined, options?: PairingOAuthClientOptions);
    start(input: {
        gateway: unknown;
        deviceName: string;
        mode: 'browser' | 'device';
    }): Promise<{
        authorizationUrl: string;
        userCode?: string;
        expiresAt: number;
    }>;
    startBackgroundRenewal(): void;
    dispose(): void;
    status(): PairingStatus;
    status(options: {
        refresh: true;
        respectBackoff?: boolean;
    }): Promise<PairingStatus>;
    ensureReady(options?: {
        respectBackoff?: boolean;
    }): Promise<PairingStatus>;
    /** Last storage I/O failure observed by safe load/save/clear wrappers. */
    get storageError(): string | undefined;
    /** Drop the in-memory flow without revoking or clearing the stored token.
     * A caller that observes a changed stored record calls this so the next
     * request reloads the current gateway/token instead of reusing a ready
     * flow bound to the previous account. */
    reset(): void;
    networks(options?: {
        respectBackoff?: boolean;
    }): Promise<PairingNetwork[]>;
    profile(options?: {
        respectBackoff?: boolean;
    }): Promise<{
        email: string;
    }>;
    relays(networkId: string, options?: {
        respectBackoff?: boolean;
    }): Promise<unknown[]>;
    create(name: string, admissionMode?: PairingNetwork['admissionMode']): Promise<PairingNetwork>;
    rename(networkId: string, name: string): Promise<PairingNetwork>;
    permit(networkId: string, publicKey: string): Promise<{
        gateway: URL;
        permit: string;
    }>;
    cancel(options?: {
        onlyIfPending?: boolean;
    }): Promise<void>;
}
export {};
//# sourceMappingURL=pairing-oauth.d.ts.map