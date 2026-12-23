import { describe, test } from 'node:test';
import assert from 'node:assert/strict';

import { HubNatTopologyManager } from '../dist/peer-hub/hub-nat-topology.js';

function makeFakeWs() {
  const sent = [];
  return {
    OPEN: 1,
    CLOSED: 3,
    readyState: 1,
    sent,
    send(payload) {
      sent.push(typeof payload === 'string' ? JSON.parse(payload) : payload);
    },
  };
}

function makeConn(networkId, nodeId, name, publicKeyHex) {
  return {
    ws: makeFakeWs(),
    networkId,
    ownerId: 'owner-1',
    nodeId,
    publicKeyHex,
    name,
    state: 'authorized',
    deviceRole: 'member',
    lanEndpoints: [`192.168.1.${nodeId.slice(0, 1)}:5000`],
    reflexive: null,
    natType: 'unknown',
    portDelta: null,
    maxPeers: 8,
    peerDirectMaxRttMs: 120,
    connSeq: 1,
    stunAdmission: Symbol(),
    pluginVersion: '3.1.7',
    recommendedGatewayVersion: null,
    pathReports: new Map(),
    pongTimer: null,
    pingTimer: null,
  };
}

function makeHarness(overrides = {}) {
  const networkId = '0123456789abcdef';
  const peerA = makeConn(networkId, 'aaaa1111', 'Peer A', 'a'.repeat(64));
  const peerB = makeConn(networkId, 'bbbb2222', 'Peer B', 'b'.repeat(64));
  const netConns = new Map([[peerA.nodeId, peerA], [peerB.nodeId, peerB]]);
  const allNetworks = new Map([[networkId, netConns]]);
  const hanging = new Map();
  const paused = new Map();
  let forceRelay = false;

  const members = [
    {
      networkId,
      nodeId: peerA.nodeId,
      publicKeyHex: peerA.publicKeyHex,
      name: 'Peer A',
      status: 'authorized',
      deviceRole: 'owner',
      natType: 'unknown',
      lastIp: null,
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
    },
    {
      networkId,
      nodeId: peerB.nodeId,
      publicKeyHex: peerB.publicKeyHex,
      name: 'Peer B',
      status: 'authorized',
      deviceRole: 'member',
      natType: 'unknown',
      lastIp: null,
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
    },
  ];

  const store = {
    async getNetwork(id) {
      return id === networkId ? { id: networkId, ownerId: 'owner-1', maxPeers: 8, peerDirectMaxRttMs: 120 } : null;
    },
    async listMembers(id) {
      return id === networkId ? members : [];
    },
    async updateMemberProfile() {},
    ...overrides.store,
  };

  const mgr = new HubNatTopologyManager({
    store,
    limiter: {
      removeNode: () => {},
      snapshotNetworkRates: () => ({ byNodeKbps: new Map(), byPairKbps: new Map(), totalKbps: 42 }),
      snapshotAllNetworkRates: () => new Map([[networkId, 42]]),
    },
    relayAuthority: undefined,
    isClosed: () => false,
    getForceRelay: () => forceRelay,
    setForceRelay: (next) => {
      if (forceRelay === next) return false;
      forceRelay = next;
      return true;
    },
    getStunPorts: () => ({ primaryPort: 3478, altPort: 3479 }),
    getCachedNetworkLimits: () => ({ maxPeers: 8, peerDirectMaxRttMs: 120 }),
    getAuthorizedConn: (netId, nodeId) => allNetworks.get(netId)?.get(nodeId),
    getNetworkConns: (netId) => allNetworks.get(netId),
    getAllNetworks: () => allNetworks,
    getHangingConn: (key) => hanging.get(key),
    getPausedConn: (key) => paused.get(key),
    bumpMemberEpoch: () => {},
    finishReconnectGrace: () => {},
    promoteHangingConn: async () => {},
    promoteHeldPausedConn: async () => false,
    demoteToPaused: () => {},
    killConn: () => {},
    broadcast: () => {},
    networkLiveRelayKbps: () => 42,
    ...overrides.deps,
  });

  return {
    mgr,
    networkId,
    peerA,
    peerB,
    setForceRelay: (v) => { forceRelay = v; },
  };
}

