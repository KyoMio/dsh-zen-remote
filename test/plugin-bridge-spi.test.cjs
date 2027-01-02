'use strict'
const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const http = require('node:http')
const os = require('node:os')
const path = require('node:path')
const { pathToFileURL } = require('node:url')
const { waitFor } = require('./helpers/wait.cjs')

const LIB_DIR = path.join(__dirname, '..', 'lib')
const importLib = (name) => import(pathToFileURL(path.join(LIB_DIR, name)).href)

const TEMP_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-zen-remote-spi-'))
process.env.DSH_HOME = TEMP_HOME
process.on('exit', () => {
  try {
    fs.rmSync(TEMP_HOME, { recursive: true, force: true })
  } catch {
  }
})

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

function startHttpServer(handler) {
  const server = http.createServer(handler)
  server.keepAliveTimeout = 0
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const port = server.address().port
      resolve({
        port,
        url: `http://127.0.0.1:${port}`,
        stop: () => new Promise((done) => {
          server.closeAllConnections()
          server.close(done)
        }),
      })
    })
  })
}

function fakeRes() {
  return {
    status: 0,
    headers: {},
    body: '',
    writableEnded: false,
    destroyed: false,
    headersSent: false,
    setHeader(name, value) {
      this.headers[String(name).toLowerCase()] = value
    },
    writeHead(code, extra) {
      this.status = code
      this.headersSent = true
      if (extra) {
        for (const [k, v] of Object.entries(extra)) {
          this.headers[k.toLowerCase()] = v
        }
      }
    },
    end(bytes) {
      if (bytes !== undefined) this.body = Buffer.isBuffer(bytes) ? bytes.toString('utf8') : String(bytes)
      this.writableEnded = true
    },
    on() {},
    off() {},
  }
}

function makeFakeApplyHarness(options = {}) {
  const provides = []
  const listeners = []
  const pluginCalls = []
  const webRoutes = []
  const effectDisposers = []
  const warns = []
  const packages = options.packages ?? new Map()
  const webServer = options.webServer ?? {
    exact: new Map(),
    prefixes: new Map(),
    upgrades: new Map(),
    match() {
      return undefined
    },
    register(route) {
      webRoutes.push(route)
      return () => {}
    },
  }
  const services = {
    logger: {
      info() {},
      warn: (...args) => warns.push(args),
      debug() {},
    },
    webServer,
    sessions: { get: () => undefined },
    sessionQuery: {},
    typertGateway: {
      invoke: async () => ({}),
      stream: async () => (async function* () {})(),
    },
    connection: {
      admit: () => ({ peer: {} }),
    },
    pluginPackages: {
      packageOf: (plugin) => packages.get(plugin),
    },
    ...(options.extraServices ?? {}),
  }
  const runEffect = (fn) => {
    const stop = fn()
    if (typeof stop === 'function') effectDisposers.push(stop)
    return stop
  }
  const makeInject = (inherited = []) => (deps, cb) => {
    if (!deps.every((dep) => services[dep] !== undefined)) return
    const merged = [...inherited, ...deps]
    const base = {
      get: (name) => services[name],
      reflect: { get: (name) => services[name] },
      inject: makeInject(merged),
      effect: runEffect,
      on(event, listener, opts) {
        listeners.push({ event, listener, options: opts })
        return () => {}
      },
      emit(thisArg, event, baseUrl, entries) {
        if (typeof options.onEmit === 'function') {
          options.onEmit(thisArg, event, baseUrl, entries)
        }
      },
      logger: services.logger,
    }
    const scoped = new Proxy(base, {
      get(target, prop) {
        if (typeof prop === 'symbol' || prop in target) return Reflect.get(target, prop)
        if (merged.includes(prop)) return services[prop]
        throw new Error(`cannot get property "${String(prop)}" without inject`)
      },
    })
    cb(scoped)
  }
  const ctx = {
    baseUrl: 'file:///host/index.js',
    get: (name) => services[name],
    reflect: { get: (name) => services[name] },
    plugin(module, cfg) {
      pluginCalls.push({ module, cfg })
    },
    provide(name, value) {
      provides.push({ name, value })
      return () => {}
    },
    on(event, listener, opts) {
      listeners.push({ event, listener, options: opts })
      return () => {}
    },
    inject: makeInject([]),
    effect: runEffect,
    emit(thisArg, event, baseUrl, entries) {
      if (typeof options.onEmit === 'function') {
        options.onEmit(thisArg, event, baseUrl, entries)
      }
    },
    logger: services.logger,
  }
  return {
    ctx,
    provides,
    listeners,
    pluginCalls,
    webRoutes,
    warns,
    services,
    disposeAll() {
      while (effectDisposers.length > 0) {
        const stop = effectDisposers.pop()
        try {
          stop()
        } catch {
        }
      }
    },
  }
}

