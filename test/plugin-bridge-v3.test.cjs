'use strict'
const { test } = require('node:test')
const assert = require('node:assert/strict')
const http = require('node:http')
const net = require('node:net')
const { createHash } = require('node:crypto')
const { Readable } = require('node:stream')
const {
  PLUGIN_BRIDGE_API_VERSION,
  PLUGIN_BRIDGE_CAPABILITIES,
  BRIDGE_SAFE_RESPONSE_HEADERS,
  BRIDGE_SAFE_REQUEST_HEADERS,
  MIN_ROUTE_HEADER_TIMEOUT_MS,
  MAX_ROUTE_HEADER_TIMEOUT_MS,
  normalizeDeclaration,
  createBridgeRegistry,
  createBridgePolicyRegistry,
  isHeaderSafeBridgeReason,
  routeHeaderTimeoutMsOf,
  routeResponseHeadersOf,
  routeRequestHeadersOf,
  routeLocatorOf,
} = require('../lib/plugin-bridge.js')
const {
  ADAPTER_RESPONSE_HEADER_ALLOWLIST,
  MAX_ADAPTER_RESPONSE_BUFFER_BYTES,
  normalizeAdapter,
  locateServerTarget,
  isValidServerTargetId,
} = require('../lib/plugin-adapter-core.js')
const adapterFs = require('../lib/plugin-adapter-fs.js')
const indexExports = require('../lib/index.js')
const { createPluginLoopback } = require('../lib/plugin-loopback.js')
const { installPluginRouteIntercept } = require('../lib/plugin-route-intercept.js')
const { rewriteIdsAtFields } = require('../lib/plugin-route-intercept/http-pipeline.js')
const { createPluginTunnel, validatePluginCall, encodeRfc6455Frame, parseRfc6455Frames } = require('../lib/plugin-tunnel.js')
const { createRelayHandler } = require('../lib/relay-server.js')
const { buildPluginHeaders, createRelayPluginTunnel } = require('../lib/relay-client/plugin-tunnel.js')
const { createRelayTransport } = require('../lib/relay-client/transport.js')
const { PreviewCache } = require('../lib/preview-cache.js')
const { toVirtual } = require('../lib/virtual-id.js')
const { startFakeHost, createMemoryRelayClient } = require('./helpers/plugin-bridge-harness.cjs')

const RELAY_SECRET = 'v3-test-secret'
const SERVER_ID = 'a1b2c3d4'
const DEVICE_TOKEN = 'tok-v3'

function digestOfCanonical(canonical) {
  return createHash('sha256').update(canonical, 'utf8').digest('hex').slice(0, 16)
}

function startHttpServer(handler, onUpgrade) {
  const sockets = new Set()
  const server = http.createServer(handler)
  server.keepAliveTimeout = 0
  if (onUpgrade) {
    server.on('upgrade', (req, socket, head) => {
      sockets.add(socket)
      socket.on('close', () => sockets.delete(socket))
      onUpgrade(req, socket, head)
    })
  }
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const port = server.address().port
      resolve({
        port,
        url: `http://127.0.0.1:${port}`,
        stop: () => new Promise((done) => {
          for (const s of sockets) s.destroy()
          server.closeAllConnections()
          server.close(done)
        }),
      })
    })
  })
}

function makeRelayClientForServer(relayUrl, extra = {}) {
  let state = 'online'
  const transport = createRelayTransport({
    fetchImpl: extra.fetchImpl ?? ((url, init) => fetch(url, init)),
    requestTimeoutMs: extra.requestTimeoutMs ?? 5_000,
    peerRecoveryMarginMs: extra.peerRecoveryMarginMs ?? 0,
    previewCache: new PreviewCache(),
    currentCredentials: () => ({ url: relayUrl, token: DEVICE_TOKEN }),
    requireCredentials: () => ({ url: relayUrl, token: DEVICE_TOKEN }),
    getState: () => state,
    isStopped: () => false,
    getCredentialsDigest: () => 'v3-cred',
    getConnectionGeneration: () => 1,
    setState: (next) => { state = next },
    noteFailure: () => {},
    clearLastError: () => {},
    isSnapshotUnsupported: () => false,
    setSnapshotUnsupported: () => {},
  })
  return createRelayPluginTunnel({
    transport,
    requireCredentials: () => ({ url: relayUrl, token: DEVICE_TOKEN }),
  })
}

function makeRelayServer({
  registry,
  getConsent,
  loopback,
  adapters,
  evaluatePolicy,
  shared = [],
  pluginTarget,
  allowRemoteWorkspaceManage = false,
}) {
  const sharedSet = new Set(shared)
  const store = {
    isShared: (id) => sharedSet.has(id),
    isAccessible: (id) => sharedSet.has(id),
    list: () => [...sharedSet],
    share: (id) => { sharedSet.add(id) },
    unshare: (id) => { sharedSet.delete(id) },
    subscribe: () => () => {},
  }
  const tunnel = pluginTarget
    ? createPluginTunnel({
        bridge: { registry, getConsent, loopback, evaluatePolicy },
        getTarget: pluginTarget,
        isAccessible: (id) => store.isShared(id),
        heartbeatMs: 60_000,
      })
    : undefined
  const handler = createRelayHandler({
    secret: RELAY_SECRET,
    store,
    gateway: {
      invoke: async () => ({}),
      stream: async () => ({ [Symbol.asyncIterator]: () => ({ next: async () => ({ done: true, value: undefined }) }) }),
    },
    serverInfo: {
      serverId: SERVER_ID,
      serverName: () => 'Test Server',
      dshVersion: '0.4.0',
    },
    getAllowRemoteWorkspaceManage: () => allowRemoteWorkspaceManage,
    pluginBridge: {
      registry,
      getConsent,
      loopback,
      ...(tunnel ? { tunnel } : {}),
      ...(adapters ? { adapters } : {}),
      ...(evaluatePolicy ? { evaluatePolicy } : {}),
    },
  })
  return startHttpServer((req, res) => {
    req.headers['x-zen-remote-secret'] = RELAY_SECRET
    req.headers['x-zen-remote-via'] = 'gateway'
    req.headers['x-zen-remote-role'] = 'desktop-client'
    req.headers['x-zen-remote-device'] = 'dev-v3'
    void handler(req, res)
  }).then((srv) => ({
    ...srv,
    stop: async () => {
      handler.closeAll?.()
      await srv.stop()
    },
  }))
}

function startFakeBackendDsh(routeHandler, upgradeHandler) {
  const calls = []
  return startHttpServer(
    (req, res) => {
      const url = new URL(req.url ?? '/', 'http://dsh.internal')
      if (url.pathname === '/') {
        res.writeHead(303, { 'set-cookie': 'dsh-auth=v3ok; Path=/', location: '/' })
        res.end()
        return
      }
      if (req.headers.cookie !== 'dsh-auth=v3ok') {
        res.writeHead(401, { 'content-type': 'text/plain' })
        res.end('unauthorized')
        return
      }
      const chunks = []
      req.on('data', (c) => chunks.push(c))
      req.on('end', () => {
        const body = Buffer.concat(chunks).toString('utf8')
        calls.push({ method: req.method, url: req.url, pathname: url.pathname, search: url.search, headers: { ...req.headers }, body })
        routeHandler(req, res, { url, body })
      })
    },
    upgradeHandler
      ? (req, socket, head) => {
          calls.push({ upgrade: true, url: req.url, headers: { ...req.headers } })
          upgradeHandler(req, socket, head)
        }
      : undefined,
  ).then((srv) => ({ ...srv, calls }))
}

function rawHttpUpgrade(port, pathWithQuery, extraHeaders = {}) {
  return new Promise((resolve, reject) => {
    const sock = net.connect(port, '127.0.0.1')
    const key = Buffer.from('0123456789abcdef').toString('base64')
    sock.on('error', reject)
    sock.on('connect', () => {
      const lines = [
        `GET ${pathWithQuery} HTTP/1.1`,
        `Host: 127.0.0.1:${port}`,
        'Upgrade: websocket',
        'Connection: Upgrade',
        `Sec-WebSocket-Key: ${key}`,
        'Sec-WebSocket-Version: 13',
        ...Object.entries(extraHeaders).map(([k, v]) => `${k}: ${v}`),
        '\r\n',
      ]
      sock.write(lines.join('\r\n'))
    })
    let buf = Buffer.alloc(0)
    const onData = (chunk) => {
      buf = Buffer.concat([buf, chunk])
      const idx = buf.indexOf('\r\n\r\n')
      if (idx === -1) return
      sock.off('data', onData)
      const headText = buf.subarray(0, idx).toString('utf8')
      const rest = buf.subarray(idx + 4)
      const status = Number(headText.split('\r\n')[0].split(' ')[1])
      resolve({ status, headText, rest, socket: sock })
    }
    sock.on('data', onData)
  })
}

// ---------------------------------------------------------------------------
// Protocol exports, C10 handshake capability, and plugin-adapter-fs split
// ---------------------------------------------------------------------------

test('v3 protocol constants and plugin-adapter-fs module exports match index re-exports', () => {
  assert.equal(PLUGIN_BRIDGE_API_VERSION, 3)
  assert.deepEqual([...PLUGIN_BRIDGE_CAPABILITIES], [
    'server-locator',
    'rewrite-array-fields',
    'custom-headers',
    'header-timeout',
    'runtime-adapter-spi',
    'policy-spi',
  ])
  assert.deepEqual([...BRIDGE_SAFE_RESPONSE_HEADERS], [
    'content-security-policy',
    'content-disposition',
    'etag',
    'last-modified',
    'accept-ranges',
    'content-range',
    'x-content-type-options',
    'referrer-policy',
    'retry-after',
    'vary',
  ])
  assert.deepEqual([...BRIDGE_SAFE_REQUEST_HEADERS], [
    'last-event-id',
    'if-none-match',
    'if-modified-since',
  ])
  assert.equal(MIN_ROUTE_HEADER_TIMEOUT_MS, 1_000)
  assert.equal(MAX_ROUTE_HEADER_TIMEOUT_MS, 300_000)
  assert.equal(ADAPTER_RESPONSE_HEADER_ALLOWLIST.length, 8)
  assert.equal(indexExports.PLUGIN_BRIDGE_API_VERSION, PLUGIN_BRIDGE_API_VERSION)
  assert.equal(indexExports.resolveAdapterSurfaceDigest, adapterFs.resolveAdapterSurfaceDigest)
  assert.equal(indexExports.resolveAdapterBackendDigest, adapterFs.resolveAdapterBackendDigest)
})

test('C10: relay/v1/handshake advertises plugin-bridge/v3 capability regardless of workspace manage toggle', async () => {
  const registry = createBridgeRegistry()
  const loopback = createPluginLoopback({ getTarget: () => ({ protocol: 'http:', port: 1 }), getTokenUrl: () => undefined })
  for (const allowRemoteWorkspaceManage of [false, true]) {
    const relay = await makeRelayServer({
      registry,
      getConsent: () => ({}),
      loopback,
      allowRemoteWorkspaceManage,
    })
    try {
      const res = await fetch(`${relay.url}/_dsh/zen-remote/relay/v1/handshake`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{}',
      })
      assert.equal(res.status, 200)
      const body = await res.json()
      assert.ok(Array.isArray(body.capabilities))
      assert.ok(body.capabilities.includes('plugin-bridge/v3'))
      assert.ok(body.capabilities.includes('models/catalog'))
    } finally {
      await relay.stop()
    }
  }
})

// ---------------------------------------------------------------------------
// C4: server locator validation, domain helper, HTTP & WS end-to-end
// ---------------------------------------------------------------------------

