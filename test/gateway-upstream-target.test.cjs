/* dsh-zen-remote · gateway upstream target host (IPv4/IPv6), protocol (HTTP/HTTPS), header rewriting & loopback TLS trust */
'use strict'
const { test } = require('node:test')
const assert = require('node:assert/strict')
const { execFileSync } = require('node:child_process')
const crypto = require('node:crypto')
const fs = require('node:fs')
const http = require('node:http')
const https = require('node:https')
const net = require('node:net')
const os = require('node:os')
const path = require('node:path')
const { startGateway, startGatewayAt, request, stopAll, pairDevice, REMOTE_HEADERS } = require('./util.cjs')

function makeSelfSignedCert(dir, san) {
  const keyPath = path.join(dir, 'key.pem')
  const certPath = path.join(dir, 'cert.pem')
  execFileSync('openssl', [
    'req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1',
    '-keyout', keyPath, '-out', certPath, '-days', '2', '-nodes',
    '-subj', '/CN=localhost', '-addext', `subjectAltName=${san}`,
  ], { stdio: 'ignore' })
  return {
    key: fs.readFileSync(keyPath, 'utf8'),
    cert: fs.readFileSync(certPath, 'utf8'),
  }
}

async function canBindHost(host) {
  return new Promise((resolve) => {
    const s = net.createServer()
    s.once('error', () => resolve(false))
    s.listen(0, host, () => {
      s.close(() => resolve(true))
    })
  })
}

function isIpv4Loopback(address) {
  return /^127\./.test(String(address || ''))
}

async function pickNonLoopbackTrustedIpv4() {
  const candidates = []
  for (const entries of Object.values(os.networkInterfaces())) {
    for (const entry of entries || []) {
      if (entry.family === 'IPv4' && !entry.internal && entry.address && !isIpv4Loopback(entry.address)) {
        candidates.push(entry.address)
      }
    }
  }
  for (const address of candidates) {
    if (await canBindHost(address)) return address
  }
  return null
}

function formatHostForUrl(host) {
  return host.includes(':') && !host.startsWith('[') ? `[${host}]` : host
}

const HTTPS_443_REDIRECT_PRELOAD = (() => {
  const source = [
    "import https from 'node:https'",
    'const realRequest = https.request',
    'https.request = function (options, callback) {',
    "  if (options && typeof options === 'object' && options.port === 443 && process.env.ZR_TEST_HTTPS_443_PORT) {",
    '    options = Object.assign({}, options, { port: Number(process.env.ZR_TEST_HTTPS_443_PORT) })',
    '  }',
    '  return realRequest.call(this, options, callback)',
    '}',
  ].join('\n')
  return `--import=data:text/javascript;base64,${Buffer.from(source).toString('base64')}`
})()

function upstreamCookieNames(rawCookie) {
  return String(rawCookie || '').split(';').map((part) => {
    const eq = part.indexOf('=')
    return eq >= 0 ? part.slice(0, eq).trim() : ''
  }).filter(Boolean)
}

function assertNoGatewayCookie(rawCookie, deviceToken, label) {
  const raw = String(rawCookie || '')
  assert.ok(!raw.includes(deviceToken), `${label}: device token must not reach the upstream`)
  assert.ok(!upstreamCookieNames(raw).includes('lg_device'), `${label}: trimmed cookie name lg_device must be stripped`)
}

async function startUpstreamServer({ host, protocol, cert }) {
  const seenHttp = []
  const seenUpgrades = []
  const tunnels = new Set()
  const handler = (req, res) => {
    const url = req.url || '/'
    seenHttp.push({ method: req.method, path: url, headers: req.headers })
    if (url.includes('token=secret-tok')) {
      res.writeHead(303, {
        location: '/',
        'set-cookie': 'dsh-auth-x=v1; Path=/; HttpOnly; SameSite=Strict',
      })
      res.end()
      return
    }
    if (!String(req.headers.cookie || '').includes('dsh-auth-x=')) {
      res.writeHead(401, { 'content-type': 'text/plain; charset=utf-8' })
      res.end('401 Unauthorized')
      return
    }
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
    res.end('<!doctype html><html><head></head><body><main>upstream-ok</main><div id="root"></div></body></html>')
  }
  const server = protocol === 'https:'
    ? https.createServer(cert, handler)
    : http.createServer(handler)
  server.on('upgrade', (req, socket) => {
    seenUpgrades.push({ url: req.url, headers: req.headers })
    tunnels.add(socket)
    socket.on('close', () => tunnels.delete(socket))
    socket.on('error', () => {})
    socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n')
    socket.on('data', (chunk) => socket.write(chunk))
  })
  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, host, resolve)
  })
  return {
    server,
    port: server.address().port,
    seenHttp,
    seenUpgrades,
    close: (done) => {
      for (const s of tunnels) { try { s.destroy() } catch {} }
      server.closeAllConnections?.()
      server.close(done)
    },
  }
}

