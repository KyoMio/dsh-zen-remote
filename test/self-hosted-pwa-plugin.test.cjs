'use strict'

const assert = require('node:assert/strict')
const crypto = require('node:crypto')
const fs = require('node:fs')
const http = require('node:http')
const net = require('node:net')
const os = require('node:os')
const path = require('node:path')
const test = require('node:test')
const { pathToFileURL } = require('node:url')

const { startGatewayAt, stopAll } = require('./util.cjs')
const { createCleanupStack } = require('./helpers/cleanup.cjs')
const { waitFor } = require('./helpers/wait.cjs')

const PROTOCOL_URL = pathToFileURL(path.join(__dirname, '..', 'lib', 'hosted-pwa', 'protocol.js')).href
const SPLICE_URL = pathToFileURL(path.join(__dirname, '..', 'lib', 'hosted-pwa', 'splice-client.js')).href
const MANAGER_URL = pathToFileURL(path.join(__dirname, '..', 'lib', 'hosted-pwa', 'manager.js')).href
const ENGINE_URL = pathToFileURL(path.join(__dirname, '..', 'lib', 'peer', 'engine.js')).href
const POOL_URL = pathToFileURL(path.join(__dirname, '..', 'lib', 'relay-pool.js')).href
const CRYPTO_URL = pathToFileURL(path.join(__dirname, '..', 'lib', 'peer', 'crypto.js')).href
const STATE_STORE_URL = pathToFileURL(path.join(__dirname, '..', 'lib', 'state-store.js')).href
const SETTINGS_FORM_URL = pathToFileURL(path.join(__dirname, '..', 'src', 'client-data', 'settings-form.ts')).href
const ADMIN_ROUTES_URL = pathToFileURL(path.join(__dirname, '..', 'lib', 'admin-routes.js')).href

const WS_MAGIC = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11'

function makeWsFrame(opcode, payloadBuf) {
  const payload = Buffer.isBuffer(payloadBuf) ? payloadBuf : Buffer.from(payloadBuf)
  const len = payload.length
  const hdr = len < 126
    ? Buffer.from([0x80 | opcode, len])
    : Buffer.from([0x80 | opcode, 126, (len >> 8) & 0xff, len & 0xff])
  return Buffer.concat([hdr, payload])
}

function attachWsServerParser(socket, onMessage) {
  let buf = Buffer.alloc(0)
  socket.on('data', (chunk) => {
    buf = Buffer.concat([buf, chunk])
    while (buf.length >= 2) {
      const opcode = buf[0] & 0x0f
      const masked = (buf[1] & 0x80) !== 0
      let len = buf[1] & 0x7f
      let off = 2
      if (len === 126) {
        if (buf.length < 4) return
        len = buf.readUInt16BE(2)
        off = 4
      } else if (len === 127) {
        if (buf.length < 10) return
        len = Number(buf.readBigUInt64BE(2))
        off = 10
      }
      const need = off + (masked ? 4 : 0) + len
      if (buf.length < need) return
      let body = buf.subarray(off + (masked ? 4 : 0), need)
      if (masked) {
        const mask = buf.subarray(off, off + 4)
        body = Buffer.from(body)
        for (let i = 0; i < body.length; i++) body[i] ^= mask[i & 3]
      }
      buf = buf.subarray(need)
      if (opcode === 0x08) {
        try { socket.end(makeWsFrame(0x08, Buffer.alloc(0))) } catch { /* socket may already be closed */ }
        return
      }
      if (opcode === 0x09) {
        socket.write(makeWsFrame(0x0a, body))
        continue
      }
      onMessage(body, opcode === 0x02)
    }
  })
}

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix))
}

function buildSelfSignedPem(dir) {
  const { execFileSync } = require('node:child_process')
  const keyPath = path.join(dir, 'key.pem')
  const certPath = path.join(dir, 'cert.pem')
  execFileSync('openssl', [
    'req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1',
    '-keyout', keyPath, '-out', certPath, '-days', '7', '-nodes', '-subj', '/CN=d-test.example.test',
  ], { stdio: 'ignore' })
  return {
    keyPem: fs.readFileSync(keyPath, 'utf8'),
    certPem: fs.readFileSync(certPath, 'utf8'),
  }
}

test('HostedOpenMeta protocol & resolveHostedPwaPresentation cover gateway-tls and synced guidance cases', async () => {
  const { encodeOpenPayload, parseOpenPayload } = await import(PROTOCOL_URL)
  const { resolveHostedPwaPresentation } = await import(SETTINGS_FORM_URL)

  const openBuf = encodeOpenPayload({
    v: 1,
    routeId: '0123456789abcdef',
    generation: 2,
    connId: 'conn-12345678',
    sni: 'mac.zr.example.com',
    clientIp: '198.51.100.4',
    transport: 'plain-http',
  }, Buffer.from('GET / HTTP/1.1\r\n\r\n'))
  const decoded = parseOpenPayload(openBuf)
  assert.ok(decoded)
  assert.equal(decoded.meta.transport, 'plain-http')
  assert.equal(decoded.initialBytes.toString('utf8'), 'GET / HTTP/1.1\r\n\r\n')

  const badTransport = encodeOpenPayload({
    v: 1,
    routeId: '0123456789abcdef',
    generation: 1,
    connId: 'conn-12345678',
    sni: 'mac.zr.example.com',
    clientIp: '198.51.100.4',
    transport: 'ftp',
  })
  assert.equal(parseOpenPayload(badTransport), null)

  const readyView = resolveHostedPwaPresentation({
    role: 'peer',
    hostedStatus: {
      enabled: true,
      mode: 'gateway-tls',
      ready: true,
      fqdn: 'mac.zr.example.com',
      publicUrl: 'https://mac.zr.example.com:19393',
    },
    hostedGuidance: null,
  })
  assert.equal(readyView.readyUrl, 'https://mac.zr.example.com:19393/')
  assert.equal(readyView.readyMode, 'gateway-tls')
  assert.equal(readyView.guidanceReasonKey, null)

  const extView = resolveHostedPwaPresentation({
    role: 'peer',
    hostedStatus: { enabled: false },
    hostedGuidance: {
      mode: 'gateway-tls',
      status: 'unconfigured_external',
      reason: 'external_domain_required',
      tlsMode: 'external',
      baseDomain: null,
      suggestedBaseDomain: null,
      tutorialUrl: 'https://zen-remote.com/docs/gateway',
      gatewayConsoleUrl: 'https://zr.example.com',
    },
  })
  assert.equal(extView.readyUrl, null)
  assert.equal(extView.guidanceReasonKey, 'wizard.peer.pwaGuideExternalUnconfigured')
  assert.equal(extView.guidanceTitleKey, 'wizard.peer.pwaNotConfiguredTitle')
  assert.equal(extView.showSelfHostedTutorial, true)
  assert.equal(extView.tutorialUrl, 'https://zen-remote.com/docs/gateway')
  assert.equal(extView.consoleUrl, 'https://zr.example.com')

  const singleCertView = resolveHostedPwaPresentation({
    role: 'peer',
    hostedStatus: { enabled: false },
    hostedGuidance: {
      mode: 'gateway-tls',
      status: 'misconfigured',
      reason: 'cert_missing_wildcard',
      tlsMode: 'native',
      baseDomain: null,
      suggestedBaseDomain: null,
      tutorialUrl: 'javascript:alert(1)',
      gatewayConsoleUrl: 'https://zr.example.com:19393',
    },
  })
  assert.equal(singleCertView.guidanceReasonKey, 'wizard.peer.pwaGuideCertMissingWildcard')
  assert.equal(singleCertView.guidanceTitleKey, 'wizard.peer.pwaMisconfiguredTitle')
  assert.equal(singleCertView.showSelfHostedTutorial, true)
  assert.equal(singleCertView.tutorialUrl, null)
  assert.equal(singleCertView.consoleUrl, 'https://zr.example.com:19393')

  const limitView = resolveHostedPwaPresentation({
    role: 'peer',
    hostedStatus: { enabled: true, ready: false, certLoaded: false, networkId: null },
    hostedGuidance: {
      mode: 'tls-passthrough',
      status: 'disabled',
      reason: 'hosted_route_limit_reached',
      tlsMode: null,
      baseDomain: null,
      suggestedBaseDomain: null,
      tutorialUrl: null,
      gatewayConsoleUrl: 'https://gw.example.test',
      hostedRoutesUsed: 1,
      hostedRoutesLimit: 1,
    },
  })
  assert.equal(limitView.readyUrl, null)
  assert.equal(limitView.guidanceReasonKey, 'wizard.peer.pwaGuideRouteLimitReached')
  assert.equal(limitView.guidanceTitleKey, 'wizard.peer.pwaRouteLimitTitle')
  assert.equal(limitView.showSelfHostedTutorial, false)
  assert.equal(limitView.hostedRoutesUsed, 1)
  assert.equal(limitView.hostedRoutesLimit, 1)
  assert.equal(limitView.consoleUrl, 'https://gw.example.test')

  const disabledByUserView = resolveHostedPwaPresentation({
    role: 'peer',
    hostedStatus: { enabled: true, ready: false, certLoaded: false, networkId: null },
    hostedGuidance: {
      mode: 'tls-passthrough',
      status: 'disabled',
      reason: 'disabled_by_user',
      tlsMode: null,
      baseDomain: null,
      suggestedBaseDomain: null,
      tutorialUrl: null,
      gatewayConsoleUrl: 'https://gw.example.test/networks/n1',
      hostedRoutesUsed: -2,
      hostedRoutesLimit: 1.5,
    },
  })
  assert.equal(disabledByUserView.readyUrl, null)
  assert.equal(disabledByUserView.guidanceReasonKey, 'wizard.peer.pwaGuideDisabledByUser')
  assert.equal(disabledByUserView.guidanceTitleKey, 'wizard.peer.pwaDisabledByUserTitle')
  assert.equal(disabledByUserView.showSelfHostedTutorial, false)
  assert.equal(disabledByUserView.hostedRoutesUsed, null)
  assert.equal(disabledByUserView.hostedRoutesLimit, null)
  assert.equal(disabledByUserView.consoleUrl, 'https://gw.example.test/networks/n1')

  const staleOtherNetworkView = resolveHostedPwaPresentation({
    role: 'peer',
    peerNetworkId: 'net-new-limit',
    hostedStatus: {
      enabled: true,
      ready: true,
      certLoaded: true,
      networkId: 'net-old-ready',
      fqdn: 'd-old.pwa.example.test',
      publicUrl: 'https://d-old.pwa.example.test',
    },
    hostedGuidance: {
      mode: 'tls-passthrough',
      status: 'disabled',
      reason: 'hosted_route_limit_reached',
      tlsMode: null,
      baseDomain: null,
      suggestedBaseDomain: null,
      tutorialUrl: null,
      gatewayConsoleUrl: 'https://gw.example.test',
      hostedRoutesUsed: 1,
      hostedRoutesLimit: 1,
    },
  })
  assert.equal(staleOtherNetworkView.readyUrl, null)
  assert.equal(staleOtherNetworkView.guidanceReasonKey, 'wizard.peer.pwaGuideRouteLimitReached')
  assert.equal(staleOtherNetworkView.guidanceTitleKey, 'wizard.peer.pwaRouteLimitTitle')
  assert.equal(staleOtherNetworkView.showSelfHostedTutorial, false)
  assert.equal(staleOtherNetworkView.hostedRoutesUsed, 1)
  assert.equal(staleOtherNetworkView.hostedRoutesLimit, 1)

  const hostRoleView = resolveHostedPwaPresentation({
    role: 'host',
    hostedStatus: { enabled: false },
    hostedGuidance: {
      mode: 'gateway-tls',
      status: 'unconfigured_external',
      reason: 'external_domain_required',
      tlsMode: 'external',
      baseDomain: null,
      suggestedBaseDomain: null,
      tutorialUrl: 'https://zen-remote.com/docs/gateway',
    },
  })
  assert.equal(hostRoleView.guidanceReasonKey, null)
  assert.equal(hostRoleView.guidanceTitleKey, null)
  assert.equal(hostRoleView.showSelfHostedTutorial, false)
})