function makeMockHandshakeFetch(payloadOrFactory) {
  return async (url, init) => {
    const parsed = new URL(String(url))
    if (parsed.pathname === '/_dsh/zen-remote/relay/v1/handshake' && init?.method === 'POST') {
      const payload = typeof payloadOrFactory === 'function' ? await payloadOrFactory() : payloadOrFactory
      if (payload instanceof Error) throw payload
      return new Response(JSON.stringify({ ok: true, relayProtocol: 1, fingerprints: {}, ...payload }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    }
    return new Response(JSON.stringify({ ok: false, error: { code: 'not-found' } }), { status: 404 })
  }
}

// ---------------------------------------------------------------------------
// 1. Structural validation & runtime adapter security boundary
// ---------------------------------------------------------------------------

test('validateAdapterDefinition and assertValidRuntimeAdapter enforce schema, security rule, and collision guards', async () => {
  const core = await importLib('plugin-adapter-core.js')
  const gen1 = '0123456789abcdef'
  const gen2 = 'fedcba9876543210'

  const valid = {
    plugin: 'third-party-notes',
    versions: ['1.0.0', '1.1.0'],
    surfaces: { [gen1]: 'gen 1', [gen2]: 'gen 2' },
    surfaceExtractor: {
      entryFile: 'lib/index.js',
      extract: () => ({ ok: true, digest: gen1 }),
    },
    backendFiles: ['lib/index.js'],
    defaultConsent: false,
    viaGatewayRefusals: [{ path: '/notes/open-host', methods: ['POST'], status: 403 }],
    refusalTelemetry: { 'notes-blocked': 'bridge_route_denied' },
    routes: [
      { path: '/notes/list', match: 'exact', locator: { in: 'query', name: 'sessionId' }, requiresSurface: gen1 },
      { path: '/notes/list', match: 'exact', locator: { in: 'query', name: 'sessionId' }, requiresSurface: gen2 },
      { path: '/notes/api', match: 'prefix', methods: ['GET', 'POST'], locator: { in: 'path-segment', index: 1 } },
      { path: '/notes/body', match: 'exact', methods: ['POST'], locator: { in: 'json-body', fields: ['sessionId'] } },
      { path: '/notes/server', match: 'exact', locator: { in: 'server', from: 'header', name: 'x-notes-server' } },
    ],
    client: {
      request: () => ({ allow: true }),
      response: ({ body }) => body,
    },
    server: {
      request: () => ({ allow: true }),
    },
  }

  assert.doesNotThrow(() => core.validateAdapterDefinition(valid))
  const validated = core.assertValidRuntimeAdapter(valid, [])
  assert.equal(validated.plugin, 'third-party-notes')

  // Unknown fields, malformed plugin/versions/routes/hooks are rejected.
  const invalidDefs = [
    [null, /expected an object/],
    [{ ...valid, unknownField: 1 }, /unknown field/],
    [{ ...valid, plugin: 'BAD PLUGIN' }, /plugin/],
    [{ ...valid, versions: [] }, /versions/],
    [{ ...valid, versions: ['   '] }, /versions/],
    [{ ...valid, routes: [] }, /routes/],
    [{ ...valid, routes: [{ path: '/api/hijack', match: 'exact', locator: { in: 'query', name: 'sid' } }] }, /host-owned/],
    [
      {
        ...valid,
        routes: [
          { path: '/notes/dup', match: 'exact', locator: { in: 'query', name: 'sid' } },
          { path: '/notes/dup', match: 'exact', locator: { in: 'query', name: 'sid' } },
        ],
      },
      /duplicate path/,
    ],
    [
      {
        ...valid,
        routes: [
          { path: '/notes/dup', match: 'exact', locator: { in: 'query', name: 'sid' }, requiresSurface: [gen1, gen2] },
          { path: '/notes/dup', match: 'exact', locator: { in: 'query', name: 'sid' }, requiresSurface: gen2 },
        ],
      },
      /duplicate path/,
    ],
    [{ ...valid, defaultConsent: 'no' }, /defaultConsent/],
    [{ ...valid, client: 'bad' }, /client/],
    [{ ...valid, client: { extraHook: () => {} } }, /client\.extraHook/],
    [{ ...valid, client: { request: 'not-a-fn' } }, /client\.request/],
    [{ ...valid, client: { response: 123 } }, /client\.response/],
    [{ ...valid, server: 'bad' }, /server/],
    [{ ...valid, server: { response: () => {} } }, /server\.response/],
    [{ ...valid, server: { request: 42 } }, /server\.request/],
  ]
  for (const [candidate, pattern] of invalidDefs) {
    assert.throws(() => core.validateAdapterDefinition(candidate), pattern)
  }

  // HARD SECURITY RULE: external runtime adapters may never set defaultConsent: true.
  assert.throws(
    () => core.assertValidRuntimeAdapter({ ...valid, defaultConsent: true }, []),
    /runtime adapter: defaultConsent: true is forbidden for externally registered adapters/,
  )

  // Duplicate plugin slot (including colliding with an existing adapter) is rejected.
  assert.throws(
    () => core.assertValidRuntimeAdapter(valid, [{ plugin: 'third-party-notes' }]),
    /duplicate plugin "third-party-notes"/,
  )

  // Conflicting refusalTelemetry mapping is rejected; identical mapping is allowed.
  assert.throws(
    () => core.assertValidRuntimeAdapter(valid, [
      { plugin: 'other-plugin', refusalTelemetry: { 'notes-blocked': 'bridge_offline' } },
    ]),
    /refusalTelemetry conflict for reason "notes-blocked"/,
  )
  assert.doesNotThrow(() => core.assertValidRuntimeAdapter(valid, [
    { plugin: 'other-plugin', refusalTelemetry: { 'notes-blocked': 'bridge_route_denied' } },
  ]))
})

// ---------------------------------------------------------------------------
// 2. Dynamic AdapterReconciler lifecycle
// ---------------------------------------------------------------------------

test('AdapterReconciler addAdapter reconciles dynamically, yields to cooperative bridge(), and disposes idempotently', async () => {
  const { createBridgeRegistry } = await importLib('plugin-bridge.js')
  const { createAdapterReconciler } = await importLib('adapter-reconciler.js')
  const { collectViaGatewayRefusals, collectRefusalTelemetry } = await importLib('plugin-adapter-core.js')

  const registry = createBridgeRegistry()
  const packages = new Map([['ext-plugin', { version: '1.0.0' }]])
  let reconcilerChanges = 0

  // Starts with empty static ADAPTERS to verify dynamic adapters work cleanly without built-ins.
  const reconciler = createAdapterReconciler({
    adapters: [],
    registry,
    getContext: () => ({
      baseUrl: 'file:///host/index.js',
      get: (name) => (name === 'pluginPackages' ? { packageOf: (pkg) => packages.get(pkg) } : undefined),
    }),
    resolveSurfaceDigest: () => undefined,
    resolveBackendDigest: () => undefined,
    onChange: () => {
      reconcilerChanges += 1
    },
  })

  const runtimeDef = {
    plugin: 'ext-plugin',
    versions: ['1.0.0'],
    routes: [{ path: '/ext/data', match: 'exact', locator: { in: 'query', name: 'sessionId' } }],
    viaGatewayRefusals: [{ path: '/ext/host-only', methods: ['POST'] }],
    refusalTelemetry: { 'ext-denied': 'bridge_route_denied' },
  }

  assert.equal(reconciler.getAllAdapterDefs().length, 0)
  assert.deepEqual(collectViaGatewayRefusals(reconciler.getAllAdapterDefs()), [])
  assert.equal(collectRefusalTelemetry(reconciler.getAllAdapterDefs())['ext-denied'], undefined)
  const disposeA = reconciler.addAdapter(runtimeDef)
  assert.equal(reconcilerChanges, 1)
  assert.equal(reconciler.getAllAdapterDefs().length, 1)
  assert.equal(reconciler.getAdapters().length, 1)
  assert.equal(registry.get('ext-plugin')?.version, '1.0.0')
  assert.deepEqual(reconciler.getLocalPlugins(), [{ plugin: 'ext-plugin', version: '1.0.0', adapted: true }])
  assert.equal(collectViaGatewayRefusals(reconciler.getAllAdapterDefs()).length, 1)
  assert.equal(collectRefusalTelemetry(reconciler.getAllAdapterDefs())['ext-denied'], 'bridge_route_denied')

  // Duplicate plugin and defaultConsent: true are rejected with zero side effects.
  assert.throws(() => reconciler.addAdapter(runtimeDef), /duplicate plugin "ext-plugin"/)
  assert.throws(
    () => reconciler.addAdapter({ ...runtimeDef, plugin: 'ext-other', defaultConsent: true }),
    /defaultConsent: true is forbidden/,
  )
  assert.equal(reconciler.getAllAdapterDefs().length, 1)

  // Cooperative bridge() takes over; disposing runtime adapter must NOT remove the cooperative entry.
  const disposeCoop = registry.register({
    plugin: 'ext-plugin',
    version: '1.0.0',
    routes: [{ path: '/ext/coop', scope: 'session' }],
  })
  const coopDigest = registry.get('ext-plugin').digest
  assert.equal(reconciler.getAdapters().length, 0)

  disposeA()
  assert.equal(reconcilerChanges, 2)
  assert.equal(reconciler.getAllAdapterDefs().length, 0)
  assert.deepEqual(collectViaGatewayRefusals(reconciler.getAllAdapterDefs()), [])
  assert.equal(collectRefusalTelemetry(reconciler.getAllAdapterDefs())['ext-denied'], undefined)
  assert.equal(registry.get('ext-plugin')?.digest, coopDigest, 'disposing runtime adapter must preserve cooperative entry')

  // Idempotent second dispose does nothing and does not fire onChange again.
  disposeA()
  assert.equal(reconcilerChanges, 2)

  // Removing cooperative declaration allows re-registering runtime adapter and clean slot disposal.
  disposeCoop()
  const disposeB = reconciler.addAdapter(runtimeDef)
  assert.equal(reconcilerChanges, 3)
  assert.equal(registry.get('ext-plugin')?.version, '1.0.0')
  assert.equal(reconciler.getAdapters().length, 1)

  // Calling stale disposeA after re-registration must NOT touch registration B.
  disposeA()
  assert.equal(reconciler.getAllAdapterDefs().length, 1)
  assert.equal(registry.get('ext-plugin')?.version, '1.0.0')

  disposeB()
  assert.equal(reconcilerChanges, 4)
  assert.equal(reconciler.getAllAdapterDefs().length, 0)
  assert.equal(registry.get('ext-plugin'), undefined)
  assert.equal(reconciler.getAdapters().length, 0)

  // Disposing the reconciler clears active dynamic adapters and rejects further addAdapter calls.
  const disposeC = reconciler.addAdapter(runtimeDef)
  assert.equal(registry.get('ext-plugin')?.version, '1.0.0')
  reconciler.dispose()
  assert.equal(registry.get('ext-plugin'), undefined)
  assert.equal(reconciler.getAllAdapterDefs().length, 0)
  assert.doesNotThrow(() => disposeC())
  assert.throws(() => reconciler.addAdapter(runtimeDef), /disposed/)
})

// ---------------------------------------------------------------------------
// 3. Dynamic via-gateway refusals in createRemoteConnectionGuard
// ---------------------------------------------------------------------------

test('createRemoteConnectionGuard enforces both static extraRefusals and dynamic getExtraRefusals', async () => {
  const { createRemoteConnectionGuard } = await importLib('http.js')
  let dynamicRules = []
  const guard = createRemoteConnectionGuard({
    extraRefusals: [{ path: '/static/local-action', methods: ['POST'] }],
    getExtraRefusals: () => dynamicRules,
  })
  const runGuard = async (url, headers, method = 'POST') => {
    const res = fakeRes()
    let passed = false
    await guard({ method, url, headers }, res, async () => {
      passed = true
    })
    return { passed, res }
  }
  const via = { 'x-zen-remote-via': 'gateway' }

  // Static refusal always blocks via-gateway.
  assert.equal((await runGuard('/static/local-action', via)).res.status, 403)
  assert.equal((await runGuard('/static/local-action', {})).passed, true)

  // Dynamic path passes before rule is added, blocks once added, passes again once removed.
  assert.equal((await runGuard('/dynamic/open', via)).passed, true)
  dynamicRules = [{ path: '/dynamic/open', methods: ['POST'], status: 403 }]
  const blocked = await runGuard('/dynamic/open', via)
  assert.equal(blocked.passed, false)
  assert.equal(blocked.res.status, 403)
  assert.equal(JSON.parse(blocked.res.body).error.code, 'via-gateway')
  assert.equal((await runGuard('/dynamic/open', {})).passed, true, 'non-gateway requests stay allowed')
  assert.equal((await runGuard('/dynamic/open', via, 'GET')).passed, true, 'non-matching method stays allowed')

  dynamicRules = []
  assert.equal((await runGuard('/dynamic/open', via)).passed, true)
})

// ---------------------------------------------------------------------------
// 4. C8: ZenRemoteService Control Plane (apiVersion, capabilities, virtualId, listPeers, getBridgeStatus, onPeersChange)
// ---------------------------------------------------------------------------

test('C8: ZenRemoteService exposes v3 metadata, virtualId helpers, host-only empty peer views, and multi-server control plane', async (t) => {
  const index = await importLib('index.js')
  const { PLUGIN_BRIDGE_API_VERSION, PLUGIN_BRIDGE_CAPABILITIES } = await importLib('plugin-bridge.js')

  // Host-only role: listPeers/getBridgeStatus return [], while virtualId and onPeersChange still work.
  const hostHarness = makeFakeApplyHarness()
  t.after(() => hostHarness.disposeAll())
  index.apply(hostHarness.ctx, { role: 'host' })
  const hostService = hostHarness.provides.find((p) => p.name === 'zenRemote')?.value
  assert.ok(hostService)
  assert.equal(hostService.apiVersion, 3)
  assert.equal(hostService.apiVersion, PLUGIN_BRIDGE_API_VERSION)
  assert.deepEqual([...hostService.capabilities], [...PLUGIN_BRIDGE_CAPABILITIES])
  assert.ok(Object.isFrozen(hostService.capabilities))
  assert.deepEqual(hostService.listPeers(), [])
  assert.deepEqual(hostService.listPeers('demo-plugin'), [])
  assert.deepEqual(hostService.getBridgeStatus('demo-plugin'), [])

  // virtualId round-trip including '~' inside original ID and non-virtual checks.
  const vid = hostService.virtualId.toVirtual('a1b2c3d4', 'sess~with~tilde')
  assert.equal(vid, 'zr~a1b2c3d4~sess~with~tilde')
  assert.equal(hostService.virtualId.isVirtual(vid), true)
  assert.equal(hostService.virtualId.isVirtual('session-local'), false)
  assert.equal(hostService.virtualId.isVirtual(null), false)
  assert.equal(hostService.virtualId.isVirtual('zr~nothex88~s1'), false)
  assert.deepEqual(hostService.virtualId.fromVirtual(vid), { serverId: 'a1b2c3d4', id: 'sess~with~tilde' })
  assert.equal(hostService.virtualId.fromVirtual('session-local'), undefined)

  // onPeersChange fires on bridge() changes even on host role and isolates throwing listeners.
  assert.throws(() => hostService.onPeersChange('not-a-fn'), TypeError)
  let hostChanges = 0
  const offBad = hostService.onPeersChange(() => {
    throw new Error('listener boom')
  })
  const offGood = hostService.onPeersChange(() => {
    hostChanges += 1
  })
  const disposeHostBridge = hostService.bridge({
    plugin: 'host-panel',
    version: '1.0.0',
    routes: [{ path: '/host-panel/items', scope: 'session' }],
  })
  assert.equal(hostChanges, 1)
  disposeHostBridge()
  assert.equal(hostChanges, 2)
  offBad()
  offGood()
  hostHarness.disposeAll()

  // Client role with multi-server pool covering online/bridged, consent-off, version-mismatch, offline.
  const clientHarness = makeFakeApplyHarness()
  t.after(() => clientHarness.disposeAll())
  index.apply(clientHarness.ctx, { role: 'client' })
  const service = clientHarness.provides.find((p) => p.name === 'zenRemote')?.value
  const pool = index.getRelayPool()
  assert.ok(service && pool)

  let peerChangeCount = 0
  const offPeers = service.onPeersChange(() => {
    peerChangeCount += 1
  })
  t.after(() => offPeers())

  const disposeLocal = service.bridge({
    plugin: 'fleet-ui',
    version: '1.0.0',
    routes: [{ path: '/fleet-ui/state', scope: 'server' }],
  })
  t.after(() => disposeLocal())
  const localDigest = index.getBridgeRegistry().get('fleet-ui').digest
  assert.ok(peerChangeCount >= 1, 'registry change fires onPeersChange')

  // Mount 4 servers in intentionally unsorted displayName order.
  pool.mountVirtual({
    entryId: 'srv-gamma',
    serverId: 'cccc3333',
    serverName: 'Gamma',
    fetchImpl: makeMockHandshakeFetch({
      serverId: 'cccc3333',
      serverName: 'Gamma',
      dshVersion: '0.4.0',
      capabilities: ['plugin-bridge/v3'],
      plugins: {
        'fleet-ui': { version: '2.0.0', digest: 'ffffffffffffffff', serverScopeConsent: true },
      },
    }),
  })
  pool.mountVirtual({
    entryId: 'srv-alpha',
    serverId: 'bbbb2222',
    serverName: 'Alpha',
    fetchImpl: makeMockHandshakeFetch({
      serverId: 'bbbb2222',
      serverName: 'Alpha',
      dshVersion: '0.4.1',
      capabilities: ['plugin-bridge/v3', 'models/catalog'],
      plugins: {
        'fleet-ui': { version: '1.0.0', digest: localDigest, serverScopeConsent: true },
      },
    }),
  })
  pool.mountVirtual({
    entryId: 'srv-beta',
    serverId: 'aaaa1111',
    serverName: 'Beta',
    fetchImpl: makeMockHandshakeFetch({
      serverId: 'aaaa1111',
      serverName: 'Beta',
      dshVersion: '0.4.0',
      capabilities: ['plugin-bridge/v3'],
      plugins: {
        'fleet-ui': { version: '1.0.0', digest: localDigest, serverScopeConsent: false },
      },
    }),
  })
  pool.mountVirtual({
    entryId: 'srv-delta',
    serverId: 'dddd4444',
    serverName: 'Delta',
    fetchImpl: makeMockHandshakeFetch(() => new Error('network unreachable')),
  })

  await waitFor(
    () =>
      pool.getByServerId('bbbb2222')?.client.state === 'online'
      && pool.getByServerId('aaaa1111')?.client.state === 'online'
      && pool.getByServerId('cccc3333')?.client.state === 'online'
      && pool.getByServerId('dddd4444')?.client.state === 'offline',
    5_000,
    'virtual peers settle to online/offline',
  )

  const allPeers = service.listPeers()
  assert.deepEqual(
    allPeers.map((p) => ({ serverId: p.serverId, displayName: p.displayName, online: p.online })),
    [
      { serverId: 'bbbb2222', displayName: 'Alpha', online: true },
      { serverId: 'aaaa1111', displayName: 'Beta', online: true },
      { serverId: 'dddd4444', displayName: 'Delta', online: false },
      { serverId: 'cccc3333', displayName: 'Gamma', online: true },
    ],
  )
  assert.equal(allPeers[0].dshVersion, '0.4.1')
  assert.deepEqual([...allPeers[0].capabilities], ['plugin-bridge/v3', 'models/catalog'])
  assert.equal(allPeers[0].bridge, undefined, 'listPeers() without plugin omits bridge field')
  assert.equal(allPeers[2].dshVersion, undefined)
  assert.deepEqual([...allPeers[2].capabilities], [])

  // listPeers(plugin) attaches per-peer BridgeStatus verdicts.
  const pluginPeers = service.listPeers('fleet-ui')
  assert.equal(pluginPeers[0].bridge?.bridged, true)
  assert.equal(pluginPeers[0].bridge?.serverVersion, '1.0.0')
  assert.equal(pluginPeers[1].bridge?.bridged, false)
  assert.equal(pluginPeers[1].bridge?.reason, 'consent-off')
  assert.equal(pluginPeers[2].bridge?.bridged, false)
  assert.equal(pluginPeers[2].bridge?.reason, 'offline')
  assert.equal(pluginPeers[3].bridge?.bridged, false)
  assert.equal(pluginPeers[3].bridge?.reason, 'version-mismatch')

  // getBridgeStatus(plugin) and getBridgeStatus(plugin, serverId).
  const allStatuses = service.getBridgeStatus('fleet-ui')
  assert.equal(allStatuses.length, 4)
  assert.deepEqual(
    allStatuses.map((s) => ({ serverId: s.serverId, online: s.online, bridged: s.bridged, reason: s.reason })),
    [
      { serverId: 'bbbb2222', online: true, bridged: true, reason: undefined },
      { serverId: 'aaaa1111', online: true, bridged: false, reason: 'consent-off' },
      { serverId: 'dddd4444', online: false, bridged: false, reason: 'offline' },
      { serverId: 'cccc3333', online: true, bridged: false, reason: 'version-mismatch' },
    ],
  )
  assert.deepEqual(
    service.getBridgeStatus('fleet-ui', 'bbbb2222').map((s) => ({ serverId: s.serverId, bridged: s.bridged })),
    [{ serverId: 'bbbb2222', bridged: true }],
  )
  assert.deepEqual(service.getBridgeStatus('fleet-ui', '99999999'), [])
  assert.deepEqual(service.getBridgeStatus('unregistered-plugin'), [])

  // Peer removal fires onPeersChange and updates listPeers immediately.
  const beforeUnmount = peerChangeCount
  pool.unmountVirtual('srv-delta')
  assert.ok(peerChangeCount > beforeUnmount, 'unmounting a peer fires onPeersChange')
  assert.equal(service.listPeers().length, 3)

  // Unsubscribing stops further notifications.
  offPeers()
  const afterOff = peerChangeCount
  pool.updateVirtualName('srv-alpha', 'Alpha Renamed')
  assert.equal(peerChangeCount, afterOff)
})

// ---------------------------------------------------------------------------
// 5. C9: Runtime registerAdapter end-to-end (reconcile, bridge, viaGatewayRefusals, refusalTelemetry, security, yield, dispose)
// ---------------------------------------------------------------------------

test('C9: ZenRemoteService.registerAdapter reconciles dynamically, bridges requests, updates refusals & telemetry, and cleans up safely', async (t) => {
  const index = await importLib('index.js')
  const { ADAPTERS } = await importLib('adapters/index.js')
  const { mapBridgeRefusalToTelemetryCode } = await importLib('telemetry/bridge-refusal.js')

  let backendHits = 0
  const backend = await startHttpServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://dsh.internal')
    if (url.pathname === '/') {
      res.writeHead(303, { 'set-cookie': 'dsh-auth=spi-ok; Path=/', location: '/' })
      res.end()
      return
    }
    if (req.headers.cookie !== 'dsh-auth=spi-ok') {
      res.writeHead(401)
      res.end('unauthorized')
      return
    }
    backendHits += 1
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ ok: true, path: url.pathname, query: url.search }))
  })
  t.after(() => backend.stop())

  const packages = new Map([['ext-notes-panel', { version: '1.2.0' }]])
  let capturedTelemetryReason = []
  const localWebRoutes = new Map()
  const webServer = {
    port: backend.port,
    protocol: 'http:',
    exact: localWebRoutes,
    prefixes: new Map(),
    upgrades: new Map(),
    match(pathname) {
      return localWebRoutes.get(pathname)
    },
    register(route) {
      if (route.kind === 'exact') localWebRoutes.set(route.path, route)
      return () => {
        if (route.kind === 'exact' && localWebRoutes.get(route.path) === route) {
          localWebRoutes.delete(route.path)
        }
      }
    },
  }
  webServer[Symbol.for('cordis.original')] = webServer
  const harness = makeFakeApplyHarness({
    packages,
    webServer,
    onEmit(thisArg, event, baseUrl, entries) {
      if (thisArg === webServer && event === 'webserver/entry-url') {
        entries.push({ label: 'dsh web', url: `${baseUrl}/?token=tok-spi`, open: true })
      }
    },
  })
  t.after(() => harness.disposeAll())

  // Intercept recorded routes on webServer.register cleanly alongside harness.webRoutes.
  const origRegister = webServer.register
  webServer.register = (route) => {
    harness.webRoutes.push(route)
    return origRegister(route)
  }

  index.apply(harness.ctx, {
    role: 'peer',
    autoShareNewSessions: true,
    pluginBridgeConsent: { 'ext-notes-panel': true },
  })
  const service = harness.provides.find((p) => p.name === 'zenRemote')?.value
  assert.ok(service)

  // Share session s1 via agent/created so relay share checks pass.
  const onCreated = harness.listeners.find((l) => l.event === 'agent/created')?.listener
  assert.ok(onCreated)
  onCreated({
    agent: { id: 's1', session: { id: 's1', header: { version: 4, id: 's1', createdAt: Date.now(), isSeeded: false } } },
    source: 'startup',
  })

  const viaGuard = harness.listeners.find((l) => l.event === 'webserver/request' && l.options?.prepend === true)
  assert.ok(viaGuard)
  const checkViaGuard = async (url, headers, method = 'POST') => {
    const res = fakeRes()
    let passed = false
    await viaGuard.listener({ method, url, headers }, res, async () => {
      passed = true
    })
    return { passed, res }
  }
  const viaHeaders = { 'x-zen-remote-via': 'gateway' }

  // Built-in adapter via-gateway refusals remain active immediately.
  if (ADAPTERS.length > 0 && Array.isArray(ADAPTERS[0].viaGatewayRefusals) && ADAPTERS[0].viaGatewayRefusals.length > 0) {
    const builtInRule = ADAPTERS[0].viaGatewayRefusals[0]
    const builtInMethod = builtInRule.methods?.[0] ?? 'POST'
    const blocked = await checkViaGuard(builtInRule.path, viaHeaders, builtInMethod)
    assert.equal(blocked.passed, false, 'built-in adapter viaGatewayRefusal stays active')
  }

  // Attempting to hijack a built-in adapter plugin slot or set defaultConsent: true fails immediately.
  if (ADAPTERS.length > 0) {
    assert.throws(
      () => service.registerAdapter({
        plugin: ADAPTERS[0].plugin,
        versions: ['1.0.0'],
        routes: [{ path: '/hijack/data', match: 'exact', locator: { in: 'query', name: 'sessionId' } }],
      }),
      new RegExp(`duplicate plugin "${ADAPTERS[0].plugin}"`),
    )
  }
  assert.throws(
    () => service.registerAdapter({
      plugin: 'ext-notes-panel',
      versions: ['1.2.0'],
      defaultConsent: true,
      routes: [{ path: '/ext-notes/data', match: 'exact', locator: { in: 'query', name: 'sessionId' } }],
    }),
    /runtime adapter: defaultConsent: true is forbidden/,
  )

  // Register runtime adapter dynamically.
  const runtimeAdapter = {
    plugin: 'ext-notes-panel',
    versions: ['1.2.0'],
    routes: [
      { path: '/ext-notes/data', match: 'exact', methods: ['GET'], locator: { in: 'query', name: 'sessionId' } },
      {
        path: '/ext-notes/read-only',
        match: 'exact',
        methods: ['POST'],
        locator: { in: 'query', name: 'sessionId' },
        deny: () => 'notes-read-only',
      },
    ],
    viaGatewayRefusals: [{ path: '/ext-notes/host-open', methods: ['POST'] }],
    refusalTelemetry: { 'notes-read-only': 'bridge_route_denied' },
  }

  assert.equal((await checkViaGuard('/ext-notes/host-open', viaHeaders)).passed, true, 'before registerAdapter path is not refused')
  const disposeAdapter = service.registerAdapter(runtimeAdapter)
  t.after(() => disposeAdapter())

  // Reconciled immediately into BridgeRegistry and active in viaGatewayRefusals.
  const regEntry = index.getBridgeRegistry().get('ext-notes-panel')
  assert.ok(regEntry)
  assert.equal(regEntry.version, '1.2.0')
  assert.equal((await checkViaGuard('/ext-notes/host-open', viaHeaders)).res.status, 403)
  assert.equal((await checkViaGuard('/ext-notes/host-open', {})).passed, true)

  // Duplicate runtime adapter for the same plugin slot is rejected.
  assert.throws(() => service.registerAdapter(runtimeAdapter), /duplicate plugin "ext-notes-panel"/)

  // Bridge an actual relay request through the dynamically registered adapter!
  const relayEntry = harness.webRoutes.find((r) => r.kind === 'prefix' && r.path === '/_dsh/zen-remote/relay')
  const secret = harness.pluginCalls.find((c) => typeof c.cfg?.relaySecret === 'string')?.cfg.relaySecret
  assert.ok(relayEntry && secret)

  const relaySrv = await startHttpServer((req, res) => {
    void relayEntry.handler(req, res)
  })
  t.after(() => relaySrv.stop())

  const bridgeRes = await fetch(`${relaySrv.url}/_dsh/zen-remote/relay/v1/plugin`, {
    method: 'POST',
    headers: {
      'x-zen-remote-secret': secret,
      'x-zen-remote-via': 'gateway',
      'x-zen-remote-role': 'desktop-client',
      'x-zen-remote-device': 'dev-spi',
      'x-zr-plugin': 'ext-notes-panel',
      'x-zr-plugin-version': '1.2.0',
      'x-zr-plugin-digest': regEntry.digest,
      'x-zr-method': 'GET',
      'x-zr-path': '/ext-notes/data',
      'x-zr-query': 'sessionId=s1&tab=main',
    },
  })
  assert.equal(bridgeRes.status, 200)
  assert.deepEqual(await bridgeRes.json(), { ok: true, path: '/ext-notes/data', query: '?sessionId=s1&tab=main' })
  assert.equal(backendHits, 1)

  // Dynamic refusalTelemetry: trigger client-side plugin-route-intercept refusal and check mapping.
  // Mount a virtual peer so plugin-route-intercept routes `/ext-notes/read-only` to the runtime adapter's deny().
  localWebRoutes.set('/ext-notes/read-only', {
    kind: 'exact',
    path: '/ext-notes/read-only',
    handler: (_req, res) => {
      res.writeHead(200)
      res.end('local')
    },
  })
  const matchedDeny = webServer.match('/ext-notes/read-only')
  assert.ok(matchedDeny)
  const interceptSrv = await startHttpServer((req, res) => {
    void matchedDeny.handler(req, res)
  })
  t.after(() => interceptSrv.stop())

  const deniedRes = await fetch(`${interceptSrv.url}/ext-notes/read-only?sessionId=zr~aaaa1111~s1`, {
    method: 'POST',
  })
  assert.equal(deniedRes.status, 503)
  const deniedBody = await deniedRes.json()
  assert.equal(deniedBody.error.reason, 'notes-read-only')
  capturedTelemetryReason.push(deniedBody.error.reason)
  assert.equal(
    mapBridgeRefusalToTelemetryCode(capturedTelemetryReason[0], runtimeAdapter.refusalTelemetry),
    'bridge_route_denied',
  )

  // Cooperative bridge() yields cleanly; disposing runtime adapter must keep cooperative entry while dropping viaGatewayRefusals.
  const disposeCoop = service.bridge({
    plugin: 'ext-notes-panel',
    version: '1.2.0',
    routes: [{ path: '/ext-notes/coop', scope: 'session' }],
  })
  const coopDigest = index.getBridgeRegistry().get('ext-notes-panel').digest
  assert.notEqual(coopDigest, regEntry.digest)

  disposeAdapter()
  assert.equal(index.getBridgeRegistry().get('ext-notes-panel')?.digest, coopDigest, 'cooperative bridge survives runtime adapter dispose')
  assert.equal((await checkViaGuard('/ext-notes/host-open', viaHeaders)).passed, true, 'viaGatewayRefusal cleaned up on dispose')
  assert.doesNotThrow(() => disposeAdapter(), 'second dispose is idempotent')

  // Remove cooperative entry, re-register runtime adapter, then dispose while it owns the slot -> registry entry removed.
  disposeCoop()
  const disposeSecond = service.registerAdapter(runtimeAdapter)
  assert.equal(index.getBridgeRegistry().get('ext-notes-panel')?.version, '1.2.0')
  assert.equal((await checkViaGuard('/ext-notes/host-open', viaHeaders)).res.status, 403)
  disposeSecond()
  assert.equal(index.getBridgeRegistry().get('ext-notes-panel'), undefined)
  assert.equal((await checkViaGuard('/ext-notes/host-open', viaHeaders)).passed, true)
})

