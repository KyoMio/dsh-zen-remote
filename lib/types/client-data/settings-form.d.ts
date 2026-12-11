import { type PluginBridgeStatusView } from './plugin-bridge.ts';
import type { HostedPwaGuidance, HostedPwaTunnelMode } from '../hosted-pwa/guidance.ts';
export type { HostedPwaGuidance, HostedPwaTunnelMode };
export type ConfigSource = 'env' | 'row' | 'file' | 'default';
export interface AdminDevice {
    id: string;
    name: string;
    role: 'web' | 'desktop-client';
    kind: 'auto' | 'phone' | 'desktop';
    createdAt: number;
    lastSeen: number;
    ua?: string;
    hasPush: boolean;
    pushEnabled?: boolean;
}
export interface AdminPairing {
    code: string;
    expiresAt: number;
    role: 'web' | 'desktop-client';
}
export interface HostedPendingApproval {
    id: string;
    name: string;
    ua: string;
    ip: string;
    createdAt: number;
    expiresAt: number;
}
export interface GatewayHostedStatus {
    enabled: boolean;
    mode?: HostedPwaTunnelMode;
    port?: number | null;
    maxConns?: number;
    activeConns?: number;
    certLoaded?: boolean;
    ready?: boolean;
    routeId?: string | null;
    fqdn?: string | null;
    publicUrl?: string | null;
    autoApproveSameAccount?: boolean;
    pendingApprovals?: HostedPendingApproval[];
}
export interface GatewayStatus {
    state?: string;
    port?: number;
    target?: string;
    devices?: AdminDevice[];
    pairing?: AdminPairing | null;
    pushSubscriptions?: number;
    hosted?: GatewayHostedStatus | null;
}
export interface AdminStatusBody {
    ok?: boolean;
    gateway?: GatewayStatus | null;
    gatewayReachable?: boolean;
    gatewayStatus?: number | null;
    config?: {
        values?: Record<string, unknown>;
        sources?: Record<string, string>;
    };
    viaGateway?: boolean;
    dshVersion?: string;
    remoteEnvironmentsSupported?: boolean;
    hostedGuidance?: HostedPwaGuidance | null;
}
export declare const ADMIN_STATUS_ROUTE = "/_dsh/zen-remote/admin/status";
export declare const ADMIN_PAIR_ROUTE = "/_dsh/zen-remote/admin/pair";
export declare const ADMIN_ACTION_ROUTE = "/_dsh/zen-remote/admin/action";
export declare const ADMIN_PUSH_TEST_ROUTE = "/_dsh/zen-remote/admin/push-test";
export declare const ADMIN_PLUGIN_BRIDGE_ROUTE = "/_dsh/zen-remote/admin/plugin-bridge";
export declare const ADMIN_HOSTED_TICKET_ROUTE = "/_dsh/zen-remote/admin/hosted-ticket";
export declare const CLIENT_CLAIM_ROUTE = "/_dsh/zen-remote/client/claim";
export declare const CLIENT_STATUS_ROUTE = "/_dsh/zen-remote/client/status";
export declare const CLIENT_RECONNECT_ROUTE = "/_dsh/zen-remote/client/reconnect";
export declare const CLIENT_UNPAIR_ROUTE = "/_dsh/zen-remote/client/unpair";
export declare const CLIENT_DEBUG_REPORT_ROUTE = "/_dsh/zen-remote/client/debug-report";
export declare const CLIENT_TELEMETRY_PREVIEW_ROUTE = "/_dsh/zen-remote/client/telemetry-preview";
export declare const CLIENT_TELEMETRY_ACK_ROUTE = "/_dsh/zen-remote/client/telemetry-ack";
export declare const CLIENT_TELEMETRY_STEP_ROUTE = "/_dsh/zen-remote/client/telemetry-step";
export interface TelemetryPreviewPayloadItem {
    sentAt: number;
    endpoint: string;
    outcome?: 'ok' | 'http_error' | 'network_error';
    httpStatus?: number;
    batch: Record<string, unknown>;
}
export interface TelemetryPreviewBody {
    ok?: boolean;
    enabled?: boolean;
    effectiveEnabled?: boolean;
    optedOut?: boolean;
    prompted?: boolean;
    envDisabled?: boolean;
    envDisabledReason?: string;
    endpoint?: string | null;
    installHashPreview?: string;
    recentPayloads?: TelemetryPreviewPayloadItem[];
    pendingCount?: number;
    nextSampleBatch?: Record<string, unknown> | null;
    persisted?: boolean;
    applied?: boolean;
}
export declare const CLIENT_PEER_STATUS_ROUTE = "/_dsh/zen-remote/client/peer/status";
export declare const CLIENT_PEER_JOIN_ROUTE = "/_dsh/zen-remote/client/peer/join";
export declare const CLIENT_PEER_PAIRING_ROUTE = "/_dsh/zen-remote/client/peer/pairing";
export declare const CLIENT_PEER_LEAVE_ROUTE = "/_dsh/zen-remote/client/peer/leave";
export declare const CLIENT_PEER_TOGGLE_MOUNT_ROUTE = "/_dsh/zen-remote/client/peer/toggle-mount";
export declare const CLIENT_PEER_TRUST_ROUTE = "/_dsh/zen-remote/client/peer/trust";
export declare const CLIENT_PEER_REPROBE_ROUTE = "/_dsh/zen-remote/client/peer/reprobe";
export declare const CLIENT_PEER_DISMISS_REVOKED_ROUTE = "/_dsh/zen-remote/client/peer/dismiss-revoked";
export declare const MAX_PAIRED_SERVERS = 8;
export declare const CLIENT_CONFIG_ROUTE = "/_dsh/mobile-nav/client-config";
export interface ClientConfigBody {
    role?: unknown;
    turnFoldDesktop?: boolean;
    keyboardLiftRatio?: number;
    keyboardLiftMaxPx?: number;
    keyboardSafetyPadPx?: number;
}
export declare const DEVICE_TOKEN_FIELD = "deviceToken";
/**
 * The `GET /_dsh/zen-remote/client/status` body, exactly as
 * src/client-routes.ts answers it: `serverUrl` is present only once a token
 * exists (the unpaired answer is `{ state: 'unpaired' }` alone). The token
 * itself never rides any status response. The T43 diagnostics fields ride
 * only on a failed live connect of a wired relay client; `intercept` (T23b)
 * and `compat` (T42) are rendered only when the body carries them — earlier
 * servers answer neither.
 */
