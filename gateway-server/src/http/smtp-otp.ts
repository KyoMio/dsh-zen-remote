// SMTP 配置加密编解码、投递健康统计、认证运行环境热读与邮箱 OTP 生成/哈希/派发流程。
import { createHmac, randomBytes, randomInt } from 'node:crypto';

import { sendMail } from '../mail/smtp-client.js';
import type { SmtpSecurityMode } from '../mail/smtp-client.js';
import { renderOtpEmail } from '../mail/templates.js';
import type { MailLocale } from '../mail/templates.js';
import { decryptSecret, encryptSecret } from '../master-key.js';
import { otpEmailDailyRateLimiter, otpGlobalHourlyRateLimiter } from '../shared/rate-limiter.js';
import type { EmailOtpPurpose, ExtendedSystemSettings } from '../store/types.js';
import { ApiError } from './primitives.js';
import type { RouteContext } from './primitives.js';

/** 库里 `smtp_config_enc` 密文对应的明文形态（JSON 序列化后经 encryptSecret 加密落库） */
export interface StoredSmtpConfig {
  host: string;
  port: number;
  security: SmtpSecurityMode;
  username?: string;
  password?: string;
  fromAddress: string;
  fromName?: string;
  /** 校验服务器证书，缺省 true（smtp-client 的同名语义） */
  rejectUnauthorized?: boolean;
}

/** 明文配置 → 密文（管理后端保存时用） */
export function encodeSmtpConfig(config: StoredSmtpConfig, masterKey: Buffer): string {
  return encryptSecret(JSON.stringify(config), masterKey);
}

/**
 * 密文 → 明文配置。null/空串、解密失败（钥匙不匹配）、JSON 损坏、必填字段缺失都
 * 归一为 null（视作未配置）——配置损坏降级为 503 SMTP_NOT_CONFIGURED，绝不 500 卡死登录。
 */
export function decodeSmtpConfig(smtpConfigEnc: string | null, masterKey: Buffer): StoredSmtpConfig | null {
  if (smtpConfigEnc === null || smtpConfigEnc.length === 0) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(decryptSecret(smtpConfigEnc, masterKey));
  } catch {
    return null;
  }
  if (typeof parsed !== 'object' || parsed === null) return null;
  const cfg = parsed as Partial<StoredSmtpConfig>;
  if (typeof cfg.host !== 'string' || typeof cfg.port !== 'number' || typeof cfg.fromAddress !== 'string') {
    return null;
  }
  if (cfg.security !== 'tls' && cfg.security !== 'starttls' && cfg.security !== 'none') return null;
  return {
    host: cfg.host,
    port: cfg.port,
    security: cfg.security,
    username: cfg.username,
    password: cfg.password,
    fromAddress: cfg.fromAddress,
    fromName: cfg.fromName,
    rejectUnauthorized: cfg.rejectUnauthorized,
  };
}

/** host 与 fromAddress 都非空白才算已配置（其余字段允许留空：匿名发信、无显示名） */
export function isSmtpConfigured(config: StoredSmtpConfig | null): boolean {
  return config !== null && config.host.trim().length > 0 && config.fromAddress.trim().length > 0;
}

/** auth 与账号路由共用的运行环境：扩展设置 + 解码后的 SMTP 配置 + 派生会话 TTL */
export interface AuthEnvironment {
  ext: ExtendedSystemSettings;
  smtp: StoredSmtpConfig | null;
  smtpConfigured: boolean;
  /** 登录/注册会话 TTL：sessionTtlDays * 86_400_000（钳位 1..90 天发生在 store 解析层） */
  sessionTtlMs: number;
}

/** 现场读取扩展设置并解码 SMTP 配置（volatile 语义：每次请求现读，不拍快照） */
export async function loadAuthEnvironment(ctx: RouteContext): Promise<AuthEnvironment> {
  const ext = await ctx.store.getExtendedSettings();
  const smtp = decodeSmtpConfig(ext.smtpConfigEnc, ctx.masterKey);
  return {
    ext,
    smtp,
    smtpConfigured: isSmtpConfigured(smtp),
    sessionTtlMs: ext.sessionTtlDays * 86_400_000,
  };
}

/** 验证码有效期 */
export const OTP_TTL_MS = 10 * 60_000;
/** 同 (email, purpose) 两次签发的最短间隔 */
export const OTP_COOLDOWN_MS = 60_000;
/** 连续错输该次数即锁定（store 侧 decideOtpVerify 消费该值） */
export const OTP_MAX_ATTEMPTS = 5;

/** 验证码只在 HMAC 里参与比对：masterKey 混入密钥位，库里泄露 code_hash 推不出明文码 */
export function hashOtpCode(masterKey: Buffer, purpose: EmailOtpPurpose, email: string, code: string): string {
  return createHmac('sha256', masterKey).update(`${purpose}:${email.trim().toLowerCase()}:${code}`).digest('hex');
}

