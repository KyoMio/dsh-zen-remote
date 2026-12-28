import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { createRequire } from 'node:module'
import { createAdapterReconciler } from '../lib/adapter-reconciler.js'
import { createBridgeRegistry } from '../lib/plugin-bridge.js'
import { createRelayPool } from '../lib/relay-pool.js'
import { createClientHandler, CLIENT_RECONNECT_ROUTE, CLIENT_STATUS_ROUTE, CLIENT_REMOTE_STATUS_ROUTE } from '../lib/client-routes.js'
import { createAdminHandler, ADMIN_STATUS_ROUTE } from '../lib/admin-routes.js'
import { installPluginRouteIntercept } from '../lib/plugin-route-intercept.js'
import { createRelayHandler } from '../lib/relay-server.js'
import { createShareStore } from '../lib/share-store.js'

const require = createRequire(import.meta.url)
const { createCleanupStack } = require('./helpers/cleanup.cjs')

const TEST_PLUGIN = 'demo-panel-plugin'

function makeTestAdapter(versions = ['1.0.0', '1.1.0']) {
  return {
    plugin: TEST_PLUGIN,
    versions,
    routes: [
      {
        path: '/demo-panel/data',
        match: 'exact',
        methods: ['GET'],
        locator: { in: 'query', name: 'sessionId' },
      },
    ],
  }
}

function makeTempDir(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  return dir
}

function writePkgJson(dir, name, version) {
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name, version }), 'utf8')
}

function httpRequest(port, { method = 'GET', path: reqPath, headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? undefined : JSON.stringify(body)
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port,
        method,
        path: reqPath,
        headers: {
          ...headers,
          ...(payload !== undefined
            ? { 'content-type': 'application/json', 'content-length': String(Buffer.byteLength(payload)) }
            : {}),
        },
      },
      (res) => {
        const chunks = []
        res.on('data', (c) => chunks.push(c))
        res.on('end', () => resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString('utf8') }))
      },
    )
    req.on('error', reject)
    if (payload !== undefined) req.write(payload)
    req.end()
  })
}

async function waitFor(predicate, timeoutMs = 2000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (predicate()) return
    await new Promise((r) => setTimeout(r, 15))
  }
  assert.ok(predicate(), 'timed out waiting for condition')
}

test('hot update: packageOf version change swaps adapter atomically in BridgeRegistry and fires onChange', () => {
  const registry = createBridgeRegistry()
  let changeEvents = 0
  const seenVersionsOnChange = []
  registry.onChange(() => {
    changeEvents += 1
    seenVersionsOnChange.push(registry.get(TEST_PLUGIN)?.version)
  })

  let currentPkg = { version: '1.0.0' }
  let clockNow = 10_000
  const reconciler = createAdapterReconciler({
    adapters: [makeTestAdapter(['1.0.0', '1.1.0', '1.2.0'])],
    registry,
    getContext: () => ({
      baseUrl: 'file:///host/index.js',
      get: (name) => (name === 'pluginPackages' ? { packageOf: (pkg) => (pkg === TEST_PLUGIN ? currentPkg : undefined) } : undefined),
    }),
    resolveSurfaceDigest: () => undefined,
    resolveBackendDigest: () => undefined,
    now: () => clockNow,
    minIntervalMs: 2_000,
  })

  assert.equal(reconciler.reconcileNow(true), true)
  assert.equal(registry.get(TEST_PLUGIN)?.version, '1.0.0')
  assert.equal(reconciler.getAdapters().length, 1)
  assert.equal(reconciler.getAdapters()[0].declaration.version, '1.0.0')
  assert.deepEqual(reconciler.getLocalPlugins(), [{ plugin: TEST_PLUGIN, version: '1.0.0', adapted: true }])
  assert.equal(changeEvents, 1)

  currentPkg = { version: '1.1.0' }
  clockNow += 500
  assert.equal(reconciler.reconcileNow(false), false)
  assert.equal(registry.get(TEST_PLUGIN)?.version, '1.0.0')

  assert.equal(reconciler.reconcileNow(true), true)
  assert.equal(registry.get(TEST_PLUGIN)?.version, '1.1.0')
  assert.equal(reconciler.getAdapters().length, 1)
  assert.equal(reconciler.getAdapters()[0].declaration.version, '1.1.0')
  assert.deepEqual(reconciler.getLocalPlugins(), [{ plugin: TEST_PLUGIN, version: '1.1.0', adapted: true }])
  assert.equal(changeEvents, 2)
  assert.deepEqual(seenVersionsOnChange, ['1.0.0', '1.1.0'])

  assert.equal(reconciler.reconcileNow(true), false)
  assert.equal(changeEvents, 2)

  currentPkg = undefined
  assert.equal(reconciler.reconcileNow(true), true)
  assert.equal(registry.get(TEST_PLUGIN), undefined)
  assert.equal(reconciler.getAdapters().length, 0)
  assert.equal(changeEvents, 3)

  reconciler.dispose()
})