function wsUpgradeViaGateway(gwPort, { path: reqPath, cookie, origin, referer }) {
  return new Promise((resolve, reject) => {
    let settled = false
    const done = (err, val) => {
      if (settled) return
      settled = true
      if (err) reject(err)
      else resolve(val)
    }
    const sock = net.connect(gwPort, '127.0.0.1', () => {
      const lines = [
        `GET ${reqPath} HTTP/1.1`,
        'Host: public.example.test',
        'Upgrade: websocket',
        'Connection: Upgrade',
        'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==',
        'Sec-WebSocket-Version: 13',
        'X-Forwarded-For: 203.0.113.9',
        'X-Forwarded-Proto: https',
        `Cookie: ${cookie}`,
      ]
      if (origin) lines.push(`Origin: ${origin}`)
      if (referer) lines.push(`Referer: ${referer}`)
      sock.write(lines.join('\r\n') + '\r\n\r\n')
    })
    let buf = ''
    let upgraded = false
    sock.setTimeout(3000, () => {
      sock.destroy()
      done(new Error('ws upgrade timed out'))
    })
    sock.on('error', (err) => done(err))
    sock.on('close', () => done(new Error(`ws socket closed early (upgraded=${upgraded}, buf=${JSON.stringify(buf)})`)))
    sock.on('data', (chunk) => {
      if (!upgraded) {
        buf += chunk.toString('utf8')
        const idx = buf.indexOf('\r\n\r\n')
        if (idx >= 0) {
          const head = buf.slice(0, idx)
          if (!head.startsWith('HTTP/1.1 101')) {
            sock.destroy()
            done(new Error(`expected 101, got: ${head}`))
            return
          }
          upgraded = true
          sock.write('ping-echo')
        }
      } else if (chunk.toString('utf8').includes('ping-echo')) {
        done(null, { echoed: true })
        sock.destroy()
      }
    })
  })
}

