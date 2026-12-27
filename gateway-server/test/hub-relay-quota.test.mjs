import { describe, test } from 'node:test';
import assert from 'node:assert/strict';

import { HubRelayQuotaManager } from '../dist/peer-hub/hub-relay-quota.js';
import { PeerRateLimiter } from '../dist/peer-hub/rate-limiter.js';
import { PeerWsHub } from '../dist/peer-hub/ws-hub.js';
import { deriveMasterKeyFromSecret } from '../dist/master-key.js';
import { SqliteStore } from '../dist/store/sqlite-store.js';
import { currentUtcYearMonth } from '../dist/store/types.js';

const FRAME_TYPE_HELLO = 0x01;
const FRAME_TYPE_DATA = 0x03;
const FRAME_TYPE_PING = 0x05;

function makeRelayFrame(srcNodeId, dstNodeId, frameType, totalBytes = 64) {
  const buf = Buffer.alloc(totalBytes, 0xaa);
  buf.writeUInt16BE(0x5a52, 0);
  buf.writeUInt8(0x01, 2);
  buf.writeUInt8(frameType, 3);
  Buffer.from(srcNodeId, 'hex').copy(buf, 4);
  Buffer.from(dstNodeId, 'hex').copy(buf, 8);
  return buf;
}

function makeFakeWs(bufferedAmount = 0) {
  const sent = [];
  return {
    OPEN: 1,
    CLOSED: 3,
    readyState: 1,
    bufferedAmount,
    sent,
    send(payload, _opts, cb) {
      sent.push(payload);
      if (typeof cb === 'function') cb();
    },
    terminate() {},
  };
}

function makeConn(networkId, nodeId, ownerId, ws = makeFakeWs()) {
  return {
    ws,
    networkId,
    ownerId,
    nodeId,
    publicKeyHex: 'a'.repeat(64),
    name: `node-${nodeId}`,
    state: 'authorized',
    deviceRole: 'owner',
    lanEndpoints: [],
    reflexive: null,
    natType: 'unknown',
    portDelta: null,
    maxPeers: 8,
    peerDirectMaxRttMs: 120,
    connSeq: 1,
    stunAdmission: Symbol(),
    pluginVersion: '3.1.7',
    recommendedGatewayVersion: null,
    peerReports: new Map(),
    pongTimer: null,
    pingTimer: null,
  };
}

function makeHarness(overrides = {}) {
  const networkId = '0123456789abcdef';
  const ownerId = 'owner-1';
  let nowMs = Date.UTC(2026, 4, 15, 12, 0, 0);
  const srcWs = makeFakeWs();
  const dstWs = makeFakeWs();
  const src = makeConn(networkId, '11111111', ownerId, srcWs);
  const dst = makeConn(networkId, '22222222', ownerId, dstWs);
  const netMap = new Map([[src.nodeId, src], [dst.nodeId, dst]]);
  const allNetworks = new Map([[networkId, netMap]]);

  let quotaBytes = 1000;
  let dbUsedBytes = 0;
  let ownerRole = 'user';

  const store = {
    async resolveNetworkOwnerQuotas(ids, atMs = nowMs) {
      const result = new Map();
      for (const id of ids) {
        if (id !== networkId) continue;
        result.set(id, {
          ownerId,
          isAdmin: ownerRole === 'admin',
          relayRateKbps: 1024,
          monthlyRelayQuotaBytes: quotaBytes,
          dbUsedBytes,
          yearMonth: currentUtcYearMonth(atMs),
          groupExpiresAt: null,
          isExpiredFallback: false,
        });
      }
      return result;
    },
    ...overrides.store,
  };

  const limiter = new PeerRateLimiter(() => nowMs);
  const mgr = new HubRelayQuotaManager({
    store,
    limiter,
    relayAuthority: undefined,
    relayMeter: undefined,
    now: () => nowMs,
    maxTargetBufferedBytes: 512,
    isClosed: () => false,
    getAuthorizedConn: (netId, nodeId) => allNetworks.get(netId)?.get(nodeId),
    getNetworkConns: (netId) => allNetworks.get(netId),
    getAllNetworks: () => allNetworks,
    getOwnerDisabledEpoch: () => 0,
    ...overrides.deps,
  });

  return {
    mgr,
    networkId,
    ownerId,
    src,
    dst,
    srcWs,
    dstWs,
    setNow: (ms) => { nowMs = ms; },
    setQuota: (bytes) => { quotaBytes = bytes; },
    setDbUsed: (bytes) => { dbUsedBytes = bytes; },
    setOwnerRole: (role) => { ownerRole = role; },
  };
}

