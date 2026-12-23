// KMN-22: open-source gateway auth & proxy trust alignment.
// Covers Bearer-over-Cookie priority on all /api/v1/ user routes, invalid Bearer
// without Cookie fallback, trusted CIDR/Cloudflare proxy IP & HTTPS gates, active
// admin reset_password OTP revocation without session Cookie, and CSRF exemption.
import { describe, test, before, after, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, createHmac, generateKeyPairSync, sign } from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';

import WebSocket from 'ws';

import { createGatewayApiServer } from '../dist/server.js';
import { startGateway } from '../dist/main.js';
import { SqliteStore } from '../dist/store/sqlite-store.js';
import { deriveMasterKeyFromSecret } from '../dist/master-key.js';
import { ZR_NATIVE_TLS_SYMBOL } from '../dist/tls/dual-protocol-server.js';
import { accountPasswordRateLimiter } from '../dist/http/routes-account.js';
import { deriveHostedRouteId } from '../dist/pwa-tunnel/domain.js';
import {
  HOSTED_DEFAULT_WINDOW_BYTES,
  HostedFrameType,
  decodeHostedFrame,
  encodeHostedFrame,
  parseOpenPayload,
} from '../dist/pwa-tunnel/protocol.js';
import {
  CLOUDFLARE_IPS,
  TRUSTED_PROXY_KEYWORD_CLOUDFLARE,
  configureTrustedProxies,
  encodeSmtpConfig,
  expandTrustedProxyEntries,
  hashOtpCode,
  hasBearerAuthorization,
  ipInCidr,
  isTrustedProxyIp,
  loginAccountRateLimiter,
  loginIpRateLimiter,
  otpSendRateLimiter,
  parseCidr,
  parseIpBytes,
  readBearerToken,
  requestClientIp,
  requestIsHttps,
  resetTrustedProxies,
} from '../dist/http/auth.js';
import {
  ADMIN_EMAIL,
  ADMIN_HASH,
  ADMIN_PASSWORD,
  TENANT_EMAIL,
  TENANT_HASH,
  TENANT_PASSWORD,
  waitFor,
} from './helpers/fixtures.mjs';

const MASTER_KEY = deriveMasterKeyFromSecret('auth-proxy-trust-test');
const HOST = '127.0.0.1';

function seedSettings(overrides = {}) {
  return { allowSignup: false, maxNetworksPerUser: 5, defaultMaxPeers: 8, relayRateKbps: 2048, ...overrides };
}

function resetLimiters() {
  otpSendRateLimiter.clear();
  loginIpRateLimiter.clear();
  loginAccountRateLimiter.clear();
  accountPasswordRateLimiter.clear();
}

async function startServer(opts = {}) {
  const store = opts.store ?? new SqliteStore({ seed: seedSettings(opts.seed) });
  const server = createGatewayApiServer({
    store,
    masterKey: MASTER_KEY,
    publicUrl: opts.publicUrl,
    ...(opts.trustedProxies !== undefined ? { trustedProxies: opts.trustedProxies } : {}),
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, HOST, resolve);
  });
  return { server, store, base: `http://127.0.0.1:${server.address().port}` };
}

async function stopServer(handle) {
  await new Promise((resolve) => {
    handle.server.closeIdleConnections?.();
    handle.server.close(() => resolve());
    handle.server.closeAllConnections?.();
  });
  await handle.store.close();
}

async function api(base, method, reqPath, { body, headers = {}, cookie, origin } = {}) {
  const h = { ...headers };
  const isWrite = method !== 'GET' && method !== 'HEAD';
  if (isWrite && origin === undefined) h.origin = base;
  else if (typeof origin === 'string') h.origin = origin;
  if (cookie !== undefined) h.cookie = cookie;
  let payload;
  if (body !== undefined) {
    payload = JSON.stringify(body);
    h['content-type'] = 'application/json';
  }
  const res = await fetch(base + reqPath, { method, headers: h, body: payload });
  const text = await res.text();
  return {
    status: res.status,
    json: text.length > 0 ? JSON.parse(text) : null,
    setCookies: res.headers.getSetCookie(),
  };
}

function fakeReq({ remoteAddress, headers = {}, encrypted = false, nativeTls = false }) {
  const socket = { remoteAddress };
  if (encrypted) socket.encrypted = true;
  if (nativeTls) socket[ZR_NATIVE_TLS_SYMBOL] = true;
  return { socket, headers };
}

async function listen(server) {
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, HOST, () => {
      server.removeListener('error', reject);
      resolve();
    });
  });
  return server.address().port;
}

function startMockSmtp() {
  const messages = [];
  const server = net.createServer((sock) => {
    let buf = '';
    let inData = false;
    sock.on('error', () => {});
    sock.write('220 mock.local ESMTP\r\n');
    sock.on('data', (chunk) => {
      buf += chunk.toString('utf8');
      if (inData) {
        const end = buf.indexOf('\r\n.\r\n');
        if (end >= 0) {
          messages.push(buf.slice(0, end));
          buf = buf.slice(end + 5);
          inData = false;
          sock.write('250 OK\r\n');
        }
        return;
      }
      let idx;
      while ((idx = buf.indexOf('\r\n')) >= 0) {
        const line = buf.slice(0, idx);
        buf = buf.slice(idx + 2);
        const up = line.toUpperCase();
        if (up.startsWith('EHLO') || up.startsWith('HELO')) {
          sock.write('250 mock.local\r\n');
        } else if (up === 'DATA') {
          inData = true;
          sock.write('354 End data\r\n');
        } else if (up === 'QUIT') {
          sock.write('221 Bye\r\n');
          sock.end();
        } else {
          sock.write('250 OK\r\n');
        }
      }
    });
  });
  return { server, messages };
}