async function verifyTargetProxy({ host, protocol, cert }) {
  const up = await startUpstreamServer({ host, protocol, cert })
  const hostForUrl = formatHostForUrl(host)
  const expectedAuthority = `${hostForUrl}:${up.port}`
  const expectedOrigin = `${protocol}//${expectedAuthority}`
  const gw = startGateway(0, up.port, {
    LAN_GATE_TARGET_HOST: host,
    LAN_GATE_TARGET_PROTOCOL: protocol,
    LAN_GATE_UPSTREAM_TOKEN_URL: `${expectedOrigin}/?token=secret-tok`,
  })
  try {
    const gwPort = await gw.ready
    const status = await request(gwPort, { path: '/lan-gate/status' })
    assert.equal(status.status, 200)
    assert.equal(JSON.parse(status.body).target, expectedAuthority)

    const { cookie } = await pairDevice(gwPort, 'Target Test Device')
    const deviceToken = cookie.slice(cookie.indexOf('=') + 1)
    const deviceCookieVariants = [cookie, `lg_device =${deviceToken}`, `lg_device\t=${deviceToken}`]

    // 1. First navigation triggers upstream auth exchange (401 -> GET /?token=secret-tok -> 303 + Set-Cookie)
    const first = await request(gwPort, {
      path: '/',
      headers: {
        ...REMOTE_HEADERS,
        host: 'public.example.test',
        accept: 'text/html',
        cookie,
        origin: 'https://public.example.test',
        referer: 'https://public.example.test/sessions?tab=active',
      },
    })
    assert.equal(first.status, 303)
    const setCookies = [].concat(first.headers['set-cookie'] || [])
    const authCookie = setCookies.map((c) => c.split(';')[0]).find((c) => c.startsWith('dsh-auth-x='))
    assert.ok(authCookie, 'auth exchange must return upstream cookie')

    // Verify headers sent during HTTP proxying and token exchange
    const firstReq = up.seenHttp[0]
    assert.equal(firstReq.headers.host, expectedAuthority)
    assert.equal(firstReq.headers.origin, expectedOrigin)
    assert.equal(firstReq.headers.referer, `${expectedOrigin}/sessions?tab=active`)

    const exchangeReq = up.seenHttp.find((r) => r.path.includes('token=secret-tok'))
    assert.ok(exchangeReq, 'token exchange must reach upstream')
    assert.equal(exchangeReq.headers.host, expectedAuthority)

    // 2. Subsequent HTTP requests with upstream cookie succeed with rewritten Origin/Referer/Host
    // for the standard device cookie and spacing variants that parseCookies still accepts.
    for (const deviceCookie of deviceCookieVariants) {
      const second = await request(gwPort, {
        path: '/chat',
        headers: {
          ...REMOTE_HEADERS,
          host: 'public.example.test',
          accept: 'text/html',
          cookie: `${deviceCookie}; ${authCookie}; theme=dark; lg_device_extra=keep`,
          origin: 'https://public.example.test',
          referer: 'https://public.example.test/chat?id=42',
        },
      })
      assert.equal(second.status, 200, `gateway must accept ${JSON.stringify(deviceCookie)}`)
      assert.ok(second.body.includes('upstream-ok'))
      const authedReq = up.seenHttp[up.seenHttp.length - 1]
      assert.equal(authedReq.headers.host, expectedAuthority)
      assert.equal(authedReq.headers.origin, expectedOrigin)
      assert.equal(authedReq.headers.referer, `${expectedOrigin}/chat?id=42`)
      const forwardedCookie = String(authedReq.headers.cookie || '')
      assert.match(forwardedCookie, /(?:^|;\s*)dsh-auth-x=v1(?:;|$)/, 'normal HTTP proxy must forward upstream auth cookies')
      assert.match(forwardedCookie, /(?:^|;\s*)theme=dark(?:;|$)/, 'other upstream cookies must survive filtering')
      assert.match(forwardedCookie, /(?:^|;\s*)lg_device_extra=keep(?:;|$)/, 'prefix-similar cookie names must not be stripped')
      assertNoGatewayCookie(forwardedCookie, deviceToken, `normal HTTP proxy ${JSON.stringify(deviceCookie)}`)
    }

    // 3. A non-navigation probe with only the device cookie (no fresh upstream dsh-auth cookie)
    // reuses cachedUpstreamAuth, forwards the cached dsh-auth cookie, and skips a fresh exchange.
    const exchangeCount = up.seenHttp.filter((r) => r.path.includes('token=secret-tok')).length
    assert.equal(exchangeCount, 1, 'first navigation should exchange the token exactly once')
    const probe = await request(gwPort, {
      path: '/api/ping',
      headers: {
        ...REMOTE_HEADERS,
        accept: 'application/json',
        cookie,
      },
    })
    assert.equal(probe.status, 200)
    const probeReq = up.seenHttp[up.seenHttp.length - 1]
    assert.match(
      String(probeReq.headers.cookie || ''),
      /(?:^|;\s*)dsh-auth-x=v1(?:;|$)/,
      'cached upstream auth cookie must be forwarded to the upstream',
    )
    assertNoGatewayCookie(probeReq.headers.cookie, deviceToken, 'cached auth probe')
    assert.equal(
      up.seenHttp.filter((r) => r.path.includes('token=secret-tok')).length,
      1,
      'cachedUpstreamAuth must match the canonical target authority and skip a fresh exchange',
    )

    // 4. WebSocket upgrades forward bracketed Host, protocol-accurate Origin/Referer, and
    // strip every accepted lg_device cookie spelling.
    for (let i = 0; i < deviceCookieVariants.length; i++) {
      const deviceCookie = deviceCookieVariants[i]
      const wsRes = await wsUpgradeViaGateway(gwPort, {
        path: '/ws',
        cookie: `${deviceCookie}; ${authCookie}; ws-pref=1; lg_device_extra=w`,
        origin: 'https://public.example.test',
        referer: 'https://public.example.test/ws?stream=1',
      })
      assert.equal(wsRes.echoed, true, `gateway must accept WebSocket with ${JSON.stringify(deviceCookie)}`)
      assert.equal(up.seenUpgrades.length, i + 1)
      assert.equal(up.seenUpgrades[i].headers.host, expectedAuthority)
      assert.equal(up.seenUpgrades[i].headers.origin, expectedOrigin)
      assert.equal(up.seenUpgrades[i].headers.referer, `${expectedOrigin}/ws?stream=1`)
      const upgradedCookie = String(up.seenUpgrades[i].headers.cookie || '')
      assert.match(upgradedCookie, /(?:^|;\s*)dsh-auth-x=v1(?:;|$)/, 'WebSocket upgrade must forward upstream auth cookies')
      assert.match(upgradedCookie, /(?:^|;\s*)ws-pref=1(?:;|$)/, 'WebSocket upgrade must keep other upstream cookies')
      assert.match(upgradedCookie, /(?:^|;\s*)lg_device_extra=w(?:;|$)/, 'WebSocket upgrade must keep prefix-similar cookies')
      assertNoGatewayCookie(upgradedCookie, deviceToken, `WebSocket upgrade ${JSON.stringify(deviceCookie)}`)
    }
  } finally {
    await stopAll(up, gw.child)
  }
}

