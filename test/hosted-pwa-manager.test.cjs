'use strict'

const assert = require('node:assert/strict')
const { execFileSync } = require('node:child_process')
const crypto = require('node:crypto')
const fs = require('node:fs')
const http = require('node:http')
const os = require('node:os')
const path = require('node:path')
const test = require('node:test')
const { pathToFileURL } = require('node:url')
const { createCleanupStack, closeServerGracefully } = require('./helpers/cleanup.cjs')

const CSR_URL = pathToFileURL(path.join(__dirname, '..', 'lib', 'hosted-pwa', 'csr.js')).href
const MANAGER_URL = pathToFileURL(path.join(__dirname, '..', 'lib', 'hosted-pwa', 'manager.js')).href
const CRYPTO_URL = pathToFileURL(path.join(__dirname, '..', 'lib', 'peer', 'crypto.js')).href
const GUIDANCE_URL = pathToFileURL(path.join(__dirname, '..', 'lib', 'hosted-pwa', 'guidance.js')).href

function makeTestCert(dir, cn) {
  const keyPath = path.join(dir, 'signed.key.pem')
  const certPath = path.join(dir, 'signed.cert.pem')
  execFileSync('openssl', [
    'req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1',
    '-keyout', keyPath, '-out', certPath, '-days', '60', '-nodes',
    '-subj', `/CN=${cn}`, '-addext', `subjectAltName=DNS:${cn}`
  ], { stdio: 'ignore' })
  return fs.readFileSync(certPath, 'utf8')
}

test('HostedPwaManager: a newer receiver supersedes in-flight discovery and rejected lease updates are retried', async (t) => {
  const { HostedPwaManager } = await import(MANAGER_URL)
  const { generatePeerIdentity } = await import(CRYPTO_URL)
  const cleanup = createCleanupStack(t)
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'zr-lease-'))
  cleanup.rmTempDir(home)
  const first = Promise.withResolvers()
  const leases = []
  let lookups = 0
  let edge = { relayId: 'old', generation: 1 }
  let rejectLease = false
  const manager = new HostedPwaManager({
    dshHome: home,
    identity: generatePeerIdentity(),
    getContext: () => ({ gatewayOrigin: 'https://gw.example.test', networkId: 'test', ...edge }),
    getLocalGatewayPort: () => null,
    getHostedSecret: () => 'test',
    fetchImpl: async (url, init) => {
      if (url.endsWith('/assignment')) {
        if (++lookups === 1) await first.promise
        return Response.json({ enabled: true, routeId: 'route', fqdn: 'test.example.test', homeRelayId: lookups <= 2 ? 'other' : 'backup' })
      }
      if (url.endsWith('/leases')) {
        leases.push(JSON.parse(init.body))
        if (rejectLease) return new Response(null, { status: 503 })
      }
      return Response.json({ ok: true })
    },
  })
  cleanup.add(() => manager.stop())
  const syncing = manager.syncOnce()
  edge = { relayId: 'backup', generation: 2 }
  await manager.syncOnce()
  await manager.syncOnce()
  first.resolve()
  await syncing
  await new Promise(setImmediate)
  assert.deepEqual(leases, [{ homeRelayId: 'backup', generation: 2 }])
  assert.equal(lookups, 2)
  edge = { relayId: 'backup', generation: 3 }
  rejectLease = true
  assert.equal(await manager.syncOnce(), null)
  rejectLease = false
  await manager.syncOnce()
  assert.deepEqual(leases.map(row => row.generation), [2, 3, 3])
})

