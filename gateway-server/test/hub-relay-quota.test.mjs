import { describe, test } from 'node:test';
import assert from 'node:assert/strict';

import { HubRelayQuotaManager } from '../dist/peer-hub/hub-relay-quota.js';
import { PeerRateLimiter } from '../dist/peer-hub/rate-limiter.js';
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
    const epochs = new Map([['owner-a', 0], ['owner-b', 0]]);
    const mgr = new HubRelayQuotaManager({
      store: {
        resolveNetworkOwnerQuotas() {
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
                      relayRateKbps: 4096,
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

    // Close hub while refresh is in flight -> nothing written
    const refresh2 = mgr.refreshQuota();
    closed = true;
    resolveQuery();
    await refresh2;
    assert.equal(mgr.ownerQuotaByNetwork.size, 0, 'closed hub must not write refreshed snapshots');
  });
});
