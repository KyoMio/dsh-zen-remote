// PostgreSQL GatewayStore entrypoint backed by pg Pool and shared RelationalGatewayStore.
import { deriveHostedRouteId } from '../pwa-tunnel/domain.js';
import { RELAY_LEDGER_SCHEMA } from './relay-ledger.js';
import { RelationalGatewayStore } from './relational-store.js';
import { seedSettings } from './repos/settings-repo.js';
import { str } from './row-mappers.js';
import type { Row } from './row-mappers.js';
import { PG_DIALECT } from './sql-dialect.js';
import type { SqlExecutor, SqlQueryExecutor, SqlResult } from './sql-dialect.js';
import { PEER_DIRECT_MAX_RTT_MS_DEFAULT } from './types.js';
import type { ExtendedSystemSettings } from './types.js';

/** Batch size for hosted_route_id backfill short transactions. */
const HOSTED_ROUTE_BACKFILL_BATCH_SIZE = 500;
/** Transaction-level advisory lock key to serialize index DDL across concurrent instances. */
const HOSTED_ROUTE_INDEX_LOCK_KEY = 1515279694;

const PG_SCHEMA_STATEMENTS: ReadonlyArray<string> = [
  `CREATE TABLE IF NOT EXISTS system_settings (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS users (
    id TEXT PRIMARY KEY,
    email TEXT NOT NULL UNIQUE,
    password_hash TEXT NOT NULL,
    role TEXT NOT NULL CHECK (role IN ('admin','user')),
    active BOOLEAN NOT NULL DEFAULT TRUE,
    group_id TEXT NOT NULL DEFAULT 'grp_default',
    group_expires_at TIMESTAMPTZ,
    email_verified_at TIMESTAMPTZ,
    created_at TIMESTAMPTZ NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS sessions (
    token_hash TEXT PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    expires_at TIMESTAMPTZ NOT NULL,
    created_at TIMESTAMPTZ NOT NULL
  )`,
  'CREATE INDEX IF NOT EXISTS idx_sessions_user_id ON sessions(user_id)',
  'CREATE INDEX IF NOT EXISTS idx_sessions_expires_at ON sessions(expires_at)',
  `CREATE TABLE IF NOT EXISTS networks (
    id TEXT PRIMARY KEY,
    owner_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    admission_mode TEXT NOT NULL CHECK (admission_mode IN ('key','manual','both')),
    join_key_enc TEXT NOT NULL,
    max_peers INTEGER NOT NULL CHECK (max_peers BETWEEN 1 AND 64),
    peer_direct_max_rtt_ms INTEGER NOT NULL DEFAULT 300 CHECK (peer_direct_max_rtt_ms BETWEEN 0 AND 10000),
    created_at TIMESTAMPTZ NOT NULL
  )`,
  'CREATE INDEX IF NOT EXISTS idx_networks_owner_id ON networks(owner_id)',
  `ALTER TABLE networks ADD COLUMN IF NOT EXISTS peer_direct_max_rtt_ms INTEGER NOT NULL DEFAULT ${PEER_DIRECT_MAX_RTT_MS_DEFAULT}`,
  'ALTER TABLE networks ADD COLUMN IF NOT EXISTS join_key_expires_at TIMESTAMPTZ',
  "UPDATE networks SET join_key_expires_at = CURRENT_TIMESTAMP + INTERVAL '7 days' WHERE join_key_expires_at IS NULL AND join_key_enc <> ''",
  'ALTER TABLE networks ADD COLUMN IF NOT EXISTS join_key_max_uses INTEGER NOT NULL DEFAULT 10',
  'ALTER TABLE networks ADD COLUMN IF NOT EXISTS join_key_uses INTEGER NOT NULL DEFAULT 0',
  `CREATE TABLE IF NOT EXISTS network_members (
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
    cumulative_relay_bytes BIGINT NOT NULL DEFAULT 0,
    last_seen_at TIMESTAMPTZ,
    created_at TIMESTAMPTZ NOT NULL,
    PRIMARY KEY (network_id, node_id)
  )`,
  "ALTER TABLE network_members ADD COLUMN IF NOT EXISTS device_role TEXT CHECK (device_role IN ('owner', 'member'))",
  'ALTER TABLE network_members ADD COLUMN IF NOT EXISTS pwa_subdomain TEXT',
  'ALTER TABLE network_members ADD COLUMN IF NOT EXISTS hosted_route_id TEXT',
  'CREATE UNIQUE INDEX IF NOT EXISTS idx_members_pwa_subdomain ON network_members(pwa_subdomain) WHERE pwa_subdomain IS NOT NULL',
  `CREATE TABLE IF NOT EXISTS user_groups (
    id TEXT PRIMARY KEY,
    code TEXT NOT NULL UNIQUE,
    name TEXT NOT NULL,
    description TEXT NOT NULL DEFAULT '',
    is_default BOOLEAN NOT NULL DEFAULT FALSE,
    max_networks INTEGER NOT NULL,
    max_peers_per_network INTEGER NOT NULL,
    relay_rate_kbps INTEGER NOT NULL,
    monthly_relay_quota_bytes BIGINT,
    created_at TIMESTAMPTZ NOT NULL,
    updated_at TIMESTAMPTZ NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS monthly_relay_usage (
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    year_month TEXT NOT NULL,
    relay_bytes BIGINT NOT NULL DEFAULT 0,
    PRIMARY KEY (user_id, year_month)
  )`,
  ...RELAY_LEDGER_SCHEMA,
  `CREATE TABLE IF NOT EXISTS email_otps (
    id TEXT PRIMARY KEY,
    email TEXT NOT NULL,
    purpose TEXT NOT NULL,
    code_hash TEXT NOT NULL,
    attempts INTEGER NOT NULL DEFAULT 0,
    expires_at TIMESTAMPTZ NOT NULL,
    cooldown_until TIMESTAMPTZ NOT NULL,
    consumed_at TIMESTAMPTZ,
    created_at TIMESTAMPTZ NOT NULL
  )`,
  'CREATE INDEX IF NOT EXISTS idx_email_otps_lookup ON email_otps(email, purpose, created_at)',
  `ALTER TABLE users ADD COLUMN IF NOT EXISTS group_id TEXT NOT NULL DEFAULT 'grp_default'`,
  'ALTER TABLE users ADD COLUMN IF NOT EXISTS group_expires_at TIMESTAMPTZ',
  'ALTER TABLE users ADD COLUMN IF NOT EXISTS email_verified_at TIMESTAMPTZ',
];

