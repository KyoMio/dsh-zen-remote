// GatewayStore 窄接口：屏蔽同步 SQLite 与异步 PostgreSQL 的差异，所有方法返回 Promise。
// 入网判定与成员状态迁移的决策逻辑在本文件以纯函数给出（decideJoinAttempt / decideTransition），
// sqlite-store 与 pg-store 都必须走同一份决策——同一语义不允许两套实现各自漂移。
import { timingSafeEqual } from 'node:crypto';

export type UserRole = 'admin' | 'user';

export type AdmissionMode = 'key' | 'manual' | 'both';

export type MemberStatus = 'pending' | 'authorized' | 'paused' | 'mismatch' | 'revoked';

export type NatType = 'cone' | 'symmetric' | 'public' | 'unknown';

export type TransitionAction = 'approve' | 'reject' | 'pause' | 'resume' | 'repin';

/** 数据库里的 status 字符串 → MemberStatus（CHECK 约束之外的值视为数据损坏，直接抛错） */
export function decodeMemberStatus(value: string): MemberStatus {
  switch (value) {
    case 'pending':
    case 'authorized':
    case 'paused':
    case 'mismatch':
    case 'revoked':
      return value;
    default:
      throw new Error(`unknown member status in database: ${value}`);
  }
}

/**
 * 占席状态集合：authorized / paused / mismatch 各占一席；
 * pending（待审批）与 revoked（已吊销）不占席。两个 store 的容量计数 SQL 与
 * REST 设备表展示共用同一口径，禁止各处自写字面量漂移。
 */
export const SEAT_OCCUPYING_STATUSES: ReadonlyArray<MemberStatus> = ['authorized', 'paused', 'mismatch'];

/**
 * 对外（HTTP）可见的系统动态设置：只有 4 个基础键。扩展内部字段（SMTP 密文、
 * admin API 哈希等）绝不出现在这里——getSettings / updateSettings 只读写它们。
 */
export interface SystemSettings {
  allowSignup: boolean;
  maxNetworksPerUser: number;
  defaultMaxPeers: number;
  relayRateKbps: number;
}

/** 空库首次播种/缺省合并用的默认值（与 resolveGatewayConfig 的默认一致） */
export const DEFAULT_SETTINGS: SystemSettings = {
  allowSignup: false,
  maxNetworksPerUser: 3,
  defaultMaxPeers: 8,
  relayRateKbps: 4096,
};

/**
 * 存储层完整设置：4 个基础键 + 7 个扩展键。扩展键只经
 * getExtendedSettings / updateExtendedSettings 读写，调用方（管理后端）
 * 自行保证密文/哈希不进 HTTP 响应。
 */
export interface ExtendedSystemSettings extends SystemSettings {
  requireEmailVerification: boolean;
  publicUrl: string | null;
  /** 管理端登录会话有效期（天）；钳位 1..90，默认 7（与 auth.ts 的 7 天会话默认一致） */
  sessionTtlDays: number;
  smtpConfigEnc: string | null;
  adminApiKeyHash: string | null;
  adminApiKeyPrefix: string | null;
  adminApiKeyCreatedAt: string | null;
  /**
   * 原生单端口 TLS 三态开关：
   * - `null`：尚未配置（首次启动若 certDir 存在配对有效默认证书则自动开并持久化为 `true`，否则维持明文）
   * - `true`：已启用（重启若证书缺失或损坏必须 Fail-Closed 拒绝启动；仅过期证书允许启动 HTTPS）
   * - `false`：已显式关闭（即使存在证书也保持明文 HTTP，不自动开启）
   */
  tlsEnabled: boolean | null;
  /** 证书目录内激活的证书链文件名（单段安全文件名，默认 `fullchain.pem`） */
  tlsCertFile: string;
  /** 证书目录内激活的私钥文件名（单段安全文件名，默认 `privkey.pem`） */
  tlsKeyFile: string;
  /** 容器内自动热更新总开关（默认 true；首配支持 ZR_GATEWAY_AUTO_UPDATE=false|0） */
  autoUpdateEnabled: boolean;
  /** 网关全局强制中转开关（默认 false；开启后跳过打洞/STUN 并通知在线节点切中转） */
  forceRelay: boolean;
  /** 高级参数 JSON（键 advanced_tuning；null = 全量使用默认推荐值） */
  advancedTuningJson: string | null;
  pwaTunnelEnabled: boolean;
  pwaBaseDomain: string | null;
  pwaExternalProxyVerifiedBase: string | null;
  pwaExternalProxyVerifiedAt: string | null;
  pwaAllowUserSubdomain: boolean;
}

export type ExtendedSettingsPatch = Partial<ExtendedSystemSettings>;

/** 扩展键的空库默认值（sessionTtlDays 与 SPEC 5.2.1 / auth.ts 的 7 天一致） */
export const DEFAULT_EXTENDED_SETTINGS: ExtendedSystemSettings = {
  ...DEFAULT_SETTINGS,
  requireEmailVerification: false,
  publicUrl: null,
  sessionTtlDays: 7,
  smtpConfigEnc: null,
  adminApiKeyHash: null,
  adminApiKeyPrefix: null,
  adminApiKeyCreatedAt: null,
  tlsEnabled: null,
  tlsCertFile: 'fullchain.pem',
  tlsKeyFile: 'privkey.pem',
  autoUpdateEnabled: true,
  forceRelay: false,
  advancedTuningJson: null,
  pwaTunnelEnabled: false,
  pwaBaseDomain: null,
  pwaExternalProxyVerifiedBase: null,
  pwaExternalProxyVerifiedAt: null,
  pwaAllowUserSubdomain: true,
};

