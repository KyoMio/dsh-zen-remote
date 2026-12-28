/* dsh-zen-remote · role wiring (src/index.ts apply + src/config.ts resolveConfig)
 *
 * 2.0.0 collapsed the bundle patch from three plugin rows to one: the main
 * entry reads the row's `role` knob and mounts the gateway and push halves
 * itself via ctx.plugin(). Since T12 the halves receive the RESOLVED config
 * (env > row > lan-gate.config.json > defaults) rather than the raw row, so
 * these tests pin the values that actually arrive. They drive the BUILT
 * lib/index.js (same reason as share-export-endpoint.test.cjs: src/index.ts
 * imports relative specifiers Node's strip-only mode cannot map) with a fake
 * context that only records — neither sub-plugin's apply ever runs, so
 * nothing here spawns processes or touches the network. DSH_HOME points at
 * an empty temp dir so resolution can never read the developer's real
 * ~/.dsh/lan-gate.config.json. The cordis.patch.yml parse is a plain text
 * check that the bundle really collapsed to the one insert row, because a
 * leftover row would load the sub-plugins a second time.
 */
'use strict'
const { test } = require('node:test')
const assert = require('node:assert')
const fs = require('node:fs')
const http = require('node:http')
const os = require('node:os')
const path = require('node:path')
const { pathToFileURL } = require('node:url')
const { request, startResetServer } = require('./util.cjs')
const { createCleanupStack } = require('./helpers/cleanup.cjs')

const INDEX_URL = pathToFileURL(path.join(__dirname, '..', 'lib', 'index.js')).href
const SHARE_URL = pathToFileURL(path.join(__dirname, '..', 'lib', 'share-export.js')).href
const PATCH_PATH = path.join(__dirname, '..', 'cordis.patch.yml')

// Hermetic resolution: an empty DSH_HOME means readFileConfig() finds nothing
// (the directory is never written to), so every expected value below comes
// from the layer the test itself provided.
const TEMP_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-zen-remote-role-wiring-'))
process.env.DSH_HOME = TEMP_HOME
process.on('exit', () => { try { fs.rmSync(TEMP_HOME, { recursive: true, force: true }) } catch { /* best effort */ } })

// T12-fix test isolation: a LAN_GATE_* / DSH_PUSH_* variable exported in the
// developer's shell would flow through apply()'s resolveConfig and flip the
// expected sub-plugin config values machine-dependently. Clear them all for
// the duration of the file; node --test gives this file its own process.
const SAVED_ENV = {}
test.before(() => {
  for (const key of Object.keys(process.env)) {
    if (/^(?:LAN_GATE|DSH_PUSH)_/.test(key)) {
      SAVED_ENV[key] = process.env[key]
      delete process.env[key]
    }
  }
})
test.after(() => {
  for (const [key, value] of Object.entries(SAVED_ENV)) process.env[key] = value
})

/** Fake Cordis context: records every plugin() call (module namespace +
 * config), every provide() call (service name + value), every ctx.on
 * subscription + ctx.effect return, no-ops inject/effect like the route
 * tests do. Neither sub-plugin is executed — the namespace objects are only
 * inspected. The `on` record and the effect returns are what the T22c
 * wiring test asserts on; `warns` captures logger.warn calls (the T33a-fix
 * listener-swallow test reads them); `provides` is what the PB-1 zenRemote
 * test reads. */
const activeDisposers = []
function trackEffect(fn) {
  const stop = fn()
  if (typeof stop === 'function') activeDisposers.push(stop)
  return stop
}
test.afterEach(() => {
  while (activeDisposers.length > 0) {
    const stop = activeDisposers.pop()
    try { stop() } catch { /* ignore */ }
  }
})

function makeCtx() {
  const calls = []
  const listeners = []
  const effects = []
  const warns = []
  const provides = []
  const ctx = {
    plugin(module, config) { calls.push({ module, config }) },
    provide(name, value) { provides.push({ name, value }); return () => {} },
    // Cordis's on() returns an unsubscribe; the effects capture and return
    // it (the T43 credentials watcher's disposer calls it on teardown).
    on(event, listener, options) { listeners.push({ event, listener, options }); return () => {} },
    inject() {},
    effect(fn) { effects.push(trackEffect(fn)) },
    logger: { warn: (...args) => warns.push(args) },
  }
  return { ctx, calls, listeners, effects, warns, provides }
}

/** Cordis-faithful `inject` for fakes that EXECUTE their callbacks. The
 * callback context exposes ONLY the services the inject declares — any
 * other property read throws the same error the real proxy throws (RT
 * cordis ReflectService.handler.get: `cannot get property "X" without
 * inject`) — plus `get(name)` / `reflect.get(name)`, the reflection-layer
 * store lookup that answers the service or undefined WITHOUT the inject
 * requirement. Production wiring must use the lookup, never property
 * access, for services outside its declaration list; these fakes hold it
 * to that. */
function tightInject(services, inheritedDeps = []) {
  return (deps, cb) => {
    if (!deps.every((d) => services[d] !== undefined)) return
    const mergedDeps = [...inheritedDeps, ...deps]
    const target = {
      get: (name) => services[name],
      reflect: { get: (name) => services[name] },
      inject: tightInject(services, mergedDeps),
      effect: (fn, label) => {
        const out = trackEffect(fn)
        // When the fake provides an `effectReturns` array, disposer returns
        // land there — the T33a2 test drives the relay teardown from it.
        if (Array.isArray(services.effectReturns)) services.effectReturns.push(out)
        if (Array.isArray(services.effectLabels)) services.effectLabels.push(label)
        return out
      },
    }
    const scoped = new Proxy(target, {
      get(t, prop) {
        if (typeof prop === 'symbol' || prop in t) return Reflect.get(t, prop)
        if (mergedDeps.includes(prop)) return services[prop]
        throw new Error(`cannot get property "${String(prop)}" without inject`)
      },
    })
    cb(scoped)
  }
}

test('apply loads both sub-plugins with the resolved values on the default role', async () => {
  const index = await import(INDEX_URL)
  const { ctx, calls } = makeCtx()
  const config = { maxUploadBytes: 1024 }
  index.apply(ctx, config)
  assert.equal(calls.length, 2)
  assert.equal(calls[0].module.name, 'dsh-zen-remote-gateway')
  assert.equal(calls[1].module.name, 'dsh-zen-remote-push')
  // T22a: the gateway additionally carries the per-apply relay secret, so the
  // two configs are no longer the same object — push sees the identical
  // resolved values MINUS the secret (omitted via destructuring so the key
  // really disappears instead of sitting there as undefined).
  const { relaySecret: _gatewaySecret, ...gatewayValues } = calls[0].config
  assert.deepEqual(gatewayValues, calls[1].config)
  assert.match(calls[0].config.relaySecret, /^[0-9a-f]{64}$/, 'the secret is 64 hex chars (32 random bytes)')
  assert.equal(calls[0].config.port, 3088)
  assert.equal(calls[0].config.role, 'host')
  // Their own inject declarations ride along on the namespace, which is what
  // cordis reads when the sub-plugin loads — pinned here so a refactor of
  // the .mjs files cannot drop them silently.
  assert.deepEqual(calls[0].module.inject, ['subprocess', 'connection', 'webServer'])
  assert.deepEqual(calls[1].module.inject, [])
  assert.equal(typeof calls[0].module.apply, 'function')
  assert.equal(typeof calls[1].module.apply, 'function')
})

test("apply loads both sub-plugins for role 'host'", async () => {
  const index = await import(INDEX_URL)
  const { ctx, calls } = makeCtx()
  const config = { role: 'host' }
  index.apply(ctx, config)
  assert.equal(calls.length, 2)
  assert.equal(calls[0].module.name, 'dsh-zen-remote-gateway')
  assert.equal(calls[1].module.name, 'dsh-zen-remote-push')
  const { relaySecret: _hostSecret, ...hostGatewayValues } = calls[0].config
  assert.deepEqual(hostGatewayValues, calls[1].config)
  assert.equal(calls[0].config.role, 'host')
})

test("apply loads nothing extra for role 'client'", async () => {
  const index = await import(INDEX_URL)
  const { ctx, calls } = makeCtx()
  index.apply(ctx, { role: 'client' })
  assert.equal(calls.length, 0)
})

test("invalid role values fall back to the host role", async () => {
  const index = await import(INDEX_URL)
  for (const role of ['server', 'client ', 123, true, null]) {
    const { ctx, calls } = makeCtx()
    index.apply(ctx, { role })
    assert.equal(calls.length, 2, `role ${JSON.stringify(role)} must mean host`)
    assert.equal(calls[0].module.name, 'dsh-zen-remote-gateway')
    assert.equal(calls[1].module.name, 'dsh-zen-remote-push')
  }
})

test('sub-plugins receive the resolved config: a row port wins, an illegal one falls to default', async () => {
  const index = await import(INDEX_URL)
  const withRow = makeCtx()
  index.apply(withRow.ctx, { port: 4000 })
  assert.equal(withRow.calls[0].config.port, 4000, 'the gateway sees the row port')
  assert.equal(withRow.calls[1].config.port, 4000, 'so does push')

  const badRow = makeCtx()
  index.apply(badRow.ctx, { port: 'abc' })
  assert.equal(badRow.calls[0].config.port, 3088, 'an illegal row value is skipped, not surfaced')
})

test('KMN-39: gateway config reports the live VAPID value and source, not the spread snapshot', async () => {
  const index = await import(INDEX_URL)
  const { ctx, calls } = makeCtx()
  const row = {}
  index.apply(ctx, row)
  const gatewayConfig = calls[0].config
  assert.equal(typeof gatewayConfig.getVapidSubjectExplicit, 'function')
  assert.equal(gatewayConfig.getVapidSubjectExplicit(), false)
  assert.equal(gatewayConfig.vapidSubject, 'mailto:support@zen-remote.com')

  row.vapidSubject = 'mailto:owner@example.com'
  assert.equal(gatewayConfig.getVapidSubjectExplicit(), true)
  assert.equal(gatewayConfig.vapidSubject, 'mailto:owner@example.com', 'the value is read live, not frozen at apply()')

  row.vapidSubject = 'mailto:support@zen-remote.com'
  assert.equal(gatewayConfig.getVapidSubjectExplicit(), true, 'an explicit same-as-default value stays explicit')

  delete row.vapidSubject
  assert.equal(gatewayConfig.getVapidSubjectExplicit(), false, 'clearing the row restores the default source')
  assert.equal(gatewayConfig.vapidSubject, 'mailto:support@zen-remote.com')
})

test("role 'client' mounts all three routes through a real inject and never calls plugin()", async () => {
  const index = await import(INDEX_URL)
  const share = await import(SHARE_URL)
  const pluginCalls = []
  const routes = []
  const services = {
    logger: { warn() {} },
    webServer: { register: (route) => { routes.push(route); return () => {} } },
    sessions: { get: () => undefined },
    sessionQuery: {},
    // T17: the upload and share-export routes additionally need the
    // connection service (their admission wall) to mount at all.
    connection: { admit: () => ({ peer: {} }) },
  }
  // Unlike makeCtx, this fake EXECUTES the inject callbacks (when their
  // services exist), so the route registrations really run — the T11 review
  // wanted proof the client role still serves the phone's three routes.
  const ctx = {
    plugin: (module, config) => { pluginCalls.push({ module, config }) },
    on() {},
    effect: trackEffect,
    inject: tightInject(services),
  }
  index.apply(ctx, { role: 'client' })
  assert.equal(pluginCalls.length, 0, 'the client role must not load the gateway or push halves')
  // T17: with a connection service present, the client routes (T16) mount as
  // well — the three phone routes plus the client prefix route.
  assert.deepEqual(
    routes.map((r) => r.path).sort(),
    [index.UPLOAD_ROUTE, index.CLIENT_CONFIG_ROUTE, share.SHARE_EXPORT_ROUTE, '/_dsh/zen-remote/client', '/_dsh/zen-remote/file-ticket', '/_dsh/zen-remote/file-download'].sort(),
  )

  // Same wiring under the host role: the routes AND both sub-plugins. The
  // relay route is absent here only because this fake carries no
  // typertGateway service (its inject never fires) — the dedicated test
  // below covers the composition that has one. The admin prefix (T14) does
  // mount: this fake carries a connection service.
  const hostRoutes = []
  const hostServices = { ...services, webServer: { register: (route) => { hostRoutes.push(route); return () => {} } } }
  const hostCtx = {
    plugin: (module, config) => { pluginCalls.push({ module, config }) },
    on() {},
    effect: trackEffect,
    inject: tightInject(hostServices),
  }
  index.apply(hostCtx, {})
  assert.equal(pluginCalls.length, 2, 'the host role loads gateway and push on top of the routes')
  // T34-fix: the client prefix joined the host too (the remote-status route
  // must answer on both roles), so the host mounts 5 routes — and since
  // T41a-fix2 that prefix serves remote-status ONLY (the dedicated T16 test
  // below drives the handler). GW-4 adds the wizard prefix under the admin
  // one, for 6.
  assert.equal(hostRoutes.length, 8)
})

test('admin routes register on the host role only', async () => {
  const index = await import(INDEX_URL)
  const PREFIX = '/_dsh/zen-remote/admin'

  // A fake context whose inject EXECUTES whenever every service exists —
  // including `connection`, which only the admin routes (T14) need. The
  // earlier three-route test runs WITHOUT a connection service, which is the
  // Electron shape: there the admin routes stay unmounted on either role,
  // so the role gate is only observable with the service present.
  function ctxRecording(routes) {
    const services = {
      logger: { warn() {} },
      webServer: { register: (route) => { routes.push(route); return () => {} } },
      sessions: { get: () => undefined },
      sessionQuery: {},
      connection: { admit: () => ({ peer: {} }) },
    }
    const ctx = {
      plugin() {},
      on() {},
      effect: trackEffect,
      inject: tightInject(services),
    }
    return ctx
  }

  const clientRoutes = []
  index.apply(ctxRecording(clientRoutes), { role: 'client' })
  assert.equal(clientRoutes.filter((r) => String(r.path).startsWith(PREFIX)).length, 0, "the client role must not register admin routes")

  const hostRoutes = []
  index.apply(ctxRecording(hostRoutes), {})
  // GW-4: the wizard prefix lives UNDER the admin prefix (its own longest-
  // prefix registration), so the path filter catches two registrations.
  const adminRoutes = hostRoutes.filter((r) => String(r.path).startsWith(PREFIX))
  assert.equal(adminRoutes.length, 2, 'the host role registers the admin prefix route and the wizard sub-prefix')
  assert.equal(adminRoutes[0].kind, 'prefix')
  assert.ok(adminRoutes.some((r) => r.path === '/_dsh/zen-remote/admin/wizard'), 'the wizard sub-prefix is registered')
})