function otpFromMessage(payload) {
  const subjectLine = payload.split('\r\n').find((line) => line.toUpperCase().startsWith('SUBJECT:'));
  assert.ok(subjectLine, `message must have a Subject header:\n${payload}`);
  const encoded = /=\?UTF-8\?B\?([^?]*)\?=/.exec(subjectLine);
  const subject = encoded ? Buffer.from(encoded[1], 'base64').toString('utf8') : subjectLine.slice('Subject:'.length).trim();
  const match = /(\d{6})\s*$/.exec(subject);
  assert.ok(match, `subject must end with the 6-digit code: ${subjectLine}`);
  return match[1];
}

function generatePeerIdentityForTest() {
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

function openPeerSocket(url) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url);
    const messages = [];
    const waiters = [];
    const binaryHandlers = [];
    ws.on('error', () => {});
    ws.on('message', (data, isBinary) => {
      if (isBinary) {
        const buf = Buffer.isBuffer(data) ? data : Buffer.from(data);
        for (const handler of binaryHandlers) handler(buf);
        return;
      }
      const parsed = JSON.parse(Buffer.from(data).toString('utf8'));
      const waiter = waiters.shift();
      if (waiter !== undefined) waiter(parsed);
      else messages.push(parsed);
    });
    ws.once('open', () => {
      resolve({
        ws,
        nextJson(timeoutMs = 5000) {
          if (messages.length > 0) return Promise.resolve(messages.shift());
          return new Promise((res, rej) => {
            const timer = setTimeout(() => {
              const idx = waiters.indexOf(onMsg);
              if (idx >= 0) waiters.splice(idx, 1);
              rej(new Error('timeout waiting for peer JSON'));
            }, timeoutMs);
            const onMsg = (msg) => {
              clearTimeout(timer);
              res(msg);
            };
            waiters.push(onMsg);
          });
        },
        onBinary(fn) {
          binaryHandlers.push(fn);
        },
        close() {
          return new Promise((res) => {
            if (ws.readyState === ws.CLOSED) {
              res();
              return;
            }
            ws.once('close', res);
            ws.close();
          });
        },
      });
    });
    ws.once('error', reject);
  });
}

function sendRawUpgrade(port, host, headers = {}) {
  const socket = net.connect(port, '127.0.0.1');
  socket.on('error', () => {});
  socket.once('connect', () => {
    const lines = [
      'GET /ws HTTP/1.1',
      `Host: ${host}`,
      'Connection: Upgrade',
      'Upgrade: websocket',
      ...Object.entries(headers).map(([key, value]) => `${key}: ${value}`),
      '',
      '',
    ];
    socket.write(lines.join('\r\n'));
  });
  return socket;
}