/** 三项配额键：settings ↔ 默认组双向同步只同步这三个键 */
export const QUOTA_SETTINGS_KEYS: ReadonlyArray<keyof SystemSettings> = [
  'maxNetworksPerUser',
  'defaultMaxPeers',
  'relayRateKbps',
];

/** 基础 4 键的 camelCase → snake_case 映射（getSettings / updateSettings 只碰这些键） */
export const BASE_SETTINGS_KEYS: Readonly<Record<keyof SystemSettings, string>> = {
  allowSignup: 'allow_signup',
  maxNetworksPerUser: 'max_networks_per_user',
  defaultMaxPeers: 'default_max_peers',
  relayRateKbps: 'relay_rate_kbps',
};

/** 全部扩展设置的 camelCase → snake_case 键映射，两个 store 共用 */
export const SETTINGS_KEYS: Readonly<Record<keyof ExtendedSystemSettings, string>> = {
  ...BASE_SETTINGS_KEYS,
  requireEmailVerification: 'require_email_verification',
  publicUrl: 'public_url',
  sessionTtlDays: 'session_ttl_days',
  smtpConfigEnc: 'smtp_config_enc',
  adminApiKeyHash: 'admin_api_key_hash',
  adminApiKeyPrefix: 'admin_api_key_prefix',
  adminApiKeyCreatedAt: 'admin_api_key_created_at',
  tlsEnabled: 'tls_enabled',
  tlsCertFile: 'tls_cert_file',
  tlsKeyFile: 'tls_key_file',
  autoUpdateEnabled: 'auto_update_enabled',
  forceRelay: 'force_relay',
  advancedTuningJson: 'advanced_tuning',
  pwaTunnelEnabled: 'pwa_tunnel_enabled',
  pwaBaseDomain: 'pwa_base_domain',
  pwaExternalProxyVerifiedBase: 'pwa_ext_verified_base',
  pwaExternalProxyVerifiedAt: 'pwa_ext_verified_at',
  pwaAllowUserSubdomain: 'pwa_allow_user_subdomain',
};

/** settings 值统一以字符串存 key-value 表（null 存空串，读取时空串解析回 null） */
export function encodeSettingsValue(value: boolean | number | string | null): string {
  if (typeof value === 'boolean') return value ? 'true' : 'false';
  if (value === null) return '';
  return String(value);
}

/** key-value 行 → SystemSettings（只解析基础 4 键，缺省键回退 DEFAULT_SETTINGS） */
export function parseSettingsRows(rows: ReadonlyArray<Record<string, unknown>>): SystemSettings {
  const map = settingsRowMap(rows);
  const num = (key: keyof SystemSettings, fallback: number): number => {
    const raw = map.get(BASE_SETTINGS_KEYS[key]);
    if (raw === undefined) return fallback;
    const parsed = Number(raw);
    return Number.isFinite(parsed) ? parsed : fallback;
  };
  return {
    allowSignup: map.get(BASE_SETTINGS_KEYS.allowSignup) === 'true',
    maxNetworksPerUser: num('maxNetworksPerUser', DEFAULT_SETTINGS.maxNetworksPerUser),
    defaultMaxPeers: num('defaultMaxPeers', DEFAULT_SETTINGS.defaultMaxPeers),
    relayRateKbps: num('relayRateKbps', DEFAULT_SETTINGS.relayRateKbps),
  };
}

/**
 * key-value 行 → ExtendedSystemSettings（全 11 键）。扩展键缺行按
 * DEFAULT_EXTENDED_SETTINGS 回填；sessionTtlDays 按 SPEC 5.4.3 钳位到 1..90、缺省 7。
 */
export function parseExtendedSettingsRows(rows: ReadonlyArray<Record<string, unknown>>): ExtendedSystemSettings {
  const map = settingsRowMap(rows);
  const num = (key: keyof ExtendedSystemSettings, fallback: number): number => {
    const raw = map.get(SETTINGS_KEYS[key]);
    if (raw === undefined) return fallback;
    const parsed = Number(raw);
    return Number.isFinite(parsed) ? parsed : fallback;
  };
  // 可空字符串键：缺行或空串都解析为 null（encodeSettingsValue 把 null 编码为空串）
  const text = (key: keyof ExtendedSystemSettings): string | null => {
    const raw = map.get(SETTINGS_KEYS[key]);
    return raw === undefined || raw.length === 0 ? null : raw;
  };
  const triBool = (key: keyof ExtendedSystemSettings): boolean | null => {
    const raw = map.get(SETTINGS_KEYS[key]);
    if (raw === 'true') return true;
    if (raw === 'false') return false;
    return null;
  };
  return {
    ...parseSettingsRows(rows),
    requireEmailVerification: map.get(SETTINGS_KEYS.requireEmailVerification) === 'true',
    publicUrl: text('publicUrl'),
    sessionTtlDays: Math.min(90, Math.max(1, num('sessionTtlDays', DEFAULT_EXTENDED_SETTINGS.sessionTtlDays))),
    smtpConfigEnc: text('smtpConfigEnc'),
    adminApiKeyHash: text('adminApiKeyHash'),
    adminApiKeyPrefix: text('adminApiKeyPrefix'),
    adminApiKeyCreatedAt: text('adminApiKeyCreatedAt'),
    tlsEnabled: triBool('tlsEnabled'),
    tlsCertFile: text('tlsCertFile') ?? DEFAULT_EXTENDED_SETTINGS.tlsCertFile,
    tlsKeyFile: text('tlsKeyFile') ?? DEFAULT_EXTENDED_SETTINGS.tlsKeyFile,
    autoUpdateEnabled: map.get(SETTINGS_KEYS.autoUpdateEnabled) !== 'false',
    forceRelay: map.get(SETTINGS_KEYS.forceRelay) === 'true',
    advancedTuningJson: text('advancedTuningJson'),
    pwaTunnelEnabled: map.get(SETTINGS_KEYS.pwaTunnelEnabled) === 'true',
    pwaBaseDomain: text('pwaBaseDomain'),
    pwaExternalProxyVerifiedBase: text('pwaExternalProxyVerifiedBase'),
    pwaExternalProxyVerifiedAt: text('pwaExternalProxyVerifiedAt'),
    pwaAllowUserSubdomain: map.get(SETTINGS_KEYS.pwaAllowUserSubdomain) !== 'false',
  };
}

