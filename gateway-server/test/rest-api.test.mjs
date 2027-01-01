// PG-4 REST API 契约测试：真实 http.Server + SqliteStore(:memory:)。
// 覆盖：统一 JSON 信封、Cookie 会话鉴权、同源写保护（CSRF）、auth 四路由、
// allowSignup 开关联动注册、租户隔离与 admin 门禁、网络 CRUD / 配额 / rotate-key、
// 成员五态操作（approve/reject/pause/resume/repin/delete）与满额 409、
// 管理员路由与停用租户即时令 Cookie 失效。
// 与 store.test.mjs 相同：.mjs 直接 import 编译产物 ../dist/。
import { describe, test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';

import { createApiRequestHandler, createGatewayApiServer } from '../dist/server.js';
import { TlsManager } from '../dist/tls/tls-manager.js';
import { ZR_NATIVE_TLS_SYMBOL } from '../dist/tls/dual-protocol-server.js';
import { decodeSmtpConfig, encodeSmtpConfig, hashToken } from '../dist/http/auth.js';
import { gatewayLeaveMessage } from '../dist/peer-hub/peer-crypto.js';
import { SqliteStore } from '../dist/store/sqlite-store.js';
import { DEFAULT_ADVANCED_TUNING } from '../dist/store/advanced-tuning.js';
import { deriveMasterKeyFromSecret, decryptSecret, encryptSecret } from '../dist/master-key.js';
import { maskInviteUri } from '../dist/web/format.js';
import {
  ADMIN_EMAIL,
  ADMIN_HASH,
  ADMIN_PASSWORD,
  TENANT_EMAIL,
  TENANT_HASH,
  TENANT_PASSWORD,
  getTestTlsPair,
  seedSession,
} from './helpers/fixtures.mjs';

const MASTER_KEY = deriveMasterKeyFromSecret('rest-api-test');
const SESSION_COOKIE_RE = /^zr_gw_session=[0-9a-f]{64}$/;

function seedSettings(overrides = {}) {
  return { allowSignup: false, maxNetworksPerUser: 2, defaultMaxPeers: 4, relayRateKbps: 2048, ...overrides };
}

async function startServer(opts = {}) {
  const store = opts.store ?? new SqliteStore({ seed: opts.seed ?? seedSettings() });
  const hooks = { memberChanged: [], networkDeleted: [], settingsChanged: [], forceRelayChanged: [], advancedTuningChanged: [], userDisabled: [], quotaChanged: [], userDeleted: [] };
  const server = createGatewayApiServer({
    store,
    masterKey: MASTER_KEY,
    publicUrl: opts.publicUrl,
    runtimeMeta: opts.runtimeMeta,
    runtime: opts.runtime,
    topology: opts.topology,
    update: opts.update,
    ...(opts.trustedProxies !== undefined ? { trustedProxies: opts.trustedProxies } : {}),
    hooks: {
      onMemberChanged: (event) => hooks.memberChanged.push(event),
      onNetworkDeleted: (networkId) => hooks.networkDeleted.push(networkId),
      onSettingsChanged: (settings) => hooks.settingsChanged.push(settings),
      onForceRelayChanged: (next) => hooks.forceRelayChanged.push(next),
      onAdvancedTuningChanged: (tuning) => hooks.advancedTuningChanged.push(tuning),
      onUserDisabled: (userId) => hooks.userDisabled.push(userId),
      onQuotaChanged: (userId) => hooks.quotaChanged.push(userId ?? null),
      onUserDeleted: (userId) => hooks.userDeleted.push(userId),
    },
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  return { server, store, hooks, base: `http://127.0.0.1:${server.address().port}` };
}

async function stopServer(handle) {
  await new Promise((resolve) => {
    handle.server.closeIdleConnections?.();
    handle.server.close(() => resolve());
    handle.server.closeAllConnections?.();
  });
  await handle.store.close();
}

/**
 * 统一 API 客户端。写请求默认带同源 Origin（浏览器形态）；origin 选项：
 * - undefined → 自动带 Origin: base（同源浏览器）
 * - null → 不带 Origin、不带 Sec-Fetch-Site（桌面端 / CLI 形态）
 * - 'http://...' → 显式 Origin（跨站测试）；headers 可再补 sec-fetch-site
 */
async function api(base, method, path, { body, headers = {}, cookie, origin } = {}) {
  const h = { ...headers };
  const isWrite = method !== 'GET' && method !== 'HEAD';
  if (isWrite && origin === undefined) h.origin = base;
  else if (typeof origin === 'string') h.origin = origin;
  if (cookie !== undefined) h.cookie = cookie;
  let payload;
  if (body !== undefined) {
    payload = typeof body === 'string' ? body : JSON.stringify(body);
    h['content-type'] = 'application/json';
  }
  const res = await fetch(base + path, { method, headers: h, body: payload });
  const text = await res.text();
  const json = text.length > 0 ? JSON.parse(text) : null;
  return { status: res.status, json, setCookies: res.headers.getSetCookie() };
}

function sessionCookie(res) {
  const raw = res.setCookies.find((c) => c.startsWith('zr_gw_session='));
  assert.ok(raw, 'expected a zr_gw_session Set-Cookie header');
  const pair = raw.split(';')[0];
  assert.match(pair, SESSION_COOKIE_RE);
  return pair;
}

function assertEnvelopeError(json, code) {
  assert.equal(json.ok, false);
  assert.deepEqual(Object.keys(json.error).sort(), ['code', 'message']);
  assert.equal(json.error.code, code);
  assert.ok(json.error.message.length > 0);
}

async function seedUsers(store) {
  const admin = await store.createUser({
    email: ADMIN_EMAIL,
    passwordHash: ADMIN_HASH,
    role: 'admin',
    emailVerified: true,
  });
  const tenant = await store.createUser({
    email: TENANT_EMAIL,
    passwordHash: TENANT_HASH,
    role: 'user',
  });
  return { tenantId: tenant.id, adminId: admin.id };
}

async function login(base, email, password) {
  const res = await api(base, 'POST', '/api/v1/auth/login', { body: { email, password } });
  assert.equal(res.status, 200, `login ${email} failed: ${JSON.stringify(res.json)}`);
  return sessionCookie(res);
}

/** 经 store 直造成员（模拟 PG-5 入网协议落库后的状态），REST 层在其上做状态操作 */
async function seedMember(store, netId, nodeId, state) {
  const attempt = async (publicKeyHex, matched) =>
    store.upsertMemberJoinAttempt({
      verifiedJoinKeyEnc: (await store.getNetwork(netId)).joinKeyEnc,
      networkId: netId,
      nodeId,
      name: `node-${nodeId}`,
      publicKeyHex,
      joinKeyMatched: matched,
    });
  if (state === 'pending') return attempt(`${nodeId}-pub`, false);
  if (state === 'authorized') return attempt(`${nodeId}-pub`, true);
  if (state === 'paused') {
    await attempt(`${nodeId}-pub`, true);
    return store.transitionMemberStatus(netId, nodeId, 'pause');
  }
  if (state === 'mismatch') {
    await attempt(`${nodeId}-pub`, true);
    return attempt(`${nodeId}-cand`, true); // 同 nodeId 换公钥 → mismatch 暂存候选
  }
  if (state === 'revoked') {
    await attempt(`${nodeId}-pub`, false); // both 模式无口令 → pending
    await store.transitionMemberStatus(netId, nodeId, 'reject');
    return (await store.listMembers(netId)).find((m) => m.nodeId === nodeId);
  }
  throw new Error(`unknown state ${state}`);
}

test('network invite options validate bounds and creation defaults to ungenerated until rotated', async (t) => {
  const handle = await startServer();
  t.after(() => stopServer(handle));
  const { cookie } = await seedSession(handle.store, { email: ADMIN_EMAIL, role: 'admin', passwordHash: ADMIN_HASH });

  // 默认创建不自动生成邀请链接
  const emptyNetRes = await api(handle.base, 'POST', '/api/v1/networks', { cookie, body: { name: 'NoInviteYet' } });
  assert.equal(emptyNetRes.status, 200);
  const emptyNet = emptyNetRes.json.data;
  assert.equal(emptyNet.joinKey, null);
  assert.equal(emptyNet.joinUri, null);
  assert.equal(emptyNet.inviteExpiresAt, null);
  assert.equal(emptyNet.inviteMaxUses, 0);
  assert.equal(emptyNet.inviteUses, 0);
  assert.equal(emptyNet.inviteExpired, false);

  // 空 body 触发按需生成：默认 30 分钟有效期、10 次可用
  const generatedRes = await api(handle.base, 'POST', `/api/v1/networks/${emptyNet.id}/rotate-key`, { cookie, body: {} });
  assert.equal(generatedRes.status, 200);
  const generated = generatedRes.json.data;
  assert.match(generated.joinKey, /^[0-9a-f]{64}$/);
  assert.ok(generated.joinUri.includes(`#${generated.joinKey}`));
  assert.equal(generated.inviteMaxUses, 10);
  assert.equal(generated.inviteUses, 0);
  assert.equal(generated.inviteExpired, false);
  const generatedTtlMs = Date.parse(generated.inviteExpiresAt) - Date.now();
  assert.ok(generatedTtlMs > 29 * 60_000 && generatedTtlMs <= 30 * 60_000);

  for (const options of [
    { inviteTtlMinutes: 0 },
    { inviteTtlMinutes: 43201 },
    { inviteTtlMinutes: 1.5 },
    { inviteTtlMinutes: 10, inviteTtlHours: 1 },
    { inviteTtlHours: 0 },
    { inviteTtlHours: 721 },
    { inviteTtlHours: 1.5 },
    { inviteTtlHours: null },
    { inviteMaxUses: 0 },
    { inviteMaxUses: 1001 },
    { inviteMaxUses: '10' },
  ]) {
    const bad = await api(handle.base, 'POST', '/api/v1/networks', { cookie, body: { name: 'Invalid', ...options } });
    assert.equal(bad.status, 400);
    assertEnvelopeError(bad.json, 'INVALID_REQUEST');
  }
  const created = await api(handle.base, 'POST', '/api/v1/networks', { cookie, body: { name: 'Invites', admissionMode: 'key', inviteTtlMinutes: 15, inviteMaxUses: 1 } });
  assert.equal(created.status, 200);
  const network = created.json.data;
  assert.equal(network.inviteMaxUses, 1);
  assert.ok(Date.parse(network.inviteExpiresAt) <= Date.now() + 15 * 60_000);
  await handle.store.upsertMemberJoinAttempt({ networkId: network.id, nodeId: 'aaaaaaaa', publicKeyHex: 'public-a', joinKeyMatched: true, verifiedJoinKeyEnc: (await handle.store.getNetwork(network.id)).joinKeyEnc });
  const exhausted = await api(handle.base, 'GET', '/api/v1/networks', { cookie });
  const exhaustedNetwork = exhausted.json.data.find((item) => item.id === network.id);
  assert.equal(exhaustedNetwork.inviteExpired, true);
  assert.equal(exhaustedNetwork.inviteUses, 1);
  assert.equal(exhaustedNetwork.joinKey, null);
  assert.equal(exhaustedNetwork.joinUri, null);
  const badRotate = await api(handle.base, 'POST', `/api/v1/networks/${network.id}/rotate-key`, { cookie, body: { inviteMaxUses: 0 } });
  assert.equal(badRotate.status, 400);
  const rotated = await api(handle.base, 'POST', `/api/v1/networks/${network.id}/rotate-key`, { cookie, body: { inviteTtlHours: 720, inviteMaxUses: 1000 } });
  assert.equal(rotated.status, 200);
  assert.equal(rotated.json.data.inviteUses, 0);
  assert.equal(rotated.json.data.inviteMaxUses, 1000);
  assert.equal(rotated.json.data.inviteExpired, false);
  assert.notEqual(rotated.json.data.joinKey, network.joinKey);
  assert.ok(Date.parse(rotated.json.data.inviteExpiresAt) > Date.now() + 719 * 3600_000);
});

describe('REST API /api/v1（主服务器）', () => {
  let handle;
  let adminCookie;
  let tenantCookie;
  let adminId;
  let tenantId;
  let tenantNetId;
  let adminNetId;
  let tenantJoinKey;

  before(async () => {
    handle = await startServer({ seed: seedSettings() });
    ({ adminId, tenantId } = await seedUsers(handle.store));
    adminCookie = await login(handle.base, ADMIN_EMAIL, ADMIN_PASSWORD);
    tenantCookie = await login(handle.base, TENANT_EMAIL, TENANT_PASSWORD);
  });

  after(async () => stopServer(handle));

  describe('信封与会话鉴权', () => {
    test('未登录 GET /auth/me → 200 匿名信封（方便首屏渲染登录页）', async () => {
      const res = await api(handle.base, 'GET', '/api/v1/auth/me');
      assert.equal(res.status, 200);
      assert.equal(res.json.ok, true);
      assert.deepEqual(res.json.data, {
        authenticated: false,
        allowSignup: false,
        requireEmailVerification: false,
        smtpConfigured: false,
        maxNetworksPerUser: 2,
        defaultMaxPeers: 4,
      });
    });

    test('login 成功：信封 + HttpOnly/Path=/ SameSite=Strict Cookie（http 无 Secure）', async () => {
      const res = await api(handle.base, 'POST', '/api/v1/auth/login', {
        body: { email: TENANT_EMAIL, password: TENANT_PASSWORD },
      });
      assert.equal(res.status, 200);
      assert.equal(res.json.ok, true);
      assert.deepEqual(res.json.data, {
        user: { id: tenantId, email: TENANT_EMAIL, role: 'user', emailVerifiedAt: null },
        allowSignup: false,
        requireEmailVerification: false,
        smtpConfigured: false,
        maxNetworksPerUser: 2,
        defaultMaxPeers: 4,
        quota: {
          groupId: 'grp_default',
          assignedGroupId: 'grp_default',
          groupCode: 'default',
          groupName: '默认用户组',
          groupExpiresAt: null,
          isExpiredFallback: false,
          maxNetworks: 2,
          maxPeersPerNetwork: 4,
          relayRateKbps: 2048,
          monthlyRelayQuotaBytes: null,
          usedNetworks: 0,
          usedMonthlyRelayBytes: 0,
        },
      });
      const raw = res.setCookies.find((c) => c.startsWith('zr_gw_session='));
      assert.ok(raw, 'expected Set-Cookie zr_gw_session');
      assert.ok(raw.includes('HttpOnly'));
      assert.ok(raw.includes('Path=/'));
      assert.ok(raw.includes('SameSite=Strict'));
      assert.ok(!raw.includes('Secure'), 'plain http request must not set Secure');
    });

    test('login Cookie 有效：带 Cookie 的 /auth/me 返回 authenticated user', async () => {
      const me = await api(handle.base, 'GET', '/api/v1/auth/me', { cookie: tenantCookie });
      assert.equal(me.status, 200);
      assert.equal(me.json.data.authenticated, true);
      assert.deepEqual(me.json.data.user, { id: tenantId, email: TENANT_EMAIL, role: 'user', emailVerifiedAt: null });
      assert.equal(me.json.data.quota.groupId, 'grp_default');
      assert.equal(me.json.data.quota.maxNetworks, 2);
      assert.equal(me.json.data.quota.usedMonthlyRelayBytes, 0);
      assert.equal(me.json.data.smtpConfigured, false);
      assert.equal(me.json.data.requireEmailVerification, false);
    });

    test('未信任对端伪造 X-Forwarded-Proto: https 不附加 Secure；受信任 CIDR 代理才附加', async () => {
      const untrusted = await api(handle.base, 'POST', '/api/v1/auth/login', {
        body: { email: TENANT_EMAIL, password: TENANT_PASSWORD },
        headers: { 'x-forwarded-proto': 'https' },
      });
      const untrustedRaw = untrusted.setCookies.find((c) => c.startsWith('zr_gw_session='));
      assert.ok(!untrustedRaw.includes('; Secure'));
      assert.ok(untrustedRaw.includes('HttpOnly'));

      const trustedHandle = await startServer({ trustedProxies: ['127.0.0.0/8'] });
      try {
        await trustedHandle.store.createUser({
          email: TENANT_EMAIL,
          passwordHash: TENANT_HASH,
          role: 'user',
        });
        const trusted = await api(trustedHandle.base, 'POST', '/api/v1/auth/login', {
          body: { email: TENANT_EMAIL, password: TENANT_PASSWORD },
          headers: { 'x-forwarded-proto': 'https' },
        });
        const raw = trusted.setCookies.find((c) => c.startsWith('zr_gw_session='));
        assert.ok(raw.includes('Secure'));
        assert.ok(raw.includes('HttpOnly'));
      } finally {
        await stopServer(trustedHandle);
      }
    });

    test('login 密码错误 → 401 INVALID_CREDENTIALS，不发 Cookie', async () => {
      const res = await api(handle.base, 'POST', '/api/v1/auth/login', {
        body: { email: TENANT_EMAIL, password: 'wrong-pass-999' },
      });
      assert.equal(res.status, 401);
      assertEnvelopeError(res.json, 'INVALID_CREDENTIALS');
      assert.equal(res.setCookies.length, 0);
    });

    test('login 未知邮箱 → 同一 401 错误码（防枚举）', async () => {
      const res = await api(handle.base, 'POST', '/api/v1/auth/login', {
        body: { email: 'nobody@local', password: 'whatever-pass-1' },
      });
      assert.equal(res.status, 401);
      assertEnvelopeError(res.json, 'INVALID_CREDENTIALS');
    });

    test('login 缺字段 → 400 INVALID_REQUEST', async () => {
      const res = await api(handle.base, 'POST', '/api/v1/auth/login', { body: { email: TENANT_EMAIL } });
      assert.equal(res.status, 400);
      assertEnvelopeError(res.json, 'INVALID_REQUEST');
    });

    test('login body 非法 JSON → 400 INVALID_JSON', async () => {
      const res = await api(handle.base, 'POST', '/api/v1/auth/login', { body: '{oops' });
      assert.equal(res.status, 400);
      assertEnvelopeError(res.json, 'INVALID_JSON');
    });

    test('未登录访问受保护接口 → 401 UNAUTHENTICATED', async () => {
      const res = await api(handle.base, 'GET', '/api/v1/networks');
      assert.equal(res.status, 401);
      assertEnvelopeError(res.json, 'UNAUTHENTICATED');
    });

    test('无效令牌 Cookie 视为匿名', async () => {
      const res = await api(handle.base, 'GET', '/api/v1/auth/me', { cookie: 'zr_gw_session=deadbeef' });
      assert.equal(res.status, 200);
      assert.equal(res.json.data.authenticated, false);
    });

    test('logout：删除服务端会话 + 下发清除 Cookie，旧 Cookie 立即失效', async () => {
      const temp = await login(handle.base, TENANT_EMAIL, TENANT_PASSWORD);
      const res = await api(handle.base, 'POST', '/api/v1/auth/logout', { cookie: temp });
      assert.equal(res.status, 200);
      assert.equal(res.json.ok, true);
      const raw = res.setCookies.find((c) => c.startsWith('zr_gw_session='));
      assert.ok(raw, 'logout must clear the cookie');
      assert.ok(raw.includes('Max-Age=0'));
      assert.ok(raw.includes('HttpOnly'));
      const me = await api(handle.base, 'GET', '/api/v1/auth/me', { cookie: temp });
      assert.equal(me.json.data.authenticated, false);
    });
  });

  describe('signup 与 allowSignup 开关联动', () => {
    test('allowSignup=false → 403 SIGNUP_DISABLED', async () => {
      const res = await api(handle.base, 'POST', '/api/v1/auth/signup', {
        body: { email: 'newbie@local', password: 'Copper!River-742' },
      });
      assert.equal(res.status, 403);
      assertEnvelopeError(res.json, 'SIGNUP_DISABLED');
    });

    test('admin PATCH settings 开启 allowSignup', async () => {
      const res = await api(handle.base, 'PATCH', '/api/v1/admin/settings', {
        cookie: adminCookie,
        body: { allowSignup: true },
      });
      assert.equal(res.status, 200);
      assert.equal(res.json.data.allowSignup, true);
    });

    test('allowSignup=true → 注册成功且自动登录（role 固定 user、active）', async () => {
      const res = await api(handle.base, 'POST', '/api/v1/auth/signup', {
        body: { email: 'newbie@local', password: 'Copper!River-742' },
      });
      assert.equal(res.status, 200);
      assert.equal(res.json.ok, true);
      assert.equal(res.json.data.user.role, 'user');
      const cookie = sessionCookie(res);
      const me = await api(handle.base, 'GET', '/api/v1/auth/me', { cookie });
      assert.equal(me.json.data.authenticated, true);
      const stored = await handle.store.findUserByEmail('newbie@local');
      assert.equal(stored.role, 'user');
      assert.equal(stored.active, true);
    });

    test('duplicate signup returns a generic failure', async () => {
      const res = await api(handle.base, 'POST', '/api/v1/auth/signup', {
        body: { email: 'newbie@local', password: 'another-pass-123' },
      });
      assert.equal(res.status, 400);
      assertEnvelopeError(res.json, 'SIGNUP_FAILED');
    });

    test('注册参数校验：密码太短 / 邮箱缺 @ → 400', async () => {
      const short = await api(handle.base, 'POST', '/api/v1/auth/signup', {
        body: { email: 'x@local', password: 'short' },
      });
      assert.equal(short.status, 400);
      assertEnvelopeError(short.json, 'WEAK_PASSWORD');
      const badEmail = await api(handle.base, 'POST', '/api/v1/auth/signup', {
        body: { email: 'not-an-email', password: 'long-enough-pass' },
      });
      assert.equal(badEmail.status, 400);
      assertEnvelopeError(badEmail.json, 'INVALID_REQUEST');
    });

    test('admin 关闭 allowSignup → 再次注册 403；未登录 /auth/me 反映最新设置', async () => {
      await api(handle.base, 'PATCH', '/api/v1/admin/settings', {
        cookie: adminCookie,
        body: { allowSignup: false },
      });
      const res = await api(handle.base, 'POST', '/api/v1/auth/signup', {
        body: { email: 'late@local', password: 'late-pass-12345' },
      });
      assert.equal(res.status, 403);
      assertEnvelopeError(res.json, 'SIGNUP_DISABLED');
      assert.equal(await handle.store.findUserByEmail('late@local'), null);
      const me = await api(handle.base, 'GET', '/api/v1/auth/me');
      assert.equal(me.json.data.allowSignup, false);
    });
  });

  describe('同源写保护（CSRF 防御）', () => {
    test('跨站 Origin → 403 FORBIDDEN_ORIGIN', async () => {
      const res = await api(handle.base, 'POST', '/api/v1/auth/login', {
        body: { email: TENANT_EMAIL, password: TENANT_PASSWORD },
        origin: 'http://evil.example',
      });
      assert.equal(res.status, 403);
      assertEnvelopeError(res.json, 'FORBIDDEN_ORIGIN');
    });

    test('Sec-Fetch-Site: cross-site → 403（即便 Origin 缺失）', async () => {
      const res = await api(handle.base, 'POST', '/api/v1/auth/login', {
        body: { email: TENANT_EMAIL, password: TENANT_PASSWORD },
        origin: null,
        headers: { 'sec-fetch-site': 'cross-site' },
      });
      assert.equal(res.status, 403);
      assertEnvelopeError(res.json, 'FORBIDDEN_ORIGIN');
    });

    test('Origin host 与请求 Host 不一致（端口不同）→ 403', async () => {
      const res = await api(handle.base, 'POST', '/api/v1/auth/login', {
        body: { email: TENANT_EMAIL, password: TENANT_PASSWORD },
        origin: 'http://127.0.0.1:9',
      });
      assert.equal(res.status, 403);
      assertEnvelopeError(res.json, 'FORBIDDEN_ORIGIN');
    });

    test('读请求不受同源写保护限制', async () => {
      const res = await api(handle.base, 'GET', '/api/v1/auth/me', {
        headers: { 'sec-fetch-site': 'cross-site', origin: 'http://evil.example' },
      });
      assert.equal(res.status, 200);
      assert.equal(res.json.ok, true);
    });

    test('桌面端形态（无 Origin 无 Sec-Fetch-Site）放行', async () => {
      const res = await api(handle.base, 'POST', '/api/v1/auth/login', {
        body: { email: TENANT_EMAIL, password: TENANT_PASSWORD },
        origin: null,
      });
      assert.equal(res.status, 200);
      assert.equal(res.json.ok, true);
    });
  });

  describe('租户隔离与管理员门禁', () => {
    test('tenant 建网：16 位 hex id，默认不生成邀请链接；rotate-key 后返回 30 分钟邀请与完整 joinUri', async () => {
      const res = await api(handle.base, 'POST', '/api/v1/networks', {
        cookie: tenantCookie,
        body: { name: 'tenant-net' },
      });
      assert.equal(res.status, 200);
      assert.equal(res.json.ok, true);
      const initial = res.json.data;
      assert.match(initial.id, /^[0-9a-f]{16}$/);
      assert.equal(initial.name, 'tenant-net');
      assert.equal(initial.admissionMode, 'both');
      assert.equal(initial.maxPeers, 4);
      assert.equal(initial.joinKey, null);
      assert.equal(initial.joinUri, null);
      assert.equal(initial.inviteExpiresAt, null);
      assert.equal(initial.inviteMaxUses, 0);
      assert.equal(initial.inviteUses, 0);
      assert.equal(initial.inviteExpired, false);

      const rotated = await api(handle.base, 'POST', `/api/v1/networks/${initial.id}/rotate-key`, {
        cookie: tenantCookie,
        body: {},
      });
      assert.equal(rotated.status, 200);
      const data = rotated.json.data;
      assert.match(data.joinKey, /^[0-9a-f]{64}$/);
      assert.equal(data.inviteMaxUses, 10);
      assert.equal(data.inviteUses, 0);
      assert.equal(data.inviteExpired, false);
      const ttlMs = Date.parse(data.inviteExpiresAt) - Date.now();
      assert.ok(ttlMs > 29 * 60_000 && ttlMs <= 30 * 60_000);
      const host = new URL(handle.base).host;
      assert.equal(data.joinUri, `zr-net://${host}/${data.id}#${data.joinKey}`);
      assert.equal(data.gatewayUrl, `http://${host}`);
      tenantNetId = data.id;
      tenantJoinKey = data.joinKey;
    });

    test('admin 建网成功（admin 不受配额限制）', async () => {
      const res = await api(handle.base, 'POST', '/api/v1/networks', {
        cookie: adminCookie,
        body: { name: 'admin-net' },
      });
      assert.equal(res.status, 200);
      adminNetId = res.json.data.id;
    });

    test('GET /networks 只列自己的网络', async () => {
      const res = await api(handle.base, 'GET', '/api/v1/networks', { cookie: tenantCookie });
      assert.equal(res.status, 200);
      const list = res.json.data;
      assert.equal(list.length, 1);
      assert.equal(list[0].id, tenantNetId);
      assert.ok(!list.some((n) => n.id === adminNetId));
    });

    test('tenant 越权操作他人网络 → 404 防枚举', async () => {
      const patch = await api(handle.base, 'PATCH', `/api/v1/networks/${adminNetId}`, {
        cookie: tenantCookie,
        body: { name: 'hijacked' },
      });
      assert.equal(patch.status, 404);
      assertEnvelopeError(patch.json, 'NOT_FOUND');
      const rotate = await api(handle.base, 'POST', `/api/v1/networks/${adminNetId}/rotate-key`, {
        cookie: tenantCookie,
        body: {},
      });
      assert.equal(rotate.status, 404);
      const del = await api(handle.base, 'DELETE', `/api/v1/networks/${adminNetId}`, { cookie: tenantCookie });
      assert.equal(del.status, 404);
      const approve = await api(handle.base, 'POST', `/api/v1/networks/${adminNetId}/members/aaaaaaaa/approve`, {
        cookie: tenantCookie,
        body: {},
      });
      assert.equal(approve.status, 404);
    });

    test('admin 也只管理自己名下的网络（租户数据隔离）', async () => {
      const patch = await api(handle.base, 'PATCH', `/api/v1/networks/${tenantNetId}`, {
        cookie: adminCookie,
        body: { name: 'hijacked-by-admin' },
      });
      assert.equal(patch.status, 404);
      assertEnvelopeError(patch.json, 'NOT_FOUND');
    });

    test('tenant 访问 /admin/* 一律 403 FORBIDDEN', async () => {
      const get = await api(handle.base, 'GET', '/api/v1/admin/settings', { cookie: tenantCookie });
      assert.equal(get.status, 403);
      assertEnvelopeError(get.json, 'FORBIDDEN');
      const patchSettings = await api(handle.base, 'PATCH', '/api/v1/admin/settings', {
        cookie: tenantCookie,
        body: { allowSignup: true },
      });
      assert.equal(patchSettings.status, 403);
      const users = await api(handle.base, 'GET', '/api/v1/admin/users', { cookie: tenantCookie });
      assert.equal(users.status, 403);
      const patchUser = await api(handle.base, 'PATCH', `/api/v1/admin/users/${adminId}`, {
        cookie: tenantCookie,
        body: { active: false },
      });
      assert.equal(patchUser.status, 403);
    });

    test('未知路由与不匹配的方法 → 404 NOT_FOUND', async () => {
      const nope = await api(handle.base, 'GET', '/api/v1/nope', { cookie: tenantCookie });
      assert.equal(nope.status, 404);
      assertEnvelopeError(nope.json, 'NOT_FOUND');
      const wrongMethod = await api(handle.base, 'PATCH', '/api/v1/auth/me', {
        cookie: tenantCookie,
        body: {},
      });
      assert.equal(wrongMethod.status, 404);
    });
  });

  describe('网络 CRUD 与 rotate-key', () => {
    test('PATCH 部分更新：name/admissionMode/maxPeers/peerDirectMaxRttMs 生效，joinKey 不变', async () => {
      const res = await api(handle.base, 'PATCH', `/api/v1/networks/${tenantNetId}`, {
        cookie: tenantCookie,
        body: { name: 'renamed', admissionMode: 'both', maxPeers: 2, peerDirectMaxRttMs: 450 },
      });
      assert.equal(res.status, 200);
      const data = res.json.data;
      assert.equal(data.name, 'renamed');
      assert.equal(data.admissionMode, 'both');
      assert.equal(data.maxPeers, 2);
      assert.equal(data.peerDirectMaxRttMs, 450);
      assert.equal(data.joinKey, tenantJoinKey);
      const host = new URL(handle.base).host;
      assert.equal(data.joinUri, `zr-net://${host}/${tenantNetId}#${data.joinKey}`);
    });

    test('PATCH 参数校验：maxPeers 2..64、peerDirectMaxRttMs 0..10000、name 1..32、admissionMode 枚举 → 400', async () => {
      const cases = [
        { maxPeers: 65 },
        { maxPeers: 1 },
        { maxPeers: 2.5 },
        { maxPeers: '8' },
        { peerDirectMaxRttMs: -1 },
        { peerDirectMaxRttMs: 10001 },
        { peerDirectMaxRttMs: 1.5 },
        { peerDirectMaxRttMs: '300' },
        { admissionMode: 'open' },
        { name: '' },
        { name: 'x'.repeat(33) },
      ];
      for (const body of cases) {
        const res = await api(handle.base, 'PATCH', `/api/v1/networks/${tenantNetId}`, {
          cookie: tenantCookie,
          body,
        });
        assert.equal(res.status, 400, `expected 400 for ${JSON.stringify(body)}, got ${res.status}`);
        assertEnvelopeError(res.json, 'INVALID_REQUEST');
      }
    });

    test('rotate-key：新 joinKey、joinUri 同步更新、库中密文可解出新口令', async () => {
      const res = await api(handle.base, 'POST', `/api/v1/networks/${tenantNetId}/rotate-key`, {
        cookie: tenantCookie,
        body: {},
      });
      assert.equal(res.status, 200);
      const data = res.json.data;
      assert.notEqual(data.joinKey, tenantJoinKey);
      assert.match(data.joinKey, /^[0-9a-f]{64}$/);
      const host = new URL(handle.base).host;
      assert.equal(data.joinUri, `zr-net://${host}/${tenantNetId}#${data.joinKey}`);
      const stored = await handle.store.getNetwork(tenantNetId);
      assert.equal(decryptSecret(stored.joinKeyEnc, MASTER_KEY), data.joinKey);
      tenantJoinKey = data.joinKey;
    });

    test('DELETE 网络级联删除成员，删除后 404，onNetworkDeleted 钩子触发', async () => {
      const create = await api(handle.base, 'POST', '/api/v1/networks', {
        cookie: tenantCookie,
        body: { name: 'scratch' },
      });
      assert.equal(create.status, 200);
      const scratchId = create.json.data.id;
      await seedMember(handle.store, scratchId, '9a000001', 'authorized');

      const del = await api(handle.base, 'DELETE', `/api/v1/networks/${scratchId}`, { cookie: tenantCookie });
      assert.equal(del.status, 200);
      assert.equal(del.json.ok, true);
      assert.deepEqual(del.json.data, { id: scratchId, deleted: true });

      const list = await api(handle.base, 'GET', '/api/v1/networks', { cookie: tenantCookie });
      assert.deepEqual(list.json.data.map((n) => n.id), [tenantNetId]);
      assert.ok(handle.hooks.networkDeleted.includes(scratchId));
      assert.deepEqual(await handle.store.listMembers(scratchId), []);

      const patch = await api(handle.base, 'PATCH', `/api/v1/networks/${scratchId}`, {
        cookie: tenantCookie,
        body: { name: 'zombie' },
      });
      assert.equal(patch.status, 404);
      const delAgain = await api(handle.base, 'DELETE', `/api/v1/networks/${scratchId}`, { cookie: tenantCookie });
      assert.equal(delAgain.status, 404);
    });
  });

  describe('成员五态操作', () => {
    test('approve：pending → authorized，onMemberChanged 事件', async () => {
      await seedMember(handle.store, tenantNetId, 'b1aaaaaa', 'pending');
      const res = await api(handle.base, 'POST', `/api/v1/networks/${tenantNetId}/members/b1aaaaaa/approve`, {
        cookie: tenantCookie,
        body: {},
      });
      assert.equal(res.status, 200);
      assert.equal(res.json.ok, true);
      assert.equal(res.json.data.member.nodeId, 'b1aaaaaa');
      assert.equal(res.json.data.member.status, 'authorized');
      assert.deepEqual(handle.hooks.memberChanged.at(-1), {
        networkId: tenantNetId,
        nodeId: 'b1aaaaaa',
        action: 'approve',
        status: 'authorized',
      });
    });

    test('pause → resume：authorized → paused → authorized', async () => {
      const paused = await api(handle.base, 'POST', `/api/v1/networks/${tenantNetId}/members/b1aaaaaa/pause`, {
        cookie: tenantCookie,
        body: {},
      });
      assert.equal(paused.status, 200);
      assert.equal(paused.json.data.member.status, 'paused');
      const resumed = await api(handle.base, 'POST', `/api/v1/networks/${tenantNetId}/members/b1aaaaaa/resume`, {
        cookie: tenantCookie,
        body: {},
      });
      assert.equal(resumed.status, 200);
      assert.equal(resumed.json.data.member.status, 'authorized');
    });

    test('repin：mismatch → authorized，候选公钥提升为正式钥匙', async () => {
      await seedMember(handle.store, tenantNetId, 'b4aaaaaa', 'mismatch');
      const res = await api(handle.base, 'POST', `/api/v1/networks/${tenantNetId}/members/b4aaaaaa/repin`, {
        cookie: tenantCookie,
        body: {},
      });
      assert.equal(res.status, 200);
      assert.equal(res.json.data.member.status, 'authorized');
      assert.equal(res.json.data.member.publicKeyHex, 'b4aaaaaa-cand');
      assert.equal(res.json.data.member.candidatePublicKeyHex, null);
      assert.equal(handle.hooks.memberChanged.at(-1).action, 'repin');
    });

    test('approve 满额 → 409 LIMIT_REACHED，成员保持 pending', async () => {
      await seedMember(handle.store, tenantNetId, 'b3aaaaaa', 'pending');
      const res = await api(handle.base, 'POST', `/api/v1/networks/${tenantNetId}/members/b3aaaaaa/approve`, {
        cookie: tenantCookie,
        body: {},
      });
      assert.equal(res.status, 409);
      assertEnvelopeError(res.json, 'LIMIT_REACHED');
      const still = (await handle.store.listMembers(tenantNetId)).find((m) => m.nodeId === 'b3aaaaaa');
      assert.equal(still.status, 'pending');
    });

    test('reject：pending → revoked（拒绝即吊销）', async () => {
      await seedMember(handle.store, tenantNetId, 'b5aaaaaa', 'pending');
      const res = await api(handle.base, 'POST', `/api/v1/networks/${tenantNetId}/members/b5aaaaaa/reject`, {
        cookie: tenantCookie,
        body: {},
      });
      assert.equal(res.status, 200);
      assert.equal(res.json.data.member.status, 'revoked');
      assert.deepEqual(handle.hooks.memberChanged.at(-1), {
        networkId: tenantNetId,
        nodeId: 'b5aaaaaa',
        action: 'reject',
        status: 'revoked',
      });
    });

    test('DELETE 成员：彻底移除 + remove 事件', async () => {
      const res = await api(handle.base, 'DELETE', `/api/v1/networks/${tenantNetId}/members/b4aaaaaa`, {
        cookie: tenantCookie,
      });
      assert.equal(res.status, 200);
      assert.equal(res.json.ok, true);
      assert.deepEqual(res.json.data, { networkId: tenantNetId, nodeId: 'b4aaaaaa', removed: true });
      const left = (await handle.store.listMembers(tenantNetId)).some((m) => m.nodeId === 'b4aaaaaa');
      assert.equal(left, false);
      assert.deepEqual(handle.hooks.memberChanged.at(-1), {
        networkId: tenantNetId,
        nodeId: 'b4aaaaaa',
        action: 'remove',
        status: 'revoked',
      });
    });

    test('成员不存在 → 404；非法迁移 → 409 INVALID_TRANSITION', async () => {
      const missing = await api(handle.base, 'POST', `/api/v1/networks/${tenantNetId}/members/00dead00/approve`, {
        cookie: tenantCookie,
        body: {},
      });
      assert.equal(missing.status, 404);
      assertEnvelopeError(missing.json, 'NOT_FOUND');
      const delMissing = await api(handle.base, 'DELETE', `/api/v1/networks/${tenantNetId}/members/00dead00`, {
        cookie: tenantCookie,
      });
      assert.equal(delMissing.status, 404);
      const illegal = await api(handle.base, 'POST', `/api/v1/networks/${tenantNetId}/members/b3aaaaaa/pause`, {
        cookie: tenantCookie,
        body: {},
      });
      assert.equal(illegal.status, 409);
      assertEnvelopeError(illegal.json, 'INVALID_TRANSITION');
    });
  });

  describe('管理员路由', () => {
    test('GET /admin/settings 返回扩展设置视图（GC-6b：脱敏 smtp + adminApiKey）', async () => {
      const res = await api(handle.base, 'GET', '/api/v1/admin/settings', { cookie: adminCookie });
      assert.equal(res.status, 200);
      assert.deepEqual(res.json.data, {
        allowSignup: false,
        requireEmailVerification: false,
        maxNetworksPerUser: 2,
        defaultMaxPeers: 4,
        relayRateKbps: 2048,
        publicUrl: null,
        sessionTtlDays: 7,
        autoUpdateEnabled: true,
        forceRelay: false,
        pwaTunnelEnabled: false,
        pwaBaseDomain: null,
        pwaAllowUserSubdomain: true,
        advancedTuning: DEFAULT_ADVANCED_TUNING,
        defaultGroupId: 'grp_default',
        smtp: {
          configured: false,
          host: '',
          port: 0,
          security: 'starttls',
          username: '',
          hasPassword: false,
          fromAddress: '',
          fromName: '',
          rejectUnauthorized: true,
        },
        adminApiKey: { configured: false, prefix: null, createdAt: null },
      });
      const raw = JSON.stringify(res.json);
      assert.ok(!raw.includes('smtpConfigEnc'));
      assert.ok(!raw.includes('adminApiKeyHash'));
      assert.ok(!raw.includes('password'));
    });

    test('PATCH /admin/settings 部分热更新 + onSettingsChanged/onQuotaChanged 钩子', async () => {
      const res = await api(handle.base, 'PATCH', '/api/v1/admin/settings', {
        cookie: adminCookie,
        body: { relayRateKbps: 4096 },
      });
      assert.equal(res.status, 200);
      assert.equal(res.json.data.relayRateKbps, 4096);
      const base = await handle.store.getSettings();
      assert.deepEqual(base, {
        allowSignup: false,
        maxNetworksPerUser: 2,
        defaultMaxPeers: 4,
        relayRateKbps: 4096,
      });
      assert.ok(handle.hooks.settingsChanged.length > 0);
      assert.deepEqual(handle.hooks.settingsChanged.at(-1), base);
      assert.ok(handle.hooks.quotaChanged.includes(null));
    });

    test('PATCH /admin/settings 范围与类型校验 → 400', async () => {
      const cases = [
        { relayRateKbps: 0 },
        { relayRateKbps: 'high' },
        { maxNetworksPerUser: 0 },
        { maxNetworksPerUser: 101 },
        { defaultMaxPeers: 65 },
        { defaultMaxPeers: 1 },
        { allowSignup: 'yes' },
      ];
      for (const body of cases) {
        const res = await api(handle.base, 'PATCH', '/api/v1/admin/settings', {
          cookie: adminCookie,
          body,
        });
        assert.equal(res.status, 400, `expected 400 for ${JSON.stringify(body)}, got ${res.status}`);
        assertEnvelopeError(res.json, 'INVALID_REQUEST');
      }
    });

    test('PATCH maxNetworksPerUser 提高到 60（1..100）→ 成功且同步当前 is_default 组', async () => {
      const res = await api(handle.base, 'PATCH', '/api/v1/admin/settings', {
        cookie: adminCookie,
        body: { maxNetworksPerUser: 60 },
      });
      assert.equal(res.status, 200);
      assert.equal(res.json.data.maxNetworksPerUser, 60);
      const groups = await api(handle.base, 'GET', '/api/v1/admin/groups', { cookie: adminCookie });
      const def = groups.json.data.find((g) => g.isDefault === true);
      assert.equal(def.id, 'grp_default');
      assert.equal(def.maxNetworks, 60);
      const restore = await api(handle.base, 'PATCH', '/api/v1/admin/settings', {
        cookie: adminCookie,
        body: { maxNetworksPerUser: 2 },
      });
      assert.equal(restore.status, 200);
    });

    test('GET /admin/users：脱敏（无 passwordHash）+ 严格 19 键扩展视图（GC-6a）', async () => {
      const res = await api(handle.base, 'GET', '/api/v1/admin/users', { cookie: adminCookie });
      assert.equal(res.status, 200);
      const list = res.json.data;
      const adminRow = list.find((u) => u.email === ADMIN_EMAIL);
      const tenantRow = list.find((u) => u.email === TENANT_EMAIL);
      const newbieRow = list.find((u) => u.email === 'newbie@local');
      assert.ok(adminRow && tenantRow && newbieRow);
      for (const row of [adminRow, tenantRow, newbieRow]) {
        assert.deepEqual(Object.keys(row).sort(), [
          'active',
          'createdAt',
          'effectiveGroupId',
          'effectiveGroupName',
          'email',
          'emailVerifiedAt',
          'groupCode',
          'groupExpiresAt',
          'groupId',
          'groupName',
          'id',
          'isExpiredFallback',
          'maxNetworks',
          'monthlyRelayBytes',
          'monthlyRelayQuotaBytes',
          'networkCount',
          'onlineDevices',
          'relayKbps',
          'role',
        ]);
        assert.ok(!JSON.stringify(row).includes('passwordHash'));
        assert.equal(row.onlineDevices, 0);
        assert.equal(row.relayKbps, 0);
        assert.equal(row.effectiveGroupId, 'grp_default');
        assert.equal(row.effectiveGroupName, '默认用户组');
        assert.equal(row.isExpiredFallback, false);
        assert.equal(row.monthlyRelayBytes, 0);
      }
      assert.equal(adminRow.role, 'admin');
      assert.equal(adminRow.maxNetworks, null);
      assert.equal(adminRow.monthlyRelayQuotaBytes, null);
      assert.equal(tenantRow.maxNetworks, 2);
      assert.equal(tenantRow.monthlyRelayQuotaBytes, null);
      assert.equal(adminRow.networkCount, 1);
      assert.equal(tenantRow.networkCount, 1);
      assert.equal(newbieRow.networkCount, 0);
      assert.equal(tenantRow.active, true);
    });

    test('admin 停用 tenant：会话即时失效、登录被拒、钩子触发', async () => {
      const res = await api(handle.base, 'PATCH', `/api/v1/admin/users/${tenantId}`, {
        cookie: adminCookie,
        body: { active: false },
      });
      assert.equal(res.status, 200);
      assert.equal(res.json.data.active, false);
      assert.ok(handle.hooks.userDisabled.includes(tenantId));

      const stale = await api(handle.base, 'GET', '/api/v1/networks', { cookie: tenantCookie });
      assert.equal(stale.status, 401);
      assertEnvelopeError(stale.json, 'UNAUTHENTICATED');
      const relogin = await api(handle.base, 'POST', '/api/v1/auth/login', {
        body: { email: TENANT_EMAIL, password: TENANT_PASSWORD },
      });
      assert.equal(relogin.status, 403);
      assertEnvelopeError(relogin.json, 'ACCOUNT_DISABLED');
      const listed = (await handle.store.listUsers()).find((u) => u.id === tenantId);
      assert.equal(listed.active, false);
    });

    test('admin 不能停用自己 → 400 CANNOT_DISABLE_SELF', async () => {
      const res = await api(handle.base, 'PATCH', `/api/v1/admin/users/${adminId}`, {
        cookie: adminCookie,
        body: { active: false },
      });
      assert.equal(res.status, 400);
      assertEnvelopeError(res.json, 'CANNOT_DISABLE_SELF');
    });

    test('恢复 tenant：重新登录可用新 Cookie；参数校验 400 / 未知用户 404', async () => {
      const bad = await api(handle.base, 'PATCH', `/api/v1/admin/users/${tenantId}`, {
        cookie: adminCookie,
        body: { active: 'yes' },
      });
      assert.equal(bad.status, 400);
      const empty = await api(handle.base, 'PATCH', `/api/v1/admin/users/${tenantId}`, {
        cookie: adminCookie,
        body: {},
      });
      assert.equal(empty.status, 400);
      const unknown = await api(handle.base, 'PATCH', '/api/v1/admin/users/ffffffffffffffff', {
        cookie: adminCookie,
        body: { active: false },
      });
      assert.equal(unknown.status, 404);

      const enable = await api(handle.base, 'PATCH', `/api/v1/admin/users/${tenantId}`, {
        cookie: adminCookie,
        body: { active: true },
      });
      assert.equal(enable.status, 200);
      assert.equal(enable.json.data.active, true);

      const stale = await api(handle.base, 'GET', '/api/v1/networks', { cookie: tenantCookie });
      assert.equal(stale.status, 401);
      tenantCookie = await login(handle.base, TENANT_EMAIL, TENANT_PASSWORD);
      const fresh = await api(handle.base, 'GET', '/api/v1/networks', { cookie: tenantCookie });
      assert.equal(fresh.status, 200);
    });
  });
});

describe('建网配额上限（独立实例）', () => {
  const handle = {};
  let adminCookie;
  let tenantCookie;

  before(async () => {
    Object.assign(handle, await startServer({ seed: seedSettings({ maxNetworksPerUser: 1 }) }));
    const { adminId, tenantId } = await seedUsers(handle.store);
    adminCookie = await login(handle.base, ADMIN_EMAIL, ADMIN_PASSWORD);
    tenantCookie = await login(handle.base, TENANT_EMAIL, TENANT_PASSWORD);
    assert.ok(adminId && tenantId);
  });

  after(async () => stopServer(handle));

  test('普通租户建满 1 个后再建 → 409 QUOTA_EXCEEDED', async () => {
    const first = await api(handle.base, 'POST', '/api/v1/networks', {
      cookie: tenantCookie,
      body: { name: 'q1' },
    });
    assert.equal(first.status, 200);
    const second = await api(handle.base, 'POST', '/api/v1/networks', {
      cookie: tenantCookie,
      body: { name: 'q2' },
    });
    assert.equal(second.status, 409);
    assertEnvelopeError(second.json, 'QUOTA_EXCEEDED');
  });

  test('admin 建网不受 maxNetworksPerUser 限制', async () => {
    for (const name of ['a1', 'a2', 'a3']) {
      const res = await api(handle.base, 'POST', '/api/v1/networks', {
        cookie: adminCookie,
        body: { name },
      });
      assert.equal(res.status, 200);
    }
  });
});

describe('publicUrl 主机与运行时统计注入（独立实例）', () => {
  let tenantIdRef = null;
  const runtime = {
    getOnlineCountByNetwork: () => 2,
    getOnlineCountByUser: (userId) => (userId === tenantIdRef ? 2 : 0),
    getRelayKbpsByUser: (userId) => (userId === tenantIdRef ? 128 : 0),
  };
  const handle = {};
  let tenantCookie;
  let adminCookie;
  let netId;

  before(async () => {
    Object.assign(handle, await startServer({ publicUrl: 'https://gw.example.com:8443', runtime }));
    const { adminId, tenantId } = await seedUsers(handle.store);
    tenantIdRef = tenantId;
    tenantCookie = await login(handle.base, TENANT_EMAIL, TENANT_PASSWORD);
    adminCookie = await login(handle.base, ADMIN_EMAIL, ADMIN_PASSWORD);
    assert.ok(adminId);
  });

  after(async () => stopServer(handle));

  test('joinUri 的 publicHost 优先取 publicUrl 的 host:port（而非请求 Host）', async () => {
    const createRes = await api(handle.base, 'POST', '/api/v1/networks', {
      cookie: tenantCookie,
      body: { name: 'via-public-url' },
    });
    assert.equal(createRes.status, 200);
    netId = createRes.json.data.id;
    const res = await api(handle.base, 'POST', `/api/v1/networks/${netId}/rotate-key`, {
      cookie: tenantCookie,
      body: {},
    });
    assert.equal(res.status, 200);
    assert.equal(res.json.data.joinUri, `zr-net://gw.example.com:8443/${netId}#${res.json.data.joinKey}`);
    assert.equal(res.json.data.gatewayUrl, 'https://gw.example.com:8443');
  });

  test('GET /networks 附带在线/总设备数与待审批数（runtime 注入 + store 统计）', async () => {
    await seedMember(handle.store, netId, 'aa000001', 'authorized');
    await seedMember(handle.store, netId, 'aa000002', 'pending');
    await seedMember(handle.store, netId, 'aa000003', 'revoked');
    const res = await api(handle.base, 'GET', '/api/v1/networks', { cookie: tenantCookie });
    assert.equal(res.status, 200);
    const item = res.json.data.find((n) => n.id === netId);
    assert.equal(item.gatewayUrl, 'https://gw.example.com:8443');
    assert.equal(item.onlineDevices, 2);
    assert.equal(item.totalDevices, 1);
    assert.equal(item.pendingCount, 1);
  });

  test('GET /admin/users 使用注入的 runtime 统计（在线数 / 实时中转速率）', async () => {
    const res = await api(handle.base, 'GET', '/api/v1/admin/users', { cookie: adminCookie });
    assert.equal(res.status, 200);
    const tenantRow = res.json.data.find((u) => u.email === TENANT_EMAIL);
    const adminRow = res.json.data.find((u) => u.email === ADMIN_EMAIL);
    assert.equal(tenantRow.onlineDevices, 2);
    assert.equal(tenantRow.relayKbps, 128);
    assert.equal(adminRow.onlineDevices, 0);
    assert.equal(adminRow.relayKbps, 0);
  });

  test('PAS-1b：下线 /peer/v1/networks（404）、新增无泄漏 /peer/v1/ping（200）且 manual joinUri 省略 #joinKey', async () => {
    const createdBoth = await api(handle.base, 'POST', '/api/v1/networks', {
      cookie: tenantCookie,
      body: { name: 'both-net-pas1b', admissionMode: 'both' },
    });
    assert.equal(createdBoth.status, 200);
    const bothRes = await api(handle.base, 'POST', `/api/v1/networks/${createdBoth.json.data.id}/rotate-key`, {
      cookie: tenantCookie,
      body: {},
    });
    assert.equal(bothRes.status, 200);
    assert.ok(bothRes.json.data.joinUri.includes(`#${bothRes.json.data.joinKey}`), 'both 模式邀请链接应附带 #joinKey');

    const manualRes = await api(handle.base, 'POST', '/api/v1/networks', {
      cookie: adminCookie,
      body: { name: 'manual-net-pas1b', admissionMode: 'manual' },
    });
    assert.equal(manualRes.status, 200);
    assert.ok(!manualRes.json.data.joinUri.includes('#'), 'manual 模式邀请链接应省略 #joinKey');
    assert.equal(manualRes.json.data.joinKey, null);

    const legacyPub = await api(handle.base, 'GET', '/peer/v1/networks');
    assert.equal(legacyPub.status, 404);

    const ping = await api(handle.base, 'GET', '/peer/v1/ping');
    assert.equal(ping.status, 200);
    assert.deepEqual(ping.json, { ok: true, data: { gateway: true } });
  });

  test('PAS-1b：POST /peer/v1/leave 验签、防重放、归属校验、过期退网防踢新与幂等清除', async () => {
    const netRes = await api(handle.base, 'POST', '/api/v1/networks', {
      cookie: adminCookie,
      body: { name: 'leave-rest-net', admissionMode: 'both', inviteMaxUses: 10 },
    });
    assert.equal(netRes.status, 200);
    const netId = netRes.json.data.id;

    const kp1 = generateKeyPairSync('ed25519');
    const kp2 = generateKeyPairSync('ed25519');
    const pub1 = kp1.publicKey.export({ format: 'der', type: 'spki' }).subarray(-32).toString('hex');
    const pub2 = kp2.publicKey.export({ format: 'der', type: 'spki' }).subarray(-32).toString('hex');
    const node1 = createHash('sha256').update(Buffer.from(pub1, 'hex')).digest('hex').slice(0, 8);
    const signLeave = (ts, kp = kp1, nId = netId, peerId = node1) =>
      sign(null, gatewayLeaveMessage(nId, peerId, ts), kp.privateKey).toString('hex');

    // 先生成早于入网时间的“旧退网包”（仅早 20s，仍在 ±5min 窗口内）
    const staleTs = Date.now() - 20_000;
    const staleSig = signLeave(staleTs);

    await handle.store.upsertMemberJoinAttempt({
      verifiedJoinKeyEnc: (await handle.store.getNetwork(netId)).joinKeyEnc,
      networkId: netId,
      nodeId: node1,
      name: 'leave-dev',
      publicKeyHex: pub1,
      joinKeyMatched: true,
    });

    const badSigRes = await api(handle.base, 'POST', '/peer/v1/leave', {
      body: { networkId: netId, nodeId: node1, publicKeyHex: pub1, timestamp: Date.now(), signatureHex: '00'.repeat(64) },
    });
    assert.equal(badSigRes.status, 401);

    const oldTs = Date.now() - 10 * 60_000;
    const oldTsRes = await api(handle.base, 'POST', '/peer/v1/leave', {
      body: { networkId: netId, nodeId: node1, publicKeyHex: pub1, timestamp: oldTs, signatureHex: signLeave(oldTs) },
    });
    assert.equal(oldTsRes.status, 400);

    const staleRes = await api(handle.base, 'POST', '/peer/v1/leave', {
      body: { networkId: netId, nodeId: node1, publicKeyHex: pub1, timestamp: staleTs, signatureHex: staleSig },
    });
    assert.equal(staleRes.status, 200);
    assert.deepEqual(staleRes.json.data, { networkId: netId, nodeId: node1, removed: false, stale: true });
    assert.equal((await handle.store.listMembers(netId)).some((m) => m.nodeId === node1), true);

    // 另一把自证钥匙试图替 node1（伪造不存在的 nodeId? 不，用 kp2 对 kp2 的 nodeId 若库里是 pub1 则不命中 node1，因此测试成员 pub 不同而 nodeId 相同的篡改/越权：
    // nodeId 绑定 sha256(pub)，故给已有 node1 传 pub2 会先被自证 nodeId 拦截为 401；同时合法 pub2 对其自身 node2 走幂等 removed: false）
    const node2 = createHash('sha256').update(Buffer.from(pub2, 'hex')).digest('hex').slice(0, 8);
    const tsNow = Date.now();
    const otherRes = await api(handle.base, 'POST', '/peer/v1/leave', {
      body: {
        networkId: netId,
        nodeId: node2,
        publicKeyHex: pub2,
        timestamp: tsNow,
        signatureHex: signLeave(tsNow, kp2, netId, node2),
      },
    });
    assert.equal(otherRes.status, 200);
    assert.equal(otherRes.json.data.removed, false);

    handle.hooks.memberChanged.length = 0;
    const okTs = Date.now();
    const okSig = signLeave(okTs);
    const okRes = await api(handle.base, 'POST', '/peer/v1/leave', {
      body: { networkId: netId, nodeId: node1, publicKeyHex: pub1, timestamp: okTs, signatureHex: okSig },
    });
    assert.equal(okRes.status, 200);
    assert.deepEqual(okRes.json.data, { networkId: netId, nodeId: node1, removed: true });
    assert.equal((await handle.store.listMembers(netId)).some((m) => m.nodeId === node1), false);
    assert.deepEqual(handle.hooks.memberChanged, [{ networkId: netId, nodeId: node1, action: 'remove', status: 'revoked' }]);

    const replayRes = await api(handle.base, 'POST', '/peer/v1/leave', {
      body: { networkId: netId, nodeId: node1, publicKeyHex: pub1, timestamp: okTs, signatureHex: okSig },
    });
    assert.equal(replayRes.status, 409);

    const idemTs = okTs + 1;
    const idemRes = await api(handle.base, 'POST', '/peer/v1/leave', {
      body: { networkId: netId, nodeId: node1, publicKeyHex: pub1, timestamp: idemTs, signatureHex: signLeave(idemTs) },
    });
    assert.equal(idemRes.status, 200);
    assert.deepEqual(idemRes.json.data, { networkId: netId, nodeId: node1, removed: false });

    // 候选公钥签名不得删除合法成员记录（必须返 403 KEY_MISMATCH）
    const joinKeyEnc = (await handle.store.getNetwork(netId)).joinKeyEnc;
    await handle.store.upsertMemberJoinAttempt({
      verifiedJoinKeyEnc: joinKeyEnc,
      networkId: netId,
      nodeId: node2,
      name: 'collision-victim',
      publicKeyHex: pub1,
      joinKeyMatched: true,
    });
    const mismatched = await handle.store.upsertMemberJoinAttempt({
      verifiedJoinKeyEnc: joinKeyEnc,
      networkId: netId,
      nodeId: node2,
      name: 'collision-attacker',
      publicKeyHex: pub2,
      joinKeyMatched: true,
    });
    assert.equal(mismatched?.status, 'mismatch');
    assert.equal(mismatched?.candidatePublicKeyHex, pub2);

    const candTs = Date.now();
    const candLeaveRes = await api(handle.base, 'POST', '/peer/v1/leave', {
      body: {
        networkId: netId,
        nodeId: node2,
        publicKeyHex: pub2,
        timestamp: candTs,
        signatureHex: signLeave(candTs, kp2, netId, node2),
      },
    });
    assert.equal(candLeaveRes.status, 403);
    assert.equal(candLeaveRes.json.error.code, 'KEY_MISMATCH');
    const stillPresent = (await handle.store.listMembers(netId)).find((m) => m.nodeId === node2);
    assert.ok(stillPresent);
    assert.equal(stillPresent.publicKeyHex, pub1);
  });

  test('POST /peer/v1/leave 独立实例限流（15 分钟 60 次，第 61 次 429 RATE_LIMITED）', async () => {
    const h = await startServer();
    try {
      for (let i = 0; i < 60; i++) {
        const res = await api(h.base, 'POST', '/peer/v1/leave', { body: {} });
        assert.equal(res.status, 400);
      }
      const limited = await api(h.base, 'POST', '/peer/v1/leave', { body: {} });
      assert.equal(limited.status, 429);
      assert.equal(limited.json.error.code, 'RATE_LIMITED');
    } finally {
      await stopServer(h);
    }
  });
});

describe('publicUrl 协议与缺省端口映射（HTTP 公网直连与无端口反代）', () => {
  test('公网 IP 跑明文 http:// 时 joinUri 附 ?tls=0 纠偏，避免节点端误连 wss://', async () => {
    const h = await startServer({ publicUrl: 'http://203.0.113.10:19393' });
    try {
      const { cookie } = await seedSession(h.store, { email: ADMIN_EMAIL, role: 'admin' });
      const res = await api(h.base, 'POST', '/api/v1/networks', { cookie, body: { name: 'http-public', inviteMaxUses: 10 } });
      assert.equal(res.status, 200);
      assert.equal(
        res.json.data.joinUri,
        `zr-net://203.0.113.10:19393/${res.json.data.id}?tls=0#${res.json.data.joinKey}`,
      );
      assert.equal(res.json.data.gatewayUrl, 'http://203.0.113.10:19393');
    } finally {
      await stopServer(h);
    }
  });

  test('https:// 反代未显式带端口时自动补 :443，防止节点端回落默认 19393', async () => {
    const h = await startServer({ publicUrl: 'https://zr.example.com' });
    try {
      const { cookie } = await seedSession(h.store, { email: ADMIN_EMAIL, role: 'admin' });
      const res = await api(h.base, 'POST', '/api/v1/networks', { cookie, body: { name: 'https-proxy', inviteMaxUses: 10 } });
      assert.equal(res.status, 200);
      assert.equal(
        res.json.data.joinUri,
        `zr-net://zr.example.com:443/${res.json.data.id}#${res.json.data.joinKey}`,
      );
      assert.equal(res.json.data.gatewayUrl, 'https://zr.example.com');
    } finally {
      await stopServer(h);
    }
  });

  test('https:// 指向私网 IP 时自动补 :443 并附 ?tls=1 纠偏（私网默认推断是明文）', async () => {
    const h = await startServer({ publicUrl: 'https://192.168.1.10' });
    try {
      const { cookie } = await seedSession(h.store, { email: ADMIN_EMAIL, role: 'admin' });
      const res = await api(h.base, 'POST', '/api/v1/networks', { cookie, body: { name: 'https-private', inviteMaxUses: 10 } });
      assert.equal(res.status, 200);
      assert.equal(
        res.json.data.joinUri,
        `zr-net://192.168.1.10:443/${res.json.data.id}?tls=1#${res.json.data.joinKey}`,
      );
      assert.equal(res.json.data.gatewayUrl, 'https://192.168.1.10');
    } finally {
      await stopServer(h);
    }
  });

  test('http:// 指向私网 IP 时自动补 :80 且不带 query（与私网默认明文一致）', async () => {
    const h = await startServer({ publicUrl: 'http://192.168.1.10' });
    try {
      const { cookie } = await seedSession(h.store, { email: ADMIN_EMAIL, role: 'admin' });
      const res = await api(h.base, 'POST', '/api/v1/networks', { cookie, body: { name: 'http-private', inviteMaxUses: 10 } });
      assert.equal(res.status, 200);
      assert.equal(
        res.json.data.joinUri,
        `zr-net://192.168.1.10:80/${res.json.data.id}#${res.json.data.joinKey}`,
      );
      assert.equal(res.json.data.gatewayUrl, 'http://192.168.1.10');
    } finally {
      await stopServer(h);
    }
  });

  test('https:// 指向 .local 域名时附 ?tls=1（.local/.lan 与客户端同样视为内网默认明文）', async () => {
    const h = await startServer({ publicUrl: 'https://nas.local:8443' });
    try {
      const { cookie } = await seedSession(h.store, { email: ADMIN_EMAIL, role: 'admin' });
      const res = await api(h.base, 'POST', '/api/v1/networks', { cookie, body: { name: 'https-mdns', inviteMaxUses: 10 } });
      assert.equal(res.status, 200);
      assert.equal(
        res.json.data.joinUri,
        `zr-net://nas.local:8443/${res.json.data.id}?tls=1#${res.json.data.joinKey}`,
      );
      assert.equal(res.json.data.gatewayUrl, 'https://nas.local:8443');
    } finally {
      await stopServer(h);
    }
  });

  test('新旧版本默认 TLS 推断不同的主机（fc/fd/fe80 公网域名、febf::1 等）显式附 ?tls=1 或 ?tls=0 兼容旧插件', async () => {
    const cases = [
      {
        publicUrl: 'https://fcloud.example.org',
        expectedPrefix: 'zr-net://fcloud.example.org:443/',
        expectedQuery: '?tls=1',
      },
      {
        publicUrl: 'https://fd.example.org:8443',
        expectedPrefix: 'zr-net://fd.example.org:8443/',
        expectedQuery: '?tls=1',
      },
      {
        publicUrl: 'https://fe80.example.org',
        expectedPrefix: 'zr-net://fe80.example.org:443/',
        expectedQuery: '?tls=1',
      },
      {
        publicUrl: 'http://fcloud.example.org:19393',
        expectedPrefix: 'zr-net://fcloud.example.org:19393/',
        expectedQuery: '?tls=0',
      },
      {
        publicUrl: 'http://[febf::1]:19393',
        expectedPrefix: 'zr-net://[febf::1]:19393/',
        expectedQuery: '?tls=0',
      },
    ];
    for (const item of cases) {
      const h = await startServer({ publicUrl: item.publicUrl });
      try {
        const { cookie } = await seedSession(h.store, { email: ADMIN_EMAIL, role: 'admin' });
        const res = await api(h.base, 'POST', '/api/v1/networks', { cookie, body: { name: 'compat-tls', inviteMaxUses: 10 } });
        assert.equal(res.status, 200);
        assert.equal(
          res.json.data.joinUri,
          `${item.expectedPrefix}${res.json.data.id}${item.expectedQuery}#${res.json.data.joinKey}`,
          item.publicUrl,
        );
      } finally {
        await stopServer(h);
      }
    }

    // 未配 publicUrl 时，受信任代理传入 Host: fcloud.example.org + X-Forwarded-Proto: https 同样显式附 ?tls=1
    const trustedH = await startServer({ trustedProxies: ['127.0.0.0/8'] });
    try {
      const { cookie } = await seedSession(trustedH.store, { email: ADMIN_EMAIL, role: 'admin' });
      const baseUrl = new URL(trustedH.base);
      const payload = JSON.stringify({ name: 'compat-xfp', inviteMaxUses: 10 });
      const res = await new Promise((resolve, reject) => {
        const req = http.request(
          {
            hostname: baseUrl.hostname,
            port: Number(baseUrl.port),
            path: '/api/v1/networks',
            method: 'POST',
            headers: {
              host: 'fcloud.example.org',
              origin: 'https://fcloud.example.org',
              'x-forwarded-proto': 'https',
              cookie,
              'content-type': 'application/json',
              'content-length': Buffer.byteLength(payload),
            },
          },
          (response) => {
            const chunks = [];
            response.on('data', (chunk) => chunks.push(chunk));
            response.on('end', () => {
              const raw = Buffer.concat(chunks).toString('utf8');
              resolve({ status: response.statusCode, json: JSON.parse(raw) });
            });
          },
        );
        req.on('error', reject);
        req.end(payload);
      });
      assert.equal(res.status, 200);
      assert.equal(
        res.json.data.joinUri,
        `zr-net://fcloud.example.org/${res.json.data.id}?tls=1#${res.json.data.joinKey}`,
      );
    } finally {
      await stopServer(trustedH);
    }
  });

  test('缺省 publicUrl 时未信任 X-Forwarded-Proto 被忽略，受信任 CIDR 代理才返回 https://origin', async () => {
    const h = await startServer();
    const trustedH = await startServer({ trustedProxies: ['127.0.0.0/8'] });
    try {
      const { cookie } = await seedSession(h.store, { email: ADMIN_EMAIL, role: 'admin' });
      const untrusted = await api(h.base, 'POST', '/api/v1/networks', {
        cookie,
        headers: { 'x-forwarded-proto': 'https' },
        body: { name: 'xfp-untrusted', inviteMaxUses: 10 },
      });
      assert.equal(untrusted.status, 200);
      const host = new URL(h.base).host;
      assert.equal(untrusted.json.data.gatewayUrl, `http://${host}`);
      assert.equal(
        untrusted.json.data.joinUri,
        `zr-net://${host}/${untrusted.json.data.id}#${untrusted.json.data.joinKey}`,
      );

      const { cookie: trustedCookie } = await seedSession(trustedH.store, { email: ADMIN_EMAIL, role: 'admin' });
      const trusted = await api(trustedH.base, 'POST', '/api/v1/networks', {
        cookie: trustedCookie,
        headers: { 'x-forwarded-proto': 'https' },
        body: { name: 'xfp-https', inviteMaxUses: 10 },
      });
      assert.equal(trusted.status, 200);
      const trustedHost = new URL(trustedH.base).host;
      assert.equal(trusted.json.data.gatewayUrl, `https://${trustedHost}`);
      assert.equal(
        trusted.json.data.joinUri,
        `zr-net://${trustedHost}/${trusted.json.data.id}?tls=1#${trusted.json.data.joinKey}`,
      );
    } finally {
      await stopServer(trustedH);
      await stopServer(h);
    }
  });

  test('maskInviteUri 对 ?tls=0|1 的新格式保留 query、只打码 # 后的 joinKey', () => {
    assert.equal(
      maskInviteUri('zr-net://203.0.113.10:19393/0123456789abcdef?tls=0#secret'),
      'zr-net://203.0.113.10:19393/0123456789abcdef?tls=0#••••••••',
    );
    assert.equal(
      maskInviteUri('zr-net://nas.local:8443/0123456789abcdef?tls=1#secret'),
      'zr-net://nas.local:8443/0123456789abcdef?tls=1#••••••••',
    );
  });
});

describe('PATCH /api/v1/networks/:id/members/:nodeId（成员重命名与备注）', () => {
  test('owner 可修改设备名称与备注；空名/超长返回 400；跨租户或未知节点返回 404', async () => {
    const h = await startServer();
    try {
      await seedUsers(h.store);
      const adminCookie = await login(h.base, ADMIN_EMAIL, ADMIN_PASSWORD);
      const tenantCookie = await login(h.base, TENANT_EMAIL, TENANT_PASSWORD);
      const netRes = await api(h.base, 'POST', '/api/v1/networks', {
        cookie: tenantCookie,
        body: { name: 'rename-net' },
      });
      const netId = netRes.json.data.id;
      await seedMember(h.store, netId, 'bb001122', 'authorized');

      const okRes = await api(h.base, 'PATCH', `/api/v1/networks/${netId}/members/bb001122`, {
        cookie: tenantCookie,
        body: { name: '客厅 Mac Studio', note: '主力机' },
      });
      assert.equal(okRes.status, 200);
      assert.equal(okRes.json.ok, true);
      assert.equal(okRes.json.data.member.name, '客厅 Mac Studio');
      assert.equal(okRes.json.data.member.note, '主力机');
      assert.equal(h.hooks.memberChanged.length, 1);
      assert.equal(h.hooks.memberChanged[0].action, 'rename');
      assert.equal(h.hooks.memberChanged[0].name, '客厅 Mac Studio');

      const emptyName = await api(h.base, 'PATCH', `/api/v1/networks/${netId}/members/bb001122`, {
        cookie: tenantCookie,
        body: { name: '   ' },
      });
      assert.equal(emptyName.status, 400);

      const longName = await api(h.base, 'PATCH', `/api/v1/networks/${netId}/members/bb001122`, {
        cookie: tenantCookie,
        body: { name: 'x'.repeat(65) },
      });
      assert.equal(longName.status, 400);

      const unknownNode = await api(h.base, 'PATCH', `/api/v1/networks/${netId}/members/deadbeef`, {
        cookie: tenantCookie,
        body: { name: 'ghost' },
      });
      assert.equal(unknownNode.status, 404);

      const foreignOwner = await api(h.base, 'PATCH', `/api/v1/networks/${netId}/members/bb001122`, {
        cookie: adminCookie,
        body: { name: 'hijack' },
      });
      assert.equal(foreignOwner.status, 404);
    } finally {
      await stopServer(h);
    }
  });
});

/**
 * 最小 mock SMTP 服务器（security 'none' + AUTH PLAIN 校验凭证）：记录收到的命令行
 * 与 DATA payload，供 smtp-test 端到端用例断言真实投递。写法与 smtp-client.test.mjs
 * 的 mock 同源（同一协议状态机的简化版）。
 */
function startMockSmtp({ username, password }) {
  const state = { commands: [], dataPayload: null };
  const sockets = new Set();
  const server = net.createServer((sock) => {
    sockets.add(sock);
    sock.on('error', () => {});
    sock.on('close', () => sockets.delete(sock));
    let buf = '';
    let inData = false;
    sock.write('220 mock.gateway.local ESMTP mock ready\r\n');
    sock.on('data', (chunk) => {
      buf += chunk.toString('utf8');
      if (inData) {
        const end = buf.indexOf('\r\n.\r\n');
        if (end >= 0) {
          state.dataPayload = buf.slice(0, end + 2);
          buf = buf.slice(end + 5);
          inData = false;
          sock.write('250 OK message accepted\r\n');
          drain();
        }
        return;
      }
      drain();
    });

    function drain() {
      let idx;
      while ((idx = buf.indexOf('\r\n')) !== -1) {
        const line = buf.slice(0, idx);
        buf = buf.slice(idx + 2);
        if (line.length > 0) state.commands.push(line);
        handleLine(line);
      }
    }

    function handleLine(line) {
      const up = line.toUpperCase();
      if (up.startsWith('EHLO')) {
        sock.write('250-mock.gateway.local greets you\r\n250 AUTH PLAIN\r\n250 SIZE 52428800\r\n');
      } else if (up.startsWith('AUTH PLAIN')) {
        const arg = line.slice('AUTH PLAIN'.length).trim();
        const parts = Buffer.from(arg, 'base64').toString('utf8').split('\0');
        const ok = parts.length === 3 && parts[1] === username && parts[2] === password;
        sock.write(ok ? '235 2.7.0 authentication succeeded\r\n' : '535 5.7.8 bad credentials\r\n');
      } else if (up.startsWith('MAIL FROM')) {
        sock.write('250 2.1.0 sender OK\r\n');
      } else if (up.startsWith('RCPT TO')) {
        sock.write('250 2.1.5 recipient OK\r\n');
      } else if (up === 'DATA') {
        inData = true;
        sock.write('354 End data with <CR><LF>.<CR><LF>\r\n');
      } else if (up === 'QUIT') {
        sock.write('221 2.0.0 Bye\r\n');
        sock.end();
      } else {
        sock.write('500 5.5.2 unrecognized command\r\n');
      }
    }
  });
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      resolve({ server, state, port: server.address().port, sockets });
    });
  });
}

