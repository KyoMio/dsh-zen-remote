/* dsh-zen-remote · gateway same-origin enforcement regression tests */
'use strict'
const { test } = require('node:test')
const assert = require('node:assert')
const http = require('node:http')
const net = require('node:net')
const { startGateway, request, stopAll, pairDevice } = require('./util.cjs')

function startRecordingUpstream() {
  const httpRequests = []
  const wsUpgrades = []
  const server = http.createServer((req, res) => {
    const chunks = []
    req.on('data', (c) => chunks.push(c))
    req.on('end', () => {
      httpRequests.push({
        method: req.method,
        url: req.url,
        headers: { ...req.headers },
        body: Buffer.concat(chunks).toString('utf8'),
      })
      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' })
      res.end(JSON.stringify({ ok: true, method: req.method, url: req.url, origin: req.headers.origin || null, referer: req.headers.referer || null }))
    })
  })
  server.on('upgrade', (req, socket) => {
    wsUpgrades.push({
      method: req.method,
      url: req.url,
      headers: { ...req.headers },
    })
    socket.write(
      'HTTP/1.1 101 Switching Protocols\r\n' +
      'Upgrade: websocket\r\n' +
      'Connection: Upgrade\r\n' +
      'Sec-WebSocket-Accept: s3pPLMBiTxaQ9kYGzzhZRbK+xOo=\r\n\r\n'
    )
    socket.end()
  })
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      resolve({
        server,
        port: server.address().port,
        httpRequests,
        wsUpgrades,
        reset() {
          httpRequests.length = 0
          wsUpgrades.length = 0
        },
      })
    })
  })
}

function rawUpgrade(port, pathUrl, headers) {
  return new Promise((resolve, reject) => {
    const sock = net.connect(port, '127.0.0.1', () => {
      const lines = [`GET ${pathUrl} HTTP/1.1`]
      for (const [k, v] of Object.entries(headers)) {
        lines.push(`${k}: ${v}`)
      }
      lines.push('Upgrade: websocket')
      lines.push('Connection: Upgrade')
      lines.push('Sec-WebSocket-Version: 13')
      lines.push('Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==')
      sock.write(lines.join('\r\n') + '\r\n\r\n')
    })
    const chunks = []
    sock.setTimeout(5000, () => {
      sock.destroy(new Error('rawUpgrade timeout'))
    })
    sock.on('data', (c) => chunks.push(c))
    sock.on('error', reject)
    sock.on('end', () => {
      const text = Buffer.concat(chunks).toString('latin1')
      const statusLine = text.split('\r\n')[0] || ''
      const match = /^HTTP\/\d\.\d\s+(\d{3})\b/.exec(statusLine)
      resolve({ status: match ? Number(match[1]) : 0, statusLine, raw: text })
    })
  })
}

async function bootRecordingGateway(t) {
  const upstream = await startRecordingUpstream()
  const gw = startGateway(0, upstream.port)
  t.after(() => stopAll(upstream.server, gw.child))
  const port = await gw.ready
  return { upstream, gw, port, stop: () => stopAll(upstream.server, gw.child) }
}

test('acceptance cases 1-3: blocks local cross-origin POST, local cross-origin WS, and sibling-subdomain WS with 403 and 0 upstream hits', { timeout: 20000 }, async (t) => {
  const { upstream, port, stop } = await bootRecordingGateway(t)
  try {
    const paired = await pairDevice(port, 'victim-phone')
    upstream.reset()

    // Case 1: local cross-origin POST with text/plain
    const case1 = await request(port, {
      method: 'POST',
      path: '/_dsh/zen-remote/client/telemetry-step',
      headers: {
        host: `127.0.0.1:${port}`,
        origin: 'https://untrusted-origin.example',
        'content-type': 'text/plain',
      },
      body: '{"step":"forged"}',
    })
    assert.strictEqual(case1.status, 403, 'Case 1 must return 403')
    assert.strictEqual(upstream.httpRequests.length, 0, 'Case 1 must not forward to upstream')

    // Case 2: local cross-origin WS upgrade
    const case2 = await rawUpgrade(port, '/ws', {
      Host: `127.0.0.1:${port}`,
      Origin: 'https://untrusted-origin.example',
    })
    assert.strictEqual(case2.status, 403, 'Case 2 must return 403')
    assert.strictEqual(upstream.wsUpgrades.length, 0, 'Case 2 must not forward WS upgrade to upstream')

    // Case 3: sibling-subdomain cross-origin WS upgrade with paired web cookie
    const case3 = await rawUpgrade(port, '/ws-subdomain', {
      Host: 'victim.example.test',
      'X-Forwarded-Proto': 'https',
      Origin: 'https://attacker.example.test',
      'Sec-Fetch-Site': 'same-site',
      Cookie: paired.cookie,
    })
    assert.strictEqual(case3.status, 403, 'Case 3 must return 403')
    assert.strictEqual(upstream.wsUpgrades.length, 0, 'Case 3 must not forward WS upgrade to upstream')
  } finally {
    await stop()
  }
})

