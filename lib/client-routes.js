import { randomBytes } from 'node:crypto';
import { homedir } from 'node:os';
import { admitRejectionCode, peerOverview } from './admin-routes.js';
import { classifyClaimResponse, classifyProbe, CLAIM_PATH, normalizeServerUrl, RELAY_PING_PATH } from './client-pairing.js';
import { readFileConfig, resolveConfig, unwrapVolatile } from './config.js';
import { assembleDebugReport } from './debug-report.js';
import { isOfficialGatewayOrigin } from './hosted-pwa/manager.js';
import { OFFICIAL_PAIRING_ORIGIN } from './official-pairing-origin.js';
import { sanitizeConsoleOrigin } from './peer/version-sync.js';
import { assembleInviteUri, buildKeylessInviteUri, formatInviteUri, isLoopbackOrPrivateHostname, isOfficialGatewayHost, parseGatewayJoinInput, parseInviteUri, } from './peer/crypto.js';
import { PairingError, PairingOAuthClient } from './peer/pairing-oauth.js';
import { responseJson, sameOriginPost } from './http.js';
import { RELAY_HTTP_ROUTES } from './relay-access.js';
import { relayCredentialsDigest, RelayError } from './relay-client.js';
import { MAX_PAIRED_SERVERS } from './relay-pool.js';
import { resolveDshVersion } from './relay-server.js';
import { clearPairingOAuthIfMatches, readPairingOAuth, writePairingOAuth } from './state-store.js';
import { HEX_16_RE, TELEMETRY_DURATION_BUCKETS, TELEMETRY_ERROR_CODES, TELEMETRY_ROLES, TELEMETRY_SETUP_OUTCOMES, TELEMETRY_SETUP_PATHS, TELEMETRY_SETUP_STAGES, TELEMETRY_SUBSYSTEMS, TELEMETRY_SURFACES, } from './telemetry/schema.js';
import { fromVirtual } from './virtual-id.js';
export const CLIENT_ROUTE_PREFIX = '/_dsh/zen-remote/client';
export const CLIENT_CLAIM_ROUTE = `${CLIENT_ROUTE_PREFIX}/claim`;
export const CLIENT_STATUS_ROUTE = `${CLIENT_ROUTE_PREFIX}/status`;
export const CLIENT_RECONNECT_ROUTE = `${CLIENT_ROUTE_PREFIX}/reconnect`;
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
export const CLIENT_NETWORK_HINT_ROUTE = `${CLIENT_ROUTE_PREFIX}/network-hint`;
export const CLIENT_REMOTE_STATUS_ROUTE = `${CLIENT_ROUTE_PREFIX}/remote-status`;
/** GET: the redacted diagnostic report (CU-3, SPEC 方案 C) — `_meta`,
 * `config`, `status`, optional `gateway`, `logs` plates, assembled by
 * {@link assembleDebugReport} and safe to paste into a GitHub issue. Mounted
 * on BOTH roles (each answers its own report); a request that arrived
 * through the gateway is refused BEFORE dispatch (the wizard's via wall) —
 * diagnostics are a machine-local export, and the gateway must never be able
 * to fetch this machine's report for its own device table either. */
export const CLIENT_DEBUG_REPORT_ROUTE = `${CLIENT_ROUTE_PREFIX}/debug-report`;
export const CLIENT_TELEMETRY_PREVIEW_ROUTE = `${CLIENT_ROUTE_PREFIX}/telemetry-preview`;
export const CLIENT_TELEMETRY_ACK_ROUTE = `${CLIENT_ROUTE_PREFIX}/telemetry-ack`;
export const CLIENT_TELEMETRY_STEP_ROUTE = `${CLIENT_ROUTE_PREFIX}/telemetry-step`;
export const CLIENT_UNSHARE_ROUTE = `${CLIENT_ROUTE_PREFIX}/unshare`;
export const CLIENT_CURRENT_SESSION_ROUTE = `${CLIENT_ROUTE_PREFIX}/current-session`;
export const CLIENT_UNPAIR_ROUTE = `${CLIENT_ROUTE_PREFIX}/unpair`;
/** Prefix of the peer-role management routes (PG-9). All of them sit behind
 * the same walls as the rest of the prefix, PLUS the via-marker wall before
 * dispatch: a request wearing the gateway's marker came from a remote
 * device, and NO remote device may read or write this machine's peer state.
 * The POSTs additionally run the same-origin gate; every answer is free of
 * key material (`privateKeyHex`, the invite's `joinKey`). */
export const CLIENT_PEER_PREFIX = `${CLIENT_ROUTE_PREFIX}/peer`;
export const CLIENT_PEER_STATUS_ROUTE = `${CLIENT_PEER_PREFIX}/status`;
export const CLIENT_PEER_JOIN_ROUTE = `${CLIENT_PEER_PREFIX}/join`;
export const CLIENT_PEER_LEAVE_ROUTE = `${CLIENT_PEER_PREFIX}/leave`;
export const CLIENT_PEER_TOGGLE_MOUNT_ROUTE = `${CLIENT_PEER_PREFIX}/toggle-mount`;
export const CLIENT_PEER_TRUST_ROUTE = `${CLIENT_PEER_PREFIX}/trust`;
export const CLIENT_PEER_REPROBE_ROUTE = `${CLIENT_PEER_PREFIX}/reprobe`;
export const CLIENT_PEER_DISMISS_REVOKED_ROUTE = `${CLIENT_PEER_PREFIX}/dismiss-revoked`;
export const CLIENT_PEER_PAIRING_ROUTE = `${CLIENT_PEER_PREFIX}/pairing`;
/** Longest `sessionId` the current-session route accepts (T62): real ids —
 * a local `session-<uuid>` or a `zr~<serverId>~<id>` virtual id — are far
 * shorter; the cap bounds garbage, not reality. */
const MAX_CURRENT_SESSION_ID = 512;
export const CLIENT_HTTP_ROUTE_PREFIX = `${CLIENT_ROUTE_PREFIX}/http/`;
const CLAIM_TIMEOUT_MS = 10_000;
const PROBE_TIMEOUT_MS = 5_000;
const MAX_BODY_BYTES = 16 * 1024;
const TELEMETRY_COUNTER_KEYS = new Set([
    'mobileVisits',
    'shareImageExports',
    'remoteUploads',
    'pushesSent',
    'cliSetupRuns',
    'cliStatusRuns',
]);
function isAllowedEnum(value, allowed) {
    return typeof value === 'string' && allowed.includes(value);
}
function mapPairingErrorToTelemetry(code) {
    const lower = code.toLowerCase();
    if (lower.includes('denied') || lower.includes('reject'))
        return 'oauth_denied';
    if (lower.includes('expir'))
        return 'oauth_expired';
    if (lower.includes('cancel'))
        return 'oauth_canceled';
    if (lower.includes('timeout'))
        return 'timeout';
    if (lower.includes('network') || lower.includes('unreach') || lower.includes('unavailable'))
        return 'network_error';
    return 'oauth_failed';
}
function mapClaimOutcomeToTelemetry(code) {
    if (code === 'role-mismatch')
        return 'claim_role_mismatch';
    if (code === 'bad-code' || code === 'locked')
        return 'claim_rejected';
    return 'unknown';
}
class ClientRouteError extends Error {
    status;
    code;
    constructor(status, code, message) {
        super(message);
        this.name = 'ClientRouteError';
        this.status = status;
        this.code = code;
    }
}
/**
 * Read the whole body under the cap and demand one JSON object. Same contract
 * as the admin routes' reader: an empty body counts as `{}`, a declared
 * oversized body length is refused before a byte is read, and the streaming
 * cap stays as the chunked-body guard.
 */
async function readJsonBody(req) {
    const declared = req.headers['content-length'];
    const expected = declared === undefined ? undefined : Number(declared);
    if (expected !== undefined && Number.isSafeInteger(expected) && expected > MAX_BODY_BYTES) {
        throw new ClientRouteError(400, 'bad-request', `request body exceeds the ${MAX_BODY_BYTES}-byte limit`);
    }
    const chunks = [];
    let size = 0;
    for await (const chunk of req) {
        const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        size += bytes.length;
        if (size > MAX_BODY_BYTES)
            throw new ClientRouteError(400, 'bad-request', `request body exceeds the ${MAX_BODY_BYTES}-byte limit`);
        chunks.push(bytes);
    }
    const text = Buffer.concat(chunks).toString('utf8');
    if (text.trim() === '')
        return {};
    let parsed;
    try {
        parsed = JSON.parse(text);
    }
    catch {
        throw new ClientRouteError(400, 'bad-request', 'request body must be valid JSON');
    }
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new ClientRouteError(400, 'bad-request', 'request body must be a JSON object');
    }
    return parsed;
}
function stringOrEmpty(value) {
    return typeof value === 'string' ? value : '';
}
/**
 * Write one relayed upstream answer (T41b): the underlying `/api` route's
 * status with its body as received, and a content type held to JSON — the
 * two registered routes answer JSON, and a compromised server must not land
 * a scriptable type (`text/html`) on this same-origin browser path (T41b-fix),
 * so anything else downgrades to inert `text/plain`. `nosniff` backs the
 * downgrade up, and the no-store discipline every route here answers with.
 */
function respondUpstream(res, result) {
    const bytes = Buffer.from(result.body, 'utf8');
    const mediaType = result.contentType?.split(';', 1)[0]?.trim().toLowerCase();
    const contentType = mediaType === 'application/json' && result.contentType !== undefined ? result.contentType : 'text/plain; charset=utf-8';
    res.setHeader('Content-Type', contentType);
    res.setHeader('Content-Length', String(bytes.length));
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.writeHead(result.status);
    res.end(bytes);
}
/**
 * Map one relay failure onto the plain-HTTP answer (T41b): the four
 * link-level codes mean "the server chain is not usable" (503
 * `remote-offline`); a refusal the relay route itself answered keeps ITS
 * status and code (an unshared session is the relay's 403 `not-shared`,
 * verbatim); anything else is a bug and answers a bare 502.
 */
