// PC-06 真实 PostgreSQL 集成测试：schema 初始化、顺序建网/成员持久化、配额拒绝回滚、
// 并发建网（配额内有界结束、auth/另租户查询不被饿死）、关闭重开持久化。
// 仅正常功能路径，不包含任何 DoS/攻击复现脚本。
// 结构性隔离（PC-06 fix1）：每轮运行创建两个独占的随机 schema（前缀 zr_pc06_test_ +
// 随机 hex，均由本轮 CREATE SCHEMA 成功取得拥有权并记录在本轮变量里）：主 schema 承载
// PgStore（search_path 定位，close/reopen 始终同一 schema），对照 schema 建同名业务表
// 与对照行充当「本轮运行之外的数据」。收尾只允许 DROP 本轮成功创建、名字严格匹配
// 变量的这两个 schema——不写 public、不认领任何既有对象。测试只证明本轮两个 schema
// 彼此隔离，不宣称检测了所有 public 数据。
// 有界等待（PC-06 fix1）：并发批次与受控挂起用例均在隔离子进程中运行（父侧真实
// 总 deadline，超时 SIGKILL；子进程的数据库连接随进程终止被服务端回收，经
// pg_stat_activity 验证归零）。管理连接（root client）的 connect/query/end 每步
// 都有超时收口，超时即断开底层 socket，绝不留下活连接。正常路径仍明确 store.close
// 与 schema 清理。
// 运行方式：环境变量 ZR_TEST_PG_URL_FILE 指向一个仅含数据库连接 URL 的本地文件
// （相对路径按 gateway-server 目录解析）。未设置时整组测试 skip；
// 本单验收必须在真实 PG 上跑通，skip 不算完成。
// 防挂死兜底：连接附加服务端 statement_timeout（见 STATEMENT_TIMEOUT_MS）。
// 任何 statement timeout 错误都按失败处理，绝不当作正常拒绝。
import { describe, test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';

import { PgStore } from '../dist/store/pg-store.js';
import { deriveHostedRouteId } from '../dist/pwa-tunnel/domain.js';
import { DEFAULT_ADVANCED_TUNING } from '../dist/store/advanced-tuning.js';
import { StoreError, SETTINGS_KEYS } from '../dist/store/types.js';
import { encryptSecret, hashPassword, loadOrCreateMasterKey } from '../dist/master-key.js';
import { hashOtpCode } from '../dist/http/auth.js';
import { resolveGatewayConfig } from '../dist/config.js';
import { startGateway } from '../dist/main.js';
import { exerciseRelayLedger } from './helpers/relay-ledger.mjs';
import { registerStoreContractSuite } from './helpers/store-contract.mjs';

const urlDirectEnv = process.env.ZR_TEST_PG_URL;
const urlFileEnv = process.env.ZR_TEST_PG_URL_FILE;
const hasPg = (typeof urlDirectEnv === 'string' && urlDirectEnv.trim().length > 0)
  || (typeof urlFileEnv === 'string' && urlFileEnv.trim().length > 0);

const STATEMENT_TIMEOUT_MS = 5000;
const BATCH_DEADLINE_MS = 30_000;
const HEALTH_LATENCY_MS = 5_000;
const TEARDOWN_STEP_MS = 5_000;
/** 本轮独占 schema 前缀；拥有权 = 本轮 CREATE SCHEMA 成功且名字记录在本轮变量 */
const SCHEMA_PREFIX = 'zr_pc06_test_';
const ROOT_STEP_MS = 5_000;

function readRawDatabaseUrl() {
  if (typeof urlDirectEnv === 'string' && urlDirectEnv.trim().length > 0) {
    return urlDirectEnv.trim();
  }
  const p = path.isAbsolute(urlFileEnv) ? urlFileEnv : path.resolve(process.cwd(), urlFileEnv);
  return fs.readFileSync(p, 'utf8').trim();
}

function databaseUrlFor(schema, applicationName) {
  const u = new URL(readRawDatabaseUrl());
  u.searchParams.set('options', `-c statement_timeout=${STATEMENT_TIMEOUT_MS} -c search_path=${schema}`);
  u.searchParams.set('application_name', applicationName);
  return u.toString();
}

/**
 * root 连接（默认 search_path）：仅用于 schema 管理、对照数据与 pg_stat_activity。
 * connect/query/end 每步都有真实超时收口：超时先断开底层 socket 再报错——不是
 * Promise.race 后留下活连接。
 */
async function withRootClient(url, fn) {
  const mod = await import('pg');
  const Client = (mod.default ?? mod).Client;
  const client = new Client({ connectionString: url });
  const hardClose = () => {
    try {
      client.connection?.stream?.destroy();
    } catch {
      /* 已关闭 */
    }
  };
  const step = (promise, label) => {
    let timer;
    return Promise.race([
      promise,
      new Promise((_, reject) => {
        timer = setTimeout(() => {
          hardClose();
          reject(new Error(`${label} 超出 ${ROOT_STEP_MS}ms`));
        }, ROOT_STEP_MS);
      }),
    ]).finally(() => clearTimeout(timer));
  };
  try {
    await step(client.connect(), 'connect');
    return await step(fn(client), 'query');
  } finally {
    try {
      await step(client.end(), 'end');
    } catch {
      hardClose();
    }
  }
}

/** 给收尾步骤一个独立等待上限；超时视为该步骤失败（明确报告，绝不静默吞掉） */
async function bounded(label, ms, promise) {
  let timer;
  try {
    return await Promise.race([
      promise,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(`${label} 超出 ${ms}ms`)), ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

// ---- 本轮独占 schema：创建成功才有拥有权；清理只认本轮变量里记录的名字 ----

async function createOwnedSchema(url) {
  const name = SCHEMA_PREFIX + randomBytes(6).toString('hex');
  await withRootClient(url, (c) => c.query(`CREATE SCHEMA "${name}"`));
  return name;
}

async function dropOwnedSchema(url, name) {
  if (typeof name !== 'string' || !name.startsWith(SCHEMA_PREFIX)) {
    throw new Error(`refusing to drop schema not owned by this run: ${String(name)}`);
  }
  await withRootClient(url, (c) => c.query(`DROP SCHEMA "${name}" CASCADE`));
}

/**
 * 对照数据：在「本轮创建、记录在本轮变量」的对照 schema 里新建同名业务表与一行
 * 对照数据。全新对象：无 IF NOT EXISTS、无 ON CONFLICT 覆盖——它对主 schema 而言
 * 就是本轮运行之外的数据，用于证明两个 schema 彼此隔离。
 */
async function seedCanarySchema(url, schema) {
  await dropOwnedSchemaGuard(schema);
  await withRootClient(url, async (c) => {
    await c.query(`CREATE TABLE "${schema}".system_settings (key text PRIMARY KEY, value text NOT NULL)`);
    await c.query(`INSERT INTO "${schema}".system_settings (key, value) VALUES ($1, $2)`, ['pc06_canary', 'alive']);
  });
}

async function readCanaryValue(url, schema) {
  await dropOwnedSchemaGuard(schema);
  const { rows } = await withRootClient(url, (c) =>
    c.query(`SELECT value FROM "${schema}".system_settings WHERE key = $1`, ['pc06_canary']),
  );
  return rows.length > 0 ? rows[0].value : null;
}

/** canary 相关函数同样只接受本轮前缀内的 schema 名 */
function dropOwnedSchemaGuard(schema) {
  if (typeof schema !== 'string' || !schema.startsWith(SCHEMA_PREFIX)) {
    throw new Error(`refusing to touch schema not owned by this run: ${String(schema)}`);
  }
}

/** pg_stat_activity 中指定 application_name 的活动连接数（验证子进程连接真实关闭） */
async function countConnections(url, applicationName) {
  return withRootClient(url, async (c) => {
    const { rows } = await c.query('SELECT COUNT(*)::int AS n FROM pg_stat_activity WHERE application_name = $1', [
      applicationName,
    ]);
    return rows[0].n;
  });
}

/** spawn 隔离子进程跑 runner；deadline 到即 SIGKILL（父侧等待真实有界） */
function runTestChild(mode, schema, deadlineMs) {
  const runner = path.join(import.meta.dirname, 'pg-batch-child.mjs');
  const urlSource =
    typeof urlDirectEnv === 'string' && urlDirectEnv.trim().length > 0 ? '-' : urlFileEnv;
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [runner, mode, urlSource, schema], {
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    const t0 = performance.now();
    child.stdout.on('data', (d) => {
      stdout += d;
    });
    child.stderr.on('data', (d) => {
      stderr += d;
    });
    let killed = false;
    const timer = setTimeout(() => {
      killed = true;
      child.kill('SIGKILL');
    }, deadlineMs);
    child.on('error', (err) => {
      clearTimeout(timer);
      resolve({ spawnError: err, stdout, stderr, killed, code: null, signal: null, wallMs: performance.now() - t0 });
    });
    child.on('exit', (code, signal) => {
      clearTimeout(timer);
      resolve({ code, signal, stdout, stderr, killed, wallMs: performance.now() - t0 });
    });
  });
}

(hasPg ? describe : describe.skip)('PgStore 真实 PG 集成（ZR_TEST_PG_URL_FILE 未设置时 skip）', () => {
  const masterKey = Buffer.alloc(32, 0xab);
  const enc = (s) => encryptSecret(s, masterKey);

  let rawUrl;
  let ownedSchema = null;
  let canarySchema = null;
  let store;
  let adminId;
  let tenantId;
  let tenant2Id;
  let otherTenantId;
  let tenantTokenHash;
  let quotaNet;
  let pausedNodeId = 'a1b2c3d4';

  before(async () => {
    rawUrl = readRawDatabaseUrl();
    ownedSchema = await createOwnedSchema(rawUrl);
    canarySchema = await createOwnedSchema(rawUrl);
    await seedCanarySchema(rawUrl, canarySchema);
    store = await PgStore.connect(databaseUrlFor(ownedSchema, 'zr_pc06_test_main'));
  });

  test('relay ledger serializes shared owner grants and idempotent settlement across connections', async () => {
    await exerciseRelayLedger(store, async (bootId) => (await store.query(`SELECT owner_id, network_id, day, year_month,
      outbound_bytes, inbound_bytes FROM relay_batch_directions WHERE boot_id = $1`, [bootId])).rows, async (bootId, owner, network) => {
      await store.query('UPDATE relay_batch_directions SET owner_id = $1, network_id = $2 WHERE boot_id = $3', [owner, network, bootId]);
      await store.initSchema();
    });
  });

  test('relay_byte_leases partial covering index accelerates active balance queries on PostgreSQL', { timeout: 30_000 }, async (t) => {
    // M4: independently verify index columns, order, covering column, and partial predicate via pg_index/pg_attribute
    const { rows: metaRows } = await store.query(
      `SELECT
         i.relname AS indexname,
         ARRAY(
           SELECT a.attname::text
             FROM unnest(ix.indkey::int2[]) WITH ORDINALITY AS k(attnum, ord)
             JOIN pg_attribute a ON a.attrelid = ix.indrelid AND a.attnum = k.attnum
            ORDER BY k.ord
         ) AS columns,
         pg_get_expr(ix.indpred, ix.indrelid) AS predicate
       FROM pg_index ix
       JOIN pg_class t ON t.oid = ix.indrelid
       JOIN pg_class i ON i.oid = ix.indexrelid
       JOIN pg_namespace n ON n.oid = t.relnamespace
       WHERE n.nspname = current_schema()
         AND t.relname = 'relay_byte_leases'
         AND i.relname IN ('relay_byte_leases_owner_month', 'relay_byte_leases_open_owner_month')
       ORDER BY i.relname`,
    );
    const metaByName = new Map(metaRows.map((r) => [r.indexname, r]));
    assert.ok(metaByName.has('relay_byte_leases_owner_month'), 'relay_byte_leases_owner_month must be preserved');
    assert.deepEqual(
      metaByName.get('relay_byte_leases_owner_month').columns,
      ['owner_id', 'year_month'],
      'relay_byte_leases_owner_month must preserve (owner_id, year_month)',
    );
    assert.equal(metaByName.get('relay_byte_leases_owner_month').predicate, null);

    assert.ok(metaByName.has('relay_byte_leases_open_owner_month'), 'relay_byte_leases_open_owner_month must exist');
    assert.deepEqual(
      metaByName.get('relay_byte_leases_open_owner_month').columns,
      ['owner_id', 'year_month', 'outstanding_bytes'],
      'relay_byte_leases_open_owner_month must cover (owner_id, year_month, outstanding_bytes) in order',
    );
    assert.match(
      String(metaByName.get('relay_byte_leases_open_owner_month').predicate ?? ''),
      /^\(?outstanding_bytes\s*>\s*0\)?$/i,
      'relay_byte_leases_open_owner_month must have partial predicate outstanding_bytes > 0',
    );

    const group = await store.createUserGroup({
      code: `pgidx${randomBytes(3).toString('hex')}`,
      name: 'PG Partial Index',
      maxNetworks: 4,
      maxPeersPerNetwork: 8,
      relayRateKbps: 4096,
      monthlyRelayQuotaBytes: 1_000_000,
    });
    const owner = await store.createUser({
      email: `pg-lease-idx-${randomBytes(4).toString('hex')}@local`,
      passwordHash: await hashPassword('pg-lease-idx-pass'),
      role: 'user',
      groupId: group.id,
    });
    const otherOwner = await store.createUser({
      email: `pg-lease-idx-other-${randomBytes(4).toString('hex')}@local`,
      passwordHash: await hashPassword('pg-lease-idx-pass'),
      role: 'user',
      groupId: group.id,
    });
    t.after(async () => {
      await store.deleteUser(otherOwner.id).catch(() => {});
      await store.deleteUser(owner.id).catch(() => {});
      await store.deleteUserGroup(group.id).catch(() => {});
    });
    const net = await store.createNetwork({
      ownerId: owner.id,
      name: 'pg-lease-idx-net',
      admissionMode: 'manual',
      joinKeyEnc: enc('pg-idx-key'),
      maxPeers: 4,
    });
    const otherNet = await store.createNetwork({
      ownerId: otherOwner.id,
      name: 'pg-lease-idx-other-net',
      admissionMode: 'manual',
      joinKeyEnc: enc('pg-idx-other-key'),
      maxPeers: 4,
    });

    const nowMs = Date.parse('2026-12-15T00:00:00.000Z');
    const yearMonth = '2026-12';
    const prevYearMonth = '2026-11';
    await store.query(
      `INSERT INTO relay_byte_leases
         (lease_id, relay_id, network_id, owner_id, year_month, requested_bytes, granted_bytes, outstanding_bytes, expires_at_ms, closed)
       SELECT 'pg-closed-' || g, 'relay-1', $1, $2, $3, 262144, 262144, 0, $4, 1
         FROM generate_series(1, 20000) AS g`,
      [net.id, owner.id, yearMonth, nowMs - 1000],
    );
    await store.query(
      `INSERT INTO relay_byte_leases
         (lease_id, relay_id, network_id, owner_id, year_month, requested_bytes, granted_bytes, outstanding_bytes, expires_at_ms, closed)
       VALUES
         ('pg-open-zero', 'relay-1', $1, $2, $3, 0, 0, 0, $4, 0),
         ('pg-open-1', 'relay-1', $1, $2, $3, 200000, 200000, 120000, $4, 0),
         ('pg-open-2', 'relay-1', $1, $2, $3, 300000, 300000, 180000, $4, 0),
         ('pg-other-owner-1', 'relay-1', $5, $6, $3, 500000, 500000, 500000, $4, 0),
         ('pg-prev-month-1', 'relay-1', $1, $2, $7, 400000, 400000, 400000, $4, 0)`,
      [net.id, owner.id, yearMonth, nowMs + 30_000, otherNet.id, otherOwner.id, prevYearMonth],
    );

    const capturedQueries = [];
    await withRootClient(databaseUrlFor(ownedSchema, 'zr_pg_lease_idx_plan'), async (client) => {
      const spied = new PgStore(async (sql, params) => {
        capturedQueries.push({ sql, params: params ?? [] });
        return client.query(sql, params);
      });
      const granted = await spied.reserveRelayLease(
        { leaseId: 'pg-open-3', relayId: 'relay-1', networkId: net.id, bytes: 100_000 },
        nowMs,
      );
      assert.equal(granted?.bytes, 100_000);
      const totals = await spied.getRelayLedgerTotals(owner.id, yearMonth);
      const fullScan = await client.query(
        'SELECT COALESCE(SUM(outstanding_bytes), 0) AS bytes FROM relay_byte_leases WHERE owner_id = $1 AND year_month = $2',
        [owner.id, yearMonth],
      );
      assert.equal(Number(fullScan.rows[0].bytes), 400_000);
      assert.equal(totals.reservedBytes, 400_000);
      assert.equal((await spied.getRelayLedgerTotals(otherOwner.id, yearMonth)).reservedBytes, 500_000);
      assert.equal((await spied.getRelayLedgerTotals(owner.id, prevYearMonth)).reservedBytes, 400_000);

      // Update planner stats and visibility map after all inserts so Index Only Scan has controlled all-visible pages.
      await client.query('VACUUM ANALYZE relay_byte_leases');

      const reserveSumQuery = capturedQueries.find((q) => q.sql.includes('SUM(outstanding_bytes)') && !q.sql.includes('control_bytes'));
      const totalsQuery = capturedQueries.find((q) => q.sql.includes('SUM(outstanding_bytes)') && q.sql.includes('control_bytes'));
      assert.ok(reserveSumQuery, 'PgStore.reserveRelayLease must execute SUM(outstanding_bytes) query');
      assert.ok(totalsQuery, 'PgStore.getRelayLedgerTotals must execute SUM(outstanding_bytes) subquery');

      const collectIndexScans = (node, out = []) => {
        if (!node || typeof node !== 'object') return out;
        if (typeof node['Index Name'] === 'string') {
          out.push({
            nodeType: node['Node Type'],
            indexName: node['Index Name'],
            actualLoops: Number(node['Actual Loops'] ?? 0),
            indexCond: typeof node['Index Cond'] === 'string' ? node['Index Cond'] : '',
            heapFetches: typeof node['Heap Fetches'] === 'number' ? node['Heap Fetches'] : null,
          });
        }
        if (Array.isArray(node.Plans)) {
          for (const child of node.Plans) collectIndexScans(child, out);
        }
        return out;
      };

      const allowedIndexNodeTypes = new Set(['Index Only Scan', 'Index Scan', 'Bitmap Index Scan']);
      const assertOpenLeaseIndexPlan = (scans, label) => {
        const matched = scans.filter(
          (s) =>
            s.indexName === 'relay_byte_leases_open_owner_month' &&
            allowedIndexNodeTypes.has(s.nodeType) &&
            s.actualLoops >= 1 &&
            /\bowner_id\b/i.test(s.indexCond) &&
            /\byear_month\b/i.test(s.indexCond),
        );
        assert.ok(
          matched.length >= 1,
          `${label} must execute relay_byte_leases_open_owner_month with actualLoops>=1 and (owner_id, year_month) Index Cond, got: ${JSON.stringify(scans)}`,
        );
        for (const s of matched) {
          if (s.nodeType === 'Index Only Scan') {
            assert.equal(s.heapFetches, 0, `${label} Index Only Scan after VACUUM ANALYZE must have 0 Heap Fetches, got: ${JSON.stringify(s)}`);
          }
        }
      };

      const reserveExplain = await client.query(`EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${reserveSumQuery.sql}`, reserveSumQuery.params);
      const reserveScans = collectIndexScans(reserveExplain.rows[0]['QUERY PLAN'][0].Plan);
      assertOpenLeaseIndexPlan(reserveScans, 'reserveRelayLease SUM');

      const totalsExplain = await client.query(`EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${totalsQuery.sql}`, totalsQuery.params);
      const totalsScans = collectIndexScans(totalsExplain.rows[0]['QUERY PLAN'][0].Plan);
      assertOpenLeaseIndexPlan(totalsScans, 'getRelayLedgerTotals reserved_bytes');
    });
  });

  test('PgStore concurrent connect serializes relay_byte_leases_open_owner_month creation on legacy schema', { timeout: 30_000 }, async () => {
    const legacySchema = await createOwnedSchema(rawUrl);
    const appName = `zr_relay_idx_race_${randomBytes(4).toString('hex')}`;
    let seedStore;
    let raceStoreA;
    let raceStoreB;
    try {
      seedStore = await PgStore.connect(databaseUrlFor(legacySchema, `${appName}_seed`));
      await bounded('seedStore.close', TEARDOWN_STEP_MS, seedStore.close());
      seedStore = undefined;

      // Simulate an existing schema upgraded before relay_byte_leases_open_owner_month existed.
      await withRootClient(rawUrl, async (c) => {
        await c.query(`DROP INDEX IF EXISTS "${legacySchema}".relay_byte_leases_open_owner_month`);
      });

      const settled = await Promise.allSettled([
        PgStore.connect(databaseUrlFor(legacySchema, `${appName}_a`)),
        PgStore.connect(databaseUrlFor(legacySchema, `${appName}_b`)),
      ]);
      if (settled[0].status === 'fulfilled') raceStoreA = settled[0].value;
      if (settled[1].status === 'fulfilled') raceStoreB = settled[1].value;
      const failures = settled
        .filter((r) => r.status === 'rejected')
        .map((r) => `${r.reason?.code ?? 'error'}: ${r.reason?.message ?? r.reason}`);
      assert.deepEqual(failures, [], 'concurrent PgStore.connect must serialize relay_byte_leases_open_owner_month creation without 23505');

      const { rows } = await withRootClient(rawUrl, (c) =>
        c.query(
          `SELECT
             ARRAY(
               SELECT a.attname::text
                 FROM unnest(ix.indkey::int2[]) WITH ORDINALITY AS k(attnum, ord)
                 JOIN pg_attribute a ON a.attrelid = ix.indrelid AND a.attnum = k.attnum
                ORDER BY k.ord
             ) AS columns,
             pg_get_expr(ix.indpred, ix.indrelid) AS predicate
           FROM pg_index ix
           JOIN pg_class t ON t.oid = ix.indrelid
           JOIN pg_class i ON i.oid = ix.indexrelid
           JOIN pg_namespace n ON n.oid = t.relnamespace
           WHERE n.nspname = $1
             AND t.relname = 'relay_byte_leases'
             AND i.relname = 'relay_byte_leases_open_owner_month'`,
          [legacySchema],
        ),
      );
      assert.equal(rows.length, 1, 'relay_byte_leases_open_owner_month must exist after concurrent connect');
      assert.deepEqual(rows[0].columns, ['owner_id', 'year_month', 'outstanding_bytes']);
      assert.match(String(rows[0].predicate ?? ''), /^\(?outstanding_bytes\s*>\s*0\)?$/i);
    } finally {
      if (raceStoreB !== undefined) {
        await bounded('raceStoreB.close', TEARDOWN_STEP_MS, raceStoreB.close());
      }
      if (raceStoreA !== undefined) {
        await bounded('raceStoreA.close', TEARDOWN_STEP_MS, raceStoreA.close());
      }
      if (seedStore !== undefined) {
        await bounded('seedStore.close', TEARDOWN_STEP_MS, seedStore.close());
      }
      await bounded('drop relay race schema', TEARDOWN_STEP_MS, dropOwnedSchema(rawUrl, legacySchema));
    }
  });

  after(async () => {
    const problems = [];
    if (store !== undefined) {
      try {
        await bounded('store.close', TEARDOWN_STEP_MS, store.close());
      } catch (error) {
        problems.push(`close: ${error.message}`);
      }
    }
    for (const [label, schema] of [
      ['drop 对照 schema', canarySchema],
      ['drop 主 schema', ownedSchema],
    ]) {
      if (schema !== null) {
        try {
          await bounded(label, TEARDOWN_STEP_MS, dropOwnedSchema(rawUrl, schema));
        } catch (error) {
          problems.push(`${label}: ${error.message}`);
        }
      }
    }
    const remaining = [ownedSchema, canarySchema].filter((s) => s !== null);
    if (remaining.length > 0) {
      try {
        const { rows } = await bounded(
          '清残留检查',
          TEARDOWN_STEP_MS,
          withRootClient(rawUrl, (c) =>
            c.query('SELECT nspname FROM pg_namespace WHERE nspname = ANY($1::text[])', [remaining]),
          ),
        );
        if (rows.length > 0) {
          problems.push(`本轮 schema 清理后仍有残留: ${rows.map((r) => r.nspname).join(', ')}`);
        }
      } catch (error) {
        problems.push(`清残留检查: ${error.message}`);
      }
    }
    if (problems.length > 0) {
      throw new Error(`收尾验证失败: ${problems.join('; ')}`);
    }
  });

  test('connect：本轮 schema 内八张表齐全且幂等重建不抛错', { timeout: 30_000 }, async () => {
    await store.initSchema();
    const { rows } = await withRootClient(rawUrl, (c) =>
      c.query(
        "SELECT to_regclass(format('%I.%I', $1::text, table_name)) AS reg FROM (VALUES ('system_settings'),('users'),('sessions'),('networks'),('network_members'),('user_groups'),('monthly_relay_usage'),('email_otps')) AS t(table_name)",
        [ownedSchema],
      ),
    );
    const missing = rows.map((r) => r.reg).filter((r) => r === null);
    assert.deepEqual(missing, [], `本轮 schema ${ownedSchema} 内八张表必须全部存在`);
  });

  test('隔离：本轮两个 schema 彼此隔离（对照 schema 的同名表与数据不受 store 影响）', { timeout: 30_000 }, async () => {
    const settings = await store.getSettings();
    assert.equal(typeof settings.maxNetworksPerUser, 'number');
    await store.updateSettings({ maxNetworksPerUser: 3, defaultMaxPeers: 4, relayRateKbps: 2048 });
    assert.equal((await store.getSettings()).maxNetworksPerUser, 3);
    const defaultGroup = await store.getUserGroupByCode('default');
    assert.ok(defaultGroup, 'connect 播种后 grp_default 必须存在');
    assert.equal(defaultGroup.isDefault, true);
    assert.equal(defaultGroup.maxNetworks, 3);
    assert.equal(defaultGroup.maxPeersPerNetwork, 4);
    assert.equal(defaultGroup.relayRateKbps, 2048);
    assert.equal(await readCanaryValue(rawUrl, canarySchema), 'alive', '对照 schema 的数据不受本轮 store 影响');
  });

  test('顺序功能：bootstrap admin → 租户与另租户用户 → 有效会话', { timeout: 30_000 }, async () => {
    const admin = await store.ensureBootstrapAdmin({ email: 'pc06-admin@local', password: 'pc06-admin-pass' });
    assert.equal(admin.created, true);
    adminId = (await store.findUserByEmail('pc06-admin@local')).id;

    const pwHash = await hashPassword('pc06-tenant-pass');
    tenantId = (await store.createUser({ email: 'pc06-tenant@local', passwordHash: pwHash, role: 'user' })).id;
    otherTenantId = (await store.createUser({ email: 'pc06-other@local', passwordHash: pwHash, role: 'user' })).id;
    tenant2Id = (await store.createUser({ email: 'pc06-batch@local', passwordHash: pwHash, role: 'user' })).id;

    const session = await store.createSession(tenantId, 3_600_000);
    tenantTokenHash = session.tokenHash;
    assert.ok(await store.getSessionUser(tenantTokenHash, Date.now()));
  });

  test('interleaved network patches preserve independently edited fields', { timeout: 30_000 }, async (t) => {
    const network = await store.createNetwork({ ownerId: adminId, name: 'Concurrent settings', admissionMode: 'manual', joinKeyEnc: enc('settings-key'), maxPeers: 8 });
    t.after(() => store.deleteNetwork(network.id));
    await withRootClient(databaseUrlFor(ownedSchema, 'zr_network_patch_test'), async client => {
      let updates = 0;
      let release;
      const ready = new Promise(resolve => { release = resolve; });
      t.after(() => release());
      const concurrent = new PgStore(async (sql, params) => {
        if (sql.startsWith('UPDATE networks SET')) {
          if (++updates === 2) release();
          await ready;
        }
        return client.query(sql, params);
      });
      await Promise.all([
        concurrent.updateNetwork(network.id, { name: 'Renamed concurrently' }),
        concurrent.updateNetwork(network.id, { peerDirectMaxRttMs: 500 }),
      ]);
      assert.deepEqual(await store.getNetwork(network.id), { ...network, name: 'Renamed concurrently', peerDirectMaxRttMs: 500 });
    });
  });

  test('legacy networks receive seven-day invite migration grace without resetting on reopen', async (t) => {
    const schema = await createOwnedSchema(rawUrl);
    t.after(() => dropOwnedSchema(rawUrl, schema));
    const url = databaseUrlFor(schema, 'zr_invite_migration');
    let legacy = await PgStore.connect(url);
    t.after(() => legacy.close());
    const owner = await legacy.createUser({ email: 'legacy@local', passwordHash: 'unused', role: 'admin' });
    const network = await legacy.createNetwork({ ownerId: owner.id, name: 'Legacy invite', admissionMode: 'key', joinKeyEnc: enc('legacy-key'), maxPeers: 8 });
    const ungenerated = await legacy.createNetwork({ ownerId: owner.id, name: 'Ungenerated', admissionMode: 'both', maxPeers: 8 });
    await legacy.close();
    await withRootClient(url, c => c.query('ALTER TABLE networks DROP COLUMN join_key_expires_at, DROP COLUMN join_key_max_uses, DROP COLUMN join_key_uses'));
    const beforeMigration = Date.now();
    legacy = await PgStore.connect(url);
    const migrated = await legacy.getNetwork(network.id);
    const grace = Date.parse(migrated.joinKeyExpiresAt);
    assert.ok(grace >= beforeMigration + 7 * 86_400_000);
    assert.ok(grace <= Date.now() + 7 * 86_400_000);
    assert.equal(migrated.joinKeyMaxUses, 10);
    assert.equal(migrated.joinKeyUses, 0);
    const migratedEmpty = await legacy.getNetwork(ungenerated.id);
    assert.equal(migratedEmpty.joinKeyExpiresAt, null);
    await legacy.initSchema();
    assert.deepEqual(await legacy.getNetwork(network.id), migrated);
    assert.deepEqual(await legacy.getNetwork(ungenerated.id), migratedEmpty);
  });

  test('legacy network_members backfill hosted_route_id and create non-unique index idempotently', async (t) => {
    const schema = await createOwnedSchema(rawUrl);
    t.after(() => dropOwnedSchema(rawUrl, schema));
    const url = databaseUrlFor(schema, 'zr_hosted_route_migration');
    let legacy = await PgStore.connect(url);
    t.after(() => legacy.close());
    const owner = await legacy.createUser({ email: 'route-legacy@local', passwordHash: 'unused', role: 'admin' });
    const network = await legacy.createNetwork({ ownerId: owner.id, name: 'Hosted Route Legacy', admissionMode: 'both', joinKeyEnc: enc('route-key'), maxPeers: 8 });
    const members = [
      { nodeId: 'aa11bb22', name: 'Alpha', publicKeyHex: 'aa'.repeat(32) },
      { nodeId: 'cc33dd44', name: 'Beta', publicKeyHex: 'cc'.repeat(32) },
      { nodeId: 'ee55ff66', name: 'Gamma', publicKeyHex: 'ee'.repeat(32) },
      { nodeId: '1100aa11', name: 'Delta', publicKeyHex: '11'.repeat(32) },
      { nodeId: '2200bb22', name: 'Epsilon', publicKeyHex: '22'.repeat(32) },
      { nodeId: '3300cc33', name: 'Zeta', publicKeyHex: '33'.repeat(32) },
    ];
    const expectedRoutes = new Map(
      members.map((m) => [m.nodeId, deriveHostedRouteId(network.id, m.nodeId)]),
    );
    for (const member of members) {
      await legacy.upsertMemberJoinAttempt({
        networkId: network.id,
        nodeId: member.nodeId,
        name: member.name,
        publicKeyHex: member.publicKeyHex,
        joinKeyMatched: true,
        verifiedJoinKeyEnc: network.joinKeyEnc,
      });
    }
    await legacy.updateMemberProfile(network.id, 'cc33dd44', { pwaSubdomain: 'beta' });

    // Before simulating the legacy table (drop column), new writes must persist
    // hosted_route_id directly and route lookups must hit immediately.
    const { rows: directRows } = await withRootClient(url, (c) =>
      c.query(
        `SELECT node_id, hosted_route_id FROM "${schema}".network_members WHERE network_id = $1 ORDER BY node_id`,
        [network.id],
      ),
    );
    assert.deepEqual(
      directRows,
      [...members]
        .sort((a, b) => (a.nodeId < b.nodeId ? -1 : a.nodeId > b.nodeId ? 1 : 0))
        .map((m) => ({ node_id: m.nodeId, hosted_route_id: expectedRoutes.get(m.nodeId) })),
    );
    for (const member of members) {
      const route = expectedRoutes.get(member.nodeId);
      assert.equal(
        (await legacy.findMemberByHostedRouteId(route))?.nodeId,
        member.nodeId,
        `INSERT must write hosted_route_id for ${member.nodeId}`,
      );
    }
    await legacy.close();

    await withRootClient(url, (c) => c.query('ALTER TABLE network_members DROP COLUMN hosted_route_id'));
    legacy = await PgStore.connect(url);

    const routeA = deriveHostedRouteId(network.id, 'aa11bb22');
    const routeB = deriveHostedRouteId(network.id, 'cc33dd44');
    const routeC = deriveHostedRouteId(network.id, 'ee55ff66');
    assert.equal((await legacy.findMemberByHostedRouteId(routeA))?.nodeId, 'aa11bb22');
    assert.equal((await legacy.findMemberByPwaLabel(`d-${routeA}`))?.nodeId, 'aa11bb22');
    assert.equal((await legacy.findMemberByHostedRouteId(routeB))?.pwaSubdomain, 'beta');
    assert.equal(await legacy.findMemberByPwaLabel(`d-${routeB}`), null);
    assert.equal((await legacy.findMemberByPwaLabel('beta'))?.nodeId, 'cc33dd44');
    assert.equal((await legacy.findMemberByHostedRouteId(routeC))?.nodeId, 'ee55ff66');
    const { rows: backfilled } = await withRootClient(url, (c) =>
      c.query(
        `SELECT node_id, hosted_route_id FROM "${schema}".network_members WHERE network_id = $1 ORDER BY node_id`,
        [network.id],
      ),
    );
    assert.deepEqual(
      backfilled,
      [...members]
        .sort((a, b) => (a.nodeId < b.nodeId ? -1 : a.nodeId > b.nodeId ? 1 : 0))
        .map((m) => ({ node_id: m.nodeId, hosted_route_id: expectedRoutes.get(m.nodeId) })),
    );

    const { rows: idxRows } = await withRootClient(url, (c) =>
      c.query(
        `SELECT ix.indisunique
         FROM pg_index ix
         JOIN pg_class i ON i.oid = ix.indexrelid
         JOIN pg_namespace n ON n.oid = i.relnamespace
         WHERE n.nspname = $1 AND i.relname = 'idx_members_hosted_route_id'`,
        [schema],
      ),
    );
    assert.equal(idxRows.length, 1);
    assert.equal(idxRows[0].indisunique, false);

    // Repeated initSchema must remain idempotent.
    await legacy.initSchema();
    assert.equal((await legacy.findMemberByHostedRouteId(routeA))?.nodeId, 'aa11bb22');
    assert.equal((await legacy.findMemberByHostedRouteId(routeC))?.nodeId, 'ee55ff66');
    const { rows: remainingNull } = await withRootClient(url, (c) =>
      c.query(`SELECT COUNT(*)::int AS n FROM "${schema}".network_members WHERE hosted_route_id IS NULL`),
    );
    assert.equal(remainingNull[0].n, 0);

    // Cross-batch on real PG: 5 historical NULL rows + 1 pre-existing non-null value,
    // backfilled with batchSize=2 -> 2 + 2 + 1 (three short transactions).
    const sentinelNode = '3300cc33';
    const sentinelRoute = 'abcdef0123456789';
    await withRootClient(url, async (c) => {
      await c.query(`UPDATE "${schema}".network_members SET hosted_route_id = NULL WHERE network_id = $1`, [network.id]);
      await c.query(
        `UPDATE "${schema}".network_members SET hosted_route_id = $1 WHERE network_id = $2 AND node_id = $3`,
        [sentinelRoute, network.id, sentinelNode],
      );
    });
    await legacy.backfillHostedRouteIds(2);
    const { rows: batchedRows } = await withRootClient(url, (c) =>
      c.query(
        `SELECT node_id, hosted_route_id FROM "${schema}".network_members WHERE network_id = $1 ORDER BY node_id`,
        [network.id],
      ),
    );
    assert.deepEqual(
      batchedRows,
      [...members]
        .sort((a, b) => (a.nodeId < b.nodeId ? -1 : a.nodeId > b.nodeId ? 1 : 0))
        .map((m) => ({
          node_id: m.nodeId,
          hosted_route_id: m.nodeId === sentinelNode ? sentinelRoute : expectedRoutes.get(m.nodeId),
        })),
      'batchSize=2 must fill all 5 NULL rows and preserve the pre-existing non-null value',
    );
    assert.equal((await legacy.findMemberByHostedRouteId(sentinelRoute))?.nodeId, sentinelNode);
    assert.equal((await legacy.findMemberByHostedRouteId(expectedRoutes.get(sentinelNode))), null);
  });

  test('concurrent two-connection backfill and index creation serialize without 40P01 or 23505', { timeout: 30_000 }, async (t) => {
    const schema = await createOwnedSchema(rawUrl);
    t.after(() => dropOwnedSchema(rawUrl, schema));
    const setupUrl = databaseUrlFor(schema, 'zr_hosted_route_race_setup');
    const nodeIds = ['a0000001', 'a0000002', 'a0000003', 'a0000004', 'a0000005', 'a0000006'];
    const sentinelNode = 'a0000006';
    const sentinelRoute = 'f0e1d2c3b4a59687';
    const setup = await PgStore.connect(setupUrl);
    let network;
    try {
      const owner = await setup.createUser({ email: 'route-race@local', passwordHash: 'unused', role: 'admin' });
      network = await setup.createNetwork({
        ownerId: owner.id,
        name: 'Hosted Route Race',
        admissionMode: 'both',
        joinKeyEnc: enc('race-key'),
        maxPeers: 8,
      });
      for (let i = 0; i < nodeIds.length; i += 1) {
        await setup.upsertMemberJoinAttempt({
          networkId: network.id,
          nodeId: nodeIds[i],
          name: `Race ${i + 1}`,
          publicKeyHex: String(i + 1).padStart(2, '0').repeat(32),
          joinKeyMatched: true,
          verifiedJoinKeyEnc: network.joinKeyEnc,
        });
      }
    } finally {
      await setup.close();
    }
    const expectedRoutes = new Map(
      nodeIds.map((nodeId) => [nodeId, deriveHostedRouteId(network.id, nodeId)]),
    );

    // Simulate legacy state: missing hosted_route_id index, 5 NULL rows, 1 existing non-null value.
    await withRootClient(setupUrl, async (c) => {
      await c.query(`DROP INDEX IF EXISTS "${schema}".idx_members_hosted_route_id`);
      await c.query(`UPDATE "${schema}".network_members SET hosted_route_id = NULL WHERE network_id = $1`, [network.id]);
      await c.query(
        `UPDATE "${schema}".network_members SET hosted_route_id = $1 WHERE network_id = $2 AND node_id = $3`,
        [sentinelRoute, network.id, sentinelNode],
      );
      const idx = await c.query(
        `SELECT to_regclass($1) AS idx`,
        [`"${schema}".idx_members_hosted_route_id`],
      );
      assert.equal(idx.rows[0].idx, null, 'index must be absent before the concurrent reopen');
    });

    let raceA;
    let raceB;
    try {
      const settled = await Promise.allSettled([
        PgStore.connect(databaseUrlFor(schema, 'zr_hosted_route_race_a')),
        PgStore.connect(databaseUrlFor(schema, 'zr_hosted_route_race_b')),
      ]);
      if (settled[0].status === 'fulfilled') raceA = settled[0].value;
      if (settled[1].status === 'fulfilled') raceB = settled[1].value;
      const failures = settled
        .filter((r) => r.status === 'rejected')
        .map((r) => `${r.reason?.code ?? 'error'}: ${r.reason?.message ?? r.reason}`);
      assert.deepEqual(failures, [], 'both concurrent PgStore.connect calls must succeed without 40P01/23505');

      const { rows: afterRace } = await withRootClient(setupUrl, (c) =>
        c.query(
          `SELECT node_id, hosted_route_id FROM "${schema}".network_members WHERE network_id = $1 ORDER BY node_id`,
          [network.id],
        ),
      );
      assert.deepEqual(
        afterRace,
        [...nodeIds].sort().map((nodeId) => ({
          node_id: nodeId,
          hosted_route_id: nodeId === sentinelNode ? sentinelRoute : expectedRoutes.get(nodeId),
        })),
        'all historical NULL rows must be backfilled while the pre-existing value is preserved',
      );
      const { rows: idxRows } = await withRootClient(setupUrl, (c) =>
        c.query(
          `SELECT ix.indisunique
           FROM pg_index ix
           JOIN pg_class i ON i.oid = ix.indexrelid
           JOIN pg_namespace n ON n.oid = i.relnamespace
           WHERE n.nspname = $1 AND i.relname = 'idx_members_hosted_route_id'`,
          [schema],
        ),
      );
      assert.equal(idxRows.length, 1);
      assert.equal(idxRows[0].indisunique, false);
      assert.equal((await raceA.findMemberByHostedRouteId(expectedRoutes.get('a0000001')))?.nodeId, 'a0000001');
      assert.equal((await raceB.findMemberByHostedRouteId(sentinelRoute))?.nodeId, sentinelNode);
    } finally {
      await raceA?.close().catch(() => {});
      await raceB?.close().catch(() => {});
    }
  });

  test('owner pairingOwnerId resurrects revoked members and skips invite when ungenerated', async (t) => {
    const network = await store.createNetwork({ ownerId: adminId, name: 'PG OAuth Revoked', admissionMode: 'both', maxPeers: 4 });
    t.after(() => store.deleteNetwork(network.id));
    assert.equal(network.joinKeyEnc, '');
    assert.equal(network.joinKeyExpiresAt, null);
    await store.upsertMemberJoinAttempt({ networkId: network.id, nodeId: 'a1b2c3d4', publicKeyHex: 'aa'.repeat(32), joinKeyMatched: false });
    await store.transitionMemberStatus(network.id, 'a1b2c3d4', 'reject');
    const resurrected = await store.upsertMemberJoinAttempt({
      networkId: network.id,
      nodeId: 'a1b2c3d4',
      publicKeyHex: 'aa'.repeat(32),
      joinKeyMatched: false,
      pairingOwnerId: adminId,
    });
    assert.equal(resurrected?.status, 'authorized');
    assert.equal(resurrected?.deviceRole, 'owner');
  });

  test('invite rotation rejects previously verified joins without consuming the new quota', async (t) => {
    const network = await store.createNetwork({ ownerId: adminId, name: 'Rotation race', admissionMode: 'key', joinKeyEnc: enc('old-invite'), maxPeers: 8 });
    t.after(() => store.deleteNetwork(network.id));
    const verifiedAttempt = { networkId: network.id, nodeId: '1234abcd', publicKeyHex: 'ab'.repeat(32), joinKeyMatched: true, verifiedJoinKeyEnc: network.joinKeyEnc };
    const currentKeyEnc = enc('new-invite');
    await store.rotateNetworkJoinKey(network.id, currentKeyEnc, { inviteMaxUses: 1 });
    assert.equal(await store.upsertMemberJoinAttempt(verifiedAttempt), null);
    assert.deepEqual(await store.listMembers(network.id), []);
    assert.equal((await store.getNetwork(network.id)).joinKeyUses, 0);
    assert.equal(await store.upsertMemberJoinAttempt({ ...verifiedAttempt, verifiedJoinKeyEnc: undefined }), null);
    await store.updateNetwork(network.id, { admissionMode: 'both' });
    assert.equal((await store.upsertMemberJoinAttempt(verifiedAttempt)).status, 'pending');
    assert.equal((await store.upsertMemberJoinAttempt(verifiedAttempt)).status, 'pending');
    assert.equal((await store.getNetwork(network.id)).joinKeyUses, 0);
    assert.equal((await store.upsertMemberJoinAttempt({ ...verifiedAttempt, verifiedJoinKeyEnc: currentKeyEnc })).status, 'authorized');
    assert.equal((await store.getNetwork(network.id)).joinKeyUses, 1);
    assert.equal((await store.upsertMemberJoinAttempt({ ...verifiedAttempt, isReconnect: true })).status, 'authorized');
    assert.equal((await store.getNetwork(network.id)).joinKeyUses, 1);
  });

  test('concurrent invite admissions cannot exceed the usage cap', async (t) => {
    const network = await store.createNetwork({ ownerId: adminId, name: 'Bounded invites', admissionMode: 'key', joinKeyEnc: enc('invite-key'), maxPeers: 64, inviteTtlHours: 1, inviteMaxUses: 2 });
    t.after(() => store.deleteNetwork(network.id));
    const join = async (i, extra = {}) => store.upsertMemberJoinAttempt({ networkId: network.id, nodeId: String(i).padStart(8, '0'), publicKeyHex: `public-${i}`, joinKeyMatched: true, verifiedJoinKeyEnc: (await store.getNetwork(network.id)).joinKeyEnc, ...extra });
    const results = await Promise.allSettled(Array.from({ length: 8 }, (_, i) => join(i)));
    assert.equal(results.filter((r) => r.status === 'fulfilled').length, 2);
    for (const r of results.filter((r) => r.status === 'rejected')) assert.equal(r.reason.code, 'invite-expired');
    assert.equal((await store.getNetwork(network.id)).joinKeyUses, 2);
    const admitted = results.findIndex((r) => r.status === 'fulfilled');
    assert.equal((await join(admitted, { isReconnect: true })).status, 'authorized');
    await store.rotateNetworkJoinKey(network.id, enc('rotated-key'));
    const rotated = await store.getNetwork(network.id);
    assert.equal(rotated.joinKeyUses, 0);
    assert.equal(rotated.joinKeyMaxUses, 10);
    assert.equal((await join(9)).status, 'authorized');
  });

  test('顺序建网与成员持久化：key 模式入网 authorized → pause → paused', { timeout: 30_000 }, async () => {
    quotaNet = await store.createNetwork({
      ownerId: tenantId,
      name: 'pc06-quota-net',
      admissionMode: 'key',
      joinKeyEnc: enc('pc06-key-1'),
      maxPeers: 4,
    });
    assert.match(quotaNet.id, /^[0-9a-f]{16}$/);

    const joined = await store.upsertMemberJoinAttempt({
      networkId: quotaNet.id,
      verifiedJoinKeyEnc: quotaNet.joinKeyEnc,
      nodeId: pausedNodeId,
      publicKeyHex: 'a1'.repeat(32),
      joinKeyMatched: true,
    });
    assert.equal(joined.status, 'authorized');

    const paused = await store.transitionMemberStatus(quotaNet.id, pausedNodeId, 'pause');
    assert.equal(paused.status, 'paused');
    assert.equal((await store.listMembers(quotaNet.id)).length, 1);
  });

  test('GC-2 新表写入：用户组 CRUD、配额到期回退、月度流量、邮箱 OTP 冷却与一次消费', { timeout: 30_000 }, async () => {
    const vip = await store.createUserGroup({
      code: 'pc06vip',
      name: 'PC06 VIP',
      maxNetworks: 99,
      maxPeersPerNetwork: 32,
      relayRateKbps: 8192,
      monthlyRelayQuotaBytes: 1_000_000_000,
    });
    await assert.rejects(
      store.createUserGroup({ code: 'pc06vip', name: 'dup', maxNetworks: 1, maxPeersPerNetwork: 2, relayRateKbps: 64 }),
      (err) => err instanceof StoreError && err.code === 'duplicate-group-code',
    );
    const defaultGroup = await store.getUserGroupByCode('default');
    await assert.rejects(
      store.deleteUserGroup(defaultGroup.id),
      (err) => err instanceof StoreError && err.code === 'cannot-delete-default-group',
    );

    await store.updateUserByAdmin(tenantId, { groupId: vip.id, groupExpiresAt: '2020-01-01T00:00:00.000Z' });
    let quota = await store.resolveEffectiveUserQuota(tenantId);
    assert.equal(quota.isExpiredFallback, true);
    assert.equal(quota.group.code, 'default');
    assert.equal(quota.assignedGroupId, vip.id);
    await store.updateUserByAdmin(tenantId, { groupId: vip.id, groupExpiresAt: null });
    quota = await store.resolveEffectiveUserQuota(tenantId);
    assert.equal(quota.isExpiredFallback, false);
    assert.equal(quota.group.code, 'pc06vip');
    assert.equal(quota.group.monthlyRelayQuotaBytes, 1_000_000_000);

    await store.flushMemberTelemetry([
      { networkId: quotaNet.id, nodeId: pausedNodeId, relayBytesDelta: 500, lastSeenAt: '2026-10-01T00:00:00.000Z' },
      { networkId: quotaNet.id, nodeId: pausedNodeId, relayBytesDelta: 250, lastSeenAt: '2026-10-20T00:00:00.000Z' },
    ]);
    assert.equal(await store.getMonthlyRelayUsage(tenantId, '2026-10'), 750);

    const T0 = Date.now();
    const issued = await store.issueEmailOtp({ email: 'PC06-Otp@Local', purpose: 'signup', codeHash: 'hash-pc06', ttlMs: 600_000, cooldownMs: 60_000, nowMs: T0 });
    assert.equal(issued.email, 'pc06-otp@local');
    await assert.rejects(
      store.issueEmailOtp({ email: 'pc06-otp@local', purpose: 'signup', codeHash: 'x', ttlMs: 600_000, cooldownMs: 60_000, nowMs: T0 + 1_000 }),
      (err) => err instanceof StoreError && err.code === 'otp-cooldown',
    );
    await store.verifyAndConsumeEmailOtp({ email: 'pc06-otp@local', purpose: 'signup', codeHash: 'hash-pc06', maxAttempts: 5, nowMs: T0 + 2_000 });
    await assert.rejects(
      store.verifyAndConsumeEmailOtp({ email: 'pc06-otp@local', purpose: 'signup', codeHash: 'hash-pc06', maxAttempts: 5, nowMs: T0 + 3_000 }),
      (err) => err instanceof StoreError && err.code === 'otp-invalid',
    );
    assert.equal(await store.pruneExpiredOtps(T0 + 700_000), 1);

    await store.updateUserByAdmin(tenantId, { groupId: defaultGroup.id });
    await store.deleteUserGroup(vip.id);
    assert.equal(await store.getUserGroup(vip.id), null);
  });

  test('GC-2-fix1 默认组跟随：createUser 归入活跃默认组；配额失效回退当前 is_default 组；重连不复活第二个默认组', { timeout: 30_000 }, async () => {
    const fix1Vip = await store.createUserGroup({
      code: 'pc06fix1',
      name: 'PC06 FIX1',
      isDefault: true,
      maxNetworks: 60,
      maxPeersPerNetwork: 32,
      relayRateKbps: 8192,
    });
    const grpDefault = await store.getUserGroupByCode('default');
    assert.equal(grpDefault.isDefault, false, '旧默认组应已让位');

    let fix1UserId = null;
    let oldGroupUserId = null;
    try {
      fix1UserId = (await store.createUser({ email: 'pc06-fix1@local', passwordHash: 'pw', role: 'user' })).id;
      assert.equal((await store.findUserById(fix1UserId)).groupId, fix1Vip.id);

      oldGroupUserId = (await store.createUser({ email: 'pc06-fix1-old@local', passwordHash: 'pw', role: 'user', groupId: grpDefault.id })).id;
      await store.updateUserByAdmin(oldGroupUserId, { groupExpiresAt: '2020-01-01T00:00:00.000Z' });
      const quota = await store.resolveEffectiveUserQuota(oldGroupUserId);
      assert.equal(quota.isExpiredFallback, true);
      assert.equal(quota.assignedGroupId, grpDefault.id);
      assert.equal(quota.group.code, 'pc06fix1');
    } finally {
      await store.updateUserByAdmin(oldGroupUserId, { groupId: grpDefault.id, groupExpiresAt: null }).catch(() => {});
      if (oldGroupUserId !== null) await store.deleteUser(oldGroupUserId);
      if (fix1UserId !== null) await store.deleteUser(fix1UserId).catch(() => {});
      await store.updateUserGroup(grpDefault.id, { isDefault: true });
      await store.deleteUserGroup(fix1Vip.id);
    }

    await store.close();
    store = await PgStore.connect(databaseUrlFor(ownedSchema, 'zr_pc06_test_main'));
    const groups = await store.listUserGroups();
    assert.deepEqual(
      groups.filter((g) => g.isDefault).map((g) => g.code),
      ['default'],
      '重连后必须恰有一个活跃默认组',
    );
    assert.equal(await store.getUserGroupByCode('pc06fix1'), null, '已删的组不得在重连时复活');
    const settings = await store.getSettings();
    assert.deepEqual(settings, { allowSignup: false, maxNetworksPerUser: 3, defaultMaxPeers: 4, relayRateKbps: 2048 });
    const after = await store.createUser({ email: 'pc06-fix1-after@local', passwordHash: 'pw', role: 'user' });
    try {
      assert.equal(after.groupId, grpDefault.id);
    } finally {
      await store.deleteUser(after.id);
    }
  });

  test('配额拒绝回滚：第 4 个网络 quota-exceeded，表计数不变，连接仍健康', { timeout: 30_000 }, async () => {
    await store.createNetwork({ ownerId: tenantId, name: 'pc06-net-2', admissionMode: 'manual', joinKeyEnc: enc('k2'), maxPeers: 4 });
    await store.createNetwork({ ownerId: tenantId, name: 'pc06-net-3', admissionMode: 'manual', joinKeyEnc: enc('k3'), maxPeers: 4 });
    await assert.rejects(
      store.createNetwork({ ownerId: tenantId, name: 'pc06-net-4', admissionMode: 'manual', joinKeyEnc: enc('k4'), maxPeers: 4 }),
      (err) => err instanceof StoreError && err.code === 'quota-exceeded',
    );
    assert.equal((await store.listNetworksByOwner(tenantId)).length, 3, '配额拒绝后不得残留新行');

    const adminNet = await store.createNetwork({ ownerId: adminId, name: 'pc06-admin-net', admissionMode: 'key', joinKeyEnc: enc('ka'), maxPeers: 2 });
    assert.match(adminNet.id, /^[0-9a-f]{16}$/);
  });

  test('并发批次：50 并发建网在隔离子进程中受真实总 deadline 约束（20 成功/30 拒绝，健康查询及时）', { timeout: 60_000 }, async () => {
    const outcome = await runTestChild('batch', ownedSchema, BATCH_DEADLINE_MS + 15_000);
    assert.equal(outcome.spawnError, undefined, `子进程启动失败: ${outcome.spawnError}`);
    assert.equal(outcome.code, 0, `批次子进程应正常结束（exit=${outcome.code}，stderr=${outcome.stderr.slice(0, 300)}）`);
    assert.equal(outcome.killed, false, '正常批次不得触发父侧 deadline');

    const summary = JSON.parse(outcome.stdout.trim().split('\n').pop());
    assert.equal(summary.fulfilled, 20);
    assert.equal(summary.quotaRejected, 30);
    assert.equal(summary.others, 0);
    assert.ok(summary.wallMs <= BATCH_DEADLINE_MS, `批次墙钟 ${summary.wallMs}ms`);
    assert.ok(summary.maxHealthMs <= HEALTH_LATENCY_MS, `健康查询最大延迟 ${summary.maxHealthMs}ms`);
    assert.equal(await countConnections(rawUrl, 'zr_pc06_batch'), 0, '批次子进程结束后其数据库连接必须全部关闭');
    console.info(`[pc06-fix1] 隔离子进程批次: 墙钟 ${summary.wallMs}ms（20 成功/30 配额拒绝），健康查询最大延迟 ${summary.maxHealthMs}ms，父侧总等待 ${Math.round(outcome.wallMs)}ms`);
  });

  test('受控挂起：deadline 到即 SIGKILL 隔离子进程，pg 连接随收尾真实关闭', { timeout: 30_000 }, async () => {
    const HANG_DEADLINE_MS = 3_000;
    const outcome = await runTestChild('hang', ownedSchema, HANG_DEADLINE_MS);
    assert.equal(outcome.spawnError, undefined, `子进程启动失败: ${outcome.spawnError}`);
    assert.equal(outcome.signal, 'SIGKILL', `人为挂起的子进程必须在 deadline 内被终止（exit=${outcome.code}）`);
    assert.ok(
      outcome.wallMs < HANG_DEADLINE_MS + 5_000,
      `挂起收尾 ${Math.round(outcome.wallMs)}ms 必须有界（deadline ${HANG_DEADLINE_MS}ms + 宽限）`,
    );
    await new Promise((resolve) => setTimeout(resolve, 1_000));
    assert.equal(await countConnections(rawUrl, 'zr_pc06_hang'), 0, '被终止子进程的数据库连接必须已被服务端回收');
    console.info(`[pc06-fix1] 受控挂起收尾: ${Math.round(outcome.wallMs)}ms（deadline ${HANG_DEADLINE_MS}ms），连接归零`);
  });

  test('关闭后重新打开（同一 schema）：settings、用户、网络、成员、会话全部持久化', { timeout: 30_000 }, async () => {
    await store.updateSettings({ maxNetworksPerUser: 3 });
    await store.close();
    store = await PgStore.connect(databaseUrlFor(ownedSchema, 'zr_pc06_test_main'));

    const settings = await store.getSettings();
    assert.equal(settings.maxNetworksPerUser, 3);
    assert.equal((await store.findUserByEmail('pc06-tenant@local')).id, tenantId);
    assert.equal((await store.listNetworksByOwner(tenantId)).length, 3);
    assert.equal((await store.listNetworksByOwner(tenant2Id)).length, 20);

    const members = await store.listMembers(quotaNet.id);
    const paused = members.find((m) => m.nodeId === pausedNodeId);
    assert.ok(paused, '成员行重开后仍在');
    assert.equal(paused.status, 'paused');

    const seen = await store.getSessionUser(tenantTokenHash, Date.now());
    assert.equal(seen.id, tenantId, '会话重开后仍有效');

    const adminNet = await store.createNetwork({ ownerId: adminId, name: 'pc06-after-reopen', admissionMode: 'key', joinKeyEnc: enc('kr'), maxPeers: 2 });
    assert.equal((await store.getNetwork(adminNet.id)).name, 'pc06-after-reopen');
  });

  test('清理：删除本测试创建的网络（成员随网络级联）', { timeout: 30_000 }, async () => {
    for (const ownerId of [adminId, tenantId, tenant2Id]) {
      for (const net of await store.listNetworksByOwner(ownerId)) {
        await store.deleteNetwork(net.id);
      }
    }
    assert.equal((await store.listNetworksByOwner(tenantId)).length, 0);
    assert.equal((await store.listNetworksByOwner(tenant2Id)).length, 0);
    assert.deepEqual(await store.listMembers(quotaNet.id), []);
  });
});

// 与上一组不同：这里不走 PgStore.connect 直调，而是把 ZR_GATEWAY_DATABASE_URL 等
// env 喂给 resolveGatewayConfig 再进 startGateway 的生产组装，证明部署配置真的经
// openStore 播种进了真实 PG——而不是只有测试直接给 store 传 seed 才生效。
(hasPg ? describe : describe.skip)('PC-07 生产接线：resolveGatewayConfig → startGateway 进真实 PG', () => {
  /** 本轮网关数据目录（master.key）：mkdtemp 独占创建，返回值即拥有权事实；清理只认本轮变量 */
  const DATA_DIR_PREFIX = 'zr-pc07-gw-';
  let dataDir = null;
  let masterKeySnapshot = null;

  /** 删除守卫：只允许删本轮 mkdtemp 创建、前缀匹配且解析后位于 os.tmpdir() 内的目录 */
  function removeOwnedDataDir(dir) {
    if (typeof dir !== 'string' || !path.basename(dir).startsWith(DATA_DIR_PREFIX)) {
      throw new Error(`refusing to remove data dir not owned by this round: ${String(dir)}`);
    }
    const resolved = path.resolve(dir);
    const tmpRoot = path.resolve(os.tmpdir());
    if (!resolved.startsWith(tmpRoot + path.sep)) {
      throw new Error(`refusing to remove data dir outside tmpdir: ${resolved}`);
    }
    fs.rmSync(resolved, { recursive: true, force: true });
  }

  let rawUrl;
  let ownedSchema = null;

  const ENV_A = {
    ZR_GATEWAY_ALLOW_SIGNUP: 'true',
    ZR_GATEWAY_MAX_PEERS: '16',
    ZR_GATEWAY_MAX_NETWORKS_PER_USER: '7',
    ZR_GATEWAY_RELAY_RATE_KBPS: '128',
  };
  const ENV_B = {
    ZR_GATEWAY_ALLOW_SIGNUP: 'false',
    ZR_GATEWAY_MAX_PEERS: '64',
    ZR_GATEWAY_MAX_NETWORKS_PER_USER: '50',
    ZR_GATEWAY_RELAY_RATE_KBPS: '1048576',
  };
  const ENV_C = {
    ZR_GATEWAY_ALLOW_SIGNUP: 'false',
    ZR_GATEWAY_MAX_PEERS: '32',
    ZR_GATEWAY_MAX_NETWORKS_PER_USER: '2',
    ZR_GATEWAY_RELAY_RATE_KBPS: '512',
  };

  function gatewayEnv(fourKeys) {
    return {
      ZR_GATEWAY_UDP_ALT_PORT: '0',
      ZR_GATEWAY_DATA_DIR: dataDir,
      ZR_GATEWAY_ADMIN_USER: 'pc07-admin@local',
      ZR_GATEWAY_ADMIN_PASSWORD: 'pc07-admin-pass',
      ZR_GATEWAY_DATABASE_URL: databaseUrlFor(ownedSchema, 'zr_pc07_gateway'),
      ...fourKeys,
    };
  }

  /** 生产解析 + 测试管线例外：四键与 DATABASE_URL 全部走真实 env 解析，仅 HTTP 端口覆写 0（内核分配） */
  function resolveForTest(env) {
    return { ...resolveGatewayConfig(env), port: 0 };
  }

  const EXTENDED_SETTINGS_TAIL = {
    requireEmailVerification: false,
    publicUrl: null,
    sessionTtlDays: 7,
    autoUpdateEnabled: true,
    forceRelay: false,
    pwaTunnelEnabled: false,
    pwaBaseDomain: null,
    pwaAllowUserSubdomain: true,
    advancedTuning: DEFAULT_ADVANCED_TUNING,
    defaultGroupId: 'grp_default',
    smtp: {
      configured: false,
      host: '',
      port: 0,
      security: 'starttls',
      username: '',
      hasPassword: false,
      fromAddress: '',
      fromName: '',
      rejectUnauthorized: true,
    },
    adminApiKey: { configured: false, prefix: null, createdAt: null },
  };

  async function api(base, method, apiPath, { body, cookie } = {}) {
    const headers = {};
    if (cookie !== undefined) headers.cookie = cookie;
    let payload;
    if (body !== undefined) {
      payload = JSON.stringify(body);
      headers['content-type'] = 'application/json';
      headers.origin = base;
    }
    const res = await fetch(base + apiPath, { method, headers, body: payload });
    const text = await res.text();
    return { status: res.status, json: text.length > 0 ? JSON.parse(text) : null };
  }

  async function loginAdmin(gw) {
    const res = await fetch(gw.base + '/api/v1/auth/login', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: 'pc07-admin@local', password: 'pc07-admin-pass' }),
    });
    assert.equal(res.status, 200, `admin login failed: ${JSON.stringify(await res.json())}`);
    const raw = res.headers.getSetCookie().find((c) => c.startsWith('zr_gw_session='));
    assert.ok(raw, 'expected session cookie');
    return raw.split(';')[0];
  }

  before(async () => {
    rawUrl = readRawDatabaseUrl();
    ownedSchema = await createOwnedSchema(rawUrl);
    dataDir = fs.mkdtempSync(path.join(os.tmpdir(), DATA_DIR_PREFIX));
  });

  after(async () => {
    const problems = [];
    if (ownedSchema !== null) {
      try {
        await bounded('drop PC-07 主 schema', TEARDOWN_STEP_MS, dropOwnedSchema(rawUrl, ownedSchema));
      } catch (error) {
        problems.push(`drop schema: ${error.message}`);
      }
    }
    if (dataDir !== null) {
      try {
        removeOwnedDataDir(dataDir);
      } catch (error) {
        problems.push(`rm dataDir: ${error.message}`);
      }
    }
    if (problems.length > 0) {
      throw new Error(`PC-07 收尾失败: ${problems.join('; ')}`);
    }
  });

  test('空库：环境配置 true/16/7/128 经生产组装播种进真实 PG，REST 实际读值一致', { timeout: 30_000 }, async () => {
    const gw = await startGateway(resolveForTest(gatewayEnv(ENV_A)));
    try {
      assert.equal(gw.admin.created, true);
      assert.equal(gw.store.constructor.name, 'PgStore', 'databaseUrl 配置下生产组装必须真的用 PG');
      masterKeySnapshot = fs.readFileSync(path.join(dataDir, 'master.key'));
      const cookie = await loginAdmin(gw);
      const res = await api(gw.base, 'GET', '/api/v1/admin/settings', { cookie });
      assert.equal(res.status, 200, JSON.stringify(res.json));
      // GC-6b 扩展设置视图：基础 4 键 + 脱敏扩展段（密文/哈希字段绝不进 HTTP 响应）
      assert.deepEqual(res.json.data, {
        allowSignup: true,
        maxNetworksPerUser: 7,
        defaultMaxPeers: 16,
        relayRateKbps: 128,
        ...EXTENDED_SETTINGS_TAIL,
      });
      const raw = JSON.stringify(res.json);
      assert.ok(!raw.includes('smtpConfigEnc'));
      assert.ok(!raw.includes('adminApiKeyHash'));
      assert.ok(!raw.includes('password'));

      const patched = await api(gw.base, 'PATCH', '/api/v1/admin/settings', {
        body: { defaultMaxPeers: 24 },
        cookie,
      });
      assert.equal(patched.status, 200, JSON.stringify(patched.json));
      const created = await api(gw.base, 'POST', '/api/v1/networks', {
        body: { name: 'pc07-pg-net', admissionMode: 'manual' },
        cookie,
      });
      assert.equal(created.status, 200, JSON.stringify(created.json));
    } finally {
      await gw.close();
    }
  });

  test('已有键保持：不同环境值重开同一 schema，控制台修改与首次播种值都不被覆盖', { timeout: 30_000 }, async () => {
    const gw = await startGateway(resolveForTest(gatewayEnv(ENV_B)));
    try {
      assert.deepEqual(fs.readFileSync(path.join(dataDir, 'master.key')), masterKeySnapshot, '主密钥重开必须稳定');
      const res = await api(gw.base, 'GET', '/api/v1/admin/settings', { cookie: await loginAdmin(gw) });
      assert.deepEqual(res.json.data, {
        allowSignup: true,
        maxNetworksPerUser: 7,
        defaultMaxPeers: 24,
        relayRateKbps: 128,
        ...EXTENDED_SETTINGS_TAIL,
      });
    } finally {
      await gw.close();
    }
  });

  test('缺键逐键补齐：删除 relay_rate_kbps 后重开，只按本轮环境补该键，admin 与网络保持', { timeout: 30_000 }, async () => {
    await withRootClient(rawUrl, (c) =>
      c.query(`DELETE FROM "${ownedSchema}".system_settings WHERE key = $1`, [SETTINGS_KEYS.relayRateKbps]),
    );

    const gw = await startGateway(resolveForTest(gatewayEnv(ENV_C)));
    try {
      const res = await api(gw.base, 'GET', '/api/v1/admin/settings', { cookie: await loginAdmin(gw) });
      assert.deepEqual(res.json.data, {
        allowSignup: true,
        maxNetworksPerUser: 7,
        defaultMaxPeers: 24,
        relayRateKbps: 512,
        ...EXTENDED_SETTINGS_TAIL,
      });
      const nets = await api(gw.base, 'GET', '/api/v1/networks', { cookie: await loginAdmin(gw) });
      assert.equal(nets.status, 200);
      assert.ok(
        Array.isArray(nets.json.data) && nets.json.data.some((n) => n.name === 'pc07-pg-net'),
        `pc07-pg-net 必须在重开后保留：${JSON.stringify(nets.json.data)}`,
      );
    } finally {
      await gw.close();
    }
  });

  test('Bearer 优先于 Cookie、无效 Bearer 不回退、管理员 reset_password 吊销全部会话且不发 Cookie', { timeout: 30_000 }, async () => {
    const gw = await startGateway(resolveForTest(gatewayEnv(ENV_C)));
    try {
      const adminCookie = await loginAdmin(gw);
      const admin = await gw.store.findUserByEmail('pc07-admin@local');
      assert.ok(admin);
      const other = await gw.store.createUser({
        email: 'pc07-other@local',
        passwordHash: await hashPassword('Other-Pass-2026!'),
        role: 'user',
      });
      const otherToken = (await gw.store.createSession(other.id, 86_400_000)).token;

      const mixedMe = await fetch(gw.base + '/api/v1/auth/me', {
        headers: { cookie: adminCookie, authorization: `Bearer ${otherToken}` },
      });
      assert.equal(mixedMe.status, 200);
      const mixedJson = await mixedMe.json();
      assert.equal(mixedJson.data.authenticated, true);
      assert.equal(mixedJson.data.user.id, other.id);

      const invalidBearer = await fetch(gw.base + '/api/v1/networks', {
        headers: { cookie: adminCookie, authorization: `Bearer ${'0'.repeat(64)}` },
      });
      assert.equal(invalidBearer.status, 401);
      assert.equal((await invalidBearer.json()).error.code, 'UNAUTHENTICATED');

      const adminBearer = (await gw.store.createSession(admin.id, 86_400_000)).token;
      const secondAdminCookie = `zr_gw_session=${(await gw.store.createSession(admin.id, 86_400_000)).token}`;
      const masterKey = loadOrCreateMasterKey(dataDir);
      const code = '123456';
      await gw.store.issueEmailOtp({
        email: 'pc07-admin@local',
        purpose: 'reset_password',
        codeHash: hashOtpCode(masterKey, 'reset_password', 'pc07-admin@local', code),
        ttlMs: 600_000,
        cooldownMs: 60_000,
      });
      const resetRes = await fetch(gw.base + '/api/v1/auth/reset-password', {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: gw.base },
        body: JSON.stringify({ email: 'pc07-admin@local', otpCode: code, newPassword: 'Copper!River-742' }),
      });
      assert.equal(resetRes.status, 200);
      assert.equal(resetRes.headers.getSetCookie().length, 0);
      for (const cookie of [adminCookie, secondAdminCookie]) {
        const me = await fetch(gw.base + '/api/v1/auth/me', { headers: { cookie } });
        assert.equal((await me.json()).data.authenticated, false);
      }
      const bearerMe = await fetch(gw.base + '/api/v1/auth/me', { headers: { authorization: `Bearer ${adminBearer}` } });
      assert.equal((await bearerMe.json()).data.authenticated, false);
      const oldLogin = await fetch(gw.base + '/api/v1/auth/login', {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: gw.base },
        body: JSON.stringify({ email: 'pc07-admin@local', password: 'pc07-admin-pass' }),
      });
      assert.equal(oldLogin.status, 401);
    } finally {
      await gw.close();
    }
  });

  test('connect 初始化失败：连接池归还、原始错误原样抛出（受控正常存储失败，隔离子进程）', { timeout: 30_000 }, async () => {
    const outcome = await runTestChild('init-fail', ownedSchema, 20_000);
    assert.equal(outcome.spawnError, undefined, `子进程启动失败: ${outcome.spawnError}`);
    assert.equal(outcome.code, 0, `init-fail 子进程应正常结束（exit=${outcome.code}，stderr=${outcome.stderr.slice(0, 300)}）`);
    const summary = JSON.parse(outcome.stdout.trim().split('\n').pop());
    assert.equal(summary.rejected, true, 'connect 必须拒绝');
    assert.match(summary.errorMessage, /exist/i, `原始错误必须保留: ${summary.errorMessage}`);
    assert.equal(summary.leaked, 0, `初始化失败后连接池必须归还，泄漏 ${summary.leaked} 条服务端会话`);
  });
});

