// SQLite GatewayStore entrypoint backed by node:sqlite DatabaseSync and shared RelationalGatewayStore.
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { SQLInputValue } from 'node:sqlite';

import { deriveHostedRouteId } from '../pwa-tunnel/domain.js';
import { RELAY_LEDGER_SCHEMA } from './relay-ledger.js';
import { RelationalGatewayStore } from './relational-store.js';
import { nowIso, str } from './row-mappers.js';
import type { Row } from './row-mappers.js';
import { SQLITE_DIALECT } from './sql-dialect.js';
import type { SqlExecutor, SqlQueryExecutor, SqlResult } from './sql-dialect.js';
import {
  DEFAULT_EXTENDED_SETTINGS,
  DEFAULT_GROUP_CODE,
  DEFAULT_GROUP_ID,
  DEFAULT_GROUP_NAME,
  PEER_DIRECT_MAX_RTT_MS_DEFAULT,
  QUOTA_SETTINGS_KEYS,
  SETTINGS_KEYS,
  encodeSettingsValue,
  parseSettingsRows,
} from './types.js';
import type { ExtendedSystemSettings, SystemSettings } from './types.js';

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
  /** Database file path or ':memory:' (defaults to ':memory:'). */
  path?: string;
  /** Initial settings seeded for missing keys without overwriting existing rows. */
  seed?: Partial<ExtendedSystemSettings>;
}

