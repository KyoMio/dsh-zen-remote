const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const https = require('node:https');
const { createHash } = require('node:crypto');
const { once } = require('node:events');
const { execFileSync } = require('node:child_process');
const { mkdtempSync, readFileSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const path = require('node:path');

const { WsClient } = require('../lib/peer/ws-client.js');
const { createPeerEngine } = require('../lib/peer/engine.js');
const { ensurePeerIdentity, writePeerNetwork } = require('../lib/state-store.js');
const { createCleanupStack } = require('./helpers/cleanup.cjs');
const delay = (ms) => new Promise(resolve => setTimeout(resolve, ms));
let certDir, credentials;
before(() => {
  certDir = mkdtempSync(path.join(tmpdir(), 'zr-ws-test-'));
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes',
    '-keyout', path.join(certDir, 'key.pem'), '-out', path.join(certDir, 'cert.pem'),
    '-days', '1', '-subj', '/CN=localhost', '-addext', 'subjectAltName=DNS:localhost'], { stdio: 'ignore' });
  credentials = { key: readFileSync(path.join(certDir, 'key.pem')), cert: readFileSync(path.join(certDir, 'cert.pem')) };
});
after(() => {
  if (certDir && path.dirname(certDir) === path.resolve(tmpdir()) && path.basename(certDir).startsWith('zr-ws-test-')) {
    rmSync(certDir, { recursive: true });
  }
});