test('Plugin self-hosted gateway-tls pipeline: ZRH1P HTTP/WS proxy, security boundaries, reload-cert mode gate & ADMIN_STATUS_ROUTE guidance', async () => {
  const { HostedFrameType, decodeHostedFrame, encodeHostedFrame, encodeOpenPayload } = await import(PROTOCOL_URL)
  const { HostedSpliceClient } = await import(SPLICE_URL)
  const { HostedPwaManager } = await import(MANAGER_URL)
  const { createPeerEngine } = await import(ENGINE_URL)
  const { createRelayPool } = await import(POOL_URL)
  const { generatePeerIdentity } = await import(CRYPTO_URL)
  const { writePeerNetwork } = await import(STATE_STORE_URL)
  const { createAdminHandler, ADMIN_STATUS_ROUTE } = await import(ADMIN_ROUTES_URL)

  const tempDir = makeTempDir('zr-plugin-gw-tls-')
  const hostedSecret = crypto.randomBytes(24).toString('hex')
  const relaySecret = crypto.randomBytes(24).toString('hex')
  const identity = generatePeerIdentity()
  const networkId = '1122334455667788'
  const routeId = crypto.createHash('sha256')
    .update(`zr-hosted-route-v1:${networkId}:${identity.nodeId}`)
    .digest('hex')
    .slice(0, 16)
  const publicUrl = 'https://mac.zr.example.com:19393'
  const fqdn = 'mac.zr.example.com'

  const edPub = crypto.createPublicKey({
    key: { kty: 'OKP', crv: 'Ed25519', x: Buffer.from(identity.publicKeyHex, 'hex').toString('base64url') },
    format: 'jwk',
  })

  // Mock DSH backend (HTTP + WS echo)
  const upstreamServer = http.createServer((req, res) => {
    const chunks = []
    req.on('data', (c) => chunks.push(c))
    req.on('end', () => {
      const body = Buffer.concat(chunks).toString('utf8')
      if (req.url === '/') {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
        res.end('<html><body><div id="root">dsh-ok</div></body></html>')
        return
      }
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({
        path: req.url,
        method: req.method,
        host: req.headers.host || '',
        xfp: req.headers['x-forwarded-proto'] || '',
        via: req.headers['x-zen-remote-via'] || null,
        origin: req.headers.origin || null,
        body,
      }))
    })
  })
  upstreamServer.on('upgrade', (req, socket) => {
    const key = req.headers['sec-websocket-key']
    const accept = crypto.createHash('sha1').update(`${key}${WS_MAGIC}`).digest('base64')
    socket.write(
      'HTTP/1.1 101 Switching Protocols\r\n'
      + 'Upgrade: websocket\r\n'
      + 'Connection: Upgrade\r\n'
      + `Sec-WebSocket-Accept: ${accept}\r\n\r\n`,
    )
    attachWsServerParser(socket, (body) => {
      socket.write(makeWsFrame(0x01, Buffer.from(`ws-echo:${body.toString('utf8')}`)))
    })
  })
  await new Promise((resolve) => upstreamServer.listen(0, '127.0.0.1', resolve))
  const upstreamPort = upstreamServer.address().port

  // Spawn real lan-gate-server.cjs child
  const lanGw = startGatewayAt(tempDir, 0, upstreamPort, {
    LAN_GATE_HOST: '127.0.0.1',
    LAN_GATE_RELAY_SECRET: relaySecret,
    LAN_GATE_HOSTED_SECRET: hostedSecret,
    LAN_GATE_HOSTED_PORT: '0',
    LAN_GATE_HOSTED_ENABLED: '1',
    LAN_GATE_NO_BROWSER: '1',
  })

  let tunnelReadyMode = false
  let readinessReported = false
  let peerWsSocket = null
  const hostedFramesToClient = []
  let hostedFrameWaiters = []

  // Mock gateway-server (HTTP + WS /peer/v1/ws)
  const mockGateway = http.createServer((req, res) => {
    const pathname = new URL(req.url, 'http://127.0.0.1').pathname
    const ts = req.headers['x-zr-timestamp']
    const sig = req.headers['x-zr-signature']
    const msg = Buffer.from(`zr-hosted-auth-v1|${req.headers['x-zr-network-id']}|${req.headers['x-zr-node-id']}|${req.method}|${pathname}|${ts}`, 'utf8')
    assert.equal(crypto.verify(null, msg, edPub, Buffer.from(String(sig || ''), 'hex')), true)
    let raw = ''
    req.on('data', (c) => { raw += c })
    req.on('end', () => {
      const body = raw ? JSON.parse(raw) : {}
      res.writeHead(200, { 'content-type': 'application/json' })
      if (pathname === '/api/v1/hosted-pwa/assignment') {
        if (!tunnelReadyMode) {
          res.end(JSON.stringify({
            ok: true,
            data: {
              enabled: false,
              mode: 'gateway-tls',
              status: 'unconfigured_external',
              reason: 'external_domain_required',
              tlsMode: 'external',
              baseDomain: null,
              suggestedBaseDomain: null,
              tutorialUrl: 'https://zen-remote.com/docs/gateway',
            },
          }))
        } else {
          res.end(JSON.stringify({
            ok: true,
            data: {
              enabled: true,
              mode: 'gateway-tls',
              status: 'ready',
              reason: null,
              tlsMode: 'native',
              baseDomain: 'zr.example.com',
              routeId,
              generation: 3,
              fqdn,
              publicUrl,
              statusUrl: 'https://zr.example.com:19393/api/v1/hosted-pwa/status',
              stunServers: ['stun:zr.example.com:19393'],
              vapidSubject: 'mailto:pwa@zr.example.com',
              tutorialUrl: 'https://zen-remote.com/docs/gateway',
            },
          }))
        }
        return
      }
      if (pathname.endsWith('/readiness')) {
        readinessReported = body.ready === true
        res.end(JSON.stringify({ ok: true, data: { routeId, ready: readinessReported } }))
        return
      }
      res.end(JSON.stringify({ ok: false }))
    })
  })
  mockGateway.on('upgrade', (req, socket) => {
    const key = req.headers['sec-websocket-key']
    const accept = crypto.createHash('sha1').update(`${key}${WS_MAGIC}`).digest('base64')
    socket.write(
      'HTTP/1.1 101 Switching Protocols\r\n'
      + 'Upgrade: websocket\r\n'
      + 'Connection: Upgrade\r\n'
      + `Sec-WebSocket-Accept: ${accept}\r\n\r\n`,
    )
    peerWsSocket = socket
    socket.write(makeWsFrame(0x01, Buffer.from(JSON.stringify({ type: 'challenge', challengeHex: 'aa'.repeat(16) }))))
    attachWsServerParser(socket, (data, isBinary) => {
      if (isBinary) {
        hostedFramesToClient.push(data)
        const waiters = hostedFrameWaiters.splice(0)
        for (const w of waiters) w()
        return
      }
      const msg = JSON.parse(data.toString('utf8'))
      if (msg.type === 'auth') {
        socket.write(makeWsFrame(0x01, Buffer.from(JSON.stringify({
          type: 'welcome',
          status: 'authorized',
          gatewayVersion: '0.2.5',
          wireCompatLevel: 2,
          peers: [],
          hostedPwa: {
            mode: 'gateway-tls',
            status: 'unconfigured_external',
            reason: 'external_domain_required',
            tlsMode: 'external',
            baseDomain: null,
            suggestedBaseDomain: null,
            tutorialUrl: 'https://zen-remote.com/docs/gateway',
          },
        }))))
      }
    })
  })
  await new Promise((resolve) => mockGateway.listen(0, '127.0.0.1', resolve))
  const gwPort = mockGateway.address().port

  let latestGuidance = null
  let engine = null
  let mgr = null
  let splice = null
  let relayPool = null

  try {
    const lanPort = await lanGw.ready
    let hostedLoopPort = 0
    for (let i = 0; i < 40; i++) {
      const st = await (await fetch(`http://127.0.0.1:${lanPort}/lan-gate/status`)).json()
      if (st.hosted && st.hosted.port > 0) { hostedLoopPort = st.hosted.port; break }
      await new Promise((r) => setTimeout(r, 40))
    }
    assert.ok(hostedLoopPort > 0, 'hosted loopback port should be bound')

    writePeerNetwork(path.join(tempDir, 'zen-remote-state.json'), {
      gatewayWsUrl: `ws://127.0.0.1:${gwPort}`,
      gatewayHttpOrigin: `http://127.0.0.1:${gwPort}`,
      networkId,
      joinKey: 'test-join-key',
      everAdmitted: true,
      joinedAt: Date.now(),
    })

    let updatedCount = 0
    relayPool = createRelayPool({
      stateFile: path.join(tempDir, 'zen-remote-state.json'),
      skipPersistedServers: true,
    })

    splice = new HostedSpliceClient({
      getHostedPort: () => hostedLoopPort,
      getHostedSecret: () => hostedSecret,
      sendFrame: (buf) => engine.sendHostedFrame(buf),
    })

    engine = createPeerEngine({
      stateFile: path.join(tempDir, 'zen-remote-state.json'),
      identity,
      relayPool,
      relayHandler: () => undefined,
      relaySecret: () => relaySecret,
      serverName: () => 'Plugin-Test-Mac',
      onHostedFrame: (buf) => splice.handleFrame(buf),
      onHostedGuidance: (g) => { latestGuidance = g },
      onHostedUpdated: () => {
        updatedCount += 1
        void mgr.syncNow()
      },
    })

    mgr = new HostedPwaManager({
      dshHome: tempDir,
      identity,
      getContext: () => engine.hostedContext(),
      getLocalGatewayPort: () => lanPort,
      getHostedSecret: () => hostedSecret,
      allowedModes: ['gateway-tls'],
      onGuidance: (g) => { latestGuidance = g },
    })

    engine.resumeFromState()
    for (let i = 0; i < 60 && latestGuidance === null; i++) {
      await new Promise((r) => setTimeout(r, 25))
    }
    assert.ok(latestGuidance)
    assert.equal(latestGuidance.status, 'unconfigured_external')
    assert.equal(latestGuidance.reason, 'external_domain_required')

    // Verify ADMIN_STATUS_ROUTE surfaces hostedGuidance
    const adminHandler = createAdminHandler({
      admit: () => ({ peer: { ok: true } }),
      gatewayBase: `http://127.0.0.1:${lanPort}`,
      getConfig: () => ({
        values: {
          role: 'peer',
          port: lanPort,
          host: '127.0.0.1',
          targetPort: upstreamPort,
          serverName: 'Plugin-Test-Mac',
          autoShareNewSessions: true,
          lang: 'zh',
          idleHours: 48,
          rateLimit: 20,
          ingressMode: 'off',
          ingressDomain: '',
          ingressHttpsPort: 443,
          ingressAcmeEmail: '',
          ingressPublicUrl: '',
          trustedProxies: [],
          pluginBridgeConsent: {},
          maxServers: 8,
          maxUploadBytes: 100 * 1024 * 1024,
          allowRemoteEnvironments: false,
          hostedAutoApproveSameAccount: true,
        },
        sources: {},
      }),
      getHostedGuidance: () => ({ ...latestGuidance, gatewayConsoleUrl: 'https://zr.example.com:19393' }),
    })

    const adminServer = http.createServer(adminHandler)
    await new Promise((resolve) => adminServer.listen(0, '127.0.0.1', resolve))
    const adminPort = adminServer.address().port
    try {
      const statusRes = await fetch(`http://127.0.0.1:${adminPort}${ADMIN_STATUS_ROUTE}`)
      assert.equal(statusRes.status, 200)
      const statusJson = await statusRes.json()
      assert.equal(statusJson.hostedGuidance.status, 'unconfigured_external')
      assert.equal(statusJson.hostedGuidance.gatewayConsoleUrl, 'https://zr.example.com:19393')
    } finally {
      adminServer.close()
    }

    // Trigger hosted-pwa-updated -> gateway-tls ready -> reload-cert + readiness
    tunnelReadyMode = true
    peerWsSocket.write(makeWsFrame(0x01, Buffer.from(JSON.stringify({ type: 'hosted-pwa-updated' }))))
    for (let i = 0; i < 80 && !readinessReported; i++) {
      await new Promise((r) => setTimeout(r, 25))
    }
    assert.equal(updatedCount, 1)
    assert.equal(readinessReported, true)
    assert.equal(latestGuidance.status, 'ready')

    // Query /lan-gate/hosted/preapproved-ticket + /lan-gate/status directly on loopback
    const ticketRes = await fetch(`http://127.0.0.1:${lanPort}/lan-gate/hosted/preapproved-ticket`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'Test iPhone' }),
    })
    assert.equal(ticketRes.status, 200)
    const ticketBody = await ticketRes.json()
    assert.ok(ticketBody.loginUrl.startsWith(`${publicUrl}/lan-gate/hosted/redeem?ticket=`))
    const ticketPath = new URL(ticketBody.loginUrl).pathname + new URL(ticketBody.loginUrl).search

    const lgStatus = await (await fetch(`http://127.0.0.1:${lanPort}/lan-gate/status`)).json()
    assert.equal(lgStatus.hosted.mode, 'gateway-tls')
    assert.equal(lgStatus.hosted.certLoaded, false)
    assert.equal(lgStatus.hosted.ready, true)
    assert.equal(lgStatus.hosted.publicUrl, publicUrl)

    const collectUntil = async (pred, timeoutMs = 4000) => {
      const deadline = Date.now() + timeoutMs
      while (Date.now() < deadline) {
        const decoded = hostedFramesToClient.map((b) => decodeHostedFrame(b)).filter(Boolean)
        if (pred(decoded)) return decoded
        await new Promise((resolve) => {
          const t = setTimeout(resolve, 40)
          hostedFrameWaiters.push(() => { clearTimeout(t); resolve() })
        })
      }
      throw new Error('timed out waiting for hosted frames')
    }

    // Helper: drive a 0x5A48 stream through PeerEngine -> HostedSpliceClient -> ZRH1P -> lan-gate -> upstream
    let nextConnHash = 100
    async function tunnelExchange(rawHttpRequest) {
      const connHash = nextConnHash++
      hostedFramesToClient.length = 0
      const openBuf = encodeOpenPayload({
        v: 1,
        routeId,
        generation: 3,
        connId: `conn-test-${connHash}`,
        sni: fqdn,
        clientIp: '198.51.100.77',
        transport: 'plain-http',
      }, Buffer.from(rawHttpRequest))
      peerWsSocket.write(makeWsFrame(0x02, encodeHostedFrame(HostedFrameType.OPEN, connHash, 512 * 1024, openBuf)))

      const frames = await collectUntil((arr) =>
        arr.some((f) => f.connHash === connHash && (f.type === HostedFrameType.FIN || f.type === HostedFrameType.RST))
      )
      const dataChunks = frames
        .filter((f) => f.connHash === connHash && f.type === HostedFrameType.DATA)
        .map((f) => f.payload)
      return Buffer.concat(dataChunks).toString('utf8')
    }

    // 1. Blocked admin path returns 403 hosted-forbidden
    const forbiddenRaw = await tunnelExchange(`GET /lan-gate/status HTTP/1.1\r\nHost: ${fqdn}:19393\r\nConnection: close\r\n\r\n`)
    assert.match(forbiddenRaw, /^HTTP\/1\.1 403 /m)
    assert.match(forbiddenRaw, /hosted-forbidden/)

    // 2. Redeem ticket sets lg_device HttpOnly + Secure cookie
    const redeemRaw = await tunnelExchange(`GET ${ticketPath} HTTP/1.1\r\nHost: ${fqdn}:19393\r\nAccept: application/json\r\nConnection: close\r\n\r\n`)
    assert.match(redeemRaw, /^HTTP\/1\.1 200 /m)
    assert.match(redeemRaw, /Set-Cookie:\s*lg_device=([^;]+);[^\r\n]*;\s*Secure/i)
    const cookieMatch = /Set-Cookie:\s*(lg_device=[^;]+)/i.exec(redeemRaw)
    const deviceCookie = cookieMatch[1]

    // 3. Authenticated HTTP request proxies through to mock DSH
    const homeRaw = await tunnelExchange(`GET / HTTP/1.1\r\nHost: ${fqdn}:19393\r\nCookie: ${deviceCookie}\r\nConnection: close\r\n\r\n`)
    assert.match(homeRaw, /^HTTP\/1\.1 200 /m)
    assert.match(homeRaw, /dsh-ok/)

    const parseHttpJsonBody = (rawResponse) => {
      const sep = rawResponse.indexOf('\r\n\r\n')
      assert.ok(sep >= 0, 'expected complete HTTP response headers')
      const head = rawResponse.slice(0, sep)
      const bodyBuf = Buffer.from(rawResponse.slice(sep + 4), 'utf8')
      if (/transfer-encoding:\s*chunked/i.test(head)) {
        const chunks = []
        let pos = 0
        while (pos < bodyBuf.length) {
          const nl = bodyBuf.indexOf('\r\n', pos)
          if (nl < 0) break
          const size = parseInt(bodyBuf.subarray(pos, nl).toString('ascii'), 16)
          if (!Number.isFinite(size) || size <= 0) break
          chunks.push(bodyBuf.subarray(nl + 2, nl + 2 + size))
          pos = nl + 2 + size + 2
        }
        return JSON.parse(Buffer.concat(chunks).toString('utf8'))
      }
      return JSON.parse(bodyBuf.toString('utf8'))
    }

    // 3b. Exact /_dsh/zen-remote/admin/shares GET & POST pass over ZRH1P while other admin paths stay blocked
    const sharesGetRaw = await tunnelExchange(
      `GET /_dsh/zen-remote/admin/shares HTTP/1.1\r\nHost: ${fqdn}:19393\r\nCookie: ${deviceCookie}\r\nConnection: close\r\n\r\n`,
    )
    assert.match(sharesGetRaw, /^HTTP\/1\.1 200 /m)
    const sharesGetJson = parseHttpJsonBody(sharesGetRaw)
    assert.equal(sharesGetJson.path, '/_dsh/zen-remote/admin/shares')
    assert.equal(sharesGetJson.via, 'gateway')

    const sharesPostPayload = JSON.stringify({ action: 'share', sessionId: 's-1' })
    const sharesPostRaw = await tunnelExchange(
      `POST /_dsh/zen-remote/admin/shares HTTP/1.1\r\nHost: ${fqdn}:19393\r\nOrigin: https://${fqdn}:19393\r\nContent-Type: application/json\r\nContent-Length: ${Buffer.byteLength(sharesPostPayload)}\r\nCookie: ${deviceCookie}\r\nConnection: close\r\n\r\n${sharesPostPayload}`,
    )
    assert.match(sharesPostRaw, /^HTTP\/1\.1 200 /m)
    const sharesPostJson = parseHttpJsonBody(sharesPostRaw)
    assert.equal(sharesPostJson.method, 'POST')
    assert.equal(sharesPostJson.via, 'gateway')
    assert.equal(sharesPostJson.body, sharesPostPayload)

    for (const blockedAdmin of ['/_dsh/zen-remote/admin/pair', '/_dsh/zen-remote/admin/shares/../pair']) {
      const blockedAdminRaw = await tunnelExchange(
        `POST ${blockedAdmin} HTTP/1.1\r\nHost: ${fqdn}:19393\r\nContent-Type: application/json\r\nContent-Length: 2\r\nCookie: ${deviceCookie}\r\nConnection: close\r\n\r\n{}`,
      )
      assert.match(blockedAdminRaw, /^HTTP\/1\.1 403 /m, `Expected 403 for ${blockedAdmin}`)
      assert.match(blockedAdminRaw, /hosted-forbidden/)
    }

    const sharesWsKey = crypto.randomBytes(16).toString('base64')
    const sharesWsBlockedRaw = await tunnelExchange(
      `GET /_dsh/zen-remote/admin/shares HTTP/1.1\r\nHost: ${fqdn}:19393\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: ${sharesWsKey}\r\nSec-WebSocket-Version: 13\r\nCookie: ${deviceCookie}\r\n\r\n`,
    )
    assert.match(sharesWsBlockedRaw, /^HTTP\/1\.1 403 /m)

    // 4. WebSocket Upgrade over 0x5A48 + ZRH1P works bidirectionally
    const wsHash = nextConnHash++
    hostedFramesToClient.length = 0
    const wsKey = crypto.randomBytes(16).toString('base64')
    const wsUpgradeReq =
      `GET /ws HTTP/1.1\r\nHost: ${fqdn}:19393\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n`
      + `Sec-WebSocket-Key: ${wsKey}\r\nSec-WebSocket-Version: 13\r\nCookie: ${deviceCookie}\r\n\r\n`
    peerWsSocket.write(makeWsFrame(0x02, encodeHostedFrame(
      HostedFrameType.OPEN,
      wsHash,
      512 * 1024,
      encodeOpenPayload({
        v: 1,
        routeId,
        generation: 3,
        connId: 'ws-upgrade-conn',
        sni: fqdn,
        clientIp: '198.51.100.77',
        transport: 'plain-http',
      }, Buffer.from(wsUpgradeReq)),
    )))
    const handshakeFrames = await collectUntil((arr) =>
      Buffer.concat(
        arr.filter((f) => f.connHash === wsHash && f.type === HostedFrameType.DATA).map((f) => f.payload),
      ).toString('utf8').includes('101 Switching Protocols'),
    )
    const handshakeText = Buffer.concat(
      handshakeFrames.filter((f) => f.connHash === wsHash && f.type === HostedFrameType.DATA).map((f) => f.payload),
    ).toString('utf8')
    assert.match(handshakeText, /101 Switching Protocols/)
    hostedFramesToClient.length = 0
    const clientMask = Buffer.from([1, 2, 3, 4])
    const pingMsg = Buffer.from('hello-zrh1p')
    const maskedPing = Buffer.from(pingMsg)
    for (let i = 0; i < maskedPing.length; i++) maskedPing[i] ^= clientMask[i & 3]
    const clientWsFrame = Buffer.concat([Buffer.from([0x81, 0x80 | maskedPing.length]), clientMask, maskedPing])
    peerWsSocket.write(makeWsFrame(0x02, encodeHostedFrame(HostedFrameType.DATA, wsHash, 0, clientWsFrame)))

    const echoFrames = await collectUntil((arr) =>
      Buffer.concat(
        arr.filter((f) => f.connHash === wsHash && f.type === HostedFrameType.DATA).map((f) => f.payload),
      ).toString('utf8').includes('ws-echo:hello-zrh1p'),
    )
    const wsEchoReceived = Buffer.concat(
      echoFrames.filter((f) => f.connHash === wsHash && f.type === HostedFrameType.DATA).map((f) => f.payload),
    ).toString('utf8')
    assert.match(wsEchoReceived, /ws-echo:hello-zrh1p/)

    // 5. Switch reload-cert to tls-passthrough -> raw ZRH1P preface must be rejected
    const { keyPem, certPem } = buildSelfSignedPem(tempDir)
    const switchTlsRes = await fetch(`http://127.0.0.1:${lanPort}/lan-gate/hosted/reload-cert`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ keyPem, certPem, routeId, fqdn }),
    })
    assert.equal(switchTlsRes.status, 200)
    const switchJson = await switchTlsRes.json()
    assert.equal(switchJson.mode, 'tls-passthrough')

    const sig = crypto.createHmac('sha256', hostedSecret).update(`${routeId}|3|198.51.100.77`).digest('hex')
    const rejectedClosed = await new Promise((resolve) => {
      const s = net.connect(hostedLoopPort, '127.0.0.1', () => {
        s.write(`ZRH1P ${routeId} 3 198.51.100.77 ${sig}\nGET / HTTP/1.1\r\nHost: ${fqdn}\r\n\r\n`)
      })
      let gotBytes = false
      s.on('data', () => { gotBytes = true })
      s.on('close', () => resolve(!gotBytes))
      s.on('error', () => resolve(!gotBytes))
      setTimeout(() => { s.destroy(); resolve(!gotBytes) }, 2000)
    })
    assert.equal(rejectedClosed, true, 'ZRH1P must be rejected when hosted mode is tls-passthrough')
  } finally {
    mgr?.stop()
    engine?.stop()
    relayPool?.stop()
    splice?.reset()
    await stopAll(null, lanGw.child, { keepHome: true })
    if (peerWsSocket) peerWsSocket.destroy()
    mockGateway.closeAllConnections?.()
    upstreamServer.closeAllConnections?.()
    mockGateway.close()
    upstreamServer.close()
    fs.rmSync(tempDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  }
})