describe('GC-6a GET /admin/runtime：运行态聚合与安全告警', () => {
  const handle = {};
  let adminCookie;
  let tenantCookie;
  let tenantIdRef = null;
  const runtime = {
    getOnlineCountByNetwork: () => 0,
    getOnlineCountByUser: (userId) => (userId === tenantIdRef ? 3 : 0),
    getRelayKbpsByUser: (userId) => (userId === tenantIdRef ? 250 : 0),
  };
  const runtimeMeta = {
    listenPort: 19393,
    udpPort: 19393,
    udpAltPort: 0,
    storageDriver: 'sqlite',
    secretSource: 'env',
    publicUrlFromEnv: 'https://gw-env.example.com',
  };

  before(async () => {
    Object.assign(handle, await startServer({ runtime, runtimeMeta }));
    const { adminId, tenantId } = await seedUsers(handle.store);
    assert.ok(adminId);
    tenantIdRef = tenantId;
    adminCookie = await login(handle.base, ADMIN_EMAIL, ADMIN_PASSWORD);
    tenantCookie = await login(handle.base, TENANT_EMAIL, TENANT_PASSWORD);
  });

  after(async () => stopServer(handle));

  test('聚合在线设备/速率/累计字节；env 回退入口 + UDP_ALT_DISABLED 告警 + 脱敏红线', async () => {
    const net = await api(handle.base, 'POST', '/api/v1/networks', {
      cookie: tenantCookie,
      body: { name: 'runtime-net' },
    });
    assert.equal(net.status, 200);
    await seedMember(handle.store, net.json.data.id, 'cc000001', 'authorized');
    await handle.store.flushMemberTelemetry([{ networkId: net.json.data.id, nodeId: 'cc000001', relayBytesDelta: 123456 }]);

    const res = await api(handle.base, 'GET', '/api/v1/admin/runtime', { cookie: adminCookie });
    assert.equal(res.status, 200);
    const data = res.json.data;
    assert.deepEqual(Object.keys(data).sort(), [
      'cumulativeRelayBytes',
      'listenPort',
      'onlineDevices',
      'publicUrlEffective',
      'publicUrlSource',
      'secretSource',
      'securityWarnings',
      'smtpConfigured',
      'storageDriver',
      'tlsEnabled',
      'totalLiveRelayKbps',
      'udpAltPort',
      'udpPort',
      'update',
    ]);
    assert.equal(data.listenPort, 19393);
    assert.equal(data.udpPort, 19393);
    assert.equal(data.udpAltPort, 0);
    assert.equal(data.storageDriver, 'sqlite');
    assert.equal(data.secretSource, 'env');
    assert.equal(data.publicUrlSource, 'env');
    assert.equal(data.publicUrlEffective, 'https://gw-env.example.com');
    assert.equal(data.smtpConfigured, false);
    assert.equal(data.onlineDevices, 3);
    assert.equal(data.totalLiveRelayKbps, 250);
    assert.equal(data.cumulativeRelayBytes, 123456);
    assert.deepEqual(data.securityWarnings, ['UDP_ALT_DISABLED']);

    const raw = JSON.stringify(res.json);
    assert.ok(!raw.includes('postgres://'));
    assert.ok(!raw.includes('gateway.sqlite'));
    assert.ok(!raw.includes('/Volumes/'));
    assert.ok(!raw.includes('masterKey'));
    assert.ok(!raw.includes('allowInsecure'));
    assert.ok(!raw.includes('allow_insecure'));
    assert.ok(!raw.includes('allowUnsafe'));
    assert.ok(!raw.includes('allow_unsafe'));
  });

  test('热更新 settings.publicUrl 后 /admin/runtime 与 joinUri 立即反映（含 PUBLIC_HTTP_PLAINTEXT）', async () => {
    const updated = await handle.store.updateExtendedSettings({ publicUrl: 'http://203.0.113.10:19393' });
    assert.equal(updated.publicUrl, 'http://203.0.113.10:19393');

    const res = await api(handle.base, 'GET', '/api/v1/admin/runtime', { cookie: adminCookie });
    assert.equal(res.status, 200);
    assert.equal(res.json.data.publicUrlEffective, 'http://203.0.113.10:19393');
    assert.equal(res.json.data.publicUrlSource, 'settings');
    assert.ok(res.json.data.securityWarnings.includes('PUBLIC_HTTP_PLAINTEXT'));
    assert.ok(res.json.data.securityWarnings.includes('UDP_ALT_DISABLED'));

    const net = await api(handle.base, 'POST', '/api/v1/networks', {
      cookie: tenantCookie,
      body: { name: 'hot-net', inviteMaxUses: 10 },
    });
    assert.equal(net.status, 200);
    assert.ok(net.json.data.joinUri.startsWith('zr-net://203.0.113.10:19393/'));
    assert.ok(net.json.data.joinUri.includes('?tls=0#'));

    await handle.store.updateExtendedSettings({ publicUrl: null });
    const restored = await api(handle.base, 'GET', '/api/v1/admin/runtime', { cookie: adminCookie });
    assert.equal(restored.json.data.publicUrlSource, 'env');
    assert.equal(restored.json.data.publicUrlEffective, 'https://gw-env.example.com');
    assert.ok(!restored.json.data.securityWarnings.includes('PUBLIC_HTTP_PLAINTEXT'));
  });
});