test('T16: client routes register on the client role (the host mounts the prefix for remote-status ONLY)', async () => {
  const index = await import(INDEX_URL)
  const CLIENT_PREFIX = '/_dsh/zen-remote/client'
  const ADMIN_PREFIX = '/_dsh/zen-remote/admin'

  // Same executing-inject fake as the admin test above: the client routes
  // need webServer + connection, so this is the composition where the role
  // gate is observable at all.
  function ctxRecording(routes) {
    const services = {
      logger: { warn() {} },
      webServer: { register: (route) => { routes.push(route); return () => {} } },
      sessions: { get: () => undefined },
      sessionQuery: {},
      connection: { admit: () => ({ peer: {} }) },
    }
    const ctx = {
      plugin() {},
      // The host role (since T22c) subscribes to session/event and warns
      // through ctx.logger if that fails; both must exist on this fake.
      on() { return () => {} },
      logger: { warn() {} },
      effect: trackEffect,
      reflect: { get: () => undefined },
      inject(deps, cb) { if (deps.every((d) => services[d] !== undefined)) cb(Object.assign(Object.create(ctx), services)) },
    }
    return ctx
  }

  const clientRoutes = []
  index.apply(ctxRecording(clientRoutes), { role: 'client' })
  const clientPrefix = clientRoutes.filter((r) => String(r.path).startsWith(CLIENT_PREFIX))
  assert.equal(clientPrefix.length, 1, "the client role registers the client prefix route")
  assert.equal(clientPrefix[0].kind, 'prefix')
  assert.equal(clientRoutes.filter((r) => String(r.path).startsWith(ADMIN_PREFIX)).length, 0, 'still no admin routes on the client role')

  const hostRoutes = []
  index.apply(ctxRecording(hostRoutes), {})
  // T34-fix: the CLIENT prefix mounts on the host as well — but since
  // T41a-fix2 it serves ONLY the remote-status route there (least
  // exposure): the T34 parts find their poll route whatever the role, while
  // the pairing surfaces (claim / status / reconnect / unshare) answer 404.
  const hostClientPrefix = hostRoutes.filter((r) => String(r.path).startsWith(CLIENT_PREFIX))
  assert.equal(hostClientPrefix.length, 1, 'the host registers the client prefix too (T34-fix)')
  assert.equal(hostClientPrefix[0].kind, 'prefix')
  assert.equal(hostRoutes.filter((r) => String(r.path).startsWith(ADMIN_PREFIX)).length, 2, 'the host keeps its admin prefix route (plus the GW-4 wizard sub-prefix)')

  // Drive the HOST-mounted handler over a real socket: remote-status answers
  // its empty conclusion, the pairing routes do not exist.
  const mounted = hostClientPrefix[0]
  const server = http.createServer((req, res) => { void mounted.handler(req, res) })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const port = server.address().port
  try {
    const status = await request(port, { method: 'GET', path: `${CLIENT_PREFIX}/remote-status` })
    assert.equal(status.status, 200)
    const expectedHome = (() => { try { return fs.realpathSync.native(os.homedir()) } catch { return os.homedir() } })()
    const { DEFAULT_COMPAT_POLICY, serializeCompatPolicyBundle } = await import(pathToFileURL(path.join(__dirname, '..', 'lib', 'compat-policy.js')).href)
    const statusBody = JSON.parse(status.body)
    assert.equal(typeof statusBody.localDshVersion, 'string')
    assert.notEqual(statusBody.localDshVersion, '')
    assert.deepEqual(statusBody, {
      state: 'unpaired',
      versionMismatch: false,
      serverName: '',
      closed: {},
      bridgedPlugins: [],
      workspaceManage: true,
      hostHome: expectedHome,
      hostPlatform: process.platform,
      localDshVersion: statusBody.localDshVersion,
      localPlugins: [],
      compatPolicy: serializeCompatPolicyBundle(DEFAULT_COMPAT_POLICY),
    })

    const clientConfigRoute = hostRoutes.find((r) => r.path === index.CLIENT_CONFIG_ROUTE)
    assert.ok(clientConfigRoute, 'client-config route is registered on host')
    const cfgServer = http.createServer((req, res) => { void clientConfigRoute.handler(req, res) })
    await new Promise((resolve) => cfgServer.listen(0, '127.0.0.1', resolve))
    const cfgPort = cfgServer.address().port
    const prevDshMin = process.env.ZR_COMPAT_DSH_MIN
    const prevTrigger = process.env.ZR_COMPAT_NEXT_TRIGGER
    try {
      process.env.ZR_COMPAT_DSH_MIN = '0.3.0'
      process.env.ZR_COMPAT_NEXT_TRIGGER = '0.6.0-rc'
      const cfgRes = await request(cfgPort, { method: 'GET', path: index.CLIENT_CONFIG_ROUTE })
      assert.equal(cfgRes.status, 200)
      const cfgBody = JSON.parse(cfgRes.body)
      assert.equal(cfgBody.compatPolicy.dsh.minSupported, '0.3.0')
      assert.equal(cfgBody.compatPolicy.dsh.nextMinTrigger, '0.6.0-rc')
      assert.equal(cfgBody.compatPolicy.adapters['dsh-better-sidebar'].nextMinTrigger, '0.6.0-rc')
      assert.equal(cfgBody.compatPolicy.betterSidebar.nextMinTrigger, '0.6.0-rc')
    } finally {
      if (prevDshMin === undefined) delete process.env.ZR_COMPAT_DSH_MIN
      else process.env.ZR_COMPAT_DSH_MIN = prevDshMin
      if (prevTrigger === undefined) delete process.env.ZR_COMPAT_NEXT_TRIGGER
      else process.env.ZR_COMPAT_NEXT_TRIGGER = prevTrigger
      await new Promise((resolve) => cfgServer.close(resolve))
    }
    const claim = await request(port, { method: 'POST', path: `${CLIENT_PREFIX}/claim`, headers: { origin: `http://127.0.0.1:${port}`, 'content-type': 'application/json' }, body: { serverUrl: 'http://127.0.0.1:9', code: '123456', name: 'x' } })
    assert.equal(claim.status, 404, 'the pairing claim must not answer on a host')
    const unshare = await request(port, { method: 'POST', path: `${CLIENT_PREFIX}/unshare`, headers: { origin: `http://127.0.0.1:${port}`, 'content-type': 'application/json' }, body: { sessionId: 'zr~abcd1234~s' } })
    assert.equal(unshare.status, 404, 'unshare must not answer on a host either')
  } finally {
    await new Promise((resolve) => server.close(resolve))
  }
})

test('the admin handler resolves config per request, volatile fields included', async () => {
  const index = await import(INDEX_URL)
  const reset = await startResetServer()

  let serverName = 'Name-Before'
  const row = {
    port: reset.port,
    // The loader wraps volatile fields in { get() } references before apply()
    // ever sees the row (src/config.ts unwrapVolatile) — this is that shape,
    // with the returned value mutable so the test can age it mid-stream.
    serverName: { get: () => serverName },
  }
  const routes = []
  const services = {
    logger: { warn() {} },
    webServer: { register: (route) => { routes.push(route); return () => {} } },
    sessions: { get: () => undefined },
    sessionQuery: {},
    connection: { admit: () => ({ peer: {} }) },
  }
  const ctx = {
    plugin() {},
    on() {},
    effect: trackEffect,
    inject: tightInject(services),
  }
  index.apply(ctx, row)

  const adminRoute = routes.find((r) => String(r.path).startsWith('/_dsh/zen-remote/admin'))
  assert.ok(adminRoute, 'the host role registers the admin route')
  const server = http.createServer((req, res) => { void adminRoute.handler(req, res) })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  try {
    const port = server.address().port
    const first = JSON.parse((await request(port, { method: 'GET', path: '/_dsh/zen-remote/admin/status' })).body)
    assert.equal(first.config.values.serverName, 'Name-Before')

    // Same process, same handler, same row object: only the volatile getter's
    // return value changed. An apply-time snapshot would keep answering the
    // old name (T14-fix item 4).
    serverName = 'Name-After'
    const second = JSON.parse((await request(port, { method: 'GET', path: '/_dsh/zen-remote/admin/status' })).body)
    assert.equal(second.config.values.serverName, 'Name-After', 'config must be resolved per request')
    assert.equal(second.config.sources.serverName, 'row')
  } finally {
    await new Promise((resolve) => server.close(resolve))
    await reset.close()
  }
})

const RELAY_URL = pathToFileURL(path.join(__dirname, '..', 'lib', 'relay-server.js')).href

/** Fake ctx like the one above, plus a typertGateway service, so the relay
 * inject actually fires and the route registration can be inspected. The
 * connection service is present too (T17): the upload and share-export
 * routes mount only where it exists. */
function makeWiringCtx(record) {
  const services = {
    logger: { warn() {} },
    webServer: { register: (route) => { record.routes.push(route); return () => {} } },
    sessions: { get: () => undefined },
    sessionQuery: {},
    typertGateway: { invoke: async () => ({}) },
    connection: { admit: () => ({ peer: {} }) },
  }
  const ctx = {
    plugin: (module, config) => { record.plugins.push({ module, config }) },
    on() {},
    effect: trackEffect,
    inject: tightInject(services),
  }
  return ctx
}

test('peer hosted control route authenticates by gateway secret without a browser cookie', async (t) => {
  const index = await import(INDEX_URL)
  const record = { plugins: [], routes: [] }
  index.apply(makeWiringCtx(record), { role: 'peer' })
  const route = record.routes.find((r) => r.path === '/_dsh/zen-remote/hosted')
  assert.equal(route.auth, 'anonymous')
  const server = http.createServer(route.handler)
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise((resolve) => server.close(resolve)))
  const signal = (headers) => request(server.address().port, { path: route.path + '/direct-signal', method: 'POST', headers })
  assert.equal((await signal({})).status, 403)
  assert.equal((await signal({ 'x-zen-remote-hosted-secret': 'x'.repeat(64) })).status, 403)
  const gateway = record.plugins.find((c) => c.module.name === 'dsh-zen-remote-gateway')
  const authorized = await signal({ 'x-zen-remote-hosted-secret': gateway.config.hostedSecret })
  assert.ok([400, 503].includes(authorized.status), 'authenticated request reaches SDP validation or unavailable bridge')
})

test('T22a: the host role registers the relay prefix route and mints a fresh 64-hex relaySecret per apply', async () => {
  const index = await import(INDEX_URL)
  const { RELAY_PREFIX } = await import(RELAY_URL)
  const first = { plugins: [], routes: [] }
  index.apply(makeWiringCtx(first), {})
  // T17: makeWiringCtx carries a connection service, so the admin prefix
  // route registers too — the relay is picked by PATH, not by being the only
  // prefix.
  const relay = first.routes.find((r) => r.path === RELAY_PREFIX)
  assert.ok(relay, 'the relay route is registered as a prefix route')
  assert.equal(relay.path, '/_dsh/zen-remote/relay')
  assert.equal(relay.auth, 'anonymous', 'D23-2: relay route declares auth: anonymous for 0.2.2-rc.2+ WebServer')
  assert.equal(typeof relay.handler, 'function')
  // Simulate DSH 0.2.2-rc.2+ WebServer auth policy default ('required' when omitted):
  // anonymous lets secret-bearing requests without browser cookies reach relay.handler.
  const effectivePolicy = relay.auth ?? 'required'
  assert.equal(effectivePolicy, 'anonymous')
  const gwConfig = first.plugins.find((c) => c.module.name === 'dsh-zen-remote-gateway').config
  assert.match(gwConfig.relaySecret, /^[0-9a-f]{64}$/, 'the gateway sub-plugin carries a 64-hex relaySecret')
  const pushConfig = first.plugins.find((c) => c.module.name === 'dsh-zen-remote-push').config
  assert.equal(pushConfig.relaySecret, undefined, 'the push half never sees the secret')

  const second = { plugins: [], routes: [] }
  index.apply(makeWiringCtx(second), {})
  const secondSecret = second.plugins.find((c) => c.module.name === 'dsh-zen-remote-gateway').config.relaySecret
  assert.match(secondSecret, /^[0-9a-f]{64}$/)
  assert.notEqual(secondSecret, gwConfig.relaySecret, 'every apply mints a NEW secret')
})

test("T22a: role 'client' registers no relay route even with typertGateway available", async () => {
  const index = await import(INDEX_URL)
  const share = await import(SHARE_URL)
  const record = { plugins: [], routes: [] }
  index.apply(makeWiringCtx(record), { role: 'client' })
  assert.equal(record.plugins.length, 0)
  // T17: the connection service in this fake also mounts the client routes
  // (T16) — the phone routes plus that prefix, still no relay anywhere.
  assert.deepEqual(
    record.routes.map((r) => r.path).sort(),
    [index.UPLOAD_ROUTE, index.CLIENT_CONFIG_ROUTE, share.SHARE_EXPORT_ROUTE, '/_dsh/zen-remote/client', '/_dsh/zen-remote/file-ticket', '/_dsh/zen-remote/file-download'].sort(),
    'exactly the phone routes, the client prefix and the file transfer routes — no relay prefix',
  )
  assert.ok(!record.routes.some((r) => r.path === '/_dsh/zen-remote/relay'), 'no relay route on the client role')
})

// A minimal ServerResponse stand-in: responseJson only sets headers, writes
// the status and ends with the body bytes.
function fakeRes() {
  return {
    status: 0,
    body: '',
    setHeader() {},
    writeHead(code) { this.status = code },
    end(bytes) { if (bytes !== undefined) this.body = bytes.toString() },
    on() {},
    off() {},
  }
}

test('host and peer refuse DSH browser delegation before dispatch only for gateway requests', async () => {
  const index = await import(INDEX_URL)
  for (const role of ['host', 'peer']) {
    const { ctx, listeners } = makeCtx()
    index.apply(ctx, { role })
    const guard = listeners.find(l => l.event === 'webserver/request')
    assert.equal(guard.options.prepend, true, 'must precede the native QR login handler')
    const via = { 'x-zen-remote-via': 'gateway' }
    const check = async (url, headers, blocked, method = 'POST') => {
      const res = fakeRes()
      let forwarded = false
      await guard.listener({ method, url, headers }, res, async () => { forwarded = true })
      assert.equal(forwarded, !blocked, role + ' ' + url)
      assert.equal(res.status, blocked ? 403 : 0)
      if (blocked) assert.equal(JSON.parse(res.body).error.code, 'via-gateway')
    }
    for (const url of [
      '/api/remoteConnection/create', '/api/remoteConnection/loginUrl?lang=en',
      '/api/remoteConnection/decidePairing', '/api/remoteConnection/pairingRequests',
      '/api/remoteConnection/cancel', '/api/remoteConnection/status/extra',
      '/api/other/../remoteConnection/create', '/api/remoteConnection/futureMethod',
      '/pairing/request', '/pairing/status', '/pairing/cancel', '/?login=qr',
    ]) {
      await check(url, via, true)
      await check(url, {}, false)
    }
    await check('/api/remoteConnection/create', { 'x-zen-remote-via': '' }, true)
    // PR #146: adapter-declared viaGatewayRefusals reach the wired listener.
    await check('/sidebar/api/open.external', via, true)
    await check('/sidebar/api/open.external', {}, false)
    await check('/sidebar/api/open.external', via, false, 'GET')
    for (const url of [
      '/api/remoteConnection/status', '/api/session/list', '/api/remoteConnectionOther/create', '/api/remoteAccess/follow',
      '/_dsh/zen-remote/admin/shares', '/?handoff=ok', '/plugins/??client.js&rev=123',
    ]) await check(url, via, false)
  }
})