test('peer mode UI hides local Host phone-channel config and avoids box-in-box nesting in GatewayWizard', () => {
  const wizardSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'client', 'wizard', 'GatewayWizard.tsx'), 'utf8')
  const wizardCss = fs.readFileSync(path.join(__dirname, '..', 'src', 'client', 'wizard', 'wizard-css.ts'), 'utf8')
  const settingsSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'client', 'settings', 'SettingsSection.tsx'), 'utf8')
  const settingsCss = fs.readFileSync(path.join(__dirname, '..', 'src', 'client', 'settings', 'settings-css.ts'), 'utf8')

  const phoneStart = wizardSrc.indexOf('data-zen-remote="wizard-phone"')
  assert.ok(phoneStart > 0)
  const phoneEnd = wizardSrc.indexOf('<div className="zr-wizard-overviewGrid"', phoneStart)
  assert.ok(phoneEnd > phoneStart)
  const phoneSlice = wizardSrc.slice(phoneStart, phoneEnd)
  assert.ok(!phoneSlice.includes('wizard.peer.configurePhoneAccess'), 'peer wizard phone section must not offer Host ingress config')
  assert.ok(!phoneSlice.includes('wizard.peer.pwaConfigSelfHosted'), 'peer wizard phone section must not offer self-hosted Host ingress switch')
  assert.ok(!phoneSlice.includes('wizard.peer.pwaLocalClosed'), 'peer wizard phone section must not show local Host closed notice')
  assert.ok(phoneSlice.includes('className="zr-wizard-guidance"'), 'guidance block uses flat layout')
  assert.ok(phoneSlice.includes('wizard.peer.pwaAwaitingGateway'))

  const inlineCardRule = wizardCss.slice(wizardCss.indexOf('.zr-wizard-inlineCard'), wizardCss.indexOf('.zr-wizard-switchRow'))
  assert.ok(!inlineCardRule.includes('border:'), 'zr-wizard-inlineCard must stay borderless to prevent box-in-box')

  assert.ok(settingsSrc.includes('{!peerRole && (\n                <>\n                  <h3 className="zr-settings-card-title">{t(\'settings.gatewayTitle\')}</h3>'))
  assert.ok(settingsSrc.includes('{!peerRole && (\n            <>\n              <h3 className="zr-settings-card-title">{t(\'settings.pairingTitle\')}</h3>'))
  assert.ok(settingsSrc.includes('className="zr-settings-ticket" data-zen-remote="settings-hosted-ticket"'))
  assert.ok(!settingsSrc.includes("wizard.peer.pwaLocalClosed"))
  assert.ok(settingsCss.includes('.zr-settings-ticket'))

  assert.ok(!wizardSrc.includes('pwa-gateway-tls-badge'))
  assert.ok(!settingsSrc.includes('pwa-gateway-tls-badge'))
  assert.ok(!wizardSrc.includes('wizard.peer.pwaGatewayTlsBadge'))
  assert.ok(!settingsSrc.includes('wizard.peer.pwaGatewayTlsBadge'))
  const localesSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'client', 'locales.ts'), 'utf8')
  assert.ok(!localesSrc.includes('网关终结'))
  assert.ok(!localesSrc.includes('Gateway-terminated'))
  assert.ok(!localesSrc.includes('多 SAN'))
})