describe('GC-6a POST /admin/settings/smtp-test：真实发信 / 未配置 / 失败脱敏', () => {
  const SMTP_PASSWORD = 'smtp-super-secret-9';
  const SMTP_DRAFT_BASE = { security: 'none', username: 'mailer', fromAddress: 'gateway@test.local' };
  const handle = {};
  let mock;
  let adminCookie;

  before(async () => {
    mock = await startMockSmtp({ username: 'mailer', password: SMTP_PASSWORD });
    Object.assign(handle, await startServer());
    await seedUsers(handle.store);
    adminCookie = await login(handle.base, ADMIN_EMAIL, ADMIN_PASSWORD);
  });

  after(async () => {
    await new Promise((resolve) => {
      mock.server.closeIdleConnections?.();
      mock.server.close(resolve);
      mock.server.closeAllConnections?.();
    });
    await stopServer(handle);
  });

  test('未配置 SMTP（无保存配置且无草稿）→ 400 SMTP_NOT_CONFIGURED', async () => {
    const res = await api(handle.base, 'POST', '/api/v1/admin/settings/smtp-test', {
      cookie: adminCookie,
      body: { toEmail: 'boss@example.com' },
    });
    assert.equal(res.status, 400);
    assertEnvelopeError(res.json, 'SMTP_NOT_CONFIGURED');
  });

  test('草稿缺 password → 从库中已保存配置回填并真实投递成功（200 { sent: true }）', async () => {
    await handle.store.updateExtendedSettings({
      smtpConfigEnc: encodeSmtpConfig(
        { host: '127.0.0.1', port: mock.port, ...SMTP_DRAFT_BASE, password: SMTP_PASSWORD },
        MASTER_KEY,
      ),
    });
    const res = await api(handle.base, 'POST', '/api/v1/admin/settings/smtp-test', {
      cookie: adminCookie,
      body: {
        toEmail: 'boss@example.com',
        smtp: { host: '127.0.0.1', port: mock.port, ...SMTP_DRAFT_BASE },
      },
    });
    assert.equal(res.status, 200);
    assert.deepEqual(res.json.data, { sent: true });
    assert.ok(
      mock.state.commands.some((c) => c.startsWith('AUTH PLAIN')),
      'expected AUTH PLAIN after password backfill',
    );
    assert.ok(
      mock.state.commands.some((c) => c.startsWith('RCPT TO:<boss@example.com>')),
      `expected RCPT TO in ${JSON.stringify(mock.state.commands)}`,
    );
    assert.ok(mock.state.dataPayload.includes('这是一封测试邮件。'));
    assert.ok(mock.state.commands.some((c) => c === 'QUIT'));
    assert.ok(!JSON.stringify(res.json).includes(SMTP_PASSWORD));
  });

  test('连接失败 → 502 SMTP_SEND_FAILED，错误响应不含密码', async (t) => {
    // 监听并在连接建立后立即销毁 → 会话必在应答前失败（不关闭端口再复用，避免 TOCTOU）
    const reset = net.createServer((sock) => {
      sock.on('error', () => {});
      sock.destroy();
    });
    await new Promise((resolve) => reset.listen(0, '127.0.0.1', resolve));
    t.after(() => new Promise((resolve) => reset.close(resolve)));
    const resetPort = reset.address().port;

    const res = await api(handle.base, 'POST', '/api/v1/admin/settings/smtp-test', {
      cookie: adminCookie,
      body: {
        toEmail: 'boss@example.com',
        smtp: { host: '127.0.0.1', port: resetPort, ...SMTP_DRAFT_BASE, password: SMTP_PASSWORD },
      },
    });
    assert.equal(res.status, 502);
    assertEnvelopeError(res.json, 'SMTP_SEND_FAILED');
    assert.ok(!JSON.stringify(res.json).includes(SMTP_PASSWORD));
  });

  test('非法 toEmail → 400 INVALID_REQUEST；`to` 别名与 `toEmail` 等价', async () => {
    const bad = await api(handle.base, 'POST', '/api/v1/admin/settings/smtp-test', {
      cookie: adminCookie,
      body: { toEmail: 'not-an-email', smtp: { host: '127.0.0.1', port: mock.port, ...SMTP_DRAFT_BASE } },
    });
    assert.equal(bad.status, 400);
    assertEnvelopeError(bad.json, 'INVALID_REQUEST');

    const ok = await api(handle.base, 'POST', '/api/v1/admin/settings/smtp-test', {
      cookie: adminCookie,
      body: { to: 'alias@example.com' },
    });
    assert.equal(ok.status, 200);
    assert.deepEqual(ok.json.data, { sent: true });
  });
});

