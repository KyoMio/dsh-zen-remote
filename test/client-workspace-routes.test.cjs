'use strict'

const { test } = require('node:test')
const assert = require('node:assert/strict')
const http = require('node:http')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { pathToFileURL } = require('node:url')
const { createCleanupStack } = require('./helpers/cleanup.cjs')
const { fakeRelay, fakePool, makeEntry, sameOrigin } = require('./helpers/client-routes-harness.cjs')

const ROOT = path.join(__dirname, '..')
const loadRoutes = () => import(pathToFileURL(path.join(ROOT, 'lib', 'client-routes.js')).href)
const loadRelayClient = () => import(pathToFileURL(path.join(ROOT, 'lib', 'relay-client.js')).href)
const loadRelayServer = () => import(pathToFileURL(path.join(ROOT, 'lib', 'relay-server.js')).href)
const loadShareStore = () => import(pathToFileURL(path.join(ROOT, 'lib', 'share-store.js')).href)
const loadMerger = () => import(pathToFileURL(path.join(ROOT, 'lib', 'merge-streams.js')).href)
const loadIntercept = () => import(pathToFileURL(path.join(ROOT, 'lib', 'intercept.js')).href)
const loadHistoryCache = () => import(pathToFileURL(path.join(ROOT, 'lib', 'session-history-cache.js')).href)
const loadRemoteStatus = () => import(pathToFileURL(path.join(ROOT, 'src', 'client-data', 'remote-status.ts')).href)
const loadVirtualId = () => import(pathToFileURL(path.join(ROOT, 'lib', 'virtual-id.js')).href)

const SRV_A = 'abcd1234'
const SRV_B = 'deadbeef'
const SECRET = 'f0e1d2c3'.repeat(8)

const ACTIONS = [
  { path: 'fs/list', body: { path: '/tmp' } },
  { path: 'fs/mkdir', body: { path: '/tmp', name: 'sub' } },
  { path: 'workspaces/create', body: { path: '/tmp' } },
  { path: 'workspaces/check-resources', body: { workspaceId: `zr~${SRV_A}~ws1`, resources: [{ kind: 'dir', path: '/tmp' }] } },
  { path: 'workspaces/edit', body: { workspaceId: `zr~${SRV_A}~ws1`, title: 'Renamed' } },
  { path: 'workspaces/delete', body: { workspaceId: `zr~${SRV_A}~ws1` } },
]

function makeTempDir(cleanup, prefix = 'dsh-client-ws-') {
  const raw = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  cleanup.rmTempDir(raw)
  return fs.realpathSync(raw)
}

async function startServer(cleanup, handler) {
  const server = http.createServer((req, res) => {
    Promise.resolve(handler(req, res)).catch((err) => {
      if (!res.headersSent) {
        res.writeHead(500, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ ok: false, error: { code: 'internal', message: String(err) } }))
      } else {
        res.end()
      }
    })
  })
  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  cleanup.add(() => new Promise((resolve) => server.close(() => resolve())))
  const port = server.address().port
  return { server, port, url: `http://127.0.0.1:${port}` }
}

async function postJson(url, reqPath, body, headers = {}) {
  const res = await fetch(`${url}${reqPath}`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      ...headers,
    },
    body: JSON.stringify(body),
  })
  const text = await res.text()
  return { status: res.status, headers: res.headers, text, json: JSON.parse(text) }
}

function makeFakeWsClient(overrides = {}) {
  const calls = []
  const record = (method) => async (body, signal) => {
    calls.push({ method, body, signal })
    if (overrides[method] !== undefined) return await overrides[method](body, signal)
    return { status: 200, body: { ok: true } }
  }
  return {
    calls,
    client: fakeRelay({
      state: overrides.state ?? 'online',
      handshakeInfo: overrides.handshakeInfo ?? {
        relayProtocol: 1,
        serverId: overrides.serverId ?? SRV_A,
        serverName: overrides.serverName ?? 'Host A',
        dshVersion: '0.4.0-alpha.1',
        fingerprints: {},
        capabilities: ['models/catalog', 'directory-picker/browse', 'workspace/manage'],
        hostPlatform: 'darwin',
        hostHome: '/Users/dev',
      },
      fsList: record('fsList'),
      fsMkdir: record('fsMkdir'),
      workspaceCreate: record('workspaceCreate'),
      workspaceCheckResources: record('workspaceCheckResources'),
      workspaceEdit: record('workspaceEdit'),
      workspaceDelete: record('workspaceDelete'),
    }),
  }
}

function makeAsyncQueue() {
  const buffer = []
  const waiters = []
  let ended = false
  return {
    push(value) {
      if (ended) return
      const waiter = waiters.shift()
      if (waiter !== undefined) waiter({ done: false, value })
      else buffer.push(value)
    },
    end() {
      if (ended) return
      ended = true
      while (waiters.length > 0) waiters.shift()({ done: true, value: undefined })
    },
    iterable: {
      [Symbol.asyncIterator]() {
        return {
          next() {
            if (buffer.length > 0) return Promise.resolve({ done: false, value: buffer.shift() })
            if (ended) return Promise.resolve({ done: true, value: undefined })
            return new Promise((resolve) => waiters.push(resolve))
          },
          return() {
            ended = true
            while (waiters.length > 0) waiters.shift()({ done: true, value: undefined })
            return Promise.resolve({ done: true, value: undefined })
          },
        }
      },
    },
  }
}

async function waitFor(predicate, label, timeoutMs = 1500) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (predicate()) return
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  const text = typeof label === 'function' ? label() : label
  throw new Error(`timed out waiting for ${text}`)
}

