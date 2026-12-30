// PG-5 peer hub 契约测试：真实 http.Server（WS upgrade + SSE）+ 真实 UDP dgram + SqliteStore(:memory:)。
// 覆盖验收清单：挑战应答自动口令入网、无口令 pending 后 REST approve 实时放行、
// 同 nodeId 换公钥 mismatch 与 repin 恢复、双 UDP 端口区分 cone/symmetric、
// 28B+密文二进制帧原样中转与伪造 srcNodeId 丢弃、pause/DELETE 瞬间切断、
// path-report 与 /topology + SSE 实时联动、令牌桶限速与滑窗速率、deleteNetwork/disableUser 断连。
// 与其他测试相同：.mjs 直接 import 编译产物 ../dist/。
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import dgram from 'node:dgram';
import net from 'node:net';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { createCleanupStack } from '../../test/helpers/cleanup.cjs';

import { createGatewayApiServer } from '../dist/server.js';
import { SqliteStore } from '../dist/store/sqlite-store.js';
import { currentUtcYearMonth } from '../dist/store/types.js';
import { DEFAULT_ADVANCED_TUNING, DEFAULT_PEER_TUNING } from '../dist/store/advanced-tuning.js';
import { deriveMasterKeyFromSecret, encryptSecret } from '../dist/master-key.js';
import { PeerRateLimiter } from '../dist/peer-hub/rate-limiter.js';
import { RelayUsageMeter } from '../dist/peer-hub/relay-usage-meter.js';
import { formatRate } from '../dist/web/format.js';
import { UdpStunService } from '../dist/peer-hub/udp-stun.js';
import { PeerWsHub } from '../dist/peer-hub/ws-hub.js';
import WebSocket from 'ws';
import { ADMIN_EMAIL, ADMIN_PASSWORD, TENANT_EMAIL, TENANT_HASH, TENANT_PASSWORD, seedSession, waitFor } from './helpers/fixtures.mjs';

const pluginLib = process.env.ZR_TEST_PLUGIN_LIB === undefined
  ? new URL('../../lib/', import.meta.url)
  : pathToFileURL(path.resolve(process.env.ZR_TEST_PLUGIN_LIB) + path.sep);
const { classifyPunchEndpoint } = await import(new URL('peer/punch.js', pluginLib).href);

// ---------------------------------------------------------------- 节点身份（与 src/peer/crypto.ts 同一套自证明方案）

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

// 域分隔字符串与 gateway-server/src/peer-hub/peer-crypto.ts 保持一致
const authMessage = (networkId, nodeId, challengeHex, timestamp) =>
  Buffer.from(`zr-gw-auth-v1|${networkId}|${nodeId}|${challengeHex}|${timestamp}`, 'utf8');
const joinProof = (joinKey, networkId, nodeId, challengeHex) =>
  crypto
    .createHmac('sha256', Buffer.from(joinKey, 'utf8'))
    .update(Buffer.from(`zr-join-v1|${networkId}|${nodeId}|${challengeHex}`, 'utf8'))
    .digest('hex');
const stunMessage = (networkId, nodeId, nonce, timestamp) =>
  Buffer.from(`zr-stun-probe-v1|${networkId}|${nodeId}|${nonce.toLowerCase()}|${timestamp}`, 'utf8');

// ---------------------------------------------------------------- 28B 帧头 + 假密文载荷

function frame({ src, dst, type = 3, streamId = 1, seq = 1n, payloadBytes = 16, totalBytes }) {
  const header = Buffer.alloc(28);
  header.writeUInt16BE(0x5a52, 0);
  header.writeUInt8(0x01, 2);
  header.writeUInt8(type, 3);
  header.write(src, 4, 'hex');
  header.write(dst, 8, 'hex');
  header.writeUInt32BE(streamId, 12);
  header.writeBigUInt64BE(seq, 16);
  header.writeUInt32BE(0, 24);
  let rest = totalBytes !== undefined ? totalBytes - 28 : payloadBytes + 16;
  if (rest < 16) rest = 16;
  return Buffer.concat([header, crypto.randomBytes(rest - 16), crypto.randomBytes(16)]);
}

// ---------------------------------------------------------------- WS 客户端工具

/**
 * 连接建立即挂分发器：服务端的 challenge 在 upgrade 握手同一批数据里到达，
 * 若等 open 事件之后再挂 message 监听，首帧会在无监听者时被静默丢弃。
 * 文本/二进制分双队列缓冲，读取时先耗队列再登记等待者。
 */
function attachWsDispatcher(ws) {
  ws.__textQueue = [];
  ws.__binaryQueue = [];
  ws.__textWaiters = [];
  ws.__binaryWaiters = [];
  ws.__arrivalCount = 0;
  ws.__closed = false;
  ws.on('close', () => {
    ws.__closed = true;
  });
  ws.on('message', (data, isBinary) => {
    ws.__arrivalCount += 1;
    const buf = Buffer.from(data);
    if (isBinary) {
      const waiter = ws.__binaryWaiters.shift();
      if (waiter !== undefined) waiter(buf);
      else ws.__binaryQueue.push(buf);
      return;
    }
    let json;
    try { json = JSON.parse(buf.toString('utf8')); } catch { json = { __raw: buf.toString('utf8') }; }
    const waiter = ws.__textWaiters.shift();
    if (waiter !== undefined) waiter(json);
    else ws.__textQueue.push(json);
  });
}

function wsOpen(base, path = '/peer/v1/ws') {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(base.replace(/^http/, 'ws') + path);
    attachWsDispatcher(ws);
    const timer = setTimeout(() => reject(new Error('ws open timeout')), 2000);
    ws.once('open', () => { clearTimeout(timer); resolve(ws); });
    ws.once('error', (err) => { clearTimeout(timer); reject(err); });
  });
}

/** 等待下一条 Text JSON 消息（先取缓冲队列，再登记等待者） */
function wsJson(ws, { timeoutMs = 2000 } = {}) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('ws message timeout')), timeoutMs);
    const deliver = (json) => { clearTimeout(timer); resolve(json); };
    if (ws.__textQueue.length > 0) deliver(ws.__textQueue.shift());
    else ws.__textWaiters.push(deliver);
  });
}

/** 等待下一条二进制消息 */
function wsBinary(ws, { timeoutMs = 2000 } = {}) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('ws binary timeout')), timeoutMs);
    const deliver = (buf) => { clearTimeout(timer); resolve(buf); };
    if (ws.__binaryQueue.length > 0) deliver(ws.__binaryQueue.shift());
    else ws.__binaryWaiters.push(deliver);
  });
}

/** 断言窗口期内一条消息都没有（文本与二进制都算，含已缓冲的） */
function wsSilence(ws, ms = 80) {
  return new Promise((resolve, reject) => {
    if (ws.__textQueue.length > 0 || ws.__binaryQueue.length > 0) {
      reject(new Error(`expected silence, got queued messages: ${JSON.stringify(ws.__textQueue[0]) ?? ''}`));
      return;
    }
    const before = ws.__arrivalCount;
    const timer = setTimeout(() => {
      if (ws.__arrivalCount !== before) reject(new Error('expected silence, got a message'));
      else resolve();
    }, ms);
  });
}

/** 等待一次 WS ping/pong 往返：TCP 顺序保证此前发送的帧已先到达，返回后可检查队列是否为空。 */
function wsPongBarrier(ws) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      ws.off('pong', onPong);
      reject(new Error('ws pong timeout'));
    }, 2000);
    const onPong = () => {
      clearTimeout(timer);
      resolve();
    };
    ws.once('pong', onPong);
    ws.ping();
  });
}

function wsClosed(ws, { timeoutMs = 2000 } = {}) {
  return new Promise((resolve, reject) => {
    if (ws.__closed) { resolve(); return; } // close 可能已在上一拍同步触发过
    const timer = setTimeout(() => reject(new Error('ws close timeout')), timeoutMs);
    ws.once('close', () => { clearTimeout(timer); resolve(); });
  });
}

function wsSendJson(ws, obj) {
  ws.send(JSON.stringify(obj));
}

/**
 * 走完挑战应答：读 challenge、（可选）算 join key 证明、签名 auth 上送。
 * 返回收到的 challenge 消息；后续 welcome 由调用方读。
 */
async function authNode(ws, node, { networkId, joinKey, name, lanEndpoints = [], timestamp = Date.now(), omitProof = false, badSignature = false, badIdentity = false, pauseHold = false, reconnect = false, pluginVersion, recommendedGatewayVersion, wireCompatLevel, minRequiredWireCompatLevel, runtimeId } = {}) {
  const challenge = await wsJson(ws);
  assert.equal(challenge.type, 'challenge');
  assert.match(challenge.challengeHex, /^[0-9a-f]{64}$/);
  const presentedNodeId = badIdentity ? 'deadbeef' : node.nodeId;
  const message = authMessage(networkId, presentedNodeId, challenge.challengeHex, timestamp);
  const signatureHex = badSignature
    ? 'ff'.repeat(64)
    : edSign(node.privateKeyHex, node.publicKeyHex, runtimeId === undefined ? message : Buffer.concat([message, Buffer.from('|' + runtimeId)]));
  const auth = {
    type: 'auth',
    networkId,
    nodeId: presentedNodeId,
    publicKeyHex: node.publicKeyHex,
    name: name ?? `node-${presentedNodeId}`,
    lanEndpoints,
    timestamp,
    signatureHex,
  };
  if (joinKey !== undefined && !omitProof) {
    auth.joinKeyProofHex = joinProof(joinKey, networkId, presentedNodeId, challenge.challengeHex);
  }
  if (pauseHold) auth.pauseHold = true;
  if (reconnect) auth.reconnect = true;
  if (runtimeId !== undefined) auth.runtimeId = runtimeId;
  if (pluginVersion !== undefined) auth.pluginVersion = pluginVersion;
  if (recommendedGatewayVersion !== undefined) auth.recommendedGatewayVersion = recommendedGatewayVersion;
  if (wireCompatLevel !== undefined) auth.wireCompatLevel = wireCompatLevel;
  if (minRequiredWireCompatLevel !== undefined) auth.minRequiredWireCompatLevel = minRequiredWireCompatLevel;
  wsSendJson(ws, auth);
  return challenge;
}

function peerViewShape(view) {
  assert.equal(typeof view.nodeId, 'string');
  assert.equal(typeof view.natType, 'string');
  assert.ok(Array.isArray(view.lanEndpoints));
  assert.match(view.publicKeyHex, /^[0-9a-f]{64}$/, 'peer 视图必须携带对端公钥');
  assert.ok('name' in view && 'reflexiveEndpoint' in view);
}

// ---------------------------------------------------------------- UDP 探测工具

async function udpSocket() {
  return new Promise((resolve, reject) => {
    const sock = dgram.createSocket('udp4');
    sock.once('error', reject);
    sock.bind(0, '127.0.0.1', () => { sock.removeAllListeners('error'); resolve(sock); });
  });
}

function udpProbe(sock, port, node, { networkId, nonce = 'aa01', timestamp = Date.now(), signIt = true, host = '127.0.0.1' } = {}) {
  const msg = {
    type: 'stun-probe',
    networkId,
    nodeId: node.nodeId,
    publicKeyHex: node.publicKeyHex,
    nonce,
    timestamp,
    signatureHex: signIt ? edSign(node.privateKeyHex, node.publicKeyHex, stunMessage(networkId, node.nodeId, nonce, timestamp)) : 'ff'.repeat(64),
  };
  sock.send(Buffer.from(JSON.stringify(msg)), port, host);
}

function udpRecv(sock, { timeoutMs = 800 } = {}) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('udp reply timeout')), timeoutMs);
    const onMsg = (buf) => {
      clearTimeout(timer);
      sock.off('message', onMsg);
      try { resolve(JSON.parse(buf.toString('utf8'))); } catch (err) { reject(err); }
    };
    sock.on('message', onMsg);
  });
}

function udpSilence(sock, ms = 300) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { sock.off('message', onMsg); resolve(); }, ms);
    const onMsg = (buf) => {
      clearTimeout(timer);
      sock.off('message', onMsg);
      reject(new Error(`expected no udp reply, got ${buf.toString('utf8')}`));
    };
    sock.on('message', onMsg);
  });
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// ---------------------------------------------------------------- 裸 TCP WS 客户端（恶意形态：握完手不回 close 帧）

/** 客户端 → 服务端的帧必须带掩码（RFC6455）；payload < 64KB */
function encodeClientFrame(opcode, payload) {
  const mask = crypto.randomBytes(4);
  let header;
  if (payload.length < 126) {
    header = Buffer.from([0x80 | opcode, 0x80 | payload.length]);
  } else {
    header = Buffer.alloc(4);
    header[0] = 0x80 | opcode;
    header[1] = 0x80 | 126;
    header.writeUInt16BE(payload.length, 2);
  }
  const masked = Buffer.alloc(payload.length);
  for (let i = 0; i < payload.length; i++) masked[i] = payload[i] ^ mask[i & 3];
  return Buffer.concat([header, mask, masked]);
}

/** 裸 TCP WebSocket 客户端：完整握手、收发帧，但收到 close 帧后装死不回应 */
async function rawWsConnect(port, path = '/peer/v1/ws') {
  const sock = await new Promise((resolve, reject) => {
    const s = net.connect(port, '127.0.0.1');
    s.once('error', reject);
    s.once('connect', () => { s.removeListener('error', reject); resolve(s); });
  });
  const api = {
    sock,
    frames: [], // 数据帧（text/binary）
    frameWaiters: [],
    closed: false,
    closeWaiters: [],
  };
  const key = crypto.randomBytes(16).toString('base64');
  let upgraded = false;
  let handshake = Buffer.alloc(0);
  let parseBuf = Buffer.alloc(0);
  let upgradedResolve = null;
  const upgradedPromise = new Promise((resolve) => { upgradedResolve = resolve; });

  const onFrame = (f) => {
    if (f.opcode === 0x8 || f.opcode === 0x9 || f.opcode === 0xa) return; // close/ping/pong 不入数据队列；close 帧故意不回应
    const w = api.frameWaiters.shift();
    if (w !== undefined) w(f);
    else api.frames.push(f);
  };

  const parseChunk = (chunk) => {
    parseBuf = Buffer.concat([parseBuf, chunk]);
    for (;;) {
      if (parseBuf.length < 2) return;
      const opcode = parseBuf[0] & 0x0f;
      const masked = (parseBuf[1] & 0x80) !== 0;
      let len = parseBuf[1] & 0x7f;
      let offset = 2;
      if (len === 126) {
        if (parseBuf.length < 4) return;
        len = parseBuf.readUInt16BE(2);
        offset = 4;
      } else if (len === 127) {
        if (parseBuf.length < 10) return;
        len = Number(parseBuf.readBigUInt64BE(2));
        offset = 10;
      }
      const maskLen = masked ? 4 : 0;
      if (parseBuf.length < offset + maskLen + len) return;
      const payload = Buffer.from(parseBuf.subarray(offset + maskLen, offset + maskLen + len));
      if (masked) {
        const maskKey = parseBuf.subarray(offset, offset + 4);
        for (let i = 0; i < payload.length; i++) payload[i] ^= maskKey[i & 3];
      }
      parseBuf = parseBuf.subarray(offset + maskLen + len);
      onFrame({ opcode, payload });
    }
  };

  sock.on('data', (chunk) => {
    if (!upgraded) {
      handshake = Buffer.concat([handshake, chunk]);
      const idx = handshake.indexOf('\r\n\r\n');
      if (idx < 0) return;
      const head = handshake.slice(0, idx).toString('utf8');
      api.upgradeStatus = head.split('\r\n')[0];
      upgraded = true;
      const rest = handshake.slice(idx + 4);
      handshake = Buffer.alloc(0);
      if (rest.length > 0) parseChunk(rest);
      upgradedResolve();
      return;
    }
    parseChunk(chunk);
  });
  sock.on('close', () => {
    api.closed = true;
    for (const w of api.closeWaiters.splice(0)) w();
  });

  sock.write(`GET ${path} HTTP/1.1\r\nhost: 127.0.0.1:${port}\r\nupgrade: websocket\r\nconnection: Upgrade\r\nsec-websocket-key: ${key}\r\nsec-websocket-version: 13\r\n\r\n`);
  await upgradedPromise;
  if (!/^HTTP\/1\.1 101/.test(api.upgradeStatus ?? '')) {
    throw new Error(`upgrade failed: ${api.upgradeStatus}`);
  }
  api.sendFrame = (opcode, payload) => sock.write(encodeClientFrame(opcode, payload));
  api.sendText = (obj) => api.sendFrame(0x1, Buffer.from(JSON.stringify(obj)));
  api.sendBinary = (buf) => api.sendFrame(0x2, buf);
  api.nextFrame = ({ timeoutMs = 2000 } = {}) => new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('raw frame timeout')), timeoutMs);
    const deliver = (f) => { clearTimeout(timer); resolve(f); };
    if (api.frames.length > 0) deliver(api.frames.shift());
    else api.frameWaiters.push(deliver);
  });
  api.nextJson = async (opts) => JSON.parse((await api.nextFrame(opts)).payload.toString('utf8'));
  api.waitClosed = ({ timeoutMs = 2000 } = {}) => new Promise((resolve, reject) => {
    if (api.closed) { resolve(); return; }
    const timer = setTimeout(() => reject(new Error('raw close timeout')), timeoutMs);
    api.closeWaiters.push(() => { clearTimeout(timer); resolve(); });
  });
  return api;
}

// ---------------------------------------------------------------- REST / SSE 工具

async function api(base, method, path, { body, cookie } = {}) {
  const headers = {};
  if (cookie !== undefined) headers.cookie = cookie;
  let payload;
  if (body !== undefined) {
    payload = JSON.stringify(body);
    headers['content-type'] = 'application/json';
    headers.origin = base; // 写请求过同源门（浏览器形态）
  }
  const res = await fetch(base + path, { method, headers, body: payload });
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
  assert.equal(res.status, 200, `login ${email} failed`);
  return sessionCookie(res);
}

async function createNetwork(gw, { mode = 'key', maxPeers } = {}) {
  const res = await api(gw.base, 'POST', '/api/v1/networks', {
    body: { name: `net-${Math.random().toString(36).slice(2, 8)}`, admissionMode: mode, ...(maxPeers !== undefined ? { maxPeers } : {}), inviteMaxUses: 10 },
    cookie: gw.tenantCookie,
  });
  assert.equal(res.status, 200, JSON.stringify(res.json));
  return res.json.data; // { id, joinKey, maxPeers, ... }
}

async function getTopology(gw, networkId, cookie) {
  const res = await api(gw.base, 'GET', `/api/v1/networks/${networkId}/topology`, { cookie: cookie ?? gw.tenantCookie });
  assert.equal(res.status, 200, JSON.stringify(res.json));
  return res.json.data;
}

async function openSse(base, path, cookie) {
  const res = await fetch(base + path, { headers: { cookie } });
  assert.equal(res.status, 200, `sse open failed: ${res.status}`);
  assert.match(res.headers.get('content-type') ?? '', /text\/event-stream/);
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buf = '';
  let closed = false;
  async function pullEvent(timeoutMs = 2000) {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const idx = buf.indexOf('\n\n');
      if (idx >= 0) {
        const block = buf.slice(0, idx);
        buf = buf.slice(idx + 2);
        let event = 'message';
        const dataLines = [];
        for (const line of block.split('\n')) {
          if (line.startsWith('event:')) event = line.slice(6).trim();
          else if (line.startsWith('data:')) dataLines.push(line.slice(5).trim());
        }
        if (dataLines.length === 0) continue; // retry:/注释块，无 payload
        return { event, data: JSON.parse(dataLines.join('\n')) };
      }
      const remaining = deadline - Date.now();
      if (remaining <= 0) throw new Error('sse event timeout');
      const step = await Promise.race([
        reader.read(),
        new Promise((_, rej) => setTimeout(() => rej(new Error('sse read timeout')), remaining)),
      ]);
      if (step.done) { closed = true; throw new Error('sse stream ended'); }
      buf += decoder.decode(step.value, { stream: true });
    }
  }
  async function waitForEvent(pred, timeoutMs = 2000) {
    const deadline = performance.now() + timeoutMs;
    for (;;) {
      const ev = await pullEvent(Math.max(50, deadline - performance.now()));
      if (pred(ev)) return ev;
    }
  }
  return {
    res,
    pullEvent,
    waitFor: waitForEvent,
    get closed() { return closed; },
    close: () => reader.cancel().catch(() => {}),
  };
}

// ---------------------------------------------------------------- 网关组装

async function startGateway(opts = {}) {
  const store = new SqliteStore({
    seed: { allowSignup: false, maxNetworksPerUser: 4, defaultMaxPeers: 8, relayRateKbps: opts.relayRateKbps ?? 64 },
  });
  const masterKey = deriveMasterKeyFromSecret('peer-hub-test');
  const relayMeter = opts.relayMeter?.(store);
  const hub = new PeerWsHub({
    store,
    masterKey,
    ...(relayMeter !== undefined ? { relayMeter } : {}),
    rateTickMs: opts.rateTickMs ?? null, // 缺省关掉速率跳动定时器，按需开
    flushMs: opts.flushMs ?? null, // 缺省关掉遥测刷盘定时器，按需开
    // GC-3：注入时钟（令牌桶无回填可精确算术；月度记账与快照年月随之自洽）
    ...(opts.now !== undefined ? { now: opts.now } : {}),
    ...(opts.pingIntervalMs !== undefined ? { pingIntervalMs: opts.pingIntervalMs } : {}),
    ...(opts.pongTimeoutMs !== undefined ? { pongTimeoutMs: opts.pongTimeoutMs } : {}),
    ...(opts.reconnectGraceMs !== undefined ? { reconnectGraceMs: opts.reconnectGraceMs } : {}),
    ...(opts.maxTargetBufferedBytes !== undefined ? { maxTargetBufferedBytes: opts.maxTargetBufferedBytes } : {}),
    ...(opts.preAuthTimeoutMs !== undefined ? { preAuthTimeoutMs: opts.preAuthTimeoutMs } : {}),
    ...(opts.maxPreAuthSockets !== undefined ? { maxPreAuthSockets: opts.maxPreAuthSockets } : {}),
    ...(opts.maxPreAuthPerIp !== undefined ? { maxPreAuthPerIp: opts.maxPreAuthPerIp } : {}),
    ...(opts.trustedProxies !== undefined ? { trustedProxies: opts.trustedProxies } : {}),
    ...(opts.gatewayVersion !== undefined ? { gatewayVersion: opts.gatewayVersion } : {}),
    ...(opts.getLatestKnownPluginVersion !== undefined ? { getLatestKnownPluginVersion: opts.getLatestKnownPluginVersion } : {}),
    ...(opts.wireCompatRange !== undefined ? { wireCompatRange: opts.wireCompatRange } : {}),
    ...(opts.stunPorts !== undefined ? { stunPorts: opts.stunPorts } : {}),
    ...(opts.lanEndpointsUpdateThrottleMs !== undefined ? { lanEndpointsUpdateThrottleMs: opts.lanEndpointsUpdateThrottleMs } : {}),
  });
  const server = createGatewayApiServer({ store, masterKey, runtime: hub, hooks: hub.hooks, topology: hub });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  hub.attach(server);

  const natRecords = [];
  const stun = new UdpStunService({
    primaryPort: 0,
    // PC-02: stunAltDisabled=true 模拟配置层 udpAltPort=0（组合根映射成 null）
    altPort: opts.stunAltDisabled ? null : 0,
    host: opts.stunHost ?? '127.0.0.1',
    // PC-02: 缩短主/辅配对窗口，测「分类保留」不必等默认 10s
    ...(opts.stunWindowMs !== undefined ? { windowMs: opts.stunWindowMs } : {}),
    ...(opts.stunNow !== undefined ? { now: opts.stunNow } : {}),
    // 与生产组合根（main.ts）同款：准入绑定当前连接 token，代次守卫可测
    admitProbe: (networkId, nodeId, publicKeyHex) => hub.admitStunProbe(networkId, nodeId, publicKeyHex),
    lanEndpointsLookup: (networkId, nodeId) => hub.getLanEndpoints(networkId, nodeId),
    onNatDetected: (rec) => { natRecords.push(rec); hub.applyNatObservation(rec); },
  });
  let udp;
  let admin;
  let tenant;
  try {
    udp = await stun.bind();
    admin = await seedSession(store, { email: ADMIN_EMAIL, role: 'admin' });
    tenant = await seedSession(store, { email: TENANT_EMAIL, role: 'user' });
  } catch (error) {
    await hub.close().catch(() => {});
    await stun.close().catch(() => {});
    await new Promise((resolve) => {
      server.closeIdleConnections?.();
      server.close(() => resolve());
      server.closeAllConnections?.();
    });
    await relayMeter?.close().catch(() => {});
    await store.close().catch(() => {});
    throw error;
  }
  const base = `http://127.0.0.1:${server.address().port}`;
  const adminCookie = admin.cookie;
  const tenantCookie = tenant.cookie;

  const close = async () => {
    await hub.close();
    await stun.close();
    await new Promise((resolve) => {
      server.closeIdleConnections?.();
      server.close(() => resolve());
      server.closeAllConnections?.();
    });
    await relayMeter?.close();
    await store.close();
  };
  return { store, masterKey, hub, stun, udp, natRecords, base, tenantId: tenant.user.id, adminCookie, tenantCookie, close };
}

/**
 * 建一个 key 模式网络并让 A、B 两节点入网，逐条读掉 join 广播
 * （welcome × 2、peer-joined、punch × 2），返回干净的连接句柄。
 */
async function setupPair(gw, { mode = 'key', maxPeers, runtimeA, runtimeB } = {}) {
  const net = await createNetwork(gw, { mode, maxPeers });
  const a = identity();
  const b = identity();
  const wsA = await wsOpen(gw.base);
  await authNode(wsA, a, { networkId: net.id, joinKey: net.joinKey, name: 'alpha', runtimeId: runtimeA });
  const welcomeA = await wsJson(wsA);
  assert.equal(welcomeA.status, 'authorized');
  const wsB = await wsOpen(gw.base);
  await authNode(wsB, b, { networkId: net.id, joinKey: net.joinKey, name: 'bravo', runtimeId: runtimeB });
  const welcomeB = await wsJson(wsB);
  assert.equal(welcomeB.status, 'authorized');
  assert.deepEqual(welcomeB.peers.map((p) => p.nodeId), [a.nodeId]);
  assert.equal(welcomeB.peers[0].publicKeyHex, a.publicKeyHex, 'welcome.peers 必须携带对端公钥');
  const punchAtB = await wsJson(wsB);
  assert.equal(punchAtB.type, 'punch-coordinate');
  assert.equal(punchAtB.peerNodeId, a.nodeId);
  assert.equal(punchAtB.publicKeyHex, a.publicKeyHex, 'punch 必须携带对端公钥');
  const joinedAtA = await wsJson(wsA);
  assert.equal(joinedAtA.type, 'peer-joined');
  assert.equal(joinedAtA.nodeId, b.nodeId);
  assert.equal(joinedAtA.publicKeyHex, b.publicKeyHex, 'peer-joined 必须携带对端公钥');
  const punchAtA = await wsJson(wsA);
  assert.equal(punchAtA.type, 'punch-coordinate');
  assert.equal(punchAtA.peerNodeId, b.nodeId);
  assert.equal(punchAtA.publicKeyHex, b.publicKeyHex);
  return { net, a, b, wsA, wsB, welcomeA, welcomeB };
}

// ---------------------------------------------------------------- 测试

test('control reconnect preserves authenticated runtime only within grace; pause and legacy bypass it', async (t) => {
  const gw = await startGateway({ reconnectGraceMs: 1400 });
  t.after(() => gw.close());
  const runtimeA = 'ab'.repeat(16);
  const runtimeB = 'cd'.repeat(16);
  const { net, a, wsA, wsB, welcomeA } = await setupPair(gw, { runtimeA, runtimeB });
  const reconnect = async (runtimeId) => {
    const ws = await wsOpen(gw.base);
    await authNode(ws, a, { networkId: net.id, reconnect: true, pauseHold: true, runtimeId });
    const welcome = await wsJson(ws);
    assert.equal(welcome.status, 'authorized');
    return { ws, welcome };
  };
  assert.match(welcomeA.continuityId, /^[a-f0-9]{32}$/);
  wsA.terminate();
  await wsClosed(wsA);
  await wsSilence(wsB);
  const same = await reconnect(runtimeA);
  assert.equal(same.welcome.continuityId, welcomeA.continuityId);
  assert.notEqual(same.welcome.connSeq, welcomeA.connSeq);
  assert.equal((await wsJson(wsB)).type, 'peer-joined');
  assert.equal((await wsJson(wsB)).type, 'punch-coordinate');

  same.ws.close(1012, 'service restart');
  await wsClosed(same.ws);
  await wsSilence(wsB);
  const restarted = await reconnect(runtimeA);
  assert.equal(restarted.welcome.continuityId, welcomeA.continuityId);
  assert.equal((await wsJson(wsB)).type, 'peer-joined');
  assert.equal((await wsJson(wsB)).type, 'punch-coordinate');

  restarted.ws.terminate();
  await wsClosed(restarted.ws);
  await wsSilence(wsB);
  const different = await reconnect('ef'.repeat(16));
  assert.notEqual(different.welcome.continuityId, welcomeA.continuityId);
  assert.equal((await wsJson(wsB)).type, 'peer-left');
  assert.equal((await wsJson(wsB)).type, 'peer-joined');
  assert.equal((await wsJson(wsB)).type, 'punch-coordinate');
  different.ws.terminate();
  await wsClosed(different.ws);
  await wsSilence(wsB);
  assert.equal((await wsJson(wsB, { timeoutMs: 2500 })).type, 'peer-left');

  const fresh = await reconnect('ef'.repeat(16));
  assert.notEqual(fresh.welcome.continuityId, different.welcome.continuityId);
  assert.equal((await wsJson(wsB)).type, 'peer-joined');
  assert.equal((await wsJson(wsB)).type, 'punch-coordinate');
  const paused = await api(gw.base, 'POST', `/api/v1/networks/${net.id}/members/${a.nodeId}/pause`, { cookie: gw.tenantCookie });
  assert.equal(paused.status, 200);
  assert.equal((await wsJson(wsB, { timeoutMs: 500 })).type, 'peer-paused');
  await wsClosed(fresh.ws);

  const legacy = await setupPair(gw, { runtimeA });
  legacy.wsA.terminate();
  assert.equal((await wsJson(legacy.wsB, { timeoutMs: 500 })).type, 'peer-left');
});

describe('PeerRateLimiter（令牌桶 + 滑窗）', () => {
  test('突发容量 1 秒量、超限丢弃、随时间回填', () => {
    const clock = { now: 1_000_000 };
    const lim = new PeerRateLimiter({ now: () => clock.now });
    // 8 kbps = 8192 B/s → 突发桶容量 8192 B
    const scope = { networkId: 'n1', nodeId: 'aaaa', peerNodeId: 'bbbb' };
    assert.equal(lim.tryRelay(scope, 8192, 8), true);
    assert.equal(lim.tryRelay(scope, 1, 8), false, '桶空后应丢弃');
    clock.now += 500; // 回填 4096 B
    assert.equal(lim.tryRelay(scope, 4096, 8), true);
    assert.equal(lim.tryRelay(scope, 4096, 8), false, '只回填了半秒的量');
    clock.now += 60_000; // 长时间闲置回满
    assert.equal(lim.tryRelay(scope, 8192, 8), true);
    assert.equal(lim.tryRelay(scope, 1, 8), false);
  });

  test('不同节点各自独立计数', () => {
    const clock = { now: 0 };
    const lim = new PeerRateLimiter({ now: () => clock.now });
    assert.equal(lim.tryRelay({ networkId: 'n', nodeId: 'a' }, 8192, 8), true);
    assert.equal(lim.tryRelay({ networkId: 'n', nodeId: 'b' }, 8192, 8), true, 'b 有自己的桶');
    assert.equal(lim.tryRelay({ networkId: 'n', nodeId: 'a' }, 1, 8), false);
    assert.equal(lim.tryRelay({ networkId: 'other', nodeId: 'a' }, 8192, 8), true, '不同网络也是独立桶');
  });

  test('PC-17 单位契约：5120 字节 / 5 秒窗口 → 1 KB/s，四路聚合一致', () => {
    const clock = { now: 1_000_000 };
    const lim = new PeerRateLimiter({ now: () => clock.now });
    // liveRelayKbps 数值单位 = KB/s（1024 字节/秒），与 relayRateKbps 配置及界面 KB/s 一致
    lim.tryRelay({ networkId: 'n1', nodeId: 'a', peerNodeId: 'b' }, 5120, 64);
    assert.ok(Math.abs(lim.liveRelayKbpsTotal() - 1) < 1e-9, `total=${lim.liveRelayKbpsTotal()}`);
    assert.ok(Math.abs(lim.liveRelayKbpsByNetwork('n1') - 1) < 1e-9);
    assert.ok(Math.abs(lim.liveRelayKbpsByNode('n1', 'a') - 1) < 1e-9);
    assert.ok(Math.abs(lim.liveRelayKbpsPair('n1', 'a', 'b') - 1) < 1e-9, 'pair 无序匹配');
    assert.ok(Math.abs(lim.liveRelayKbpsPair('n1', 'b', 'a') - 1) < 1e-9);
    assert.equal(lim.liveRelayKbpsByNetwork('n2'), 0);
  });

  test('5 秒滑动窗口速率按时求和、滑出归零：total / byNetwork / byNode / pair', () => {
    const clock = { now: 1_000_000 };
    const lim = new PeerRateLimiter({ now: () => clock.now });
    lim.tryRelay({ networkId: 'n1', nodeId: 'a', peerNodeId: 'b' }, 8192, 64); // t+0
    clock.now += 500;
    lim.tryRelay({ networkId: 'n1', nodeId: 'a', peerNodeId: 'b' }, 4096, 64); // t+0.5
    clock.now += 2000; // t+2.5：两条都在 5s 窗口内
    // (8192+4096)/5/1024 = 2.4 KB/s（PC-17：窗口字节 / 窗口秒 / 1024，不乘 8）
    assert.ok(Math.abs(lim.liveRelayKbpsTotal() - 2.4) < 1e-9, `total=${lim.liveRelayKbpsTotal()}`);
    assert.ok(Math.abs(lim.liveRelayKbpsByNetwork('n1') - 2.4) < 1e-9);
    assert.equal(lim.liveRelayKbpsByNetwork('n2'), 0);
    assert.ok(Math.abs(lim.liveRelayKbpsByNode('n1', 'a') - 2.4) < 1e-9);
    assert.ok(Math.abs(lim.liveRelayKbpsPair('n1', 'a', 'b') - 2.4) < 1e-9, 'pair 无序匹配');
    assert.ok(Math.abs(lim.liveRelayKbpsPair('n1', 'b', 'a') - 2.4) < 1e-9);
    clock.now += 4000; // t+6.5：全部滑出窗口
    assert.equal(lim.liveRelayKbpsTotal(), 0);
    assert.equal(lim.liveRelayKbpsPair('n1', 'a', 'b'), 0);
  });

  test('pendingRelayBytes 待刷盘累计：snapshot 不清零，confirmFlushed 只确认批次字节（PC-19）', () => {
    const clock = { now: 0 };
    const lim = new PeerRateLimiter({ now: () => clock.now });
    lim.tryRelay({ networkId: 'n', nodeId: 'a', peerNodeId: 'b' }, 100, 4096);
    lim.tryRelay({ networkId: 'n', nodeId: 'a', peerNodeId: 'b' }, 50, 4096);
    lim.tryRelay({ networkId: 'n', nodeId: 'c', peerNodeId: 'b' }, 10, 4096);
    lim.tryRelay({ networkId: 'n', nodeId: 'a', peerNodeId: 'b' }, 999_999_999, 4096); // 被丢弃，不计
    assert.equal(lim.pendingRelayBytes('n', 'a'), 150);
    assert.equal(lim.pendingRelayBytes('n', 'c'), 10);
    // 稳定批次快照：取走读数但不清零——DB 成功前累计原样保留
    const batch = lim.snapshotAllPending();
    assert.deepEqual(batch.sort((x, y) => x.nodeId.localeCompare(y.nodeId)), [
      { networkId: 'n', nodeId: 'a', bytes: 150 },
      { networkId: 'n', nodeId: 'c', bytes: 10 },
    ]);
    assert.equal(lim.pendingRelayBytes('n', 'a'), 150, '快照后累计原样保留（写库在途）');
    // 写库在途期间新到字节：确认时只扣该批快照量，新字节留待下批
    lim.tryRelay({ networkId: 'n', nodeId: 'a', peerNodeId: 'b' }, 25, 4096);
    lim.confirmFlushed(batch);
    assert.equal(lim.pendingRelayBytes('n', 'a'), 25, '确认旧批不得吞掉在途新增');
    assert.equal(lim.pendingRelayBytes('n', 'c'), 0, '确认后该成员本批清零');
    assert.deepEqual(lim.snapshotAllPending(), [{ networkId: 'n', nodeId: 'a', bytes: 25 }]);
  });

  test('PC-18 无人读取时滑窗仍有界：持续写不读持有量有界，推进时间后释放旧事件', () => {
    const clock = { now: 1_000_000 };
    const lim = new PeerRateLimiter({ now: () => clock.now });
    // 每 1000ms 写 2 条各 1024B，跨 60 个窗口（共 120 条有限合成事件），全程零读取：
    // 旧实现只在读数路径淘汰，无人订阅时 events 随每次成功转发无限增长（本单缺口）。
    for (let w = 0; w < 60; w++) {
      lim.tryRelay({ networkId: 'n', nodeId: 'a', peerNodeId: 'b' }, 1024, 4096);
      lim.tryRelay({ networkId: 'n', nodeId: 'a', peerNodeId: 'b' }, 1024, 4096);
      clock.now += 1000;
    }
    // 内部存储边界检查（验证的是内存保留而非读数为 0）：events.length 即当前
    // 实际持有的事件引用数（含待摊销压缩的死引用）。单窗口内容 = 2 条/s × 5s
    // = 10 条，摊销压缩保证死引用不超过窗口内容量级，上限 40 已有余量。
    assert.ok(lim.events.length <= 40, `无人读取持续写入后应保持有界，实际持有 ${lim.events.length} 条`);
    // 推进一个窗口再写一次：旧事件全部过期，写路径淘汰后只持有本次写入的 1 条
    // （过期事件引用被释放，而不是只跳过却继续持有）。
    clock.now += 5000;
    lim.tryRelay({ networkId: 'n', nodeId: 'a', peerNodeId: 'b' }, 5120, 4096);
    assert.equal(lim.events.length, 1, `过期事件引用应被释放，实际持有 ${lim.events.length} 条`);
    // 后来读取：读数等于当前窗口已知量 = 5120 / 5s / 1024 = 1 KB/s（PC-17 单位契约）。
    assert.ok(Math.abs(lim.liveRelayKbpsTotal() - 1) < 1e-9, `total=${lim.liveRelayKbpsTotal()}`);
  });

  test('PC-18 窗口边界钉子：空窗、同时间戳、恰好 5 秒边界，窗口清理不清 pending 累计', () => {
    const clock = { now: 2_000_000 };
    const lim = new PeerRateLimiter({ now: () => clock.now }); // 默认 5000ms 窗口
    // 空窗：无写入时读数为 0，淘汰为空操作。
    assert.equal(lim.liveRelayKbpsTotal(), 0);
    // 同一时间戳两条事件：窗口内一起计，滑出时一起淘汰。
    lim.tryRelay({ networkId: 'n', nodeId: 'a', peerNodeId: 'b' }, 1024, 4096);
    lim.tryRelay({ networkId: 'n', nodeId: 'a', peerNodeId: 'b' }, 1024, 4096);
    // 恰好窗口边界前 1ms：仍在窗内，2048 / 5s / 1024 = 0.4 KB/s。
    clock.now += 4999;
    assert.ok(Math.abs(lim.liveRelayKbpsTotal() - 0.4) < 1e-9, `total=${lim.liveRelayKbpsTotal()}`);
    // 恰好 +5000ms：at <= now-5000 命中边界即淘汰（与原读数路径同一判定，宽度不变）。
    clock.now += 1;
    assert.equal(lim.liveRelayKbpsTotal(), 0);
    // 窗口清理绝不碰待刷盘累计：上面 2048B 早已滑出窗口，pending 仍完整保留。
    assert.equal(lim.pendingRelayBytes('n', 'a'), 2048);
    // 再跨一个窗口写入（触发写路径淘汰）后：pending 继续累计、快照原样取走全部，
    // 成功确认后扣减为 0（PC-19：窗口清理与批次确认互不越界）。
    clock.now += 5000;
    lim.tryRelay({ networkId: 'n', nodeId: 'c', peerNodeId: 'b' }, 512, 4096);
    assert.equal(lim.pendingRelayBytes('n', 'a'), 2048, '旧成员累计不受窗口清理影响');
    assert.equal(lim.pendingRelayBytes('n', 'c'), 512);
    const batch = lim.snapshotAllPending();
    assert.deepEqual(batch.sort((x, y) => x.nodeId.localeCompare(y.nodeId)), [
      { networkId: 'n', nodeId: 'a', bytes: 2048 },
      { networkId: 'n', nodeId: 'c', bytes: 512 },
    ]);
    lim.confirmFlushed(batch);
    assert.equal(lim.pendingRelayBytes('n', 'a'), 0);
    assert.equal(lim.pendingRelayBytes('n', 'c'), 0);
  });
});

