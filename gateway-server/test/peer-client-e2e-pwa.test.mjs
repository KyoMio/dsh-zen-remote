import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import { once } from 'node:events';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';

import WebSocket, { WebSocketServer } from 'ws';

import { createPeerEngine } from '../../lib/peer/engine.js';
import { createRelayPool } from '../../lib/relay-pool.js';
import { HostedPwaManager } from '../../lib/hosted-pwa/manager.js';
import { HostedDirectBridge } from '../../lib/hosted-pwa/direct-bridge.js';
import { HostedSpliceClient } from '../../lib/hosted-pwa/splice-client.js';
import { ensurePeerIdentity } from '../../lib/state-store.js';

import { startGateway } from '../dist/main.js';
import { deriveHostedRouteId } from '../dist/pwa-tunnel/domain.js';
import { createCleanupStack } from './helpers/cleanup.mjs';
import { ADMIN_EMAIL, ADMIN_PASSWORD, makeTmpDir, waitFor } from './helpers/fixtures.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const LAN_GATE_SCRIPT = path.resolve(HERE, '..', '..', 'lan-gate-server.cjs');
const CHILD_LOG_TAIL_BYTES = 8 * 1024;

function createTailBuffer(maxBytes = CHILD_LOG_TAIL_BYTES) {
  let chunks = [];
  let totalBytes = 0;
  return {
    push(chunk) {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk));
      if (buf.length === 0) return;
      if (buf.length >= maxBytes) {
        chunks = [buf.subarray(buf.length - maxBytes)];
        totalBytes = maxBytes;
        return;
      }
      chunks.push(buf);
      totalBytes += buf.length;
      while (totalBytes > maxBytes && chunks.length > 0) {
        const excess = totalBytes - maxBytes;
        if (chunks[0].length <= excess) {
          totalBytes -= chunks[0].length;
          chunks.shift();
        } else {
          chunks[0] = chunks[0].subarray(excess);
          totalBytes -= excess;
        }
      }
    },
    toString() {
      return Buffer.concat(chunks).toString('utf8');
    },
  };
}

function spawnManagedChild(t, command, args, options = {}) {
  const stdoutBuf = createTailBuffer();
  const stderrBuf = createTailBuffer();
  const child = spawn(command, args, {
    ...options,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stdout?.on('data', (chunk) => stdoutBuf.push(chunk));
  child.stderr?.on('data', (chunk) => stderrBuf.push(chunk));

  let exitInfo = null;
  let spawnError = null;
  let resolveExited;
  let resolveClosed;
  let closeFallbackTimer = null;
  const exited = new Promise((resolve) => { resolveExited = resolve; });
  const closed = new Promise((resolve) => { resolveClosed = resolve; });

  const markClosed = () => {
    if (closeFallbackTimer !== null) {
      clearTimeout(closeFallbackTimer);
      closeFallbackTimer = null;
    }
    resolveClosed(exitInfo);
  };

  const recordExit = (info) => {
    if (exitInfo !== null) return;
    exitInfo = info;
    resolveExited(info);
    if (info.error) {
      markClosed();
    } else {
      closeFallbackTimer = setTimeout(markClosed, 100);
      closeFallbackTimer.unref?.();
    }
  };

  child.once('error', (err) => {
    spawnError = err;
    recordExit({ code: null, signal: null, error: err });
  });
  child.once('exit', (code, signal) => {
    recordExit({ code, signal, error: null });
  });
  child.once('close', (code, signal) => {
    recordExit({ code, signal, error: null });
    markClosed();
  });

  const formatDiagnostics = (reason) => {
    const stdoutTail = stdoutBuf.toString().trim();
    const stderrTail = stderrBuf.toString().trim();
    const parts = [reason];
    if (spawnError) parts.push(`spawnError=${spawnError.message}`);
    if (exitInfo) parts.push(`code=${exitInfo.code} signal=${exitInfo.signal}`);
    if (stderrTail) parts.push(`stderr tail:\n${stderrTail}`);
    if (stdoutTail) parts.push(`stdout tail:\n${stdoutTail}`);
    return parts.join('\n');
  };

  const stop = async () => {
    if (exitInfo !== null || child.exitCode !== null || child.signalCode !== null) {
      await closed;
      return;
    }
    const timer = setTimeout(() => {
      try { child.kill('SIGKILL'); } catch {}
    }, 2000);
    timer.unref?.();
    try { child.kill('SIGTERM'); } catch {}
    try {
      await closed;
    } finally {
      clearTimeout(timer);
    }
  };

  if (t && typeof t.after === 'function') {
    t.after(stop);
  }

  return {
    child,
    get pid() { return child.pid; },
    get exitInfo() { return exitInfo; },
    exited,
    closed,
    stdoutTail: () => stdoutBuf.toString(),
    stderrTail: () => stderrBuf.toString(),
    formatDiagnostics,
    stop,
  };
}

function readLanGateRuntime(runtimePath) {
  try {
    return JSON.parse(fs.readFileSync(runtimePath, 'utf8'));
  } catch (err) {
    if (err && (err.code === 'ENOENT' || err instanceof SyntaxError)) {
      return null;
    }
    throw err;
  }
}

async function waitForLanGateRuntime(managed, runtimePath, {
  requireHostedPort = true,
  label = requireHostedPort ? 'both gateway listeners' : 'lan-gate listener',
  timeoutMs = 5000,
} = {}) {
  const ac = new AbortController();
  const abortOnExit = () => {
    if (!ac.signal.aborted) {
      ac.abort(new Error(managed.formatDiagnostics(`${label}: lan-gate-server exited prematurely`)));
    }
  };
  managed.closed.then(abortOnExit);

  let ports = null;
  try {
    await waitFor(() => {
      if (managed.exitInfo !== null) return false;
      const parsed = readLanGateRuntime(runtimePath);
      if (!parsed || parsed.pid !== managed.pid || !(parsed.port > 0)) return false;
      if (requireHostedPort && !(parsed.hostedPort > 0)) return false;
      if (managed.exitInfo !== null) return false;
      ports = parsed;
      return true;
    }, label, timeoutMs, { signal: ac.signal });
  } catch (err) {
    if (ac.signal.aborted) {
      throw ac.signal.reason;
    }
    if (managed.exitInfo !== null) {
      await managed.closed;
      throw new Error(managed.formatDiagnostics(`${label}: lan-gate-server exited prematurely`));
    }
    throw new Error(managed.formatDiagnostics(err instanceof Error ? err.message : String(err)), { cause: err });
  } finally {
    if (!ac.signal.aborted) ac.abort();
  }
  if (managed.exitInfo !== null) {
    await managed.closed;
    throw new Error(managed.formatDiagnostics(`${label}: lan-gate-server exited prematurely`));
  }
  return ports;
}

function startManagedLanGate(t, envOverrides) {
  return spawnManagedChild(t, process.execPath, [LAN_GATE_SCRIPT], {
    env: {
      ...process.env,
      LAN_GATE_PORT: '0',
      LAN_GATE_HOST: '127.0.0.1',
      LAN_GATE_HOSTED_PORT: '0',
      LAN_GATE_HOSTED_ENABLED: '1',
      LAN_GATE_NO_BROWSER: '1',
      ...envOverrides,
    },
  });
}

async function httpRequest(baseUrl, method, urlPath, { headers = {}, cookie, body, sendOrigin = true } = {}) {
  const target = new URL(urlPath, baseUrl);
  const payload = body !== undefined ? JSON.stringify(body) : undefined;
  const reqHeaders = { ...headers };
  if (cookie) reqHeaders.cookie = cookie;
  if (payload !== undefined) {
    reqHeaders['content-type'] = 'application/json';
    reqHeaders['content-length'] = String(Buffer.byteLength(payload));
    if (sendOrigin !== false && !reqHeaders.origin) reqHeaders.origin = baseUrl;
  }
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        hostname: target.hostname,
        port: Number(target.port),
        path: target.pathname + target.search,
        method,
        headers: reqHeaders,
        agent: false,
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('error', reject);
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          const setCookies = res.headers['set-cookie'] ?? [];
          let json = null;
          try {
            json = text ? JSON.parse(text) : null;
          } catch {
            json = null;
          }
          resolve({ status: res.statusCode ?? 0, headers: res.headers, setCookies, text, json });
        });
      },
    );
    req.setTimeout(5000, () => req.destroy(new Error(`timeout: ${method} ${urlPath}`)));
    req.on('error', reject);
    if (payload !== undefined) req.write(payload);
    req.end();
  });
}

