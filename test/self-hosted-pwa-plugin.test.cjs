'use strict'

const assert = require('node:assert/strict')
const { spawn } = require('node:child_process')
const crypto = require('node:crypto')
const fs = require('node:fs')
const http = require('node:http')
const net = require('node:net')
const os = require('node:os')
const path = require('node:path')
const test = require('node:test')
const { pathToFileURL } = require('node:url')

const { startGatewayAt } = require('./util.cjs')

async function waitForPort(port, host = '127.0.0.1', timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const ok = await new Promise((resolve) => {
      const s = net.connect(port, host, () => { s.destroy(); resolve(true) })
      s.on('error', () => resolve(false))
    })
    if (ok) return
    await new Promise((r) => setTimeout(r, 40))
  }
  throw new Error(`port ${host}:${port} not listening within ${timeoutMs}ms`)
}

const GATEWAY_SCRIPT = path.join(__dirname, '..', 'lan-gate-server.cjs')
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
  assert.equal(singleCertView.tutorialUrl, null)
  assert.equal(singleCertView.consoleUrl, 'https://zr.example.com:19393')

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

  // Spawn real lan-gate-server.cjs child on ephemeral port 0
  const lanGw = startGatewayAt(tempDir, 0, upstreamPort, {
    LAN_GATE_HOST: '127.0.0.1',
    LAN_GATE_RELAY_SECRET: relaySecret,
    LAN_GATE_HOSTED_SECRET: hostedSecret,
    LAN_GATE_HOSTED_PORT: '0',
    LAN_GATE_HOSTED_ENABLED: '1',
    LAN_GATE_NO_BROWSER: '1',
  })
  const lanChild = lanGw.child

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
      const s = await (await fetch(`http://127.0.0.1:${lanPort}/lan-gate/status`)).json()
      if (s.hosted && s.hosted.port) { hostedLoopPort = s.hosted.port; break }
      await new Promise((r) => setTimeout(r, 50))
    }
    assert.ok(hostedLoopPort > 0, 'hosted loopback port must be bound')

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
    try { lanChild.kill('SIGKILL') } catch { /* process may have already exited */ }
    if (peerWsSocket) peerWsSocket.destroy()
    mockGateway.closeAllConnections?.()
    upstreamServer.closeAllConnections?.()
    mockGateway.close()
    upstreamServer.close()
    fs.rmSync(tempDir, { recursive: true, force: true })
  }
})

test('peer mode UI hides local Host phone-channel config and avoids box-in-box nesting in GatewayWizard', () => {
  const wizardSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'client', 'wizard', 'GatewayWizard.tsx'), 'utf8')
  const wizardCss = fs.readFileSync(path.join(__dirname, '..', 'src', 'client', 'wizard', 'wizard-css.ts'), 'utf8')
  const settingsSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'client', 'settings', 'SettingsSection.tsx'), 'utf8')
  const settingsCss = fs.readFileSync(path.join(__dirname, '..', 'src', 'client', 'settings', 'settings-css.ts'), 'utf8')

  const phoneStart = wizardSrc.indexOf('data-zen-remote="wizard-phone"')
  assert.ok(phoneStart > 0)
  const phoneEnd = wizardSrc.indexOf('<div className="zr-wizard-overviewGrid">', phoneStart)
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