export interface ClientStatusBody {
    /** The probe vocabulary (`connected` / `unreachable` / `revoked` /
     * `unexpected`), the row's two own answers (`unpaired` / `invalid-url`),
     * the relay verdicts (`revoked` / `incompatible`) — and, since the
     * relay-wired route reports the relay client's own state verbatim, the
     * `online` / `offline` words too ({@link deriveClientStatusView} maps
     * them; T55). */
    state?: string;
    serverUrl?: string;
    serverName?: unknown;
    nextRetryAt?: unknown;
    lastError?: unknown;
    /**
     * The SERVER's record of THIS device's name (T59, presence-gated like the
     * diagnostics fields — older servers answer without it). The settings page
     * follows it into the row while the user is not editing the field.
     */
    deviceName?: unknown;
    /** T23b request-interceptor diagnostics (provisional shape; presence-gated). */
    intercept?: unknown;
    /** T42 relay compat diagnostics: `{ identical: string[], different:
     * string[], unavailable: string[], incompatibleCalls: { time: number,
     * endpoint: string, code: string }[] }` (presence-gated). */
    compat?: unknown;
    /** PB-2: the per-plugin bridge verdicts (`BridgeStatus[]` verbatim,
     * presence-gated — older servers answer without it). */
    pluginBridge?: unknown;
    /** PB-4: the plugin-route interception's diagnostics (presence-gated —
     * a host role or a refused install may still answer it; a server without
     * the field never does). */
    pluginRouteIntercept?: unknown;
    /** RD-6: the upload-redirect service probe (presence-gated — an older
     * plugin answers without it). */
    serviceProbe?: unknown;
    /** MS-6: the pool list, one row per paired server (`poolStatusBodyOf`'s
     * `servers`), presence-gated like every diagnostic field — a pre-MS-5
     * server (or the row-probe fallback) answers without it. */
    servers?: unknown;
    maxServers?: unknown;
}
export interface ClientDiagFailureView {
    time: number;
    method: string;
    code: string;
}
export interface ClientInterceptView {
    installed: boolean;
    reasons: string[];
    recentFailures: ClientDiagFailureView[];
}
export interface ClientCompatView {
    mismatchedGroups: string[];
    recentCalls: ClientDiagFailureView[];
}
export interface ClientServerView {
    entryId: string;
    serverId: string;
    serverUrl: string;
    serverName: string;
    displayName: string;
    state: ClientConnectionView['state'];
    nextRetryAt: number | undefined;
    lastError: string;
    compat: ClientCompatView | undefined;
    pluginBridge: PluginBridgeStatusView[];
}
export interface ClientConnectionView {
    state: 'unpaired' | 'connected' | 'revoked' | 'unreachable' | 'unexpected' | 'invalid-url' | 'incompatible';
    serverUrl: string;
    serverName: string;
    /** Verbatim from the body when it carried a finite number; the countdown
     * math happens at render time against the live clock. */
    nextRetryAt: number | undefined;
    lastError: string;
    deviceName: string;
    intercept: ClientInterceptView | undefined;
    compat: ClientCompatView | undefined;
    pluginBridge: PluginBridgeStatusView[] | undefined;
    pluginRouteIntercept: {
        installed: boolean;
        reasons: string[];
    } | undefined;
    uploadProbe: Readonly<Record<string, unknown>> | undefined;
    servers: readonly ClientServerView[];
    maxServers: number;
    limitReached: boolean;
}
export declare function deriveClientStatusView(body: ClientStatusBody): ClientConnectionView;
/**
 * The peer/status body's sync-readiness counts (PS-3a). Additive and optional —
 * an older body without the block stays `undefined`; invalid counts degrade
 * field-by-field to `undefined`.
 */
