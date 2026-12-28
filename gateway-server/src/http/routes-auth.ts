// 认证上下文载荷、用户配额视图构造与 `/api/v1/auth/*` 路由表装配。
import { randomBytes } from 'node:crypto';

import type { MailLocale } from '../mail/templates.js';
import { hashPassword, verifyPassword } from '../master-key.js';
import { normalizePublicKeyHex } from '../peer-hub/peer-crypto.js';
import {
  LOGIN_RATE_WINDOW_MS,
  loginAccountRateLimiter,
  loginIpRateLimiter,
  otpSendRateLimiter,
  signupRateLimiter,
} from '../shared/rate-limiter.js';
import { requestClientIp } from '../shared/trusted-proxy.js';
import { StoreError } from '../store/types.js';
import type { UserRecord } from '../store/types.js';
import { checkPassword, PASSWORD_POLICY_MESSAGE } from './password-policy.js';
import { ApiError, readJsonObjectBody, sendOk } from './primitives.js';
import type { RouteContext, RouteDef } from './primitives.js';
import {
  authUserPayload,
  clearSessionCookie,
  hasBearerAuthorization,
  hashToken,
  issueSessionCookie,
  isValidEmail,
  readBearerToken,
  readSessionToken,
} from './session-guard.js';
import {
  OTP_COOLDOWN_MS,
  OTP_MAX_ATTEMPTS,
  hashOtpCode,
  issueAndSendOtp,
  loadAuthEnvironment,
} from './smtp-otp.js';
import type { AuthEnvironment } from './smtp-otp.js';

// 未知邮箱时也对一次 scrypt，抹平「邮箱是否存在」的时序侧信道（登录路径专用：
// verifyPassword 对这份 dummy 哈希每次都跑完整 scrypt）
let dummyHashPromise: Promise<string> | null = null;
function getDummyPasswordHash(): Promise<string> {
  if (dummyHashPromise === null) {
    dummyHashPromise = hashPassword(`timing-equalizer-${randomBytes(16).toString('hex')}`);
  }
  return dummyHashPromise;
}

/**
 * 非缓存的时长均衡器：每次调用现算一次真实 scrypt，消耗与
 * 密码哈希等价的 CPU/时间。getDummyPasswordHash 是进程级单次 Promise，首次之后
 * await 立即返回、不再有哈希耗时——发码与重置的防枚举分支若复用它，第二次起
 * 「邮箱不存在」的响应会显著快于真实路径，计时侧信道重新暴露；登录路径仍用缓存版。
 */
async function equalizeAuthTiming(): Promise<void> {
  await hashPassword(randomBytes(16).toString('hex'));
}

/** 顺带清理过期验证码（登录/注册路径捎带）；失败不影响主流程 */
function pruneExpiredOtpsBestEffort(ctx: RouteContext): void {
  void ctx.store.pruneExpiredOtps(Date.now()).catch(() => {});
}

/**
 * 公开策略段（匿名与登录态都带）：注册开关、邮箱验证要求、SMTP 是否已配置、
 * 两项配额默认值。控制台首屏与注册/忘记密码表单据此渲染。
 */
export interface AuthPublicPolicy {
  allowSignup: boolean;
  requireEmailVerification: boolean;
  smtpConfigured: boolean;
  maxNetworksPerUser: number;
  defaultMaxPeers: number;
}

/** /auth/me、login、signup 返回的配额视图（按有效组解析；admin 三项上限不受组约束） */
export async function buildUserQuotaPayload(
  ctx: RouteContext,
  user: UserRecord,
): Promise<{
  groupId: string;
  assignedGroupId: string;
  groupCode: string;
  groupName: string;
  groupExpiresAt: string | null;
  isExpiredFallback: boolean;
  maxNetworks: number | null;
  maxPeersPerNetwork: number;
  relayRateKbps: number;
  monthlyRelayQuotaBytes: number | null;
  usedNetworks: number;
  usedMonthlyRelayBytes: number;
}> {
  const effective = await ctx.store.resolveEffectiveUserQuota(user.id);
  const usedNetworks = (await ctx.store.listNetworksByOwner(user.id)).length;
  const isAdmin = user.role === 'admin';
  return {
    groupId: effective.group.id,
    assignedGroupId: effective.assignedGroupId,
    groupCode: effective.group.code,
    groupName: effective.group.name,
    groupExpiresAt: effective.groupExpiresAt,
    isExpiredFallback: effective.isExpiredFallback,
    // admin 建网不受组配额约束（store 同语义），maxPeersPerNetwork 仍给 64 的硬上限
    maxNetworks: isAdmin ? null : effective.group.maxNetworks,
    maxPeersPerNetwork: isAdmin ? 64 : effective.group.maxPeersPerNetwork,
    relayRateKbps: effective.group.relayRateKbps,
    monthlyRelayQuotaBytes: isAdmin ? null : effective.group.monthlyRelayQuotaBytes,
    usedNetworks,
    usedMonthlyRelayBytes: effective.monthlyRelayUsedBytes,
  };
}