async function serverFor(tOrCleanup, secure = false) {
  const server = secure ? https.createServer(credentials) : http.createServer();
  const sockets = new Set();
  server.on('connection', socket => { sockets.add(socket); socket.on('error', () => {}); });
  await new Promise(resolve => server.listen(0, resolve));
  const closeServer = async () => {
    for (const socket of sockets) socket.destroy();
    await new Promise(resolve => server.close(resolve));
  };
  if (typeof tOrCleanup?.add === 'function') {
    tOrCleanup.add(closeServer);
  } else {
    tOrCleanup.after(closeServer);
  }
  return server;
}
function upgrade(req, socket) {
  const accept = createHash('sha1').update(req.headers['sec-websocket-key'] + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
  socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
}
function dial(tOrCleanup, server, scheme = 'ws', host = 'localhost', options) {
  const client = new WsClient(`${scheme}://${host}:${server.address().port}/peer/v1/ws`, {}, options);
  client.on('error', () => {});
  if (typeof tOrCleanup?.add === 'function') {
    tOrCleanup.add(() => client.close());
  } else {
    tOrCleanup.after(() => client.close());
  }
  return client;
}

test('stalled WS output is bounded while reserving space for control frames', () => {
  const { Writable } = require('node:stream');
  const socket = new Writable({ write(_chunk, _enc, _callback) {} });
  const client = { state: 'open', socket };
  try {
    const data = Buffer.alloc(1200);
    let refused = false;
    for (let i = 0; i < 4096; i++) {
      try { WsClient.prototype.send.call(client, data); }
      catch (error) { assert.equal(error.code, 'ERR_PEER_BACKPRESSURE'); refused = true; break; }
    }
    assert.equal(refused, true, 'DATA must stop before the socket buffer grows without bound');
    assert.ok(socket.writableLength < 4 * 1024 * 1024);
    const before = socket.writableLength;
    WsClient.prototype.send.call(client, data, true);
    assert.ok(socket.writableLength > before, 'reserved budget carries cancellation/ack frames');
    assert.throws(() => WsClient.prototype.send.call(client, Buffer.alloc(5 * 1024 * 1024), true), { code: 'ERR_PEER_BACKPRESSURE' });
    assert.ok(socket.writableLength <= 4 * 1024 * 1024);
  } finally { socket.destroy(); }
});

test('handshake timeout rejects invalid bounds before dialing', () => {
  for (const handshakeTimeoutMs of [0, -1, NaN, Infinity, 0.5, 2_147_483_648]) {
    assert.throws(() => new WsClient('ws://localhost:1', {}, { handshakeTimeoutMs }), /invalid handshakeTimeoutMs/);
  }
});

test('successful upgrade clears handshake deadline', async t => {
  const cleanup = createCleanupStack(t);
  const server = await serverFor(cleanup);
  server.on('upgrade', upgrade);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const client = dial(cleanup, server, 'ws', 'localhost', { handshakeTimeoutMs: 1000 });
  await once(client, 'open');
  t.mock.timers.tick(1001);
  assert.equal(client.state, 'open');
});

test('plain WS remains usable without certificates or reverse proxy', async t => {
  const cleanup = createCleanupStack(t);
  const server = await serverFor(cleanup);
  server.on('upgrade', upgrade);
  const client = dial(cleanup, server);
  await once(client, 'open');
  assert.equal(client.state, 'open');
});

test('WSS rejects an untrusted self-signed certificate', async t => {
  const cleanup = createCleanupStack(t);
  const server = await serverFor(cleanup, true);
  server.on('upgrade', upgrade);
  const client = dial(cleanup, server, 'wss');
  const outcome = await new Promise(resolve => {
    client.once('open', () => resolve('open'));
    client.once('error', error => resolve(error.code));
  });
  assert.equal(outcome, 'DEPTH_ZERO_SELF_SIGNED_CERT');
  assert.equal(client.state, 'closed');
});

test('WSS accepts trusted hostname but rejects trusted certificate for another hostname', async t => {
  const cleanup = createCleanupStack(t);
  const previous = https.globalAgent.options.ca;
  https.globalAgent.options.ca = credentials.cert;
  cleanup.add(() => { https.globalAgent.options.ca = previous; });
  const server = await serverFor(cleanup, true);
  server.on('upgrade', upgrade);
  const trusted = dial(cleanup, server, 'wss');
  await once(trusted, 'open');
  assert.equal(trusted.state, 'open');
  const mismatch = dial(cleanup, server, 'wss', '127.0.0.1');
  const outcome = await new Promise(resolve => {
    mismatch.once('open', () => resolve('open'));
    mismatch.once('error', error => resolve(error.code));
  });
  assert.equal(outcome, 'ERR_TLS_CERT_ALTNAME_INVALID');
});

test('close cancels pending request, emits close once, and never accepts a late upgrade', async t => {
  const cleanup = createCleanupStack(t);
  const server = await serverFor(cleanup);
  const pending = once(server, 'upgrade');
  const client = dial(cleanup, server);
  let opens = 0, closes = 0, errors = 0;
  client.on('open', () => opens++);
  client.on('close', () => closes++);
  client.on('error', () => errors++);
  const [req, socket] = await pending;
  socket.on('end', () => socket.end());
  client.close();
  client.close();
  upgrade(req, socket);
  await delay(50);
  assert.equal(client.state, 'closed');
  assert.equal(opens, 0);
  assert.equal(closes, 1);
  assert.equal(errors, 0);
  assert.equal(socket.destroyed, true);
});

test('upgrade wait expires and closes a silent HTTP connection', async t => {
  const cleanup = createCleanupStack(t);
  const server = await serverFor(cleanup);
  const pending = once(server, 'upgrade');
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const client = dial(cleanup, server, 'ws', 'localhost', { handshakeTimeoutMs: 1000 });
  const errors = [], closes = [];
  client.on('error', error => errors.push(error.message));
  client.on('close', code => closes.push(code));
  const [, socket] = await pending;
  socket.on('end', () => socket.end());
  const closed = once(socket, 'close');
  t.mock.timers.tick(1001);
  await closed;
  assert.equal(client.state, 'closed');
  assert.deepEqual(closes, [1006]);
  assert.match(errors[0], /handshake timeout/);
  assert.equal(socket.destroyed, true);
});

test('handshake timeout carries a machine-readable timeout code', async t => {
  const cleanup = createCleanupStack(t);
  const server = await serverFor(cleanup);
  const pending = once(server, 'upgrade');
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const client = dial(cleanup, server, 'ws', 'localhost', { handshakeTimeoutMs: 1000 });
  const errorCode = new Promise(resolve => client.once('error', error => resolve(error.code)));
  const [, socket] = await pending;
  socket.on('end', () => socket.end());
  t.mock.timers.tick(1001);
  assert.equal(await errorCode, 'WS_HANDSHAKE_TIMEOUT');
});

test('upgrade refusal preserves HTTP status for telemetry classification', async t => {
  const cleanup = createCleanupStack(t);
  const server = await serverFor(cleanup);
  server.on('upgrade', (_req, socket) => {
    socket.write('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n');
    socket.end();
  });
  const client = dial(cleanup, server);
  const error = await new Promise(resolve => client.once('error', resolve));
  assert.equal(error.code, 'WS_UPGRADE_REFUSED');
  assert.equal(error.httpStatus, 401);
});

test('keepalive options reject invalid bounds before dialing and accept zero to disable', async t => {
  for (const pingIntervalMs of [-1, NaN, Infinity, 0.5, 2_147_483_648]) {
    assert.throws(() => new WsClient('ws://localhost:1', {}, { pingIntervalMs }), /invalid pingIntervalMs/);
  }
  for (const pongTimeoutMs of [0, -1, NaN, Infinity, 0.5, 2_147_483_648]) {
    assert.throws(() => new WsClient('ws://localhost:1', {}, { pongTimeoutMs }), /invalid pongTimeoutMs/);
  }
  const cleanup = createCleanupStack(t);
  const server = await serverFor(cleanup);
  server.on('upgrade', (req, socket) => {
    upgrade(req, socket);
    socket.on('data', () => {});
  });
  const client = dial(cleanup, server, 'ws', 'localhost', { pingIntervalMs: 0, pongTimeoutMs: 20 });
  await once(client, 'open');
  await delay(100);
  assert.equal(client.state, 'open');
});

test('keepalive closes a silent server connection after ping/pong timeout', async t => {
  const cleanup = createCleanupStack(t);
  const server = await serverFor(cleanup);
  let pings = 0;
  server.on('upgrade', (req, socket) => {
    upgrade(req, socket);
    let buf = Buffer.alloc(0);
    socket.on('data', (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      while (buf.length >= 2) {
        const opcode = buf[0] & 0x0f;
        const masked = (buf[1] & 0x80) !== 0;
        const len = buf[1] & 0x7f;
        const need = 2 + (masked ? 4 : 0) + len;
        if (len >= 126 || buf.length < need) break;
        buf = buf.subarray(need);
        if (opcode === 0x9) pings++;
      }
    });
  });
  const client = dial(cleanup, server, 'ws', 'localhost', { pingIntervalMs: 40, pongTimeoutMs: 60 });
  const errors = [];
  client.on('error', err => errors.push(err.message));
  const closed = new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('close timeout')), 1000);
    client.once('close', code => { clearTimeout(timer); resolve(code); });
  });
  await once(client, 'open');
  const closeCode = await closed;
  assert.equal(closeCode, 1006);
  assert.equal(client.state, 'closed');
  assert.ok(pings >= 1, `expected at least 1 ping, got ${pings}`);
  assert.ok(errors.some(msg => /keepalive pong timeout/.test(msg)), `expected keepalive pong timeout error, got ${JSON.stringify(errors)}`);
});

