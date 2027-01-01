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
const { waitFor } = require('./helpers/wait.cjs')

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

test('HostedPwaManager: handles hosted_route_limit_reached, disabled_by_user teardown, and legacy 403 HOSTED_ROUTE_LIMIT_REACHED without retry storms', async (t) => {
  const { HostedPwaManager } = await import(MANAGER_URL)
  const { parseHostedPwaGuidance } = await import(GUIDANCE_URL)
  const { generatePeerIdentity } = await import(CRYPTO_URL)
  const cleanup = createCleanupStack(t)

  const parsedCounts = parseHostedPwaGuidance({
    mode: 'tls-passthrough',
    status: 'disabled',
    reason: 'hosted_route_limit_reached',
    hostedRoutesUsed: 2,
    hostedRoutesLimit: 1,
  })
  assert.equal(parsedCounts.hostedRoutesUsed, 2)
  assert.equal(parsedCounts.hostedRoutesLimit, 1)

  const parsedInvalidCounts = parseHostedPwaGuidance({
    mode: 'tls-passthrough',
    status: 'disabled',
    reason: 'hosted_route_limit_reached',
    hostedRoutesUsed: -1,
    hostedRoutesLimit: 1.5,
  })
  assert.equal(parsedInvalidCounts.hostedRoutesUsed, null)
  assert.equal(parsedInvalidCounts.hostedRoutesLimit, null)

  const origSetTimeout = globalThis.setTimeout

  // 1. 200 { enabled: false, reason: 'hosted_route_limit_reached', hostedRoutesUsed: 1, hostedRoutesLimit: 1 } -> 1 request, 0 retries, emits counts + console URL
  {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'zr-limit-200-'))
    cleanup.rmTempDir(home)
    let assignmentCalls = 0
    const reloadCalls = []
    const guidances = []
    const retryDelays = []

    const mgr = new HostedPwaManager({
      dshHome: home,
      identity: generatePeerIdentity(),
      getContext: () => ({ gatewayOrigin: 'https://gw.example.test', networkId: 'net-limit', relayId: 'edge-1', generation: 1 }),
      getLocalGatewayPort: () => 31234,
      getHostedSecret: () => 'sec',
      onGuidance: (g) => guidances.push(g),
      fetchImpl: async (url, init) => {
        const u = new URL(url)
        if (u.hostname === '127.0.0.1' && u.pathname === '/lan-gate/hosted/reload-cert') {
          reloadCalls.push(JSON.parse(init.body))
          return Response.json({ ok: true })
        }
        if (u.pathname === '/api/v1/hosted-pwa/assignment') {
          assignmentCalls += 1
          return Response.json({
            ok: true,
            data: {
              enabled: false,
              status: 'disabled',
              reason: 'hosted_route_limit_reached',
              hostedRoutesUsed: 1,
              hostedRoutesLimit: 1,
              gatewayConsoleUrl: 'https://gw.example.test/networks/net-limit',
            },
          })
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
      const out = await mgr.syncOnce()
      assert.equal(assignmentCalls, 1)
      assert.deepEqual(retryDelays, [], '200 hosted_route_limit_reached must schedule zero retries')
      assert.equal(reloadCalls.length, 0, 'no prior route was loaded so reload-cert clear is unnecessary')
      assert.equal(out?.enabled, false)
      assert.equal(out?.reason, 'hosted_route_limit_reached')
      assert.equal(guidances.length, 1)
      assert.equal(guidances[0].status, 'disabled')
      assert.equal(guidances[0].reason, 'hosted_route_limit_reached')
      assert.equal(guidances[0].hostedRoutesUsed, 1)
      assert.equal(guidances[0].hostedRoutesLimit, 1)
      assert.equal(guidances[0].gatewayConsoleUrl, 'https://gw.example.test/networks/net-limit')
    } finally {
      mgr.stop()
      mockTimer.mock.restore()
    }
  }

  // 2. Active route -> 200 { enabled: false, reason: 'disabled_by_user' } clears local route once, preserves disabled assignment, schedules zero retries
  {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'zr-disabled-user-'))
    cleanup.rmTempDir(home)
    let phase = 'enabled'
    const reloadCalls = []
    const guidances = []
    const retryDelays = []

    const mgr = new HostedPwaManager({
      dshHome: home,
      identity: generatePeerIdentity(),
      getContext: () => ({ gatewayOrigin: 'https://gw.example.test', networkId: 'net-user', relayId: 'edge-1', generation: 1 }),
      getLocalGatewayPort: () => 31235,
      getHostedSecret: () => 'sec',
      allowedModes: ['gateway-tls'],
      onGuidance: (g) => guidances.push(g),
      fetchImpl: async (url, init) => {
        const u = new URL(url)
        if (u.hostname === '127.0.0.1' && u.pathname === '/lan-gate/hosted/reload-cert') {
          reloadCalls.push(JSON.parse(init.body))
          return Response.json({ ok: true })
        }
        if (u.pathname === '/api/v1/hosted-pwa/assignment') {
          if (phase === 'enabled') {
            return Response.json({
              ok: true,
              data: {
                enabled: true,
                mode: 'gateway-tls',
                routeId: 'route-active-1',
                generation: 1,
                fqdn: 'dev.gw.example.test',
                publicUrl: 'https://dev.gw.example.test',
              },
            })
          }
          return Response.json({
            ok: true,
            data: {
              enabled: false,
              reason: 'disabled_by_user',
              gatewayConsoleUrl: 'https://gw.example.test',
            },
          })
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
      const first = await mgr.syncOnce()
      assert.equal(first?.enabled, true)
      assert.equal(reloadCalls.length, 1)
      assert.equal(reloadCalls[0].routeId, 'route-active-1')

      phase = 'disabled'
      const second = await mgr.syncOnce()
      assert.equal(second?.enabled, false)
      assert.equal(second?.reason, 'disabled_by_user')
      assert.equal(mgr.assignment?.enabled, false)
      assert.equal(mgr.assignment?.reason, 'disabled_by_user')
      assert.equal(reloadCalls.length, 2, 'disabling an active route must clear local route immediately')
      assert.deepEqual(reloadCalls[1], { clear: true })
      assert.deepEqual(retryDelays, [])
      assert.equal(guidances.at(-1)?.status, 'disabled')
      assert.equal(guidances.at(-1)?.reason, 'disabled_by_user')
      assert.equal(guidances.at(-1)?.gatewayConsoleUrl, 'https://gw.example.test')

      // Repeated disabled sync is idempotent and does not spam clearLocalRoute()
      await mgr.syncOnce()
      assert.equal(reloadCalls.length, 2)
      assert.deepEqual(retryDelays, [])
    } finally {
      mgr.stop()
      mockTimer.mock.restore()
    }
  }

  // 3. Legacy 403 HOSTED_ROUTE_LIMIT_REACHED -> 1 request, 0 retries, clears active route, emits guidance (while other 403s still retry)
  {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'zr-legacy-403-'))
    cleanup.rmTempDir(home)
    let mode = 'enabled'
    let assignmentCalls = 0
    const reloadCalls = []
    const guidances = []
    const retryDelays = []

    const mgr = new HostedPwaManager({
      dshHome: home,
      identity: generatePeerIdentity(),
      getContext: () => ({ gatewayOrigin: 'https://legacy-gw.example.test', networkId: 'net-legacy', relayId: 'edge-1', generation: 1 }),
      getLocalGatewayPort: () => 31236,
      getHostedSecret: () => 'sec',
      onGuidance: (g) => guidances.push(g),
      fetchImpl: async (url, init) => {
        const u = new URL(url)
        if (u.hostname === '127.0.0.1' && u.pathname === '/lan-gate/hosted/reload-cert') {
          reloadCalls.push(JSON.parse(init.body))
          return Response.json({ ok: true })
        }
        if (u.pathname === '/api/v1/hosted-pwa/assignment') {
          assignmentCalls += 1
          if (mode === 'enabled') {
            return Response.json({
              ok: true,
              data: {
                enabled: true,
                mode: 'gateway-tls',
                routeId: 'route-legacy-1',
                generation: 1,
                fqdn: 'dev.legacy-gw.example.test',
                publicUrl: 'https://dev.legacy-gw.example.test',
              },
            })
          }
          if (mode === 'limit-403') {
            return Response.json(
              { ok: false, error: { code: 'HOSTED_ROUTE_LIMIT_REACHED', message: 'limit reached' } },
              { status: 403 },
            )
          }
          return Response.json(
            { ok: false, error: { code: 'FORBIDDEN_OTHER' } },
            { status: 403 },
          )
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
      await mgr.syncOnce()
      assert.equal(reloadCalls.length, 1)

      mode = 'limit-403'
      assignmentCalls = 0
      const limitOut = await mgr.syncOnce()
      assert.equal(assignmentCalls, 1)
      assert.deepEqual(retryDelays, [], 'legacy 403 HOSTED_ROUTE_LIMIT_REACHED must stop retry storm')
      assert.equal(reloadCalls.length, 2)
      assert.deepEqual(reloadCalls[1], { clear: true })
      assert.equal(limitOut?.enabled, false)
      assert.equal(limitOut?.reason, 'hosted_route_limit_reached')
      assert.equal(guidances.at(-1)?.status, 'disabled')
      assert.equal(guidances.at(-1)?.reason, 'hosted_route_limit_reached')
      assert.equal(guidances.at(-1)?.gatewayConsoleUrl, 'https://legacy-gw.example.test')
      assert.equal(guidances.at(-1)?.hostedRoutesUsed, null)
      assert.equal(guidances.at(-1)?.hostedRoutesLimit, null)

      mode = 'other-403'
      const otherOut = await mgr.syncOnce()
      assert.equal(otherOut, null)
      assert.ok(retryDelays.includes(300), 'unrelated 403 responses keep retry backoff behavior')
    } finally {
      mgr.stop()
      mockTimer.mock.restore()
    }
  }
})

test('MF-1: same-network syncNow() mid-fetch and during clear coalesces into a trailing resync', async (t) => {
  const { HostedPwaManager } = await import(MANAGER_URL)
  const { generatePeerIdentity } = await import(CRYPTO_URL)
  const cleanup = createCleanupStack(t)

  // 1. limit -> restore mid-fetch on identical (gatewayOrigin, networkId, relayId, generation)
  {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'zr-mf1-limit-restore-'))
    cleanup.rmTempDir(home)
    const firstFetchGate = Promise.withResolvers()
    const firstFetchStarted = Promise.withResolvers()
    let assignmentCalls = 0
    const reloadCalls = []
    const guidances = []

    const mgr = new HostedPwaManager({
      dshHome: home,
      identity: generatePeerIdentity(),
      getContext: () => ({ gatewayOrigin: 'https://gw.example.test', networkId: 'net-1', relayId: 'edge-1', generation: 1 }),
      getLocalGatewayPort: () => 31301,
      getHostedSecret: () => 'sec',
      allowedModes: ['gateway-tls'],
      onGuidance: (g) => guidances.push(g),
      fetchImpl: async (url, init) => {
        const u = new URL(url)
        if (u.hostname === '127.0.0.1' && u.pathname === '/lan-gate/hosted/reload-cert') {
          reloadCalls.push(JSON.parse(init.body))
          return Response.json({ ok: true })
        }
        if (u.pathname === '/api/v1/hosted-pwa/assignment') {
          assignmentCalls += 1
          if (assignmentCalls === 1) {
            firstFetchStarted.resolve()
            await firstFetchGate.promise
            return Response.json({
              ok: true,
              data: {
                enabled: false,
                mode: 'gateway-tls',
                status: 'disabled',
                reason: 'hosted_route_limit_reached',
                hostedRoutesUsed: 1,
                hostedRoutesLimit: 1,
              },
            })
          }
          return Response.json({
            ok: true,
            data: {
              enabled: true,
              mode: 'gateway-tls',
              status: 'ready',
              routeId: 'route-restored',
              generation: 2,
              fqdn: 'dev.gw.example.test',
              publicUrl: 'https://dev.gw.example.test',
            },
          })
        }
        return Response.json({ ok: true })
      },
    })
    cleanup.add(() => mgr.stop())

    const p1 = mgr.syncOnce()
    await firstFetchStarted.promise
    // Multiple same-network syncNow() calls coalesce into one trailing resync.
    await mgr.syncNow()
    await mgr.syncNow()
    firstFetchGate.resolve()
    await p1
    await waitFor(() => reloadCalls.length === 1 && mgr.assignment?.enabled === true, 'restored route reload')

    assert.equal(assignmentCalls, 2, 'coalesced trailing sync must run exactly once')
    assert.equal(reloadCalls[0].routeId, 'route-restored')
    assert.equal(guidances.at(-1)?.status, 'ready')
    assert.equal(guidances.at(-1)?.networkId, 'net-1')
  }

  // 2. ready -> disabled mid-fetch: stale ready response is not applied; trailing sync clears active route
  {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'zr-mf1-ready-disabled-'))
    cleanup.rmTempDir(home)
    const secondFetchGate = Promise.withResolvers()
    const secondFetchStarted = Promise.withResolvers()
    let assignmentCalls = 0
    const reloadCalls = []
    const guidances = []

    const mgr = new HostedPwaManager({
      dshHome: home,
      identity: generatePeerIdentity(),
      getContext: () => ({ gatewayOrigin: 'https://gw.example.test', networkId: 'net-2', relayId: 'edge-1', generation: 1 }),
      getLocalGatewayPort: () => 31302,
      getHostedSecret: () => 'sec',
      allowedModes: ['gateway-tls'],
      onGuidance: (g) => guidances.push(g),
      fetchImpl: async (url, init) => {
        const u = new URL(url)
        if (u.hostname === '127.0.0.1' && u.pathname === '/lan-gate/hosted/reload-cert') {
          reloadCalls.push(JSON.parse(init.body))
          return Response.json({ ok: true })
        }
        if (u.pathname === '/api/v1/hosted-pwa/assignment') {
          assignmentCalls += 1
          if (assignmentCalls === 1) {
            return Response.json({
              ok: true,
              data: {
                enabled: true,
                mode: 'gateway-tls',
                status: 'ready',
                routeId: 'route-initial',
                generation: 1,
                fqdn: 'dev2.gw.example.test',
                publicUrl: 'https://dev2.gw.example.test',
              },
            })
          }
          if (assignmentCalls === 2) {
            secondFetchStarted.resolve()
            await secondFetchGate.promise
            return Response.json({
              ok: true,
              data: {
                enabled: true,
                mode: 'gateway-tls',
                status: 'ready',
                routeId: 'route-stale',
                generation: 2,
                fqdn: 'dev2.gw.example.test',
                publicUrl: 'https://dev2.gw.example.test',
              },
            })
          }
          return Response.json({
            ok: true,
            data: {
              enabled: false,
              mode: 'gateway-tls',
              status: 'disabled',
              reason: 'disabled_by_user',
            },
          })
        }
        return Response.json({ ok: true })
      },
    })
    cleanup.add(() => mgr.stop())

    await mgr.syncOnce()
    assert.equal(reloadCalls.length, 1)

    const p2 = mgr.syncOnce()
    await secondFetchStarted.promise
    await mgr.syncNow()
    secondFetchGate.resolve()
    await p2
    await waitFor(() => reloadCalls.length === 2 && mgr.assignment?.enabled === false, 'trailing disabled clear')

    assert.equal(assignmentCalls, 3)
    assert.deepEqual(reloadCalls[1], { clear: true })
    assert.equal(reloadCalls.some((c) => c.routeId === 'route-stale'), false, 'stale mid-fetch ready response must not reload')
    assert.equal(guidances.at(-1)?.reason, 'disabled_by_user')
  }

  // 3. restore during clear (both inside disabled sync and during standalone clearLocalRoute)
  {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'zr-mf1-restore-clear-'))
    cleanup.rmTempDir(home)
    let clearGate = null
    let clearStarted = null
    let phase = 'enabled'
    const reloadCalls = []

    const mgr = new HostedPwaManager({
      dshHome: home,
      identity: generatePeerIdentity(),
      getContext: () => ({ gatewayOrigin: 'https://gw.example.test', networkId: 'net-3', relayId: 'edge-1', generation: 1 }),
      getLocalGatewayPort: () => 31303,
      getHostedSecret: () => 'sec',
      allowedModes: ['gateway-tls'],
      fetchImpl: async (url, init) => {
        const u = new URL(url)
        if (u.hostname === '127.0.0.1' && u.pathname === '/lan-gate/hosted/reload-cert') {
          const body = JSON.parse(init.body)
          if (body.clear === true && clearGate !== null) {
            clearStarted.resolve()
            await clearGate.promise
          }
          reloadCalls.push(body)
          return Response.json({ ok: true })
        }
        if (u.pathname === '/api/v1/hosted-pwa/assignment') {
          if (phase === 'disabled') {
            return Response.json({
              ok: true,
              data: { enabled: false, mode: 'gateway-tls', status: 'disabled', reason: 'disabled_by_user' },
            })
          }
          return Response.json({
            ok: true,
            data: {
              enabled: true,
              mode: 'gateway-tls',
              status: 'ready',
              routeId: 'route-clear-test',
              generation: 3,
              fqdn: 'dev3.gw.example.test',
              publicUrl: 'https://dev3.gw.example.test',
            },
          })
        }
        return Response.json({ ok: true })
      },
    })
    cleanup.add(() => mgr.stop())

    await mgr.syncOnce()
    assert.equal(reloadCalls.length, 1)

    // 3a: syncNow() arrives while disabled sync is awaiting clearLocalRoute()
    phase = 'disabled'
    clearGate = Promise.withResolvers()
    clearStarted = Promise.withResolvers()
    const pDisable = mgr.syncOnce()
    await clearStarted.promise
    phase = 'enabled'
    await mgr.syncNow()
    clearGate.resolve()
    await pDisable
    await waitFor(() => reloadCalls.length === 3 && mgr.assignment?.enabled === true, 'restore after in-sync clear')
    assert.deepEqual(reloadCalls[1], { clear: true })
    assert.equal(reloadCalls[2].routeId, 'route-clear-test')

    // 3b: syncNow() arrives during standalone clearLocalRoute()
    clearGate = Promise.withResolvers()
    clearStarted = Promise.withResolvers()
    const pStandaloneClear = mgr.clearLocalRoute()
    await clearStarted.promise
    await mgr.syncNow()
    clearGate.resolve()
    await pStandaloneClear
    await waitFor(() => reloadCalls.length === 5 && mgr.assignment?.enabled === true, 'restore after standalone clear')
    assert.deepEqual(reloadCalls[3], { clear: true })
    assert.equal(reloadCalls[4].routeId, 'route-clear-test')
  }
})

