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
const { makeTestCert: makeTlsCert } = require('./helpers/tls-cert.cjs')

const CSR_URL = pathToFileURL(path.join(__dirname, '..', 'lib', 'hosted-pwa', 'csr.js')).href
const MANAGER_URL = pathToFileURL(path.join(__dirname, '..', 'lib', 'hosted-pwa', 'manager.js')).href
const CRYPTO_URL = pathToFileURL(path.join(__dirname, '..', 'lib', 'peer', 'crypto.js')).href
const GUIDANCE_URL = pathToFileURL(path.join(__dirname, '..', 'lib', 'hosted-pwa', 'guidance.js')).href

function makeTestCert(dir, cn) {
  return makeTlsCert(dir, cn, { days: 60, keyName: 'signed.key.pem', certName: 'signed.cert.pem' }).certPem
}

test('HostedPwaManager: a newer receiver supersedes in-flight discovery and rejected lease updates are retried', async (t) => {
  const { HostedPwaManager } = await import(MANAGER_URL)
  const { generatePeerIdentity } = await import(CRYPTO_URL)
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'zr-lease-'))
  t.after(() => fs.rmSync(home, { recursive: true, force: true }))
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
  t.after(() => manager.stop())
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
  const certTemp = fs.mkdtempSync(path.join(os.tmpdir(), 'zr-hosted-cert-'))
  t.after(() => {
    fs.rmSync(home, { recursive: true, force: true })
    fs.rmSync(certTemp, { recursive: true, force: true })
  })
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
    mockControlGateway.close()
    mockLanGate.close()
    fs.rmSync(home, { recursive: true, force: true })
    fs.rmSync(certTemp, { recursive: true, force: true })
  }
})

test('C-P1-2: HostedPwaManager clears local hosted route on network switch before reloading new cert with networkId', async (t) => {
  const { HostedPwaManager } = await import(MANAGER_URL)
  const { generatePeerIdentity } = await import(CRYPTO_URL)

  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'zr-hosted-switch-'))
  const certTemp = fs.mkdtempSync(path.join(os.tmpdir(), 'zr-hosted-switch-cert-'))
  t.after(() => {
    fs.rmSync(home, { recursive: true, force: true })
    fs.rmSync(certTemp, { recursive: true, force: true })
  })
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
    mockControlGateway.close()
    mockLanGate.close()
    fs.rmSync(home, { recursive: true, force: true })
    fs.rmSync(certTemp, { recursive: true, force: true })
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
    scheme: 'turns', host: '2001:db8::1', port: 5349, transport: 'tcp',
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

  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'zr-hosted-ice-'))
  t.after(() => fs.rmSync(home, { recursive: true, force: true }))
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
  t.after(() => manager.stop())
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

test('HostedPwaManager: stop->start resumes, seeds ARI metadata from disk, renews expiring lease, and forwards vapidSubject', async (t) => {
  const { ensureHostedKeyMaterial } = await import(CSR_URL)
  const { HostedPwaManager } = await import(MANAGER_URL)
  const { generatePeerIdentity } = await import(CRYPTO_URL)

  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'zr-phase2-mgr-'))
  const certDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zr-phase2-cert-'))
  t.after(() => {
    fs.rmSync(home, { recursive: true, force: true })
    fs.rmSync(certDir, { recursive: true, force: true })
  })

  const fqdn = 'd-phase2.example.test'
  const certPem = makeTestCert(certDir, fqdn)
  const mat = ensureHostedKeyMaterial(home)
  fs.writeFileSync(mat.certPath, certPem, { mode: 0o600 })
  fs.writeFileSync(mat.metaPath, JSON.stringify({
    fqdn,
    certId: 'cert-saved-1',
    ariId: 'ari-saved-1',
    expiresAt: Date.now() + 60 * 24 * 3600_000,
  }), { mode: 0o600 })

  const seeded = ensureHostedKeyMaterial(home)
  assert.equal(seeded.certId, 'cert-saved-1')
  assert.equal(seeded.ariId, 'ari-saved-1')

  const calls = []
  let curGen = 1
  const manager = new HostedPwaManager({
    dshHome: home,
    identity: generatePeerIdentity(),
    allowedGatewayOrigin: 'https://gw.example.test',
    getContext: () => ({
      gatewayOrigin: 'https://gw.example.test',
      networkId: '1122334455667788aabbccddeeff0011',
      relayId: 'edge-1',
      generation: curGen,
    }),
    getLocalGatewayPort: () => 4088,
    getHostedSecret: () => 'secret',
    syncIntervalMs: 60_000,
    fetchImpl: async (url, init) => {
      const target = String(url)
      const body = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined
      calls.push({ url: target, method: init?.method, body })
      if (target.endsWith('/api/v1/hosted-pwa/assignment')) {
        return new Response(JSON.stringify({
          ok: true,
          data: {
            enabled: true,
            routeId: 'route-1',
            fqdn,
            homeRelayId: 'edge-1',
            leaseUntil: Date.now() + 60_000,
            vapidSubject: 'mailto:alerts@example.test',
            stunServers: ['stun:stun.example.test:3478'],
          },
        }), { status: 200, headers: { 'content-type': 'application/json' } })
      }
      if (target.includes('/renewal-info')) {
        return new Response(JSON.stringify({ ok: true, data: { renewalInfo: { suggestedWindow: { start: new Date(Date.now() + 86_400_000).toISOString(), end: new Date(Date.now() + 172_800_000).toISOString() } } } }), { status: 200 })
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'content-type': 'application/json' } })
    },
  })

  manager.stop()
  assert.equal(await manager.syncOnce(), null, 'stopped manager skips sync')
  manager.start()
  const a1 = await manager.syncOnce()
  assert.equal(a1?.enabled, true)

  assert.ok(calls.some((c) => c.url.includes('/certificates/cert-saved-1/renewal-info')), 'ARI check uses seeded certId from disk')
  assert.ok(calls.some((c) => c.url.endsWith('/routes/route-1/leases')), 'near-expiry lease triggers proactive lease refresh')
  const reload = calls.find((c) => c.url.endsWith('/lan-gate/hosted/reload-cert'))
  assert.equal(reload?.body?.vapidSubject, 'mailto:alerts@example.test')

  curGen = 2
  const beforeLeases = calls.filter((c) => c.url.endsWith('/routes/route-1/leases')).length
  await manager.syncOnce()
  const afterLeases = calls.filter((c) => c.url.endsWith('/routes/route-1/leases')).length
  assert.ok(afterLeases > beforeLeases, 'edge generation increment triggers lease update')
  manager.stop()
})