test('T22a-fix: the minted relaySecret opens the registered relay handler, a wrong one does not', async () => {
  const index = await import(INDEX_URL)
  const record = { plugins: [], routes: [] }
  index.apply(makeWiringCtx(record), {})
  // By path: T17 gave this fake a connection service, so the admin prefix
  // registers alongside the relay's.
  const relayRoute = record.routes.find((r) => r.path === '/_dsh/zen-remote/relay')
  const secret = record.plugins.find((c) => c.module.name === 'dsh-zen-remote-gateway').config.relaySecret
  const call = (requestSecret) => {
    const headers = {
      'x-zen-remote-via': 'gateway',
      'x-zen-remote-role': 'desktop-client',
      'x-zen-remote-device': 'dev-1',
    }
    if (requestSecret !== undefined) headers['x-zen-remote-secret'] = requestSecret
    const res = fakeRes()
    return relayRoute.handler({ method: 'GET', url: '/_dsh/zen-remote/relay/ping', headers }, res).then(() => res)
  }

  const ok = await call(secret)
  assert.equal(ok.status, 200, 'the secret handed to the gateway sub-plugin is THE relay secret')
  assert.equal(JSON.parse(ok.body).ok, true)

  const wrong = await call('f'.repeat(64))
  assert.equal(wrong.status, 401, 'any other secret is refused')
  const absent = await call(undefined)
  assert.equal(absent.status, 401, 'no secret is refused')

  // Simulate DSH 0.2.2-rc.2+ WebServer default auth policy ('required' when omitted):
  // a cookie-less request carrying x-zen-remote-secret reaches relayRoute (anonymous)
  // while CLIENT_CONFIG_ROUTE (required) rejects cookie-less requests with 401.
  const dispatchWithWebAuth = async (route, req) => {
    const policy = route.auth ?? 'required'
    const res = fakeRes()
    if (policy === 'required' && !req.headers.cookie) {
      res.writeHead(401)
      res.end('unauthorized')
      return res
    }
    await route.handler(req, res)
    return res
  }
  const relayThroughGate = await dispatchWithWebAuth(relayRoute, {
    method: 'GET',
    url: '/_dsh/zen-remote/relay/ping',
    headers: { 'x-zen-remote-via': 'gateway', 'x-zen-remote-role': 'desktop-client', 'x-zen-remote-device': 'dev-1', 'x-zen-remote-secret': secret },
  })
  assert.equal(relayThroughGate.status, 200)
  const configRoute = record.routes.find((r) => r.path === index.CLIENT_CONFIG_ROUTE)
  const configThroughGate = await dispatchWithWebAuth(configRoute, { method: 'GET', url: index.CLIENT_CONFIG_ROUTE, headers: {} })
  assert.equal(configThroughGate.status, 401)
})

test('T22c + T17: the host role subscribes session/event and starts sweeper + restart watcher; the client role only the watcher', async () => {
  const index = await import(INDEX_URL)

  const host = makeCtx()
  index.apply(host.ctx, {})
  assert.deepEqual(
    host.listeners.map((l) => l.event),
    // app-boot/config-reload reconciles plugin adapters before role wiring;
    // T33a adds the fresh-creation feed right behind the activity feed; T17b
    // adds the loader's volatile-update signal (the restart watcher's
    // immediate trigger) with the watcher effect.
    ['app-boot/config-reload', 'webserver/request', 'session/event', 'agent/created', 'workspace/session-deleted', 'loader/volatile-update'],
    'the host reconciles adapters on config reload, guards browser delegation, subscribes to session feeds and watches volatile updates',
  )
  assert.equal(typeof host.listeners[0].listener, 'function')
  // The sweeper is registered through ctx.effect, whose callback returns the
  // stop function Cordis calls on disposal — captured here as the effect's
  // return value. makeCtx's no-op inject never fires, so the effects on this
  // ctx are, in apply() order: the PB-1 bridge registry disposal (which runs
  // BEFORE the role branch), the sweeper (T22c), the shared OAuth background
  // renewal lifecycle, and the T17 restart watcher.
  assert.equal(host.effects.length, 4, 'the host role starts the bridge registry disposal, the idle sweeper, the OAuth background renewal and the restart watcher')
  for (const stop of host.effects) assert.equal(typeof stop, 'function', 'each effect returned a stop function')
  for (const stop of host.effects) stop() // calling each right away must be safe (stops the real timers)

  const client = makeCtx()
  index.apply(client.ctx, { role: 'client' })
  assert.deepEqual(
    client.listeners.map((l) => l.event),
    // app-boot/config-reload reconciles plugin adapters before role wiring;
    // webserver/request guards desktop sub-client /open-in-app/open on disjoint remote paths;
    // T43 adds a second volatile-update listener: the relay credentials
    // watcher (registered in the client half, before the restart watcher's).
    ['app-boot/config-reload', 'webserver/request', 'loader/volatile-update', 'loader/volatile-update'],
    'the client role reconciles adapters on config reload, guards desktop open-in-app on disjoint remote paths, never subscribes the session feeds, and watches volatile updates twice (restart watcher + relay credentials)',
  )
  assert.equal(typeof client.listeners[0].listener, 'function')
  // The client role has six effects: the PB-1 bridge registry disposal
  // (before the role branch), the relay POOL's disposal (MS-5, which stops
  // every client and clears the module slot), the device-name watcher's
  // unsubscribe (the T43/T59 credentials watcher's successor), the shared
  // OAuth background renewal lifecycle, the restart watcher (T17), and —
  // since BU-1 — the fetch-route FALLBACK timer's
  // cleanup (stops the bounded probe when the row unloads). Never the
  // sweeper, which stays host-only.
  assert.equal(client.effects.length, 6, 'the client role starts the bridge disposal, the pool disposal, the device-name watcher, the OAuth background renewal, the restart watcher and the fetch-route fallback timer cleanup')
  for (const stop of client.effects) assert.equal(typeof stop, 'function', 'each effect returned a stop function')
  assert.equal(index.getRelayClient(), undefined, 'the single relay client is gone from the pool wiring (MS-5)')
  assert.notEqual(index.getRelayPool(), undefined, 'the client role installs its relay pool in the module slot')
  assert.equal(index.getPeerEngine(), undefined, 'a pure client never builds a peer engine (PG-8)')
  for (const stop of client.effects) stop()
  assert.equal(index.getRelayPool(), undefined, 'the disposal clears the pool slot')

  // PG-8: the peer role runs BOTH halves — the engine mounts beside the
  // pool and its teardown rides the SAME pool-disposal effect (the pinned
  // top-level effect counts may not grow). listeners gain the client half's
  // second volatile-update watcher on top of the host's three.
  const peer = makeCtx()
  index.apply(peer.ctx, { role: 'peer' })
  assert.equal(peer.effects.length, 7, 'the peer role: bridge disposal, sweeper, pool disposal (engine rides it), device-name watcher, OAuth background renewal, restart watcher, fetch-route fallback cleanup')
  for (const stop of peer.effects) assert.equal(typeof stop, 'function', 'each effect returned a stop function')
  assert.notEqual(index.getRelayPool(), undefined, 'the peer role keeps a relay pool for the virtual mounts')
  assert.notEqual(index.getPeerEngine(), undefined, 'the peer role installs its peer engine in the module slot')
  assert.notEqual(index.getPeerEngine().status(), undefined, 'the engine answers its status')
  assert.equal(index.getPeerEngine().status().gatewayState, 'unconfigured', 'an engine without a join starts unconfigured')
  for (const stop of peer.effects) stop()
  assert.equal(index.getPeerEngine(), undefined, 'the pool disposal also clears the engine slot (PG-8)')
  assert.equal(index.getRelayPool(), undefined, 'the disposal clears the peer role pool slot')

  const reinstall = makeCtx()
  index.apply(reinstall.ctx, { role: 'client' })
  assert.notEqual(index.getRelayPool(), undefined, 'a fresh client apply installs a new pool')
  const switched = makeCtx()
  index.apply(switched.ctx, {})
  assert.equal(index.getRelayPool(), undefined, 'a host-role apply clears any stale pool')
  for (const stop of [...reinstall.effects, ...switched.effects]) stop()
})

