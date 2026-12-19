'use strict'

const assert = require('node:assert/strict')
const crypto = require('node:crypto')
const fs = require('node:fs')
const http = require('node:http')
const http2 = require('node:http2')
const os = require('node:os')
const path = require('node:path')
const tls = require('node:tls')
const net = require('node:net')
const { execFileSync } = require('node:child_process')
const test = require('node:test')
const { pathToFileURL } = require('node:url')
const { startGateway, startGatewayAt, stopAll, request, freePort } = require('./util.cjs')

const QR_URL = pathToFileURL(path.join(__dirname, '..', 'lib', 'client-data', 'qr.js')).href
const ADMIN_URL = pathToFileURL(path.join(__dirname, '..', 'lib', 'admin-routes.js')).href
const CONFIG_URL = pathToFileURL(path.join(__dirname, '..', 'lib', 'config.js')).href

function makeCert(dir, fqdn) {
  const keyPath = path.join(dir, 'leaf.key.pem')
  const certPath = path.join(dir, 'leaf.cert.pem')
  execFileSync('openssl', [
    'req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1',
    '-keyout', keyPath, '-out', certPath, '-days', '14', '-nodes',
    '-subj', `/CN=${fqdn}`, '-addext', `subjectAltName=DNS:${fqdn}`
  ], { stdio: 'ignore' })
  return { keyPem: fs.readFileSync(keyPath, 'utf8'), certPem: fs.readFileSync(certPath, 'utf8') }
}

async function h2HostedReq(hostedPort, hostedSecret, routeId, clientIp, fqdn, certPem, headers, body) {
  const raw = net.connect(hostedPort, '127.0.0.1')
  await new Promise((resolve, reject) => {
    raw.once('connect', resolve)
    raw.once('error', reject)
  })
  const hmac = crypto.createHmac('sha256', hostedSecret).update(`${routeId}|1|${clientIp}`).digest('hex')
  raw.write(`ZRH1 ${routeId} 1 ${clientIp} ${hmac}\n`)
  const sock = tls.connect({ socket: raw, servername: fqdn, ca: certPem, checkServerIdentity: () => undefined, ALPNProtocols: ['h2'] })
  await new Promise((resolve, reject) => { sock.once('secureConnect', resolve); sock.once('error', reject) })
  const client = http2.connect(`https://${fqdn}`, { createConnection: () => sock })
  try {
    return await new Promise((resolve, reject) => {
      const req = client.request(headers)
      let resH = {}
      const chunks = []
      req.on('response', (h) => { resH = h })
      req.on('data', (c) => chunks.push(c))
      req.on('end', () => resolve({ status: resH[':status'], headers: resH, body: Buffer.concat(chunks).toString('utf8') }))
      req.on('error', reject)
      if (body) req.end(body)
      else req.end()
    })
  } finally {
    client.close()
  }
}

test('Slice 3: qrPngDataUrl produces a valid 1-bit PNG data URL', async () => {
  const { qrPngDataUrl, qrMatrix } = await import(QR_URL)
  for (const url of [
    'https://d-0123456789abcdef.example.test/lan-gate/hosted/redeem?ticket=abc123',
    'https://d-c9e50f7a1a0524b7.pwa.example.test/lan-gate/hosted/redeem?ticket=53d5f4c105a40bcda5da9baa64bf12dc547f3a8c1e48fa30',
  ]) {
    const matrix = qrMatrix(url)
    assert.ok(matrix, `expected matrix for ${url.length}-byte URL`)
    const dataUrl = qrPngDataUrl(url, { scale: 4, margin: 2 })
    assert.ok(dataUrl && dataUrl.startsWith('data:image/png;base64,'))
    const buf = Buffer.from(dataUrl.slice('data:image/png;base64,'.length), 'base64')
    assert.deepEqual(buf.subarray(0, 8), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))
    assert.equal(buf.subarray(12, 16).toString('ascii'), 'IHDR')
    const expectedSize = (matrix.length + 4) * 4
    assert.equal(buf.readUInt32BE(16), expectedSize)
    assert.equal(buf.readUInt32BE(20), expectedSize)
    assert.equal(buf[24], 1)
    assert.equal(buf[25], 0)
  }
  assert.equal(qrPngDataUrl('x'.repeat(500)), null)
})