test('HostedPwaManager + CSR: builds valid ECDSA PKCS#10 CSR, authenticates via Ed25519, syncs cert & ARI, redeems grant', async (t) => {
  const { buildEcdsaCsrPem, ensureHostedKeyMaterial } = await import(CSR_URL)
  const { HostedPwaManager } = await import(MANAGER_URL)
  const { generatePeerIdentity } = await import(CRYPTO_URL)

  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'zr-hosted-mgr-'))
  t.after(() => fs.rmSync(home, { recursive: true, force: true }))
  const certTemp = fs.mkdtempSync(path.join(os.tmpdir(), 'zr-hosted-cert-'))
  t.after(() => fs.rmSync(certTemp, { recursive: true, force: true }))
  const identity = generatePeerIdentity()
  const networkId = '1122334455667788aabbccddeeff0011'
  const routeId = 'abcdef0123456789'
  const fqdn = `d-${routeId}.example.test`
  const signedCertPem = makeTestCert(certTemp, fqdn)

  // Verify CSR generator independently with OpenSSL.
  const mat = ensureHostedKeyMaterial(home)
  if (process.platform !== 'win32') {
    assert.equal(fs.statSync(mat.keyPath).mode & 0o777, 0o600)
  }
  const csrPem = buildEcdsaCsrPem(mat.keyPem, fqdn)
  const csrFile = path.join(certTemp, 'test.csr.pem')
  fs.writeFileSync(csrFile, csrPem)
  const csrText = execFileSync('openssl', ['req', '-in', csrFile, '-noout', '-verify', '-text'], { encoding: 'utf8' })
  const escapedFqdn = fqdn.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  assert.match(csrText, new RegExp(`CN\\s*=\\s*${escapedFqdn}`))
  assert.match(csrText, new RegExp(`DNS:${escapedFqdn}`))

  const edPub = crypto.createPublicKey({
    key: { kty: 'OKP', crv: 'Ed25519', x: Buffer.from(identity.publicKeyHex, 'hex').toString('base64url') },
    format: 'jwk'
  })

  const opsCalls = []
  const reloadCalls = []
  let leaseRenewed = false
  let readyReported = false

  const mockControlGateway = http.createServer((req, res) => {
    const netHdr = req.headers['x-zr-network-id']
    const nodeHdr = req.headers['x-zr-node-id']
    const tsHdr = req.headers['x-zr-timestamp']
    const sigHdr = req.headers['x-zr-signature']
    const pathname = new URL(req.url, 'http://x').pathname
    const msg = Buffer.from(`zr-hosted-auth-v1|${netHdr}|${nodeHdr}|${req.method}|${pathname}|${tsHdr}`, 'utf8')
    const ok = crypto.verify(null, msg, edPub, Buffer.from(String(sigHdr || ''), 'hex'))
    assert.equal(ok, true, `Ed25519 auth failed on ${pathname}`)

    let raw = ''
    req.on('data', (c) => { raw += c })
    req.on('end', () => {
      const body = raw ? JSON.parse(raw) : {}
      opsCalls.push({ method: req.method, pathname, body })
      res.writeHead(200, { 'Content-Type': 'application/json' })
      if (pathname === '/api/v1/hosted-pwa/assignment') {
        res.end(JSON.stringify({
          ok: true,
          data: {
            enabled: true,
            routeId,
            generation: 1,
            fqdn,
            homeRelayId: 'edge-old',
            statusUrl: `https://${fqdn}/status`,
            stunServers: ['stun:edge.example.test:19393']
          }
        }))
        return
      }
      if (pathname.endsWith('/leases')) {
        leaseRenewed = true
        res.end(JSON.stringify({ ok: true, data: { route: { routeId, homeRelayId: body.homeRelayId } } }))
        return
      }
      if (pathname === '/api/v1/hosted-pwa/certificate-orders') {
        assert.match(body.csrPem, /BEGIN CERTIFICATE REQUEST/)
        res.end(JSON.stringify({
          ok: true,
          data: {
            order: {
              orderId: 'ord-1',
              routeId,
              fqdn,
              status: 'ready',
              certId: 'cert-1',
              certPem: signedCertPem,
              ariCertId: 'ari-1',
              expiresAt: Date.now() + 60 * 86400_000,
              error: null
            }
          }
        }))
        return
      }
      if (pathname.endsWith('/readiness')) {
        readyReported = body.ready === true
        res.end(JSON.stringify({ ok: true, data: { route: { routeId, ready: true } } }))
        return
      }
      if (pathname.endsWith('/renewal-info')) {
        res.end(JSON.stringify({
          ok: true,
          data: {
            renewalInfo: {
              suggestedWindow: {
                start: new Date(Date.now() + 30 * 86400_000).toISOString(),
                end: new Date(Date.now() + 31 * 86400_000).toISOString()
              }
            }
          }
        }))
        return
      }
      if (pathname === '/api/v1/hosted-pwa/grants/redeem') {
        res.end(JSON.stringify({
          ok: true,
          data: { grantId: 'g1', routeId, autoApprove: true, deviceLabel: 'iPhone' }
        }))
        return
      }
      res.end(JSON.stringify({ ok: false }))
    })
  })
  await new Promise((r) => mockControlGateway.listen(0, '127.0.0.1', r))
  const gwPort = mockControlGateway.address().port

  const mockLanGate = http.createServer((req, res) => {
    let raw = ''
    req.on('data', (c) => { raw += c })
    req.on('end', () => {
      reloadCalls.push({ url: req.url, body: JSON.parse(raw || '{}') })
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ ok: true, certLoaded: true }))
    })
  })
  await new Promise((r) => mockLanGate.listen(0, '127.0.0.1', r))
  const lanGatePort = mockLanGate.address().port

  try {
    const manager = new HostedPwaManager({
      dshHome: home,
      identity,
      getContext: () => ({
        gatewayOrigin: `http://127.0.0.1:${gwPort}`,
        networkId,
        relayId: 'edge-1',
        generation: 1
      }),
      getLocalGatewayPort: () => lanGatePort,
      getHostedSecret: () => 'sec'
    })

    const assignment = await manager.syncOnce()
    assert.equal(assignment.routeId, routeId)
    assert.equal(leaseRenewed, true)
    assert.equal(readyReported, true)
    assert.equal(reloadCalls.length, 1)
    assert.equal(reloadCalls[0].url, '/lan-gate/hosted/reload-cert')
    assert.equal(reloadCalls[0].body.certPem, signedCertPem)
    assert.equal(fs.readFileSync(mat.certPath, 'utf8'), signedCertPem)

    // Second sync should reuse cached cert and check ARI renewal-info without re-ordering.
    const ordersBefore = opsCalls.filter((c) => c.pathname === '/api/v1/hosted-pwa/certificate-orders').length
    await manager.syncOnce()
    const ordersAfter = opsCalls.filter((c) => c.pathname === '/api/v1/hosted-pwa/certificate-orders').length
    assert.equal(ordersBefore, ordersAfter)
    assert.ok(opsCalls.some((c) => c.pathname === '/api/v1/hosted-pwa/certificates/cert-1/renewal-info'))

    // Redeem grant via peer auth.
    const redeemed = await manager.redeemGrant('grant-token-1234567890')
    assert.equal(redeemed.ok, true)
    assert.equal(redeemed.sameAccount, true)
    assert.equal(redeemed.autoApprove, true)
    assert.equal(redeemed.deviceLabel, 'iPhone')

    manager.stop()
  } finally {
    await closeServerGracefully(mockControlGateway)
    await closeServerGracefully(mockLanGate)
  }
})