test('cooperative declaration yield: plugin own bridge() is never overwritten by adapter reconciliation', () => {
  const registry = createBridgeRegistry()
  const disposeCoop = registry.register({
    plugin: TEST_PLUGIN,
    version: '1.0.0',
    routes: [{ path: '/demo-panel/coop', scope: 'session' }],
  })
  const coopDigest = registry.get(TEST_PLUGIN).digest

  let currentPkg = { version: '1.0.0' }
  const reconciler = createAdapterReconciler({
    adapters: [makeTestAdapter(['1.0.0', '1.1.0', '1.2.0'])],
    registry,
    getContext: () => ({
      get: (name) => (name === 'pluginPackages' ? { packageOf: (pkg) => (pkg === TEST_PLUGIN ? currentPkg : undefined) } : undefined),
    }),
    resolveSurfaceDigest: () => undefined,
    resolveBackendDigest: () => undefined,
  })

  assert.equal(reconciler.reconcileNow(true), false)
  assert.equal(registry.get(TEST_PLUGIN)?.digest, coopDigest)
  assert.equal(reconciler.getAdapters().length, 0)
  assert.deepEqual(reconciler.getLocalPlugins(), [{ plugin: TEST_PLUGIN, version: '1.0.0', adapted: false }])

  currentPkg = { version: '1.1.0' }
  assert.equal(reconciler.reconcileNow(true), false)
  assert.equal(registry.get(TEST_PLUGIN)?.digest, coopDigest)
  assert.equal(registry.get(TEST_PLUGIN)?.version, '1.0.0')
  assert.equal(reconciler.getAdapters().length, 0)

  disposeCoop()
  assert.equal(reconciler.reconcileNow(true), true)
  assert.equal(registry.get(TEST_PLUGIN)?.version, '1.1.0')
  assert.equal(reconciler.getAdapters().length, 1)
  assert.deepEqual(reconciler.getLocalPlugins(), [{ plugin: TEST_PLUGIN, version: '1.1.0', adapted: true }])

  const disposeLateCoop = registry.register({
    plugin: TEST_PLUGIN,
    version: '1.2.0',
    routes: [{ path: '/demo-panel/coop-v2', scope: 'session' }],
  })
  const lateDigest = registry.get(TEST_PLUGIN).digest
  assert.equal(reconciler.getAdapters().length, 0)
  assert.equal(reconciler.reconcileNow(true), true)
  assert.equal(registry.get(TEST_PLUGIN)?.digest, lateDigest)
  assert.equal(reconciler.getAdapters().length, 0)

  disposeLateCoop()
  reconciler.dispose()
})