describe('GC-6a Admin API Key 与 Bearer 双轨鉴权', () => {
  const handle = {};
  let adminCookie;
  let tenantCookie;
  let adminId;
  let tenantId;
  let apiKey;

  before(async () => {
    Object.assign(handle, await startServer());
    ({ adminId, tenantId } = await seedUsers(handle.store));
    adminCookie = await login(handle.base, ADMIN_EMAIL, ADMIN_PASSWORD);
    tenantCookie = await login(handle.base, TENANT_EMAIL, TENANT_PASSWORD);
  });

  after(async () => stopServer(handle));

  test('POST /admin/settings/api-key：明文仅本次返回（zr_adm_ + 48 hex），库中只存哈希与前缀', async () => {
    const res = await api(handle.base, 'POST', '/api/v1/admin/settings/api-key', { cookie: adminCookie });
    assert.equal(res.status, 200);
    apiKey = res.json.data.apiKey;
    assert.match(apiKey, /^zr_adm_[0-9a-f]{48}$/);
    assert.equal(res.json.data.prefix, apiKey.slice(0, 14));
    assert.ok(res.json.data.createdAt.length > 0);
    const ext = await handle.store.getExtendedSettings();
    assert.equal(ext.adminApiKeyHash, hashToken(apiKey));
    assert.equal(ext.adminApiKeyPrefix, apiKey.slice(0, 14));
    assert.equal(ext.adminApiKeyCreatedAt, res.json.data.createdAt);
  });

  test('跨站写 + 无 Cookie 的 Bearer 调 PATCH /admin/users/:id：CSRF 豁免，改组设到期日成功', async () => {
    const group = await api(handle.base, 'POST', '/api/v1/admin/groups', {
      headers: { authorization: `Bearer ${apiKey}` },
      origin: 'http://evil.example',
      body: { code: 'pro', name: 'Pro 组', maxNetworks: 5, maxPeersPerNetwork: 16, relayRateKbps: 8192 },
    });
    assert.equal(group.status, 200, `create group failed: ${JSON.stringify(group.json)}`);
    const groupId = group.json.data.id;

    const futureExpiresAt = new Date(Date.now() + 365 * 86_400_000).toISOString();
    const res = await api(handle.base, 'PATCH', `/api/v1/admin/users/${tenantId}`, {
      headers: { authorization: `Bearer ${apiKey}`, 'sec-fetch-site': 'cross-site' },
      origin: 'http://evil.example',
      body: { groupId, groupExpiresAt: futureExpiresAt },
    });
    assert.equal(res.status, 200);
    assert.equal(res.json.data.groupId, groupId);
    assert.equal(res.json.data.effectiveGroupId, groupId);
    assert.equal(res.json.data.groupExpiresAt, futureExpiresAt);
    assert.equal(res.json.data.maxNetworks, 5);
    assert.ok(handle.hooks.quotaChanged.includes(tenantId));
  });

  test('Bearer 优先于 Cookie：有效 Bearer + 普通用户 Cookie → 放行（绝不回退 Cookie 判定角色）', async () => {
    const res = await api(handle.base, 'GET', '/api/v1/admin/users', {
      headers: { authorization: `Bearer ${apiKey}` },
      cookie: tenantCookie,
    });
    assert.equal(res.status, 200);
    assert.ok(Array.isArray(res.json.data));
  });

  test('无效 Bearer → 401 INVALID_API_KEY；普通用户 Cookie 访问 /admin/* → 403 FORBIDDEN', async () => {
    const bad = await api(handle.base, 'GET', '/api/v1/admin/users', {
      headers: { authorization: `Bearer zr_adm_${'0'.repeat(48)}` },
      cookie: adminCookie,
    });
    assert.equal(bad.status, 401);
    assertEnvelopeError(bad.json, 'INVALID_API_KEY');

    const forbidden = await api(handle.base, 'GET', '/api/v1/admin/users', { cookie: tenantCookie });
    assert.equal(forbidden.status, 403);
    assertEnvelopeError(forbidden.json, 'FORBIDDEN');

    const anonymous = await api(handle.base, 'GET', '/api/v1/admin/runtime');
    assert.equal(anonymous.status, 401);
    assertEnvelopeError(anonymous.json, 'UNAUTHENTICATED');
  });

  test('Bearer 身份豁免自我保护：PATCH/DELETE 唯一活跃管理员 → 400 CANNOT_REMOVE_LAST_ADMIN', async () => {
    const demote = await api(handle.base, 'PATCH', `/api/v1/admin/users/${adminId}`, {
      headers: { authorization: `Bearer ${apiKey}` },
      body: { role: 'user' },
    });
    assert.equal(demote.status, 400);
    assertEnvelopeError(demote.json, 'CANNOT_REMOVE_LAST_ADMIN');

    const del = await api(handle.base, 'DELETE', `/api/v1/admin/users/${adminId}`, {
      headers: { authorization: `Bearer ${apiKey}` },
    });
    assert.equal(del.status, 400);
    assertEnvelopeError(del.json, 'CANNOT_REMOVE_LAST_ADMIN');
    assert.ok(await handle.store.findUserById(adminId));
  });

  test('DELETE /admin/settings/api-key 吊销后，同一 Bearer 立即 401', async () => {
    const rev = await api(handle.base, 'DELETE', '/api/v1/admin/settings/api-key', { cookie: adminCookie });
    assert.equal(rev.status, 200);
    assert.deepEqual(rev.json.data, { revoked: true });
    const ext = await handle.store.getExtendedSettings();
    assert.equal(ext.adminApiKeyHash, null);
    assert.equal(ext.adminApiKeyPrefix, null);
    assert.equal(ext.adminApiKeyCreatedAt, null);

    const after = await api(handle.base, 'GET', '/api/v1/admin/users', {
      headers: { authorization: `Bearer ${apiKey}` },
    });
    assert.equal(after.status, 401);
    assertEnvelopeError(after.json, 'INVALID_API_KEY');
    apiKey = null;
  });
});