test('keepalive stays open when server replies with RFC6455 pong or sends data frames', async t => {
  const cleanup = createCleanupStack(t);
  const server = await serverFor(cleanup);
  let pongsSent = 0;
  server.on('upgrade', (req, socket) => {
    upgrade(req, socket);
    let buf = Buffer.alloc(0);
    socket.on('data', (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      while (buf.length >= 2) {
        const opcode = buf[0] & 0x0f;
        const masked = (buf[1] & 0x80) !== 0;
        const len = buf[1] & 0x7f;
        const maskOff = 2;
        const need = 2 + (masked ? 4 : 0) + len;
        if (len >= 126 || buf.length < need) break;
        const payload = Buffer.from(buf.subarray(maskOff + (masked ? 4 : 0), need));
        if (masked) {
          const mask = buf.subarray(maskOff, maskOff + 4);
          for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i & 3];
        }
        buf = buf.subarray(need);
        if (opcode === 0x9) {
          socket.write(Buffer.concat([Buffer.from([0x8a, payload.length]), payload]));
          pongsSent++;
        }
      }
    });
  });
  const client = dial(cleanup, server, 'ws', 'localhost', { pingIntervalMs: 30, pongTimeoutMs: 45 });
  await once(client, 'open');
  await delay(180);
  assert.equal(client.state, 'open');
  assert.ok(pongsSent >= 3, `expected >=3 pongs, got ${pongsSent}`);
});

