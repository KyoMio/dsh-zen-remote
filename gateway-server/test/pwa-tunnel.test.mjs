import { after, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash, createHmac, generateKeyPairSync, sign } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import { createRequire, Module } from 'node:module';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Duplex } from 'node:stream';
import { fileURLToPath } from 'node:url';

import ts from 'typescript';
import WebSocket, { WebSocketServer } from 'ws';

import { MAX_ICE_SERVERS_JSON_BYTES, resolveGatewayConfig } from '../dist/config.js';
import { startGateway } from '../dist/main.js';
import { loadOrCreateMasterKey, deriveMasterKeyFromSecret, hashPassword } from '../dist/master-key.js';
import { createCachedGatewayStore, createGatewayApiServer } from '../dist/server.js';
import { PgStore } from '../dist/store/pg-store.js';
import { SqliteStore } from '../dist/store/sqlite-store.js';
import { StoreError } from '../dist/store/types.js';
import { ConsoleClient } from '../dist/web/store/console-store.js';
import {
  deriveHostedRouteId,
  evaluatePwaTunnelState,
  extractWildcardBasesFromSan,
  getHostedPwaTutorialUrl,
  normalizeBaseDomain,
  resolveActiveDeviceSubdomain,
  resolveDevicePwaAddress,
  sanCoversHost,
  validateDeviceSubdomain,
} from '../dist/pwa-tunnel/domain.js';
import {
  HOSTED_CREDIT_THRESHOLD_RATIO,
  HOSTED_DEFAULT_WINDOW_BYTES,
  HOSTED_MAX_PAYLOAD_BYTES,
  HostedFrameType,
  decodeHostedFrame,
  encodeHostedFrame,
  encodeOpenPayload,
  isHostedFrameBuffer,
  parseOpenPayload,
} from '../dist/pwa-tunnel/protocol.js';
import {
  computePwaTunnelState,
  mergeHostedIceServers,
  resolveIncomingPwaTarget,
} from '../dist/pwa-tunnel/routes.js';
import {
  SelfHostedPwaTunnel,
  isCrossOriginTunnelRequest,
  renderTunnelErrorHtml,
  sanitizeTunnelRequestHeaders,
} from '../dist/pwa-tunnel/tunnel-proxy.js';
import { PROBE_HEADER, PROBE_PATH, WildcardProbeRegistry, verifyWildcardDomain } from '../dist/pwa-tunnel/probe.js';
import { PwaGrantStore } from '../dist/pwa-tunnel/grants.js';
import { qrMatrix, qrPngDataUrl } from '../dist/web/qr-svg.js';
import { LOCALES } from '../dist/web/i18n/locales.js';
import { makeTmpDir, waitFor } from './helpers/fixtures.mjs';

const TMP_ROOT = makeTmpDir('zr-pwa-tunnel-test-');
after(() => {
  fs.rmSync(TMP_ROOT, { recursive: true, force: true });
});

function generateSanCert({ cn, san }) {
  const dir = fs.mkdtempSync(path.join(TMP_ROOT, 'cert-'));
  const confPath = path.join(dir, 'ext.cnf');
  const keyPath = path.join(dir, 'privkey.pem');
  const certPath = path.join(dir, 'fullchain.pem');
  fs.writeFileSync(
    confPath,
    `[req]\ndistinguished_name=dn\nx509_extensions=v3\nprompt=no\n[dn]\nCN=${cn}\n[v3]\nsubjectAltName=${san}\n`,
  );
  execFileSync(
    'openssl',
    [
      'req',
      '-x509',
      '-newkey',
      'rsa:2048',
      '-nodes',
      '-days',
      '30',
      '-keyout',
      keyPath,
      '-out',
      certPath,
      '-config',
      confPath,
      '-extensions',
      'v3',
    ],
    { stdio: 'ignore' },
  );
  return {
    certPem: fs.readFileSync(certPath, 'utf8'),
    keyPem: fs.readFileSync(keyPath, 'utf8'),
  };
}

function generatePeerIdentity() {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const spki = publicKey.export({ type: 'spki', format: 'der' });
  const rawPub = spki.subarray(spki.length - 32);
  const publicKeyHex = rawPub.toString('hex');
  const nodeId = createHash('sha256').update(rawPub).digest('hex').slice(0, 8);
  return {
    nodeId,
    publicKeyHex,
    signChallenge: (networkId, challengeHex, timestamp) =>
      sign(null, Buffer.from(`zr-gw-auth-v1|${networkId}|${nodeId}|${challengeHex}|${timestamp}`, 'utf8'), privateKey).toString('hex'),
    signHostedAuth: (networkId, method, pathname, timestamp) =>
      sign(
        null,
        Buffer.from(`zr-hosted-auth-v1|${networkId}|${nodeId}|${method.toUpperCase()}|${pathname}|${timestamp}`, 'utf8'),
        privateKey,
      ).toString('hex'),
  };
}

async function apiJson(base, method, urlPath, { body, cookie, headers = {}, rejectUnauthorized = true } = {}) {
  const url = new URL(base + urlPath);
  const isHttps = url.protocol === 'https:';
  const payload = body !== undefined ? JSON.stringify(body) : undefined;
  const reqHeaders = { ...headers };
  if (cookie !== undefined) reqHeaders.cookie = cookie;
  if (payload !== undefined) {
    reqHeaders['content-type'] = 'application/json';
    reqHeaders['content-length'] = String(Buffer.byteLength(payload));
    if (!reqHeaders.origin) reqHeaders.origin = base;
  }

  return new Promise((resolve, reject) => {
    let settled = false;
    const finishResolve = (val) => {
      if (settled) return;
      settled = true;
      resolve(val);
    };
    const finishReject = (err) => {
      if (settled) return;
      settled = true;
      reject(err);
    };
    const req = (isHttps ? https : http).request(
      {
        hostname: url.hostname,
        port: Number(url.port) || (isHttps ? 443 : 80),
        path: url.pathname + url.search,
        method,
        headers: reqHeaders,
        rejectUnauthorized,
        agent: false,
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('error', finishReject);
        res.on('close', () => {
          if (!res.complete) {
            finishReject(new Error(`incomplete response on ${method} ${urlPath}`));
          }
        });
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          const setCookie = res.headers['set-cookie']?.[0];
          const cookieVal = setCookie ? setCookie.split(';', 1)[0] : undefined;
          let json = null;
          try {
            json = text.length > 0 ? JSON.parse(text) : null;
          } catch {
            json = null;
          }
          finishResolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            text,
            json,
            cookie: cookieVal,
          });
        });
      },
    );
    req.setTimeout(5000, () => {
      req.destroy(new Error(`apiJson request timeout: ${method} ${urlPath}`));
    });
    req.on('error', finishReject);
    if (payload !== undefined) req.write(payload);
    req.end();
  });
}

function connectWs(url, options = {}) {
  const { rawMessages = false, ...wsOptions } = options;
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url, wsOptions);
    const jsonQueue = [];
    const jsonWaiters = [];
    const binaryHandlers = [];

    ws.on('message', (data, isBinary) => {
      if (isBinary) {
        const buf = Buffer.isBuffer(data) ? data : Buffer.from(data);
        for (const handler of binaryHandlers) handler(buf);
        return;
      }
      if (rawMessages) {
        const text = Buffer.from(data).toString('utf8');
        const waiter = jsonWaiters.shift();
        if (waiter !== undefined) waiter(text);
        else jsonQueue.push(text);
        return;
      }
      const parsed = JSON.parse(Buffer.from(data).toString('utf8'));
      const waiter = jsonWaiters.shift();
      if (waiter !== undefined) waiter(parsed);
      else jsonQueue.push(parsed);
    });

    ws.once('open', () => {
      resolve({
        ws,
        nextJson: (timeoutMs = 5000) => {
          const timeoutErr = new Error('timeout waiting for WS JSON message');
          return new Promise((res, rej) => {
            if (jsonQueue.length > 0) {
              res(jsonQueue.shift());
              return;
            }
            const timer = setTimeout(() => {
              const idx = jsonWaiters.indexOf(onMsg);
              if (idx !== -1) jsonWaiters.splice(idx, 1);
              rej(timeoutErr);
            }, timeoutMs);
            const onMsg = (msg) => {
              clearTimeout(timer);
              res(msg);
            };
            jsonWaiters.push(onMsg);
          });
        },
        onBinary: (fn) => {
          binaryHandlers.push(fn);
        },
        close: () =>
          new Promise((res) => {
            if (ws.readyState === ws.CLOSED) {
              res();
              return;
            }
            ws.once('close', () => res());
            ws.close();
          }),
      });
    });
    ws.once('error', reject);
  });
}

describe('PWA Tunnel Domain & State Machine', () => {
  test('normalizeBaseDomain, extractWildcardBasesFromSan, sanCoversHost, deriveHostedRouteId', () => {
    assert.equal(normalizeBaseDomain('  *.ZR.Example.COM '), 'zr.example.com');
    assert.equal(normalizeBaseDomain('example.com'), 'example.com');
    assert.equal(normalizeBaseDomain('localhost'), null);
    assert.equal(normalizeBaseDomain('127.0.0.1'), null);
    assert.equal(normalizeBaseDomain('https://example.com'), null);
    assert.equal(normalizeBaseDomain('example.com:8443'), null);
    assert.equal(normalizeBaseDomain('example.com/path'), null);
    assert.equal(normalizeBaseDomain(`${'a'.repeat(185)}.com`), null);

    const bases = extractWildcardBasesFromSan([
      'zr.example.com',
      '*.ZR.Example.com',
      'DNS:*.alt.example.org',
      '*.alt.example.org',
      '*.localhost',
    ]);
    assert.deepEqual(bases, ['zr.example.com', 'alt.example.org']);

    assert.equal(sanCoversHost(['*.zr.example.com'], 'a.zr.example.com'), true);
    assert.equal(sanCoversHost(['*.zr.example.com'], 'a.b.zr.example.com'), false);
    assert.equal(sanCoversHost(['*.zr.example.com'], 'zr.example.com'), false);
    assert.equal(sanCoversHost(['zr.example.com', '*.zr.example.com'], 'zr.example.com'), true);

    const id1 = deriveHostedRouteId('NET_AABB', 'Node1122');
    const id2 = deriveHostedRouteId('net_aabb', 'node1122');
    assert.equal(id1, id2);
    assert.match(id1, /^[a-f0-9]{16}$/);
  });

  test('validateDeviceSubdomain & resolveDevicePwaAddress', () => {
    assert.deepEqual(validateDeviceSubdomain(null, { baseDomain: 'zr.example.com', consoleHost: 'zr.example.com' }), {
      ok: true,
      value: null,
    });
    assert.deepEqual(validateDeviceSubdomain('   ', { baseDomain: 'zr.example.com', consoleHost: 'zr.example.com' }), {
      ok: true,
      value: null,
    });
    assert.deepEqual(validateDeviceSubdomain('Mac-Studio1', { baseDomain: 'zr.example.com', consoleHost: 'zr.example.com' }), {
      ok: true,
      value: 'mac-studio1',
    });
    assert.equal(validateDeviceSubdomain('-bad', { baseDomain: 'zr.example.com', consoleHost: 'zr.example.com' }).code, 'INVALID_SUBDOMAIN');
    assert.equal(validateDeviceSubdomain('d-abcd', { baseDomain: 'zr.example.com', consoleHost: 'zr.example.com' }).code, 'SUBDOMAIN_RESERVED');
    assert.equal(validateDeviceSubdomain('zr-probe-123', { baseDomain: 'zr.example.com', consoleHost: 'zr.example.com' }).code, 'SUBDOMAIN_RESERVED');
    assert.equal(validateDeviceSubdomain('gw', { baseDomain: 'example.com', consoleHost: 'gw.example.com' }).code, 'SUBDOMAIN_RESERVED');
    assert.equal(validateDeviceSubdomain('desk', { baseDomain: 'lab.example', consoleHost: null }).code, 'SUBDOMAIN_RESERVED');
    assert.deepEqual(validateDeviceSubdomain(null, { baseDomain: 'lab.example', consoleHost: null }), { ok: true, value: null });
    assert.deepEqual(validateDeviceSubdomain('', { baseDomain: 'lab.example', consoleHost: null }), { ok: true, value: null });

    const autoAddr = resolveDevicePwaAddress({
      networkId: '0123456789abcdef',
      nodeId: 'aabbccdd',
      pwaSubdomain: null,
      baseDomain: 'zr.example.com',
      consoleHost: 'zr.example.com',
      publicPort: 443,
    });
    assert.equal(autoAddr.isCustom, false);
    assert.equal(autoAddr.label, `d-${autoAddr.routeId}`);
    assert.equal(autoAddr.fqdn, `d-${autoAddr.routeId}.zr.example.com`);
    assert.equal(autoAddr.publicUrl, `https://d-${autoAddr.routeId}.zr.example.com`);

    const customPortAddr = resolveDevicePwaAddress({
      networkId: '0123456789abcdef',
      nodeId: 'aabbccdd',
      pwaSubdomain: 'studio',
      baseDomain: 'zr.example.com',
      consoleHost: 'desk.zr.example.com',
      publicPort: 8443,
    });
    assert.equal(customPortAddr.isCustom, true);
    assert.equal(customPortAddr.fqdn, 'studio.zr.example.com');
    assert.equal(customPortAddr.publicUrl, 'https://studio.zr.example.com:8443');

    const suspendedWhenNoConsole = resolveDevicePwaAddress({
      networkId: '0123456789abcdef',
      nodeId: 'aabbccdd',
      pwaSubdomain: 'studio',
      baseDomain: 'zr.example.com',
      consoleHost: null,
      publicPort: 19393,
    });
    assert.equal(suspendedWhenNoConsole.isCustom, false);
    assert.equal(suspendedWhenNoConsole.label, `d-${autoAddr.routeId}`);
    assert.equal(suspendedWhenNoConsole.publicUrl, `https://d-${autoAddr.routeId}.zr.example.com:19393`);

    const suspendedWhenCollision = resolveDevicePwaAddress({
      networkId: '0123456789abcdef',
      nodeId: 'aabbccdd',
      pwaSubdomain: 'studio',
      baseDomain: 'zr.example.com',
      consoleHost: 'studio.zr.example.com',
      publicPort: 443,
    });
    assert.equal(suspendedWhenCollision.isCustom, false);
    assert.equal(suspendedWhenCollision.label, `d-${autoAddr.routeId}`);
    assert.equal(resolveActiveDeviceSubdomain({ pwaSubdomain: 'studio', baseDomain: 'zr.example.com', consoleHost: null }), null);
    assert.equal(resolveActiveDeviceSubdomain({ pwaSubdomain: 'studio', baseDomain: 'zr.example.com', consoleHost: 'studio.zr.example.com' }), null);
    assert.equal(resolveActiveDeviceSubdomain({ pwaSubdomain: 'studio', baseDomain: 'zr.example.com', consoleHost: 'desk.zr.example.com' }), 'studio');
  });

  test('evaluatePwaTunnelState discriminated statuses, strict https enforcement, and tutorial URLs', () => {
    assert.equal(getHostedPwaTutorialUrl('zh'), 'https://zen-remote.com/docs/gateway');
    assert.equal(getHostedPwaTutorialUrl('en'), 'https://zen-remote.com/en/docs/gateway');

    const unconfigured = evaluatePwaTunnelState({
      pwaTunnelEnabled: false,
      pwaBaseDomain: null,
      pwaAllowUserSubdomain: true,
      pwaExternalProxyVerifiedBase: null,
      pwaExternalProxyVerifiedAt: null,
      effectivePublicUrl: 'https://gw.example.com',
      tlsEnabled: false,
      certSan: [],
      locale: 'en',
    });
    assert.equal(unconfigured.status, 'unconfigured_external');
    assert.equal(unconfigured.reason, 'external_domain_required');
    assert.equal(unconfigured.tutorialUrl, 'https://zen-remote.com/en/docs/gateway');

    const disabledExt = evaluatePwaTunnelState({
      pwaTunnelEnabled: false,
      pwaBaseDomain: 'example.com',
      pwaAllowUserSubdomain: true,
      pwaExternalProxyVerifiedBase: null,
      pwaExternalProxyVerifiedAt: null,
      effectivePublicUrl: 'https://gw.example.com',
      tlsEnabled: false,
      certSan: [],
    });
    assert.equal(disabledExt.status, 'disabled');
    assert.equal(disabledExt.reason, 'disabled');

    const httpUrl = evaluatePwaTunnelState({
      pwaTunnelEnabled: true,
      pwaBaseDomain: 'example.com',
      pwaAllowUserSubdomain: true,
      pwaExternalProxyVerifiedBase: null,
      pwaExternalProxyVerifiedAt: null,
      effectivePublicUrl: 'http://127.0.0.1:19393',
      tlsEnabled: false,
      certSan: [],
    });
    assert.equal(httpUrl.status, 'misconfigured');
    assert.equal(httpUrl.reason, 'http_public_url');

    const missingWildcard = evaluatePwaTunnelState({
      pwaTunnelEnabled: true,
      pwaBaseDomain: 'zr.example.com',
      pwaAllowUserSubdomain: true,
      pwaExternalProxyVerifiedBase: null,
      pwaExternalProxyVerifiedAt: null,
      effectivePublicUrl: 'https://zr.example.com:19393',
      tlsEnabled: true,
      certSan: ['zr.example.com'],
    });
    assert.equal(missingWildcard.status, 'misconfigured');
    assert.equal(missingWildcard.reason, 'cert_missing_wildcard');
    assert.equal(missingWildcard.consoleCoveredByCert, true);

    const nativeWithStaleBase = evaluatePwaTunnelState({
      pwaTunnelEnabled: true,
      pwaBaseDomain: 'other.example.com',
      pwaAllowUserSubdomain: true,
      pwaExternalProxyVerifiedBase: null,
      pwaExternalProxyVerifiedAt: null,
      effectivePublicUrl: 'https://zr.example.com:19393',
      tlsEnabled: true,
      certSan: ['zr.example.com', '*.zr.example.com'],
    });
    assert.equal(nativeWithStaleBase.status, 'ready');
    assert.equal(nativeWithStaleBase.reason, 'ok');
    assert.equal(nativeWithStaleBase.baseDomain, 'zr.example.com');

    const readyNative = evaluatePwaTunnelState({
      pwaTunnelEnabled: true,
      pwaBaseDomain: null,
      pwaAllowUserSubdomain: true,
      pwaExternalProxyVerifiedBase: null,
      pwaExternalProxyVerifiedAt: null,
      effectivePublicUrl: 'https://zr.example.com:19393',
      tlsEnabled: true,
      certSan: ['zr.example.com', '*.zr.example.com'],
    });
    assert.equal(readyNative.status, 'ready');
    assert.equal(readyNative.reason, 'ok');
    assert.equal(readyNative.tlsMode, 'native');
    assert.equal(readyNative.baseDomain, 'zr.example.com');
    assert.equal(readyNative.publicPort, 19393);
    assert.equal(readyNative.consoleCoveredByCert, true);
  });
});