test('MF-4 & MF-9: resolveHostedPwaPresentation guidance precedence and strict HTTP/HTTPS URL scheme validation', async () => {
  const {
    resolveHostedPwaPresentation,
    sanitizeHostedLoginUrl,
    ticketMatchesReadyUrl,
  } = await import(SETTINGS_FORM_URL)

  // MF-4: active same-network limit/disabled guidance overrides stale same-network ready status
  for (const reason of ['hosted_route_limit_reached', 'disabled_by_user']) {
    const view = resolveHostedPwaPresentation({
      role: 'peer',
      peerNetworkId: 'net-same',
      hostedStatus: {
        enabled: true,
        ready: true,
        certLoaded: true,
        networkId: 'net-same',
        fqdn: 'd-same.example.test',
        publicUrl: 'https://d-same.example.test',
      },
      hostedGuidance: {
        mode: 'tls-passthrough',
        status: 'disabled',
        reason,
        tlsMode: null,
        baseDomain: null,
        suggestedBaseDomain: null,
        tutorialUrl: null,
        networkId: 'net-same',
        gatewayConsoleUrl: 'https://gw.example.test',
        hostedRoutesUsed: reason === 'hosted_route_limit_reached' ? 1 : null,
        hostedRoutesLimit: reason === 'hosted_route_limit_reached' ? 1 : null,
      },
    })
    assert.equal(view.readyUrl, null, `${reason} must override stale same-network ready status`)
    assert.equal(
      view.guidanceReasonKey,
      reason === 'hosted_route_limit_reached' ? 'wizard.peer.pwaGuideRouteLimitReached' : 'wizard.peer.pwaGuideDisabledByUser',
    )
  }

  // MF-5: stale guidance from Network A must NOT override Network B ready status
  const otherNetGuidanceView = resolveHostedPwaPresentation({
    role: 'peer',
    peerNetworkId: 'net-B',
    hostedStatus: {
      enabled: true,
      ready: true,
      certLoaded: true,
      networkId: 'net-B',
      fqdn: 'd-netb.example.test',
      publicUrl: 'https://d-netb.example.test',
    },
    hostedGuidance: {
      mode: 'tls-passthrough',
      status: 'disabled',
      reason: 'disabled_by_user',
      tlsMode: null,
      baseDomain: null,
      suggestedBaseDomain: null,
      tutorialUrl: null,
      networkId: 'net-A',
      gatewayConsoleUrl: 'https://gw.example.test',
    },
  })
  assert.equal(otherNetGuidanceView.readyUrl, 'https://d-netb.example.test/')
  assert.equal(otherNetGuidanceView.guidanceReasonKey, null)
  assert.equal(otherNetGuidanceView.guidance, null)

  // MF-9: reject javascript: / data: readyUrl and fqdn
  for (const badPublicUrl of ['javascript:alert(1)', 'data:text/html,<script>alert(1)</script>', 'https://user:pass@evil.example.test']) {
    const badView = resolveHostedPwaPresentation({
      role: 'peer',
      hostedStatus: {
        enabled: true,
        ready: true,
        fqdn: 'valid.example.test',
        publicUrl: badPublicUrl,
      },
      hostedGuidance: null,
    })
    assert.equal(badView.readyUrl, null, `must reject poisoned publicUrl: ${badPublicUrl}`)
  }
  const badFqdnView = resolveHostedPwaPresentation({
    role: 'peer',
    hostedStatus: {
      enabled: true,
      ready: true,
      fqdn: 'javascript:alert(1)',
    },
    hostedGuidance: null,
  })
  assert.equal(badFqdnView.readyUrl, null, 'must reject non-hostname fqdn')

  // MF-9: sanitizeHostedLoginUrl & ticketMatchesReadyUrl enforce http/https + same-origin + preserve query/hash
  const readyUrl = 'https://mac.zr.example.com:19393/'
  const validTicketUrl = 'https://mac.zr.example.com:19393/lan-gate/hosted/redeem?ticket=abc123&src=qr#auto=1'
  assert.equal(sanitizeHostedLoginUrl(validTicketUrl, readyUrl), validTicketUrl)
  assert.equal(ticketMatchesReadyUrl({ loginUrl: validTicketUrl, qrDataUrl: null, expiresAt: Date.now() + 60_000 }, readyUrl), true)
  for (const badLogin of [
    'javascript:alert(1)',
    'data:text/html,<script>alert(1)</script>',
    'http://mac.zr.example.com:19393/lan-gate/hosted/redeem?ticket=abc123',
    'https://other.zr.example.com:19393/lan-gate/hosted/redeem?ticket=abc123',
    'https://user:pass@mac.zr.example.com:19393/lan-gate/hosted/redeem?ticket=abc123',
  ]) {
    assert.equal(sanitizeHostedLoginUrl(badLogin, readyUrl), null, `must reject bad loginUrl: ${badLogin}`)
    assert.equal(
      ticketMatchesReadyUrl({ loginUrl: badLogin, qrDataUrl: null, expiresAt: Date.now() + 60_000 }, readyUrl),
      false,
      `ticketMatchesReadyUrl must reject: ${badLogin}`,
    )
  }
})