// 契约：authorized/paused/mismatch 占席，pending/revoked 不占席；只有不占席 → 占席才新增
// 一席并查空余，缩容超额存量在占席状态之间放行。与 store.test.mjs（SQLite）覆盖同一状态
// 矩阵，另有界并发批次（8 并发以内）证明不超配、不死锁（statement_timeout 兜底）。
(hasPg ? describe : describe.skip)('PC-10 统一席位规则：真实 PG 状态矩阵与有限并发', () => {
  const masterKey = Buffer.alloc(32, 0xcd);
  const enc = (s) => encryptSecret(s, masterKey);

  let rawUrl;
  let ownedSchema = null;
  let store;
  let adminId;

  async function join10(net, nodeId, { matched = true, pub } = {}) {
    return store.upsertMemberJoinAttempt({
      verifiedJoinKeyEnc: net.joinKeyEnc,
      networkId: net.id,
      nodeId,
      name: `node-${nodeId}`,
      publicKeyHex: pub ?? nodeId + 'a'.repeat(56),
      joinKeyMatched: matched,
    });
  }

  async function memberInState10(net, nodeId, wanted) {
    if (wanted === 'pending') return join10(net, nodeId, { matched: false });
    if (wanted === 'authorized') return join10(net, nodeId, { matched: true });
    if (wanted === 'paused') {
      await join10(net, nodeId, { matched: true });
      return store.transitionMemberStatus(net.id, nodeId, 'pause');
    }
    if (wanted === 'mismatch') {
      await join10(net, nodeId, { matched: true });
      return join10(net, nodeId, { pub: nodeId + 'c'.repeat(56), matched: true });
    }
    throw new Error(`unknown state ${wanted}`);
  }

  function limitReached(err) {
    assert.ok(err instanceof StoreError, `expected StoreError, got ${err?.constructor?.name}: ${err?.message}`);
    assert.equal(err.code, 'limit-reached');
    return true;
  }

  before(async () => {
    rawUrl = readRawDatabaseUrl();
    ownedSchema = await createOwnedSchema(rawUrl);
    store = await PgStore.connect(databaseUrlFor(ownedSchema, 'zr_pc10_seat'));
    await store.ensureBootstrapAdmin({ email: 'pc10-admin@local', password: 'pc10-admin-pass' });
    adminId = (await store.findUserByEmail('pc10-admin@local')).id;
  });

  after(async () => {
    const problems = [];
    if (store !== undefined) {
      try {
        await bounded('pc10 store.close', TEARDOWN_STEP_MS, store.close());
      } catch (error) {
        problems.push(`close: ${error.message}`);
      }
    }
    if (ownedSchema !== null) {
      try {
        await bounded('drop PC-10 主 schema', TEARDOWN_STEP_MS, dropOwnedSchema(rawUrl, ownedSchema));
      } catch (error) {
        problems.push(`drop schema: ${error.message}`);
      }
    }
    if (problems.length > 0) {
      throw new Error(`PC-10 收尾失败: ${problems.join('; ')}`);
    }
  });

  test('准入与 approve 同口径：满网（authorized+mismatch）拒绝一切新增占席，释放席位后空位可批', { timeout: 30_000 }, async () => {
    const net = await store.createNetwork({ ownerId: adminId, name: 'pc10-caliber', admissionMode: 'both', joinKeyEnc: enc('pc10-k1'), maxPeers: 2 });
    await memberInState10(net, '10aaaaaa', 'authorized');
    await memberInState10(net, '20aaaaaa', 'mismatch');
    await assert.rejects(join10(net, '30aaaaaa', { matched: true }), limitReached);
    await memberInState10(net, '40aaaaaa', 'pending');
    await assert.rejects(join10(net, '40aaaaaa', { pub: '40aaaaaa' + 'b'.repeat(56), matched: true }), limitReached);
    const p = (await store.listMembers(net.id)).find((m) => m.nodeId === '40aaaaaa');
    assert.equal(p.status, 'pending');
    assert.equal(p.candidatePublicKeyHex, null);
    await assert.rejects(store.transitionMemberStatus(net.id, '40aaaaaa', 'approve'), limitReached);
    await store.transitionMemberStatus(net.id, '20aaaaaa', 'reject');
    const approved = await store.transitionMemberStatus(net.id, '40aaaaaa', 'approve');
    assert.equal(approved.status, 'authorized');
  });

  test('占席→占席保持原席位：满网 repin/resume/幂等动作放行，非法 repin 仍拒绝', { timeout: 30_000 }, async () => {
    const net = await store.createNetwork({ ownerId: adminId, name: 'pc10-keep-seat', admissionMode: 'both', joinKeyEnc: enc('pc10-k2'), maxPeers: 2 });
    await memberInState10(net, '11aaaaaa', 'authorized');
    await memberInState10(net, '12aaaaaa', 'paused');
    const swapped = await join10(net, '11aaaaaa', { pub: '11aaaaaa' + 'd'.repeat(56), matched: true });
    assert.equal(swapped.status, 'mismatch');
    const repinned = await store.transitionMemberStatus(net.id, '11aaaaaa', 'repin');
    assert.equal(repinned.status, 'authorized');
    assert.equal(repinned.publicKeyHex, '11aaaaaa' + 'd'.repeat(56));
    assert.equal((await store.transitionMemberStatus(net.id, '12aaaaaa', 'resume')).status, 'authorized');
    assert.equal((await store.transitionMemberStatus(net.id, '11aaaaaa', 'approve')).status, 'authorized');
    assert.equal((await store.transitionMemberStatus(net.id, '12aaaaaa', 'pause')).status, 'paused');
    await assert.rejects(
      store.transitionMemberStatus(net.id, '11aaaaaa', 'repin'),
      (err) => err instanceof StoreError && err.code === 'invalid-transition',
    );
  });

  test('缩容超额存量：resume/repin 放行，新增占席仍拒绝（不断言总数小于新上限）', { timeout: 30_000 }, async () => {
    const net = await store.createNetwork({ ownerId: adminId, name: 'pc10-shrink', admissionMode: 'both', joinKeyEnc: enc('pc10-k3'), maxPeers: 3 });
    await memberInState10(net, '21aaaaaa', 'authorized');
    await memberInState10(net, '22aaaaaa', 'paused');
    await memberInState10(net, '23aaaaaa', 'mismatch');
    await store.updateNetwork(net.id, { maxPeers: 1 });
    assert.equal((await store.transitionMemberStatus(net.id, '22aaaaaa', 'resume')).status, 'authorized');
    const repinned = await store.transitionMemberStatus(net.id, '23aaaaaa', 'repin');
    assert.equal(repinned.status, 'authorized');
    await memberInState10(net, '24aaaaaa', 'pending');
    await assert.rejects(store.transitionMemberStatus(net.id, '24aaaaaa', 'approve'), limitReached);
    const statuses = (await store.listMembers(net.id)).map((m) => m.status);
    assert.equal(statuses.filter((s) => s === 'authorized').length, 3);
  });

  test('有限并发批次：6 并发 approve 恰好 2 authorized/4 limit-reached；8 并发准入恰好 2 authorized，无死锁', { timeout: 30_000 }, async () => {
    const approveNet = await store.createNetwork({ ownerId: adminId, name: 'pc10-conc-approve', admissionMode: 'manual', joinKeyEnc: enc('pc10-k4'), maxPeers: 2 });
    const approveIds = ['31aaaaaa', '32aaaaaa', '33aaaaaa', '34aaaaaa', '35aaaaaa', '36aaaaaa'];
    for (const id of approveIds) {
      await memberInState10(approveNet, id, 'pending');
    }
    const approveResults = await Promise.allSettled(
      approveIds.map((id) => store.transitionMemberStatus(approveNet.id, id, 'approve')),
    );
    const approved = approveResults.filter((r) => r.status === 'fulfilled');
    const limitRejected = approveResults.filter(
      (r) => r.status === 'rejected' && r.reason instanceof StoreError && r.reason.code === 'limit-reached',
    );
    const otherErrors = approveResults.filter((r) => r.status === 'rejected' && !limitRejected.includes(r));
    assert.equal(
      otherErrors.length,
      0,
      `并发批次只允许成功或 limit-reached：${otherErrors.map((r) => String(r.reason)).join('; ')}`,
    );
    assert.equal(approved.length, 2, '并发审批不得超配（恰好 2 席成功）');
    assert.equal(limitRejected.length, 4);
    const approveStatuses = (await store.listMembers(approveNet.id)).map((m) => m.status);
    assert.equal(approveStatuses.filter((s) => s === 'authorized').length, 2);

    const joinNet = await store.createNetwork({ ownerId: adminId, name: 'pc10-conc-join', admissionMode: 'key', joinKeyEnc: enc('pc10-k5'), maxPeers: 2 });
    const joinIds = ['41aaaaaa', '42aaaaaa', '43aaaaaa', '44aaaaaa', '45aaaaaa', '46aaaaaa', '47aaaaaa', '48aaaaaa'];
    const joinResults = await Promise.allSettled(joinIds.map((id) => join10(joinNet, id, { matched: true })));
    const joined = joinResults.filter((r) => r.status === 'fulfilled' && r.value.status === 'authorized');
    const joinRejected = joinResults.filter(
      (r) => r.status === 'rejected' && r.reason instanceof StoreError && r.reason.code === 'limit-reached',
    );
    const joinOtherErrors = joinResults.filter((r) => r.status === 'rejected' && !joinRejected.includes(r));
    assert.equal(joinOtherErrors.length, 0, `并发准入只允许成功或 limit-reached：${joinOtherErrors.map((r) => String(r.reason)).join('; ')}`);
    assert.equal(joined.length, 2, '并发准入不得超配（恰好 2 席成功）');
    assert.equal(joinRejected.length, 6);
    const joinStatuses = (await store.listMembers(joinNet.id)).map((m) => m.status);
    assert.equal(joinStatuses.filter((s) => s === 'authorized').length, 2);
  });
});