/** /auth/me 的返回：匿名带公开策略；登录态另有 user 与配额视图 */
export type AuthContextPayload = AuthPublicPolicy &
  (
    | { authenticated: false }
    | {
        authenticated: true;
        user: ReturnType<typeof authUserPayload>;
        quota: Awaited<ReturnType<typeof buildUserQuotaPayload>>;
      }
  );

/** 登录/注册响应体：user + quota + 公开策略段（不含 authenticated——会话刚建立，语义自明） */
export async function buildSessionPayload(
  ctx: RouteContext,
  user: UserRecord,
  env: AuthEnvironment,
): Promise<AuthPublicPolicy & { user: ReturnType<typeof authUserPayload>; quota: Awaited<ReturnType<typeof buildUserQuotaPayload>> }> {
  return {
    user: authUserPayload(user),
    quota: await buildUserQuotaPayload(ctx, user),
    allowSignup: env.ext.allowSignup,
    requireEmailVerification: env.ext.requireEmailVerification,
    smtpConfigured: env.smtpConfigured,
    maxNetworksPerUser: env.ext.maxNetworksPerUser,
    defaultMaxPeers: env.ext.defaultMaxPeers,
  };
}

/** /auth/me 的组装：匿名带公开策略，登录态复用登录响应体并加 authenticated */
export async function buildAuthContextPayload(ctx: RouteContext, user: UserRecord | null): Promise<AuthContextPayload> {
  const env = await loadAuthEnvironment(ctx);
  if (user === null) {
    return {
      authenticated: false,
      allowSignup: env.ext.allowSignup,
      requireEmailVerification: env.ext.requireEmailVerification,
      smtpConfigured: env.smtpConfigured,
      maxNetworksPerUser: env.ext.maxNetworksPerUser,
      defaultMaxPeers: env.ext.defaultMaxPeers,
    };
  }
  return { authenticated: true, ...(await buildSessionPayload(ctx, user, env)) };
}

/** 读 body 里的 6 位数字验证码（`otpCode` 主字段，兼容 `otp` 别名）；缺失/格式错 → 400 */
function readOtpCode(body: Record<string, unknown>): string {
  const raw = body['otpCode'] ?? body['otp'];
  if (typeof raw !== 'string' || !/^\d{6}$/.test(raw)) {
    throw new ApiError(400, 'INVALID_REQUEST', 'a 6-digit verification code is required');
  }
  return raw;
}

async function handleLogin(ctx: RouteContext): Promise<void> {
  const body = await readJsonObjectBody(ctx.req);
  const email = typeof body['email'] === 'string' ? body['email'].trim().toLowerCase() : '';
  const password = typeof body['password'] === 'string' ? body['password'] : '';
  if (email.length === 0 || password.length === 0) {
    throw new ApiError(400, 'INVALID_REQUEST', 'email and password are required');
  }
  const clientIp = requestClientIp(ctx.req);
  const accountRateKey = `${clientIp}:${email}`;
  if (!loginIpRateLimiter.canConsume(clientIp) || !loginAccountRateLimiter.canConsume(accountRateKey)) {
    ctx.res.setHeader('retry-after', String(Math.ceil(LOGIN_RATE_WINDOW_MS / 1000)));
    throw new ApiError(429, 'RATE_LIMITED', 'too many login attempts, try again later');
  }
  const env = await loadAuthEnvironment(ctx);
  const user = await ctx.store.findUserByEmail(email);
  const passwordOk = await verifyPassword(password, user?.passwordHash ?? (await getDummyPasswordHash()));
  if (user === null || !passwordOk) {
    loginIpRateLimiter.tryConsume(clientIp);
    loginAccountRateLimiter.tryConsume(accountRateKey);
    throw new ApiError(401, 'INVALID_CREDENTIALS', 'invalid email or password');
  }
  if (!user.active) {
    throw new ApiError(403, 'ACCOUNT_DISABLED', 'this account has been disabled');
  }
  let ownerPermits: Record<string, string> | undefined;
  if (body['devicePublicKeyHex'] !== undefined && ctx.ownerPermits !== undefined) {
    const publicKeyHex = normalizePublicKeyHex(body['devicePublicKeyHex']);
    if (publicKeyHex === null) throw new ApiError(400, 'INVALID_REQUEST', 'invalid device public key');
    const networks = await ctx.store.listNetworksByOwner(user.id);
    const issued = ctx.ownerPermits.issue(user.id, publicKeyHex, networks.map(({ id }) => id));
    if (issued === null) throw new ApiError(429, 'RATE_LIMITED', 'too many pending owner permits');
    ownerPermits = issued;
  }
  const session = await ctx.store.createSession(user.id, env.sessionTtlMs);
  ctx.res.setHeader('set-cookie', issueSessionCookie(ctx.req, session.token));
  pruneExpiredOtpsBestEffort(ctx);
  sendOk(ctx.res, { ...await buildSessionPayload(ctx, user, env), ...(ownerPermits !== undefined ? { ownerPermits } : {}) });
}

