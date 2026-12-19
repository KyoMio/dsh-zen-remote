/**
 * Config resolution for dsh-zen-remote: one flat key space, four layers.
 *
 * 2.0.0 moved the settings surface to the DSH plugin row (the loader-owned
 * `Config` schema below), while long-time users keep their
 * `<DSH_HOME>/lan-gate.config.json`. The agreed contract is resolve-time
 * fallback — nothing is ever written back — and per field the first LEGAL
 * value wins in this order:
 *
 *   1. environment variables (`LAN_GATE_*` / `DSH_PUSH_*`, historic names)
 *   2. the plugin row (what the loader hands `apply()`)
 *   3. `lan-gate.config.json`
 *   4. defaults
 *
 * A value that fails its field's check (type, range, enum) makes that layer
 * transparent, as if it had never been set — a hand-edited `port: "abc"` in
 * the row therefore surfaces the file's port, not an error. Legal ranges are
 * enforced HERE and nowhere else. The loader's `Config` schema below is
 * deliberately not a validator: every field is `z.any()` (secret/volatile
 * markers aside), because a schemastery type mismatch makes the loader reject
 * the WHOLE row and the plugin never loads at all — violating the T11 design
 * that a botched `role` degrades to host instead of breaking the plugin.
 * `Config` only tells the settings form WHICH fields exist, which one is a
 * secret, and which are volatile; `resolveConfig` owns every legality rule.
 *
 * Pure logic: no writes, no `process.env` mutation. The one deliberate read
 * is `os.hostname()` for the `serverName` default, which the DEFAULTS table
 * is specified to embed.
 */
import z from '@deepseek-ai/schemastery';
/** Where a resolved field value came from, in resolution order. */
export type ConfigSource = 'env' | 'row' | 'file' | 'default';
/** Built-in VAPID contact used when the user configures none. A routable
 * address so iOS remote push works out of the box (KMN-39). */