describe('挑战应答入网与口令自动放行', () => {
  test('expired invite proofs are denied distinctly while existing members reconnect', async (t) => {
    const gw = await startGateway({ now: () => Date.now() });
    t.after(() => gw.close());
    const net = await createNetwork(gw, { mode: 'key' });
    const member = identity();
    const first = await wsOpen(gw.base);
    t.after(() => first.terminate());
    await authNode(first, member, { networkId: net.id, joinKey: net.joinKey });
    assert.equal((await wsJson(first)).status, 'authorized');
    first.close();
    await wsClosed(first);
    const now = Date.now();
    t.mock.timers.enable({ apis: ['Date'], now });
    t.mock.timers.tick(7 * 86400_000);
    const rejected = await wsOpen(gw.base);
    t.after(() => rejected.terminate());
    await authNode(rejected, identity(), { networkId: net.id, joinKey: net.joinKey });
    const denial = await wsJson(rejected);
    assert.equal(denial.type, 'denied');
    assert.equal(denial.reason, 'invite link expired or exhausted');
    const reconnected = await wsOpen(gw.base);
    t.after(() => reconnected.terminate());
    await authNode(reconnected, member, { networkId: net.id, joinKey: net.joinKey, reconnect: true });
    assert.equal((await wsJson(reconnected)).status, 'authorized');
    assert.equal((await gw.store.getNetwork(net.id)).joinKeyUses, 1);
  });
  test('key 模式：口令证明正确即 welcome authorized，后加入者触发 peer-joined 与双向 punch-coordinate', async () => {
    const gw = await startGateway();
    try {
      const net = await createNetwork(gw, { mode: 'key', maxPeers: 8 });
      const a = identity();
      const b = identity();

      const wsA = await wsOpen(gw.base);
      await authNode(wsA, a, { networkId: net.id, joinKey: net.joinKey, name: 'alpha', lanEndpoints: ['192.168.1.10:40001'] });
      const welcomeA = await wsJson(wsA);
      assert.equal(welcomeA.type, 'welcome');
      assert.equal(welcomeA.status, 'authorized');
      assert.equal(welcomeA.maxPeers, net.maxPeers);
      assert.deepEqual(welcomeA.peers, [], '首个节点无同伴');

      const wsB = await wsOpen(gw.base);
      await authNode(wsB, b, { networkId: net.id, joinKey: net.joinKey, name: 'bravo', lanEndpoints: ['192.168.1.11:40002'] });
      const welcomeB = await wsJson(wsB);
      assert.equal(welcomeB.status, 'authorized');
      assert.equal(welcomeB.peers.length, 1);
      peerViewShape(welcomeB.peers[0]);
      assert.equal(welcomeB.peers[0].nodeId, a.nodeId);
      assert.equal(welcomeB.peers[0].publicKeyHex, a.publicKeyHex, 'welcome.peers 必须携带对端公钥');
      assert.equal(welcomeB.peers[0].name, 'alpha');
      assert.deepEqual(welcomeB.peers[0].lanEndpoints, ['192.168.1.10:40001']);

      // A 收到 peer-joined + punch-coordinate（顺序固定）
      const joined = await wsJson(wsA);
      assert.equal(joined.type, 'peer-joined');
      assert.equal(joined.nodeId, b.nodeId);
      assert.equal(joined.publicKeyHex, b.publicKeyHex, 'peer-joined 必须携带对端公钥');
      assert.equal(joined.name, 'bravo');
      assert.deepEqual(joined.lanEndpoints, ['192.168.1.11:40002']);
      const punchAtA = await wsJson(wsA);
      assert.equal(punchAtA.type, 'punch-coordinate');
      assert.equal(punchAtA.peerNodeId, b.nodeId);
      assert.equal(punchAtA.publicKeyHex, b.publicKeyHex);
      assert.deepEqual(punchAtA.lanEndpoints, ['192.168.1.11:40002']);
      assert.equal(punchAtA.startAfterMs, 20);

      // B 也收到指向 A 的 punch-coordinate
      const punchAtB = await wsJson(wsB);
      assert.equal(punchAtB.type, 'punch-coordinate');
      assert.equal(punchAtB.peerNodeId, a.nodeId);
      assert.equal(punchAtB.publicKeyHex, a.publicKeyHex, 'punch 必须携带对端公钥');
      assert.deepEqual(punchAtB.lanEndpoints, ['192.168.1.10:40001']);

      // 拓扑实时可见
      const topo = await getTopology(gw, net.id);
      assert.equal(topo.network.id, net.id);
      assert.equal(topo.summary.onlineDevices, 2);
      assert.equal(topo.pending.length, 0);
      const bRow = topo.members.find((m) => m.nodeId === b.nodeId);
      assert.equal(bRow.status, 'authorized');
      assert.equal(bRow.online, true);
    } finally {
      await gw.close();
    }
  });

  test('key 模式：口令错、签名错、时间戳过期、假身份、网络满各自被拒并断开', async () => {
    const gw = await startGateway();
    try {
      const net = await createNetwork(gw, { mode: 'key', maxPeers: 2 });
      const a = identity();
      const wsA = await wsOpen(gw.base);
      await authNode(wsA, a, { networkId: net.id, joinKey: net.joinKey });
      assert.equal((await wsJson(wsA)).status, 'authorized');
      const b = identity();
      const wsB = await wsOpen(gw.base);
      await authNode(wsB, b, { networkId: net.id, joinKey: net.joinKey });
      assert.equal((await wsJson(wsB)).status, 'authorized');

      const expectDenied = async (ws, label) => {
        const msg = await wsJson(ws);
        assert.equal(msg.type, 'denied', `${label} 应被拒`);
        assert.ok(typeof msg.reason === 'string' && msg.reason.length > 0);
        await wsClosed(ws);
      };

      // 口令错（key 模式直接拒绝、不入库）
      const wrongKey = identity();
      const wsWrongKey = await wsOpen(gw.base);
      await authNode(wsWrongKey, wrongKey, { networkId: net.id, joinKey: 'not-the-key' });
      await expectDenied(wsWrongKey, 'wrong join key');

      // 签名错
      const badSig = identity();
      const wsBadSig = await wsOpen(gw.base);
      await authNode(wsBadSig, badSig, { networkId: net.id, joinKey: net.joinKey, badSignature: true });
      await expectDenied(wsBadSig, 'bad signature');

      // 时间戳过期（±5min 窗口外）
      const stale = identity();
      const wsStale = await wsOpen(gw.base);
      await authNode(wsStale, stale, { networkId: net.id, joinKey: net.joinKey, timestamp: Date.now() - 6 * 60_000 });
      await expectDenied(wsStale, 'stale timestamp');

      // nodeId 与公钥哈希不符（自证明失败）
      const fake = identity();
      const wsFake = await wsOpen(gw.base);
      await authNode(wsFake, fake, { networkId: net.id, joinKey: net.joinKey, badIdentity: true });
      await expectDenied(wsFake, 'forged identity');

      // 网络满：maxPeers=2 已占满，第三个被拒
      const extra = identity();
      const wsExtra = await wsOpen(gw.base);
      await authNode(wsExtra, extra, { networkId: net.id, joinKey: net.joinKey });
      await expectDenied(wsExtra, 'network full');
    } finally {
      await gw.close();
    }
  });

  test('网络不存在 → denied', async () => {
    const gw = await startGateway();
    try {
      const node = identity();
      const ws = await wsOpen(gw.base);
      await authNode(ws, node, { networkId: '0123456789abcdef', joinKey: 'whatever' });
      const msg = await wsJson(ws);
      assert.equal(msg.type, 'denied');
      await wsClosed(ws);
    } finally {
      await gw.close();
    }
  });
});

describe('manual 模式 pending 与管理员实时放行', () => {
  test('无口令进入 pending，REST approve 后同一连接实时收到 authorized + peers', async () => {
    const gw = await startGateway();
    try {
      const net = await createNetwork(gw, { mode: 'manual', maxPeers: 4 });
      const c = identity();
      const wsC = await wsOpen(gw.base);
      await authNode(wsC, c, { networkId: net.id, omitProof: true, name: 'charlie' });
      const pending = await wsJson(wsC);
      assert.equal(pending.type, 'welcome');
      assert.equal(pending.status, 'pending');
      assert.equal(pending.maxPeers, net.maxPeers);
      assert.equal('peers' in pending, false, 'pending 不带 peers');

      // 控制台拓扑里出现待审批项
      let topo = await getTopology(gw, net.id);
      assert.equal(topo.summary.pendingCount, 1);
      assert.deepEqual(topo.pending.map((p) => p.nodeId), [c.nodeId]);
      assert.equal(topo.summary.onlineDevices, 0, 'pending 不占在线席位');

      // 管理员（归属者）REST approve；hook 被 await，响应返回时 WS 推送已发出
      const res = await api(gw.base, 'POST', `/api/v1/networks/${net.id}/members/${c.nodeId}/approve`, { cookie: gw.tenantCookie });
      assert.equal(res.status, 200, JSON.stringify(res.json));
      assert.equal(res.json.data.member.status, 'authorized');

      const promoted = await wsJson(wsC);
      assert.equal(promoted.type, 'welcome');
      assert.equal(promoted.status, 'authorized');
      assert.equal(promoted.maxPeers, net.maxPeers);
      assert.deepEqual(promoted.peers, []);
      assert.equal((await getTopology(gw, net.id)).summary.onlineDevices, 1, '放行后进入在线表');

      // 第二个节点 pending → approve 后与 C 互见 + punch
      const d = identity();
      const wsD = await wsOpen(gw.base);
      await authNode(wsD, d, { networkId: net.id, omitProof: true });
      assert.equal((await wsJson(wsD)).status, 'pending');
      const resD = await api(gw.base, 'POST', `/api/v1/networks/${net.id}/members/${d.nodeId}/approve`, { cookie: gw.tenantCookie });
      assert.equal(resD.status, 200);
      const welcomeD = await wsJson(wsD);
      assert.equal(welcomeD.status, 'authorized');
      assert.deepEqual(welcomeD.peers.map((p) => p.nodeId), [c.nodeId]);
      const punch = await wsJson(wsD);
      assert.equal(punch.type, 'punch-coordinate');
      assert.equal(punch.peerNodeId, c.nodeId);
      const joinedAtC = await wsJson(wsC);
      assert.equal(joinedAtC.type, 'peer-joined');
      assert.equal(joinedAtC.nodeId, d.nodeId);
      const punchAtC = await wsJson(wsC);
      assert.equal(punchAtC.type, 'punch-coordinate');
      assert.equal(punchAtC.peerNodeId, d.nodeId);
    } finally {
      await gw.close();
    }
  });

  test('reject：挂起连接被拒并断开', async () => {
    const gw = await startGateway();
    try {
      const net = await createNetwork(gw, { mode: 'manual' });
      const c = identity();
      const wsC = await wsOpen(gw.base);
      await authNode(wsC, c, { networkId: net.id, omitProof: true });
      assert.equal((await wsJson(wsC)).status, 'pending');
      const res = await api(gw.base, 'POST', `/api/v1/networks/${net.id}/members/${c.nodeId}/reject`, { cookie: gw.tenantCookie });
      assert.equal(res.status, 200);
      const msg = await wsJson(wsC);
      assert.equal(msg.type, 'denied');
      await wsClosed(wsC);
      assert.equal((await getTopology(gw, net.id)).summary.pendingCount, 0);
    } finally {
      await gw.close();
    }
  });

  test('准入模式完整矩阵：manual 持邀请链接进 pending 审批放行；both 无口令转有效口令直升 authorized；key 轮换口令不影响存量已授权节点', async () => {
    const gw = await startGateway();
    try {
      // 1) manual 模式：节点粘贴邀请链接（携带正确 joinKey）不得被拒，应进入 pending，批准后原地升级 authorized
      const manualNet = await createNetwork(gw, { mode: 'manual', maxPeers: 4 });
      const m1 = identity();
      const wsM1 = await wsOpen(gw.base);
      await authNode(wsM1, m1, { networkId: manualNet.id, joinKey: manualNet.joinKey, name: 'manual-invite-node' });
      const welcomeM1 = await wsJson(wsM1);
      assert.equal(welcomeM1.type, 'welcome', `manual 持邀请链接不应返回 denied: ${JSON.stringify(welcomeM1)}`);
      assert.equal(welcomeM1.status, 'pending');
      const approveRes = await api(gw.base, 'POST', `/api/v1/networks/${manualNet.id}/members/${m1.nodeId}/approve`, { cookie: gw.tenantCookie });
      assert.equal(approveRes.status, 200);
      const promotedM1 = await wsJson(wsM1);
      assert.equal(promotedM1.type, 'welcome');
      assert.equal(promotedM1.status, 'authorized');
      wsM1.close();

      // 2) both 模式：先通过网关地址无口令入网停在 pending，再换有效邀请链接重连应直接 authorized
      const bothNet = await createNetwork(gw, { mode: 'both', maxPeers: 4 });
      const b1 = identity();
      const wsB1Pending = await wsOpen(gw.base);
      await authNode(wsB1Pending, b1, { networkId: bothNet.id, omitProof: true, name: 'both-upgrade-node' });
      assert.equal((await wsJson(wsB1Pending)).status, 'pending');
      wsB1Pending.close();
      await wsClosed(wsB1Pending);

      const wsB1Auth = await wsOpen(gw.base);
      await authNode(wsB1Auth, b1, { networkId: bothNet.id, joinKey: bothNet.joinKey, name: 'both-upgrade-node' });
      const welcomeB1 = await wsJson(wsB1Auth);
      assert.equal(welcomeB1.type, 'welcome');
      assert.equal(welcomeB1.status, 'authorized');
      wsB1Auth.close();

      // 3) key 模式：有效链接直接 authorized；轮换口令后旧链接对新节点失效，但已授权节点重连（即使无新口令）依然保持 authorized
      const keyNet = await createNetwork(gw, { mode: 'key', maxPeers: 4 });
      const k1 = identity();
      const wsK1 = await wsOpen(gw.base);
      await authNode(wsK1, k1, { networkId: keyNet.id, joinKey: keyNet.joinKey, name: 'key-node-1' });
      assert.equal((await wsJson(wsK1)).status, 'authorized');
      wsK1.close();
      await wsClosed(wsK1);

      const rotRes = await api(gw.base, 'POST', `/api/v1/networks/${keyNet.id}/rotate-key`, { cookie: gw.tenantCookie });
      assert.equal(rotRes.status, 200);
      const newKey = rotRes.json.data.joinKey;
      assert.notEqual(newKey, keyNet.joinKey);

      // 新节点用旧链接被拒
      const k2 = identity();
      const wsK2Old = await wsOpen(gw.base);
      await authNode(wsK2Old, k2, { networkId: keyNet.id, joinKey: keyNet.joinKey, name: 'key-node-old' });
      assert.equal((await wsJson(wsK2Old)).type, 'denied');
      await wsClosed(wsK2Old);

      // 新节点用新链接自动准入
      const wsK2New = await wsOpen(gw.base);
      await authNode(wsK2New, k2, { networkId: keyNet.id, joinKey: newKey, name: 'key-node-new' });
      assert.equal((await wsJson(wsK2New)).status, 'authorized');
      wsK2New.close();

      // 已授权存量节点持旧链接重连仍然 authorized
      const wsK1Reconnect = await wsOpen(gw.base);
      await authNode(wsK1Reconnect, k1, { networkId: keyNet.id, joinKey: keyNet.joinKey, name: 'key-node-1' });
      assert.equal((await wsJson(wsK1Reconnect)).status, 'authorized');
      wsK1Reconnect.close();
    } finally {
      await gw.close();
    }
  });
});

describe('mismatch 与 repin 恢复', () => {
  test('同 nodeId 换公钥 → welcome mismatch 且转发被阻断，repin 后恢复互通', async () => {
    const gw = await startGateway();
    try {
      const net = await createNetwork(gw, { mode: 'key', maxPeers: 8 });
      const b = identity();
      const impostor = identity(); // 「碰撞漏网」形态：库里 (net, b.nodeId) 行挂着别人的公钥
      await gw.store.upsertMemberJoinAttempt({
        verifiedJoinKeyEnc: (await gw.store.getNetwork(net.id)).joinKeyEnc,
        networkId: net.id,
        nodeId: b.nodeId,
        name: 'bravo',
        publicKeyHex: impostor.publicKeyHex,
        joinKeyMatched: true,
      });

      const a = identity();
      const wsA = await wsOpen(gw.base);
      await authNode(wsA, a, { networkId: net.id, joinKey: net.joinKey, name: 'alpha' });
      assert.equal((await wsJson(wsA)).status, 'authorized');

      // B 用真身份连接 → 与库中公钥不同 → mismatch，连接挂起
      const wsB = await wsOpen(gw.base);
      await authNode(wsB, b, { networkId: net.id, joinKey: net.joinKey, name: 'bravo' });
      const mismatch = await wsJson(wsB);
      assert.equal(mismatch.type, 'welcome');
      assert.equal(mismatch.status, 'mismatch');

      // mismatch 连接的转发被阻断：B 发帧 A 不得收到
      wsB.send(frame({ src: b.nodeId, dst: a.nodeId }));
      await wsSilence(wsA, 150);

      let topo = await getTopology(gw, net.id);
      assert.equal(topo.members.find((m) => m.nodeId === b.nodeId).status, 'mismatch');

      // 管理员 repin → 候选公钥（B 的真钥匙）提升，挂起连接实时恢复
      const res = await api(gw.base, 'POST', `/api/v1/networks/${net.id}/members/${b.nodeId}/repin`, { cookie: gw.tenantCookie });
      assert.equal(res.status, 200, JSON.stringify(res.json));
      const promoted = await wsJson(wsB);
      assert.equal(promoted.type, 'welcome');
      assert.equal(promoted.status, 'authorized');
      assert.deepEqual(promoted.peers.map((p) => p.nodeId), [a.nodeId]);
      const joinedAtA = await wsJson(wsA);
      assert.equal(joinedAtA.type, 'peer-joined');
      assert.equal(joinedAtA.nodeId, b.nodeId);
      const punchAtA = await wsJson(wsA);
      assert.equal(punchAtA.type, 'punch-coordinate');
      assert.equal(punchAtA.peerNodeId, b.nodeId);

      // 恢复后二进制帧原样中转
      const payload = frame({ src: b.nodeId, dst: a.nodeId, payloadBytes: 24, seq: 7n });
      wsB.send(payload);
      assert.deepEqual(await wsBinary(wsA), payload);
      assert.equal((await getTopology(gw, net.id)).summary.onlineDevices, 2);
    } finally {
      await gw.close();
    }
  });
});