export interface PeerSyncReadinessView {
    readyCount?: number | undefined;
    mountedCandidateCount?: number | undefined;
    candidateCount?: number | undefined;
    ignoredCount?: number | undefined;
    mismatchCount?: number | undefined;
}
export interface PeerStatusView {
    configured: boolean;
    nodeId: string;
    gatewayState: string;
    identityError?: string | undefined;
    deniedReason?: string | undefined;
    pauseReason?: 'member' | 'quota' | undefined;
    relayQuotaExhausted?: boolean | undefined;
    networkId: string | undefined;
    gatewayOrigin: string | undefined;
    relayRoute?: string;
    preferredRelayId?: string | null;
    natType?: string;
    relayEdgeProbes?: Array<{
        relayId: string;
        name?: string;
        rttMs: number | null;
    }>;
    maxPeers: number | undefined;
    /** PC-11a: this machine's EFFECTIVE remote-mount cap, verbatim from the
     * body when it carried a safe integer in the config's own 1..64 band
     * (PC-11a-fix1). `undefined` on an older body — or a fractional/out-of-band
     * one — means UNKNOWN, never derived from `maxPeers - 1` (which would paper
     * over a local explicit cap the old answer simply did not carry) and never
     * the settings constant either. */
    maxServers: number | undefined;
    /** PC-11a: this machine's actual mounted remotes — the body's count when it
     * carried a non-negative safe integer, otherwise the explicit `mounted`
     * flags of the rows, and only when EVERY row carries one (PC-11a-fix1: a
     * list with missing/ambiguous flags stays unknown instead of reading its
     * unknowns as unmounted; an explicit empty list is a real zero). Never the
     * discovered-online rows and never the network's occupied seats. */
    mountedCount: number | undefined;
    /** PC-11a: `mountedCount >= maxServers` once BOTH facts are known (an
     * over-cap stock after a downscale reads `true`); `undefined` while the
     * cap is unknown — `false` would claim room that may not exist. */
    limitReached: boolean | undefined;
    peers: PeerStatusDeviceView[];
    directCapMs: number | undefined;
    /** PC-14a: the sync-readiness block (the third light's data). `undefined`
     * on an older body — never guessed from the peers rows. */
    sync: PeerSyncReadinessView | undefined;
    revokedNotice?: PeerRevokedNoticeView | undefined;
    versionSync?: PeerVersionSyncView | undefined;
}
export interface PeerVersionSyncView {
    pluginVersion: string;
    gatewayVersion: string | null;
    recommendedGatewayVersion: string;
    wireCompatLevel: number;
    gatewayOutdated: boolean;
    pluginOutdated: boolean;
    newerPluginVersion: string | null;
    inferredLegacyGateway: boolean;
    gatewayConsoleUrl: string | null;
}
export interface PeerRevokedNoticeView {
    deviceName: string;
    gatewayHost: string;
    networkId: string;
    reason: string;
    revokedAt: number;
}
export interface PeerStatusDeviceView {
    nodeId: string;
    name: string;
    mounted: boolean;
    path: PeerDevicePathView;
    rttMs: number | null;
    /** The smoothed UDP measurement while a peer is (or was) direct-ready —
     *  null before the first sample. Rides the demoted note. */
    directRttMs: number | null;
    directDemoted: boolean;
    /** Why it was demoted; null when not demoted or on an older host. Only
     *  `rtt-cap` (or null with directDemoted) reads as "over the cap". */
    directDemoteReason: PeerDirectDemoteReasonView | null;
}
export type PeerDirectDemoteReasonView = 'rtt-cap' | 'path-lost' | 'peer-relay';
export declare function isRttCapDemotion(device: Pick<PeerStatusDeviceView, 'directDemoted' | 'directRttMs' | 'directDemoteReason'>): boolean;
export type PeerDevicePathView = 'lan' | 'p2p' | 'relay' | 'mismatch' | 'offline';
export declare function derivePeerStatusView(body: unknown): PeerStatusView;
export declare function debugExportFileName(role: 'host' | 'client' | 'peer', now: Date): string;
export type ClientStatusLine = {
    kind: 'connectedName';
    serverName: string;
} | {
    kind: 'connected';
    serverUrl: string;
} | {
    kind: 'offlineRetry';
    seconds: number;
} | {
    kind: 'offlineRetrySoon';
} | {
    kind: 'unreachable';
} | {
    kind: 'revoked';
} | {
    kind: 'incompatible';
} | {
    kind: 'unexpected';
} | {
    kind: 'invalidUrl';
} | {
    kind: 'unpaired';
};
export declare function clientStatusLineOf(view: ClientConnectionView, now: number): ClientStatusLine;
export interface ClaimRouteBody {
    ok?: boolean;
    token?: unknown;
    deviceId?: unknown;
    deviceName?: unknown;
    /** MS-8: the pool entry the pairing landed in (pool-mode answers carry it;
     * the legacy single-server answer carries `token` instead and no
     * `entryId` — the token never reaches the browser in pool mode). The
     * wizard records it as the step-3 selected server. */
    entryId?: unknown;
    serverUrl?: unknown;
    code?: string;
    message?: string;
    retryAfterMs?: number;
}
/** The gateway's 32-character unambiguous pairing-code alphabet (no 0/O/1/I/L)
 * and fixed 8-character length (`lib/lan-gate-server.cjs:330-335`). */