test('C4: normalizeDeclaration and normalizeAdapter validate server locator rules strictly', () => {
  const baseDecl = { plugin: 'fleet-panel', version: '1.0.0' }
  const qNorm = normalizeDeclaration({
    ...baseDecl,
    routes: [{ path: '/fleet/bots', scope: 'server', locator: { in: 'server', from: 'query', name: 'serverId' } }],
  })
  assert.deepEqual(routeLocatorOf(qNorm.routes[0]), { in: 'server', from: 'query', name: 'serverId' })

  const hNorm = normalizeDeclaration({
    ...baseDecl,
    routes: [{ path: '/fleet/bots', scope: 'server', locator: { in: 'server', from: 'header', name: 'x-target-server' } }],
  })
  assert.deepEqual(routeLocatorOf(hNorm.routes[0]), { in: 'server', from: 'header', name: 'x-target-server' })

  // Upgrade with query server locator is legal; header server locator is forbidden.
  assert.doesNotThrow(() => normalizeDeclaration({
    ...baseDecl,
    routes: [{ path: '/fleet/ws', scope: 'server', upgrade: true, locator: { in: 'server', from: 'query', name: 'serverId' } }],
  }))
  assert.throws(
    () => normalizeDeclaration({
      ...baseDecl,
      routes: [{ path: '/fleet/ws', scope: 'server', upgrade: true, locator: { in: 'server', from: 'header', name: 'x-target-server' } }],
    }),
    /locator/,
  )

  // Session scope rejects server locator.
  assert.throws(
    () => normalizeDeclaration({
      ...baseDecl,
      routes: [{ path: '/fleet/bots', scope: 'session', locator: { in: 'server', from: 'query', name: 'serverId' } }],
    }),
    /locator/,
  )

  // Invalid `from` and forbidden/malformed header names are rejected.
  const badLocators = [
    { in: 'server', from: 'body', name: 'serverId' },
    { in: 'server', from: 'query', name: '1bad' },
    { in: 'server', from: 'header', name: 'authorization' },
    { in: 'server', from: 'header', name: 'X-Target-Server' },
    { in: 'server', from: 'header', name: 'x-zen-remote-server' },
    { in: 'server', from: 'header', name: 'x-zr-server' },
    { in: 'server', from: 'header', name: 'x-' },
  ]
  for (const locator of badLocators) {
    assert.throws(
      () => normalizeDeclaration({ ...baseDecl, routes: [{ path: '/fleet/bots', scope: 'server', locator }] }),
      /locator/,
      `declaration must reject ${JSON.stringify(locator)}`,
    )
    assert.throws(
      () => normalizeAdapter({ plugin: 'fleet-panel', versions: ['1.0.0'], routes: [{ path: '/fleet/bots', match: 'exact', locator }] }, '1.0.0'),
      /locator/,
      `adapter must reject ${JSON.stringify(locator)}`,
    )
  }

  // Adapter preserves server locator on declaration.routes and rejects upgrade + header.
  const adapted = normalizeAdapter({
    plugin: 'fleet-panel',
    versions: ['1.0.0'],
    routes: [
      { path: '/fleet/bots', match: 'exact', locator: { in: 'server', from: 'query', name: 'serverId' } },
      { path: '/fleet/ws', match: 'exact', upgrade: true, locator: { in: 'server', from: 'query', name: 'serverId' } },
    ],
  }, '1.0.0')
  assert.deepEqual(adapted.declaration.routes[0].locator, { in: 'server', from: 'query', name: 'serverId' })
  assert.deepEqual(adapted.declaration.routes[1].locator, { in: 'server', from: 'query', name: 'serverId' })
  assert.throws(
    () => normalizeAdapter({
      plugin: 'fleet-panel',
      versions: ['1.0.0'],
      routes: [{ path: '/fleet/ws', match: 'exact', upgrade: true, locator: { in: 'server', from: 'header', name: 'x-target-server' } }],
    }, '1.0.0'),
    /locator/,
  )
})

test('C4: locateServerTarget classifies local, remote, and invalid verdicts for query and header', () => {
  const qLoc = { in: 'server', from: 'query', name: 'serverId' }
  assert.deepEqual(locateServerTarget(qLoc, new URLSearchParams(''), {}), { kind: 'local' })
  assert.deepEqual(locateServerTarget(qLoc, new URLSearchParams('serverId='), {}), { kind: 'local' })
  assert.deepEqual(locateServerTarget(qLoc, new URLSearchParams('serverId=srv-1'), {}), { kind: 'remote', serverId: 'srv-1' })
  assert.deepEqual(locateServerTarget(qLoc, new URLSearchParams('serverId=srv-1&serverId=srv-2'), {}), { kind: 'invalid' })
  assert.deepEqual(locateServerTarget(qLoc, new URLSearchParams('serverId=bad~id'), {}), { kind: 'invalid' })
  assert.deepEqual(locateServerTarget(qLoc, new URLSearchParams('serverId=has space'), {}), { kind: 'invalid' })
  assert.deepEqual(locateServerTarget(qLoc, new URLSearchParams(`serverId=${'a'.repeat(129)}`), {}), { kind: 'invalid' })

  const hLoc = { in: 'server', from: 'header', name: 'x-target-server' }
  assert.deepEqual(locateServerTarget(hLoc, new URLSearchParams(''), {}), { kind: 'local' })
  assert.deepEqual(locateServerTarget(hLoc, new URLSearchParams(''), { 'x-target-server': '   ' }), { kind: 'local' })
  assert.deepEqual(locateServerTarget(hLoc, new URLSearchParams(''), { 'x-target-server': 'srv-2' }), { kind: 'remote', serverId: 'srv-2' })
  assert.deepEqual(locateServerTarget(hLoc, new URLSearchParams(''), { 'x-target-server': ['srv-1', 'srv-2'] }), { kind: 'invalid' })
  assert.deepEqual(locateServerTarget(hLoc, new URLSearchParams(''), { 'x-target-server': ' srv-2 ' }), { kind: 'invalid' })
  assert.deepEqual(locateServerTarget(hLoc, new URLSearchParams(''), { 'x-target-server': 'srv\x00' }), { kind: 'invalid' })
  assert.equal(isValidServerTargetId('a'.repeat(128)), true)
  assert.equal(isValidServerTargetId('a'.repeat(129)), false)
})

test('C4: cooperative HTTP server-locator (query + header + deny + rewriteIds) forwards cleanly and fails closed with local calls = 0', async () => {
  const decl = {
    plugin: 'fleet-panel',
    version: '1.0.0',
    routes: [
      {
        path: '/fleet/bots',
        scope: 'server',
        methods: ['GET', 'POST'],
        locator: { in: 'server', from: 'query', name: 'serverId' },
        rewriteIds: { fields: ['bots[].sessionId'] },
      },
      {
        path: '/fleet/header-bots',
        scope: 'server',
        locator: { in: 'server', from: 'header', name: 'x-target-server' },
      },
      {
        path: '/fleet/deny-server',
        scope: 'server',
        deny: true,
        locator: { in: 'server', from: 'query', name: 'serverId' },
      },
    ],
  }
  const backend = await startFakeBackendDsh((req, res, { url, body }) => {
    if (url.pathname === '/fleet/bots') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({
        query: url.search,
        body,
        bots: [{ sessionId: 'bot-s1' }, { sessionId: 'bot-s2' }],
      }))
      return
    }
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({
      query: url.search,
      sawTargetHeader: req.headers['x-target-server'] ?? null,
    }))
  })
  const serverRegistry = createBridgeRegistry()
  serverRegistry.register(decl)
  let serverConsent = true
  const relay = await makeRelayServer({
    registry: serverRegistry,
    getConsent: () => ({ 'fleet-panel': serverConsent }),
    loopback: createPluginLoopback({
      getTarget: () => ({ protocol: 'http:', port: backend.port }),
      getTokenUrl: () => `${backend.url}/?token=t`,
    }),
    shared: [],
  })
  const relayClient = makeRelayClientForServer(relay.url)
  const localHost = await startFakeHost({ bots: 0, headerBots: 0, denyServer: 0 }, (raw, hits) => {
    raw.register({
      kind: 'exact',
      path: '/fleet/bots',
      handler: (_req, res) => { hits.bots += 1; res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ local: true })) },
    })
    raw.register({
      kind: 'exact',
      path: '/fleet/header-bots',
      handler: (_req, res) => { hits.headerBots += 1; res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ local: true })) },
    })
    raw.register({
      kind: 'exact',
      path: '/fleet/deny-server',
      handler: (_req, res) => { hits.denyServer += 1; res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ local: true })) },
    })
  })
  localHost.registerLocalPlugin()

  const clientRegistry = createBridgeRegistry()
  clientRegistry.register(decl)
  let currentSession = undefined
  const mintedBatches = []
  const handle = installPluginRouteIntercept({
    webServer: localHost.raw,
    registry: clientRegistry,
    getRelayForServer: (id) => (id === SERVER_ID ? relayClient : undefined),
    getStatusForServer: () => [{ plugin: 'fleet-panel', bridged: true, localVersion: '1.0.0', serverVersion: '1.0.0' }],
    getCurrentSession: () => currentSession,
    onMintedVirtualIds: (ids) => mintedBatches.push([...ids]),
  })

  try {
    // Missing or empty serverId stays local.
    assert.deepEqual(await (await localHost.get('/fleet/bots?limit=5')).json(), { local: true })
    assert.deepEqual(await (await localHost.get('/fleet/bots?serverId=&limit=5')).json(), { local: true })
    assert.equal(localHost.hits.bots, 2)

    // Remote query serverId strips routing param, preserves other params, skips share check, rewrites array fields, and reports minted IDs.
    const remoteRes = await localHost.get(`/fleet/bots?serverId=${SERVER_ID}&limit=10`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"ok":1}' })
    assert.equal(remoteRes.status, 200)
    const remoteJson = await remoteRes.json()
    assert.equal(remoteJson.query, '?limit=10', 'routing serverId param must be stripped')
    assert.equal(remoteJson.body, '{"ok":1}')
    assert.deepEqual(remoteJson.bots, [
      { sessionId: toVirtual(SERVER_ID, 'bot-s1') },
      { sessionId: toVirtual(SERVER_ID, 'bot-s2') },
    ])
    assert.deepEqual(mintedBatches, [[toVirtual(SERVER_ID, 'bot-s1'), toVirtual(SERVER_ID, 'bot-s2')]])
    assert.equal(localHost.hits.bots, 2, 'remote call must not touch local handler')

    // Fail-closed cases: invalid param, duplicate param, unknown server, undeclared method, consent-off.
    const badRes = await localHost.get('/fleet/bots?serverId=bad~id')
    assert.equal(badRes.status, 503)
    assert.equal((await badRes.json()).error.reason, 'bad-query')

    const dupRes = await localHost.get(`/fleet/bots?serverId=${SERVER_ID}&serverId=${SERVER_ID}`)
    assert.equal(dupRes.status, 503)
    assert.equal((await dupRes.json()).error.reason, 'bad-query')

    const unknownSrv = await localHost.get('/fleet/bots?serverId=other999')
    assert.equal(unknownSrv.status, 503)
    assert.equal((await unknownSrv.json()).error.reason, 'server-changed')

    const badMethod = await localHost.get(`/fleet/bots?serverId=${SERVER_ID}`, { method: 'DELETE' })
    assert.equal(badMethod.status, 503)
    assert.equal((await badMethod.json()).error.reason, 'method-not-bridged')

    serverConsent = false
    const noConsent = await localHost.get(`/fleet/bots?serverId=${SERVER_ID}`)
    assert.equal(noConsent.status, 503)
    assert.equal((await noConsent.json()).error.reason, 'consent-off')
    serverConsent = true
    assert.equal(localHost.hits.bots, 2, 'all fail-closed paths must keep local calls = 0')

    // Header server locator: missing/blank stays local; valid forwards without leaking header; invalid fails closed.
    assert.deepEqual(await (await localHost.get('/fleet/header-bots')).json(), { local: true })
    assert.equal(localHost.hits.headerBots, 1)
    const hdrRemote = await localHost.get('/fleet/header-bots?foo=bar', { headers: { 'x-target-server': SERVER_ID } })
    assert.equal(hdrRemote.status, 200)
    assert.deepEqual(await hdrRemote.json(), { query: '?foo=bar', sawTargetHeader: null })
    const hdrBad = await localHost.get('/fleet/header-bots', { headers: { 'x-target-server': 'bad~id' } })
    assert.equal(hdrBad.status, 503)
    assert.equal((await hdrBad.json()).error.reason, 'bad-query')
    assert.equal(localHost.hits.headerBots, 1)

    // deny: true with server locator: local session + local target passes; remote target or virtual currentSession denies.
    assert.deepEqual(await (await localHost.get('/fleet/deny-server')).json(), { local: true })
    assert.equal(localHost.hits.denyServer, 1)
    const denyByTarget = await localHost.get(`/fleet/deny-server?serverId=${SERVER_ID}`)
    assert.equal(denyByTarget.status, 503)
    assert.equal((await denyByTarget.json()).error.reason, 'route-denied')
    currentSession = toVirtual(SERVER_ID, 'sess-1')
    const denyByCurrent = await localHost.get('/fleet/deny-server')
    assert.equal(denyByCurrent.status, 503)
    assert.equal((await denyByCurrent.json()).error.reason, 'route-denied')
    assert.equal(localHost.hits.denyServer, 1)
  } finally {
    handle.uninstall()
    await localHost.stop()
    await relay.stop()
    await backend.stop()
  }
})

