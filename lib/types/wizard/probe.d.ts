export type RootClassification = 'gateway-pairing-page' | 'unexpected-401' | 'unexpected-200' | 'redirect' | 'unexpected';
export type AdminClassification = 'gateway-admin-403' | 'admin-exposed' | 'proxy-403' | 'unexpected';
/**
 * `GET /`: the ONE right answer is the gateway's pairing page — 401,
 * text/html, carrying the claim-endpoint marker the page's own script
 * posts to. A 200 means the URL belongs to something else entirely.
 */
export declare function classifyRootResponse(status: number, contentType: string, body: string): RootClassification;
/**
 * `GET /lan-gate/admin`: right is the gateway's own 403 JSON — a public
 * visitor must not get in. 200 + HTML is the DANGEROUS shape: something
 * answered with a page, meaning the proxy forwarded without the
 * forwarded headers and the gateway's local-only wall never saw a
 * proxied request (the admin page leaked). 403 + HTML smells like
 * Cloudflare Access interposing its own login.
 */
export declare function classifyAdminResponse(status: number, contentType: string, body: string): AdminClassification;
export interface HostPathReached {
    kind: 'reached';
    root: RootClassification;
    admin: AdminClassification;
    ms: number;
}
export interface HostPathUnreachable {
    kind: 'unreachable';
    reason: 'invalid-url' | 'insecure-http' | 'timeout' | 'network';
    detail?: string;
    ms: number;
}
export type HostPathOutcome = HostPathReached | HostPathUnreachable;
export interface ProbeOptions {
    fetchImpl?: typeof fetch;
    timeoutMs?: number;
    now?: () => number;
}
/**
 * Probe the machine's public URL from here: both the root path and the
 * admin surface, never following a redirect. The two requests run
 * concurrently; the answer carries both classifications and the elapsed
 * time. Every failure mode is a VALUE (`kind: 'unreachable'`), never a
 * throw — the wizard routes render whichever verdict arrived.
 */
export declare function probeHostPath(publicUrl: unknown, options?: ProbeOptions): Promise<HostPathOutcome>;
//# sourceMappingURL=probe.d.ts.map