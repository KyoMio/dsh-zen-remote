import type { IncomingMessage, ServerResponse } from 'node:http';
import type { AdminAdmission } from './admin-routes.js';
import type { LogRingEntry } from './log-ring.js';
import type { FetchRouteInterceptDiagnostics } from './fetch-route-intercept.js';
import type { CurrentSessionRead, InterceptDiagnostics } from './intercept.js';
import type { PluginRouteInterceptDiagnostics } from './plugin-route-intercept.js';
import type { PeerEngine } from './peer/engine.js';
import { PairingOAuthClient } from './peer/pairing-oauth.js';
import type { BridgeStatus } from './plugin-bridge.js';
import type { RelayClient } from './relay-client.js';
import type { RelayPool } from './relay-pool.js';
import type { TelemetryClient } from './telemetry/client.js';
export declare const CLIENT_ROUTE_PREFIX = "/_dsh/zen-remote/client";
export declare const CLIENT_CLAIM_ROUTE = "/_dsh/zen-remote/client/claim";
export declare const CLIENT_STATUS_ROUTE = "/_dsh/zen-remote/client/status";
export declare const CLIENT_RECONNECT_ROUTE = "/_dsh/zen-remote/client/reconnect";
/** POST: the browser's NETWORK-RESTORED hint.
 *
 * Why this route exists: the host half runs in a plain Node process with no
 * OS network events, and the browser half cannot touch the relay client's
 * memory across the HTTP boundary. So the browser — the only place that can
 * observe `online`/`visibilitychange` — reports the hint here, and the host
 * turns it into ONE controlled probe + reconnect.
 *
 * Deliberately narrower than `reconnect`:
 *  - it first runs `probeHealth()` (authenticated GET /ping); a hint NEVER
 *    alone proves the link is back (`navigator.onLine === true` is not
 *    evidence);
 *  - only a successful probe advances to `networkRestored()`, which itself
 *    refuses outside `offline` and inside its 3s anti-storm gap;
 *  - it answers the probe outcome so the page can log/annotate it.
 *
 * It NEVER changes state by itself: `probeHealth` is read-only, and
 * `networkRestored` is the same controlled path the settings button uses. */
export declare const CLIENT_NETWORK_HINT_ROUTE = "/_dsh/zen-remote/client/network-hint";
export declare const CLIENT_REMOTE_STATUS_ROUTE = "/_dsh/zen-remote/client/remote-status";
/** GET: the redacted diagnostic report (CU-3, SPEC 方案 C) — `_meta`,
 * `config`, `status`, optional `gateway`, `logs` plates, assembled by
 * {@link assembleDebugReport} and safe to paste into a GitHub issue. Mounted
 * on BOTH roles (each answers its own report); a request that arrived
 * through the gateway is refused BEFORE dispatch (the wizard's via wall) —
 * diagnostics are a machine-local export, and the gateway must never be able
 * to fetch this machine's report for its own device table either. */
export declare const CLIENT_DEBUG_REPORT_ROUTE = "/_dsh/zen-remote/client/debug-report";
export declare const CLIENT_TELEMETRY_PREVIEW_ROUTE = "/_dsh/zen-remote/client/telemetry-preview";
export declare const CLIENT_TELEMETRY_ACK_ROUTE = "/_dsh/zen-remote/client/telemetry-ack";
export declare const CLIENT_TELEMETRY_STEP_ROUTE = "/_dsh/zen-remote/client/telemetry-step";
export declare const CLIENT_UNSHARE_ROUTE = "/_dsh/zen-remote/client/unshare";
export declare const CLIENT_CURRENT_SESSION_ROUTE = "/_dsh/zen-remote/client/current-session";
export declare const CLIENT_UNPAIR_ROUTE = "/_dsh/zen-remote/client/unpair";
/** Prefix of the peer-role management routes (PG-9). All of them sit behind
 * the same walls as the rest of the prefix, PLUS the via-marker wall before
 * dispatch: a request wearing the gateway's marker came from a remote
 * device, and NO remote device may read or write this machine's peer state.
 * The POSTs additionally run the same-origin gate; every answer is free of
 * key material (`privateKeyHex`, the invite's `joinKey`). */
