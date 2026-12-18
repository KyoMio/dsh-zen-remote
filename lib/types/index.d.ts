/**
 * dsh-mobile-nav, node half.
 *
 * Was an empty apply (pure client UI plugin) until S7. It now owns ONE host
 * route: the phone composer's attachment upload. The official file picker
 * opens on the machine running DSH, which is useless from a phone, and the
 * public client API has no upload verb at all — the only public browser->host
 * byte channel is `session.prompt([{type:'image',…}])`, which is images only
 * and lands as a sent message rather than a file on disk. So a non-image
 * attachment needs a route of its own, and that route belongs here rather
 * than in the gateway half of this plugin: the gateway authenticates and forwards
 * verbatim, it does not know what a session or a workspace is.
 *
 * The browser half still ships via exports["./client"], discovered through
 * the package.json dsh.client declaration.
 */
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Context } from '@deepseek-ai/cordis';
declare module '@deepseek-ai/cordis' {
    interface Events {
        'loader/volatile-update'(paths: string[][]): void;
    }
}
import type { AdminAdmission } from './admin-routes.js';
import type { RelayPool } from './relay-pool.js';
import type { PeerEngine } from './peer/engine.js';
import type { RelayClient } from './relay-client.js';
import type { BridgeRegistry } from './plugin-bridge.js';
import { DEFAULT_MAX_UPLOAD_BYTES } from './upload-limits.js';
export type { BridgeDeclaration, ZenRemoteService } from './plugin-bridge.js';
export { Config, resolveRole, servesRole, connectsRole, isRoutableVapidSubject, classifyVapidSubject, vapidSubjectFromEmail } from './config.js';
export { sameOriginPost } from './http.js';
/** Exact route the phone composer POSTs one file body to. */
export declare const UPLOAD_ROUTE = "/_dsh/mobile-nav/upload";
/** Exact route the browser GETs the plugin row's client-facing knobs from.
 * The client bundle ships statically and never sees the row config, so the
 * host republishes the client-relevant subset here (issue #2). */
export declare const CLIENT_CONFIG_ROUTE = "/_dsh/mobile-nav/client-config";
/** Workspace-relative directory uploads land in (also the `@` prefix the composer inserts). */
export declare const UPLOAD_DIR = ".dsh-uploads";
export { DEFAULT_MAX_UPLOAD_BYTES };
/** The live client-role relay client, if one was built. MS-5: the wiring no
 * longer builds one — the relay POOL below replaced it — so this stays
 * undefined in production compositions; the getter (and the client-routes
 * option of the same shape) remain for the single-client contract's old
 * consumers and tests. */
export declare function getRelayClient(): RelayClient | undefined;
/** The live client-role relay pool, if one was built. */
export declare function getRelayPool(): RelayPool | undefined;
/** The live peer-role engine, if one was built. */
export declare function getPeerEngine(): PeerEngine | undefined;
/** The live bridge registry, if a plugin row is currently applied. */
export declare function getBridgeRegistry(): BridgeRegistry | undefined;
/** Host half config. Every field below arrives through the loader as a
 * volatile live reference — a `{ get() }` wrapper over the stored value, not
 * the value itself (src/config.ts explains why every field is volatile) — so
 * the types name the value each field RESOLVES to, and every read goes
 * through `unwrapVolatile` at use time (this file's route handlers) or
 * through `resolveConfig`, which unwraps per field (T17b). */
export interface MobileNavConfig {
    /** Which parts of the plugin run in this DSH process. `'host'` — the
     * default, and the fallback for any value that is not exactly `'client'` —
     * additionally loads the gateway and push sub-plugins; `'client'` mounts
     * only the three host routes, for setups where another DSH process owns
     * the channel. Volatile: resolved per use, never snapshotted. */
    role?: unknown;
    /** Max upload body in bytes; larger bodies get 413. Default {@link DEFAULT_MAX_UPLOAD_BYTES}.
     * Volatile: re-read per request through `unwrapVolatile`. */
    maxUploadBytes?: unknown;
    /** Fold each turn's process at every viewport width, not just below the
     * phone breakpoint. Default false (phone-only). A browser can still opt
     * itself in via `?mobile-nav-turn-fold=1` when this is off. Volatile:
     * re-read per request through `unwrapVolatile`. */
    turnFoldDesktop?: unknown;
    /** Hide remote workspaces with no active sessions from the sidebar tree and
     * mobile workspace filter drawer while keeping New Session pickers complete.
     * Default true. Volatile: re-read per request. */
    hideInactiveRemoteWorkspaces?: unknown;
    /** Calibration for the composer lift used when a phone's keyboard is
     * invisible to the browser (src/client/effects/keyboard-avoid.ts). Leave
     * every one of these unset to keep the shipped estimate — the route omits
     * what the row never set, and the client half owns the defaults, so there
     * is one place each default is written.
     *
     * Share of the layout viewport the estimated lift starts from (shipped
     * 0.42). Clamped to 0-1. Volatile: re-read per request. */
    keyboardLiftRatio?: unknown;
    /** Ceiling on that estimate in CSS pixels (shipped 400). Clamped to 0-2000.
     * Volatile: re-read per request. */
    keyboardLiftMaxPx?: unknown;
    /** Extra clearance above a keyboard the browser DID react to, Android only
     * (shipped 15). Clamped to 0-200. Volatile: re-read per request. */
    keyboardSafetyPadPx?: unknown;
}
/**
 * One configured number on its way to the browser, clamped into a band that
 * cannot break the composer — a ratio of 5 or a 9000px lift would push the
 * input clean off the screen with no way back except editing the YAML again.
 * Absent from the result when the row left it unset or wrote something that
 * is not a finite number, which leaves the client on its shipped default.
 *
 * Exported for test/mobile-viewport-compat.test.mjs — this is the trust boundary
 * between a hand-edited YAML row and the browser, so it is asserted directly.
 */
