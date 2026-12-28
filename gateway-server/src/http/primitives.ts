// HTTP 层通用原语：ApiError、统一 JSON 信封（sendOk / sendError）、StoreError 映射、
// JSON 请求体读取、路由上下文契约、钩子安全执行器与迷你路由匹配器。
// 信封契约：
//   成功 { ok: true, data: T }；失败 { ok: false, error: { code, message } }。
//   HTTP 状态码与语义一致：400 参数错、401 未登录、403 无权限/账号停用/跨站拒绝、
//   404 不存在（含防枚举）、409 配额或状态冲突、429 限流/冷却/锁定、500 内部错误脱敏。
import type { IncomingMessage, ServerResponse } from 'node:http';

import type { OwnerPermits } from '../peer-hub/owner-permits.js';
import type { PwaGrantStore } from '../pwa-tunnel/grants.js';
import type { ProbeRequestFn, WildcardProbeRegistry } from '../pwa-tunnel/probe.js';
import type { SelfHostedPwaTunnel } from '../pwa-tunnel/tunnel-proxy.js';
import type {
  ApiServerConfig,
  GatewayHooks,
  GatewayRuntimeStats,
  TopologyProvider,
} from '../shared/runtime-contracts.js';
import type { GatewayStore, StoreError } from '../store/types.js';
import type { GatewayTlsBridge } from '../tls/dual-protocol-server.js';
import type { GatewayUpdateBridge } from '../update/update-manager.js';

/** HTTP 层业务拒绝：handler 抛出，dispatcher 统一转信封 */
export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = 'ApiError';
  }
}

export interface RouteContext {
  req: IncomingMessage;
  res: ServerResponse;
  store: GatewayStore;
  masterKey: Buffer;
  config: ApiServerConfig;
  runtime: GatewayRuntimeStats;
  hooks: GatewayHooks;
  ownerPermits?: OwnerPermits;
  /** 实时层拓扑提供者；未装配（无 topology 选项）时拓扑路由不注册 */
  topology?: TopologyProvider;
  /** 原生单端口 TLS 控制器；未装配时 /api/v1/admin/tls* 按未配置降级 */
  tls?: GatewayTlsBridge;
  /** 容器内热更新控制器；未装配时 /api/v1/admin/update* 与 /admin/runtime 回落只读摘要 */
  update?: GatewayUpdateBridge;
  /** Wildcard mobile PWA tunnel controller and probe dependencies */
  pwaTunnel?: {
    probeRegistry: WildcardProbeRegistry;
    tunnel?: SelfHostedPwaTunnel;
    grants?: PwaGrantStore;
    isPeerOnline?: (networkId: string, nodeId: string) => boolean;
    probeRequestFn?: ProbeRequestFn;
    getFallbackPublicPort?: () => number | null;
  };
}

export type RouteHandler = (ctx: RouteContext, params: Record<string, string>) => Promise<void>;

export interface RouteDef {
  method: string;
  /** `/api/v1/networks/:id/rotate-key` 形态的模式，`:x` 为路径参数 */
  path: string;
  handler: RouteHandler;
}

export function sendOk(res: ServerResponse, data: unknown, status = 200): void {
  if (res.headersSent) return;
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
  });
  res.end(JSON.stringify({ ok: true, data }));
}

export function sendError(res: ServerResponse, status: number, code: string, message: string): void {
  if (res.headersSent) {
    res.destroy(); // 头已发出无法改写状态码，只能断开
    return;
  }
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
  });
  res.end(JSON.stringify({ ok: false, error: { code, message } }));
}