describe('GC-6a 用户组管理 /admin/groups CRUD', () => {
  const handle = {};
  let adminCookie;
  let tenantCookie;
  let adminId;
  let tenantId;
  let groupId;
  let spareGroupId;

  before(async () => {
    Object.assign(handle, await startServer());
    ({ adminId, tenantId } = await seedUsers(handle.store));
    adminCookie = await login(handle.base, ADMIN_EMAIL, ADMIN_PASSWORD);
    tenantCookie = await login(handle.base, TENANT_EMAIL, TENANT_PASSWORD);
  });

  after(async () => stopServer(handle));

  test('GET 初始列表：默认组 grp_default 携带 userCount', async () => {
    const res = await api(handle.base, 'GET', '/api/v1/admin/groups', { cookie: adminCookie });
    assert.equal(res.status, 200);
    assert.equal(res.json.data.length, 1);
    const def = res.json.data[0];
    assert.equal(def.id, 'grp_default');
    assert.equal(def.code, 'default');
    assert.equal(def.isDefault, true);
    assert.equal(def.userCount, 2);
    groupId = def.id;
  });

  test('POST 校验：缺字段 / 非法 code → 400 INVALID_REQUEST；重复 code → 409 DUPLICATE_GROUP_CODE', async () => {
    const missing = await api(handle.base, 'POST', '/api/v1/admin/groups', {
      cookie: adminCookie,
      body: { code: 'x1', name: 'X' },
    });
    assert.equal(missing.status, 400);
    assertEnvelopeError(missing.json, 'INVALID_REQUEST');

    const badCode = await api(handle.base, 'POST', '/api/v1/admin/groups', {
      cookie: adminCookie,
      body: { code: 'Bad Code!', name: 'X', maxNetworks: 1, maxPeersPerNetwork: 2, relayRateKbps: 64 },
    });
    assert.equal(badCode.status, 400);
    assertEnvelopeError(badCode.json, 'INVALID_REQUEST');

    const dup = await api(handle.base, 'POST', '/api/v1/admin/groups', {
      cookie: adminCookie,
      body: { code: 'default', name: '冒牌默认组', maxNetworks: 1, maxPeersPerNetwork: 2, relayRateKbps: 64 },
    });
    assert.equal(dup.status, 409);
    assertEnvelopeError(dup.json, 'DUPLICATE_GROUP_CODE');

    const outOfRange = await api(handle.base, 'POST', '/api/v1/admin/groups', {
      cookie: adminCookie,
      body: { code: 'huge', name: 'Huge', maxNetworks: 101, maxPeersPerNetwork: 2, relayRateKbps: 64 },
    });
    assert.equal(outOfRange.status, 400);
    assertEnvelopeError(outOfRange.json, 'INVALID_REQUEST');
  });

  test('POST isDefault: true 切换默认组 → 列表互斥 + settings/quota 全局钩子', async () => {
    const settingsChangedBefore = handle.hooks.settingsChanged.length;
    const res = await api(handle.base, 'POST', '/api/v1/admin/groups', {
      cookie: adminCookie,
      body: {
        code: 'premium',
        name: 'Premium 组',
        description: '高配额组',
        isDefault: true,
        maxNetworks: 10,
        maxPeersPerNetwork: 32,
        relayRateKbps: 65536,
        monthlyRelayQuotaBytes: 10 * 1024 ** 3,
      },
    });
    assert.equal(res.status, 200);
    assert.equal(res.json.data.isDefault, true);
    assert.equal(res.json.data.userCount, 0);
    spareGroupId = res.json.data.id;

    const list = await api(handle.base, 'GET', '/api/v1/admin/groups', { cookie: adminCookie });
    const def = list.json.data.find((g) => g.id === 'grp_default');
    const premium = list.json.data.find((g) => g.id === spareGroupId);
    assert.equal(def.isDefault, false);
    assert.equal(premium.isDefault, true);

    assert.ok(handle.hooks.settingsChanged.length > settingsChangedBefore);
    assert.ok(handle.hooks.quotaChanged.includes(null));
    const settings = await handle.store.getSettings();
    assert.equal(settings.maxNetworksPerUser, 10);
    assert.equal(settings.relayRateKbps, 65536);
  });

  test('PATCH /admin/groups/:id：空体 400、默认组不可撤销、改默认组配额同步 settings + 钩子', async () => {
    const empty = await api(handle.base, 'PATCH', `/api/v1/admin/groups/${spareGroupId}`, {
      cookie: adminCookie,
      body: {},
    });
    assert.equal(empty.status, 400);
    assertEnvelopeError(empty.json, 'INVALID_REQUEST');

    const unset = await api(handle.base, 'PATCH', `/api/v1/admin/groups/${spareGroupId}`, {
      cookie: adminCookie,
      body: { isDefault: false },
    });
    assert.equal(unset.status, 400);
    assertEnvelopeError(unset.json, 'CANNOT_UNSET_DEFAULT_GROUP');

    const unknown = await api(handle.base, 'PATCH', '/api/v1/admin/groups/grp_nope', {
      cookie: adminCookie,
      body: { name: 'X' },
    });
    assert.equal(unknown.status, 404);
    assertEnvelopeError(unknown.json, 'GROUP_NOT_FOUND');

    const settingsChangedBefore = handle.hooks.settingsChanged.length;
    const patched = await api(handle.base, 'PATCH', `/api/v1/admin/groups/${spareGroupId}`, {
      cookie: adminCookie,
      body: { name: 'Premium 组 v2', relayRateKbps: 131072 },
    });
    assert.equal(patched.status, 200);
    assert.equal(patched.json.data.name, 'Premium 组 v2');
    assert.equal(patched.json.data.relayRateKbps, 131072);
    assert.ok(handle.hooks.settingsChanged.length > settingsChangedBefore);
    assert.ok(handle.hooks.quotaChanged.includes(null));
    const settings = await handle.store.getSettings();
    assert.equal(settings.relayRateKbps, 131072);
  });

  test('GC-fix-batch1 R3：修改非默认组配额 → onQuotaChanged 触发且不误触 onSettingsChanged', async () => {
    const grp = await api(handle.base, 'POST', '/api/v1/admin/groups', {
      cookie: adminCookie,
      body: { code: 'nondef', name: 'NonDefault', maxNetworks: 2, maxPeersPerNetwork: 4, relayRateKbps: 64 },
    });
    assert.equal(grp.status, 200);
    const gid = grp.json.data.id;
    assert.equal(grp.json.data.isDefault, false);
    const settingsBefore = handle.hooks.settingsChanged.length;
    const quotaBefore = handle.hooks.quotaChanged.length;
    const patched = await api(handle.base, 'PATCH', `/api/v1/admin/groups/${gid}`, {
      cookie: adminCookie,
      body: { maxPeersPerNetwork: 6, relayRateKbps: 128 },
    });
    assert.equal(patched.status, 200);
    assert.equal(patched.json.data.maxPeersPerNetwork, 6);
    assert.equal(handle.hooks.quotaChanged.length, quotaBefore + 1, '非默认组配额变更必须触发 onQuotaChanged');
    assert.ok(handle.hooks.quotaChanged.slice(quotaBefore).includes(null), '全量失效通知');
    assert.equal(handle.hooks.settingsChanged.length, settingsBefore, '非默认组变更不得触发 onSettingsChanged');
    const quotaBeforeRename = handle.hooks.quotaChanged.length;
    const renamed = await api(handle.base, 'PATCH', `/api/v1/admin/groups/${gid}`, {
      cookie: adminCookie,
      body: { name: 'NonDefault v2' },
    });
    assert.equal(renamed.status, 200);
    assert.equal(handle.hooks.quotaChanged.length, quotaBeforeRename, '名称变更不属于配额变更');
  });

  test('DELETE 保护：默认组 400（检查优先于引用）/ 非默认有引用 409 / 空组成功', async () => {
    const defDel = await api(handle.base, 'DELETE', `/api/v1/admin/groups/${spareGroupId}`, { cookie: adminCookie });
    assert.equal(defDel.status, 400);
    assertEnvelopeError(defDel.json, 'CANNOT_DELETE_DEFAULT_GROUP');

    const inUse = await api(handle.base, 'DELETE', '/api/v1/admin/groups/grp_default', { cookie: adminCookie });
    assert.equal(inUse.status, 409);
    assertEnvelopeError(inUse.json, 'GROUP_IN_USE');

    const emptyGroup = await api(handle.base, 'POST', '/api/v1/admin/groups', {
      cookie: adminCookie,
      body: { code: 'temp', name: '临时组', maxNetworks: 1, maxPeersPerNetwork: 2, relayRateKbps: 64 },
    });
    assert.equal(emptyGroup.status, 200);
    const del = await api(handle.base, 'DELETE', `/api/v1/admin/groups/${emptyGroup.json.data.id}`, {
      cookie: adminCookie,
    });
    assert.equal(del.status, 200);
    assert.deepEqual(del.json.data, { deleted: true });
    const list = await api(handle.base, 'GET', '/api/v1/admin/groups', { cookie: adminCookie });
    assert.ok(!list.json.data.some((g) => g.code === 'temp'));
  });
});