export declare const PAIRING_CODE_ALPHABET = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";
export declare const PAIRING_CODE_LENGTH = 8;
/** What the pairing-code box keeps as its draft: uppercase, restricted to the
 * 32-character pairing-code alphabet (excluding 0/O/1/I/L and symbols), and
 * capped at 8 characters. */
export declare function normalizePairingCode(input: string): string;
export interface CanSubmitClientPairingVerdict {
    allowed: boolean;
    /** The typed address names an already-paired server — the claim will
     * UPDATE that entry's token in place, not add a ninth one. */
    isOverwrite: boolean;
    /** A NEW address while the pool is full (`servers.length >= maxServers`):
     * the claim must not even leave the page (the route would answer
     * `limit-reached`). An overwrite never sets this. */
    blockedByLimit: boolean;
}
export declare function canSubmitClientPairing(input: {
    pairUrl: string;
    pairCode: string;
    servers: readonly ClientServerView[];
    maxServers?: number;
    busy?: boolean;
    deviceNameInvalid?: boolean;
}): CanSubmitClientPairingVerdict;
export interface ClientActivationReloadInput {
    wasEffectiveClient: boolean;
    nowClientRole: boolean;
    savedOrPaired: boolean;
    streamInterceptAlreadyActive?: boolean;
}
export declare function shouldReloadAfterClientActivation(input: ClientActivationReloadInput): boolean;
export declare function awaitClientStatusReady(fetchFn?: typeof fetch, maxMs?: number, intervalMs?: number): Promise<void>;
/**
 * Latest-wins sequencing for the status loads: every request takes a ticket,
 * and only the newest ticket may still apply its result. An earlier request
 * that answers LATE is dropped, so a stale body can never overwrite a fresh
 * one (a revoked device reappearing, an old "no pairing code" answer wiping
 * a just-minted code, an unpair racing a refresh).
 */