test('C4: WS upgrade server-locator opens real byte tunnel, strips query param, and fails closed with local calls = 0', async () => {
  const decl = {
    plugin: 'ws-fleet',
    version: '1.0.0',
    routes: [
      { path: '/fleet/ws', scope: 'server', upgrade: true, locator: { in: 'server', from: 'query', name: 'serverId' } },
    ],
  }
  const backend = await startFakeBackendDsh(
    (_req, res) => { res.writeHead(404); res.end() },
    (req, socket) => {
      const wsKey = req.headers['sec-websocket-key']
      const accept = createHash('sha1').update(`${wsKey}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest('base64')
      socket.write(
        'HTTP/1.1 101 Switching Protocols\r\n'
        + 'Upgrade: websocket\r\n'
        + 'Connection: Upgrade\r\n'
        + `Sec-WebSocket-Accept: ${accept}\r\n`
        + '\r\n',
      )
      socket.write(encodeRfc6455Frame(0x1, Buffer.from(JSON.stringify({ remoteUrl: req.url }), 'utf8'), false))
      socket.on('data', (chunk) => {
        const parsed = parseRfc6455Frames(chunk)
        for (const frame of parsed.frames) {
          if (frame.opcode === 0x1) {
            socket.write(encodeRfc6455Frame(0x1, Buffer.from(`echo:${frame.payload.toString('utf8')}`, 'utf8'), false))
          }
        }
      })
    },
  )
  const serverRegistry = createBridgeRegistry()
  serverRegistry.register(decl)
  const relay = await makeRelayServer({
    registry: serverRegistry,
    getConsent: () => ({ 'ws-fleet': true }),
    loopback: createPluginLoopback({
      getTarget: () => ({ protocol: 'http:', port: backend.port }),
      getTokenUrl: () => `${backend.url}/?token=t`,
    }),
    pluginTarget: () => ({ protocol: 'http:', port: backend.port }),
    shared: [],
  })
  const relayClient = makeRelayClientForServer(relay.url)
  const localHost = await startFakeHost({ localWs: 0 }, (raw, hits) => {
    raw.upgrades.set('/fleet/ws', {
      path: '/fleet/ws',
      handler: (req, socket) => {
        hits.localWs += 1
        const wsKey = req.headers['sec-websocket-key']
        const accept = createHash('sha1').update(`${wsKey}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest('base64')
        socket.write(
          'HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n'
          + `Sec-WebSocket-Accept: ${accept}\r\n\r\n`,
        )
        socket.end()
      },
    })
  })
  localHost.registerLocalPlugin()

  const clientRegistry = createBridgeRegistry()
  clientRegistry.register(decl)
  const handle = installPluginRouteIntercept({
    webServer: localHost.raw,
    registry: clientRegistry,
    getRelayForServer: (id) => (id === SERVER_ID ? relayClient : undefined),
    getStatusForServer: () => [{ plugin: 'ws-fleet', bridged: true, localVersion: '1.0.0', serverVersion: '1.0.0' }],
  })

  try {
    // Local upgrade (no serverId) hits local handler.
    const localUp = await rawHttpUpgrade(localHost.port, '/fleet/ws?room=1')
    assert.equal(localUp.status, 101)
    localUp.socket.destroy()
    assert.equal(localHost.hits.localWs, 1)

    // Invalid and unknown serverId fail closed with 503 and localWs untouched.
    const badUp = await rawHttpUpgrade(localHost.port, '/fleet/ws?serverId=bad~id')
    assert.equal(badUp.status, 503)
    badUp.socket.destroy()
    const unknownUp = await rawHttpUpgrade(localHost.port, '/fleet/ws?serverId=missing99')
    assert.equal(unknownUp.status, 503)
    unknownUp.socket.destroy()
    assert.equal(localHost.hits.localWs, 1)

    // Remote upgrade opens byte tunnel, strips serverId from query, and relays frames both ways.
    const remoteUp = await rawHttpUpgrade(localHost.port, `/fleet/ws?serverId=${SERVER_ID}&room=42`)
    assert.equal(remoteUp.status, 101)
    assert.equal(localHost.hits.localWs, 1)
    const received = []
    let acc = Buffer.from(remoteUp.rest)
    const collectFrames = () => {
      const parsed = parseRfc6455Frames(acc)
      acc = acc.subarray(parsed.consumed)
      for (const f of parsed.frames) {
        if (f.opcode === 0x1) received.push(f.payload.toString('utf8'))
      }
    }
    collectFrames()
    remoteUp.socket.on('data', (chunk) => {
      acc = Buffer.concat([acc, chunk])
      collectFrames()
    })
    remoteUp.socket.write(encodeRfc6455Frame(0x1, Buffer.from('ping-v3', 'utf8'), true))
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`timed out waiting for WS echo, got ${JSON.stringify(received)}`)), 3_000)
      const poll = setInterval(() => {
        if (received.length >= 2) {
          clearTimeout(timer)
          clearInterval(poll)
          resolve()
        }
      }, 15)
    })
    assert.deepEqual(JSON.parse(received[0]), { remoteUrl: '/fleet/ws?room=42' })
    assert.equal(received[1], 'echo:ping-v3')
    remoteUp.socket.destroy()
  } finally {
    handle.uninstall()
    await localHost.stop()
    await relay.stop()
    await backend.stop()
  }
})

// ---------------------------------------------------------------------------
// C5: array rewriteIds.fields validation, HTTP & WS rewriting, >8MB passthrough
// ---------------------------------------------------------------------------

test('C5: rewriteIds.fields validates array segments and keeps legacy dot-path digest byte-identical', () => {
  const legacy = normalizeDeclaration({
    plugin: 'creator',
    version: '4.0.0',
    routes: [{ path: '/c/create', scope: 'session', rewriteIds: { fields: ['value.childId', 'meta.parentId'] } }],
  })
  const expectedCanonical =
    '{"plugin":"creator","version":"4.0.0","routes":['
    + '{"path":"/c/create","scope":"session","sessionParam":"sessionId","stream":false,"rewriteIds":{"fields":["value.childId","meta.parentId"]}}]}'
  assert.equal(legacy.digest, digestOfCanonical(expectedCanonical))

  const validPaths = [
    'value.childId',
    'bots[].sessionId',
    'rooms[].members[].sessionId',
    'sessionIds[]',
    '[].sessionId',
    'matrix[][].id',
    'matrix[][]',
  ]
  const norm = normalizeDeclaration({
    plugin: 'array-panel',
    version: '1.0.0',
    routes: [{ path: '/a/list', scope: 'session', rewriteIds: { fields: validPaths } }],
  })
  assert.deepEqual(norm.routes[0].rewriteIds, { fields: validPaths })

  const invalidPaths = [
    'bots.0.sessionId',
    '0[].sessionId',
    'bots.*.sessionId',
    'bots[0].sessionId',
    '',
    'a..b',
    'bots[].',
    Array.from({ length: 17 }, (_, i) => `k${i}`).join('.'),
  ]
  for (const badPath of invalidPaths) {
    assert.throws(
      () => normalizeDeclaration({
        plugin: 'array-panel',
        version: '1.0.0',
        routes: [{ path: '/a/list', scope: 'session', rewriteIds: { fields: [badPath] } }],
      }),
      /rewriteIds/,
      `must reject "${badPath}"`,
    )
  }
})

test('C5: rewriteIdsAtFields handles nested arrays, root arrays, leaf arrays, matrix, and avoids double-wrapping', () => {
  const alreadyVirtual = toVirtual(SERVER_ID, 'existing')
  const payload = {
    value: { childId: 'c1' },
    bots: [
      { sessionId: 'b1' },
      { sessionId: alreadyVirtual },
      { sessionId: '' },
      { sessionId: 42 },
      null,
    ],
    rooms: [
      { members: [{ sessionId: 'm1' }, { sessionId: 'b1' }] },
      { members: 'not-an-array' },
    ],
    sessionIds: ['s1', alreadyVirtual, '', null, 's2'],
    matrix: [
      [{ id: 'x1' }, { id: 'x2' }],
      'skip-row',
      [{ id: 'x3' }],
    ],
  }
  const minted = rewriteIdsAtFields(
    payload,
    ['value.childId', 'bots[].sessionId', 'rooms[].members[].sessionId', 'sessionIds[]', 'matrix[][].id', 'missing[].id'],
    SERVER_ID,
  )
  assert.equal(payload.value.childId, toVirtual(SERVER_ID, 'c1'))
  assert.equal(payload.bots[0].sessionId, toVirtual(SERVER_ID, 'b1'))
  assert.equal(payload.bots[1].sessionId, alreadyVirtual, 'must not double-wrap')
  assert.equal(payload.bots[2].sessionId, '')
  assert.equal(payload.rooms[0].members[0].sessionId, toVirtual(SERVER_ID, 'm1'))
  assert.equal(payload.rooms[0].members[1].sessionId, toVirtual(SERVER_ID, 'b1'))
  assert.deepEqual(payload.sessionIds, [toVirtual(SERVER_ID, 's1'), alreadyVirtual, '', null, toVirtual(SERVER_ID, 's2')])
  assert.equal(payload.matrix[0][0].id, toVirtual(SERVER_ID, 'x1'))
  assert.equal(payload.matrix[0][1].id, toVirtual(SERVER_ID, 'x2'))
  assert.equal(payload.matrix[2][0].id, toVirtual(SERVER_ID, 'x3'))
  assert.deepEqual(
    minted.sort(),
    ['c1', 'b1', 'm1', 's1', 's2', 'x1', 'x2', 'x3'].map((id) => toVirtual(SERVER_ID, id)).sort(),
  )

  // Root array `[].sessionId`
  const rootArr = [{ sessionId: 'r1' }, { sessionId: alreadyVirtual }, { other: 'ok' }]
  const rootMinted = rewriteIdsAtFields(rootArr, ['[].sessionId'], SERVER_ID)
  assert.equal(rootArr[0].sessionId, toVirtual(SERVER_ID, 'r1'))
  assert.equal(rootArr[1].sessionId, alreadyVirtual)
  assert.deepEqual(rootMinted, [toVirtual(SERVER_ID, 'r1')])
})