describe('GC-6a 用户管理 /admin/users CRUD 与密码重置', () => {
  const handle = {};
  let adminCookie;
  let adminId;
  let tenantId;
  let autoUserId;
  let autoPassword;

  before(async () => {
    Object.assign(handle, await startServer());
    const seeded = await seedUsers(handle.store);
    adminId = seeded.adminId;
    tenantId = seeded.tenantId;
    adminCookie = await login(handle.base, ADMIN_EMAIL, ADMIN_PASSWORD);
  });

  after(async () => stopServer(handle));

  test('POST 无密码创建 → 仅本次返回 generatedPassword，且可立即登录', async () => {
    const res = await api(handle.base, 'POST', '/api/v1/admin/users', {
      cookie: adminCookie,
      body: { email: 'auto@local' },
    });
    assert.equal(res.status, 200);
    autoUserId = res.json.data.id;
    autoPassword = res.json.data.generatedPassword;
    assert.match(autoPassword, /^[a-hj-km-np-z2-9]{16}$/i);
    assert.equal(res.json.data.email, 'auto@local');
    assert.equal(res.json.data.groupId, 'grp_default');
    assert.equal(res.json.data.effectiveGroupId, 'grp_default');
    const loginRes = await api(handle.base, 'POST', '/api/v1/auth/login', {
      body: { email: 'auto@local', password: autoPassword },
    });
    assert.equal(loginRes.status, 200);
  });

  test('POST 显式密码 + groupCode 解析 + emailVerified；重复邮箱 409、未知组 404', async () => {
    await api(handle.base, 'POST', '/api/v1/admin/groups', {
      cookie: adminCookie,
      body: { code: 'staff', name: 'Staff', maxNetworks: 4, maxPeersPerNetwork: 8, relayRateKbps: 4096 },
    });
    const res = await api(handle.base, 'POST', '/api/v1/admin/users', {
      cookie: adminCookie,
      body: { email: 'coded@local', password: 'plain-pass-123', groupCode: 'staff', emailVerified: true },
    });
    assert.equal(res.status, 200);
    assert.equal(res.json.data.generatedPassword, undefined);
    assert.equal(res.json.data.groupCode, 'staff');
    assert.equal(res.json.data.emailVerifiedAt !== null, true);

    const dup = await api(handle.base, 'POST', '/api/v1/admin/users', {
      cookie: adminCookie,
      body: { email: 'coded@local', password: 'another-pass-1' },
    });
    assert.equal(dup.status, 409);
    assertEnvelopeError(dup.json, 'EMAIL_TAKEN');

    const unknownGroup = await api(handle.base, 'POST', '/api/v1/admin/users', {
      cookie: adminCookie,
      body: { email: 'ghost@local', password: 'another-pass-1', groupCode: 'nope' },
    });
    assert.equal(unknownGroup.status, 404);
    assertEnvelopeError(unknownGroup.json, 'GROUP_NOT_FOUND');

    const shortPass = await api(handle.base, 'POST', '/api/v1/admin/users', {
      cookie: adminCookie,
      body: { email: 'short@local', password: 'short' },
    });
    assert.equal(shortPass.status, 400);
    assertEnvelopeError(shortPass.json, 'WEAK_PASSWORD');
  });

  test('PATCH 部分更新：空体 400、未知用户 404、非法到期时间 400、groupId null 复位默认组', async () => {
    const empty = await api(handle.base, 'PATCH', `/api/v1/admin/users/${tenantId}`, {
      cookie: adminCookie,
      body: {},
    });
    assert.equal(empty.status, 400);
    assertEnvelopeError(empty.json, 'INVALID_REQUEST');

    const unknown = await api(handle.base, 'PATCH', '/api/v1/admin/users/ffffffffffffffff', {
      cookie: adminCookie,
      body: { active: true },
    });
    assert.equal(unknown.status, 404);

    const badExpiry = await api(handle.base, 'PATCH', `/api/v1/admin/users/${tenantId}`, {
      cookie: adminCookie,
      body: { groupExpiresAt: 'not-a-date' },
    });
    assert.equal(badExpiry.status, 400);
    assertEnvelopeError(badExpiry.json, 'INVALID_REQUEST');

    const reset = await api(handle.base, 'PATCH', `/api/v1/admin/users/${tenantId}`, {
      cookie: adminCookie,
      body: { groupId: null, groupExpiresAt: null },
    });
    assert.equal(reset.status, 200);
    assert.equal(reset.json.data.groupId, 'grp_default');
    assert.equal(reset.json.data.groupCode, 'default');
    assert.equal(reset.json.data.groupExpiresAt, null);
  });

  test('GC-fix-batch1 R3：切换默认组后 groupId/groupCode null 绑定新默认组（而非 grp_default）', async () => {
    const grp = await api(handle.base, 'POST', '/api/v1/admin/groups', {
      cookie: adminCookie,
      body: { code: 'newdef', name: 'New Default', isDefault: true, maxNetworks: 5, maxPeersPerNetwork: 5, relayRateKbps: 64 },
    });
    assert.equal(grp.status, 200);
    const newDefId = grp.json.data.id;
    assert.notEqual(newDefId, 'grp_default');

    const byId = await api(handle.base, 'PATCH', `/api/v1/admin/users/${tenantId}`, {
      cookie: adminCookie,
      body: { groupId: null },
    });
    assert.equal(byId.status, 200);
    assert.equal(byId.json.data.groupId, newDefId);
    const byCode = await api(handle.base, 'PATCH', `/api/v1/admin/users/${tenantId}`, {
      cookie: adminCookie,
      body: { groupCode: null },
    });
    assert.equal(byCode.status, 200);
    assert.equal(byCode.json.data.groupId, newDefId);
    const created = await api(handle.base, 'POST', '/api/v1/admin/users', {
      cookie: adminCookie,
      body: { email: 'nulldef@local', password: 'Copper!River-742', groupId: null },
    });
    assert.equal(created.status, 200);
    assert.equal(created.json.data.groupId, newDefId);

    const restore = await api(handle.base, 'PATCH', '/api/v1/admin/groups/grp_default', {
      cookie: adminCookie,
      body: { isDefault: true },
    });
    assert.equal(restore.status, 200);
  });

  test('自我保护：CANNOT_DISABLE_SELF / CANNOT_DEMOTE_SELF / CANNOT_DELETE_SELF', async () => {
    const disable = await api(handle.base, 'PATCH', `/api/v1/admin/users/${adminId}`, {
      cookie: adminCookie,
      body: { active: false },
    });
    assert.equal(disable.status, 400);
    assertEnvelopeError(disable.json, 'CANNOT_DISABLE_SELF');

    const demote = await api(handle.base, 'PATCH', `/api/v1/admin/users/${adminId}`, {
      cookie: adminCookie,
      body: { role: 'user' },
    });
    assert.equal(demote.status, 400);
    assertEnvelopeError(demote.json, 'CANNOT_DEMOTE_SELF');

    const del = await api(handle.base, 'DELETE', `/api/v1/admin/users/${adminId}`, { cookie: adminCookie });
    assert.equal(del.status, 400);
    assertEnvelopeError(del.json, 'CANNOT_DELETE_SELF');
  });

  test('reset-password：自动生成（旧会话全部失效）与显式新密码两条路', async () => {
    const oldCookie = await login(handle.base, 'auto@local', autoPassword);
    const auto = await api(handle.base, 'POST', `/api/v1/admin/users/${autoUserId}/reset-password`, {
      cookie: adminCookie,
      body: {},
    });
    assert.equal(auto.status, 200);
    assert.equal(auto.json.data.reset, true);
    assert.ok(typeof auto.json.data.generatedPassword === 'string' && auto.json.data.generatedPassword.length === 16);

    const stale = await api(handle.base, 'GET', '/api/v1/networks', { cookie: oldCookie });
    assert.equal(stale.status, 401);
    const relogin = await api(handle.base, 'POST', '/api/v1/auth/login', {
      body: { email: 'auto@local', password: auto.json.data.generatedPassword },
    });
    assert.equal(relogin.status, 200);

    const explicit = await api(handle.base, 'POST', `/api/v1/admin/users/${autoUserId}/reset-password`, {
      cookie: adminCookie,
      body: { newPassword: 'brand-new-pass-1' },
    });
    assert.equal(explicit.status, 200);
    assert.deepEqual(explicit.json.data, { reset: true });
    const withNew = await api(handle.base, 'POST', '/api/v1/auth/login', {
      body: { email: 'auto@local', password: 'brand-new-pass-1' },
    });
    assert.equal(withNew.status, 200);

    const tooShort = await api(handle.base, 'POST', `/api/v1/admin/users/${autoUserId}/reset-password`, {
      cookie: adminCookie,
      body: { newPassword: 'short' },
    });
    assert.equal(tooShort.status, 400);
    assertEnvelopeError(tooShort.json, 'WEAK_PASSWORD');

    const unknown = await api(handle.base, 'POST', '/api/v1/admin/users/ffffffffffffffff/reset-password', {
      cookie: adminCookie,
      body: { newPassword: 'brand-new-pass-1' },
    });
    assert.equal(unknown.status, 404);
  });

  test('DELETE 用户：级联删除 + onUserDeleted/onUserDisabled 钩子 + 账号消失', async () => {
    const del = await api(handle.base, 'DELETE', `/api/v1/admin/users/${autoUserId}`, { cookie: adminCookie });
    assert.equal(del.status, 200);
    assert.deepEqual(del.json.data, { deleted: true });
    assert.ok(handle.hooks.userDeleted.includes(autoUserId));
    assert.ok(handle.hooks.userDisabled.includes(autoUserId));
    assert.equal(await handle.store.findUserById(autoUserId), null);
    const loginRes = await api(handle.base, 'POST', '/api/v1/auth/login', {
      body: { email: 'auto@local', password: 'brand-new-pass-1' },
    });
    assert.equal(loginRes.status, 401);
    assertEnvelopeError(loginRes.json, 'INVALID_CREDENTIALS');

    const unknown = await api(handle.base, 'DELETE', '/api/v1/admin/users/ffffffffffffffff', {
      cookie: adminCookie,
    });
    assert.equal(unknown.status, 404);
  });
});

describe('GC-3 & GC-fix-batch1 R1：建网与 approve 遵守用户组每网设备上限（含祖父缩容）', () => {
  test('建网省略 maxPeers 取组上限、超组 400 PEER_LIMIT_EXCEEDED_BY_GROUP、祖父缩容合法且 approve 按 min(net, group) 拦截', async () => {
    const h = await startServer({ seed: seedSettings({ defaultMaxPeers: 8 }) });
    try {
      const { tenantId, adminId } = await seedUsers(h.store);
      const { cookie: tenantCookie } = await seedSession(h.store, { email: TENANT_EMAIL, role: 'user' });
      const { cookie: adminCookie } = await seedSession(h.store, { email: ADMIN_EMAIL, role: 'admin' });

      const omitted = await api(h.base, 'POST', '/api/v1/networks', {
        cookie: tenantCookie,
        body: { name: 'grouped-net', admissionMode: 'key' },
      });
      assert.equal(omitted.status, 200);
      assert.equal(omitted.json.data.maxPeers, 8);

      const over = await api(h.base, 'POST', '/api/v1/networks', {
        cookie: tenantCookie,
        body: { name: 'over-group', admissionMode: 'key', maxPeers: 9 },
      });
      assert.equal(over.status, 400);
      assertEnvelopeError(over.json, 'PEER_LIMIT_EXCEEDED_BY_GROUP');

      const adminTop = await api(h.base, 'POST', '/api/v1/networks', {
        cookie: adminCookie,
        body: { name: 'admin-net-top', admissionMode: 'key', maxPeers: 64 },
      });
      assert.equal(adminTop.status, 200);
      assert.equal(adminTop.json.data.maxPeers, 64);

      const tiny = await h.store.createUserGroup({
        code: 'r1tiny', name: 'Tiny', maxNetworks: 4, maxPeersPerNetwork: 2, relayRateKbps: 2048,
      });
      await h.store.updateUserByAdmin(tenantId, { groupId: tiny.id });
      const net = await h.store.createNetwork({
        ownerId: tenantId, name: 'r1-net', admissionMode: 'both', joinKeyEnc: encryptSecret('r1-join-key', MASTER_KEY), maxPeers: 4,
      });
      const raise = await api(h.base, 'PATCH', `/api/v1/networks/${net.id}`, {
        cookie: tenantCookie,
        body: { maxPeers: 5 },
      });
      assert.equal(raise.status, 400);
      assertEnvelopeError(raise.json, 'PEER_LIMIT_EXCEEDED_BY_GROUP');

      const shrink = await api(h.base, 'PATCH', `/api/v1/networks/${net.id}`, {
        cookie: tenantCookie,
        body: { maxPeers: 3 },
      });
      assert.equal(shrink.status, 200);
      assert.equal(shrink.json.data.maxPeers, 3);

      await seedMember(h.store, net.id, 'd1aaaaaa', 'authorized');
      await seedMember(h.store, net.id, 'd2aaaaaa', 'authorized');
      await seedMember(h.store, net.id, 'd3aaaaaa', 'pending');
      const res = await api(h.base, 'POST', `/api/v1/networks/${net.id}/members/d3aaaaaa/approve`, {
        cookie: tenantCookie,
        body: {},
      });
      assert.equal(res.status, 409);
      assertEnvelopeError(res.json, 'LIMIT_REACHED');
      const still = (await h.store.listMembers(net.id)).find((m) => m.nodeId === 'd3aaaaaa');
      assert.equal(still.status, 'pending', '被拒的 approve 不得改变成员状态');

      const adminNet = await h.store.createNetwork({
        ownerId: adminId, name: 'r1-admin-net', admissionMode: 'both', joinKeyEnc: 'enc', maxPeers: 2,
      });
      await seedMember(h.store, adminNet.id, 'd4aaaaaa', 'authorized');
      await seedMember(h.store, adminNet.id, 'd5aaaaaa', 'pending');
      const ok = await api(h.base, 'POST', `/api/v1/networks/${adminNet.id}/members/d5aaaaaa/approve`, {
        cookie: adminCookie,
        body: {},
      });
      assert.equal(ok.status, 200);
      assert.equal(ok.json.data.member.status, 'authorized');
    } finally {
      await stopServer(h);
    }
  });
});

describe('GC-fix-batch1 R3：/admin/runtime 在未注入 runtimeMeta 时安全', () => {
  test('meta 缺省 → 200 保守值（端口 0、sqlite/file、request 推断入口），不抛异常', async () => {
    const h = await startServer();
    try {
      await seedUsers(h.store);
      const adminCookie = await login(h.base, ADMIN_EMAIL, ADMIN_PASSWORD);
      const res = await api(h.base, 'GET', '/api/v1/admin/runtime', { cookie: adminCookie });
      assert.equal(res.status, 200);
      const data = res.json.data;
      assert.equal(data.listenPort, 0);
      assert.equal(data.udpPort, 0);
      assert.equal(data.udpAltPort, 0);
      assert.equal(data.storageDriver, 'sqlite');
      assert.equal(data.secretSource, 'file');
      assert.equal(data.publicUrlSource, 'request');
      assert.ok(data.securityWarnings.includes('UDP_ALT_DISABLED'), '辅助口未确认启用时的保守告警');
    } finally {
      await stopServer(h);
    }
  });
});

describe('GC-6b GET/PATCH /admin/settings：扩展设置、SMTP 保存与热更新', () => {
  const SMTP_PASSWORD = 'gc6b-smtp-secret';
  const SMTP_DRAFT = {
    host: '127.0.0.1',
    port: 25,
    security: 'none',
    username: 'mailer',
    fromAddress: 'gateway@test.local',
    fromName: 'GC-6b 网关',
  };
  const handle = {};
  let adminCookie;
  let tenantCookie;

  before(async () => {
    Object.assign(handle, await startServer({ seed: seedSettings() }));
    await seedUsers(handle.store);
    adminCookie = await login(handle.base, ADMIN_EMAIL, ADMIN_PASSWORD);
    tenantCookie = await login(handle.base, TENANT_EMAIL, TENANT_PASSWORD);
  });

  after(async () => stopServer(handle));

  async function getSettings() {
    const res = await api(handle.base, 'GET', '/api/v1/admin/settings', { cookie: adminCookie });
    assert.equal(res.status, 200, JSON.stringify(res.json));
    return res.json.data;
  }

  test('PATCH 写入 smtp + publicUrl 落盘；GET 回读 hasPassword: true 且密码明文/密文永不出现', async () => {
    const patch = await api(handle.base, 'PATCH', '/api/v1/admin/settings', {
      cookie: adminCookie,
      body: { publicUrl: 'https://gc6b.example.com/', smtp: { ...SMTP_DRAFT, password: SMTP_PASSWORD } },
    });
    assert.equal(patch.status, 200, JSON.stringify(patch.json));
    assert.equal(patch.json.data.publicUrl, 'https://gc6b.example.com');
    assert.equal(patch.json.data.smtp.configured, true);
    assert.equal(patch.json.data.smtp.host, '127.0.0.1');
    assert.equal(patch.json.data.smtp.hasPassword, true);
    assert.ok(!JSON.stringify(patch.json).includes(SMTP_PASSWORD), '响应不得回显密码明文');

    const view = await getSettings();
    assert.equal(view.publicUrl, 'https://gc6b.example.com');
    assert.equal(view.smtp.hasPassword, true);
    assert.equal(view.smtp.username, 'mailer');
    assert.equal(view.smtp.fromName, 'GC-6b 网关');
    const raw = JSON.stringify(view);
    assert.ok(!raw.includes(SMTP_PASSWORD), 'GET 响应不得回显密码明文');
    const ext = await handle.store.getExtendedSettings();
    assert.ok(ext.smtpConfigEnc !== null && ext.smtpConfigEnc.length > 0, '库中应存加密配置');
    assert.ok(!raw.includes(ext.smtpConfigEnc), 'GET 响应不得回显密文');
    assert.equal(decodeSmtpConfig(ext.smtpConfigEnc, MASTER_KEY).password, SMTP_PASSWORD);
  });

  test('只更新 publicUrl 不传 password：SMTP 密码自动沿用，smtp 其余字段原样保留', async () => {
    const patch = await api(handle.base, 'PATCH', '/api/v1/admin/settings', {
      cookie: adminCookie,
      body: { publicUrl: 'https://gc6b-2.example.com' },
    });
    assert.equal(patch.status, 200);
    assert.equal(patch.json.data.publicUrl, 'https://gc6b-2.example.com');
    assert.equal(patch.json.data.smtp.host, '127.0.0.1');
    assert.equal(patch.json.data.smtp.hasPassword, true);
    const ext = await handle.store.getExtendedSettings();
    assert.equal(decodeSmtpConfig(ext.smtpConfigEnc, MASTER_KEY).password, SMTP_PASSWORD);
  });

  test('别名兼容：secure/user/pass/fromEmail 与 implicit_tls/plain 归一化', async () => {
    const patch = await api(handle.base, 'PATCH', '/api/v1/admin/settings', {
      cookie: adminCookie,
      body: {
        smtp: {
          host: 'smtp.test.local',
          port: 465,
          secure: 'implicit_tls',
          user: 'mailer2',
          pass: 'gc6b-alias-pass',
          fromEmail: 'gw2@test.local',
        },
      },
    });
    assert.equal(patch.status, 200);
    assert.equal(patch.json.data.smtp.security, 'tls');
    assert.equal(patch.json.data.smtp.username, 'mailer2');
    assert.equal(patch.json.data.smtp.fromAddress, 'gw2@test.local');
    assert.equal(patch.json.data.smtp.hasPassword, true);
    const ext = await handle.store.getExtendedSettings();
    const decoded = decodeSmtpConfig(ext.smtpConfigEnc, MASTER_KEY);
    assert.equal(decoded.security, 'tls');
    assert.equal(decoded.password, 'gc6b-alias-pass');

    const plain = await api(handle.base, 'PATCH', '/api/v1/admin/settings', {
      cookie: adminCookie,
      body: { smtp: { ...SMTP_DRAFT, security: 'plain' } },
    });
    assert.equal(plain.status, 200);
    assert.equal(plain.json.data.smtp.security, 'none');
  });

  test('smtp: null 清空配置 → configured false、库中 smtpConfigEnc 为 null', async () => {
    const patch = await api(handle.base, 'PATCH', '/api/v1/admin/settings', {
      cookie: adminCookie,
      body: { smtp: null },
    });
    assert.equal(patch.status, 200);
    assert.equal(patch.json.data.smtp.configured, false);
    assert.equal(patch.json.data.smtp.hasPassword, false);
    assert.equal((await handle.store.getExtendedSettings()).smtpConfigEnc, null);
  });

  test('非法 publicUrl（path/query/hash、javascript:、ftp:、空白与控制字符）→ 400 且不落盘', async () => {
    const before = await getSettings();
    const cases = [
      'https://gw.example.com/console',
      'https://gw.example.com/?a=b',
      'https://gw.example.com/#frag',
      'javascript:alert(1)',
      'ftp://gw.example.com',
      'not a url',
      ' https://gw.example.com',
      'https://gw.example.com\n',
    ];
    for (const publicUrl of cases) {
      const res = await api(handle.base, 'PATCH', '/api/v1/admin/settings', {
        cookie: adminCookie,
        body: { publicUrl },
      });
      assert.equal(res.status, 400, `expected 400 for ${JSON.stringify(publicUrl)}, got ${res.status}`);
      assertEnvelopeError(res.json, 'INVALID_REQUEST');
    }
    assert.deepEqual(await getSettings(), before);
  });

  test('非法 smtp.port / security / 头注入 / sessionTtlDays 越界 → 400', async () => {
    const cases = [
      { smtp: { ...SMTP_DRAFT, port: 0 } },
      { smtp: { ...SMTP_DRAFT, port: 65536 } },
      { smtp: { ...SMTP_DRAFT, port: 25.5 } },
      { smtp: { ...SMTP_DRAFT, security: 'implicit' } },
      { smtp: { ...SMTP_DRAFT, fromAddress: '' } },
      { smtp: { host: '127.0.0.1\nBcc: evil@x', port: 25, security: 'none', fromAddress: 'a@b.c' } },
      { smtp: { host: '127.0.0.1', port: 25, security: 'none', fromAddress: 'a@b.c', password: 'p\0w' } },
      { sessionTtlDays: 0 },
      { sessionTtlDays: 91 },
      { sessionTtlDays: 2.5 },
    ];
    for (const body of cases) {
      const res = await api(handle.base, 'PATCH', '/api/v1/admin/settings', {
        cookie: adminCookie,
        body,
      });
      assert.equal(res.status, 400, `expected 400 for ${JSON.stringify(body)}, got ${res.status}`);
      assertEnvelopeError(res.json, 'INVALID_REQUEST');
    }
  });

  test('未配置 SMTP 直接开 requireEmailVerification → 400 SMTP_NOT_CONFIGURED 且不落盘', async () => {
    const res = await api(handle.base, 'PATCH', '/api/v1/admin/settings', {
      cookie: adminCookie,
      body: { requireEmailVerification: true },
    });
    assert.equal(res.status, 400);
    assertEnvelopeError(res.json, 'SMTP_NOT_CONFIGURED');
    assert.equal((await getSettings()).requireEmailVerification, false);
  });

  test('本次一并提交合法 smtp → requireEmailVerification: true 成功放行', async () => {
    const res = await api(handle.base, 'PATCH', '/api/v1/admin/settings', {
      cookie: adminCookie,
      body: {
        requireEmailVerification: true,
        smtp: { host: '127.0.0.1', port: 587, security: 'starttls', fromAddress: 'gw@test.local' },
      },
    });
    assert.equal(res.status, 200, JSON.stringify(res.json));
    assert.equal(res.json.data.requireEmailVerification, true);
    assert.equal(res.json.data.smtp.configured, true);
    assert.equal(res.json.data.smtp.hasPassword, false);
  });

  test('空体 / 未知字段 → 400 INVALID_REQUEST', async () => {
    const empty = await api(handle.base, 'PATCH', '/api/v1/admin/settings', { cookie: adminCookie, body: {} });
    assert.equal(empty.status, 400);
    assertEnvelopeError(empty.json, 'INVALID_REQUEST');
    const unknown = await api(handle.base, 'PATCH', '/api/v1/admin/settings', {
      cookie: adminCookie,
      body: { nope: 1 },
    });
    assert.equal(unknown.status, 400);
    assertEnvelopeError(unknown.json, 'INVALID_REQUEST');
  });

  test('热更新 publicUrl → 紧接着的 joinUri 与 runtime 的 publicUrlEffective / 告警即时切换', async () => {
    const patch = await api(handle.base, 'PATCH', '/api/v1/admin/settings', {
      cookie: adminCookie,
      body: { publicUrl: 'http://203.0.113.10:19393' },
    });
    assert.equal(patch.status, 200);
    const net = await api(handle.base, 'POST', '/api/v1/networks', {
      cookie: tenantCookie,
      body: { name: 'gc6b-hot-net', inviteMaxUses: 10 },
    });
    assert.equal(net.status, 200);
    assert.ok(net.json.data.joinUri.startsWith('zr-net://203.0.113.10:19393/'), net.json.data.joinUri);
    assert.ok(net.json.data.joinUri.includes('?tls=0#'));
    const runtime = await api(handle.base, 'GET', '/api/v1/admin/runtime', { cookie: adminCookie });
    assert.equal(runtime.json.data.publicUrlEffective, 'http://203.0.113.10:19393');
    assert.equal(runtime.json.data.publicUrlSource, 'settings');
    assert.ok(runtime.json.data.securityWarnings.includes('PUBLIC_HTTP_PLAINTEXT'));

    const patch2 = await api(handle.base, 'PATCH', '/api/v1/admin/settings', {
      cookie: adminCookie,
      body: { publicUrl: 'https://gc6b.example.com' },
    });
    assert.equal(patch2.status, 200);
    const net2 = await api(handle.base, 'POST', '/api/v1/networks', {
      cookie: tenantCookie,
      body: { name: 'gc6b-hot-net-2', inviteMaxUses: 10 },
    });
    assert.equal(net2.status, 200);
    assert.ok(net2.json.data.joinUri.startsWith('zr-net://gc6b.example.com:443/'), net2.json.data.joinUri);
    assert.ok(!net2.json.data.joinUri.includes('?tls='));
    const runtime2 = await api(handle.base, 'GET', '/api/v1/admin/runtime', { cookie: adminCookie });
    assert.equal(runtime2.json.data.publicUrlEffective, 'https://gc6b.example.com');
    assert.ok(!runtime2.json.data.securityWarnings.includes('PUBLIC_HTTP_PLAINTEXT'));

    const clear = await api(handle.base, 'PATCH', '/api/v1/admin/settings', {
      cookie: adminCookie,
      body: { publicUrl: null },
    });
    assert.equal(clear.status, 200);
    assert.equal(clear.json.data.publicUrl, null);
    const runtime3 = await api(handle.base, 'GET', '/api/v1/admin/runtime', { cookie: adminCookie });
    assert.equal(runtime3.json.data.publicUrlSource, 'request');
  });

  test('PATCH 修改基础配额 → 默认组同步变化；defaultGroupId 切默认组且新组拿到新配额', async () => {
    const res = await api(handle.base, 'PATCH', '/api/v1/admin/settings', {
      cookie: adminCookie,
      body: {
        requireEmailVerification: false,
        maxNetworksPerUser: 60,
        defaultMaxPeers: 16,
        relayRateKbps: 8192,
      },
    });
    assert.equal(res.status, 200);
    assert.equal(res.json.data.maxNetworksPerUser, 60);
    const groups = await api(handle.base, 'GET', '/api/v1/admin/groups', { cookie: adminCookie });
    const def = groups.json.data.find((g) => g.isDefault === true);
    assert.equal(def.id, 'grp_default');
    assert.equal(def.maxNetworks, 60);
    assert.equal(def.maxPeersPerNetwork, 16);
    assert.equal(def.relayRateKbps, 8192);

    const missing = await api(handle.base, 'PATCH', '/api/v1/admin/settings', {
      cookie: adminCookie,
      body: { defaultGroupId: 'grp_nope' },
    });
    assert.equal(missing.status, 404);
    assertEnvelopeError(missing.json, 'GROUP_NOT_FOUND');

    const created = await api(handle.base, 'POST', '/api/v1/admin/groups', {
      cookie: adminCookie,
      body: { code: 'gc6bdef', name: 'GC-6b 默认组', maxNetworks: 9, maxPeersPerNetwork: 9, relayRateKbps: 999 },
    });
    assert.equal(created.status, 200);
    const newGroupId = created.json.data.id;
    const before = handle.hooks.quotaChanged.length;
    const switchPatch = await api(handle.base, 'PATCH', '/api/v1/admin/settings', {
      cookie: adminCookie,
      body: { defaultGroupId: newGroupId, maxNetworksPerUser: 21, relayRateKbps: 4096 },
    });
    assert.equal(switchPatch.status, 200, JSON.stringify(switchPatch.json));
    assert.equal(switchPatch.json.data.defaultGroupId, newGroupId);
    assert.equal(switchPatch.json.data.maxNetworksPerUser, 21);
    const groups2 = await api(handle.base, 'GET', '/api/v1/admin/groups', { cookie: adminCookie });
    const def2 = groups2.json.data.find((g) => g.isDefault === true);
    assert.equal(def2.id, newGroupId);
    assert.equal(def2.maxNetworks, 21, '新默认组必须拿到本次 PATCH 的新配额');
    assert.equal(def2.relayRateKbps, 4096);
    assert.equal(groups2.json.data.find((g) => g.id === 'grp_default').isDefault, false);
    assert.ok(handle.hooks.quotaChanged.length > before);
  });
});

