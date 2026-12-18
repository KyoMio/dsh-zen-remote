import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { createServer } from 'node:http';
const CLIENT_ID = 'zen-remote-pairing';
const CALLBACK_PATH = '/oauth/callback';
const REQUEST_PATH = '/api/v1/oauth';
const DEVICE_GRANT = 'urn:ietf:params:oauth:grant-type:device_code';
const FLOW_TIMEOUT_MS = 10 * 60_000;
const MAX_TOKEN_TTL_SEC = 90 * 24 * 60 * 60;
const MAX_REFRESH_TTL_SEC = 400 * 24 * 60 * 60;
const MAX_TIMEOUT_MS = 2_147_483_647;
const OPAQUE = /^[A-Za-z0-9_-]{43}$/;
const GRANT_ID = /^[0-9a-fA-F]{16,64}$/;
const TERMINAL_REFRESH_ERRORS = new Set(['invalid_grant', 'unauthorized_client', 'invalid_token']);
const DEFAULT_HEARTBEAT_MS = 60_000;
const DEFAULT_BACKOFF_MS = [15_000, 30_000, 60_000, 300_000, 900_000];
const DEFAULT_EARLY_EXPIRY_CAP_MS = 5 * 60_000;
const MIN_RENEW_DELAY_MS = 1_000;
const MAX_BACKGROUND_REFRESH_PER_MINUTE = 20;
const STORAGE_UNAVAILABLE = 'storage-unavailable';
export class PairingError extends Error {
    code;
    status;
    constructor(code, status = 400) {
        super(code);
        this.code = code;
        this.status = status;
    }
}
export function parsePairingGateway(value) {
    if (typeof value !== 'string' || value.length > 2048)
        throw new PairingError('invalid-gateway');
    let url;
    try {
        url = new URL(value.trim());
    }
    catch {
        throw new PairingError('invalid-gateway');
    }
    if ((url.protocol !== 'https:' && !(url.protocol === 'http:' && ['127.0.0.1', '[::1]', 'localhost'].includes(url.hostname))) ||
        url.username !== '' || url.password !== '' || url.pathname !== '/' || url.search !== '' || url.hash !== '') {
        throw new PairingError('invalid-gateway');
    }
    return url;
}
function equal(a, b) {
    const lhs = Buffer.from(a);
    const rhs = Buffer.from(b);
    return lhs.length === rhs.length && timingSafeEqual(lhs, rhs);
}
function callbackUrl(input, authority) {
    try {
        return new URL(input, `http://${authority}`);
    }
    catch {
        return null;
    }
}
function waitForDevicePoll(ms, signal) {
    return new Promise((resolve, reject) => {
        if (signal.aborted) {
            reject(signal.reason);
            return;
        }
        const onAbort = () => { clearTimeout(timer); reject(signal.reason); };
        const timer = setTimeout(() => { signal.removeEventListener('abort', onAbort); resolve(); }, ms);
        unrefTimer(timer);
        signal.addEventListener('abort', onAbort, { once: true });
    });
}
function unrefTimer(timer) {
    if (timer !== null && typeof timer === 'object' && typeof timer.unref === 'function') {
        timer.unref();
    }
}
function validGrantId(value) {
    return typeof value === 'string' && GRANT_ID.test(value) ? value : undefined;
}
function validRefreshToken(value) {
    return typeof value === 'string' && OPAQUE.test(value) ? value : undefined;
}
function validRefreshExpiresAt(value) {
    return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined;
}
function validGeneration(value) {
    return typeof value === 'number' && Number.isInteger(value) && value >= 0 ? value : 0;
}
export class PairingOAuthClient {
    fetchImpl;
    storage;
    #flow;
    #refreshInFlight;
    #backgroundActive = false;
    #disposed = false;
    #heartbeatTimer;
    #renewTimer;
    #lastHeartbeatAt = 0;
    #backoffLevel = 0;
    #nextBackoffAt;
    #cycleRunning = false;
    #cycleQueued = false;
    #forceRefreshPending = false;
    #recentRefreshTimes = [];
    #storageError;
    #suppressedRecordKey;
    #suppressUnknownClearFailure = false;
    #detachedCanceled = false;
    #now;
    #random;
    #heartbeatMs;
    #backoffMs;
    #earlyExpiryCapMs;
    constructor(fetchImpl = fetch, storage, options = {}) {
        this.fetchImpl = fetchImpl;
        this.storage = storage;
        this.#now = options.now ?? (() => Date.now());
        this.#random = options.random ?? (() => Math.random());
        this.#heartbeatMs = options.heartbeatMs ?? DEFAULT_HEARTBEAT_MS;
        this.#backoffMs = options.backoffMs ?? DEFAULT_BACKOFF_MS;
        this.#earlyExpiryCapMs = options.earlyExpiryCapMs ?? DEFAULT_EARLY_EXPIRY_CAP_MS;
    }
    #safeLoadStorage() {
        if (this.storage === undefined)
            return { ok: true, record: undefined };
        try {
            const record = this.storage.load();
            this.#storageError = undefined;
            return { ok: true, record };
        }
        catch (error) {
            this.#storageError = error instanceof Error ? error.message : 'storage-load-failed';
            return { ok: false };
        }
    }
    #safeSaveStorage(record) {
        if (this.storage === undefined)
            return true;
        try {
            this.storage.save(record);
            this.#storageError = undefined;
            this.#suppressedRecordKey = undefined;
            this.#suppressUnknownClearFailure = false;
            this.#detachedCanceled = false;
            return true;
        }
        catch (error) {
            this.#storageError = error instanceof Error ? error.message : 'storage-save-failed';
            return false;
        }
    }
    #safeClearStorage() {
        if (this.storage === undefined)
            return true;
        try {
            this.storage.clear();
            this.#storageError = undefined;
            this.#suppressedRecordKey = undefined;
            this.#suppressUnknownClearFailure = false;
            this.#detachedCanceled = false;
            return true;
        }
        catch (error) {
            this.#storageError = error instanceof Error ? error.message : 'storage-clear-failed';
            return false;
        }
    }
    #snapshotKey(snapshot) {
        return JSON.stringify([
            snapshot.gateway,
            snapshot.token ?? null,
            snapshot.expiresAt ?? null,
            snapshot.refreshToken ?? null,
            snapshot.refreshExpiresAt ?? null,
            snapshot.grantId ?? null,
            snapshot.generation,
        ]);
    }
    #snapshotOfRecord(record) {
        const fields = this.#recordFields(record);
        return {
            gateway: record.gateway,
            ...(typeof record.token === 'string' ? { token: record.token } : {}),
            ...(typeof record.expiresAt === 'number' ? { expiresAt: record.expiresAt } : {}),
            ...(fields.refreshToken === undefined ? {} : { refreshToken: fields.refreshToken }),
            ...(fields.refreshExpiresAt === undefined ? {} : { refreshExpiresAt: fields.refreshExpiresAt }),
            ...(fields.grantId === undefined ? {} : { grantId: fields.grantId }),
            generation: fields.generation,
        };
    }
    #snapshotOfFlow(flow) {
        const refreshToken = validRefreshToken(flow.refreshToken);
        const grantId = validGrantId(flow.grantId);
        return {
            gateway: flow.gateway.origin,
            ...(flow.token === undefined ? {} : { token: flow.token }),
            expiresAt: flow.deadline,
            ...(refreshToken === undefined ? {} : { refreshToken }),
            ...(flow.refreshExpiresAt === undefined ? {} : { refreshExpiresAt: flow.refreshExpiresAt }),
            ...(grantId === undefined ? {} : { grantId }),
            generation: flow.generation,
        };
    }
    #recordFromSnapshot(snapshot) {
        if (snapshot.token === undefined || snapshot.expiresAt === undefined)
            return undefined;
        return {
            gateway: snapshot.gateway,
            token: snapshot.token,
            expiresAt: snapshot.expiresAt,
            ...(snapshot.refreshToken === undefined ? {} : { refreshToken: snapshot.refreshToken }),
            ...(snapshot.refreshExpiresAt === undefined ? {} : { refreshExpiresAt: snapshot.refreshExpiresAt }),
            ...(snapshot.grantId === undefined ? {} : { grantId: snapshot.grantId }),
            generation: snapshot.generation,
        };
    }
    #snapshotMatchesRecord(snapshot, record) {
        const actual = this.#snapshotOfRecord(record);
        return actual.gateway === snapshot.gateway
            && actual.token === snapshot.token
            && actual.expiresAt === snapshot.expiresAt
            && actual.refreshToken === snapshot.refreshToken
            && actual.refreshExpiresAt === snapshot.refreshExpiresAt
            && actual.grantId === snapshot.grantId
            && actual.generation === snapshot.generation;
    }
    #clearStorageIfMatchesSnapshot(snapshot) {
        if (snapshot.token === undefined && snapshot.refreshToken === undefined)
            return false;
        const expected = this.#recordFromSnapshot(snapshot);
        if (this.storage !== undefined && typeof this.storage.clearIfMatches === 'function' && expected !== undefined) {
            try {
                this.storage.clearIfMatches(expected);
                this.#storageError = undefined;
                this.#suppressUnknownClearFailure = false;
                if (this.#suppressedRecordKey === this.#snapshotKey(snapshot))
                    this.#suppressedRecordKey = undefined;
                return true;
            }
            catch (error) {
                this.#storageError = error instanceof Error ? error.message : 'storage-clear-failed';
                this.#suppressUnknownClearFailure = true;
                return false;
            }
        }
        const loaded = this.#safeLoadStorage();
        if (!loaded.ok) {
            this.#suppressUnknownClearFailure = true;
            return false;
        }
        if (loaded.record === undefined) {
            const cleared = this.#safeClearStorage();
            if (!cleared)
                this.#suppressUnknownClearFailure = true;
            return cleared;
        }
        if (!this.#snapshotMatchesRecord(snapshot, loaded.record))
            return false;
        const cleared = this.#safeClearStorage();
        if (!cleared)
            this.#suppressedRecordKey = this.#snapshotKey(this.#snapshotOfRecord(loaded.record));
        return cleared;
    }
    #clearStorageIfMatchesRecord(record) {
        return this.#clearStorageIfMatchesSnapshot(this.#snapshotOfRecord(record));
    }
    #suppressRecord(record) {
        this.#suppressedRecordKey = this.#snapshotKey(this.#snapshotOfRecord(record));
    }
    #noteCancelClearFailure(loadedOk, stored) {
        if (loadedOk && stored !== undefined) {
            this.#suppressRecord(stored);
            return;
        }
        this.#suppressUnknownClearFailure = true;
    }
    async #request(gateway, path, method, body, token, signal) {
        const timeout = AbortSignal.timeout(8000);
        let response;
        try {
            response = await this.fetchImpl(new URL(REQUEST_PATH + path, gateway), {
                method, redirect: 'error', cache: 'no-store',
                headers: {
                    ...(body === undefined ? {} : { 'content-type': 'application/json' }),
                    ...(token === undefined ? {} : { authorization: `Bearer ${token}` }),
                },
                ...(body === undefined ? {} : { body: JSON.stringify(body) }),
                signal: signal === undefined ? timeout : AbortSignal.any([signal, timeout]),
            });
        }
        catch {
            throw new PairingError('gateway-unavailable', 502);
        }
        const envelope = await response.json().catch(() => null);
        if (response.ok && envelope?.ok === true)
            return envelope.data;
        if (response.status === 404 && (path === '/browser' || path === '/device'))
            throw new PairingError('oauth-unavailable', 404);
        const code = envelope?.error?.code;
        const status = response.status >= 400 && response.status <= 599 ? response.status : 502;
        throw new PairingError(typeof code === 'string' && /^[A-Za-z0-9_-]{1,60}$/.test(code) ? code : 'gateway-unavailable', status);
    }
    #clearTimer(flow) {
        if (flow.timer !== undefined)
            clearTimeout(flow.timer);
        flow.timer = undefined;
    }
    #armTimer(flow) {
        this.#clearTimer(flow);
        if (this.#disposed || flow.abort.signal.aborted)
            return;
        const now = this.#now();
        if (flow.state === 'pending') {
            const remaining = flow.deadline - now;
            if (remaining <= 0) {
                flow.state = 'expired';
                flow.holdStorage = true;
                flow.token = undefined;
                flow.abort.abort();
                return;
            }
            flow.timer = setTimeout(() => {
                if (this.#disposed || this.#flow !== flow || flow.abort.signal.aborted)
                    return;
                this.#armTimer(flow);
            }, Math.min(MAX_TIMEOUT_MS, remaining));
            unrefTimer(flow.timer);
            return;
        }
        if (flow.state !== 'ready')
            return;
        if (flow.refreshToken !== undefined && flow.refreshExpiresAt !== undefined && flow.refreshExpiresAt <= now) {
            this.#expireFlow(flow, 'expired', true);
            return;
        }
        const refreshable = this.#refreshUsable(flow);
        if (refreshable && flow.refreshExpiresAt === undefined) {
            // A refresh token with no idle deadline keeps the session renewable;
            // expiry is decided by refresh failures, not by the access deadline.
            return;
        }
        const effectiveDeadline = refreshable && flow.refreshExpiresAt !== undefined
            ? Math.max(flow.deadline, flow.refreshExpiresAt)
            : flow.deadline;
        const remaining = effectiveDeadline - now;
        if (remaining <= 0) {
            this.#expireFlow(flow, 'expired', true);
            return;
        }
        flow.timer = setTimeout(() => {
            if (this.#disposed || this.#flow !== flow || flow.abort.signal.aborted)
                return;
            flow.timer = undefined;
            if (flow.state !== 'ready')
                return;
            const currentNow = this.#now();
            const stillRefreshable = this.#refreshUsable(flow);
            const deadlineNow = stillRefreshable && flow.refreshExpiresAt !== undefined
                ? Math.max(flow.deadline, flow.refreshExpiresAt)
                : flow.deadline;
            if (currentNow < deadlineNow) {
                this.#armTimer(flow);
                return;
            }
            this.#expireFlow(flow, 'expired', true);
        }, Math.min(MAX_TIMEOUT_MS, remaining));
        unrefTimer(flow.timer);
    }
    #setDeadline(flow, durationMs) {
        flow.deadline = this.#now() + durationMs;
        this.#armTimer(flow);
    }
    #recordFields(record) {
        const refreshToken = validRefreshToken(record.refreshToken);
        return {
            ...(refreshToken === undefined ? {} : { refreshToken }),
            ...(validRefreshExpiresAt(record.refreshExpiresAt) === undefined ? {} : { refreshExpiresAt: validRefreshExpiresAt(record.refreshExpiresAt) }),
            ...(validGrantId(record.grantId) === undefined ? {} : { grantId: validGrantId(record.grantId) }),
            generation: validGeneration(record.generation),
        };
    }
    #flowMatchesRecord(flow, record) {
        if (flow.state !== 'ready')
            return false;
        const fields = this.#recordFields(record);
        return flow.gateway.origin === record.gateway
            && flow.token === record.token
            && flow.deadline === record.expiresAt
            && flow.refreshToken === fields.refreshToken
            && flow.refreshExpiresAt === fields.refreshExpiresAt
            && flow.grantId === fields.grantId
            && flow.generation === fields.generation;
    }
    #earlyExpiryFor(ttlMs) {
        const base = Math.min(this.#earlyExpiryCapMs, Math.max(0, Math.floor(ttlMs * 0.2)));
        const jitterCap = Math.min(2_000, Math.floor(base * 0.05));
        const jitter = jitterCap > 0 ? Math.floor(this.#random() * (jitterCap + 1)) : 0;
        return base + jitter;
    }
    #loadedEarlyExpiry() {
        const jitterCap = Math.min(2_000, Math.floor(this.#earlyExpiryCapMs * 0.05));
        const jitter = jitterCap > 0 ? Math.floor(this.#random() * (jitterCap + 1)) : 0;
        return this.#earlyExpiryCapMs + jitter;
    }
    #hydrateRecord(record, gateway, now) {
        const fields = this.#recordFields(record);
        const refreshUsable = fields.refreshToken !== undefined && (fields.refreshExpiresAt === undefined || fields.refreshExpiresAt > now);
        const refreshIdleExpired = fields.refreshToken !== undefined && fields.refreshExpiresAt !== undefined && fields.refreshExpiresAt <= now;
        const accessExpired = record.expiresAt <= now;
        const flow = {
            gateway,
            abort: new AbortController(),
            deadline: record.expiresAt,
            state: 'ready',
            token: record.token,
            ...(fields.refreshToken === undefined ? {} : { refreshToken: fields.refreshToken }),
            ...(fields.refreshExpiresAt === undefined ? {} : { refreshExpiresAt: fields.refreshExpiresAt }),
            ...(fields.grantId === undefined ? {} : { grantId: fields.grantId }),
            generation: fields.generation,
            earlyExpiryMs: 0,
            renewAt: record.expiresAt,
        };
        if (refreshIdleExpired || (accessExpired && !refreshUsable)) {
            flow.state = 'expired';
            flow.token = undefined;
            flow.refreshToken = undefined;
            flow.refreshExpiresAt = undefined;
            this.#clearStorageIfMatchesRecord(record);
            return flow;
        }
        if (fields.refreshToken !== undefined) {
            flow.earlyExpiryMs = this.#loadedEarlyExpiry();
            flow.renewAt = record.expiresAt - flow.earlyExpiryMs;
        }
        return flow;
    }
    #syncFromStorage() {
        if (this.#disposed || this.storage === undefined)
            return;
        if (this.#suppressUnknownClearFailure)
            return;
        const initialFlow = this.#flow;
        if (initialFlow?.state === 'pending' || initialFlow?.holdStorage === true)
            return;
        const loaded = this.#safeLoadStorage();
        if (!loaded.ok)
            return;
        const record = loaded.record;
        const flow = this.#flow;
        if (record === undefined) {
            if (flow !== undefined && flow.state === 'ready') {
                this.#clearTimer(flow);
                this.#flow = undefined;
                this.#forceRefreshPending = false;
            }
            return;
        }
        if (this.#suppressedRecordKey !== undefined) {
            const key = this.#snapshotKey(this.#snapshotOfRecord(record));
            if (key === this.#suppressedRecordKey)
                return;
            this.#suppressedRecordKey = undefined;
        }
        let gateway;
        try {
            gateway = parsePairingGateway(record.gateway);
        }
        catch {
            this.#clearStorageIfMatchesRecord(record);
            if (flow !== undefined && flow.state === 'ready') {
                this.#clearTimer(flow);
                this.#flow = undefined;
                this.#forceRefreshPending = false;
            }
            return;
        }
        if (!OPAQUE.test(record.token) || !Number.isFinite(record.expiresAt) || record.expiresAt <= 0) {
            this.#clearStorageIfMatchesRecord(record);
            if (flow !== undefined && flow.state === 'ready') {
                this.#clearTimer(flow);
                this.#flow = undefined;
                this.#forceRefreshPending = false;
            }
            return;
        }
        if (flow !== undefined && this.#flowMatchesRecord(flow, record)) {
            if (flow.state === 'ready') {
                const now = this.#now();
                const fields = this.#recordFields(record);
                if ((fields.refreshToken !== undefined && fields.refreshExpiresAt !== undefined && fields.refreshExpiresAt <= now)
                    || (fields.refreshToken === undefined && flow.deadline <= now)) {
                    this.#expireFlow(flow, 'expired', true);
                }
            }
            return;
        }
        if (flow !== undefined)
            this.#clearTimer(flow);
        const next = this.#hydrateRecord(record, gateway, this.#now());
        this.#flow = next;
        this.#forceRefreshPending = false;
        if (next.state === 'ready')
            this.#armTimer(next);
        if (this.#backgroundActive && !this.#disposed)
            this.#scheduleNextCycle();
    }
    #parseTokenResult(result) {
        const token = result;
        if (typeof token?.access_token !== 'string' || !OPAQUE.test(token.access_token) ||
            typeof token.expires_in !== 'number' || !Number.isInteger(token.expires_in) || token.expires_in < 1 || token.expires_in > MAX_TOKEN_TTL_SEC) {
            throw new PairingError('invalid-token-response', 502);
        }
        if (token.token_type !== undefined && token.token_type !== 'Bearer') {
            throw new PairingError('invalid-token-response', 502);
        }
        let refreshToken;
        if (token.refresh_token !== undefined) {
            if (typeof token.refresh_token !== 'string' || !OPAQUE.test(token.refresh_token)) {
                throw new PairingError('invalid-token-response', 502);
            }
            refreshToken = token.refresh_token;
        }
        let refreshExpiresIn;
        if (token.refresh_expires_in !== undefined) {
            if (typeof token.refresh_expires_in !== 'number' || !Number.isInteger(token.refresh_expires_in) ||
                token.refresh_expires_in < 1 || token.refresh_expires_in > MAX_REFRESH_TTL_SEC) {
                throw new PairingError('invalid-token-response', 502);
            }
            refreshExpiresIn = token.refresh_expires_in;
        }
        let grantId;
        if (token.grant_id !== undefined) {
            if (typeof token.grant_id !== 'string' || !GRANT_ID.test(token.grant_id)) {
                throw new PairingError('invalid-token-response', 502);
            }
            grantId = token.grant_id;
        }
        return {
            accessToken: token.access_token,
            expiresIn: token.expires_in,
            ...(refreshToken === undefined ? {} : { refreshToken }),
            ...(refreshExpiresIn === undefined ? {} : { refreshExpiresIn }),
            ...(grantId === undefined ? {} : { grantId }),
        };
    }
    #tokenReady(flow, result) {
        if (this.#disposed || flow.abort.signal.aborted || this.#flow !== flow)
            return;
        const parsed = this.#parseTokenResult(result);
        const now = this.#now();
        const deadline = now + parsed.expiresIn * 1000;
        const refreshExpiresAt = parsed.refreshExpiresIn !== undefined && parsed.refreshToken !== undefined
            ? now + parsed.refreshExpiresIn * 1000
            : undefined;
        const record = {
            gateway: flow.gateway.origin,
            token: parsed.accessToken,
            expiresAt: deadline,
            ...(parsed.refreshToken === undefined ? {} : { refreshToken: parsed.refreshToken }),
            ...(refreshExpiresAt === undefined ? {} : { refreshExpiresAt }),
            ...(parsed.grantId === undefined ? {} : { grantId: parsed.grantId }),
            generation: 1,
        };
        // Persist-before-swap: a failed write leaves the in-memory flow untouched
        // so a crash or I/O error can never split memory from disk.
        if (!this.#safeSaveStorage(record))
            throw new PairingError(STORAGE_UNAVAILABLE, 500);
        const earlyExpiryMs = parsed.refreshToken === undefined ? 0 : this.#earlyExpiryFor(parsed.expiresIn * 1000);
        flow.state = 'ready';
        flow.token = parsed.accessToken;
        flow.refreshToken = parsed.refreshToken;
        flow.refreshExpiresAt = refreshExpiresAt;
        flow.grantId = parsed.grantId;
        flow.generation = 1;
        flow.deadline = deadline;
        flow.earlyExpiryMs = earlyExpiryMs;
        flow.renewAt = deadline - earlyExpiryMs;
        flow.holdStorage = false;
        this.#forceRefreshPending = false;
        this.#resetBackoff();
        this.#armTimer(flow);
        this.#scheduleNextCycle();
    }
    async start(input) {
        if (this.#disposed)
            throw new PairingError('canceled');
        const gateway = parsePairingGateway(input.gateway);
        const previous = this.#flow;
        if (previous?.state === 'pending') {
            void this.cancel({ onlyIfPending: true }).catch(() => { });
        }
        else if (previous !== undefined) {
            this.#clearTimer(previous);
            previous.abort.abort();
        }
        this.#forceRefreshPending = false;
        this.#resetBackoff();
        const flow = {
            gateway,
            abort: new AbortController(),
            deadline: 0,
            state: 'pending',
            generation: 0,
            earlyExpiryMs: 0,
            renewAt: 0,
        };
        this.#flow = flow;
        this.#setDeadline(flow, FLOW_TIMEOUT_MS);
        const base = { client_id: CLIENT_ID, scope: 'networks:read networks:write devices:join', device_name: input.deviceName.trim().slice(0, 80) || 'Zen Remote' };
        try {
            if (input.mode === 'device') {
                const result = await this.#request(gateway, '/device', 'POST', base, undefined, flow.abort.signal);
                if (typeof result?.device_code !== 'string' || !OPAQUE.test(result.device_code) || typeof result.user_code !== 'string' ||
                    !/^[A-Z0-9]{4}-[A-Z0-9]{4}$/.test(result.user_code) || result.verification_uri !== '/pairing-authorization' ||
                    typeof result.interval !== 'number' || !Number.isInteger(result.interval) || result.interval < 5 || result.interval > 60) {
                    throw new PairingError('invalid-device-response', 502);
                }
                if (flow.abort.signal.aborted)
                    throw new PairingError('canceled');
                flow.deviceCode = result.device_code;
                void this.#pollDevice(flow, result.device_code, result.interval);
                return { authorizationUrl: new URL(result.verification_uri, gateway).href, userCode: result.user_code, expiresAt: flow.deadline };
            }
            const verifier = randomBytes(32).toString('base64url');
            const state = randomBytes(32).toString('base64url');
            let authority = '';
            const listener = createServer((req, res) => {
                const callback = callbackUrl(req.url ?? '/', authority);
                const validHost = req.method === 'GET' && req.headers.host === authority && callback?.host === authority && callback.pathname === CALLBACK_PATH;
                const params = callback?.searchParams;
                const error = params?.get('error') ?? null;
                const code = params?.get('code') ?? null;
                const validCode = code !== null && OPAQUE.test(code) && params?.getAll('code').length === 1 && error === null;
                const validDenial = error === 'access_denied' && params?.getAll('error').length === 1 && code === null;
                const valid = validHost && params?.getAll('state').length === 1 && equal(params.get('state') ?? '', state) &&
                    (validCode || validDenial) && listener.listening && flow.requestId !== undefined;
                res.writeHead(valid ? 200 : 400, {
                    'cache-control': 'no-store', 'content-type': 'text/plain; charset=utf-8', 'x-content-type-options': 'nosniff',
                    'content-security-policy': "default-src 'none'; frame-ancestors 'none'", 'referrer-policy': 'no-referrer', connection: 'close',
                });
                res.end(valid ? 'Return to Zen Remote to continue. 请返回 Zen Remote 继续。' : 'Invalid authorization callback.');
                if (valid) {
                    listener.close();
                    if (!validCode)
                        this.#fail(flow, new PairingError('access_denied'));
                    else
                        void this.#exchange(flow, { grant_type: 'authorization_code', code, code_verifier: verifier, redirect_uri: `http://${authority}${CALLBACK_PATH}` });
                }
            });
            listener.requestTimeout = 5000;
            listener.headersTimeout = 5000;
            listener.maxConnections = 8;
            const stopped = () => { listener.close(); listener.closeAllConnections(); };
            flow.abort.signal.addEventListener('abort', stopped, { once: true });
            await new Promise((resolve, reject) => {
                listener.once('error', reject);
                listener.listen(0, '127.0.0.1', resolve);
            });
            if (flow.abort.signal.aborted) {
                stopped();
                throw new PairingError('canceled');
            }
            authority = `127.0.0.1:${listener.address().port}`;
            const redirectUri = `http://${authority}${CALLBACK_PATH}`;
            const result = await this.#request(gateway, '/browser', 'POST', {
                ...base, redirect_uri: redirectUri, state, code_challenge_method: 'S256',
                code_challenge: createHash('sha256').update(verifier).digest('base64url'),
            }, undefined, flow.abort.signal);
            if (typeof result?.request_id !== 'string' || !OPAQUE.test(result.request_id) ||
                result.authorization_uri !== `/pairing-authorization#${result.request_id}`)
                throw new PairingError('invalid-authorization-response', 502);
            if (flow.abort.signal.aborted)
                throw new PairingError('canceled');
            flow.requestId = result.request_id;
            return { authorizationUrl: new URL(result.authorization_uri, gateway).href, expiresAt: flow.deadline };
        }
        catch (error) {
            this.#fail(flow, error);
            throw error;
        }
    }
    #fail(flow, error) {
        if (flow.abort.signal.aborted || this.#flow !== flow)
            return;
        flow.state = error instanceof PairingError && error.code === 'access_denied' ? 'denied' :
            error instanceof PairingError && error.code === 'expired_token' ? 'expired' : 'failed';
        flow.holdStorage = true;
        this.#clearTimer(flow);
        flow.abort.abort();
    }
    async #exchange(flow, grant) {
        try {
            this.#tokenReady(flow, await this.#request(flow.gateway, '/token', 'POST', {
                client_id: CLIENT_ID, persistent: true, refresh: true, ...grant,
            }, undefined, flow.abort.signal));
        }
        catch (error) {
            this.#fail(flow, error);
        }
    }
    async #pollDevice(flow, code, interval) {
        try {
            while (!flow.abort.signal.aborted) {
                await waitForDevicePoll(interval * 1000, flow.abort.signal);
                try {
                    this.#tokenReady(flow, await this.#request(flow.gateway, '/token', 'POST', {
                        client_id: CLIENT_ID, persistent: true, refresh: true, grant_type: DEVICE_GRANT, device_code: code,
                    }, undefined, flow.abort.signal));
                    return;
                }
                catch (error) {
                    if (error instanceof PairingError && error.code === 'authorization_pending')
                        continue;
                    if (error instanceof PairingError && error.code === 'slow_down') {
                        interval += 5;
                        continue;
                    }
                    if (error instanceof PairingError && error.code === 'gateway-unavailable') {
                        interval = Math.min(interval * 2, 60);
                        continue;
                    }
                    throw error;
                }
            }
        }
        catch (error) {
            this.#fail(flow, error);
        }
    }
    #refreshUsable(flow) {
        if (flow.refreshToken === undefined || !OPAQUE.test(flow.refreshToken))
            return false;
        return flow.refreshExpiresAt === undefined || flow.refreshExpiresAt > this.#now();
    }
    #needsRefresh(flow) {
        if (flow.state !== 'ready' || flow.token === undefined)
            return false;
        const now = this.#now();
        return now >= flow.renewAt || now >= flow.deadline;
    }
    #isTerminalRefreshError(error) {
        return error instanceof PairingError
            && TERMINAL_REFRESH_ERRORS.has(error.code)
            && (error.status === 400 || error.status === 401);
    }
    #isAuthRejection(error) {
        return error instanceof PairingError && (error.status === 401 || error.code === 'invalid_token' || error.code === 'expired_token');
    }
    #expireFlow(flow, state, clearStorage) {
        const snapshot = this.#snapshotOfFlow(flow);
        if (this.#flow === flow) {
            this.#clearTimer(flow);
            flow.state = state;
            flow.token = undefined;
            flow.refreshToken = undefined;
            flow.refreshExpiresAt = undefined;
            flow.grantId = undefined;
            this.#forceRefreshPending = false;
        }
        if (clearStorage)
            this.#clearStorageIfMatchesSnapshot(snapshot);
        if (this.#flow === flow) {
            this.#clearRenewTimer();
            this.#resetBackoff();
        }
    }
    #clearRenewTimer() {
        if (this.#renewTimer !== undefined)
            clearTimeout(this.#renewTimer);
        this.#renewTimer = undefined;
    }
    #resetBackoff() {
        this.#backoffLevel = 0;
        this.#nextBackoffAt = undefined;
    }
    #stopBackoff() {
        this.#resetBackoff();
        this.#clearRenewTimer();
    }
    #armRenewTimer(delayMs) {
        this.#clearRenewTimer();
        if (!this.#backgroundActive || this.#disposed)
            return;
        const delay = Math.max(MIN_RENEW_DELAY_MS, Math.min(MAX_TIMEOUT_MS, delayMs));
        const timer = setTimeout(() => {
            if (this.#disposed)
                return;
            if (this.#renewTimer !== timer)
                return;
            this.#renewTimer = undefined;
            void this.#runBackgroundCycle();
        }, delay);
        unrefTimer(timer);
        this.#renewTimer = timer;
    }
    #scheduleNextCycle() {
        if (!this.#backgroundActive || this.#disposed) {
            this.#clearRenewTimer();
            return;
        }
        const flow = this.#flow;
        if (flow?.state !== 'ready' || flow.token === undefined || !this.#refreshUsable(flow)) {
            this.#clearRenewTimer();
            return;
        }
        const now = this.#now();
        if (this.#nextBackoffAt !== undefined) {
            if (now < this.#nextBackoffAt) {
                this.#armRenewTimer(this.#nextBackoffAt - now);
                return;
            }
            if (!this.#needsRefresh(flow) && !this.#forceRefreshPending) {
                this.#resetBackoff();
            }
            else {
                this.#armRenewTimer(MIN_RENEW_DELAY_MS);
                return;
            }
        }
        if (this.#needsRefresh(flow) || this.#forceRefreshPending) {
            this.#armRenewTimer(MIN_RENEW_DELAY_MS);
            return;
        }
        this.#armRenewTimer(Math.max(MIN_RENEW_DELAY_MS, flow.renewAt - now));
    }
    #scheduleBackoff() {
        if (!this.#backgroundActive || this.#disposed)
            return;
        const base = this.#backoffMs[Math.min(this.#backoffLevel, Math.max(0, this.#backoffMs.length - 1))] ?? 15_000;
        this.#backoffLevel += 1;
        const jitterCap = Math.min(5_000, Math.floor(base * 0.2));
        const jitter = jitterCap > 0 ? Math.floor(this.#random() * (jitterCap + 1)) : 0;
        const delay = Math.max(1_000, base - jitter);
        this.#nextBackoffAt = this.#now() + delay;
        this.#armRenewTimer(delay);
    }
    async #runBackgroundCycle() {
        if (!this.#backgroundActive || this.#disposed)
            return;
        if (this.#cycleRunning) {
            this.#cycleQueued = true;
            return;
        }
        this.#cycleRunning = true;
        try {
            do {
                this.#cycleQueued = false;
                if (this.#disposed || !this.#backgroundActive)
                    break;
                this.#syncFromStorage();
                if (this.#disposed)
                    break;
                const flow = this.#flow;
                if (flow?.state !== 'ready' || flow.token === undefined) {
                    this.#clearRenewTimer();
                    break;
                }
                if (!this.#refreshUsable(flow)) {
                    const now = this.#now();
                    if ((flow.refreshExpiresAt !== undefined && flow.refreshExpiresAt <= now) || flow.deadline <= now) {
                        this.#expireFlow(flow, 'expired', true);
                    }
                    this.#clearRenewTimer();
                    break;
                }
                const now = this.#now();
                if (this.#nextBackoffAt !== undefined) {
                    if (now < this.#nextBackoffAt) {
                        this.#armRenewTimer(this.#nextBackoffAt - now);
                        break;
                    }
                    if (!this.#needsRefresh(flow) && !this.#forceRefreshPending) {
                        this.#resetBackoff();
                    }
                    else {
                        // Cooldown elapsed: attempt the retry now; a failure escalates
                        // to the next backoff step instead of re-arming the same 0ms slot.
                        this.#nextBackoffAt = undefined;
                    }
                }
                if (this.#needsRefresh(flow) || this.#forceRefreshPending) {
                    const recent = this.#recentRefreshTimes.filter((at) => now - at < 60_000);
                    this.#recentRefreshTimes = recent;
                    if (recent.length >= MAX_BACKGROUND_REFRESH_PER_MINUTE) {
                        const oldest = recent[0] ?? now;
                        this.#armRenewTimer(Math.max(MIN_RENEW_DELAY_MS, oldest + 60_000 - now));
                        break;
                    }
                    const force = this.#forceRefreshPending;
                    try {
                        await this.#refreshFlow(flow, { staleAccessToken: flow.token, force });
                    }
                    catch {
                        // #doRefresh already transitioned terminal errors and armed backoff.
                    }
                    if (this.#disposed)
                        break;
                }
                this.#scheduleNextCycle();
            } while (this.#cycleQueued && this.#backgroundActive && !this.#disposed);
        }
        finally {
            this.#cycleRunning = false;
        }
    }
    #onHeartbeat() {
        if (!this.#backgroundActive || this.#disposed)
            return;
        const now = this.#now();
        const jump = now - this.#lastHeartbeatAt;
        this.#lastHeartbeatAt = now;
        this.#syncFromStorage();
        if (this.#disposed)
            return;
        const clockJumped = jump > this.#heartbeatMs * 2;
        if (clockJumped)
            this.#clearRenewTimer();
        const flow = this.#flow;
        if (clockJumped) {
            void this.#runBackgroundCycle();
            return;
        }
        if (flow?.state === 'ready' && flow.token !== undefined && this.#refreshUsable(flow)) {
            if (this.#nextBackoffAt !== undefined) {
                if (now >= this.#nextBackoffAt) {
                    void this.#runBackgroundCycle();
                    return;
                }
                if (this.#renewTimer === undefined)
                    this.#scheduleNextCycle();
                return;
            }
            if (this.#needsRefresh(flow) || this.#forceRefreshPending) {
                void this.#runBackgroundCycle();
                return;
            }
            if (this.#renewTimer === undefined)
                this.#scheduleNextCycle();
        }
        else {
            this.#clearRenewTimer();
        }
    }
    startBackgroundRenewal() {
        if (this.#disposed || this.#backgroundActive)
            return;
        this.#backgroundActive = true;
        this.#lastHeartbeatAt = this.#now();
        const heartbeat = setInterval(() => { this.#onHeartbeat(); }, this.#heartbeatMs);
        unrefTimer(heartbeat);
        this.#heartbeatTimer = heartbeat;
        this.#syncFromStorage();
        void this.#runBackgroundCycle();
    }
    dispose() {
        this.#disposed = true;
        this.#backgroundActive = false;
        if (this.#heartbeatTimer !== undefined)
            clearInterval(this.#heartbeatTimer);
        this.#heartbeatTimer = undefined;
        this.#clearRenewTimer();
        this.#resetBackoff();
        this.#forceRefreshPending = false;
        const flow = this.#flow;
        this.#flow = undefined;
        if (flow !== undefined) {
            this.#clearTimer(flow);
            flow.abort.abort();
        }
        this.#refreshInFlight = undefined;
    }
    async #doRefresh(request) {
        const { flow } = request;
        try {
            if (this.#disposed)
                throw new PairingError('canceled');
            this.#recentRefreshTimes.push(this.#now());
            if (this.#recentRefreshTimes.length > 64)
                this.#recentRefreshTimes.shift();
            const result = await this.#request(flow.gateway, '/token', 'POST', {
                client_id: CLIENT_ID,
                grant_type: 'refresh_token',
                refresh_token: request.refreshToken,
            }, undefined, flow.abort.signal);
            if (this.#disposed || this.#flow !== flow || flow.state !== 'ready' || flow.abort.signal.aborted) {
                throw new PairingError('canceled');
            }
            const parsed = this.#parseTokenResult(result);
            const now = this.#now();
            const expiresAt = now + parsed.expiresIn * 1000;
            const nextRefreshToken = parsed.refreshToken ?? request.refreshToken;
            const nextRefreshExpiresAt = parsed.refreshExpiresIn !== undefined
                ? now + parsed.refreshExpiresIn * 1000
                : flow.refreshExpiresAt;
            const nextGrantId = parsed.grantId ?? flow.grantId;
            if (flow.grantId !== undefined && parsed.grantId !== undefined && parsed.grantId !== flow.grantId) {
                throw new PairingError('invalid-token-response', 502);
            }
            if (this.storage !== undefined) {
                const loaded = this.#safeLoadStorage();
                if (!loaded.ok)
                    throw new PairingError(STORAGE_UNAVAILABLE, 500);
                const currentRecord = loaded.record;
                if (currentRecord === undefined) {
                    this.#syncFromStorage();
                    throw new PairingError('canceled');
                }
                if (!this.#snapshotMatchesRecord(request.base, currentRecord)) {
                    // Another writer already persisted a newer generation (or the
                    // account changed): adopt storage and never overwrite it with our
                    // stale rotation result.
                    this.#syncFromStorage();
                    return;
                }
            }
            const generation = request.generation + 1;
            const record = {
                gateway: flow.gateway.origin,
                token: parsed.accessToken,
                expiresAt,
                refreshToken: nextRefreshToken,
                ...(nextRefreshExpiresAt === undefined ? {} : { refreshExpiresAt: nextRefreshExpiresAt }),
                ...(nextGrantId === undefined ? {} : { grantId: nextGrantId }),
                generation,
            };
            // Persist-before-swap: only after the atomic save succeeds may the
            // in-memory flow move to the new credentials.
            if (!this.#safeSaveStorage(record))
                throw new PairingError(STORAGE_UNAVAILABLE, 500);
            if (this.#disposed)
                throw new PairingError('canceled');
            flow.token = parsed.accessToken;
            flow.deadline = expiresAt;
            flow.refreshToken = nextRefreshToken;
            flow.refreshExpiresAt = nextRefreshExpiresAt;
            flow.grantId = nextGrantId;
            flow.generation = generation;
            flow.earlyExpiryMs = this.#earlyExpiryFor(parsed.expiresIn * 1000);
            flow.renewAt = expiresAt - flow.earlyExpiryMs;
            flow.holdStorage = false;
            this.#forceRefreshPending = false;
            this.#resetBackoff();
            this.#armTimer(flow);
            this.#scheduleNextCycle();
        }
        catch (error) {
            if (this.#disposed || flow.state !== 'ready' || this.#flow !== flow || flow.abort.signal.aborted) {
                throw error instanceof PairingError ? error : new PairingError('canceled');
            }
            if (this.#isTerminalRefreshError(error)) {
                if (this.storage !== undefined) {
                    const loaded = this.#safeLoadStorage();
                    if (loaded.ok && loaded.record !== undefined) {
                        if (!this.#snapshotMatchesRecord(request.base, loaded.record)) {
                            this.#syncFromStorage();
                            return;
                        }
                    }
                }
                this.#expireFlow(flow, 'expired', true);
                this.#stopBackoff();
                this.#forceRefreshPending = false;
                throw error;
            }
            if (error instanceof PairingError && error.code === 'canceled')
                throw error;
            const shouldRetry = this.#backgroundActive && !this.#disposed;
            if (!shouldRetry)
                this.#forceRefreshPending = false;
            else if (request.force)
                this.#forceRefreshPending = true;
            if (shouldRetry)
                this.#scheduleBackoff();
            throw error instanceof PairingError ? error : new PairingError('gateway-unavailable', 502);
        }
    }
    async #refreshFlow(flow, options) {
        if (this.#disposed)
            throw new PairingError('canceled');
        this.#syncFromStorage();
        if (this.#disposed)
            throw new PairingError('canceled');
        let current = this.#flow;
        if (current === undefined)
            throw new PairingError('not-authorized', 401);
        if (current.state === 'ready' && current.token !== undefined && current.token !== options.staleAccessToken) {
            // Another caller already rotated while this caller was waiting on the
            // stale access token; reuse the newer in-memory/disk token, do not refresh.
            if (options.force)
                this.#forceRefreshPending = false;
            return;
        }
        if (current !== flow) {
            if (current.state === 'ready' && current.token !== undefined && current.token !== options.staleAccessToken) {
                if (options.force)
                    this.#forceRefreshPending = false;
                return;
            }
            if (current.state === 'ready' && current.token !== undefined && !options.force && !this.#needsRefresh(current)) {
                if (options.force)
                    this.#forceRefreshPending = false;
                return;
            }
            if (current.state !== 'ready' || current.token === undefined) {
                throw new PairingError(current.state === 'expired' ? 'expired_token' : 'not-authorized', current.state === 'expired' ? 401 : 401);
            }
            flow = current;
        }
        if (flow.state !== 'ready' || flow.token === undefined)
            throw new PairingError('not-authorized', 401);
        if (this.#refreshInFlight !== undefined) {
            const inFlight = this.#refreshInFlight;
            await inFlight.promise;
            if (this.#disposed)
                throw new PairingError('canceled');
            this.#syncFromStorage();
            const latest = this.#flow;
            if (latest?.state === 'ready' && latest.token !== undefined) {
                if (options.force)
                    this.#forceRefreshPending = false;
                return;
            }
            if (latest?.state === 'expired')
                throw new PairingError('expired_token', 401);
            throw new PairingError('not-authorized', 401);
        }
        if (!this.#refreshUsable(flow)) {
            if (flow.refreshExpiresAt !== undefined && flow.refreshExpiresAt <= this.#now()) {
                this.#expireFlow(flow, 'expired', true);
                throw new PairingError('expired_token', 400);
            }
            throw new PairingError('not-authorized', 401);
        }
        if (!options.force && !this.#needsRefresh(flow))
            return;
        const request = {
            flow,
            accessToken: flow.token,
            refreshToken: flow.refreshToken,
            generation: flow.generation,
            force: options.force,
            base: this.#snapshotOfFlow(flow),
            promise: Promise.resolve(),
        };
        const promise = Promise.resolve().then(() => this.#doRefresh(request));
        request.promise = promise;
        this.#refreshInFlight = request;
        try {
            await promise;
        }
        finally {
            if (this.#refreshInFlight === request)
                this.#refreshInFlight = undefined;
        }
    }
    status(options) {
        if (options?.refresh === true)
            return this.ensureReady(options.respectBackoff === true ? { respectBackoff: true } : {});
        this.#syncFromStorage();
        return this.#snapshot();
    }
    async ensureReady(options = {}) {
        if (this.#disposed)
            return this.#snapshot();
        this.#syncFromStorage();
        if (this.#disposed)
            return this.#snapshot();
        let flow = this.#flow;
        if (flow?.state === 'ready') {
            const now = this.#now();
            if (flow.refreshToken !== undefined && flow.refreshExpiresAt !== undefined && flow.refreshExpiresAt <= now) {
                this.#expireFlow(flow, 'expired', true);
                flow = this.#flow;
            }
            else if (flow.refreshToken === undefined && flow.deadline <= now) {
                this.#expireFlow(flow, 'expired', true);
                flow = this.#flow;
            }
        }
        if (flow?.state === 'ready' && flow.token !== undefined && this.#refreshUsable(flow) && this.#needsRefresh(flow)) {
            const now = this.#now();
            const coolingDown = options.respectBackoff === true && this.#nextBackoffAt !== undefined && now < this.#nextBackoffAt;
            if (!coolingDown) {
                try {
                    await this.#refreshFlow(flow, { staleAccessToken: flow.token, force: false });
                }
                catch { /* state carries the outcome */ }
            }
        }
        if (this.#disposed)
            return this.#snapshot();
        this.#syncFromStorage();
        return this.#snapshot();
    }
    #snapshot() {
        return {
            state: this.#flow?.state ?? (this.#detachedCanceled ? 'canceled' : 'idle'),
            expiresAt: this.#flow?.deadline ?? null,
        };
    }
    /** Last storage I/O failure observed by safe load/save/clear wrappers. */
    get storageError() {
        return this.#storageError;
    }
    /** Drop the in-memory flow without revoking or clearing the stored token.
     * A caller that observes a changed stored record calls this so the next
     * request reloads the current gateway/token instead of reusing a ready
     * flow bound to the previous account. */
    reset() {
        if (this.#disposed)
            return;
        const flow = this.#flow;
        this.#flow = undefined;
        this.#refreshInFlight = undefined;
        if (flow !== undefined) {
            this.#clearTimer(flow);
            flow.abort.abort();
        }
        this.#clearRenewTimer();
        this.#resetBackoff();
        this.#forceRefreshPending = false;
        this.#suppressUnknownClearFailure = false;
        this.#detachedCanceled = false;
    }
    async #prepareRequestAuth(options) {
        if (this.#disposed)
            throw new PairingError('canceled');
        this.#syncFromStorage();
        if (this.#disposed)
            throw new PairingError('canceled');
        const flow = this.#flow;
        if (flow?.state !== 'ready' || flow.token === undefined)
            return;
        const now = this.#now();
        if (flow.refreshToken === undefined && flow.deadline <= now) {
            this.#expireFlow(flow, 'expired', true);
            return;
        }
        if (!this.#needsRefresh(flow))
            return;
        const coolingDown = options?.respectBackoff === true && this.#nextBackoffAt !== undefined && now < this.#nextBackoffAt;
        if (coolingDown) {
            if (flow.deadline <= now)
                throw new PairingError('temporarily_unavailable', 429);
            // Access token still valid (early window): serve without hammering /token.
            return;
        }
        if (this.#refreshUsable(flow)) {
            await this.#refreshFlow(flow, { staleAccessToken: flow.token, force: false });
            return;
        }
        if (flow.deadline <= now) {
            this.#expireFlow(flow, 'expired', true);
            throw new PairingError('expired_token', 401);
        }
    }
    #makeAuthorizationAnchor(flow) {
        const grantId = validGrantId(flow.grantId);
        const refreshToken = validRefreshToken(flow.refreshToken);
        return {
            flow,
            origin: flow.gateway.origin,
            ...(grantId === undefined ? {} : { grantId }),
            ...(refreshToken === undefined ? {} : { refreshToken }),
            token: flow.token,
        };
    }
    #sameAuthorizationFamily(anchor, current) {
        if (current.gateway.origin !== anchor.origin)
            return false;
        const currentGrant = validGrantId(current.grantId);
        if (anchor.grantId !== undefined)
            return currentGrant === anchor.grantId;
        if (current === anchor.flow)
            return true;
        if (current.token === anchor.token)
            return true;
        return anchor.refreshToken !== undefined && validRefreshToken(current.refreshToken) === anchor.refreshToken;
    }
    async #authenticated(path, method, body, options) {
        if (this.#disposed)
            throw new PairingError('canceled');
        this.#syncFromStorage();
        if (this.#disposed)
            throw new PairingError('canceled');
        const initialFlow = this.#flow;
        if (initialFlow?.state !== 'ready' || initialFlow.token === undefined)
            throw new PairingError('not-authorized', 401);
        const anchor = this.#makeAuthorizationAnchor(initialFlow);
        await this.#prepareRequestAuth(options);
        if (this.#disposed)
            throw new PairingError('canceled');
        this.#syncFromStorage();
        const flow = this.#flow;
        if (flow?.state !== 'ready' || flow.token === undefined)
            throw new PairingError('not-authorized', 401);
        if (!this.#sameAuthorizationFamily(anchor, flow))
            throw new PairingError('not-authorized', 401);
        const usedToken = flow.token;
        const requestGateway = flow.gateway;
        try {
            const data = await this.#request(requestGateway, path, method, body, usedToken, flow.abort.signal);
            return { data, gateway: requestGateway };
        }
        catch (error) {
            if (!this.#isAuthRejection(error))
                throw error;
            this.#syncFromStorage();
            const current = this.#flow;
            if (current?.state !== 'ready' || current.token === undefined)
                throw error;
            if (!this.#sameAuthorizationFamily(anchor, current))
                throw error;
            if (current.token === usedToken) {
                const coolingDown = options?.respectBackoff === true && this.#nextBackoffAt !== undefined && this.#now() < this.#nextBackoffAt;
                if (!this.#refreshUsable(current)) {
                    if (!coolingDown) {
                        const state = error instanceof PairingError && error.code === 'expired_token' ? 'expired' : 'failed';
                        this.#expireFlow(current, state, true);
                    }
                    throw error;
                }
                if (coolingDown)
                    throw new PairingError('temporarily_unavailable', 429);
                await this.#refreshFlow(current, { staleAccessToken: usedToken, force: true });
            }
            const latest = this.#flow;
            if (latest?.state !== 'ready' || latest.token === undefined)
                throw new PairingError('not-authorized', 401);
            if (!this.#sameAuthorizationFamily(anchor, latest))
                throw error;
            const data = await this.#request(latest.gateway, path, method, body, latest.token, latest.abort.signal);
            return { data, gateway: latest.gateway };
        }
    }
    async networks(options) {
        const { data: result } = await this.#authenticated('/networks', 'GET', undefined, options);
        if (!Array.isArray(result))
            throw new PairingError('invalid-network-response', 502);
        return result.map((item) => this.#network(item));
    }
    async profile(options) {
        const { data } = await this.#authenticated('/profile', 'GET', undefined, options);
        if (typeof data?.email !== 'string')
            throw new PairingError('invalid-profile-response', 502);
        return { email: data.email };
    }
    async relays(networkId, options) {
        if (!/^[0-9a-f]{16}$/.test(networkId))
            throw new PairingError('invalid-device-or-network');
        const { data } = await this.#authenticated(`/networks/${networkId}/relays`, 'GET', undefined, options);
        if (!Array.isArray(data))
            throw new PairingError('invalid-relays-response', 502);
        return data.slice(0, 32);
    }
    #network(item) {
        const network = item;
        if (typeof network?.id !== 'string' || !/^[0-9a-f]{16}$/.test(network.id) || typeof network.name !== 'string' ||
            (network.admissionMode !== 'key' && network.admissionMode !== 'manual' && network.admissionMode !== 'both')) {
            throw new PairingError('invalid-network-response', 502);
        }
        return {
            id: network.id,
            name: network.name,
            admissionMode: network.admissionMode,
            ...(network.frozen === true ? { frozen: true } : {}),
        };
    }
    async create(name, admissionMode) {
        return this.#network((await this.#authenticated('/networks', 'POST', { name, admissionMode })).data);
    }
    async rename(networkId, name) {
        if (!/^[0-9a-f]{16}$/.test(networkId))
            throw new PairingError('invalid-device-or-network');
        return this.#network((await this.#authenticated(`/networks/${networkId}`, 'PATCH', { name })).data);
    }
    async permit(networkId, publicKey) {
        if (!/^[0-9a-f]{16}$/.test(networkId) || !/^[0-9a-f]{64}$/.test(publicKey))
            throw new PairingError('invalid-device-or-network');
        const { data: result, gateway } = await this.#authenticated(`/networks/${networkId}/permit`, 'POST', { public_key: publicKey });
        if (typeof result?.permit !== 'string' || !OPAQUE.test(result.permit)) {
            throw new PairingError('invalid-permit', 502);
        }
        return { gateway, permit: result.permit };
    }
    async #revokeRecord(record) {
        let gateway;
        try {
            gateway = parsePairingGateway(record.gateway);
        }
        catch {
            return;
        }
        const refresh = validRefreshToken(record.refreshToken);
        const token = typeof record.token === 'string' && OPAQUE.test(record.token) ? record.token : undefined;
        if (token === undefined && refresh === undefined)
            return;
        const body = refresh === undefined ? {} : { refresh_token: refresh, token_type_hint: 'refresh_token' };
        await this.#request(gateway, '/revoke', 'POST', body, token).catch(() => { });
    }
    async cancel(options = {}) {
        const onlyIfPending = options.onlyIfPending === true;
        const pendingFlow = this.#flow;
        if (onlyIfPending && (pendingFlow === undefined || pendingFlow.state !== 'pending'))
            return;
        if (pendingFlow?.state === 'pending') {
            const loaded = this.#safeLoadStorage();
            const stored = loaded.ok ? loaded.record : undefined;
            const requestId = pendingFlow.requestId;
            const deviceCode = pendingFlow.deviceCode;
            let clearFailed = false;
            this.#clearTimer(pendingFlow);
            pendingFlow.abort.abort();
            this.#clearRenewTimer();
            this.#resetBackoff();
            this.#forceRefreshPending = false;
            if (onlyIfPending) {
                // Cleanup of a transient handshake must preserve any existing stored
                // session; drop the ephemeral pending flow so status can rehydrate it.
                if (stored !== undefined)
                    this.#flow = undefined;
                else
                    pendingFlow.state = 'canceled';
            }
            else {
                // Explicit logout during a new handshake revokes the old family too.
                if (!this.#safeClearStorage()) {
                    clearFailed = true;
                    this.#noteCancelClearFailure(loaded.ok, stored);
                }
                pendingFlow.state = 'canceled';
                pendingFlow.token = undefined;
                pendingFlow.holdStorage = false;
                if (clearFailed)
                    this.#detachedCanceled = true;
            }
            if (requestId !== undefined || deviceCode !== undefined) {
                await this.#request(pendingFlow.gateway, '/cancel', 'POST', {
                    request_id: requestId, device_code: deviceCode,
                }).catch(() => { });
            }
            if (!onlyIfPending && stored !== undefined)
                await this.#revokeRecord(stored);
            if (clearFailed)
                throw new PairingError('storage-clear-failed', 500);
            return;
        }
        const loaded = this.#safeLoadStorage();
        const stored = loaded.ok ? loaded.record : undefined;
        const flow = this.#flow;
        let clearFailed = false;
        if (!this.#safeClearStorage()) {
            clearFailed = true;
            this.#noteCancelClearFailure(loaded.ok, stored);
        }
        this.#clearRenewTimer();
        this.#resetBackoff();
        this.#forceRefreshPending = false;
        if (flow === undefined) {
            if (clearFailed)
                this.#detachedCanceled = true;
            if (stored !== undefined)
                await this.#revokeRecord(stored);
            if (clearFailed)
                throw new PairingError('storage-clear-failed', 500);
            return;
        }
        const token = flow.token;
        const refreshToken = validRefreshToken(flow.refreshToken);
        const gateway = flow.gateway;
        flow.state = 'canceled';
        flow.token = undefined;
        flow.refreshToken = undefined;
        flow.refreshExpiresAt = undefined;
        flow.holdStorage = false;
        flow.abort.abort();
        this.#clearTimer(flow);
        const body = refreshToken === undefined ? {} : { refresh_token: refreshToken, token_type_hint: 'refresh_token' };
        if (token !== undefined)
            await this.#request(gateway, '/revoke', 'POST', body, token).catch(() => { });
        else if (refreshToken !== undefined)
            await this.#request(gateway, '/revoke', 'POST', body).catch(() => { });
        if (stored !== undefined) {
            const same = stored.gateway === gateway.origin
                && stored.token === token
                && validRefreshToken(stored.refreshToken) === refreshToken;
            if (!same)
                await this.#revokeRecord(stored);
        }
        if (clearFailed) {
            this.#detachedCanceled = true;
            throw new PairingError('storage-clear-failed', 500);
        }
    }
}
//# sourceMappingURL=pairing-oauth.js.map