/** key-value 行 → snake_case → 原始字符串值的 Map（两种解析函数共用） */
function settingsRowMap(rows: ReadonlyArray<Record<string, unknown>>): Map<string, string> {
  const map = new Map<string, string>();
  for (const row of rows) {
    const key = row['key'];
    if (typeof key === 'string') map.set(key, String(row['value']));
  }
  return map;
}

export interface UserRecord {
  id: string;
  email: string;
  passwordHash: string;
  role: UserRole;
  active: boolean;
  /** 所属用户组；旧库行/缺省回落 grp_default */
  groupId: string;
  /** 组配额的到期时刻（ISO）；到期后有效配额自动回退默认组 */
  groupExpiresAt: string | null;
  /** 邮箱验证通过时刻（ISO）；null = 未验证 */
  emailVerifiedAt: string | null;
  createdAt: string;
}

export const DEFAULT_GROUP_ID = 'grp_default';
export const DEFAULT_GROUP_CODE = 'default';
export const DEFAULT_GROUP_NAME = '默认用户组';

export interface UserGroupRecord {
  id: string;
  /** 小写标识（正则见 validateGroupInput），全库唯一、创建后不可改 */
  code: string;
  name: string;
  description: string;
  isDefault: boolean;
  maxNetworks: number;
  maxPeersPerNetwork: number;
  relayRateKbps: number;
  /** null = 不限月度中转流量 */
  monthlyRelayQuotaBytes: number | null;
  createdAt: string;
  updatedAt: string;
}

export interface CreateUserGroupInput {
  code: string;
  name: string;
  description?: string;
  /** 置为 true 时取消其余组的默认标记，并把三项配额写回 system_settings */
  isDefault?: boolean;
  maxNetworks: number;
  maxPeersPerNetwork: number;
  relayRateKbps: number;
  monthlyRelayQuotaBytes?: number | null;
}

export interface UpdateUserGroupPatch {
  name?: string;
  description?: string;
  isDefault?: boolean;
  maxNetworks?: number;
  maxPeersPerNetwork?: number;
  relayRateKbps?: number;
  monthlyRelayQuotaBytes?: number | null;
}

/** 管理员对用户的字段级修改（updateUserByAdmin） */
export interface AdminUserPatch {
  role?: UserRole;
  active?: boolean;
  /**
   * string = 显式组（不存在抛 group-not-found）；null = 绑定当前 is_default 组
   * （同一事务内解析，不硬编码 grp_default）；undefined = 保持原值。
   */
  groupId?: string | null;
  groupExpiresAt?: string | null;
  emailVerifiedAt?: string | null;
}

/** 用户的有效配额解析结果：到期回退默认组后，组 + 当月已用中转字节 */
export interface EffectiveUserQuota {
  group: UserGroupRecord;
  /** 用户行上登记的组 id（回退后与 group.id 不同） */
  assignedGroupId: string;
  groupExpiresAt: string | null;
  /** true = 登记的组配额已到期，本次有效值来自默认组 */
  isExpiredFallback: boolean;
  /** UTC 年月（YYYY-MM），monthlyRelayUsedBytes 的统计窗口 */
  yearMonth: string;
  monthlyRelayUsedBytes: number;
}

/** 批量解析网络属主有效配额与当月已用中转字节（供 HubRelayQuotaManager 一次加载） */
export interface NetworkOwnerQuotaRecord {
  ownerId: string;
  isAdmin: boolean;
  relayRateKbps: number;
  monthlyRelayQuotaBytes: number | null;
  dbUsedBytes: number;
  yearMonth: string;
  groupExpiresAt: string | null;
  isExpiredFallback: boolean;
}

/** 默认组行缺失（损坏库）时的兜底：按当前 system_settings 合成 grp_default 记录 */
export function buildSyntheticDefaultGroup(settings: SystemSettings): UserGroupRecord {
  const epoch = new Date(0).toISOString();
  return {
    id: DEFAULT_GROUP_ID,
    code: DEFAULT_GROUP_CODE,
    name: DEFAULT_GROUP_NAME,
    description: '',
    isDefault: true,
    maxNetworks: settings.maxNetworksPerUser,
    maxPeersPerNetwork: settings.defaultMaxPeers,
    relayRateKbps: settings.relayRateKbps,
    monthlyRelayQuotaBytes: null,
    createdAt: epoch,
    updatedAt: epoch,
  };
}

/** 组配额是否已到期（<= nowMs）；null 或无法解析的时间戳视为未到期 */
export function isUserGroupExpired(groupExpiresAt: string | null, nowMs: number): boolean {
  const expiresMs = groupExpiresAt !== null ? Date.parse(groupExpiresAt) : Number.NaN;
  return Number.isFinite(expiresMs) && expiresMs <= nowMs;
}

/**
 * 有效组解析（两个 store 与管理员用户列表共用同一语义）：
 * groupExpiresAt 到期（<= nowMs）时跳过登记组改取默认组，isExpiredFallback = true；
 * 未到期但登记组在 groupById 中缺失时同样回退默认组，isExpiredFallback 保持 false
 * （只有配额到期才算过期回退）。默认组也缺失时 effectiveGroup 为 undefined，由调用方合成兜底。
 */