function generateTlsTestCert({ cn = 'tls-api.test.local', san = 'DNS:tls-api.test.local,IP:127.0.0.1', days = 30, passphrase } = {}) {
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'zr-rest-tls-cert-'));
  const confPath = path.join(work, 'ext.cnf');
  const keyPath = path.join(work, 'key.pem');
  const certPath = path.join(work, 'cert.pem');
  fs.writeFileSync(
    confPath,
    `[req]\ndistinguished_name=dn\nx509_extensions=v3\nprompt=no\n[dn]\nCN=${cn}\n[v3]\nsubjectAltName=${san}\n`,
  );
  if (passphrase !== undefined) {
    execFileSync('openssl', ['genpkey', '-algorithm', 'RSA', '-pkeyopt', 'rsa_keygen_bits:2048', '-aes-256-cbc', '-pass', `pass:${passphrase}`, '-out', keyPath], {
      stdio: 'ignore',
    });
    execFileSync(
      'openssl',
      ['req', '-x509', '-new', '-key', keyPath, '-passin', `pass:${passphrase}`, '-days', String(days), '-sha256', '-config', confPath, '-out', certPath],
      { stdio: 'ignore' },
    );
  } else {
    execFileSync(
      'openssl',
      ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', String(days), '-sha256', '-config', confPath, '-keyout', keyPath, '-out', certPath],
      { stdio: 'ignore' },
    );
  }
  const certPem = fs.readFileSync(certPath, 'utf8');
  const keyPem = fs.readFileSync(keyPath, 'utf8');
  fs.rmSync(work, { recursive: true, force: true });
  return { certPem, keyPem };
}

function invokeSyntheticNativeTlsRequest(handler, { method, urlPath, host = 'direct-tls.example:19393', cookie, bodyObj } = {}) {
  return new Promise((resolve, reject) => {
    const rawBody = bodyObj !== undefined ? Buffer.from(JSON.stringify(bodyObj), 'utf8') : Buffer.alloc(0);
    const req = new Readable({
      read() {
        if (rawBody.length > 0) this.push(rawBody);
        this.push(null);
      },
    });
    const fakeSocket = { [ZR_NATIVE_TLS_SYMBOL]: true, remoteAddress: '127.0.0.1' };
    Object.assign(req, {
      method,
      url: urlPath,
      headers: {
        host,
        origin: `https://${host}`,
        ...(cookie !== undefined ? { cookie } : {}),
        ...(rawBody.length > 0 ? { 'content-type': 'application/json', 'content-length': String(rawBody.length) } : {}),
      },
      socket: fakeSocket,
      connection: fakeSocket,
    });
    const chunks = [];
    const headersOut = {};
    const res = {
      statusCode: 200,
      headersSent: false,
      setHeader(name, value) {
        headersOut[name.toLowerCase()] = value;
      },
      getHeader(name) {
        return headersOut[name.toLowerCase()];
      },
      writeHead(code, hdrs = {}) {
        this.statusCode = code;
        this.headersSent = true;
        for (const [k, v] of Object.entries(hdrs)) {
          headersOut[k.toLowerCase()] = v;
        }
      },
      write(chunk) {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), 'utf8'));
      },
      end(chunk) {
        if (chunk !== undefined) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), 'utf8'));
        const text = Buffer.concat(chunks).toString('utf8');
        resolve({ status: this.statusCode, headers: headersOut, json: text ? JSON.parse(text) : null });
      },
      destroy(err) {
        if (err) reject(err);
      },
    };
    handler(req, res);
  });
}