// 契约（PC-19 第一片）：一次 flushMemberTelemetry 的整批 UPDATE 在同一事务 client
// 里全成或全败——中途普通 SQL 失败（第二条触发 nat_type CHECK 违反）必须回滚
// 已执行的前序语句；恢复后重试同一批不重复计数。只验证正常明确失败的回滚边界，
// 不宣称任意断电/COMMIT 结果不明场景下的 exactly-once。
(hasPg ? describe : describe.skip)('PC-19 第一片：遥测批次单事务（真实 PG，ZR_TEST_PG_URL_FILE 未设置时 skip）', () => {
  const SCHEMA_PREFIX_PC19 = 'zr_pc19_test_';
  const masterKey = Buffer.alloc(32, 0x19);
  const enc = (s) => encryptSecret(s, masterKey);

  let rawUrl;
  let ownedSchema = null;
  let store;
  let adminId;
  let net;

  /** 本轮前缀内的 schema 管理只认本轮变量记录的名字（与 PC-06 同款守卫） */
  function dropOwnedSchemaPc19(schema) {
    if (typeof schema !== 'string' || !schema.startsWith(SCHEMA_PREFIX_PC19)) {
      throw new Error(`refusing to drop schema not owned by this run: ${String(schema)}`);
    }
    return withRootClient(rawUrl, (c) => c.query(`DROP SCHEMA "${schema}" CASCADE`));
  }

  before(async () => {
    rawUrl = readRawDatabaseUrl();
    const name = SCHEMA_PREFIX_PC19 + randomBytes(6).toString('hex');
    await withRootClient(rawUrl, (c) => c.query(`CREATE SCHEMA "${name}"`));
    ownedSchema = name;
    store = await PgStore.connect(databaseUrlFor(ownedSchema, 'zr_pc19_test_main'));
    await store.ensureBootstrapAdmin({ email: 'pc19-admin@local', password: 'pc19-admin-pass' });
    adminId = (await store.findUserByEmail('pc19-admin@local')).id;
    net = await store.createNetwork({
      ownerId: adminId,
      name: 'pc19-telemetry',
      admissionMode: 'key',
      joinKeyEnc: enc('pc19-k1'),
      maxPeers: 4,
    });
    for (const nodeId of ['51aaaaaa', '52aaaaaa']) {
      const joined = await store.upsertMemberJoinAttempt({
        verifiedJoinKeyEnc: net.joinKeyEnc,
        networkId: net.id,
        nodeId,
        name: `node-${nodeId}`,
        publicKeyHex: nodeId + 'a'.repeat(56),
        joinKeyMatched: true,
      });
      assert.equal(joined.status, 'authorized');
    }
  });

  after(async () => {
    const problems = [];
    if (store !== undefined) {
      try {
        await bounded('pc19 store.close', TEARDOWN_STEP_MS, store.close());
      } catch (error) {
        problems.push(`close: ${error.message}`);
      }
    }
    if (ownedSchema !== null) {
      try {
        await bounded('drop PC-19 主 schema', TEARDOWN_STEP_MS, dropOwnedSchemaPc19(ownedSchema));
      } catch (error) {
        problems.push(`drop schema: ${error.message}`);
      }
    }
    if (problems.length > 0) {
      throw new Error(`PC-19 收尾失败: ${problems.join('; ')}`);
    }
  });

  test('单批两成员同一事务全成：字节累加与 NAT/lastIp/lastSeen 合并落库', { timeout: 30_000 }, async () => {
    await store.flushMemberTelemetry([
      {
        networkId: net.id,
        nodeId: '51aaaaaa',
        relayBytesDelta: 100,
        lastIp: '10.1.1.1',
        natType: 'cone',
        lastSeenAt: new Date().toISOString(),
      },
      { networkId: net.id, nodeId: '52aaaaaa', relayBytesDelta: 200 },
    ]);
    const rows = await store.listMembers(net.id);
    const a = rows.find((m) => m.nodeId === '51aaaaaa');
    const b = rows.find((m) => m.nodeId === '52aaaaaa');
    assert.equal(a.cumulativeRelayBytes, 100);
    assert.equal(a.natType, 'cone');
    assert.equal(a.lastIp, '10.1.1.1');
    assert.ok(a.lastSeenAt !== null, 'lastSeenAt 随批次落库');
    assert.equal(b.cumulativeRelayBytes, 200);
    assert.equal(b.natType, 'unknown', '未带 NAT 的行保持原值');
  });

  test('单批第二条普通 SQL 失败（CHECK 违反）→ 整批回滚，恢复后重试不重复计数', { timeout: 30_000 }, async () => {
    const before = await store.listMembers(net.id);
    const a0 = before.find((m) => m.nodeId === '51aaaaaa').cumulativeRelayBytes;
    const b0 = before.find((m) => m.nodeId === '52aaaaaa').cumulativeRelayBytes;

    await assert.rejects(
      store.flushMemberTelemetry([
        { networkId: net.id, nodeId: '51aaaaaa', relayBytesDelta: 50 },
        { networkId: net.id, nodeId: '52aaaaaa', relayBytesDelta: 7, natType: 'bogus' },
      ]),
      (err) => {
        assert.equal(err.code, '23514', 'NAT CHECK 失败应为 PostgreSQL check_violation (23514)');
        return true;
      },
    );
    const afterFail = await store.listMembers(net.id);
    assert.equal(
      afterFail.find((m) => m.nodeId === '51aaaaaa').cumulativeRelayBytes,
      a0,
      '第一条已执行的写入必须随事务回滚（不得残留 +50）',
    );
    assert.equal(afterFail.find((m) => m.nodeId === '52aaaaaa').cumulativeRelayBytes, b0);

    await store.flushMemberTelemetry([
      { networkId: net.id, nodeId: '51aaaaaa', relayBytesDelta: 50 },
      { networkId: net.id, nodeId: '52aaaaaa', relayBytesDelta: 7 },
    ]);
    const afterRetry = await store.listMembers(net.id);
    assert.equal(afterRetry.find((m) => m.nodeId === '51aaaaaa').cumulativeRelayBytes, a0 + 50);
    assert.equal(afterRetry.find((m) => m.nodeId === '52aaaaaa').cumulativeRelayBytes, b0 + 7);
  });

  test('批量遥测：重复成员合并、COALESCE 保留空值、跨月/多网络月度累计、缺失网络与已单独结算增量', { timeout: 30_000 }, async () => {
    const net2 = await store.createNetwork({
      ownerId: adminId,
      name: 'pc19-telemetry-2',
      admissionMode: 'key',
      joinKeyEnc: enc('pc19-k2'),
      maxPeers: 4,
    });
    const joined2 = await store.upsertMemberJoinAttempt({
      verifiedJoinKeyEnc: net2.joinKeyEnc,
      networkId: net2.id,
      nodeId: '53aaaaaa',
      name: 'node-53aaaaaa',
      publicKeyHex: '53aaaaaa' + 'a'.repeat(56),
      joinKeyMatched: true,
    });
    assert.equal(joined2.status, 'authorized');

    const beforeRows = await store.listMembers(net.id);
    const aBefore = beforeRows.find((m) => m.nodeId === '51aaaaaa');
    const bBefore = beforeRows.find((m) => m.nodeId === '52aaaaaa');
    const usageOctBefore = await store.getMonthlyRelayUsage(adminId, '2026-10');
    const usageNovBefore = await store.getMonthlyRelayUsage(adminId, '2026-11');

    await store.flushMemberTelemetry([
      // Duplicate (net.id, 51aaaaaa) across two months + null fields on second entry
      {
        networkId: net.id,
        nodeId: '51aaaaaa',
        relayBytesDelta: 100,
        lastIp: '10.9.9.1',
        natType: 'symmetric',
        lastSeenAt: '2026-10-05T00:00:00.000Z',
      },
      {
        networkId: net.id,
        nodeId: '51aaaaaa',
        relayBytesDelta: 200,
        lastIp: null,
        natType: null,
        lastSeenAt: '2026-11-01T12:00:00.000Z',
      },
      // Separately settled positive delta: updates member cumulative_relay_bytes, not monthly_relay_usage
      {
        networkId: net.id,
        nodeId: '51aaaaaa',
        relayBytesDelta: 75,
        relayBytesSettledSeparately: true,
      },
      // Zero delta: updates member cumulative_relay_bytes, does not affect monthly_relay_usage
      {
        networkId: net.id,
        nodeId: '52aaaaaa',
        relayBytesDelta: 0,
        lastSeenAt: '2026-09-01T00:00:00.000Z',
      },
      // Second network owned by same admin in 2026-10
      {
        networkId: net2.id,
        nodeId: '53aaaaaa',
        relayBytesDelta: 150,
        lastIp: '10.9.9.3',
        natType: 'public',
        lastSeenAt: '2026-10-20T00:00:00.000Z',
      },
      // Missing network row: silently ignored
      {
        networkId: 'missing-network-id',
        nodeId: '99aaaaaa',
        relayBytesDelta: 999,
        lastSeenAt: '2026-10-20T00:00:00.000Z',
      },
    ]);

    const afterRows = await store.listMembers(net.id);
    const aAfter = afterRows.find((m) => m.nodeId === '51aaaaaa');
    const bAfter = afterRows.find((m) => m.nodeId === '52aaaaaa');
    const net2Rows = await store.listMembers(net2.id);
    const cAfter = net2Rows.find((m) => m.nodeId === '53aaaaaa');

    assert.equal(aAfter.cumulativeRelayBytes, aBefore.cumulativeRelayBytes + 375);
    assert.equal(aAfter.lastIp, '10.9.9.1', 'null lastIp on later duplicate preserves earlier non-null value');
    assert.equal(aAfter.natType, 'symmetric', 'null natType on later duplicate preserves earlier non-null value');
    assert.equal(aAfter.lastSeenAt, '2026-11-01T12:00:00.000Z');

    assert.equal(bAfter.cumulativeRelayBytes, bBefore.cumulativeRelayBytes);
    assert.equal(bAfter.natType, bBefore.natType);

    assert.equal(cAfter.cumulativeRelayBytes, 150);
    assert.equal(cAfter.lastIp, '10.9.9.3');
    assert.equal(cAfter.natType, 'public');

    assert.equal(await store.getMonthlyRelayUsage(adminId, '2026-10'), usageOctBefore + 250);
    assert.equal(await store.getMonthlyRelayUsage(adminId, '2026-11'), usageNovBefore + 200);
    assert.equal(await store.getMonthlyRelayUsage(adminId, '2026-09'), 0);
  });

  test('批量遥测：负数与非安全整数 relayBytesDelta 抛 RangeError 且零写入', { timeout: 30_000 }, async () => {
    const beforeRows = await store.listMembers(net.id);
    const a0 = beforeRows.find((m) => m.nodeId === '51aaaaaa').cumulativeRelayBytes;
    const b0 = beforeRows.find((m) => m.nodeId === '52aaaaaa').cumulativeRelayBytes;
    const usageBefore = await store.getMonthlyRelayUsage(adminId, '2026-07');

    for (const badDelta of [1.9, 0.75, -1, -10, Number.MAX_SAFE_INTEGER + 1]) {
      await assert.rejects(
        store.flushMemberTelemetry([
          { networkId: net.id, nodeId: '51aaaaaa', relayBytesDelta: badDelta, lastSeenAt: '2026-07-05T00:00:00.000Z' },
          { networkId: net.id, nodeId: '52aaaaaa', relayBytesDelta: 13, lastSeenAt: '2026-07-05T00:00:00.000Z' },
        ]),
        (error) => error instanceof RangeError,
      );
    }

    const afterFail = await store.listMembers(net.id);
    assert.equal(afterFail.find((m) => m.nodeId === '51aaaaaa').cumulativeRelayBytes, a0);
    assert.equal(afterFail.find((m) => m.nodeId === '52aaaaaa').cumulativeRelayBytes, b0);
    assert.equal(await store.getMonthlyRelayUsage(adminId, '2026-07'), usageBefore);
  });

  test('批量遥测：安全整数相加超过 MAX_SAFE_INTEGER 经 BigInt 精确累加', { timeout: 30_000 }, async () => {
    const bigOwner = await store.createUser({ email: 'pc19-bigint@local', passwordHash: 'pw', role: 'user' });
    const bigNet = await store.createNetwork({
      ownerId: bigOwner.id,
      name: 'pc19-bigint',
      admissionMode: 'key',
      joinKeyEnc: enc('pc19-big-k'),
      maxPeers: 2,
    });
    const joinedBig = await store.upsertMemberJoinAttempt({
      verifiedJoinKeyEnc: bigNet.joinKeyEnc,
      networkId: bigNet.id,
      nodeId: '54aaaaaa',
      name: 'node-54aaaaaa',
      publicKeyHex: '54aaaaaa' + 'a'.repeat(56),
      joinKeyMatched: true,
    });
    assert.equal(joinedBig.status, 'authorized');

    await store.flushMemberTelemetry([
      { networkId: bigNet.id, nodeId: '54aaaaaa', relayBytesDelta: 9007199254740991, lastSeenAt: '2026-05-15T00:00:00.000Z' },
      { networkId: bigNet.id, nodeId: '54aaaaaa', relayBytesDelta: 2, lastSeenAt: '2026-05-15T00:00:00.000Z' },
    ]);

    const memberRow = (await store.query(
      'SELECT cumulative_relay_bytes::text AS bytes FROM network_members WHERE network_id = $1 AND node_id = $2',
      [bigNet.id, '54aaaaaa'],
    )).rows[0];
    const usageRow = (await store.query(
      'SELECT relay_bytes::text AS bytes FROM monthly_relay_usage WHERE user_id = $1 AND year_month = $2',
      [bigOwner.id, '2026-05'],
    )).rows[0];
    assert.equal(String(memberRow.bytes), '9007199254740993');
    assert.equal(String(usageRow.bytes), '9007199254740993');
  });

  test('批量遥测：重复成员前项非法时间戳不被后续合法时间掩盖，整批拒绝且零写入', { timeout: 30_000 }, async () => {
    const beforeRows = await store.listMembers(net.id);
    const a0 = beforeRows.find((m) => m.nodeId === '51aaaaaa').cumulativeRelayBytes;
    const usageBefore = await store.getMonthlyRelayUsage(adminId, '2026-06');
    const invalidTimestamps = [
      '2026-02-29T12:00:00.000Z',
      '+002026-02-29T12:00:00.000Z',
      ' 2026-02-29 12:00:00+00:00',
      '2026-04-31T00:00:00.000Z',
      '2026-02-28T12:00:00Z ',
      '2026-02-28T24:00:00Z',
      '2026-02-28T12:60:00Z',
      '2026-03-01T00:30:00+16:00',
      '2026-03-01T00:30:00+15:60',
      '0000-05-10T12:00:00Z',
    ];

    for (const invalidAt of invalidTimestamps) {
      await assert.rejects(
        store.flushMemberTelemetry([
          { networkId: net.id, nodeId: '51aaaaaa', relayBytesDelta: 11, lastSeenAt: invalidAt },
          { networkId: net.id, nodeId: '51aaaaaa', relayBytesDelta: 12, lastSeenAt: '2026-06-15T00:00:00.000Z' },
        ]),
        (error) => error instanceof RangeError,
      );
    }

    const afterFail = await store.listMembers(net.id);
    assert.equal(afterFail.find((m) => m.nodeId === '51aaaaaa').cumulativeRelayBytes, a0);
    assert.equal(await store.getMonthlyRelayUsage(adminId, '2026-06'), usageBefore);
  });

  test('批量遥测：合法时区偏移按 UTC 归入正确月份', { timeout: 30_000 }, async () => {
    const usageFebBefore = await store.getMonthlyRelayUsage(adminId, '2026-02');
    const usageMarBefore = await store.getMonthlyRelayUsage(adminId, '2026-03');

    await store.flushMemberTelemetry([
      { networkId: net.id, nodeId: '51aaaaaa', relayBytesDelta: 21, lastSeenAt: '2026-03-01T00:30:00+02:00' },
      { networkId: net.id, nodeId: '51aaaaaa', relayBytesDelta: 22, lastSeenAt: '2026-02-28T23:30:00-02:00' },
    ]);

    assert.equal(await store.getMonthlyRelayUsage(adminId, '2026-02'), usageFebBefore + 21);
    assert.equal(await store.getMonthlyRelayUsage(adminId, '2026-03'), usageMarBefore + 22);
  });

  test('批量遥测：同成员前序重复项含非法 natType 不被后续合法项掩盖，整批回滚', { timeout: 30_000 }, async () => {
    const beforeRows = await store.listMembers(net.id);
    const a0 = beforeRows.find((m) => m.nodeId === '51aaaaaa').cumulativeRelayBytes;
    const usageBefore = await store.getMonthlyRelayUsage(adminId, '2026-12');

    await assert.rejects(
      store.flushMemberTelemetry([
        { networkId: net.id, nodeId: '51aaaaaa', relayBytesDelta: 30, natType: 'bogus', lastSeenAt: '2026-12-01T00:00:00.000Z' },
        { networkId: net.id, nodeId: '51aaaaaa', relayBytesDelta: 40, natType: 'cone', lastSeenAt: '2026-12-01T00:00:00.000Z' },
      ]),
    );

    const afterFail = await store.listMembers(net.id);
    assert.equal(afterFail.find((m) => m.nodeId === '51aaaaaa').cumulativeRelayBytes, a0);
    assert.equal(await store.getMonthlyRelayUsage(adminId, '2026-12'), usageBefore);
  });

  test('批量遥测：同成员先传非法 lastSeenAt 后传合法时间，整批失败且两表零写入', { timeout: 30_000 }, async () => {
    const beforeRows = await store.listMembers(net.id);
    const a0 = beforeRows.find((m) => m.nodeId === '51aaaaaa').cumulativeRelayBytes;
    const b0 = beforeRows.find((m) => m.nodeId === '52aaaaaa').cumulativeRelayBytes;
    const usageBefore = await store.getMonthlyRelayUsage(adminId, '2026-08');

    await assert.rejects(
      store.flushMemberTelemetry([
        { networkId: net.id, nodeId: '51aaaaaa', relayBytesDelta: 31, lastSeenAt: 'bad-date' },
        { networkId: net.id, nodeId: '51aaaaaa', relayBytesDelta: 41, lastSeenAt: '2026-08-15T00:00:00.000Z' },
        { networkId: net.id, nodeId: '52aaaaaa', relayBytesDelta: 13, lastSeenAt: '2026-08-15T00:00:00.000Z' },
      ]),
    );

    const afterFail = await store.listMembers(net.id);
    assert.equal(afterFail.find((m) => m.nodeId === '51aaaaaa').cumulativeRelayBytes, a0, '成员表不得写入任何增量');
    assert.equal(afterFail.find((m) => m.nodeId === '52aaaaaa').cumulativeRelayBytes, b0, '同批其他成员也不得写入');
    assert.equal(await store.getMonthlyRelayUsage(adminId, '2026-08'), usageBefore, '月度表不得写入异常月份或增量');
  });

  test('批量遥测：多并发重叠批次反序提交同一成员子集，零死锁且最终字节精确累加', { timeout: 30_000 }, async () => {
    const beforeRows = await store.listMembers(net.id);
    const a0 = beforeRows.find((m) => m.nodeId === '51aaaaaa').cumulativeRelayBytes;
    const b0 = beforeRows.find((m) => m.nodeId === '52aaaaaa').cumulativeRelayBytes;
    const usageBefore = await store.getMonthlyRelayUsage(adminId, '2027-04');
    const batchCount = 12;
    const deltasA = [];
    const deltasB = [];
    const batches = [];
    for (let i = 0; i < batchCount; i++) {
      const deltaA = 100 + i;
      const deltaB = 200 + i;
      deltasA.push(deltaA);
      deltasB.push(deltaB);
      const entries = [
        { networkId: net.id, nodeId: '51aaaaaa', relayBytesDelta: deltaA, lastSeenAt: '2027-04-10T00:00:00.000Z' },
        { networkId: net.id, nodeId: '52aaaaaa', relayBytesDelta: deltaB, lastSeenAt: '2027-04-10T00:00:00.000Z' },
      ];
      batches.push(i % 2 === 0 ? entries : entries.reverse());
    }

    const results = await Promise.allSettled(batches.map((entries) => store.flushMemberTelemetry(entries)));
    const rejected = results.filter((r) => r.status === 'rejected');
    assert.equal(
      rejected.length,
      0,
      `并发重叠批次不得出现死锁或其他失败：${rejected.map((r) => String(r.reason)).join('; ')}`,
    );

    const afterRows = await store.listMembers(net.id);
    assert.equal(
      afterRows.find((m) => m.nodeId === '51aaaaaa').cumulativeRelayBytes,
      a0 + deltasA.reduce((sum, delta) => sum + delta, 0),
    );
    assert.equal(
      afterRows.find((m) => m.nodeId === '52aaaaaa').cumulativeRelayBytes,
      b0 + deltasB.reduce((sum, delta) => sum + delta, 0),
    );
    assert.equal(
      await store.getMonthlyRelayUsage(adminId, '2027-04'),
      usageBefore + deltasA.reduce((sum, delta) => sum + delta, 0) + deltasB.reduce((sum, delta) => sum + delta, 0),
      '月度累计必须精确等于各批正向增量之和',
    );
  });

  test('批量遥测：成员 UPDATE 成功但月度 UPSERT 失败，整批回滚后两表均保持原值', { timeout: 30_000 }, async () => {
    const beforeRows = await store.listMembers(net.id);
    const a0 = beforeRows.find((m) => m.nodeId === '51aaaaaa').cumulativeRelayBytes;
    const b0 = beforeRows.find((m) => m.nodeId === '52aaaaaa').cumulativeRelayBytes;
    const usageBefore = await store.getMonthlyRelayUsage(adminId, '2027-05');
    const fnName = `${ownedSchema}.pc19_fail_monthly_upsert`;
    try {
      await withRootClient(rawUrl, async (c) => {
        await c.query(
          `CREATE OR REPLACE FUNCTION ${fnName}() RETURNS trigger LANGUAGE plpgsql AS $$
           BEGIN
             RAISE EXCEPTION 'forced monthly upsert failure';
           END
           $$`,
        );
        await c.query(
          `CREATE TRIGGER pc19_fail_monthly_upsert_trigger
           BEFORE INSERT OR UPDATE ON ${ownedSchema}.monthly_relay_usage
           FOR EACH ROW EXECUTE FUNCTION ${fnName}()`,
        );
      });
      await assert.rejects(
        store.flushMemberTelemetry([
          { networkId: net.id, nodeId: '51aaaaaa', relayBytesDelta: 37, lastSeenAt: '2027-05-15T00:00:00.000Z' },
          { networkId: net.id, nodeId: '52aaaaaa', relayBytesDelta: 47, lastSeenAt: '2027-05-15T00:00:00.000Z' },
        ]),
        /forced monthly upsert failure/,
      );
    } finally {
      await withRootClient(rawUrl, async (c) => {
        await c.query(`DROP TRIGGER IF EXISTS pc19_fail_monthly_upsert_trigger ON ${ownedSchema}.monthly_relay_usage`);
        await c.query(`DROP FUNCTION IF EXISTS ${fnName}()`);
      });
    }

    const afterFail = await store.listMembers(net.id);
    assert.equal(afterFail.find((m) => m.nodeId === '51aaaaaa').cumulativeRelayBytes, a0, '第一条 SQL 已执行的成员更新必须回滚');
    assert.equal(afterFail.find((m) => m.nodeId === '52aaaaaa').cumulativeRelayBytes, b0, '同批其他成员更新必须回滚');
    assert.equal(await store.getMonthlyRelayUsage(adminId, '2027-05'), usageBefore, '月度表不得残留写入');
  });

  test('T3 PgStore autoUpdateEnabled 默认值与读写持久化', { timeout: 30_000 }, async () => {
    const ext = await store.getExtendedSettings();
    assert.equal(ext.autoUpdateEnabled, true);
    const updated = await store.updateExtendedSettings({ autoUpdateEnabled: false });
    assert.equal(updated.autoUpdateEnabled, false);
    assert.equal((await store.getExtendedSettings()).autoUpdateEnabled, false);
    await store.updateExtendedSettings({ autoUpdateEnabled: true });
    assert.equal((await store.getExtendedSettings()).autoUpdateEnabled, true);
  });

  test('PgStore batch aggregates: sumCumulativeRelayBytes, countNetworkMemberStats, countNetworksByOwner, listMonthlyRelayUsage', { timeout: 30_000 }, async () => {
    const emptyStats = await store.countNetworkMemberStats([]);
    assert.equal(emptyStats.size, 0);

    const sumBefore = await store.sumCumulativeRelayBytes();
    const ym = new Date().toISOString().slice(0, 7);
    const usageBefore = (await store.listMonthlyRelayUsage(ym)).get(net.ownerId) ?? 0;
    const delta = 1_234;
    await store.flushMemberTelemetry([
      { networkId: net.id, nodeId: '51aaaaaa', relayBytesDelta: delta, lastSeenAt: `${ym}-15T00:00:00.000Z` },
    ]);
    assert.equal((await store.sumCumulativeRelayBytes()) - sumBefore, delta);

    const ownerCounts = await store.countNetworksByOwner();
    assert.ok((ownerCounts.get(net.ownerId) ?? 0) >= 1);

    const groupCounts = await store.countUsersByGroup();
    assert.ok((groupCounts.get('grp_default') ?? 0) >= 1);
    assert.equal(await store.countUsersInGroup('grp_default'), groupCounts.get('grp_default'));
    assert.equal(await store.countUsersInGroup('grp_nonexistent_pg'), 0);

    const memberStats = await store.countNetworkMemberStats([net.id, 'non-existent-net']);
    assert.deepEqual(memberStats.get(net.id), { totalDevices: 2, pendingCount: 0 });
    assert.equal(memberStats.get('non-existent-net'), undefined);

    const usage = await store.listMonthlyRelayUsage(ym);
    assert.equal((usage.get(net.ownerId) ?? 0) - usageBefore, delta);
  });

  test('PgStore creates idx_users_group_id & idx_monthly_relay_usage_month_user, migrates legacy users, serializes concurrent startup, and EXPLAIN uses both indexes', { timeout: 30_000 }, async () => {
    // 1. Verify both indexes exist in the primary test schema and relay_bytes is excluded (preserving HOT updates)
    const indexDefs = await withRootClient(rawUrl, async (c) => {
      const { rows } = await c.query(
        'SELECT indexname, indexdef FROM pg_indexes WHERE schemaname = $1 AND indexname = ANY($2::text[])',
        [ownedSchema, ['idx_users_group_id', 'idx_monthly_relay_usage_month_user']],
      );
      return new Map(rows.map((r) => [r.indexname, String(r.indexdef)]));
    });
    assert.equal(indexDefs.has('idx_users_group_id'), true, 'idx_users_group_id must exist on users');
    assert.equal(
      indexDefs.has('idx_monthly_relay_usage_month_user'),
      true,
      'idx_monthly_relay_usage_month_user must exist on monthly_relay_usage',
    );
    assert.doesNotMatch(
      indexDefs.get('idx_monthly_relay_usage_month_user'),
      /\brelay_bytes\b/i,
      'idx_monthly_relay_usage_month_user must exclude relay_bytes to preserve HOT updates',
    );

    // 2. Verify PostgreSQL planner can use both indexes (with seqscan disabled in a local tx)
    const plans = await withRootClient(rawUrl, async (c) => {
      await c.query('BEGIN');
      try {
        await c.query(`SET LOCAL search_path TO ${ownedSchema}, public`);
        await c.query('SET LOCAL enable_seqscan = off');
        const explainText = async (sql, params = []) => {
          const { rows } = await c.query(`EXPLAIN ${sql}`, params);
          return rows.map((r) => r['QUERY PLAN']).join('\n');
        };
        const groupByPlan = await explainText('SELECT group_id, COUNT(*) AS count FROM users GROUP BY group_id');
        const singleGroupPlan = await explainText('SELECT COUNT(*) AS count FROM users WHERE group_id = $1', ['grp_default']);
        const monthlyPlan = await explainText(
          'SELECT user_id, relay_bytes FROM monthly_relay_usage WHERE year_month = $1',
          [new Date().toISOString().slice(0, 7)],
        );
        return { groupByPlan, singleGroupPlan, monthlyPlan };
      } finally {
        await c.query('ROLLBACK');
      }
    });
    assert.match(plans.groupByPlan, /idx_users_group_id/, `expected idx_users_group_id in GROUP BY plan:\n${plans.groupByPlan}`);
    assert.match(plans.singleGroupPlan, /idx_users_group_id/, `expected idx_users_group_id in single-group plan:\n${plans.singleGroupPlan}`);
    assert.match(
      plans.monthlyPlan,
      /idx_monthly_relay_usage_month_user/,
      `expected idx_monthly_relay_usage_month_user in monthly usage plan:\n${plans.monthlyPlan}`,
    );

    // 3. Verify legacy schema migration (users table without group_id column) and concurrent startup index creation
    const legacySchema = await createOwnedSchema(rawUrl);
    const appName = `zr_legacy_idx_${randomBytes(4).toString('hex')}`;
    let migratedStore;
    let raceStoreA;
    let raceStoreB;
    try {
      await withRootClient(rawUrl, async (c) => {
        await c.query(`
          CREATE TABLE ${legacySchema}.users (
            id TEXT PRIMARY KEY,
            email TEXT NOT NULL UNIQUE,
            password_hash TEXT NOT NULL,
            role TEXT NOT NULL CHECK (role IN ('admin','user')),
            active BOOLEAN NOT NULL DEFAULT TRUE,
            created_at TIMESTAMPTZ NOT NULL
          )
        `);
        await c.query(
          `INSERT INTO ${legacySchema}.users (id, email, password_hash, role, active, created_at)
           VALUES ('legacy-pg-1', 'legacy-pg@local', 'scrypt:aa:bb', 'user', TRUE, NOW())`,
        );
      });

      migratedStore = await PgStore.connect(databaseUrlFor(legacySchema, appName));
      assert.equal(await migratedStore.countUsersInGroup('grp_default'), 1);
      assert.equal((await migratedStore.countUsersByGroup()).get('grp_default'), 1);

      const legacyIndexes = await withRootClient(rawUrl, async (c) => {
        const { rows } = await c.query(
          'SELECT indexname FROM pg_indexes WHERE schemaname = $1 AND indexname = ANY($2::text[])',
          [legacySchema, ['idx_users_group_id', 'idx_monthly_relay_usage_month_user']],
        );
        return new Set(rows.map((r) => r.indexname));
      });
      assert.equal(legacyIndexes.has('idx_users_group_id'), true);
      assert.equal(legacyIndexes.has('idx_monthly_relay_usage_month_user'), true);

      // Drop both indexes and launch two concurrent PgStore.connect() instances to verify
      // advisory-locked DDL serializes cleanly without 23505 catalog unique violations.
      await withRootClient(rawUrl, async (c) => {
        await c.query(`DROP INDEX IF EXISTS "${legacySchema}".idx_users_group_id`);
        await c.query(`DROP INDEX IF EXISTS "${legacySchema}".idx_monthly_relay_usage_month_user`);
      });

      const settled = await Promise.allSettled([
        PgStore.connect(databaseUrlFor(legacySchema, `${appName}_race_a`)),
        PgStore.connect(databaseUrlFor(legacySchema, `${appName}_race_b`)),
      ]);
      if (settled[0].status === 'fulfilled') raceStoreA = settled[0].value;
      if (settled[1].status === 'fulfilled') raceStoreB = settled[1].value;
      const failures = settled
        .filter((r) => r.status === 'rejected')
        .map((r) => `${r.reason?.code ?? 'error'}: ${r.reason?.message ?? r.reason}`);
      assert.deepEqual(failures, [], 'concurrent PgStore.connect calls must serialize index creation without 23505');

      const afterRaceIndexes = await withRootClient(rawUrl, async (c) => {
        const { rows } = await c.query(
          'SELECT indexname FROM pg_indexes WHERE schemaname = $1 AND indexname = ANY($2::text[])',
          [legacySchema, ['idx_users_group_id', 'idx_monthly_relay_usage_month_user']],
        );
        return new Set(rows.map((r) => r.indexname));
      });
      assert.equal(afterRaceIndexes.has('idx_users_group_id'), true);
      assert.equal(afterRaceIndexes.has('idx_monthly_relay_usage_month_user'), true);
      assert.equal(await raceStoreA.countUsersInGroup('grp_default'), 1);
      assert.equal(await raceStoreB.countUsersInGroup('grp_default'), 1);
    } finally {
      if (raceStoreB !== undefined) {
        await bounded('raceStoreB.close', TEARDOWN_STEP_MS, raceStoreB.close());
      }
      if (raceStoreA !== undefined) {
        await bounded('raceStoreA.close', TEARDOWN_STEP_MS, raceStoreA.close());
      }
      if (migratedStore !== undefined) {
        await bounded('migratedStore.close', TEARDOWN_STEP_MS, migratedStore.close());
      }
      await bounded('drop legacy schema', TEARDOWN_STEP_MS, dropOwnedSchema(rawUrl, legacySchema));
    }
  });

  const ALLOWED_PG_MEMBER_RAW_COLUMNS = new Set([
    'name',
    'note',
    'pwa_subdomain',
    'candidate_public_key_hex',
    'device_role',
    'last_ip',
    'last_seen_at',
  ]);

  async function schemaExists(url, schema) {
    return withRootClient(url, async (c) => {
      const { rows } = await c.query(
        'SELECT 1 FROM information_schema.schemata WHERE schema_name = $1',
        [schema],
      );
      return rows.length > 0;
    });
  }

  async function createPgContractFixture(
    seed,
    { connectStore = (url, seedArg) => PgStore.connect(url, seedArg), onSchemaCreated } = {},
  ) {
    const schema = await createOwnedSchema(rawUrl);
    const appName = `zr_contract_${randomBytes(4).toString('hex')}`;
    let contractStore;
    try {
      onSchemaCreated?.(schema);
      contractStore = await connectStore(databaseUrlFor(schema, appName), seed);
    } catch (setupError) {
      try {
        await bounded('drop contract schema on setup failure', TEARDOWN_STEP_MS, dropOwnedSchema(rawUrl, schema));
      } catch (cleanupError) {
        throw new AggregateError(
          [setupError, cleanupError],
          `PG contract fixture setup failed (${setupError instanceof Error ? setupError.message : String(setupError)}) and schema ${schema} cleanup failed`,
        );
      }
      throw setupError;
    }
    return {
      store: contractStore,
      cleanup: async () => {
        try {
          await bounded('contractStore.close', TEARDOWN_STEP_MS, contractStore.close());
          const remaining = await countConnections(rawUrl, appName);
          assert.equal(remaining, 0, `expected all PG connections for ${appName} to close cleanly`);
        } finally {
          await bounded('drop contract schema', TEARDOWN_STEP_MS, dropOwnedSchema(rawUrl, schema));
        }
      },
      setRawMemberFields: async (networkId, nodeId, fields) => {
        const entries = Object.entries(fields);
        for (const [col] of entries) {
          assert.ok(ALLOWED_PG_MEMBER_RAW_COLUMNS.has(col), `unexpected member column: ${col}`);
        }
        const assignments = entries.map(([col], idx) => `${col} = $${idx + 1}`).join(', ');
        const params = entries.map(([, val]) => val);
        await withRootClient(rawUrl, async (c) => {
          await c.query(
            `UPDATE ${schema}.network_members SET ${assignments} WHERE network_id = $${params.length + 1} AND node_id = $${params.length + 2}`,
            [...params, networkId, nodeId],
          );
        });
      },
      assertTransactionCleanedUp: async () => {
        const stuck = await withRootClient(rawUrl, async (c) => {
          const { rows } = await c.query(
            "SELECT COUNT(*)::int AS n FROM pg_stat_activity WHERE application_name = $1 AND state LIKE 'idle in transaction%'",
            [appName],
          );
          return rows[0].n;
        });
        assert.equal(stuck, 0, `expected zero idle-in-transaction sessions for ${appName}, got ${stuck}`);
      },
    };
  }

  test('PgStore contract fixture drops owned schema and propagates original error when connect fails', async () => {
    const expectedError = new Error('simulated PgStore.connect failure');
    let createdSchema = null;
    await assert.rejects(
      createPgContractFixture(
        { maxNetworksPerUser: 5, defaultMaxPeers: 8 },
        {
          onSchemaCreated: (schema) => {
            createdSchema = schema;
          },
          connectStore: async () => {
            assert.ok(createdSchema && createdSchema.startsWith(SCHEMA_PREFIX));
            assert.equal(
              await schemaExists(rawUrl, createdSchema),
              true,
              `expected schema ${createdSchema} to exist before connect fails`,
            );
            throw expectedError;
          },
        },
      ),
      (err) => err === expectedError,
    );
    assert.ok(createdSchema && createdSchema.startsWith(SCHEMA_PREFIX));
    assert.equal(
      await schemaExists(rawUrl, createdSchema),
      false,
      `expected failed-setup schema ${createdSchema} to be dropped`,
    );
  });

  registerStoreContractSuite(
    'PgStore',
    (seed) => createPgContractFixture(seed),
  );
});
