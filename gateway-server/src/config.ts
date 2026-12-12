// 网关配置解析：env 变量 → GatewayConfig，全部显式默认值与范围校验。
// 错误一律在启动期抛出（配置错了宁可起不来，也不要带病运行）。
import path from 'node:path';

import { normalizeBaseDomain } from './pwa-tunnel/domain.js';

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
}

type Env = Record<string, string | undefined>;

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
  };
}