test('C-P1-2: HostedPwaManager clears local hosted route on network switch before reloading new cert with networkId', async (t) => {
  const { HostedPwaManager } = await import(MANAGER_URL)
  const { generatePeerIdentity } = await import(CRYPTO_URL)

  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'zr-hosted-switch-'))
  t.after(() => fs.rmSync(home, { recursive: true, force: true }))
  const certTemp = fs.mkdtempSync(path.join(os.tmpdir(), 'zr-hosted-switch-cert-'))
  t.after(() => fs.rmSync(certTemp, { recursive: true, force: true }))
  const identity = generatePeerIdentity()
  const routesByNet = {
    'net-1': { routeId: 'route-1111', fqdn: 'd-route-1111.example.test', certPem: makeTestCert(certTemp, 'd-route-1111.example.test') },
    'net-2': { routeId: 'route-2222', fqdn: 'd-route-2222.example.test', certPem: makeTestCert(certTemp, 'd-route-2222.example.test') },
  }
  let currentNetworkId = 'net-1'
  let generation = 1
  const reloadCalls = []

  const mockControlGateway = http.createServer((req, res) => {
    const netHdr = String(req.headers['x-zr-network-id'] || '')
    const route = routesByNet[netHdr]
    const pathname = new URL(req.url, 'http://x').pathname
    let raw = ''
    req.on('data', (c) => { raw += c })
    req.on('end', () => {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      if (pathname === '/api/v1/hosted-pwa/assignment') {
        res.end(JSON.stringify({
          ok: true,
          data: {
            enabled: true,
            routeId: route.routeId,
            generation: 1,
            fqdn: route.fqdn,
            homeRelayId: 'edge-1',
            statusUrl: `https://${route.fqdn}/status`,
            stunServers: [],
          },
        }))
        return
      }
      if (pathname === '/api/v1/hosted-pwa/certificate-orders') {
        res.end(JSON.stringify({
          ok: true,
          data: {
            order: {
              orderId: `ord-${netHdr}`,
              routeId: route.routeId,
              fqdn: route.fqdn,
              status: 'ready',
              certId: `cert-${netHdr}`,
              certPem: route.certPem,
              ariCertId: `ari-${netHdr}`,
              expiresAt: Date.now() + 60 * 86400_000,
              error: null,
            },
          },
        }))
        return
      }
      res.end(JSON.stringify({ ok: true, data: { route: { routeId: route.routeId, ready: true } } }))
    })
  })
  const mockLanGate = http.createServer((req, res) => {
    let raw = ''
    req.on('data', (c) => { raw += c })
    req.on('end', () => {
      reloadCalls.push({ url: req.url, body: raw ? JSON.parse(raw) : {} })
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ ok: true }))
    })
  })
  await Promise.all([
    new Promise((r) => mockControlGateway.listen(0, '127.0.0.1', r)),
    new Promise((r) => mockLanGate.listen(0, '127.0.0.1', r)),
  ])
  const gwPort = mockControlGateway.address().port
  const lanGatePort = mockLanGate.address().port

  const manager = new HostedPwaManager({
    dshHome: home,
    identity,
    getContext: () => ({
      gatewayOrigin: `http://127.0.0.1:${gwPort}`,
      networkId: currentNetworkId,
      relayId: 'edge-1',
      generation,
    }),
    getLocalGatewayPort: () => lanGatePort,
    getHostedSecret: () => 'sec',
  })
  try {
    await manager.syncOnce()
    assert.equal(reloadCalls.length, 1)
    assert.equal(reloadCalls[0].url, '/lan-gate/hosted/reload-cert')
    assert.equal(reloadCalls[0].body.networkId, 'net-1')
    assert.equal(reloadCalls[0].body.routeId, 'route-1111')

    currentNetworkId = 'net-2'
    generation = 2
    await manager.syncOnce()
    assert.equal(reloadCalls.length, 3, 'network switch must clear prior local route before loading new cert')
    assert.deepEqual(reloadCalls[1], { url: '/lan-gate/hosted/reload-cert', body: { clear: true } })
    assert.equal(reloadCalls[2].url, '/lan-gate/hosted/reload-cert')
    assert.equal(reloadCalls[2].body.networkId, 'net-2')
    assert.equal(reloadCalls[2].body.routeId, 'route-2222')
  } finally {
    manager.stop()
    await closeServerGracefully(mockControlGateway)
    await closeServerGracefully(mockLanGate)
  }
})

test('HostedPwaManager validates multi-edge iceServers, forwards them in reload-cert, and keeps stunServers fallback', async (t) => {
  const { HostedPwaManager } = await import(MANAGER_URL)
  const { normalizeIceServerList, normalizeStunServerList, parseIceUrl } = await import(GUIDANCE_URL)
  const { generatePeerIdentity } = await import(CRYPTO_URL)

  assert.equal(parseIceUrl('http://evil.example.test:3478'), null)
  assert.equal(parseIceUrl('ws://evil.example.test'), null)
  assert.equal(parseIceUrl('turn:relay.example.test:3478?transport=sctp'), null)
  assert.equal(parseIceUrl('turn:relay.example.test:0'), null)
  assert.equal(parseIceUrl('stun:[:::]:3478'), null)
  assert.equal(parseIceUrl('stun:host..com:3478'), null)
  assert.equal(parseIceUrl('stun:host:03478'), null)
  assert.equal(parseIceUrl('stun:host:65536'), null)
  assert.equal(parseIceUrl(`stun:${'a'.repeat(64)}.example.test:3478`), null)
  assert.equal(parseIceUrl('turn:relay.example.test:3478')?.port, 3478)
  assert.equal(parseIceUrl('turns:relay.example.test')?.port, 5349)
  assert.deepEqual(parseIceUrl('turns:[2001:db8::1]:5349?transport=tcp'), {
    scheme: 'turns', host: '2001:db8::1', bracketedHost: '[2001:db8::1]', port: 5349, transport: 'tcp',
  })
  assert.deepEqual(
    normalizeIceServerList([
      { urls: 'stuns:relay.example.test' },
      { urls: 'turn:relay.example.test:3478' },
      { urls: 'http://relay.example.test:3478', username: 'u', credential: 'p' },
      { urls: 'stun:stun.example.test:3478', username: 'leak', credential: 'leak' },
      { urls: 'stun:[:::]:3478' },
      { urls: 'stun:host..com:3478' },
      { urls: Array.from({ length: 9 }, (_, i) => `stun:s${i}.example.test:3478`) },
    ]),
    [{ urls: 'stuns:relay.example.test' }, { urls: 'stun:stun.example.test:3478' }],
  )
  assert.deepEqual(
    normalizeStunServerList([
      'stun:ok.example.test:3478',
      'stun:[:::]:3478',
      'stun:host..com:3478',
      'turns:evil.example.test:5349?transport=tcp',
      'http://evil.example.test:3478',
      'stuns:ok2.example.test',
      ...Array.from({ length: 20 }, (_, i) => `stun:cap${i}.example.test:3478`),
    ]),
    [
      'stun:ok.example.test:3478',
      'stuns:ok2.example.test',
      ...Array.from({ length: 14 }, (_, i) => `stun:cap${i}.example.test:3478`),
    ],
  )
  const validStunServers = [
    'stun:edge.example.test:19393',
    ...Array.from({ length: 15 }, (_, i) => `stun:cap${i}.example.test:3478`),
  ]

  const cleanup = createCleanupStack(t)
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'zr-hosted-ice-'))
  cleanup.rmTempDir(home)
  const reloadCalls = []
  let withIce = true
  const fetchImpl = async (url, init) => {
    const pathname = new URL(url).pathname
    if (pathname === '/api/v1/hosted-pwa/assignment') {
      return Response.json({
        ok: true,
        data: {
          enabled: true,
          mode: 'gateway-tls',
          routeId: 'route-ice',
          generation: 1,
          fqdn: 'ice.example.test',
          publicUrl: 'https://ice.example.test',
          statusUrl: 'https://ice.example.test/status',
          stunServers: [
            'stun:edge.example.test:19393',
            'stun:[:::]:3478',
            'stun:host..com:3478',
            'turns:evil.example.test:5349?transport=tcp',
            'http://evil.example.test:3478',
            ...Array.from({ length: 20 }, (_, i) => `stun:cap${i}.example.test:3478`),
          ],
          ...(withIce ? {
            iceServers: [
              { urls: 'turns:relay.example.test:5349?transport=tcp', username: 'u1', credential: 'p1' },
              { urls: ['stun:edge.example.test:19393', 'turn:relay.example.test:3478?transport=udp'], username: 'u2', credential: 'p2' },
              { urls: 'http://evil.example.test:3478', username: 'bad', credential: 'bad' },
              { urls: 'turn:relay.example.test:3478', username: 'missing-credential' },
              { urls: 'stun:stun.example.test:3478', username: 'leak', credential: 'leak' },
              { urls: 'stun:[:::]:3478' },
              { urls: 'stun:host..com:3478' },
            ],
          } : {}),
        },
      })
    }
    if (pathname === '/lan-gate/hosted/reload-cert') {
      reloadCalls.push(JSON.parse(init.body))
      return Response.json({ ok: true })
    }
    return Response.json({ ok: true, data: { ready: true } })
  }
  const manager = new HostedPwaManager({
    dshHome: home,
    identity: generatePeerIdentity(),
    getContext: () => ({ gatewayOrigin: 'https://gw.example.test', networkId: 'net-ice', relayId: 'edge-1', generation: 1 }),
    getLocalGatewayPort: () => 31234,
    getHostedSecret: () => 'sec',
    fetchImpl,
  })
  cleanup.add(() => manager.stop())
  const first = await manager.syncOnce()
  assert.deepEqual(first.stunServers, validStunServers)
  assert.deepEqual(first.iceServers, [
    { urls: 'turns:relay.example.test:5349?transport=tcp', username: 'u1', credential: 'p1' },
    { urls: ['stun:edge.example.test:19393', 'turn:relay.example.test:3478?transport=udp'], username: 'u2', credential: 'p2' },
    { urls: 'stun:stun.example.test:3478' },
  ])
  assert.equal(reloadCalls.length, 1)
  assert.equal(reloadCalls[0].mode, 'gateway-tls')
  assert.equal(reloadCalls[0].vapidSubject, '', 'absent assignment vapidSubject is forwarded explicitly as empty')
  assert.deepEqual(reloadCalls[0].stunServers, validStunServers)
  assert.deepEqual(reloadCalls[0].iceServers, first.iceServers)

  withIce = false
  const second = await manager.syncOnce()
  assert.equal('iceServers' in second, false)
  assert.deepEqual(reloadCalls[1].iceServers, [])
  assert.equal(reloadCalls[1].vapidSubject, '', 'empty assignment vapidSubject clears any stale hosted fallback')
  assert.deepEqual(reloadCalls[1].stunServers, validStunServers)
})