/** StoreError → ApiError：码表钉死，未知业务码一律 404（不向客户端泄漏内部细节） */
export function storeErrorToApiError(err: StoreError): ApiError {
  switch (err.code) {
    case 'duplicate-email':
      return new ApiError(409, 'EMAIL_TAKEN', 'email already registered');
    case 'duplicate-pwa-subdomain':
      return new ApiError(409, 'DUPLICATE_PWA_SUBDOMAIN', 'pwa subdomain already in use');
    case 'quota-exceeded':
      return new ApiError(409, 'QUOTA_EXCEEDED', 'network quota exhausted');
    case 'limit-reached':
      return new ApiError(409, 'LIMIT_REACHED', 'network member limit reached');
    case 'invalid-transition':
      return new ApiError(409, 'INVALID_TRANSITION', 'member status transition not allowed');
    // 邮箱 OTP 三态：冷却（重发太快）、错码、连错锁定——锁定的验证码连正确码也拒绝
    case 'otp-cooldown':
      return new ApiError(429, 'OTP_COOLDOWN', 'a verification code was issued recently, wait before requesting another');
    case 'otp-invalid':
      return new ApiError(400, 'OTP_INVALID', 'verification code is invalid or expired');
    case 'otp-locked':
      return new ApiError(429, 'OTP_LOCKED', 'verification code locked after too many failed attempts');
    case 'last-admin':
      return new ApiError(400, 'CANNOT_REMOVE_LAST_ADMIN', 'cannot remove the last active administrator');
    case 'duplicate-group-code':
      return new ApiError(409, 'DUPLICATE_GROUP_CODE', 'group code already exists');
    case 'group-not-found':
      return new ApiError(404, 'GROUP_NOT_FOUND', 'user group not found');
    case 'cannot-delete-default-group':
      return new ApiError(400, 'CANNOT_DELETE_DEFAULT_GROUP', 'the default user group cannot be deleted');
    case 'group-in-use':
      return new ApiError(409, 'GROUP_IN_USE', 'user group still has bound users');
    case 'user-not-found':
      return new ApiError(404, 'NOT_FOUND', 'resource not found');
    default:
      return new ApiError(404, 'NOT_FOUND', 'resource not found');
  }
}

const MAX_BODY_BYTES = 256 * 1024;

/** 读 JSON 对象体；空体返回 {}；非法 JSON / 非对象 → 400 INVALID_JSON */
export async function readJsonObjectBody(
  req: IncomingMessage,
  maxBytes: number = MAX_BODY_BYTES,
): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const buf = typeof chunk === 'string' ? Buffer.from(chunk) : chunk;
    size += buf.length;
    if (size > maxBytes) {
      throw new ApiError(413, 'PAYLOAD_TOO_LARGE', 'request body too large');
    }
    chunks.push(buf);
  }
  if (chunks.length === 0) return {};
  const raw = Buffer.concat(chunks).toString('utf8').trim();
  if (raw.length === 0) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new ApiError(400, 'INVALID_JSON', 'request body must be valid JSON');
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new ApiError(400, 'INVALID_JSON', 'request body must be a JSON object');
  }
  return parsed as Record<string, unknown>;
}

/** 实时层钩子抛错只影响通知、不回滚已落库的 HTTP 操作 */
export async function runHook<Args extends unknown[]>(
  hook: ((...args: Args) => void | Promise<void>) | undefined,
  ...args: Args
): Promise<void> {
  if (hook === undefined) return;
  try {
    await hook(...args);
  } catch {
    /* 实时层故障不阻断 HTTP 响应 */
  }
}

export function matchRoute(
  routes: readonly RouteDef[],
  method: string,
  segments: readonly string[],
): { handler: RouteHandler; params: Record<string, string> } | null {
  for (const def of routes) {
    if (def.method !== method) continue;
    const pattern = def.path.split('/').filter((s) => s.length > 0);
    if (pattern.length !== segments.length) continue;
    const params: Record<string, string> = {};
    let matched = true;
    for (let i = 0; i < pattern.length; i++) {
      const pat = pattern[i] as string;
      const seg = segments[i] as string;
      if (pat.startsWith(':')) {
        params[pat.slice(1)] = seg;
      } else if (pat !== seg) {
        matched = false;
        break;
      }
    }
    if (matched) return { handler: def.handler, params };
  }
  return null;
}