test('gateway proxies HTTP, WebSocket upgrades, and auth exchange to concrete IPv4 upstream', async (t) => {
  const host = await pickNonLoopbackTrustedIpv4()
  if (!host) {
    t.skip('no secondary IPv4 address bindable on this host')
    return
  }
  await verifyTargetProxy({ host, protocol: 'http:' })
})

test('gateway proxies HTTP, WebSocket upgrades, and auth exchange to IPv6 ::1 upstream with bracketed Host/Origin/Referer', async (t) => {
  if (!(await canBindHost('::1'))) {
    t.skip('IPv6 loopback ::1 not available')
    return
  }
  await verifyTargetProxy({ host: '::1', protocol: 'http:' })
})

test('gateway proxies HTTP, WebSocket upgrades, and auth exchange to HTTPS loopback IPv4 and IPv6 upstreams', async () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zr-upstream-tls-'))
  try {
    const cert = makeSelfSignedCert(tempDir, 'DNS:localhost,IP:127.0.0.1,IP:::1')
    await verifyTargetProxy({ host: '127.0.0.1', protocol: 'https:', cert })
    if (await canBindHost('::1')) {
      await verifyTargetProxy({ host: '::1', protocol: 'https:', cert })
    }
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true })
  }
})

async function verifyDefaultPortAuthority({ host, cert }) {
  const up = await startUpstreamServer({ host, protocol: 'https:', cert })
  const hostForUrl = formatHostForUrl(host)
  const expectedAuthority = `${hostForUrl}:443`
  const expectedOrigin = `https://${hostForUrl}`
  const nodeOptions = [process.env.NODE_OPTIONS, HTTPS_443_REDIRECT_PRELOAD].filter(Boolean).join(' ')
  const gw = startGateway(0, 443, {
    LAN_GATE_TARGET_HOST: host,
    LAN_GATE_TARGET_PROTOCOL: 'https:',
    ZR_TEST_HTTPS_443_PORT: String(up.port),
    NODE_OPTIONS: nodeOptions,
  })
  try {
    const gwPort = await gw.ready
    const status = await request(gwPort, { path: '/lan-gate/status' })
    assert.equal(status.status, 200)
    assert.equal(JSON.parse(status.body).target, expectedAuthority)

    const { cookie } = await pairDevice(gwPort, 'Default Port Device')
    const res = await request(gwPort, {
      path: '/api/same-origin',
      headers: {
        ...REMOTE_HEADERS,
        host: 'public.example.test',
        accept: 'application/json',
        cookie: `${cookie}; dsh-auth-x=v1`,
        origin: 'https://public.example.test',
        referer: 'https://public.example.test/chat?id=7',
      },
    })
    assert.equal(res.status, 200)
    const forwarded = up.seenHttp[up.seenHttp.length - 1]
    assert.equal(forwarded.headers.host, hostForUrl)
    assert.equal(forwarded.headers.origin, expectedOrigin)
    assert.equal(forwarded.headers.referer, `${expectedOrigin}/chat?id=7`)
    const { sameOriginPost } = await import('../lib/http.js')
    assert.equal(
      sameOriginPost({ headers: forwarded.headers }),
      true,
      `default port authority must keep Host/Origin same-origin for ${expectedAuthority}`,
    )
  } finally {
    await stopAll(up, gw.child)
  }
}