test('HostedPwaManager emits structured telemetry errors for 5xx, network error, local reload failure, and cert failure', async (t) => {
  const { HostedPwaManager } = await import(MANAGER_URL)
  const { generatePeerIdentity } = await import(CRYPTO_URL)
  const cleanup = createCleanupStack(t)

  const runCase = async ({ fetchImpl, localPort = 31234 }) => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'zr-hosted-tele-'))
    cleanup.rmTempDir(home)
    const errors = []
    const mgr = new HostedPwaManager({
      dshHome: home,
      identity: generatePeerIdentity(),
      getContext: () => ({ gatewayOrigin: 'https://gw.example.test', networkId: 'net-tele', relayId: 'edge-1', generation: 1 }),
      getLocalGatewayPort: () => localPort,
      getHostedSecret: () => 'sec',
      pollIntervalMs: 10,
      fetchImpl,
      onTelemetryError: (ev) => errors.push(ev),
    })
    cleanup.add(() => mgr.stop())
    await mgr.syncOnce()
    mgr.stop()
    return errors
  }

  // 1. Gateway HTTP 503 -> gateway_unavailable with httpStatus: 503
  const err503 = await runCase({
    fetchImpl: async () => new Response('upstream down', { status: 503 }),
  })
  assert.deepEqual(err503, [{ subsystem: 'hosted_pwa', errorCode: 'gateway_unavailable', httpStatus: 503 }])

  // 2. Gateway fetch network throw -> network_error
  const errNet = await runCase({
    fetchImpl: async () => { throw new Error('ECONNREFUSED') },
  })
  assert.deepEqual(errNet, [{ subsystem: 'hosted_pwa', errorCode: 'network_error' }])

  // 3. Local reload-cert failure -> hosted_local_reload_failed (NOT gateway_unavailable)
  const errLocal = await runCase({
    localPort: null,
    fetchImpl: async (url) => {
      if (new URL(url).pathname === '/api/v1/hosted-pwa/assignment') {
        return Response.json({
          ok: true,
          data: {
            enabled: true,
            mode: 'gateway-tls',
            routeId: 'route-local',
            generation: 1,
            fqdn: 'local.example.test',
          },
        })
      }
      return Response.json({ ok: true })
    },
  })
  assert.deepEqual(errLocal, [{ subsystem: 'hosted_pwa', errorCode: 'hosted_local_reload_failed' }])

  // 4. Cert order status === 'failed' -> hosted_cert_failed
  const errCert = await runCase({
    fetchImpl: async (url) => {
      const p = new URL(url).pathname
      if (p === '/api/v1/hosted-pwa/assignment') {
        return Response.json({
          ok: true,
          data: {
            enabled: true,
            mode: 'tls-passthrough',
            routeId: 'route-cert',
            fqdn: 'cert.example.test',
            homeRelayId: 'edge-1',
            leaseUntil: Date.now() + 3600_000,
          },
        })
      }
      if (p === '/api/v1/hosted-pwa/certificate-orders') {
        return Response.json({
          ok: true,
          data: {
            order: {
              orderId: 'ord-fail',
              routeId: 'route-cert',
              fqdn: 'cert.example.test',
              status: 'failed',
              certId: null,
              certPem: null,
              expiresAt: null,
              error: 'dns validation failed',
            },
          },
        })
      }
      return Response.json({ ok: true })
    },
  })
  assert.deepEqual(errCert, [{ subsystem: 'hosted_pwa', errorCode: 'hosted_cert_failed' }])

  // 5. Cert order still validating after 20 poll budget -> ZERO hosted_cert_failed (normal slow issuance)
  const errPending = await runCase({
    fetchImpl: async (url) => {
      const p = new URL(url).pathname
      if (p === '/api/v1/hosted-pwa/assignment') {
        return Response.json({
          ok: true,
          data: {
            enabled: true,
            mode: 'tls-passthrough',
            routeId: 'route-slow',
            fqdn: 'slow.example.test',
            homeRelayId: 'edge-1',
            leaseUntil: Date.now() + 3600_000,
          },
        })
      }
      if (p === '/api/v1/hosted-pwa/certificate-orders' || p.startsWith('/api/v1/hosted-pwa/certificate-orders/')) {
        return Response.json({
          ok: true,
          data: {
            order: {
              orderId: 'ord-slow',
              routeId: 'route-slow',
              fqdn: 'slow.example.test',
              status: 'validating',
              certId: null,
              certPem: null,
              expiresAt: null,
            },
          },
        })
      }
      return Response.json({ ok: true })
    },
  })
  assert.deepEqual(errPending, [], 'pending/validating cert past poll budget must not emit hosted_cert_failed')

  // 6. Grant redeem HTTP 503 -> emits gateway_unavailable (503) and returns reason=gateway-unavailable (no bogus invalid-grant)
  const grantHome = fs.mkdtempSync(path.join(os.tmpdir(), 'zr-hosted-grant503-'))
  cleanup.rmTempDir(grantHome)
  const grantErrors = []
  const grantMgr = new HostedPwaManager({
    dshHome: grantHome,
    identity: generatePeerIdentity(),
    getContext: () => ({ gatewayOrigin: 'https://gw.example.test', networkId: 'net-g', relayId: 'edge-1', generation: 1 }),
    getLocalGatewayPort: () => 31234,
    getHostedSecret: () => 'sec',
    fetchImpl: async () => new Response('down', { status: 503 }),
    onTelemetryError: (ev) => grantErrors.push(ev),
  })
  cleanup.add(() => grantMgr.stop())
  const redeemRes = await grantMgr.redeemGrant('tok-123', 'route-g')
  assert.deepEqual(redeemRes, { ok: false, reason: 'gateway-unavailable' })
  assert.deepEqual(grantErrors, [{ subsystem: 'hosted_pwa', errorCode: 'gateway_unavailable', httpStatus: 503 }])

  // 7. Grant redeem fetch network throw -> emits network_error and returns reason=network-error (does NOT reject)
  grantErrors.length = 0
  const grantNetMgr = new HostedPwaManager({
    dshHome: grantHome,
    identity: generatePeerIdentity(),
    getContext: () => ({ gatewayOrigin: 'https://gw.example.test', networkId: 'net-g', relayId: 'edge-1', generation: 1 }),
    getLocalGatewayPort: () => 31234,
    getHostedSecret: () => 'sec',
    fetchImpl: async () => { throw new Error('ECONNRESET') },
    onTelemetryError: (ev) => grantErrors.push(ev),
  })
  cleanup.add(() => grantNetMgr.stop())
  const redeemNetRes = await grantNetMgr.redeemGrant('tok-net', 'route-g')
  assert.deepEqual(redeemNetRes, { ok: false, reason: 'network-error' })
  assert.deepEqual(grantErrors, [{ subsystem: 'hosted_pwa', errorCode: 'network_error' }])

  // 8. Grant redeem body read abort -> emits network_error and returns reason=network-error (does NOT reject)
  grantErrors.length = 0
  const grantBodyMgr = new HostedPwaManager({
    dshHome: grantHome,
    identity: generatePeerIdentity(),
    getContext: () => ({ gatewayOrigin: 'https://gw.example.test', networkId: 'net-g', relayId: 'edge-1', generation: 1 }),
    getLocalGatewayPort: () => 31234,
    getHostedSecret: () => 'sec',
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      json: async () => { throw new Error('aborted body stream') },
    }),
    onTelemetryError: (ev) => grantErrors.push(ev),
  })
  cleanup.add(() => grantBodyMgr.stop())
  const redeemBodyRes = await grantBodyMgr.redeemGrant('tok-body', 'route-g')
  assert.deepEqual(redeemBodyRes, { ok: false, reason: 'network-error' })
  assert.deepEqual(grantErrors, [{ subsystem: 'hosted_pwa', errorCode: 'network_error' }])
})