test('Slice 3: DEFAULTS.hostedAutoApproveSameAccount is true and admin-routes guards new hosted actions', async () => {
  const { DEFAULTS } = await import(CONFIG_URL)
  assert.equal(DEFAULTS.hostedAutoApproveSameAccount, true)

  const { createAdminHandler, ADMIN_HOSTED_TICKET_ROUTE, ADMIN_ACTION_ROUTE, ADMIN_STATUS_ROUTE } = await import(ADMIN_URL)
  const gw = http.createServer((req, res) => {
    if (req.url === '/lan-gate/status') {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({
        state: 'running',
        hosted: { enabled: true, pendingApprovals: [{ id: 'p1', name: 'Phone', ua: 'UA', ip: '1.2.3.4', createdAt: 1, expiresAt: 9999999999999 }] },
      }))
      return
    }
    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({ ok: true, ticket: 'tk1', expiresAt: 123456, fqdn: 'd-1.example.test', loginUrl: 'https://d-1.example.test/lan-gate/hosted/redeem?ticket=tk1' }))
  })
  const gwPort = await freePort()
  await new Promise((r) => gw.listen(gwPort, '127.0.0.1', r))
  const admin = http.createServer(createAdminHandler({
    admit: () => ({ peer: {} }),
    gatewayBase: `http://127.0.0.1:${gwPort}`,
    getConfig: () => ({ values: { ...DEFAULTS }, sources: Object.fromEntries(Object.keys(DEFAULTS).map((k) => [k, 'default'])) }),
  }))
  const adminPort = await freePort()
  await new Promise((r) => admin.listen(adminPort, '127.0.0.1', r))
  try {
    const remoteTicket = await request(adminPort, {
      method: 'POST', path: ADMIN_HOSTED_TICKET_ROUTE, headers: { 'x-zen-remote-via': 'gateway', origin: `http://127.0.0.1:${adminPort}` }, body: {},
    })
    assert.equal(remoteTicket.status, 403)

    const remoteStatus = await request(adminPort, { path: ADMIN_STATUS_ROUTE, headers: { 'x-zen-remote-via': 'gateway' } })
    assert.equal(remoteStatus.status, 200)
    assert.deepEqual(JSON.parse(remoteStatus.body).gateway.hosted.pendingApprovals, [])

    const localTicket = await request(adminPort, {
      method: 'POST', path: ADMIN_HOSTED_TICKET_ROUTE, headers: { origin: `http://127.0.0.1:${adminPort}` }, body: {},
    })
    assert.equal(localTicket.status, 200)
    assert.equal(JSON.parse(localTicket.body).loginUrl, 'https://d-1.example.test/lan-gate/hosted/redeem?ticket=tk1')

    const localAutoToggle = await request(adminPort, {
      method: 'POST', path: ADMIN_ACTION_ROUTE, headers: { origin: `http://127.0.0.1:${adminPort}` }, body: { action: 'set-hosted-auto-approve', enabled: false },
    })
    assert.equal(localAutoToggle.status, 200)
  } finally {
    gw.closeAllConnections?.()
    admin.closeAllConnections?.()
    await Promise.all([stopAll(gw, null), stopAll(admin, null)])
  }
})

