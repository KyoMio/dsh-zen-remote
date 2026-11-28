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
import { join } from 'node:path';
import { homedir } from 'node:os';
export function currentPlatform() {
    if (process.platform === 'win32')
        return { os: 'windows', arch: 'amd64' };
    const arch = process.arch === 'arm64' ? 'arm64' : 'amd64';
    if (process.platform === 'darwin')
        return { os: 'darwin', arch };
    return { os: 'linux', arch };
}
/** Caddy's custom-build API, pinned to the Cloudflare DNS module the
 * DNS-01 challenge needs (plain Caddy cannot write the TXT record). */
export function caddyDownloadUrl(platform) {
    return `https://caddyserver.com/api/download?os=${platform.os}&arch=${platform.arch}&p=github.com/caddy-dns/cloudflare`;
}
/**
 * The Caddy asset the build API answers with, PLUS its archive shape —
 * `caddyserver.com/api/download` returns a bare Mach-O/ELF binary on unix
 * (`Content-Disposition: attachment; filename="caddy_<os>_<arch>_custom"`,
 * `Content-Type: application/octet-stream`) and a bare `.exe` on Windows.
 */
export function caddyDownload(platform) {
    return { url: caddyDownloadUrl(platform), archive: platform.os === 'windows' ? 'exe' : 'none' };
}
/** cloudflared's GitHub Releases asset for one platform, plus the archive
 * shape the I/O half must unwrap (darwin assets are `.tgz`, windows ships
 * a bare `.exe`, linux a bare binary). */
export function cloudflaredDownload(platform) {
    const base = 'https://github.com/cloudflare/cloudflared/releases/latest/download/';
    if (platform.os === 'darwin')
        return { url: `${base}cloudflared-darwin-${platform.arch}.tgz`, archive: 'tgz' };
    if (platform.os === 'windows')
        return { url: `${base}cloudflared-windows-amd64.exe`, archive: 'exe' };
    return { url: `${base}cloudflared-linux-${platform.arch}`, archive: 'none' };
}
/** Both download URLs for one platform WITH their archive shapes, defaults
 * to the running process's. The archive metadata — not a URL suffix — is
 * what tells the I/O half how to unpack. */
export function binaryUrls(platform = currentPlatform()) {
    const caddy = caddyDownload(platform);
    const cloudflared = cloudflaredDownload(platform);
    return { caddy: caddy.url, caddyArchive: caddy.archive, cloudflared: cloudflared.url, cloudflaredArchive: cloudflared.archive };
}
export const MANUAL_INSTALL_LINKS = {
    caddy: 'https://caddyserver.com/download',
    cloudflared: 'https://developers.cloudflare.com/cloudflare-one/connections/connect-networks/downloads/',
};
export const INGRESS_DIR_NAME = 'zen-remote-ingress';
export function dshHomeDefault(env = process.env) {
    return env.DSH_HOME ?? join(homedir(), '.dsh');
}
export function ingressDir(dshHome) {
    return join(dshHome, INGRESS_DIR_NAME);
}
export function binDir(dshHome) {
    return join(ingressDir(dshHome), 'bin');
}
export function caddyfilePath(dshHome) {
    return join(ingressDir(dshHome), 'Caddyfile');
}
export function caddyDataDir(dshHome) {
    return join(ingressDir(dshHome), 'caddy-data');
}
export function binaryFileName(tool, platform = currentPlatform()) {
    if (platform.os === 'windows')
        return tool === 'caddy' ? 'caddy.exe' : 'cloudflared.exe';
    return tool;
}
export function binaryInstallPath(dshHome, tool, platform = currentPlatform()) {
    return join(binDir(dshHome), binaryFileName(tool, platform));
}
export function caddyPrebuiltDownload(platform) {
    const base = 'https://github.com/KyoMio/dsh-zen-remote/releases/download/caddy-cloudflare/';
    if (platform.os === 'windows')
        return { url: `${base}caddy-windows-amd64.exe`, archive: 'exe' };
    return { url: `${base}caddy-${platform.os}-${platform.arch}.tgz`, archive: 'tgz' };
}
export const GITHUB_MIRROR_PREFIXES = [
    'https://gh-proxy.com/',
    'https://ghfast.top/',
];
export const CADDY_RELEASE_API_URL = 'https://api.github.com/repos/KyoMio/dsh-zen-remote/releases/tags/caddy-cloudflare';
export const CLOUDFLARED_RELEASE_API_URL = 'https://api.github.com/repos/cloudflare/cloudflared/releases/latest';
export function binaryDownloadCandidates(tool, platform = currentPlatform(), preferCnMirror = false) {
    const primaryBase = tool === 'caddy' ? caddyPrebuiltDownload(platform) : cloudflaredDownload(platform);
    const assetName = primaryBase.url.slice(primaryBase.url.lastIndexOf('/') + 1);
    const releaseApiUrl = tool === 'caddy' ? CADDY_RELEASE_API_URL : CLOUDFLARED_RELEASE_API_URL;
    const primary = {
        url: primaryBase.url,
        archive: primaryBase.archive,
        mirrored: false,
        assetName,
        releaseApiUrl,
    };
    const mirrored = GITHUB_MIRROR_PREFIXES.map((prefix) => ({
        url: `${prefix}${primaryBase.url}`,
        archive: primaryBase.archive,
        mirrored: true,
        assetName,
        releaseApiUrl,
    }));
    const ordered = preferCnMirror ? [...mirrored, primary] : [primary, ...mirrored];
    if (tool === 'caddy') {
        const fallback = caddyDownload(platform);
        ordered.push({ url: fallback.url, archive: fallback.archive, mirrored: false });
    }
    return ordered;
}
//# sourceMappingURL=binary.js.map