import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';

import { HubAuthAdmission } from '../dist/peer-hub/hub-auth.js';
import { connKey } from '../dist/peer-hub/hub-connections.js';
import { deriveMasterKeyFromSecret, encryptSecret } from '../dist/master-key.js';
import { DEFAULT_PEER_TUNING } from '../dist/store/advanced-tuning.js';

function makeIdentity() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
  const pubJwk = publicKey.export({ format: 'jwk' });
  const privJwk = privateKey.export({ format: 'jwk' });
  const publicKeyHex = Buffer.from(pubJwk.x, 'base64url').toString('hex');
  const privateKeyHex = Buffer.from(privJwk.d, 'base64url').toString('hex');
  const nodeId = crypto.createHash('sha256').update(Buffer.from(publicKeyHex, 'hex')).digest('hex').slice(0, 8);
  return { publicKeyHex, privateKeyHex, nodeId };
}

function signAuth(id, networkId, challengeHex, timestamp) {
  const key = crypto.createPrivateKey({
    key: {
      kty: 'OKP',
      crv: 'Ed25519',
      x: Buffer.from(id.publicKeyHex, 'hex').toString('base64url'),
      d: Buffer.from(id.privateKeyHex, 'hex').toString('base64url'),
    },
    format: 'jwk',
  });
  const msg = Buffer.from(`zr-gw-auth-v1|${networkId}|${id.nodeId}|${challengeHex}|${timestamp}`, 'utf8');
  return crypto.sign(null, msg, key).toString('hex');
}

function makeJoinProof(joinKey, networkId, nodeId, challengeHex) {
  return crypto.createHmac('sha256', Buffer.from(joinKey, 'utf8'))
    .update(`zr-join-v1|${networkId}|${nodeId}|${challengeHex}`)
    .digest('hex');
}

function makeFakeWs() {
  const sent = [];
  const closed = [];
  return {
    OPEN: 1,
    CLOSED: 3,
    readyState: 1,
    bufferedAmount: 0,
    sent,
    closed,
    send(payload) {
      sent.push(typeof payload === 'string' ? JSON.parse(payload) : payload);
    },
    close(code, reason) {
      this.readyState = 3;
      closed.push({ code, reason });
    },
  };
}

