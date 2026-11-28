import http from 'node:http';
import https from 'node:https';
import { ADAPTER_RESPONSE_HEADER_ALLOWLIST } from './plugin-adapter-core.js';
function extraAdapterHeadersOf(response) {
    const extra = {};
    for (const name of ADAPTER_RESPONSE_HEADER_ALLOWLIST) {
        const value = response.headers[name];
        if (typeof value === 'string' && value !== '')
            extra[name] = value;
    }
    return extra;
}
/** The one failure the relay maps onto 502 `loopback-auth`: the cookie
 * exchange could not run (no token URL on this host) or did not yield a
 * cookie (wrong token, a non-redirect answer, a network error). */
export class LoopbackAuthError extends Error {
    constructor(message) {
        super(message);
        this.name = 'LoopbackAuthError';
    }
}
function isLoopbackAuthError(error) {
    return error instanceof LoopbackAuthError;
}
/** One raw loopback request that never follows redirects and resolves with
 * the raw IncomingMessage (the caller drains or streams it). `body`, when
 * given, is pumped into the request verbatim (PB-9's write forwarding); a
 * body dying mid-flight destroys the request, which rejects the promise.
 * The loosened certificate verification (PB-3-fix) applies ONLY to a
 * literal `127.0.0.1` hostname — the plugin hop the wiring pins — never to
 * the token exchange when its URL names anything else. */
function rawRequest(target, method, pathWithQuery, headers, body, signal) {
    return new Promise((resolve, reject) => {
        const transport = target.protocol === 'https:' ? https : http;
        // The signal reaching request() tears the socket down on abort — the
        // sub-client's hang-up propagates here without extra wiring.
        const request = transport.request({
            protocol: target.protocol,
            hostname: target.hostname,
            port: target.port,
            method,
            path: pathWithQuery,
            headers,
            // 0.2.1 serves self-signed https; the dial is the literal loopback
            // address (see the module comment), so certificate identity carries
            // no information to verify — and ONLY there: any other hostname
            // (the token URL's, should the wiring ever point it elsewhere) keeps
            // full verification.
            ...(target.protocol === 'https:' && target.hostname === '127.0.0.1' ? { rejectUnauthorized: false } : {}),
            signal,
        }, resolve);
        request.on('error', reject);
        if (body === null) {
            request.end();
            return;
        }
        // The body streams through as-is: node's pipe owns the backpressure and
        // ends the request when the body ends. A source error (the relay
        // request's socket dying) tears the loopback request down, which
        // rejects through the handler above.
        body.on('error', (error) => {
            request.destroy(error);
        });
        body.pipe(request);
    });
}
function cookiePairOf(setCookies) {
    const first = setCookies?.[0];
    if (first === undefined)
        return undefined;
    const pair = first.split(';', 1)[0] ?? '';
    return pair.includes('=') && pair !== '' ? pair : undefined;
}
export function createPluginLoopback(options) {
    let cookie;
    /** One `GET <tokenUrl>` (never redirected — node:http already does not
     * follow): a 3xx carrying a set-cookie yields the pair; anything else is
     * an exchange failure. The token response body is always drained and
     * discarded — it is the DSH homepage, none of this module's business. */
    const exchangeCookie = async (signal) => {
        const tokenUrl = options.getTokenUrl();
        if (tokenUrl === undefined)
            throw new LoopbackAuthError('this host exposes no authenticated token URL');
        let url;
        try {
            url = new URL(tokenUrl);
        }
        catch {
            throw new LoopbackAuthError('the token URL does not parse');
        }
        let response;
        try {
            response = await rawRequest({ protocol: url.protocol, hostname: url.hostname, port: Number(url.port) || (url.protocol === 'https:' ? 443 : 80) }, 'GET', `${url.pathname}${url.search}`, { accept: 'text/html' }, null, signal);
        }
        catch (error) {
            if (signal.aborted)
                throw error;
            throw new LoopbackAuthError(`the token exchange request failed: ${error instanceof Error ? error.message : String(error)}`);
        }
        const status = response.statusCode ?? 0;
        const pair = cookiePairOf(response.headers['set-cookie']);
        response.resume();
        if (status >= 300 && status < 400 && pair !== undefined) {
            cookie = pair;
            return;
        }
        throw new LoopbackAuthError(`the token exchange answered ${status}${pair === undefined ? ' without a cookie' : ''}`);
    };
    return {
        async cookieHeader() {
            if (cookie === undefined)
                await exchangeCookie(new AbortController().signal);
            return cookie ?? '';
        },
        async request(method, path, query, headers, body, signal) {
            const target = options.getTarget();
            const pathWithQuery = query === '' ? path : `${path}?${query}`;
            // A body cannot be replayed: the first attempt pumps it into the
            // loopback socket, and a 401 arriving afterwards leaves nothing to
            // retry with. So a body-bearing request WARMS the cookie first (one
            // exchange, no plugin request), and a 401 after that travels verbatim
            // — the plugin's own auth answer, like any other status. Bodyless
            // requests keep the full 401 → re-exchange → retry ladder.
            if (body !== null && cookie === undefined) {
                await exchangeCookie(signal);
            }
            const attempt = async () => {
                const requestHeaders = { host: `127.0.0.1:${target.port}` };
                if (headers.accept !== undefined)
                    requestHeaders.accept = headers.accept;
                if (headers.range !== undefined)
                    requestHeaders.range = headers.range;
                // PB-9: the forwarded body's content type — the ONE body header the
                // bridge passes through.
                if (headers.contentType !== undefined)
                    requestHeaders['content-type'] = headers.contentType;
                // The cookie rides ONLY here. An absent cookie still attempts the
                // route — a plugin route that skipped DSH auth answers honestly.
                if (cookie !== undefined)
                    requestHeaders.cookie = cookie;
                if (options.loopbackSecret !== undefined && options.loopbackSecret !== '') {
                    requestHeaders['x-zen-remote-loopback'] = options.loopbackSecret;
                }
                return rawRequest({ protocol: target.protocol, hostname: '127.0.0.1', port: target.port }, method, pathWithQuery, requestHeaders, body, signal);
            };
            let response = await attempt();
            if (response.statusCode === 401 && body === null) {
                // Stale or missing cookie: exchange ONCE and retry. A 401 after the
                // fresh cookie is the plugin's own answer — it travels to the
                // sub-client verbatim, like any other status.
                response.resume();
                cookie = undefined;
                await exchangeCookie(signal);
                response = await attempt();
            }
            return {
                status: response.statusCode ?? 0,
                contentType: typeof response.headers['content-type'] === 'string' ? response.headers['content-type'] : undefined,
                contentLength: typeof response.headers['content-length'] === 'string' ? response.headers['content-length'] : undefined,
                cacheControl: typeof response.headers['cache-control'] === 'string' ? response.headers['cache-control'] : undefined,
                // PB-12: the adapter allowlist — the HTML preview's CSP sandbox, a
                // download's content-disposition, range headers. Collected here so
                // the adapter forwards can hand them to the browser; the relay's
                // cooperative branch ignores the field.
                extraHeaders: extraAdapterHeadersOf(response),
                stream: response,
            };
        },
    };
}
export { isLoopbackAuthError };
//# sourceMappingURL=plugin-loopback.js.map