test('keepalive stays open when server sends application frames without pong', async t => {
  const cleanup = createCleanupStack(t);
  const server = await serverFor(cleanup);
  let serverSocket = null;
  server.on('upgrade', (req, socket) => {
    serverSocket = socket;
    upgrade(req, socket);
    socket.on('data', () => {});
  });
  const client = dial(cleanup, server, 'ws', 'localhost', { pingIntervalMs: 35, pongTimeoutMs: 55 });
  await once(client, 'open');
  const timer = setInterval(() => {
    if (serverSocket && !serverSocket.destroyed) {
      const msg = Buffer.from('hi');
      serverSocket.write(Buffer.concat([Buffer.from([0x81, msg.length]), msg]));
    }
  }, 25);
  cleanup.add(() => clearInterval(timer));
  await delay(180);
  assert.equal(client.state, 'open');
});

async function authEventually(predicate) {
  for (let i = 0; i < 100; i++) {
    if (predicate()) return;
    await delay(5);
  }
  assert.ok(predicate(), 'expected state within 500ms');
}

function wsTextFrame(value) {
  const body = Buffer.from(JSON.stringify(value));
  const header = Buffer.alloc(4);
  header[0] = 0x81;
  header[1] = 126;
  header.writeUInt16BE(body.length, 2);
  return Buffer.concat([header, body]);
}