test('running-vs-installed skew: resolution, in-place package.json, and pnpm profile node_modules surface stagedVersion without mutating registry', (t) => {
  const root = makeTempDir(t, 'zr-reconciler-skew-')
  const profileDir = path.join(root, 'profile')
  const runningPnpmDir = path.join(profileDir, 'node_modules', '.pnpm', `${TEST_PLUGIN}@1.0.0`, 'node_modules', TEST_PLUGIN)
  const stagedProfileDir = path.join(profileDir, 'node_modules', TEST_PLUGIN)
  writePkgJson(runningPnpmDir, TEST_PLUGIN, '1.0.0')

  const registry = createBridgeRegistry()
  let resolutionOutput = undefined
  let currentPkg = { version: '1.0.0', dir: runningPnpmDir }

  const reconciler = createAdapterReconciler({
    adapters: [makeTestAdapter(['1.0.0', '1.1.0', '1.2.0'])],
    registry,
    getContext: () => ({
      get: (name) => {
        if (name === 'pluginPackages') {
          return {
            packageOf: (pkg) => (pkg === TEST_PLUGIN ? currentPkg : undefined),
            resolution: { computeLatestResolution: () => resolutionOutput },
          }
        }
        if (name === 'profileContext') return { dir: profileDir }
        return undefined
      },
    }),
    resolveSurfaceDigest: () => undefined,
    resolveBackendDigest: () => undefined,
  })

  reconciler.reconcileNow(true)
  const runningDigest = registry.get(TEST_PLUGIN)?.digest
  assert.equal(registry.get(TEST_PLUGIN)?.version, '1.0.0')
  assert.equal(reconciler.getStagedVersion(TEST_PLUGIN), undefined)
  assert.deepEqual(reconciler.getLocalPlugins(), [{ plugin: TEST_PLUGIN, version: '1.0.0', adapted: true }])

  resolutionOutput = { packages: new Map([[TEST_PLUGIN, { name: TEST_PLUGIN, version: '1.1.0' }]]) }
  assert.equal(reconciler.reconcileNow(true), true)
  assert.equal(registry.get(TEST_PLUGIN)?.version, '1.0.0', 'handshake declaration must stay on running version')
  assert.equal(registry.get(TEST_PLUGIN)?.digest, runningDigest)
  assert.equal(reconciler.getStagedVersion(TEST_PLUGIN), '1.1.0')
  assert.deepEqual(reconciler.getLocalPlugins(), [
    { plugin: TEST_PLUGIN, version: '1.0.0', adapted: true, stagedVersion: '1.1.0' },
  ])

  resolutionOutput = undefined
  writePkgJson(stagedProfileDir, TEST_PLUGIN, '1.2.0')
  assert.equal(reconciler.reconcileNow(true), true)
  assert.equal(registry.get(TEST_PLUGIN)?.version, '1.0.0')
  assert.equal(reconciler.getStagedVersion(TEST_PLUGIN), '1.2.0')
  assert.deepEqual(reconciler.getLocalPlugins(), [
    { plugin: TEST_PLUGIN, version: '1.0.0', adapted: true, stagedVersion: '1.2.0' },
  ])

  fs.rmSync(stagedProfileDir, { recursive: true, force: true })
  writePkgJson(runningPnpmDir, TEST_PLUGIN, '1.3.0')
  assert.equal(reconciler.reconcileNow(true), true)
  assert.equal(registry.get(TEST_PLUGIN)?.version, '1.0.0')
  assert.equal(reconciler.getStagedVersion(TEST_PLUGIN), '1.3.0')

  writePkgJson(runningPnpmDir, TEST_PLUGIN, '0.9.0')
  assert.equal(reconciler.reconcileNow(true), true)
  assert.equal(reconciler.getStagedVersion(TEST_PLUGIN), undefined)
  assert.deepEqual(reconciler.getLocalPlugins(), [{ plugin: TEST_PLUGIN, version: '1.0.0', adapted: true }])

  reconciler.dispose()
})

