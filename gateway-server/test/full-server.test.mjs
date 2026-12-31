// PG-6b 全栈集成测试：经 src/main.ts 的 startGateway 组装完整网关实例——
// 同一进程里 HTTP（REST + 静态托管控制台）+ WS 入网 + 双 UDP STUN 协同就绪，
// 并可无泄漏 close()。静态部分钉住：`/` 返回编译后的控制台 HTML 与严格自包含
// CSP 安全头、`/assets/*` 哈希资源 immutable 且零外部 URL、SPA 回退 no-cache。
// 与其他测试相同：.mjs 直接 import 编译产物 ../dist/。
import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import dgram from 'node:dgram';
import fs from 'node:fs';
import https from 'node:https';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { startGateway } from '../dist/main.js';
import { createGatewayApiServer } from '../dist/server.js';
import { resolveGatewayConfig } from '../dist/config.js';
import { OwnerPermits } from '../dist/peer-hub/owner-permits.js';
import { SqliteStore } from '../dist/store/sqlite-store.js';
import { DEFAULT_ADVANCED_TUNING } from '../dist/store/advanced-tuning.js';
import { SETTINGS_KEYS } from '../dist/store/types.js';
import { deriveMasterKeyFromSecret } from '../dist/master-key.js';
import { PeerWsHub } from '../dist/peer-hub/ws-hub.js';
import { UdpStunService } from '../dist/peer-hub/udp-stun.js';
import WebSocket from 'ws';
import {
  ADMIN_EMAIL,
  ADMIN_PASSWORD,
  TENANT_HASH,
  getTestTlsPair,
  makeTmpDir,
} from './helpers/fixtures.mjs';

const DATA_ROOT = makeTmpDir('zr-full-server-data-');

after(() => {
  fs.rmSync(DATA_ROOT, { recursive: true, force: true });
});
const CSP_EXPECTED =
  "default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self' ws: wss:; frame-ancestors 'none'; base-uri 'none'; form-action 'self'; object-src 'none'";

// ---------------------------------------------------------------- 实例组装

let dataDirSeq = 0;

function makeDataDir() {
  dataDirSeq += 1;
  const dataDir = path.join(DATA_ROOT, `run-${process.pid}-${dataDirSeq}`);
  fs.rmSync(dataDir, { recursive: true, force: true });
  return dataDir;
}

function makeConfig(overrides = {}) {
  return {
    port: 0,
    udpAltPort: 0, // 默认关辅助口；UDP 用例通过 options.ephemeralUdpAltPort 交由内核分配
    publicUrl: undefined,
    dataDir: makeDataDir(),
    databaseUrl: undefined,
    adminUser: ADMIN_EMAIL,
    adminPassword: ADMIN_PASSWORD,
    allowSignup: false,
    defaultMaxPeers: 8,
    maxNetworksPerUser: 3,
    relayRateKbps: 1024,
    ...overrides,
  };
}

async function startTestGateway(configOverrides = {}, options = {}) {
  return startGateway(makeConfig(configOverrides), options);
}

// ---------------------------------------------------------------- REST 客户端

async function api(base, method, apiPath, { body, cookie, headers: extraHeaders } = {}) {
  const headers = { ...extraHeaders };
  if (cookie !== undefined) headers.cookie = cookie;
  let payload;
  if (body !== undefined) {
    payload = JSON.stringify(body);
    headers['content-type'] = 'application/json';
    if (headers['origin'] === undefined) headers.origin = base; // 写请求过同源门（浏览器形态）；Bearer 用例可显式覆盖
  }
  const res = await fetch(base + apiPath, { method, headers, body: payload });
  const text = await res.text();
  return { status: res.status, json: text.length > 0 ? JSON.parse(text) : null, setCookies: res.headers.getSetCookie() };
}

function sessionCookie(res) {
  const raw = res.setCookies.find((c) => c.startsWith('zr_gw_session='));
  assert.ok(raw, 'expected session cookie');
  return raw.split(';')[0];
}

async function login(base, email, password) {
  const res = await api(base, 'POST', '/api/v1/auth/login', { body: { email, password } });
  assert.equal(res.status, 200, `login ${email} failed: ${JSON.stringify(res.json)}`);
  return sessionCookie(res);
}

// ---------------------------------------------------------------- 节点身份与 WS/UDP 客户端（与 peer-hub.test.mjs 同一套自证明方案）

function identity() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
  const pubJwk = publicKey.export({ format: 'jwk' });
  const privJwk = privateKey.export({ format: 'jwk' });
  const publicKeyHex = Buffer.from(pubJwk.x, 'base64url').toString('hex');
  const privateKeyHex = Buffer.from(privJwk.d, 'base64url').toString('hex');
  const nodeId = crypto.createHash('sha256').update(Buffer.from(publicKeyHex, 'hex')).digest('hex').slice(0, 8);
  return { publicKeyHex, privateKeyHex, nodeId };
}

function edSign(privateKeyHex, publicKeyHex, message) {
  const key = crypto.createPrivateKey({
    key: {
      kty: 'OKP',
      crv: 'Ed25519',
      x: Buffer.from(publicKeyHex, 'hex').toString('base64url'),
      d: Buffer.from(privateKeyHex, 'hex').toString('base64url'),
    },
    format: 'jwk',
  });
  return crypto.sign(null, message, key).toString('hex');
}

const authMessage = (networkId, nodeId, challengeHex, timestamp) =>
  Buffer.from(`zr-gw-auth-v1|${networkId}|${nodeId}|${challengeHex}|${timestamp}`, 'utf8');
const joinProof = (joinKey, networkId, nodeId, challengeHex) =>
  crypto
    .createHmac('sha256', Buffer.from(joinKey, 'utf8'))
    .update(Buffer.from(`zr-join-v1|${networkId}|${nodeId}|${challengeHex}`, 'utf8'))
    .digest('hex');
const stunMessage = (networkId, nodeId, nonce, timestamp) =>
  Buffer.from(`zr-stun-probe-v1|${networkId}|${nodeId}|${nonce}|${timestamp}`, 'utf8');

function attachWsDispatcher(ws) {
  ws.__textQueue = [];
  ws.__textWaiters = [];
  ws.__closed = false;
  ws.on('close', () => {
    ws.__closed = true;
  });
  ws.on('message', (data) => {
    let json;
    try {
      json = JSON.parse(Buffer.from(data).toString('utf8'));
    } catch {
      json = { __raw: Buffer.from(data).toString('utf8') };
    }
    const waiter = ws.__textWaiters.shift();
    if (waiter !== undefined) waiter(json);
    else ws.__textQueue.push(json);
  });
}

async function wsOpen(base, wsPath = '/peer/v1/ws') {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(base.replace(/^http/, 'ws') + wsPath);
    attachWsDispatcher(ws);
    const timer = setTimeout(() => reject(new Error('ws open timeout')), 2000);
    ws.once('open', () => {
      clearTimeout(timer);
      resolve(ws);
    });
    ws.once('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
  });
}

function wsJson(ws, { timeoutMs = 2000 } = {}) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('ws message timeout')), timeoutMs);
    const deliver = (json) => {
      clearTimeout(timer);
      resolve(json);
    };
    if (ws.__textQueue.length > 0) deliver(ws.__textQueue.shift());
    else ws.__textWaiters.push(deliver);
  });
}

function wsClosed(ws, { timeoutMs = 2000 } = {}) {
  return new Promise((resolve, reject) => {
    if (ws.__closed) {
      resolve();
      return;
    }
    const timer = setTimeout(() => reject(new Error('ws close timeout')), timeoutMs);
    ws.once('close', () => {
      clearTimeout(timer);
      resolve();
    });
  });
}

async function authNode(ws, node, { networkId, joinKey, joinPermit, name }) {
  const challenge = await wsJson(ws);
  assert.equal(challenge.type, 'challenge');
  const timestamp = Date.now();
  ws.send(JSON.stringify({
    type: 'auth',
    networkId,
    nodeId: node.nodeId,
    publicKeyHex: node.publicKeyHex,
    name: name ?? `node-${node.nodeId}`,
    lanEndpoints: [],
    timestamp,
    signatureHex: edSign(node.privateKeyHex, node.publicKeyHex, authMessage(networkId, node.nodeId, challenge.challengeHex, timestamp)),
    ...(joinKey === undefined ? {} : { joinKeyProofHex: joinProof(joinKey, networkId, node.nodeId, challenge.challengeHex) }),
    ...(joinPermit === undefined ? {} : { joinPermit }),
  }));
}

test('password login issues one-time owner permits bound to the device and network', async (t) => {
  const gateway = await startTestGateway();
  t.after(() => gateway.close());
  const base = `http://127.0.0.1:${gateway.port}`;
  const cookie = await login(base, ADMIN_EMAIL, ADMIN_PASSWORD);
  const network = (await api(base, 'POST', '/api/v1/networks', { cookie, body: { name: 'Owner proof' } })).json.data;
  const other = (await api(base, 'POST', '/api/v1/networks', { cookie, body: { name: 'Other network' } })).json.data;
  const node = identity();
  const passwordLogin = (password) => api(base, 'POST', '/api/v1/auth/login', {
    body: { email: ADMIN_EMAIL, password, devicePublicKeyHex: node.publicKeyHex },
  });
  assert.equal((await passwordLogin('incorrect')).status, 401);
  for (const route of ['browser', 'device', 'token']) {
    assert.equal((await api(base, 'POST', `/api/v1/oauth/${route}`, { body: {} })).status, 404);
  }
  const proof = await passwordLogin(ADMIN_PASSWORD);
  assert.equal(proof.status, 200);
  const permit = proof.json.data.ownerPermits[network.id];
  assert.match(permit, /^[A-Za-z0-9_-]{43}$/);
  const authenticate = async (networkId, initiator) => {
    const ws = await wsOpen(base);
    t.after(() => ws.terminate());
    await authNode(ws, initiator, { networkId, joinPermit: permit });
    return await wsJson(ws);
  };
  assert.equal((await authenticate(other.id, node)).type, 'denied');
  assert.equal((await authenticate(network.id, identity())).type, 'denied');
  assert.equal((await authenticate(network.id, node)).status, 'authorized');
  assert.equal((await authenticate(network.id, node)).type, 'denied');
  assert.equal((await gateway.store.listMembers(network.id)).find(({ nodeId }) => nodeId === node.nodeId)?.deviceRole, 'owner');
  assert.equal((await api(base, 'GET', '/api/v1/networks', { cookie })).json.data.find((row) => row.id === network.id).inviteUses, 0);
});