describe('双 UDP 端口 STUN 与 NAT 判定', () => {
  test('同源端口先后命中主/辅 → cone；不同源端口 → symmetric', async () => {
    const gw = await startGateway();
    try {
      const net = await createNetwork(gw, { mode: 'key' });
      const a = identity();
      const wsA = await wsOpen(gw.base);
      await authNode(wsA, a, { networkId: net.id, joinKey: net.joinKey, lanEndpoints: ['203.0.113.9:40000'] });
      assert.equal((await wsJson(wsA)).status, 'authorized');
      const { primaryPort, altPort } = gw.udp;
      assert.notEqual(primaryPort, 0);
      assert.notEqual(altPort, 0);

      // cone：同一个本地 socket 先后探测两个端口 → 两次反射地址一致
      const s1 = await udpSocket();
      const localPort = s1.address().port;
      udpProbe(s1, primaryPort, a, { networkId: net.id, nonce: 'aa01' });
      const reply1 = await udpRecv(s1);
      assert.equal(reply1.type, 'stun-reply');
      assert.equal(reply1.nonce, 'aa01');
      assert.equal(reply1.reflexiveIp, '127.0.0.1');
      assert.equal(reply1.reflexivePort, localPort);
      assert.equal(reply1.serverPortRole, 'primary');

      udpProbe(s1, altPort, a, { networkId: net.id, nonce: 'aa01' });
      const reply2 = await udpRecv(s1);
      assert.equal(reply2.serverPortRole, 'alt');
      assert.equal(reply2.reflexivePort, localPort);
      assert.equal(reply2.nonce, 'aa01');

      // 反射地址不在 lanEndpoints 里 → cone（而非 public）
      assert.deepEqual(gw.natRecords.at(-1), {
        networkId: net.id,
        nodeId: a.nodeId,
        natType: 'cone',
        reflexiveIp: '127.0.0.1',
        reflexivePort: localPort,
        serverPortRole: 'alt',
      });
      assert.equal((await getTopology(gw, net.id)).members.find((m) => m.nodeId === a.nodeId).natType, 'cone', '内存 natType 实时可见');
      s1.close();

      // symmetric：两次探测来自不同本地端口 → 反射端口不同
      const s2 = await udpSocket();
      const s3 = await udpSocket();
      udpProbe(s2, primaryPort, a, { networkId: net.id, nonce: 'bb01' });
      const reply3 = await udpRecv(s2);
      assert.equal(reply3.serverPortRole, 'primary');
      udpProbe(s3, altPort, a, { networkId: net.id, nonce: 'bb01' });
      const reply4 = await udpRecv(s3);
      assert.equal(reply4.serverPortRole, 'alt');
      assert.notEqual(reply4.reflexivePort, reply3.reflexivePort);
      assert.equal(gw.natRecords.at(-1).natType, 'symmetric');
      assert.equal((await getTopology(gw, net.id)).members.find((m) => m.nodeId === a.nodeId).natType, 'symmetric');
      s2.close();
      s3.close();
    } finally {
      await gw.close();
    }
  });

  test('反射地址与 lanEndpoints 完全一致 → public', async () => {
    const gw = await startGateway();
    try {
      const net = await createNetwork(gw, { mode: 'key' });
      const a = identity();
      const s0 = await udpSocket();
      const publicPort = s0.address().port;
      const wsA = await wsOpen(gw.base);
      await authNode(wsA, a, { networkId: net.id, joinKey: net.joinKey, lanEndpoints: [`127.0.0.1:${publicPort}`] });
      assert.equal((await wsJson(wsA)).status, 'authorized');
      const { primaryPort, altPort } = gw.udp;
      udpProbe(s0, primaryPort, a, { networkId: net.id, nonce: 'aa01' });
      await udpRecv(s0);
      udpProbe(s0, altPort, a, { networkId: net.id, nonce: 'aa01' });
      await udpRecv(s0);
      assert.equal(gw.natRecords.at(-1).natType, 'public');
      s0.close();
    } finally {
      await gw.close();
    }
  });

  test('伪造签名与过期时间戳的探测被静默丢弃（不回包、不改 NAT）', async () => {
    const gw = await startGateway();
    try {
      const net = await createNetwork(gw, { mode: 'key' });
      const a = identity();
      const wsA = await wsOpen(gw.base);
      await authNode(wsA, a, { networkId: net.id, joinKey: net.joinKey });
      assert.equal((await wsJson(wsA)).status, 'authorized');
      const { primaryPort, altPort } = gw.udp;
      const s = await udpSocket();

      udpProbe(s, primaryPort, a, { networkId: net.id, signIt: false });
      await udpSilence(s, 120);
      udpProbe(s, primaryPort, a, { networkId: net.id, timestamp: Date.now() - 6 * 60_000 });
      await udpSilence(s, 120);
      assert.equal(gw.natRecords.length, 0, '没有任何 NAT 判定');
      s.close();
    } finally {
      await gw.close();
    }
  });

  test('STUN 准入与时间戳窗口先于 Ed25519 验签执行（未准入或过窗请求不触发验签）', async (t) => {
    let admitCalls = 0;
    const stun = new UdpStunService({
      primaryPort: 0,
      host: '127.0.0.1',
      onNatDetected: () => {},
      admitProbe: () => {
        admitCalls += 1;
        return null;
      },
    });
    const { primaryPort } = await stun.bind();
    const s = await udpSocket();
    t.after(async () => {
      s.close();
      await stun.close();
    });
    const a = identity();
    const netId = '0123456789abcdef';

    // 1) Expired timestamp -> dropped before admitProbe and signature verification
    udpProbe(s, primaryPort, a, { networkId: netId, timestamp: Date.now() - 10 * 60_000 });
    await udpSilence(s, 80);
    assert.equal(admitCalls, 0, 'out-of-window timestamp must drop before admitProbe');

    // 2) In-window timestamp + forged signature -> admitProbe runs BEFORE verifyStunProbeSignature
    udpProbe(s, primaryPort, a, { networkId: netId, timestamp: Date.now(), signIt: false });
    await waitFor(() => admitCalls === 1, 'admitProbe should run before signature verification');
    await udpSilence(s, 80);
    assert.equal(admitCalls, 1);
  });

  test('FIX-3/PC-02：反射端点首次确定或变化时向同网同伴补发 punch-coordinate', async () => {
    const gw = await startGateway();
    const socks = [];
    const mkSock = async () => { const sock = await udpSocket(); socks.push(sock); return sock; };
    try {
      const { net, a, b, wsA, wsB } = await setupPair(gw);
      const { primaryPort, altPort } = gw.udp;

      // PC-02 时序：主口先到 → 立即向同伴与本端双向补发携带反射端点的坐标（natType unknown，
      // 辅口尚未配对）；辅口随后到达完成 cone 分类 → natType 变化触发双向补发
      const s1 = await mkSock();
      const p1 = s1.address().port;
      udpProbe(s1, primaryPort, a, { networkId: net.id, nonce: 'aa01' });
      await udpRecv(s1);
      const punchUnknown = await wsJson(wsB);
      assert.equal(punchUnknown.type, 'punch-coordinate');
      assert.equal(punchUnknown.peerNodeId, a.nodeId);
      assert.equal(punchUnknown.publicKeyHex, a.publicKeyHex, '补发打洞坐标必须携带对端公钥');
      assert.equal(punchUnknown.reflexiveEndpoint, `127.0.0.1:${p1}`);
      assert.equal(punchUnknown.natType, 'unknown', '主口观察必须先行发布（辅口未配对 → unknown）');
      assert.equal(punchUnknown.startAfterMs, 20);
      const punchAtA = await wsJson(wsA);
      assert.equal(punchAtA.type, 'punch-coordinate');
      assert.equal(punchAtA.peerNodeId, b.nodeId);
      assert.equal(punchAtA.publicKeyHex, b.publicKeyHex);
      assert.equal(punchAtA.reflexiveEndpoint, null);
      assert.equal(punchAtA.startAfterMs, punchUnknown.startAfterMs, '双向补发必须携带一致的 startAfterMs');
      udpProbe(s1, altPort, a, { networkId: net.id, nonce: 'aa01' });
      await udpRecv(s1);
      assert.equal(gw.natRecords.at(-1).natType, 'cone', '辅口配对完成 cone 分类');
      const punchCone = await wsJson(wsB);
      assert.equal(punchCone.type, 'punch-coordinate');
      assert.equal(punchCone.peerNodeId, a.nodeId);
      assert.equal(punchCone.reflexiveEndpoint, `127.0.0.1:${p1}`);
      assert.equal(punchCone.natType, 'cone');
      assert.equal(punchCone.portDelta, undefined);
      const punchAtACone = await wsJson(wsA);
      assert.equal(punchAtACone.type, 'punch-coordinate');
      assert.equal(punchAtACone.peerNodeId, b.nodeId);
      assert.equal(punchAtACone.startAfterMs, punchCone.startAfterMs);
      await Promise.all([wsPongBarrier(wsB), wsPongBarrier(wsA)]);
      assert.equal(wsB.__textQueue.length + wsB.__binaryQueue.length, 0, '无后续变化 → 不重复补发');
      assert.equal(wsA.__textQueue.length + wsA.__binaryQueue.length, 0, '本端同样不再重复补发');

      // 反射端点变化（主口换新源端口、新轮次 nonce）：不再与上一轮残留辅口跨轮配对，
      // 先以新主口端点与 natType=unknown 补发；待新轮次同 nonce 辅口到达后，
      // 才配对发布真实 symmetric 分类与 portDelta = p3 - p2（端点仍取主口 p2）
      const s2 = await mkSock();
      const s3 = await mkSock();
      const p2 = s2.address().port;
      const p3 = s3.address().port;
      udpProbe(s2, primaryPort, a, { networkId: net.id, nonce: 'bb01' });
      await udpRecv(s2);
      const punchUnknown2 = await wsJson(wsB);
      assert.equal(punchUnknown2.type, 'punch-coordinate');
      assert.equal(punchUnknown2.peerNodeId, a.nodeId);
      assert.equal(punchUnknown2.reflexiveEndpoint, `127.0.0.1:${p2}`);
      assert.equal(punchUnknown2.natType, 'unknown');
      assert.equal(punchUnknown2.portDelta, undefined);
      const punchAtA2 = await wsJson(wsA);
      assert.equal(punchAtA2.type, 'punch-coordinate');
      assert.equal(punchAtA2.peerNodeId, b.nodeId);
      assert.equal(punchAtA2.publicKeyHex, b.publicKeyHex);
      assert.equal(punchAtA2.reflexiveEndpoint, null);
      assert.equal(punchAtA2.startAfterMs, punchUnknown2.startAfterMs, '端点变化时双向补发携带一致 startAfterMs');

      udpProbe(s3, altPort, a, { networkId: net.id, nonce: 'bb01' });
      await udpRecv(s3);
      assert.equal(gw.natRecords.at(-1).reflexivePort, p2, '辅口配对发布的反射端点也以主口观察为准');
      assert.equal(gw.natRecords.at(-1).portDelta, p3 - p2);
      const punchSym2 = await wsJson(wsB);
      assert.equal(punchSym2.type, 'punch-coordinate');
      assert.equal(punchSym2.peerNodeId, a.nodeId);
      assert.equal(punchSym2.reflexiveEndpoint, `127.0.0.1:${p2}`);
      assert.equal(punchSym2.natType, 'symmetric');
      assert.equal(punchSym2.portDelta, p3 - p2);
      const punchAtA3 = await wsJson(wsA);
      assert.equal(punchAtA3.type, 'punch-coordinate');
      assert.equal(punchAtA3.peerNodeId, b.nodeId);
      assert.equal(punchAtA3.startAfterMs, punchSym2.startAfterMs, '步长变化时双向补发携带一致 startAfterMs');
      await Promise.all([wsPongBarrier(wsB), wsPongBarrier(wsA)]);
      assert.equal(wsB.__textQueue.length + wsB.__binaryQueue.length, 0, '端点与步长不变时不重复补发');
      assert.equal(wsA.__textQueue.length + wsA.__binaryQueue.length, 0, '本端同样不再重复补发');
    } finally {
      for (const sock of socks.splice(0)) sock.close();
      await gw.close();
    }
  });

  // ------------------------------------------------------------ PC-02：主口可达即发布

  test('PC-02：主口单独可达（辅助口黑洞）→ 立即发布反射端点，natType unknown', async () => {
    const gw = await startGateway();
    const socks = [];
    const mkSock = async () => { const sock = await udpSocket(); socks.push(sock); return sock; };
    try {
      const { net, a, b, wsB } = await setupPair(gw);
      const { primaryPort } = gw.udp;

      // 只探测主口：辅助口的包从未发出——对网关而言与「辅助口实际丢包」不可区分
      const s1 = await mkSock();
      const p1 = s1.address().port;
      udpProbe(s1, primaryPort, a, { networkId: net.id, nonce: 'cc01' });
      const reply = await udpRecv(s1);
      assert.equal(reply.type, 'stun-reply');
      assert.equal(reply.serverPortRole, 'primary');

      // 观察流：主口回包后立即发布一条 unknown 记录（现状：完全没有记录）
      assert.deepEqual(gw.natRecords.at(-1), {
        networkId: net.id,
        nodeId: a.nodeId,
        natType: 'unknown',
        reflexiveIp: '127.0.0.1',
        reflexivePort: p1,
        serverPortRole: 'primary',
      });

      // 可观察拓扑：A 的反射端点已登记（现状 lastIp 为 null）
      const row = (await getTopology(gw, net.id)).members.find((m) => m.nodeId === a.nodeId);
      assert.equal(row.natType, 'unknown');
      assert.equal(row.lastIp, '127.0.0.1');

      // 实际数据调用证据：同伴 B 收到携带 A 反射端点的补发打洞坐标
      const punch = await wsJson(wsB);
      assert.equal(punch.type, 'punch-coordinate');
      assert.equal(punch.peerNodeId, a.nodeId);
      assert.equal(punch.reflexiveEndpoint, `127.0.0.1:${p1}`);
      assert.equal(punch.natType, 'unknown');
    } finally {
      for (const sock of socks.splice(0)) sock.close();
      await gw.close();
    }
  });

  test('PC-02：辅助口关闭（altPort null）→ 主口观察同样立即发布', async () => {
    const gw = await startGateway({ stunAltDisabled: true });
    const socks = [];
    const mkSock = async () => { const sock = await udpSocket(); socks.push(sock); return sock; };
    try {
      const net = await createNetwork(gw, { mode: 'key' });
      const a = identity();
      const wsA = await wsOpen(gw.base);
      await authNode(wsA, a, { networkId: net.id, joinKey: net.joinKey });
      assert.equal((await wsJson(wsA)).status, 'authorized');
      assert.equal(gw.udp.altPort, null, '夹具确认辅助口已关闭');

      const s1 = await mkSock();
      const p1 = s1.address().port;
      udpProbe(s1, gw.udp.primaryPort, a, { networkId: net.id, nonce: 'dd01' });
      const reply = await udpRecv(s1);
      assert.equal(reply.serverPortRole, 'primary');

      assert.deepEqual(gw.natRecords.at(-1), {
        networkId: net.id,
        nodeId: a.nodeId,
        natType: 'unknown',
        reflexiveIp: '127.0.0.1',
        reflexivePort: p1,
        serverPortRole: 'primary',
      });
      const row = (await getTopology(gw, net.id)).members.find((m) => m.nodeId === a.nodeId);
      assert.equal(row.natType, 'unknown');
      assert.equal(row.lastIp, '127.0.0.1');
    } finally {
      for (const sock of socks.splice(0)) sock.close();
      await gw.close();
    }
  });

  test('PC-02：只辅助口可达不发布——先辅助后主口，端点以主口观察为准', async () => {
    const gw = await startGateway();
    const socks = [];
    const mkSock = async () => { const sock = await udpSocket(); socks.push(sock); return sock; };
    try {
      const net = await createNetwork(gw, { mode: 'key' });
      const a = identity();
      const wsA = await wsOpen(gw.base);
      await authNode(wsA, a, { networkId: net.id, joinKey: net.joinKey });
      assert.equal((await wsJson(wsA)).status, 'authorized');
      const { primaryPort, altPort } = gw.udp;

      // 辅助口先到：只记槽位等主口配对，绝不冒充主口端点发布
      const altSock = await mkSock();
      const altPort0 = altSock.address().port;
      udpProbe(altSock, altPort, a, { networkId: net.id, nonce: 'ee01' });
      await udpRecv(altSock);
      assert.equal(gw.natRecords.length, 0, '仅辅助口可达不得产生任何 NAT 记录');

      // 主口后到（不同源端口 → symmetric）：发布端点必须取主口观察
      const primarySock = await mkSock();
      const primaryPort0 = primarySock.address().port;
      udpProbe(primarySock, primaryPort, a, { networkId: net.id, nonce: 'ee01' });
      await udpRecv(primarySock);
      assert.deepEqual(gw.natRecords.at(-1), {
        networkId: net.id,
        nodeId: a.nodeId,
        natType: 'symmetric',
        reflexiveIp: '127.0.0.1',
        reflexivePort: primaryPort0,
        serverPortRole: 'primary',
        portDelta: altPort0 - primaryPort0,
      });
      const row = (await getTopology(gw, net.id)).members.find((m) => m.nodeId === a.nodeId);
      assert.equal(row.natType, 'symmetric');
      assert.equal(row.lastIp, '127.0.0.1');
    } finally {
      for (const sock of socks.splice(0)) sock.close();
      await gw.close();
    }
  });

  test('PC-02：新鲜配对才分类——窗内反复主口更新继续配对，过窗正确降级 unknown', async () => {
    let fakeNow = Date.now();
    const gw = await startGateway({ stunWindowMs: 80, stunNow: () => fakeNow });
    const socks = [];
    const mkSock = async () => { const sock = await udpSocket(); socks.push(sock); return sock; };
    try {
      const { net, a, b, wsB } = await setupPair(gw);
      const { primaryPort, altPort } = gw.udp;

      // 双端口正常分类 → cone
      const s1 = await mkSock();
      const p1 = s1.address().port;
      udpProbe(s1, primaryPort, a, { networkId: net.id, nonce: 'ff01' });
      await udpRecv(s1);
      const punchUnknown = await wsJson(wsB);
      assert.equal(punchUnknown.reflexiveEndpoint, `127.0.0.1:${p1}`);
      assert.equal(punchUnknown.natType, 'unknown');
      udpProbe(s1, altPort, a, { networkId: net.id, nonce: 'ff01' });
      await udpRecv(s1);
      assert.equal(gw.natRecords.at(-1).natType, 'cone');
      const punchCone = await wsJson(wsB);
      assert.equal(punchCone.reflexiveEndpoint, `127.0.0.1:${p1}`);
      assert.equal(punchCone.natType, 'cone');

      // 窗口内同轮次主口更新（同 nonce 新源端口）：同代同轮辅口仍新鲜 → 继续配对分类
      // （不同源端口 → symmetric），不是无条件先发 unknown
      const s2 = await mkSock();
      const p2 = s2.address().port;
      udpProbe(s2, primaryPort, a, { networkId: net.id, nonce: 'ff01' });
      await udpRecv(s2);
      assert.deepEqual(gw.natRecords.at(-1), {
        networkId: net.id,
        nodeId: a.nodeId,
        natType: 'symmetric',
        reflexiveIp: '127.0.0.1',
        reflexivePort: p2,
        serverPortRole: 'primary',
        portDelta: p1 - p2,
      });
      const punchSymmetric = await wsJson(wsB);
      assert.equal(punchSymmetric.reflexiveEndpoint, `127.0.0.1:${p2}`);
      assert.equal(punchSymmetric.natType, 'symmetric');
      assert.equal(punchSymmetric.portDelta, p1 - p2);

      // 等 > windowMs：主辅槽位过期。此后即使同 nonce 仅主口到达也没有新鲜配对——
      // 正确降级为 unknown（诚实反映「当前分类不可知」），端点照常更新
      fakeNow += 120;
      const s3 = await mkSock();
      const p3 = s3.address().port;
      udpProbe(s3, primaryPort, a, { networkId: net.id, nonce: 'ff01' });
      await udpRecv(s3);
      assert.deepEqual(gw.natRecords.at(-1), {
        networkId: net.id,
        nodeId: a.nodeId,
        natType: 'unknown',
        reflexiveIp: '127.0.0.1',
        reflexivePort: p3,
        serverPortRole: 'primary',
      });
      const punchDowngrade = await wsJson(wsB);
      assert.equal(punchDowngrade.reflexiveEndpoint, `127.0.0.1:${p3}`);
      assert.equal(punchDowngrade.natType, 'unknown');
      const row = (await getTopology(gw, net.id)).members.find((m) => m.nodeId === a.nodeId);
      assert.equal(row.natType, 'unknown', '过窗后的 unknown 是正确降级，不得沿用旧分类');
    } finally {
      for (const sock of socks.splice(0)) sock.close();
      await gw.close();
    }
  });

  test('PC-02：正常重连后代次守卫——旧连接的分类不混入新连接', async () => {
    const gw = await startGateway();
    const socks = [];
    const mkSock = async () => { const sock = await udpSocket(); socks.push(sock); return sock; };
    try {
      const net = await createNetwork(gw, { mode: 'key' });
      const a = identity();
      const wsA = await wsOpen(gw.base);
      await authNode(wsA, a, { networkId: net.id, joinKey: net.joinKey });
      assert.equal((await wsJson(wsA)).status, 'authorized');
      const { primaryPort, altPort } = gw.udp;

      // 连接代次 1：双端口 cone
      const s1 = await mkSock();
      udpProbe(s1, primaryPort, a, { networkId: net.id, nonce: 'ab01' });
      await udpRecv(s1);
      udpProbe(s1, altPort, a, { networkId: net.id, nonce: 'ab01' });
      await udpRecv(s1);
      assert.equal(gw.natRecords.at(-1).natType, 'cone');

      // 服务端断开 → 同一身份重新入网（新连接代次 2）
      const conn = gw.hub.conns.get(net.id)?.get(a.nodeId);
      assert.ok(conn, 'A 在路由表');
      conn.ws.close();
      await wsClosed(wsA);
      const wsA2 = await wsOpen(gw.base);
      await authNode(wsA2, a, { networkId: net.id, joinKey: net.joinKey });
      assert.equal((await wsJson(wsA2)).status, 'authorized');

      // 新代次仅主口探测（即使复用了同一 nonce）：必须发布 unknown——既不能沿用旧代次的 cone，
      // 也不能沉默（新连接没有反射端点可供同伴打洞）
      const s2 = await mkSock();
      const p2 = s2.address().port;
      udpProbe(s2, primaryPort, a, { networkId: net.id, nonce: 'ab01' });
      await udpRecv(s2);
      assert.deepEqual(gw.natRecords.at(-1), {
        networkId: net.id,
        nodeId: a.nodeId,
        natType: 'unknown',
        reflexiveIp: '127.0.0.1',
        reflexivePort: p2,
        serverPortRole: 'primary',
      });
      const row = (await getTopology(gw, net.id)).members.find((m) => m.nodeId === a.nodeId);
      assert.equal(row.natType, 'unknown', '旧代次分类不得混入新连接');
    } finally {
      for (const sock of socks.splice(0)) sock.close();
      await gw.close();
    }
  });

  test('PC-02：同网多成员各自观察不串——记录与端点按节点各归各', async () => {
    const gw = await startGateway();
    const socks = [];
    const mkSock = async () => { const sock = await udpSocket(); socks.push(sock); return sock; };
    try {
      const { net, a, b } = await setupPair(gw);
      const { primaryPort } = gw.udp;
      const sockA = await mkSock();
      const sockB = await mkSock();
      const portA = sockA.address().port;
      const portB = sockB.address().port;
      udpProbe(sockA, primaryPort, a, { networkId: net.id, nonce: 'cd01' });
      await udpRecv(sockA);
      udpProbe(sockB, primaryPort, b, { networkId: net.id, nonce: 'cd02' });
      await udpRecv(sockB);

      const rows = (await getTopology(gw, net.id)).members;
      assert.equal(rows.find((m) => m.nodeId === a.nodeId).natType, 'unknown');
      assert.equal(rows.find((m) => m.nodeId === b.nodeId).natType, 'unknown');
      const recA = gw.natRecords.find((r) => r.nodeId === a.nodeId);
      const recB = gw.natRecords.find((r) => r.nodeId === b.nodeId);
      assert.equal(recA.reflexivePort, portA, 'A 的记录带 A 自己的反射端口');
      assert.equal(recB.reflexivePort, portB, 'B 的记录带 B 自己的反射端口');
    } finally {
      for (const sock of socks.splice(0)) sock.close();
      await gw.close();
    }
  });

  test('端口变化后 10 秒内跨轮重探（辅口丢失/延迟）不误判 symmetric，同轮辅口到达后恢复准确分类', async () => {
    const gw = await startGateway();
    const socks = [];
    const mkSock = async () => { const sock = await udpSocket(); socks.push(sock); return sock; };
    try {
      const { net, a, wsB } = await setupPair(gw);
      const { primaryPort, altPort } = gw.udp;

      // Round 1：旧端口 s1 完整探测 → cone
      const s1 = await mkSock();
      const p1 = s1.address().port;
      udpProbe(s1, primaryPort, a, { networkId: net.id, nonce: '11aa' });
      await udpRecv(s1);
      assert.equal((await wsJson(wsB)).natType, 'unknown');
      udpProbe(s1, altPort, a, { networkId: net.id, nonce: '11aa' });
      await udpRecv(s1);
      const round1Punch = await wsJson(wsB);
      assert.equal(round1Punch.natType, 'cone');
      assert.equal(round1Punch.reflexiveEndpoint, `127.0.0.1:${p1}`);
      assert.equal(round1Punch.portDelta, undefined);

      // Round 2：10s 窗口内端口切换为 s2 并使用新 nonce 重探，辅口包丢失/延迟
      const s2 = await mkSock();
      const p2 = s2.address().port;
      assert.notEqual(p2, p1);
      udpProbe(s2, primaryPort, a, { networkId: net.id, nonce: '22bb' });
      await udpRecv(s2);

      // 不得与 Round 1 的旧辅口槽位跨轮配对，不得广播 symmetric 或错误 portDelta
      assert.deepEqual(gw.natRecords.at(-1), {
        networkId: net.id,
        nodeId: a.nodeId,
        natType: 'unknown',
        reflexiveIp: '127.0.0.1',
        reflexivePort: p2,
        serverPortRole: 'primary',
      });
      const round2PrimaryPunch = await wsJson(wsB);
      assert.equal(round2PrimaryPunch.type, 'punch-coordinate');
      assert.equal(round2PrimaryPunch.peerNodeId, a.nodeId);
      assert.equal(round2PrimaryPunch.reflexiveEndpoint, `127.0.0.1:${p2}`);
      assert.equal(round2PrimaryPunch.natType, 'unknown');
      assert.equal(round2PrimaryPunch.portDelta, undefined);

      // Round 2 同 nonce 辅口包随后到达 → 立即恢复准确 cone 分类
      udpProbe(s2, altPort, a, { networkId: net.id, nonce: '22bb' });
      await udpRecv(s2);
      assert.deepEqual(gw.natRecords.at(-1), {
        networkId: net.id,
        nodeId: a.nodeId,
        natType: 'cone',
        reflexiveIp: '127.0.0.1',
        reflexivePort: p2,
        serverPortRole: 'alt',
      });
      const round2AltPunch = await wsJson(wsB);
      assert.equal(round2AltPunch.type, 'punch-coordinate');
      assert.equal(round2AltPunch.peerNodeId, a.nodeId);
      assert.equal(round2AltPunch.reflexiveEndpoint, `127.0.0.1:${p2}`);
      assert.equal(round2AltPunch.natType, 'cone');
      assert.equal(round2AltPunch.portDelta, undefined);
    } finally {
      for (const sock of socks.splice(0)) sock.close();
      await gw.close();
    }
  });

  test('nonce 大小写规范化配对，且迟到的旧轮次辅口包不会覆盖新轮次已配对槽位', async () => {
    const gw = await startGateway();
    const socks = [];
    const mkSock = async () => { const sock = await udpSocket(); socks.push(sock); return sock; };
    try {
      const { net, a, wsB } = await setupPair(gw);
      const { primaryPort, altPort } = gw.udp;
      const t1 = Date.now() - 2000;
      const t2 = t1 + 1000;

      // Round 1 仅主口先到，辅口在网络中延迟
      const s1 = await mkSock();
      udpProbe(s1, primaryPort, a, { networkId: net.id, nonce: 'AA11', timestamp: t1 });
      await udpRecv(s1);
      assert.equal((await wsJson(wsB)).natType, 'unknown');

      // Round 2 主口大写 nonce + 辅口小写 nonce → 规范化后成功配对为 cone
      const s2 = await mkSock();
      const p2 = s2.address().port;
      udpProbe(s2, primaryPort, a, { networkId: net.id, nonce: 'BB22', timestamp: t2 });
      const r2Primary = await udpRecv(s2);
      assert.equal(r2Primary.nonce, 'bb22');
      assert.equal((await wsJson(wsB)).natType, 'unknown');

      udpProbe(s2, altPort, a, { networkId: net.id, nonce: 'bb22', timestamp: t2 });
      const r2Alt = await udpRecv(s2);
      assert.equal(r2Alt.nonce, 'bb22');
      assert.equal(gw.natRecords.at(-1).natType, 'cone');
      const r2Punch = await wsJson(wsB);
      assert.equal(r2Punch.natType, 'cone');
      assert.equal(r2Punch.reflexiveEndpoint, `127.0.0.1:${p2}`);

      // Round 1 迟到的辅口包到达 → 正常回显 stun-reply，但不发布观察也不覆盖 Round 2 的辅口槽位
      const recordsBeforeLateAlt = gw.natRecords.length;
      udpProbe(s1, altPort, a, { networkId: net.id, nonce: 'aa11', timestamp: t1 });
      const lateAltReply = await udpRecv(s1);
      assert.equal(lateAltReply.nonce, 'aa11');
      assert.equal(gw.natRecords.length, recordsBeforeLateAlt, '迟到的旧轮次辅口包不得触发发布');
      await wsPongBarrier(wsB);
      assert.equal(wsB.__textQueue.length + wsB.__binaryQueue.length, 0, '迟到的旧轮次辅口包不得向同伴广播');

      // Round 2 同轮主口重试到达 → 仍可与未被覆盖的 Round 2 辅口槽位保持 cone 配对（不会降级 unknown）
      udpProbe(s2, primaryPort, a, { networkId: net.id, nonce: 'bb22', timestamp: t2 });
      await udpRecv(s2);
      assert.deepEqual(gw.natRecords.at(-1), {
        networkId: net.id,
        nodeId: a.nodeId,
        natType: 'cone',
        reflexiveIp: '127.0.0.1',
        reflexivePort: p2,
        serverPortRole: 'primary',
      });
    } finally {
      for (const sock of socks.splice(0)) sock.close();
      await gw.close();
    }
  });

  test('迟到的旧轮次主口包不会覆盖新轮次槽位或回退 unknown，同轮重传与更新轮次主口更新仍正常工作', async () => {
    const gw = await startGateway();
    const socks = [];
    const mkSock = async () => { const sock = await udpSocket(); socks.push(sock); return sock; };
    try {
      const { net, a, wsB } = await setupPair(gw);
      const { primaryPort, altPort } = gw.udp;
      const t1 = Date.now() - 3000;
      const t2 = t1 + 1000;
      const t3 = t2 + 1000;

      // Round 2 先完成主/辅双口探测 → cone:p2
      const s2 = await mkSock();
      const p2 = s2.address().port;
      udpProbe(s2, primaryPort, a, { networkId: net.id, nonce: '22bb', timestamp: t2 });
      await udpRecv(s2);
      assert.equal((await wsJson(wsB)).natType, 'unknown');
      udpProbe(s2, altPort, a, { networkId: net.id, nonce: '22bb', timestamp: t2 });
      await udpRecv(s2);
      const r2Punch = await wsJson(wsB);
      assert.equal(r2Punch.natType, 'cone');
      assert.equal(r2Punch.reflexiveEndpoint, `127.0.0.1:${p2}`);

      // Round 1 迟到的主口包（更早 probeAt、旧端口 p1）到达 → 仅回显 stun-reply，不覆盖主口槽位也不发布 unknown
      const s1 = await mkSock();
      const p1 = s1.address().port;
      assert.notEqual(p1, p2);
      const recordsBeforeStalePrimary = gw.natRecords.length;
      udpProbe(s1, primaryPort, a, { networkId: net.id, nonce: '11aa', timestamp: t1 });
      const stalePrimaryReply = await udpRecv(s1);
      assert.equal(stalePrimaryReply.nonce, '11aa');
      assert.equal(stalePrimaryReply.reflexivePort, p1);
      assert.equal(gw.natRecords.length, recordsBeforeStalePrimary, '迟到的旧轮次主口包不得触发发布');
      await wsPongBarrier(wsB);
      assert.equal(wsB.__textQueue.length + wsB.__binaryQueue.length, 0, '迟到的旧轮次主口包不得向同伴广播');
      assert.equal((await getTopology(gw, net.id)).members.find((m) => m.nodeId === a.nodeId).natType, 'cone');

      // Round 2 同轮主口重传仍被允许并维持 cone:p2
      udpProbe(s2, primaryPort, a, { networkId: net.id, nonce: '22bb', timestamp: t2 });
      await udpRecv(s2);
      assert.deepEqual(gw.natRecords.at(-1), {
        networkId: net.id,
        nodeId: a.nodeId,
        natType: 'cone',
        reflexiveIp: '127.0.0.1',
        reflexivePort: p2,
        serverPortRole: 'primary',
      });

      // Round 3 更新轮次仅主口到达 → 正常更新主口端点并发布 unknown
      const s3 = await mkSock();
      const p3 = s3.address().port;
      assert.notEqual(p3, p2);
      udpProbe(s3, primaryPort, a, { networkId: net.id, nonce: '33cc', timestamp: t3 });
      await udpRecv(s3);
      assert.deepEqual(gw.natRecords.at(-1), {
        networkId: net.id,
        nodeId: a.nodeId,
        natType: 'unknown',
        reflexiveIp: '127.0.0.1',
        reflexivePort: p3,
        serverPortRole: 'primary',
      });
      const r3Punch = await wsJson(wsB);
      assert.equal(r3Punch.natType, 'unknown');
      assert.equal(r3Punch.reflexiveEndpoint, `127.0.0.1:${p3}`);
    } finally {
      for (const sock of socks.splice(0)) sock.close();
      await gw.close();
    }
  });

  test('旧轮次迟到的完整主辅成对探测（正序与逆序）均被忽略且不破坏新轮次槽位', async () => {
    const gw = await startGateway();
    const socks = [];
    const mkSock = async () => { const sock = await udpSocket(); socks.push(sock); return sock; };
    try {
      const { net, a, wsB } = await setupPair(gw);
      const { primaryPort, altPort } = gw.udp;
      const t0 = Date.now() - 4000;
      const t1 = t0 + 1000;
      const t2 = t1 + 1000;

      // Round 2 完成配对 → cone:p2
      const s2 = await mkSock();
      const p2 = s2.address().port;
      udpProbe(s2, primaryPort, a, { networkId: net.id, nonce: 'bb22', timestamp: t2 });
      await udpRecv(s2);
      assert.equal((await wsJson(wsB)).natType, 'unknown');
      udpProbe(s2, altPort, a, { networkId: net.id, nonce: 'bb22', timestamp: t2 });
      await udpRecv(s2);
      const r2Punch = await wsJson(wsB);
      assert.equal(r2Punch.natType, 'cone');
      assert.equal(r2Punch.reflexiveEndpoint, `127.0.0.1:${p2}`);

      const recordsBeforeLatePairs = gw.natRecords.length;

      // Round 1 迟到的完整一对（先主后辅）→ 均正常回显 stun-reply，但不写槽位也不发布
      const s1 = await mkSock();
      udpProbe(s1, primaryPort, a, { networkId: net.id, nonce: 'aa11', timestamp: t1 });
      assert.equal((await udpRecv(s1)).nonce, 'aa11');
      udpProbe(s1, altPort, a, { networkId: net.id, nonce: 'aa11', timestamp: t1 });
      assert.equal((await udpRecv(s1)).nonce, 'aa11');

      // Round 0 迟到的完整一对（先辅后主）→ 同样完全忽略
      const s0 = await mkSock();
      udpProbe(s0, altPort, a, { networkId: net.id, nonce: 'aa00', timestamp: t0 });
      assert.equal((await udpRecv(s0)).nonce, 'aa00');
      udpProbe(s0, primaryPort, a, { networkId: net.id, nonce: 'aa00', timestamp: t0 });
      assert.equal((await udpRecv(s0)).nonce, 'aa00');

      assert.equal(gw.natRecords.length, recordsBeforeLatePairs, '旧轮次迟到的完整主辅对不得触发发布');
      await wsPongBarrier(wsB);
      assert.equal(wsB.__textQueue.length + wsB.__binaryQueue.length, 0, '旧轮次迟到的完整主辅对不得向同伴广播');
      assert.equal((await getTopology(gw, net.id)).members.find((m) => m.nodeId === a.nodeId).natType, 'cone');

      // 验证 Round 2 主/辅槽位均未被破坏：同轮重传仍保持 cone:p2
      udpProbe(s2, primaryPort, a, { networkId: net.id, nonce: 'bb22', timestamp: t2 });
      await udpRecv(s2);
      assert.deepEqual(gw.natRecords.at(-1), {
        networkId: net.id,
        nodeId: a.nodeId,
        natType: 'cone',
        reflexiveIp: '127.0.0.1',
        reflexivePort: p2,
        serverPortRole: 'primary',
      });
      udpProbe(s2, altPort, a, { networkId: net.id, nonce: 'bb22', timestamp: t2 });
      await udpRecv(s2);
      assert.deepEqual(gw.natRecords.at(-1), {
        networkId: net.id,
        nodeId: a.nodeId,
        natType: 'cone',
        reflexiveIp: '127.0.0.1',
        reflexivePort: p2,
        serverPortRole: 'alt',
      });
    } finally {
      for (const sock of socks.splice(0)) sock.close();
      await gw.close();
    }
  });

  test('IPv6 JSON stun-probe → ws-hub brackets reflexiveEndpoint and the peer layer parses it', async (t) => {
    const sock = dgram.createSocket({ type: 'udp6', ipv6Only: true });
    t.after(() => {
      try { sock.close(); } catch {}
    });
    try {
      await new Promise((resolve, reject) => {
        sock.once('error', reject);
        sock.bind(0, '::1', () => {
          sock.removeListener('error', reject);
          resolve();
        });
      });
    } catch {
      t.skip('IPv6 loopback unavailable in this environment');
      return;
    }
    const gw = await startGateway({ stunHost: '::1' });
    t.after(async () => {
      await gw.close();
    });
    const { net, a, wsB } = await setupPair(gw);
    const sourcePort = sock.address().port;
    udpProbe(sock, gw.udp.primaryPort, a, { networkId: net.id, nonce: 'e601', host: '::1' });
    const reply = await udpRecv(sock);
    assert.equal(reply.reflexiveIp, '::1');
    assert.equal(reply.reflexivePort, sourcePort);
    const punchLoopback = await wsJson(wsB);
    assert.equal(punchLoopback.type, 'punch-coordinate');
    assert.equal(punchLoopback.peerNodeId, a.nodeId);
    assert.equal(punchLoopback.reflexiveEndpoint, `[::1]:${sourcePort}`);

    gw.hub.applyNatObservation({
      networkId: net.id,
      nodeId: a.nodeId,
      natType: 'cone',
      reflexiveIp: '2001:db8::1',
      reflexivePort: 50000,
      serverPortRole: 'primary',
    });
    const punch = await wsJson(wsB);
    assert.equal(punch.type, 'punch-coordinate');
    assert.equal(punch.reflexiveEndpoint, '[2001:db8::1]:50000');
    assert.equal(
      classifyPunchEndpoint(punch.reflexiveEndpoint, ['2001:db8::1']),
      'lan',
      'ws-hub formatted endpoint must parse as IPv6 in the peer punch layer',
    );
    assert.equal(
      classifyPunchEndpoint('2001:db8::1:50000', ['2001:db8::1']),
      'p2p',
      'unbracketed endpoint is rejected by parseEndpoint',
    );
  });
});

describe('二进制帧中转与源地址防伪造', () => {
  test('forwards the first DATA frames in order after a slow primary lease, without resends', { timeout: 6000 }, async () => {
    const gate = Promise.withResolvers();
    const waiting = Promise.withResolvers();
    let queued = 0;
    const gw = await startGateway({
      relayMeter(store) {
        const meter = new RelayUsageMeter(':memory:', 'primary', {
          async reserve(input) {
            if (input.bytes > 0) await gate.promise;
            return store.reserveRelayLease(input);
          },
          settle: (batch) => store.settleRelayBatch(batch),
        });
        const defer = meter.deferFrame.bind(meter);
        meter.deferFrame = (...args) => {
          if (args[2] && ++queued === 2) waiting.resolve();
          return defer(...args);
        };
        return meter;
      },
    });
    try {
      const { a, b, wsA, wsB } = await setupPair(gw);
      const frames = [1n, 2n].map((seq) => frame({ src: a.nodeId, dst: b.nodeId, seq }));
      for (const payload of frames) wsA.send(payload);
      await Promise.race([waiting.promise, new Promise((_, reject) => {
        setTimeout(() => reject(new Error('DATA did not reach the lease queue')), 1000).unref();
      })]);
      gate.resolve();
      for (const payload of frames) assert.deepEqual(await wsBinary(wsB), payload);
    } finally {
      gate.resolve();
      await gw.close();
    }
  });

  test('授权节点互发 28B+密文帧原样到达；伪造 srcNodeId / 未知 dst / 垃圾帧被丢弃', async () => {
    const gw = await startGateway({ rateTickMs: 100 });
    try {
      const { net, a, b, wsA, wsB } = await setupPair(gw);

      // A → B 原样到达（网关不解密）
      const payload1 = frame({ src: a.nodeId, dst: b.nodeId, payloadBytes: 32, seq: 1n });
      wsA.send(payload1);
      assert.deepEqual(await wsBinary(wsB), payload1);
      // B → A 原样到达
      const payload2 = frame({ src: b.nodeId, dst: a.nodeId, payloadBytes: 8, seq: 2n, type: 5 });
      wsB.send(payload2);
      assert.deepEqual(await wsBinary(wsA), payload2);

      // 伪造 srcNodeId：A 冒充 C 发帧 → 丢弃、连接不断
      wsA.send(frame({ src: 'deadbeef', dst: b.nodeId }));
      await wsSilence(wsB, 70);
      // 未知 dst：静默丢弃
      wsA.send(frame({ src: a.nodeId, dst: 'cafebabe' }));
      await wsSilence(wsB, 70);
      // src === dst 自环：丢弃
      wsA.send(frame({ src: a.nodeId, dst: a.nodeId }));
      await wsSilence(wsB, 70);
      // 垃圾（太短/魔数错/超长）：丢弃且连接存活
      wsA.send(Buffer.from([0x5a, 0x52, 0x01]));
      wsA.send(frame({ src: a.nodeId, dst: b.nodeId, totalBytes: 44 }).fill(0x00, 0, 2));
      wsA.send(Buffer.concat([frame({ src: a.nodeId, dst: b.nodeId, totalBytes: 1200 }), Buffer.alloc(200)]));
      await wsSilence(wsB, 70);
      // A 的连接还活着：正常帧仍中转
      const payload3 = frame({ src: a.nodeId, dst: b.nodeId, seq: 3n });
      wsA.send(payload3);
      assert.deepEqual(await wsBinary(wsB), payload3);

      // 限速统计与拓扑速率联动
      assert.ok(gw.hub.limiter.pendingRelayBytes(net.id, a.nodeId) > 0, 'A 的中转字节进了待刷盘计数');
      const topo = await getTopology(gw, net.id);
      assert.ok(topo.summary.totalLiveRelayKbps > 0);
      assert.ok(topo.members.find((m) => m.nodeId === a.nodeId).liveRelayKbps > 0);

      // 3s 速率跳动（此处 tick=100ms）经 SSE 推送 topology-updated
      const tenant = gw.tenantCookie;
      const sse = await openSse(gw.base, `/api/v1/networks/${net.id}/events`, tenant);
      try {
        const snap = await sse.pullEvent();
        assert.equal(snap.event, 'snapshot');
        assert.equal(snap.data.network.id, net.id);
        const updated = await sse.waitFor((ev) => ev.event === 'topology-updated' && ev.data.summary.totalLiveRelayKbps > 0, 1500);
        assert.ok(updated.data.summary.totalLiveRelayKbps > 0);
      } finally {
        sse.close();
      }
    } finally {
      await gw.close();
    }
  });

  test('未入网连接（mismatch 挂起/pending）发帧一律丢弃', async () => {
    const gw = await startGateway();
    try {
      const net = await createNetwork(gw, { mode: 'key' });
      const a = identity();
      const wsA = await wsOpen(gw.base);
      await authNode(wsA, a, { networkId: net.id, joinKey: net.joinKey });
      assert.equal((await wsJson(wsA)).status, 'authorized');

      const outsider = identity(); // 未入网：直接发帧
      const wsOut = await wsOpen(gw.base);
      const challenge = await wsJson(wsOut);
      wsOut.send(Buffer.concat([Buffer.alloc(0), frame({ src: outsider.nodeId, dst: a.nodeId })]));
      await wsSilence(wsA, 150);
      assert.equal(challenge.type, 'challenge');
    } finally {
      await gw.close();
    }
  });

  test('遥测刷盘：中转字节经 flushMemberTelemetry 累加进成员行', async () => {
    const gw = await startGateway({ flushMs: 100 });
    try {
      const { net, a, b, wsA, wsB } = await setupPair(gw);

      const f1 = frame({ src: a.nodeId, dst: b.nodeId, payloadBytes: 20 }); // 28+20+16 = 64
      wsA.send(f1);
      await wsBinary(wsB);
      const f2 = frame({ src: b.nodeId, dst: a.nodeId, payloadBytes: 4 }); // 48
      wsB.send(f2);
      await wsBinary(wsA);

      await waitFor(async () => {
        const rows = await gw.store.listMembers(net.id);
        return (
          rows.find((m) => m.nodeId === a.nodeId)?.cumulativeRelayBytes === 64
          && rows.find((m) => m.nodeId === b.nodeId)?.cumulativeRelayBytes === 48
        );
      });
      const members = await gw.store.listMembers(net.id);
      const aRow = members.find((m) => m.nodeId === a.nodeId);
      const bRow = members.find((m) => m.nodeId === b.nodeId);
      assert.equal(aRow.cumulativeRelayBytes, 64);
      assert.equal(bRow.cumulativeRelayBytes, 48);
      assert.ok(aRow.lastSeenAt !== null);
    } finally {
      await gw.close();
    }
  });
});

// ---------------------------------------------------------------- PC-19 第一片：批次确认与串行化 flush
// 契约：flush 取稳定批次快照 → 写库 → 成功后才确认该批；失败保留可重试累计；
// 在途新增字节不被确认吞掉；定时/手动入口串行化共享同一 flush，重叠调用不重复
// 写同批，失败不毒化后续调用。无 WS 流量，直接经公开的 limiter/applyNatObservation
// 喂待写数据，真实 SqliteStore 断言落库结果。