test('MF-2 & MF-3: index wiring revokes active/negotiating WebRTC direct sessions on disable/limit/leave, recovers on re-enable, and cleanly hands off self-hosted <-> official managers', async (t) => {
  const index = await import(pathToFileURL(path.join(__dirname, '..', 'lib', 'index.js')).href)
  const { HostedDirectBridge } = await import(pathToFileURL(path.join(__dirname, '..', 'lib', 'hosted-pwa', 'direct-bridge.js')).href)
  const { HostedPwaManager } = await import(MANAGER_URL)
  const { writePeerNetwork } = await import(STATE_STORE_URL)

  // Mock self-hosted gateway (WS + HTTP)
  let selfHostedEnabled = true
  let selfHostedReason = null
  let selfWsSocket = null
  const selfGw = http.createServer((req, res) => {
    const pathname = new URL(req.url, 'http://127.0.0.1').pathname
    res.writeHead(200, { 'content-type': 'application/json' })
    if (pathname === '/api/v1/hosted-pwa/assignment') {
      if (selfHostedEnabled) {
        res.end(JSON.stringify({
          ok: true,
          data: {
            enabled: true,
            mode: 'gateway-tls',
            status: 'ready',
            routeId: 'route-self-1',
            generation: 1,
            fqdn: 'self.example.test',
            publicUrl: 'https://self.example.test',
          },
        }))
      } else {
        res.end(JSON.stringify({
          ok: true,
          data: {
            enabled: false,
            mode: 'gateway-tls',
            status: 'disabled',
            reason: selfHostedReason || 'disabled_by_user',
          },
        }))
      }
      return
    }
    res.end(JSON.stringify({ ok: true }))
  })
  selfGw.on('upgrade', (req, socket) => {
    const key = req.headers['sec-websocket-key']
    const accept = crypto.createHash('sha1').update(`${key}${WS_MAGIC}`).digest('base64')
    socket.write(
      'HTTP/1.1 101 Switching Protocols\r\n'
      + 'Upgrade: websocket\r\n'
      + 'Connection: Upgrade\r\n'
      + `Sec-WebSocket-Accept: ${accept}\r\n\r\n`,
    )
    selfWsSocket = socket
    socket.write(makeWsFrame(0x01, Buffer.from(JSON.stringify({ type: 'challenge', challengeHex: 'bb'.repeat(16) }))))
    attachWsServerParser(socket, (data, isBinary) => {
      if (isBinary) return
      const msg = JSON.parse(data.toString('utf8'))
      if (msg.type === 'auth') {
        socket.write(makeWsFrame(0x01, Buffer.from(JSON.stringify({
          type: 'welcome',
          status: 'authorized',
          gatewayVersion: '0.2.14',
          wireCompatLevel: 2,
          peers: [],
          hostedPwa: {
            mode: 'gateway-tls',
            status: selfHostedEnabled ? 'ready' : 'disabled',
            reason: selfHostedEnabled ? null : (selfHostedReason || 'disabled_by_user'),
            tlsMode: 'native',
          },
        }))))
      }
    })
  })
  await new Promise((r) => selfGw.listen(0, '127.0.0.1', r))
  const selfGwPort = selfGw.address().port

  // Mock local lan-gate reload-cert endpoint
  const reloadCalls = []
  const mockLanGate = http.createServer((req, res) => {
    let raw = ''
    req.on('data', (c) => { raw += c })
    req.on('end', () => {
      reloadCalls.push(raw ? JSON.parse(raw) : {})
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ ok: true }))
    })
  })
  await new Promise((r) => mockLanGate.listen(0, '127.0.0.1', r))
  const mockLanPort = mockLanGate.address().port

  // Hook HostedDirectBridge.prototype.handleSignal & revokeAllDevices to track active + negotiating sessions cleanly
  const origHandleSignal = HostedDirectBridge.prototype.handleSignal
  const origRevokeAll = HostedDirectBridge.prototype.revokeAllDevices
  let activeDirectSessions = 0
  let negotiatingSessionAborted = false
  let negotiatingGate = null
  let negotiatingStarted = null
  let revokeAllCalls = 0
  HostedDirectBridge.prototype.handleSignal = async function (input) {
    if (input.offerSdp === 'negotiating-offer') {
      negotiatingGate = Promise.withResolvers()
      negotiatingStarted.resolve()
      const epochBefore = revokeAllCalls
      await negotiatingGate.promise
      if (revokeAllCalls !== epochBefore) {
        negotiatingSessionAborted = true
        return { ok: false, reason: 'session-closed' }
      }
    }
    activeDirectSessions += 1
    return { ok: true, sessionId: `sess-${activeDirectSessions}`, answerSdp: 'v=0', answerType: 'answer', candidates: [] }
  }
  HostedDirectBridge.prototype.revokeAllDevices = function () {
    revokeAllCalls += 1
    const closed = activeDirectSessions
    activeDirectSessions = 0
    if (negotiatingGate !== null) {
      negotiatingGate.resolve()
      negotiatingGate = null
    }
    origRevokeAll.call(this)
    return closed
  }

  const prevHome = process.env.DSH_HOME
  const home = makeTempDir('zr-mf2-mf3-')
  process.env.DSH_HOME = home
  const cleanup = createCleanupStack(t)
  cleanup.rmTempDir(home)
  cleanup.add(() => {
    if (prevHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = prevHome
  })
  const stateFile = path.join(home, 'zen-remote-state.json')
  writePeerNetwork(stateFile, {
    gatewayWsUrl: `ws://127.0.0.1:${selfGwPort}`,
    gatewayHttpOrigin: `http://127.0.0.1:${selfGwPort}`,
    networkId: 'aabbccdd11223344',
    joinKey: 'jk-1',
    everAdmitted: true,
    joinedAt: Date.now(),
  })

  const routes = []
  const effects = []
  const plugins = []
  const services = {
    logger: { warn() {}, info() {}, debug() {} },
    webServer: { register: (route) => { routes.push(route); return () => {} } },
    connection: { admit: () => ({ peer: {} }) },
  }
  const scoped = (deps, cb) => {
    if (!deps.every((dep) => services[dep] !== undefined)) return
    cb({
      get: (name) => services[name],
      reflect: { get: (name) => services[name] },
      inject: scoped,
      effect: (fn) => {
        const stop = fn()
        if (typeof stop === 'function') effects.push(stop)
        return stop
      },
      webServer: services.webServer,
      connection: services.connection,
    })
  }
  const ctx = {
    plugin: (module, config) => { plugins.push({ module, config }) },
    provide: () => () => {},
    on: () => () => {},
    inject: (deps, cb) => scoped(deps, cb),
    effect: (fn) => {
      const stop = fn()
      if (typeof stop === 'function') effects.push(stop)
    },
    get: (name) => services[name],
    reflect: { get: (name) => services[name] },
    logger: { warn() {}, info() {}, debug() {} },
  }

  let controlServer = null
  cleanup.add(() => {
    HostedDirectBridge.prototype.handleSignal = origHandleSignal
    HostedDirectBridge.prototype.revokeAllDevices = origRevokeAll
    for (const stop of effects) { try { stop() } catch {} }
    if (controlServer) {
      controlServer.closeAllConnections?.()
      controlServer.close()
    }
    if (selfWsSocket) selfWsSocket.destroy()
    selfGw.closeAllConnections?.()
    selfGw.close()
    mockLanGate.closeAllConnections?.()
    mockLanGate.close()
  })

  index.apply(ctx, { role: 'peer' })
  const gatewayPlugin = plugins.find((p) => p.module.name === 'dsh-zen-remote-gateway')
  assert.ok(gatewayPlugin, 'gateway plugin must be registered')
  gatewayPlugin.config.onGatewayPort(mockLanPort)
  const hostedRoute = routes.find((r) => r.path === '/_dsh/zen-remote/hosted')
  const clientRoute = routes.find((r) => r.path === '/_dsh/zen-remote/client')
  assert.ok(hostedRoute, 'hosted control route must be mounted')
  assert.ok(clientRoute, 'client peer prefix route must be mounted')

  controlServer = http.createServer((req, res) => {
    if (req.url?.startsWith('/_dsh/zen-remote/hosted')) {
      void hostedRoute.handler(req, res)
      return
    }
    if (req.url?.startsWith('/_dsh/zen-remote/client')) {
      void clientRoute.handler(req, res)
      return
    }
    res.writeHead(404).end()
  })
  await new Promise((r) => controlServer.listen(0, '127.0.0.1', r))
  const ctrlPort = controlServer.address().port
  const sendDirectSignal = async (offerSdp) => {
    const res = await fetch(`http://127.0.0.1:${ctrlPort}/_dsh/zen-remote/hosted/direct-signal`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-zen-remote-hosted-secret': gatewayPlugin.config.hostedSecret,
      },
      body: JSON.stringify({ deviceId: 'dev-1', offerSdp }),
    })
    return res.json()
  }

  // Wait until self-hosted route loads on mockLanGate
  await waitFor(() => reloadCalls.some((c) => c.routeId === 'route-self-1'), 'initial self-hosted reload-cert', 4000)

  // 1. Establish one active direct session AND start one negotiating direct session
  const s1 = await sendDirectSignal('active-offer')
  assert.equal(s1.ok, true)
  assert.equal(activeDirectSessions, 1)

  negotiatingStarted = Promise.withResolvers()
  const negotiatingPromise = sendDirectSignal('negotiating-offer')
  await negotiatingStarted.promise

  // 2. Disable hosted access via hosted-pwa-updated -> must revoke BOTH active & negotiating direct sessions
  const revokesBeforeDisable = revokeAllCalls
  selfHostedEnabled = false
  selfHostedReason = 'disabled_by_user'
  selfWsSocket.write(makeWsFrame(0x01, Buffer.from(JSON.stringify({ type: 'hosted-pwa-updated' }))))
  await waitFor(() => reloadCalls.some((c) => c.clear === true), 'clearLocalRoute after disable', 4000)
  const negOut = await negotiatingPromise
  assert.equal(negOut.ok, false, 'negotiating direct session must abort on disable')
  assert.equal(negotiatingSessionAborted, true)
  assert.equal(activeDirectSessions, 0, 'active direct session must be revoked on disable')
  assert.ok(revokeAllCalls > revokesBeforeDisable, 'revokeAllDevices must be invoked on disable')

  // While disabled, new direct-signal attempts are refused
  const blockedWhileDisabled = await sendDirectSignal('blocked-offer')
  assert.equal(blockedWhileDisabled.ok, false)
  assert.equal(blockedWhileDisabled.reason, 'hosted-disabled')

  // 3. Re-enable hosted access -> new direct connections succeed again!
  selfHostedEnabled = true
  selfHostedReason = null
  const reloadsBeforeReenable = reloadCalls.length
  selfWsSocket.write(makeWsFrame(0x01, Buffer.from(JSON.stringify({ type: 'hosted-pwa-updated' }))))
  await waitFor(() => reloadCalls.length > reloadsBeforeReenable && reloadCalls.at(-1)?.routeId === 'route-self-1', 'reload after re-enable', 4000)
  const s2 = await sendDirectSignal('recovered-offer')
  assert.equal(s2.ok, true, 'direct bridge must accept new connections after re-enable')
  assert.equal(activeDirectSessions, 1)

  // 4. Limit reached -> revokes active direct sessions too
  const revokesBeforeLimit = revokeAllCalls
  selfHostedEnabled = false
  selfHostedReason = 'hosted_route_limit_reached'
  selfWsSocket.write(makeWsFrame(0x01, Buffer.from(JSON.stringify({ type: 'hosted-pwa-updated' }))))
  await waitFor(() => activeDirectSessions === 0 && revokeAllCalls > revokesBeforeLimit, 'revoke on route limit reached', 4000)

  // 5. Re-enable then leave network -> revokes active direct sessions and clears local route
  selfHostedEnabled = true
  selfHostedReason = null
  const reloadsBeforeReenable2 = reloadCalls.length
  selfWsSocket.write(makeWsFrame(0x01, Buffer.from(JSON.stringify({ type: 'hosted-pwa-updated' }))))
  await waitFor(() => reloadCalls.length > reloadsBeforeReenable2 && reloadCalls.at(-1)?.routeId === 'route-self-1', 'second re-enable', 4000)
  const s3 = await sendDirectSignal('pre-leave-offer')
  assert.equal(s3.ok, true)
  assert.equal(activeDirectSessions, 1)

  const revokesBeforeLeave = revokeAllCalls
  const clearsBeforeLeave = reloadCalls.filter((c) => c.clear === true).length
  const leaveRes = await fetch(`http://127.0.0.1:${ctrlPort}/_dsh/zen-remote/client/peer/leave`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: '{}',
  })
  assert.equal(leaveRes.status, 200)
  await waitFor(
    () => activeDirectSessions === 0 && revokeAllCalls > revokesBeforeLeave && reloadCalls.filter((c) => c.clear === true).length > clearsBeforeLeave,
    'revoke and clear on leave',
    4000,
  )
  const blockedAfterLeave = await sendDirectSignal('post-leave-offer')
  assert.equal(blockedAfterLeave.ok, false, 'post-leave direct signal must be rejected')
  assert.equal(blockedAfterLeave.reason, 'hosted-disabled')
  assert.equal(activeDirectSessions, 0)

  // 6. MF-3 bidirectional direct switch between two HostedPwaManager instances sharing one local gateway
  const { generatePeerIdentity } = await import(CRYPTO_URL)
  const sharedIdentity = generatePeerIdentity()
  const officialOrigin = 'https://official-switch.example.test'
  const selfOrigin = 'https://self-switch.example.test'
  const sharedGwCalls = []
  let activeKind = 'self'
  let ctxOrigin = selfOrigin
  let ctxNetId = 'net-self-1'

  const makeSharedManager = (kind) => new HostedPwaManager({
    dshHome: home,
    identity: sharedIdentity,
    getContext: () => ({ gatewayOrigin: ctxOrigin, networkId: ctxNetId, relayId: null, generation: undefined }),
    getLocalGatewayPort: () => mockLanPort,
    getHostedSecret: () => 'sec',
    ...(kind === 'official'
      ? { allowedGatewayOrigin: officialOrigin }
      : { disallowedGatewayOrigin: officialOrigin, allowedModes: ['gateway-tls'] }),
    isActive: () => activeKind === kind,
    fetchImpl: async (url, init) => {
      const u = new URL(url)
      if (u.hostname === '127.0.0.1' && u.pathname === '/lan-gate/hosted/reload-cert') {
        const body = JSON.parse(init.body)
        sharedGwCalls.push({ kind, body })
        return Response.json({ ok: true })
      }
      if (u.pathname === '/api/v1/hosted-pwa/assignment') {
        return Response.json({
          ok: true,
          data: {
            enabled: true,
            mode: 'gateway-tls',
            routeId: kind === 'official' ? 'route-off-1' : 'route-self-sw',
            generation: 1,
            fqdn: kind === 'official' ? 'off.example.test' : 'self-sw.example.test',
            publicUrl: kind === 'official' ? 'https://off.example.test' : 'https://self-sw.example.test',
          },
        })
      }
      return Response.json({ ok: true })
    },
  })

  const selfMgr = makeSharedManager('self')
  const offMgr = makeSharedManager('official')
  cleanup.add(() => { selfMgr.stop(); offMgr.stop() })

  // Start on self-hosted
  selfMgr.start()
  await selfMgr.syncOnce()
  assert.equal(sharedGwCalls.at(-1)?.kind, 'self')
  assert.equal(sharedGwCalls.at(-1)?.body.routeId, 'route-self-sw')

  // Direct switch self-hosted -> official (no onLeave): stop selfMgr, clear its route before official loads
  activeKind = 'official'
  ctxOrigin = officialOrigin
  ctxNetId = 'net-off-1'
  selfMgr.stop()
  await selfMgr.clearLocalRoute({ force: true })
  offMgr.start()
  await offMgr.syncOnce()
  assert.deepEqual(sharedGwCalls[1], { kind: 'self', body: { clear: true } })
  assert.equal(sharedGwCalls[2].kind, 'official')
  assert.equal(sharedGwCalls[2].body.routeId, 'route-off-1')

  // Stale timer / late syncOnce / non-forced clearLocalRoute on inactive selfMgr MUST NOT mutate local gateway
  const callsAfterOfficial = sharedGwCalls.length
  await selfMgr.syncOnce()
  await selfMgr.clearLocalRoute()
  assert.equal(sharedGwCalls.length, callsAfterOfficial, 'inactive self-hosted manager must never touch shared local gateway')

  // Reverse direct switch official -> self-hosted: stop offMgr, clear its route before selfMgr loads
  activeKind = 'self'
  ctxOrigin = selfOrigin
  ctxNetId = 'net-self-2'
  offMgr.stop()
  await offMgr.clearLocalRoute({ force: true })
  selfMgr.start()
  await selfMgr.syncOnce()
  assert.deepEqual(sharedGwCalls[callsAfterOfficial], { kind: 'official', body: { clear: true } })
  assert.equal(sharedGwCalls[callsAfterOfficial + 1].kind, 'self')
  assert.equal(sharedGwCalls[callsAfterOfficial + 1].body.routeId, 'route-self-sw')

  // Stale timer / late syncOnce / non-forced clearLocalRoute on inactive offMgr MUST NOT mutate local gateway
  const callsAfterSelf = sharedGwCalls.length
  await offMgr.syncOnce()
  await offMgr.clearLocalRoute()
  assert.equal(sharedGwCalls.length, callsAfterSelf, 'inactive official manager must never touch shared local gateway')
})

