// 网关配置解析：env 变量 → GatewayConfig，全部显式默认值与范围校验。
// 错误一律在启动期抛出（配置错了宁可起不来，也不要带病运行）。
import net from 'node:net';
import path from 'node:path';

import { isPlainObject } from './plain-object.js';
import { normalizeBaseDomain } from './pwa-tunnel/domain.js';

export interface GatewayIceServer {
  urls: string | string[];
  username?: string;
  credential?: string;
}

export interface GatewayConfig {
  /** 主 HTTP 端口，env `ZR_GATEWAY_PORT`，默认 19393 */
  port: number;
  /** 辅助 UDP 端口，env `ZR_GATEWAY_UDP_ALT_PORT`，默认 port + 1；设为 '0' 表示关闭辅助口 */
  udpAltPort: number;
  /** 对外可达的基础 URL（无末尾斜杠），env `ZR_GATEWAY_PUBLIC_URL`，可选 */
  publicUrl: string | undefined;
  /** 数据目录，env `ZR_GATEWAY_DATA_DIR`，默认 `./data` */
  dataDir: string;
  /**
   * TLS 证书目录，env `ZR_GATEWAY_CERT_DIR`，默认源码运行解析为 `<cwd>/certs`、
   * Docker 镜像设为 `/certs`；测试直接手工构造 GatewayConfig 缺省时由 startGateway
   * 隔离回落到 `<dataDir>/certs`。
   */
  certDir?: string;
  /** PostgreSQL 连接串，env `ZR_GATEWAY_DATABASE_URL`，可选（缺省用内置 SQLite） */
  databaseUrl: string | undefined;
  /** 初始管理员邮箱，env `ZR_GATEWAY_ADMIN_USER`，默认 `admin@local` */
  adminUser: string;
  /** 初始管理员密码，env `ZR_GATEWAY_ADMIN_PASSWORD`；未设置时首次初始化随机生成 16 位密码 */
  adminPassword: string | undefined;
  /** 是否开放注册，env `ZR_GATEWAY_ALLOW_SIGNUP`（只认 'true'/'1'），默认 false */
  allowSignup: boolean;
  /** 新建虚拟网络的默认成员上限，env `ZR_GATEWAY_MAX_PEERS`，默认 8，范围 2..64 */
  defaultMaxPeers: number;
  /** 普通租户建网数上限，env `ZR_GATEWAY_MAX_NETWORKS_PER_USER`，默认 3，范围 1..50 */
  maxNetworksPerUser: number;
  /** 单成员中继限速（KB/s），env `ZR_GATEWAY_RELAY_RATE_KBPS`，默认 4096，范围 64..1048576 */
  relayRateKbps: number;
  /** 容器内自动更新初始开关，env `ZR_GATEWAY_AUTO_UPDATE`（仅 'false'/'0' 为 false），默认 true */
  autoUpdateEnabled?: boolean;
  /** 受信任反代 IP 列表（env `ZR_GATEWAY_TRUSTED_PROXIES`，逗号分隔），未配则不采信代理头 */
  trustedProxies?: string[];
  /** 单 IP 最大并发未认证 WS 连接数（env `ZR_GATEWAY_MAX_PRE_AUTH_PER_IP`），缺省用 hub 默认值 16 */
  maxPreAuthPerIp?: number;
  relayAuthorityFile?: string;
  peerReconnectGraceMs?: number;
  /** Optional wildcard PWA base domain, env `ZR_GATEWAY_PWA_BASE_DOMAIN` */
  pwaBaseDomain?: string;
  /** Optional public STUN hostname/IP override for hosted PWA assignments, env `ZR_GATEWAY_PUBLIC_STUN_HOST` */
  publicStunHost?: string;
  /** Optional static ICE/TURN server entries for hosted PWA assignments, env `ZR_GATEWAY_ICE_SERVERS` */
  iceServers?: GatewayIceServer[];
  /**
   * Optional positive member-route cache TTL in milliseconds, env `ZR_GATEWAY_MEMBER_ROUTE_CACHE_TTL_MS` (0..60000).
   * Unset defaults to 3000ms for single-process SQLite and 0 (disabled) for PgStore to prevent stale cross-replica
   * misrouting when custom subdomains are reassigned across multiple processes.
   */
  memberRouteCacheTtlMs?: number;
}