async function handleSignup(ctx: RouteContext): Promise<void> {
  const env = await loadAuthEnvironment(ctx);
  if (!signupRateLimiter.tryConsume(requestClientIp(ctx.req))) {
    throw new ApiError(429, 'RATE_LIMITED', 'too many signup attempts, try again later');
  }
  if (!env.ext.allowSignup) {
    throw new ApiError(403, 'SIGNUP_DISABLED', 'signup is disabled on this gateway');
  }
  const body = await readJsonObjectBody(ctx.req);
  const email = typeof body['email'] === 'string' ? body['email'].trim().toLowerCase() : '';
  const password = typeof body['password'] === 'string' ? body['password'] : '';
  if (!isValidEmail(email)) {
    throw new ApiError(400, 'INVALID_REQUEST', 'a valid email is required');
  }
  if (!checkPassword(password, email)) {
    throw new ApiError(400, 'WEAK_PASSWORD', PASSWORD_POLICY_MESSAGE);
  }
  // 邮箱验证开启时先核销 signup 验证码（错码不建用户），成功即视为已验证
  let emailVerifiedAt: string | null = null;
  if (env.ext.requireEmailVerification) {
    const code = readOtpCode(body);
    try {
      await ctx.store.verifyAndConsumeEmailOtp({
        email,
        purpose: 'signup',
        codeHash: hashOtpCode(ctx.masterKey, 'signup', email, code),
        maxAttempts: OTP_MAX_ATTEMPTS,
      });
    } finally {
      await equalizeAuthTiming();
    }
    emailVerifiedAt = new Date().toISOString();
  }
  let user: UserRecord;
  const passwordHash = await hashPassword(password);
  try {
    user = await ctx.store.createUser({
      email,
      passwordHash,
      role: 'user',
      emailVerifiedAt,
    });
  } catch (error) {
    if (error instanceof StoreError && error.code === 'duplicate-email') {
      throw env.ext.requireEmailVerification
        ? new ApiError(400, 'OTP_INVALID', 'verification code is invalid or expired')
        : new ApiError(400, 'SIGNUP_FAILED', 'could not create account with these details');
    }
    throw error;
  }
  // 自动登录
  const session = await ctx.store.createSession(user.id, env.sessionTtlMs);
  ctx.res.setHeader('set-cookie', issueSessionCookie(ctx.req, session.token));
  pruneExpiredOtpsBestEffort(ctx);
  sendOk(ctx.res, await buildSessionPayload(ctx, user, env));
}

async function handleLogout(ctx: RouteContext): Promise<void> {
  if (hasBearerAuthorization(ctx.req)) {
    const bearer = readBearerToken(ctx.req);
    if (bearer !== null) {
      await ctx.store.deleteSession(hashToken(bearer));
      const cookieToken = readSessionToken(ctx.req);
      if (cookieToken !== null && cookieToken === bearer) {
        ctx.res.setHeader('set-cookie', clearSessionCookie(ctx.req));
      }
    }
  } else {
    const token = readSessionToken(ctx.req);
    if (token !== null) {
      await ctx.store.deleteSession(hashToken(token));
    }
    ctx.res.setHeader('set-cookie', clearSessionCookie(ctx.req));
  }
  sendOk(ctx.res, { loggedOut: true });
}

async function handleMe(ctx: RouteContext): Promise<void> {
  const token = hasBearerAuthorization(ctx.req) ? readBearerToken(ctx.req) : readSessionToken(ctx.req);
  let user: UserRecord | null = null;
  if (token !== null) {
    try {
      user = await ctx.store.getSessionUser(hashToken(token), Date.now());
    } catch {
      user = null;
    }
  }
  sendOk(ctx.res, await buildAuthContextPayload(ctx, user));
}

/**
 * POST /api/v1/auth/send-otp：注册 / 忘记密码发码。
 * reset_password 严格防枚举：邮箱不存在或已停用时同样返回成功，不发信不写库。
 */
