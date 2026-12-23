import { describe, test } from 'node:test';
import assert from 'node:assert/strict';

import { HubRelayQuotaManager } from '../dist/peer-hub/hub-relay-quota.js';
import { PeerRateLimiter } from '../dist/peer-hub/rate-limiter.js';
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
    async getNetwork(id) {
      return id === networkId ? { id: networkId, ownerId } : null;
    },
    async findUserById(id) {
      return id === ownerId ? { id: ownerId, role: ownerRole, active: true } : null;
    },
    async resolveEffectiveUserQuota() {
      return {
        yearMonth: currentUtcYearMonth(nowMs),
        monthlyRelayUsedBytes: dbUsedBytes,
        groupExpiresAt: null,
        isExpiredFallback: false,
        group: {
          relayRateKbps: 1024,
          monthlyRelayQuotaBytes: quotaBytes,
        },
      };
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
});