describe('trusted proxy CIDR helpers', () => {
  afterEach(() => resetTrustedProxies());

  test('parseIpBytes/parseCidr/ipInCidr handle IPv4, IPv6, CIDR boundaries and mapped IPv6', () => {
    assert.deepEqual([...parseIpBytes('192.0.2.10')], [192, 0, 2, 10]);
    assert.equal(parseIpBytes('::ffff:192.0.2.10').length, 4);
    assert.equal(parseIpBytes('2001:db8::1').length, 16);
    assert.equal(parseIpBytes('fe80::1%lo0').length, 16);
    assert.equal(parseIpBytes('[::1]').length, 16);
    assert.equal(parseIpBytes('[2001:db8::1%en0]').length, 16);
    assert.equal(parseIpBytes('2001:db8::1%'), null);
    assert.equal(parseIpBytes('2001:db8::1%bad zone'), null);
    assert.equal(parseIpBytes('[2001:db8::1'), null);
    assert.equal(parseIpBytes('2001:db8::1]'), null);
    assert.equal(parseIpBytes('203.0.113.1%bad'), null);
    assert.equal(parseIpBytes('not-an-ip'), null);
    assert.equal(parseIpBytes('2001:db8:::1'), null);

    assert.deepEqual(parseCidr('10.0.0.0/8'), { family: 4, bytes: parseIpBytes('10.0.0.0'), prefix: 8 });
    assert.equal(parseCidr('127.0.0.1').prefix, 32);
    assert.equal(parseCidr('10.0.0.0/33'), null);
    assert.equal(parseCidr('2001:db8::/129'), null);
    assert.deepEqual(parseCidr('::ffff:192.0.2.0/120'), {
      family: 4,
      bytes: parseIpBytes('192.0.2.0'),
      prefix: 24,
    });
    assert.deepEqual(parseCidr('::ffff:192.0.2.0/96'), {
      family: 4,
      bytes: parseIpBytes('192.0.2.0'),
      prefix: 0,
    });
    assert.deepEqual(parseCidr('::ffff:192.0.2.0/128'), {
      family: 4,
      bytes: parseIpBytes('192.0.2.0'),
      prefix: 32,
    });
    assert.equal(parseCidr('::ffff:192.0.2.0/95'), null);
    assert.equal(parseCidr('203.0.113.1%bad/24'), null);
    assert.equal(parseCidr('2001:db8::1%/64'), null);
    assert.equal(parseCidr('[2001:db8::1/64'), null);

    assert.equal(ipInCidr('10.1.2.3', '10.0.0.0/8'), true);
    assert.equal(ipInCidr('11.0.0.1', '10.0.0.0/8'), false);
    assert.equal(ipInCidr('192.168.1.5', '192.168.1.4/31'), true);
    assert.equal(ipInCidr('192.168.1.6', '192.168.1.4/31'), false);
    assert.equal(ipInCidr('2001:db8:1::1', '2001:db8::/32'), true);
    assert.equal(ipInCidr('2001:db9::1', '2001:db8::/32'), false);
    assert.equal(ipInCidr('::ffff:10.1.2.3', '10.0.0.0/8'), true);
    assert.equal(ipInCidr('192.0.2.5', '::ffff:192.0.2.0/120'), true);
    assert.equal(ipInCidr('192.0.3.5', '::ffff:192.0.2.0/120'), false);
    assert.equal(ipInCidr('10.1.2.3', '2001:db8::/32'), false);
  });

  test('expandTrustedProxyEntries expands cloudflare and configureTrustedProxies gates isTrustedProxyIp', () => {
    assert.equal(TRUSTED_PROXY_KEYWORD_CLOUDFLARE, 'cloudflare');
    const expanded = expandTrustedProxyEntries([` ${TRUSTED_PROXY_KEYWORD_CLOUDFLARE} `, '10.0.0.0/8', '', '127.0.0.1']);
    assert.equal(expanded.length, CLOUDFLARE_IPS.length + 2);
    assert.deepEqual(expanded.slice(0, CLOUDFLARE_IPS.length), [...CLOUDFLARE_IPS]);

    configureTrustedProxies('cloudflare, 192.0.2.0/24');
    assert.equal(isTrustedProxyIp('104.16.0.1'), true);
    assert.equal(isTrustedProxyIp('2606:4700::1'), true);
    assert.equal(isTrustedProxyIp('192.0.2.99'), true);
    assert.equal(isTrustedProxyIp('198.51.100.1'), false);
    assert.equal(isTrustedProxyIp(undefined), false);

    resetTrustedProxies();
    assert.equal(isTrustedProxyIp('104.16.0.1'), false);
    configureTrustedProxies('::ffff:127.0.0.1');
    assert.equal(isTrustedProxyIp('127.0.0.1'), true);
    assert.equal(isTrustedProxyIp('::ffff:127.0.0.1'), true);
  });

  test('readBearerToken parses case-insensitive Bearer prefix and rejects missing/empty tokens', () => {
    assert.equal(readBearerToken(fakeReq({ remoteAddress: '127.0.0.1', headers: { authorization: 'Bearer abc123' } })), 'abc123');
    assert.equal(readBearerToken(fakeReq({ remoteAddress: '127.0.0.1', headers: { authorization: 'bearer  abc123 ' } })), 'abc123');
    assert.equal(readBearerToken(fakeReq({ remoteAddress: '127.0.0.1', headers: { authorization: 'Bearer' } })), null);
    assert.equal(readBearerToken(fakeReq({ remoteAddress: '127.0.0.1', headers: { authorization: 'Bearer ' } })), null);
    assert.equal(readBearerToken(fakeReq({ remoteAddress: '127.0.0.1', headers: { cookie: 'zr_gw_session=abc' } })), null);
    assert.equal(hasBearerAuthorization(fakeReq({ remoteAddress: '127.0.0.1', headers: { authorization: 'Bearer' } })), true);
    assert.equal(hasBearerAuthorization(fakeReq({ remoteAddress: '127.0.0.1', headers: { authorization: 'Bearer   ' } })), true);
    assert.equal(hasBearerAuthorization(fakeReq({ remoteAddress: '127.0.0.1', headers: { authorization: 'bearer abc' } })), true);
    assert.equal(hasBearerAuthorization(fakeReq({ remoteAddress: '127.0.0.1', headers: { authorization: 'BearerX abc' } })), false);
    assert.equal(hasBearerAuthorization(fakeReq({ remoteAddress: '127.0.0.1', headers: { authorization: 'Basic abc' } })), false);
    assert.equal(hasBearerAuthorization(fakeReq({ remoteAddress: '127.0.0.1', headers: {} })), false);
  });
});

describe('requestIsHttps and requestClientIp trust gates', () => {
  afterEach(() => resetTrustedProxies());

  test('untrusted remote ignores spoofed x-forwarded-proto and forwarded IP headers', () => {
    const req = fakeReq({
      remoteAddress: '198.51.100.9',
      headers: {
        'x-forwarded-proto': 'https',
        'x-forwarded-for': '203.0.113.7',
        'x-real-ip': '203.0.113.8',
        'cf-connecting-ip': '203.0.113.9',
      },
    });
    assert.equal(requestIsHttps(req), false);
    assert.equal(requestClientIp(req), '198.51.100.9');
  });

  test('direct TLS markers stay trusted regardless of proxy list', () => {
    assert.equal(requestIsHttps(fakeReq({ remoteAddress: '198.51.100.9', encrypted: true })), true);
    assert.equal(requestIsHttps(fakeReq({ remoteAddress: '198.51.100.9', nativeTls: true })), true);
  });

  test('trusted CIDR proxy trusts first-hop X-Forwarded-Proto https only', () => {
    configureTrustedProxies(['203.0.113.0/24']);
    assert.equal(
      requestIsHttps(fakeReq({ remoteAddress: '203.0.113.5', headers: { 'x-forwarded-proto': 'https, http' } })),
      true,
    );
    assert.equal(
      requestIsHttps(fakeReq({ remoteAddress: '203.0.113.5', headers: { 'x-forwarded-proto': 'http, https' } })),
      false,
    );
    assert.equal(
      requestIsHttps(fakeReq({ remoteAddress: '203.0.113.5', headers: { 'x-forwarded-proto': 'https' } })),
      true,
    );
  });

  test('trusted proxy client IP priority: cf-connecting-ip, x-real-ip, first XFF hop, fallback remote', () => {
    configureTrustedProxies(['203.0.113.0/24']);
    const trusted = (headers) => fakeReq({ remoteAddress: '203.0.113.5', headers });
    assert.equal(
      requestClientIp(trusted({
        'cf-connecting-ip': '198.51.100.1',
        'x-real-ip': '198.51.100.2',
        'x-forwarded-for': '198.51.100.3, 10.0.0.1',
      })),
      '198.51.100.1',
    );
    assert.equal(
      requestClientIp(trusted({
        'cf-connecting-ip': 'not-an-ip',
        'x-real-ip': '2001:db8::42',
        'x-forwarded-for': '198.51.100.3',
      })),
      '2001:db8::42',
    );
    assert.equal(
      requestClientIp(trusted({
        'cf-connecting-ip': '198.51.100.1, 198.51.100.2',
        'x-real-ip': '198.51.100.77, 198.51.100.78',
        'x-forwarded-for': '198.51.100.3, 10.0.0.1',
      })),
      '198.51.100.3',
    );
    assert.equal(
      requestClientIp(trusted({
        'cf-connecting-ip': '203.0.113.1%bad',
        'x-real-ip': '198.51.100.8',
      })),
      '198.51.100.8',
    );
    assert.equal(
      requestClientIp(trusted({
        'cf-connecting-ip': '2001:db8::1%',
        'x-real-ip': '198.51.100.8',
      })),
      '198.51.100.8',
    );
    assert.equal(
      requestClientIp(trusted({
        'cf-connecting-ip': '2001:db8::1%bad zone',
        'x-real-ip': '198.51.100.8',
      })),
      '198.51.100.8',
    );
    assert.equal(
      requestClientIp(trusted({
        'cf-connecting-ip': '[2001:db8::1',
        'x-real-ip': '198.51.100.8',
      })),
      '198.51.100.8',
    );
    assert.equal(
      requestClientIp(trusted({
        'x-real-ip': '203.0.113.1%bad',
        'x-forwarded-for': '198.51.100.9, 10.0.0.1',
      })),
      '198.51.100.9',
    );
    assert.equal(
      requestClientIp(trusted({ 'x-forwarded-for': 'bad-ip, 198.51.100.4' })),
      '203.0.113.5',
    );
    assert.equal(requestClientIp(trusted({})), '203.0.113.5');
  });
});

