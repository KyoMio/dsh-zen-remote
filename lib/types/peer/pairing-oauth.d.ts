import type { PairingOAuthRecord } from '../state-store.js';
export interface PairingOAuthStorage {
    load(): PairingOAuthRecord | undefined;
    save(record: PairingOAuthRecord): void;
    clear(): void;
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
    constructor(fetchImpl?: typeof fetch, storage?: PairingOAuthStorage | undefined);
    start(input: {
        gateway: unknown;
        deviceName: string;
        mode: 'browser' | 'device';
    }): Promise<{
        authorizationUrl: string;
        userCode?: string;
        expiresAt: number;
    }>;
    status(): {
        state: Flow['state'] | 'idle';
        expiresAt: number | null;
    };
    /** Drop the in-memory flow without revoking or clearing the stored token.
     * A caller that observes a changed stored record calls this so the next
     * request reloads the current gateway/token instead of reusing a ready
     * flow bound to the previous account. */
    reset(): void;
    networks(): Promise<PairingNetwork[]>;
    profile(): Promise<{
        email: string;
    }>;
    relays(networkId: string): Promise<unknown[]>;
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