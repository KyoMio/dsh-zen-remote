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
    { reportEveryMs: 60_000, deltaFlushMs: 60_000 },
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
    meter.flushDeltas();
    const okHealth = meter.getHealth();
    assert.equal(okHealth.healthy, true);
    assert.equal(okHealth.consecutiveFailures, 0);
    assert.equal(okHealth.lastError, null);

    // All 5 frames (4 retained across rollback + 1 after recovery) must be persisted.
    await meter.flush();
    const totalDataBytes = settled.reduce((sum, batch) => sum + batch.dataBytes, 0);
    const totalOutboundBytes = settled.reduce((sum, batch) => sum + (batch.outboundBytes ?? 0), 0);
    assert.equal(totalDataBytes, 5 * 1024);
    assert.equal(totalOutboundBytes, 5 * 1024);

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

test('RelayUsageMeter buffers per-frame deltas without hot-path SQLite writes and reuses cached statement', async () => {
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
    { reportEveryMs: 60_000, deltaFlushMs: 60_000 },
  );
  const observer = new DatabaseSync(dbPath);
  const origPrepare = DatabaseSync.prototype.prepare;
  const origExec = DatabaseSync.prototype.exec;
  try {
    meter.prepareNetwork('net-batch');
    await new Promise(setImmediate);

    let prepareCalls = 0;
    let execCalls = 0;
    DatabaseSync.prototype.prepare = function (...args) {
      prepareCalls += 1;
      return origPrepare.apply(this, args);
    };
    DatabaseSync.prototype.exec = function (...args) {
      execCalls += 1;
      return origExec.apply(this, args);
    };
    try {
      for (let i = 0; i < 20; i += 1) {
        const outCharge = meter.reserveFrame('net-batch', 1200, true, 'out');
        const inCharge = meter.reserveFrame('net-batch', 800, true, 'in');
        const ctrlCharge = meter.reserveFrame('net-batch', 64, false, 'out');
        assert.ok(outCharge && inCharge && ctrlCharge);
        outCharge();
        inCharge();
        ctrlCharge();
      }
      assert.equal(prepareCalls, 0, 'reserveFrame commit must not call DatabaseSync.prepare on the hot path');
      assert.equal(execCalls, 0, 'reserveFrame commit must not call DatabaseSync.exec on the hot path');
    } finally {
      DatabaseSync.prototype.prepare = origPrepare;
      DatabaseSync.prototype.exec = origExec;
    }

    const beforeFlush = observer.prepare(
      'SELECT COALESCE(SUM(data_bytes), 0) AS data_bytes, COALESCE(SUM(control_bytes), 0) AS control_bytes FROM pending_leases',
    ).get();
    assert.equal(Number(beforeFlush.data_bytes), 0);
    assert.equal(Number(beforeFlush.control_bytes), 0);

    // Flushing deltas must reuse the cached prepared statement without re-preparing.
    let flushPrepareCalls = 0;
    DatabaseSync.prototype.prepare = function (...args) {
      flushPrepareCalls += 1;
      return origPrepare.apply(this, args);
    };
    try {
      meter.flushDeltas();
      assert.equal(flushPrepareCalls, 0, 'flushDeltas must reuse cached prepared UPDATE statement');
    } finally {
      DatabaseSync.prototype.prepare = origPrepare;
    }

    const afterFlush = observer.prepare(
      `SELECT COALESCE(SUM(consumed), 0) AS consumed,
              COALESCE(SUM(data_bytes), 0) AS data_bytes,
              COALESCE(SUM(control_bytes), 0) AS control_bytes,
              COALESCE(SUM(outbound_bytes), 0) AS outbound_bytes,
              COALESCE(SUM(inbound_bytes), 0) AS inbound_bytes
         FROM pending_leases`,
    ).get();
    assert.equal(Number(afterFlush.consumed), 20 * (1200 + 800));
    assert.equal(Number(afterFlush.data_bytes), 20 * (1200 + 800));
    assert.equal(Number(afterFlush.control_bytes), 20 * 64);
    assert.equal(Number(afterFlush.outbound_bytes), 20 * (1200 + 64));
    assert.equal(Number(afterFlush.inbound_bytes), 20 * 800);

    await meter.flush();
    assert.equal(settled.reduce((sum, b) => sum + b.dataBytes, 0), 20 * (1200 + 800));
    assert.equal(settled.reduce((sum, b) => sum + b.controlBytes, 0), 20 * 64);
    assert.equal(settled.reduce((sum, b) => sum + (b.outboundBytes ?? 0), 0), 20 * (1200 + 64));
    assert.equal(settled.reduce((sum, b) => sum + (b.inboundBytes ?? 0), 0), 20 * 800);
  } finally {
    DatabaseSync.prototype.prepare = origPrepare;
    DatabaseSync.prototype.exec = origExec;
    observer.close();
    await meter.close().catch(() => {});
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('RelayUsageMeter circuit breaker catches BEGIN IMMEDIATE failures during flushDeltas', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zr-meter-begin-'));
  const dbPath = path.join(dir, 'usage.sqlite3');
  const meter = new RelayUsageMeter(
    dbPath,
    'edge-begin',
    {
      reserve: async (req) => ({ ...req, bytes: req.bytes, expiresAt: Date.now() + 30_000 }),
      settle: async (batch) => batch,
    },
    { reportEveryMs: 60_000, deltaFlushMs: 60_000 },
  );
  const origExec = DatabaseSync.prototype.exec;
  try {
    meter.prepareNetwork('net-begin');
    await new Promise(setImmediate);

    const charge = meter.reserveFrame('net-begin', 512, true, 'out');
    assert.ok(charge !== null);
    charge();

    DatabaseSync.prototype.exec = function (sql, ...rest) {
      if (sql === 'BEGIN IMMEDIATE') {
        throw new Error('database is locked');
      }
      return origExec.call(this, sql, ...rest);
    };
    try {
      for (let i = 1; i <= 5; i += 1) {
        assert.throws(() => meter.flushDeltas(), /database is locked/);
        assert.equal(meter.getHealth().consecutiveFailures, i);
      }
    } finally {
      DatabaseSync.prototype.exec = origExec;
    }

    assert.equal(meter.isHealthy(), false);
    assert.equal(meter.getHealth().broken, true);
    assert.equal(meter.getHealth().lastError, 'database is locked');
    assert.equal(meter.reserveFrame('net-begin', 512, true, 'out'), null);
  } finally {
    DatabaseSync.prototype.exec = origExec;
    await meter.close().catch(() => {});
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('RelayUsageMeter flushes buffered deltas automatically on checkpoint interval', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zr-meter-timer-'));
  const dbPath = path.join(dir, 'usage.sqlite3');
  const meter = new RelayUsageMeter(
    dbPath,
    'edge-timer',
    {
      reserve: async (req) => ({ ...req, bytes: req.bytes, expiresAt: Date.now() + 30_000 }),
      settle: async (batch) => batch,
    },
    { reportEveryMs: 60_000, deltaFlushMs: 120 },
  );
  const observer = new DatabaseSync(dbPath);
  try {
    meter.prepareNetwork('net-timer');
    await new Promise(setImmediate);

    const charge = meter.reserveFrame('net-timer', 2048, true, 'in');
    assert.ok(charge !== null);
    charge();

    await new Promise((resolve) => setTimeout(resolve, 260));
    const persisted = observer.prepare(
      'SELECT COALESCE(SUM(data_bytes), 0) AS data_bytes, COALESCE(SUM(inbound_bytes), 0) AS inbound_bytes FROM pending_leases',
    ).get();
    assert.equal(Number(persisted.data_bytes), 2048);
    assert.equal(Number(persisted.inbound_bytes), 2048);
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