test('I7 Guardrail ④: all 6 client workspace proxy routes reject x-zen-remote-via before sameOriginPost and pool lookup', async (t) => {
  const cleanup = createCleanupStack(t)
  const routes = await loadRoutes()
  let poolLookups = 0
  const pool = {
    ...fakePool([]),
    getByServerId() {
      poolLookups += 1
      throw new Error('pool lookup must not execute behind via-gateway')
    },
  }
  const { url } = await startServer(cleanup, routes.createClientHandler({
    admit: () => ({ peer: {} }),
    getRowConfig: () => ({ role: 'client' }),
    pool,
  }))
  for (const action of ACTIONS) {
    const res = await postJson(
      url,
      `${routes.CLIENT_SERVERS_PREFIX}${SRV_A}/${action.path}`,
      action.body,
      { 'x-zen-remote-via': 'gateway' },
    )
    assert.equal(res.status, 403, `${action.path} must return 403`)
    assert.equal(res.json.error.code, 'via-gateway', `${action.path} must reject via-gateway before sameOriginPost`)
  }
  assert.equal(poolLookups, 0)
})

test('U6: strips virtual prefix and epoch, re-virtualizes create/edit/delete responses using live epoch', async (t) => {
  const cleanup = createCleanupStack(t)
  const routes = await loadRoutes()
  const { toVirtual } = await loadVirtualId()
  const wsEpochs = new Map([[`${SRV_A}:ws-recreated`, 1]])
  const fake = makeFakeWsClient({
    workspaceCreate: async () => ({
      status: 200,
      body: { ok: true, created: true, workspace: { workspaceId: 'ws-recreated', title: 'New' }, sessionId: 'sess-1' },
    }),
    workspaceCheckResources: async (body) => ({
      status: 200,
      body: { ok: true, unavailable: [], echoedWorkspaceId: body.workspaceId },
    }),
    workspaceEdit: async (body) => ({
      status: 200,
      body: { ok: true, renamed: true, foldersUpdated: true, workspace: { workspaceId: body.workspaceId, title: body.title } },
    }),
    workspaceDelete: async () => ({
      status: 200,
      body: { ok: true, deleted: true, unsharedSessionIds: ['sess-1', 'sess-2'] },
    }),
  })
  const pool = fakePool([{ entryId: 'e1', serverId: SRV_A, serverName: 'Host A', serverUrl: 'http://10.0.0.1:3080', client: fake.client }])
  const { port, url } = await startServer(cleanup, routes.createClientHandler({
    admit: () => ({ peer: {} }),
    getRowConfig: () => ({ role: 'client' }),
    pool,
    virtualizeWorkspaceId: (sid, rawId) => {
      const epoch = wsEpochs.get(`${sid}:${rawId}`) ?? 0
      return toVirtual(sid, epoch > 0 ? `#${epoch}~${rawId}` : rawId)
    },
  }))

  const created = await postJson(url, `${routes.CLIENT_SERVERS_PREFIX}${SRV_A}/workspaces/create`, { path: '/tmp/proj', title: 'New' }, sameOrigin(port))
  assert.equal(created.status, 200)
  assert.equal(created.json.virtualWorkspaceId, `zr~${SRV_A}~#1~ws-recreated`)
  assert.equal(created.json.virtualSessionId, `zr~${SRV_A}~sess-1`)

  const checked = await postJson(url, `${routes.CLIENT_SERVERS_PREFIX}${SRV_A}/workspaces/check-resources`, {
    workspaceId: `zr~${SRV_A}~#2~ws1`,
    resources: [{ kind: 'dir', path: '/tmp/proj' }],
  }, sameOrigin(port))
  assert.equal(checked.status, 200)
  assert.equal(checked.json.echoedWorkspaceId, 'ws1')

  const edited = await postJson(url, `${routes.CLIENT_SERVERS_PREFIX}${SRV_A}/workspaces/edit`, {
    workspaceId: `zr~${SRV_A}~#1~ws-recreated`,
    title: 'Updated',
  }, sameOrigin(port))
  assert.equal(edited.status, 200)
  assert.equal(edited.json.virtualWorkspaceId, `zr~${SRV_A}~#1~ws-recreated`)

  const deleted = await postJson(url, `${routes.CLIENT_SERVERS_PREFIX}${SRV_A}/workspaces/delete`, {
    workspaceId: `zr~${SRV_A}~ws1`,
  }, sameOrigin(port))
  assert.equal(deleted.status, 200)
  assert.equal(deleted.json.virtualWorkspaceId, `zr~${SRV_A}~ws1`)
  assert.deepEqual(deleted.json.unsharedVirtualSessionIds, [`zr~${SRV_A}~sess-1`, `zr~${SRV_A}~sess-2`])

  assert.deepEqual(
    fake.calls.map((c) => [c.method, c.body.workspaceId]),
    [
      ['workspaceCreate', undefined],
      ['workspaceCheckResources', 'ws1'],
      ['workspaceEdit', 'ws-recreated'],
      ['workspaceDelete', 'ws1'],
    ],
  )
})