describe('HTTP Bearer priority over Cookie on /api/v1/ routes', () => {
  let handle;
  let userA;
  let userB;
  let cookieA;
  let tokenB;
  let cookieB;
  let cookieB2;
  let admin;
  let adminCookie;

  before(async () => {
    resetTrustedProxies();
    resetLimiters();
    handle = await startServer();
    userA = await handle.store.createUser({ email: TENANT_EMAIL, passwordHash: TENANT_HASH, role: 'user' });
    userB = await handle.store.createUser({ email: 'second@local', passwordHash: ADMIN_HASH, role: 'user' });
    cookieA = `zr_gw_session=${(await handle.store.createSession(userA.id, 86_400_000)).token}`;
    tokenB = (await handle.store.createSession(userB.id, 86_400_000)).token;
    cookieB = `zr_gw_session=${tokenB}`;
    cookieB2 = `zr_gw_session=${(await handle.store.createSession(userB.id, 86_400_000)).token}`;
    admin = await handle.store.createUser({ email: ADMIN_EMAIL, passwordHash: ADMIN_HASH, role: 'admin' });
    adminCookie = `zr_gw_session=${(await handle.store.createSession(admin.id, 86_400_000)).token}`;
  });

  after(async () => stopServer(handle));

  test('GET /api/v1/auth/me resolves Bearer user over Cookie; invalid Bearer never falls back', async () => {
    const mixed = await api(handle.base, 'GET', '/api/v1/auth/me', {
      cookie: cookieA,
      headers: { authorization: `Bearer ${tokenB}` },
    });
    assert.equal(mixed.status, 200);
    assert.equal(mixed.json.data.authenticated, true);
    assert.equal(mixed.json.data.user.id, userB.id);
    assert.equal(mixed.json.data.user.email, 'second@local');

    for (const authorization of ['Bearer', 'Bearer   ', `Bearer ${'0'.repeat(64)}`]) {
      const invalid = await api(handle.base, 'GET', '/api/v1/auth/me', {
        cookie: cookieA,
        headers: { authorization },
      });
      assert.equal(invalid.status, 200, `authorization ${JSON.stringify(authorization)}`);
      assert.equal(invalid.json.data.authenticated, false);
      assert.equal(invalid.json.data.allowSignup, false);
      assert.equal(invalid.json.data.maxNetworksPerUser, 5);
      assert.equal(invalid.json.data.defaultMaxPeers, 8);
    }
  });

  test('GET /api/v1/networks uses Bearer identity and rejects invalid Bearer without Cookie fallback', async () => {
    const createdA = await api(handle.base, 'POST', '/api/v1/networks', {
      cookie: cookieA,
      body: { name: 'network-a', admissionMode: 'manual' },
    });
    assert.equal(createdA.status, 200);
    const createdB = await api(handle.base, 'POST', '/api/v1/networks', {
      cookie: cookieB,
      body: { name: 'network-b', admissionMode: 'manual' },
    });
    assert.equal(createdB.status, 200);

    const mixed = await api(handle.base, 'GET', '/api/v1/networks', {
      cookie: cookieA,
      headers: { authorization: `Bearer ${tokenB}` },
    });
    assert.equal(mixed.status, 200);
    assert.deepEqual(mixed.json.data.map((n) => n.name), ['network-b']);

    const invalid = await api(handle.base, 'GET', '/api/v1/networks', {
      cookie: cookieA,
      headers: { authorization: `Bearer ${'f'.repeat(64)}` },
    });
    assert.equal(invalid.status, 401);
    assert.equal(invalid.json.error.code, 'UNAUTHENTICATED');

    for (const authorization of ['Bearer', 'Bearer   ']) {
      const emptyBearer = await api(handle.base, 'GET', '/api/v1/networks', {
        cookie: cookieA,
        headers: { authorization },
      });
      assert.equal(emptyBearer.status, 401);
      assert.equal(emptyBearer.json.error.code, 'UNAUTHENTICATED');
    }
  });

  test('PATCH /api/v1/auth/account/password keeps Bearer session and revokes other sessions; invalid Bearer 401', async () => {
    for (const authorization of ['Bearer', 'Bearer   ', `Bearer ${'a'.repeat(64)}`]) {
      const invalid = await api(handle.base, 'PATCH', '/api/v1/auth/account/password', {
        cookie: cookieA,
        headers: { authorization },
        body: { currentPassword: ADMIN_PASSWORD, newPassword: 'Copper!River-742' },
      });
      assert.equal(invalid.status, 401, `authorization ${JSON.stringify(authorization)}`);
      assert.equal(invalid.json.error.code, 'UNAUTHENTICATED');
    }

    const changed = await api(handle.base, 'PATCH', '/api/v1/auth/account/password', {
      cookie: cookieA,
      headers: { authorization: `Bearer ${tokenB}` },
      body: { currentPassword: ADMIN_PASSWORD, newPassword: 'Copper!River-742' },
    });
    assert.equal(changed.status, 200, JSON.stringify(changed.json));

    const meBearer = await api(handle.base, 'GET', '/api/v1/auth/me', {
      headers: { authorization: `Bearer ${tokenB}` },
    });
    assert.equal(meBearer.json.data.authenticated, true);
    assert.equal(meBearer.json.data.user.id, userB.id);

    const meOtherB = await api(handle.base, 'GET', '/api/v1/auth/me', { cookie: cookieB2 });
    assert.equal(meOtherB.json.data.authenticated, false);

    const meA = await api(handle.base, 'GET', '/api/v1/auth/me', { cookie: cookieA });
    assert.equal(meA.json.data.authenticated, true);
    assert.equal(meA.json.data.user.id, userA.id);
  });

  test('GET /api/v1/admin/users rejects empty/invalid Bearer with INVALID_API_KEY without Cookie fallback', async () => {
    for (const authorization of ['Bearer', 'Bearer   ', `Bearer zr_adm_${'0'.repeat(48)}`]) {
      const res = await api(handle.base, 'GET', '/api/v1/admin/users', {
        cookie: adminCookie,
        headers: { authorization },
      });
      assert.equal(res.status, 401, `authorization ${JSON.stringify(authorization)}`);
      assert.equal(res.json.error.code, 'INVALID_API_KEY');
    }
  });

  test('POST /api/v1/auth/logout with mismatched Bearer deletes only the Bearer session and never clears Cookie', async () => {
    const logoutToken = (await handle.store.createSession(userB.id, 86_400_000)).token;
    const res = await api(handle.base, 'POST', '/api/v1/auth/logout', {
      cookie: cookieA,
      headers: { authorization: `Bearer ${logoutToken}` },
    });
    assert.equal(res.status, 200);
    assert.equal(res.json.data.loggedOut, true);
    assert.equal(res.setCookies.length, 0, 'mismatched Bearer must not emit clearSessionCookie');

    const meBearer = await api(handle.base, 'GET', '/api/v1/auth/me', {
      headers: { authorization: `Bearer ${logoutToken}` },
    });
    assert.equal(meBearer.json.data.authenticated, false);
    const meCookie = await api(handle.base, 'GET', '/api/v1/auth/me', { cookie: cookieA });
    assert.equal(meCookie.json.data.authenticated, true);
    assert.equal(meCookie.json.data.user.id, userA.id);
  });

  test('POST /api/v1/auth/logout with empty/invalid Bearer preserves Cookie session and emits no Cookie', async () => {
    for (const authorization of ['Bearer', 'Bearer   ', `Bearer ${'0'.repeat(64)}`]) {
      const res = await api(handle.base, 'POST', '/api/v1/auth/logout', {
        cookie: cookieA,
        headers: { authorization },
      });
      assert.equal(res.status, 200, `authorization ${JSON.stringify(authorization)}`);
      assert.equal(res.json.data.loggedOut, true);
      assert.equal(res.setCookies.length, 0);
      const meCookie = await api(handle.base, 'GET', '/api/v1/auth/me', { cookie: cookieA });
      assert.equal(meCookie.json.data.authenticated, true);
      assert.equal(meCookie.json.data.user.id, userA.id);
    }
  });

  test('POST /api/v1/auth/logout clears Cookie only when Cookie token matches Bearer token', async () => {
    const matchingToken = (await handle.store.createSession(userA.id, 86_400_000)).token;
    const matchingCookie = `zr_gw_session=${matchingToken}`;
    const res = await api(handle.base, 'POST', '/api/v1/auth/logout', {
      cookie: matchingCookie,
      headers: { authorization: `Bearer ${matchingToken}` },
    });
    assert.equal(res.status, 200);
    const raw = res.setCookies.find((c) => c.startsWith('zr_gw_session=;'));
    assert.ok(raw, 'matching Bearer+Cookie logout must clear cookie');
    assert.ok(raw.includes('Max-Age=0'));
    const me = await api(handle.base, 'GET', '/api/v1/auth/me', { cookie: matchingCookie });
    assert.equal(me.json.data.authenticated, false);
  });

  test('POST /api/v1/auth/logout without Bearer deletes Cookie session and clears Cookie', async () => {
    const plainCookie = `zr_gw_session=${(await handle.store.createSession(userA.id, 86_400_000)).token}`;
    const res = await api(handle.base, 'POST', '/api/v1/auth/logout', { cookie: plainCookie });
    assert.equal(res.status, 200);
    assert.ok(res.setCookies.some((c) => c.startsWith('zr_gw_session=;') && c.includes('Max-Age=0')));
    const me = await api(handle.base, 'GET', '/api/v1/auth/me', { cookie: plainCookie });
    assert.equal(me.json.data.authenticated, false);
  });

  test('CSRF Bearer exemption covers /api/v1/ user routes; Cookie cross-site writes still 403', async () => {
    const crossSiteNoBearer = await api(handle.base, 'POST', '/api/v1/networks', {
      cookie: cookieA,
      origin: 'http://evil.example',
      headers: { 'sec-fetch-site': 'cross-site' },
      body: { name: 'csrf-cookie' },
    });
    assert.equal(crossSiteNoBearer.status, 403);
    assert.equal(crossSiteNoBearer.json.error.code, 'FORBIDDEN_ORIGIN');

    const crossSiteBearer = await api(handle.base, 'POST', '/api/v1/networks', {
      cookie: cookieA,
      origin: 'http://evil.example',
      headers: { 'sec-fetch-site': 'cross-site', authorization: `Bearer ${tokenB}` },
      body: { name: 'csrf-bearer' },
    });
    assert.equal(crossSiteBearer.status, 200, JSON.stringify(crossSiteBearer.json));
    assert.equal(crossSiteBearer.json.data.name, 'csrf-bearer');
  });
});