type Env = Record<string, string | undefined>;

const ICE_CONTROL_RE = /[\u0000-\u001f\u007f]/;
const ICE_URL_RE = /^([a-z]+):([^\s]+)$/i;
const ICE_SCHEMES = new Set(['stun', 'stuns', 'turn', 'turns']);
const HOST_LABEL_RE = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?$/;
export const MAX_ICE_SERVERS = 16;
export const MAX_ICE_SERVERS_JSON_BYTES = 16_384;
const MAX_ICE_URLS_PER_SERVER = 8;

function isValidIceHost(host: string): boolean {
  if (host.startsWith('[') || host.endsWith(']')) {
    if (!host.startsWith('[') || !host.endsWith(']')) return false;
    const inner = host.slice(1, -1);
    return inner.length > 0 && !inner.includes('%') && net.isIPv6(inner);
  }
  if (host.includes(':')) return false;
  if (net.isIPv4(host)) return true;
  if (host.length === 0 || host.length > 253 || /^[0-9.]+$/.test(host)) return false;
  const labels = host.split('.');
  return labels.every((label) => HOST_LABEL_RE.test(label));
}

function parsePublicStunHost(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.length === 0 || trimmed.length > 253 || ICE_CONTROL_RE.test(trimmed) || /\s/.test(trimmed)) {
    throw new Error('ZR_GATEWAY_PUBLIC_STUN_HOST must be a valid hostname or IP address');
  }
  if (trimmed.startsWith('[') || trimmed.endsWith(']')) {
    if (!isValidIceHost(trimmed)) {
      throw new Error('ZR_GATEWAY_PUBLIC_STUN_HOST must be a valid hostname or IP address');
    }
    return trimmed.toLowerCase();
  }
  if (trimmed.includes(':')) {
    if (trimmed.includes('%') || !net.isIPv6(trimmed)) {
      throw new Error('ZR_GATEWAY_PUBLIC_STUN_HOST must be a valid hostname or IP address');
    }
    return `[${trimmed.toLowerCase()}]`;
  }
  if (!isValidIceHost(trimmed)) {
    throw new Error('ZR_GATEWAY_PUBLIC_STUN_HOST must be a valid hostname or IP address');
  }
  return trimmed.toLowerCase();
}