test('gateway normalizes default HTTPS port 443 in Host/Origin for IPv4 and IPv6 upstreams', async () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zr-upstream-443-'))
  try {
    const cert = makeSelfSignedCert(tempDir, 'DNS:localhost,IP:127.0.0.1,IP:::1')
    await verifyDefaultPortAuthority({ host: '127.0.0.1', cert })
    if (await canBindHost('::1')) {
      await verifyDefaultPortAuthority({ host: '::1', cert })
    }
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true })
  }
})

test('gateway child reads targetHost and targetProtocol from lan-gate.config.json', async () => {
  const ipv6 = await canBindHost('::1')
  const host = ipv6 ? '::1' : '127.0.0.1'
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'zr-file-config-target-'))
  const certDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zr-file-config-tls-'))
  let up = null
  let gw = null
  try {
    const cert = makeSelfSignedCert(certDir, ipv6 ? 'DNS:localhost,IP:127.0.0.1,IP:::1' : 'DNS:localhost,IP:127.0.0.1')
    fs.writeFileSync(
      path.join(home, 'lan-gate.config.json'),
      JSON.stringify({ targetHost: host, targetProtocol: 'https:' }),
    )
    up = await startUpstreamServer({ host, protocol: 'https:', cert })
    const hostForUrl = formatHostForUrl(host)
    const expectedAuthority = `${hostForUrl}:${up.port}`
    gw = startGatewayAt(home, 0, up.port, {
      LAN_GATE_TARGET_HOST: undefined,
      LAN_GATE_TARGET_PROTOCOL: undefined,
      LAN_GATE_UPSTREAM_TOKEN_URL: undefined,
    })
    const gwPort = await gw.ready
    const status = await request(gwPort, { path: '/lan-gate/status' })
    assert.equal(status.status, 200)
    const statusBody = JSON.parse(status.body)
    assert.equal(statusBody.target, expectedAuthority, 'status target must come from the config file')
    assert.equal(statusBody.upstreamAuth, 'none')

    const page = await request(gwPort, {
      path: '/',
      headers: { accept: 'text/html', cookie: 'dsh-auth-x=v1' },
    })
    assert.equal(page.status, 200, 'real HTTPS proxy request must succeed against the file-configured target')
    assert.ok(page.body.includes('upstream-ok'))
    const forwarded = up.seenHttp.find((r) => r.path === '/' && r.headers.host === expectedAuthority)
    assert.ok(forwarded, 'forwarded Host must match the file-configured authority')
  } finally {
    if (gw) await stopAll(up, gw.child)
    else if (up) await new Promise((resolve) => up.close(resolve))
    fs.rmSync(home, { recursive: true, force: true })
    fs.rmSync(certDir, { recursive: true, force: true })
  }
})

async function verifyNonLoopbackSelfSignedRejected({ host, cert }) {
  const up = await startUpstreamServer({ host, protocol: 'https:', cert })
  const gw = startGateway(0, up.port, {
    LAN_GATE_TARGET_HOST: host,
    LAN_GATE_TARGET_PROTOCOL: 'https:',
  })
  try {
    const gwPort = await gw.ready
    const { cookie } = await pairDevice(gwPort, 'TLS Reject Device')
    const res = await request(gwPort, {
      path: '/',
      headers: { ...REMOTE_HEADERS, accept: 'text/html', cookie },
    })
    assert.equal(res.status, 502, 'plain HTTPS proxy must reject a non-loopback self-signed upstream')
    assert.equal(up.seenHttp.length, 0, 'TLS rejection must happen before any HTTP request reaches the upstream')

    await assert.rejects(
      wsUpgradeViaGateway(gwPort, { path: '/ws', cookie }),
      /ws socket closed early|expected 101/i,
    )
    assert.equal(up.seenUpgrades.length, 0, 'WebSocket upgrade must not tunnel to an untrusted HTTPS upstream')
  } finally {
    await stopAll(up, gw.child)
  }
}

