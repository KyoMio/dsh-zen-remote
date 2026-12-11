import { randomBytes, timingSafeEqual } from 'node:crypto';
import https from 'node:https';
import type { IncomingMessage, ServerResponse } from 'node:http';

export const PROBE_HOST_PREFIX = 'zr-probe-';
export const PROBE_PATH = '/api/v1/pwa-probe';
export const PROBE_HEADER = 'x-zr-pwa-probe';

const MAX_ACTIVE_PROBES = 128;
const DEFAULT_PROBE_TTL_MS = 15_000;
const DEFAULT_PROBE_TIMEOUT_MS = 8_000;
const PROBE_NONCE_RE = /^zr-probe-([a-f0-9]+)$/;

export type ProbeErrorCode =
  | 'DNS_ERROR'
  | 'TLS_CERT_MISMATCH'
  | 'TLS_UNTRUSTED'
  | 'CONNECTION_REFUSED'
  | 'TIMEOUT'
  | 'PROXY_MISMATCH'
  | 'HTTP_ERROR';

export type ProbeVerifyResult =
  | { ok: true; fqdn: string; verifiedAt: string }
  | { ok: false; fqdn: string; code: ProbeErrorCode; message: string };

export interface ProbeHttpResponse {
  statusCode: number;
  body: string;
}

export type ProbeRequestFn = (params: {
  hostname: string;
  port: number;
  path: string;
  token: string;
  timeoutMs: number;
}) => Promise<ProbeHttpResponse>;

interface ProbeEntry {
  nonce: string;
  token: string;
  baseDomain: string;
  expiresAt: number;
}

