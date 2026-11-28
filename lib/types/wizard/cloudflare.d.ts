export declare const CLOUDFLARE_API_BASE = "https://api.cloudflare.com/client/v4";
export type CloudflareErrorCode = 'cf-auth-failed' | 'cf-zone-not-found' | 'cf-tunnel-conflict' | 'cf-dns-conflict' | 'cf-network' | 'cf-api';
export declare class CloudflareError extends Error {
    readonly code: CloudflareErrorCode;
    readonly status: number | null;
    readonly apiCodes: readonly number[];
    constructor(code: CloudflareErrorCode, message: string, status?: number | null, apiCodes?: readonly number[], options?: {
        cause?: unknown;
    });
}
export interface CloudflareApiOptions {
    token: string;
    fetchImpl?: typeof fetch;
    baseUrl?: string;
}
export interface CloudflareTunnelSummary {
    id: string;
    name: string;
    status: string;
}
export interface CloudflareDnsRecord {
    id: string;
    name: string;
    content: string;
}
export interface CloudflareDomainCheck {
    onCloudflare: boolean;
    zoneId: string | null;
    accountId: string | null;
}
export interface CloudflareApi {
    listAccounts(): Promise<string[]>;
    getZone(accountId: string, domain: string): Promise<string>;
    /** One new named tunnel; `token` is the connector secret cloudflared runs with. */
    createTunnel(accountId: string, name: string): Promise<{
        id: string;
        token: string;
    }>;
    /** The account's live tunnels (deleted ones filtered server-side). */
    listTunnels(accountId: string): Promise<CloudflareTunnelSummary[]>;
    /** The connector token of an EXISTING tunnel (the re-use path of setup). */
    getTunnelToken(accountId: string, tunnelId: string): Promise<string>;
    /** Map `domain` → `serviceUrl` in the tunnel's ingress, 404 fallback last. */
    configureIngress(accountId: string, tunnelId: string, domain: string, serviceUrl: string): Promise<void>;
    /** One proxied CNAME `subdomain` → `target`; returns the record id. */
    createDnsRecord(zoneId: string, subdomain: string, target: string): Promise<string>;
    /** The CNAME records named `name` in one zone (id/name/content only). */
    listDnsRecords(zoneId: string, name: string): Promise<CloudflareDnsRecord[]>;
    /** Composed check: does any ancestor of `domain` name a zone on the
     * token's accounts (zones are apexes — `dsh.example.com` lives in the
     * `example.com` zone)? */
    checkDomainOnCloudflare(domain: string): Promise<CloudflareDomainCheck>;
}
export declare function ancestorHosts(domain: string): string[];
export declare function createCloudflareApi(options: CloudflareApiOptions): CloudflareApi;
type CfCallOptions = Partial<Pick<CloudflareApiOptions, 'fetchImpl' | 'baseUrl'>>;
export declare function cfListAccounts(token: string, opts?: CfCallOptions): Promise<string[]>;
export declare function cfGetZone(token: string, accountId: string, domain: string, opts?: CfCallOptions): Promise<string>;
export declare function cfCreateTunnel(token: string, accountId: string, name: string, opts?: CfCallOptions): Promise<{
    id: string;
    token: string;
}>;
export declare function cfListTunnels(token: string, accountId: string, opts?: CfCallOptions): Promise<CloudflareTunnelSummary[]>;
export declare function cfGetTunnelToken(token: string, accountId: string, tunnelId: string, opts?: CfCallOptions): Promise<string>;
export declare function cfConfigureIngress(token: string, accountId: string, tunnelId: string, domain: string, serviceUrl: string, opts?: CfCallOptions): Promise<void>;
export declare function cfCreateDnsRecord(token: string, zoneId: string, subdomain: string, target: string, opts?: CfCallOptions): Promise<string>;
export declare function cfListDnsRecords(token: string, zoneId: string, name: string, opts?: CfCallOptions): Promise<CloudflareDnsRecord[]>;
export declare function cfCheckDomainOnCloudflare(token: string, domain: string, opts?: CfCallOptions): Promise<CloudflareDomainCheck>;
export {};
//# sourceMappingURL=cloudflare.d.ts.map