function validateIceUrl(raw: unknown, entryIndex: number): string {
  if (typeof raw !== 'string') {
    throw new Error(`ZR_GATEWAY_ICE_SERVERS[${entryIndex}].urls must contain only strings`);
  }
  const value = raw.trim();
  if (value.length === 0 || value.length > 512 || ICE_CONTROL_RE.test(value)) {
    throw new Error(`ZR_GATEWAY_ICE_SERVERS[${entryIndex}] has an invalid ICE URL`);
  }
  const match = ICE_URL_RE.exec(value);
  if (match === null) {
    throw new Error(`ZR_GATEWAY_ICE_SERVERS[${entryIndex}] has an invalid ICE URL`);
  }
  const scheme = match[1]!.toLowerCase();
  if (!ICE_SCHEMES.has(scheme)) {
    throw new Error(`ZR_GATEWAY_ICE_SERVERS[${entryIndex}] uses unsupported ICE URL scheme "${scheme}"`);
  }
  const rest = match[2]!;
  const queryAt = rest.indexOf('?');
  const authority = queryAt >= 0 ? rest.slice(0, queryAt) : rest;
  const query = queryAt >= 0 ? rest.slice(queryAt + 1) : '';
  if (authority.includes('/') || authority.includes('#') || authority.includes('@')) {
    throw new Error(`ZR_GATEWAY_ICE_SERVERS[${entryIndex}] has a malformed ICE URL authority`);
  }
  if (query.length > 0) {
    if (scheme === 'stun' || scheme === 'stuns') {
      throw new Error(`ZR_GATEWAY_ICE_SERVERS[${entryIndex}] does not allow query parameters on ${scheme}: URLs`);
    }
    if (!/^transport=(udp|tcp)$/.test(query)) {
      throw new Error(`ZR_GATEWAY_ICE_SERVERS[${entryIndex}] only allows ?transport=udp or ?transport=tcp`);
    }
  }
  let host: string;
  let portText: string | null = null;
  if (authority.startsWith('[')) {
    const close = authority.indexOf(']');
    if (close < 0) {
      throw new Error(`ZR_GATEWAY_ICE_SERVERS[${entryIndex}] has a malformed IPv6 ICE URL host`);
    }
    host = authority.slice(0, close + 1);
    const after = authority.slice(close + 1);
    if (after.length > 0) {
      if (!after.startsWith(':')) {
        throw new Error(`ZR_GATEWAY_ICE_SERVERS[${entryIndex}] has a malformed ICE URL port`);
      }
      portText = after.slice(1);
    }
  } else {
    const colon = authority.indexOf(':');
    if (colon >= 0) {
      if (authority.lastIndexOf(':') !== colon) {
        throw new Error(`ZR_GATEWAY_ICE_SERVERS[${entryIndex}] must bracket IPv6 hosts in ICE URLs`);
      }
      host = authority.slice(0, colon);
      portText = authority.slice(colon + 1);
    } else {
      host = authority;
    }
  }
  if (!isValidIceHost(host)) {
    throw new Error(`ZR_GATEWAY_ICE_SERVERS[${entryIndex}] has an invalid ICE URL host`);
  }
  if (portText !== null) {
    if (!/^[1-9]\d{0,4}$/.test(portText)) {
      throw new Error(`ZR_GATEWAY_ICE_SERVERS[${entryIndex}] has an invalid ICE URL port`);
    }
    const port = Number(portText);
    if (port < 1 || port > 65535) {
      throw new Error(`ZR_GATEWAY_ICE_SERVERS[${entryIndex}] port must be in [1, 65535]`);
    }
  }
  return value;
}

