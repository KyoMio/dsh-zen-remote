import { createHash } from 'node:crypto';

export const HOSTED_PWA_TUTORIAL_URL_ZH = 'https://zen-remote.com/docs/gateway';
export const HOSTED_PWA_TUTORIAL_URL_EN = 'https://zen-remote.com/en/docs/gateway';

export type PwaTunnelMode = 'gateway-tls';
export type PwaTunnelTlsMode = 'native' | 'external';
export type PwaTunnelStatus = 'ready' | 'unconfigured_external' | 'misconfigured' | 'disabled';
export type PwaTunnelReason =
  | 'ok'
  | 'external_domain_required'
  | 'disabled'
  | 'http_public_url'
  | 'cert_missing_wildcard'
  | 'cert_wildcard_mismatch';

export type SubdomainValidationErrorCode = 'INVALID_SUBDOMAIN' | 'SUBDOMAIN_RESERVED';

export type SubdomainValidationResult =
  | { ok: true; value: string | null }
  | { ok: false; code: SubdomainValidationErrorCode; message: string };

export interface DevicePwaAddress {
  routeId: string;
  label: string;
  isCustom: boolean;
  fqdn: string;
  publicUrl: string;
}

export interface EvaluatePwaTunnelInput {
  pwaTunnelEnabled: boolean;
  pwaBaseDomain: string | null;
  pwaAllowUserSubdomain: boolean;
  pwaExternalProxyVerifiedBase: string | null;
  pwaExternalProxyVerifiedAt: string | null;
  effectivePublicUrl: string | null;
  fallbackPublicPort?: number | null;
  tlsEnabled: boolean;
  certSan: readonly string[];
  locale?: 'zh' | 'en';
}

interface PwaTunnelStateCommon {
  mode: PwaTunnelMode;
  tlsMode: PwaTunnelTlsMode;
  configuredBaseDomain: string | null;
  suggestedBaseDomain: string | null;
  detectedWildcardBases: string[];
  consoleHost: string | null;
  consoleBasePath: string;
  publicPort: number | null;
  consoleCoveredByCert: boolean | null;
  externalVerified: boolean;
  externalVerifiedAt: string | null;
  allowUserSubdomain: boolean;
  tutorialUrl: string;
}

export type PwaTunnelState =
  | (PwaTunnelStateCommon & { status: 'ready'; reason: 'ok'; baseDomain: string })
  | (PwaTunnelStateCommon & { status: 'unconfigured_external'; reason: 'external_domain_required'; baseDomain: null })
  | (PwaTunnelStateCommon & { status: 'disabled'; reason: 'disabled'; baseDomain: string | null })
  | (PwaTunnelStateCommon & {
      status: 'misconfigured';
      reason: 'http_public_url' | 'cert_missing_wildcard' | 'cert_wildcard_mismatch';
      baseDomain: string | null;
    });

const DNS_LABEL_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const IPV4_LITERAL_RE = /^\d{1,3}(?:\.\d{1,3}){3}$/;
const NUMERIC_ONLY_RE = /^\d+$/;
const BASE_DOMAIN_MAX_LEN = 190;

export function getHostedPwaTutorialUrl(locale: 'zh' | 'en' = 'zh'): string {
  return locale === 'en' ? HOSTED_PWA_TUTORIAL_URL_EN : HOSTED_PWA_TUTORIAL_URL_ZH;
}

/**
 * Derive the deterministic 16-char lowercase hex route id for a joined network member.
 */
export function deriveHostedRouteId(networkId: string, nodeId: string): string {
  return createHash('sha256')
    .update(`zr-hosted-route-v1:${networkId.toLowerCase()}:${nodeId.toLowerCase()}`)
    .digest('hex')
    .slice(0, 16);
}