export declare const DEFAULT_VAPID_SUBJECT = "mailto:support@zen-remote.com";
/** The effective configuration one resolved value set, defaults included. */
export interface ZenRemoteConfig {
    /** Which half of the plugin runs in this DSH process. `'host'` serves the
     * gateway and never dials out; `'client'` dials one server and serves no
     * gateway; `'peer'` (MS Phase 2) does both. Anything the layers leave
     * unresolved means `'host'` (see {@link resolveRole}). */
    role: 'host' | 'client' | 'peer';
    /** Port the gateway child listens on. */
    port: number;
    /** Bind address of the gateway child. */
    host: string;
    /** Port of the local DSH Web UI the gateway forwards to; undefined means
     * "discover the host's real listening port at gateway start". */
    targetPort: number | undefined;
    /** Remote requests per minute per pairing before 429. */
    rateLimit: number;
    /** Comma-separated proxy IPs the gateway trusts for X-Forwarded-*. */
    trustedProxies: string;
    /** VAPID subject (a `mailto:` or `https:` URL identifying the push sender). */
    vapidSubject: string;
    /** Notification/UI language: `'auto'` defers to the requester's signal. */
    lang: 'auto' | 'zh' | 'en';
    /** Comma-separated session events the push leg treats as turn end. */
    pushEvents: string;
    /** Minimum milliseconds between two pushes (approval/question legs exempt). */
    pushDebounceMs: number;
    /** Include the turn's final text (or pending question) in push bodies. */
    pushSummary: boolean;
    /** Push when a top-level turn ends (opt-in: finishing is not an alarm). */
    pushTurnEnd: boolean;
    /** Register the model-facing `push_notify` tool. */
    pushTool: boolean;
    /** Master switch for session notifications: when false, disables all push
     * listeners and does not register push_notify. */
    pushEnabled: boolean;
    /** Include the source session name on the first line of push notification
     * bodies. */
    pushSessionName: boolean;
    /** Server display name, at most {@link SERVER_NAME_MAX} characters. */
    serverName: string;
    /** Idle-sleep window of a remote-enabled session: after this many hours
     * without new activity the remote connection closes on its own; running or
     * waiting sessions never count. (0, 8760]. */
    idleHours: number;
    /** How many relay servers one sub-client may keep paired at once
     * (PG-2): integer [1, 64], default 8. Like idleHours this is a LIVE
     * field — the relay pool and the client routes read it per request, so a
     * change applies without reloading the row; deliberately NOT in
     * RESTART_FIELDS. In peer mode a network-reported
     * `maxPeersFromGateway` may lower the effective value further (see the
     * relay pool's `maxServers()`). */
    maxServers: number;
    /** Auto-share every newly created session to the paired phone (T16). */
    autoShareNewSessions: boolean;
    /** Per-plugin consent for bridging whole-machine data (plugin bridge,
     * PB-1): plugin name → whether the server owner lets that plugin's
     * `scope:'server'` routes be forwarded inside remote sessions. Absent or
     * false means NO — default `{}` keeps every plugin unconsented. Volatile:
     * read at compare time, deliberately NOT in RESTART_FIELDS. */
    pluginBridgeConsent: Record<string, boolean>;
    /** Which public-ingress setup the gateway wizard (GW-1) manages.
     * `'off'` no public entry; `'caddy'` the plugin-managed Caddy reverse
     * proxy; `'external'` a user-operated reverse proxy; `'cloudflared'` a
     * Cloudflare Tunnel. Read live per request by the wizard routes; a mode
     * change must NOT reload the row (the ingress processes outlive it). */
    ingressMode: 'off' | 'caddy' | 'external' | 'cloudflared';
    /** Public ingress domain, bare host (e.g. `dsh.example.com`), no scheme,
     * no path. Empty means none yet. */
    ingressDomain: string;
    /** Port the managed Caddy listens for HTTPS on. [1, 65535]. */
    ingressHttpsPort: number;
    /** ACME account contact for certificate notices; empty means none. */
    ingressAcmeEmail: string;
    /** The public origin the final verification reached (scheme + host +
     * optional port, root path only). Empty until verified. */
    ingressPublicUrl: string;
    /** Logging threshold for BOTH the context logger path (createPluginLog)
     * and the diagnostic ring (peer-resilience T2): `'debug'` keeps
     * everything, `'info'` drops per-request detail lines, `'warn'` keeps
     * warnings only. Volatile — the log-ring getter resolves it per line, so
     * a flip applies without reloading the row; deliberately NOT in
     * RESTART_FIELDS. */
    logLevel: 'info' | 'debug' | 'warn';
    /** Hide remote workspaces (`zr~...`) that currently have no active
     * (non-archived, non-blank) shared sessions from the sidebar tree and
     * mobile workspace filter drawer, while keeping all workspaces available
     * in New Session workspace pickers. Volatile — read live per request,
     * deliberately NOT in RESTART_FIELDS. Default: true. */
    hideInactiveRemoteWorkspaces: boolean;
    /** Auto-approve hosted mobile grants authenticated by the same Console account
     * without waiting for an interactive desktop click. Default: false. */
    hostedAutoApproveSameAccount: boolean;
    /** Authorize paired remote clients to inspect and select this host's remote
     * execution environments (`environmentOption/*`). Default: false. */
    allowRemoteEnvironments: boolean;
    /** Anonymous diagnostics default to on. ZR_TELEMETRY=0 and DO_NOT_TRACK=1 override this setting. */
    telemetryEnabled: boolean;
}
/** Defaults, one per field — exactly what layer 4 hands back. */
export declare const DEFAULTS: ZenRemoteConfig;
/** Where the effective VAPID subject comes from, in precedence order. */
export type VapidSubjectStatus = 'configured' | 'oauth-auto' | 'hosted-fallback' | 'missing';
/**
 * RFC 8292 contact check shared with the gateway child
 * (`lib/lan-gate-server.cjs`): a `mailto:` local@host address or an `https:`
 * URL whose host is a routable multi-label public domain. Rejects empty or
 * whitespace/control values, single-label hosts, `localhost` / `*.localhost`,
 * `*.local`, `*.invalid`, `*.example`, IP literals and malformed URLs.
 * `localhost` is judged on the host segment only, so
 * `mailto:localhost-alert@example.com` stays valid.
 */
export declare function isRoutableVapidSubject(value: unknown): boolean;
/**
 * Classify the effective VAPID subject by precedence: explicit user config
 * (env / row / file) wins when routable, then the official OAuth account
 * email auto-fill, then the hosted gateway fallback. An explicit but invalid
 * value is `missing` (never passed to web-push: the effective subject falls
 * back to {@link DEFAULT_VAPID_SUBJECT}), while an unconfigured host resolves
 * to the built-in routable default as `configured` so iOS push works without
 * any setup.
 */
export declare function classifyVapidSubject(input: {
    configured: unknown;
    configuredSource?: ConfigSource;
    oauthAuto?: unknown;
    hostedFallback?: unknown;
}): {
    status: VapidSubjectStatus;
    vapidSubject: string;
};
/**
 * Peel the loader's volatile wrapper off a row value. Schemastery hands
 * `.volatile()` fields to apply() as cosmokit `{ get() }` reference objects,
 * NOT as the value itself — a wrapper run through a validator unchecked would
 * fail every check and the row layer would silently never win for those
 * fields. Anything with a callable `get` is unwrapped; everything else passes
 * through (the same duck-typing the verifier plugin's settingsOf uses, so no
 * dependency on the wrapper's symbol protocol). Later tasks that read live
 * settings at operation time use this too.
 */