describe('Cross-Package Self-Hosted PWA Tunnel E2E (gateway-server <-> PeerEngine <-> lan-gate)', () => {
  test('Full stack: external unconfigured guidance -> live wildcard activation -> QR ticket -> cookie/header strip -> WS echo -> custom subdomain', { timeout: 25_000 }, async (t) => {
    const cleanup = createCleanupStack(t);
    const tmpRoot = makeTmpDir('zr-cross-pwa-e2e-');
    cleanup.rmTempDir(tmpRoot);
    const gwDataDir = path.join(tmpRoot, 'gw-data');
    const pluginHome = path.join(tmpRoot, 'plugin-home');
    fs.mkdirSync(gwDataDir, { recursive: true });
    fs.mkdirSync(pluginHome, { recursive: true });

    const hostedSecret = crypto.randomBytes(24).toString('hex');
    const relaySecret = crypto.randomBytes(24).toString('hex');

    let manager = null;
    const observedUpstream = [];
    const upstreamWss = new WebSocketServer({ noServer: true });
    const upstreamServer = http.createServer((req, res) => {
      if (req.url === '/_dsh/zen-remote/hosted/redeem-grant' && req.method === 'POST') {
        const chunks = [];
        req.on('data', (c) => chunks.push(c));
        req.on('end', () => {
          if (req.headers['x-zen-remote-hosted-secret'] !== hostedSecret) {
            res.writeHead(403, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ ok: false, reason: 'forbidden' }));
            return;
          }
          let body = {};
          try {
            body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
          } catch {}
          Promise.resolve(
            manager?.redeemGrant(
              typeof body.grant === 'string' ? body.grant : '',
              typeof body.routeId === 'string' ? body.routeId : undefined,
            ),
          )
            .then((out) => {
              const ok = Boolean(out && out.ok);
              res.writeHead(ok ? 200 : 403, { 'content-type': 'application/json' });
              res.end(JSON.stringify(out ?? { ok: false, reason: 'not-ready' }));
            })
            .catch(() => {
              res.writeHead(403, { 'content-type': 'application/json' });
              res.end(JSON.stringify({ ok: false, reason: 'error' }));
            });
        });
        return;
      }
      observedUpstream.push({
        method: req.method,
        url: req.url,
        headers: req.headers,
      });
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        ok: true,
        method: req.method,
        url: req.url,
        via: req.headers['x-zen-remote-via'] ?? null,
        cookie: req.headers.cookie ?? '',
        spoofedHeader: req.headers['x-zen-remote-user'] ?? null,
        xfp: req.headers['x-forwarded-proto'] ?? null,
      }));
    });
    upstreamServer.on('upgrade', (req, socket, head) => {
      upstreamWss.handleUpgrade(req, socket, head, (ws) => {
        ws.on('message', (data) => ws.send(`dsh-ws:${data.toString('utf8')}`));
      });
    });
    upstreamServer.listen(0, '127.0.0.1');
    await once(upstreamServer, 'listening');
    const upstreamPort = upstreamServer.address().port;
    cleanup.add(() => {
      for (const c of upstreamWss.clients) c.terminate();
      upstreamWss.close();
      upstreamServer.closeAllConnections?.();
      return new Promise((resolve) => upstreamServer.close(() => resolve()));
    });

    const gw = await startGateway({
      port: 0,
      udpAltPort: 0,
      dataDir: gwDataDir,
      certDir: path.join(gwDataDir, 'certs'),
      adminUser: ADMIN_EMAIL,
      adminPassword: ADMIN_PASSWORD,
      allowSignup: false,
      maxNetworksPerUser: 5,
      defaultMaxPeers: 8,
      relayRateKbps: 10240,
      publicUrl: 'https://zr.local',
    });

    cleanup.add(() => gw.close());
    const lanChild = startManagedLanGate(null, {
      DSH_HOME: pluginHome,
      LAN_GATE_TARGET_PORT: String(upstreamPort),
      LAN_GATE_RELAY_SECRET: relaySecret,
      LAN_GATE_HOSTED_SECRET: hostedSecret,
      LAN_GATE_HOSTED_AUTO_APPROVE_SAME_ACCOUNT: 'true',
      LAN_GATE_HOSTED_GRANT_VERIFY_URL: `http://127.0.0.1:${upstreamPort}/_dsh/zen-remote/hosted/redeem-grant`,
    });
    cleanup.add(() => lanChild.stop());
    let wsClient = null;
    let peerEngine = null;
    let splice = null;
    const relayPool = createRelayPool({
      stateFile: path.join(pluginHome, 'zen-remote-state.json'),
      skipPersistedServers: true,
    });

    try {
      const runtimePath = path.join(pluginHome, 'lan-gate-runtime.json');
      const { port: lanPort, hostedPort: hostedLoopPort } = await waitForLanGateRuntime(
        lanChild,
        runtimePath,
        { requireHostedPort: true, label: 'both gateway listeners' },
      );

      const login = await httpRequest(gw.base, 'POST', '/api/v1/auth/login', {
        body: { email: ADMIN_EMAIL, password: ADMIN_PASSWORD },
      });
      assert.equal(login.status, 200);
      const adminCookie = login.setCookies[0].split(';', 1)[0];

      const netRes = await httpRequest(gw.base, 'POST', '/api/v1/networks', {
        cookie: adminCookie,
        body: { name: 'Cross E2E Net', admissionMode: 'both', maxPeers: 8 },
      });
      assert.equal(netRes.status, 200);
      const rotRes = await httpRequest(gw.base, 'POST', `/api/v1/networks/${netRes.json.data.id}/rotate-key`, {
        cookie: adminCookie,
        body: { inviteMaxUses: 8, inviteTtlHours: 1 },
      });
      const network = rotRes.json.data;

      const identity = ensurePeerIdentity(path.join(pluginHome, 'zen-remote-state.json'));
      const routeId = deriveHostedRouteId(network.id, identity.nodeId);

      let guidance = null;
      splice = new HostedSpliceClient({
        getHostedPort: () => hostedLoopPort,
        getHostedSecret: () => hostedSecret,
        sendFrame: (buf) => peerEngine.sendHostedFrame(buf),
      });

      peerEngine = createPeerEngine({
        stateFile: path.join(pluginHome, 'zen-remote-state.json'),
        identity,
        relayPool,
        relayHandler: () => undefined,
        relaySecret: () => relaySecret,
        serverName: () => 'Cross-E2E-Desktop',
        onHostedFrame: (buf) => splice.handleFrame(buf),
        onHostedGuidance: (g) => {
          guidance = g;
        },
        onHostedUpdated: () => {
          void manager.syncNow();
        },
      });

      manager = new HostedPwaManager({
        dshHome: pluginHome,
        identity,
        getContext: () => peerEngine.hostedContext(),
        getLocalGatewayPort: () => lanPort,
        getHostedSecret: () => hostedSecret,
        allowedModes: ['gateway-tls'],
        onGuidance: (g) => {
          guidance = g;
        },
      });

      const joinRes = await peerEngine.joinNetwork(`zr-net+insecure://127.0.0.1:${gw.port}/${network.id}#${network.joinKey}`);
      assert.equal(joinRes.ok, true);
      await waitFor(() => guidance !== null && peerEngine.status().gatewayState === 'authorized', 5000);
      assert.equal(guidance.status, 'unconfigured_external');
      assert.equal(guidance.reason, 'external_domain_required');
      assert.equal(guidance.tutorialUrl, 'https://zen-remote.com/docs/gateway');

      // Enable wildcard domain via admin settings -> hosted-pwa-updated -> manager syncs readiness
      const patchRes = await httpRequest(gw.base, 'PATCH', '/api/v1/admin/settings', {
        cookie: adminCookie,
        body: { pwaTunnelEnabled: true, pwaBaseDomain: 'zr.local', pwaAllowUserSubdomain: true },
      });
      assert.equal(patchRes.status, 200);

      await waitFor(async () => {
        if (guidance?.status !== 'ready') return false;
        const st = await httpRequest(gw.base, 'GET', `/api/v1/hosted-pwa/status?routeId=${routeId}`);
        return st.status === 200 && st.json?.data?.state === 'ready';
      }, 5000);

      // Generate preapproved QR ticket on lan-gate
      const autoHost = `d-${routeId}.zr.local`;
      const ticketRes = await httpRequest(`http://127.0.0.1:${lanPort}`, 'POST', '/lan-gate/hosted/preapproved-ticket', {
        body: { name: 'iPhone 16 Pro' },
        sendOrigin: false,
      });
      assert.equal(ticketRes.status, 200);
      assert.equal(ticketRes.json.fqdn, autoHost);
      assert.ok(ticketRes.json.loginUrl.startsWith(`https://${autoHost}/lan-gate/hosted/redeem?ticket=`));
      const redeemPath = new URL(ticketRes.json.loginUrl).pathname + new URL(ticketRes.json.loginUrl).search;

      // Redeem through real gateway-server Host routing -> PeerEngine 0x5A48 -> HostedSpliceClient ZRH1P -> lan-gate
      const redeemRes = await httpRequest(gw.base, 'GET', redeemPath, {
        headers: { host: autoHost, accept: 'application/json' },
      });
      assert.equal(redeemRes.status, 200, redeemRes.text);
      const lgCookieHdr = redeemRes.setCookies.find((c) => c.startsWith('lg_device='));
      assert.ok(lgCookieHdr && lgCookieHdr.includes('Secure'), 'redeemed cookie must carry Secure over hosted ingress');
      const deviceCookie = lgCookieHdr.split(';', 1)[0];

      // Hosted security: /lan-gate/status blocked via gateway tunnel
      const adminBlocked = await httpRequest(gw.base, 'GET', '/lan-gate/status', {
        headers: { host: autoHost },
        cookie: deviceCookie,
      });
      assert.equal(adminBlocked.status, 403);
      assert.equal(adminBlocked.json?.reason, 'hosted-forbidden');

      const adminPairBlocked = await httpRequest(gw.base, 'POST', '/_dsh/zen-remote/admin/pair', {
        headers: { host: autoHost, origin: `https://${autoHost}` },
        cookie: deviceCookie,
        body: {},
      });
      assert.equal(adminPairBlocked.status, 403);
      assert.equal(adminPairBlocked.json?.reason, 'hosted-forbidden');

      // Mobile info-card remote switch route passes through self-hosted PWA tunnel
      const sharesGet = await httpRequest(gw.base, 'GET', '/_dsh/zen-remote/admin/shares', {
        headers: { host: autoHost },
        cookie: deviceCookie,
      });
      assert.equal(sharesGet.status, 200, sharesGet.text);
      assert.equal(sharesGet.json?.url, '/_dsh/zen-remote/admin/shares');
      assert.equal(observedUpstream.at(-1)?.headers['x-zen-remote-via'], 'gateway');

      const sharesPost = await httpRequest(gw.base, 'POST', '/_dsh/zen-remote/admin/shares', {
        headers: { host: autoHost, origin: `https://${autoHost}` },
        cookie: deviceCookie,
        body: { action: 'share', sessionId: 's-e2e' },
      });
      assert.equal(sharesPost.status, 200, sharesPost.text);
      assert.equal(observedUpstream.at(-1)?.method, 'POST');
      assert.equal(observedUpstream.at(-1)?.headers['x-zen-remote-via'], 'gateway');

      // Cookie & forged header stripping across real gateway -> lan-gate -> upstream
      const apiRes = await httpRequest(gw.base, 'GET', '/hello-e2e', {
        headers: {
          host: autoHost,
          'x-zen-remote-user': 'attacker',
        },
        cookie: `zr_gw_session=secret-gw; ${deviceCookie}`,
      });
      assert.equal(apiRes.status, 200, apiRes.text);
      assert.equal(apiRes.json.spoofedHeader, null);
      assert.equal(apiRes.json.xfp, 'https');
      const forwardedCookie = observedUpstream.at(-1)?.headers.cookie ?? '';
      assert.ok(!forwardedCookie.includes('zr_gw_session'), 'gateway must strip zr_gw_session');

      // Real WebSocket round-trip through full pipeline
      wsClient = new WebSocket(`ws://127.0.0.1:${gw.port}/live-ws`, {
        headers: { host: autoHost, cookie: deviceCookie },
      });
      await new Promise((resolve, reject) => {
        wsClient.once('open', resolve);
        wsClient.once('error', reject);
      });
      const echo = once(wsClient, 'message', { signal: AbortSignal.timeout(3000) });
      wsClient.send('real-full-stack');
      const wsReply = (await echo)[0].toString('utf8');
      assert.equal(wsReply, 'dsh-ws:real-full-stack');
      wsClient.close();
      wsClient = null;

      // Custom subdomain assignment -> manager updates lan-gate -> new subdomain serves, old auto returns 404
      const customPatch = await httpRequest(gw.base, 'PATCH', `/api/v1/networks/${network.id}/members/${identity.nodeId}`, {
        cookie: adminCookie,
        body: { pwaSubdomain: 'macbook' },
      });
      assert.equal(customPatch.status, 200);
      await waitFor(() => manager.assignment?.fqdn === 'macbook.zr.local', 5000);

      const customGet = await httpRequest(gw.base, 'GET', '/custom-check', {
        headers: { host: 'macbook.zr.local' },
        cookie: deviceCookie,
      });
      assert.equal(customGet.status, 200);
      assert.equal(customGet.json.url, '/custom-check');

      const oldAutoGet = await httpRequest(gw.base, 'GET', '/custom-check', {
        headers: { host: autoHost },
        cookie: deviceCookie,
      });
      assert.equal(oldAutoGet.status, 404);

      // Console-minted single-use pre-authorized grant (?grant=...) flow through custom subdomain
      const grantRes = await httpRequest(
        gw.base,
        'POST',
        `/api/v1/networks/${network.id}/members/${identity.nodeId}/pwa-grant`,
        {
          cookie: adminCookie,
          body: { autoApprove: true },
        },
      );
      assert.equal(grantRes.status, 201, grantRes.text);
      assert.equal(grantRes.json.data.fqdn, 'macbook.zr.local');
      assert.ok(grantRes.json.data.loginUrl.startsWith('https://macbook.zr.local/lan-gate/hosted/redeem?grant='));
      const grantPath = new URL(grantRes.json.data.loginUrl).pathname + new URL(grantRes.json.data.loginUrl).search;

      const grantRedeem = await httpRequest(gw.base, 'GET', grantPath, {
        headers: { host: 'macbook.zr.local' },
      });
      assert.equal(grantRedeem.status, 303, grantRedeem.text);
      assert.equal(grantRedeem.headers.location, '/');
      const grantCookieHdr = grantRedeem.setCookies.find((c) => c.startsWith('lg_device='));
      assert.ok(grantCookieHdr && grantCookieHdr.includes('Secure'), 'grant cookie must carry Secure over hosted ingress');
      const grantCookie = grantCookieHdr.split(';', 1)[0];

      const grantAuthedGet = await httpRequest(gw.base, 'GET', '/grant-e2e-check', {
        headers: { host: 'macbook.zr.local' },
        cookie: grantCookie,
      });
      assert.equal(grantAuthedGet.status, 200);
      assert.equal(grantAuthedGet.json.url, '/grant-e2e-check');

      const grantReplay = await httpRequest(gw.base, 'GET', grantPath, {
        headers: { host: 'macbook.zr.local' },
      });
      assert.equal(grantReplay.status, 403);

      // Admin runtime endpoint exposes structured UdpStunService drop/reply counters
      const runtimeRes = await httpRequest(gw.base, 'GET', '/api/v1/admin/runtime', {
        cookie: adminCookie,
      });
      assert.equal(runtimeRes.status, 200, runtimeRes.text);
      assert.ok(runtimeRes.json?.data?.udpStunStats, 'admin runtime exposes udpStunStats');
      assert.equal(typeof runtimeRes.json.data.udpStunStats.drops?.malformedJson, 'number');
    } finally {
      if (wsClient) wsClient.terminate();
      manager?.stop();
      splice?.reset();
      peerEngine?.stop();
      relayPool.stop();
    }
  });

  test('WebRTC direct upgrade via /pwa/direct/ice + /pwa/direct/signal and Road B fallback on DataChannel close', { timeout: 25_000 }, async (t) => {
    const ndc = await import('node-datachannel');
    const cleanup = createCleanupStack(t);
    const tmpRoot = makeTmpDir('zr-cross-pwa-webrtc-');
    cleanup.rmTempDir(tmpRoot);
    const gwDataDir = path.join(tmpRoot, 'gw-data');
    const pluginHome = path.join(tmpRoot, 'plugin-home');
    fs.mkdirSync(gwDataDir, { recursive: true });
    fs.mkdirSync(pluginHome, { recursive: true });

    const hostedSecret = crypto.randomBytes(24).toString('hex');
    const relaySecret = crypto.randomBytes(24).toString('hex');

    let manager = null;
    let directBridge = null;
    const upstreamServer = http.createServer((req, res) => {
      if (req.url === '/_dsh/zen-remote/hosted/direct-signal' && req.method === 'POST') {
        const chunks = [];
        req.on('data', (c) => chunks.push(c));
        req.on('end', () => {
          if (req.headers['x-zen-remote-hosted-secret'] !== hostedSecret) {
            res.writeHead(403, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ ok: false, reason: 'forbidden' }));
            return;
          }
          let body = {};
          try { body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'); } catch {}
          Promise.resolve(directBridge.handleSignal({
            deviceId: typeof body.deviceId === 'string' ? body.deviceId : 'web',
            offerSdp: typeof body.offerSdp === 'string' ? body.offerSdp : '',
            offerType: typeof body.offerType === 'string' ? body.offerType : 'offer',
            stunServers: Array.isArray(body.stunServers) ? body.stunServers : [],
          }))
            .then((out) => {
              res.writeHead(out.ok ? 200 : 503, { 'content-type': 'application/json' });
              res.end(JSON.stringify(out));
            })
            .catch(() => {
              res.writeHead(500, { 'content-type': 'application/json' });
              res.end(JSON.stringify({ ok: false, reason: 'signal-error' }));
            });
        });
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        ok: true,
        url: req.url,
        via: req.headers['x-zen-remote-via'] ?? null,
      }));
    });
    upstreamServer.listen(0, '127.0.0.1');
    await once(upstreamServer, 'listening');
    const upstreamPort = upstreamServer.address().port;
    cleanup.add(() => {
      upstreamServer.closeAllConnections?.();
      return new Promise((resolve) => upstreamServer.close(() => resolve()));
    });

    directBridge = new HostedDirectBridge({
      getTargetPort: () => upstreamPort,
      getIceServers: () => [],
      gatherTimeoutMs: 1500,
    });
    assert.equal(await directBridge.isAvailable(), true);
    cleanup.add(() => directBridge.close());

    const gw = await startGateway({
      port: 0,
      udpAltPort: 0,
      dataDir: gwDataDir,
      certDir: path.join(gwDataDir, 'certs'),
      adminUser: ADMIN_EMAIL,
      adminPassword: ADMIN_PASSWORD,
      allowSignup: false,
      maxNetworksPerUser: 5,
      defaultMaxPeers: 8,
      relayRateKbps: 10240,
      publicUrl: 'https://zr.local',
    });
    cleanup.add(() => gw.close());

    const lanChild = startManagedLanGate(null, {
      DSH_HOME: pluginHome,
      LAN_GATE_TARGET_PORT: String(upstreamPort),
      LAN_GATE_RELAY_SECRET: relaySecret,
      LAN_GATE_HOSTED_SECRET: hostedSecret,
      LAN_GATE_HOSTED_AUTO_APPROVE_SAME_ACCOUNT: 'true',
    });
    cleanup.add(() => lanChild.stop());

    let peerEngine = null;
    let splice = null;
    let clientPc = null;
    const relayPool = createRelayPool({
      stateFile: path.join(pluginHome, 'zen-remote-state.json'),
      skipPersistedServers: true,
    });

    try {
      const runtimePath = path.join(pluginHome, 'lan-gate-runtime.json');
      const { port: lanPort, hostedPort: hostedLoopPort } = await waitForLanGateRuntime(
        lanChild,
        runtimePath,
        { requireHostedPort: true, label: 'both gateway listeners' },
      );

      const login = await httpRequest(gw.base, 'POST', '/api/v1/auth/login', {
        body: { email: ADMIN_EMAIL, password: ADMIN_PASSWORD },
      });
      assert.equal(login.status, 200);
      const adminCookie = login.setCookies[0].split(';', 1)[0];

      const netRes = await httpRequest(gw.base, 'POST', '/api/v1/networks', {
        cookie: adminCookie,
        body: { name: 'WebRTC E2E Net', admissionMode: 'both', maxPeers: 8 },
      });
      assert.equal(netRes.status, 200);
      const rotRes = await httpRequest(gw.base, 'POST', `/api/v1/networks/${netRes.json.data.id}/rotate-key`, {
        cookie: adminCookie,
        body: { inviteMaxUses: 8, inviteTtlHours: 1 },
      });
      const network = rotRes.json.data;
      const identity = ensurePeerIdentity(path.join(pluginHome, 'zen-remote-state.json'));
      const routeId = deriveHostedRouteId(network.id, identity.nodeId);

      let guidance = null;
      splice = new HostedSpliceClient({
        getHostedPort: () => hostedLoopPort,
        getHostedSecret: () => hostedSecret,
        sendFrame: (buf) => peerEngine.sendHostedFrame(buf),
      });
      peerEngine = createPeerEngine({
        stateFile: path.join(pluginHome, 'zen-remote-state.json'),
        identity,
        relayPool,
        relayHandler: () => undefined,
        relaySecret: () => relaySecret,
        serverName: () => 'WebRTC-E2E-Desktop',
        onHostedFrame: (buf) => splice.handleFrame(buf),
        onHostedGuidance: (g) => { guidance = g; },
        onHostedUpdated: () => { void manager.syncNow(); },
      });
      manager = new HostedPwaManager({
        dshHome: pluginHome,
        identity,
        getContext: () => peerEngine.hostedContext(),
        getLocalGatewayPort: () => lanPort,
        getHostedSecret: () => hostedSecret,
        allowedModes: ['gateway-tls'],
        onGuidance: (g) => { guidance = g; },
      });

      const joinRes = await peerEngine.joinNetwork(`zr-net+insecure://127.0.0.1:${gw.port}/${network.id}#${network.joinKey}`);
      assert.equal(joinRes.ok, true);
      await waitFor(() => peerEngine.status().gatewayState === 'authorized', 5000);

      const patchRes = await httpRequest(gw.base, 'PATCH', '/api/v1/admin/settings', {
        cookie: adminCookie,
        body: { pwaTunnelEnabled: true, pwaBaseDomain: 'zr.local', pwaAllowUserSubdomain: true },
      });
      assert.equal(patchRes.status, 200);
      await waitFor(() => guidance?.status === 'ready', 5000);

      const autoHost = `d-${routeId}.zr.local`;
      const ticketRes = await httpRequest(`http://127.0.0.1:${lanPort}`, 'POST', '/lan-gate/hosted/preapproved-ticket', {
        body: { name: 'WebRTC Phone' },
        sendOrigin: false,
      });
      assert.equal(ticketRes.status, 200);
      const redeemPath = new URL(ticketRes.json.loginUrl).pathname + new URL(ticketRes.json.loginUrl).search;
      const redeemRes = await httpRequest(gw.base, 'GET', redeemPath, {
        headers: { host: autoHost, accept: 'application/json' },
      });
      assert.equal(redeemRes.status, 200, redeemRes.text);
      const deviceCookie = redeemRes.setCookies.find((c) => c.startsWith('lg_device=')).split(';', 1)[0];

      // 1. Fetch /pwa/direct/ice through the live gateway tunnel
      const iceRes = await httpRequest(gw.base, 'GET', '/pwa/direct/ice', {
        headers: { host: autoHost },
        cookie: deviceCookie,
      });
      assert.equal(iceRes.status, 200, iceRes.text);
      assert.equal(iceRes.json?.ok, true);
      assert.ok(Array.isArray(iceRes.json?.iceServers));

      // 2. Create real node-datachannel PeerConnection + DataChannel and signal via /pwa/direct/signal
      clientPc = new ndc.PeerConnection('e2e-mobile', { iceServers: [] });
      let offerSdp = '';
      const offerReady = new Promise((resolve) => {
        clientPc.onLocalDescription((sdp) => { offerSdp = sdp; });
        clientPc.onGatheringStateChange((state) => {
          if (state === 'complete' && offerSdp) resolve(offerSdp);
        });
      });
      const dc = clientPc.createDataChannel('zr-direct-v1');
      const dcOpen = new Promise((resolve) => { dc.onOpen(() => resolve()); });
      const dcMessages = [];
      const waiters = [];
      dc.onMessage((raw) => {
        const msg = JSON.parse(typeof raw === 'string' ? raw : Buffer.from(raw).toString('utf8'));
        const idx = waiters.findIndex((w) => w.pred(msg));
        if (idx >= 0) waiters.splice(idx, 1)[0].resolve(msg);
        else dcMessages.push(msg);
      });
      const waitDcMsg = (pred, ms = 4000) => new Promise((resolve, reject) => {
        const idx = dcMessages.findIndex(pred);
        if (idx >= 0) { resolve(dcMessages.splice(idx, 1)[0]); return; }
        const timer = setTimeout(() => reject(new Error('dc msg timeout')), ms);
        waiters.push({ pred, resolve: (m) => { clearTimeout(timer); resolve(m); } });
      });

      let offerWatchdog = null;
      const sdp = await Promise.race([
        offerReady,
        new Promise((_, reject) => { offerWatchdog = setTimeout(() => reject(new Error('offer timeout')), 4000); }),
      ]).finally(() => clearTimeout(offerWatchdog));
      const sigRes = await httpRequest(gw.base, 'POST', '/pwa/direct/signal', {
        headers: { host: autoHost, origin: `https://${autoHost}` },
        cookie: deviceCookie,
        body: { offerSdp: sdp, offerType: 'offer' },
      });
      assert.equal(sigRes.status, 200, sigRes.text);
      assert.equal(sigRes.json?.ok, true);
      assert.ok(sigRes.json?.answerSdp);

      clientPc.setRemoteDescription(sigRes.json.answerSdp, sigRes.json.answerType || 'answer');
      for (const c of sigRes.json.candidates ?? []) {
        try { clientPc.addRemoteCandidate(c.candidate, c.mid || '0'); } catch {}
      }
      let dcOpenWatchdog = null;
      await Promise.race([
        dcOpen,
        new Promise((_, reject) => { dcOpenWatchdog = setTimeout(() => reject(new Error('dc open timeout')), 5000); }),
      ]).finally(() => clearTimeout(dcOpenWatchdog));

      // 3. Direct HTTP request over WebRTC DataChannel
      dc.sendMessage(JSON.stringify({ t: 'req', id: 'req-e2e-1', method: 'GET', path: '/direct-e2e-check' }));
      const resMeta = await waitDcMsg((m) => m.t === 'res' && m.id === 'req-e2e-1');
      assert.equal(resMeta.status, 200);
      const chunks = [];
      for (;;) {
        const frame = await waitDcMsg((m) => (m.t === 'resChunk' || m.t === 'resEnd') && m.id === 'req-e2e-1');
        if (frame.t === 'resChunk' && frame.dataB64) chunks.push(Buffer.from(frame.dataB64, 'base64'));
        if (frame.t === 'resEnd') break;
      }
      const directBody = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      assert.equal(directBody.url, '/direct-e2e-check');
      assert.ok(directBridge.stats().directRequests >= 1);

      // 4. Close DataChannel -> bridge records dcClosed and Road B tunnel continues serving HTTP
      dc.close();
      // Keep the transport alive until the remote data-channel close is observable.
      await waitFor(() => directBridge.stats().dcClosed >= 1, 5000);
      clientPc.close();
      clientPc = null;

      const roadBRes = await httpRequest(gw.base, 'GET', '/road-b-fallback-check', {
        headers: { host: autoHost },
        cookie: deviceCookie,
      });
      assert.equal(roadBRes.status, 200, roadBRes.text);
      assert.equal(roadBRes.json?.url, '/road-b-fallback-check');
      assert.equal(roadBRes.json?.via, 'gateway');
    } finally {
      try { clientPc?.close(); } catch {}
      try { directBridge?.close(); } catch {}
      try { ndc.cleanup?.(); } catch {}
      manager?.stop();
      splice?.reset();
      peerEngine?.stop();
      relayPool.stop();
    }
  });

  test('WebRTC direct pure srflx upgrade via real gateway UdpStunService and Road B fallback on DataChannel close', { timeout: 25_000 }, async (t) => {
    const ndc = await import('node-datachannel');
    const cleanup = createCleanupStack(t);
    const tmpRoot = makeTmpDir('zr-cross-pwa-webrtc-srflx-');
    cleanup.rmTempDir(tmpRoot);
    const gwDataDir = path.join(tmpRoot, 'gw-data');
    const pluginHome = path.join(tmpRoot, 'plugin-home');
    fs.mkdirSync(gwDataDir, { recursive: true });
    fs.mkdirSync(pluginHome, { recursive: true });

    const stripHostCandidatesFromSdp = (sdp) => {
      const eol = sdp.includes('\r\n') ? '\r\n' : '\n';
      return sdp
        .split(/\r?\n/)
        .filter((line) => !/^a=candidate:/i.test(line) || /\btyp\s+srflx\b/i.test(line))
        .join(eol);
    };
    const countSrflxCandidatesInSdp = (sdp) =>
      sdp.split(/\r?\n/).filter((line) => /^a=candidate:/i.test(line) && /\btyp\s+srflx\b/i.test(line)).length;
    const filterSrflxCandidates = (candidates) =>
      candidates.filter((c) => typeof c?.candidate === 'string' && /\btyp\s+srflx\b/i.test(c.candidate));
    const extractSrflxEndpoints = (sdp, candidates) => {
      const endpoints = new Set();
      const lines = [
        ...sdp.split(/\r?\n/).filter((line) => /^a=candidate:/i.test(line)),
        ...candidates.map((c) => c?.candidate ?? ''),
      ];
      for (const line of lines) {
        const match = /\bUDP\s+\d+\s+(\S+)\s+(\d+)\s+typ\s+srflx\b/i.exec(line);
        if (match) endpoints.add(`${match[1]}:${match[2]}`);
      }
      return endpoints;
    };

    const hostedSecret = crypto.randomBytes(24).toString('hex');
    const relaySecret = crypto.randomBytes(24).toString('hex');

    let manager = null;
    let directBridge = null;
    let forwardedCandidates;
    const upstreamServer = http.createServer((req, res) => {
      if (req.url === '/_dsh/zen-remote/hosted/direct-signal' && req.method === 'POST') {
        const chunks = [];
        req.on('data', (c) => chunks.push(c));
        req.on('end', () => {
          if (req.headers['x-zen-remote-hosted-secret'] !== hostedSecret) {
            res.writeHead(403, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ ok: false, reason: 'forbidden' }));
            return;
          }
          let body = {};
          try { body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'); } catch {}
          forwardedCandidates = body.candidates;
          Promise.resolve(directBridge.handleSignal({
            deviceId: typeof body.deviceId === 'string' ? body.deviceId : 'web',
            offerSdp: typeof body.offerSdp === 'string' ? body.offerSdp : '',
            offerType: typeof body.offerType === 'string' ? body.offerType : 'offer',
            candidates: Array.isArray(body.candidates) ? body.candidates : [],
            stunServers: Array.isArray(body.stunServers) ? body.stunServers : [],
          }))
            .then((out) => {
              res.writeHead(out.ok ? 200 : 503, { 'content-type': 'application/json' });
              res.end(JSON.stringify(out));
            })
            .catch(() => {
              res.writeHead(500, { 'content-type': 'application/json' });
              res.end(JSON.stringify({ ok: false, reason: 'signal-error' }));
            });
        });
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        ok: true,
        url: req.url,
        via: req.headers['x-zen-remote-via'] ?? null,
      }));
    });
    upstreamServer.listen(0, '127.0.0.1');
    await once(upstreamServer, 'listening');
    const upstreamPort = upstreamServer.address().port;
    cleanup.add(() => {
      upstreamServer.closeAllConnections?.();
      return new Promise((resolve) => upstreamServer.close(() => resolve()));
    });

    const gw = await startGateway({
      port: 0,
      udpAltPort: 0,
      dataDir: gwDataDir,
      certDir: path.join(gwDataDir, 'certs'),
      adminUser: ADMIN_EMAIL,
      adminPassword: ADMIN_PASSWORD,
      allowSignup: false,
      maxNetworksPerUser: 5,
      defaultMaxPeers: 8,
      relayRateKbps: 10240,
      publicUrl: 'https://zr.local',
      publicStunHost: '127.0.0.1',
    });
    cleanup.add(() => gw.close());

    const expectedStunUrl = `stun:127.0.0.1:${gw.udpPorts.primaryPort}`;
    directBridge = new HostedDirectBridge({
      getTargetPort: () => upstreamPort,
      getStunServers: () => manager?.assignment?.stunServers ?? [],
      gatherTimeoutMs: 2500,
    });
    assert.equal(await directBridge.isAvailable(), true);
    cleanup.add(() => directBridge.close());

    const lanChild = startManagedLanGate(null, {
      DSH_HOME: pluginHome,
      LAN_GATE_TARGET_PORT: String(upstreamPort),
      LAN_GATE_RELAY_SECRET: relaySecret,
      LAN_GATE_HOSTED_SECRET: hostedSecret,
      LAN_GATE_HOSTED_AUTO_APPROVE_SAME_ACCOUNT: 'true',
    });
    cleanup.add(() => lanChild.stop());

    let peerEngine = null;
    let splice = null;
    let clientPc = null;
    let dc = null;
    const relayPool = createRelayPool({
      stateFile: path.join(pluginHome, 'zen-remote-state.json'),
      skipPersistedServers: true,
    });

    try {
      const runtimePath = path.join(pluginHome, 'lan-gate-runtime.json');
      const { port: lanPort, hostedPort: hostedLoopPort } = await waitForLanGateRuntime(
        lanChild,
        runtimePath,
        { requireHostedPort: true, label: 'both gateway listeners' },
      );

      const login = await httpRequest(gw.base, 'POST', '/api/v1/auth/login', {
        body: { email: ADMIN_EMAIL, password: ADMIN_PASSWORD },
      });
      assert.equal(login.status, 200);
      const adminCookie = login.setCookies[0].split(';', 1)[0];

      const netRes = await httpRequest(gw.base, 'POST', '/api/v1/networks', {
        cookie: adminCookie,
        body: { name: 'WebRTC srflx E2E Net', admissionMode: 'both', maxPeers: 8 },
      });
      assert.equal(netRes.status, 200);
      const rotRes = await httpRequest(gw.base, 'POST', `/api/v1/networks/${netRes.json.data.id}/rotate-key`, {
        cookie: adminCookie,
        body: { inviteMaxUses: 8, inviteTtlHours: 1 },
      });
      const network = rotRes.json.data;
      const identity = ensurePeerIdentity(path.join(pluginHome, 'zen-remote-state.json'));
      const routeId = deriveHostedRouteId(network.id, identity.nodeId);

      let guidance = null;
      splice = new HostedSpliceClient({
        getHostedPort: () => hostedLoopPort,
        getHostedSecret: () => hostedSecret,
        sendFrame: (buf) => peerEngine.sendHostedFrame(buf),
      });
      peerEngine = createPeerEngine({
        stateFile: path.join(pluginHome, 'zen-remote-state.json'),
        identity,
        relayPool,
        relayHandler: () => undefined,
        relaySecret: () => relaySecret,
        serverName: () => 'WebRTC-srflx-E2E-Desktop',
        onHostedFrame: (buf) => splice.handleFrame(buf),
        onHostedGuidance: (g) => { guidance = g; },
        onHostedUpdated: () => { void manager.syncNow(); },
      });
      manager = new HostedPwaManager({
        dshHome: pluginHome,
        identity,
        getContext: () => peerEngine.hostedContext(),
        getLocalGatewayPort: () => lanPort,
        getHostedSecret: () => hostedSecret,
        allowedModes: ['gateway-tls'],
        onGuidance: (g) => { guidance = g; },
      });

      const joinRes = await peerEngine.joinNetwork(`zr-net+insecure://127.0.0.1:${gw.port}/${network.id}#${network.joinKey}`);
      assert.equal(joinRes.ok, true);
      await waitFor(() => peerEngine.status().gatewayState === 'authorized', 5000);

      const patchRes = await httpRequest(gw.base, 'PATCH', '/api/v1/admin/settings', {
        cookie: adminCookie,
        body: { pwaTunnelEnabled: true, pwaBaseDomain: 'zr.local', pwaAllowUserSubdomain: true },
      });
      assert.equal(patchRes.status, 200);
      await waitFor(() => guidance?.status === 'ready', 5000);

      const autoHost = `d-${routeId}.zr.local`;
      const ticketRes = await httpRequest(`http://127.0.0.1:${lanPort}`, 'POST', '/lan-gate/hosted/preapproved-ticket', {
        body: { name: 'WebRTC srflx Phone' },
        sendOrigin: false,
      });
      assert.equal(ticketRes.status, 200);
      const redeemPath = new URL(ticketRes.json.loginUrl).pathname + new URL(ticketRes.json.loginUrl).search;
      const redeemRes = await httpRequest(gw.base, 'GET', redeemPath, {
        headers: { host: autoHost, accept: 'application/json' },
      });
      assert.equal(redeemRes.status, 200, redeemRes.text);
      const deviceCookie = redeemRes.setCookies.find((c) => c.startsWith('lg_device=')).split(';', 1)[0];

      // 1. Fetch /pwa/direct/ice through the live gateway tunnel
      const iceRes = await httpRequest(gw.base, 'GET', '/pwa/direct/ice', {
        headers: { host: autoHost },
        cookie: deviceCookie,
      });
      assert.equal(iceRes.status, 200, iceRes.text);
      assert.equal(iceRes.json?.ok, true);
      assert.ok(Array.isArray(iceRes.json?.iceServers));
      assert.ok(Array.isArray(iceRes.json?.stunServers));
      assert.ok(
        iceRes.json.stunServers.includes(expectedStunUrl),
        `expected /pwa/direct/ice stunServers to include ${expectedStunUrl}, got ${JSON.stringify(iceRes.json.stunServers)}`,
      );
      assert.ok(
        manager?.assignment?.stunServers?.includes(expectedStunUrl),
        `expected manager.assignment.stunServers to include ${expectedStunUrl}, got ${JSON.stringify(manager?.assignment?.stunServers)}`,
      );

      // 2. Create real node-datachannel PeerConnection + DataChannel using gateway-delivered stunServers
      clientPc = new ndc.PeerConnection('e2e-mobile-srflx', { iceServers: iceRes.json.stunServers });
      const clientCands = [];
      let offerSdp = '';
      clientPc.onLocalCandidate((cand, mid) => clientCands.push({ candidate: cand, sdpMid: mid }));
      clientPc.onLocalDescription((sdp) => { offerSdp = sdp; });
      dc = clientPc.createDataChannel('zr-direct-v1');
      const dcOpen = new Promise((resolve) => { dc.onOpen(() => resolve()); });
      const dcMessages = [];
      const waiters = [];
      dc.onMessage((raw) => {
        const msg = JSON.parse(typeof raw === 'string' ? raw : Buffer.from(raw).toString('utf8'));
        const idx = waiters.findIndex((w) => w.pred(msg));
        if (idx >= 0) waiters.splice(idx, 1)[0].resolve(msg);
        else dcMessages.push(msg);
      });
      const waitDcMsg = (pred, ms = 4000) => new Promise((resolve, reject) => {
        const idx = dcMessages.findIndex(pred);
        if (idx >= 0) { resolve(dcMessages.splice(idx, 1)[0]); return; }
        const timer = setTimeout(() => reject(new Error('dc msg timeout')), ms);
        waiters.push({ pred, resolve: (m) => { clearTimeout(timer); resolve(m); } });
      });

      await waitFor(
        () => Boolean(
          offerSdp &&
          (countSrflxCandidatesInSdp(offerSdp) > 0 || filterSrflxCandidates(clientCands).length > 0),
        ),
        5000,
      );

      const srflxOfferSdp = stripHostCandidatesFromSdp(offerSdp);
      const clientSrflxCands = filterSrflxCandidates(clientCands);
      const clientSrflxEndpoints = extractSrflxEndpoints(srflxOfferSdp, clientSrflxCands);
      assert.ok(clientSrflxCands.length >= 1, 'expected client to trickle at least one typ srflx candidate');
      assert.ok(
        countSrflxCandidatesInSdp(srflxOfferSdp) + clientSrflxCands.length >= 1,
        'expected client to gather at least one typ srflx candidate from gateway UdpStunService',
      );
      assert.equal(/^a=candidate:.*\btyp\s+host\b/im.test(srflxOfferSdp), false);

      const sigRes = await httpRequest(gw.base, 'POST', '/pwa/direct/signal', {
        headers: { host: autoHost, origin: `https://${autoHost}` },
        cookie: deviceCookie,
        body: { offerSdp: srflxOfferSdp, offerType: 'offer', candidates: clientSrflxCands },
      });
      assert.equal(sigRes.status, 200, sigRes.text);
      assert.equal(sigRes.json?.ok, true);
      assert.ok(sigRes.json?.answerSdp);
      assert.deepEqual(forwardedCandidates, clientSrflxCands);

      const srflxAnswerSdp = stripHostCandidatesFromSdp(sigRes.json.answerSdp);
      const serverSrflxCands = filterSrflxCandidates(sigRes.json.candidates ?? []);
      const serverSrflxEndpoints = extractSrflxEndpoints(srflxAnswerSdp, serverSrflxCands);
      assert.ok(serverSrflxCands.length >= 1, 'expected desktop HostedDirectBridge to return at least one trickled typ srflx candidate');
      assert.ok(
        countSrflxCandidatesInSdp(srflxAnswerSdp) + serverSrflxCands.length >= 1,
        'expected desktop HostedDirectBridge to return at least one typ srflx candidate',
      );
      assert.equal(/^a=candidate:.*\btyp\s+host\b/im.test(srflxAnswerSdp), false);

      const stunStats = gw.udp.getStats();
      assert.ok(stunStats.binaryStunReplied >= 2, `expected gateway binaryStunReplied >= 2, got ${stunStats.binaryStunReplied}`);
      assert.equal(stunStats.replySendErrors, 0);
      assert.equal(stunStats.drops.invalidBinaryStun, 0);
      assert.ok(directBridge.stats().candidatesByType.srflx >= 1);
      assert.equal(directBridge.stats().remoteCandidateErrors, 0);

      clientPc.setRemoteDescription(srflxAnswerSdp, sigRes.json.answerType || 'answer');
      for (const c of serverSrflxCands) {
        clientPc.addRemoteCandidate(c.candidate, c.mid || '0');
      }
      let dcOpenWatchdog = null;
      await Promise.race([
        dcOpen,
        new Promise((_, reject) => { dcOpenWatchdog = setTimeout(() => reject(new Error('srflx dc open timeout')), 5000); }),
      ]).finally(() => clearTimeout(dcOpenWatchdog));

      assert.equal(directBridge.stats().remoteCandidateErrors, 0);
      const selectedPair = clientPc.getSelectedCandidatePair();
      assert.ok(selectedPair, 'expected selected candidate pair after DataChannel open');
      assert.equal(selectedPair.local?.type, 'srflx', `expected local selected candidate type srflx, got ${JSON.stringify(selectedPair)}`);
      assert.ok(
        selectedPair.remote?.type === 'srflx' || selectedPair.remote?.type === 'prflx',
        `expected remote selected candidate type srflx or prflx (never host), got ${JSON.stringify(selectedPair)}`,
      );
      const localEndpoint = `${selectedPair.local?.address}:${selectedPair.local?.port}`;
      const remoteEndpoint = `${selectedPair.remote?.address}:${selectedPair.remote?.port}`;
      assert.ok(
        clientSrflxEndpoints.has(localEndpoint),
        `expected local selected endpoint ${localEndpoint} in ${JSON.stringify([...clientSrflxEndpoints])}`,
      );
      assert.ok(
        serverSrflxEndpoints.has(remoteEndpoint),
        `expected remote selected endpoint ${remoteEndpoint} in ${JSON.stringify([...serverSrflxEndpoints])}`,
      );

      // 3. Direct HTTP 200 round-trip over pure srflx WebRTC DataChannel
      dc.sendMessage(JSON.stringify({ t: 'req', id: 'req-srflx-1', method: 'GET', path: '/direct-srflx-e2e-check' }));
      const resMeta = await waitDcMsg((m) => m.t === 'res' && m.id === 'req-srflx-1');
      assert.equal(resMeta.status, 200);
      const chunks = [];
      for (;;) {
        const frame = await waitDcMsg((m) => (m.t === 'resChunk' || m.t === 'resEnd') && m.id === 'req-srflx-1');
        if (frame.t === 'resChunk' && frame.dataB64) chunks.push(Buffer.from(frame.dataB64, 'base64'));
        if (frame.t === 'resEnd') break;
      }
      const directBody = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      assert.equal(directBody.url, '/direct-srflx-e2e-check');
      assert.ok(directBridge.stats().directRequests >= 1);

      // 4. Close DataChannel -> bridge records dcClosed and Road B tunnel continues serving HTTP
      dc.close();
      dc = null;
      await waitFor(() => directBridge.stats().dcClosed >= 1, 5000);

      const roadBRes = await httpRequest(gw.base, 'GET', '/road-b-srflx-fallback-check', {
        headers: { host: autoHost },
        cookie: deviceCookie,
      });
      assert.equal(roadBRes.status, 200, roadBRes.text);
      assert.equal(roadBRes.json?.url, '/road-b-srflx-fallback-check');
      assert.equal(roadBRes.json?.via, 'gateway');
    } finally {
      try { dc?.close(); } catch {}
      try { if (clientPc && clientPc.state?.() !== 'closed') clientPc.close(); } catch {}
      try { directBridge?.close(); } catch {}
      try { await gw.udp.close(); } catch {}
      try { ndc.cleanup?.(); } catch {}
      manager?.stop();
      splice?.reset();
      peerEngine?.stop();
      relayPool.stop();
    }
  });

  test('HostedPwaManager delivers gateway STUN fallback and static TURN iceServers strictly via /pwa/direct/ice and not pwaBoot HTML', { timeout: 25_000 }, async (t) => {
    const cleanup = createCleanupStack(t);
    const tmpRoot = makeTmpDir('zr-cross-ice-e2e-');
    cleanup.rmTempDir(tmpRoot);
    const gwDataDir = path.join(tmpRoot, 'gw-data');
    const pluginHome = path.join(tmpRoot, 'plugin-home');
    fs.mkdirSync(gwDataDir, { recursive: true });
    fs.mkdirSync(pluginHome, { recursive: true });

    const hostedSecret = crypto.randomBytes(24).toString('hex');
    const relaySecret = crypto.randomBytes(24).toString('hex');
    const staticIceServers = [
      {
        urls: [
          'turn:turn.example.com:3478?transport=udp',
          'turns:turn.example.com:5349?transport=tcp',
        ],
        username: 'turn-e2e-user',
        credential: 'turn-e2e-secret-value',
      },
    ];

    const upstreamServer = http.createServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end('<!doctype html><html><head></head><body><div id="root"></div></body></html>');
    });
    await new Promise((resolve) => upstreamServer.listen(0, '127.0.0.1', resolve));
    const upstreamPort = upstreamServer.address().port;
    cleanup.add(() => new Promise((resolve) => upstreamServer.close(() => resolve())));

    const gw = await startGateway({
      port: 0,
      udpAltPort: 0,
      publicUrl: 'https://gw-ice.example.test',
      dataDir: gwDataDir,
      databaseUrl: undefined,
      adminUser: ADMIN_EMAIL,
      adminPassword: ADMIN_PASSWORD,
      allowSignup: false,
      defaultMaxPeers: 8,
      maxNetworksPerUser: 3,
      relayRateKbps: 4096,
      pwaBaseDomain: 'gw-ice.example.test',
      iceServers: staticIceServers,
    });
    cleanup.add(() => gw.close());

    const loginRes = await httpRequest(gw.base, 'POST', '/api/v1/auth/login', {
      body: { email: ADMIN_EMAIL, password: ADMIN_PASSWORD },
    });
    assert.equal(loginRes.status, 200);
    const adminCookie = loginRes.setCookies[0].split(';', 1)[0];

    const netRes = await httpRequest(gw.base, 'POST', '/api/v1/networks', {
      cookie: adminCookie,
      body: { name: 'IceE2ENet', admissionMode: 'manual' },
    });
    assert.equal(netRes.status, 200);
    const network = netRes.json.data;

    const identity = ensurePeerIdentity(path.join(pluginHome, 'zen-remote-state.json'));
    await gw.store.upsertMemberJoinAttempt({
      networkId: network.id,
      nodeId: identity.nodeId,
      publicKeyHex: identity.publicKeyHex,
      name: 'Desktop Peer',
      joinKeyMatched: false,
      ip: '127.0.0.1',
    });
    await gw.store.transitionMemberStatus(network.id, identity.nodeId, 'approve');

    const lanGateProc = startManagedLanGate(null, {
      DSH_HOME: pluginHome,
      LAN_GATE_TARGET_PORT: String(upstreamPort),
      LAN_GATE_RELAY_SECRET: relaySecret,
      LAN_GATE_HOSTED_SECRET: hostedSecret,
    });
    cleanup.add(() => lanGateProc.stop());

    const runtimePath = path.join(pluginHome, 'lan-gate-runtime.json');
    const { port: lanGatePort } = await waitForLanGateRuntime(
      lanGateProc,
      runtimePath,
      { requireHostedPort: false, label: 'lan-gate listener' },
    );

    const manager = new HostedPwaManager({
      dshHome: pluginHome,
      identity,
      getContext: () => ({
        gatewayOrigin: gw.base,
        networkId: network.id,
        relayId: null,
        generation: 1,
      }),
      getLocalGatewayPort: () => lanGatePort,
      getHostedSecret: () => hostedSecret,
    });
    cleanup.add(() => manager.stop());

    const assignment = await manager.syncNow();
    assert.ok(assignment && assignment.enabled);
    const expectedStunServers = [
      `stun:gw-ice.example.test:${gw.udpPorts.primaryPort}`,
    ];
    const expectedIceServers = [{ urls: expectedStunServers }, ...staticIceServers];
    assert.deepEqual(assignment.stunServers, expectedStunServers);
    assert.deepEqual(assignment.iceServers, expectedIceServers);

    // 1. GET /pwa/direct/ice returns gateway STUN + configured TURN iceServers + stunServers with no-store, private
    const iceRes = await httpRequest(`http://127.0.0.1:${lanGatePort}`, 'GET', '/pwa/direct/ice');
    assert.equal(iceRes.status, 200, iceRes.text);
    assert.equal(iceRes.headers['cache-control'], 'no-store, private');
    assert.deepEqual(iceRes.json.iceServers, expectedIceServers);
    assert.deepEqual(iceRes.json.stunServers, expectedStunServers);

    // 2. pwaBoot HTML exposes only hasIceServers: true and never embeds TURN credentials
    const htmlRes = await httpRequest(`http://127.0.0.1:${lanGatePort}`, 'GET', '/', {
      headers: { accept: 'text/html' },
    });
    assert.equal(htmlRes.status, 200);
    assert.ok(htmlRes.text.includes('"hasIceServers":true'), 'pwaBoot must include hasIceServers: true');
    assert.ok(!htmlRes.text.includes('turn-e2e-secret-value'), 'pwaBoot must never embed TURN credentials');
    assert.ok(!htmlRes.text.includes('turn-e2e-user'), 'pwaBoot must never embed TURN usernames');
    assert.ok(!htmlRes.text.includes('"iceServers"'), 'pwaBoot must never embed raw iceServers');
  });
});