test('MF-3/MF-4/MF-5/MF-6/MF-9: active guard, failed clear bounded retry, ARI isolation, in-flight cert epoch, and publicUrl scheme guard', async (t) => {
  const { HostedPwaManager } = await import(MANAGER_URL)
  const { ensureHostedKeyMaterial } = await import(CSR_URL)
  const { generatePeerIdentity } = await import(CRYPTO_URL)
  const cleanup = createCleanupStack(t)

  // MF-3: inactive manager guard blocks delayed timer & local gateway mutation
  {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'zr-mf3-guard-'))
    cleanup.rmTempDir(home)
    let isActive = true
    let gatewayOrigin = 'https://self.example.test'
    let assignmentCalls = 0
    const reloadCalls = []

    const mgr = new HostedPwaManager({
      dshHome: home,
      identity: generatePeerIdentity(),
      getContext: () => ({ gatewayOrigin, networkId: 'net-a', relayId: null, generation: undefined }),
      getLocalGatewayPort: () => 31310,
      getHostedSecret: () => 'sec',
      disallowedGatewayOrigin: 'https://official.example.test',
      allowedModes: ['gateway-tls'],
      isActive: () => isActive,
      fetchImpl: async (url, init) => {
        const u = new URL(url)
        if (u.hostname === '127.0.0.1' && u.pathname === '/lan-gate/hosted/reload-cert') {
          reloadCalls.push(JSON.parse(init.body))
          return Response.json({ ok: true })
        }
        if (u.pathname === '/api/v1/hosted-pwa/assignment') {
          assignmentCalls += 1
          return Response.json({
            ok: true,
            data: {
              enabled: true,
              mode: 'gateway-tls',
              routeId: 'r-self',
              generation: 1,
              fqdn: 'self.example.test',
              publicUrl: 'https://self.example.test',
            },
          })
        }
        return Response.json({ ok: true })
      },
    })
    cleanup.add(() => mgr.stop())

    await mgr.syncOnce()
    assert.equal(reloadCalls.length, 1)

    // Switch active manager & gateway origin; inactive manager must neither fetch nor clear local gateway.
    isActive = false
    gatewayOrigin = 'https://official.example.test'
    assert.equal(await mgr.syncOnce(), null)
    assert.equal(await mgr.clearLocalRoute(), false)
    assert.equal(assignmentCalls, 1)
    assert.equal(reloadCalls.length, 1)

    // Explicit handoff force clear still works cleanly when orchestrated by coordinator.
    assert.equal(await mgr.clearLocalRoute({ force: true }), true)
    assert.equal(reloadCalls.length, 2)
    assert.deepEqual(reloadCalls[1], { clear: true })
  }

  // MF-4: failed clearLocalRoute() retains pendingClear, publishes guidance immediately, retries clear-only with bounded cap, recovers on notifyLocalGatewayReady()
  {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'zr-mf4-clear-retry-'))
    cleanup.rmTempDir(home)
    let phase = 'enabled'
    let clearShouldFail = true
    let assignmentCalls = 0
    let clearCalls = 0
    const guidances = []

    const mgr = new HostedPwaManager({
      dshHome: home,
      identity: generatePeerIdentity(),
      getContext: () => ({ gatewayOrigin: 'https://gw.example.test', networkId: 'net-clear', relayId: null, generation: undefined }),
      getLocalGatewayPort: () => 31311,
      getHostedSecret: () => 'sec',
      allowedModes: ['gateway-tls'],
      clearRetryDelayMs: 15,
      onGuidance: (g) => guidances.push(g),
      fetchImpl: async (url, init) => {
        const u = new URL(url)
        if (u.hostname === '127.0.0.1' && u.pathname === '/lan-gate/hosted/reload-cert') {
          const body = JSON.parse(init.body)
          if (body.clear === true) {
            clearCalls += 1
            if (clearShouldFail) return Response.json({ ok: false }, { status: 500 })
          }
          return Response.json({ ok: true })
        }
        if (u.pathname === '/api/v1/hosted-pwa/assignment') {
          assignmentCalls += 1
          if (phase === 'enabled') {
            return Response.json({
              ok: true,
              data: {
                enabled: true,
                mode: 'gateway-tls',
                routeId: 'r-clear',
                generation: 1,
                fqdn: 'dev.gw.example.test',
                publicUrl: 'https://dev.gw.example.test',
              },
            })
          }
          return Response.json({
            ok: true,
            data: {
              enabled: false,
              mode: 'gateway-tls',
              status: 'disabled',
              reason: 'disabled_by_user',
            },
          })
        }
        return Response.json({ ok: true })
      },
    })
    cleanup.add(() => mgr.stop())

    await mgr.syncOnce()
    assert.equal(assignmentCalls, 1)

    phase = 'disabled'
    await mgr.syncOnce()
    // Immediate guidance published despite clear failure.
    assert.equal(guidances.at(-1)?.reason, 'disabled_by_user')
    assert.equal(guidances.at(-1)?.networkId, 'net-clear')
    assert.equal(mgr.hasPendingClear, true, 'failed clear must retain pendingClear')
    assert.equal(mgr.assignment?.enabled, true, 'failed clear must not prematurely clear #lastAssignment')
    assert.equal(assignmentCalls, 2, 'must not trigger assignment retry storm')

    // Wait for bounded clear-only retries to complete (1 initial + 5 bounded retries = 6).
    await waitFor(() => clearCalls >= 6, 'bounded clear retries', 2500)
    await new Promise((r) => setTimeout(r, 80))
    assert.equal(clearCalls, 6, 'clear retries must be bounded (1 initial + 5 retries)')
    assert.equal(assignmentCalls, 2, 'bounded clear retries must NEVER re-fetch assignment')
    assert.equal(mgr.hasPendingClear, true)

    // Local gateway recovers -> notifyLocalGatewayReady() clears pending route.
    clearShouldFail = false
    mgr.notifyLocalGatewayReady()
    await waitFor(() => !mgr.hasPendingClear, 'pendingClear resolved on gateway recovery', 2500)
    assert.equal(clearCalls, 7)
    assert.equal(mgr.assignment?.enabled, false)
    assert.equal(mgr.assignment?.reason, 'disabled_by_user')
    assert.equal(assignmentCalls, 2)
  }

  // MF-5: mid-request network switch suppresses stale Network A guidance emission
  {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'zr-mf5-stale-emit-'))
    cleanup.rmTempDir(home)
    let currentNet = 'net-A'
    const gate = Promise.withResolvers()
    const started = Promise.withResolvers()
    const guidances = []

    const mgr = new HostedPwaManager({
      dshHome: home,
      identity: generatePeerIdentity(),
      getContext: () => ({ gatewayOrigin: 'https://gw.example.test', networkId: currentNet, relayId: null, generation: undefined }),
      getLocalGatewayPort: () => 31312,
      getHostedSecret: () => 'sec',
      allowedModes: ['gateway-tls'],
      onGuidance: (g) => guidances.push(g),
      fetchImpl: async (url) => {
        const u = new URL(url)
        if (u.pathname === '/api/v1/hosted-pwa/assignment') {
          started.resolve()
          await gate.promise
          return Response.json({
            ok: true,
            data: { enabled: false, mode: 'gateway-tls', status: 'disabled', reason: 'disabled_by_user' },
          })
        }
        return Response.json({ ok: true })
      },
    })
    cleanup.add(() => mgr.stop())

    const p = mgr.syncOnce()
    await started.promise
    currentNet = 'net-B'
    gate.resolve()
    await p
    assert.equal(guidances.length, 0, 'stale Network A guidance must not emit after context switched to Network B')
  }

  // MF-6: Network A -> disabled -> Network B does NOT leak replacesAriId; in-flight issuance after clear does not write back
  {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'zr-mf6-ari-'))
    cleanup.rmTempDir(home)
    const certTemp = fs.mkdtempSync(path.join(os.tmpdir(), 'zr-mf6-certs-'))
    cleanup.rmTempDir(certTemp)
    const identity = generatePeerIdentity()
    const origPubKey = identity.publicKeyHex
    const origPrivKey = identity.privateKeyHex
    const fqdnA = 'd-neta.example.test'
    const fqdnB = 'd-netb.example.test'
    const certPemA = makeTestCert(certTemp, fqdnA)
    const certPemB = makeTestCert(certTemp, fqdnB)

    let currentNet = 'net-A'
    let netAEnabled = true
    const orderBodies = []
    const reloadCalls = []
    let blockOrder = null
    let orderStarted = null

    const mgr = new HostedPwaManager({
      dshHome: home,
      identity,
      getContext: () => ({ gatewayOrigin: 'https://gw.example.test', networkId: currentNet, relayId: 'edge-1', generation: 1 }),
      getLocalGatewayPort: () => 31313,
      getHostedSecret: () => 'sec',
      fetchImpl: async (url, init) => {
        const u = new URL(url)
        if (u.hostname === '127.0.0.1' && u.pathname === '/lan-gate/hosted/reload-cert') {
          reloadCalls.push(JSON.parse(init.body))
          return Response.json({ ok: true })
        }
        if (u.pathname === '/api/v1/hosted-pwa/assignment') {
          if (currentNet === 'net-A' && !netAEnabled) {
            return Response.json({ ok: true, data: { enabled: false, status: 'disabled', reason: 'disabled_by_user' } })
          }
          const isA = currentNet === 'net-A'
          return Response.json({
            ok: true,
            data: {
              enabled: true,
              routeId: isA ? 'route-A' : 'route-B',
              generation: 1,
              fqdn: isA ? fqdnA : fqdnB,
              homeRelayId: 'edge-1',
            },
          })
        }
        if (u.pathname === '/api/v1/hosted-pwa/certificate-orders') {
          const body = JSON.parse(init.body)
          orderBodies.push({ net: currentNet, body })
          if (blockOrder !== null) {
            orderStarted.resolve()
            await blockOrder.promise
          }
          const isA = body.routeId === 'route-A'
          return Response.json({
            ok: true,
            data: {
              order: {
                orderId: isA ? 'ord-A' : 'ord-B',
                routeId: body.routeId,
                fqdn: isA ? fqdnA : fqdnB,
                status: 'ready',
                certId: isA ? 'cert-A' : 'cert-B',
                certPem: isA ? certPemA : certPemB,
                ariCertId: isA ? 'ari-A' : 'ari-B',
                expiresAt: Date.now() + 60 * 86400_000,
                error: null,
              },
            },
          })
        }
        return Response.json({ ok: true })
      },
    })
    cleanup.add(() => mgr.stop())

    // 1. Network A issues cert with ari-A
    await mgr.syncOnce()
    assert.equal(orderBodies.length, 1)
    assert.equal(orderBodies[0].body.replacesAriId, undefined)
    assert.equal(ensureHostedKeyMaterial(home).networkId, 'net-A')
    assert.equal(ensureHostedKeyMaterial(home).routeId, 'route-A')

    // 2. Network A -> disabled -> clears local route and resets ARI state
    netAEnabled = false
    await mgr.syncOnce()
    assert.equal(identity.publicKeyHex, origPubKey, 'node Ed25519 identity must be preserved')
    assert.equal(identity.privateKeyHex, origPrivKey)

    // 3. Switch to Network B -> must NOT send Network A's replacesAriId
    currentNet = 'net-B'
    await mgr.syncOnce()
    assert.equal(orderBodies.length, 2)
    assert.equal(orderBodies[1].net, 'net-B')
    assert.equal(orderBodies[1].body.replacesAriId, undefined, 'Network B must NEVER send Network A replacesAriId')
    assert.equal(ensureHostedKeyMaterial(home).networkId, 'net-B')
    assert.equal(ensureHostedKeyMaterial(home).routeId, 'route-B')

    // 4. In-flight cert issuance for Network C interrupted by clearLocalRoute() must NOT write back
    currentNet = 'net-C'
    await mgr.clearLocalRoute()
    const matBeforeInFlight = ensureHostedKeyMaterial(home)
    const reloadCountBefore = reloadCalls.length
    blockOrder = Promise.withResolvers()
    orderStarted = Promise.withResolvers()
    const pIssuing = mgr.syncOnce()
    await orderStarted.promise
    await mgr.clearLocalRoute()
    blockOrder.resolve()
    await pIssuing
    assert.equal(ensureHostedKeyMaterial(home).networkId, matBeforeInFlight.networkId, 'stale in-flight cert order after clear must not overwrite cert-meta.json')
    assert.equal(reloadCalls.filter((c) => c.networkId === 'net-C').length, 0, 'stale in-flight cert order after clear must not reload-cert')
    assert.ok(reloadCalls.length === reloadCountBefore + 1, 'only the explicit clearLocalRoute call should hit reload-cert')
  }

  // MF-9: HostedPwaManager rejects javascript:/data: publicUrl without calling reload-cert
  {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'zr-mf9-mgr-url-'))
    cleanup.rmTempDir(home)
    const reloadCalls = []
    for (const badUrl of ['javascript:alert(1)', 'data:text/html,<script>alert(1)</script>']) {
      const mgr = new HostedPwaManager({
        dshHome: home,
        identity: generatePeerIdentity(),
        getContext: () => ({ gatewayOrigin: 'https://gw.example.test', networkId: 'net-url', relayId: null, generation: undefined }),
        getLocalGatewayPort: () => 31314,
        getHostedSecret: () => 'sec',
        allowedModes: ['gateway-tls'],
        fetchImpl: async (url, init) => {
          const u = new URL(url)
          if (u.hostname === '127.0.0.1' && u.pathname === '/lan-gate/hosted/reload-cert') {
            reloadCalls.push(JSON.parse(init.body))
            return Response.json({ ok: true })
          }
          if (u.pathname === '/api/v1/hosted-pwa/assignment') {
            return Response.json({
              ok: true,
              data: {
                enabled: true,
                mode: 'gateway-tls',
                routeId: 'r-bad',
                generation: 1,
                fqdn: 'dev.gw.example.test',
                publicUrl: badUrl,
              },
            })
          }
          return Response.json({ ok: true })
        },
      })
      cleanup.add(() => mgr.stop())
      const out = await mgr.syncOnce()
      assert.equal(out, null, `invalid publicUrl ${badUrl} must be rejected`)
    }
    assert.equal(reloadCalls.length, 0, 'poisoned publicUrl must never reach local reload-cert')
  }
})