test('Slice 3: hosted ticket, set-hosted-auto-approve, and autoApprove:false pending approval end-to-end', async () => {
  const upstreamPort = await freePort()
  const proxyPort = await freePort()
  const grantPort = await freePort()
  const hostedSecret = crypto.randomBytes(32).toString('hex')
  const routeId = 'fedcba9876543210'
  const fqdn = `d-${routeId}.example.test`
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zr-hosted-ux-'))
  const cert = makeCert(tempDir, fqdn)

  const upstream = http.createServer((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/html' })
    res.end('<html><head></head><body><div id="root">ok</div></body></html>')
  })
  const grantSrv = http.createServer((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' })
    // Explicitly autoApprove: false (user unchecked instant sign-in on console)
    res.end(JSON.stringify({ ok: true, sameAccount: true, autoApprove: false, deviceLabel: 'Phone Safari' }))
  })
  await new Promise((r) => upstream.listen(upstreamPort, '127.0.0.1', r))
  await new Promise((r) => grantSrv.listen(grantPort, '127.0.0.1', r))

  const gw = startGateway(proxyPort, upstreamPort, {
    LAN_GATE_HOSTED_SECRET: hostedSecret,
    LAN_GATE_HOSTED_PORT: '0',
    LAN_GATE_HOSTED_AUTO_APPROVE_SAME_ACCOUNT: 'true',
    LAN_GATE_HOSTED_GRANT_VERIFY_URL: `http://127.0.0.1:${grantPort}/verify`,
  })
  try {
    await gw.ready
    const reload = await request(gw.port, {
      method: 'POST', path: '/lan-gate/hosted/reload-cert',
      body: { keyPem: cert.keyPem, certPem: cert.certPem, routeId, fqdn },
    })
    assert.equal(reload.status, 200)
    assert.equal(JSON.parse(reload.body).fqdn, fqdn)

    const st0 = JSON.parse((await request(gw.port, { path: '/lan-gate/status' })).body)
    const hostedPort = st0.hosted.port
    assert.equal(st0.hosted.fqdn, fqdn)
    assert.equal(st0.hosted.autoApproveSameAccount, true)

    // Toggle autoApprove off live
    const offRes = await request(gw.port, {
      method: 'POST', path: '/lan-gate/action', body: { action: 'set-hosted-auto-approve', enabled: false },
    })
    assert.equal(offRes.status, 200)
    const st1 = JSON.parse((await request(gw.port, { path: '/lan-gate/status' })).body)
    assert.equal(st1.hosted.autoApproveSameAccount, false)

    // Pre-approved ticket includes full fqdn + loginUrl
    const tRes = await request(gw.port, { method: 'POST', path: '/lan-gate/hosted/preapproved-ticket', body: {} })
    const tBody = JSON.parse(tRes.body)
    assert.equal(tBody.ok, true)
    assert.equal(tBody.fqdn, fqdn)
    assert.ok(tBody.loginUrl.startsWith(`https://${fqdn}/lan-gate/hosted/redeem?ticket=`))

    // Even if autoApproveSameAccount is turned back ON on desktop, autoApprove:false from console still enters pending!
    await request(gw.port, { method: 'POST', path: '/lan-gate/action', body: { action: 'set-hosted-auto-approve', enabled: true } })
    const pend = await h2HostedReq(hostedPort, hostedSecret, routeId, '203.0.113.5', fqdn, cert.certPem, {
      ':method': 'POST', ':path': '/lan-gate/hosted/redeem', 'content-type': 'application/json',
    }, JSON.stringify({ grant: 'manual-grant-token', name: 'My iPhone' }))
    assert.equal(pend.status, 202)
    const { pendingId } = JSON.parse(pend.body)

    const st2 = JSON.parse((await request(gw.port, { path: '/lan-gate/status' })).body)
    assert.equal(st2.hosted.pendingApprovals.length, 1)
    assert.equal(st2.hosted.pendingApprovals[0].id, pendingId)

    const app = await request(gw.port, { method: 'POST', path: '/lan-gate/action', body: { action: 'approve-hosted', pendingId } })
    assert.equal(app.status, 200)
    const poll = await h2HostedReq(hostedPort, hostedSecret, routeId, '203.0.113.5', fqdn, cert.certPem, {
      ':method': 'GET', ':path': `/lan-gate/hosted/redeem/poll?pendingId=${encodeURIComponent(pendingId)}`,
    })
    assert.equal(poll.status, 200)
    assert.equal(JSON.parse(poll.body).status, 'approved')
    assert.match(String(poll.headers['set-cookie'] || ''), /lg_device=.*Secure/i)
  } finally {
    upstream.closeAllConnections?.()
    grantSrv.closeAllConnections?.()
    await Promise.all([stopAll(upstream, gw.child), stopAll(grantSrv, null)])
    fs.rmSync(tempDir, { recursive: true, force: true })
  }
})