export declare function unwrapVolatile(value: unknown): unknown;
/** Build the `mailto:` VAPID subject for an OAuth account email, or undefined
 * when the address cannot serve as a routable RFC 8292 contact. */
export declare function vapidSubjectFromEmail(email: unknown): string | undefined;
export declare function hostOf(value: unknown): string | undefined;
/**
 * The effective configuration: every field resolved through the four layers.
 * @param row - the plugin row config as `apply()` received it (loosely typed
 *   because the loader's parsed shape and hand-edited YAML differ).
 * @param file - the parsed `lan-gate.config.json`, `{}` when absent.
 * @param env - environment carrying the optional `LAN_GATE_*` / `DSH_PUSH_*`
 *   variables.
 * @returns the merged values plus, per field, the layer it came from.
 */
export declare function resolveConfig(row: unknown, file: Record<string, unknown>, env: NodeJS.ProcessEnv): {
    values: ZenRemoteConfig;
    sources: Record<keyof ZenRemoteConfig, ConfigSource>;
};
/**
 * Read `<DSH_HOME>/lan-gate.config.json` (DSH_HOME defaulting to `~/.dsh`).
 * Missing file, unparsable JSON, or a non-object root (arrays included) all
 * yield `{}` — a broken file must degrade to defaults, never take the host
 * process down. Never writes.
 * @param env - environment providing DSH_HOME; defaults to `process.env`.
 */
export declare function readFileConfig(env?: NodeJS.ProcessEnv): Record<string, unknown>;
/**
 * The normalized role behind a row's `role` knob. Only the exact strings
 * `'client'` and `'peer'` mean those roles — everything else degrades to
 * host, so a typo runs the full plugin rather than silently dropping the
 * gateway and push halves. The value is read through {@link unwrapVolatile}
 * first: since T17 every row field arrives as a `{ get() }` live reference,
 * and comparing the wrapper itself against a role string would always answer
 * host (T17b). Resolution-order note: {@link resolveConfig} validates each
 * layer against the enum first, so an invalid row role can still be rescued
 * by the file layer; this function answers the final merged value. Kept on
 * the main entry's export surface for test/role-wiring.test.cjs.
 */
export declare function resolveRole(row: unknown): 'host' | 'client' | 'peer';
/**
 * Whether the role serves remote access to OTHER machines: host and peer do
 * (the gateway, relay and push halves mount), a pure client does not. The
 * role-gate the wiring reads INSTEAD of a `=== 'host'` compare, so a peer
 * deploy gets the serving halves without every call site growing a third
 * branch (MS Phase 2 wires it through).
 */
export declare function servesRole(role: 'host' | 'client' | 'peer'): boolean;
/**
 * Whether the role dials OUT to paired servers: client and peer do (the
 * relay client / pool), a pure host has nothing to dial. {@link servesRole}'s
 * counterpart.
 */
export declare function connectsRole(role: 'host' | 'client' | 'peer'): boolean;
/**
 * The DSH loader's config schema for the plugin row: what the settings form
 * renders and what it hands `apply()`. Every field is `z.any()` on purpose —
 * legality is entirely {@link resolveConfig}'s job. A schemastery type
 * mismatch (`z.number()` meeting `port: "abc"`) makes the loader throw away
 * the whole row and the plugin never loads, which would break the T11
 * promise that a botched `role` degrades to host instead of killing the
 * plugin. So this schema only declares: WHICH fields exist (the form's
 * field list), WHICH one is a secret (`deviceToken`, redacted from every
 * settings wire surface), and that every field is volatile (live).
 *
 * No `.default()` anywhere: a schema default would be written into every row
 * at load and `lan-gate.config.json`'s fallback would never get a turn — the
 * real defaults live in {@link DEFAULTS}.
 *
 * EVERY field is volatile, and that is not an optimization: DSH 0.2.0's
 * settings service builds the form from volatile fields ONLY (its
 * `volatileForm` drops non-volatile ones, and a `mutate` outside the volatile
 * subtree is refused), so a non-volatile field is invisible in the settings
 * page and unsaveable from it — T12 made the restart-required fields
 * non-volatile and the whole settings surface went dark for them. The cost
 * is that the loader hands every volatile field to `apply()` as a `{ get() }`
 * wrapper instead of the value, so EVERY row read goes through
 * {@link unwrapVolatile} at use time (or through {@link resolveConfig},
 * which unwraps per field). "Changed value requires a restart" therefore
 * cannot ride the volatility flag: the fields in `RESTART_FIELDS`
 * (src/restart-fields.ts) are re-resolved the moment the loader announces a
 * volatile-only change (`loader/volatile-update`, T17b) and on a 2-second
 * poll besides, and reload the plugin row when their fingerprint moves — a
 * row reload re-runs `apply()`, which restarts the gateway child and the
 * push half.
 */