describe('GT-3: 原生 TLS 管理接口（/api/v1/admin/tls*）与 HTTPS 请求感知', () => {
  test('权限隔离、CSRF PUT/Bearer、PEM 校验落盘、脱敏红线、运行态告警与原生 TLS 感知', async () => {
    const certDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zr-rest-tls-dir-'));
    let mockNow = Date.now();
    const store = new SqliteStore({
      seed: { allowSignup: true, maxNetworksPerUser: 3, defaultMaxPeers: 8, relayRateKbps: 1024 },
    });
    const masterKey = deriveMasterKeyFromSecret('rest-tls-secret');
    await seedUsers(store);

    const manager = new TlsManager({ certDir, now: () => mockNow });
    await manager.bootstrap(store);

    const tlsBridge = {
      getRuntimeFlags: () => manager.getRuntimeFlags(),
      getStatus: () => manager.getStatus(),
      putCertificate: (input) => manager.applyCertificateUpload(store, input),
      updateSettings: (input) => manager.applySettings(store, input),
      reload: () => manager.reloadFromDisk(),
    };

    const serverOptions = {
      store,
      masterKey,
      tls: tlsBridge,
      config: { listenPort: 19393, udpPort: 19393, udpAltPort: 19394, storageDriver: 'sqlite', secretSource: 'env' },
    };
    const server = createGatewayApiServer(serverOptions);
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const addr = server.address();
    const base = `http://127.0.0.1:${addr.port}`;

    try {
      const adminCookie = await login(base, ADMIN_EMAIL, ADMIN_PASSWORD);
      const userCookie = await login(base, TENANT_EMAIL, TENANT_PASSWORD);
      const keyRes = await api(base, 'POST', '/api/v1/admin/settings/api-key', { cookie: adminCookie });
      assert.equal(keyRes.status, 200);
      const bearerKey = keyRes.json.data.apiKey;

      for (const [m, p] of [
        ['GET', '/api/v1/admin/tls'],
        ['PUT', '/api/v1/admin/tls/certificate'],
        ['PATCH', '/api/v1/admin/tls'],
        ['POST', '/api/v1/admin/tls/reload'],
      ]) {
        const unauth = await api(base, m, p);
        assert.equal(unauth.status, 401);
        const nonAdmin = await api(base, m, p, { cookie: userCookie });
        assert.equal(nonAdmin.status, 403);
      }

      const pair1 = generateTlsTestCert({ cn: 'gw.unit.test', san: 'DNS:gw.unit.test,IP:127.0.0.1', days: 30 });
      const csrfPut = await api(base, 'PUT', '/api/v1/admin/tls/certificate', {
        cookie: adminCookie,
        origin: 'https://evil.example',
        body: { certPem: pair1.certPem, keyPem: pair1.keyPem },
      });
      assert.equal(csrfPut.status, 403);
      assert.equal(csrfPut.json.error.code, 'FORBIDDEN_ORIGIN');

      const missingEnable = await api(base, 'PATCH', '/api/v1/admin/tls', {
        cookie: adminCookie,
        body: { enabled: true },
      });
      assert.equal(missingEnable.status, 400);
      assert.equal(missingEnable.json.error.code, 'TLS_CERT_MISSING');
      assert.equal((await api(base, 'GET', '/api/v1/admin/tls', { cookie: adminCookie })).json.data.enabled, false);

      const { cert: otherCert, key: otherKey } = getTestTlsPair();
      const mismatchRes = await api(base, 'PUT', '/api/v1/admin/tls/certificate', {
        cookie: adminCookie,
        body: { certPem: pair1.certPem, keyPem: otherKey.toString('utf8') },
      });
      assert.equal(mismatchRes.status, 400);
      assert.equal(mismatchRes.json.error.code, 'TLS_CERT_KEY_MISMATCH');

      const encryptedPair = generateTlsTestCert({ cn: 'enc.unit.test', days: 30, passphrase: 'secret' });
      const encryptedRes = await api(base, 'PUT', '/api/v1/admin/tls/certificate', {
        cookie: adminCookie,
        body: { certPem: encryptedPair.certPem, keyPem: encryptedPair.keyPem },
      });
      assert.equal(encryptedRes.status, 400);
      assert.equal(encryptedRes.json.error.code, 'TLS_KEY_ENCRYPTED');

      const badFilenameRes = await api(base, 'PUT', '/api/v1/admin/tls/certificate', {
        cookie: adminCookie,
        body: { certPem: pair1.certPem, keyPem: pair1.keyPem, certFile: '../escape.pem' },
      });
      assert.equal(badFilenameRes.status, 400);
      assert.equal(badFilenameRes.json.error.code, 'TLS_INVALID_FILENAME');

      const emptyPatch = await api(base, 'PATCH', '/api/v1/admin/tls', { cookie: adminCookie, body: {} });
      assert.equal(emptyPatch.status, 400);
      assert.equal(emptyPatch.json.error.code, 'INVALID_REQUEST');

      const okPut = await api(base, 'PUT', '/api/v1/admin/tls/certificate', {
        cookie: adminCookie,
        body: { certPem: pair1.certPem, keyPem: pair1.keyPem, enableTls: true },
      });
      assert.equal(okPut.status, 200, JSON.stringify(okPut.json));
      assert.equal(okPut.json.data.enabled, true);
      assert.equal(okPut.json.data.certFile, 'fullchain.pem');
      assert.equal(okPut.json.data.keyFile, 'privkey.pem');
      assert.match(okPut.json.data.suggestedHttpsUrl, /^https:\/\/127\.0\.0\.1:\d+\/$/);
      assert.match(okPut.json.data.activeCert.subject, /gw\.unit\.test/);
      assert.ok(okPut.json.data.activeCert.san.includes('gw.unit.test'));
      assert.ok(okPut.json.data.availableFiles.some((f) => f.name === 'fullchain.pem' && f.kind === 'cert'));

      const serializedPut = JSON.stringify(okPut.json);
      assert.equal(serializedPut.includes('PRIVATE KEY'), false);
      assert.equal(serializedPut.includes('BEGIN CERTIFICATE'), false);
      assert.equal(serializedPut.includes(certDir), false);

      const reloadRes = await api(base, 'POST', '/api/v1/admin/tls/reload', {
        origin: 'https://external-billing.example',
        headers: { authorization: `Bearer ${bearerKey}` },
      });
      assert.equal(reloadRes.status, 200);
      assert.equal(reloadRes.json.data.enabled, true);
      assert.equal(JSON.stringify(reloadRes.json).includes(certDir), false);

      const runtimeNormal = await api(base, 'GET', '/api/v1/admin/runtime', { cookie: adminCookie });
      assert.equal(runtimeNormal.status, 200);
      assert.equal(runtimeNormal.json.data.tlsEnabled, true);
      assert.equal(runtimeNormal.json.data.securityWarnings.includes('TLS_CERT_EXPIRING_SOON'), false);
      assert.equal(runtimeNormal.json.data.securityWarnings.includes('TLS_CERT_EXPIRED'), false);

      mockNow = Date.now() + 20 * 24 * 60 * 60 * 1000;
      const runtimeSoon = await api(base, 'GET', '/api/v1/admin/runtime', { cookie: adminCookie });
      assert.ok(runtimeSoon.json.data.securityWarnings.includes('TLS_CERT_EXPIRING_SOON'));

      mockNow = Date.now() + 45 * 24 * 60 * 60 * 1000;
      const runtimeExpired = await api(base, 'GET', '/api/v1/admin/runtime', { cookie: adminCookie });
      assert.ok(runtimeExpired.json.data.securityWarnings.includes('TLS_CERT_EXPIRED'));
      assert.equal(runtimeExpired.json.data.securityWarnings.includes('TLS_CERT_EXPIRING_SOON'), false);
      mockNow = Date.now();

      const disableRes = await api(base, 'PATCH', '/api/v1/admin/tls', {
        cookie: adminCookie,
        body: { enabled: false },
      });
      assert.equal(disableRes.status, 200);
      assert.equal(disableRes.json.data.enabled, false);
      assert.equal(disableRes.json.data.suggestedHttpsUrl, null);

      const noTlsHandler = createApiRequestHandler({
        store,
        masterKey,
        config: serverOptions.config,
      });
      const roRes = await invokeSyntheticNativeTlsRequest(noTlsHandler, {
        method: 'PUT',
        urlPath: '/api/v1/admin/tls/certificate',
        cookie: adminCookie,
        bodyObj: { certPem: pair1.certPem, keyPem: pair1.keyPem },
      });
      assert.equal(roRes.status, 409);
      assert.equal(roRes.json.error.code, 'TLS_CERT_DIR_READONLY');

      const mainHandler = createApiRequestHandler(serverOptions);
      const nativeLogin = await invokeSyntheticNativeTlsRequest(mainHandler, {
        method: 'POST',
        urlPath: '/api/v1/auth/login',
        bodyObj: { email: TENANT_EMAIL, password: TENANT_PASSWORD },
      });
      assert.equal(nativeLogin.status, 200);
      const setCookie = nativeLogin.headers['set-cookie'];
      const cookieStr = Array.isArray(setCookie) ? setCookie.join(';') : String(setCookie ?? '');
      assert.match(cookieStr, /;\s*Secure\b/);
      const sessionCookiePair = cookieStr.split(';')[0];

      const nativeNet = await invokeSyntheticNativeTlsRequest(mainHandler, {
        method: 'POST',
        urlPath: '/api/v1/networks',
        host: 'native-gw.example:19393',
        cookie: sessionCookiePair,
        bodyObj: { name: 'native-tls-net', inviteMaxUses: 10 },
      });
      assert.equal(nativeNet.status, 200);
      assert.equal(nativeNet.json.data.gatewayUrl, 'https://native-gw.example:19393');
      assert.match(nativeNet.json.data.joinUri, /^zr-net:\/\/native-gw\.example:19393\/[0-9a-f]{16}#/);

      const nativePrivateNet = await invokeSyntheticNativeTlsRequest(mainHandler, {
        method: 'POST',
        urlPath: '/api/v1/networks',
        host: '192.168.10.20:19393',
        cookie: sessionCookiePair,
        bodyObj: { name: 'native-tls-lan', inviteMaxUses: 10 },
      });
      assert.equal(nativePrivateNet.status, 200);
      assert.equal(nativePrivateNet.json.data.gatewayUrl, 'https://192.168.10.20:19393');
      assert.match(nativePrivateNet.json.data.joinUri, /^zr-net:\/\/192\.168\.10\.20:19393\/.*\?tls=1#/);
    } finally {
      await new Promise((resolve) => {
        server.closeAllConnections?.();
        server.close(resolve);
      });
      manager.close();
      store.close();
      fs.rmSync(certDir, { recursive: true, force: true });
    }
  });
});

describe('T8：server.ts getExtendedSettings() 短效缓存与写操作失效', () => {
  test('连续多次请求命中 getExtendedSettings 缓存，PATCH /admin/settings 后立即失效', async () => {
    const h = await startServer();
    try {
      await seedUsers(h.store);
      const adminCookie = await login(h.base, ADMIN_EMAIL, ADMIN_PASSWORD);
      let dbReadCount = 0;
      const origGetExt = h.store.getExtendedSettings.bind(h.store);
      h.store.getExtendedSettings = async () => {
        dbReadCount += 1;
        return origGetExt();
      };

      await h.store.updateExtendedSettings({ allowSignup: false });
      dbReadCount = 0;
      for (let i = 0; i < 5; i++) {
        const res = await api(h.base, 'GET', '/api/v1/auth/me');
        assert.equal(res.status, 200);
        assert.equal(res.json.data.allowSignup, false);
      }
      assert.equal(dbReadCount, 1, '5 consecutive requests within TTL must read getExtendedSettings from DB once');

      const patchRes = await api(h.base, 'PATCH', '/api/v1/admin/settings', {
        cookie: adminCookie,
        body: { allowSignup: true },
      });
      assert.equal(patchRes.status, 200);
      const after = await api(h.base, 'GET', '/api/v1/auth/me');
      assert.equal(after.status, 200);
      assert.equal(after.json.data.allowSignup, true);
      assert.ok(dbReadCount >= 2 && dbReadCount <= 3, `PATCH invalidates cache cleanly without repeated reads (got ${dbReadCount})`);

      const badAuto = await api(h.base, 'PATCH', '/api/v1/admin/settings', {
        cookie: adminCookie,
        body: { autoUpdateEnabled: 'no' },
      });
      assert.equal(badAuto.status, 400);

      const patchAuto = await api(h.base, 'PATCH', '/api/v1/admin/settings', {
        cookie: adminCookie,
        body: { autoUpdateEnabled: false },
      });
      assert.equal(patchAuto.status, 200);
      assert.equal(patchAuto.json.data.autoUpdateEnabled, false);
      assert.equal((await h.store.getExtendedSettings()).autoUpdateEnabled, false);
    } finally {
      await stopServer(h);
    }
  });
});

describe('T5 /api/v1/admin/update* 与 /admin/runtime update 摘要', () => {
  test('非管理员 403、匿名 401，管理员可查/检/应用(202)/忽略回滚且响应严格脱敏', async () => {
    let restartScheduled = 0;
    let dismissed = false;
    let checked = false;
    const fakeUpdateBridge = {
      getRuntimeSummary(autoUpdateEnabled) {
        return {
          currentVersion: '0.2.0',
          baseVersion: '0.2.0',
          activeSource: 'base',
          supervisorManaged: true,
          autoUpdateEnabled,
          updateAvailable: checked,
          latestVersion: checked ? '0.3.0' : null,
          latestPluginVersion: checked ? '2.6.0' : null,
          compatibility: 'compatible',
          offlinePeerRecommendedVersion: '0.2.5',
          rollbackReason: dismissed ? null : 'startup health check timed out',
        };
      },
      getStatusView(autoUpdateEnabled) {
        return {
          ...this.getRuntimeSummary(autoUpdateEnabled),
          lastCheckedAt: checked ? '2026-11-18T00:00:00.000Z' : null,
          lastCheckError: null,
          incompatibilityReason: null,
          notesSummary: checked ? 'Release notes' : null,
          hasOfficialDigest: checked,
          lastRollback: dismissed
            ? null
            : {
                failedVersion: '0.2.9',
                rolledBackTo: '0.2.0',
                reason: 'startup health check timed out',
                at: '2026-11-18T00:00:00.000Z',
              },
          upgradeCommand: 'docker compose pull && docker compose up -d',
        };
      },
      async checkNow(autoUpdateEnabled) {
        checked = true;
        return this.getStatusView(autoUpdateEnabled);
      },
      async applyNow() {
        restartScheduled += 1;
        return { accepted: true, status: 'restarting', version: '0.3.0' };
      },
      dismissRollback(autoUpdateEnabled) {
        dismissed = true;
        return this.getStatusView(autoUpdateEnabled);
      },
    };

    const h = await startServer({ update: fakeUpdateBridge });
    try {
      await seedUsers(h.store);
      const adminCookie = await login(h.base, ADMIN_EMAIL, ADMIN_PASSWORD);
      const tenantCookie = await login(h.base, TENANT_EMAIL, TENANT_PASSWORD);

      for (const [method, p] of [
        ['GET', '/api/v1/admin/update'],
        ['POST', '/api/v1/admin/update/check'],
        ['POST', '/api/v1/admin/update/apply'],
        ['POST', '/api/v1/admin/update/dismiss-rollback'],
      ]) {
        const anon = await api(h.base, method, p);
        assert.equal(anon.status, 401, `${method} ${p} anonymous must be 401`);
        const forbidden = await api(h.base, method, p, { cookie: tenantCookie });
        assert.equal(forbidden.status, 403, `${method} ${p} tenant must be 403`);
      }

      const rt = await api(h.base, 'GET', '/api/v1/admin/runtime', { cookie: adminCookie });
      assert.equal(rt.status, 200);
      assert.equal(rt.json.data.update.currentVersion, '0.2.0');
      assert.equal(rt.json.data.update.supervisorManaged, true);
      assert.equal(rt.json.data.update.offlinePeerRecommendedVersion, '0.2.5');
      assert.equal(rt.json.data.update.rollbackReason, 'startup health check timed out');

      const checkRes = await api(h.base, 'POST', '/api/v1/admin/update/check', { cookie: adminCookie });
      assert.equal(checkRes.status, 200);
      assert.equal(checkRes.json.data.updateAvailable, true);
      assert.equal(checkRes.json.data.latestVersion, '0.3.0');

      const applyRes = await api(h.base, 'POST', '/api/v1/admin/update/apply', { cookie: adminCookie });
      assert.equal(applyRes.status, 202);
      assert.equal(applyRes.json.data.status, 'restarting');
      assert.equal(applyRes.json.data.version, '0.3.0');
      assert.equal(restartScheduled, 1);

      const dismissRes = await api(h.base, 'POST', '/api/v1/admin/update/dismiss-rollback', { cookie: adminCookie });
      assert.equal(dismissRes.status, 200);
      assert.equal(dismissRes.json.data.lastRollback, null);
      assert.equal(dismissRes.json.data.rollbackReason, null);
    } finally {
      await stopServer(h);
    }
  });
});

describe('Slice 2 GET/PATCH /api/v1/admin/settings forceRelay', () => {
  test('persists forceRelay boolean, rejects non-boolean with 400, and fires onForceRelayChanged hook', async () => {
    const h = await startServer();
    try {
      await seedUsers(h.store);
      const adminCookie = await login(h.base, ADMIN_EMAIL, ADMIN_PASSWORD);

      const initial = await api(h.base, 'GET', '/api/v1/admin/settings', { cookie: adminCookie });
      assert.equal(initial.status, 200);
      assert.equal(initial.json.data.forceRelay, false);

      const bad = await api(h.base, 'PATCH', '/api/v1/admin/settings', {
        cookie: adminCookie,
        body: { forceRelay: 'yes' },
      });
      assert.equal(bad.status, 400);
      assert.equal(h.hooks.forceRelayChanged.length, 0);

      const onRes = await api(h.base, 'PATCH', '/api/v1/admin/settings', {
        cookie: adminCookie,
        body: { forceRelay: true },
      });
      assert.equal(onRes.status, 200);
      assert.equal(onRes.json.data.forceRelay, true);
      assert.equal((await h.store.getExtendedSettings()).forceRelay, true);
      assert.deepEqual(h.hooks.forceRelayChanged, [true]);

      const offRes = await api(h.base, 'PATCH', '/api/v1/admin/settings', {
        cookie: adminCookie,
        body: { forceRelay: false },
      });
      assert.equal(offRes.status, 200);
      assert.equal(offRes.json.data.forceRelay, false);
      assert.deepEqual(h.hooks.forceRelayChanged, [true, false]);
    } finally {
      await stopServer(h);
    }
  });
});

describe('Slice 1 GET/PATCH /api/v1/admin/settings advancedTuning & inheritance', () => {
  test('validates bounds/cross-field invariants, fires onAdvancedTuningChanged, resets on null, and seeds new networks', async () => {
    const h = await startServer();
    try {
      await seedUsers(h.store);
      const adminCookie = await login(h.base, ADMIN_EMAIL, ADMIN_PASSWORD);
      const userCookie = await login(h.base, TENANT_EMAIL, TENANT_PASSWORD);

      const initial = await api(h.base, 'GET', '/api/v1/admin/settings', { cookie: adminCookie });
      assert.equal(initial.status, 200);
      assert.deepEqual(initial.json.data.advancedTuning, DEFAULT_ADVANCED_TUNING);

      const invalidPayloads = [
        { advancedTuning: 'bad' },
        { advancedTuning: { extra: {} } },
        { advancedTuning: { gateway: { unknownKey: 1 } } },
        { advancedTuning: { peer: { unknownKey: 1 } } },
        { advancedTuning: { gateway: { defaultPeerDirectMaxRttMs: -1 } } },
        { advancedTuning: { gateway: { wsPingIntervalMs: 20000 } } },
        { advancedTuning: { peer: { p2pWindowMin: 80 } } },
        { advancedTuning: { peer: { p2pWindowInitial: 600 } } },
        { advancedTuning: { peer: { relayWindowMax: 128 } } },
        { advancedTuning: { peer: { relayHoldBaseMs: 60000, relayHoldMaxMs: 40000 } } },
        { advancedTuning: { peer: { directPromoteRatio: 0.49 } } },
      ];
      for (const payload of invalidPayloads) {
        const res = await api(h.base, 'PATCH', '/api/v1/admin/settings', {
          cookie: adminCookie,
          body: payload,
        });
        assert.equal(res.status, 400, `expected 400 for ${JSON.stringify(payload)}`);
      }
      assert.equal(h.hooks.advancedTuningChanged.length, 0);

      const patched = await api(h.base, 'PATCH', '/api/v1/admin/settings', {
        cookie: adminCookie,
        body: {
          advancedTuning: {
            gateway: { defaultPeerDirectMaxRttMs: 450, wsPingIntervalMs: 12000, wsPongTimeoutMs: 25000 },
            peer: { directPromoteRatio: 0.725, sackCoalesceFrames: 1 },
          },
        },
      });
      assert.equal(patched.status, 200);
      assert.equal(patched.json.data.advancedTuning.gateway.defaultPeerDirectMaxRttMs, 450);
      assert.equal(patched.json.data.advancedTuning.gateway.wsPingIntervalMs, 12000);
      assert.equal(patched.json.data.advancedTuning.gateway.wsPongTimeoutMs, 25000);
      assert.equal(patched.json.data.advancedTuning.peer.directPromoteRatio, 0.73);
      assert.equal(patched.json.data.advancedTuning.peer.sackCoalesceFrames, 1);
      assert.equal(h.hooks.advancedTuningChanged.length, 1);
      assert.equal(h.hooks.advancedTuningChanged[0].gateway.defaultPeerDirectMaxRttMs, 450);

      const net1 = await api(h.base, 'POST', '/api/v1/networks', {
        cookie: userCookie,
        body: { name: 'net-inherit-450', admissionMode: 'both' },
      });
      assert.equal(net1.status, 200);
      assert.equal(net1.json.data.peerDirectMaxRttMs, 450);

      const zeroPatch = await api(h.base, 'PATCH', '/api/v1/admin/settings', {
        cookie: adminCookie,
        body: { advancedTuning: { gateway: { defaultPeerDirectMaxRttMs: 0 } } },
      });
      assert.equal(zeroPatch.status, 200);
      const net2 = await api(h.base, 'POST', '/api/v1/networks', {
        cookie: userCookie,
        body: { name: 'net-inherit-0', admissionMode: 'both' },
      });
      assert.equal(net2.status, 200);
      assert.equal(net2.json.data.peerDirectMaxRttMs, 0);

      const resetRes = await api(h.base, 'PATCH', '/api/v1/admin/settings', {
        cookie: adminCookie,
        body: { advancedTuning: null },
      });
      assert.equal(resetRes.status, 200);
      assert.deepEqual(resetRes.json.data.advancedTuning, DEFAULT_ADVANCED_TUNING);
      assert.equal((await h.store.getExtendedSettings()).advancedTuningJson, null);
      assert.deepEqual(h.hooks.advancedTuningChanged.at(-1), DEFAULT_ADVANCED_TUNING);
    } finally {
      await stopServer(h);
    }
  });

  test('topology SSE enforces dynamic maxSseStreamsPerUser from advancedTuning', async () => {
    const h = await startServer({
      topology: {
        renderTopology: async (networkId) => ({
          network: { id: networkId, name: 'sse-net', admissionMode: 'both', maxPeers: 4 },
          summary: { onlineDevices: 0, pendingCount: 0, totalLiveRelayKbps: 0 },
          pending: [],
          members: [],
          links: [],
        }),
        subscribe: () => () => {},
      },
    });
    const controllers = [];
    try {
      await seedUsers(h.store);
      const adminCookie = await login(h.base, ADMIN_EMAIL, ADMIN_PASSWORD);
      const userCookie = await login(h.base, TENANT_EMAIL, TENANT_PASSWORD);
      const net = await api(h.base, 'POST', '/api/v1/networks', {
        cookie: userCookie,
        body: { name: 'sse-net', admissionMode: 'both' },
      });
      assert.equal(net.status, 200);
      const netId = net.json.data.id;

      await api(h.base, 'PATCH', '/api/v1/admin/settings', {
        cookie: adminCookie,
        body: { advancedTuning: { gateway: { maxSseStreamsPerUser: 2 } } },
      });

      const openStream = async () => {
        const ac = new AbortController();
        controllers.push(ac);
        const res = await fetch(h.base + `/api/v1/networks/${netId}/events`, {
          headers: { cookie: userCookie },
          signal: ac.signal,
        });
        return res;
      };

      const s1 = await openStream();
      const s2 = await openStream();
      assert.equal(s1.status, 200);
      assert.equal(s2.status, 200);

      const thirdBlocked = await fetch(h.base + `/api/v1/networks/${netId}/events`, {
        headers: { cookie: userCookie },
      });
      assert.equal(thirdBlocked.status, 429);

      await api(h.base, 'PATCH', '/api/v1/admin/settings', {
        cookie: adminCookie,
        body: { advancedTuning: { gateway: { maxSseStreamsPerUser: 3 } } },
      });
      const s3 = await openStream();
      assert.equal(s3.status, 200);
    } finally {
      for (const ac of controllers) ac.abort();
      await stopServer(h);
    }
  });

  test('constant store query counts on /admin/runtime, /admin/users, and /networks regardless of U, N, M', async () => {
    const rawStore = new SqliteStore({
      seed: seedSettings({ maxNetworksPerUser: 20, defaultMaxPeers: 16 }),
    });
    const counts = new Map();
    const countedStore = new Proxy(rawStore, {
      get(target, prop, receiver) {
        const val = Reflect.get(target, prop, receiver);
        if (typeof val !== 'function') return val;
        return function (...args) {
          if (prop !== 'getSessionUser' && prop !== 'close') {
            counts.set(String(prop), (counts.get(String(prop)) ?? 0) + 1);
          }
          return val.apply(target, args);
        };
      },
    });
    const totalCalls = () => [...counts.values()].reduce((a, b) => a + b, 0);

    const onlineByUser = new Map();
    const relayKbpsByUser = new Map();
    const runtime = {
      getOnlineCountByNetwork: () => 1,
      getOnlineCountByUser: (id) => onlineByUser.get(id) ?? 0,
      getRelayKbpsByUser: (id) => relayKbpsByUser.get(id) ?? 0,
      snapshotRuntimeStats: () => ({
        totalOnlineDevices: [...onlineByUser.values()].reduce((a, b) => a + b, 0),
        totalLiveRelayKbps: [...relayKbpsByUser.values()].reduce((a, b) => a + b, 0),
        onlineByUser,
        relayKbpsByUser,
      }),
    };

    const h = await startServer({ store: countedStore, runtime });
    try {
      const admin = await seedSession(rawStore, { email: ADMIN_EMAIL, role: 'admin' });
      const proGroup = await rawStore.createUserGroup({
        code: 'pro',
        name: 'Pro',
        maxNetworks: 20,
        maxPeersPerNetwork: 16,
        relayRateKbps: 8192,
        monthlyRelayQuotaBytes: 1024 * 1024,
      });

      const futureExpiresAt = new Date(Date.now() + 365 * 86_400_000).toISOString();
      const tenants = [];
      for (let i = 0; i < 8; i++) {
        const expired = i % 2 === 1;
        const u = await rawStore.createUser({
          email: `scale-u${i}@local`,
          passwordHash: TENANT_HASH,
          role: 'user',
          groupId: proGroup.id,
          groupExpiresAt: expired ? '2020-01-01T00:00:00.000Z' : futureExpiresAt,
        });
        tenants.push(u);
        onlineByUser.set(u.id, i + 1);
        relayKbpsByUser.set(u.id, (i + 1) * 10);
      }
      const primaryTenant = tenants[0];
      const primarySession = await rawStore.createSession(primaryTenant.id, 7 * 86_400_000);
      const primaryCookie = `zr_gw_session=${primarySession.token}`;

      const joinKeyEnc = encryptSecret('b'.repeat(64), MASTER_KEY);
      const yearMonth = new Date().toISOString().slice(0, 7);
      let expectedCumulative = 0;
      const telemetry = [];

      // Give primaryTenant 6 networks and each other tenant 2 networks (20 networks total, 40 members)
      for (let i = 0; i < tenants.length; i++) {
        const netCount = i === 0 ? 6 : 2;
        for (let j = 0; j < netCount; j++) {
          const net = await rawStore.createNetwork({
            ownerId: tenants[i].id,
            name: `u${i}-net${j}`,
            admissionMode: 'both',
            joinKeyEnc,
            maxPeers: 8,
          });
          await rawStore.upsertMemberJoinAttempt({
            networkId: net.id,
            nodeId: `auth-${i}-${j}`,
            publicKeyHex: `${String(i * 100 + j).padStart(64, '1')}`,
            joinKeyMatched: true,
            verifiedJoinKeyEnc: joinKeyEnc,
          });
          await rawStore.upsertMemberJoinAttempt({
            networkId: net.id,
            nodeId: `pend-${i}-${j}`,
            publicKeyHex: `${String(i * 100 + j).padStart(64, '2')}`,
            joinKeyMatched: false,
          });
          const bytes = 1000 * (i + 1);
          expectedCumulative += bytes;
          telemetry.push({
            networkId: net.id,
            nodeId: `auth-${i}-${j}`,
            relayBytesDelta: bytes,
            lastSeenAt: `${yearMonth}-10T00:00:00.000Z`,
          });
        }
      }
      await rawStore.flushMemberTelemetry(telemetry);

      // 1. GET /api/v1/admin/runtime: <= 2 store queries
      counts.clear();
      const rt = await api(h.base, 'GET', '/api/v1/admin/runtime', { cookie: admin.cookie });
      assert.equal(rt.status, 200);
      assert.ok(totalCalls() <= 2, `expected <= 2 store calls for /admin/runtime, got ${totalCalls()}: ${JSON.stringify(Object.fromEntries(counts))}`);
      assert.equal(rt.json.data.cumulativeRelayBytes, expectedCumulative);
      assert.equal(rt.json.data.onlineDevices, 36);
      assert.equal(rt.json.data.totalLiveRelayKbps, 360);

      // 2. GET /api/v1/admin/users: <= 4 store queries, exact 19-key rows + expired-group fallback
      counts.clear();
      const usersRes = await api(h.base, 'GET', '/api/v1/admin/users', { cookie: admin.cookie });
      assert.equal(usersRes.status, 200);
      assert.ok(totalCalls() <= 4, `expected <= 4 store calls for /admin/users, got ${totalCalls()}: ${JSON.stringify(Object.fromEntries(counts))}`);
      assert.equal(usersRes.json.data.length, 9);
      const activeRow = usersRes.json.data.find((r) => r.id === primaryTenant.id);
      const expiredRow = usersRes.json.data.find((r) => r.id === tenants[1].id);
      assert.equal(Object.keys(activeRow).length, 19);
      assert.equal(activeRow.isExpiredFallback, false);
      assert.equal(activeRow.effectiveGroupId, proGroup.id);
      assert.equal(activeRow.networkCount, 6);
      assert.equal(activeRow.onlineDevices, 1);
      assert.equal(activeRow.relayKbps, 10);
      assert.equal(activeRow.monthlyRelayBytes, 6000);
      assert.equal(expiredRow.isExpiredFallback, true);
      assert.equal(expiredRow.groupId, proGroup.id);
      assert.equal(expiredRow.groupCode, 'pro');
      assert.equal(expiredRow.effectiveGroupId, 'grp_default');
      assert.equal(expiredRow.networkCount, 2);

      // 3. GET /api/v1/networks: exactly 2 store queries regardless of N=6
      counts.clear();
      const netsRes = await api(h.base, 'GET', '/api/v1/networks', { cookie: primaryCookie });
      assert.equal(netsRes.status, 200);
      assert.equal(totalCalls(), 2, `expected 2 store calls for /networks, got ${totalCalls()}: ${JSON.stringify(Object.fromEntries(counts))}`);
      assert.equal(netsRes.json.data.length, 6);
      for (const card of netsRes.json.data) {
        assert.equal(card.totalDevices, 1);
        assert.equal(card.pendingCount, 1);
        assert.equal(card.onlineDevices, 1);
      }

      // 4. GET /api/v1/admin/groups: uses countUsersByGroup, never listUsers
      counts.clear();
      const groupsRes = await api(h.base, 'GET', '/api/v1/admin/groups', { cookie: admin.cookie });
      assert.equal(groupsRes.status, 200);
      assert.equal(counts.get('listUsers') ?? 0, 0, 'GET /admin/groups must not call listUsers');
      assert.equal(counts.get('countUsersByGroup'), 1);
      assert.equal(counts.get('listUserGroups'), 1);
      const defaultRow = groupsRes.json.data.find((g) => g.id === 'grp_default');
      const proRow = groupsRes.json.data.find((g) => g.id === proGroup.id);
      assert.equal(defaultRow.userCount, 1);
      assert.equal(proRow.userCount, 8);

      // 5. POST /api/v1/admin/groups: returns userCount 0 without scanning users
      counts.clear();
      const createdGroup = await api(h.base, 'POST', '/api/v1/admin/groups', {
        cookie: admin.cookie,
        body: { code: 'vip', name: 'VIP', maxNetworks: 10, maxPeersPerNetwork: 16, relayRateKbps: 4096 },
      });
      assert.equal(createdGroup.status, 200);
      assert.equal(createdGroup.json.data.userCount, 0);
      assert.equal(counts.get('listUsers') ?? 0, 0, 'POST /admin/groups must not call listUsers');
      assert.equal(counts.get('countUsersByGroup') ?? 0, 0, 'POST /admin/groups must not call countUsersByGroup');
      assert.equal(counts.get('countUsersInGroup') ?? 0, 0, 'POST /admin/groups must not call countUsersInGroup');

      // 6. PATCH /api/v1/admin/groups/:id: uses countUsersInGroup, never listUsers or countUsersByGroup
      counts.clear();
      const patchedGroup = await api(h.base, 'PATCH', `/api/v1/admin/groups/${proGroup.id}`, {
        cookie: admin.cookie,
        body: { name: 'Pro Updated' },
      });
      assert.equal(patchedGroup.status, 200);
      assert.equal(patchedGroup.json.data.userCount, 8);
      assert.equal(counts.get('listUsers') ?? 0, 0, 'PATCH /admin/groups/:id must not call listUsers');
      assert.equal(counts.get('countUsersByGroup') ?? 0, 0, 'PATCH /admin/groups/:id must not call countUsersByGroup');
      assert.equal(counts.get('countUsersInGroup'), 1);
    } finally {
      await stopServer(h);
    }
  });
});