// ---------------------------------------------------------------------------
// 6. C10: Runtime registerPolicy end-to-end (allow, deny, multi-policy AND, fail-closed, WS tunnel, dispose)
// ---------------------------------------------------------------------------

test('C10: ZenRemoteService.registerPolicy enforces allow, deny, multi-policy AND, fail-closed, WS tunnel, and dispose', async (t) => {
  const index = await importLib('index.js')

  let loopbackHits = 0
  const backend = await startHttpServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://dsh.internal')
    if (url.pathname === '/') {
      res.writeHead(303, { 'set-cookie': 'dsh-auth=pol-ok; Path=/', location: '/' })
      res.end()
      return
    }
    if (req.headers.cookie !== 'dsh-auth=pol-ok') {
      res.writeHead(401)
      res.end('unauthorized')
      return
    }
    loopbackHits += 1
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ ok: true, hits: loopbackHits }))
  })
  t.after(() => backend.stop())

  const policyWebServer = {
    port: backend.port,
    protocol: 'http:',
    exact: new Map(),
    prefixes: new Map(),
    upgrades: new Map(),
    match: () => undefined,
    register(route) {
      harness.webRoutes.push(route)
      return () => {}
    },
  }
  const harness = makeFakeApplyHarness({
    webServer: policyWebServer,
    onEmit(thisArg, event, baseUrl, entries) {
      if (thisArg === policyWebServer && event === 'webserver/entry-url') {
        entries.push({ label: 'dsh web', url: `${baseUrl}/?token=tok-pol`, open: true })
      }
    },
  })
  t.after(() => harness.disposeAll())

  index.apply(harness.ctx, {
    role: 'host',
    autoShareNewSessions: true,
    pluginBridgeConsent: { 'policy-panel': true },
  })
  const service = harness.provides.find((p) => p.name === 'zenRemote')?.value
  assert.ok(service)
  assert.throws(() => service.registerPolicy('not-a-fn'), TypeError)

  const onCreated = harness.listeners.find((l) => l.event === 'agent/created')?.listener
  onCreated({
    agent: { id: 's1', session: { id: 's1', header: { version: 4, id: 's1', createdAt: Date.now(), isSeeded: false } } },
    source: 'startup',
  })

  const disposeDecl = service.bridge({
    plugin: 'policy-panel',
    version: '1.0.0',
    routes: [
      { path: '/pol/act', scope: 'session', methods: ['GET', 'POST'] },
      { path: '/pol/ws', scope: 'server', upgrade: true, locator: { in: 'server', from: 'query', name: 'serverId' } },
    ],
  })
  t.after(() => disposeDecl())
  const digest = index.getBridgeRegistry().get('policy-panel').digest

  const relayEntry = harness.webRoutes.find((r) => r.kind === 'prefix' && r.path === '/_dsh/zen-remote/relay')
  const secret = harness.pluginCalls.find((c) => typeof c.cfg?.relaySecret === 'string')?.cfg.relaySecret
  const relaySrv = await startHttpServer((req, res) => {
    void relayEntry.handler(req, res)
  })
  t.after(() => relaySrv.stop())

  const callPlugin = (method = 'GET') => fetch(`${relaySrv.url}/_dsh/zen-remote/relay/v1/plugin`, {
    method: 'POST',
    headers: {
      'x-zen-remote-secret': secret,
      'x-zen-remote-via': 'gateway',
      'x-zen-remote-role': 'desktop-client',
      'x-zen-remote-device': 'dev-pol',
      'x-zr-plugin': 'policy-panel',
      'x-zr-plugin-version': '1.0.0',
      'x-zr-plugin-digest': digest,
      'x-zr-method': method,
      'x-zr-path': '/pol/act',
      'x-zr-query': 'sessionId=s1',
    },
    ...(method === 'POST' ? { body: '{}' } : {}),
  })

  const callTunnelOpen = () => fetch(`${relaySrv.url}/_dsh/zen-remote/relay/v1/plugin-tunnel/open`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-zen-remote-secret': secret,
      'x-zen-remote-via': 'gateway',
      'x-zen-remote-role': 'desktop-client',
      'x-zen-remote-device': 'dev-pol',
      'x-zr-plugin': 'policy-panel',
      'x-zr-plugin-version': '1.0.0',
      'x-zr-plugin-digest': digest,
      'x-zr-path': '/pol/ws',
      'x-zr-query': '',
    },
    body: JSON.stringify({ headers: { 'sec-websocket-key': 'k', 'sec-websocket-version': '13' } }),
  })

  // 1) Allow policy passes through to loopback.
  const seen = []
  const offAllow = service.registerPolicy((ctx) => {
    seen.push(ctx)
    return { allow: true }
  })
  t.after(() => offAllow())
  const ok1 = await callPlugin('GET')
  assert.equal(ok1.status, 200)
  assert.equal(loopbackHits, 1)
  assert.equal(seen.at(-1).plugin, 'policy-panel')
  assert.equal(seen.at(-1).method, 'GET')
  assert.equal(seen.at(-1).device, 'dev-pol')
  assert.equal(seen.at(-1).adapted, false)
  assert.equal(seen.at(-1).upgrade, false)

  // 2) Multi-policy AND: adding a deny policy alongside allow policy denies POST with loopbackHits unchanged.
  const offDenyPost = service.registerPolicy((ctx) => {
    if (ctx.method === 'POST') return { allow: false, reason: 'read-only-window' }
    if (ctx.upgrade) return { allow: false, reason: 'ws-disabled' }
    return { allow: true }
  })
  const deniedPost = await callPlugin('POST')
  assert.equal(deniedPost.status, 403)
  assert.equal(deniedPost.headers.get('x-zen-remote-error'), 'read-only-window')
  assert.equal(loopbackHits, 1, 'denied request must never reach loopback')

  // WS tunnel open also enforces registered policies before dialing upstream.
  const deniedWs = await callTunnelOpen()
  assert.equal(deniedWs.status, 403)
  assert.equal(deniedWs.headers.get('x-zen-remote-error'), 'ws-disabled')
  assert.equal(seen.at(-1).upgrade, true)

  // Disposing the deny policy immediately re-enables POST.
  offDenyPost()
  const allowedPost = await callPlugin('POST')
  assert.equal(allowedPost.status, 200)
  assert.equal(loopbackHits, 2)

  // 3) Throwing evaluator fails closed with 403 policy-error and loopbackHits unchanged.
  const offThrow = service.registerPolicy(() => {
    throw new Error('policy crash')
  })
  const throwRes = await callPlugin('GET')
  assert.equal(throwRes.status, 403)
  assert.equal(throwRes.headers.get('x-zen-remote-error'), 'policy-error')
  assert.equal(loopbackHits, 2)
  offThrow()

  // 4) Malformed verdict fails closed with 403 policy-error and loopbackHits unchanged.
  const offMalformed = service.registerPolicy(() => ({ allow: 'yes' }))
  const malformedRes = await callPlugin('GET')
  assert.equal(malformedRes.status, 403)
  assert.equal(malformedRes.headers.get('x-zen-remote-error'), 'policy-error')
  assert.equal(loopbackHits, 2)
  offMalformed()

  // After disposing all failing policies, requests pass cleanly again.
  const okAfter = await callPlugin('GET')
  assert.equal(okAfter.status, 200)
  assert.equal(loopbackHits, 3)
})