test('owner pairing permit overrides a rejected (revoked) member even without an active invite', async (t) => {
  const gateway = await startTestGateway();
  t.after(() => gateway.close());
  const base = `http://127.0.0.1:${gateway.port}`;
  const cookie = await login(base, ADMIN_EMAIL, ADMIN_PASSWORD);
  const network = (await api(base, 'POST', '/api/v1/networks', { cookie, body: { name: 'Revoked owner permit', admissionMode: 'both' } })).json.data;
  assert.equal(network.joinKey, null);
  const node = identity();

  // First connect without key or permit -> pending, then reject in console -> status becomes revoked
  const firstWs = await wsOpen(base);
  t.after(() => firstWs.terminate());
  await authNode(firstWs, node, { networkId: network.id, name: 'revoked-dev' });
  assert.equal((await wsJson(firstWs)).status, 'pending');
  firstWs.close();
  await wsClosed(firstWs);
  const rejectRes = await api(base, 'POST', `/api/v1/networks/${network.id}/members/${node.nodeId}/reject`, { cookie, body: {} });
  assert.equal(rejectRes.status, 200);
  assert.equal(rejectRes.json.data.member.status, 'revoked');

  // Owner authenticates via permit -> overrides revoked status and authorizes as owner
  const proof = await api(base, 'POST', '/api/v1/auth/login', {
    body: { email: ADMIN_EMAIL, password: ADMIN_PASSWORD, devicePublicKeyHex: node.publicKeyHex },
  });
  assert.equal(proof.status, 200);
  const permit = proof.json.data.ownerPermits[network.id];
  const permitWs = await wsOpen(base);
  t.after(() => permitWs.terminate());
  await authNode(permitWs, node, { networkId: network.id, joinPermit: permit, name: 'revoked-dev' });
  const welcome = await wsJson(permitWs);
  assert.equal(welcome.type, 'welcome');
  assert.equal(welcome.status, 'authorized');
  assert.equal((await gateway.store.listMembers(network.id)).find(({ nodeId }) => nodeId === node.nodeId)?.deviceRole, 'owner');
});

test('unused password owner permits expire', () => {
  let now = 1000;
  const permits = new OwnerPermits(() => now);
  const binding = { networkId: '0123456789abcdef', publicKeyHex: 'a'.repeat(64) };
  const permit = permits.issue('owner', binding.publicKeyHex, [binding.networkId])[binding.networkId];
  now += 300_000;
  assert.equal(permits.consume(permit, binding), null);
});

async function udpSocket() {
  return new Promise((resolve, reject) => {
    const sock = dgram.createSocket('udp4');
    sock.once('error', reject);
    sock.bind(0, '127.0.0.1', () => {
      sock.removeAllListeners('error');
      resolve(sock);
    });
  });
}

function udpProbe(sock, port, node, { networkId, nonce = 'aa01', timestamp = Date.now() } = {}) {
  const msg = {
    type: 'stun-probe',
    networkId,
    nodeId: node.nodeId,
    publicKeyHex: node.publicKeyHex,
    nonce,
    timestamp,
    signatureHex: edSign(node.privateKeyHex, node.publicKeyHex, stunMessage(networkId, node.nodeId, nonce, timestamp)),
  };
  sock.send(Buffer.from(JSON.stringify(msg)), port, '127.0.0.1');
}

function udpRecv(sock, { timeoutMs = 800 } = {}) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('udp reply timeout')), timeoutMs);
    const onMsg = (buf) => {
      clearTimeout(timer);
      sock.off('message', onMsg);
      try {
        resolve(JSON.parse(buf.toString('utf8')));
      } catch (err) {
        reject(err);
      }
    };
    sock.on('message', onMsg);
  });
}

function udpSilence(sock, ms = 250) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      sock.off('message', onMsg);
      resolve();
    }, ms);
    const onMsg = (buf) => {
      clearTimeout(timer);
      sock.off('message', onMsg);
      reject(new Error(`expected no udp reply, got ${buf.toString('utf8')}`));
    };
    sock.on('message', onMsg);
  });
}

// ---------------------------------------------------------------- 静态托管