test('iOS PWA handoff: 7-day persistence across restart, single-use disk deletion, and revoke/demote invalidation', async () => {
  const upstreamPort = await freePort()
  const hostedSecret = crypto.randomBytes(32).toString('hex')
  const routeId = 'fedcba9876543219'
  const fqdn = `d-${routeId}.example.test`
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zr-pwa-handoff-'))
  const dshHome = path.join(tempDir, 'dsh-home')
  fs.mkdirSync(dshHome, { recursive: true })
  const statePath = path.join(dshHome, 'lan-gate-state.json')
  const cert = makeCert(tempDir, fqdn)

  const upstream = http.createServer((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
    res.end('<!doctype html><html><head><link rel="manifest" href="/manifest.webmanifest"></head><body><div id="root">ok</div></body></html>')
  })
  await new Promise((r) => upstream.listen(upstreamPort, '127.0.0.1', r))

  const gatewayEnv = {
    LAN_GATE_HOSTED_SECRET: hostedSecret,
    LAN_GATE_HOSTED_PORT: '0',
  }
  const gw1 = startGatewayAt(dshHome, await freePort(), upstreamPort, gatewayEnv)
  let gw2 = null
  try {
    await gw1.ready
    await request(gw1.port, {
      method: 'POST', path: '/lan-gate/hosted/reload-cert',
      body: { keyPem: cert.keyPem, certPem: cert.certPem, routeId, fqdn },
    })
    const st1 = JSON.parse((await request(gw1.port, { path: '/lan-gate/status' })).body)
    const hostedPort1 = st1.hosted.port

    // Pair mobile Safari session via pre-approved ticket
    const tRes = await request(gw1.port, { method: 'POST', path: '/lan-gate/hosted/preapproved-ticket', body: { name: 'Safari iOS' } })
    const { ticket } = JSON.parse(tRes.body)
    const redeemRes = await h2HostedReq(hostedPort1, hostedSecret, routeId, '203.0.113.8', fqdn, cert.certPem, {
      ':method': 'GET', ':path': `/lan-gate/hosted/redeem?ticket=${encodeURIComponent(ticket)}`, accept: 'application/json',
    })
    assert.equal(redeemRes.status, 200)
    const safariCookie = String(redeemRes.headers['set-cookie']?.[0] || '').split(';')[0]
    assert.match(safariCookie, /^lg_device=/)
    const deviceId = JSON.parse(redeemRes.body).id

    // 1. Authenticated HTML embeds manifest with 7-day handoff token and reuses it while >24h left
    const htmlRes = await h2HostedReq(hostedPort1, hostedSecret, routeId, '203.0.113.8', fqdn, cert.certPem, {
      ':method': 'GET', ':path': '/', cookie: safariCookie, accept: 'text/html',
    })
    assert.equal(htmlRes.status, 200)
    const m = htmlRes.body.match(/<link rel="manifest" href="(\/pwa\/manifest\.json\?handoff=([^"]+))"/)
    assert.ok(m, 'authenticated HTML must carry one-time handoff manifest URL')
    const manifestPath = m[1]
    const tok1 = decodeURIComponent(m[2])

    const htmlResRepeat = await h2HostedReq(hostedPort1, hostedSecret, routeId, '203.0.113.8', fqdn, cert.certPem, {
      ':method': 'GET', ':path': '/', cookie: safariCookie, accept: 'text/html',
    })
    assert.ok(htmlResRepeat.body.includes(manifestPath), 'fresh >24h handoff token should be reused')

    const disk1 = JSON.parse(fs.readFileSync(statePath, 'utf8'))
    if (process.platform !== 'win32') {
      assert.equal(fs.statSync(statePath).mode & 0o777, 0o600)
    }
    assert.ok(disk1.installHandoffs?.[tok1], 'handoff token persisted to 0600 lan-gate-state.json')
    const ttlMs = disk1.installHandoffs[tok1].expiresAt - Date.now()
    assert.ok(ttlMs > 6.9 * 24 * 3600_000 && ttlMs <= 7.05 * 24 * 3600_000, `expected 7d TTL, got ${ttlMs}`)

    // Stop gateway #1, inject expired & orphan-device entries into state file, then start gateway #2
    await stopAll(null, gw1.child, { keepHome: true })
    disk1.installHandoffs['expired-tok'] = { deviceId, expiresAt: Date.now() - 1000 }
    disk1.installHandoffs['orphan-tok'] = { deviceId: 'ghost-device', expiresAt: Date.now() + 86_400_000 }
    fs.writeFileSync(statePath, JSON.stringify(disk1, null, 2), { mode: 0o600 })

    gw2 = startGatewayAt(dshHome, await freePort(), upstreamPort, gatewayEnv)
    await gw2.ready
    await request(gw2.port, {
      method: 'POST', path: '/lan-gate/hosted/reload-cert',
      body: { keyPem: cert.keyPem, certPem: cert.certPem, routeId, fqdn },
    })
    const st2 = JSON.parse((await request(gw2.port, { path: '/lan-gate/status' })).body)
    const hostedPort2 = st2.hosted.port

    // Startup pruned expired/orphan entries while retaining valid 7-day token
    const diskAfterRestart = JSON.parse(fs.readFileSync(statePath, 'utf8'))
    assert.equal(diskAfterRestart.installHandoffs['expired-tok'], undefined)
    assert.equal(diskAfterRestart.installHandoffs['orphan-tok'], undefined)
    assert.ok(diskAfterRestart.installHandoffs[tok1])

    // 2. Credential-less manifest fetch on restarted gateway returns start_url = /lan-gate/pwa-handoff?t=...
    const man1 = await h2HostedReq(hostedPort2, hostedSecret, routeId, '203.0.113.8', fqdn, cert.certPem, {
      ':method': 'GET', ':path': manifestPath,
    })
    const man2 = await h2HostedReq(hostedPort2, hostedSecret, routeId, '203.0.113.8', fqdn, cert.certPem, {
      ':method': 'GET', ':path': manifestPath,
    })
    assert.equal(man1.status, 200)
    assert.equal(man1.headers['cache-control'], 'no-store')
    const startUrl = JSON.parse(man1.body).start_url
    assert.ok(startUrl.startsWith('/lan-gate/pwa-handoff?t='))
    assert.equal(JSON.parse(man2.body).start_url, startUrl)

    // 3. First cold launch from iOS isolated Home Screen container exchanges persisted token and deletes it from disk
    const coldLaunch = await h2HostedReq(hostedPort2, hostedSecret, routeId, '203.0.113.8', fqdn, cert.certPem, {
      ':method': 'GET', ':path': startUrl,
    })
    assert.equal(coldLaunch.status, 303)
    assert.equal(coldLaunch.headers.location, '/')
    const pwaCookie = String(coldLaunch.headers['set-cookie']?.[0] || '').split(';')[0]
    assert.equal(pwaCookie, safariCookie)
    assert.match(String(coldLaunch.headers['set-cookie'] || ''), /HttpOnly/i)
    assert.match(String(coldLaunch.headers['set-cookie'] || ''), /Secure/i)

    const diskAfterRedeem = JSON.parse(fs.readFileSync(statePath, 'utf8'))
    assert.equal(diskAfterRedeem.installHandoffs?.[tok1], undefined, 'redeemed handoff token must be removed from disk immediately')

    // 4. Single-use replay without cookie sets NO cookie and redirects safely to /
    const replayNoCookie = await h2HostedReq(hostedPort2, hostedSecret, routeId, '203.0.113.9', fqdn, cert.certPem, {
      ':method': 'GET', ':path': startUrl,
    })
    assert.equal(replayNoCookie.status, 303)
    assert.equal(replayNoCookie.headers.location, '/')
    assert.equal(replayNoCookie.headers['set-cookie'], undefined)

    // 5. Repeat launch from Home Screen icon WITH PWA cookie redirects cleanly to /
    const warmLaunch = await h2HostedReq(hostedPort2, hostedSecret, routeId, '203.0.113.8', fqdn, cert.certPem, {
      ':method': 'GET', ':path': startUrl, cookie: pwaCookie,
    })
    assert.equal(warmLaunch.status, 303)
    assert.equal(warmLaunch.headers.location, '/')

    // 6. Revoking a device deletes its persisted handoff token from disk immediately
    const htmlRes2 = await h2HostedReq(hostedPort2, hostedSecret, routeId, '203.0.113.8', fqdn, cert.certPem, {
      ':method': 'GET', ':path': '/', cookie: safariCookie, accept: 'text/html',
    })
    const m2 = htmlRes2.body.match(/href="(\/pwa\/manifest\.json\?handoff=([^"]+))"/)
    assert.ok(m2)
    const manifestPath2 = m2[1]
    const tok2 = decodeURIComponent(m2[2])
    assert.ok(JSON.parse(fs.readFileSync(statePath, 'utf8')).installHandoffs[tok2])

    await request(gw2.port, { method: 'POST', path: '/lan-gate/action', body: { action: 'revoke', id: deviceId } })
    assert.equal(JSON.parse(fs.readFileSync(statePath, 'utf8')).installHandoffs[tok2], undefined, 'revoke must wipe handoff token from disk')

    const manAfterRevoke = await h2HostedReq(hostedPort2, hostedSecret, routeId, '203.0.113.8', fqdn, cert.certPem, {
      ':method': 'GET', ':path': manifestPath2,
    })
    assert.equal(JSON.parse(manAfterRevoke.body).start_url, '/')
    const handoffAfterRevoke = await h2HostedReq(hostedPort2, hostedSecret, routeId, '203.0.113.8', fqdn, cert.certPem, {
      ':method': 'GET', ':path': `/lan-gate/pwa-handoff?t=${encodeURIComponent(tok2)}`,
    })
    assert.equal(handoffAfterRevoke.status, 303)
    assert.equal(handoffAfterRevoke.headers['set-cookie'], undefined)

    // 7. Demoting a device to desktop-client also deletes its persisted handoff token from disk immediately
    const tRes2 = await request(gw2.port, { method: 'POST', path: '/lan-gate/hosted/preapproved-ticket', body: { name: 'Safari 2' } })
    const redeem2 = await h2HostedReq(hostedPort2, hostedSecret, routeId, '203.0.113.8', fqdn, cert.certPem, {
      ':method': 'GET', ':path': `/lan-gate/hosted/redeem?ticket=${encodeURIComponent(JSON.parse(tRes2.body).ticket)}`, accept: 'application/json',
    })
    const dev2Cookie = String(redeem2.headers['set-cookie']?.[0] || '').split(';')[0]
    const dev2Id = JSON.parse(redeem2.body).id
    const htmlRes3 = await h2HostedReq(hostedPort2, hostedSecret, routeId, '203.0.113.8', fqdn, cert.certPem, {
      ':method': 'GET', ':path': '/', cookie: dev2Cookie, accept: 'text/html',
    })
    const tok3 = decodeURIComponent(htmlRes3.body.match(/href="\/pwa\/manifest\.json\?handoff=([^"]+)"/)[1])
    assert.ok(JSON.parse(fs.readFileSync(statePath, 'utf8')).installHandoffs[tok3])

    await request(gw2.port, { method: 'POST', path: '/lan-gate/action', body: { action: 'set-role', id: dev2Id, role: 'desktop-client' } })
    assert.equal(JSON.parse(fs.readFileSync(statePath, 'utf8')).installHandoffs[tok3], undefined, 'demoting to desktop-client must wipe handoff token from disk')
  } finally {
    upstream.closeAllConnections?.()
    await stopAll(upstream, gw2 ? gw2.child : gw1.child, { keepHome: true })
    if (gw2 && gw1.child.exitCode === null && gw1.child.signalCode === null) {
      await stopAll(null, gw1.child, { keepHome: true })
    }
    fs.rmSync(tempDir, { recursive: true, force: true })
  }
})