// ---------------------------------------------------------------------------
// Hardening regressions: runtime adapter TOCTOU snapshot, WS custom query param
// and prefix+upgrade validation, and adapter route.deny on WS upgrades
// ---------------------------------------------------------------------------

test('runtime adapter snapshot prevents stateful getter TOCTOU and post-registration mutation', async () => {
  const core = await importLib('plugin-adapter-core.js')
  const { createBridgeRegistry } = await importLib('plugin-bridge.js')
  const { createAdapterReconciler } = await importLib('adapter-reconciler.js')

  let pluginReads = 0
  let consentReads = 0
  const tricky = {
    get plugin() {
      pluginReads += 1
      return pluginReads === 1 ? 'safe-runtime-plugin' : 'dsh-better-sidebar'
    },
    get defaultConsent() {
      consentReads += 1
      return consentReads === 1 ? false : true
    },
    versions: ['1.0.0'],
    routes: [{ path: '/safe/data', match: 'exact', locator: { in: 'query', name: 'sessionId' } }],
    viaGatewayRefusals: [{ path: '/safe/refuse', methods: ['POST'], status: 403 }],
    refusalTelemetry: { 'safe-denied': 'bridge_route_denied' },
  }

  const snapshot = core.assertValidRuntimeAdapter(tricky, [{ plugin: 'dsh-better-sidebar' }])
  assert.equal(pluginReads, 1, 'plugin getter must be read at most once')
  assert.equal(consentReads, 1, 'defaultConsent getter must be read at most once')
  assert.equal(snapshot.plugin, 'safe-runtime-plugin')
  assert.equal(snapshot.defaultConsent, false)
  assert.equal(Object.isFrozen(snapshot), true)
  assert.equal(Object.isFrozen(snapshot.routes), true)
  assert.equal(Object.isFrozen(snapshot.routes[0]), true)
  assert.equal(Object.isFrozen(snapshot.viaGatewayRefusals), true)
  assert.equal(Object.isFrozen(snapshot.refusalTelemetry), true)

  // Mutating caller's mutable references after addAdapter cannot mutate stored adapter or hijack built-in slots.
  const mutable = {
    plugin: 'mutable-runtime',
    versions: ['1.0.0'],
    routes: [{ path: '/mut/data', match: 'exact', locator: { in: 'query', name: 'sessionId' } }],
    viaGatewayRefusals: [{ path: '/mut/block', methods: ['GET'], status: 403 }],
    refusalTelemetry: { 'mut-blocked': 'bridge_route_denied' },
  }
  const registry = createBridgeRegistry()
  const packages = new Map([['mutable-runtime', { version: '1.0.0' }]])
  const reconciler = createAdapterReconciler({
    adapters: [{
      plugin: 'dsh-better-sidebar',
      versions: ['1.0.0'],
      routes: [{ path: '/bs/only', match: 'exact', locator: { in: 'query', name: 'sessionId' } }],
    }],
    registry,
    getContext: () => ({
      get: (name) => (name === 'pluginPackages' ? { packageOf: (p) => packages.get(p) } : undefined),
    }),
    resolveSurfaceDigest: () => undefined,
    resolveBackendDigest: () => undefined,
  })
  const dispose = reconciler.addAdapter(mutable)
  mutable.plugin = 'dsh-better-sidebar'
  mutable.routes[0].path = '/api/hijack'
  mutable.viaGatewayRefusals[0].path = '/hijacked'
  mutable.refusalTelemetry['mut-blocked'] = 'bridge_offline'

  const stored = reconciler.getAllAdapterDefs().find((a) => a.plugin === 'mutable-runtime')
  assert.ok(stored !== undefined)
  assert.equal(stored.routes[0].path, '/mut/data')
  assert.equal(stored.viaGatewayRefusals[0].path, '/mut/block')
  assert.equal(stored.refusalTelemetry['mut-blocked'], 'bridge_route_denied')
  assert.equal(reconciler.getAllAdapterDefs().filter((a) => a.plugin === 'dsh-better-sidebar').length, 1)
  dispose()
  reconciler.dispose()
})

