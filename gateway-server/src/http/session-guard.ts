// HTTP 会话与鉴权守卫：Cookie 会话签发/清理、Bearer 提取、同源写保护（CSRF 防御）、
// 普通用户与管理员双轨鉴权（requireUser / requireAdmin）、公开用户视图及基础校验。
// 会话：浏览器保存 32B 随机令牌 hex（Cookie `zr_gw_session`），库里只存其 sha256。
// 同源写保护：POST/PUT/PATCH/DELETE 一律先过 CSRF 检查——桌面端/CLI 不带 Origin 与
// Sec-Fetch-Site，放行；可辨认的跨站（Sec-Fetch-Site: cross-site 或 Origin host
// 与请求 Host 不一致）一律 403，与宿主 webServer 的同源门同一套语义。
import { createHash } from 'node:crypto';
import type { IncomingMessage } from 'node:http';

import { requestIsHttps } from '../shared/trusted-proxy.js';
import { DEFAULT_GROUP_ID, constantTimeEqualText } from '../store/types.js';
import type { UserRecord, UserRole } from '../store/types.js';
import { ApiError } from './primitives.js';
import type { RouteContext } from './primitives.js';

function readHeader(req: IncomingMessage, name: string): string | undefined {
  const value = req.headers[name];
  return Array.isArray(value) ? value[0] : value;
}

export const SESSION_COOKIE_NAME = 'zr_gw_session';

export function readSessionToken(req: IncomingMessage): string | null {
  const header = readHeader(req, 'cookie');
  if (typeof header !== 'string') return null;
  for (const part of header.split(';')) {
    const eq = part.indexOf('=');
    if (eq < 0) continue;
    if (part.slice(0, eq).trim() === SESSION_COOKIE_NAME) {
      const token = part.slice(eq + 1).trim();
      return token.length > 0 ? token : null;
    }
  }
  return null;
}