export declare function clamped(key: string, value: number | undefined, min: number, max: number): Record<string, number>;
/**
 * Reject a resolved path that is not rooted below the expected directory.
 * @param root - the directory the target must stay inside.
 * @param target - the resolved candidate path.
 * @throws when the target escapes the root.
 */
export declare function ensurePathInside(root: string, target: string): void;
/**
 * Convert an untrusted browser label into one portable leaf filename.
 *
 * Everything that could steer the write out of the upload directory is gone
 * after this: only the basename survives (so `../../etc/passwd` becomes
 * `passwd`), separators and control characters become `_`, leading dots are
 * dropped, and the Windows reserved device names are prefixed. Whitespace
 * folds to `_` rather than being kept: the client appends the result to the
 * composer draft as an `@path` mention, and a mention with a space in it is
 * broken for the agent reading it, not just for the chip parser. Length is
 * capped in BYTES because the label arrives as UTF-8.
 * @param raw - browser-supplied filename.
 * @returns a single safe leaf name, never empty.
 */
export declare function safeUploadName(raw: string): string;
/**
 * Compact a sanitized leaf filename into a short, predictable ASCII leaf.
 *
 * Names at or under 16 UTF-8 bytes pass through untouched so the common case
 * (`notes.txt`, `照片_(1).png`) keeps the browser's own label. Longer names
 * collapse to `prefix-hash4.ext`: a short ASCII stem prefix, a 4-hex sha256
 * digest of the full safe name (two different long names cannot share a leaf),
 * and the original extension when it fits cleanly. `openUnique` still appends
 * `-1`, `-2`, ... when the same long name is uploaded twice.
 * @param safeName - output of {@link safeUploadName}.
 * @returns the leaf name to write, at most 16 UTF-8 bytes before collision suffixes.
 */
export declare function compactUploadName(safeName: string): string;
/**
 * Handle one `POST {@link UPLOAD_ROUTE}?session=<id>&name=<file>` request.
 *
 * Exported so an integration check can drive it with a plain node:http server
 * and a fake sessions service instead of booting a harness.
 * @param ctx - host context carrying the sessions service and logger.
 * @param maxBytes - body cap.
 * @param req - inbound request; its body is the raw file.
 * @param res - the response this call owns end to end.
 * @param admit - DSH's connection-service admission, passed by the apply()
 *   wiring (T17): webServer routes skip DSH's /api authentication, so every
 *   request must ask the connection service itself, its refusal relayed
 *   verbatim — same first wall as the admin and client routes. Optional only
 *   for the direct-drive check scripts; production always passes it.
 * @param warn - where the rejection line goes. apply() passes its double-
 *   writer (context logger + the CU-1 log ring), so a rejected upload — the
 *   very path issue #49 is triaged on — shows up in the debug report. The
 *   ring is per-apply on purpose (a row reload clears it), which is why it
 *   arrives as a parameter instead of a module singleton. Defaults to the
 *   context logger for the direct-drive check scripts.
 */
export declare function handleUpload(ctx: Context, maxBytes: number, req: IncomingMessage, res: ServerResponse, admit?: (req: IncomingMessage) => AdminAdmission, warn?: (format: string, ...args: unknown[]) => void): Promise<void>;
/**
 * Wrap `connection.admit(req)` in an optional `connection.authentication` sub-fiber
 * so Cordis 4.2 permits nested service reads on DSH >=0.2.2-rc.2 without blocking
 * route registration on DSH 0.2.1–0.2.2-rc.1 hosts, and enforce `owner` principal
 * when `peer.principal` is present.
 * @param routeCtx - inject context that already declared `connection`.
 * @returns admission wrapper relaying rejections and enforcing `owner` principal.
 */
export declare function createAdmitFn(routeCtx: Context): (req: IncomingMessage) => AdminAdmission;
export declare const REMOTE_ENVIRONMENTS_MIN_DSH_VERSION = "0.2.3-alpha.4";
export declare function detectRemoteEnvironmentsSupported(dshVersion: string, reflect: () => {
    get(name: string): unknown;
} | undefined): boolean | undefined;
/**
 * Host half: mount the upload route wherever a webServer and live sessions
 * exist. Both are injected INSIDE apply rather than declared as a top-level
 * `inject`, so the plugin row still loads (and the browser half still ships)
 * in a composition without them — Electron carries no webServer.
 *
 * On the host role (the default) this row also loads the gateway and push
 * sub-plugins, each with the RESOLVED config — every field merged from env >
 * row > lan-gate.config.json > defaults (src/config.ts) — not the raw row,
 * so the halves see the same effective values the row does. Cordis honors a
 * sub-plugin's own `inject` before calling its apply and routes fiber
 * failures into the context logger, so a fire-and-forget call is the whole
 * contract. The route tests' fake contexts carry a no-op `plugin` for it.
 * @param ctx - host plugin context.
 * @param config - the plugin row config as the loader handed it over (see
 *   {@link MobileNavConfig}): every field is a volatile live reference
 *   (`{ get() }` wrapper, T17), so nothing here is snapshotted —
 *   `resolveConfig` merges the row with `lan-gate.config.json` and the
 *   environment per read, and the route handlers unwrap their knobs per
 *   request.
 */
export declare function apply(ctx: Context, config?: MobileNavConfig): void;
//# sourceMappingURL=index.d.ts.map