describe('静态托管：编译后的控制台', () => {
  test('`/` 返回控制台 HTML、严格自包含 CSP 与 no-cache', async () => {
    const gw = await startTestGateway();
    try {
      const res = await fetch(gw.base + '/');
      assert.equal(res.status, 200);
      assert.equal(res.headers.get('content-type'), 'text/html; charset=utf-8');
      assert.equal(res.headers.get('content-security-policy'), CSP_EXPECTED);
      assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
      assert.equal(res.headers.get('cache-control'), 'no-cache');
      const html = await res.text();
      assert.match(html, /<!doctype html>/i);
      assert.match(html, /<div id="root">/);
      assert.match(html, /<script [^>]*src="\/assets\/[^"]+\.js"/);
      const viewport = /<meta name="viewport" content="([^"]+)"/.exec(html)?.[1] ?? '';
      const viewportOptions = new Map(viewport.toLowerCase().split(',').map((entry) => entry.trim().split(/\s*=\s*/)));
      assert.equal(viewportOptions.get('width'), 'device-width');
      assert.equal(Number(viewportOptions.get('initial-scale')), 1);
      const maximumScale = viewportOptions.get('maximum-scale');
      assert.ok(maximumScale === undefined || Number(maximumScale) >= 2);
      assert.ok(!['no', '0'].includes(viewportOptions.get('user-scalable')));

      // HEAD 同样 200 且无响应体
      const head = await fetch(gw.base + '/', { method: 'HEAD' });
      assert.equal(head.status, 200);
      assert.equal(await head.text(), '');
    } finally {
      await gw.close();
    }
  });

  test('HTML 与 CSS 零外部 URL；`/assets/*` immutable JS/CSS', async () => {
    const gw = await startTestGateway();
    try {
      const html = await (await fetch(gw.base + '/')).text();
      const refs = [...html.matchAll(/(?:src|href)="([^"]+)"/g)].map((m) => m[1]);
      assert.ok(refs.some((r) => /\.js$/.test(r)), 'HTML 应引用 JS 资源');
      assert.ok(refs.some((r) => /\.css$/.test(r)), 'HTML 应引用 CSS 资源');
      for (const ref of refs) {
        assert.match(ref, /^\//, `资源引用必须是站内相对路径：${ref}`);
        assert.doesNotMatch(ref, /^\/\//, `资源引用不得是协议相对地址：${ref}`);
      }
      assert.doesNotMatch(html, /(?:src|href)="https?:\/\//, 'HTML 不得引用外部 URL');

      for (const ref of refs.filter((r) => r.startsWith('/assets/'))) {
        const res = await fetch(gw.base + ref);
        assert.equal(res.status, 200, `资源 404：${ref}`);
        assert.equal(
          res.headers.get('cache-control'),
          'public, max-age=31536000, immutable',
          `哈希资源必须 immutable：${ref}`,
        );
        assert.match(
          res.headers.get('content-type') ?? '',
          /^text\/(javascript|css); charset=utf-8$/,
          `资源类型应为 JS/CSS：${ref}`,
        );
        if (ref.endsWith('.css')) {
          const css = await res.text();
          assert.doesNotMatch(css, /url\(\s*["']?https?:/i, 'CSS 不得引用外部 URL');
          assert.doesNotMatch(css, /@import\s+["']?https?:/i, 'CSS 不得外部 @import');
        }
      }
    } finally {
      await gw.close();
    }
  });

  test('SPA 回退 no-cache + CSP；`/assets/` 缺失与路径穿越一律 404', async () => {
    const gw = await startTestGateway();
    try {
      const index = await (await fetch(gw.base + '/')).text();

      const deep = await fetch(gw.base + '/networks/some-net/devices');
      assert.equal(deep.status, 200);
      assert.equal(deep.headers.get('content-type'), 'text/html; charset=utf-8');
      assert.equal(deep.headers.get('content-security-policy'), CSP_EXPECTED);
      assert.equal(deep.headers.get('cache-control'), 'no-cache');
      assert.equal(await deep.text(), index, 'SPA 回退必须返回同一份 index.html');

      const missingAsset = await fetch(gw.base + '/assets/definitely-missing-9a2b.js');
      assert.equal(missingAsset.status, 404);
      assert.doesNotMatch(await missingAsset.text(), /<div id="root">/, '资源缺失不得回落成 HTML');

      // 注意：fetch/URL 规范化会把 %2e 先解码成 `..` 并折叠掉（请求根本到不了服务端），
      // 这里用带 %2f 的整段编码保住穿越形态，服务端解码后才现出 `/../..`
      const traversal = await fetch(gw.base + '/%2e%2e%2f%2e%2e%2fpackage.json');
      assert.equal(traversal.status, 404, '路径穿越必须被拒绝');

      // 点文件与带扩展名缺失路径一律 404，绝不回落成 index.html；中间段含点号的无扩展名 SPA 路由仍回退 index.html
      for (const p of ['/.env', '/.git/config', '/._ds_store', '/site.webmanifest', '/missing.js', '/sub/missing.css']) {
        const res = await fetch(gw.base + p);
        assert.equal(res.status, 404, `${p} must return 404`);
        assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
        assert.doesNotMatch(await res.text(), /<div id="root">/, `${p} must not fall back to HTML`);
      }

      const dottedRoute = await fetch(gw.base + '/networks/net.1/devices');
      assert.equal(dottedRoute.status, 200);
      assert.equal(await dottedRoute.text(), index);
      assert.doesNotMatch(await traversal.text(), /"name"/);
    } finally {
      await gw.close();
    }
  });
});

// ---------------------------------------------------------------- 同进程协同

describe('完整实例：API + WS + UDP 同进程协同', () => {
  test('API 就绪：管理员引导、登录、建网、拓扑快照', async () => {
    const gw = await startTestGateway();
    try {
      assert.equal(gw.admin.created, true);
      assert.equal(gw.admin.email, ADMIN_EMAIL);
      assert.equal(gw.admin.generatedPassword, undefined, '显式给了初始密码就不应再生成');

      const cookie = await login(gw.base, ADMIN_EMAIL, ADMIN_PASSWORD);
      const created = await api(gw.base, 'POST', '/api/v1/networks', {
        body: { name: '家里', admissionMode: 'key' },
        cookie,
      });
      assert.equal(created.status, 200, JSON.stringify(created.json));
      assert.equal(created.json.data.joinKey, null);
      assert.equal(created.json.data.joinUri, null);
      const rotated = await api(gw.base, 'POST', `/api/v1/networks/${created.json.data.id}/rotate-key`, {
        body: {},
        cookie,
      });
      assert.equal(rotated.status, 200, JSON.stringify(rotated.json));
      const net = rotated.json.data;
      assert.match(net.id, /^[0-9a-f]{16}$/);
      assert.ok(net.joinKey.length >= 32);
      assert.match(net.joinUri, /^zr-net:\/\//);

      const topo = await api(gw.base, 'GET', `/api/v1/networks/${net.id}/topology`, { cookie });
      assert.equal(topo.status, 200);
      assert.equal(topo.json.data.network.id, net.id);
      assert.deepEqual(topo.json.data.members, []);
    } finally {
      await gw.close();
    }
  });

  test('WS 入网走同一实例：挑战应答授权，拓扑实时可见', async () => {
    const gw = await startTestGateway();
    try {
      const cookie = await login(gw.base, ADMIN_EMAIL, ADMIN_PASSWORD);
      const created = await api(gw.base, 'POST', '/api/v1/networks', { body: { name: 'net-ws', admissionMode: 'key', inviteMaxUses: 10 }, cookie });
      const net = created.json.data;

      const node = identity();
      const ws = await wsOpen(gw.base);
      try {
        await authNode(ws, node, { networkId: net.id, joinKey: net.joinKey, name: 'alpha' });
        const welcome = await wsJson(ws);
        assert.equal(welcome.type, 'welcome');
        assert.equal(welcome.status, 'authorized');
        assert.equal(welcome.maxPeers, net.maxPeers);

        // 在线状态在拓扑里实时可见（连接保持期间）
        const topo = await api(gw.base, 'GET', `/api/v1/networks/${net.id}/topology`, { cookie });
        const row = topo.json.data.members.find((m) => m.nodeId === node.nodeId);
        assert.ok(row, 'WS 节点应出现在同一进程的拓扑里');
        assert.equal(row.status, 'authorized');
        assert.equal(row.online, true);
        assert.ok('note' in row && 'lastSeenAt' in row, '拓扑成员行携带备注与最后在线时间');
      } finally {
        ws.close();
        await wsClosed(ws);
      }

      // 断开连接后成员行保留（authorized 落库），仅 online 回落为 false
      // 客户端 wsClosed 不保证服务端 TCP close 回调在同一微任务完成，有界轮询等待服务端 teardown 落定
      const deadline = Date.now() + 1000;
      let memberAfter;
      for (;;) {
        const topoAfter = await api(gw.base, 'GET', `/api/v1/networks/${net.id}/topology`, { cookie });
        memberAfter = topoAfter.json.data.members.find((m) => m.nodeId === node.nodeId);
        if (memberAfter?.online === false || Date.now() >= deadline) break;
        await new Promise((r) => setTimeout(r, 15));
      }
      assert.equal(memberAfter?.status, 'authorized');
      assert.equal(memberAfter?.online, false);
    } finally {
      await gw.close();
    }
  });

  test('UDP 双端口探测应答，NAT 分类进拓扑', async () => {
    const gw = await startTestGateway({}, { ephemeralUdpAltPort: true });
    try {
      assert.ok(
        Number.isInteger(gw.udpPorts.altPort) && gw.udpPorts.altPort >= 1 && gw.udpPorts.altPort <= 65535,
        `显式临时辅助口应返回有效内核分配端口，实际 ${gw.udpPorts.altPort}`,
      );
      assert.notEqual(gw.udpPorts.primaryPort, 0);
      assert.notEqual(gw.udpPorts.altPort, gw.udpPorts.primaryPort);

      const cookie = await login(gw.base, ADMIN_EMAIL, ADMIN_PASSWORD);
      const created = await api(gw.base, 'POST', '/api/v1/networks', { body: { name: 'net-udp', admissionMode: 'key', inviteMaxUses: 10 }, cookie });
      const net = created.json.data;

      const node = identity();
      const ws = await wsOpen(gw.base);
      const sock = await udpSocket();
      try {
        await authNode(ws, node, { networkId: net.id, joinKey: net.joinKey });
        assert.equal((await wsJson(ws)).status, 'authorized');

        const localPort = sock.address().port;
        udpProbe(sock, gw.udpPorts.primaryPort, node, { networkId: net.id, nonce: 'aa01' });
        const reply1 = await udpRecv(sock);
        assert.equal(reply1.type, 'stun-reply');
        assert.equal(reply1.serverPortRole, 'primary');
        assert.equal(reply1.reflexiveIp, '127.0.0.1');
        assert.equal(reply1.reflexivePort, localPort);

        udpProbe(sock, gw.udpPorts.altPort, node, { networkId: net.id, nonce: 'aa01' });
        const reply2 = await udpRecv(sock);
        assert.equal(reply2.serverPortRole, 'alt');
        assert.equal(reply2.reflexivePort, localPort);

        const topo = await api(gw.base, 'GET', `/api/v1/networks/${net.id}/topology`, { cookie });
        assert.equal(topo.json.data.members.find((m) => m.nodeId === node.nodeId).natType, 'cone', '双端口同源判定进拓扑');
      } finally {
        sock.close();
        ws.close();
        await wsClosed(ws);
      }
    } finally {
      await gw.close();
    }
  });

  test('管理员引导：未给密码时生成随机密码，重启复用同一库', async () => {
    const dataDir = makeDataDir();
    const first = await startTestGateway({ dataDir, adminPassword: undefined });
    try {
      assert.equal(first.admin.created, true);
      assert.equal(first.admin.email, ADMIN_EMAIL);
      const generated = first.admin.generatedPassword ?? '';
      assert.equal(generated.length, 16, '生成的初始管理员密码应为 16 位');

      const second = await startTestGateway({ dataDir, adminPassword: 'unused-second-run' });
      try {
        assert.equal(second.admin.created, false, '同一数据目录重启不得重复创建管理员');
        // 首次生成的密码仍然有效（第二次的密码参数只作候选，不覆盖已有账号）
        const res = await api(second.base, 'POST', '/api/v1/auth/login', {
          body: { email: ADMIN_EMAIL, password: generated },
        });
        assert.equal(res.status, 200, JSON.stringify(res.json));
      } finally {
        await second.close();
      }
    } finally {
      await first.close();
    }
  });
});

// ---------------------------------------------------------------- welcome STUN 端点公布（PC-01a）

describe('welcome 公布真实 UDP STUN 端口', () => {
  test('测试配置（随机主端口、辅助关闭）：authorized welcome 带真实 UDP 主端口，altPort 为 null', async () => {
    // 测试夹具用 port 0 / udpAltPort 0（非生产默认 19393/19394）：UDP 主端口内核分配、辅助口关闭。
    // config.port 同时是 HTTP 监听口（内核另分配），welcome 必须给 UDP bind 结果而不是它。
    const gw = await startTestGateway();
    try {
      assert.equal(gw.udpPorts.altPort, null, '测试配置 udpAltPort=0 应关闭辅助口');
      assert.ok(
        Number.isInteger(gw.udpPorts.primaryPort) && gw.udpPorts.primaryPort >= 1 && gw.udpPorts.primaryPort <= 65535,
        `实际绑定主端口应为有效整数，收到 ${gw.udpPorts.primaryPort}`,
      );

      const cookie = await login(gw.base, ADMIN_EMAIL, ADMIN_PASSWORD);
      const created = await api(gw.base, 'POST', '/api/v1/networks', { body: { name: 'net-stun-default', admissionMode: 'key', inviteMaxUses: 10 }, cookie });
      const net = created.json.data;

      const node = identity();
      const ws = await wsOpen(gw.base);
      try {
        await authNode(ws, node, { networkId: net.id, joinKey: net.joinKey, name: 'stun-node' });
        const welcome = await wsJson(ws);
        assert.equal(welcome.type, 'welcome');
        assert.equal(welcome.status, 'authorized');
        assert.deepEqual(welcome.stun, { primaryPort: gw.udpPorts.primaryPort, altPort: null });
        assert.ok(
          Number.isInteger(welcome.stun.primaryPort) && welcome.stun.primaryPort >= 1 && welcome.stun.primaryPort <= 65535,
          `welcome.stun.primaryPort 应为有效整数，收到 ${welcome.stun.primaryPort}`,
        );
      } finally {
        ws.close();
        await wsClosed(ws);
      }
    } finally {
      await gw.close();
    }
  });

  test('指定正数辅助端口被占用时启动失败，不自动切换到临时端口', async (t) => {
    const occupied = await udpSocket();
    t.after(() => new Promise((resolve) => occupied.close(resolve)));
    const udpAltPort = occupied.address().port;
    await assert.rejects(async () => {
      const gw = await startTestGateway({ udpAltPort });
      await gw.close();
    }, { code: 'EADDRINUSE' });
  });

  test('显式临时辅助端口：welcome.stun 携带主/辅两个实际绑定端口', async () => {
    const gw = await startTestGateway({}, { ephemeralUdpAltPort: true });
    try {
      const altPort = gw.udpPorts.altPort;
      assert.ok(
        Number.isInteger(altPort) && altPort >= 1 && altPort <= 65535,
        `实际绑定辅助端口应为有效整数，收到 ${altPort}`,
      );

      const cookie = await login(gw.base, ADMIN_EMAIL, ADMIN_PASSWORD);
      const created = await api(gw.base, 'POST', '/api/v1/networks', { body: { name: 'net-stun-alt', admissionMode: 'key', inviteMaxUses: 10 }, cookie });
      const net = created.json.data;

      const node = identity();
      const ws = await wsOpen(gw.base);
      try {
        await authNode(ws, node, { networkId: net.id, joinKey: net.joinKey, name: 'stun-node-alt' });
        const welcome = await wsJson(ws);
        assert.equal(welcome.status, 'authorized');
        assert.deepEqual(welcome.stun, { primaryPort: gw.udpPorts.primaryPort, altPort });
        assert.ok(
          Number.isInteger(welcome.stun.altPort) && welcome.stun.altPort >= 1 && welcome.stun.altPort <= 65535,
          `welcome.stun.altPort 应为有效整数，收到 ${welcome.stun.altPort}`,
        );
      } finally {
        ws.close();
        await wsClosed(ws);
      }
    } finally {
      await gw.close();
    }
  });
});

// ---------------------------------------------------------------- UDP 启动窗口安全（PC-01a fix1）

describe('UDP 启动窗口：回调安全与端口就绪时序', () => {
  test('hub 已建、端口未就绪时回调拒绝准入且无副作用；bind 完成后 welcome 才带真实端口', async () => {
    // 与 main.ts 同型的组装（fix1 形态：hub 先建、UDP 回调恒转发已初始化的 hub、
    // 真实端口经供给器在 bind 完成后才对 welcome 可见）。主口绑成即可投递 UDP 事件，
    // 「主口已绑、辅助口未完成」的启动窗口无法从外部冻结——这里用同一危险状态
    // （hub 在、端口供给器仍返回 null）直接调用初始回调验证安全性，仅调回调、
    // 不发任何数据包。
    const store = new SqliteStore({ path: path.join(makeDataDir(), 'gateway.sqlite') });
    const masterKey = deriveMasterKeyFromSecret('pc-01a-fix1');
    await store.ensureBootstrapAdmin({ email: ADMIN_EMAIL, password: ADMIN_PASSWORD });
    let boundPorts = null;
    const hub = new PeerWsHub({ store, masterKey, rateTickMs: null, flushMs: null, stunPorts: () => boundPorts });
    const admitProbe = (networkId, nodeId, publicKeyHex) => hub.admitStunProbe(networkId, nodeId, publicKeyHex);
    const lanEndpointsLookup = (networkId, nodeId) => hub.getLanEndpoints(networkId, nodeId);
    const onNatDetected = (record) => hub.applyNatObservation(record);
    const udp = new UdpStunService({
      primaryPort: 0,
      altPort: null,
      host: '127.0.0.1',
      admitProbe,
      lanEndpointsLookup,
      onNatDetected,
    });
    const server = createGatewayApiServer({ store, masterKey, runtime: hub, hooks: hub.hooks, topology: hub });
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', resolve);
    });
    hub.attach(server);
    const base = `http://127.0.0.1:${server.address().port}`;
    let ws = null;
    try {
      // ---- 启动窗口（bind 前，端口供给器仍为 null）：回调必须安全且无业务副作用 ----
      assert.equal(
        admitProbe('0123456789abcdef', 'abcd1234', 'aa'.repeat(32)),
        null,
        '未就绪窗口必须明确拒绝准入（null），不得退回无准入 standalone 放行',
      );
      assert.deepEqual(lanEndpointsLookup('0123456789abcdef', 'abcd1234'), []);
      onNatDetected({
        networkId: '0123456789abcdef',
        nodeId: 'abcd1234',
        natType: 'cone',
        reflexiveIp: '127.0.0.1',
        reflexivePort: 40001,
        serverPortRole: 'primary',
      });
      await hub.flushTelemetry();
      assert.deepEqual(await store.listMembers('0123456789abcdef'), [], '窗口内的 NAT 通知不得落任何成员业务状态');

      // ---- 正常 bind 生命周期：真实绑定完成后端口才经供给器可见 ----
      boundPorts = await udp.bind();
      assert.ok(
        Number.isInteger(boundPorts.primaryPort) && boundPorts.primaryPort >= 1 && boundPorts.primaryPort <= 65535,
        `bind 结果应为有效端口，收到 ${boundPorts.primaryPort}`,
      );

      const cookie = await login(base, ADMIN_EMAIL, ADMIN_PASSWORD);
      const created = await api(base, 'POST', '/api/v1/networks', { body: { name: 'net-fix1', admissionMode: 'key', inviteMaxUses: 10 }, cookie });
      const net = created.json.data;
      const node = identity();
      ws = await wsOpen(base);
      await authNode(ws, node, { networkId: net.id, joinKey: net.joinKey, name: 'fix1-node' });
      const welcome = await wsJson(ws);
      assert.equal(welcome.status, 'authorized');
      assert.deepEqual(welcome.stun, { primaryPort: boundPorts.primaryPort, altPort: null });
    } finally {
      if (ws !== null) {
        ws.close();
        await wsClosed(ws);
      }
      await hub.close();
      await udp.close();
      await new Promise((resolve) => {
        server.closeIdleConnections?.();
        server.closeAllConnections?.();
        server.close(() => resolve());
      });
      await store.close();
    }
  });
});

// ---------------------------------------------------------------- 生命周期

describe('无泄漏关停', () => {
  test('close() 后 HTTP 拒连、UDP 静默，重复 close 幂等', async () => {
    const gw = await startTestGateway({}, { ephemeralUdpAltPort: true });

    const alive = await fetch(gw.base + '/');
    assert.equal(alive.status, 200);
    await alive.body?.cancel();

    await gw.close();

    await assert.rejects(() => fetch(gw.base + '/'), (err) => {
      assert.ok(err instanceof Error);
      return true;
    }, '关停后 HTTP 不得再接受连接');

    const sock = await udpSocket();
    try {
      const node = identity();
      udpProbe(sock, gw.udpPorts.primaryPort, node, { networkId: '0123456789abcdef' });
      await udpSilence(sock);
    } finally {
      sock.close();
    }

    await gw.close();
  });

  test('close() 归还全部资源：store、hub、udp、server 逐层收尾不悬挂', async () => {
    const gw = await startTestGateway({}, { ephemeralUdpAltPort: true });
    const startedAt = Date.now();
    await gw.close();
    const elapsed = Date.now() - startedAt;
    assert.ok(elapsed < 3000, `close() 不应悬挂（耗时 ${elapsed}ms）`);
  });
});

// ---------------------------------------------------------------- PC-19 第二片：停止接收后补末批与有界退出
// 契约：close 先停止 WS/UDP 摄入与周期写入，再经第一片的同一串行 flush 入口
// 补末批（追平在途轮/合并尾轮，并有界收尾写库在途期间到达的少量新增），最后
// 才关 store；写失败/存储不响应时在墙钟预算内如实拒绝、报告未确认累计、停净
// 自有资源；重复/并发 close 共享同一真实结果。真实 SIGTERM 进程退出码与重开
// 数据库证据在 test/pc19-shutdown.test.mjs 的受控子进程里验证。

describe('PC-19 第二片：停止接收后补末批与有界退出', () => {
  /**
   * 驱动少量真实中转流量：REST 建网（key 模式）+ 两节点入网 + 一帧 A→B 并确认
   * 到达 B。返回 { net, a, b, sentBytes }——pendingRelayBytes 此时应含 sentBytes，
   * 且周期刷盘（5s）远未到点，构成「关停前已接收但尚未落库」的场景。
   */
  async function driveRelayTraffic(gw) {
    const cookie = await login(gw.base, ADMIN_EMAIL, ADMIN_PASSWORD);
    const created = await api(gw.base, 'POST', '/api/v1/networks', {
      body: { name: 'pc19-shutdown-net', admissionMode: 'key', inviteMaxUses: 10 },
      cookie,
    });
    assert.equal(created.status, 200, JSON.stringify(created.json));
    const net = created.json.data;
    const a = identity();
    const b = identity();
    const wsA = await wsOpen(gw.base);
    await authNode(wsA, a, { networkId: net.id, joinKey: net.joinKey });
    assert.equal((await wsJson(wsA)).status, 'authorized');
    const wsB = await wsOpen(gw.base);
    await authNode(wsB, b, { networkId: net.id, joinKey: net.joinKey });
    assert.equal((await wsJson(wsB)).status, 'authorized');
    assert.equal((await wsJson(wsB)).type, 'punch-coordinate');
    assert.equal((await wsJson(wsA)).type, 'peer-joined');
    assert.equal((await wsJson(wsA)).type, 'punch-coordinate');

    const header = Buffer.alloc(28);
    header.writeUInt16BE(0x5a52, 0);
    header.writeUInt8(0x01, 2);
    header.writeUInt8(3, 3);
    header.write(a.nodeId, 4, 'hex');
    header.write(b.nodeId, 8, 'hex');
    header.writeUInt32BE(1, 12);
    header.writeBigUInt64BE(1n, 16);
    header.writeUInt32BE(0, 24);
    const frameBuf = Buffer.concat([header, crypto.randomBytes(32 + 16)]);
    wsA.send(frameBuf);
    const receivedAtB = await wsJson(wsB);
    assert.ok(receivedAtB.__raw !== undefined, 'B 应收到二进制帧');
    return { net, a, b, sentBytes: frameBuf.length };
  }

  /** 重开同一 sqlite 文件（openStore 用 dataDir/gateway.sqlite）读回成员行 */
  async function reopenMemberRow(dataDir, netId, nodeId) {
    const reopened = new SqliteStore({ path: path.join(dataDir, 'gateway.sqlite') });
    try {
      return (await reopened.listMembers(netId)).find((m) => m.nodeId === nodeId);
    } finally {
      await reopened.close();
    }
  }

  test('尚未周期落库的流量经 close 补末批：重开数据库读回最终累计', async () => {
    const gw = await startGateway(makeConfig(), { closeBudgetMs: 5000 });
    try {
      const { net, a, sentBytes } = await driveRelayTraffic(gw);
      assert.ok(gw.hub.limiter.pendingRelayBytes(net.id, a.nodeId) >= sentBytes, '中转字节应进待刷盘累计');
      await gw.close();
      const row = await reopenMemberRow(gw.config.dataDir, net.id, a.nodeId);
      assert.equal(row.cumulativeRelayBytes, sentBytes, '末批必须在关 store 前落库');
      assert.ok(row.lastSeenAt !== null, '末批应携带 lastSeenAt');
    } finally {
      await gw.close().catch(() => {});
    }
  });

  test('慢写在途时 close：关停前追加的数据经后续轮串行落库，不重复计数', async () => {
    const held = [];
    let holdWrites = false;
    const original = SqliteStore.prototype.flushMemberTelemetry;
    SqliteStore.prototype.flushMemberTelemetry = async function (updates) {
      if (holdWrites && updates.length > 0) {
        await new Promise((resolve) => held.push(resolve));
      }
      return original.call(this, updates);
    };
    let gw;
    try {
      gw = await startGateway(makeConfig(), { closeBudgetMs: 10_000 });
      const { net, a, sentBytes } = await driveRelayTraffic(gw);
      // 关停前已接收的 NAT 观测（close 开始后的观测会被 closed 闸拒收——
      // 由「关闭开始后新 NAT 观测不再接纳」用例单独钉住）
      gw.hub.applyNatObservation({
        networkId: net.id,
        nodeId: a.nodeId,
        natType: 'cone',
        reflexiveIp: '10.9.9.9',
        reflexivePort: 40001,
        serverPortRole: 'primary',
      });
      holdWrites = true; // 扣住第一轮末批
      const closing = gw.close();
      await new Promise((resolve) => setImmediate(resolve));
      // 关停在途期间追加的字节（对停摄入窗口内尾量的建模）由后续轮串行落库
      gw.hub.limiter.tryRelay({ networkId: net.id, nodeId: a.nodeId, peerNodeId: 'bbbbbbbb' }, 50, 4096);
      holdWrites = false;
      for (const release of held.splice(0)) release();
      await closing;
      const row = await reopenMemberRow(gw.config.dataDir, net.id, a.nodeId);
      assert.equal(row.cumulativeRelayBytes, sentBytes + 50, '两轮串行各落一次，不重计');
      assert.equal(row.lastIp, '10.9.9.9', '追加的 NAT 观测落库');
      assert.equal(row.natType, 'cone');
    } finally {
      SqliteStore.prototype.flushMemberTelemetry = original;
      if (gw !== undefined) await gw.close().catch(() => {});
    }
  });

  test('flush 失败时 close 降级打印 warning 并正常返回，资源停净，并发 close 共享同一完成', async () => {
    let failNext = false;
    const original = SqliteStore.prototype.flushMemberTelemetry;
    const origWarn = console.warn;
    const warnings = [];
    console.warn = (...args) => warnings.push(args.map(String).join(' '));
    SqliteStore.prototype.flushMemberTelemetry = async function (updates) {
      if (failNext && updates.length > 0) {
        failNext = false;
        throw new Error('controlled pc19 close flush failure');
      }
      return original.call(this, updates);
    };
    let gw;
    try {
      gw = await startGateway(makeConfig(), { closeBudgetMs: 5000 });
      const { net, a } = await driveRelayTraffic(gw);
      failNext = true;
      const first = gw.close();
      const second = gw.close(); // 并发调用：共享同一关闭 Promise
      await Promise.all([first, second]);
      assert.ok(
        warnings.some((line) => /final telemetry flush incomplete/i.test(line) && /unconfirmed/i.test(line)),
        `flush 失败时必须打印包含未确认信息的 warning，实际：${JSON.stringify(warnings)}`,
      );
      await assert.rejects(() => fetch(gw.base + '/'), undefined, '关停后资源停净：HTTP 拒连');
      assert.ok(gw.hub.limiter.pendingRelayBytes(net.id, a.nodeId) > 0, '失败后待写累计不得被误清零');
    } finally {
      console.warn = origWarn;
      SqliteStore.prototype.flushMemberTelemetry = original;
      if (gw !== undefined) await gw.close().catch(() => {});
    }
  });

  test('存储不响应时 close 在预算内打告警日志并正常结束（不因遥测挂起阻塞关停）', async () => {
    // 受控永不完成的写：刻意不解扣——解扣会对已关 store 触发迟到拒绝；
    // 挂起的 promise 无定时器/无 I/O，不阻碍测试进程退出
    let holdForever = false;
    let flushCallsDuringClose = 0;
    const original = SqliteStore.prototype.flushMemberTelemetry;
    const origWarn = console.warn;
    const warnings = [];
    console.warn = (...args) => warnings.push(args.map(String).join(' '));
    SqliteStore.prototype.flushMemberTelemetry = async function (updates) {
      if (holdForever && updates.length > 0) {
        flushCallsDuringClose += 1;
        await new Promise(() => {});
      }
      return original.call(this, updates);
    };
    let gw;
    try {
      gw = await startGateway(makeConfig(), { closeBudgetMs: 2000, telemetryCloseBudgetMs: 220, abortStepBudgetMs: 180 });
      await driveRelayTraffic(gw);
      holdForever = true;
      const startedAt = Date.now();
      await gw.close();
      const elapsed = Date.now() - startedAt;
      assert.ok(elapsed < 2000, `close 必须在预算内有界完成（耗时 ${elapsed}ms）`);
      assert.equal(flushCallsDuringClose, 1, '遥测预算充足时必须实际进入末批刷盘再触发超时');
      const timeoutWarning = warnings.find(
        (line) =>
          /final telemetry flush incomplete/i.test(line) &&
          /exceeded\s+(\d+)ms shutdown telemetry budget/i.test(line) &&
          /unconfirmed:\s*[1-9]\d*\s*bytes across\s*[1-9]\d*\s*members/i.test(line),
      );
      assert.ok(
        timeoutWarning,
        `遥测超时时必须打印包含超时预算与未确认信息的 warning，实际：${JSON.stringify(warnings)}`,
      );
      const matchedBudget = timeoutWarning.match(/exceeded\s+(\d+)ms shutdown telemetry budget/i);
      const observedBudgetMs = Number(matchedBudget[1]);
      assert.ok(
        observedBudgetMs > 0 && observedBudgetMs <= 220,
        `遥测超时告警中的预算应落在 (0, 220]ms 内，实际：${observedBudgetMs}ms`,
      );
      assert.ok(
        !warnings.some((line) => /exhausted before final flush/i.test(line)),
        `遥测预算充足时不得走提前耗尽跳过分支，实际：${JSON.stringify(warnings)}`,
      );
      await assert.rejects(() => fetch(gw.base + '/'), undefined, '关停后资源停净：HTTP 拒连');
    } finally {
      console.warn = origWarn;
      SqliteStore.prototype.flushMemberTelemetry = original;
      if (gw !== undefined) await gw.close().catch(() => {});
    }
  });

  test('wss.close() 存在前置延迟时末批遥测扣除已耗时间并在总预算内告警放行', async () => {
    let holdForever = false;
    let flushCallsDuringClose = 0;
    const originalFlush = SqliteStore.prototype.flushMemberTelemetry;
    const origWarn = console.warn;
    const origPerfNow = performance.now;
    const warnings = [];
    console.warn = (...args) => warnings.push(args.map(String).join(' '));
    SqliteStore.prototype.flushMemberTelemetry = async function (updates) {
      if (holdForever && updates.length > 0) {
        flushCallsDuringClose += 1;
        await new Promise(() => {});
      }
      return originalFlush.call(this, updates);
    };
    let gw;
    try {
      gw = await startGateway(makeConfig(), { closeBudgetMs: 2000, telemetryCloseBudgetMs: 220, abortStepBudgetMs: 180 });
      await driveRelayTraffic(gw);
      let fakeNow = Math.trunc(origPerfNow.call(performance));
      performance.now = () => fakeNow;
      const origWssClose = gw.hub.wss.close.bind(gw.hub.wss);
      gw.hub.wss.close = (cb) => {
        // 受控时钟推进 140ms：精确验证前置耗时扣减（220 - 140 = 80ms），避免受 CI 调度抖动影响
        fakeNow += 140;
        origWssClose(cb);
      };
      holdForever = true;
      const startedAt = Date.now();
      await gw.close();
      performance.now = origPerfNow;
      const elapsed = Date.now() - startedAt;
      assert.ok(elapsed < 2000, `扣除 wss.close() 延迟后仍须在总预算内完成（耗时 ${elapsed}ms）`);
      assert.equal(flushCallsDuringClose, 1, '扣除前置耗时后仍有剩余遥测预算，必须实际进入末批刷盘');
      const timeoutWarning = warnings.find(
        (line) =>
          /final telemetry flush incomplete/i.test(line) &&
          /exceeded\s+(\d+)ms shutdown telemetry budget/i.test(line) &&
          /unconfirmed:\s*[1-9]\d*\s*bytes across\s*[1-9]\d*\s*members/i.test(line),
      );
      assert.ok(
        timeoutWarning,
        `扣除延迟后超时必须打印包含超时预算与未确认信息的 warning，实际：${JSON.stringify(warnings)}`,
      );
      const matchedBudget = timeoutWarning.match(/exceeded\s+(\d+)ms shutdown telemetry budget/i);
      assert.equal(
        Number(matchedBudget[1]),
        80,
        `末批遥测预算须精确扣除 140ms 前置耗时（220 - 140 = 80ms），实际告警：${timeoutWarning}`,
      );
      assert.ok(
        !warnings.some((line) => /exhausted before final flush/i.test(line)),
        `扣除前置耗时后剩余预算为正，不得走提前耗尽跳过分支，实际：${JSON.stringify(warnings)}`,
      );
      await assert.rejects(() => fetch(gw.base + '/'), undefined, '关停后资源停净：HTTP 拒连');
    } finally {
      performance.now = origPerfNow;
      console.warn = origWarn;
      SqliteStore.prototype.flushMemberTelemetry = originalFlush;
      if (gw !== undefined) await gw.close().catch(() => {});
    }
  });

  test('wss.close() 耗尽遥测截止时间时直接记录未确认告警并跳过等待放行后续关停', async () => {
    let flushCallsDuringClose = 0;
    let trackFlush = false;
    const originalFlush = SqliteStore.prototype.flushMemberTelemetry;
    const origWarn = console.warn;
    const warnings = [];
    console.warn = (...args) => warnings.push(args.map(String).join(' '));
    SqliteStore.prototype.flushMemberTelemetry = async function (updates) {
      if (trackFlush && updates.length > 0) {
        flushCallsDuringClose += 1;
        await new Promise(() => {});
      }
      return originalFlush.call(this, updates);
    };
    let gw;
    try {
      gw = await startGateway(makeConfig(), { closeBudgetMs: 2000, telemetryCloseBudgetMs: 150, abortStepBudgetMs: 180 });
      await driveRelayTraffic(gw);
      const origWssClose = gw.hub.wss.close.bind(gw.hub.wss);
      gw.hub.wss.close = (cb) => {
        // 超过 150ms 遥测上限，同时留足约 1800ms 尾段预算给 UDP、HTTP 与 store 关停
        setTimeout(() => origWssClose(cb), 200);
      };
      trackFlush = true;
      const startedAt = Date.now();
      await gw.close();
      const elapsed = Date.now() - startedAt;
      assert.ok(elapsed < 2000, `耗尽遥测截止时间时须立即放行并在总预算内完成（耗时 ${elapsed}ms）`);
      assert.equal(flushCallsDuringClose, 0, '遥测剩余预算 <= 0 时不得再发起阻塞刷盘');
      assert.ok(
        warnings.some(
          (line) =>
            /final telemetry flush incomplete/i.test(line) &&
            /exhausted before final flush/i.test(line) &&
            /unconfirmed:\s*[1-9]\d*\s*bytes across\s*[1-9]\d*\s*members/i.test(line),
        ),
        `剩余预算耗尽必须记录包含未确认字节与成员数的 warning，实际：${JSON.stringify(warnings)}`,
      );
      await assert.rejects(() => fetch(gw.base + '/'), undefined, '关停后资源停净：HTTP 拒连');
    } finally {
      console.warn = origWarn;
      SqliteStore.prototype.flushMemberTelemetry = originalFlush;
      if (gw !== undefined) await gw.close().catch(() => {});
    }
  });

  test('空闲 hub 关停且遥测预算耗尽时静默返回不打告警日志', async () => {
    const origWarn = console.warn;
    const warnings = [];
    console.warn = (...args) => warnings.push(args.map(String).join(' '));
    let gw;
    try {
      gw = await startGateway(makeConfig(), { closeBudgetMs: 2000, telemetryCloseBudgetMs: 150, abortStepBudgetMs: 180 });
      const origWssClose = gw.hub.wss.close.bind(gw.hub.wss);
      gw.hub.wss.close = (cb) => {
        setTimeout(() => origWssClose(cb), 200);
      };
      await gw.close();
      assert.equal(
        warnings.filter((line) => /final telemetry flush incomplete/i.test(line)).length,
        0,
        `无待刷遥测且无在途 flush 时不应输出未完成刷盘告警，实际：${JSON.stringify(warnings)}`,
      );
      await assert.rejects(() => fetch(gw.base + '/'), undefined, '关停后资源停净：HTTP 拒连');
    } finally {
      console.warn = origWarn;
      if (gw !== undefined) await gw.close().catch(() => {});
    }
  });

  test('telemetryCloseBudgetMs 钳制上下限与缺省/非有限回退遵循 [0, floor(closeBudgetMs * 0.5)]', async () => {
    const cases = [
      { label: '缺省回退 50%', options: { closeBudgetMs: 1000 }, expectedMs: 500 },
      { label: 'NaN 回退 50%', options: { closeBudgetMs: 1000, telemetryCloseBudgetMs: Number.NaN }, expectedMs: 500 },
      { label: 'Infinity 回退 50%', options: { closeBudgetMs: 1000, telemetryCloseBudgetMs: Number.POSITIVE_INFINITY }, expectedMs: 500 },
      { label: '-Infinity 回退 50%', options: { closeBudgetMs: 1000, telemetryCloseBudgetMs: Number.NEGATIVE_INFINITY }, expectedMs: 500 },
      { label: '负值钳制至 0', options: { closeBudgetMs: 1000, telemetryCloseBudgetMs: -50 }, expectedMs: 0 },
      { label: '超上限钳制至 50%', options: { closeBudgetMs: 1000, telemetryCloseBudgetMs: 9999 }, expectedMs: 500 },
      { label: '显式区间内取值生效', options: { closeBudgetMs: 1000, telemetryCloseBudgetMs: 180 }, expectedMs: 180 },
    ];
    const origPerfNow = performance.now;
    try {
      for (const tc of cases) {
        const gw = await startGateway(makeConfig(), tc.options);
        try {
          const fakeNow = Math.trunc(origPerfNow.call(performance));
          performance.now = () => fakeNow;
          let observedBudgetMs = null;
          const origHubClose = gw.hub.close.bind(gw.hub);
          gw.hub.close = (opts) => {
            observedBudgetMs = opts.telemetryDeadlineMs - fakeNow;
            return origHubClose(opts);
          };
          await gw.close();
          performance.now = origPerfNow;
          assert.equal(observedBudgetMs, tc.expectedMs, `${tc.label}：期望 ${tc.expectedMs}ms，实际 ${observedBudgetMs}ms`);
        } finally {
          performance.now = origPerfNow;
          await gw.close().catch(() => {});
        }
      }
    } finally {
      performance.now = origPerfNow;
    }
  });

  test('已接收的 NAT 观测随末批持久化（重开读回 lastIp/natType）', async () => {
    const gw = await startGateway(makeConfig(), { closeBudgetMs: 5000 });
    try {
      const { net, a, sentBytes } = await driveRelayTraffic(gw);
      gw.hub.applyNatObservation({
        networkId: net.id,
        nodeId: a.nodeId,
        natType: 'cone',
        reflexiveIp: '10.7.7.7',
        reflexivePort: 40001,
        serverPortRole: 'primary',
      });
      await gw.close();
      const row = await reopenMemberRow(gw.config.dataDir, net.id, a.nodeId);
      assert.equal(row.cumulativeRelayBytes, sentBytes);
      assert.equal(row.lastIp, '10.7.7.7', '关闭前已接收的 NAT 观测必须在末批落库');
      assert.equal(row.natType, 'cone');
    } finally {
      await gw.close().catch(() => {});
    }
  });

  test('关闭开始后新 NAT 观测不再接纳：末批只确认关闭前已接收的数据', async () => {
    const held = [];
    let holdWrites = false;
    const original = SqliteStore.prototype.flushMemberTelemetry;
    SqliteStore.prototype.flushMemberTelemetry = async function (updates) {
      if (holdWrites && updates.length > 0) {
        await new Promise((resolve) => held.push(resolve));
      }
      return original.call(this, updates);
    };
    let gw;
    try {
      gw = await startGateway(makeConfig(), { closeBudgetMs: 10_000 });
      const { net, a, sentBytes } = await driveRelayTraffic(gw);
      // 关闭前已接收的观测（必须在末批落库）
      gw.hub.applyNatObservation({
        networkId: net.id,
        nodeId: a.nodeId,
        natType: 'cone',
        reflexiveIp: '10.0.0.1',
        reflexivePort: 40001,
        serverPortRole: 'primary',
      });
      holdWrites = true; // 扣住第一轮末批，制造「close 已开始」的窗口
      const closing = gw.close();
      await new Promise((resolve) => setImmediate(resolve));
      // 模拟在途回调此刻才送达的新观测：close 已开始，必须拒收——不进待写、不落库
      gw.hub.applyNatObservation({
        networkId: net.id,
        nodeId: a.nodeId,
        natType: 'symmetric',
        reflexiveIp: '10.0.0.2',
        reflexivePort: 40002,
        serverPortRole: 'primary',
      });
      assert.equal(
        gw.hub.pendingTelemetrySummary().natObservations,
        1,
        'close 开始后只保留关闭前那条观测，新观测不得进入待写',
      );
      holdWrites = false;
      for (const release of held.splice(0)) release();
      await closing;
      assert.equal(gw.hub.pendingTelemetrySummary().natObservations, 0, '末批确认后无待确认观测');
      const row = await reopenMemberRow(gw.config.dataDir, net.id, a.nodeId);
      assert.equal(row.lastIp, '10.0.0.1', '末批只携带关闭前已接收的观测');
      assert.equal(row.natType, 'cone');
      assert.equal(row.cumulativeRelayBytes, sentBytes);
    } finally {
      SqliteStore.prototype.flushMemberTelemetry = original;
      if (gw !== undefined) await gw.close().catch(() => {});
    }
  });

  test('仅 NAT 的批次写失败时 close 降级打印 warning 并保留待确认观测', async () => {
    let failNatOnly = false;
    const original = SqliteStore.prototype.flushMemberTelemetry;
    const origWarn = console.warn;
    const warnings = [];
    console.warn = (...args) => warnings.push(args.map(String).join(' '));
    SqliteStore.prototype.flushMemberTelemetry = async function (updates) {
      if (failNatOnly && updates.length > 0 && updates.every((u) => u.relayBytesDelta === undefined)) {
        throw new Error('controlled pc19 nat-only flush failure');
      }
      return original.call(this, updates);
    };
    let gw;
    try {
      gw = await startGateway(makeConfig(), { closeBudgetMs: 5000 });
      const tenant = await gw.store.createUser({
        email: 'pc19-nat-only@local',
        passwordHash: TENANT_HASH,
        role: 'user',
      });
      const net = await gw.store.createNetwork({
        ownerId: tenant.id,
        name: 'pc19-nat-only',
        admissionMode: 'key',
        joinKeyEnc: 'pc19-nat-only-not-read',
        maxPeers: 8,
      });
      await gw.store.upsertMemberJoinAttempt({
        verifiedJoinKeyEnc: net.joinKeyEnc,
        networkId: net.id,
        nodeId: 'cc19cccc',
        publicKeyHex: 'cc'.repeat(32),
        joinKeyMatched: true,
      });
      gw.hub.applyNatObservation({
        networkId: net.id,
        nodeId: 'cc19cccc',
        natType: 'cone',
        reflexiveIp: '10.8.8.8',
        reflexivePort: 40001,
        serverPortRole: 'primary',
      });
      failNatOnly = true;
      await gw.close();
      assert.ok(
        warnings.some((line) => /final telemetry flush incomplete/i.test(line) && /unconfirmed/i.test(line)),
        `NAT 批次写失败时必须打印包含未确认信息的 warning，实际：${JSON.stringify(warnings)}`,
      );
      assert.ok(gw.hub.pendingTelemetrySummary().natObservations > 0, '失败后待确认观测不得被清零');
    } finally {
      console.warn = origWarn;
      SqliteStore.prototype.flushMemberTelemetry = original;
      if (gw !== undefined) await gw.close().catch(() => {});
    }
  });

  test('UDP 关闭挂死时 close 在预算内拒绝，失败兜底同样有界', async () => {
    let hangUdpClose = false;
    const original = UdpStunService.prototype.close;
    UdpStunService.prototype.close = async function () {
      if (hangUdpClose) {
        await new Promise(() => {}); // 受控永不完成（无定时器无 I/O）
      }
      return original.call(this);
    };
    let gw;
    try {
      gw = await startGateway(makeConfig(), { closeBudgetMs: 450, abortStepBudgetMs: 180 });
      hangUdpClose = true; // 第一层关停即卡点
      const startedAt = Date.now();
      const outcome = await Promise.race([
        gw.close().then(
          () => 'resolved',
          (err) => ({ err }),
        ),
        new Promise((r) => setTimeout(() => r('deadline-exceeded'), 3000)),
      ]);
      assert.notEqual(outcome, 'resolved', '卡点路径不得假称成功');
      assert.notEqual(outcome, 'deadline-exceeded', 'close 失败兜底不得无界挂起（2.5s 观察窗内必须落定）');
      assert.match(outcome.err.message, /budget|unconfirmed/, '预算耗尽必须如实拒绝');
      const elapsed = Date.now() - startedAt;
      assert.ok(elapsed < 2000, `close 失败路径必须在预算 + 清理宽限内有界结束（实测 ${elapsed}ms）`);
      await assert.rejects(() => fetch(gw.base + '/'), undefined, '失败路径资源兜底停净：HTTP 拒连');
    } finally {
      // 先还原真实 close 再有界收尾：closePromise 可能仍挂在卡点上（RED 形态），
      // 直接 await 会无界阻塞；真实 dgram socket 与 HTTP 监听句柄必须关闭，
      // 否则测试进程退不出
      UdpStunService.prototype.close = original;
      if (gw !== undefined) {
        await Promise.race([
          gw.close().catch(() => {}),
          new Promise((resolve) => setTimeout(resolve, 1500)),
        ]);
        try {
          gw.udp.primary?.close();
          gw.udp.alt?.close();
        } catch {
          /* 已关闭 */
        }
        try {
          gw.server.closeAllConnections?.();
          gw.server.close();
        } catch {
          /* 已关闭 */
        }
      }
    }
  });

  test('关停开始即停止 HTTP 新连接接收（不等末批完成）', async () => {
    const held = [];
    let holdWrites = false;
    const original = SqliteStore.prototype.flushMemberTelemetry;
    SqliteStore.prototype.flushMemberTelemetry = async function (updates) {
      if (holdWrites && updates.length > 0) {
        await new Promise((resolve) => held.push(resolve));
      }
      return original.call(this, updates);
    };
    let gw;
    try {
      gw = await startGateway(makeConfig(), { closeBudgetMs: 10_000 });
      await driveRelayTraffic(gw);
      holdWrites = true; // 扣住末批，制造「close 已开始但末批未完成」的窗口
      const closing = gw.close();
      await new Promise((resolve) => setImmediate(resolve));
      await assert.rejects(() => fetch(gw.base + '/'), undefined, '关停开始后 HTTP 必须立即拒新连接');
      holdWrites = false;
      for (const release of held.splice(0)) release();
      await closing;
    } finally {
      SqliteStore.prototype.flushMemberTelemetry = original;
      if (gw !== undefined) await gw.close().catch(() => {});
    }
  });
});

// ---------------------------------------------------------------- PC-07 部署配置播种

// 这一组不走 makeConfig 直配对象，而是走 resolveGatewayConfig（env → GatewayConfig）
// 再进 startGateway 的生产组装路径：证明环境变量里的部署配置真的进了 openStore 的
// 播种，而不是只有测试直接给 store 传 seed 才生效。
describe('PC-07 部署配置播种：resolveGatewayConfig → startGateway 生产接线（SQLite）', () => {
  /** 四个部署键的 env 形态：与 resolveGatewayConfig 的变量名一一对应 */
  function envFor(dataDir, { allowSignup, defaultMaxPeers, maxNetworksPerUser, relayRateKbps }) {
    return {
      ZR_GATEWAY_UDP_ALT_PORT: '0',
      ZR_GATEWAY_DATA_DIR: dataDir,
      ZR_GATEWAY_ADMIN_USER: ADMIN_EMAIL,
      ZR_GATEWAY_ADMIN_PASSWORD: ADMIN_PASSWORD,
      ZR_GATEWAY_ALLOW_SIGNUP: String(allowSignup),
      ZR_GATEWAY_MAX_PEERS: String(defaultMaxPeers),
      ZR_GATEWAY_MAX_NETWORKS_PER_USER: String(maxNetworksPerUser),
      ZR_GATEWAY_RELAY_RATE_KBPS: String(relayRateKbps),
    };
  }

  /** 生产解析 + 测试管线例外：四键全部走真实 env 解析，仅 HTTP 端口覆写 0（内核分配，避免与其他测试文件并发抢端口） */
  function resolveForTest(env) {
    return { ...resolveGatewayConfig(env), port: 0 };
  }

  const ENV_A = { allowSignup: true, defaultMaxPeers: 16, maxNetworksPerUser: 7, relayRateKbps: 128 };
  const ENV_B = { allowSignup: false, defaultMaxPeers: 64, maxNetworksPerUser: 50, relayRateKbps: 1048576 };
  const ENV_C = { allowSignup: false, defaultMaxPeers: 32, maxNetworksPerUser: 2, relayRateKbps: 512 };

  // GC-6b 扩展设置视图的公共段（本组测试未配 SMTP / API Key / publicUrl 的初始形态）
  const EXTENDED_SETTINGS_TAIL = {
    requireEmailVerification: false,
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
  };

  async function adminCookie(gw) {
    return login(gw.base, ADMIN_EMAIL, ADMIN_PASSWORD);
  }

  test('空库：环境配置 true/16/7/128 经生产组装播种，REST 实际读值一致', async () => {
    const gw = await startGateway(resolveForTest(envFor(makeDataDir(), ENV_A)));
    try {
      assert.equal(gw.admin.created, true);
      const cookie = await adminCookie(gw);
      const res = await api(gw.base, 'GET', '/api/v1/admin/settings', { cookie });
      assert.equal(res.status, 200, JSON.stringify(res.json));
      // GC-6b 扩展设置视图：基础 4 键 + 脱敏扩展段（响应仍无密文/哈希字段）
      assert.deepEqual(res.json.data, {
        allowSignup: true,
        maxNetworksPerUser: 7,
        defaultMaxPeers: 16,
        relayRateKbps: 128,
        ...EXTENDED_SETTINGS_TAIL,
      });
      const raw = JSON.stringify(res.json);
      assert.ok(!raw.includes('smtpConfigEnc'));
      assert.ok(!raw.includes('adminApiKeyHash'));
      assert.ok(!raw.includes('password'));
    } finally {
      await gw.close();
    }
  });

  test('控制台修改持久化后，不同环境值重启不覆盖；admin 账号保持', async () => {
    const dataDir = makeDataDir();
    const gw1 = await startGateway(resolveForTest(envFor(dataDir, ENV_A)));
    try {
      const cookie = await adminCookie(gw1);
      const patched = await api(gw1.base, 'PATCH', '/api/v1/admin/settings', {
        body: { allowSignup: false, defaultMaxPeers: 24 },
        cookie,
      });
      assert.equal(patched.status, 200, JSON.stringify(patched.json));
      assert.equal(patched.json.data.allowSignup, false);
    } finally {
      await gw1.close(); // 前半步断言失败也归还已开的 HTTP/UDP/hub/store
    }

    // 全部四个键都已持久化：env_B 与库内值处处不同，重开后必须原样保留
    const gw2 = await startGateway(resolveForTest(envFor(dataDir, ENV_B)));
    try {
      const res = await api(gw2.base, 'GET', '/api/v1/admin/settings', { cookie: await adminCookie(gw2) });
      assert.deepEqual(res.json.data, {
        allowSignup: false, // 控制台改过
        maxNetworksPerUser: 7, // ENV_A 播种值，ENV_B 的 50 不得覆盖
        defaultMaxPeers: 24, // 控制台改过
        relayRateKbps: 128, // ENV_A 播种值，ENV_B 的 1048576 不得覆盖
        ...EXTENDED_SETTINGS_TAIL,
      });
    } finally {
      await gw2.close();
    }
  });

  test('缺键逐键补齐：删掉 relay_rate_kbps 后重开，只按本轮环境补该键，其余保留', async () => {
    const dataDir = makeDataDir();
    const gw1 = await startGateway(resolveForTest(envFor(dataDir, ENV_A)));
    try {
      const cookie = await adminCookie(gw1);
      const patched = await api(gw1.base, 'PATCH', '/api/v1/admin/settings', {
        body: { maxNetworksPerUser: 5 },
        cookie,
      });
      assert.equal(patched.status, 200, JSON.stringify(patched.json));
      const created = await api(gw1.base, 'POST', '/api/v1/networks', {
        body: { name: 'pc07-net', admissionMode: 'manual' },
        cookie,
      });
      assert.equal(created.status, 200, JSON.stringify(created.json));
    } finally {
      await gw1.close(); // 前半步断言失败也归还已开的 HTTP/UDP/hub/store
    }

    // 模拟旧版本库缺键：裸开 SQLite 删掉单个设置行
    const raw = new DatabaseSync(path.join(dataDir, 'gateway.sqlite'));
    try {
      raw.prepare('DELETE FROM system_settings WHERE key = ?').run(SETTINGS_KEYS.relayRateKbps);
    } finally {
      raw.close();
    }

    const gw2 = await startGateway(resolveForTest(envFor(dataDir, ENV_C)));
    try {
      const res = await api(gw2.base, 'GET', '/api/v1/admin/settings', { cookie: await adminCookie(gw2) });
      assert.deepEqual(res.json.data, {
        allowSignup: true, // ENV_A 播种值保留（ENV_C 是 false）
        maxNetworksPerUser: 5, // 控制台改过的值保留（ENV_C 是 2）
        defaultMaxPeers: 16, // ENV_A 播种值保留（ENV_C 是 32）
        relayRateKbps: 512, // 唯一缺失的键按本轮 ENV_C 补齐
        ...EXTENDED_SETTINGS_TAIL,
      });
      // admin 与其网络在两次重开后保持（初始化逻辑不得重置业务数据）
      const nets = await api(gw2.base, 'GET', '/api/v1/networks', { cookie: await adminCookie(gw2) });
      assert.equal(nets.status, 200);
      assert.ok(
        Array.isArray(nets.json.data) && nets.json.data.some((n) => n.name === 'pc07-net'),
        `pc07-net 必须在重开后保留：${JSON.stringify(nets.json.data)}`,
      );
    } finally {
      await gw2.close();
    }
  });
});

describe('GC-10：控制台静态投递（Observation C）', () => {
  test('GET /theme-init.js 200 JS；index.html 引用 /theme-init.js、页面内零内联 <script>；CONSOLE_CSP 逐字不变', async () => {
    const gw = await startTestGateway();
    try {
      const themeRes = await fetch(gw.base + '/theme-init.js');
      assert.equal(themeRes.status, 200);
      assert.match(themeRes.headers.get('content-type') ?? '', /^text\/javascript/, 'theme-init 必须以 JS 投递');
      assert.equal(themeRes.headers.get('cache-control'), 'no-cache');
      const themeJs = await themeRes.text();
      assert.match(themeJs, /data-theme/, 'theme-init 脚本必须在渲染前写 <html data-theme>');

      const res = await fetch(gw.base + '/');
      assert.equal(res.status, 200);
      assert.equal(res.headers.get('content-type'), 'text/html; charset=utf-8');
      assert.equal(res.headers.get('content-security-policy'), CSP_EXPECTED, 'CONSOLE_CSP 必须逐字不变');
      const html = await res.text();
      assert.match(html, /<script[^>]*src="\/theme-init\.js"/, 'index.html 必须外链引用 /theme-init.js');

      // 页面内零内联 <script>：每个 script 标签都必须带 src（CSP 禁内联脚本，
      // 主题防闪走同源静态文件而不是 <script>alert(1)</script> 之类的内联块）
      const scriptTags = [...html.matchAll(/<script\b([^>]*)>/gi)].map((m) => m[1]);
      assert.ok(scriptTags.length >= 2, 'index.html 至少含 theme-init 与入口 bundle 两个外链 script');
      for (const attrs of scriptTags) {
        assert.match(attrs, /\bsrc=/, `每个 <script> 都必须外链（CSP 禁内联脚本）：${attrs}`);
      }
    } finally {
      await gw.close();
    }
  });
});

// ---------------------------------------------------------------- GT-5：原生 TLS 全栈闭环

describe('GT-5：单端口原生 TLS 热切换、HTTPS/WSS 入网与重启持久化全栈闭环', () => {
  function httpsRequestRaw(port, method, reqPath, { ca, body, cookie, headers: extraHeaders } = {}) {
    return new Promise((resolve, reject) => {
      const headers = { ...extraHeaders };
      if (cookie !== undefined) headers.cookie = cookie;
      let payload;
      if (body !== undefined) {
        payload = JSON.stringify(body);
        headers['content-type'] = 'application/json';
        headers['content-length'] = Buffer.byteLength(payload, 'utf8');
        if (headers.origin === undefined) headers.origin = `https://127.0.0.1:${port}`;
      }
      const req = https.request(
        {
          host: '127.0.0.1',
          port,
          path: reqPath,
          method,
          headers,
          ca,
          agent: false,
        },
        (res) => {
          const chunks = [];
          res.on('data', (c) => chunks.push(c));
          res.on('end', () => {
            const text = Buffer.concat(chunks).toString('utf8');
            let json = null;
            if ((res.headers['content-type'] ?? '').includes('application/json') && text.length > 0) {
              json = JSON.parse(text);
            }
            resolve({
              status: res.statusCode,
              headers: res.headers,
              text,
              json,
            });
          });
        },
      );
      req.on('error', reject);
      if (payload !== undefined) req.write(payload);
      req.end();
    });
  }

  test('冷启动 HTTP → 上传开 TLS 同口热切 HTTPS/302/426/wss:// 入网 → 热切回 HTTP → 重启持久化 HTTPS', async () => {
    fs.mkdirSync(DATA_ROOT, { recursive: true });
    const dataDir = makeDataDir();
    const certDir = path.join(makeDataDir(), 'certs');
    fs.mkdirSync(certDir, { recursive: true });
    const { cert, key } = getTestTlsPair();
    const certPem = cert.toString('utf8');
    const keyPem = key.toString('utf8');

    let gw = await startGateway(makeConfig({ dataDir, certDir }));
    try {
      const port = gw.port;
      // 1) 空目录冷启动为明文 HTTP，CONSOLE_CSP 保持逐字不变
      const home = await fetch(gw.base + '/');
      assert.equal(home.status, 200);
      assert.equal(home.headers.get('content-security-policy'), CSP_EXPECTED);

      const cookie = await login(gw.base, ADMIN_EMAIL, ADMIN_PASSWORD);
      const initialTls = await api(gw.base, 'GET', '/api/v1/admin/tls', { cookie });
      assert.equal(initialTls.status, 200);
      assert.equal(initialTls.json.data.enabled, false);
      assert.equal(initialTls.json.data.tlsActive, false);

      // 2) 上传 PEM 并开启 TLS（同端口免重启立即生效）
      const uploaded = await api(gw.base, 'PUT', '/api/v1/admin/tls/certificate', {
        body: { certPem, keyPem, enableTls: true },
        cookie,
      });
      assert.equal(uploaded.status, 200, JSON.stringify(uploaded.json));
      assert.equal(uploaded.json.data.enabled, true);
      assert.equal(uploaded.json.data.tlsActive, true);
      assert.match(uploaded.json.data.suggestedHttpsUrl ?? '', /^https:\/\/127\.0\.0\.1:/);
      assert.equal(fs.existsSync(path.join(certDir, 'fullchain.pem')), true);
      assert.equal(fs.existsSync(path.join(certDir, 'privkey.pem')), true);
      const uploadRaw = JSON.stringify(uploaded.json);
      assert.ok(!uploadRaw.includes('BEGIN '), 'TLS 响应不得泄漏 PEM 明文');
      assert.ok(!uploadRaw.includes(certDir), 'TLS 响应不得泄漏服务端绝对路径');

      // 3) 同一端口直通 HTTPS 与明文分流（302 / 426）
      const rtHttps = await httpsRequestRaw(port, 'GET', '/api/v1/admin/runtime', { ca: certPem, cookie });
      assert.equal(rtHttps.status, 200, rtHttps.text);
      assert.equal(rtHttps.json.data.tlsEnabled, true);

      const tlsHttps = await httpsRequestRaw(port, 'GET', '/api/v1/admin/tls', { ca: certPem, cookie });
      assert.equal(tlsHttps.status, 200);
      assert.equal(tlsHttps.json.data.tlsActive, true);
      assert.ok(tlsHttps.json.data.activeCert !== null);

      const plainHome = await fetch(`http://127.0.0.1:${port}/`, { redirect: 'manual' });
      assert.equal(plainHome.status, 302);
      assert.match(plainHome.headers.get('location') ?? '', /^https:\/\/127\.0\.0\.1:/);
      assert.equal(plainHome.headers.get('cache-control'), 'no-store');

      const plainApi = await api(`http://127.0.0.1:${port}`, 'GET', '/api/v1/admin/tls', { cookie });
      assert.equal(plainApi.status, 426);
      assert.equal(plainApi.json.error.code, 'TLS_REQUIRED');

      // 4) 同口 HTTPS 建网产出 ?tls=1 邀请链接，并完成 wss:// 挑战应答入网
      const netRes = await httpsRequestRaw(port, 'POST', '/api/v1/networks', {
        ca: certPem,
        cookie,
        body: { name: 'gt5-tls-net', admissionMode: 'key', inviteMaxUses: 10 },
      });
      assert.equal(netRes.status, 200, netRes.text);
      const net = netRes.json.data;
      assert.match(net.joinUri, new RegExp(`^zr-net://127\\.0\\.0\\.1:${port}/${net.id}\\?tls=1#`));

      const node = identity();
      const ws = await new Promise((resolve, reject) => {
        const client = new WebSocket(`wss://127.0.0.1:${port}/peer/v1/ws`, { ca: certPem });
        attachWsDispatcher(client);
        const timer = setTimeout(() => reject(new Error('wss open timeout')), 2000);
        client.once('open', () => {
          clearTimeout(timer);
          resolve(client);
        });
        client.once('error', (err) => {
          clearTimeout(timer);
          reject(err);
        });
      });
      try {
        await authNode(ws, node, { networkId: net.id, joinKey: net.joinKey, name: 'tls-peer' });
        const welcome = await wsJson(ws);
        assert.equal(welcome.type, 'welcome');
        assert.equal(welcome.status, 'authorized');
      } finally {
        ws.close();
        await wsClosed(ws);
      }

      // 5) 在线关闭 TLS → 同一端口立即可用明文 HTTP，再重新开启以便测重启持久化
      const offRes = await httpsRequestRaw(port, 'PATCH', '/api/v1/admin/tls', {
        ca: certPem,
        cookie,
        body: { enabled: false },
      });
      assert.equal(offRes.status, 200, offRes.text);
      assert.equal(offRes.json.data.tlsActive, false);

      const rtHttp = await api(`http://127.0.0.1:${port}`, 'GET', '/api/v1/admin/runtime', { cookie });
      assert.equal(rtHttp.status, 200);
      assert.equal(rtHttp.json.data.tlsEnabled, false);

      const backOn = await api(`http://127.0.0.1:${port}`, 'PATCH', '/api/v1/admin/tls', {
        body: { enabled: true },
        cookie,
      });
      assert.equal(backOn.status, 200);
      assert.equal(backOn.json.data.tlsActive, true);
    } finally {
      await gw.close();
    }

    // 6) 同数据目录与证书目录重启，直接以原生 HTTPS 模式启动且 CSP 不变
    const gwRestarted = await startGateway(makeConfig({ dataDir, certDir }));
    try {
      assert.ok(gwRestarted.base.startsWith('https://'));
      const homeHttps = await httpsRequestRaw(gwRestarted.port, 'GET', '/', { ca: certPem });
      assert.equal(homeHttps.status, 200);
      assert.equal(homeHttps.headers['content-security-policy'], CSP_EXPECTED);

      const plainRestartApi = await api(`http://127.0.0.1:${gwRestarted.port}`, 'GET', '/api/v1/admin/tls');
      assert.equal(plainRestartApi.status, 426);
    } finally {
      await gwRestarted.close();
    }
  });
});
