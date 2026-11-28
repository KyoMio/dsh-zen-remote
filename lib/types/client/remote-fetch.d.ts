/** Prefix of the sub-client backend route the rewritten calls land on. */
export declare const CLIENT_HTTP_ROUTE_PREFIX = "/_dsh/zen-remote/client/http/";
/** The fetch face this module wraps; injectable so tests drive a fake. */
export interface FetchHost {
    fetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response>;
    location: {
        href: string;
    };
}
/**
 * The rewrite decision, pure: the relay URL for one fetch call, or
 * `undefined` to pass through untouched. Only a GET, same-origin against
 * `baseHref`, on one of the two exact paths, with a `zr~`-prefixed
 * `sessionId` rewrites — every other shape of the world returns undefined.
 */
export declare function rewriteRemoteApiUrl(input: unknown, method: string, baseHref: string): string | undefined;
/**
 * Wrap the host's `fetch` exactly once and return the uninstaller. A call
 * while a wrap is already live adopts it (no second layer, exactly one hop)
 * and takes over its ownership. The wrapper reads `location.href` per call,
 * not at install time.
 */
export declare function installRemoteApiFetch(host: FetchHost): () => void;
//# sourceMappingURL=remote-fetch.d.ts.map