export function hashToken(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

export function issueSessionCookie(req: IncomingMessage, token: string): string {
  const secure = requestIsHttps(req) ? '; Secure' : '';
  return `${SESSION_COOKIE_NAME}=${token}; HttpOnly; Path=/; SameSite=Strict${secure}`;
}

export function clearSessionCookie(req: IncomingMessage): string {
  const secure = requestIsHttps(req) ? '; Secure' : '';
  return `${SESSION_COOKIE_NAME}=; HttpOnly; Path=/; Max-Age=0${secure}`;
}

const WRITE_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

/**
 * 可辨认的跨站写请求判定：Sec-Fetch-Site: cross-site，或 Origin host 与请求 Host
 * 不一致（`Origin: null` / 解析失败也视为跨站）。两个头都缺 → 桌面端/CLI 形态，放行。
 */
export function isCrossSiteWrite(req: IncomingMessage): boolean {
  if (!WRITE_METHODS.has(req.method ?? '')) return false;
  if (readHeader(req, 'sec-fetch-site')?.toLowerCase() === 'cross-site') return true;
  const origin = readHeader(req, 'origin');
  if (origin === undefined || origin.length === 0) return false;
  let originHost: string;
  try {
    originHost = new URL(origin).host.toLowerCase();
  } catch {
    return true;
  }
  const host = (readHeader(req, 'host') ?? '').toLowerCase();
  return host.length === 0 || originHost !== host;
}

export async function requireUser(ctx: RouteContext): Promise<UserRecord> {
  if (hasBearerAuthorization(ctx.req)) {
    const bearer = readBearerToken(ctx.req);
    if (bearer === null) throw new ApiError(401, 'UNAUTHENTICATED', 'login required');
    const user = await ctx.store.getSessionUser(hashToken(bearer), Date.now());
    if (user !== null) return user;
    throw new ApiError(401, 'UNAUTHENTICATED', 'login required');
  }
  const token = readSessionToken(ctx.req);
  if (token !== null) {
    const user = await ctx.store.getSessionUser(hashToken(token), Date.now());
    if (user !== null) {
      return user;
    }
  }
  throw new ApiError(401, 'UNAUTHENTICATED', 'login required');
}

/** Bearer 通道放行的内置系统管理员 id：路由用它区分「真实账号」与「API Key 身份」（如豁免自我保护） */
export const SYSTEM_API_ADMIN_ID = '__admin_api_key__';

/** Bearer 通道的内置管理员身份：只存在于请求处理期，不落库、无口令可登录 */
const SYSTEM_API_ADMIN: UserRecord = {
  id: SYSTEM_API_ADMIN_ID,
  email: 'api-key@system',
  passwordHash: '',
  role: 'admin',
  active: true,
  groupId: DEFAULT_GROUP_ID,
  groupExpiresAt: null,
  emailVerifiedAt: null,
  createdAt: '1970-01-01T00:00:00.000Z',
};

/** 读 Authorization 头里的 Bearer 令牌（前缀不区分大小写）；无该头或非 Bearer 形态返回 null */
export function readBearerToken(req: IncomingMessage): string | null {
  const header = readHeader(req, 'authorization');
  if (header === undefined) return null;
  const trimmed = header.trim();
  if (!/^Bearer\s+/i.test(trimmed)) return null;
  const token = trimmed.replace(/^Bearer\s+/i, '').trim();
  return token.length > 0 ? token : null;
}

/** Whether an Authorization header presents the Bearer scheme (even with an empty token). */
export function hasBearerAuthorization(req: IncomingMessage): boolean {
  const header = readHeader(req, 'authorization');
  if (typeof header !== 'string') return false;
  return /^Bearer(?:\s|$)/i.test(header.trim());
}

/**
 * 管理员双轨鉴权：
 * 1. `Authorization: Bearer <key>` 在场时只走 API Key 通道——sha256 + 常数时间比对
 *    extendedSettings.adminApiKeyHash，命中即以内置系统管理员身份放行（免疫 CSRF，
 *    绝不回退 Cookie）；缺失/未配置/不匹配一律 401 INVALID_API_KEY。
 * 2. 无 Bearer 头时沿用 Cookie 会话并要求 role === 'admin'。
 */
export async function requireAdmin(ctx: RouteContext): Promise<UserRecord> {
  if (hasBearerAuthorization(ctx.req)) {
    const bearer = readBearerToken(ctx.req);
    if (bearer === null) {
      throw new ApiError(401, 'INVALID_API_KEY', 'invalid admin API key');
    }
    const { adminApiKeyHash } = await ctx.store.getExtendedSettings();
    if (adminApiKeyHash === null || !constantTimeEqualText(hashToken(bearer), adminApiKeyHash)) {
      throw new ApiError(401, 'INVALID_API_KEY', 'invalid admin API key');
    }
    return SYSTEM_API_ADMIN;
  }
  const user = await requireUser(ctx);
  if (user.role !== 'admin') {
    throw new ApiError(403, 'FORBIDDEN', 'admin role required');
  }
  return user;
}

/** 客户端可见的用户形态：永不携带 passwordHash */
export function publicUser(user: UserRecord): { id: string; email: string; role: UserRole } {
  return { id: user.id, email: user.email, role: user.role };
}

/** 认证上下文（/auth/me、login、signup、换绑邮箱响应）里的用户形态：publicUser + 验证时刻 */
export function authUserPayload(user: UserRecord): {
  id: string;
  email: string;
  role: UserRole;
  emailVerifiedAt: string | null;
} {
  return { ...publicUser(user), emailVerifiedAt: user.emailVerifiedAt };
}

export function isValidEmail(email: string): boolean {
  if (email.length < 3 || email.length > 254) return false;
  const at = email.indexOf('@');
  if (at <= 0 || at === email.length - 1) return false;
  if (/\s/.test(email) || email.includes('@', at + 1)) return false;
  return true;
}

/** 解析当前会话令牌（Bearer 优先，其次 Cookie）并做 sha256；无令牌返回 null。供改密时传 keepTokenHash */
export function currentSessionTokenHash(req: IncomingMessage): string | null {
  if (hasBearerAuthorization(req)) {
    const bearer = readBearerToken(req);
    return bearer === null ? null : hashToken(bearer);
  }
  const token = readSessionToken(req);
  return token === null ? null : hashToken(token);
}