test('index /_dsh/zen-remote/hosted/redeem-grant returns HTTP 503 on gateway-unavailable/network-error and 403 on invalid-grant', async (t) => {
  const http = require('node:http')
  const index = await import(pathToFileURL(path.join(__dirname, '..', 'lib', 'index.js')).href)
  const { HostedPwaManager } = await import(MANAGER_URL)
  const cleanup = createCleanupStack(t)

  const origRedeem = HostedPwaManager.prototype.redeemGrant
  let nextRedeemResult = { ok: false, reason: 'gateway-unavailable' }
  HostedPwaManager.prototype.redeemGrant = async function () {
    return nextRedeemResult
  }
  cleanup.add(() => { HostedPwaManager.prototype.redeemGrant = origRedeem })

  const prevHome = process.env.DSH_HOME
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'zr-grant-route-'))
  process.env.DSH_HOME = home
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
  cleanup.add(() => {
    for (const stop of effects) { try { stop() } catch {} }
    if (prevHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = prevHome
    fs.rmSync(home, { recursive: true, force: true })
  })

  index.apply(ctx, { role: 'peer' })
  const route = routes.find((r) => r.path === '/_dsh/zen-remote/hosted')
  const gateway = plugins.find((p) => p.module.name === 'dsh-zen-remote-gateway')
  assert.ok(route && gateway)

  const server = http.createServer((req, res) => { void route.handler(req, res) })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  cleanup.add(() => closeServerGracefully(server))
  const port = server.address().port

  const postGrant = (grant) => new Promise((resolve, reject) => {
    const payload = JSON.stringify({ grant, routeId: 'route-1' })
    const req = http.request({
      host: '127.0.0.1',
      port,
      method: 'POST',
      path: `${route.path}/redeem-grant`,
      headers: {
        'content-type': 'application/json',
        'content-length': Buffer.byteLength(payload),
        'x-zen-remote-hosted-secret': gateway.config.hostedSecret,
      },
    }, (res) => {
      const chunks = []
      res.on('data', (c) => chunks.push(c))
      res.on('end', () => resolve({ status: res.statusCode, body: JSON.parse(Buffer.concat(chunks).toString('utf8')) }))
    })
    req.on('error', reject)
    req.end(payload)
  })

  nextRedeemResult = { ok: false, reason: 'gateway-unavailable' }
  const r503a = await postGrant('tok-503')
  assert.equal(r503a.status, 503)
  assert.deepEqual(r503a.body, { ok: false, reason: 'gateway-unavailable' })

  nextRedeemResult = { ok: false, reason: 'network-error' }
  const r503b = await postGrant('tok-net')
  assert.equal(r503b.status, 503)
  assert.deepEqual(r503b.body, { ok: false, reason: 'network-error' })

  nextRedeemResult = { ok: false, reason: 'invalid-grant' }
  const r403 = await postGrant('tok-bad')
  assert.equal(r403.status, 403)
  assert.deepEqual(r403.body, { ok: false, reason: 'invalid-grant' })
})