export interface LatestGate {
    next(): number;
    isLatest(ticket: number): boolean;
}
export declare function createLatestGate(): LatestGate;
/**
 * The SAVED role of the plugin row, read from the configForms snapshot's row
 * document — the settings page's FIRST role signal (T16-fix 3). The resolved
 * role an admin/status body reports is unusable here: a client deployment has
 * no admin route at all, and a stale kept body pinned the page to the old
 * role after a switch. `value` is the schema-resolved section the Host
 * accepted; a row value that only lives in the raw user layer reads from
 * there. Since T17 every row field is volatile, so the form (and this
 * snapshot) carries every stored field — `role` included, with any volatile
 * wrapper already peeled by the host's plainConfig (the dsh-settings
 * describe path calls `value.get()` recursively before the wire).
 *
 * `undefined` when NEITHER layer carries a role: the field's value lives only
 * in a lower layer (`lan-gate.config.json`) or nowhere. That is not "host" —
 * the caller falls back to the effective role the client-config route
 * reports ({@link settingsPollOf}), because a file-layer client row must
 * still render the client page.
 */
export declare function savedRowRole(snapshot: {
    value?: unknown;
    user?: unknown;
}): 'host' | 'client' | 'peer' | undefined;
export declare function settingsRoleOf(status: 'loading' | 'ready' | 'unavailable', snapshot: {
    value?: unknown;
    user?: unknown;
}, probed?: 'host' | 'client' | 'peer'): 'unknown' | 'host' | 'client' | 'peer';
export declare function settingsPollOf(status: 'loading' | 'ready' | 'unavailable', snapshot: {
    value?: unknown;
    user?: unknown;
}, probed?: 'host' | 'client' | 'peer'): 'none' | 'admin' | 'client';
/**
 * The row fields whose changed value reloads the plugin row after a save —
 * re-exported from src/restart-fields.ts, the single list the host half's
 * restart watcher fingerprints too (T17b collapsed the two copies; the leaf
 * module is dependency-free so the client bundler can inline it). Only the
 * fields this page edits can ever stage a draft here — `targetPort` /
 * `pushEvents` are not page fields — but the list is the full shared set so
 * a host-side change surfaces in the diff.
 */