describe('PC-19 第一片：遥测成功后确认、串行 flush 与失败保留', () => {
  const tick = () => new Promise((resolve) => setImmediate(resolve));

  /**
   * 独立 harness：真实 SqliteStore + 真实 hub（flushMs/rateTickMs 关闭），
   * store.flushMemberTelemetry 经原型委托包装出两个受控注入点：
   * failNext() 让下一次非空写入立即失败（受控测试错误）；hold() 扣住后续非空
   * 写入直到 releaseHeld()——用于观察写入在途期间的重叠 flush 行为。
   */
  async function startTelemetryHarness() {
    const store = new SqliteStore({
      seed: { allowSignup: false, maxNetworksPerUser: 4, defaultMaxPeers: 8, relayRateKbps: 64 },
    });
    const tenant = await store.createUser({
      email: TENANT_EMAIL,
      passwordHash: TENANT_HASH,
      role: 'user',
    });
    const net = await store.createNetwork({
      ownerId: tenant.id,
      name: 'pc19-net',
      admissionMode: 'key',
      joinKeyEnc: 'pc19-enc-not-read-by-these-tests',
      maxPeers: 8,
    });
    for (const nodeId of ['aa19aaaa', 'bb19bbbb']) {
      const member = await store.upsertMemberJoinAttempt({
        verifiedJoinKeyEnc: net.joinKeyEnc,
        networkId: net.id,
        nodeId,
        publicKeyHex: nodeId.slice(0, 2).repeat(32),
        joinKeyMatched: true,
      });
      assert.equal(member.status, 'authorized');
    }

    const flushCalls = []; // 每次真实进入 store 的非空批次（值拷贝，供批次顺序断言）
    let failuresRemaining = 0;
    let holdWrites = false;
    const heldReleases = [];
    const hubStore = Object.create(store);
    hubStore.flushMemberTelemetry = async (updates) => {
      flushCalls.push(updates.map((u) => ({ ...u })));
      if (failuresRemaining > 0) {
        failuresRemaining -= 1;
        throw new Error('controlled pc19 flush failure');
      }
      if (holdWrites) {
        await new Promise((resolve) => heldReleases.push(resolve));
      }
      return store.flushMemberTelemetry(updates);
    };

    const hub = new PeerWsHub({
      store: hubStore,
      masterKey: deriveMasterKeyFromSecret('pc19-test'),
      rateTickMs: null,
      flushMs: null,
    });
    const memberRow = async (nodeId) => {
      const members = await store.listMembers(net.id);
      return members.find((m) => m.nodeId === nodeId);
    };
    return {
      store,
      hub,
      net,
      flushCalls,
      memberRow,
      failNext() {
        failuresRemaining += 1;
      },
      hold() {
        holdWrites = true;
      },
      releaseHeld() {
        holdWrites = false;
        for (const release of heldReleases.splice(0)) release();
      },
      close: async () => {
        await hub.close();
        await store.close();
      },
    };
  }

  test('写失败保留可重试累计：pending 不丢，恢复后一次 flush 补齐且恰好一次', async () => {
    const h = await startTelemetryHarness();
    try {
      h.hub.limiter.tryRelay({ networkId: h.net.id, nodeId: 'aa19aaaa', peerNodeId: 'bb19bbbb' }, 100, 4096);
      h.failNext();
      await assert.rejects(h.hub.flushTelemetry(), /controlled pc19 flush failure/);
      assert.equal(h.hub.limiter.pendingRelayBytes(h.net.id, 'aa19aaaa'), 100, '失败后待刷盘累计必须保留（不得 drain 后丢弃）');
      assert.equal((await h.memberRow('aa19aaaa')).cumulativeRelayBytes, 0, '失败批次不落库');
      // 失败后锁/Promise 已释放：后续正常调用可恢复，补齐且不重复
      await h.hub.flushTelemetry();
      assert.equal((await h.memberRow('aa19aaaa')).cumulativeRelayBytes, 100, '恢复后补齐且恰好一次');
      assert.equal(h.hub.limiter.pendingRelayBytes(h.net.id, 'aa19aaaa'), 0, '成功批次确认清零');
      assert.equal(h.flushCalls.length, 2, '两次非空写入：失败一次 + 恢复一次');
    } finally {
      await h.close();
    }
  });

  test('写入在途新增不丢、重叠调用串行：第二批只在第一批确认后落库', async () => {
    const h = await startTelemetryHarness();
    try {
      h.hub.limiter.tryRelay({ networkId: h.net.id, nodeId: 'aa19aaaa', peerNodeId: 'bb19bbbb' }, 100, 4096);
      h.hold();
      const flush1 = h.hub.flushTelemetry();
      await tick();
      assert.equal(h.flushCalls.length, 1, '第一批已进入 store 且被扣住');
      // 写入在途期间追加新字节，并发发起第二次 flush：必须排队，不与第一批并发写
      h.hub.limiter.tryRelay({ networkId: h.net.id, nodeId: 'aa19aaaa', peerNodeId: 'bb19bbbb' }, 50, 4096);
      const flush2 = h.hub.flushTelemetry();
      await tick();
      assert.equal(h.flushCalls.length, 1, '串行化：重叠的第二批必须等第一批确认后才进入 store');
      h.releaseHeld();
      await flush1;
      await flush2;
      assert.equal((await h.memberRow('aa19aaaa')).cumulativeRelayBytes, 150, '两批各落一次，合计恰好一次');
      assert.equal(h.hub.limiter.pendingRelayBytes(h.net.id, 'aa19aaaa'), 0, '全部确认清零');
      assert.equal(h.flushCalls.length, 2, '恰好两次非空写入：第一批 100、第二批在途新增 50');
      assert.deepEqual(h.flushCalls[0].map((u) => u.relayBytesDelta), [100]);
      assert.deepEqual(h.flushCalls[1].map((u) => u.relayBytesDelta), [50], '在途新增归第二批，不与第一批混批');
    } finally {
      await h.close();
    }
  });

  test('重叠调用不重复写同批：无新增字节时第二次 flush 空批不落库', async () => {
    const h = await startTelemetryHarness();
    try {
      h.hub.limiter.tryRelay({ networkId: h.net.id, nodeId: 'aa19aaaa', peerNodeId: 'bb19bbbb' }, 100, 4096);
      const flush1 = h.hub.flushTelemetry();
      await tick();
      const flush2 = h.hub.flushTelemetry(); // 与 flush1 重叠
      h.releaseHeld();
      await Promise.all([flush1, flush2]);
      assert.equal(h.flushCalls.length, 1, '同批只落一次');
      assert.equal((await h.memberRow('aa19aaaa')).cumulativeRelayBytes, 100, '重复调用不重复计数');
      assert.equal(h.hub.limiter.pendingRelayBytes(h.net.id, 'aa19aaaa'), 0);
    } finally {
      await h.close();
    }
  });

  test('NAT 观测同批确认：写失败保留待写 NAT，恢复后补落库', async () => {
    const h = await startTelemetryHarness();
    try {
      h.hub.applyNatObservation({
        networkId: h.net.id,
        nodeId: 'aa19aaaa',
        natType: 'cone',
        reflexiveIp: '10.0.0.9',
        reflexivePort: 40001,
        serverPortRole: 'primary',
      });
      h.failNext();
      await assert.rejects(h.hub.flushTelemetry(), /controlled pc19 flush failure/);
      assert.equal((await h.memberRow('aa19aaaa')).natType, 'unknown', '失败后 NAT 观测不落库也不丢弃');
      await h.hub.flushTelemetry();
      const row = await h.memberRow('aa19aaaa');
      assert.equal(row.natType, 'cone', '恢复后 NAT 观测补落库');
      assert.equal(row.lastIp, '10.0.0.9');
    } finally {
      await h.close();
    }
  });

  test('重复 flush 意图合并：重叠调用共享同一尾轮成败、在途不并发写、失败不毒化且有限轮数收尾', async () => {
    const h = await startTelemetryHarness();
    const withDeadline = (promise, ms, label) => {
      let timer;
      return Promise.race([
        promise,
        new Promise((_, reject) => {
          timer = setTimeout(() => reject(new Error(`${label} 超出 ${ms}ms`)), ms);
        }),
      ]).finally(() => clearTimeout(timer));
    };
    try {
      h.hub.limiter.tryRelay({ networkId: h.net.id, nodeId: 'aa19aaaa', peerNodeId: 'bb19bbbb' }, 100, 4096);
      h.hold(); // 存储延迟闸：第一轮扣住在 store 内
      const caller1 = h.hub.flushTelemetry();
      await tick();
      assert.equal(h.flushCalls.length, 1, '第一轮已进入 store 且被扣住');
      // 模拟 DB 挂死期间定时器持续 tick：新字节与重复 flush 意图交替到达
      h.hub.limiter.tryRelay({ networkId: h.net.id, nodeId: 'aa19aaaa', peerNodeId: 'bb19bbbb' }, 10, 4096);
      const caller2 = h.hub.flushTelemetry();
      h.hub.limiter.tryRelay({ networkId: h.net.id, nodeId: 'aa19aaaa', peerNodeId: 'bb19bbbb' }, 20, 4096);
      const caller3 = h.hub.flushTelemetry();
      const caller4 = h.hub.flushTelemetry(); // 无新字节的重复合并
      const caller5 = h.hub.flushTelemetry();
      await tick();
      assert.equal(h.flushCalls.length, 1, '在途期间不得并发写，重复意图不得逐个排队进 store');
      h.releaseHeld(); // 第一轮（100）成功落库并确认
      h.failNext(); // 紧随其后的下一次非空写入（合并尾轮）受控失败
      // 所有调用者有界落定（实现若留下无界队列，此处超时失败）
      const outcomes = await withDeadline(
        Promise.allSettled([caller1, caller2, caller3, caller4, caller5]),
        5000,
        'flush 调用者全部落定',
      );
      const fulfilled = outcomes.filter((o) => o.status === 'fulfilled').length;
      const rejected = outcomes.filter((o) => o.status === 'rejected').length;
      assert.equal(fulfilled, 0, '并发调用复用同一在途排空循环 Promise，排队尾轮失败使整批统一拒绝');
      assert.equal(rejected, 5, '合并进同一排空循环的重叠调用共享同一成败（不得逐 caller 各自成轮）');
      assert.equal((await h.memberRow('aa19aaaa')).cumulativeRelayBytes, 100, '尾轮失败不落库、不重复计数');
      assert.equal(h.hub.limiter.pendingRelayBytes(h.net.id, 'aa19aaaa'), 30, '失败后待写累计保留');
      assert.equal(h.flushCalls.length, 2, '有限轮数：第一轮 + 一个合并尾轮（不逐 caller 排队多轮空转）');
      // 失败不毒化后续正常入口：恢复后一次 flush 补齐
      await h.hub.flushTelemetry();
      assert.equal((await h.memberRow('aa19aaaa')).cumulativeRelayBytes, 130, '恢复后补齐且恰好一次');
      assert.equal(h.hub.limiter.pendingRelayBytes(h.net.id, 'aa19aaaa'), 0, '全部确认清零');
    } finally {
      await h.close();
    }
  });

  test('写在途同值新观测不被确认吞掉：旧批确认后新观测仍留下一批（按观测身份确认）', async () => {
    const h = await startTelemetryHarness();
    try {
      const observation = {
        networkId: h.net.id,
        nodeId: 'aa19aaaa',
        natType: 'cone',
        reflexiveIp: '10.0.0.9',
        reflexivePort: 40001,
        serverPortRole: 'primary',
      };
      h.hub.applyNatObservation(observation);
      h.hold();
      const flush1 = h.hub.flushTelemetry(); // 批次在途：快照 = cone/10.0.0.9
      await tick();
      assert.equal(h.flushCalls.length, 1);
      // 写入在途期间发生**同值**新观测（周期性 STUN 复探返回同一结果）：
      // 它的 lastSeen 心跳还没落库，不得被旧批的确认按值相等清掉
      h.hub.applyNatObservation(observation);
      h.releaseHeld();
      await flush1;
      // 旧批确认后：同值新观测必须仍在待写，下一次 flush 携带它落库
      await h.hub.flushTelemetry();
      assert.equal(h.flushCalls.length, 2, '同值新观测必须留待下一批（第二次 flush 不得空批早退）');
      assert.deepEqual(h.flushCalls[1].map((u) => u.natType), ['cone'], '第二批携带新观测');
      assert.deepEqual(h.flushCalls[1].map((u) => u.lastIp), ['10.0.0.9']);
      assert.equal((await h.memberRow('aa19aaaa')).natType, 'cone');
    } finally {
      await h.close();
    }
  });
});

describe('PC-17：真实 HTTP 全链单位证据（5120 字节 / 5 秒窗口 → 1 KB/s）', () => {
  test('5 个 1024B 合法帧经真实 hub 计量，topology 成员/链路/网络与管理员 API 响应字段读数均为 1，喂 formatter 显示 1 KB/s', async () => {
    const gw = await startGateway();
    let wsA;
    let wsB;
    try {
      const { net, a, b, wsA: aSock, wsB: bSock } = await setupPair(gw);
      wsA = aSock;
      wsB = bSock;

      // A → B 发 5 个总长 1024B 的合法中转帧（28B 路由头 + 980B 载荷 + 16B tag，
      // frame() 的 payloadBytes 指明文载荷；单帧 ≤ 既有 1200B 上限），
      // hub 按整帧 buf.length 计量共 5120 字节
      const frames = [];
      for (let i = 0; i < 5; i++) {
        const f = frame({ src: a.nodeId, dst: b.nodeId, payloadBytes: 980, seq: BigInt(i + 1) });
        assert.equal(f.length, 1024, `帧总长应 1024B，实际 ${f.length}`);
        frames.push(f);
        wsA.send(f);
      }
      for (let i = 0; i < 5; i++) {
        assert.deepEqual(await wsBinary(wsB), frames[i], '5 帧应原样到达 B');
      }

      // A 自报对 B 的中转路径（节点正常上报行为）：让拓扑 links 出现 A→B 观测行，
      // 才能从同一 HTTP 响应里核对该节点对范围的读数
      wsA.send(JSON.stringify({ type: 'path-report', peers: [{ peerNodeId: b.nodeId, path: 'relay', rttMs: null }] }));
      await wsSilence(wsB, 150); // path-report 无下行帧，顺带给 hub 一点处理余量

      // 全程远小于 5 秒窗口：5120 字节都落在同一窗口 → 读数确定 = 5120 / 5 / 1024 = 1
      const topo = await getTopology(gw, net.id); // 真实 GET /api/v1/networks/:id/topology（租户 cookie）
      assert.ok(
        Math.abs(topo.summary.totalLiveRelayKbps - 1) < 1e-9,
        `网络 summary.totalLiveRelayKbps 应为 1，实际 ${topo.summary.totalLiveRelayKbps}`,
      );
      const senderRow = topo.members.find((m) => m.nodeId === a.nodeId);
      assert.ok(senderRow !== undefined, '拓扑应有发送方成员行');
      assert.ok(
        Math.abs(senderRow.liveRelayKbps - 1) < 1e-9,
        `发送方成员 liveRelayKbps 应为 1（按发送方统计），实际 ${senderRow.liveRelayKbps}`,
      );
      const relayLink = topo.links.find((l) => l.srcNodeId === a.nodeId && l.peerNodeId === b.nodeId);
      assert.ok(relayLink !== undefined, '拓扑应有 A→B 链路观测行');
      assert.ok(
        Math.abs(relayLink.liveRelayKbps - 1) < 1e-9,
        `链路 liveRelayKbps 应为 1，实际 ${relayLink.liveRelayKbps}`,
      );

      // 管理员 API（GET /api/v1/admin/users）：租户名下恰好该网络，relayKbps 按
      // 归属网络合计——同一发送量在这个口径下同为 1，不改聚合规则凑数
      const usersRes = await api(gw.base, 'GET', '/api/v1/admin/users', { cookie: gw.adminCookie });
      assert.equal(usersRes.status, 200, JSON.stringify(usersRes.json));
      const tenantRow = usersRes.json.data.find((u) => u.id === gw.tenantId);
      assert.ok(tenantRow !== undefined, '管理员用户列表应有租户行');
      assert.ok(
        Math.abs(tenantRow.relayKbps - 1) < 1e-9,
        `管理员 relayKbps 应为 1，实际 ${tenantRow.relayKbps}`,
      );

      // 真实 HTTP 响应字段喂 formatter：界面将显示 1 KB/s
      assert.equal(formatRate(topo.summary.totalLiveRelayKbps), '1 KB/s');
      assert.equal(formatRate(senderRow.liveRelayKbps), '1 KB/s');
      assert.equal(formatRate(relayLink.liveRelayKbps), '1 KB/s');
      assert.equal(formatRate(tenantRow.relayKbps), '1 KB/s');
    } finally {
      wsA?.close();
      wsB?.close();
      await gw.close();
    }
  });
});

describe('管理联动：pause / DELETE / deleteNetwork / disableUser 瞬间切断', () => {
  test('pause 撤下目标成员业务并广播 peer-paused，resume 原地恢复', async () => {
    const gw = await startGateway();
    try {
      const { net, a, b, wsA, wsB } = await setupPair(gw);

      const res = await api(gw.base, 'POST', `/api/v1/networks/${net.id}/members/${b.nodeId}/pause`, { cookie: gw.tenantCookie });
      assert.equal(res.status, 200, JSON.stringify(res.json));

      const pausedAtB = await wsJson(wsB);
      assert.equal(pausedAtB.type, 'paused');
      const pausedAtA = await wsJson(wsA);
      assert.equal(pausedAtA.type, 'peer-paused');
      assert.equal(pausedAtA.nodeId, b.nodeId);

      // 转发立即切断：A 发帧不再有去处，也不报错
      wsA.send(frame({ src: a.nodeId, dst: b.nodeId }));
      const topo = await getTopology(gw, net.id);
      assert.equal(topo.summary.onlineDevices, 1);
      assert.equal(topo.members.find((m) => m.nodeId === b.nodeId).status, 'paused');
      assert.equal(topo.members.find((m) => m.nodeId === b.nodeId).online, false);

      // resume：同一条连接原地恢复授权
      const res2 = await api(gw.base, 'POST', `/api/v1/networks/${net.id}/members/${b.nodeId}/resume`, { cookie: gw.tenantCookie });
      assert.equal(res2.status, 200);
      const resumedAtB = await wsJson(wsB);
      assert.equal(resumedAtB.type, 'welcome');
      assert.equal(resumedAtB.status, 'authorized');
      const topo2 = await getTopology(gw, net.id);
      assert.equal(topo2.members.find((m) => m.nodeId === b.nodeId).status, 'authorized');
      assert.equal(topo2.members.find((m) => m.nodeId === b.nodeId).online, true);
    } finally {
      await gw.close();
    }
  });

  test('DELETE 成员：断开连接并向同网广播 peer-left', async () => {
    const gw = await startGateway();
    try {
      const { net, a, wsA, wsB } = await setupPair(gw);

      const res = await api(gw.base, 'DELETE', `/api/v1/networks/${net.id}/members/${a.nodeId}`, { cookie: gw.tenantCookie });
      assert.equal(res.status, 200, JSON.stringify(res.json));
      const deniedAtA = await wsJson(wsA);
      assert.equal(deniedAtA.type, 'denied');
      await wsClosed(wsA);
      const leftAtB = await wsJson(wsB);
      assert.equal(leftAtB.type, 'peer-left');
      assert.equal(leftAtB.nodeId, a.nodeId);
    } finally {
      await gw.close();
    }
  });

  test('deleteNetwork 断开该网全部连接；disableUser 断开该租户全部在线节点', async () => {
    const gw = await startGateway();
    try {
      // 建两个网络各挂一对节点，删除其一不得误伤另一个
      const pair1 = await setupPair(gw);
      const pair2 = await setupPair(gw);

      const res = await api(gw.base, 'DELETE', `/api/v1/networks/${pair1.net.id}`, { cookie: gw.tenantCookie });
      assert.equal(res.status, 200, JSON.stringify(res.json));
      const deniedA1 = await wsJson(pair1.wsA);
      assert.equal(deniedA1.type, 'denied');
      await wsClosed(pair1.wsA);
      const deniedB1 = await wsJson(pair1.wsB);
      assert.equal(deniedB1.type, 'denied');
      await wsClosed(pair1.wsB);
      assert.equal((await getTopology(gw, pair2.net.id)).summary.onlineDevices, 2, 'net2 不受影响');

      // 停用租户 → 该租户名下全部网络节点断开
      const res2 = await api(gw.base, 'PATCH', `/api/v1/admin/users/${gw.tenantId}`, { body: { active: false }, cookie: gw.adminCookie });
      assert.equal(res2.status, 200, JSON.stringify(res2.json));
      const deniedA2 = await wsJson(pair2.wsA);
      assert.equal(deniedA2.type, 'denied');
      await wsClosed(pair2.wsA);
      const deniedB2 = await wsJson(pair2.wsB);
      assert.equal(deniedB2.type, 'denied');
      await wsClosed(pair2.wsB);
    } finally {
      await gw.close();
    }
  });

  test('FIX-1：remove 后 close 握手期（裸 TCP 客户端不回 close 帧）帧中转立即停止', async () => {
    const gw = await startGateway();
    try {
      const { net, b, wsB } = await setupPair(gw);
      const c = identity();
      // C 用裸 TCP 客户端入网：完整握手，但收到 close 帧后装死不回应
      const raw = await rawWsConnect(Number(new URL(gw.base).port));
      const challenge = await raw.nextJson();
      assert.equal(challenge.type, 'challenge');
      const timestamp = Date.now();
      raw.sendText({
        type: 'auth',
        networkId: net.id,
        nodeId: c.nodeId,
        publicKeyHex: c.publicKeyHex,
        name: 'charlie',
        lanEndpoints: [],
        timestamp,
        signatureHex: edSign(c.privateKeyHex, c.publicKeyHex, authMessage(net.id, c.nodeId, challenge.challengeHex, timestamp)),
        joinKeyProofHex: joinProof(net.joinKey, net.id, c.nodeId, challenge.challengeHex),
      });
      const welcome = await raw.nextJson();
      assert.equal(welcome.status, 'authorized');
      // 入网时对每个在线成员各收一条打洞坐标（指向 A 与指向 B）
      const punchAtRawA = await raw.nextJson();
      assert.equal(punchAtRawA.type, 'punch-coordinate');
      const punchAtRawB = await raw.nextJson();
      assert.equal(punchAtRawB.type, 'punch-coordinate');
      await wsJson(wsB); // peer-joined c
      await wsJson(wsB); // punch c

      // 先证明裸客户端链路正常：C → B 一帧原样到达
      const probe = frame({ src: c.nodeId, dst: b.nodeId, payloadBytes: 8, seq: 1n });
      raw.sendBinary(probe);
      assert.deepEqual(await wsBinary(wsB), probe);

      // 管理员 DELETE C（PC-03 起 pause 改为保留受限连接，killConn 的 close
      // 握手宽限路径由 remove 触发）：服务端发 denied + close 帧；裸客户端不回应 close
      const res = await api(gw.base, 'DELETE', `/api/v1/networks/${net.id}/members/${c.nodeId}`, { cookie: gw.tenantCookie });
      assert.equal(res.status, 200, JSON.stringify(res.json));
      const denied = await raw.nextJson();
      assert.equal(denied.type, 'denied');
      await wsJson(wsB); // peer-left c

      // 下一毫秒起 C 继续发帧：0 帧到达 B
      for (let i = 0; i < 5; i++) {
        raw.sendBinary(frame({ src: c.nodeId, dst: b.nodeId, seq: BigInt(i + 10) }));
        await new Promise((r) => setTimeout(r, 20));
      }
      await wsSilence(wsB, 300);
      // 恶意客户端挂不住 close 握手：宽限期后服务端强制拆链
      await raw.waitClosed({ timeoutMs: 2000 });
    } finally {
      await gw.close();
    }
  });
});

describe('path-report 与 /topology、SSE 联动', () => {
  test('path-report 更新拓扑矩阵，SSE 推送 snapshot 与 topology-updated', async () => {
    const gw = await startGateway();
    try {
      const { net, a, b, wsA, wsB } = await setupPair(gw);

      const sse = await openSse(gw.base, `/api/v1/networks/${net.id}/events`, gw.tenantCookie);
      try {
        const snap = await sse.pullEvent(2000);
        assert.equal(snap.event, 'snapshot');
        assert.equal(snap.data.network.id, net.id);
        assert.equal(snap.data.summary.onlineDevices, 2);

        // A 上报到 B 的路径
        wsSendJson(wsA, { type: 'path-report', peers: [{ peerNodeId: b.nodeId, path: 'p2p', rttMs: 12 }] });
        await sse.waitFor((ev) => ev.event === 'topology-updated', 2000);
        const topo = await getTopology(gw, net.id);
        const link = topo.links.find((l) => l.srcNodeId === a.nodeId && l.peerNodeId === b.nodeId);
        assert.ok(link, 'links 里应有 A→B');
        assert.equal(link.path, 'p2p');
        assert.equal(link.rttMs, 12);

        // B 离线 → SSE 推送 + 拓扑离线 + A 收到 peer-left
        wsB.close();
        await sse.waitFor((ev) => ev.event === 'topology-updated' && ev.data.summary.onlineDevices === 1, 2000);
        const leftAtA = await wsJson(wsA);
        assert.equal(leftAtA.type, 'peer-left');
        assert.equal(leftAtA.nodeId, b.nodeId);
        const topo2 = await getTopology(gw, net.id);
        assert.equal(topo2.members.find((m) => m.nodeId === b.nodeId).online, false);
        assert.equal(topo2.links.find((l) => l.srcNodeId === a.nodeId && l.peerNodeId === b.nodeId), undefined, '离线节点的路径上报随连接清空');
      } finally {
        sse.close();
      }
    } finally {
      await gw.close();
    }
  });

  test('FIX-2：path-report 只留本网在线对端且整表替换', async () => {
    const gw = await startGateway();
    try {
      const { net, a, b, wsA, wsB } = await setupPair(gw);
      const c = identity();
      const wsC = await wsOpen(gw.base);
      await authNode(wsC, c, { networkId: net.id, joinKey: net.joinKey, name: 'charlie' });
      assert.equal((await wsJson(wsC)).status, 'authorized');
      // 排干 join 广播：A、B 各收 peer-joined + punch；C 收两条 punch
      await wsJson(wsA);
      await wsJson(wsA);
      await wsJson(wsB);
      await wsJson(wsB);
      await wsJson(wsC);
      await wsJson(wsC);

      // 1) 混入本网不存在的随机 peerNodeId → 不留存
      wsSendJson(wsA, {
        type: 'path-report',
        peers: [
          { peerNodeId: b.nodeId, path: 'p2p', rttMs: 10 },
          { peerNodeId: c.nodeId, path: 'p2p', rttMs: 20 },
          { peerNodeId: 'deadbeef', path: 'relay', rttMs: 5 },
        ],
      });
      let links = (await getTopology(gw, net.id)).links.filter((l) => l.srcNodeId === a.nodeId);
      assert.deepEqual(
        links.map((l) => l.peerNodeId).sort(),
        [b.nodeId, c.nodeId].sort(),
        '随机伪造的 peerNodeId 不得进入拓扑矩阵',
      );

      // 2) 整表替换：新一轮只报 B → 旧一轮的 C 条目被清掉
      wsSendJson(wsA, { type: 'path-report', peers: [{ peerNodeId: b.nodeId, path: 'relay', rttMs: 99 }] });
      links = (await getTopology(gw, net.id)).links.filter((l) => l.srcNodeId === a.nodeId);
      assert.deepEqual(links.map((l) => l.peerNodeId), [b.nodeId]);
      assert.equal(links[0].path, 'relay');
      assert.equal(links[0].rttMs, 99);
    } finally {
      await gw.close();
    }
  });

  test('topology 路由归属校验：他人网络 404、未登录 401', async () => {
    const gw = await startGateway();
    try {
      const net = await createNetwork(gw, { mode: 'key' });
      const resForbidden = await api(gw.base, 'GET', `/api/v1/networks/${net.id}/topology`, { cookie: gw.adminCookie });
      assert.equal(resForbidden.status, 404, 'admin 也只管自己的网络');
      const resAnon = await api(gw.base, 'GET', `/api/v1/networks/${net.id}/topology`);
      assert.equal(resAnon.status, 401);
      const resSse = await fetch(gw.base + `/api/v1/networks/${net.id}/events`, { headers: { cookie: gw.adminCookie } });
      assert.equal(resSse.status, 404);
      await resSse.body?.cancel();
      const resSseAnon = await fetch(gw.base + `/api/v1/networks/${net.id}/events`);
      assert.equal(resSseAnon.status, 401);
      await resSseAnon.body?.cancel();
    } finally {
      await gw.close();
    }
  });

  test('SSE 响应携带 x-accel-buffering: no，且单用户并发 SSE 流上限 5 条（第 6 条 429，关闭后释放）', async () => {
    const gw = await startGateway();
    const streams = [];
    try {
      const net = await createNetwork(gw, { mode: 'key' });
      for (let i = 0; i < 5; i++) {
        const res = await fetch(gw.base + `/api/v1/networks/${net.id}/events`, {
          headers: { cookie: gw.tenantCookie },
        });
        assert.equal(res.status, 200);
        assert.equal(res.headers.get('x-accel-buffering'), 'no');
        streams.push(res);
      }

      const sixth = await fetch(gw.base + `/api/v1/networks/${net.id}/events`, {
        headers: { cookie: gw.tenantCookie },
      });
      assert.equal(sixth.status, 429);
      const sixthJson = await sixth.json();
      assert.equal(sixthJson.ok, false);
      assert.equal(sixthJson.error.code, 'RATE_LIMITED');

      // Closing one stream frees a slot for a new connection
      const first = streams.shift();
      await first.body?.cancel();
      let reopened = null;
      await waitFor(async () => {
        const attempt = await fetch(gw.base + `/api/v1/networks/${net.id}/events`, {
          headers: { cookie: gw.tenantCookie },
        });
        if (attempt.status === 200) {
          reopened = attempt;
          return true;
        }
        await attempt.body?.cancel();
        return false;
      }, 'SSE slot should release on client close');
      streams.push(reopened);
    } finally {
      await Promise.all(streams.map((r) => r.body?.cancel().catch(() => {})));
      await gw.close();
    }
  });

  test('WSS upgrade 路径白名单：其他路径握手失败', async () => {
    const gw = await startGateway();
    try {
      await assert.rejects(
        () => wsOpen(gw.base, '/api/v1/other'),
        /Unexpected server response|handshake|timeout|timed out|hang up|ECONNRESET|closed/i,
      );
    } finally {
      await gw.close();
    }
  });
});

// ---------------------------------------------------------------- PC-16a：path-report 严格形状

describe('PC-16a：path-report 只收合法路径枚举与 nullable RTT', () => {
  test('blocked 路径配 null RTT 合法：原样入库进入拓扑（本地身份阻断可见）', async () => {
    const gw = await startGateway();
    try {
      const { net, a, b, wsA } = await setupPair(gw);
      wsSendJson(wsA, { type: 'path-report', peers: [{ peerNodeId: b.nodeId, path: 'blocked', rttMs: null }] });
      const link = (await getTopology(gw, net.id)).links
        .find((l) => l.srcNodeId === a.nodeId && l.peerNodeId === b.nodeId);
      assert.ok(link, 'blocked 行必须被接受（本地身份阻断是对端在线下的真实观测）');
      assert.equal(link.path, 'blocked');
      assert.equal(link.rttMs, null, '未知 RTT 必须保持 null，不得变 0');
    } finally {
      await gw.close();
    }
  });

  test('路径枚举白名单：未知路径整行拒绝，绝不默认翻译成 relay', async () => {
    const gw = await startGateway();
    try {
      const { net, a, b, wsA } = await setupPair(gw);
      wsSendJson(wsA, {
        type: 'path-report',
        peers: [
          { peerNodeId: b.nodeId, path: 'smoke-signal', rttMs: 7 },
          { peerNodeId: b.nodeId, path: 'offline', rttMs: 0 },
          { peerNodeId: b.nodeId, rttMs: 1 }, // path 缺失同样整行拒绝
        ],
      });
      const links = (await getTopology(gw, net.id)).links.filter((l) => l.srcNodeId === a.nodeId);
      assert.deepEqual(links, [], '非法路径枚举的行必须整行丢弃，而不是落到 relay 桶');
    } finally {
      await gw.close();
    }
  });

  test('self 上报排除：节点不能给自己造一条边', async () => {
    const gw = await startGateway();
    try {
      const { net, a, wsA } = await setupPair(gw);
      wsSendJson(wsA, { type: 'path-report', peers: [{ peerNodeId: a.nodeId, path: 'lan', rttMs: 1 }] });
      const links = (await getTopology(gw, net.id)).links.filter((l) => l.srcNodeId === a.nodeId);
      assert.deepEqual(links, [], '指向自己的行必须被排除');
    } finally {
      await gw.close();
    }
  });

  test('空表替换：peers: [] 清掉该节点此前上报的全部边', async () => {
    const gw = await startGateway();
    try {
      const { net, a, b, wsA } = await setupPair(gw);
      wsSendJson(wsA, { type: 'path-report', peers: [{ peerNodeId: b.nodeId, path: 'p2p', rttMs: 12 }] });
      assert.equal(
        (await getTopology(gw, net.id)).links.filter((l) => l.srcNodeId === a.nodeId).length,
        1,
        '先确认边已入库（前置事实）',
      );
      wsSendJson(wsA, { type: 'path-report', peers: [] });
      const links = (await getTopology(gw, net.id)).links.filter((l) => l.srcNodeId === a.nodeId);
      assert.deepEqual(links, [], '空表是新全表：旧边必须消失，不得合并保留');
    } finally {
      await gw.close();
    }
  });

  test('RTT 值域：实测 0 保留为 0，负数与非数值整行拒绝，null 与 0 可区分', async () => {
    const gw = await startGateway();
    try {
      const { net, a, b, wsA } = await setupPair(gw);
      // 回环直连实测 0ms 是合法观测：必须原样保留，不得被当「未知」清洗
      wsSendJson(wsA, { type: 'path-report', peers: [{ peerNodeId: b.nodeId, path: 'lan', rttMs: 0 }] });
      let link = (await getTopology(gw, net.id)).links
        .find((l) => l.srcNodeId === a.nodeId && l.peerNodeId === b.nodeId);
      assert.ok(link && link.rttMs === 0, `实测 0ms 必须保留为 0（got ${JSON.stringify(link)})`);

      // 负数与非数值整行拒绝
      wsSendJson(wsA, {
        type: 'path-report',
        peers: [
          { peerNodeId: b.nodeId, path: 'p2p', rttMs: -1 },
          { peerNodeId: b.nodeId, path: 'p2p', rttMs: '12' },
        ],
      });
      assert.deepEqual(
        (await getTopology(gw, net.id)).links.filter((l) => l.srcNodeId === a.nodeId),
        [],
        '负数与非数值 RTT 的行必须整行丢弃',
      );
    } finally {
      await gw.close();
    }
  });
});

// ---------------------------------------------------------------- PC-03：暂停受限控制连接与 resume 自动恢复

describe('PC-03：pause 保留受限控制连接，resume 原地恢复', () => {
  test('pauseHold 节点被 pause：收 paused 消息、连接保留、帧转发与 STUN 准入即刻受限', async (t) => {
    const gw = await startGateway({ stunWindowMs: 50 });
    try {
      const { net, a, b, wsA, wsB } = await setupPair(gw);

      const res = await api(gw.base, 'POST', `/api/v1/networks/${net.id}/members/${b.nodeId}/pause`, { cookie: gw.tenantCookie });
      assert.equal(res.status, 200, JSON.stringify(res.json));

      // 新版节点：收到 paused 控制消息而非 denied，连接保留
      const pausedAtB = await wsJson(wsB);
      assert.equal(pausedAtB.type, 'paused', `expected paused, got ${JSON.stringify(pausedAtB)}`);
      const leftAtA = await wsJson(wsA);
      assert.equal(leftAtA.type, 'peer-paused');
      assert.equal(leftAtA.nodeId, b.nodeId);
      t.after(() => wsB.close());

      // 业务即刻受限：B 的帧不再转发给 A
      wsB.send(frame({ src: b.nodeId, dst: a.nodeId }));
      await wsSilence(wsA, 100);

      // 拓扑：B 离线（不占在线数），状态 paused
      const topo = await getTopology(gw, net.id);
      assert.equal(topo.summary.onlineDevices, 1);
      assert.equal(topo.members.find((m) => m.nodeId === b.nodeId).status, 'paused');
      assert.equal(topo.members.find((m) => m.nodeId === b.nodeId).online, false);

      // STUN 准入受限：暂停成员的探测不被接纳（无回应）
      const sock = await udpSocket();
      t.after(() => sock.close());
      udpProbe(sock, gw.udp.primaryPort, b, { networkId: net.id });
      await udpSilence(sock, 120);
    } finally {
      await gw.close();
    }
  });

  test('resume：受限连接原地升级 authorized（welcome peers + 双向 punch），转发恢复', async (t) => {
    const gw = await startGateway();
    try {
      const { net, a, b, wsA, wsB } = await setupPair(gw);

      const pauseRes = await api(gw.base, 'POST', `/api/v1/networks/${net.id}/members/${b.nodeId}/pause`, { cookie: gw.tenantCookie });
      assert.equal(pauseRes.status, 200, JSON.stringify(pauseRes.json));
      assert.equal((await wsJson(wsB)).type, 'paused');
      assert.equal((await wsJson(wsA)).type, 'peer-paused');

      const res = await api(gw.base, 'POST', `/api/v1/networks/${net.id}/members/${b.nodeId}/resume`, { cookie: gw.tenantCookie });
      assert.equal(res.status, 200, JSON.stringify(res.json));

      // 同一条连接上收到恢复 welcome（携带当前在线 peers 快照）
      const resumedAtB = await wsJson(wsB, { timeoutMs: 2000 });
      assert.equal(resumedAtB.type, 'welcome', `expected welcome, got ${JSON.stringify(resumedAtB)}`);
      assert.equal(resumedAtB.status, 'authorized');
      assert.deepEqual(resumedAtB.peers.map((p) => p.nodeId), [a.nodeId]);
      // A 收到 B 重新入网广播 + 双向打洞坐标
      const joinedAtA = await wsJson(wsA, { timeoutMs: 2000 });
      assert.equal(joinedAtA.type, 'peer-joined');
      assert.equal(joinedAtA.nodeId, b.nodeId);
      const punchAtA = await wsJson(wsA, { timeoutMs: 2000 });
      assert.equal(punchAtA.type, 'punch-coordinate');
      const punchAtB = await wsJson(wsB, { timeoutMs: 2000 });
      assert.equal(punchAtB.type, 'punch-coordinate');
      assert.equal(punchAtB.peerNodeId, a.nodeId);

      // 转发恢复：B → A 一帧原样到达
      const probe = frame({ src: b.nodeId, dst: a.nodeId, payloadBytes: 8 });
      wsB.send(probe);
      assert.deepEqual(await wsBinary(wsA), probe);

      const topo = await getTopology(gw, net.id);
      assert.equal(topo.summary.onlineDevices, 2);
      assert.equal(topo.members.find((m) => m.nodeId === b.nodeId).online, true);
    } finally {
      await gw.close();
    }
  });

  test('兼容：旧版节点在线被 pause 连接受限保留，断线重连（无能力位）仍 denied + 关闭', async (t) => {
    const gw = await startGateway();
    try {
      const { net, b, wsB } = await setupPair(gw);
      const res = await api(gw.base, 'POST', `/api/v1/networks/${net.id}/members/${b.nodeId}/pause`, { cookie: gw.tenantCookie });
      assert.equal(res.status, 200, JSON.stringify(res.json));
      // 在线暂停对新旧版本一致：连接降级受限。旧版节点忽略未知的 paused
      // 消息也无碍——业务闸门在网关侧；恢复走 welcome/peer-joined 既有类型。
      const pausedAtB = await wsJson(wsB);
      assert.equal(pausedAtB.type, 'paused');

      // 断线重连：auth 不带 pauseHold → 维持既有 denied + 关闭（不做欢迎
      // 挂起——旧版节点不认识 paused 状态，挂起会卡进鉴权超时循环）
      wsB.close();
      const wsB2 = await wsOpen(gw.base);
      t.after(() => wsB2.close());
      await authNode(wsB2, b, { networkId: net.id, joinKey: net.joinKey, name: 'bravo' });
      const denied = await wsJson(wsB2);
      assert.equal(denied.type, 'denied');
      assert.match(denied.reason, /paused/);
      await wsClosed(wsB2);
    } finally {
      await gw.close();
    }
  });

  test('auth 时已处于 paused：pauseHold 节点收到 welcome paused 挂起等待，resume 后原地放行', async (t) => {
    const gw = await startGateway();
    try {
      const { net, a, b, wsA, wsB } = await setupPair(gw);

      // 先 pause 在线成员 A（受限保留），再模拟网络闪断后以能力位重连
      const pauseRes = await api(gw.base, 'POST', `/api/v1/networks/${net.id}/members/${a.nodeId}/pause`, { cookie: gw.tenantCookie });
      assert.equal(pauseRes.status, 200, JSON.stringify(pauseRes.json));
      assert.equal((await wsJson(wsA)).type, 'paused');
      assert.equal((await wsJson(wsB)).type, 'peer-paused');
      wsA.close();

      const wsA2 = await wsOpen(gw.base);
      t.after(() => wsA2.close());
      await authNode(wsA2, a, { networkId: net.id, joinKey: net.joinKey, name: 'alpha', pauseHold: true });
      const welcomeA2 = await wsJson(wsA2);
      assert.equal(welcomeA2.type, 'welcome');
      assert.equal(welcomeA2.status, 'paused', `expected welcome paused, got ${JSON.stringify(welcomeA2)}`);
      // 挂起期不进路由表：B 侧不收到 peer-joined，也无打洞坐标
      await wsSilence(wsA2, 150);
      const topo = await getTopology(gw, net.id);
      assert.equal(topo.summary.onlineDevices, 1);

      const res = await api(gw.base, 'POST', `/api/v1/networks/${net.id}/members/${a.nodeId}/resume`, { cookie: gw.tenantCookie });
      assert.equal(res.status, 200, JSON.stringify(res.json));
      const resumedAtA = await wsJson(wsA2, { timeoutMs: 2000 });
      assert.equal(resumedAtA.type, 'welcome');
      assert.equal(resumedAtA.status, 'authorized');
      assert.deepEqual(resumedAtA.peers.map((p) => p.nodeId), [b.nodeId]);
    } finally {
      await gw.close();
    }
  });
});