test('HostedPwaManager R3-1 & R3-2: readiness network failure schedules retry, and FQDN change cert network failure aborts without loading stale old-FQDN cert', async (t) => {
  const { HostedPwaManager } = await import(MANAGER_URL)
  const { generatePeerIdentity } = await import(CRYPTO_URL)
  const cleanup = createCleanupStack(t)

  // R3-1: gateway-tls readiness PUT throws network error -> syncOnce returns null & schedules 300ms retry that succeeds!
  {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'zr-r3-ready-'))
    cleanup.rmTempDir(home)
    let readinessCalls = 0
    const mgr = new HostedPwaManager({
      dshHome: home,
      identity: generatePeerIdentity(),
      getContext: () => ({ gatewayOrigin: 'https://gw.example.test', networkId: 'net-r3', relayId: 'edge-1', generation: 1 }),
      getLocalGatewayPort: () => 31234,
      getHostedSecret: () => 'sec',
      fetchImpl: async (url) => {
        const u = new URL(url)
        if (u.hostname === '127.0.0.1' && u.pathname === '/lan-gate/hosted/reload-cert') {
          return Response.json({ ok: true })
        }
        if (u.pathname === '/api/v1/hosted-pwa/assignment') {
          return Response.json({
            ok: true,
            data: {
              enabled: true,
              mode: 'gateway-tls',
              routeId: 'route-r3',
              generation: 1,
              fqdn: 'r3.example.test',
            },
          })
        }
        if (u.pathname === '/api/v1/hosted-pwa/routes/route-r3/readiness') {
          readinessCalls += 1
          if (readinessCalls === 1) throw new Error('ECONNRESET')
          return Response.json({ ok: true })
        }
        return Response.json({ ok: true })
      },
    })
    cleanup.add(() => mgr.stop())
    const first = await mgr.syncOnce()
    assert.equal(first, null, 'readiness network error must abort syncOnce and schedule retry')
    assert.equal(readinessCalls, 1)
    // Wait for scheduled 300ms retry to run and succeed
    await new Promise((r) => setTimeout(r, 450))
    mgr.stop()
    assert.ok(readinessCalls >= 2, `expected scheduled readiness retry after network error, got ${readinessCalls} call(s)`)
  }

  // R3-2: FQDN changes from old.example.test to new.example.test while a real old-FQDN cert is on disk
  // at ensureHostedKeyMaterial(home)'s exact certPath/metaPath; cert order/poll network failure or HTTP 503
  // must NEVER reload the stale old-FQDN cert or PUT readiness!
  const { ensureHostedKeyMaterial } = await import(CSR_URL)
  for (const failStage of ['order', 'poll', 'order-503']) {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), `zr-r3-fqdn-${failStage}-`))
    cleanup.rmTempDir(home)
    const mat = ensureHostedKeyMaterial(home)
    const oldCertPem = makeTestCert(home, 'old.example.test')
    fs.writeFileSync(mat.certPath, oldCertPem)
    fs.writeFileSync(mat.metaPath, JSON.stringify({
      fqdn: 'old.example.test',
      certId: 'cert-old',
      ariId: null,
      expiresAt: new Date(Date.now() + 60 * 86400_000).toISOString(),
    }))
    const reloadedMat = ensureHostedKeyMaterial(home)
    assert.ok(reloadedMat.certPem !== null, 'fixture must load stale old-FQDN cert from real certPath')
    assert.equal(reloadedMat.fqdn, 'old.example.test', 'fixture must load old FQDN from real metaPath')

    let reloadCalled = 0
    let readinessCalled = 0
    const mgr = new HostedPwaManager({
      dshHome: home,
      identity: generatePeerIdentity(),
      getContext: () => ({ gatewayOrigin: 'https://gw.example.test', networkId: 'net-fqdn', relayId: 'edge-1', generation: 1 }),
      getLocalGatewayPort: () => 31234,
      getHostedSecret: () => 'sec',
      pollIntervalMs: 10,
      fetchImpl: async (url) => {
        const u = new URL(url)
        if (u.hostname === '127.0.0.1' && u.pathname === '/lan-gate/hosted/reload-cert') {
          reloadCalled += 1
          return Response.json({ ok: true })
        }
        if (u.pathname === '/api/v1/hosted-pwa/assignment') {
          return Response.json({
            ok: true,
            data: {
              enabled: true,
              mode: 'tls-passthrough',
              routeId: 'route-new',
              fqdn: 'new.example.test',
              homeRelayId: 'edge-1',
              leaseUntil: Date.now() + 3600_000,
            },
          })
        }
        if (u.pathname === '/api/v1/hosted-pwa/certificate-orders') {
          if (failStage === 'order') throw new Error('ECONNRESET')
          if (failStage === 'order-503') return new Response('gateway unavailable', { status: 503 })
          return Response.json({
            ok: true,
            data: {
              order: {
                orderId: 'ord-r3',
                routeId: 'route-new',
                fqdn: 'new.example.test',
                status: 'validating',
                certId: null,
                certPem: null,
                expiresAt: null,
              },
            },
          })
        }
        if (u.pathname === '/api/v1/hosted-pwa/certificate-orders/ord-r3') {
          throw new Error('ECONNRESET')
        }
        if (u.pathname.endsWith('/readiness')) {
          readinessCalled += 1
          return Response.json({ ok: true })
        }
        return Response.json({ ok: true })
      },
    })
    cleanup.add(() => mgr.stop())
    const out = await mgr.syncOnce()
    mgr.stop()
    if (failStage === 'order' || failStage === 'poll') {
      assert.equal(out, null, `cert ${failStage} network failure must abort syncOnce`)
    }
    assert.equal(reloadCalled, 0, `cert ${failStage} failure must NEVER reload stale old-FQDN cert`)
    assert.equal(readinessCalled, 0, `cert ${failStage} failure must NEVER report ready:true with stale old-FQDN cert`)
  }
})