/** Minimal pg Pool.query-compatible query function for runtime and unit tests. */
export type PgQueryFn = (sql: string, params?: unknown[]) => Promise<{ rows: Array<Record<string, unknown>> }>;

/**
 * Transaction runner executing BEGIN -> fn(txQuery) -> COMMIT/ROLLBACK on a single checked-out connection.
 * When omitted in injected-query test mode, PgStore emits BEGIN/COMMIT/ROLLBACK on the injected query function.
 */
export type PgTxRunner = (fn: (tx: PgQueryFn) => Promise<unknown>) => Promise<unknown>;

export interface PgStoreOptions {
  withTransaction?: PgTxRunner;
  onClose?: () => Promise<void>;
}

interface PgClientLike {
  query(sql: string, params?: unknown[]): Promise<{ rows: unknown[] }>;
  release(): void;
}

interface PgPoolLike {
  query(sql: string, params?: unknown[]): Promise<{ rows: unknown[] }>;
  connect(): Promise<PgClientLike>;
  end(): Promise<void>;
  on?(event: 'error', listener: (err: Error) => void): void;
}

function wrapPgQueryFn(queryFn: PgQueryFn): SqlQueryExecutor {
  const run = async (sql: string, params?: readonly unknown[]): Promise<SqlResult> => {
    const formatted = PG_DIALECT.formatQuery(sql, params);
    const result = await queryFn(formatted.sql, formatted.params);
    return { rows: result.rows as Row[] };
  };
  return {
    query: run,
    async queryOne(sql, params) {
      const { rows } = await run(sql, params);
      return rows[0];
    },
    async execute(sql, params) {
      await run(sql, params);
    },
  };
}

class PgExecutor implements SqlExecutor {
  readonly dialect = PG_DIALECT;
  private readonly base: SqlQueryExecutor;
  private readonly queryFn: PgQueryFn;
  private readonly options: PgStoreOptions;

  constructor(queryFn: PgQueryFn, options: PgStoreOptions) {
    this.queryFn = queryFn;
    this.options = options;
    this.base = wrapPgQueryFn(queryFn);
  }

  query(sql: string, params?: readonly unknown[]): Promise<SqlResult> {
    return this.base.query(sql, params);
  }

  queryOne(sql: string, params?: readonly unknown[]): Promise<Row | undefined> {
    return this.base.queryOne(sql, params);
  }

  execute(sql: string, params?: readonly unknown[]): Promise<void> {
    return this.base.execute(sql, params);
  }