test('C-P1-2: reload-cert binds hosted.networkId, preapproved-ticket rejects mismatched networkId/routeId, and { clear: true } wipes stale state', async () => {
  const upstreamPort = await freePort()
  const hostedSecret = crypto.randomBytes(32).toString('hex')
  const routeA = 'aaaa1111bbbb2222'
  const netA = 'net-alpha'
  const fqdnA = `d-${routeA}.example.test`
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zr-hosted-net-'))
  const certA = makeCert(tempDir, fqdnA)
  const upstream = http.createServer((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/html' })
    res.end('<html><body>ok</body></html>')
  })
  await new Promise((r) => upstream.listen(upstreamPort, '127.0.0.1', r))

  const gw = startGateway(await freePort(), upstreamPort, {
    LAN_GATE_HOSTED_SECRET: hostedSecret,
    LAN_GATE_HOSTED_PORT: '0',
  })
  try {
    await gw.ready

    const reloadRes = await request(gw.port, {
      method: 'POST',
      path: '/lan-gate/hosted/reload-cert',
      body: { keyPem: certA.keyPem, certPem: certA.certPem, routeId: routeA, fqdn: fqdnA, networkId: netA },
    })
    assert.equal(reloadRes.status, 200)

    const statusA = JSON.parse((await request(gw.port, { path: '/lan-gate/status' })).body)
    assert.equal(statusA.hosted.ready, true)
    assert.equal(statusA.hosted.networkId, netA)
    assert.equal(statusA.hosted.routeId, routeA)

    const netMismatch = await request(gw.port, {
      method: 'POST',
      path: '/lan-gate/hosted/preapproved-ticket',
      body: { networkId: 'net-beta', routeId: routeA },
    })
    assert.equal(netMismatch.status, 409)
    assert.equal(JSON.parse(netMismatch.body).reason, 'network-mismatch')

    const routeMismatch = await request(gw.port, {
      method: 'POST',
      path: '/lan-gate/hosted/preapproved-ticket',
      body: { networkId: netA, routeId: 'wrong-route' },
    })
    assert.equal(routeMismatch.status, 409)
    assert.equal(JSON.parse(routeMismatch.body).reason, 'route-mismatch')

    const okTicket = await request(gw.port, {
      method: 'POST',
      path: '/lan-gate/hosted/preapproved-ticket',
      body: { networkId: netA, routeId: routeA },
    })
    assert.equal(okTicket.status, 200)
    const okTicketBody = JSON.parse(okTicket.body)
    assert.equal(okTicketBody.networkId, netA)
    assert.equal(okTicketBody.routeId, routeA)

    const clearRes = await request(gw.port, {
      method: 'POST',
      path: '/lan-gate/hosted/reload-cert',
      body: { clear: true },
    })
    assert.equal(clearRes.status, 200)

    const statusCleared = JSON.parse((await request(gw.port, { path: '/lan-gate/status' })).body)
    assert.equal(statusCleared.hosted.ready, false)
    assert.equal(statusCleared.hosted.networkId, null)
    assert.equal(statusCleared.hosted.routeId, null)

    const afterClear = await request(gw.port, {
      method: 'POST',
      path: '/lan-gate/hosted/preapproved-ticket',
      body: {},
    })
    assert.equal(afterClear.status, 409)
    assert.equal(JSON.parse(afterClear.body).reason, 'hosted-not-ready')
  } finally {
    upstream.closeAllConnections?.()
    await stopAll(upstream, gw.child)
    fs.rmSync(tempDir, { recursive: true, force: true })
  }
})