test('HostedPwaManager structural contract: #peerRequest(T | null) is eliminated and disk certs load exclusively through loadCertMatchingFqdn', async (t) => {
  const managerSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'hosted-pwa', 'manager.ts'), 'utf8')
  assert.equal(
    /#peerRequest\s*(?:<[^>]+>)?\s*\(/.test(managerSrc),
    false,
    'HostedPwaManager must not retain #peerRequest(T | null); all callers must handle discriminated #peerRequestResult<T>() explicitly',
  )
  assert.match(
    managerSrc,
    /\bloadCertMatchingFqdn\s*\(/,
    'HostedPwaManager must load disk certs exclusively through loadCertMatchingFqdn(material, expectedFqdn)',
  )
  assert.equal(
    /\bmaterial\.certPem\b/.test(managerSrc),
    false,
    'HostedPwaManager must not read material.certPem directly (bypassing loadCertMatchingFqdn)',
  )

  const { ensureHostedKeyMaterial, loadCertMatchingFqdn } = await import(CSR_URL)
  assert.equal(typeof loadCertMatchingFqdn, 'function', 'src/hosted-pwa/csr.ts must export loadCertMatchingFqdn')

  const cleanup = createCleanupStack(t)
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'zr-load-cert-fqdn-'))
  cleanup.rmTempDir(home)
  const mat = ensureHostedKeyMaterial(home)
  const oldCertPem = makeTestCert(home, 'old.example.test')
  fs.writeFileSync(mat.certPath, oldCertPem)
  fs.writeFileSync(mat.metaPath, JSON.stringify({
    fqdn: 'old.example.test',
    certId: 'cert-old',
    ariId: null,
    expiresAt: Date.now() + 60 * 86400_000,
  }))

  const loaded = ensureHostedKeyMaterial(home)
  assert.equal(loadCertMatchingFqdn(loaded, 'old.example.test'), oldCertPem)
  assert.equal(loadCertMatchingFqdn(loaded, 'OLD.EXAMPLE.TEST'), oldCertPem)
  assert.equal(loadCertMatchingFqdn(loaded, 'new.example.test'), null, 'mismatched FQDN must be rejected')
  assert.equal(loadCertMatchingFqdn(loaded, 'bold.example.test'), null, 'suffix-spoofed FQDN must be rejected')
  assert.equal(loadCertMatchingFqdn({ certPem: oldCertPem, fqdn: 'new.example.test' }, 'new.example.test'), null, 'X509 SAN mismatch must be rejected even if meta.fqdn was tampered')
  assert.equal(loadCertMatchingFqdn({ certPem: oldCertPem, fqdn: null }, 'old.example.test'), null, 'missing meta.fqdn must be rejected')
  assert.equal(loadCertMatchingFqdn({ certPem: null, fqdn: 'old.example.test' }, 'old.example.test'), null, 'missing certPem must be rejected')
  assert.equal(loadCertMatchingFqdn({ certPem: '-----BEGIN CERTIFICATE-----\ncorrupt\n-----END CERTIFICATE-----\n', fqdn: 'old.example.test' }, 'old.example.test'), null, 'corrupt PEM must be rejected')
})