test('R2 Item 5 (MF-5): resolveHostedPwaPresentation preserves guidance for unknown (via-gateway) peerNetworkId=undefined and hides stale guidance for explicit null', async () => {
  const { resolveHostedPwaPresentation } = await import(SETTINGS_FORM_URL)
  const guidance = {
    mode: 'tls-passthrough',
    status: 'disabled',
    reason: 'hosted_route_limit_reached',
    tlsMode: null,
    baseDomain: null,
    suggestedBaseDomain: null,
    tutorialUrl: null,
    networkId: 'net-A',
    gatewayConsoleUrl: 'https://gw.example.test',
    hostedRoutesUsed: 1,
    hostedRoutesLimit: 1,
  }
  const unknownPeerView = resolveHostedPwaPresentation({
    role: 'peer',
    hostedStatus: { enabled: false, ready: false, networkId: null },
    hostedGuidance: guidance,
    peerNetworkId: undefined,
  })
  assert.equal(unknownPeerView.guidanceReasonKey, 'wizard.peer.pwaGuideRouteLimitReached')
  assert.equal(unknownPeerView.hostedRoutesUsed, 1)
  assert.equal(unknownPeerView.hostedRoutesLimit, 1)

  const leftNetworkView = resolveHostedPwaPresentation({
    role: 'peer',
    hostedStatus: { enabled: false, ready: false, networkId: null },
    hostedGuidance: guidance,
    peerNetworkId: null,
  })
  assert.equal(leftNetworkView.guidanceReasonKey, null, 'explicit null peerNetworkId must hide stale network-scoped guidance')
  assert.equal(leftNetworkView.guidance, null)
})