describe('PC-03：暂停池与最新持久授权的一致性', () => {
  test('resume 提升前回读最新授权：成员已被删除则拒绝挂起连接，绝不重新挂载', async (t) => {
    const gw = await startGateway();
    try {
      const { net, b, wsB } = await setupPair(gw);
      const res = await api(gw.base, 'POST', `/api/v1/networks/${net.id}/members/${b.nodeId}/pause`, { cookie: gw.tenantCookie });
      assert.equal(res.status, 200, JSON.stringify(res.json));
      assert.equal((await wsJson(wsB)).type, 'paused');

      // 竞态形态：resume REST 判定通过之后、钩子回读之前，成员被删除。
      // 绕过 remove 钩子直接删库，再驱动与 REST 同一个钩子入口。
      await gw.store.removeMember(net.id, b.nodeId);
      await gw.hub.hooks.onMemberChanged({ networkId: net.id, nodeId: b.nodeId, action: 'resume', status: 'authorized' });

      const deniedAtB = await wsJson(wsB);
      assert.equal(deniedAtB.type, 'denied');
      assert.doesNotMatch(deniedAtB.reason, /paused/, 'reason 不得含 paused（节点端按 reason 分类恢复语义）');
      await wsClosed(wsB);
      const topo = await getTopology(gw, net.id);
      assert.equal(topo.members.some((m) => m.nodeId === b.nodeId), false, '成员已删除，不在拓扑里');
    } finally {
      await gw.close();
    }
  });

  test('paused 成员经 approve 恢复授权：挂起连接同样原地提升', async (t) => {
    const gw = await startGateway();
    try {
      const { net, a, b, wsA, wsB } = await setupPair(gw);
      const pauseRes = await api(gw.base, 'POST', `/api/v1/networks/${net.id}/members/${b.nodeId}/pause`, { cookie: gw.tenantCookie });
      assert.equal(pauseRes.status, 200, JSON.stringify(pauseRes.json));
      assert.equal((await wsJson(wsB)).type, 'paused');
      assert.equal((await wsJson(wsA)).type, 'peer-paused');

      // approve 对 paused 合法（store 决策表：paused→authorized）
      const res = await api(gw.base, 'POST', `/api/v1/networks/${net.id}/members/${b.nodeId}/approve`, { cookie: gw.tenantCookie });
      assert.equal(res.status, 200, JSON.stringify(res.json));
      const resumedAtB = await wsJson(wsB, { timeoutMs: 2000 });
      assert.equal(resumedAtB.type, 'welcome');
      assert.equal(resumedAtB.status, 'authorized');
      const joinedAtA = await wsJson(wsA, { timeoutMs: 2000 });
      assert.equal(joinedAtA.type, 'peer-joined');
      assert.equal(joinedAtA.nodeId, b.nodeId);
      const probe = frame({ src: b.nodeId, dst: a.nodeId, payloadBytes: 8 });
      wsB.send(probe);
      assert.deepEqual(await wsBinary(wsA), probe, '转发随 approve 恢复');
    } finally {
      await gw.close();
    }
  });
});

describe('PC-03 fix1：交错生命周期与 STUN 授权代次', () => {
  test('恢复晋升在途时再次 pause——旧晋升失效不重挂业务；新 resume 仍成功', async (t) => {
    const gw = await startGateway();
    try {
      const { net, a, b, wsA, wsB } = await setupPair(gw);

      // 正常 pause：在线连接降级受限保留
      const pauseRes = await api(gw.base, 'POST', `/api/v1/networks/${net.id}/members/${b.nodeId}/pause`, { cookie: gw.tenantCookie });
      assert.equal(pauseRes.status, 200, JSON.stringify(pauseRes.json));
      assert.equal((await wsJson(wsB)).type, 'paused');
      assert.equal((await wsJson(wsA)).type, 'peer-paused');

      // 一次性闸：拦住下一次 store.findUserById（晋升的 owner 准入复查 await 窗口）
      const origFindUser = gw.store.findUserById.bind(gw.store);
      let gateEntered = false;
      let release = null;
      const gated = new Promise((resolve) => { release = resolve; });
      gw.store.findUserById = async (id) => {
        if (gateEntered) return origFindUser(id);
        gateEntered = true;
        await gated;
        return origFindUser(id);
      };

      // 驱动 resume 钩子（与 REST handleMemberTransition 同一序列：先落库
      // authorized，再进钩子）：listMembers 先读到 authorized，随后在
      // findUserById 闸内挂起
      await gw.store.transitionMemberStatus(net.id, b.nodeId, 'resume');
      const resumeHook = gw.hub.hooks.onMemberChanged({ networkId: net.id, nodeId: b.nodeId, action: 'resume', status: 'authorized' });
      // 等晋升推进到 owner 准入复查的 await 窗口内（闸入口置位）
      for (let i = 0; i < 100 && !gateEntered; i++) await sleep(10);
      assert.ok(gateEntered, '晋升未进入 owner 准入复查窗口');

      // 交错：数据库再次落 paused + pause 钩子（连接在暂停池，pause 不触碰连接）
      await gw.store.transitionMemberStatus(net.id, b.nodeId, 'pause');
      await gw.hub.hooks.onMemberChanged({ networkId: net.id, nodeId: b.nodeId, action: 'pause', status: 'paused' });

      // 释放闸：旧晋升带着过期事实继续走守卫
      release();
      await resumeHook;

      // 最终状态以数据库为准：paused、不在线、无迟到 authorized/peer-joined、业务未恢复
      const topo = await getTopology(gw, net.id);
      assert.equal(topo.members.find((m) => m.nodeId === b.nodeId).status, 'paused');
      assert.equal(topo.summary.onlineDevices, 1);
      wsB.send(frame({ src: b.nodeId, dst: a.nodeId }));
      await wsSilence(wsA, 200);

      // 之后新的 resume 仍能成功
      const res2 = await api(gw.base, 'POST', `/api/v1/networks/${net.id}/members/${b.nodeId}/resume`, { cookie: gw.tenantCookie });
      assert.equal(res2.status, 200, JSON.stringify(res2.json));
      const resumedAtB = await wsJson(wsB, { timeoutMs: 2000 });
      assert.equal(resumedAtB.type, 'welcome');
      assert.equal(resumedAtB.status, 'authorized');
      const probe = frame({ src: b.nodeId, dst: a.nodeId, payloadBytes: 8 });
      wsB.send(probe);
      assert.deepEqual(await wsBinary(wsA), probe);
      t.after(() => wsB.close());
    } finally {
      await gw.close();
    }
  });

  test('同 WS 暂停→resume 换发 STUN 准入代次——旧回包回调不落新观察，新探测仍登记', async (t) => {
    const gw = await startGateway();
    try {
      const { net, a, b, wsA, wsB } = await setupPair(gw);
      const tokenBefore = gw.hub.admitStunProbe(net.id, b.nodeId, b.publicKeyHex);
      assert.notEqual(tokenBefore, null, '在线授权成员应有 STUN 准入 token');

      // 一次性扣住服务端 stun 回包的 send callback：handlePacket 在「await 回包
      // 发送完成」之后才复查准入——扣住回调即把复查推迟到 pause/resume 之后
      const origSend = gw.stun.primary.send.bind(gw.stun.primary);
      let holdArmed = true;
      let releaseReply = null;
      const replyGate = new Promise((resolve) => { releaseReply = resolve; });
      gw.stun.primary.send = (msg, port, address, cb) => {
        if (holdArmed) {
          holdArmed = false;
          return origSend(msg, port, address, () => { replyGate.then(cb); });
        }
        return origSend(msg, port, address, cb);
      };

      // 暂停前 B 的正常探测：回包先到客户端（反射应答先于复查），旧代次
      // admission 已捕获，复查尚未发生
      const sock = await udpSocket();
      t.after(() => sock.close());
      udpProbe(sock, gw.udp.primaryPort, b, { networkId: net.id, nonce: 'aa01' });
      const reply1 = await udpRecv(sock, { timeoutMs: 2000 });
      assert.equal(reply1.nonce, 'aa01');

      // 正常交错：pause（受限保留）→ resume（同一 WS 原地恢复）
      const pauseRes = await api(gw.base, 'POST', `/api/v1/networks/${net.id}/members/${b.nodeId}/pause`, { cookie: gw.tenantCookie });
      assert.equal(pauseRes.status, 200, JSON.stringify(pauseRes.json));
      assert.equal((await wsJson(wsB)).type, 'paused');
      assert.equal((await wsJson(wsA)).type, 'peer-paused');
      assert.equal(gw.hub.admitStunProbe(net.id, b.nodeId, b.publicKeyHex), null, '暂停期间准入拒绝');
      const resumeRes = await api(gw.base, 'POST', `/api/v1/networks/${net.id}/members/${b.nodeId}/resume`, { cookie: gw.tenantCookie });
      assert.equal(resumeRes.status, 200, JSON.stringify(resumeRes.json));
      const resumedAtB = await wsJson(wsB, { timeoutMs: 2000 });
      assert.equal(resumedAtB.type, 'welcome');
      assert.equal(resumedAtB.status, 'authorized');

      // 恢复后是新的准入代次（与节点 connEpoch 暂停换代一致）
      const tokenAfter = gw.hub.admitStunProbe(net.id, b.nodeId, b.publicKeyHex);
      assert.notEqual(tokenAfter, null);
      assert.notEqual(tokenAfter, tokenBefore, '恢复后必须换发 STUN 准入 token');

      // 释放扣住的旧回包回调：旧代次复查不匹配 → 旧观察不落地
      releaseReply();
      await sleep(120);
      assert.equal(gw.natRecords.filter((r) => r.nodeId === b.nodeId).length, 0, '暂停前的迟到观察不得当作新事实');

      // 新的正常探测仍登记成功
      udpProbe(sock, gw.udp.primaryPort, b, { networkId: net.id, nonce: 'aa02' });
      const reply2 = await udpRecv(sock, { timeoutMs: 2000 });
      assert.equal(reply2.nonce, 'aa02');
      await waitForNatRecord(gw, b.nodeId, 2000);
    } finally {
      await gw.close();
    }
  });
});

async function waitForNatRecord(gw, nodeId, timeoutMs) {
  const start = Date.now();
  for (;;) {
    if (gw.natRecords.some((r) => r.nodeId === nodeId)) return;
    if (Date.now() - start > timeoutMs) throw new Error(`waitForNatRecord timeout: ${nodeId}`);
    await sleep(25);
  }
}

describe('PC-03 fix2：初次入网认证的成员代次守卫', () => {
  /** 在 C 的 upsertMemberJoinAttempt 之后拦住下一次 findUserById（认证末端
   * owner 复查的 await 窗口），返回 { gateEntered, release }。 */
  function gateAuthAtOwnerCheck(gw) {
    const origFind = gw.store.findUserById.bind(gw.store);
    const origUpsert = gw.store.upsertMemberJoinAttempt.bind(gw.store);
    let sawUpsert = false;
    let gateEntered = false;
    let release = null;
    const gated = new Promise((resolve) => { release = resolve; });
    let gateConsumed = false;
    gw.store.upsertMemberJoinAttempt = async (input) => { sawUpsert = true; return origUpsert(input); };
    gw.store.findUserById = async (id) => {
      if (sawUpsert && !gateConsumed) {
        gateConsumed = true;
        gateEntered = true;
        await gated;
      }
      return origFind(id);
    };
    return {
      gateEntered: () => gateEntered,
      release,
    };
  }

  test('认证在途时 pause——过期快照不落地；重连按最新授权受限挂起，resume 原地恢复', async (t) => {
    const gw = await startGateway();
    try {
      const { net, wsA } = await setupPair(gw);
      const gate = gateAuthAtOwnerCheck(gw);

      // C 凭邀请口令入网（自动准入）：upsert 落库 authorized 后挂在末端 owner 复查闸内
      const c = identity();
      const wsC = await wsOpen(gw.base);
      t.after(() => wsC.close());
      await authNode(wsC, c, { networkId: net.id, joinKey: net.joinKey, name: 'charlie', pauseHold: true });
      for (let i = 0; i < 100 && !gate.gateEntered(); i++) await sleep(10);
      assert.ok(gate.gateEntered(), '认证未进入末端 owner 复查窗口');

      // 交错：管理员正常 pause（C 已落库 authorized → paused；尚未落地成连接）
      const pauseRes = await api(gw.base, 'POST', `/api/v1/networks/${net.id}/members/${c.nodeId}/pause`, { cookie: gw.tenantCookie });
      assert.equal(pauseRes.status, 200, JSON.stringify(pauseRes.json));

      // 释放闸：handleAuth 同步复核代次——静默关闭，不按旧 authorized 注册
      gate.release();
      await wsClosed(wsC, { timeoutMs: 2000 });
      assert.equal(wsC.__textQueue.length, 0, '不得有旧 authorized welcome');
      const topo = await getTopology(gw, net.id);
      assert.equal(topo.members.find((m) => m.nodeId === c.nodeId).status, 'paused');
      assert.equal(topo.members.find((m) => m.nodeId === c.nodeId).online, false, '过期认证不进业务路由');
      assert.equal(topo.summary.onlineDevices, 2, '在线的仍是原有 A、B');

      // C 重连（pauseHold）：按最新持久授权受限挂起，resume 后原地恢复
      const wsC2 = await wsOpen(gw.base);
      t.after(() => wsC2.close());
      await authNode(wsC2, c, { networkId: net.id, joinKey: net.joinKey, name: 'charlie', pauseHold: true });
      const held = await wsJson(wsC2);
      assert.equal(held.type, 'welcome');
      assert.equal(held.status, 'paused');
      const res2 = await api(gw.base, 'POST', `/api/v1/networks/${net.id}/members/${c.nodeId}/resume`, { cookie: gw.tenantCookie });
      assert.equal(res2.status, 200, JSON.stringify(res2.json));
      const resumed = await wsJson(wsC2, { timeoutMs: 2000 });
      assert.equal(resumed.type, 'welcome');
      assert.equal(resumed.status, 'authorized');
    } finally {
      await gw.close();
    }
  });

  test('认证在途时 remove——旧认证不落地、不把已删成员写回；全新入网由 store 重新判定', async (t) => {
    const gw = await startGateway();
    try {
      const { net } = await setupPair(gw);
      const gate = gateAuthAtOwnerCheck(gw);

      const c = identity();
      const wsC = await wsOpen(gw.base);
      t.after(() => wsC.close());
      await authNode(wsC, c, { networkId: net.id, joinKey: net.joinKey, name: 'charlie' });
      for (let i = 0; i < 100 && !gate.gateEntered(); i++) await sleep(10);
      assert.ok(gate.gateEntered(), '认证未进入末端 owner 复查窗口');

      const delRes = await api(gw.base, 'DELETE', `/api/v1/networks/${net.id}/members/${c.nodeId}`, { cookie: gw.tenantCookie });
      assert.equal(delRes.status, 200, JSON.stringify(delRes.json));

      gate.release();
      await wsClosed(wsC, { timeoutMs: 2000 });
      assert.equal(wsC.__textQueue.length, 0, '不得有旧 authorized welcome');
      const topo = await getTopology(gw, net.id);
      assert.equal(topo.members.some((m) => m.nodeId === c.nodeId), false, '已删除成员不在成员表');
      assert.equal(topo.summary.onlineDevices, 2, '在线的仍是原有 A、B，旧认证不进业务路由');

      // 全新入网（合法凭证）：store 按已删除重新判定，与旧认证复活无关
      const wsC2 = await wsOpen(gw.base);
      t.after(() => wsC2.close());
      await authNode(wsC2, c, { networkId: net.id, joinKey: net.joinKey, name: 'charlie' });
      const fresh = await wsJson(wsC2);
      assert.equal(fresh.type, 'welcome');
      assert.equal(fresh.status, 'authorized');
    } finally {
      await gw.close();
    }
  });
});

// ---------------------------------------------------------------- GC-3：按组限速与月度中转配额
// 注入时钟让令牌桶完全确定（无回填干扰）：64kbps 组的桶容量 65536B，
// 1200B 帧 × 54 帧恰好耗尽（余 736B），第 55 帧必丢；月度记账年月取自
// hub 的 now（flushMemberTelemetry 的 lastSeenAt），与配额快照年月自洽。

describe('GC-3 用户组限速与月度中转配额', () => {
  /** 注入时钟下的 A、B 双节点入网（key 模式），读掉 join 广播返回干净句柄 */
  async function joinPair(gw, net, clock) {
    const timestamp = clock !== undefined ? clock.now : Date.now();
    const a = identity();
    const b = identity();
    const wsA = await wsOpen(gw.base);
    await authNode(wsA, a, { networkId: net.id, joinKey: net.joinKey, name: 'alpha', timestamp });
    assert.equal((await wsJson(wsA)).status, 'authorized');
    const wsB = await wsOpen(gw.base);
    await authNode(wsB, b, { networkId: net.id, joinKey: net.joinKey, name: 'bravo', timestamp });
    assert.equal((await wsJson(wsB)).status, 'authorized');
    assert.equal((await wsJson(wsB)).type, 'punch-coordinate');
    assert.equal((await wsJson(wsA)).type, 'peer-joined');
    assert.equal((await wsJson(wsA)).type, 'punch-coordinate');
    return { a, b, wsA, wsB };
  }

  /** 顶格 1200B 的中转帧（28 头 + 1156 载荷 + 16 tag） */
  function bigFrame(src, dst, seq) {
    return frame({ src, dst, payloadBytes: 1156, seq });
  }

  test('不同属主组速率各自生效互不串扰；refreshQuota 后改组立即生效', async () => {
    const clock = { now: 1_700_000_000_000 }; // 2023-11-14 UTC，auth 窗口内
    const gw = await startGateway({ now: () => clock.now });
    try {
      const slowGroup = await gw.store.createUserGroup({
        code: 'gc3slow', name: 'slow', maxNetworks: 4, maxPeersPerNetwork: 8, relayRateKbps: 64,
      });
      const fastGroup = await gw.store.createUserGroup({
        code: 'gc3fast', name: 'fast', maxNetworks: 4, maxPeersPerNetwork: 8, relayRateKbps: 512,
      });
      const tenant = await gw.store.findUserByEmail(TENANT_EMAIL);
      await gw.store.updateUserByAdmin(tenant.id, { groupId: slowGroup.id });
      await gw.store.createUser({
        email: 'gc3-fast@local',
        passwordHash: TENANT_HASH,
        role: 'user',
        groupId: fastGroup.id,
      });
      const fastSession = await seedSession(gw.store, { email: 'gc3-fast@local', role: 'user' });
      const fastCookie = fastSession.cookie;

      const netSlow = await createNetwork(gw, { mode: 'key', maxPeers: 4 });
      const slow = await joinPair(gw, netSlow, clock);
      const netFastRes = await api(gw.base, 'POST', '/api/v1/networks', {
        body: { name: 'gc3-fast-net', admissionMode: 'key', maxPeers: 4, inviteMaxUses: 10 },
        cookie: fastCookie,
      });
      assert.equal(netFastRes.status, 200, JSON.stringify(netFastRes.json));
      const fast = await joinPair(gw, netFastRes.json.data, clock);
      await gw.hub.refreshQuota(); // 全量重拉：之后帧按各自属主组速率判定

      // slow 组（64kbps → 桶 65536B）：54 帧 × 1200B 恰好耗尽（时钟不动无回填），第 55 帧丢弃
      for (let i = 1; i <= 54; i++) {
        slow.wsA.send(bigFrame(slow.a.nodeId, slow.b.nodeId, BigInt(i)));
        await wsBinary(slow.wsB);
      }
      slow.wsA.send(bigFrame(slow.a.nodeId, slow.b.nodeId, 55n));
      await wsSilence(slow.wsB, 100);

      // fast 组（512kbps → 桶 524288B）同量流量全过：桶按网络/属主独立，互不串扰
      for (let i = 1; i <= 55; i++) {
        fast.wsA.send(bigFrame(fast.a.nodeId, fast.b.nodeId, BigInt(i)));
        await wsBinary(fast.wsB);
      }

      // 改组立即生效：tenant 换到 fast 组，refreshQuota 后推进时钟回填新速率桶
      await gw.store.updateUserByAdmin(tenant.id, { groupId: fastGroup.id });
      await gw.hub.refreshQuota(tenant.id);
      clock.now += 200; // 新速率 512kbps × 0.2s ≈ 102KiB 回填，远超单帧 1200B
      slow.wsA.send(bigFrame(slow.a.nodeId, slow.b.nodeId, 56n));
      await wsBinary(slow.wsB); // 若仍按 slow 组速率判定（桶余 736B）此帧必丢
    } finally {
      await gw.close();
    }
  });

  test('月度配额耗尽：DATA 静默丢弃、控制帧与文本信令不受影响；调高限额 refreshQuota 后恢复', async () => {
    const clock = { now: 1_700_000_000_000 };
    const gw = await startGateway({ now: () => clock.now });
    try {
      const meteredGroup = await gw.store.createUserGroup({
        code: 'gc3metered', name: 'metered', maxNetworks: 4, maxPeersPerNetwork: 8,
        relayRateKbps: 64, monthlyRelayQuotaBytes: 2000,
      });
      const tenant = await gw.store.findUserByEmail(TENANT_EMAIL);
      await gw.store.updateUserByAdmin(tenant.id, { groupId: meteredGroup.id });

      const net = await createNetwork(gw, { mode: 'key', maxPeers: 4 });
      const { a, b, wsA, wsB } = await joinPair(gw, net, clock);
      await gw.hub.refreshQuota(); // 快照就绪：dbUsedBytes=0

      // 每帧 64B（28+20+16），32 轮「发送 → 到达 → flush 落库」精确耗尽 2000B 上限
      const dataFrame = (seq) => frame({ src: a.nodeId, dst: b.nodeId, payloadBytes: 20, seq });
      for (let i = 1; i <= 32; i++) {
        wsA.send(dataFrame(BigInt(i)));
        assert.equal((await wsBinary(wsB)).length, 64);
        await gw.hub.flushTelemetry();
      }
      assert.equal(await gw.store.getMonthlyRelayUsage(tenant.id, currentUtcYearMonth(clock.now)), 2048, '32 帧全部落库记账');

      // 配额耗尽后 DATA 帧被静默丢弃：不转发、不断线，且留下可观测量计数
      wsA.send(dataFrame(33n));
      await wsSilence(wsB, 80);
      assert.equal(gw.hub.getMonthlyQuotaDroppedCount(net.id), 1, '恰好丢弃这一帧 DATA');

      // 控制帧完全不受门禁影响：HELLO(0x01) / PING(0x05) / PONG(0x06) 照常转发
      wsA.send(frame({ src: a.nodeId, dst: b.nodeId, type: 1, seq: 34n }));
      assert.equal((await wsBinary(wsB)).readUInt8(3), 1, 'HELLO 在配额耗尽后仍转发');
      wsA.send(frame({ src: a.nodeId, dst: b.nodeId, type: 5, seq: 35n }));
      assert.equal((await wsBinary(wsB)).readUInt8(3), 5, 'PING 在配额耗尽后仍转发');
      wsB.send(frame({ src: b.nodeId, dst: a.nodeId, type: 6, seq: 36n }));
      assert.equal((await wsBinary(wsA)).readUInt8(3), 6, 'PONG 反向仍转发');

      // WS 文本信令照常：rename 正常处理并广播——连接未被门禁断开
      wsSendJson(wsA, { type: 'rename', name: 'quota-starved' });
      const renamed = await wsJson(wsB);
      assert.equal(renamed.type, 'peer-renamed');
      assert.equal(renamed.name, 'quota-starved');

      // 调高限额 + refreshQuota：下一帧 DATA 立即恢复转发，不再新增丢弃
      await gw.store.updateUserGroup(meteredGroup.id, { monthlyRelayQuotaBytes: 100000 });
      await gw.hub.refreshQuota(tenant.id);
      wsA.send(dataFrame(37n));
      assert.equal((await wsBinary(wsB)).readUInt8(3), 3, '恢复后 DATA 帧重新到达');
      assert.equal(gw.hub.getMonthlyQuotaDroppedCount(net.id), 1, '恢复后不再新增丢弃');
    } finally {
      await gw.close();
    }
  });

  test('GC-fix-batch1 R1：组 maxPeersPerNetwork 原子压低 WS 入网上限（网络容量更大也不放行）；admin 网络豁免', async () => {
    const clock = { now: 1_700_000_000_000 };
    const gw = await startGateway({ now: () => clock.now });
    try {
      const tinyGroup = await gw.store.createUserGroup({
        code: 'r1tiny', name: 'tiny', maxNetworks: 4, maxPeersPerNetwork: 2, relayRateKbps: 64,
      });
      const tenant = await gw.store.findUserByEmail(TENANT_EMAIL);
      await gw.store.updateUserByAdmin(tenant.id, { groupId: tinyGroup.id });
      // 组上限 2 但网络容量 10（祖父存量形态：绕过 REST 建网校验，直经 store 建大容量网）
      const net = await gw.store.createNetwork({
        ownerId: tenant.id,
        name: 'r1-net',
        admissionMode: 'key',
        joinKeyEnc: encryptSecret('r1-join-key', gw.masterKey),
        maxPeers: 10,
      });
      const joinOpts = { networkId: net.id, joinKey: 'r1-join-key', timestamp: clock.now };
      const a = identity();
      const b = identity();
      const wsA = await wsOpen(gw.base);
      await authNode(wsA, a, joinOpts);
      assert.equal((await wsJson(wsA)).status, 'authorized');
      const wsB = await wsOpen(gw.base);
      await authNode(wsB, b, joinOpts);
      assert.equal((await wsJson(wsB)).status, 'authorized');
      assert.equal((await wsJson(wsB)).type, 'punch-coordinate');
      assert.equal((await wsJson(wsA)).type, 'peer-joined');
      assert.equal((await wsJson(wsA)).type, 'punch-coordinate');
      // 第 3 台：入网事务内按 min(10, 组上限 2) 判满 → denied 'network is full'
      const wsC = await wsOpen(gw.base);
      await authNode(wsC, identity(), joinOpts);
      const denied = await wsJson(wsC);
      assert.equal(denied.type, 'denied');
      assert.equal(denied.reason, 'network is full');
      await wsClosed(wsC);
      assert.equal((await gw.store.listMembers(net.id)).length, 2, '被拒入网不得留下成员行');

      // admin 属主的网络豁免组上限：4 席内第 3 台正常入网
      const admin = await gw.store.findUserByEmail(ADMIN_EMAIL);
      const adminNet = await gw.store.createNetwork({
        ownerId: admin.id,
        name: 'r1-admin-net',
        admissionMode: 'key',
        joinKeyEnc: encryptSecret('r1-admin-key', gw.masterKey),
        maxPeers: 4,
      });
      const adminJoin = { networkId: adminNet.id, joinKey: 'r1-admin-key', timestamp: clock.now };
      const n1 = identity();
      const n2 = identity();
      const n3 = identity();
      const ws1 = await wsOpen(gw.base);
      await authNode(ws1, n1, adminJoin);
      assert.equal((await wsJson(ws1)).status, 'authorized');
      const ws2 = await wsOpen(gw.base);
      await authNode(ws2, n2, adminJoin);
      assert.equal((await wsJson(ws2)).status, 'authorized');
      assert.equal((await wsJson(ws2)).type, 'punch-coordinate');
      assert.equal((await wsJson(ws1)).type, 'peer-joined');
      assert.equal((await wsJson(ws1)).type, 'punch-coordinate');
      const ws3 = await wsOpen(gw.base);
      await authNode(ws3, n3, adminJoin);
      assert.equal((await wsJson(ws3)).status, 'authorized', 'admin 网络第 3 台不受组上限影响');
    } finally {
      await gw.close();
    }
  });

  test('GC-fix-batch1 R2：组配额到期后快照准时失效回落默认组；回退后不再反复重查', async () => {
    const clock = { now: 1_700_000_000_000 }; // T0
    const gw = await startGateway({ now: () => clock.now });
    try {
      // 回落目标：默认组设月度上限 2000（速率保持 seed 的 64kbps）；vip 组不限月度、T0+1500 到期
      const def = await gw.store.getUserGroupByCode('default');
      await gw.store.updateUserGroup(def.id, { monthlyRelayQuotaBytes: 2000 });
      const vip = await gw.store.createUserGroup({
        code: 'r2vip', name: 'vip', maxNetworks: 4, maxPeersPerNetwork: 8, relayRateKbps: 512,
      });
      const tenant = await gw.store.findUserByEmail(TENANT_EMAIL);
      await gw.store.updateUserByAdmin(tenant.id, { groupId: vip.id, groupExpiresAt: new Date(clock.now + 1500).toISOString() });

      let quotaReads = 0;
      const origQuota = gw.store.resolveNetworkOwnerQuotas.bind(gw.store);
      gw.store.resolveNetworkOwnerQuotas = async (networkIds, nowMs) => {
        quotaReads += 1;
        return origQuota(networkIds, nowMs);
      };

      const net = await createNetwork(gw, { mode: 'key', maxPeers: 4 });
      const { a, b, wsA, wsB } = await joinPair(gw, net, clock);
      await gw.hub.refreshQuota(); // 快照按 vip 加载：月度不限
      const dataFrame = (seq) => frame({ src: a.nodeId, dst: b.nodeId, payloadBytes: 20, seq });
      wsA.send(dataFrame(1n));
      assert.equal((await wsBinary(wsB)).length, 64, '未到期：vip 不限月度，DATA 正常转发');
      await gw.hub.flushTelemetry(); // db=64

      // 时钟跨过到期时刻：下一帧的快照检查发现 expiresAtMs 已过 → 作废重拉默认组
      const readsBeforeExpiry = quotaReads;
      clock.now += 2000; // T0+2000 > T0+1500
      wsA.send(dataFrame(2n));
      assert.equal((await wsBinary(wsB)).length, 64, '到期当帧按无快照放行（作废重拉的窗口）');
      assert.ok(quotaReads > readsBeforeExpiry, '到期后必须触发 resolveNetworkOwnerQuotas 重载');
      await gw.hub.refreshQuota(tenant.id); // 与在途加载去重并同步等待：快照=默认组（月度 2000）

      // 回落后默认组月度门禁生效：逐帧 flush 到耗尽（每帧 64B）
      for (let i = 3; i <= 32; i++) {
        wsA.send(dataFrame(BigInt(i)));
        assert.equal((await wsBinary(wsB)).length, 64);
        await gw.hub.flushTelemetry();
      }
      assert.equal(await gw.store.getMonthlyRelayUsage(tenant.id, currentUtcYearMonth(clock.now)), 2048, '回落默认组后照常落库记账');
      wsA.send(dataFrame(33n));
      await wsSilence(wsB, 80);
      assert.equal(gw.hub.getMonthlyQuotaDroppedCount(net.id), 1, '到期回落默认组后月度门禁准时生效');

      // 已回退（isExpiredFallback=true）→ 快照 expiresAtMs=null：命中缓存不再触发重查
      const readsBefore = quotaReads;
      for (let i = 0; i < 6; i++) {
        wsA.send(frame({ src: a.nodeId, dst: b.nodeId, type: 5, seq: BigInt(50 + i) })); // PING 控制帧
        await wsBinary(wsB);
      }
      await sleep(30);
      assert.equal(quotaReads, readsBefore, '回退快照 expiresAtMs=null：命中缓存不得每帧重查');
    } finally {
      await gw.close();
    }
  });

  test('GC-fix-batch1 R5：冷缓存帧同步记账、flush 对账不泄漏不重复叠加；onUserDisabled 清理配额与断流', async () => {
    const clock = { now: 1_700_000_000_000 };
    const gw = await startGateway({ now: () => clock.now });
    try {
      const metered = await gw.store.createUserGroup({
        code: 'r5metered', name: 'metered', maxNetworks: 4, maxPeersPerNetwork: 8,
        relayRateKbps: 4096, monthlyRelayQuotaBytes: 100000,
      });
      const tenant = await gw.store.findUserByEmail(TENANT_EMAIL);
      await gw.store.updateUserByAdmin(tenant.id, { groupId: metered.id });
      const net = await createNetwork(gw, { mode: 'key', maxPeers: 4 });
      const { a, b, wsA, wsB } = await joinPair(gw, net, clock);
      const dataFrame = (seq) => frame({ src: a.nodeId, dst: b.nodeId, payloadBytes: 20, seq });

      // 冷缓存：清掉快照，帧在后台加载完成前放行——修复前这里漏记 pending（月度判定值永久偏低）
      gw.hub.ownerQuotaByNetwork.clear();
      wsA.send(dataFrame(1n));
      await wsBinary(wsB);
      assert.equal(gw.hub.pendingRelayBytesByOwner.get(tenant.id), 64, '冷缓存放行的帧也必须同步记账 pending');
      await gw.hub.flushTelemetry();
      assert.equal(gw.hub.pendingRelayBytesByOwner.get(tenant.id) ?? 0, 0, 'flush 后 pending 清零（不泄漏、无负值）');
      assert.equal(gw.hub.ownerQuotaByNetwork.get(net.id)?.dbUsedBytes, 64, '快照 dbUsed 精确推进一次（不重复叠加）');
      assert.equal(await gw.store.getMonthlyRelayUsage(tenant.id, currentUtcYearMonth(clock.now)), 64);

      // 快照在位的常规路径：再 20 帧 → flush → dbUsed 累计 64+1280=1344
      for (let i = 2; i <= 21; i++) {
        wsA.send(dataFrame(BigInt(i)));
        await wsBinary(wsB);
      }
      assert.equal(gw.hub.pendingRelayBytesByOwner.get(tenant.id), 1280);
      await gw.hub.flushTelemetry();
      assert.equal(gw.hub.pendingRelayBytesByOwner.get(tenant.id) ?? 0, 0);
      assert.equal(gw.hub.ownerQuotaByNetwork.get(net.id)?.dbUsedBytes, 1344);
      assert.equal(await gw.store.getMonthlyRelayUsage(tenant.id, currentUtcYearMonth(clock.now)), 1344);

      // onUserDisabled：清该属主的配额快照 / 丢弃计数 / 待刷字节，并断开其全部连接
      wsA.send(dataFrame(22n));
      await wsBinary(wsB);
      assert.equal(gw.hub.pendingRelayBytesByOwner.get(tenant.id), 64, '停用前在途帧已记账未刷盘');
      await gw.hub.hooks.onUserDisabled(tenant.id);
      assert.ok(!gw.hub.ownerQuotaByNetwork.has(net.id), '停用即清属主配额快照');
      assert.ok(!gw.hub.monthlyQuotaDroppedByNetwork.has(net.id), '停用即清月度丢弃计数');
      assert.equal(gw.hub.pendingRelayBytesByOwner.get(tenant.id) ?? 0, 0, '停用即清属主待刷字节');
      await wsClosed(wsA);
      await wsClosed(wsB);
      // 停用前的在途帧最终 flush：pending 已清，扣减不得把账目减成负值
      await gw.hub.flushTelemetry();
      assert.equal(await gw.store.getMonthlyRelayUsage(tenant.id, currentUtcYearMonth(clock.now)), 1408);
    } finally {
      await gw.close();
    }
  });

  test('PAS-1b：POST /peer/v1/leave 踢下线并广播 peer-left、reconnect:true 阻断离线移除复活、manual 显式重加进 pending', async () => {
    const gw = await startGateway();
    try {
      const net = await createNetwork(gw, { mode: 'both', maxPeers: 4 });
      const { a, b, wsA, wsB } = await (async () => {
        const nodeA = identity();
        const nodeB = identity();
        const wA = await wsOpen(gw.base);
        await authNode(wA, nodeA, { networkId: net.id, joinKey: net.joinKey, name: 'alpha' });
        assert.equal((await wsJson(wA)).status, 'authorized');
        const wB = await wsOpen(gw.base);
        await authNode(wB, nodeB, { networkId: net.id, joinKey: net.joinKey, name: 'bravo' });
        assert.equal((await wsJson(wB)).status, 'authorized');
        assert.equal((await wsJson(wB)).type, 'punch-coordinate');
        assert.equal((await wsJson(wA)).type, 'peer-joined');
        assert.equal((await wsJson(wA)).type, 'punch-coordinate');
        return { a: nodeA, b: nodeB, wsA: wA, wsB: wB };
      })();

      // 1. A 调用签名 POST /peer/v1/leave → WS A 被断开、B 收到 peer-left、库删行
      const tsLeave = Date.now();
      const leaveSig = edSign(
        a.privateKeyHex,
        a.publicKeyHex,
        Buffer.from(`zr-gw-leave-v1|${net.id}|${a.nodeId}|${tsLeave}`, 'utf8'),
      );
      const leaveRes = await api(gw.base, 'POST', '/peer/v1/leave', {
        body: { networkId: net.id, nodeId: a.nodeId, publicKeyHex: a.publicKeyHex, timestamp: tsLeave, signatureHex: leaveSig },
      });
      assert.equal(leaveRes.status, 200);
      assert.equal(leaveRes.json.data.removed, true);
      await wsClosed(wsA);
      const peerLeft = await wsJson(wsB);
      assert.equal(peerLeft.type, 'peer-left');
      assert.equal(peerLeft.nodeId, a.nodeId);

      // 2. A 以 reconnect:true 带旧 joinKey 重连 → 被 denied('removed from network')，严禁复活
      const wsAReconnect = await wsOpen(gw.base);
      await authNode(wsAReconnect, a, { networkId: net.id, joinKey: net.joinKey, reconnect: true });
      const denied = await wsJson(wsAReconnect);
      assert.equal(denied.type, 'denied');
      assert.equal(denied.reason, 'removed from network');
      await wsClosed(wsAReconnect);

      // 3. 把 B 在网关留在 authorized 状态并切换网络为 manual：B 显式重加（reconnect:false）必须退回 pending，而重连（reconnect:true）维持 authorized
      await api(gw.base, 'PATCH', `/api/v1/networks/${net.id}`, {
        cookie: gw.tenantCookie,
        body: { admissionMode: 'manual' },
      });
      wsB.close();
      await wsClosed(wsB);

      const wsBReconnect = await wsOpen(gw.base);
      await authNode(wsBReconnect, b, { networkId: net.id, reconnect: true });
      const wbOk = await wsJson(wsBReconnect);
      assert.equal(wbOk.type, 'welcome');
      assert.equal(wbOk.status, 'authorized');
      wsBReconnect.close();
      await wsClosed(wsBReconnect);

      const wsBExplicitRejoin = await wsOpen(gw.base);
      await authNode(wsBExplicitRejoin, b, { networkId: net.id, joinKey: net.joinKey, reconnect: false });
      const wbPending = await wsJson(wsBExplicitRejoin);
      assert.equal(wbPending.type, 'welcome');
      assert.equal(wbPending.status, 'pending');
      wsBExplicitRejoin.close();
      await wsClosed(wsBExplicitRejoin);
    } finally {
      await gw.close();
    }
  });
});