test('MS-5: the client role builds the relay pool over the state file, migrates the row credentials into it, and broadcasts a rename', async () => {
  const index = await import(INDEX_URL)
  const stateFile = path.join(TEMP_HOME, 'zen-remote-state.json')
  fs.rmSync(stateFile, { force: true })

  // A mock relay server the pool's client can actually reach and handshake
  // with: the handshake answers protocol 1, the device-name route records
  // the broadcast push and echoes it back (the T59 gateway contract).
  const seen = []
  const mock = http.createServer((req, res) => {
    const chunks = []
    req.on('data', (c) => chunks.push(c))
    req.on('end', () => {
      seen.push({ method: req.method, url: String(req.url).split('?')[0], body: Buffer.concat(chunks).toString('utf8') })
      if (req.method === 'POST' && req.url === '/_dsh/zen-remote/relay/v1/handshake') {
        sendJson(res, 200, { ok: true, relayProtocol: 1, serverId: 'abcd1234', serverName: 'srv', dshVersion: '0.0.0', fingerprints: {} })
        return
      }
      if (req.method === 'POST' && req.url === '/_dsh/zen-remote/relay/v1/device/name') {
        sendJson(res, 200, { ok: true, name: JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}').name })
        return
      }
      sendJson(res, 404, { ok: false })
    })
  })
  function sendJson(res, status, body) {
    const bytes = Buffer.from(JSON.stringify(body))
    res.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': String(bytes.length) })
    res.end(bytes)
  }
  await new Promise((resolve) => mock.listen(0, '127.0.0.1', resolve))
  const mockUrl = `http://127.0.0.1:${mock.address().port}`

  const { ctx, listeners, effects } = makeCtx()
  try {
    index.apply(ctx, { role: 'client', serverUrl: `${mockUrl}/`, deviceToken: 'tok-migrate', serverName: '新名字' })
    const pool = index.getRelayPool()
    assert.ok(pool, 'the client apply built the pool')

    // The row's legacy single-server credentials became servers[0] on disk,
    // with the address normalized (trailing slash gone).
    const persisted = JSON.parse(fs.readFileSync(stateFile, 'utf8'))
    assert.equal(persisted.servers.length, 1)
    assert.equal(persisted.servers[0].serverUrl, mockUrl)
    assert.equal(persisted.servers[0].token, 'tok-migrate')

    await waitFor(() => pool.entries().length === 1 && pool.entries()[0].client.state === 'online', 5000, 'the pool client reached the mock relay')
    assert.equal(pool.entries()[0].serverId, 'abcd1234', 'the handshake server id landed on the entry view')

    // A committed serverName change broadcasts to every paired server: the
    // client pushed the name to the gateway's device table (T59 contract).
    const nameWatcher = listeners.find((l) => l.event === 'loader/volatile-update')
    assert.ok(nameWatcher, 'the device-name watcher is subscribed')
    nameWatcher.listener([['serverName']])
    await waitFor(() => seen.some((r) => r.url === '/_dsh/zen-remote/relay/v1/device/name'), 5000, 'the rename was broadcast to the paired server')
    const push = seen.find((r) => r.url === '/_dsh/zen-remote/relay/v1/device/name')
    assert.equal(push.body, '{"name":"新名字"}', 'the row serverName travelled verbatim to the paired server')

    const before = seen.length
    nameWatcher.listener([['idleHours']])
    await sleep(300)
    assert.equal(seen.length, before, 'an unrelated knob never broadcasts')
  } finally {
    for (const stop of effects) stop()
    mock.close()
    fs.rmSync(stateFile, { force: true })
  }
})

// ---- PC-09: the client role ignores any residual peer network cap --------
// A former peer life leaves `peerNetwork` (with its gateway cap) in the
// shared state file ON PURPOSE — switching back must find it intact. The
// CLIENT pairing cap therefore comes from the local configuration alone,
// decided at the composition root (the pool has no role concept); these
// tests drive the real apply() wiring, never a hand-built pool.

/** Seed one valid `peerNetwork` block (state-store's normalizePeerNetwork
 * contract: three non-empty strings + a finite joinedAt) with an optional
 * residual gateway cap, plus an optional client-era paired server. */
function seedPeerNetwork(stateFile, { maxPeersFromGateway, withPairedServer = false } = {}) {
  const state = {
    version: 1,
    peerNetwork: {
      gatewayWsUrl: 'ws://127.0.0.1:9/peer/v1/ws',
      gatewayHttpOrigin: 'http://127.0.0.1:9',
      networkId: '0123456789abcdef',
      joinedAt: 1,
      ...(maxPeersFromGateway !== undefined ? { maxPeersFromGateway } : {}),
    },
  }
  if (withPairedServer) {
    state.servers = [{ id: 'deadbeef01', serverUrl: 'http://127.0.0.1:9', token: 'tok-pc09', createdAt: 1 }]
  }
  fs.writeFileSync(stateFile, JSON.stringify(state))
}

test('PC-09: a client row ignores any residual peer network cap — the pairing cap is the local config alone', async () => {
  const index = await import(INDEX_URL)
  const stateFile = path.join(TEMP_HOME, 'zen-remote-state.json')
  try {
    // Whatever gateway cap the state file remembers (2/16/64), a client row
    // answers its OWN configuration: the default layer stays at 8 instead of
    // cap-minus-self (1/15/63).
    for (const residual of [2, 16, 64]) {
      seedPeerNetwork(stateFile, { maxPeersFromGateway: residual })
      const { ctx, effects } = makeCtx()
      index.apply(ctx, { role: 'client' })
      try {
        const pool = index.getRelayPool()
        assert.ok(pool, `client apply built the pool (residual ${residual})`)
        assert.equal(pool.maxServers(), 8, `residual maxPeersFromGateway ${residual} must not override the default 8`)
      } finally {
        for (const stop of effects) stop()
      }
    }
    // An explicitly chosen row cap answers alone too — neither raised toward
    // nor lowered by the leftover network fact.
    seedPeerNetwork(stateFile, { maxPeersFromGateway: 16 })
    const { ctx, effects } = makeCtx()
    index.apply(ctx, { role: 'client', maxServers: 20 })
    try {
      assert.equal(index.getRelayPool()?.maxServers(), 20, 'an explicit row cap answers alone in client mode')
    } finally {
      for (const stop of effects) stop()
    }
  } finally {
    fs.rmSync(stateFile, { force: true })
  }
})

test('PC-09: peer→client→peer keeps the pairing and network records; the peer side still rides the live network cap and its explicit local min', async () => {
  const index = await import(INDEX_URL)
  const { writePeerNetwork } = await import(pathToFileURL(path.join(__dirname, '..', 'lib', 'state-store.js')).href)
  const stateFile = path.join(TEMP_HOME, 'zen-remote-state.json')
  // One client-era pairing and one joined network (cap 16): the machine
  // switched peer→client without leaving the network.
  seedPeerNetwork(stateFile, { maxPeersFromGateway: 16, withPairedServer: true })
  try {
    // 1st leg — client: the leftover network fact stays out of the cap.
    {
      const { ctx, effects } = makeCtx()
      index.apply(ctx, { role: 'client' })
      try {
        assert.equal(index.getRelayPool()?.maxServers(), 8, 'client leg answers the default 8')
      } finally {
        for (const stop of effects) stop()
      }
    }
    const afterClient = JSON.parse(fs.readFileSync(stateFile, 'utf8'))
    assert.equal(afterClient.servers?.length, 1, 'the old pairing survived the client leg')
    assert.equal(afterClient.peerNetwork?.maxPeersFromGateway, 16, 'the network record survived the client leg')

    // 2nd leg — peer: the network cap applies again (16 - self = 15), an
    // explicit row min still lowers it, and a fresh gateway announcement
    // (the engine rewrites the state block on welcome/roster — the same
    // writePeerNetwork call) moves the live answer: the PC-08b hot update
    // is intact on the re-joined row.
    {
      const { ctx, effects } = makeCtx()
      index.apply(ctx, { role: 'peer', maxServers: 10 })
      const pool = index.getRelayPool()
      assert.ok(pool, 'peer apply built the pool')
      try {
        assert.equal(pool.maxServers(), 10, 'peer leg: min(explicit 10, network 15)')
        const net = JSON.parse(fs.readFileSync(stateFile, 'utf8')).peerNetwork
        writePeerNetwork(stateFile, { ...net, maxPeersFromGateway: 4 })
        assert.equal(pool.maxServers(), 3, 'peer leg: the live announcement moves the cap under the explicit min')
      } finally {
        for (const stop of effects) stop()
      }
    }

    // 3rd leg — client again: back to the local cap alone, records intact.
    {
      const { ctx, effects } = makeCtx()
      index.apply(ctx, { role: 'client' })
      try {
        assert.equal(index.getRelayPool()?.maxServers(), 8, 'the second client leg answers 8 again')
      } finally {
        for (const stop of effects) stop()
      }
    }
    const afterPeer = JSON.parse(fs.readFileSync(stateFile, 'utf8'))
    assert.equal(afterPeer.servers?.length, 1, 'the old pairing survived the peer leg')
    assert.equal(afterPeer.peerNetwork?.maxPeersFromGateway, 4, 'the network record survived the peer leg')
  } finally {
    fs.rmSync(stateFile, { force: true })
  }
})

test('T22c-fix: the captured session/event listener refreshes the shared table and ignores id-less sessions', async () => {
  const index = await import(INDEX_URL)
  // MS-1 automatic migration, still verified end to end through apply(): the
  // store is born inside apply() reading <DSH_HOME>/zen-remote-state.json, so
  // a LEGACY zen-remote-shares.json seeds session 'x' (with an hour-old
  // stamp) BEFORE apply — apply() must fold it into the state file, delete
  // the legacy file, and the first touch after the load writes through
  // immediately (share-store's 60s throttle only caps REPEAT writes).
  const legacyShares = path.join(TEMP_HOME, 'zen-remote-shares.json')
  const stateFile = path.join(TEMP_HOME, 'zen-remote-state.json')
  const oldStamp = Date.now() - 3_600_000
  fs.writeFileSync(legacyShares, JSON.stringify({
    version: 1,
    sessions: { x: { sharedAt: oldStamp, lastActivityAt: oldStamp } },
  }))
  const { ctx, listeners } = makeCtx()
  index.apply(ctx, {})
  assert.equal(fs.existsSync(legacyShares), false, 'the legacy shares file was migrated away')
  const sharesFile = stateFile
  const migrated = JSON.parse(fs.readFileSync(sharesFile, 'utf8'))
  assert.deepEqual(migrated.sessions.x, { sharedAt: oldStamp, lastActivityAt: oldStamp }, 'the row moved into the state file')
  const listener = listeners.find((l) => l.event === 'session/event').listener

  // A session-shaped stub carrying the DSH header fields the parent index
  // reads (validateSessionHeader: origin only ever 'subagent', parentSession
  // a string). The event must reach the table's clock for 'x'.
  listener({ id: 'x', header: { origin: 'subagent', parentSession: 'p' } }, { type: 'user/message' })
  const after = JSON.parse(fs.readFileSync(sharesFile, 'utf8'))
  assert.ok(after.sessions.x.lastActivityAt > oldStamp, 'the event refreshed the shared session clock')

  listener({}, { type: 'user/message' })
  assert.deepEqual(
    JSON.parse(fs.readFileSync(sharesFile, 'utf8')),
    after,
    'an id-less session is ignored end to end — the file does not move',
  )
})

test('T33a: the host role restores busy on startup, auto-shares fresh top-level sessions, follows forks, and skips children; the client role does none of it', async () => {
  const index = await import(INDEX_URL)
  const sharesFile = path.join(TEMP_HOME, 'zen-remote-state.json')

  // A wiring ctx whose inject EXECUTES whenever every service exists — the
  // admin routes need connection, the busy restore needs agents, the relay
  // (registered as a side effect here) needs typertGateway. The callback
  // contexts are the TIGHT fakes: only declared services resolve as
  // properties, everything else throws like cordis does.
  function makeFullCtx(routes, agentRoster) {
    const listeners = []
    const effectReturns = []
    const effectLabels = []
    const services = {
      logger: { warn() {} },
      // The fake unregister is MARKED so the test can tell it apart from the
      // real teardown disposers among the captured effect returns.
      webServer: { register: (route) => { const unregister = () => {}; unregister.isFakeUnregister = true; routes.push(route); return unregister } },
      sessions: { get: () => undefined },
      sessionQuery: {},
      connection: { admit: () => ({ peer: {} }) },
      typertGateway: { invoke: async () => ({ values: {} }) },
      agents: { list: () => agentRoster },
      effectReturns,
      effectLabels,
    }
    const ctx = {
      plugin() {},
      on(event, listener) { listeners.push({ event, listener }) },
      effect: trackEffect,
      inject: tightInject(services),
    }
    return { ctx, listeners, effectReturns, effectLabels }
  }

  // A minimal async-iterable JSON request the route handlers can drain.
  const jsonReq = (method, url, headers, body) => {
    const chunks = body === undefined ? [] : [Buffer.from(JSON.stringify(body))]
    let i = 0
    return {
      method,
      url,
      headers,
      [Symbol.asyncIterator]() {
        return { next: () => Promise.resolve(i < chunks.length ? { value: chunks[i++], done: false } : { value: undefined, done: true }) }
      },
    }
  }

  // The store is born inside apply() reading the shares file, so the busy
  // restore has something to find: one shared session whose agent is
  // "running", one whose agent is idle.
  const stamp = Date.now()
  fs.writeFileSync(sharesFile, JSON.stringify({
    version: 1,
    sessions: {
      'live-1': { sharedAt: stamp, lastActivityAt: stamp },
      'idle-1': { sharedAt: stamp, lastActivityAt: stamp },
    },
  }))
  const routes = []
  const { ctx, listeners, effectReturns, effectLabels } = makeFullCtx(routes, [{ id: 'live-1', status: 'running' }, { id: 'idle-1', status: 'idle' }])
  index.apply(ctx, { autoShareNewSessions: true })

  const adminRoute = routes.find((r) => String(r.path).startsWith('/_dsh/zen-remote/admin'))
  assert.ok(adminRoute, 'the host role registered the admin route carrying the shares surface')
  const res = { status: 0, body: '', setHeader() {}, writeHead(code) { this.status = code }, end(bytes) { if (bytes !== undefined) this.body = bytes.toString() } }
  await adminRoute.handler({ method: 'GET', url: '/_dsh/zen-remote/admin/shares', headers: {} }, res)
  assert.equal(res.status, 200)
  const listed = JSON.parse(res.body)
  assert.equal(listed.ok, true)
  const live = listed.shares.find((s) => s.sessionId === 'live-1')
  const idle = listed.shares.find((s) => s.sessionId === 'idle-1')
  assert.equal(live.busy, true, 'the restore re-marked the running session busy')
  assert.equal(live.remainingMs, null, 'busy serializes as null remaining')
  assert.equal(idle.busy, false)

  // Regression (T33a-fix): the same tight-context wiring must also carry a
  // POST share through — before the fix the handler read typertGateway/
  // agents by PROPERTY access on an inject scope that never declared them,
  // and every shares request died in a 500.
  const postRes = { status: 0, body: '', setHeader() {}, writeHead(code) { this.status = code }, end(bytes) { if (bytes !== undefined) this.body = bytes.toString() } }
  await adminRoute.handler(
    jsonReq('POST', '/_dsh/zen-remote/admin/shares', { 'sec-fetch-site': 'same-origin' }, { action: 'share', sessionId: 'posted-1' }),
    postRes,
  )
  assert.equal(postRes.status, 200, 'POST share survives the tight context (reflect.get lookup)')
  assert.equal(JSON.parse(postRes.body).ok, true)
  assert.ok(JSON.parse(fs.readFileSync(sharesFile, 'utf8')).sessions['posted-1'], 'the posted session entered the table')
  const postListed = { status: 0, body: '', setHeader() {}, writeHead(code) { this.status = code }, end(bytes) { if (bytes !== undefined) this.body = bytes.toString() } }
  await adminRoute.handler({ method: 'GET', url: '/_dsh/zen-remote/admin/shares', headers: {} }, postListed)
  assert.equal(JSON.parse(postListed.body).shares.some((s) => s.sessionId === 'posted-1'), true, 'GET shares (non-empty table) works end to end')

  // Viewer counts (T33a2): the admin route reads them through the LIVE relay
  // handler — the same object the relay prefix registered. No relay stream is
  // open here, so everything answers 0; stubbing the handler's viewerCount
  // (what T22b drives when a stream opens) shows up in the next GET.
  const relayRoute = routes.find((r) => r.path === '/_dsh/zen-remote/relay')
  assert.ok(relayRoute, 'the host role registered the relay prefix in this composition too')
  const fetchShares = async () => {
    const r = { status: 0, body: '', setHeader() {}, writeHead(code) { this.status = code }, end(bytes) { if (bytes !== undefined) this.body = bytes.toString() } }
    await adminRoute.handler({ method: 'GET', url: '/_dsh/zen-remote/admin/shares', headers: {} }, r)
    return JSON.parse(r.body)
  }
  assert.equal((await fetchShares()).shares.find((s) => s.sessionId === 'live-1').viewers, 0, 'no relay stream, zero viewers')
  relayRoute.handler.viewerCount = (id) => (id === 'live-1' ? 3 : 0)
  const withViewers = await fetchShares()
  assert.equal(withViewers.shares.find((s) => s.sessionId === 'live-1').viewers, 3, 'the relay handler answer flows into the listing')
  assert.equal(withViewers.shares.find((s) => s.sessionId === 'idle-1').viewers, 0, 'per session, not global')
  delete relayRoute.handler.viewerCount

  // The teardown clears the pointer: after the relay effect's disposer runs
  // (closeAll + unregister + pointer clear), the same admin handler falls
  // back to zero viewers instead of reading a dead handler. The disposer is
  // the effect callback's return, captured by the fake's effectReturns —
  // the only captured return that is not a fake webServer unregister.
  // GW-fix-4 and later route modules also return real disposers, so select
  // the relay teardown by its registered effect label instead of by order.
  const relayEffectIndex = effectLabels.lastIndexOf('dsh-zen-remote: relay route')
  assert.ok(relayEffectIndex >= 0, 'the relay route effect label is recorded')
  const relayTeardown = effectReturns[relayEffectIndex]
  assert.equal(typeof relayTeardown, 'function', 'the relay registration carries a teardown')
  relayTeardown()
  assert.equal((await fetchShares()).shares.find((s) => s.sessionId === 'live-1').viewers, 0, 'a disposed relay handler reads as zero viewers, not a crash')

  const created = listeners.find((l) => l.event === 'agent/created').listener
  const startup = (id, header) => created({ agent: { id, session: { header: { version: 4, id, createdAt: stamp, isSeeded: false, ...header } } }, source: 'startup' })
  startup('auto-1')
  const after = JSON.parse(fs.readFileSync(sharesFile, 'utf8'))
  assert.ok(after.sessions['auto-1'], 'a fresh top-level session entered the table (autoShare on)')

  created({ agent: { id: 'resumed-1', session: { header: { version: 4, id: 'resumed-1', createdAt: stamp, isSeeded: false } } }, source: 'resume' })
  const afterResume = JSON.parse(fs.readFileSync(sharesFile, 'utf8'))
  assert.equal(afterResume.sessions['resumed-1'], undefined, "source 'resume' never shares")

  startup('child-1', { origin: 'subagent', parentSession: 'auto-1' })
  assert.equal(JSON.parse(fs.readFileSync(sharesFile, 'utf8')).sessions['child-1'], undefined)

  // A fork of a shared source follows it into the table; a fork of an
  // unknown source follows the autoShare knob instead (T33a-fix: a fork is
  // an ordinary new session) — and this row has the knob ON.
  startup('fork-1', { parentSession: 'auto-1', isSeeded: true })
  assert.ok(JSON.parse(fs.readFileSync(sharesFile, 'utf8')).sessions['fork-1'], 'the fork of a shared source is shared')
  startup('fork-2', { parentSession: 'never-heard-of', isSeeded: true })
  assert.ok(JSON.parse(fs.readFileSync(sharesFile, 'utf8')).sessions['fork-2'], 'an unreachable fork still follows autoShare (knob on here)')
  created({ agent: { id: 'resumed-2', session: { header: { version: 4, id: 'resumed-2', createdAt: stamp, isSeeded: true, parentSession: 'also-unknown' } } }, source: 'resume' })
  assert.equal(JSON.parse(fs.readFileSync(sharesFile, 'utf8')).sessions['resumed-2'], undefined, "source 'resume' never shares, fork header or not")

  // Reused persisted blank session (DSH 0.2.2+ session/create → agents.resume):
  // source is 'resume', but snapshotEvents() has no 'turn/start', so it IS a
  // newly claimed blank placeholder and auto-shares when the knob is on.
  created({
    agent: {
      id: 'reused-blank-1',
      session: {
        header: { version: 4, id: 'reused-blank-1', createdAt: stamp, isSeeded: false },
        snapshotEvents: () => [{ type: 'permission/preset', seq: 0 }, { type: 'session/end-seed', seq: 1 }],
      },
    },
    source: 'resume',
  })
  assert.ok(
    JSON.parse(fs.readFileSync(sharesFile, 'utf8')).sessions['reused-blank-1'],
    'a persisted blank session reclaimed via agents.resume is auto-shared',
  )

  created({
    agent: {
      id: 'resumed-established-1',
      session: {
        header: { version: 4, id: 'resumed-established-1', createdAt: stamp, isSeeded: false },
        snapshotEvents: () => [{ type: 'turn/start', seq: 0, data: { turn: 1 } }, { type: 'turn/end', seq: 1 }],
      },
    },
    source: 'resume',
  })
  assert.equal(
    JSON.parse(fs.readFileSync(sharesFile, 'utf8')).sessions['resumed-established-1'],
    undefined,
    'an established session resumed from disk is never re-shared',
  )

  // Live blank reuse (reuseLive in session/create emits no agent/created):
  // when Turn 1 starts on an unseeded live blank session, session/event
  // auto-shares it and marks it busy, unless it was manually unshared first.
  const onEvent = listeners.find((l) => l.event === 'session/event').listener
  onEvent(
    { id: 'live-blank-1', header: { version: 4, id: 'live-blank-1', createdAt: stamp, isSeeded: false } },
    { type: 'turn/start', data: { turn: 1 } },
  )
  assert.ok(
    JSON.parse(fs.readFileSync(sharesFile, 'utf8')).sessions['live-blank-1'],
    'turn 1 on an unshared live blank session auto-shares it',
  )

  // If the user manually unshared a blank session before Turn 1, Turn 1 must
  // respect that manual unshare and leave it closed.
  const unshareRes = { status: 0, body: '', setHeader() {}, writeHead(code) { this.status = code }, end(bytes) { if (bytes !== undefined) this.body = bytes.toString() } }
  await adminRoute.handler(
    jsonReq('POST', '/_dsh/zen-remote/admin/shares', { 'sec-fetch-site': 'same-origin' }, { action: 'unshare', sessionId: 'reused-blank-1' }),
    unshareRes,
  )
  assert.equal(unshareRes.status, 200)
  onEvent(
    { id: 'reused-blank-1', header: { version: 4, id: 'reused-blank-1', createdAt: stamp, isSeeded: false } },
    { type: 'turn/start', data: { turn: 1 } },
  )
  assert.equal(
    JSON.parse(fs.readFileSync(sharesFile, 'utf8')).sessions['reused-blank-1'],
    undefined,
    'a manually unshared blank session stays closed when Turn 1 starts',
  )

  created({
    agent: {
      id: 'reused-blank-1',
      session: {
        header: { version: 4, id: 'reused-blank-1', createdAt: stamp, isSeeded: false },
        snapshotEvents: () => [{ type: 'session/end-seed', seq: 0 }],
      },
    },
    source: 'resume',
  })
  assert.ok(
    JSON.parse(fs.readFileSync(sharesFile, 'utf8')).sessions['reused-blank-1'],
    're-claiming a blank session via agent/created clears manuallyUnshared and shares it',
  )

  // Same wiring, client role: no creation feed, no admin prefix — the
  // service being present changes nothing.
  const clientRoutes = []
  const client = makeFullCtx(clientRoutes, [])
  index.apply(client.ctx, { role: 'client' })
  assert.equal(client.listeners.filter((l) => l.event === 'agent/created').length, 0, "the client role never subscribes agent/created")
  assert.equal(clientRoutes.filter((r) => String(r.path).startsWith('/_dsh/zen-remote/admin')).length, 0, 'no admin prefix on the client role')
})

test('T33a-fix: a throwing agent/created listener is swallowed and warned, never propagated', async () => {
  const index = await import(INDEX_URL)
  // The feed dispatches SERIALLY: a rejection rolls the whole session
  // creation back, so the listener must contain its own failures.
  fs.rmSync(path.join(TEMP_HOME, 'zen-remote-state.json'), { force: true })
  const { ctx, listeners, warns } = makeCtx()
  index.apply(ctx, { autoShareNewSessions: true })
  const created = listeners.find((l) => l.event === 'agent/created').listener

  // An agent whose session read explodes mid-flight (a hostile getter, the
  // simplest faithful stand-in for any bookkeeping failure below).
  assert.doesNotThrow(() => created({
    agent: { id: 'hostile', get session() { throw new Error('probe') } },
    source: 'startup',
  }), 'the listener must not let the error escape')
  assert.ok(
    warns.some((args) => String(args[0]).includes('cannot share new session')),
    'the failure is warned through the logger',
  )

  created({
    agent: { id: 'after-boom', session: { header: { version: 4, id: 'after-boom', createdAt: 1, isSeeded: false } } },
    source: 'startup',
  })
  assert.ok(
    JSON.parse(fs.readFileSync(path.join(TEMP_HOME, 'zen-remote-state.json'), 'utf8')).sessions['after-boom'],
    'the listener keeps working after a swallowed failure',
  )
})

test('PB-26a: agent/created records a subagent child in the parent index AT ONCE — a header-less child event already refreshes the shared parent, startup and resume alike', async () => {
  const index = await import(INDEX_URL)
  // Two shared parents with hour-old clocks, one per creation source. The
  // child itself never enters the table (T33a), so the only way its motion
  // shows up on disk is through the parent link — and the session/event
  // below carries NO header, so the index cannot learn the link there: only
  // agent/created could have recorded it. (Before PB-26a a sidechat child
  // reached the index on its FIRST session/event at the earliest, so the
  // relay answered not-shared for it in between.)
  const sharesFile = path.join(TEMP_HOME, 'zen-remote-state.json')
  // Control Date.now so the same apply() can cross the 60s activity-flush
  // window between the startup and resume observations without opening a
  // second store, and each parent's isolation is checked on disk.
  const realDateNow = Date.now
  let fakeNow = realDateNow.call(Date)
  Date.now = () => fakeNow
  const oldStamp = fakeNow - 3_600_000
  fs.writeFileSync(sharesFile, JSON.stringify({
    version: 1,
    sessions: {
      'parent-startup': { sharedAt: oldStamp, lastActivityAt: oldStamp },
      'parent-resume': { sharedAt: oldStamp, lastActivityAt: oldStamp },
    },
  }))
  try {
    const routes = []
    const listeners = []
    const services = {
      logger: { warn() {} },
      webServer: { register: (route) => { routes.push(route); return () => {} } },
      sessions: { get: () => undefined },
      sessionQuery: {},
      connection: { admit: () => ({ peer: {} }) },
    }
    const ctx = {
      plugin() {},
      on(event, listener) { listeners.push({ event, listener }) },
      effect: trackEffect,
      reflect: { get: () => undefined },
      inject: tightInject(services),
    }
    index.apply(ctx, {})
    const adminRoute = routes.find((r) => r.path === '/_dsh/zen-remote/admin')
    assert.ok(adminRoute, 'the host role registered the admin shares route')
    const readLiveShares = async () => {
      const res = {
        status: 0,
        body: '',
        setHeader() {},
        writeHead(code) { this.status = code },
        end(bytes) { if (bytes !== undefined) this.body = bytes.toString() },
      }
      await adminRoute.handler({ method: 'GET', url: '/_dsh/zen-remote/admin/shares', headers: {} }, res)
      assert.equal(res.status, 200)
      return Object.fromEntries(JSON.parse(res.body).shares.map((entry) => [entry.sessionId, entry]))
    }
    const readLiveTable = async () => {
      const live = await readLiveShares()
      return Object.keys(live)
        .sort()
        .map((id) => ({
          sessionId: id,
          sharedAt: live[id].sharedAt,
          lastActivityAt: live[id].lastActivityAt,
          busy: live[id].busy,
        }))
    }
    const created = listeners.find((l) => l.event === 'agent/created').listener
    const onEvent = listeners.find((l) => l.event === 'session/event').listener
    // The live Session shape: `session.id` is a getter over the header's
    // single copy, and the header carries dsh-session's two subagent fields.
    const child = (id, parentSession) => ({
      id,
      header: { version: 4, id, createdAt: oldStamp, isSeeded: false, origin: 'subagent', parentSession },
    })

    created({ agent: { id: 'side-startup', session: child('side-startup', 'parent-startup') }, source: 'startup' })
    assert.equal(JSON.parse(fs.readFileSync(sharesFile, 'utf8')).sessions['side-startup'], undefined, 'the child itself still never enters the table')
    onEvent({ id: 'side-startup' }, { type: 'user/message' })
    const afterStartup = JSON.parse(fs.readFileSync(sharesFile, 'utf8'))
    assert.ok(afterStartup.sessions['parent-startup'].lastActivityAt > oldStamp, "the child's header-less event reached its parent — the link was recorded by agent/created")
    assert.equal(afterStartup.sessions['parent-resume'].lastActivityAt, oldStamp, 'the other parent is untouched')
    const liveAfterStartup = await readLiveShares()
    assert.ok(liveAfterStartup['parent-startup'].lastActivityAt > oldStamp, 'live parent-startup clock moved')
    assert.equal(liveAfterStartup['parent-resume'].lastActivityAt, oldStamp, 'live parent-resume clock did not move')

    // Cross the global 60s activity-flush window so the resume observation
    // below lands as its own disk write on the SAME apply() instance.
    fakeNow += 61_000
    // A cold-restored child (source 'resume') is indexed the same way, before
    // the early return that keeps resumes out of the share table.
    created({ agent: { id: 'side-resume', session: child('side-resume', 'parent-resume') }, source: 'resume' })
    assert.equal(JSON.parse(fs.readFileSync(sharesFile, 'utf8')).sessions['side-resume'], undefined, "source 'resume' still never shares")
    onEvent({ id: 'side-resume' }, { type: 'user/message' })
    const afterResume = JSON.parse(fs.readFileSync(sharesFile, 'utf8'))
    assert.ok(afterResume.sessions['parent-resume'].lastActivityAt > oldStamp, 'a resumed child is linked too')
    assert.equal(
      afterResume.sessions['parent-startup'].lastActivityAt,
      afterStartup.sessions['parent-startup'].lastActivityAt,
      'the resume activity leaves the other parent untouched',
    )
    const liveAfterResume = await readLiveShares()
    assert.ok(liveAfterResume['parent-resume'].lastActivityAt > oldStamp, 'live parent-resume clock moved')
    assert.equal(
      liveAfterResume['parent-startup'].lastActivityAt,
      liveAfterStartup['parent-startup'].lastActivityAt,
      'live parent-startup clock stayed untouched',
    )

    // The control: a top-level creation records nothing, and a stranger's
    // header-less event moves no clock. Advance the clock before each step and
    // compare the FULL live shares table against a pre-step baseline so a
    // hidden in-memory touch or a spurious top-1 share cannot hide inside the
    // 60s coalescing window.
    fakeNow += 1
    const diskBaseline = JSON.parse(fs.readFileSync(sharesFile, 'utf8'))
    const liveBaseline = await readLiveTable()
    assert.deepEqual(liveBaseline.map((row) => row.sessionId), ['parent-resume', 'parent-startup'])
    assert.equal(
      liveBaseline.find((row) => row.sessionId === 'parent-startup').lastActivityAt,
      liveAfterStartup['parent-startup'].lastActivityAt,
    )
    assert.equal(
      liveBaseline.find((row) => row.sessionId === 'parent-resume').lastActivityAt,
      liveAfterResume['parent-resume'].lastActivityAt,
    )
    created({ agent: { id: 'top-1', session: { id: 'top-1', header: { version: 4, id: 'top-1', createdAt: oldStamp, isSeeded: false } } }, source: 'startup' })
    assert.equal(
      JSON.parse(fs.readFileSync(sharesFile, 'utf8')).sessions['top-1'],
      undefined,
      'a top-level creation does not share itself',
    )
    assert.deepEqual(JSON.parse(fs.readFileSync(sharesFile, 'utf8')), diskBaseline, 'a top-level creation moves nothing on disk')
    assert.deepEqual(await readLiveTable(), liveBaseline, 'a top-level creation leaves the full live shares table unchanged')

    fakeNow += 1
    onEvent({ id: 'nobody' }, { type: 'user/message' })
    assert.deepEqual(JSON.parse(fs.readFileSync(sharesFile, 'utf8')), diskBaseline, 'an unlinked stranger moves nothing on disk')
    assert.deepEqual(await readLiveTable(), liveBaseline, 'an unlinked stranger leaves the full live shares table unchanged')
  } finally {
    Date.now = realDateNow
  }
})

test('PB-1: BOTH roles provide a zenRemote service whose bridge() registers, validates and disposes', async () => {
  const index = await import(INDEX_URL)
  for (const role of ['host', 'client']) {
    const config = role === 'host' ? {} : { role: 'client' }
    const { ctx, provides, effects } = makeCtx()
    index.apply(ctx, config)

    const provided = provides.find((p) => p.name === 'zenRemote')
    assert.ok(provided, `the ${role} role provides the zenRemote service`)
    assert.equal(typeof provided.value.bridge, 'function', 'the service exposes bridge()')
    assert.equal(provides.length, 1, 'exactly one service is provided')

    // The module slot carries the SAME registry the service writes into, so
    // later tasks read it without reaching into a context.
    const registry = index.getBridgeRegistry()
    assert.ok(registry, `the ${role} role installs the module-slot registry`)

    // A legal declaration registers through the service and shows up in the
    // registry; the dispose it returned removes exactly that declaration.
    const dispose = provided.value.bridge({
      plugin: '@acme/panel-bridge', version: '1.0.0', routes: [{ path: '/panel/tasks', scope: 'session' }],
    })
    assert.equal(typeof dispose, 'function', 'bridge() returns a dispose function')
    assert.equal(registry.get('@acme/panel-bridge')?.version, '1.0.0', 'the declaration reached the registry')

    // An illegal declaration throws through and registers nothing.
    assert.throws(
      () => provided.value.bridge({ plugin: 'BAD NAME', version: '1', routes: [{ path: '/x', scope: 'session' }] }),
      /plugin/,
      'an illegal declaration must throw',
    )
    assert.deepEqual(registry.list().map((d) => d.plugin), ['@acme/panel-bridge'], 'the rejection registered nothing')

    dispose()
    assert.equal(registry.get('@acme/panel-bridge'), undefined, 'the dispose removed its own declaration')

    // The identity-guarded disposal effect clears the module slot for THIS
    // row (and only this row — a reload replaces the slot before this runs).
    // The client role's extra effects include the OAuth background renewal
    // lifecycle and the fetch-route fallback timer cleanup; effects[0] is
    // still the bridge registry disposal.
    assert.equal(effects.length, role === 'host' ? 4 : 6)
    effects[0]()
    assert.equal(index.getBridgeRegistry(), undefined, `the ${role} row disposal cleared the module slot`)
  }
})

test('PB-1: a row reload swaps in a NEW registry; the old row disposal cannot clear it', async () => {
  const index = await import(INDEX_URL)
  const first = makeCtx()
  index.apply(first.ctx, {})
  const firstRegistry = index.getBridgeRegistry()

  // The reload: a fresh apply installs its registry BEFORE the old row's
  // disposal effect runs (cordis disposes the old fiber after applying the
  // new one) — the identity guard then must NOT clear the new slot.
  const second = makeCtx()
  index.apply(second.ctx, {})
  const secondRegistry = index.getBridgeRegistry()
  assert.notEqual(firstRegistry, secondRegistry, 'a new apply built a new registry')
  first.effects[0]()
  assert.equal(index.getBridgeRegistry(), secondRegistry, 'the OLD disposal left the NEW slot alone')
  second.effects[0]()
  assert.equal(index.getBridgeRegistry(), undefined, 'and its own disposal still clears it')
})

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

async function waitFor(fn, timeoutMs, message) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (fn()) return
    await sleep(50)
  }
  assert.ok(fn(), message)
}