/** 6 位数字随机码（randomInt 无模偏差；首位允许 0，padStart 补齐） */
export function generateOtpCode(): string {
  return randomInt(0, 1_000_000).toString().padStart(6, '0');
}

export interface SmtpDeliveryStats {
  consecutiveFailures: number;
  totalFailures: number;
  totalSuccesses: number;
  lastError: string | null;
  lastSuccessAt: string | null;
  lastFailureAt: string | null;
}

const smtpDeliveryState: SmtpDeliveryStats = {
  consecutiveFailures: 0,
  totalFailures: 0,
  totalSuccesses: 0,
  lastError: null,
  lastSuccessAt: null,
  lastFailureAt: null,
};

/** Record the outcome of an outbound transactional SMTP delivery. */
export function recordSmtpDelivery(ok: boolean, errorMessage?: string): void {
  const nowIso = new Date().toISOString();
  if (ok) {
    smtpDeliveryState.consecutiveFailures = 0;
    smtpDeliveryState.totalSuccesses += 1;
    smtpDeliveryState.lastError = null;
    smtpDeliveryState.lastSuccessAt = nowIso;
    return;
  }
  smtpDeliveryState.consecutiveFailures += 1;
  smtpDeliveryState.totalFailures += 1;
  smtpDeliveryState.lastError = errorMessage ?? 'smtp delivery failed';
  smtpDeliveryState.lastFailureAt = nowIso;
}

/** Return a snapshot of SMTP delivery health metrics. */
export function getSmtpDeliveryStats(): SmtpDeliveryStats {
  return { ...smtpDeliveryState };
}

function summarizeMailError(err: unknown): string {
  if (err instanceof Error) {
    const code = (err as { code?: unknown }).code;
    return typeof code === 'string' && code.length > 0 ? `${code}: ${err.message}` : err.message;
  }
  return String(err);
}

/** Signup delivery is detached; other purposes report sanitized SMTP failures. */
export async function issueAndSendOtp(
  ctx: RouteContext,
  env: AuthEnvironment,
  smtp: StoredSmtpConfig,
  email: string,
  purpose: EmailOtpPurpose,
  locale: MailLocale,
  deliver = true,
): Promise<void> {
  const emailKey = email.trim().toLowerCase();
  const emailDomain = emailKey.includes('@') ? emailKey.slice(emailKey.indexOf('@') + 1) : 'unknown';
  const releaseEmail = otpEmailDailyRateLimiter.reserve(emailKey);
  if (releaseEmail === null) {
    throw new ApiError(429, 'RATE_LIMITED', 'too many verification code requests, try again later');
  }
  const releaseGlobal = otpGlobalHourlyRateLimiter.reserve('global');
  if (releaseGlobal === null) {
    releaseEmail();
    throw new ApiError(429, 'RATE_LIMITED', 'too many verification code requests, try again later');
  }
  // Undelivered codes are outside the six-digit input space.
  const code = deliver ? generateOtpCode() : randomBytes(32).toString('hex');
  try {
    await ctx.store.issueEmailOtp({
      email,
      purpose,
      codeHash: hashOtpCode(ctx.masterKey, purpose, email, code),
      ttlMs: OTP_TTL_MS,
      cooldownMs: OTP_COOLDOWN_MS,
    });
  } catch (err) {
    releaseGlobal();
    releaseEmail();
    throw err;
  }
  if (!deliver) {
    releaseGlobal();
    return;
  }
  const rendered = renderOtpEmail({
    locale,
    purpose,
    code,
    ttlMinutes: OTP_TTL_MS / 60_000,
    publicUrl: env.ext.publicUrl ?? ctx.config.publicUrl,
  });
  const delivery = sendMail(smtp, { to: email, subject: rendered.subject, text: rendered.text });
  if (purpose === 'signup') {
    void delivery.then(
      () => recordSmtpDelivery(true),
      (err: unknown) => {
        const message = summarizeMailError(err);
        recordSmtpDelivery(false, message);
        console.error('Signup verification email delivery failed');
        console.warn(JSON.stringify({
          ts: new Date().toISOString(),
          level: 'error',
          event: 'smtp_delivery_failed',
          purpose,
          emailDomain,
          smtpHost: smtp.host,
          error: message,
        }));
      },
    );
  } else {
    try {
      await delivery;
      recordSmtpDelivery(true);
    } catch (err) {
      const message = summarizeMailError(err);
      recordSmtpDelivery(false, message);
      releaseGlobal();
      releaseEmail();
      await ctx.store.clearEmailOtp?.(email, purpose).catch(() => {});
      console.error(JSON.stringify({
        ts: new Date().toISOString(),
        level: 'error',
        event: 'smtp_delivery_failed',
        purpose,
        emailDomain,
        smtpHost: smtp.host,
        error: message,
      }));
      throw new ApiError(502, 'SMTP_SEND_FAILED', 'failed to send the verification email');
    }
  }
}