describe('E2E harness reliability helpers', () => {
  test('waitFor propagates predicate exceptions immediately and readLanGateRuntime retries ENOENT/SyntaxError', async (t) => {
    const cleanup = createCleanupStack(t);
    const tmpDir = makeTmpDir('zr-waitfor-runtime-');
    cleanup.rmTempDir(tmpDir);

    let attempts = 0;
    const startedAt = performance.now();
    await assert.rejects(
      () => waitFor(() => {
        attempts += 1;
        throw new TypeError('unexpected programming bug');
      }, 'must not swallow predicate error', 5000),
      (err) => {
        assert.ok(err instanceof TypeError);
        assert.equal(err.message, 'unexpected programming bug');
        return true;
      },
    );
    assert.equal(attempts, 1);
    assert.ok(performance.now() - startedAt < 1000, 'predicate exception should fail immediately without waiting for timeout');

    const runtimePath = path.join(tmpDir, 'lan-gate-runtime.json');
    assert.equal(readLanGateRuntime(runtimePath), null, 'ENOENT should return null for retry');
    fs.writeFileSync(runtimePath, '{"pid": 123, "port":', 'utf8');
    assert.equal(readLanGateRuntime(runtimePath), null, 'truncated JSON should return null for retry');
    fs.writeFileSync(runtimePath, JSON.stringify({ pid: 123, port: 4321, hostedPort: 5432 }), 'utf8');
    assert.deepEqual(readLanGateRuntime(runtimePath), { pid: 123, port: 4321, hostedPort: 5432 });
  });

  test('waitForLanGateRuntime fails fast with exit code and stderr tail on premature child exit', async (t) => {
    const cleanup = createCleanupStack(t);
    const tmpDir = makeTmpDir('zr-managed-child-crash-');
    cleanup.rmTempDir(tmpDir);
    const runtimePath = path.join(tmpDir, 'lan-gate-runtime.json');

    const managed = spawnManagedChild(null, process.execPath, [
      '-e',
      'console.error("fatal-startup-boom"); process.exit(42);',
    ]);
    cleanup.add(() => managed.stop());

    const startedAt = performance.now();
    await assert.rejects(
      () => waitForLanGateRuntime(managed, runtimePath, { timeoutMs: 5000 }),
      (err) => {
        assert.match(err.message, /code=42/);
        assert.match(err.message, /fatal-startup-boom/);
        return true;
      },
    );
    const elapsedMs = performance.now() - startedAt;
    assert.ok(elapsedMs < 3500, `expected fast failure on premature exit, took ${elapsedMs.toFixed(1)}ms`);
  });

  test('spawnManagedChild drains >64 KiB stdout without deadlocking and bounds retained tail', async (t) => {
    const managed = spawnManagedChild(t, process.execPath, [
      '-e',
      'process.stdout.write("A".repeat(128 * 1024) + "TAIL-MARKER");',
    ]);
    await managed.closed;
    assert.equal(managed.exitInfo?.code, 0);
    const tail = managed.stdoutTail();
    assert.ok(tail.endsWith('TAIL-MARKER'));
    assert.ok(Buffer.byteLength(tail, 'utf8') <= CHILD_LOG_TAIL_BYTES);
  });

  test('waitForLanGateRuntime rejects if child writes runtime.json and exits non-zero before stdio close', async (t) => {
    const cleanup = createCleanupStack(t);
    const tmpDir = makeTmpDir('zr-runtime-then-exit-');
    cleanup.rmTempDir(tmpDir);
    const runtimePath = path.join(tmpDir, 'lan-gate-runtime.json');

    const managed = spawnManagedChild(null, process.execPath, [
      '-e',
      [
        'const fs = require("node:fs");',
        'const { spawn } = require("node:child_process");',
        `fs.writeFileSync(${JSON.stringify(runtimePath)}, JSON.stringify({ pid: process.pid, port: 43210, hostedPort: 43211 }));`,
        // Keep inherited stdio open briefly in a grandchild so exit fires before close.
        'const keeper = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60)"], { stdio: "inherit" });',
        'keeper.unref();',
        'console.error("crash-after-runtime-write");',
        'process.exit(23);',
      ].join(' '),
    ]);
    cleanup.add(() => managed.stop());

    // Wait for exit event so exitInfo is populated while stdio close is still pending.
    await managed.exited;
    assert.equal(managed.exitInfo?.code, 23);

    await assert.rejects(
      () => waitForLanGateRuntime(managed, runtimePath, { timeoutMs: 5000 }),
      (err) => {
        assert.match(err.message, /code=23/);
        assert.match(err.message, /crash-after-runtime-write/);
        return true;
      },
    );
  });

  test('waitFor aborts promptly when options.signal fires during in-flight async predicate', async () => {
    // Polling phase abort
    {
      const ac = new AbortController();
      let resolvePending;
      const pending = new Promise((resolve) => { resolvePending = resolve; });
      const startedAt = performance.now();
      const timer = setTimeout(() => ac.abort(new Error('aborted-during-poll')), 25);
      try {
        await assert.rejects(
          () => waitFor(() => pending, 'in-flight poll', 5000, { signal: ac.signal }),
          (err) => {
            assert.equal(err.message, 'aborted-during-poll');
            return true;
          },
        );
      } finally {
        clearTimeout(timer);
        resolvePending(true);
      }
      assert.ok(performance.now() - startedAt < 1000, 'should abort promptly without waiting for predicate');
    }

    // Final evaluation phase abort (timeoutMs = 0 skips polling loop)
    {
      const ac = new AbortController();
      let rejectPending;
      const pending = new Promise((_, reject) => { rejectPending = reject; });
      const startedAt = performance.now();
      const timer = setTimeout(() => ac.abort(new Error('aborted-during-final')), 25);
      try {
        await assert.rejects(
          () => waitFor(() => pending, 'in-flight final', 0, { signal: ac.signal }),
          (err) => {
            assert.equal(err.message, 'aborted-during-final');
            return true;
          },
        );
      } finally {
        clearTimeout(timer);
        rejectPending(new Error('late-predicate-error-must-not-be-unhandled'));
      }
      assert.ok(performance.now() - startedAt < 1000, 'should abort promptly in final evaluation');
    }
  });
});