export function extractHostnameFromHeader(rawHost: string | string[] | undefined): string | null {
  const first = Array.isArray(rawHost) ? rawHost[0] : rawHost;
  if (typeof first !== 'string') return null;
  const trimmed = first.trim().toLowerCase();
  if (trimmed.length === 0 || /[\s/\\?#\u0000-\u001f\u007f]/.test(trimmed)) return null;
  if (trimmed.startsWith('[')) {
    const closeIdx = trimmed.indexOf(']');
    if (closeIdx <= 1) return null;
    const after = trimmed.slice(closeIdx + 1);
    if (after.length > 0 && !/^:\d+$/.test(after)) return null;
    return trimmed.slice(1, closeIdx);
  }
  const colonIdx = trimmed.indexOf(':');
  if (colonIdx !== -1) {
    const portPart = trimmed.slice(colonIdx + 1);
    if (!/^\d+$/.test(portPart)) return null;
    return trimmed.slice(0, colonIdx);
  }
  return trimmed;
}

export function normalizeBaseDomain(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  let value = raw.trim().toLowerCase();
  if (value.startsWith('*.')) {
    value = value.slice(2);
  }
  if (value.length === 0 || value.length > BASE_DOMAIN_MAX_LEN) return null;
  if (/[:/?#@\[\]\s\u0000-\u001f\u007f]/.test(value)) return null;
  if (value.endsWith('.')) return null;
  if (IPV4_LITERAL_RE.test(value)) return null;
  const labels = value.split('.');
  if (labels.length < 2) return null;
  for (const label of labels) {
    if (!DNS_LABEL_RE.test(label)) return null;
  }
  const tld = labels[labels.length - 1] ?? '';
  if (NUMERIC_ONLY_RE.test(tld)) return null;
  return value;
}

function stripOptionalSanPrefix(entry: string): string {
  const trimmed = entry.trim().toLowerCase();
  if (trimmed.startsWith('dns:')) return trimmed.slice(4).trim();
  return trimmed;
}

export function extractWildcardBasesFromSan(san: readonly string[]): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const rawEntry of san) {
    const entry = stripOptionalSanPrefix(rawEntry);
    if (!entry.startsWith('*.')) continue;
    const base = normalizeBaseDomain(entry.slice(2));
    if (base !== null && !seen.has(base)) {
      seen.add(base);
      result.push(base);
    }
  }
  return result;
}

/**
 * Check RFC 6125 exact or single-level wildcard match against a certificate SAN list.
 */
export function sanCoversHost(san: readonly string[], hostname: string): boolean {
  const host = hostname.trim().toLowerCase();
  if (host.length === 0) return false;
  for (const rawEntry of san) {
    const entry = stripOptionalSanPrefix(rawEntry);
    if (entry.length === 0) continue;
    if (entry === host) return true;
    if (entry.startsWith('*.')) {
      const base = normalizeBaseDomain(entry.slice(2));
      if (base === null) continue;
      if (!host.endsWith(`.${base}`)) continue;
      const prefix = host.slice(0, -(base.length + 1));
      if (prefix.length > 0 && !prefix.includes('.')) return true;
    }
  }
  return false;
}

/**
 * Validate a custom single-label device subdomain and reject reserved prefixes or console host collisions.
 */
export function validateDeviceSubdomain(
  raw: unknown,
  opts: { baseDomain: string | null; consoleHost: string | null },
): SubdomainValidationResult {
  if (raw === null || raw === undefined) {
    return { ok: true, value: null };
  }
  if (typeof raw !== 'string') {
    return { ok: false, code: 'INVALID_SUBDOMAIN', message: 'subdomain must be a string or null' };
  }
  const trimmed = raw.trim().toLowerCase();
  if (trimmed.length === 0) {
    return { ok: true, value: null };
  }
  if (!DNS_LABEL_RE.test(trimmed)) {
    return {
      ok: false,
      code: 'INVALID_SUBDOMAIN',
      message: 'subdomain must be 1..63 lowercase alphanumeric characters or hyphens',
    };
  }
  if (trimmed.startsWith('d-') || trimmed.startsWith('zr-probe-')) {
    return {
      ok: false,
      code: 'SUBDOMAIN_RESERVED',
      message: 'd- and zr-probe- prefixes are reserved',
    };
  }
  const normalizedConsoleHost =
    typeof opts.consoleHost === 'string' && opts.consoleHost.trim().length > 0
      ? opts.consoleHost.trim().toLowerCase()
      : null;
  if (normalizedConsoleHost === null) {
    return {
      ok: false,
      code: 'SUBDOMAIN_RESERVED',
      message: 'custom device subdomains require a configured gateway public URL',
    };
  }
  const normalizedBase = opts.baseDomain !== null ? normalizeBaseDomain(opts.baseDomain) : null;
  if (normalizedBase !== null && `${trimmed}.${normalizedBase}` === normalizedConsoleHost) {
    return {
      ok: false,
      code: 'SUBDOMAIN_RESERVED',
      message: 'subdomain conflicts with gateway console host',
    };
  }
  return { ok: true, value: trimmed };
}

/**
 * Resolve the effective active custom subdomain for a device, suspending any custom label when the
 * authoritative console host is unset or collides with it.
 */
export function resolveActiveDeviceSubdomain(input: {
  pwaSubdomain: string | null;
  baseDomain: string;
  consoleHost: string | null;
}): string | null {
  if (typeof input.pwaSubdomain !== 'string' || input.pwaSubdomain.trim().length === 0) {
    return null;
  }
  const checked = validateDeviceSubdomain(input.pwaSubdomain, {
    baseDomain: input.baseDomain,
    consoleHost: input.consoleHost,
  });
  return checked.ok ? checked.value : null;
}

/**
 * Build the pure FQDN (`<label>.<baseDomain>`) and HTTPS public URL (including non-443 port) for a device.
 */
export function resolveDevicePwaAddress(input: {
  networkId: string;
  nodeId: string;
  pwaSubdomain: string | null;
  baseDomain: string;
  consoleHost: string | null;
  publicPort: number | null;
}): DevicePwaAddress {
  const routeId = deriveHostedRouteId(input.networkId, input.nodeId);
  const activeCustom = resolveActiveDeviceSubdomain({
    pwaSubdomain: input.pwaSubdomain,
    baseDomain: input.baseDomain,
    consoleHost: input.consoleHost,
  });
  const isCustom = activeCustom !== null;
  const label = isCustom ? activeCustom : `d-${routeId}`;
  const fqdn = `${label}.${input.baseDomain}`;
  const portSuffix = input.publicPort !== null && input.publicPort !== 443 ? `:${input.publicPort}` : '';
  return {
    routeId,
    label,
    isCustom,
    fqdn,
    publicUrl: `https://${fqdn}${portSuffix}`,
  };
}

export function normalizeBasePath(raw: string | null | undefined): string {
  if (typeof raw !== 'string') return '';
  let s = raw.trim();
  if (s.length === 0 || s === '/') return '';
  if (/[\u0000-\u001f\u007f\\?#\s]/.test(s)) return '';
  if (s.includes('//')) return '';
  if (!s.startsWith('/')) {
    if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(s)) return '';
    s = `/${s}`;
  }
  s = s.replace(/\/+$/, '');
  if (s.length === 0) return '';
  const segments = s.slice(1).split('/');
  for (const seg of segments) {
    if (seg.length === 0 || seg === '.' || seg === '..') return '';
  }
  return s;
}

export function parseEffectivePublicUrl(raw: string | null): {
  isHttps: boolean;
  host: string | null;
  port: number | null;
  basePath: string;
} {
  if (typeof raw !== 'string' || raw.trim().length === 0) {
    return { isHttps: false, host: null, port: null, basePath: '' };
  }
  try {
    const parsed = new URL(raw);
    const host = parsed.hostname.startsWith('[') && parsed.hostname.endsWith(']')
      ? parsed.hostname.slice(1, -1).toLowerCase()
      : parsed.hostname.toLowerCase();
    const isHttps = parsed.protocol === 'https:';
    let port: number | null = null;
    if (parsed.port.length > 0) {
      const n = Number(parsed.port);
      if (Number.isInteger(n) && n >= 1 && n <= 65535) port = n;
    } else if (isHttps) {
      port = 443;
    } else if (parsed.protocol === 'http:') {
      port = 80;
    }
    const basePath = normalizeBasePath(parsed.pathname);
    return { isHttps, host: host.length > 0 ? host : null, port, basePath };
  } catch {
    return { isHttps: false, host: null, port: null, basePath: '' };
  }
}

function pickSuggestedBaseDomain(
  tlsMode: PwaTunnelTlsMode,
  detectedWildcardBases: readonly string[],
  consoleHost: string | null,
): string | null {
  if (detectedWildcardBases.length > 0) {
    if (consoleHost !== null) {
      const exact = detectedWildcardBases.find((base) => base === consoleHost);
      if (exact !== undefined) return exact;
      const parent = detectedWildcardBases.find((base) => consoleHost.endsWith(`.${base}`));
      if (parent !== undefined) return parent;
    }
    return detectedWildcardBases[0] ?? null;
  }
  if (tlsMode === 'external' && consoleHost !== null) {
    return normalizeBaseDomain(consoleHost);
  }
  return null;
}

export function evaluatePwaTunnelState(input: EvaluatePwaTunnelInput): PwaTunnelState {
  const tlsMode: PwaTunnelTlsMode = input.tlsEnabled ? 'native' : 'external';
  const configuredBase = normalizeBaseDomain(input.pwaBaseDomain);
  const detectedWildcardBases = extractWildcardBasesFromSan(input.certSan);
  const parsed = parseEffectivePublicUrl(input.effectivePublicUrl);
  const consoleHost = parsed.host;
  const validFallbackPort =
    typeof input.fallbackPublicPort === 'number' &&
    Number.isInteger(input.fallbackPublicPort) &&
    input.fallbackPublicPort >= 1 &&
    input.fallbackPublicPort <= 65535
      ? input.fallbackPublicPort
      : null;
  const publicPort = parsed.port ?? (input.effectivePublicUrl === null && input.tlsEnabled ? validFallbackPort : null);
  const isHttps = parsed.isHttps || (input.effectivePublicUrl === null && input.tlsEnabled);
  const suggestedBaseDomain = pickSuggestedBaseDomain(tlsMode, detectedWildcardBases, consoleHost);
  const consoleCoveredByCert =
    tlsMode === 'native' && consoleHost !== null
      ? sanCoversHost(input.certSan, consoleHost)
      : null;

  const effectiveBaseCandidate = tlsMode === 'native' ? suggestedBaseDomain : configuredBase;
  const externalVerified =
    tlsMode === 'external' &&
    configuredBase !== null &&
    input.pwaExternalProxyVerifiedBase === configuredBase &&
    typeof input.pwaExternalProxyVerifiedAt === 'string' &&
    input.pwaExternalProxyVerifiedAt.length > 0;
  const externalVerifiedAt = externalVerified ? input.pwaExternalProxyVerifiedAt : null;

  const common: PwaTunnelStateCommon = {
    mode: 'gateway-tls',
    tlsMode,
    configuredBaseDomain: configuredBase,
    suggestedBaseDomain,
    detectedWildcardBases,
    consoleHost,
    consoleBasePath: parsed.basePath,
    publicPort,
    consoleCoveredByCert,
    externalVerified,
    externalVerifiedAt,
    allowUserSubdomain: input.pwaAllowUserSubdomain,
    tutorialUrl: getHostedPwaTutorialUrl(input.locale ?? 'zh'),
  };

  if (tlsMode === 'external' && configuredBase === null) {
    return {
      ...common,
      status: 'unconfigured_external',
      reason: 'external_domain_required',
      baseDomain: null,
    };
  }

  if (!input.pwaTunnelEnabled) {
    return {
      ...common,
      status: 'disabled',
      reason: 'disabled',
      baseDomain: effectiveBaseCandidate,
    };
  }

  if (!isHttps) {
    return {
      ...common,
      status: 'misconfigured',
      reason: 'http_public_url',
      baseDomain: effectiveBaseCandidate,
    };
  }

  if (tlsMode === 'native') {
    if (detectedWildcardBases.length === 0) {
      return {
        ...common,
        status: 'misconfigured',
        reason: 'cert_missing_wildcard',
        baseDomain: effectiveBaseCandidate,
      };
    }
    if (effectiveBaseCandidate === null || !detectedWildcardBases.includes(effectiveBaseCandidate)) {
      return {
        ...common,
        status: 'misconfigured',
        reason: 'cert_wildcard_mismatch',
        baseDomain: effectiveBaseCandidate,
      };
    }
    return {
      ...common,
      status: 'ready',
      reason: 'ok',
      baseDomain: effectiveBaseCandidate,
    };
  }

  if (configuredBase === null) {
    return {
      ...common,
      status: 'unconfigured_external',
      reason: 'external_domain_required',
      baseDomain: null,
    };
  }
  return {
    ...common,
    status: 'ready',
    reason: 'ok',
    baseDomain: configuredBase,
  };
}

/**
 * Extract the single-level subdomain label when `hostname` routes to a device under `baseDomain`.
 */
export function matchPwaRequestLabel(
  hostname: string,
  opts: { baseDomain: string | null; consoleHost: string | null },
): string | null {
  if (opts.baseDomain === null) return null;
  const host = hostname.trim().toLowerCase();
  const base = opts.baseDomain.trim().toLowerCase();
  if (host.length === 0 || base.length === 0) return null;
  if (opts.consoleHost !== null && host === opts.consoleHost.trim().toLowerCase()) return null;
  if (!host.endsWith(`.${base}`)) return null;
  const label = host.slice(0, -(base.length + 1));
  if (label.length === 0 || label.includes('.') || !DNS_LABEL_RE.test(label)) return null;
  return label;
}