test('R2 Item 1 (MF-1/MF-4): pending-clear retry completing before in-flight recovery assignment resolves triggers trailing sync and loads restored route', async (t) => {
  const { HostedPwaManager } = await import(MANAGER_URL)
  const { generatePeerIdentity } = await import(CRYPTO_URL)
  const cleanup = createCleanupStack(t)

  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'zr-r2-item1-'))
  cleanup.rmTempDir(home)
  let phase = 'enabled'
  let failClear = true
  let assignmentCalls = 0
  let clearSucceeded = 0
  const reloadCalls = []
  const guidances = []
  const recoveryStarted = Promise.withResolvers()
  const recoveryGate = Promise.withResolvers()

  const mgr = new HostedPwaManager({
    dshHome: home,
    identity: generatePeerIdentity(),
    getContext: () => ({ gatewayOrigin: 'https://gw.example.test', networkId: 'net-r2-1', relayId: null, generation: undefined }),
    getLocalGatewayPort: () => 31401,
    getHostedSecret: () => 'sec',
    allowedModes: ['gateway-tls'],
    clearRetryDelayMs: 20,
    onGuidance: (g) => guidances.push(g),
    fetchImpl: async (url, init) => {
      const u = new URL(url)
      if (u.hostname === '127.0.0.1' && u.pathname === '/lan-gate/hosted/reload-cert') {
        const body = JSON.parse(init.body)
        if (body.clear === true) {
          if (failClear) return Response.json({ ok: false }, { status: 500 })
          reloadCalls.push(body)
          clearSucceeded += 1
          return Response.json({ ok: true })
        }
        reloadCalls.push(body)
        return Response.json({ ok: true })
      }
      if (u.pathname === '/api/v1/hosted-pwa/assignment') {
        assignmentCalls += 1
        if (phase === 'disabled') {
          return Response.json({
            ok: true,
            data: { enabled: false, mode: 'gateway-tls', status: 'disabled', reason: 'disabled_by_user' },
          })
        }
        if (phase === 'recovering') {
          if (assignmentCalls === 3) {
            recoveryStarted.resolve()
            await recoveryGate.promise
          }
          return Response.json({
            ok: true,
            data: {
              enabled: true,
              mode: 'gateway-tls',
              status: 'ready',
              routeId: 'route-restored',
              generation: 2,
              fqdn: 'restored.gw.example.test',
              publicUrl: 'https://restored.gw.example.test',
            },
          })
        }
        return Response.json({
          ok: true,
          data: {
            enabled: true,
            mode: 'gateway-tls',
            status: 'ready',
            routeId: 'route-initial',
            generation: 1,
            fqdn: 'init.gw.example.test',
            publicUrl: 'https://init.gw.example.test',
          },
        })
      }
      return Response.json({ ok: true })
    },
  })
  cleanup.add(() => mgr.stop())

  // 1. Load initial route
  await mgr.syncOnce()
  assert.equal(reloadCalls.length, 1)
  assert.equal(reloadCalls[0].routeId, 'route-initial')

  // 2. Disable arrives, clear fails with 500 -> enters pending-clear timer
  phase = 'disabled'
  await mgr.syncOnce()
  assert.equal(mgr.hasPendingClear, true)

  // 3. Recovery WS triggers syncNow() (in-flight assignment fetch), then pending-clear retry completes BEFORE fetch resolves
  phase = 'recovering'
  const pRecover = mgr.syncNow()
  await recoveryStarted.promise
  failClear = false
  await waitFor(() => clearSucceeded === 1 && !mgr.hasPendingClear, 'pending-clear retry must finish before recovery response resolves', 2000)

  // 4. Now release the invalidated in-flight recovery response -> trailing sync must run and load route-restored
  recoveryGate.resolve()
  await pRecover
  await waitFor(() => reloadCalls.some((c) => c.routeId === 'route-restored') && mgr.assignment?.enabled === true, 'trailing sync loads restored route', 2000)

  assert.equal(clearSucceeded, 1)
  assert.ok(assignmentCalls >= 4, `expected trailing assignment fetch after invalidated recovery, got ${assignmentCalls}`)
  assert.equal(reloadCalls.at(-1)?.routeId, 'route-restored')
  assert.equal(guidances.at(-1)?.status, 'ready')
})

