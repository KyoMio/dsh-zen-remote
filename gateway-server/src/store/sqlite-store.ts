// SQLite 实现的 GatewayStore：node:sqlite DatabaseSync（同步 API），方法签名仍返回 Promise
// 以符合窄接口。WAL + 外键约束在打开时显式开启。
import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { generatePassword, hashPassword } from '../master-key.js';
import { deriveHostedRouteId } from '../pwa-tunnel/domain.js';
import {
  ARCHIVE_RELAY_BATCHES, ARCHIVE_RELAY_LEASES, INSERT_RELAY_BATCH_DIRECTIONS, RELAY_LEDGER_SCHEMA, SELECT_RELAY_BATCH, UNLINK_RELAY_DIRECTIONS,
  balanceForLease, checkLeaseRequest, checkUsageBatch, outstandingAfterBatch, relayBatchDirectionValues,
  readAcknowledgement, readLease, relayLeaseWindow,
} from './relay-ledger.js';
import {
  BASE_SETTINGS_KEYS,
  DEFAULT_EXTENDED_SETTINGS,
  DEFAULT_GROUP_CODE,
  DEFAULT_GROUP_ID,
  DEFAULT_GROUP_NAME,
  DEFAULT_INVITE_MAX_USES,
  QUOTA_SETTINGS_KEYS,
  SETTINGS_KEYS,
  SEAT_OCCUPYING_STATUSES,
  StoreError,
  buildSyntheticDefaultGroup,
  currentUtcYearMonth,
  decodeMemberStatus,
  decideJoinAttempt,
  decideOtpVerify,
  decideTransition,
  encodeSettingsValue,
  isUserGroupExpired,
  parseExtendedSettingsRows,
  parseSettingsRows,
  resolveEffectiveGroupFromMap,
  resolveInviteTtlMs,
  validateGroupInput,
  PEER_DIRECT_MAX_RTT_MS_DEFAULT,
} from './types.js';
import type {
  AdmissionMode,
  AdminUserPatch,
  BootstrapAdminInput,
  BootstrapAdminResult,
  CreateNetworkInput,
  CreateUserGroupInput,
  CreateUserInput,
  EffectiveUserQuota,
  EmailOtpIssued,
  EmailOtpPurpose,
  ExtendedSettingsPatch,
  ExtendedSystemSettings,
  GatewayStore,
  InviteLinkOptions,
  IssueEmailOtpInput,
  JoinAttemptInput,
  MemberProfilePatch,
  MemberRecord,
  MemberStatus,
  NatType,
  NetworkMemberStats,
  NetworkOwnerQuotaRecord,
  NetworkPatch,
  NetworkRecord,
  PwaMemberLookup,
  RelayLease,
  RelayLeaseRequest,
  RelayLedgerTotals,
  RelayUsageBatch,
  SessionIssued,
  SettingsPatch,
  SystemSettings,
  TelemetryUpdate,
  TransitionAction,
  UpdateUserGroupPatch,
  UserGroupRecord,
  UserRole,
  UserRecord,
  VerifyEmailOtpInput,
} from './types.js';

const SQLITE_SCHEMA = `
CREATE TABLE IF NOT EXISTS system_settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY,
  email TEXT NOT NULL UNIQUE,
  password_hash TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('admin','user')),
  active INTEGER NOT NULL DEFAULT 1,
  group_id TEXT NOT NULL DEFAULT 'grp_default',
  group_expires_at TEXT,
  email_verified_at TEXT,
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS sessions (
  token_hash TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  expires_at TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_sessions_user_id ON sessions(user_id);
CREATE INDEX IF NOT EXISTS idx_sessions_expires_at ON sessions(expires_at);
CREATE TABLE IF NOT EXISTS user_groups (
  id TEXT PRIMARY KEY,
  code TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  is_default INTEGER NOT NULL DEFAULT 0,
  max_networks INTEGER NOT NULL,
  max_peers_per_network INTEGER NOT NULL,
  relay_rate_kbps INTEGER NOT NULL,
  monthly_relay_quota_bytes INTEGER,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS monthly_relay_usage (
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  year_month TEXT NOT NULL,
  relay_bytes INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (user_id, year_month)
);
CREATE INDEX IF NOT EXISTS idx_monthly_relay_usage_ym ON monthly_relay_usage(year_month, user_id, relay_bytes);
CREATE TABLE IF NOT EXISTS email_otps (
  id TEXT PRIMARY KEY,
  email TEXT NOT NULL,
  purpose TEXT NOT NULL,
  code_hash TEXT NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  expires_at TEXT NOT NULL,
  cooldown_until TEXT NOT NULL,
  consumed_at TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_email_otps_lookup ON email_otps(email, purpose, created_at);
CREATE TABLE IF NOT EXISTS networks (
  id TEXT PRIMARY KEY,
  owner_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  admission_mode TEXT NOT NULL CHECK (admission_mode IN ('key','manual','both')),
  join_key_enc TEXT NOT NULL,
  max_peers INTEGER NOT NULL CHECK (max_peers BETWEEN 1 AND 64),
  peer_direct_max_rtt_ms INTEGER NOT NULL DEFAULT 300 CHECK (peer_direct_max_rtt_ms BETWEEN 0 AND 10000),
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_networks_owner_id ON networks(owner_id);
CREATE TABLE IF NOT EXISTS network_members (
  network_id TEXT NOT NULL REFERENCES networks(id) ON DELETE CASCADE,
  node_id TEXT NOT NULL,
  name TEXT,
  note TEXT,
  pwa_subdomain TEXT,
  hosted_route_id TEXT,
  status TEXT NOT NULL CHECK (status IN ('pending','authorized','paused','mismatch','revoked')),
  public_key_hex TEXT NOT NULL,
  candidate_public_key_hex TEXT,
  device_role TEXT CHECK (device_role IN ('owner', 'member')),
  last_ip TEXT,
  nat_type TEXT NOT NULL DEFAULT 'unknown' CHECK (nat_type IN ('cone','symmetric','public','unknown')),
  cumulative_relay_bytes INTEGER NOT NULL DEFAULT 0,
  last_seen_at TEXT,
  created_at TEXT NOT NULL,
  PRIMARY KEY (network_id, node_id)
);
`;

export interface SqliteStoreOptions {
  /** 数据库文件路径（或 ':memory:'）；缺省 ':memory:' */
  path?: string;
  /** 空库首次播种/缺键补齐的系统设置（传 resolveGatewayConfig 派生值）；已有键不会被覆盖 */
  seed?: Partial<ExtendedSystemSettings>;
}

function nowIso(): string {
  return new Date().toISOString();
}

/** 占席状态 IN 列表（PC-10 统一口径，来源 SEAT_OCCUPYING_STATUSES；编译期常量，无注入面） */
const OCCUPYING_SQL = SEAT_OCCUPYING_STATUSES.map((status) => `'${status}'`).join(',');

/** SQLite IN (...) 批量查询单批最大参数个数，避免触碰绑定参数上限 */
const SQLITE_IN_CHUNK_SIZE = 500;

function randomId16(): string {
  return randomBytes(8).toString('hex');
}

function sha256Hex(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}

type Row = Record<string, unknown>;

function str(value: unknown): string {
  return typeof value === 'string' ? value : String(value);
}

function toNum(value: unknown): number {
  if (typeof value === 'number') return value;
  if (typeof value === 'string') return Number(value);
  if (typeof value === 'bigint') return Number(value);
  return 0;
}

function optText(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null;
}

function mapUserRow(row: Row): UserRecord {
  return {
    id: str(row.id),
    email: str(row.email),
    passwordHash: str(row.password_hash),
    role: str(row.role) === 'admin' ? 'admin' : 'user',
    active: row.active === 1 || row.active === true,
    groupId: optText(row.group_id) ?? DEFAULT_GROUP_ID,
    groupExpiresAt: optText(row.group_expires_at),
    emailVerifiedAt: optText(row.email_verified_at),
    createdAt: str(row.created_at),
  };
}

function mapGroupRow(row: Row): UserGroupRecord {
  const quota = row.monthly_relay_quota_bytes;
  return {
    id: str(row.id),
    code: str(row.code),
    name: str(row.name),
    description: typeof row.description === 'string' ? row.description : '',
    isDefault: row.is_default === 1 || row.is_default === true,
    maxNetworks: toNum(row.max_networks),
    maxPeersPerNetwork: toNum(row.max_peers_per_network),
    relayRateKbps: toNum(row.relay_rate_kbps),
    monthlyRelayQuotaBytes: quota === null || quota === undefined ? null : toNum(quota),
    createdAt: str(row.created_at),
    updatedAt: str(row.updated_at),
  };
}

function mapNetworkRow(row: Row): NetworkRecord {
  return {
    id: str(row.id),
    ownerId: str(row.owner_id),
    name: str(row.name),
    admissionMode: str(row.admission_mode) as AdmissionMode,
    joinKeyEnc: str(row.join_key_enc),
    joinKeyExpiresAt: optText(row.join_key_expires_at),
    joinKeyMaxUses: toNum(row.join_key_max_uses),
    joinKeyUses: toNum(row.join_key_uses),
    maxPeers: toNum(row.max_peers),
    peerDirectMaxRttMs: row.peer_direct_max_rtt_ms === null || row.peer_direct_max_rtt_ms === undefined
      ? PEER_DIRECT_MAX_RTT_MS_DEFAULT
      : toNum(row.peer_direct_max_rtt_ms),
    createdAt: str(row.created_at),
  };
}

function mapMemberRow(row: Row): MemberRecord {
  const candidate = row.candidate_public_key_hex;
  return {
    networkId: str(row.network_id),
    nodeId: str(row.node_id),
    name: typeof row.name === 'string' ? row.name : null,
    note: typeof row.note === 'string' ? row.note : null,
    pwaSubdomain: typeof row.pwa_subdomain === 'string' && row.pwa_subdomain.length > 0 ? row.pwa_subdomain : null,
    status: decodeMemberStatus(str(row.status)),
    publicKeyHex: str(row.public_key_hex),
    deviceRole: row.device_role === 'owner' || row.device_role === 'member' ? row.device_role : null,
    candidatePublicKeyHex: typeof candidate === 'string' && candidate.length > 0 ? candidate : null,
    lastIp: typeof row.last_ip === 'string' ? row.last_ip : null,
    natType: str(row.nat_type) as NatType,
    cumulativeRelayBytes: toNum(row.cumulative_relay_bytes),
    lastSeenAt: typeof row.last_seen_at === 'string' ? row.last_seen_at : null,
    createdAt: str(row.created_at),
  };
}