test('U9: capability gating returns 403 remote-unsupported with 0 wire calls for legacy, 0.3.x, and disabled hosts', async (t) => {
  const cleanup = createCleanupStack(t)
  const routes = await loadRoutes()
  const legacy = makeFakeWsClient({
    serverId: SRV_A,
    handshakeInfo: { relayProtocol: 1, serverId: SRV_A, serverName: 'Legacy', dshVersion: '0.2.9', fingerprints: {} },
  })
  const dsh03 = makeFakeWsClient({
    serverId: SRV_B,
    handshakeInfo: {
      relayProtocol: 1,
      serverId: SRV_B,
      serverName: 'DSH 0.3',
      dshVersion: '0.3.0',
      fingerprints: {},
      capabilities: ['models/catalog', 'directory-picker/browse'],
    },
  })
  const disabledId = '11223344'
  const disabled = makeFakeWsClient({
    serverId: disabledId,
    handshakeInfo: {
      relayProtocol: 1,
      serverId: disabledId,
      serverName: 'Disabled',
      dshVersion: '0.4.0-alpha.1',
      fingerprints: {},
      capabilities: ['models/catalog'],
    },
  })
  const pool = fakePool([
    { entryId: 'e1', serverId: SRV_A, serverName: 'Legacy', serverUrl: 'http://10.0.0.1:3080', client: legacy.client },
    { entryId: 'e2', serverId: SRV_B, serverName: 'DSH 0.3', serverUrl: 'http://10.0.0.2:3080', client: dsh03.client },
    { entryId: 'e3', serverId: disabledId, serverName: 'Disabled', serverUrl: 'http://10.0.0.3:3080', client: disabled.client },
  ])
  const { port, url } = await startServer(cleanup, routes.createClientHandler({
    admit: () => ({ peer: {} }),
    getRowConfig: () => ({ role: 'client' }),
    pool,
  }))

  for (const action of ACTIONS) {
    const res = await postJson(url, `${routes.CLIENT_SERVERS_PREFIX}${SRV_A}/${action.path}`, action.body, sameOrigin(port))
    assert.equal(res.status, 403)
    assert.equal(res.json.error.code, 'remote-unsupported')
  }
  assert.equal(legacy.calls.length, 0)

  const fsOk = await postJson(url, `${routes.CLIENT_SERVERS_PREFIX}${SRV_B}/fs/list`, { path: '/tmp' }, sameOrigin(port))
  assert.equal(fsOk.status, 200)
  for (const action of ACTIONS.filter((a) => a.path.startsWith('workspaces/'))) {
    const body = action.body.workspaceId ? { ...action.body, workspaceId: `zr~${SRV_B}~ws1` } : action.body
    const res = await postJson(url, `${routes.CLIENT_SERVERS_PREFIX}${SRV_B}/${action.path}`, body, sameOrigin(port))
    assert.equal(res.status, 403)
    assert.equal(res.json.error.code, 'remote-unsupported')
  }
  assert.equal(dsh03.calls.length, 1)

  for (const action of ACTIONS) {
    const body = action.body.workspaceId ? { ...action.body, workspaceId: `zr~${disabledId}~ws1` } : action.body
    const res = await postJson(url, `${routes.CLIENT_SERVERS_PREFIX}${disabledId}/${action.path}`, body, sameOrigin(port))
    assert.equal(res.status, 403)
    assert.equal(res.json.error.code, 'remote-unsupported')
  }
  assert.equal(disabled.calls.length, 0)
})

test('U10 & A1: offline returns 409 remote-offline, unknown returns 404, cross-host/raw/malformed workspaceId returns 400 remote-mismatch with 0 wire calls', async (t) => {
  const cleanup = createCleanupStack(t)
  const routes = await loadRoutes()
  const online = makeFakeWsClient({ serverId: SRV_A })
  const offline = makeFakeWsClient({ serverId: SRV_B, state: 'offline' })
  const pool = fakePool([
    { entryId: 'e1', serverId: SRV_A, serverName: 'A', serverUrl: 'http://10.0.0.1:3080', client: online.client },
    { entryId: 'e2', serverId: SRV_B, serverName: 'B', serverUrl: 'http://10.0.0.2:3080', client: offline.client },
  ])
  const { port, url } = await startServer(cleanup, routes.createClientHandler({
    admit: () => ({ peer: {} }),
    getRowConfig: () => ({ role: 'client' }),
    pool,
  }))

  const missing = await postJson(url, `${routes.CLIENT_SERVERS_PREFIX}99999999/fs/list`, {}, sameOrigin(port))
  assert.equal(missing.status, 404)
  assert.equal(missing.json.error.code, 'server-not-found')

  for (const action of ACTIONS) {
    const body = action.body.workspaceId ? { ...action.body, workspaceId: `zr~${SRV_B}~ws1` } : action.body
    const res = await postJson(url, `${routes.CLIENT_SERVERS_PREFIX}${SRV_B}/${action.path}`, body, sameOrigin(port))
    assert.equal(res.status, 409)
    assert.equal(res.json.error.code, 'remote-offline')
  }
  assert.equal(offline.calls.length, 0)

  const badIds = [`zr~${SRV_B}~ws1`, 'ws1', `zr~${SRV_A}~#1~`, '']
  for (const action of ACTIONS.filter((a) => a.path.startsWith('workspaces/') && a.path !== 'workspaces/create')) {
    for (const badId of badIds) {
      const res = await postJson(
        url,
        `${routes.CLIENT_SERVERS_PREFIX}${SRV_A}/${action.path}`,
        { ...action.body, workspaceId: badId },
        sameOrigin(port),
      )
      assert.equal(res.status, 400, `${action.path} rejected ${JSON.stringify(badId)}`)
      assert.equal(res.json.error.code, 'remote-mismatch')
    }
  }
  assert.equal(online.calls.length, 0)
})

