import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import dgram from 'node:dgram';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';

import {
  getSmtpDeliveryStats,
  recordSmtpDelivery,
  SlidingWindowRateLimiter,
} from '../dist/http/auth.js';
import { RelayUsageMeter } from '../dist/peer-hub/relay-usage-meter.js';
import { UdpStunService } from '../dist/peer-hub/udp-stun.js';
import { SqliteStore } from '../dist/store/sqlite-store.js';

function makeStunBindingRequest(txId) {
  const buf = Buffer.alloc(20);
  buf.writeUInt16BE(0x0001, 0);
  buf.writeUInt16BE(0x0000, 2);
  buf.writeUInt32BE(0x2112a442, 4);
  txId.copy(buf, 8);
  return buf;
}

test('RelayUsageMeter survives transient write errors and trips broken only at threshold 5', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zr-meter-p0-'));
  const dbPath = path.join(dir, 'usage.sqlite3');
  const settled = [];
  const meter = new RelayUsageMeter(
    dbPath,
    'edge-1',
    {
      reserve: async (req) => ({ ...req, bytes: req.bytes, expiresAt: Date.now() + 30_000 }),
      settle: async (batch) => {
        settled.push(batch);
        return batch;
      },
    },
    { reportEveryMs: 60_000, checkpointEveryMs: 60_000 },
  );
  const observer = new DatabaseSync(dbPath);
  try {
    assert.equal(meter.isHealthy(), true);
    meter.prepareNetwork('net-1');
    await new Promise(setImmediate);

    observer.exec('ALTER TABLE pending_leases RENAME TO pending_leases_tmp');
    for (let i = 0; i < 4; i += 1) {
      const forward = meter.reserveFrame('net-1', 1024, true, 'out');
      assert.ok(forward !== null);
      // Hot-path commit must not write to SQLite synchronously (otherwise this would throw).
      forward();
      assert.throws(() => meter.flushDeltas(), /no such table/);
    }
    const midHealth = meter.getHealth();
    assert.equal(midHealth.healthy, true);
    assert.equal(midHealth.broken, false);
    assert.equal(midHealth.consecutiveFailures, 4);
    assert.ok(typeof midHealth.lastError === 'string' && midHealth.lastError.length > 0);

    observer.exec('ALTER TABLE pending_leases_tmp RENAME TO pending_leases');
    const recovered = meter.reserveFrame('net-1', 1024, true, 'out');
    assert.ok(recovered !== null);
    recovered();
    // Unflushed deltas from the 4 failed flushes plus the 5th frame are all persisted on recovery.
    meter.flushDeltas();
    const okHealth = meter.getHealth();
    assert.equal(okHealth.healthy, true);
    assert.equal(okHealth.consecutiveFailures, 0);
    assert.equal(okHealth.lastError, null);

    await meter.flush();
    assert.equal(settled.reduce((sum, b) => sum + b.dataBytes, 0), 5 * 1024);
    assert.equal(settled.reduce((sum, b) => sum + (b.outboundBytes ?? 0), 0), 5 * 1024);

    observer.exec('ALTER TABLE pending_leases RENAME TO pending_leases_tmp');
    for (let i = 0; i < 5; i += 1) {
      const forward = meter.reserveFrame('net-1', 1024, true, 'out');
      assert.ok(forward !== null);
      forward();
      assert.throws(() => meter.flushDeltas(), /no such table/);
    }
    assert.equal(meter.isHealthy(), false);
    assert.equal(meter.getHealth().broken, true);
    assert.equal(meter.reserveFrame('net-1', 1024, true, 'out'), null);

    observer.exec('ALTER TABLE pending_leases_tmp RENAME TO pending_leases');
  } finally {
    observer.close();
    await meter.close().catch(() => {});
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('RelayUsageMeter buffers per-frame commits in memory with zero per-frame SQLite writes', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zr-meter-batch-'));
  const dbPath = path.join(dir, 'usage.sqlite3');
  const settled = [];
  const meter = new RelayUsageMeter(
    dbPath,
    'edge-batch',
    {
      reserve: async (req) => ({ ...req, bytes: req.bytes, expiresAt: Date.now() + 30_000 }),
      settle: async (batch) => {
        settled.push(batch);
        return batch;
      },
    },
    { reportEveryMs: 60_000, checkpointEveryMs: 60_000 },
  );
  const observer = new DatabaseSync(dbPath);
  try {
    meter.prepareNetwork('net-batch');
    await new Promise(setImmediate);

    const t0 = performance.now();
    for (let i = 0; i < 150; i += 1) {
      const charge = meter.reserveFrame('net-batch', 1200, true, i % 2 === 0 ? 'out' : 'in');
      assert.ok(charge !== null);
      charge();
    }
    const elapsedMs = performance.now() - t0;
    // Before flushDeltas/flush, SQLite pending_leases should still have 0 consumed bytes.
    const rowBefore = observer.prepare('SELECT data_bytes, outbound_bytes, inbound_bytes FROM pending_leases WHERE network_id = ? AND requested > 0').get('net-batch');
    assert.equal(Number(rowBefore.data_bytes), 0);
    assert.ok(elapsedMs < 50, `150 buffered frames should complete well under 50ms (got ${elapsedMs.toFixed(2)}ms)`);

    await meter.flush();
    const totalData = settled.reduce((s, b) => s + b.dataBytes, 0);
    const totalOut = settled.reduce((s, b) => s + (b.outboundBytes ?? 0), 0);
    const totalIn = settled.reduce((s, b) => s + (b.inboundBytes ?? 0), 0);
    assert.equal(totalData, 150 * 1200);
    assert.equal(totalOut, 75 * 1200);
    assert.equal(totalIn, 75 * 1200);
  } finally {
    observer.close();
    await meter.close().catch(() => {});
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('SlidingWindowRateLimiter enforces maxKeys bound', () => {
  const limiter = new SlidingWindowRateLimiter(60_000, 5, 3);
  const now = 1_000_000;
  assert.equal(limiter.tryConsume('ip-1', now), true);
  assert.equal(limiter.tryConsume('ip-2', now), true);
  assert.equal(limiter.tryConsume('ip-3', now), true);
  assert.equal(limiter.tryConsume('ip-4', now), true);
  // Oldest key ('ip-1') was evicted to keep size <= maxKeys (3).
  assert.equal(limiter.tryConsume('ip-2', now), true);
  assert.equal(limiter.tryConsume('ip-3', now), true);
  assert.equal(limiter.tryConsume('ip-4', now), true);
});

test('SqliteStore.clearEmailOtp clears unconsumed rows so delivery failures do not lock cooldown', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zr-otp-p0-'));
  const store = new SqliteStore(path.join(dir, 'gateway.sqlite'));
  try {
    const email = 'retry@example.com';
    const nowMs = Date.now();
    await store.issueEmailOtp({
      email,
      purpose: 'reset_password',
      codeHash: 'hash-1',
      ttlMs: 300_000,
      cooldownMs: 60_000,
      nowMs,
    });
    await assert.rejects(
      () =>
        store.issueEmailOtp({
          email,
          purpose: 'reset_password',
          codeHash: 'hash-2',
          ttlMs: 300_000,
          cooldownMs: 60_000,
          nowMs: nowMs + 1000,
        }),
      { code: 'otp-cooldown' },
    );
    await store.clearEmailOtp(email, 'reset_password');
    const reissued = await store.issueEmailOtp({
      email,
      purpose: 'reset_password',
      codeHash: 'hash-3',
      ttlMs: 300_000,
      cooldownMs: 60_000,
      nowMs: nowMs + 2000,
    });
    assert.equal(reissued.email, email);
  } finally {
    await store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('UdpStunService rate-limits binary RFC 5389 STUN packets per source IP', async () => {
  let nowMs = 10_000;
  const service = new UdpStunService({
    host: '127.0.0.1',
    primaryPort: 0,
    now: () => nowMs,
  });
  const ports = await service.bind();
  const client = dgram.createSocket('udp4');
  let replies = 0;
  client.on('message', () => {
    replies += 1;
  });
  try {
    await new Promise((resolve) => client.bind(0, '127.0.0.1', resolve));
    const txId = crypto.randomBytes(12);
    const req = makeStunBindingRequest(txId);
    for (let i = 0; i < 40; i += 1) {
      await new Promise((resolve, reject) =>
        client.send(req, ports.primaryPort, '127.0.0.1', (err) => (err ? reject(err) : resolve())),
      );
      await new Promise((resolve) => setTimeout(resolve, 4));
    }
    await new Promise((resolve) => setTimeout(resolve, 60));
    assert.equal(replies, 30);

    nowMs += 11_000;
    await new Promise((resolve, reject) =>
      client.send(req, ports.primaryPort, '127.0.0.1', (err) => (err ? reject(err) : resolve())),
    );
    await new Promise((resolve) => setTimeout(resolve, 40));
    assert.equal(replies, 31);
  } finally {
    client.close();
    await service.close();
  }
});

test('recordSmtpDelivery tracks failure streaks and resets on recovery', () => {
  recordSmtpDelivery(true);
  recordSmtpDelivery(false, 'ECONNREFUSED');
  recordSmtpDelivery(false, 'ETIMEDOUT');
  const failing = getSmtpDeliveryStats();
  assert.equal(failing.consecutiveFailures, 2);
  assert.equal(failing.lastError, 'ETIMEDOUT');
  assert.ok(failing.totalFailures >= 2);
  recordSmtpDelivery(true);
  const recovered = getSmtpDeliveryStats();
  assert.equal(recovered.consecutiveFailures, 0);
  assert.equal(recovered.lastError, null);
});