test('R2 Item 2 (MF-2/MF-4): disabled and limit guidance emit immediately before clearLocalRoute resolves, even when recovery arrives mid-clear', async (t) => {
  const { HostedPwaManager } = await import(MANAGER_URL)
  const { generatePeerIdentity } = await import(CRYPTO_URL)
  const cleanup = createCleanupStack(t)

  for (const mode of ['disabled_by_user', 'limit_403']) {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), `zr-r2-item2-${mode}-`))
    cleanup.rmTempDir(home)
    let phase = 'enabled'
    let clearGate = null
    let clearStarted = null
    const reloadCalls = []
    const guidances = []

    const mgr = new HostedPwaManager({
      dshHome: home,
      identity: generatePeerIdentity(),
      getContext: () => ({ gatewayOrigin: 'https://gw.example.test', networkId: 'net-r2-2', relayId: null, generation: undefined }),
      getLocalGatewayPort: () => 31402,
      getHostedSecret: () => 'sec',
      allowedModes: ['gateway-tls'],
      onGuidance: (g) => guidances.push(g),
      fetchImpl: async (url, init) => {
        const u = new URL(url)
        if (u.hostname === '127.0.0.1' && u.pathname === '/lan-gate/hosted/reload-cert') {
          const body = JSON.parse(init.body)
          if (body.clear === true && clearGate !== null) {
            clearStarted.resolve()
            await clearGate.promise
          }
          reloadCalls.push(body)
          return Response.json({ ok: true })
        }
        if (u.pathname === '/api/v1/hosted-pwa/assignment') {
          if (phase === 'disabled') {
            if (mode === 'limit_403') {
              return Response.json({ ok: false, error: { code: 'HOSTED_ROUTE_LIMIT_REACHED' } }, { status: 403 })
            }
            return Response.json({
              ok: true,
              data: { enabled: false, mode: 'gateway-tls', status: 'disabled', reason: 'disabled_by_user' },
            })
          }
          return Response.json({
            ok: true,
            data: {
              enabled: true,
              mode: 'gateway-tls',
              status: 'ready',
              routeId: 'route-item2',
              generation: 1,
              fqdn: 'item2.gw.example.test',
              publicUrl: 'https://item2.gw.example.test',
            },
          })
        }
        return Response.json({ ok: true })
      },
    })
    cleanup.add(() => mgr.stop())

    await mgr.syncOnce()
    assert.deepEqual(guidances.map((g) => g.status), ['ready'])

    phase = 'disabled'
    clearGate = Promise.withResolvers()
    clearStarted = Promise.withResolvers()
    const pDisable = mgr.syncOnce()
    await clearStarted.promise

    // Before clearLocalRoute resolves, disabled guidance must ALREADY have been emitted!
    assert.deepEqual(
      guidances.map((g) => g.status),
      ['ready', 'disabled'],
      `${mode}: onGuidance must emit disabled immediately BEFORE clearLocalRoute resolves`,
    )
    assert.equal(
      guidances[1].reason,
      mode === 'limit_403' ? 'hosted_route_limit_reached' : 'disabled_by_user',
    )

    // Recovery arrives mid-clear
    phase = 'enabled'
    await mgr.syncNow()
    clearGate.resolve()
    await pDisable
    await waitFor(() => reloadCalls.length === 3 && guidances.length === 3, `${mode}: trailing restore after mid-clear recovery`, 2000)

    assert.deepEqual(guidances.map((g) => g.status), ['ready', 'disabled', 'ready'])
    assert.deepEqual(reloadCalls[1], { clear: true })
    assert.equal(reloadCalls[2].routeId, 'route-item2')
  }
})