test('HostedPwaManager exhaustive failure-mode matrix: (network throw | json abort | HTTP 503 | HTTP 400) x (assignment | cert-order | cert-poll | readiness | redeem-grant)', async (t) => {
  const { HostedPwaManager } = await import(MANAGER_URL)
  const { ensureHostedKeyMaterial } = await import(CSR_URL)
  const { generatePeerIdentity } = await import(CRYPTO_URL)
  const cleanup = createCleanupStack(t)

  const certDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zr-matrix-certs-'))
  cleanup.rmTempDir(certDir)
  const oldCertPem = makeTestCert(certDir, 'old.example.test')
  const newCertPem = makeTestCert(certDir, 'new.example.test')

  const failureModes = [
    {
      name: 'network-throw',
      respond: async () => { throw new Error('ECONNRESET') },
      expectedTelemetry: (endpoint) => [{ subsystem: 'hosted_pwa', errorCode: 'network_error' }],
      expectedRedeemReason: 'network-error',
    },
    {
      name: 'json-abort',
      respond: async () => ({
        ok: true,
        status: 200,
        json: async () => { throw new Error('aborted body stream') },
      }),
      expectedTelemetry: () => [{ subsystem: 'hosted_pwa', errorCode: 'network_error' }],
      expectedRedeemReason: 'network-error',
    },
    {
      name: 'http-503',
      respond: async () => new Response('gateway unavailable', { status: 503 }),
      expectedTelemetry: () => [{ subsystem: 'hosted_pwa', errorCode: 'gateway_unavailable', httpStatus: 503 }],
      expectedRedeemReason: 'gateway-unavailable',
    },
    {
      name: 'http-400',
      respond: async () => new Response('bad request', { status: 400 }),
      expectedTelemetry: (endpoint) => (
        endpoint === 'cert-order' || endpoint === 'cert-poll'
          ? [{ subsystem: 'hosted_pwa', errorCode: 'hosted_cert_failed' }]
          : []
      ),
      expectedRedeemReason: 'invalid-grant',
    },
  ]

  const endpoints = ['assignment', 'cert-order', 'cert-poll', 'readiness-gateway-tls', 'readiness-passthrough', 'redeem-grant']

  const origSetTimeout = globalThis.setTimeout
  for (const mode of failureModes) {
    for (const endpoint of endpoints) {
      const home = fs.mkdtempSync(path.join(os.tmpdir(), `zr-mtx-${endpoint}-${mode.name}-`))
      cleanup.rmTempDir(home)
      // Pre-seed a real stale old-FQDN cert at ensureHostedKeyMaterial(home)'s real certPath/metaPath
      const mat = ensureHostedKeyMaterial(home)
      fs.writeFileSync(mat.certPath, oldCertPem)
      fs.writeFileSync(mat.metaPath, JSON.stringify({
        fqdn: 'old.example.test',
        certId: 'cert-old',
        ariId: 'ari-old',
        expiresAt: Date.now() + 60 * 86400_000,
      }))

      const telemetry = []
      const reloadCalls = []
      let readinessCalls = 0
      const retryDelays = []

      const mgr = new HostedPwaManager({
        dshHome: home,
        identity: generatePeerIdentity(),
        getContext: () => ({ gatewayOrigin: 'https://gw.example.test', networkId: 'net-mtx', relayId: 'edge-1', generation: 1 }),
        getLocalGatewayPort: () => 31234,
        getHostedSecret: () => 'sec',
        pollIntervalMs: 10,
        onTelemetryError: (ev) => telemetry.push(ev),
        fetchImpl: async (url, init) => {
          const u = new URL(url)
          if (u.hostname === '127.0.0.1' && u.pathname === '/lan-gate/hosted/reload-cert') {
            reloadCalls.push(JSON.parse(init.body))
            return Response.json({ ok: true })
          }
          if (u.pathname === '/api/v1/hosted-pwa/assignment') {
            if (endpoint === 'assignment') return mode.respond()
            const isGatewayTls = endpoint === 'readiness-gateway-tls'
            return Response.json({
              ok: true,
              data: {
                enabled: true,
                mode: isGatewayTls ? 'gateway-tls' : 'tls-passthrough',
                routeId: 'route-mtx',
                generation: 1,
                fqdn: 'new.example.test',
                homeRelayId: 'edge-1',
                leaseUntil: Date.now() + 3600_000,
              },
            })
          }
          if (u.pathname === '/api/v1/hosted-pwa/certificate-orders') {
            if (endpoint === 'cert-order') return mode.respond()
            if (endpoint === 'cert-poll') {
              return Response.json({
                ok: true,
                data: {
                  order: {
                    orderId: 'ord-mtx',
                    routeId: 'route-mtx',
                    fqdn: 'new.example.test',
                    status: 'validating',
                    certId: null,
                    certPem: null,
                    expiresAt: null,
                  },
                },
              })
            }
            return Response.json({
              ok: true,
              data: {
                order: {
                  orderId: 'ord-mtx-ready',
                  routeId: 'route-mtx',
                  fqdn: 'new.example.test',
                  status: 'ready',
                  certId: 'cert-new',
                  certPem: newCertPem,
                  ariCertId: 'ari-new',
                  expiresAt: Date.now() + 60 * 86400_000,
                  error: null,
                },
              },
            })
          }
          if (u.pathname === '/api/v1/hosted-pwa/certificate-orders/ord-mtx') {
            if (endpoint === 'cert-poll') return mode.respond()
          }
          if (u.pathname === '/api/v1/hosted-pwa/routes/route-mtx/readiness') {
            readinessCalls += 1
            if (endpoint === 'readiness-gateway-tls' || endpoint === 'readiness-passthrough') return mode.respond()
            return Response.json({ ok: true })
          }
          if (u.pathname === '/api/v1/hosted-pwa/grants/redeem') {
            if (endpoint === 'redeem-grant') return mode.respond()
          }
          return Response.json({ ok: true })
        },
      })
      cleanup.add(() => mgr.stop())

      const mockTimer = t.mock.method(globalThis, 'setTimeout', (fn, delay, ...args) => {
        if (typeof delay === 'number' && delay >= 300) retryDelays.push(delay)
        return origSetTimeout(fn, delay, ...args)
      })
      try {
        if (endpoint === 'redeem-grant') {
          const res = await mgr.redeemGrant('grant-tok', 'route-mtx')
          assert.deepEqual(
            res,
            { ok: false, reason: mode.expectedRedeemReason },
            `redeem-grant x ${mode.name} must resolve to structured reason=${mode.expectedRedeemReason}`,
          )
          assert.deepEqual(telemetry, mode.expectedTelemetry(endpoint), `redeem-grant x ${mode.name} telemetry`)
        } else {
          const out = await mgr.syncOnce()
          mgr.stop()
          assert.deepEqual(telemetry, mode.expectedTelemetry(endpoint), `${endpoint} x ${mode.name} telemetry`)
          assert.ok(
            retryDelays.includes(300),
            `${endpoint} x ${mode.name} must schedule 300ms retry (recorded delays: ${JSON.stringify(retryDelays)})`,
          )
          if (endpoint === 'assignment' || endpoint === 'readiness-gateway-tls' || endpoint === 'readiness-passthrough') {
            assert.equal(out, null, `${endpoint} x ${mode.name} must return null instead of reporting success`)
          }
          if (endpoint === 'assignment' || endpoint === 'cert-order' || endpoint === 'cert-poll') {
            assert.equal(reloadCalls.length, 0, `${endpoint} x ${mode.name} must NEVER reload stale old-FQDN cert`)
            assert.equal(readinessCalls, 0, `${endpoint} x ${mode.name} must NEVER PUT readiness with stale old-FQDN cert`)
          } else if (endpoint === 'readiness-passthrough') {
            assert.equal(reloadCalls.length, 1, 'readiness-passthrough reloads freshly issued new-FQDN cert before readiness PUT')
            assert.equal(reloadCalls[0].certPem, newCertPem, 'must reload new-FQDN cert, never stale old-FQDN cert')
            assert.equal(readinessCalls, 1)
          } else if (endpoint === 'readiness-gateway-tls') {
            assert.equal(reloadCalls.length, 1)
            assert.equal(readinessCalls, 1)
          }
        }
      } finally {
        mgr.stop()
        mockTimer.mock.restore()
      }
    }
  }
})