describe('T1：WS 控制面双向保活与 connSeq 代次分发', () => {
  test('PeerWsHub 心跳超时主动 terminate 不回 pong 的半开客户端并广播 peer-left，正常客户端保持在线', async () => {
    const gw = await startGateway({ pingIntervalMs: 40, pongTimeoutMs: 60 });
    try {
      const net = await createNetwork(gw, { mode: 'key', maxPeers: 4 });
      const a = identity();
      const b = identity();

      // A 使用标准 ws 库（自动回 pong）保持活跃
      const wsA = await wsOpen(gw.base);
      await authNode(wsA, a, { networkId: net.id, joinKey: net.joinKey, name: 'alpha' });
      const welcomeA = await wsJson(wsA);
      assert.equal(welcomeA.status, 'authorized');

      // B 使用 rawWsConnect（故意忽略 0x9 ping，不回 pong）
      const port = Number(new URL(gw.base).port);
      const rawB = await rawWsConnect(port);
      const chB = await rawB.nextJson();
      assert.equal(chB.type, 'challenge');
      const ts = Date.now();
      rawB.sendText({
        type: 'auth',
        networkId: net.id,
        nodeId: b.nodeId,
        publicKeyHex: b.publicKeyHex,
        name: 'bravo-silent',
        lanEndpoints: [],
        timestamp: ts,
        signatureHex: edSign(b.privateKeyHex, b.publicKeyHex, authMessage(net.id, b.nodeId, chB.challengeHex, ts)),
        joinKeyProofHex: joinProof(net.joinKey, net.id, b.nodeId, chB.challengeHex),
      });
      const welcomeB = await rawB.nextJson();
      assert.equal(welcomeB.status, 'authorized');
      const punchAtB = await rawB.nextJson();
      assert.equal(punchAtB.type, 'punch-coordinate');

      const joinedAtA = await wsJson(wsA);
      assert.equal(joinedAtA.type, 'peer-joined');
      const punchAtA = await wsJson(wsA);
      assert.equal(punchAtA.type, 'punch-coordinate');

      // 等待超时：网关应强拆 rawB 并向 wsA 广播 peer-left；wsA 仍在线
      await rawB.waitClosed({ timeoutMs: 1000 });
      const leftAtA = await wsJson(wsA, { timeoutMs: 1000 });
      assert.equal(leftAtA.type, 'peer-left');
      assert.equal(leftAtA.nodeId, b.nodeId);
      assert.equal(wsA.readyState, WebSocket.OPEN);
    } finally {
      await gw.close();
    }
  });

  test('welcome / peer-joined / punch-coordinate 携带单调递增 connSeq，含 replaceExisting 抢占与 pending 晋升', async () => {
    const gw = await startGateway();
    try {
      const net = await createNetwork(gw, { mode: 'key', maxPeers: 4 });
      const a = identity();
      const b = identity();

      const wsA1 = await wsOpen(gw.base);
      await authNode(wsA1, a, { networkId: net.id, joinKey: net.joinKey, name: 'alpha' });
      const wA1 = await wsJson(wsA1);
      assert.equal(Number.isInteger(wA1.connSeq) && wA1.connSeq >= 1, true, `welcome.connSeq=${wA1.connSeq}`);

      const wsB = await wsOpen(gw.base);
      await authNode(wsB, b, { networkId: net.id, joinKey: net.joinKey, name: 'bravo' });
      const wB = await wsJson(wsB);
      assert.equal(Number.isInteger(wB.connSeq) && wB.connSeq > wA1.connSeq, true);
      assert.equal(wB.peers[0].connSeq, wA1.connSeq);
      const punchB1 = await wsJson(wsB);
      assert.equal(punchB1.type, 'punch-coordinate');
      assert.equal(punchB1.connSeq, wA1.connSeq);

      const joinedB = await wsJson(wsA1);
      assert.equal(joinedB.type, 'peer-joined');
      assert.equal(joinedB.connSeq, wB.connSeq);
      const punchA1 = await wsJson(wsA1);
      assert.equal(punchA1.type, 'punch-coordinate');
      assert.equal(punchA1.connSeq, wB.connSeq);

      // replaceExisting 抢占 A 的连接：A 新连接拿到更大的 connSeq，且 B 收到的 peer-joined/punch-coordinate 也带新 connSeq
      const wsA2 = await wsOpen(gw.base);
      await authNode(wsA2, a, { networkId: net.id, joinKey: net.joinKey, name: 'alpha' });
      const wA2 = await wsJson(wsA2);
      assert.equal(wA2.status, 'authorized');
      assert.equal(Number.isInteger(wA2.connSeq) && wA2.connSeq > wB.connSeq, true, `expected wA2.connSeq (${wA2.connSeq}) > wB.connSeq (${wB.connSeq})`);
      assert.equal(wA2.peers[0].connSeq, wB.connSeq);
      const punchA2 = await wsJson(wsA2);
      assert.equal(punchA2.connSeq, wB.connSeq);

      const joinedA2 = await wsJson(wsB);
      assert.equal(joinedA2.type, 'peer-joined');
      assert.equal(joinedA2.nodeId, a.nodeId);
      assert.equal(joinedA2.connSeq, wA2.connSeq);
      const punchB2 = await wsJson(wsB);
      assert.equal(punchB2.type, 'punch-coordinate');
      assert.equal(punchB2.peerNodeId, a.nodeId);
      assert.equal(punchB2.connSeq, wA2.connSeq);

      // STUN 补发 punch-coordinate 双向均带 connSeq 与一致的 startAfterMs
      const udpA = await udpSocket();
      const stunPort = gw.udp.primaryPort;
      udpProbe(udpA, stunPort, a, { networkId: net.id });
      await udpRecv(udpA);
      const stunPunchAtB = await wsJson(wsB);
      assert.equal(stunPunchAtB.type, 'punch-coordinate');
      assert.equal(stunPunchAtB.peerNodeId, a.nodeId);
      assert.equal(stunPunchAtB.connSeq, wA2.connSeq);
      assert.equal(stunPunchAtB.startAfterMs, 20);
      const stunPunchAtA = await wsJson(wsA2);
      assert.equal(stunPunchAtA.type, 'punch-coordinate');
      assert.equal(stunPunchAtA.peerNodeId, b.nodeId);
      assert.equal(stunPunchAtA.connSeq, wB.connSeq);
      assert.equal(stunPunchAtA.startAfterMs, stunPunchAtB.startAfterMs);
      udpA.close();
      await wsClosed(wsA1);

      // pending 节点经 REST approve 晋升时同样携带单调 connSeq
      const manualNet = await createNetwork(gw, { mode: 'manual', maxPeers: 4 });
      const c = identity();
      const wsC = await wsOpen(gw.base);
      await authNode(wsC, c, { networkId: manualNet.id, name: 'charlie' });
      const wCPending = await wsJson(wsC);
      assert.equal(wCPending.status, 'pending');
      const approveRes = await api(gw.base, 'POST', `/api/v1/networks/${manualNet.id}/members/${c.nodeId}/approve`, {
        cookie: gw.tenantCookie,
        body: {},
      });
      assert.equal(approveRes.status, 200);
      const wCApproved = await wsJson(wsC);
      assert.equal(wCApproved.status, 'authorized');
      assert.equal(Number.isInteger(wCApproved.connSeq) && wCApproved.connSeq > wA2.connSeq, true);

      // paused 节点经 REST resume 原地晋升时同步递增 connSeq，并带入 welcome / peer-joined / punch-coordinate
      const pauseRes = await api(gw.base, 'POST', `/api/v1/networks/${net.id}/members/${b.nodeId}/pause`, { cookie: gw.tenantCookie });
      assert.equal(pauseRes.status, 200);
      const pausedAtB = await wsJson(wsB);
      assert.equal(pausedAtB.type, 'paused');
      const pausedAtA = await wsJson(wsA2);
      assert.equal(pausedAtA.type, 'peer-paused');

      const resumeRes = await api(gw.base, 'POST', `/api/v1/networks/${net.id}/members/${b.nodeId}/resume`, { cookie: gw.tenantCookie });
      assert.equal(resumeRes.status, 200);
      const wBResumed = await wsJson(wsB);
      assert.equal(wBResumed.type, 'welcome');
      assert.equal(wBResumed.status, 'authorized');
      assert.equal(
        Number.isInteger(wBResumed.connSeq) && wBResumed.connSeq > wCApproved.connSeq,
        true,
        `expected resumed welcome.connSeq (${wBResumed.connSeq}) > ${wCApproved.connSeq}`,
      );
      assert.equal(wBResumed.peers[0].connSeq, wA2.connSeq);
      const joinedBResumed = await wsJson(wsA2);
      assert.equal(joinedBResumed.type, 'peer-joined');
      assert.equal(joinedBResumed.connSeq, wBResumed.connSeq);
      const punchBResumed = await wsJson(wsA2);
      assert.equal(punchBResumed.type, 'punch-coordinate');
      assert.equal(punchBResumed.connSeq, wBResumed.connSeq);

      wsA2.close();
      wsB.close();
      wsC.close();
    } finally {
      await gw.close();
    }
  });
});

// ---------------------------------------------------------------- 合并自 owner-admission.test.mjs

describe('owner-admission：禁用属主禁入网与 STUN 代次守卫', () => {
  function barrier(object, method, call = 1) {
    const original = object[method].bind(object);
    let arrived;
    let release;
    let count = 0;
    const reached = new Promise((resolve) => { arrived = resolve; });
    const wait = new Promise((resolve) => { release = resolve; });
    object[method] = async (...args) => {
      const result = await original(...args);
      if (++count === call) {
        arrived();
        await wait;
      }
      return result;
    };
    return { reached, release, restore: () => { object[method] = original; } };
  }

  test('禁用属主踢出在线节点并阻止重连与新节点入网，重新启用后恢复', async () => {
    const gw = await startGateway();
    try {
      const net = await createNetwork(gw, { mode: 'key', maxPeers: 4 });
      const a = identity();
      const wsA = await wsOpen(gw.base);
      await authNode(wsA, a, { networkId: net.id, joinKey: net.joinKey, name: 'owner-a' });
      assert.equal((await wsJson(wsA)).status, 'authorized');
      assert.equal(gw.hub.getOnlineCountByNetwork(net.id), 1);

      await gw.store.setUserActive(gw.tenantId, false);
      await gw.hub.hooks.onUserDisabled(gw.tenantId);
      await wsClosed(wsA);
      assert.equal(gw.hub.getOnlineCountByNetwork(net.id), 0);

      for (const peer of [a, identity()]) {
        const ws = await wsOpen(gw.base);
        await authNode(ws, peer, { networkId: net.id, joinKey: net.joinKey });
        const msg = await wsJson(ws);
        assert.equal(msg.type, 'denied');
        await wsClosed(ws);
      }

      await gw.store.setUserActive(gw.tenantId, true);
      const wsA2 = await wsOpen(gw.base);
      await authNode(wsA2, a, { networkId: net.id, joinKey: net.joinKey, name: 'owner-a' });
      assert.equal((await wsJson(wsA2)).status, 'authorized');
      wsA2.close();
    } finally {
      await gw.close();
    }
  });

  test('在途 auth 遇禁用/禁用后重启用：旧握手不落地，无关属主禁用不受影响', async () => {
    const gw = await startGateway();
    try {
      const net = await createNetwork(gw, { mode: 'key', maxPeers: 4 });
      const other = await gw.store.createUser({ email: 'other-owner@local', passwordHash: TENANT_HASH, role: 'user' });

      // 无关属主禁用不阻断本网络在途认证
      const b0 = barrier(gw.store, 'upsertMemberJoinAttempt', 1);
      const ws0 = await wsOpen(gw.base);
      await authNode(ws0, identity(), { networkId: net.id, joinKey: net.joinKey });
      await b0.reached;
      await gw.store.setUserActive(other.id, false);
      await gw.hub.hooks.onUserDisabled(other.id);
      b0.release();
      b0.restore();
      assert.equal((await wsJson(ws0)).status, 'authorized');
      ws0.close();

      // 本属主在途禁用 + 立即重启用均不得放行旧握手
      for (const reenableBeforeRelease of [false, true]) {
        const b = barrier(gw.store, 'getNetwork', 1);
        const ws = await wsOpen(gw.base);
        await authNode(ws, identity(), { networkId: net.id, joinKey: net.joinKey });
        await b.reached;
        await gw.store.setUserActive(gw.tenantId, false);
        await gw.hub.hooks.onUserDisabled(gw.tenantId);
        if (reenableBeforeRelease) await gw.store.setUserActive(gw.tenantId, true);
        b.release();
        b.restore();
        const msg = await wsJson(ws);
        assert.equal(msg.type, 'denied');
        await wsClosed(ws);
        await gw.store.setUserActive(gw.tenantId, true);
      }
    } finally {
      await gw.close();
    }
  });

  test('STUN 代次守卫：禁用后重连不可复用旧连接的延迟回包或主口槽位', async () => {
    const gw = await startGateway();
    try {
      const net = await createNetwork(gw, { mode: 'key', maxPeers: 4 });
      const id = identity();
      const ws1 = await wsOpen(gw.base);
      await authNode(ws1, id, { networkId: net.id, joinKey: net.joinKey });
      assert.equal((await wsJson(ws1)).status, 'authorized');

      const observations = [];
      const stun = new UdpStunService({
        primaryPort: 0,
        admitProbe: (...args) => gw.hub.admitStunProbe(...args),
        onNatDetected: (r) => observations.push(r),
      });
      const timestamp = Date.now();
      const nonce = '0123456789abcdef';
      const sig = edSign(
        id.privateKeyHex,
        id.publicKeyHex,
        stunMessage(net.id, id.nodeId, nonce, timestamp),
      );
      const packet = Buffer.from(JSON.stringify({
        type: 'stun-probe',
        networkId: net.id,
        nodeId: id.nodeId,
        publicKeyHex: id.publicKeyHex,
        timestamp,
        nonce,
        signatureHex: sig,
      }));
      const socket = { send(_reply, _port, _ip, cb) { cb(); } };
      const remote = { address: '127.0.0.1', port: 55555 };

      await stun.handlePacket(socket, 'primary', packet, remote);
      let finish;
      const pending = stun.handlePacket({ send(_reply, _port, _ip, cb) { finish = cb; } }, 'alt', packet, remote);

      await gw.store.setUserActive(gw.tenantId, false);
      await gw.hub.hooks.onUserDisabled(gw.tenantId);
      await wsClosed(ws1);

      await gw.store.setUserActive(gw.tenantId, true);
      const ws2 = await wsOpen(gw.base);
      await authNode(ws2, id, { networkId: net.id, joinKey: net.joinKey });
      assert.equal((await wsJson(ws2)).status, 'authorized');

      finish();
      await pending;
      assert.equal(observations.length, 1);
      assert.equal(observations[0].natType, 'unknown');

      await stun.handlePacket(socket, 'alt', packet, remote);
      await stun.handlePacket(socket, 'primary', packet, remote);
      assert.equal(observations.length, 2);
      assert.equal(observations[1].natType, 'cone');
      ws2.close();
    } finally {
      await gw.close();
    }
  });
});

// ---------------------------------------------------------------- 合并自 network-capacity.test.mjs

describe('PC-08a 网络容量变更广播与祖父缩容不踢', () => {
  test('PATCH maxPeers/peerDirectMaxRttMs 仅向本网在线连接广播 network-updated（含幂等去重）', async () => {
    const gw = await startGateway();
    try {
      const n1 = await createNetwork(gw, { mode: 'key', maxPeers: 4 });
      const n2 = await createNetwork(gw, { mode: 'key', maxPeers: 4 });
      const ws1 = await wsOpen(gw.base);
      await authNode(ws1, identity(), { networkId: n1.id, joinKey: n1.joinKey });
      assert.equal((await wsJson(ws1)).status, 'authorized');
      const ws1b = await wsOpen(gw.base);
      await authNode(ws1b, identity(), { networkId: n1.id, joinKey: n1.joinKey });
      assert.equal((await wsJson(ws1b)).status, 'authorized');
      const ws1c = await wsOpen(gw.base);
      await authNode(ws1c, identity(), { networkId: n1.id, joinKey: n1.joinKey });
      assert.equal((await wsJson(ws1c)).status, 'authorized');
      const ws2 = await wsOpen(gw.base);
      await authNode(ws2, identity(), { networkId: n2.id, joinKey: n2.joinKey });
      assert.equal((await wsJson(ws2)).status, 'authorized');

      const nextType = async (ws, type) => {
        for (;;) {
          const msg = await wsJson(ws);
          if (msg.type === type) return msg;
        }
      };

      const patch1 = await api(gw.base, 'PATCH', `/api/v1/networks/${n1.id}`, {
        cookie: gw.tenantCookie,
        body: { maxPeers: 8, peerDirectMaxRttMs: 150 },
      });
      assert.equal(patch1.status, 200);
      const updated = await nextType(ws1, 'network-updated');
      assert.equal(updated.type, 'network-updated');
      assert.equal(updated.networkId, n1.id);
      assert.equal(updated.maxPeers, 8);
      assert.equal(updated.peerDirectMaxRttMs, 150);
      assert.equal('joinKey' in updated, false);
      await wsSilence(ws2, 120);

      // 重复相同值 + 仅改名称 → 不重播；向下缩容 8 -> 2 不踢 3 个已在线存量节点
      await api(gw.base, 'PATCH', `/api/v1/networks/${n1.id}`, {
        cookie: gw.tenantCookie,
        body: { maxPeers: 8, peerDirectMaxRttMs: 150 },
      });
      await api(gw.base, 'PATCH', `/api/v1/networks/${n1.id}`, {
        cookie: gw.tenantCookie,
        body: { name: 'renamed-only' },
      });
      await wsSilence(ws1, 120);

      const shrink = await api(gw.base, 'PATCH', `/api/v1/networks/${n1.id}`, {
        cookie: gw.tenantCookie,
        body: { maxPeers: 2 },
      });
      assert.equal(shrink.status, 200);
      const shrinkEv = await nextType(ws1, 'network-updated');
      assert.equal(shrinkEv.type, 'network-updated');
      assert.equal(shrinkEv.maxPeers, 2);
      assert.equal(gw.hub.getOnlineCountByNetwork(n1.id), 3, '缩容不踢已在线存量节点');
      ws1.close();
      ws1b.close();
      ws1c.close();
      ws2.close();
    } finally {
      await gw.close();
    }
  });

  test('pending / paused 连接不收增量推送，approve / resume 后 welcome 带最新容量与 RTT 上限', async () => {
    const gw = await startGateway();
    try {
      const mNet = await createNetwork(gw, { mode: 'manual', maxPeers: 4 });
      const waiter = identity();
      const wsWaiter = await wsOpen(gw.base);
      await authNode(wsWaiter, waiter, { networkId: mNet.id, omitProof: true });
      const pending = await wsJson(wsWaiter);
      assert.equal(pending.status, 'pending');
      assert.equal(pending.maxPeers, 4);

      await api(gw.base, 'PATCH', `/api/v1/networks/${mNet.id}`, {
        cookie: gw.tenantCookie,
        body: { maxPeers: 8, peerDirectMaxRttMs: 180 },
      });
      await wsSilence(wsWaiter, 150);

      await api(gw.base, 'POST', `/api/v1/networks/${mNet.id}/members/${waiter.nodeId}/approve`, {
        cookie: gw.tenantCookie,
      });
      const promoted = await wsJson(wsWaiter);
      assert.equal(promoted.type, 'welcome');
      assert.equal(promoted.status, 'authorized');
      assert.equal(promoted.maxPeers, 8);
      assert.equal(promoted.peerDirectMaxRttMs, 180);

      await api(gw.base, 'POST', `/api/v1/networks/${mNet.id}/members/${waiter.nodeId}/pause`, {
        cookie: gw.tenantCookie,
      });
      // Reconnect with pauseHold to verify resume welcome picks up patched maxPeers
      wsWaiter.close();
      await wsClosed(wsWaiter);
      const wsHold = await wsOpen(gw.base);
      await authNode(wsHold, waiter, { networkId: mNet.id, omitProof: true, pauseHold: true });
      assert.equal((await wsJson(wsHold)).status, 'paused');

      await api(gw.base, 'PATCH', `/api/v1/networks/${mNet.id}`, {
        cookie: gw.tenantCookie,
        body: { maxPeers: 7, peerDirectMaxRttMs: 220 },
      });
      await wsSilence(wsHold, 150);

      await api(gw.base, 'POST', `/api/v1/networks/${mNet.id}/members/${waiter.nodeId}/resume`, {
        cookie: gw.tenantCookie,
      });
      const resumed = await wsJson(wsHold);
      assert.equal(resumed.type, 'welcome');
      assert.equal(resumed.status, 'authorized');
      assert.equal(resumed.maxPeers, 7);
      assert.equal(resumed.peerDirectMaxRttMs, 220);
      wsHold.close();
    } finally {
      await gw.close();
    }
  });
});

describe('T7：gateway-security-hardening（口令前置拦截与挂起连接隔离）', () => {
  test('key / both 模式下同 nodeId 异公钥无口令 auth 被拒，DB 保持 authorized 不落 mismatch', async () => {
    const gw = await startGateway();
    try {
      for (const mode of ['key', 'both']) {
        const net = await createNetwork(gw, { mode });
        const victim = identity();
        const attacker = identity();

        // 库里已存在授权成员（使用 attacker.nodeId 模拟 32-bit nodeId 碰撞目标，但公钥为 victim）
        await gw.store.upsertMemberJoinAttempt({
          verifiedJoinKeyEnc: (await gw.store.getNetwork(net.id)).joinKeyEnc,
          networkId: net.id,
          nodeId: attacker.nodeId,
          name: 'victim-online',
          publicKeyHex: victim.publicKeyHex,
          joinKeyMatched: true,
        });

        const wsAttacker = await wsOpen(gw.base);
        await authNode(wsAttacker, attacker, { networkId: net.id, omitProof: true, name: 'attacker' });
        const verdict = await wsJson(wsAttacker);
        assert.equal(verdict.type, 'denied', `${mode}: mismatched pubkey without joinKey must be denied`);
        await wsClosed(wsAttacker);

        const members = await gw.store.listMembers(net.id);
        const row = members.find((m) => m.nodeId === attacker.nodeId);
        assert.equal(row?.status, 'authorized', `${mode}: DB status must stay authorized, not mismatch`);
        assert.equal(row?.publicKeyHex, victim.publicKeyHex);
      }
    } finally {
      await gw.close();
    }
  });

  test('manual 模式下 pending 不踢在线 authorized 节点，且 hanging 连接发 rename 不改 DB', async () => {
    const gw = await startGateway();
    try {
      const mNet = await createNetwork(gw, { mode: 'manual', maxPeers: 4 });
      const victim = identity();

      const wsPending = await wsOpen(gw.base);
      await authNode(wsPending, victim, { networkId: mNet.id, omitProof: true, name: 'orig-victim' });
      assert.equal((await wsJson(wsPending)).status, 'pending');

      // Pending hanging connection must not be able to rename DB member
      wsPending.send(JSON.stringify({ type: 'rename', name: 'hijacked-pending' }));
      await wsSilence(wsPending, 120);
      let row = (await gw.store.listMembers(mNet.id)).find((m) => m.nodeId === victim.nodeId);
      assert.equal(row?.name, 'orig-victim', 'pending connection must not mutate DB member name');

      // Approve victim so wsPending becomes authorized online
      await api(gw.base, 'POST', `/api/v1/networks/${mNet.id}/members/${victim.nodeId}/approve`, {
        cookie: gw.tenantCookie,
      });
      assert.equal((await wsJson(wsPending)).status, 'authorized');
      assert.equal(gw.hub.getOnlineCountByNetwork(mNet.id), 1);

      // Re-joining without reconnect in manual mode produces pending; must NOT kick online wsPending
      const wsNewPending = await wsOpen(gw.base);
      await authNode(wsNewPending, victim, { networkId: mNet.id, omitProof: true, name: 'rejoin-pending' });
      assert.equal((await wsJson(wsNewPending)).status, 'pending');
      await wsSilence(wsPending, 120);
      assert.equal(wsPending.readyState, wsPending.OPEN, 'pending connection must NOT kick online authorized connection');
      assert.equal(gw.hub.getOnlineCountByNetwork(mNet.id), 1);

      wsNewPending.send(JSON.stringify({ type: 'rename', name: 'hijacked-second' }));
      await wsSilence(wsNewPending, 120);
      row = (await gw.store.listMembers(mNet.id)).find((m) => m.nodeId === victim.nodeId);
      assert.equal(row?.name, 'orig-victim', 'hanging connection must not mutate DB member name');

      wsPending.close();
      wsNewPending.close();
    } finally {
      await gw.close();
    }
  });
});

describe('T8：gateway-relay-backpressure-perf（控制帧免限速、背压、桶回收与拓扑合并）', () => {
  test('打满 DATA 令牌桶后 DATA 被丢弃，但 52B SACK 与 HELLO 控制帧 100% 送达对端', async () => {
    const clock = Date.now();
    const gw = await startGateway({ now: () => clock });
    try {
      const { a, b, wsA, wsB } = await setupPair(gw);
      // 1s burst capacity at 64 KB/s = 65,536 bytes. Drain completely with 64 x 1024B DATA frames (<= 1200B max frame).
      for (let i = 0; i < 64; i++) {
        wsA.send(frame({ src: a.nodeId, dst: b.nodeId, type: 3, totalBytes: 1024 }));
        await wsBinary(wsB);
      }
      // Next 1024B DATA frame exceeds remaining 0 bytes -> dropped
      wsA.send(frame({ src: a.nodeId, dst: b.nodeId, type: 3, totalBytes: 1024 }));
      await wsSilence(wsB, 100);

      // Now send 52B SACK (type=4) and 52B HELLO (type=1): both must bypass DATA bucket and arrive
      const sack = frame({ src: a.nodeId, dst: b.nodeId, type: 4, totalBytes: 52 });
      const hello = frame({ src: a.nodeId, dst: b.nodeId, type: 1, totalBytes: 52 });
      wsA.send(sack);
      wsA.send(hello);
      const recv1 = await wsBinary(wsB);
      const recv2 = await wsBinary(wsB);
      assert.deepEqual(recv1, sack, '52B SACK control frame must arrive despite full DATA bucket');
      assert.deepEqual(recv2, hello, '52B HELLO control frame must arrive despite full DATA bucket');
    } finally {
      await gw.close();
    }
  });

  test('对端 ws.bufferedAmount 超限时丢弃 DATA 帧，控制帧不受背压丢弃影响', async () => {
    const gw = await startGateway({ maxTargetBufferedBytes: 128 });
    try {
      const { net, a, b, wsA, wsB } = await setupPair(gw);
      const targetConn = gw.hub.conns.get(net.id).get(b.nodeId);
      assert.ok(targetConn?.ws);
      let fakeBuffered = 512;
      Object.defineProperty(targetConn.ws, 'bufferedAmount', {
        configurable: true,
        get: () => fakeBuffered,
      });

      // DATA frame is dropped while bufferedAmount (512) > maxTargetBufferedBytes (128)
      wsA.send(frame({ src: a.nodeId, dst: b.nodeId, type: 3, totalBytes: 64 }));
      await wsSilence(wsB, 100);

      // Control frame (SACK) still passes through under DATA backpressure
      const sack = frame({ src: a.nodeId, dst: b.nodeId, type: 4, totalBytes: 52 });
      wsA.send(sack);
      const gotSack = await wsBinary(wsB);
      assert.deepEqual(gotSack, sack);

      // Once backpressure clears, DATA flows again
      fakeBuffered = 0;
      const data = frame({ src: a.nodeId, dst: b.nodeId, type: 3, totalBytes: 64 });
      wsA.send(data);
      const gotData = await wsBinary(wsB);
      assert.deepEqual(gotData, data);
    } finally {
      await gw.close();
    }
  });

  test('节点断连后限流桶被释放，且 snapshotNetworkRates 单遍汇总与 publishTopology 并发合并', async () => {
    const clock = Date.now();
    const gw = await startGateway({ now: () => clock });
    try {
      const { net, a, b, wsA, wsB } = await setupPair(gw);
      for (let i = 0; i < 5; i++) {
        wsA.send(frame({ src: a.nodeId, dst: b.nodeId, type: 3, totalBytes: 1024 }));
        await wsBinary(wsB);
      }
      assert.equal(gw.hub.limiter.hasNodeBucket(net.id, a.nodeId), true);

      // Single-pass snapshotNetworkRates matches individual getters
      const snapRates = gw.hub.limiter.snapshotNetworkRates(net.id);
      assert.equal(snapRates.totalKbps, gw.hub.limiter.liveRelayKbpsByNetwork(net.id));
      assert.equal(snapRates.byNodeKbps.get(a.nodeId) ?? 0, gw.hub.limiter.liveRelayKbpsByNode(net.id, a.nodeId));
      assert.equal(snapRates.byPairKbps.get(a.nodeId < b.nodeId ? `${net.id}|${a.nodeId}|${b.nodeId}` : `${net.id}|${b.nodeId}|${a.nodeId}`) ?? 0, gw.hub.limiter.liveRelayKbpsPair(net.id, a.nodeId, b.nodeId));

      // Coalesce burst publishTopology calls
      const sse = await openSse(gw.base, `/api/v1/networks/${net.id}/events`, gw.tenantCookie);
      try {
        await sse.pullEvent(); // initial snapshot
        let listMembersCalls = 0;
        const origListMembers = gw.store.listMembers.bind(gw.store);
        gw.store.listMembers = async (...args) => {
          listMembersCalls += 1;
          return origListMembers(...args);
        };
        await Promise.all([
          gw.hub.publishTopology(net.id),
          gw.hub.publishTopology(net.id),
          gw.hub.publishTopology(net.id),
          gw.hub.publishTopology(net.id),
          gw.hub.publishTopology(net.id),
        ]);
        assert.ok(listMembersCalls <= 2, `burst publishTopology must coalesce DB renders (got ${listMembersCalls})`);
      } finally {
        sse.close();
      }

      // Disconnect A -> bucket must be released
      wsA.close();
      await waitFor(() => gw.hub.getOnlineCountByNetwork(net.id) === 1);
      assert.equal(gw.hub.limiter.hasNodeBucket(net.id, a.nodeId), false, 'offline node bucket must be released');
      wsB.close();
    } finally {
      await gw.close();
    }
  });

  test('控制帧大小上限（非 HELLO <= 256B，HELLO 可 > 256B）、64 KiB/s 控制桶与高水位背压丢弃', async () => {
    const clock = { now: 1_000_000 };
    const lim = new PeerRateLimiter({ now: () => clock.now });
    const scope = { networkId: 'n1', nodeId: 'aaaa', peerNodeId: 'bbbb' };
    assert.equal(lim.tryRelayControl(scope, 64 * 1024), true, '64 KiB/s control burst succeeds');
    assert.equal(lim.tryRelayControl(scope, 1), false, 'control bucket drops above 64 KiB/s');

    const gw = await startGateway({ maxTargetBufferedBytes: 128 });
    try {
      const { net, a, b, wsA, wsB } = await setupPair(gw);

      // 1) Non-DATA, non-HELLO control frames > 256B are dropped; <= 256B pass; HELLO (0x01) > 256B passes
      wsA.send(frame({ src: a.nodeId, dst: b.nodeId, type: 4, totalBytes: 257 }));
      await wsSilence(wsB, 80);

      const smallSack = frame({ src: a.nodeId, dst: b.nodeId, type: 4, totalBytes: 256 });
      wsA.send(smallSack);
      assert.deepEqual(await wsBinary(wsB), smallSack);

      const largeHello = frame({ src: a.nodeId, dst: b.nodeId, type: 1, totalBytes: 600 });
      wsA.send(largeHello);
      assert.deepEqual(await wsBinary(wsB), largeHello);

      // 2) Control frames drop when bufferedAmount > Math.max(maxTargetBufferedBytes * 2, 1 MiB)
      const targetConn = gw.hub.conns.get(net.id).get(b.nodeId);
      Object.defineProperty(targetConn.ws, 'bufferedAmount', {
        configurable: true,
        get: () => 1024 * 1024 + 1,
      });
      wsA.send(frame({ src: a.nodeId, dst: b.nodeId, type: 4, totalBytes: 52 }));
      wsA.send(frame({ src: a.nodeId, dst: b.nodeId, type: 1, totalBytes: 52 }));
      await wsSilence(wsB, 80);
    } finally {
      await gw.close();
    }
  });

  test('WS /peer/v1/ws pre-auth 超时（1008 auth timeout）、全局/单 IP 并发上限（1013）与零泄漏清理', async () => {
    const gw = await startGateway({
      preAuthTimeoutMs: 60,
      maxPreAuthSockets: 3,
      maxPreAuthPerIp: 2,
    });
    try {
      const net = await createNetwork(gw, { mode: 'key' });

      // 1) Pre-auth timeout closes with 1008 'auth timeout' and cleans up tracking
      const idleWs = await wsOpen(gw.base);
      const idleClosed = new Promise((resolve) => {
        idleWs.once('close', (code, reason) => resolve({ code, reason: reason.toString('utf8') }));
      });
      const timeoutRes = await idleClosed;
      assert.equal(timeoutRes.code, 1008);
      assert.equal(timeoutRes.reason, 'auth timeout');
      assert.equal(gw.hub.preAuthSockets.size, 0);
      assert.equal(gw.hub.preAuthCountByIp.size, 0);

      // 2) Authenticated connection releases pre-auth tracking and stays open past preAuthTimeoutMs
      const a = identity();
      const wsA = await wsOpen(gw.base);
      await authNode(wsA, a, { networkId: net.id, joinKey: net.joinKey });
      assert.equal((await wsJson(wsA)).status, 'authorized');
      assert.equal(gw.hub.preAuthSockets.size, 0);
      assert.equal(gw.hub.preAuthCountByIp.size, 0);
      await wsSilence(wsA, 100);
      assert.equal(wsA.__closed, false, 'authenticated socket must outlive preAuthTimeoutMs');
      wsA.close();
      await wsClosed(wsA);
    } finally {
      await gw.close();
    }

    // 3) Per-IP pre-auth cap (1013) + doClose cleanup
    const gwCap = await startGateway({
      preAuthTimeoutMs: 5_000,
      maxPreAuthSockets: 3,
      maxPreAuthPerIp: 2,
    });
    try {
      const p1 = await wsOpen(gwCap.base);
      const p2 = await wsOpen(gwCap.base);
      assert.equal(gwCap.hub.preAuthSockets.size, 2);

      const third = new WebSocket(gwCap.base.replace(/^http/, 'ws') + '/peer/v1/ws');
      const thirdClose = await new Promise((resolve, reject) => {
        third.once('close', (code, reason) => resolve({ code, reason: reason.toString('utf8') }));
        third.once('error', reject);
      });
      assert.equal(thirdClose.code, 1013);
      assert.equal(thirdClose.reason, 'too many pending connections');
      assert.equal(gwCap.hub.preAuthSockets.size, 2);

      p1.close();
      await wsClosed(p1);
      await waitFor(() => gwCap.hub.preAuthSockets.size === 1);
      // p2 left open for gwCap.close() to verify clean shutdown with active pre-auth socket/timer
      assert.equal(p2.readyState <= WebSocket.OPEN, true);
    } finally {
      await gwCap.close();
      assert.equal(gwCap.hub.preAuthSockets.size, 0);
      assert.equal(gwCap.hub.preAuthCountByIp.size, 0);
    }

    // 4) Global pre-auth cap (maxPreAuthSockets: 1 < maxPreAuthPerIp: 5)
    const gwGlobalCap = await startGateway({
      preAuthTimeoutMs: 5_000,
      maxPreAuthSockets: 1,
      maxPreAuthPerIp: 5,
    });
    try {
      const first = await wsOpen(gwGlobalCap.base);
      const second = new WebSocket(gwGlobalCap.base.replace(/^http/, 'ws') + '/peer/v1/ws');
      const secondClose = await new Promise((resolve, reject) => {
        second.once('close', (code, reason) => resolve({ code, reason: reason.toString('utf8') }));
        second.once('error', reject);
      });
      assert.equal(secondClose.code, 1013);
      assert.equal(secondClose.reason, 'too many pending connections');
      first.close();
      await wsClosed(first);
    } finally {
      await gwGlobalCap.close();
    }
  });

  test('慢速存储认证超时（inFlightAuth 占位防并发穿透、1008 断开且晚到 DB 结果绝不注册）与 trustedProxies + X-Real-IP 门控', async () => {
    // 1) With maxPreAuthPerIp: 1, client 1 times out (1008) while handleAuth awaits slow store;
    //    before store settles, client 2 from same IP gets 1013 (in-flight slot still held);
    //    after store settles, client 1 never registered, client 3 succeeds, and concurrent client 4 gets 1013.
    const gwSlow = await startGateway({ preAuthTimeoutMs: 50, maxPreAuthPerIp: 1 });
    let releaseLookup;
    try {
      const net = await createNetwork(gwSlow, { mode: 'key' });
      const origGetNetwork = gwSlow.store.getNetwork.bind(gwSlow.store);
      let blockNext = true;
      const gate = new Promise((resolve) => {
        releaseLookup = resolve;
      });
      gwSlow.store.getNetwork = async (id) => {
        if (blockNext) {
          blockNext = false;
          await gate;
        }
        return origGetNetwork(id);
      };

      const a = identity();
      const ws1 = await wsOpen(gwSlow.base);
      const closedPromise = new Promise((resolve) => {
        ws1.once('close', (code, reason) => resolve({ code, reason: reason.toString('utf8') }));
      });
      await authNode(ws1, a, { networkId: net.id, joinKey: net.joinKey });
      const closeRes = await closedPromise;
      assert.equal(closeRes.code, 1008);
      assert.equal(closeRes.reason, 'auth timeout');
      assert.equal(gwSlow.hub.preAuthSockets.size, 0, 'idle preAuthSockets cleared when authenticating');

      // BEFORE resolving slow store: same-IP client 2 MUST be rejected with 1013 (in-flight slot still occupied)
      const ws2 = new WebSocket(gwSlow.base.replace(/^http/, 'ws') + '/peer/v1/ws');
      const ws2Close = await new Promise((resolve, reject) => {
        ws2.once('close', (code, reason) => resolve({ code, reason: reason.toString('utf8') }));
        ws2.once('error', reject);
      });
      assert.equal(ws2Close.code, 1013);
      assert.equal(ws2Close.reason, 'too many pending connections');

      // Now settle slow store: client 1 must NOT register, and in-flight slot releases cleanly
      releaseLookup();
      await new Promise((resolve) => setTimeout(resolve, 40));
      assert.equal(gwSlow.hub.getOnlineCountByNetwork(net.id), 0, 'late DB result must not register conn');
      assert.equal(gwSlow.hub.preAuthSockets.size, 0);
      assert.equal(gwSlow.hub.preAuthCountByIp.size, 0);

      // Client 3 now succeeds (slot was released), while concurrent client 4 gets 1013 (released exactly once, not underflowed)
      const ws3 = await wsOpen(gwSlow.base);
      const ws4 = new WebSocket(gwSlow.base.replace(/^http/, 'ws') + '/peer/v1/ws');
      const ws4Close = await new Promise((resolve, reject) => {
        ws4.once('close', (code, reason) => resolve({ code, reason: reason.toString('utf8') }));
        ws4.once('error', reject);
      });
      assert.equal(ws4Close.code, 1013);
      assert.equal(ws4Close.reason, 'too many pending connections');
      ws3.close();
      await wsClosed(ws3);
    } finally {
      releaseLookup?.();
      await gwSlow.close();
    }

    // 2a) Without trustedProxies, spoofed X-Real-IP still shares the socket IP limit
    const gwUntrusted = await startGateway({
      preAuthTimeoutMs: 5_000,
      maxPreAuthSockets: 10,
      maxPreAuthPerIp: 1,
    });
    try {
      const ws1 = new WebSocket(gwUntrusted.base.replace(/^http/, 'ws') + '/peer/v1/ws', {
        headers: { 'x-real-ip': '203.0.113.10' },
      });
      await new Promise((resolve, reject) => {
        ws1.once('open', resolve);
        ws1.once('error', reject);
      });
      const ws2 = new WebSocket(gwUntrusted.base.replace(/^http/, 'ws') + '/peer/v1/ws', {
        headers: { 'x-real-ip': '203.0.113.11' },
      });
      const ws2Close = await new Promise((resolve, reject) => {
        ws2.once('close', (code, reason) => resolve({ code, reason: reason.toString('utf8') }));
        ws2.once('error', reject);
      });
      assert.equal(ws2Close.code, 1013);
      assert.equal(ws2Close.reason, 'too many pending connections');
      ws1.close();
      await new Promise((resolve) => ws1.once('close', resolve));
    } finally {
      await gwUntrusted.close();
    }

    // 2b) With CIDR trustedProxies: valid IPv4/IPv6 X-Real-IP isolated; malformed/comma-list/XFF/CF fallback to socketIp
    const gwTrusted = await startGateway({
      preAuthTimeoutMs: 5_000,
      maxPreAuthSockets: 10,
      maxPreAuthPerIp: 1,
      trustedProxies: ['127.0.0.0/8'],
    });
    try {
      const openWithHeaders = (headers) => new Promise((resolve, reject) => {
        const client = new WebSocket(gwTrusted.base.replace(/^http/, 'ws') + '/peer/v1/ws', { headers });
        attachWsDispatcher(client);
        client.once('open', () => resolve(client));
        client.once('error', reject);
      });
      const expectRejected1013 = (headers) => new Promise((resolve, reject) => {
        const client = new WebSocket(gwTrusted.base.replace(/^http/, 'ws') + '/peer/v1/ws', { headers });
        client.once('close', (code, reason) => resolve({ code, reason: reason.toString('utf8') }));
        client.once('error', reject);
      });

      const c1 = await openWithHeaders({ 'x-real-ip': '198.51.100.1' });
      const c2 = await openWithHeaders({ 'x-real-ip': '2001:db8::42' });
      assert.equal(gwTrusted.hub.preAuthSockets.size, 2);
      assert.equal(gwTrusted.hub.preAuthCountByIp.get('198.51.100.1'), 1);
      assert.equal(gwTrusted.hub.preAuthCountByIp.get('2001:db8::42'), 1);

      const c3 = await expectRejected1013({ 'x-real-ip': '198.51.100.1' });
      assert.equal(c3.code, 1013);

      // X-Forwarded-For / CF-Connecting-IP alone, comma-list X-Real-IP, or invalid X-Real-IP fall back to socketIp ('127.0.0.1')
      const cFallback = await openWithHeaders({ 'x-forwarded-for': '198.51.100.99' });
      assert.equal(gwTrusted.hub.preAuthCountByIp.get('127.0.0.1'), 1);
      for (const badHeaders of [
        { 'cf-connecting-ip': '198.51.100.88' },
        { 'x-real-ip': '198.51.100.77, 198.51.100.78' },
        { 'x-real-ip': 'not-an-ip' },
      ]) {
        const rej = await expectRejected1013(badHeaders);
        assert.equal(rej.code, 1013, `headers ${JSON.stringify(badHeaders)} must fall back to socketIp 127.0.0.1`);
      }

      c1.close();
      c2.close();
      cFallback.close();
      await Promise.all([wsClosed(c1), wsClosed(c2), wsClosed(cFallback)]);
    } finally {
      await gwTrusted.close();
    }

    // 2c) With cloudflare keyword expansion + loopback: proxy trust still applies
    const gwCloudflare = await startGateway({
      preAuthTimeoutMs: 5_000,
      maxPreAuthSockets: 10,
      maxPreAuthPerIp: 1,
      trustedProxies: ['cloudflare', '127.0.0.1'],
    });
    try {
      const client = await new Promise((resolve, reject) => {
        const ws = new WebSocket(gwCloudflare.base.replace(/^http/, 'ws') + '/peer/v1/ws', {
          headers: { 'x-real-ip': '198.51.100.44' },
        });
        ws.once('open', () => resolve(ws));
        ws.once('error', reject);
      });
      assert.equal(gwCloudflare.hub.preAuthCountByIp.get('198.51.100.44'), 1);
      client.close();
      await wsClosed(client);
    } finally {
      await gwCloudflare.close();
    }
  });
});