/** Fake ctx with an EXECUTING inject over exactly the given services, for
 * grabbing the routes apply() registers (same shape as the admin test's
 * ctxRecording, parameterized). */
function ctxExecuting(services) {
  const routes = []
  const all = {
    logger: { warn() {} },
    plugin() {},
    on() {},
    effect: trackEffect,
    reflect: { get: () => undefined },
    webServer: { register: (route) => { routes.push(route); return () => {} } },
    ...services,
  }
  const ctx = { ...all, inject(deps, cb) { if (deps.every((d) => all[d] !== undefined)) cb(Object.assign(Object.create(ctx), all)) } }
  return { ctx, routes }
}

async function listen(server) {
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  return `http://127.0.0.1:${server.address().port}`
}

async function close(server) {
  await new Promise((resolve) => server.close(resolve))
}

test('T17: the client-config route re-reads volatile row fields and the effective role per request', async () => {
  const index = await import(INDEX_URL)
  let turnFold = false
  let liftRatio
  const row = {
    role: 'host',
    // The loader wraps volatile fields in { get() } references — this is
    // that shape, with mutable returns so the test can age them mid-stream.
    turnFoldDesktop: { get: () => turnFold },
    keyboardLiftRatio: { get: () => liftRatio },
  }
  const { ctx, routes } = ctxExecuting({})
  index.apply(ctx, row)
  const route = routes.find((r) => r.path === index.CLIENT_CONFIG_ROUTE)
  assert.ok(route, 'the client-config route mounts with just a webServer')
  assert.equal(route.auth, 'required', 'D23-2: client-config route declares auth: required')
  const server = http.createServer((req, res) => { void route.handler(req, res) })
  const base = await listen(server)
  try {
    const first = JSON.parse((await request(server.address().port, { method: 'GET', path: '/_dsh/mobile-nav/client-config' })).body)
    assert.equal(first.role, 'host', 'the effective role rides the response (T17 role probe)')
    assert.equal(first.turnFoldDesktop, false)
    assert.equal(first.hideInactiveRemoteWorkspaces, true)
    assert.ok(!('keyboardLiftRatio' in first), 'an unset knob is omitted, not zeroed')
    assert.equal(typeof first.localDshVersion, 'string')
    assert.notEqual(first.localDshVersion, '')
    assert.ok(Array.isArray(first.localPlugins), 'client-config exposes localPlugins array')

    const reg = index.getBridgeRegistry()
    reg.register({ plugin: 'probe-local-plugin', version: '0.33.0', routes: [{ path: '/probe/x', scope: 'session' }] })

    // Same process, same route, same row object: only the volatile getters
    // moved. An apply-time snapshot would keep answering the old values.
    turnFold = true
    liftRatio = 0.9
    row.role = 'client'
    row.hideInactiveRemoteWorkspaces = false
    const second = JSON.parse((await request(server.address().port, { method: 'GET', path: '/_dsh/mobile-nav/client-config' })).body)
    assert.equal(second.turnFoldDesktop, true)
    assert.equal(second.hideInactiveRemoteWorkspaces, false)
    assert.equal(second.keyboardLiftRatio, 0.9)
    assert.equal(second.role, 'client', 'the role follows the row without a reload')
    assert.equal(second.localDshVersion, first.localDshVersion)
    assert.ok(
      second.localPlugins.some((p) => p.plugin === 'probe-local-plugin' && p.version === '0.33.0' && p.adapted === false),
      'client-config reflects live localPlugins snapshot',
    )
  } finally {
    await close(server)
  }
})