function makeHarness(overrides = {}) {
  const masterKey = deriveMasterKeyFromSecret('unit-test-master-secret');
  const joinKey = 'join-secret-123456';
  const networkId = '0123456789abcdef';
  const ownerId = 'owner-1';
  const nowMs = 1_700_000_000_000;
  let seq = 0;

  const conns = new Map();
  const hangingConns = new Map();
  const pausedConns = new Map();
  const reconnecting = new Map();
  const broadcasts = [];
  const killed = [];
  const heartbeats = [];
  const publishedTopologies = [];
  const quotaCleanups = [];

  const membersByNet = new Map([[networkId, []]]);
  const network = {
    id: networkId,
    ownerId,
    name: 'Test Net',
    joinKeyEnc: encryptSecret(joinKey, masterKey),
    maxPeers: 8,
    peerDirectMaxRttMs: 120,
    createdAt: new Date(nowMs).toISOString(),
  };

  const store = {
    async getNetwork(id) {
      return id === networkId ? network : null;
    },
    async findUserById(id) {
      if (id !== ownerId) return null;
      return { id: ownerId, email: 'owner@test', role: 'user', active: true };
    },
    async resolveEffectiveUserQuota() {
      return {
        yearMonth: '2026-01',
        monthlyRelayUsedBytes: 0,
        groupExpiresAt: null,
        isExpiredFallback: false,
        group: {
          id: 'default',
          name: 'Default',
          maxNetworks: 2,
          maxMembersPerNetwork: 8,
          relayRateKbps: 1024,
          monthlyRelayQuotaBytes: null,
        },
      };
    },
    async upsertMemberJoinAttempt(input) {
      const status = input.joinKeyMatched ? 'authorized' : 'pending';
      const rec = {
        networkId: input.networkId,
        nodeId: input.nodeId,
        publicKeyHex: input.publicKeyHex,
        name: input.name,
        status,
        deviceRole: input.deviceRole ?? 'member',
        createdAt: new Date(nowMs).toISOString(),
        updatedAt: new Date(nowMs).toISOString(),
      };
      const list = membersByNet.get(input.networkId) ?? [];
      const idx = list.findIndex((m) => m.nodeId === input.nodeId);
      if (idx >= 0) list[idx] = rec;
      else list.push(rec);
      membersByNet.set(input.networkId, list);
      return rec;
    },
    async listMembers(id) {
      return membersByNet.get(id) ?? [];
    },
    ...overrides.store,
  };

  const deps = {
    store,
    masterKey,
    verifyJoinPermit: undefined,
    relayAuthority: undefined,
    relayMeter: undefined,
    timestampWindowMs: 60_000,
    reconnectGraceMs: 5_000,
    wireCompatLevel: 2,
    minClientWireCompatLevel: 2,
    maxClientWireCompatLevel: 2,
    now: () => nowMs,
    isClosed: () => false,
    getGatewayVersion: () => '0.2.8',
    getLatestKnownPluginVersion: () => '3.1.7',
    getStunPorts: () => ({ primaryPort: 3478, altPort: 3479 }),
    getForceRelay: () => false,
    getPeerTuning: () => ({ ...DEFAULT_PEER_TUNING }),
    ensureStartupSettingsLoaded: async () => {},
    ensureHostedPwaWelcomeLoaded: async () => null,
    getCachedHostedPwaWelcome: () => null,
    allocateConnSeq: () => ++seq,
    getNetworkConns: (id) => conns.get(id),
    getAllNetworks: () => conns,
    getAuthorizedConn: (id, nodeId) => conns.get(id)?.get(nodeId),
    setAuthorizedConn: (conn) => {
      let net = conns.get(conn.networkId);
      if (!net) {
        net = new Map();
        conns.set(conn.networkId, net);
      }
      net.set(conn.nodeId, conn);
    },
    getReconnectingEntries: () => reconnecting,
    getHangingConns: () => hangingConns,
    getPausedConns: () => pausedConns,
    assignContinuity: () => {},
    finishReconnectGrace: () => {},
    replaceExisting: () => {},
    killConn: (conn, reason) => {
      conn.state = 'closed';
      killed.push({ nodeId: conn.nodeId, reason });
      conns.get(conn.networkId)?.delete(conn.nodeId);
      hangingConns.delete(connKey(conn.networkId, conn.nodeId));
      pausedConns.delete(connKey(conn.networkId, conn.nodeId));
      conn.ws.close(1008, reason);
    },
    startConnHeartbeat: (conn) => heartbeats.push(conn.nodeId),
    broadcast: (netId, msg, exclude) => broadcasts.push({ netId, msg, exclude }),
    recordNetworkOwner: () => {},
    prewarmOwnerQuota: () => {},
    onUserDisabledQuotaCleanup: (userId) => quotaCleanups.push(userId),
    onRelayCatalog: () => {},
    onPublishTopology: (netId) => publishedTopologies.push(netId),
    ...overrides.deps,
  };

  const auth = new HubAuthAdmission(deps);
  return {
    auth,
    networkId,
    ownerId,
    joinKey,
    nowMs,
    conns,
    hangingConns,
    pausedConns,
    broadcasts,
    killed,
    heartbeats,
    publishedTopologies,
    quotaCleanups,
    membersByNet,
  };
}

