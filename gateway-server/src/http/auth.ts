/**
 * @deprecated 兼容聚合导出层（barrel）。
 * 原 `http/auth.ts` 已按架构层级拆分为 7 个职责单一的子模块，新增代码请直接导入目标模块：
 * - 运行时与拓扑契约：`../shared/runtime-contracts.js`
 * - IP/CIDR 与可信代理：`../shared/trusted-proxy.js`
 * - 滑动窗限流器与单例：`../shared/rate-limiter.js`
 * - HTTP 信封与路由原语：`./primitives.js`
 * - 会话 Cookie/Bearer/CSRF 守卫：`./session-guard.js`
 * - SMTP 配置编解码与 OTP 派发：`./smtp-otp.js`
 * - 认证载荷与 `/api/v1/auth/*` 路由：`./routes-auth.js`
 *
 * 本文件仅保留纯 re-export 以维持既有测试与下游回迁兼容，严禁在此添加业务逻辑或状态声明。
 */

export { NOOP_RUNTIME_STATS } from '../shared/runtime-contracts.js';
export type {
  ApiServerConfig,
  GatewayHooks,
  GatewayRuntimeMeta,
  GatewayRuntimeStats,
  MemberChangedEvent,
  NetworkTopologySnapshot,
  RuntimeStatsSnapshot,
  TopologyLink,
  TopologyMemberRow,
  TopologyProvider,
  TopologyPwaTunnelSummary,
} from '../shared/runtime-contracts.js';

export {
  CLOUDFLARE_IPS,
  TRUSTED_PROXY_KEYWORD_CLOUDFLARE,
  bindRequestTrustedProxies,
  configureTrustedProxies,
  expandTrustedProxyEntries,
  ipInCidr,
  isTrustedProxyIp,
  parseCidr,
  parseIpBytes,
  parseTrustedProxyCidrs,
  requestClientIp,
  requestIsHttps,
  resetTrustedProxies,
  resolveTrustedProxyCidrs,
} from '../shared/trusted-proxy.js';
export type {
  IpFamily,
  ParsedCidr,
  TrustedProxyEntries,
} from '../shared/trusted-proxy.js';

export {
  LOGIN_ACCOUNT_MAX_ATTEMPTS,
  LOGIN_IP_MAX_ATTEMPTS,
  LOGIN_RATE_WINDOW_MS,
  OTP_EMAIL_DAILY_MAX,
  OTP_EMAIL_DAILY_WINDOW_MS,
  OTP_GLOBAL_HOURLY_MAX,
  OTP_GLOBAL_HOURLY_WINDOW_MS,
  OTP_IP_MAX_REQUESTS,
  OTP_IP_WINDOW_MS,
  SlidingWindowRateLimiter,
  loginAccountRateLimiter,
  loginIpRateLimiter,
  otpEmailDailyRateLimiter,
  otpGlobalHourlyRateLimiter,
  otpSendRateLimiter,
  signupRateLimiter,
} from '../shared/rate-limiter.js';

export {
  ApiError,
  matchRoute,
  readJsonObjectBody,
  runHook,
  sendError,
  sendOk,
  storeErrorToApiError,
} from './primitives.js';
export type {
  RouteContext,
  RouteDef,
  RouteHandler,
} from './primitives.js';

export {
  SESSION_COOKIE_NAME,
  SYSTEM_API_ADMIN_ID,
  authUserPayload,
  clearSessionCookie,
  currentSessionTokenHash,
  hasBearerAuthorization,
  hashToken,
  isCrossSiteWrite,
  isValidEmail,
  issueSessionCookie,
  publicUser,
  readBearerToken,
  readSessionToken,
  requireAdmin,
  requireUser,
} from './session-guard.js';

export {
  OTP_COOLDOWN_MS,
  OTP_MAX_ATTEMPTS,
  OTP_TTL_MS,
  decodeSmtpConfig,
  encodeSmtpConfig,
  generateOtpCode,
  getSmtpDeliveryStats,
  hashOtpCode,
  isSmtpConfigured,
  issueAndSendOtp,
  loadAuthEnvironment,
  recordSmtpDelivery,
} from './smtp-otp.js';
export type {
  AuthEnvironment,
  SmtpDeliveryStats,
  StoredSmtpConfig,
} from './smtp-otp.js';

export {
  buildAuthContextPayload,
  buildAuthRoutes,
  buildSessionPayload,
  buildUserQuotaPayload,
} from './routes-auth.js';
export type {
  AuthContextPayload,
  AuthPublicPolicy,
} from './routes-auth.js';