export function resolveEffectiveGroupFromMap(
  user: Pick<UserRecord, 'groupId' | 'groupExpiresAt'>,
  groupById: ReadonlyMap<string, UserGroupRecord>,
  fallbackDefaultGroup: UserGroupRecord | undefined,
  nowMs: number,
): { assigned: UserGroupRecord | null; effectiveGroup: UserGroupRecord | undefined; isExpiredFallback: boolean } {
  const isExpiredFallback = isUserGroupExpired(user.groupExpiresAt, nowMs);
  const assigned = groupById.get(user.groupId) ?? null;
  const effectiveGroup = (!isExpiredFallback ? assigned ?? undefined : undefined) ?? fallbackDefaultGroup;
  return { assigned, effectiveGroup, isExpiredFallback };
}

/**
 * 组字段校验（纯函数，两个 store 的 createUserGroup / updateUserGroup 共用）：
 * 违反任一规则直接抛带说明的 Error——这是 API 层的输入校验，不是业务性拒绝（StoreError）。
 */
export function validateGroupInput(input: {
  code: string;
  name: string;
  maxNetworks: number;
  maxPeersPerNetwork: number;
  relayRateKbps: number;
  monthlyRelayQuotaBytes?: number | null;
}): void {
  const { code, name, maxNetworks, maxPeersPerNetwork, relayRateKbps, monthlyRelayQuotaBytes } = input;
  if (typeof code !== 'string' || !/^[a-z0-9][a-z0-9_-]{0,31}$/.test(code)) {
    throw new Error('group code must match /^[a-z0-9][a-z0-9_-]{0,31}$/');
  }
  if (typeof name !== 'string' || name.length < 1 || name.length > 48) {
    throw new Error('group name must be 1..48 characters');
  }
  const intInRange = (value: number, min: number, max: number, label: string): void => {
    if (!Number.isSafeInteger(value) || value < min || value > max) {
      throw new Error(`group ${label} must be a safe integer in ${min}..${max}`);
    }
  };
  intInRange(maxNetworks, 1, 100, 'maxNetworks');
  intInRange(maxPeersPerNetwork, 2, 64, 'maxPeersPerNetwork');
  intInRange(relayRateKbps, 64, 1048576, 'relayRateKbps');
  if (monthlyRelayQuotaBytes !== null && monthlyRelayQuotaBytes !== undefined) {
    if (!Number.isSafeInteger(monthlyRelayQuotaBytes) || monthlyRelayQuotaBytes < 1) {
      throw new Error('group monthlyRelayQuotaBytes must be null or a safe integer >= 1');
    }
  }
}

/** UTC 年月（YYYY-MM）；月度中转流量与配额窗口统一用它取月份 */
export function currentUtcYearMonth(nowMs: number = Date.now()): string {
  return new Date(nowMs).toISOString().slice(0, 7);
}

export interface RelayLeaseRequest {
  leaseId: string;
  relayId: string;
  networkId: string;
  bytes: number;
}

export interface RelayLease extends RelayLeaseRequest {
  ownerId: string;
  yearMonth: string;
  expiresAt: number;
}

export interface RelayUsageBatch {
  relayId: string;
  bootId: string;
  sequence: number;
  leaseId: string;
  dataBytes: number;
  controlBytes: number;
  final: boolean;
  outboundBytes?: number;
  inboundBytes?: number;
}

export interface RelayLedgerTotals {
  dataBytes: number;
  controlBytes: number;
  reservedBytes: number;
}

export type EmailOtpPurpose = 'signup' | 'reset_password' | 'change_email';

export interface IssueEmailOtpInput {
  email: string;
  purpose: EmailOtpPurpose;
  /** 调用方对验证码做哈希后的值；store 只比对哈希，永不接触明文 */
  codeHash: string;
  ttlMs: number;
  cooldownMs: number;
  /** 缺省取当前时间；测试注入确定性时钟 */
  nowMs?: number;
}

export interface EmailOtpIssued {
  id: string;
  email: string;
  purpose: EmailOtpPurpose;
  expiresAt: string;
  cooldownUntil: string;
}

export interface VerifyEmailOtpInput {
  email: string;
  purpose: EmailOtpPurpose;
  codeHash: string;
  /** 连续错输次数达到该值即永久锁定该验证码（随后输入正确码也拒绝） */
  maxAttempts: number;
  nowMs?: number;
}

export type EmailOtpVerifyOutcome = 'ok' | 'invalid' | 'locked';

/**
 * OTP 校验决策（两个 store 共用，禁止各写一套漂移）：
 * - 已锁（attempts >= maxAttempts）→ locked，不再比对（正确码也拒之门外），不加次数；
 * - 哈希一致 → ok（调用方消费该验证码）；
 * - 不一致 → 本次错输计入（attempts+1）；达到阈值 → locked（该验证码此后永久失效），
 *   否则 invalid。locked 行保持未消费，锁定持续到它过期或被新签发覆盖。
 */
export function decideOtpVerify(
  row: { codeHash: string; attempts: number },
  inputCodeHash: string,
  maxAttempts: number,
): { outcome: EmailOtpVerifyOutcome; action: 'consume' | 'count-attempt' | 'none' } {
  if (row.attempts >= maxAttempts) return { outcome: 'locked', action: 'none' };
  if (constantTimeEqualText(row.codeHash, inputCodeHash)) return { outcome: 'ok', action: 'consume' };
  return {
    outcome: row.attempts + 1 >= maxAttempts ? 'locked' : 'invalid',
    action: 'count-attempt',
  };
}

/** 定长比较字符串（长度不同直接不等；等长走 timingSafeEqual 防时序侧信道） */
export function constantTimeEqualText(a: string, b: string): boolean {
  const ab = Buffer.from(a, 'utf8');
  const bb = Buffer.from(b, 'utf8');
  if (ab.length !== bb.length) return false;
  return timingSafeEqual(ab, bb);
}