describe('live HTTP proxy trust behavior', () => {
  afterEach(() => {
    resetTrustedProxies();
    resetLimiters();
  });

  test('untrusted X-Forwarded-Proto https yields no Secure Cookie; spoofed IP headers share socket bucket', async () => {
    resetTrustedProxies();
    resetLimiters();
    const handle = await startServer();
    try {
      const user = await handle.store.createUser({ email: TENANT_EMAIL, passwordHash: TENANT_HASH, role: 'user' });
      const login = await api(handle.base, 'POST', '/api/v1/auth/login', {
        body: { email: user.email, password: TENANT_PASSWORD },
        headers: { 'x-forwarded-proto': 'https' },
      });
      assert.equal(login.status, 200);
      const rawCookie = login.setCookies.find((c) => c.startsWith('zr_gw_session='));
      assert.ok(rawCookie);
      assert.ok(!rawCookie.includes('; Secure'), 'untrusted XFP must not mark Cookie Secure');

      for (let i = 0; i < 20; i++) {
        const res = await api(handle.base, 'POST', '/api/v1/auth/send-otp', {
          headers: {
            'cf-connecting-ip': `198.51.100.${i + 1}`,
            'x-real-ip': `203.0.113.${i + 1}`,
            'x-forwarded-for': `192.0.2.${i + 1}`,
          },
          body: { email: `ghost${i}@example.com`, purpose: 'reset_password' },
        });
        assert.equal(res.status, 503, 'SMTP not configured should reach the handler before limiter rejects');
      }
      const limited = await api(handle.base, 'POST', '/api/v1/auth/send-otp', {
        headers: { 'cf-connecting-ip': '198.51.100.250' },
        body: { email: 'ghost-final@example.com', purpose: 'reset_password' },
      });
      assert.equal(limited.status, 429, 'spoofed headers from untrusted socket must not create new buckets');
    } finally {
      await stopServer(handle);
    }
  });

  test('trusted CIDR proxy adopts real client IP and X-Forwarded-Proto https', async () => {
    resetLimiters();
    const handle = await startServer({ trustedProxies: ['127.0.0.0/8'] });
    try {
      const user = await handle.store.createUser({ email: TENANT_EMAIL, passwordHash: TENANT_HASH, role: 'user' });
      const login = await api(handle.base, 'POST', '/api/v1/auth/login', {
        body: { email: user.email, password: TENANT_PASSWORD },
        headers: { 'x-forwarded-proto': 'https' },
      });
      assert.equal(login.status, 200);
      const rawCookie = login.setCookies.find((c) => c.startsWith('zr_gw_session='));
      assert.ok(rawCookie.includes('; Secure'), 'trusted proxy XFP https must mark Cookie Secure');

      const sendOtp = (ip) => api(handle.base, 'POST', '/api/v1/auth/send-otp', {
        headers: { 'cf-connecting-ip': ip },
        body: { email: `${ip}@example.com`, purpose: 'reset_password' },
      });
      for (let i = 0; i < 20; i++) {
        const res = await sendOtp('198.51.100.1');
        assert.equal(res.status, 503);
      }
      assert.equal((await sendOtp('198.51.100.1')).status, 429);
      assert.equal((await sendOtp('198.51.100.2')).status, 503, 'distinct proxied client IP gets its own bucket');
    } finally {
      await stopServer(handle);
    }
  });

  test('two gateway instances in one process keep per-instance trustedProxies isolated for HTTPS and client IP', async () => {
    resetTrustedProxies();
    resetLimiters();
    const parsedLoopback = parseCidr('127.0.0.0/8');
    assert.ok(parsedLoopback);
    const trusted = await startServer({ trustedProxies: [parsedLoopback] });
    const zero = await startServer({ trustedProxies: [] });
    try {
      configureTrustedProxies(['127.0.0.0/8']);
      const trustedUser = await trusted.store.createUser({ email: TENANT_EMAIL, passwordHash: TENANT_HASH, role: 'user' });
      const zeroUser = await zero.store.createUser({ email: TENANT_EMAIL, passwordHash: TENANT_HASH, role: 'user' });

      const trustedLogin = await api(trusted.base, 'POST', '/api/v1/auth/login', {
        body: { email: trustedUser.email, password: TENANT_PASSWORD },
        headers: { 'x-forwarded-proto': 'https' },
      });
      assert.ok(trustedLogin.setCookies.find((c) => c.startsWith('zr_gw_session=')).includes('; Secure'));

      const zeroLogin = await api(zero.base, 'POST', '/api/v1/auth/login', {
        body: { email: zeroUser.email, password: TENANT_PASSWORD },
        headers: { 'x-forwarded-proto': 'https' },
      });
      assert.ok(!zeroLogin.setCookies.find((c) => c.startsWith('zr_gw_session=')).includes('; Secure'));

      resetLimiters();
      for (let i = 0; i < 20; i++) {
        const res = await api(zero.base, 'POST', '/api/v1/auth/send-otp', {
          headers: { 'cf-connecting-ip': `198.51.100.${i + 1}` },
          body: { email: `zero${i}@example.com`, purpose: 'reset_password' },
        });
        assert.equal(res.status, 503);
      }
      assert.equal((await api(zero.base, 'POST', '/api/v1/auth/send-otp', {
        headers: { 'cf-connecting-ip': '198.51.100.250' },
        body: { email: 'zero-final@example.com', purpose: 'reset_password' },
      })).status, 429);

      resetLimiters();
      for (let i = 0; i < 20; i++) {
        const res = await api(trusted.base, 'POST', '/api/v1/auth/send-otp', {
          headers: { 'cf-connecting-ip': '198.51.100.1' },
          body: { email: `trusted${i}@example.com`, purpose: 'reset_password' },
        });
        assert.equal(res.status, 503);
      }
      assert.equal((await api(trusted.base, 'POST', '/api/v1/auth/send-otp', {
        headers: { 'cf-connecting-ip': '198.51.100.1' },
        body: { email: 'trusted-dup@example.com', purpose: 'reset_password' },
      })).status, 429);
      assert.equal((await api(trusted.base, 'POST', '/api/v1/auth/send-otp', {
        headers: { 'cf-connecting-ip': '198.51.100.2' },
        body: { email: 'trusted-new@example.com', purpose: 'reset_password' },
      })).status, 503);
    } finally {
      await stopServer(trusted);
      await stopServer(zero);
    }
  });
});

