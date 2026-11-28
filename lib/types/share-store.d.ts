/** One row of the table, as `list()` reports it. */
export interface ShareEntry {
    sessionId: string;
    /** When remote was first enabled (repeat `share` does not move it). */
    sharedAt: number;
    /** Last activity the caller announced via `touch()` (or busy-end). */
    lastActivityAt: number;
    /** Memory-only: never persisted, always false after a restart. */
    busy: boolean;
}
/** Why a session left the table. `manual` = server-side close, `client` =
 * desktop-client close, `idle` = automatic idle shutdown. */
export type UnshareReason = 'manual' | 'client' | 'idle';
export type ShareEvent = {
    type: 'shared';
    sessionId: string;
} | {
    type: 'unshared';
    sessionId: string;
    reason: UnshareReason;
};
export interface ShareStoreOptions {
    /** Absolute path of the persistence file. */
    file: string;
    /** Idle budget in hours; must be 0 < x ≤ 8760, anything else falls back
     * to 48. Changeable later via `setIdleHours`. */
    idleHours: number;
    /** Injectable clock; defaults to Date.now. */
    now?: () => number;
}
export interface ShareStore {
    /** Enable remote for a session. True when newly shared; false when it was
     * already shared (sharedAt stays put, lastActivityAt refreshes to now). */
    share(sessionId: string): boolean;
    /** Remove a session from the table. True when it was actually removed. */
    unshare(sessionId: string, reason: UnshareReason): boolean;
    /** Whether the session itself is in the table (inheritance NOT applied). */
    isShared(sessionId: string): boolean;
    /** Whether the session is reachable for remote access: itself shared, or
     * some ancestor within 16 `parentOf` hops shared. */
    isAccessible(sessionId: string, parentOf: (id: string) => string | undefined): boolean;
    /** Announce activity. No-op for sessions not in the table. */
    touch(sessionId: string): void;
    /** Announce running/waiting state. No-op for sessions not in the table.
     * busy true→false restarts the idle clock from now. */
    setBusy(sessionId: string, busy: boolean): void;
    /** Close every expired session now. Returns the closed ids, sorted. */
    sweep(): string[];
    /** undefined when not shared; Infinity while busy; otherwise how many ms
     * are left before this session would idle out (never negative). */
    remainingMs(sessionId: string): number | undefined;
    /** Snapshot of the table, sharedAt ascending (ties broken by id). */
    list(): ShareEntry[];
    /** Replace the idle budget. Invalid values are ignored; takes effect
     * immediately for subsequent sweep/remainingMs calls. */
    setIdleHours(hours: number): void;
    /** Observe share/unshare events. Listener errors are swallowed. Returns
     * an unsubscribe function. */
    subscribe(listener: (event: ShareEvent) => void): () => void;
}
export declare function createShareStore(options: ShareStoreOptions): ShareStore;
//# sourceMappingURL=share-store.d.ts.map