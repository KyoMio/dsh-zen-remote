// PG-3 store 契约测试：config 解析、master-key 加密、GatewayStore（SQLite 全量 + Pg mock 契约子集）。
// 测试文件为 .mjs，直接 import 编译产物 ../dist/，避免 Node 22 的 .ts strip 差异。
import { describe, test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import ts from 'typescript';

import { resolveGatewayConfig } from '../dist/config.js';
import {
  deriveMasterKeyFromSecret,
  loadOrCreateMasterKey,
  encryptSecret,
  decryptSecret,
  hashPassword,
  verifyPassword,
  generatePassword,
} from '../dist/master-key.js';
import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import { SqliteStore } from '../dist/store/sqlite-store.js';
import { PgStore } from '../dist/store/pg-store.js';
import { deriveHostedRouteId } from '../dist/pwa-tunnel/domain.js';
import {
  DEFAULT_ADVANCED_TUNING,
  mergeAndValidateAdvancedTuning,
  parseStoredAdvancedTuning,
} from '../dist/store/advanced-tuning.js';
import {
  DEFAULT_GROUP_CODE,
  DEFAULT_GROUP_ID,
  DEFAULT_GROUP_NAME,
  buildSyntheticDefaultGroup,
  decideJoinAttempt,
  resolveEffectiveGroupFromMap,
  StoreError,
} from '../dist/store/types.js';
import { gatewayLeaveMessage, verifyGatewayLeaveSignature } from '../dist/peer-hub/peer-crypto.js';
import { TENANT_HASH } from './helpers/fixtures.mjs';
import { exerciseRelayLedger } from './helpers/relay-ledger.mjs';
import { registerStoreContractSuite } from './helpers/store-contract.mjs';

const HEX16 = /^[0-9a-f]{16}$/;
const HEX8 = /^[0-9a-f]{8}$/;
const IS_WIN = process.platform === 'win32';

test('SQLite relay ledger shares an owner budget, settles once, and isolates UTC months', async (t) => {
  const directory = tmpDir('relay-ledger');
  const file = path.join(directory, 'store.sqlite');
  const store = new SqliteStore({ path: file });
  t.after(async () => {
    await store.close();
    fs.rmSync(directory, { recursive: true, force: true });
  });
  await exerciseRelayLedger(store, (bootId) => store.db.prepare(`SELECT owner_id, network_id, day, year_month,
    outbound_bytes, inbound_bytes FROM relay_batch_directions WHERE boot_id = ?`).all(bootId), async (bootId, owner, network) => {
    store.db.prepare('UPDATE relay_batch_directions SET owner_id = ?, network_id = ? WHERE boot_id = ?').run(owner, network, bootId);
    await new SqliteStore({ path: file }).close();
  });
});

function tmpDir(label) {
  return fs.mkdtempSync(path.join(os.tmpdir(), `zr-gw-${label}-`));
}

function rejectsCode(promise, code) {
  return assert.rejects(promise, (err) => {
    assert.ok(err instanceof StoreError, `expected StoreError, got ${err?.constructor?.name}: ${err?.message}`);
    assert.equal(err.code, code);
    return true;
  });
}

test('invites enforce atomic caps, expiry, reconnects, pending admission and rotation', async (t) => {
  const now = Date.now();
  t.mock.timers.enable({ apis: ['Date'], now });
  const store = new SqliteStore();
  t.after(() => store.close());
  const owner = await store.createUser({ email: 'owner@example.com', role: 'admin', passwordHash: TENANT_HASH });
  const network = await store.createNetwork({ ownerId: owner.id, name: 'Invites', admissionMode: 'key', joinKeyEnc: 'encrypted', maxPeers: 64, inviteTtlHours: 1, inviteMaxUses: 2 });
  const join = async (nodeId, extra = {}) => store.upsertMemberJoinAttempt({ networkId: network.id, nodeId, publicKeyHex: `public-${nodeId}`, joinKeyMatched: true, verifiedJoinKeyEnc: (await store.getNetwork(network.id)).joinKeyEnc, ...extra });
  assert.equal(await join('bad', { joinKeyMatched: false }), null);
  const results = await Promise.allSettled(Array.from({ length: 8 }, (_, i) => join(`node-${i}`)));
  assert.equal(results.filter((r) => r.status === 'fulfilled').length, 2);
  for (const r of results.filter((r) => r.status === 'rejected')) assert.equal(r.reason.code, 'invite-expired');
  assert.equal((await store.getNetwork(network.id)).joinKeyUses, 2);
  t.mock.timers.tick(3600_000);
  await rejectsCode(join('expired'), 'invite-expired');
  assert.equal((await join('node-0', { isReconnect: true })).status, 'authorized');
  assert.equal((await join('node-0', { isReconnect: true, joinKeyMatched: false })).status, 'authorized');
  assert.equal((await store.getNetwork(network.id)).joinKeyUses, 2);
  await store.updateNetwork(network.id, { admissionMode: 'both' });
  assert.equal((await join('pending')).status, 'pending');
  await store.transitionMemberStatus(network.id, 'pending', 'approve');
  assert.equal((await store.getNetwork(network.id)).joinKeyUses, 2);
  await store.rotateNetworkJoinKey(network.id, 'new-encrypted', { inviteTtlHours: 2, inviteMaxUses: 1 });
  const rotated = await store.getNetwork(network.id);
  assert.equal(rotated.joinKeyUses, 0);
  assert.equal(rotated.joinKeyMaxUses, 1);
  assert.equal(rotated.joinKeyExpiresAt, new Date(now + 3 * 3600_000).toISOString());
  assert.equal((await join('upgrade', { joinKeyMatched: false })).status, 'pending');
  assert.equal((await join('upgrade')).status, 'authorized');
  assert.equal((await store.getNetwork(network.id)).joinKeyUses, 1);
  await store.rotateNetworkJoinKey(network.id, 'default-encrypted');
  const defaults = await store.getNetwork(network.id);
  assert.equal(defaults.joinKeyUses, 0);
  assert.equal(defaults.joinKeyMaxUses, 10);
  assert.equal(defaults.joinKeyExpiresAt, new Date(now + 3600_000 + 30 * 60_000).toISOString());
  t.mock.timers.tick(30 * 60_000);
  await store.updateNetwork(network.id, { admissionMode: 'key' });
  await rejectsCode(join('time-expired'), 'invite-expired');
});

test('networks without invite key start inactive and still allow owner pairing admission', async () => {
  const store = new SqliteStore();
  try {
    const owner = await store.createUser({ email: 'no-invite@example.com', role: 'admin', passwordHash: TENANT_HASH });
    const other = await store.createUser({ email: 'other-owner@example.com', role: 'user', passwordHash: TENANT_HASH });
    const net = await store.createNetwork({ ownerId: owner.id, name: 'OnDemand', admissionMode: 'both', maxPeers: 4 });
    assert.equal(net.joinKeyEnc, '');
    assert.equal(net.joinKeyExpiresAt, null);
    assert.equal(net.joinKeyMaxUses, 0);
    assert.equal(net.joinKeyUses, 0);

    // 未生成邀请时，哪怕 joinKeyMatched=true / verifiedJoinKeyEnc='' 也不能免审入网
    const pending = await store.upsertMemberJoinAttempt({
      networkId: net.id,
      nodeId: '11223344',
      publicKeyHex: '11'.repeat(32),
      joinKeyMatched: true,
      verifiedJoinKeyEnc: '',
    });
    assert.equal(pending?.status, 'pending');

    // key 模式下无邀请不能凭口令入网
    await store.updateNetwork(net.id, { admissionMode: 'key' });
    assert.equal(
      await store.upsertMemberJoinAttempt({
        networkId: net.id,
        nodeId: '55667788',
        publicKeyHex: '55'.repeat(32),
        joinKeyMatched: true,
        verifiedJoinKeyEnc: '',
      }),
      null,
    );

    // 属主 pairingOwnerId 在未生成邀请时仍可直接授权；非属主被拒
    assert.equal(
      await store.upsertMemberJoinAttempt({
        networkId: net.id,
        nodeId: '99aabbcc',
        publicKeyHex: '99'.repeat(32),
        joinKeyMatched: false,
        pairingOwnerId: other.id,
      }),
      null,
    );
    const paired = await store.upsertMemberJoinAttempt({
      networkId: net.id,
      nodeId: '99aabbcc',
      publicKeyHex: '99'.repeat(32),
      joinKeyMatched: false,
      pairingOwnerId: owner.id,
    });
    assert.equal(paired?.status, 'authorized');
    assert.equal(paired?.deviceRole, 'owner');
    assert.equal((await store.getNetwork(net.id))?.joinKeyUses, 0);
  } finally {
    await store.close();
  }
});

test('rotating an invite invalidates an already verified admission without consuming the new quota', async (t) => {
  const store = new SqliteStore();
  t.after(() => store.close());
  const owner = await store.createUser({ email: 'rotate-race@example.com', role: 'admin', passwordHash: TENANT_HASH });
  const network = await store.createNetwork({ ownerId: owner.id, name: 'Rotation race', admissionMode: 'key', joinKeyEnc: 'old-invite', maxPeers: 8 });
  const verifiedAttempt = { networkId: network.id, nodeId: '1234abcd', publicKeyHex: 'ab'.repeat(32), joinKeyMatched: true, verifiedJoinKeyEnc: network.joinKeyEnc };
  await store.rotateNetworkJoinKey(network.id, 'new-invite', { inviteMaxUses: 1 });
  assert.equal(await store.upsertMemberJoinAttempt(verifiedAttempt), null);
  assert.deepEqual(await store.listMembers(network.id), []);
  assert.equal((await store.getNetwork(network.id)).joinKeyUses, 0);
  assert.equal(await store.upsertMemberJoinAttempt({ ...verifiedAttempt, verifiedJoinKeyEnc: undefined }), null);
  await store.updateNetwork(network.id, { admissionMode: 'both' });
  assert.equal((await store.upsertMemberJoinAttempt(verifiedAttempt)).status, 'pending');
  assert.equal((await store.upsertMemberJoinAttempt(verifiedAttempt)).status, 'pending');
  assert.equal((await store.getNetwork(network.id)).joinKeyUses, 0);
  assert.equal((await store.upsertMemberJoinAttempt({ ...verifiedAttempt, verifiedJoinKeyEnc: 'new-invite' })).status, 'authorized');
  assert.equal((await store.getNetwork(network.id)).joinKeyUses, 1);
  assert.equal((await store.upsertMemberJoinAttempt({ ...verifiedAttempt, isReconnect: true })).status, 'authorized');
  assert.equal((await store.getNetwork(network.id)).joinKeyUses, 1);
});

describe('resolveGatewayConfig', () => {
  test('默认值', () => {
    const cfg = resolveGatewayConfig({});
    assert.deepEqual(cfg, {
      port: 19393,
      udpAltPort: 19394,
      publicUrl: undefined,
      dataDir: './data',
      certDir: path.resolve('certs'),
      databaseUrl: undefined,
      adminUser: 'admin@local',
      adminPassword: undefined,
      allowSignup: false,
      defaultMaxPeers: 8,
      maxNetworksPerUser: 3,
      relayRateKbps: 4096,
      autoUpdateEnabled: true,
    });
  });

  test('env 覆盖与规范化', () => {
    const cfg = resolveGatewayConfig({
      ZR_GATEWAY_PORT: '20000',
      ZR_GATEWAY_UDP_ALT_PORT: '0',
      ZR_GATEWAY_PUBLIC_URL: 'https://gw.example.com/',
      ZR_GATEWAY_DATA_DIR: '/srv/gw-data',
      ZR_GATEWAY_CERT_DIR: '/certs',
      ZR_GATEWAY_DATABASE_URL: 'postgres://db.local:5432/zr',
      ZR_GATEWAY_ADMIN_USER: 'root@local',
      ZR_GATEWAY_ADMIN_PASSWORD: 's3cret',
      ZR_GATEWAY_ALLOW_SIGNUP: '1',
      ZR_GATEWAY_MAX_PEERS: '16',
      ZR_GATEWAY_MAX_NETWORKS_PER_USER: '10',
      ZR_GATEWAY_RELAY_RATE_KBPS: '8192',
    });
    assert.equal(cfg.port, 20000);
    assert.equal(cfg.udpAltPort, 0);
    assert.equal(cfg.publicUrl, 'https://gw.example.com');
    assert.equal(cfg.certDir, '/certs');
    assert.equal(cfg.databaseUrl, 'postgres://db.local:5432/zr');
    assert.equal(cfg.adminUser, 'root@local');
    assert.equal(cfg.adminPassword, 's3cret');
    assert.equal(cfg.allowSignup, true);
    assert.equal(cfg.defaultMaxPeers, 16);
    assert.equal(cfg.maxNetworksPerUser, 10);
    assert.equal(cfg.relayRateKbps, 8192);
  });

  test('udpAltPort 缺省跟随 port+1；显式值生效', () => {
    assert.equal(resolveGatewayConfig({ ZR_GATEWAY_PORT: '20001' }).udpAltPort, 20002);
    assert.equal(resolveGatewayConfig({ ZR_GATEWAY_PORT: '20001', ZR_GATEWAY_UDP_ALT_PORT: '20100' }).udpAltPort, 20100);
  });

  test('越界或非法值抛错', () => {
    const cases = [
      { ZR_GATEWAY_PORT: '0' },
      { ZR_GATEWAY_PORT: '65536' },
      { ZR_GATEWAY_PORT: 'abc' },
      { ZR_GATEWAY_UDP_ALT_PORT: '65536' },
      { ZR_GATEWAY_MAX_PEERS: '1' },
      { ZR_GATEWAY_MAX_PEERS: '65' },
      { ZR_GATEWAY_MAX_NETWORKS_PER_USER: '0' },
      { ZR_GATEWAY_MAX_NETWORKS_PER_USER: '51' },
      { ZR_GATEWAY_RELAY_RATE_KBPS: '63' },
      { ZR_GATEWAY_RELAY_RATE_KBPS: '1048577' },
    ];
    for (const env of cases) {
      assert.throws(() => resolveGatewayConfig(env), /ZR_GATEWAY_/);
    }
  });

  test('allowSignup 只认 true/1', () => {
    assert.equal(resolveGatewayConfig({ ZR_GATEWAY_ALLOW_SIGNUP: 'true' }).allowSignup, true);
    assert.equal(resolveGatewayConfig({ ZR_GATEWAY_ALLOW_SIGNUP: 'yes' }).allowSignup, false);
    assert.equal(resolveGatewayConfig({ ZR_GATEWAY_ALLOW_SIGNUP: '' }).allowSignup, false);
  });
});

describe('master-key', () => {
  test('ZR_GATEWAY_SECRET 经 HKDF 派生 32B，同 secret 同 key、异 secret 异 key', () => {
    const a1 = deriveMasterKeyFromSecret('alpha');
    const a2 = deriveMasterKeyFromSecret('alpha');
    const b = deriveMasterKeyFromSecret('beta');
    assert.equal(a1.length, 32);
    assert.deepEqual(a1, a2);
    assert.notDeepEqual(a1, b);
  });

  test('loadOrCreateMasterKey：secret 优先，其次文件（0600、重启可复读）', () => {
    const dir = tmpDir('key');
    try {
      const k1 = loadOrCreateMasterKey(dir, {});
      assert.equal(k1.length, 32);
      const keyPath = path.join(dir, 'master.key');
      if (!IS_WIN) assert.equal(fs.statSync(keyPath).mode & 0o777, 0o600);
      const k2 = loadOrCreateMasterKey(dir, {});
      assert.deepEqual(k1, k2);
      const viaEnv = loadOrCreateMasterKey(dir, { ZR_GATEWAY_SECRET: 'alpha' });
      assert.deepEqual(viaEnv, deriveMasterKeyFromSecret('alpha'));
      assert.notDeepEqual(viaEnv, k1);
      // 空 secret 视为未设置
      const empty = loadOrCreateMasterKey(dir, { ZR_GATEWAY_SECRET: '' });
      assert.deepEqual(empty, k1);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('master.key 损坏（长度不对）时拒绝启动而不是悄悄换钥匙', () => {
    const dir = tmpDir('key-corrupt');
    try {
      fs.writeFileSync(path.join(dir, 'master.key'), Buffer.alloc(8));
      assert.throws(() => loadOrCreateMasterKey(dir, {}), /master\.key/);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('encryptSecret/decryptSecret 往返与格式', () => {
    const key = deriveMasterKeyFromSecret('roundtrip');
    const enc = encryptSecret('join-pass-123', key);
    const parts = enc.split(':');
    assert.deepEqual(parts.slice(0, 1), ['v1']);
    assert.equal(parts.length, 4);
    assert.match(parts[1], /^[0-9a-f]{24}$/);
    assert.match(parts[2], /^[0-9a-f]{32}$/);
    assert.ok(!enc.includes('join-pass-123'));
    assert.notEqual(enc, encryptSecret('join-pass-123', key));
    assert.equal(decryptSecret(enc, key), 'join-pass-123');
  });

  test('解密失败：篡改 authTag / 换 masterKey / 坏格式', () => {
    const key = deriveMasterKeyFromSecret('enc-test');
    const other = deriveMasterKeyFromSecret('enc-other');
    const enc = encryptSecret('payload', key);
    const [v, iv, tag, ct] = enc.split(':');
    const tamperedTag = (tag[0] === '0' ? '1' : '0') + tag.slice(1);
    assert.throws(() => decryptSecret(`${v}:${iv}:${tamperedTag}:${ct}`, key));
    assert.throws(() => decryptSecret(enc, other));
    assert.throws(() => decryptSecret('v0:aa:bb:cc', key));
    assert.throws(() => decryptSecret('garbage', key));
  });

  test('hashPassword/verifyPassword：scrypt + 随机盐 + timingSafeEqual', async () => {
    const h1 = await hashPassword('correct horse');
    const h2 = await hashPassword('correct horse');
    assert.notEqual(h1, h2);
    const [scheme, saltHex, hashHex] = h1.split(':');
    assert.equal(scheme, 'scrypt');
    assert.match(saltHex, /^[0-9a-f]{32}$/);
    assert.ok(await verifyPassword('correct horse', h1));
    assert.ok(!(await verifyPassword('wrong horse', h1)));
    assert.ok(!(await verifyPassword('correct horse', 'garbage')));
    assert.ok(!(await verifyPassword('', h1)));
  });

  test('generatePassword 生成 16 位可用密码', () => {
    const pw = generatePassword();
    assert.equal(pw.length, 16);
    assert.match(pw, /^[A-Za-z0-9]+$/);
    assert.notEqual(pw, generatePassword());
  });
});

describe('PgStore network partial patches', () => {
  function fixture(t, beforeQuery = async () => {}) {
    const db = new DatabaseSync(':memory:');
    t.after(() => db.close());
    db.exec(`CREATE TABLE networks (
      id TEXT PRIMARY KEY, owner_id TEXT, name TEXT NOT NULL, admission_mode TEXT NOT NULL,
      join_key_enc TEXT, max_peers INTEGER NOT NULL, peer_direct_max_rtt_ms INTEGER NOT NULL, created_at TEXT
    )`);
    db.prepare('INSERT INTO networks VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
      .run('network', 'owner', 'Home', 'manual', 'encrypted-key', 8, 300, '2026-01-01T00:00:00.000Z');
    const store = new PgStore(async (sql, params = []) => {
      await beforeQuery(sql);
      const values = [];
      const sqliteSql = sql.replace(/\$(\d+)/g, (_, index) => {
        values.push(params[Number(index) - 1]);
        return '?';
      });
      return { rows: db.prepare(sqliteSql).all(...values) };
    });
    return store;
  }

  test('interleaved patches from the same baseline preserve both fields', { timeout: 5000 }, async (t) => {
    let updates = 0;
    let release;
    const ready = new Promise(resolve => { release = resolve; });
    t.after(() => release());
    const store = fixture(t, async sql => {
      if (sql.startsWith('UPDATE networks SET')) {
        if (++updates === 2) release();
        await ready;
      }
    });
    const baseline = await store.getNetwork('network');
    const renamed = { name: `${baseline.name}'s new name` };
    const latency = { peerDirectMaxRttMs: baseline.peerDirectMaxRttMs + 200 };
    await Promise.all([store.updateNetwork(baseline.id, renamed), store.updateNetwork(baseline.id, latency)]);
    assert.deepEqual(await store.getNetwork(baseline.id), { ...baseline, ...renamed, ...latency });
  });

  test('partial, empty and missing-row updates retain returned record semantics', async (t) => {
    const store = fixture(t);
    let expected = await store.getNetwork('network');
    for (const patch of [{ name: "Home's network" }, { admissionMode: 'both' }, { maxPeers: 12 }, { peerDirectMaxRttMs: 0 }, {}, { name: undefined }]) {
      expected = { ...expected, ...Object.fromEntries(Object.entries(patch).filter(([, value]) => value !== undefined)) };
      assert.deepEqual(await store.updateNetwork('network', patch), expected);
    }
    assert.equal(await store.updateNetwork('missing', {}), null);
    assert.equal(await store.updateNetwork('missing', { name: 'Absent' }), null);
  });

  test('database write failures propagate', async () => {
    const failure = new Error('Write unavailable');
    const store = new PgStore(async () => { throw failure; });
    await assert.rejects(store.updateNetwork('network', { name: 'Renamed' }), error => error === failure);
  });
});

describe('PgStore flushMemberTelemetry bulk batching', () => {
  test('flushes 500 peers across 50 networks in at most 2 bulk SQL statements inside one transaction', async () => {
    const queries = [];
    const store = new PgStore(async (sql, params = []) => {
      queries.push({ sql, params });
      return { rows: [], rowCount: 0 };
    });

    const updates = [];
    for (let n = 0; n < 50; n++) {
      const networkId = `net-${String(n).padStart(2, '0')}`;
      for (let p = 0; p < 10; p++) {
        updates.push({
          networkId,
          nodeId: `node-${String(p).padStart(2, '0')}`,
          relayBytesDelta: 100 + p,
          lastIp: `10.0.${n}.${p + 1}`,
          natType: p % 2 === 0 ? 'cone' : 'symmetric',
          lastSeenAt: '2026-10-15T12:00:00.000Z',
        });
      }
    }

    await store.flushMemberTelemetry(updates);

    assert.equal(queries[0].sql, 'BEGIN');
    assert.equal(queries[queries.length - 1].sql, 'COMMIT');
    const statements = queries.slice(1, -1);
    assert.equal(statements.length, 2, 'must issue exactly 1 bulk UPDATE + 1 bulk INSERT ... ON CONFLICT');
    assert.match(statements[0].sql, /WITH locked AS MATERIALIZED[\s\S]*ORDER BY m\.network_id, m\.node_id[\s\S]*FOR UPDATE[\s\S]*UPDATE network_members[\s\S]*unnest\(/i);
    assert.equal(statements[0].params[0].length, 500);
    assert.match(statements[1].sql, /INSERT INTO monthly_relay_usage[\s\S]*unnest\([\s\S]*JOIN networks[\s\S]*GROUP BY n\.owner_id, u\.year_month[\s\S]*ORDER BY n\.owner_id, u\.year_month[\s\S]*ON CONFLICT/i);
    assert.equal(statements[1].params[0].length, 50);
  });

  test('skips monthly_relay_usage statement when no update has an unsettled positive relayBytesDelta', async () => {
    const queries = [];
    const store = new PgStore(async (sql, params = []) => {
      queries.push({ sql, params });
      return { rows: [], rowCount: 0 };
    });

    await store.flushMemberTelemetry([
      { networkId: 'n1', nodeId: 'p1', relayBytesDelta: 0, lastIp: '10.0.0.1' },
      { networkId: 'n1', nodeId: 'p2', relayBytesDelta: 0, natType: 'cone' },
      { networkId: 'n1', nodeId: 'p3', relayBytesDelta: 500, relayBytesSettledSeparately: true },
      { networkId: 'n2', nodeId: 'p4', lastSeenAt: '2026-10-15T00:00:00.000Z' },
    ]);

    assert.equal(queries[0].sql, 'BEGIN');
    assert.equal(queries[queries.length - 1].sql, 'COMMIT');
    const statements = queries.slice(1, -1);
    assert.equal(statements.length, 1, 'must run only bulk UPDATE when no unsettled positive delta exists');
    assert.match(statements[0].sql, /UPDATE network_members/i);
  });

  test('coalesces duplicates deterministically, sorts by PK, preserves invalid natType, and splits cross-month usage', async () => {
    const queries = [];
    const store = new PgStore(async (sql, params = []) => {
      queries.push({ sql, params });
      return { rows: [], rowCount: 0 };
    });

    await store.flushMemberTelemetry([
      { networkId: 'net-b', nodeId: 'node-2', relayBytesDelta: 40, lastIp: '10.0.0.2', natType: 'bogus', lastSeenAt: '2026-10-05T00:00:00.000Z' },
      { networkId: 'net-a', nodeId: 'node-1', relayBytesDelta: 100, lastIp: '10.0.0.1', natType: 'cone', lastSeenAt: '2026-10-05T00:00:00.000Z' },
      { networkId: 'net-b', nodeId: 'node-2', relayBytesDelta: 60, lastIp: null, natType: 'symmetric', lastSeenAt: null },
      { networkId: 'net-a', nodeId: 'node-1', relayBytesDelta: 200, lastIp: undefined, natType: null, lastSeenAt: '2026-11-01T12:00:00.000Z' },
      { networkId: 'net-a', nodeId: 'node-1', relayBytesDelta: 50, relayBytesSettledSeparately: true },
    ]);

    const statements = queries.slice(1, -1);
    assert.equal(statements.length, 2);

    // Bulk UPDATE params: [networkIds, nodeIds, relayBytesDeltas, lastIps, natTypes, lastSeenAts]
    assert.deepEqual(statements[0].params, [
      ['net-a', 'net-b'],
      ['node-1', 'node-2'],
      ['350', '100'],
      ['10.0.0.1', '10.0.0.2'],
      ['cone', 'bogus'],
      ['2026-11-01T12:00:00.000Z', '2026-10-05T00:00:00.000Z'],
    ]);

    // Bulk INSERT monthly_relay_usage params: [networkIds, yearMonths, relayBytes]
    // net-a has 100 in 2026-10 and 200 in 2026-11 (50 settled separately is excluded); net-b has 40 in 2026-10 and 60 in current UTC month.
    const currentMonth = new Date().toISOString().slice(0, 7);
    const expectedUsage = new Map([
      ['net-a|2026-10', 100],
      ['net-a|2026-11', 200],
      ['net-b|2026-10', 40],
    ]);
    expectedUsage.set(`net-b|${currentMonth}`, (expectedUsage.get(`net-b|${currentMonth}`) ?? 0) + 60);
    const sortedExpected = [...expectedUsage.entries()]
      .map(([k, v]) => {
        const [networkId, yearMonth] = k.split('|');
        return { networkId, yearMonth, relayBytes: v };
      })
      .sort((a, b) => (a.networkId < b.networkId ? -1 : a.networkId > b.networkId ? 1 : a.yearMonth < b.yearMonth ? -1 : a.yearMonth > b.yearMonth ? 1 : 0));

    assert.deepEqual(statements[1].params, [
      sortedExpected.map((r) => r.networkId),
      sortedExpected.map((r) => r.yearMonth),
      sortedExpected.map((r) => String(r.relayBytes)),
    ]);
  });

  test('accumulates relay bytes with BigInt precision for safe integers beyond Number.MAX_SAFE_INTEGER', async () => {
    const queries = [];
    const store = new PgStore(async (sql, params = []) => {
      queries.push({ sql, params });
      return { rows: [], rowCount: 0 };
    });

    await store.flushMemberTelemetry([
      { networkId: 'net-big', nodeId: 'node-big', relayBytesDelta: 9007199254740991, lastSeenAt: '2026-10-05T00:00:00.000Z' },
      { networkId: 'net-big', nodeId: 'node-big', relayBytesDelta: 2, lastSeenAt: '2026-10-05T00:00:00.000Z' },
    ]);

    const statements = queries.slice(1, -1);
    assert.equal(statements.length, 2);
    assert.deepEqual(statements[0].params[2], ['9007199254740993']);
    assert.deepEqual(statements[1].params[2], ['9007199254740993']);
  });

  test('rejects invalid lastSeenAt even when a duplicate entry later provides a valid timestamp', async () => {
    const queries = [];
    const store = new PgStore(async (sql, params = []) => {
      queries.push({ sql, params });
      return { rows: [], rowCount: 0 };
    });

    await assert.rejects(
      store.flushMemberTelemetry([
        { networkId: 'n1', nodeId: 'p1', relayBytesDelta: 10, lastSeenAt: 'bad-date' },
        { networkId: 'n1', nodeId: 'p1', relayBytesDelta: 20, lastSeenAt: '2026-10-05T00:00:00.000Z' },
      ]),
    );
    assert.equal(queries.length, 0, 'invalid timestamp must abort before opening a transaction or writing either table');
  });

  test('rejects non-integer, negative and unsafe relayBytesDelta instead of truncating or losing precision', async () => {
    for (const delta of [1.9, 0.75, -1, -10, Number.MAX_SAFE_INTEGER + 1]) {
      const queries = [];
      const store = new PgStore(async (sql, params = []) => {
        queries.push({ sql, params });
        return { rows: [], rowCount: 0 };
      });

      await assert.rejects(
        store.flushMemberTelemetry([{ networkId: 'n1', nodeId: 'p1', relayBytesDelta: delta, lastSeenAt: '2026-10-05T00:00:00.000Z' }]),
        (error) => error instanceof RangeError,
      );
      assert.equal(queries.length, 0, `invalid delta ${delta} must abort before any SQL`);
    }
  });

  test('rejects calendar dates that Date.parse silently rolls into the next month', async () => {
    for (const rolledAt of ['2026-02-29T12:00:00.000Z', '2026-04-31T00:00:00.000Z']) {
      const queries = [];
      const store = new PgStore(async (sql, params = []) => {
        queries.push({ sql, params });
        return { rows: [], rowCount: 0 };
      });

      await assert.rejects(
        store.flushMemberTelemetry([
          { networkId: 'n1', nodeId: 'p1', relayBytesDelta: 10, lastSeenAt: rolledAt },
          { networkId: 'n1', nodeId: 'p1', relayBytesDelta: 20, lastSeenAt: '2026-10-05T00:00:00.000Z' },
        ]),
        (error) => error instanceof RangeError,
      );
      assert.equal(queries.length, 0, `rolled-over date ${rolledAt} must abort the whole batch before any SQL`);
    }
  });

  test('rejects malformed, out-of-range and bypassing lastSeenAt values before any SQL', async () => {
    const invalidTimestamps = [
      '+002026-02-29T12:00:00.000Z',
      ' 2026-02-29 12:00:00+00:00',
      '2026-02-28T12:00:00Z ',
      '2026-02-28T24:00:00Z',
      '2026-02-28T12:60:00Z',
      '2026-03-01T00:30:00+16:00',
      '2026-03-01T00:30:00+15:60',
      '0000-05-10T12:00:00Z',
    ];
    for (const invalidAt of invalidTimestamps) {
      const queries = [];
      const store = new PgStore(async (sql, params = []) => {
        queries.push({ sql, params });
        return { rows: [], rowCount: 0 };
      });

      await assert.rejects(
        store.flushMemberTelemetry([
          { networkId: 'n1', nodeId: 'p1', relayBytesDelta: 10, lastSeenAt: invalidAt },
          { networkId: 'n1', nodeId: 'p1', relayBytesDelta: 20, lastSeenAt: '2026-10-05T00:00:00.000Z' },
        ]),
        (error) => error instanceof RangeError,
      );
      assert.equal(queries.length, 0, `invalid timestamp ${JSON.stringify(invalidAt)} must abort before any SQL`);
    }
  });

  test('assigns month by UTC after applying valid timezone offsets', async () => {
    const queries = [];
    const store = new PgStore(async (sql, params = []) => {
      queries.push({ sql, params });
      return { rows: [], rowCount: 0 };
    });

    await store.flushMemberTelemetry([
      { networkId: 'net-a', nodeId: 'node-1', relayBytesDelta: 10, lastSeenAt: '2026-03-01T00:30:00+02:00' },
      { networkId: 'net-a', nodeId: 'node-1', relayBytesDelta: 20, lastSeenAt: '2026-02-28T23:30:00-02:00' },
    ]);

    const statements = queries.slice(1, -1);
    assert.equal(statements.length, 2);
    assert.deepEqual(statements[1].params, [
      ['net-a', 'net-a'],
      ['2026-02', '2026-03'],
      ['10', '20'],
    ]);
  });

  test('uses one UTC batch snapshot month for omitted lastSeenAt even when the clock crosses mid-traversal', async (t) => {
    t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-10-31T23:59:59.999Z') });
    const queries = [];
    const store = new PgStore(async (sql, params = []) => {
      queries.push({ sql, params });
      return { rows: [], rowCount: 0 };
    });

    const entries = [
      { networkId: 'net-a', nodeId: 'node-1', relayBytesDelta: 11 },
      { networkId: 'net-a', nodeId: 'node-1', relayBytesDelta: 13 },
      { networkId: 'net-a', nodeId: 'node-1', relayBytesDelta: 17, lastSeenAt: '2026-09-30T23:59:59.000Z' },
      { networkId: 'net-a', nodeId: 'node-1', relayBytesDelta: 19, lastSeenAt: '2026-11-01T00:00:00.000Z' },
    ];
    // 第二条省略 lastSeenAt 的记录入列前把时钟推进到 2026-11-01：若退化为逐条取时，
    // 它的增量会落到 2026-11；批次单快照语义要求两条都归入 2026-10。
    const updates = new Proxy(entries, {
      get(target, prop, receiver) {
        if (prop === Symbol.iterator) {
          return function* () {
            yield target[0];
            t.mock.timers.tick(2);
            yield target[1];
            yield target[2];
            yield target[3];
          };
        }
        return Reflect.get(target, prop, receiver);
      },
    });

    await store.flushMemberTelemetry(updates);

    const statements = queries.slice(1, -1);
    assert.equal(statements.length, 2);
    assert.deepEqual(statements[1].params, [
      ['net-a', 'net-a', 'net-a'],
      ['2026-09', '2026-10', '2026-11'],
      ['17', '24', '19'],
    ]);
  });

  test('rolls back transaction when the second SQL (monthly UPSERT) fails after member UPDATE succeeds', async () => {
    const queries = [];
    const store = new PgStore(async (sql) => {
      queries.push(sql);
      if (sql.includes('INSERT INTO monthly_relay_usage')) {
        throw new Error('monthly upsert failed');
      }
      return { rows: [], rowCount: 0 };
    });

    await assert.rejects(
      store.flushMemberTelemetry([{ networkId: 'n1', nodeId: 'p1', relayBytesDelta: 10, lastSeenAt: '2026-10-05T00:00:00.000Z' }]),
      /monthly upsert failed/,
    );
    assert.equal(queries[0], 'BEGIN');
    assert.match(queries[1], /UPDATE network_members/);
    assert.match(queries[2], /INSERT INTO monthly_relay_usage/);
    assert.equal(queries[queries.length - 1], 'ROLLBACK');
    assert.equal(queries.filter((sql) => sql === 'COMMIT').length, 0);
  });

  test('rolls back transaction when a bulk statement fails and returns immediately on empty batch', async () => {
    const queries = [];
    const store = new PgStore(async (sql) => {
      queries.push(sql);
      if (sql.includes('UPDATE network_members')) {
        throw new Error('check constraint violation');
      }
      return { rows: [], rowCount: 0 };
    });

    await store.flushMemberTelemetry([]);
    assert.equal(queries.length, 0);

    await assert.rejects(
      store.flushMemberTelemetry([{ networkId: 'n1', nodeId: 'p1', relayBytesDelta: 10, natType: 'bogus' }]),
      /check constraint violation/,
    );
    assert.equal(queries[0], 'BEGIN');
    assert.equal(queries[queries.length - 1], 'ROLLBACK');
  });
});

describe('SqliteStore', () => {
  const dir = tmpDir('store');
  const dbPath = path.join(dir, 'gateway.db');
  const masterKey = deriveMasterKeyFromSecret('store-test');

  const seed = { allowSignup: false, maxNetworksPerUser: 2, defaultMaxPeers: 4, relayRateKbps: 2048 };

  const store = new SqliteStore({ path: dbPath, seed });

  after(async () => {
    await store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const adminEmail = 'admin@local';

  test('空库 ensureBootstrapAdmin：创建 admin 并生成 16 位密码', async () => {
    const res = await store.ensureBootstrapAdmin({ email: adminEmail });
    assert.equal(res.created, true);
    assert.equal(res.email, adminEmail);
    assert.equal(res.generatedPassword.length, 16);
    const admin = await store.findUserByEmail(adminEmail);
    assert.equal(admin.role, 'admin');
    assert.equal(admin.active, true);
    assert.ok(await verifyPassword(res.generatedPassword, admin.passwordHash));
  });

  test('ensureBootstrapAdmin 幂等：已有 admin（无论邮箱）不再创建', async () => {
    const again = await store.ensureBootstrapAdmin({ email: adminEmail });
    assert.equal(again.created, false);
    assert.equal(again.generatedPassword, undefined);
    const other = await store.ensureBootstrapAdmin({ email: 'another@local' });
    assert.equal(other.created, false);
    assert.equal((await store.listUsers()).length, 1);
  });

  test('createUser：显式密码则用之；邮箱重复抛 duplicate-email', async () => {
    const pw = await hashPassword('tenant-pass');
    const u = await store.createUser({ email: 'tenant@local', passwordHash: pw, role: 'user' });
    assert.match(u.id, /^[0-9a-f]+$/);
    assert.equal(u.role, 'user');
    assert.equal(u.active, true);
    assert.ok(await verifyPassword('tenant-pass', u.passwordHash));
    await rejectsCode(store.createUser({ email: 'tenant@local', passwordHash: pw, role: 'user' }), 'duplicate-email');
  });

  test('findUserByEmail / findUserById / listUsers', async () => {
    assert.ok(await store.findUserByEmail('tenant@local'));
    assert.equal(await store.findUserByEmail('nobody@local'), null);
    const u = await store.findUserByEmail('tenant@local');
    const byId = await store.findUserById(u.id);
    assert.equal(byId.email, 'tenant@local');
    assert.equal(await store.findUserById('nonexistent'), null);
    const emails = (await store.listUsers()).map((r) => r.email).sort();
    assert.deepEqual(emails, ['admin@local', 'tenant@local']);
  });

  test('settings：首次按 GatewayConfig 播种，updateSettings 部分更新', async () => {
    // getSettings 只返回基础 4 键（扩展键走 getExtendedSettings，绝不混进基础设置）
    assert.deepEqual(await store.getSettings(), seed);
    const updated = await store.updateSettings({ allowSignup: true, relayRateKbps: 4096 });
    assert.deepEqual(updated, { allowSignup: true, maxNetworksPerUser: 2, defaultMaxPeers: 4, relayRateKbps: 4096 });
    assert.deepEqual(await store.getSettings(), updated);
  });

  let adminId;
  let userId;

  test('createNetwork：16 位 hex id；join_key_enc 裸查表无明文口令', async () => {
    const admin = await store.findUserByEmail(adminEmail);
    adminId = admin.id;
    const tenant = await store.findUserByEmail('tenant@local');
    userId = tenant.id;

    const net = await store.createNetwork({
      ownerId: userId,
      name: 'tenant-net',
      admissionMode: 'key',
      joinKeyEnc: encryptSecret('open-sesame', masterKey),
      maxPeers: 4,
    });
    assert.match(net.id, HEX16);
    assert.equal(net.ownerId, userId);
    assert.equal(net.admissionMode, 'key');
    assert.ok(!net.joinKeyEnc.includes('open-sesame'));

    const raw = new DatabaseSync(dbPath);
    try {
      const row = raw.prepare('SELECT join_key_enc FROM networks WHERE id = ?').get(net.id);
      assert.ok(!row.join_key_enc.includes('open-sesame'));
      assert.equal(decryptSecret(row.join_key_enc, masterKey), 'open-sesame');
    } finally {
      raw.close();
    }
  });

  test('建网配额：普通租户超 maxNetworksPerUser 抛 quota-exceeded；admin 不受限', async () => {
    await store.createNetwork({ ownerId: userId, name: 't2', admissionMode: 'manual', joinKeyEnc: 'enc', maxPeers: 4 });
    await rejectsCode(
      store.createNetwork({ ownerId: userId, name: 't3', admissionMode: 'manual', joinKeyEnc: 'enc', maxPeers: 4 }),
      'quota-exceeded',
    );
    for (let i = 0; i < 3; i++) {
      await store.createNetwork({ ownerId: adminId, name: `a${i}`, admissionMode: 'key', joinKeyEnc: 'enc', maxPeers: 2 });
    }
  });

  test('listNetworksByOwner 只返回自己的网络', async () => {
    const tenantNets = await store.listNetworksByOwner(userId);
    assert.deepEqual(tenantNets.map((n) => n.name).sort(), ['t2', 'tenant-net']);
    const adminNets = await store.listNetworksByOwner(adminId);
    assert.deepEqual(adminNets.map((n) => n.name).sort(), ['a0', 'a1', 'a2']);
  });

  test('updateNetwork：patch 生效；getNetwork 不存在返回 null', async () => {
    const net = (await store.listNetworksByOwner(userId))[0];
    const updated = await store.updateNetwork(net.id, { name: 'renamed', admissionMode: 'both', maxPeers: 8 });
    assert.equal(updated.name, 'renamed');
    assert.equal(updated.admissionMode, 'both');
    assert.equal(updated.maxPeers, 8);
    assert.equal(updated.joinKeyEnc, net.joinKeyEnc);
    assert.equal(await store.getNetwork('does-not-exist-0000'), null);
    assert.equal(await store.updateNetwork('does-not-exist-0000', { name: 'x' }), null);
  });

  test('network patches write only supplied columns, including zero RTT', async (t) => {
    const dir = tmpDir('network-patch');
    let store;
    let raw;
    t.after(async () => {
      raw?.close();
      await store?.close();
      fs.rmSync(dir, { recursive: true, force: true });
    });
    const dbPath = path.join(dir, 'gateway.db');
    store = new SqliteStore({ path: dbPath });
    const owner = await store.createUser({ email: 'patch-owner@local', passwordHash: await hashPassword('patch-test-password'), role: 'admin' });
    const net = await store.createNetwork({ ownerId: owner.id, name: 'Patch test', admissionMode: 'manual', joinKeyEnc: 'encrypted-key', maxPeers: 8 });
    raw = new DatabaseSync(dbPath);
    const columns = ['name', 'admission_mode', 'max_peers', 'peer_direct_max_rtt_ms'];
    raw.exec('CREATE TABLE network_patch_columns (name TEXT)');
    for (const column of columns) {
      raw.exec(`CREATE TRIGGER patch_${column} AFTER UPDATE OF ${column} ON networks
        BEGIN INSERT INTO network_patch_columns VALUES ('${column}'); END`);
    }
    let expected = await store.getNetwork(net.id);
    for (const [patch, written] of [
      [{ name: "Admin's renamed network" }, ['name']],
      [{ peerDirectMaxRttMs: 0 }, ['peer_direct_max_rtt_ms']],
      [{ admissionMode: 'both', maxPeers: 12 }, ['admission_mode', 'max_peers']],
      [{}, []], [{ name: undefined }, []],
    ]) {
      expected = { ...expected, ...Object.fromEntries(Object.entries(patch).filter(([, value]) => value !== undefined)) };
      assert.deepEqual(await store.updateNetwork(net.id, patch), expected);
      assert.deepEqual(raw.prepare('SELECT name FROM network_patch_columns ORDER BY name').all().map(row => row.name), written);
      raw.exec('DELETE FROM network_patch_columns');
    }
    assert.equal(await store.updateNetwork('missing', {}), null);
  });

  test('rotateNetworkJoinKey：换密文、可解出新口令', async () => {
    const net = await store.getNetwork((await store.listNetworksByOwner(userId))[0].id);
    const fresh = encryptSecret('second-key', masterKey);
    await store.rotateNetworkJoinKey(net.id, fresh);
    const after = await store.getNetwork(net.id);
    assert.notEqual(after.joinKeyEnc, net.joinKeyEnc);
    assert.equal(after.joinKeyEnc, fresh);
    assert.equal(decryptSecret(after.joinKeyEnc, masterKey), 'second-key');
  });

  // 在指定网络上按 admissionMode 造一个入网尝试
  async function join(net, nodeId, { matched = true, pub, name } = {}) {
    return store.upsertMemberJoinAttempt({
      verifiedJoinKeyEnc: net.joinKeyEnc,
      networkId: net.id,
      nodeId,
      name: name ?? `node-${nodeId}`,
      publicKeyHex: pub ?? `${nodeId.padEnd(8, '0').slice(0, 8)}pub`,
      joinKeyMatched: matched,
    });
  }

  let manualNet;
  let keyNet;

  test('入网判定：manual 无口令 → pending；key 口令匹配 → authorized', async () => {
    manualNet = await store.createNetwork({ ownerId: adminId, name: 'manual-net', admissionMode: 'manual', joinKeyEnc: 'enc', maxPeers: 4 });
    keyNet = await store.createNetwork({ ownerId: adminId, name: 'key-net', admissionMode: 'key', joinKeyEnc: 'enc', maxPeers: 4 });

    const p = await join(manualNet, 'aaaaaaaa', { matched: false });
    assert.equal(p.status, 'pending');
    assert.match(p.nodeId, HEX8);
    assert.equal(p.publicKeyHex, 'aaaaaaaa' + 'pub');

    // manual 模式（「每台都需要我批准」）：即使持有效邀请链接（matched: true）加入，
    // 也必须进入 pending 等管理员审批，绝不能被当作口令错误拒绝返回 null
    const pWithInvite = await join(manualNet, 'aaabbbcc', { matched: true });
    assert.ok(pWithInvite !== null, 'manual 模式下使用有效邀请链接加入不应被拒绝');
    assert.equal(pWithInvite.status, 'pending');

    const a = await join(keyNet, 'bbbbbbbb', { matched: true });
    assert.equal(a.status, 'authorized');
    assert.equal(a.candidatePublicKeyHex, null);
  });

  test('入网判定：key 口令不匹配 → 拒绝不入库；both 双路径与 pending 补交有效邀请链接直升 authorized', async () => {
    const rejected = await join(keyNet, 'cccccccc', { matched: false });
    assert.equal(rejected, null);
    const members = await store.listMembers(keyNet.id);
    assert.ok(!members.some((m) => m.nodeId === 'cccccccc'));

    const bothNet = await store.createNetwork({ ownerId: adminId, name: 'both-net', admissionMode: 'both', joinKeyEnc: 'enc', maxPeers: 4 });
    assert.equal((await join(bothNet, 'dddddddd', { matched: true })).status, 'authorized');
    assert.equal((await join(bothNet, 'eeeeeeee', { matched: false })).status, 'pending');
    // pending 成员随后粘贴有效邀请链接（同公钥 + matched: true）重新握手，应直接升级为 authorized
    assert.equal((await join(bothNet, 'eeeeeeee', { matched: true })).status, 'authorized');
    // manual 模式下 pending 成员即使带邀请链接重试，仍保持 pending 等待人工批准
    assert.equal((await join(manualNet, 'aaabbbcc', { matched: true })).status, 'pending');
  });

  test('F3：口令正确但已准入满额 → 抛 limit-reached（不再与口令错误混淆为 null）', async () => {
    const tight = await store.createNetwork({ ownerId: adminId, name: 'tight-net', admissionMode: 'key', joinKeyEnc: 'enc', maxPeers: 2 });
    assert.equal((await join(tight, '11111111', { matched: true })).status, 'authorized');
    assert.equal((await join(tight, '22222222', { matched: true })).status, 'authorized');
    await rejectsCode(join(tight, '33333333', { matched: true }), 'limit-reached');
    assert.equal(await join(tight, '33333333', { matched: false }), null);

    // revoked 复活路径遇满额同样明确抛 limit-reached（both 模式可造 revoked）
    const bothTight = await store.createNetwork({ ownerId: adminId, name: 'tight-both-net', admissionMode: 'both', joinKeyEnc: 'enc', maxPeers: 2 });
    await join(bothTight, '51111111', { matched: true });
    await join(bothTight, '52222222', { matched: true });
    await join(bothTight, '53333333', { matched: false });
    await store.transitionMemberStatus(bothTight.id, '53333333', 'reject');
    await rejectsCode(join(bothTight, '53333333', { matched: true }), 'limit-reached');
  });

  test('入网判定：同 nodeId 换公钥 → mismatch 暂存候选；mismatch 期间再来同候选保持 mismatch', async () => {
    const m = await join(keyNet, 'bbbbbbbb', { pub: 'bbbbbbbbNEW' });
    assert.equal(m.status, 'mismatch');
    assert.equal(m.candidatePublicKeyHex, 'bbbbbbbbNEW');
    assert.equal(m.publicKeyHex, 'bbbbbbbbpub');
    const again = await join(keyNet, 'bbbbbbbb', { pub: 'bbbbbbbbNEW2' });
    assert.equal(again.status, 'mismatch');
    assert.equal(again.candidatePublicKeyHex, 'bbbbbbbbNEW2');
  });

  test('入网判定：pending 成员同钥匙重试 → 保持现状；mismatch 成员交原钥匙 → 维持 mismatch 等裁决', async () => {
    const p = await join(manualNet, 'aaaaaaaa', { matched: false });
    assert.equal(p.status, 'pending');
    const a = await join(keyNet, 'bbbbbbbb', { pub: 'bbbbbbbbpub', matched: true });
    assert.equal(a.status, 'mismatch');
  });

  test('入网判定：revoked 成员持正确口令或属主 OAuth pairing 重新入网 → 重新判定准入', async () => {
    const revNet = await store.createNetwork({ ownerId: adminId, name: 'rev-net', admissionMode: 'manual', joinKeyEnc: 'enc', maxPeers: 4 });
    const p = await join(revNet, 'ffffffff', { matched: false });
    assert.equal(p.status, 'pending');
    await store.transitionMemberStatus(revNet.id, 'ffffffff', 'reject');
    const before = (await store.listMembers(revNet.id))[0];
    assert.equal(before.status, 'revoked');
    const rejoined = await join(revNet, 'ffffffff', { matched: false });
    assert.equal(rejoined.status, 'pending');

    const revBothNet = await store.createNetwork({ ownerId: adminId, name: 'rev-both-net', admissionMode: 'both', joinKeyEnc: 'enc', maxPeers: 4 });
    await join(revBothNet, 'f0f0f0f0', { matched: false });
    await store.transitionMemberStatus(revBothNet.id, 'f0f0f0f0', 'reject');
    const reauthorized = await join(revBothNet, 'f0f0f0f0', { matched: true });
    assert.equal(reauthorized.status, 'authorized');

    // 属主 pairingOwnerId 等同邀请链接：即使没有邀请链接或链接已过期，仍可覆盖 revoked 复活并记录 owner；换公钥走 mismatch
    const oauthNet = await store.createNetwork({ ownerId: adminId, name: 'rev-oauth-net', admissionMode: 'both', maxPeers: 4 });
    await join(oauthNet, 'e1e1e1e1', { matched: false });
    await store.transitionMemberStatus(oauthNet.id, 'e1e1e1e1', 'reject');
    const oauthResurrected = await store.upsertMemberJoinAttempt({
      networkId: oauthNet.id,
      nodeId: 'e1e1e1e1',
      publicKeyHex: 'e1e1e1e1pub',
      joinKeyMatched: false,
      pairingOwnerId: adminId,
    });
    assert.equal(oauthResurrected?.status, 'authorized');
    assert.equal(oauthResurrected?.deviceRole, 'owner');
    const oauthMismatch = await store.upsertMemberJoinAttempt({
      networkId: oauthNet.id,
      nodeId: 'e1e1e1e1',
      publicKeyHex: 'e1e1e1e1newpub',
      joinKeyMatched: false,
      pairingOwnerId: adminId,
    });
    assert.equal(oauthMismatch?.status, 'mismatch');
    assert.equal(oauthMismatch?.candidatePublicKeyHex, 'e1e1e1e1newpub');
  });

  // 造出五种状态的成员：pending / authorized / paused / mismatch / revoked
  async function memberInState(net, nodeId, wanted) {
    if (wanted === 'pending') return join(net, nodeId, { matched: false });
    if (wanted === 'authorized') return join(net, nodeId, { matched: true });
    if (wanted === 'paused') {
      await join(net, nodeId, { matched: true });
      return store.transitionMemberStatus(net.id, nodeId, 'pause');
    }
    if (wanted === 'mismatch') {
      await join(net, nodeId, { matched: true });
      return join(net, nodeId, { pub: `${nodeId}cand`, matched: true });
    }
    if (wanted === 'revoked') {
      await join(net, nodeId, { matched: false });
      return store.transitionMemberStatus(net.id, nodeId, 'reject');
    }
    throw new Error(`unknown state ${wanted}`);
  }

  test('合法迁移：approve / pause / resume / reject', async () => {
    const net = await store.createNetwork({ ownerId: adminId, name: 'trans-net', admissionMode: 'manual', joinKeyEnc: 'enc', maxPeers: 8 });
    const approved = await store.transitionMemberStatus(net.id, (await memberInState(net, 'a1aaaaaa', 'pending')).nodeId, 'approve');
    assert.equal(approved.status, 'authorized');
    const paused = await store.transitionMemberStatus(net.id, 'a1aaaaaa', 'pause');
    assert.equal(paused.status, 'paused');
    const resumed = await store.transitionMemberStatus(net.id, 'a1aaaaaa', 'resume');
    assert.equal(resumed.status, 'authorized');
    const rejected = await store.transitionMemberStatus(net.id, (await memberInState(net, 'a2aaaaaa', 'pending')).nodeId, 'reject');
    assert.equal(rejected.status, 'revoked');
  });

  test('幂等迁移：authorized→approve/pause/resume、paused→pause', async () => {
    const net = await store.createNetwork({ ownerId: adminId, name: 'idem-net', admissionMode: 'key', joinKeyEnc: 'enc', maxPeers: 8 });
    await memberInState(net, 'b1aaaaaa', 'authorized');
    assert.equal((await store.transitionMemberStatus(net.id, 'b1aaaaaa', 'approve')).status, 'authorized');
    assert.equal((await store.transitionMemberStatus(net.id, 'b1aaaaaa', 'resume')).status, 'authorized');
    await memberInState(net, 'b2aaaaaa', 'paused');
    assert.equal((await store.transitionMemberStatus(net.id, 'b2aaaaaa', 'pause')).status, 'paused');
  });

  test('PC-10：满网下幂等动作不抛 limit-reached、占席数不变（重复 approve/resume/pause 不重复计席）', async () => {
    const net = await store.createNetwork({ ownerId: adminId, name: 'idem-full-net', admissionMode: 'key', joinKeyEnc: 'enc', maxPeers: 2 });
    await memberInState(net, 'e7aaaaaa', 'authorized');
    await memberInState(net, 'e8aaaaaa', 'paused');
    assert.equal((await store.transitionMemberStatus(net.id, 'e7aaaaaa', 'approve')).status, 'authorized');
    assert.equal((await store.transitionMemberStatus(net.id, 'e7aaaaaa', 'approve')).status, 'authorized');
    assert.equal((await store.transitionMemberStatus(net.id, 'e8aaaaaa', 'resume')).status, 'authorized');
    assert.equal((await store.transitionMemberStatus(net.id, 'e8aaaaaa', 'pause')).status, 'paused');
    const occupying = (await store.listMembers(net.id)).filter((m) => ['authorized', 'paused', 'mismatch'].includes(m.status)).length;
    assert.equal(occupying, 2);
  });

  test('approve 满额返回 limit-reached（pending 存量不放行）', async () => {
    const net = await store.createNetwork({ ownerId: adminId, name: 'limit-net', admissionMode: 'both', joinKeyEnc: 'enc', maxPeers: 2 });
    await memberInState(net, 'c1aaaaaa', 'authorized');
    await memberInState(net, 'c2aaaaaa', 'authorized');
    await memberInState(net, 'c3aaaaaa', 'pending');
    await rejectsCode(store.transitionMemberStatus(net.id, 'c3aaaaaa', 'approve'), 'limit-reached');
    const still = (await store.listMembers(net.id)).find((m) => m.nodeId === 'c3aaaaaa');
    assert.equal(still.status, 'pending');
  });

  test('PC-10：满网 pending 换公钥 → 入网层抛 limit-reached 保持 pending（mismatch 占席，不借道滑入）；authorized→mismatch→repin 席位不变可换锚', async () => {
    const net = await store.createNetwork({ ownerId: adminId, name: 'bypass-net', admissionMode: 'both', joinKeyEnc: 'enc', maxPeers: 2 });
    await join(net, 'b1aaaaaa', { matched: true });
    await join(net, 'b2aaaaaa', { matched: true });
    await join(net, 'b3aaaaaa', { matched: false });
    // pending（不占席）→ mismatch（占席）是新增席位：满网必须在入网层拒绝，不能借 mismatch 滑入占席
    await rejectsCode(join(net, 'b3aaaaaa', { pub: 'b3aaaaaa' + 'ff'.repeat(28), matched: true }), 'limit-reached');
    const m = (await store.listMembers(net.id)).find((x) => x.nodeId === 'b3aaaaaa');
    assert.equal(m.status, 'pending');
    assert.equal(m.candidatePublicKeyHex, null);

    // authorized→mismatch 是占席内的原位换钥（席位不变），满网下 repin 换锚放行
    await join(net, 'b1aaaaaa', { pub: 'b1aaaaaa' + 'ee'.repeat(28), matched: true });
    const repinned = await store.transitionMemberStatus(net.id, 'b1aaaaaa', 'repin');
    assert.equal(repinned.status, 'authorized');
    assert.equal(repinned.publicKeyHex, 'b1aaaaaa' + 'ee'.repeat(28));
  });

  test('PC-10：approve 计数与准入同口径——authorized+mismatch 两席占满时审批新 pending 拒绝；mismatch→reject 释放席位后空位可批', async () => {
    const net = await store.createNetwork({ ownerId: adminId, name: 'mix-limit-net', admissionMode: 'both', joinKeyEnc: 'enc', maxPeers: 2 });
    await memberInState(net, 'c4aaaaaa', 'authorized');
    await memberInState(net, 'c5aaaaaa', 'mismatch');
    await memberInState(net, 'c6aaaaaa', 'pending');
    await rejectsCode(store.transitionMemberStatus(net.id, 'c6aaaaaa', 'approve'), 'limit-reached');
    const still = (await store.listMembers(net.id)).find((m) => m.nodeId === 'c6aaaaaa');
    assert.equal(still.status, 'pending');

    // mismatch→reject 释放席位（占席 → 不占席），腾出的空位可被合法批准
    await store.transitionMemberStatus(net.id, 'c5aaaaaa', 'reject');
    const approved = await store.transitionMemberStatus(net.id, 'c6aaaaaa', 'approve');
    assert.equal(approved.status, 'authorized');
  });

  test('PC-10：缩容后超额存量 resume/repin 保留原席位放行，新增占席仍拒绝（不断言总数小于新上限）', async () => {
    const net = await store.createNetwork({ ownerId: adminId, name: 'shrink-net', admissionMode: 'both', joinKeyEnc: 'enc', maxPeers: 3 });
    await memberInState(net, 'd3aaaaaa', 'authorized');
    await memberInState(net, 'd4aaaaaa', 'paused');
    await memberInState(net, 'd5aaaaaa', 'mismatch');
    await store.updateNetwork(net.id, { maxPeers: 1 });
    // 占席 → 占席：resume / repin 保留原席位，超额也不被重复计席拒绝
    const resumed = await store.transitionMemberStatus(net.id, 'd4aaaaaa', 'resume');
    assert.equal(resumed.status, 'authorized');
    const repinned = await store.transitionMemberStatus(net.id, 'd5aaaaaa', 'repin');
    assert.equal(repinned.status, 'authorized');
    assert.equal(repinned.publicKeyHex, 'd5aaaaaacand');
    // 缩容后新增占席仍拒绝：满额（超额）下批准新 pending 必须 limit-reached
    await memberInState(net, 'd6aaaaaa', 'pending');
    await rejectsCode(store.transitionMemberStatus(net.id, 'd6aaaaaa', 'approve'), 'limit-reached');
  });

  test('F2：repin 时候选公钥意外缺失 → invalid-transition，绝不把 null 写进公钥', async () => {
    const net = await store.createNetwork({ ownerId: adminId, name: 'nulcand-net', admissionMode: 'key', joinKeyEnc: 'enc', maxPeers: 8 });
    await memberInState(net, 'n1aaaaaa', 'mismatch');
    // 直接在库里清掉候选公钥，模拟数据损坏
    const raw = new DatabaseSync(dbPath);
    try {
      raw
        .prepare('UPDATE network_members SET candidate_public_key_hex = NULL WHERE network_id = ? AND node_id = ?')
        .run(net.id, 'n1aaaaaa');
    } finally {
      raw.close();
    }
    await rejectsCode(store.transitionMemberStatus(net.id, 'n1aaaaaa', 'repin'), 'invalid-transition');
    const after = (await store.listMembers(net.id)).find((x) => x.nodeId === 'n1aaaaaa');
    assert.equal(after.status, 'mismatch');
    assert.equal(after.publicKeyHex, 'n1aaaaaa' + 'pub');
  });

  test('repin：候选公钥提升为正式钥匙并清空候选、置 authorized（repin 不改变席位占用，不受满额拦截）', async () => {
    const net = await store.createNetwork({ ownerId: adminId, name: 'repin-net', admissionMode: 'key', joinKeyEnc: 'enc', maxPeers: 8 });
    await memberInState(net, 'd1aaaaaa', 'mismatch');
    const repinned = await store.transitionMemberStatus(net.id, 'd1aaaaaa', 'repin');
    assert.equal(repinned.status, 'authorized');
    assert.equal(repinned.publicKeyHex, 'd1aaaaaacand');
    assert.equal(repinned.candidatePublicKeyHex, null);

    const tight = await store.createNetwork({ ownerId: adminId, name: 'repin-tight', admissionMode: 'key', joinKeyEnc: 'enc', maxPeers: 1 });
    await memberInState(tight, 'd2aaaaaa', 'mismatch');
    const repinnedTight = await store.transitionMemberStatus(tight.id, 'd2aaaaaa', 'repin');
    assert.equal(repinnedTight.status, 'authorized');
    assert.equal(repinnedTight.publicKeyHex, 'd2aaaaaacand');
  });

  test('mismatch→reject：吊销并清空候选', async () => {
    const net = await store.createNetwork({ ownerId: adminId, name: 'mrej-net', admissionMode: 'key', joinKeyEnc: 'enc', maxPeers: 8 });
    await memberInState(net, 'e1aaaaaa', 'mismatch');
    const rejected = await store.transitionMemberStatus(net.id, 'e1aaaaaa', 'reject');
    assert.equal(rejected.status, 'revoked');
    assert.equal(rejected.candidatePublicKeyHex, null);
  });

  test('非法迁移全部抛 invalid-transition', async () => {
    const net = await store.createNetwork({ ownerId: adminId, name: 'ill-net', admissionMode: 'both', joinKeyEnc: 'enc', maxPeers: 8 });
    await memberInState(net, 'f1aaaaaa', 'authorized');
    await memberInState(net, 'f2aaaaaa', 'paused');
    await memberInState(net, 'f3aaaaaa', 'pending');
    await memberInState(net, 'f4aaaaaa', 'mismatch');
    await memberInState(net, 'f5aaaaaa', 'revoked');

    const illegal = [
      ['f4aaaaaa', 'approve'],
      ['f5aaaaaa', 'approve'],
      ['f1aaaaaa', 'reject'],
      ['f2aaaaaa', 'reject'],
      ['f5aaaaaa', 'reject'],
      ['f3aaaaaa', 'pause'],
      ['f4aaaaaa', 'pause'],
      ['f5aaaaaa', 'pause'],
      ['f3aaaaaa', 'resume'],
      ['f4aaaaaa', 'resume'],
      ['f5aaaaaa', 'resume'],
      ['f3aaaaaa', 'repin'],
      ['f1aaaaaa', 'repin'],
      ['f2aaaaaa', 'repin'],
      ['f5aaaaaa', 'repin'],
    ];
    for (const [nodeId, action] of illegal) {
      await rejectsCode(store.transitionMemberStatus(net.id, nodeId, action), 'invalid-transition');
    }
    await rejectsCode(store.transitionMemberStatus(net.id, 'no-such1', 'approve'), 'member-not-found');
  });

  test('removeMember 删除成员', async () => {
    const net = await store.createNetwork({ ownerId: adminId, name: 'rm-net', admissionMode: 'key', joinKeyEnc: 'enc', maxPeers: 4 });
    await memberInState(net, 'aa1aaaaa', 'authorized');
    await store.removeMember(net.id, 'aa1aaaaa');
    const list = await store.listMembers(net.id);
    assert.ok(!list.some((m) => m.nodeId === 'aa1aaaaa'));
  });

  test('flushMemberTelemetry：字节累加、lastIp/natType/lastSeenAt 更新', async () => {
    const net = await store.createNetwork({ ownerId: adminId, name: 'tele-net', admissionMode: 'key', joinKeyEnc: 'enc', maxPeers: 4 });
    await memberInState(net, 'ab1aaaaa', 'authorized');
    await store.flushMemberTelemetry([
      { networkId: net.id, nodeId: 'ab1aaaaa', relayBytesDelta: 80, lastIp: '203.0.113.9', natType: 'cone', lastSeenAt: '2026-11-10T00:00:00.000Z' },
    ]);
    await store.flushMemberTelemetry([
      { networkId: net.id, nodeId: 'ab1aaaaa', relayBytesDelta: 70, lastIp: '203.0.113.10', natType: 'symmetric' },
    ]);
    const m = (await store.listMembers(net.id)).find((x) => x.nodeId === 'ab1aaaaa');
    assert.equal(m.cumulativeRelayBytes, 150);
    assert.equal(m.lastIp, '203.0.113.10');
    assert.equal(m.natType, 'symmetric');
    assert.equal(m.lastSeenAt, '2026-11-10T00:00:00.000Z');
    await store.flushMemberTelemetry([{ networkId: net.id, nodeId: 'ab1aaaaa', relayBytesDelta: 5 }]);
    const m2 = (await store.listMembers(net.id)).find((x) => x.nodeId === 'ab1aaaaa');
    assert.equal(m2.cumulativeRelayBytes, 155);
    assert.equal(m2.lastIp, '203.0.113.10');
  });

  test('deleteNetwork 级联删除成员', async () => {
    const net = await store.createNetwork({ ownerId: adminId, name: 'cascade-net', admissionMode: 'key', joinKeyEnc: 'enc', maxPeers: 4 });
    await memberInState(net, 'ac1aaaaa', 'authorized');
    await store.deleteNetwork(net.id);
    assert.equal(await store.getNetwork(net.id), null);
    const raw = new DatabaseSync(dbPath);
    try {
      const left = raw.prepare('SELECT COUNT(*) AS n FROM network_members WHERE network_id = ?').get(net.id);
      assert.equal(left.n, 0);
    } finally {
      raw.close();
    }
  });

  test('sessions：签发→读取→过期→清理', async () => {
    const user = await store.findUserByEmail('tenant@local');
    const issued = await store.createSession(user.id, 60_000);
    assert.match(issued.token, /^[0-9a-f]{64}$/);
    assert.notEqual(issued.tokenHash, issued.token);
    const seen = await store.getSessionUser(issued.tokenHash, Date.now());
    assert.equal(seen.id, user.id);
    assert.equal(await store.getSessionUser(issued.tokenHash, Date.now() + 61_000), null);
    const fresh = await store.createSession(user.id, 3_600_000);
    const pruned = await store.pruneExpiredSessions(Date.now() + 61_000);
    assert.equal(pruned, 1);
    assert.ok(await store.getSessionUser(fresh.tokenHash, Date.now()));
    await store.deleteSession(fresh.tokenHash);
    assert.equal(await store.getSessionUser(fresh.tokenHash, Date.now()), null);
    assert.equal(await store.getSessionUser('deadbeef', Date.now()), null);
  });

  test('禁用用户：登录会话全部清理、读取立即失效；恢复 active 不会复活会话', async () => {
    const user = await store.findUserByEmail('tenant@local');
    const s1 = await store.createSession(user.id, 3_600_000);
    const s2 = await store.createSession(user.id, 3_600_000);
    await store.setUserActive(user.id, false);
    assert.equal(await store.getSessionUser(s1.tokenHash, Date.now()), null);
    assert.equal(await store.getSessionUser(s2.tokenHash, Date.now()), null);
    const raw = new DatabaseSync(dbPath);
    try {
      const left = raw.prepare('SELECT COUNT(*) AS n FROM sessions WHERE user_id = ?').get(user.id);
      assert.equal(left.n, 0);
    } finally {
      raw.close();
    }
    const listed = (await store.listUsers()).find((u) => u.id === user.id);
    assert.equal(listed.active, false);
    const s3 = await store.createSession(user.id, 3_600_000);
    assert.equal(await store.getSessionUser(s3.tokenHash, Date.now()), null);
    await store.setUserActive(user.id, true);
    assert.equal(await store.getSessionUser(s1.tokenHash, Date.now()), null);
    assert.ok(await store.getSessionUser(s3.tokenHash, Date.now()));
  });

  test('重启持久化：重新打开同一库，设置/用户/网络/成员全部恢复', async () => {
    const reopened = new SqliteStore({ path: dbPath });
    try {
      assert.deepEqual(await reopened.getSettings(), { allowSignup: true, maxNetworksPerUser: 2, defaultMaxPeers: 4, relayRateKbps: 4096 });
      const emails = (await reopened.listUsers()).map((u) => u.email).sort();
      assert.deepEqual(emails, ['admin@local', 'tenant@local']);
      const nets = await reopened.listNetworksByOwner(adminId);
      assert.ok(nets.length >= 3);
      const keyNetAfter = nets.find((n) => n.name === 'key-net');
      const members = await reopened.listMembers(keyNetAfter.id);
      const mismatched = members.find((m) => m.nodeId === 'bbbbbbbb');
      assert.ok(mismatched);
      assert.equal(mismatched.status, 'mismatch');
      assert.equal(mismatched.candidatePublicKeyHex, 'bbbbbbbbNEW2');
      const tenantNets = await reopened.listNetworksByOwner(userId);
      const renamed = tenantNets.find((n) => n.name === 'renamed');
      assert.equal(decryptSecret(renamed.joinKeyEnc, masterKey), 'second-key');
    } finally {
      await reopened.close();
    }
  });
});

describe('SqliteStore GC-2 扩展', () => {
  function freshStore(seed) {
    return new SqliteStore({ seed });
  }

  test('旧库迁移：预建无新列的 users 表，打开后新列与默认组自动补齐', async () => {
    const dir = tmpDir('gc2-migrate');
    const dbPath = path.join(dir, 'legacy.db');
    try {
      // 旧版形：users 没有 group_id/group_expires_at/email_verified_at；settings 只有 3 个键
      const legacy = new DatabaseSync(dbPath);
      try {
        legacy.exec(`
          CREATE TABLE system_settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
          CREATE TABLE users (
            id TEXT PRIMARY KEY,
            email TEXT NOT NULL UNIQUE,
            password_hash TEXT NOT NULL,
            role TEXT NOT NULL CHECK (role IN ('admin','user')),
            active INTEGER NOT NULL DEFAULT 1,
            created_at TEXT NOT NULL
          );
          INSERT INTO system_settings (key, value) VALUES ('max_networks_per_user', '5'), ('default_max_peers', '6'), ('relay_rate_kbps', '2048');
          INSERT INTO users (id, email, password_hash, role, active, created_at) VALUES ('legacy1', 'old@local', 'scrypt:aa:bb', 'user', 1, '2026-01-01T00:00:00.000Z');
        `);
      } finally {
        legacy.close();
      }
      const store = new SqliteStore({ path: dbPath });
      try {
        const user = await store.findUserByEmail('old@local');
        assert.equal(user.groupId, 'grp_default');
        assert.equal(user.groupExpiresAt, null);
        assert.equal(user.emailVerifiedAt, null);
        const groups = await store.listUserGroups();
        assert.equal(groups.length, 1);
        assert.equal(groups[0].id, 'grp_default');
        assert.equal(groups[0].code, 'default');
        assert.equal(groups[0].isDefault, true);
        assert.equal(groups[0].maxNetworks, 5);
        assert.equal(groups[0].maxPeersPerNetwork, 6);
        assert.equal(groups[0].relayRateKbps, 2048);
        const raw = new DatabaseSync(dbPath);
        try {
          const cols = raw.prepare('PRAGMA table_info(users)').all().map((c) => c.name);
          assert.ok(cols.includes('group_id') && cols.includes('group_expires_at') && cols.includes('email_verified_at'));
          const indexes = raw
            .prepare("SELECT name FROM sqlite_master WHERE type = 'index'")
            .all()
            .map((r) => r.name);
          assert.ok(indexes.includes('idx_users_group_id'), 'legacy migration must create idx_users_group_id');
          assert.ok(
            indexes.includes('idx_monthly_relay_usage_month_user'),
            'legacy migration must create idx_monthly_relay_usage_month_user',
          );
        } finally {
          raw.close();
        }
        assert.equal(await store.countUsersInGroup('grp_default'), 1);
        assert.equal((await store.countUsersByGroup()).get('grp_default'), 1);
      } finally {
        await store.close();
      }
      // Idempotent reopen after migration must succeed without errors
      const reopened = new SqliteStore({ path: dbPath });
      try {
        assert.equal(await reopened.countUsersInGroup('grp_default'), 1);
      } finally {
        await reopened.close();
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('legacy networks receive RTT defaults and a seven-day invite grace period', async (t) => {
    const now = Date.now();
    t.mock.timers.enable({ apis: ['Date'], now });
    const dir = tmpDir('net-rtt-migrate');
    const dbPath = path.join(dir, 'legacy.db');
    const legacy = new DatabaseSync(dbPath);
    try {
      legacy.exec(`
        CREATE TABLE networks (
          id TEXT PRIMARY KEY,
          owner_id TEXT NOT NULL,
          name TEXT NOT NULL,
          admission_mode TEXT NOT NULL CHECK (admission_mode IN ('key','manual','both')),
          join_key_enc TEXT NOT NULL,
          max_peers INTEGER NOT NULL CHECK (max_peers BETWEEN 1 AND 64),
          created_at TEXT NOT NULL
        );
        INSERT INTO networks (id, owner_id, name, admission_mode, join_key_enc, max_peers, created_at)
        VALUES ('netlegacy1', 'legacy-owner', 'old net', 'key', 'not-a-real-ciphertext', 8, '2026-01-01T00:00:00.000Z');
      `);
    } finally {
      legacy.close();
    }
    const store = new SqliteStore({ path: dbPath });
    try {
      const net = await store.getNetwork('netlegacy1');
      assert.ok(net !== null);
      assert.equal(net.maxPeers, 8);
      assert.equal(net.peerDirectMaxRttMs, 300, '旧行由列默认值回落 300ms');
      assert.equal(net.joinKeyExpiresAt, new Date(now + 7 * 86400_000).toISOString());
      assert.equal(net.joinKeyMaxUses, 10);
      assert.equal(net.joinKeyUses, 0);
      const raw = new DatabaseSync(dbPath);
      try {
        const cols = raw.prepare('PRAGMA table_info(networks)').all().map((c) => c.name);
        assert.ok(cols.includes('peer_direct_max_rtt_ms'));
      } finally {
        raw.close();
      }
    } finally {
      await store.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('默认组与 system_settings 双向同步', async () => {
    const store = freshStore({ allowSignup: false, maxNetworksPerUser: 4, defaultMaxPeers: 8, relayRateKbps: 512 });
    try {
      await store.updateSettings({ maxNetworksPerUser: 9, defaultMaxPeers: 10 });
      const def = await store.getUserGroupByCode('default');
      assert.equal(def.maxNetworks, 9);
      assert.equal(def.maxPeersPerNetwork, 10);
      assert.equal(def.relayRateKbps, 512);
      await store.updateUserGroup(def.id, { relayRateKbps: 1024 });
      assert.equal((await store.getSettings()).relayRateKbps, 1024);
      const vip = await store.createUserGroup({
        code: 'vip',
        name: 'VIP',
        isDefault: true,
        maxNetworks: 50,
        maxPeersPerNetwork: 32,
        relayRateKbps: 8192,
        monthlyRelayQuotaBytes: 10_000_000_000,
      });
      assert.equal(vip.isDefault, true);
      assert.equal((await store.getUserGroupByCode('default')).isDefault, false);
      const settings = await store.getSettings();
      assert.equal(settings.maxNetworksPerUser, 50);
      assert.equal(settings.defaultMaxPeers, 32);
      assert.equal(settings.relayRateKbps, 8192);
      await store.updateUserGroup(def.id, { isDefault: true });
      assert.equal((await store.getSettings()).maxNetworksPerUser, 9);
    } finally {
      await store.close();
    }
  });

  test('GC-2-fix1 扩展设置：getExtendedSettings 全 14 键（含 tls_*）；updateExtendedSettings 部分更新 + sessionTtlDays 钳位', async () => {
    const store = freshStore({ allowSignup: false, maxNetworksPerUser: 4, defaultMaxPeers: 8, relayRateKbps: 512 });
    try {
      const ext = await store.getExtendedSettings();
      assert.deepEqual(ext, {
        allowSignup: false,
        maxNetworksPerUser: 4,
        defaultMaxPeers: 8,
        relayRateKbps: 512,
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
      });
      const updated = await store.updateExtendedSettings({
        requireEmailVerification: true,
        publicUrl: 'https://gw.example.com',
        sessionTtlDays: 14,
        smtpConfigEnc: 'v1:aa:bb:cc',
        adminApiKeyHash: 'hash-abc',
        adminApiKeyPrefix: 'zr_abcd',
        adminApiKeyCreatedAt: '2026-11-13T00:00:00.000Z',
        tlsEnabled: true,
        tlsCertFile: 'cert.pem',
        tlsKeyFile: 'key.pem',
      });
      assert.deepEqual(updated, {
        ...ext,
        requireEmailVerification: true,
        publicUrl: 'https://gw.example.com',
        sessionTtlDays: 14,
        smtpConfigEnc: 'v1:aa:bb:cc',
        adminApiKeyHash: 'hash-abc',
        adminApiKeyPrefix: 'zr_abcd',
        adminApiKeyCreatedAt: '2026-11-13T00:00:00.000Z',
        tlsEnabled: true,
        tlsCertFile: 'cert.pem',
        tlsKeyFile: 'key.pem',
      });
      assert.equal((await store.updateExtendedSettings({ tlsEnabled: false })).tlsEnabled, false);
      assert.equal((await store.updateExtendedSettings({ tlsEnabled: null })).tlsEnabled, null);
      const nulled = await store.updateExtendedSettings({ publicUrl: null, smtpConfigEnc: null });
      assert.equal(nulled.publicUrl, null);
      assert.equal(nulled.smtpConfigEnc, null);
      assert.equal(nulled.adminApiKeyHash, 'hash-abc');
      assert.equal((await store.updateExtendedSettings({ sessionTtlDays: 0 })).sessionTtlDays, 1);
      assert.equal((await store.updateExtendedSettings({ sessionTtlDays: 500 })).sessionTtlDays, 90);
      const base = await store.getSettings();
      assert.deepEqual(base, { allowSignup: false, maxNetworksPerUser: 4, defaultMaxPeers: 8, relayRateKbps: 512 });
      assert.ok(!('adminApiKeyHash' in base) && !('sessionTtlDays' in base));
    } finally {
      await store.close();
    }
  });

  test('GC-2-fix1 扩展设置与默认组双向同步：活跃默认组非 grp_default 时也写对组', async () => {
    const store = freshStore({ allowSignup: false, maxNetworksPerUser: 4, defaultMaxPeers: 8, relayRateKbps: 512 });
    try {
      const vip = await store.createUserGroup({ code: 'vip', name: 'VIP', isDefault: true, maxNetworks: 50, maxPeersPerNetwork: 32, relayRateKbps: 8192 });
      assert.equal((await store.getUserGroupByCode('default')).isDefault, false);
      await store.updateExtendedSettings({ maxNetworksPerUser: 60, sessionTtlDays: 30 });
      const vipAfter = await store.getUserGroup(vip.id);
      assert.equal(vipAfter.maxNetworks, 60);
      assert.equal(vipAfter.maxPeersPerNetwork, 32);
      assert.equal(vipAfter.relayRateKbps, 8192);
      assert.equal((await store.getExtendedSettings()).sessionTtlDays, 30);
    } finally {
      await store.close();
    }
  });

  test('GC-2-fix1 新组升为默认后：createUser 自动归入；配额失效回退当前 is_default 组；重开不复活第二个默认组', async () => {
    const dir = tmpDir('gc2-default-follow');
    const dbPath = path.join(dir, 'gw.db');
    let store = new SqliteStore({ path: dbPath, seed: { allowSignup: false, maxNetworksPerUser: 3, defaultMaxPeers: 8, relayRateKbps: 512 } });
    let vipId;
    let defaultId;
    try {
      const vip = await store.createUserGroup({ code: 'vip', name: 'VIP', isDefault: true, maxNetworks: 77, maxPeersPerNetwork: 40, relayRateKbps: 16384 });
      vipId = vip.id;
      defaultId = (await store.getUserGroupByCode('default')).id;
      assert.equal((await store.getUserGroup(defaultId)).isDefault, false);

      const newcomer = await store.createUser({ email: 'newcomer@local', passwordHash: 'h', role: 'user' });
      assert.equal(newcomer.groupId, vipId);
      const explicit = await store.createUser({ email: 'explicit@local', passwordHash: 'h', role: 'user', groupId: defaultId });
      assert.equal(explicit.groupId, defaultId);
      await rejectsCode(store.createUser({ email: 'badgroup@local', passwordHash: 'h', role: 'user', groupId: 'grp_missing' }), 'group-not-found');

      await store.updateUserByAdmin(explicit.id, { groupExpiresAt: '2020-01-01T00:00:00.000Z' });
      const quota = await store.resolveEffectiveUserQuota(explicit.id);
      assert.equal(quota.isExpiredFallback, true);
      assert.equal(quota.assignedGroupId, defaultId);
      assert.equal(quota.group.code, 'vip');
      for (let i = 0; i < 4; i++) {
        await store.createNetwork({ ownerId: explicit.id, name: `n${i}`, admissionMode: 'manual', joinKeyEnc: 'enc', maxPeers: 2 });
      }
    } finally {
      await store.close();
    }

    // 重开时 vip 仍是活跃默认组，绝不能再插入一个 is_default=1 的 grp_default
    const raw = new DatabaseSync(dbPath);
    try {
      raw.prepare('DELETE FROM user_groups WHERE id = ?').run(defaultId);
    } finally {
      raw.close();
    }
    store = new SqliteStore({ path: dbPath });
    try {
      const groups = await store.listUserGroups();
      assert.deepEqual(groups.map((g) => g.code), ['vip'], 'grp_default 行已删则重开不复活');
      assert.deepEqual(groups.filter((g) => g.isDefault).map((g) => g.id), [vipId], '重开不得出现第二个默认组');
      const after = await store.createUser({ email: 'post-reopen@local', passwordHash: 'h', role: 'user' });
      assert.equal(after.groupId, vipId);
    } finally {
      await store.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('GC-2-fix1 PC-07 风格：删掉 relay_rate_kbps 后重开，活跃默认组的该配额同步补齐', async () => {
    const dir = tmpDir('gc2-pc07-refill');
    const dbPath = path.join(dir, 'gw.db');
    let store = new SqliteStore({ path: dbPath, seed: { allowSignup: false, maxNetworksPerUser: 3, defaultMaxPeers: 8, relayRateKbps: 512 } });
    let vipId;
    try {
      const vip = await store.createUserGroup({ code: 'vip', name: 'VIP', isDefault: true, maxNetworks: 9, maxPeersPerNetwork: 9, relayRateKbps: 7777 });
      vipId = vip.id;
    } finally {
      await store.close();
    }
    const raw = new DatabaseSync(dbPath);
    try {
      raw.prepare('DELETE FROM system_settings WHERE key = ?').run('relay_rate_kbps');
    } finally {
      raw.close();
    }
    store = new SqliteStore({ path: dbPath });
    try {
      assert.equal((await store.getSettings()).relayRateKbps, 4096, '缺键按 DEFAULT_SETTINGS 补齐');
      const vipAfter = await store.getUserGroup(vipId);
      assert.equal(vipAfter.relayRateKbps, 4096);
      assert.equal(vipAfter.maxNetworks, 9);
      assert.equal((await store.getUserGroupByCode('default')).relayRateKbps, 512);
    } finally {
      await store.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('用户组 CRUD：字段校验、code 唯一、禁删默认组、在用组与 group-not-found', async () => {
    const store = freshStore();
    try {
      await assert.rejects(
        store.createUserGroup({ code: 'UPPER', name: 'x', maxNetworks: 1, maxPeersPerNetwork: 2, relayRateKbps: 64 }),
        /group code/,
      );
      await assert.rejects(
        store.createUserGroup({ code: 'ok1', name: '', maxNetworks: 1, maxPeersPerNetwork: 2, relayRateKbps: 64 }),
        /group name/,
      );
      await assert.rejects(
        store.createUserGroup({ code: 'ok2', name: 'x', maxNetworks: 0, maxPeersPerNetwork: 2, relayRateKbps: 64 }),
        /maxNetworks/,
      );
      await assert.rejects(
        store.createUserGroup({ code: 'ok3', name: 'x', maxNetworks: 1, maxPeersPerNetwork: 1, relayRateKbps: 64 }),
        /maxPeersPerNetwork/,
      );
      await assert.rejects(
        store.createUserGroup({ code: 'ok4', name: 'x', maxNetworks: 1, maxPeersPerNetwork: 2, relayRateKbps: 63 }),
        /relayRateKbps/,
      );
      await assert.rejects(
        store.createUserGroup({ code: 'ok5', name: 'x', maxNetworks: 1, maxPeersPerNetwork: 2, relayRateKbps: 64, monthlyRelayQuotaBytes: 0 }),
        /monthlyRelayQuotaBytes/,
      );

      const pro = await store.createUserGroup({ code: 'pro', name: '专业版', description: '付费用户', maxNetworks: 10, maxPeersPerNetwork: 16, relayRateKbps: 4096 });
      assert.match(pro.id, /^grp_[0-9a-f]{16}$/);
      assert.equal((await store.getUserGroupByCode('pro')).id, pro.id);
      assert.equal(await store.getUserGroupByCode('missing'), null);
      await rejectsCode(
        store.createUserGroup({ code: 'pro', name: '重复', maxNetworks: 1, maxPeersPerNetwork: 2, relayRateKbps: 64 }),
        'duplicate-group-code',
      );
      await rejectsCode(store.updateUserGroup('grp_missing', { name: 'x' }), 'group-not-found');
      await assert.rejects(store.updateUserGroup(pro.id, { maxNetworks: 1000 }), /maxNetworks/);
      const renamed = await store.updateUserGroup(pro.id, { name: 'Pro', monthlyRelayQuotaBytes: null });
      assert.equal(renamed.name, 'Pro');
      assert.equal(renamed.monthlyRelayQuotaBytes, null);

      const def = await store.getUserGroupByCode('default');
      await rejectsCode(store.deleteUserGroup(def.id), 'cannot-delete-default-group');
      const member = await store.createUser({ email: 'm@local', passwordHash: 'h', role: 'user', groupId: pro.id });
      await rejectsCode(store.deleteUserGroup(pro.id), 'group-in-use');
      await rejectsCode(store.deleteUserGroup('grp_missing'), 'group-not-found');
      await store.updateUserByAdmin(member.id, { groupId: def.id });
      await store.deleteUserGroup(pro.id);
      assert.equal(await store.getUserGroup(pro.id), null);
    } finally {
      await store.close();
    }
  });

  test('groupExpiresAt 到期自动回退默认组；建网配额走有效组；resolveNetworkEffectiveQuota', async () => {
    const store = freshStore({ allowSignup: false, maxNetworksPerUser: 3, defaultMaxPeers: 8, relayRateKbps: 512 });
    try {
      const vip = await store.createUserGroup({ code: 'vip', name: 'VIP', maxNetworks: 99, maxPeersPerNetwork: 32, relayRateKbps: 8192 });
      const user = await store.createUser({ email: 'u@local', passwordHash: 'h', role: 'user', groupId: vip.id });
      const T0 = Date.parse('2026-11-01T00:00:00.000Z');

      await store.updateUserByAdmin(user.id, { groupExpiresAt: '2026-11-02T00:00:00.000Z' });
      let quota = await store.resolveEffectiveUserQuota(user.id, T0);
      assert.equal(quota.isExpiredFallback, false);
      assert.equal(quota.group.code, 'vip');
      assert.equal(quota.assignedGroupId, vip.id);
      assert.equal(quota.groupExpiresAt, '2026-11-02T00:00:00.000Z');
      assert.equal(quota.yearMonth, '2026-11');
      assert.equal(quota.monthlyRelayUsedBytes, 0);

      quota = await store.resolveEffectiveUserQuota(user.id, Date.parse('2026-11-02T00:00:01.000Z'));
      assert.equal(quota.isExpiredFallback, true);
      assert.equal(quota.group.code, 'default');
      assert.equal(quota.group.maxNetworks, 3);
      assert.equal(quota.assignedGroupId, vip.id);

      for (let i = 0; i < 3; i++) {
        await store.createNetwork({ ownerId: user.id, name: `n${i}`, admissionMode: 'key', joinKeyEnc: 'e', maxPeers: 4 });
      }
      await store.updateUserByAdmin(user.id, { groupExpiresAt: '2020-01-01T00:00:00.000Z' });
      await rejectsCode(
        store.createNetwork({ ownerId: user.id, name: 'n3', admissionMode: 'key', joinKeyEnc: 'e', maxPeers: 4 }),
        'quota-exceeded',
      );

      await store.updateUserByAdmin(user.id, { groupExpiresAt: null });
      quota = await store.resolveEffectiveUserQuota(user.id);
      assert.equal(quota.isExpiredFallback, false);
      assert.equal(quota.group.code, 'vip');
      const nets = await store.listNetworksByOwner(user.id);
      const netQuota = await store.resolveNetworkEffectiveQuota(nets[0].id, T0);
      assert.equal(netQuota.group.code, 'vip');
      assert.equal(netQuota.assignedGroupId, vip.id);
      await rejectsCode(store.resolveNetworkEffectiveQuota('nope0000'), 'network-not-found');
      await rejectsCode(store.resolveEffectiveUserQuota('ghost'), 'user-not-found');
    } finally {
      await store.close();
    }
  });

  test('GC-fix-batch1 R1：maxPeersCap 压低入网与 approve 的有效席位上限（低于网络 maxPeers 时原子拒绝）', async () => {
    const store = freshStore({ allowSignup: false, maxNetworksPerUser: 3, defaultMaxPeers: 8, relayRateKbps: 512 });
    try {
      const admin = await store.createUser({ email: 'cap-admin@local', passwordHash: 'h', role: 'admin' });
      const net = await store.createNetwork({ ownerId: admin.id, name: 'cap-net', admissionMode: 'both', joinKeyEnc: 'enc', maxPeers: 4 });
      const attempt = (nodeId, matched, cap) =>
        store.upsertMemberJoinAttempt({
          verifiedJoinKeyEnc: net.joinKeyEnc,
          networkId: net.id,
          nodeId,
          name: `node-${nodeId}`,
          publicKeyHex: `${nodeId}pub`,
          joinKeyMatched: matched,
          ...(cap !== undefined ? { maxPeersCap: cap } : {}),
        });
      assert.equal((await attempt('caaaaaaa', true, 2))?.status, 'authorized');
      assert.equal((await attempt('cbbbbbbb', true, 2))?.status, 'authorized');
      await rejectsCode(attempt('cccccccc', true, 2), 'limit-reached');
      assert.equal((await attempt('cccccccc', false))?.status, 'pending');
      await rejectsCode(store.transitionMemberStatus(net.id, 'cccccccc', 'approve', 2), 'limit-reached');
      assert.equal((await attempt('cddddddd', false))?.status, 'pending');
      await rejectsCode(attempt('cddddddd', true, 2), 'limit-reached');
      assert.equal((await store.transitionMemberStatus(net.id, 'cccccccc', 'approve'))?.status, 'authorized');
      assert.equal((await attempt('cddddddd', true))?.status, 'authorized');
      await rejectsCode(attempt('ceeeeeee', true), 'limit-reached');
    } finally {
      await store.close();
    }
  });

  test('GC-fix-batch1 R3：groupId null 绑定当前活跃默认组——切换默认组后 createUser / updateUserByAdmin 跟随新默认组', async () => {
    const store = freshStore({ allowSignup: false, maxNetworksPerUser: 3, defaultMaxPeers: 8, relayRateKbps: 512 });
    try {
      const vip = await store.createUserGroup({ code: 'r3vip', name: 'VIP', isDefault: true, maxNetworks: 5, maxPeersPerNetwork: 5, relayRateKbps: 64 });
      assert.equal(vip.isDefault, true);
      assert.equal((await store.getUserGroupByCode('default'))?.isDefault, false);
      const byNull = await store.createUser({ email: 'r3-null@local', passwordHash: 'h', role: 'user', groupId: null });
      assert.equal(byNull.groupId, vip.id);
      const byUndefined = await store.createUser({ email: 'r3-undef@local', passwordHash: 'h', role: 'user' });
      assert.equal(byUndefined.groupId, vip.id);
      const member = await store.createUser({ email: 'r3-member@local', passwordHash: 'h', role: 'user', groupId: 'grp_default' });
      assert.equal((await store.updateUserByAdmin(member.id, { groupId: null })).groupId, vip.id);
      assert.equal((await store.updateUserByAdmin(member.id, { emailVerifiedAt: '2026-11-14T00:00:00.000Z' })).groupId, vip.id);
      const def = await store.getUserGroupByCode('default');
      await store.updateUserGroup(def.id, { isDefault: true });
      assert.equal((await store.updateUserByAdmin(member.id, { groupId: null })).groupId, def.id);
    } finally {
      await store.close();
    }
  });

  test('last-admin：停用/降级/删除唯一活跃管理员全部拦截；有两个活跃管理员时可操作其一', async () => {
    const store = freshStore();
    try {
      const sole = await store.createUser({ email: 'sole@local', passwordHash: 'h', role: 'admin' });
      await rejectsCode(store.setUserActive(sole.id, false), 'last-admin');
      await rejectsCode(store.updateUserByAdmin(sole.id, { active: false }), 'last-admin');
      await rejectsCode(store.updateUserByAdmin(sole.id, { role: 'user' }), 'last-admin');
      await rejectsCode(store.deleteUser(sole.id), 'last-admin');
      const vip = await store.createUserGroup({ code: 'g2', name: 'G2', maxNetworks: 2, maxPeersPerNetwork: 4, relayRateKbps: 64 });
      const patched = await store.updateUserByAdmin(sole.id, { groupId: vip.id, emailVerifiedAt: '2026-11-01T00:00:00.000Z' });
      assert.equal(patched.groupId, vip.id);
      assert.equal(patched.emailVerifiedAt, '2026-11-01T00:00:00.000Z');
      await rejectsCode(store.updateUserByAdmin(sole.id, { groupId: 'grp_missing' }), 'group-not-found');

      const second = await store.createUser({ email: 'second@local', passwordHash: 'h', role: 'admin' });
      await store.setUserActive(sole.id, false);
      assert.equal((await store.findUserById(sole.id)).active, false);
      await rejectsCode(store.setUserActive(second.id, false), 'last-admin');
      await store.setUserActive(sole.id, true);
      await store.updateUserByAdmin(second.id, { role: 'user' });
      assert.equal((await store.findUserById(second.id)).role, 'user');
    } finally {
      await store.close();
    }
  });

  test('updateUserPassword 保留 keepTokenHash 会话并吊销他端；updateUserEmail / deleteAllUserSessions', async () => {
    const store = freshStore();
    try {
      const u = await store.createUser({ email: 'p@local', passwordHash: 'old', role: 'user' });
      const keep = await store.createSession(u.id, 3_600_000);
      const other = await store.createSession(u.id, 3_600_000);
      await store.updateUserPassword(u.id, 'new-hash', keep.tokenHash);
      assert.equal((await store.findUserById(u.id)).passwordHash, 'new-hash');
      assert.ok(await store.getSessionUser(keep.tokenHash, Date.now()), 'keepTokenHash 会话保留');
      assert.equal(await store.getSessionUser(other.tokenHash, Date.now()), null, '他端会话吊销');
      const s2 = await store.createSession(u.id, 3_600_000);
      await store.updateUserPassword(u.id, 'newer-hash');
      assert.equal(await store.getSessionUser(s2.tokenHash, Date.now()), null);
      await rejectsCode(store.updateUserPassword('ghost', 'x'), 'user-not-found');
      const s3 = await store.createSession(u.id, 3_600_000);
      const s4 = await store.createSession(u.id, 3_600_000);
      assert.equal(await store.deleteAllUserSessions(u.id, s3.tokenHash), 1);
      assert.ok(await store.getSessionUser(s3.tokenHash, Date.now()));
      assert.equal(await store.getSessionUser(s4.tokenHash, Date.now()), null);
      await rejectsCode(store.deleteAllUserSessions('ghost'), 'user-not-found');
      await store.createUser({ email: 'taken@local', passwordHash: 'h', role: 'user' });
      await rejectsCode(store.updateUserEmail(u.id, 'taken@local', null), 'duplicate-email');
      const moved = await store.updateUserEmail(u.id, 'moved@local', '2026-11-10T00:00:00.000Z');
      assert.equal(moved.email, 'moved@local');
      assert.equal(moved.emailVerifiedAt, '2026-11-10T00:00:00.000Z');
      const same = await store.updateUserEmail(u.id, 'moved@local', null);
      assert.equal(same.emailVerifiedAt, null);
      await rejectsCode(store.updateUserEmail('ghost', 'x@local', null), 'user-not-found');
    } finally {
      await store.close();
    }
  });

  test('flushMemberTelemetry 月度字节：同 owner 多网络跨月累计；零/负增量不产生月度行', async () => {
    const store = freshStore({ allowSignup: false, maxNetworksPerUser: 3, defaultMaxPeers: 8, relayRateKbps: 512 });
    try {
      await store.ensureBootstrapAdmin({ email: 'a@local', password: 'admin-pass' });
      const admin = await store.findUserByEmail('a@local');
      const n1 = await store.createNetwork({ ownerId: admin.id, name: 'n1', admissionMode: 'key', joinKeyEnc: 'e', maxPeers: 4 });
      const n2 = await store.createNetwork({ ownerId: admin.id, name: 'n2', admissionMode: 'key', joinKeyEnc: 'e', maxPeers: 4 });
      await store.upsertMemberJoinAttempt({ networkId: n1.id, nodeId: 'aa11aaaa', publicKeyHex: 'aa11aaaapub', joinKeyMatched: true, verifiedJoinKeyEnc: n1.joinKeyEnc });
      await store.upsertMemberJoinAttempt({ networkId: n2.id, nodeId: 'bb22bbbb', publicKeyHex: 'bb22bbbbpub', joinKeyMatched: true, verifiedJoinKeyEnc: n2.joinKeyEnc });

      await store.flushMemberTelemetry([
        { networkId: n1.id, nodeId: 'aa11aaaa', relayBytesDelta: 100, lastSeenAt: '2026-10-05T00:00:00.000Z' },
        { networkId: n2.id, nodeId: 'bb22bbbb', relayBytesDelta: 150, lastSeenAt: '2026-10-25T00:00:00.000Z' },
        { networkId: n1.id, nodeId: 'aa11aaaa', relayBytesDelta: 200, lastSeenAt: '2026-11-01T12:00:00.000Z' },
      ]);
      assert.equal(await store.getMonthlyRelayUsage(admin.id, '2026-10'), 250);
      assert.equal(await store.getMonthlyRelayUsage(admin.id, '2026-11'), 200);
      assert.equal(await store.getMonthlyRelayUsage(admin.id, '2026-09'), 0);

      await store.flushMemberTelemetry([
        { networkId: n1.id, nodeId: 'aa11aaaa', relayBytesDelta: 5 },
        { networkId: n1.id, nodeId: 'aa11aaaa', relayBytesDelta: 0, lastSeenAt: '2026-09-01T00:00:00.000Z' },
      ]);
      const nowMonth = new Date().toISOString().slice(0, 7);
      const explicitMonths = { '2026-10': 250, '2026-11': 200 };
      const expectedNowMonth = 5 + (explicitMonths[nowMonth] ?? 0);
      assert.equal(await store.getMonthlyRelayUsage(admin.id, nowMonth), expectedNowMonth);
      const quota = await store.resolveEffectiveUserQuota(admin.id);
      assert.equal(quota.monthlyRelayUsedBytes, expectedNowMonth);
      assert.equal(quota.yearMonth, nowMonth);
    } finally {
      await store.close();
    }
  });

  test('email OTP：冷却拦截、5 次错输永久锁定（正确码也拒）、一次消费、过期清理', async () => {
    const store = freshStore();
    try {
      const T0 = Date.parse('2026-11-10T00:00:00.000Z');
      const email = '  User@Example.COM ';
      const issued = await store.issueEmailOtp({ email, purpose: 'reset_password', codeHash: 'hash-1', ttlMs: 600_000, cooldownMs: 60_000, nowMs: T0 });
      assert.equal(issued.email, 'user@example.com');
      assert.equal(issued.expiresAt, '2026-11-10T00:10:00.000Z');
      assert.equal(issued.cooldownUntil, '2026-11-10T00:01:00.000Z');
      await rejectsCode(store.issueEmailOtp({ email, purpose: 'reset_password', codeHash: 'x', ttlMs: 600_000, cooldownMs: 60_000, nowMs: T0 + 30_000 }), 'otp-cooldown');
      const second = await store.issueEmailOtp({ email, purpose: 'reset_password', codeHash: 'hash-2', ttlMs: 600_000, cooldownMs: 60_000, nowMs: T0 + 61_000 });
      assert.notEqual(second.id, issued.id);
      await rejectsCode(store.verifyAndConsumeEmailOtp({ email, purpose: 'reset_password', codeHash: 'hash-1', maxAttempts: 5, nowMs: T0 + 62_000 }), 'otp-invalid');
      await store.issueEmailOtp({ email, purpose: 'signup', codeHash: 'hash-s', ttlMs: 600_000, cooldownMs: 60_000, nowMs: T0 + 62_000 });
      for (let i = 0; i < 3; i++) {
        await rejectsCode(store.verifyAndConsumeEmailOtp({ email, purpose: 'reset_password', codeHash: `wrong-${i}`, maxAttempts: 5, nowMs: T0 + 62_000 }), 'otp-invalid');
      }
      await rejectsCode(store.verifyAndConsumeEmailOtp({ email, purpose: 'reset_password', codeHash: 'wrong-3', maxAttempts: 5, nowMs: T0 + 62_000 }), 'otp-locked');
      await rejectsCode(store.verifyAndConsumeEmailOtp({ email, purpose: 'reset_password', codeHash: 'hash-2', maxAttempts: 5, nowMs: T0 + 62_000 }), 'otp-locked');
      await store.issueEmailOtp({ email, purpose: 'reset_password', codeHash: 'hash-3', ttlMs: 600_000, cooldownMs: 60_000, nowMs: T0 + 123_000 });
      await store.verifyAndConsumeEmailOtp({ email, purpose: 'reset_password', codeHash: 'hash-3', maxAttempts: 5, nowMs: T0 + 124_000 });
      await rejectsCode(store.verifyAndConsumeEmailOtp({ email, purpose: 'reset_password', codeHash: 'hash-3', maxAttempts: 5, nowMs: T0 + 125_000 }), 'otp-invalid');
      await store.issueEmailOtp({ email: 'p@local', purpose: 'signup', codeHash: 'h', ttlMs: 1_000, cooldownMs: 0, nowMs: T0 });
      assert.equal(await store.pruneExpiredOtps(T0), 0);
      assert.equal(await store.pruneExpiredOtps(T0 + 1_000), 1);
      assert.equal(await store.pruneExpiredOtps(T0 + 724_000), 4);
      assert.equal(await store.pruneExpiredOtps(T0 + 724_000), 0);
    } finally {
      await store.close();
    }
  });
});

describe('PAS-1a：decideJoinAttempt 重连防复活、manual 强审批与 verifyGatewayLeaveSignature', () => {
  test('decideJoinAttempt：isReconnect=true 时成员缺失或 revoked 一律返回 removed', () => {
    assert.equal(
      decideJoinAttempt({
        admissionMode: 'both',
        maxPeers: 4,
        capacityUsed: 0,
        joinKeyMatched: true,
        existing: null,
        incomingPublicKeyHex: 'aa'.repeat(32),
        isReconnect: true,
      }),
      'removed',
    );
    assert.equal(
      decideJoinAttempt({
        admissionMode: 'manual',
        maxPeers: 4,
        capacityUsed: 0,
        joinKeyMatched: false,
        existing: { status: 'revoked', publicKeyHex: 'aa'.repeat(32) },
        incomingPublicKeyHex: 'aa'.repeat(32),
        isReconnect: true,
      }),
      'removed',
    );
    assert.equal(
      decideJoinAttempt({
        admissionMode: 'manual',
        maxPeers: 4,
        capacityUsed: 1,
        joinKeyMatched: false,
        existing: { status: 'authorized', publicKeyHex: 'aa'.repeat(32) },
        incomingPublicKeyHex: 'aa'.repeat(32),
        isReconnect: true,
      }),
      'keep',
    );
    assert.equal(
      decideJoinAttempt({
        admissionMode: 'both',
        maxPeers: 4,
        capacityUsed: 1,
        joinKeyMatched: false,
        existing: { status: 'paused', publicKeyHex: 'aa'.repeat(32) },
        incomingPublicKeyHex: 'aa'.repeat(32),
        isReconnect: true,
      }),
      'keep',
    );
  });

  test('decideJoinAttempt：manual 模式下非重连（含带有效口令）已授权成员也回退 pending', () => {
    assert.equal(
      decideJoinAttempt({
        admissionMode: 'manual',
        maxPeers: 4,
        capacityUsed: 1,
        joinKeyMatched: true,
        existing: { status: 'authorized', publicKeyHex: 'bb'.repeat(32) },
        incomingPublicKeyHex: 'bb'.repeat(32),
        isReconnect: false,
      }),
      'pending',
    );
    assert.equal(
      decideJoinAttempt({
        admissionMode: 'manual',
        maxPeers: 4,
        capacityUsed: 0,
        joinKeyMatched: true,
        existing: null,
        incomingPublicKeyHex: 'cc'.repeat(32),
        isReconnect: false,
      }),
      'pending',
    );
    assert.equal(
      decideJoinAttempt({
        admissionMode: 'both',
        maxPeers: 4,
        capacityUsed: 1,
        joinKeyMatched: false,
        existing: { status: 'authorized', publicKeyHex: 'dd'.repeat(32) },
        incomingPublicKeyHex: 'dd'.repeat(32),
        isReconnect: false,
      }),
      'keep',
    );
  });

  test('decideJoinAttempt：已有非 revoked 成员无口令换钥（key/both/manual 全模式全状态）一律返回 reject', () => {
    for (const admissionMode of ['key', 'both', 'manual']) {
      for (const status of ['authorized', 'paused', 'pending', 'mismatch']) {
        assert.equal(
          decideJoinAttempt({
            admissionMode,
            maxPeers: 4,
            capacityUsed: 1,
            joinKeyMatched: false,
            existing: { status, publicKeyHex: 'aa'.repeat(32) },
            incomingPublicKeyHex: 'bb'.repeat(32),
          }),
          'reject',
          `expected reject for mode=${admissionMode}, status=${status}, joinKeyMatched=false`,
        );
      }
    }
    assert.equal(
      decideJoinAttempt({
        admissionMode: 'manual',
        maxPeers: 4,
        capacityUsed: 1,
        joinKeyMatched: true,
        existing: { status: 'paused', publicKeyHex: 'aa'.repeat(32) },
        incomingPublicKeyHex: 'bb'.repeat(32),
      }),
      'mismatch',
    );
    assert.equal(
      decideJoinAttempt({
        admissionMode: 'both',
        maxPeers: 2,
        capacityUsed: 2,
        joinKeyMatched: true,
        existing: { status: 'pending', publicKeyHex: 'aa'.repeat(32) },
        incomingPublicKeyHex: 'bb'.repeat(32),
      }),
      'limit-reached',
    );
  });

  test('SqliteStore.upsertMemberJoinAttempt：重连遇删行/revoked 抛 member-removed；manual 显式重加转 pending 并刷新 createdAt', async () => {
    const dir = tmpDir('pas1a');
    const dbPath = path.join(dir, 'gateway.db');
    const s = new SqliteStore({
      path: dbPath,
      seed: { allowSignup: false, maxNetworksPerUser: 4, defaultMaxPeers: 4, relayRateKbps: 2048 },
    });
    try {
      const owner = await s.createUser({ email: 'owner@local', passwordHash: TENANT_HASH, role: 'admin' });
      const net = await s.createNetwork({
        ownerId: owner.id,
        name: 'pas1a-net',
        admissionMode: 'both',
        joinKeyEnc: 'enc',
        maxPeers: 4,
      });

      await rejectsCode(
        s.upsertMemberJoinAttempt({
          networkId: net.id,
          nodeId: '12345678',
          name: 'node-a',
          publicKeyHex: 'aa'.repeat(32),
          joinKeyMatched: true,
          isReconnect: true,
        }),
        'member-removed',
      );

      const joined = await s.upsertMemberJoinAttempt({
        verifiedJoinKeyEnc: net.joinKeyEnc,
        networkId: net.id,
        nodeId: '12345678',
        name: 'node-a',
        publicKeyHex: 'aa'.repeat(32),
        joinKeyMatched: true,
        isReconnect: false,
      });
      assert.equal(joined?.status, 'authorized');
      await s.updateNetwork(net.id, { admissionMode: 'manual' });
      await new Promise((r) => setTimeout(r, 15));
      const reExplicit = await s.upsertMemberJoinAttempt({
        networkId: net.id,
        nodeId: '12345678',
        name: 'node-a',
        publicKeyHex: 'aa'.repeat(32),
        joinKeyMatched: true,
        isReconnect: false,
      });
      assert.equal(reExplicit?.status, 'pending');
      assert.ok(reExplicit.createdAt > joined.createdAt, '重新入网应刷新 createdAt 标定本轮加入纪元');

      await s.transitionMemberStatus(net.id, '12345678', 'approve');
      const kept = await s.upsertMemberJoinAttempt({
        networkId: net.id,
        nodeId: '12345678',
        name: 'node-a',
        publicKeyHex: 'aa'.repeat(32),
        joinKeyMatched: false,
        isReconnect: true,
      });
      assert.equal(kept?.status, 'authorized');

      await s.removeMember(net.id, '12345678');
      await rejectsCode(
        s.upsertMemberJoinAttempt({
          networkId: net.id,
          nodeId: '12345678',
          name: 'node-a',
          publicKeyHex: 'aa'.repeat(32),
          joinKeyMatched: true,
          isReconnect: true,
        }),
        'member-removed',
      );

      await s.upsertMemberJoinAttempt({
        networkId: net.id,
        nodeId: '22345678',
        name: 'node-b',
        publicKeyHex: 'bb'.repeat(32),
        joinKeyMatched: false,
        isReconnect: false,
      });
      await s.transitionMemberStatus(net.id, '22345678', 'reject');
      await rejectsCode(
        s.upsertMemberJoinAttempt({
          networkId: net.id,
          nodeId: '22345678',
          name: 'node-b',
          publicKeyHex: 'bb'.repeat(32),
          joinKeyMatched: true,
          isReconnect: true,
        }),
        'member-removed',
      );
    } finally {
      await s.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('verifyGatewayLeaveSignature：合法签名通过，篡改/错密钥/畸形输入全部返回 false', () => {
    const kp1 = generateKeyPairSync('ed25519');
    const kp2 = generateKeyPairSync('ed25519');
    const pub1 = kp1.publicKey.export({ format: 'der', type: 'spki' }).subarray(-32).toString('hex');
    const pub2 = kp2.publicKey.export({ format: 'der', type: 'spki' }).subarray(-32).toString('hex');
    const nodeId = createHash('sha256').update(Buffer.from(pub1, 'hex')).digest('hex').slice(0, 8);
    const networkId = '0123456789abcdef';
    const timestamp = Date.now();
    const signatureHex = sign(null, gatewayLeaveMessage(networkId, nodeId, timestamp), kp1.privateKey).toString('hex');

    assert.equal(
      verifyGatewayLeaveSignature({ networkId, nodeId, publicKeyHex: pub1, timestamp, signatureHex }),
      true,
    );
    assert.equal(
      verifyGatewayLeaveSignature({ networkId: 'fedcba9876543210', nodeId, publicKeyHex: pub1, timestamp, signatureHex }),
      false,
    );
    assert.equal(
      verifyGatewayLeaveSignature({ networkId, nodeId: '00000000', publicKeyHex: pub1, timestamp, signatureHex }),
      false,
    );
    assert.equal(
      verifyGatewayLeaveSignature({ networkId, nodeId, publicKeyHex: pub1, timestamp: timestamp + 1, signatureHex }),
      false,
    );
    assert.equal(
      verifyGatewayLeaveSignature({ networkId, nodeId, publicKeyHex: pub2, timestamp, signatureHex }),
      false,
    );
    assert.equal(
      verifyGatewayLeaveSignature({ networkId: 'bad', nodeId, publicKeyHex: pub1, timestamp, signatureHex }),
      false,
    );
    assert.equal(
      verifyGatewayLeaveSignature({ networkId, nodeId, publicKeyHex: pub1, timestamp: 1.5, signatureHex }),
      false,
    );
    assert.equal(
      verifyGatewayLeaveSignature({ networkId, nodeId, publicKeyHex: 'zz', timestamp, signatureHex }),
      false,
    );
    assert.equal(
      verifyGatewayLeaveSignature({ networkId, nodeId, publicKeyHex: pub1, timestamp, signatureHex: '00' }),
      false,
    );
  });
});

describe('T3 autoUpdateEnabled config & store persistence', () => {
  test('resolveGatewayConfig 解析 ZR_GATEWAY_AUTO_UPDATE（缺省 true，仅 false/0 关闭）', () => {
    assert.equal(resolveGatewayConfig({}).autoUpdateEnabled, true);
    assert.equal(resolveGatewayConfig({ ZR_GATEWAY_AUTO_UPDATE: 'true' }).autoUpdateEnabled, true);
    assert.equal(resolveGatewayConfig({ ZR_GATEWAY_AUTO_UPDATE: 'false' }).autoUpdateEnabled, false);
    assert.equal(resolveGatewayConfig({ ZR_GATEWAY_AUTO_UPDATE: '0' }).autoUpdateEnabled, false);
  });

  test('SqliteStore autoUpdateEnabled 默认 true、seed=false 覆写及热更新持久化', async () => {
    const dir = tmpDir('auto-update-store');
    const dbPath = path.join(dir, 'gw.sqlite');
    const s1 = new SqliteStore({ path: dbPath, seed: { autoUpdateEnabled: false } });
    try {
      const ext1 = await s1.getExtendedSettings();
      assert.equal(ext1.autoUpdateEnabled, false);
      const updated = await s1.updateExtendedSettings({ autoUpdateEnabled: true });
      assert.equal(updated.autoUpdateEnabled, true);
    } finally {
      await s1.close();
    }

    const s2 = new SqliteStore({ path: dbPath, seed: { autoUpdateEnabled: false } });
    try {
      const ext2 = await s2.getExtendedSettings();
      assert.equal(ext2.autoUpdateEnabled, true);
      await s2.updateExtendedSettings({ autoUpdateEnabled: false });
      assert.equal((await s2.getExtendedSettings()).autoUpdateEnabled, false);
    } finally {
      await s2.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('Slice 2 forceRelay store persistence', () => {
  test('SqliteStore forceRelay defaults false and persists across reopens (no DDL migration)', async () => {
    const dir = tmpDir('force-relay-store');
    const dbPath = path.join(dir, 'gw.sqlite');
    const s1 = new SqliteStore({ path: dbPath });
    try {
      const ext1 = await s1.getExtendedSettings();
      assert.equal(ext1.forceRelay, false);
      const updated = await s1.updateExtendedSettings({ forceRelay: true });
      assert.equal(updated.forceRelay, true);
    } finally {
      await s1.close();
    }

    const s2 = new SqliteStore({ path: dbPath });
    try {
      const ext2 = await s2.getExtendedSettings();
      assert.equal(ext2.forceRelay, true);
      await s2.updateExtendedSettings({ forceRelay: false });
      assert.equal((await s2.getExtendedSettings()).forceRelay, false);
    } finally {
      await s2.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('Slice 1 advancedTuning store persistence & validation', () => {
  test('parseStoredAdvancedTuning falls back on null, corrupt JSON, out-of-range, and cross-field violations', () => {
    assert.deepEqual(parseStoredAdvancedTuning(null), DEFAULT_ADVANCED_TUNING);
    assert.deepEqual(parseStoredAdvancedTuning('{not-json'), DEFAULT_ADVANCED_TUNING);
    assert.deepEqual(parseStoredAdvancedTuning('[]'), DEFAULT_ADVANCED_TUNING);

    const badFields = parseStoredAdvancedTuning(JSON.stringify({
      gateway: { defaultPeerDirectMaxRttMs: -5, maxSseStreamsPerUser: 99, wsMaxTargetBufferedKib: 1024 },
      peer: { directPromoteRatio: 0.755, sackCoalesceFrames: 0 },
    }));
    assert.equal(badFields.gateway.defaultPeerDirectMaxRttMs, DEFAULT_ADVANCED_TUNING.gateway.defaultPeerDirectMaxRttMs);
    assert.equal(badFields.gateway.maxSseStreamsPerUser, DEFAULT_ADVANCED_TUNING.gateway.maxSseStreamsPerUser);
    assert.equal(badFields.gateway.wsMaxTargetBufferedKib, 1024);
    assert.equal(badFields.peer.directPromoteRatio, 0.76);
    assert.equal(badFields.peer.sackCoalesceFrames, DEFAULT_ADVANCED_TUNING.peer.sackCoalesceFrames);

    const badCross = parseStoredAdvancedTuning(JSON.stringify({
      gateway: { wsPingIntervalMs: 20000, wsPongTimeoutMs: 15000 },
      peer: {
        p2pWindowMax: 64,
        p2pWindowInitial: 80,
        p2pWindowMin: 32,
        relayWindowMax: 128,
        relayWindowInitial: 256,
        relayHoldBaseMs: 60000,
        relayHoldMaxMs: 30000,
      },
    }));
    assert.equal(badCross.gateway.wsPingIntervalMs, DEFAULT_ADVANCED_TUNING.gateway.wsPingIntervalMs);
    assert.equal(badCross.gateway.wsPongTimeoutMs, DEFAULT_ADVANCED_TUNING.gateway.wsPongTimeoutMs);
    assert.equal(badCross.peer.p2pWindowMax, DEFAULT_ADVANCED_TUNING.peer.p2pWindowMax);
    assert.equal(badCross.peer.p2pWindowInitial, DEFAULT_ADVANCED_TUNING.peer.p2pWindowInitial);
    assert.equal(badCross.peer.p2pWindowMin, DEFAULT_ADVANCED_TUNING.peer.p2pWindowMin);
    assert.equal(badCross.peer.relayWindowMax, DEFAULT_ADVANCED_TUNING.peer.relayWindowMax);
    assert.equal(badCross.peer.relayWindowInitial, DEFAULT_ADVANCED_TUNING.peer.relayWindowInitial);
    assert.equal(badCross.peer.relayHoldBaseMs, DEFAULT_ADVANCED_TUNING.peer.relayHoldBaseMs);
    assert.equal(badCross.peer.relayHoldMaxMs, DEFAULT_ADVANCED_TUNING.peer.relayHoldMaxMs);
  });

  test('mergeAndValidateAdvancedTuning enforces bounds, rounding, cross-field invariants, and null reset', () => {
    const merged = mergeAndValidateAdvancedTuning(DEFAULT_ADVANCED_TUNING, {
      gateway: { wsPingIntervalMs: 12000, wsPongTimeoutMs: 25000, maxSseStreamsPerUser: 8 },
      peer: { directPromoteRatio: 0.725, sackCoalesceFrames: 1 },
    });
    assert.equal(merged.gateway.wsPingIntervalMs, 12000);
    assert.equal(merged.gateway.wsPongTimeoutMs, 25000);
    assert.equal(merged.gateway.maxSseStreamsPerUser, 8);
    assert.equal(merged.peer.directPromoteRatio, 0.73);
    assert.equal(merged.peer.sackCoalesceFrames, 1);

    assert.deepEqual(mergeAndValidateAdvancedTuning(merged, null), DEFAULT_ADVANCED_TUNING);

    assert.throws(() => mergeAndValidateAdvancedTuning(DEFAULT_ADVANCED_TUNING, { unknown: {} }));
    assert.throws(() => mergeAndValidateAdvancedTuning(DEFAULT_ADVANCED_TUNING, { gateway: { nope: 1 } }));
    assert.throws(() => mergeAndValidateAdvancedTuning(DEFAULT_ADVANCED_TUNING, { gateway: { toString: 1 } }), /unknown field/);
    assert.throws(() => mergeAndValidateAdvancedTuning(DEFAULT_ADVANCED_TUNING, { peer: { constructor: 1 } }), /unknown field/);
    assert.throws(() => mergeAndValidateAdvancedTuning(DEFAULT_ADVANCED_TUNING, { gateway: { wsPingIntervalMs: 15000 } }));
    assert.throws(() => mergeAndValidateAdvancedTuning(DEFAULT_ADVANCED_TUNING, { peer: { p2pWindowMin: 80 } }));
    assert.throws(() => mergeAndValidateAdvancedTuning(DEFAULT_ADVANCED_TUNING, { peer: { p2pWindowInitial: 600 } }));
    assert.throws(() => mergeAndValidateAdvancedTuning(DEFAULT_ADVANCED_TUNING, { peer: { relayWindowMax: 128 } }));
    assert.throws(() => mergeAndValidateAdvancedTuning(DEFAULT_ADVANCED_TUNING, { peer: { relayHoldBaseMs: 100000, relayHoldMaxMs: 60000 } }));
    assert.throws(() => mergeAndValidateAdvancedTuning(DEFAULT_ADVANCED_TUNING, { peer: { directPromoteRatio: 0.49 } }));
  });

  test('SqliteStore advancedTuningJson persists across reopens (no DDL migration) and createNetwork honors peerDirectMaxRttMs', async () => {
    const dir = tmpDir('advanced-tuning-store');
    const dbPath = path.join(dir, 'gw.sqlite');
    const s1 = new SqliteStore({ path: dbPath });
    try {
      const ext1 = await s1.getExtendedSettings();
      assert.equal(ext1.advancedTuningJson, null);
      const custom = mergeAndValidateAdvancedTuning(DEFAULT_ADVANCED_TUNING, {
        gateway: { defaultPeerDirectMaxRttMs: 450, maxSseStreamsPerUser: 2 },
        peer: { directPromoteStreak: 4 },
      });
      await s1.updateExtendedSettings({ advancedTuningJson: JSON.stringify(custom) });
      const user = await s1.createUser({ email: 'adv@local', passwordHash: 'hash', role: 'admin' });
      const net = await s1.createNetwork({
        ownerId: user.id,
        name: 'adv-net',
        admissionMode: 'both',
        joinKeyEnc: 'enc',
        maxPeers: 4,
        peerDirectMaxRttMs: 450,
      });
      assert.equal(net.peerDirectMaxRttMs, 450);
    } finally {
      await s1.close();
    }

    const s2 = new SqliteStore({ path: dbPath });
    try {
      const ext2 = await s2.getExtendedSettings();
      const parsed = parseStoredAdvancedTuning(ext2.advancedTuningJson);
      assert.equal(parsed.gateway.defaultPeerDirectMaxRttMs, 450);
      assert.equal(parsed.gateway.maxSseStreamsPerUser, 2);
      assert.equal(parsed.peer.directPromoteStreak, 4);
    } finally {
      await s2.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('hosted_route_id persistence, backfill, and index query plan', () => {
  const BACKFILL_SELECT_SQL =
    'SELECT network_id, node_id FROM network_members WHERE hosted_route_id IS NULL ORDER BY network_id, node_id LIMIT $1 FOR UPDATE';
  const BACKFILL_UPDATE_SQL =
    'UPDATE network_members AS m SET hosted_route_id = v.hosted_route_id FROM unnest($1::text[], $2::text[], $3::text[]) AS v(network_id, node_id, hosted_route_id) WHERE m.network_id = v.network_id AND m.node_id = v.node_id AND m.hosted_route_id IS NULL';

  function createBackfillStore(initialRows) {
    const members = initialRows.map((row) => ({ ...row }));
    members.sort((a, b) => a.network_id.localeCompare(b.network_id) || a.node_id.localeCompare(b.node_id));
    const statements = [];
    const store = new PgStore(async (sql, params = []) => {
      const compact = sql.replace(/\s+/g, ' ').trim();
      statements.push({ sql: compact, params });
      if (/^(BEGIN|COMMIT|ROLLBACK)$/i.test(compact)) return { rows: [] };
      if (compact === BACKFILL_SELECT_SQL) {
        assert.equal(params.length, 1);
        assert.ok(Number.isInteger(params[0]) && params[0] > 0);
        const pending = members.filter((m) => m.hosted_route_id === null).slice(0, params[0]);
        return { rows: pending.map((m) => ({ network_id: m.network_id, node_id: m.node_id })) };
      }
      if (compact === BACKFILL_UPDATE_SQL) {
        const [networkIds, nodeIds, routeIds] = params;
        assert.ok(Array.isArray(networkIds) && Array.isArray(nodeIds) && Array.isArray(routeIds));
        assert.equal(networkIds.length, nodeIds.length);
        assert.equal(networkIds.length, routeIds.length);
        for (let i = 0; i < networkIds.length; i += 1) {
          const member = members.find((m) => m.network_id === networkIds[i] && m.node_id === nodeIds[i]);
          assert.ok(member, `UPDATE references unknown member ${networkIds[i]}/${nodeIds[i]}`);
          assert.equal(routeIds[i], deriveHostedRouteId(networkIds[i], nodeIds[i]));
          if (member.hosted_route_id === null) member.hosted_route_id = routeIds[i];
        }
        return { rows: [] };
      }
      throw new Error(`unexpected SQL in backfill test: ${compact}`);
    });
    return { store, members, statements };
  }

  test('EXPLAIN QUERY PLAN uses idx_members_hosted_route_id instead of full table scan', async () => {
    const store = new SqliteStore();
    try {
      const queries = [
        "SELECT network_id, node_id, status, name, pwa_subdomain FROM network_members WHERE hosted_route_id = ? AND status <> 'revoked' LIMIT 1",
        "SELECT network_id, node_id, status, name, pwa_subdomain FROM network_members WHERE hosted_route_id = ? AND status <> 'revoked' AND pwa_subdomain IS NULL LIMIT 1",
      ];
      for (const sql of queries) {
        const plan = store.db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all('0123456789abcdef');
        const details = plan.map((row) => String(row.detail)).join('\n');
        assert.match(details, /SEARCH network_members USING INDEX idx_members_hosted_route_id/);
        assert.doesNotMatch(details, /SCAN network_members/);
      }

      const indexes = store.db.prepare('PRAGMA index_list(network_members)').all();
      const routeIdx = indexes.find((idx) => idx.name === 'idx_members_hosted_route_id');
      assert.ok(routeIdx, 'idx_members_hosted_route_id must exist');
      assert.equal(routeIdx.unique, 0, 'idx_members_hosted_route_id must be non-unique');
    } finally {
      await store.close();
    }
  });

  test('SQLite legacy migration backfills hosted_route_id idempotently and preserves lookup semantics across statuses', async () => {
    const dir = tmpDir('hosted-route-migrate');
    const dbPath = path.join(dir, 'legacy.sqlite');
    const legacy = new DatabaseSync(dbPath);
    legacy.exec(`
      CREATE TABLE system_settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE users (
        id TEXT PRIMARY KEY,
        email TEXT NOT NULL UNIQUE,
        password_hash TEXT NOT NULL,
        role TEXT NOT NULL,
        active INTEGER NOT NULL DEFAULT 1,
        created_at TEXT NOT NULL
      );
      CREATE TABLE sessions (
        token_hash TEXT PRIMARY KEY,
        user_id TEXT NOT NULL,
        expires_at TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
      CREATE TABLE networks (
        id TEXT PRIMARY KEY,
        owner_id TEXT NOT NULL,
        name TEXT NOT NULL,
        admission_mode TEXT NOT NULL,
        join_key_enc TEXT NOT NULL,
        max_peers INTEGER NOT NULL,
        created_at TEXT NOT NULL
      );
      CREATE TABLE network_members (
        network_id TEXT NOT NULL,
        node_id TEXT NOT NULL,
        name TEXT,
        note TEXT,
        pwa_subdomain TEXT,
        status TEXT NOT NULL,
        public_key_hex TEXT NOT NULL,
        candidate_public_key_hex TEXT,
        device_role TEXT,
        last_ip TEXT,
        nat_type TEXT NOT NULL DEFAULT 'unknown',
        cumulative_relay_bytes INTEGER NOT NULL DEFAULT 0,
        last_seen_at TEXT,
        created_at TEXT NOT NULL,
        PRIMARY KEY (network_id, node_id)
      );
    `);
    legacy.prepare("INSERT INTO users VALUES ('u1', 'u1@local', 'hash', 'admin', 1, '2026-01-01T00:00:00Z')").run();
    legacy.prepare("INSERT INTO networks VALUES ('net-legacy', 'u1', 'Legacy', 'both', 'enc', 16, '2026-01-01T00:00:00Z')").run();

    const seeded = [
      { nodeId: '10000001', name: 'Pending', status: 'pending', pwaSubdomain: null },
      { nodeId: '10000002', name: 'Authorized', status: 'authorized', pwaSubdomain: null },
      { nodeId: '10000003', name: 'Paused', status: 'paused', pwaSubdomain: null },
      { nodeId: '10000004', name: 'Mismatch', status: 'mismatch', pwaSubdomain: null },
      { nodeId: '10000005', name: 'Revoked', status: 'revoked', pwaSubdomain: null },
      { nodeId: '10000006', name: 'Custom', status: 'authorized', pwaSubdomain: 'studio' },
    ];
    const insert = legacy.prepare(
      "INSERT INTO network_members VALUES ('net-legacy', ?, ?, NULL, ?, ?, 'pk', NULL, 'member', NULL, 'unknown', 0, NULL, '2026-01-01T00:00:00Z')",
    );
    for (const row of seeded) {
      insert.run(row.nodeId, row.name, row.pwaSubdomain, row.status);
    }
    legacy.close();

    const s1 = new SqliteStore({ path: dbPath });
    try {
      const stored = s1.db
        .prepare('SELECT node_id, hosted_route_id FROM network_members WHERE network_id = ? ORDER BY node_id')
        .all('net-legacy');
      assert.equal(stored.length, seeded.length);
      for (const row of stored) {
        assert.equal(row.hosted_route_id, deriveHostedRouteId('net-legacy', String(row.node_id)));
      }

      for (const row of seeded) {
        const routeId = deriveHostedRouteId('net-legacy', row.nodeId);
        const byRoute = await s1.findMemberByHostedRouteId(`  ${routeId.toUpperCase()}  `);
        const byAutoLabel = await s1.findMemberByPwaLabel(`  D-${routeId.toUpperCase()} `);
        if (row.status === 'revoked') {
          assert.equal(byRoute, null);
          assert.equal(byAutoLabel, null);
        } else {
          const expected = {
            networkId: 'net-legacy',
            nodeId: row.nodeId,
            status: row.status,
            name: row.name,
            pwaSubdomain: row.pwaSubdomain,
          };
          assert.deepEqual(byRoute, expected);
          if (row.pwaSubdomain === null) {
            assert.deepEqual(byAutoLabel, expected);
          } else {
            assert.equal(byAutoLabel, null);
            assert.deepEqual(await s1.findMemberByPwaLabel(' STUDIO '), expected);
          }
        }
      }
      assert.equal(await s1.findMemberByHostedRouteId('not-a-hex-route'), null);
      assert.equal(await s1.findMemberByPwaLabel('   '), null);
    } finally {
      await s1.close();
    }

    // Reopening must be idempotent and leave all hosted_route_id values intact.
    const s2 = new SqliteStore({ path: dbPath });
    try {
      const nullCount = s2.db
        .prepare('SELECT COUNT(*) AS n FROM network_members WHERE hosted_route_id IS NULL')
        .get();
      assert.equal(Number(nullCount.n), 0);
      const authRoute = deriveHostedRouteId('net-legacy', '10000002');
      assert.equal((await s2.findMemberByHostedRouteId(authRoute))?.nodeId, '10000002');
    } finally {
      await s2.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('PgStore initSchema backfills NULL hosted_route_id rows idempotently and uses indexed queries', async () => {
    const db = new DatabaseSync(':memory:');
    try {
      db.exec(`
        CREATE TABLE network_members (
          network_id TEXT NOT NULL,
          node_id TEXT NOT NULL,
          name TEXT,
          note TEXT,
          pwa_subdomain TEXT,
          hosted_route_id TEXT,
          status TEXT NOT NULL,
          public_key_hex TEXT NOT NULL,
          candidate_public_key_hex TEXT,
          device_role TEXT,
          last_ip TEXT,
          nat_type TEXT NOT NULL DEFAULT 'unknown',
          cumulative_relay_bytes INTEGER NOT NULL DEFAULT 0,
          last_seen_at TEXT,
          created_at TEXT NOT NULL,
          PRIMARY KEY (network_id, node_id)
        );
      `);
      db.prepare(
        "INSERT INTO network_members VALUES ('net-pg', 'aa112233', 'Alpha', NULL, NULL, NULL, 'authorized', 'pk1', NULL, 'owner', NULL, 'unknown', 0, NULL, '2026-01-01T00:00:00Z')",
      ).run();
      db.prepare(
        "INSERT INTO network_members VALUES ('net-pg', 'bb112233', 'Revoked', NULL, NULL, NULL, 'revoked', 'pk2', NULL, 'member', NULL, 'unknown', 0, NULL, '2026-01-01T00:00:00Z')",
      ).run();

      const executedSql = [];
      const pg = new PgStore(async (sql, params = []) => {
        executedSql.push(sql);
        const trimmed = sql.trim();
        if (/^(BEGIN|COMMIT|ROLLBACK)$/i.test(trimmed)) return { rows: [] };
        if (/^CREATE INDEX IF NOT EXISTS idx_members_hosted_route_id/i.test(trimmed)) {
          db.exec(trimmed);
          return { rows: [] };
        }
        if (/^UPDATE network_members AS m\s+SET hosted_route_id = v\.hosted_route_id\s+FROM unnest\(\$1::text\[\], \$2::text\[\], \$3::text\[\]\)/i.test(trimmed)) {
          const [networkIds, nodeIds, routeIds] = params;
          assert.equal(networkIds.length, nodeIds.length);
          assert.equal(networkIds.length, routeIds.length);
          const update = db.prepare(
            'UPDATE network_members SET hosted_route_id = ? WHERE network_id = ? AND node_id = ? AND hosted_route_id IS NULL',
          );
          for (let i = 0; i < networkIds.length; i += 1) {
            update.run(routeIds[i], networkIds[i], nodeIds[i]);
          }
          return { rows: [] };
        }
        if (
          !/\bnetwork_members\b/i.test(trimmed) ||
          /^(CREATE TABLE|ALTER TABLE|CREATE UNIQUE INDEX)/i.test(trimmed)
        ) {
          return { rows: [] };
        }
        const values = [];
        const sqliteSql = sql.replace(/\$(\d+)/g, (_, idx) => {
          values.push(params[Number(idx) - 1]);
          return '?';
        }).replace(/\s+FOR\s+UPDATE\s*$/i, '');
        if (/^\s*SELECT\b/i.test(sqliteSql)) {
          return { rows: db.prepare(sqliteSql).all(...values) };
        }
        db.prepare(sqliteSql).run(...values);
        return { rows: [] };
      });

      await pg.initSchema();
      const routeAlpha = deriveHostedRouteId('net-pg', 'aa112233');
      const routeRevoked = deriveHostedRouteId('net-pg', 'bb112233');
      const rows = db
        .prepare('SELECT node_id, hosted_route_id FROM network_members ORDER BY node_id')
        .all()
        .map((r) => ({ ...r }));
      assert.deepEqual(rows, [
        { node_id: 'aa112233', hosted_route_id: routeAlpha },
        { node_id: 'bb112233', hosted_route_id: routeRevoked },
      ]);
      assert.equal((await pg.findMemberByHostedRouteId(routeAlpha))?.nodeId, 'aa112233');
      assert.equal((await pg.findMemberByPwaLabel(`d-${routeAlpha}`))?.nodeId, 'aa112233');
      assert.equal(await pg.findMemberByHostedRouteId(routeRevoked), null);
      assert.ok(
        executedSql.some((sql) =>
          /^UPDATE network_members AS m\s+SET hosted_route_id = v\.hosted_route_id\s+FROM unnest\(\$1::text\[\], \$2::text\[\], \$3::text\[\]\)/i.test(
            sql.trim(),
          ),
        ),
        'backfill must use the batched unnest UPDATE',
      );
      const lockIndex = executedSql.findIndex((sql) => /^SELECT pg_advisory_xact_lock\(\$1::bigint\)$/i.test(sql.trim()));
      assert.ok(lockIndex > 0, 'index creation must take a transaction-scoped advisory lock');
      assert.equal(executedSql[lockIndex - 1].trim().toUpperCase(), 'BEGIN');
      assert.match(executedSql[lockIndex + 1].trim(), /^CREATE INDEX IF NOT EXISTS idx_members_hosted_route_id/i);
      assert.equal(executedSql[lockIndex + 2].trim().toUpperCase(), 'COMMIT');

      // Second initSchema has no NULL rows: backfill probes and commits without an UPDATE.
      executedSql.length = 0;
      await pg.initSchema();
      assert.equal(
        executedSql.some((sql) => /^\s*UPDATE network_members AS m\b/i.test(sql)),
        false,
        'no backfill UPDATE may run when 0 rows need backfill',
      );
      assert.equal(
        executedSql.some((sql) =>
          /^\s*SELECT\s+network_id,\s*node_id\s+FROM\s+network_members\b[\s\S]*ORDER BY network_id, node_id\s+LIMIT \$1\s+FOR UPDATE\s*$/i.test(
            sql,
          ),
        ),
        true,
        'empty backfill probe still locks in primary-key order',
      );
    } finally {
      db.close();
    }
  });

  test('PgStore backfillHostedRouteIds drains 1200 NULL rows in three ordered short-transaction unnest batches', async () => {
    const initial = [];
    for (let i = 0; i < 1200; i += 1) {
      initial.push({
        network_id: `net-${String(i % 7).padStart(2, '0')}`,
        node_id: (i + 1).toString(16).padStart(8, '0'),
        hosted_route_id: null,
      });
    }
    initial.push({ network_id: 'net-00', node_id: 'ffffffff', hosted_route_id: '0123456789abcdef' });
    const { store, members, statements } = createBackfillStore(initial);

    await store.backfillHostedRouteIds();

    assert.equal(members.filter((m) => m.hosted_route_id === null).length, 0);
    for (const m of members) {
      const expected = m.network_id === 'net-00' && m.node_id === 'ffffffff'
        ? '0123456789abcdef'
        : deriveHostedRouteId(m.network_id, m.node_id);
      assert.equal(m.hosted_route_id, expected);
    }
    const kinds = statements.map(({ sql }) =>
      sql === BACKFILL_SELECT_SQL ? 'SELECT' : sql === BACKFILL_UPDATE_SQL ? 'UPDATE' : sql.toUpperCase());
    assert.deepEqual(kinds, [
      'BEGIN', 'SELECT', 'UPDATE', 'COMMIT',
      'BEGIN', 'SELECT', 'UPDATE', 'COMMIT',
      'BEGIN', 'SELECT', 'UPDATE', 'COMMIT',
    ]);
    const selects = statements.filter(({ sql }) => sql === BACKFILL_SELECT_SQL);
    assert.deepEqual(selects.map(({ params }) => params), [[500], [500], [500]]);
    const updates = statements.filter(({ sql }) => sql === BACKFILL_UPDATE_SQL);
    assert.deepEqual(updates.map(({ params }) => params[0].length), [500, 500, 200]);

    // A second run with no NULL rows probes once inside a short transaction with no UPDATE.
    statements.length = 0;
    await store.backfillHostedRouteIds();
    assert.deepEqual(statements.map(({ sql }) => sql), ['BEGIN', BACKFILL_SELECT_SQL, 'COMMIT']);
    assert.deepEqual(statements[1].params, [500]);
  });

  test('PgStore backfillHostedRouteIds honors explicit batchSize and stops after the short tail batch', async () => {
    const initial = Array.from({ length: 5 }, (_, i) => ({
      network_id: 'net-tail',
      node_id: `0000000${i}`,
      hosted_route_id: null,
    }));
    const { store, members, statements } = createBackfillStore(initial);

    await store.backfillHostedRouteIds(2);

    assert.equal(members.filter((m) => m.hosted_route_id === null).length, 0);
    const kinds = statements.map(({ sql }) =>
      sql === BACKFILL_SELECT_SQL ? 'SELECT' : sql === BACKFILL_UPDATE_SQL ? 'UPDATE' : sql.toUpperCase());
    assert.deepEqual(kinds, [
      'BEGIN', 'SELECT', 'UPDATE', 'COMMIT',
      'BEGIN', 'SELECT', 'UPDATE', 'COMMIT',
      'BEGIN', 'SELECT', 'UPDATE', 'COMMIT',
    ]);
    assert.deepEqual(
      statements.filter(({ sql }) => sql === BACKFILL_SELECT_SQL).map(({ params }) => params),
      [[2], [2], [2]],
    );
    assert.deepEqual(
      statements.filter(({ sql }) => sql === BACKFILL_UPDATE_SQL).map(({ params }) => params[0].length),
      [2, 2, 1],
    );
  });

  test('PgStore backfillHostedRouteIds only probes inside a short transaction when no NULL rows exist', async () => {
    const { store, statements } = createBackfillStore([
      { network_id: 'net-done', node_id: 'aaaaaaaa', hosted_route_id: 'fedcba9876543210' },
    ]);

    await store.backfillHostedRouteIds();

    assert.deepEqual(statements.map(({ sql }) => sql), ['BEGIN', BACKFILL_SELECT_SQL, 'COMMIT']);
  });
});

describe('GatewayStore batch aggregate methods', () => {
  test('SqliteStore sumCumulativeRelayBytes, countNetworkMemberStats, countNetworksByOwner, listMonthlyRelayUsage', async () => {
    const store = new SqliteStore({ seed: { allowSignup: false, maxNetworksPerUser: 10, defaultMaxPeers: 16, relayRateKbps: 4096 } });
    try {
      assert.equal(await store.sumCumulativeRelayBytes(), 0);
      assert.equal((await store.countNetworksByOwner()).size, 0);
      assert.equal((await store.countUsersByGroup()).size, 0);
      assert.equal(await store.countUsersInGroup('grp_default'), 0);
      assert.equal((await store.countNetworkMemberStats([])).size, 0);
      assert.equal((await store.listMonthlyRelayUsage('2026-12')).size, 0);

      const u1 = await store.createUser({ email: 'agg-u1@local', passwordHash: TENANT_HASH, role: 'user' });
      const u2 = await store.createUser({ email: 'agg-u2@local', passwordHash: TENANT_HASH, role: 'user' });
      const customGrp = await store.createUserGroup({
        code: 'agg-grp',
        name: 'Agg Group',
        maxNetworks: 4,
        maxPeersPerNetwork: 8,
        relayRateKbps: 2048,
      });
      const emptyGrp = await store.createUserGroup({
        code: 'agg-empty',
        name: 'Agg Empty',
        maxNetworks: 4,
        maxPeersPerNetwork: 8,
        relayRateKbps: 2048,
      });
      const u3 = await store.createUser({ email: 'agg-u3@local', passwordHash: TENANT_HASH, role: 'user', groupId: customGrp.id });

      const groupCounts = await store.countUsersByGroup();
      assert.equal(groupCounts.get('grp_default'), 2);
      assert.equal(groupCounts.get(customGrp.id), 1);
      assert.equal(groupCounts.has(emptyGrp.id), false);
      assert.equal(await store.countUsersInGroup('grp_default'), 2);
      assert.equal(await store.countUsersInGroup(customGrp.id), 1);
      assert.equal(await store.countUsersInGroup(emptyGrp.id), 0);
      assert.equal(await store.countUsersInGroup('grp_missing'), 0);

      const n1 = await store.createNetwork({ ownerId: u1.id, name: 'n1', admissionMode: 'both', joinKeyEnc: 'k1', maxPeers: 8 });
      const n2 = await store.createNetwork({ ownerId: u1.id, name: 'n2', admissionMode: 'both', joinKeyEnc: 'k2', maxPeers: 8 });
      const n3 = await store.createNetwork({ ownerId: u2.id, name: 'n3', admissionMode: 'both', joinKeyEnc: 'k3', maxPeers: 8 });

      // n1: 1 authorized, 1 paused, 1 mismatch, 2 pending, 1 revoked -> totalDevices=3, pendingCount=2
      await store.upsertMemberJoinAttempt({ networkId: n1.id, nodeId: 'auth1', publicKeyHex: 'aa'.repeat(32), joinKeyMatched: true, verifiedJoinKeyEnc: 'k1' });
      await store.upsertMemberJoinAttempt({ networkId: n1.id, nodeId: 'paus1', publicKeyHex: 'bb'.repeat(32), joinKeyMatched: true, verifiedJoinKeyEnc: 'k1' });
      await store.transitionMemberStatus(n1.id, 'paus1', 'pause');
      await store.upsertMemberJoinAttempt({ networkId: n1.id, nodeId: 'mism1', publicKeyHex: 'cc'.repeat(32), joinKeyMatched: true, verifiedJoinKeyEnc: 'k1' });
      await store.upsertMemberJoinAttempt({ networkId: n1.id, nodeId: 'mism1', publicKeyHex: 'cd'.repeat(32), joinKeyMatched: true, verifiedJoinKeyEnc: 'k1' });
      await store.upsertMemberJoinAttempt({ networkId: n1.id, nodeId: 'pend1', publicKeyHex: 'dd'.repeat(32), joinKeyMatched: false });
      await store.upsertMemberJoinAttempt({ networkId: n1.id, nodeId: 'pend2', publicKeyHex: 'de'.repeat(32), joinKeyMatched: false });
      await store.upsertMemberJoinAttempt({ networkId: n1.id, nodeId: 'revk1', publicKeyHex: 'ee'.repeat(32), joinKeyMatched: false });
      await store.transitionMemberStatus(n1.id, 'revk1', 'reject');

      // n2: 0 members
      // n3: 1 authorized
      await store.upsertMemberJoinAttempt({ networkId: n3.id, nodeId: 'auth3', publicKeyHex: 'ff'.repeat(32), joinKeyMatched: true, verifiedJoinKeyEnc: 'k3' });

      await store.flushMemberTelemetry([
        { networkId: n1.id, nodeId: 'auth1', relayBytesDelta: 1500, lastSeenAt: '2026-12-10T00:00:00.000Z' },
        { networkId: n1.id, nodeId: 'paus1', relayBytesDelta: 500, lastSeenAt: '2026-12-11T00:00:00.000Z' },
        { networkId: n3.id, nodeId: 'auth3', relayBytesDelta: 3000, lastSeenAt: '2026-12-12T00:00:00.000Z' },
        { networkId: n3.id, nodeId: 'auth3', relayBytesDelta: 700, lastSeenAt: '2026-11-12T00:00:00.000Z' },
      ]);

      assert.equal(await store.sumCumulativeRelayBytes(), 5700);

      const ownerCounts = await store.countNetworksByOwner();
      assert.equal(ownerCounts.get(u1.id), 2);
      assert.equal(ownerCounts.get(u2.id), 1);
      assert.equal(ownerCounts.get(u3.id), undefined);

      const memberStats = await store.countNetworkMemberStats([n1.id, n2.id, n3.id, n1.id]);
      assert.deepEqual(memberStats.get(n1.id), { totalDevices: 3, pendingCount: 2 });
      assert.equal(memberStats.get(n2.id), undefined);
      assert.deepEqual(memberStats.get(n3.id), { totalDevices: 1, pendingCount: 0 });

      const decUsage = await store.listMonthlyRelayUsage('2026-12');
      assert.equal(decUsage.get(u1.id), 2000);
      assert.equal(decUsage.get(u2.id), 3000);
      assert.equal(decUsage.get(u3.id), undefined);

      const novUsage = await store.listMonthlyRelayUsage('2026-11');
      assert.equal(novUsage.get(u1.id), undefined);
      assert.equal(novUsage.get(u2.id), 700);
    } finally {
      await store.close();
    }
  });

  test('SqliteStore sumCumulativeRelayBytes and listMonthlyRelayUsage handle totals >= 2^53 without ERR_OUT_OF_RANGE', async () => {
    const store = new SqliteStore({ seed: { allowSignup: false, maxNetworksPerUser: 10, defaultMaxPeers: 16, relayRateKbps: 4096 } });
    try {
      const owner = await store.createUser({ email: 'bigint-owner@local', passwordHash: TENANT_HASH, role: 'user' });
      const n1 = await store.createNetwork({ ownerId: owner.id, name: 'big-1', admissionMode: 'key', joinKeyEnc: 'k1', maxPeers: 4 });
      const n2 = await store.createNetwork({ ownerId: owner.id, name: 'big-2', admissionMode: 'key', joinKeyEnc: 'k2', maxPeers: 4 });
      await store.upsertMemberJoinAttempt({
        networkId: n1.id,
        nodeId: 'a1000001',
        publicKeyHex: 'ab'.repeat(32),
        joinKeyMatched: true,
        verifiedJoinKeyEnc: n1.joinKeyEnc,
      });
      await store.upsertMemberJoinAttempt({
        networkId: n2.id,
        nodeId: 'a2000002',
        publicKeyHex: 'ac'.repeat(32),
        joinKeyMatched: true,
        verifiedJoinKeyEnc: n2.joinKeyEnc,
      });
      await store.flushMemberTelemetry([
        { networkId: n1.id, nodeId: 'a1000001', relayBytesDelta: 2 ** 52, lastSeenAt: '2026-12-10T00:00:00.000Z' },
        { networkId: n2.id, nodeId: 'a2000002', relayBytesDelta: 2 ** 52, lastSeenAt: '2026-12-11T00:00:00.000Z' },
      ]);
      assert.equal(await store.sumCumulativeRelayBytes(), 2 ** 53);
      assert.equal((await store.listMonthlyRelayUsage('2026-12')).get(owner.id), 2 ** 53);
      assert.equal(await store.getMonthlyRelayUsage(owner.id, '2026-12'), 2 ** 53);
      const quota = await store.resolveEffectiveUserQuota(owner.id, Date.parse('2026-12-15T00:00:00.000Z'));
      assert.equal(quota.monthlyRelayUsedBytes, 2 ** 53);
    } finally {
      await store.close();
    }
  });

  test('SqliteStore reserveRelayLease handles reserved SUM(outstanding_bytes) >= 2^53 without ERR_OUT_OF_RANGE', async () => {
    const store = new SqliteStore({ seed: { allowSignup: false, maxNetworksPerUser: 10, defaultMaxPeers: 16, relayRateKbps: 4096 } });
    try {
      const nowMs = Date.parse('2026-12-15T00:00:00.000Z');
      const yearMonth = '2026-12';
      const big = 2 ** 52;
      const insertLease = store.db.prepare(
        `INSERT INTO relay_byte_leases
           (lease_id, relay_id, network_id, owner_id, year_month, requested_bytes, granted_bytes, outstanding_bytes, expires_at_ms, closed)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0)`,
      );

      const admin = await store.createUser({ email: 'lease-admin@local', passwordHash: TENANT_HASH, role: 'admin' });
      const adminNet = await store.createNetwork({ ownerId: admin.id, name: 'lease-admin-net', admissionMode: 'manual', joinKeyEnc: '', maxPeers: 4 });
      insertLease.run('lease-a1', 'relay-1', adminNet.id, admin.id, yearMonth, big, big, big, nowMs + 30_000);
      insertLease.run('lease-a2', 'relay-1', adminNet.id, admin.id, yearMonth, big, big, big, nowMs + 30_000);

      const granted = await store.reserveRelayLease(
        { leaseId: 'lease-a3', relayId: 'relay-1', networkId: adminNet.id, bytes: 1024 },
        nowMs,
      );
      assert.equal(granted?.bytes, 1024);
      const adminTotals = await store.getRelayLedgerTotals(admin.id, yearMonth);
      assert.equal(adminTotals.reservedBytes, 2 ** 53 + 1024);

      const capped = await store.createUserGroup({
        code: 'leasecapped',
        name: 'Lease Capped',
        maxNetworks: 10,
        maxPeersPerNetwork: 8,
        relayRateKbps: 4096,
        monthlyRelayQuotaBytes: 4096,
      });
      const member = await store.createUser({ email: 'lease-member@local', passwordHash: TENANT_HASH, role: 'user', groupId: capped.id });
      const memberNet = await store.createNetwork({ ownerId: member.id, name: 'lease-member-net', admissionMode: 'manual', joinKeyEnc: '', maxPeers: 4 });
      insertLease.run('lease-m1', 'relay-2', memberNet.id, member.id, yearMonth, big, big, big, nowMs + 30_000);
      insertLease.run('lease-m2', 'relay-2', memberNet.id, member.id, yearMonth, big, big, big, nowMs + 30_000);
      const denied = await store.reserveRelayLease(
        { leaseId: 'lease-m3', relayId: 'relay-2', networkId: memberNet.id, bytes: 1024 },
        nowMs,
      );
      assert.equal(denied, null);
      assert.equal((await store.getRelayLedgerTotals(member.id, yearMonth)).reservedBytes, 2 ** 53);
    } finally {
      await store.close();
    }
  });

  test('SqliteStore relay lease balance queries use partial covering index relay_byte_leases_open_owner_month', async (t) => {
    const store = new SqliteStore({ seed: { allowSignup: false, maxNetworksPerUser: 10, defaultMaxPeers: 16, relayRateKbps: 4096 } });
    t.after(() => store.close());

    // M3: verify index metadata (partial flag, exact column order, and partial predicate)
    const indexList = store.db.prepare("PRAGMA index_list('relay_byte_leases')").all();
    const ownerMonthIdx = indexList.find((row) => row.name === 'relay_byte_leases_owner_month');
    const openIdx = indexList.find((row) => row.name === 'relay_byte_leases_open_owner_month');
    assert.ok(ownerMonthIdx, 'existing owner_month index must be preserved');
    assert.equal(Number(ownerMonthIdx.partial), 0, 'existing owner_month index must remain a full index');
    assert.ok(openIdx, 'partial covering index must be created');
    assert.equal(Number(openIdx.partial), 1, 'relay_byte_leases_open_owner_month must be a partial index');

    const openIdxCols = store.db
      .prepare("PRAGMA index_info('relay_byte_leases_open_owner_month')")
      .all()
      .sort((a, b) => Number(a.seqno) - Number(b.seqno))
      .map((row) => String(row.name));
    assert.deepEqual(
      openIdxCols,
      ['owner_id', 'year_month', 'outstanding_bytes'],
      'relay_byte_leases_open_owner_month must keep exact (owner_id, year_month, outstanding_bytes) column order',
    );
    const openIdxSql = String(
      store.db.prepare("SELECT sql FROM sqlite_master WHERE type = 'index' AND name = 'relay_byte_leases_open_owner_month'").get()?.sql ?? '',
    );
    assert.match(openIdxSql, /WHERE\s+outstanding_bytes\s*>\s*0/i, 'partial index DDL must filter WHERE outstanding_bytes > 0');

    const nowMs = Date.parse('2026-12-15T00:00:00.000Z');
    const yearMonth = '2026-12';
    const prevYearMonth = '2026-11';
    const quotaBytes = 10_000_000;
    const capped = await store.createUserGroup({
      code: 'leaseidx',
      name: 'Lease Partial Index',
      maxNetworks: 10,
      maxPeersPerNetwork: 8,
      relayRateKbps: 4096,
      monthlyRelayQuotaBytes: quotaBytes,
    });
    const owner = await store.createUser({ email: 'lease-idx@local', passwordHash: TENANT_HASH, role: 'user', groupId: capped.id });
    const net = await store.createNetwork({ ownerId: owner.id, name: 'lease-idx-net', admissionMode: 'manual', joinKeyEnc: '', maxPeers: 4 });
    const otherOwner = await store.createUser({ email: 'lease-idx-other@local', passwordHash: TENANT_HASH, role: 'user', groupId: capped.id });
    const otherNet = await store.createNetwork({ ownerId: otherOwner.id, name: 'lease-idx-other-net', admissionMode: 'manual', joinKeyEnc: '', maxPeers: 4 });

    // Seed 100,000 closed historical leases + 0-byte open lease + 2 active leases for (owner, yearMonth),
    // plus positive-balance active leases for another owner (same month) and another month (same owner).
    const closedCount = 100_000;
    store.db.exec('BEGIN IMMEDIATE');
    try {
      const insertClosed = store.db.prepare(
        `INSERT INTO relay_byte_leases
           (lease_id, relay_id, network_id, owner_id, year_month, requested_bytes, granted_bytes, outstanding_bytes, expires_at_ms, closed)
         VALUES (?, 'relay-1', ?, ?, ?, 262144, 262144, 0, ?, 1)`,
      );
      for (let i = 0; i < closedCount; i += 1) {
        insertClosed.run(`closed-${i}`, net.id, owner.id, yearMonth, nowMs - 1000);
      }
      const insertOpen = store.db.prepare(
        `INSERT INTO relay_byte_leases
           (lease_id, relay_id, network_id, owner_id, year_month, requested_bytes, granted_bytes, outstanding_bytes, expires_at_ms, closed)
         VALUES (?, 'relay-1', ?, ?, ?, ?, ?, ?, ?, 0)`,
      );
      insertOpen.run('open-zero', net.id, owner.id, yearMonth, 0, 0, 0, nowMs + 30_000);
      insertOpen.run('open-1', net.id, owner.id, yearMonth, 200_000, 200_000, 150_000, nowMs + 30_000);
      insertOpen.run('open-2', net.id, owner.id, yearMonth, 300_000, 300_000, 250_000, nowMs + 30_000);
      // Other tenant in the same month & same tenant in a previous month (must not be scanned or summed)
      insertOpen.run('other-owner-open-1', otherNet.id, otherOwner.id, yearMonth, 900_000, 900_000, 900_000, nowMs + 30_000);
      insertOpen.run('other-owner-open-2', otherNet.id, otherOwner.id, yearMonth, 800_000, 800_000, 800_000, nowMs + 30_000);
      insertOpen.run('prev-month-open-1', net.id, owner.id, prevYearMonth, 700_000, 700_000, 700_000, nowMs + 30_000);
      store.db.exec('COMMIT');
    } catch (err) {
      store.db.exec('ROLLBACK');
      throw err;
    }

    // Capture exact SQL and actual bound parameters executed by reserveRelayLease and getRelayLedgerTotals.
    const capturedQueries = [];
    const origPrepare = store.db.prepare.bind(store.db);
    store.db.prepare = (sql) => {
      const stmt = origPrepare(sql);
      return new Proxy(stmt, {
        get(target, prop) {
          const val = target[prop];
          if (typeof val !== 'function') return val;
          if (prop === 'get' || prop === 'all') {
            return (...params) => {
              capturedQueries.push({ sql, params });
              return val.apply(target, params);
            };
          }
          return val.bind(target);
        },
      });
    };
    let granted;
    let totals;
    try {
      granted = await store.reserveRelayLease(
        { leaseId: 'open-3', relayId: 'relay-1', networkId: net.id, bytes: 100_000 },
        nowMs,
      );
      totals = await store.getRelayLedgerTotals(owner.id, yearMonth);
    } finally {
      store.db.prepare = origPrepare;
    }

    assert.equal(granted?.bytes, 100_000);
    const fullScanReserved = Number(
      store.db.prepare('SELECT COALESCE(SUM(outstanding_bytes), 0) AS bytes FROM relay_byte_leases WHERE owner_id = ? AND year_month = ?')
        .get(owner.id, yearMonth).bytes,
    );
    assert.equal(fullScanReserved, 500_000);
    assert.equal(totals.reservedBytes, fullScanReserved);
    assert.equal((await store.getRelayLedgerTotals(otherOwner.id, yearMonth)).reservedBytes, 1_700_000);
    assert.equal((await store.getRelayLedgerTotals(owner.id, prevYearMonth)).reservedBytes, 700_000);

    const reserveSumQuery = capturedQueries.find((q) => q.sql.includes('SUM(outstanding_bytes)') && !q.sql.includes('control_bytes'));
    const totalsQuery = capturedQueries.find((q) => q.sql.includes('SUM(outstanding_bytes)') && q.sql.includes('control_bytes'));
    assert.ok(reserveSumQuery, 'reserveRelayLease must execute SUM(outstanding_bytes) query');
    assert.ok(totalsQuery, 'getRelayLedgerTotals must execute SUM(outstanding_bytes) subquery');
    assert.deepEqual(reserveSumQuery.params, [owner.id, yearMonth]);
    assert.deepEqual(totalsQuery.params, [{ owner: owner.id, month: yearMonth }]);

    const explainPlan = ({ sql, params }) =>
      store.db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...params).map((row) => String(row.detail));
    const reservePlan = explainPlan(reserveSumQuery);
    const totalsPlan = explainPlan(totalsQuery);
    const openIndexSearchPattern =
      /\bSEARCH\s+relay_byte_leases\s+USING\s+COVERING\s+INDEX\s+relay_byte_leases_open_owner_month\s*\(owner_id=\?\s+AND\s+year_month=\?(?:\s+AND\s+outstanding_bytes>\?)?\)/i;
    const openIndexScanPattern = /\bSCAN\b.*relay_byte_leases_open_owner_month/i;

    assert.ok(
      reservePlan.some((d) => openIndexSearchPattern.test(d)),
      `reserveRelayLease SUM must SEARCH covering index relay_byte_leases_open_owner_month by (owner_id=?, year_month=?), got: ${JSON.stringify(reservePlan)}`,
    );
    assert.ok(
      !reservePlan.some((d) => openIndexScanPattern.test(d)),
      `reserveRelayLease SUM must not full-scan relay_byte_leases_open_owner_month, got: ${JSON.stringify(reservePlan)}`,
    );
    assert.ok(
      totalsPlan.some((d) => openIndexSearchPattern.test(d)),
      `getRelayLedgerTotals reserved_bytes must SEARCH covering index relay_byte_leases_open_owner_month by (owner_id=?, year_month=?), got: ${JSON.stringify(totalsPlan)}`,
    );
    assert.ok(
      !totalsPlan.some((d) => openIndexScanPattern.test(d)),
      `getRelayLedgerTotals reserved_bytes must not full-scan relay_byte_leases_open_owner_month, got: ${JSON.stringify(totalsPlan)}`,
    );

    // Verify quota enforcement matches exact unfiltered sum (no flaky wall-clock threshold).
    const remaining = quotaBytes - fullScanReserved;
    const cappedGrant = await store.reserveRelayLease(
      { leaseId: 'cap-hit', relayId: 'relay-1', networkId: net.id, bytes: remaining + 10_000 },
      nowMs,
    );
    assert.equal(cappedGrant?.bytes, remaining);
    const denied = await store.reserveRelayLease(
      { leaseId: 'cap-denied', relayId: 'relay-1', networkId: net.id, bytes: 1 },
      nowMs,
    );
    assert.equal(denied, null);
    assert.equal((await store.getRelayLedgerTotals(owner.id, yearMonth)).reservedBytes, quotaBytes);
  });

  test('SqliteStore countNetworkMemberStats merges 505 unique networks across 500-row chunks and deduplicates ids', async () => {
    const store = new SqliteStore({ seed: { allowSignup: false, maxNetworksPerUser: 10, defaultMaxPeers: 16, relayRateKbps: 4096 } });
    try {
      const owner = await store.createUser({ email: 'chunk-owner@local', passwordHash: TENANT_HASH, role: 'user' });
      const total = 505;
      const ids = Array.from({ length: total }, (_, i) => `net${String(i).padStart(4, '0')}`);
      const createdAt = '2026-12-01T00:00:00.000Z';
      const insertNetwork = store.db.prepare(
        'INSERT INTO networks (id, owner_id, name, admission_mode, join_key_enc, max_peers, peer_direct_max_rtt_ms, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
      );
      const insertMember = store.db.prepare(
        "INSERT INTO network_members (network_id, node_id, status, public_key_hex, nat_type, cumulative_relay_bytes, created_at) VALUES (?, ?, ?, ?, 'unknown', 0, ?)",
      );
      for (let i = 0; i < total; i++) {
        const id = ids[i];
        insertNetwork.run(id, owner.id, `chunk-net-${i}`, 'key', 'k', 8, 300, createdAt);
        insertMember.run(id, 'node0001', 'authorized', 'ab'.repeat(32), createdAt);
        if (i === 0) insertMember.run(id, 'node0002', 'paused', 'cd'.repeat(32), createdAt);
        if (i === total - 1) {
          insertMember.run(id, 'node0002', 'authorized', 'ce'.repeat(32), createdAt);
          insertMember.run(id, 'node0003', 'pending', 'cf'.repeat(32), createdAt);
        }
      }
      const requested = [...ids, ids[0], ids[250], ids[total - 1]];
      const stats = await store.countNetworkMemberStats(requested);
      assert.equal(stats.size, total);
      for (const id of ids) {
        assert.ok(stats.has(id), `missing stats for ${id}`);
      }
      assert.deepEqual(stats.get(ids[0]), { totalDevices: 2, pendingCount: 0 });
      assert.deepEqual(stats.get(ids[499]), { totalDevices: 1, pendingCount: 0 });
      assert.deepEqual(stats.get(ids[500]), { totalDevices: 1, pendingCount: 0 });
      assert.deepEqual(stats.get(ids[total - 1]), { totalDevices: 2, pendingCount: 1 });
    } finally {
      await store.close();
    }
  });

  test('PgStore batch aggregate SQL contracts, empty-list short-circuit, and numeric parsing', async () => {
    const calls = [];
    const store = new PgStore(async (sql, params = []) => {
      calls.push({ sql, params });
      if (sql.includes('SUM(cumulative_relay_bytes)')) {
        return { rows: [{ total: '9876543210' }] };
      }
      if (sql.includes('FROM networks GROUP BY owner_id')) {
        return { rows: [{ owner_id: 'u1', count: '3' }, { owner_id: 'u2', count: '1' }] };
      }
      if (sql.includes('FROM users GROUP BY group_id')) {
        assert.ok(!sql.includes('password_hash') && !sql.includes('email'), 'countUsersByGroup must not select sensitive user columns');
        return { rows: [{ group_id: 'grp_default', count: '5' }, { group_id: 'grp_pro', count: '2' }] };
      }
      if (sql.includes('FROM users WHERE group_id = $1')) {
        assert.ok(!sql.includes('password_hash') && !sql.includes('email'), 'countUsersInGroup must not select sensitive user columns');
        return { rows: [{ count: params[0] === 'grp_pro' ? '2' : '0' }] };
      }
      if (sql.includes('FROM monthly_relay_usage WHERE year_month = $1')) {
        return { rows: [{ user_id: 'u1', relay_bytes: '4096' }] };
      }
      if (sql.includes('WHERE network_id = ANY($1::text[])')) {
        return { rows: [{ network_id: 'n1', total_devices: '4', pending_count: '2' }] };
      }
      return { rows: [] };
    });

    assert.equal(await store.sumCumulativeRelayBytes(), 9876543210);
    const ownerCounts = await store.countNetworksByOwner();
    assert.equal(ownerCounts.get('u1'), 3);
    assert.equal(ownerCounts.get('u2'), 1);

    const groupCounts = await store.countUsersByGroup();
    assert.equal(groupCounts.get('grp_default'), 5);
    assert.equal(groupCounts.get('grp_pro'), 2);
    assert.equal(groupCounts.has('grp_empty'), false);
    assert.equal(await store.countUsersInGroup('grp_pro'), 2);
    assert.equal(await store.countUsersInGroup('grp_empty'), 0);

    const usage = await store.listMonthlyRelayUsage('2026-12');
    assert.equal(usage.get('u1'), 4096);

    const callsBeforeEmpty = calls.length;
    const emptyStats = await store.countNetworkMemberStats([]);
    assert.equal(emptyStats.size, 0);
    assert.equal(calls.length, callsBeforeEmpty, 'empty networkIds must not execute SQL');

    const stats = await store.countNetworkMemberStats(['n1', 'n2', 'n1']);
    assert.deepEqual(stats.get('n1'), { totalDevices: 4, pendingCount: 2 });
    assert.equal(stats.get('n2'), undefined);
    const lastCall = calls.at(-1);
    assert.deepEqual(lastCall.params, [['n1', 'n2']], 'duplicate networkIds are deduplicated');
  });

  test('PgStore initSchema serializes idx_monthly_relay_usage_month_user and idx_users_group_id under pg_advisory_xact_lock', async () => {
    const executedSql = [];
    const pg = new PgStore(async (sql) => {
      executedSql.push(sql.trim());
      return { rows: [] };
    });
    await pg.initSchema();

    const monthlyIdx = executedSql.findIndex((sql) =>
      /^CREATE INDEX IF NOT EXISTS idx_monthly_relay_usage_month_user ON monthly_relay_usage\(year_month, user_id\)$/i.test(
        sql,
      ),
    );
    const groupIdx = executedSql.findIndex((sql) =>
      /^CREATE INDEX IF NOT EXISTS idx_users_group_id ON users\(group_id\)$/i.test(sql),
    );
    assert.ok(monthlyIdx > 1, 'idx_monthly_relay_usage_month_user must be created without relay_bytes');
    assert.equal(groupIdx, monthlyIdx + 1, 'idx_users_group_id must be created in the same locked transaction');
    assert.match(executedSql[monthlyIdx - 1], /^SELECT pg_advisory_xact_lock\(\$1::bigint\)$/i);
    assert.equal(executedSql[monthlyIdx - 2].toUpperCase(), 'BEGIN');
    assert.equal(executedSql[groupIdx + 1].toUpperCase(), 'COMMIT');
  });

  test('PgStore initSchema serializes relay_byte_leases_open_owner_month under pg_advisory_xact_lock', async () => {
    const executedSql = [];
    const pg = new PgStore(async (sql) => {
      executedSql.push(sql.replace(/\s+/g, ' ').trim());
      return { rows: [] };
    });
    await pg.initSchema();

    const openIdxMatches = executedSql
      .map((sql, idx) => ({ sql, idx }))
      .filter(({ sql }) => /CREATE INDEX IF NOT EXISTS relay_byte_leases_open_owner_month\b/i.test(sql));
    assert.equal(openIdxMatches.length, 1, 'relay_byte_leases_open_owner_month must be created exactly once');
    const { idx: openIdx, sql: ddl } = openIdxMatches[0];
    assert.match(
      ddl,
      /^CREATE INDEX IF NOT EXISTS relay_byte_leases_open_owner_month ON relay_byte_leases \(owner_id, year_month, outstanding_bytes\) WHERE outstanding_bytes > 0$/i,
    );
    assert.ok(openIdx >= 2, 'relay_byte_leases_open_owner_month must be created inside a locked transaction');
    assert.match(executedSql[openIdx - 1], /^SELECT pg_advisory_xact_lock\(\$1::bigint\)$/i);
    assert.equal(executedSql[openIdx - 2].toUpperCase(), 'BEGIN');
    assert.equal(executedSql[openIdx + 1]?.toUpperCase(), 'COMMIT');
  });

  test('SqliteStore EXPLAIN QUERY PLAN uses indexes for user group counts and monthly relay usage', async () => {
    const store = new SqliteStore();
    try {
      const explain = (sql, ...params) =>
        store.db
          .prepare(`EXPLAIN QUERY PLAN ${sql}`)
          .all(...params)
          .map((row) => String(row.detail))
          .join(' | ');

      const groupByPlan = explain('SELECT group_id, COUNT(*) AS count FROM users GROUP BY group_id');
      assert.match(groupByPlan, /COVERING INDEX idx_users_group_id/i, `unexpected GROUP BY plan: ${groupByPlan}`);

      const singleGroupPlan = explain('SELECT COUNT(*) AS count FROM users WHERE group_id = ?', 'grp_default');
      assert.match(singleGroupPlan, /COVERING INDEX idx_users_group_id/i, `unexpected single-group COUNT plan: ${singleGroupPlan}`);

      const deleteCheckPlan = explain('SELECT COUNT(*) AS n FROM users WHERE group_id = ?', 'grp_default');
      assert.match(deleteCheckPlan, /COVERING INDEX idx_users_group_id/i, `unexpected deleteUserGroup COUNT plan: ${deleteCheckPlan}`);

      const monthlyPlan = explain(
        'SELECT user_id, CAST(relay_bytes AS TEXT) AS relay_bytes FROM monthly_relay_usage WHERE year_month = ?',
        '2026-12',
      );
      assert.match(
        monthlyPlan,
        /INDEX idx_monthly_relay_usage_month_user/i,
        `unexpected monthly usage plan: ${monthlyPlan}`,
      );
    } finally {
      await store.close();
    }
  });
});

describe('buildSyntheticDefaultGroup and resolveEffectiveGroupFromMap', () => {
  const epoch = new Date(0).toISOString();
  const settings = { allowSignup: false, maxNetworksPerUser: 4, defaultMaxPeers: 6, relayRateKbps: 512 };
  const defaultGroup = {
    id: DEFAULT_GROUP_ID,
    code: DEFAULT_GROUP_CODE,
    name: DEFAULT_GROUP_NAME,
    description: '默认组',
    isDefault: true,
    maxNetworks: 4,
    maxPeersPerNetwork: 6,
    relayRateKbps: 512,
    monthlyRelayQuotaBytes: null,
    createdAt: epoch,
    updatedAt: epoch,
  };
  const vipGroup = {
    ...defaultGroup,
    id: 'grp_vip000000000000',
    code: 'vip',
    name: 'VIP',
    isDefault: false,
    maxNetworks: 20,
    maxPeersPerNetwork: 16,
    relayRateKbps: 4096,
  };
  const T0 = Date.parse('2026-11-01T00:00:00.000Z');

  test('buildSyntheticDefaultGroup maps quota settings and fixed epoch timestamps', () => {
    assert.deepEqual(buildSyntheticDefaultGroup(settings), {
      id: DEFAULT_GROUP_ID,
      code: DEFAULT_GROUP_CODE,
      name: DEFAULT_GROUP_NAME,
      description: '',
      isDefault: true,
      maxNetworks: 4,
      maxPeersPerNetwork: 6,
      relayRateKbps: 512,
      monthlyRelayQuotaBytes: null,
      createdAt: epoch,
      updatedAt: epoch,
    });
  });

  test('resolveEffectiveGroupFromMap keeps assigned group when not expired and present', () => {
    const groupById = new Map([['grp_vip000000000000', vipGroup], [DEFAULT_GROUP_ID, defaultGroup]]);
    const result = resolveEffectiveGroupFromMap(
      { groupId: vipGroup.id, groupExpiresAt: '2026-11-02T00:00:00.000Z' },
      groupById,
      defaultGroup,
      T0,
    );
    assert.deepEqual(result, { assigned: vipGroup, effectiveGroup: vipGroup, isExpiredFallback: false });
  });

  test('resolveEffectiveGroupFromMap falls back to default group on expiration boundary', () => {
    const groupById = new Map([[vipGroup.id, vipGroup], [DEFAULT_GROUP_ID, defaultGroup]]);
    const atExpiry = resolveEffectiveGroupFromMap(
      { groupId: vipGroup.id, groupExpiresAt: '2026-11-01T00:00:00.000Z' },
      groupById,
      defaultGroup,
      T0,
    );
    assert.deepEqual(atExpiry, { assigned: vipGroup, effectiveGroup: defaultGroup, isExpiredFallback: true });
    const afterExpiry = resolveEffectiveGroupFromMap(
      { groupId: vipGroup.id, groupExpiresAt: '2026-10-31T23:59:59.999Z' },
      groupById,
      defaultGroup,
      T0,
    );
    assert.deepEqual(afterExpiry, { assigned: vipGroup, effectiveGroup: defaultGroup, isExpiredFallback: true });
  });

  test('resolveEffectiveGroupFromMap treats unparsable expiration as non-expired', () => {
    const groupById = new Map([[vipGroup.id, vipGroup], [DEFAULT_GROUP_ID, defaultGroup]]);
    const result = resolveEffectiveGroupFromMap({ groupId: vipGroup.id, groupExpiresAt: 'not-a-date' }, groupById, defaultGroup, T0);
    assert.deepEqual(result, { assigned: vipGroup, effectiveGroup: vipGroup, isExpiredFallback: false });
  });

  test('resolveEffectiveGroupFromMap falls back when assigned group is missing without expired flag', () => {
    const groupById = new Map([[DEFAULT_GROUP_ID, defaultGroup]]);
    const result = resolveEffectiveGroupFromMap(
      { groupId: 'grp_missing00000000', groupExpiresAt: '2026-11-02T00:00:00.000Z' },
      groupById,
      defaultGroup,
      T0,
    );
    assert.deepEqual(result, { assigned: null, effectiveGroup: defaultGroup, isExpiredFallback: false });
  });

  test('resolveEffectiveGroupFromMap returns undefined effectiveGroup when default group is missing too', () => {
    const result = resolveEffectiveGroupFromMap(
      { groupId: 'grp_missing00000000', groupExpiresAt: null },
      new Map(),
      undefined,
      T0,
    );
    assert.deepEqual(result, { assigned: null, effectiveGroup: undefined, isExpiredFallback: false });
  });

  test('resolveEffectiveGroupFromMap matches SqliteStore.resolveEffectiveUserQuota across branches', async () => {
    const store = new SqliteStore({ seed: settings });
    try {
      const vip = await store.createUserGroup({
        code: 'vip',
        name: 'VIP',
        maxNetworks: 20,
        maxPeersPerNetwork: 16,
        relayRateKbps: 4096,
      });
      const user = await store.createUser({ email: 'map-match@local', passwordHash: 'h', role: 'user', groupId: vip.id });
      const groups = await store.listUserGroups();
      const groupById = new Map(groups.map((g) => [g.id, g]));
      const fallback = groups.find((g) => g.isDefault);

      await store.updateUserByAdmin(user.id, { groupExpiresAt: '2026-11-02T00:00:00.000Z' });
      const activeQuota = await store.resolveEffectiveUserQuota(user.id, T0);
      const activeMap = resolveEffectiveGroupFromMap(await store.findUserById(user.id), groupById, fallback, T0);
      assert.equal(activeMap.effectiveGroup.id, activeQuota.group.id);
      assert.equal(activeMap.isExpiredFallback, activeQuota.isExpiredFallback);
      assert.equal(activeMap.isExpiredFallback, false);

      const expiredAt = Date.parse('2026-11-02T00:00:01.000Z');
      const expiredQuota = await store.resolveEffectiveUserQuota(user.id, expiredAt);
      const expiredMap = resolveEffectiveGroupFromMap(await store.findUserById(user.id), groupById, fallback, expiredAt);
      assert.equal(expiredMap.effectiveGroup.id, expiredQuota.group.id);
      assert.equal(expiredMap.effectiveGroup.code, 'default');
      assert.equal(expiredMap.isExpiredFallback, expiredQuota.isExpiredFallback);
      assert.equal(expiredMap.isExpiredFallback, true);

      await store.updateUserByAdmin(user.id, { groupExpiresAt: '2026-11-02T00:00:00.000Z' });
      store.db.prepare('UPDATE users SET group_id = ? WHERE id = ?').run('grp_missing00000000', user.id);
      const missingQuota = await store.resolveEffectiveUserQuota(user.id, T0);
      const missingMap = resolveEffectiveGroupFromMap(await store.findUserById(user.id), groupById, fallback, T0);
      assert.equal(missingMap.effectiveGroup.id, missingQuota.group.id);
      assert.equal(missingMap.isExpiredFallback, missingQuota.isExpiredFallback);
      assert.equal(missingMap.isExpiredFallback, false);
    } finally {
      await store.close();
    }
  });

  test('SqliteStore synthetic default group fallback equals buildSyntheticDefaultGroup', async () => {
    const store = new SqliteStore({ seed: settings });
    try {
      store.db.prepare('DELETE FROM user_groups').run();
      const user = await store.createUser({ email: 'no-groups@local', passwordHash: 'h', role: 'user' });
      assert.equal(user.groupId, DEFAULT_GROUP_ID);
      const quota = await store.resolveEffectiveUserQuota(user.id, T0);
      assert.deepEqual(quota.group, buildSyntheticDefaultGroup(await store.getSettings()));
      assert.equal(quota.isExpiredFallback, false);
    } finally {
      await store.close();
    }
  });

  test('SqliteStore batch quota methods handle missing group, corrupted default, synthetic fallback, chunking, and 1-query bound', async () => {
    const store = new SqliteStore({ seed: { ...settings, relayRateKbps: 640 } });
    try {
      const pro = await store.createUserGroup({
        code: 'batch_pro',
        name: 'Batch Pro',
        maxNetworks: 100,
        maxPeersPerNetwork: 8,
        relayRateKbps: 2048,
        monthlyRelayQuotaBytes: 123_456,
      });
      const admin = await store.createUser({ email: 'batch-admin@local', passwordHash: 'h', role: 'admin', groupId: pro.id });
      const missingGroupUser = await store.createUser({ email: 'batch-missing@local', passwordHash: 'h', role: 'user', groupId: pro.id });
      store.db.prepare('UPDATE users SET group_id = ? WHERE id = ?').run('grp_missing00000000', missingGroupUser.id);

      const missingNet = await store.createNetwork({ ownerId: missingGroupUser.id, name: 'Missing Group Net', admissionMode: 'key', maxPeers: 4 });
      const missingRates = await store.resolveNetworkRelayRates([missingNet.id], T0);
      const missingQuotas = await store.resolveNetworkOwnerQuotas([missingNet.id], T0);
      assert.equal(missingRates.get(missingNet.id), 640);
      assert.equal(missingQuotas.get(missingNet.id)?.relayRateKbps, 640);
      assert.equal(missingQuotas.get(missingNet.id)?.isExpiredFallback, false);

      // Query count assertion for N=50 networks
      const fiftyNetIds = [];
      for (let i = 0; i < 50; i += 1) {
        const net = await store.createNetwork({ ownerId: admin.id, name: `net-${i}`, admissionMode: 'key', maxPeers: 4 });
        fiftyNetIds.push(net.id);
      }

      const executedSql = [];
      const origPrepare = store.db.prepare.bind(store.db);
      store.db.prepare = (sql) => {
        executedSql.push(sql);
        return origPrepare(sql);
      };
      try {
        // Empty input -> 0 queries
        assert.equal((await store.resolveNetworkRelayRates([], T0)).size, 0);
        assert.equal((await store.resolveNetworkOwnerQuotas([], T0)).size, 0);
        assert.equal(executedSql.length, 0);

        // N=50 rates -> 1 query, no monthly_relay_usage
        const rates50 = await store.resolveNetworkRelayRates(fiftyNetIds, T0);
        assert.equal(rates50.size, 50);
        assert.equal(executedSql.length, 1);
        assert.equal(executedSql[0].includes('monthly_relay_usage'), false);

        // N=50 owner quotas -> 1 query, single users join
        executedSql.length = 0;
        const quotas50 = await store.resolveNetworkOwnerQuotas(fiftyNetIds, T0);
        assert.equal(quotas50.size, 50);
        assert.equal(executedSql.length, 1);
        assert.equal((executedSql[0].match(/\busers\b/g) ?? []).length, 1);

        // Chunking > 500 IDs: place real networks at 500th (index 499, chunk 1) and 501st (index 500, chunk 2)
        store.db.prepare = origPrepare;
        const chunk2Group = await store.createUserGroup({
          code: 'batch_chunk2',
          name: 'Batch Chunk 2',
          maxNetworks: 10,
          maxPeersPerNetwork: 8,
          relayRateKbps: 3072,
          monthlyRelayQuotaBytes: 333_333,
        });
        const chunk2User = await store.createUser({
          email: 'batch-chunk2@local',
          passwordHash: 'h',
          role: 'user',
          groupId: chunk2Group.id,
        });
        const netAt500 = await store.createNetwork({ ownerId: admin.id, name: 'net-pos-500', admissionMode: 'key', maxPeers: 4 });
        const netAt501 = await store.createNetwork({ ownerId: chunk2User.id, name: 'net-pos-501', admissionMode: 'key', maxPeers: 4 });
        const ids520 = [...fiftyNetIds.slice(0, 49)];
        for (let i = 0; i < 450; i += 1) ids520.push(`ghost${String(i).padStart(11, '0')}`);
        ids520.push(netAt500.id); // index 499 (500th ID, end of chunk 1)
        ids520.push(netAt501.id); // index 500 (501st ID, start of chunk 2)
        for (let i = 0; i < 19; i += 1) ids520.push(`tail${String(i).padStart(12, '0')}`);
        assert.equal(ids520.length, 520);

        store.db.prepare = (sql) => {
          executedSql.push(sql);
          return origPrepare(sql);
        };
        executedSql.length = 0;
        const rates520 = await store.resolveNetworkRelayRates(ids520, T0);
        assert.equal(rates520.size, 51);
        assert.equal(executedSql.length, 2);
        assert.equal(rates520.get(netAt500.id), 2048);
        assert.equal(rates520.get(netAt501.id), 3072);

        executedSql.length = 0;
        const quotas520 = await store.resolveNetworkOwnerQuotas(ids520, T0);
        assert.equal(quotas520.size, 51);
        assert.equal(executedSql.length, 2);
        assert.equal(quotas520.get(netAt500.id)?.ownerId, admin.id);
        assert.equal(quotas520.get(netAt500.id)?.relayRateKbps, 2048);
        assert.equal(quotas520.get(netAt500.id)?.monthlyRelayQuotaBytes, 123_456);
        assert.equal(quotas520.get(netAt501.id)?.ownerId, chunk2User.id);
        assert.equal(quotas520.get(netAt501.id)?.relayRateKbps, 3072);
        assert.equal(quotas520.get(netAt501.id)?.monthlyRelayQuotaBytes, 333_333);
      } finally {
        store.db.prepare = origPrepare;
      }

      // Fallback priority chain with distinct rates and monthly quotas at every layer:
      // 1) Active is_default=1 group (non-grp_default): rate 1111, quota 111_000
      const customDefault = await store.createUserGroup({
        code: 'batch_custom_def',
        name: 'Batch Custom Default',
        maxNetworks: 10,
        maxPeersPerNetwork: 8,
        relayRateKbps: 1111,
        monthlyRelayQuotaBytes: 111_000,
      });
      await store.updateUserGroup(customDefault.id, { isDefault: true });
      // 2) grp_default (is_default=0): rate 2222, quota 222_000 (distinct from both active default and synthetic settings)
      store.db
        .prepare("UPDATE user_groups SET relay_rate_kbps = 2222, monthly_relay_quota_bytes = 222000 WHERE id = 'grp_default'")
        .run();
      // 3) Synthetic default from system_settings: rate 640, quota null
      store.db.prepare("UPDATE system_settings SET value = '640' WHERE key = 'relay_rate_kbps'").run();

      // Layer 1: active is_default=1 wins over grp_default and synthetic
      assert.equal((await store.resolveNetworkRelayRates([missingNet.id], T0)).get(missingNet.id), 1111);
      const activeDefQuota = (await store.resolveNetworkOwnerQuotas([missingNet.id], T0)).get(missingNet.id);
      assert.equal(activeDefQuota?.relayRateKbps, 1111);
      assert.equal(activeDefQuota?.monthlyRelayQuotaBytes, 111_000);

      // Layer 2: is_default = 0 on all groups -> falls back to grp_default (NOT synthetic)
      store.db.prepare('UPDATE user_groups SET is_default = 0').run();
      assert.equal((await store.resolveNetworkRelayRates([missingNet.id], T0)).get(missingNet.id), 2222);
      const grpDefQuota = (await store.resolveNetworkOwnerQuotas([missingNet.id], T0)).get(missingNet.id);
      assert.equal(grpDefQuota?.relayRateKbps, 2222);
      assert.equal(grpDefQuota?.monthlyRelayQuotaBytes, 222_000);

      // Layer 3: user_groups empty -> falls back to buildSyntheticDefaultGroup(settings)
      store.db.prepare('DELETE FROM user_groups').run();
      const synthetic = buildSyntheticDefaultGroup(await store.getSettings());
      assert.notEqual(synthetic.relayRateKbps, 2222);
      assert.notEqual(synthetic.monthlyRelayQuotaBytes, 222_000);
      assert.equal((await store.resolveNetworkRelayRates([missingNet.id], T0)).get(missingNet.id), synthetic.relayRateKbps);
      const synthQuota = (await store.resolveNetworkOwnerQuotas([missingNet.id], T0)).get(missingNet.id);
      assert.equal(synthQuota?.relayRateKbps, synthetic.relayRateKbps);
      assert.equal(synthQuota?.monthlyRelayQuotaBytes, synthetic.monthlyRelayQuotaBytes);
      assert.equal(synthQuota?.isExpiredFallback, false);
    } finally {
      await store.close();
    }
  });

  test('PgStore batch quota methods execute single ANY($1::text[]) query and handle empty and fallback cases', async () => {
    const calls = [];
    const store = new PgStore(async (sql, params = []) => {
      calls.push({ sql, params });
      if (sql.includes('FROM system_settings')) {
        return { rows: [{ key: 'relay_rate_kbps', value: '777' }] };
      }
      if (sql.includes('monthly_relay_usage')) {
        return {
          rows: [
            {
              network_id: 'net1',
              owner_id: 'u1',
              owner_role: 'admin',
              group_expires_at: new Date('2026-11-01T00:00:00.000Z'),
              assigned_rate_kbps: 2048,
              assigned_quota_bytes: '99999',
              default_rate_kbps: null,
              default_quota_bytes: null,
              relay_bytes: '1234',
            },
          ],
        };
      }
      return {
        rows: [
          {
            network_id: 'net1',
            group_expires_at: new Date('2026-11-01T00:00:00.000Z'),
            assigned_rate_kbps: 2048,
            default_rate_kbps: 512,
          },
        ],
      };
    });

    // Empty input -> 0 queries
    assert.equal((await store.resolveNetworkRelayRates([], T0)).size, 0);
    assert.equal((await store.resolveNetworkOwnerQuotas([], T0)).size, 0);
    assert.equal(calls.length, 0);

    // Relay rates -> 1 query with ANY($1::text[]), no monthly_relay_usage
    const expiredAt = Date.parse('2026-11-02T00:00:00.000Z');
    const rates = await store.resolveNetworkRelayRates(['net1', 'net1', 'net2'], expiredAt);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].sql.includes('ANY($1::text[])'), true);
    assert.equal(calls[0].sql.includes('monthly_relay_usage'), false);
    assert.deepEqual(calls[0].params[0], ['net1', 'net2']);
    assert.equal(rates.get('net1'), 512);
    assert.equal(rates.has('net2'), false);

    // Owner quotas with missing default group -> falls back to synthetic default settings
    calls.length = 0;
    const quotas = await store.resolveNetworkOwnerQuotas(['net1'], expiredAt);
    assert.equal(calls.length, 2); // 1 batch query + 1 lazy system_settings fallback
    assert.equal(calls[0].sql.includes('ANY($1::text[])'), true);
    assert.deepEqual(quotas.get('net1'), {
      ownerId: 'u1',
      isAdmin: true,
      relayRateKbps: 777,
      monthlyRelayQuotaBytes: null,
      dbUsedBytes: 1234,
      yearMonth: '2026-11',
      groupExpiresAt: '2026-11-01T00:00:00.000Z',
      isExpiredFallback: true,
    });
  });
});

const ALLOWED_MEMBER_RAW_COLUMNS = new Set([
  'name',
  'note',
  'pwa_subdomain',
  'candidate_public_key_hex',
  'device_role',
  'last_ip',
  'last_seen_at',
]);

registerStoreContractSuite(
  'SqliteStore',
  async (seed) => {
    const store = new SqliteStore({ seed });
    return {
      store,
      cleanup: () => store.close(),
      setRawMemberFields: async (networkId, nodeId, fields) => {
        const entries = Object.entries(fields);
        for (const [col] of entries) {
          assert.ok(ALLOWED_MEMBER_RAW_COLUMNS.has(col), `unexpected member column: ${col}`);
        }
        const assignments = entries.map(([col]) => `${col} = ?`).join(', ');
        const params = entries.map(([, val]) => val);
        store.db
          .prepare(`UPDATE network_members SET ${assignments} WHERE network_id = ? AND node_id = ?`)
          .run(...params, networkId, nodeId);
      },
      assertTransactionCleanedUp: async () => {
        if (typeof store.db.isTransaction === 'boolean') {
          assert.equal(store.db.isTransaction, false, 'SQLite handle must not remain inside a transaction');
        }
        store.db.exec('BEGIN IMMEDIATE');
        store.db.exec('ROLLBACK');
      },
    };
  },
);

describe('SqliteStore flushMemberTelemetry statement preparation bounds', () => {
  test('reuses prepared statements with O(1) prepare count across multi-row batches and preserves accounting totals', async (t) => {
    const store = new SqliteStore({ seed: { maxNetworksPerUser: 5, defaultMaxPeers: 8 } });
    t.after(() => store.close());

    const owner1 = await store.createUser({ email: 'prep-1@local', passwordHash: 'h', role: 'user' });
    const owner2 = await store.createUser({ email: 'prep-2@local', passwordHash: 'h', role: 'user' });
    const net1 = await store.createNetwork({
      ownerId: owner1.id,
      name: 'Prep Net 1',
      admissionMode: 'key',
      joinKeyEnc: 'prep-k1',
      maxPeers: 4,
    });
    const net2 = await store.createNetwork({
      ownerId: owner2.id,
      name: 'Prep Net 2',
      admissionMode: 'key',
      joinKeyEnc: 'prep-k2',
      maxPeers: 4,
    });

    for (const [net, nodeId, byte] of [
      [net1, '11000001', '11'],
      [net1, '11000002', '22'],
      [net2, '22000001', '33'],
      [net2, '22000002', '44'],
    ]) {
      await store.upsertMemberJoinAttempt({
        networkId: net.id,
        nodeId,
        publicKeyHex: byte.repeat(32),
        joinKeyMatched: true,
        verifiedJoinKeyEnc: net.joinKeyEnc,
      });
    }

    const origPrepare = store.db.prepare.bind(store.db);
    let prepareCalls = 0;
    store.db.prepare = (sql) => {
      prepareCalls += 1;
      return origPrepare(sql);
    };
    t.after(() => {
      store.db.prepare = origPrepare;
    });

    // Small 2-row batch
    prepareCalls = 0;
    await store.flushMemberTelemetry([
      {
        networkId: net1.id,
        nodeId: '11000001',
        relayBytesDelta: 100,
        lastIp: '198.51.100.1',
        natType: 'cone',
        lastSeenAt: '2026-11-01T00:00:00.000Z',
      },
      {
        networkId: net2.id,
        nodeId: '22000001',
        relayBytesDelta: 200,
        lastIp: '203.0.113.1',
        natType: 'symmetric',
        lastSeenAt: '2026-11-01T00:00:00.000Z',
      },
    ]);
    const smallBatchPrepares = prepareCalls;

    // Larger 12-row batch spanning 2 networks, 4 members, 2 months, zero-delta, and separately-settled rows
    prepareCalls = 0;
    await store.flushMemberTelemetry([
      { networkId: net1.id, nodeId: '11000001', relayBytesDelta: 50, lastSeenAt: '2026-11-02T00:00:00.000Z' },
      { networkId: net1.id, nodeId: '11000001', relayBytesDelta: 75, lastIp: '198.51.100.10', lastSeenAt: '2026-11-03T00:00:00.000Z' },
      { networkId: net1.id, nodeId: '11000002', relayBytesDelta: 125, natType: 'cone', lastSeenAt: '2026-11-04T00:00:00.000Z' },
      { networkId: net1.id, nodeId: '11000002', relayBytesDelta: 250, lastSeenAt: '2026-12-01T00:00:00.000Z' },
      { networkId: net1.id, nodeId: '11000002', relayBytesDelta: 0, lastIp: '198.51.100.20', lastSeenAt: '2026-12-02T00:00:00.000Z' },
      { networkId: net1.id, nodeId: '11000001', relayBytesDelta: 300, relayBytesSettledSeparately: true, lastSeenAt: '2026-11-05T00:00:00.000Z' },
      { networkId: net2.id, nodeId: '22000001', relayBytesDelta: 40, lastSeenAt: '2026-11-05T00:00:00.000Z' },
      { networkId: net2.id, nodeId: '22000001', relayBytesDelta: 60, lastSeenAt: '2026-11-06T00:00:00.000Z' },
      { networkId: net2.id, nodeId: '22000002', relayBytesDelta: 80, natType: 'cone', lastSeenAt: '2026-11-07T00:00:00.000Z' },
      { networkId: net2.id, nodeId: '22000002', relayBytesDelta: 90, lastSeenAt: '2026-12-03T00:00:00.000Z' },
      { networkId: net2.id, nodeId: '22000002', relayBytesDelta: 500, relayBytesSettledSeparately: true, lastSeenAt: '2026-12-04T00:00:00.000Z' },
      { networkId: net2.id, nodeId: '22000001', relayBytesDelta: 10, lastIp: '203.0.113.10', lastSeenAt: '2026-11-08T00:00:00.000Z' },
    ]);
    const largeBatchPrepares = prepareCalls;

    assert.ok(smallBatchPrepares <= 3, `expected <= 3 prepares for 2-row batch, got ${smallBatchPrepares}`);
    assert.ok(largeBatchPrepares <= 3, `expected <= 3 prepares for 12-row batch, got ${largeBatchPrepares}`);
    assert.equal(largeBatchPrepares, smallBatchPrepares, 'prepare count must stay constant regardless of batch size');

    // Verify accounting totals
    store.db.prepare = origPrepare;
    const n1Members = await store.listMembers(net1.id);
    const n2Members = await store.listMembers(net2.id);
    assert.equal(n1Members.find((m) => m.nodeId === '11000001')?.cumulativeRelayBytes, 525);
    assert.equal(n1Members.find((m) => m.nodeId === '11000001')?.lastIp, '198.51.100.10');
    assert.equal(n1Members.find((m) => m.nodeId === '11000002')?.cumulativeRelayBytes, 375);
    assert.equal(n1Members.find((m) => m.nodeId === '11000002')?.lastIp, '198.51.100.20');
    assert.equal(n2Members.find((m) => m.nodeId === '22000001')?.cumulativeRelayBytes, 310);
    assert.equal(n2Members.find((m) => m.nodeId === '22000001')?.lastIp, '203.0.113.10');
    assert.equal(n2Members.find((m) => m.nodeId === '22000002')?.cumulativeRelayBytes, 670);

    assert.equal(await store.getMonthlyRelayUsage(owner1.id, '2026-11'), 350);
    assert.equal(await store.getMonthlyRelayUsage(owner1.id, '2026-12'), 250);
    assert.equal(await store.getMonthlyRelayUsage(owner2.id, '2026-11'), 390);
    assert.equal(await store.getMonthlyRelayUsage(owner2.id, '2026-12'), 90);
    assert.equal(await store.sumCumulativeRelayBytes(), 1880);
  });
});

function findUncoveredGatewayStoreMethods(typesText, contractText) {
  const typesSf = ts.createSourceFile('types.ts', typesText, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const declared = [];
  ts.forEachChild(typesSf, (node) => {
    if (!ts.isInterfaceDeclaration(node) || node.name.text !== 'GatewayStore') return;
    const mods = ts.canHaveModifiers(node) ? ts.getModifiers(node) : undefined;
    if (!mods?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword)) return;
    for (const member of node.members) {
      if (
        (ts.isMethodSignature(member)
          || (ts.isPropertySignature(member) && member.type !== undefined && ts.isFunctionTypeNode(member.type)))
        && member.name !== undefined
        && (ts.isIdentifier(member.name) || ts.isStringLiteral(member.name))
      ) {
        declared.push(member.name.text);
      }
    }
  });
  assert.ok(declared.length > 0, 'expected export interface GatewayStore methods in gateway-server/src/store/types.ts');

  const contractSf = ts.createSourceFile('store-contract.mjs', contractText, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
  const invoked = new Set();
  const unwrap = (expr) => {
    let cur = expr;
    while (cur && (ts.isParenthesizedExpression(cur) || ts.isNonNullExpression(cur))) cur = cur.expression;
    return cur;
  };
  const visit = (node) => {
    if (ts.isCallExpression(node)) {
      const callee = unwrap(node.expression);
      if (callee && ts.isPropertyAccessExpression(callee)) {
        const recv = unwrap(callee.expression);
        if (recv && ts.isIdentifier(recv) && recv.text === 'store') {
          invoked.add(callee.name.text);
        }
      }
    }
    ts.forEachChild(node, visit);
  };
  ts.forEachChild(contractSf, visit);

  return declared.filter((name) => name !== 'close' && !invoked.has(name));
}

test('GatewayStore dual-backend contract coverage AST gate', () => {
  const typesPath = path.join(import.meta.dirname, '..', 'src', 'store', 'types.ts');
  const contractPath = path.join(import.meta.dirname, 'helpers', 'store-contract.mjs');
  const typesText = fs.readFileSync(typesPath, 'utf8');
  const contractText = fs.readFileSync(contractPath, 'utf8');

  const syntheticTypes = typesText.replace('close(): Promise<void>;', 'fooBar(): Promise<void>;\n  close(): Promise<void>;');
  assert.ok(
    findUncoveredGatewayStoreMethods(syntheticTypes, contractText).includes('fooBar'),
    'AST coverage gate must detect a synthetic uncovered GatewayStore.fooBar() method',
  );

  const uncovered = findUncoveredGatewayStoreMethods(typesText, contractText);
  assert.deepEqual(
    uncovered,
    [],
    `Uncovered GatewayStore methods missing from gateway-server/test/helpers/store-contract.mjs (add dual-backend contract tests to prevent SqliteStore/PgStore drift): ${uncovered.join(', ')}`,
  );
});