test('pwa mutation endpoints and Origin edge cases: blocks sibling-subdomain, Origin: null, malformed Origin, and scheme mismatch', { timeout: 20000 }, async (t) => {
  const { upstream, port, stop } = await bootRecordingGateway(t)
  try {
    const paired = await pairDevice(port, 'pwa-phone')
    upstream.reset()

    const siblingHeaders = {
      host: 'victim.example.test',
      'x-forwarded-for': '203.0.113.10',
      'x-forwarded-proto': 'https',
      origin: 'https://attacker.example.test',
      'sec-fetch-site': 'same-site',
      cookie: paired.cookie,
    }

    const toggleBlocked = await request(port, {
      method: 'POST',
      path: '/pwa/push/toggle',
      headers: siblingHeaders,
      body: { enabled: false },
    })
    assert.strictEqual(toggleBlocked.status, 403, 'sibling-subdomain /pwa/push/toggle must be 403')

    const subBlocked = await request(port, {
      method: 'POST',
      path: '/pwa/push/subscribe',
      headers: siblingHeaders,
      body: { subscription: { endpoint: 'https://push.example/1', keys: {} } },
    })
    assert.strictEqual(subBlocked.status, 403, 'sibling-subdomain /pwa/push/subscribe must be 403')

    const diagBlocked = await request(port, {
      method: 'POST',
      path: '/pwa/diag',
      headers: siblingHeaders,
      body: { ev: 'spoof', detail: 'x' },
    })
    assert.strictEqual(diagBlocked.status, 403, 'sibling-subdomain /pwa/diag must be 403')

    const signalBlocked = await request(port, {
      method: 'POST',
      path: '/pwa/direct/signal',
      headers: siblingHeaders,
      body: { type: 'offer' },
    })
    assert.strictEqual(signalBlocked.status, 403, 'sibling-subdomain /pwa/direct/signal must be 403')

    // Origin: null and malformed Origin on local POST & WS
    for (const badOrigin of ['null', 'not-a-url', 'https://victim.example.test/extra', 'file://']) {
      const badPost = await request(port, {
        method: 'POST',
        path: '/api/test',
        headers: { host: `127.0.0.1:${port}`, origin: badOrigin },
        body: { a: 1 },
      })
      assert.strictEqual(badPost.status, 403, `POST with Origin=${badOrigin} must be 403`)

      const badWs = await rawUpgrade(port, '/ws', {
        Host: `127.0.0.1:${port}`,
        Origin: badOrigin,
      })
      assert.strictEqual(badWs.status, 403, `WS with Origin=${badOrigin} must be 403`)
    }

    // Protocol mismatch (http Origin against https X-Forwarded-Proto)
    const protoMismatch = await request(port, {
      method: 'POST',
      path: '/api/test',
      headers: {
        host: 'victim.example.test',
        'x-forwarded-for': '203.0.113.10',
        'x-forwarded-proto': 'https',
        origin: 'http://victim.example.test',
        cookie: paired.cookie,
      },
      body: { a: 1 },
    })
    assert.strictEqual(protoMismatch.status, 403, 'http Origin against https proxy must be 403')

    // Sec-Fetch-Site: cross-site without Origin
    const noOriginCross = await request(port, {
      method: 'POST',
      path: '/api/test',
      headers: { host: `127.0.0.1:${port}`, 'sec-fetch-site': 'cross-site' },
      body: { a: 1 },
    })
    assert.strictEqual(noOriginCross.status, 403, 'Sec-Fetch-Site: cross-site without Origin must be 403')

    assert.strictEqual(upstream.httpRequests.length, 0)
    assert.strictEqual(upstream.wsUpgrades.length, 0)
  } finally {
    await stop()
  }
})