test('D-P1-1: Hosted grant redeem keeps working in the same gateway subprocess across A -> clear -> B without re-sending grantVerifyUrl', async () => {
  const upstreamPort = await freePort()
  const grantPort = await freePort()
  const hostedSecret = crypto.randomBytes(32).toString('hex')
  const routeA = 'aaaa000011112222'
  const routeB = 'bbbb333344445555'
  const fqdnA = `d-${routeA}.example.test`
  const fqdnB = `d-${routeB}.example.test`
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zr-hosted-grant-switch-'))
  const certA = makeCert(tempDir, fqdnA)
  const certB = makeCert(tempDir, fqdnB)
  const grantCalls = []

  const upstream = http.createServer((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/html' })
    res.end('<html><body>ok</body></html>')
  })
  const grantSrv = http.createServer((req, res) => {
    let raw = ''
    req.on('data', (c) => { raw += c })
    req.on('end', () => {
      grantCalls.push({ url: req.url, body: raw })
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ ok: true, sameAccount: true, autoApprove: true, deviceLabel: 'Phone B' }))
    })
  })
  await Promise.all([
    new Promise((r) => upstream.listen(upstreamPort, '127.0.0.1', r)),
    new Promise((r) => grantSrv.listen(grantPort, '127.0.0.1', r)),
  ])

  const gw = startGateway(await freePort(), upstreamPort, {
    LAN_GATE_HOSTED_SECRET: hostedSecret,
    LAN_GATE_HOSTED_PORT: '0',
    LAN_GATE_HOSTED_AUTO_APPROVE_SAME_ACCOUNT: 'true',
    LAN_GATE_HOSTED_GRANT_VERIFY_URL: `http://127.0.0.1:${grantPort}/verify`,
  })
  try {
    await gw.ready

    const loadA = await request(gw.port, {
      method: 'POST',
      path: '/lan-gate/hosted/reload-cert',
      body: { keyPem: certA.keyPem, certPem: certA.certPem, routeId: routeA, fqdn: fqdnA, networkId: 'net-A' },
    })
    assert.equal(loadA.status, 200)

    const clearRes = await request(gw.port, {
      method: 'POST',
      path: '/lan-gate/hosted/reload-cert',
      body: { clear: true },
    })
    assert.equal(clearRes.status, 200)

    // Load Network B deliberately omitting grantVerifyUrl (matches HostedPwaManager)
    const loadB = await request(gw.port, {
      method: 'POST',
      path: '/lan-gate/hosted/reload-cert',
      body: { keyPem: certB.keyPem, certPem: certB.certPem, routeId: routeB, fqdn: fqdnB, networkId: 'net-B' },
    })
    assert.equal(loadB.status, 200)

    const statusB = JSON.parse((await request(gw.port, { path: '/lan-gate/status' })).body)
    assert.equal(statusB.hosted.ready, true)
    assert.equal(statusB.hosted.networkId, 'net-B')

    const redeemB = await h2HostedReq(
      statusB.hosted.port,
      hostedSecret,
      routeB,
      '203.0.113.19',
      fqdnB,
      certB.certPem,
      { ':method': 'GET', ':path': '/lan-gate/hosted/redeem?grant=g-netB', accept: 'application/json' },
    )
    assert.equal(redeemB.status, 200, `expected grant redeem to succeed after A -> clear -> B, got ${redeemB.status}: ${redeemB.body}`)
    assert.match(String(redeemB.headers['set-cookie']?.[0] || ''), /^lg_device=/)
    assert.equal(grantCalls.length, 1)
  } finally {
    upstream.closeAllConnections?.()
    grantSrv.closeAllConnections?.()
    await Promise.all([stopAll(upstream, gw.child), stopAll(grantSrv, null)])
    fs.rmSync(tempDir, { recursive: true, force: true })
  }
})