test('U9: remote-status exposes live capabilities/hostPlatform/hostHome and parseRemoteStatusBody preserves them cleanly', async (t) => {
  const cleanup = createCleanupStack(t)
  const routes = await loadRoutes()
  const remoteStatus = await loadRemoteStatus()
  const srvA = makeFakeWsClient({ serverId: SRV_A })
  const legacy = makeFakeWsClient({
    serverId: SRV_B,
    handshakeInfo: { relayProtocol: 1, serverId: SRV_B, serverName: 'Legacy', dshVersion: '0.2.9', fingerprints: {} },
  })
  const pool = fakePool([
    { entryId: 'e1', serverId: SRV_A, serverName: 'Host A', serverUrl: 'http://10.0.0.1:3080', client: srvA.client },
    { entryId: 'e2', serverId: SRV_B, serverName: 'Legacy', serverUrl: 'http://10.0.0.2:3080', client: legacy.client },
  ])
  const { url } = await startServer(cleanup, routes.createClientHandler({
    admit: () => ({ peer: {} }),
    getRowConfig: () => ({ role: 'client' }),
    pool,
    getAllowRemoteWorkspaceManage: () => false,
  }))
  const res = await fetch(`${url}${routes.CLIENT_REMOTE_STATUS_ROUTE}`)
  assert.equal(res.status, 200)
  const body = await res.json()
  assert.equal(body.workspaceManage, false)
  assert.deepEqual(body.servers[SRV_A].capabilities, ['models/catalog', 'directory-picker/browse', 'workspace/manage'])
  assert.equal(body.servers[SRV_A].hostPlatform, 'darwin')
  assert.equal(body.servers[SRV_A].hostHome, '/Users/dev')
  assert.equal('capabilities' in body.servers[SRV_B], false)
  assert.equal('hostPlatform' in body.servers[SRV_B], false)
  assert.equal('hostHome' in body.servers[SRV_B], false)

  const parsed = remoteStatus.parseRemoteStatusBody(body, 1234)
  assert.equal(parsed.workspaceManage, false)
  assert.deepEqual(parsed.servers[SRV_A].capabilities, ['models/catalog', 'directory-picker/browse', 'workspace/manage'])
  assert.equal(parsed.servers[SRV_A].hostPlatform, 'darwin')
  assert.equal(parsed.servers[SRV_A].hostHome, '/Users/dev')
  assert.equal(parsed.servers[SRV_B].capabilities, undefined)
})

test('U9: RelayClient refreshInfo notifies only on value change, clears host metadata when disabled, and preserves legacy undefined', async (t) => {
  const cleanup = createCleanupStack(t)
  const { createRelayClient } = await loadRelayClient()
  let clockTimerFn
  const fakeClock = {
    now: () => 1_000,
    setTimeout: (fn) => {
      clockTimerFn = fn
      return 1
    },
    clearTimeout: () => {
      clockTimerFn = undefined
    },
    random: () => 0.5,
  }
  let handshakePayload = {
    ok: true,
    relayProtocol: 1,
    serverId: SRV_A,
    serverName: 'Host A',
    dshVersion: '0.4.0-alpha.1',
    fingerprints: {},
    capabilities: ['models/catalog', 'directory-picker/browse', 'workspace/manage'],
    hostPlatform: 'linux',
    hostHome: '/home/dev',
  }
  const { url } = await startServer(cleanup, (req, res) => {
    const bytes = Buffer.from(JSON.stringify(handshakePayload))
    res.writeHead(200, { 'content-type': 'application/json', 'content-length': String(bytes.length) })
    res.end(bytes)
  })
  const client = createRelayClient({
    getServerUrl: () => url,
    getToken: () => 'tok-1',
    infoRefreshMs: 1_000,
    clock: fakeClock,
  })
  cleanup.add(() => client.stop())
  await client.connect()
  assert.equal(client.handshakeInfo.hostPlatform, 'linux')
  assert.equal(client.handshakeInfo.hostHome, '/home/dev')

  let notifies = 0
  client.subscribe(() => { notifies += 1 })

  // Identical fresh array must NOT trigger notify().
  handshakePayload = { ...handshakePayload, capabilities: ['models/catalog', 'directory-picker/browse', 'workspace/manage'] }
  clockTimerFn()
  await new Promise((resolve) => setTimeout(resolve, 60))
  assert.equal(notifies, 0)

  // Host disables workspace manage: capabilities omits tokens and host metadata omitted -> cleared.
  handshakePayload = {
    ok: true,
    relayProtocol: 1,
    serverId: SRV_A,
    serverName: 'Host A',
    dshVersion: '0.4.0-alpha.1',
    fingerprints: {},
    capabilities: ['models/catalog'],
  }
  clockTimerFn()
  await waitFor(() => notifies === 1, 'refreshInfo clear metadata')
  assert.deepEqual(client.handshakeInfo.capabilities, ['models/catalog'])
  assert.equal('hostPlatform' in client.handshakeInfo, false)
  assert.equal('hostHome' in client.handshakeInfo, false)

  // Older relay answer omitting capabilities preserves previous capabilities.
  handshakePayload = {
    ok: true,
    relayProtocol: 1,
    serverId: SRV_A,
    serverName: 'Host A Renamed',
    dshVersion: '0.4.0-alpha.1',
    fingerprints: {},
  }
  clockTimerFn()
  await waitFor(() => notifies === 2, 'refreshInfo legacy omit capabilities')
  assert.equal(client.handshakeInfo.serverName, 'Host A Renamed')
  assert.deepEqual(client.handshakeInfo.capabilities, ['models/catalog'])
})