test('same-origin requests, headerless local callers, and cleanHeaders defense-in-depth', { timeout: 20000 }, async (t) => {
  const { upstream, port, stop } = await bootRecordingGateway(t)
  try {
    const paired = await pairDevice(port, 'same-origin-phone')
    const expectedTargetOrigin = `http://127.0.0.1:${upstream.port}`
    upstream.reset()

    // 1. Local same-origin POST -> 200, Origin & Referer rewritten to targetOrigin
    const localSamePost = await request(port, {
      method: 'POST',
      path: '/api/echo',
      headers: {
        host: `127.0.0.1:${port}`,
        origin: `http://127.0.0.1:${port}`,
        referer: `http://127.0.0.1:${port}/chat/1?x=1`,
        'sec-fetch-site': 'same-origin',
      },
      body: { ok: true },
    })
    assert.strictEqual(localSamePost.status, 200)
    const localSameJson = JSON.parse(localSamePost.body)
    assert.strictEqual(localSameJson.origin, expectedTargetOrigin)
    assert.strictEqual(localSameJson.referer, `${expectedTargetOrigin}/chat/1?x=1`)

    // 2. Local headerless POST (CLI / desktop main process) -> 200
    const localHeaderlessPost = await request(port, {
      method: 'POST',
      path: '/api/cli',
      headers: { host: `127.0.0.1:${port}` },
      body: { cli: true },
    })
    assert.strictEqual(localHeaderlessPost.status, 200)

    // 3. Local same-origin WS and headerless WS -> 101
    const localSameWs = await rawUpgrade(port, '/ws', {
      Host: `127.0.0.1:${port}`,
      Origin: `http://127.0.0.1:${port}`,
      'Sec-Fetch-Site': 'same-origin',
    })
    assert.strictEqual(localSameWs.status, 101)

    const localHeaderlessWs = await rawUpgrade(port, '/ws', {
      Host: `127.0.0.1:${port}`,
    })
    assert.strictEqual(localHeaderlessWs.status, 101)

    // 4. Remote HTTPS same-origin POST, WS, and /pwa/push/toggle -> 200 / 101
    for (const publicHost of ['victim.example.test', 'victim.example.test:8443']) {
      const remoteSameHeaders = {
        host: publicHost,
        'x-forwarded-for': '203.0.113.20',
        'x-forwarded-proto': 'https',
        origin: `https://${publicHost}`,
        referer: `https://${publicHost}/session/abc`,
        'sec-fetch-site': 'same-origin',
        cookie: paired.cookie,
      }
      const remoteSamePost = await request(port, {
        method: 'POST',
        path: '/api/remote',
        headers: remoteSameHeaders,
        body: { ok: true },
      })
      assert.strictEqual(remoteSamePost.status, 200)
      const remoteSameJson = JSON.parse(remoteSamePost.body)
      assert.strictEqual(remoteSameJson.origin, expectedTargetOrigin)
      assert.strictEqual(remoteSameJson.referer, `${expectedTargetOrigin}/session/abc`)

      const remoteToggle = await request(port, {
        method: 'POST',
        path: '/pwa/push/toggle',
        headers: remoteSameHeaders,
        body: { enabled: false },
      })
      assert.strictEqual(remoteToggle.status, 200)
      assert.strictEqual(JSON.parse(remoteToggle.body).pushEnabled, false)

      const remoteSameWs = await rawUpgrade(port, '/ws-remote', {
        Host: publicHost,
        'X-Forwarded-For': '203.0.113.20',
        'X-Forwarded-Proto': 'https',
        Origin: `https://${publicHost}`,
        'Sec-Fetch-Site': 'same-origin',
        Cookie: paired.cookie,
      })
      assert.strictEqual(remoteSameWs.status, 101)
    }

    // 5. cleanHeaders defense-in-depth on GET: cross-origin Origin & Referer are dropped, not rewritten
    const crossGet = await request(port, {
      method: 'GET',
      path: '/api/read',
      headers: {
        host: `127.0.0.1:${port}`,
        origin: 'https://untrusted-origin.example',
        referer: 'https://untrusted-origin.example/attack',
      },
    })
    assert.strictEqual(crossGet.status, 200)
    const crossGetJson = JSON.parse(crossGet.body)
    assert.strictEqual(crossGetJson.origin, null, 'cross-origin Origin on GET must be dropped, not rewritten')
    assert.strictEqual(crossGetJson.referer, null, 'cross-origin Referer on GET must be dropped, not rewritten')
  } finally {
    await stop()
  }
})