describe('HubNatTopologyManager', () => {
  test('applyNatObservation updates reflexive/natType/portDelta, broadcasts coordinates, and refuses unknown downgrade', () => {
    const h = makeHarness();

    h.mgr.applyNatObservation({
      networkId: h.networkId,
      nodeId: h.peerA.nodeId,
      reflexiveIp: '203.0.113.10',
      reflexivePort: 40000,
      natType: 'symmetric',
      portDelta: 2,
    });

    assert.deepEqual(h.peerA.reflexive, { ip: '203.0.113.10', port: 40000 });
    assert.equal(h.peerA.natType, 'symmetric');
    assert.equal(h.peerA.portDelta, 2);
    assert.equal(h.peerB.ws.sent.length, 1);
    assert.equal(h.peerB.ws.sent[0].type, 'punch-coordinate');
    assert.equal(h.peerB.ws.sent[0].portDelta, 2);
    assert.equal(h.peerA.ws.sent.length, 1);

    // Unpaired primary-only unknown observation for the same endpoint must NOT downgrade or rebroadcast
    h.mgr.applyNatObservation({
      networkId: h.networkId,
      nodeId: h.peerA.nodeId,
      reflexiveIp: '203.0.113.10',
      reflexivePort: 40000,
      natType: 'unknown',
    });
    assert.equal(h.peerA.natType, 'symmetric');
    assert.equal(h.peerA.portDelta, 2);
    assert.equal(h.peerB.ws.sent.length, 1);

    // Out-of-bounds portDelta (> 65534) is coerced to null
    h.mgr.applyNatObservation({
      networkId: h.networkId,
      nodeId: h.peerA.nodeId,
      reflexiveIp: '203.0.113.10',
      reflexivePort: 40001,
      natType: 'symmetric',
      portDelta: 70000,
    });
    assert.equal(h.peerA.portDelta, null);
    assert.equal(h.peerB.ws.sent.length, 2);
  });

  test('forceRelay suppresses NAT observations and STUN probe admission', () => {
    const h = makeHarness();

    assert.equal(
      h.mgr.admitStunProbe(h.networkId, h.peerA.nodeId, h.peerA.publicKeyHex),
      h.peerA.stunAdmission,
    );

    h.setForceRelay(true);
    assert.equal(h.mgr.admitStunProbe(h.networkId, h.peerA.nodeId, h.peerA.publicKeyHex), null);

    h.mgr.applyNatObservation({
      networkId: h.networkId,
      nodeId: h.peerA.nodeId,
      reflexiveIp: '203.0.113.20',
      reflexivePort: 50000,
      natType: 'cone',
    });
    assert.equal(h.peerA.reflexive, null);
    assert.equal(h.peerA.natType, 'unknown');
    assert.equal(h.peerB.ws.sent.length, 0);
  });

  test('handlePathReport replaces snapshot, filters invalid/self/offline entries, and renderTopology publishes links', async () => {
    const h = makeHarness();

    h.mgr.handlePathReport(h.peerA, {
      type: 'path-report',
      peers: [
        { peerNodeId: h.peerA.nodeId, path: 'p2p', rttMs: 5 }, // self -> ignored
        { peerNodeId: 'deadbeef', path: 'p2p', rttMs: 5 }, // offline -> ignored
        { peerNodeId: h.peerB.nodeId, path: 'bogus', rttMs: 5 }, // invalid path -> ignored
        { peerNodeId: h.peerB.nodeId, path: 'p2p', rttMs: 18 },
      ],
    });
    assert.equal(h.peerA.pathReports.size, 1);
    assert.deepEqual(h.peerA.pathReports.get(h.peerB.nodeId), { path: 'p2p', rttMs: 18 });

    const snap = await h.mgr.renderTopology(h.networkId);
    assert.ok(snap !== null);
    assert.equal(snap.members.length, 2);
    assert.equal(snap.summary.totalLiveRelayKbps, 42);
    assert.equal(snap.links.length, 1);
    assert.equal(snap.links[0].path, 'p2p');
    assert.equal(snap.links[0].rttMs, 18);

    // Subscriber receives published snapshot
    const received = [];
    const unsubscribe = h.mgr.subscribe(h.networkId, (s) => received.push(s));
    await h.mgr.publishTopology(h.networkId);
    assert.equal(received.length, 1);
    assert.equal(received[0].network.id, h.networkId);
    unsubscribe();
  });
});