test('live adapter getters in plugin-route-intercept and relay-server pick up reconciled adapters immediately', async (t) => {
  const registry = createBridgeRegistry()
  let currentPkg = { version: '1.0.0' }
  const reconciler = createAdapterReconciler({
    adapters: [makeTestAdapter(['1.0.0', '1.1.0', '1.2.0'])],
    registry,
    getContext: () => ({
      get: (name) => (name === 'pluginPackages' ? { packageOf: (pkg) => (pkg === TEST_PLUGIN ? currentPkg : undefined) } : undefined),
    }),
    resolveSurfaceDigest: () => undefined,
    resolveBackendDigest: () => undefined,
  })
  t.after(() => reconciler.dispose())
  reconciler.reconcileNow(true)

  const forwardedCoords = []
  const fakeRelay = {
    state: 'online',
    handshakeInfo: {
      relayProtocol: 1,
      serverId: 'abcd1234',
      serverName: 'host',
      dshVersion: '0.4.0-rc.1',
      fingerprints: {},
      plugins: {},
    },
    async pluginRequest(coords) {
      forwardedCoords.push({ plugin: coords.plugin, version: coords.version, digest: coords.digest })
      return new Response('{"ok":true}', { status: 200, headers: { 'content-type': 'application/json' } })
    },
  }
  const webServer = {
    exact: new Map(),
    prefixes: new Map(),
    upgrades: new Map(),
    match: () => ({
      kind: 'exact',
      path: '/demo-panel/data',
      handler: (_req, res) => { res.writeHead(200); res.end('local') },
    }),
  }
  const intercept = installPluginRouteIntercept({
    webServer,
    registry,
    relay: fakeRelay,
    getServerId: () => 'abcd1234',
    getStatus: () => [{ plugin: TEST_PLUGIN, bridged: true, localVersion: registry.get(TEST_PLUGIN).version, serverVersion: registry.get(TEST_PLUGIN).version }],
    getAdapters: () => reconciler.getAdapters(),
  })
  t.after(() => intercept.uninstall())

  currentPkg = { version: '1.1.0' }
  assert.equal(reconciler.reconcileNow(true), true)
  const v2Decl = registry.get(TEST_PLUGIN)
  assert.equal(v2Decl.version, '1.1.0')

  const cleanup = createCleanupStack(t)
  const matched = webServer.match('/demo-panel/data')
  const server = http.createServer((req, res) => { void matched.handler(req, res) })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  cleanup.add(() => new Promise((r) => server.close(r)))

  const res = await httpRequest(server.address().port, {
    method: 'GET',
    path: '/demo-panel/data?sessionId=zr~abcd1234~s1',
  })
  assert.equal(res.status, 200)
  assert.equal(forwardedCoords.length, 1)
  assert.equal(forwardedCoords[0].version, '1.1.0')
  assert.equal(forwardedCoords[0].digest, v2Decl.digest)

  const storeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zr-reconciler-relay-'))
  cleanup.rmTempDir(storeDir)
  const store = createShareStore({ file: path.join(storeDir, 'shares.json'), idleHours: 48 })
  store.share('s1')
  let loopbackCalls = 0
  const relayHandler = createRelayHandler({
    secret: 'a'.repeat(64),
    store,
    gateway: { invoke: async () => ({}), stream: async () => (async function* () {})() },
    serverInfo: { serverId: 'abcd1234', serverName: () => 'host', dshVersion: '0.4.0-rc.1' },
    pluginBridge: {
      registry,
      getConsent: () => ({ [TEST_PLUGIN]: true }),
      getAdapters: () => reconciler.getAdapters(),
      loopback: {
        async cookieHeader() { return '' },
        async request() {
          loopbackCalls += 1
          const { Readable } = await import('node:stream')
          return { status: 200, contentType: 'application/json', stream: Readable.from(['{"ok":true}']) }
        },
      },
    },
  })
  const relayServer = http.createServer((req, res) => { void relayHandler(req, res) })
  await new Promise((r) => relayServer.listen(0, '127.0.0.1', r))
  cleanup.add(() => new Promise((r) => relayServer.close(r)))

  currentPkg = { version: '1.2.0' }
  assert.equal(reconciler.reconcileNow(true), true)
  const v3Decl = registry.get(TEST_PLUGIN)
  assert.equal(v3Decl.version, '1.2.0')

  const relayRes = await httpRequest(relayServer.address().port, {
    method: 'POST',
    path: '/_dsh/zen-remote/relay/v1/plugin',
    headers: {
      'x-zen-remote-via': 'gateway',
      'x-zen-remote-role': 'desktop-client',
      'x-zen-remote-secret': 'a'.repeat(64),
      'x-zen-remote-device': 'dev-1',
      'x-zr-method': 'GET',
      'x-zr-plugin': TEST_PLUGIN,
      'x-zr-plugin-version': '1.2.0',
      'x-zr-plugin-digest': v3Decl.digest,
      'x-zr-path': '/demo-panel/data',
      'x-zr-query': 'sessionId=s1',
    },
  })
  assert.equal(relayRes.status, 200)
  assert.equal(loopbackCalls, 1)
})

