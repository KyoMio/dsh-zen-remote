// 内存滑动窗限流器与认证/OTP 进程级限流单例。
// 位于中立基础层（shared/），零外部模块依赖，供 http/ 与 pwa-tunnel/ 复用。

/** 同 IP 发码滑动窗宽度 */
export const OTP_IP_WINDOW_MS = 15 * 60_000;
/** 同 IP 窗内最多发码次数（send-otp 与换绑邮箱申请共用一个计数器） */
export const OTP_IP_MAX_REQUESTS = 20;

/** 全表清扫的触发周期（每 N 次 tryConsume 扫一次，均摊 O(1)） */
const RATE_LIMITER_SWEEP_INTERVAL = 64;

/**
 * 按键（来源 IP）的内存滑动窗限流器：窗口内第 maxRequests 次起拒绝。
 * 每次消费惰性剔除过期时间戳，并低频全表清扫空键，长期运行内存不无限增长。
 */
export class SlidingWindowRateLimiter {
  private readonly hits = new Map<string, Array<{ at: number }>>();
  private calls = 0;

  constructor(
    private readonly windowMs: number,
    private readonly maxRequests: number,
    private readonly maxKeys = 50_000,
  ) {}

  /** 仅检视当前窗口是否仍有余量（不消耗计数，用于先验防爆破拦截） */
  canConsume(key: string, now: number = Date.now()): boolean {
    const fresh = (this.hits.get(key) ?? []).filter((e) => e.at > now - this.windowMs);
    return fresh.length < this.maxRequests;
  }

  /**
   * 预留一次配额并返回精确回滚闭包（仅撤回本次条目）；窗口已满返回 null。
   * 供「先占配额、后写库/发信，失败精确退还」路径使用。
   */
  reserve(key: string, now: number = Date.now()): (() => void) | null {
    this.calls += 1;
    if (this.calls % RATE_LIMITER_SWEEP_INTERVAL === 0) this.sweep(now);
    if (!this.hits.has(key) && this.hits.size >= this.maxKeys) {
      this.sweep(now);
      while (this.hits.size >= this.maxKeys) {
        const oldest = this.hits.keys().next().value;
        if (oldest === undefined) break;
        this.hits.delete(oldest);
      }
    }
    const fresh = (this.hits.get(key) ?? []).filter((e) => e.at > now - this.windowMs);
    if (fresh.length >= this.maxRequests) {
      this.hits.set(key, fresh);
      return null;
    }
    const entry = { at: now };
    fresh.push(entry);
    this.hits.set(key, fresh);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const current = this.hits.get(key);
      if (current === undefined) return;
      const idx = current.indexOf(entry);
      if (idx >= 0) {
        current.splice(idx, 1);
        if (current.length === 0) this.hits.delete(key);
      }
    };
  }

  /** 窗口内配额未满则记账并放行（true）；已满直接拒绝（false，拒绝不计入窗口） */
  tryConsume(key: string, now: number = Date.now()): boolean {
    return this.reserve(key, now) !== null;
  }

  /** 清空全部计数（测试隔离用） */
  clear(): void {
    this.hits.clear();
    this.calls = 0;
  }

  /** 全表清扫：删空键、缩列表，防止长期运行内存无限增长 */
  private sweep(now: number): void {
    for (const [key, hits] of this.hits) {
      const fresh = hits.filter((e) => e.at > now - this.windowMs);
      if (fresh.length === 0) this.hits.delete(key);
      else this.hits.set(key, fresh);
    }
  }
}

/** send-otp 与换绑邮箱申请共用的发码限流器（同一进程一个网关，进程级单例） */
export const otpSendRateLimiter = new SlidingWindowRateLimiter(OTP_IP_WINDOW_MS, OTP_IP_MAX_REQUESTS);
export const signupRateLimiter = new SlidingWindowRateLimiter(OTP_IP_WINDOW_MS, OTP_IP_MAX_REQUESTS);

export const LOGIN_RATE_WINDOW_MS = 15 * 60_000;
export const LOGIN_IP_MAX_ATTEMPTS = 20;
export const LOGIN_ACCOUNT_MAX_ATTEMPTS = 10;

/** 登录防爆破限流器：按客户端 IP 与 (IP, 归一化邮箱) 双维度限制错密尝试 */
export const loginIpRateLimiter = new SlidingWindowRateLimiter(LOGIN_RATE_WINDOW_MS, LOGIN_IP_MAX_ATTEMPTS);
export const loginAccountRateLimiter = new SlidingWindowRateLimiter(LOGIN_RATE_WINDOW_MS, LOGIN_ACCOUNT_MAX_ATTEMPTS);

export const OTP_EMAIL_DAILY_WINDOW_MS = 24 * 60 * 60_000;
export const OTP_EMAIL_DAILY_MAX = 10;
export const OTP_GLOBAL_HOURLY_WINDOW_MS = 60 * 60_000;
export const OTP_GLOBAL_HOURLY_MAX = 200;

/** 跨目的单邮箱 24h 发信上限与全局 1h 熔断器（仅在真实发信前检查并消耗） */
export const otpEmailDailyRateLimiter = new SlidingWindowRateLimiter(OTP_EMAIL_DAILY_WINDOW_MS, OTP_EMAIL_DAILY_MAX);
export const otpGlobalHourlyRateLimiter = new SlidingWindowRateLimiter(OTP_GLOBAL_HOURLY_WINDOW_MS, OTP_GLOBAL_HOURLY_MAX);
