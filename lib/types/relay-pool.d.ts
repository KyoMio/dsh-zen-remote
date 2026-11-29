/**
 * The multi-server relay connection pool (MS-2): up to {@link MAX_PAIRED_SERVERS}
 * `RelayClient` instances, one per paired server in the state file, replacing
 * the single row-driven client the client role used to keep. The paired
 * list itself lives in `zen-remote-state.json` (src/state-store.ts — MS-1's
 * three-in-one file); this module owns the LIVE half: start, handshake
 * bookkeeping, re-pair, unpair, and the second dedupe layer's teardown.
 *
 * Two bookkeeping paths meet here. When one client's handshake lands, the
 * handshake facts (serverId/serverName/deviceName) are persisted onto its
 * state-file record — `recordServerHandshake` also REMOVES any other record
 * that carries the same serverId (the same server re-paired under a new
 * address), and this module stops that stale entry's client and announces it
 * with `reason: 'dedupe'`. Removals the USER makes go out with
 * `reason: 'unpair'`.
 *
 * Display names: several servers report the same `serverName` (the default is
 * just the hostname), so the merged sidebar would show N identical rows.
 * {@link deriveDisplayServerNames} numbers duplicates in pairing order
 * (`home-1`, `home-2`, …) and leaves unique names bare; a rename that removes
 * the collision removes the suffixes with it, because the derivation is
 * recomputed on every `entries()` read.
 *
 * The clients themselves are the plain T23a relay clients — their getters
 * read the pool's in-memory record per request, so a re-pair only updates
 * that record and calls `credentialsChanged()`. `createClient` is injectable:
 * the tests drive the whole lifecycle without a socket.
 */
import type { ConfigSource } from './config.js';
import { createRelayClient } from './relay-client.js';
import type { RelayClient, RelayClock, RelayState } from './relay-client.js';
import { MAX_PAIRED_SERVERS } from './state-store.js';
export interface ServerNameEntry {
    entryId: string;
    serverName: string;
    serverUrl: string;
}
/**
 * The display name of every entry: a trimmed non-empty `serverName` is the
 * base, otherwise the server URL. Bases appearing once keep their name; bases
 * appearing twice or more are numbered `-1`, `-2`, `-3`… in `entries` order
 * (pairing order). Pure — recomputed whenever the pool is asked for entries,
 * so a rename that removes a collision removes the suffixes too.
 */
export declare function deriveDisplayServerNames(entries: readonly ServerNameEntry[]): Map<string, string>;
export interface RelayPoolEntryView {
    entryId: string;
    serverUrl: string;
    serverId: string | undefined;
    serverName: string | undefined;
    displayName: string;
    client: RelayClient;
    createdAt: number;
}
/** Why an entry left the pool: the user removed it, a handshake proved it
 * a stale duplicate of another entry pointing at the same server — or it
 * was a peer-network virtual mount the engine unmounted (PG-8). */
export type RelayPoolRemovalReason = 'unpair' | 'dedupe' | 'virtual' | 'virtual-offline';
export interface RelayPoolOptions {
    stateFile: string;
    legacySource?: () => {
        serverUrl?: string;
        deviceToken?: string;
    } | undefined;
    /** This side's own interface fingerprints (T42), handed to every client.
     * May be async (the real wiring computes against the typert registry,
     * which loads package by package); the clients await it per handshake. */
    computeOwnFingerprints: () => Record<string, string> | Promise<Record<string, string>>;
    fetchImpl?: typeof fetch;
    clock?: RelayClock;
    requestTimeoutMs?: number;
    createClient?: typeof createRelayClient;
    onStateChange?: (event: {
        entryId: string;
        serverId?: string;
        state: RelayState;
        lastError?: string;
    }) => void;
    onServerRemoved?: (removed: {
        entryId: string;
        serverId?: string;
        reason: RelayPoolRemovalReason;
    }) => void;
    getMaxServers?: () => number;
    getMaxServersSource?: () => ConfigSource | undefined;
    getPeerNetworkCap?: () => number | undefined;
    /** Peer mode: do not load or migrate persisted `client`-mode paired servers
     * from `zen-remote-state.json` — only virtual network mounts belong in the
     * pool while running as `peer`, so old non-network records never occupy
     * display names (`-1`/`-2`) or leave stale sidebar workspaces. */
    skipPersistedServers?: boolean;
}
export interface RelayPool {
    entries(): RelayPoolEntryView[];
    /** The EFFECTIVE pairing cap right now (PG-2): the locally configured
     * `maxServers` (its getter is live), except in peer mode under a network-
     * reported `maxPeersFromGateway`, where a default-layer config takes the
     * gateway's remote capacity (total minus self) and a user-chosen one is only
     * lowered by it. */
    maxServers(): number;
    getByEntryId(entryId: string): RelayPoolEntryView | undefined;
    getByServerId(serverId: string): RelayPoolEntryView | undefined;
    pair(input: {
        serverUrl: string;
        token: string;
        deviceId?: string;
        deviceName?: string;
    }): Promise<{
        ok: true;
        entry: RelayPoolEntryView;
        replaced: boolean;
    } | {
        ok: false;
        code: 'invalid-url' | 'limit-reached';
    }>;
    unpair(entryId: string): boolean;
    unpairAll(): number;
    /** Mount one MEMORY-ONLY virtual entry (PG-8, PeerEngine): its client
     * reaches a joined peer through the mux's `fetchImpl` — the E2EE virtual
     * HTTP adapter — and its `serverId` is the peer's nodeId, which is what
     * the `zr~<serverId>~` virtual session ids carry. Never touches the state
     * file, never runs the handshake dedupe, never counts against `pair()`'s
     * disk cap. */
    mountVirtual(input: {
        entryId: string;
        serverId: string;
        serverName: string;
        fetchImpl: typeof fetch;
    }): RelayPoolEntryView;
    unmountVirtual(entryId: string, options?: {
        transient?: boolean;
    }): boolean;
    updateVirtualName(entryId: string, serverName: string): boolean;
    isVirtual(entryId: string): boolean;
    /** One entry's immediate reconnect, or every `offline` client's. Answers
     * whether any attempt was started. */
    reconnect(entryId?: string): Promise<boolean>;
    /** One authenticated ping per `offline` client; the reachable ones get
     * `networkRestored()` (the controlled fast-path back online). */
    probeAndRestoreAll(): Promise<{
        reachable: boolean;
        reconnected: boolean;
    }>;
    /** Forward a device rename to every paired server (T59). */
    queueDeviceNameAll(name: string): void;
    stop(): void;
}
export declare function createRelayPool(options: RelayPoolOptions): RelayPool;
export { MAX_PAIRED_SERVERS };
//# sourceMappingURL=relay-pool.d.ts.map