test('RelayPool.refreshHandshakes() triggers immediate POST /relay/v1/handshake on online clients', async (t) => {
  const cleanup = createCleanupStack(t)
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zr-pool-refresh-'))
  cleanup.rmTempDir(dir)
  const stateFile = path.join(dir, 'zen-remote-state.json')

  let serverPluginVersion = '1.0.0'
  const handshakeHits = []
  const fakeFetch = async (url, init) => {
    const parsedUrl = new URL(String(url))
    if (parsedUrl.pathname === '/_dsh/zen-remote/relay/v1/handshake' && init?.method === 'POST') {
      handshakeHits.push(Date.now())
      return new Response(
        JSON.stringify({
          ok: true,
          relayProtocol: 1,
          serverId: 'abcd1234',
          serverName: 'host-a',
          dshVersion: '0.4.0-rc.1',
          fingerprints: {},
          plugins: {
            [TEST_PLUGIN]: {
              version: serverPluginVersion,
              digest: serverPluginVersion === '1.0.0' ? '1111111111111111' : '2222222222222222',
              serverScopeConsent: true,
            },
          },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )
    }
    return new Response(JSON.stringify({ ok: false }), { status: 404 })
  }

  const pool = createRelayPool({
    stateFile,
    computeOwnFingerprints: () => ({}),
    fetchImpl: fakeFetch,
  })
  cleanup.add(() => pool.stop())

  const paired = await pool.pair({ serverUrl: 'http://127.0.0.1:19999', token: 'tok-1' })
  assert.equal(paired.ok, true)
  await waitFor(() => pool.entries()[0]?.client.state === 'online')
  assert.equal(handshakeHits.length, 1)
  assert.equal(pool.entries()[0].client.handshakeInfo?.plugins?.[TEST_PLUGIN]?.version, '1.0.0')

  serverPluginVersion = '1.1.0'
  pool.refreshHandshakes()
  await waitFor(() => pool.entries()[0]?.client.handshakeInfo?.plugins?.[TEST_PLUGIN]?.version === '1.1.0')
  assert.equal(handshakeHits.length, 2, 'refreshHandshakes triggered an immediate second handshake')
})

test('POST /client/reconnect with serverId targets offline entry, returns 404 for unknown, 409 for online', async (t) => {
  const reconnected = []
  const makeEntry = (entryId, serverId, state) => ({
    entryId,
    serverId,
    serverUrl: `http://10.0.0.${entryId === 'e1' ? 1 : 2}:3080`,
    serverName: entryId,
    displayName: entryId,
    createdAt: 1,
    client: {
      state,
      handshakeInfo: undefined,
      lastHandshakeDigest: undefined,
      nextRetryAt: null,
      lastError: undefined,
      compat: undefined,
      deviceNameSyncing: false,
      subscribe: () => () => {},
      queueDeviceName() {},
      connect: async () => { throw new Error('unused') },
      reconnect() {
        if (state !== 'offline') return false
        reconnected.push(serverId)
        return true
      },
      probeHealth: async () => false,
      networkRestored: () => false,
      credentialsChanged() {},
      refreshInfoNow() {},
      stop() {},
    },
  })

  const entries = [
    makeEntry('e1', 'aaaa1111', 'online'),
    makeEntry('e2', 'bbbb2222', 'offline'),
  ]
  const pool = {
    entries: () => entries,
    maxServers: () => 8,
    getByEntryId: (id) => entries.find((e) => e.entryId === id),
    getByServerId: (sid) => entries.find((e) => e.serverId === sid),
    pair: async () => ({ ok: false, code: 'invalid-url' }),
    unpair: () => false,
    unpairAll: () => 0,
    mountVirtual: () => entries[0],
    unmountVirtual: () => false,
    updateVirtualName: () => false,
    isVirtual: () => false,
    reconnect: async () => false,
    probeAndRestoreAll: async () => ({ reachable: false, reconnected: false }),
    queueDeviceNameAll() {},
    refreshHandshakes() {},
    stop() {},
  }

  const handler = createClientHandler({
    admit: () => ({ peer: {} }),
    getRowConfig: () => ({ role: 'client' }),
    pool,
    getLocalPlugins: () => [{ plugin: TEST_PLUGIN, version: '1.0.0', adapted: true, stagedVersion: '1.1.0' }],
  })
  const server = http.createServer((req, res) => { void handler(req, res) })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  t.after(() => new Promise((r) => server.close(r)))
  const port = server.address().port
  const headers = { origin: `http://127.0.0.1:${port}` }

  const okRes = await httpRequest(port, {
    method: 'POST',
    path: CLIENT_RECONNECT_ROUTE,
    headers,
    body: { serverId: 'bbbb2222' },
  })
  assert.equal(okRes.status, 200)
  assert.deepEqual(JSON.parse(okRes.body), { ok: true })
  assert.deepEqual(reconnected, ['bbbb2222'])

  const onlineRes = await httpRequest(port, {
    method: 'POST',
    path: CLIENT_RECONNECT_ROUTE,
    headers,
    body: { serverId: 'aaaa1111' },
  })
  assert.equal(onlineRes.status, 409)
  assert.equal(JSON.parse(onlineRes.body).error.code, 'not-offline')

  const missingRes = await httpRequest(port, {
    method: 'POST',
    path: CLIENT_RECONNECT_ROUTE,
    headers,
    body: { serverId: 'deadbeef' },
  })
  assert.equal(missingRes.status, 404)
  assert.equal(JSON.parse(missingRes.body).error.code, 'not-found')

  const statusRes = await httpRequest(port, { method: 'GET', path: CLIENT_STATUS_ROUTE })
  assert.equal(statusRes.status, 200)
  assert.deepEqual(JSON.parse(statusRes.body).localPlugins, [
    { plugin: TEST_PLUGIN, version: '1.0.0', adapted: true, stagedVersion: '1.1.0' },
  ])

  const remoteStatusRes = await httpRequest(port, { method: 'GET', path: CLIENT_REMOTE_STATUS_ROUTE })
  assert.equal(remoteStatusRes.status, 200)
  assert.deepEqual(JSON.parse(remoteStatusRes.body).localPlugins, [
    { plugin: TEST_PLUGIN, version: '1.0.0', stagedVersion: '1.1.0' },
  ])
})

test('GET admin/status forwards stagedVersion from pluginBridge.getStagedVersion when present', async (t) => {
  const registry = createBridgeRegistry()
  registry.registerNormalized({
    plugin: TEST_PLUGIN,
    version: '1.0.0',
    routes: [{ path: '/demo-panel/data', scope: 'server', sessionParam: 'sessionId', stream: false, methods: ['GET'], maxBody: undefined, upgrade: undefined }],
    digest: '0123456789abcdef',
  })
  const gwServer = http.createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ ok: true, devices: [], pending: [] }))
  })
  await new Promise((r) => gwServer.listen(0, '127.0.0.1', r))
  t.after(() => new Promise((r) => gwServer.close(r)))

  const handler = createAdminHandler({
    admit: () => ({ peer: {} }),
    gatewayPort: () => gwServer.address().port,
    getConfig: () => ({ values: { role: 'host', lang: 'en', ingressMode: 'direct', vapidSubject: '' }, sources: { role: 'default', lang: 'default', ingressMode: 'default', vapidSubject: 'default' } }),
    getRawConfig: () => ({ values: { role: 'host', lang: 'en', ingressMode: 'direct', vapidSubject: '' }, sources: { role: 'default', lang: 'default', ingressMode: 'default', vapidSubject: 'default' } }),
    pluginBridge: {
      registry,
      getConsent: () => ({}),
      adaptedPlugins: () => new Set([TEST_PLUGIN]),
      getStagedVersion: (plugin) => (plugin === TEST_PLUGIN ? '1.1.0' : undefined),
    },
  })
  const server = http.createServer((req, res) => { void handler(req, res) })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  t.after(() => new Promise((r) => server.close(r)))

  const res = await httpRequest(server.address().port, { method: 'GET', path: ADMIN_STATUS_ROUTE })
  assert.equal(res.status, 200)
  assert.deepEqual(JSON.parse(res.body).localPlugins, [
    { plugin: TEST_PLUGIN, version: '1.0.0', adapted: true, stagedVersion: '1.1.0' },
  ])
})