describe('HubAuthAdmission', () => {
  test('rejects malformed payload, expired timestamp, invalid signature, and incompatible wireCompatLevel', async () => {
    const h = makeHarness();
    const id = makeIdentity();
    const challenge = 'ab'.repeat(16);

    // Malformed auth
    const ws1 = makeFakeWs();
    assert.equal(await h.auth.handleAuth(ws1, { type: 'auth', networkId: 'bad' }, challenge, '127.0.0.1', () => false), null);
    assert.equal(ws1.sent[0].type, 'denied');
    assert.equal(ws1.sent[0].reason, 'malformed auth message');

    // Out-of-window timestamp
    const ws2 = makeFakeWs();
    const staleTs = h.nowMs - 120_000;
    assert.equal(await h.auth.handleAuth(ws2, {
      type: 'auth',
      networkId: h.networkId,
      nodeId: id.nodeId,
      publicKeyHex: id.publicKeyHex,
      timestamp: staleTs,
      signatureHex: signAuth(id, h.networkId, challenge, staleTs),
      wireCompatLevel: 2,
    }, challenge, '127.0.0.1', () => false), null);
    assert.equal(ws2.sent[0].reason, 'timestamp out of range');

    // Invalid signature
    const ws3 = makeFakeWs();
    assert.equal(await h.auth.handleAuth(ws3, {
      type: 'auth',
      networkId: h.networkId,
      nodeId: id.nodeId,
      publicKeyHex: id.publicKeyHex,
      timestamp: h.nowMs,
      signatureHex: '00'.repeat(64),
      wireCompatLevel: 2,
    }, challenge, '127.0.0.1', () => false), null);
    assert.equal(ws3.sent[0].reason, 'challenge signature verification failed');

    // Incompatible wireCompatLevel
    const ws4 = makeFakeWs();
    assert.equal(await h.auth.handleAuth(ws4, {
      type: 'auth',
      networkId: h.networkId,
      nodeId: id.nodeId,
      publicKeyHex: id.publicKeyHex,
      timestamp: h.nowMs,
      signatureHex: signAuth(id, h.networkId, challenge, h.nowMs),
      wireCompatLevel: 99,
    }, challenge, '127.0.0.1', () => false), null);
    assert.equal(ws4.sent[0].type, 'denied');
    assert.equal(ws4.sent[0].reason, 'version-incompatible:gateway-too-old');
  });

  test('admits authorized peer with valid joinKeyProof and holds pending peer without proof', async () => {
    const h = makeHarness();
    const challenge = 'cd'.repeat(16);

    // Authorized with joinKeyProof
    const id1 = makeIdentity();
    const ws1 = makeFakeWs();
    const conn1 = await h.auth.handleAuth(ws1, {
      type: 'auth',
      networkId: h.networkId,
      nodeId: id1.nodeId,
      publicKeyHex: id1.publicKeyHex,
      timestamp: h.nowMs,
      signatureHex: signAuth(id1, h.networkId, challenge, h.nowMs),
      joinKeyProofHex: makeJoinProof(h.joinKey, h.networkId, id1.nodeId, challenge),
      name: 'Node One',
      wireCompatLevel: 2,
      pluginVersion: '3.1.7',
    }, challenge, '127.0.0.1', () => false);
    assert.ok(conn1 !== null);
    assert.equal(conn1.state, 'authorized');
    assert.equal(h.conns.get(h.networkId)?.get(id1.nodeId), conn1);
    assert.equal(ws1.sent[0].type, 'welcome');
    assert.equal(ws1.sent[0].status, 'authorized');
    assert.equal(h.broadcasts.some((b) => b.msg.type === 'peer-joined' && b.msg.nodeId === id1.nodeId), true);

    // Pending without joinKeyProof
    const id2 = makeIdentity();
    const ws2 = makeFakeWs();
    const conn2 = await h.auth.handleAuth(ws2, {
      type: 'auth',
      networkId: h.networkId,
      nodeId: id2.nodeId,
      publicKeyHex: id2.publicKeyHex,
      timestamp: h.nowMs,
      signatureHex: signAuth(id2, h.networkId, challenge, h.nowMs),
      name: 'Pending Node',
      wireCompatLevel: 2,
    }, challenge, '127.0.0.1', () => false);
    assert.ok(conn2 !== null);
    assert.equal(conn2.state, 'hanging');
    assert.equal(h.hangingConns.get(connKey(h.networkId, id2.nodeId)), conn2);
    assert.equal(ws2.sent[0].type, 'welcome');
    assert.equal(ws2.sent[0].status, 'pending');
    assert.equal(h.conns.get(h.networkId)?.has(id2.nodeId), false);
  });

  test('promoteHangingConn promotes approved member and aborts when memberEpoch changes mid-flight', async () => {
    const id = makeIdentity();
    let releaseListMembers;
    let listMembersCalled = 0;
    const h = makeHarness({
      store: {
        async listMembers() {
          listMembersCalled += 1;
          if (listMembersCalled === 2) {
            await new Promise((resolve) => {
              releaseListMembers = resolve;
            });
          }
          return [{
            networkId: '0123456789abcdef',
            nodeId: id.nodeId,
            publicKeyHex: id.publicKeyHex,
            name: 'Pending Node',
            status: 'authorized',
            deviceRole: 'member',
          }];
        },
      },
    });
    const challenge = 'ef'.repeat(16);
    const ws = makeFakeWs();
    const hanging = await h.auth.handleAuth(ws, {
      type: 'auth',
      networkId: h.networkId,
      nodeId: id.nodeId,
      publicKeyHex: id.publicKeyHex,
      timestamp: h.nowMs,
      signatureHex: signAuth(id, h.networkId, challenge, h.nowMs),
      name: 'Pending Node',
      wireCompatLevel: 2,
    }, challenge, '127.0.0.1', () => false);
    assert.equal(hanging.state, 'hanging');

    // Promote cleanly
    await h.auth.promoteHangingConn({ networkId: h.networkId, nodeId: id.nodeId, action: 'approved' });
    assert.equal(hanging.state, 'authorized');
    assert.equal(h.conns.get(h.networkId)?.get(id.nodeId), hanging);
    assert.equal(h.hangingConns.size, 0);

    // Re-seed a hanging conn and invalidate via bumpMemberEpoch while listMembers is in flight
    const ws2 = makeFakeWs();
    const hanging2 = { ...hanging, ws: ws2, state: 'hanging' };
    h.hangingConns.set(connKey(h.networkId, id.nodeId), hanging2);
    const promotePromise = h.auth.promoteHangingConn({ networkId: h.networkId, nodeId: id.nodeId, action: 'approved' });
    h.auth.bumpMemberEpoch(h.networkId, id.nodeId);
    releaseListMembers();
    await promotePromise;
    assert.equal(hanging2.state, 'hanging');
    assert.equal(ws2.sent.length, 0);
  });

  test('onNetworkUpdated updates cached limits and active/hanging/paused conns, and onUserDisabled kills owner conns', async () => {
    const h = makeHarness();
    const id = makeIdentity();
    const challenge = '12'.repeat(16);
    const ws = makeFakeWs();
    const conn = await h.auth.handleAuth(ws, {
      type: 'auth',
      networkId: h.networkId,
      nodeId: id.nodeId,
      publicKeyHex: id.publicKeyHex,
      timestamp: h.nowMs,
      signatureHex: signAuth(id, h.networkId, challenge, h.nowMs),
      joinKeyProofHex: makeJoinProof(h.joinKey, h.networkId, id.nodeId, challenge),
      wireCompatLevel: 2,
    }, challenge, '127.0.0.1', () => false);

    h.auth.onNetworkUpdated(h.networkId, 12, 250);
    assert.equal(conn.maxPeers, 12);
    assert.equal(conn.peerDirectMaxRttMs, 250);
    assert.deepEqual(h.auth.getCachedNetworkLimits(h.networkId), { maxPeers: 12, peerDirectMaxRttMs: 250, seq: 1 });
    assert.equal(
      h.broadcasts.some((b) => b.msg.type === 'network-updated' && b.msg.maxPeers === 12 && b.msg.peerDirectMaxRttMs === 250),
      true,
    );

    h.auth.onUserDisabled(h.ownerId);
    assert.equal(h.killed.some((k) => k.nodeId === id.nodeId && k.reason === 'account disabled'), true);
    assert.deepEqual(h.quotaCleanups, [h.ownerId]);
    assert.ok(h.auth.getOwnerDisabledEpoch(h.ownerId) > 0);
  });
});