test('R2 Item 6 (MF-6): legacy cert-meta.json missing networkId/routeId is rejected when scope is expected, and stop() resets all 4 cert/generation fields', async (t) => {
  const { HostedPwaManager } = await import(MANAGER_URL)
  const { ensureHostedKeyMaterial, loadCertMatchingFqdn } = await import(CSR_URL)
  const { generatePeerIdentity } = await import(CRYPTO_URL)
  const cleanup = createCleanupStack(t)

  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'zr-r2-item6-'))
  cleanup.rmTempDir(home)
  const certTemp = fs.mkdtempSync(path.join(os.tmpdir(), 'zr-r2-item6-cert-'))
  cleanup.rmTempDir(certTemp)
  const fqdn = 'shared.example.test'
  const certPem = makeTestCert(certTemp, fqdn)

  // 1. Direct unit checks on loadCertMatchingFqdn with legacy metadata missing networkId/routeId
  const mat = ensureHostedKeyMaterial(home)
  fs.writeFileSync(mat.certPath, certPem)
  fs.writeFileSync(mat.metaPath, JSON.stringify({ fqdn, certId: 'cert-legacy', ariId: 'ari-legacy' }))
  const legacyNoScope = ensureHostedKeyMaterial(home)
  assert.equal(loadCertMatchingFqdn(legacyNoScope, fqdn), certPem, 'FQDN-only check without expectedScope still works')
  assert.equal(loadCertMatchingFqdn(legacyNoScope, fqdn, { networkId: 'net-A', routeId: 'route-A' }), null, 'legacy meta missing networkId & routeId must be rejected')
  assert.equal(loadCertMatchingFqdn({ certPem, fqdn, networkId: 'net-A', routeId: null }, fqdn, { networkId: 'net-A', routeId: 'route-A' }), null, 'matching networkId + missing routeId must be rejected')
  assert.equal(loadCertMatchingFqdn({ certPem, fqdn, networkId: null, routeId: 'route-A' }, fqdn, { networkId: 'net-A', routeId: 'route-A' }), null, 'missing networkId + matching routeId must be rejected')
  assert.equal(loadCertMatchingFqdn({ certPem, fqdn, networkId: 'net-A', routeId: 'route-A' }, fqdn, { networkId: 'net-A', routeId: 'route-A' }), certPem, 'matching networkId & routeId accepted')

  // 2. End-to-end HostedPwaManager rejects legacy cert-meta.json (forces fresh cert order), and stop() resets #lastCertId, #lastAriId, #lastCertScope, #lastEdgeGeneration
  let generation = 1
  const orderBodies = []
  const renewalPaths = []
  const leaseBodies = []
  const mgr = new HostedPwaManager({
    dshHome: home,
    identity: generatePeerIdentity(),
    getContext: () => ({ gatewayOrigin: 'https://gw.example.test', networkId: 'net-A', relayId: 'edge-1', generation }),
    getLocalGatewayPort: () => 31406,
    getHostedSecret: () => 'sec',
    fetchImpl: async (url, init) => {
      const u = new URL(url)
      if (u.hostname === '127.0.0.1' && u.pathname === '/lan-gate/hosted/reload-cert') {
        return Response.json({ ok: true })
      }
      if (u.pathname === '/api/v1/hosted-pwa/assignment') {
        return Response.json({
          ok: true,
          data: {
            enabled: true,
            mode: 'tls-passthrough',
            routeId: 'route-A',
            generation: 1,
            fqdn,
            homeRelayId: 'edge-1',
            leaseUntil: Date.now() + 3600_000,
          },
        })
      }
      if (u.pathname.endsWith('/leases')) {
        leaseBodies.push(JSON.parse(init.body))
        return Response.json({ ok: true })
      }
      if (u.pathname === '/api/v1/hosted-pwa/certificate-orders') {
        orderBodies.push(JSON.parse(init.body))
        return Response.json({
          ok: true,
          data: {
            order: {
              orderId: `ord-${orderBodies.length}`,
              routeId: 'route-A',
              fqdn,
              status: 'ready',
              certId: `cert-${orderBodies.length}`,
              certPem,
              ariCertId: `ari-${orderBodies.length}`,
              expiresAt: Date.now() + 60 * 86400_000,
              error: null,
            },
          },
        })
      }
      if (u.pathname.endsWith('/renewal-info')) {
        renewalPaths.push(u.pathname)
        return Response.json({
          ok: true,
          data: { renewalInfo: { suggestedWindow: { start: new Date(Date.now() + 30 * 86400_000).toISOString(), end: new Date(Date.now() + 31 * 86400_000).toISOString() } } },
        })
      }
      return Response.json({ ok: true })
    },
  })
  cleanup.add(() => mgr.stop())

  // Legacy cert-meta.json without networkId/routeId must NOT be reused -> triggers fresh order #1
  await mgr.syncOnce()
  assert.equal(orderBodies.length, 1, 'legacy cert-meta.json without networkId/routeId must force fresh cert issuance')
  assert.equal(orderBodies[0].replacesAriId, undefined)
  assert.equal(leaseBodies.length, 0)

  // Call stop() -> must reset #lastCertId, #lastAriId, #lastCertScope, #lastEdgeGeneration
  mgr.stop()

  // Strip certId from disk metadata (keeping valid networkId/routeId/cert) and bump generation to 2
  // If stop() did NOT reset #lastEdgeGeneration, generation 1 -> 2 would trigger a lease POST even though homeRelayId === relayId!
  // If stop() did NOT reset #lastCertId, renewal-info for cert-1 would still fire!
  generation = 2
  fs.writeFileSync(mat.metaPath, JSON.stringify({ networkId: 'net-A', routeId: 'route-A', fqdn }))
  await mgr.syncNow()
  assert.equal(leaseBodies.length, 0, 'stop() must reset #lastEdgeGeneration so no spurious lease POST fires on restart')
  assert.equal(renewalPaths.length, 0, 'stop() must reset #lastCertId so no stale renewal-info fires on restart')
  assert.equal(orderBodies.length, 1)

  // Stop again and delete disk cert -> fresh order #2 must NOT send stale replacesAriId ('ari-1')
  mgr.stop()
  fs.rmSync(mat.certPath, { force: true })
  await mgr.syncNow()
  assert.equal(orderBodies.length, 2)
  assert.equal(orderBodies[1].replacesAriId, undefined, 'stop() must reset #lastAriId so restarted sync does not leak stale replacesAriId')
})