describe('HubRelayQuotaManager', () => {
  test('drops spoofed srcNodeId, self-loop, and oversized non-HELLO control frames while forwarding valid frames', () => {
    const h = makeHarness();

    // Spoofed source
    h.mgr.relayBinary(h.src, makeRelayFrame('99999999', h.dst.nodeId, FRAME_TYPE_DATA, 64));
    assert.equal(h.dstWs.sent.length, 0);

    // Self-loop
    h.mgr.relayBinary(h.src, makeRelayFrame(h.src.nodeId, h.src.nodeId, FRAME_TYPE_DATA, 64));
    assert.equal(h.srcWs.sent.length, 0);

    // Oversized non-HELLO control frame (> 256B)
    h.mgr.relayBinary(h.src, makeRelayFrame(h.src.nodeId, h.dst.nodeId, FRAME_TYPE_PING, 300));
    assert.equal(h.dstWs.sent.length, 0);

    // HELLO frame > 256B is allowed
    h.mgr.relayBinary(h.src, makeRelayFrame(h.src.nodeId, h.dst.nodeId, FRAME_TYPE_HELLO, 400));
    assert.equal(h.dstWs.sent.length, 1);

    // Valid DATA frame forwards and tracks pending bytes
    h.mgr.relayBinary(h.src, makeRelayFrame(h.src.nodeId, h.dst.nodeId, FRAME_TYPE_DATA, 100));
    assert.equal(h.dstWs.sent.length, 2);
    assert.equal(h.mgr.pendingRelayBytesByOwner.get(h.ownerId), 500);
  });

  test('enforces target bufferedAmount backpressure on DATA frames while allowing small control frames', () => {
    const h = makeHarness();
    h.dstWs.bufferedAmount = 600; // > maxTargetBufferedBytes (512)

    h.mgr.relayBinary(h.src, makeRelayFrame(h.src.nodeId, h.dst.nodeId, FRAME_TYPE_DATA, 100));
    assert.equal(h.dstWs.sent.length, 0);

    // Control frames use max(maxTargetBufferedBytes * 2, 1MiB) budget
    h.mgr.relayBinary(h.src, makeRelayFrame(h.src.nodeId, h.dst.nodeId, FRAME_TYPE_PING, 64));
    assert.equal(h.dstWs.sent.length, 1);
  });

  test('drops DATA frames on monthly quota exhaustion while permitting control frames and admin owners', async () => {
    const h = makeHarness();
    h.setQuota(200);
    h.setDbUsed(180);

    const snap = await h.mgr.loadOwnerQuota(h.networkId);
    h.mgr.storeOwnerQuota(h.networkId, snap);

    // First 64B DATA frame succeeds (180 + 0 < 200), pushing pending to 64 (total 244 >= 200)
    h.mgr.relayBinary(h.src, makeRelayFrame(h.src.nodeId, h.dst.nodeId, FRAME_TYPE_DATA, 64));
    assert.equal(h.dstWs.sent.length, 1);
    assert.equal(h.mgr.getMonthlyQuotaDroppedCount(h.networkId), 0);

    // Second DATA frame is dropped due to monthly quota
    h.mgr.relayBinary(h.src, makeRelayFrame(h.src.nodeId, h.dst.nodeId, FRAME_TYPE_DATA, 64));
    assert.equal(h.dstWs.sent.length, 1);
    assert.equal(h.mgr.getMonthlyQuotaDroppedCount(h.networkId), 1);

    // Control frame still passes even when quota is exhausted
    h.mgr.relayBinary(h.src, makeRelayFrame(h.src.nodeId, h.dst.nodeId, FRAME_TYPE_PING, 64));
    assert.equal(h.dstWs.sent.length, 2);

    // Admin owners bypass monthly quota
    h.setOwnerRole('admin');
    await h.mgr.refreshQuota(h.ownerId);
    h.mgr.relayBinary(h.src, makeRelayFrame(h.src.nodeId, h.dst.nodeId, FRAME_TYPE_DATA, 64));
    assert.equal(h.dstWs.sent.length, 3);
  });

  test('reconcileFlushedBytes advances dbUsedBytes with seq guard and clears pending without negative drift', async () => {
    const h = makeHarness();
    h.setQuota(10_000);
    h.setDbUsed(100);
    const snap = await h.mgr.loadOwnerQuota(h.networkId);
    h.mgr.storeOwnerQuota(h.networkId, snap);

    h.mgr.recordPendingRelayBytes(h.networkId, h.ownerId, 250);
    assert.equal(h.mgr.pendingRelayBytesByOwner.get(h.ownerId), 250);

    // Reconcile 200 bytes for matching UTC month
    h.mgr.reconcileFlushedBytes([{ networkId: h.networkId, bytes: 200 }], '2026-05-15T12:00:00.000Z');
    assert.equal(h.mgr.pendingRelayBytesByOwner.get(h.ownerId), 50);
    assert.equal(h.mgr.ownerQuotaByNetwork.get(h.networkId).dbUsedBytes, 300);

    // Over-reconciling clamps pending to deletion (no negative value) and ignores wrong yearMonth for dbUsedBytes
    h.mgr.reconcileFlushedBytes([{ networkId: h.networkId, bytes: 999 }], '2026-04-30T23:59:59.000Z');
    assert.equal(h.mgr.pendingRelayBytesByOwner.has(h.ownerId), false);
    assert.equal(h.mgr.ownerQuotaByNetwork.get(h.networkId).dbUsedBytes, 300);

    // onUserDisabled clears quota snapshot, dropped counter, and pending bytes
    h.mgr.recordMonthlyQuotaDrop(h.networkId);
    h.mgr.recordPendingRelayBytes(h.networkId, h.ownerId, 128);
    h.mgr.onUserDisabled(h.ownerId);
    assert.equal(h.mgr.ownerQuotaByNetwork.has(h.networkId), false);
    assert.equal(h.mgr.getMonthlyQuotaDroppedCount(h.networkId), 0);
    assert.equal(h.mgr.pendingRelayBytesByOwner.has(h.ownerId), false);
  });

  test('refreshQuota executes exactly 1 SQL query for 50 active networks without duplicate users reads', async () => {
    const store = new SqliteStore();
    try {
      const def = await store.getUserGroupByCode('default');
      assert.ok(def);
      await store.updateUserGroup(def.id, { relayRateKbps: 1024, monthlyRelayQuotaBytes: 100_000 });
      const admin = await store.createUser({ email: 'rq-admin@local', passwordHash: 'h', role: 'admin' });
      const netIds = [];
      for (let i = 0; i < 50; i += 1) {
        const net = await store.createNetwork({ ownerId: admin.id, name: `rq-net-${i}`, admissionMode: 'key', maxPeers: 4 });
        netIds.push(net.id);
      }

      const nowMs = Date.UTC(2026, 4, 15, 12, 0, 0);
      const mgr = new HubRelayQuotaManager({
        store,
        limiter: new PeerRateLimiter(() => nowMs),
        relayAuthority: undefined,
        relayMeter: undefined,
        now: () => nowMs,
        maxTargetBufferedBytes: 512,
        isClosed: () => false,
        getAuthorizedConn: () => undefined,
        getNetworkConns: () => undefined,
        getAllNetworks: () => new Map(),
        getOwnerDisabledEpoch: () => 0,
      });

      const executedSql = [];
      const origPrepare = store.db.prepare.bind(store.db);
      store.db.prepare = (sql) => {
        executedSql.push(sql);
        return origPrepare(sql);
      };
      try {
        // Empty cache -> 0 queries
        await mgr.refreshQuota();
        assert.equal(executedSql.length, 0);

        // Seed 50 cached networks, then update group rate and refresh
        for (const id of netIds) {
          mgr.ownerQuotaByNetwork.set(id, {
            ownerId: admin.id,
            isAdmin: true,
            relayRateKbps: 1024,
            monthlyRelayQuotaBytes: 100_000,
            dbUsedBytes: 0,
            yearMonth: '2026-05',
            expiresAtMs: null,
            seqBeforeRead: 0,
          });
        }
        store.db.prepare = origPrepare;
        await store.updateUserGroup(def.id, { relayRateKbps: 4096, monthlyRelayQuotaBytes: 500_000 });
        store.db.prepare = (sql) => {
          executedSql.push(sql);
          return origPrepare(sql);
        };

        await mgr.refreshQuota();
        assert.equal(executedSql.length, 1, `expected 1 SQL query for 50 networks, got ${executedSql.length}`);
        assert.equal((executedSql[0].match(/\busers\b/g) ?? []).length, 1, 'should not query users table twice');
        assert.equal(mgr.ownerQuotaByNetwork.size, 50);
        for (const id of netIds) {
          const snap = mgr.ownerQuotaByNetwork.get(id);
          assert.equal(snap?.relayRateKbps, 4096);
          assert.equal(snap?.monthlyRelayQuotaBytes, 500_000);
          assert.equal(snap?.isAdmin, true);
        }
      } finally {
        store.db.prepare = origPrepare;
      }
    } finally {
      await store.close();
    }
  });

  test('loadOwnerQuota deduplicates concurrent in-flight loads and rejects stale snapshot on onUserDisabled', async () => {
    let resolveQuery;
    let storeCalls = 0;
    const epochs = new Map([['owner-1', 0]]);
    const h = makeHarness({
      store: {
        resolveNetworkOwnerQuotas(ids) {
          storeCalls += 1;
          return new Promise((resolve) => {
            resolveQuery = () =>
              resolve(
                new Map(
                  ids.map((id) => [
                    id,
                    {
                      ownerId: 'owner-1',
                      isAdmin: false,
                      relayRateKbps: 2048,
                      monthlyRelayQuotaBytes: 1000,
                      dbUsedBytes: 0,
                      yearMonth: '2026-05',
                      groupExpiresAt: null,
                      isExpiredFallback: false,
                    },
                  ]),
                ),
              );
          });
        },
      },
      deps: {
        getOwnerDisabledEpoch: (id) => epochs.get(id) ?? 0,
      },
    });

    h.mgr.recordNetworkOwner(h.networkId, h.ownerId);
    const p1 = h.mgr.loadOwnerQuota(h.networkId);
    const p2 = h.mgr.loadOwnerQuota(h.networkId);
    assert.equal(storeCalls, 1, 'concurrent loadOwnerQuota should deduplicate to 1 store call');

    // Disable owner while query is in flight
    epochs.set(h.ownerId, 1);
    h.mgr.onUserDisabled(h.ownerId);
    resolveQuery();

    const [snap1, snap2] = await Promise.all([p1, p2]);
    assert.equal(snap1, null, 'stale snapshot after onUserDisabled must be discarded');
    assert.equal(snap2, null, 'deduplicated caller should also receive null');
    h.mgr.storeOwnerQuota(h.networkId, snap1);
    assert.equal(h.mgr.ownerQuotaByNetwork.has(h.networkId), false);
  });

  test('refreshQuota discards stale snapshots on owner disabled epoch bump or hub close', async () => {
    let resolveQuery;
    let closed = false;
    let nextNetBRate = 4096;
    const epochs = new Map([['owner-a', 0], ['owner-b', 0]]);
    const mgr = new HubRelayQuotaManager({
      store: {
        resolveNetworkOwnerQuotas() {
          const rateForB = nextNetBRate;
          return new Promise((resolve) => {
            resolveQuery = () =>
              resolve(
                new Map([
                  [
                    'net-a',
                    {
                      ownerId: 'owner-a',
                      isAdmin: false,
                      relayRateKbps: 2048,
                      monthlyRelayQuotaBytes: 1000,
                      dbUsedBytes: 0,
                      yearMonth: '2026-05',
                      groupExpiresAt: null,
                      isExpiredFallback: false,
                    },
                  ],
                  [
                    'net-b',
                    {
                      ownerId: 'owner-b',
                      isAdmin: false,
                      relayRateKbps: rateForB,
                      monthlyRelayQuotaBytes: 2000,
                      dbUsedBytes: 0,
                      yearMonth: '2026-05',
                      groupExpiresAt: null,
                      isExpiredFallback: false,
                    },
                  ],
                ]),
              );
          });
        },
      },
      limiter: new PeerRateLimiter(() => Date.UTC(2026, 4, 15)),
      relayAuthority: undefined,
      relayMeter: undefined,
      now: () => Date.UTC(2026, 4, 15),
      maxTargetBufferedBytes: 512,
      isClosed: () => closed,
      getAuthorizedConn: () => undefined,
      getNetworkConns: () => undefined,
      getAllNetworks: () => new Map(),
      getOwnerDisabledEpoch: (id) => epochs.get(id) ?? 0,
    });

    const seed = (ownerId) => ({
      ownerId,
      isAdmin: false,
      relayRateKbps: 512,
      monthlyRelayQuotaBytes: 500,
      dbUsedBytes: 0,
      yearMonth: '2026-05',
      expiresAtMs: null,
      seqBeforeRead: 0,
    });
    mgr.ownerQuotaByNetwork.set('net-a', seed('owner-a'));
    mgr.ownerQuotaByNetwork.set('net-b', seed('owner-b'));

    const refresh1 = mgr.refreshQuota();
    // Disable owner-a while refresh is in flight; owner-b remains active
    epochs.set('owner-a', 1);
    mgr.onUserDisabled('owner-a');
    resolveQuery();
    await refresh1;

    assert.equal(mgr.ownerQuotaByNetwork.has('net-a'), false, 'disabled owner snapshot must not be written');
    assert.equal(mgr.ownerQuotaByNetwork.get('net-b')?.relayRateKbps, 4096, 'unaffected owner snapshot should be updated');

    // Close hub while refresh is in flight -> newer rate (8192) must not be written
    nextNetBRate = 8192;
    const refresh2 = mgr.refreshQuota();
    closed = true;
    resolveQuery();
    await refresh2;
    assert.equal(mgr.ownerQuotaByNetwork.get('net-b')?.relayRateKbps, 4096, 'closed hub must preserve prior state without writing new snapshots');
    // Cold load when closed must also not populate cache
    mgr.ownerQuotaByNetwork.clear();
    const coldLoad = mgr.loadOwnerQuota('net-b');
    resolveQuery();
    const coldSnap = await coldLoad;
    mgr.storeOwnerQuota('net-b', coldSnap);
    assert.equal(mgr.ownerQuotaByNetwork.size, 0, 'closed hub must not write cold snapshots');
  });

  test('refreshQuota shares in-flight dedup with concurrent frames, prevents stale overwrite, and preserves flush progress', async () => {
    const nowMs = Date.UTC(2026, 4, 15, 12, 0, 0);
    const netIds = Array.from({ length: 50 }, (_, i) => `net-${String(i).padStart(2, '0')}`);
    const resolvers = [];
    let storeCalls = 0;

    const mgr = new HubRelayQuotaManager({
      store: {
        resolveNetworkOwnerQuotas(ids) {
          storeCalls += 1;
          const callIndex = storeCalls;
          return new Promise((resolve) => {
            resolvers.push({ callIndex, ids: [...ids], resolve });
          });
        },
      },
      limiter: new PeerRateLimiter(() => nowMs),
      relayAuthority: undefined,
      relayMeter: undefined,
      now: () => nowMs,
      maxTargetBufferedBytes: 512,
      isClosed: () => false,
      getAuthorizedConn: () => undefined,
      getNetworkConns: () => undefined,
      getAllNetworks: () => new Map(),
      getOwnerDisabledEpoch: () => 0,
    });

    // Seed 50 networks with expired snapshots so concurrent currentOwnerQuota() forces reload
    for (const id of netIds) {
      mgr.recordNetworkOwner(id, `owner-${id}`);
      mgr.ownerQuotaByNetwork.set(id, {
        ownerId: `owner-${id}`,
        isAdmin: false,
        relayRateKbps: 4096,
        monthlyRelayQuotaBytes: 100_000,
        dbUsedBytes: 0,
        yearMonth: '2026-05',
        expiresAtMs: nowMs - 1,
        seqBeforeRead: 0,
      });
    }

    // 1. Start slow refresh1 (will eventually return stale rate 4096, dbUsedBytes 0)
    const refresh1 = mgr.refreshQuota();
    assert.equal(storeCalls, 1, 'refresh1 should issue exactly 1 batch query');

    // 2. Concurrent traffic triggers currentOwnerQuota() on all 50 expired networks while refresh1 is in flight
    for (const id of netIds) {
      assert.equal(mgr.currentOwnerQuota(id), null);
    }
    assert.equal(storeCalls, 1, '50 concurrent frames during refreshQuota must coalesce into 0 extra store queries');

    // 3. Admin lowers rate to 64 and triggers refresh2 while refresh1 is still in flight
    const refresh2 = mgr.refreshQuota();
    assert.equal(storeCalls, 2, 'refresh2 should issue a fresh batch query for updated rates');

    // 4. Telemetry flush confirms 1000 bytes for every network while both refreshes are in flight
    mgr.reconcileFlushedBytes(
      netIds.map((networkId) => ({ networkId, bytes: 1000 })),
      '2026-05-15T12:00:05.000Z',
    );

    const makeRecords = (ids, rateKbps, dbUsedBytes) =>
      new Map(
        ids.map((id) => [
          id,
          {
            ownerId: `owner-${id}`,
            isAdmin: false,
            relayRateKbps: rateKbps,
            monthlyRelayQuotaBytes: 100_000,
            dbUsedBytes,
            yearMonth: '2026-05',
            groupExpiresAt: null,
            isExpiredFallback: false,
          },
        ]),
      );

    // 5. refresh2's first read finishes with pre-flush dbUsedBytes 0; flushEpoch advanced so refresh2 re-reads post-flush 1000B
    resolvers[1].resolve(makeRecords(resolvers[1].ids, 64, 0));
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(storeCalls, 3, 'refresh2 should re-read once after flushEpoch changed during DB query');
    resolvers[2].resolve(makeRecords(resolvers[2].ids, 64, 1000));
    await refresh2;

    for (const id of netIds) {
      const snap = mgr.ownerQuotaByNetwork.get(id);
      assert.equal(snap?.relayRateKbps, 64, 'refresh2 rate 64 must take effect');
      assert.equal(snap?.dbUsedBytes, 1000, 'in-flight flush progress (1000) must not roll back to 0');
    }

    // 6. Delayed refresh1 resolves afterwards with stale rate 4096 and dbUsedBytes 0
    // Because refresh2 already superseded its loadGen, refresh1 exits without issuing an extra query or overwriting state
    resolvers[0].resolve(makeRecords(resolvers[0].ids, 4096, 0));
    await refresh1;
    // Allow any coalesced currentOwnerQuota().then(...) microtasks to settle
    await new Promise((resolve) => setImmediate(resolve));

    assert.equal(storeCalls, 3, 'superseded refresh1 must not issue an extra re-read query');
    for (const id of netIds) {
      const snap = mgr.ownerQuotaByNetwork.get(id);
      assert.equal(snap?.relayRateKbps, 64, 'late refresh1 must not overwrite newer rate 64 back to 4096');
      assert.equal(snap?.dbUsedBytes, 1000, 'late refresh1 must not roll back dbUsedBytes from 1000 to 0');
    }
  });

  test('refreshQuota isolates partial SQLite chunk failure, recovers on transient chunk retry, and preserves cache on total failure', async () => {
    const store = new SqliteStore();
    try {
      const def = await store.getUserGroupByCode('default');
      assert.ok(def);
      await store.updateUserGroup(def.id, { maxNetworks: 100, relayRateKbps: 64, monthlyRelayQuotaBytes: 100_000 });
      const users = [];
      for (let u = 0; u < 6; u += 1) {
        users.push(await store.createUser({ email: `chunk-fail-${u}@local`, passwordHash: 'h', role: 'user' }));
      }
      const netIds = [];
      const ownerByNet = new Map();
      for (let i = 0; i < 501; i += 1) {
        const owner = users[Math.floor(i / 100)];
        const net = await store.createNetwork({ ownerId: owner.id, name: `cf-net-${i}`, admissionMode: 'key', maxPeers: 4 });
        netIds.push(net.id);
        ownerByNet.set(net.id, owner.id);
      }

      const nowMs = Date.UTC(2026, 4, 15, 12, 0, 0);
      const mgr = new HubRelayQuotaManager({
        store,
        limiter: new PeerRateLimiter(() => nowMs),
        relayAuthority: undefined,
        relayMeter: undefined,
        now: () => nowMs,
        maxTargetBufferedBytes: 512,
        isClosed: () => false,
        getAuthorizedConn: () => undefined,
        getNetworkConns: () => undefined,
        getAllNetworks: () => new Map(),
        getOwnerDisabledEpoch: () => 0,
      });
      mgr.setRateKbps(4096);

      // Seed all 501 networks at 64 kbps
      for (const id of netIds) {
        mgr.ownerQuotaByNetwork.set(id, {
          ownerId: ownerByNet.get(id),
          isAdmin: false,
          relayRateKbps: 64,
          monthlyRelayQuotaBytes: 100_000,
          dbUsedBytes: 0,
          yearMonth: '2026-05',
          expiresAtMs: null,
          seqBeforeRead: 0,
        });
      }

      await store.updateUserGroup(def.id, { relayRateKbps: 128, monthlyRelayQuotaBytes: 200_000 });

      // Case 1: Permanent failure on chunk 2 -> chunk 1 (500 nets) updates to 128, net 501 keeps cached 64 (not cleared to global 4096)
      const origPrepare = store.db.prepare.bind(store.db);
      let chunk2Attempts = 0;
      store.db.prepare = (sql) => {
        const stmt = origPrepare(sql);
        const origAll = stmt.all.bind(stmt);
        stmt.all = (...args) => {
          if (args.includes(netIds[500])) {
            chunk2Attempts += 1;
            throw new Error('injected chunk 2 failure');
          }
          return origAll(...args);
        };
        return stmt;
      };
      try {
        await mgr.refreshQuota();
      } finally {
        store.db.prepare = origPrepare;
      }
      assert.equal(chunk2Attempts, 2, 'failed chunk should be retried once before isolating');
      assert.equal(mgr.ownerQuotaByNetwork.size, 501, 'partial failure must not wipe cached networks');
      for (let i = 0; i < 500; i += 1) {
        assert.equal(mgr.ownerQuotaByNetwork.get(netIds[i])?.relayRateKbps, 128);
      }
      assert.equal(mgr.ownerQuotaByNetwork.get(netIds[500])?.relayRateKbps, 64, 'failed chunk network must retain cached 64 instead of relaxing to 4096');

      // Case 2: Transient 1-time failure on chunk 2 -> bounded retry succeeds, all 501 networks reach 256
      await store.updateUserGroup(def.id, { relayRateKbps: 256 });
      let transientFailed = false;
      store.db.prepare = (sql) => {
        const stmt = origPrepare(sql);
        const origAll = stmt.all.bind(stmt);
        stmt.all = (...args) => {
          if (args.includes(netIds[500]) && !transientFailed) {
            transientFailed = true;
            throw new Error('transient chunk 2 busy');
          }
          return origAll(...args);
        };
        return stmt;
      };
      try {
        await mgr.refreshQuota();
      } finally {
        store.db.prepare = origPrepare;
      }
      assert.equal(transientFailed, true);
      assert.equal(mgr.ownerQuotaByNetwork.size, 501);
      for (const id of netIds) {
        assert.equal(mgr.ownerQuotaByNetwork.get(id)?.relayRateKbps, 256);
      }

      // Case 3: Total batch failure (all chunks throw) -> all 501 cached entries preserved at 256
      store.db.prepare = () => {
        throw new Error('injected total sqlite failure');
      };
      try {
        await mgr.refreshQuota();
      } finally {
        store.db.prepare = origPrepare;
      }
      assert.equal(mgr.ownerQuotaByNetwork.size, 501, 'total batch failure must preserve existing cache');
      for (const id of netIds) {
        assert.equal(mgr.ownerQuotaByNetwork.get(id)?.relayRateKbps, 256);
      }
    } finally {
      await store.close();
    }
  });

  test('PeerWsHub flush barrier: pre-reconcile 64B gating never sees temporary double-count after DB commit', async () => {
    const store = new SqliteStore();
    const nowMs = Date.UTC(2026, 4, 15, 12, 0, 0);
    const masterKey = deriveMasterKeyFromSecret('flush-barrier-pre-reconcile-gate-test');
    const hub = new PeerWsHub({ store, masterKey, now: () => nowMs, rateTickMs: null, flushMs: null });
    try {
      const def = await store.getUserGroupByCode('default');
      assert.ok(def);
      await store.updateUserGroup(def.id, { relayRateKbps: 1024, monthlyRelayQuotaBytes: 1500 });
      const user = await store.createUser({ email: 'flush-barrier@local', passwordHash: 'h', role: 'user' });
      const net = await store.createNetwork({ ownerId: user.id, name: 'flush-barrier-net', admissionMode: 'key', maxPeers: 4 });
      const mSrc = await store.upsertMemberJoinAttempt({ networkId: net.id, nodeId: '11111111', name: 'src', publicKeyHex: 'a'.repeat(64), joinKeyMatched: true, verifiedJoinKeyEnc: '', pairingOwnerId: user.id });
      const mDst = await store.upsertMemberJoinAttempt({ networkId: net.id, nodeId: '22222222', name: 'dst', publicKeyHex: 'b'.repeat(64), joinKeyMatched: true, verifiedJoinKeyEnc: '', pairingOwnerId: user.id });
      assert.ok(mSrc && mSrc.status === 'authorized', 'src member must be persisted as authorized');
      assert.ok(mDst && mDst.status === 'authorized', 'dst member must be persisted as authorized');

      const srcWs = makeFakeWs();
      const dstWs = makeFakeWs();
      const src = makeConn(net.id, '11111111', user.id, srcWs);
      const dst = makeConn(net.id, '22222222', user.id, dstWs);
      hub.conns.set(net.id, new Map([[src.nodeId, src], [dst.nodeId, dst]]));

      // Warm quota cache at dbUsedBytes = 0
      await hub.relayQuota.loadOwnerQuota(net.id);
      assert.equal(hub.relayQuota.ownerQuotaByNetwork.get(net.id)?.dbUsedBytes, 0);

      // Relay 1000B DATA frame (quota 1500B)
      hub.relayQuota.relayBinary(src, makeRelayFrame(src.nodeId, dst.nodeId, FRAME_TYPE_DATA, 1000));
      assert.equal(dstWs.sent.length, 1);
      assert.equal(hub.relayQuota.pendingRelayBytesByOwner.get(user.id), 1000);

      // SQLite commits 1000B, then pauses before reconcileFlushedBytes deducts pending (still 1000B)
      const origFlush = store.flushMemberTelemetry.bind(store);
      const origResolve = store.resolveNetworkOwnerQuotas.bind(store);
      let flushCommitted;
      const flushCommittedP = new Promise((resolve) => { flushCommitted = resolve; });
      let releaseFlush;
      const releaseFlushP = new Promise((resolve) => { releaseFlush = resolve; });
      let resolveCallsWhileFlushing = 0;

      store.flushMemberTelemetry = async (list) => {
        await origFlush(list);
        flushCommitted();
        await releaseFlushP;
      };
      store.resolveNetworkOwnerQuotas = async (ids, atMs) => {
        resolveCallsWhileFlushing += 1;
        return origResolve(ids, atMs);
      };

      const flushP = hub.flushTelemetry();
      await flushCommittedP;

      // Concurrent refreshQuota must wait on the flush barrier instead of publishing 1000B while pending is still 1000B
      const refreshP = hub.refreshQuota();
      await new Promise((resolve) => setImmediate(resolve));
      assert.equal(resolveCallsWhileFlushing, 0, 'refreshQuota must wait for active flush barrier before reading DB');
      assert.equal(hub.relayQuota.ownerQuotaByNetwork.get(net.id)?.dbUsedBytes, 0);
      assert.equal(hub.relayQuota.pendingRelayBytesByOwner.get(user.id), 1000);

      // Immediate 64B DATA frame before reconcileFlushedBytes must be allowed (0 + 1000 < 1500, not 1000 + 1000 = 2000)
      hub.relayQuota.relayBinary(src, makeRelayFrame(src.nodeId, dst.nodeId, FRAME_TYPE_DATA, 64));
      assert.equal(dstWs.sent.length, 2, '64B frame before reconcile must not be falsely rejected by temporary double-count');
      assert.equal(hub.relayQuota.getMonthlyQuotaDroppedCount(net.id), 0);
      assert.equal(hub.relayQuota.pendingRelayBytesByOwner.get(user.id), 1064);

      // Release flush -> reconcileFlushedBytes runs, barrier lifts, refreshQuota completes cleanly
      releaseFlush();
      await flushP;
      await refreshP;
      store.flushMemberTelemetry = origFlush;
      store.resolveNetworkOwnerQuotas = origResolve;

      assert.equal(resolveCallsWhileFlushing, 1);
      assert.equal(hub.relayQuota.ownerQuotaByNetwork.get(net.id)?.dbUsedBytes, 1000);
      assert.equal(hub.relayQuota.pendingRelayBytesByOwner.get(user.id), 64);

      // Relay remaining 436B and flush (total 1500B), then verify next 64B frame is rejected
      hub.relayQuota.relayBinary(src, makeRelayFrame(src.nodeId, dst.nodeId, FRAME_TYPE_DATA, 436));
      assert.equal(dstWs.sent.length, 3);
      await hub.flushTelemetry();
      assert.equal(hub.relayQuota.ownerQuotaByNetwork.get(net.id)?.dbUsedBytes, 1500);
      assert.equal(hub.relayQuota.pendingRelayBytesByOwner.get(user.id) ?? 0, 0);

      hub.relayQuota.relayBinary(src, makeRelayFrame(src.nodeId, dst.nodeId, FRAME_TYPE_DATA, 64));
      assert.equal(dstWs.sent.length, 3, 'frame at 1500B quota must be dropped');
      assert.equal(hub.relayQuota.getMonthlyQuotaDroppedCount(net.id), 1);
    } finally {
      await hub.close();
      await store.close();
    }
  });

  test('PeerWsHub non-zero historical usage: empty-cache pre-commit read + real 1000B flush preserves 1500B total and rejects over-quota 64B frame', async () => {
    const store = new SqliteStore();
    const nowMs = Date.UTC(2026, 4, 15, 12, 0, 0);
    const masterKey = deriveMasterKeyFromSecret('nonzero-history-flush-interleave-test');
    const hub = new PeerWsHub({ store, masterKey, now: () => nowMs, rateTickMs: null, flushMs: null });
    try {
      const def = await store.getUserGroupByCode('default');
      assert.ok(def);
      await store.updateUserGroup(def.id, { relayRateKbps: 1024, monthlyRelayQuotaBytes: 1500 });
      const user = await store.createUser({ email: 'nonzero-history@local', passwordHash: 'h', role: 'user' });
      const net = await store.createNetwork({ ownerId: user.id, name: 'nonzero-history-net', admissionMode: 'key', maxPeers: 4 });
      const mSrc = await store.upsertMemberJoinAttempt({ networkId: net.id, nodeId: '11111111', name: 'src', publicKeyHex: 'a'.repeat(64), joinKeyMatched: true, verifiedJoinKeyEnc: '', pairingOwnerId: user.id });
      const mDst = await store.upsertMemberJoinAttempt({ networkId: net.id, nodeId: '22222222', name: 'dst', publicKeyHex: 'b'.repeat(64), joinKeyMatched: true, verifiedJoinKeyEnc: '', pairingOwnerId: user.id });
      assert.ok(mSrc && mSrc.status === 'authorized', 'src member must be persisted as authorized');
      assert.ok(mDst && mDst.status === 'authorized', 'dst member must be persisted as authorized');

      const srcWs = makeFakeWs();
      const dstWs = makeFakeWs();
      const src = makeConn(net.id, '11111111', user.id, srcWs);
      const dst = makeConn(net.id, '22222222', user.id, dstWs);
      hub.conns.set(net.id, new Map([[src.nodeId, src], [dst.nodeId, dst]]));

      // Seed 500B historical monthly usage in SQLite via a real flush, then settle and clear cache so cache is empty
      hub.relayQuota.relayBinary(src, makeRelayFrame(src.nodeId, dst.nodeId, FRAME_TYPE_DATA, 500));
      await hub.flushTelemetry();
      await hub.relayQuota.loadOwnerQuota(net.id);
      assert.equal(dstWs.sent.length, 1);
      hub.relayQuota.ownerQuotaByNetwork.clear();

      // Intercept first resolveNetworkOwnerQuotas: read pre-commit 500B from SQLite, then pause before returning
      const origResolve = store.resolveNetworkOwnerQuotas.bind(store);
      let firstReadCaptured;
      const firstReadCapturedP = new Promise((resolve) => { firstReadCaptured = resolve; });
      let releaseFirstRead;
      const releaseFirstReadP = new Promise((resolve) => { releaseFirstRead = resolve; });
      let resolveCalls = 0;

      store.resolveNetworkOwnerQuotas = async (ids, atMs) => {
        resolveCalls += 1;
        if (resolveCalls === 1) {
          const preCommit = await origResolve(ids, atMs);
          assert.equal(preCommit.get(net.id)?.dbUsedBytes, 500);
          firstReadCaptured();
          await releaseFirstReadP;
          return preCommit;
        }
        return origResolve(ids, atMs);
      };

      // Relay 1000B DATA frame with empty cache -> triggers cold loadOwnerQuota reading pre-commit 500B
      hub.relayQuota.relayBinary(src, makeRelayFrame(src.nodeId, dst.nodeId, FRAME_TYPE_DATA, 1000));
      assert.equal(dstWs.sent.length, 2);
      assert.equal(hub.relayQuota.pendingRelayBytesByOwner.get(user.id), 1000);
      await firstReadCapturedP;
      const loadP = hub.relayQuota.loadOwnerQuota(net.id);

      // Run real flush of 1000B while cache is still empty (DB advances 500B -> 1500B, pending 1000B -> 0B)
      await hub.flushTelemetry();
      assert.equal(hub.relayQuota.pendingRelayBytesByOwner.get(user.id) ?? 0, 0);

      // Release pre-commit 500B read -> flushEpoch changed so loadOwnerQuota re-reads 1500B from SQLite
      releaseFirstRead();
      await loadP;
      store.resolveNetworkOwnerQuotas = origResolve;

      assert.equal(resolveCalls, 2, 'cold load overlapping a real flush must re-read post-flush DB state');
      assert.equal(
        hub.relayQuota.ownerQuotaByNetwork.get(net.id)?.dbUsedBytes,
        1500,
        'historical 500B + flushed 1000B must equal 1500B (never under-counted to 1000B)',
      );

      // Over-quota 64B DATA frame must be rejected (1500 >= 1500)
      hub.relayQuota.relayBinary(src, makeRelayFrame(src.nodeId, dst.nodeId, FRAME_TYPE_DATA, 64));
      assert.equal(dstWs.sent.length, 2, 'over-quota 64B frame must be rejected when total is 1500B');
      assert.equal(hub.relayQuota.getMonthlyQuotaDroppedCount(net.id), 1);
    } finally {
      await hub.close();
      await store.close();
    }
  });

  test('PeerWsHub delayed cold load: SQL executing after real 1000B flush commits never double-counts to 2000B', async () => {
    const store = new SqliteStore();
    const nowMs = Date.UTC(2026, 4, 15, 12, 0, 0);
    const masterKey = deriveMasterKeyFromSecret('delayed-cold-load-post-commit-test');
    const hub = new PeerWsHub({ store, masterKey, now: () => nowMs, rateTickMs: null, flushMs: null });
    try {
      const def = await store.getUserGroupByCode('default');
      assert.ok(def);
      await store.updateUserGroup(def.id, { relayRateKbps: 1024, monthlyRelayQuotaBytes: 1500 });
      const user = await store.createUser({ email: 'delayed-cold-load@local', passwordHash: 'h', role: 'user' });
      const net = await store.createNetwork({ ownerId: user.id, name: 'delayed-cold-load-net', admissionMode: 'key', maxPeers: 4 });
      const mSrc = await store.upsertMemberJoinAttempt({ networkId: net.id, nodeId: '11111111', name: 'src', publicKeyHex: 'a'.repeat(64), joinKeyMatched: true, verifiedJoinKeyEnc: '', pairingOwnerId: user.id });
      const mDst = await store.upsertMemberJoinAttempt({ networkId: net.id, nodeId: '22222222', name: 'dst', publicKeyHex: 'b'.repeat(64), joinKeyMatched: true, verifiedJoinKeyEnc: '', pairingOwnerId: user.id });
      assert.ok(mSrc && mSrc.status === 'authorized', 'src member must be persisted as authorized');
      assert.ok(mDst && mDst.status === 'authorized', 'dst member must be persisted as authorized');

      const srcWs = makeFakeWs();
      const dstWs = makeFakeWs();
      const src = makeConn(net.id, '11111111', user.id, srcWs);
      const dst = makeConn(net.id, '22222222', user.id, dstWs);
      hub.conns.set(net.id, new Map([[src.nodeId, src], [dst.nodeId, dst]]));

      // Delay the first resolveNetworkOwnerQuotas BEFORE executing SQL so its SQL runs after flush commits
      const origResolve = store.resolveNetworkOwnerQuotas.bind(store);
      let firstCallEntered;
      const firstCallEnteredP = new Promise((resolve) => { firstCallEntered = resolve; });
      let releaseFirstSql;
      const releaseFirstSqlP = new Promise((resolve) => { releaseFirstSql = resolve; });
      let resolveCalls = 0;

      store.resolveNetworkOwnerQuotas = async (ids, atMs) => {
        resolveCalls += 1;
        if (resolveCalls === 1) {
          firstCallEntered();
          await releaseFirstSqlP;
          const postCommit = await origResolve(ids, atMs);
          assert.equal(postCommit.get(net.id)?.dbUsedBytes, 1000);
          return postCommit;
        }
        return origResolve(ids, atMs);
      };

      // Relay 1000B DATA frame with empty cache -> cold load registers BEFORE flush, paused before SQL
      hub.relayQuota.relayBinary(src, makeRelayFrame(src.nodeId, dst.nodeId, FRAME_TYPE_DATA, 1000));
      assert.equal(dstWs.sent.length, 1);
      assert.equal(hub.relayQuota.pendingRelayBytesByOwner.get(user.id), 1000);
      await firstCallEnteredP;
      const loadP = hub.relayQuota.loadOwnerQuota(net.id);

      // Run real flush of 1000B -> commits 1000B to SQLite and reconciles pending to 0
      await hub.flushTelemetry();
      assert.equal(hub.relayQuota.pendingRelayBytesByOwner.get(user.id) ?? 0, 0);

      // Now allow the delayed SQL to run (reads 1000B post-commit); loadOwnerQuota must not add 1000B again
      releaseFirstSql();
      await loadP;
      store.resolveNetworkOwnerQuotas = origResolve;

      assert.equal(
        hub.relayQuota.ownerQuotaByNetwork.get(net.id)?.dbUsedBytes,
        1000,
        'delayed cold-load reading post-commit 1000B must remain 1000B, never 2000B',
      );

      // Subsequent 64B DATA frame must be allowed (1000 + 0 < 1500)
      hub.relayQuota.relayBinary(src, makeRelayFrame(src.nodeId, dst.nodeId, FRAME_TYPE_DATA, 64));
      assert.equal(dstWs.sent.length, 2, '64B frame under 1500B quota must not be rejected');
      assert.equal(hub.relayQuota.getMonthlyQuotaDroppedCount(net.id), 0);
    } finally {
      await hub.close();
      await store.close();
    }
  });

  test('PeerWsHub cold-load microtask interleaving: real flush arriving right after loadOwnerQuota settles is never lost', async () => {
    const store = new SqliteStore();
    const nowMs = Date.UTC(2026, 4, 15, 12, 0, 0);
    const masterKey = deriveMasterKeyFromSecret('cold-load-microtask-interleave-test');
    const hub = new PeerWsHub({ store, masterKey, now: () => nowMs, rateTickMs: null, flushMs: null });
    try {
      const def = await store.getUserGroupByCode('default');
      assert.ok(def);
      await store.updateUserGroup(def.id, { relayRateKbps: 1024, monthlyRelayQuotaBytes: 1500 });
      const user = await store.createUser({ email: 'cold-load-interleave@local', passwordHash: 'h', role: 'user' });
      const net = await store.createNetwork({ ownerId: user.id, name: 'cold-load-net', admissionMode: 'key', maxPeers: 4 });
      const mSrc = await store.upsertMemberJoinAttempt({ networkId: net.id, nodeId: '11111111', name: 'src', publicKeyHex: 'a'.repeat(64), joinKeyMatched: true, verifiedJoinKeyEnc: '', pairingOwnerId: user.id });
      const mDst = await store.upsertMemberJoinAttempt({ networkId: net.id, nodeId: '22222222', name: 'dst', publicKeyHex: 'b'.repeat(64), joinKeyMatched: true, verifiedJoinKeyEnc: '', pairingOwnerId: user.id });
      assert.ok(mSrc && mSrc.status === 'authorized', 'src member must be persisted as authorized');
      assert.ok(mDst && mDst.status === 'authorized', 'dst member must be persisted as authorized');

      const srcWs = makeFakeWs();
      const dstWs = makeFakeWs();
      const src = makeConn(net.id, '11111111', user.id, srcWs);
      const dst = makeConn(net.id, '22222222', user.id, dstWs);
      hub.conns.set(net.id, new Map([[src.nodeId, src], [dst.nodeId, dst]]));

      // Cold cache: intercept resolveNetworkOwnerQuotas so it captures pre-flush dbUsedBytes = 0
      const origResolve = store.resolveNetworkOwnerQuotas.bind(store);
      let releaseColdRead;
      const releaseColdReadP = new Promise((resolve) => { releaseColdRead = resolve; });
      let coldReadReady;
      const coldReadReadyP = new Promise((resolve) => { coldReadReady = resolve; });
      store.resolveNetworkOwnerQuotas = async (ids, atMs) => {
        const preFlushResult = await origResolve(ids, atMs);
        coldReadReady();
        await releaseColdReadP;
        return preFlushResult;
      };

      // First two DATA frames (2 x 750B = 1500B, within RELAY_MAX_FRAME_BYTES) trigger cold loadOwnerQuota while cache is empty
      hub.relayQuota.relayBinary(src, makeRelayFrame(src.nodeId, dst.nodeId, FRAME_TYPE_DATA, 750));
      hub.relayQuota.relayBinary(src, makeRelayFrame(src.nodeId, dst.nodeId, FRAME_TYPE_DATA, 750));
      assert.equal(dstWs.sent.length, 2);
      assert.equal(hub.relayQuota.pendingRelayBytesByOwner.get(user.id), 1500);
      await coldReadReadyP;

      // Also simulate an external caller chaining .then(storeOwnerQuota) on the same in-flight load
      const loadP = hub.relayQuota.loadOwnerQuota(net.id);
      const externalStoreP = loadP.then((snap) => hub.relayQuota.storeOwnerQuota(net.id, snap));

      // Trigger a REAL hub.flushTelemetry() at the exact moment loadOwnerQuota's finally
      // removes net.id from ownerQuotaLoading (before any .then(storeOwnerQuota) microtask runs).
      let sawCacheBeforeLoadingRemoved = false;
      let realFlushP = null;
      const loadingMap = hub.relayQuota.ownerQuotaLoading;
      const origDelete = loadingMap.delete.bind(loadingMap);
      loadingMap.delete = (key) => {
        const removed = origDelete(key);
        if (key === net.id) {
          sawCacheBeforeLoadingRemoved = hub.relayQuota.ownerQuotaByNetwork.has(net.id);
          realFlushP = hub.flushTelemetry();
        }
        return removed;
      };

      // Release cold read (returns dbUsedBytes = 0)
      releaseColdRead();
      await externalStoreP;
      assert.ok(realFlushP, 'real flush must have been triggered');
      await realFlushP;
      loadingMap.delete = origDelete;
      store.resolveNetworkOwnerQuotas = origResolve;

      assert.equal(
        sawCacheBeforeLoadingRemoved,
        true,
        'loadOwnerQuota must write cache before clearing ownerQuotaLoading',
      );
      assert.equal(
        hub.relayQuota.ownerQuotaByNetwork.get(net.id)?.dbUsedBytes,
        1500,
        'real flush arriving in the microtask window after loadOwnerQuota must not be overwritten back to 0B',
      );
      assert.equal(hub.relayQuota.pendingRelayBytesByOwner.get(user.id) ?? 0, 0);

      // Over-quota DATA frame must now be rejected
      hub.relayQuota.relayBinary(src, makeRelayFrame(src.nodeId, dst.nodeId, FRAME_TYPE_DATA, 64));
      assert.equal(dstWs.sent.length, 2, 'over-quota frame must be rejected after cold-load + real flush interleave');
      assert.equal(hub.relayQuota.getMonthlyQuotaDroppedCount(net.id), 1);
    } finally {
      await hub.close();
      await store.close();
    }
  });

  test('PeerWsHub cold-load barrier: flush-first + 500B historical usage blocks cold load until flush commits and reconciles', async () => {
    const store = new SqliteStore();
    const nowMs = Date.UTC(2026, 4, 15, 12, 0, 0);
    const masterKey = deriveMasterKeyFromSecret('cold-load-barrier-flush-first-500b-test');
    const hub = new PeerWsHub({ store, masterKey, now: () => nowMs, rateTickMs: null, flushMs: null });
    try {
      const def = await store.getUserGroupByCode('default');
      assert.ok(def);
      await store.updateUserGroup(def.id, { relayRateKbps: 1024, monthlyRelayQuotaBytes: 1500 });
      const user = await store.createUser({ email: 'cold-barrier-500b@local', passwordHash: 'h', role: 'user' });
      const net = await store.createNetwork({ ownerId: user.id, name: 'cold-barrier-500b-net', admissionMode: 'key', maxPeers: 4 });
      const mSrc = await store.upsertMemberJoinAttempt({ networkId: net.id, nodeId: '11111111', name: 'src', publicKeyHex: 'a'.repeat(64), joinKeyMatched: true, verifiedJoinKeyEnc: '', pairingOwnerId: user.id });
      const mDst = await store.upsertMemberJoinAttempt({ networkId: net.id, nodeId: '22222222', name: 'dst', publicKeyHex: 'b'.repeat(64), joinKeyMatched: true, verifiedJoinKeyEnc: '', pairingOwnerId: user.id });
      assert.ok(mSrc && mSrc.status === 'authorized', 'src member must be persisted as authorized');
      assert.ok(mDst && mDst.status === 'authorized', 'dst member must be persisted as authorized');

      const srcWs = makeFakeWs();
      const dstWs = makeFakeWs();
      const src = makeConn(net.id, '11111111', user.id, srcWs);
      const dst = makeConn(net.id, '22222222', user.id, dstWs);
      hub.conns.set(net.id, new Map([[src.nodeId, src], [dst.nodeId, dst]]));

      // Seed 500B historical usage in SQLite, warm cache, relay 1000B, then clear cache so next load is cold
      hub.relayQuota.relayBinary(src, makeRelayFrame(src.nodeId, dst.nodeId, FRAME_TYPE_DATA, 500));
      await hub.flushTelemetry();
      await hub.relayQuota.loadOwnerQuota(net.id);
      assert.equal(hub.relayQuota.ownerQuotaByNetwork.get(net.id)?.dbUsedBytes, 500);

      hub.relayQuota.relayBinary(src, makeRelayFrame(src.nodeId, dst.nodeId, FRAME_TYPE_DATA, 1000));
      assert.equal(dstWs.sent.length, 2);
      assert.equal(hub.relayQuota.pendingRelayBytesByOwner.get(user.id), 1000);
      hub.relayQuota.ownerQuotaByNetwork.clear();

      // Start flush FIRST and pause BEFORE DB commit (DB still has 500B, flush barrier is active)
      const origFlush = store.flushMemberTelemetry.bind(store);
      const origResolve = store.resolveNetworkOwnerQuotas.bind(store);
      let flushEntered;
      const flushEnteredP = new Promise((resolve) => { flushEntered = resolve; });
      let releaseFlush;
      const releaseFlushP = new Promise((resolve) => { releaseFlush = resolve; });
      let resolveCalls = 0;

      store.flushMemberTelemetry = async (list) => {
        flushEntered();
        await releaseFlushP;
        return origFlush(list);
      };
      store.resolveNetworkOwnerQuotas = async (ids, atMs) => {
        resolveCalls += 1;
        return origResolve(ids, atMs);
      };

      const flushP = hub.flushTelemetry();
      try {
        await flushEnteredP;

        // Cold load started AFTER flush began must wait on the flush barrier (0 SQL calls while flushing)
        const loadP = hub.relayQuota.loadOwnerQuota(net.id);
        await new Promise((resolve) => setImmediate(resolve));
        assert.equal(resolveCalls, 0, 'cold loadOwnerQuota must wait on active flush barrier before reading pre-commit 500B');
        assert.equal(hub.relayQuota.ownerQuotaByNetwork.has(net.id), false);

        releaseFlush();
        await flushP;
        const snap = await loadP;
        store.flushMemberTelemetry = origFlush;
        store.resolveNetworkOwnerQuotas = origResolve;

        assert.equal(resolveCalls, 1, 'cold load should execute exactly 1 SQL read after flush barrier lifts');
        assert.equal(snap?.dbUsedBytes, 1500);
        assert.equal(hub.relayQuota.ownerQuotaByNetwork.get(net.id)?.dbUsedBytes, 1500);
        assert.equal(hub.relayQuota.pendingRelayBytesByOwner.get(user.id) ?? 0, 0);

        // Over-quota 64B DATA frame must be rejected (1500 >= 1500)
        hub.relayQuota.relayBinary(src, makeRelayFrame(src.nodeId, dst.nodeId, FRAME_TYPE_DATA, 64));
        assert.equal(dstWs.sent.length, 2, 'over-quota 64B frame must be rejected');
        assert.equal(hub.relayQuota.getMonthlyQuotaDroppedCount(net.id), 1);
      } finally {
        releaseFlush?.();
        await flushP.catch(() => {});
        store.flushMemberTelemetry = origFlush;
        store.resolveNetworkOwnerQuotas = origResolve;
      }
    } finally {
      await hub.close();
      await store.close();
    }
  });

  test('PeerWsHub cold-load barrier: flush-first post-commit pre-reconcile blocks cold load from causing temporary 2000B double-count', async () => {
    const store = new SqliteStore();
    const nowMs = Date.UTC(2026, 4, 15, 12, 0, 0);
    const masterKey = deriveMasterKeyFromSecret('cold-load-barrier-post-commit-test');
    const hub = new PeerWsHub({ store, masterKey, now: () => nowMs, rateTickMs: null, flushMs: null });
    try {
      const def = await store.getUserGroupByCode('default');
      assert.ok(def);
      await store.updateUserGroup(def.id, { relayRateKbps: 1024, monthlyRelayQuotaBytes: 1500 });
      const user = await store.createUser({ email: 'cold-barrier-post-commit@local', passwordHash: 'h', role: 'user' });
      const net = await store.createNetwork({ ownerId: user.id, name: 'cold-barrier-post-commit-net', admissionMode: 'key', maxPeers: 4 });
      const mSrc = await store.upsertMemberJoinAttempt({ networkId: net.id, nodeId: '11111111', name: 'src', publicKeyHex: 'a'.repeat(64), joinKeyMatched: true, verifiedJoinKeyEnc: '', pairingOwnerId: user.id });
      const mDst = await store.upsertMemberJoinAttempt({ networkId: net.id, nodeId: '22222222', name: 'dst', publicKeyHex: 'b'.repeat(64), joinKeyMatched: true, verifiedJoinKeyEnc: '', pairingOwnerId: user.id });
      assert.ok(mSrc && mSrc.status === 'authorized', 'src member must be persisted as authorized');
      assert.ok(mDst && mDst.status === 'authorized', 'dst member must be persisted as authorized');

      const srcWs = makeFakeWs();
      const dstWs = makeFakeWs();
      const src = makeConn(net.id, '11111111', user.id, srcWs);
      const dst = makeConn(net.id, '22222222', user.id, dstWs);
      hub.conns.set(net.id, new Map([[src.nodeId, src], [dst.nodeId, dst]]));

      // Warm cache, relay 1000B, then clear cache so cache is cold when flush runs
      await hub.relayQuota.loadOwnerQuota(net.id);
      hub.relayQuota.relayBinary(src, makeRelayFrame(src.nodeId, dst.nodeId, FRAME_TYPE_DATA, 1000));
      assert.equal(dstWs.sent.length, 1);
      assert.equal(hub.relayQuota.pendingRelayBytesByOwner.get(user.id), 1000);
      hub.relayQuota.ownerQuotaByNetwork.clear();

      // Start flush FIRST: SQLite commits 1000B, then pauses BEFORE reconcileFlushedBytes deducts pending (still 1000B)
      const origFlush = store.flushMemberTelemetry.bind(store);
      const origResolve = store.resolveNetworkOwnerQuotas.bind(store);
      let flushCommitted;
      const flushCommittedP = new Promise((resolve) => { flushCommitted = resolve; });
      let releaseFlush;
      const releaseFlushP = new Promise((resolve) => { releaseFlush = resolve; });
      let resolveCalls = 0;

      store.flushMemberTelemetry = async (list) => {
        await origFlush(list);
        flushCommitted();
        await releaseFlushP;
      };
      store.resolveNetworkOwnerQuotas = async (ids, atMs) => {
        resolveCalls += 1;
        return origResolve(ids, atMs);
      };

      const flushP = hub.flushTelemetry();
      try {
        await flushCommittedP;

        // Cold load during post-commit / pre-reconcile window must wait on flush barrier
        const loadP = hub.relayQuota.loadOwnerQuota(net.id);
        await new Promise((resolve) => setImmediate(resolve));
        assert.equal(resolveCalls, 0, 'cold loadOwnerQuota must wait on flush barrier instead of reading post-commit 1000B before reconcile');
        assert.equal(hub.relayQuota.ownerQuotaByNetwork.has(net.id), false);

        // Immediate 64B DATA frame before reconcile must NOT be falsely rejected by 1000B (DB) + 1000B (pending) = 2000B
        hub.relayQuota.relayBinary(src, makeRelayFrame(src.nodeId, dst.nodeId, FRAME_TYPE_DATA, 64));
        assert.equal(dstWs.sent.length, 2, '64B frame during pre-reconcile cold load must be allowed');
        assert.equal(hub.relayQuota.getMonthlyQuotaDroppedCount(net.id), 0);

        releaseFlush();
        await flushP;
        const snap = await loadP;
        store.flushMemberTelemetry = origFlush;
        store.resolveNetworkOwnerQuotas = origResolve;

        assert.equal(resolveCalls, 1);
        assert.equal(snap?.dbUsedBytes, 1000);
        assert.equal(hub.relayQuota.ownerQuotaByNetwork.get(net.id)?.dbUsedBytes, 1000);
        assert.equal(hub.relayQuota.pendingRelayBytesByOwner.get(user.id), 64);
      } finally {
        releaseFlush?.();
        await flushP.catch(() => {});
        store.flushMemberTelemetry = origFlush;
        store.resolveNetworkOwnerQuotas = origResolve;
      }
    } finally {
      await hub.close();
      await store.close();
    }
  });

  test('PeerWsHub per-owner flush isolation & retry-exhaustion fallback: owner B 5 flushes never block owner A downgrade, and same-owner retry exhaustion still applies downgrade', async () => {
    const store = new SqliteStore();
    const nowMs = Date.UTC(2026, 4, 15, 12, 0, 0);
    const masterKey = deriveMasterKeyFromSecret('cross-owner-flush-isolation-test');
    const hub = new PeerWsHub({ store, masterKey, now: () => nowMs, rateTickMs: null, flushMs: null });
    try {
      const groupHigh = await store.createUserGroup({
        code: 'high_tier',
        name: 'High Tier',
        relayRateKbps: 1024,
        monthlyRelayQuotaBytes: 5000,
        maxNetworks: 10,
        maxPeersPerNetwork: 10,
      });
      const groupLow = await store.createUserGroup({
        code: 'low_tier',
        name: 'Low Tier',
        relayRateKbps: 64,
        monthlyRelayQuotaBytes: 1500,
        maxNetworks: 10,
        maxPeersPerNetwork: 10,
      });

      const userA = await store.createUser({ email: 'owner-a@local', passwordHash: 'h', role: 'user', groupId: groupHigh.id });
      const userB = await store.createUser({ email: 'owner-b@local', passwordHash: 'h', role: 'user', groupId: groupHigh.id });
      const netA = await store.createNetwork({ ownerId: userA.id, name: 'net-a', admissionMode: 'key', maxPeers: 4 });
      const netB = await store.createNetwork({ ownerId: userB.id, name: 'net-b', admissionMode: 'key', maxPeers: 4 });

      const mASrc = await store.upsertMemberJoinAttempt({ networkId: netA.id, nodeId: '11111111', name: 'a-src', publicKeyHex: 'a'.repeat(64), joinKeyMatched: true, verifiedJoinKeyEnc: '', pairingOwnerId: userA.id });
      const mADst = await store.upsertMemberJoinAttempt({ networkId: netA.id, nodeId: '22222222', name: 'a-dst', publicKeyHex: 'b'.repeat(64), joinKeyMatched: true, verifiedJoinKeyEnc: '', pairingOwnerId: userA.id });
      const mBSrc = await store.upsertMemberJoinAttempt({ networkId: netB.id, nodeId: '33333333', name: 'b-src', publicKeyHex: 'c'.repeat(64), joinKeyMatched: true, verifiedJoinKeyEnc: '', pairingOwnerId: userB.id });
      const mBDst = await store.upsertMemberJoinAttempt({ networkId: netB.id, nodeId: '44444444', name: 'b-dst', publicKeyHex: 'd'.repeat(64), joinKeyMatched: true, verifiedJoinKeyEnc: '', pairingOwnerId: userB.id });
      assert.ok(mASrc && mASrc.status === 'authorized');
      assert.ok(mADst && mADst.status === 'authorized');
      assert.ok(mBSrc && mBSrc.status === 'authorized');
      assert.ok(mBDst && mBDst.status === 'authorized');

      const aSrcWs = makeFakeWs();
      const aDstWs = makeFakeWs();
      const bSrcWs = makeFakeWs();
      const bDstWs = makeFakeWs();
      const aSrc = makeConn(netA.id, '11111111', userA.id, aSrcWs);
      const aDst = makeConn(netA.id, '22222222', userA.id, aDstWs);
      const bSrc = makeConn(netB.id, '33333333', userB.id, bSrcWs);
      const bDst = makeConn(netB.id, '44444444', userB.id, bDstWs);
      hub.conns.set(netA.id, new Map([[aSrc.nodeId, aSrc], [aDst.nodeId, aDst]]));
      hub.conns.set(netB.id, new Map([[bSrc.nodeId, bSrc], [bDst.nodeId, bDst]]));

      // Seed owner A with 1500B used under 5000B / 1024kbps and warm both caches
      await hub.relayQuota.loadOwnerQuota(netA.id);
      await hub.relayQuota.loadOwnerQuota(netB.id);
      hub.relayQuota.relayBinary(aSrc, makeRelayFrame(aSrc.nodeId, aDst.nodeId, FRAME_TYPE_DATA, 750));
      hub.relayQuota.relayBinary(aSrc, makeRelayFrame(aSrc.nodeId, aDst.nodeId, FRAME_TYPE_DATA, 750));
      await hub.flushTelemetry();
      assert.equal(hub.relayQuota.ownerQuotaByNetwork.get(netA.id)?.dbUsedBytes, 1500);
      assert.equal(hub.relayQuota.ownerQuotaByNetwork.get(netA.id)?.monthlyRelayQuotaBytes, 5000);
      assert.equal(hub.relayQuota.ownerQuotaByNetwork.get(netA.id)?.relayRateKbps, 1024);

      // Downgrade owner A to 1500B / 64kbps
      await store.updateUserByAdmin(userA.id, { groupId: groupLow.id });

      // Part 1: During owner A's refreshQuota(userA.id), owner B runs 5 consecutive real flushes
      const origResolve = store.resolveNetworkOwnerQuotas.bind(store);
      let resolveCalls = 0;
      store.resolveNetworkOwnerQuotas = async (ids, atMs) => {
        resolveCalls += 1;
        const result = await origResolve(ids, atMs);
        for (let i = 0; i < 5; i += 1) {
          hub.relayQuota.relayBinary(bSrc, makeRelayFrame(bSrc.nodeId, bDst.nodeId, FRAME_TYPE_DATA, 64));
          await hub.flushTelemetry();
        }
        return result;
      };

      await hub.refreshQuota(userA.id);
      assert.equal(resolveCalls, 1, 'owner B flushes must not cause owner A refreshQuota to discard or retry');
      assert.equal(hub.relayQuota.ownerQuotaByNetwork.get(netA.id)?.monthlyRelayQuotaBytes, 1500);
      assert.equal(hub.relayQuota.ownerQuotaByNetwork.get(netA.id)?.relayRateKbps, 64);
      assert.equal(hub.relayQuota.ownerQuotaByNetwork.get(netA.id)?.dbUsedBytes, 1500);

      // Subsequent 64B frame on netA must be rejected immediately (1500 >= 1500)
      const sentBefore = aDstWs.sent.length;
      hub.relayQuota.relayBinary(aSrc, makeRelayFrame(aSrc.nodeId, aDst.nodeId, FRAME_TYPE_DATA, 64));
      assert.equal(aDstWs.sent.length, sentBefore, 'downgraded owner A must reject over-quota 64B frame immediately');
      assert.equal(hub.relayQuota.getMonthlyQuotaDroppedCount(netA.id), 1);

      // Cold load for owner A while owner B runs 5 consecutive flushes must also return the valid snapshot (not null)
      hub.relayQuota.ownerQuotaByNetwork.delete(netA.id);
      resolveCalls = 0;
      const coldSnap = await hub.relayQuota.loadOwnerQuota(netA.id);
      assert.equal(resolveCalls, 1, 'owner B flushes must not interfere with owner A cold load');
      assert.ok(coldSnap !== null, 'cold load for owner A must not return null due to owner B flushes');
      assert.equal(coldSnap.monthlyRelayQuotaBytes, 1500);
      assert.equal(coldSnap.relayRateKbps, 64);
      assert.equal(coldSnap.dbUsedBytes, 1500);

      // Part 2: Even if owner A ITSELF flushes on every single retry attempt (exhausting all 4 attempts),
      // downgrade must still be written back and dbUsedBytes must never regress
      store.resolveNetworkOwnerQuotas = origResolve;
      await store.updateUserByAdmin(userA.id, { groupId: groupHigh.id });
      await hub.refreshQuota(userA.id);
      assert.equal(hub.relayQuota.ownerQuotaByNetwork.get(netA.id)?.monthlyRelayQuotaBytes, 5000);
      assert.equal(hub.relayQuota.ownerQuotaByNetwork.get(netA.id)?.relayRateKbps, 1024);

      await store.updateUserByAdmin(userA.id, { groupId: groupLow.id });
      let sameOwnerResolveCalls = 0;
      store.resolveNetworkOwnerQuotas = async (ids, atMs) => {
        sameOwnerResolveCalls += 1;
        const result = await origResolve(ids, atMs);
        hub.relayQuota.relayBinary(aSrc, makeRelayFrame(aSrc.nodeId, aDst.nodeId, FRAME_TYPE_DATA, 64));
        await hub.flushTelemetry();
        return result;
      };

      await hub.refreshQuota(userA.id);
      store.resolveNetworkOwnerQuotas = origResolve;

      assert.equal(sameOwnerResolveCalls, 4, 'same-owner continuous flushes should exhaust all 4 bounded attempts');
      const finalSnap = hub.relayQuota.ownerQuotaByNetwork.get(netA.id);
      assert.ok(finalSnap, 'retry-exhausted refreshQuota must still write back downgraded snapshot');
      assert.equal(finalSnap.monthlyRelayQuotaBytes, 1500, 'new monthly quota downgrade must take effect even after retry exhaustion');
      assert.equal(finalSnap.relayRateKbps, 64, 'new rate downgrade must take effect even after retry exhaustion');
      assert.ok(finalSnap.dbUsedBytes >= 1500, `dbUsedBytes must not regress below 1500 (got ${finalSnap.dbUsedBytes})`);

      const sentAfterSameOwner = aDstWs.sent.length;
      hub.relayQuota.relayBinary(aSrc, makeRelayFrame(aSrc.nodeId, aDst.nodeId, FRAME_TYPE_DATA, 64));
      assert.equal(aDstWs.sent.length, sentAfterSameOwner, 'owner A must reject 64B frame after retry-exhausted downgrade');
    } finally {
      await hub.close();
      await store.close();
    }
  });

  test('PeerWsHub close(timeout) wakes flush-barrier waiters and leaves ownerQuotaLoading.size === 0 (including post-close cold load)', async () => {
    const store = new SqliteStore();
    const nowMs = Date.UTC(2026, 4, 15, 12, 0, 0);
    const masterKey = deriveMasterKeyFromSecret('close-timeout-barrier-wakeup-test');
    const hub = new PeerWsHub({ store, masterKey, now: () => nowMs, rateTickMs: null, flushMs: null });
    let releaseHungFlush;
    const hungFlushP = new Promise((resolve) => { releaseHungFlush = resolve; });
    let flushP = null;
    try {
      const def = await store.getUserGroupByCode('default');
      assert.ok(def);
      await store.updateUserGroup(def.id, { relayRateKbps: 1024, monthlyRelayQuotaBytes: 5000 });
      const user = await store.createUser({ email: 'close-timeout@local', passwordHash: 'h', role: 'user' });
      const net1 = await store.createNetwork({ ownerId: user.id, name: 'close-timeout-net-1', admissionMode: 'key', maxPeers: 4 });
      const net2 = await store.createNetwork({ ownerId: user.id, name: 'close-timeout-net-2', admissionMode: 'key', maxPeers: 4 });
      const mSrc = await store.upsertMemberJoinAttempt({ networkId: net1.id, nodeId: '11111111', name: 'src', publicKeyHex: 'a'.repeat(64), joinKeyMatched: true, verifiedJoinKeyEnc: '', pairingOwnerId: user.id });
      const mDst = await store.upsertMemberJoinAttempt({ networkId: net1.id, nodeId: '22222222', name: 'dst', publicKeyHex: 'b'.repeat(64), joinKeyMatched: true, verifiedJoinKeyEnc: '', pairingOwnerId: user.id });
      assert.ok(mSrc && mSrc.status === 'authorized');
      assert.ok(mDst && mDst.status === 'authorized');

      const srcWs = makeFakeWs();
      const dstWs = makeFakeWs();
      const src = makeConn(net1.id, '11111111', user.id, srcWs);
      const dst = makeConn(net1.id, '22222222', user.id, dstWs);
      hub.conns.set(net1.id, new Map([[src.nodeId, src], [dst.nodeId, dst]]));

      // Warm net1, record owner for cold net2, relay 1000B on net1
      await hub.relayQuota.loadOwnerQuota(net1.id);
      hub.relayQuota.recordNetworkOwner(net2.id, user.id);
      hub.relayQuota.relayBinary(src, makeRelayFrame(src.nodeId, dst.nodeId, FRAME_TYPE_DATA, 1000));
      assert.equal(hub.relayQuota.pendingRelayBytesByOwner.get(user.id), 1000);

      // Hang store.flushMemberTelemetry until test finally releases it
      let flushEntered;
      const flushEnteredP = new Promise((resolve) => { flushEntered = resolve; });
      store.flushMemberTelemetry = async () => {
        flushEntered();
        await hungFlushP;
      };

      flushP = hub.flushTelemetry();
      await flushEnteredP;

      // Both refreshQuota(user.id) and cold loadOwnerQuota(net2.id) are now blocked on user's flush barrier
      const refreshP = hub.refreshQuota(user.id);
      const coldLoadP = hub.relayQuota.loadOwnerQuota(net2.id);
      await new Promise((resolve) => setImmediate(resolve));
      assert.equal(hub.relayQuota.ownerQuotaLoading.size, 2, 'both barrier waiters should be tracked in ownerQuotaLoading before close');

      // hub.close(100) times out on the hung telemetry flush, yet must wake all barrier waiters immediately
      // (Keep a ref'd timer alive across close(100) since PeerWsHub's internal close timer is unref'd.)
      const keepAlive = setTimeout(() => {}, 5000);
      try {
        await hub.close(100);
      } finally {
        clearTimeout(keepAlive);
      }

      const timeoutSentinel = Symbol('waiters-hung');
      const settled = await Promise.race([
        Promise.all([refreshP, coldLoadP]),
        new Promise((resolve) => setTimeout(() => resolve(timeoutSentinel), 500)),
      ]);
      assert.notEqual(settled, timeoutSentinel, 'flush-barrier waiters must not hang after hub.close(timeout) returns');
      assert.equal(await coldLoadP, null);
      assert.equal(hub.relayQuota.ownerQuotaLoading.size, 0, 'ownerQuotaLoading must be completely drained after close wakeup');

      // Uncommitted telemetry batch must NOT have been falsely confirmed
      assert.ok(hub.limiter.snapshotAllPending().length > 0, 'uncommitted bytes must remain pending in limiter');
      assert.equal(hub.relayQuota.pendingRelayBytesByOwner.get(user.id), 1000, 'uncommitted bytes must remain pending in quota manager');

      // Calling cold loadOwnerQuota AFTER close must return null and leave ownerQuotaLoading empty
      const postCloseSnap = await hub.relayQuota.loadOwnerQuota(net2.id);
      assert.equal(postCloseSnap, null);
      assert.equal(hub.relayQuota.ownerQuotaLoading.size, 0, 'post-close cold load must not leak into ownerQuotaLoading');
    } finally {
      releaseHungFlush?.();
      await flushP?.catch(() => {});
      await hub.close();
      await store.close();
    }
  });

  test('full refreshQuota isolates owner flush barriers so an exhausted owner stays enforced while another owner flush hangs', async () => {
    const store = new SqliteStore();
    const nowMs = Date.UTC(2026, 4, 15, 12, 0, 0);
    const masterKey = deriveMasterKeyFromSecret('full-refresh-owner-barrier-isolation-test');
    const hub = new PeerWsHub({ store, masterKey, now: () => nowMs, rateTickMs: null, flushMs: null });
    let releaseHungFlush;
    const hungFlushP = new Promise((resolve) => { releaseHungFlush = resolve; });
    let flushP = null;
    try {
      const def = await store.getUserGroupByCode('default');
      assert.ok(def);
      await store.updateUserGroup(def.id, { relayRateKbps: 1024, monthlyRelayQuotaBytes: 1500 });

      const userA = await store.createUser({ email: 'iso-full-a@local', passwordHash: 'h', role: 'user' });
      const userB = await store.createUser({ email: 'iso-full-b@local', passwordHash: 'h', role: 'user' });
      const netA = await store.createNetwork({ ownerId: userA.id, name: 'iso-full-net-a', admissionMode: 'key', maxPeers: 4 });
      const netB = await store.createNetwork({ ownerId: userB.id, name: 'iso-full-net-b', admissionMode: 'key', maxPeers: 4 });
      for (const [net, user] of [[netA, userA], [netB, userB]]) {
        const mSrc = await store.upsertMemberJoinAttempt({ networkId: net.id, nodeId: '11111111', name: 'src', publicKeyHex: 'a'.repeat(64), joinKeyMatched: true, verifiedJoinKeyEnc: '', pairingOwnerId: user.id });
        const mDst = await store.upsertMemberJoinAttempt({ networkId: net.id, nodeId: '22222222', name: 'dst', publicKeyHex: 'b'.repeat(64), joinKeyMatched: true, verifiedJoinKeyEnc: '', pairingOwnerId: user.id });
        assert.ok(mSrc && mSrc.status === 'authorized');
        assert.ok(mDst && mDst.status === 'authorized');
      }

      const aSrcWs = makeFakeWs();
      const aDstWs = makeFakeWs();
      const bSrcWs = makeFakeWs();
      const bDstWs = makeFakeWs();
      const aSrc = makeConn(netA.id, '11111111', userA.id, aSrcWs);
      const aDst = makeConn(netA.id, '22222222', userA.id, aDstWs);
      const bSrc = makeConn(netB.id, '11111111', userB.id, bSrcWs);
      const bDst = makeConn(netB.id, '22222222', userB.id, bDstWs);
      hub.conns.set(netA.id, new Map([[aSrc.nodeId, aSrc], [aDst.nodeId, aDst]]));
      hub.conns.set(netB.id, new Map([[bSrc.nodeId, bSrc], [bDst.nodeId, bDst]]));

      // Warm caches and exhaust owner A's 1500B monthly quota (2 × 750B <= RELAY_MAX_FRAME_BYTES)
      await hub.relayQuota.loadOwnerQuota(netA.id);
      await hub.relayQuota.loadOwnerQuota(netB.id);
      hub.relayQuota.relayBinary(aSrc, makeRelayFrame(aSrc.nodeId, aDst.nodeId, FRAME_TYPE_DATA, 750));
      hub.relayQuota.relayBinary(aSrc, makeRelayFrame(aSrc.nodeId, aDst.nodeId, FRAME_TYPE_DATA, 750));
      await hub.flushTelemetry();
      assert.equal(hub.relayQuota.ownerQuotaByNetwork.get(netA.id)?.dbUsedBytes, 1500);

      // Start an in-flight flush for owner B and hang store.flushMemberTelemetry
      hub.relayQuota.relayBinary(bSrc, makeRelayFrame(bSrc.nodeId, bDst.nodeId, FRAME_TYPE_DATA, 250));
      const origFlush = store.flushMemberTelemetry.bind(store);
      let flushEntered;
      const flushEnteredP = new Promise((resolve) => { flushEntered = resolve; });
      store.flushMemberTelemetry = async (updates) => {
        flushEntered();
        await hungFlushP;
        return origFlush(updates);
      };
      flushP = hub.flushTelemetry();
      await flushEnteredP;

      // Simulate admin settings change (clears cache) + full refreshQuota() while owner B flush is hung
      hub.hooks.onSettingsChanged({ ...(await store.getSettings()), relayRateKbps: 512 });
      assert.equal(hub.relayQuota.ownerQuotaByNetwork.size, 0, 'onSettingsChanged clears cached snapshots');
      const refreshP = hub.refreshQuota();

      // Owner A must load immediately without waiting on owner B's flush barrier
      await new Promise((resolve) => setImmediate(resolve));
      const snapA = hub.relayQuota.ownerQuotaByNetwork.get(netA.id);
      assert.ok(snapA !== undefined, 'owner A snapshot must publish while owner B flush is hung');
      assert.equal(snapA.dbUsedBytes, 1500);
      assert.equal(hub.relayQuota.ownerQuotaLoading.has(netA.id), false, 'owner A loading entry must clear independently of owner B');
      assert.equal(hub.relayQuota.ownerQuotaLoading.has(netB.id), true, 'owner B loading entry must remain blocked on owner B barrier');

      // Exhausted owner A must still reject over-quota DATA frames immediately while owner B flush is hung
      const sentBefore = aDstWs.sent.length;
      hub.relayQuota.relayBinary(aSrc, makeRelayFrame(aSrc.nodeId, aDst.nodeId, FRAME_TYPE_DATA, 64));
      assert.equal(aDstWs.sent.length, sentBefore, 'exhausted owner A must reject DATA frame during unrelated owner B flush');
      assert.equal(hub.relayQuota.getMonthlyQuotaDroppedCount(netA.id), 1);

      // Release owner B flush -> full refresh completes cleanly with owner B's post-flush 250B usage
      releaseHungFlush();
      await flushP;
      await refreshP;
      assert.equal(hub.relayQuota.ownerQuotaByNetwork.get(netB.id)?.dbUsedBytes, 250);
      assert.equal(hub.relayQuota.ownerQuotaLoading.size, 0);
    } finally {
      releaseHungFlush?.();
      await flushP?.catch(() => {});
      await hub.close();
      await store.close();
    }
  });

  test('cold-cache retry exhaustion after 4 racing flushes preserves exact post-flush usage and enforces quota without undercounting', async () => {
    const nowMs = Date.UTC(2026, 4, 15, 12, 0, 0);
    const yearMonth = '2026-05';

    // Part A: fresh hub (zero prior owner baseline), 500B historical DB usage + 4 racing 250B flushes during cold loadOwnerQuota
    {
      const store = new SqliteStore();
      const masterKey = deriveMasterKeyFromSecret('cold-retry-exhaustion-load-test');
      const def = await store.getUserGroupByCode('default');
      assert.ok(def);
      await store.updateUserGroup(def.id, { relayRateKbps: 1024, monthlyRelayQuotaBytes: 1500 });
      const user = await store.createUser({ email: 'cold-exhaust-a@local', passwordHash: 'h', role: 'user' });
      const net = await store.createNetwork({ ownerId: user.id, name: 'cold-exhaust-net-a', admissionMode: 'key', maxPeers: 4 });
      const mSrc = await store.upsertMemberJoinAttempt({ networkId: net.id, nodeId: '11111111', name: 'src', publicKeyHex: 'a'.repeat(64), joinKeyMatched: true, verifiedJoinKeyEnc: '', pairingOwnerId: user.id });
      const mDst = await store.upsertMemberJoinAttempt({ networkId: net.id, nodeId: '22222222', name: 'dst', publicKeyHex: 'b'.repeat(64), joinKeyMatched: true, verifiedJoinKeyEnc: '', pairingOwnerId: user.id });
      assert.ok(mSrc && mSrc.status === 'authorized');
      assert.ok(mDst && mDst.status === 'authorized');

      // Seed 500B historical usage in DB before constructing the fresh hub (true cold start)
      await store.flushMemberTelemetry([{ networkId: net.id, nodeId: '11111111', relayBytesDelta: 500, lastSeenAt: new Date(nowMs).toISOString() }]);
      assert.equal(await store.getMonthlyRelayUsage(user.id, yearMonth), 500);

      const hub = new PeerWsHub({ store, masterKey, now: () => nowMs, rateTickMs: null, flushMs: null });
      try {
        const srcWs = makeFakeWs();
        const dstWs = makeFakeWs();
        const src = makeConn(net.id, '11111111', user.id, srcWs);
        const dst = makeConn(net.id, '22222222', user.id, dstWs);
        hub.conns.set(net.id, new Map([[src.nodeId, src], [dst.nodeId, dst]]));
        hub.relayQuota.recordNetworkOwner(net.id, user.id);

        const origResolve = store.resolveNetworkOwnerQuotas.bind(store);
        let calls = 0;
        store.resolveNetworkOwnerQuotas = async (ids, atMs) => {
          calls += 1;
          const preFlush = await origResolve(ids, atMs);
          if (calls <= 4) {
            // Relay 250B and flush after reading pre-commit DB (500 -> 750 -> 1000 -> 1250 -> 1500)
            hub.relayQuota.relayBinary(src, makeRelayFrame(src.nodeId, dst.nodeId, FRAME_TYPE_DATA, 250));
            await hub.flushTelemetry();
          }
          return preFlush;
        };

        const snap = await hub.relayQuota.loadOwnerQuota(net.id);
        store.resolveNetworkOwnerQuotas = origResolve;

        assert.equal(calls, 4, 'cold load should exhaust all 4 bounded retry attempts');
        assert.equal(await store.getMonthlyRelayUsage(user.id, yearMonth), 1500, 'DB usage must equal 500 + 4*250 = 1500B');
        assert.equal(hub.relayQuota.pendingRelayBytesByOwner.get(user.id) ?? 0, 0, 'all flushed bytes must clear pending');
        assert.ok(snap !== null);
        assert.equal(snap.dbUsedBytes, 1500, 'fallback snapshot must not drop the 4th flushed 250B batch');
        assert.equal(hub.relayQuota.ownerQuotaByNetwork.get(net.id)?.dbUsedBytes, 1500);

        // Next 64B DATA frame must be rejected immediately (1500 >= 1500)
        const sentBefore = dstWs.sent.length;
        hub.relayQuota.relayBinary(src, makeRelayFrame(src.nodeId, dst.nodeId, FRAME_TYPE_DATA, 64));
        assert.equal(dstWs.sent.length, sentBefore, 'over-quota 64B frame must be rejected after cold retry exhaustion');
        assert.equal(hub.relayQuota.getMonthlyQuotaDroppedCount(net.id), 1);
      } finally {
        await hub.close();
        await store.close();
      }
    }

    // Part B: fresh hub cold refreshQuota() with 4 pre-commit racing flushes
    {
      const store = new SqliteStore();
      const masterKey = deriveMasterKeyFromSecret('cold-retry-exhaustion-refresh-test');
      const def = await store.getUserGroupByCode('default');
      assert.ok(def);
      await store.updateUserGroup(def.id, { relayRateKbps: 1024, monthlyRelayQuotaBytes: 1500 });
      const user = await store.createUser({ email: 'cold-exhaust-b@local', passwordHash: 'h', role: 'user' });
      const net = await store.createNetwork({ ownerId: user.id, name: 'cold-exhaust-net-b', admissionMode: 'key', maxPeers: 4 });
      const mSrc = await store.upsertMemberJoinAttempt({ networkId: net.id, nodeId: '11111111', name: 'src', publicKeyHex: 'a'.repeat(64), joinKeyMatched: true, verifiedJoinKeyEnc: '', pairingOwnerId: user.id });
      const mDst = await store.upsertMemberJoinAttempt({ networkId: net.id, nodeId: '22222222', name: 'dst', publicKeyHex: 'b'.repeat(64), joinKeyMatched: true, verifiedJoinKeyEnc: '', pairingOwnerId: user.id });
      assert.ok(mSrc && mSrc.status === 'authorized');
      assert.ok(mDst && mDst.status === 'authorized');
      await store.flushMemberTelemetry([{ networkId: net.id, nodeId: '11111111', relayBytesDelta: 500, lastSeenAt: new Date(nowMs).toISOString() }]);

      const hub = new PeerWsHub({ store, masterKey, now: () => nowMs, rateTickMs: null, flushMs: null });
      try {
        const srcWs = makeFakeWs();
        const dstWs = makeFakeWs();
        const src = makeConn(net.id, '11111111', user.id, srcWs);
        const dst = makeConn(net.id, '22222222', user.id, dstWs);
        hub.conns.set(net.id, new Map([[src.nodeId, src], [dst.nodeId, dst]]));
        hub.relayQuota.recordNetworkOwner(net.id, user.id);

        const origResolve = store.resolveNetworkOwnerQuotas.bind(store);
        let calls = 0;
        store.resolveNetworkOwnerQuotas = async (ids, atMs) => {
          calls += 1;
          const preFlush = await origResolve(ids, atMs);
          if (calls <= 4) {
            hub.relayQuota.relayBinary(src, makeRelayFrame(src.nodeId, dst.nodeId, FRAME_TYPE_DATA, 250));
            await hub.flushTelemetry();
          }
          return preFlush;
        };

        await hub.refreshQuota(user.id);
        store.resolveNetworkOwnerQuotas = origResolve;

        assert.equal(calls, 4);
        assert.equal(await store.getMonthlyRelayUsage(user.id, yearMonth), 1500);
        assert.equal(hub.relayQuota.pendingRelayBytesByOwner.get(user.id) ?? 0, 0);
        assert.equal(hub.relayQuota.ownerQuotaByNetwork.get(net.id)?.dbUsedBytes, 1500);

        const sentBefore = dstWs.sent.length;
        hub.relayQuota.relayBinary(src, makeRelayFrame(src.nodeId, dst.nodeId, FRAME_TYPE_DATA, 64));
        assert.equal(dstWs.sent.length, sentBefore);
        assert.equal(hub.relayQuota.getMonthlyQuotaDroppedCount(net.id), 1);
      } finally {
        await hub.close();
        await store.close();
      }
    }

    // Part C: two consecutive post-commit retry-exhausted rounds (via both loadOwnerQuota and refreshQuota)
    // must keep the provisional marker so normal traffic auto-reloads and converges back to exact DB truth
    for (const secondRoundMode of ['loadOwnerQuota', 'refreshQuota']) {
      const store = new SqliteStore();
      const masterKey = deriveMasterKeyFromSecret(`cold-retry-exhaustion-postcommit-${secondRoundMode}`);
      const def = await store.getUserGroupByCode('default');
      assert.ok(def);
      await store.updateUserGroup(def.id, { relayRateKbps: 1024, monthlyRelayQuotaBytes: 1980 });
      const user = await store.createUser({ email: `cold-exhaust-c-${secondRoundMode}@local`, passwordHash: 'h', role: 'user' });
      const net = await store.createNetwork({ ownerId: user.id, name: `cold-exhaust-net-c-${secondRoundMode}`, admissionMode: 'key', maxPeers: 4 });
      const mSrc = await store.upsertMemberJoinAttempt({ networkId: net.id, nodeId: '11111111', name: 'src', publicKeyHex: 'a'.repeat(64), joinKeyMatched: true, verifiedJoinKeyEnc: '', pairingOwnerId: user.id });
      const mDst = await store.upsertMemberJoinAttempt({ networkId: net.id, nodeId: '22222222', name: 'dst', publicKeyHex: 'b'.repeat(64), joinKeyMatched: true, verifiedJoinKeyEnc: '', pairingOwnerId: user.id });
      assert.ok(mSrc && mSrc.status === 'authorized');
      assert.ok(mDst && mDst.status === 'authorized');
      await store.flushMemberTelemetry([{ networkId: net.id, nodeId: '11111111', relayBytesDelta: 500, lastSeenAt: new Date(nowMs).toISOString() }]);

      const hub = new PeerWsHub({ store, masterKey, now: () => nowMs, rateTickMs: null, flushMs: null });
      try {
        const srcWs = makeFakeWs();
        const dstWs = makeFakeWs();
        const src = makeConn(net.id, '11111111', user.id, srcWs);
        const dst = makeConn(net.id, '22222222', user.id, dstWs);
        hub.conns.set(net.id, new Map([[src.nodeId, src], [dst.nodeId, dst]]));
        hub.relayQuota.recordNetworkOwner(net.id, user.id);

        const origResolve = store.resolveNetworkOwnerQuotas.bind(store);

        // Round 1: 4 post-commit 250B flushes -> DB = 1500B, provisional cache = 1750B (< 1980B)
        let round1Calls = 0;
        store.resolveNetworkOwnerQuotas = async (ids, atMs) => {
          round1Calls += 1;
          if (round1Calls <= 4) {
            hub.relayQuota.relayBinary(src, makeRelayFrame(src.nodeId, dst.nodeId, FRAME_TYPE_DATA, 250));
            await hub.flushTelemetry();
          }
          return origResolve(ids, atMs);
        };
        await hub.relayQuota.loadOwnerQuota(net.id);
        assert.equal(round1Calls, 4);
        assert.equal(await store.getMonthlyRelayUsage(user.id, yearMonth), 1500);
        assert.equal(hub.relayQuota.ownerQuotaByNetwork.get(net.id)?.dbUsedBytes, 1750, 'round 1 post-commit cold exhaustion fails closed without undercounting');

        // Round 2: 4 post-commit flushes (75, 75, 75, 250) -> DB = 1975B (< 1980B quota), provisional upper bound = 2050B (>= 1980B)
        const round2Sizes = [75, 75, 75, 250];
        let round2Calls = 0;
        store.resolveNetworkOwnerQuotas = async (ids, atMs) => {
          round2Calls += 1;
          if (round2Calls <= round2Sizes.length) {
            hub.relayQuota.relayBinary(src, makeRelayFrame(src.nodeId, dst.nodeId, FRAME_TYPE_DATA, round2Sizes[round2Calls - 1]));
            await hub.flushTelemetry();
          }
          return origResolve(ids, atMs);
        };
        if (secondRoundMode === 'loadOwnerQuota') {
          assert.ok(hub.relayQuota.currentOwnerQuota(net.id) !== null);
          const round2InFlight = hub.relayQuota.ownerQuotaLoading.get(net.id);
          assert.ok(round2InFlight !== undefined, 'provisional snapshot must auto-trigger background reload on traffic check');
          await round2InFlight;
        } else {
          await hub.refreshQuota(user.id);
        }
        store.resolveNetworkOwnerQuotas = origResolve;

        assert.equal(round2Calls, 4);
        assert.equal(await store.getMonthlyRelayUsage(user.id, yearMonth), 1975);
        assert.equal(hub.relayQuota.pendingRelayBytesByOwner.get(user.id) ?? 0, 0);
        assert.equal(hub.relayQuota.ownerQuotaByNetwork.get(net.id)?.dbUsedBytes, 2050, 'round 2 keeps fail-closed provisional upper bound 2050B');

        // Quiet recovery: normal DATA traffic hits provisional 2050B (>= 1980B) AND auto-triggers background reload (NO manual loadOwnerQuota call!)
        const sentBeforeProvisionalHit = dstWs.sent.length;
        hub.relayQuota.relayBinary(src, makeRelayFrame(src.nodeId, dst.nodeId, FRAME_TYPE_DATA, 64));
        assert.equal(dstWs.sent.length, sentBeforeProvisionalHit, 'provisional 2050B temporarily rejects before quiet reload finishes');
        const quietReloadP = hub.relayQuota.ownerQuotaLoading.get(net.id);
        assert.ok(quietReloadP !== undefined, `provisional flag must survive consecutive retry-exhausted ${secondRoundMode} round and auto-schedule quiet reload`);
        await quietReloadP;

        assert.equal(hub.relayQuota.ownerQuotaByNetwork.get(net.id)?.dbUsedBytes, 1975, 'quiet auto-reload must converge provisional cache back to exact DB total 1975B');
        assert.equal(hub.relayQuota.pendingRelayBytesByOwner.get(user.id) ?? 0, 0);
        assert.equal(hub.relayQuota.ownerQuotaLoading.size, 0);

        // Next 64B DATA frame (1975 < 1980) must now be accepted cleanly without false quota lockout
        const sentAfterRecovery = dstWs.sent.length;
        hub.relayQuota.relayBinary(src, makeRelayFrame(src.nodeId, dst.nodeId, FRAME_TYPE_DATA, 64));
        assert.equal(dstWs.sent.length, sentAfterRecovery + 1, 'recovered exact snapshot (1975 < 1980) must allow 64B DATA frame');
        assert.equal(hub.relayQuota.getMonthlyQuotaDroppedCount(net.id), 1, 'only the single pre-recovery provisional probe frame should have dropped');
      } finally {
        await hub.close();
        await store.close();
      }
    }
  });
});