function respondRelayFailure(res, error) {
    if (error instanceof RelayError) {
        if (error.code === 'offline' || error.code === 'unpaired' || error.code === 'revoked' || error.code === 'incompatible') {
            responseJson(res, 503, { ok: false, error: { code: 'remote-offline' } });
            return;
        }
        if (error.status !== undefined && error.status >= 400 && error.status <= 599) {
            responseJson(res, error.status, { ok: false, error: { code: error.code } });
            return;
        }
    }
    responseJson(res, 502, { ok: false, error: { code: 'internal' } });
}
async function probe(fetchImpl, serverUrl, token, timeoutMs = PROBE_TIMEOUT_MS) {
    let response;
    try {
        response = await fetchImpl(serverUrl.replace(/\/+$/u, '') + RELAY_PING_PATH, {
            method: 'GET',
            headers: { authorization: `Bearer ${token}` },
            // A wrong server must not walk the probe through a redirect chain.
            redirect: 'manual',
            signal: AbortSignal.timeout(timeoutMs),
        });
    }
    catch {
        return classifyProbe({ kind: 'error' });
    }
    const text = await response.text().catch(() => undefined);
    let body;
    if (text !== undefined) {
        try {
            body = JSON.parse(text);
        }
        catch {
            body = undefined;
        }
    }
    return classifyProbe({ kind: 'response', status: response.status, body });
}
function respondClaim(res, outcome, serverUrl) {
    if (outcome.ok) {
        responseJson(res, 200, { ...outcome, serverUrl });
        return;
    }
    responseJson(res, 200, outcome);
}
/**
 * Map one relay failure onto the status vocabulary (T23a-fix, extended by
 * T43): ONLY the gateway's unpaired wall is `revoked`. A server that refuses
 * the relay prefix or speaks another protocol version answers
 * `incompatible` — the settings page renders it with its own "upgrade both
 * ends" copy. The relay route's own 401 `relay-unauthorized` is a
 * server-side secret fault, and every other odd shape lands in `unexpected`
 * — never in a verdict that would unpair a validly-paired device. Transport
 * death is `unreachable`.
 */
function probeStateOfRelayError(error) {
    if (error instanceof RelayError) {
        if (error.code === 'revoked')
            return 'revoked';
        if (error.code === 'offline')
            return 'unreachable';
        if (error.code === 'unpaired')
            return 'unpaired';
        if (error.code === 'incompatible')
            return 'incompatible';
    }
    return 'unexpected';
}
function deviceStatusBody(state, info, serverUrl, deviceNameSyncing) {
    return {
        state,
        serverName: info.serverName,
        serverUrl,
        deviceName: !deviceNameSyncing && typeof info.deviceName === 'string' ? info.deviceName : '',
    };
}
/**
 * One live handshake bounded by the probe timeout. An abandoned connect
 * keeps running in the background — its result lands in the relay client's
 * state and digest either way — but the status answer never waits longer
 * than a probe would have.
 */
async function withProbeTimeout(promise, timeoutMs = PROBE_TIMEOUT_MS) {
    let timer;
    try {
        return await Promise.race([
            promise,
            new Promise((_, reject) => {
                timer = setTimeout(() => reject(new RelayError('offline', `no handshake within ${timeoutMs} ms`)), timeoutMs);
                if (typeof timer.unref === 'function')
                    timer.unref();
            }),
        ]);
    }
    finally {
        if (timer !== undefined)
            clearTimeout(timer);
    }
}
/**
 * The relay client's live state in the `remote-status` vocabulary (T34):
 * `connecting` and `incompatible` report as `offline` — both are "the link
 * is not serving, recovery pending" as far as a remote session is concerned.
 * No relay client wired (a host role) is `unpaired`, the honest "no
 * connection configured".
 */
function remoteStatusStateOf(relay) {
    if (relay === undefined)
        return 'unpaired';
    switch (relay.state) {
        case 'online':
            return 'online';
        case 'revoked':
            return 'revoked';
        case 'unpaired':
            return 'unpaired';
        default:
            return 'offline';
    }
}
function diagnosticsDecorator(options, compatRelay, pluginBridgeOverride) {
    const intercept = options.getIntercept?.();
    const fetchRouteIntercept = options.getFetchRouteIntercept?.();
    const serviceProbe = options.getServiceProbe?.();
    const pluginRouteIntercept = options.getPluginRouteIntercept?.();
    const compat = compatRelay?.compat !== undefined || (intercept?.incompatibleCalls.length ?? 0) > 0
        ? {
            identical: compatRelay?.compat?.identical ?? [],
            different: compatRelay?.compat?.different ?? [],
            unavailable: compatRelay?.compat?.unavailable ?? [],
            incompatibleCalls: intercept?.incompatibleCalls ?? [],
        }
        : undefined;
    return (body) => {
        let next = { ...body, pluginBridge: pluginBridgeOverride ?? options.getPluginBridgeStatus?.() ?? [] };
        if (intercept !== undefined)
            next = { ...next, intercept };
        if (fetchRouteIntercept !== undefined)
            next = { ...next, fetchRouteIntercept };
        if (serviceProbe !== undefined)
            next = { ...next, serviceProbe };
        if (pluginRouteIntercept !== undefined)
            next = { ...next, pluginRouteIntercept };
        return compat === undefined ? next : { ...next, compat };
    };
}
function poolServerStatus(entry, options) {
    const client = entry.client;
    const body = {
        entryId: entry.entryId,
        serverId: entry.serverId,
        serverUrl: entry.serverUrl,
        serverName: entry.serverName ?? '',
        displayName: entry.displayName,
        state: client.state,
        nextRetryAt: client.nextRetryAt ?? null,
        ...(client.lastError !== undefined ? { lastError: client.lastError } : {}),
        ...(client.compat !== undefined
            ? { compat: { identical: client.compat.identical, different: client.compat.different, unavailable: client.compat.unavailable } }
            : {}),
        pluginBridge: options.getPluginBridgeStatusForServer?.(entry.serverId, client) ?? [],
    };
    return body;
}
/**
 * The EFFECTIVE pairing cap for a pool-mode mount (PG-2-fix): the pool's own
 * `maxServers()` is the one synthesis point that folds the peer mode's
 * network-reported `maxPeersFromGateway` into the configured value, and
 * `pool.pair()` enforces exactly that number — so the status body and the
 * claim pre-check must read the SAME source, not the raw config value (two
 * truths would let the pre-check admit what pair refuses, or the reverse).
 * The live config getter (then the historic constant) answers only when
 * there is no pool, or the pool predates the getter (test stubs).
 */
function effectiveMaxServers(pool, options) {
    if (pool !== undefined && typeof pool.maxServers === 'function')
        return pool.maxServers();
    return options.getMaxServers?.() ?? MAX_PAIRED_SERVERS;
}
async function poolStatusBodyOf(options) {
    const pool = options.pool;
    const entries = pool.entries();
    const first = entries[0];
    const bridgeOverride = first !== undefined
        ? options.getPluginBridgeStatusForServer?.(first.serverId, first.client) ?? []
        : [];
    const withDiagnostics = diagnosticsDecorator(options, first?.client, bridgeOverride);
    const servers = entries.map((entry) => poolServerStatus(entry, options));
    const maxServers = effectiveMaxServers(pool, options);
    if (first === undefined) {
        return withDiagnostics({ state: 'unpaired', maxServers, servers });
    }
    const body = deviceStatusBody(first.client.state, { serverName: first.serverName ?? '', deviceName: first.client.handshakeInfo?.deviceName }, first.serverUrl, first.client.deviceNameSyncing);
    if (first.client.nextRetryAt !== null && first.client.nextRetryAt !== undefined)
        body.nextRetryAt = first.client.nextRetryAt;
    if (first.client.lastError !== undefined)
        body.lastError = first.client.lastError;
    return withDiagnostics({ ...body, maxServers, servers });
}
function peerViewPath(state, path) {
    if (state === 'identity-mismatch')
        return 'mismatch';
    if (state === 'disabled')
        return 'offline';
    if (path === 'lan' || path === 'p2p' || path === 'relay')
        return path;
    return 'offline';
}
/**
 * The peer/status body's `sync` object (PS-3a): five non-negative integer
 * counts derived directly from the engine snapshot and pool state — no 7×14
 * derived state/reason matrix. No pool (or a double lacking entry lookups)
 * means the field stays absent rather than guessing.
 */