export class SqliteStore implements GatewayStore {
  private readonly db: DatabaseSync;

  constructor(options: SqliteStoreOptions = {}) {
    const dbPath = options.path ?? ':memory:';
    if (dbPath !== ':memory:') {
      fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    }
    this.db = new DatabaseSync(dbPath);
    this.db.exec('PRAGMA journal_mode = WAL;');
    this.db.exec('PRAGMA synchronous = NORMAL;');
    this.db.exec('PRAGMA foreign_keys = ON;');
    this.db.exec('PRAGMA busy_timeout = 5000;');
    this.db.exec(SQLITE_SCHEMA);
    this.db.exec(RELAY_LEDGER_SCHEMA.join(';\n'));
    this.migrateUserColumns();
    this.db.exec('CREATE INDEX IF NOT EXISTS idx_users_group_id ON users(group_id)');
    this.migrateNetworkColumns();
    const memberColumns = this.db.prepare('PRAGMA table_info(network_members)').all();
    if (!memberColumns.some((column) => column.name === 'device_role')) {
      this.db.exec("ALTER TABLE network_members ADD COLUMN device_role TEXT CHECK (device_role IN ('owner', 'member'))");
    }
    if (!memberColumns.some((column) => column.name === 'pwa_subdomain')) {
      this.db.exec('ALTER TABLE network_members ADD COLUMN pwa_subdomain TEXT');
    }
    if (!memberColumns.some((column) => column.name === 'hosted_route_id')) {
      this.db.exec('ALTER TABLE network_members ADD COLUMN hosted_route_id TEXT');
    }
    this.backfillHostedRouteIds();
    this.db.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_members_pwa_subdomain ON network_members(pwa_subdomain) WHERE pwa_subdomain IS NOT NULL');
    this.db.exec('CREATE INDEX IF NOT EXISTS idx_members_hosted_route_id ON network_members(hosted_route_id)');
    // 无 seed 的重开也做缺键补齐 + 默认组兜底（INSERT OR IGNORE 不会覆盖已有值）
    this.seedSettings(options.seed ?? {});
  }

  /** 旧库平滑迁移：users 缺哪个新列就补哪个（SQLite 无 ADD COLUMN IF NOT EXISTS） */
  private migrateUserColumns(): void {
    const columns = this.db.prepare('PRAGMA table_info(users)').all() as Array<Row>;
    const present = new Set(columns.map((column) => str(column.name)));
    // DEFAULT_GROUP_ID 是编译期常量（同 OCCUPYING_SQL 模式），无注入面
    if (!present.has('group_id')) {
      this.db.exec(`ALTER TABLE users ADD COLUMN group_id TEXT NOT NULL DEFAULT '${DEFAULT_GROUP_ID}'`);
    }
    if (!present.has('group_expires_at')) {
      this.db.exec('ALTER TABLE users ADD COLUMN group_expires_at TEXT');
    }
    if (!present.has('email_verified_at')) {
      this.db.exec('ALTER TABLE users ADD COLUMN email_verified_at TEXT');
    }
  }

  private backfillHostedRouteIds(): void {
    const missing = this.db
      .prepare('SELECT network_id, node_id FROM network_members WHERE hosted_route_id IS NULL')
      .all() as Row[];
    if (missing.length === 0) return;
    this.tx(() => {
      const update = this.db.prepare(
        'UPDATE network_members SET hosted_route_id = ? WHERE network_id = ? AND node_id = ? AND hosted_route_id IS NULL',
      );
      for (const row of missing) {
        const networkId = str(row.network_id);
        const nodeId = str(row.node_id);
        update.run(deriveHostedRouteId(networkId, nodeId), networkId, nodeId);
      }
    });
  }

  /** 旧库平滑迁移：networks 缺列即补（peer-network-switch T3 新增 RTT 上限） */
  private migrateNetworkColumns(): void {
    const columns = this.db.prepare('PRAGMA table_info(networks)').all() as Array<Row>;
    const present = new Set(columns.map((column) => str(column.name)));
    this.tx(() => {
      if (!present.has('join_key_expires_at')) {
        this.db.exec('ALTER TABLE networks ADD COLUMN join_key_expires_at TEXT');
        this.db.prepare("UPDATE networks SET join_key_expires_at = ? WHERE join_key_enc <> ''").run(new Date(Date.now() + 168 * 3600_000).toISOString());
      }
      if (!present.has('join_key_max_uses')) this.db.exec('ALTER TABLE networks ADD COLUMN join_key_max_uses INTEGER NOT NULL DEFAULT 10');
      if (!present.has('join_key_uses')) this.db.exec('ALTER TABLE networks ADD COLUMN join_key_uses INTEGER NOT NULL DEFAULT 0');
    });
    if (!present.has('peer_direct_max_rtt_ms')) {
      this.db.exec(
        `ALTER TABLE networks ADD COLUMN peer_direct_max_rtt_ms INTEGER NOT NULL DEFAULT ${PEER_DIRECT_MAX_RTT_MS_DEFAULT} CHECK (peer_direct_max_rtt_ms BETWEEN 0 AND 10000)`,
      );
    }
  }

  /**
   * 缺键逐键播种（INSERT OR IGNORE），已有键不被 seed 覆盖；记录本次真正新插入的配额键，
   * 随后幂等确保默认组存在（PC-07：缺键补齐的配额同步写进活跃默认组，防止两处漂移）。
   */
  private seedSettings(seed: Partial<ExtendedSystemSettings>): void {
    const insert = this.db.prepare('INSERT OR IGNORE INTO system_settings (key, value) VALUES (?, ?)');
    const filledQuotaKeys = new Set<keyof SystemSettings>();
    for (const key of Object.keys(SETTINGS_KEYS) as Array<keyof ExtendedSystemSettings>) {
      const value = seed[key] ?? DEFAULT_EXTENDED_SETTINGS[key];
      const result = insert.run(SETTINGS_KEYS[key], encodeSettingsValue(value));
      if (Number(result.changes) > 0 && (QUOTA_SETTINGS_KEYS as ReadonlyArray<string>).includes(key)) {
        filledQuotaKeys.add(key as keyof SystemSettings);
      }
    }
    this.ensureDefaultGroupSync(filledQuotaKeys);
  }

  /**
   * 幂等确保存在一个活跃默认组（is_default = 1）：先查现有默认组；仅当库里没有任何
   * 默认组时才插入 grp_default（行在但失活则恢复其默认标记）——绝不凭空复活第二个默认组。
   * seedSettings 本次真正新插入的配额键同步写进当前活跃默认组（PC-07 防漂移）。
   */
  private ensureDefaultGroupSync(filledQuotaKeys: ReadonlySet<keyof SystemSettings>): void {
    const now = nowIso();
    let active = this.db.prepare('SELECT id FROM user_groups WHERE is_default = 1 LIMIT 1').get() as Row | undefined;
    if (active === undefined) {
      const settings = this.getSettingsSync();
      this.db
        .prepare(
          `INSERT OR IGNORE INTO user_groups
             (id, code, name, description, is_default, max_networks, max_peers_per_network, relay_rate_kbps, monthly_relay_quota_bytes, created_at, updated_at)
           VALUES (?, ?, ?, '', 1, ?, ?, ?, NULL, ?, ?)`,
        )
        .run(DEFAULT_GROUP_ID, DEFAULT_GROUP_CODE, DEFAULT_GROUP_NAME, settings.maxNetworksPerUser, settings.defaultMaxPeers, settings.relayRateKbps, now, now);
      this.db
        .prepare('UPDATE user_groups SET is_default = 1, updated_at = ? WHERE id = ? AND is_default = 0')
        .run(now, DEFAULT_GROUP_ID);
      active = this.db.prepare('SELECT id FROM user_groups WHERE is_default = 1 LIMIT 1').get() as Row | undefined;
    }
    if (active !== undefined && filledQuotaKeys.size > 0) {
      this.syncQuotaColumnsSync(str(active.id), filledQuotaKeys, now);
    }
  }

  /** 把指定配额键的 system_settings 当前值同步写进指定组行（只动列出的键，其余列不动） */
  private syncQuotaColumnsSync(groupId: string, keys: ReadonlySet<keyof SystemSettings>, now: string): void {
    const settings = this.getSettingsSync();
    if (keys.has('maxNetworksPerUser')) {
      this.db.prepare('UPDATE user_groups SET max_networks = ?, updated_at = ? WHERE id = ?').run(settings.maxNetworksPerUser, now, groupId);
    }
    if (keys.has('defaultMaxPeers')) {
      this.db.prepare('UPDATE user_groups SET max_peers_per_network = ?, updated_at = ? WHERE id = ?').run(settings.defaultMaxPeers, now, groupId);
    }
    if (keys.has('relayRateKbps')) {
      this.db.prepare('UPDATE user_groups SET relay_rate_kbps = ?, updated_at = ? WHERE id = ?').run(settings.relayRateKbps, now, groupId);
    }
  }

  /** 默认组的三项配额写回 system_settings（用户组侧 → 设置侧的同步方向） */
  private writeDefaultQuotasToSettings(group: { maxNetworks: number; maxPeersPerNetwork: number; relayRateKbps: number }): void {
    const upsert = this.db.prepare('INSERT OR REPLACE INTO system_settings (key, value) VALUES (?, ?)');
    upsert.run(SETTINGS_KEYS.maxNetworksPerUser, encodeSettingsValue(group.maxNetworks));
    upsert.run(SETTINGS_KEYS.defaultMaxPeers, encodeSettingsValue(group.maxPeersPerNetwork));
    upsert.run(SETTINGS_KEYS.relayRateKbps, encodeSettingsValue(group.relayRateKbps));
  }

