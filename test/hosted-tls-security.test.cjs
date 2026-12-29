'use strict'

const assert = require('node:assert/strict')
const { execFileSync } = require('node:child_process')
const crypto = require('node:crypto')
const fs = require('node:fs')
const http = require('node:http')
const http2 = require('node:http2')
const net = require('node:net')
const os = require('node:os')
const path = require('node:path')
const test = require('node:test')
const tls = require('node:tls')
const { request, startGateway } = require('./util.cjs')
const { closeServerGracefully } = require('./helpers/cleanup.cjs')

function makeTestCert(dir, cn) {
  const keyPath = path.join(dir, 'leaf.key.pem')
  const certPath = path.join(dir, 'leaf.cert.pem')
  execFileSync('openssl', [
    'req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1',
    '-keyout', keyPath, '-out', certPath, '-days', '2', '-nodes',
    '-subj', `/CN=${cn}`, '-addext', `subjectAltName=DNS:${cn}`
  ], { stdio: 'ignore' })
  return {
    keyPath,
    certPath,
    keyPem: fs.readFileSync(keyPath, 'utf8'),
    certPem: fs.readFileSync(certPath, 'utf8')
  }
}

function hmacPreface(secret, routeId, generation, clientIp) {
  const sig = crypto.createHmac('sha256', secret).update(`${routeId}|${generation}|${clientIp}`).digest('hex')
  return `ZRH1 ${routeId} ${generation} ${clientIp} ${sig}\n`
}

function connectHostedRaw(port, line) {
  return new Promise((resolve, reject) => {
    const sock = net.connect(port, '127.0.0.1', () => {
      if (line !== undefined) sock.write(line)
      resolve(sock)
    })
    sock.once('error', reject)
  })
}

function waitSocketClose(sock, timeoutMs = 2000) {
  return new Promise((resolve) => {
    let settled = false
    const done = (closed) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve(closed)
    }
    const timer = setTimeout(() => done(false), timeoutMs)
    sock.once('close', () => done(true))
    sock.once('end', () => done(true))
    sock.once('error', () => done(true))
  })
}

async function hostedH2Request(port, secret, routeId, clientIp, sni, ca, reqHeaders, body) {
  const raw = await connectHostedRaw(port, hmacPreface(secret, routeId, 1, clientIp))
  const tlsSock = tls.connect({ socket: raw, servername: sni, ca, ALPNProtocols: ['h2'] })
  await new Promise((resolve, reject) => {
    tlsSock.once('secureConnect', resolve)
    tlsSock.once('error', reject)
  })
  assert.equal(tlsSock.alpnProtocol, 'h2')
  const client = http2.connect(`https://${sni}`, { createConnection: () => tlsSock })
  try {
    return await new Promise((resolve, reject) => {
      const req = client.request(reqHeaders)
      let resHeaders = {}
      const chunks = []
      req.on('response', (h) => { resHeaders = h })
      req.on('data', (c) => chunks.push(c))
      req.on('end', () => {
        resolve({
          status: resHeaders[':status'],
          headers: resHeaders,
          body: Buffer.concat(chunks).toString('utf8')
        })
      })
      req.on('error', reject)
      if (body) req.end(body)
      else req.end()
    })
  } finally {
    client.close()
  }
}