export { RESTART_FIELDS } from '../restart-fields.ts';
export type SettingsFormOp = {
    op: 'set';
    path: string[];
    value: unknown;
} | {
    op: 'unset';
    path: string[];
};
export interface SettingsFormScopeSnapshot {
    status: 'loading' | 'ready' | 'unavailable';
    value: Record<string, unknown> | undefined;
    base: unknown;
    user: unknown;
    /** Revision fencing the next write; sent back as `expectedRevision`. */
    revision: number | undefined;
    writable: boolean;
}
export interface SettingsFormScope {
    getSnapshot(): SettingsFormScopeSnapshot;
    subscribe(listener: () => void): () => void;
    mutate(ops: readonly SettingsFormOp[], expectedRevision?: number): Promise<boolean>;
}
export interface DescribeSecret {
    path: string[];
    set: boolean;
}
export interface ConfigFormsDescribe {
    getSnapshot(): {
        view?: {
            namespaces?: ReadonlyArray<{
                ns: string;
                secrets?: ReadonlyArray<DescribeSecret>;
            }>;
        };
    };
    subscribe(listener: () => void): () => void;
}
export interface ConfigFormsLike {
    get(entryId: string): SettingsFormScope;
    describe(): ConfigFormsDescribe;
    whileServed(namespaces: readonly string[], register: (served: ReadonlySet<string>) => () => void): () => void;
}
export type SettingsFieldWrite = {
    kind: 'set';
    value: unknown;
} | {
    kind: 'clear';
};
export interface SettingsFieldSpec {
    field: string;
    format(value: unknown): string;
    parse(text: string): SettingsFieldWrite | undefined;
}
export declare function textField(field: string): SettingsFieldSpec;
export declare function intField(field: string, min: number, max: number): SettingsFieldSpec;
export declare function hoursField(field: string, max: number): SettingsFieldSpec;
export declare function nameField(field: string, max: number): SettingsFieldSpec;
export declare function claimDeviceNameOf(displayText: string, fallback: string): string;
export declare function oneOfField(field: string, options: readonly string[]): SettingsFieldSpec;
export declare function boolField(field: string, defaultValue?: boolean): SettingsFieldSpec;
export declare function consentField(field: string): SettingsFieldSpec;
export type SettingsFieldName = 'role' | 'host' | 'port' | 'trustedProxies' | 'rateLimit' | 'vapidSubject' | 'pushSummary' | 'pushTurnEnd' | 'pushTool' | 'pushEnabled' | 'pushSessionName' | 'pushDebounceMs' | 'lang' | 'logLevel' | 'serverName' | 'idleHours' | 'autoShareNewSessions' | 'allowRemoteEnvironments' | 'hideInactiveRemoteWorkspaces' | 'telemetryEnabled' | 'pluginBridgeConsent';
export declare const SERVER_NAME_MAX = 40;
export declare const IDLE_HOURS_MAX = 8760;
export declare const SETTINGS_FIELDS: readonly SettingsFieldSpec[];
export declare function localOpsAllowed(view: SettingsView | undefined): boolean;
export interface SettingsFieldView {
    value: unknown;
    source: ConfigSource;
    locked: boolean;
    fromFile: boolean;
    savedRowInvalid: boolean;
}
export interface SettingsDeviceView {
    id: string;
    name: string;
    role: 'web' | 'desktop-client';
    kind: 'auto' | 'phone' | 'desktop';
    lastSeen: number;
    hasPush: boolean;
    pushEnabled: boolean;
}
export interface SettingsPairingView {
    code: string;
    role: 'web' | 'desktop-client';
    remainingSeconds: number;
}
export interface SettingsView {
    available: boolean;
    role: 'host' | 'client' | 'peer';
    viaGateway: boolean;
    gatewayReachable: boolean;
    gatewayPort: number | undefined;
    gatewayTarget: string | undefined;
    gatewayStatus: number | null;
    gatewayAbnormal: boolean;
    fields: Record<SettingsFieldName, SettingsFieldView>;
    devices: SettingsDeviceView[];
    pairing: SettingsPairingView | null;
}
export interface DeriveSettingsOptions {
    now?: number;
    rowUser?: unknown;
}
export declare function deriveSettingsView(status: AdminStatusBody, options?: DeriveSettingsOptions): SettingsView;
export interface SettingsFormShellState {
    available: boolean;
    writable: boolean;
    dirty: boolean;
    invalid: boolean;
    saving: boolean;
    failed: boolean;
}
export interface SettingsFieldState {
    text: string;
    overridden: boolean;
    invalid: boolean;
    /** A clear is staged: the box keeps showing the CURRENT value — the next
     * layer's value only exists after the save — and the field renders the
     * "reverts on save" hint instead of a fake preview. */
    cleared: boolean;
    locked: boolean;
}
export interface SettingsSecretFieldState {
    configured: boolean;
}
export interface ZenRemoteFormState extends SettingsFormShellState {
    scopeStatus: 'loading' | 'ready' | 'unavailable';
    role: SettingsFieldState;
    host: SettingsFieldState;
    port: SettingsFieldState;
    trustedProxies: SettingsFieldState;
    rateLimit: SettingsFieldState;
    vapidSubject: SettingsFieldState;
    pushSummary: SettingsFieldState;
    pushTurnEnd: SettingsFieldState;
    pushTool: SettingsFieldState;
    pushEnabled: SettingsFieldState;
    pushSessionName: SettingsFieldState;
    pushDebounceMs: SettingsFieldState;
    lang: SettingsFieldState;
    logLevel: SettingsFieldState;
    serverName: SettingsFieldState;
    idleHours: SettingsFieldState;
    autoShareNewSessions: SettingsFieldState;
    allowRemoteEnvironments: SettingsFieldState;
    hideInactiveRemoteWorkspaces: SettingsFieldState;
    telemetryEnabled: SettingsFieldState;
    /** The consent map's staged state (PB-5). No text control renders it — the
     * 插件桥 toggles stage the next map wholesale — but its `invalid` flag
     * (a malformed draft) still gates the save like any field's. */
    pluginBridgeConsent: SettingsFieldState;
    deviceToken: SettingsSecretFieldState;
    /** A restart-required field ({@link RESTART_FIELDS}) has a staged change a
     * save would actually write: the save will move the row and the host
     * reloads it, briefly restarting the gateway — the page shows the reload
     * note while this is true. Since T17b it is not merely "a draft exists":
     * a draft equal to the displayed effective value is no change at all, an
     * invalid draft blocks the save instead of saving anything, and an
     * env-locked field never stages (nor counts if locked after staging). */
    restartPending: boolean;
}
export declare class ZenRemoteSettingsForm {
    private readonly listeners;
    private readonly staged;
    private readonly lockedFields;
    /** Fields whose saved row value `admin/status` reported invalid
     * (savedRowInvalid): those display the RAW stored value instead of the
     * resolved one, so the user can see (and fix) what they actually wrote. */
    private readonly rowInvalidFields;
    private readonly scope;
    private readonly secretConfigured;
    private baseline;
    private probedRole;
    private saving;
    private failed;
    private stagedRevision;
    private cache;
    private readonly unsubscribe;
    constructor(scope: SettingsFormScope, secretConfigured?: () => boolean);
    getSnapshot(): ZenRemoteFormState;
    subscribe(listener: () => void): () => void;
    refresh(): void;
    setLockedFields(fields: Iterable<string>): void;
    setRowInvalidFields(fields: Iterable<string>): void;
    rowValue(field: string): unknown;
    scopeStatus(): 'loading' | 'ready' | 'unavailable';
    statusPoll(): 'none' | 'admin' | 'client';
    setProbedRole(role: 'host' | 'client' | 'peer' | undefined): void;
    savedRoleIsClient(): boolean;
    savedRoleIsPeer(): boolean;
    rowRoleKnown(): boolean;
    writeClientPairing(serverUrl: string, token: string, deviceName: string): Promise<boolean>;
    clearDeviceToken(): Promise<boolean>;
    writeField(field: SettingsFieldName, value: unknown): Promise<boolean>;
    discardField(field: string): void;
    hasDraft(field: string): boolean;
    private directWrite;
    setBaseline(values: unknown): void;
    stage(field: string, text: string): void;
    resetField(field: string): void;
    discard(): void;
    rowUser(): Record<string, unknown>;
    canSave(): boolean;
    save(): Promise<boolean>;
    dispose(): void;
    private noteStage;
    private stored;
    private displayValue;
    private anyInvalid;
    private plan;
    private project;
    private publish;
}
export declare function versionDismissKey(kind: 'gateway' | 'plugin', consoleOrigin: string, targetVersion: string): string;
export interface PeerVersionPromptPlan {
    showGateway: boolean;
    showPlugin: boolean;
    gatewayVersion: string | null;
    gatewayTarget: string;
    gatewayDismissKey: string | null;
    pluginVersion: string;
    pluginTarget: string | null;
    pluginDismissKey: string | null;
    consoleUrl: string | null;
    inferredLegacyGateway: boolean;
}
export declare function shouldShowPeerVersionPrompt(view: PeerStatusView | undefined, isDismissed: (key: string) => boolean): PeerVersionPromptPlan;
export declare const REMOTE_ENVIRONMENTS_MIN_DSH_VERSION = "0.2.3-alpha.4";
export type RemoteEnvironmentsSupportStatus = 'supported' | 'unsupported' | 'unknown';
export type RemoteEnvironmentsUnsupportedReason = 'version-too-old' | 'capability-missing' | null;
export interface RemoteEnvironmentsSupport {
    status: RemoteEnvironmentsSupportStatus;
    canEnable: boolean;
    unsupported: boolean;
    unknown: boolean;
    reason: RemoteEnvironmentsUnsupportedReason;
    dshVersion: string | null;
    minVersion: string;
}
export declare function deriveRemoteEnvironmentsSupport(input: {
    dshVersion?: unknown;
    remoteEnvironmentsSupported?: unknown;
} | null | undefined): RemoteEnvironmentsSupport;
export interface RemoteEnvironmentsControlState {
    checked: boolean;
    disabled: boolean;
    canEnable: boolean;
    canDisable: boolean;
    authorizedWhileUnavailable: boolean;
}
export declare function resolveRemoteEnvironmentsControl(enabled: boolean, support: RemoteEnvironmentsSupport, baseDisabled: boolean): RemoteEnvironmentsControlState;
export type RemoteEnvironmentsHintKey = 'wizard.allowRemoteEnvironmentsHint' | 'settings.fieldAllowRemoteEnvironmentsHint' | 'settings.remoteEnvsUnsupportedHint' | 'settings.remoteEnvsUnsupportedHintUnknown' | 'settings.remoteEnvsServiceMissingHint' | 'settings.remoteEnvsUnconfirmedHint' | 'settings.remoteEnvsAuthorizedUnsupportedHint' | 'settings.remoteEnvsAuthorizedUnsupportedUnknownHint' | 'settings.remoteEnvsAuthorizedUnconfirmedHint';
export type RemoteEnvironmentsBadgeKey = 'settings.remoteEnvsMinVersionBadge' | 'settings.remoteEnvsAuthorizedBadge' | 'settings.remoteEnvsUnavailableBadge' | 'settings.remoteEnvsUnconfirmedBadge';
export interface RemoteEnvironmentsPresentation {
    hintKey: RemoteEnvironmentsHintKey;
    hintParams?: Record<string, string>;
    badgeKeys: readonly RemoteEnvironmentsBadgeKey[];
}
export declare function resolveRemoteEnvironmentsPresentation(enabled: boolean, support: RemoteEnvironmentsSupport, surface: 'wizard' | 'settings'): RemoteEnvironmentsPresentation;
export declare function shouldShowLegacyGatewayModal(view: PeerStatusView | undefined, options: {
    sessionDismissed: boolean;
    permanentDismissed: boolean;
}): boolean;
export type HostedPwaGuidanceReasonKey = 'wizard.peer.pwaGuideExternalUnconfigured' | 'wizard.peer.pwaGuideCertMissingWildcard' | 'wizard.peer.pwaGuideCertWildcardMismatch' | 'wizard.peer.pwaGuideHttpPublicUrl' | 'wizard.peer.pwaGuideDisabled';
export interface HostedPwaPresentation {
    readyUrl: string | null;
    readyMode: HostedPwaTunnelMode | null;
    guidanceReasonKey: HostedPwaGuidanceReasonKey | null;
    guidance: HostedPwaGuidance | null;
    tutorialUrl: string | null;
    consoleUrl: string | null;
}
export declare function resolveHostedPwaPresentation(input: {
    role: 'host' | 'peer' | 'client' | string | undefined;
    hostedStatus: GatewayHostedStatus | null | undefined;
    hostedGuidance: HostedPwaGuidance | null | undefined;
}): HostedPwaPresentation;
//# sourceMappingURL=settings-form.d.ts.map