test('gateway rejects non-loopback self-signed HTTPS upstreams on proxy and WebSocket paths', async (t) => {
  const host = await pickNonLoopbackTrustedIpv4()
  if (!host) {
    t.skip('no non-loopback IPv4 address bindable on this host')
    return
  }
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zr-upstream-untrusted-tls-'))
  try {
    const cert = makeSelfSignedCert(tempDir, `DNS:localhost,IP:127.0.0.1,IP:::1,IP:${host}`)
    await verifyNonLoopbackSelfSignedRejected({ host, cert })
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true })
  }
})

async function runHostedGrantHttpsCheck({ grantHost, cert, expectOk }) {
  const hostedSecret = crypto.randomBytes(32).toString('hex')
  const routeId = 'fedcba9876543210'
  const verifyCalls = []
  const grantServer = https.createServer(cert, (req, res) => {
    let raw = ''
    req.on('data', (c) => { raw += c })
    req.on('end', () => {
      const parsed = JSON.parse(raw || '{}')
      verifyCalls.push({ secret: req.headers['x-zen-remote-hosted-secret'], body: parsed })
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ ok: true, sameAccount: true, accountId: 'acc-tls' }))
    })
  })
  await new Promise((resolve, reject) => {
    grantServer.once('error', reject)
    grantServer.listen(0, grantHost, resolve)
  })
  const grantPort = grantServer.address().port
  const grantHostForUrl = formatHostForUrl(grantHost)

  const gw = startGateway(0, 3999, {
    LAN_GATE_HOSTED_SECRET: hostedSecret,
    LAN_GATE_HOSTED_ROUTE_ID: routeId,
    LAN_GATE_HOSTED_AUTO_APPROVE_SAME_ACCOUNT: 'true',
    LAN_GATE_HOSTED_GRANT_VERIFY_URL: `https://${grantHostForUrl}:${grantPort}/_dsh/zen-remote/hosted/redeem-grant`,
  })
  try {
    const gwPort = await gw.ready
    const res = await request(gwPort, {
      method: 'POST',
      path: '/lan-gate/hosted/redeem',
      headers: REMOTE_HEADERS,
      body: { grant: 'grant-tls-1', routeId },
    })
    if (expectOk) {
      assert.equal(res.status, 200)
      const data = JSON.parse(res.body)
      assert.equal(data.ok, true)
      assert.equal(verifyCalls.length, 1)
      assert.equal(verifyCalls[0].secret, hostedSecret)
      assert.equal(verifyCalls[0].body.grant, 'grant-tls-1')
    } else {
      assert.notEqual(res.status, 200)
      const data = JSON.parse(res.body)
      assert.equal(data.ok, false)
      assert.equal(verifyCalls.length, 0, 'untrusted non-loopback self-signed cert must be rejected before request completes')
    }
  } finally {
    await stopAll({
      close: (done) => {
        grantServer.closeAllConnections?.()
        grantServer.close(done)
      },
    }, gw.child)
  }
}

test('verifyHostedGrantCallback trusts self-signed HTTPS on loopback (127.0.0.1 and ::1) and rejects untrusted non-loopback HTTPS', async () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zr-grant-tls-'))
  try {
    const nonLoopbackHost = await pickNonLoopbackTrustedIpv4()
    const san = nonLoopbackHost
      ? `DNS:localhost,IP:127.0.0.1,IP:::1,IP:${nonLoopbackHost}`
      : 'DNS:localhost,IP:127.0.0.1,IP:::1'
    const cert = makeSelfSignedCert(tempDir, san)

    // Loopback IPv4 self-signed HTTPS succeeds
    await runHostedGrantHttpsCheck({ grantHost: '127.0.0.1', cert, expectOk: true })

    // Loopback IPv6 self-signed HTTPS succeeds
    if (await canBindHost('::1')) {
      await runHostedGrantHttpsCheck({ grantHost: '::1', cert, expectOk: true })
    }

    // Non-loopback IPv4 self-signed HTTPS is rejected (certificate verification enforced)
    if (nonLoopbackHost) {
      await runHostedGrantHttpsCheck({ grantHost: nonLoopbackHost, cert, expectOk: false })
    }
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true })
  }
})
