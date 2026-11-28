import type { IncomingMessage } from 'node:http';
export interface PluginLoopbackTarget {
    protocol: 'http:' | 'https:';
    port: number;
}
export interface PluginLoopbackHeaders {
    accept?: string;
    range?: string;
    contentType?: string;
}
/** The plugin route's answer, headers whitelisted to what the relay may
 * forward. `stream` is the RAW IncomingMessage: the caller reads it (and
 * only it) — the module has already drained every other outcome.
 * `extraHeaders` (PB-12) carries the ADAPTER allowlist — the headers an
 * adapter's answer may hand the browser verbatim (the HTML preview's CSP
 * sandbox, download dispositions, range headers); the cooperative relay
 * branch ignores it. */
export interface PluginLoopbackResponse {
    status: number;
    contentType: string | undefined;
    contentLength: string | undefined;
    cacheControl: string | undefined;
    extraHeaders: Record<string, string>;
    stream: IncomingMessage;
}
/** The one failure the relay maps onto 502 `loopback-auth`: the cookie
 * exchange could not run (no token URL on this host) or did not yield a
 * cookie (wrong token, a non-redirect answer, a network error). */
export declare class LoopbackAuthError extends Error {
    constructor(message: string);
}
declare function isLoopbackAuthError(error: unknown): error is LoopbackAuthError;
export interface CreatePluginLoopbackOptions {
    /** The loopback bind, read live per request (a restarted web server may
     * have moved; a snapshot would keep dialing the old port). */
    getTarget: () => PluginLoopbackTarget;
    /** The authenticated token URL (the lan-gate wiring's
     * `connection.authenticatedUrl(protocol//127.0.0.1:port)` shape), read
     * live per exchange; `undefined` — a host without the method — means the
     * cookie can never be obtained and every bridged call fails
     * `loopback-auth`. */
    getTokenUrl: () => string | undefined;
    /** Per-apply in-memory loopback marker: when `servesRole` and `connectsRole`
     * share one `webServer` (peer mode), the serving loopback hop stamps this
     * secret onto `x-zen-remote-loopback` so `installPluginRouteIntercept` lets
     * the request reach the real local plugin handler without re-entering its
     * own remote/current-session walls. */
    loopbackSecret?: string;
}
export interface PluginLoopback {
    /** The cookie the tunnel executor (PB-10) needs to write its OWN upgrade
     * request — a raw socket dial, which cannot ride this module's `request`
     * (it owns the cookie internally). Resolves the current pair, exchanging
     * once when none is cached; empty string means the host has no token URL
     * and the tunnel cannot authenticate. The cookie stays in memory. */
    cookieHeader(): Promise<string>;
    /** One validated request against the local plugin route. `path` arrives
     * undecoded and `query` is the RELAY-CHECKED serialization (the caller
     * never passes raw wire input — the parse-once discipline). `body` (PB-9)
     * is the relay request's body streamed verbatim (an IncomingMessage or a
     * byte stream), `null` for bodyless methods; it is pumped into the
     * loopback request as-is — sizing it is the ROUTE's job, transport is
     * this module's. Throws {@link LoopbackAuthError} when the cookie cannot
     * be obtained; every other failure (target unreachable, the signal
     * aborted, the body dying mid-flight) rejects with the underlying error
     * and is the caller's `internal`/hang-up case. */
    request(method: string, path: string, query: string, headers: PluginLoopbackHeaders, body: import('node:http').IncomingMessage | import('node:stream').Readable | null, signal: AbortSignal): Promise<PluginLoopbackResponse>;
}
export declare function createPluginLoopback(options: CreatePluginLoopbackOptions): PluginLoopback;
export { isLoopbackAuthError };
//# sourceMappingURL=plugin-loopback.d.ts.map