export interface SessionIssued {
  /** 明文 token 只在签发响应中出现一次，库里只存 sha256(token) */
  token: string;
  tokenHash: string;
  expiresAt: string;
}

export const DEFAULT_INVITE_TTL_MINUTES = 30;
export const DEFAULT_INVITE_MAX_USES = 10;
export const MIN_INVITE_TTL_MINUTES = 1;
export const MAX_INVITE_TTL_MINUTES = 720 * 60;

export interface InviteLinkOptions {
  inviteTtlMinutes?: number;
  inviteTtlHours?: number;
  inviteMaxUses?: number;
}

export function resolveInviteTtlMs(options?: Pick<InviteLinkOptions, 'inviteTtlMinutes' | 'inviteTtlHours'>): number {
  if (options?.inviteTtlMinutes !== undefined) return options.inviteTtlMinutes * 60_000;
  if (options?.inviteTtlHours !== undefined) return options.inviteTtlHours * 3600_000;
  return DEFAULT_INVITE_TTL_MINUTES * 60_000;
}

export interface NetworkRecord {
  /** 16 位小写 hex，store 生成 */
  id: string;
  ownerId: string;
  /** 最长 32 字符 */
  name: string;
  admissionMode: AdmissionMode;
  /** AES-256-GCM 密文（master-key.encryptSecret），库里永不存明文口令；空串表示未生成邀请链接 */
  joinKeyEnc: string;
  joinKeyExpiresAt: string | null;
  joinKeyMaxUses: number;
  joinKeyUses: number;
  maxPeers: number;
  /** 节点端直连 RTT 上限（ms）：超此值的 direct 路径按不可信处理；0 = 不设上限 */
  peerDirectMaxRttMs: number;
  createdAt: string;
}

export interface MemberRecord {
  networkId: string;
  /** 8 位小写 hex，复合主键 (networkId, nodeId) */
  nodeId: string;
  name: string | null;
  note: string | null;
  pwaSubdomain: string | null;
  status: MemberStatus;
  publicKeyHex: string;
  deviceRole: 'owner' | 'member' | null;
  /** 仅 mismatch 状态暂存待裁决的新公钥，其余状态为 null */
  candidatePublicKeyHex: string | null;
  lastIp: string | null;
  natType: NatType;
  cumulativeRelayBytes: number;
  lastSeenAt: string | null;
  createdAt: string;
}

/** updateSettings 的部分补丁：只收基础 4 键（扩展键走 ExtendedSettingsPatch） */
export type SettingsPatch = Partial<SystemSettings>;

export interface NetworkPatch {
  name?: string;
  admissionMode?: AdmissionMode;
  maxPeers?: number;
  peerDirectMaxRttMs?: number;
}

/** peer_direct_max_rtt_ms 的全网统一默认与合法区间（DB 默认值、建网初始值、HTTP 校验共用） */
export const PEER_DIRECT_MAX_RTT_MS_DEFAULT = 300;
export const PEER_DIRECT_MAX_RTT_MS_MIN = 0;
export const PEER_DIRECT_MAX_RTT_MS_MAX = 10000;

export interface MemberProfilePatch {
  name?: string | null;
  note?: string | null;
  pwaSubdomain?: string | null;
}

export interface PwaMemberLookup {
  networkId: string;
  nodeId: string;
  status: MemberStatus;
  name: string | null;
  pwaSubdomain: string | null;
}

export interface JoinAttemptInput {
  networkId: string;
  nodeId: string;
  name?: string | null;
  note?: string | null;
  publicKeyHex: string;
  /** 挑战验签通过后，调用方比对 join key 的结果（HTTP 层职责，store 不碰明文口令） */
  joinKeyMatched: boolean;
  verifiedJoinKeyEnc?: string;
  /** Account from a verified OAuth permit bound to this network and device key. */
  pairingOwnerId?: string;
  /**
   * 节点端声明为已入网后的自动重连（`reconnect: true`）。当成员行缺失或为
   * `revoked` 时由 store 返回 `'removed'` / 抛 `'member-removed'`，阻断离线
   * 移除或重启后携旧口令静默复活；同时仅当 `!isReconnect` 时在 `manual`
   * 模式下要求原 `authorized` 成员重新进 `pending` 审批。
   */
  isReconnect?: boolean;
  /**
   * 调用方压入的有效席位上限：非管理员属主的用户组
   * maxPeersPerNetwork 由 WS 层解析后传入，事务内与 network.max_peers 取小后
   * 作为容量判定上限；缺省 = 只按 network.max_peers（管理员豁免组上限）。
   */
  maxPeersCap?: number;
}

export interface TelemetryUpdate {
  networkId: string;
  nodeId: string;
  /** 中继字节增量（SQL 侧累加，不是覆盖） */
  relayBytesDelta?: number;
  relayBytesSettledSeparately?: boolean;
  lastIp?: string | null;
  natType?: NatType | null;
  lastSeenAt?: string | null;
}

/** StoreError：业务性拒绝统一抛此错误，调用方按 code 分支（HTTP 层映射状态码） */
export type StoreErrorCode =
  | 'invite-expired'
  | 'relay-ledger-conflict'
  | 'duplicate-email'
  | 'duplicate-pwa-subdomain'
  | 'quota-exceeded'
  | 'limit-reached'
  | 'invalid-transition'
  | 'member-not-found'
  | 'member-removed'
  | 'network-not-found'
  | 'user-not-found'
  | 'last-admin'
  | 'duplicate-group-code'
  | 'group-not-found'
  | 'cannot-delete-default-group'
  | 'group-in-use'
  | 'otp-cooldown'
  | 'otp-invalid'
  | 'otp-locked';