describe('active admin reset_password OTP flow', () => {
  let smtp;
  let smtpPort;
  let handle;
  let admin;

  before(async () => {
    resetTrustedProxies();
    resetLimiters();
    smtp = startMockSmtp();
    smtpPort = await listen(smtp.server);
    handle = await startServer({
      seed: seedSettings({
        smtpConfigEnc: encodeSmtpConfig(
          { host: HOST, port: smtpPort, security: 'none', fromAddress: 'gateway@example.com' },
          MASTER_KEY,
        ),
      }),
    });
    admin = await handle.store.createUser({
      email: ADMIN_EMAIL,
      passwordHash: ADMIN_HASH,
      role: 'admin',
      emailVerified: true,
    });
  });

  after(async () => {
    await stopServer(handle);
    await new Promise((resolve) => smtp.server.close(() => resolve()));
  });

  test('active admin reset_password delivers OTP, revokes all Cookie & Bearer sessions, emits no Cookie', async () => {
    resetLimiters();
    const cookieAdmin = `zr_gw_session=${(await handle.store.createSession(admin.id, 86_400_000)).token}`;
    const bearerAdmin = (await handle.store.createSession(admin.id, 86_400_000)).token;
    const otherCookie = `zr_gw_session=${(await handle.store.createSession(admin.id, 86_400_000)).token}`;

    const send = await api(handle.base, 'POST', '/api/v1/auth/send-otp', {
      body: { email: ADMIN_EMAIL, purpose: 'reset_password', locale: 'en' },
    });
    assert.equal(send.status, 200, JSON.stringify(send.json));
    assert.equal(send.setCookies.length, 0);
    assert.equal(smtp.messages.length, 1, 'active admin reset_password OTP must be delivered');
    const code = otpFromMessage(smtp.messages[0]);
    assert.equal(hashOtpCode(MASTER_KEY, 'reset_password', ADMIN_EMAIL, code).length, 64);

    const reset = await api(handle.base, 'POST', '/api/v1/auth/reset-password', {
      body: { email: ADMIN_EMAIL, otpCode: code, newPassword: 'Copper!River-742' },
    });
    assert.equal(reset.status, 200, JSON.stringify(reset.json));
    assert.deepEqual(reset.json.data, { reset: true });
    assert.equal(reset.setCookies.length, 0, 'reset_password must never issue a session Cookie');

    for (const cookie of [cookieAdmin, otherCookie]) {
      const me = await api(handle.base, 'GET', '/api/v1/auth/me', { cookie });
      assert.equal(me.json.data.authenticated, false);
    }
    const meBearer = await api(handle.base, 'GET', '/api/v1/auth/me', {
      headers: { authorization: `Bearer ${bearerAdmin}` },
    });
    assert.equal(meBearer.json.data.authenticated, false);
    const networksBearer = await api(handle.base, 'GET', '/api/v1/networks', {
      headers: { authorization: `Bearer ${bearerAdmin}` },
    });
    assert.equal(networksBearer.status, 401);

    const oldLogin = await api(handle.base, 'POST', '/api/v1/auth/login', {
      body: { email: ADMIN_EMAIL, password: ADMIN_PASSWORD },
    });
    assert.equal(oldLogin.status, 401);
    const newLogin = await api(handle.base, 'POST', '/api/v1/auth/login', {
      body: { email: ADMIN_EMAIL, password: 'Copper!River-742' },
    });
    assert.equal(newLogin.status, 200);
    assert.ok(newLogin.setCookies.some((c) => c.startsWith('zr_gw_session=')));
  });
});