test('A7: 401 unpaired revokes, 401 relay-unauthorized does not revoke, 403 relay-only marks incompatible, timeout returns 504, client disconnect aborts fetch', async (t) => {
  const cleanup = createCleanupStack(t)
  const routes = await loadRoutes()
  const { createRelayClient } = await loadRelayClient()

  let mode = 'unpaired'
  let seenAbort = false
  let holdRelease
  const { url: relayUrl } = await startServer(cleanup, (req, res) => {
    const reqPath = new URL(req.url, 'http://127.0.0.1').pathname
    if (reqPath.endsWith('/handshake')) {
      const body = JSON.stringify({
        ok: true,
        relayProtocol: 1,
        serverId: SRV_A,
        serverName: 'Host A',
        dshVersion: '0.4.0-alpha.1',
        fingerprints: {},
        capabilities: ['models/catalog', 'directory-picker/browse', 'workspace/manage'],
        hostPlatform: 'darwin',
        hostHome: '/Users/dev',
      })
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(body)
      return
    }
    if (mode === 'relay-unauthorized') {
      res.writeHead(401, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ ok: false, error: { code: 'relay-unauthorized', message: 'secret mismatch' } }))
      return
    }
    if (mode === 'unpaired') {
      res.writeHead(401, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ ok: false, reason: 'unpaired' }))
      return
    }
    if (mode === 'relay-only') {
      res.writeHead(403, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ ok: false, reason: 'relay-only' }))
      return
    }
    if (mode === 'hang') {
      req.on('close', () => {
        if (!res.writableEnded) seenAbort = true
      })
      holdRelease = () => {
        if (!res.writableEnded && !res.destroyed) {
          res.writeHead(200, { 'content-type': 'application/json' })
          res.end(JSON.stringify({ ok: true, listing: { path: '/tmp', home: '/tmp', crumbs: [], entries: [], truncated: false } }))
        }
      }
    }
  })

  const makeClient = (opts = {}) => {
    const client = createRelayClient({
      getServerUrl: () => relayUrl,
      getToken: () => 'tok-a',
      infoRefreshMs: 0,
      ...opts,
    })
    cleanup.add(() => client.stop())
    return client
  }

  // 401 relay-unauthorized must NOT revoke.
  const cUnauth = makeClient()
  await cUnauth.connect()
  mode = 'relay-unauthorized'
  const srvUnauth = await startServer(cleanup, routes.createClientHandler({
    admit: () => ({ peer: {} }),
    getRowConfig: () => ({ role: 'client' }),
    getRelayClient: () => cUnauth,
  }))
  const rUnauth = await postJson(srvUnauth.url, `${routes.CLIENT_SERVERS_PREFIX}${SRV_A}/fs/list`, {}, sameOrigin(srvUnauth.port))
  assert.equal(rUnauth.status, 401)
  assert.equal(rUnauth.json.error.code, 'relay-unauthorized')
  assert.equal(cUnauth.state, 'online')

  // 401 reason: unpaired MUST revoke.
  mode = 'unpaired'
  const rRevoked = await postJson(srvUnauth.url, `${routes.CLIENT_SERVERS_PREFIX}${SRV_A}/fs/list`, {}, sameOrigin(srvUnauth.port))
  assert.equal(rRevoked.status, 401)
  assert.equal(rRevoked.json.error.code, 'revoked')
  assert.equal(cUnauth.state, 'revoked')

  // 403 reason: relay-only MUST transition to incompatible.
  const cIncomp = makeClient()
  await cIncomp.connect()
  mode = 'relay-only'
  const srvIncomp = await startServer(cleanup, routes.createClientHandler({
    admit: () => ({ peer: {} }),
    getRowConfig: () => ({ role: 'client' }),
    getRelayClient: () => cIncomp,
  }))
  const rIncomp = await postJson(srvIncomp.url, `${routes.CLIENT_SERVERS_PREFIX}${SRV_A}/fs/list`, {}, sameOrigin(srvIncomp.port))
  assert.equal(rIncomp.status, 409)
  assert.equal(rIncomp.json.error.code, 'incompatible')
  assert.equal(cIncomp.state, 'incompatible')

  // Timeout maps to 504 timeout without moving state offline.
  mode = 'hang'
  const cTimeout = makeClient({ requestTimeoutMs: 250 })
  await cTimeout.connect()
  const srvTimeout = await startServer(cleanup, routes.createClientHandler({
    admit: () => ({ peer: {} }),
    getRowConfig: () => ({ role: 'client' }),
    getRelayClient: () => cTimeout,
  }))
  const rTimeout = await postJson(srvTimeout.url, `${routes.CLIENT_SERVERS_PREFIX}${SRV_A}/fs/list`, {}, sameOrigin(srvTimeout.port))
  assert.equal(rTimeout.status, 504)
  assert.equal(rTimeout.json.error.code, 'timeout')
  assert.equal(cTimeout.state, 'online')
  holdRelease?.()

  // Client HTTP disconnect aborts the in-flight relay request without marking offline.
  seenAbort = false
  const cAbort = makeClient()
  await cAbort.connect()
  const srvAbort = await startServer(cleanup, routes.createClientHandler({
    admit: () => ({ peer: {} }),
    getRowConfig: () => ({ role: 'client' }),
    getRelayClient: () => cAbort,
  }))
  const clientReq = http.request({
    host: '127.0.0.1',
    port: srvAbort.port,
    method: 'POST',
    path: `${routes.CLIENT_SERVERS_PREFIX}${SRV_A}/fs/list`,
    headers: { 'content-type': 'application/json', ...sameOrigin(srvAbort.port) },
  })
  clientReq.on('error', () => {})
  clientReq.end('{}')
  await waitFor(() => holdRelease !== undefined, 'relay request reached server')
  await new Promise((resolve) => setTimeout(resolve, 120))
  clientReq.destroy()
  await waitFor(() => seenAbort, 'relay request aborted on client hangup')
  assert.equal(cAbort.state, 'online')
  holdRelease?.()
})

