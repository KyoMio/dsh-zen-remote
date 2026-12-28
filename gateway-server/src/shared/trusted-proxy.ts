// IP/CIDR 解析、Cloudflare 可信代理展开、逐请求代理绑定及 HTTPS/客户端 IP 判定。
// 位于中立基础层（shared/），供 http/、peer-hub/、pwa-tunnel/、main.ts 与 server.ts 复用。
import type { IncomingMessage } from 'node:http';
import { TLSSocket } from 'node:tls';

import { ZR_NATIVE_TLS_SYMBOL } from '../tls/dual-protocol-server.js';

function readHeader(req: IncomingMessage, name: string): string | undefined {
  const value = req.headers[name];
  return Array.isArray(value) ? value[0] : value;
}

export type IpFamily = 4 | 6;

export interface ParsedCidr {
  family: IpFamily;
  bytes: Uint8Array;
  prefix: number;
}

export const CLOUDFLARE_IPS: readonly string[] = [
  '173.245.48.0/20',
  '103.21.244.0/22',
  '103.22.200.0/22',
  '103.31.4.0/22',
  '141.101.64.0/18',
  '108.162.192.0/18',
  '190.93.240.0/20',
  '188.114.96.0/20',
  '197.234.240.0/22',
  '198.41.128.0/17',
  '162.158.0.0/15',
  '104.16.0.0/13',
  '104.24.0.0/14',
  '172.64.0.0/13',
  '131.0.72.0/22',
  '2400:cb00::/32',
  '2606:4700::/32',
  '2803:f800::/32',
  '2405:b500::/32',
  '2405:8100::/32',
  '2a06:98c0::/29',
  '2c0f:f248::/32',
];

export const TRUSTED_PROXY_KEYWORD_CLOUDFLARE = 'cloudflare';

function stripIpv6Decorations(raw: string): string | null {
  let value = raw.trim();
  const hasOpen = value.includes('[');
  const hasClose = value.includes(']');
  if (hasOpen || hasClose) {
    if (!value.startsWith('[') || !value.endsWith(']')) return null;
    const inner = value.slice(1, -1);
    if (inner.includes('[') || inner.includes(']')) return null;
    value = inner;
  }
  const zone = value.indexOf('%');
  if (zone >= 0) {
    const zoneId = value.slice(zone + 1);
    if (!/^[0-9A-Za-z._-]+$/.test(zoneId)) return null;
    value = value.slice(0, zone);
  }
  return value;
}

function parseIpv4Bytes(ip: string): Uint8Array | null {
  const parts = ip.split('.');
  if (parts.length !== 4) return null;
  const bytes = new Uint8Array(4);
  for (let i = 0; i < 4; i++) {
    const part = parts[i] ?? '';
    if (!/^\d{1,3}$/.test(part)) return null;
    if (part.length > 1 && part.startsWith('0')) return null;
    const value = Number(part);
    if (value > 255) return null;
    bytes[i] = value;
  }
  return bytes;
}

function parseIpv6Bytes(ip: string): Uint8Array | null {
  let value = ip.toLowerCase();
  if (value.length === 0) return null;
  const lastColon = value.lastIndexOf(':');
  if (lastColon >= 0 && value.slice(lastColon + 1).includes('.')) {
    const v4 = parseIpv4Bytes(value.slice(lastColon + 1));
    if (v4 === null) return null;
    const hi = (((v4[0] ?? 0) << 8) | (v4[1] ?? 0)).toString(16);
    const lo = (((v4[2] ?? 0) << 8) | (v4[3] ?? 0)).toString(16);
    value = `${value.slice(0, lastColon + 1)}${hi}:${lo}`;
  }
  const doubleColon = value.indexOf('::');
  if (doubleColon !== -1 && value.indexOf('::', doubleColon + 2) !== -1) return null;
  const headRaw = doubleColon === -1 ? value : value.slice(0, doubleColon);
  const tailRaw = doubleColon === -1 ? '' : value.slice(doubleColon + 2);
  const head = headRaw.length === 0 ? [] : headRaw.split(':');
  const tail = tailRaw.length === 0 ? [] : tailRaw.split(':');
  const total = head.length + tail.length;
  if (doubleColon === -1 && total !== 8) return null;
  if (doubleColon !== -1 && total >= 8) return null;
  const groups = [...head, ...new Array<string>(8 - total).fill('0'), ...tail];
  const bytes = new Uint8Array(16);
  for (let i = 0; i < 8; i++) {
    const group = groups[i] ?? '';
    if (!/^[0-9a-f]{1,4}$/.test(group)) return null;
    const value16 = Number.parseInt(group, 16);
    bytes[i * 2] = (value16 >> 8) & 0xff;
    bytes[i * 2 + 1] = value16 & 0xff;
  }
  return bytes;
}