function parseIceServers(raw: string): GatewayIceServer[] | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error('ZR_GATEWAY_ICE_SERVERS must be valid JSON');
  }
  if (!Array.isArray(parsed)) {
    throw new Error('ZR_GATEWAY_ICE_SERVERS must be a JSON array');
  }
  if (parsed.length === 0) return undefined;
  if (parsed.length > MAX_ICE_SERVERS) {
    throw new Error(`ZR_GATEWAY_ICE_SERVERS must contain at most ${MAX_ICE_SERVERS} entries`);
  }
  const out: GatewayIceServer[] = [];
  for (let i = 0; i < parsed.length; i += 1) {
    const entry = parsed[i];
    if (!isPlainObject(entry)) {
      throw new Error(`ZR_GATEWAY_ICE_SERVERS[${i}] must be a JSON object`);
    }
    const rawUrls = entry['urls'];
    let urls: string | string[];
    if (typeof rawUrls === 'string') {
      urls = validateIceUrl(rawUrls, i);
    } else if (Array.isArray(rawUrls)) {
      if (rawUrls.length === 0 || rawUrls.length > MAX_ICE_URLS_PER_SERVER) {
        throw new Error(`ZR_GATEWAY_ICE_SERVERS[${i}].urls must contain 1..${MAX_ICE_URLS_PER_SERVER} URLs`);
      }
      urls = rawUrls.map((u) => validateIceUrl(u, i));
    } else {
      throw new Error(`ZR_GATEWAY_ICE_SERVERS[${i}].urls must be a string or non-empty string array`);
    }

    let username: string | undefined;
    if (entry['username'] !== undefined) {
      if (typeof entry['username'] !== 'string' || entry['username'].length === 0 || ICE_CONTROL_RE.test(entry['username'])) {
        throw new Error(`ZR_GATEWAY_ICE_SERVERS[${i}].username must be a non-empty string`);
      }
      username = entry['username'];
    }
    let credential: string | undefined;
    if (entry['credential'] !== undefined) {
      if (typeof entry['credential'] !== 'string' || entry['credential'].length === 0 || ICE_CONTROL_RE.test(entry['credential'])) {
        throw new Error(`ZR_GATEWAY_ICE_SERVERS[${i}].credential must be a non-empty string`);
      }
      credential = entry['credential'];
    }
    const hasTurnUrl = (Array.isArray(urls) ? urls : [urls]).some((url) => /^turns?:/i.test(url));
    if (hasTurnUrl) {
      if (username === undefined || credential === undefined) {
        throw new Error(`ZR_GATEWAY_ICE_SERVERS[${i}] turn or turns URLs require both username and credential`);
      }
    } else if (username !== undefined || credential !== undefined) {
      throw new Error(`ZR_GATEWAY_ICE_SERVERS[${i}] must not specify username or credential on stun-only entries`);
    }
    out.push({
      urls,
      ...(username !== undefined ? { username } : {}),
      ...(credential !== undefined ? { credential } : {}),
    });
  }
  if (Buffer.byteLength(JSON.stringify(out), 'utf8') > MAX_ICE_SERVERS_JSON_BYTES) {
    throw new Error(`ZR_GATEWAY_ICE_SERVERS serialized size must not exceed ${MAX_ICE_SERVERS_JSON_BYTES} bytes`);
  }
  return out;
}

function intInRange(env: Env, name: string, fallback: number, min: number, max: number): number {
  const raw = env[name];
  if (raw === undefined || raw === '') return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new Error(`${name} must be an integer in [${min}, ${max}], got ${JSON.stringify(raw)}`);
  }
  return value;
}

function optionalNonEmpty(env: Env, name: string): string | undefined {
  const raw = env[name];
  return raw !== undefined && raw !== '' ? raw : undefined;
}

