'use strict'

const { describe, it } = require('node:test')
const assert = require('node:assert/strict')
const crypto = require('node:crypto')
const path = require('node:path')
const { pathToFileURL } = require('node:url')

const HTTP_PIPELINE_URL = pathToFileURL(path.join(__dirname, '..', 'lib', 'plugin-route-intercept', 'http-pipeline.js')).href
const WS_PIPELINE_URL = pathToFileURL(path.join(__dirname, '..', 'lib', 'plugin-route-intercept', 'ws-pipeline.js')).href
const INTERCEPT_URL = pathToFileURL(path.join(__dirname, '..', 'lib', 'plugin-route-intercept.js')).href
const BRIDGE_URL = pathToFileURL(path.join(__dirname, '..', 'lib', 'plugin-bridge.js')).href
const ADAPTER_CORE_URL = pathToFileURL(path.join(__dirname, '..', 'lib', 'plugin-adapter-core.js')).href
const VIRTUAL_ID_URL = pathToFileURL(path.join(__dirname, '..', 'lib', 'virtual-id.js')).href

async function loadModules() {
  const [httpPipe, wsPipe, intercept, bridge, adapterCore, virtualId] = await Promise.all([
    import(HTTP_PIPELINE_URL),
    import(WS_PIPELINE_URL),
    import(INTERCEPT_URL),
    import(BRIDGE_URL),
    import(ADAPTER_CORE_URL),
    import(VIRTUAL_ID_URL),
  ])
  return { httpPipe, wsPipe, intercept, bridge, adapterCore, virtualId }
}

function createMockRes() {
  const headers = {}
  let statusCode = 0
  let body = ''
  let headersSent = false
  let destroyed = false
  return {
    get headersSent() { return headersSent },
    get destroyed() { return destroyed },
    get statusCode() { return statusCode },
    get headers() { return headers },
    get body() { return body },
    setHeader(k, v) { headers[String(k).toLowerCase()] = v },
    writeHead(code, hdrs) {
      statusCode = code
      headersSent = true
      if (hdrs) {
        for (const [k, v] of Object.entries(hdrs)) {
          headers[k.toLowerCase()] = v
        }
      }
    },
    end(chunk) {
      headersSent = true
      if (chunk !== undefined) body += String(chunk)
    },
    destroy() {
      destroyed = true
    },
  }
}