describe('PWA/upgrade per-instance trusted proxy isolation', () => {
  test('gateway A (empty trustedProxies) ignores spoofed XFF on PWA upgrade while gateway B (trusted CIDR) runs and after B closes', async () => {
    resetTrustedProxies();
    resetLimiters();
    const dirA = fs.mkdtempSync(path.join(os.tmpdir(), 'zr-r2-pwa-a-'));
    const dirB = fs.mkdtempSync(path.join(os.tmpdir(), 'zr-r2-pwa-b-'));
    const gwA = await startGateway({
      port: 0,
      udpAltPort: 0,
      dataDir: dirA,
      certDir: path.join(dirA, 'certs'),
      adminUser: 'admin@local',
      adminPassword: 'Copper!River-742',
      allowSignup: false,
      maxNetworksPerUser: 5,
      defaultMaxPeers: 8,
      relayRateKbps: 2048,
      publicUrl: 'https://zr.example.com',
      pwaBaseDomain: 'zr.example.com',
    });
    let gwB = null;
    let peer = null;
    try {
      const adminLogin = await api(gwA.base, 'POST', '/api/v1/auth/login', {
        body: { email: 'admin@local', password: 'Copper!River-742' },
      });
      assert.equal(adminLogin.status, 200, JSON.stringify(adminLogin.json));
      const adminCookie = adminLogin.setCookies.find((c) => c.startsWith('zr_gw_session=')).split(';')[0];
      const patched = await api(gwA.base, 'PATCH', '/api/v1/admin/settings', {
        cookie: adminCookie,
        body: { pwaTunnelEnabled: true, pwaBaseDomain: 'zr.example.com', pwaAllowUserSubdomain: true },
      });
      assert.equal(patched.status, 200, JSON.stringify(patched.json));
      const created = await api(gwA.base, 'POST', '/api/v1/networks', {
        cookie: adminCookie,
        body: { name: 'pwa-iso', admissionMode: 'both', maxPeers: 8 },
      });
      assert.equal(created.status, 200, JSON.stringify(created.json));
      const rotated = await api(gwA.base, 'POST', `/api/v1/networks/${created.json.data.id}/rotate-key`, {
        cookie: adminCookie,
        body: { inviteMaxUses: 10, inviteTtlHours: 1 },
      });
      assert.equal(rotated.status, 200, JSON.stringify(rotated.json));
      const net = rotated.json.data;
      const identity = generatePeerIdentityForTest();
      const routeId = deriveHostedRouteId(net.id, identity.nodeId);

      peer = await openPeerSocket(`ws://127.0.0.1:${gwA.port}/peer/v1/ws`);
      const challenge = await peer.nextJson();
      const authTs = Date.now();
      peer.ws.send(JSON.stringify({
        type: 'auth',
        networkId: net.id,
        nodeId: identity.nodeId,
        publicKeyHex: identity.publicKeyHex,
        timestamp: authTs,
        signatureHex: identity.signChallenge(net.id, challenge.challengeHex, authTs),
        name: 'pwa-iso-peer',
        joinKeyProofHex: createHmac('sha256', Buffer.from(net.joinKey, 'utf8'))
          .update(`zr-join-v1|${net.id}|${identity.nodeId}|${challenge.challengeHex}`)
          .digest('hex'),
      }));
      const welcome = await peer.nextJson();
      assert.equal(welcome.status, 'authorized', JSON.stringify(welcome));

      const openedClientIps = [];
      peer.onBinary((buf) => {
        const frame = decodeHostedFrame(buf);
        if (frame === null) return;
        if (frame.type === HostedFrameType.OPEN) {
          const parsed = parseOpenPayload(frame.payload);
          openedClientIps.push(parsed?.meta.clientIp ?? null);
          peer.ws.send(
            encodeHostedFrame(HostedFrameType.OPEN_OK, frame.connHash, HOSTED_DEFAULT_WINDOW_BYTES),
            { binary: true },
          );
        }
      });

      const readyTs = Date.now();
      const readyPath = `/api/v1/hosted-pwa/routes/${routeId}/readiness`;
      const readyRes = await api(gwA.base, 'PUT', readyPath, {
        headers: {
          'x-zr-network-id': net.id,
          'x-zr-node-id': identity.nodeId,
          'x-zr-timestamp': String(readyTs),
          'x-zr-signature': identity.signHostedAuth(net.id, 'PUT', readyPath, readyTs),
        },
        body: { ready: true },
      });
      assert.equal(readyRes.status, 200, JSON.stringify(readyRes.json));

      const pwaHost = `d-${routeId}.zr.example.com`;
      const triggerUpgrade = async () => {
        const before = openedClientIps.length;
        const sock = sendRawUpgrade(gwA.port, pwaHost, {
          'x-forwarded-for': '203.0.113.9',
          'x-real-ip': '203.0.113.8',
          'cf-connecting-ip': '203.0.113.7',
          'x-forwarded-proto': 'https',
        });
        try {
          await waitFor(() => openedClientIps.length > before, 'PWA upgrade OPEN frame', 5000);
          return openedClientIps[before];
        } finally {
          sock.destroy();
        }
      };

      assert.equal(await triggerUpgrade(), '127.0.0.1');

      gwB = await startGateway({
        port: 0,
        udpAltPort: 0,
        dataDir: dirB,
        certDir: path.join(dirB, 'certs'),
        adminUser: 'admin@local',
        adminPassword: 'Copper!River-742',
        allowSignup: false,
        maxNetworksPerUser: 5,
        defaultMaxPeers: 8,
        relayRateKbps: 2048,
        trustedProxies: ['127.0.0.0/8'],
      });
      const bLogin = await api(gwB.base, 'POST', '/api/v1/auth/login', {
        body: { email: 'admin@local', password: 'Copper!River-742' },
        headers: { 'x-forwarded-proto': 'https' },
      });
      assert.ok(bLogin.setCookies.find((c) => c.startsWith('zr_gw_session=')).includes('; Secure'));

      assert.equal(
        await triggerUpgrade(),
        '127.0.0.1',
        'gateway B startup must not change gateway A PWA upgrade proxy trust',
      );

      await gwB.close();
      gwB = null;
      assert.equal(
        await triggerUpgrade(),
        '127.0.0.1',
        'gateway B close must not change gateway A PWA upgrade proxy trust',
      );
    } finally {
      if (gwB !== null) await gwB.close().catch(() => {});
      if (peer !== null) await peer.close().catch(() => {});
      await gwA.close().catch(() => {});
      fs.rmSync(dirA, { recursive: true, force: true });
      fs.rmSync(dirB, { recursive: true, force: true });
    }
  });
});