test('T17: the upload and share-export routes stay unmounted without a connection service', async () => {
  const index = await import(INDEX_URL)
  const share = await import(SHARE_URL)
  const { ctx, routes } = ctxExecuting({
    sessions: { get: () => undefined },
    sessionQuery: {},
  })
  index.apply(ctx, {})
  const paths = routes.map((r) => r.path)
  assert.ok(!paths.includes(index.UPLOAD_ROUTE), 'no upload route without connection')
  assert.ok(!paths.includes(share.SHARE_EXPORT_ROUTE), 'no share-export route without connection')
  assert.ok(paths.includes(index.CLIENT_CONFIG_ROUTE), 'client-config needs no connection and still mounts')
})

test('T17: the upload route refuses an unadmitted request and passes an admitted one', async () => {
  const index = await import(INDEX_URL)
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-zen-remote-t17-upload-'))
  try {
    for (const admission of [{ rejection: 401 }, { rejection: 403 }]) {
      const { ctx, routes } = ctxExecuting({
        sessions: { get: (id) => (id === 's' ? { header: { cwd: workspace } } : undefined) },
        connection: { admit: () => admission },
      })
      index.apply(ctx, {})
      const route = routes.find((r) => r.path === index.UPLOAD_ROUTE)
      const server = http.createServer((req, res) => { void route.handler(req, res) })
      const base = await listen(server)
      try {
        const response = await fetch(`${base}${index.UPLOAD_ROUTE}?session=s&name=a.txt`, {
          method: 'POST',
          headers: { origin: base },
          body: 'x',
        })
        assert.equal(response.status, admission.rejection)
        const body = await response.json()
        assert.equal(body.ok, false)
        assert.equal(body.error.code, admission.rejection === 401 ? 'unauthorized' : 'forbidden')
      } finally {
        await close(server)
      }
    }

    // An admitting connection service changes nothing else: 201, bytes on
    // disk, same envelope as before T17.
    const { ctx, routes } = ctxExecuting({
      sessions: { get: (id) => (id === 's' ? { header: { cwd: workspace } } : undefined) },
      connection: { admit: () => ({ peer: {} }) },
    })
    index.apply(ctx, {})
    const route = routes.find((r) => r.path === index.UPLOAD_ROUTE)
    const server = http.createServer((req, res) => { void route.handler(req, res) })
    const base = await listen(server)
    try {
      const response = await fetch(`${base}${index.UPLOAD_ROUTE}?session=s&name=ok.txt`, {
        method: 'POST',
        headers: { origin: base },
        body: 'payload',
      })
      assert.equal(response.status, 201)
      const body = await response.json()
      assert.equal(body.ok, true)
      assert.equal(body.bytes, 7)
    } finally {
      await close(server)
    }
  } finally {
    fs.rmSync(workspace, { recursive: true, force: true })
  }
})

test('T17: a restart-required row change reloads the row exactly once; a live-read change never does', async (t) => {
  t.mock.timers.enable({ apis: ['setInterval'] })
  const index = await import(INDEX_URL)
  const restarts = []
  const { ctx } = makeCtx()
  // cordis 4.0.4: ctx.fiber is the row's own Fiber and restart() its public
  // dispose-and-reload entry — this fake stands in for it.
  ctx.fiber = { restart: () => { restarts.push(1); return Promise.resolve() } }
  const row = { port: 4000, serverName: 'before' }
  index.apply(ctx, row)
  assert.equal(restarts.length, 0)

  row.serverName = 'after'
  t.mock.timers.tick(2300)
  assert.equal(restarts.length, 0, 'a serverName change never reloads the row')

  row.port = 4001
  t.mock.timers.tick(2000)
  assert.equal(restarts.length, 1, 'the port change reloads the row')
  row.port = 4002
  t.mock.timers.tick(2300)
  assert.equal(restarts.length, 1, 'the watcher stopped after firing')
})

test('T17b: a loader/volatile-update dispatch reloads the row immediately, without waiting for the poll', async (t) => {
  t.mock.timers.enable({ apis: ['setInterval'] })
  const index = await import(INDEX_URL)
  const restarts = []
  const { ctx, listeners } = makeCtx()
  ctx.fiber = { restart: () => { restarts.push(1); return Promise.resolve() } }
  const row = { port: 4000, serverName: 'before' }
  index.apply(ctx, row)
  const update = listeners.find((l) => l.event === 'loader/volatile-update')
  assert.ok(update, 'apply subscribes loader/volatile-update on the row context')

  // A volatile-only save lands and the loader announces it — dispatched
  // synchronously, BEFORE any 2s poll tick can run. The restart must not
  // wait for the poll.
  row.port = 4001
  update.listener()
  assert.equal(restarts.length, 1, 'the dispatch reloaded the row on the spot')
  row.port = 4002
  update.listener()
  t.mock.timers.tick(2300)
  assert.equal(restarts.length, 1, 'the watcher is disarmed after the event fired')
})

test('T17b: a volatile-update dispatch touching only live-read fields never reloads', async () => {
  const index = await import(INDEX_URL)
  const restarts = []
  const { ctx, listeners } = makeCtx()
  ctx.fiber = { restart: () => { restarts.push(1); return Promise.resolve() } }
  const row = { port: 4000, serverName: 'before' }
  index.apply(ctx, row)
  const update = listeners.find((l) => l.event === 'loader/volatile-update')
  row.serverName = 'after'
  update.listener()
  assert.equal(restarts.length, 0, 'the fingerprint did not move: no reload')
  // The watcher stays armed: a real restart-field move still reloads.
  row.port = 4001
  update.listener()
  assert.equal(restarts.length, 1, 'the same watcher still catches the restart-field move')
})

test('KMN-39: a VAPID source flip with an unchanged value reloads the row', async (t) => {
  t.mock.timers.enable({ apis: ['setInterval'] })
  const index = await import(INDEX_URL)
  const restarts = []
  const { ctx } = makeCtx()
  ctx.fiber = { restart: () => { restarts.push(1); return Promise.resolve() } }
  const row = { vapidSubject: 'mailto:support@zen-remote.com' }
  index.apply(ctx, row)
  delete row.vapidSubject
  t.mock.timers.tick(2300)
  assert.equal(restarts.length, 1, 'the source flag moved even though the value did not')
})

test('resolveRole normalizes to host or client', async () => {
  const index = await import(INDEX_URL)
  assert.equal(index.resolveRole(undefined), 'host')
  assert.equal(index.resolveRole({}), 'host')
  assert.equal(index.resolveRole({ role: 'host' }), 'host')
  assert.equal(index.resolveRole({ role: 'client' }), 'client')
  assert.equal(index.resolveRole({ role: 'x' }), 'host')
  assert.equal(index.resolveRole({ role: 'Host' }), 'host')
  assert.equal(index.resolveRole({ role: 123 }), 'host')
  // T17b: since every field is volatile, the row hands over `{ get() }`
  // live references — resolveRole must unwrap before comparing, or a client
  // row would always answer host.
  assert.equal(index.resolveRole({ role: { get: () => 'client' } }), 'client', 'the volatile wrapper is unwrapped')
  assert.equal(index.resolveRole({ role: { get: () => 'host' } }), 'host')
  assert.equal(index.resolveRole({ role: { get: () => 'x' } }), 'host')
})

test('cordis.patch.yml carries exactly one insert row: the main entry', () => {
  const ids = [...fs.readFileSync(PATCH_PATH, 'utf8').matchAll(/^\s*-\s+id:\s*(\S+)\s*$/gm)].map((m) => m[1])
  assert.deepEqual(ids, ['dsh-zen-remote'])
})

test('peer role registers /_dsh/zen-remote/client exactly once on webServer (no host remoteStatusOnly collision) and serves peer/status + peer/join', async () => {
  const index = await import(INDEX_URL)
  const exact = new Map()
  const prefixes = new Map()
  const duplicateErrors = []
  const disposers = []
  const services = {
    logger: { warn() {}, info() {} },
    webServer: {
      exact,
      prefixes,
      upgrades: new Map(),
      match(pathname) {
        if (exact.has(pathname)) return exact.get(pathname)
        let best
        for (const [p, route] of prefixes.entries()) {
          if (pathname === p || pathname.startsWith(`${p}/`)) {
            if (!best || p.length > best.path.length) best = route
          }
        }
        return best
      },
      register(route) {
        const table = route.kind === 'exact' ? exact : prefixes
        if (table.has(route.path)) {
          const err = new Error(`webserver: duplicate ${route.kind} route "${route.path}"`)
          duplicateErrors.push(err.message)
          throw err
        }
        table.set(route.path, route)
        return () => { table.delete(route.path) }
      },
    },
    sessions: { get: () => undefined },
    sessionQuery: {},
    connection: { admit: () => ({ peer: {} }) },
    effectReturns: disposers,
  }
  const ctx = {
    plugin() {},
    provide() { return () => {} },
    on() { return () => {} },
    effect(fn) {
      const stop = fn()
      if (typeof stop === 'function') disposers.push(stop)
    },
    logger: services.logger,
    reflect: { get: (name) => services[name] },
    inject: (deps, cb, inheritedDeps = []) => {
      if (!deps.every((d) => services[d] !== undefined)) return
      const mergedDeps = [...inheritedDeps, ...deps]
      const target = {
        get: (name) => services[name],
        reflect: { get: (name) => services[name] },
        inject: (subDeps, subCb) => ctx.inject(subDeps, subCb, mergedDeps),
        effect: (fn) => {
          try {
            const out = fn()
            if (typeof out === 'function') disposers.push(out)
            return out
          } catch {
            // Mirrors Cordis effect failure leaving earlier registrations intact.
            return undefined
          }
        },
      }
      const scoped = new Proxy(target, {
        get(t, prop) {
          if (typeof prop === 'symbol' || prop in t) return Reflect.get(t, prop)
          if (mergedDeps.includes(prop)) return services[prop]
          throw new Error(`cannot get property "${String(prop)}" without inject`)
        },
      })
      cb(scoped)
    },
  }

  index.apply(ctx, { role: 'peer' })
  const server = http.createServer((req, res) => {
    const pathname = new URL(req.url ?? '/', 'http://x').pathname
    const matched = services.webServer.match(pathname)
    if (!matched) {
      res.writeHead(404)
      res.end()
      return
    }
    void matched.handler(req, res)
  })
  const base = await listen(server)
  try {
    assert.deepEqual(duplicateErrors, [], 'peer role must not collide on duplicate webServer route registration')

    const statusRes = await fetch(`${base}/_dsh/zen-remote/client/peer/status`)
    assert.equal(statusRes.status, 200, 'peer/status must answer 200 on peer role, not 404 not-found')
    const statusBody = await statusRes.json()
    assert.equal(typeof statusBody.nodeId, 'string')

    const joinRes = await fetch(`${base}/_dsh/zen-remote/client/peer/join`, {
      method: 'POST',
      headers: { origin: base, 'content-type': 'application/json' },
      body: JSON.stringify({ inviteUri: 'zr-net+insecure://127.0.0.1:9/0123456789abcdef#test-key' }),
    })
    const joinBody = await joinRes.json()
    assert.equal(joinRes.status, 200, `peer/join must answer 200 instead of ${joinRes.status} (${JSON.stringify(joinBody)})`)
    assert.equal(joinBody.ok, true)

    const reportRes = await fetch(`${base}/_dsh/zen-remote/client/debug-report`)
    assert.equal(reportRes.status, 200)
    const reportBody = await reportRes.json()
    assert.equal(typeof reportBody.gateway, 'object', 'peer role debug report retains serving gateway summary')
  } finally {
    await close(server)
    for (const stop of disposers.splice(0)) {
      try { stop() } catch { /* ignore */ }
    }
    fs.rmSync(path.join(TEMP_HOME, 'zen-remote-state.json'), { force: true })
  }
})

test('PS-2: unreadable zen-remote-state.json degrades safely at apply() without losing state or halting IPC/routes', async () => {
  const { syncBuiltinESMExports } = require('node:module')
  const index = await import(INDEX_URL)
  const { ensurePeerIdentity } = await import(pathToFileURL(path.join(__dirname, '..', 'lib', 'state-store.js')).href)
  const stateFile = path.join(TEMP_HOME, 'zen-remote-state.json')
  fs.rmSync(stateFile, { force: true })

  const seeded = ensurePeerIdentity(stateFile)
  const beforeBytes = fs.readFileSync(stateFile)

  const realReadFileSync = fs.readFileSync
  const readError = Object.assign(new Error(`EACCES: permission denied, open '${stateFile}'`), {
    code: 'EACCES',
    syscall: 'open',
    path: stateFile,
  })
  const arm = () => {
    fs.readFileSync = function patchedRead(p, opt) {
      if (p === stateFile) throw readError
      return realReadFileSync(p, opt)
    }
    syncBuiltinESMExports()
  }
  const disarm = () => {
    fs.readFileSync = realReadFileSync
    syncBuiltinESMExports()
  }

  const runPeerApply = () => {
    const routes = []
    const stops = []
    const warns = []
    const all = {
      logger: { info() {}, warn: (...a) => warns.push(a) },
      plugin() {},
      on() { return () => {} },
      effect(fn) {
        const stop = fn()
        if (typeof stop === 'function') stops.push(stop)
        return stop
      },
      reflect: { get: () => undefined },
      webServer: {
        register: (entry) => {
          routes.push(entry)
          return () => {}
        },
      },
      connection: { admit: () => ({ peer: {} }) },
      sessions: { get: () => undefined },
      sessionQuery: {},
    }
    const ctx = {
      ...all,
      inject(deps, cb) {
        if (deps.every((d) => all[d] !== undefined)) cb(Object.assign(Object.create(ctx), all))
      },
    }
    index.apply(ctx, { role: 'peer' })
    return { routes, stops, warns }
  }

  let server
  let first
  try {
    arm()
    assert.doesNotThrow(() => {
      first = runPeerApply()
    }, 'apply() must catch unreadable state-file error on role=peer')
    assert.equal(index.getPeerEngine(), undefined, 'peerEngine stays unmounted when identity cannot load')
    assert.ok(first.stops.length >= 2, 'restart-watcher + IPC and peer effects still register')

    const clientPrefix = first.routes.find((r) => r.kind === 'prefix' && r.path === '/_dsh/zen-remote/client')
    assert.ok(clientPrefix, 'client prefix route still mounts')
    assert.ok(first.routes.some((r) => r.path === index.CLIENT_CONFIG_ROUTE), 'client-config route still mounts')

    server = http.createServer((req, res) => {
      const pathname = new URL(req.url ?? '/', 'http://127.0.0.1').pathname
      if (pathname.startsWith(clientPrefix.path)) {
        clientPrefix.handler(req, res)
        return
      }
      res.writeHead(404)
      res.end()
    })
    const baseUrl = await listen(server)
    const port = Number(new URL(baseUrl).port)

    const statusRes = await request(port, { method: 'GET', path: '/_dsh/zen-remote/client/peer/status' })
    assert.equal(statusRes.status, 200)
    const statusBody = JSON.parse(statusRes.body)
    assert.equal(statusBody.gatewayState, 'identity-error')
    assert.equal(statusBody.identityError, 'state-file-unreadable')
    assert.equal(statusBody.configured, false)
    assert.equal(statusBody.nodeId, '')
    assert.equal(statusRes.body.includes(TEMP_HOME), false, 'HTTP body must never leak OS directory paths')
    assert.equal(statusRes.body.includes('zen-remote-state.json'), false, 'HTTP body must never leak state filenames')

    const joinRes = await request(port, {
      method: 'POST',
      path: '/_dsh/zen-remote/client/peer/join',
      headers: { origin: `http://127.0.0.1:${port}`, host: `127.0.0.1:${port}` },
      body: { inviteUri: 'zr-net://10.0.0.1:19393/0123456789abcdef' },
    })
    assert.equal(joinRes.status, 503)
    assert.deepEqual(JSON.parse(joinRes.body), { ok: false, error: { code: 'identity-error' } })
  } finally {
    disarm()
    if (server !== undefined) await close(server)
    if (first !== undefined) {
      for (const stop of first.stops) stop()
    }
  }

  assert.deepEqual(fs.readFileSync(stateFile), beforeBytes, 'unreadable state file must remain byte-for-byte untouched')

  let second
  try {
    second = runPeerApply()
    const recovered = index.getPeerEngine()
    assert.ok(recovered !== undefined, 'once readable again, apply() mounts peerEngine')
    assert.equal(recovered.status().nodeId, seeded.nodeId, 'original Ed25519 identity recovers intact')
  } finally {
    if (second !== undefined) {
      for (const stop of second.stops) stop()
    }
    fs.rmSync(stateFile, { force: true })
  }
})