describe('plugin-route-intercept unified HTTP & WS pipeline helpers', () => {
  it('tracks single-point refusals and throttles duplicate refusal logs per window', async () => {
    const { httpPipe, bridge } = await loadModules()
    let clock = 1_000
    const logged = []
    const debugged = []
    const telemetry = []

    const ctx = httpPipe.createProxyContext(
      {
        webServer: {},
        registry: bridge.createBridgeRegistry(),
        getRelayForServer: () => undefined,
        getStatusForServer: () => [],
        log: (fmt, ...args) => { logged.push({ fmt, args }) },
        debug: (fmt, ...args) => { debugged.push({ fmt, args }) },
        onTelemetryRefusal: (reason) => { telemetry.push(reason) },
        refusalLogWindowMs: 300_000,
        refusalTelemetryWindowMs: 60_000,
        now: () => clock,
      },
      () => ({ ok: true }),
    )

    ctx.recordRefusal('my-plugin', 'offline')
    ctx.recordRefusal('my-plugin', 'offline')
    ctx.recordRefusal('my-plugin', 'unbridged')
    const diag = ctx.diagnostics()
    assert.equal(diag.refused, 3)
    assert.deepEqual(diag.refusalsByReason, { offline: 2, unbridged: 1 })
    assert.equal(diag.recentFailures.length, 3)

    // Log throttling: 1st goes to log, 2nd & 3rd within 5-minute window go to debug
    ctx.logRefusal('route', 'my-plugin', 'offline')
    clock += 10_000
    ctx.logRefusal('route', 'my-plugin', 'offline')
    clock += 10_000
    ctx.logRefusal('route', 'my-plugin', 'offline')
    assert.equal(logged.length, 1)
    assert.equal(debugged.length, 2)

    // After window elapses, next call goes to log with suppressed count = 2
    clock += 300_000
    ctx.logRefusal('route', 'my-plugin', 'offline')
    assert.equal(logged.length, 2)
    assert.ok(logged[1].args.includes(2))

    // WS telemetry refusal throttling
    telemetry.length = 0
    ctx.emitTelemetryWsRefusal('my-plugin', 'offline')
    ctx.emitTelemetryWsRefusal('my-plugin', 'offline')
    assert.deepEqual(telemetry, ['offline'])
    clock += 60_000
    ctx.emitTelemetryWsRefusal('my-plugin', 'offline')
    assert.deepEqual(telemetry, ['offline', 'offline'])
  })

  it('validates and strips loopback bypass header with constant-time comparison', async () => {
    const { httpPipe, bridge } = await loadModules()
    const ctx = httpPipe.createProxyContext(
      {
        webServer: {},
        registry: bridge.createBridgeRegistry(),
        getRelayForServer: () => undefined,
        getStatusForServer: () => [],
        loopbackSecret: 'secret-token-123',
      },
      () => ({ ok: true }),
    )

    const goodReq = { headers: { 'x-zen-remote-loopback': 'secret-token-123' } }
    assert.equal(ctx.isLoopbackBypass(goodReq), true)
    assert.equal('x-zen-remote-loopback' in goodReq.headers, false)

    const badReq = { headers: { 'x-zen-remote-loopback': 'wrong-token' } }
    assert.equal(ctx.isLoopbackBypass(badReq), false)
    assert.equal(badReq.headers['x-zen-remote-loopback'], 'wrong-token')
  })

  it('routes handleHttpProxyError to 413, 503 unbridged, or socket destroy', async () => {
    const { httpPipe, bridge } = await loadModules()
    const ctx = httpPipe.createProxyContext(
      {
        webServer: {},
        registry: bridge.createBridgeRegistry(),
        getRelayForServer: () => undefined,
        getStatusForServer: () => [],
      },
      () => ({ ok: true }),
    )

    const res413 = createMockRes()
    ctx.handleHttpProxyError({
      res: res413,
      plugin: 'p1',
      error: new Error('too big'),
      bodyGateFailed: true,
      aborted: false,
    })
    assert.equal(res413.statusCode, 413)
    assert.equal(JSON.parse(res413.body).error.code, 'zr-plugin-body-too-large')

    const res503 = createMockRes()
    ctx.handleHttpProxyError({
      res: res503,
      plugin: 'p1',
      error: Object.assign(new Error('aborted'), { code: 'aborted' }),
      bodyGateFailed: false,
      aborted: false,
    })
    assert.equal(res503.statusCode, 503)
    assert.equal(res503.headers['x-zen-remote'], 'unbridged')
    assert.equal(JSON.parse(res503.body).error.reason, 'offline')

    const resAborted = createMockRes()
    ctx.handleHttpProxyError({
      res: resAborted,
      plugin: 'p1',
      error: new Error('disconnect'),
      bodyGateFailed: false,
      aborted: true,
    })
    assert.equal(resAborted.destroyed, true)
    assert.equal(resAborted.statusCode, 0)
  })

  it('resolves serverOfHits and rewrites real ids via deepRewriteIds and rewriteIdsAtFields', async () => {
    const { httpPipe, bridge, virtualId } = await loadModules()
    const srvA = 'a1b2c3d4'
    const srvB = 'deadbeef'
    const fakeRelayA = { id: 'relayA' }
    const ctx = httpPipe.createProxyContext(
      {
        webServer: {},
        registry: bridge.createBridgeRegistry(),
        getRelayForServer: (sid) => (sid === srvA ? fakeRelayA : undefined),
        getStatusForServer: () => [],
      },
      () => ({ ok: true }),
    )

    const vA1 = virtualId.toVirtual(srvA, 's1')
    const vA2 = virtualId.toVirtual(srvA, 's2')
    const vB1 = virtualId.toVirtual(srvB, 's1')

    assert.deepEqual(ctx.serverOfHits([{ value: vA1 }, { value: vA2 }]), { serverId: srvA, relay: fakeRelayA })
    assert.equal(ctx.serverOfHits([{ value: vA1 }, { value: vB1 }]), 'server-changed')
    assert.equal(ctx.serverOfHits([{ value: 'not-virtual' }]), 'bad-query')

    const knownMap = new Map([['s1', vA1]])
    const knownSet = new Set(['s2'])
    const payload = { id: 's1', nested: [{ ref: 's2' }, { ref: vA1 }, { ref: 'other' }] }
    const rewritten = httpPipe.deepRewriteIds(payload, knownMap, knownSet, srvA)
    assert.equal(rewritten.id, vA1)
    assert.equal(rewritten.nested[0].ref, vA2)
    assert.equal(rewritten.nested[1].ref, vA1)
    assert.equal(rewritten.nested[2].ref, 'other')
    assert.equal(payload.id, 's1', 'deepRewriteIds must not mutate input')

    const targeted = { sessionId: 's1', other: 's2' }
    const mintedFields = httpPipe.rewriteIdsAtFields(targeted, ['sessionId'], srvA)
    assert.equal(targeted.sessionId, vA1)
    assert.equal(targeted.other, 's2')
    assert.deepEqual(mintedFields, [vA1])
  })

  it('validates WS handshake headers, computes RFC 6455 accept key, and tracks tunnel lifecycle', async () => {
    const { httpPipe, wsPipe, bridge } = await loadModules()

    assert.equal(wsPipe.readRequiredWsHandshakeHeaders({ headers: {} }), undefined)
    const wsKey = 'dGhlIHNhbXBsZSBub25jZQ=='
    const parsed = wsPipe.readRequiredWsHandshakeHeaders({
      headers: { 'sec-websocket-key': wsKey, 'sec-websocket-version': '13' },
    })
    assert.deepEqual(parsed, { wsKey, wsVersion: '13' })

    let written = ''
    let destroyed = false
    const fakeSocket = {
      destroyed: false,
      writable: true,
      write(data) { written += data },
      destroy() { destroyed = true; this.destroyed = true; this.writable = false },
    }
    assert.equal(wsPipe.isSocketGone(fakeSocket), false)
    assert.equal(wsPipe.writeWebSocketAcceptHandshake(fakeSocket, wsKey), true)
    const expectedAccept = crypto.createHash('sha1').update(wsKey + wsPipe.WS_GUID).digest('base64')
    assert.ok(written.includes('HTTP/1.1 101 Switching Protocols'))
    assert.ok(written.includes(`Sec-WebSocket-Accept: ${expectedAccept}`))

    wsPipe.destroySocketQuietly(fakeSocket)
    assert.equal(destroyed, true)
    assert.equal(wsPipe.isSocketGone(fakeSocket), true)

    const ctx = httpPipe.createProxyContext(
      {
        webServer: {},
        registry: bridge.createBridgeRegistry(),
        getRelayForServer: () => undefined,
        getStatusForServer: () => [],
      },
      () => ({ ok: true }),
    )
    const tracker = wsPipe.createTunnelTracker(ctx)
    tracker.markClosed() // no-op before open
    assert.equal(ctx.diagnostics().tunnelsOpened, 0)
    tracker.markOpened()
    tracker.markOpened() // idempotent
    assert.equal(ctx.diagnostics().tunnelsOpened, 1)
    assert.equal(ctx.diagnostics().tunnelsCurrent, 1)
    tracker.markClosed()
    tracker.markClosed() // idempotent
    assert.equal(ctx.diagnostics().tunnelsClosed, 1)
    assert.equal(ctx.diagnostics().tunnelsCurrent, 0)
  })

  it('preserves kind: exact and original auth metadata for handler and resource matches, including prefix source routes', async () => {
    const { intercept, bridge, adapterCore } = await loadModules()
    const registry = bridge.createBridgeRegistry()
    registry.register({
      plugin: 'demo-plugin',
      version: '1.0.0',
      routes: [
        { path: '/demo/exact-handler', scope: 'session', sessionParam: 'sessionId' },
        { path: '/demo/exact-resource', scope: 'session', sessionParam: 'sessionId' },
        { path: '/demo/prefix-handler', scope: 'session', prefix: true, locator: { in: 'path-segment', index: 2 } },
        { path: '/demo/prefix-resource', scope: 'session', prefix: true, locator: { in: 'path-segment', index: 2 } },
      ],
    })

    const adapter = adapterCore.normalizeAdapter(
      {
        plugin: 'demo-adapter',
        versions: ['1.0.0'],
        routes: [
          { path: '/adapted/prefix', match: 'prefix', methods: ['GET'], locator: { in: 'path-segment', index: 2 } },
        ],
      },
      '1.0.0',
    )
    registry.registerNormalized(adapter.declaration)

    const authToken = { required: true, scope: 'session:read' }
    const hostRoutes = new Map([
      ['/demo/exact-handler', { kind: 'exact', path: '/demo/exact-handler', auth: authToken, handler: () => {} }],
      ['/demo/exact-resource', { kind: 'exact', path: '/demo/exact-resource', auth: authToken, resource: () => ({ GET: () => {} }) }],
      ['/demo/prefix-handler/s1', { kind: 'prefix', path: '/demo/prefix-handler', auth: authToken, handler: () => {} }],
      ['/demo/prefix-resource/s1', { kind: 'prefix', path: '/demo/prefix-resource', auth: authToken, resource: () => ({ GET: () => {} }) }],
      ['/adapted/prefix/s1', { kind: 'prefix', path: '/adapted/prefix', auth: authToken, resource: () => ({ GET: () => {} }) }],
    ])

    const webServer = {
      exact: new Map(),
      prefixes: new Map(),
      upgrades: new Map(),
      match(pathname) {
        return hostRoutes.get(pathname)
      },
    }

    const handle = intercept.installPluginRouteIntercept({
      webServer,
      registry,
      adapters: [adapter],
      getRelayForServer: () => undefined,
      getStatusForServer: () => [],
    })

    try {
      const exactHandler = webServer.match('/demo/exact-handler')
      assert.equal(exactHandler.kind, 'exact')
      assert.equal(exactHandler.path, '/demo/exact-handler')
      assert.deepEqual(exactHandler.auth, authToken)
      assert.equal(typeof exactHandler.handler, 'function')
      assert.equal('resource' in exactHandler, false)

      const exactResource = webServer.match('/demo/exact-resource')
      assert.equal(exactResource.kind, 'exact')
      assert.equal(exactResource.path, '/demo/exact-resource')
      assert.deepEqual(exactResource.auth, authToken)
      assert.equal(typeof exactResource.resource, 'function')
      assert.equal('handler' in exactResource, false)

      const prefixHandler = webServer.match('/demo/prefix-handler/s1')
      assert.equal(prefixHandler.kind, 'exact')
      assert.equal(prefixHandler.path, '/demo/prefix-handler/s1')
      assert.deepEqual(prefixHandler.auth, authToken)
      assert.equal(typeof prefixHandler.handler, 'function')

      const prefixResource = webServer.match('/demo/prefix-resource/s1')
      assert.equal(prefixResource.kind, 'exact')
      assert.equal(prefixResource.path, '/demo/prefix-resource/s1')
      assert.deepEqual(prefixResource.auth, authToken)
      assert.equal(typeof prefixResource.resource, 'function')

      const adaptedPrefixResource = webServer.match('/adapted/prefix/s1')
      assert.equal(adaptedPrefixResource.kind, 'exact')
      assert.equal(adaptedPrefixResource.path, '/adapted/prefix/s1')
      assert.deepEqual(adaptedPrefixResource.auth, authToken)
      assert.equal(typeof adaptedPrefixResource.resource, 'function')
    } finally {
      handle.uninstall()
    }
  })

  it('preserves route.stream and routeUpgradesOf(route) in bridgeRouteAsAdapterRoute', async () => {
    const { httpPipe, bridge } = await loadModules()
    const registry = bridge.createBridgeRegistry()
    registry.register({
      plugin: 'cap-plugin',
      version: '1.0.0',
      routes: [
        { path: '/cap/plain', scope: 'session', sessionParam: 'sessionId' },
        { path: '/cap/stream', scope: 'session', sessionParam: 'sessionId', stream: true },
        { path: '/cap/ws', scope: 'session', sessionParam: 'sessionId', upgrade: true },
      ],
    })
    const decl = registry.get('cap-plugin')
    assert.ok(decl)

    const plainView = httpPipe.bridgeRouteAsAdapterRoute(decl.routes.find((r) => r.path === '/cap/plain'))
    assert.equal(plainView.stream, false)
    assert.equal(plainView.upgrade, false)

    const streamView = httpPipe.bridgeRouteAsAdapterRoute(decl.routes.find((r) => r.path === '/cap/stream'))
    assert.equal(streamView.stream, true)
    assert.equal(streamView.upgrade, false)

    const upgradeView = httpPipe.bridgeRouteAsAdapterRoute(decl.routes.find((r) => r.path === '/cap/ws'))
    assert.equal(upgradeView.stream, false)
    assert.equal(upgradeView.upgrade, true)
  })
})