async function handleSendOtp(ctx: RouteContext): Promise<void> {
  const body = await readJsonObjectBody(ctx.req);
  const email = typeof body['email'] === 'string' ? body['email'].trim().toLowerCase() : '';
  const purpose = body['purpose'];
  const locale: MailLocale = body['locale'] === 'en' ? 'en' : 'zh';
  if (!isValidEmail(email)) {
    throw new ApiError(400, 'INVALID_REQUEST', 'a valid email is required');
  }
  if (purpose !== 'signup' && purpose !== 'reset_password') {
    throw new ApiError(400, 'INVALID_REQUEST', "purpose must be 'signup' or 'reset_password'");
  }
  if (!otpSendRateLimiter.tryConsume(requestClientIp(ctx.req))) {
    throw new ApiError(429, 'RATE_LIMITED', 'too many verification code requests, try again later');
  }
  const env = await loadAuthEnvironment(ctx);
  if (!env.smtpConfigured || env.smtp === null) {
    throw new ApiError(503, 'SMTP_NOT_CONFIGURED', 'smtp is not configured on this gateway');
  }
  if (purpose === 'signup') {
    if (!env.ext.allowSignup) {
      throw new ApiError(403, 'SIGNUP_DISABLED', 'signup is disabled on this gateway');
    }
    try {
      const existing = await ctx.store.findUserByEmail(email);
      await issueAndSendOtp(ctx, env, env.smtp, email, purpose, locale, existing === null);
    } finally {
      await equalizeAuthTiming();
    }
    sendOk(ctx.res, { sent: true, cooldownSec: OTP_COOLDOWN_MS / 1000 });
    return;
  } else {
    try {
      const existing = await ctx.store.findUserByEmail(email);
      await issueAndSendOtp(ctx, env, env.smtp, email, purpose, locale, existing !== null && existing.active);
    } finally {
      await equalizeAuthTiming();
    }
  }
  sendOk(ctx.res, { sent: true, cooldownSec: OTP_COOLDOWN_MS / 1000 });
}

/**
 * POST /api/v1/auth/reset-password：忘记密码重置。验证码核销通过后改密且不留
 * keepTokenHash——该用户全部会话立即吊销；响应恒为成功，不暴露邮箱是否存在。
 */
async function handleResetPassword(ctx: RouteContext): Promise<void> {
  const clientIp = requestClientIp(ctx.req);
  if (!loginIpRateLimiter.canConsume(clientIp)) {
    ctx.res.setHeader('retry-after', String(Math.ceil(LOGIN_RATE_WINDOW_MS / 1000)));
    throw new ApiError(429, 'RATE_LIMITED', 'too many reset attempts, try again later');
  }
  const body = await readJsonObjectBody(ctx.req);
  const email = typeof body['email'] === 'string' ? body['email'].trim().toLowerCase() : '';
  const newPassword = typeof body['newPassword'] === 'string' ? body['newPassword'] : '';
  if (!isValidEmail(email)) {
    throw new ApiError(400, 'INVALID_REQUEST', 'a valid email is required');
  }
  const code = readOtpCode(body);
  if (!checkPassword(newPassword, email)) {
    throw new ApiError(400, 'WEAK_PASSWORD', PASSWORD_POLICY_MESSAGE);
  }
  try {
    await ctx.store.verifyAndConsumeEmailOtp({
      email,
      purpose: 'reset_password',
      codeHash: hashOtpCode(ctx.masterKey, 'reset_password', email, code),
      maxAttempts: OTP_MAX_ATTEMPTS,
    });
  } catch (err) {
    loginIpRateLimiter.tryConsume(clientIp);
    throw err;
  }
  const user = await ctx.store.findUserByEmail(email);
  if (user !== null && user.active) {
    await ctx.store.updateUserPassword(user.id, await hashPassword(newPassword));
  } else {
    await equalizeAuthTiming(); // 与真实改密路径的 scrypt 时长对齐（每次现算，非缓存）
  }
  sendOk(ctx.res, { reset: true });
}

export function buildAuthRoutes(): RouteDef[] {
  return [
    { method: 'POST', path: '/api/v1/auth/login', handler: handleLogin },
    { method: 'POST', path: '/api/v1/auth/signup', handler: handleSignup },
    { method: 'POST', path: '/api/v1/auth/logout', handler: handleLogout },
    { method: 'GET', path: '/api/v1/auth/me', handler: handleMe },
    { method: 'POST', path: '/api/v1/auth/send-otp', handler: handleSendOtp },
    { method: 'POST', path: '/api/v1/auth/reset-password', handler: handleResetPassword },
  ];
}