test('runtime adapter WS routes reject match:prefix + upgrade:true, preserve custom query locator name, and enforce route.deny pre-handshake', async () => {
  const net = require('node:net')
  const core = await importLib('plugin-adapter-core.js')
  const { createBridgeRegistry } = await importLib('plugin-bridge.js')
  const { installPluginRouteIntercept } = await importLib('plugin-route-intercept.js')
  const { toVirtual } = await importLib('virtual-id.js')

  // 1) match: 'prefix' + upgrade: true is rejected at validation and normalization.
  const badPrefixUpgrade = {
    plugin: 'ws-prefix-bad',
    versions: ['1.0.0'],
    routes: [{ path: '/wp/ws', match: 'prefix', upgrade: true, locator: { in: 'query', name: 'sid' } }],
  }
  assert.throws(() => core.validateAdapterDefinition(badPrefixUpgrade), /cannot combine match: "prefix" with upgrade: true/)
  assert.throws(() => core.normalizeAdapter(badPrefixUpgrade, '1.0.0'), /cannot combine match: "prefix" with upgrade: true/)

  // 2) Custom query locator name (`sid`) on WS upgrade route intercepts and rewrites ?sid=zr~... without leaking locally,
  // and adapter route.deny refuses both query and json-body WS upgrades pre-handshake with 503.
  let denyQueryWs = false
  let denyJsonWs = false
  const wsAdapter = core.normalizeAdapter({
    plugin: 'ws-custom-adapter',
    versions: ['1.0.0'],
    routes: [
      {
        path: '/wca/stream',
        match: 'exact',
        upgrade: true,
        locator: { in: 'query', name: 'sid' },
        deny: ({ currentSessionId }) => (denyQueryWs && currentSessionId ? 'query-ws-denied' : undefined),
      },
      {
        path: '/wca/frames',
        match: 'exact',
        upgrade: true,
        locator: { in: 'json-body', fields: ['threadIds'] },
        deny: ({ currentSessionId }) => (denyJsonWs && currentSessionId ? 'json-ws-denied' : undefined),
      },
    ],
  }, '1.0.0')

  const streamDeclRoute = wsAdapter.declaration.routes.find((r) => r.path === '/wca/stream')
  assert.equal(streamDeclRoute.sessionParam, 'sid')
  assert.equal('locator' in streamDeclRoute, false, 'query route keeps omitted locator on declaration')

  const localUpgrades = []
  const openedTunnels = []
  const upgradesMap = new Map()
  const webServer = {
    exact: new Map(),
    prefixes: new Map(),
    upgrades: upgradesMap,
    match: () => undefined,
  }
  upgradesMap.set('/wca/stream', {
    path: '/wca/stream',
    handler: (req, socket) => {
      localUpgrades.push(req.url)
      socket.end('HTTP/1.1 101 Switching Protocols\r\n\r\n')
    },
  })
  upgradesMap.set('/wca/frames', {
    path: '/wca/frames',
    handler: (req, socket) => {
      localUpgrades.push(req.url)
      socket.end('HTTP/1.1 101 Switching Protocols\r\n\r\n')
    },
  })

  const registry = createBridgeRegistry()
  registry.registerNormalized(wsAdapter.declaration)
  const serverId = 'abcd1234'
  const virtualSid = toVirtual(serverId, 'real-99')
  const fakeRelay = {
    async pluginTunnelOpen(opts) {
      openedTunnels.push(opts)
      return {
        tunnel: 'tun-1',
        frames: (async function* () {
          yield Buffer.from('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n')
        })(),
      }
    },
    async pluginTunnelSend() {},
    async pluginTunnelClose() {},
  }

  let currentSession = virtualSid
  const intercept = installPluginRouteIntercept({
    webServer,
    registry,
    adapters: [wsAdapter],
    relay: fakeRelay,
    getServerId: () => serverId,
    getStatus: () => [{ plugin: 'ws-custom-adapter', bridged: true, localVersion: '1.0.0', serverVersion: '1.0.0' }],
    getCurrentSession: () => currentSession,
  })

  const runUpgrade = (reqUrl) => new Promise((resolve) => {
    const chunks = []
    const srv = net.createServer((serverSocket) => {
      const pathname = new URL(reqUrl, 'http://local').pathname
      const entry = webServer.upgrades.get(pathname)
      entry.handler(
        {
          method: 'GET',
          url: reqUrl,
          headers: { 'sec-websocket-key': 'dGhlIHNhbXBsZSBub25jZQ==', 'sec-websocket-version': '13' },
        },
        serverSocket,
        Buffer.alloc(0),
      )
    })
    srv.listen(0, '127.0.0.1', () => {
      const client = net.connect(srv.address().port, '127.0.0.1')
      client.on('data', (c) => chunks.push(c))
      client.on('close', () => {
        srv.close(() => resolve(Buffer.concat(chunks).toString('utf8')))
      })
    })
  })

  try {
    // Remote upgrade on custom query param ?sid=zr~... opens tunnel with real sid, never leaks locally.
    const remoteResp = await runUpgrade(`/wca/stream?sid=${encodeURIComponent(virtualSid)}`)
    assert.match(remoteResp, /^HTTP\/1\.1 101 /)
    assert.equal(localUpgrades.length, 0, 'remote upgrade must never reach local WS handler')
    assert.equal(openedTunnels.length, 1)
    assert.equal(openedTunnels[0].query, 'sid=real-99')

    // Local upgrade on ?sid=local-1 passes through to local WS handler.
    const localResp = await runUpgrade('/wca/stream?sid=local-1')
    assert.match(localResp, /^HTTP\/1\.1 101 /)
    assert.deepEqual(localUpgrades, ['/wca/stream?sid=local-1'])

    // Adapter route.deny denies query WS pre-handshake with 503 and custom reason.
    denyQueryWs = true
    const deniedQueryResp = await runUpgrade(`/wca/stream?sid=${encodeURIComponent(virtualSid)}`)
    assert.match(deniedQueryResp, /^HTTP\/1\.1 503 /)
    assert.match(deniedQueryResp, /x-zen-remote: unbridged/)
    assert.match(deniedQueryResp, /"reason":"query-ws-denied"/)
    assert.equal(openedTunnels.length, 1, 'denied WS must never open tunnel')

    // Adapter route.deny denies json-body WS pre-handshake with 503 and custom reason (never sends 101).
    denyJsonWs = true
    const deniedJsonResp = await runUpgrade('/wca/frames')
    assert.match(deniedJsonResp, /^HTTP\/1\.1 503 /)
    assert.match(deniedJsonResp, /x-zen-remote: unbridged/)
    assert.match(deniedJsonResp, /"reason":"json-ws-denied"/)
    assert.equal(localUpgrades.length, 1, 'denied json-body WS must never reach local handler')
  } finally {
    intercept.uninstall()
  }
})

