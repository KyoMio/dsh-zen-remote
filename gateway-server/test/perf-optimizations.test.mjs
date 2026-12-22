import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';

import { deriveHostedRouteId } from '../dist/pwa-tunnel/domain.js';
import { PeerRateLimiter } from '../dist/peer-hub/rate-limiter.js';
import { PgStore } from '../dist/store/pg-store.js';
import { SqliteStore } from '../dist/store/sqlite-store.js';

test('#2 hosted_route_id uses idx_members_hosted_route_id in EXPLAIN QUERY PLAN and backfills existing rows', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zr-hosted-route-'));
  const dbPath = path.join(dir, 'gw.sqlite');
  try {
    const store1 = new SqliteStore({ path: dbPath });
    const admin = await store1.createUser({
      email: 'admin@example.com',
      passwordHash: 'hash',
      role: 'admin',
    });
    const net = await store1.createNetwork({
      ownerId: admin.id,
      name: 'net-1',
      admissionMode: 'both',
      joinKeyEnc: 'enc',
      maxPeers: 64,
    });
    await store1.upsertMemberJoinAttempt({
      networkId: net.id,
      nodeId: 'aabbccdd',
      publicKeyHex: '11'.repeat(32),
      name: 'Node A',
      joinKeyMatched: true,
    });
    await store1.close();

    // Simulate pre-migration row with hosted_route_id = NULL and reopen store.
    const raw = new DatabaseSync(dbPath);
    raw.exec('UPDATE network_members SET hosted_route_id = NULL');
    raw.close();

    const store2 = new SqliteStore({ path: dbPath });
    const routeId = deriveHostedRouteId(net.id, 'aabbccdd');
    const foundByRoute = await store2.findMemberByHostedRouteId(routeId);
    assert.equal(foundByRoute?.nodeId, 'aabbccdd');
    const foundByLabel = await store2.findMemberByPwaLabel(`d-${routeId}`);
    assert.equal(foundByLabel?.nodeId, 'aabbccdd');
    await store2.close();

    const inspect = new DatabaseSync(dbPath);
    const plan1 = inspect
      .prepare(
        "EXPLAIN QUERY PLAN SELECT network_id, node_id, status, name, pwa_subdomain FROM network_members WHERE hosted_route_id = ? AND status <> 'revoked' LIMIT 1",
      )
      .all(routeId)
      .map((r) => String(r.detail))
      .join(' ');
    const plan2 = inspect
      .prepare(
        "EXPLAIN QUERY PLAN SELECT network_id, node_id, status, name, pwa_subdomain FROM network_members WHERE hosted_route_id = ? AND status <> 'revoked' AND pwa_subdomain IS NULL LIMIT 1",
      )
      .all(routeId)
      .map((r) => String(r.detail))
      .join(' ');
    inspect.close();

    assert.match(plan1, /USING INDEX idx_members_hosted_route_id/);
    assert.match(plan2, /USING INDEX idx_members_hosted_route_id/);
    assert.doesNotMatch(plan1, /SCAN network_members/);
    assert.doesNotMatch(plan2, /SCAN network_members/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('#10 PeerRateLimiter.snapshotAllNetworkRates matches per-network liveRelayKbpsByNetwork', () => {
  let now = 10_000;
  const limiter = new PeerRateLimiter({ windowMs: 5000, now: () => now });
  assert.equal(limiter.tryRelay({ networkId: 'n1', nodeId: 'a', peerNodeId: 'b' }, 10240, 1024), true);
  assert.equal(limiter.tryRelay({ networkId: 'n1', nodeId: 'b', peerNodeId: 'a' }, 5120, 1024), true);
  assert.equal(limiter.tryRelay({ networkId: 'n2', nodeId: 'c', peerNodeId: 'd' }, 20480, 1024), true);

  const snap = limiter.snapshotAllNetworkRates();
  assert.equal(snap.get('n1'), limiter.liveRelayKbpsByNetwork('n1'));
  assert.equal(snap.get('n2'), limiter.liveRelayKbpsByNetwork('n2'));
  assert.equal(snap.size, 2);

  now += 6000;
  const expired = limiter.snapshotAllNetworkRates();
  assert.equal(expired.size, 0);
});

test('#10 SqliteStore batch aggregate methods return exact totals across multiple users and networks', async () => {
  const store = new SqliteStore();
  try {
    const admin = await store.createUser({ email: 'a@example.com', passwordHash: 'h', role: 'admin' });
    const u2 = await store.createUser({ email: 'u2@example.com', passwordHash: 'h', role: 'user' });
    const n1 = await store.createNetwork({ ownerId: admin.id, name: 'N1', admissionMode: 'both', joinKeyEnc: 'e', maxPeers: 10 });
    const n2 = await store.createNetwork({ ownerId: admin.id, name: 'N2', admissionMode: 'manual', joinKeyEnc: '', maxPeers: 10 });
    const n3 = await store.createNetwork({ ownerId: u2.id, name: 'N3', admissionMode: 'both', joinKeyEnc: 'e', maxPeers: 10 });

    await store.upsertMemberJoinAttempt({ networkId: n1.id, nodeId: '11111111', publicKeyHex: 'aa'.repeat(32), joinKeyMatched: true });
    await store.transitionMemberStatus(n1.id, '11111111', 'approve');
    await store.upsertMemberJoinAttempt({ networkId: n1.id, nodeId: '22222222', publicKeyHex: 'bb'.repeat(32), joinKeyMatched: false });
    await store.upsertMemberJoinAttempt({ networkId: n2.id, nodeId: '33333333', publicKeyHex: 'cc'.repeat(32), joinKeyMatched: false });
    await store.upsertMemberJoinAttempt({ networkId: n3.id, nodeId: '44444444', publicKeyHex: 'dd'.repeat(32), joinKeyMatched: true });
    await store.transitionMemberStatus(n3.id, '44444444', 'approve');

    await store.flushMemberTelemetry([
      { networkId: n1.id, nodeId: '11111111', relayBytesDelta: 1000, lastSeenAt: '2026-12-21T00:00:00Z' },
      { networkId: n3.id, nodeId: '44444444', relayBytesDelta: 2500, lastSeenAt: '2026-12-21T00:00:00Z' },
    ]);

    assert.equal(await store.sumCumulativeRelayBytes(), 3500);
    const ownerCounts = await store.countNetworksByOwner();
    assert.equal(ownerCounts.get(admin.id), 2);
    assert.equal(ownerCounts.get(u2.id), 1);

    const stats = await store.countNetworkMemberStats([n1.id, n2.id, n3.id]);
    assert.deepEqual(stats.get(n1.id), { totalDevices: 1, pendingCount: 1 });
    assert.deepEqual(stats.get(n2.id), { totalDevices: 0, pendingCount: 1 });
    assert.deepEqual(stats.get(n3.id), { totalDevices: 1, pendingCount: 0 });
    assert.equal((await store.countNetworkMemberStats([])).size, 0);

    const monthly = await store.listMonthlyRelayUsage('2026-12');
    assert.equal(monthly.get(admin.id), 1000);
    assert.equal(monthly.get(u2.id), 2500);
  } finally {
    await store.close();
  }
});

test('#12 PgStore.flushMemberTelemetry executes at most 2 bulk SQL statements and coalesces duplicates strictly', async () => {
  const statements = [];
  const pg = new PgStore(async (sql, params = []) => {
    statements.push({ sql: sql.trim(), params });
    return { rows: [] };
  });

  // 1. Batch with positive unsettled deltas + duplicates + settledSeparately
  const updates = [];
  for (let i = 0; i < 50; i += 1) {
    updates.push({
      networkId: `net-${String(i % 5).padStart(2, '0')}`,
      nodeId: `node-${String(i).padStart(3, '0')}`,
      relayBytesDelta: 100,
      lastIp: '1.2.3.4',
      natType: 'cone',
      lastSeenAt: '2026-12-21T00:00:00Z',
    });
  }
  // Duplicate member with earlier invalid natType followed by valid natType: invalid must be preserved!
  updates.push({
    networkId: 'net-00',
    nodeId: 'node-000',
    relayBytesDelta: 50,
    natType: 'invalid_nat',
    lastSeenAt: '2026-12-21T01:00:00Z',
  });
  updates.push({
    networkId: 'net-00',
    nodeId: 'node-000',
    relayBytesDelta: 25,
    natType: 'public',
    lastSeenAt: '2026-12-21T02:00:00Z',
  });

  await pg.flushMemberTelemetry(updates);
  const sqlCalls = statements.filter((s) => !/^(BEGIN|COMMIT|ROLLBACK)$/i.test(s.sql));
  assert.equal(sqlCalls.length, 2, 'must execute exactly 2 bulk SQL statements (UPDATE + INSERT)');
  assert.match(sqlCalls[0].sql, /UPDATE network_members AS m SET/i);
  assert.match(sqlCalls[0].sql, /FROM unnest/i);
  assert.match(sqlCalls[1].sql, /INSERT INTO monthly_relay_usage/i);
  assert.match(sqlCalls[1].sql, /FROM unnest/i);

  // Verify coalesced net-00/node-000 row is first (sorted) with summed delta 175 and preserved invalid_nat.
  const [netIds, nodeIds, deltas, , natTypes] = sqlCalls[0].params;
  assert.equal(netIds[0], 'net-00');
  assert.equal(nodeIds[0], 'node-000');
  assert.equal(deltas[0], 175);
  assert.equal(natTypes[0], 'invalid_nat');

  // 2. Batch with only settledSeparately / zero deltas executes only 1 bulk SQL statement.
  statements.length = 0;
  await pg.flushMemberTelemetry([
    { networkId: 'net-01', nodeId: 'node-001', relayBytesDelta: 500, relayBytesSettledSeparately: true },
    { networkId: 'net-01', nodeId: 'node-002', relayBytesDelta: 0, lastIp: '5.6.7.8' },
  ]);
  const sqlCalls2 = statements.filter((s) => !/^(BEGIN|COMMIT|ROLLBACK)$/i.test(s.sql));
  assert.equal(sqlCalls2.length, 1, 'must skip monthly_relay_usage statement when no unsettled positive deltas');
});