  /** 同步事务包装：SQLite 驱动是同步的，BEGIN/COMMIT 不会交错 */
  private tx<T>(fn: () => T): T {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result = fn();
      this.db.exec('COMMIT');
      return result;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  private getSettingsSync(): SystemSettings {
    const rows = this.db.prepare('SELECT key, value FROM system_settings').all() as Array<Row>;
    return parseSettingsRows(rows);
  }

  private getUserRowBy(column: 'id' | 'email', value: string): Row | undefined {
    return this.db.prepare(`SELECT * FROM users WHERE ${column} = ?`).get(value) as Row | undefined;
  }

  private getUserById(id: string): UserRecord | null {
    const row = this.getUserRowBy('id', id);
    return row === undefined ? null : mapUserRow(row);
  }

  private getGroupRowById(id: string): Row | undefined {
    return this.db.prepare('SELECT * FROM user_groups WHERE id = ?').get(id) as Row | undefined;
  }

  private getNetworkRow(id: string): Row | undefined {
    return this.db.prepare('SELECT * FROM networks WHERE id = ?').get(id) as Row | undefined;
  }

  private getMemberRow(networkId: string, nodeId: string): Row | undefined {
    return this.db
      .prepare('SELECT * FROM network_members WHERE network_id = ? AND node_id = ?')
      .get(networkId, nodeId) as Row | undefined;
  }

  /**
   * 唯一活跃管理员保护：目标是当前活跃 admin、且本次操作会移除其 admin/active 身份
   * （停用 / 降为 user）时，活跃 admin 必须多于 1，否则抛 last-admin。
   */
  private assertNotLastActiveAdmin(row: Row, nextActive: boolean, nextRole?: UserRole): void {
    const isCurrentlyActiveAdmin = str(row.role) === 'admin' && (row.active === 1 || row.active === true);
    const losesAdminStanding = (nextRole !== undefined && nextRole !== 'admin') || !nextActive;
    if (!isCurrentlyActiveAdmin || !losesAdminStanding) return;
    const countRow = this.db
      .prepare("SELECT COUNT(*) AS n FROM users WHERE role = 'admin' AND active = 1")
      .get() as Row;
    if (toNum(countRow.n) <= 1) {
      throw new StoreError('last-admin', 'cannot demote or disable the only active admin');
    }
  }

  /**
   * 有效组解析（SQLite 同步版）：配额到期或登记组行缺失时回退默认组。回退跟随当前
   * 活跃默认组（is_default = 1，可能与 grp_default 不同）；连活跃默认组都没有
   * （损坏库）时才按 grp_default id 兜底，最后按当前 system_settings 合成兜底记录。
   */
  private resolveEffectiveGroupSync(
    assignedGroupId: string,
    groupExpiresAt: string | null,
    nowMs: number,
  ): { group: UserGroupRecord; isExpiredFallback: boolean } {
    const groupById = new Map<string, UserGroupRecord>();
    if (!isUserGroupExpired(groupExpiresAt, nowMs)) {
      const assignedRow = this.getGroupRowById(assignedGroupId);
      if (assignedRow !== undefined) {
        const assigned = mapGroupRow(assignedRow);
        groupById.set(assigned.id, assigned);
      }
    }
    let fallbackDefaultGroup: UserGroupRecord | undefined;
    if (groupById.size === 0) {
      let row = this.db.prepare('SELECT * FROM user_groups WHERE is_default = 1 LIMIT 1').get() as Row | undefined;
      if (row === undefined) {
        row = this.getGroupRowById(DEFAULT_GROUP_ID);
      }
      if (row !== undefined) {
        fallbackDefaultGroup = mapGroupRow(row);
        groupById.set(fallbackDefaultGroup.id, fallbackDefaultGroup);
      }
    }
    const { effectiveGroup, isExpiredFallback } = resolveEffectiveGroupFromMap(
      { groupId: assignedGroupId, groupExpiresAt },
      groupById,
      fallbackDefaultGroup,
      nowMs,
    );
    return {
      group: effectiveGroup ?? buildSyntheticDefaultGroup(this.getSettingsSync()),
      isExpiredFallback,
    };
  }

  async getSettings(): Promise<SystemSettings> {
    return this.getSettingsSync();
  }

  async getExtendedSettings(): Promise<ExtendedSystemSettings> {
    const rows = this.db.prepare('SELECT key, value FROM system_settings').all() as Array<Row>;
    return parseExtendedSettingsRows(rows);
  }

  /**
   * 写补丁的共用实现（updateSettings / updateExtendedSettings 只差键集）：事务内
   * 逐键 upsert，改三项配额任一项即同事务写回当前活跃默认组对应列（双向同步）。
   */
  private applySettingsPatchSync(patch: ExtendedSettingsPatch, keys: ReadonlyArray<keyof ExtendedSystemSettings>): void {
    const update = this.db.prepare('INSERT OR REPLACE INTO system_settings (key, value) VALUES (?, ?)');
    this.tx(() => {
      const current = this.getSettingsSync();
      const quotaTouched = QUOTA_SETTINGS_KEYS.some((key) => patch[key] !== undefined);
      for (const key of keys) {
        const value = patch[key];
        if (value !== undefined) {
          update.run(SETTINGS_KEYS[key], encodeSettingsValue(value));
        }
      }
      if (quotaTouched) {
        this.db
          .prepare('UPDATE user_groups SET max_networks = ?, max_peers_per_network = ?, relay_rate_kbps = ?, updated_at = ? WHERE is_default = 1')
          .run(
            patch.maxNetworksPerUser ?? current.maxNetworksPerUser,
            patch.defaultMaxPeers ?? current.defaultMaxPeers,
            patch.relayRateKbps ?? current.relayRateKbps,
            nowIso(),
          );
      }
    });
  }

  async updateSettings(patch: SettingsPatch): Promise<SystemSettings> {
    this.applySettingsPatchSync(patch, Object.keys(BASE_SETTINGS_KEYS) as Array<keyof SystemSettings>);
    return this.getSettingsSync();
  }

  async updateExtendedSettings(patch: ExtendedSettingsPatch): Promise<ExtendedSystemSettings> {
    this.applySettingsPatchSync(patch, Object.keys(SETTINGS_KEYS) as Array<keyof ExtendedSystemSettings>);
    return this.getExtendedSettings();
  }

  async ensureBootstrapAdmin(input: BootstrapAdminInput): Promise<BootstrapAdminResult> {
    const existing = this.db.prepare("SELECT id FROM users WHERE role = 'admin' LIMIT 1").get() as Row | undefined;
    if (existing !== undefined) {
      return { created: false, email: input.email };
    }
    const generatedPassword = input.password === undefined ? generatePassword() : undefined;
    const passwordHash = await hashPassword(input.password ?? (generatedPassword as string));
    const id = randomBytes(12).toString('hex');
    this.db
      .prepare('INSERT INTO users (id, email, password_hash, role, active, created_at) VALUES (?, ?, ?, ?, 1, ?)')
      .run(id, input.email, passwordHash, 'admin', nowIso());
    if (generatedPassword === undefined) {
      return { created: true, email: input.email };
    }
    return { created: true, email: input.email, generatedPassword };
  }

  async createUser(input: CreateUserInput): Promise<UserRecord> {
    if (this.getUserRowBy('email', input.email) !== undefined) {
      throw new StoreError('duplicate-email', `user with email ${input.email} already exists`);
    }
    // null 与 undefined 同义（GC-fix-batch1 R3：交给 INSERT 的 COALESCE 子查询绑当前默认组）
    if (input.groupId !== undefined && input.groupId !== null && this.getGroupRowById(input.groupId) === undefined) {
      throw new StoreError('group-not-found', `user group ${input.groupId} does not exist`);
    }
    const id = randomBytes(12).toString('hex');
    // 未显式指定组（含 groupId: null）时，COALESCE 子查询在同一条 INSERT 内原子写入
    // 当前活跃默认组（可能与 grp_default 不同），无任何默认组时兜底 grp_default
    this.db
      .prepare(
        `INSERT INTO users (id, email, password_hash, role, active, group_id, group_expires_at, email_verified_at, created_at)
         VALUES (?, ?, ?, ?, 1, COALESCE(?, (SELECT id FROM user_groups WHERE is_default = 1 LIMIT 1), '${DEFAULT_GROUP_ID}'), ?, ?, ?)`,
      )
      .run(id, input.email, input.passwordHash, input.role, input.groupId ?? null, input.groupExpiresAt ?? null, input.emailVerifiedAt ?? null, nowIso());
    const created = this.getUserById(id);
    if (created === null) throw new StoreError('user-not-found', 'created user disappeared');
    return created;
  }

  async findUserByEmail(email: string): Promise<UserRecord | null> {
    const row = this.getUserRowBy('email', email);
    return row === undefined ? null : mapUserRow(row);
  }

  async findUserById(id: string): Promise<UserRecord | null> {
    return this.getUserById(id);
  }

  async listUsers(): Promise<UserRecord[]> {
    const rows = this.db.prepare('SELECT * FROM users ORDER BY created_at, id').all() as Row[];
    return rows.map(mapUserRow);
  }

  async setUserActive(userId: string, active: boolean): Promise<void> {
    this.tx(() => {
      const row = this.getUserRowBy('id', userId);
      if (row === undefined) {
        throw new StoreError('user-not-found', `user ${userId} does not exist`);
      }
      this.assertNotLastActiveAdmin(row, active);
      const result = this.db.prepare('UPDATE users SET active = ? WHERE id = ?').run(active ? 1 : 0, userId);
      if (Number(result.changes) === 0) {
        throw new StoreError('user-not-found', `user ${userId} does not exist`);
      }
      // 禁用即吊销全部登录会话
      if (!active) {
        this.db.prepare('DELETE FROM sessions WHERE user_id = ?').run(userId);
      }
    });
  }

  async updateUserByAdmin(userId: string, patch: AdminUserPatch): Promise<UserRecord> {
    return this.tx(() => {
      const row = this.getUserRowBy('id', userId);
      if (row === undefined) {
        throw new StoreError('user-not-found', `user ${userId} does not exist`);
      }
      const nextActive = patch.active ?? (row.active === 1 || row.active === true);
      const nextRole: UserRole = patch.role ?? (str(row.role) === 'admin' ? 'admin' : 'user');
      this.assertNotLastActiveAdmin(row, nextActive, nextRole);
      if (typeof patch.groupId === 'string' && this.getGroupRowById(patch.groupId) === undefined) {
        throw new StoreError('group-not-found', `user group ${patch.groupId} does not exist`);
      }
      // GC-fix-batch1 R3：string = 显式组；null = 同事务解析当前活跃默认组（可能与
      // grp_default 不同），绝不硬编码；undefined = 保持原值
      let nextGroupId: string;
      if (typeof patch.groupId === 'string') {
        nextGroupId = patch.groupId;
      } else if (patch.groupId === null) {
        const active = this.db.prepare('SELECT id FROM user_groups WHERE is_default = 1 LIMIT 1').get() as Row | undefined;
        nextGroupId = active !== undefined ? str(active.id) : DEFAULT_GROUP_ID;
      } else {
        nextGroupId = optText(row.group_id) ?? DEFAULT_GROUP_ID;
      }
      const nextGroupExpiresAt = patch.groupExpiresAt !== undefined ? patch.groupExpiresAt : optText(row.group_expires_at);
      const nextEmailVerifiedAt = patch.emailVerifiedAt !== undefined ? patch.emailVerifiedAt : optText(row.email_verified_at);
      this.db
        .prepare('UPDATE users SET role = ?, active = ?, group_id = ?, group_expires_at = ?, email_verified_at = ? WHERE id = ?')
        .run(nextRole, nextActive ? 1 : 0, nextGroupId, nextGroupExpiresAt, nextEmailVerifiedAt, userId);
      // 停用即吊销全部登录会话（与 setUserActive 同语义）
      if (!nextActive) {
        this.db.prepare('DELETE FROM sessions WHERE user_id = ?').run(userId);
      }
      const updated = this.getUserById(userId);
      if (updated === null) throw new StoreError('user-not-found', 'user disappeared after admin update');
      return updated;
    });
  }

  async deleteUser(userId: string): Promise<void> {
    this.tx(() => {
      const row = this.getUserRowBy('id', userId);
      if (row === undefined) {
        throw new StoreError('user-not-found', `user ${userId} does not exist`);
      }
      this.assertNotLastActiveAdmin(row, false);
      this.db.prepare(ARCHIVE_RELAY_LEASES).run({ $1: userId });
      this.db.prepare(ARCHIVE_RELAY_BATCHES).run({ $1: userId });
      this.db.prepare(UNLINK_RELAY_DIRECTIONS).run({ $1: userId });
      // sessions / networks / network_members / monthly_relay_usage 随外键级联清除
      this.db.prepare('DELETE FROM users WHERE id = ?').run(userId);
    });
  }

  async updateUserPassword(userId: string, passwordHash: string, keepTokenHash?: string): Promise<void> {
    this.tx(() => {
      const row = this.getUserRowBy('id', userId);
      if (row === undefined) {
        throw new StoreError('user-not-found', `user ${userId} does not exist`);
      }
      this.db.prepare('UPDATE users SET password_hash = ? WHERE id = ?').run(passwordHash, userId);
      // keepTokenHash 对应会话保留（当前设备不掉线），其余全部吊销
      if (keepTokenHash === undefined) {
        this.db.prepare('DELETE FROM sessions WHERE user_id = ?').run(userId);
      } else {
        this.db.prepare('DELETE FROM sessions WHERE user_id = ? AND token_hash <> ?').run(userId, keepTokenHash);
      }
    });
  }

  async updateUserEmail(userId: string, email: string, emailVerifiedAt: string | null): Promise<UserRecord> {
    return this.tx(() => {
      const row = this.getUserRowBy('id', userId);
      if (row === undefined) {
        throw new StoreError('user-not-found', `user ${userId} does not exist`);
      }
      const existing = this.getUserRowBy('email', email);
      if (existing !== undefined && str(existing.id) !== userId) {
        throw new StoreError('duplicate-email', `user with email ${email} already exists`);
      }
      this.db.prepare('UPDATE users SET email = ?, email_verified_at = ? WHERE id = ?').run(email, emailVerifiedAt, userId);
      const updated = this.getUserById(userId);
      if (updated === null) throw new StoreError('user-not-found', 'user disappeared after email update');
      return updated;
    });
  }

  async deleteAllUserSessions(userId: string, exceptTokenHash?: string): Promise<number> {
    return this.tx(() => {
      const row = this.getUserRowBy('id', userId);
      if (row === undefined) {
        throw new StoreError('user-not-found', `user ${userId} does not exist`);
      }
      const result =
        exceptTokenHash === undefined
          ? this.db.prepare('DELETE FROM sessions WHERE user_id = ?').run(userId)
          : this.db.prepare('DELETE FROM sessions WHERE user_id = ? AND token_hash <> ?').run(userId, exceptTokenHash);
      return Number(result.changes);
    });
  }

  async createSession(userId: string, ttlMs: number): Promise<SessionIssued> {
    const token = randomBytes(32).toString('hex');
    const tokenHash = sha256Hex(token);
    const expiresAt = new Date(Date.now() + ttlMs).toISOString();
    this.db
      .prepare('INSERT INTO sessions (token_hash, user_id, expires_at, created_at) VALUES (?, ?, ?, ?)')
      .run(tokenHash, userId, expiresAt, nowIso());
    return { token, tokenHash, expiresAt };
  }

  async getSessionUser(tokenHash: string, now: number): Promise<UserRecord | null> {
    const row = this.db
      .prepare(
        'SELECT s.expires_at AS expires_at, u.* FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.token_hash = ?',
      )
      .get(tokenHash) as Row | undefined;
    if (row === undefined) return null;
    if (Date.parse(str(row.expires_at)) <= now) return null;
    if (!(row.active === 1 || row.active === true)) return null;
    return mapUserRow(row);
  }

  async deleteSession(tokenHash: string): Promise<void> {
    this.db.prepare('DELETE FROM sessions WHERE token_hash = ?').run(tokenHash);
  }

  async pruneExpiredSessions(now: number): Promise<number> {
    const result = this.db.prepare('DELETE FROM sessions WHERE expires_at <= ?').run(new Date(now).toISOString());
    return Number(result.changes);
  }

  async listUserGroups(): Promise<UserGroupRecord[]> {
    const rows = this.db.prepare('SELECT * FROM user_groups ORDER BY is_default DESC, code').all() as Row[];
    return rows.map(mapGroupRow);
  }

  async getUserGroup(id: string): Promise<UserGroupRecord | null> {
    const row = this.getGroupRowById(id);
    return row === undefined ? null : mapGroupRow(row);
  }

  async getUserGroupByCode(code: string): Promise<UserGroupRecord | null> {
    const row = this.db.prepare('SELECT * FROM user_groups WHERE code = ?').get(code) as Row | undefined;
    return row === undefined ? null : mapGroupRow(row);
  }

  async createUserGroup(input: CreateUserGroupInput): Promise<UserGroupRecord> {
    const description = input.description ?? '';
    const isDefault = input.isDefault ?? false;
    const monthlyRelayQuotaBytes = input.monthlyRelayQuotaBytes ?? null;
    validateGroupInput({
      code: input.code,
      name: input.name,
      maxNetworks: input.maxNetworks,
      maxPeersPerNetwork: input.maxPeersPerNetwork,
      relayRateKbps: input.relayRateKbps,
      monthlyRelayQuotaBytes,
    });
    const id = `grp_${randomBytes(8).toString('hex')}`;
    const now = nowIso();
    return this.tx(() => {
      if (this.db.prepare('SELECT id FROM user_groups WHERE code = ?').get(input.code) !== undefined) {
        throw new StoreError('duplicate-group-code', `user group code ${input.code} already exists`);
      }
      if (isDefault) {
        this.db.prepare('UPDATE user_groups SET is_default = 0 WHERE is_default = 1').run();
      }
      this.db
        .prepare(
          'INSERT INTO user_groups (id, code, name, description, is_default, max_networks, max_peers_per_network, relay_rate_kbps, monthly_relay_quota_bytes, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
        )
        .run(id, input.code, input.name, description, isDefault ? 1 : 0, input.maxNetworks, input.maxPeersPerNetwork, input.relayRateKbps, monthlyRelayQuotaBytes, now, now);
      // 新默认组的三项配额写回 system_settings（同事务，双向同步）
      if (isDefault) {
        this.writeDefaultQuotasToSettings(input);
      }
      const row = this.getGroupRowById(id);
      if (row === undefined) throw new StoreError('group-not-found', 'created user group disappeared');
      return mapGroupRow(row);
    });
  }

  async updateUserGroup(id: string, patch: UpdateUserGroupPatch): Promise<UserGroupRecord> {
    return this.tx(() => {
      const existingRow = this.getGroupRowById(id);
      if (existingRow === undefined) {
        throw new StoreError('group-not-found', `user group ${id} does not exist`);
      }
      const existing = mapGroupRow(existingRow);
      // code 不可改；数值与名称规则复用 validateGroupInput（传入合并后的完整字段）
      const merged = {
        name: patch.name ?? existing.name,
        description: 'description' in patch ? (patch.description ?? '') : existing.description,
        isDefault: patch.isDefault ?? existing.isDefault,
        maxNetworks: patch.maxNetworks ?? existing.maxNetworks,
        maxPeersPerNetwork: patch.maxPeersPerNetwork ?? existing.maxPeersPerNetwork,
        relayRateKbps: patch.relayRateKbps ?? existing.relayRateKbps,
        monthlyRelayQuotaBytes: 'monthlyRelayQuotaBytes' in patch ? (patch.monthlyRelayQuotaBytes ?? null) : existing.monthlyRelayQuotaBytes,
      };
      validateGroupInput({
        code: existing.code,
        name: merged.name,
        maxNetworks: merged.maxNetworks,
        maxPeersPerNetwork: merged.maxPeersPerNetwork,
        relayRateKbps: merged.relayRateKbps,
        monthlyRelayQuotaBytes: merged.monthlyRelayQuotaBytes,
      });
      if (merged.isDefault && !existing.isDefault) {
        this.db.prepare('UPDATE user_groups SET is_default = 0 WHERE id != ? AND is_default = 1').run(id);
      }
      this.db
        .prepare(
          'UPDATE user_groups SET name = ?, description = ?, is_default = ?, max_networks = ?, max_peers_per_network = ?, relay_rate_kbps = ?, monthly_relay_quota_bytes = ?, updated_at = ? WHERE id = ?',
        )
        .run(merged.name, merged.description, merged.isDefault ? 1 : 0, merged.maxNetworks, merged.maxPeersPerNetwork, merged.relayRateKbps, merged.monthlyRelayQuotaBytes, nowIso(), id);
      // 默认组三项配额同步写回 system_settings（含「修改当前默认组配额」的情形）
      if (merged.isDefault) {
        this.writeDefaultQuotasToSettings(merged);
      }
      const updatedRow = this.getGroupRowById(id);
      if (updatedRow === undefined) throw new StoreError('group-not-found', 'user group disappeared after update');
      return mapGroupRow(updatedRow);
    });
  }

  async deleteUserGroup(id: string): Promise<void> {
    this.tx(() => {
      const row = this.getGroupRowById(id);
      if (row === undefined) {
        throw new StoreError('group-not-found', `user group ${id} does not exist`);
      }
      if (row.is_default === 1 || row.is_default === true) {
        throw new StoreError('cannot-delete-default-group', 'the default user group cannot be deleted');
      }
      const countRow = this.db.prepare('SELECT COUNT(*) AS n FROM users WHERE group_id = ?').get(id) as Row;
      if (toNum(countRow.n) > 0) {
        throw new StoreError('group-in-use', `user group ${id} still has users assigned`);
      }
      this.db.prepare('DELETE FROM user_groups WHERE id = ?').run(id);
    });
  }

  async countUsersByGroup(): Promise<Map<string, number>> {
    const rows = this.db
      .prepare('SELECT group_id, COUNT(*) AS count FROM users GROUP BY group_id')
      .all() as Row[];
    const counts = new Map<string, number>();
    for (const row of rows) {
      counts.set(str(row.group_id), toNum(row.count));
    }
    return counts;
  }

  async countUsersInGroup(groupId: string): Promise<number> {
    const row = this.db
      .prepare('SELECT COUNT(*) AS count FROM users WHERE group_id = ?')
      .get(groupId) as Row | undefined;
    return row === undefined ? 0 : toNum(row.count);
  }

  async resolveEffectiveUserQuota(userId: string, nowMs?: number): Promise<EffectiveUserQuota> {
    const at = nowMs ?? Date.now();
    const row = this.getUserRowBy('id', userId);
    if (row === undefined) {
      throw new StoreError('user-not-found', `user ${userId} does not exist`);
    }
    const user = mapUserRow(row);
    const { group, isExpiredFallback } = this.resolveEffectiveGroupSync(user.groupId, user.groupExpiresAt, at);
    const yearMonth = currentUtcYearMonth(at);
    const usageRow = this.db
      .prepare('SELECT CAST(relay_bytes AS TEXT) AS relay_bytes FROM monthly_relay_usage WHERE user_id = ? AND year_month = ?')
      .get(userId, yearMonth) as Row | undefined;
    return {
      group,
      assignedGroupId: user.groupId,
      groupExpiresAt: user.groupExpiresAt,
      isExpiredFallback,
      yearMonth,
      monthlyRelayUsedBytes: usageRow === undefined ? 0 : toNum(usageRow.relay_bytes),
    };
  }

  async resolveNetworkEffectiveQuota(networkId: string, nowMs?: number): Promise<EffectiveUserQuota> {
    const row = this.getNetworkRow(networkId);
    if (row === undefined) {
      throw new StoreError('network-not-found', `network ${networkId} does not exist`);
    }
    return this.resolveEffectiveUserQuota(str(row.owner_id), nowMs);
  }

  async resolveNetworkRelayRates(networkIds: ReadonlyArray<string>, nowMs?: number): Promise<Map<string, number>> {
    const uniqueIds = [...new Set(networkIds)];
    const rates = new Map<string, number>();
    if (uniqueIds.length === 0) return rates;
    const at = nowMs ?? Date.now();
    let syntheticDefault: UserGroupRecord | undefined;
    let succeededChunks = 0;
    let lastChunkError: unknown;
    for (let offset = 0; offset < uniqueIds.length; offset += SQLITE_IN_CHUNK_SIZE) {
      const chunk = uniqueIds.slice(offset, offset + SQLITE_IN_CHUNK_SIZE);
      const placeholders = chunk.map(() => '?').join(', ');
      const sql = `SELECT
             n.id AS network_id,
             u.group_expires_at AS group_expires_at,
             ug.relay_rate_kbps AS assigned_rate_kbps,
             dg.relay_rate_kbps AS default_rate_kbps
           FROM networks n
           JOIN users u ON u.id = n.owner_id
           LEFT JOIN user_groups ug ON ug.id = u.group_id
           LEFT JOIN (
             SELECT relay_rate_kbps
             FROM user_groups
             WHERE is_default = 1 OR id = ?
             ORDER BY is_default DESC
             LIMIT 1
           ) dg ON 1 = 1
           WHERE n.id IN (${placeholders})`;
      let rows: Row[] | undefined;
      let chunkError: unknown;
      for (let attempt = 0; attempt < 2; attempt += 1) {
        try {
          rows = this.db.prepare(sql).all(DEFAULT_GROUP_ID, ...chunk) as Row[];
          chunkError = undefined;
          break;
        } catch (err) {
          chunkError = err;
        }
      }
      if (rows === undefined) {
        lastChunkError = chunkError;
        continue;
      }
      succeededChunks += 1;
      for (const row of rows) {
        const groupExpiresAt = optText(row.group_expires_at);
        const isExpiredFallback = isUserGroupExpired(groupExpiresAt, at);
        const assignedExists = row.assigned_rate_kbps !== null && row.assigned_rate_kbps !== undefined;
        let rateKbps: number;
        if (!isExpiredFallback && assignedExists) {
          rateKbps = toNum(row.assigned_rate_kbps);
        } else if (row.default_rate_kbps !== null && row.default_rate_kbps !== undefined) {
          rateKbps = toNum(row.default_rate_kbps);
        } else {
          syntheticDefault ??= buildSyntheticDefaultGroup(this.getSettingsSync());
          rateKbps = syntheticDefault.relayRateKbps;
        }
        rates.set(str(row.network_id), rateKbps);
      }
    }
    if (succeededChunks === 0 && lastChunkError !== undefined) {
      throw lastChunkError;
    }
    return rates;
  }

  async resolveNetworkOwnerQuotas(
    networkIds: ReadonlyArray<string>,
    nowMs?: number,
  ): Promise<Map<string, NetworkOwnerQuotaRecord>> {
    const uniqueIds = [...new Set(networkIds)];
    const quotas = new Map<string, NetworkOwnerQuotaRecord>();
    if (uniqueIds.length === 0) return quotas;
    const at = nowMs ?? Date.now();
    const yearMonth = currentUtcYearMonth(at);
    let syntheticDefault: UserGroupRecord | undefined;
    let succeededChunks = 0;
    let lastChunkError: unknown;
    for (let offset = 0; offset < uniqueIds.length; offset += SQLITE_IN_CHUNK_SIZE) {
      const chunk = uniqueIds.slice(offset, offset + SQLITE_IN_CHUNK_SIZE);
      const placeholders = chunk.map(() => '?').join(', ');
      const sql = `SELECT
             n.id AS network_id,
             n.owner_id AS owner_id,
             u.role AS owner_role,
             u.group_expires_at AS group_expires_at,
             ug.relay_rate_kbps AS assigned_rate_kbps,
             CAST(ug.monthly_relay_quota_bytes AS TEXT) AS assigned_quota_bytes,
             dg.relay_rate_kbps AS default_rate_kbps,
             CAST(dg.monthly_relay_quota_bytes AS TEXT) AS default_quota_bytes,
             CAST(m.relay_bytes AS TEXT) AS relay_bytes
           FROM networks n
           JOIN users u ON u.id = n.owner_id
           LEFT JOIN user_groups ug ON ug.id = u.group_id
           LEFT JOIN (
             SELECT relay_rate_kbps, monthly_relay_quota_bytes
             FROM user_groups
             WHERE is_default = 1 OR id = ?
             ORDER BY is_default DESC
             LIMIT 1
           ) dg ON 1 = 1
           LEFT JOIN monthly_relay_usage m ON m.user_id = n.owner_id AND m.year_month = ?
           WHERE n.id IN (${placeholders})`;
      let rows: Row[] | undefined;
      let chunkError: unknown;
      for (let attempt = 0; attempt < 2; attempt += 1) {
        try {
          rows = this.db.prepare(sql).all(DEFAULT_GROUP_ID, yearMonth, ...chunk) as Row[];
          chunkError = undefined;
          break;
        } catch (err) {
          chunkError = err;
        }
      }
      if (rows === undefined) {
        lastChunkError = chunkError;
        continue;
      }
      succeededChunks += 1;
      for (const row of rows) {
        const groupExpiresAt = optText(row.group_expires_at);
        const isExpiredFallback = isUserGroupExpired(groupExpiresAt, at);
        const assignedExists = row.assigned_rate_kbps !== null && row.assigned_rate_kbps !== undefined;
        let relayRateKbps: number;
        let monthlyRelayQuotaBytes: number | null;
        if (!isExpiredFallback && assignedExists) {
          relayRateKbps = toNum(row.assigned_rate_kbps);
          monthlyRelayQuotaBytes =
            row.assigned_quota_bytes === null || row.assigned_quota_bytes === undefined
              ? null
              : toNum(row.assigned_quota_bytes);
        } else if (row.default_rate_kbps !== null && row.default_rate_kbps !== undefined) {
          relayRateKbps = toNum(row.default_rate_kbps);
          monthlyRelayQuotaBytes =
            row.default_quota_bytes === null || row.default_quota_bytes === undefined
              ? null
              : toNum(row.default_quota_bytes);
        } else {
          syntheticDefault ??= buildSyntheticDefaultGroup(this.getSettingsSync());
          relayRateKbps = syntheticDefault.relayRateKbps;
          monthlyRelayQuotaBytes = syntheticDefault.monthlyRelayQuotaBytes;
        }
        quotas.set(str(row.network_id), {
          ownerId: str(row.owner_id),
          isAdmin: str(row.owner_role) === 'admin',
          relayRateKbps,
          monthlyRelayQuotaBytes,
          dbUsedBytes: row.relay_bytes === null || row.relay_bytes === undefined ? 0 : toNum(row.relay_bytes),
          yearMonth,
          groupExpiresAt,
          isExpiredFallback,
        });
      }
    }
    if (succeededChunks === 0 && lastChunkError !== undefined) {
      throw lastChunkError;
    }
    return quotas;
  }

  async getMonthlyRelayUsage(userId: string, yearMonth: string): Promise<number> {
    const row = this.db
      .prepare('SELECT CAST(relay_bytes AS TEXT) AS relay_bytes FROM monthly_relay_usage WHERE user_id = ? AND year_month = ?')
      .get(userId, yearMonth) as Row | undefined;
    return row === undefined ? 0 : toNum(row.relay_bytes);
  }

  async listMonthlyRelayUsage(yearMonth: string): Promise<Map<string, number>> {
    const rows = this.db
      .prepare('SELECT user_id, CAST(relay_bytes AS TEXT) AS relay_bytes FROM monthly_relay_usage WHERE year_month = ?')
      .all(yearMonth) as Row[];
    const usage = new Map<string, number>();
    for (const row of rows) {
      usage.set(str(row.user_id), toNum(row.relay_bytes));
    }
    return usage;
  }

  async countNetworksByOwner(): Promise<Map<string, number>> {
    const rows = this.db
      .prepare('SELECT owner_id, COUNT(*) AS count FROM networks GROUP BY owner_id')
      .all() as Row[];
    const counts = new Map<string, number>();
    for (const row of rows) {
      counts.set(str(row.owner_id), toNum(row.count));
    }
    return counts;
  }

  async sumCumulativeRelayBytes(): Promise<number> {
    const row = this.db
      .prepare('SELECT CAST(COALESCE(SUM(cumulative_relay_bytes), 0) AS TEXT) AS total FROM network_members')
      .get() as Row | undefined;
    return row === undefined ? 0 : toNum(row.total);
  }

  async countNetworkMemberStats(networkIds: ReadonlyArray<string>): Promise<Map<string, NetworkMemberStats>> {
    const stats = new Map<string, NetworkMemberStats>();
    if (networkIds.length === 0) return stats;
    const uniqueIds = [...new Set(networkIds)];
    const chunkSize = 500;
    for (let offset = 0; offset < uniqueIds.length; offset += chunkSize) {
      const chunk = uniqueIds.slice(offset, offset + chunkSize);
      const placeholders = chunk.map(() => '?').join(', ');
      const rows = this.db
        .prepare(
          `SELECT network_id,
            COALESCE(SUM(CASE WHEN status IN (${OCCUPYING_SQL}) THEN 1 ELSE 0 END), 0) AS total_devices,
            COALESCE(SUM(CASE WHEN status = 'pending' THEN 1 ELSE 0 END), 0) AS pending_count
           FROM network_members
           WHERE network_id IN (${placeholders})
           GROUP BY network_id`,
        )
        .all(...chunk) as Row[];
      for (const row of rows) {
        stats.set(str(row.network_id), {
          totalDevices: toNum(row.total_devices),
          pendingCount: toNum(row.pending_count),
        });
      }
    }
    return stats;
  }

  async reserveRelayLease(input: RelayLeaseRequest, nowMs = Date.now()): Promise<RelayLease | null> {
    checkLeaseRequest(input);
    return this.tx(() => {
      const lookup = this.db.prepare('SELECT * FROM relay_byte_leases WHERE lease_id = ?');
      const existing = lookup.get(input.leaseId) as Row | undefined;
      if (existing !== undefined) return readLease(input, existing);
      const archived = this.db.prepare('SELECT relay_id FROM relay_deleted_leases WHERE lease_id = ?').get(input.leaseId);
      if (archived !== undefined) {
        if (archived.relay_id !== input.relayId) throw new StoreError('relay-ledger-conflict');
        return null;
      }
      const network = this.getNetworkRow(input.networkId);
      if (network === undefined) throw new StoreError('network-not-found');
      const ownerId = str(network.owner_id);
      const row = this.getUserRowBy('id', ownerId);
      if (row === undefined) throw new StoreError('user-not-found');
      const user = mapUserRow(row);
      if (!user.active) return null;
      const { group, isExpiredFallback } = this.resolveEffectiveGroupSync(user.groupId, user.groupExpiresAt, nowMs);
      const { yearMonth, expiresAt } = relayLeaseWindow(nowMs, isExpiredFallback ? null : user.groupExpiresAt);
      const usage = this.db.prepare('SELECT CAST(relay_bytes AS TEXT) AS relay_bytes FROM monthly_relay_usage WHERE user_id = ? AND year_month = ?')
        .get(ownerId, yearMonth) as Row | undefined;
      const reserved = this.db.prepare('SELECT CAST(COALESCE(SUM(outstanding_bytes), 0) AS TEXT) AS bytes FROM relay_byte_leases WHERE owner_id = ? AND year_month = ?')
        .get(ownerId, yearMonth) as Row;
      const granted = balanceForLease(input, user.role === 'admin' ? null : group.monthlyRelayQuotaBytes,
        Number(usage?.relay_bytes ?? 0), toNum(reserved.bytes));
      if (granted === null) return null;
      this.db.prepare(`INSERT INTO relay_byte_leases
        (lease_id, relay_id, network_id, owner_id, year_month, requested_bytes, granted_bytes, outstanding_bytes, expires_at_ms)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`)
        .run(input.leaseId, input.relayId, input.networkId, ownerId, yearMonth, input.bytes, granted, granted, expiresAt);
      return { ...input, bytes: granted, ownerId, yearMonth, expiresAt };
    });
  }

  async settleRelayBatch(input: RelayUsageBatch): Promise<RelayUsageBatch> {
    checkUsageBatch(input);
    return this.tx(() => {
      const existing = this.db.prepare(`${SELECT_RELAY_BATCH} WHERE b.relay_id = $relay AND b.boot_id = $boot AND b.sequence_no = $sequence`)
        .get({ relay: input.relayId, boot: input.bootId, sequence: input.sequence }) as Row | undefined;
      if (existing !== undefined) return readAcknowledgement(input, existing);
      const lease = this.db.prepare('SELECT * FROM relay_byte_leases WHERE lease_id = ?').get(input.leaseId) as Row | undefined;
      const deleted = lease === undefined;
      const ledgerLease = lease ?? this.db.prepare('SELECT * FROM relay_deleted_leases WHERE lease_id = ?').get(input.leaseId);
      const outstanding = outstandingAfterBatch(input, ledgerLease);
      this.db.prepare(`INSERT INTO ${deleted ? 'relay_deleted_batches' : 'relay_usage_batches'}
        (relay_id, boot_id, sequence_no, lease_id, data_bytes, control_bytes, final_batch) VALUES (?, ?, ?, ?, ?, ?, ?)`)
        .run(input.relayId, input.bootId, input.sequence, input.leaseId, input.dataBytes, input.controlBytes, Number(input.final));
      const direction = relayBatchDirectionValues(input, lease);
      if (direction !== null) {
        this.db.prepare(`${INSERT_RELAY_BATCH_DIRECTIONS} VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(...direction);
      }
      this.db.prepare(`UPDATE ${deleted ? 'relay_deleted_leases' : 'relay_byte_leases'} SET outstanding_bytes = ?, closed = ? WHERE lease_id = ?`)
        .run(outstanding, Number(input.final), input.leaseId);
      if (!deleted && input.dataBytes > 0) {
        this.db.prepare(`INSERT INTO monthly_relay_usage (user_id, year_month, relay_bytes) VALUES (?, ?, ?)
          ON CONFLICT(user_id, year_month) DO UPDATE SET relay_bytes = relay_bytes + excluded.relay_bytes`)
          .run(str(lease?.owner_id), str(lease?.year_month), input.dataBytes);
      }
      return { ...input };
    });
  }

  async getRelayLedgerTotals(ownerId: string, yearMonth: string): Promise<RelayLedgerTotals> {
    const row = this.db.prepare(`SELECT
      COALESCE((SELECT CAST(relay_bytes AS TEXT) FROM monthly_relay_usage WHERE user_id = $owner AND year_month = $month), '0') AS data_bytes,
      CAST((SELECT COALESCE(SUM(outstanding_bytes), 0) FROM relay_byte_leases WHERE owner_id = $owner AND year_month = $month) AS TEXT) AS reserved_bytes,
      CAST((SELECT COALESCE(SUM(b.control_bytes), 0) FROM relay_usage_batches b JOIN relay_byte_leases l ON l.lease_id = b.lease_id
        WHERE l.owner_id = $owner AND l.year_month = $month) AS TEXT) AS control_bytes`)
      .get({ owner: ownerId, month: yearMonth }) as Row;
    return { dataBytes: Number(row.data_bytes), controlBytes: Number(row.control_bytes), reservedBytes: Number(row.reserved_bytes) };
  }

  /** (email, purpose) 最新一条活跃（未消费且未过期）验证码行 */
  private getActiveOtpRow(email: string, purpose: string, now: string): Row | undefined {
    return this.db
      .prepare(
        'SELECT * FROM email_otps WHERE email = ? AND purpose = ? AND consumed_at IS NULL AND expires_at > ? ORDER BY created_at DESC, id DESC LIMIT 1',
      )
      .get(email, purpose, now) as Row | undefined;
  }

  async issueEmailOtp(input: IssueEmailOtpInput): Promise<EmailOtpIssued> {
    const email = input.email.trim().toLowerCase();
    const nowMs = input.nowMs ?? Date.now();
    const now = new Date(nowMs).toISOString();
    const expiresAt = new Date(nowMs + input.ttlMs).toISOString();
    const cooldownUntil = new Date(nowMs + input.cooldownMs).toISOString();
    return this.tx(() => {
      const active = this.getActiveOtpRow(email, input.purpose, now);
      if (active !== undefined) {
        const activeCooldown = Date.parse(str(active.cooldown_until));
        if (Number.isFinite(activeCooldown) && activeCooldown > nowMs) {
          throw new StoreError('otp-cooldown', `an otp for ${email} (${input.purpose}) was issued recently`);
        }
      }
      // 冷却已过：旧未消费行全部置为已消费，再插入新行
      this.db
        .prepare('UPDATE email_otps SET consumed_at = ? WHERE email = ? AND purpose = ? AND consumed_at IS NULL')
        .run(now, email, input.purpose);
      const id = randomBytes(12).toString('hex');
      this.db
        .prepare(
          'INSERT INTO email_otps (id, email, purpose, code_hash, attempts, expires_at, cooldown_until, consumed_at, created_at) VALUES (?, ?, ?, ?, 0, ?, ?, NULL, ?)',
        )
        .run(id, email, input.purpose, input.codeHash, expiresAt, cooldownUntil, now);
      return { id, email, purpose: input.purpose, expiresAt, cooldownUntil };
    });
  }

  async clearEmailOtp(email: string, purpose: EmailOtpPurpose): Promise<void> {
    this.db
      .prepare('DELETE FROM email_otps WHERE email = ? AND purpose = ? AND consumed_at IS NULL')
      .run(email.trim().toLowerCase(), purpose);
  }

  async verifyAndConsumeEmailOtp(input: VerifyEmailOtpInput): Promise<void> {
    const email = input.email.trim().toLowerCase();
    const nowMs = input.nowMs ?? Date.now();
    const now = new Date(nowMs).toISOString();
    // 关键：决策在事务内落库（消费 / 计错次数），StoreError 必须在事务提交之后抛——
    // 事务回调里直接 throw 会回滚，attempts 永远加不上去，5 次锁定形同虚设。
    const outcome = this.tx(() => {
      const row = this.getActiveOtpRow(email, input.purpose, now);
      if (row === undefined) {
        return 'invalid' as const;
      }
      const decision = decideOtpVerify({ codeHash: str(row.code_hash), attempts: toNum(row.attempts) }, input.codeHash, input.maxAttempts);
      if (decision.action === 'consume') {
        this.db.prepare('UPDATE email_otps SET consumed_at = ? WHERE id = ?').run(now, str(row.id));
      } else if (decision.action === 'count-attempt') {
        this.db.prepare('UPDATE email_otps SET attempts = attempts + 1 WHERE id = ?').run(str(row.id));
      }
      return decision.outcome;
    });
    if (outcome === 'locked') {
      throw new StoreError('otp-locked', `otp for ${email} (${input.purpose}) is locked after too many failed attempts`);
    }
    if (outcome === 'invalid') {
      throw new StoreError('otp-invalid', `otp for ${email} (${input.purpose}) is invalid or expired`);
    }
  }

  async pruneExpiredOtps(nowMs: number): Promise<number> {
    const result = this.db.prepare('DELETE FROM email_otps WHERE expires_at <= ?').run(new Date(nowMs).toISOString());
    return Number(result.changes);
  }

  async createNetwork(input: CreateNetworkInput): Promise<NetworkRecord> {
    const id = randomId16();
    const now = Date.now();
    this.tx(() => {
      const owner = this.db
        .prepare('SELECT role, group_id, group_expires_at FROM users WHERE id = ?')
        .get(input.ownerId) as Row | undefined;
      if (owner === undefined) {
        throw new StoreError('user-not-found', `owner ${input.ownerId} does not exist`);
      }
      if (str(owner.role) !== 'admin') {
        // 原子配额：同一事务内解析有效组限额并计数比较（BEGIN IMMEDIATE 已串行化写者）。
        // 有效组 = 登记组（缺失/到期回退默认组）；组行全缺（损坏库）由 resolveEffectiveGroupSync
        // 兜底按 system_settings 合成，行为与旧版配额一致。
        const assignedGroupId = optText(owner.group_id) ?? DEFAULT_GROUP_ID;
        const groupExpiresAt = optText(owner.group_expires_at);
        const { group } = this.resolveEffectiveGroupSync(assignedGroupId, groupExpiresAt, now);
        const countRow = this.db
          .prepare('SELECT COUNT(*) AS n FROM networks WHERE owner_id = ?')
          .get(input.ownerId) as Row;
        if (toNum(countRow.n) >= group.maxNetworks) {
          throw new StoreError('quota-exceeded', `network quota exhausted (limit ${group.maxNetworks})`);
        }
      }
      const joinKeyEnc = input.joinKeyEnc ?? '';
      const hasInvite = joinKeyEnc !== '';
      this.db
        .prepare(
          'INSERT INTO networks (id, owner_id, name, admission_mode, join_key_enc, max_peers, peer_direct_max_rtt_ms, created_at, join_key_expires_at, join_key_max_uses) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
        )
        .run(
          id,
          input.ownerId,
          input.name,
          input.admissionMode,
          joinKeyEnc,
          input.maxPeers,
          input.peerDirectMaxRttMs ?? PEER_DIRECT_MAX_RTT_MS_DEFAULT,
          nowIso(),
          hasInvite ? new Date(now + resolveInviteTtlMs(input)).toISOString() : null,
          hasInvite ? (input.inviteMaxUses ?? DEFAULT_INVITE_MAX_USES) : 0,
        );
    });
    const row = this.getNetworkRow(id);
    if (row === undefined) throw new StoreError('network-not-found', 'created network disappeared');
    return mapNetworkRow(row);
  }

  async listNetworksByOwner(ownerId: string): Promise<NetworkRecord[]> {
    const rows = this.db
      .prepare('SELECT * FROM networks WHERE owner_id = ? ORDER BY created_at, id')
      .all(ownerId) as Row[];
    return rows.map(mapNetworkRow);
  }

  async listPublicNetworks(): Promise<Array<{ id: string; name: string; admissionMode: AdmissionMode }>> {
    const rows = this.db
      .prepare(
        'SELECT n.id, n.name, n.admission_mode FROM networks n JOIN users u ON u.id = n.owner_id WHERE u.active = 1 ORDER BY n.created_at, n.id',
      )
      .all() as Row[];
    return rows.map((row) => ({
      id: str(row.id),
      name: str(row.name),
      admissionMode: str(row.admission_mode) as AdmissionMode,
    }));
  }

  async getNetwork(id: string): Promise<NetworkRecord | null> {
    const row = this.getNetworkRow(id);
    return row === undefined ? null : mapNetworkRow(row);
  }

  async updateNetwork(id: string, patch: NetworkPatch): Promise<NetworkRecord | null> {
    const assignments: string[] = [];
    const values: Array<string | number> = [];
    for (const [column, value] of [
      ['name', patch.name],
      ['admission_mode', patch.admissionMode],
      ['max_peers', patch.maxPeers],
      ['peer_direct_max_rtt_ms', patch.peerDirectMaxRttMs],
    ] as const) {
      if (value !== undefined) {
        values.push(value);
        assignments.push(`${column} = ?`);
      }
    }
    if (assignments.length > 0) {
      this.db.prepare(`UPDATE networks SET ${assignments.join(', ')} WHERE id = ?`).run(...values, id);
    }
    const updated = this.getNetworkRow(id);
    return updated === undefined ? null : mapNetworkRow(updated);
  }

  async rotateNetworkJoinKey(id: string, newJoinKeyEnc: string, options: InviteLinkOptions = {}): Promise<void> {
    this.db.prepare('UPDATE networks SET join_key_enc = ?, join_key_expires_at = ?, join_key_max_uses = ?, join_key_uses = 0 WHERE id = ?')
      .run(newJoinKeyEnc, new Date(Date.now() + resolveInviteTtlMs(options)).toISOString(), options.inviteMaxUses ?? DEFAULT_INVITE_MAX_USES, id);
  }

  async deleteNetwork(id: string): Promise<void> {
    // network_members 由 FK ON DELETE CASCADE 级联清除
    this.db.prepare('DELETE FROM networks WHERE id = ?').run(id);
  }

  async upsertMemberJoinAttempt(input: JoinAttemptInput): Promise<MemberRecord | null> {
    return this.tx(() => {
      const network = this.db
        .prepare('SELECT * FROM networks WHERE id = ?')
        .get(input.networkId) as Row | undefined;
      if (network === undefined) {
        throw new StoreError('network-not-found', `network ${input.networkId} does not exist`);
      }
      const existing = this.getMemberRow(input.networkId, input.nodeId);

      let capacityUsed = 0;
      let decisionExisting: { status: MemberStatus; publicKeyHex: string } | null = null;
      if (existing !== undefined) {
        decisionExisting = {
          status: decodeMemberStatus(str(existing.status)),
          publicKeyHex: str(existing.public_key_hex),
        };
      }
      // 容量计数在首次准入、revoked 重入或 pending（补交口令直升 / 换钥滑入 mismatch）时查询；
      // 口径与 approve 审批一致：authorized+paused+mismatch（PC-10 统一占席规则）
      if (decisionExisting === null || decisionExisting.status === 'revoked' || decisionExisting.status === 'pending') {
        const countRow = this.db
          .prepare(`SELECT COUNT(*) AS n FROM network_members WHERE network_id = ? AND status IN (${OCCUPYING_SQL})`)
          .get(input.networkId) as Row;
        capacityUsed = toNum(countRow.n);
      }

      // GC-fix-batch1 R1：调用方压入的 maxPeersCap 与网络容量取小后作为同一事务内的
      // 有效席位上限（非管理员属主的用户组 maxPeersPerNetwork 经此原子生效）
      const effectiveMax = input.maxPeersCap !== undefined
        ? Math.min(toNum(network.max_peers), input.maxPeersCap)
        : toNum(network.max_peers);
      const storedKeyEnc = str(network.join_key_enc);
      const expiresAtRaw = optText(network.join_key_expires_at);
      const expiresAtMs = expiresAtRaw === null ? NaN : Date.parse(expiresAtRaw);
      const inviteUsable = storedKeyEnc !== ''
        && Number.isFinite(expiresAtMs)
        && Date.now() < expiresAtMs
        && toNum(network.join_key_uses) < toNum(network.join_key_max_uses);
      const inviteMatched = input.joinKeyMatched && storedKeyEnc !== '' && input.verifiedJoinKeyEnc === storedKeyEnc;
      const pairing = input.pairingOwnerId !== undefined;
      if (pairing && input.pairingOwnerId !== str(network.owner_id)) return null;
      const decision = decideJoinAttempt({
        admissionMode: str(network.admission_mode) as AdmissionMode,
        maxPeers: effectiveMax,
        existing: decisionExisting,
        incomingPublicKeyHex: input.publicKeyHex,
        joinKeyMatched: pairing || (inviteMatched && inviteUsable),
        capacityUsed,
        isReconnect: input.isReconnect,
      });

      if (decision === 'removed') {
        throw new StoreError('member-removed', `member ${input.nodeId} was removed from network ${input.networkId}`);
      }
      if (decision === 'reject') {
        if (inviteMatched && !inviteUsable) throw new StoreError('invite-expired', 'invite link expired or exhausted');
        return null;
      }
      if (decision === 'limit-reached') {
        throw new StoreError('limit-reached', `network ${input.networkId} is at max peers (${effectiveMax})`);
      }
      const deviceRole = pairing ? 'owner' : 'member';
      if (decision === 'keep' && existing !== undefined) {
        if (!pairing || existing.device_role === deviceRole) return mapMemberRow(existing);
        const updated = this.db.prepare('UPDATE network_members SET device_role = ? WHERE network_id = ? AND node_id = ? RETURNING *')
          .get(deviceRole, input.networkId, input.nodeId) as Row;
        return mapMemberRow(updated);
      }
      if (decision === 'authorize' && !pairing) {
        this.db.prepare('UPDATE networks SET join_key_uses = join_key_uses + 1 WHERE id = ?').run(input.networkId);
      }
      if (decision === 'mismatch' && existing !== undefined) {
        this.db
          .prepare('UPDATE network_members SET status = ?, candidate_public_key_hex = ? WHERE network_id = ? AND node_id = ?')
          .run('mismatch', input.publicKeyHex, input.networkId, input.nodeId);
      } else if (decision === 'authorize' || decision === 'pending') {
        const nextStatus: MemberStatus = decision === 'authorize' ? 'authorized' : 'pending';
        if (existing !== undefined) {
          this.db
            .prepare(
              'UPDATE network_members SET status = ?, public_key_hex = ?, candidate_public_key_hex = NULL, created_at = ?, device_role = ? WHERE network_id = ? AND node_id = ?',
            )
            .run(nextStatus, input.publicKeyHex, nowIso(), deviceRole, input.networkId, input.nodeId);
        } else {
          const hostedRouteId = deriveHostedRouteId(input.networkId, input.nodeId);
          this.db
            .prepare(
              'INSERT INTO network_members (network_id, node_id, name, note, hosted_route_id, status, public_key_hex, candidate_public_key_hex, nat_type, created_at, device_role) VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?)',
            )
            .run(
              input.networkId,
              input.nodeId,
              input.name ?? null,
              input.note ?? null,
              hostedRouteId,
              nextStatus,
              input.publicKeyHex,
              'unknown',
              nowIso(),
              deviceRole,
            );
        }
      }
      const row = this.getMemberRow(input.networkId, input.nodeId);
      if (row === undefined) throw new StoreError('member-not-found', 'member disappeared after join attempt');
      return mapMemberRow(row);
    });
  }

  async transitionMemberStatus(
    networkId: string,
    nodeId: string,
    action: TransitionAction,
    maxPeersCap?: number,
  ): Promise<MemberRecord> {
    return this.tx(() => {
      const row = this.db
        .prepare(
          'SELECT m.*, n.max_peers AS max_peers FROM network_members m JOIN networks n ON n.id = m.network_id WHERE m.network_id = ? AND m.node_id = ?',
        )
        .get(networkId, nodeId) as Row | undefined;
      if (row === undefined) {
        throw new StoreError('member-not-found', `member ${nodeId} does not exist in network ${networkId}`);
      }
      const status = decodeMemberStatus(str(row.status));
      const outcome = decideTransition(status, action);
      if (outcome === 'invalid') {
        throw new StoreError('invalid-transition', `action ${action} not allowed from status ${status}`);
      }
      // F2 加固：repin 前要求候选公钥存在；缺失（数据损坏）绝不把 "null" 写进 public_key_hex
      const candidateHex = typeof row.candidate_public_key_hex === 'string' && row.candidate_public_key_hex.length > 0 ? row.candidate_public_key_hex : null;
      if (outcome.requiresCandidate === true && candidateHex === null) {
        throw new StoreError('invalid-transition', `repin requires a stored candidate public key (member ${nodeId})`);
      }
      if (outcome.needsCapacityCheck === true) {
        // GC-fix-batch1 R1：maxPeersCap 压低有效上限（与网络容量取小），approve 的
        // 空位判定在同一事务内对照压低后的上限（并发 TOCTOU 超限在此被挡）
        const effectiveMax = maxPeersCap !== undefined ? Math.min(toNum(row.max_peers), maxPeersCap) : toNum(row.max_peers);
        // PC-10 统一口径：mismatch 也占席，approve 的空位判定必须把 mismatch 计入
        const countRow = this.db
          .prepare(`SELECT COUNT(*) AS n FROM network_members WHERE network_id = ? AND status IN (${OCCUPYING_SQL})`)
          .get(networkId) as Row;
        if (toNum(countRow.n) >= effectiveMax) {
          throw new StoreError('limit-reached', `network ${networkId} is at max peers (${effectiveMax})`);
        }
      }
      const nextPublicKey = outcome.promoteCandidate === true ? (candidateHex as string) : str(row.public_key_hex);
      this.db
        .prepare(
          'UPDATE network_members SET status = ?, public_key_hex = ?, candidate_public_key_hex = NULL, device_role = ? WHERE network_id = ? AND node_id = ?',
        )
        .run(outcome.next, nextPublicKey, outcome.promoteCandidate === true ? 'member' : row.device_role as string | null, networkId, nodeId);
      const updated = this.getMemberRow(networkId, nodeId);
      if (updated === undefined) throw new StoreError('member-not-found', 'member disappeared after transition');
      return mapMemberRow(updated);
    });
  }

  async updateMemberProfile(networkId: string, nodeId: string, patch: MemberProfilePatch): Promise<MemberRecord> {
    return this.tx(() => {
      const existing = this.getMemberRow(networkId, nodeId);
      if (existing === undefined) {
        throw new StoreError('member-not-found', `member ${nodeId} does not exist in network ${networkId}`);
      }
      const nextName = 'name' in patch ? (patch.name ?? null) : (typeof existing.name === 'string' ? existing.name : null);
      const nextNote = 'note' in patch ? (patch.note ?? null) : (typeof existing.note === 'string' ? existing.note : null);
      const nextPwaSubdomain =
        'pwaSubdomain' in patch
          ? (patch.pwaSubdomain ?? null)
          : (typeof existing.pwa_subdomain === 'string' && existing.pwa_subdomain.length > 0 ? existing.pwa_subdomain : null);
      if (nextPwaSubdomain !== null) {
        const conflict = this.db
          .prepare('SELECT network_id, node_id FROM network_members WHERE pwa_subdomain = ? AND NOT (network_id = ? AND node_id = ?) LIMIT 1')
          .get(nextPwaSubdomain, networkId, nodeId);
        if (conflict !== undefined) {
          throw new StoreError('duplicate-pwa-subdomain', `pwa subdomain ${nextPwaSubdomain} is already in use`);
        }
      }
      try {
        this.db
          .prepare('UPDATE network_members SET name = ?, note = ?, pwa_subdomain = ? WHERE network_id = ? AND node_id = ?')
          .run(nextName, nextNote, nextPwaSubdomain, networkId, nodeId);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (msg.includes('UNIQUE constraint failed') && msg.includes('pwa_subdomain')) {
          throw new StoreError('duplicate-pwa-subdomain', `pwa subdomain ${nextPwaSubdomain ?? ''} is already in use`);
        }
        throw err;
      }
      const updated = this.getMemberRow(networkId, nodeId);
      if (updated === undefined) throw new StoreError('member-not-found', 'member disappeared after profile update');
      return mapMemberRow(updated);
    });
  }

  private mapPwaLookup(row: Row): PwaMemberLookup {
    return {
      networkId: str(row.network_id),
      nodeId: str(row.node_id),
      status: decodeMemberStatus(str(row.status)),
      name: optText(row.name),
      pwaSubdomain: optText(row.pwa_subdomain),
    };
  }

  async findMemberByPwaLabel(label: string): Promise<PwaMemberLookup | null> {
    const normalized = label.trim().toLowerCase();
    if (normalized.length === 0) return null;
    const direct = this.db
      .prepare(
        "SELECT network_id, node_id, status, name, pwa_subdomain FROM network_members WHERE pwa_subdomain = ? AND status <> 'revoked' LIMIT 1",
      )
      .get(normalized) as Row | undefined;
    if (direct !== undefined) {
      return this.mapPwaLookup(direct);
    }
    const autoMatch = /^d-([a-f0-9]{16})$/.exec(normalized);
    if (autoMatch === null) return null;
    const row = this.db
      .prepare(
        "SELECT network_id, node_id, status, name, pwa_subdomain FROM network_members WHERE hosted_route_id = ? AND status <> 'revoked' AND pwa_subdomain IS NULL LIMIT 1",
      )
      .get(autoMatch[1] as string) as Row | undefined;
    return row !== undefined ? this.mapPwaLookup(row) : null;
  }

  async findMemberByHostedRouteId(routeId: string): Promise<PwaMemberLookup | null> {
    const normalized = routeId.trim().toLowerCase();
    if (!/^[a-f0-9]{16}$/.test(normalized)) return null;
    const row = this.db
      .prepare(
        "SELECT network_id, node_id, status, name, pwa_subdomain FROM network_members WHERE hosted_route_id = ? AND status <> 'revoked' LIMIT 1",
      )
      .get(normalized) as Row | undefined;
    return row !== undefined ? this.mapPwaLookup(row) : null;
  }

  async removeMember(networkId: string, nodeId: string): Promise<void> {
    this.db.prepare('DELETE FROM network_members WHERE network_id = ? AND node_id = ?').run(networkId, nodeId);
  }

  async listMembers(networkId: string): Promise<MemberRecord[]> {
    const rows = this.db
      .prepare('SELECT * FROM network_members WHERE network_id = ? ORDER BY created_at, node_id')
      .all(networkId) as Row[];
    return rows.map(mapMemberRow);
  }

  async flushMemberTelemetry(updates: TelemetryUpdate[]): Promise<void> {
    if (updates.length === 0) return;
    const statement = this.db.prepare(
      `UPDATE network_members SET
         cumulative_relay_bytes = cumulative_relay_bytes + ?,
         last_ip = COALESCE(?, last_ip),
         nat_type = COALESCE(?, nat_type),
         last_seen_at = COALESCE(?, last_seen_at)
       WHERE network_id = ? AND node_id = ?`,
    );
    const ownerStatement = this.db.prepare('SELECT owner_id FROM networks WHERE id = ?');
    const usageStatement = this.db.prepare(
      'INSERT INTO monthly_relay_usage (user_id, year_month, relay_bytes) VALUES (?, ?, ?) ON CONFLICT(user_id, year_month) DO UPDATE SET relay_bytes = relay_bytes + excluded.relay_bytes',
    );
    this.tx(() => {
      // 同批内按 networkId 缓存属主查询，避免重复 SELECT
      const ownerCache = new Map<string, string | null>();
      for (const update of updates) {
        statement.run(
          update.relayBytesDelta ?? 0,
          update.lastIp ?? null,
          update.natType ?? null,
          update.lastSeenAt ?? null,
          update.networkId,
          update.nodeId,
        );
        // 月度流量只对正向字节做原子累计（与成员更新同批事务，全成/全败）
        const delta = update.relayBytesDelta ?? 0;
        if (delta <= 0 || update.relayBytesSettledSeparately === true) continue;
        let ownerId = ownerCache.get(update.networkId);
        if (ownerId === undefined) {
          const ownerRow = ownerStatement.get(update.networkId) as Row | undefined;
          ownerId = ownerRow === undefined ? null : str(ownerRow.owner_id);
          ownerCache.set(update.networkId, ownerId);
        }
        if (ownerId === null) continue; // 网络行缺失：与成员 UPDATE 一样静默跳过
        const yearMonth = (update.lastSeenAt ?? nowIso()).slice(0, 7);
        usageStatement.run(ownerId, yearMonth, delta);
      }
    });
  }

  async close(): Promise<void> {
    try {
      this.db.exec('PRAGMA wal_checkpoint(TRUNCATE);');
    } catch {
      /* Ignore checkpoint failure when closing handle cleanly. */
    } finally {
      this.db.close();
    }
  }
}