export declare const Config: z<Schemastery.ObjectS<NoInfer<{
    role: z<any, any, "volatile">;
    port: z<any, any, "volatile">;
    host: z<any, any, "volatile">;
    targetPort: z<any, any, "volatile">;
    rateLimit: z<any, any, "volatile">;
    trustedProxies: z<any, any, "volatile">;
    vapidSubject: z<any, any, "volatile">;
    lang: z<any, any, "volatile">;
    pushEvents: z<any, any, "volatile">;
    pushDebounceMs: z<any, any, "volatile">;
    pushSummary: z<any, any, "volatile">;
    pushTurnEnd: z<any, any, "volatile">;
    pushTool: z<any, any, "volatile">;
    pushEnabled: z<any, any, "volatile">;
    pushSessionName: z<any, any, "volatile">;
    serverName: z<any, any, "volatile">;
    idleHours: z<any, any, "volatile">;
    maxServers: z<any, any, "volatile">;
    autoShareNewSessions: z<any, any, "volatile">;
    pluginBridgeConsent: z<any, any, "volatile">;
    ingressMode: z<any, any, "volatile">;
    ingressDomain: z<any, any, "volatile">;
    ingressHttpsPort: z<any, any, "volatile">;
    ingressAcmeEmail: z<any, any, "volatile">;
    ingressPublicUrl: z<any, any, "volatile">;
    logLevel: z<any, any, "volatile">;
    hideInactiveRemoteWorkspaces: z<any, any, "volatile">;
    hostedAutoApproveSameAccount: z<any, any, "volatile">;
    allowRemoteEnvironments: z<any, any, "volatile">;
    telemetryEnabled: z<any, any, "volatile">;
    serverUrl: z<any, any, "volatile">;
    deviceToken: z<string, string, "volatile">;
    turnFoldDesktop: z<any, any, "volatile">;
    keyboardLiftRatio: z<any, any, "volatile">;
    keyboardLiftMaxPx: z<any, any, "volatile">;
    keyboardSafetyPadPx: z<any, any, "volatile">;
    maxUploadBytes: z<any, any, "volatile">;
}>>, Schemastery.ObjectT<NoInfer<{
    role: z<any, any, "volatile">;
    port: z<any, any, "volatile">;
    host: z<any, any, "volatile">;
    targetPort: z<any, any, "volatile">;
    rateLimit: z<any, any, "volatile">;
    trustedProxies: z<any, any, "volatile">;
    vapidSubject: z<any, any, "volatile">;
    lang: z<any, any, "volatile">;
    pushEvents: z<any, any, "volatile">;
    pushDebounceMs: z<any, any, "volatile">;
    pushSummary: z<any, any, "volatile">;
    pushTurnEnd: z<any, any, "volatile">;
    pushTool: z<any, any, "volatile">;
    pushEnabled: z<any, any, "volatile">;
    pushSessionName: z<any, any, "volatile">;
    serverName: z<any, any, "volatile">;
    idleHours: z<any, any, "volatile">;
    maxServers: z<any, any, "volatile">;
    autoShareNewSessions: z<any, any, "volatile">;
    pluginBridgeConsent: z<any, any, "volatile">;
    ingressMode: z<any, any, "volatile">;
    ingressDomain: z<any, any, "volatile">;
    ingressHttpsPort: z<any, any, "volatile">;
    ingressAcmeEmail: z<any, any, "volatile">;
    ingressPublicUrl: z<any, any, "volatile">;
    logLevel: z<any, any, "volatile">;
    hideInactiveRemoteWorkspaces: z<any, any, "volatile">;
    hostedAutoApproveSameAccount: z<any, any, "volatile">;
    allowRemoteEnvironments: z<any, any, "volatile">;
    telemetryEnabled: z<any, any, "volatile">;
    serverUrl: z<any, any, "volatile">;
    deviceToken: z<string, string, "volatile">;
    turnFoldDesktop: z<any, any, "volatile">;
    keyboardLiftRatio: z<any, any, "volatile">;
    keyboardLiftMaxPx: z<any, any, "volatile">;
    keyboardSafetyPadPx: z<any, any, "volatile">;
    maxUploadBytes: z<any, any, "volatile">;
}>>, "plain">;
//# sourceMappingURL=config.d.ts.map