import type { IncomingMessage, ServerResponse } from 'node:http';
import type { ConfigSource, VapidSubjectStatus, ZenRemoteConfig } from './config.js';
import type { BridgeRegistry } from './plugin-bridge.js';
import type { RelayGateway } from './relay-server.js';
import type { AgentStatusLike } from './share-ops.js';
import type { ShareStore } from './share-store.js';
import type { HostedPwaGuidance } from './hosted-pwa/guidance.js';
import type { PeerEngineStatus } from './peer/engine.js';
/** Prefix all admin routes live under (one webServer prefix registration). */
export declare const ADMIN_ROUTE_PREFIX = "/_dsh/zen-remote/admin";
export declare const ADMIN_STATUS_ROUTE = "/_dsh/zen-remote/admin/status";
export declare const ADMIN_PAIR_ROUTE = "/_dsh/zen-remote/admin/pair";
export declare const ADMIN_ACTION_ROUTE = "/_dsh/zen-remote/admin/action";
export declare const ADMIN_PUSH_TEST_ROUTE = "/_dsh/zen-remote/admin/push-test";
export declare const ADMIN_SHARES_ROUTE = "/_dsh/zen-remote/admin/shares";
export declare const ADMIN_PLUGIN_BRIDGE_ROUTE = "/_dsh/zen-remote/admin/plugin-bridge";
export declare const ADMIN_HOSTED_TICKET_ROUTE = "/_dsh/zen-remote/admin/hosted-ticket";
export type AdminAdmission = {
    readonly peer: unknown;
} | {
    readonly rejection: 401 | 403 | 503;
};
/** Map an admission refusal status to the wire error code across host routes. */
export declare function admitRejectionCode(rejection: 401 | 403 | 503): 'unauthorized' | 'forbidden' | 'service-unavailable';
export interface AdminConfigSnapshot {
    values: ZenRemoteConfig;
    sources: Record<keyof ZenRemoteConfig, ConfigSource>;
}
declare const INGRESS_FIELDS: readonly ["ingressMode", "ingressDomain", "ingressHttpsPort", "ingressAcmeEmail", "ingressPublicUrl"];
type IngressField = (typeof INGRESS_FIELDS)[number];
export interface AdminPublicConfig {
    values: Omit<ZenRemoteConfig, IngressField>;
    sources: Omit<Record<keyof ZenRemoteConfig, ConfigSource>, IngressField>;
}
export interface AdminHandlerOptions {
    /** The connection service's admit, injected by apply(); tests fake it. */
    admit: (req: IncomingMessage) => AdminAdmission;
    gatewayBase: string | (() => string);
    /** Fresh resolveConfig() per call — volatile row fields must not go stale,
     * and the test-push copy reads its `lang` from here per request. */
    getConfig: () => AdminConfigSnapshot;
    timeoutMs?: number;
    /** The shared-session table backing the shares routes (T33a). Absent — a
     * composition that never built the table — and both shares routes answer
     * 404 like any unknown admin path. */
    store?: ShareStore;
    /** The typertGateway service, looked up PER REQUEST through the host
     * context's reflection layer (`ctx.get`: no inject requirement, undefined
     * when the composition has none). Titles and the share action's existence
     * check go through it; a failed lookup degrades — titles are null and
     * share trusts the table alone. The lookup itself must never be allowed to
     * throw into the route, so callers wrap it. */
    typert?: () => RelayGateway | undefined;
    /** The owner Peer gateway calls are made as (DSH 0.2.1-alpha.3+); see owner-peer.ts. */
    getPeer?: () => unknown;
    listAgents?: () => readonly AgentStatusLike[];
    viewerCount?: (sessionId: string) => number;
    projectionTimeoutMs?: number;
    sessionQuery?: () => SessionQueryLike | undefined;
    /** Live DSH host version string (e.g. `0.2.3-alpha.4` or `'unknown'`). */
    getDshVersion?: () => string;
    /** Whether the running DSH host supports remote execution environments (`environmentOption/*`). */
    getRemoteEnvironmentsSupported?: () => boolean | undefined;
    /** Synchronized hosted / gateway-tls PWA diagnostic guidance for peer mode. */
    getHostedGuidance?: () => HostedPwaGuidance | null;
    getPeerStatus?: () => PeerEngineStatus | undefined;
    /** Effective VAPID subject classification (KMN-39): explicit config, the
     * official OAuth account email auto-fill, the hosted gateway fallback, or
     * the unconfigured placeholder. */
    getVapidSubjectStatus?: () => {
        status: VapidSubjectStatus;
        vapidSubject: string;
    };
    pluginBridge?: {
        registry: BridgeRegistry;
        getConsent: () => Record<string, boolean>;
        adaptedPlugins?: () => ReadonlySet<string>;
    };
}
/** The slice of the sessionQuery service the share action reads (RT
 * dsh-session-query): `observeSession` answers a caller-owned lease over an
 * immutable cut — `header` is the session's durable header — and the lease
 * is released through the standard `Symbol.dispose` protocol. Declared
 * structurally: the providing package is optional here and the tests feed
 * plain objects. */
export interface SessionObservationLike {
    header?: {
        origin?: unknown;
    } | undefined;
}
export interface SessionQueryLike {
    observeSession(sessionId: string): Promise<SessionObservationLike>;
}
export type AdminHandler = (req: IncomingMessage, res: ServerResponse) => Promise<void>;
export declare function peerOverview({ gatewayState, peers, relayQuotaExhausted }: PeerEngineStatus): {
    gatewayState: import("./peer/engine.js").PeerGatewayState;
    peerCount: number;
    directCount: number;
    relayCount: number;
    mountedCount: number;
};
/**
 * Build the admin route handler for one plugin row. The returned handler
 * owns the full response lifecycle of every request under
 * {@link ADMIN_ROUTE_PREFIX} and never throws.
 */
export declare function createAdminHandler(options: AdminHandlerOptions): AdminHandler;
export {};
//# sourceMappingURL=admin-routes.d.ts.map