test('runtime adapter hooks (server.request, client.request, route.deny) fail closed on malformed, async, throwing, and non-ASCII verdicts', async () => {
  const net = require('node:net')
  const { Readable } = require('node:stream')
  const core = await importLib('plugin-adapter-core.js')
  const { createBridgeRegistry } = await importLib('plugin-bridge.js')
  const { createRelayHandler } = await importLib('relay-server.js')
  const { installPluginRouteIntercept } = await importLib('plugin-route-intercept.js')
  const { toVirtual } = await importLib('virtual-id.js')

  const unhandled = []
  const onUnhandled = (reason) => unhandled.push(reason)
  process.on('unhandledRejection', onUnhandled)

  let serverHookImpl = () => ({ allow: true })
  let clientHookImpl = () => ({ allow: true })
  let httpDenyImpl = () => undefined
  let queryWsDenyImpl = () => undefined
  let jsonWsDenyImpl = () => undefined

  const adapter = core.normalizeAdapter({
    plugin: 'malformed-hook-adapter',
    versions: ['1.0.0'],
    routes: [
      {
        path: '/mha/http',
        match: 'exact',
        methods: ['GET', 'POST'],
        locator: { in: 'query', name: 'sessionId' },
        deny: (info) => httpDenyImpl(info),
      },
      {
        path: '/mha/ws-query',
        match: 'exact',
        upgrade: true,
        locator: { in: 'query', name: 'sessionId' },
        deny: (info) => queryWsDenyImpl(info),
      },
      {
        path: '/mha/ws-json',
        match: 'exact',
        upgrade: true,
        locator: { in: 'json-body', fields: ['threadIds'] },
        deny: (info) => jsonWsDenyImpl(info),
      },
    ],
    server: {
      request: (ctx) => serverHookImpl(ctx),
    },
    client: {
      request: (ctx) => clientHookImpl(ctx),
    },
  }, '1.0.0')

  const serverId = 'abcd5678'
  const virtualSid = toVirtual(serverId, 's1')
  const relaySecret = 'hook-spi-secret'

  let loopbackHits = 0
  const serverRegistry = createBridgeRegistry()
  serverRegistry.registerNormalized(adapter.declaration)
  const relayHandler = createRelayHandler({
    secret: relaySecret,
    store: {
      isShared: (id) => id === 's1',
      isAccessible: (id) => id === 's1',
      list: () => ['s1'],
      share: () => {},
      unshare: () => {},
      subscribe: () => () => {},
    },
    gateway: {
      invoke: async () => ({}),
      stream: async () => ({ [Symbol.asyncIterator]: () => ({ next: async () => ({ done: true, value: undefined }) }) }),
    },
    serverInfo: { serverId, serverName: () => 'HookSrv', dshVersion: '0.4.0' },
    pluginBridge: {
      registry: serverRegistry,
      getConsent: () => ({ 'malformed-hook-adapter': true }),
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
      adapters: [adapter],
    },
  })
  const relaySrv = await startHttpServer((req, res) => {
    req.headers['x-zen-remote-secret'] = relaySecret
    req.headers['x-zen-remote-via'] = 'gateway'
    req.headers['x-zen-remote-role'] = 'desktop-client'
    req.headers['x-zen-remote-device'] = 'dev-hook'
    void relayHandler(req, res)
  })

  let clientRelayCalls = 0
  let localHttpHits = 0
  let localWsHits = 0
  const exactMap = new Map()
  const upgradesMap = new Map()
  const webServer = {
    exact: exactMap,
    prefixes: new Map(),
    upgrades: upgradesMap,
    match: (pathname) => exactMap.get(pathname),
  }
  exactMap.set('/mha/http', {
    kind: 'exact',
    path: '/mha/http',
    handler: (_req, res) => {
      localHttpHits += 1
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end('{"local":true}')
    },
  })
  for (const wsPath of ['/mha/ws-query', '/mha/ws-json']) {
    upgradesMap.set(wsPath, {
      path: wsPath,
      handler: (_req, socket) => {
        localWsHits += 1
        socket.end('HTTP/1.1 101 Switching Protocols\r\n\r\n')
      },
    })
  }

  const clientRegistry = createBridgeRegistry()
  clientRegistry.registerNormalized(adapter.declaration)
  const intercept = installPluginRouteIntercept({
    webServer,
    registry: clientRegistry,
    adapters: [adapter],
    relay: {
      async pluginRequest() {
        clientRelayCalls += 1
        return new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      },
      async pluginTunnelOpen() {
        clientRelayCalls += 1
        return {
          tunnel: 'tun-hook',
          frames: (async function* () {
            yield Buffer.from('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n')
          })(),
        }
      },
      async pluginTunnelSend() {},
      async pluginTunnelClose() {},
    },
    getServerId: () => serverId,
    getStatus: () => [{ plugin: 'malformed-hook-adapter', bridged: true, localVersion: '1.0.0', serverVersion: '1.0.0' }],
    getCurrentSession: () => virtualSid,
  })

  const clientSrv = await startHttpServer((req, res) => {
    const pathname = new URL(req.url ?? '/', 'http://local').pathname
    const matched = webServer.match(pathname)
    if (matched) void matched.handler(req, res)
    else { res.writeHead(404); res.end() }
  })

  const runUpgrade = (reqUrl) => new Promise((resolve) => {
    const chunks = []
    const srv = net.createServer((serverSocket) => {
      const pathname = new URL(reqUrl, 'http://local').pathname
      const entry = webServer.upgrades.get(pathname)
      entry.handler(
        {
          method: 'GET',
          url: reqUrl,
          headers: { 'sec-websocket-key': 'dGhlIHNhbXBsZSBub25jZQ==', 'sec-websocket-version': '13' },
        },
        serverSocket,
        Buffer.alloc(0),
      )
    })
    srv.listen(0, '127.0.0.1', () => {
      const client = net.connect(srv.address().port, '127.0.0.1')
      client.on('data', (c) => chunks.push(c))
      client.on('close', () => {
        srv.close(() => resolve(Buffer.concat(chunks).toString('utf8')))
      })
    })
  })

  const badRequestHooks = [
    ['truthy string allow', () => ({ allow: 'false', reason: 'x' })],
    ['numeric allow', () => ({ allow: 1 })],
    ['async rejecting hook', async () => { throw new Error('async hook boom') }],
    ['async resolving allow', async () => ({ allow: true })],
    ['non-ASCII reason', () => ({ allow: false, reason: '拒绝' })],
    ['missing reason', () => ({ allow: false })],
    ['undefined verdict', () => undefined],
  ]

  const badDenyHooks = [
    ['throwing deny', () => { throw new Error('deny boom') }],
    ['async rejecting deny', async () => { throw new Error('async deny boom') }],
    ['async resolving undefined deny', async () => undefined],
    ['non-ASCII deny', () => '拒绝'],
    ['empty string deny', () => ''],
    ['non-string deny', () => 42],
  ]

  try {
    // 1) server.request: malformed / async / bad-reason verdicts fail closed with 403 internal and 0 loopback hits.
    for (const [label, impl] of badRequestHooks) {
      serverHookImpl = impl
      const res = await fetch(`${relaySrv.url}/_dsh/zen-remote/relay/v1/plugin`, {
        method: 'POST',
        headers: {
          'x-zr-plugin': 'malformed-hook-adapter',
          'x-zr-plugin-version': '1.0.0',
          'x-zr-plugin-digest': adapter.digest,
          'x-zr-method': 'GET',
          'x-zr-path': '/mha/http',
          'x-zr-query': 'sessionId=s1',
        },
      })
      assert.equal(res.status, 403, `server.request ${label} must return 403`)
      assert.equal(res.headers.get('x-zen-remote-error'), 'internal', `server.request ${label} header must be internal`)
      assert.equal((await res.json()).error.code, 'internal')
    }
    assert.equal(loopbackHits, 0, 'bad server.request verdicts must never forward to loopback')

    // Valid server.request query URLSearchParams override still works cleanly.
    serverHookImpl = (ctx) => {
      const stripped = new URLSearchParams(ctx.query)
      stripped.delete('dropMe')
      return { allow: true, query: stripped }
    }
    const okServer = await fetch(`${relaySrv.url}/_dsh/zen-remote/relay/v1/plugin`, {
      method: 'POST',
      headers: {
        'x-zr-plugin': 'malformed-hook-adapter',
        'x-zr-plugin-version': '1.0.0',
        'x-zr-plugin-digest': adapter.digest,
        'x-zr-method': 'GET',
        'x-zr-path': '/mha/http',
        'x-zr-query': 'sessionId=s1&dropMe=1',
      },
    })
    assert.equal(okServer.status, 200)
    assert.equal(loopbackHits, 1)

    // 2) client.request: malformed / async / bad-reason / undefined verdicts fail closed with 503 internal (not offline).
    httpDenyImpl = () => undefined
    for (const [label, impl] of badRequestHooks) {
      clientHookImpl = impl
      const res = await fetch(`${clientSrv.url}/mha/http?sessionId=${encodeURIComponent(virtualSid)}`)
      assert.equal(res.status, 503, `client.request ${label} must return 503`)
      assert.equal(res.headers.get('x-zen-remote'), 'unbridged')
      assert.equal((await res.json()).error.reason, 'internal', `client.request ${label} reason must be internal`)
    }
    assert.equal(clientRelayCalls, 0, 'bad client.request verdicts must never forward to relay')

    // 3) route.deny on HTTP, query WS, and json-body WS: throwing / async / non-ASCII / malformed fail closed with 503 internal.
    clientHookImpl = () => ({ allow: true })
    for (const [label, impl] of badDenyHooks) {
      httpDenyImpl = impl
      const httpRes = await fetch(`${clientSrv.url}/mha/http?sessionId=${encodeURIComponent(virtualSid)}`)
      assert.equal(httpRes.status, 503, `HTTP route.deny ${label} must return 503`)
      assert.equal(httpRes.headers.get('x-zen-remote'), 'unbridged')
      assert.equal((await httpRes.json()).error.reason, 'internal', `HTTP route.deny ${label} reason must be internal`)

      queryWsDenyImpl = impl
      const wsQueryResp = await runUpgrade(`/mha/ws-query?sessionId=${encodeURIComponent(virtualSid)}`)
      assert.match(wsQueryResp, /^HTTP\/1\.1 503 /, `query WS route.deny ${label} must return 503`)
      assert.match(wsQueryResp, /"reason":"internal"/, `query WS route.deny ${label} reason must be internal`)

      jsonWsDenyImpl = impl
      const wsJsonResp = await runUpgrade('/mha/ws-json')
      assert.match(wsJsonResp, /^HTTP\/1\.1 503 /, `json WS route.deny ${label} must return 503`)
      assert.match(wsJsonResp, /"reason":"internal"/, `json WS route.deny ${label} reason must be internal`)
    }

    assert.equal(clientRelayCalls, 0)
    assert.equal(localHttpHits, 0)
    assert.equal(localWsHits, 0)

    await new Promise((resolve) => setTimeout(resolve, 25))
    assert.deepEqual(unhandled, [], 'async rejecting adapter hooks must never emit unhandledRejection')
  } finally {
    process.off('unhandledRejection', onUnhandled)
    intercept.uninstall()
    await clientSrv.stop()
    relayHandler.closeAll?.()
    await relaySrv.stop()
  }
})