describe('T2 /peer/v1/ws 双向版本握手与拓扑 pluginVersion', () => {
  test('welcome / peer-joined / TopologyMemberRow 携带动态版本，推荐插件版由注入源或同网高版节点推导且兼容无版本旧客户端', async () => {
    let knownLatestPlugin = null;
    const gw = await startGateway({
      getLatestKnownPluginVersion: () => knownLatestPlugin,
    });
    try {
      const net = await createNetwork(gw, { mode: 'key' });
      const a = identity();
      const b = identity();
      const c = identity();

      // 1. Legacy client A omits all version fields -> accepted, recommendedPluginVersion = null
      const wsA = await wsOpen(gw.base);
      await authNode(wsA, a, { networkId: net.id, joinKey: net.joinKey, name: 'legacy-a' });
      const welcomeA = await wsJson(wsA);
      assert.equal(welcomeA.status, 'authorized');
      const { version } = JSON.parse((await import('node:fs')).readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
      assert.equal(welcomeA.gatewayVersion, version, 'gatewayVersion must come dynamically from gateway-server/package.json');
      assert.equal(welcomeA.wireCompatLevel, 1);
      assert.equal(welcomeA.recommendedPluginVersion, null);

      // 2. Client B joins with pluginVersion 2.6.0 & recommendedGatewayVersion 0.2.1
      const wsB = await wsOpen(gw.base);
      await authNode(wsB, b, {
        networkId: net.id,
        joinKey: net.joinKey,
        name: 'newer-b',
        pluginVersion: '2.6.0',
        recommendedGatewayVersion: '0.2.1',
        wireCompatLevel: 1,
      });
      const welcomeB = await wsJson(wsB);
      assert.equal(welcomeB.status, 'authorized');
      assert.equal(welcomeB.gatewayVersion, version);
      assert.equal(welcomeB.recommendedPluginVersion, '2.6.0');
      assert.equal(welcomeB.peers.length, 1);
      assert.equal(welcomeB.peers[0].pluginVersion, null);

      const joinedOnA = await wsJson(wsA);
      assert.equal(joinedOnA.type, 'peer-joined');
      assert.equal(joinedOnA.pluginVersion, '2.6.0');
      assert.equal(gw.hub.getObservedRecommendedGatewayVersion(), '0.2.1');

      // 3. TopologyMemberRow exposes pluginVersion for online peers and null for offline peers
      const topo = await getTopology(gw, net.id);
      const rowA = topo.members.find((m) => m.nodeId === a.nodeId);
      const rowB = topo.members.find((m) => m.nodeId === b.nodeId);
      assert.equal(rowA.pluginVersion, null);
      assert.equal(rowB.pluginVersion, '2.6.0');

      // 4. External knownLatestPlugin 2.7.0 overrides lower peer version when C joins
      knownLatestPlugin = '2.7.0';
      const wsC = await wsOpen(gw.base);
      await authNode(wsC, c, {
        networkId: net.id,
        joinKey: net.joinKey,
        name: 'mid-c',
        pluginVersion: '2.5.1',
        wireCompatLevel: 1,
      });
      const welcomeC = await wsJson(wsC);
      assert.equal(welcomeC.recommendedPluginVersion, '2.7.0');
      const peerBInC = welcomeC.peers.find((p) => p.nodeId === b.nodeId);
      assert.equal(peerBInC.pluginVersion, '2.6.0');

      // Offline peer B drops pluginVersion to null in topology
      wsB.close();
      await waitFor(() => gw.hub.getOnlineCountByNetwork(net.id) === 2);
      const topoAfter = await getTopology(gw, net.id);
      assert.equal(topoAfter.members.find((m) => m.nodeId === b.nodeId).pluginVersion, null);

      wsA.close();
      wsC.close();
    } finally {
      await gw.close();
    }
  });

  test('Task 4: 自适应控制帧桶按配额 12% 扩容（上限 512 KiB/s），低配额仍守 64 KiB/s', async () => {
    const clock = { now: Date.now() };
    // High-rate owner: 4096 KB/s -> 4096 * 1024 * 0.12 = 503,317 B/s (> 64 KiB/s)
    const gwHigh = await startGateway({ now: () => clock.now, relayRateKbps: 4096 });
    try {
      const { a, b, wsA, wsB } = await setupPair(gwHigh);
      // Send 600 x 256B SACK frames = 153,600 B (> 64 KiB/s, < 503,317 B/s)
      for (let i = 0; i < 600; i += 1) {
        wsA.send(frame({ src: a.nodeId, dst: b.nodeId, type: 4, totalBytes: 256 }));
      }
      for (let i = 0; i < 600; i += 1) {
        await wsBinary(wsB);
      }
    } finally {
      await gwHigh.close();
    }

    // Low-rate owner: 64 KB/s -> floor stays 64 KiB/s -> drops after 64 KiB burst
    const gwLow = await startGateway({ now: () => clock.now, relayRateKbps: 64 });
    try {
      const { a, b, wsA, wsB } = await setupPair(gwLow);
      for (let i = 0; i < 300; i += 1) { // 300 * 256B = 75 KiB > 64 KiB
        wsA.send(frame({ src: a.nodeId, dst: b.nodeId, type: 4, totalBytes: 256 }));
      }
      for (let i = 0; i < 256; i += 1) {
        await wsBinary(wsB);
      }
      await wsSilence(wsB, 80);
    } finally {
      await gwLow.close();
    }
  });

  test('不兼容的 wireCompatLevel 或 minRequiredWireCompatLevel 拒绝入网并返回 version-incompatible:*', async () => {
    const gw = await startGateway({
      gatewayVersion: '0.2.0',
      wireCompatRange: { level: 2, minClientLevel: 2, maxClientLevel: 2 },
    });
    try {
      const net = await createNetwork(gw, { mode: 'key' });
      const a = identity();
      const b = identity();

      // Client wireCompatLevel=1 < minClientLevel=2 -> plugin-too-old
      const wsA = await wsOpen(gw.base);
      await authNode(wsA, a, { networkId: net.id, joinKey: net.joinKey, wireCompatLevel: 1 });
      const deniedA = await wsJson(wsA);
      assert.equal(deniedA.type, 'denied');
      assert.equal(deniedA.reason, 'version-incompatible:plugin-too-old');
      assert.equal(deniedA.gatewayVersion, '0.2.0');
      await wsClosed(wsA);

      // Client minRequiredWireCompatLevel=3 > hub level=2 -> gateway-too-old
      const wsB = await wsOpen(gw.base);
      await authNode(wsB, b, { networkId: net.id, joinKey: net.joinKey, wireCompatLevel: 2, minRequiredWireCompatLevel: 3 });
      const deniedB = await wsJson(wsB);
      assert.equal(deniedB.type, 'denied');
      assert.equal(deniedB.reason, 'version-incompatible:gateway-too-old');
      await wsClosed(wsB);
    } finally {
      await gw.close();
    }
  });

  test('Slice 2: forceRelay=true suppresses STUN/endpoints/punch-coordinate and live toggle broadcasts network-updated & re-emits punch-coordinate on false', async () => {
    const gw = await startGateway({
      stunPorts: () => ({ primaryPort: 19394, altPort: 19395 }),
    });
    try {
      const net = await createNetwork(gw, { mode: 'key' });
      const a = identity();
      const b = identity();

      // Enable forceRelay before peers authenticate
      const enableRes = await fetch(`${gw.base}/api/v1/admin/settings`, {
        method: 'PATCH',
        headers: { 'content-type': 'application/json', cookie: gw.adminCookie },
        body: JSON.stringify({ forceRelay: true }),
      });
      assert.equal(enableRes.status, 200);

      const wsA = await wsOpen(gw.base);
      await authNode(wsA, a, {
        networkId: net.id,
        joinKey: net.joinKey,
        name: 'alpha',
        lanEndpoints: ['192.168.1.10:40001'],
      });
      const welcomeA = await wsJson(wsA);
      assert.equal(welcomeA.status, 'authorized');
      assert.equal(welcomeA.forceRelay, true);
      assert.equal('stun' in welcomeA, false, 'welcome must omit stun while forceRelay=true');
      assert.equal(gw.hub.admitStunProbe(net.id, a.nodeId, a.publicKeyHex), null, 'admitStunProbe returns null while forceRelay=true');

      const wsB = await wsOpen(gw.base);
      await authNode(wsB, b, {
        networkId: net.id,
        joinKey: net.joinKey,
        name: 'beta',
        lanEndpoints: ['192.168.1.20:40002'],
      });
      const welcomeB = await wsJson(wsB);
      assert.equal(welcomeB.status, 'authorized');
      assert.equal(welcomeB.forceRelay, true);
      assert.equal('stun' in welcomeB, false);
      assert.deepEqual(welcomeB.peers[0].lanEndpoints, []);
      assert.equal(welcomeB.peers[0].reflexiveEndpoint, null);

      const joinedA = await wsJson(wsA);
      assert.equal(joinedA.type, 'peer-joined');
      assert.deepEqual(joinedA.lanEndpoints, []);
      assert.equal(joinedA.reflexiveEndpoint, null);

      // No punch-coordinate emitted while forceRelay=true
      await wsSilence(wsA, 80);
      await wsSilence(wsB, 80);

      // applyNatObservation must early-return while forceRelay=true
      gw.hub.applyNatObservation({
        networkId: net.id,
        nodeId: a.nodeId,
        natType: 'cone',
        reflexiveIp: '203.0.113.5',
        reflexivePort: 50001,
      });
      await wsSilence(wsB, 80);

      // Live toggle forceRelay -> false: broadcasts network-updated(forceRelay:false, stun) + re-emits punch-coordinate
      const disableRes = await fetch(`${gw.base}/api/v1/admin/settings`, {
        method: 'PATCH',
        headers: { 'content-type': 'application/json', cookie: gw.adminCookie },
        body: JSON.stringify({ forceRelay: false }),
      });
      assert.equal(disableRes.status, 200);

      const updA = await wsJson(wsA);
      const updB = await wsJson(wsB);
      assert.equal(updA.type, 'network-updated');
      assert.equal(updA.forceRelay, false);
      assert.deepEqual(updA.stun, { primaryPort: 19394, altPort: 19395 });
      assert.equal(updB.type, 'network-updated');
      assert.equal(updB.forceRelay, false);

      const punchA = await wsJson(wsA);
      const punchB = await wsJson(wsB);
      assert.equal(punchA.type, 'punch-coordinate');
      assert.equal(punchA.peerNodeId, b.nodeId);
      assert.deepEqual(punchA.lanEndpoints, ['192.168.1.20:40002']);
      assert.equal(punchB.type, 'punch-coordinate');
      assert.equal(punchB.peerNodeId, a.nodeId);
      assert.deepEqual(punchB.lanEndpoints, ['192.168.1.10:40001']);
      assert.ok(gw.hub.admitStunProbe(net.id, a.nodeId, a.publicKeyHex) !== null);

      // Live toggle false -> true: broadcasts network-updated(forceRelay:true) without stun
      const reEnableRes = await fetch(`${gw.base}/api/v1/admin/settings`, {
        method: 'PATCH',
        headers: { 'content-type': 'application/json', cookie: gw.adminCookie },
        body: JSON.stringify({ forceRelay: true }),
      });
      assert.equal(reEnableRes.status, 200);
      const upd2A = await wsJson(wsA);
      const upd2B = await wsJson(wsB);
      assert.equal(upd2A.type, 'network-updated');
      assert.equal(upd2A.forceRelay, true);
      assert.equal('stun' in upd2A, false);
      assert.equal(upd2B.type, 'network-updated');
      assert.equal(upd2B.forceRelay, true);

      wsA.close();
      wsB.close();
    } finally {
      await gw.close();
    }
  });
});

describe('Slice 2 PeerWsHub live advancedTuning & peerTuning broadcast', () => {
  test('welcome includes peerTuning, live PATCH broadcasts network-updated.peerTuning only on peerTuning change, and updates maxPreAuthPerIp & controlRateMaxKbps', async () => {
    const clock = { now: Date.now() };
    const gw = await startGateway({ now: () => clock.now, relayRateKbps: 4096 });
    try {
      const net = await createNetwork(gw, { mode: 'key' });
      const a = identity();
      const b = identity();

      const wsA = await wsOpen(gw.base);
      await authNode(wsA, a, { networkId: net.id, joinKey: net.joinKey, name: 'node-a' });
      const welcomeA = await wsJson(wsA);
      assert.equal(welcomeA.status, 'authorized');
      assert.deepEqual(welcomeA.peerTuning, DEFAULT_PEER_TUNING);

      const wsB = await wsOpen(gw.base);
      await authNode(wsB, b, { networkId: net.id, joinKey: net.joinKey, name: 'node-b' });
      const welcomeB = await wsJson(wsB);
      assert.deepEqual(welcomeB.peerTuning, DEFAULT_PEER_TUNING);
      const joinedA = await wsJson(wsA);
      assert.equal(joinedA.type, 'peer-joined');
      const initPunchA = await wsJson(wsA);
      assert.equal(initPunchA.type, 'punch-coordinate');
      const initPunchB = await wsJson(wsB);
      assert.equal(initPunchB.type, 'punch-coordinate');

      // 1. Gateway-only tuning update (maxPreAuthPerIp=4, controlRateMaxKbps=64): NO network-updated broadcast
      const gwOnlyRes = await fetch(`${gw.base}/api/v1/admin/settings`, {
        method: 'PATCH',
        headers: { 'content-type': 'application/json', cookie: gw.adminCookie },
        body: JSON.stringify({
          advancedTuning: {
            gateway: { maxPreAuthPerIp: 4, controlRateMaxKbps: 64 },
          },
        }),
      });
      assert.equal(gwOnlyRes.status, 200);
      await wsSilence(wsA, 60);
      await wsSilence(wsB, 60);

      // Verify maxPreAuthPerIp=4 is live: 4 idle pre-auth sockets accepted, 5th rejected with 1013
      const preAuthSockets = [];
      for (let i = 0; i < 4; i += 1) {
        const s = await wsOpen(gw.base);
        const challenge = await wsJson(s);
        assert.equal(challenge.type, 'challenge');
        preAuthSockets.push(s);
      }
      const fifth = new WebSocket(gw.base.replace('http://', 'ws://') + '/peer/v1/ws');
      const fifthClose = await new Promise((resolve) => {
        fifth.once('close', (code) => resolve(code));
      });
      assert.equal(fifthClose, 1013);
      for (const s of preAuthSockets) s.close();
      await Promise.all(preAuthSockets.map((s) => wsClosed(s)));

      // Verify controlRateMaxKbps=64 ceiling is live: 300 * 256B = 75 KiB -> 256 frames (64 KiB) pass, excess dropped
      for (let i = 0; i < 300; i += 1) {
        wsA.send(frame({ src: a.nodeId, dst: b.nodeId, type: 4, totalBytes: 256 }));
      }
      for (let i = 0; i < 256; i += 1) {
        await wsBinary(wsB);
      }
      await wsSilence(wsB, 60);

      // Raise controlRateMaxKbps to 512 and advance clock 1s -> larger burst passes
      clock.now += 1500;
      const raiseCtrl = await fetch(`${gw.base}/api/v1/admin/settings`, {
        method: 'PATCH',
        headers: { 'content-type': 'application/json', cookie: gw.adminCookie },
        body: JSON.stringify({
          advancedTuning: {
            gateway: { controlRateMaxKbps: 512 },
          },
        }),
      });
      assert.equal(raiseCtrl.status, 200);
      for (let i = 0; i < 400; i += 1) {
        wsA.send(frame({ src: a.nodeId, dst: b.nodeId, type: 4, totalBytes: 256 }));
      }
      for (let i = 0; i < 400; i += 1) {
        await wsBinary(wsB);
      }

      // 2. Peer tuning update broadcasts network-updated with peerTuning
      const peerPatchRes = await fetch(`${gw.base}/api/v1/admin/settings`, {
        method: 'PATCH',
        headers: { 'content-type': 'application/json', cookie: gw.adminCookie },
        body: JSON.stringify({
          advancedTuning: {
            peer: { sackCoalesceFrames: 1, directPromoteStreak: 4, directPromoteRatio: 0.8 },
          },
        }),
      });
      assert.equal(peerPatchRes.status, 200);
      const expectedPeerTuning = {
        ...DEFAULT_PEER_TUNING,
        sackCoalesceFrames: 1,
        directPromoteStreak: 4,
        directPromoteRatio: 0.8,
      };
      const updA = await wsJson(wsA);
      const updB = await wsJson(wsB);
      assert.equal(updA.type, 'network-updated');
      assert.deepEqual(updA.peerTuning, expectedPeerTuning);
      assert.equal(updB.type, 'network-updated');
      assert.deepEqual(updB.peerTuning, expectedPeerTuning);

      wsA.close();
      wsB.close();
    } finally {
      await gw.close();
    }
  });

  test('explicit PeerWsHub constructor overrides are preserved across startup DB load until live onAdvancedTuningChanged', async () => {
    const store = new SqliteStore();
    const masterKey = deriveMasterKeyFromSecret('override-test');
    const hub = new PeerWsHub({
      store,
      masterKey,
      rateTickMs: null,
      flushMs: null,
      pingIntervalMs: 50,
      pongTimeoutMs: 120,
      maxTargetBufferedBytes: 128,
      preAuthTimeoutMs: 80,
      maxPreAuthSockets: 32,
      maxPreAuthPerIp: 4,
    });
    try {
      // Wait past initial async store.getExtendedSettings() load
      await sleep(30);
      const net = await store.createUser({ email: 'ov@local', passwordHash: 'hash', role: 'admin' })
        .then((u) => store.createNetwork({ ownerId: u.id, name: 'ov', admissionMode: 'both', joinKeyEnc: 'enc', maxPeers: 4 }));
      assert.ok(net.id);
      // Constructor overrides must not be overwritten by DB defaults (which have wsPingIntervalMs=10000, maxPreAuthPerIp=16, etc.)
      assert.equal(hub.pingIntervalMs, 50);
      assert.equal(hub.pongTimeoutMs, 120);
      assert.equal(hub.maxTargetBufferedBytes, 128);
      assert.equal(hub.preAuthTimeoutMs, 80);
      assert.equal(hub.maxPreAuthSockets, 32);
      assert.equal(hub.maxPreAuthPerIp, 4);

      // Explicit live onAdvancedTuningChanged updates them unconditionally
      const next = {
        gateway: { ...DEFAULT_ADVANCED_TUNING.gateway, wsPingIntervalMs: 12000, wsPongTimeoutMs: 25000, maxPreAuthPerIp: 9, wsMaxTargetBufferedKib: 1024 },
        peer: { ...DEFAULT_PEER_TUNING },
      };
      await hub.hooks.onAdvancedTuningChanged?.(next);
      assert.equal(hub.pingIntervalMs, 12000);
      assert.equal(hub.pongTimeoutMs, 25000);
      assert.equal(hub.maxTargetBufferedBytes, 1024 * 1024);
      assert.equal(hub.maxPreAuthPerIp, 9);
    } finally {
      await hub.close();
      await store.close();
    }
  });

  test('PeerRateLimiter.snapshotAllNetworkRates matches liveRelayKbpsByNetwork across networks and window pruning', () => {
    let now = 10_000;
    const limiter = new PeerRateLimiter({ windowMs: 5000, now: () => now });
    assert.equal(limiter.snapshotAllNetworkRates().size, 0);

    assert.equal(limiter.tryRelay({ networkId: 'net-a', nodeId: 'n1', peerNodeId: 'n2' }, 2048, 1024), true);
    now += 1000;
    assert.equal(limiter.tryRelay({ networkId: 'net-a', nodeId: 'n2', peerNodeId: 'n1' }, 3072, 1024), true);
    assert.equal(limiter.tryRelay({ networkId: 'net-b', nodeId: 'n3', peerNodeId: 'n4' }, 5120, 1024), true);

    const snap1 = limiter.snapshotAllNetworkRates();
    assert.equal(snap1.size, 2);
    assert.equal(snap1.get('net-a'), limiter.liveRelayKbpsByNetwork('net-a'));
    assert.equal(snap1.get('net-b'), limiter.liveRelayKbpsByNetwork('net-b'));

    // Advance past the first event (at 10_000) so only the 11_000 events remain
    now = 15_000;
    const snap2 = limiter.snapshotAllNetworkRates();
    assert.equal(snap2.get('net-a'), limiter.liveRelayKbpsByNetwork('net-a'));
    assert.equal(snap2.get('net-b'), limiter.liveRelayKbpsByNetwork('net-b'));

    // Advance past all events
    now = 20_000;
    assert.equal(limiter.snapshotAllNetworkRates().size, 0);
  });

  test('PeerWsHub.snapshotRuntimeStats matches getOnlineCountByUser, getRelayKbpsByUser, and getTotalLiveRelayKbps', async () => {
    const store = new SqliteStore();
    const masterKey = deriveMasterKeyFromSecret('runtime-snapshot-test');
    let now = 50_000;
    const hub = new PeerWsHub({ store, masterKey, now: () => now, rateTickMs: null, flushMs: null });
    try {
      const stubWs = { terminate() {} };
      hub.conns.set('net-1', new Map([
        ['node-a', { ownerId: 'user-1', state: 'authorized', ws: stubWs }],
        ['node-b', { ownerId: 'user-1', state: 'authorized', ws: stubWs }],
      ]));
      hub.conns.set('net-2', new Map([
        ['node-c', { ownerId: 'user-1', state: 'authorized', ws: stubWs }],
      ]));
      hub.conns.set('net-3', new Map([
        ['node-d', { ownerId: 'user-2', state: 'authorized', ws: stubWs }],
      ]));

      hub.limiter.tryRelay({ networkId: 'net-1', nodeId: 'node-a', peerNodeId: 'node-b' }, 10_240, 10_000);
      hub.limiter.tryRelay({ networkId: 'net-2', nodeId: 'node-c', peerNodeId: 'node-x' }, 5_120, 10_000);
      hub.limiter.tryRelay({ networkId: 'net-3', nodeId: 'node-d', peerNodeId: 'node-y' }, 20_480, 10_000);
      // Traffic for a network with no active connections should not be attributed to any connected user or totalLiveRelayKbps
      hub.limiter.tryRelay({ networkId: 'net-offline', nodeId: 'node-z', peerNodeId: 'node-w' }, 4_096, 10_000);

      const snapshot = hub.snapshotRuntimeStats();
      assert.equal(snapshot.totalOnlineDevices, 4);
      assert.equal(snapshot.totalLiveRelayKbps, hub.getTotalLiveRelayKbps());
      for (const userId of ['user-1', 'user-2', 'user-3']) {
        assert.equal(snapshot.onlineByUser.get(userId) ?? 0, hub.getOnlineCountByUser(userId));
        assert.equal(snapshot.relayKbpsByUser.get(userId) ?? 0, hub.getRelayKbpsByUser(userId));
      }
      assert.equal(snapshot.onlineByUser.get('user-1'), 3);
      assert.equal(snapshot.onlineByUser.get('user-2'), 1);
      assert.ok(snapshot.totalLiveRelayKbps > 0);
    } finally {
      await hub.close();
      await store.close();
    }
  });

  test('PeerWsHub all rate entry points scan the limiter window once and never per network', async () => {
    const store = new SqliteStore();
    const masterKey = deriveMasterKeyFromSecret('single-pass-rate-test');
    const now = 60_000;
    const hub = new PeerWsHub({ store, masterKey, now: () => now, rateTickMs: null, flushMs: null });
    try {
      const stubWs = { terminate() {} };
      hub.conns.set('net-1', new Map([['node-a', { ownerId: 'user-1', state: 'authorized', ws: stubWs }]]));
      hub.conns.set('net-2', new Map([['node-b', { ownerId: 'user-1', state: 'authorized', ws: stubWs }]]));
      hub.conns.set('net-zero', new Map([['node-c', { ownerId: 'user-2', state: 'authorized', ws: stubWs }]]));
      hub.conns.set('net-3', new Map([['node-d', { ownerId: 'user-2', state: 'authorized', ws: stubWs }]]));
      hub.limiter.tryRelay({ networkId: 'net-1', nodeId: 'node-a', peerNodeId: 'node-x' }, 10_240, 100_000);
      hub.limiter.tryRelay({ networkId: 'net-2', nodeId: 'node-b', peerNodeId: 'node-y' }, 5_120, 100_000);
      hub.limiter.tryRelay({ networkId: 'net-3', nodeId: 'node-d', peerNodeId: 'node-z' }, 20_480, 100_000);
      hub.limiter.tryRelay({ networkId: 'net-offline', nodeId: 'node-off', peerNodeId: 'node-w' }, 4_096, 100_000);

      const unsubscribe = [
        hub.subscribe('net-1', () => {}),
        hub.subscribe('net-2', () => {}),
        hub.subscribe('net-zero', () => {}),
      ];
      const baseline = hub.limiter.snapshotAllNetworkRates();
      for (const id of ['net-1', 'net-2', 'net-zero']) {
        hub.lastPublishedKbps.set(id, baseline.get(id) ?? 0);
      }

      const origSnapshotAll = hub.limiter.snapshotAllNetworkRates.bind(hub.limiter);
      const origLiveByNetwork = hub.limiter.liveRelayKbpsByNetwork.bind(hub.limiter);
      let snapshotAllCalls = 0;
      let liveByNetworkCalls = 0;
      hub.limiter.snapshotAllNetworkRates = () => {
        snapshotAllCalls += 1;
        return origSnapshotAll();
      };
      hub.limiter.liveRelayKbpsByNetwork = (networkId) => {
        liveByNetworkCalls += 1;
        return origLiveByNetwork(networkId);
      };
      const resetCounters = () => {
        snapshotAllCalls = 0;
        liveByNetworkCalls = 0;
      };
      const assertSinglePass = (label) => {
        assert.equal(snapshotAllCalls, 1, `${label} must call snapshotAllNetworkRates once`);
        assert.equal(liveByNetworkCalls, 0, `${label} must not call liveRelayKbpsByNetwork per network`);
      };

      const expectedUser1 = (baseline.get('net-1') ?? 0) + (baseline.get('net-2') ?? 0);
      const expectedTotal = expectedUser1 + (baseline.get('net-3') ?? 0);

      resetCounters();
      assert.equal(hub.getRelayKbpsByUser('user-1'), expectedUser1);
      assertSinglePass('getRelayKbpsByUser');

      resetCounters();
      assert.equal(hub.getTotalLiveRelayKbps(), expectedTotal);
      assertSinglePass('getTotalLiveRelayKbps');

      resetCounters();
      const snapshot = hub.snapshotRuntimeStats();
      assert.equal(snapshot.totalLiveRelayKbps, expectedTotal);
      assert.equal(snapshot.relayKbpsByUser.get('user-1'), expectedUser1);
      assertSinglePass('snapshotRuntimeStats');

      resetCounters();
      hub.tickRates();
      assertSinglePass('tickRates');

      for (const unsub of unsubscribe) unsub();
    } finally {
      await hub.close();
      await store.close();
    }
  });
});

test('STUN portDelta propagates through welcome, peer-joined, punch-coordinate, and applyNatObservation updates', async (t) => {
  const cleanup = createCleanupStack(t);
  const gw = await startGateway();
  cleanup.add(() => gw.close());
  const { net, a, b, wsA, wsB } = await setupPair(gw);

  // Initial observation with reflexiveEndpoint + unknown natType
  gw.hub.applyNatObservation({
    networkId: net.id,
    nodeId: a.nodeId,
    natType: 'unknown',
    reflexiveIp: '198.51.100.10',
    reflexivePort: 40000,
    serverPortRole: 'primary',
  });
  const firstPunch = await wsJson(wsB);
  assert.equal(firstPunch.type, 'punch-coordinate');
  assert.equal(firstPunch.peerNodeId, a.nodeId);
  assert.equal(firstPunch.reflexiveEndpoint, '198.51.100.10:40000');
  assert.equal(firstPunch.natType, 'unknown');
  assert.equal(firstPunch.portDelta, undefined);
  const firstPunchAtA = await wsJson(wsA);
  assert.equal(firstPunchAtA.type, 'punch-coordinate');
  assert.equal(firstPunchAtA.peerNodeId, b.nodeId);
  assert.equal(firstPunchAtA.startAfterMs, firstPunch.startAfterMs);

  // Same reflexiveEndpoint, natType transitions to symmetric with portDelta=+2 -> triggers follow-up punch-coordinate
  gw.hub.applyNatObservation({
    networkId: net.id,
    nodeId: a.nodeId,
    natType: 'symmetric',
    reflexiveIp: '198.51.100.10',
    reflexivePort: 40000,
    serverPortRole: 'alt',
    portDelta: 2,
  });
  const secondPunch = await wsJson(wsB);
  assert.equal(secondPunch.type, 'punch-coordinate');
  assert.equal(secondPunch.peerNodeId, a.nodeId);
  assert.equal(secondPunch.reflexiveEndpoint, '198.51.100.10:40000');
  assert.equal(secondPunch.natType, 'symmetric');
  assert.equal(secondPunch.portDelta, 2);
  const secondPunchAtA = await wsJson(wsA);
  assert.equal(secondPunchAtA.type, 'punch-coordinate');
  assert.equal(secondPunchAtA.peerNodeId, b.nodeId);
  assert.equal(secondPunchAtA.startAfterMs, secondPunch.startAfterMs);

  // Same reflexiveEndpoint and natType, portDelta changes to +4 -> triggers follow-up punch-coordinate
  gw.hub.applyNatObservation({
    networkId: net.id,
    nodeId: a.nodeId,
    natType: 'symmetric',
    reflexiveIp: '198.51.100.10',
    reflexivePort: 40000,
    serverPortRole: 'alt',
    portDelta: 4,
  });
  const thirdPunch = await wsJson(wsB);
  assert.equal(thirdPunch.type, 'punch-coordinate');
  assert.equal(thirdPunch.natType, 'symmetric');
  assert.equal(thirdPunch.portDelta, 4);
  const thirdPunchAtA = await wsJson(wsA);
  assert.equal(thirdPunchAtA.type, 'punch-coordinate');
  assert.equal(thirdPunchAtA.peerNodeId, b.nodeId);
  assert.equal(thirdPunchAtA.startAfterMs, thirdPunch.startAfterMs);

  // Identical repeat observation -> no redundant broadcast
  gw.hub.applyNatObservation({
    networkId: net.id,
    nodeId: a.nodeId,
    natType: 'symmetric',
    reflexiveIp: '198.51.100.10',
    reflexivePort: 40000,
    serverPortRole: 'alt',
    portDelta: 4,
  });
  await Promise.all([wsPongBarrier(wsB), wsPongBarrier(wsA)]);
  assert.equal(wsB.__textQueue.length + wsB.__binaryQueue.length, 0);
  assert.equal(wsA.__textQueue.length + wsA.__binaryQueue.length, 0);

  // Third peer C joins -> welcome.peers and initial punch-coordinate carry A's natType and portDelta
  const c = identity();
  const wsC = await wsOpen(gw.base);
  cleanup.add(() => wsC.close());
  await authNode(wsC, c, { networkId: net.id, joinKey: net.joinKey, name: 'charlie' });
  const welcomeC = await wsJson(wsC);
  assert.equal(welcomeC.status, 'authorized');
  const peerAInWelcome = welcomeC.peers.find((p) => p.nodeId === a.nodeId);
  assert.equal(peerAInWelcome?.natType, 'symmetric');
  assert.equal(peerAInWelcome?.portDelta, 4);

  const punchesAtC = [await wsJson(wsC), await wsJson(wsC)];
  const punchAForC = punchesAtC.find((m) => m.type === 'punch-coordinate' && m.peerNodeId === a.nodeId);
  assert.equal(punchAForC?.natType, 'symmetric');
  assert.equal(punchAForC?.portDelta, 4);

  // Drain peer-joined + punch-coordinate on wsA and wsB from C joining
  assert.equal((await wsJson(wsA)).type, 'peer-joined');
  assert.equal((await wsJson(wsA)).type, 'punch-coordinate');
  assert.equal((await wsJson(wsB)).type, 'peer-joined');
  assert.equal((await wsJson(wsB)).type, 'punch-coordinate');

  // Clean up peer A disconnect events
  wsA.close();
  await wsClosed(wsA);
  assert.equal((await wsJson(wsB)).type, 'peer-left');
  assert.equal((await wsJson(wsC)).type, 'peer-left');
});

test('applyNatObservation enforces ±65534 portDelta bounds and sends symmetric punch-coordinate portDelta to both peers', async (t) => {
  const cleanup = createCleanupStack(t);
  const gw = await startGateway();
  cleanup.add(() => gw.close());
  const { net, a, b, wsA, wsB } = await setupPair(gw);

  gw.hub.applyNatObservation({
    networkId: net.id,
    nodeId: b.nodeId,
    natType: 'symmetric',
    reflexiveIp: '198.51.100.20',
    reflexivePort: 41000,
    serverPortRole: 'alt',
    portDelta: -3,
  });
  const bForA = await wsJson(wsA);
  const aForB = await wsJson(wsB);
  assert.equal(bForA.type, 'punch-coordinate');
  assert.equal(bForA.peerNodeId, b.nodeId);
  assert.equal(bForA.natType, 'symmetric');
  assert.equal(bForA.portDelta, -3);
  assert.equal(aForB.type, 'punch-coordinate');
  assert.equal(aForB.peerNodeId, a.nodeId);
  assert.equal(aForB.portDelta, undefined);

  // When A later reports a symmetric stride, BOTH peers receive each other's portDelta
  gw.hub.applyNatObservation({
    networkId: net.id,
    nodeId: a.nodeId,
    natType: 'symmetric',
    reflexiveIp: '198.51.100.10',
    reflexivePort: 40000,
    serverPortRole: 'alt',
    portDelta: 65_534,
  });
  const aForB2 = await wsJson(wsB);
  const bForA2 = await wsJson(wsA);
  assert.equal(aForB2.type, 'punch-coordinate');
  assert.equal(aForB2.peerNodeId, a.nodeId);
  assert.equal(aForB2.natType, 'symmetric');
  assert.equal(aForB2.portDelta, 65_534);
  assert.equal(bForA2.type, 'punch-coordinate');
  assert.equal(bForA2.peerNodeId, b.nodeId);
  assert.equal(bForA2.natType, 'symmetric');
  assert.equal(bForA2.portDelta, -3);

  // Out-of-range or non-integer portDelta values are dropped, but a symmetric
  // peer still sends an explicit null so the client never misreads the reply as
  // a legacy gateway that omitted the field.
  let port = 40001;
  for (const invalidDelta of [0, 65_535, -65_535, 1.5, Number.NaN, Number.POSITIVE_INFINITY, '3']) {
    gw.hub.applyNatObservation({
      networkId: net.id,
      nodeId: a.nodeId,
      natType: 'symmetric',
      reflexiveIp: '198.51.100.10',
      reflexivePort: port++,
      serverPortRole: 'alt',
      portDelta: invalidDelta,
    });
    const punchAtB = await wsJson(wsB);
    const punchAtA = await wsJson(wsA);
    assert.equal(punchAtB.type, 'punch-coordinate');
    assert.equal(punchAtB.peerNodeId, a.nodeId);
    assert.equal('portDelta' in punchAtB, true, `invalid portDelta ${String(invalidDelta)} must serialize as explicit null`);
    assert.equal(punchAtB.portDelta, null, `invalid portDelta ${String(invalidDelta)} must be dropped to null`);
    assert.equal(punchAtA.type, 'punch-coordinate');
    assert.equal(punchAtA.peerNodeId, b.nodeId);
    assert.equal(punchAtA.portDelta, -3);
  }

  // Lower valid boundary (-65534) is preserved
  gw.hub.applyNatObservation({
    networkId: net.id,
    nodeId: a.nodeId,
    natType: 'symmetric',
    reflexiveIp: '198.51.100.10',
    reflexivePort: port++,
    serverPortRole: 'alt',
    portDelta: -65_534,
  });
  const lowerAtB = await wsJson(wsB);
  assert.equal(lowerAtB.type, 'punch-coordinate');
  assert.equal(lowerAtB.peerNodeId, a.nodeId);
  assert.equal(lowerAtB.portDelta, -65_534);
  assert.equal((await wsJson(wsA)).type, 'punch-coordinate');

  // Non-symmetric observations strip a stray stride and omit the field entirely.
  gw.hub.applyNatObservation({
    networkId: net.id,
    nodeId: a.nodeId,
    natType: 'cone',
    reflexiveIp: '198.51.100.10',
    reflexivePort: port++,
    serverPortRole: 'primary',
    portDelta: 5,
  });
  const coneAtB = await wsJson(wsB);
  assert.equal(coneAtB.natType, 'cone');
  assert.equal('portDelta' in coneAtB, false, 'non-symmetric natType must omit portDelta');
  assert.equal((await wsJson(wsA)).type, 'punch-coordinate');

  // A symmetric peer with no usable stride still serializes an explicit null.
  gw.hub.applyNatObservation({
    networkId: net.id,
    nodeId: a.nodeId,
    natType: 'symmetric',
    reflexiveIp: '198.51.100.10',
    reflexivePort: port++,
    serverPortRole: 'alt',
  });
  const nullAtB = await wsJson(wsB);
  assert.equal(nullAtB.natType, 'symmetric');
  assert.equal('portDelta' in nullAtB, true);
  assert.equal(nullAtB.portDelta, null);
  assert.equal((await wsJson(wsA)).type, 'punch-coordinate');

  // The same explicit null is visible in welcome.peers for the next joiner.
  const c = identity();
  const wsC = await wsOpen(gw.base);
  cleanup.add(() => wsC.close());
  await authNode(wsC, c, { networkId: net.id, joinKey: net.joinKey, name: 'charlie' });
  const welcomeC = await wsJson(wsC);
  assert.equal(welcomeC.status, 'authorized');
  const peerAInWelcome = welcomeC.peers.find((peer) => peer.nodeId === a.nodeId);
  assert.equal(peerAInWelcome?.natType, 'symmetric');
  assert.equal(peerAInWelcome?.portDelta, null);
  assert.equal((await wsJson(wsA)).type, 'peer-joined');
  assert.equal((await wsJson(wsA)).type, 'punch-coordinate');
  assert.equal((await wsJson(wsB)).type, 'peer-joined');
  assert.equal((await wsJson(wsB)).type, 'punch-coordinate');
});

test('peer-joined carries natType and portDelta for a promoted pending peer with a hanging STUN observation', async (t) => {
  const cleanup = createCleanupStack(t);
  const gw = await startGateway();
  cleanup.add(() => gw.close());
  const net = await createNetwork(gw, { mode: 'manual', maxPeers: 4 });
  const a = identity();
  const wsA = await wsOpen(gw.base);
  cleanup.add(() => wsA.close());
  await authNode(wsA, a, { networkId: net.id, omitProof: true, name: 'alpha' });
  assert.equal((await wsJson(wsA)).status, 'pending');
  const approveA = await api(gw.base, 'POST', `/api/v1/networks/${net.id}/members/${a.nodeId}/approve`, { cookie: gw.tenantCookie });
  assert.equal(approveA.status, 200);
  assert.equal((await wsJson(wsA)).status, 'authorized');

  const b = identity();
  const wsB = await wsOpen(gw.base);
  cleanup.add(() => wsB.close());
  await authNode(wsB, b, { networkId: net.id, omitProof: true, name: 'bravo' });
  assert.equal((await wsJson(wsB)).status, 'pending');

  gw.hub.applyNatObservation({
    networkId: net.id,
    nodeId: b.nodeId,
    natType: 'symmetric',
    reflexiveIp: '203.0.113.30',
    reflexivePort: 43000,
    serverPortRole: 'alt',
    portDelta: 5,
  });
  await Promise.all([wsPongBarrier(wsA), wsPongBarrier(wsB)]);
  assert.equal(wsA.__textQueue.length + wsA.__binaryQueue.length, 0);

  const approveB = await api(gw.base, 'POST', `/api/v1/networks/${net.id}/members/${b.nodeId}/approve`, { cookie: gw.tenantCookie });
  assert.equal(approveB.status, 200);
  const welcomeB = await wsJson(wsB);
  assert.equal(welcomeB.status, 'authorized');
  assert.deepEqual(welcomeB.peers.map((p) => p.nodeId), [a.nodeId]);
  const joinedAtA = await wsJson(wsA);
  assert.equal(joinedAtA.type, 'peer-joined');
  assert.equal(joinedAtA.nodeId, b.nodeId);
  assert.equal(joinedAtA.natType, 'symmetric');
  assert.equal(joinedAtA.portDelta, 5);
  const punchAtA = await wsJson(wsA);
  assert.equal(punchAtA.type, 'punch-coordinate');
  assert.equal(punchAtA.peerNodeId, b.nodeId);
  assert.equal(punchAtA.natType, 'symmetric');
  assert.equal(punchAtA.portDelta, 5);
  const punchAtB = await wsJson(wsB);
  assert.equal(punchAtB.type, 'punch-coordinate');
  assert.equal(punchAtB.peerNodeId, a.nodeId);
  assert.equal(punchAtB.portDelta, undefined);

  // A symmetric peer whose stride is unavailable serializes explicit null on
  // peer-joined and on both directions of the follow-up punch-coordinate.
  const c = identity();
  const wsC = await wsOpen(gw.base);
  t.after(() => wsC.close());
  await authNode(wsC, c, { networkId: net.id, omitProof: true, name: 'charlie' });
  assert.equal((await wsJson(wsC)).status, 'pending');
  gw.hub.applyNatObservation({
    networkId: net.id,
    nodeId: c.nodeId,
    natType: 'symmetric',
    reflexiveIp: '203.0.113.31',
    reflexivePort: 44000,
    serverPortRole: 'alt',
  });
  await Promise.all([wsPongBarrier(wsA), wsPongBarrier(wsB), wsPongBarrier(wsC)]);
  const approveC = await api(gw.base, 'POST', `/api/v1/networks/${net.id}/members/${c.nodeId}/approve`, { cookie: gw.tenantCookie });
  assert.equal(approveC.status, 200);
  const welcomeC = await wsJson(wsC);
  assert.equal(welcomeC.status, 'authorized');
  assert.equal(welcomeC.peers.find((peer) => peer.nodeId === b.nodeId)?.portDelta, 5);
  const joinedCAtA = await wsJson(wsA);
  assert.equal(joinedCAtA.type, 'peer-joined');
  assert.equal(joinedCAtA.nodeId, c.nodeId);
  assert.equal(joinedCAtA.natType, 'symmetric');
  assert.equal(joinedCAtA.portDelta, null);
  const punchCAtA = await wsJson(wsA);
  assert.equal(punchCAtA.type, 'punch-coordinate');
  assert.equal(punchCAtA.peerNodeId, c.nodeId);
  assert.equal(punchCAtA.portDelta, null);
  const joinedCAtB = await wsJson(wsB);
  assert.equal(joinedCAtB.type, 'peer-joined');
  assert.equal(joinedCAtB.nodeId, c.nodeId);
  assert.equal(joinedCAtB.portDelta, null);
  const punchCAtB = await wsJson(wsB);
  assert.equal(punchCAtB.type, 'punch-coordinate');
  assert.equal(punchCAtB.peerNodeId, c.nodeId);
  assert.equal(punchCAtB.portDelta, null);
});

test('forceRelay=false restoration re-emits symmetric portDelta as number or explicit null', async (t) => {
  const gw = await startGateway();
  t.after(() => gw.close());
  const { net, a, b, wsA, wsB } = await setupPair(gw);

  gw.hub.applyNatObservation({
    networkId: net.id,
    nodeId: a.nodeId,
    natType: 'symmetric',
    reflexiveIp: '198.51.100.10',
    reflexivePort: 40000,
    serverPortRole: 'alt',
    portDelta: 2,
  });
  await wsJson(wsA);
  await wsJson(wsB);
  gw.hub.applyNatObservation({
    networkId: net.id,
    nodeId: b.nodeId,
    natType: 'symmetric',
    reflexiveIp: '198.51.100.20',
    reflexivePort: 41000,
    serverPortRole: 'alt',
  });
  await wsJson(wsA);
  await wsJson(wsB);

  const setForceRelay = async (forceRelay) => {
    const res = await fetch(`${gw.base}/api/v1/admin/settings`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json', cookie: gw.adminCookie },
      body: JSON.stringify({ forceRelay }),
    });
    assert.equal(res.status, 200);
  };

  await setForceRelay(true);
  assert.equal((await wsJson(wsA)).type, 'network-updated');
  assert.equal((await wsJson(wsB)).type, 'network-updated');

  await setForceRelay(false);
  assert.equal((await wsJson(wsA)).type, 'network-updated');
  assert.equal((await wsJson(wsB)).type, 'network-updated');
  const restoredAtA = await wsJson(wsA);
  const restoredAtB = await wsJson(wsB);
  assert.equal(restoredAtA.type, 'punch-coordinate');
  assert.equal(restoredAtA.peerNodeId, b.nodeId);
  assert.equal(restoredAtA.natType, 'symmetric');
  assert.equal(restoredAtA.portDelta, null);
  assert.equal(restoredAtB.type, 'punch-coordinate');
  assert.equal(restoredAtB.peerNodeId, a.nodeId);
  assert.equal(restoredAtB.natType, 'symmetric');
  assert.equal(restoredAtB.portDelta, 2);
});