test('R3-1 (MF-1/MF-2/MF-4): same-context recovery syncNow() while disabled or 403 limit response is in flight must not swallow disabled revocation or clear', async (t) => {
  const { HostedPwaManager } = await import(MANAGER_URL)
  const { generatePeerIdentity } = await import(CRYPTO_URL)
  const cleanup = createCleanupStack(t)

  for (const mode of ['disabled_by_user', 'limit_403']) {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), `zr-r3-1-${mode}-`))
    cleanup.rmTempDir(home)
    let phase = 'enabled'
    let disableFetchStarted = null
    let disableFetchGate = null
    const guidances = []
    const reloadCalls = []

    const mgr = new HostedPwaManager({
      dshHome: home,
      identity: generatePeerIdentity(),
      getContext: () => ({ gatewayOrigin: 'https://gw.example.test', networkId: 'net-r3-1', relayId: null, generation: undefined }),
      getLocalGatewayPort: () => 31411,
      getHostedSecret: () => 'sec',
      allowedModes: ['gateway-tls'],
      onGuidance: (g) => guidances.push(g),
      fetchImpl: async (url, init) => {
        const u = new URL(url)
        if (u.hostname === '127.0.0.1' && u.pathname === '/lan-gate/hosted/reload-cert') {
          const body = JSON.parse(init.body)
          reloadCalls.push(body)
          return Response.json({ ok: true })
        }
        if (u.pathname === '/api/v1/hosted-pwa/assignment') {
          if (phase === 'disabled') {
            const gate = disableFetchGate
            disableFetchStarted?.resolve()
            if (gate !== null) {
              disableFetchGate = null
              await gate.promise
            }
            if (mode === 'limit_403') {
              return Response.json({ ok: false, error: { code: 'HOSTED_ROUTE_LIMIT_REACHED' } }, { status: 403 })
            }
            return Response.json({
              ok: true,
              data: { enabled: false, mode: 'gateway-tls', status: 'disabled', reason: 'disabled_by_user' },
            })
          }
          return Response.json({
            ok: true,
            data: {
              enabled: true,
              mode: 'gateway-tls',
              status: 'ready',
              routeId: 'route-r3-1',
              generation: 1,
              fqdn: 'r3-1.gw.example.test',
              publicUrl: 'https://r3-1.gw.example.test',
            },
          })
        }
        return Response.json({ ok: true })
      },
    })
    cleanup.add(() => mgr.stop())

    await mgr.syncOnce()
    assert.deepEqual(guidances.map((g) => g.status), ['ready'])

    // Hold disabled/403 assignment response in flight, then arrive with same-context recovery syncNow()
    phase = 'disabled'
    disableFetchStarted = Promise.withResolvers()
    const currentGate = Promise.withResolvers()
    disableFetchGate = currentGate
    const pDisable = mgr.syncOnce()
    await disableFetchStarted.promise

    phase = 'enabled'
    await mgr.syncNow()

    // Release the in-flight disabled/403 response -> must STILL emit disabled, clear local route, then trail-sync back to ready!
    currentGate.resolve()
    await pDisable
    await waitFor(() => guidances.length === 3 && reloadCalls.length === 3, `${mode}: ready -> disabled -> ready`, 2000)

    assert.deepEqual(
      guidances.map((g) => g.status),
      ['ready', 'disabled', 'ready'],
      `${mode}: same-context recovery must not swallow confirmed disabled revocation`,
    )
    assert.deepEqual(reloadCalls[1], { clear: true })
    assert.equal(reloadCalls[2].routeId, 'route-r3-1')
  }
})