test('I2 & I3: workspace remove cascades across merger and all intercept session maps without killing other workspaces on the same server', async (t) => {
  const { createWorkspaceMerger } = await loadMerger()
  const { installIntercept } = await loadIntercept()
  const { createSessionHistoryCache } = await loadHistoryCache()
  const { toVirtual } = await loadVirtualId()

  // Part 1: Unit merger I3 check — unshown workspace remove emits no remove frame and does not bump epoch.
  const epochs = new Map()
  const removedCalls = []
  const m = createWorkspaceMerger({
    serverId: SRV_A,
    serverName: 'Host A',
    removedWorkspaceEpochs: epochs,
    onWorkspaceRemoved: (wsId, sids) => removedCalls.push([wsId, sids]),
  })
  m.onRemote({
    type: 'baseline',
    value: {
      items: [{ workspaceId: 'ws-hidden', title: 'Hidden', sessionIds: ['s-hidden'] }],
      archivedSessionIds: ['s-hidden'],
      pinnedSessionIds: ['s-hidden'],
    },
  })
  assert.deepEqual(m.onRemote({ type: 'remove', workspaceId: 'ws-hidden' }), [])
  assert.equal(epochs.has('ws-hidden'), false)
  assert.deepEqual(removedCalls, [['ws-hidden', ['s-hidden']]])

  // Before local baseline sees ws-unshown: mark shown only for ws-shown via baseline, then add ws-unshown while unpaired.
  m.onLocal({ type: 'baseline', value: { items: [], archivedSessionIds: [], pinnedSessionIds: [] } })
  m.setStatus('unpaired')
  m.onRemote({ type: 'upsert', workspace: { workspaceId: 'ws-unshown', title: 'Unshown', sessionIds: ['s-unshown'] } })
  m.onRemote({ type: 'archived', archivedSessionIds: ['s-unshown'] })
  m.onRemote({ type: 'pinned', pinnedSessionIds: ['s-unshown'] })
  const unshownOut = m.onRemote({ type: 'remove', workspaceId: 'ws-unshown' })
  assert.equal(unshownOut.some((f) => f.type === 'remove'), false)
  assert.equal(epochs.has('ws-unshown'), false)
  assert.deepEqual(unshownOut, [
    { type: 'archived', archivedSessionIds: [] },
    { type: 'pinned', pinnedSessionIds: [] },
  ])

  // Part 2: Full integration through installIntercept (7-map cascade + live sibling workspace survival).
  const localWs = makeAsyncQueue()
  const localEv = makeAsyncQueue()
  const remoteWs = makeAsyncQueue()
  const remoteEv = makeAsyncQueue()
  const followS1 = makeAsyncQueue()
  const followS2 = makeAsyncQueue()

  const rawGateway = {
    async openWireStream(endpoint) {
      if (endpoint === 'workspace/follow') return localWs.iterable
      if (endpoint === '$events') return localEv.iterable
      return makeAsyncQueue().iterable
    },
    async dispatchRpc() {
      return { ok: true, value: undefined }
    },
  }

  const fakeClient = fakeRelay({
    state: 'online',
    handshakeInfo: {
      relayProtocol: 1,
      serverId: SRV_A,
      serverName: 'Host A',
      dshVersion: '0.4.0-alpha.1',
      fingerprints: {},
      capabilities: ['models/catalog', 'directory-picker/browse', 'workspace/manage'],
    },
    async invoke(namespace, method) {
      if (namespace === 'session' && method === 'list') {
        return {
          items: [
            { sessionId: 's1', cwd: '/repo/ws1', updatedAt: 10 },
            { sessionId: 's2', cwd: '/repo/ws2', updatedAt: 20 },
          ],
        }
      }
      return {}
    },
    openStream(namespace, method, args) {
      if (namespace === 'workspace' && method === 'follow') return remoteWs.iterable
      if (namespace === '$zr' && method === 'events') return remoteEv.iterable
      if (namespace === 'session' && method === 'follow') {
        const sid = args?.request?.address?.sessionId
        if (sid === 's1') return followS1.iterable
        if (sid === 's2') return followS2.iterable
      }
      return makeAsyncQueue().iterable
    },
  })
  const pool = fakePool([{ entryId: 'e1', serverId: SRV_A, serverName: 'Host A', serverUrl: 'http://10.0.0.1:3080', client: fakeClient }])
  const historyCache = createSessionHistoryCache()
  historyCache.putSnapshot(SRV_A, 's1', { type: 'snapshot', cursor: 1, records: [], hasMore: false }, 'visited')
  historyCache.putSnapshot(SRV_A, 's2', { type: 'snapshot', cursor: 1, records: [], hasMore: false }, 'visited')
  historyCache.putSnapshot(SRV_A, 's-shared', { type: 'snapshot', cursor: 1, records: [], hasMore: false }, 'visited')

  const handle = installIntercept({ raw: rawGateway, pool, historyCache, prewarm: false })
  t.after(() => {
    localWs.end()
    localEv.end()
    remoteWs.end()
    remoteEv.end()
    followS1.end()
    followS2.end()
    handle.uninstall()
  })

  const wsIter = (await rawGateway.openWireStream('workspace/follow', { args: {} }))[Symbol.asyncIterator]()
  const evIter = (await rawGateway.openWireStream('$events', { args: {} }))[Symbol.asyncIterator]()
  const wsFrames = []
  const evFrames = []
  const drain = (iter, out) => {
    void (async () => {
      try {
        while (true) {
          const step = await iter.next()
          if (step.done) break
          out.push(step.value)
        }
      } catch {
      }
    })()
  }
  drain(wsIter, wsFrames)
  drain(evIter, evFrames)

  localWs.push({ type: 'baseline', value: { items: [], archivedSessionIds: [], pinnedSessionIds: [] } })
  localEv.push({ type: 'ready' })
  remoteWs.push({
    type: 'baseline',
    value: {
      items: [
        { workspaceId: 'ws1', title: 'One', sessionIds: ['s1', 's-shared'] },
        { workspaceId: 'ws2', title: 'Two', sessionIds: ['s2', 's-shared'] },
      ],
      archivedSessionIds: ['s1'],
      pinnedSessionIds: ['s1'],
    },
  })
  await waitFor(() => wsFrames.some((f) => f.type === 'upsert' && f.workspace?.workspaceId === toVirtual(SRV_A, 'ws1')), 'ws1 upsert')

  // Seed active remote follow + cwd + lastFollowedSession for s1.
  const f1 = (await rawGateway.openWireStream('session/follow', { args: { request: { address: { kind: 'session', sessionId: toVirtual(SRV_A, 's1') } } } }))[Symbol.asyncIterator]()
  const f1Read = f1.next()
  followS1.push({ type: 'snapshot', header: { cwd: '/repo/ws1' }, cursor: 0, records: [], hasMore: false })
  await f1Read
  assert.deepEqual(handle.resolveRemoteFileScope('/repo/ws1/a.png'), { serverId: SRV_A, sessionId: 's1' })

  // Move s-shared into ws2 so removing ws1 must preserve s-shared.
  remoteWs.push({ type: 'upsert', workspace: { workspaceId: 'ws2', title: 'Two', sessionIds: ['s2', 's-shared'] } })
  await new Promise((resolve) => setTimeout(resolve, 40))

  // Also push an unshared closure event for s1 so closedSessions holds it.
  remoteEv.push({ type: 'emit', event: 'api-session/status', args: ['s1', false] })
  await waitFor(
    () => evFrames.some((f) => f.event === 'api-session/added' && f.args?.[0]?.sessionId === toVirtual(SRV_A, 's1')),
    () => `s1 added (saw ${JSON.stringify(evFrames)})`,
  )

  // Now remove ws1.
  remoteWs.push({ type: 'remove', workspaceId: 'ws1' })
  await waitFor(() => wsFrames.some((f) => f.type === 'remove' && f.workspaceId === toVirtual(SRV_A, 'ws1')), 'ws1 remove frame')
  await waitFor(() => evFrames.some((f) => f.event === 'api-session/removed' && f.args?.[0] === toVirtual(SRV_A, 's1')), 's1 removed event')

  assert.equal(handle.virtualizeWorkspaceId(SRV_A, 'ws1'), toVirtual(SRV_A, '#1~ws1'))
  assert.equal(handle.resolveRemoteFileScope('/repo/ws1/a.png'), undefined)
  assert.equal(historyCache.getSnapshot(SRV_A, 's1'), undefined)
  assert.ok(historyCache.getSnapshot(SRV_A, 's2') !== undefined, 'sibling workspace session cache stays intact')
  assert.ok(historyCache.getSnapshot(SRV_A, 's-shared') !== undefined, 'session moved to ws2 survives')

  // Events stream for SRV_A MUST stay alive for ws2 (must NOT call retireSlot!).
  remoteEv.push({ type: 'emit', event: 'api-session/status', args: ['s2', true] })
  await waitFor(() => evFrames.some((f) => f.event === 'api-session/status' && f.args?.[0] === toVirtual(SRV_A, 's2') && f.args?.[1] === true), 'ws2 event still flows')
})