export declare const CLIENT_PEER_PREFIX = "/_dsh/zen-remote/client/peer";
export declare const CLIENT_PEER_STATUS_ROUTE = "/_dsh/zen-remote/client/peer/status";
export declare const CLIENT_PEER_JOIN_ROUTE = "/_dsh/zen-remote/client/peer/join";
export declare const CLIENT_PEER_LEAVE_ROUTE = "/_dsh/zen-remote/client/peer/leave";
export declare const CLIENT_PEER_TOGGLE_MOUNT_ROUTE = "/_dsh/zen-remote/client/peer/toggle-mount";
export declare const CLIENT_PEER_TRUST_ROUTE = "/_dsh/zen-remote/client/peer/trust";
export declare const CLIENT_PEER_REPROBE_ROUTE = "/_dsh/zen-remote/client/peer/reprobe";
export declare const CLIENT_PEER_DISMISS_REVOKED_ROUTE = "/_dsh/zen-remote/client/peer/dismiss-revoked";
export declare const CLIENT_PEER_PAIRING_ROUTE = "/_dsh/zen-remote/client/peer/pairing";
export declare const CLIENT_HTTP_ROUTE_PREFIX = "/_dsh/zen-remote/client/http/";
export type FetchLike = (url: string | URL, init?: RequestInit) => Promise<Response>;
export interface ClientHandlerOptions {
    admit: (req: IncomingMessage) => AdminAdmission;
    /** The plugin ROW as apply() received it — `serverUrl` / `deviceToken` are
     * volatile, so they must be read through this at request time, never
     * snapshotted at registration. */
    getRowConfig: () => unknown;
    fetchImpl?: FetchLike;
    probeTimeoutMs?: number;
    getServiceProbe?: () => Record<string, unknown>;
    getRelayClient?: () => RelayClient | undefined;
    /** MS-5 POOL mode: the multi-server relay pool. When present it REPLACES
     * the row-driven single-client facts everywhere: the paired list (not the
     * row's serverUrl/deviceToken) is the truth, claim pairs straight into the
     * pool (the token never reaches the browser), unpair/reconnect address
     * pool entries, and status / remote-status report the whole list (the
     * top level keeps the FIRST entry's fields so the existing page keeps
     * rendering). The single-`getRelayClient` form above stays exactly as it
     * was for the old wiring and the tests. */
    pool?: RelayPool;
    getPluginBridgeStatusForServer?: (serverId: string | undefined, client: RelayClient) => BridgeStatus[];
    getIntercept?: () => InterceptDiagnostics | undefined;
    getFetchRouteIntercept?: () => FetchRouteInterceptDiagnostics | undefined;
    getPluginRouteIntercept?: () => PluginRouteInterceptDiagnostics | undefined;
    getPluginBridgeStatus?: () => BridgeStatus[];
    remoteStatusOnly?: boolean;
    onCurrentSession?: (read: CurrentSessionRead, reportedLang?: 'zh' | 'en') => void;
    lang?: 'zh' | 'en' | (() => 'zh' | 'en') | undefined;
    getLogSnapshot?: () => readonly LogRingEntry[];
    getGatewaySummary?: () => Record<string, unknown> | Promise<Record<string, unknown>>;
    getProfileName?: () => string | undefined;
    getPluginVersion?: () => string;
    /** PG-2: the live pairing cap (`resolveConfig`'s `maxServers`), read PER
     * REQUEST — the field is volatile and deliberately not a restart field, so
     * a change reaches the next request without any reload. POOL-mode mounts
     * do NOT read this for the cap (PG-2-fix): status and the claim pre-check
     * follow {@link effectiveMaxServers}, i.e. `pool.maxServers()` — the one
     * synthesis that folds the peer mode's network cap in, matching what
     * `pool.pair()` enforces. This getter answers only as the fallback for a
     * mount without a pool, or a pool predating the getter (test stubs).
     * Missing answers the historic constant 8. */
    getMaxServers?: () => number;
    getPeerEngine?: () => PeerEngine | undefined;
    getPeerIdentityError?: () => string | undefined;
    getPeerNetwork?: () => {
        gatewayHttpOrigin: string;
        joinKey?: string | undefined;
    } | undefined;
    getPeerNetworkOrigin?: () => string | undefined;
    officialPairingOrigin?: string | undefined;
    pairingStateFile?: string | undefined;
    /** Shared renewable pairing-credential manager. When supplied, every
     * client handler (web + CLI IPC + VAPID sync) coordinates refreshes through
     * this one instance instead of constructing a private client. */
    pairingClient?: PairingOAuthClient | undefined;
    getHostedDiagnostics?: () => Record<string, unknown> | undefined;
    telemetry?: TelemetryClient | undefined;
}
export type ClientHandler = (req: IncomingMessage, res: ServerResponse) => Promise<void>;
/**
 * Build the client route handler for one plugin row. The returned handler
 * owns the full response lifecycle of every request under
 * {@link CLIENT_ROUTE_PREFIX} and never throws.
 */
export declare function createClientHandler(options: ClientHandlerOptions): ClientHandler;
//# sourceMappingURL=client-routes.d.ts.map