test('C5: HTTP array rewriteIds passes >8MB JSON verbatim and WS json-body calls onMintedVirtualIds on minted array IDs', async () => {
  // 1) >8MB JSON passthrough on HTTP
  const bigDecl = {
    plugin: 'big-array',
    version: '1.0.0',
    routes: [{ path: '/big/list', scope: 'session', rewriteIds: { fields: ['bots[].sessionId'] } }],
  }
  const bigPad = 'x'.repeat(MAX_ADAPTER_RESPONSE_BUFFER_BYTES + 1024)
  const bigBody = JSON.stringify({ bots: [{ sessionId: 'raw-big-id' }], pad: bigPad })
  const memRelay = createMemoryRelayClient()
  memRelay.answer('/big/list', { status: 200, headers: { 'content-type': 'application/json' }, body: bigBody })
  const bigHost = await startFakeHost({}, () => {})
  const bigReg = createBridgeRegistry()
  bigReg.register(bigDecl)
  const bigMinted = []
  const bigHandle = installPluginRouteIntercept({
    webServer: bigHost.raw,
    registry: bigReg,
    relay: memRelay,
    getServerId: () => SERVER_ID,
    getStatus: () => [{ plugin: 'big-array', bridged: true, localVersion: '1.0.0', serverVersion: '1.0.0' }],
    onMintedVirtualIds: (ids) => bigMinted.push(ids),
  })
  try {
    const res = await bigHost.get(`/big/list?sessionId=${encodeURIComponent(toVirtual(SERVER_ID, 's1'))}`)
    assert.equal(res.status, 200)
    const parsed = await res.json()
    assert.equal(parsed.bots[0].sessionId, 'raw-big-id', '>8MB response must pass through untouched')
    assert.equal(bigMinted.length, 0)
  } finally {
    bigHandle.uninstall()
    await bigHost.stop()
  }

  // 2) WS json-body downstream frame rewrites array fields and invokes onMintedVirtualIds (even if callback throws)
  const wsDecl = {
    plugin: 'ws-mint',
    version: '1.0.0',
    routes: [{
      path: '/ws/watch',
      scope: 'session',
      upgrade: true,
      locator: { in: 'json-body', fields: ['sessionId'] },
      rewriteIds: { fields: ['bots[].sessionId'] },
    }],
  }
  const backend = await startFakeBackendDsh(
    (_req, res) => { res.writeHead(404); res.end() },
    (req, socket) => {
      const wsKey = req.headers['sec-websocket-key']
      const accept = createHash('sha1').update(`${wsKey}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest('base64')
      socket.write(
        'HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n'
        + `Sec-WebSocket-Accept: ${accept}\r\n\r\n`,
      )
      socket.on('data', (chunk) => {
        const parsed = parseRfc6455Frames(chunk)
        for (const frame of parsed.frames) {
          if (frame.opcode === 0x1) {
            const msg = JSON.parse(frame.payload.toString('utf8'))
            const reply = { echo: msg.sessionId, bots: [{ sessionId: 'ws-minted-1' }, { sessionId: 'ws-minted-2' }] }
            socket.write(encodeRfc6455Frame(0x1, Buffer.from(JSON.stringify(reply), 'utf8'), false))
          }
        }
      })
    },
  )
  const serverReg = createBridgeRegistry()
  serverReg.register(wsDecl)
  const relay = await makeRelayServer({
    registry: serverReg,
    getConsent: () => ({}),
    loopback: createPluginLoopback({
      getTarget: () => ({ protocol: 'http:', port: backend.port }),
      getTokenUrl: () => `${backend.url}/?token=t`,
    }),
    pluginTarget: () => ({ protocol: 'http:', port: backend.port }),
    shared: ['sess-watch'],
  })
  const relayClient = makeRelayClientForServer(relay.url)
  const wsHost = await startFakeHost({}, () => {})
  const clientReg = createBridgeRegistry()
  clientReg.register(wsDecl)
  const wsMinted = []
  const wsHandle = installPluginRouteIntercept({
    webServer: wsHost.raw,
    registry: clientReg,
    getRelayForServer: (id) => (id === SERVER_ID ? relayClient : undefined),
    getStatusForServer: () => [{ plugin: 'ws-mint', bridged: true, localVersion: '1.0.0', serverVersion: '1.0.0' }],
    onMintedVirtualIds: (ids) => {
      wsMinted.push([...ids])
      throw new Error('listener boom must not break WS stream')
    },
  })
  try {
    const up = await rawHttpUpgrade(wsHost.port, '/ws/watch')
    assert.equal(up.status, 101)
    let acc = Buffer.from(up.rest)
    const frames = []
    up.socket.on('data', (chunk) => {
      acc = Buffer.concat([acc, chunk])
      const parsed = parseRfc6455Frames(acc)
      acc = acc.subarray(parsed.consumed)
      for (const f of parsed.frames) {
        if (f.opcode === 0x1) frames.push(JSON.parse(f.payload.toString('utf8')))
      }
    })
    up.socket.write(encodeRfc6455Frame(0x1, Buffer.from(JSON.stringify({ sessionId: toVirtual(SERVER_ID, 'sess-watch') }), 'utf8'), true))
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('timed out waiting for WS json-body reply')), 3_000)
      const poll = setInterval(() => {
        if (frames.length >= 1) {
          clearTimeout(timer)
          clearInterval(poll)
          resolve()
        }
      }, 15)
    })
    assert.equal(frames[0].echo, toVirtual(SERVER_ID, 'sess-watch'))
    assert.deepEqual(frames[0].bots, [
      { sessionId: toVirtual(SERVER_ID, 'ws-minted-1') },
      { sessionId: toVirtual(SERVER_ID, 'ws-minted-2') },
    ])
    assert.deepEqual(wsMinted, [[toVirtual(SERVER_ID, 'ws-minted-1'), toVirtual(SERVER_ID, 'ws-minted-2')]])
    up.socket.destroy()
  } finally {
    wsHandle.uninstall()
    await wsHost.stop()
    await relay.stop()
    await backend.stop()
  }
})

// ---------------------------------------------------------------------------
// C6: headerTimeoutMs, responseHeaders, requestHeaders
// ---------------------------------------------------------------------------

test('C6: headerTimeoutMs is excluded from digest; responseHeaders and requestHeaders validate, dedupe, sort, and enter digest only when declared', () => {
  const base = normalizeDeclaration({
    plugin: 'hdr-panel',
    version: '1.0.0',
    routes: [{ path: '/hdr/data', scope: 'session' }],
  })
  const withTimeout = normalizeDeclaration({
    plugin: 'hdr-panel',
    version: '1.0.0',
    routes: [{ path: '/hdr/data', scope: 'session', headerTimeoutMs: 90_000 }],
  })
  assert.equal(withTimeout.digest, base.digest, 'headerTimeoutMs MUST NOT change canonical digest')
  assert.equal(routeHeaderTimeoutMsOf(base.routes[0]), undefined)
  assert.equal(routeHeaderTimeoutMsOf(withTimeout.routes[0]), 90_000)
  assert.equal('headerTimeoutMs' in base.routes[0], false)

  for (const badTimeout of [999, 300_001, 1500.5, Number.NaN, '5000', null]) {
    assert.throws(
      () => normalizeDeclaration({
        plugin: 'hdr-panel',
        version: '1.0.0',
        routes: [{ path: '/hdr/data', scope: 'session', headerTimeoutMs: badTimeout }],
      }),
      /headerTimeoutMs/,
    )
  }

  // responseHeaders: deduped & sorted, enters digest only when declared.
  const r1 = normalizeDeclaration({
    plugin: 'hdr-panel',
    version: '1.0.0',
    routes: [{ path: '/hdr/data', scope: 'session', responseHeaders: ['vary', 'etag', 'vary', 'retry-after'] }],
  })
  const r2 = normalizeDeclaration({
    plugin: 'hdr-panel',
    version: '1.0.0',
    routes: [{ path: '/hdr/data', scope: 'session', responseHeaders: ['etag', 'retry-after', 'vary'] }],
  })
  assert.equal(r1.digest, r2.digest)
  assert.notEqual(r1.digest, base.digest)
  assert.deepEqual([...routeResponseHeadersOf(r1.routes[0])], ['etag', 'retry-after', 'vary'])
  assert.deepEqual([...routeResponseHeadersOf(base.routes[0])], [])

  for (const badResp of [[], ['ETag'], ['set-cookie'], ['x-custom'], Array.from({ length: 17 }, () => 'etag')]) {
    assert.throws(
      () => normalizeDeclaration({
        plugin: 'hdr-panel',
        version: '1.0.0',
        routes: [{ path: '/hdr/data', scope: 'session', responseHeaders: badResp }],
      }),
      /responseHeaders/,
    )
  }

  // requestHeaders: allowlisted safe + x-* (excluding forbidden prefixes), deduped & sorted.
  const q1 = normalizeDeclaration({
    plugin: 'hdr-panel',
    version: '1.0.0',
    routes: [{ path: '/hdr/data', scope: 'session', requestHeaders: ['x-plugin-trace', 'last-event-id', 'x-plugin-trace'] }],
  })
  const q2 = normalizeDeclaration({
    plugin: 'hdr-panel',
    version: '1.0.0',
    routes: [{ path: '/hdr/data', scope: 'session', requestHeaders: ['last-event-id', 'x-plugin-trace'] }],
  })
  assert.equal(q1.digest, q2.digest)
  assert.notEqual(q1.digest, base.digest)
  assert.deepEqual([...routeRequestHeadersOf(q1.routes[0])], ['last-event-id', 'x-plugin-trace'])
  assert.deepEqual([...routeRequestHeadersOf(base.routes[0])], [])

  const badReqHeaders = [
    [],
    ['authorization'],
    ['cookie'],
    ['host'],
    ['Last-Event-ID'],
    ['X-Plugin-Trace'],
    ['x-zen-remote-secret'],
    ['x-zr-plugin'],
    ['x-forwarded-for'],
    ['x-real-ip'],
    ['x-real-ip-extra'],
    ['x-envoy-internal'],
    ['x-cf-connecting-ip'],
    Array.from({ length: 17 }, (_, i) => `x-h${i}`),
  ]
  for (const badReq of badReqHeaders) {
    assert.throws(
      () => normalizeDeclaration({
        plugin: 'hdr-panel',
        version: '1.0.0',
        routes: [{ path: '/hdr/data', scope: 'session', requestHeaders: badReq }],
      }),
      /requestHeaders/,
      `must reject requestHeaders=${JSON.stringify(badReq)}`,
    )
  }
})

test('C6: buildPluginHeaders and loopback protect forbidden headers and forward declared request/response headers end-to-end', async () => {
  // 1) buildPluginHeaders filters forbidden names and CR/LF values.
  const wireHeaders = buildPluginHeaders('tok', {
    plugin: 'hdr-panel',
    version: '1.0.0',
    digest: '0123456789abcdef',
    path: '/hdr/data',
    query: 'sessionId=s1',
    requestHeaders: {
      'last-event-id': '42',
      'x-plugin-mode': 'full',
      authorization: 'Bearer evil',
      'x-zen-remote-secret': 'leak',
      'x-forwarded-for': '127.0.0.1',
      'x-bad-crlf': 'a\r\nb',
    },
  }, { accept: 'application/json', includeMethod: true })
  assert.equal(wireHeaders['x-zr-fwd-last-event-id'], '42')
  assert.equal(wireHeaders['x-zr-fwd-x-plugin-mode'], 'full')
  assert.equal(wireHeaders['x-zr-fwd-authorization'], undefined)
  assert.equal(wireHeaders['x-zr-fwd-x-zen-remote-secret'], undefined)
  assert.equal(wireHeaders['x-zr-fwd-x-forwarded-for'], undefined)
  assert.equal(wireHeaders['x-zr-fwd-x-bad-crlf'], undefined)

  // 2) Loopback refuses to overwrite host/cookie/authorization/x-zen-remote-loopback and collects all 10 BRIDGE_SAFE_RESPONSE_HEADERS.
  const backend = await startFakeBackendDsh((req, res) => {
    res.writeHead(200, {
      'content-type': 'application/json',
      etag: '"v3-etag"',
      'retry-after': '12',
      vary: 'accept-encoding',
      'last-modified': 'Wed, 21 Oct 2015 07:28:00 GMT',
      'set-cookie': 'evil=1',
    })
    res.end(JSON.stringify({
      host: req.headers.host,
      cookie: req.headers.cookie,
      authorization: req.headers.authorization ?? null,
      loopbackMarker: req.headers['x-zen-remote-loopback'] ?? null,
      lastEventId: req.headers['last-event-id'] ?? null,
      pluginTrace: req.headers['x-plugin-trace'] ?? null,
      undeclaredX: req.headers['x-undeclared'] ?? null,
    }))
  })
  const loopback = createPluginLoopback({
    getTarget: () => ({ protocol: 'http:', port: backend.port }),
    getTokenUrl: () => `${backend.url}/?token=t`,
    loopbackSecret: 'real-loopback-secret',
  })

  try {
    const direct = await loopback.request(
      'GET',
      '/hdr/data',
      'sessionId=s1',
      {
        extraHeaders: {
          host: 'evil.example',
          cookie: 'forged=1',
          authorization: 'Bearer forged',
          'x-zen-remote-loopback': 'forged-secret',
          'last-event-id': 'ev-9',
          'x-plugin-trace': 'tr-1',
        },
      },
      null,
      new AbortController().signal,
    )
    const chunks = []
    for await (const c of direct.stream) chunks.push(Buffer.from(c))
    const directBody = JSON.parse(Buffer.concat(chunks).toString('utf8'))
    assert.equal(directBody.host, `127.0.0.1:${backend.port}`)
    assert.equal(directBody.cookie, 'dsh-auth=v3ok')
    assert.equal(directBody.authorization, null)
    assert.equal(directBody.loopbackMarker, 'real-loopback-secret')
    assert.equal(directBody.lastEventId, 'ev-9')
    assert.equal(directBody.pluginTrace, 'tr-1')
    assert.equal(direct.extraHeaders.etag, '"v3-etag"')
    assert.equal(direct.extraHeaders['retry-after'], '12')
    assert.equal(direct.extraHeaders.vary, 'accept-encoding')

    // 3) Full cooperative HTTP chain: declared headers pass both ways, undeclared headers do NOT leak, headerTimeoutMs propagates.
    const decl = {
      plugin: 'hdr-panel',
      version: '1.0.0',
      routes: [
        {
          path: '/hdr/data',
          scope: 'session',
          headerTimeoutMs: 45_000,
          requestHeaders: ['last-event-id', 'x-plugin-trace'],
          responseHeaders: ['etag', 'retry-after', 'vary'],
        },
      ],
    }
    const serverReg = createBridgeRegistry()
    serverReg.register(decl)
    const adapter = normalizeAdapter({
      plugin: 'adapted-hdr',
      versions: ['1.0.0'],
      routes: [{ path: '/adp/data', match: 'exact', locator: { in: 'query', name: 'sessionId' } }],
    }, '1.0.0')
    serverReg.registerNormalized(adapter.declaration)

    const relay = await makeRelayServer({
      registry: serverReg,
      getConsent: () => ({ 'adapted-hdr': true }),
      loopback,
      adapters: [adapter],
      shared: ['s1'],
    })
    const observedTimeouts = []
    const realRelayClient = makeRelayClientForServer(relay.url)
    const spyRelayClient = {
      ...realRelayClient,
      pluginRequest(req, signal) {
        observedTimeouts.push(req.headerTimeoutMs)
        return realRelayClient.pluginRequest(req, signal)
      },
    }
    const localHost = await startFakeHost({}, () => {})
    const clientReg = createBridgeRegistry()
    clientReg.register(decl)
    const handle = installPluginRouteIntercept({
      webServer: localHost.raw,
      registry: clientReg,
      relay: spyRelayClient,
      getServerId: () => SERVER_ID,
      getStatus: () => [{ plugin: 'hdr-panel', bridged: true, localVersion: '1.0.0', serverVersion: '1.0.0' }],
    })
    try {
      const res = await localHost.get(`/hdr/data?sessionId=${encodeURIComponent(toVirtual(SERVER_ID, 's1'))}`, {
        headers: {
          'last-event-id': 'ev-77',
          'x-plugin-trace': 'trace-abc',
          'x-undeclared': 'must-not-forward',
        },
      })
      assert.equal(res.status, 200)
      assert.deepEqual(observedTimeouts, [45_000])
      assert.equal(res.headers.get('etag'), '"v3-etag"')
      assert.equal(res.headers.get('retry-after'), '12')
      assert.equal(res.headers.get('vary'), 'accept-encoding')
      assert.equal(res.headers.get('last-modified'), null, 'undeclared safe response header must not forward')
      assert.equal(res.headers.get('set-cookie'), null, 'unsafe response header must never forward')
      const body = await res.json()
      assert.equal(body.lastEventId, 'ev-77')
      assert.equal(body.pluginTrace, 'trace-abc')
      assert.equal(body.undeclaredX, null)

      // Adapter response must forward ONLY ADAPTER_RESPONSE_HEADER_ALLOWLIST (etag + last-modified yes; retry-after + vary NO).
      const adpRes = await fetch(`${relay.url}/_dsh/zen-remote/relay/v1/plugin`, {
        method: 'POST',
        headers: {
          accept: 'application/json',
          'x-zr-plugin': 'adapted-hdr',
          'x-zr-plugin-version': '1.0.0',
          'x-zr-plugin-digest': adapter.digest,
          'x-zr-path': '/adp/data',
          'x-zr-query': 'sessionId=s1',
          'x-zr-method': 'GET',
        },
      })
      assert.equal(adpRes.status, 200)
      assert.equal(adpRes.headers.get('etag'), '"v3-etag"')
      assert.equal(adpRes.headers.get('last-modified'), 'Wed, 21 Oct 2015 07:28:00 GMT')
      assert.equal(adpRes.headers.get('retry-after'), null, 'adapter responses must preserve exact 8-header allowlist')
      assert.equal(adpRes.headers.get('vary'), null, 'adapter responses must preserve exact 8-header allowlist')
    } finally {
      handle.uninstall()
      await localHost.stop()
      await relay.stop()
    }
  } finally {
    await backend.stop()
  }
})

// ---------------------------------------------------------------------------
// C7: Policy SPI — registry semantics, fail-closed, cooperative + adapter + WS
// ---------------------------------------------------------------------------

test('C7: createBridgePolicyRegistry runs evaluators in order with AND semantics and fails closed on throw or malformed verdict', () => {
  const reg = createBridgePolicyRegistry()
  assert.equal(reg.count(), 0)
  const ctx = {
    plugin: 'p',
    version: '1.0.0',
    scope: 'session',
    method: 'POST',
    path: '/p/act',
    sessionId: 's1',
    device: 'dev-1',
    adapted: false,
    upgrade: false,
  }
  assert.deepEqual(reg.evaluate(ctx), { allow: true })

  const order = []
  const off1 = reg.register((c) => { order.push(`e1:${c.method}`); return { allow: true } })
  const off2 = reg.register(() => { order.push('e2'); return { allow: false, reason: 'policy-blocked' } })
  const off3 = reg.register(() => { order.push('e3'); return { allow: true } })
  assert.equal(reg.count(), 3)
  assert.deepEqual(reg.evaluate(ctx), { allow: false, reason: 'policy-blocked' })
  assert.deepEqual(order, ['e1:POST', 'e2'], 'short-circuits on first deny')

  // Stale/idempotent dispose
  off2()
  off2()
  assert.equal(reg.count(), 2)
  assert.deepEqual(reg.evaluate(ctx), { allow: true })

  // Fail-closed on throw
  const offThrow = reg.register(() => { throw new Error('boom') })
  assert.deepEqual(reg.evaluate(ctx), { allow: false, reason: 'policy-error' })
  offThrow()

  // Fail-closed on malformed verdicts
  for (const badVerdict of [null, undefined, true, {}, { allow: 'yes' }, { allow: false }, { allow: false, reason: '' }, { allow: false, reason: 'bad\r\n' }]) {
    const offBad = reg.register(() => badVerdict)
    assert.deepEqual(reg.evaluate(ctx), { allow: false, reason: 'policy-error' }, `must fail closed for ${JSON.stringify(badVerdict)}`)
    offBad()
  }

  off1()
  off3()
  assert.equal(reg.count(), 0)
})

test('C7: policy SPI enforces allow/deny/throw fail-closed across cooperative HTTP, adapter HTTP, and WS tunnel open', async () => {
  const coopDecl = normalizeDeclaration({
    plugin: 'policy-coop',
    version: '1.0.0',
    routes: [
      { path: '/pc/act', scope: 'session', methods: ['GET', 'POST'] },
      { path: '/pc/ws', scope: 'server', upgrade: true, locator: { in: 'server', from: 'query', name: 'serverId' } },
    ],
  })
  const adapted = normalizeAdapter({
    plugin: 'policy-adapted',
    versions: ['1.0.0'],
    routes: [
      { path: '/pa/server', match: 'exact', locator: { in: 'server', from: 'query', name: 'serverId' } },
    ],
  }, '1.0.0')

  const registry = createBridgeRegistry()
  registry.register({
    plugin: 'policy-coop',
    version: '1.0.0',
    routes: [
      { path: '/pc/act', scope: 'session', methods: ['GET', 'POST'] },
      { path: '/pc/ws', scope: 'server', upgrade: true, locator: { in: 'server', from: 'query', name: 'serverId' } },
    ],
  })
  registry.registerNormalized(adapted.declaration)

  const seenContexts = []
  const policyReg = createBridgePolicyRegistry()
  let policyMode = 'allow'
  policyReg.register((ctx) => {
    seenContexts.push(ctx)
    if (policyMode === 'throw') throw new Error('evaluator exploded')
    if (policyMode === 'deny-post' && ctx.method === 'POST') return { allow: false, reason: 'writes-paused' }
    if (policyMode === 'deny-adapted' && ctx.adapted) return { allow: false, reason: 'adapter-blocked' }
    if (policyMode === 'deny-ws' && ctx.upgrade) return { allow: false, reason: 'ws-blocked' }
    return { allow: true }
  })

  let loopbackHits = 0
  const fakeLoopback = {
    async cookieHeader() { return 'dsh-auth=ok' },
    async request() {
      loopbackHits += 1
      return {
        status: 200,
        contentType: 'application/json',
        contentLength: '11',
        cacheControl: 'no-store',
        extraHeaders: {},
        stream: Readable.from(['{"ok":true}']),
      }
    },
  }

  // Direct validatePluginCall check with server locator + method + upgrade
  const directOk = await validatePluginCall(
    { registry, getConsent: () => ({ 'policy-coop': true }), evaluatePolicy: policyReg.evaluate },
    {
      pluginName: 'policy-coop',
      pluginVersion: '1.0.0',
      pluginDigest: coopDecl.digest,
      routePath: '/pc/ws',
      rawQuery: '',
      method: 'GET',
      upgrade: true,
    },
    () => false,
    undefined,
    'dev-direct',
  )
  assert.equal(directOk.ok, true)
  assert.equal(seenContexts.at(-1).upgrade, true)
  assert.equal(seenContexts.at(-1).scope, 'server')
  assert.equal(seenContexts.at(-1).sessionId, undefined)

  const relay = await makeRelayServer({
    registry,
    getConsent: () => ({ 'policy-coop': true, 'policy-adapted': true }),
    loopback: fakeLoopback,
    adapters: [adapted],
    evaluatePolicy: policyReg.evaluate,
    shared: ['s1'],
    pluginTarget: () => ({ protocol: 'http:', port: 1 }),
  })
  try {
    // 1) Cooperative HTTP: GET allowed, POST denied by policy, throw fails closed.
    policyMode = 'deny-post'
    const getOk = await fetch(`${relay.url}/_dsh/zen-remote/relay/v1/plugin`, {
      method: 'POST',
      headers: {
        'x-zr-plugin': 'policy-coop',
        'x-zr-plugin-version': '1.0.0',
        'x-zr-plugin-digest': coopDecl.digest,
        'x-zr-path': '/pc/act',
        'x-zr-query': 'sessionId=s1',
        'x-zr-method': 'GET',
      },
    })
    assert.equal(getOk.status, 200)
    assert.equal(loopbackHits, 1)

    const postDenied = await fetch(`${relay.url}/_dsh/zen-remote/relay/v1/plugin`, {
      method: 'POST',
      headers: {
        'x-zr-plugin': 'policy-coop',
        'x-zr-plugin-version': '1.0.0',
        'x-zr-plugin-digest': coopDecl.digest,
        'x-zr-path': '/pc/act',
        'x-zr-query': 'sessionId=s1',
        'x-zr-method': 'POST',
      },
      body: '{}',
    })
    assert.equal(postDenied.status, 403)
    assert.equal(postDenied.headers.get('x-zen-remote-error'), 'writes-paused')
    assert.equal(loopbackHits, 1, 'denied cooperative call must never reach loopback')

    // 2) Adapter HTTP server-locator: allowed when policy allows, denied when policy denies or throws.
    policyMode = 'allow'
    const adpOk = await fetch(`${relay.url}/_dsh/zen-remote/relay/v1/plugin`, {
      method: 'POST',
      headers: {
        'x-zr-plugin': 'policy-adapted',
        'x-zr-plugin-version': '1.0.0',
        'x-zr-plugin-digest': adapted.digest,
        'x-zr-path': '/pa/server',
        'x-zr-query': '',
        'x-zr-method': 'GET',
      },
    })
    assert.equal(adpOk.status, 200)
    assert.equal(loopbackHits, 2)
    assert.equal(seenContexts.at(-1).adapted, true)
    assert.equal(seenContexts.at(-1).sessionId, undefined)

    policyMode = 'deny-adapted'
    const adpDenied = await fetch(`${relay.url}/_dsh/zen-remote/relay/v1/plugin`, {
      method: 'POST',
      headers: {
        'x-zr-plugin': 'policy-adapted',
        'x-zr-plugin-version': '1.0.0',
        'x-zr-plugin-digest': adapted.digest,
        'x-zr-path': '/pa/server',
        'x-zr-query': '',
        'x-zr-method': 'GET',
      },
    })
    assert.equal(adpDenied.status, 403)
    assert.equal(adpDenied.headers.get('x-zen-remote-error'), 'adapter-blocked')
    assert.equal(loopbackHits, 2)

    policyMode = 'throw'
    const adpThrow = await fetch(`${relay.url}/_dsh/zen-remote/relay/v1/plugin`, {
      method: 'POST',
      headers: {
        'x-zr-plugin': 'policy-adapted',
        'x-zr-plugin-version': '1.0.0',
        'x-zr-plugin-digest': adapted.digest,
        'x-zr-path': '/pa/server',
        'x-zr-query': '',
        'x-zr-method': 'GET',
      },
    })
    assert.equal(adpThrow.status, 403)
    assert.equal(adpThrow.headers.get('x-zen-remote-error'), 'policy-error')
    assert.equal(loopbackHits, 2)

    // 3) WS tunnel open: denied by policy and throw fails closed before upstream dial.
    policyMode = 'deny-ws'
    const wsDenied = await fetch(`${relay.url}/_dsh/zen-remote/relay/v1/plugin-tunnel/open`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-zr-plugin': 'policy-coop',
        'x-zr-plugin-version': '1.0.0',
        'x-zr-plugin-digest': coopDecl.digest,
        'x-zr-path': '/pc/ws',
        'x-zr-query': '',
      },
      body: JSON.stringify({ headers: { 'sec-websocket-key': 'k', 'sec-websocket-version': '13' } }),
    })
    assert.equal(wsDenied.status, 403)
    assert.equal(wsDenied.headers.get('x-zen-remote-error'), 'ws-blocked')
  } finally {
    await relay.stop()
  }
})

test('C4 + C6: adapter HTTP server-locator forwards cleanly, runs server hook, fails closed locally; cooperative rewriteIds preserves responseHeaders', async () => {
  let serverHookCalls = 0
  const adapter = normalizeAdapter({
    plugin: 'srv-adapter',
    versions: ['1.0.0'],
    routes: [{ path: '/sa/status', match: 'exact', locator: { in: 'server', from: 'query', name: 'serverId' } }],
    server: {
      request(ctx) {
        serverHookCalls += 1
        if (ctx.query.get('block') === '1') return { allow: false, reason: 'hook-blocked' }
        return { allow: true }
      },
    },
  }, '1.0.0')
  const rwDecl = {
    plugin: 'rw-hdr-panel',
    version: '1.0.0',
    routes: [{
      path: '/rw/list',
      scope: 'server',
      locator: { in: 'server', from: 'query', name: 'serverId' },
      rewriteIds: { fields: ['items[].sessionId'] },
      responseHeaders: ['etag', 'vary'],
    }],
  }
  const backend = await startFakeBackendDsh((_req, res, { url }) => {
    res.writeHead(200, {
      'content-type': 'application/json',
      etag: '"rw-1"',
      vary: 'accept',
      'retry-after': '30',
    })
    if (url.pathname === '/sa/status') {
      res.end(JSON.stringify({ adaptedRemote: true, query: url.search }))
      return
    }
    res.end(JSON.stringify({ items: [{ sessionId: 'rw-s1' }] }))
  })
  const serverReg = createBridgeRegistry()
  serverReg.registerNormalized(adapter.declaration)
  serverReg.register(rwDecl)
  const relay = await makeRelayServer({
    registry: serverReg,
    getConsent: () => ({ 'srv-adapter': true, 'rw-hdr-panel': true }),
    loopback: createPluginLoopback({
      getTarget: () => ({ protocol: 'http:', port: backend.port }),
      getTokenUrl: () => `${backend.url}/?token=t`,
    }),
    adapters: [adapter],
    shared: [],
  })
  const relayClient = makeRelayClientForServer(relay.url)
  const localHost = await startFakeHost({ saStatus: 0 }, (raw, hits) => {
    raw.register({
      kind: 'exact',
      path: '/sa/status',
      handler: (_req, res) => { hits.saStatus += 1; res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ local: true })) },
    })
  })
  localHost.registerLocalPlugin()
  const clientReg = createBridgeRegistry()
  clientReg.registerNormalized(adapter.declaration)
  clientReg.register(rwDecl)
  const handle = installPluginRouteIntercept({
    webServer: localHost.raw,
    registry: clientReg,
    adapters: [adapter],
    getRelayForServer: (id) => (id === SERVER_ID ? relayClient : undefined),
    getStatusForServer: () => [
      { plugin: 'srv-adapter', bridged: true, localVersion: '1.0.0', serverVersion: '1.0.0' },
      { plugin: 'rw-hdr-panel', bridged: true, localVersion: '1.0.0', serverVersion: '1.0.0' },
    ],
  })
  try {
    // Local adapter server-locator passes through.
    assert.deepEqual(await (await localHost.get('/sa/status')).json(), { local: true })
    assert.equal(localHost.hits.saStatus, 1)

    // Remote adapter server-locator strips query param and runs server hook.
    const ok = await localHost.get(`/sa/status?serverId=${SERVER_ID}&q=1`)
    assert.equal(ok.status, 200)
    assert.deepEqual(await ok.json(), { adaptedRemote: true, query: '?q=1' })
    assert.equal(serverHookCalls, 1)
    assert.equal(ok.headers.get('etag'), '"rw-1"')
    assert.equal(ok.headers.get('vary'), null, 'adapter does not forward vary')

    // Server hook refusal and invalid target both fail closed with local calls = 0.
    const hookDenied = await localHost.get(`/sa/status?serverId=${SERVER_ID}&block=1`)
    assert.equal(hookDenied.status, 503)
    assert.equal((await hookDenied.json()).error.reason, 'hook-blocked')
    const invalidTarget = await localHost.get('/sa/status?serverId=bad~srv')
    assert.equal(invalidTarget.status, 503)
    assert.equal((await invalidTarget.json()).error.reason, 'bad-query')
    assert.equal(localHost.hits.saStatus, 1)

    // Cooperative buffered rewriteIds route preserves declared responseHeaders and drops undeclared ones.
    const rwRes = await localHost.get(`/rw/list?serverId=${SERVER_ID}`)
    assert.equal(rwRes.status, 200)
    assert.equal(rwRes.headers.get('etag'), '"rw-1"')
    assert.equal(rwRes.headers.get('vary'), 'accept')
    assert.equal(rwRes.headers.get('retry-after'), null)
    assert.deepEqual(await rwRes.json(), { items: [{ sessionId: toVirtual(SERVER_ID, 'rw-s1') }] })
  } finally {
    handle.uninstall()
    await localHost.stop()
    await relay.stop()
    await backend.stop()
  }
})

// ---------------------------------------------------------------------------
// Hardening regressions: multi-ID/WS/thenable policy, server locator stripping,
// rewriteIds regex + depth cap, and method/upgrade precedence before policy
// ---------------------------------------------------------------------------

test('policy hardening: async rejected policy, custom thenable, and class instance fail closed without unhandled rejection', async () => {
  const reg = createBridgePolicyRegistry()
  const ctx = {
    plugin: 'p',
    version: '1.0.0',
    scope: 'session',
    method: 'GET',
    path: '/p/data',
    sessionId: 's1',
    device: 'dev-1',
    adapted: false,
    upgrade: false,
  }
  const unhandled = []
  const onUnhandled = (reason) => unhandled.push(reason)
  process.on('unhandledRejection', onUnhandled)
  try {
    const offAsyncReject = reg.register(async () => {
      throw new Error('async policy boom')
    })
    assert.deepEqual(reg.evaluate(ctx), { allow: false, reason: 'policy-error' })
    offAsyncReject()

    const offAsyncAllow = reg.register(async () => ({ allow: true }))
    assert.deepEqual(reg.evaluate(ctx), { allow: false, reason: 'policy-error' })
    offAsyncAllow()

    const offThenable = reg.register(() => ({ allow: true, then() {} }))
    assert.deepEqual(reg.evaluate(ctx), { allow: false, reason: 'policy-error' })
    offThenable()

    class NonPlainVerdict {
      constructor() {
        this.allow = true
      }
    }
    const offNonPlain = reg.register(() => new NonPlainVerdict())
    assert.deepEqual(reg.evaluate(ctx), { allow: false, reason: 'policy-error' })
    offNonPlain()

    const nullProtoAllow = Object.assign(Object.create(null), { allow: true })
    const offNullProto = reg.register(() => nullProtoAllow)
    assert.deepEqual(reg.evaluate(ctx), { allow: true })
    offNullProto()

    await new Promise((resolve) => setTimeout(resolve, 25))
    assert.deepEqual(unhandled, [], 'async rejected policy must never emit unhandledRejection')
  } finally {
    process.off('unhandledRejection', onUnhandled)
  }
})

test('policy hardening: multi-ID json-body HTTP smuggling is blocked for 2nd ID on both cooperative and adapter routes', async () => {
  const coopDecl = normalizeDeclaration({
    plugin: 'multi-coop',
    version: '1.0.0',
    routes: [
      { path: '/mc/batch', scope: 'session', methods: ['POST'], locator: { in: 'json-body', fields: ['sessionId', 'otherId', 'ids'] } },
    ],
  })
  const adapted = normalizeAdapter({
    plugin: 'multi-adapted',
    versions: ['1.0.0'],
    routes: [
      { path: '/ma/batch', match: 'exact', methods: ['POST'], locator: { in: 'json-body', fields: ['sessionId', 'otherId', 'ids'] } },
    ],
  }, '1.0.0')

  const registry = createBridgeRegistry()
  registry.register({
    plugin: 'multi-coop',
    version: '1.0.0',
    routes: [
      { path: '/mc/batch', scope: 'session', methods: ['POST'], locator: { in: 'json-body', fields: ['sessionId', 'otherId', 'ids'] } },
    ],
  })
  registry.registerNormalized(adapted.declaration)

  const policySeen = []
  let loopbackHits = 0
  const relay = await makeRelayServer({
    registry,
    getConsent: () => ({ 'multi-adapted': true }),
    loopback: {
      async cookieHeader() { return 'dsh-auth=ok' },
      async request() {
        loopbackHits += 1
        return {
          status: 200,
          contentType: 'application/json',
          contentLength: '11',
          cacheControl: 'no-store',
          extraHeaders: {},
          stream: Readable.from(['{"ok":true}']),
        }
      },
    },
    adapters: [adapted],
    evaluatePolicy: (ctx) => {
      policySeen.push(`${ctx.plugin}:${ctx.sessionId}`)
      if (ctx.sessionId === 's2') return { allow: false, reason: 's2-denied' }
      return { allow: true }
    },
    shared: ['s1', 's2'],
  })

  try {
    // Cooperative: single allowed ID succeeds.
    const coopOk = await fetch(`${relay.url}/_dsh/zen-remote/relay/v1/plugin`, {
      method: 'POST',
      headers: {
        'x-zr-plugin': 'multi-coop',
        'x-zr-plugin-version': '1.0.0',
        'x-zr-plugin-digest': coopDecl.digest,
        'x-zr-path': '/mc/batch',
        'x-zr-query': '',
        'x-zr-method': 'POST',
        'content-type': 'application/json',
      },
      body: JSON.stringify({ sessionId: 's1' }),
    })
    assert.equal(coopOk.status, 200)
    assert.equal(loopbackHits, 1)

    // Cooperative: smuggling s2 alongside s1 (across fields and inside array) is blocked.
    for (const payload of [{ sessionId: 's1', otherId: 's2' }, { ids: ['s1', 's2'] }]) {
      const coopBlocked = await fetch(`${relay.url}/_dsh/zen-remote/relay/v1/plugin`, {
        method: 'POST',
        headers: {
          'x-zr-plugin': 'multi-coop',
          'x-zr-plugin-version': '1.0.0',
          'x-zr-plugin-digest': coopDecl.digest,
          'x-zr-path': '/mc/batch',
          'x-zr-query': '',
          'x-zr-method': 'POST',
          'content-type': 'application/json',
        },
        body: JSON.stringify(payload),
      })
      assert.equal(coopBlocked.status, 403)
      assert.equal(coopBlocked.headers.get('x-zen-remote-error'), 's2-denied')
      assert.equal(loopbackHits, 1)
    }

    // Adapter: single allowed ID succeeds, smuggling s2 as 2nd ID is blocked.
    const adpOk = await fetch(`${relay.url}/_dsh/zen-remote/relay/v1/plugin`, {
      method: 'POST',
      headers: {
        'x-zr-plugin': 'multi-adapted',
        'x-zr-plugin-version': '1.0.0',
        'x-zr-plugin-digest': adapted.digest,
        'x-zr-path': '/ma/batch',
        'x-zr-query': '',
        'x-zr-method': 'POST',
        'content-type': 'application/json',
      },
      body: JSON.stringify({ ids: ['s1'] }),
    })
    assert.equal(adpOk.status, 200)
    assert.equal(loopbackHits, 2)

    const adpBlocked = await fetch(`${relay.url}/_dsh/zen-remote/relay/v1/plugin`, {
      method: 'POST',
      headers: {
        'x-zr-plugin': 'multi-adapted',
        'x-zr-plugin-version': '1.0.0',
        'x-zr-plugin-digest': adapted.digest,
        'x-zr-path': '/ma/batch',
        'x-zr-query': '',
        'x-zr-method': 'POST',
        'content-type': 'application/json',
      },
      body: JSON.stringify({ sessionId: 's1', otherId: 's2' }),
    })
    assert.equal(adpBlocked.status, 403)
    assert.equal(adpBlocked.headers.get('x-zen-remote-error'), 's2-denied')
    assert.equal(loopbackHits, 2)
    assert.ok(policySeen.includes('multi-coop:s2'))
    assert.ok(policySeen.includes('multi-adapted:s2'))
  } finally {
    await relay.stop()
  }
})

test('policy hardening: json-body WS frame policy denial tears down tunnel before upstream write (send, early head, and empty array)', async () => {
  const wsDecl = normalizeDeclaration({
    plugin: 'ws-policy-panel',
    version: '1.0.0',
    routes: [
      { path: '/wsp/watch', scope: 'session', upgrade: true, locator: { in: 'json-body', fields: ['threadIds'] } },
    ],
  })
  const registry = createBridgeRegistry()
  registry.register({
    plugin: 'ws-policy-panel',
    version: '1.0.0',
    routes: [
      { path: '/wsp/watch', scope: 'session', upgrade: true, locator: { in: 'json-body', fields: ['threadIds'] } },
    ],
  })

  const upstreamFrames = []
  const upstreamSrv = await startHttpServer(
    (_req, res) => { res.writeHead(404); res.end() },
    (_req, socket, head) => {
      socket.on('error', () => {})
      socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n')
      let buf = head.length > 0 ? Buffer.from(head) : Buffer.alloc(0)
      const drain = () => {
        const parsed = parseRfc6455Frames(buf)
        buf = buf.subarray(parsed.consumed)
        for (const f of parsed.frames) {
          if (f.opcode === 0x1) upstreamFrames.push(f.payload.toString('utf8'))
        }
      }
      if (buf.length > 0) drain()
      socket.on('data', (chunk) => {
        buf = Buffer.concat([buf, chunk])
        drain()
      })
    },
  )

  let denyEmpty = false
  const policySeen = []
  const tunnel = createPluginTunnel({
    bridge: {
      registry,
      getConsent: () => ({}),
      loopback: { async cookieHeader() { return 'dsh-auth=ok' } },
      evaluatePolicy: (ctx) => {
        policySeen.push(ctx)
        if (ctx.sessionId === 's-denied') return { allow: false, reason: 'ws-session-denied' }
        if (denyEmpty && ctx.sessionId === undefined) return { allow: false, reason: 'ws-empty-denied' }
        return { allow: true }
      },
    },
    getTarget: () => ({ protocol: 'http:', port: upstreamSrv.port }),
    isAccessible: (id) => id === 's-ok' || id === 's-denied',
    heartbeatMs: 60_000,
  })
  const tunnelSrv = await startHttpServer((req, res) => {
    const pathname = new URL(req.url ?? '/', 'http://x').pathname
    if (pathname === '/open') void tunnel.open(req, res)
    else if (pathname === '/send') void tunnel.send(req, res)
    else if (pathname === '/close') void tunnel.close(req, res)
    else { res.writeHead(404); res.end() }
  })

  const openOne = async (headBuf) => {
    const res = await fetch(`${tunnelSrv.url}/open`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-zen-remote-device': 'dev-ws',
        'x-zr-plugin': 'ws-policy-panel',
        'x-zr-plugin-version': '1.0.0',
        'x-zr-plugin-digest': wsDecl.digest,
        'x-zr-path': '/wsp/watch',
        'x-zr-query': '',
      },
      body: JSON.stringify({
        headers: { 'sec-websocket-key': 'dGhlIHNhbXBsZSBub25jZQ==', 'sec-websocket-version': '13' },
        ...(headBuf !== undefined ? { head: headBuf.toString('base64') } : {}),
      }),
    })
    assert.equal(res.status, 200)
    const reader = res.body.getReader()
    const first = await reader.read()
    const line = JSON.parse(Buffer.from(first.value).toString('utf8').split('\n')[0])
    return { tunnelId: line.tunnel, reader }
  }

  try {
    // 1) send() with allowed ID passes to upstream; send() with denied 2nd ID answers 403 and tears down before upstream write.
    const t1 = await openOne()
    const okFrame = encodeRfc6455Frame(0x1, Buffer.from(JSON.stringify({ threadIds: ['s-ok'] })), true, true)
    const sendOk = await fetch(`${tunnelSrv.url}/send`, {
      method: 'POST',
      headers: { 'x-zen-remote-device': 'dev-ws', 'x-zr-tunnel': t1.tunnelId, 'x-zr-seq': '0' },
      body: okFrame,
    })
    assert.equal(sendOk.status, 200)

    const badFrame = encodeRfc6455Frame(0x1, Buffer.from(JSON.stringify({ threadIds: ['s-ok', 's-denied'] })), true, true)
    const sendBad = await fetch(`${tunnelSrv.url}/send`, {
      method: 'POST',
      headers: { 'x-zen-remote-device': 'dev-ws', 'x-zr-tunnel': t1.tunnelId, 'x-zr-seq': '1' },
      body: badFrame,
    })
    assert.equal(sendBad.status, 403)
    assert.equal(sendBad.headers.get('x-zen-remote-error'), 'ws-session-denied')
    assert.equal(tunnel.tunnelCount(), 0, 'denied frame must tear down tunnel immediately')
    await t1.reader.cancel().catch(() => {})

    // 2) Early head frame in open() with denied ID tears down before writing frame bytes upstream.
    const earlyBad = encodeRfc6455Frame(0x1, Buffer.from(JSON.stringify({ threadIds: ['s-denied'] })), true, true)
    const t2 = await openOne(earlyBad)
    assert.equal(tunnel.tunnelCount(), 0, 'denied early head frame tears down tunnel')
    await t2.reader.cancel().catch(() => {})

    // 3) Empty threadIds: [] frame triggers policy with sessionId: undefined and tears down when denied.
    const t3 = await openOne()
    denyEmpty = true
    const emptyFrame = encodeRfc6455Frame(0x1, Buffer.from(JSON.stringify({ threadIds: [] })), true, true)
    const sendEmpty = await fetch(`${tunnelSrv.url}/send`, {
      method: 'POST',
      headers: { 'x-zen-remote-device': 'dev-ws', 'x-zr-tunnel': t3.tunnelId, 'x-zr-seq': '0' },
      body: emptyFrame,
    })
    assert.equal(sendEmpty.status, 403)
    assert.equal(sendEmpty.headers.get('x-zen-remote-error'), 'ws-empty-denied')
    assert.equal(tunnel.tunnelCount(), 0)
    await t3.reader.cancel().catch(() => {})

    await new Promise((resolve) => setTimeout(resolve, 30))
    assert.deepEqual(upstreamFrames, [JSON.stringify({ threadIds: ['s-ok'] })], 'denied frames must never reach upstream WS handler')
    assert.ok(policySeen.some((c) => c.upgrade === true && c.sessionId === 's-denied'))
  } finally {
    await tunnelSrv.stop()
    await upstreamSrv.stop()
  }
})

test('server locator hardening: header conflict rejected at declaration; direct host relay strips server query and header before loopback', async () => {
  // 1) Cooperative declaration rejects server header locator duplicated in requestHeaders.
  assert.throws(
    () => normalizeDeclaration({
      plugin: 'hdr-conflict',
      version: '1.0.0',
      routes: [{
        path: '/hc/list',
        scope: 'server',
        locator: { in: 'server', from: 'header', name: 'x-target-host' },
        requestHeaders: ['x-target-host', 'x-other'],
      }],
    }),
    /routes\[0\]\.requestHeaders: cannot include server locator header "x-target-host"/,
  )

  // 2) Direct host relay strips server query param on BOTH cooperative and adapter routes,
  // and strips server locator header even if present in a pre-normalized declaration.
  const coopQueryDecl = normalizeDeclaration({
    plugin: 'strip-coop',
    version: '1.0.0',
    routes: [{ path: '/sc/roster', scope: 'server', locator: { in: 'server', from: 'query', name: 'targetHost' } }],
  })
  const coopPreNormHeader = {
    plugin: 'strip-hdr',
    version: '1.0.0',
    digest: '0123456789abcdef',
    routes: [{
      path: '/sh/roster',
      scope: 'server',
      sessionParam: 'sessionId',
      stream: false,
      methods: undefined,
      maxBody: undefined,
      upgrade: undefined,
      locator: { in: 'server', from: 'header', name: 'x-target-host' },
      requestHeaders: ['x-target-host', 'x-trace-id'],
    }],
  }
  const adaptedQuery = normalizeAdapter({
    plugin: 'strip-adp',
    versions: ['1.0.0'],
    routes: [{ path: '/sa/roster', match: 'exact', locator: { in: 'server', from: 'query', name: 'targetHost' } }],
  }, '1.0.0')

  const registry = createBridgeRegistry()
  registry.register({
    plugin: 'strip-coop',
    version: '1.0.0',
    routes: [{ path: '/sc/roster', scope: 'server', locator: { in: 'server', from: 'query', name: 'targetHost' } }],
  })
  registry.registerNormalized(coopPreNormHeader)
  registry.registerNormalized(adaptedQuery.declaration)

  const seenLoopback = []
  const relay = await makeRelayServer({
    registry,
    getConsent: () => ({ 'strip-coop': true, 'strip-hdr': true, 'strip-adp': true }),
    loopback: {
      async cookieHeader() { return 'dsh-auth=ok' },
      async request(method, routePath, query, headers) {
        seenLoopback.push({ method, routePath, query, extraHeaders: headers.extraHeaders })
        return {
          status: 200,
          contentType: 'application/json',
          contentLength: '11',
          cacheControl: 'no-store',
          extraHeaders: {},
          stream: Readable.from(['{"ok":true}']),
        }
      },
    },
    adapters: [adaptedQuery],
  })

  try {
    const r1 = await fetch(`${relay.url}/_dsh/zen-remote/relay/v1/plugin`, {
      method: 'POST',
      headers: {
        'x-zr-plugin': 'strip-coop',
        'x-zr-plugin-version': '1.0.0',
        'x-zr-plugin-digest': coopQueryDecl.digest,
        'x-zr-path': '/sc/roster',
        'x-zr-query': 'targetHost=srv-1&keep=yes',
      },
    })
    assert.equal(r1.status, 200)
    assert.equal(seenLoopback.at(-1).query, 'keep=yes')

    const r2 = await fetch(`${relay.url}/_dsh/zen-remote/relay/v1/plugin`, {
      method: 'POST',
      headers: {
        'x-zr-plugin': 'strip-adp',
        'x-zr-plugin-version': '1.0.0',
        'x-zr-plugin-digest': adaptedQuery.digest,
        'x-zr-path': '/sa/roster',
        'x-zr-query': 'targetHost=srv-1&keep=yes',
      },
    })
    assert.equal(r2.status, 200)
    assert.equal(seenLoopback.at(-1).query, 'keep=yes')

    const r3 = await fetch(`${relay.url}/_dsh/zen-remote/relay/v1/plugin`, {
      method: 'POST',
      headers: {
        'x-zr-plugin': 'strip-hdr',
        'x-zr-plugin-version': '1.0.0',
        'x-zr-plugin-digest': coopPreNormHeader.digest,
        'x-zr-path': '/sh/roster',
        'x-zr-query': '',
        'x-zr-fwd-x-target-host': 'srv-1',
        'x-zr-fwd-x-trace-id': 'tr-9',
      },
    })
    assert.equal(r3.status, 200)
    assert.deepEqual(seenLoopback.at(-1).extraHeaders, { 'x-trace-id': 'tr-9' })
  } finally {
    await relay.stop()
  }
})

test('rewriteIds.fields hardening: rejects unbalanced brackets and >16 array depth while accepting valid [][] and [].sessionId', () => {
  for (const bad of ['[]]', '[]]]', 'items[]]', `a${'[]'.repeat(17)}`, `a${'[]'.repeat(9)}.b${'[]'.repeat(8)}`]) {
    assert.throws(
      () => normalizeDeclaration({
        plugin: 'rw-bad',
        version: '1.0.0',
        routes: [{ path: '/rw/bad', scope: 'session', rewriteIds: { fields: [bad] } }],
      }),
      /rewriteIds\.fields/,
      `must reject ${bad}`,
    )
  }
  for (const good of ['[]', '[][]', '[].sessionId', '[][].id', 'items.[].sessionId', `a${'[]'.repeat(16)}`]) {
    assert.doesNotThrow(
      () => normalizeDeclaration({
        plugin: 'rw-good',
        version: '1.0.0',
        routes: [{ path: '/rw/good', scope: 'session', rewriteIds: { fields: [good] } }],
      }),
      `must accept ${good}`,
    )
  }
})

test('validation precedence: undeclared method returns 405 before json-body read and policy; non-upgrade tunnel open returns 404 before policy', async () => {
  const decl = normalizeDeclaration({
    plugin: 'prec-panel',
    version: '1.0.0',
    routes: [
      { path: '/pr/body', scope: 'session', methods: ['POST'], locator: { in: 'json-body', fields: ['sessionId'] } },
      { path: '/pr/http', scope: 'session', methods: ['GET'] },
    ],
  })
  const registry = createBridgeRegistry()
  registry.register({
    plugin: 'prec-panel',
    version: '1.0.0',
    routes: [
      { path: '/pr/body', scope: 'session', methods: ['POST'], locator: { in: 'json-body', fields: ['sessionId'] } },
      { path: '/pr/http', scope: 'session', methods: ['GET'] },
    ],
  })

  let bodyReadCalls = 0
  let policyCalls = 0
  const denyAll = () => {
    policyCalls += 1
    return { allow: false, reason: 'policy-denied' }
  }

  // Undeclared DELETE on POST-only json-body route must return 405 without calling readJsonBody or policy.
  const methodRes = await validatePluginCall(
    { registry, getConsent: () => ({}), evaluatePolicy: denyAll },
    {
      pluginName: 'prec-panel',
      pluginVersion: '1.0.0',
      pluginDigest: decl.digest,
      routePath: '/pr/body',
      rawQuery: '',
      method: 'DELETE',
      upgrade: false,
    },
    () => true,
    async () => {
      bodyReadCalls += 1
      return { kind: 'body', buffered: Buffer.from('{}'), parsed: {} }
    },
    'dev-1',
  )
  assert.deepEqual(methodRes, { ok: false, status: 405, code: 'method-undeclared' })
  assert.equal(bodyReadCalls, 0, 'undeclared method must not buffer json-body')
  assert.equal(policyCalls, 0, 'undeclared method must not invoke policy')

  // Non-upgrade route on tunnel open must return 404 route-undeclared without invoking policy.
  const upgradeRes = await validatePluginCall(
    { registry, getConsent: () => ({}), evaluatePolicy: denyAll },
    {
      pluginName: 'prec-panel',
      pluginVersion: '1.0.0',
      pluginDigest: decl.digest,
      routePath: '/pr/http',
      rawQuery: 'sessionId=s1',
      method: 'GET',
      upgrade: true,
    },
    (id) => id === 's1',
    undefined,
    'dev-1',
  )
  assert.deepEqual(upgradeRes, { ok: false, status: 404, code: 'route-undeclared' })
  assert.equal(policyCalls, 0, 'non-upgrade tunnel open must not invoke policy')
})

test('policy header-safety: non-ASCII and control-char reasons coerce to policy-error across HTTP coop, HTTP adapter, WS open, and WS send', async () => {
  assert.equal(isHeaderSafeBridgeReason('policy-error'), true)
  assert.equal(isHeaderSafeBridgeReason('x'), true)
  assert.equal(isHeaderSafeBridgeReason('rate limited'), true)
  assert.equal(isHeaderSafeBridgeReason('a'.repeat(128)), true)
  assert.equal(isHeaderSafeBridgeReason('a'.repeat(129)), false)
  assert.equal(isHeaderSafeBridgeReason(''), false)
  assert.equal(isHeaderSafeBridgeReason(' leading'), false)
  assert.equal(isHeaderSafeBridgeReason('trailing '), false)
  assert.equal(isHeaderSafeBridgeReason('策略拒绝'), false)
  assert.equal(isHeaderSafeBridgeReason('bad\x07reason'), false)
  assert.equal(isHeaderSafeBridgeReason('bad\r\nreason'), false)
  assert.equal(isHeaderSafeBridgeReason(123), false)

  const coopDecl = normalizeDeclaration({
    plugin: 'hdr-safe-coop',
    version: '1.0.0',
    routes: [
      { path: '/hsc/data', scope: 'session', methods: ['GET'] },
      { path: '/hsc/ws', scope: 'session', upgrade: true, locator: { in: 'json-body', fields: ['threadIds'] } },
    ],
  })
  const adapted = normalizeAdapter({
    plugin: 'hdr-safe-adapted',
    versions: ['1.0.0'],
    routes: [{ path: '/hsa/data', match: 'exact', locator: { in: 'query', name: 'sessionId' } }],
  }, '1.0.0')

  const registry = createBridgeRegistry()
  registry.register({
    plugin: 'hdr-safe-coop',
    version: '1.0.0',
    routes: [
      { path: '/hsc/data', scope: 'session', methods: ['GET'] },
      { path: '/hsc/ws', scope: 'session', upgrade: true, locator: { in: 'json-body', fields: ['threadIds'] } },
    ],
  })
  registry.registerNormalized(adapted.declaration)

  let policyReason = '策略拒绝'
  let allowWsOpen = false
  let loopbackHits = 0
  const upstreamFrames = []
  const upstreamSrv = await startHttpServer(
    (_req, res) => { res.writeHead(404); res.end() },
    (_req, socket, head) => {
      socket.on('error', () => {})
      socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n')
      let buf = head.length > 0 ? Buffer.from(head) : Buffer.alloc(0)
      const drain = () => {
        const parsed = parseRfc6455Frames(buf)
        buf = buf.subarray(parsed.consumed)
        for (const f of parsed.frames) {
          if (f.opcode === 0x1) upstreamFrames.push(f.payload.toString('utf8'))
        }
      }
      if (buf.length > 0) drain()
      socket.on('data', (chunk) => {
        buf = Buffer.concat([buf, chunk])
        drain()
      })
    },
  )

  const evaluatePolicy = (ctx) => {
    if (ctx.upgrade && allowWsOpen && ctx.sessionId === undefined) return { allow: true }
    return { allow: false, reason: policyReason }
  }
  const relay = await makeRelayServer({
    registry,
    getConsent: () => ({ 'hdr-safe-adapted': true }),
    loopback: {
      async cookieHeader() { return 'dsh-auth=ok' },
      async request() {
        loopbackHits += 1
        return {
          status: 200,
          contentType: 'application/json',
          contentLength: '11',
          cacheControl: 'no-store',
          extraHeaders: {},
          stream: Readable.from(['{"ok":true}']),
        }
      },
    },
    adapters: [adapted],
    evaluatePolicy,
    shared: ['s1'],
    pluginTarget: () => ({ protocol: 'http:', port: upstreamSrv.port }),
  })

  const directTunnel = createPluginTunnel({
    bridge: {
      registry,
      getConsent: () => ({}),
      loopback: { async cookieHeader() { return 'dsh-auth=ok' } },
      evaluatePolicy,
    },
    getTarget: () => ({ protocol: 'http:', port: upstreamSrv.port }),
    isAccessible: (id) => id === 's1',
    heartbeatMs: 60_000,
  })
  const tunnelSrv = await startHttpServer((req, res) => {
    const pathname = new URL(req.url ?? '/', 'http://x').pathname
    if (pathname === '/open') void directTunnel.open(req, res)
    else if (pathname === '/send') void directTunnel.send(req, res)
    else if (pathname === '/close') void directTunnel.close(req, res)
    else { res.writeHead(404); res.end() }
  })

  try {
    for (const badReason of ['策略拒绝', 'bad\x07reason', ' padded ', 'a'.repeat(129)]) {
      policyReason = badReason
      allowWsOpen = false

      const coopRes = await fetch(`${relay.url}/_dsh/zen-remote/relay/v1/plugin`, {
        method: 'POST',
        headers: {
          'x-zr-plugin': 'hdr-safe-coop',
          'x-zr-plugin-version': '1.0.0',
          'x-zr-plugin-digest': coopDecl.digest,
          'x-zr-path': '/hsc/data',
          'x-zr-query': 'sessionId=s1',
          'x-zr-method': 'GET',
        },
      })
      assert.equal(coopRes.status, 403)
      assert.equal(coopRes.headers.get('x-zen-remote-error'), 'policy-error')
      assert.equal((await coopRes.json()).error.code, 'policy-error')

      const adpRes = await fetch(`${relay.url}/_dsh/zen-remote/relay/v1/plugin`, {
        method: 'POST',
        headers: {
          'x-zr-plugin': 'hdr-safe-adapted',
          'x-zr-plugin-version': '1.0.0',
          'x-zr-plugin-digest': adapted.digest,
          'x-zr-path': '/hsa/data',
          'x-zr-query': 'sessionId=s1',
          'x-zr-method': 'GET',
        },
      })
      assert.equal(adpRes.status, 403)
      assert.equal(adpRes.headers.get('x-zen-remote-error'), 'policy-error')
      assert.equal((await adpRes.json()).error.code, 'policy-error')

      const wsOpenRes = await fetch(`${relay.url}/_dsh/zen-remote/relay/v1/plugin-tunnel/open`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-zr-plugin': 'hdr-safe-coop',
          'x-zr-plugin-version': '1.0.0',
          'x-zr-plugin-digest': coopDecl.digest,
          'x-zr-path': '/hsc/ws',
          'x-zr-query': '',
        },
        body: JSON.stringify({ headers: { 'sec-websocket-key': 'dGhlIHNhbXBsZSBub25jZQ==', 'sec-websocket-version': '13' } }),
      })
      assert.equal(wsOpenRes.status, 403)
      assert.equal(wsOpenRes.headers.get('x-zen-remote-error'), 'policy-error')
      assert.equal((await wsOpenRes.json()).error.code, 'policy-error')

      // WS send() denies with coerced policy-error, tears down immediately, and rejects seq+1.
      allowWsOpen = true
      const openedRes = await fetch(`${tunnelSrv.url}/open`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-zen-remote-device': 'dev-safe',
          'x-zr-plugin': 'hdr-safe-coop',
          'x-zr-plugin-version': '1.0.0',
          'x-zr-plugin-digest': coopDecl.digest,
          'x-zr-path': '/hsc/ws',
          'x-zr-query': '',
        },
        body: JSON.stringify({ headers: { 'sec-websocket-key': 'dGhlIHNhbXBsZSBub25jZQ==', 'sec-websocket-version': '13' } }),
      })
      assert.equal(openedRes.status, 200)
      const reader = openedRes.body.getReader()
      const first = await reader.read()
      const { tunnel: tunnelId } = JSON.parse(Buffer.from(first.value).toString('utf8').split('\n')[0])
      assert.equal(directTunnel.tunnelCount(), 1)

      const frame0 = encodeRfc6455Frame(0x1, Buffer.from(JSON.stringify({ threadIds: ['s1'] })), true, true)
      const send0 = await fetch(`${tunnelSrv.url}/send`, {
        method: 'POST',
        headers: { 'x-zen-remote-device': 'dev-safe', 'x-zr-tunnel': tunnelId, 'x-zr-seq': '0' },
        body: frame0,
      })
      assert.equal(send0.status, 403)
      assert.equal(send0.headers.get('x-zen-remote-error'), 'policy-error')
      assert.equal((await send0.json()).error.code, 'policy-error')
      assert.equal(directTunnel.tunnelCount(), 0)

      const send1 = await fetch(`${tunnelSrv.url}/send`, {
        method: 'POST',
        headers: { 'x-zen-remote-device': 'dev-safe', 'x-zr-tunnel': tunnelId, 'x-zr-seq': '1' },
        body: frame0,
      })
      assert.equal(send1.status, 404)
      assert.equal(send1.headers.get('x-zen-remote-error'), 'tunnel-unknown')
      await reader.cancel().catch(() => {})
    }

    // Even if response writing throws during send() denial, teardown runs first so tunnelCount() hits 0.
    allowWsOpen = true
    policyReason = 'blocked'
    const openedRes = await fetch(`${tunnelSrv.url}/open`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-zen-remote-device': 'dev-safe',
        'x-zr-plugin': 'hdr-safe-coop',
        'x-zr-plugin-version': '1.0.0',
        'x-zr-plugin-digest': coopDecl.digest,
        'x-zr-path': '/hsc/ws',
        'x-zr-query': '',
      },
      body: JSON.stringify({ headers: { 'sec-websocket-key': 'dGhlIHNhbXBsZSBub25jZQ==', 'sec-websocket-version': '13' } }),
    })
    const reader = openedRes.body.getReader()
    const first = await reader.read()
    const { tunnel: tunnelId } = JSON.parse(Buffer.from(first.value).toString('utf8').split('\n')[0])
    assert.equal(directTunnel.tunnelCount(), 1)

    const fakeReq = Readable.from([encodeRfc6455Frame(0x1, Buffer.from(JSON.stringify({ threadIds: ['s1'] })), true, true)])
    fakeReq.headers = {
      'x-zen-remote-device': 'dev-safe',
      'x-zr-tunnel': tunnelId,
      'x-zr-seq': '0',
    }
    const throwingRes = {
      setHeader() { throw new Error('simulated header write failure') },
    }
    await assert.rejects(() => directTunnel.send(fakeReq, throwingRes), /simulated header write failure/)
    assert.equal(directTunnel.tunnelCount(), 0, 'teardown must complete before error response write')
    await reader.cancel().catch(() => {})

    await new Promise((resolve) => setTimeout(resolve, 25))
    assert.equal(loopbackHits, 0)
    assert.deepEqual(upstreamFrames, [])
  } finally {
    await tunnelSrv.stop()
    await relay.stop()
    await upstreamSrv.stop()
  }
})

test('diagnostics refusalsByReason uses null-prototype map so prototype keys count cleanly as numbers', async () => {
  let denyReason = 'toString'
  const adapter = normalizeAdapter({
    plugin: 'proto-reason-plugin',
    versions: ['1.0.0'],
    routes: [
      {
        path: '/prp/check',
        match: 'exact',
        locator: { in: 'query', name: 'sessionId' },
        deny: () => denyReason,
      },
    ],
  }, '1.0.0')

  const localHost = await startFakeHost({ check: 0 }, (raw, hits) => {
    raw.register({
      kind: 'exact',
      path: '/prp/check',
      handler: (_req, res) => { hits.check += 1; res.writeHead(200); res.end('local') },
    })
  })
  localHost.registerLocalPlugin()

  const clientRegistry = createBridgeRegistry()
  clientRegistry.registerNormalized(adapter.declaration)
  const relayClient = createMemoryRelayClient()
  const handle = installPluginRouteIntercept({
    webServer: localHost.raw,
    registry: clientRegistry,
    adapters: [adapter],
    relay: relayClient,
    getServerId: () => SERVER_ID,
    getStatus: () => [{ plugin: 'proto-reason-plugin', bridged: true, localVersion: '1.0.0', serverVersion: '1.0.0' }],
  })

  try {
    const r1 = await localHost.get(`/prp/check?sessionId=${encodeURIComponent(toVirtual(SERVER_ID, 's1'))}`)
    assert.equal(r1.status, 503)
    assert.equal((await r1.json()).error.reason, 'toString')

    const r2 = await localHost.get(`/prp/check?sessionId=${encodeURIComponent(toVirtual(SERVER_ID, 's1'))}`)
    assert.equal(r2.status, 503)

    denyReason = 'constructor'
    const r3 = await localHost.get(`/prp/check?sessionId=${encodeURIComponent(toVirtual(SERVER_ID, 's1'))}`)
    assert.equal(r3.status, 503)
    assert.equal((await r3.json()).error.reason, 'constructor')

    const counts = handle.diagnostics().refusalsByReason
    assert.equal(counts.toString, 2)
    assert.equal(counts.constructor, 1)
    assert.equal(typeof counts.toString, 'number')
    assert.equal(typeof counts.constructor, 'number')
    assert.equal(localHost.hits.check, 0)
  } finally {
    handle.uninstall()
    await localHost.stop()
  }
})