function peerSyncBodyOf(status, pool) {
    if (pool === undefined)
        return undefined;
    if (typeof pool.getByEntryId !== 'function' || typeof pool.isVirtual !== 'function')
        return undefined;
    let readyCount = 0;
    let mountedCandidateCount = 0;
    let candidateCount = 0;
    let ignoredCount = 0;
    let mismatchCount = 0;
    for (const peer of status.peers) {
        if (peer.state === 'identity-mismatch') {
            mismatchCount += 1;
            continue;
        }
        if (peer.state === 'disabled') {
            ignoredCount += 1;
            continue;
        }
        candidateCount += 1;
        const view = peer.mounted ? pool.getByEntryId(peer.nodeId) : undefined;
        if (view === undefined || !pool.isVirtual(peer.nodeId))
            continue;
        mountedCandidateCount += 1;
        if (view.client.state === 'online')
            readyCount += 1;
    }
    return { readyCount, mountedCandidateCount, candidateCount, ignoredCount, mismatchCount };
}
function peerStatusBodyOf(engine, options) {
    const status = engine.status();
    const peers = status.peers.map((peer) => ({
        nodeId: peer.nodeId,
        name: peer.name,
        mounted: peer.mounted,
        path: peerViewPath(peer.state, peer.path),
        rttMs: peer.rttMs,
        directRttMs: peer.directRttMs,
        directDemoted: peer.directDemoted,
        directDemoteReason: peer.directDemoteReason,
        ...(peer.pluginVersion !== undefined ? { pluginVersion: peer.pluginVersion } : {}),
    }));
    const peerNet = options.getPeerNetwork?.();
    const gatewayOrigin = peerNet?.gatewayHttpOrigin ?? options.getPeerNetworkOrigin?.();
    const officialOrigin = options.officialPairingOrigin ?? OFFICIAL_PAIRING_ORIGIN;
    const joinedOfficialViaInvite = status.networkId !== null
        && peerNet !== undefined
        && isOfficialGatewayHost(peerNet.gatewayHttpOrigin, officialOrigin)
        && (!isOfficialGatewayOrigin(peerNet.gatewayHttpOrigin, officialOrigin) || peerNet.joinKey !== undefined);
    const maxServers = effectiveMaxServers(options.pool, options);
    const mountedCount = status.peers.filter((peer) => peer.mounted).length;
    const sync = peerSyncBodyOf(status, options.pool);
    const versionSync = status.versionSync !== undefined
        ? {
            ...status.versionSync,
            gatewayConsoleUrl: sanitizeConsoleOrigin(gatewayOrigin ?? ''),
        }
        : undefined;
    return {
        configured: status.networkId !== null,
        nodeId: status.nodeId,
        gatewayState: status.gatewayState,
        ...(typeof status.deniedReason === 'string' && status.deniedReason !== '' ? { deniedReason: status.deniedReason } : {}),
        ...(status.pauseReason === 'member' || status.pauseReason === 'quota' ? { pauseReason: status.pauseReason } : {}),
        ...(status.relayQuotaExhausted === true ? { relayQuotaExhausted: true } : {}),
        ...(status.revokedNotice !== undefined && status.revokedNotice !== null ? { revokedNotice: status.revokedNotice } : {}),
        ...(status.networkId !== null ? { networkId: status.networkId } : {}),
        ...(gatewayOrigin !== undefined && status.networkId !== null ? { gatewayOrigin } : {}),
        maxPeers: status.maxPeers,
        directCapMs: status.directCapMs,
        directCapSource: status.directCapSource,
        ...(typeof status.forceRelay === 'boolean' ? { forceRelay: status.forceRelay } : {}),
        ...(typeof status.relayRoute === 'string' ? { relayRoute: status.relayRoute } : {}),
        ...(status.preferredRelayId !== undefined ? { preferredRelayId: status.preferredRelayId } : {}),
        ...(status.relayEdgeProbes !== undefined ? { relayEdgeProbes: status.relayEdgeProbes } : {}),
        ...(status.natType !== undefined ? { natType: status.natType } : {}),
        maxServers,
        mountedCount,
        limitReached: mountedCount >= maxServers,
        peers,
        ...(sync !== undefined ? { sync } : {}),
        ...(versionSync !== undefined ? { versionSync } : {}),
        ...(joinedOfficialViaInvite ? { joinedOfficialViaInvite: true } : {}),
    };
}
async function statusBodyOf(options) {
    const fetchImpl = options.fetchImpl ?? ((url, init) => fetch(url, init));
    if (options.pool !== undefined)
        return poolStatusBodyOf(options);
    const compatRelay = options.getRelayClient?.();
    const withDiagnostics = diagnosticsDecorator(options, compatRelay);
    const row = options.getRowConfig();
    const record = row !== null && typeof row === 'object' && !Array.isArray(row) ? row : {};
    const serverUrl = stringOrEmpty(unwrapVolatile(record.serverUrl)).trim();
    const token = stringOrEmpty(unwrapVolatile(record.deviceToken));
    if (token === '' || serverUrl === '') {
        return withDiagnostics({ state: 'unpaired' });
    }
    const normalized = normalizeServerUrl(serverUrl);
    if (!normalized.ok) {
        return withDiagnostics({ state: 'invalid-url' });
    }
    const relay = options.getRelayClient?.();
    if (relay === undefined) {
        const state = await probe(fetchImpl, normalized.url, token, options.probeTimeoutMs);
        return withDiagnostics({ state, serverUrl: normalized.url });
    }
    if (relay.state === 'online' &&
        relay.handshakeInfo !== undefined &&
        relay.lastHandshakeDigest !== undefined &&
        relay.lastHandshakeDigest === relayCredentialsDigest(normalized.url, token)) {
        return withDiagnostics(deviceStatusBody(relay.state, relay.handshakeInfo, normalized.url, relay.deviceNameSyncing));
    }
    try {
        const info = await withProbeTimeout(relay.connect(), options.probeTimeoutMs);
        return withDiagnostics(deviceStatusBody('online', info, normalized.url, relay.deviceNameSyncing));
    }
    catch (error) {
        const body = { state: probeStateOfRelayError(error), serverUrl: normalized.url };
        if (relay.nextRetryAt !== null && relay.nextRetryAt !== undefined)
            body.nextRetryAt = relay.nextRetryAt;
        if (relay.lastError !== undefined)
            body.lastError = relay.lastError;
        return withDiagnostics(body);
    }
}
const GATEWAY_SELECTION_TTL_MS = 5 * 60_000;
const MAX_GATEWAY_SELECTIONS = 32;
async function isValidGatewayPing(res) {
    if (res.status !== 200)
        return false;
    try {
        const rawJson = JSON.parse(await res.text());
        if (rawJson === null || typeof rawJson !== 'object' || Array.isArray(rawJson))
            return false;
        const record = rawJson;
        if (record.ok !== true)
            return false;
        if (record.gateway === true)
            return true;
        const data = record.data;
        return data !== null && typeof data === 'object' && !Array.isArray(data) && data.gateway === true;
    }
    catch {
        return false;
    }
}
function extractGatewaySessionCookie(headers) {
    const withGetSetCookie = headers;
    const lines = typeof withGetSetCookie.getSetCookie === 'function'
        ? withGetSetCookie.getSetCookie()
        : (() => {
            const single = headers.get('set-cookie');
            return single !== null && single !== '' ? [single] : [];
        })();
    for (const line of lines) {
        const match = /(?:^|[,\s])(zr_gw_session=[^;\s,]+)/u.exec(line);
        if (match)
            return match[1];
    }
    for (const line of lines) {
        const first = line.split(';', 1)[0]?.trim();
        if (first && first.includes('=') && !/^(expires|path|domain|max-age|samesite|secure|httponly)=/i.test(first)) {
            return first;
        }
    }
    return undefined;
}
function parseGatewayNetworkList(rawJson) {
    if (rawJson === null)
        return null;
    let rawList;
    if (Array.isArray(rawJson)) {
        rawList = rawJson;
    }
    else if (typeof rawJson === 'object') {
        const record = rawJson;
        if (record.ok === true && Array.isArray(record.data)) {
            rawList = record.data;
        }
        else if (record.ok === true
            && record.data !== null
            && typeof record.data === 'object'
            && !Array.isArray(record.data)
            && Array.isArray(record.data.networks)) {
            rawList = record.data.networks;
        }
        else if (Array.isArray(record.networks)) {
            rawList = record.networks;
        }
    }
    if (!Array.isArray(rawList))
        return null;
    const networks = [];
    for (const item of rawList) {
        if (item === null
            || typeof item !== 'object'
            || Array.isArray(item)
            || typeof item.id !== 'string'
            || !/^[0-9a-f]{16}$/i.test(item.id)
            || typeof item.name !== 'string') {
            return null;
        }
        const row = item;
        const admissionMode = typeof row.admissionMode === 'string' && row.admissionMode !== '' ? row.admissionMode : 'manual';
        const joinKey = admissionMode === 'manual'
            ? undefined
            : typeof row.joinKey === 'string' && row.joinKey !== ''
                ? row.joinKey
                : typeof row.joinUri === 'string'
                    ? parseInviteUri(row.joinUri)?.joinKey
                    : undefined;
        networks.push({
            id: row.id.toLowerCase(),
            name: row.name,
            admissionMode,
            ...(joinKey !== undefined && joinKey !== '' ? { joinKey } : {}),
        });
    }
    return networks;
}
function synthesizeGatewayInvite(host, network) {
    if (network.ownerPermit === undefined && network.admissionMode !== 'manual' && network.joinKey !== undefined && network.joinKey !== '') {
        return formatInviteUri({
            host: `${host.rawHost}:${host.port}`,
            networkId: network.id,
            tls: host.tls,
            joinKey: network.joinKey,
        });
    }
    return buildKeylessInviteUri({
        rawHost: host.rawHost,
        hostname: host.hostname,
        port: host.port,
        tls: host.tls,
        networkId: network.id,
    });
}
/**
 * Build the client route handler for one plugin row. The returned handler
 * owns the full response lifecycle of every request under
 * {@link CLIENT_ROUTE_PREFIX} and never throws.
 */