export class StoreError extends Error {
  readonly code: StoreErrorCode;

  constructor(code: StoreErrorCode, message?: string) {
    super(message ?? code);
    this.name = 'StoreError';
    this.code = code;
  }
}

export type JoinDecision = 'authorize' | 'pending' | 'reject' | 'keep' | 'mismatch' | 'limit-reached' | 'removed';

export interface JoinDecisionInput {
  admissionMode: AdmissionMode;
  maxPeers: number;
  /** 现有成员行；新成员传 null */
  existing: { status: MemberStatus; publicKeyHex: string } | null;
  incomingPublicKeyHex: string;
  joinKeyMatched: boolean;
  /** authorized + paused + mismatch 的成员数（mismatch 也占席位） */
  capacityUsed: number;
  /** 是否为已入网后的自动重连（reconnect: true）；见 JoinAttemptInput.isReconnect */
  isReconnect?: boolean;
}

/**
 * 入网状态决策（统一席位口径、manual/both 全矩阵校准、防复活）：
 * - 已入网重连（isReconnect === true）且行缺失或为 revoked → 'removed'（阻断离线移除/拒批后携旧口令复活）；
 * - 已存在且非 revoked、公钥不同：
 *   - 未持有效邀请口令（!joinKeyMatched）→ 一律 'reject'（跨 key/both/manual 全模式，防止无口令换钥打成 mismatch）；
 *   - 持有效邀请口令 → 'mismatch'（暂存候选，等管理员裁决）；但 pending（不占席）
 *     换钥滑入 mismatch（占席）是新增席位，满额时同样明确抛 'limit-reached'，不允许借道占席；
 *     authorized/paused → mismatch 是占席内的原位换钥，席位不变、不查容量；
 * - 已存在且非 revoked、公钥相同：
 *   - 若当前为 'pending' 且本次持有效口令（key/both 模式） → 按新准入校验席位升 'authorize' 或 'limit-reached'；
 *   - 若为 manual 模式、显式新入网（!isReconnect）且旧状态为 'authorized'（离线退网留存旧行） → 回落 'pending' 重批；
 *   - 其余状态 → 'keep'（保持现状，幂等；manual 下持邀请链接重试仍保持 pending）；
 * - 新成员或此前 revoked（!isReconnect）：
 *   - 口令匹配（key/both 模式）且席位未满 → 'authorize'；
 *   - 口令匹配（key/both 模式）但席位满 → 'limit-reached'（store 层转 StoreError——上层需要向节点端
 *     明确区分「网络已满」与「口令错误」，两者不能都落成 null）；
 *   - manual 模式（无论是否带邀请口令）或 both 模式无有效口令 → 'pending'（待审批，不占席位，approve 时再查容量）；
 *   - key 模式口令不匹配 → 'reject'，拒绝不入库。
 */
export function decideJoinAttempt(input: JoinDecisionInput): JoinDecision {
  const { admissionMode, maxPeers, existing, incomingPublicKeyHex, joinKeyMatched, capacityUsed, isReconnect } = input;
  if (isReconnect === true && (existing === null || existing.status === 'revoked')) {
    return 'removed';
  }
  const keyAdmitted = joinKeyMatched && (admissionMode === 'key' || admissionMode === 'both');
  if (existing !== null && existing.status !== 'revoked') {
    if (existing.publicKeyHex !== incomingPublicKeyHex) {
      if (!joinKeyMatched) {
        return 'reject';
      }
      if (existing.status === 'pending') {
        return capacityUsed < maxPeers ? 'mismatch' : 'limit-reached';
      }
      return 'mismatch';
    }
    if (existing.status === 'pending' && keyAdmitted) {
      return capacityUsed < maxPeers ? 'authorize' : 'limit-reached';
    }
    if (admissionMode === 'manual' && isReconnect !== true && existing.status === 'authorized') {
      return 'pending';
    }
    return 'keep';
  }
  if (keyAdmitted) return capacityUsed < maxPeers ? 'authorize' : 'limit-reached';
  if (admissionMode === 'manual' || admissionMode === 'both') return 'pending';
  return 'reject';
}

export interface TransitionOutcome {
  next: MemberStatus;
  /**
   * 迁移会新增席位占用（不占席 → 占席）时需要原子校验 authorized+paused+mismatch < maxPeers，
   * 满额抛 limit-reached（mismatch 也占席，计数必须含它）：
   * - approve：pending 不占席，升为 authorized 会新增占用，满额拒绝；
   * - repin / resume / 幂等 approve 是占席 → 占席，席位不变、不查容量——「pending → mismatch」
   *   借道占席的路径已在入网决策（decideJoinAttempt）满额拦截，store 层无需再挡 repin；
   *   缩容后的超额存量也必须能在占席状态之间恢复/换锚。
   */
  needsCapacityCheck?: boolean;
  /** repin：candidatePublicKeyHex 提升为 publicKeyHex 并清空候选 */
  promoteCandidate?: boolean;
  /** repin（加固）：迁移前要求候选公钥存在，缺失即 invalid-transition，绝不把 null 写进公钥 */
  requiresCandidate?: boolean;
}

export function decideTransition(status: MemberStatus, action: TransitionAction): TransitionOutcome | 'invalid' {
  switch (action) {
    case 'approve':
      if (status === 'pending') return { next: 'authorized', needsCapacityCheck: true };
      if (status === 'paused') return { next: 'authorized' };
      if (status === 'authorized') return { next: 'authorized' };
      return 'invalid';
    case 'reject':
      // pending 拒绝入网；mismatch 拒绝候选钥匙——身份可疑一律吊销，
      // 持正确凭证可经 upsertMemberJoinAttempt 重新入网（revoked 重新判定）
      if (status === 'pending' || status === 'mismatch') return { next: 'revoked' };
      return 'invalid';
    case 'pause':
      if (status === 'authorized' || status === 'paused') return { next: 'paused' };
      return 'invalid';
    case 'resume':
      if (status === 'paused' || status === 'authorized') return { next: 'authorized' };
      return 'invalid';
    case 'repin':
      if (status === 'mismatch') {
        // mismatch 本身占席：mismatch → authorized 席位保持，不再查容量（缩容超额存量也放行）
        return { next: 'authorized', promoteCandidate: true, requiresCandidate: true };
      }
      return 'invalid';
  }
}

