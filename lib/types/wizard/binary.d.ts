/**
 * Ingress binary arithmetic (GW-2): platform mapping, download-URL
 * construction and install-path computation for the two binaries the
 * gateway wizard manages — Caddy (custom build with the Cloudflare DNS
 * module, for DNS-01 certificates) and cloudflared (the tunnel client).
 *
 * Pure by contract: URL strings, path strings and platform facts only —
 * every touch of the filesystem or the network lives in binary-io.ts, and
 * the routes layer reads both. `node:path`/`node:os` here are arithmetic,
 * not I/O: the same discipline as virtual-id.ts's zero-dependency rule,
 * relaxed one notch because path building is this module's whole job.
 *
 * Platform coverage mirrors what both upstream distribution points actually
 * ship: darwin/linux/windows × amd64/arm64. macOS arm64's cloudflared asset
 * is a `.tgz` (the only archive shape in the set) — binary-io unpacks it.
 */
export type IngressBinary = 'caddy' | 'cloudflared';
/**
 * The platform shapes both distribution points understand. Windows is
 * deliberately amd64-only: that is all Caddy's build API and cloudflared's
 * Releases publish a gateway-wizard-usable image for (a windows-arm64 host
 * has no supported download either way, so pretending otherwise would only
 * move the failure somewhere less explicable).
 */
export type BinaryPlatform = {
    os: 'darwin';
    arch: 'amd64' | 'arm64';
} | {
    os: 'linux';
    arch: 'amd64' | 'arm64';
} | {
    os: 'windows';
    arch: 'amd64';
};
/**
 * The wrapper an asset arrives in: `tgz` gzipped tar (needs unpacking),
 * `zip` (no reader in this codebase yet — refused before download), `exe`
 * Windows' own format, `none` a bare executable.
 */
export type BinaryArchive = 'tgz' | 'zip' | 'exe' | 'none';
export declare function currentPlatform(): BinaryPlatform;
/** Caddy's custom-build API, pinned to the Cloudflare DNS module the
 * DNS-01 challenge needs (plain Caddy cannot write the TXT record). */
export declare function caddyDownloadUrl(platform: BinaryPlatform): string;
/**
 * The Caddy asset the build API answers with, PLUS its archive shape —
 * `caddyserver.com/api/download` returns a bare Mach-O/ELF binary on unix
 * (`Content-Disposition: attachment; filename="caddy_<os>_<arch>_custom"`,
 * `Content-Type: application/octet-stream`) and a bare `.exe` on Windows.
 */
export declare function caddyDownload(platform: BinaryPlatform): {
    url: string;
    archive: BinaryArchive;
};
/** cloudflared's GitHub Releases asset for one platform, plus the archive
 * shape the I/O half must unwrap (darwin assets are `.tgz`, windows ships
 * a bare `.exe`, linux a bare binary). */
export declare function cloudflaredDownload(platform: BinaryPlatform): {
    url: string;
    archive: BinaryArchive;
};
/** Both download URLs for one platform WITH their archive shapes, defaults
 * to the running process's. The archive metadata — not a URL suffix — is
 * what tells the I/O half how to unpack. */
export declare function binaryUrls(platform?: BinaryPlatform): {
    caddy: string;
    caddyArchive: BinaryArchive;
    cloudflared: string;
    cloudflaredArchive: BinaryArchive;
};
export declare const MANUAL_INSTALL_LINKS: Readonly<Record<IngressBinary, string>>;
export declare const INGRESS_DIR_NAME = "zen-remote-ingress";
export declare function dshHomeDefault(env?: NodeJS.ProcessEnv): string;
export declare function ingressDir(dshHome: string): string;
export declare function binDir(dshHome: string): string;
export declare function caddyfilePath(dshHome: string): string;
export declare function caddyDataDir(dshHome: string): string;
export declare function binaryFileName(tool: IngressBinary, platform?: BinaryPlatform): string;
export declare function binaryInstallPath(dshHome: string, tool: IngressBinary, platform?: BinaryPlatform): string;
export declare function caddyPrebuiltDownload(platform: BinaryPlatform): {
    url: string;
    archive: BinaryArchive;
};
export declare const GITHUB_MIRROR_PREFIXES: readonly ["https://gh-proxy.com/", "https://ghfast.top/"];
export declare const CADDY_RELEASE_API_URL = "https://api.github.com/repos/KyoMio/dsh-zen-remote/releases/tags/caddy-cloudflare";
export declare const CLOUDFLARED_RELEASE_API_URL = "https://api.github.com/repos/cloudflare/cloudflared/releases/latest";
export interface BinaryDownloadCandidate {
    url: string;
    archive: BinaryArchive;
    mirrored: boolean;
    assetName?: string;
    releaseApiUrl?: string;
}
export declare function binaryDownloadCandidates(tool: IngressBinary, platform?: BinaryPlatform, preferCnMirror?: boolean): BinaryDownloadCandidate[];
//# sourceMappingURL=binary.d.ts.map