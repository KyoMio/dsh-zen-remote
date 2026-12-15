export declare const TELEMETRY_SCHEMA_VERSION: 1;
export declare const MAX_TELEMETRY_BATCH_EVENTS = 20;
export declare const MAX_TELEMETRY_BATCH_BYTES: number;
export declare const HEX_16_RE: RegExp;
export declare const PLUGIN_VERSION_RE: RegExp;
export declare const DSH_MINOR_RE: RegExp;
export declare const TELEMETRY_PLATFORMS: readonly ["darwin", "linux", "win32", "other"];
export type TelemetryPlatform = (typeof TELEMETRY_PLATFORMS)[number];
export declare const TELEMETRY_ARCHS: readonly ["arm64", "x64", "other"];
export type TelemetryArch = (typeof TELEMETRY_ARCHS)[number];
export declare const TELEMETRY_ROLES: readonly ["host", "client", "peer"];
export type TelemetryRole = (typeof TELEMETRY_ROLES)[number];
export declare const TELEMETRY_GATEWAY_KINDS: readonly ["official", "self_hosted", "none"];
export type TelemetryGatewayKind = (typeof TELEMETRY_GATEWAY_KINDS)[number];
export declare const TELEMETRY_INGRESS_MODES: readonly ["off", "caddy", "external", "cloudflared"];
export type TelemetryIngressMode = (typeof TELEMETRY_INGRESS_MODES)[number];
export declare const PAIRED_SERVERS_BUCKETS: readonly ["0", "1", "2-3", "4+"];
export type PairedServersBucket = (typeof PAIRED_SERVERS_BUCKETS)[number];
export declare const SHARED_SESSIONS_BUCKETS: readonly ["0", "1-5", "6-20", "21+"];
export type SharedSessionsBucket = (typeof SHARED_SESSIONS_BUCKETS)[number];
export declare const PEER_DEVICES_BUCKETS: readonly ["0", "1", "2-3", "4+"];
export type PeerDevicesBucket = (typeof PEER_DEVICES_BUCKETS)[number];
export declare const TELEMETRY_SURFACES: readonly ["web_wizard", "cli_setup", "cli_cmd"];
export type TelemetrySurface = (typeof TELEMETRY_SURFACES)[number];
export declare const TELEMETRY_SETUP_PATHS: readonly ["official_oauth", "self_hosted_invite", "caddy", "cloudflared", "external", "lan", "desktop_pair"];
export type TelemetrySetupPath = (typeof TELEMETRY_SETUP_PATHS)[number];
export declare const TELEMETRY_SETUP_STAGES: readonly ["preflight_install", "preflight_start_dsh", "role_picked", "oauth_started", "oauth_completed", "invite_entered", "caddy_setup", "cf_setup", "verify_started", "verify_completed", "device_paired", "setup_completed"];
export type TelemetrySetupStage = (typeof TELEMETRY_SETUP_STAGES)[number];
export declare const TELEMETRY_SETUP_OUTCOMES: readonly ["enter", "ok", "fail", "cancel"];
export type TelemetrySetupOutcome = (typeof TELEMETRY_SETUP_OUTCOMES)[number];
export declare const TELEMETRY_DURATION_BUCKETS: readonly ["lt1s", "1-5s", "5-30s", "30-120s", "gt120s"];
export type TelemetryDurationBucket = (typeof TELEMETRY_DURATION_BUCKETS)[number];
export declare const TELEMETRY_SUBSYSTEMS: readonly ["setup_preflight", "oauth", "wizard_caddy", "wizard_cf", "wizard_verify", "client_claim", "peer_ws", "peer_punch", "peer_relay", "hosted_pwa", "hosted_webrtc", "intercept_shape", "plugin_bridge", "push", "share_export", "sw_cache"];
export type TelemetrySubsystem = (typeof TELEMETRY_SUBSYSTEMS)[number];
export declare const TELEMETRY_ERROR_CODES: readonly ["unknown", "timeout", "network_error", "gateway_unavailable", "probe_failed", "dns_failed", "tls_error", "auth_failed", "token_invalid", "token_revoked", "token_expired", "permission_denied", "rate_limited", "version_incompatible", "key_mismatch", "quota_exceeded", "oauth_denied", "oauth_expired", "oauth_canceled", "oauth_failed", "caddy_install_failed", "caddy_start_failed", "caddy_crash_loop", "cf_install_failed", "cf_start_failed", "cf_crash_loop", "claim_rejected", "claim_role_mismatch", "ws_handshake_failed", "ws_keepalive_timeout", "ws_denied", "punch_timeout", "relay_failed", "hosted_cert_failed", "hosted_grant_failed", "hosted_splice_failed", "webrtc_failed", "shape_mismatch", "bridge_refused", "bridge_not_consented", "bridge_version_mismatch", "bridge_not_on_server", "bridge_route_denied", "bridge_offline", "push_failed", "share_export_failed", "upload_failed", "sw_cache_error", "dsh_not_running", "install_failed", "config_invalid"];
export type TelemetryErrorCode = (typeof TELEMETRY_ERROR_CODES)[number];
export interface TelemetryHeartbeatFlags {
    pushEnabled: boolean;
    pushTurnEnd: boolean;
    pushSummary: boolean;
    pushTool: boolean;
    autoShareNewSessions: boolean;
    allowRemoteEnvironments: boolean;
    hostedAutoApproveSameAccount: boolean;
    hasPluginBridgeConsent: boolean;
    hasMobilePaired: boolean;
    hasDesktopClientPaired: boolean;
}
export interface TelemetryHeartbeatBuckets {
    pairedServers: PairedServersBucket;
    sharedSessions: SharedSessionsBucket;
    peerDevices: PeerDevicesBucket;
}
export interface TelemetryDailyCounters {
    mobileVisits: number;
    shareImageExports: number;
    remoteUploads: number;
    pushesSent: number;
    cliSetupRuns: number;
    cliStatusRuns: number;
}
export interface TelemetryHeartbeatEvent {
    type: 'heartbeat';
    pluginVersion: string;
    dshMinor: string;
    platform: TelemetryPlatform;
    arch: TelemetryArch;
    role: TelemetryRole;
    gatewayKind: TelemetryGatewayKind;
    ingressMode: TelemetryIngressMode;
    flags: TelemetryHeartbeatFlags;
    buckets: TelemetryHeartbeatBuckets;
    dailyCounters: TelemetryDailyCounters;
}
export interface TelemetrySetupStepEvent {
    type: 'setup_step';
    flowId: string;
    surface: TelemetrySurface;
    role: TelemetryRole;
    path: TelemetrySetupPath;
    stage: TelemetrySetupStage;
    outcome: TelemetrySetupOutcome;
    errorCode?: TelemetryErrorCode;
    durationBucket?: TelemetryDurationBucket;
}
export interface TelemetryErrorEvent {
    type: 'error';
    subsystem: TelemetrySubsystem;
    errorCode: TelemetryErrorCode;
    httpStatus?: number;
    count: number;
    pluginVersion: string;
    dshMinor: string;
    platform: TelemetryPlatform;
    role: TelemetryRole;
}
export type TelemetryEvent = TelemetryHeartbeatEvent | TelemetrySetupStepEvent | TelemetryErrorEvent;
export interface TelemetryBatch {
    schemaVersion: 1;
    installHash: string;
    events: TelemetryEvent[];
}
export declare function parseTelemetryBatch(input: unknown): TelemetryBatch | null;
export declare function utcMonthKey(date?: Date): string;
export declare function utcDayKey(date?: Date): string;
export declare function computeInstallHash(salt: string, date?: Date): string;
export declare function bucketCount(n: number, kind: 'sessions'): SharedSessionsBucket;
export declare function bucketCount(n: number, kind?: 'small' | 'servers' | 'devices'): PairedServersBucket;
export declare function bucketDurationMs(ms: number): TelemetryDurationBucket;
export declare function normalizeDshMinor(raw: unknown): string;
export declare function normalizePluginVersion(raw: unknown): string;
export declare function normalizePlatform(raw?: string): TelemetryPlatform;
export declare function normalizeArch(raw?: string): TelemetryArch;
export declare function clampCounter(n: number, min?: number, max?: number): number;
//# sourceMappingURL=schema.d.ts.map