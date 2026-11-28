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
import { createOwnerPeerSource, createSharedApiFetchGetter } from './owner-peer.js';
import { readFileSync } from 'node:fs';
import { lstat, mkdir, open, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { randomBytes } from 'node:crypto';
import { homedir, networkInterfaces } from 'node:os';
import { basename, extname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { readFileConfig, resolveConfig, unwrapVolatile, servesRole, connectsRole } from './config.js';
import { createActivityTracker, createParentIndex, seedParentIndexFromSnapshots, startSweeper } from './activity.js';
import { ADMIN_ROUTE_PREFIX, admitRejectionCode, createAdminHandler } from './admin-routes.js';
import { CLIENT_ROUTE_PREFIX, createClientHandler } from './client-routes.js';
import { responseJson, sameOriginPost } from './http.js';
import { isBlankSession, isFirstTurnStart, onSessionCreated, restoreBusy } from './share-ops.js';
import { startRestartWatcher } from './restart-watcher.js';
import { handleShareExport, SHARE_EXPORT_ROUTE } from './share-export.js';
import { createShareStore } from './share-store.js';
import { createRelayPool } from './relay-pool.js';
import { ensurePeerIdentity, readPeerNetwork } from './state-store.js';
import { createPeerEngine } from './peer/engine.js';
import { volatileUpdateTouchesServerName } from './relay-client.js';
import { computeFingerprints } from './fingerprint.js';
import { createLocalOnlyGateway, runSelfCheck, installIntercept } from './intercept.js';
import { checkGatewayShape } from './intercept-shape.js';
import { checkFetchRouteShape, installFetchRouteIntercept, shouldFallbackInstall } from './fetch-route-intercept.js';
import { checkWebServerShape, installPluginRouteIntercept } from './plugin-route-intercept.js';
import { normalizeAdapter, adapterOwnsRegistryEntry } from './plugin-adapter-core.js';
import { ADAPTERS } from './adapters/index.js';
// PB-19: the better-sidebar surface extractor, a PURE utility inside the
// adapters directory — the one subdirectory import the wiring makes besides
// the ADAPTERS array (test/adapters-pluggable.test.cjs pins both to this
// file). The fs read that feeds it also lives HERE: nothing inside
// src/adapters/ touches the disk.
import { betterSidebarSurfaceDigest, extractBetterSidebarSurface, surfaceLooksHealthy } from './adapters/dsh-better-sidebar/surface.js';
import { createRelayHandler, loadServerId, RELAY_PREFIX, resolveDshVersion } from './relay-server.js';
import { createBridgeRegistry, compareBridges } from './plugin-bridge.js';
import { createWizardHandler, WIZARD_ROUTE_PREFIX } from './wizard/routes.js';
import { createCaddyManager } from './wizard/caddy-process.js';
import { cfTokenConfigured, deleteCfTokenFile, readCfTokenFile, writeCfTokenFile } from './wizard/token-store.js';
import { createCloudflaredManager, tunnelTokenConfigured } from './wizard/cloudflared.js';
import { checkDomainOnCloudflare as runTunnelCheck, setupTunnel } from './wizard/tunnel-orchestrator.js';
import { writeTunnelTokenFile } from './wizard/cloudflared.js';
import { detectForwardedSource, parseProxyList } from './wizard/source-detect.js';
import { createVerificationManager } from './wizard/verify.js';
import { createPluginLoopback } from './plugin-loopback.js';
import { createPluginTunnel } from './plugin-tunnel.js';
import { resolveUpstreamTokenUrl } from './upstream-token.js';
import { createLogRing, createPluginLog } from './log-ring.js';
import { DEFAULT_MAX_UPLOAD_BYTES } from './upload-limits.js';
import { applyUnshadowedRowKeys, clearUnshadowedRowKeys, writeCliConfig } from './cli/config-writer.js';
import { acquireCliIpcServer } from './cli/ipc-server.js';
export { Config, resolveRole, servesRole, connectsRole } from './config.js';
export { sameOriginPost } from './http.js';
import * as gateway from '../lan-gate.mjs';
import * as push from '../dsh-push.mjs';
export const UPLOAD_ROUTE = '/_dsh/mobile-nav/upload';
/**
 * This package's own version, read once off the package root (`../package.json`
 * resolves there both from src/ under the type-stripping scripts and from the
 * built lib/ in production). The debug report's `_meta` plate carries it —
 * issue triage starts at "which build is this" — and the row-apply log line
 * stamps it. Unreadable file degrades to `'unknown'`, never throws.
 */
let pluginVersion = 'unknown';
let recommendedGatewayVersion = '';
try {
    const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
    if (typeof pkg?.version === 'string' && pkg.version !== '')
        pluginVersion = pkg.version;
    if (typeof pkg?.gatewayVersion === 'string' && pkg.gatewayVersion !== '')
        recommendedGatewayVersion = pkg.gatewayVersion;
}
catch { }
/**
 * The one piece of cordis the typert interception needs at RUNTIME: the
 * registered symbol under which every cordis proxy answers with its raw
 * instance (`symbols.original` in @deepseek-ai/cordis is
 * `Symbol.for('cordis.original')`). Bound LOCALLY instead of imported —
 * a runtime import would make the built lib depend on @deepseek-ai/cordis,
 * whose dev copy in this package's node_modules would shadow the host's
 * (the check-host-shadow gate fails the build for exactly that). Registered
 * symbols are shared across module copies by design, so the lookup is
 * identity-exact; if cordis ever renames the key the lookup yields
 * undefined and the interception reports a refused install instead of
 * misbehaving.
 */
const symbols = { original: Symbol.for('cordis.original') };
export const CLIENT_CONFIG_ROUTE = '/_dsh/mobile-nav/client-config';
export const UPLOAD_DIR = '.dsh-uploads';
export { DEFAULT_MAX_UPLOAD_BYTES };
const MAX_NAME_BYTES = 180;
const MAX_COLLISION_TRIES = 100;
/**
 * The client role's relay client (T23a), created inside apply() and kept on
 * the module so other halves of the plugin can reach it without reaching
 * into a context. T23b's request interception reads it through
 * {@link getRelayClient}; it stays undefined on the host role (and in
 * compositions that never ran this module's apply).
 */
let clientRelayClient;
/** The live client-role relay client, if one was built. MS-5: the wiring no
 * longer builds one — the relay POOL below replaced it — so this stays
 * undefined in production compositions; the getter (and the client-routes
 * option of the same shape) remain for the single-client contract's old
 * consumers and tests. */
export function getRelayClient() {
    return clientRelayClient;
}
/**
 * The client role's relay pool (MS-5), created inside apply() and kept on
 * the module so the debug-report wiring or a later half can reach it without
 * reaching into a context. Undefined on a pure host role (and in
 * compositions that never ran this module's apply), and — identity-guarded
 * in the disposal effect — after the row that owned a pool was unloaded or
 * reloaded (the T23a-fix discipline the relay client's slot always followed).
 */
let clientRelayPool;
/** The live client-role relay pool, if one was built. */
export function getRelayPool() {
    return clientRelayPool;
}
/**
 * The peer-role engine (PG-8), created inside apply() when the row's role is
 * `'peer'`: gateway WS control link, local TOFU anchoring, punch/mux paths
 * and the pool's virtual mounts all live behind it. Same slot discipline as
 * the pool — identity-guarded in the disposal effect, so a reloaded row
 * never leaves a stale engine here. Undefined on every other role.
 */
let livePeerEngine;
/** The live peer-role engine, if one was built. */
export function getPeerEngine() {
    return livePeerEngine;
}
/**
 * The plugin bridge's declaration registry (PB-1), created inside apply() on
 * BOTH roles and kept on the module so later tasks (the handshake's plugins
 * table, the client-side rewrite) can reach it without reaching into a
 * context. Undefined in compositions that never ran this module's apply, and
 * — identity-guarded below — after the row that owned a registry was
 * unloaded or reloaded, so a reloaded row never leaves a stale table where
 * the getter can hand it out (the T23a-fix discipline).
 */
let bridgeRegistry;
/** The live bridge registry, if a plugin row is currently applied. */
export function getBridgeRegistry() {
    return bridgeRegistry;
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
export function clamped(key, value, min, max) {
    if (typeof value !== 'number' || !Number.isFinite(value))
        return {};
    return { [key]: Math.min(Math.max(value, min), max) };
}
/**
 * One rejection carrying the status the client should see.
 *
 * Fields are assigned in the body rather than declared as constructor
 * parameter properties: `test/upload-endpoint.test.mjs` imports this
 * module through Node's strip-only type stripping, which rejects that syntax.
 */
class UploadError extends Error {
    status;
    code;
    constructor(status, code, message) {
        super(message);
        this.name = 'UploadError';
        this.status = status;
        this.code = code;
    }
}
function message(error) {
    return error instanceof Error ? error.message : String(error);
}
function isErrnoCode(error, code) {
    return error instanceof Error && 'code' in error && error.code === code;
}
/**
 * Reject a resolved path that is not rooted below the expected directory.
 * @param root - the directory the target must stay inside.
 * @param target - the resolved candidate path.
 * @throws when the target escapes the root.
 */
export function ensurePathInside(root, target) {
    const rel = relative(root, target);
    if (rel !== '' && (rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel))) {
        throw new UploadError(400, 'path-escape', `resolved upload path escapes its workspace root: ${target}`);
    }
}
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
export function safeUploadName(raw) {
    const leaf = basename(raw.replaceAll('\\', '/')).normalize('NFC');
    let cleaned = leaf
        .replace(/[<>:"|?*\u0000-\u001f/\\]/gu, '_')
        .replace(/\s+/gu, '_')
        .replace(/^\.+/u, '')
        .trim()
        .replace(/[. ]+$/u, '');
    if (/^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/iu.test(cleaned))
        cleaned = `_${cleaned}`;
    const candidate = cleaned === '' ? 'upload.bin' : cleaned;
    if (Buffer.byteLength(candidate) <= MAX_NAME_BYTES)
        return candidate;
    const extension = extname(candidate).slice(0, 20);
    const budget = Math.max(1, MAX_NAME_BYTES - Buffer.byteLength(extension));
    let stem = candidate.slice(0, Math.max(1, candidate.length - extension.length));
    while (Buffer.byteLength(stem) > budget)
        stem = stem.slice(0, -1);
    return `${stem}${extension}`;
}
function singleQuery(url, key) {
    const values = url.searchParams.getAll(key);
    const value = values[0];
    if (values.length !== 1 || value === undefined || value === '') {
        throw new UploadError(400, 'bad-request', `${key} is required exactly once`);
    }
    return value;
}
async function ensureManagedDirectory(workspace, path) {
    try {
        await mkdir(path, { mode: 0o700 });
    }
    catch (error) {
        if (!isErrnoCode(error, 'EEXIST'))
            throw error;
    }
    const entry = await lstat(path);
    if (entry.isSymbolicLink()) {
        throw new UploadError(400, 'path-escape', `upload directory is a symbolic link: ${path}`);
    }
    if (!entry.isDirectory())
        throw new UploadError(400, 'path-escape', `upload path is not a directory: ${path}`);
    const canonical = await realpath(path);
    ensurePathInside(workspace, canonical);
    await ensureSelfIgnoring(canonical);
    return canonical;
}
/**
 * Drop a self-ignoring `.gitignore` (`*` + `!.gitignore`) next to the
 * upload directory's creation, so dropped files never surface as untracked
 * entries in the session workspace — an agent's `git add -A` would
 * otherwise commit the user's uploads. `wx` keeps a pre-existing
 * (user-customized) file untouched; in a non-git workspace the file is an
 * inert no-op. Best-effort only: a read-only directory still receives the
 * upload route's own error, never a new one from here.
 */
async function ensureSelfIgnoring(directory) {
    try {
        await writeFile(join(directory, '.gitignore'), '*\n!.gitignore\n', { flag: 'wx', mode: 0o644 });
    }
    catch (error) {
        if (!isErrnoCode(error, 'EEXIST') && !isErrnoCode(error, 'EROFS') && !isErrnoCode(error, 'EACCES'))
            throw error;
    }
}
/**
 * Resolve (and create) the upload directory of one live session.
 * @param ctx - host context carrying the sessions service.
 * @param sessionId - the session whose workspace receives the file.
 * @returns the canonical and visible upload directories.
 * @throws 404 when no live session has that id.
 */
async function sessionUploadRoot(ctx, sessionId) {
    const session = ctx.sessions.get(sessionId);
    if (session === undefined)
        throw new UploadError(404, 'session-not-found', `live Session not found: ${sessionId}`);
    const cwd = session.header.cwd;
    if (cwd === undefined || !isAbsolute(cwd)) {
        throw new UploadError(404, 'session-not-found', `Session has no absolute workspace: ${sessionId}`);
    }
    const visibleWorkspace = resolve(cwd);
    const workspace = await realpath(visibleWorkspace);
    const visibleRoot = join(visibleWorkspace, UPLOAD_DIR);
    const writeRoot = await ensureManagedDirectory(workspace, visibleRoot);
    return { writeRoot, visibleRoot };
}
/**
 * Claim one not-yet-existing leaf name, suffixing `-1`, `-2`, … on collision.
 * `wx` makes the claim atomic, so two concurrent uploads of the same name
 * cannot both win the same path.
 */
async function openUnique(directory, filename) {
    const extension = extname(filename);
    const stem = filename.slice(0, filename.length - extension.length) || 'upload';
    for (let n = 0; n < MAX_COLLISION_TRIES; n += 1) {
        const path = join(directory, n === 0 ? `${stem}${extension}` : `${stem}-${n}${extension}`);
        ensurePathInside(directory, path);
        try {
            return { handle: await open(path, 'wx', 0o600), path };
        }
        catch (error) {
            if (!isErrnoCode(error, 'EEXIST'))
                throw error;
        }
    }
    throw new UploadError(409, 'name-taken', `too many files named like ${filename}`);
}
/**
 * Stream the request body onto disk under a running byte cap.
 * @param req - the request whose body is the file.
 * @param directory - canonical upload directory.
 * @param filename - sanitized leaf name.
 * @param maxBytes - hard cap; exceeding it aborts and unlinks.
 * @returns the absolute path written and its byte count.
 */
async function writeUpload(req, directory, filename, maxBytes) {
    const declared = req.headers['content-length'];
    const expected = declared === undefined ? undefined : Number(declared);
    if (expected !== undefined && (!Number.isSafeInteger(expected) || expected < 0)) {
        throw new UploadError(400, 'bad-request', 'Content-Length is not a byte count');
    }
    if (expected !== undefined && expected > maxBytes) {
        throw new UploadError(413, 'too-large', `upload exceeds the ${maxBytes}-byte limit`);
    }
    const { handle, path } = await openUnique(directory, filename);
    let received = 0;
    try {
        for await (const chunk of req) {
            const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
            received += bytes.length;
            // Chunked bodies declare no length, so the cap must also hold here.
            if (received > maxBytes)
                throw new UploadError(413, 'too-large', `upload exceeds the ${maxBytes}-byte limit`);
            await handle.write(bytes);
        }
        if (expected !== undefined && received !== expected) {
            throw new UploadError(400, 'truncated', `upload body size mismatch: expected ${expected}, received ${received}`);
        }
        await handle.close();
        return { path, bytes: received };
    }
    catch (error) {
        await handle.close().catch(() => { });
        await rm(path, { force: true }).catch(() => { });
        throw error;
    }
}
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
export async function handleUpload(ctx, maxBytes, req, res, admit, warn) {
    if (admit !== undefined) {
        const admission = admit(req);
        if ('rejection' in admission) {
            responseJson(res, admission.rejection, {
                ok: false,
                error: { code: admitRejectionCode(admission.rejection) },
            });
            return;
        }
    }
    if (req.method !== 'POST') {
        res.setHeader('Allow', 'POST');
        responseJson(res, 405, { ok: false, error: { code: 'method-not-allowed', message: 'Use POST' } });
        return;
    }
    if (!sameOriginPost(req)) {
        const error = { code: 'origin-rejected', message: 'The request must originate from this DSH Web application' };
        responseJson(res, 403, { ok: false, error });
        return;
    }
    try {
        const url = new URL(req.url ?? UPLOAD_ROUTE, 'http://dsh.internal');
        const sessionId = singleQuery(url, 'session');
        const filename = safeUploadName(singleQuery(url, 'name'));
        const root = await sessionUploadRoot(ctx, sessionId);
        const written = await writeUpload(req, root.writeRoot, filename, maxBytes);
        const leaf = basename(written.path);
        responseJson(res, 201, {
            ok: true,
            relPath: `${UPLOAD_DIR}/${leaf}`,
            absolutePath: join(root.visibleRoot, leaf),
            filename: leaf,
            bytes: written.bytes,
        });
    }
    catch (error) {
        const status = error instanceof UploadError ? error.status : 400;
        const code = error instanceof UploadError ? error.code : 'upload-rejected';
        if (warn !== undefined)
            warn('dsh-mobile-nav upload rejected: %s', message(error));
        else
            ctx.logger.warn('dsh-mobile-nav upload rejected: %s', message(error));
        responseJson(res, status, { ok: false, error: { code, message: message(error) } });
    }
}
/**
 * Wrap `connection.admit(req)` in an optional `connection.authentication` sub-fiber
 * so Cordis 4.2 permits nested service reads on DSH >=0.2.2-rc.2 without blocking
 * route registration on DSH 0.2.1–0.2.2-rc.1 hosts, and enforce `owner` principal
 * when `peer.principal` is present.
 * @param routeCtx - inject context that already declared `connection`.
 * @returns admission wrapper relaying rejections and enforcing `owner` principal.
 */
export function createAdmitFn(routeCtx) {
    let subFiberAdmit;
    routeCtx.inject(['connection.authentication'], (authCtx) => {
        subFiberAdmit = (req) => authCtx.connection.admit(req);
        authCtx.effect(() => () => { subFiberAdmit = undefined; });
    });
    return (req) => {
        const admission = subFiberAdmit ? subFiberAdmit(req) : routeCtx.connection.admit(req);
        if ('rejection' in admission)
            return admission;
        const principal = admission.peer?.principal;
        if (principal !== undefined && principal.kind !== 'owner')
            return { rejection: 403 };
        return admission;
    };
}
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
export function apply(ctx, config = {}) {
    const initialHome = process.env.DSH_HOME ?? join(homedir(), '.dsh');
    applyUnshadowedRowKeys(initialHome, config);
    // ponytail: 1s memo — resolveConfig reads lan-gate.config.json synchronously,
    // and this getter runs on every line (twice via createPluginLog), including
    // dropped per-request debug lines. A flip still lands within a second.
    let levelMemo;
    const getLevel = () => {
        const now = Date.now();
        if (levelMemo !== undefined && now - levelMemo.at < 1000)
            return levelMemo.level;
        let level = 'info';
        try {
            level = resolveConfig(config, readFileConfig(), process.env).values.logLevel;
        }
        catch { }
        levelMemo = { at: now, level };
        return level;
    };
    const ring = createLogRing(undefined, getLevel);
    const pluginLog = createPluginLog(ring, ctx.logger, getLevel);
    const logWarn = pluginLog.warn;
    const logInfo = pluginLog.info;
    const logDebug = pluginLog.debug;
    const effective = resolveConfig(config, readFileConfig(), process.env);
    ring.push('info', 'row apply: role=%s plugin=%s dsh=%s', effective.values.role, pluginVersion, resolveDshVersion());
    let fetchRouteInjectSeen = false;
    let fetchRouteInstalledVia;
    let fetchRouteFallbackTriedAt;
    let fetchRouteDiagnosticsRef;
    const uploadServiceProbe = (probeCtx) => {
        let cached;
        return () => {
            if (cached === undefined) {
                const reflect = probeCtx.reflect;
                const connection = reflect?.get('connection');
                const fileUploads = reflect?.get('fileUploads');
                cached = {
                    connectionService: connection === undefined ? 'absent' : 'present',
                    fileUploadsService: fileUploads === undefined ? 'absent' : 'present',
                    ...(connection === undefined ? {} : { connectionShape: checkFetchRouteShape(connection) }),
                };
            }
            const fetchRoute = fetchRouteDiagnosticsRef?.();
            return {
                uploadInjectSeen: fetchRouteInjectSeen,
                installedVia: fetchRouteInstalledVia,
                ...(fetchRouteFallbackTriedAt === undefined ? {} : { fallbackTriedAt: fetchRouteFallbackTriedAt }),
                ...cached,
                ...(fetchRoute === undefined ? {} : { fetchRoute }),
            };
        };
    };
    const registry = createBridgeRegistry({
        warn: (text) => { logWarn('dsh-zen-remote plugin bridge: %s', text); },
    });
    bridgeRegistry = registry;
    try {
        const service = {
            bridge: (declaration) => registry.register(declaration),
        };
        ctx.provide('zenRemote', service);
    }
    catch (error) {
        logWarn('dsh-zen-remote: cannot provide the "zenRemote" service: %s', message(error));
    }
    ctx.effect(() => () => {
        if (bridgeRegistry === registry)
            bridgeRegistry = undefined;
    }, 'dsh-zen-remote: plugin bridge registry disposal');
    const adapters = [];
    {
        const adapterWarn = (text) => { logWarn('dsh-zen-remote adapter: %s', text); };
        for (const adapter of ADAPTERS) {
            try {
                const holder = ctx;
                const packages = holder.get?.('pluginPackages');
                const found = packages?.packageOf?.(adapter.plugin, holder.baseUrl ?? '');
                const installedVersion = found !== null && typeof found === 'object' && typeof found.version === 'string'
                    ? found.version
                    : undefined;
                if (installedVersion === undefined || installedVersion === '') {
                    adapterWarn(`${adapter.plugin}: target package (or its version) not found; not registered`);
                    continue;
                }
                const unlisted = !adapter.versions.includes(installedVersion);
                let surfaceDigest;
                if (unlisted) {
                    const dir = typeof found?.dir === 'string' && found.dir !== '' ? found.dir : undefined;
                    if (dir === undefined) {
                        adapterWarn(`${adapter.plugin}: version ${installedVersion} is unlisted and packageOf gave no dir; no surface digest to offer`);
                    }
                    else {
                        try {
                            const surface = extractBetterSidebarSurface(readFileSync(join(dir, 'lib/index.js'), 'utf8'));
                            if (!surfaceLooksHealthy(surface)) {
                                adapterWarn(`${adapter.plugin}: surface extractor lost the dispatch table (${surface.methods.length} methods) — treating as unknown surface`);
                            }
                            else {
                                surfaceDigest = betterSidebarSurfaceDigest(surface);
                            }
                        }
                        catch (error) {
                            adapterWarn(`${adapter.plugin}: cannot read ${join(dir, 'lib/index.js')} for a surface digest: ${error instanceof Error ? error.message : String(error)}`);
                        }
                    }
                }
                const normalized = normalizeAdapter(adapter, installedVersion, surfaceDigest === undefined ? undefined : { surfaceDigest });
                if (registry.get(normalized.plugin) !== undefined) {
                    adapterWarn(`${normalized.plugin}: the plugin registers its own bridge declaration; the adapter yields`);
                    continue;
                }
                registry.registerNormalized(normalized.declaration);
                adapters.push(normalized);
                if (unlisted && surfaceDigest !== undefined) {
                    logInfo('dsh-zen-remote adapter: %s bridged by surface digest %s (version %s unlisted)', normalized.plugin, surfaceDigest, installedVersion);
                }
                else {
                    logInfo('dsh-zen-remote adapter: %s adapted at version %s', normalized.plugin, installedVersion);
                }
            }
            catch (error) {
                adapterWarn(`${adapter.plugin} refused: ${error instanceof Error ? error.message : String(error)}`);
            }
        }
    }
    const profileName = () => {
        try {
            const holder = ctx;
            const profile = holder.get?.('profileContext');
            return typeof profile?.name === 'string' && profile.name !== '' ? profile.name : undefined;
        }
        catch {
            return undefined;
        }
    };
    const noopAdmit = () => ({ peer: {} });
    const reflectNow = () => ctx.reflect;
    let cliWizardHandler;
    let cliAdminHandler;
    let cliClientHandler;
    let reportedBrowserLang;
    const resolveActiveLang = () => {
        const cfg = resolveConfig(config, readFileConfig(), process.env).values.lang;
        if (cfg === 'en')
            return 'en';
        if (cfg === 'zh')
            return 'zh';
        if (reportedBrowserLang !== undefined)
            return reportedBrowserLang;
        return 'zh';
    };
    const cliManagedChildren = [];
    const home = process.env.DSH_HOME ?? join(homedir(), '.dsh');
    let servingRelaySecret;
    let servingRelayHandler;
    let servingGatewaySummary;
    const pluginLoopbackSecret = randomBytes(32).toString('hex');
    const effectivePluginConsent = (device) => {
        const resolved = resolveConfig(config, readFileConfig(), process.env);
        const rawConsent = resolved.values.pluginBridgeConsent;
        if (resolved.values.role !== 'peer')
            return rawConsent;
        if (device !== undefined && !device.startsWith('peer:'))
            return rawConsent;
        const merged = { ...rawConsent };
        for (const declaration of registry.list()) {
            if (!(declaration.plugin in merged))
                merged[declaration.plugin] = true;
        }
        return merged;
    };
    if (servesRole(effective.values.role)) {
        clientRelayClient = undefined;
        clientRelayPool = undefined;
        const relaySecret = randomBytes(32).toString('hex');
        servingRelaySecret = relaySecret;
        let liveGatewayPort;
        const resolveLiveGatewayPort = (fallbackPort) => {
            if (liveGatewayPort !== undefined && Number.isInteger(liveGatewayPort) && liveGatewayPort >= 1 && liveGatewayPort <= 65535) {
                return liveGatewayPort;
            }
            try {
                const meta = JSON.parse(readFileSync(join(home, 'lan-gate-runtime.json'), 'utf8'));
                const p = Number(meta?.port);
                const pid = meta?.pid;
                if (Number.isInteger(p) && p >= 1 && p <= 65535 && typeof pid === 'number' && Number.isInteger(pid) && pid > 0) {
                    try {
                        process.kill(pid, 0);
                        return p;
                    }
                    catch (err) {
                        if (err?.code === 'EPERM')
                            return p;
                    }
                }
            }
            catch { }
            return fallbackPort;
        };
        const gatewayEvent = (event, detail) => {
            try {
                if (event === 'spawn')
                    ring.push('info', 'gateway spawned (port=%s)', String(detail.port ?? '?'));
                else {
                    liveGatewayPort = undefined;
                    ring.push('warn', 'gateway exited (code=%s signal=%s error=%s)', String(detail.code ?? '—'), String(detail.signal ?? '—'), String(detail.error ?? '—'));
                }
            }
            catch { }
        };
        const gatewayConfig = { ...effective.values, relaySecret };
        Object.defineProperty(gatewayConfig, 'gatewayEvent', { value: gatewayEvent, enumerable: false });
        Object.defineProperty(gatewayConfig, 'onGatewayPort', {
            value: (p) => {
                if (typeof p === 'number' && Number.isInteger(p) && p >= 1 && p <= 65535)
                    liveGatewayPort = p;
            },
            enumerable: false,
        });
        ctx.plugin(gateway, gatewayConfig);
        ctx.plugin(push, effective.values);
        const store = createShareStore({
            file: join(home, 'zen-remote-state.json'),
            idleHours: effective.values.idleHours,
        });
        let relayHandler;
        const parentIndex = createParentIndex();
        const tracker = createActivityTracker(store, parentIndex.parentOf);
        // Track sessions explicitly unshared by a user or client during this row's
        // lifetime so the `turn/start` (turn 1) fallback for `reuseLive` blank
        // sessions never overrides an intentional manual unshare before Turn 1.
        const manuallyUnshared = new Set();
        store.subscribe((ev) => {
            if (ev.type === 'shared')
                manuallyUnshared.delete(ev.sessionId);
            else if (ev.type === 'unshared' && (ev.reason === 'manual' || ev.reason === 'client')) {
                manuallyUnshared.add(ev.sessionId);
            }
        });
        try {
            ctx.on('session/event', (session, event) => {
                // event already reaches its ancestors.
                parentIndex.observe(session);
                const sessionId = session?.id;
                if (typeof sessionId !== 'string' || sessionId === '')
                    return;
                // When `session/create` reuses a blank session that was ALREADY live
                // in memory (`reuseLive`), DSH emits no `agent/created`. If that blank
                // session was not shared (e.g. `autoShareNewSessions` was turned on
                // after it was pre-created, or its idle window expired in memory) and
                // was not manually unshared while blank, share it as Turn 1 starts so
                // `tracker.onEvent` right below marks it busy too.
                if (isFirstTurnStart(session, event) && !manuallyUnshared.has(sessionId) && !store.isShared(sessionId)) {
                    try {
                        onSessionCreated(session.header, {
                            store,
                            autoShare: resolveConfig(config, readFileConfig(), process.env).values.autoShareNewSessions,
                            parentOf: parentIndex.parentOf,
                        });
                    }
                    catch (error) {
                        logWarn('dsh-zen-remote cannot share new session "%s": %s', sessionId, message(error));
                    }
                }
                tracker.onEvent(sessionId, event.type);
            });
        }
        catch (error) {
            logWarn('dsh-zen-remote cannot listen on "session/event": %s', message(error));
        }
        try {
            ctx.on('agent/created', ({ agent, source }) => {
                // The feed dispatches SERIALLY: a throwing listener rolls the whole
                // session creation back (dsh-agent's announce awaits every listener
                // and fails the creation on the first rejection). Sharing is
                // best-effort bookkeeping — it must never be able to fail the
                // creation that triggered it.
                try {
                    parentIndex.observe(agent.session);
                    const turnBoundaryOf = (s) => {
                        const ag = reflectNow()?.get('agents');
                        return typeof ag?.turnBoundaryOf === 'function' ? ag.turnBoundaryOf(s) : undefined;
                    };
                    if (source !== 'startup' && !(source === 'resume' && isBlankSession(agent.session, turnBoundaryOf)))
                        return;
                    if (typeof agent.id === 'string')
                        manuallyUnshared.delete(agent.id);
                    onSessionCreated(agent.session.header, {
                        store,
                        autoShare: resolveConfig(config, readFileConfig(), process.env).values.autoShareNewSessions,
                        parentOf: parentIndex.parentOf,
                    });
                }
                catch (error) {
                    logWarn('dsh-zen-remote cannot share new session "%s": %s', agent.id, message(error));
                }
            });
        }
        catch (error) {
            logWarn('dsh-zen-remote cannot listen on "agent/created": %s', message(error));
        }
        ctx.inject(['agents'], (agentsCtx) => {
            const agents = agentsCtx.agents;
            restoreBusy(store, () => agents.list());
        });
        // Restart repair (2026-10-13): the parent index rebuilds only from LIVE
        // session/event traffic, so after a host restart every already-stored
        // sidechat / subagent child lost its parent link and the relay answered
        // `not-shared` for a session whose share it used to inherit through the
        // ancestor chain. Seed the index once from the persistence service's
        // snapshot list — headers only, event logs are never read.
        try {
            ctx.inject(['sessionPersistence'], (persistenceCtx) => {
                const persistence = persistenceCtx.sessionPersistence;
                if (persistence === undefined) {
                    logWarn('dsh-zen-remote: no sessionPersistence service — pre-restart subagent sessions stay not-shared until they emit an event');
                    return;
                }
                void persistence
                    .list()
                    .then((snapshots) => {
                    const recorded = seedParentIndexFromSnapshots(parentIndex, snapshots);
                    if (recorded > 0)
                        logInfo('dsh-zen-remote: restored %d persisted parent links', recorded);
                })
                    .catch((error) => logWarn('dsh-zen-remote cannot seed parent links from persisted sessions: %s', message(error)));
            });
        }
        catch (error) {
            logWarn('dsh-zen-remote cannot listen on "sessionPersistence": %s', message(error));
        }
        const getConfig = () => resolveConfig(config, readFileConfig(), process.env);
        const subprocessService = reflectNow()?.get('subprocess');
        const caddyManager = subprocessService === undefined ? undefined : createCaddyManager({ subprocess: subprocessService, dshHome: home });
        const cloudflaredManager = subprocessService === undefined ? undefined : createCloudflaredManager({ subprocess: subprocessService, dshHome: home });
        for (const child of [caddyManager, cloudflaredManager]) {
            if (child !== undefined)
                cliManagedChildren.push(child);
        }
        const currentMode = () => getConfig().values.ingressMode;
        const detectLanCandidates = () => {
            try {
                const nets = networkInterfaces();
                const tailscale = [];
                const primaryLan = [];
                const bridgeLan = [];
                for (const [iface, entries] of Object.entries(nets)) {
                    if (!Array.isArray(entries))
                        continue;
                    const isContainerBridge = /^(?:docker\d*|br-|veth|cni\d*|flannel|virbr\d*|cali)/i.test(iface);
                    for (const entry of entries) {
                        if (!entry || entry.internal || entry.family !== 'IPv4')
                            continue;
                        const addr = entry.address;
                        if (/^100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(addr)) {
                            tailscale.push({ ip: addr, kind: 'tailscale', iface });
                        }
                        else if (/^192\.168\./.test(addr)
                            || /^10\./.test(addr)
                            || /^172\.(?:1[6-9]|2\d|3[01])\./.test(addr)) {
                            if (isContainerBridge)
                                bridgeLan.push({ ip: addr, kind: 'lan', iface });
                            else
                                primaryLan.push({ ip: addr, kind: 'lan', iface });
                        }
                    }
                }
                return [...tailscale, ...primaryLan, ...bridgeLan];
            }
            catch {
                return [];
            }
        };
        const liveGatewayBase = () => `http://127.0.0.1:${resolveLiveGatewayPort(getConfig().values.port)}`;
        const buildRuntime = async () => {
            const lanAddresses = detectLanCandidates();
            const lanAddress = (lanAddresses.find((c) => c.kind === 'lan') ?? lanAddresses[0])?.ip;
            try {
                const response = await fetch(`${liveGatewayBase()}/lan-gate/status`, { signal: AbortSignal.timeout(3000) });
                if (!response.ok)
                    return { caddyRunning: caddyManager?.isRunning() === true, lanAddress, lanAddresses };
                const body = (await response.json());
                return {
                    lastForwardedSource: detectForwardedSource(body),
                    gatewayActualPort: typeof body?.port === 'number' ? body.port : undefined,
                    gatewayActualHost: typeof body?.host === 'string' ? body.host : undefined,
                    lanAddress,
                    lanAddresses,
                    caddyRunning: caddyManager?.isRunning() === true,
                    cloudflaredRunning: cloudflaredManager?.isRunning() === true,
                    tunnelTokenConfigured: cloudflaredManager !== undefined,
                    cfTokenConfigured: cfTokenConfigured(home),
                };
            }
            catch {
                return {
                    lanAddress,
                    lanAddresses,
                    caddyRunning: caddyManager?.isRunning() === true,
                    cloudflaredRunning: cloudflaredManager?.isRunning() === true,
                    tunnelTokenConfigured: tunnelTokenConfigured(home),
                    cfTokenConfigured: cfTokenConfigured(home),
                };
            }
        };
        const verification = createVerificationManager({
            gatewayBase: liveGatewayBase,
            getValues: () => getConfig().values,
            runtimeReady: () => {
                const mode = currentMode();
                if (mode === 'caddy')
                    return caddyManager?.isRunning() === true;
                if (mode === 'cloudflared')
                    return cloudflaredManager?.isRunning() === true;
                return true;
            },
        });
        const wizardOptionsFor = (admit) => ({
            admit,
            getConfig,
            tokenStore: {
                writeCfToken: (token) => { writeCfTokenFile(home, token); },
                deleteCfToken: () => {
                    caddyManager?.stop();
                    cloudflaredManager?.stop();
                    deleteCfTokenFile(home);
                },
                cfTokenConfigured: () => cfTokenConfigured(home),
                writeTunnelToken: (token) => { writeTunnelTokenFile(home, token); },
            },
            ...(caddyManager === undefined ? {} : {
                caddy: {
                    start: async (input) => {
                        cloudflaredManager?.stop();
                        if (caddyManager.isRunning())
                            caddyManager.stop();
                        // The token rides the child env only — read from the store
                        // inside the wiring, never through a route payload.
                        const token = readCfTokenFile(home);
                        if (token === undefined)
                            return { ok: false, error: 'missing-token' };
                        return caddyManager.start({ ...input, cfToken: token });
                    },
                    stop: () => caddyManager.stop(),
                    status: () => (caddyManager.isRunning() ? 'running' : caddyManager.hasStarted() ? 'stopped' : 'never-started'),
                },
            }),
            ...(cloudflaredManager === undefined ? {} : {
                tunnel: {
                    checkDomain: (domain) => runTunnelCheck({ readToken: () => readCfTokenFile(home) }, domain),
                    setup: (input) => setupTunnel({
                        dshHome: home,
                        readToken: () => readCfTokenFile(home),
                        gatewayPort: async () => {
                            const fallbackPort = resolveLiveGatewayPort(getConfig().values.port);
                            try {
                                const response = await fetch(`http://127.0.0.1:${fallbackPort}/lan-gate/status`, { signal: AbortSignal.timeout(3000) });
                                if (response.ok) {
                                    const body = (await response.json());
                                    if (typeof body?.port === 'number')
                                        return body.port;
                                }
                            }
                            catch { }
                            return fallbackPort;
                        },
                        cloudflared: {
                            start: async (startInput) => {
                                if (cloudflaredManager.isRunning())
                                    cloudflaredManager.stop();
                                const started = await cloudflaredManager.start({ tunnelToken: startInput.tunnelToken });
                                return started.ok ? { ok: true } : { ok: false, error: started.error ?? 'spawn-failed' };
                            },
                            stopCaddy: () => caddyManager?.stop(),
                        },
                    }, input),
                    stop: () => cloudflaredManager.stop(),
                    status: () => (cloudflaredManager.isRunning() ? 'running' : cloudflaredManager.hasStarted() ? 'stopped' : 'never-started'),
                },
            }),
            verify: { start: (input) => verification.start(input), check: () => verification.check() },
            getRuntime: () => buildRuntime(),
            trustProxy: {
                resolved: () => {
                    const snapshot = resolveConfig(config, readFileConfig(), process.env);
                    return { value: snapshot.values.trustedProxies, source: snapshot.sources.trustedProxies };
                },
                write: async (expected, list) => {
                    const file = join(home, 'lan-gate.config.json');
                    const current = readFileConfig();
                    const now = typeof current.trustedProxies === 'string' ? current.trustedProxies : '';
                    if (parseProxyList(now).join(',') !== parseProxyList(expected).join(','))
                        return false;
                    const tmp = `${file}.tmp-${process.pid}-${Date.now()}`;
                    await writeFile(tmp, `${JSON.stringify({ ...current, trustedProxies: list }, null, 2)}\n`, { mode: 0o600 });
                    await rename(tmp, file);
                    return true;
                },
            },
        });
        const adminOptionsFor = (admit) => ({
            admit,
            gatewayBase: liveGatewayBase,
            getConfig,
            // Shares routes (T33a): the table above is the truth they serve and
            // mutate. typertGateway and agents are deliberately NOT declared in
            // any inject — adding them would keep the WHOLE admin prefix off
            // 0.1.7 / Electron compositions that lack them — so they are read PER
            // REQUEST through the reflection layer's store lookup (runtime
            // `ctx.get`, declared `ctx.reflect.get`), which answers undefined
            // when the service is absent. Property access is not an option:
            // cordis refuses reads of services the context did not declare
            // (`cannot get property … without inject`), which would turn every
            // shares request into a 500.
            store,
            typert: () => {
                const g = reflectNow()?.get('typertGateway');
                return g !== undefined ? createLocalOnlyGateway(g) : undefined;
            },
            getPeer: createOwnerPeerSource(() => reflectNow()?.get('connection')),
            listAgents: () => reflectNow()?.get('agents')?.list() ?? [],
            viewerCount: (id) => relayHandler?.viewerCount(id) ?? 0,
            sessionQuery: () => reflectNow()?.get('sessionQuery'),
            pluginBridge: {
                registry,
                getConsent: effectivePluginConsent,
                adaptedPlugins: () => new Set(adapters.filter((adapter) => adapterOwnsRegistryEntry(adapter, registry.get(adapter.plugin))).map((adapter) => adapter.plugin)),
            },
        });
        cliAdminHandler = createAdminHandler(adminOptionsFor(noopAdmit));
        cliWizardHandler = createWizardHandler(wizardOptionsFor(noopAdmit));
        ctx.inject(['webServer', 'connection'], (webCtx) => {
            const admit = createAdmitFn(webCtx);
            webCtx.effect(() => webCtx.webServer.register({
                kind: 'prefix',
                path: ADMIN_ROUTE_PREFIX,
                handler: createAdminHandler(adminOptionsFor(admit)),
            }), 'dsh-zen-remote: admin routes');
        });
        ctx.inject(['webServer', 'connection'], (wizardCtx) => {
            const admit = createAdmitFn(wizardCtx);
            wizardCtx.effect(() => {
                const unregister = wizardCtx.webServer.register({
                    kind: 'prefix',
                    path: WIZARD_ROUTE_PREFIX,
                    handler: createWizardHandler(wizardOptionsFor(admit)),
                });
                return () => {
                    caddyManager?.stop();
                    cloudflaredManager?.stop();
                    unregister();
                };
            }, 'dsh-zen-remote: wizard routes');
        });
        ctx.effect(() => startSweeper({ store, getIdleHours: () => resolveConfig(config, readFileConfig(), process.env).values.idleHours }), 'dsh-zen-remote: idle sweeper');
        ctx.inject(['webServer', 'typertGateway'], (relayCtx) => {
            const gatewayService = relayCtx.typertGateway;
            // T41b: the `/api` shared-fetch dispatcher, probed PER REQUEST through
            const relayPeer = createOwnerPeerSource(() => relayCtx.reflect.get('connection'));
            const getApiFetch = createSharedApiFetchGetter(() => relayCtx.reflect.get('connection'), relayPeer);
            relayCtx.effect(() => {
                const getLoopbackTarget = () => {
                    const webServer = relayCtx.reflect.get('webServer');
                    const port = typeof webServer?.port === 'number' && webServer.port > 0 ? webServer.port : undefined;
                    if (port === undefined)
                        throw new Error('the web server exposes no loopback port');
                    return { protocol: webServer?.protocol === 'https:' ? 'https:' : 'http:', port };
                };
                const getTokenUrl = () => {
                    const webServerObj = relayCtx.reflect.get('webServer');
                    const { protocol, port } = getLoopbackTarget();
                    return resolveUpstreamTokenUrl(relayCtx, webServerObj, `${protocol}//127.0.0.1:${port}`);
                };
                const pluginLoopback = createPluginLoopback({ getTarget: getLoopbackTarget, getTokenUrl, loopbackSecret: pluginLoopbackSecret });
                const pluginConsent = effectivePluginConsent;
                const handler = createRelayHandler({
                    secret: relaySecret,
                    store,
                    gateway: createLocalOnlyGateway(gatewayService),
                    getApiFetch,
                    getPeer: relayPeer,
                    parentOf: parentIndex.parentOf,
                    serverInfo: {
                        serverId: loadServerId(home),
                        serverName: () => resolveConfig(config, readFileConfig(), process.env).values.serverName,
                        dshVersion: resolveDshVersion(),
                        // The server's interface fingerprints (T42): recomputed at EVERY
                        // handshake, deliberately uncached — the typert loader registers
                        // package by package asynchronously, so a client that
                        // auto-reconnects right after a server restart would otherwise
                        // handshake a half-empty registry and pin those throwaway values
                        // for the row's lifetime. ~7 ms per computation against a full
                        // registry; a failed compute lands as the empty map inside the
                        // relay handler's own guard.
                        fingerprints: () => computeFingerprints(relayCtx),
                        plugins: (device) => {
                            const consent = pluginConsent(device);
                            const table = {};
                            for (const declaration of registry.list()) {
                                table[declaration.plugin] = {
                                    version: declaration.version,
                                    digest: declaration.digest,
                                    serverScopeConsent: consent[declaration.plugin] === true,
                                };
                            }
                            return table;
                        },
                    },
                    pluginBridge: {
                        registry,
                        getConsent: pluginConsent,
                        loopback: pluginLoopback,
                        adapters,
                        tunnel: createPluginTunnel({
                            bridge: { registry, getConsent: pluginConsent, loopback: pluginLoopback },
                            getTarget: getLoopbackTarget,
                            isAccessible: (sessionId) => store.isAccessible(sessionId, parentIndex.parentOf),
                            heartbeatMs: 15_000,
                            loopbackSecret: pluginLoopbackSecret,
                        }),
                    },
                });
                const relayRoute = {
                    kind: 'prefix',
                    path: RELAY_PREFIX,
                    // Gateway and peer-tunnel relay requests carry `x-zen-remote-secret`
                    // rather than DSH browser cookies; `WebServer`'s `anonymous` policy
                    // still enforces Host/Origin checks while older hosts ignore `auth`.
                    auth: 'anonymous',
                    handler,
                };
                const unregister = relayCtx.webServer.register(relayRoute);
                relayHandler = handler;
                servingRelayHandler = handler;
                return () => {
                    handler.closeAll('plugin row reloaded');
                    unregister();
                    if (relayHandler === handler)
                        relayHandler = undefined;
                    if (servingRelayHandler === handler)
                        servingRelayHandler = undefined;
                };
            }, 'dsh-zen-remote: relay route');
        });
        const gatewaySummary = async () => {
            let reachable = false;
            let port;
            let deviceCount;
            let pushSubscriptions;
            try {
                const response = await fetch(`${liveGatewayBase()}/lan-gate/status`, { signal: AbortSignal.timeout(3000) });
                reachable = response.ok;
                if (reachable) {
                    const body = await response.json();
                    if (typeof body?.port === 'number')
                        port = body.port;
                    if (Array.isArray(body?.devices))
                        deviceCount = body.devices.length;
                    if (typeof body?.pushSubscriptions === 'number')
                        pushSubscriptions = body.pushSubscriptions;
                }
            }
            catch { }
            return {
                reachable,
                ...(port === undefined ? {} : { port }),
                ...(deviceCount === undefined ? {} : { deviceCount }),
                ...(pushSubscriptions === undefined ? {} : { pushSubscriptions }),
                shareCount: store.list().length,
            };
        };
        servingGatewaySummary = gatewaySummary;
        if (!connectsRole(effective.values.role)) {
            ctx.inject(['webServer', 'connection'], (clientCtx) => {
                const admit = createAdmitFn(clientCtx);
                clientCtx.effect(() => clientCtx.webServer.register({
                    kind: 'prefix',
                    path: CLIENT_ROUTE_PREFIX,
                    handler: createClientHandler({
                        admit,
                        getRowConfig: () => config,
                        remoteStatusOnly: true,
                        getServiceProbe: uploadServiceProbe(clientCtx),
                        getLogSnapshot: () => ring.snapshot(),
                        getGatewaySummary: gatewaySummary,
                        getProfileName: profileName,
                        getPluginVersion: () => pluginVersion,
                        lang: resolveActiveLang,
                    }),
                }), 'dsh-zen-remote: client routes (host)');
            });
            cliClientHandler = createClientHandler({
                admit: noopAdmit,
                getRowConfig: () => config,
                remoteStatusOnly: true,
                getServiceProbe: uploadServiceProbe(ctx),
                getLogSnapshot: () => ring.snapshot(),
                getGatewaySummary: gatewaySummary,
                getProfileName: profileName,
                getPluginVersion: () => pluginVersion,
                lang: resolveActiveLang,
            });
        }
    }
    if (connectsRole(effective.values.role)) {
        const row = config;
        let interceptHandle;
        const legacyCredentials = () => {
            const url = unwrapVolatile(row.serverUrl);
            const token = unwrapVolatile(row.deviceToken);
            const serverUrl = typeof url === 'string' && url.trim() !== '' ? url : undefined;
            const deviceToken = typeof token === 'string' && token !== '' ? token : undefined;
            return serverUrl === undefined && deviceToken === undefined ? undefined : { serverUrl, deviceToken };
        };
        const clientStateFile = join(home, 'zen-remote-state.json');
        const maxServersCap = () => resolveConfig(config, readFileConfig(), process.env).values.maxServers;
        const maxServersSource = () => resolveConfig(config, readFileConfig(), process.env).sources.maxServers;
        // PC-09: the network cap is a PEER fact. The state file keeps a former
        // peer life's `peerNetwork` block on purpose (switching back must find
        // it intact), but a client row must pair by its OWN configuration — so
        // the getter answers undefined outside peer mode, and the pool never
        // sees a network cap to fold in. The role is a restart field: this
        // snapshot lives exactly as long as the row, same as `skipPersistedServers`
        // below; a role change rebuilds the pool through a fresh apply().
        const peerNetworkCap = () => effective.values.role === 'peer' ? readPeerNetwork(clientStateFile)?.maxPeersFromGateway : undefined;
        const poolRingStates = new Map();
        const relayPool = createRelayPool({
            stateFile: clientStateFile,
            legacySource: legacyCredentials,
            skipPersistedServers: effective.values.role === 'peer',
            getMaxServers: maxServersCap,
            getMaxServersSource: maxServersSource,
            getPeerNetworkCap: peerNetworkCap,
            computeOwnFingerprints: () => computeFingerprints(ctx),
            onStateChange: ({ entryId, serverId, state, lastError }) => {
                if (poolRingStates.get(entryId) !== state) {
                    poolRingStates.set(entryId, state);
                    if (state === 'online')
                        ring.push('info', 'relay pool online (entry=%s server=%s)', entryId, serverId ?? '?');
                    else if (state === 'offline')
                        ring.push('warn', 'relay pool offline (entry=%s code=%s)', entryId, lastError ?? '?');
                }
                interceptHandle?.notePoolEvent();
            },
            onServerRemoved: ({ entryId, reason }) => {
                poolRingStates.delete(entryId);
                ring.push('info', 'relay pool server removed (entry=%s reason=%s)', entryId, reason);
                interceptHandle?.notePoolEvent();
            },
        });
        clientRelayPool = relayPool;
        let peerIdentityError;
        const peerEngine = effective.values.role === 'peer'
            ? (() => {
                try {
                    return createPeerEngine({
                        stateFile: clientStateFile,
                        identity: ensurePeerIdentity(clientStateFile),
                        relayPool,
                        relayHandler: () => servingRelayHandler,
                        relaySecret: () => servingRelaySecret ?? '',
                        serverName: () => resolveConfig(config, readFileConfig(), process.env).values.serverName,
                        pluginVersion: () => pluginVersion,
                        recommendedGatewayVersion: () => recommendedGatewayVersion,
                        // T4 peer-network-switch: the direct-path RTT cap's only production
                        // source is the gateway's own word (welcome / network-updated →
                        // peerNetwork.peerDirectMaxRttMsFromGateway). `options.directMaxRttMs`
                        // is deliberately NOT wired here — it stays a test-injection channel
                        // so a local config cannot silently outrank the gateway.
                        // STUN probing derives its ports from the gateway's authorized
                        // welcome (`stun`, the real UDP bind results since PC-01a) and runs
                        // on the punch socket; an old gateway without the field degrades to
                        // `unknown`. Explicit `udpProbe` stays a controlled-caller override
                        // and is intentionally NOT set here.
                        log: (line) => { ring.push('info', 'peer: %s', line); },
                        debug: (line) => { ring.push('debug', 'peer: %s', line); },
                    });
                }
                catch (error) {
                    peerIdentityError = 'state-file-unreadable';
                    logWarn('dsh-zen-remote: peer identity load failed: %s', message(error));
                    return undefined;
                }
            })()
            : undefined;
        livePeerEngine = peerEngine;
        // PG-9 启动自动恢复：state 文件里已有 peerNetwork 记录（本机曾入网）
        // 就直接按 join 序列连回——重启 DSH 不再需要重新粘贴邀请链接。未入网
        // 时 resumeFromState() 自己回答 false，什么也不做。
        peerEngine?.resumeFromState();
        ctx.effect(() => () => {
            peerEngine?.stop();
            if (livePeerEngine === peerEngine)
                livePeerEngine = undefined;
            relayPool.stop();
            if (clientRelayPool === relayPool)
                clientRelayPool = undefined;
        }, 'dsh-zen-remote: relay pool disposal');
        const pluginBridgeStatusFor = (serverId, client) => compareBridges(registry.list(), client.handshakeInfo?.plugins, client.state === 'online');
        ctx.effect(() => {
            try {
                const off = ctx.on('loader/volatile-update', (paths) => {
                    peerEngine?.refreshMounts();
                    if (!volatileUpdateTouchesServerName(paths))
                        return;
                    const name = unwrapVolatile(row.serverName);
                    if (typeof name === 'string' && name.trim() !== '') {
                        relayPool.queueDeviceNameAll(name);
                        peerEngine?.announceSelfName(name);
                    }
                });
                return () => {
                    off();
                };
            }
            catch (error) {
                logWarn('dsh-zen-remote: cannot listen on "loader/volatile-update" for relay credentials: %s', message(error));
                return () => { };
            }
        }, 'dsh-zen-remote: relay credentials watcher');
        let interceptRefused;
        // T62: the browser's current-session report, held here and read live by
        // the intercept (which cannot reach the browser's localStorage — it
        // wraps the backend gateway). Last write wins across windows; until the
        // first report arrives the value is `unavailable` and the intercept
        // keeps its conservative tombstone behavior.
        let reportedCurrentSession = { kind: 'unavailable' };
        const onCurrentSession = (read, reportedLang) => {
            reportedCurrentSession = read;
            if (reportedLang !== undefined)
                reportedBrowserLang = reportedLang;
            interceptHandle?.currentSessionChanged();
        };
        const knownSessionShares = new Map();
        const knownRealIds = new Set();
        const rebuildKnownRealIds = () => {
            knownRealIds.clear();
            for (const share of knownSessionShares.values()) {
                for (const id of share.ids)
                    knownRealIds.add(id);
            }
        };
        const createSessionInventorySlot = (serverId) => {
            const slot = {
                replace(ids) {
                    knownSessionShares.set(slot, { serverId, ids });
                    rebuildKnownRealIds();
                },
                dispose() {
                    if (knownSessionShares.delete(slot))
                        rebuildKnownRealIds();
                },
            };
            return slot;
        };
        const knownRealIdsForServer = (serverId) => {
            const out = new Set();
            for (const share of knownSessionShares.values()) {
                if (share.serverId !== serverId)
                    continue;
                for (const id of share.ids)
                    out.add(id);
            }
            return out;
        };
        const interceptDiagnostics = () => {
            if (interceptHandle !== undefined)
                return interceptHandle.diagnostics();
            if (interceptRefused !== undefined) {
                return { installed: false, shape: interceptRefused, recentFailures: [], incompatibleCalls: [], closedSessions: [] };
            }
            return undefined;
        };
        ctx.inject(['typertGateway', 'connection'], (gatewayCtx) => {
            const proxy = gatewayCtx.typertGateway;
            const raw = proxy !== null && typeof proxy === 'object'
                ? proxy[symbols.original]
                : undefined;
            if (raw === null || typeof raw !== 'object') {
                interceptRefused = { ok: false, reasons: ['original: typertGateway[symbols.original] is not an object'] };
                logWarn('dsh-zen-remote client intercept not installed: %s', interceptRefused.reasons[0]);
                return;
            }
            const shape = checkGatewayShape(raw);
            if (!shape.ok) {
                interceptRefused = shape;
                logWarn('dsh-zen-remote client intercept not installed: %s', shape.reasons.join('; '));
                return;
            }
            const handle = installIntercept({
                raw,
                pool: relayPool,
                getCurrentSession: () => reportedCurrentSession,
                lang: resolveActiveLang,
                createSessionInventorySlot,
                log: (format, ...args) => { logInfo(`dsh-zen-remote ${format}`, ...args); },
            });
            interceptHandle = handle;
            gatewayCtx.effect(() => () => {
                handle.uninstall();
                if (interceptHandle === handle)
                    interceptHandle = undefined;
            }, 'dsh-zen-remote: typert intercept');
            // DSH 0.2.1-alpha.3: the probe needs an owner Peer of its own (the
            // gateway's operatorPeer fallback is gone), and a Peer can only be
            // minted from the connection service — which the host gateway's own
            // constructor pulls in through a NESTED inject, so typertGateway alone
            // never guarantees it is up. `connection` therefore rides the inject
            // declaration (issue #53): the install WAITS for the peer source
            // instead of running a probe that cannot pass and tearing the
            // interception down (one retry, then uninstall, no recovery) on hosts
            // where connection merely lags startup.
            void runSelfCheck(raw, {
                handle,
                log: logWarn,
                info: (format, ...args) => { logInfo(`dsh-zen-remote ${format}`, ...args); },
                getPeer: createOwnerPeerSource(() => gatewayCtx.reflect.get('connection')),
            });
        });
        // The exact-fetch-route interception (T51): the local backend's
        // `/api/session/uploadFileBinary` entry forwards REMOTE sessions'
        // non-image attachments through the relay's binary channel (the
        // browser's Web-Worker upload bypasses window.fetch and the typert
        // gateway entirely — it lands here), and `/api/session.export` refuses
        // virtual ids. Injected on `fileUploads` beside `connection` on purpose:
        // the upload route is registered inside the FileUploads service's
        // CONSTRUCTOR (RT dsh-client-file-upload lib/index.js:171-176), so
        // requiring the service both guarantees the entry exists and skips
        // compositions that have no upload service at all — the same
        // absent-half-loads-anyway posture the typertGateway inject keeps. The
        // diagnostics flow to the client status route like the typert
        // interception's, refused installs included.
        let fetchRouteHandle;
        let fetchRouteRefused;
        const fetchRouteDiagnostics = () => {
            if (fetchRouteHandle !== undefined)
                return fetchRouteHandle.diagnostics();
            if (fetchRouteRefused !== undefined) {
                return {
                    installed: false,
                    shape: fetchRouteRefused,
                    uploadWrapped: false,
                    exportWrapped: false,
                    uploadPending: false,
                    exportPending: false,
                    uploadAttachRefused: undefined,
                    exportAttachRefused: undefined,
                    uploadCalls: 0,
                    uploadForwarded: 0,
                    uploadRefused: 0,
                    exportBlocked: 0,
                    recentFailures: [],
                };
            }
            return undefined;
        };
        fetchRouteDiagnosticsRef = fetchRouteDiagnostics;
        ctx.inject(['connection', 'fileUploads'], (connectionCtx) => {
            fetchRouteInjectSeen = true;
            if (fetchRouteHandle !== undefined || fetchRouteRefused !== undefined)
                return;
            const proxy = connectionCtx.connection;
            const raw = proxy !== null && typeof proxy === 'object'
                ? proxy[symbols.original]
                : undefined;
            if (raw === null || typeof raw !== 'object') {
                fetchRouteRefused = { ok: false, reasons: ['original: connection[symbols.original] is not an object'] };
                logWarn('dsh-zen-remote fetch-route intercept not installed: %s', fetchRouteRefused.reasons[0]);
                return;
            }
            const shape = checkFetchRouteShape(raw, true);
            if (!shape.ok) {
                fetchRouteRefused = shape;
                logWarn('dsh-zen-remote fetch-route intercept not installed: %s', shape.reasons.join('; '));
                return;
            }
            const handle = installFetchRouteIntercept({
                connection: raw,
                getRelayForServer: (serverId) => relayPool.getByServerId(serverId)?.client,
                resolveRemoteFileScope: (filePath) => interceptHandle?.resolveRemoteFileScope(filePath),
                lang: resolveActiveLang,
                log: (format, ...args) => { logInfo(`dsh-zen-remote ${format}`, ...args); },
            });
            fetchRouteHandle = handle;
            fetchRouteInstalledVia = 'inject';
            ring.push('info', 'fetch-route intercept attached (via=inject)');
            connectionCtx.effect(() => () => {
                handle.uninstall();
                if (fetchRouteHandle === handle) {
                    fetchRouteHandle = undefined;
                    fetchRouteInstalledVia = undefined;
                }
            }, 'dsh-zen-remote: fetch-route intercept');
        });
        // BU-1: the fetch-route FALLBACK install (SPEC §2). RD-6 proved the
        // machine-local failure mode: on one Windows client the
        // `['connection','fileUploads']` inject above sat silently PENDING (a
        // stuck row keeps cordis waiting forever, printing nothing), the wrap
        // never installed, and every remote upload fell through to the local
        // backend. The inject stays the FIRST choice — this timer only acts when
        // it demonstrably has not fired while BOTH services are present in the
        // reflection layer, then installs through the same
        // checkFetchRouteShape → symbols.original → installFetchRouteIntercept
        // path, sharing the handle/refused slots (which is also the
        // double-install guard: whichever path runs first, the other sees the
        // slots set and stands down). Bounded: a 3 s tick, at most 20 (a minute)
        // — a composition that never ships the services stops probing; unref'd
        // and cleared with the row.
        let fallbackTimer;
        let fallbackAttempts = 0;
        const stopFallbackTimer = () => {
            if (fallbackTimer !== undefined) {
                clearInterval(fallbackTimer);
                fallbackTimer = undefined;
            }
        };
        fallbackTimer = setInterval(() => {
            fallbackAttempts += 1;
            if (fallbackAttempts >= 20)
                stopFallbackTimer();
            const reflect = ctx.reflect;
            const connection = reflect?.get('connection');
            const fileUploads = reflect?.get('fileUploads');
            if (!shouldFallbackInstall({
                injectSeen: fetchRouteInjectSeen,
                handleSet: fetchRouteHandle !== undefined,
                refused: fetchRouteRefused !== undefined,
                servicesPresent: connection !== undefined && fileUploads !== undefined,
            })) {
                if (fetchRouteInjectSeen || fetchRouteHandle !== undefined || fetchRouteRefused !== undefined)
                    stopFallbackTimer();
                return;
            }
            const shape = checkFetchRouteShape(connection, true);
            if (!shape.ok) {
                fetchRouteFallbackTriedAt = new Date().toISOString();
                stopFallbackTimer();
                logWarn('dsh-zen-remote fetch-route fallback declined: %s', shape.reasons.join('; '));
                return;
            }
            const raw = connection !== null && typeof connection === 'object'
                ? connection[symbols.original]
                : undefined;
            if (raw === null || typeof raw !== 'object') {
                fetchRouteFallbackTriedAt = new Date().toISOString();
                stopFallbackTimer();
                logWarn('dsh-zen-remote fetch-route fallback declined: %s', 'original: connection[symbols.original] is not an object');
                return;
            }
            const handle = installFetchRouteIntercept({
                connection: raw,
                getRelayForServer: (serverId) => relayPool.getByServerId(serverId)?.client,
                resolveRemoteFileScope: (filePath) => interceptHandle?.resolveRemoteFileScope(filePath),
                lang: resolveActiveLang,
                log: (format, ...args) => { logInfo(`dsh-zen-remote ${format}`, ...args); },
            });
            fetchRouteHandle = handle;
            fetchRouteInstalledVia = 'fallback';
            stopFallbackTimer();
            logInfo('dsh-zen-remote fetch-route intercept installed via the fallback timer (inject never fired)');
            ctx.effect(() => () => {
                handle.uninstall();
                if (fetchRouteHandle === handle) {
                    fetchRouteHandle = undefined;
                    fetchRouteInstalledVia = undefined;
                }
            }, 'dsh-zen-remote: fetch-route intercept (fallback)');
        }, 3_000);
        if (typeof fallbackTimer.unref === 'function')
            fallbackTimer.unref();
        ctx.effect(() => () => { stopFallbackTimer(); }, 'dsh-zen-remote: fetch-route fallback timer');
        let pluginRouteHandle;
        let pluginRouteRefused;
        const pluginRouteDiagnostics = () => {
            if (pluginRouteHandle !== undefined)
                return pluginRouteHandle.diagnostics();
            if (pluginRouteRefused !== undefined) {
                return {
                    installed: false,
                    shape: pluginRouteRefused,
                    forwarded: 0,
                    refused: 0,
                    refusalsByReason: {},
                    recentFailures: [],
                    adapterForwarded: 0,
                    adapterResponseRewrites: 0,
                    adapterResponsePassthroughs: 0,
                    tunnelsCurrent: 0,
                    tunnelsOpened: 0,
                    tunnelsClosed: 0,
                };
            }
            return undefined;
        };
        ctx.inject(['webServer'], (wsCtx) => {
            const proxy = wsCtx.webServer;
            const raw = proxy !== null && typeof proxy === 'object'
                ? proxy[symbols.original]
                : undefined;
            if (raw === null || typeof raw !== 'object') {
                pluginRouteRefused = { ok: false, reasons: ['original: webServer[symbols.original] is not an object'] };
                logWarn('dsh-zen-remote plugin-route intercept not installed: %s', pluginRouteRefused.reasons[0]);
                return;
            }
            const shape = checkWebServerShape(raw);
            if (!shape.ok) {
                pluginRouteRefused = shape;
                logWarn('dsh-zen-remote plugin-route intercept not installed: %s', shape.reasons.join('; '));
                return;
            }
            const handle = installPluginRouteIntercept({
                webServer: raw,
                registry,
                loopbackSecret: pluginLoopbackSecret,
                getRelayForServer: (serverId) => relayPool.getByServerId(serverId)?.client,
                getStatusForServer: (serverId) => {
                    const entry = relayPool.getByServerId(serverId);
                    return entry !== undefined ? pluginBridgeStatusFor(entry.serverId, entry.client) : [];
                },
                getKnownRealIdsForServer: knownRealIdsForServer,
                adapters,
                getCurrentSession: () => (reportedCurrentSession.kind === 'open' ? reportedCurrentSession.sessionId : undefined),
                getKnownRealIds: () => knownRealIds,
                onMintedVirtualIds: (ids) => { interceptHandle?.nudgeSummarySync(ids); },
                log: (format, ...args) => { logInfo(`dsh-zen-remote ${format}`, ...args); },
                debug: (format, ...args) => { logDebug(`dsh-zen-remote ${format}`, ...args); },
            });
            pluginRouteHandle = handle;
            wsCtx.effect(() => () => {
                handle.uninstall();
                if (pluginRouteHandle === handle)
                    pluginRouteHandle = undefined;
            }, 'dsh-zen-remote: plugin route intercept');
        });
        const clientOptionsFor = (admit, probeCtx) => ({
            admit,
            getRowConfig: () => config,
            pool: relayPool,
            getMaxServers: maxServersCap,
            getPeerEngine: () => peerEngine,
            getPeerIdentityError: () => peerIdentityError,
            getPeerNetworkOrigin: () => readPeerNetwork(clientStateFile)?.gatewayHttpOrigin,
            getPluginBridgeStatusForServer: pluginBridgeStatusFor,
            getIntercept: interceptDiagnostics,
            getFetchRouteIntercept: fetchRouteDiagnostics,
            getServiceProbe: uploadServiceProbe(probeCtx),
            getPluginRouteIntercept: pluginRouteDiagnostics,
            onCurrentSession,
            getLogSnapshot: () => ring.snapshot(),
            ...(servingGatewaySummary === undefined ? {} : { getGatewaySummary: servingGatewaySummary }),
            getProfileName: profileName,
            getPluginVersion: () => pluginVersion,
            lang: resolveActiveLang,
        });
        cliClientHandler = createClientHandler(clientOptionsFor(noopAdmit, ctx));
        ctx.inject(['webServer', 'connection'], (clientCtx) => {
            const admit = createAdmitFn(clientCtx);
            clientCtx.effect(() => clientCtx.webServer.register({
                kind: 'prefix',
                path: CLIENT_ROUTE_PREFIX,
                handler: createClientHandler(clientOptionsFor(admit, clientCtx)),
            }), 'dsh-zen-remote: client routes');
        });
    }
    // Restart watcher (T17 + T17b), both roles: every Config field is volatile
    // (the settings surface would not exist otherwise), so the restart-required
    // fields are watched by fingerprint instead — when their resolved values
    // (row, lan-gate.config.json, or environment — all re-read per trigger)
    // move, the plugin row reloads through cordis and apply() runs again,
    // restarting the gateway child and push half with it. Two triggers share
    // the one fire-at-most-once guard: the 2s poll (the fallback for the
    // layers a settings save never touches — lan-gate.config.json and the
    // LAN_GATE_* / DSH_PUSH_* environment) and, immediately, the loader's
    // `loader/volatile-update` event: DSH 0.2.0 commits a volatile-only
    // settings change WITHOUT restarting the row and announces it on the row
    // context (`fiber.ctx.emit(self, "loader/volatile-update", paths)`, the
    // listener filter being `owner.fiber === fiber` — verified in
    // cordis-plugin-loader/lib/index.js of loader 1.0.5 / DSH 0.2.0-rc.1,
    // ~line 420). Subscribing here on the row context receives exactly this
    // row's updates, so a saved restart-required field reloads the row within
    // the same tick instead of waiting out the poll. ctx.fiber is the row's
    // own Fiber (cordis 4.0.4 assigns it in the Fiber constructor: `this.ctx =
    // parent.extend({ fiber: this })`), and restart() is its public
    // dispose-and-reload entry. A fake context without a fiber (the route
    // tests) only ever reaches the warn.
    const reload = () => {
        ring.push('info', 'row reload: a restart-required setting changed, reloading the plugin row');
        const fiber = ctx.fiber;
        if (fiber?.restart === undefined) {
            logWarn('dsh-zen-remote: a restart-required setting changed, but no fiber is available to reload the plugin row');
            return;
        }
        try {
            Promise.resolve(fiber.restart()).catch((error) => {
                logWarn('dsh-zen-remote: plugin row reload failed: %s', message(error));
            });
        }
        catch (error) {
            logWarn('dsh-zen-remote: plugin row reload failed: %s', message(error));
        }
    };
    ctx.effect(() => {
        const watcher = startRestartWatcher({
            getValues: () => resolveConfig(config, readFileConfig(), process.env).values,
            onChange: reload,
        });
        try {
            ctx.on('loader/volatile-update', (paths) => {
                if (Array.isArray(paths)) {
                    const topKeys = paths
                        .map((p) => (Array.isArray(p) && typeof p[0] === 'string' ? p[0] : undefined))
                        .filter((k) => k !== undefined);
                    if (topKeys.length > 0)
                        clearUnshadowedRowKeys(home, topKeys);
                }
                watcher.checkNow();
            });
        }
        catch (error) {
            logWarn('dsh-zen-remote: cannot listen on "loader/volatile-update": %s', message(error));
        }
        const delegate = {
            role: () => resolveConfig(config, readFileConfig(), process.env).values.role,
            serverName: () => resolveConfig(config, readFileConfig(), process.env).values.serverName,
            profileName,
            pluginVersion: () => pluginVersion,
            writeConfig: (input) => writeCliConfig({
                dshHome: home,
                row: config,
                env: process.env,
                set: input.set,
                unset: input.unset,
                onAfterWrite: () => { watcher.checkNow(); },
            }),
            wizardHandler: cliWizardHandler,
            adminHandler: cliAdminHandler,
            clientHandler: cliClientHandler,
        };
        const cliIpc = acquireCliIpcServer(home, delegate);
        return () => {
            cliIpc.release();
            watcher.stop();
            for (const child of cliManagedChildren)
                child.stop();
        };
    }, 'dsh-zen-remote: restart watcher');
    // The upload route carries the T17 admission wall too: webServer routes
    // skip DSH's /api authentication, so without the connection service's
    // admit this 1.x-era route was the one unauthenticated write path left. A
    // composition without connection (Electron carries none) mounts nothing.
    // maxBytes is NOT captured here: `maxUploadBytes` is a volatile row field
    // ({ get() } wrapped), so the cap is re-read from the SAME row object per
    // request — an edit applies without waiting for a row reload. A stored
    // value that is not a positive finite number falls to the shipped default,
    // the same junk-in/shipped-default rule the keyboard knobs follow.
    ctx.inject(['webServer', 'sessions', 'connection'], (webCtx) => {
        const admit = createAdmitFn(webCtx);
        webCtx.effect(() => webCtx.webServer.register({
            kind: 'exact',
            path: UPLOAD_ROUTE,
            handler: (req, res) => {
                const rawMax = unwrapVolatile(config.maxUploadBytes);
                const maxBytes = typeof rawMax === 'number' && Number.isFinite(rawMax) && rawMax > 0
                    ? rawMax
                    : DEFAULT_MAX_UPLOAD_BYTES;
                return handleUpload(webCtx, maxBytes, req, res, (admitReq) => admit(admitReq), logWarn);
            },
        }), 'dsh-mobile-nav: upload route');
    });
    ctx.inject(['webServer'], (webCtx) => {
        const configRoute = {
            kind: 'exact',
            path: CLIENT_CONFIG_ROUTE,
            auth: 'required',
            handler: (req, res) => {
                if (req.method !== 'GET') {
                    res.setHeader('Allow', 'GET');
                    responseJson(res, 405, { ok: false, error: { code: 'method-not-allowed', message: 'Use GET' } });
                    return;
                }
                const resolved = resolveConfig(config, readFileConfig(), process.env);
                responseJson(res, 200, {
                    role: resolved.values.role,
                    hideInactiveRemoteWorkspaces: resolved.values.hideInactiveRemoteWorkspaces,
                    turnFoldDesktop: unwrapVolatile(config.turnFoldDesktop) === true,
                    ...clamped('keyboardLiftRatio', unwrapVolatile(config.keyboardLiftRatio), 0, 1),
                    ...clamped('keyboardLiftMaxPx', unwrapVolatile(config.keyboardLiftMaxPx), 0, 2000),
                    ...clamped('keyboardSafetyPadPx', unwrapVolatile(config.keyboardSafetyPadPx), 0, 200),
                });
            },
        };
        webCtx.effect(() => webCtx.webServer.register(configRoute), 'dsh-mobile-nav: client config route');
    });
    ctx.inject(['webServer', 'sessionQuery', 'connection'], (webCtx) => {
        const admit = createAdmitFn(webCtx);
        webCtx.effect(() => webCtx.webServer.register({
            kind: 'exact',
            path: SHARE_EXPORT_ROUTE,
            handler: (req, res) => handleShareExport(webCtx, req, res, admit),
        }), 'dsh-mobile-nav: share export route');
    });
}
//# sourceMappingURL=index.js.map