export function createClientHandler(options) {
    const fetchImpl = options.fetchImpl ?? ((url, init) => fetch(url, init));
    const selectionCache = new Map();
    const pairingStorage = options.pairingStateFile === undefined ? undefined : {
        load: () => readPairingOAuth(options.pairingStateFile),
        save: (record) => writePairingOAuth(options.pairingStateFile, record),
        clear: () => writePairingOAuth(options.pairingStateFile, undefined),
        clearIfMatches: (expected) => {
            clearPairingOAuthIfMatches(options.pairingStateFile, expected);
        },
    };
    const pairing = options.pairingClient ?? new PairingOAuthClient((url, init) => fetchImpl(String(url), init), pairingStorage);
    const resolveLang = () => {
        const value = typeof options.lang === 'function' ? options.lang() : options.lang;
        return value === 'en' ? 'en' : 'zh';
    };
    const mismatchMessage = () => resolveLang() === 'en' ? 'This remote session belongs to another server' : '此远程会话属于其他主服务端';
    return async (req, res) => {
        const admission = options.admit(req);
        if ('rejection' in admission) {
            responseJson(res, admission.rejection, {
                ok: false,
                error: { code: admitRejectionCode(admission.rejection) },
            });
            return;
        }
        const route = new URL(req.url ?? '/', 'http://dsh.internal').pathname;
        const method = req.method ?? 'GET';
        try {
            // T6 / CU-3 / PG-9: unified gateway-via wall BEFORE any dispatch (except
            // remote-status, which is the mobile/remote device's own read-only
            // status endpoint). Any request wearing `x-zen-remote-via` arrived
            // through a gateway/proxy rather than from this machine directly;
            // remote devices must never read or mutate host/peer local client state.
            if (route !== CLIENT_REMOTE_STATUS_ROUTE && req.headers['x-zen-remote-via'] !== undefined) {
                responseJson(res, 403, {
                    ok: false,
                    error: {
                        code: 'via-gateway',
                        message: resolveLang() === 'en' ? 'This setting can only be accessed on this machine' : '此设置只能在本机查看和修改',
                    },
                });
                return;
            }
            const isTelemetryRoute = (route === CLIENT_TELEMETRY_PREVIEW_ROUTE
                || route === CLIENT_TELEMETRY_ACK_ROUTE
                || route === CLIENT_TELEMETRY_STEP_ROUTE);
            if (options.remoteStatusOnly === true
                && route !== CLIENT_REMOTE_STATUS_ROUTE
                && route !== CLIENT_DEBUG_REPORT_ROUTE
                && !isTelemetryRoute) {
                responseJson(res, 404, { ok: false, error: { code: 'not-found', message: 'Unknown client route' } });
                return;
            }
            if (route === CLIENT_TELEMETRY_PREVIEW_ROUTE) {
                const telemetry = options.telemetry;
                if (telemetry === undefined) {
                    responseJson(res, 404, { ok: false, error: { code: 'not-found', message: 'Unknown client route' } });
                    return;
                }
                if (method !== 'GET') {
                    res.setHeader('Allow', 'GET');
                    responseJson(res, 405, { ok: false, error: { code: 'method-not-allowed', message: 'Use GET' } });
                    return;
                }
                responseJson(res, 200, telemetry.preview());
                return;
            }
            if (route === CLIENT_TELEMETRY_ACK_ROUTE) {
                const telemetry = options.telemetry;
                if (telemetry === undefined) {
                    responseJson(res, 404, { ok: false, error: { code: 'not-found', message: 'Unknown client route' } });
                    return;
                }
                if (method !== 'POST') {
                    res.setHeader('Allow', 'POST');
                    responseJson(res, 405, { ok: false, error: { code: 'method-not-allowed', message: 'Use POST' } });
                    return;
                }
                if (!sameOriginPost(req)) {
                    responseJson(res, 403, {
                        ok: false,
                        error: { code: 'origin-rejected', message: 'The request must originate from this DSH Web application' },
                    });
                    return;
                }
                const body = await readJsonBody(req);
                if (typeof body.enabled !== 'boolean') {
                    responseJson(res, 400, { ok: false, error: { code: 'bad-request', message: '`enabled` boolean is required' } });
                    return;
                }
                if (body.disclosed !== undefined && typeof body.disclosed !== 'boolean') {
                    responseJson(res, 400, { ok: false, error: { code: 'bad-request', message: '`disclosed` must be a boolean' } });
                    return;
                }
                const persist = body.persist === false ? false : true;
                const disclosed = body.disclosed === true;
                const result = await telemetry.ack({ enabled: body.enabled, persist, disclosed });
                if (!result.persisted || !result.applied) {
                    responseJson(res, 500, {
                        ok: false,
                        error: { code: 'telemetry-persist-failed', message: 'Failed to persist telemetry setting' },
                        data: result,
                    });
                    return;
                }
                responseJson(res, 200, result);
                return;
            }
            if (route === CLIENT_TELEMETRY_STEP_ROUTE) {
                const telemetry = options.telemetry;
                if (telemetry === undefined) {
                    responseJson(res, 404, { ok: false, error: { code: 'not-found', message: 'Unknown client route' } });
                    return;
                }
                if (method !== 'POST') {
                    res.setHeader('Allow', 'POST');
                    responseJson(res, 405, { ok: false, error: { code: 'method-not-allowed', message: 'Use POST' } });
                    return;
                }
                if (!sameOriginPost(req)) {
                    responseJson(res, 403, {
                        ok: false,
                        error: { code: 'origin-rejected', message: 'The request must originate from this DSH Web application' },
                    });
                    return;
                }
                const body = await readJsonBody(req);
                if (body.kind === 'counter') {
                    const counter = body.counter;
                    if (typeof counter !== 'string' || !TELEMETRY_COUNTER_KEYS.has(counter)) {
                        responseJson(res, 400, { ok: false, error: { code: 'bad-request', message: 'Invalid telemetry counter' } });
                        return;
                    }
                    const deltaRaw = body.delta === undefined ? 1 : body.delta;
                    if (typeof deltaRaw !== 'number' || !Number.isInteger(deltaRaw) || deltaRaw < 1 || deltaRaw > 100) {
                        responseJson(res, 400, { ok: false, error: { code: 'bad-request', message: 'Invalid telemetry counter delta' } });
                        return;
                    }
                    telemetry.incrementCounter(counter, deltaRaw);
                    responseJson(res, 200, { ok: true });
                    return;
                }
                if (body.kind === 'error') {
                    if (!isAllowedEnum(body.subsystem, TELEMETRY_SUBSYSTEMS)
                        || !isAllowedEnum(body.errorCode, TELEMETRY_ERROR_CODES)) {
                        responseJson(res, 400, { ok: false, error: { code: 'bad-request', message: 'Invalid telemetry error event' } });
                        return;
                    }
                    let httpStatus;
                    if (body.httpStatus !== undefined) {
                        if (typeof body.httpStatus !== 'number' || !Number.isInteger(body.httpStatus) || body.httpStatus < 100 || body.httpStatus > 599) {
                            responseJson(res, 400, { ok: false, error: { code: 'bad-request', message: 'Invalid httpStatus' } });
                            return;
                        }
                        httpStatus = body.httpStatus;
                    }
                    telemetry.recordError({
                        subsystem: body.subsystem,
                        errorCode: body.errorCode,
                        ...(httpStatus !== undefined ? { httpStatus } : {}),
                    });
                    responseJson(res, 200, { ok: true });
                    return;
                }
                if (typeof body.flowId !== 'string'
                    || !HEX_16_RE.test(body.flowId)
                    || !isAllowedEnum(body.surface, TELEMETRY_SURFACES)
                    || !isAllowedEnum(body.path, TELEMETRY_SETUP_PATHS)
                    || !isAllowedEnum(body.stage, TELEMETRY_SETUP_STAGES)
                    || !isAllowedEnum(body.outcome, TELEMETRY_SETUP_OUTCOMES)) {
                    responseJson(res, 400, { ok: false, error: { code: 'bad-request', message: 'Invalid telemetry setup step' } });
                    return;
                }
                let role;
                if (body.role !== undefined) {
                    if (!isAllowedEnum(body.role, TELEMETRY_ROLES)) {
                        responseJson(res, 400, { ok: false, error: { code: 'bad-request', message: 'Invalid telemetry role' } });
                        return;
                    }
                    role = body.role;
                }
                let errorCode;
                if (body.errorCode !== undefined) {
                    if (!isAllowedEnum(body.errorCode, TELEMETRY_ERROR_CODES)) {
                        responseJson(res, 400, { ok: false, error: { code: 'bad-request', message: 'Invalid telemetry errorCode' } });
                        return;
                    }
                    errorCode = body.errorCode;
                }
                let durationBucket;
                if (body.durationBucket !== undefined) {
                    if (!isAllowedEnum(body.durationBucket, TELEMETRY_DURATION_BUCKETS)) {
                        responseJson(res, 400, { ok: false, error: { code: 'bad-request', message: 'Invalid telemetry durationBucket' } });
                        return;
                    }
                    durationBucket = body.durationBucket;
                }
                telemetry.recordSetupStep({
                    flowId: body.flowId,
                    surface: body.surface,
                    ...(role !== undefined ? { role } : {}),
                    path: body.path,
                    stage: body.stage,
                    outcome: body.outcome,
                    ...(errorCode !== undefined ? { errorCode } : {}),
                    ...(durationBucket !== undefined ? { durationBucket } : {}),
                });
                responseJson(res, 200, { ok: true });
                return;
            }
            if (route === CLIENT_CLAIM_ROUTE) {
                if (method !== 'POST') {
                    res.setHeader('Allow', 'POST');
                    responseJson(res, 405, { ok: false, error: { code: 'method-not-allowed', message: 'Use POST' } });
                    return;
                }
                if (!sameOriginPost(req)) {
                    responseJson(res, 403, {
                        ok: false,
                        error: { code: 'origin-rejected', message: 'The request must originate from this DSH Web application' },
                    });
                    return;
                }
                const body = await readJsonBody(req);
                const normalized = normalizeServerUrl(stringOrEmpty(body.serverUrl));
                if (!normalized.ok) {
                    responseJson(res, 400, { ok: false, code: normalized.reason });
                    return;
                }
                const pool = options.pool;
                if (pool !== undefined) {
                    const known = pool.entries().some((entry) => entry.serverUrl === normalized.url);
                    if (!known && pool.entries().length >= effectiveMaxServers(pool, options)) {
                        responseJson(res, 409, { ok: false, code: 'limit-reached' });
                        return;
                    }
                }
                const payload = JSON.stringify({
                    code: stringOrEmpty(body.code),
                    name: stringOrEmpty(body.name),
                });
                let status;
                let gatewayBody;
                try {
                    // No hand-set body-length (or host/connection/transfer-encoding)
                    // header here: DSH swaps the global fetch's dispatcher for its
                    // bundled undici 8.x, which refuses any fetch that carries one
                    // (UND_ERR_INVALID_ARG → the whole pairing round-trip answers
                    // "unreachable"), while the dispatcher computes the length itself
                    // from the string body.
                    const response = await fetchImpl(new URL(CLAIM_PATH, normalized.url), {
                        method: 'POST',
                        headers: { 'content-type': 'application/json; charset=utf-8' },
                        body: payload,
                        // A wrong server must not walk the pairing round-trip through a
                        // redirect chain (T16-fix): any 3xx lands in the classifier's
                        // `unexpected` bucket instead of being followed.
                        redirect: 'manual',
                        signal: AbortSignal.timeout(CLAIM_TIMEOUT_MS),
                    });
                    status = response.status;
                    const text = await response.text();
                    try {
                        gatewayBody = JSON.parse(text);
                    }
                    catch {
                        gatewayBody = undefined;
                    }
                }
                catch {
                    options.telemetry?.recordError({ subsystem: 'client_claim', errorCode: 'network_error' });
                    responseJson(res, 502, { ok: false, code: 'unreachable' });
                    return;
                }
                const outcome = classifyClaimResponse(status, gatewayBody);
                if (pool === undefined || !outcome.ok) {
                    if (!outcome.ok) {
                        options.telemetry?.recordError({
                            subsystem: 'client_claim',
                            errorCode: mapClaimOutcomeToTelemetry(outcome.code),
                            httpStatus: status,
                        });
                    }
                    respondClaim(res, outcome, normalized.url);
                    return;
                }
                // Pool mode, redemption succeeded: land the pairing in the state
                // file through the pool (which also starts/refreshes the live
                // client) and answer without the token. The pair() can only refuse
                // past the pre-check on a concurrent writer — the same envelopes.
                const paired = await pool.pair({
                    serverUrl: normalized.url,
                    token: outcome.token,
                    deviceId: outcome.deviceId,
                    deviceName: outcome.deviceName,
                });
                if (!paired.ok) {
                    responseJson(res, paired.code === 'limit-reached' ? 409 : 400, { ok: false, code: paired.code });
                    return;
                }
                options.telemetry?.notifyStateChanged();
                responseJson(res, 200, {
                    ok: true,
                    entryId: paired.entry.entryId,
                    deviceId: outcome.deviceId,
                    deviceName: outcome.deviceName,
                    serverUrl: normalized.url,
                });
                return;
            }
            if (route === CLIENT_UNPAIR_ROUTE) {
                const pool = options.pool;
                if (pool === undefined) {
                    responseJson(res, 404, { ok: false, error: { code: 'not-found', message: 'Unknown client route' } });
                    return;
                }
                if (method !== 'POST') {
                    res.setHeader('Allow', 'POST');
                    responseJson(res, 405, { ok: false, error: { code: 'method-not-allowed', message: 'Use POST' } });
                    return;
                }
                if (!sameOriginPost(req)) {
                    responseJson(res, 403, {
                        ok: false,
                        error: { code: 'origin-rejected', message: 'The request must originate from this DSH Web application' },
                    });
                    return;
                }
                const body = await readJsonBody(req);
                if (body.all === true) {
                    const removed = pool.unpairAll();
                    if (removed > 0)
                        options.telemetry?.notifyStateChanged();
                    responseJson(res, 200, { ok: true, removed });
                    return;
                }
                if (typeof body.entryId === 'string' && body.entryId !== '') {
                    const removed = pool.unpair(body.entryId);
                    if (removed)
                        options.telemetry?.notifyStateChanged();
                    responseJson(res, 200, { ok: true, removed: removed ? 1 : 0 });
                    return;
                }
                responseJson(res, 400, { ok: false, error: { code: 'bad-request', message: 'entryId (non-empty string) or all (true) is required' } });
                return;
            }
            if (route === CLIENT_STATUS_ROUTE) {
                if (method !== 'GET') {
                    res.setHeader('Allow', 'GET');
                    responseJson(res, 405, { ok: false, error: { code: 'method-not-allowed', message: 'Use GET' } });
                    return;
                }
                responseJson(res, 200, await statusBodyOf(options));
                return;
            }
            if (route === CLIENT_DEBUG_REPORT_ROUTE) {
                const logs = options.getLogSnapshot?.();
                if (logs === undefined) {
                    responseJson(res, 404, { ok: false, error: { code: 'not-found', message: 'Unknown client route' } });
                    return;
                }
                if (method !== 'GET') {
                    res.setHeader('Allow', 'GET');
                    responseJson(res, 405, { ok: false, error: { code: 'method-not-allowed', message: 'Use GET' } });
                    return;
                }
                const row = options.getRowConfig();
                const record = row !== null && typeof row === 'object' && !Array.isArray(row) ? row : {};
                const values = resolveConfig(record, readFileConfig(), process.env).values;
                const rawMaxUpload = unwrapVolatile(record.maxUploadBytes);
                const maxUploadBytes = typeof rawMaxUpload === 'number' && Number.isFinite(rawMaxUpload) && rawMaxUpload > 0
                    ? rawMaxUpload
                    : undefined;
                const rawProfile = options.getProfileName?.();
                const peerStatus = options.getPeerEngine?.()?.status();
                const peerDiagnostics = peerStatus === undefined ? undefined : {
                    gatewayState: peerStatus.gatewayState,
                    configured: peerStatus.gatewayState !== 'unconfigured',
                    networkIdPresent: Boolean(peerStatus.networkId),
                    peerCount: peerStatus.peers.length,
                    directCount: peerStatus.peers.filter((p) => p.path === 'p2p' || p.path === 'lan').length,
                    relayRoute: peerStatus.relayRoute ?? null,
                    preferredRelayId: peerStatus.preferredRelayId ?? null,
                    edgeProbesCount: Array.isArray(peerStatus.relayEdgeProbes) ? peerStatus.relayEdgeProbes.length : 0,
                };
                const hostedDiagnostics = options.getHostedDiagnostics?.();
                const report = assembleDebugReport({
                    meta: {
                        generatedAt: new Date().toISOString(),
                        pluginVersion: options.getPluginVersion?.() ?? 'unknown',
                        dshVersion: resolveDshVersion(),
                        platform: `${process.platform} ${process.arch}`,
                        role: String(values.role),
                        ...(rawProfile === undefined ? {} : { profileName: rawProfile }),
                    },
                    configSummary: {
                        role: values.role,
                        host: values.host,
                        port: values.port,
                        idleHours: values.idleHours,
                        maxServers: values.maxServers,
                        maxUploadBytes,
                        autoShareNewSessions: values.autoShareNewSessions,
                        allowRemoteEnvironments: values.allowRemoteEnvironments,
                        pluginBridgeConsent: values.pluginBridgeConsent,
                        pushSummary: values.pushSummary,
                        pushTurnEnd: values.pushTurnEnd,
                        pushTool: values.pushTool,
                        pushEnabled: values.pushEnabled,
                        pushSessionName: values.pushSessionName,
                        logLevel: values.logLevel,
                        serverUrl: stringOrEmpty(unwrapVolatile(record.serverUrl)).trim(),
                    },
                    statusBody: await statusBodyOf(options),
                    ...(options.getGatewaySummary === undefined ? {} : { gatewaySummary: await options.getGatewaySummary() }),
                    ...(peerDiagnostics === undefined ? {} : { peerDiagnostics }),
                    ...(hostedDiagnostics === undefined ? {} : { hostedDiagnostics }),
                    logs,
                    home: homedir(),
                });
                responseJson(res, 200, report);
                return;
            }
            if (route === CLIENT_RECONNECT_ROUTE) {
                if (method !== 'POST') {
                    res.setHeader('Allow', 'POST');
                    responseJson(res, 405, { ok: false, error: { code: 'method-not-allowed', message: 'Use POST' } });
                    return;
                }
                if (!sameOriginPost(req)) {
                    responseJson(res, 403, {
                        ok: false,
                        error: { code: 'origin-rejected', message: 'The request must originate from this DSH Web application' },
                    });
                    return;
                }
                const relay = options.getRelayClient?.();
                const pool = options.pool;
                if (pool !== undefined) {
                    const body = await readJsonBody(req);
                    const entryId = typeof body.entryId === 'string' && body.entryId !== '' ? body.entryId : undefined;
                    if (entryId === undefined) {
                        const started = await pool.reconnect();
                        responseJson(res, 200, { ok: true, started });
                        return;
                    }
                    const entry = pool.getByEntryId(entryId);
                    if (entry === undefined) {
                        responseJson(res, 404, { ok: false, error: { code: 'not-found', message: 'No such paired server' } });
                        return;
                    }
                    if (entry.client.state !== 'offline' || !entry.client.reconnect()) {
                        responseJson(res, 409, { ok: false, error: { code: 'not-offline', message: 'The client is not offline' } });
                        return;
                    }
                    responseJson(res, 200, { ok: true });
                    return;
                }
                if (relay === undefined) {
                    responseJson(res, 503, { ok: false, error: { code: 'unavailable', message: 'No relay client is running' } });
                    return;
                }
                if (relay.state !== 'offline' || !relay.reconnect()) {
                    responseJson(res, 409, { ok: false, error: { code: 'not-offline', message: 'The client is not offline' } });
                    return;
                }
                responseJson(res, 200, { ok: true });
                return;
            }
            if (route === CLIENT_NETWORK_HINT_ROUTE) {
                if (method !== 'POST') {
                    res.setHeader('Allow', 'POST');
                    responseJson(res, 405, { ok: false, error: { code: 'method-not-allowed', message: 'Use POST' } });
                    return;
                }
                if (!sameOriginPost(req)) {
                    responseJson(res, 403, {
                        ok: false,
                        error: { code: 'origin-rejected', message: 'The request must originate from this DSH Web application' },
                    });
                    return;
                }
                const relay = options.getRelayClient?.();
                const pool = options.pool;
                if (pool !== undefined) {
                    const outcome = await pool.probeAndRestoreAll();
                    responseJson(res, 200, { ok: true, reachable: outcome.reachable, reconnected: outcome.reconnected });
                    return;
                }
                if (relay === undefined) {
                    responseJson(res, 503, { ok: false, error: { code: 'unavailable', message: 'No relay client is running' } });
                    return;
                }
                const reachable = await relay.probeHealth();
                if (!reachable) {
                    responseJson(res, 200, { ok: true, reachable: false, reconnected: false });
                    return;
                }
                const reconnected = relay.networkRestored();
                responseJson(res, 200, { ok: true, reachable: true, reconnected });
                return;
            }
            if (route === CLIENT_REMOTE_STATUS_ROUTE) {
                if (method !== 'GET') {
                    res.setHeader('Allow', 'GET');
                    responseJson(res, 405, { ok: false, error: { code: 'method-not-allowed', message: 'Use GET' } });
                    return;
                }
                const pool = options.pool;
                const intercept = options.getIntercept?.();
                const bridgedOf = (serverId, client) => (options.getPluginBridgeStatusForServer?.(serverId, client) ?? [])
                    .filter((status) => status.bridged)
                    .map((status) => status.plugin)
                    .sort();
                if (pool !== undefined) {
                    const entries = pool.entries();
                    const first = entries[0];
                    const peerEngine = options.getPeerEngine?.();
                    const peerStatus = peerEngine?.status();
                    const servers = {};
                    for (const entry of entries) {
                        if (entry.serverId === undefined)
                            continue;
                        servers[entry.serverId] = {
                            state: remoteStatusStateOf(entry.client),
                            versionMismatch: (entry.client.compat?.different?.length ?? 0) > 0,
                            serverName: entry.serverName ?? '',
                            bridgedPlugins: bridgedOf(entry.serverId, entry.client),
                        };
                    }
                    if (peerEngine !== undefined &&
                        peerStatus !== undefined &&
                        peerStatus.gatewayState !== 'unconfigured' &&
                        peerStatus.gatewayState !== 'revoked') {
                        for (const offlinePeer of peerEngine.offlinePeers?.() ?? []) {
                            if (offlinePeer.nodeId in servers)
                                continue;
                            servers[offlinePeer.nodeId] = {
                                state: 'offline',
                                versionMismatch: false,
                                serverName: offlinePeer.name,
                                bridgedPlugins: [],
                            };
                        }
                    }
                    const topState = first !== undefined
                        ? remoteStatusStateOf(first.client)
                        : peerEngine !== undefined && peerStatus !== undefined
                            ? peerStatus.gatewayState === 'revoked'
                                ? 'revoked'
                                : peerStatus.gatewayState === 'unconfigured'
                                    ? 'unpaired'
                                    : 'offline'
                            : remoteStatusStateOf(undefined);
                    responseJson(res, 200, {
                        state: topState,
                        versionMismatch: (first?.client.compat?.different?.length ?? 0) > 0,
                        serverName: first?.serverName ?? '',
                        closed: Object.fromEntries((intercept?.closedSessions ?? []).map((record) => [record.sessionId, record.reason])),
                        bridgedPlugins: first !== undefined ? bridgedOf(first.serverId, first.client) : [],
                        servers,
                        ...(peerEngine !== undefined ? { peerMode: true } : {}),
                        ...(peerStatus !== undefined && req.headers['x-zen-remote-via'] !== undefined
                            ? { peerOverview: peerOverview(peerStatus) } : {}),
                    });
                    return;
                }
                const relay = options.getRelayClient?.();
                responseJson(res, 200, {
                    state: remoteStatusStateOf(relay),
                    versionMismatch: (relay?.compat?.different?.length ?? 0) > 0,
                    serverName: relay?.handshakeInfo?.serverName ?? '',
                    closed: Object.fromEntries((intercept?.closedSessions ?? []).map((record) => [record.sessionId, record.reason])),
                    bridgedPlugins: (options.getPluginBridgeStatus?.() ?? [])
                        .filter((status) => status.bridged)
                        .map((status) => status.plugin)
                        .sort(),
                });
                return;
            }
            if (route === CLIENT_CURRENT_SESSION_ROUTE) {
                const sink = options.onCurrentSession;
                if (sink === undefined) {
                    responseJson(res, 404, { ok: false, error: { code: 'not-found', message: 'Unknown client route' } });
                    return;
                }
                if (method !== 'POST') {
                    res.setHeader('Allow', 'POST');
                    responseJson(res, 405, { ok: false, error: { code: 'method-not-allowed', message: 'Use POST' } });
                    return;
                }
                if (!sameOriginPost(req)) {
                    responseJson(res, 403, {
                        ok: false,
                        error: { code: 'origin-rejected', message: 'The request must originate from this DSH Web application' },
                    });
                    return;
                }
                const body = await readJsonBody(req);
                // Exactly `sessionId`: a non-empty string (length-capped) or null —
                // null is a REAL "nothing is open" answer; anything else (absent,
                // wrong type, blank, over-long) is a malformed report, refused.
                const raw = body.sessionId;
                if (raw !== null && (typeof raw !== 'string' || raw === '' || raw.length > MAX_CURRENT_SESSION_ID)) {
                    responseJson(res, 400, { ok: false, error: { code: 'bad-request', message: 'sessionId must be a non-empty string of at most 512 characters, or null' } });
                    return;
                }
                const read = raw === null ? { kind: 'none' } : { kind: 'open', sessionId: raw };
                const reportedLang = body.lang === 'en' ? 'en' : body.lang === 'zh' ? 'zh' : undefined;
                sink(read, reportedLang);
                responseJson(res, 200, { ok: true });
                return;
            }
            if (route === CLIENT_UNSHARE_ROUTE) {
                if (method !== 'POST') {
                    res.setHeader('Allow', 'POST');
                    responseJson(res, 405, { ok: false, error: { code: 'method-not-allowed', message: 'Use POST' } });
                    return;
                }
                if (!sameOriginPost(req)) {
                    responseJson(res, 403, {
                        ok: false,
                        error: { code: 'origin-rejected', message: 'The request must originate from this DSH Web application' },
                    });
                    return;
                }
                const body = await readJsonBody(req);
                // Only a VIRTUAL id is a remote session of this deployment — a local
                // id here is a caller bug, refused before anything travels.
                const parts = fromVirtual(body.sessionId);
                if (parts === undefined) {
                    responseJson(res, 400, { ok: false, error: { code: 'not-virtual', message: 'sessionId must be a remote (virtual) session id' } });
                    return;
                }
                // MS-5 pool mode: the id's serverId half names the server — its own
                // client closes the session with the ORIGINAL id. A server the pool
                // does not hold is the same remote-mismatch the interceptor answers.
                const pool = options.pool;
                if (pool !== undefined) {
                    const entry = pool.getByServerId(parts.serverId);
                    if (entry === undefined) {
                        responseJson(res, 200, { ok: false, error: { code: 'remote-mismatch', message: mismatchMessage() } });
                        return;
                    }
                    try {
                        await entry.client.unshare(parts.id);
                        responseJson(res, 200, { ok: true });
                    }
                    catch (error) {
                        const code = error instanceof RelayError ? error.code : 'internal';
                        responseJson(res, 200, { ok: false, error: { code, message: error instanceof Error ? error.message : String(error) } });
                    }
                    return;
                }
                const relay = options.getRelayClient?.();
                if (relay === undefined) {
                    responseJson(res, 503, { ok: false, error: { code: 'unavailable', message: 'No relay client is running' } });
                    return;
                }
                // A session of a DIFFERENT server than the current handshake would
                // just answer not-shared out there — the mismatch is answerable
                // locally, with the code the interceptor uses for the same fact.
                if (relay.handshakeInfo === undefined || relay.handshakeInfo.serverId !== parts.serverId) {
                    responseJson(res, 200, { ok: false, error: { code: 'remote-mismatch', message: mismatchMessage() } });
                    return;
                }
                try {
                    await relay.unshare(parts.id);
                    responseJson(res, 200, { ok: true });
                }
                catch (error) {
                    // The relay's refusal travels with its code — the icon's alert
                    // keys the short copy on it.
                    const code = error instanceof RelayError ? error.code : 'internal';
                    responseJson(res, 200, { ok: false, error: { code, message: error instanceof Error ? error.message : String(error) } });
                }
                return;
            }
            if (route.startsWith(CLIENT_HTTP_ROUTE_PREFIX)) {
                if (method !== 'GET') {
                    res.setHeader('Allow', 'GET');
                    responseJson(res, 405, { ok: false, error: { code: 'method-not-allowed', message: 'Use GET' } });
                    return;
                }
                const httpRoute = route.slice(CLIENT_HTTP_ROUTE_PREFIX.length);
                // Registry lookup by hasOwnProperty, never a bare index: `route` is
                // a wire string, and `constructor` must not resolve through the
                // object prototype.
                if (httpRoute === '' || !Object.prototype.hasOwnProperty.call(RELAY_HTTP_ROUTES, httpRoute)) {
                    responseJson(res, 404, { ok: false, error: { code: 'unknown-route' } });
                    return;
                }
                const url = new URL(req.url ?? '/', 'http://dsh.internal');
                const sessionIds = url.searchParams.getAll('sessionId');
                const virtualId = sessionIds.length === 1 ? sessionIds[0] : undefined;
                if (virtualId === undefined || virtualId === '') {
                    responseJson(res, 400, { ok: false, error: { code: 'bad-request', message: 'sessionId is required exactly once' } });
                    return;
                }
                const parts = fromVirtual(virtualId);
                if (parts === undefined) {
                    responseJson(res, 400, { ok: false, error: { code: 'not-virtual', message: 'sessionId is not a remote session id' } });
                    return;
                }
                const pool = options.pool;
                if (pool !== undefined) {
                    const entry = pool.getByServerId(parts.serverId);
                    if (entry === undefined) {
                        responseJson(res, 400, { ok: false, error: { code: 'remote-mismatch', message: mismatchMessage() } });
                        return;
                    }
                    if (entry.client.state !== 'online') {
                        responseJson(res, 503, { ok: false, error: { code: 'remote-offline' } });
                        return;
                    }
                    url.searchParams.set('sessionId', parts.id);
                    // A browser walk-off cancels the round-trip mid-flight; the write
                    // guard in the catch keeps a settled answer from racing the close.
                    const hangUp = new AbortController();
                    res.once('close', () => {
                        if (!res.writableEnded)
                            hangUp.abort();
                    });
                    try {
                        const result = await entry.client.http(httpRoute, url.searchParams.toString(), hangUp.signal);
                        respondUpstream(res, result);
                    }
                    catch (error) {
                        if (!res.writableEnded && !res.destroyed)
                            respondRelayFailure(res, error);
                    }
                    return;
                }
                const relay = options.getRelayClient?.();
                if (relay === undefined || relay.state !== 'online') {
                    responseJson(res, 503, { ok: false, error: { code: 'remote-offline' } });
                    return;
                }
                if (relay.handshakeInfo?.serverId !== parts.serverId) {
                    responseJson(res, 400, { ok: false, error: { code: 'remote-mismatch', message: mismatchMessage() } });
                    return;
                }
                url.searchParams.set('sessionId', parts.id);
                const hangUp = new AbortController();
                res.once('close', () => {
                    if (!res.writableEnded)
                        hangUp.abort();
                });
                try {
                    const result = await relay.http(httpRoute, url.searchParams.toString(), hangUp.signal);
                    respondUpstream(res, result);
                }
                catch (error) {
                    if (!res.writableEnded && !res.destroyed)
                        respondRelayFailure(res, error);
                }
                return;
            }
            if (route.startsWith(CLIENT_PEER_PREFIX)) {
                const engine = options.getPeerEngine?.();
                if (engine === undefined) {
                    const identityError = options.getPeerIdentityError?.();
                    if (identityError !== undefined && identityError !== '') {
                        if (route === CLIENT_PEER_STATUS_ROUTE) {
                            if (method !== 'GET') {
                                res.setHeader('Allow', 'GET');
                                responseJson(res, 405, { ok: false, error: { code: 'method-not-allowed', message: 'Use GET' } });
                                return;
                            }
                            const maxServers = effectiveMaxServers(options.pool, options);
                            responseJson(res, 200, {
                                configured: false,
                                nodeId: '',
                                gatewayState: 'identity-error',
                                identityError,
                                maxPeers: null,
                                maxServers,
                                mountedCount: 0,
                                limitReached: false,
                                peers: [],
                            });
                            return;
                        }
                        if (route === CLIENT_PEER_JOIN_ROUTE
                            || route === CLIENT_PEER_LEAVE_ROUTE
                            || route === CLIENT_PEER_TOGGLE_MOUNT_ROUTE
                            || route === CLIENT_PEER_TRUST_ROUTE
                            || route === CLIENT_PEER_REPROBE_ROUTE
                            || route === CLIENT_PEER_DISMISS_REVOKED_ROUTE) {
                            responseJson(res, 503, { ok: false, error: { code: 'identity-error' } });
                            return;
                        }
                    }
                    responseJson(res, 503, { ok: false, error: { code: 'peer-unavailable' } });
                    return;
                }
                if (route === CLIENT_PEER_STATUS_ROUTE) {
                    if (method !== 'GET') {
                        res.setHeader('Allow', 'GET');
                        responseJson(res, 405, { ok: false, error: { code: 'method-not-allowed', message: 'Use GET' } });
                        return;
                    }
                    responseJson(res, 200, peerStatusBodyOf(engine, options));
                    return;
                }
                if (route === CLIENT_PEER_PAIRING_ROUTE) {
                    if (method !== 'POST') {
                        res.setHeader('Allow', 'POST');
                        throw new ClientRouteError(405, 'method-not-allowed', 'Use POST');
                    }
                    if (!sameOriginPost(req))
                        throw new ClientRouteError(403, 'origin-rejected', 'The request must originate from this DSH Web application');
                    const body = await readJsonBody(req);
                    if (body.action === 'start') {
                        if (body.mode !== 'browser' && body.mode !== 'device')
                            throw new PairingError('invalid-mode');
                        if ('gateway' in body)
                            throw new PairingError('invalid-gateway');
                        if (OFFICIAL_PAIRING_ORIGIN === '')
                            throw new PairingError('pairing-unavailable');
                        responseJson(res, 200, { ok: true, ...await pairing.start({
                                gateway: OFFICIAL_PAIRING_ORIGIN, deviceName: engine.pairingIdentity().deviceName, mode: body.mode,
                            }) });
                    }
                    else if (body.action === 'status') {
                        responseJson(res, 200, { ok: true, ...await pairing.ensureReady() });
                    }
                    else if (body.action === 'networks') {
                        responseJson(res, 200, { ok: true, networks: await pairing.networks() });
                    }
                    else if (body.action === 'profile') {
                        responseJson(res, 200, { ok: true, ...await pairing.profile() });
                    }
                    else if (body.action === 'relays' && typeof body.networkId === 'string') {
                        responseJson(res, 200, { ok: true, relays: await pairing.relays(body.networkId) });
                    }
                    else if (body.action === 'create' && typeof body.name === 'string') {
                        const mode = body.admissionMode;
                        if (mode !== undefined && mode !== 'key' && mode !== 'manual' && mode !== 'both')
                            throw new PairingError('invalid-mode');
                        responseJson(res, 200, { ok: true, network: await pairing.create(body.name, mode) });
                    }
                    else if (body.action === 'rename' && typeof body.networkId === 'string' && typeof body.name === 'string') {
                        responseJson(res, 200, { ok: true, network: await pairing.rename(body.networkId, body.name) });
                    }
                    else if (body.action === 'join' && typeof body.networkId === 'string') {
                        let preferredRelayId;
                        if ('preferredRelayId' in body && body.preferredRelayId !== undefined) {
                            const rawPreferred = body.preferredRelayId;
                            if (rawPreferred !== null && (typeof rawPreferred !== 'string' || !/^[a-z0-9][a-z0-9-]{0,47}$/.test(rawPreferred))) {
                                throw new PairingError('invalid-relay');
                            }
                            preferredRelayId = rawPreferred;
                        }
                        const { gateway, permit } = await pairing.permit(body.networkId, engine.pairingIdentity().publicKeyHex);
                        const tls = gateway.protocol === 'https:';
                        const invite = buildKeylessInviteUri({
                            rawHost: gateway.hostname, hostname: gateway.hostname,
                            port: gateway.port === '' ? (tls ? 443 : 80) : Number(gateway.port), tls, networkId: body.networkId,
                        });
                        const result = preferredRelayId === undefined
                            ? await engine.joinNetwork(invite, permit)
                            : await engine.joinNetwork(invite, permit, { preferredRelayId });
                        if (result.ok)
                            options.telemetry?.notifyStateChanged();
                        responseJson(res, result.ok ? 200 : 400, result);
                    }
                    else if (body.action === 'cancel') {
                        await pairing.cancel({ onlyIfPending: body.onlyIfPending === true });
                        responseJson(res, 200, { ok: true });
                    }
                    else
                        throw new PairingError('invalid-action');
                    return;
                }
                if (route === CLIENT_PEER_JOIN_ROUTE
                    || route === CLIENT_PEER_LEAVE_ROUTE
                    || route === CLIENT_PEER_TOGGLE_MOUNT_ROUTE
                    || route === CLIENT_PEER_TRUST_ROUTE
                    || route === CLIENT_PEER_REPROBE_ROUTE
                    || route === CLIENT_PEER_DISMISS_REVOKED_ROUTE) {
                    if (method !== 'POST') {
                        res.setHeader('Allow', 'POST');
                        responseJson(res, 405, { ok: false, error: { code: 'method-not-allowed', message: 'Use POST' } });
                        return;
                    }
                    if (!sameOriginPost(req)) {
                        responseJson(res, 403, {
                            ok: false,
                            error: { code: 'origin-rejected', message: 'The request must originate from this DSH Web application' },
                        });
                        return;
                    }
                    const body = await readJsonBody(req);
                    if (route === CLIENT_PEER_JOIN_ROUTE) {
                        const officialOrigin = options.officialPairingOrigin ?? OFFICIAL_PAIRING_ORIGIN;
                        if (body.mode === 'advanced') {
                            if (typeof body.gatewayAddress !== 'string') {
                                responseJson(res, 400, { ok: false, error: { code: 'bad-adv-gateway' } });
                                return;
                            }
                            if (typeof body.networkId !== 'string') {
                                responseJson(res, 400, { ok: false, error: { code: 'bad-adv-network-id' } });
                                return;
                            }
                            if (body.joinKey !== undefined && typeof body.joinKey !== 'string') {
                                responseJson(res, 400, { ok: false, error: { code: 'bad-adv-join-key' } });
                                return;
                            }
                            if (isOfficialGatewayHost(body.gatewayAddress, officialOrigin)) {
                                responseJson(res, 400, { ok: false, error: { code: 'official-gateway-use-oauth' } });
                                return;
                            }
                            const assembled = assembleInviteUri({
                                gatewayAddress: body.gatewayAddress,
                                networkId: body.networkId,
                                ...(body.joinKey !== undefined ? { joinKey: body.joinKey } : {}),
                            });
                            if (!assembled.ok) {
                                responseJson(res, 400, { ok: false, error: { code: assembled.code } });
                                return;
                            }
                            if (isOfficialGatewayHost(assembled.inviteUri, officialOrigin)) {
                                responseJson(res, 400, { ok: false, error: { code: 'official-gateway-use-oauth' } });
                                return;
                            }
                            const outcome = await engine.joinNetwork(assembled.inviteUri);
                            if (outcome.ok) {
                                options.telemetry?.notifyStateChanged();
                                responseJson(res, 200, { ok: true });
                            }
                            else {
                                responseJson(res, 400, { ok: false, error: { code: outcome.code } });
                            }
                            return;
                        }
                        const nowMs = Date.now();
                        for (const [token, entry] of selectionCache) {
                            if (entry.expiresAt <= nowMs)
                                selectionCache.delete(token);
                        }
                        const selectionToken = stringOrEmpty(body.selectionToken).trim();
                        const requestedNetworkId = stringOrEmpty(body.networkId).trim().toLowerCase();
                        if (selectionToken !== '') {
                            if (!/^[0-9a-f]{16}$/.test(requestedNetworkId)) {
                                responseJson(res, 400, { ok: false, error: { code: 'invalid-invite' } });
                                return;
                            }
                            const selectedEntry = selectionCache.get(selectionToken);
                            if (selectedEntry === undefined || selectedEntry.expiresAt <= nowMs) {
                                selectionCache.delete(selectionToken);
                                responseJson(res, 400, { ok: false, error: { code: 'selection-expired' } });
                                return;
                            }
                            if (isOfficialGatewayHost(selectedEntry.hostname, officialOrigin)) {
                                selectionCache.delete(selectionToken);
                                responseJson(res, 400, { ok: false, error: { code: 'official-gateway-use-oauth' } });
                                return;
                            }
                            const matched = selectedEntry.networks.find((n) => n.id === requestedNetworkId);
                            if (!matched) {
                                responseJson(res, 404, { ok: false, error: { code: 'no-network' } });
                                return;
                            }
                            selectionCache.delete(selectionToken);
                            const synthesizedUri = synthesizeGatewayInvite(selectedEntry, matched);
                            const outcome = matched.ownerPermit === undefined
                                ? await engine.joinNetwork(synthesizedUri)
                                : await engine.joinNetwork(synthesizedUri, matched.ownerPermit);
                            if (outcome.ok) {
                                options.telemetry?.notifyStateChanged();
                                responseJson(res, 200, {
                                    ok: true,
                                    networkId: matched.id,
                                    manualApproval: matched.admissionMode === 'manual',
                                });
                            }
                            else {
                                responseJson(res, 400, { ok: false, error: { code: outcome.code } });
                            }
                            return;
                        }
                        const rawInput = (stringOrEmpty(body.inviteUri) || stringOrEmpty(body.gatewayUrl)).trim();
                        if (rawInput === '') {
                            responseJson(res, 400, { ok: false, error: { code: 'bad-request', message: 'inviteUri or gatewayUrl (non-empty string) is required' } });
                            return;
                        }
                        if (isOfficialGatewayHost(rawInput, officialOrigin)) {
                            responseJson(res, 400, { ok: false, error: { code: 'official-gateway-use-oauth' } });
                            return;
                        }
                        if (/^zr-net/i.test(rawInput)) {
                            const outcome = await engine.joinNetwork(rawInput);
                            if (outcome.ok) {
                                options.telemetry?.notifyStateChanged();
                                responseJson(res, 200, { ok: true });
                            }
                            else {
                                responseJson(res, 400, { ok: false, error: { code: outcome.code } });
                            }
                            return;
                        }
                        const parsed = parseGatewayJoinInput(rawInput);
                        if (parsed === null || parsed.kind === 'invite') {
                            responseJson(res, 400, { ok: false, error: { code: 'invalid-invite' } });
                            return;
                        }
                        if (isOfficialGatewayHost(parsed.hostname, officialOrigin)) {
                            responseJson(res, 400, { ok: false, error: { code: 'official-gateway-use-oauth' } });
                            return;
                        }
                        // Path A: authenticate transiently with the gateway owner account,
                        // fetch only that account's networks, and logout immediately in
                        // `finally`. Bare public hostnames strictly require HTTPS so
                        // credentials are never sent in plaintext HTTP.
                        const email = stringOrEmpty(body.email).trim();
                        const password = typeof body.password === 'string' ? body.password : '';
                        if (email === '' || password === '') {
                            responseJson(res, 400, { ok: false, error: { code: 'credentials-required' } });
                            return;
                        }
                        const candidates = parsed.schemeMode === 'https'
                            ? [{ tls: true, origin: `https://${parsed.rawHost}:${parsed.port}` }]
                            : parsed.schemeMode === 'http'
                                ? [{ tls: false, origin: `http://${parsed.rawHost}:${parsed.port}` }]
                                : isLoopbackOrPrivateHostname(parsed.hostname)
                                    ? [
                                        { tls: true, origin: `https://${parsed.rawHost}:${parsed.port}` },
                                        { tls: false, origin: `http://${parsed.rawHost}:${parsed.port}` },
                                    ]
                                    : [{ tls: true, origin: `https://${parsed.rawHost}:${parsed.port}` }];
                        let reachable = null;
                        for (const candidate of candidates) {
                            try {
                                const probeRes = await fetchImpl(`${candidate.origin}/peer/v1/ping`, {
                                    method: 'GET',
                                    redirect: 'manual',
                                    signal: AbortSignal.timeout(CLAIM_TIMEOUT_MS),
                                });
                                if (probeRes.status === 426 && !candidate.tls) {
                                    const upgradedOrigin = `https://${parsed.rawHost}:${parsed.port}`;
                                    try {
                                        const upgradedRes = await fetchImpl(`${upgradedOrigin}/peer/v1/ping`, {
                                            method: 'GET',
                                            redirect: 'manual',
                                            signal: AbortSignal.timeout(CLAIM_TIMEOUT_MS),
                                        });
                                        if (await isValidGatewayPing(upgradedRes)) {
                                            reachable = { tls: true, origin: upgradedOrigin };
                                            break;
                                        }
                                    }
                                    catch {
                                    }
                                    continue;
                                }
                                if (await isValidGatewayPing(probeRes)) {
                                    reachable = candidate;
                                    break;
                                }
                            }
                            catch {
                            }
                        }
                        if (reachable === null) {
                            responseJson(res, 502, { ok: false, error: { code: 'gateway-unreachable' } });
                            return;
                        }
                        const loginStartedAt = Date.now();
                        let loginRes;
                        try {
                            loginRes = await fetchImpl(`${reachable.origin}/api/v1/auth/login`, {
                                method: 'POST',
                                headers: { 'content-type': 'application/json' },
                                body: JSON.stringify({ email, password, devicePublicKeyHex: engine.pairingIdentity().publicKeyHex }),
                                redirect: 'manual',
                                signal: AbortSignal.timeout(CLAIM_TIMEOUT_MS),
                            });
                        }
                        catch {
                            responseJson(res, 502, { ok: false, error: { code: 'gateway-unreachable' } });
                            return;
                        }
                        if (loginRes.status === 401 || loginRes.status === 403) {
                            responseJson(res, 401, { ok: false, error: { code: 'auth-failed' } });
                            return;
                        }
                        if (loginRes.status === 429) {
                            responseJson(res, 429, { ok: false, error: { code: 'rate-limited' } });
                            return;
                        }
                        if (!loginRes.ok) {
                            responseJson(res, 502, { ok: false, error: { code: 'gateway-unreachable' } });
                            return;
                        }
                        const sessionCookie = extractGatewaySessionCookie(loginRes.headers);
                        if (sessionCookie === undefined) {
                            responseJson(res, 502, { ok: false, error: { code: 'gateway-unreachable' } });
                            return;
                        }
                        let networks = null;
                        let listFailureStatus = null;
                        let listFailureCode = null;
                        try {
                            const login = await loginRes.json().catch(() => null);
                            const ownerPermits = login?.data?.ownerPermits;
                            const listRes = await fetchImpl(`${reachable.origin}/api/v1/networks`, {
                                method: 'GET',
                                headers: { cookie: sessionCookie },
                                redirect: 'manual',
                                signal: AbortSignal.timeout(CLAIM_TIMEOUT_MS),
                            });
                            if (listRes.status === 401 || listRes.status === 403) {
                                listFailureStatus = 401;
                                listFailureCode = 'auth-failed';
                            }
                            else if (!listRes.ok) {
                                listFailureStatus = 502;
                                listFailureCode = 'gateway-unreachable';
                            }
                            else {
                                const rawJson = JSON.parse(await listRes.text());
                                networks = parseGatewayNetworkList(rawJson);
                                if (networks !== null && ownerPermits !== undefined) {
                                    const valid = networks.every((network) => {
                                        const permit = ownerPermits?.[network.id];
                                        if (typeof permit !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(permit))
                                            return false;
                                        network.ownerPermit = permit;
                                        return true;
                                    });
                                    if (!valid)
                                        networks = null;
                                }
                                if (networks === null) {
                                    listFailureStatus = 502;
                                    listFailureCode = 'gateway-unreachable';
                                }
                            }
                        }
                        catch {
                            listFailureStatus = 502;
                            listFailureCode = 'gateway-unreachable';
                        }
                        finally {
                            await fetchImpl(`${reachable.origin}/api/v1/auth/logout`, {
                                method: 'POST',
                                headers: { cookie: sessionCookie },
                                redirect: 'manual',
                                signal: AbortSignal.timeout(CLAIM_TIMEOUT_MS),
                            }).catch(() => { });
                        }
                        if (networks === null) {
                            responseJson(res, listFailureStatus ?? 502, { ok: false, error: { code: listFailureCode ?? 'gateway-unreachable' } });
                            return;
                        }
                        const explicitNetId = requestedNetworkId !== '' ? requestedNetworkId : (parsed.networkId ?? '');
                        let matched;
                        if (explicitNetId !== '') {
                            if (!/^[0-9a-f]{16}$/.test(explicitNetId)) {
                                responseJson(res, 400, { ok: false, error: { code: 'invalid-invite' } });
                                return;
                            }
                            const found = networks.find((n) => n.id === explicitNetId);
                            if (!found) {
                                responseJson(res, 404, { ok: false, error: { code: 'no-network' } });
                                return;
                            }
                            matched = found;
                        }
                        else if (networks.length === 0) {
                            responseJson(res, 404, { ok: false, error: { code: 'no-network' } });
                            return;
                        }
                        else if (networks.length === 1) {
                            matched = networks[0];
                        }
                        else {
                            if (selectionCache.size >= MAX_GATEWAY_SELECTIONS) {
                                const oldestKey = selectionCache.keys().next().value;
                                if (oldestKey !== undefined)
                                    selectionCache.delete(oldestKey);
                            }
                            const nextToken = randomBytes(24).toString('hex');
                            selectionCache.set(nextToken, {
                                expiresAt: loginStartedAt + GATEWAY_SELECTION_TTL_MS,
                                rawHost: parsed.rawHost,
                                hostname: parsed.hostname,
                                port: parsed.port,
                                tls: reachable.tls,
                                networks,
                            });
                            responseJson(res, 409, {
                                ok: false,
                                error: { code: 'select-network' },
                                selectionToken: nextToken,
                                networks: networks.map(({ id, name, admissionMode }) => ({ id, name, admissionMode })),
                            });
                            return;
                        }
                        const synthesizedUri = synthesizeGatewayInvite({ rawHost: parsed.rawHost, hostname: parsed.hostname, port: parsed.port, tls: reachable.tls }, matched);
                        const outcome = matched.ownerPermit === undefined
                            ? await engine.joinNetwork(synthesizedUri)
                            : await engine.joinNetwork(synthesizedUri, matched.ownerPermit);
                        if (outcome.ok) {
                            options.telemetry?.notifyStateChanged();
                            responseJson(res, 200, {
                                ok: true,
                                networkId: matched.id,
                                manualApproval: matched.admissionMode === 'manual',
                            });
                        }
                        else {
                            responseJson(res, 400, { ok: false, error: { code: outcome.code } });
                        }
                        return;
                    }
                    if (route === CLIENT_PEER_LEAVE_ROUTE) {
                        const out = await engine.leaveNetwork();
                        options.telemetry?.notifyStateChanged();
                        const gatewaySynced = out !== null && typeof out === 'object' && typeof out.gatewaySynced === 'boolean'
                            ? out.gatewaySynced
                            : undefined;
                        responseJson(res, 200, gatewaySynced !== undefined ? { ok: true, gatewaySynced } : { ok: true });
                        return;
                    }
                    if (route === CLIENT_PEER_DISMISS_REVOKED_ROUTE) {
                        engine.dismissRevokedNotice?.();
                        responseJson(res, 200, { ok: true });
                        return;
                    }
                    if (route === CLIENT_PEER_TOGGLE_MOUNT_ROUTE) {
                        const nodeId = body.nodeId;
                        const mounted = body.mounted;
                        if (typeof nodeId !== 'string' || nodeId === '' || typeof mounted !== 'boolean') {
                            responseJson(res, 400, { ok: false, error: { code: 'bad-request', message: 'nodeId (non-empty string) and mounted (boolean) are required' } });
                            return;
                        }
                        // 引擎内部按小写 8-hex 存节点 id——路由层先归一，大小写粘贴无感。
                        engine.setNodeDisabled(nodeId.toLowerCase(), !mounted);
                        responseJson(res, 200, { ok: true });
                        return;
                    }
                    if (route === CLIENT_PEER_TRUST_ROUTE) {
                        const nodeId = body.nodeId;
                        if (typeof nodeId !== 'string' || nodeId === '') {
                            responseJson(res, 400, { ok: false, error: { code: 'bad-request', message: 'nodeId (non-empty string) is required' } });
                            return;
                        }
                        if (!engine.trustPeer(nodeId.toLowerCase())) {
                            responseJson(res, 404, { ok: false, error: { code: 'unknown-peer' } });
                            return;
                        }
                        responseJson(res, 200, { ok: true });
                        return;
                    }
                    if ('preferredRelayId' in body) {
                        const rawPreferred = body.preferredRelayId;
                        if (rawPreferred !== null && (typeof rawPreferred !== 'string' || !/^[a-z0-9][a-z0-9-]{0,47}$/.test(rawPreferred))) {
                            responseJson(res, 400, { ok: false, error: { code: 'invalid-relay' } });
                            return;
                        }
                        engine.setPreferredRelay?.(rawPreferred);
                        responseJson(res, 200, { ok: true });
                        return;
                    }
                    engine.reprobePunch();
                    responseJson(res, 200, { ok: true });
                    return;
                }
            }
            responseJson(res, 404, { ok: false, error: { code: 'not-found', message: 'Unknown client route' } });
        }
        catch (error) {
            // Only the route's OWN refusals carry a message; anything else is a bug
            // and answers a bare 500 — internal error text (absolute paths, stack
            // fragments) never reaches the browser (T16-fix).
            if (error instanceof ClientRouteError) {
                responseJson(res, error.status, { ok: false, error: { code: error.code, message: error.message } });
                return;
            }
            if (error instanceof PairingError) {
                options.telemetry?.recordError({
                    subsystem: 'oauth',
                    errorCode: mapPairingErrorToTelemetry(error.code),
                    httpStatus: error.status,
                });
                responseJson(res, error.status, { ok: false, error: { code: error.code } });
                return;
            }
            responseJson(res, 500, { ok: false, error: { code: 'internal' } });
        }
    };
}
//# sourceMappingURL=client-routes.js.map