function constantTimeTokenMatch(expected: string, actual: string): boolean {
  const a = Buffer.from(expected, 'utf8');
  const b = Buffer.from(actual, 'utf8');
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

/**
 * Ephemeral nonce/token registry used by wildcard HTTPS verification probes.
 */
export class WildcardProbeRegistry {
  private readonly active = new Map<string, ProbeEntry>();
  private readonly now: () => number;

  constructor(now: () => number = Date.now) {
    this.now = now;
  }

  private pruneExpired(): void {
    const current = this.now();
    for (const [nonce, entry] of this.active) {
      if (entry.expiresAt <= current) {
        this.active.delete(nonce);
      }
    }
  }

  createProbe(baseDomain: string, ttlMs = DEFAULT_PROBE_TTL_MS): { nonce: string; token: string; host: string } {
    this.pruneExpired();
    while (this.active.size >= MAX_ACTIVE_PROBES) {
      const oldest = this.active.keys().next().value;
      if (oldest === undefined) break;
      this.active.delete(oldest);
    }
    const nonce = randomBytes(8).toString('hex');
    const token = randomBytes(16).toString('hex');
    const normalizedBase = baseDomain.trim().toLowerCase();
    this.active.set(nonce, {
      nonce,
      token,
      baseDomain: normalizedBase,
      expiresAt: this.now() + ttlMs,
    });
    return {
      nonce,
      token,
      host: `${PROBE_HOST_PREFIX}${nonce}.${normalizedBase}`,
    };
  }

  removeProbe(nonce: string): void {
    this.active.delete(nonce);
  }

  /**
   * Serve active wildcard probe requests matching `zr-probe-<nonce>.<baseDomain>` + `GET /api/v1/pwa-probe`.
   */
  tryRespondProbe(
    req: IncomingMessage,
    res: ServerResponse,
    hostname: string,
    baseDomain?: string | null,
  ): boolean {
    const method = (req.method ?? 'GET').toUpperCase();
    if (method !== 'GET' && method !== 'HEAD') return false;
    let pathname = '';
    try {
      pathname = new URL(req.url ?? '/', 'http://gateway.internal').pathname;
    } catch {
      return false;
    }
    if (pathname !== PROBE_PATH) return false;

    const hostLower = hostname.trim().toLowerCase();
    this.pruneExpired();
    if (!hostLower.startsWith(PROBE_HOST_PREFIX)) return false;
    const dotIdx = hostLower.indexOf('.');
    if (dotIdx <= PROBE_HOST_PREFIX.length) return false;
    const label = hostLower.slice(0, dotIdx);
    const hostRest = hostLower.slice(dotIdx + 1);
    const match = PROBE_NONCE_RE.exec(label);
    if (match === null) return false;
    const nonce = match[1] as string;
    const entry = this.active.get(nonce);
    const expectedBase = baseDomain !== undefined && baseDomain !== null
      ? baseDomain.trim().toLowerCase()
      : entry?.baseDomain ?? null;
    if (expectedBase === null || hostRest !== expectedBase) return false;

    const rawHeader = req.headers[PROBE_HEADER];
    const actualToken = Array.isArray(rawHeader) ? (rawHeader[0] ?? '') : (rawHeader ?? '');

    if (
      entry === undefined ||
      entry.baseDomain !== hostRest ||
      !constantTimeTokenMatch(entry.token, actualToken)
    ) {
      const errBody = JSON.stringify({ ok: false, error: 'PROBE_NOT_FOUND' });
      res.statusCode = 404;
      res.setHeader('content-type', 'application/json; charset=utf-8');
      res.setHeader('cache-control', 'no-store');
      res.end(method === 'HEAD' ? undefined : errBody);
      return true;
    }

    const body = JSON.stringify({ ok: true, probe: entry.nonce, token: entry.token });
    res.statusCode = 200;
    res.setHeader('content-type', 'application/json; charset=utf-8');
    res.setHeader('cache-control', 'no-store');
    res.end(method === 'HEAD' ? undefined : body);
    return true;
  }
}

function defaultProbeRequest(params: {
  hostname: string;
  port: number;
  path: string;
  token: string;
  timeoutMs: number;
}): Promise<ProbeHttpResponse> {
  return new Promise((resolve, reject) => {
    const req = https.request(
      {
        hostname: params.hostname,
        port: params.port,
        path: params.path,
        method: 'GET',
        rejectUnauthorized: true,
        agent: false,
        headers: {
          [PROBE_HEADER]: params.token,
          accept: 'application/json',
        },
        timeout: params.timeoutMs,
      },
      (res) => {
        const chunks: Buffer[] = [];
        let totalBytes = 0;
        res.on('data', (chunk: Buffer) => {
          totalBytes += chunk.length;
          if (totalBytes <= 16_384) chunks.push(chunk);
        });
        res.on('end', () => {
          resolve({
            statusCode: res.statusCode ?? 0,
            body: Buffer.concat(chunks).toString('utf8'),
          });
        });
      },
    );
    req.on('timeout', () => {
      req.destroy(Object.assign(new Error('probe request timed out'), { code: 'TIMEOUT' }));
    });
    req.on('error', reject);
    req.end();
  });
}

function classifyProbeError(err: unknown): { code: ProbeErrorCode; message: string } {
  const rec = err as { code?: unknown; message?: unknown } | null;
  const codeStr = typeof rec?.code === 'string' ? rec.code : '';
  const msg = typeof rec?.message === 'string' ? rec.message : String(err);

  if (codeStr === 'TIMEOUT' || codeStr === 'ETIMEDOUT') {
    return { code: 'TIMEOUT', message: msg };
  }
  if (
    codeStr === 'ENOTFOUND' ||
    codeStr === 'EAI_AGAIN' ||
    codeStr === 'ENODATA' ||
    codeStr.startsWith('ERR_DNS')
  ) {
    return { code: 'DNS_ERROR', message: msg };
  }
  if (
    codeStr === 'ERR_TLS_CERT_ALTNAME_INVALID' ||
    msg.toLowerCase().includes('altnames') ||
    msg.toLowerCase().includes('hostname/ip does not match')
  ) {
    return { code: 'TLS_CERT_MISMATCH', message: msg };
  }
  if (
    codeStr === 'DEPTH_ZERO_SELF_SIGNED_CERT' ||
    codeStr === 'SELF_SIGNED_CERT_IN_CHAIN' ||
    codeStr === 'UNABLE_TO_VERIFY_LEAF_SIGNATURE' ||
    codeStr === 'UNABLE_TO_VERIFY_FIRST_CERTIFICATE' ||
    codeStr === 'CERT_HAS_EXPIRED' ||
    codeStr === 'CERT_NOT_YET_VALID' ||
    codeStr === 'ERR_TLS_HANDSHAKE_TIMEOUT' ||
    codeStr.startsWith('ERR_TLS')
  ) {
    return { code: 'TLS_UNTRUSTED', message: msg };
  }
  if (
    codeStr === 'ECONNREFUSED' ||
    codeStr === 'ECONNRESET' ||
    codeStr === 'EHOSTUNREACH' ||
    codeStr === 'ENETUNREACH'
  ) {
    return { code: 'CONNECTION_REFUSED', message: msg };
  }
  return { code: 'CONNECTION_REFUSED', message: msg };
}

/**
 * Actively probe wildcard HTTPS reachability against `https://zr-probe-<nonce>.<baseDomain>[:port]/api/v1/pwa-probe`.
 */
export async function verifyWildcardDomain(opts: {
  baseDomain: string;
  publicPort: number | null;
  registry: WildcardProbeRegistry;
  timeoutMs?: number;
  requestFn?: ProbeRequestFn;
}): Promise<ProbeVerifyResult> {
  const probe = opts.registry.createProbe(opts.baseDomain);
  const port = opts.publicPort ?? 443;
  const timeoutMs = opts.timeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS;
  const requestFn = opts.requestFn ?? defaultProbeRequest;

  try {
    const response = await requestFn({
      hostname: probe.host,
      port,
      path: PROBE_PATH,
      token: probe.token,
      timeoutMs,
    });
    if (response.statusCode !== 200) {
      return {
        ok: false,
        fqdn: probe.host,
        code: 'HTTP_ERROR',
        message: `wildcard probe returned HTTP ${response.statusCode}`,
      };
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(response.body);
    } catch {
      return {
        ok: false,
        fqdn: probe.host,
        code: 'PROXY_MISMATCH',
        message: 'probe response was not valid gateway JSON (check wildcard proxy forwarding)',
      };
    }
    const obj = parsed !== null && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : null;
    if (
      obj === null ||
      obj['ok'] !== true ||
      obj['probe'] !== probe.nonce ||
      obj['token'] !== probe.token
    ) {
      return {
        ok: false,
        fqdn: probe.host,
        code: 'PROXY_MISMATCH',
        message: 'probe token mismatch (wildcard subdomain is not routed to this gateway)',
      };
    }
    return {
      ok: true,
      fqdn: probe.host,
      verifiedAt: new Date().toISOString(),
    };
  } catch (err) {
    const classified = classifyProbeError(err);
    return {
      ok: false,
      fqdn: probe.host,
      code: classified.code,
      message: classified.message,
    };
  } finally {
    opts.registry.removeProbe(probe.nonce);
  }
}