test('stripped announcements (reconnect-grace welcome and forceRelay welcome/peer-joined) emit explicit portDelta: null for symmetric peers', async (t) => {
  const cleanup = createCleanupStack(t);
  const gw = await startGateway();
  cleanup.add(() => gw.close());
  const net = await createNetwork(gw, { mode: 'key', maxPeers: 6 });

  const a = identity();
  const b = identity();
  const wsA = await wsOpen(gw.base);
  cleanup.add(() => wsA.close());
  await authNode(wsA, a, { networkId: net.id, joinKey: net.joinKey, name: 'alpha', runtimeId: 'aa'.repeat(16) });
  const welcomeA = await wsJson(wsA);
  assert.equal(welcomeA.status, 'authorized');
  assert.ok(welcomeA.continuityId);

  gw.hub.applyNatObservation({
    networkId: net.id,
    nodeId: a.nodeId,
    natType: 'symmetric',
    reflexiveIp: '198.51.100.10',
    reflexivePort: 40000,
    serverPortRole: 'alt',
    portDelta: 3,
  });

  // Unclean close puts A into reconnect-grace (forceRelay=false)
  wsA.terminate();
  await wsClosed(wsA);

  // Peer B joins with runtimeId while A is in reconnect grace -> A is stripped in welcome.peers
  const wsB = await wsOpen(gw.base);
  cleanup.add(() => wsB.close());
  await authNode(wsB, b, { networkId: net.id, joinKey: net.joinKey, name: 'bravo', runtimeId: 'bb'.repeat(16) });
  const welcomeB = await wsJson(wsB);
  assert.equal(welcomeB.status, 'authorized');
  assert.equal(welcomeB.forceRelay, false);
  const peerAInGraceWelcome = welcomeB.peers.find((p) => p.nodeId === a.nodeId);
  assert.ok(peerAInGraceWelcome, 'reconnecting peer A appears in welcome.peers');
  assert.equal(peerAInGraceWelcome.natType, 'symmetric');
  assert.equal(peerAInGraceWelcome.reflexiveEndpoint, null);
  assert.equal('portDelta' in peerAInGraceWelcome, true);
  assert.equal(peerAInGraceWelcome.portDelta, null);

  // Reconnect A, classify B as symmetric with stride -4, then enable forceRelay and verify welcome + peer-joined
  const wsA2 = await wsOpen(gw.base);
  cleanup.add(() => wsA2.close());
  await authNode(wsA2, a, { networkId: net.id, joinKey: net.joinKey, name: 'alpha', reconnect: true, runtimeId: 'aa'.repeat(16) });
  assert.equal((await wsJson(wsA2)).status, 'authorized');
  assert.equal((await wsJson(wsA2)).type, 'punch-coordinate');
  assert.equal((await wsJson(wsB)).type, 'peer-joined');
  assert.equal((await wsJson(wsB)).type, 'punch-coordinate');

  gw.hub.applyNatObservation({
    networkId: net.id,
    nodeId: b.nodeId,
    natType: 'symmetric',
    reflexiveIp: '198.51.100.20',
    reflexivePort: 41000,
    serverPortRole: 'alt',
    portDelta: -4,
  });
  await wsJson(wsA2);
  await wsJson(wsB);

  const enableRes = await fetch(`${gw.base}/api/v1/admin/settings`, {
    method: 'PATCH',
    headers: { 'content-type': 'application/json', cookie: gw.adminCookie },
    body: JSON.stringify({ forceRelay: true }),
  });
  assert.equal(enableRes.status, 200);
  assert.equal((await wsJson(wsA2)).type, 'network-updated');
  assert.equal((await wsJson(wsB)).type, 'network-updated');

  // Pending peer C joins under forceRelay after hanging STUN observation -> welcome.peers has B with portDelta: null,
  // and peer-joined for a symmetric peer under forceRelay carries explicit portDelta: null
  const c = identity();
  const wsC = await wsOpen(gw.base);
  cleanup.add(() => wsC.close());
  await authNode(wsC, c, { networkId: net.id, joinKey: net.joinKey, name: 'charlie' });
  const welcomeC = await wsJson(wsC);
  assert.equal(welcomeC.status, 'authorized');
  assert.equal(welcomeC.forceRelay, true);
  const peerBInForcedWelcome = welcomeC.peers.find((p) => p.nodeId === b.nodeId);
  assert.equal(peerBInForcedWelcome.natType, 'symmetric');
  assert.equal(peerBInForcedWelcome.reflexiveEndpoint, null);
  assert.equal('portDelta' in peerBInForcedWelcome, true);
  assert.equal(peerBInForcedWelcome.portDelta, null);

  // Verify forced-relay peer-joined when a promoted symmetric hanging peer joins under forceRelay
  const disableRes = await fetch(`${gw.base}/api/v1/admin/settings`, {
    method: 'PATCH',
    headers: { 'content-type': 'application/json', cookie: gw.adminCookie },
    body: JSON.stringify({ forceRelay: false }),
  });
  assert.equal(disableRes.status, 200);
  const netManual = await createNetwork(gw, { mode: 'manual', maxPeers: 4 });
  const d = identity();
  const e = identity();
  const wsD = await wsOpen(gw.base);
  cleanup.add(() => wsD.close());
  await authNode(wsD, d, { networkId: netManual.id, omitProof: true, name: 'delta' });
  assert.equal((await wsJson(wsD)).status, 'pending');
  assert.equal((await api(gw.base, 'POST', `/api/v1/networks/${netManual.id}/members/${d.nodeId}/approve`, { cookie: gw.tenantCookie })).status, 200);
  assert.equal((await wsJson(wsD)).status, 'authorized');

  const wsE = await wsOpen(gw.base);
  cleanup.add(() => wsE.close());
  await authNode(wsE, e, { networkId: netManual.id, omitProof: true, name: 'echo' });
  assert.equal((await wsJson(wsE)).status, 'pending');
  gw.hub.applyNatObservation({
    networkId: netManual.id,
    nodeId: e.nodeId,
    natType: 'symmetric',
    reflexiveIp: '198.51.100.50',
    reflexivePort: 45000,
    serverPortRole: 'alt',
    portDelta: 6,
  });

  const reEnableRes = await fetch(`${gw.base}/api/v1/admin/settings`, {
    method: 'PATCH',
    headers: { 'content-type': 'application/json', cookie: gw.adminCookie },
    body: JSON.stringify({ forceRelay: true }),
  });
  assert.equal(reEnableRes.status, 200);
  assert.equal((await wsJson(wsD)).type, 'network-updated');

  assert.equal((await api(gw.base, 'POST', `/api/v1/networks/${netManual.id}/members/${e.nodeId}/approve`, { cookie: gw.tenantCookie })).status, 200);
  assert.equal((await wsJson(wsE)).status, 'authorized');
  const joinedEAtD = await wsJson(wsD);
  assert.equal(joinedEAtD.type, 'peer-joined');
  assert.equal(joinedEAtD.nodeId, e.nodeId);
  assert.equal(joinedEAtD.natType, 'symmetric');
  assert.equal(joinedEAtD.reflexiveEndpoint, null);
  assert.equal('portDelta' in joinedEAtD, true);
  assert.equal(joinedEAtD.portDelta, null);
});

test('same-endpoint unpaired unknown STUN refresh or out-of-order report preserves classification and avoids punch-coordinate rebroadcast', async (t) => {
  const cleanup = createCleanupStack(t);
  const gw = await startGateway();
  cleanup.add(() => gw.close());
  const { net, a, b, wsA, wsB } = await setupPair(gw);

  // Initial paired classification: symmetric +3
  gw.hub.applyNatObservation({
    networkId: net.id,
    nodeId: a.nodeId,
    natType: 'symmetric',
    reflexiveIp: '198.51.100.10',
    reflexivePort: 40000,
    serverPortRole: 'alt',
    portDelta: 3,
  });
  const initialAtB = await wsJson(wsB);
  assert.equal(initialAtB.type, 'punch-coordinate');
  assert.equal(initialAtB.natType, 'symmetric');
  assert.equal(initialAtB.portDelta, 3);
  assert.equal((await wsJson(wsA)).type, 'punch-coordinate');

  // Routine 15s refresh (after 10s pairing window) or out-of-order primary unknown on SAME endpoint
  gw.hub.applyNatObservation({
    networkId: net.id,
    nodeId: a.nodeId,
    natType: 'unknown',
    reflexiveIp: '198.51.100.10',
    reflexivePort: 40000,
    serverPortRole: 'primary',
  });
  // Followed by paired alt observation with the SAME symmetric +3 stride
  gw.hub.applyNatObservation({
    networkId: net.id,
    nodeId: a.nodeId,
    natType: 'symmetric',
    reflexiveIp: '198.51.100.10',
    reflexivePort: 40000,
    serverPortRole: 'alt',
    portDelta: 3,
  });
  await Promise.all([wsPongBarrier(wsA), wsPongBarrier(wsB)]);
  assert.equal(wsB.__textQueue.length + wsB.__binaryQueue.length, 0, 'routine refresh with unchanged endpoint/stride must not rebroadcast');
  assert.equal(wsA.__textQueue.length + wsA.__binaryQueue.length, 0);

  // Verify stored classification was NOT downgraded by the unpaired unknown report
  const c = identity();
  const wsC = await wsOpen(gw.base);
  cleanup.add(() => wsC.close());
  await authNode(wsC, c, { networkId: net.id, joinKey: net.joinKey, name: 'charlie' });
  const welcomeC = await wsJson(wsC);
  const peerA = welcomeC.peers.find((p) => p.nodeId === a.nodeId);
  assert.equal(peerA.natType, 'symmetric');
  assert.equal(peerA.portDelta, 3);
  // Drain C join notifications on A and B
  assert.equal((await wsJson(wsA)).type, 'peer-joined');
  assert.equal((await wsJson(wsA)).type, 'punch-coordinate');
  assert.equal((await wsJson(wsB)).type, 'peer-joined');
  assert.equal((await wsJson(wsB)).type, 'punch-coordinate');

  // Same-endpoint refresh where stride ACTUALLY changes (+3 -> +5) still broadcasts once
  gw.hub.applyNatObservation({
    networkId: net.id,
    nodeId: a.nodeId,
    natType: 'unknown',
    reflexiveIp: '198.51.100.10',
    reflexivePort: 40000,
    serverPortRole: 'primary',
  });
  gw.hub.applyNatObservation({
    networkId: net.id,
    nodeId: a.nodeId,
    natType: 'symmetric',
    reflexiveIp: '198.51.100.10',
    reflexivePort: 40000,
    serverPortRole: 'alt',
    portDelta: 5,
  });
  const changedAtB = await wsJson(wsB);
  assert.equal(changedAtB.type, 'punch-coordinate');
  assert.equal(changedAtB.peerNodeId, a.nodeId);
  assert.equal(changedAtB.natType, 'symmetric');
  assert.equal(changedAtB.portDelta, 5);
});

describe('lan-endpoints-update 控制消息', () => {
  test('原地更新 conn.lanEndpoints 并向同网在线同伴推送 punch-coordinate（connSeq 不变，无 peer-left/peer-joined）', async (t) => {
    const cleanup = createCleanupStack(t);
    const gw = await startGateway({ lanEndpointsUpdateThrottleMs: 0 });
    cleanup.add(() => gw.close());
    const net = await createNetwork(gw, { mode: 'key' });
    const a = identity();
    const b = identity();
    const wsA = await wsOpen(gw.base);
    const wsB = await wsOpen(gw.base);
    cleanup.add(() => { wsA.close(); wsB.close(); });

    await authNode(wsA, a, { networkId: net.id, joinKey: net.joinKey, lanEndpoints: ['192.168.1.10:40000'] });
    const welcomeA = await wsJson(wsA);
    assert.equal(welcomeA.status, 'authorized');
    const connSeqA = welcomeA.connSeq;

    await authNode(wsB, b, { networkId: net.id, joinKey: net.joinKey, lanEndpoints: ['192.168.1.20:40000'] });
    const welcomeB = await wsJson(wsB);
    assert.equal(welcomeB.status, 'authorized');
    assert.equal((await wsJson(wsB)).type, 'punch-coordinate');
    assert.equal((await wsJson(wsA)).type, 'peer-joined');
    assert.equal((await wsJson(wsA)).type, 'punch-coordinate');

    // Update A's lanEndpoints in place (new port + IPv6 candidate)
    wsA.send(JSON.stringify({
      type: 'lan-endpoints-update',
      lanEndpoints: ['192.168.1.10:45000', '[2001:db8::10]:45001'],
    }));

    const coordAtB = await wsJson(wsB);
    assert.equal(coordAtB.type, 'punch-coordinate');
    assert.equal(coordAtB.peerNodeId, a.nodeId);
    assert.equal(coordAtB.publicKeyHex, a.publicKeyHex);
    assert.deepEqual(coordAtB.lanEndpoints, ['192.168.1.10:45000', '[2001:db8::10]:45001']);
    assert.equal(coordAtB.connSeq, connSeqA, 'connSeq must remain unchanged');
    assert.deepEqual(gw.hub.getLanEndpoints(net.id, a.nodeId), ['192.168.1.10:45000', '[2001:db8::10]:45001']);

    // Identical content (even reordered) must be ignored
    wsA.send(JSON.stringify({
      type: 'lan-endpoints-update',
      lanEndpoints: ['[2001:db8::10]:45001', '192.168.1.10:45000'],
    }));
    await Promise.all([wsPongBarrier(wsA), wsPongBarrier(wsB)]);
    assert.equal(wsB.__textQueue.length, 0, 'unchanged lanEndpoints must not rebroadcast');
    assert.equal(wsA.__textQueue.length, 0, 'sender must not receive peer-left/peer-joined or self punch-coordinate');
  });

  test('非法载荷、超限数组与重复条目安全过滤，且不覆盖现有合法端点', async (t) => {
    const gw = await startGateway({ lanEndpointsUpdateThrottleMs: 0 });
    t.after(() => gw.close());
    const { net, a, wsA, wsB } = await setupPair(gw);

    wsA.send(JSON.stringify({ type: 'lan-endpoints-update', lanEndpoints: ['10.0.0.1:41000'] }));
    const first = await wsJson(wsB);
    assert.deepEqual(first.lanEndpoints, ['10.0.0.1:41000']);

    // Non-array / missing payloads must be ignored without wiping existing endpoints
    wsA.send(JSON.stringify({ type: 'lan-endpoints-update' }));
    wsA.send(JSON.stringify({ type: 'lan-endpoints-update', lanEndpoints: '10.0.0.2:41000' }));
    wsA.send(JSON.stringify({ type: 'lan-endpoints-update', lanEndpoints: null }));
    wsA.send(JSON.stringify({ type: 'lan-endpoints-update', lanEndpoints: { a: 1 } }));
    await Promise.all([wsPongBarrier(wsA), wsPongBarrier(wsB)]);
    assert.deepEqual(gw.hub.getLanEndpoints(net.id, a.nodeId), ['10.0.0.1:41000']);
    assert.equal(wsB.__textQueue.length, 0);

    // Over-limit (>16), duplicates, empty, >64 char, and non-string entries are filtered and capped at 16
    const noisy = [
      '',
      '   ',
      123,
      'x'.repeat(65),
      ' 10.0.0.1:42000 ',
      '10.0.0.1:42000',
      ...Array.from({ length: 20 }, (_, i) => `10.0.1.${i + 1}:42000`),
    ];
    wsA.send(JSON.stringify({ type: 'lan-endpoints-update', lanEndpoints: noisy }));
    const filtered = await wsJson(wsB);
    assert.equal(filtered.type, 'punch-coordinate');
    assert.equal(filtered.lanEndpoints.length, 16);
    assert.equal(filtered.lanEndpoints[0], '10.0.0.1:42000');
    assert.equal(filtered.lanEndpoints[15], '10.0.1.15:42000');
    assert.deepEqual(gw.hub.getLanEndpoints(net.id, a.nodeId), filtered.lanEndpoints);
  });

  test('高频变更节流合并保护避免广播风暴，最终收敛到最新端点列表', async (t) => {
    const gw = await startGateway({ lanEndpointsUpdateThrottleMs: 200 });
    t.after(() => gw.close());
    const { net, a, wsA, wsB } = await setupPair(gw);

    // Send 5 rapid updates within the 200ms throttle window
    for (let i = 1; i <= 5; i += 1) {
      wsA.send(JSON.stringify({ type: 'lan-endpoints-update', lanEndpoints: [`10.0.2.${i}:43000`] }));
    }

    // First update broadcasts immediately
    const first = await wsJson(wsB);
    assert.equal(first.type, 'punch-coordinate');
    assert.deepEqual(first.lanEndpoints, ['10.0.2.1:43000']);

    // Gateway state immediately reflects the latest endpoints for STUN lookup
    await waitFor(
      () => gw.hub.getLanEndpoints(net.id, a.nodeId)[0] === '10.0.2.5:43000',
      'hub immediately stores latest lanEndpoints',
    );

    // Trailing coalesced broadcast delivers the final state without intermediate storm
    const finalCoord = await wsJson(wsB, 2000);
    assert.equal(finalCoord.type, 'punch-coordinate');
    assert.deepEqual(finalCoord.lanEndpoints, ['10.0.2.5:43000']);
    await Promise.all([wsPongBarrier(wsA), wsPongBarrier(wsB)]);
    assert.equal(wsB.__textQueue.length, 0, 'intermediate throttled updates must be coalesced');
  });

  test('forceRelay 模式下不向对端下发 punch-coordinate 或泄露局域网端点', async (t) => {
    const gw = await startGateway({ lanEndpointsUpdateThrottleMs: 0 });
    t.after(() => gw.close());
    const { net, a, wsA, wsB } = await setupPair(gw);

    const enableRes = await fetch(`${gw.base}/api/v1/admin/settings`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json', cookie: gw.adminCookie },
      body: JSON.stringify({ forceRelay: true }),
    });
    assert.equal(enableRes.status, 200);
    assert.equal((await wsJson(wsA)).type, 'network-updated');
    assert.equal((await wsJson(wsB)).type, 'network-updated');

    wsA.send(JSON.stringify({ type: 'lan-endpoints-update', lanEndpoints: ['10.0.9.9:49000'] }));
    await Promise.all([wsPongBarrier(wsA), wsPongBarrier(wsB)]);
    assert.equal(wsB.__textQueue.length, 0, 'forceRelay must suppress punch-coordinate broadcast');
    assert.deepEqual(gw.hub.getLanEndpoints(net.id, a.nodeId), ['10.0.9.9:49000']);
  });

  test('公网主机 UDP 套接字更换端口后上报 lan-endpoints-update，STUN 重探仍准确判定为 public 而非 cone', async (t) => {
    const cleanup = createCleanupStack(t);
    const gw = await startGateway({ lanEndpointsUpdateThrottleMs: 0 });
    cleanup.add(() => gw.close());
    const net = await createNetwork(gw, { mode: 'key' });
    const a = identity();
    const s0 = await udpSocket();
    const s1 = await udpSocket();
    cleanup.add(() => { s0.close(); s1.close(); });

    const port0 = s0.address().port;
    const port1 = s1.address().port;
    assert.notEqual(port0, port1);

    const wsA = await wsOpen(gw.base);
    cleanup.add(() => wsA.close());
    await authNode(wsA, a, { networkId: net.id, joinKey: net.joinKey, lanEndpoints: [`127.0.0.1:${port0}`] });
    assert.equal((await wsJson(wsA)).status, 'authorized');

    const { primaryPort, altPort } = gw.udp;
    udpProbe(s0, primaryPort, a, { networkId: net.id, nonce: 'bb01' });
    await udpRecv(s0);
    udpProbe(s0, altPort, a, { networkId: net.id, nonce: 'bb01' });
    await udpRecv(s0);
    assert.equal(gw.natRecords.at(-1).natType, 'public');
    assert.equal(gw.natRecords.at(-1).reflexivePort, port0);

    // Simulate UDP socket recovery binding a new random port, syncing via lan-endpoints-update before STUN
    wsA.send(JSON.stringify({ type: 'lan-endpoints-update', lanEndpoints: [`127.0.0.1:${port1}`] }));
    await wsPongBarrier(wsA);
    assert.deepEqual(gw.hub.getLanEndpoints(net.id, a.nodeId), [`127.0.0.1:${port1}`]);

    udpProbe(s1, primaryPort, a, { networkId: net.id, nonce: 'bb03' });
    await udpRecv(s1);
    udpProbe(s1, altPort, a, { networkId: net.id, nonce: 'bb03' });
    await udpRecv(s1);
    assert.equal(gw.natRecords.at(-1).natType, 'public', 'public host must remain public after port change');
    assert.equal(gw.natRecords.at(-1).reflexivePort, port1);
  });
});

