import type { ClientServerView, PeerSyncReadinessView } from './settings-form.ts';
export declare const WIZARD_STATUS_ROUTE = "/_dsh/zen-remote/admin/wizard/status";
export declare const WIZARD_VERIFY_ROUTE = "/_dsh/zen-remote/admin/wizard/verify";
export declare const WIZARD_CF_TOKEN_ROUTE = "/_dsh/zen-remote/admin/wizard/cf-token";
export declare const WIZARD_TUNNEL_TOKEN_ROUTE = "/_dsh/zen-remote/admin/wizard/tunnel-token";
export declare const WIZARD_RELAY_PROBE_ROUTE = "/_dsh/zen-remote/admin/wizard/relay-probe";
export declare const WIZARD_CADDY_START_ROUTE = "/_dsh/zen-remote/admin/wizard/caddy/start";
export declare const WIZARD_CADDY_STOP_ROUTE = "/_dsh/zen-remote/admin/wizard/caddy/stop";
export declare const WIZARD_CADDY_STATUS_ROUTE = "/_dsh/zen-remote/admin/wizard/caddy/status";
export declare const WIZARD_TUNNEL_CHECK_ROUTE = "/_dsh/zen-remote/admin/wizard/tunnel/check-domain";
export declare const WIZARD_TUNNEL_SETUP_ROUTE = "/_dsh/zen-remote/admin/wizard/tunnel/setup";
export declare const WIZARD_TUNNEL_STOP_ROUTE = "/_dsh/zen-remote/admin/wizard/tunnel/stop";
export declare const WIZARD_TUNNEL_STATUS_ROUTE = "/_dsh/zen-remote/admin/wizard/tunnel/status";
export type CaddyState = 'running' | 'stopped' | 'never-started';
export interface TunnelExisting {
    id: string;
    name: string;
    status: string;
}
export type TunnelSetupWire = {
    ok: true;
    tunnelId: string;
    publicUrl: string;
} | {
    ok: false;
    reason: string;
    detail?: string;
    existing?: TunnelExisting[];
};
export type TunnelCheckWire = {
    ok: true;
    onCloudflare: boolean;
    zoneId: string | null;
} | {
    ok: false;
    reason: string;
    detail?: string;
};
export declare function tunnelFailureCopy(reason: string, detail?: string): {
    key: string;
    params: Record<string, string>;
};
export declare function tunnelCheckCopy(result: TunnelCheckWire): {
    key: string;
    tone: 'ok' | 'error';
};
export interface WizardStatusBody {
    ok: true;
    mode: 'off' | 'caddy' | 'external' | 'cloudflared';
    domain: string;
    httpsPort: number;
    publicUrl: string;
    cfTokenConfigured: boolean;
    tunnelTokenConfigured: boolean;
    caddyRunning: boolean;
    cloudflaredRunning: boolean;
    gatewayActualPort: number | null;
    lanAddress?: string;
    lastHostProbe: {
        result: string;
        deviceId: string | null;
        at: number | null;
    } | null;
    lastExternalVerification: {
        result: string;
        deviceId: string | null;
        at: number | null;
    } | null;
    lastForwardedSource: {
        ip: string;
        at: number;
    } | null;
}
export type WizardVerifyPoll = {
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
export type WizardVerifyStart = {
    ok: true;
    pairingCode: string;
    publicUrl: string;
    expiresAt: number;
} | {
    ok: false;
    reason: 'no-public-url' | 'bad-public-url' | 'runtime-not-ready' | 'gateway-unreachable' | 'probe-failed' | 'pair-refused';
    detail?: unknown;
};
export type WizardRole = 'host' | 'client' | 'peer';
/**
 * The row role a channel-config save writes (PG-9-fix): the phone-PWA
 * flows (Caddy / Cloudflare Tunnel / reverse proxy / LAN) run under
 * `wizardRole: 'host'`, and a peer that opened them from its lower PWA
 * section must keep its row role — writing `'host'` there would kick the
 * machine out of its virtual network. `keepPeerRole` is set exactly when
 * the user ENTERED the host-flow from a peer surface; a deliberate pick of
 * 「作为主服务端」 on the role cards clears it.
 */
export declare function targetHostSaveRole(keepPeerRole: boolean): 'host' | 'peer';
export type WizardStep = 'pick' | 'configure' | 'verify';
export type WizardPath = 'caddy' | 'external' | 'cloudflared' | 'lan';
export declare function initialStep(status: WizardStatusBody | undefined): WizardStep;
/**
 * Whether the inline overview card should render the configured status
 * dashboard instead of the first-time setup prompt. MS-6: the paired pool's
 * size is the client's first-class signal — since MS-5 a claim lands in the
 * pool store and never touches the row's `serverUrl` / `deviceToken`, so a
 * freshly multi-paired machine with an empty row must still read as
 * configured. `> 0` answers true no matter what the other inputs say; the
 * field is optional and an omitted one (or a zero) changes nothing.
 */
export declare function isWizardConfigured(input: {
    effectiveClient: boolean;
    wizardStatus: WizardStatusBody | undefined;
    pairedDeviceCount: number;
    hasSavedHostConfig: boolean;
    tokenConfigured: boolean;
    clientServerUrl: string;
    clientState: string | undefined;
    pairedServerCount?: number;
    peerConfigured?: boolean;
}): boolean;
export interface WizardFormSeed {
    domain: string;
    httpsPort: string;
    serverUrl: string;
    path: WizardPath | undefined;
}
/**
 * The configure-form seed from one wizard status projection (GW-fix-3/M1):
 * the projection (wizard/status) is the ONLY surface that carries the
 * ingress fields — admin/status strips them by design, so the form must
 * seed from here. Empty values leave the form untouched.
 */
export declare function formSeedOf(status: WizardStatusBody | undefined): WizardFormSeed;
/**
 * The reverse-proxy snippet's upstream port: the gateway's ACTUAL port as
 * the wizard runtime reports it, falling back to the configured default
 * 3088 when no status has landed yet (GW-fix-3/M2).
 */
export declare function upstreamPortOf(status: WizardStatusBody | undefined): number;
export declare function stepAfterPick(): WizardStep;
export declare function isValidHostname(value: string): boolean;
export declare function isValidPort(value: string): boolean;
export declare function publicUrlFrom(domain: string, httpsPort: number): string;
export declare function configureReadiness(path: WizardPath, form: {
    domain: string;
    httpsPort: string;
    cfToken: string;
    serverUrl: string;
}): {
    ok: true;
    publicUrl: string;
    httpsPort: number;
} | {
    ok: false;
    error: 'bad-domain' | 'bad-port' | 'missing-token' | 'bad-server-url';
};
export type LightState = 'pass' | 'pending' | 'fail';
export interface WizardLights {
    gateway: LightState;
    publicUrl: LightState;
    pairing: LightState;
}
/**
 * The three progress lights, derived from the admin/status reachability
 * plus the verification poll result. Before a session is started the poll
 * answers `not-started`, which is a pending state — the public and pairing
 * lights stay amber (nothing has been tried, so red would just shout);
 * once started, an amber poll keeps them amber, a wrong-shape answer
 * (redirect, someone else's server) turns the public light red, and an
 * insecure cookie turns the pairing light red without ever passing.
 */
export declare function deriveWizardLights(input: {
    gatewayReachable: boolean;
    poll: WizardVerifyPoll | undefined;
    startResult?: WizardVerifyStart | undefined;
}): WizardLights;
export interface ClientWizardLights {
    credential: LightState;
    connection: LightState;
    sync: LightState;
}
export interface WizardOverviewSummary {
    totalCount: number;
    onlineCount: number;
    offlineCount: number;
    revokedCount: number;
    maxServers: number;
    limitReached: boolean;
    connectionLight: LightState;
    serversLight: LightState;
}
export declare function deriveClientOverviewSummary(servers: readonly ClientServerView[], maxServers?: number): WizardOverviewSummary;
export declare function deriveClientWizardLights(input: {
    tokenConfigured: boolean;
    clientState: string | undefined;
    interceptInstalled?: boolean | undefined;
}): ClientWizardLights;
export declare function deriveClientServerLights(server: ClientServerView | undefined): ClientWizardLights;
export type PeerDevicePath = 'lan' | 'p2p' | 'relay' | 'mismatch' | 'offline';
export interface PeerDeviceView {
    nodeId: string;
    name: string;
    mounted: boolean;
    path: PeerDevicePath;
    rttMs: number | null;
}
export interface PeerCapacityFacts {
    maxServers?: number | undefined;
    mountedCount?: number | undefined;
    limitReached?: boolean | undefined;
    maxPeers?: number | undefined;
}
export interface PeerOverviewSummary {
    totalCount: number;
    directCount: number;
    relayCount: number;
    mismatchCount: number;
    offlineCount: number;
    /** PC-11a: this machine's mounted remotes, verbatim from the body — NOT
     * the discovered count and never derived from the rows here (unknown
     * stays unknown). */
    mountedCount: number | undefined;
    maxServers: number | undefined;
    maxPeers: number | undefined;
    /** PC-11a tri-state: `true` at (or over) the local mount cap — an
     * over-cap stock after a downscale stays `true` with the count shown
     * unclamped — and `undefined` while the cap or the count is unknown
     * (`false` would claim room that may not exist). */
    limitReached: boolean | undefined;
    connectionLight: LightState;
    devicesLight: LightState;
}
export declare function derivePeerOverviewSummary(peers: readonly PeerDeviceView[], capacity?: PeerCapacityFacts, options?: {
    includeSelf?: boolean;
}): PeerOverviewSummary;
/** The third light's copy vocabulary (PC-14a) — exactly the locale keys the
 * derived verdicts may render, kept as a literal union so the component's
 * typed `t` accepts it and a typo fails the build instead of rendering
 * #MISSING. Every key here exists in BOTH dictionaries. */
export type PeerDiscoveryCopyKey = 'wizard.peer.syncReady' | 'wizard.peer.syncWaitingPeers' | 'wizard.peer.syncIgnored' | 'wizard.peer.syncPartialReady' | 'wizard.peer.syncBlocked' | 'wizard.peer.syncGatewayHold' | 'wizard.peer.notJoined';
export interface PeerDiscoveryLightView {
    light: LightState;
    copyKey: PeerDiscoveryCopyKey;
    copyParams?: Record<string, string>;
}
/**
 * The third peer wizard light (设备发现与会话同步) off `gatewayState` and
 * the 5 non-negative sync counts (PS-3a): network admission no longer blocks
 * when the network is empty or all discovered peers are ignored (`pass`), nor
 * when `limitReached` leaves extra candidates unmounted after mounted ones
 * are ready. Active handshakes in progress remain `pending` with counts;
 * when all candidates are blocked by TOFU mismatch, it stays `fail`.
 */
export declare function derivePeerDiscoveryLight(input: {
    gatewayState: string;
    mismatchCount: number;
    limitReached?: boolean | undefined;
    sync?: PeerSyncReadinessView | undefined;
}): PeerDiscoveryLightView;
export interface PeerWizardLights {
    identity: LightState;
    admission: LightState;
    discovery: LightState;
}
export declare function derivePeerWizardLights(input: {
    identityReady: boolean;
    gatewayState: string;
    mismatchCount: number;
    limitReached?: boolean | undefined;
    sync?: PeerSyncReadinessView | undefined;
}): PeerWizardLights;
export type PeerAdvancedJoinError = 'bad-adv-gateway' | 'bad-adv-network-id' | 'bad-adv-join-key';
export declare function pairingSecondsLeft(expiresAt: number, now: number): number;
export declare function caddyFailureCopy(error: string, detail?: string, installUrl?: string): {
    key: string;
    params: Record<string, string>;
    installUrl?: string;
};
export interface SnippetInput {
    domain: string;
    upstreamHost: string;
    upstreamPort: number;
    lang?: 'zh' | 'en' | undefined;
}
export declare function nginxSnippetText(input: SnippetInput): string | null;
export declare function caddySnippetText(input: SnippetInput): string | null;
export declare function luckyStepTexts(input: SnippetInput): string[] | null;
export declare const SNIPPET_KINDS: readonly ["nginx", "caddy", "lucky"];
export type SnippetKind = (typeof SNIPPET_KINDS)[number];
export interface ActiveVerifyPairing {
    publicUrl: string;
    pairingCode: string;
    expiresAt: number;
}
/** Normalize http(s) origin-only URLs identically to backend normalizeServerUrl (stripping trailing slashes and default ports). */
export declare function normalizeVerifyUrl(raw: string): string;
/** Return true when `pairing` carries a non-empty code matching `resolvedUrl` after URL normalization. */
export declare function isVerifyPairingForUrl(pairing: ActiveVerifyPairing | null | undefined, resolvedUrl: string): pairing is ActiveVerifyPairing;
/** Resolve active pairing metadata only when unexpired and matching the normalized verified URL. */
export declare function resolveActiveVerifyPairing(pairing: ActiveVerifyPairing | null | undefined, resolvedUrl: string, nowMs: number): ActiveVerifyPairing | null;
//# sourceMappingURL=wizard.d.ts.map