export interface BootstrapAdminInput {
  email: string;
  password?: string;
}

export type BootstrapAdminResult =
  | { created: true; email: string; generatedPassword?: string }
  | { created: false; email: string };

export interface CreateUserInput {
  email: string;
  passwordHash: string;
  role: UserRole;
  /**
   * 缺省或 null 都落默认组（事务内解析当前 is_default 组，可能与
   * grp_default 不同）；显式给出字符串但组不存在抛 group-not-found。
   */
  groupId?: string | null;
  groupExpiresAt?: string | null;
  emailVerifiedAt?: string | null;
}

export interface CreateNetworkInput {
  ownerId: string;
  name: string;
  admissionMode: AdmissionMode;
  joinKeyEnc?: string;
  maxPeers: number;
  peerDirectMaxRttMs?: number;
  inviteTtlMinutes?: number;
  inviteTtlHours?: number;
  inviteMaxUses?: number;
}

/** 节点端按网关地址发现网络时的最小公开摘要（不含 joinKeyEnc、不含 ownerId） */
export interface PublicNetworkSummary {
  id: string;
  name: string;
  admissionMode: AdmissionMode;
}

/** 单个虚拟网络的成员计数摘要（占席数 + 待审批数） */
export interface NetworkMemberStats {
  totalDevices: number;
  pendingCount: number;
}

export interface GatewayStore {
  // 系统动态设置（基础 4 键：HTTP 响应只见这 4 个键，修改配额键时同事务双向同步当前默认组）
  getSettings(): Promise<SystemSettings>;
  updateSettings(patch: SettingsPatch): Promise<SystemSettings>;
  /**
   * 存储层完整设置（全 11 键，含 SMTP 密文 / admin API 哈希等扩展内部字段——调用方
   * 自行保证这些字段不进 HTTP 响应）；修改三项配额任一项同样同事务双向同步当前默认组。
   */
  getExtendedSettings(): Promise<ExtendedSystemSettings>;
  updateExtendedSettings(patch: ExtendedSettingsPatch): Promise<ExtendedSystemSettings>;

  ensureBootstrapAdmin(input: BootstrapAdminInput): Promise<BootstrapAdminResult>;
  createUser(input: CreateUserInput): Promise<UserRecord>;
  findUserByEmail(email: string): Promise<UserRecord | null>;
  findUserById(id: string): Promise<UserRecord | null>;
  listUsers(): Promise<UserRecord[]>;
  /**
   * 置为 inactive 的同时清理该用户全部登录会话。
   * 停用唯一活跃管理员抛 last-admin。
   */
  setUserActive(userId: string, active: boolean): Promise<void>;

  /** 管理员字段级修改；把唯一活跃管理员停用/降级抛 last-admin；groupId 不存在抛 group-not-found */
  updateUserByAdmin(userId: string, patch: AdminUserPatch): Promise<UserRecord>;
  /** 删除用户（会话/网络/成员/月度用量随外键级联清除）；删唯一活跃管理员抛 last-admin */
  deleteUser(userId: string): Promise<void>;
  /** 更新密码哈希；keepTokenHash 对应的会话保留（当前设备不掉线），其余全部吊销 */
  updateUserPassword(userId: string, passwordHash: string, keepTokenHash?: string): Promise<void>;
  /** 改邮箱并写验证时刻；撞已有邮箱抛 duplicate-email */
  updateUserEmail(userId: string, email: string, emailVerifiedAt: string | null): Promise<UserRecord>;
  /** 删除用户全部会话（exceptTokenHash 除外），返回删除行数 */
  deleteAllUserSessions(userId: string, exceptTokenHash?: string): Promise<number>;

  listUserGroups(): Promise<UserGroupRecord[]>;
  getUserGroup(id: string): Promise<UserGroupRecord | null>;
  getUserGroupByCode(code: string): Promise<UserGroupRecord | null>;
  /** code 重复抛 duplicate-group-code；字段非法抛 Error（validateGroupInput） */
  createUserGroup(input: CreateUserGroupInput): Promise<UserGroupRecord>;
  /** 组不存在抛 group-not-found；code 不可改；默认组三项配额同步写回 system_settings */
  updateUserGroup(id: string, patch: UpdateUserGroupPatch): Promise<UserGroupRecord>;
  /** 默认组抛 cannot-delete-default-group；仍有用户引用抛 group-in-use */
  deleteUserGroup(id: string): Promise<void>;
  /** 按用户组聚合统计每个用户组的用户数（无用户的组不在 Map 中） */
  countUsersByGroup(): Promise<Map<string, number>>;
  /** 统计指定用户组内的用户数（空组或不存在的组返回 0） */
  countUsersInGroup(groupId: string): Promise<number>;
  /**
   * 用户的有效配额：登记组不存在时回退默认组（isExpiredFallback=false）；仅 groupExpiresAt
   * 已到期时回退默认组并置 isExpiredFallback=true。同时带出当月（UTC）已用中转字节。
   * 用户不存在抛 user-not-found。
   */
  resolveEffectiveUserQuota(userId: string, nowMs?: number): Promise<EffectiveUserQuota>;
  /** 网络属主的有效配额；网络不存在抛 network-not-found */
  resolveNetworkEffectiveQuota(networkId: string, nowMs?: number): Promise<EffectiveUserQuota>;
  /** 批量解析网络属主的有效中转限速（kbps）；跳过 monthly_relay_usage，缺失网络不在返回 Map 中 */
  resolveNetworkRelayRates(networkIds: ReadonlyArray<string>, nowMs?: number): Promise<Map<string, number>>;
  /** 批量解析网络属主的有效配额与当月（UTC）已用字节；缺失网络不在返回 Map 中 */
  resolveNetworkOwnerQuotas(
    networkIds: ReadonlyArray<string>,
    nowMs?: number,
  ): Promise<Map<string, NetworkOwnerQuotaRecord>>;