function isIpv4Mapped(bytes: Uint8Array): boolean {
  if (bytes.length !== 16) return false;
  for (let i = 0; i < 10; i++) {
    if (bytes[i] !== 0) return false;
  }
  return bytes[10] === 0xff && bytes[11] === 0xff;
}

/** Parse an IPv4/IPv6 literal into bytes; IPv4-mapped IPv6 normalizes to 4 bytes. */
export function parseIpBytes(ip: string): Uint8Array | null {
  if (typeof ip !== 'string') return null;
  const trimmed = ip.trim();
  if (trimmed.length === 0) return null;
  if (trimmed.includes(':')) {
    const value = stripIpv6Decorations(trimmed);
    if (value === null || value.length === 0) return null;
    const bytes = parseIpv6Bytes(value);
    if (bytes === null) return null;
    return isIpv4Mapped(bytes) ? bytes.slice(12) : bytes;
  }
  return parseIpv4Bytes(trimmed);
}

function parsePrefixBits(raw: string, maxBits: number): number | null {
  if (!/^\d{1,3}$/.test(raw)) return null;
  const value = Number(raw);
  return value >= 0 && value <= maxBits ? value : null;
}

/** Parse an IP or CIDR entry; bare IPs become a single-host prefix. */
export function parseCidr(raw: string): ParsedCidr | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (trimmed.length === 0) return null;
  const slash = trimmed.indexOf('/');
  const ipPart = slash === -1 ? trimmed : trimmed.slice(0, slash);
  const prefixPart = slash === -1 ? null : trimmed.slice(slash + 1);
  if (ipPart.includes(':')) {
    const value = stripIpv6Decorations(ipPart);
    if (value === null || value.length === 0) return null;
    const rawBytes = parseIpv6Bytes(value);
    if (rawBytes === null) return null;
    if (isIpv4Mapped(rawBytes)) {
      const prefix = prefixPart === null ? 128 : parsePrefixBits(prefixPart, 128);
      if (prefix === null || prefix < 96) return null;
      return { family: 4, bytes: rawBytes.slice(12), prefix: prefix - 96 };
    }
    const prefix = prefixPart === null ? 128 : parsePrefixBits(prefixPart, 128);
    if (prefix === null) return null;
    return { family: 6, bytes: rawBytes, prefix };
  }
  const bytes = parseIpv4Bytes(ipPart);
  if (bytes === null) return null;
  const prefix = prefixPart === null ? 32 : parsePrefixBits(prefixPart, 32);
  if (prefix === null) return null;
  return { family: 4, bytes, prefix };
}

export function ipInCidr(ip: string, cidr: string | ParsedCidr): boolean {
  const parsed = typeof cidr === 'string' ? parseCidr(cidr) : cidr;
  if (parsed === null) return false;
  const bytes = parseIpBytes(ip);
  if (bytes === null || bytes.length !== parsed.bytes.length) return false;
  const fullBytes = parsed.prefix >> 3;
  for (let i = 0; i < fullBytes; i++) {
    if (bytes[i] !== parsed.bytes[i]) return false;
  }
  const remainingBits = parsed.prefix & 7;
  if (remainingBits === 0) return true;
  const mask = (0xff << (8 - remainingBits)) & 0xff;
  return (bytes[fullBytes]! & mask) === (parsed.bytes[fullBytes]! & mask);
}

export function expandTrustedProxyEntries(
  entries: string | readonly string[] | undefined,
): string[] {
  if (entries === undefined) return [];
  const raw = typeof entries === 'string' ? entries.split(',') : entries;
  const expanded: string[] = [];
  for (const item of raw) {
    if (typeof item !== 'string') continue;
    const trimmed = item.trim();
    if (trimmed.length === 0) continue;
    if (trimmed.toLowerCase() === TRUSTED_PROXY_KEYWORD_CLOUDFLARE) {
      expanded.push(...CLOUDFLARE_IPS);
    } else {
      expanded.push(trimmed);
    }
  }
  return expanded;
}

let trustedProxyCidrs: readonly ParsedCidr[] = [];

export type TrustedProxyEntries = string | readonly string[] | readonly ParsedCidr[] | undefined;

function isParsedCidr(value: unknown): value is ParsedCidr {
  if (typeof value !== 'object' || value === null) return false;
  const candidate = value as Partial<ParsedCidr>;
  return (
    (candidate.family === 4 || candidate.family === 6) &&
    candidate.bytes instanceof Uint8Array &&
    typeof candidate.prefix === 'number'
  );
}