export function resolveGatewayConfig(env: Env = process.env, cwd: string = process.cwd()): GatewayConfig {
  const port = intInRange(env, 'ZR_GATEWAY_PORT', 19393, 1, 65535);
  const udpAltRaw = env['ZR_GATEWAY_UDP_ALT_PORT'];
  let udpAltPort: number;
  if (udpAltRaw === undefined || udpAltRaw === '') {
    udpAltPort = port + 1 > 65535 ? 0 : port + 1; // 默认辅助口 = 主口 + 1，越界即关闭
  } else if (udpAltRaw === '0') {
    udpAltPort = 0; // 显式 0 = 关闭辅助口
  } else {
    udpAltPort = intInRange(env, 'ZR_GATEWAY_UDP_ALT_PORT', 0, 1, 65535);
  }

  const publicUrlRaw = optionalNonEmpty(env, 'ZR_GATEWAY_PUBLIC_URL');
  const certDirRaw = optionalNonEmpty(env, 'ZR_GATEWAY_CERT_DIR');
  const allowSignupRaw = env['ZR_GATEWAY_ALLOW_SIGNUP'];
  const autoUpdateRaw = env['ZR_GATEWAY_AUTO_UPDATE'];
  const trustedProxiesRaw = optionalNonEmpty(env, 'ZR_GATEWAY_TRUSTED_PROXIES');
  const trustedProxies =
    trustedProxiesRaw !== undefined
      ? trustedProxiesRaw.split(',').map((s) => s.trim()).filter((s) => s.length > 0)
      : undefined;
  const maxPreAuthPerIpRaw = optionalNonEmpty(env, 'ZR_GATEWAY_MAX_PRE_AUTH_PER_IP');
  const maxPreAuthPerIp =
    maxPreAuthPerIpRaw !== undefined
      ? intInRange(env, 'ZR_GATEWAY_MAX_PRE_AUTH_PER_IP', 16, 1, 65535)
      : undefined;
  const pwaBaseDomainRaw = optionalNonEmpty(env, 'ZR_GATEWAY_PWA_BASE_DOMAIN');
  let pwaBaseDomain: string | undefined;
  if (pwaBaseDomainRaw !== undefined) {
    const normalized = normalizeBaseDomain(pwaBaseDomainRaw);
    if (normalized === null) {
      throw new Error('ZR_GATEWAY_PWA_BASE_DOMAIN must be a valid DNS domain (e.g. gw.example.com)');
    }
    pwaBaseDomain = normalized;
  }
  const publicStunHostRaw = optionalNonEmpty(env, 'ZR_GATEWAY_PUBLIC_STUN_HOST');
  const publicStunHost =
    publicStunHostRaw !== undefined ? parsePublicStunHost(publicStunHostRaw) : undefined;
  const iceServersRaw = optionalNonEmpty(env, 'ZR_GATEWAY_ICE_SERVERS');
  const iceServers =
    iceServersRaw !== undefined ? parseIceServers(iceServersRaw) : undefined;

  return {
    port,
    udpAltPort,
    publicUrl: publicUrlRaw !== undefined ? publicUrlRaw.replace(/\/+$/, '') || undefined : undefined,
    dataDir: optionalNonEmpty(env, 'ZR_GATEWAY_DATA_DIR') ?? './data',
    certDir: certDirRaw !== undefined ? path.resolve(cwd, certDirRaw) : path.resolve(cwd, 'certs'),
    databaseUrl: optionalNonEmpty(env, 'ZR_GATEWAY_DATABASE_URL'),
    adminUser: optionalNonEmpty(env, 'ZR_GATEWAY_ADMIN_USER') ?? 'admin@local',
    adminPassword: optionalNonEmpty(env, 'ZR_GATEWAY_ADMIN_PASSWORD'),
    allowSignup: allowSignupRaw === 'true' || allowSignupRaw === '1',
    defaultMaxPeers: intInRange(env, 'ZR_GATEWAY_MAX_PEERS', 8, 2, 64),
    maxNetworksPerUser: intInRange(env, 'ZR_GATEWAY_MAX_NETWORKS_PER_USER', 3, 1, 50),
    relayRateKbps: intInRange(env, 'ZR_GATEWAY_RELAY_RATE_KBPS', 4096, 64, 1048576),
    autoUpdateEnabled: autoUpdateRaw !== 'false' && autoUpdateRaw !== '0',
    ...(trustedProxies !== undefined ? { trustedProxies } : {}),
    ...(maxPreAuthPerIp !== undefined ? { maxPreAuthPerIp } : {}),
    ...(optionalNonEmpty(env, 'ZR_GATEWAY_PEER_RECONNECT_GRACE_MS') !== undefined
      ? { peerReconnectGraceMs: intInRange(env, 'ZR_GATEWAY_PEER_RECONNECT_GRACE_MS', 15_000, 0, 2_147_483_647) } : {}),
    ...(optionalNonEmpty(env, 'ZR_GATEWAY_RELAY_AUTHORITY_FILE') !== undefined
      ? { relayAuthorityFile: env['ZR_GATEWAY_RELAY_AUTHORITY_FILE'] } : {}),
    ...(pwaBaseDomain !== undefined ? { pwaBaseDomain } : {}),
    ...(publicStunHost !== undefined ? { publicStunHost } : {}),
    ...(iceServers !== undefined ? { iceServers } : {}),
    ...(optionalNonEmpty(env, 'ZR_GATEWAY_MEMBER_ROUTE_CACHE_TTL_MS') !== undefined
      ? { memberRouteCacheTtlMs: intInRange(env, 'ZR_GATEWAY_MEMBER_ROUTE_CACHE_TTL_MS', 0, 0, 60_000) }
      : {}),
  };
}