test('T6 plugin bridge default consent: dsh-better-sidebar defaults ON while other plugins default OFF across peer and host roles', async () => {
  const index = await import(INDEX_URL)
  const { Config } = await import(pathToFileURL(path.join(__dirname, '..', 'lib', 'config.js')).href)

  async function verifyRole(role) {
    const webRoutes = []
    const disposers = []
    const pluginCalls = []
    const provides = []
    const consentState = { map: undefined }
    const gatewayService = {
      invoke: async () => ({}),
      stream: async () => (async function* () {})(),
    }
    const services = {
      logger: { info() {}, warn() {} },
      webServer: {
        register(entry) {
          webRoutes.push(entry)
          return () => {}
        },
      },
      typertGateway: gatewayService,
      connection: { admit: () => ({ peer: {} }) },
      sessions: { get: () => undefined },
      sessionQuery: {},
    }
    const listeners = []
    const ctx = {
      logger: services.logger,
      plugin(mod, cfg) { pluginCalls.push({ mod, cfg }) },
      provide(name, val) { provides.push({ name, val }); return () => {} },
      on(event, listener) { listeners.push({ event, listener }); return () => {} },
      effect(fn) {
        const stop = fn()
        if (typeof stop === 'function') disposers.push(stop)
        return stop
      },
      reflect: { get: () => undefined },
      inject(deps, cb) {
        if (deps.every((d) => services[d] !== undefined)) {
          cb(Object.assign(Object.create(ctx), services))
        }
      },
    }
    const rowCfg = Config({ role, autoShareNewSessions: true })
    Object.defineProperty(rowCfg, 'pluginBridgeConsent', {
      enumerable: true,
      value: { get: () => consentState.map },
    })
    index.apply(ctx, rowCfg)
    const onCreated = listeners.find((l) => l.event === 'agent/created')?.listener
    assert.ok(onCreated, 'agent/created listener registered')
    onCreated({ agent: { id: 's1', session: { id: 's1', header: { version: 4, id: 's1', createdAt: Date.now(), isSeeded: false } } }, source: 'startup' })

    const zrService = provides.find((p) => p.name === 'zenRemote')?.val
    assert.ok(zrService, 'zenRemote service provided')
    disposers.push(zrService.bridge({
      plugin: 't6-server-panel',
      version: '1.0.0',
      routes: [{ path: '/t6-panel/info', scope: 'server', methods: ['GET'] }],
    }))
    disposers.push(zrService.bridge({
      plugin: 'dsh-better-sidebar',
      version: '0.25.0',
      routes: [{ path: '/sidebar/info', scope: 'server', methods: ['GET'] }],
    }))

    const relayEntry = webRoutes.find((r) => r.kind === 'prefix' && r.path === '/_dsh/zen-remote/relay')
    const adminEntry = webRoutes.find((r) => r.kind === 'prefix' && r.path === '/_dsh/zen-remote/admin')
    assert.ok(relayEntry && adminEntry, 'relay and admin prefixes mounted')
    const gateCall = pluginCalls.find((c) => typeof c.cfg?.relaySecret === 'string' && c.cfg.relaySecret.length > 0)
    assert.ok(gateCall, 'relaySecret wired into gateway child config')
    const secret = gateCall.cfg.relaySecret

    const server = http.createServer((req, res) => {
      if ((req.url ?? '').startsWith('/_dsh/zen-remote/admin')) {
        void adminEntry.handler(req, res)
        return
      }
      void relayEntry.handler(req, res)
    })
    const base = await listen(server)
    try {
      const devices = role === 'peer' ? ['peer:abcd1234', 'abcd1234'] : ['abcd1234']
      let otherDigest
      let bsDigest
      for (const dev of devices) {
        const hs = await fetch(`${base}/_dsh/zen-remote/relay/v1/handshake`, {
          method: 'POST',
          headers: {
            'x-zen-remote-secret': secret,
            'x-zen-remote-via': 'gateway',
            'x-zen-remote-role': 'desktop-client',
            'x-zen-remote-device': dev,
            'content-type': 'application/json',
          },
          body: '{}',
        })
        assert.equal(hs.status, 200)
        const body = await hs.json()
        assert.equal(body.plugins['t6-server-panel'].serverScopeConsent, false, `${role}/${dev}: non-sidebar plugin defaults OFF`)
        assert.equal(body.plugins['dsh-better-sidebar'].serverScopeConsent, true, `${role}/${dev}: dsh-better-sidebar defaults ON`)
        otherDigest = body.plugins['t6-server-panel'].digest
        bsDigest = body.plugins['dsh-better-sidebar'].digest

        const deniedRes = await fetch(`${base}/_dsh/zen-remote/relay/v1/plugin`, {
          method: 'POST',
          headers: {
            'x-zen-remote-secret': secret,
            'x-zen-remote-via': 'gateway',
            'x-zen-remote-role': 'desktop-client',
            'x-zen-remote-device': dev,
            'x-zr-plugin': 't6-server-panel',
            'x-zr-plugin-version': '1.0.0',
            'x-zr-plugin-digest': otherDigest,
            'x-zr-path': '/t6-panel/info',
            'x-zr-query': 'sessionId=s1',
            'x-zr-method': 'GET',
          },
        })
        assert.equal(deniedRes.status, 403)
        assert.equal((await deniedRes.json()).error.code, 'consent-off')

        const bsRes = await fetch(`${base}/_dsh/zen-remote/relay/v1/plugin`, {
          method: 'POST',
          headers: {
            'x-zen-remote-secret': secret,
            'x-zen-remote-via': 'gateway',
            'x-zen-remote-role': 'desktop-client',
            'x-zen-remote-device': dev,
            'x-zr-plugin': 'dsh-better-sidebar',
            'x-zr-plugin-version': '0.25.0',
            'x-zr-plugin-digest': bsDigest,
            'x-zr-path': '/sidebar/info',
            'x-zr-query': 'sessionId=s1',
            'x-zr-method': 'GET',
          },
        })
        assert.notEqual(bsRes.status, 403, `${role}/${dev}: dsh-better-sidebar must pass consent gate by default`)
      }

      const bridgeBefore = await (await fetch(`${base}/_dsh/zen-remote/admin/plugin-bridge`)).json()
      const byPluginBefore = Object.fromEntries(bridgeBefore.value.plugins.map((p) => [p.plugin, p.consent]))
      assert.deepEqual(byPluginBefore, { 'dsh-better-sidebar': true, 't6-server-panel': false })

      consentState.map = { 'dsh-better-sidebar': false, 't6-server-panel': true }
      const hsFlipped = await (await fetch(`${base}/_dsh/zen-remote/relay/v1/handshake`, {
        method: 'POST',
        headers: {
          'x-zen-remote-secret': secret,
          'x-zen-remote-via': 'gateway',
          'x-zen-remote-role': 'desktop-client',
          'x-zen-remote-device': devices[0],
          'content-type': 'application/json',
        },
        body: '{}',
      })).json()
      assert.equal(hsFlipped.plugins['dsh-better-sidebar'].serverScopeConsent, false)
      assert.equal(hsFlipped.plugins['t6-server-panel'].serverScopeConsent, true)

      const bsRevoked = await fetch(`${base}/_dsh/zen-remote/relay/v1/plugin`, {
        method: 'POST',
        headers: {
          'x-zen-remote-secret': secret,
          'x-zen-remote-via': 'gateway',
          'x-zen-remote-role': 'desktop-client',
          'x-zen-remote-device': devices[0],
          'x-zr-plugin': 'dsh-better-sidebar',
          'x-zr-plugin-version': '0.25.0',
          'x-zr-plugin-digest': bsDigest,
          'x-zr-path': '/sidebar/info',
          'x-zr-query': 'sessionId=s1',
          'x-zr-method': 'GET',
        },
      })
      assert.equal(bsRevoked.status, 403)
      assert.equal((await bsRevoked.json()).error.code, 'consent-off')

      const otherAllowed = await fetch(`${base}/_dsh/zen-remote/relay/v1/plugin`, {
        method: 'POST',
        headers: {
          'x-zen-remote-secret': secret,
          'x-zen-remote-via': 'gateway',
          'x-zen-remote-role': 'desktop-client',
          'x-zen-remote-device': devices[0],
          'x-zr-plugin': 't6-server-panel',
          'x-zr-plugin-version': '1.0.0',
          'x-zr-plugin-digest': otherDigest,
          'x-zr-path': '/t6-panel/info',
          'x-zr-query': 'sessionId=s1',
          'x-zr-method': 'GET',
        },
      })
      assert.notEqual(otherAllowed.status, 403)

      const bridgeAfter = await (await fetch(`${base}/_dsh/zen-remote/admin/plugin-bridge`)).json()
      const byPluginAfter = Object.fromEntries(bridgeAfter.value.plugins.map((p) => [p.plugin, p.consent]))
      assert.deepEqual(byPluginAfter, { 'dsh-better-sidebar': false, 't6-server-panel': true })
    } finally {
      await close(server)
      for (const stop of disposers.splice(0)) {
        try { stop() } catch { /* ignore */ }
      }
      fs.rmSync(path.join(TEMP_HOME, 'zen-remote-state.json'), { force: true })
    }
  }

  await verifyRole('peer')
  await verifyRole('host')
})

test('T9: host routes track drifted gateway port via lan-gate-runtime.json, onGatewayPort, and exit cleanup', async (t) => {
  const index = await import(INDEX_URL)
  const runtimeFile = path.join(TEMP_HOME, 'lan-gate-runtime.json')
  const stateFile = path.join(TEMP_HOME, 'zen-remote-state.json')
  const startMockGateway = async () => {
    let port = 0
    const server = http.createServer((req, res) => {
      if (req.url === '/lan-gate/status') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ state: 'running', port, devices: [], pushSubscriptions: 0 }))
        return
      }
      res.writeHead(404)
      res.end()
    })
    await listen(server)
    port = server.address().port
    t.after(() => close(server))
    return port
  }
  const fallbackPort = await startMockGateway()
  const runtimePort = await startMockGateway()
  const callbackPort = await startMockGateway()

  fs.writeFileSync(runtimeFile, JSON.stringify({ pid: process.pid, port: runtimePort }))
  t.after(() => {
    fs.rmSync(runtimeFile, { force: true })
    fs.rmSync(stateFile, { force: true })
  })

  const pluginCalls = []
  const { ctx, routes } = ctxExecuting({
    plugin(module, config) { pluginCalls.push({ module, config }) },
    connection: { admit: () => ({ peer: {} }) },
  })
  index.apply(ctx, { role: 'host', port: fallbackPort })

  const gwCall = pluginCalls.find((c) => c.module?.name === 'dsh-zen-remote-gateway')
  assert.ok(gwCall, 'host role must register gateway sub-plugin')
  assert.equal(typeof gwCall.config.onGatewayPort, 'function', 'gateway config carries non-enumerable onGatewayPort')
  assert.equal(typeof gwCall.config.gatewayEvent, 'function', 'gateway config carries non-enumerable gatewayEvent')

  const routeServer = http.createServer((req, res) => {
    const pathname = new URL(req.url ?? '/', 'http://127.0.0.1').pathname
    const matched = routes
      .filter((r) => (r.kind === 'exact' ? pathname === r.path : pathname === r.path || pathname.startsWith(`${r.path}/`)))
      .sort((a, b) => b.path.length - a.path.length)[0]
    if (!matched) {
      res.writeHead(404)
      res.end()
      return
    }
    void matched.handler(req, res)
  })
  const base = await listen(routeServer)
  t.after(() => close(routeServer))

  const readStatus = async () => {
    const res = await fetch(`${base}/_dsh/zen-remote/admin/status`)
    assert.equal(res.status, 200)
    return res.json()
  }
  const readDebugReport = async () => {
    const res = await fetch(`${base}/_dsh/zen-remote/client/debug-report`)
    assert.equal(res.status, 200)
    return res.json()
  }

  const s1 = await readStatus()
  assert.equal(s1.gatewayReachable, true)
  assert.equal(s1.gateway?.port, runtimePort)
  const d1 = await readDebugReport()
  assert.equal(d1.gateway?.reachable, true)
  assert.equal(d1.gateway?.port, runtimePort)

  gwCall.config.onGatewayPort(callbackPort)
  const s2 = await readStatus()
  assert.equal(s2.gatewayReachable, true)
  assert.equal(s2.gateway?.port, callbackPort)
  const d2 = await readDebugReport()
  assert.equal(d2.gateway?.reachable, true)
  assert.equal(d2.gateway?.port, callbackPort)

  fs.rmSync(runtimeFile, { force: true })
  gwCall.config.gatewayEvent('exit', { code: 0 })
  const s3 = await readStatus()
  assert.equal(s3.gatewayReachable, true)
  assert.equal(s3.gateway?.port, fallbackPort)
  const d3 = await readDebugReport()
  assert.equal(d3.gateway?.reachable, true)
  assert.equal(d3.gateway?.port, fallbackPort)
})