test('R3-4 (MF-3/MF-4): adopted pending clear keeps retrying while new route B awaits lease or fails reload, and never clobbers B once reload succeeds', async (t) => {
  const { HostedPwaManager } = await import(MANAGER_URL)
  const { ensureHostedKeyMaterial } = await import(CSR_URL)
  const { generatePeerIdentity } = await import(CRYPTO_URL)
  const cleanup = createCleanupStack(t)

  // Subcase A: adopted pending clear fires while B awaits slow POST /leases -> clears stale A before lease finishes, then trailing sync loads B
  const homeA = fs.mkdtempSync(path.join(os.tmpdir(), 'zr-r3-4a-'))
  cleanup.rmTempDir(homeA)
  const certTemp = fs.mkdtempSync(path.join(os.tmpdir(), 'zr-r3-4-cert-'))
  cleanup.rmTempDir(certTemp)
  const fqdnB = 'route-b.example.test'
  const certPemB = makeTestCert(certTemp, fqdnB)
  const matA = ensureHostedKeyMaterial(homeA)
  fs.writeFileSync(matA.certPath, certPemB)
  fs.writeFileSync(matA.metaPath, JSON.stringify({ networkId: 'net-B', routeId: 'route-B', fqdn: fqdnB, certId: 'cert-b', ariId: null }))

  let leaseGate = Promise.withResolvers()
  let leaseStarted = Promise.withResolvers()
  let holdFirstLease = true
  const eventsA = []
  const mgrA = new HostedPwaManager({
    dshHome: homeA,
    identity: generatePeerIdentity(),
    getContext: () => ({ gatewayOrigin: 'https://official.example.test', networkId: 'net-B', relayId: 'edge-new', generation: 1 }),
    getLocalGatewayPort: () => 31414,
    getHostedSecret: () => 'sec',
    clearRetryDelayMs: 30,
    fetchImpl: async (url, init) => {
      const u = new URL(url)
      if (u.hostname === '127.0.0.1' && u.pathname === '/lan-gate/hosted/reload-cert') {
        const body = JSON.parse(init.body)
        eventsA.push(body)
        return Response.json({ ok: true })
      }
      if (u.pathname === '/api/v1/hosted-pwa/assignment') {
        return Response.json({
          ok: true,
          data: {
            enabled: true,
            mode: 'tls-passthrough',
            routeId: 'route-B',
            generation: 1,
            fqdn: fqdnB,
            homeRelayId: 'edge-old',
            leaseUntil: Date.now() + 3600_000,
          },
        })
      }
      if (u.pathname.endsWith('/leases')) {
        if (holdFirstLease) {
          holdFirstLease = false
          leaseStarted.resolve()
          await leaseGate.promise
        }
        return Response.json({ ok: true })
      }
      return Response.json({ ok: true })
    },
  })
  cleanup.add(() => mgrA.stop())

  mgrA.adoptPendingClear({ scheduleRetry: true })
  const syncP = mgrA.syncNow()
  await leaseStarted.promise
  await waitFor(() => eventsA.some((e) => e.clear === true) && !mgrA.hasPendingClear, 'pending clear retry must still fire while lease-B is blocked', 2000)

  leaseGate.resolve()
  await syncP
  await waitFor(() => eventsA.some((e) => e.routeId === 'route-B'), 'trailing sync loads route-B after stale clear settles', 2000)
  assert.equal(eventsA[0].clear, true)
  assert.equal(eventsA.at(-1).routeId, 'route-B')

  // Subcase B: clear retry firing mid-reload of B is deferred and cancelled when B reload succeeds (never clobbers B)
  const homeB = fs.mkdtempSync(path.join(os.tmpdir(), 'zr-r3-4b-'))
  cleanup.rmTempDir(homeB)
  const reloadGate = Promise.withResolvers()
  const reloadStarted = Promise.withResolvers()
  const eventsB = []
  const mgrB = new HostedPwaManager({
    dshHome: homeB,
    identity: generatePeerIdentity(),
    getContext: () => ({ gatewayOrigin: 'https://self.example.test', networkId: 'net-B2', relayId: null, generation: undefined }),
    getLocalGatewayPort: () => 31415,
    getHostedSecret: () => 'sec',
    allowedModes: ['gateway-tls'],
    clearRetryDelayMs: 25,
    fetchImpl: async (url, init) => {
      const u = new URL(url)
      if (u.hostname === '127.0.0.1' && u.pathname === '/lan-gate/hosted/reload-cert') {
        const body = JSON.parse(init.body)
        if (body.routeId === 'route-B2') {
          reloadStarted.resolve()
          await reloadGate.promise
        }
        eventsB.push(body)
        return Response.json({ ok: true })
      }
      if (u.pathname === '/api/v1/hosted-pwa/assignment') {
        return Response.json({
          ok: true,
          data: {
            enabled: true,
            mode: 'gateway-tls',
            status: 'ready',
            routeId: 'route-B2',
            generation: 1,
            fqdn: 'b2.self.example.test',
            publicUrl: 'https://b2.self.example.test',
          },
        })
      }
      return Response.json({ ok: true })
    },
  })
  cleanup.add(() => mgrB.stop())

  mgrB.adoptPendingClear({ scheduleRetry: true })
  const syncB = mgrB.syncNow()
  await reloadStarted.promise
  // Wait longer than clearRetryDelayMs (25ms) so timer fires DURING B's reload
  await new Promise((r) => setTimeout(r, 80))
  reloadGate.resolve()
  await syncB
  await new Promise((r) => setTimeout(r, 80))

  assert.equal(mgrB.hasPendingClear, false)
  assert.deepEqual(eventsB.map((e) => e.routeId || 'clear'), ['route-B2'], 'deferred clear retry must NOT clobber route-B2 after reload succeeds')
})