test('hosted TLS/H2 loopback listener, 32-conn cap, HMAC preface, VAPID promotion, and 403 security redlines', async () => {
  const hostedSecret = crypto.randomBytes(32).toString('hex')
  const routeId = '0123456789abcdef'
  const fqdn = `d-${routeId}.example.test`
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zr-hosted-sec-'))
  const certInfo = makeTestCert(tempDir, fqdn)

  const seenUpstream = []
  const upgradedSockets = new Set()
  let wsUpgraded = false
  const upstream = http.createServer((req, res) => {
    const chunks = []
    req.on('data', (c) => chunks.push(c))
    req.on('end', () => {
      const body = Buffer.concat(chunks).toString('utf8')
      seenUpstream.push({ url: req.url, method: req.method, headers: req.headers, body })
      if (req.url === '/_dsh/zen-remote/admin/shares') {
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ ok: true, shares: [], method: req.method }))
        return
      }
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
      res.end('<!doctype html><html><head><title>Test</title></head><body><div id="root">ok</div></body></html>')
    })
  })
  upstream.on('upgrade', (req, socket) => {
    seenUpstream.push({ upgrade: true, url: req.url, headers: req.headers })
    wsUpgraded = true
    upgradedSockets.add(socket)
    socket.on('close', () => upgradedSockets.delete(socket))
    socket.on('end', () => socket.destroy())
    socket.on('error', () => {})
    socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n')
    socket.on('data', (d) => socket.write(d))
  })
  await new Promise((r) => upstream.listen(0, '127.0.0.1', r))
  const upstreamPort = upstream.address().port

  const verifyCalls = []
  const grantServer = http.createServer((req, res) => {
    let raw = ''
    req.on('data', (c) => { raw += c })
    req.on('end', () => {
      const parsed = JSON.parse(raw || '{}')
      verifyCalls.push({ secret: req.headers['x-zen-remote-hosted-secret'], body: parsed })
      if (parsed.grant === 'good-grant') {
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ ok: true, sameAccount: true, accountId: 'acc-1' }))
      } else {
        res.writeHead(403, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ ok: false, reason: 'invalid-grant' }))
      }
    })
  })
  await new Promise((r) => grantServer.listen(0, '127.0.0.1', r))
  const grantPort = grantServer.address().port

  const gw = startGateway(0, upstreamPort, {
    LAN_GATE_HOSTED_SECRET: hostedSecret,
    LAN_GATE_HOSTED_PORT: '0',
    LAN_GATE_HOSTED_ROUTE_ID: routeId,
    LAN_GATE_HOSTED_VAPID_SUBJECT: 'mailto:push@example.test',
    LAN_GATE_HOSTED_GRANT_VERIFY_URL: `http://127.0.0.1:${grantPort}/verify`
  })

  try {
    const proxyPort = await gw.ready
    let statusRes = null
    for (let i = 0; i < 20; i++) {
      const s = await request(gw.port, { method: 'GET', path: '/lan-gate/status' })
      const parsed = JSON.parse(s.body)
      if (parsed.hosted && parsed.hosted.port) { statusRes = parsed; break }
      await new Promise((r) => setTimeout(r, 50))
    }
    assert.ok(statusRes && statusRes.hosted.enabled)
    assert.equal(statusRes.vapidSubject, 'mailto:push@example.test')
    assert.equal(statusRes.hosted.maxConns, 32)
    assert.ok(statusRes.hosted.port > 0)
    assert.ok(!gw.logs().includes('403 BadJwtToken'))

    const runtimeMeta = JSON.parse(fs.readFileSync(path.join(gw.home, 'lan-gate-runtime.json'), 'utf8'))
    assert.equal(runtimeMeta.hostedPort, statusRes.hosted.port)
    const hostedPort = statusRes.hosted.port

    // 1. Reload cert over local loopback (must reject missing/Origin, accept valid JSON).
    const reloadBad = await request(gw.port, { method: 'POST', path: '/lan-gate/hosted/reload-cert', headers: { Origin: 'http://evil.test' }, body: { keyPem: certInfo.keyPem, certPem: certInfo.certPem } })
    assert.equal(reloadBad.status, 403)
    const reloadOk = await request(gw.port, {
      method: 'POST',
      path: '/lan-gate/hosted/reload-cert',
      body: {
        keyPem: certInfo.keyPem,
        certPem: certInfo.certPem,
        routeId,
        statusUrl: `https://${fqdn}/status`
      }
    })
    assert.equal(reloadOk.status, 200)
    assert.equal(JSON.parse(reloadOk.body).certLoaded, true)

    // 1b. Unauthenticated crawler surface: /robots.txt blocks indexing and unpaired HTML carries X-Robots-Tag.
    const robotsGet = await hostedH2Request(hostedPort, hostedSecret, routeId, '198.51.100.6', fqdn, certInfo.certPem, {
      ':method': 'GET',
      ':path': '/robots.txt'
    })
    assert.equal(robotsGet.status, 200)
    assert.match(String(robotsGet.headers['content-type'] || ''), /^text\/plain/i)
    assert.equal(robotsGet.headers['x-robots-tag'], 'noindex, nofollow')
    assert.equal(robotsGet.body, 'User-agent: *\nDisallow: /\n')
    assert.equal(seenUpstream.length, 0)

    const robotsHead = await hostedH2Request(hostedPort, hostedSecret, routeId, '198.51.100.6', fqdn, certInfo.certPem, {
      ':method': 'HEAD',
      ':path': '/robots.txt'
    })
    assert.equal(robotsHead.status, 200)
    assert.equal(robotsHead.headers['x-robots-tag'], 'noindex, nofollow')
    assert.equal(robotsHead.body, '')

    const unpairedHome = await hostedH2Request(hostedPort, hostedSecret, routeId, '198.51.100.6', fqdn, certInfo.certPem, {
      ':method': 'GET',
      ':path': '/'
    })
    assert.equal(unpairedHome.status, 401)
    assert.equal(unpairedHome.headers['x-robots-tag'], 'noindex, nofollow')

    const unpairedShares = await hostedH2Request(hostedPort, hostedSecret, routeId, '198.51.100.6', fqdn, certInfo.certPem, {
      ':method': 'GET',
      ':path': '/_dsh/zen-remote/admin/shares',
      accept: 'application/json'
    })
    assert.equal(unpairedShares.status, 401)
    assert.equal(seenUpstream.length, 0)

    // 2. Invalid/missing HMAC preface closes socket before TLS.
    const badSock = await connectHostedRaw(hostedPort, 'ZRH1 wrong 1 1.2.3.4 ' + '0'.repeat(64) + '\n')
    assert.equal(await waitSocketClose(badSock), true)

    // 3. Mint preapproved ticket and redeem via HTTP/2 over hosted listener.
    const tRes = await request(gw.port, { method: 'POST', path: '/lan-gate/hosted/preapproved-ticket', body: { name: 'Pixel Phone' } })
    assert.equal(tRes.status, 200)
    const { ticket } = JSON.parse(tRes.body)
    assert.ok(ticket)

    const redeemRes = await hostedH2Request(hostedPort, hostedSecret, routeId, '198.51.100.7', fqdn, certInfo.certPem, {
      ':method': 'GET',
      ':path': `/lan-gate/hosted/redeem?ticket=${encodeURIComponent(ticket)}`
    })
    assert.equal(redeemRes.status, 303)
    const setCookie = String(redeemRes.headers['set-cookie'] || '')
    assert.match(setCookie, /lg_device=/)
    assert.match(setCookie, /Secure/i)
    assert.match(setCookie, /HttpOnly/i)
    const cookieVal = setCookie.split(';')[0]

    // Replay of consumed ticket must fail cleanly.
    const replayRes = await hostedH2Request(hostedPort, hostedSecret, routeId, '198.51.100.7', fqdn, certInfo.certPem, {
      ':method': 'POST',
      ':path': '/lan-gate/hosted/redeem',
      'content-type': 'application/json'
    }, JSON.stringify({ ticket }))
    assert.equal(replayRes.status, 403)

    // 4. Authenticated HTTP/2 navigation reaches upstream with via=gateway and injects hosted metadata.
    const homeRes = await hostedH2Request(hostedPort, hostedSecret, routeId, '198.51.100.7', fqdn, certInfo.certPem, {
      ':method': 'GET',
      ':path': '/',
      accept: 'text/html',
      cookie: cookieVal
    })
    assert.equal(homeRes.status, 200)
    assert.match(homeRes.body, /window\.__DSH_PWA__=/)
    assert.match(homeRes.body, new RegExp(routeId))
    assert.equal(seenUpstream[0].headers['x-zen-remote-via'], 'gateway')
    assert.equal(seenUpstream[0].headers['x-forwarded-for'], '198.51.100.7')

    // 4b. Authenticated /_dsh/zen-remote/admin/shares GET & POST pass hosted ingress with rewritten Origin.
    const sharesGetRes = await hostedH2Request(hostedPort, hostedSecret, routeId, '198.51.100.7', fqdn, certInfo.certPem, {
      ':method': 'GET',
      ':path': '/_dsh/zen-remote/admin/shares',
      accept: 'application/json',
      cookie: cookieVal
    })
    assert.equal(sharesGetRes.status, 200)
    assert.equal(JSON.parse(sharesGetRes.body).ok, true)
    assert.equal(seenUpstream[1].url, '/_dsh/zen-remote/admin/shares')
    assert.equal(seenUpstream[1].method, 'GET')
    assert.equal(seenUpstream[1].headers['x-zen-remote-via'], 'gateway')

    const sharesPostBody = JSON.stringify({ action: 'share', sessionId: 'sess-h2' })
    const sharesPostRes = await hostedH2Request(hostedPort, hostedSecret, routeId, '198.51.100.7', fqdn, certInfo.certPem, {
      ':method': 'POST',
      ':path': '/_dsh/zen-remote/admin/shares',
      origin: `https://${fqdn}`,
      'sec-fetch-site': 'same-origin',
      'content-type': 'application/json',
      cookie: cookieVal
    }, sharesPostBody)
    assert.equal(sharesPostRes.status, 200)
    assert.equal(JSON.parse(sharesPostRes.body).method, 'POST')
    assert.equal(seenUpstream[2].url, '/_dsh/zen-remote/admin/shares')
    assert.equal(seenUpstream[2].method, 'POST')
    assert.equal(seenUpstream[2].headers['x-zen-remote-via'], 'gateway')
    assert.equal(seenUpstream[2].headers.origin, `http://127.0.0.1:${upstreamPort}`)
    assert.equal(seenUpstream[2].body, sharesPostBody)

    // 5. Security redline: all admin/local paths return 403 even with authenticated cookie & forged headers.
    const forbiddenPaths = [
      '/lan-gate/status',
      '/lan-gate/action',
      '/lan-gate/admin',
      '/lan-gate/pair',
      '/lan-gate/pair/claim-desktop',
      '/lan-gate/hosted/preapproved-ticket',
      '/lan-gate/hosted/reload-cert',
      '/pwa/push/send',
      '/_dsh/zen-remote/admin',
      '/_dsh/zen-remote/admin/settings',
      '/_dsh/zen-remote/admin/pair',
      '/_dsh/zen-remote/admin/status',
      '/_dsh/zen-remote/admin/shares/',
      '/_dsh/zen-remote/admin/shares/extra',
      '/_dsh/zen-remote/admin/shares/../pair',
      '/_dsh/zen-remote/admin/%73hares',
      '/_DSH/zen-remote/admin/shares',
      '/_dsh/zen-remote/admin//shares',
      '/_dsh/zen-remote/wizard',
      '/_dsh/zen-remote/hosted/direct-signal',
      '/foo/../_dsh/zen-remote/admin'
    ]
    for (const p of forbiddenPaths) {
      const fRes = await hostedH2Request(hostedPort, hostedSecret, routeId, '127.0.0.1', fqdn, certInfo.certPem, {
        ':method': 'POST',
        ':path': p,
        ':authority': '127.0.0.1:' + proxyPort,
        'x-forwarded-for': '127.0.0.1',
        origin: 'http://127.0.0.1',
        cookie: cookieVal,
        'content-type': 'application/json'
      }, JSON.stringify({ action: 'revoke-all' }))
      assert.equal(fRes.status, 403, `Expected 403 on hosted ingress for ${p}, got ${fRes.status}`)
    }

    // 6. HTTP/1.1 WebSocket upgrade over hosted TLS + WS admin redline.
    const wsRawBad = await connectHostedRaw(hostedPort, hmacPreface(hostedSecret, routeId, 1, '198.51.100.7'))
    const wsTlsBad = tls.connect({ socket: wsRawBad, servername: fqdn, ca: certInfo.certPem, ALPNProtocols: ['http/1.1'] })
    await new Promise((r, j) => { wsTlsBad.once('secureConnect', r); wsTlsBad.once('error', j) })
    wsTlsBad.write(`GET /_dsh/zen-remote/admin/ws HTTP/1.1\r\nHost: 127.0.0.1\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nCookie: ${cookieVal}\r\n\r\n`)
    const badWsResp = await new Promise((r) => wsTlsBad.once('data', (d) => r(d.toString('utf8'))))
    assert.match(badWsResp, /^HTTP\/1\.1 403 /)
    wsTlsBad.destroy()

    const wsRawSharesBad = await connectHostedRaw(hostedPort, hmacPreface(hostedSecret, routeId, 1, '198.51.100.7'))
    const wsTlsSharesBad = tls.connect({ socket: wsRawSharesBad, servername: fqdn, ca: certInfo.certPem, ALPNProtocols: ['http/1.1'] })
    await new Promise((r, j) => { wsTlsSharesBad.once('secureConnect', r); wsTlsSharesBad.once('error', j) })
    wsTlsSharesBad.write(`GET /_dsh/zen-remote/admin/shares HTTP/1.1\r\nHost: ${fqdn}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nCookie: ${cookieVal}\r\n\r\n`)
    const badSharesWsResp = await new Promise((r) => wsTlsSharesBad.once('data', (d) => r(d.toString('utf8'))))
    assert.match(badSharesWsResp, /^HTTP\/1\.1 403 /)
    wsTlsSharesBad.destroy()

    const wsRawOk = await connectHostedRaw(hostedPort, hmacPreface(hostedSecret, routeId, 1, '198.51.100.7'))
    const wsTlsOk = tls.connect({ socket: wsRawOk, servername: fqdn, ca: certInfo.certPem, ALPNProtocols: ['http/1.1'] })
    await new Promise((r, j) => { wsTlsOk.once('secureConnect', r); wsTlsOk.once('error', j) })
    wsTlsOk.write(`GET /ws/session HTTP/1.1\r\nHost: ${fqdn}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nCookie: ${cookieVal}\r\n\r\n`)
    const okWsResp = await new Promise((r) => wsTlsOk.once('data', (d) => r(d.toString('utf8'))))
    assert.match(okWsResp, /^HTTP\/1\.1 101 /)
    assert.equal(wsUpgraded, true)
    wsTlsOk.destroy()

    // 7. Grant flow: pending approval -> desktop approve-hosted -> poll issues cookie; then autoApproveSameAccount=true.
    const pendRes = await hostedH2Request(hostedPort, hostedSecret, routeId, '198.51.100.9', fqdn, certInfo.certPem, {
      ':method': 'POST',
      ':path': '/lan-gate/hosted/redeem',
      'content-type': 'application/json'
    }, JSON.stringify({ grant: 'good-grant', name: 'iPhone Safari' }))
    assert.equal(pendRes.status, 202)
    const pendBody = JSON.parse(pendRes.body)
    assert.equal(pendBody.status, 'pending')
    assert.ok(pendBody.pendingId)
    assert.equal(verifyCalls[0].secret, hostedSecret)

    const approveRes = await request(gw.port, {
      method: 'POST',
      path: '/lan-gate/action',
      body: {
        action: 'approve-hosted',
        pendingId: pendBody.pendingId
      }
    })
    assert.equal(approveRes.status, 200)

    const pollRes = await hostedH2Request(hostedPort, hostedSecret, routeId, '198.51.100.9', fqdn, certInfo.certPem, {
      ':method': 'GET',
      ':path': `/lan-gate/hosted/redeem/poll?pendingId=${encodeURIComponent(pendBody.pendingId)}`
    })
    assert.equal(pollRes.status, 200)
    assert.equal(JSON.parse(pollRes.body).status, 'approved')
    assert.match(String(pollRes.headers['set-cookie'] || ''), /lg_device=.*Secure/i)

    // Enable hostedAutoApproveSameAccount dynamically.
    const enableAuto = await request(gw.port, {
      method: 'POST',
      path: '/lan-gate/hosted/reload-cert',
      body: {
        keyPem: certInfo.keyPem,
        certPem: certInfo.certPem,
        autoApproveSameAccount: true
      }
    })
    assert.equal(enableAuto.status, 200)

    const autoRes = await hostedH2Request(hostedPort, hostedSecret, routeId, '198.51.100.10', fqdn, certInfo.certPem, {
      ':method': 'POST',
      ':path': '/lan-gate/hosted/redeem',
      'content-type': 'application/json'
    }, JSON.stringify({ grant: 'good-grant', name: 'Auto iPad' }))
    assert.equal(autoRes.status, 200)
    assert.equal(JSON.parse(autoRes.body).autoApproved, true)
    assert.match(String(autoRes.headers['set-cookie'] || ''), /lg_device=.*Secure/i)

    // 8. 32-connection cap: hold 32 sockets open, 33rd is destroyed immediately.
    const held = []
    for (let i = 0; i < 32; i++) {
      const s = await connectHostedRaw(hostedPort)
      held.push(s)
    }
    // Wait briefly so all 32 are accepted by server loop before opening #33.
    await new Promise((r) => setTimeout(r, 80))
    const sock33 = await connectHostedRaw(hostedPort, hmacPreface(hostedSecret, routeId, 1, '198.51.100.11'))
    assert.equal(await waitSocketClose(sock33, 2000), true)
    for (const s of held) s.destroy()
  } finally {
    try { gw.child.kill('SIGTERM') } catch {}
    await new Promise((r) => {
      if (gw.child.exitCode !== null) r()
      else gw.child.once('exit', r)
    })
    for (const s of upgradedSockets) s.destroy()
    await closeServerGracefully(upstream)
    await closeServerGracefully(grantServer)
    fs.rmSync(tempDir, { recursive: true, force: true })
    fs.rmSync(gw.home, { recursive: true, force: true })
  }
})