test('R2 Items 3 & 4 (MF-2 & MF-3): real index.apply coordinator revokes on official Net A -> Net B switch, rejects post-leave direct signal, and handles failed 500 handoff clear bidirectionally without wiping active route', async () => {
  const { execFile } = require('node:child_process')
  const indexUrl = pathToFileURL(path.join(__dirname, '..', 'lib', 'index.js')).href
  const directUrl = pathToFileURL(path.join(__dirname, '..', 'lib', 'hosted-pwa', 'direct-bridge.js')).href
  const stateStoreUrl = pathToFileURL(path.join(__dirname, '..', 'lib', 'state-store.js')).href
  const script = `
    import assert from 'node:assert/strict';
    import crypto from 'node:crypto';
    import fs from 'node:fs';
    import http from 'node:http';
    import os from 'node:os';
    import path from 'node:path';

    const WS_MAGIC = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
    const wsFrame = (obj) => {
      const payload = Buffer.from(JSON.stringify(obj), 'utf8');
      const hdr = payload.length < 126
        ? Buffer.from([0x81, payload.length])
        : Buffer.from([0x81, 126, (payload.length >> 8) & 0xff, payload.length & 0xff]);
      return Buffer.concat([hdr, payload]);
    };
    const attachWs = (socket, onJson) => {
      let buf = Buffer.alloc(0);
      socket.on('data', (chunk) => {
        buf = Buffer.concat([buf, chunk]);
        while (buf.length >= 2) {
          const op = buf[0] & 0x0f;
          const masked = (buf[1] & 0x80) !== 0;
          let len = buf[1] & 0x7f;
          let off = 2;
          if (len === 126) { if (buf.length < 4) return; len = buf.readUInt16BE(2); off = 4; }
          const need = off + (masked ? 4 : 0) + len;
          if (buf.length < need) return;
          let body = buf.subarray(off + (masked ? 4 : 0), need);
          if (masked) {
            const m = buf.subarray(off, off + 4);
            body = Buffer.from(body);
            for (let i = 0; i < body.length; i++) body[i] ^= m[i & 3];
          }
          buf = buf.subarray(need);
          if (op === 0x08) return;
          if (op === 0x01) {
            try { onJson(JSON.parse(body.toString('utf8'))); } catch {}
          }
        }
      });
    };
    const waitFor = async (pred, label, timeoutMs = 4000) => {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        if (await pred()) return;
        await new Promise((r) => setTimeout(r, 20));
      }
      throw new Error('timeout waiting for ' + label);
    };

    // 1. Mock Official Gateway (serves multiple networks via x-zr-network-id & WS auth)
    const officialRoutes = {
      '1111111111111111': { enabled: true, routeId: 'route-off-a', fqdn: 'off-a.example.test', publicUrl: 'https://off-a.example.test' },
      '2222222222222222': { enabled: true, routeId: 'route-off-b', fqdn: 'off-b.example.test', publicUrl: 'https://off-b.example.test' },
      '3333333333333333': { enabled: false, reason: 'disabled_by_user' },
      '4444444444444444': { enabled: true, routeId: 'route-off-d', fqdn: 'off-d.example.test', publicUrl: 'https://off-d.example.test' },
    };
    let officialWs = null;
    const officialGw = http.createServer((req, res) => {
      const p = new URL(req.url, 'http://127.0.0.1').pathname;
      const netId = String(req.headers['x-zr-network-id'] || '');
      res.writeHead(200, { 'content-type': 'application/json' });
      if (p.startsWith('/api/v1/oauth/networks/') && p.endsWith('/permit') && req.method === 'POST') {
        res.end(JSON.stringify({ ok: true, data: { permit: crypto.randomBytes(32).toString('base64url') } }));
        return;
      }
      if (p === '/api/v1/hosted-pwa/assignment') {
        const cfg = officialRoutes[netId];
        if (!cfg || !cfg.enabled) {
          res.end(JSON.stringify({ ok: true, data: { enabled: false, mode: 'gateway-tls', status: 'disabled', reason: cfg?.reason || 'disabled_by_user' } }));
          return;
        }
        res.end(JSON.stringify({
          ok: true,
          data: {
            enabled: true,
            mode: 'gateway-tls',
            status: 'ready',
            routeId: cfg.routeId,
            generation: 1,
            fqdn: cfg.fqdn,
            publicUrl: cfg.publicUrl,
          },
        }));
        return;
      }
      res.end(JSON.stringify({ ok: true }));
    });
    const heldOfficialWelcomes = new Map();
    const holdWelcomeForNet = (netId) => {
      heldOfficialWelcomes.set(netId, Promise.withResolvers());
    };
    const releaseWelcomeForNet = (netId) => {
      const gate = heldOfficialWelcomes.get(netId);
      if (gate) {
        heldOfficialWelcomes.delete(netId);
        gate.resolve();
      }
    };
    officialGw.on('upgrade', (req, socket) => {
      const accept = crypto.createHash('sha1').update(req.headers['sec-websocket-key'] + WS_MAGIC).digest('base64');
      socket.write('HTTP/1.1 101 Switching Protocols\\r\\nUpgrade: websocket\\r\\nConnection: Upgrade\\r\\nSec-WebSocket-Accept: ' + accept + '\\r\\n\\r\\n');
      officialWs = socket;
      socket.write(wsFrame({ type: 'challenge', challengeHex: 'aa'.repeat(16) }));
      attachWs(socket, (msg) => {
        if (msg.type === 'auth') {
          const sendWelcome = () => {
            if (socket.destroyed) return;
            socket.write(wsFrame({ type: 'welcome', status: 'authorized', gatewayVersion: '0.2.14', wireCompatLevel: 2, peers: [] }));
            setTimeout(() => {
              if (!socket.destroyed) socket.write(wsFrame({ type: 'hosted-pwa-updated' }));
            }, 15);
          };
          const gate = heldOfficialWelcomes.get(msg.networkId);
          if (gate) {
            void gate.promise.then(sendWelcome);
          } else {
            sendWelcome();
          }
        }
      });
    });

    // 2. Mock Self-Hosted Gateways (two distinct origins sharing a networkId for R3-3)
    const selfRoutes = {
      'aaaa1111aaaa1111': { enabled: true, routeId: 'route-self-1', fqdn: 'self-1.example.test', publicUrl: 'https://self-1.example.test' },
      'bbbb2222bbbb2222': { enabled: true, routeId: 'route-self-2', fqdn: 'self-2.example.test', publicUrl: 'https://self-2.example.test' },
      'cccc3333cccc3333': { enabled: false, reason: 'disabled_by_user' },
    };
    const self2Routes = {
      'aaaa1111aaaa1111': { enabled: true, routeId: 'route-self2-same-net', fqdn: 'self2-same.example.test', publicUrl: 'https://self2-same.example.test' },
    };
    const makeSelfGw = (routeMap) => {
      const srv = http.createServer((req, res) => {
        const p = new URL(req.url, 'http://127.0.0.1').pathname;
        const netId = String(req.headers['x-zr-network-id'] || '');
        res.writeHead(200, { 'content-type': 'application/json' });
        if (p.startsWith('/api/v1/oauth/networks/') && p.endsWith('/permit') && req.method === 'POST') {
          res.end(JSON.stringify({ ok: true, data: { permit: crypto.randomBytes(32).toString('base64url') } }));
          return;
        }
        if (p === '/api/v1/hosted-pwa/assignment') {
          const cfg = routeMap[netId];
          if (!cfg || !cfg.enabled) {
            res.end(JSON.stringify({ ok: true, data: { enabled: false, mode: 'gateway-tls', status: 'disabled', reason: cfg?.reason || 'disabled_by_user' } }));
            return;
          }
          res.end(JSON.stringify({
            ok: true,
            data: {
              enabled: true,
              mode: 'gateway-tls',
              status: 'ready',
              routeId: cfg.routeId,
              generation: 1,
              fqdn: cfg.fqdn,
              publicUrl: cfg.publicUrl,
            },
          }));
          return;
        }
        res.end(JSON.stringify({ ok: true }));
      });
      srv.on('upgrade', (req, socket) => {
        const accept = crypto.createHash('sha1').update(req.headers['sec-websocket-key'] + WS_MAGIC).digest('base64');
        socket.write('HTTP/1.1 101 Switching Protocols\\r\\nUpgrade: websocket\\r\\nConnection: Upgrade\\r\\nSec-WebSocket-Accept: ' + accept + '\\r\\n\\r\\n');
        socket.write(wsFrame({ type: 'challenge', challengeHex: 'bb'.repeat(16) }));
        attachWs(socket, (msg) => {
          if (msg.type === 'auth') {
            const cfg = routeMap[msg.networkId];
            socket.write(wsFrame({
              type: 'welcome',
              status: 'authorized',
              gatewayVersion: '0.2.14',
              wireCompatLevel: 2,
              peers: [],
              hostedPwa: cfg?.enabled
                ? { mode: 'gateway-tls', status: 'ready', reason: null, tlsMode: 'native' }
                : { mode: 'gateway-tls', status: 'disabled', reason: cfg?.reason || 'disabled_by_user', tlsMode: 'native' },
            }));
          }
        });
      });
      return srv;
    };
    const selfGw = makeSelfGw(selfRoutes);
    const selfGw2 = makeSelfGw(self2Routes);

    // 3. Mock Local lan-gate reload-cert server with controllable 500 failure on next clear
    const gwEvents = [];
    let failNextClearCount = 0;
    const mockLanGate = http.createServer((req, res) => {
      let raw = '';
      req.on('data', (c) => { raw += c; });
      req.on('end', () => {
        const body = raw ? JSON.parse(raw) : {};
        if (body.clear === true && failNextClearCount > 0) {
          failNextClearCount -= 1;
          gwEvents.push({ ...body, status: 500 });
          res.writeHead(500, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ ok: false }));
          return;
        }
        gwEvents.push({ ...body, status: 200 });
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: true }));
      });
    });

    await Promise.all([
      new Promise((r) => officialGw.listen(0, '127.0.0.1', r)),
      new Promise((r) => selfGw.listen(0, 'localhost', r)),
      new Promise((r) => selfGw2.listen(0, 'localhost', r)),
      new Promise((r) => mockLanGate.listen(0, '127.0.0.1', r)),
    ]);
    const officialPort = officialGw.address().port;
    const selfPort = selfGw.address().port;
    const selfPort2 = selfGw2.address().port;
    const lanPort = mockLanGate.address().port;

    process.env.ZR_OFFICIAL_PAIRING_ORIGIN = 'http://127.0.0.1:' + officialPort;
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'zr-r2-coord-'));
    process.env.DSH_HOME = home;

    const index = await import(${JSON.stringify(indexUrl)});
    const { HostedDirectBridge } = await import(${JSON.stringify(directUrl)});
    const { writePeerNetwork, writePairingOAuth } = await import(${JSON.stringify(stateStoreUrl)});

    let activeDirectSessions = 0;
    let revokeAllCalls = 0;
    const origHandleSignal = HostedDirectBridge.prototype.handleSignal;
    const origRevokeAll = HostedDirectBridge.prototype.revokeAllDevices;
    HostedDirectBridge.prototype.handleSignal = async function () {
      activeDirectSessions += 1;
      return { ok: true, sessionId: 's-' + activeDirectSessions, answerSdp: 'v=0', answerType: 'answer', candidates: [] };
    };
    HostedDirectBridge.prototype.revokeAllDevices = function () {
      revokeAllCalls += 1;
      const closed = activeDirectSessions;
      activeDirectSessions = 0;
      origRevokeAll.call(this);
      return closed;
    };

    const routes = [];
    const effects = [];
    const plugins = [];
    const services = {
      logger: { warn() {}, info() {}, debug() {} },
      webServer: { register: (route) => { routes.push(route); return () => {}; } },
      connection: { admit: () => ({ peer: {} }) },
    };
    const scoped = (deps, cb) => {
      if (!deps.every((d) => services[d] !== undefined)) return;
      cb({
        get: (n) => services[n],
        reflect: { get: (n) => services[n] },
        inject: scoped,
        effect: (fn) => { const s = fn(); if (typeof s === 'function') effects.push(s); return s; },
        webServer: services.webServer,
        connection: services.connection,
      });
    };
    const ctx = {
      plugin: (module, config) => plugins.push({ module, config }),
      provide: () => () => {},
      on: () => () => {},
      inject: (deps, cb) => scoped(deps, cb),
      effect: (fn) => { const s = fn(); if (typeof s === 'function') effects.push(s); },
      get: (n) => services[n],
      reflect: { get: (n) => services[n] },
      logger: { warn() {}, info() {}, debug() {} },
    };

    const statePath = path.join(home, 'zen-remote-state.json');
    writePeerNetwork(statePath, {
      gatewayWsUrl: 'ws://127.0.0.1:' + officialPort,
      gatewayHttpOrigin: 'http://127.0.0.1:' + officialPort,
      networkId: '1111111111111111',
      joinKey: 'jk-off-a',
      everAdmitted: true,
      joinedAt: Date.now(),
    });
    writePairingOAuth(statePath, {
      gateway: 'http://127.0.0.1:' + officialPort,
      token: crypto.randomBytes(32).toString('base64url'),
      expiresAt: Date.now() + 3600_000,
    });

    index.apply(ctx, { role: 'peer' });
    const gwPlugin = plugins.find((p) => p.module.name === 'dsh-zen-remote-gateway');
    gwPlugin.config.onGatewayPort(lanPort);
    const hostedRoute = routes.find((r) => r.path === '/_dsh/zen-remote/hosted');
    const clientRoute = routes.find((r) => r.path === '/_dsh/zen-remote/client');
    const ctrl = http.createServer((req, res) => {
      if (req.url?.startsWith('/_dsh/zen-remote/hosted')) { void hostedRoute.handler(req, res); return; }
      if (req.url?.startsWith('/_dsh/zen-remote/client')) { void clientRoute.handler(req, res); return; }
      res.writeHead(404).end();
    });
    await new Promise((r) => ctrl.listen(0, '127.0.0.1', r));
    const ctrlPort = ctrl.address().port;

    const sendDirect = async () => {
      const res = await fetch('http://127.0.0.1:' + ctrlPort + '/_dsh/zen-remote/hosted/direct-signal', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-zen-remote-hosted-secret': gwPlugin.config.hostedSecret },
        body: JSON.stringify({ deviceId: 'dev-1', offerSdp: 'v=0' }),
      });
      return { status: res.status, body: await res.json() };
    };
    const joinNet = async (port, netId, key) => {
      if (port === officialPort) {
        const res = await fetch('http://127.0.0.1:' + ctrlPort + '/_dsh/zen-remote/client/peer/pairing', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ action: 'join', networkId: netId }),
        });
        assert.equal(res.status, 200, 'official pairing join failed: ' + await res.text());
        return;
      }
      const res = await fetch('http://127.0.0.1:' + ctrlPort + '/_dsh/zen-remote/client/peer/join', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ inviteUri: 'zr-net://localhost:' + port + '/' + netId + '?tls=0#' + key }),
      });
      assert.equal(res.status, 200, 'self-hosted invite join failed: ' + await res.text());
    };
    const leaveNet = async () => {
      const res = await fetch('http://127.0.0.1:' + ctrlPort + '/_dsh/zen-remote/client/peer/leave', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{}',
      });
      assert.equal(res.status, 200);
    };

    try {
      // === Item 3a + R3-2: Official Net A -> Official Net B revokes IMMEDIATELY upon joinNetwork BEFORE B welcome arrives ===
      await waitFor(() => gwEvents.some((e) => e.routeId === 'route-off-a' && e.status === 200), 'official Net A ready');
      const sigA = await sendDirect();
      assert.equal(sigA.status, 200);
      assert.equal(sigA.body.ok, true);
      assert.equal(activeDirectSessions, 1);

      holdWelcomeForNet('2222222222222222');
      const revokesBeforeSwitch = revokeAllCalls;
      await joinNet(officialPort, '2222222222222222', 'jk-off-b');
      // Assert IMMEDIATE revocation & direct-signal rejection BEFORE B's welcome is ever released!
      assert.ok(revokeAllCalls > revokesBeforeSwitch, 'R3-2: Net A -> Net B must revoke immediately on joinNetwork before B welcome arrives');
      assert.equal(activeDirectSessions, 0, 'R3-2: Net A direct session must be revoked before B welcome arrives');
      const sigMidSwitch = await sendDirect();
      assert.equal(sigMidSwitch.status, 400, 'R3-2: direct signal during switch before B welcome must be refused');
      assert.equal(sigMidSwitch.body.reason, 'hosted-disabled');

      releaseWelcomeForNet('2222222222222222');
      await waitFor(() => gwEvents.some((e) => e.routeId === 'route-off-b' && e.status === 200), 'official Net B ready');

      const sigB = await sendDirect();
      assert.equal(sigB.status, 200);
      assert.equal(activeDirectSessions, 1);

      // === Item 3b: Post-leave direct signal rejected ===
      const revokesBeforeLeave = revokeAllCalls;
      await leaveNet();
      await waitFor(() => revokeAllCalls > revokesBeforeLeave && activeDirectSessions === 0, 'leave revokes');
      const sigAfterLeave = await sendDirect();
      assert.equal(sigAfterLeave.status, 400, 'post-leave direct signal must be refused');
      assert.equal(sigAfterLeave.body.ok, false);
      assert.equal(sigAfterLeave.body.reason, 'hosted-disabled');
      assert.equal(activeDirectSessions, 0);

      // === R3-3: Switching between two distinct self-hosted gateway origins with the SAME networkId revokes old sessions & clears old route ===
      await joinNet(selfPort, 'aaaa1111aaaa1111', 'jk-self-1');
      await waitFor(() => gwEvents.some((e) => e.routeId === 'route-self-1' && e.status === 200), 'self-hosted GW1 ready');
      const sigSelf1 = await sendDirect();
      assert.equal(sigSelf1.status, 200);
      assert.equal(activeDirectSessions, 1);

      const revokesBeforeOriginSwitch = revokeAllCalls;
      const idxBeforeOriginSwitch = gwEvents.length;
      await joinNet(selfPort2, 'aaaa1111aaaa1111', 'jk-self-1');
      assert.ok(revokeAllCalls > revokesBeforeOriginSwitch, 'R3-3: self-hosted GW1 -> GW2 with identical networkId must revoke old sessions immediately');
      assert.equal(activeDirectSessions, 0);
      await waitFor(
        () => gwEvents.slice(idxBeforeOriginSwitch).some((e) => e.routeId === 'route-self2-same-net' && e.status === 200),
        'self-hosted GW2 same-networkId route loaded',
      );
      assert.ok(
        gwEvents.slice(idxBeforeOriginSwitch).some((e) => e.clear === true && e.status === 200),
        'R3-3: switching self-hosted origin with same networkId must clear GW1 local route',
      );

      // === Item 4a: Self-hosted Route 1 -> Official Route B (enabled) with 500 handoff clear: Route B is NEVER wiped ===
      const idxBeforeItem4a = gwEvents.length;
      await joinNet(selfPort, 'aaaa1111aaaa1111', 'jk-self-1');
      await waitFor(() => gwEvents.slice(idxBeforeItem4a).some((e) => e.routeId === 'route-self-1' && e.status === 200), 'self-hosted Route 1 ready');

      failNextClearCount = 1;
      const idxBeforeSelfToOff = gwEvents.length;
      await joinNet(officialPort, '2222222222222222', 'jk-off-b');
      await waitFor(() => gwEvents.slice(idxBeforeSelfToOff).some((e) => e.routeId === 'route-off-b' && e.status === 200), 'official Route B loaded after 500 clear');
      assert.ok(gwEvents.slice(idxBeforeSelfToOff).some((e) => e.clear === true && e.status === 500), 'expected 500 handoff clear');
      const idxAfterRouteB = gwEvents.length;
      gwPlugin.config.onGatewayPort(lanPort);
      await new Promise((r) => setTimeout(r, 650));
      assert.equal(
        gwEvents.slice(idxAfterRouteB).some((e) => e.clear === true),
        false,
        'inactive self-hosted manager must NEVER wipe newly loaded Official Route B',
      );

      // === Item 4b: Official Route B -> Self-hosted Route 2 (enabled) with 500 handoff clear: Route 2 is NEVER wiped ===
      failNextClearCount = 1;
      const idxBeforeOffToSelf = gwEvents.length;
      await joinNet(selfPort, 'bbbb2222bbbb2222', 'jk-self-2');
      await waitFor(() => gwEvents.slice(idxBeforeOffToSelf).some((e) => e.routeId === 'route-self-2' && e.status === 200), 'self-hosted Route 2 loaded after 500 clear');
      assert.ok(gwEvents.slice(idxBeforeOffToSelf).some((e) => e.clear === true && e.status === 500), 'expected 500 official handoff clear');
      const idxAfterRouteSelf2 = gwEvents.length;
      gwPlugin.config.onGatewayPort(lanPort);
      await new Promise((r) => setTimeout(r, 650));
      assert.equal(
        gwEvents.slice(idxAfterRouteSelf2).some((e) => e.clear === true),
        false,
        'inactive official manager must NEVER wipe newly loaded Self-hosted Route 2',
      );

      // === Item 4c: Self-hosted Route 2 -> Official Net C (disabled) with 500 handoff clear: active official manager clears stale Route 2 ===
      failNextClearCount = 1;
      const idxBeforeOffDisabled = gwEvents.length;
      await joinNet(officialPort, '3333333333333333', 'jk-off-c');
      await waitFor(
        () => gwEvents.slice(idxBeforeOffDisabled).some((e) => e.clear === true && e.status === 200),
        'active official manager clears stale route when new official network is disabled',
        4000,
      );
      assert.ok(gwEvents.slice(idxBeforeOffDisabled).some((e) => e.clear === true && e.status === 500));

      // === Item 4d: Official Route D -> Self-hosted Net 3 (disabled in welcome) with 500 handoff clear: active self-hosted manager clears stale Route D ===
      await joinNet(officialPort, '4444444444444444', 'jk-off-d');
      await waitFor(() => gwEvents.some((e) => e.routeId === 'route-off-d' && e.status === 200), 'official Route D loaded');
      failNextClearCount = 1;
      const idxBeforeSelfDisabled = gwEvents.length;
      await joinNet(selfPort, 'cccc3333cccc3333', 'jk-self-3');
      await waitFor(
        () => gwEvents.slice(idxBeforeSelfDisabled).some((e) => e.clear === true && e.status === 200),
        'active self-hosted manager clears stale route via pending-clear retry when new self-hosted network is disabled',
        4000,
      );
      assert.ok(gwEvents.slice(idxBeforeSelfDisabled).some((e) => e.clear === true && e.status === 500));
    } finally {
      HostedDirectBridge.prototype.handleSignal = origHandleSignal;
      HostedDirectBridge.prototype.revokeAllDevices = origRevokeAll;
      for (const stop of effects) { try { stop(); } catch {} }
      ctrl.closeAllConnections?.(); ctrl.close();
      if (officialWs) officialWs.destroy();
      officialGw.closeAllConnections?.(); officialGw.close();
      selfGw.closeAllConnections?.(); selfGw.close();
      selfGw2.closeAllConnections?.(); selfGw2.close();
      mockLanGate.closeAllConnections?.(); mockLanGate.close();
      fs.rmSync(home, { recursive: true, force: true });
    }
  `
  await new Promise((resolve, reject) => {
    execFile(process.execPath, ['--input-type=module', '-e', script], { timeout: 25_000 }, (err, stdout, stderr) => {
      if (err) {
        reject(new Error(`Coordinator test subprocess failed: ${err.message}\nSTDOUT:\n${stdout}\nSTDERR:\n${stderr}`))
        return
      }
      resolve()
    })
  })
})