  /** 用户在指定 UTC 年月（YYYY-MM）已累计的中转字节；无行返回 0 */
  getMonthlyRelayUsage(userId: string, yearMonth: string): Promise<number>;
  /** 批量读取指定 UTC 年月（YYYY-MM）全部用户的中转字节映射（无行者不在 Map 中） */
  listMonthlyRelayUsage(yearMonth: string): Promise<Map<string, number>>;

  reserveRelayLease(input: RelayLeaseRequest, nowMs?: number): Promise<RelayLease | null>;
  settleRelayBatch(input: RelayUsageBatch): Promise<RelayUsageBatch>;
  getRelayLedgerTotals(ownerId: string, yearMonth: string): Promise<RelayLedgerTotals>;

  /**
   * 签发验证码：同 (email, purpose) 冷却窗口内已有活跃验证码时抛 otp-cooldown；
   * 签发把旧的未消费行置为已消费。email 统一 trim + 小写。
   */
  issueEmailOtp(input: IssueEmailOtpInput): Promise<EmailOtpIssued>;
  /** Remove unconsumed OTP rows for (email, purpose) when email delivery fails before reaching the recipient. */
  clearEmailOtp?(email: string, purpose: EmailOtpPurpose): Promise<void>;
  /**
   * 校验并消费验证码：错输 attempts+1 必须先提交再抛 otp-invalid / otp-locked
   * （在事务里直接 throw 会回滚，5 次锁定形同虚设）；锁定后正确码也抛 otp-locked。
   */
  verifyAndConsumeEmailOtp(input: VerifyEmailOtpInput): Promise<void>;
  /** 删除过期验证码行，返回删除行数 */
  pruneExpiredOtps(nowMs: number): Promise<number>;

  createSession(userId: string, ttlMs: number): Promise<SessionIssued>;
  /** token 有效（未过期）且用户 active 才返回用户，否则 null */
  getSessionUser(tokenHash: string, now: number): Promise<UserRecord | null>;
  deleteSession(tokenHash: string): Promise<void>;
  /** 删除全部过期会话，返回删除行数 */
  pruneExpiredSessions(now: number): Promise<number>;

  /**
   * 普通租户建网数达到有效用户组的 maxNetworks 时抛 quota-exceeded；admin 不受限。
   * 有效组 = 登记组（不存在/配额到期时回退默认组，默认组缺行时兜底 system_settings）。
   */
  createNetwork(input: CreateNetworkInput): Promise<NetworkRecord>;
  listNetworksByOwner(ownerId: string): Promise<NetworkRecord[]>;
  /** 按属主聚合统计每个用户拥有的网络数（无网络者不在 Map 中） */
  countNetworksByOwner(): Promise<Map<string, number>>;
  /** 活跃账号名下的网络公开摘要（供节点端按网关地址发现并申请人工审批入网） */
  listPublicNetworks(): Promise<PublicNetworkSummary[]>;
  getNetwork(id: string): Promise<NetworkRecord | null>;
  updateNetwork(id: string, patch: NetworkPatch): Promise<NetworkRecord | null>;
  rotateNetworkJoinKey(id: string, newJoinKeyEnc: string, options?: InviteLinkOptions): Promise<void>;
  /** 级联删除 network_members */
  deleteNetwork(id: string): Promise<void>;

  /** 返回 null 表示拒绝不入库 */
  upsertMemberJoinAttempt(input: JoinAttemptInput): Promise<MemberRecord | null>;
  /**
   * 非法迁移抛 invalid-transition；满额抛 limit-reached；成员不存在抛 member-not-found。
   * maxPeersCap 可选压低 approve 容量判定的有效上限：与行内
   * max_peers 取小后对照占席数（同事务原子判定，非管理员属主的组上限经此生效）。
   */
  transitionMemberStatus(networkId: string, nodeId: string, action: TransitionAction, maxPeersCap?: number): Promise<MemberRecord>;
  /** 修改成员显示名称或备注；成员不存在抛 member-not-found */
  updateMemberProfile(networkId: string, nodeId: string, patch: MemberProfilePatch): Promise<MemberRecord>;
  removeMember(networkId: string, nodeId: string): Promise<void>;
  listMembers(networkId: string): Promise<MemberRecord[]>;
  /** 汇总全库 network_members 的累计中转字节总数 */
  sumCumulativeRelayBytes(): Promise<number>;
  /** 批量按 networkId 统计占席成员数（SEAT_OCCUPYING_STATUSES）与待审批数（pending）；空列表直接返回空 Map */
  countNetworkMemberStats(networkIds: ReadonlyArray<string>): Promise<Map<string, NetworkMemberStats>>;
  findMemberByPwaLabel(label: string): Promise<PwaMemberLookup | null>;
  findMemberByHostedRouteId(routeId: string): Promise<PwaMemberLookup | null>;
  /** 批量累加中继字节并更新 lastIp / natType / lastSeenAt */
  flushMemberTelemetry(updates: TelemetryUpdate[]): Promise<void>;

  close(): Promise<void>;
}