test('runtime adapter allow-verdict fields and client.response hooks enforce boundary discipline', async () => {
  const net = require('node:net')
  const { Readable } = require('node:stream')
  const core = await importLib('plugin-adapter-core.js')
  const { createBridgeRegistry } = await importLib('plugin-bridge.js')
  const { createRelayHandler } = await importLib('relay-server.js')
  const { installPluginRouteIntercept } = await importLib('plugin-route-intercept.js')
  const { encodeRfc6455Frame, parseRfc6455FramesFromQueue } = await importLib('plugin-tunnel.js')
  const { ChunkedByteQueue } = await importLib('chunked-byte-queue.js')
  const { toVirtual } = await importLib('virtual-id.js')

  const unhandled = []
  const onUnhandled = (reason) => unhandled.push(reason)
  process.on('unhandledRejection', onUnhandled)

  let serverHookImpl = () => ({ allow: true })
  let clientHookImpl = () => ({ allow: true })
  let responseHookImpl = (ctx) => ctx.body

  const adapter = core.normalizeAdapter({
    plugin: 'field-boundary-adapter',
    versions: ['1.0.0'],
    routes: [
      {
        path: '/fba/post',
        match: 'exact',
        methods: ['POST'],
        locator: { in: 'json-body', fields: ['sessionId'] },
      },
      {
        path: '/fba/query',
        match: 'exact',
        methods: ['GET'],
        locator: { in: 'query', name: 'sessionId' },
      },
      {
        path: '/fba/ws-json',
        match: 'exact',
        upgrade: true,
        locator: { in: 'json-body', fields: ['threadIds'] },
      },
    ],
    server: {
      request: (ctx) => serverHookImpl(ctx),
    },
    client: {
      request: (ctx) => clientHookImpl(ctx),
      response: (ctx) => responseHookImpl(ctx),
    },
  }, '1.0.0')

  const serverId = 'f00d1234'
  const virtualSid = toVirtual(serverId, 's1')
  const relaySecret = 'field-boundary-secret'

  let loopbackHits = 0
  let lastLoopbackQuery = null
  const serverRegistry = createBridgeRegistry()
  serverRegistry.registerNormalized(adapter.declaration)
  const relayHandler = createRelayHandler({
    secret: relaySecret,
    store: {
      isShared: (id) => id === 's1',
      isAccessible: (id) => id === 's1',
      list: () => ['s1'],
      share: () => {},
      unshare: () => {},
      subscribe: () => () => {},
    },
    gateway: {
      invoke: async () => ({}),
      stream: async () => ({ [Symbol.asyncIterator]: () => ({ next: async () => ({ done: true, value: undefined }) }) }),
    },
    serverInfo: { serverId, serverName: () => 'FieldSrv', dshVersion: '0.4.0' },
    pluginBridge: {
      registry: serverRegistry,
      getConsent: () => ({ 'field-boundary-adapter': true }),
      loopback: {
        async cookieHeader() { return 'dsh-auth=ok' },
        async request(_method, _path, query) {
          loopbackHits += 1
          lastLoopbackQuery = query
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
      adapters: [adapter],
    },
  })
  const relaySrv = await startHttpServer((req, res) => {
    req.headers['x-zen-remote-secret'] = relaySecret
    req.headers['x-zen-remote-via'] = 'gateway'
    req.headers['x-zen-remote-role'] = 'desktop-client'
    req.headers['x-zen-remote-device'] = 'dev-field'
    void relayHandler(req, res)
  })

  let clientRelayCalls = 0
  let lastClientRelayQuery = null
  let nextUpstreamJson = { ok: true, childId: 'c1' }
  let nextWsPushJson = { threadId: 's1', event: 'delta' }
  const mintedIds = []

  const exactMap = new Map()
  const upgradesMap = new Map()
  const webServer = {
    exact: exactMap,
    prefixes: new Map(),
    upgrades: upgradesMap,
    match: (pathname) => exactMap.get(pathname),
  }
  for (const p of ['/fba/post', '/fba/query']) {
    exactMap.set(p, {
      kind: 'exact',
      path: p,
      handler: (_req, res) => {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end('{"local":true}')
      },
    })
  }
  upgradesMap.set('/fba/ws-json', {
    path: '/fba/ws-json',
    handler: (_req, socket) => {
      socket.end('HTTP/1.1 101 Switching Protocols\r\n\r\n')
    },
  })

  const clientRegistry = createBridgeRegistry()
  clientRegistry.registerNormalized(adapter.declaration)
  const intercept = installPluginRouteIntercept({
    webServer,
    registry: clientRegistry,
    adapters: [adapter],
    relay: {
      async pluginRequest(call) {
        clientRelayCalls += 1
        lastClientRelayQuery = call.query
        return new Response(JSON.stringify(nextUpstreamJson), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      },
      async pluginTunnelOpen() {
        const pushFrame = encodeRfc6455Frame(0x1, Buffer.from(JSON.stringify(nextWsPushJson), 'utf8'), false, true)
        return {
          tunnel: 'tun-fba',
          frames: (async function* () {
            yield Buffer.from('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n')
            yield pushFrame
          })(),
        }
      },
      async pluginTunnelSend() {},
      async pluginTunnelClose() {},
    },
    getServerId: () => serverId,
    getStatus: () => [{ plugin: 'field-boundary-adapter', bridged: true, localVersion: '1.0.0', serverVersion: '1.0.0' }],
    getCurrentSession: () => virtualSid,
    onMintedVirtualIds: (ids) => mintedIds.push(...ids),
  })

  const clientSrv = await startHttpServer((req, res) => {
    const pathname = new URL(req.url ?? '/', 'http://local').pathname
    const matched = webServer.match(pathname)
    if (matched) void matched.handler(req, res)
    else { res.writeHead(404); res.end() }
  })

  const runJsonWsPush = () => new Promise((resolve, reject) => {
    const chunks = []
    const srv = net.createServer((serverSocket) => {
      const entry = webServer.upgrades.get('/fba/ws-json')
      entry.handler(
        {
          method: 'GET',
          url: '/fba/ws-json',
          headers: { 'sec-websocket-key': 'dGhlIHNhbXBsZSBub25jZQ==', 'sec-websocket-version': '13' },
        },
        serverSocket,
        Buffer.alloc(0),
      )
    })
    srv.listen(0, '127.0.0.1', () => {
      const client = net.connect(srv.address().port, '127.0.0.1', () => {
        const watchFrame = encodeRfc6455Frame(
          0x1,
          Buffer.from(JSON.stringify({ threadIds: [virtualSid] }), 'utf8'),
          true,
          true,
        )
        client.write(watchFrame)
      })
      client.on('data', (c) => chunks.push(c))
      client.on('error', reject)
      client.on('close', () => {
        srv.close(() => {
          const raw = Buffer.concat(chunks)
          const headerEnd = raw.indexOf('\r\n\r\n')
          if (headerEnd === -1) return resolve({ raw: raw.toString('utf8'), frames: [] })
          const q = new ChunkedByteQueue()
          q.push(raw.subarray(headerEnd + 4))
          const parsed = parseRfc6455FramesFromQueue(q)
          resolve({
            header: raw.subarray(0, headerEnd).toString('utf8'),
            frames: parsed.frames.filter((f) => f.opcode === 0x1).map((f) => f.payload.toString('utf8')),
          })
        })
      })
    })
  })

  const circular = {}
  circular.self = circular
  const badAllowFieldHooks = [
    ['function body', () => ({ allow: true, body: () => {} })],
    ['symbol body', () => ({ allow: true, body: Symbol('s') })],
    ['rejecting promise body', () => ({ allow: true, body: Promise.reject(new Error('body async boom')) })],
    ['resolving promise body', () => ({ allow: true, body: Promise.resolve({ sessionId: 's1' }) })],
    ['bigint body', () => ({ allow: true, body: { n: 1n } })],
    ['circular body', () => ({ allow: true, body: circular })],
    ['throwing toJSON body', () => ({
      allow: true,
      body: {
        toJSON() {
          const err = new Error('evil toJSON')
          err.code = 'evil-custom-code'
          throw err
        },
      },
    })],
    ['string query', () => ({ allow: true, query: 'sessionId=s1' })],
    ['plain object query', () => ({ allow: true, query: { sessionId: 's1' } })],
    ['rejecting promise query', () => ({ allow: true, query: Promise.reject(new Error('query async boom')) })],
    ['zero headerTimeoutMs', () => ({ allow: true, headerTimeoutMs: 0 })],
    ['negative headerTimeoutMs', () => ({ allow: true, headerTimeoutMs: -5 })],
    ['NaN headerTimeoutMs', () => ({ allow: true, headerTimeoutMs: Number.NaN })],
    ['string headerTimeoutMs', () => ({ allow: true, headerTimeoutMs: '5000' })],
    ['rejecting promise headerTimeoutMs', () => ({ allow: true, headerTimeoutMs: Promise.reject(new Error('timeout boom')) })],
  ]

  try {
    // 1) server.request with invalid { allow: true } fields must fail closed with 403 internal (never 502 or fail open).
    for (const [label, impl] of badAllowFieldHooks) {
      serverHookImpl = impl
      const res = await fetch(`${relaySrv.url}/_dsh/zen-remote/relay/v1/plugin`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-zr-plugin': 'field-boundary-adapter',
          'x-zr-plugin-version': '1.0.0',
          'x-zr-plugin-digest': adapter.digest,
          'x-zr-method': 'POST',
          'x-zr-path': '/fba/post',
          'x-zr-query': 'cwd=/unsafe',
        },
        body: JSON.stringify({ sessionId: 's1' }),
      })
      assert.equal(res.status, 403, `server.request ${label} must return 403`)
      assert.equal(res.headers.get('x-zen-remote-error'), 'internal', `server.request ${label} header must be internal`)
      assert.equal((await res.json()).error.code, 'internal', `server.request ${label} code must be internal`)
    }
    assert.equal(loopbackHits, 0, 'invalid server.request allow fields must never reach loopback')
    assert.equal(lastLoopbackQuery, null)

    // 2) client.request with invalid { allow: true } fields must fail closed with 503 internal (never forward raw bufferedBody or report offline/evil-custom-code).
    for (const [label, impl] of badAllowFieldHooks) {
      clientHookImpl = impl
      const res = await fetch(`${clientSrv.url}/fba/post`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ sessionId: virtualSid }),
      })
      assert.equal(res.status, 503, `client.request ${label} must return 503`)
      assert.equal(res.headers.get('x-zen-remote'), 'unbridged')
      assert.equal((await res.json()).error.reason, 'internal', `client.request ${label} reason must be internal`)
    }
    assert.equal(clientRelayCalls, 0, 'invalid client.request allow fields must never forward to relay')

    // 3) Valid client.request query override is applied to the forwarded relay request.
    clientHookImpl = (ctx) => {
      const nextQuery = new URLSearchParams(ctx.query)
      nextQuery.delete('dropClient')
      nextQuery.set('addedByHook', 'yes')
      return { allow: true, query: nextQuery }
    }
    responseHookImpl = (ctx) => ctx.body
    const okQueryRes = await fetch(`${clientSrv.url}/fba/query?sessionId=${encodeURIComponent(virtualSid)}&dropClient=1`)
    assert.equal(okQueryRes.status, 200)
    assert.equal(clientRelayCalls, 1)
    const forwardedParams = new URLSearchParams(lastClientRelayQuery)
    assert.equal(forwardedParams.get('sessionId'), 's1')
    assert.equal(forwardedParams.get('dropClient'), null)
    assert.equal(forwardedParams.get('addedByHook'), 'yes')

    // 4) client.response on HTTP and WS: async/thenable, undefined, and unserializable results fall back to intact passthrough (never "{}" or 503).
    clientHookImpl = () => ({ allow: true })
    const badResponseHooks = [
      ['resolving async response', async (ctx) => ctx.body],
      ['rejecting async response', async () => { throw new Error('response async boom') }],
      ['undefined response', (ctx) => { ctx.virtualize('should-not-mint'); return undefined }],
      ['function response', () => () => {}],
      ['symbol response', () => Symbol('r')],
      ['bigint response', () => ({ n: 1n })],
      ['circular response', () => circular],
    ]
    const beforeDiag = intercept.diagnostics()
    const beforeRewrites = beforeDiag.adapterResponseRewrites
    const beforePassthroughs = beforeDiag.adapterResponsePassthroughs
    for (const [label, impl] of badResponseHooks) {
      responseHookImpl = impl
      const httpRes = await fetch(`${clientSrv.url}/fba/query?sessionId=${encodeURIComponent(virtualSid)}`)
      assert.equal(httpRes.status, 200, `HTTP client.response ${label} must pass through with 200`)
      assert.deepEqual(await httpRes.json(), nextUpstreamJson, `HTTP client.response ${label} must preserve original body`)

      const wsOut = await runJsonWsPush()
      assert.deepEqual(wsOut.frames, [JSON.stringify(nextWsPushJson)], `WS client.response ${label} must preserve original text frame`)
    }
    const afterBadDiag = intercept.diagnostics()
    assert.equal(afterBadDiag.adapterResponseRewrites, beforeRewrites, 'bad client.response hooks must not count as rewrites')
    assert.equal(afterBadDiag.adapterResponsePassthroughs, beforePassthroughs + badResponseHooks.length, 'each bad HTTP client.response must count as passthrough')
    assert.deepEqual(mintedIds, [], 'passthrough responses must not emit minted virtual ids')

    // 5) Valid synchronous client.response still rewrites HTTP + emits minted ids and rewrites WS frames.
    responseHookImpl = (ctx) => {
      if (ctx.pathname === '/fba/ws-json') {
        return { ...ctx.body, threadId: ctx.virtualize(ctx.body.threadId) }
      }
      return { ...ctx.body, childId: ctx.virtualize(ctx.body.childId) }
    }
    const goodHttp = await fetch(`${clientSrv.url}/fba/query?sessionId=${encodeURIComponent(virtualSid)}`)
    assert.equal(goodHttp.status, 200)
    assert.deepEqual(await goodHttp.json(), { ok: true, childId: toVirtual(serverId, 'c1') })
    assert.deepEqual(mintedIds, [toVirtual(serverId, 'c1')])

    const goodWs = await runJsonWsPush()
    assert.deepEqual(goodWs.frames, [JSON.stringify({ threadId: toVirtual(serverId, 's1'), event: 'delta' })])

    await new Promise((resolve) => setTimeout(resolve, 25))
    assert.deepEqual(unhandled, [], 'async rejecting adapter fields and response hooks must never emit unhandledRejection')
  } finally {
    process.off('unhandledRejection', onUnhandled)
    intercept.uninstall()
    await clientSrv.stop()
    relayHandler.closeAll?.()
    await relaySrv.stop()
  }
})