describe('Config, SqliteStore & PgStore PWA Tunnel Parity', () => {
  test('ZR_GATEWAY_PWA_BASE_DOMAIN validates and seeds store cleanly', async () => {
    assert.throws(() => resolveGatewayConfig({ ZR_GATEWAY_PWA_BASE_DOMAIN: 'not-a-domain' }));
    const cfg = resolveGatewayConfig({ ZR_GATEWAY_PWA_BASE_DOMAIN: '*.GW.Example.COM' });
    assert.equal(cfg.pwaBaseDomain, 'gw.example.com');

    const dataDir = fs.mkdtempSync(path.join(TMP_ROOT, 'seed-env-'));
    const gw = await startGateway({ ...cfg, dataDir, port: 0, udpAltPort: 0 });
    try {
      const ext = await gw.store.getExtendedSettings();
      assert.equal(ext.pwaBaseDomain, 'gw.example.com');
      assert.equal(ext.pwaTunnelEnabled, true);
      assert.equal(ext.pwaAllowUserSubdomain, true);
    } finally {
      await gw.close();
    }
  });

  test('SQLite migration, partial unique pwa_subdomain, findMemberByPwaLabel & findMemberByHostedRouteId', async () => {
    const dbPath = path.join(TMP_ROOT, 'legacy-migrate.sqlite');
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
        status TEXT NOT NULL,
        public_key_hex TEXT NOT NULL,
        candidate_public_key_hex TEXT,
        last_ip TEXT,
        nat_type TEXT NOT NULL DEFAULT 'unknown',
        cumulative_relay_bytes INTEGER NOT NULL DEFAULT 0,
        last_seen_at TEXT,
        created_at TEXT NOT NULL,
        PRIMARY KEY (network_id, node_id)
      );
    `);
    legacy.close();

    const store = new SqliteStore({ path: dbPath });
    try {
      const user = await store.createUser({ email: 'u@example.com', passwordHash: await hashPassword('VeryStrongPass#123'), role: 'user' });
      const net = await store.createNetwork({ ownerId: user.id, name: 'net', admissionMode: 'both', joinKeyEnc: 'k', maxPeers: 8 });
      const m1 = await store.upsertMemberJoinAttempt({ networkId: net.id, nodeId: '1111aaaa', publicKeyHex: 'aa'.repeat(32), joinKeyMatched: true });
      const m2 = await store.upsertMemberJoinAttempt({ networkId: net.id, nodeId: '2222bbbb', publicKeyHex: 'bb'.repeat(32), joinKeyMatched: true });
      assert.equal(m1.pwaSubdomain, null);

      const route1 = deriveHostedRouteId(net.id, '1111aaaa');
      const byAuto = await store.findMemberByPwaLabel(`d-${route1}`);
      assert.equal(byAuto?.nodeId, '1111aaaa');
      assert.equal((await store.findMemberByHostedRouteId(route1))?.nodeId, '1111aaaa');

      const updated1 = await store.updateMemberProfile(net.id, '1111aaaa', { pwaSubdomain: 'mac' });
      assert.equal(updated1.pwaSubdomain, 'mac');
      assert.equal(await store.findMemberByPwaLabel(`d-${route1}`), null);
      assert.equal((await store.findMemberByPwaLabel('mac'))?.nodeId, '1111aaaa');
      assert.equal((await store.findMemberByHostedRouteId(route1))?.pwaSubdomain, 'mac');

      await assert.rejects(
        () => store.updateMemberProfile(net.id, m2.nodeId, { pwaSubdomain: 'mac' }),
        (err) => err instanceof StoreError && err.code === 'duplicate-pwa-subdomain',
      );
      await store.updateMemberProfile(net.id, '1111aaaa', { pwaSubdomain: null });
      const updated2 = await store.updateMemberProfile(net.id, m2.nodeId, { pwaSubdomain: 'mac' });
      assert.equal(updated2.pwaSubdomain, 'mac');
    } finally {
      await store.close();
    }
  });

  test('PgStore PWA lookup & duplicate-pwa-subdomain parity against SQLite-backed mock PG driver', async () => {
    const db = new DatabaseSync(':memory:');
    db.exec(`
      CREATE TABLE system_settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE networks (id TEXT PRIMARY KEY, owner_id TEXT, name TEXT);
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
      CREATE UNIQUE INDEX idx_members_pwa_subdomain ON network_members(pwa_subdomain) WHERE pwa_subdomain IS NOT NULL;
      CREATE INDEX idx_members_hosted_route_id ON network_members(hosted_route_id);
    `);
    const routeA = deriveHostedRouteId('net1', 'aa001122');
    const routeB = deriveHostedRouteId('net1', 'bb001122');
    db.prepare(`INSERT INTO network_members VALUES ('net1', 'aa001122', 'A', NULL, NULL, ?, 'authorized', 'pk1', NULL, 'owner', NULL, 'unknown', 0, NULL, '2026-01-01T00:00:00Z')`).run(routeA);
    db.prepare(`INSERT INTO network_members VALUES ('net1', 'bb001122', 'B', NULL, NULL, ?, 'authorized', 'pk2', NULL, 'member', NULL, 'unknown', 0, NULL, '2026-01-01T00:00:00Z')`).run(routeB);

    const pg = new PgStore(async (sql, params = []) => {
      if (/^(BEGIN|COMMIT|ROLLBACK)$/i.test(sql.trim())) {
        return { rows: [] };
      }
      const values = [];
      const sqliteSql = sql.replace(/\$(\d+)/g, (_, idx) => {
        values.push(params[Number(idx) - 1]);
        return '?';
      });
      if (/^\s*(SELECT|INSERT|UPDATE|DELETE).*RETURNING\b/is.test(sqliteSql) || /^\s*SELECT\b/i.test(sqliteSql)) {
        return { rows: db.prepare(sqliteSql).all(...values) };
      }
      db.prepare(sqliteSql).run(...values);
      return { rows: [] };
    });

    assert.equal((await pg.findMemberByPwaLabel(`d-${routeA}`))?.nodeId, 'aa001122');
    const updated = await pg.updateMemberProfile('net1', 'aa001122', { pwaSubdomain: 'studio' });
    assert.equal(updated.pwaSubdomain, 'studio');
    assert.equal((await pg.findMemberByPwaLabel('studio'))?.nodeId, 'aa001122');
    assert.equal((await pg.findMemberByHostedRouteId(routeA))?.pwaSubdomain, 'studio');
    await assert.rejects(
      () => pg.updateMemberProfile('net1', 'bb001122', { pwaSubdomain: 'studio' }),
      (err) => err instanceof StoreError && err.code === 'duplicate-pwa-subdomain',
    );
    db.close();
  });
});

describe('0x5A48 Codec & Wildcard Probe', () => {
  test('0x5A48 OPEN metadata preserves transport plain-http cleanly', () => {
    const payload = encodeOpenPayload({
      v: 1,
      routeId: '0123456789abcdef',
      generation: 2,
      connId: 'conn-12345678',
      sni: 'studio.zr.example.com',
      clientIp: '203.0.113.10',
      transport: 'plain-http',
    });
    const frame = encodeHostedFrame(HostedFrameType.OPEN, 0x11223344, HOSTED_DEFAULT_WINDOW_BYTES, payload);
    assert.equal(isHostedFrameBuffer(frame), true);
    const decoded = decodeHostedFrame(frame);
    assert.ok(decoded !== null);
    assert.equal(decoded.type, HostedFrameType.OPEN);
    assert.equal(decoded.streamSeq, HOSTED_DEFAULT_WINDOW_BYTES);
    const open = parseOpenPayload(decoded.payload);
    assert.equal(open?.meta.transport, 'plain-http');
    assert.equal(open?.meta.sni, 'studio.zr.example.com');
  });

  test('WildcardProbeRegistry + verifyWildcardDomain classifies success and all error codes', async () => {
    const registry = new WildcardProbeRegistry();

    const success = await verifyWildcardDomain({
      baseDomain: 'zr.example.com',
      publicPort: 443,
      registry,
      requestFn: async ({ hostname, path: reqPath, token }) => {
        let statusCode = 0;
        let body = '';
        const fakeReq = { method: 'GET', url: reqPath, headers: { [PROBE_HEADER]: token } };
        const fakeRes = {
          statusCode: 200,
          setHeader() {},
          end(chunk) {
            statusCode = this.statusCode;
            body = chunk ? String(chunk) : '';
          },
        };
        const handled = registry.tryRespondProbe(fakeReq, fakeRes, hostname, 'zr.example.com');
        assert.equal(handled, true);
        return { statusCode, body };
      },
    });
    assert.equal(success.ok, true);

    const errorCases = [
      [{ code: 'ENOTFOUND', message: 'not found' }, 'DNS_ERROR'],
      [{ code: 'ERR_TLS_CERT_ALTNAME_INVALID', message: 'altname' }, 'TLS_CERT_MISMATCH'],
      [{ code: 'DEPTH_ZERO_SELF_SIGNED_CERT', message: 'self signed' }, 'TLS_UNTRUSTED'],
      [{ code: 'ECONNREFUSED', message: 'refused' }, 'CONNECTION_REFUSED'],
      [{ code: 'TIMEOUT', message: 'timed out' }, 'TIMEOUT'],
    ];
    for (const [errObj, expectedCode] of errorCases) {
      const res = await verifyWildcardDomain({
        baseDomain: 'zr.example.com',
        publicPort: 443,
        registry,
        requestFn: async () => {
          throw Object.assign(new Error(errObj.message), { code: errObj.code });
        },
      });
      assert.equal(res.ok, false);
      assert.equal(res.code, expectedCode);
    }

    const httpErr = await verifyWildcardDomain({
      baseDomain: 'zr.example.com',
      publicPort: 443,
      registry,
      requestFn: async () => ({ statusCode: 502, body: 'Bad Gateway' }),
    });
    assert.equal(httpErr.ok, false);
    assert.equal(httpErr.code, 'HTTP_ERROR');

    const proxyMismatch = await verifyWildcardDomain({
      baseDomain: 'zr.example.com',
      publicPort: 443,
      registry,
      requestFn: async () => ({ statusCode: 200, body: '<html>Not Gateway</html>' }),
    });
    assert.equal(proxyMismatch.ok, false);
    assert.equal(proxyMismatch.code, 'PROXY_MISMATCH');
  });
});

describe('Full Gateway Wildcard PWA Tunnel End-to-End', () => {
  test('HTTP GET/POST + >256KiB streaming + WS Upgrade + Cookie/Header stripping + Subdomains + Native SAN', async () => {
    const dataDir = fs.mkdtempSync(path.join(TMP_ROOT, 'e2e-gw-'));
    const gw = await startGateway({
      port: 0,
      udpAltPort: 0,
      dataDir,
      certDir: path.join(dataDir, 'certs'),
      adminUser: 'admin@local',
      adminPassword: 'StrongAdminPassword#2026',
      allowSignup: true,
      maxNetworksPerUser: 5,
      defaultMaxPeers: 8,
      relayRateKbps: 10240,
      publicUrl: 'https://zr.example.com',
    });

    const upstreamWsServer = new WebSocketServer({ noServer: true });
    const upstreamRequests = [];
    const upstreamHttp = http.createServer((req, res) => {
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        upstreamRequests.push({
          method: req.method,
          url: req.url,
          headers: req.headers,
          body: Buffer.concat(chunks),
        });
        if (req.url === '/large') {
          res.statusCode = 200;
          res.setHeader('content-type', 'application/octet-stream');
          res.end(Buffer.alloc(320 * 1024, 0x41));
          return;
        }
        res.statusCode = 200;
        res.setHeader('content-type', 'application/json');
        res.end(
          JSON.stringify({
            cookie: req.headers.cookie ?? '',
            xff: req.headers['x-forwarded-for'] ?? '',
            xfp: req.headers['x-forwarded-proto'] ?? '',
            xfh: req.headers['x-forwarded-host'] ?? '',
            spoofed: req.headers['x-zen-remote-user'] ?? null,
            body: Buffer.concat(chunks).toString('utf8'),
          }),
        );
      });
    });
    upstreamHttp.on('upgrade', (req, socket, head) => {
      upstreamRequests.push({
        method: 'UPGRADE',
        url: req.url,
        headers: req.headers,
      });
      upstreamWsServer.handleUpgrade(req, socket, head, (ws) => {
        ws.on('message', (msg) => ws.send(`echo:${msg.toString()}`));
      });
    });
    await new Promise((resolve) => upstreamHttp.listen(0, '127.0.0.1', resolve));
    const upstreamPort = upstreamHttp.address().port;

    let peerConn = null;
    let wsClient = null;
    const netSocketMap = new Map();
    try {
      // Create tenant + network + login admin
      await gw.store.createUser({
        email: 'tenant@example.com',
        passwordHash: await hashPassword('StrongTenantPassword#2026'),
        role: 'user',
      });
      const adminLogin = await apiJson(gw.base, 'POST', '/api/v1/auth/login', {
        body: { email: 'admin@local', password: 'StrongAdminPassword#2026' },
      });
      const adminCookie = adminLogin.cookie;
      const tenantLogin = await apiJson(gw.base, 'POST', '/api/v1/auth/login', {
        body: { email: 'tenant@example.com', password: 'StrongTenantPassword#2026' },
      });
      const tenantCookie = tenantLogin.cookie;

      const createdNetRes = await apiJson(gw.base, 'POST', '/api/v1/networks', {
        cookie: tenantCookie,
        body: { name: 'Tunnel Net', admissionMode: 'both', maxPeers: 8 },
      });
      assert.equal(createdNetRes.status, 200);
      const rotateRes = await apiJson(gw.base, 'POST', `/api/v1/networks/${createdNetRes.json.data.id}/rotate-key`, {
        cookie: tenantCookie,
        body: { inviteMaxUses: 10, inviteTtlHours: 1 },
      });
      assert.equal(rotateRes.status, 200);
      const net = rotateRes.json.data;
      const joinKey = net.joinKey;
      assert.ok(typeof joinKey === 'string' && joinKey.length > 0);

      // Connect peer WebSocket & authenticate
      const peerId = generatePeerIdentity();
      const routeId = deriveHostedRouteId(net.id, peerId.nodeId);
      peerConn = await connectWs(`ws://127.0.0.1:${gw.port}/peer/v1/ws`);
      const challenge = await peerConn.nextJson();
      const authTs = Date.now();
      peerConn.ws.send(
        JSON.stringify({
          type: 'auth',
          networkId: net.id,
          nodeId: peerId.nodeId,
          publicKeyHex: peerId.publicKeyHex,
          timestamp: authTs,
          signatureHex: peerId.signChallenge(net.id, challenge.challengeHex, authTs),
          name: 'Studio Mac',
          joinKeyProofHex: createHmac('sha256', Buffer.from(joinKey, 'utf8'))
            .update(`zr-join-v1|${net.id}|${peerId.nodeId}|${challenge.challengeHex}`)
            .digest('hex'),
          pauseHold: true,
        }),
      );
      const welcome = await peerConn.nextJson();
      assert.equal(welcome.type, 'welcome');
      assert.equal(welcome.status, 'authorized');
      assert.equal(welcome.hostedPwa.status, 'unconfigured_external');
      assert.equal(welcome.hostedPwa.reason, 'external_domain_required');

      // Peer queries assignment while unconfigured
      const assignTs1 = Date.now();
      const assignPath = '/api/v1/hosted-pwa/assignment';
      const assign1 = await apiJson(gw.base, 'GET', assignPath, {
        headers: {
          'x-zr-network-id': net.id,
          'x-zr-node-id': peerId.nodeId,
          'x-zr-timestamp': String(assignTs1),
          'x-zr-signature': peerId.signHostedAuth(net.id, 'GET', assignPath, assignTs1),
        },
      });
      assert.equal(assign1.status, 200);
      assert.equal(assign1.json.data.enabled, false);
      assert.equal(assign1.json.data.status, 'unconfigured_external');

      // Admin enables wildcard domain in settings -> peer receives hosted-pwa-updated
      const badDomain = await apiJson(gw.base, 'PATCH', '/api/v1/admin/settings', {
        cookie: adminCookie,
        body: { pwaBaseDomain: 'localhost' },
      });
      assert.equal(badDomain.status, 400);
      assert.equal(badDomain.json.error.code, 'INVALID_DOMAIN');

      const patchReady = await apiJson(gw.base, 'PATCH', '/api/v1/admin/settings', {
        cookie: adminCookie,
        body: { pwaTunnelEnabled: true, pwaBaseDomain: 'zr.example.com', pwaAllowUserSubdomain: true },
      });
      assert.equal(patchReady.status, 200);
      assert.equal(patchReady.json.data.pwaTunnelEnabled, true);
      assert.equal(patchReady.json.data.pwaBaseDomain, 'zr.example.com');

      const updatedMsg = await peerConn.nextJson();
      assert.equal(updatedMsg.type, 'hosted-pwa-updated');

      // Peer queries assignment while ready
      const assignTs2 = Date.now();
      const assign2 = await apiJson(gw.base, 'GET', assignPath, {
        headers: {
          'x-zr-network-id': net.id,
          'x-zr-node-id': peerId.nodeId,
          'x-zr-timestamp': String(assignTs2),
          'x-zr-signature': peerId.signHostedAuth(net.id, 'GET', assignPath, assignTs2),
        },
      });
      assert.equal(assign2.status, 200);
      assert.equal(assign2.json.data.enabled, true);
      assert.equal(assign2.json.data.routeId, routeId);
      assert.equal(assign2.json.data.fqdn, `d-${routeId}.zr.example.com`);
      assert.equal(assign2.json.data.publicUrl, `https://d-${routeId}.zr.example.com`);
      assert.equal('iceServers' in assign2.json.data, false, 'empty ZR_GATEWAY_ICE_SERVERS keeps assignment without iceServers');

      // Before readiness=true -> status endpoint returns desktop_offline with CORS *
      const statusBefore = await apiJson(gw.base, 'GET', `/api/v1/hosted-pwa/status?routeId=${routeId}`);
      assert.equal(statusBefore.status, 200);
      assert.equal(statusBefore.headers['access-control-allow-origin'], '*');
      assert.equal(statusBefore.json.data.state, 'desktop_offline');

      // Peer reports readiness=true (forged routeId rejected 403)
      const badReadTs = Date.now();
      const badReadPath = '/api/v1/hosted-pwa/routes/0000000000000000/readiness';
      const badRead = await apiJson(gw.base, 'PUT', badReadPath, {
        headers: {
          'x-zr-network-id': net.id,
          'x-zr-node-id': peerId.nodeId,
          'x-zr-timestamp': String(badReadTs),
          'x-zr-signature': peerId.signHostedAuth(net.id, 'PUT', badReadPath, badReadTs),
        },
        body: { ready: true },
      });
      assert.equal(badRead.status, 403);

      const readTs = Date.now();
      const readPath = `/api/v1/hosted-pwa/routes/${routeId}/readiness`;
      const readOk = await apiJson(gw.base, 'PUT', readPath, {
        headers: {
          'x-zr-network-id': net.id,
          'x-zr-node-id': peerId.nodeId,
          'x-zr-timestamp': String(readTs),
          'x-zr-signature': peerId.signHostedAuth(net.id, 'PUT', readPath, readTs),
        },
        body: { ready: true },
      });
      assert.equal(readOk.status, 200);

      const statusReady = await apiJson(gw.base, 'GET', `/api/v1/hosted-pwa/status?routeId=${routeId}`);
      assert.equal(statusReady.json.data.state, 'ready');

      const unknownStatus = await apiJson(gw.base, 'GET', '/api/v1/hosted-pwa/status?routeId=ffffffffffffffff');
      assert.equal(unknownStatus.json.data.state, 'not_found');

      // Wire peer-side 0x5A48 handler piping to upstreamHttp
      peerConn.onBinary((buf) => {
        const frame = decodeHostedFrame(buf);
        if (frame === null) return;
        const hash = frame.connHash;
        if (frame.type === HostedFrameType.OPEN) {
          const parsed = parseOpenPayload(frame.payload);
          assert.equal(parsed?.meta.transport, 'plain-http');
          const sock = new http.Agent().createConnection({ host: '127.0.0.1', port: upstreamPort });
          const state = { sock, seq: 0, unacked: 0 };
          netSocketMap.set(hash, state);
          sock.once('connect', () => {
            peerConn.ws.send(
              encodeHostedFrame(HostedFrameType.OPEN_OK, hash, HOSTED_DEFAULT_WINDOW_BYTES),
              { binary: true },
            );
            if (parsed.initialBytes.length > 0) sock.write(parsed.initialBytes);
          });
          sock.on('data', (chunk) => {
            for (let off = 0; off < chunk.length; off += 32_768) {
              const slice = chunk.subarray(off, off + 32_768);
              peerConn.ws.send(
                encodeHostedFrame(HostedFrameType.DATA, hash, state.seq++, slice),
                { binary: true },
              );
            }
          });
          sock.on('end', () => {
            peerConn.ws.send(encodeHostedFrame(HostedFrameType.FIN, hash, state.seq++), { binary: true });
          });
          sock.on('error', () => {
            peerConn.ws.send(encodeHostedFrame(HostedFrameType.RST, hash, 0), { binary: true });
          });
        } else if (frame.type === HostedFrameType.DATA) {
          const st = netSocketMap.get(hash);
          if (st !== undefined && frame.payload.length > 0) {
            st.sock.write(frame.payload);
            st.unacked += frame.payload.length;
            if (st.unacked >= 262_144) {
              const d = st.unacked;
              st.unacked = 0;
              peerConn.ws.send(encodeHostedFrame(HostedFrameType.CREDIT, hash, d), { binary: true });
            }
          }
        } else if (frame.type === HostedFrameType.FIN) {
          netSocketMap.get(hash)?.sock.end();
        } else if (frame.type === HostedFrameType.RST) {
          netSocketMap.get(hash)?.sock.destroy();
          netSocketMap.delete(hash);
        }
      });

      // Verify unknown subdomain -> friendly 404 HTML
      const notFoundRes = await apiJson(gw.base, 'GET', '/', {
        headers: { host: 'unknown.zr.example.com' },
      });
      assert.equal(notFoundRes.status, 404);
      assert.ok(notFoundRes.text.includes('Device Not Found'));

      // Verify auto-assigned subdomain same-origin HTTP POST + cookie & x-zen-remote-* sanitization
      const pwaHost = `d-${routeId}.zr.example.com`;
      const tunnelPost = await apiJson(gw.base, 'POST', '/hello?x=1', {
        headers: {
          host: pwaHost,
          cookie: 'zr_gw_session=secret-gw-cookie; lg_device=dev-token-123; theme=dark',
          'x-zen-remote-user': 'attacker-spoof',
          origin: `https://${pwaHost}`,
          'sec-fetch-site': 'same-origin',
        },
        body: { ok: 'yes' },
      });
      assert.equal(tunnelPost.status, 200, tunnelPost.text);
      assert.equal(tunnelPost.json.cookie, 'lg_device=dev-token-123; theme=dark');
      assert.equal(tunnelPost.json.spoofed, null);
      assert.equal(tunnelPost.json.xfp, 'https');
      assert.equal(tunnelPost.json.xfh, pwaHost);
      assert.equal(tunnelPost.json.body, JSON.stringify({ ok: 'yes' }));

      // Verify cross-origin & sibling-subdomain HTTP POST are blocked at the edge with 403 (never forwarded)
      const upstreamCountBeforeBlocked = upstreamRequests.length;
      for (const badHeaders of [
        { host: pwaHost, origin: 'https://evil.example.org', cookie: 'lg_device=dev-token-123' },
        {
          host: pwaHost,
          origin: 'https://attacker.zr.example.com',
          'sec-fetch-site': 'same-site',
          cookie: 'lg_device=dev-token-123',
        },
        { host: pwaHost, origin: 'null', cookie: 'lg_device=dev-token-123' },
      ]) {
        const blockedPost = await apiJson(gw.base, 'POST', '/pwa/push/toggle', {
          headers: badHeaders,
          body: { enabled: false },
        });
        assert.equal(blockedPost.status, 403, `expected 403 for origin=${badHeaders.origin}`);
      }
      assert.equal(upstreamRequests.length, upstreamCountBeforeBlocked, 'blocked cross-origin POSTs must not reach peer');

      // Verify sibling-subdomain WebSocket Upgrade is blocked at the edge with 403 (never forwarded)
      await assert.rejects(
        () =>
          connectWs(`ws://127.0.0.1:${gw.port}/ws`, {
            rawMessages: true,
            headers: {
              host: pwaHost,
              origin: 'https://attacker.zr.example.com',
              'sec-fetch-site': 'same-site',
              cookie: 'lg_device=ws-dev-456',
            },
          }),
        /403/,
      );
      assert.equal(upstreamRequests.length, upstreamCountBeforeBlocked, 'blocked cross-origin WS must not reach peer');

      // Verify >256KiB streaming response & CREDIT backpressure
      const largeRes = await apiJson(gw.base, 'GET', '/large', {
        headers: { host: pwaHost },
      });
      assert.equal(largeRes.status, 200);
      assert.equal(Buffer.byteLength(largeRes.text), 320 * 1024);

      // Verify WebSocket Upgrade over 0x5A48 tunnel + zr_gw_session stripping
      wsClient = await connectWs(`ws://127.0.0.1:${gw.port}/ws`, {
        rawMessages: true,
        headers: {
          host: pwaHost,
          cookie: 'zr_gw_session=secret-cookie; lg_device=ws-dev-456',
          'x-zen-remote-token': 'forged',
        },
      });
      wsClient.ws.send('ping-tunnel');
      const wsReply = await wsClient.nextJson();
      assert.equal(wsReply, 'echo:ping-tunnel');
      await wsClient.close();
      wsClient = null;
      const wsUp = upstreamRequests.find((r) => r.method === 'UPGRADE');
      assert.equal(wsUp.headers.cookie, 'lg_device=ws-dev-456');
      assert.equal(wsUp.headers['x-zen-remote-token'], undefined);

      // Verify tunnel traffic is accounted in hub limiter / telemetry flush
      await gw.hub.flushTelemetry();
      const updatedMember = (await gw.store.listMembers(net.id)).find((m) => m.nodeId === peerId.nodeId);
      assert.ok(updatedMember.cumulativeRelayBytes >= 320 * 1024, `expected tunnel bytes metered, got ${updatedMember.cumulativeRelayBytes}`);

      // Custom subdomain lifecycle: owner sets 'studio' -> SSE/topology updates + peer receives hosted-pwa-updated
      const setCustom = await apiJson(gw.base, 'PATCH', `/api/v1/networks/${net.id}/members/${peerId.nodeId}`, {
        cookie: tenantCookie,
        body: { pwaSubdomain: 'studio' },
      });
      assert.equal(setCustom.status, 200);
      assert.equal(setCustom.json.data.member.pwaSubdomain, 'studio');
      assert.equal((await peerConn.nextJson()).type, 'hosted-pwa-updated');

      const topo = await apiJson(gw.base, 'GET', `/api/v1/networks/${net.id}/topology`, { cookie: tenantCookie });
      assert.equal(topo.status, 200);
      assert.equal(topo.json.data.pwaTunnel.status, 'ready');
      assert.equal(topo.json.data.members[0].pwaFqdn, 'studio.zr.example.com');
      assert.equal(topo.json.data.members[0].pwaUrl, 'https://studio.zr.example.com');

      // Custom subdomain routes cleanly; old auto-route now returns 404
      const customGet = await apiJson(gw.base, 'GET', '/check', { headers: { host: 'studio.zr.example.com' } });
      assert.equal(customGet.status, 200);
      const oldAutoGet = await apiJson(gw.base, 'GET', '/check', { headers: { host: pwaHost } });
      assert.equal(oldAutoGet.status, 404);

      // Disable user subdomains -> tenant gets 403, admin can still modify on admin-owned network
      await apiJson(gw.base, 'PATCH', '/api/v1/admin/settings', {
        cookie: adminCookie,
        body: { pwaAllowUserSubdomain: false },
      });
      assert.equal((await peerConn.nextJson()).type, 'hosted-pwa-updated');
      const blockedTenantPatch = await apiJson(gw.base, 'PATCH', `/api/v1/networks/${net.id}/members/${peerId.nodeId}`, {
        cookie: tenantCookie,
        body: { pwaSubdomain: 'other' },
      });
      assert.equal(blockedTenantPatch.status, 403);
      assert.equal(blockedTenantPatch.json.error.code, 'USER_SUBDOMAIN_DISABLED');

      const adminNet = (
        await apiJson(gw.base, 'POST', '/api/v1/networks', {
          cookie: adminCookie,
          body: { name: 'Admin Net', admissionMode: 'both' },
        })
      ).json.data;
      const admPeer = generatePeerIdentity();
      await gw.store.upsertMemberJoinAttempt({
        networkId: adminNet.id,
        nodeId: admPeer.nodeId,
        publicKeyHex: admPeer.publicKeyHex,
        name: 'Admin Mac',
        joinKeyMatched: true,
        isReconnect: false,
      });
      const adminOverride = await apiJson(
        gw.base,
        'PATCH',
        `/api/v1/networks/${adminNet.id}/members/${admPeer.nodeId}`,
        { cookie: adminCookie, body: { pwaSubdomain: 'adm-alias' } },
      );
      assert.equal(adminOverride.status, 200);
      assert.equal(adminOverride.json.data.member.pwaSubdomain, 'adm-alias');

      // Re-enable user subdomains -> tenant can clear back to auto d-<routeId> and restore 'studio'
      await apiJson(gw.base, 'PATCH', '/api/v1/admin/settings', {
        cookie: adminCookie,
        body: { pwaAllowUserSubdomain: true },
      });
      assert.equal((await peerConn.nextJson()).type, 'hosted-pwa-updated');
      const tenantClear = await apiJson(gw.base, 'PATCH', `/api/v1/networks/${net.id}/members/${peerId.nodeId}`, {
        cookie: tenantCookie,
        body: { pwaSubdomain: null },
      });
      assert.equal(tenantClear.status, 200);
      assert.equal(tenantClear.json.data.member.pwaSubdomain, null);
      assert.equal((await peerConn.nextJson()).type, 'hosted-pwa-updated');
      assert.equal((await apiJson(gw.base, 'GET', '/check', { headers: { host: pwaHost } })).status, 200);

      const tenantRestoreStudio = await apiJson(
        gw.base,
        'PATCH',
        `/api/v1/networks/${net.id}/members/${peerId.nodeId}`,
        { cookie: tenantCookie, body: { pwaSubdomain: 'studio' } },
      );
      assert.equal(tenantRestoreStudio.status, 200);
      assert.equal((await peerConn.nextJson()).type, 'hosted-pwa-updated');

      // Pause member -> subdomain returns 503 Device Unavailable HTML; resume -> 200 OK again
      const pauseRes = await apiJson(gw.base, 'POST', `/api/v1/networks/${net.id}/members/${peerId.nodeId}/pause`, {
        cookie: tenantCookie,
        body: {},
      });
      assert.equal(pauseRes.status, 200);
      assert.equal((await peerConn.nextJson()).type, 'paused');
      const pausedHttp = await apiJson(gw.base, 'GET', '/check', { headers: { host: 'studio.zr.example.com' } });
      assert.equal(pausedHttp.status, 503);
      assert.ok(pausedHttp.text.includes('Device Unavailable'));

      const resumeRes = await apiJson(gw.base, 'POST', `/api/v1/networks/${net.id}/members/${peerId.nodeId}/resume`, {
        cookie: tenantCookie,
        body: {},
      });
      assert.equal(resumeRes.status, 200);
      const resumedWelcome = await peerConn.nextJson();
      assert.equal(resumedWelcome.type, 'welcome');
      assert.equal(resumedWelcome.status, 'authorized');
      const startingHttp = await apiJson(gw.base, 'GET', '/check', { headers: { host: 'studio.zr.example.com' } });
      assert.equal(startingHttp.status, 503);
      assert.ok(startingHttp.text.includes('Desktop Tunnel Starting'));
      const reReadyTs = Date.now();
      const reReadyRes = await apiJson(gw.base, 'PUT', readPath, {
        headers: {
          'x-zr-network-id': net.id,
          'x-zr-node-id': peerId.nodeId,
          'x-zr-timestamp': String(reReadyTs),
          'x-zr-signature': peerId.signHostedAuth(net.id, 'PUT', readPath, reReadyTs),
        },
        body: { ready: true },
      });
      assert.equal(reReadyRes.status, 200);
      const resumedHttp = await apiJson(gw.base, 'GET', '/check', { headers: { host: 'studio.zr.example.com' } });
      assert.equal(resumedHttp.status, 200);

      // Monthly quota exhaustion blocks tunnel traffic cleanly, then lifting restores access
      const groupsRes = await apiJson(gw.base, 'GET', '/api/v1/admin/groups', { cookie: adminCookie });
      assert.equal(groupsRes.status, 200);
      const defaultGroup = groupsRes.json.data.find((g) => g.isDefault);
      assert.ok(defaultGroup !== undefined);
      await apiJson(gw.base, 'PATCH', `/api/v1/admin/groups/${defaultGroup.id}`, {
        cookie: adminCookie,
        body: { monthlyRelayQuotaBytes: 300_000 },
      });
      // Drain any pre-PATCH cached lease slice, then confirm subsequent chunked upload hits 503 quota block
      await assert.rejects(
        () => apiJson(gw.base, 'GET', '/large', { headers: { host: 'studio.zr.example.com' } }),
      );
      const quotaBlocked = await apiJson(gw.base, 'POST', '/check', {
        headers: { host: 'studio.zr.example.com', origin: 'https://studio.zr.example.com' },
        body: { pad: 'x'.repeat(40_000) },
      });
      assert.equal(quotaBlocked.status, 503);
      assert.ok(quotaBlocked.text.includes('monthly relay quota exceeded'));
      await apiJson(gw.base, 'PATCH', `/api/v1/admin/groups/${defaultGroup.id}`, {
        cookie: adminCookie,
        body: { monthlyRelayQuotaBytes: null },
      });
      let afterQuotaLift = null;
      await waitFor(async () => {
        const res = await apiJson(gw.base, 'GET', '/check', { headers: { host: 'studio.zr.example.com' } });
        if (res.status !== 200) return false;
        afterQuotaLift = res;
        return true;
      }, 3000);
      assert.equal(afterQuotaLift?.status, 200);

      // Admin TLS SAN detection: enabling TLS cuts plaintext WS -> reconnecting over wss:// gets cert_missing_wildcard in welcome
      const httpsBase = `https://127.0.0.1:${gw.port}`;
      const singleCert = generateSanCert({ cn: 'zr.example.com', san: 'DNS:zr.example.com,IP:127.0.0.1' });
      const uploadSingle = await apiJson(gw.base, 'PUT', '/api/v1/admin/tls/certificate', {
        cookie: adminCookie,
        body: { certPem: singleCert.certPem, keyPem: singleCert.keyPem, enableTls: true },
      });
      assert.equal(uploadSingle.status, 200);
      await waitFor(() => peerConn.ws.readyState === peerConn.ws.CLOSED, 2000);
      peerConn = await connectWs(`wss://127.0.0.1:${gw.port}/peer/v1/ws`, { rejectUnauthorized: false });
      const tlsChallenge = await peerConn.nextJson();
      const tlsAuthTs = Date.now();
      peerConn.ws.send(
        JSON.stringify({
          type: 'auth',
          networkId: net.id,
          nodeId: peerId.nodeId,
          publicKeyHex: peerId.publicKeyHex,
          timestamp: tlsAuthTs,
          signatureHex: peerId.signChallenge(net.id, tlsChallenge.challengeHex, tlsAuthTs),
          reconnect: true,
        }),
      );
      const tlsWelcome = await peerConn.nextJson();
      assert.equal(tlsWelcome.status, 'authorized');
      assert.equal(tlsWelcome.hostedPwa.status, 'misconfigured');
      assert.equal(tlsWelcome.hostedPwa.reason, 'cert_missing_wildcard');

      const rtSingle = await apiJson(httpsBase, 'GET', '/api/v1/admin/runtime', {
        cookie: adminCookie,
        rejectUnauthorized: false,
      });
      assert.equal(rtSingle.json.data.pwaTunnel.status, 'misconfigured');
      assert.equal(rtSingle.json.data.pwaTunnel.reason, 'cert_missing_wildcard');

      // Live certificate swap over active wss:// stays connected and pushes hosted-pwa-updated
      const wildcardCert = generateSanCert({
        cn: 'zr.example.com',
        san: 'DNS:zr.example.com,DNS:*.zr.example.com,IP:127.0.0.1',
      });
      const uploadWild = await apiJson(httpsBase, 'PUT', '/api/v1/admin/tls/certificate', {
        cookie: adminCookie,
        body: { certPem: wildcardCert.certPem, keyPem: wildcardCert.keyPem, enableTls: true },
        rejectUnauthorized: false,
      });
      assert.equal(uploadWild.status, 200);
      assert.equal((await peerConn.nextJson()).type, 'hosted-pwa-updated');
      const rtWild = await apiJson(httpsBase, 'GET', '/api/v1/admin/runtime', {
        cookie: adminCookie,
        rejectUnauthorized: false,
      });
      assert.equal(rtWild.json.data.pwaTunnel.status, 'ready');
      assert.deepEqual(rtWild.json.data.pwaTunnel.detectedWildcardBases, ['zr.example.com']);
      assert.equal(rtWild.json.data.pwaTunnel.consoleCoveredByCert, true);

      // Turn native TLS off -> wss:// disconnects cleanly and offline subdomain returns 503 HTML
      await apiJson(httpsBase, 'PATCH', '/api/v1/admin/tls', {
        cookie: adminCookie,
        body: { enabled: false },
        rejectUnauthorized: false,
      });
      await waitFor(() => !gw.hub.isPeerOnline(net.id, peerId.nodeId), 2000);
      const offlineRes = await apiJson(gw.base, 'GET', '/', { headers: { host: 'studio.zr.example.com' } });
      assert.equal(offlineRes.status, 503);
      assert.ok(offlineRes.text.includes('Desktop Offline'));
    } finally {
      if (wsClient !== null) wsClient.ws.terminate();
      for (const client of upstreamWsServer.clients) client.terminate();
      for (const st of netSocketMap.values()) st.sock.destroy();
      if (peerConn !== null) await peerConn.close().catch(() => {});
      upstreamWsServer.close();
      upstreamHttp.closeAllConnections?.();
      await new Promise((res) => upstreamHttp.close(() => res()));
      await gw.close();
    }
  });

  test('POST /api/v1/admin/pwa-tunnel/verify updates verified state & resets on pwaBaseDomain change', async () => {
    const store = new SqliteStore({
      seed: { allowSignup: false, maxNetworksPerUser: 3, defaultMaxPeers: 8, relayRateKbps: 1024 },
    });
    const admin = await store.createUser({
      email: 'admin@local',
      passwordHash: await hashPassword('StrongAdminPassword#2026'),
      role: 'admin',
    });
    assert.ok(admin.id);
    const probeRegistry = new WildcardProbeRegistry();
    let probeOutcome = 'ok';
    const server = createGatewayApiServer({
      store,
      masterKey: deriveMasterKeyFromSecret('verify-route-secret'),
      publicUrl: 'https://zr.example.com',
      pwaTunnel: {
        probeRegistry,
        probeRequestFn: async ({ hostname, path: reqPath, token }) => {
          if (probeOutcome === 'mismatch') {
            return { statusCode: 200, body: 'not-gateway' };
          }
          let statusCode = 0;
          let body = '';
          probeRegistry.tryRespondProbe(
            { method: 'GET', url: reqPath, headers: { [PROBE_HEADER]: token } },
            {
              statusCode: 200,
              setHeader() {},
              end(chunk) {
                statusCode = this.statusCode;
                body = chunk ? String(chunk) : '';
              },
            },
            hostname,
            'zr.example.com',
          );
          return { statusCode, body };
        },
      },
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const base = `http://127.0.0.1:${server.address().port}`;
    try {
      const loginRes = await apiJson(base, 'POST', '/api/v1/auth/login', {
        body: { email: 'admin@local', password: 'StrongAdminPassword#2026' },
      });
      const cookie = loginRes.cookie;
      await apiJson(base, 'PATCH', '/api/v1/admin/settings', {
        cookie,
        body: { pwaTunnelEnabled: true, pwaBaseDomain: 'zr.example.com' },
      });

      probeOutcome = 'mismatch';
      const failedVerify = await apiJson(base, 'POST', '/api/v1/admin/pwa-tunnel/verify', { cookie, body: {} });
      assert.equal(failedVerify.status, 200);
      assert.equal(failedVerify.json.data.verified, false);
      assert.equal(failedVerify.json.data.code, 'PROXY_MISMATCH');

      probeOutcome = 'ok';
      const okVerify = await apiJson(base, 'POST', '/api/v1/admin/pwa-tunnel/verify', { cookie, body: {} });
      assert.equal(okVerify.status, 200);
      assert.equal(okVerify.json.data.verified, true);
      const rt1 = await apiJson(base, 'GET', '/api/v1/admin/runtime', { cookie });
      assert.equal(rt1.json.data.pwaTunnel.externalVerified, true);
      assert.ok(typeof rt1.json.data.pwaTunnel.externalVerifiedAt === 'string');

      // Changing pwaBaseDomain resets verified base + timestamp
      await apiJson(base, 'PATCH', '/api/v1/admin/settings', {
        cookie,
        body: { pwaBaseDomain: 'other.example.com' },
      });
      const rt2 = await apiJson(base, 'GET', '/api/v1/admin/runtime', { cookie });
      assert.equal(rt2.json.data.pwaTunnel.externalVerified, false);
      assert.equal(rt2.json.data.pwaTunnel.externalVerifiedAt, null);
    } finally {
      await new Promise((resolve) => server.close(() => resolve()));
      await store.close();
    }
  });

  test('PATCH /api/v1/admin/settings rejects manual pwaBaseDomain edits when native TLS is enabled', async () => {
    const store = new SqliteStore({
      seed: { allowSignup: false, maxNetworksPerUser: 3, defaultMaxPeers: 8, relayRateKbps: 1024 },
    });
    const admin = await store.createUser({
      email: 'admin@local',
      passwordHash: await hashPassword('StrongAdminPassword#2026'),
      role: 'admin',
    });
    assert.ok(admin.id);
    const fakeTls = {
      getRuntimeFlags: () => ({
        tlsEnabled: true,
        activeCertExpired: false,
        activeCertExpiringSoon: false,
        reloadFailed: false,
      }),
      getStatus: async () => ({
        enabled: true,
        running: true,
        certFile: 'fullchain.pem',
        keyFile: 'privkey.pem',
        certExists: true,
        keyExists: true,
        writable: true,
        source: 'managed',
        subject: 'CN=zr.example.com',
        san: ['zr.example.com', '*.zr.example.com'],
        notBefore: null,
        notAfter: null,
        fingerprintSha256: null,
        expired: false,
        expiringSoon: false,
        reloadError: null,
        certSource: 'file',
        suggestedHttpsUrl: null,
      }),
      putCertificate: async () => { throw new Error('unused'); },
      updateSettings: async () => { throw new Error('unused'); },
      reload: async () => { throw new Error('unused'); },
    };
    const server = createGatewayApiServer({
      store,
      masterKey: deriveMasterKeyFromSecret('tls-locked-base-secret'),
      publicUrl: 'https://zr.example.com:19393',
      tls: fakeTls,
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const base = `http://127.0.0.1:${server.address().port}`;
    try {
      const loginRes = await apiJson(base, 'POST', '/api/v1/auth/login', {
        body: { email: 'admin@local', password: 'StrongAdminPassword#2026' },
      });
      const cookie = loginRes.cookie;
      const blocked = await apiJson(base, 'PATCH', '/api/v1/admin/settings', {
        cookie,
        body: { pwaBaseDomain: 'other.example.com' },
      });
      assert.equal(blocked.status, 400);
      assert.equal(blocked.json.error.code, 'PWA_BASE_DOMAIN_TLS_LOCKED');

      const allowed = await apiJson(base, 'PATCH', '/api/v1/admin/settings', {
        cookie,
        body: { pwaAllowUserSubdomain: false },
      });
      assert.equal(allowed.status, 200);
      assert.equal(allowed.json.data.pwaAllowUserSubdomain, false);
    } finally {
      await new Promise((resolve) => server.close(() => resolve()));
      await store.close();
    }
  });

  test('ConsoleClient calls verifyAdminPwaTunnel & patchMember({ pwaSubdomain })', async () => {
    const calls = [];
    const client = new ConsoleClient({
      fetchImpl: async (url, init = {}) => {
        calls.push({ url, init });
        return {
          status: 200,
          json: async () => ({
            ok: true,
            data: url.includes('verify')
              ? { verified: true, fqdn: 'zr-probe-1234.zr.example.com', baseDomain: 'zr.example.com', verifiedAt: '2026-12-10T00:00:00.000Z' }
              : { member: { nodeId: 'aabbccdd', pwaSubdomain: 'studio' } },
          }),
        };
      },
    });
    const verified = await client.verifyAdminPwaTunnel('zr.example.com');
    assert.equal(verified.verified, true);
    assert.equal(calls[0].url, '/api/v1/admin/pwa-tunnel/verify');
    assert.deepEqual(JSON.parse(calls[0].init.body), { baseDomain: 'zr.example.com' });

    await client.patchMember('net1', 'aabbccdd', { pwaSubdomain: 'studio' });
    assert.equal(calls[1].url, '/api/v1/networks/net1/members/aabbccdd');
    assert.deepEqual(JSON.parse(calls[1].init.body), { pwaSubdomain: 'studio' });
  });

  test('ConsoleClient.mintDevicePwaGrant & qrPngDataUrl produce QR login payload', async () => {
    const calls = [];
    const client = new ConsoleClient({
      fetchImpl: async (url, init = {}) => {
        calls.push({ url, init });
        return {
          status: 201,
          json: async () => ({
            ok: true,
            data: {
              grantId: '0123456789abcdef01234567',
              routeId: '0011223344556677',
              fqdn: 'studio.zr.example.com',
              publicUrl: 'https://studio.zr.example.com',
              token: 'a'.repeat(48),
              loginUrl: `https://studio.zr.example.com/lan-gate/hosted/redeem?grant=${'a'.repeat(48)}`,
              autoApprove: false,
              expiresAt: '2026-12-10T00:05:00.000Z',
            },
          }),
        };
      },
    });
    const grant = await client.mintDevicePwaGrant('net1', 'aabbccdd', { autoApprove: false });
    assert.equal(calls[0].url, '/api/v1/networks/net1/members/aabbccdd/pwa-grant');
    assert.deepEqual(JSON.parse(calls[0].init.body), { autoApprove: false });
    assert.equal(grant.autoApprove, false);

    const pngUrl = qrPngDataUrl(grant.loginUrl, { scale: 6, margin: 3 });
    assert.ok(typeof pngUrl === 'string' && pngUrl.startsWith('data:image/png;base64,'));
    const rawPng = Buffer.from(pngUrl.slice('data:image/png;base64,'.length), 'base64');
    assert.deepEqual([...rawPng.subarray(0, 8)], [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  });

  test('PwaGrantStore lifecycle: single-use redeem, route check, expiry, revokeMember, revokeNetwork', () => {
    const store = new PwaGrantStore();
    const g1 = store.createGrant({
      routeId: 'route-1',
      networkId: 'net-a',
      nodeId: 'node-1',
      ownerId: 'user-1',
      autoApprove: true,
      deviceLabel: '  iPhone  ',
      ttlMs: 1000,
      now: 10_000,
    });
    assert.equal(store.size, 1);
    assert.equal(store.redeemGrant('wrong-route', g1.rawToken, 10_100), null);
    assert.equal(store.size, 1);

    const redeemed = store.redeemGrant('route-1', g1.rawToken, 10_200);
    assert.ok(redeemed !== null);
    assert.equal(redeemed.grantId, g1.grantId);
    assert.equal(redeemed.autoApprove, true);
    assert.equal(redeemed.deviceLabel, 'iPhone');
    assert.equal(store.size, 0);
    assert.equal(store.redeemGrant('route-1', g1.rawToken, 10_300), null);

    const gExpired = store.createGrant({
      routeId: 'route-1',
      networkId: 'net-a',
      nodeId: 'node-1',
      ownerId: 'user-1',
      ttlMs: 500,
      now: 20_000,
    });
    assert.equal(store.redeemGrant('route-1', gExpired.rawToken, 20_500), null);

    const gKeep = store.createGrant({
      routeId: 'route-2',
      networkId: 'net-a',
      nodeId: 'node-2',
      ownerId: 'user-1',
      now: 30_000,
    });
    const gRevoke = store.createGrant({
      routeId: 'route-1',
      networkId: 'net-a',
      nodeId: 'node-1',
      ownerId: 'user-1',
      now: 30_000,
    });
    store.revokeMember('net-a', 'node-1');
    assert.equal(store.redeemGrant('route-1', gRevoke.rawToken, 30_100), null);
    assert.ok(store.redeemGrant('route-2', gKeep.rawToken, 30_100) !== null);

    const gNet = store.createGrant({
      routeId: 'route-3',
      networkId: 'net-b',
      nodeId: 'node-3',
      ownerId: 'user-1',
      now: 40_000,
    });
    store.revokeNetwork('net-b');
    assert.equal(store.redeemGrant('route-3', gNet.rawToken, 40_100), null);
  });

  test('POST /pwa-grant & /hosted-pwa/grants/redeem enforce readiness, online status, single-use, and member revocation', async () => {
    const dataDir = fs.mkdtempSync(path.join(TMP_ROOT, 'grant-gw-'));
    const gw = await startGateway({
      port: 0,
      udpAltPort: 0,
      dataDir,
      certDir: path.join(dataDir, 'certs'),
      adminUser: 'admin@local',
      adminPassword: 'StrongAdminPassword#2026',
      allowSignup: false,
      maxNetworksPerUser: 5,
      defaultMaxPeers: 8,
      relayRateKbps: 10240,
      publicUrl: 'https://zr.example.com',
    });

    let peerConn = null;
    try {
      const login = await apiJson(gw.base, 'POST', '/api/v1/auth/login', {
        body: { email: 'admin@local', password: 'StrongAdminPassword#2026' },
      });
      const cookie = login.cookie;
      const netRes = await apiJson(gw.base, 'POST', '/api/v1/networks', {
        cookie,
        body: { name: 'Grant Net', admissionMode: 'both', maxPeers: 8 },
      });
      const rotRes = await apiJson(gw.base, 'POST', `/api/v1/networks/${netRes.json.data.id}/rotate-key`, {
        cookie,
        body: { inviteMaxUses: 4, inviteTtlHours: 1 },
      });
      const net = rotRes.json.data;
      const peerId = generatePeerIdentity();
      const routeId = deriveHostedRouteId(net.id, peerId.nodeId);

      // Connect peer briefly to register, then disconnect before tunnel is configured
      peerConn = await connectWs(`ws://127.0.0.1:${gw.port}/peer/v1/ws`);
      const challenge = await peerConn.nextJson();
      const authTs = Date.now();
      peerConn.ws.send(JSON.stringify({
        type: 'auth',
        networkId: net.id,
        nodeId: peerId.nodeId,
        publicKeyHex: peerId.publicKeyHex,
        timestamp: authTs,
        signatureHex: peerId.signChallenge(net.id, challenge.challengeHex, authTs),
        name: 'Desktop Grant',
        joinKeyProofHex: createHmac('sha256', Buffer.from(net.joinKey, 'utf8'))
          .update(`zr-join-v1|${net.id}|${peerId.nodeId}|${challenge.challengeHex}`)
          .digest('hex'),
      }));
      const welcome = await peerConn.nextJson();
      assert.equal(welcome.type, 'welcome');

      // Tunnel unconfigured -> 409 PWA_TUNNEL_NOT_READY
      const notReady = await apiJson(gw.base, 'POST', `/api/v1/networks/${net.id}/members/${peerId.nodeId}/pwa-grant`, {
        cookie,
        body: { autoApprove: true },
      });
      assert.equal(notReady.status, 409);
      assert.equal(notReady.json.error.code, 'PWA_TUNNEL_NOT_READY');

      // Enable wildcard domain & mark verified
      await apiJson(gw.base, 'PATCH', '/api/v1/admin/settings', {
        cookie,
        body: { pwaTunnelEnabled: true, pwaBaseDomain: 'zr.example.com' },
      });
      await gw.store.updateExtendedSettings({
        pwaExternalProxyVerifiedBase: 'zr.example.com',
        pwaExternalProxyVerifiedAt: new Date().toISOString(),
      });

      // Disconnect peer -> 409 PEER_OFFLINE
      peerConn.ws.close();
      peerConn = null;
      await waitFor(async () => {
        const topo = await apiJson(gw.base, 'GET', `/api/v1/networks/${net.id}/topology`, { cookie });
        return topo.json?.data?.members?.find((m) => m.nodeId === peerId.nodeId)?.online === false;
      }, 5000);
      const offlineGrant = await apiJson(gw.base, 'POST', `/api/v1/networks/${net.id}/members/${peerId.nodeId}/pwa-grant`, {
        cookie,
        body: { autoApprove: true },
      });
      assert.equal(offlineGrant.status, 409);
      assert.equal(offlineGrant.json.error.code, 'PEER_OFFLINE');

      // Reconnect peer -> mint grant succeeds (201), peer redeems once (200), replay fails (404)
      peerConn = await connectWs(`ws://127.0.0.1:${gw.port}/peer/v1/ws`);
      const c2 = await peerConn.nextJson();
      const ts2 = Date.now();
      peerConn.ws.send(JSON.stringify({
        type: 'auth',
        networkId: net.id,
        nodeId: peerId.nodeId,
        publicKeyHex: peerId.publicKeyHex,
        timestamp: ts2,
        signatureHex: peerId.signChallenge(net.id, c2.challengeHex, ts2),
        name: 'Desktop Grant',
      }));
      assert.equal((await peerConn.nextJson()).type, 'welcome');

      const minted = await apiJson(gw.base, 'POST', `/api/v1/networks/${net.id}/members/${peerId.nodeId}/pwa-grant`, {
        cookie,
        body: { autoApprove: false, deviceLabel: 'Phone' },
      });
      assert.equal(minted.status, 201);
      assert.equal(minted.json.data.routeId, routeId);
      assert.equal(minted.json.data.autoApprove, false);
      assert.ok(minted.json.data.loginUrl.endsWith(`/lan-gate/hosted/redeem?grant=${encodeURIComponent(minted.json.data.token)}`));

      const redeemPath = '/api/v1/hosted-pwa/grants/redeem';
      const rTs1 = Date.now();
      const redeemed = await apiJson(gw.base, 'POST', redeemPath, {
        headers: {
          'x-zr-network-id': net.id,
          'x-zr-node-id': peerId.nodeId,
          'x-zr-timestamp': String(rTs1),
          'x-zr-signature': peerId.signHostedAuth(net.id, 'POST', redeemPath, rTs1),
        },
        body: { routeId, token: minted.json.data.token },
      });
      assert.equal(redeemed.status, 200);
      assert.equal(redeemed.json.data.grantId, minted.json.data.grantId);
      assert.equal(redeemed.json.data.autoApprove, false);
      assert.equal(redeemed.json.data.deviceLabel, 'Phone');

      const rTs2 = Date.now();
      const replay = await apiJson(gw.base, 'POST', redeemPath, {
        headers: {
          'x-zr-network-id': net.id,
          'x-zr-node-id': peerId.nodeId,
          'x-zr-timestamp': String(rTs2),
          'x-zr-signature': peerId.signHostedAuth(net.id, 'POST', redeemPath, rTs2),
        },
        body: { routeId, token: minted.json.data.token },
      });
      assert.equal(replay.status, 404);

      // Pause member -> outstanding grants invalidated before redeem
      const minted2 = await apiJson(gw.base, 'POST', `/api/v1/networks/${net.id}/members/${peerId.nodeId}/pwa-grant`, {
        cookie,
        body: { autoApprove: true },
      });
      assert.equal(minted2.status, 201);
      await apiJson(gw.base, 'POST', `/api/v1/networks/${net.id}/members/${peerId.nodeId}/pause`, { cookie, body: {} });
      await apiJson(gw.base, 'POST', `/api/v1/networks/${net.id}/members/${peerId.nodeId}/resume`, { cookie, body: {} });
      const rTs3 = Date.now();
      const afterPauseRedeem = await apiJson(gw.base, 'POST', redeemPath, {
        headers: {
          'x-zr-network-id': net.id,
          'x-zr-node-id': peerId.nodeId,
          'x-zr-timestamp': String(rTs3),
          'x-zr-signature': peerId.signHostedAuth(net.id, 'POST', redeemPath, rTs3),
        },
        body: { routeId, token: minted2.json.data.token },
      });
      assert.equal(afterPauseRedeem.status, 404);
    } finally {
      peerConn?.ws.close();
      await gw.close();
    }
  });

  test('startGateway({ builtInPwaTunnel: false }) omits built-in tunnel routes and runtime/topology fields', async () => {
    const dataDir = fs.mkdtempSync(path.join(TMP_ROOT, 'optout-gw-'));
    const gw = await startGateway(
      {
        port: 0,
        udpAltPort: 0,
        dataDir,
        certDir: path.join(dataDir, 'certs'),
        adminUser: 'admin@local',
        adminPassword: 'StrongAdminPassword#2026',
        allowSignup: false,
        maxNetworksPerUser: 5,
        defaultMaxPeers: 8,
        relayRateKbps: 10240,
        publicUrl: 'https://zr.example.com',
      },
      { builtInPwaTunnel: false },
    );

    try {
      const login = await apiJson(gw.base, 'POST', '/api/v1/auth/login', {
        body: { email: 'admin@local', password: 'StrongAdminPassword#2026' },
      });
      const cookie = login.cookie;
      const runtime = await apiJson(gw.base, 'GET', '/api/v1/admin/runtime', { cookie });
      assert.equal(runtime.status, 200);
      assert.equal('pwaTunnel' in runtime.json.data, false);

      const netRes = await apiJson(gw.base, 'POST', '/api/v1/networks', {
        cookie,
        body: { name: 'Opt-Out Net', admissionMode: 'both', maxPeers: 8 },
      });
      const netId = netRes.json.data.id;
      const topo = await apiJson(gw.base, 'GET', `/api/v1/networks/${netId}/topology`, { cookie });
      assert.equal(topo.status, 200);
      assert.equal('pwaTunnel' in topo.json.data, false);

      const hostedStatus = await apiJson(gw.base, 'GET', '/api/v1/hosted-pwa/status?routeId=0000000000000000');
      assert.equal(hostedStatus.status, 404);

      const verifyRes = await apiJson(gw.base, 'POST', '/api/v1/admin/pwa-tunnel/verify', { cookie, body: {} });
      assert.equal(verifyRes.status, 404);

      const mintRes = await apiJson(gw.base, 'POST', `/api/v1/networks/${netId}/members/aabbccdd/pwa-grant`, {
        cookie,
        body: { autoApprove: true },
      });
      assert.equal(mintRes.status, 404);

      const patchSub = await apiJson(gw.base, 'PATCH', `/api/v1/networks/${netId}/members/aabbccdd`, {
        cookie,
        body: { pwaSubdomain: 'mac' },
      });
      assert.equal(patchSub.status, 404);
    } finally {
      await gw.close();
    }
  });
});

describe('Review R2-R4 Regressions: Authoritative Public URL, Dual-Port Isolation, QR Capacity & Stale UI Guards', () => {
  test('Finding #2 / R3 #1: authoritative publicUrl isolation across two networks and alternating entry ports', async () => {
    const store = new SqliteStore({
      seed: { allowSignup: false, maxNetworksPerUser: 3, defaultMaxPeers: 8, relayRateKbps: 1024 },
    });
    const fakeTls = {
      getRuntimeFlags: () => ({
        tlsEnabled: true,
        activeCertExpired: false,
        activeCertExpiringSoon: false,
        reloadFailed: false,
      }),
      getActiveCertSan: () => ['gw.example.test', '*.gw.example.test'],
    };
    const fakeExternalTls = {
      getRuntimeFlags: () => ({
        tlsEnabled: false,
        activeCertExpired: false,
        activeCertExpiringSoon: false,
        reloadFailed: false,
      }),
      getActiveCertSan: () => [],
    };
    try {
      await store.updateExtendedSettings({ pwaTunnelEnabled: true, pwaBaseDomain: 'proxy.example.test' });
      const bgNative = await computePwaTunnelState({
        store,
        tls: fakeTls,
        fallbackPublicPort: 19393,
      });
      assert.equal(bgNative.status, 'ready');
      assert.equal(bgNative.reason, 'ok');
      assert.equal(bgNative.publicPort, 19393);
      assert.equal(bgNative.consoleHost, null);
      assert.equal(bgNative.consoleCoveredByCert, null);

      const blankExternal = await computePwaTunnelState({
        store,
        tls: fakeExternalTls,
        fallbackPublicPort: 19393,
      });
      assert.equal(blankExternal.status, 'misconfigured');
      assert.equal(blankExternal.reason, 'http_public_url');

      await store.updateExtendedSettings({ publicUrl: 'https://gw.example.test:24443' });
      const explicitNative = await computePwaTunnelState({
        store,
        tls: fakeTls,
        fallbackPublicPort: 19393,
      });
      assert.equal(explicitNative.status, 'ready');
      assert.equal(explicitNative.publicPort, 24443);
      assert.equal(explicitNative.consoleHost, 'gw.example.test');
      assert.equal(explicitNative.consoleCoveredByCert, true);

      const explicitHttp = evaluatePwaTunnelState({
        pwaTunnelEnabled: true,
        pwaBaseDomain: null,
        pwaAllowUserSubdomain: true,
        pwaExternalProxyVerifiedBase: null,
        pwaExternalProxyVerifiedAt: null,
        effectivePublicUrl: 'http://gw.example.test:19393',
        fallbackPublicPort: 19393,
        tlsEnabled: true,
        certSan: ['gw.example.test', '*.gw.example.test'],
      });
      assert.equal(explicitHttp.status, 'misconfigured');
      assert.equal(explicitHttp.reason, 'http_public_url');
    } finally {
      await store.close();
    }

    const connectAuthedPeer = async (wsBase, netId, joinKey, name, tls) => {
      const id = generatePeerIdentity();
      const routeId = deriveHostedRouteId(netId, id.nodeId);
      const conn = await connectWs(`${wsBase}/peer/v1/ws`, tls ? { rejectUnauthorized: false } : {});
      const ch = await conn.nextJson();
      const ts = Date.now();
      conn.ws.send(JSON.stringify({
        type: 'auth',
        networkId: netId,
        nodeId: id.nodeId,
        publicKeyHex: id.publicKeyHex,
        timestamp: ts,
        signatureHex: id.signChallenge(netId, ch.challengeHex, ts),
        name,
        joinKeyProofHex: createHmac('sha256', Buffer.from(joinKey, 'utf8'))
          .update(`zr-join-v1|${netId}|${id.nodeId}|${ch.challengeHex}`)
          .digest('hex'),
      }));
      const welcome = await conn.nextJson();
      assert.equal(welcome.type, 'welcome');
      assert.equal(welcome.status, 'authorized');
      return { id, routeId, conn };
    };

    // Scenario 1: Native TLS with blank publicUrl -> locked to listener port, then explicit :24443 across alternating ports
    const dataDir = fs.mkdtempSync(path.join(TMP_ROOT, 'native-multi-port-'));
    const cert = generateSanCert({
      cn: 'gw.example.test',
      san: 'DNS:gw.example.test,DNS:*.gw.example.test,IP:127.0.0.1',
    });
    const gw = await startGateway({
      port: 0,
      udpAltPort: 0,
      dataDir,
      certDir: path.join(dataDir, 'certs'),
      adminUser: 'admin@local',
      adminPassword: 'StrongAdminPassword#2026',
      allowSignup: false,
      maxNetworksPerUser: 5,
      defaultMaxPeers: 8,
      relayRateKbps: 10240,
    });
    let peerA = null;
    let peerB = null;
    try {
      await gw.store.createUser({
        email: 'alice@example.com',
        passwordHash: await hashPassword('StrongAlicePassword#2026'),
        role: 'user',
      });
      await gw.store.createUser({
        email: 'bob@example.com',
        passwordHash: await hashPassword('StrongBobPassword#2026'),
        role: 'user',
      });
      const adminCookie = (await apiJson(gw.base, 'POST', '/api/v1/auth/login', {
        body: { email: 'admin@local', password: 'StrongAdminPassword#2026' },
      })).cookie;
      const aliceCookie = (await apiJson(gw.base, 'POST', '/api/v1/auth/login', {
        body: { email: 'alice@example.com', password: 'StrongAlicePassword#2026' },
      })).cookie;
      const bobCookie = (await apiJson(gw.base, 'POST', '/api/v1/auth/login', {
        body: { email: 'bob@example.com', password: 'StrongBobPassword#2026' },
      })).cookie;

      const netARot = await apiJson(
        gw.base,
        'POST',
        `/api/v1/networks/${(await apiJson(gw.base, 'POST', '/api/v1/networks', { cookie: aliceCookie, body: { name: 'Alice Net', admissionMode: 'both', maxPeers: 8 } })).json.data.id}/rotate-key`,
        { cookie: aliceCookie, body: { inviteMaxUses: 10, inviteTtlHours: 1 } },
      );
      const netA = netARot.json.data;
      const netBRot = await apiJson(
        gw.base,
        'POST',
        `/api/v1/networks/${(await apiJson(gw.base, 'POST', '/api/v1/networks', { cookie: bobCookie, body: { name: 'Bob Net', admissionMode: 'both', maxPeers: 8 } })).json.data.id}/rotate-key`,
        { cookie: bobCookie, body: { inviteMaxUses: 10, inviteTtlHours: 1 } },
      );
      const netB = netBRot.json.data;

      await apiJson(gw.base, 'PUT', '/api/v1/admin/tls/certificate', {
        cookie: adminCookie,
        body: { certPem: cert.certPem, keyPem: cert.keyPem, enableTls: true },
      });
      const tlsBase = `https://127.0.0.1:${gw.port}`;
      const wssBase = `wss://127.0.0.1:${gw.port}`;
      await apiJson(tlsBase, 'PATCH', '/api/v1/admin/settings', {
        cookie: adminCookie,
        body: { pwaTunnelEnabled: true },
        rejectUnauthorized: false,
      });

      peerA = await connectAuthedPeer(wssBase, netA.id, netA.joinKey, 'Alice Mac', true);
      peerB = await connectAuthedPeer(wssBase, netB.id, netB.joinKey, 'Bob Mac', true);

      const expectedBlankUrlA = `https://d-${peerA.routeId}.gw.example.test:${gw.port}`;
      const expectedBlankUrlB = `https://d-${peerB.routeId}.gw.example.test:${gw.port}`;

      const queryAssign = async (peer, netId, hostHeader) => {
        const ts = Date.now();
        const pathname = '/api/v1/hosted-pwa/assignment';
        return apiJson(tlsBase, 'GET', pathname, {
          headers: {
            host: hostHeader,
            'x-zr-network-id': netId,
            'x-zr-node-id': peer.id.nodeId,
            'x-zr-timestamp': String(ts),
            'x-zr-signature': peer.id.signHostedAuth(netId, 'GET', pathname, ts),
          },
          rejectUnauthorized: false,
        });
      };

      const assertBlankPortInvariant = async (requestHost) => {
        const bgA = await gw.hub.renderTopology(netA.id);
        assert.equal(bgA?.pwaTunnel?.status, 'ready');
        assert.equal(bgA?.pwaTunnel?.consoleHost, null);
        assert.equal(bgA?.pwaTunnel?.publicPort, gw.port);
        assert.equal(bgA?.members[0]?.pwaUrl, expectedBlankUrlA);

        const httpA = await apiJson(tlsBase, 'GET', `/api/v1/networks/${netA.id}/topology`, {
          cookie: aliceCookie,
          headers: { host: requestHost },
          rejectUnauthorized: false,
        });
        assert.equal(httpA.json.data.pwaTunnel.publicPort, gw.port);
        assert.equal(httpA.json.data.pwaTunnel.consoleHost, null);
        assert.equal(httpA.json.data.members[0].pwaUrl, expectedBlankUrlA);

        const grantA = await apiJson(tlsBase, 'POST', `/api/v1/networks/${netA.id}/members/${peerA.id.nodeId}/pwa-grant`, {
          cookie: aliceCookie,
          headers: { host: requestHost, origin: `https://${requestHost}` },
          body: { autoApprove: true },
          rejectUnauthorized: false,
        });
        assert.equal(grantA.status, 201);
        assert.equal(grantA.json.data.publicUrl, expectedBlankUrlA);

        const assignA = await queryAssign(peerA, netA.id, requestHost);
        assert.equal(assignA.status, 200);
        assert.equal(assignA.json.data.publicUrl, expectedBlankUrlA);
        assert.equal(
          assignA.json.data.statusUrl,
          `https://gw.example.test:${gw.port}/api/v1/hosted-pwa/status?routeId=${peerA.routeId}`,
        );
      };

      await assertBlankPortInvariant(`gw.example.test:${gw.port}`);

      // Alternating authenticated user/peer/admin and anonymous spoof requests across :24443 and :gw.port must NEVER alter netA
      for (const entryHost of ['gw.example.test:24443', `gw.example.test:${gw.port}`, 'gw.example.test:24443']) {
        await apiJson(tlsBase, 'GET', `/api/v1/networks/${netB.id}/topology`, {
          cookie: bobCookie,
          headers: { host: entryHost },
          rejectUnauthorized: false,
        });
        const bobAssign = await queryAssign(peerB, netB.id, entryHost);
        assert.equal(bobAssign.json.data.publicUrl, expectedBlankUrlB);
        const rt = await apiJson(tlsBase, 'GET', '/api/v1/admin/runtime', {
          cookie: adminCookie,
          headers: { host: entryHost },
          rejectUnauthorized: false,
        });
        assert.equal(rt.json.data.pwaTunnel.publicPort, gw.port);
        assert.equal(rt.json.data.pwaTunnel.consoleHost, null);
        assert.equal(rt.json.data.pwaTunnel.consoleCoveredByCert, null);
        await apiJson(tlsBase, 'GET', '/', {
          headers: { host: 'evil.example.test:9999', 'x-forwarded-proto': 'https' },
          rejectUnauthorized: false,
        });
        await assertBlankPortInvariant(`gw.example.test:${gw.port}`);
      }

      // Admin pins explicit external HTTPS URL -> both networks switch to :24443 and remain immune to LAN/WAN alternating access
      await apiJson(tlsBase, 'PATCH', '/api/v1/admin/settings', {
        cookie: adminCookie,
        headers: { host: `gw.example.test:${gw.port}`, origin: `https://gw.example.test:${gw.port}` },
        body: { publicUrl: 'https://gw.example.test:24443' },
        rejectUnauthorized: false,
      });

      const expectedExplicitUrlA = `https://d-${peerA.routeId}.gw.example.test:24443`;
      const expectedExplicitUrlB = `https://d-${peerB.routeId}.gw.example.test:24443`;
      for (const entryHost of [`gw.example.test:${gw.port}`, 'gw.example.test:24443', `lan.example.test:${gw.port}`]) {
        await apiJson(tlsBase, 'GET', `/api/v1/networks/${netB.id}/topology`, {
          cookie: bobCookie,
          headers: { host: entryHost },
          rejectUnauthorized: false,
        });
        await queryAssign(peerB, netB.id, entryHost);
        const rtExplicit = await apiJson(tlsBase, 'GET', '/api/v1/admin/runtime', {
          cookie: adminCookie,
          headers: { host: entryHost },
          rejectUnauthorized: false,
        });
        assert.equal(rtExplicit.json.data.pwaTunnel.publicPort, 24443);
        assert.equal(rtExplicit.json.data.pwaTunnel.consoleCoveredByCert, true);

        const bgA = await gw.hub.renderTopology(netA.id);
        const bgB = await gw.hub.renderTopology(netB.id);
        assert.equal(bgA?.pwaTunnel?.publicPort, 24443);
        assert.equal(bgB?.pwaTunnel?.publicPort, 24443);
        assert.equal(bgA?.members[0]?.pwaUrl, expectedExplicitUrlA);
        assert.equal(bgB?.members[0]?.pwaUrl, expectedExplicitUrlB);

        const httpA = await apiJson(tlsBase, 'GET', `/api/v1/networks/${netA.id}/topology`, {
          cookie: aliceCookie,
          headers: { host: entryHost },
          rejectUnauthorized: false,
        });
        assert.equal(httpA.json.data.pwaTunnel.publicPort, 24443);
        assert.equal(httpA.json.data.members[0].pwaUrl, expectedExplicitUrlA);

        const grantA = await apiJson(tlsBase, 'POST', `/api/v1/networks/${netA.id}/members/${peerA.id.nodeId}/pwa-grant`, {
          cookie: aliceCookie,
          headers: { host: entryHost, origin: `https://${entryHost}` },
          body: { autoApprove: true },
          rejectUnauthorized: false,
        });
        assert.equal(grantA.json.data.publicUrl, expectedExplicitUrlA);
        assert.equal((await queryAssign(peerA, netA.id, entryHost)).json.data.publicUrl, expectedExplicitUrlA);
      }
    } finally {
      if (peerA !== null) await peerA.conn.close().catch(() => {});
      if (peerB !== null) await peerB.conn.close().catch(() => {});
      await gw.close();
    }

    // Scenario 2: External reverse-proxy mode requires explicit HTTPS publicUrl and resists X-Forwarded-Proto/Host drift
    const proxyDir = fs.mkdtempSync(path.join(TMP_ROOT, 'ext-proxy-authoritative-'));
    const gwExt = await startGateway({
      port: 0,
      udpAltPort: 0,
      dataDir: proxyDir,
      certDir: path.join(proxyDir, 'certs'),
      adminUser: 'admin@local',
      adminPassword: 'StrongAdminPassword#2026',
      allowSignup: false,
      maxNetworksPerUser: 5,
      defaultMaxPeers: 8,
      relayRateKbps: 10240,
      trustedProxies: ['127.0.0.1'],
      pwaBaseDomain: 'proxy.example.test',
    });
    let extPeerA = null;
    let extPeerB = null;
    try {
      await gwExt.store.createUser({
        email: 'alice@example.com',
        passwordHash: await hashPassword('StrongAlicePassword#2026'),
        role: 'user',
      });
      await gwExt.store.createUser({
        email: 'bob@example.com',
        passwordHash: await hashPassword('StrongBobPassword#2026'),
        role: 'user',
      });
      const adminCookie = (await apiJson(gwExt.base, 'POST', '/api/v1/auth/login', {
        body: { email: 'admin@local', password: 'StrongAdminPassword#2026' },
      })).cookie;
      const aliceCookie = (await apiJson(gwExt.base, 'POST', '/api/v1/auth/login', {
        body: { email: 'alice@example.com', password: 'StrongAlicePassword#2026' },
      })).cookie;
      const bobCookie = (await apiJson(gwExt.base, 'POST', '/api/v1/auth/login', {
        body: { email: 'bob@example.com', password: 'StrongBobPassword#2026' },
      })).cookie;

      const netA = (await apiJson(
        gwExt.base,
        'POST',
        `/api/v1/networks/${(await apiJson(gwExt.base, 'POST', '/api/v1/networks', { cookie: aliceCookie, body: { name: 'Proxy A', admissionMode: 'both', maxPeers: 8 } })).json.data.id}/rotate-key`,
        { cookie: aliceCookie, body: { inviteMaxUses: 10, inviteTtlHours: 1 } },
      )).json.data;
      const netB = (await apiJson(
        gwExt.base,
        'POST',
        `/api/v1/networks/${(await apiJson(gwExt.base, 'POST', '/api/v1/networks', { cookie: bobCookie, body: { name: 'Proxy B', admissionMode: 'both', maxPeers: 8 } })).json.data.id}/rotate-key`,
        { cookie: bobCookie, body: { inviteMaxUses: 10, inviteTtlHours: 1 } },
      )).json.data;

      const wsBase = `ws://127.0.0.1:${gwExt.port}`;
      extPeerA = await connectAuthedPeer(wsBase, netA.id, netA.joinKey, 'Ext A', false);
      extPeerB = await connectAuthedPeer(wsBase, netB.id, netB.joinKey, 'Ext B', false);

      // Even authenticated X-Forwarded-Proto=https + Host does NOT flip blank publicUrl into ready
      await apiJson(gwExt.base, 'GET', `/api/v1/networks/${netB.id}/topology`, {
        cookie: bobCookie,
        headers: { host: 'console.proxy.example.test:19393', 'x-forwarded-proto': 'https' },
      });
      const tsB = Date.now();
      await apiJson(gwExt.base, 'GET', '/api/v1/hosted-pwa/assignment', {
        headers: {
          host: 'console.proxy.example.test:24443',
          'x-forwarded-proto': 'https',
          'x-zr-network-id': netB.id,
          'x-zr-node-id': extPeerB.id.nodeId,
          'x-zr-timestamp': String(tsB),
          'x-zr-signature': extPeerB.id.signHostedAuth(netB.id, 'GET', '/api/v1/hosted-pwa/assignment', tsB),
        },
      });
      assert.equal((await gwExt.hub.renderTopology(netA.id))?.pwaTunnel?.reason, 'http_public_url');
      assert.equal(
        (await apiJson(gwExt.base, 'GET', `/api/v1/networks/${netA.id}/topology`, { cookie: aliceCookie })).json.data.pwaTunnel.reason,
        'http_public_url',
      );
      assert.equal(
        (await apiJson(gwExt.base, 'GET', '/api/v1/admin/runtime', { cookie: adminCookie })).json.data.pwaTunnel.reason,
        'http_public_url',
      );

      // Admin configures explicit external HTTPS URL -> pinned across alternating port accesses
      await apiJson(gwExt.base, 'PATCH', '/api/v1/admin/settings', {
        cookie: adminCookie,
        body: { publicUrl: 'https://console.proxy.example.test:24443' },
      });
      const expectedExtA = `https://d-${extPeerA.routeId}.proxy.example.test:24443`;
      const expectedExtB = `https://d-${extPeerB.routeId}.proxy.example.test:24443`;

      for (const reqHost of ['console.proxy.example.test:19393', 'console.proxy.example.test:24443']) {
        await apiJson(gwExt.base, 'GET', `/api/v1/networks/${netB.id}/topology`, {
          cookie: bobCookie,
          headers: { host: reqHost, 'x-forwarded-proto': 'https' },
        });
        const bgA = await gwExt.hub.renderTopology(netA.id);
        const bgB = await gwExt.hub.renderTopology(netB.id);
        assert.equal(bgA?.pwaTunnel?.status, 'ready');
        assert.equal(bgA?.pwaTunnel?.consoleHost, 'console.proxy.example.test');
        assert.equal(bgA?.pwaTunnel?.publicPort, 24443);
        assert.equal(bgA?.members[0]?.pwaUrl, expectedExtA);
        assert.equal(bgB?.members[0]?.pwaUrl, expectedExtB);

        const grantA = await apiJson(gwExt.base, 'POST', `/api/v1/networks/${netA.id}/members/${extPeerA.id.nodeId}/pwa-grant`, {
          cookie: aliceCookie,
          headers: { host: reqHost, origin: `https://${reqHost}`, 'x-forwarded-proto': 'https' },
          body: { autoApprove: true },
        });
        assert.equal(grantA.status, 201);
        assert.equal(grantA.json.data.publicUrl, expectedExtA);
      }

      const unknownSubRes = await apiJson(gwExt.base, 'GET', '/', {
        headers: { host: 'unknown.proxy.example.test:24443', 'x-forwarded-proto': 'https' },
      });
      assert.equal(unknownSubRes.status, 404);
      assert.ok(unknownSubRes.text.includes('Device Not Found'));

      const consoleHitRes = await apiJson(gwExt.base, 'GET', '/api/v1/auth/me', {
        cookie: aliceCookie,
        headers: { host: 'console.proxy.example.test:24443', 'x-forwarded-proto': 'https' },
      });
      assert.equal(consoleHitRes.status, 200);
    } finally {
      if (extPeerA !== null) await extPeerA.conn.close().catch(() => {});
      if (extPeerB !== null) await extPeerB.conn.close().catch(() => {});
      await gwExt.close();
    }
  });

  test('Finding #3: qrMatrix/qrPngDataUrl support versions 9-13 (up to 425 bytes) and return null at 426', () => {
    assert.ok(LOCALES.zh['devices.pwaQrTooLongHint'] && LOCALES.en['devices.pwaQrTooLongHint']);
    const expectedSizes = [
      [195, 53],
      [230, 53],
      [250, 57],
      [300, 61],
      [346, 65],
      [425, 69],
    ];
    for (const [len, modules] of expectedSizes) {
      const prefix = 'https://sub.example.test/lan-gate/hosted/redeem?grant=';
      const payload = `${prefix}${'a'.repeat(len - prefix.length)}`;
      assert.equal(payload.length, len);
      const matrix = qrMatrix(payload);
      assert.ok(matrix !== null, `expected matrix for ${len} bytes`);
      assert.equal(matrix.length, modules);
      const pngUrl = qrPngDataUrl(payload, { scale: 6, margin: 3 });
      assert.ok(typeof pngUrl === 'string' && pngUrl.startsWith('data:image/png;base64,'));
    }
    assert.equal(qrMatrix('x'.repeat(426)), null);
    assert.equal(qrPngDataUrl('x'.repeat(426), { scale: 6, margin: 3 }), null);
  });

  test('Finding #1: DeviceDetail keys PwaMobileCard by network/device/URL and stale mint resolves cleanly without overwriting B', async (t) => {
    const gatewayRoot = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
    const localReq = createRequire(path.join(gatewayRoot, 'package.json'));
    const cache = new Map();

    // Minimal deterministic React hook runtime to drive PwaMobileCard async transitions cleanly
    let hookStates = [];
    let hookIndex = 0;
    let pendingEffects = [];
    const mountedEffects = [];
    let forceRender = () => {};

    const createElement = (type, props, ...children) => ({
      type,
      props: { ...(props ?? {}), children: children.length <= 1 ? children[0] : children },
      key: props?.key ?? null,
    });
    const fakeReact = {
      createElement,
      Fragment: ({ children }) => children,
      useId: () => `id-${hookIndex++}`,
      useRef: (init) => {
        const idx = hookIndex++;
        if (hookStates[idx] === undefined) hookStates[idx] = { current: init };
        return hookStates[idx];
      },
      useState: (init) => {
        const idx = hookIndex++;
        if (hookStates[idx] === undefined) {
          hookStates[idx] = typeof init === 'function' ? init() : init;
        }
        const set = (updater) => {
          hookStates[idx] = typeof updater === 'function' ? updater(hookStates[idx]) : updater;
          forceRender();
        };
        return [hookStates[idx], set];
      },
      useMemo: (fn, deps) => {
        const idx = hookIndex++;
        const prev = hookStates[idx];
        const changed =
          prev === undefined || deps === undefined || !deps.every((d, i) => Object.is(d, prev.deps[i]));
        if (changed) {
          const value = fn();
          hookStates[idx] = { value, deps };
          return value;
        }
        return prev.value;
      },
      useEffect: (fn, deps) => {
        const idx = hookIndex++;
        const prev = mountedEffects[idx];
        const changed = prev === undefined || deps === undefined || !deps.every((d, i) => Object.is(d, prev.deps[i]));
        if (changed) {
          pendingEffects.push({ idx, fn, deps });
        }
      },
    };

    const loadTsx = (absPath) => {
      if (cache.has(absPath)) return cache.get(absPath).exports;
      const mod = new Module(absPath);
      cache.set(absPath, mod);
      mod.require = (id) => {
        if (id === 'react') return fakeReact;
        if (id === 'react/jsx-runtime') {
          const jsx = (type, props, key) => ({ type, props: props ?? {}, key: key ?? null });
          return { Fragment: fakeReact.Fragment, jsx, jsxs: jsx };
        }
        if (id.startsWith('.')) {
          const resolved = path.resolve(path.dirname(absPath), id);
          const bases = resolved.endsWith('.js') ? [resolved.slice(0, -3), resolved] : [resolved];
          for (const base of bases) {
            for (const ext of ['.tsx', '.ts', '.js']) {
              if (fs.existsSync(base + ext)) return loadTsx(base + ext);
            }
          }
        }
        return localReq(id);
      };
      const source = fs.readFileSync(absPath, 'utf8');
      const transpiled = ts.transpileModule(source, {
        compilerOptions: {
          module: ts.ModuleKind.CommonJS,
          target: ts.ScriptTarget.ES2022,
          jsx: ts.JsxEmit.ReactJSX,
          esModuleInterop: true,
        },
        fileName: absPath,
      }).outputText;
      mod._compile(transpiled, absPath);
      return mod.exports;
    };

    const { PwaMobileCard, buildPwaCardTargetKey } = loadTsx(
      path.join(gatewayRoot, 'src/web/components/PwaMobileCard.tsx'),
    );
    const { DeviceDetail } = loadTsx(path.join(gatewayRoot, 'src/web/components/DeviceDetail.tsx'));

    assert.notEqual(
      buildPwaCardTargetKey({ networkId: 'n1', nodeId: 'a', pwaUrl: 'https://a.test' }),
      buildPwaCardTargetKey({ networkId: 'n2', nodeId: 'a', pwaUrl: 'https://a.test' }),
    );
    assert.notEqual(
      buildPwaCardTargetKey({ networkId: 'n1', nodeId: 'a', pwaUrl: 'https://a.test' }),
      buildPwaCardTargetKey({ networkId: 'n1', nodeId: 'a', pwaUrl: 'https://a2.test' }),
    );

    const findNodes = (node, pred, acc = []) => {
      if (node === null || node === undefined || typeof node !== 'object') return acc;
      if (Array.isArray(node)) {
        for (const item of node) findNodes(item, pred, acc);
        return acc;
      }
      if (pred(node)) acc.push(node);
      if (node.props?.children !== undefined) findNodes(node.props.children, pred, acc);
      return acc;
    };

    // DeviceDetail binds network/device/URL composite key onto PwaMobileCard
    hookStates = [];
    hookIndex = 0;
    const detailTree = DeviceDetail({
      t: (k) => k,
      topology: {
        network: { id: 'net-1', name: 'N', admissionMode: 'both', maxPeers: 8 },
        summary: { onlineDevices: 1, pendingCount: 0, totalLiveRelayKbps: 0 },
        pending: [],
        members: [],
        links: [],
        pwaTunnel: { status: 'ready', reason: 'ok', mode: 'gateway-tls', tlsMode: 'native', baseDomain: 'example.test', suggestedBaseDomain: null, consoleHost: null, publicPort: null, allowUserSubdomain: true, tutorialUrl: 'https://example.test' },
      },
      member: {
        networkId: 'net-1',
        nodeId: 'dev-a',
        name: 'A',
        note: null,
        online: true,
        status: 'authorized',
        cumulativeRelayBytes: 0,
        pluginVersion: '1.0.0',
        natType: 'unknown',
        pwaSubdomain: null,
        pwaUrl: 'https://dev-a.example.test',
      },
      ui: { dialog: null, confirmTarget: null },
      onUi: () => {},
      busy: false,
      onBack: () => {},
      onSelectDevice: () => {},
      onMemberAction: () => {},
      onRemoveMember: () => {},
    });
    const cardEls = findNodes(detailTree, (n) => n.type === PwaMobileCard);
    assert.equal(cardEls.length, 1);
    assert.equal(cardEls[0].key, 'net-1:dev-a:https://dev-a.example.test');
    assert.equal(cardEls[0].props.networkId, 'net-1');

    // In-place prop transition in PwaMobileCard must discard in-flight mint result from A
    hookStates = [];
    hookIndex = 0;
    pendingEffects = [];
    mountedEffects.length = 0;
    if (!Object.hasOwn(globalThis, 'window')) {
      globalThis.window = { setTimeout, clearTimeout };
      t.after(() => { delete globalThis.window; });
    }

    let resolveMintA;
    let currentProps = null;
    let lastTree = null;
    const renderCard = (nextProps) => {
      currentProps = nextProps;
      hookIndex = 0;
      pendingEffects = [];
      lastTree = PwaMobileCard(currentProps);
      for (const eff of pendingEffects) {
        mountedEffects[eff.idx]?.cleanup?.();
        const cleanup = eff.fn();
        mountedEffects[eff.idx] = { deps: eff.deps, cleanup: typeof cleanup === 'function' ? cleanup : undefined };
      }
      return lastTree;
    };
    forceRender = () => {
      if (currentProps !== null) {
        hookIndex = 0;
        pendingEffects = [];
        lastTree = PwaMobileCard(currentProps);
      }
    };

    const devA = {
      networkId: 'net-1',
      nodeId: 'dev-a',
      name: 'A',
      note: null,
      online: true,
      status: 'authorized',
      cumulativeRelayBytes: 0,
      pluginVersion: '1.0.0',
      natType: 'unknown',
      pwaSubdomain: null,
      pwaUrl: 'https://dev-a.example.test',
    };
    const devB = { ...devA, nodeId: 'dev-b', name: 'B', pwaUrl: 'https://dev-b.example.test' };
    const baseProps = {
      t: (k) => k,
      networkId: 'net-1',
      pwaTunnel: { status: 'ready', reason: 'ok', mode: 'gateway-tls', tlsMode: 'native', baseDomain: 'example.test', suggestedBaseDomain: null, consoleHost: null, publicPort: null, allowUserSubdomain: true, tutorialUrl: 'https://example.test' },
      member: devA,
      onMintGrant: () => new Promise((r) => { resolveMintA = r; }),
    };

    renderCard(baseProps);
    const genBtns = findNodes(lastTree, (n) => n.type === 'button' && String(n.props?.children).includes('pwaGenerateQr'));
    assert.equal(genBtns.length, 1);
    const pendingClick = genBtns[0].props.onClick();

    renderCard({ ...baseProps, member: devB });
    resolveMintA({
      grantId: 'g1',
      routeId: 'r1',
      fqdn: 'd-r1.example.test',
      publicUrl: 'https://dev-a.example.test',
      token: 'tok-a',
      loginUrl: 'https://dev-a.example.test/demo',
      autoApprove: true,
      expiresAt: '2026-12-11T12:10:00Z',
    });
    await pendingClick;

    const displayedUrlsAfterSwitch = findNodes(lastTree, (n) => n.props?.className === 'mono pwa-mobile-url');
    assert.equal(displayedUrlsAfterSwitch.length, 0);

    // Same device receiving >425-byte link shows explicit copy fallback notice instead of broken QR
    const tooLongUrl = `https://sub.example.test/lan-gate/hosted/redeem?grant=${'z'.repeat(400)}`;
    let resolveLong;
    renderCard({
      ...baseProps,
      member: devB,
      onMintGrant: () => new Promise((r) => { resolveLong = r; }),
    });
    const genLongBtn = findNodes(lastTree, (n) => n.type === 'button' && String(n.props?.children).includes('pwaGenerateQr'))[0];
    const pLong = genLongBtn.props.onClick();
    resolveLong({
      grantId: 'g2',
      routeId: 'r2',
      fqdn: 'dev-b.example.test',
      publicUrl: 'https://dev-b.example.test',
      token: 'z'.repeat(400),
      loginUrl: tooLongUrl,
      autoApprove: true,
      expiresAt: '2026-12-11T12:10:00Z',
    });
    await pLong;

    assert.equal(findNodes(lastTree, (n) => n.props?.className === 'pwa-mobile-qr-img').length, 0);
    const fallbackHints = findNodes(
      lastTree,
      (n) => n.type === 'p' && String(n.props?.children).includes('devices.pwaQrTooLongHint'),
    );
    assert.equal(fallbackHints.length, 1);
  });

  test('PwaMobileCard copy login link waits for clipboard result and discards stale device copy', async (t) => {
    const gatewayRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
    const localReq = createRequire(path.join(gatewayRoot, 'package.json'));
    const cache = new Map();

    let hookStates = [];
    let hookIndex = 0;
    let pendingEffects = [];
    const mountedEffects = [];
    let isUnmounted = false;
    let setStateCallsAfterUnmount = 0;
    let forceRender = () => {};

    const createElement = (type, props, ...children) => ({
      type,
      props: { ...(props ?? {}), children: children.length <= 1 ? children[0] : children },
      key: props?.key ?? null,
    });
    const fakeReact = {
      createElement,
      Fragment: ({ children }) => children,
      useId: () => `id-${hookIndex++}`,
      useCallback: (fn) => fn,
      useRef: (init) => {
        const idx = hookIndex++;
        if (hookStates[idx] === undefined) hookStates[idx] = { current: init };
        return hookStates[idx];
      },
      useState: (init) => {
        const idx = hookIndex++;
        if (hookStates[idx] === undefined) {
          hookStates[idx] = typeof init === 'function' ? init() : init;
        }
        const set = (updater) => {
          if (isUnmounted) {
            setStateCallsAfterUnmount += 1;
            return;
          }
          hookStates[idx] = typeof updater === 'function' ? updater(hookStates[idx]) : updater;
          forceRender();
        };
        return [hookStates[idx], set];
      },
      useMemo: (fn, deps) => {
        const idx = hookIndex++;
        const prev = hookStates[idx];
        const changed =
          prev === undefined || deps === undefined || !deps.every((d, i) => Object.is(d, prev.deps[i]));
        if (changed) {
          const value = fn();
          hookStates[idx] = { value, deps };
          return value;
        }
        return prev.value;
      },
      useEffect: (fn, deps) => {
        const idx = hookIndex++;
        const prev = mountedEffects[idx];
        const changed = prev === undefined || deps === undefined || !deps.every((d, i) => Object.is(d, prev.deps[i]));
        if (changed) {
          pendingEffects.push({ idx, fn, deps });
        }
      },
    };

    const loadTsx = (absPath) => {
      if (cache.has(absPath)) return cache.get(absPath).exports;
      const mod = new Module(absPath);
      cache.set(absPath, mod);
      mod.require = (id) => {
        if (id === 'react') return fakeReact;
        if (id === 'react/jsx-runtime') {
          const jsx = (type, props, key) => ({ type, props: props ?? {}, key: key ?? null });
          return { Fragment: fakeReact.Fragment, jsx, jsxs: jsx };
        }
        if (id.startsWith('.')) {
          const resolved = path.resolve(path.dirname(absPath), id);
          const bases = resolved.endsWith('.js') ? [resolved.slice(0, -3), resolved] : [resolved];
          for (const base of bases) {
            for (const ext of ['.tsx', '.ts', '.js']) {
              if (fs.existsSync(base + ext)) return loadTsx(base + ext);
            }
          }
        }
        return localReq(id);
      };
      const source = fs.readFileSync(absPath, 'utf8');
      const transpiled = ts.transpileModule(source, {
        compilerOptions: {
          module: ts.ModuleKind.CommonJS,
          target: ts.ScriptTarget.ES2022,
          jsx: ts.JsxEmit.ReactJSX,
          esModuleInterop: true,
        },
        fileName: absPath,
      }).outputText;
      mod._compile(transpiled, absPath);
      return mod.exports;
    };

    const { PwaMobileCard } = loadTsx(path.join(gatewayRoot, 'src/web/components/PwaMobileCard.tsx'));
    const { AdminView } = loadTsx(path.join(gatewayRoot, 'src/web/components/AdminView.tsx'));

    let nextTimerId = 1;
    const activeTimers = new Map();
    let timersScheduledAfterUnmount = 0;
    const hadWindow = Object.hasOwn(globalThis, 'window');
    const prevWindow = globalThis.window;
    globalThis.window = {
      setTimeout: (fn, delay) => {
        if (isUnmounted) {
          timersScheduledAfterUnmount += 1;
        }
        const id = nextTimerId++;
        activeTimers.set(id, { fn, delay });
        return id;
      },
      clearTimeout: (id) => {
        activeTimers.delete(id);
      },
    };
    t.after(() => {
      activeTimers.clear();
      if (hadWindow) {
        globalThis.window = prevWindow;
      } else {
        delete globalThis.window;
      }
    });

    const createDeferred = () => {
      let resolve;
      let reject;
      const promise = new Promise((res, rej) => {
        resolve = res;
        reject = rej;
      });
      return { promise, resolve, reject };
    };

    const flushAsync = async (settledPromise) => {
      if (settledPromise !== undefined) {
        await settledPromise.catch(() => {});
      }
      await new Promise((resolve) => setImmediate(resolve));
    };

    const findNodes = (node, pred, acc = []) => {
      if (node === null || node === undefined || typeof node !== 'object') return acc;
      if (Array.isArray(node)) {
        for (const item of node) findNodes(item, pred, acc);
        return acc;
      }
      if (pred(node)) acc.push(node);
      if (node.props?.children !== undefined) findNodes(node.props.children, pred, acc);
      return acc;
    };

    const unmountHarness = () => {
      isUnmounted = true;
      for (const eff of mountedEffects) {
        eff?.cleanup?.();
      }
      mountedEffects.length = 0;
      pendingEffects = [];
    };

    const resetHarness = () => {
      unmountHarness();
      hookStates = [];
      hookIndex = 0;
      isUnmounted = false;
      setStateCallsAfterUnmount = 0;
      timersScheduledAfterUnmount = 0;
      activeTimers.clear();
    };
    t.after(resetHarness);

    let currentProps = null;
    let lastTree = null;
    const renderComponent = (Component, nextProps) => {
      isUnmounted = false;
      currentProps = nextProps;
      hookIndex = 0;
      pendingEffects = [];
      lastTree = Component(currentProps);
      for (const eff of pendingEffects) {
        mountedEffects[eff.idx]?.cleanup?.();
        const cleanup = eff.fn();
        mountedEffects[eff.idx] = { deps: eff.deps, cleanup: typeof cleanup === 'function' ? cleanup : undefined };
      }
      return lastTree;
    };

    const makeDev = (id, url) => ({
      networkId: 'net-1',
      nodeId: id,
      name: id.toUpperCase(),
      note: null,
      online: true,
      status: 'authorized',
      cumulativeRelayBytes: 0,
      pluginVersion: '1.0.0',
      natType: 'unknown',
      pwaSubdomain: null,
      pwaUrl: url,
    });
    const makeGrant = (id, url) => ({
      grantId: `g-${id}`,
      routeId: `r-${id}`,
      fqdn: `${id}.example.test`,
      publicUrl: url,
      token: `tok-${id}`,
      loginUrl: `${url}/redeem?grant=tok-${id}`,
      autoApprove: true,
      expiresAt: '2026-12-11T12:10:00Z',
    });

    const devA = makeDev('dev-a', 'https://dev-a.example.test');
    const devB = makeDev('dev-b', 'https://dev-b.example.test');
    const readyTunnel = {
      status: 'ready',
      reason: 'ok',
      mode: 'gateway-tls',
      tlsMode: 'native',
      baseDomain: 'example.test',
      suggestedBaseDomain: null,
      consoleHost: null,
      publicPort: null,
      allowUserSubdomain: true,
      tutorialUrl: 'https://example.test',
    };

    const findCopyLoginBtn = (tree) =>
      findNodes(
        tree,
        (n) =>
          n.type === 'button' &&
          (n.props?.children === 'devices.pwaCopyLoginLink' || n.props?.children === 'common.copied'),
      )[0];
    const findGenerateBtn = (tree) =>
      findNodes(
        tree,
        (n) =>
          n.type === 'button' &&
          (n.props?.children === 'devices.pwaGenerateQr' || n.props?.children === 'devices.pwaRegenerateQr'),
      )[0];
    const findGrantUrlText = (tree) =>
      findNodes(tree, (n) => n.props?.className === 'mono pwa-mobile-url')[0]?.props?.children;

    const mountCard = (props) => {
      resetHarness();
      forceRender = () => {
        if (currentProps !== null && !isUnmounted) {
          hookIndex = 0;
          pendingEffects = [];
          lastTree = PwaMobileCard(currentProps);
        }
      };
      renderComponent(PwaMobileCard, props);
    };

    // 1) Pending state stays uncopied; resolving false keeps uncopied label and schedules no timer
    let mintDeferred = createDeferred();
    let copyDeferred = createDeferred();
    const baseCardProps = {
      t: (k) => k,
      networkId: 'net-1',
      pwaTunnel: readyTunnel,
      member: devA,
      onMintGrant: () => mintDeferred.promise,
      onCopyField: () => copyDeferred.promise,
    };
    mountCard(baseCardProps);
    findGenerateBtn(lastTree).props.onClick();
    mintDeferred.resolve(makeGrant('a1', devA.pwaUrl));
    await flushAsync(mintDeferred.promise);
    assert.equal(findCopyLoginBtn(lastTree).props.children, 'devices.pwaCopyLoginLink');

    findCopyLoginBtn(lastTree).props.onClick();
    await flushAsync();
    assert.equal(findCopyLoginBtn(lastTree).props.children, 'devices.pwaCopyLoginLink');
    assert.equal(activeTimers.size, 0);
    copyDeferred.resolve(false);
    await flushAsync(copyDeferred.promise);
    assert.equal(findCopyLoginBtn(lastTree).props.children, 'devices.pwaCopyLoginLink');
    assert.equal(activeTimers.size, 0);

    // 2) onCopyField rejecting stays uncopied while pending and after rejection
    copyDeferred = createDeferred();
    renderComponent(PwaMobileCard, { ...baseCardProps, onCopyField: () => copyDeferred.promise });
    findCopyLoginBtn(lastTree).props.onClick();
    await flushAsync();
    assert.equal(findCopyLoginBtn(lastTree).props.children, 'devices.pwaCopyLoginLink');
    copyDeferred.reject(new Error('clipboard denied'));
    await flushAsync(copyDeferred.promise);
    assert.equal(findCopyLoginBtn(lastTree).props.children, 'devices.pwaCopyLoginLink');
    assert.equal(activeTimers.size, 0);

    // 3) onCopyField resolving true transitions to copied only after resolution and schedules 1800ms reset
    copyDeferred = createDeferred();
    renderComponent(PwaMobileCard, { ...baseCardProps, onCopyField: () => copyDeferred.promise });
    findCopyLoginBtn(lastTree).props.onClick();
    await flushAsync();
    assert.equal(findCopyLoginBtn(lastTree).props.children, 'devices.pwaCopyLoginLink');
    assert.equal(activeTimers.size, 0);
    copyDeferred.resolve(true);
    await flushAsync(copyDeferred.promise);
    assert.equal(findCopyLoginBtn(lastTree).props.children, 'common.copied');
    assert.equal(activeTimers.size, 1);
    assert.equal([...activeTimers.values()][0].delay, 1800);

    // 4) Second copy failing (false, then reject) within 1800ms clears copied state and cancels pending timer
    const failWithinWindow = createDeferred();
    renderComponent(PwaMobileCard, { ...baseCardProps, onCopyField: () => failWithinWindow.promise });
    findCopyLoginBtn(lastTree).props.onClick();
    await flushAsync();
    failWithinWindow.resolve(false);
    await flushAsync(failWithinWindow.promise);
    assert.equal(findCopyLoginBtn(lastTree).props.children, 'devices.pwaCopyLoginLink');
    assert.equal(activeTimers.size, 0);

    const succeedAgain = createDeferred();
    renderComponent(PwaMobileCard, { ...baseCardProps, onCopyField: () => succeedAgain.promise });
    findCopyLoginBtn(lastTree).props.onClick();
    succeedAgain.resolve(true);
    await flushAsync(succeedAgain.promise);
    assert.equal(findCopyLoginBtn(lastTree).props.children, 'common.copied');
    assert.equal(activeTimers.size, 1);

    const rejectWithinWindow = createDeferred();
    renderComponent(PwaMobileCard, { ...baseCardProps, onCopyField: () => rejectWithinWindow.promise });
    findCopyLoginBtn(lastTree).props.onClick();
    await flushAsync();
    rejectWithinWindow.reject(new Error('clipboard blocked on retry'));
    await flushAsync(rejectWithinWindow.promise);
    assert.equal(findCopyLoginBtn(lastTree).props.children, 'devices.pwaCopyLoginLink');
    assert.equal(activeTimers.size, 0);

    // 5) Same-device grant regeneration while copy is pending invalidates stale copy result
    const mintG1 = createDeferred();
    const mintG2 = createDeferred();
    let mintCall = 0;
    const copyG1 = createDeferred();
    const regenProps = {
      ...baseCardProps,
      onMintGrant: () => (++mintCall === 1 ? mintG1.promise : mintG2.promise),
      onCopyField: () => copyG1.promise,
    };
    mountCard(regenProps);
    findGenerateBtn(lastTree).props.onClick();
    mintG1.resolve(makeGrant('a-g1', devA.pwaUrl));
    await flushAsync(mintG1.promise);
    assert.equal(findGrantUrlText(lastTree), `${devA.pwaUrl}/redeem?grant=tok-a-g1`);

    findCopyLoginBtn(lastTree).props.onClick();
    await flushAsync();
    assert.equal(findCopyLoginBtn(lastTree).props.children, 'devices.pwaCopyLoginLink');

    findGenerateBtn(lastTree).props.onClick();
    mintG2.resolve(makeGrant('a-g2', devA.pwaUrl));
    await flushAsync(mintG2.promise);
    assert.equal(findGrantUrlText(lastTree), `${devA.pwaUrl}/redeem?grant=tok-a-g2`);
    assert.equal(findCopyLoginBtn(lastTree).props.children, 'devices.pwaCopyLoginLink');

    copyG1.resolve(Promise.resolve().then(() => Promise.resolve(true)));
    await flushAsync(copyG1.promise);
    assert.equal(findCopyLoginBtn(lastTree).props.children, 'devices.pwaCopyLoginLink');
    assert.equal(activeTimers.size, 0);

    // 6) Switching device while onCopyField is pending discards delayed stale copy result
    const mintDevA = createDeferred();
    const mintDevB = createDeferred();
    const copyDevA = createDeferred();
    const switchProps = {
      ...baseCardProps,
      onMintGrant: (nodeId) => (nodeId === 'dev-a' ? mintDevA.promise : mintDevB.promise),
      onCopyField: () => copyDevA.promise,
    };
    mountCard(switchProps);
    findGenerateBtn(lastTree).props.onClick();
    mintDevA.resolve(makeGrant('dev-a', devA.pwaUrl));
    await flushAsync(mintDevA.promise);
    findCopyLoginBtn(lastTree).props.onClick();
    await flushAsync();

    renderComponent(PwaMobileCard, { ...switchProps, member: devB });
    findGenerateBtn(lastTree).props.onClick();
    mintDevB.resolve(makeGrant('dev-b', devB.pwaUrl));
    await flushAsync(mintDevB.promise);
    assert.equal(findCopyLoginBtn(lastTree).props.children, 'devices.pwaCopyLoginLink');

    copyDevA.resolve(Promise.resolve().then(() => Promise.resolve(true)));
    await flushAsync(copyDevA.promise);
    assert.equal(findCopyLoginBtn(lastTree).props.children, 'devices.pwaCopyLoginLink');
    assert.equal(activeTimers.size, 0);

    // 7) Unmounting while onCopyField is pending triggers no state update or timer after unmount
    const mintUnmount = createDeferred();
    const copyUnmount = createDeferred();
    mountCard({
      ...baseCardProps,
      onMintGrant: () => mintUnmount.promise,
      onCopyField: () => copyUnmount.promise,
    });
    findGenerateBtn(lastTree).props.onClick();
    mintUnmount.resolve(makeGrant('a-unmount', devA.pwaUrl));
    await flushAsync(mintUnmount.promise);
    findCopyLoginBtn(lastTree).props.onClick();
    await flushAsync();

    unmountHarness();
    copyUnmount.resolve(true);
    await flushAsync(copyUnmount.promise);
    assert.equal(setStateCallsAfterUnmount, 0);
    assert.equal(timersScheduledAfterUnmount, 0);
    assert.equal(activeTimers.size, 0);

    // 8) AdminView honors omitted initialTab ('users') and initialTab="gateway", and syncs on prop change
    resetHarness();
    forceRender = () => {
      if (currentProps !== null) {
        hookIndex = 0;
        pendingEffects = [];
        lastTree = AdminView(currentProps);
      }
    };
    const baseAdminProps = {
      t: (k) => k,
      client: { getAdminUpdate: () => Promise.resolve(null), getAdminRuntime: () => Promise.resolve(null) },
      runtime: null,
      settings: null,
      groups: [],
      users: [],
      tls: null,
      adminLoad: { runtime: 'idle', settings: 'idle', groups: 'idle', users: 'idle', tls: 'idle' },
      adminError: { runtime: null, settings: null, groups: null, users: null, tls: null },
      currentUserId: 'admin-1',
      ui: { dialog: null, confirmTarget: null },
      onUi: () => {},
      onPatchSettings: () => {},
      onSetUserActive: () => {},
      onRefreshUsers: async () => {},
      onRefreshGroups: async () => {},
      onRefreshRuntime: async () => {},
      onSettingsChanged: () => {},
      onTlsChanged: () => {},
    };

    const getTabSelected = (tree, id) =>
      findNodes(tree, (n) => n.type === 'button' && n.props?.id === `admin-tab-${id}`)[0]?.props?.['aria-selected'];
    const getPanelHidden = (tree, id) =>
      findNodes(tree, (n) => n.type === 'div' && n.props?.id === `admin-panel-${id}`)[0]?.props?.hidden;

    renderComponent(AdminView, baseAdminProps);
    assert.equal(getTabSelected(lastTree, 'users'), true);
    assert.equal(getTabSelected(lastTree, 'gateway'), false);
    assert.equal(getPanelHidden(lastTree, 'users'), false);
    assert.equal(getPanelHidden(lastTree, 'gateway'), true);

    resetHarness();
    renderComponent(AdminView, { ...baseAdminProps, initialTab: 'gateway' });
    assert.equal(getTabSelected(lastTree, 'gateway'), true);
    assert.equal(getTabSelected(lastTree, 'users'), false);
    assert.equal(getPanelHidden(lastTree, 'gateway'), false);
    assert.equal(getPanelHidden(lastTree, 'users'), true);

    renderComponent(AdminView, { ...baseAdminProps, initialTab: 'users' });
    assert.equal(getTabSelected(lastTree, 'users'), true);
    assert.equal(getTabSelected(lastTree, 'gateway'), false);
    assert.equal(getPanelHidden(lastTree, 'users'), false);
    assert.equal(getPanelHidden(lastTree, 'gateway'), true);
  });

  test('R4 Blocker: console host reservation and custom subdomain suspension across unset/cleared/colliding publicUrl', async () => {
    const startMockUpstream = async (tag) => {
      const srv = http.createServer((_req, res) => {
        res.statusCode = 200;
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify({ upstream: tag }));
      });
      await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve));
      return {
        port: srv.address().port,
        close: async () => {
          srv.closeAllConnections?.();
          await new Promise((resolve) => srv.close(resolve));
        },
      };
    };

    const upA = await startMockUpstream('peer-a');
    const upB = await startMockUpstream('peer-b');
    const dataDir = fs.mkdtempSync(path.join(TMP_ROOT, 'r4-console-reserve-'));
    const cert = generateSanCert({
      cn: 'lab.example',
      san: 'DNS:lab.example,DNS:*.lab.example,IP:127.0.0.1',
    });
    const gw = await startGateway({
      port: 0,
      udpAltPort: 0,
      dataDir,
      certDir: path.join(dataDir, 'certs'),
      adminUser: 'admin@local',
      adminPassword: 'StrongAdminPassword#2026',
      allowSignup: false,
      maxNetworksPerUser: 5,
      defaultMaxPeers: 8,
      relayRateKbps: 10240,
    });
    const sockets = new Set();
    let peerA = null;
    let peerB = null;
    try {
      await gw.store.createUser({
        email: 'alice@example.com',
        passwordHash: await hashPassword('StrongAlicePassword#2026'),
        role: 'user',
      });
      const adminCookie = (await apiJson(gw.base, 'POST', '/api/v1/auth/login', {
        body: { email: 'admin@local', password: 'StrongAdminPassword#2026' },
      })).cookie;
      const aliceCookie = (await apiJson(gw.base, 'POST', '/api/v1/auth/login', {
        body: { email: 'alice@example.com', password: 'StrongAlicePassword#2026' },
      })).cookie;

      const netA = (await apiJson(
        gw.base,
        'POST',
        `/api/v1/networks/${(await apiJson(gw.base, 'POST', '/api/v1/networks', { cookie: aliceCookie, body: { name: 'Reserve A', admissionMode: 'both', maxPeers: 8 } })).json.data.id}/rotate-key`,
        { cookie: aliceCookie, body: { inviteMaxUses: 10, inviteTtlHours: 1 } },
      )).json.data;
      const netB = (await apiJson(
        gw.base,
        'POST',
        `/api/v1/networks/${(await apiJson(gw.base, 'POST', '/api/v1/networks', { cookie: adminCookie, body: { name: 'Reserve B', admissionMode: 'both', maxPeers: 8 } })).json.data.id}/rotate-key`,
        { cookie: adminCookie, body: { inviteMaxUses: 10, inviteTtlHours: 1 } },
      )).json.data;

      await apiJson(gw.base, 'PUT', '/api/v1/admin/tls/certificate', {
        cookie: adminCookie,
        body: { certPem: cert.certPem, keyPem: cert.keyPem, enableTls: true },
      });
      const tlsBase = `https://127.0.0.1:${gw.port}`;
      const wssBase = `wss://127.0.0.1:${gw.port}`;
      await apiJson(tlsBase, 'PATCH', '/api/v1/admin/settings', {
        cookie: adminCookie,
        body: { pwaTunnelEnabled: true, pwaAllowUserSubdomain: true },
        rejectUnauthorized: false,
      });

      const wirePeer = async (net, name, upstreamPort) => {
        const id = generatePeerIdentity();
        const routeId = deriveHostedRouteId(net.id, id.nodeId);
        const conn = await connectWs(`${wssBase}/peer/v1/ws`, { rejectUnauthorized: false });
        const ch = await conn.nextJson();
        const ts = Date.now();
        conn.ws.send(JSON.stringify({
          type: 'auth',
          networkId: net.id,
          nodeId: id.nodeId,
          publicKeyHex: id.publicKeyHex,
          timestamp: ts,
          signatureHex: id.signChallenge(net.id, ch.challengeHex, ts),
          name,
          joinKeyProofHex: createHmac('sha256', Buffer.from(net.joinKey, 'utf8'))
            .update(`zr-join-v1|${net.id}|${id.nodeId}|${ch.challengeHex}`)
            .digest('hex'),
        }));
        const welcome = await conn.nextJson();
        assert.equal(welcome.status, 'authorized');
        const map = new Map();
        conn.onBinary((buf) => {
          const frame = decodeHostedFrame(buf);
          if (frame === null) return;
          const hash = frame.connHash;
          if (frame.type === HostedFrameType.OPEN) {
            const parsed = parseOpenPayload(frame.payload);
            const sock = new http.Agent().createConnection({ host: '127.0.0.1', port: upstreamPort });
            sockets.add(sock);
            const st = { sock, seq: 0 };
            map.set(hash, st);
            sock.once('connect', () => {
              conn.ws.send(encodeHostedFrame(HostedFrameType.OPEN_OK, hash, HOSTED_DEFAULT_WINDOW_BYTES), { binary: true });
              if (parsed?.initialBytes.length) sock.write(parsed.initialBytes);
            });
            sock.on('data', (chunk) => {
              conn.ws.send(encodeHostedFrame(HostedFrameType.DATA, hash, st.seq++, chunk), { binary: true });
            });
            sock.on('end', () => {
              conn.ws.send(encodeHostedFrame(HostedFrameType.FIN, hash, st.seq++), { binary: true });
            });
            sock.on('close', () => sockets.delete(sock));
          } else if (frame.type === HostedFrameType.DATA) {
            map.get(hash)?.sock.write(frame.payload);
          } else if (frame.type === HostedFrameType.FIN) {
            map.get(hash)?.sock.end();
          } else if (frame.type === HostedFrameType.RST) {
            map.get(hash)?.sock.destroy();
            map.delete(hash);
          }
        });
        const readyTs = Date.now();
        const readyPath = `/api/v1/hosted-pwa/routes/${routeId}/readiness`;
        const readyRes = await apiJson(tlsBase, 'PUT', readyPath, {
          headers: {
            'x-zr-network-id': net.id,
            'x-zr-node-id': id.nodeId,
            'x-zr-timestamp': String(readyTs),
            'x-zr-signature': id.signHostedAuth(net.id, 'PUT', readyPath, readyTs),
          },
          body: { ready: true },
          rejectUnauthorized: false,
        });
        assert.equal(readyRes.status, 200);
        return { id, routeId, conn, netId: net.id };
      };

      const fetchAssign = async (peer) => {
        const ts = Date.now();
        const pathname = '/api/v1/hosted-pwa/assignment';
        return apiJson(tlsBase, 'GET', pathname, {
          headers: {
            'x-zr-network-id': peer.netId,
            'x-zr-node-id': peer.id.nodeId,
            'x-zr-timestamp': String(ts),
            'x-zr-signature': peer.id.signHostedAuth(peer.netId, 'GET', pathname, ts),
          },
          rejectUnauthorized: false,
        });
      };

      const patchSubdomain = async (cookie, peer, pwaSubdomain) =>
        apiJson(tlsBase, 'PATCH', `/api/v1/networks/${peer.netId}/members/${peer.id.nodeId}`, {
          cookie,
          body: { pwaSubdomain },
          rejectUnauthorized: false,
        });

      const mintGrant = async (cookie, peer) =>
        apiJson(tlsBase, 'POST', `/api/v1/networks/${peer.netId}/members/${peer.id.nodeId}/pwa-grant`, {
          cookie,
          body: { autoApprove: true },
          rejectUnauthorized: false,
        });

      const hitHost = async (host, pathname = '/probe', cookie) =>
        apiJson(tlsBase, 'GET', pathname, {
          ...(cookie !== undefined ? { cookie } : {}),
          headers: { host },
          rejectUnauthorized: false,
        });

      peerA = await wirePeer(netA, 'Peer A', upA.port);
      peerB = await wirePeer(netB, 'Peer B', upB.port);
      const autoUrlA = `https://d-${peerA.routeId}.lab.example:${gw.port}`;
      const autoUrlB = `https://d-${peerB.routeId}.lab.example:${gw.port}`;

      // 1) publicUrl unset (consoleHost === null): both user & admin rejected from setting custom alias, console hosts reach console
      const userBlockedUnset = await patchSubdomain(aliceCookie, peerA, 'desk');
      assert.equal(userBlockedUnset.status, 400);
      assert.equal(userBlockedUnset.json.error.code, 'SUBDOMAIN_RESERVED');
      const adminBlockedUnset = await patchSubdomain(adminCookie, peerB, 'desk');
      assert.equal(adminBlockedUnset.status, 400);
      assert.equal(adminBlockedUnset.json.error.code, 'SUBDOMAIN_RESERVED');
      assert.equal((await hitHost(`desk.lab.example:${gw.port}`, '/api/v1/auth/me', aliceCookie)).status, 200);
      assert.equal((await hitHost(`d-${peerA.routeId}.lab.example:${gw.port}`)).json.upstream, 'peer-a');

      // 2) Set explicit publicUrl=console.lab.example -> 'desk' allowed, 'console' rejected SUBDOMAIN_RESERVED
      await apiJson(tlsBase, 'PATCH', '/api/v1/admin/settings', {
        cookie: adminCookie,
        body: { publicUrl: `https://console.lab.example:${gw.port}` },
        rejectUnauthorized: false,
      });
      assert.equal((await patchSubdomain(aliceCookie, peerA, 'console')).json.error.code, 'SUBDOMAIN_RESERVED');
      const setDeskOk = await patchSubdomain(aliceCookie, peerA, 'desk');
      assert.equal(setDeskOk.status, 200);
      assert.equal(setDeskOk.json.data.member.pwaSubdomain, 'desk');
      assert.equal((await hitHost(`desk.lab.example:${gw.port}`)).json.upstream, 'peer-a');
      assert.equal((await hitHost(`d-${peerA.routeId}.lab.example:${gw.port}`)).status, 404);
      assert.equal((await hitHost(`console.lab.example:${gw.port}`, '/api/v1/auth/me', aliceCookie)).status, 200);

      // 3) Clear publicUrl while peerA keeps stored pwaSubdomain='desk' -> suspended across links, grant, assignment & routing
      await apiJson(tlsBase, 'PATCH', '/api/v1/admin/settings', {
        cookie: adminCookie,
        body: { publicUrl: null },
        rejectUnauthorized: false,
      });
      const bgCleared = await gw.hub.renderTopology(netA.id);
      assert.equal(bgCleared?.members[0]?.pwaSubdomain, 'desk');
      assert.equal(bgCleared?.members[0]?.pwaUrl, autoUrlA);
      const httpCleared = await apiJson(tlsBase, 'GET', `/api/v1/networks/${netA.id}/topology`, {
        cookie: aliceCookie,
        rejectUnauthorized: false,
      });
      assert.equal(httpCleared.json.data.members[0].pwaUrl, autoUrlA);
      assert.equal((await fetchAssign(peerA)).json.data.publicUrl, autoUrlA);
      assert.equal((await mintGrant(aliceCookie, peerA)).json.data.publicUrl, autoUrlA);
      // Request to desk.lab.example now goes to console (200 JSON user) instead of peer-a; auto route works
      const clearedConsoleHit = await hitHost(`desk.lab.example:${gw.port}`, '/api/v1/auth/me', aliceCookie);
      assert.equal(clearedConsoleHit.status, 200);
      assert.equal(clearedConsoleHit.json.ok, true);
      assert.equal((await hitHost(`d-${peerA.routeId}.lab.example:${gw.port}`)).json.upstream, 'peer-a');
      assert.equal((await patchSubdomain(aliceCookie, peerA, 'studio')).json.error.code, 'SUBDOMAIN_RESERVED');

      // 4) Admin sets publicUrl matching peerA's stored alias 'desk' -> peerA stays suspended onto autoUrlA while peerB uses 'studio'
      await apiJson(tlsBase, 'PATCH', '/api/v1/admin/settings', {
        cookie: adminCookie,
        body: { publicUrl: `https://desk.lab.example:${gw.port}` },
        rejectUnauthorized: false,
      });
      const bgColliding = await gw.hub.renderTopology(netA.id);
      assert.equal(bgColliding?.members[0]?.pwaSubdomain, 'desk');
      assert.equal(bgColliding?.members[0]?.pwaUrl, autoUrlA);
      assert.equal((await fetchAssign(peerA)).json.data.publicUrl, autoUrlA);
      assert.equal((await mintGrant(aliceCookie, peerA)).json.data.publicUrl, autoUrlA);
      const collidingConsoleHit = await hitHost(`desk.lab.example:${gw.port}`, '/api/v1/auth/me', aliceCookie);
      assert.equal(collidingConsoleHit.status, 200);
      assert.equal(collidingConsoleHit.json.ok, true);
      assert.equal((await hitHost(`d-${peerA.routeId}.lab.example:${gw.port}`)).json.upstream, 'peer-a');

      const setStudioB = await patchSubdomain(adminCookie, peerB, 'studio');
      assert.equal(setStudioB.status, 200);
      assert.equal((await hitHost(`studio.lab.example:${gw.port}`)).json.upstream, 'peer-b');
      assert.equal((await hitHost(`d-${peerB.routeId}.lab.example:${gw.port}`)).status, 404);

      // 5) Move console to non-colliding admin.lab.example -> peerA's stored 'desk' resumes; then clear publicUrl & let user reset alias
      await apiJson(tlsBase, 'PATCH', '/api/v1/admin/settings', {
        cookie: adminCookie,
        body: { publicUrl: `https://admin.lab.example:${gw.port}` },
        rejectUnauthorized: false,
      });
      assert.equal((await gw.hub.renderTopology(netA.id))?.members[0]?.pwaUrl, `https://desk.lab.example:${gw.port}`);
      assert.equal((await hitHost(`desk.lab.example:${gw.port}`)).json.upstream, 'peer-a');
      assert.equal((await hitHost(`studio.lab.example:${gw.port}`)).json.upstream, 'peer-b');
      assert.equal((await hitHost(`d-${peerA.routeId}.lab.example:${gw.port}`)).status, 404);

      await apiJson(tlsBase, 'PATCH', '/api/v1/admin/settings', {
        cookie: adminCookie,
        body: { publicUrl: null },
        rejectUnauthorized: false,
      });
      assert.equal((await gw.hub.renderTopology(netB.id))?.members[0]?.pwaUrl, autoUrlB);
      const clearedByUser = await patchSubdomain(aliceCookie, peerA, null);
      assert.equal(clearedByUser.status, 200);
      assert.equal(clearedByUser.json.data.member.pwaSubdomain, null);
      assert.equal((await gw.hub.renderTopology(netA.id))?.members[0]?.pwaUrl, autoUrlA);
    } finally {
      for (const s of sockets) s.destroy();
      if (peerA !== null) await peerA.conn.close().catch(() => {});
      if (peerB !== null) await peerB.conn.close().catch(() => {});
      await gw.close();
      await upA.close();
      await upB.close();
    }
  });
});

describe('Public STUN Host Fallback & Static TURN iceServers Configuration', () => {
  test('resolveGatewayConfig validates ZR_GATEWAY_PUBLIC_STUN_HOST and ZR_GATEWAY_ICE_SERVERS fail-fast', () => {
    // Valid public STUN hosts: DNS, IPv4, IPv6 (unbracketed & bracketed)
    assert.equal(
      resolveGatewayConfig({ ZR_GATEWAY_PUBLIC_STUN_HOST: 'STUN.Example.COM' }).publicStunHost,
      'stun.example.com',
    );
    assert.equal(
      resolveGatewayConfig({ ZR_GATEWAY_PUBLIC_STUN_HOST: '203.0.113.10' }).publicStunHost,
      '203.0.113.10',
    );
    assert.equal(
      resolveGatewayConfig({ ZR_GATEWAY_PUBLIC_STUN_HOST: '2001:DB8::1' }).publicStunHost,
      '[2001:db8::1]',
    );
    assert.equal(
      resolveGatewayConfig({ ZR_GATEWAY_PUBLIC_STUN_HOST: '[2001:db8::2]' }).publicStunHost,
      '[2001:db8::2]',
    );

    // Invalid public STUN hosts throw at startup
    for (const badHost of [
      'https://stun.example.com',
      'stun:stun.example.com:3478',
      'stun.example.com:3478',
      '*.example.com',
      'bad host',
      '2001:db8::1%eth0',
      '999.999.999.999',
      '   ',
    ]) {
      assert.throws(
        () => resolveGatewayConfig({ ZR_GATEWAY_PUBLIC_STUN_HOST: badHost }),
        /ZR_GATEWAY_PUBLIC_STUN_HOST/,
        `expected invalid STUN host to throw: ${badHost}`,
      );
    }

    // Valid static TURN/ICE servers
    const iceJson = JSON.stringify([
      {
        urls: [
          'turn:turn.example.com:3478?transport=udp',
          'turns:turn.example.com:5349?transport=tcp',
        ],
        username: 'turn-user',
        credential: 'turn-secret',
      },
      {
        urls: 'turn:[2001:db8::5]:3478',
        username: 'turn-user',
        credential: 'turn-secret',
      },
      {
        urls: 'stun:[2001:db8::6]:3478',
      },
    ]);
    const cfg = resolveGatewayConfig({ ZR_GATEWAY_ICE_SERVERS: iceJson });
    assert.deepEqual(cfg.iceServers, [
      {
        urls: [
          'turn:turn.example.com:3478?transport=udp',
          'turns:turn.example.com:5349?transport=tcp',
        ],
        username: 'turn-user',
        credential: 'turn-secret',
      },
      {
        urls: 'turn:[2001:db8::5]:3478',
        username: 'turn-user',
        credential: 'turn-secret',
      },
      {
        urls: 'stun:[2001:db8::6]:3478',
      },
    ]);
    assert.equal(resolveGatewayConfig({ ZR_GATEWAY_ICE_SERVERS: '[]' }).iceServers, undefined);

    // Invalid static TURN/ICE servers throw at startup
    for (const badIce of [
      'not-json',
      '{"urls":"turn:turn.example.com"}',
      JSON.stringify([{ urls: 'https://turn.example.com:443', username: 'u', credential: 'p' }]),
      JSON.stringify([{ urls: 'stun:stun.example.com:3478?transport=tcp' }]),
      JSON.stringify([{ urls: 'turn:turn.example.com:3478?foo=bar', username: 'u', credential: 'p' }]),
      JSON.stringify([{ urls: 'turn:turn.example.com:99999', username: 'u', credential: 'p' }]),
      JSON.stringify([{ urls: 'turn:turn.example.com:3478', username: 'u' }]),
      JSON.stringify([{ urls: 'turn:turn.example.com:3478', credential: 'p' }]),
      JSON.stringify([{ urls: 'turn:turn.example.com:3478' }]),
      JSON.stringify([{ urls: 'turns:turn.example.com:5349' }]),
      JSON.stringify([{ urls: ['stun:stun.example.com:3478', 'turn:turn.example.com:3478'] }]),
      JSON.stringify([{ urls: 'stun:stun.example.com:3478', username: 'u', credential: 'p' }]),
      JSON.stringify([{ urls: 'stun:stun.example.com:3478', username: 'u' }]),
      JSON.stringify([{ urls: 'stun:stun.example.com:3478', credential: 'p' }]),
      JSON.stringify([{ urls: 'turn:turn.example.com:3478', username: '', credential: 'p' }]),
      JSON.stringify([{ urls: [] }]),
      JSON.stringify(Array.from({ length: 17 }, () => ({ urls: 'turn:turn.example.com:3478' }))),
    ]) {
      assert.throws(
        () => resolveGatewayConfig({ ZR_GATEWAY_ICE_SERVERS: badIce }),
        /ZR_GATEWAY_ICE_SERVERS/,
        `expected invalid ICE servers to throw: ${badIce}`,
      );
    }

    // Startup errors must never echo credential values
    const secretCredential = 'super-secret-credential-value';
    assert.throws(
      () => resolveGatewayConfig({
        ZR_GATEWAY_ICE_SERVERS: JSON.stringify([
          { urls: 'turn:turn.example.com:3478', credential: secretCredential },
        ]),
      }),
      (error) => error instanceof Error
        && /ZR_GATEWAY_ICE_SERVERS/.test(error.message)
        && !error.message.includes(secretCredential),
    );
    assert.throws(
      () => resolveGatewayConfig({
        ZR_GATEWAY_ICE_SERVERS: JSON.stringify([
          { urls: 'stun:stun.example.com:3478', username: 'u', credential: secretCredential },
        ]),
      }),
      (error) => error instanceof Error
        && /ZR_GATEWAY_ICE_SERVERS/.test(error.message)
        && !error.message.includes(secretCredential),
    );

    // Cumulative serialized size budget: exact boundary passes, one byte over fails
    const sizedEntry = { urls: 'turn:turn.example.com:3478', username: 'u', credential: 'a' };
    const baseBytes = Buffer.byteLength(JSON.stringify([sizedEntry]), 'utf8');
    const atLimit = [{
      ...sizedEntry,
      credential: 'a'.repeat(1 + MAX_ICE_SERVERS_JSON_BYTES - baseBytes),
    }];
    assert.equal(Buffer.byteLength(JSON.stringify(atLimit), 'utf8'), MAX_ICE_SERVERS_JSON_BYTES);
    assert.deepEqual(
      resolveGatewayConfig({ ZR_GATEWAY_ICE_SERVERS: JSON.stringify(atLimit) }).iceServers,
      atLimit,
    );
    const overLimit = [{
      ...sizedEntry,
      credential: 'a'.repeat(2 + MAX_ICE_SERVERS_JSON_BYTES - baseBytes),
    }];
    assert.equal(Buffer.byteLength(JSON.stringify(overLimit), 'utf8'), MAX_ICE_SERVERS_JSON_BYTES + 1);
    assert.throws(
      () => resolveGatewayConfig({ ZR_GATEWAY_ICE_SERVERS: JSON.stringify(overLimit) }),
      (error) => error instanceof Error
        && /ZR_GATEWAY_ICE_SERVERS/.test(error.message)
        && !error.message.includes(overLimit[0].credential),
    );
    const fifteenOversized = Array.from({ length: 15 }, (_, i) => ({
      urls: `turn:t${i}.example.com:3478`,
      username: `user-${i}`,
      credential: 'c'.repeat(4400),
    }));
    assert.throws(
      () => resolveGatewayConfig({ ZR_GATEWAY_ICE_SERVERS: JSON.stringify(fifteenOversized) }),
      (error) => error instanceof Error
        && /ZR_GATEWAY_ICE_SERVERS/.test(error.message)
        && !error.message.includes('c'.repeat(64)),
    );
  });

  test('handleGetHostedAssignment prefers publicStunHost over consoleHost and prepends gateway STUN to static TURN iceServers', async () => {
    const dataDir = makeTmpDir('zr-stun-turn-assign-');
    const certDir = path.join(dataDir, 'certs');
    fs.mkdirSync(certDir, { recursive: true });
    // Wildcard-only cert (*.gw.example.com without apex gw.example.com) + unset publicUrl
    // puts the tunnel in status='ready' while resolveAssignmentConsoleHost returns null.
    const { certPem, keyPem } = generateSanCert({
      cn: '*.gw.example.com',
      san: 'DNS:*.gw.example.com',
    });
    fs.writeFileSync(path.join(certDir, 'fullchain.pem'), certPem);
    fs.writeFileSync(path.join(certDir, 'privkey.pem'), keyPem);

    const iceServers = [
      {
        urls: [
          'turn:turn.example.com:3478?transport=udp',
          'turns:turn.example.com:5349?transport=tcp',
        ],
        username: 'turn-user',
        credential: 'turn-secret',
      },
    ];
    const gw = await startGateway({
      port: 0,
      udpAltPort: 0,
      publicUrl: undefined,
      dataDir,
      certDir,
      databaseUrl: undefined,
      adminUser: 'admin@local',
      adminPassword: 'TestAdminPassword!2026',
      allowSignup: false,
      defaultMaxPeers: 8,
      maxNetworksPerUser: 3,
      relayRateKbps: 4096,
      publicStunHost: 'stun-fallback.example.com',
      iceServers,
    }, { ephemeralUdpAltPort: true });
    try {
      const login = await apiJson(gw.base, 'POST', '/api/v1/auth/login', {
        body: { email: 'admin@local', password: 'TestAdminPassword!2026' },
        rejectUnauthorized: false,
      });
      assert.equal(login.status, 200);
      const adminCookie = login.cookie;

      const enableTunnel = await apiJson(gw.base, 'PATCH', '/api/v1/admin/settings', {
        cookie: adminCookie,
        body: { pwaTunnelEnabled: true },
        rejectUnauthorized: false,
      });
      assert.equal(enableTunnel.status, 200);

      const created = await apiJson(gw.base, 'POST', '/api/v1/networks', {
        cookie: adminCookie,
        body: { name: 'StunTurnNet', admissionMode: 'manual' },
        rejectUnauthorized: false,
      });
      assert.equal(created.status, 200);
      const net = created.json.data;
      const peer = generatePeerIdentity();
      await gw.store.upsertMemberJoinAttempt({
        networkId: net.id,
        nodeId: peer.nodeId,
        publicKeyHex: peer.publicKeyHex,
        name: 'Peer 1',
        joinKeyMatched: false,
        ip: '127.0.0.1',
      });
      await gw.store.transitionMemberStatus(net.id, peer.nodeId, 'approve');

      const fetchAssignment = async () => {
        const ts = Date.now();
        const pathname = '/api/v1/hosted-pwa/assignment';
        return apiJson(gw.base, 'GET', pathname, {
          headers: {
            'x-zr-network-id': net.id,
            'x-zr-node-id': peer.nodeId,
            'x-zr-timestamp': String(ts),
            'x-zr-signature': peer.signHostedAuth(net.id, 'GET', pathname, ts),
          },
          rejectUnauthorized: false,
        });
      };

      const fallbackStuns = [
        `stun:stun-fallback.example.com:${gw.udpPorts.primaryPort}`,
        `stun:stun-fallback.example.com:${gw.udpPorts.altPort}`,
      ];
      const expectedIceServers = [{ urls: fallbackStuns }, ...iceServers];

      // With publicUrl unset & wildcard-only SAN (consoleHost === null), buildPublicStunServers uses publicStunHost
      // and statusUrl falls back to the device subdomain's absolute publicUrl.
      const assign1 = await fetchAssignment();
      assert.equal(assign1.status, 200);
      assert.equal(assign1.json.data.enabled, true);
      assert.deepEqual(assign1.json.data.stunServers, fallbackStuns);
      assert.deepEqual(assign1.json.data.iceServers, expectedIceServers);
      assert.ok(
        assign1.json.data.statusUrl.startsWith(`https://${assign1.json.data.fqdn}`),
        `expected statusUrl to start with https://${assign1.json.data.fqdn}, got ${assign1.json.data.statusUrl}`,
      );
      assert.equal(
        assign1.json.data.statusUrl,
        `${assign1.json.data.publicUrl}/api/v1/hosted-pwa/status?routeId=${encodeURIComponent(assign1.json.data.routeId)}`,
      );

      // Device subdomain serves GET and OPTIONS /api/v1/hosted-pwa/status locally even while desktop is offline.
      const deviceHost = new URL(assign1.json.data.publicUrl).host;
      const statusPath = `/api/v1/hosted-pwa/status?routeId=${encodeURIComponent(assign1.json.data.routeId)}`;
      const subdomainStatusGet = await apiJson(gw.base, 'GET', statusPath, {
        headers: { host: deviceHost },
        rejectUnauthorized: false,
      });
      assert.equal(subdomainStatusGet.status, 200);
      assert.equal(subdomainStatusGet.json?.data?.state, 'desktop_offline');
      assert.equal(subdomainStatusGet.headers['access-control-allow-origin'], '*');
      assert.equal(subdomainStatusGet.headers['cache-control'], 'no-store');

      const subdomainStatusOptions = await apiJson(gw.base, 'OPTIONS', statusPath, {
        headers: { host: deviceHost },
        rejectUnauthorized: false,
      });
      assert.equal(subdomainStatusOptions.status, 204);
      assert.equal(subdomainStatusOptions.headers['access-control-allow-origin'], '*');

      // Other /api/v1/* paths and non-GET/OPTIONS methods on device subdomains must stay isolated from gateway APIs.
      const subdomainAdminGet = await apiJson(gw.base, 'GET', '/api/v1/admin/settings', {
        cookie: adminCookie,
        headers: { host: deviceHost },
        rejectUnauthorized: false,
      });
      assert.equal(subdomainAdminGet.status, 503);

      const subdomainStatusPost = await apiJson(gw.base, 'POST', statusPath, {
        body: {},
        headers: { host: deviceHost, origin: assign1.json.data.publicUrl },
        rejectUnauthorized: false,
      });
      assert.equal(subdomainStatusPost.status, 503);

      // Explicit ZR_GATEWAY_PUBLIC_STUN_HOST (config.publicStunHost) still wins once consoleHost is derived from publicUrl
      const patchUrl = await apiJson(gw.base, 'PATCH', '/api/v1/admin/settings', {
        cookie: adminCookie,
        body: { publicUrl: 'https://console.example.com' },
        rejectUnauthorized: false,
      });
      assert.equal(patchUrl.status, 200);
      const assign2 = await fetchAssignment();
      assert.equal(assign2.status, 200);
      assert.deepEqual(assign2.json.data.stunServers, fallbackStuns);
      assert.deepEqual(assign2.json.data.iceServers, expectedIceServers);
      assert.equal(
        assign2.json.data.statusUrl,
        `https://console.example.com/api/v1/hosted-pwa/status?routeId=${encodeURIComponent(assign2.json.data.routeId)}`,
      );
    } finally {
      await gw.close();
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  });

  test('handleGetHostedStatus returns desktop_offline when gateway PWA tunnel is disabled while desktop stays online, and recovers when re-enabled', async () => {
    const dataDir = fs.mkdtempSync(path.join(TMP_ROOT, 'status-tunnel-toggle-'));
    const certDir = path.join(dataDir, 'certs');
    fs.mkdirSync(certDir, { recursive: true });
    const { certPem, keyPem } = generateSanCert({
      cn: '*.zr.example.com',
      san: 'DNS:*.zr.example.com',
    });
    fs.writeFileSync(path.join(certDir, 'fullchain.pem'), certPem);
    fs.writeFileSync(path.join(certDir, 'privkey.pem'), keyPem);

    const gw = await startGateway({
      port: 0,
      udpAltPort: 0,
      publicUrl: undefined,
      dataDir,
      certDir,
      databaseUrl: undefined,
      adminUser: 'admin@local',
      adminPassword: 'TestAdminPassword!2026',
      allowSignup: false,
      defaultMaxPeers: 8,
      maxNetworksPerUser: 3,
      relayRateKbps: 4096,
    }, { ephemeralUdpAltPort: true });

    let peerConn = null;
    try {
      const login = await apiJson(gw.base, 'POST', '/api/v1/auth/login', {
        body: { email: 'admin@local', password: 'TestAdminPassword!2026' },
        rejectUnauthorized: false,
      });
      assert.equal(login.status, 200);
      const adminCookie = login.cookie;

      const enableTunnel = await apiJson(gw.base, 'PATCH', '/api/v1/admin/settings', {
        cookie: adminCookie,
        body: { pwaTunnelEnabled: true },
        rejectUnauthorized: false,
      });
      assert.equal(enableTunnel.status, 200);

      const created = await apiJson(gw.base, 'POST', '/api/v1/networks', {
        cookie: adminCookie,
        body: { name: 'ToggleNet', admissionMode: 'both', maxPeers: 8 },
        rejectUnauthorized: false,
      });
      assert.equal(created.status, 200);
      const rotateRes = await apiJson(gw.base, 'POST', `/api/v1/networks/${created.json.data.id}/rotate-key`, {
        cookie: adminCookie,
        body: { inviteMaxUses: 5, inviteTtlHours: 1 },
        rejectUnauthorized: false,
      });
      assert.equal(rotateRes.status, 200);
      const net = rotateRes.json.data;

      // Connect desktop peer WebSocket and authenticate.
      const peer = generatePeerIdentity();
      const routeId = deriveHostedRouteId(net.id, peer.nodeId);
      peerConn = await connectWs(`wss://127.0.0.1:${gw.port}/peer/v1/ws`, { rejectUnauthorized: false });
      const challenge = await peerConn.nextJson();
      const authTs = Date.now();
      peerConn.ws.send(
        JSON.stringify({
          type: 'auth',
          networkId: net.id,
          nodeId: peer.nodeId,
          publicKeyHex: peer.publicKeyHex,
          timestamp: authTs,
          signatureHex: peer.signChallenge(net.id, challenge.challengeHex, authTs),
          name: 'Online Desktop',
          joinKeyProofHex: createHmac('sha256', Buffer.from(net.joinKey, 'utf8'))
            .update(`zr-join-v1|${net.id}|${peer.nodeId}|${challenge.challengeHex}`)
            .digest('hex'),
          pauseHold: true,
        }),
      );
      const welcome = await peerConn.nextJson();
      assert.equal(welcome.type, 'welcome');
      assert.equal(welcome.status, 'authorized');

      // Mark peer route ready.
      const readTs = Date.now();
      const readPath = `/api/v1/hosted-pwa/routes/${routeId}/readiness`;
      const readOk = await apiJson(gw.base, 'PUT', readPath, {
        headers: {
          'x-zr-network-id': net.id,
          'x-zr-node-id': peer.nodeId,
          'x-zr-timestamp': String(readTs),
          'x-zr-signature': peer.signHostedAuth(net.id, 'PUT', readPath, readTs),
        },
        body: { ready: true },
        rejectUnauthorized: false,
      });
      assert.equal(readOk.status, 200);

      const deviceHost = `d-${routeId}.zr.example.com:${gw.port}`;
      const statusPath = `/api/v1/hosted-pwa/status?routeId=${encodeURIComponent(routeId)}`;

      // While gateway PWA tunnel is enabled & desktop is online+ready, status is 'ready'.
      const readyBefore = await apiJson(gw.base, 'GET', statusPath, {
        headers: { host: deviceHost },
        rejectUnauthorized: false,
      });
      assert.equal(readyBefore.status, 200);
      assert.equal(readyBefore.json?.data?.state, 'ready');

      // Admin disables the gateway PWA tunnel while desktop remains connected and ready.
      const disableTunnel = await apiJson(gw.base, 'PATCH', '/api/v1/admin/settings', {
        cookie: adminCookie,
        body: { pwaTunnelEnabled: false },
        rejectUnauthorized: false,
      });
      assert.equal(disableTunnel.status, 200);

      // Page navigation on the device subdomain now returns 503...
      const navWhileDisabled = await apiJson(gw.base, 'GET', '/', {
        headers: { host: deviceHost },
        rejectUnauthorized: false,
      });
      assert.equal(navWhileDisabled.status, 503);

      // ...and /api/v1/hosted-pwa/status must NOT report 'ready' (prevents offline.html reload loop).
      const statusWhileDisabledSubdomain = await apiJson(gw.base, 'GET', statusPath, {
        headers: { host: deviceHost },
        rejectUnauthorized: false,
      });
      assert.equal(statusWhileDisabledSubdomain.status, 200);
      assert.equal(statusWhileDisabledSubdomain.json?.data?.state, 'desktop_offline');

      const statusWhileDisabledDirect = await apiJson(gw.base, 'GET', statusPath, {
        rejectUnauthorized: false,
      });
      assert.equal(statusWhileDisabledDirect.status, 200);
      assert.equal(statusWhileDisabledDirect.json?.data?.state, 'desktop_offline');

      // Admin re-enables the gateway PWA tunnel while desktop is still online -> status recovers to 'ready'.
      const reenableTunnel = await apiJson(gw.base, 'PATCH', '/api/v1/admin/settings', {
        cookie: adminCookie,
        body: { pwaTunnelEnabled: true },
        rejectUnauthorized: false,
      });
      assert.equal(reenableTunnel.status, 200);

      const statusAfterReenable = await apiJson(gw.base, 'GET', statusPath, {
        headers: { host: deviceHost },
        rejectUnauthorized: false,
      });
      assert.equal(statusAfterReenable.status, 200);
      assert.equal(statusAfterReenable.json?.data?.state, 'ready');
    } finally {
      if (peerConn !== null) await peerConn.close();
      await gw.close();
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  });

  test('mergeHostedIceServers dedupes STUN URLs, keeps empty config empty, and preserves gateway STUN under the 16-entry cap', () => {
    const turn = {
      urls: 'turn:turn.example.com:3478',
      username: 'turn-user',
      credential: 'turn-secret',
    };
    const stuns = ['stun:edge.example.com:19393', 'stun:edge.example.com:19394'];
    const [mainStun, altStun] = stuns;
    assert.deepEqual(mergeHostedIceServers([turn], stuns), [{ urls: stuns }, turn]);
    assert.deepEqual(
      mergeHostedIceServers([{ urls: 'stun:edge.example.com:19393' }, turn], stuns),
      [{ urls: ['stun:edge.example.com:19394'] }, { urls: 'stun:edge.example.com:19393' }, turn],
      'STUN URLs already present in configured entries are not duplicated',
    );
    const mixedEntry = {
      urls: ['turn:mixed.example.com:3478', mainStun],
      username: 'turn-user',
      credential: 'turn-secret',
    };
    assert.deepEqual(
      mergeHostedIceServers([mixedEntry, turn], stuns),
      [{ urls: [altStun] }, mixedEntry, turn],
      'mixed URL entries keep their STUN URL in place while only missing gateway STUNs are prepended',
    );
    assert.deepEqual(mergeHostedIceServers([], stuns), []);
    assert.deepEqual(mergeHostedIceServers([turn], []), [turn]);
    const fifteenTurn = Array.from({ length: 15 }, (_, i) => ({
      urls: `turn:t${i}.example.com:3478`,
      username: 'turn-user',
      credential: 'turn-secret',
    }));
    const primaryInSixteenth = mergeHostedIceServers(
      [...fifteenTurn, { urls: mainStun }],
      stuns,
    );
    assert.equal(primaryInSixteenth.length, 16);
    assert.deepEqual(primaryInSixteenth[0], { urls: stuns }, 'primary and alt gateway STUN survive the cap');
    assert.deepEqual(primaryInSixteenth.slice(1), fifteenTurn);
    const dualStunInSixteenth = mergeHostedIceServers(
      [...fifteenTurn, { urls: [mainStun, altStun] }],
      stuns,
    );
    assert.equal(dualStunInSixteenth.length, 16);
    assert.deepEqual(dualStunInSixteenth[0], { urls: stuns });
    assert.deepEqual(dualStunInSixteenth.slice(1), fifteenTurn);
    const stunsAlreadyPresent = [
      ...fifteenTurn.slice(0, 14),
      { urls: [mainStun, altStun] },
      turn,
    ];
    assert.deepEqual(
      mergeHostedIceServers(stunsAlreadyPresent, stuns),
      stunsAlreadyPresent,
      'all 16 user entries survive when gateway STUN URLs already appear within the kept slice',
    );
    const sixteen = Array.from({ length: 16 }, (_, i) => ({
      urls: `turn:t${i}.example.com:3478`,
      username: 'turn-user',
      credential: 'turn-secret',
    }));
    const capped = mergeHostedIceServers(sixteen, ['stun:edge.example.com:19393']);
    assert.equal(capped.length, 16);
    assert.deepEqual(capped[0], { urls: ['stun:edge.example.com:19393'] });
  });

  test('isCrossOriginTunnelRequest & sanitizeTunnelRequestHeaders enforce same-origin host matching', () => {
    const host = 'victim.zr.example.com';
    assert.equal(isCrossOriginTunnelRequest({ origin: `https://${host}`, 'sec-fetch-site': 'same-origin' }, host), false);
    assert.equal(isCrossOriginTunnelRequest({ origin: `https://${host}:443` }, host), false);
    assert.equal(isCrossOriginTunnelRequest({}, host), false);
    assert.equal(isCrossOriginTunnelRequest({ origin: `https://${host}:8443` }, `${host}:8443`), false);
    assert.equal(isCrossOriginTunnelRequest({ origin: `https://${host}` }, `${host}:8443`), true);
    assert.equal(isCrossOriginTunnelRequest({ origin: `http://${host}` }, host), true);
    const forwarded = sanitizeTunnelRequestHeaders(
      { origin: `https://${host}:8443`, referer: `http://${host}:8443/chat` },
      { clientIp: '203.0.113.5', hostHeader: `${host}:8443`, preserveUpgrade: false },
    );
    assert.equal(forwarded.origin, `https://${host}:8443`);
    assert.equal(forwarded.referer, undefined);
    assert.equal(isCrossOriginTunnelRequest({ 'sec-fetch-site': 'none' }, host), false);

    assert.equal(isCrossOriginTunnelRequest({ origin: 'https://attacker.zr.example.com', 'sec-fetch-site': 'same-site' }, host), true);
    assert.equal(isCrossOriginTunnelRequest({ origin: 'https://evil.example.org' }, host), true);
    assert.equal(isCrossOriginTunnelRequest({ origin: 'null' }, host), true);
    assert.equal(isCrossOriginTunnelRequest({ origin: `https://${host}/path` }, host), true);
    assert.equal(isCrossOriginTunnelRequest({ 'sec-fetch-site': 'cross-site' }, host), true);
    assert.equal(isCrossOriginTunnelRequest({ 'sec-fetch-site': 'same-site' }, host), true);

    const crossSanitized = sanitizeTunnelRequestHeaders(
      {
        host,
        origin: 'https://attacker.zr.example.com',
        referer: 'https://attacker.zr.example.com/steal',
        cookie: 'zr_gw_session=s1; lg_device=tok1',
      },
      { clientIp: '203.0.113.5', hostHeader: host, preserveUpgrade: false },
    );
    assert.equal(crossSanitized.origin, undefined);
    assert.equal(crossSanitized.referer, undefined);
    assert.equal(crossSanitized.cookie, 'lg_device=tok1');

    const sameSanitized = sanitizeTunnelRequestHeaders(
      {
        host,
        origin: `https://${host}`,
        referer: `https://${host}/chat/1`,
      },
      { clientIp: '203.0.113.5', hostHeader: host, preserveUpgrade: false },
    );
    assert.equal(sameSanitized.origin, `https://${host}`);
    assert.equal(sameSanitized.referer, `https://${host}/chat/1`);
  });

  test('renderTunnelErrorHtml places light-mode override after base .card rule, includes theme-color metas, and escapes HTML', () => {
    const html = renderTunnelErrorHtml({
      status: 503,
      titleZh: '设备离线 <script>',
      titleEn: 'Device "Offline" & Away',
      bodyZh: '请检查 <桌面端>',
      bodyEn: "Check 'host' & retry",
      detail: 'route=<test>&msg="err"',
    });

    const styleMatch = html.match(/<style>([\s\S]*?)<\/style>/);
    assert.ok(styleMatch, 'expected inline <style> block');
    const styleCss = styleMatch[1];

    const baseCardIdx = styleCss.indexOf('.card { max-width:');
    const lightMediaIdx = styleCss.indexOf('@media (prefers-color-scheme: light)');
    assert.ok(baseCardIdx >= 0, 'expected base .card rule');
    assert.ok(lightMediaIdx >= 0, 'expected light-mode media query');
    assert.ok(baseCardIdx < lightMediaIdx, 'base .card rule must appear before @media (prefers-color-scheme: light)');

    const lightMediaCss = styleCss.slice(lightMediaIdx);
    assert.match(lightMediaCss, /body\s*\{[^}]*background:\s*#f8fafc;[^}]*color:\s*#0f172a;/);
    assert.match(lightMediaCss, /\.card\s*\{[^}]*background:\s*#ffffff;[^}]*border-color:\s*#e2e8f0;/);

    assert.match(html, /<meta name="theme-color" media="\(prefers-color-scheme: light\)" content="#f8fafc">/);
    assert.match(html, /<meta name="theme-color" media="\(prefers-color-scheme: dark\)" content="#0f172a">/);

    assert.ok(html.includes('<title>503 · 设备离线 &lt;script&gt; / Device &quot;Offline&quot; &amp; Away</title>'));
    assert.ok(html.includes('<h1>设备离线 &lt;script&gt; · Device &quot;Offline&quot; &amp; Away</h1>'));
    assert.ok(html.includes('<p>请检查 &lt;桌面端&gt;</p>'));
    assert.ok(html.includes('<p>Check &#39;host&#39; &amp; retry</p>'));
    assert.ok(html.includes('<p class="detail"><code>route=&lt;test&gt;&amp;msg=&quot;err&quot;</code></p>'));
    assert.ok(!html.includes('<script>'));

    const withoutDetail = renderTunnelErrorHtml({
      status: 404,
      titleZh: '未找到',
      titleEn: 'Not Found',
      bodyZh: '地址无效',
      bodyEn: 'Invalid address',
    });
    assert.ok(!withoutDetail.includes('class="detail"'));
  });

  test('createCachedGatewayStore: idempotency, bounded LRU positive/negative cache, single-flight, and frozen store safety', async () => {
    let nowMs = 10_000;
    const records = new Map([
      ['0011223344556677', { networkId: 'net1', nodeId: 'node1', status: 'authorized', name: 'A', pwaSubdomain: null }],
      ['alpha', { networkId: 'net1', nodeId: 'node2', status: 'authorized', name: 'B', pwaSubdomain: 'alpha' }],
    ]);
    let routeCalls = 0;
    let labelCalls = 0;
    let settingsCalls = 0;
    let pendingResolve = null;

    const rawStore = {
      async getExtendedSettings() {
        settingsCalls += 1;
        return { pwaTunnelEnabled: true };
      },
      async findMemberByHostedRouteId(routeId) {
        routeCalls += 1;
        if (routeId === 'deadbeefdeadbeef') {
          return new Promise((resolve) => {
            pendingResolve = resolve;
          });
        }
        return records.get(routeId) ?? null;
      },
      async findMemberByPwaLabel(label) {
        labelCalls += 1;
        return records.get(label) ?? null;
      },
      async updateMemberProfile() { return {}; },
      async transitionMemberStatus() { return {}; },
      async upsertMemberJoinAttempt() { return null; },
      async removeMember() {},
      async deleteNetwork() {},
      async deleteUser() {},
    };

    const cached = createCachedGatewayStore(rawStore, {
      settingsTtlMs: 2000,
      memberPositiveTtlMs: 3000,
      memberNegativeTtlMs: 1000,
      memberMaxEntries: 3,
      now: () => nowMs,
    });
    assert.equal(createCachedGatewayStore(cached), cached, 'createCachedGatewayStore must be idempotent');

    // Positive cache + normalization (trim + lowercase)
    const r1 = await cached.findMemberByHostedRouteId('  0011223344556677  ');
    const r2 = await cached.findMemberByHostedRouteId('0011223344556677');
    assert.equal(r1?.nodeId, 'node1');
    assert.equal(r2?.nodeId, 'node1');
    assert.equal(routeCalls, 1);

    // Negative cache + shorter TTL
    assert.equal(await cached.findMemberByPwaLabel('MISSING-1'), null);
    assert.equal(await cached.findMemberByPwaLabel(' missing-1 '), null);
    assert.equal(labelCalls, 1);

    // Negative entry expires at +1000ms while positive entry still hits
    nowMs += 1000;
    assert.equal((await cached.findMemberByHostedRouteId('0011223344556677'))?.nodeId, 'node1');
    assert.equal(routeCalls, 1);
    assert.equal(await cached.findMemberByPwaLabel('missing-1'), null);
    assert.equal(labelCalls, 2);

    // Independent LRU eviction under memberMaxEntries=3 (positive and negative maps are isolated):
    // Negative cache currently holds [label:missing-1]
    assert.equal(await cached.findMemberByPwaLabel('missing-2'), null); // [missing-1, missing-2]
    assert.equal(await cached.findMemberByPwaLabel('missing-3'), null); // [missing-1, missing-2, missing-3]
    assert.equal(labelCalls, 4);
    // Touch missing-1 so missing-2 becomes least recently used in the negative cache
    assert.equal(await cached.findMemberByPwaLabel('missing-1'), null);
    assert.equal(labelCalls, 4);
    // Insert missing-4 -> evicts missing-2, retains missing-3, missing-1, missing-4
    assert.equal(await cached.findMemberByPwaLabel('missing-4'), null);
    assert.equal(labelCalls, 5);
    assert.equal(await cached.findMemberByPwaLabel('missing-1'), null);
    assert.equal(await cached.findMemberByPwaLabel('missing-3'), null);
    assert.equal(await cached.findMemberByPwaLabel('missing-4'), null);
    assert.equal(labelCalls, 5, 'most recent negative entries stay cached');
    assert.equal(await cached.findMemberByPwaLabel('missing-2'), null);
    assert.equal(labelCalls, 6, 'least recently used negative entry was evicted');
    // Active positive route was never evicted by negative churn
    assert.equal((await cached.findMemberByHostedRouteId('0011223344556677'))?.nodeId, 'node1');
    assert.equal(routeCalls, 1, 'negative churn must not evict positive route cache');

    // Single-flight coalescing on concurrent cold misses
    const pA = cached.findMemberByHostedRouteId('DEADBEEFDEADBEEF');
    const pB = cached.findMemberByHostedRouteId('  deadbeefdeadbeef ');
    assert.equal(routeCalls, 2, 'concurrent misses must coalesce into one store call');
    pendingResolve({ networkId: 'net1', nodeId: 'nodeSF', status: 'authorized', name: 'SF', pwaSubdomain: null });
    const [resA, resB] = await Promise.all([pA, pB]);
    assert.equal(resA?.nodeId, 'nodeSF');
    assert.equal(resB?.nodeId, 'nodeSF');

    // Interleaved in-flight lookup + write invalidation must not poison cache
    pendingResolve = null;
    await rawStore.removeMember('net1', 'nodeSF');
    const stalePromise = cached.findMemberByHostedRouteId('deadbeefdeadbeef');
    assert.equal(routeCalls, 3);
    const resolveStale = pendingResolve;
    assert.equal(typeof resolveStale, 'function');
    // Write occurs while stalePromise is still in flight
    await rawStore.updateMemberProfile('net1', 'nodeSF', { pwaSubdomain: 'renamed' });
    // Now resolve the stale lookup with outdated data
    resolveStale({ networkId: 'net1', nodeId: 'nodeSF', status: 'authorized', name: 'STALE', pwaSubdomain: null });
    const staleResult = await stalePromise;
    assert.equal(staleResult?.name, 'STALE');
    // Subsequent lookup must miss cache (not poisoned by stale result) and hit store
    pendingResolve = null;
    const freshPromise = cached.findMemberByHostedRouteId('deadbeefdeadbeef');
    assert.equal(routeCalls, 4, 'stale in-flight result must not populate cache after invalidation');
    pendingResolve({ networkId: 'net1', nodeId: 'nodeSF', status: 'authorized', name: 'FRESH', pwaSubdomain: 'renamed' });
    const freshResult = await freshPromise;
    assert.equal(freshResult?.name, 'FRESH');

    // Frozen store disables caching when mutator invalidators fail to attach, preserving write consistency
    let frozenRecord = {
      networkId: 'net1',
      nodeId: 'node-frozen',
      status: 'authorized',
      name: 'Frozen Device',
      pwaSubdomain: 'desk',
    };
    let frozenTunnelEnabled = true;
    const frozenMock = Object.freeze({
      async getExtendedSettings() { return { pwaTunnelEnabled: frozenTunnelEnabled }; },
      async updateExtendedSettings(patch) {
        if (patch.pwaTunnelEnabled !== undefined) frozenTunnelEnabled = patch.pwaTunnelEnabled;
        return { pwaTunnelEnabled: frozenTunnelEnabled };
      },
      async findMemberByHostedRouteId(routeId) {
        return routeId === '0011223344556677' ? frozenRecord : null;
      },
      async findMemberByPwaLabel(label) {
        return frozenRecord !== null && frozenRecord.pwaSubdomain === label ? frozenRecord : null;
      },
      async updateMemberProfile(_netId, _nodeId, patch) {
        if (frozenRecord !== null) frozenRecord = { ...frozenRecord, ...patch };
        return frozenRecord;
      },
    });
    const frozenCached = createCachedGatewayStore(frozenMock, {
      settingsTtlMs: 60_000,
      memberPositiveTtlMs: 60_000,
      memberNegativeTtlMs: 60_000,
      now: () => nowMs,
    });
    assert.equal((await frozenCached.findMemberByPwaLabel('desk'))?.nodeId, 'node-frozen');
    assert.equal(await frozenCached.findMemberByPwaLabel('renamed'), null);
    assert.equal((await frozenCached.getExtendedSettings()).pwaTunnelEnabled, true);
    await frozenCached.updateMemberProfile('net1', 'node-frozen', { pwaSubdomain: 'renamed' });
    await frozenCached.updateExtendedSettings({ pwaTunnelEnabled: false });
    assert.equal(await frozenCached.findMemberByPwaLabel('desk'), null, 'frozen store must not serve stale positive route after write');
    assert.equal((await frozenCached.findMemberByPwaLabel('renamed'))?.nodeId, 'node-frozen', 'frozen store must not serve stale negative route after write');
    assert.equal((await frozenCached.getExtendedSettings()).pwaTunnelEnabled, false, 'frozen store must not serve stale settings after write');

    // Frozen store with private fields returns the original store directly (preserving `#field` access & write consistency)
    class FrozenPrivateStore {
      #record = {
        networkId: 'net1',
        nodeId: 'node-frozen-priv',
        status: 'authorized',
        name: 'Frozen Private Device',
        pwaSubdomain: 'priv',
      };
      #tunnelEnabled = true;

      async getExtendedSettings() {
        return { pwaTunnelEnabled: this.#tunnelEnabled };
      }
      async updateExtendedSettings(patch) {
        if (patch.pwaTunnelEnabled !== undefined) this.#tunnelEnabled = patch.pwaTunnelEnabled;
        return { pwaTunnelEnabled: this.#tunnelEnabled };
      }
      async findMemberByHostedRouteId(routeId) {
        return routeId === '0011223344556677' ? this.#record : null;
      }
      async findMemberByPwaLabel(label) {
        return this.#record !== null && this.#record.pwaSubdomain === label ? this.#record : null;
      }
      async updateMemberProfile(_netId, _nodeId, patch) {
        if (this.#record !== null) this.#record = { ...this.#record, ...patch };
        return this.#record;
      }
    }
    const frozenPrivateStore = Object.freeze(new FrozenPrivateStore());
    const frozenPrivateCached = createCachedGatewayStore(frozenPrivateStore, {
      settingsTtlMs: 60_000,
      memberPositiveTtlMs: 60_000,
      memberNegativeTtlMs: 60_000,
      now: () => nowMs,
    });
    assert.equal(
      frozenPrivateCached,
      frozenPrivateStore,
      'store with both caches disabled must be returned directly without Object.create wrapper',
    );
    assert.equal((await frozenPrivateCached.findMemberByPwaLabel('priv'))?.nodeId, 'node-frozen-priv');
    assert.equal((await frozenPrivateCached.getExtendedSettings()).pwaTunnelEnabled, true);
    await frozenPrivateCached.updateMemberProfile('net1', 'node-frozen-priv', { pwaSubdomain: 'priv2' });
    await frozenPrivateCached.updateExtendedSettings({ pwaTunnelEnabled: false });
    assert.equal(await frozenPrivateCached.findMemberByPwaLabel('priv'), null);
    assert.equal((await frozenPrivateCached.findMemberByPwaLabel('priv2'))?.nodeId, 'node-frozen-priv');
    assert.equal((await frozenPrivateCached.getExtendedSettings()).pwaTunnelEnabled, false);

    // Partially non-configurable store (settings cache attaches, member route cache fails to attach):
    // preserves original store `this` binding and private fields so state mutations never diverge across calls
    class PartialStatefulStore {
      #secretTag = 'priv-ok';
      record = {
        networkId: 'net1',
        nodeId: 'node-partial',
        status: 'authorized',
        name: 'Partial Device',
        pwaSubdomain: 'partial',
      };
      tunnelEnabled = true;
      lookupCount = 0;
      settingsReadCount = 0;

      async getExtendedSettings() {
        this.settingsReadCount += 1;
        return { pwaTunnelEnabled: this.tunnelEnabled, secretTag: this.#secretTag };
      }
      async updateExtendedSettings(patch) {
        if (patch.pwaTunnelEnabled !== undefined) this.tunnelEnabled = patch.pwaTunnelEnabled;
        return { pwaTunnelEnabled: this.tunnelEnabled, secretTag: this.#secretTag };
      }
      async findMemberByHostedRouteId() {
        this.lookupCount += 1;
        return this.record;
      }
      async findMemberByPwaLabel(label) {
        this.lookupCount += 1;
        void this.#secretTag;
        return this.record?.pwaSubdomain === label ? this.record : null;
      }
      async updateMemberProfile(_netId, _nodeId, patch) {
        if (this.record !== null) this.record = { ...this.record, ...patch };
        return this.record;
      }
    }
    const partialStore = new PartialStatefulStore();
    Object.defineProperty(partialStore, 'removeMember', {
      configurable: false,
      writable: false,
      value: async function () {
        this.record = null;
      },
    });
    const partialCached = createCachedGatewayStore(partialStore, {
      settingsTtlMs: 60_000,
      memberPositiveTtlMs: 60_000,
      memberNegativeTtlMs: 60_000,
      now: () => nowMs,
    });
    assert.notEqual(partialCached, partialStore, 'partially attached store still wraps the attached settings cache');
    // Settings cache is attached and caches reads
    assert.equal((await partialCached.getExtendedSettings()).pwaTunnelEnabled, true);
    assert.equal((await partialCached.getExtendedSettings()).pwaTunnelEnabled, true);
    assert.equal(partialStore.settingsReadCount, 1);
    await partialCached.updateExtendedSettings({ pwaTunnelEnabled: false });
    assert.equal((await partialCached.getExtendedSettings()).pwaTunnelEnabled, false);
    assert.equal(partialStore.settingsReadCount, 2);
    // Uncached member fallback methods & non-configurable mutators bind `this` to `partialStore` without diverging
    assert.equal((await partialCached.findMemberByPwaLabel('partial'))?.nodeId, 'node-partial');
    assert.equal(partialStore.lookupCount, 1, 'this.lookupCount must mutate on original store');
    await partialCached.removeMember('net1', 'node-partial');
    assert.equal(partialStore.record, null, 'non-configurable removeMember must mutate this.record on original store');
    assert.equal(
      await partialCached.findMemberByPwaLabel('partial'),
      null,
      'store with non-configurable mutator must fall back to uncached reads and see mutated store state',
    );
    assert.equal(partialStore.lookupCount, 2);
    assert.equal(settingsCalls, 0);
  });

  test('createCachedGatewayStore: all 6 member/cascade write mutators immediately invalidate cached routes', async () => {
    const dir = fs.mkdtempSync(path.join(TMP_ROOT, 'cache-inv-'));
    const sqlite = new SqliteStore({ path: path.join(dir, 'gw.sqlite') });
    try {
      const cached = createCachedGatewayStore(sqlite, {
        memberPositiveTtlMs: 60_000,
        memberNegativeTtlMs: 60_000,
      });

      const user = await sqlite.createUser({
        email: 'inv@example.com',
        passwordHash: await hashPassword('Pass123456!'),
        role: 'user',
      });
      const net = await sqlite.createNetwork({
        ownerId: user.id,
        name: 'Inv Net',
        admissionMode: 'both',
        joinKeyEnc: 'enc-key',
        maxPeers: 8,
      });
      const nodeId = 'a1b2c3d4';
      const routeId = deriveHostedRouteId(net.id, nodeId);

      // 1) Negative cache populated before join -> upsertMemberJoinAttempt invalidates
      assert.equal(await cached.findMemberByHostedRouteId(routeId), null);
      await sqlite.upsertMemberJoinAttempt({
        networkId: net.id,
        nodeId,
        publicKeyHex: '11'.repeat(32),
        name: 'Device 1',
        joinKeyMatched: true,
      });
      assert.equal((await cached.findMemberByHostedRouteId(routeId))?.nodeId, nodeId, 'upsertMemberJoinAttempt invalidates negative cache');

      // 2) updateMemberProfile invalidates custom subdomain lookup
      assert.equal(await cached.findMemberByPwaLabel('desk'), null);
      await sqlite.updateMemberProfile(net.id, nodeId, { pwaSubdomain: 'desk' });
      assert.equal((await cached.findMemberByPwaLabel('desk'))?.nodeId, nodeId, 'updateMemberProfile invalidates label cache');
      assert.equal((await cached.findMemberByHostedRouteId(routeId))?.pwaSubdomain, 'desk', 'updateMemberProfile invalidates route cache');

      // Telemetry flushes only update usage/telemetry columns and must NOT invalidate the member route cache
      let routeReadCount = 0;
      let labelReadCount = 0;
      const origRouteRead = sqlite.findMemberByHostedRouteId.bind(sqlite);
      const origLabelRead = sqlite.findMemberByPwaLabel.bind(sqlite);
      sqlite.findMemberByHostedRouteId = async (...args) => {
        routeReadCount += 1;
        return origRouteRead(...args);
      };
      sqlite.findMemberByPwaLabel = async (...args) => {
        labelReadCount += 1;
        return origLabelRead(...args);
      };
      await sqlite.flushMemberTelemetry([
        {
          networkId: net.id,
          nodeId,
          relayBytesDelta: 4096,
          lastIp: '127.0.0.1',
          lastSeenAt: new Date().toISOString(),
        },
      ]);
      assert.equal((await cached.findMemberByPwaLabel('desk'))?.nodeId, nodeId);
      assert.equal((await cached.findMemberByHostedRouteId(routeId))?.pwaSubdomain, 'desk');
      assert.equal(labelReadCount, 0, 'flushMemberTelemetry must not clear cached label routes');
      assert.equal(routeReadCount, 0, 'flushMemberTelemetry must not clear cached hosted routes');
      sqlite.findMemberByHostedRouteId = origRouteRead;
      sqlite.findMemberByPwaLabel = origLabelRead;

      // 3) transitionMemberStatus (approve, pause, resume) immediately invalidates
      await sqlite.transitionMemberStatus(net.id, nodeId, 'approve');
      assert.equal((await cached.findMemberByPwaLabel('desk'))?.status, 'authorized', 'transitionMemberStatus(approve) invalidates label cache');
      await sqlite.transitionMemberStatus(net.id, nodeId, 'pause');
      assert.equal((await cached.findMemberByPwaLabel('desk'))?.status, 'paused', 'transitionMemberStatus(pause) invalidates label cache');
      assert.equal((await cached.findMemberByHostedRouteId(routeId))?.status, 'paused', 'transitionMemberStatus(pause) invalidates route cache');
      await sqlite.transitionMemberStatus(net.id, nodeId, 'resume');
      assert.equal((await cached.findMemberByPwaLabel('desk'))?.status, 'authorized', 'transitionMemberStatus(resume) invalidates label cache');
      assert.equal((await cached.findMemberByHostedRouteId(routeId))?.status, 'authorized', 'transitionMemberStatus(resume) invalidates route cache');

      // 4) removeMember immediately invalidates
      const nodeIdB = 'b2c3d4e5';
      const routeIdB = deriveHostedRouteId(net.id, nodeIdB);
      await sqlite.upsertMemberJoinAttempt({
        networkId: net.id,
        nodeId: nodeIdB,
        publicKeyHex: '33'.repeat(32),
        name: 'Device B',
        joinKeyMatched: true,
      });
      await sqlite.updateMemberProfile(net.id, nodeIdB, { pwaSubdomain: 'deskb' });
      assert.equal((await cached.findMemberByPwaLabel('deskb'))?.nodeId, nodeIdB);
      assert.equal((await cached.findMemberByHostedRouteId(routeIdB))?.nodeId, nodeIdB);
      await sqlite.removeMember(net.id, nodeIdB);
      assert.equal(await cached.findMemberByPwaLabel('deskb'), null, 'removeMember invalidates label cache');
      assert.equal(await cached.findMemberByHostedRouteId(routeIdB), null, 'removeMember invalidates route cache');

      // 5) deleteNetwork immediately invalidates
      await sqlite.upsertMemberJoinAttempt({
        networkId: net.id,
        nodeId: nodeIdB,
        publicKeyHex: '33'.repeat(32),
        name: 'Device B',
        joinKeyMatched: true,
      });
      await sqlite.updateMemberProfile(net.id, nodeIdB, { pwaSubdomain: 'deskb' });
      assert.equal((await cached.findMemberByPwaLabel('deskb'))?.nodeId, nodeIdB);
      await sqlite.deleteNetwork(net.id);
      assert.equal(await cached.findMemberByPwaLabel('deskb'), null, 'deleteNetwork invalidates label cache');
      assert.equal(await cached.findMemberByHostedRouteId(routeIdB), null, 'deleteNetwork invalidates route cache');

      // 6) deleteUser immediately invalidates
      const net2 = await sqlite.createNetwork({
        ownerId: user.id,
        name: 'Inv Net 2',
        admissionMode: 'both',
        joinKeyEnc: 'enc-key-2',
        maxPeers: 8,
      });
      const routeId2 = deriveHostedRouteId(net2.id, nodeId);
      await sqlite.upsertMemberJoinAttempt({
        networkId: net2.id,
        nodeId,
        publicKeyHex: '22'.repeat(32),
        name: 'Device 2',
        joinKeyMatched: true,
      });
      await sqlite.updateMemberProfile(net2.id, nodeId, { pwaSubdomain: 'desk2' });
      assert.equal((await cached.findMemberByPwaLabel('desk2'))?.nodeId, nodeId);
      assert.equal((await cached.findMemberByHostedRouteId(routeId2))?.nodeId, nodeId);
      await sqlite.deleteUser(user.id);
      assert.equal(await cached.findMemberByPwaLabel('desk2'), null, 'deleteUser invalidates label cache');
      assert.equal(await cached.findMemberByHostedRouteId(routeId2), null, 'deleteUser invalidates route cache');
    } finally {
      await sqlite.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('startGateway shares cachedStore across hosted PWA HTTP and WebSocket upgrade paths with immediate write invalidation', async () => {
    const dataDir = fs.mkdtempSync(path.join(TMP_ROOT, 'gw-shared-cache-'));
    const cfg = resolveGatewayConfig({
      ZR_GATEWAY_DATA_DIR: dataDir,
      ZR_GATEWAY_ADMIN_USER: 'admin@example.com',
      ZR_GATEWAY_ADMIN_PASSWORD: 'AdminPassword123!',
      ZR_GATEWAY_PUBLIC_URL: 'https://gw.zr.example.com',
    });
    const gw = await startGateway({ ...cfg, dataDir, port: 0, udpAltPort: 0 });
    try {
      await gw.store.updateExtendedSettings({
        pwaTunnelEnabled: true,
        pwaBaseDomain: 'zr.example.com',
        pwaExternalProxyVerifiedBase: 'zr.example.com',
        pwaExternalProxyVerifiedAt: new Date().toISOString(),
      });
      const admin = await gw.store.findUserByEmail('admin@example.com');
      const net = await gw.store.createNetwork({
        ownerId: admin.id,
        name: 'Shared Cache Net',
        admissionMode: 'both',
        joinKeyEnc: 'enc-key',
        maxPeers: 8,
      });
      const autoNodeId = '11223344';
      const customNodeId = '55667788';
      const autoRouteId = deriveHostedRouteId(net.id, autoNodeId);
      await gw.store.upsertMemberJoinAttempt({
        networkId: net.id,
        nodeId: autoNodeId,
        publicKeyHex: 'aa'.repeat(32),
        name: 'Auto Device',
        joinKeyMatched: true,
      });
      await gw.store.upsertMemberJoinAttempt({
        networkId: net.id,
        nodeId: customNodeId,
        publicKeyHex: 'bb'.repeat(32),
        name: 'Custom Device',
        joinKeyMatched: true,
      });
      await gw.store.updateMemberProfile(net.id, customNodeId, { pwaSubdomain: 'studio' });

      // Instrument underlying store read methods to count actual DB queries
      const counts = { settings: 0, route: 0, label: 0 };
      const origSettings = gw.store.getExtendedSettings.bind(gw.store);
      const origRoute = gw.store.findMemberByHostedRouteId.bind(gw.store);
      const origLabel = gw.store.findMemberByPwaLabel.bind(gw.store);
      gw.store.getExtendedSettings = async (...args) => {
        counts.settings += 1;
        return origSettings(...args);
      };
      gw.store.findMemberByHostedRouteId = async (...args) => {
        counts.route += 1;
        return origRoute(...args);
      };
      gw.store.findMemberByPwaLabel = async (...args) => {
        counts.label += 1;
        return origLabel(...args);
      };

      const attemptWsUpgrade = (hostHeader) =>
        new Promise((resolve) => {
          const ws = new WebSocket(`ws://127.0.0.1:${gw.port}/ws`, {
            headers: { Host: hostHeader },
          });
          let settled = false;
          const done = (status) => {
            if (settled) return;
            settled = true;
            resolve(status);
          };
          ws.on('unexpected-response', (_req, res) => {
            res.resume();
            done(res.statusCode ?? 0);
          });
          ws.on('error', () => done(0));
          ws.on('close', () => done(0));
        });

      const autoHost = `d-${autoRouteId}.zr.example.com`;
      const customHost = 'studio.zr.example.com';
      const unknownHost = 'nonexistent-scan.zr.example.com';

      // Auto-route: 4 HTTP + 2 WS upgrade requests -> 1 settings query + 1 route query total
      for (let i = 0; i < 4; i += 1) {
        const res = await apiJson(gw.base, 'GET', '/', { headers: { host: autoHost } });
        assert.equal(res.status, 503);
      }
      assert.equal(await attemptWsUpgrade(autoHost), 503);
      assert.equal(await attemptWsUpgrade(autoHost), 503);
      assert.equal(counts.settings, 1, 'HTTP and WS must share getExtendedSettings cache');
      assert.equal(counts.route, 1, 'HTTP and WS must share findMemberByHostedRouteId cache');
      assert.equal(counts.label, 0);

      // Custom subdomain: 4 HTTP + 2 WS upgrade requests -> 1 label query total
      for (let i = 0; i < 4; i += 1) {
        const res = await apiJson(gw.base, 'GET', '/', { headers: { host: customHost } });
        assert.equal(res.status, 503);
      }
      assert.equal(await attemptWsUpgrade(customHost), 503);
      assert.equal(await attemptWsUpgrade(customHost), 503);
      assert.equal(counts.settings, 1);
      assert.equal(counts.label, 1, 'HTTP and WS must share findMemberByPwaLabel cache');

      // Unknown subdomain scan: 4 HTTP + 2 WS upgrade requests -> 1 negative-cached label query total
      for (let i = 0; i < 4; i += 1) {
        const res = await apiJson(gw.base, 'GET', '/', { headers: { host: unknownHost } });
        assert.equal(res.status, 404);
      }
      assert.equal(await attemptWsUpgrade(unknownHost), 404);
      assert.equal(await attemptWsUpgrade(unknownHost), 404);
      assert.equal(counts.label, 2, 'unknown subdomain must hit negative cache across HTTP and WS');

      // Reject (revoke) custom member -> next HTTP & WS immediately reflect 404 without waiting for TTL
      await gw.store.transitionMemberStatus(net.id, customNodeId, 'reject');
      const revokedHttp = await apiJson(gw.base, 'GET', '/', { headers: { host: customHost } });
      assert.equal(revokedHttp.status, 404);
      assert.equal(await attemptWsUpgrade(customHost), 404);
      assert.equal(counts.label, 3, 'revocation invalidates cache and re-caches negative result');
    } finally {
      await gw.close();
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  });

  test('createCachedGatewayStore: flood of distinct unknown subdomains leaves cached active positive routes intact', async () => {
    let nowMs = 50_000;
    const positiveRoutes = new Map([
      ['0011223344556677', { networkId: 'net1', nodeId: 'node1', status: 'authorized', name: 'Auto-1', pwaSubdomain: null }],
      ['8899aabbccddeeff', { networkId: 'net1', nodeId: 'node2', status: 'authorized', name: 'Auto-2', pwaSubdomain: null }],
    ]);
    const positiveLabels = new Map([
      ['studio', { networkId: 'net1', nodeId: 'node3', status: 'authorized', name: 'Studio', pwaSubdomain: 'studio' }],
      ['office', { networkId: 'net1', nodeId: 'node4', status: 'authorized', name: 'Office', pwaSubdomain: 'office' }],
    ]);
    let routeCalls = 0;
    let labelCalls = 0;

    const rawStore = {
      async findMemberByHostedRouteId(routeId) {
        routeCalls += 1;
        return positiveRoutes.get(routeId) ?? null;
      },
      async findMemberByPwaLabel(label) {
        labelCalls += 1;
        return positiveLabels.get(label) ?? null;
      },
    };

    // Default capacity (1024 positive / 1024 negative): warm all active routes, then flood 1,200 distinct random labels
    const cached = createCachedGatewayStore(rawStore, { now: () => nowMs });
    assert.equal((await cached.findMemberByHostedRouteId('0011223344556677'))?.nodeId, 'node1');
    assert.equal((await cached.findMemberByHostedRouteId('8899aabbccddeeff'))?.nodeId, 'node2');
    assert.equal((await cached.findMemberByPwaLabel('studio'))?.nodeId, 'node3');
    assert.equal((await cached.findMemberByPwaLabel('office'))?.nodeId, 'node4');
    assert.equal(routeCalls, 2);
    assert.equal(labelCalls, 2);

    const floodCount = 1200;
    for (let i = 0; i < floodCount; i += 1) {
      assert.equal(await cached.findMemberByPwaLabel(`rand-attacker-${i}`), null);
    }
    assert.equal(labelCalls, 2 + floodCount);

    // Every previously cached positive route & custom subdomain must still hit the positive cache (0 extra DB queries)
    assert.equal((await cached.findMemberByHostedRouteId('0011223344556677'))?.nodeId, 'node1');
    assert.equal((await cached.findMemberByHostedRouteId('8899aabbccddeeff'))?.nodeId, 'node2');
    assert.equal((await cached.findMemberByPwaLabel('studio'))?.nodeId, 'node3');
    assert.equal((await cached.findMemberByPwaLabel('office'))?.nodeId, 'node4');
    assert.equal(routeCalls, 2, 'unknown subdomain flood must not evict positive auto-route entries');
    assert.equal(labelCalls, 2 + floodCount, 'unknown subdomain flood must not evict positive custom-subdomain entries');

    // Recent negative entries within the 1,024 negative cap remain cached while the oldest negative entry was evicted
    assert.equal(await cached.findMemberByPwaLabel(`rand-attacker-${floodCount - 1}`), null);
    assert.equal(labelCalls, 2 + floodCount, 'most recent negative entry stays cached');
    assert.equal(await cached.findMemberByPwaLabel('rand-attacker-0'), null);
    assert.equal(labelCalls, 2 + floodCount + 1, 'oldest negative entry was evicted under negative cap');
  });

  test('createCachedGatewayStore: PgStore disables positive route cache, positive in-flight sharing, and settings cache by default', async () => {
    let nowMs = 100_000;
    let activeOwner = {
      network_id: 'net1',
      node_id: 'device-a',
      status: 'authorized',
      name: 'Device A',
      pwa_subdomain: 'studio',
    };
    let tunnelEnabled = true;
    let baseDomain = 'zr.example.com';
    let queryCount = 0;
    let settingsQueryCount = 0;
    let holdNextQuery = false;
    let releaseHeldQuery = null;

    const pgStore = new PgStore(async (sql, params) => {
      if (sql.includes('FROM system_settings')) {
        settingsQueryCount += 1;
        return {
          rows: [
            { key: 'pwa_tunnel_enabled', value: tunnelEnabled ? 'true' : 'false' },
            { key: 'pwa_base_domain', value: baseDomain },
            { key: 'pwa_ext_verified_base', value: baseDomain },
            { key: 'pwa_ext_verified_at', value: '2026-12-24T00:00:00.000Z' },
            { key: 'pwa_allow_user_subdomain', value: 'true' },
          ],
          rowCount: 5,
        };
      }
      queryCount += 1;
      // Capture snapshot before yielding to simulate a DB read that completed before another replica mutated the row
      const snapshot = activeOwner === null ? null : { ...activeOwner };
      if (holdNextQuery) {
        holdNextQuery = false;
        await new Promise((resolve) => {
          releaseHeldQuery = resolve;
        });
      }
      if (sql.includes('WHERE pwa_subdomain = $1') && params?.[0] === 'studio') {
        return { rows: snapshot !== null ? [snapshot] : [], rowCount: snapshot !== null ? 1 : 0 };
      }
      if (sql.includes('WHERE hosted_route_id = $1') && params?.[0] === '0011223344556677') {
        return { rows: snapshot !== null ? [snapshot] : [], rowCount: snapshot !== null ? 1 : 0 };
      }
      return { rows: [], rowCount: 0 };
    });

    // Default PgStore wrapping: positive member-route caching is disabled so cross-replica reassignment is visible immediately
    const cachedPg = createCachedGatewayStore(pgStore, { now: () => nowMs });
    const first = await cachedPg.findMemberByPwaLabel('studio');
    assert.equal(first?.nodeId, 'device-a');
    assert.equal(queryCount, 1);

    // Another replica reassigns `studio` from Device A to Device B without firing local mutators
    activeOwner = {
      network_id: 'net1',
      node_id: 'device-b',
      status: 'authorized',
      name: 'Device B',
      pwa_subdomain: 'studio',
    };
    const second = await cachedPg.findMemberByPwaLabel('studio');
    assert.equal(second?.nodeId, 'device-b', 'PgStore must not serve stale positive route across replicas by default');
    assert.equal(queryCount, 2);

    // Positive hosted_route_id lookups are also uncached by default on PgStore
    assert.equal((await cachedPg.findMemberByHostedRouteId('0011223344556677'))?.nodeId, 'device-b');
    assert.equal((await cachedPg.findMemberByHostedRouteId('0011223344556677'))?.nodeId, 'device-b');
    assert.equal(queryCount, 4);

    // Negative lookups on PgStore are still cached (cannot misroute across devices)
    assert.equal(await cachedPg.findMemberByPwaLabel('unknown-host'), null);
    assert.equal(await cachedPg.findMemberByPwaLabel('unknown-host'), null);
    assert.equal(queryCount, 5, 'PgStore still negative-caches unknown subdomains');

    // When memberPositiveTtlMs === 0, do NOT coalesce onto an older in-flight DB query Promise:
    // Request 1 captures old owner (device-b) before yielding; another replica reassigns to device-c before Request 2 arrives
    holdNextQuery = true;
    const inFlightOld = cachedPg.findMemberByPwaLabel('studio');
    assert.equal(queryCount, 6);
    activeOwner = {
      network_id: 'net1',
      node_id: 'device-c',
      status: 'authorized',
      name: 'Device C',
      pwa_subdomain: 'studio',
    };
    const freshAfterReassign = await cachedPg.findMemberByPwaLabel('studio');
    assert.equal(queryCount, 7, 'memberPositiveTtlMs === 0 must not coalesce onto older in-flight lookup');
    assert.equal(freshAfterReassign?.nodeId, 'device-c', 'second request must observe reassigned owner immediately');
    releaseHeldQuery();
    assert.equal((await inFlightOld)?.nodeId, 'device-b');

    // Same regression check for cross-replica device removal while an older lookup is in flight
    holdNextQuery = true;
    const inFlightBeforeRemove = cachedPg.findMemberByPwaLabel('studio');
    assert.equal(queryCount, 8);
    activeOwner = null;
    const freshAfterRemove = await cachedPg.findMemberByPwaLabel('studio');
    assert.equal(queryCount, 9);
    assert.equal(freshAfterRemove, null, 'second request must observe device removal immediately');
    releaseHeldQuery();
    assert.equal((await inFlightBeforeRemove)?.nodeId, 'device-c');
    // Stale in-flight positive result must not poison cache for subsequent requests
    assert.equal(await cachedPg.findMemberByPwaLabel('studio'), null);

    // Out-of-order regression when memberPositiveTtlMs === 0:
    // Older in-flight `null` queries started before cross-replica binding resolve AFTER a newer read already
    // returned a valid device -> they must NOT populate negativeMemberCache and flip the live route back to 404.
    nowMs += 2000; // expire prior negative cache entry for 'studio'
    activeOwner = null;
    const heldNullResolvers = [];
    const origPgQuery = pgStore.findMemberByPwaLabel.bind(pgStore);
    let interceptCount = 0;
    pgStore.findMemberByPwaLabel = async (label) => {
      if (label === 'studio' && interceptCount < 2) {
        interceptCount += 1;
        await new Promise((resolve) => {
          heldNullResolvers.push(resolve);
        });
        return null;
      }
      return origPgQuery(label);
    };
    const olderNull1 = cachedPg.findMemberByPwaLabel('studio');
    const olderNull2 = cachedPg.findMemberByPwaLabel('studio');
    assert.equal(heldNullResolvers.length, 2);

    // Another replica binds 'studio' to device-d; newer read resolves with valid device before older null reads finish
    activeOwner = {
      network_id: 'net1',
      node_id: 'device-d',
      status: 'authorized',
      name: 'Device D',
      pwa_subdomain: 'studio',
    };
    const newerValid = await cachedPg.findMemberByPwaLabel('studio');
    assert.equal(newerValid?.nodeId, 'device-d');

    // Now the older in-flight `null` reads resolve out of order
    heldNullResolvers[0]();
    assert.equal(await olderNull1, null);
    assert.equal(
      (await cachedPg.findMemberByPwaLabel('studio'))?.nodeId,
      'device-d',
      'older null query must not overwrite newer valid route with negative cache',
    );
    heldNullResolvers[1]();
    assert.equal(await olderNull2, null);
    assert.equal(
      (await cachedPg.findMemberByPwaLabel('studio'))?.nodeId,
      'device-d',
      'second older null query must not flip live route back to 404',
    );

    // A genuinely NEWER null read after cross-replica removal still populates negativeMemberCache
    activeOwner = null;
    const countBeforeNewNull = queryCount;
    assert.equal(await cachedPg.findMemberByPwaLabel('studio'), null);
    assert.equal(await cachedPg.findMemberByPwaLabel('studio'), null);
    assert.equal(
      queryCount,
      countBeforeNewNull + 1,
      'newer null read after removal must still be negative-cached',
    );
    pgStore.findMemberByPwaLabel = origPgQuery;

    // Cross-replica ExtendedSystemSettings tunnel disable on PgStore WS upgrade path (no 2s stale window)
    nowMs += 2000;
    activeOwner = {
      network_id: 'net1',
      node_id: 'device-c',
      status: 'authorized',
      name: 'Device C',
      pwa_subdomain: 'studio',
    };
    const wsUpgradeReq = { headers: { host: 'studio.zr.example.com' } };
    const beforeDisable = await resolveIncomingPwaTarget({
      req: wsUpgradeReq,
      store: cachedPg,
      configPublicUrl: 'https://gw.zr.example.com',
    });
    assert.equal(beforeDisable?.state.status, 'ready');
    assert.equal(beforeDisable?.target.nodeId, 'device-c');
    assert.equal(settingsQueryCount, 1);

    // Replica B disables PWA tunnel -> Replica A WS upgrade immediately sees disabled state at +0ms
    tunnelEnabled = false;
    const afterDisable = await resolveIncomingPwaTarget({
      req: wsUpgradeReq,
      store: cachedPg,
      configPublicUrl: 'https://gw.zr.example.com',
    });
    assert.equal(afterDisable?.state.status, 'disabled', 'PgStore WS upgrade must immediately observe cross-replica tunnel disable');
    assert.equal(afterDisable?.target, null);
    assert.equal(settingsQueryCount, 2);

    // Replica B re-enables on a different baseDomain -> old domain immediately stops matching at +0ms
    tunnelEnabled = true;
    baseDomain = 'other.example.com';
    const afterDomainChange = await resolveIncomingPwaTarget({
      req: wsUpgradeReq,
      store: cachedPg,
      configPublicUrl: 'https://gw.zr.example.com',
    });
    assert.equal(afterDomainChange, null, 'PgStore WS upgrade must immediately observe cross-replica domain change');
    assert.equal(settingsQueryCount, 3);
    baseDomain = 'zr.example.com';

    // Explicit opt-in TTL enables bounded positive caching, single-flight, and settings caching on PgStore
    tunnelEnabled = true;
    const optedInPg = createCachedGatewayStore(pgStore, {
      settingsTtlMs: 500,
      memberPositiveTtlMs: 500,
      now: () => nowMs,
    });
    const optCountBefore = queryCount;
    const optSettingsBefore = settingsQueryCount;
    assert.equal((await optedInPg.getExtendedSettings()).pwaTunnelEnabled, true);
    assert.equal((await optedInPg.getExtendedSettings()).pwaTunnelEnabled, true);
    assert.equal(settingsQueryCount, optSettingsBefore + 1, 'explicit settingsTtlMs enables settings caching on PgStore');
    assert.equal((await optedInPg.findMemberByPwaLabel('studio'))?.nodeId, 'device-c');
    assert.equal((await optedInPg.findMemberByPwaLabel('studio'))?.nodeId, 'device-c');
    assert.equal(queryCount, optCountBefore + 1, 'explicit memberPositiveTtlMs enables positive caching on PgStore');
    nowMs += 500;
    holdNextQuery = true;
    const sfOpt1 = optedInPg.findMemberByPwaLabel('studio');
    const sfOpt2 = optedInPg.findMemberByPwaLabel('studio');
    assert.equal(queryCount, optCountBefore + 2, 'opted-in positive TTL expires and coalesces concurrent misses');
    releaseHeldQuery();
    const [sfRes1, sfRes2] = await Promise.all([sfOpt1, sfOpt2]);
    assert.equal(sfRes1?.nodeId, 'device-c');
    assert.equal(sfRes2?.nodeId, 'device-c');

    // Config env parsing for ZR_GATEWAY_MEMBER_ROUTE_CACHE_TTL_MS
    assert.equal(resolveGatewayConfig({}).memberRouteCacheTtlMs, undefined);
    assert.equal(resolveGatewayConfig({ ZR_GATEWAY_MEMBER_ROUTE_CACHE_TTL_MS: '0' }).memberRouteCacheTtlMs, 0);
    assert.equal(resolveGatewayConfig({ ZR_GATEWAY_MEMBER_ROUTE_CACHE_TTL_MS: '500' }).memberRouteCacheTtlMs, 500);
    assert.equal(resolveGatewayConfig({ ZR_GATEWAY_MEMBER_ROUTE_CACHE_TTL_MS: '60000' }).memberRouteCacheTtlMs, 60_000);
    for (const bad of ['-1', '60001', 'abc', '1.5']) {
      assert.throws(
        () => resolveGatewayConfig({ ZR_GATEWAY_MEMBER_ROUTE_CACHE_TTL_MS: bad }),
        /ZR_GATEWAY_MEMBER_ROUTE_CACHE_TTL_MS/,
      );
    }
  });
});

describe('TunnelDuplex Bidirectional Rate-Limit Retry Timers', () => {
  async function createRateLimitedUpgradeHarness() {
    const networkId = 'net-timer-split';
    const nodeId = 'aabbccdd';
    const routeId = deriveHostedRouteId(networkId, nodeId);
    let rateLimited = false;
    let rateLimitHits = 0;
    let connHash = 0;
    const sentFrames = [];
    const receivedInbound = [];

    const hub = {
      isPeerOnline: () => true,
      sendHostedFrame(_net, _node, buf) {
        const frame = decodeHostedFrame(buf);
        assert.ok(frame !== null, 'expected valid hosted frame');
        sentFrames.push(frame);
        if (frame.type === HostedFrameType.OPEN) {
          connHash = frame.connHash;
          queueMicrotask(() => {
            tunnel.handlePeerBinaryFrame(
              networkId,
              nodeId,
              encodeHostedFrame(HostedFrameType.OPEN_OK, frame.connHash, HOSTED_DEFAULT_WINDOW_BYTES),
            );
          });
        }
        return true;
      },
      consumeTunnelTraffic() {
        if (rateLimited) {
          rateLimitHits += 1;
          return { allowed: false, retryAfterMs: 50, reason: 'rate' };
        }
        return { allowed: true, retryAfterMs: 0 };
      },
    };

    const tunnel = new SelfHostedPwaTunnel(hub);
    tunnel.setRouteReady(routeId, networkId, nodeId, true, 1);

    const clientSocket = new Duplex({
      read() {},
      write(chunk, _encoding, callback) {
        receivedInbound.push(Buffer.from(chunk));
        callback();
      },
    });

    await tunnel.handleUpgradeRequest({
      req: {
        method: 'GET',
        url: '/ws',
        headers: {
          host: 'studio.zr.example.com',
          upgrade: 'websocket',
          connection: 'Upgrade',
        },
      },
      socket: clientSocket,
      head: Buffer.alloc(0),
      target: {
        networkId,
        nodeId,
        status: 'authorized',
        name: 'Test Desktop',
        pwaSubdomain: 'studio',
      },
      routeId,
      state: {
        status: 'ready',
        reason: 'ok',
        tlsMode: 'native',
        baseDomain: 'zr.example.com',
        consoleHost: 'zr.example.com',
        publicPort: 443,
        consoleCoveredByCert: true,
        allowUserSubdomain: true,
        tutorialUrl: 'https://zen-remote.com/en/docs/gateway',
      },
      fqdn: 'studio.zr.example.com',
      clientIp: '203.0.113.10',
    });

    await waitFor(() => sentFrames.some((f) => f.type === HostedFrameType.DATA), 1000);
    sentFrames.length = 0;

    return {
      networkId,
      nodeId,
      get connHash() {
        return connHash;
      },
      tunnel,
      clientSocket,
      sentFrames,
      receivedInbound,
      setRateLimited(value) {
        rateLimited = value;
      },
      getRateLimitHits() {
        return rateLimitHits;
      },
      sendInboundData(totalBytes) {
        let remaining = totalBytes;
        let seq = 0;
        while (remaining > 0) {
          const size = Math.min(remaining, HOSTED_MAX_PAYLOAD_BYTES);
          tunnel.handlePeerBinaryFrame(
            networkId,
            nodeId,
            encodeHostedFrame(HostedFrameType.DATA, connHash, seq++, Buffer.alloc(size, 0x61)),
          );
          remaining -= size;
        }
      },
    };
  }

  test('Path A: inbound credit retry timer does not block concurrent outbound rate-limit retry', async () => {
    const h = await createRateLimitedUpgradeHarness();
    try {
      const creditThreshold = Math.floor(HOSTED_DEFAULT_WINDOW_BYTES * HOSTED_CREDIT_THRESHOLD_RATIO);
      h.setRateLimited(true);

      // Inbound reaches 50% credit threshold under 50ms rate limit -> arms creditRetryTimer
      h.sendInboundData(creditThreshold);
      const hitsAfterInbound = h.getRateLimitHits();
      assert.ok(hitsAfterInbound > 0, 'inbound should have hit rate limit');
      assert.equal(h.sentFrames.length, 0, 'CREDIT must wait for retryAfterMs while rate limited');

      // Within the 50ms window, client writes outbound data -> must arm independent outRetryTimer
      const outboundPayload = Buffer.from('outbound-during-credit-retry-window');
      h.clientSocket.push(outboundPayload);
      await waitFor(() => h.getRateLimitHits() >= hitsAfterInbound + 1, 200);
      assert.equal(h.sentFrames.length, 0);

      // Lift rate limit before timers fire; both CREDIT and outbound DATA must be emitted
      h.setRateLimited(false);
      await waitFor(
        () =>
          h.sentFrames.some((f) => f.type === HostedFrameType.CREDIT) &&
          h.sentFrames.some((f) => f.type === HostedFrameType.DATA),
        1000,
      );

      const totalCredit = h.sentFrames
        .filter((f) => f.type === HostedFrameType.CREDIT)
        .reduce((sum, f) => sum + f.streamSeq, 0);
      assert.equal(totalCredit, creditThreshold);

      const outboundData = Buffer.concat(
        h.sentFrames.filter((f) => f.type === HostedFrameType.DATA).map((f) => f.payload),
      );
      assert.equal(outboundData.toString('utf8'), outboundPayload.toString('utf8'));
    } finally {
      h.clientSocket.destroy();
    }
  });

  test('Path B: outbound rate-limit retry timer does not drop concurrent inbound CREDIT replenishment', async () => {
    const h = await createRateLimitedUpgradeHarness();
    try {
      h.setRateLimited(true);

      // Outbound hits 50ms rate limit first -> arms outRetryTimer
      const outboundPayload = Buffer.from('outbound-arms-out-retry-timer');
      h.clientSocket.push(outboundPayload);
      await waitFor(() => h.getRateLimitHits() >= 1, 200);
      const hitsAfterOutbound = h.getRateLimitHits();
      assert.equal(h.sentFrames.length, 0);

      // Within the 50ms window, peer fills the entire 512 KiB initial window -> must arm independent creditRetryTimer
      h.sendInboundData(HOSTED_DEFAULT_WINDOW_BYTES);
      assert.ok(h.getRateLimitHits() > hitsAfterOutbound);
      assert.equal(h.sentFrames.length, 0, 'neither DATA nor CREDIT should be sent while rate limited');

      // Lift rate limit before timers fire; both outbound DATA and CREDIT for full 512 KiB must be emitted
      h.setRateLimited(false);
      await waitFor(
        () =>
          h.sentFrames.some((f) => f.type === HostedFrameType.DATA) &&
          h.sentFrames.some((f) => f.type === HostedFrameType.CREDIT),
        1000,
      );

      const outboundData = Buffer.concat(
        h.sentFrames.filter((f) => f.type === HostedFrameType.DATA).map((f) => f.payload),
      );
      assert.equal(outboundData.toString('utf8'), outboundPayload.toString('utf8'));

      const totalCredit = h.sentFrames
        .filter((f) => f.type === HostedFrameType.CREDIT)
        .reduce((sum, f) => sum + f.streamSeq, 0);
      assert.equal(totalCredit, HOSTED_DEFAULT_WINDOW_BYTES);
    } finally {
      h.clientSocket.destroy();
    }
  });

  test('early emitCredit clears pending creditRetryTimer and stream close clears both pending timers', async () => {
    const h1 = await createRateLimitedUpgradeHarness();
    try {
      const creditThreshold = Math.floor(HOSTED_DEFAULT_WINDOW_BYTES * HOSTED_CREDIT_THRESHOLD_RATIO);
      h1.setRateLimited(true);
      h1.sendInboundData(creditThreshold);
      assert.equal(h1.sentFrames.length, 0);

      // Rate limit lifts and another inbound chunk triggers immediate emitCredit() before the 50ms timer fires
      h1.setRateLimited(false);
      h1.sendInboundData(HOSTED_MAX_PAYLOAD_BYTES);
      const creditsImmediate = h1.sentFrames.filter((f) => f.type === HostedFrameType.CREDIT);
      assert.equal(creditsImmediate.length, 1);
      assert.equal(creditsImmediate[0].streamSeq, creditThreshold + HOSTED_MAX_PAYLOAD_BYTES);

      // A small subsequent chunk must NOT be credited early by a stale creditRetryTimer
      h1.sendInboundData(1024);
      await new Promise((resolve) => setTimeout(resolve, 100));
      const creditsAfterWait = h1.sentFrames.filter((f) => f.type === HostedFrameType.CREDIT);
      assert.equal(creditsAfterWait.length, 1, 'stale creditRetryTimer must not emit early credit for small chunk');
    } finally {
      h1.clientSocket.destroy();
    }

    const h2 = await createRateLimitedUpgradeHarness();
    const originalSetTimeout = globalThis.setTimeout;
    const originalClearTimeout = globalThis.clearTimeout;
    let fakeNow = 0;
    let nextTimerId = 1;
    const trackedTimers = new Map();
    const retryTimers = () =>
      [...trackedTimers.values()].filter((entry) => entry.delay === 50 && !entry.cleared && !entry.fired);
    const advanceFakeTimers = (ms) => {
      fakeNow += ms;
      while (true) {
        const due = [...trackedTimers.values()]
          .filter((entry) => !entry.cleared && !entry.fired && entry.dueAt <= fakeNow)
          .sort((a, b) => a.dueAt - b.dueAt || a.id - b.id);
        if (due.length === 0) break;
        const entry = due[0];
        entry.fired = true;
        entry.fn(...entry.args);
      }
    };
    globalThis.setTimeout = (fn, delay = 0, ...args) => {
      const id = nextTimerId++;
      const handle = {
        id,
        unref() {
          return handle;
        },
        ref() {
          return handle;
        },
      };
      trackedTimers.set(handle, {
        id,
        handle,
        fn,
        args,
        delay: Number(delay) || 0,
        dueAt: fakeNow + (Number(delay) || 0),
        cleared: false,
        fired: false,
      });
      return handle;
    };
    globalThis.clearTimeout = (handle) => {
      const entry = trackedTimers.get(handle);
      if (entry) {
        entry.cleared = true;
        return;
      }
      originalClearTimeout(handle);
    };
    try {
      const creditThreshold = Math.floor(HOSTED_DEFAULT_WINDOW_BYTES * HOSTED_CREDIT_THRESHOLD_RATIO);
      h2.setRateLimited(true);
      h2.sendInboundData(creditThreshold);
      const pendingAfterInbound = retryTimers();
      assert.equal(pendingAfterInbound.length, 1, 'creditRetryTimer must be pending after inbound rate limit');
      const creditTimer = pendingAfterInbound[0];

      const hitsAfterInbound = h2.getRateLimitHits();
      h2.clientSocket.push(Buffer.from('pending-before-rst'));
      const deadline = Date.now() + 200;
      while (h2.getRateLimitHits() < hitsAfterInbound + 1) {
        if (Date.now() >= deadline) {
          throw new Error('timed out waiting for outbound rate limit hit');
        }
        await new Promise((resolve) => originalSetTimeout(resolve, 1));
      }

      const pendingBeforeRst = retryTimers();
      assert.equal(
        pendingBeforeRst.length,
        2,
        'both creditRetryTimer and outRetryTimer must be pending before RST',
      );
      const outTimer = pendingBeforeRst.find((entry) => entry !== creditTimer);
      assert.ok(outTimer, 'outRetryTimer must be distinct from creditRetryTimer');
      assert.equal(creditTimer.cleared, false);
      assert.equal(creditTimer.fired, false);
      assert.equal(outTimer.cleared, false);
      assert.equal(outTimer.fired, false);
      assert.equal(h2.sentFrames.length, 0);

      // Peer resets stream while both creditRetryTimer and outRetryTimer are pending
      h2.tunnel.handlePeerBinaryFrame(
        h2.networkId,
        h2.nodeId,
        encodeHostedFrame(HostedFrameType.RST, h2.connHash, 0),
      );
      assert.equal(creditTimer.cleared, true, 'creditRetryTimer must be cleared on RST');
      assert.equal(outTimer.cleared, true, 'outRetryTimer must be cleared on RST');
      assert.equal(retryTimers().length, 0, 'no retry timers may remain active after RST');

      h2.setRateLimited(false);
      advanceFakeTimers(100);
      assert.equal(creditTimer.fired, false, 'creditRetryTimer callback must not fire after RST');
      assert.equal(outTimer.fired, false, 'outRetryTimer callback must not fire after RST');
      assert.equal(
        h2.sentFrames.filter((f) => f.type === HostedFrameType.CREDIT || f.type === HostedFrameType.DATA).length,
        0,
        'no CREDIT or DATA frames may be emitted after stream close',
      );
    } finally {
      globalThis.setTimeout = originalSetTimeout;
      globalThis.clearTimeout = originalClearTimeout;
      h2.clientSocket.destroy();
    }
  });
});