function runSyncTransaction<T>(db: DatabaseSync, fn: () => T): T {
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = fn();
    db.exec('COMMIT');
    return result;
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

function migrateUserColumns(db: DatabaseSync): void {
  const columns = db.prepare('PRAGMA table_info(users)').all() as Row[];
  const present = new Set(columns.map((column) => str(column.name)));
  if (!present.has('group_id')) {
    db.exec(`ALTER TABLE users ADD COLUMN group_id TEXT NOT NULL DEFAULT '${DEFAULT_GROUP_ID}'`);
  }
  if (!present.has('group_expires_at')) {
    db.exec('ALTER TABLE users ADD COLUMN group_expires_at TEXT');
  }
  if (!present.has('email_verified_at')) {
    db.exec('ALTER TABLE users ADD COLUMN email_verified_at TEXT');
  }
}

function migrateNetworkColumns(db: DatabaseSync): void {
  const columns = db.prepare('PRAGMA table_info(networks)').all() as Row[];
  const present = new Set(columns.map((column) => str(column.name)));
  runSyncTransaction(db, () => {
    if (!present.has('join_key_expires_at')) {
      db.exec('ALTER TABLE networks ADD COLUMN join_key_expires_at TEXT');
      db.prepare("UPDATE networks SET join_key_expires_at = ? WHERE join_key_enc <> ''").run(
        new Date(Date.now() + 168 * 3600_000).toISOString(),
      );
    }
    if (!present.has('join_key_max_uses')) {
      db.exec('ALTER TABLE networks ADD COLUMN join_key_max_uses INTEGER NOT NULL DEFAULT 10');
    }
    if (!present.has('join_key_uses')) {
      db.exec('ALTER TABLE networks ADD COLUMN join_key_uses INTEGER NOT NULL DEFAULT 0');
    }
  });
  if (!present.has('peer_direct_max_rtt_ms')) {
    db.exec(
      `ALTER TABLE networks ADD COLUMN peer_direct_max_rtt_ms INTEGER NOT NULL DEFAULT ${PEER_DIRECT_MAX_RTT_MS_DEFAULT} CHECK (peer_direct_max_rtt_ms BETWEEN 0 AND 10000)`,
    );
  }
}

function backfillHostedRouteIdsSync(db: DatabaseSync): void {
  const missing = db
    .prepare('SELECT network_id, node_id FROM network_members WHERE hosted_route_id IS NULL')
    .all() as Row[];
  if (missing.length === 0) return;
  runSyncTransaction(db, () => {
    const update = db.prepare(
      'UPDATE network_members SET hosted_route_id = ? WHERE network_id = ? AND node_id = ? AND hosted_route_id IS NULL',
    );
    for (const row of missing) {
      const networkId = str(row.network_id);
      const nodeId = str(row.node_id);
      update.run(deriveHostedRouteId(networkId, nodeId), networkId, nodeId);
    }
  });
}

function seedSettingsSync(db: DatabaseSync, seed: Partial<ExtendedSystemSettings>): void {
  const insert = db.prepare('INSERT OR IGNORE INTO system_settings (key, value) VALUES (?, ?)');
  const filledQuotaKeys = new Set<keyof SystemSettings>();
  for (const key of Object.keys(SETTINGS_KEYS) as Array<keyof ExtendedSystemSettings>) {
    const value = seed[key] ?? DEFAULT_EXTENDED_SETTINGS[key];
    const result = insert.run(SETTINGS_KEYS[key], encodeSettingsValue(value));
    if (Number(result.changes) > 0 && (QUOTA_SETTINGS_KEYS as ReadonlyArray<string>).includes(key)) {
      filledQuotaKeys.add(key as keyof SystemSettings);
    }
  }
  const now = nowIso();
  const readSettings = (): SystemSettings =>
    parseSettingsRows(db.prepare('SELECT key, value FROM system_settings').all() as Row[]);
  let active = db.prepare('SELECT id FROM user_groups WHERE is_default = 1 LIMIT 1').get() as Row | undefined;
  if (active === undefined) {
    const settings = readSettings();
    db.prepare(
      `INSERT OR IGNORE INTO user_groups
         (id, code, name, description, is_default, max_networks, max_peers_per_network, relay_rate_kbps, monthly_relay_quota_bytes, created_at, updated_at)
       VALUES (?, ?, ?, '', 1, ?, ?, ?, NULL, ?, ?)`,
    ).run(
      DEFAULT_GROUP_ID,
      DEFAULT_GROUP_CODE,
      DEFAULT_GROUP_NAME,
      settings.maxNetworksPerUser,
      settings.defaultMaxPeers,
      settings.relayRateKbps,
      now,
      now,
    );
    db.prepare('UPDATE user_groups SET is_default = 1, updated_at = ? WHERE id = ? AND is_default = 0').run(
      now,
      DEFAULT_GROUP_ID,
    );
    active = db.prepare('SELECT id FROM user_groups WHERE is_default = 1 LIMIT 1').get() as Row | undefined;
  }
  if (active !== undefined && filledQuotaKeys.size > 0) {
    const settings = readSettings();
    const groupId = str(active.id);
    if (filledQuotaKeys.has('maxNetworksPerUser')) {
      db.prepare('UPDATE user_groups SET max_networks = ?, updated_at = ? WHERE id = ?').run(
        settings.maxNetworksPerUser,
        now,
        groupId,
      );
    }
    if (filledQuotaKeys.has('defaultMaxPeers')) {
      db.prepare('UPDATE user_groups SET max_peers_per_network = ?, updated_at = ? WHERE id = ?').run(
        settings.defaultMaxPeers,
        now,
        groupId,
      );
    }
    if (filledQuotaKeys.has('relayRateKbps')) {
      db.prepare('UPDATE user_groups SET relay_rate_kbps = ?, updated_at = ? WHERE id = ?').run(
        settings.relayRateKbps,
        now,
        groupId,
      );
    }
  }
}

function openAndInitSqliteDb(options: SqliteStoreOptions): DatabaseSync {
  const dbPath = options.path ?? ':memory:';
  if (dbPath !== ':memory:') {
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  }
  const db = new DatabaseSync(dbPath);
  db.exec('PRAGMA journal_mode = WAL;');
  db.exec('PRAGMA synchronous = NORMAL;');
  db.exec('PRAGMA foreign_keys = ON;');
  db.exec('PRAGMA busy_timeout = 5000;');
  db.exec(SQLITE_SCHEMA);
  db.exec(RELAY_LEDGER_SCHEMA.join(';\n'));
  migrateUserColumns(db);
  migrateNetworkColumns(db);
  const memberColumns = db.prepare('PRAGMA table_info(network_members)').all();
  if (!memberColumns.some((column) => column.name === 'device_role')) {
    db.exec("ALTER TABLE network_members ADD COLUMN device_role TEXT CHECK (device_role IN ('owner', 'member'))");
  }
  if (!memberColumns.some((column) => column.name === 'pwa_subdomain')) {
    db.exec('ALTER TABLE network_members ADD COLUMN pwa_subdomain TEXT');
  }
  if (!memberColumns.some((column) => column.name === 'hosted_route_id')) {
    db.exec('ALTER TABLE network_members ADD COLUMN hosted_route_id TEXT');
  }
  backfillHostedRouteIdsSync(db);
  db.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_members_pwa_subdomain ON network_members(pwa_subdomain) WHERE pwa_subdomain IS NOT NULL');
  db.exec('CREATE INDEX IF NOT EXISTS idx_members_hosted_route_id ON network_members(hosted_route_id)');
  seedSettingsSync(db, options.seed ?? {});
  return db;
}

class SqliteExecutor implements SqlExecutor {
  readonly dialect = SQLITE_DIALECT;
  private readonly db: DatabaseSync;
  private pendingExclusive = 0;
  private lockTail: Promise<void> = Promise.resolve();
  private readonly directQuery: SqlQueryExecutor;

  constructor(db: DatabaseSync) {
    this.db = db;
    this.directQuery = {
      query: (sql, params) => Promise.resolve(this.runQuerySync(sql, params)),
      queryOne: (sql, params) => Promise.resolve(this.runQueryOneSync(sql, params)),
      execute: (sql, params) => {
        this.runExecuteSync(sql, params);
        return Promise.resolve();
      },
    };
  }

  private runQuerySync(sql: string, params?: readonly unknown[]): SqlResult {
    const formatted = SQLITE_DIALECT.formatQuery(sql, params);
    const rows = this.db.prepare(formatted.sql).all(...(formatted.params as SQLInputValue[])) as Row[];
    return { rows };
  }

  private runQueryOneSync(sql: string, params?: readonly unknown[]): Row | undefined {
    const formatted = SQLITE_DIALECT.formatQuery(sql, params);
    return this.db.prepare(formatted.sql).get(...(formatted.params as SQLInputValue[])) as Row | undefined;
  }

  private runExecuteSync(sql: string, params?: readonly unknown[]): void {
    const formatted = SQLITE_DIALECT.formatQuery(sql, params);
    this.db.prepare(formatted.sql).run(...(formatted.params as SQLInputValue[]));
  }

  private runExclusive<T>(fn: () => Promise<T> | T): Promise<T> {
    this.pendingExclusive += 1;
    const previous = this.lockTail;
    let release!: () => void;
    this.lockTail = new Promise<void>((resolve) => {
      release = resolve;
    });
    return (async () => {
      await previous;
      try {
        return await fn();
      } finally {
        this.pendingExclusive -= 1;
        release();
      }
    })();
  }

  query(sql: string, params?: readonly unknown[]): Promise<SqlResult> {
    if (this.pendingExclusive === 0) {
      return Promise.resolve(this.runQuerySync(sql, params));
    }
    return this.runExclusive(() => this.runQuerySync(sql, params));
  }

  queryOne(sql: string, params?: readonly unknown[]): Promise<Row | undefined> {
    if (this.pendingExclusive === 0) {
      return Promise.resolve(this.runQueryOneSync(sql, params));
    }
    return this.runExclusive(() => this.runQueryOneSync(sql, params));
  }

  execute(sql: string, params?: readonly unknown[]): Promise<void> {
    if (this.pendingExclusive === 0) {
      this.runExecuteSync(sql, params);
      return Promise.resolve();
    }
    return this.runExclusive(() => this.runExecuteSync(sql, params));
  }

  inTransaction<T>(fn: (tx: SqlQueryExecutor) => Promise<T>): Promise<T> {
    return this.runExclusive(async () => {
      this.db.exec('BEGIN IMMEDIATE');
      try {
        const result = await fn(this.directQuery);
        this.db.exec('COMMIT');
        return result;
      } catch (error) {
        try {
          this.db.exec('ROLLBACK');
        } catch {
          /* Ignore rollback error when transaction is already inactive. */
        }
        throw error;
      }
    });
  }

  close(): Promise<void> {
    return this.runExclusive(() => {
      try {
        this.db.exec('PRAGMA wal_checkpoint(TRUNCATE);');
      } catch {
        /* Ignore checkpoint failure when closing handle cleanly. */
      } finally {
        this.db.close();
      }
    });
  }
}

export class SqliteStore extends RelationalGatewayStore {
  private readonly db: DatabaseSync;

  constructor(options: SqliteStoreOptions = {}) {
    const db = openAndInitSqliteDb(options);
    super(new SqliteExecutor(db));
    this.db = db;
  }
}
