import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { createServer } from 'node:http';
const CLIENT_ID = 'zen-remote-pairing';
const CALLBACK_PATH = '/oauth/callback';
const REQUEST_PATH = '/api/v1/oauth';
const DEVICE_GRANT = 'urn:ietf:params:oauth:grant-type:device_code';
const FLOW_TIMEOUT_MS = 10 * 60_000;
const MAX_TOKEN_TTL_SEC = 90 * 24 * 60 * 60;
const MAX_TIMEOUT_MS = 2_147_483_647;
const OPAQUE = /^[A-Za-z0-9_-]{43}$/;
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
        timer.unref();
        signal.addEventListener('abort', onAbort, { once: true });
    });
}
export class PairingOAuthClient {
    fetchImpl;
    storage;
    #flow;
    constructor(fetchImpl = fetch, storage) {
        this.fetchImpl = fetchImpl;
        this.storage = storage;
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
        const remaining = flow.deadline - Date.now();
        if (remaining <= 0) {
            flow.state = 'expired';
            flow.token = undefined;
            flow.abort.abort();
            this.storage?.clear();
            return;
        }
        flow.timer = setTimeout(() => {
            if (this.#flow !== flow || flow.abort.signal.aborted)
                return;
            this.#armTimer(flow);
        }, Math.min(MAX_TIMEOUT_MS, remaining));
        flow.timer.unref();
    }
    #setDeadline(flow, durationMs) {
        flow.deadline = Date.now() + durationMs;
        this.#armTimer(flow);
    }
    #syncFromStorage() {
        if (this.#flow?.state === 'ready' && Date.now() >= this.#flow.deadline) {
            this.#flow.state = 'expired';
            this.#flow.token = undefined;
            this.#clearTimer(this.#flow);
            this.storage?.clear();
            return;
        }
        if (this.#flow !== undefined && (this.#flow.state === 'pending' || this.#flow.state === 'ready'))
            return;
        const record = this.storage?.load();
        if (record === undefined)
            return;
        if (record.expiresAt <= Date.now() || !OPAQUE.test(record.token)) {
            this.storage?.clear();
            return;
        }
        let gateway;
        try {
            gateway = parsePairingGateway(record.gateway);
        }
        catch {
            this.storage?.clear();
            return;
        }
        const flow = {
            gateway,
            abort: new AbortController(),
            deadline: record.expiresAt,
            state: 'ready',
            token: record.token,
        };
        this.#flow = flow;
        this.#armTimer(flow);
    }
    #tokenReady(flow, result) {
        if (flow.abort.signal.aborted || this.#flow !== flow)
            return;
        const token = result;
        if (typeof token?.access_token !== 'string' || !OPAQUE.test(token.access_token) ||
            typeof token.expires_in !== 'number' || !Number.isInteger(token.expires_in) || token.expires_in < 1 || token.expires_in > MAX_TOKEN_TTL_SEC) {
            throw new PairingError('invalid-token-response', 502);
        }
        flow.state = 'ready';
        flow.token = token.access_token;
        this.#setDeadline(flow, token.expires_in * 1000);
        this.storage?.save({ gateway: flow.gateway.origin, token: flow.token, expiresAt: flow.deadline });
    }
    async start(input) {
        const gateway = parsePairingGateway(input.gateway);
        void this.cancel();
        const flow = { gateway, abort: new AbortController(), deadline: 0, state: 'pending' };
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
        this.#clearTimer(flow);
        flow.abort.abort();
    }
    async #exchange(flow, grant) {
        try {
            this.#tokenReady(flow, await this.#request(flow.gateway, '/token', 'POST', { client_id: CLIENT_ID, persistent: true, ...grant }, undefined, flow.abort.signal));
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
                        client_id: CLIENT_ID, persistent: true, grant_type: DEVICE_GRANT, device_code: code,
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
    status() {
        this.#syncFromStorage();
        return { state: this.#flow?.state ?? 'idle', expiresAt: this.#flow?.deadline ?? null };
    }
    /** Drop the in-memory flow without revoking or clearing the stored token.
     * A caller that observes a changed stored record calls this so the next
     * request reloads the current gateway/token instead of reusing a ready
     * flow bound to the previous account. */
    reset() {
        const flow = this.#flow;
        this.#flow = undefined;
        if (flow !== undefined) {
            this.#clearTimer(flow);
            flow.abort.abort();
        }
    }
    async #authenticated(path, method, body) {
        this.#syncFromStorage();
        const flow = this.#flow;
        if (flow?.state !== 'ready' || flow.token === undefined)
            throw new PairingError('not-authorized', 401);
        try {
            return await this.#request(flow.gateway, path, method, body, flow.token, flow.abort.signal);
        }
        catch (error) {
            if (error instanceof PairingError && (error.status === 401 || error.code === 'invalid_token' || error.code === 'expired_token')) {
                if (this.#flow === flow) {
                    flow.state = error.code === 'expired_token' ? 'expired' : 'failed';
                    flow.token = undefined;
                    this.#clearTimer(flow);
                }
                this.storage?.clear();
            }
            throw error;
        }
    }
    async networks() {
        const result = await this.#authenticated('/networks', 'GET');
        if (!Array.isArray(result))
            throw new PairingError('invalid-network-response', 502);
        return result.map((item) => this.#network(item));
    }
    async profile() {
        const data = await this.#authenticated('/profile', 'GET');
        if (typeof data?.email !== 'string')
            throw new PairingError('invalid-profile-response', 502);
        return { email: data.email };
    }
    async relays(networkId) {
        if (!/^[0-9a-f]{16}$/.test(networkId))
            throw new PairingError('invalid-device-or-network');
        const data = await this.#authenticated(`/networks/${networkId}/relays`, 'GET');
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
        return this.#network(await this.#authenticated('/networks', 'POST', { name, admissionMode }));
    }
    async rename(networkId, name) {
        if (!/^[0-9a-f]{16}$/.test(networkId))
            throw new PairingError('invalid-device-or-network');
        return this.#network(await this.#authenticated(`/networks/${networkId}`, 'PATCH', { name }));
    }
    async permit(networkId, publicKey) {
        const flow = this.#flow;
        if (!/^[0-9a-f]{16}$/.test(networkId) || !/^[0-9a-f]{64}$/.test(publicKey))
            throw new PairingError('invalid-device-or-network');
        const result = await this.#authenticated(`/networks/${networkId}/permit`, 'POST', { public_key: publicKey });
        if (typeof result?.permit !== 'string' || !OPAQUE.test(result.permit) || flow === undefined || this.#flow !== flow || flow.abort.signal.aborted) {
            throw new PairingError('invalid-permit', 502);
        }
        return { gateway: flow.gateway, permit: result.permit };
    }
    async cancel(options = {}) {
        const flow = this.#flow;
        if (options.onlyIfPending === true && (flow === undefined || flow.state !== 'pending'))
            return;
        const stored = flow === undefined ? this.storage?.load() : undefined;
        this.storage?.clear();
        if (flow === undefined) {
            if (stored !== undefined && stored.expiresAt > Date.now() && OPAQUE.test(stored.token)) {
                try {
                    await this.#request(parsePairingGateway(stored.gateway), '/revoke', 'POST', {}, stored.token).catch(() => { });
                }
                catch { }
            }
            return;
        }
        const token = flow.token;
        flow.state = 'canceled';
        flow.token = undefined;
        flow.abort.abort();
        this.#clearTimer(flow);
        if (token !== undefined)
            await this.#request(flow.gateway, '/revoke', 'POST', {}, token).catch(() => { });
        else if (flow.requestId !== undefined || flow.deviceCode !== undefined)
            await this.#request(flow.gateway, '/cancel', 'POST', {
                request_id: flow.requestId, device_code: flow.deviceCode,
            }).catch(() => { });
    }
}
//# sourceMappingURL=pairing-oauth.js.map