test('E2E loopback: Client Route -> RelayClient -> real createRelayHandler (fs/list, fs/mkdir, create, check-resources, partial edit, active->idle delete)', async (t) => {
  const cleanup = createCleanupStack(t)
  const routes = await loadRoutes()
  const { createRelayClient } = await loadRelayClient()
  const { createRelayHandler } = await loadRelayServer()
  const { createShareStore } = await loadShareStore()
  const rootDir = makeTempDir(cleanup, 'dsh-client-e2e-')
  const projDir = path.join(rootDir, 'proj')
  const extraDir = path.join(rootDir, 'extra')
  fs.mkdirSync(projDir)
  fs.mkdirSync(extraDir)

  const stateFile = path.join(rootDir, 'shares.json')
  const store = createShareStore({ file: stateFile, idleHours: 48 })
  const workspaces = new Map()
  const environments = new Map()
  const sessions = new Map()
  let nextWs = 1
  let nextSess = 1
  let failNextUpdateEnv = false
  let activeSessId
  const wsSubscribers = new Set()
  const emitWs = (frame) => {
    for (const q of wsSubscribers) q.push(frame)
  }

  const fakeGateway = {
    async invoke({ method, namespace, args }) {
      const req = args?.request ?? {}
      if (namespace === 'workspace' && method === 'create') {
        const wsId = `ws-${nextWs++}`
        const envId = `env-${wsId}`
        const ws = { workspaceId: wsId, title: path.basename(req.path), path: req.path, defaultEnvironmentId: envId, sessionIds: [] }
        workspaces.set(wsId, ws)
        environments.set(envId, { environmentId: envId, resources: [{ kind: 'dir', path: req.path }] })
        emitWs({ type: 'upsert', workspace: ws })
        return { created: true, workspace: ws }
      }
      if (namespace === 'workspace' && method === 'rename') {
        const ws = workspaces.get(req.workspaceId)
        const next = { ...ws, title: req.title }
        workspaces.set(req.workspaceId, next)
        emitWs({ type: 'upsert', workspace: next })
        return { workspace: next }
      }
      if (namespace === 'workspace' && method === 'updateEnvironment') {
        if (failNextUpdateEnv) {
          failNextUpdateEnv = false
          const err = new Error('rejected by host')
          err.code = 'workspace/environment-resources-invalid'
          throw err
        }
        const env = { environmentId: req.environmentId, resources: req.resources }
        environments.set(req.environmentId, env)
        return { environment: env }
      }
      if (namespace === 'workspace' && method === 'delete') {
        workspaces.delete(req.workspaceId)
        emitWs({ type: 'remove', workspaceId: req.workspaceId })
        return { deleted: true }
      }
      if (namespace === 'session' && method === 'create') {
        const sid = `sess-${nextSess++}`
        const ws = workspaces.get(req.workspaceId)
        const nextWsRec = { ...ws, sessionIds: [...ws.sessionIds, sid] }
        workspaces.set(req.workspaceId, nextWsRec)
        sessions.set(sid, { sessionId: sid, title: 'Empty', running: false })
        emitWs({ type: 'upsert', workspace: nextWsRec })
        return { sessionId: sid }
      }
      if (namespace === 'session' && method === 'list') {
        return {
          items: [...sessions.values()].map((s) => ({ ...s, running: s.sessionId === activeSessId })),
        }
      }
      throw new Error(`unexpected ${namespace}/${method}`)
    },
    async stream({ namespace, method }) {
      assert.equal(`${namespace}/${method}`, 'workspace/follow')
      const q = makeAsyncQueue()
      wsSubscribers.add(q)
      q.push({
        type: 'baseline',
        value: {
          items: [...workspaces.values()],
          environments: [...environments.values()],
        },
      })
      return {
        [Symbol.asyncIterator]() {
          const inner = q.iterable[Symbol.asyncIterator]()
          return {
            next: () => inner.next(),
            return: () => {
              wsSubscribers.delete(q)
              return inner.return()
            },
          }
        },
      }
    },
  }

  const relayHandler = createRelayHandler({
    secret: SECRET,
    store,
    gateway: fakeGateway,
    serverInfo: { serverId: SRV_A, serverName: () => 'Loopback Host', dshVersion: '0.4.0-alpha.1' },
    getAllowRemoteWorkspaceManage: () => true,
    getRemoteWorkspaceRoots: () => [rootDir],
    hasWorkspaceManageSupport: () => true,
  })
  const hostSrv = await startServer(cleanup, (req, res) => {
    req.headers['x-zen-remote-secret'] = SECRET
    req.headers['x-zen-remote-via'] = 'gateway'
    req.headers['x-zen-remote-role'] = 'desktop-client'
    req.headers['x-zen-remote-device'] = 'dev-loopback'
    return relayHandler(req, res)
  })

  const relayClient = createRelayClient({
    getServerUrl: () => hostSrv.url,
    getToken: () => 'tok-loopback',
    infoRefreshMs: 0,
  })
  cleanup.add(() => relayClient.stop())
  await relayClient.connect()

  const clientSrv = await startServer(cleanup, routes.createClientHandler({
    admit: () => ({ peer: {} }),
    getRowConfig: () => ({ role: 'client' }),
    pool: fakePool([{ entryId: 'e1', serverId: SRV_A, serverName: 'Loopback Host', serverUrl: hostSrv.url, client: relayClient }]),
  }))
  const base = `${clientSrv.url}${routes.CLIENT_SERVERS_PREFIX}${SRV_A}`
  const headers = sameOrigin(clientSrv.port)

  const listed = await postJson(base, '/fs/list', { path: rootDir }, headers)
  assert.equal(listed.status, 200)
  assert.equal(listed.json.ok, true)
  assert.ok(listed.json.listing.entries.some((e) => e.name === 'proj'))

  const made = await postJson(base, '/fs/mkdir', { path: rootDir, name: 'created-sub' }, headers)
  assert.equal(made.status, 200)
  assert.equal(made.json.path, path.join(rootDir, 'created-sub'))

  const created = await postJson(base, '/workspaces/create', { path: projDir, title: 'My Proj' }, headers)
  assert.equal(created.status, 200)
  assert.equal(created.json.ok, true)
  assert.equal(created.json.virtualWorkspaceId, `zr~${SRV_A}~ws-1`)
  assert.equal(created.json.virtualSessionId, `zr~${SRV_A}~sess-1`)

  const checked = await postJson(base, '/workspaces/check-resources', {
    workspaceId: `zr~${SRV_A}~ws-1`,
    resources: [{ kind: 'dir', path: projDir }, { kind: 'dir', path: path.join(rootDir, 'missing') }],
  }, headers)
  assert.equal(checked.status, 200)
  assert.deepEqual(checked.json.unavailable, [path.join(rootDir, 'missing')])

  const partial = await postJson(base, '/workspaces/edit', {
    workspaceId: `zr~${SRV_A}~ws-1`,
    title: 'Renamed Once',
    resources: [{ kind: 'dir', path: projDir }, { kind: 'dir', path: '/outside-root' }],
  }, headers)
  assert.equal(partial.status, 400)
  assert.equal(partial.json.renamed, true)
  assert.equal(partial.json.foldersUpdated, false)
  assert.deepEqual(partial.json.error.invalidPaths, ['/outside-root'])

  const editOk = await postJson(base, '/workspaces/edit', {
    workspaceId: `zr~${SRV_A}~ws-1`,
    resources: [{ kind: 'dir', path: projDir }, { kind: 'dir', path: extraDir }],
  }, headers)
  assert.equal(editOk.status, 200)
  assert.equal(editOk.json.foldersUpdated, true)
  assert.equal(editOk.json.virtualWorkspaceId, `zr~${SRV_A}~ws-1`)

  // Active session blocks delete with 409 + activeSessions array lossless.
  activeSessId = 'sess-1'
  const blocked = await postJson(base, '/workspaces/delete', { workspaceId: `zr~${SRV_A}~ws-1` }, headers)
  assert.equal(blocked.status, 409)
  assert.equal(blocked.json.error.code, 'workspace/sessions-active')
  assert.deepEqual(blocked.json.error.activeSessions, [{ id: 'sess-1', title: 'Empty' }])

  // Idle delete succeeds and returns virtualized unshared IDs.
  activeSessId = undefined
  const deleted = await postJson(base, '/workspaces/delete', { workspaceId: `zr~${SRV_A}~ws-1` }, headers)
  assert.equal(deleted.status, 200)
  assert.equal(deleted.json.deleted, true)
  assert.equal(deleted.json.virtualWorkspaceId, `zr~${SRV_A}~ws-1`)
  assert.deepEqual(deleted.json.unsharedVirtualSessionIds, [`zr~${SRV_A}~sess-1`])
})