/** Accept raw entries (including `cloudflare` / comma strings) or already parsed CIDRs. */
export function parseTrustedProxyCidrs(entries: TrustedProxyEntries): readonly ParsedCidr[] {
  if (entries === undefined) return [];
  const raw = typeof entries === 'string' ? [entries] : entries;
  const cidrs: ParsedCidr[] = [];
  for (const item of raw) {
    if (typeof item === 'string') {
      for (const expanded of expandTrustedProxyEntries(item)) {
        const cidr = parseCidr(expanded);
        if (cidr !== null) cidrs.push(cidr);
      }
    } else if (isParsedCidr(item)) {
      cidrs.push(item);
    }
  }
  return cidrs;
}

export function resolveTrustedProxyCidrs(entries: TrustedProxyEntries): readonly ParsedCidr[] {
  return parseTrustedProxyCidrs(entries);
}

const requestTrustedProxies = new WeakMap<IncomingMessage, readonly ParsedCidr[]>();

/** Bind a per-request trusted proxy list so concurrent gateway instances never share policy. */
export function bindRequestTrustedProxies(req: IncomingMessage, cidrs: readonly ParsedCidr[]): void {
  requestTrustedProxies.set(req, cidrs);
}

function requestPeerIsTrustedProxy(req: IncomingMessage): boolean {
  const remote = req.socket?.remoteAddress;
  if (typeof remote !== 'string' || remote.length === 0) return false;
  const bound = requestTrustedProxies.get(req);
  const cidrs = bound !== undefined ? bound : trustedProxyCidrs;
  return cidrs.some((cidr) => ipInCidr(remote, cidr));
}

/** Replace the process-wide trusted proxy CIDR list (call on gateway startup). */
export function configureTrustedProxies(entries: string | readonly string[] | undefined): void {
  trustedProxyCidrs = parseTrustedProxyCidrs(entries);
}

export function resetTrustedProxies(): void {
  trustedProxyCidrs = [];
}

export function isTrustedProxyIp(ip: string | null | undefined): boolean {
  if (typeof ip !== 'string' || ip.length === 0) return false;
  return trustedProxyCidrs.some((cidr) => ipInCidr(ip, cidr));
}

function normalizeForwardedIp(raw: string): string | null {
  const trimmed = raw.trim();
  if (trimmed.length === 0) return null;
  const bytes = parseIpBytes(trimmed);
  if (bytes === null) return null;
  if (bytes.length === 4) {
    return `${bytes[0]}.${bytes[1]}.${bytes[2]}.${bytes[3]}`;
  }
  const canonical = stripIpv6Decorations(trimmed);
  return canonical === null ? null : canonical.toLowerCase();
}

/**
 * 判断请求是否经 HTTPS 进入：优先识别直连原生 TLS（TLSSocket / encrypted /
 * `[ZR_NATIVE_TLS_SYMBOL]`），仅当 socket 对端命中受信任反代时才采信
 * `x-forwarded-proto` 首段 `https`。
 */
export function requestIsHttps(req: IncomingMessage): boolean {
  const sock = req.socket as
    | (IncomingMessage['socket'] & { encrypted?: boolean; [key: symbol]: unknown })
    | undefined;
  if (sock instanceof TLSSocket && sock.encrypted) return true;
  if (sock?.encrypted === true) return true;
  if (sock !== undefined && sock[ZR_NATIVE_TLS_SYMBOL] === true) return true;
  if (!requestPeerIsTrustedProxy(req)) return false;
  const forwarded = readHeader(req, 'x-forwarded-proto');
  if (forwarded !== undefined) {
    const first = forwarded.split(',')[0]?.trim().toLowerCase();
    if (first === 'https') return true;
  }
  return false;
}

/**
 * 客户端地址：对端不在 trustedProxies 时忽略全部转发头直接返回 socket 地址；
 * 可信反代后按 cf-connecting-ip → x-real-ip → x-forwarded-for 首跳取首个合法 IP。
 */
export function requestClientIp(req: IncomingMessage): string {
  const remote = req.socket?.remoteAddress ?? 'unknown';
  if (!requestPeerIsTrustedProxy(req)) return remote;
  const cf = normalizeForwardedIp(readHeader(req, 'cf-connecting-ip') ?? '');
  if (cf !== null) return cf;
  const real = normalizeForwardedIp(readHeader(req, 'x-real-ip') ?? '');
  if (real !== null) return real;
  const forwardedFor = readHeader(req, 'x-forwarded-for');
  if (forwardedFor !== undefined) {
    const first = normalizeForwardedIp(forwardedFor.split(',')[0] ?? '');
    if (first !== null) return first;
  }
  return remote;
}