test('D23-1: createAdmitFn routes all 6 route groups through connection.authentication sub-fiber, checks owner, maps 503, and falls back when absent/unloaded', async (t) => {
  const cleanup = createCleanupStack(t)
  const index = await import(INDEX_URL)
  const share = await import(SHARE_URL)
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-zen-remote-d23-1-'))
  cleanup.rmTempDir(workspace)

  // Build a Cordis-faithful strict context where accessing `connection.admit`
  // throws `cannot get property "<authServiceKey>" without inject`
  // unless the calling fiber (or ancestor) declared `authServiceKey`.
  function mountAllRoutes({ role, authServiceKey = 'connection.authentication' }) {
    const withAuthService = authServiceKey !== null
    const routes = []
    const authCleanup = []
    const disposedAuthFibers = new Set()
    let currentAdmission = { peer: { principal: { kind: 'owner' } } }
    let directCalls = 0
    let subFiberCalls = 0
    const services = {
      logger: { warn() {} },
      webServer: { register: (route) => { routes.push(route); return () => {} } },
      sessions: { get: (id) => (id === 's' ? { header: { cwd: workspace } } : undefined) },
      sessionQuery: {
        async readSession(id) {
          if (id === 's') return { session: { version: 3, id: 's', createdAt: 1757000000000, cwd: workspace, isSeeded: true }, events: [] }
          throw new Error('not found')
        },
      },
      connection: { __strict: true },
      ...(withAuthService ? { [authServiceKey]: {} } : {}),
    }

    const makeScope = (mergedDeps, fiberId) => {
      const target = {
        get: (name) => services[name],
        reflect: { get: (name) => services[name] },
        inject: (subDeps, subCb) => runInject(subDeps, subCb, mergedDeps),
        effect: (fn) => {
          const out = trackEffect(fn)
          if (typeof out === 'function' && withAuthService && mergedDeps.includes(authServiceKey)) {
            authCleanup.push(() => {
              disposedAuthFibers.add(fiberId)
              out()
            })
          }
          return out
        },
        logger: services.logger,
      }
      const scoped = new Proxy(target, {
        get(t, prop) {
          if (typeof prop === 'symbol' || prop in t) return Reflect.get(t, prop)
          if (mergedDeps.includes(prop)) {
            if (prop === 'connection') {
              return {
                admit: () => {
                  if (disposedAuthFibers.has(fiberId)) {
                    throw new Error(`admit called on disposed ${authServiceKey} fiber`)
                  }
                  if (withAuthService && !mergedDeps.includes(authServiceKey)) {
                    throw new Error(`cannot get property "${authServiceKey}" without inject`)
                  }
                  if (withAuthService && mergedDeps.includes(authServiceKey)) subFiberCalls += 1
                  else directCalls += 1
                  return currentAdmission
                },
              }
            }
            return services[prop]
          }
          throw new Error(`cannot get property "${String(prop)}" without inject`)
        },
      })
      return scoped
    }

    let nextFiberId = 0
    const runInject = (deps, cb, inheritedDeps = []) => {
      if (!deps.every((d) => services[d] !== undefined)) return
      const mergedDeps = [...inheritedDeps, ...deps]
      nextFiberId += 1
      cb(makeScope(mergedDeps, nextFiberId))
    }

    const ctx = {
      plugin() {},
      provide() { return () => {} },
      on() { return () => {} },
      effect: trackEffect,
      logger: services.logger,
      reflect: { get: (name) => services[name] },
      inject: (deps, cb) => runInject(deps, cb, []),
    }

    index.apply(ctx, { role })

    const server = http.createServer((req, res) => {
      const pathname = new URL(req.url ?? '/', 'http://127.0.0.1').pathname
      const matched = routes
        .filter((r) => (r.kind === 'exact' ? pathname === r.path : pathname === r.path || pathname.startsWith(`${r.path}/`)))
        .sort((a, b) => b.path.length - a.path.length)[0]
      if (!matched) {
        res.writeHead(404)
        res.end()
        return
      }
      void matched.handler(req, res)
    })

    return {
      routes,
      server,
      setAdmission(next) { currentAdmission = next },
      unloadAuth() { while (authCleanup.length > 0) authCleanup.pop()() },
      counts() { return { directCalls, subFiberCalls } },
    }
  }

  // 1. DSH >=0.2.2-rc.2 hosts with `connection.authentication` (0.2.2–0.3.x) or
  //    `connection:authentication` (>=0.4.0): all 6 route groups (5 on host role +
  //    full client route on client role) go through sub-fiber, accept owner, reject
  //    non-owner with 403, map 503 to service-unavailable, and fall back cleanly
  //    when the auth service unloads.
  const makeHostProbes = (base) => [
    { name: 'admin', method: 'GET', path: '/_dsh/zen-remote/admin/status', okStatus: 200 },
    { name: 'wizard', method: 'GET', path: '/_dsh/zen-remote/admin/wizard/status', okStatus: 200 },
    { name: 'client-host', method: 'GET', path: '/_dsh/zen-remote/client/remote-status', okStatus: 200 },
    { name: 'upload', method: 'POST', path: `${index.UPLOAD_ROUTE}?session=s&name=a.txt`, body: 'hi', headers: { origin: base }, okStatus: 201 },
    { name: 'share-export', method: 'GET', path: `${share.SHARE_EXPORT_ROUTE}?session=s`, okStatus: 200 },
  ]

  for (const authServiceKey of ['connection.authentication', 'connection:authentication']) {
    const host = mountAllRoutes({ role: 'host', authServiceKey })
    const hostBase = await listen(host.server)
    cleanup.add(() => close(host.server))
    const hostProbes = makeHostProbes(hostBase)

    for (const probe of hostProbes) {
      host.setAdmission({ peer: { principal: { kind: 'owner' } } })
      const ok = await fetch(`${hostBase}${probe.path}`, { method: probe.method, headers: probe.headers, body: probe.body })
      assert.equal(ok.status, probe.okStatus, `${authServiceKey}: ${probe.name} admits owner`)

      host.setAdmission({ peer: { principal: { kind: 'viewer' } } })
      const nonOwner = await fetch(`${hostBase}${probe.path}`, { method: probe.method, headers: probe.headers, body: probe.body })
      assert.equal(nonOwner.status, 403, `${authServiceKey}: ${probe.name} rejects non-owner principal with 403`)
      assert.equal((await nonOwner.json()).error.code, 'forbidden')

      host.setAdmission({ rejection: 503 })
      const unavailable = await fetch(`${hostBase}${probe.path}`, { method: probe.method, headers: probe.headers, body: probe.body })
      assert.equal(unavailable.status, 503, `${authServiceKey}: ${probe.name} maps 503 rejection`)
      assert.equal((await unavailable.json()).error.code, 'service-unavailable')
    }
    assert.equal(host.counts().subFiberCalls, hostProbes.length * 3, `${authServiceKey}: every host route call used authCtx sub-fiber`)
    assert.equal(host.counts().directCalls, 0, `${authServiceKey}: routeCtx.connection.admit was never called while auth service active`)

    // Simulate auth service unloading: subFiberAdmit resets so the disposed
    // authCtx fiber is never invoked, falling back to routeCtx.connection.admit.
    host.unloadAuth()
    host.setAdmission({ peer: { principal: { kind: 'owner' } } })
    const escapedKey = authServiceKey.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    await assert.rejects(async () => {
      await host.routes.find((r) => r.path === '/_dsh/zen-remote/admin').handler(
        { method: 'GET', url: '/_dsh/zen-remote/admin/status', headers: {} },
        { setHeader() {}, writeHead() {}, end() {} },
      )
    }, new RegExp(`cannot get property "${escapedKey}" without inject`))

    const client = mountAllRoutes({ role: 'client', authServiceKey })
    const clientBase = await listen(client.server)
    cleanup.add(() => close(client.server))

    client.setAdmission({ peer: { principal: { kind: 'owner' } } })
    assert.equal((await fetch(`${clientBase}/_dsh/zen-remote/client/remote-status`)).status, 200)
    client.setAdmission({ peer: { principal: { kind: 'peer' } } })
    assert.equal((await fetch(`${clientBase}/_dsh/zen-remote/client/remote-status`)).status, 403)
    client.setAdmission({ rejection: 503 })
    const c503 = await fetch(`${clientBase}/_dsh/zen-remote/client/remote-status`)
    assert.equal(c503.status, 503)
    assert.equal((await c503.json()).error.code, 'service-unavailable')
    assert.equal(client.counts().subFiberCalls, 3)
  }

  // 3. Legacy <=0.2.2-rc.1 host WITHOUT an auth sub-service: all routes mount
  //    and fall back to routeCtx.connection.admit; peers without `principal` are allowed.
  const legacy = mountAllRoutes({ role: 'host', authServiceKey: null })
  const legacyBase = await listen(legacy.server)
  cleanup.add(() => close(legacy.server))

  legacy.setAdmission({ peer: {} })
  const legacyProbes = makeHostProbes(legacyBase)
  for (const probe of legacyProbes) {
    const res = await fetch(`${legacyBase}${probe.path}`, { method: probe.method, headers: probe.headers, body: probe.body })
    assert.equal(res.status, probe.okStatus, `legacy host without connection.authentication serves ${probe.name}`)
  }
  assert.equal(legacy.counts().directCalls, legacyProbes.length)
  assert.equal(legacy.counts().subFiberCalls, 0)
})

test('D23-3: index relayCtx pluginLoopback resolves token via webserver/entry-url when authenticatedUrl is absent', async (t) => {
  const index = await import(INDEX_URL)
  const dshServer = http.createServer((req, res) => {
    const u = new URL(req.url ?? '/', 'http://127.0.0.1')
    if (u.pathname === '/' && u.searchParams.get('token') === 'entry-tok') {
      res.writeHead(303, { 'set-cookie': 'dsh-auth=ok; Path=/; HttpOnly', location: '/' })
      res.end()
      return
    }
    if (u.pathname === '/panel/ping' && req.headers.cookie === 'dsh-auth=ok') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ ok: true, from: 'loopback-entry-url' }))
      return
    }
    res.writeHead(401)
    res.end('unauthorized')
  })
  const cleanup = createCleanupStack(t)
  const dshBase = await listen(dshServer)
  cleanup.add(() => { dshServer.closeAllConnections(); return close(dshServer) })
  const dshPort = Number(new URL(dshBase).port)

  const webRoutes = []
  const disposers = []
  const pluginCalls = []
  const provides = []
  const services = {
    logger: { info() {}, warn() {} },
    webServer: {
      port: dshPort,
      protocol: 'http:',
      register(entry) { webRoutes.push(entry); return () => {} },
    },
    typertGateway: { invoke: async () => ({}), stream: async () => (async function* () {})() },
    connection: { admit: () => ({ peer: {} }) },
    sessions: { get: () => undefined },
    sessionQuery: {},
  }
  const listeners = []
  const ctx = {
    logger: services.logger,
    plugin(mod, cfg) { pluginCalls.push({ mod, cfg }) },
    provide(name, val) { provides.push({ name, val }); return () => {} },
    on(event, listener) { listeners.push({ event, listener }); return () => {} },
    effect(fn) {
      const stop = fn()
      if (typeof stop === 'function') disposers.push(stop)
      return stop
    },
    emit(thisArg, event, baseUrl, entries) {
      if (thisArg === services.webServer && event === 'webserver/entry-url') {
        entries.push({ label: 'dsh web', url: `${baseUrl}/?token=entry-tok`, open: true })
      }
    },
    reflect: { get: (name) => services[name] },
    inject(deps, cb) {
      if (deps.every((d) => services[d] !== undefined)) {
        cb(Object.assign(Object.create(ctx), services))
      }
    },
  }
  cleanup.add(() => { while (disposers.length > 0) disposers.pop()() })

  index.apply(ctx, { role: 'peer', autoShareNewSessions: true, pluginBridgeConsent: { 'entry-url-panel': true } })
  const onCreated = listeners.find((l) => l.event === 'agent/created')?.listener
  onCreated({ agent: { id: 's1', session: { id: 's1', header: { version: 4, id: 's1', createdAt: Date.now(), isSeeded: false } } }, source: 'startup' })
  const zrService = provides.find((p) => p.name === 'zenRemote')?.val
  disposers.push(zrService.bridge({
    plugin: 'entry-url-panel',
    version: '1.0.0',
    routes: [{ path: '/panel/ping', scope: 'server', methods: ['GET'] }],
  }))
  const relayEntry = webRoutes.find((r) => r.kind === 'prefix' && r.path === '/_dsh/zen-remote/relay')
  const secret = pluginCalls.find((c) => typeof c.cfg?.relaySecret === 'string' && c.cfg.relaySecret.length > 0).cfg.relaySecret

  const relaySrv = http.createServer((req, res) => { void relayEntry.handler(req, res) })
  const relayBase = await listen(relaySrv)
  cleanup.add(() => { relaySrv.closeAllConnections(); return close(relaySrv) })

  const hsRes = await fetch(`${relayBase}/_dsh/zen-remote/relay/v1/handshake`, {
    method: 'POST',
    headers: {
      'x-zen-remote-secret': secret,
      'x-zen-remote-via': 'gateway',
      'x-zen-remote-role': 'desktop-client',
      'x-zen-remote-device': 'peer:abcd1234',
      'content-type': 'application/json',
    },
    body: '{}',
  })
  assert.equal(hsRes.status, 200)
  const hsBody = await hsRes.json()

  const res = await fetch(`${relayBase}/_dsh/zen-remote/relay/v1/plugin`, {
    method: 'POST',
    headers: {
      'x-zen-remote-secret': secret,
      'x-zen-remote-via': 'gateway',
      'x-zen-remote-role': 'desktop-client',
      'x-zen-remote-device': 'peer:abcd1234',
      'x-zr-plugin': 'entry-url-panel',
      'x-zr-plugin-version': '1.0.0',
      'x-zr-plugin-digest': hsBody.plugins['entry-url-panel'].digest,
      'x-zr-method': 'GET',
      'x-zr-path': '/panel/ping',
      'x-zr-query': 'sessionId=s1',
    },
  })
  assert.equal(res.status, 200)
  assert.deepEqual(await res.json(), { ok: true, from: 'loopback-entry-url' })
})

test('0.4.0-alpha.2 host role: workspace/session-deleted unshares deleted sessions, clears manuallyUnshared, swallows errors, and stays absent on client role', async () => {
  const index = await import(INDEX_URL)
  const { ctx, listeners, warns } = makeCtx()
  const sharesFile = path.join(TEMP_HOME, 'zen-remote-state.json')
  try { fs.unlinkSync(sharesFile) } catch {}

  index.apply(ctx, { role: 'host', autoShareNewSessions: true })
  const onCreated = listeners.find((l) => l.event === 'agent/created')?.listener
  const onEvent = listeners.find((l) => l.event === 'session/event')?.listener
  const onDeleted = listeners.find((l) => l.event === 'workspace/session-deleted')?.listener
  assert.equal(typeof onDeleted, 'function', 'host role subscribes workspace/session-deleted')

  const stamp = Date.now()
  for (const id of ['del-s1', 'del-s2', 'keep-s3']) {
    onCreated({
      agent: { id, session: { header: { version: 4, id, createdAt: stamp, isSeeded: false } } },
      source: 'startup',
    })
  }
  let state = JSON.parse(fs.readFileSync(sharesFile, 'utf8'))
  assert.ok(state.sessions['del-s1'])
  assert.ok(state.sessions['del-s2'])
  assert.ok(state.sessions['keep-s3'])

  onDeleted({ sessionIds: ['del-s1', '', 42, 'del-s2', 'never-shared'] })
  state = JSON.parse(fs.readFileSync(sharesFile, 'utf8'))
  assert.equal(state.sessions['del-s1'], undefined)
  assert.equal(state.sessions['del-s2'], undefined)
  assert.ok(state.sessions['keep-s3'])

  onEvent(
    { id: 'del-s1', header: { version: 4, id: 'del-s1', createdAt: stamp, isSeeded: false } },
    { type: 'turn/start', data: { turn: 1 } },
  )
  state = JSON.parse(fs.readFileSync(sharesFile, 'utf8'))
  assert.ok(state.sessions['del-s1'], 'deleted session id was purged from manuallyUnshared')

  assert.doesNotThrow(() => onDeleted(undefined))
  assert.doesNotThrow(() => onDeleted({ sessionIds: 'not-an-array' }))
  const warnsBefore = warns.length
  assert.doesNotThrow(() => onDeleted({ get sessionIds() { throw new Error('boom') } }))
  assert.equal(warns.length, warnsBefore + 1)

  const client = makeCtx()
  index.apply(client.ctx, { role: 'client' })
  assert.equal(client.listeners.filter((l) => l.event === 'workspace/session-deleted').length, 0)
})