async function setupAuth(t, { head, timeout = 1234, replyClose = true } = {}) {
  const home = mkdtempSync(path.join(tmpdir(), 'zr-auth-test-'));
  const stateFile = path.join(home, 'state.json');
  const sockets = [];
  const timers = [];
  const logs = [];
  const events = [];
  let authFrames = 0;
  const server = http.createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: true, data: { removed: true } }));
  });
  server.on('upgrade', (req, socket) => {
    sockets.push(socket);
    socket.on('error', () => {});
    let buf = Buffer.alloc(0);
    socket.on('data', data => {
      buf = Buffer.concat([buf, data]);
      while (buf.length >= 2) {
        const opcode = buf[0] & 0x0f;
        const masked = (buf[1] & 0x80) !== 0;
        let len = buf[1] & 0x7f;
        let off = 2;
        if (len === 126) {
          if (buf.length < 4) break;
          len = buf.readUInt16BE(2);
          off = 4;
        } else if (len === 127) {
          if (buf.length < 10) break;
          len = Number(buf.readBigUInt64BE(2));
          off = 10;
        }
        const maskLen = masked ? 4 : 0;
        if (buf.length < off + maskLen + len) break;
        const payload = Buffer.from(buf.subarray(off + maskLen, off + maskLen + len));
        if (masked) {
          const mask = buf.subarray(off, off + 4);
          for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i & 3];
        }
        buf = buf.subarray(off + maskLen + len);
        if (opcode === 8) {
          if (replyClose) socket.end(Buffer.from([0x88, 0]));
        } else if (opcode === 9 && payload.length < 126) {
          socket.write(Buffer.concat([Buffer.from([0x8a, payload.length]), payload]));
        } else if (opcode === 1 || opcode === 2) {
          authFrames++;
        }
      }
    });
    const accept = createHash('sha1').update(req.headers['sec-websocket-key'] + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
    const response = Buffer.from(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
    socket.write(head ? Buffer.concat([response, wsTextFrame(head)]) : response);
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const origin = `127.0.0.1:${server.address().port}`;
  const network = { gatewayWsUrl: `ws://${origin}`, gatewayHttpOrigin: `http://${origin}`, networkId: '0123456789abcdef', joinedAt: 1 };
  writePeerNetwork(stateFile, network);
  const clock = {
    now: Date.now,
    setTimeout(fn, ms) { const timer = { fn, ms, active: true }; timers.push(timer); return timer; },
    clearTimeout(timer) { timer.active = false; },
  };
  const options = {
    stateFile,
    identity: ensurePeerIdentity(stateFile),
    relayPool: { maxServers: () => 8 },
    relayHandler: () => undefined,
    relaySecret: () => 'test',
    serverName: () => 'test',
    udpProbe: null,
    clock,
    log: line => logs.push(line),
    ...(timeout === null ? {} : { wsAuthTimeoutMs: timeout }),
  };
  const engine = createPeerEngine(options);
  const emit = WsClient.prototype.emit;
  const send = WsClient.prototype.send;
  const sent = [];
  WsClient.prototype.emit = function (name, ...args) { events.push(name); return emit.call(this, name, ...args); };
  WsClient.prototype.send = function (data, ...args) { sent.push(data); return send.call(this, data, ...args); };
  t.after(async () => {
    engine.stop();
    WsClient.prototype.emit = emit;
    WsClient.prototype.send = send;
    for (const socket of sockets) socket.destroy();
    await new Promise(resolve => server.close(resolve));
    assert.equal(path.dirname(home), path.resolve(tmpdir()));
    assert.ok(path.basename(home).startsWith('zr-auth-test-'));
    rmSync(home, { recursive: true, force: true });
  });
  engine.resumeFromState();
  await authEventually(() => events.includes('open'));
  const deadline = () => timers.find(timer => timer.active && timer.ms === (timeout ?? 10_000));
  const fire = timer => { assert.ok(timer, 'authentication deadline must be armed'); timer.active = false; timer.fn(); };
  return {
    engine, options, network, timers, logs, events, sockets, sent, deadline, fire,
    authFrames: () => authFrames,
    send: value => sockets.at(-1).write(wsTextFrame(value)),
  };
}

test('default authentication deadline is ten seconds', async t => {
  const env = await setupAuth(t, { timeout: null });
  assert.equal(env.deadline()?.ms, 10_000);
});

test('invalid welcome in upgrade head still arms authentication deadline', async t => {
  const env = await setupAuth(t, { head: { type: 'welcome', status: 'wrong', maxPeers: 64 } });
  assert.ok(env.events.indexOf('message') < env.events.indexOf('open'));
  assert.ok(env.deadline());
  assert.equal(env.engine.status().maxPeers, null);
});

test('silent gateway after upgrade times out and schedules reconnect', async t => {
  const env = await setupAuth(t);
  env.fire(env.deadline());
  await authEventually(() => env.timers.some(timer => timer.active && timer.ms === 1000));
  assert.equal(env.engine.status().gatewayState, 'offline');
  assert.ok(env.logs.some(line => /auth.*timeout/.test(line)));
});

for (const challengeHex of ['', 'a', 'zz', 12]) {
  test(`invalid challenge ${JSON.stringify(challengeHex)} is ignored without escaping or clearing deadline`, async t => {
    const env = await setupAuth(t);
    const deadline = env.deadline();
    env.send({ type: 'challenge', challengeHex });
    await authEventually(() => env.events.includes('message'));
    assert.deepEqual(env.sent, []);
    assert.equal(env.deadline(), deadline);
    assert.equal(env.engine.status().gatewayState, 'connecting');
  });
}

test('short even-length uppercase hex challenge remains compatible', async t => {
  const env = await setupAuth(t);
  const deadline = env.deadline();
  env.send({ type: 'challenge', challengeHex: 'AB' });
  await authEventually(() => env.authFrames() === 1);
  assert.equal(JSON.parse(env.sent[0]).type, 'auth');
  assert.equal(env.deadline(), deadline);
});

test('consecutive auth timeouts back off until a valid welcome resets retry delay', async t => {
  const env = await setupAuth(t);
  for (const [index, delayMs] of [1000, 2000].entries()) {
    env.fire(env.deadline());
    await authEventually(() => env.timers.some(timer => timer.active && timer.ms === delayMs));
    env.fire(env.timers.find(timer => timer.active && timer.ms === delayMs));
    await authEventually(() => env.events.filter(event => event === 'open').length === index + 2 && env.deadline());
  }
  env.send({ type: 'welcome', status: 'pending', maxPeers: 8 });
  await authEventually(() => env.engine.status().gatewayState === 'pending-approval');
  env.sockets.at(-1).destroy();
  await authEventually(() => env.timers.some(timer => timer.active && timer.ms === 1000));
  assert.equal(env.timers.some(timer => timer.active && timer.ms === 4000), false);
});

test('late welcome and challenge during timeout close cannot revive or authenticate', async t => {
  const env = await setupAuth(t, { replyClose: false });
  env.fire(env.deadline());
  const before = env.events.filter(event => event === 'message').length;
  env.send({ type: 'welcome', status: 'authorized', maxPeers: 8, peers: [] });
  env.send({ type: 'challenge', challengeHex: 'ab'.repeat(32) });
  await authEventually(() => env.events.filter(event => event === 'message').length === before + 2);
  assert.equal(env.sockets[0].destroyed, false, 'close handshake still pending');
  assert.equal(env.engine.status().gatewayState, 'offline');
  assert.equal(env.engine.status().maxPeers, null);
  assert.deepEqual(env.sent, [], 'late challenge must not send authentication');
});

test('replaced client late messages cannot alter new connection or send auth', async t => {
  const env = await setupAuth(t, { replyClose: false });
  const oldSocket = env.sockets[0];
  await env.engine.leaveNetwork();
  writePeerNetwork(env.options.stateFile, env.network);
  env.engine.resumeFromState();
  await authEventually(() => env.events.filter(event => event === 'open').length === 2);
  const newDeadline = env.deadline();
  const before = env.events.filter(event => event === 'message').length;
  oldSocket.write(Buffer.concat([
    wsTextFrame({ type: 'welcome', status: 'authorized', maxPeers: 64, peers: [] }),
    wsTextFrame({ type: 'challenge', challengeHex: 'cd'.repeat(32) }),
  ]));
  await authEventually(() => env.events.filter(event => event === 'message').length === before + 2);
  assert.equal(env.engine.status().gatewayState, 'connecting');
  assert.equal(env.engine.status().maxPeers, null);
  assert.equal(env.deadline(), newDeadline);
  assert.deepEqual(env.sent, [], 'old challenge must not authenticate the replacement');
});

test('challenge does not renew deadline; invalid welcome does not satisfy authentication', async t => {
  const env = await setupAuth(t);
  const deadline = env.deadline();
  assert.ok(deadline, 'initial authentication deadline');
  env.send({ type: 'challenge', challengeHex: 'ab'.repeat(32) });
  await authEventually(() => env.authFrames() > 0);
  env.send({ type: 'welcome', status: 'unknown', maxPeers: 64 });
  env.send({ type: 'challenge', challengeHex: 'cd'.repeat(32) });
  await authEventually(() => env.authFrames() > 1);
  assert.equal(env.deadline(), deadline);
  assert.equal(env.engine.status().maxPeers, null);
  env.fire(deadline);
  assert.equal(env.engine.status().gatewayState, 'offline');
});

for (const status of ['authorized', 'pending', 'mismatch']) {
  test(`valid welcome ${status} clears deadline and ignores stale callback`, async t => {
    const env = await setupAuth(t);
    const deadline = env.deadline();
    assert.ok(deadline);
    env.send({ type: 'welcome', status, maxPeers: 8, peers: [] });
    const expected = status === 'pending' ? 'pending-approval' : status;
    await authEventually(() => env.engine.status().gatewayState === expected);
    assert.equal(env.deadline(), undefined);
    deadline.fn();
    assert.equal(env.engine.status().gatewayState, expected);
  });
  test(`welcome ${status} in upgrade head before open never arms auth deadline`, async t => {
    const env = await setupAuth(t, { head: { type: 'welcome', status, maxPeers: 8, peers: [] } });
    assert.ok(env.events.indexOf('message') < env.events.indexOf('open'));
    assert.equal(env.deadline(), undefined);
    assert.equal(env.engine.status().gatewayState, status === 'pending' ? 'pending-approval' : status);
  });
}

test('denied clears deadline without retrying authentication', async t => {
  const env = await setupAuth(t);
  const deadline = env.deadline();
  assert.ok(deadline);
  env.send({ type: 'denied', reason: 'paused' });
  await authEventually(() => env.engine.status().gatewayState === 'paused');
  assert.equal(env.deadline(), undefined);
  deadline.fn();
  assert.equal(env.engine.status().gatewayState, 'paused');
});

test('connection close clears old deadline and stale callback cannot close replacement', async t => {
  const env = await setupAuth(t);
  const oldDeadline = env.deadline();
  assert.ok(oldDeadline);
  env.sockets[0].destroy();
  await authEventually(() => env.timers.some(timer => timer.active && timer.ms === 1000));
  assert.equal(env.deadline(), undefined);
  env.fire(env.timers.find(timer => timer.active && timer.ms === 1000));
  await authEventually(() => env.sockets.length === 2 && env.deadline());
  const replacement = env.deadline();
  oldDeadline.fn();
  assert.equal(env.deadline(), replacement);
  assert.equal(env.engine.status().gatewayState, 'connecting');
});

for (const method of ['leaveNetwork', 'stop']) {
  test(`${method} clears authentication deadline and late callback is harmless`, async t => {
    const env = await setupAuth(t);
    const deadline = env.deadline();
    assert.ok(deadline);
    await env.engine[method]();
    assert.equal(env.deadline(), undefined);
    deadline.fn();
    assert.equal(env.engine.status().gatewayState, 'unconfigured');
  });
}

test('authentication deadline rejects invalid timing options', async t => {
  const { options } = await setupAuth(t);
  for (const wsAuthTimeoutMs of [0, -1, NaN, Infinity, 1.5, 2_147_483_648]) {
    assert.throws(() => createPeerEngine({ ...options, wsAuthTimeoutMs }), /wsAuthTimeoutMs/);
  }
});

function buildServerFrame(opcode, fin, payload, masked = false) {
  const b0 = (fin ? 0x80 : 0x00) | (opcode & 0x0f);
  const maskBit = masked ? 0x80 : 0x00;
  const len = payload.length;
  let hdr;
  if (len < 126) {
    hdr = Buffer.from([b0, maskBit | len]);
  } else if (len < 65536) {
    hdr = Buffer.alloc(4);
    hdr[0] = b0;
    hdr[1] = maskBit | 126;
    hdr.writeUInt16BE(len, 2);
  } else {
    hdr = Buffer.alloc(10);
    hdr[0] = b0;
    hdr[1] = maskBit | 127;
    hdr.writeBigUInt64BE(BigInt(len), 2);
  }
  if (!masked) return Buffer.concat([hdr, payload]);
  const mask = Buffer.from([0xaa, 0xbb, 0xcc, 0xdd]);
  const body = Buffer.from(payload);
  for (let i = 0; i < body.length; i += 1) body[i] ^= mask[i & 3];
  return Buffer.concat([hdr, mask, body]);
}

test('WsClient parses split 2/4/10-byte headers, masked & unmasked payloads, and coalesced frames', async t => {
  const cleanup = createCleanupStack(t);
  const server = await serverFor(cleanup);
  let serverSocket = null;
  server.on('upgrade', (req, socket) => {
    upgrade(req, socket);
    serverSocket = socket;
  });
  const client = dial(cleanup, server, 'ws', 'localhost', { pingIntervalMs: 0 });
  const received = [];
  client.on('message', (data, isBinary) => received.push({ data: Buffer.from(data), isBinary }));
  await once(client, 'open');

  const smallText = Buffer.from('hello-2byte');
  const medBin = Buffer.alloc(300, 0x42);
  const bigBin = Buffer.alloc(70_000, 0x7a);

  // 1. 2-byte unmasked + 4-byte masked + 10-byte unmasked coalesced, then split across header boundaries
  const f1 = buildServerFrame(0x1, true, smallText, false);
  const f2 = buildServerFrame(0x2, true, medBin, true);
  const f3 = buildServerFrame(0x2, true, bigBin, false);
  const combined = Buffer.concat([f1, f2, f3]);

  const cutPoints = [1, 2, f1.length + 1, f1.length + 3, f1.length + 6, f1.length + f2.length + 1, f1.length + f2.length + 5, f1.length + f2.length + 10, f1.length + f2.length + 20_000];
  let prev = 0;
  for (const cut of cutPoints) {
    serverSocket.write(combined.subarray(prev, cut));
    prev = cut;
    await delay(2);
  }
  serverSocket.write(combined.subarray(prev));

  const deadline = Date.now() + 2000;
  while (received.length < 3 && Date.now() < deadline) await delay(5);
  assert.equal(received.length, 3);
  assert.equal(received[0].isBinary, false);
  assert.deepEqual(received[0].data, smallText);
  assert.equal(received[1].isBinary, true);
  assert.deepEqual(received[1].data, medBin);
  assert.equal(received[2].isBinary, true);
  assert.deepEqual(received[2].data, bigBin);
});

test('WsClient immediately rejects oversize 64-bit header (> 64MiB) without waiting for payload', async t => {
  const cleanup = createCleanupStack(t);
  const server = await serverFor(cleanup);
  let serverSocket = null;
  server.on('upgrade', (req, socket) => {
    upgrade(req, socket);
    serverSocket = socket;
  });
  const client = dial(cleanup, server, 'ws', 'localhost', { pingIntervalMs: 0 });
  const errors = [];
  client.on('error', err => errors.push(err.message));
  const closed = new Promise(resolve => client.once('close', (code, reason) => resolve([code, reason])));
  await once(client, 'open');

  const hdr = Buffer.alloc(10);
  hdr[0] = 0x82;
  hdr[1] = 127;
  hdr.writeBigUInt64BE(BigInt(64 * 1024 * 1024 + 1), 2);
  // Split 10-byte header across two writes, sending 0 payload bytes
  serverSocket.write(hdr.subarray(0, 4));
  await delay(5);
  assert.equal(client.state, 'open');
  serverSocket.write(hdr.subarray(4));

  const [code] = await closed;
  assert.equal(code, 1006);
  assert.equal(client.state, 'closed');
  assert.ok(errors.includes('ws client: frame exceeds 64MiB'), `unexpected errors: ${JSON.stringify(errors)}`);
});

test('WsClient stops parsing trailing frames in the same TCP chunk after close frame or synchronous abandon', async t => {
  const cleanup = createCleanupStack(t);
  // Case A: close frame followed by data frame in the same chunk
  {
    const server = await serverFor(cleanup);
    let serverSocket = null;
    server.on('upgrade', (req, socket) => {
      upgrade(req, socket);
      serverSocket = socket;
    });
    const client = dial(cleanup, server, 'ws', 'localhost', { pingIntervalMs: 0 });
    const msgs = [];
    client.on('message', data => msgs.push(data.toString('utf8')));
    const closed = once(client, 'close');
    await once(client, 'open');

    const closeBody = Buffer.alloc(2);
    closeBody.writeUInt16BE(1000, 0);
    serverSocket.write(Buffer.concat([
      buildServerFrame(0x1, true, Buffer.from('before-close'), false),
      buildServerFrame(0x8, true, closeBody, false),
      buildServerFrame(0x1, true, Buffer.from('after-close'), false),
    ]));
    const [code] = await closed;
    assert.equal(code, 1000);
    assert.deepEqual(msgs, ['before-close']);
  }

  // Case B: listener synchronously abandons connection on first frame in a coalesced chunk
  {
    const server = await serverFor(cleanup);
    let serverSocket = null;
    server.on('upgrade', (req, socket) => {
      upgrade(req, socket);
      serverSocket = socket;
    });
    const client = dial(cleanup, server, 'ws', 'localhost', { pingIntervalMs: 0 });
    const msgs = [];
    client.on('message', data => {
      msgs.push(data.toString('utf8'));
      client.abandon();
    });
    const closed = once(client, 'close');
    await once(client, 'open');

    serverSocket.write(Buffer.concat([
      buildServerFrame(0x1, true, Buffer.from('first'), false),
      buildServerFrame(0x1, true, Buffer.from('second-must-not-fire'), false),
    ]));
    await closed;
    assert.deepEqual(msgs, ['first']);
  }
});


test('peer engine classifies ws handshake failures instead of reporting generic ws_handshake_failed', async t => {
  const home = mkdtempSync(path.join(tmpdir(), 'zr-ws-classify-'));
  const stateFile = path.join(home, 'state.json');
  const server = http.createServer();
  server.on('upgrade', (_req, socket) => {
    socket.write('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n');
    socket.end();
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const origin = `127.0.0.1:${server.address().port}`;
  writePeerNetwork(stateFile, {
    gatewayWsUrl: `ws://${origin}`,
    gatewayHttpOrigin: `http://${origin}`,
    networkId: '0123456789abcdef',
    joinedAt: 1,
  });
  const events = [];
  const engine = createPeerEngine({
    stateFile,
    identity: ensurePeerIdentity(stateFile),
    relayPool: { maxServers: () => 8 },
    relayHandler: () => undefined,
    relaySecret: () => 'test',
    serverName: () => 'test',
    udpProbe: null,
    onTelemetryError: ev => events.push(ev.errorCode),
  });
  t.after(async () => {
    engine.stop();
    await new Promise(resolve => server.close(resolve));
    assert.equal(path.dirname(home), path.resolve(tmpdir()));
    assert.ok(path.basename(home).startsWith('zr-ws-classify-'));
    rmSync(home, { recursive: true, force: true });
  });
  engine.resumeFromState();
  await authEventually(() => events.includes('ws_handshake_auth_failed'));
  assert.ok(events.includes('ws_handshake_auth_failed'));
  assert.ok(!events.includes('ws_handshake_failed'), `generic code must not be emitted: ${JSON.stringify(events)}`);
});
