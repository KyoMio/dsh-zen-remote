import assert from 'node:assert/strict';
import { generateKeyPairSync, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { rmSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import WebSocket from 'ws';
import { RelayAuthority } from '../dist/peer-hub/relay-authority.js';
import { egressTagForIp, startRelayEdge } from '../dist/peer-hub/relay-edge.js';
import { RelayTicketSigner } from '../dist/peer-hub/relay-ticket.js';
import { RelayUsageMeter } from '../dist/peer-hub/relay-usage-meter.js';
import { createGatewayApiServer } from '../dist/server.js';
import { SqliteStore } from '../dist/store/sqlite-store.js';
import { currentUtcYearMonth } from '../dist/store/types.js';
import { makeTmpDir, TENANT_HASH } from './helpers/fixtures.mjs';
import { createCleanupStack } from '../../test/helpers/cleanup.cjs';

const pluginLib = process.env.ZR_TEST_PLUGIN_LIB === undefined
  ? new URL('../../lib/', import.meta.url)
  : pathToFileURL(path.resolve(process.env.ZR_TEST_PLUGIN_LIB) + path.sep);
const { generatePeerIdentity, signRelayEdgeProof } = await import(new URL('peer/crypto.js', pluginLib).href);
const { egressTagForIp: peerEgressTagForIp, probeStunNatType } = await import(new URL('peer/punch.js', pluginLib).href);

async function setup(tOrCleanup, name) {
  const dir = makeTmpDir(`zr-${name}-`);
  const store = new SqliteStore();
  if (typeof tOrCleanup?.rmTempDir === 'function') {
    tOrCleanup.rmTempDir(dir);
    tOrCleanup.add(() => store.close());
  } else {
    tOrCleanup.after(async () => {
      await store.close();
      rmSync(dir, { recursive: true, force: true });
    });
  }
  const group = await store.createUserGroup({
    code: 'relay', name: 'Relay', maxNetworks: 1, maxPeersPerNetwork: 8, relayRateKbps: 128, monthlyRelayQuotaBytes: 1000,
  });
  const owner = await store.createUser({ email: 'relay@example.net', role: 'user', passwordHash: TENANT_HASH, groupId: group.id });
  const network = await store.createNetwork({ ownerId: owner.id, name: 'Relay', admissionMode: 'key', joinKeyEnc: 'opaque', maxPeers: 8 });
  return { dir, store, owner, network };
}

test('relay performs device-key authentication, forwards traffic and settles durable usage', { timeout: 8000 }, async (t) => {
  const cleanup = createCleanupStack(t);
  const { dir, store, owner, network } = await setup(cleanup, 'edge-forward');
  const dataRequested = Promise.withResolvers();
  const dataGranted = Promise.withResolvers();
  const reserve = store.reserveRelayLease.bind(store);
  store.reserveRelayLease = async (input) => {
    if (input.bytes > 0) {
      dataRequested.resolve();
      await dataGranted.promise;
    }
    return reserve(input);
  };
  const relayId = 'edge-a';
  const credential = randomBytes(32).toString('base64url');
  const signer = new RelayTicketSigner(generateKeyPairSync('ed25519').privateKey);
  const authority = new RelayAuthority(signer, [{ relayId, origin: 'http://127.0.0.1:9987', credential }], new Set([network.id]), () => {});
  let observe;
  const observation = new Promise((resolve) => { observe = resolve; });
  const server = createGatewayApiServer({ store, masterKey: randomBytes(32), relayAuthority: authority, onRelayNat: observe });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  cleanup.add(() => new Promise((resolve) => server.close(resolve)));
  const origin = `http://127.0.0.1:${server.address().port}`;
  const a = generatePeerIdentity();
  const b = generatePeerIdentity();
  const register = ({ nodeId, publicKeyHex }) => authority.register({ networkId: network.id, nodeId, publicKeyHex });
  const sender = register(a);
  const receiver = register(b);
  const edge = await startRelayEdge({
    relayId, authority: origin, credential, host: '127.0.0.1', port: 0, journalPath: path.join(dir, 'edge.sqlite'),
    stun: { primaryPort: 0, altPort: null },
  });
  const sockets = [];
  let edgeClosed = false;
  cleanup.add(async () => {
    for (const socket of sockets) socket.terminate();
    if (!edgeClosed) await edge.close();
  });
  async function dial(admission, identity, purpose) {
    const ticket = authority.issue(admission, relayId, purpose, 'in');
    assert.ok(ticket);
    const ws = new WebSocket(`ws://127.0.0.1:${edge.server.address().port}/edge/v1/ws`);
    sockets.push(ws);
    const [raw] = await once(ws, 'message');
    const challenge = JSON.parse(raw);
    const proof = signRelayEdgeProof(identity.publicKeyHex, identity.privateKeyHex, challenge.challengeHex, ticket);
    ws.send(JSON.stringify({ type: 'auth', ticket, proof }));
    return ws;
  }
  const rx = await dial(receiver, b, 'receive');
  const ready = JSON.parse((await once(rx, 'message'))[0]);
  assert.equal(ready.type, 'ready');
  const probe = await probeStunNatType({
    primaryHost: '127.0.0.1', primaryPort: ready.stun.primaryPort, networkId: network.id,
    identity: b, generation: ready.generation, timeoutMs: 200,
  });
  assert.match(probe.reflexiveEndpoint, /^127\.0\.0\.1:/);
  const report = await observation;
  assert.equal(report.generation, ready.generation);
  const stale = await fetch(`${origin}/api/v1/relay-control/${relayId}/stun`, {
    method: 'POST',
    headers: { authorization: `Bearer ${credential}`, 'content-type': 'application/json' },
    body: JSON.stringify({ ...report, generation: ready.generation + 1 }),
  });
  assert.equal(stale.status, 409);
  const tx = await dial(sender, a, 'send');
  assert.equal(JSON.parse((await once(tx, 'message'))[0]).type, 'ready');
  const frame = Buffer.alloc(64);
  frame.writeUInt16BE(0x5a52);
  frame[2] = 1;
  frame[3] = 3;
  frame.write(a.nodeId, 4, 'hex');
  frame.write(b.nodeId, 8, 'hex');
  const received = once(rx, 'message');
  tx.send(frame);
  try {
    await dataRequested.promise;
    dataGranted.resolve();
    const [data, binary] = await received;
    assert.equal(binary, true);
    assert.deepEqual(data, frame);
  } finally { dataGranted.resolve(); }
  const control = Buffer.from(frame);
  control[3] = 4;
  const receivedControl = once(rx, 'message');
  tx.send(control);
  assert.deepEqual((await receivedControl)[0], control);
  const closed = once(tx, 'close');
  authority.remove(sender);
  await edge.refresh();
  assert.equal((await closed)[0], 1008);
  await edge.close();
  edgeClosed = true;
  const totals = await store.getRelayLedgerTotals(owner.id, currentUtcYearMonth());
  assert.equal(totals.dataBytes, frame.length);
  assert.equal(totals.reservedBytes, 0);
  const direction = store.db.prepare(`SELECT SUM(inbound_bytes) AS inbound, SUM(outbound_bytes) AS outbound
    FROM relay_batch_directions WHERE owner_id = ?`).get(owner.id);
  assert.equal(totals.controlBytes, control.length);
  assert.equal(direction.inbound, frame.length + control.length);
  assert.equal(direction.outbound, 0);
});

test('usage journal replays a committed batch whose acknowledgement was lost', { timeout: 5000 }, async (t) => {
  const { dir, store, owner, network } = await setup(t, 'edge-journal');
  const file = path.join(dir, 'usage.sqlite');
  let loseAcknowledgement = true;
  const reports = [];
  const backend = {
    reserve: (input) => store.reserveRelayLease(input),
    settle: async (input) => {
      if (input.dataBytes > 0) reports.push(input);
      const result = await store.settleRelayBatch(input);
      if (loseAcknowledgement) throw new Error('acknowledgement lost');
      return result;
    },
  };
  const meter = new RelayUsageMeter(file, 'edge-a', backend);
  meter.prepareNetwork(network.id);
  await new Promise(setImmediate);
  const data = meter.reserveFrame(network.id, 125, true, 'in');
  const control = meter.reserveFrame(network.id, 44, false);
  assert.ok(data && control);
  data();
  control();
  await assert.rejects(meter.close(), { message: 'acknowledgement lost' });
  loseAcknowledgement = false;
  const recovered = new RelayUsageMeter(file, 'edge-a', backend);
  await recovered.close();
  assert.equal(reports.length, 2);
  assert.deepEqual(reports[0], reports[1]);
  assert.equal(reports[1].outboundBytes, 0);
  assert.equal(reports[1].inboundBytes, 125);
  assert.deepEqual(await store.getRelayLedgerTotals(owner.id, currentUtcYearMonth()), {
    dataBytes: 125, controlBytes: 44, reservedBytes: 0,
  });
});

test('edge ping exposes relay id and deterministic egress tag without leaking the raw IP', { timeout: 8000 }, async (t) => {
  const cleanup = createCleanupStack(t);
  const { dir, store, network } = await setup(cleanup, 'edge-ping');
  const relayId = 'edge-ping';
  const credential = randomBytes(32).toString('base64url');
  const signer = new RelayTicketSigner(generateKeyPairSync('ed25519').privateKey);
  const authority = new RelayAuthority(signer, [{ relayId, origin: 'http://127.0.0.1:9988', credential }], new Set([network.id]), () => {});
  const server = createGatewayApiServer({ store, masterKey: randomBytes(32), relayAuthority: authority, onRelayNat: () => {} });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  cleanup.add(() => new Promise((resolve) => server.close(resolve)));
  const origin = `http://127.0.0.1:${server.address().port}`;
  const edge = await startRelayEdge({
    relayId, authority: origin, credential, host: '127.0.0.1', port: 0, journalPath: path.join(dir, 'edge.sqlite'),
  });
  cleanup.add(() => edge.close());
  const pingUrl = `http://127.0.0.1:${edge.server.address().port}/edge/v1/ping`;
  const first = await fetch(pingUrl);
  const second = await fetch(pingUrl);
  assert.equal(first.status, 204);
  assert.equal(first.headers.get('cache-control'), 'no-store');
  assert.equal(first.headers.get('x-zr-relay-id'), relayId);
  const tag = first.headers.get('x-zr-egress-tag');
  assert.match(tag, /^[0-9a-f]{12}$/);
  assert.equal(second.headers.get('x-zr-egress-tag'), tag);
  assert.equal(tag, egressTagForIp('127.0.0.1'));
  assert.equal(tag, peerEgressTagForIp('127.0.0.1'));
  assert.ok(!tag.includes('127.0.0'));
  await edge.drain();
  const drained = await fetch(pingUrl);
  assert.equal(drained.status, 503);
  assert.equal(drained.headers.get('x-zr-relay-id'), null);
  assert.equal(drained.headers.get('x-zr-egress-tag'), null);
});

test('egressTagForIp buckets IPv4 /24 and IPv6 /48 identically in gateway and peer helpers', () => {
  for (const fn of [egressTagForIp, peerEgressTagForIp]) {
    assert.equal(fn('203.0.113.5'), fn('203.0.113.250'));
    assert.notEqual(fn('203.0.113.5'), fn('203.0.114.5'));
    assert.equal(fn('2001:db8:abcd::1'), fn('2001:db8:abcd:ffff::2'));
    assert.notEqual(fn('2001:db8:abcd::1'), fn('2001:db8:abce::1'));
    assert.equal(fn('::ffff:203.0.113.5'), fn('203.0.113.5'));
    assert.match(fn('203.0.113.5'), /^[0-9a-f]{12}$/);
    assert.equal(fn('not-an-ip'), null);
    assert.equal(fn(''), null);
    assert.equal(fn(null), null);
  }
});

test('relay-control stun accepts IPv6 reflexiveIp reports and still rejects invalid IPs', { timeout: 5000 }, async (t) => {
  const { store, network } = await setup(t, 'edge-stun-v6');
  const relayId = 'edge-v6';
  const credential = randomBytes(32).toString('base64url');
  const signer = new RelayTicketSigner(generateKeyPairSync('ed25519').privateKey);
  const authority = new RelayAuthority(
    signer,
    [{ relayId, origin: 'http://127.0.0.1:9989', credential }],
    new Set([network.id]),
    () => {},
  );
  const observations = [];
  const server = createGatewayApiServer({
    store,
    masterKey: randomBytes(32),
    relayAuthority: authority,
    onRelayNat: (record) => observations.push(record),
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    const origin = `http://127.0.0.1:${server.address().port}`;
    const headers = { authorization: `Bearer ${credential}`, 'content-type': 'application/json' };
    const post = (pathname, body) => fetch(`${origin}/api/v1/relay-control/${relayId}/${pathname}`, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
    });
    const heartbeat = await post('heartbeat', { draining: false, live: [] });
    assert.equal(heartbeat.status, 200, await heartbeat.text());

    const identity = generatePeerIdentity();
    const admission = authority.register({
      networkId: network.id,
      nodeId: identity.nodeId,
      publicKeyHex: identity.publicKeyHex,
    });
    assert.ok(admission);
    const ticket = authority.issue(admission, relayId, 'receive');
    assert.ok(ticket);
    const residenceResponse = await post('residence', { ticket });
    assert.equal(residenceResponse.status, 200);
    const { data: residence } = await residenceResponse.json();
    const report = {
      networkId: network.id,
      nodeId: identity.nodeId,
      generation: residence.generation,
      natType: 'cone',
      reflexiveIp: '2001:db8::1',
      reflexivePort: 50000,
      serverPortRole: 'primary',
    };
    const accepted = await post('stun', report);
    assert.equal(accepted.status, 200, await accepted.text());
    assert.deepEqual(observations, [report]);

    const rejected = await post('stun', { ...report, reflexiveIp: 'not-an-ip' });
    assert.equal(rejected.status, 400);

    // portDelta is meaningful only for a symmetric NAT and must stay in ±65534.
    const nonSymmetricStride = await post('stun', { ...report, natType: 'cone', portDelta: 2 });
    assert.equal(nonSymmetricStride.status, 400, 'non-symmetric natType must reject portDelta');
    const outOfRangeStride = await post('stun', { ...report, natType: 'symmetric', portDelta: 65_535 });
    assert.equal(outOfRangeStride.status, 400);
    const zeroStride = await post('stun', { ...report, natType: 'symmetric', portDelta: 0 });
    assert.equal(zeroStride.status, 400);

    const symmetric = await post('stun', { ...report, natType: 'symmetric', portDelta: -2 });
    assert.equal(symmetric.status, 200, await symmetric.text());
    assert.deepEqual(observations.at(-1), { ...report, natType: 'symmetric', portDelta: -2 });
    const symmetricNoStride = await post('stun', { ...report, natType: 'symmetric' });
    assert.equal(symmetricNoStride.status, 200, await symmetricNoStride.text());
    assert.equal('portDelta' in observations.at(-1), false, 'omitted stride stays omitted on the relay hop');
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

for (const scenario of [
  { name: 'fast', frameBytes: 16 * 1024, interval: 0, cap: Infinity },
  { name: 'slow', frameBytes: 1024, interval: 20, cap: Infinity },
  { name: 'quota exhausted', frameBytes: 16 * 1024, interval: 0, cap: 256 * 1024 },
]) {
  test(`relay lease prefetch: ${scenario.name}`, async () => {
    let now = 0;
    let remaining = scenario.cap;
    let requests = 0;
    let booked = 0;
    const meter = new RelayUsageMeter(':memory:', 'edge-a', {
      reserve: async (input) => {
        if (input.bytes > 0) requests++;
        const bytes = Math.min(input.bytes, remaining);
        if (input.bytes > 0 && bytes === 0) return null;
        remaining -= bytes;
        return { ...input, bytes, expiresAt: now + 30_000 };
      },
      settle: async (batch) => {
        booked += batch.dataBytes;
        return batch;
      },
    }, { now: () => now, reportEveryMs: 60_000 });
    try {
      meter.prepareNetwork('network');
      await new Promise(setImmediate);
      const frames = 512 * 1024 / scenario.frameBytes;
      let forwarded = 0;
      for (let i = 0; i < frames; i++) {
        const forward = meter.reserveFrame('network', scenario.frameBytes, true);
        if (forward !== null) {
          forward();
          forwarded += scenario.frameBytes;
        }
        await new Promise(setImmediate);
        now += scenario.interval;
      }
      assert.equal(forwarded, Math.min(512 * 1024, scenario.cap));
      if (Number.isFinite(scenario.cap)) {
        assert.equal(requests, 2);
        now += 250;
        assert.equal(meter.reserveFrame('network', scenario.frameBytes, true), null);
        await new Promise(setImmediate);
        assert.equal(requests, 3);
      }
      await meter.flush();
      assert.equal(booked, forwarded);
    } finally { await meter.close(); }
  });
}

test('relay-control heartbeat executes 1 SQL query for 50 active networks without touching monthly_relay_usage', { timeout: 10000 }, async (t) => {
  const { store, owner } = await setup(t, 'edge-hb-batch');
  const relayId = 'edge-batch';
  const credential = randomBytes(32).toString('base64url');
  const signer = new RelayTicketSigner(generateKeyPairSync('ed25519').privateKey);
  const proGroup = await store.createUserGroup({
    code: 'hb_pro',
    name: 'HB Pro',
    maxNetworks: 100,
    maxPeersPerNetwork: 8,
    relayRateKbps: 2048,
    monthlyRelayQuotaBytes: 1_000_000,
  });
  await store.updateUserByAdmin(owner.id, { groupId: proGroup.id });

  const activeNetIds = [];
  for (let i = 0; i < 50; i += 1) {
    const net = await store.createNetwork({
      ownerId: owner.id,
      name: `hb-net-${i}`,
      admissionMode: 'key',
      maxPeers: 4,
    });
    activeNetIds.push(net.id);
  }
  const missingNetId = 'deadbeef00000001';
  const authority = new RelayAuthority(
    signer,
    [{ relayId, origin: 'http://127.0.0.1:9988', credential }],
    new Set([...activeNetIds, missingNetId]),
    () => {},
  );
  const server = createGatewayApiServer({
    store,
    masterKey: randomBytes(32),
    relayAuthority: authority,
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    const origin = `http://127.0.0.1:${server.address().port}`;
    const postHeartbeat = () => fetch(`${origin}/api/v1/relay-control/${relayId}/heartbeat`, {
      method: 'POST',
      headers: { authorization: `Bearer ${credential}`, 'content-type': 'application/json' },
      body: JSON.stringify({ draining: false, live: [] }),
    });

    // Warm up server-level cached settings read so the spy measures only heartbeat route SQL
    assert.equal((await postHeartbeat()).status, 200);

    const executedSql = [];
    const origPrepare = store.db.prepare.bind(store.db);
    store.db.prepare = (sql) => {
      executedSql.push(sql);
      return origPrepare(sql);
    };
    try {
      // Empty members -> 0 SQL queries
      const emptyRes = await postHeartbeat();
      assert.equal(emptyRes.status, 200);
      const emptyBody = await emptyRes.json();
      assert.deepEqual(emptyBody.data.rates, {});
      assert.equal(executedSql.length, 0);

      // Register 50 real networks + 1 missing network
      for (const netId of [...activeNetIds, missingNetId]) {
        const identity = generatePeerIdentity();
        authority.register({ networkId: netId, nodeId: identity.nodeId, publicKeyHex: identity.publicKeyHex });
      }

      const batchRes = await postHeartbeat();
      assert.equal(batchRes.status, 200);
      const batchBody = await batchRes.json();
      assert.equal(executedSql.length, 1, `expected 1 SQL query for 50+1 networks, got ${executedSql.length}`);
      assert.equal(executedSql[0].includes('monthly_relay_usage'), false, 'heartbeat must not query monthly_relay_usage');
      const expectedRate = authority.rateShare(2048);
      for (const netId of activeNetIds) {
        assert.equal(batchBody.data.rates[netId], expectedRate);
      }
      assert.equal(batchBody.data.rates[missingNetId], 0, 'missing network must degrade to rate 0');
    } finally {
      store.db.prepare = origPrepare;
    }
  } finally {
    const closing = new Promise((resolve) => server.close(resolve));
    server.closeAllConnections?.();
    await closing;
  }
});

test('relay-control heartbeat isolates partial SQLite chunk failure and returns 503 on total batch failure across 501 networks', { timeout: 15000 }, async (t) => {
  const { store, owner } = await setup(t, 'edge-hb-partial');
  const relayId = 'edge-partial';
  const credential = randomBytes(32).toString('base64url');
  const signer = new RelayTicketSigner(generateKeyPairSync('ed25519').privateKey);
  const proGroup = await store.createUserGroup({
    code: 'hb_partial_pro',
    name: 'HB Partial Pro',
    maxNetworks: 100,
    maxPeersPerNetwork: 8,
    relayRateKbps: 2048,
    monthlyRelayQuotaBytes: 1_000_000,
  });
  const owners = [];
  for (let u = 0; u < 6; u += 1) {
    owners.push(await store.createUser({
      email: `hb-partial-${u}@local`,
      passwordHash: 'h',
      role: 'user',
      groupId: proGroup.id,
    }));
  }

  const netIds = [];
  for (let i = 0; i < 501; i += 1) {
    const netOwner = owners[Math.floor(i / 100)];
    const net = await store.createNetwork({
      ownerId: netOwner.id,
      name: `hb-pnet-${i}`,
      admissionMode: 'key',
      maxPeers: 4,
    });
    netIds.push(net.id);
  }
  const authority = new RelayAuthority(
    signer,
    [{ relayId, origin: 'http://127.0.0.1:9989', credential }],
    new Set(netIds),
    () => {},
  );
  for (const netId of netIds) {
    const identity = generatePeerIdentity();
    authority.register({ networkId: netId, nodeId: identity.nodeId, publicKeyHex: identity.publicKeyHex });
  }
  const server = createGatewayApiServer({
    store,
    masterKey: randomBytes(32),
    relayAuthority: authority,
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    const origin = `http://127.0.0.1:${server.address().port}`;
    const postHeartbeat = () => fetch(`${origin}/api/v1/relay-control/${relayId}/heartbeat`, {
      method: 'POST',
      headers: { authorization: `Bearer ${credential}`, 'content-type': 'application/json' },
      body: JSON.stringify({ draining: false, live: [] }),
    });
    const expectedRate = authority.rateShare(2048);
    assert.ok(expectedRate > 0);

    // Warm up settings cache
    assert.equal((await postHeartbeat()).status, 200);

    const origPrepare = store.db.prepare.bind(store.db);

    // Case 1: Chunk 2 permanent failure -> HTTP 200 preserving 500 healthy networks, isolating only net 501 to 0
    store.db.prepare = (sql) => {
      const stmt = origPrepare(sql);
      const origAll = stmt.all.bind(stmt);
      stmt.all = (...args) => {
        if (args.includes(netIds[500])) throw new Error('injected chunk 2 failure');
        return origAll(...args);
      };
      return stmt;
    };
    try {
      const partialRes = await postHeartbeat();
      assert.equal(partialRes.status, 200);
      const partialBody = await partialRes.json();
      for (let i = 0; i < 500; i += 1) {
        assert.equal(partialBody.data.rates[netIds[i]], expectedRate, `chunk 1 network ${i} must not be zeroed`);
      }
      assert.equal(partialBody.data.rates[netIds[500]], 0, 'failed chunk 2 network degrades to 0 in isolation');
    } finally {
      store.db.prepare = origPrepare;
    }

    // Case 2: Chunk 2 transient 1-time failure -> bounded retry recovers all 501 networks
    let failedOnce = false;
    store.db.prepare = (sql) => {
      const stmt = origPrepare(sql);
      const origAll = stmt.all.bind(stmt);
      stmt.all = (...args) => {
        if (args.includes(netIds[500]) && !failedOnce) {
          failedOnce = true;
          throw new Error('transient chunk 2 error');
        }
        return origAll(...args);
      };
      return stmt;
    };
    try {
      const recoveredRes = await postHeartbeat();
      assert.equal(recoveredRes.status, 200);
      const recoveredBody = await recoveredRes.json();
      assert.equal(failedOnce, true);
      for (const netId of netIds) {
        assert.equal(recoveredBody.data.rates[netId], expectedRate);
      }
    } finally {
      store.db.prepare = origPrepare;
    }

    // Case 3: Total batch failure (all chunks fail) -> HTTP 503 instead of HTTP 200 with all 501 rates zeroed
    store.db.prepare = () => {
      throw new Error('total sqlite outage');
    };
    try {
      const failedRes = await postHeartbeat();
      assert.equal(failedRes.status, 503, 'total batch failure must return 503 so relay-edge preserves last-known rates');
    } finally {
      store.db.prepare = origPrepare;
    }
  } finally {
    const closing = new Promise((resolve) => server.close(resolve));
    server.closeAllConnections?.();
    await closing;
  }
});