  inTransaction<T>(fn: (tx: SqlQueryExecutor) => Promise<T>): Promise<T> {
    const runner = this.options.withTransaction;
    if (runner !== undefined) {
      return runner((txQuery) => fn(wrapPgQueryFn(txQuery))) as Promise<T>;
    }
    return (async () => {
      await this.queryFn('BEGIN', []);
      try {
        const result = await fn(this.base);
        await this.queryFn('COMMIT', []);
        return result;
      } catch (error) {
        await this.queryFn('ROLLBACK', []);
        throw error;
      }
    })();
  }

  async close(): Promise<void> {
    if (this.options.onClose !== undefined) {
      await this.options.onClose();
    }
  }
}

export class PgStore extends RelationalGatewayStore {
  private readonly query: PgQueryFn;
  private readonly options: PgStoreOptions;

  constructor(query: PgQueryFn, options: PgStoreOptions = {}) {
    super(new PgExecutor(query, options));
    this.query = query;
    this.options = options;
  }

  /** Runtime entrypoint: dynamically loads pg and initializes a connection pool. */
  static async connect(databaseUrl: string, seed?: Partial<ExtendedSystemSettings>): Promise<PgStore> {
    const mod = (await import('pg')) as unknown as {
      Pool?: new (options: object) => PgPoolLike;
      default?: { Pool?: new (options: object) => PgPoolLike };
    };
    const PoolCtor = mod.Pool ?? mod.default?.Pool;
    if (PoolCtor === undefined) {
      throw new Error("failed to load the 'pg' module (no Pool export); install the optional pg dependency");
    }
    const pool = new PoolCtor({
      connectionString: databaseUrl,
      max: 10,
      connectionTimeoutMillis: 5000,
      idleTimeoutMillis: 30_000,
      statement_timeout: 15_000,
    });
    pool.on?.('error', (err) => {
      console.error('[pg-store] unexpected pool error:', err instanceof Error ? err.message : String(err));
    });
    const withTransaction: PgTxRunner = async (fn) => {
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        const txQuery: PgQueryFn = async (sql, params) => {
          const result = await client.query(sql, params);
          return { rows: result.rows as Array<Record<string, unknown>> };
        };
        const result = await fn(txQuery);
        await client.query('COMMIT');
        return result;
      } catch (error) {
        try {
          await client.query('ROLLBACK');
        } catch {
          /* Connection already broken; release it. */
        }
        throw error;
      } finally {
        client.release();
      }
    };
    const store = new PgStore(
      async (sql, params) => {
        const result = await pool.query(sql, params);
        return { rows: result.rows as Array<Record<string, unknown>> };
      },
      { withTransaction, onClose: () => pool.end() },
    );
    try {
      await store.initSchema();
      await seedSettings(store.executor, seed ?? {});
    } catch (error) {
      await pool.end().catch(() => {});
      throw error;
    }
    return store;
  }

  /** Idempotent schema creation, column migration, and hosted_route_id backfill. */
  async initSchema(): Promise<void> {
    for (const ddl of PG_SCHEMA_STATEMENTS) {
      await this.query(ddl, []);
    }
    await this.backfillHostedRouteIds();
    await this.executor.inTransaction(async (tx) => {
      await tx.execute('SELECT pg_advisory_xact_lock($1::bigint)', [HOSTED_ROUTE_INDEX_LOCK_KEY]);
      await tx.execute('CREATE INDEX IF NOT EXISTS idx_members_hosted_route_id ON network_members(hosted_route_id)');
    });
  }

  private async backfillHostedRouteIds(batchSize = HOSTED_ROUTE_BACKFILL_BATCH_SIZE): Promise<void> {
    while (true) {
      const batchLength = await this.executor.inTransaction(async (tx) => {
        const { rows } = await tx.query(
          `SELECT network_id, node_id
           FROM network_members
           WHERE hosted_route_id IS NULL
           ORDER BY network_id, node_id
           LIMIT $1
           FOR UPDATE`,
          [batchSize],
        );
        if (rows.length === 0) return 0;
        const networkIds: string[] = [];
        const nodeIds: string[] = [];
        const routeIds: string[] = [];
        for (const row of rows) {
          const networkId = str(row.network_id);
          const nodeId = str(row.node_id);
          networkIds.push(networkId);
          nodeIds.push(nodeId);
          routeIds.push(deriveHostedRouteId(networkId, nodeId));
        }
        await tx.execute(
          `UPDATE network_members AS m
           SET hosted_route_id = v.hosted_route_id
           FROM unnest($1::text[], $2::text[], $3::text[]) AS v(network_id, node_id, hosted_route_id)
           WHERE m.network_id = v.network_id
             AND m.node_id = v.node_id
             AND m.hosted_route_id IS NULL`,
          [networkIds, nodeIds, routeIds],
        );
        return rows.length;
      });
      if (batchLength === 0 || batchLength < batchSize) break;
    }
  }
}
