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
const { waitFor: waitForMonotonic } = require('./helpers/wait.cjs')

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
  return fs.realpathSync.native(raw)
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
  cleanup.add(() => new Promise((resolve) => {
    if (typeof server.closeAllConnections === 'function') server.closeAllConnections()
    server.close(() => resolve())
  }))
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
  let failure
  let hasFailure = false
  return {
    push(value) {
      if (ended) return
      const waiter = waiters.shift()
      if (waiter !== undefined) waiter.resolve({ done: false, value })
      else buffer.push(value)
    },
    fail(error) {
      if (ended) return
      ended = true
      const waiter = waiters.shift()
      if (waiter !== undefined) {
        waiter.reject(error)
        while (waiters.length > 0) waiters.shift().resolve({ done: true, value: undefined })
      } else {
        failure = error
        hasFailure = true
      }
    },
    end() {
      if (ended) return
      ended = true
      while (waiters.length > 0) waiters.shift().resolve({ done: true, value: undefined })
    },
    iterable: {
      [Symbol.asyncIterator]() {
        return {
          next() {
            if (buffer.length > 0) return Promise.resolve({ done: false, value: buffer.shift() })
            if (hasFailure) {
              hasFailure = false
              const err = failure
              failure = undefined
              return Promise.reject(err)
            }
            if (ended) return Promise.resolve({ done: true, value: undefined })
            return new Promise((resolve, reject) => waiters.push({ resolve, reject }))
          },
          return() {
            ended = true
            while (waiters.length > 0) waiters.shift().resolve({ done: true, value: undefined })
            return Promise.resolve({ done: true, value: undefined })
          },
        }
      },
    },
  }
}

function makeDeferred() {
  let resolve
  let reject
  const promise = new Promise((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

function drainStream(iter, out) {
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

async function waitFor(predicate, label, timeoutMs = 1500) {
  try {
    return await waitForMonotonic(predicate, {
      label: typeof label === 'function' ? 'condition' : label,
      timeoutMs,
    })
  } catch (err) {
    if (typeof label === 'function' && err instanceof Error && err.message.startsWith('Timed out waiting for ')) {
      throw new Error(`Timed out waiting for ${label()} (${err.message})`)
    }
    throw err
  }
}

test('I7 Guardrail ④: client workspace proxy routes enforce dual-switch via-gateway wall while other /client/* routes stay unconditionally locked', async (t) => {
  const cleanup = createCleanupStack(t)
  const routes = await loadRoutes()
  let allowManage = false
  let authenticated = true
  let poolLookups = 0
  const fakeA = makeFakeWsClient({
    workspaceCreate: async (body) => ({
      status: 200,
      body: { ok: true, created: true, workspace: { workspaceId: 'ws-via-1', title: 'Via' }, sessionId: 's-via-1', path: body.path },
    }),
    fsList: async () => ({ status: 200, body: { ok: true, listing: { path: '/tmp', home: '/tmp', crumbs: [], entries: [], truncated: false } } }),
    fsMkdir: async () => ({ status: 200, body: { ok: true, path: '/tmp/sub' } }),
    workspaceCheckResources: async () => ({ status: 200, body: { ok: true, unavailable: [] } }),
    workspaceEdit: async () => ({ status: 200, body: { ok: true, renamed: true, foldersUpdated: false } }),
    workspaceDelete: async () => ({ status: 200, body: { ok: true, deleted: true } }),
  })
  const disabledHost = makeFakeWsClient({
    serverId: SRV_B,
    handshakeInfo: {
      relayProtocol: 1,
      serverId: SRV_B,
      serverName: 'Host B Disabled',
      dshVersion: '0.4.0-alpha.1',
      fingerprints: {},
      capabilities: ['models/catalog'],
    },
  })
  const SRV_BROWSE_ONLY = '22334455'
  const browseOnlyHost = makeFakeWsClient({
    serverId: SRV_BROWSE_ONLY,
    handshakeInfo: {
      relayProtocol: 1,
      serverId: SRV_BROWSE_ONLY,
      serverName: 'Host Browse Only',
      dshVersion: '0.3.0',
      fingerprints: {},
      capabilities: ['models/catalog', 'directory-picker/browse'],
    },
    fsList: async () => ({ status: 200, body: { ok: true, listing: { path: '/tmp', home: '/tmp', crumbs: [], entries: [], truncated: false } } }),
  })
  const SRV_MANAGE_ONLY = '66778899'
  const manageOnlyHost = makeFakeWsClient({
    serverId: SRV_MANAGE_ONLY,
    handshakeInfo: {
      relayProtocol: 1,
      serverId: SRV_MANAGE_ONLY,
      serverName: 'Host Manage Only',
      dshVersion: '0.4.0-alpha.1',
      fingerprints: {},
      capabilities: ['models/catalog', 'workspace/manage'],
    },
    workspaceCreate: async (body) => ({
      status: 200,
      body: { ok: true, created: true, workspace: { workspaceId: 'ws-m-1', title: 'M' }, sessionId: 's-m-1', path: body.path },
    }),
    workspaceCheckResources: async () => ({ status: 200, body: { ok: true, unavailable: [] } }),
    workspaceEdit: async () => ({ status: 200, body: { ok: true, renamed: true, foldersUpdated: false } }),
    workspaceDelete: async () => ({ status: 200, body: { ok: true, deleted: true } }),
  })
  const pool = {
    ...fakePool([]),
    getByServerId(id) {
      poolLookups += 1
      if (id === SRV_A) {
        return { entryId: 'e-a', serverId: SRV_A, serverName: 'Host A', serverUrl: 'http://a', client: fakeA.client, createdAt: 1 }
      }
      if (id === SRV_B) {
        return { entryId: 'e-b', serverId: SRV_B, serverName: 'Host B Disabled', serverUrl: 'http://b', client: disabledHost.client, createdAt: 1 }
      }
      if (id === SRV_BROWSE_ONLY) {
        return { entryId: 'e-c', serverId: SRV_BROWSE_ONLY, serverName: 'Host Browse Only', serverUrl: 'http://c', client: browseOnlyHost.client, createdAt: 1 }
      }
      if (id === SRV_MANAGE_ONLY) {
        return { entryId: 'e-d', serverId: SRV_MANAGE_ONLY, serverName: 'Host Manage Only', serverUrl: 'http://d', client: manageOnlyHost.client, createdAt: 1 }
      }
      return undefined
    },
  }
  const { url, port } = await startServer(cleanup, routes.createClientHandler({
    admit: () => (authenticated ? { peer: {} } : { rejection: 401 }),
    getRowConfig: () => ({ role: 'peer' }),
    getAllowRemoteWorkspaceManage: () => allowManage,
    pool,
  }))

  for (const action of ACTIONS) {
    const res = await postJson(
      url,
      `${routes.CLIENT_SERVERS_PREFIX}${SRV_A}/${action.path}`,
      action.body,
      { origin: 'https://evil.example', 'sec-fetch-site': 'cross-site', 'x-zen-remote-via': 'gateway' },
    )
    assert.equal(res.status, 403, `${action.path} must return 403 when allowRemoteWorkspaceManage is false`)
    assert.equal(res.json.error.code, 'via-gateway', `${action.path} must reject via-gateway before sameOriginPost`)
  }
  assert.equal(poolLookups, 0, 'pool lookup must not execute behind closed via-gateway wall')

  allowManage = true
  for (const action of ACTIONS) {
    const res = await postJson(
      url,
      `${routes.CLIENT_SERVERS_PREFIX}${SRV_A}/${action.path}`,
      action.body,
      { ...sameOrigin(port), 'x-zen-remote-via': 'gateway' },
    )
    assert.equal(res.status, 200, `${action.path} must succeed over via when allowRemoteWorkspaceManage is true`)
    assert.equal(res.json.ok, true, `${action.path} must return ok: true`)
  }

  for (const action of ACTIONS) {
    const body = action.body.workspaceId ? { ...action.body, workspaceId: `zr~${SRV_BROWSE_ONLY}~ws1` } : action.body
    const viaRes = await postJson(
      url,
      `${routes.CLIENT_SERVERS_PREFIX}${SRV_BROWSE_ONLY}/${action.path}`,
      body,
      { ...sameOrigin(port), 'x-zen-remote-via': 'gateway' },
    )
    assert.equal(viaRes.status, 403, `${action.path} must require workspace/manage over via`)
    assert.equal(viaRes.json.error.code, 'remote-unsupported', `${action.path} must return remote-unsupported without workspace/manage`)
  }
  assert.equal(browseOnlyHost.calls.length, 0, 'browse-only host must receive 0 calls over via')
  const directBrowseOk = await postJson(
    url,
    `${routes.CLIENT_SERVERS_PREFIX}${SRV_BROWSE_ONLY}/fs/list`,
    { path: '/tmp' },
    sameOrigin(port),
  )
  assert.equal(directBrowseOk.status, 200, 'direct non-via fs/list remains allowed for browse-only host')

  for (const action of ACTIONS) {
    const body = action.body.workspaceId ? { ...action.body, workspaceId: `zr~${SRV_MANAGE_ONLY}~ws1` } : action.body
    const viaRes = await postJson(
      url,
      `${routes.CLIENT_SERVERS_PREFIX}${SRV_MANAGE_ONLY}/${action.path}`,
      body,
      { ...sameOrigin(port), 'x-zen-remote-via': 'gateway' },
    )
    if (action.path.startsWith('fs/')) {
      assert.equal(viaRes.status, 403, `${action.path} must still require directory-picker/browse over via`)
      assert.equal(viaRes.json.error.code, 'remote-unsupported')
    } else {
      assert.equal(viaRes.status, 200, `${action.path} must succeed over via when workspace/manage is present`)
      assert.equal(viaRes.json.ok, true)
    }
  }

  const csrf = await postJson(
    url,
    `${routes.CLIENT_SERVERS_PREFIX}${SRV_A}/workspaces/create`,
    { path: '/tmp' },
    { origin: 'https://evil.example', 'sec-fetch-site': 'cross-site', 'x-zen-remote-via': 'gateway' },
  )
  assert.equal(csrf.status, 403)
  assert.equal(csrf.json.error.code, 'origin-rejected')

  authenticated = false
  const unauth = await postJson(
    url,
    `${routes.CLIENT_SERVERS_PREFIX}${SRV_A}/workspaces/create`,
    { path: '/tmp' },
    { ...sameOrigin(port), 'x-zen-remote-via': 'gateway' },
  )
  assert.equal(unauth.status, 401)
  authenticated = true

  const disabled = await postJson(
    url,
    `${routes.CLIENT_SERVERS_PREFIX}${SRV_B}/workspaces/create`,
    { path: '/tmp' },
    { ...sameOrigin(port), 'x-zen-remote-via': 'gateway' },
  )
  assert.equal(disabled.status, 403)
  assert.equal(disabled.json.error.code, 'remote-unsupported')

  const mismatch = await postJson(
    url,
    `${routes.CLIENT_SERVERS_PREFIX}${SRV_A}/workspaces/edit`,
    { workspaceId: `zr~${SRV_B}~ws1`, title: 'Wrong' },
    { ...sameOrigin(port), 'x-zen-remote-via': 'gateway' },
  )
  assert.equal(mismatch.status, 400)
  assert.equal(mismatch.json.error.code, 'remote-mismatch')

  for (const lockedPath of [
    '/_dsh/zen-remote/client/claim',
    '/_dsh/zen-remote/client/remove',
    '/_dsh/zen-remote/client/status',
    '/_dsh/zen-remote/client/unpair',
    '/_dsh/zen-remote/client/reconnect',
    '/_dsh/zen-remote/client/network-hint',
    `${routes.CLIENT_SERVERS_PREFIX}${SRV_A}/evil`,
    `${routes.CLIENT_SERVERS_PREFIX}${SRV_A}/workspaces/unknown`,
    `${routes.CLIENT_SERVERS_PREFIX}${SRV_A}/fs/delete`,
  ]) {
    const locked = await postJson(
      url,
      lockedPath,
      {},
      { ...sameOrigin(port), 'x-zen-remote-via': 'gateway' },
    )
    assert.equal(locked.status, 403, `${lockedPath} must stay blocked over via-gateway`)
    assert.equal(locked.json.error.code, 'via-gateway', `${lockedPath} must return via-gateway`)
  }
})

test('MF-3: remote-status pool mode exposes displayName for duplicate serverNames and falls back to serverName', async (t) => {
  const cleanup = createCleanupStack(t)
  const routes = await loadRoutes()
  const a = makeEntry('e1', SRV_A, 'http://10.0.0.1:3080', 'Studio', { displayName: 'Studio-1' })
  const b = makeEntry('e2', SRV_B, 'http://10.0.0.2:3080', 'Studio', { displayName: 'Studio-2' })
  const c = makeEntry('e3', '33445566', 'http://10.0.0.3:3080', 'FallbackBox')
  c.displayName = ''
  const pool = fakePool([a, b, c])
  const { url } = await startServer(cleanup, routes.createClientHandler({
    admit: () => ({ peer: {} }),
    getRowConfig: () => ({ role: 'client' }),
    pool,
  }))
  const res = await fetch(`${url}${routes.CLIENT_REMOTE_STATUS_ROUTE}`)
  assert.equal(res.status, 200)
  const body = await res.json()
  assert.equal(body.serverName, 'Studio-1')
  assert.equal(body.servers[SRV_A].serverName, 'Studio-1')
  assert.equal(body.servers[SRV_B].serverName, 'Studio-2')
  assert.equal(body.servers['33445566'].serverName, 'FallbackBox')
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
  let timerScheduledCount = 0
  let handshakeRequests = 0
  const fakeClock = {
    now: () => 1_000,
    setTimeout: (fn) => {
      clockTimerFn = fn
      timerScheduledCount += 1
      return timerScheduledCount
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
    handshakeRequests += 1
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
  const prevTimerCount = timerScheduledCount
  clockTimerFn()
  await waitFor(() => handshakeRequests >= 2 && timerScheduledCount > prevTimerCount, 'refreshInfo unchanged handshake settled')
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
  let hangCount = 0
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
      hangCount += 1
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
  holdRelease = undefined

  // Client HTTP disconnect aborts the in-flight relay request without marking offline.
  seenAbort = false
  const prevHangCount = hangCount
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
  await waitFor(() => hangCount > prevHangCount && holdRelease !== undefined, 'relay request reached server')
  clientReq.destroy()
  await waitFor(() => seenAbort, 'relay request aborted on client hangup')
  assert.equal(cAbort.state, 'online')
  holdRelease?.()
  holdRelease = undefined
})

test('I2 & I3: workspace remove cascades across merger and all intercept session maps without killing other workspaces on the same server', async (t) => {
  const { createWorkspaceMerger } = await loadMerger()
  const { installIntercept } = await loadIntercept()
  const { createSessionHistoryCache } = await loadHistoryCache()
  const { RelayError } = await loadRelayClient()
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
  const localFollow = makeAsyncQueue()
  const remoteWs = makeAsyncQueue()
  const remoteEv = makeAsyncQueue()
  let followS1 = makeAsyncQueue()
  const followS1b = makeAsyncQueue()
  const followS2 = makeAsyncQueue()
  let s1OpenCount = 0

  const rawGateway = {
    async openWireStream(endpoint) {
      if (endpoint === 'workspace/follow') return localWs.iterable
      if (endpoint === '$events') return localEv.iterable
      if (endpoint === 'session/follow') return localFollow.iterable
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
        if (sid === 's1') {
          s1OpenCount += 1
          return followS1.iterable
        }
        if (sid === 's1b') return followS1b.iterable
        if (sid === 's2') return followS2.iterable
      }
      return makeAsyncQueue().iterable
    },
  })
  const pool = fakePool([{ entryId: 'e1', serverId: SRV_A, serverName: 'Host A', serverUrl: 'http://10.0.0.1:3080', client: fakeClient }])
  const historyCache = createSessionHistoryCache()

  const handle = installIntercept({ raw: rawGateway, pool, historyCache, prewarm: false })
  t.after(() => {
    localWs.end()
    localEv.end()
    localFollow.end()
    remoteWs.end()
    remoteEv.end()
    followS1.end()
    followS1b.end()
    followS2.end()
    handle.uninstall()
  })

  const wsIter = (await rawGateway.openWireStream('workspace/follow', { args: {} }))[Symbol.asyncIterator]()
  const evIter = (await rawGateway.openWireStream('$events', { args: {} }))[Symbol.asyncIterator]()
  const wsFrames = []
  const evFrames = []
  drainStream(wsIter, wsFrames)
  drainStream(evIter, evFrames)

  localWs.push({ type: 'baseline', value: { items: [], archivedSessionIds: [], pinnedSessionIds: [] } })
  localEv.push({ type: 'ready' })
  remoteWs.push({
    type: 'baseline',
    value: {
      items: [
        { workspaceId: 'ws1', title: 'One', sessionIds: ['s1', 's1b', 's-shared'] },
        { workspaceId: 'ws2', title: 'Two', sessionIds: ['s2', 's-shared'] },
      ],
      archivedSessionIds: ['s1'],
      pinnedSessionIds: ['s1'],
    },
  })
  await waitFor(() => wsFrames.some((f) => f.type === 'upsert' && f.workspace?.workspaceId === toVirtual(SRV_A, 'ws1')), 'ws1 upsert')

  // Populate historyCache and remoteSessionCwds via real snapshots carrying header { id, cwd }.
  const f1Init = (await rawGateway.openWireStream('session/follow', { args: { request: { address: { kind: 'session', sessionId: toVirtual(SRV_A, 's1') } } } }))[Symbol.asyncIterator]()
  const f1InitRead = f1Init.next()
  followS1.push({ type: 'snapshot', header: { id: 's1', cwd: '/repo/ws1' }, cursor: 1, records: [], hasMore: false })
  await f1InitRead
  await f1Init.return()

  const f1bInit = (await rawGateway.openWireStream('session/follow', { args: { request: { address: { kind: 'session', sessionId: toVirtual(SRV_A, 's1b') } } } }))[Symbol.asyncIterator]()
  const f1bInitRead = f1bInit.next()
  followS1b.push({ type: 'snapshot', header: { id: 's1b', cwd: '/repo/ws1b' }, cursor: 1, records: [], hasMore: false })
  await f1bInitRead
  await f1bInit.return()

  const f2Init = (await rawGateway.openWireStream('session/follow', { args: { request: { address: { kind: 'session', sessionId: toVirtual(SRV_A, 's2') } } } }))[Symbol.asyncIterator]()
  const f2InitRead = f2Init.next()
  followS2.push({ type: 'snapshot', header: { id: 's2', cwd: '/repo/ws2' }, cursor: 1, records: [], hasMore: false })
  await f2InitRead
  await f2Init.return()

  // Seed s-shared in historyCache with header.
  historyCache.putSnapshot(SRV_A, 's-shared', { type: 'snapshot', header: { id: 's-shared', cwd: '/repo/ws-shared' }, cursor: 1, records: [], hasMore: false }, 'visited')

  // Switch lastFollowedSession to local so activeRemoteFollows is empty and lastFollowedSession is local:
  // resolveRemoteFileScope must now resolve /repo/ws1/a.png purely from remoteSessionCwds.
  const fLocal = (await rawGateway.openWireStream('session/follow', { args: { request: { address: { kind: 'session', sessionId: 'local-1' } } } }))[Symbol.asyncIterator]()
  const fLocalRead = fLocal.next()
  localFollow.push({ type: 'snapshot', header: { id: 'local-1', cwd: '/local' }, cursor: 0, records: [], hasMore: false })
  await fLocalRead
  assert.deepEqual(handle.resolveRemoteFileScope('/repo/ws1/a.png'), { serverId: SRV_A, sessionId: 's1' })

  // Reopen follow on s1, receive snapshot, then fail with real `unshared` so closedSessions holds s1.
  followS1 = makeAsyncQueue()
  const f1LiveAc = new AbortController()
  const f1Live = (await rawGateway.openWireStream('session/follow', { args: { request: { address: { kind: 'session', sessionId: toVirtual(SRV_A, 's1') } } } }, undefined, undefined, f1LiveAc.signal))[Symbol.asyncIterator]()
  await f1Live.next() // SWR cached first frame (s1 is open in activeRemoteFollows)
  const bgFollowRead = f1Live.next()
  void bgFollowRead.catch(() => {})
  followS1.push({ type: 'snapshot', header: { id: 's1', cwd: '/repo/ws1' }, cursor: 1, records: [], hasMore: false })
  followS1.fail(new RelayError('unshared', 'session closed'))
  await waitFor(
    () => handle.diagnostics().closedSessions.some((c) => c.sessionId === toVirtual(SRV_A, 's1') && c.reason === 'manual'),
    () => `s1 registered closed via unshared (saw ${JSON.stringify(handle.diagnostics().closedSessions)}, opens=${s1OpenCount})`,
  )

  // Move s-shared into ws2 so removing ws1 must preserve s-shared.
  remoteWs.push({ type: 'upsert', workspace: { workspaceId: 'ws2', title: 'Two', sessionIds: ['s2', 's-shared'] } })
  await waitFor(
    () => evFrames.some((f) => f.event === 'api-session/added' && f.args?.[0]?.sessionId === toVirtual(SRV_A, 's1')),
    () => `s1 added (saw ${JSON.stringify(evFrames)})`,
  )

  // Now remove ws1; s1b never received unshared so this independently proves remove clears historyCache.
  assert.ok(historyCache.getSnapshot(SRV_A, 's1b') !== undefined, 's1b cached before ws1 remove')
  remoteWs.push({ type: 'remove', workspaceId: 'ws1' })
  await waitFor(() => wsFrames.some((f) => f.type === 'remove' && f.workspaceId === toVirtual(SRV_A, 'ws1')), 'ws1 remove frame')
  await waitFor(() => evFrames.some((f) => f.event === 'api-session/removed' && f.args?.[0] === toVirtual(SRV_A, 's1')), 's1 removed event')
  const f1Ended = await bgFollowRead
  assert.equal(f1Ended.done, true)

  assert.equal(handle.virtualizeWorkspaceId(SRV_A, 'ws1'), toVirtual(SRV_A, '#1~ws1'))
  assert.equal(handle.diagnostics().closedSessions.some((c) => c.sessionId === toVirtual(SRV_A, 's1')), false)
  assert.equal(handle.resolveRemoteFileScope('/repo/ws1/a.png'), undefined)
  assert.equal(handle.resolveRemoteFileScope('/repo/ws1b/a.png'), undefined)
  assert.equal(historyCache.getSnapshot(SRV_A, 's1'), undefined)
  assert.equal(historyCache.getSnapshot(SRV_A, 's1b'), undefined)
  assert.ok(historyCache.getSnapshot(SRV_A, 's2') !== undefined, 'sibling workspace session cache stays intact')
  assert.ok(historyCache.getSnapshot(SRV_A, 's-shared') !== undefined, 'session moved to ws2 survives')

  // Events stream for SRV_A MUST stay alive for ws2 (must NOT call retireSlot!).
  remoteEv.push({ type: 'emit', event: 'api-session/status', args: ['s2', true] })
  await waitFor(() => evFrames.some((f) => f.event === 'api-session/status' && f.args?.[0] === toVirtual(SRV_A, 's2') && f.args?.[1] === true), 'ws2 event still flows')
})

test('MF-1: in-flight session/list and summary/status sync do not resurrect deleted workspace sessions (single-relay, pool, direct RPC)', async (t) => {
  const { installIntercept } = await loadIntercept()
  const { toVirtual } = await loadVirtualId()

  // 1. Single-relay: hold session/list pending across workspace remove.
  {
    const localWs = makeAsyncQueue()
    const localEv = makeAsyncQueue()
    const remoteWs = makeAsyncQueue()
    const remoteEv = makeAsyncQueue()
    const heldList = []

    const rawGateway = {
      async openWireStream(endpoint) {
        if (endpoint === 'workspace/follow') return localWs.iterable
        if (endpoint === '$events') return localEv.iterable
        return makeAsyncQueue().iterable
      },
      async dispatchRpc() {
        return { ok: true, value: { items: [] } }
      },
    }
    const stateListeners = new Set()
    const client = fakeRelay({
      state: 'online',
      handshakeInfo: { relayProtocol: 1, serverId: SRV_A, serverName: 'Host A', dshVersion: '0.4.0-alpha.1', fingerprints: {} },
      subscribe(fn) {
        stateListeners.add(fn)
        return () => stateListeners.delete(fn)
      },
      invoke(namespace, method) {
        if (namespace === 'session' && method === 'list') {
          const d = makeDeferred()
          heldList.push(d)
          return d.promise
        }
        return Promise.resolve({})
      },
      openStream(namespace, method) {
        if (namespace === 'workspace' && method === 'follow') return remoteWs.iterable
        if (namespace === '$zr' && method === 'events') return remoteEv.iterable
        return makeAsyncQueue().iterable
      },
    })
    const handle = installIntercept({ raw: rawGateway, relay: client, getServerId: () => SRV_A, prewarm: false })
    t.after(() => {
      localWs.end(); localEv.end(); remoteWs.end(); remoteEv.end(); handle.uninstall()
    })
    const wsFrames = []
    const evFrames = []
    drainStream((await rawGateway.openWireStream('workspace/follow', { args: {} }))[Symbol.asyncIterator](), wsFrames)
    drainStream((await rawGateway.openWireStream('$events', { args: {} }))[Symbol.asyncIterator](), evFrames)
    localWs.push({ type: 'baseline', value: { items: [], archivedSessionIds: [], pinnedSessionIds: [] } })
    localEv.push({ type: 'ready' })
    remoteWs.push({
      type: 'baseline',
      value: {
        items: [
          { workspaceId: 'w1', title: 'One', sessionIds: ['s1'] },
          { workspaceId: 'w2', title: 'Two', sessionIds: ['s2'] },
        ],
        archivedSessionIds: [],
        pinnedSessionIds: [],
      },
    })
    await waitFor(() => wsFrames.some((f) => f.type === 'upsert' && f.workspace?.workspaceId === toVirtual(SRV_A, 'w1')), 'single w1 upsert')
    await waitFor(() => heldList.length >= 1, 'single summary session/list in flight')
    for (const listener of [...stateListeners]) listener('online')
    await waitFor(() => heldList.length >= 2, 'single summary+status session/list in flight')

    remoteWs.push({ type: 'remove', workspaceId: 'w1' })
    await waitFor(() => wsFrames.some((f) => f.type === 'remove' && f.workspaceId === toVirtual(SRV_A, 'w1')), 'single w1 remove')

    const stalePayload = {
      items: [
        { sessionId: 's1', cwd: '/repo/w1', running: true, updatedAt: 1 },
        { sessionId: 's2', cwd: '/repo/w2', running: false, updatedAt: 2 },
      ],
    }
    for (const d of heldList) d.resolve(stalePayload)
    await waitFor(() => evFrames.some((f) => f.event === 'api-session/added' && f.args?.[0]?.sessionId === toVirtual(SRV_A, 's2')), 'single s2 preserved')
    // Negative-assertion settle window: ensure stale s1 emits neither added nor status.
    await new Promise((resolve) => setTimeout(resolve, 20))
    assert.equal(evFrames.some((f) => f.event === 'api-session/added' && f.args?.[0]?.sessionId === toVirtual(SRV_A, 's1')), false)
    assert.equal(evFrames.some((f) => f.event === 'api-session/status' && f.args?.[0] === toVirtual(SRV_A, 's1')), false)
    assert.equal(handle.resolveRemoteFileScope('/repo/w1/file.txt'), undefined)
  }

  // 2. Dual-host pool: Server A responds while Server B stays pending; delete A's w1/s1; release B.
  {
    const localWs = makeAsyncQueue()
    const localEv = makeAsyncQueue()
    const wsA = makeAsyncQueue()
    const wsB = makeAsyncQueue()
    const evA = makeAsyncQueue()
    const evB = makeAsyncQueue()
    const listB = []
    let aListCalls = 0
    let w1Removed = false

    const rawGateway = {
      async openWireStream(endpoint) {
        if (endpoint === 'workspace/follow') return localWs.iterable
        if (endpoint === '$events') return localEv.iterable
        return makeAsyncQueue().iterable
      },
      async dispatchRpc() {
        return { ok: true, value: { items: [] } }
      },
    }
    const clientA = fakeRelay({
      state: 'online',
      handshakeInfo: { relayProtocol: 1, serverId: SRV_A, serverName: 'A', dshVersion: '0.4.0-alpha.1', fingerprints: {} },
      invoke(namespace, method) {
        if (namespace === 'session' && method === 'list') {
          aListCalls += 1
          return Promise.resolve({
            items: w1Removed
              ? [{ sessionId: 's2', cwd: '/repo/a-w2', running: false, updatedAt: 20 }]
              : [
                  { sessionId: 's1', cwd: '/repo/a-w1', running: true, updatedAt: 10 },
                  { sessionId: 's2', cwd: '/repo/a-w2', running: false, updatedAt: 20 },
                ],
          })
        }
        return Promise.resolve({})
      },
      openStream(namespace, method) {
        if (namespace === 'workspace' && method === 'follow') return wsA.iterable
        if (namespace === '$zr' && method === 'events') return evA.iterable
        return makeAsyncQueue().iterable
      },
    })
    const clientB = fakeRelay({
      state: 'online',
      handshakeInfo: { relayProtocol: 1, serverId: SRV_B, serverName: 'B', dshVersion: '0.4.0-alpha.1', fingerprints: {} },
      invoke(namespace, method) {
        if (namespace === 'session' && method === 'list') {
          const d = makeDeferred()
          listB.push(d)
          return d.promise
        }
        return Promise.resolve({})
      },
      openStream(namespace, method) {
        if (namespace === 'workspace' && method === 'follow') return wsB.iterable
        if (namespace === '$zr' && method === 'events') return evB.iterable
        return makeAsyncQueue().iterable
      },
    })
    const pool = fakePool([
      { entryId: 'ea', serverId: SRV_A, serverName: 'A', serverUrl: 'http://10.0.0.1:3080', client: clientA },
      { entryId: 'eb', serverId: SRV_B, serverName: 'B', serverUrl: 'http://10.0.0.2:3080', client: clientB },
    ])
    const handle = installIntercept({ raw: rawGateway, pool, prewarm: false })
    t.after(() => {
      localWs.end(); localEv.end(); wsA.end(); wsB.end(); evA.end(); evB.end(); handle.uninstall()
    })
    const wsFrames = []
    const evFrames = []
    drainStream((await rawGateway.openWireStream('workspace/follow', { args: {} }))[Symbol.asyncIterator](), wsFrames)
    drainStream((await rawGateway.openWireStream('$events', { args: {} }))[Symbol.asyncIterator](), evFrames)
    localWs.push({ type: 'baseline', value: { items: [], archivedSessionIds: [], pinnedSessionIds: [] } })
    localEv.push({ type: 'ready' })
    wsA.push({
      type: 'baseline',
      value: {
        items: [
          { workspaceId: 'w1', title: 'A1', sessionIds: ['s1'] },
          { workspaceId: 'w2', title: 'A2', sessionIds: ['s2'] },
        ],
        archivedSessionIds: [],
        pinnedSessionIds: [],
      },
    })
    wsB.push({
      type: 'baseline',
      value: {
        items: [{ workspaceId: 'wb', title: 'B1', sessionIds: ['b1'] }],
        archivedSessionIds: [],
        pinnedSessionIds: [],
      },
    })
    await waitFor(() => wsFrames.some((f) => f.type === 'upsert' && f.workspace?.workspaceId === toVirtual(SRV_A, 'w1')), 'pool A w1 upsert')
    await waitFor(() => aListCalls >= 1 && listB.length >= 1, 'pool session/list batch started')

    w1Removed = true
    wsA.push({ type: 'remove', workspaceId: 'w1' })
    await waitFor(() => wsFrames.some((f) => f.type === 'remove' && f.workspaceId === toVirtual(SRV_A, 'w1')), 'pool A w1 remove')

    for (const d of listB) d.resolve({ items: [{ sessionId: 'b1', cwd: '/repo/b', running: false, updatedAt: 30 }] })
    await waitFor(
      () =>
        evFrames.some((f) => f.event === 'api-session/added' && f.args?.[0]?.sessionId === toVirtual(SRV_A, 's2')) &&
        evFrames.some((f) => f.event === 'api-session/added' && f.args?.[0]?.sessionId === toVirtual(SRV_B, 'b1')),
      'pool survivors added',
    )
    // Negative-assertion settle window: ensure deleted s1 emits neither added nor status.
    await new Promise((resolve) => setTimeout(resolve, 20))
    const removedIdx = evFrames.findIndex((f) => f.event === 'api-session/removed' && f.args?.[0] === toVirtual(SRV_A, 's1'))
    assert.ok(removedIdx >= 0, 's1 removed event emitted')
    const afterRemove = evFrames.slice(removedIdx + 1)
    assert.equal(evFrames.some((f) => f.event === 'api-session/added' && f.args?.[0]?.sessionId === toVirtual(SRV_A, 's1')), false)
    assert.equal(afterRemove.some((f) => f.event === 'api-session/status' && f.args?.[0] === toVirtual(SRV_A, 's1')), false)
    assert.equal(handle.resolveRemoteFileScope('/repo/a-w1/file.txt'), undefined)
  }

  // 3. Direct merged session/list RPC held across workspace remove.
  {
    const localWs = makeAsyncQueue()
    const remoteWs = makeAsyncQueue()
    const rpcList = makeDeferred()
    let rpcListStarted = false

    const rawGateway = {
      async openWireStream(endpoint) {
        if (endpoint === 'workspace/follow') return localWs.iterable
        return makeAsyncQueue().iterable
      },
      async dispatchRpc(endpoint) {
        if (endpoint === 'session/list') return { ok: true, value: { items: [{ sessionId: 'local-s1', updatedAt: 1 }] } }
        return { ok: true, value: undefined }
      },
    }
    const client = fakeRelay({
      state: 'online',
      handshakeInfo: { relayProtocol: 1, serverId: SRV_A, serverName: 'A', dshVersion: '0.4.0-alpha.1', fingerprints: {} },
      invoke(namespace, method) {
        if (namespace === 'session' && method === 'list') {
          rpcListStarted = true
          return rpcList.promise
        }
        return Promise.resolve({})
      },
      openStream(namespace, method) {
        if (namespace === 'workspace' && method === 'follow') return remoteWs.iterable
        return makeAsyncQueue().iterable
      },
    })
    const pool = fakePool([{ entryId: 'e1', serverId: SRV_A, serverName: 'A', serverUrl: 'http://10.0.0.1:3080', client }])
    const handle = installIntercept({ raw: rawGateway, pool, prewarm: false })
    t.after(() => {
      localWs.end(); remoteWs.end(); handle.uninstall()
    })
    const wsFrames = []
    drainStream((await rawGateway.openWireStream('workspace/follow', { args: {} }))[Symbol.asyncIterator](), wsFrames)
    localWs.push({ type: 'baseline', value: { items: [], archivedSessionIds: [], pinnedSessionIds: [] } })
    remoteWs.push({
      type: 'baseline',
      value: {
        items: [
          { workspaceId: 'w1', title: 'W1', sessionIds: ['s1'] },
          { workspaceId: 'w2', title: 'W2', sessionIds: ['s2'] },
        ],
        archivedSessionIds: [],
        pinnedSessionIds: [],
      },
    })
    await waitFor(() => wsFrames.some((f) => f.type === 'upsert' && f.workspace?.workspaceId === toVirtual(SRV_A, 'w1')), 'direct rpc w1 upsert')

    const pendingCall = rawGateway.dispatchRpc('session/list', { args: { _request: {} } })
    await waitFor(() => rpcListStarted, 'direct session/list invoke in flight')
    remoteWs.push({ type: 'remove', workspaceId: 'w1' })
    await waitFor(() => wsFrames.some((f) => f.type === 'remove' && f.workspaceId === toVirtual(SRV_A, 'w1')), 'direct rpc w1 remove')

    rpcList.resolve({
      items: [
        { sessionId: 's1', cwd: '/repo/w1', updatedAt: 10 },
        { sessionId: 's2', cwd: '/repo/w2', updatedAt: 20 },
      ],
    })
    const merged = await pendingCall
    assert.equal(merged.ok, true)
    assert.deepEqual(
      merged.value.items.map((item) => item.sessionId),
      ['local-s1', toVirtual(SRV_A, 's2')],
    )
    assert.equal(handle.resolveRemoteFileScope('/repo/w1/a.png'), undefined)
    assert.deepEqual(handle.resolveRemoteFileScope('/repo/w2/a.png'), { serverId: SRV_A, sessionId: 's2' })
  }
})

test('MF-2: late snapshot and unshared on purged session/follow never rewrite historyCache, remoteSessionCwds, or closedSessions', async (t) => {
  const { installIntercept } = await loadIntercept()
  const { createSessionHistoryCache } = await loadHistoryCache()
  const { RelayError } = await loadRelayClient()
  const { toVirtual } = await loadVirtualId()

  for (const mode of ['single-relay', 'pool']) {
    for (const lateKind of ['snapshot', 'unshared']) {
      const localWs = makeAsyncQueue()
      const remoteWs = makeAsyncQueue()
      const followS1 = makeAsyncQueue()
      const rawGateway = {
        async openWireStream(endpoint) {
          if (endpoint === 'workspace/follow') return localWs.iterable
          return makeAsyncQueue().iterable
        },
        async dispatchRpc() {
          return { ok: true, value: undefined }
        },
      }
      const client = fakeRelay({
        state: 'online',
        handshakeInfo: { relayProtocol: 1, serverId: SRV_A, serverName: 'A', dshVersion: '0.4.0-alpha.1', fingerprints: {} },
        openStream(namespace, method, args) {
          if (namespace === 'workspace' && method === 'follow') return remoteWs.iterable
          if (namespace === 'session' && method === 'follow' && args?.request?.address?.sessionId === 's1') {
            return followS1.iterable
          }
          return makeAsyncQueue().iterable
        },
      })
      const historyCache = createSessionHistoryCache()
      const handle = installIntercept(
        mode === 'pool'
          ? {
              raw: rawGateway,
              pool: fakePool([{ entryId: 'e1', serverId: SRV_A, serverName: 'A', serverUrl: 'http://10.0.0.1:3080', client }]),
              historyCache,
              prewarm: false,
            }
          : { raw: rawGateway, relay: client, getServerId: () => SRV_A, historyCache, prewarm: false },
      )
      t.after(() => {
        localWs.end(); remoteWs.end(); followS1.end(); handle.uninstall()
      })

      const wsFrames = []
      drainStream((await rawGateway.openWireStream('workspace/follow', { args: {} }))[Symbol.asyncIterator](), wsFrames)
      localWs.push({ type: 'baseline', value: { items: [], archivedSessionIds: [], pinnedSessionIds: [] } })
      remoteWs.push({
        type: 'baseline',
        value: { items: [{ workspaceId: 'w1', title: 'W1', sessionIds: ['s1'] }], archivedSessionIds: [], pinnedSessionIds: [] },
      })
      await waitFor(() => wsFrames.some((f) => f.type === 'upsert' && f.workspace?.workspaceId === toVirtual(SRV_A, 'w1')), `${mode}/${lateKind} upsert`)

      const followIter = (await rawGateway.openWireStream('session/follow', {
        args: { request: { address: { kind: 'session', sessionId: toVirtual(SRV_A, 's1') } } },
      }))[Symbol.asyncIterator]()
      const stepPromise = followIter.next()
      void stepPromise.catch(() => {})

      remoteWs.push({ type: 'remove', workspaceId: 'w1' })
      await waitFor(() => wsFrames.some((f) => f.type === 'remove' && f.workspaceId === toVirtual(SRV_A, 'w1')), `${mode}/${lateKind} remove`)

      if (lateKind === 'snapshot') {
        followS1.push({ type: 'snapshot', header: { id: 's1', cwd: '/repo/w1' }, cursor: 2, records: [], hasMore: false })
      } else {
        followS1.fail(new RelayError('unshared', 'gone'))
      }
      const step = await stepPromise
      assert.equal(step.done, true, `${mode}/${lateKind} follow must terminate cleanly`)
      assert.equal(historyCache.getSnapshot(SRV_A, 's1'), undefined, `${mode}/${lateKind} must not write historyCache`)
      assert.equal(handle.resolveRemoteFileScope('/repo/w1/a.png'), undefined, `${mode}/${lateKind} must not write remoteSessionCwds`)
      assert.deepEqual(handle.diagnostics().closedSessions, [], `${mode}/${lateKind} must not write closedSessions`)
    }
  }
})

test('MF-3: closedClearWaiters is scoped per virtualSessionId so deleting w1/s1 keeps w2/s2 closed-wait follow alive', async (t) => {
  const { installIntercept } = await loadIntercept()
  const { RelayError } = await loadRelayClient()
  const { toVirtual } = await loadVirtualId()

  for (const mode of ['single-relay', 'pool']) {
    const localWs = makeAsyncQueue()
    const remoteWs = makeAsyncQueue()
    const followS1 = makeAsyncQueue()
    const followS2 = makeAsyncQueue()
    const rawGateway = {
      async openWireStream(endpoint) {
        if (endpoint === 'workspace/follow') return localWs.iterable
        return makeAsyncQueue().iterable
      },
      async dispatchRpc() {
        return { ok: true, value: undefined }
      },
    }
    const client = fakeRelay({
      state: 'online',
      handshakeInfo: { relayProtocol: 1, serverId: SRV_A, serverName: 'A', dshVersion: '0.4.0-alpha.1', fingerprints: {} },
      openStream(namespace, method, args) {
        if (namespace === 'workspace' && method === 'follow') return remoteWs.iterable
        if (namespace === 'session' && method === 'follow') {
          const sid = args?.request?.address?.sessionId
          if (sid === 's1') return followS1.iterable
          if (sid === 's2') return followS2.iterable
        }
        return makeAsyncQueue().iterable
      },
    })
    const handle = installIntercept(
      mode === 'pool'
        ? {
            raw: rawGateway,
            pool: fakePool([{ entryId: 'e1', serverId: SRV_A, serverName: 'A', serverUrl: 'http://10.0.0.1:3080', client }]),
            prewarm: false,
          }
        : { raw: rawGateway, relay: client, getServerId: () => SRV_A, prewarm: false },
    )
    t.after(() => {
      localWs.end(); remoteWs.end(); followS1.end(); followS2.end(); handle.uninstall()
    })

    const wsFrames = []
    drainStream((await rawGateway.openWireStream('workspace/follow', { args: {} }))[Symbol.asyncIterator](), wsFrames)
    localWs.push({ type: 'baseline', value: { items: [], archivedSessionIds: [], pinnedSessionIds: [] } })
    remoteWs.push({
      type: 'baseline',
      value: {
        items: [
          { workspaceId: 'w1', title: 'W1', sessionIds: ['s1'] },
          { workspaceId: 'w2', title: 'W2', sessionIds: ['s2'] },
        ],
        archivedSessionIds: [],
        pinnedSessionIds: [],
      },
    })
    await waitFor(() => wsFrames.some((f) => f.type === 'upsert' && f.workspace?.workspaceId === toVirtual(SRV_A, 'w2')), `${mode} w2 upsert`)

    const ac1 = new AbortController()
    const ac2 = new AbortController()
    const f1 = (await rawGateway.openWireStream('session/follow', { args: { request: { address: { kind: 'session', sessionId: toVirtual(SRV_A, 's1') } } } }, undefined, undefined, ac1.signal))[Symbol.asyncIterator]()
    const f2 = (await rawGateway.openWireStream('session/follow', { args: { request: { address: { kind: 'session', sessionId: toVirtual(SRV_A, 's2') } } } }, undefined, undefined, ac2.signal))[Symbol.asyncIterator]()
    const f1First = f1.next()
    const f2First = f2.next()
    followS1.push({ type: 'snapshot', header: { id: 's1', cwd: '/repo/w1' }, cursor: 0, records: [], hasMore: false })
    followS2.push({ type: 'snapshot', header: { id: 's2', cwd: '/repo/w2' }, cursor: 0, records: [], hasMore: false })
    await Promise.all([f1First, f2First])

    let f1Done = false
    let f2Done = false
    const p1 = f1.next().then((r) => { f1Done = r.done === true; return r })
    const p2 = f2.next().then((r) => { f2Done = r.done === true; return r })
    followS1.fail(new RelayError('unshared', 's1 closed'))
    followS2.fail(new RelayError('unshared', 's2 closed'))
    await waitFor(
      () =>
        handle.diagnostics().closedSessions.some((c) => c.sessionId === toVirtual(SRV_A, 's1')) &&
        handle.diagnostics().closedSessions.some((c) => c.sessionId === toVirtual(SRV_A, 's2')),
      `${mode} both closed`,
    )

    remoteWs.push({ type: 'remove', workspaceId: 'w1' })
    await waitFor(() => f1Done, `${mode} s1 terminated`)
    // Negative-assertion settle window: ensure sibling s2 closed-wait follow stays alive.
    await new Promise((resolve) => setTimeout(resolve, 25))

    assert.equal(f1Done, true)
    assert.equal(f2Done, false, `${mode} sibling s2 closed-wait follow must stay alive`)
    assert.deepEqual(
      handle.diagnostics().closedSessions,
      [{ sessionId: toVirtual(SRV_A, 's2'), reason: 'manual' }],
    )
    const r1 = await p1
    assert.equal(r1.done, true)
    ac2.abort()
    assert.equal((await p2).done, true)
    handle.uninstall()
  }
})

test('MF-4: baseline and replace dropping a workspace run full delete cascade while keeping migrated sessions and sibling workspaces', async (t) => {
  const { installIntercept } = await loadIntercept()
  const { createSessionHistoryCache } = await loadHistoryCache()
  const { RelayError } = await loadRelayClient()
  const { toVirtual } = await loadVirtualId()

  for (const frameType of ['baseline', 'replace']) {
    const localWs = makeAsyncQueue()
    const localEv = makeAsyncQueue()
    const localFollow = makeAsyncQueue()
    const remoteWs = makeAsyncQueue()
    const remoteEv = makeAsyncQueue()
    const followS1 = makeAsyncQueue()
    const followS1b = makeAsyncQueue()
    const followS2 = makeAsyncQueue()
    const rawGateway = {
      async openWireStream(endpoint) {
        if (endpoint === 'workspace/follow') return localWs.iterable
        if (endpoint === '$events') return localEv.iterable
        if (endpoint === 'session/follow') return localFollow.iterable
        return makeAsyncQueue().iterable
      },
      async dispatchRpc() {
        return { ok: true, value: { items: [] } }
      },
    }
    const client = fakeRelay({
      state: 'online',
      handshakeInfo: { relayProtocol: 1, serverId: SRV_A, serverName: 'A', dshVersion: '0.4.0-alpha.1', fingerprints: {} },
      async invoke(namespace, method) {
        if (namespace === 'session' && method === 'list') {
          return {
            items: [
              { sessionId: 's1', cwd: '/repo/w1', updatedAt: 10 },
              { sessionId: 's1b', cwd: '/repo/w1b', updatedAt: 12 },
              { sessionId: 's-mig', cwd: '/repo/mig', updatedAt: 15 },
              { sessionId: 's2', cwd: '/repo/w2', updatedAt: 20 },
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
          if (sid === 's1b') return followS1b.iterable
          if (sid === 's2') return followS2.iterable
        }
        return makeAsyncQueue().iterable
      },
    })
    let nowMs = 1_000
    const testClock = {
      now: () => nowMs,
      setTimeout: (fn, ms) => setTimeout(fn, ms),
      clearTimeout: (id) => clearTimeout(id),
      random: () => 0.5,
    }
    const historyCache = createSessionHistoryCache()
    const pool = fakePool([{ entryId: 'e1', serverId: SRV_A, serverName: 'A', serverUrl: 'http://10.0.0.1:3080', client }])
    const handle = installIntercept({
      raw: rawGateway,
      pool,
      historyCache,
      prewarm: false,
      clock: testClock,
      getCurrentSession: () => ({ kind: 'open', sessionId: 'local-1' }),
    })
    t.after(() => {
      localWs.end(); localEv.end(); localFollow.end(); remoteWs.end(); remoteEv.end(); followS1.end(); followS1b.end(); followS2.end(); handle.uninstall()
    })

    const wsFrames = []
    const evFrames = []
    drainStream((await rawGateway.openWireStream('workspace/follow', { args: {} }))[Symbol.asyncIterator](), wsFrames)
    drainStream((await rawGateway.openWireStream('$events', { args: {} }))[Symbol.asyncIterator](), evFrames)
    localWs.push({ type: 'baseline', value: { items: [], archivedSessionIds: [], pinnedSessionIds: [] } })
    localEv.push({ type: 'ready' })
    remoteWs.push({
      type: 'baseline',
      value: {
        items: [
          { workspaceId: 'w1', title: 'W1', sessionIds: ['s1', 's1b', 's-mig'] },
          { workspaceId: 'w2', title: 'W2', sessionIds: ['s2'] },
        ],
        archivedSessionIds: [],
        pinnedSessionIds: [],
      },
    })
    await waitFor(() => wsFrames.some((f) => f.type === 'upsert' && f.workspace?.workspaceId === toVirtual(SRV_A, 'w1')), `${frameType} initial upsert`)

    // Put s1 into hiddenSessions (tombstoned past grace), remoteSessionCwds, historyCache, and closedSessions.
    const f1Ac = new AbortController()
    const f1 = (await rawGateway.openWireStream('session/follow', { args: { request: { address: { kind: 'session', sessionId: toVirtual(SRV_A, 's1') } } } }, undefined, undefined, f1Ac.signal))[Symbol.asyncIterator]()
    const f1Snap = f1.next()
    followS1.push({ type: 'snapshot', header: { id: 's1', cwd: '/repo/w1' }, cursor: 1, records: [], hasMore: false })
    await f1Snap
    const f1Wait = f1.next()
    followS1.fail(new RelayError('unshared', 'closed'))
    await waitFor(
      () => handle.diagnostics().closedSessions.some((c) => c.sessionId === toVirtual(SRV_A, 's1')),
      `${frameType} s1 closed`,
    )
    const f1b = (await rawGateway.openWireStream('session/follow', { args: { request: { address: { kind: 'session', sessionId: toVirtual(SRV_A, 's1b') } } } }))[Symbol.asyncIterator]()
    const f1bSnap = f1b.next()
    followS1b.push({ type: 'snapshot', header: { id: 's1b', cwd: '/repo/w1b' }, cursor: 1, records: [], hasMore: false })
    await f1bSnap
    await f1b.return()
    const fLocal = (await rawGateway.openWireStream('session/follow', { args: { request: { address: { kind: 'session', sessionId: 'local-1' } } } }))[Symbol.asyncIterator]()
    const fLocalRead = fLocal.next()
    localFollow.push({ type: 'snapshot', header: { id: 'local-1', cwd: '/local' }, cursor: 0, records: [], hasMore: false })
    await fLocalRead
    historyCache.putSnapshot(SRV_A, 's-mig', { type: 'snapshot', header: { id: 's-mig', cwd: '/repo/mig' }, cursor: 1, records: [], hasMore: false }, 'visited')
    historyCache.putSnapshot(SRV_A, 's2', { type: 'snapshot', header: { id: 's2', cwd: '/repo/w2' }, cursor: 1, records: [], hasMore: false }, 'visited')
    remoteWs.push({ type: 'upsert', workspace: { workspaceId: 'w1', title: 'W1', sessionIds: ['s1b', 's-mig'] } })
    await waitFor(
      () => wsFrames.some((f) => f.type === 'upsert' && f.workspace?.workspaceId === toVirtual(SRV_A, 'w1') && f.workspace?.sessionIds?.length === 3),
      `${frameType} s1 tombstoned`,
    )
    nowMs += 2_001
    handle.currentSessionChanged()
    await waitFor(
      () => wsFrames.some((f) => f.type === 'archived' && f.archivedSessionIds?.includes(toVirtual(SRV_A, 's1'))),
      `${frameType} s1 hidden in archived`,
    )
    assert.ok(historyCache.getSnapshot(SRV_A, 's1b') !== undefined, `${frameType} s1b cached before drop`)
    remoteWs.push({
      type: frameType,
      value: {
        items: [{ workspaceId: 'w2', title: 'W2', sessionIds: ['s2', 's-mig'] }],
        archivedSessionIds: [],
        pinnedSessionIds: [],
      },
    })
    await waitFor(() => wsFrames.some((f) => f.type === 'remove' && f.workspaceId === toVirtual(SRV_A, 'w1')), `${frameType} remove emitted`)
    await waitFor(() => evFrames.some((f) => f.event === 'api-session/removed' && f.args?.[0] === toVirtual(SRV_A, 's1')), `${frameType} api-session/removed`)
    assert.equal((await f1Wait).done, true)

    assert.equal(handle.diagnostics().closedSessions.some((c) => c.sessionId === toVirtual(SRV_A, 's1')), false)
    assert.equal(handle.resolveRemoteFileScope('/repo/w1/a.png'), undefined)
    assert.equal(handle.resolveRemoteFileScope('/repo/w1b/a.png'), undefined)
    assert.equal(historyCache.getSnapshot(SRV_A, 's1'), undefined)
    assert.equal(historyCache.getSnapshot(SRV_A, 's1b'), undefined, `${frameType} s1b cleared without unshared`)
    assert.ok(historyCache.getSnapshot(SRV_A, 's-mig') !== undefined, `${frameType} migrated session survives`)
    assert.ok(historyCache.getSnapshot(SRV_A, 's2') !== undefined, `${frameType} sibling session survives`)
    const lastArchived = [...wsFrames].reverse().find((f) => f.type === 'archived')
    assert.deepEqual(lastArchived, { type: 'archived', archivedSessionIds: [] })
  }
})

test('MF-4: merger baseline and replace purge hiddenSessions for dropped workspaces without bumping epochs for unshown ones', async () => {
  const { createWorkspaceMerger } = await loadMerger()
  const { toVirtual } = await loadVirtualId()
  let nowMs = 1_000
  const epochs = new Map()
  const removedCalls = []
  const m = createWorkspaceMerger({
    serverId: SRV_A,
    serverName: 'A',
    now: () => nowMs,
    removedWorkspaceEpochs: epochs,
    onWorkspaceRemoved: (wsId, sids) => removedCalls.push([wsId, sids]),
  })
  m.onLocal({ type: 'baseline', value: { items: [], archivedSessionIds: [], pinnedSessionIds: [] } })
  m.onRemote({
    type: 'baseline',
    value: {
      items: [
        { workspaceId: 'w1', title: 'W1', sessionIds: ['s1', 's-mig'] },
        { workspaceId: 'w2', title: 'W2', sessionIds: ['s2'] },
      ],
      archivedSessionIds: [],
      pinnedSessionIds: [],
    },
  })
  m.setCurrentSession('local-1')
  m.onRemote({ type: 'upsert', workspace: { workspaceId: 'w1', title: 'W1', sessionIds: ['s-mig'] } })
  nowMs += 2_001
  const hiddenOut = m.setCurrentSession('local-1')
  assert.deepEqual(hiddenOut, [{ type: 'archived', archivedSessionIds: [toVirtual(SRV_A, 's1')] }])

  // Unshown workspace added while unpaired must not emit remove or bump epoch when dropped by replace.
  m.setStatus('unpaired')
  m.onRemote({ type: 'upsert', workspace: { workspaceId: 'w-unshown', title: 'U', sessionIds: ['su'] } })
  m.setStatus('none')
  const replaceOut = m.onRemote({
    type: 'replace',
    value: {
      items: [{ workspaceId: 'w2', title: 'W2', sessionIds: ['s2', 's-mig'] }],
      archivedSessionIds: [],
      pinnedSessionIds: [],
    },
  })
  assert.equal(replaceOut.some((f) => f.type === 'remove' && f.workspaceId === toVirtual(SRV_A, 'w-unshown')), false)
  assert.equal(epochs.has('w-unshown'), false)
  assert.deepEqual([...replaceOut].reverse().find((f) => f.type === 'archived'), { type: 'archived', archivedSessionIds: [] })
  assert.ok(removedCalls.some(([id, sids]) => id === 'w1' && sids.length === 1 && sids[0] === 's1'))
  assert.ok(removedCalls.some(([id, sids]) => id === 'w-unshown' && sids.length === 1 && sids[0] === 'su'))
})

test('MF-5: workspaces/delete returns accurate pre-dispatch virtualWorkspaceId when recreated or removed mid-flight', async (t) => {
  const cleanup = createCleanupStack(t)
  const routes = await loadRoutes()
  const { toVirtual } = await loadVirtualId()
  let epoch = 1
  const deleteGate = makeDeferred()
  const fake = makeFakeWsClient({
    workspaceDelete: async () => {
      await deleteGate.promise
      return { status: 200, body: { ok: true, deleted: true, unsharedSessionIds: ['s1'] } }
    },
  })
  const pool = fakePool([{ entryId: 'e1', serverId: SRV_A, serverName: 'A', serverUrl: 'http://10.0.0.1:3080', client: fake.client }])
  const { port, url } = await startServer(cleanup, routes.createClientHandler({
    admit: () => ({ peer: {} }),
    getRowConfig: () => ({ role: 'client' }),
    pool,
    virtualizeWorkspaceId: (sid, rawId) => toVirtual(sid, epoch > 0 ? `#${epoch}~${rawId}` : rawId),
  }))

  // Case 1 + Case 2 combined: caller sends stale zr~srv~w1 while live epoch is #1,
  // and streaming remove advances epoch to #2 before HTTP 200 returns.
  const delPromise = postJson(url, `${routes.CLIENT_SERVERS_PREFIX}${SRV_A}/workspaces/delete`, {
    workspaceId: `zr~${SRV_A}~w1`,
  }, sameOrigin(port))
  await waitFor(() => fake.calls.length === 1, 'workspaceDelete dispatched')
  epoch = 2
  deleteGate.resolve()
  const res = await delPromise
  assert.equal(res.status, 200)
  assert.equal(res.json.virtualWorkspaceId, `zr~${SRV_A}~#1~w1`)
  assert.deepEqual(res.json.unsharedVirtualSessionIds, [`zr~${SRV_A}~s1`])
})

test('MF-6: postRelayJson scopes state mutations to the request connection lifecycle across all 4 races', async (t) => {
  const cleanup = createCleanupStack(t)
  const { createRelayClient } = await loadRelayClient()

  // Helper returning a client driven by a custom fetchImpl.
  const makeDrivenClient = (fetchImpl) => {
    let token = 'tok-1'
    const client = createRelayClient({
      getServerUrl: () => 'http://127.0.0.1:19999',
      getToken: () => token,
      infoRefreshMs: 0,
      fetchImpl,
    })
    cleanup.add(() => client.stop())
    return {
      client,
      setToken(next) {
        token = next
        client.credentialsChanged()
      },
    }
  }
  const jsonResponse = (status, body) =>
    new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
  const handshakeOk = () =>
    jsonResponse(200, {
      ok: true,
      relayProtocol: 1,
      serverId: SRV_A,
      serverName: 'A',
      dshVersion: '0.4.0-alpha.1',
      fingerprints: {},
      capabilities: ['models/catalog', 'directory-picker/browse', 'workspace/manage'],
    })

  // Race 1: Req A transitions client to revoked; stale Req B hits transport disconnect -> stays revoked.
  {
    const reqA = makeDeferred()
    const reqB = makeDeferred()
    let call = 0
    const { client } = makeDrivenClient(async (u) => {
      if (String(u).endsWith('/handshake')) return handshakeOk()
      call += 1
      return call === 1 ? reqA.promise : reqB.promise
    })
    await client.connect()
    const pA = client.fsList({}).catch((e) => e)
    const pB = client.fsList({}).catch((e) => e)
    reqA.resolve(jsonResponse(401, { ok: false, reason: 'unpaired' }))
    const errA = await pA
    assert.equal(errA.code, 'revoked')
    assert.equal(client.state, 'revoked')
    reqB.reject(new TypeError('socket hang up'))
    const errB = await pB
    assert.equal(errB.code, 'offline')
    assert.equal(client.state, 'revoked')
    assert.equal(client.nextRetryAt, null)
  }

  // Race 2: Req A transitions client to incompatible; stale Req B hits transport disconnect -> stays incompatible.
  {
    const reqA = makeDeferred()
    const reqB = makeDeferred()
    let call = 0
    const { client } = makeDrivenClient(async (u) => {
      if (String(u).endsWith('/handshake')) return handshakeOk()
      call += 1
      return call === 1 ? reqA.promise : reqB.promise
    })
    await client.connect()
    const pA = client.fsList({}).catch((e) => e)
    const pB = client.fsList({}).catch((e) => e)
    reqA.resolve(jsonResponse(403, { ok: false, reason: 'relay-only' }))
    const errA = await pA
    assert.equal(errA.code, 'incompatible')
    assert.equal(client.state, 'incompatible')
    reqB.reject(new TypeError('socket hang up'))
    const errB = await pB
    assert.equal(errB.code, 'offline')
    assert.equal(client.state, 'incompatible')
  }

  // Race 3: Req A started on gen 1; re-pair brings gen 2 online; stale Req A returns 401 unpaired -> stays online.
  {
    const reqA = makeDeferred()
    const { client, setToken } = makeDrivenClient(async (u) => {
      if (String(u).endsWith('/handshake')) return handshakeOk()
      return reqA.promise
    })
    await client.connect()
    const pA = client.fsList({}).catch((e) => e)
    setToken('tok-2')
    await waitFor(() => client.state === 'online', 're-paired online')
    await client.connect()
    reqA.resolve(jsonResponse(401, { ok: false, reason: 'unpaired' }))
    const errA = await pA
    assert.equal(errA.code, 'revoked')
    assert.equal(client.state, 'online')
  }

  // Race 4: Req A started on gen 1; re-pair brings gen 2 online; stale Req A returns 403 relay-only -> stays online.
  {
    const reqA = makeDeferred()
    const { client, setToken } = makeDrivenClient(async (u) => {
      if (String(u).endsWith('/handshake')) return handshakeOk()
      return reqA.promise
    })
    await client.connect()
    const pA = client.fsList({}).catch((e) => e)
    setToken('tok-2')
    await waitFor(() => client.state === 'online', 're-paired online')
    await client.connect()
    reqA.resolve(jsonResponse(403, { ok: false, reason: 'relay-only' }))
    const errA = await pA
    assert.equal(errA.code, 'incompatible')
    assert.equal(client.state, 'online')
  }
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

test('MF-1: dual-host merged session/list discards removed server batch even after purgeRemovedServer clears sessionPurgedAtSeq', async (t) => {
  const { installIntercept } = await loadIntercept()
  const { toVirtual } = await loadVirtualId()

  const localWs = makeAsyncQueue()
  const wsA = makeAsyncQueue()
  const wsB = makeAsyncQueue()
  const listB = makeDeferred()
  let aListCalls = 0
  let aListPromise
  let bListCalls = 0

  const rawGateway = {
    async openWireStream(endpoint) {
      if (endpoint === 'workspace/follow') return localWs.iterable
      return makeAsyncQueue().iterable
    },
    async dispatchRpc(endpoint) {
      if (endpoint === 'session/list') return { ok: true, value: { items: [{ sessionId: 'local-1', updatedAt: 1 }] } }
      return { ok: true, value: undefined }
    },
  }
  const clientA = fakeRelay({
    state: 'online',
    handshakeInfo: { relayProtocol: 1, serverId: SRV_A, serverName: 'A', dshVersion: '0.4.0-alpha.1', fingerprints: {} },
    invoke(namespace, method) {
      if (namespace === 'session' && method === 'list') {
        aListCalls += 1
        aListPromise = Promise.resolve({ items: [{ sessionId: 'p', cwd: '/repo/a-w1', updatedAt: 10 }] })
        return aListPromise
      }
      return Promise.resolve({})
    },
    openStream(namespace, method) {
      if (namespace === 'workspace' && method === 'follow') return wsA.iterable
      return makeAsyncQueue().iterable
    },
  })
  const clientB = fakeRelay({
    state: 'online',
    handshakeInfo: { relayProtocol: 1, serverId: SRV_B, serverName: 'B', dshVersion: '0.4.0-alpha.1', fingerprints: {} },
    invoke(namespace, method) {
      if (namespace === 'session' && method === 'list') {
        bListCalls += 1
        return listB.promise
      }
      return Promise.resolve({})
    },
    openStream(namespace, method) {
      if (namespace === 'workspace' && method === 'follow') return wsB.iterable
      return makeAsyncQueue().iterable
    },
  })
  const pool = fakePool([
    { entryId: 'ea', serverId: SRV_A, serverName: 'A', serverUrl: 'http://10.0.0.1:3080', client: clientA },
    { entryId: 'eb', serverId: SRV_B, serverName: 'B', serverUrl: 'http://10.0.0.2:3080', client: clientB },
  ])
  const handle = installIntercept({ raw: rawGateway, pool, prewarm: false })
  t.after(() => {
    localWs.end(); wsA.end(); wsB.end(); handle.uninstall()
  })

  const wsFrames = []
  drainStream((await rawGateway.openWireStream('workspace/follow', { args: {} }))[Symbol.asyncIterator](), wsFrames)
  localWs.push({ type: 'baseline', value: { items: [], archivedSessionIds: [], pinnedSessionIds: [] } })
  wsA.push({ type: 'baseline', value: { items: [{ workspaceId: 'w1', title: 'A1', sessionIds: ['p'] }], archivedSessionIds: [], pinnedSessionIds: [] } })
  wsB.push({ type: 'baseline', value: { items: [{ workspaceId: 'wb', title: 'B1', sessionIds: ['b1'] }], archivedSessionIds: [], pinnedSessionIds: [] } })
  await waitFor(() => wsFrames.some((f) => f.type === 'upsert' && f.workspace?.workspaceId === toVirtual(SRV_A, 'w1')), 'A w1 upsert')

  const pendingList = rawGateway.dispatchRpc('session/list', { args: { _request: {} } })
  await waitFor(() => aListCalls === 1 && bListCalls === 1, 'both session/list calls issued')
  await aListPromise
  await Promise.resolve()

  wsA.push({ type: 'remove', workspaceId: 'w1' })
  await waitFor(() => wsFrames.some((f) => f.type === 'remove' && f.workspaceId === toVirtual(SRV_A, 'w1')), 'A w1 remove')
  assert.equal(pool.unpair('ea'), true)
  handle.notePoolEvent({ removedServerId: SRV_A })

  listB.resolve({ items: [{ sessionId: 'b1', cwd: '/repo/b-w1', updatedAt: 20 }] })
  const merged = await pendingList
  assert.equal(merged.ok, true)
  assert.deepEqual(
    merged.value.items.map((item) => item.sessionId),
    ['local-1', toVirtual(SRV_B, 'b1')],
  )
  assert.equal(handle.resolveRemoteFileScope('/repo/a-w1/file.txt'), undefined)
  assert.deepEqual(handle.resolveRemoteFileScope('/repo/b-w1/file.txt'), { serverId: SRV_B, sessionId: 'b1' })
})

test('MF-2: mixed and both-virtual subagent follows abort and block late snapshot or unshared when parent workspace is deleted', async (t) => {
  const { installIntercept } = await loadIntercept()
  const { createSessionHistoryCache } = await loadHistoryCache()
  const { RelayError } = await loadRelayClient()
  const { toVirtual } = await loadVirtualId()

  for (const mode of ['single-relay', 'pool']) {
    for (const shape of ['mixed', 'both-virtual']) {
      for (const lateKind of ['snapshot', 'unshared']) {
        const localWs = makeAsyncQueue()
        const remoteWs = makeAsyncQueue()
        const followSub = makeAsyncQueue()
        let capturedSignal
        const rawGateway = {
          async openWireStream(endpoint) {
            if (endpoint === 'workspace/follow') return localWs.iterable
            return makeAsyncQueue().iterable
          },
          async dispatchRpc() {
            return { ok: true, value: undefined }
          },
        }
        const client = fakeRelay({
          state: 'online',
          handshakeInfo: { relayProtocol: 1, serverId: SRV_A, serverName: 'A', dshVersion: '0.4.0-alpha.1', fingerprints: {} },
          openStream(namespace, method, args, signal) {
            if (namespace === 'workspace' && method === 'follow') return remoteWs.iterable
            if (namespace === 'session' && method === 'follow' && args?.request?.address?.kind === 'subagent') {
              capturedSignal = signal
              return followSub.iterable
            }
            return makeAsyncQueue().iterable
          },
        })
        const historyCache = createSessionHistoryCache()
        const handle = installIntercept(
          mode === 'pool'
            ? {
                raw: rawGateway,
                pool: fakePool([{ entryId: 'e1', serverId: SRV_A, serverName: 'A', serverUrl: 'http://10.0.0.1:3080', client }]),
                historyCache,
                prewarm: false,
              }
            : { raw: rawGateway, relay: client, getServerId: () => SRV_A, historyCache, prewarm: false },
        )
        t.after(() => {
          localWs.end(); remoteWs.end(); followSub.end(); handle.uninstall()
        })

        const wsFrames = []
        drainStream((await rawGateway.openWireStream('workspace/follow', { args: {} }))[Symbol.asyncIterator](), wsFrames)
        localWs.push({ type: 'baseline', value: { items: [], archivedSessionIds: [], pinnedSessionIds: [] } })
        remoteWs.push({
          type: 'baseline',
          value: { items: [{ workspaceId: 'w1', title: 'W1', sessionIds: ['p'] }], archivedSessionIds: [], pinnedSessionIds: [] },
        })
        await waitFor(() => wsFrames.some((f) => f.type === 'upsert' && f.workspace?.workspaceId === toVirtual(SRV_A, 'w1')), `${mode}/${shape}/${lateKind} upsert`)

        const address = {
          kind: 'subagent',
          parentSessionId: shape === 'both-virtual' ? toVirtual(SRV_A, 'p') : 'p',
          childSessionId: toVirtual(SRV_A, 'c'),
        }
        const followIter = (await rawGateway.openWireStream('session/follow', { args: { request: { address } } }))[Symbol.asyncIterator]()
        const stepPromise = followIter.next()
        void stepPromise.catch(() => {})
        await waitFor(() => capturedSignal !== undefined, `${mode}/${shape}/${lateKind} follow opened`)

        remoteWs.push({ type: 'remove', workspaceId: 'w1' })
        await waitFor(() => wsFrames.some((f) => f.type === 'remove' && f.workspaceId === toVirtual(SRV_A, 'w1')), `${mode}/${shape}/${lateKind} remove`)
        assert.equal(capturedSignal.aborted, true, `${mode}/${shape}/${lateKind} upstream signal must abort`)

        if (lateKind === 'snapshot') {
          followSub.push({ type: 'snapshot', header: { id: 'c', parentSessionId: 'p', cwd: '/repo/w1' }, cursor: 1, records: [], hasMore: false })
        } else {
          followSub.fail(new RelayError('unshared', 'gone'))
        }
        const step = await stepPromise
        assert.equal(step.done, true, `${mode}/${shape}/${lateKind} follow must terminate`)
        assert.equal(historyCache.getSnapshot(SRV_A, { kind: 'subagent', parentSessionId: 'p', childSessionId: 'c' }), undefined)
        assert.equal(handle.resolveRemoteFileScope('/repo/w1/a.png'), undefined)
        assert.deepEqual(handle.diagnostics().closedSessions, [])
        handle.uninstall()
      }
    }
  }
})

test('MF-2: deleting workspace between two delta yields stops stream before emitting next delta', async (t) => {
  const { installIntercept } = await loadIntercept()
  const { createSessionHistoryCache } = await loadHistoryCache()
  const { toVirtual } = await loadVirtualId()

  const localWs = makeAsyncQueue()
  const remoteWs = makeAsyncQueue()
  const followS1 = makeAsyncQueue()
  const rawGateway = {
    async openWireStream(endpoint) {
      if (endpoint === 'workspace/follow') return localWs.iterable
      return makeAsyncQueue().iterable
    },
    async dispatchRpc() {
      return { ok: true, value: undefined }
    },
  }
  const client = fakeRelay({
    state: 'online',
    handshakeInfo: { relayProtocol: 1, serverId: SRV_A, serverName: 'A', dshVersion: '0.4.0-alpha.1', fingerprints: {} },
    openStream(namespace, method, args) {
      if (namespace === 'workspace' && method === 'follow') return remoteWs.iterable
      if (namespace === 'session' && method === 'follow' && args?.request?.address?.sessionId === 's1') return followS1.iterable
      return makeAsyncQueue().iterable
    },
  })
  const historyCache = createSessionHistoryCache()
  historyCache.putSnapshot(SRV_A, 's1', {
    type: 'snapshot',
    header: { id: 's1', cwd: '/repo/w1' },
    cursor: 1,
    records: [{ type: 'event', event: { seq: 1, kind: 'user', text: 'hi' } }],
    hasMore: false,
    projections: {},
  }, 'visited')

  const handle = installIntercept({ raw: rawGateway, relay: client, getServerId: () => SRV_A, historyCache, prewarm: false })
  t.after(() => {
    localWs.end(); remoteWs.end(); followS1.end(); handle.uninstall()
  })

  const wsFrames = []
  drainStream((await rawGateway.openWireStream('workspace/follow', { args: {} }))[Symbol.asyncIterator](), wsFrames)
  localWs.push({ type: 'baseline', value: { items: [], archivedSessionIds: [], pinnedSessionIds: [] } })
  remoteWs.push({ type: 'baseline', value: { items: [{ workspaceId: 'w1', title: 'W1', sessionIds: ['s1'] }], archivedSessionIds: [], pinnedSessionIds: [] } })
  await waitFor(() => wsFrames.some((f) => f.type === 'upsert' && f.workspace?.workspaceId === toVirtual(SRV_A, 'w1')), 'w1 upsert')

  const followIter = (await rawGateway.openWireStream('session/follow', {
    args: { request: { address: { kind: 'session', sessionId: toVirtual(SRV_A, 's1') } } },
  }))[Symbol.asyncIterator]()
  const cachedStep = await followIter.next()
  assert.equal(cachedStep.value?.type, 'snapshot')

  followS1.push({
    type: 'snapshot-sync',
    mode: 'delta',
    baseCursor: 1,
    cursor: 3,
    records: [
      { type: 'event', event: { seq: 2, kind: 'assistant', text: 'd1' } },
      { type: 'event', event: { seq: 3, kind: 'assistant', text: 'd2' } },
    ],
    hasMore: false,
    projections: {},
  })
  const delta1 = await followIter.next()
  assert.equal(delta1.done, false)
  assert.equal(delta1.value?.event?.seq, 2)

  remoteWs.push({ type: 'remove', workspaceId: 'w1' })
  await waitFor(() => wsFrames.some((f) => f.type === 'remove' && f.workspaceId === toVirtual(SRV_A, 'w1')), 'w1 remove')

  const delta2 = await followIter.next()
  assert.equal(delta2.done, true, 'delta 2 must not be yielded after workspace removal')
})

test('MF-2: deleting workspace after offline cached follow creation and before first next() yields nothing', async (t) => {
  const { installIntercept } = await loadIntercept()
  const { createSessionHistoryCache } = await loadHistoryCache()
  const { toVirtual } = await loadVirtualId()

  const localWs = makeAsyncQueue()
  const wsA1 = makeAsyncQueue()
  const wsA2 = makeAsyncQueue()
  let wsOpens = 0
  const rawGateway = {
    async openWireStream(endpoint) {
      if (endpoint === 'workspace/follow') return localWs.iterable
      return makeAsyncQueue().iterable
    },
    async dispatchRpc() {
      return { ok: true, value: undefined }
    },
  }
  const clientA = fakeRelay({
    state: 'online',
    handshakeInfo: { relayProtocol: 1, serverId: SRV_A, serverName: 'A', dshVersion: '0.4.0-alpha.1', fingerprints: {} },
    openStream(namespace, method, _args, signal) {
      if (namespace === 'workspace' && method === 'follow') {
        wsOpens += 1
        const q = wsOpens === 1 ? wsA1 : wsA2
        signal?.addEventListener('abort', () => q.end(), { once: true })
        return q.iterable
      }
      return makeAsyncQueue().iterable
    },
  })
  const entries = [{ entryId: 'ea', serverId: SRV_A, serverName: 'A', serverUrl: 'http://10.0.0.1:3080', client: clientA }]
  const pool = fakePool(entries)
  const historyCache = createSessionHistoryCache()
  const handle = installIntercept({ raw: rawGateway, pool, historyCache, prewarm: false })
  t.after(() => {
    localWs.end(); wsA1.end(); wsA2.end(); handle.uninstall()
  })

  const wsFrames = []
  drainStream((await rawGateway.openWireStream('workspace/follow', { args: {} }))[Symbol.asyncIterator](), wsFrames)
  localWs.push({ type: 'baseline', value: { items: [], archivedSessionIds: [], pinnedSessionIds: [] } })
  wsA1.push({ type: 'baseline', value: { items: [{ workspaceId: 'w1', title: 'W1', sessionIds: ['s1'] }], archivedSessionIds: [], pinnedSessionIds: [] } })
  await waitFor(() => wsFrames.some((f) => f.type === 'upsert' && f.workspace?.workspaceId === toVirtual(SRV_A, 'w1')), 'w1 upsert')

  historyCache.putSnapshot(SRV_A, 's1', {
    type: 'snapshot',
    header: { id: 's1', cwd: '/repo/w1' },
    cursor: 1,
    records: [],
    hasMore: false,
  }, 'visited')

  pool.unpair('ea')
  handle.notePoolEvent({ transientOfflineServerId: SRV_A })

  const offlineIter = (await rawGateway.openWireStream('session/follow', {
    args: { request: { address: { kind: 'session', sessionId: toVirtual(SRV_A, 's1') } } },
  }))[Symbol.asyncIterator]()

  entries.push({ entryId: 'ea', serverId: SRV_A, serverName: 'A', serverUrl: 'http://10.0.0.1:3080', client: clientA })
  wsA2.push({ type: 'baseline', value: { items: [], archivedSessionIds: [], pinnedSessionIds: [] } })
  handle.notePoolEvent()
  await waitFor(() => wsFrames.some((f) => f.type === 'remove' && f.workspaceId === toVirtual(SRV_A, 'w1')), 'w1 removed while offline stream unopened')

  const first = await offlineIter.next()
  assert.equal(first.done, true, 'offline cached follow must not yield stale snapshot after workspace removal')
})

test('MF-4: prewarm cancels in-flight fetch and drops late snapshot on replace frame dropping workspace (single-relay and pool)', async (t) => {
  const { installIntercept } = await loadIntercept()
  const { createSessionHistoryCache } = await loadHistoryCache()
  const { toVirtual } = await loadVirtualId()

  for (const mode of ['single-relay', 'pool']) {
    const localWs = makeAsyncQueue()
    const remoteWs = makeAsyncQueue()
    const pendingP = makeDeferred()
    let pSignal
    let pFetchCount = 0
    const rawGateway = {
      async openWireStream(endpoint) {
        if (endpoint === 'workspace/follow') return localWs.iterable
        return makeAsyncQueue().iterable
      },
      async dispatchRpc(endpoint) {
        if (endpoint === 'session/list') return { ok: true, value: { items: [] } }
        return { ok: true, value: undefined }
      },
    }
    const client = fakeRelay({
      state: 'online',
      handshakeInfo: { relayProtocol: 1, serverId: SRV_A, serverName: 'A', dshVersion: '0.4.0-alpha.1', fingerprints: {} },
      invoke(namespace, method) {
        if (namespace === 'session' && method === 'list') {
          return Promise.resolve({
            items: [
              { sessionId: 'p', cwd: '/repo/w1', updatedAt: 100 },
              { sessionId: 's2', cwd: '/repo/w2', updatedAt: 50 },
            ],
          })
        }
        return Promise.resolve({})
      },
      openStream(namespace, method) {
        if (namespace === 'workspace' && method === 'follow') return remoteWs.iterable
        return makeAsyncQueue().iterable
      },
      fetchSessionSnapshot(params, signal) {
        if (params?.address?.sessionId === 'p') {
          pFetchCount += 1
          pSignal = signal
          return pendingP.promise
        }
        return Promise.resolve({
          ok: true,
          mode: 'full',
          snapshot: { type: 'snapshot', header: { id: params.address.sessionId, cwd: '/repo/w2' }, cursor: 0, records: [], hasMore: false },
        })
      },
    })
    const historyCache = createSessionHistoryCache()
    const handle = installIntercept(
      mode === 'pool'
        ? {
            raw: rawGateway,
            pool: fakePool([{ entryId: 'e1', serverId: SRV_A, serverName: 'A', serverUrl: 'http://10.0.0.1:3080', client }]),
            historyCache,
            prewarm: {},
          }
        : { raw: rawGateway, relay: client, getServerId: () => SRV_A, historyCache, prewarm: {} },
    )
    t.after(() => {
      localWs.end(); remoteWs.end(); handle.uninstall()
    })

    const wsFrames = []
    drainStream((await rawGateway.openWireStream('workspace/follow', { args: {} }))[Symbol.asyncIterator](), wsFrames)
    localWs.push({ type: 'baseline', value: { items: [], archivedSessionIds: [], pinnedSessionIds: [] } })
    remoteWs.push({
      type: 'baseline',
      value: {
        items: [
          { workspaceId: 'w1', title: 'W1', sessionIds: ['p'] },
          { workspaceId: 'w2', title: 'W2', sessionIds: ['s2'] },
        ],
        archivedSessionIds: [],
        pinnedSessionIds: [],
      },
    })
    await waitFor(() => wsFrames.some((f) => f.type === 'upsert' && f.workspace?.workspaceId === toVirtual(SRV_A, 'w1')), `${mode} w1 upsert`)

    await rawGateway.dispatchRpc('session/list', { args: { _request: {} } })
    await waitFor(() => pFetchCount === 1 && pSignal !== undefined, `${mode} prewarm fetch p started`)

    remoteWs.push({
      type: 'replace',
      value: {
        items: [{ workspaceId: 'w2', title: 'W2', sessionIds: ['s2'] }],
        archivedSessionIds: [],
        pinnedSessionIds: [],
      },
    })
    await waitFor(() => wsFrames.some((f) => f.type === 'remove' && f.workspaceId === toVirtual(SRV_A, 'w1')), `${mode} replace remove emitted`)
    assert.equal(pSignal.aborted, true, `${mode} prewarm signal must abort on replace dropping w1/p`)

    pendingP.resolve({
      ok: true,
      mode: 'full',
      snapshot: { type: 'snapshot', header: { id: 'p', cwd: '/repo/w1' }, cursor: 1, records: [], hasMore: false },
    })
    // Negative-assertion settle window: ensure aborted prewarm does not populate historyCache.
    await new Promise((resolve) => setTimeout(resolve, 20))
    assert.equal(historyCache.getSnapshot(SRV_A, 'p'), undefined, `${mode} late prewarm snapshot must not populate historyCache`)
    handle.uninstall()
  }
})

test('MF-fix-1: ordinary fork carrying parentSession (without subagent/side origin) survives parent workspace deletion', async (t) => {
  const { installIntercept } = await loadIntercept()
  const { createSessionHistoryCache } = await loadHistoryCache()
  const { toVirtual } = await loadVirtualId()

  for (const mode of ['single-relay', 'pool']) {
    const localWs = makeAsyncQueue()
    const remoteWs = makeAsyncQueue()
    const followFork = makeAsyncQueue()
    let capturedSignal
    const rawGateway = {
      async openWireStream(endpoint) {
        if (endpoint === 'workspace/follow') return localWs.iterable
        return makeAsyncQueue().iterable
      },
      async dispatchRpc() {
        return { ok: true, value: undefined }
      },
    }
    const client = fakeRelay({
      state: 'online',
      handshakeInfo: { relayProtocol: 1, serverId: SRV_A, serverName: 'A', dshVersion: '0.4.0-alpha.1', fingerprints: {} },
      openStream(namespace, method, args, signal) {
        if (namespace === 'workspace' && method === 'follow') return remoteWs.iterable
        if (namespace === 'session' && method === 'follow' && args?.request?.address?.sessionId === 'c') {
          capturedSignal = signal
          return followFork.iterable
        }
        return makeAsyncQueue().iterable
      },
    })
    const historyCache = createSessionHistoryCache()
    const handle = installIntercept(
      mode === 'pool'
        ? {
            raw: rawGateway,
            pool: fakePool([{ entryId: 'e1', serverId: SRV_A, serverName: 'A', serverUrl: 'http://10.0.0.1:3080', client }]),
            historyCache,
            prewarm: false,
          }
        : { raw: rawGateway, relay: client, getServerId: () => SRV_A, historyCache, prewarm: false },
    )
    t.after(() => {
      localWs.end(); remoteWs.end(); followFork.end(); handle.uninstall()
    })

    const wsFrames = []
    drainStream((await rawGateway.openWireStream('workspace/follow', { args: {} }))[Symbol.asyncIterator](), wsFrames)
    localWs.push({ type: 'baseline', value: { items: [], archivedSessionIds: [], pinnedSessionIds: [] } })
    remoteWs.push({
      type: 'baseline',
      value: {
        items: [
          { workspaceId: 'w1', title: 'W1', sessionIds: ['p'] },
          { workspaceId: 'w2', title: 'W2', sessionIds: ['c'] },
        ],
        archivedSessionIds: [],
        pinnedSessionIds: [],
      },
    })
    await waitFor(() => wsFrames.some((f) => f.type === 'upsert' && f.workspace?.workspaceId === toVirtual(SRV_A, 'w1')), `${mode} w1 upsert`)

    const followIter = (await rawGateway.openWireStream('session/follow', {
      args: { request: { address: { kind: 'session', sessionId: toVirtual(SRV_A, 'c') } } },
    }))[Symbol.asyncIterator]()
    const firstPromise = followIter.next()
    await waitFor(() => capturedSignal !== undefined, `${mode} fork follow opened`)

    remoteWs.push({ type: 'remove', workspaceId: 'w1' })
    await waitFor(() => wsFrames.some((f) => f.type === 'remove' && f.workspaceId === toVirtual(SRV_A, 'w1')), `${mode} w1 remove`)
    assert.equal(capturedSignal.aborted, false, `${mode} ordinary fork signal must not abort when source parent workspace is deleted`)

    followFork.push({
      type: 'snapshot',
      header: { id: 'c', parentSession: 'p', isSeeded: true, cwd: '/repo/w2' },
      cursor: 1,
      records: [],
      hasMore: false,
    })
    const first = await firstPromise
    assert.equal(first.done, false, `${mode} ordinary fork first frame must still be yielded`)
    assert.equal(first.value?.type, 'snapshot')
    assert.equal(first.value?.header?.id, toVirtual(SRV_A, 'c'))
    assert.ok(historyCache.getSnapshot(SRV_A, 'c') !== undefined, `${mode} ordinary fork must stay cached in historyCache`)
    assert.deepEqual(handle.resolveRemoteFileScope('/repo/w2/a.png'), { serverId: SRV_A, sessionId: 'c' })

    followFork.push({ type: 'event', event: { seq: 2, kind: 'assistant', text: 'still alive' } })
    const second = await followIter.next()
    assert.equal(second.done, false, `${mode} ordinary fork must stay alive after parent workspace deletion`)
    assert.equal(second.value?.event?.seq, 2)
    handle.uninstall()
  }
})

test('MF-fix-2: deleting parent workspace clears attached subagent cwd entry from remoteSessionCwds (single-relay and pool, mixed and both-virtual)', async (t) => {
  const { installIntercept } = await loadIntercept()
  const { createSessionHistoryCache } = await loadHistoryCache()
  const { toVirtual } = await loadVirtualId()

  for (const mode of ['single-relay', 'pool']) {
    for (const shape of ['mixed', 'both-virtual']) {
      const localWs = makeAsyncQueue()
      const remoteWs = makeAsyncQueue()
      const followSub = makeAsyncQueue()
      const rawGateway = {
        async openWireStream(endpoint) {
          if (endpoint === 'workspace/follow') return localWs.iterable
          return makeAsyncQueue().iterable
        },
        async dispatchRpc() {
          return { ok: true, value: undefined }
        },
      }
      const client = fakeRelay({
        state: 'online',
        handshakeInfo: { relayProtocol: 1, serverId: SRV_A, serverName: 'A', dshVersion: '0.4.0-alpha.1', fingerprints: {} },
        openStream(namespace, method, args) {
          if (namespace === 'workspace' && method === 'follow') return remoteWs.iterable
          if (namespace === 'session' && method === 'follow' && args?.request?.address?.kind === 'subagent') {
            return followSub.iterable
          }
          return makeAsyncQueue().iterable
        },
      })
      const historyCache = createSessionHistoryCache()
      const handle = installIntercept(
        mode === 'pool'
          ? {
              raw: rawGateway,
              pool: fakePool([{ entryId: 'e1', serverId: SRV_A, serverName: 'A', serverUrl: 'http://10.0.0.1:3080', client }]),
              historyCache,
              prewarm: false,
            }
          : { raw: rawGateway, relay: client, getServerId: () => SRV_A, historyCache, prewarm: false },
      )
      t.after(() => {
        localWs.end(); remoteWs.end(); followSub.end(); handle.uninstall()
      })

      const wsFrames = []
      drainStream((await rawGateway.openWireStream('workspace/follow', { args: {} }))[Symbol.asyncIterator](), wsFrames)
      localWs.push({ type: 'baseline', value: { items: [], archivedSessionIds: [], pinnedSessionIds: [] } })
      remoteWs.push({
        type: 'baseline',
        value: { items: [{ workspaceId: 'w1', title: 'W1', sessionIds: ['p'] }], archivedSessionIds: [], pinnedSessionIds: [] },
      })
      await waitFor(() => wsFrames.some((f) => f.type === 'upsert' && f.workspace?.workspaceId === toVirtual(SRV_A, 'w1')), `${mode}/${shape} w1 upsert`)

      const address = {
        kind: 'subagent',
        parentSessionId: shape === 'both-virtual' ? toVirtual(SRV_A, 'p') : 'p',
        childSessionId: toVirtual(SRV_A, 'c'),
      }
      const followIter = (await rawGateway.openWireStream('session/follow', { args: { request: { address } } }))[Symbol.asyncIterator]()
      followSub.push({
        type: 'snapshot',
        header: { id: 'c', origin: 'subagent', parentSession: 'p', cwd: '/repo/w1' },
        cursor: 1,
        records: [],
        hasMore: false,
      })
      const first = await followIter.next()
      assert.equal(first.done, false)
      assert.deepEqual(handle.resolveRemoteFileScope('/repo/w1/a.png'), { serverId: SRV_A, sessionId: 'c' }, `${mode}/${shape} scope must resolve to child before delete`)

      remoteWs.push({ type: 'remove', workspaceId: 'w1' })
      await waitFor(() => wsFrames.some((f) => f.type === 'remove' && f.workspaceId === toVirtual(SRV_A, 'w1')), `${mode}/${shape} w1 remove`)
      assert.equal(handle.resolveRemoteFileScope('/repo/w1/a.png'), undefined, `${mode}/${shape} attached child cwd must be cleared when parent workspace is deleted`)
      handle.uninstall()
    }
  }
})

test('MF-fix-3: header-only sidechat opened by plain session id aborts upstream and drops delta seq 3 when parent workspace is deleted', async (t) => {
  const { installIntercept } = await loadIntercept()
  const { createSessionHistoryCache } = await loadHistoryCache()
  const { toVirtual } = await loadVirtualId()

  for (const mode of ['single-relay', 'pool']) {
    for (const headerSource of ['cached', 'delta']) {
      const localWs = makeAsyncQueue()
      const remoteWs = makeAsyncQueue()
      const followSide = makeAsyncQueue()
      let capturedSignal
      const rawGateway = {
        async openWireStream(endpoint) {
          if (endpoint === 'workspace/follow') return localWs.iterable
          return makeAsyncQueue().iterable
        },
        async dispatchRpc() {
          return { ok: true, value: undefined }
        },
      }
      const client = fakeRelay({
        state: 'online',
        handshakeInfo: { relayProtocol: 1, serverId: SRV_A, serverName: 'A', dshVersion: '0.4.0-alpha.1', fingerprints: {} },
        openStream(namespace, method, args, signal) {
          if (namespace === 'workspace' && method === 'follow') return remoteWs.iterable
          if (namespace === 'session' && method === 'follow' && args?.request?.address?.sessionId === 'side1') {
            capturedSignal = signal
            return followSide.iterable
          }
          return makeAsyncQueue().iterable
        },
      })
      const historyCache = createSessionHistoryCache()
      historyCache.putSnapshot(SRV_A, 'side1', {
        type: 'snapshot',
        header: headerSource === 'cached'
          ? { id: 'side1', origin: 'side', parentSession: 'p', cwd: '/repo/w1' }
          : { id: 'side1', cwd: '/repo/w1' },
        cursor: 1,
        records: [{ type: 'event', event: { seq: 1, kind: 'user', text: 'hi' } }],
        hasMore: false,
        projections: {},
      }, 'visited')

      const handle = installIntercept(
        mode === 'pool'
          ? {
              raw: rawGateway,
              pool: fakePool([{ entryId: 'e1', serverId: SRV_A, serverName: 'A', serverUrl: 'http://10.0.0.1:3080', client }]),
              historyCache,
              prewarm: false,
            }
          : { raw: rawGateway, relay: client, getServerId: () => SRV_A, historyCache, prewarm: false },
      )
      t.after(() => {
        localWs.end(); remoteWs.end(); followSide.end(); handle.uninstall()
      })

      const wsFrames = []
      drainStream((await rawGateway.openWireStream('workspace/follow', { args: {} }))[Symbol.asyncIterator](), wsFrames)
      localWs.push({ type: 'baseline', value: { items: [], archivedSessionIds: [], pinnedSessionIds: [] } })
      remoteWs.push({
        type: 'baseline',
        value: { items: [{ workspaceId: 'w1', title: 'W1', sessionIds: ['p'] }], archivedSessionIds: [], pinnedSessionIds: [] },
      })
      await waitFor(() => wsFrames.some((f) => f.type === 'upsert' && f.workspace?.workspaceId === toVirtual(SRV_A, 'w1')), `${mode}/${headerSource} w1 upsert`)

      const followIter = (await rawGateway.openWireStream('session/follow', {
        args: { request: { address: { kind: 'session', sessionId: toVirtual(SRV_A, 'side1') } } },
      }))[Symbol.asyncIterator]()
      const cachedStep = await followIter.next()
      assert.equal(cachedStep.value?.type, 'snapshot')

      followSide.push({
        type: 'snapshot-sync',
        mode: 'delta',
        baseCursor: 1,
        cursor: 3,
        ...(headerSource === 'delta' ? { header: { id: 'side1', origin: 'side', parentSession: 'p', cwd: '/repo/w1' } } : {}),
        records: [
          { type: 'event', event: { seq: 2, kind: 'assistant', text: 'd1' } },
          { type: 'event', event: { seq: 3, kind: 'assistant', text: 'd2' } },
        ],
        hasMore: false,
        projections: {},
      })
      const delta1 = await followIter.next()
      assert.equal(delta1.done, false)
      assert.equal(delta1.value?.event?.seq, 2)
      assert.equal(capturedSignal.aborted, false)

      remoteWs.push({ type: 'remove', workspaceId: 'w1' })
      await waitFor(() => wsFrames.some((f) => f.type === 'remove' && f.workspaceId === toVirtual(SRV_A, 'w1')), `${mode}/${headerSource} w1 remove`)
      assert.equal(capturedSignal.aborted, true, `${mode}/${headerSource} header-only sidechat upstream must abort on parent workspace deletion`)

      const delta2 = await followIter.next()
      assert.equal(delta2.done, true, `${mode}/${headerSource} delta seq 3 must not be yielded after parent workspace deletion`)
      handle.uninstall()
    }
  }
})

test('MF-fix-4: pool runStatusSync drains queued statusPending sync after discarding stale pre-revocation batch', async (t) => {
  const { installIntercept } = await loadIntercept()
  const { toVirtual } = await loadVirtualId()

  const localEvents = makeAsyncQueue()
  const remoteEvents = makeAsyncQueue()
  const listCalls = []
  const subscribers = new Set()
  const rawGateway = {
    async openWireStream(endpoint) {
      if (endpoint === '$events') return localEvents.iterable
      return makeAsyncQueue().iterable
    },
    async dispatchRpc() {
      return { ok: true, value: undefined }
    },
  }
  const client = fakeRelay({
    state: 'online',
    handshakeInfo: { relayProtocol: 1, serverId: SRV_A, serverName: 'A', dshVersion: '0.4.0-alpha.1', fingerprints: {} },
    subscribe(fn) {
      subscribers.add(fn)
      return () => { subscribers.delete(fn) }
    },
    invoke(namespace, method) {
      if (namespace === 'session' && method === 'list') {
        const d = makeDeferred()
        listCalls.push(d)
        return d.promise
      }
      return Promise.resolve({})
    },
    openStream(namespace, method) {
      if (namespace === '$zr' && method === 'events') return remoteEvents.iterable
      return makeAsyncQueue().iterable
    },
  })
  const setState = (next) => {
    client.state = next
    for (const fn of [...subscribers]) fn(next)
  }
  const pool = fakePool([{ entryId: 'e1', serverId: SRV_A, serverName: 'A', serverUrl: 'http://10.0.0.1:3080', client }])
  const handle = installIntercept({ raw: rawGateway, pool, prewarm: false })
  t.after(() => {
    localEvents.end(); remoteEvents.end(); handle.uninstall()
  })

  const eventFrames = []
  drainStream((await rawGateway.openWireStream('$events', { args: {} }))[Symbol.asyncIterator](), eventFrames)
  localEvents.push({ type: 'emit', event: 'local/ready', args: [] })
  await waitFor(() => listCalls.length >= 1, 'initial pool session/list status sync started')
  // Coalesce window: allow any concurrent sync call in the initial batch to enqueue.
  await new Promise((resolve) => setTimeout(resolve, 10))
  const staleBatchCount = listCalls.length

  setState('revoked')
  setState('connecting')
  setState('online')

  for (let i = 0; i < staleBatchCount; i += 1) {
    listCalls[i].resolve({ items: [{ sessionId: 's1', title: 'S1', running: true }] })
  }

  await waitFor(() => listCalls.length > staleBatchCount, 'queued fresh session/list sync started after stale discard')
  // Coalesce window: allow any concurrent fresh sync call in the batch to enqueue.
  await new Promise((resolve) => setTimeout(resolve, 10))
  for (let i = staleBatchCount; i < listCalls.length; i += 1) {
    listCalls[i].resolve({ items: [{ sessionId: 's1', title: 'S1', running: false }] })
  }

  const targetVirtual = toVirtual(SRV_A, 's1')
  await waitFor(
    () => eventFrames.some((f) => f.type === 'emit' && f.event === 'api-session/status' && f.args?.[0] === targetVirtual && f.args?.[1] === false),
    'fresh api-session/status running: false emitted',
  )
  assert.equal(
    eventFrames.some((f) => f.type === 'emit' && f.event === 'api-session/status' && f.args?.[0] === targetVirtual && f.args?.[1] === true),
    false,
    'stale running: true status must be discarded',
  )
})

test('MF-R1: delta-learned attached parent link persists after follow ends and purges child cwd and historyCache on parent delete', async (t) => {
  const { installIntercept } = await loadIntercept()
  const { createSessionHistoryCache } = await loadHistoryCache()
  const { toVirtual } = await loadVirtualId()

  for (const mode of ['single-relay', 'pool']) {
    const localWs = makeAsyncQueue()
    const remoteWs = makeAsyncQueue()
    const followSide = makeAsyncQueue()
    const rawGateway = {
      async openWireStream(endpoint) {
        if (endpoint === 'workspace/follow') return localWs.iterable
        return makeAsyncQueue().iterable
      },
      async dispatchRpc() {
        return { ok: true, value: undefined }
      },
    }
    const client = fakeRelay({
      state: 'online',
      handshakeInfo: { relayProtocol: 1, serverId: SRV_A, serverName: 'A', dshVersion: '0.4.0-alpha.1', fingerprints: {} },
      openStream(namespace, method, args) {
        if (namespace === 'workspace' && method === 'follow') return remoteWs.iterable
        if (namespace === 'session' && method === 'follow' && args?.request?.address?.sessionId === 'side1') {
          return followSide.iterable
        }
        return makeAsyncQueue().iterable
      },
    })
    const historyCache = createSessionHistoryCache()
    historyCache.putSnapshot(SRV_A, 'side1', {
      type: 'snapshot',
      header: { id: 'side1', cwd: '/repo/w1' },
      cursor: 1,
      records: [{ type: 'event', event: { seq: 1, kind: 'user', text: 'hi' } }],
      hasMore: false,
      projections: {},
    }, 'visited')

    const handle = installIntercept(
      mode === 'pool'
        ? {
            raw: rawGateway,
            pool: fakePool([{ entryId: 'e1', serverId: SRV_A, serverName: 'A', serverUrl: 'http://10.0.0.1:3080', client }]),
            historyCache,
            prewarm: false,
          }
        : { raw: rawGateway, relay: client, getServerId: () => SRV_A, historyCache, prewarm: false },
    )
    t.after(() => {
      localWs.end(); remoteWs.end(); followSide.end(); handle.uninstall()
    })

    const wsFrames = []
    drainStream((await rawGateway.openWireStream('workspace/follow', { args: {} }))[Symbol.asyncIterator](), wsFrames)
    localWs.push({ type: 'baseline', value: { items: [], archivedSessionIds: [], pinnedSessionIds: [] } })
    remoteWs.push({
      type: 'baseline',
      value: { items: [{ workspaceId: 'w1', title: 'W1', sessionIds: ['p'] }], archivedSessionIds: [], pinnedSessionIds: [] },
    })
    await waitFor(() => wsFrames.some((f) => f.type === 'upsert' && f.workspace?.workspaceId === toVirtual(SRV_A, 'w1')), `${mode} w1 upsert`)

    const followIter = (await rawGateway.openWireStream('session/follow', {
      args: { request: { address: { kind: 'session', sessionId: toVirtual(SRV_A, 'side1') } } },
    }))[Symbol.asyncIterator]()
    const cachedStep = await followIter.next()
    assert.equal(cachedStep.value?.type, 'snapshot')
    assert.deepEqual(handle.resolveRemoteFileScope('/repo/w1/a.png'), { serverId: SRV_A, sessionId: 'side1' })

    followSide.push({
      type: 'snapshot-sync',
      mode: 'delta',
      baseCursor: 1,
      cursor: 2,
      header: { id: 'side1', origin: 'side', parentSession: 'p' },
      records: [{ type: 'event', event: { seq: 2, kind: 'assistant', text: 'd1' } }],
      hasMore: false,
      projections: {},
    })
    const deltaStep = await followIter.next()
    assert.equal(deltaStep.done, false)
    assert.equal(deltaStep.value?.event?.seq, 2)

    followSide.end()
    const endStep = await followIter.next()
    assert.equal(endStep.done, true)
    assert.deepEqual(handle.resolveRemoteFileScope('/repo/w1/a.png'), { serverId: SRV_A, sessionId: 'side1' })
    assert.notEqual(historyCache.getSnapshot(SRV_A, 'side1'), undefined)

    remoteWs.push({ type: 'remove', workspaceId: 'w1' })
    await waitFor(() => wsFrames.some((f) => f.type === 'remove' && f.workspaceId === toVirtual(SRV_A, 'w1')), `${mode} w1 remove`)

    assert.equal(handle.resolveRemoteFileScope('/repo/w1/a.png'), undefined, `${mode} side1 cwd must be purged after follow ended and parent workspace deleted`)
    assert.equal(historyCache.getSnapshot(SRV_A, 'side1'), undefined, `${mode} side1 historyCache must be purged after follow ended and parent workspace deleted`)
    handle.uninstall()
  }
})

test('MF-R2: deleting parent workspace recursively purges multi-level attached child chain (p -> c1 -> c2 -> c3)', async (t) => {
  const { installIntercept } = await loadIntercept()
  const { createSessionHistoryCache } = await loadHistoryCache()
  const { toVirtual } = await loadVirtualId()

  for (const mode of ['single-relay', 'pool']) {
    const localWs = makeAsyncQueue()
    const remoteWs = makeAsyncQueue()
    const followQueues = {
      c1: makeAsyncQueue(),
      c2: makeAsyncQueue(),
      c3: makeAsyncQueue(),
    }
    const signals = {}
    const rawGateway = {
      async openWireStream(endpoint) {
        if (endpoint === 'workspace/follow') return localWs.iterable
        return makeAsyncQueue().iterable
      },
      async dispatchRpc() {
        return { ok: true, value: undefined }
      },
    }
    const client = fakeRelay({
      state: 'online',
      handshakeInfo: { relayProtocol: 1, serverId: SRV_A, serverName: 'A', dshVersion: '0.4.0-alpha.1', fingerprints: {} },
      openStream(namespace, method, args, signal) {
        if (namespace === 'workspace' && method === 'follow') return remoteWs.iterable
        const sid = args?.request?.address?.sessionId
        if (namespace === 'session' && method === 'follow' && sid in followQueues) {
          signals[sid] = signal
          return followQueues[sid].iterable
        }
        return makeAsyncQueue().iterable
      },
    })
    const historyCache = createSessionHistoryCache()
    historyCache.putSnapshot(SRV_A, 'c1', {
      type: 'snapshot',
      header: { id: 'c1', cwd: '/repo/w1-c1' },
      cursor: 1,
      records: [{ type: 'event', event: { seq: 1, kind: 'user', text: 'c1' } }],
      hasMore: false,
      projections: {},
    }, 'visited')
    historyCache.putSnapshot(SRV_A, 'c2', {
      type: 'snapshot',
      header: { id: 'c2', origin: 'side', parentSession: 'c1', cwd: '/repo/w1-c2' },
      cursor: 1,
      records: [{ type: 'event', event: { seq: 1, kind: 'user', text: 'c2' } }],
      hasMore: false,
      projections: {},
    }, 'visited')
    historyCache.putSnapshot(SRV_A, 'c3', {
      type: 'snapshot',
      header: { id: 'c3', origin: 'subagent', parentSession: 'c2', cwd: '/repo/w1-c3' },
      cursor: 1,
      records: [{ type: 'event', event: { seq: 1, kind: 'user', text: 'c3' } }],
      hasMore: false,
      projections: {},
    }, 'visited')

    const handle = installIntercept(
      mode === 'pool'
        ? {
            raw: rawGateway,
            pool: fakePool([{ entryId: 'e1', serverId: SRV_A, serverName: 'A', serverUrl: 'http://10.0.0.1:3080', client }]),
            historyCache,
            prewarm: false,
          }
        : { raw: rawGateway, relay: client, getServerId: () => SRV_A, historyCache, prewarm: false },
    )
    t.after(() => {
      localWs.end(); remoteWs.end(); followQueues.c1.end(); followQueues.c2.end(); followQueues.c3.end(); handle.uninstall()
    })

    const wsFrames = []
    drainStream((await rawGateway.openWireStream('workspace/follow', { args: {} }))[Symbol.asyncIterator](), wsFrames)
    localWs.push({ type: 'baseline', value: { items: [], archivedSessionIds: [], pinnedSessionIds: [] } })
    remoteWs.push({
      type: 'baseline',
      value: { items: [{ workspaceId: 'w1', title: 'W1', sessionIds: ['p'] }], archivedSessionIds: [], pinnedSessionIds: [] },
    })
    await waitFor(() => wsFrames.some((f) => f.type === 'upsert' && f.workspace?.workspaceId === toVirtual(SRV_A, 'w1')), `${mode} w1 upsert`)

    const c1Iter = (await rawGateway.openWireStream('session/follow', {
      args: { request: { address: { kind: 'session', sessionId: toVirtual(SRV_A, 'c1') } } },
    }))[Symbol.asyncIterator]()
    assert.equal((await c1Iter.next()).value?.type, 'snapshot')
    followQueues.c1.push({
      type: 'snapshot-sync',
      mode: 'delta',
      baseCursor: 1,
      cursor: 2,
      header: { id: 'c1', origin: 'side', parentSession: 'p' },
      records: [{ type: 'event', event: { seq: 2, kind: 'assistant', text: 'c1-d' } }],
      hasMore: false,
      projections: {},
    })
    assert.equal((await c1Iter.next()).value?.event?.seq, 2)
    followQueues.c1.end()
    assert.equal((await c1Iter.next()).done, true)

    const c2Iter = (await rawGateway.openWireStream('session/follow', {
      args: { request: { address: { kind: 'session', sessionId: toVirtual(SRV_A, 'c2') } } },
    }))[Symbol.asyncIterator]()
    assert.equal((await c2Iter.next()).value?.type, 'snapshot')
    followQueues.c2.push({
      type: 'snapshot-sync',
      mode: 'unchanged',
      cursor: 1,
      header: { id: 'c2', origin: 'side', parentSession: 'c1', cwd: '/repo/w1-c2' },
      hasMore: false,
      projections: {},
    })
    followQueues.c2.end()
    assert.equal((await c2Iter.next()).done, true)

    const c3Iter = (await rawGateway.openWireStream('session/follow', {
      args: { request: { address: { kind: 'session', sessionId: toVirtual(SRV_A, 'c3') } } },
    }))[Symbol.asyncIterator]()
    assert.equal((await c3Iter.next()).value?.type, 'snapshot')
    followQueues.c3.push({
      type: 'snapshot-sync',
      mode: 'delta',
      baseCursor: 1,
      cursor: 3,
      records: [
        { type: 'event', event: { seq: 2, kind: 'assistant', text: 'c3-d1' } },
        { type: 'event', event: { seq: 3, kind: 'assistant', text: 'c3-d2' } },
      ],
      hasMore: false,
      projections: {},
    })
    assert.equal((await c3Iter.next()).value?.event?.seq, 2)
    assert.equal(signals.c3.aborted, false)

    for (const id of ['c1', 'c2', 'c3']) {
      assert.deepEqual(handle.resolveRemoteFileScope(`/repo/w1-${id}/a.png`), { serverId: SRV_A, sessionId: id }, `${mode} ${id} scope before delete`)
      assert.notEqual(historyCache.getSnapshot(SRV_A, id), undefined, `${mode} ${id} historyCache before delete`)
    }

    remoteWs.push({ type: 'remove', workspaceId: 'w1' })
    await waitFor(() => wsFrames.some((f) => f.type === 'remove' && f.workspaceId === toVirtual(SRV_A, 'w1')), `${mode} w1 remove`)

    assert.equal(signals.c3.aborted, true, `${mode} active leaf follow c3 must abort on parent workspace deletion`)
    assert.equal((await c3Iter.next()).done, true, `${mode} c3 delta seq 3 must not yield after parent workspace deletion`)
    for (const id of ['c1', 'c2', 'c3']) {
      assert.equal(handle.resolveRemoteFileScope(`/repo/w1-${id}/a.png`), undefined, `${mode} ${id} cwd must be purged`)
      assert.equal(historyCache.getSnapshot(SRV_A, id), undefined, `${mode} ${id} historyCache must be purged`)
    }
    handle.uninstall()
  }
})

test('R5 MF-1 & MF-6: purgeRemovedServer aborts active follows, blocks late frames, and clears server state across re-pair', async (t) => {
  const { installIntercept } = await loadIntercept()
  const { createSessionHistoryCache } = await loadHistoryCache()
  const { toVirtual } = await loadVirtualId()

  for (const swr of [false, true]) {
    const localWs = makeAsyncQueue()
    const localEvents = makeAsyncQueue()
    const wsA = makeAsyncQueue()
    const eventsA = makeAsyncQueue()
    const followQueue = makeAsyncQueue()
    let followSignal
    let listImpl = () => Promise.resolve({ items: [] })
    const rawGateway = {
      async openWireStream(endpoint) {
        if (endpoint === 'workspace/follow') return localWs.iterable
        if (endpoint === '$events') return localEvents.iterable
        return makeAsyncQueue().iterable
      },
      async dispatchRpc() {
        return { ok: true, value: undefined }
      },
    }
    const clientA = fakeRelay({
      state: 'online',
      handshakeInfo: { relayProtocol: 1, serverId: SRV_A, serverName: 'A', dshVersion: '0.4.0-alpha.1', fingerprints: {} },
      invoke(namespace, method) {
        if (namespace === 'session' && method === 'list') return listImpl()
        return Promise.resolve({})
      },
      openStream(namespace, method, args, signal) {
        if (namespace === 'workspace' && method === 'follow') return wsA.iterable
        if (namespace === '$zr' && method === 'events') return eventsA.iterable
        if (namespace === 'session' && method === 'follow' && args?.request?.address?.sessionId === 's1') {
          followSignal = signal
          return followQueue.iterable
        }
        return makeAsyncQueue().iterable
      },
    })
    const historyCache = createSessionHistoryCache()
    if (swr) {
      historyCache.putSnapshot(SRV_A, 's1', {
        type: 'snapshot',
        header: { id: 's1', cwd: '/repo/a-s1' },
        cursor: 1,
        records: [{ type: 'event', event: { seq: 1, kind: 'user', text: 'hi' } }],
        hasMore: false,
        projections: {},
      }, 'visited')
    }
    const poolEntries = [{ entryId: 'ea', serverId: SRV_A, serverName: 'A', serverUrl: 'http://10.0.0.1:3080', client: clientA }]
    const pool = fakePool(poolEntries)
    const handle = installIntercept({ raw: rawGateway, pool, historyCache, prewarm: false })
    t.after(() => {
      localWs.end(); localEvents.end(); wsA.end(); eventsA.end(); followQueue.end(); handle.uninstall()
    })

    const wsFrames = []
    const eventFrames = []
    drainStream((await rawGateway.openWireStream('workspace/follow', { args: {} }))[Symbol.asyncIterator](), wsFrames)
    drainStream((await rawGateway.openWireStream('$events', { args: {} }))[Symbol.asyncIterator](), eventFrames)
    localWs.push({ type: 'baseline', value: { items: [], archivedSessionIds: [], pinnedSessionIds: [] } })
    localEvents.push({ type: 'emit', event: 'local/ready', args: [] })
    wsA.push({ type: 'baseline', value: { items: [{ workspaceId: 'w1', title: 'W1', sessionIds: ['s1'] }], archivedSessionIds: [], pinnedSessionIds: [] } })
    await waitFor(() => wsFrames.some((f) => f.type === 'upsert' && f.workspace?.workspaceId === toVirtual(SRV_A, 'w1')), `swr=${swr} w1 upsert`)

    listImpl = () => Promise.resolve({ items: [{ sessionId: 'old-child', origin: 'side', parentSession: 's1' }] })
    await rawGateway.dispatchRpc('session/list', { args: { _request: {} } })
    listImpl = () => Promise.resolve({ items: [] })

    const followIter = (await rawGateway.openWireStream('session/follow', {
      args: { request: { address: { kind: 'session', sessionId: toVirtual(SRV_A, 's1') } } },
    }))[Symbol.asyncIterator]()
    if (swr) {
      assert.equal((await followIter.next()).value?.type, 'snapshot')
      followQueue.push({
        type: 'snapshot-sync',
        mode: 'delta',
        baseCursor: 1,
        cursor: 3,
        records: [
          { type: 'event', event: { seq: 2, kind: 'assistant', text: 'd1' } },
          { type: 'event', event: { seq: 3, kind: 'assistant', text: 'd2' } },
        ],
        hasMore: false,
        projections: {},
      })
      assert.equal((await followIter.next()).value?.event?.seq, 2)
    } else {
      followQueue.push({
        type: 'snapshot',
        header: { id: 's1', cwd: '/repo/a-s1' },
        cursor: 1,
        records: [{ type: 'event', event: { seq: 1, kind: 'user', text: 'hi' } }],
        hasMore: false,
        projections: {},
      })
      assert.equal((await followIter.next()).value?.type, 'snapshot')
      followQueue.push({ type: 'event', event: { seq: 3, kind: 'assistant', text: 'late' } })
    }
    assert.equal(followSignal.aborted, false)

    assert.equal(pool.unpair('ea'), true)
    handle.notePoolEvent({ removedServerId: SRV_A })

    assert.equal(followSignal.aborted, true, `swr=${swr} purgeRemovedServer must abort active follow`)
    assert.equal((await followIter.next()).done, true, `swr=${swr} late seq 3 must not yield after purgeRemovedServer`)
    assert.equal(historyCache.getSnapshot(SRV_A, 's1'), undefined, `swr=${swr} cache must stay cleared`)
    assert.equal(handle.resolveRemoteFileScope('/repo/a-s1/a.png'), undefined, `swr=${swr} cwd must stay cleared`)

    // Re-add SRV_A: stale attached link to old-child and purged seq must be cleared.
    const wsA2 = makeAsyncQueue()
    const followQueue2 = makeAsyncQueue()
    const clientA2 = fakeRelay({
      state: 'online',
      handshakeInfo: { relayProtocol: 1, serverId: SRV_A, serverName: 'A', dshVersion: '0.4.0-alpha.1', fingerprints: {} },
      invoke() { return Promise.resolve({ items: [] }) },
      openStream(namespace, method, args) {
        if (namespace === 'workspace' && method === 'follow') return wsA2.iterable
        if (namespace === 'session' && method === 'follow' && args?.request?.address?.sessionId === 's1') return followQueue2.iterable
        return makeAsyncQueue().iterable
      },
    })
    poolEntries.push({ entryId: 'ea2', serverId: SRV_A, serverName: 'A', serverUrl: 'http://10.0.0.1:3080', client: clientA2 })
    handle.notePoolEvent()
    wsA2.push({ type: 'baseline', value: { items: [{ workspaceId: 'w2', title: 'W2', sessionIds: ['s1'] }], archivedSessionIds: [], pinnedSessionIds: [] } })
    await waitFor(() => wsFrames.some((f) => f.type === 'upsert' && f.workspace?.workspaceId?.endsWith('w2')), `swr=${swr} w2 upsert`)
    eventFrames.length = 0
    wsA2.push({ type: 'remove', workspaceId: 'w2' })
    await waitFor(() => eventFrames.some((f) => f.type === 'emit' && f.event === 'api-session/removed' && f.args?.[0] === toVirtual(SRV_A, 's1')), `swr=${swr} s1 removed after re-add`)
    assert.equal(
      eventFrames.some((f) => f.type === 'emit' && f.event === 'api-session/removed' && f.args?.[0] === toVirtual(SRV_A, 'old-child')),
      false,
      `swr=${swr} cleared attachedChildrenByParent must not drag old-child after server removal`,
    )
    wsA2.end(); followQueue2.end()
    handle.uninstall()
  }

  // Single-relay unpaired clears stale attachedChildrenByParent and session state across re-pair.
  {
    const localWs = makeAsyncQueue()
    const localEvents = makeAsyncQueue()
    const remoteWs1 = makeAsyncQueue()
    const remoteWs2 = makeAsyncQueue()
    let wsOpenCount = 0
    const subscribers = new Set()
    let listItems = [{ sessionId: 'old-child', origin: 'side', parentSession: 's1' }]
    const client = fakeRelay({
      state: 'online',
      handshakeInfo: { relayProtocol: 1, serverId: SRV_A, serverName: 'A', dshVersion: '0.4.0-alpha.1', fingerprints: {} },
      subscribe(fn) { subscribers.add(fn); return () => subscribers.delete(fn) },
      invoke(namespace, method) {
        if (namespace === 'session' && method === 'list') return Promise.resolve({ items: listItems })
        return Promise.resolve({})
      },
      openStream(namespace, method) {
        if (namespace === 'workspace' && method === 'follow') {
          wsOpenCount += 1
          return wsOpenCount === 1 ? remoteWs1.iterable : remoteWs2.iterable
        }
        return makeAsyncQueue().iterable
      },
    })
    const setState = (next) => {
      client.state = next
      for (const fn of [...subscribers]) fn(next)
    }
    const rawGateway = {
      async openWireStream(endpoint) {
        if (endpoint === 'workspace/follow') return localWs.iterable
        if (endpoint === '$events') return localEvents.iterable
        return makeAsyncQueue().iterable
      },
      async dispatchRpc() { return { ok: true, value: { items: [] } } },
    }
    const handle = installIntercept({ raw: rawGateway, relay: client, getServerId: () => SRV_A, prewarm: false })
    t.after(() => { localWs.end(); localEvents.end(); remoteWs1.end(); remoteWs2.end(); handle.uninstall() })

    const wsFrames = []
    const eventFrames = []
    drainStream((await rawGateway.openWireStream('workspace/follow', { args: {} }))[Symbol.asyncIterator](), wsFrames)
    drainStream((await rawGateway.openWireStream('$events', { args: {} }))[Symbol.asyncIterator](), eventFrames)
    localWs.push({ type: 'baseline', value: { items: [], archivedSessionIds: [], pinnedSessionIds: [] } })
    localEvents.push({ type: 'emit', event: 'local/ready', args: [] })
    remoteWs1.push({ type: 'baseline', value: { items: [{ workspaceId: 'w1', title: 'W1', sessionIds: ['s1'] }], archivedSessionIds: [], pinnedSessionIds: [] } })
    await waitFor(() => wsFrames.some((f) => f.type === 'upsert' && f.workspace?.workspaceId === toVirtual(SRV_A, 'w1')), 'single w1 upsert')
    await rawGateway.dispatchRpc('session/list', { args: { _request: {} } })
    listItems = []
    setState('unpaired')
    remoteWs1.end()
    setState('online')
    await waitFor(() => wsOpenCount >= 2, 'single workspace/follow reopened after re-pair')
    remoteWs2.push({ type: 'baseline', value: { items: [{ workspaceId: 'w2', title: 'W2', sessionIds: ['s1'] }], archivedSessionIds: [], pinnedSessionIds: [] } })
    await waitFor(() => wsFrames.some((f) => f.type === 'upsert' && f.workspace?.workspaceId?.endsWith('w2')), 'single w2 upsert')
    eventFrames.length = 0
    remoteWs2.push({ type: 'remove', workspaceId: 'w2' })
    await waitFor(() => eventFrames.some((f) => f.type === 'emit' && f.event === 'api-session/removed' && f.args?.[0] === toVirtual(SRV_A, 's1')), 'single s1 removed')
    assert.equal(
      eventFrames.some((f) => f.type === 'emit' && f.event === 'api-session/removed' && f.args?.[0] === toVirtual(SRV_A, 'old-child')),
      false,
      'single-relay unpaired must clear stale attachedChildrenByParent',
    )
  }
})

test('R5 MF-2: deleting child workspace does not walk backwards along active follow to parent or sibling', async (t) => {
  const { installIntercept } = await loadIntercept()
  const { createSessionHistoryCache } = await loadHistoryCache()
  const { toVirtual } = await loadVirtualId()

  const localWs = makeAsyncQueue()
  const localEvents = makeAsyncQueue()
  const remoteWs = makeAsyncQueue()
  const pulled = { mid: false, leaf: false }
  const makeTrackedQueue = (key) => {
    const q = makeAsyncQueue()
    return {
      ...q,
      iterable: {
        [Symbol.asyncIterator]() {
          const inner = q.iterable[Symbol.asyncIterator]()
          return {
            async next() {
              const res = await inner.next()
              if (!res.done && res.value?.type === 'snapshot-sync') pulled[key] = true
              return res
            },
            return: () => inner.return(),
          }
        },
      },
    }
  }
  const queues = { mid: makeTrackedQueue('mid'), leaf: makeTrackedQueue('leaf') }
  const signals = {}
  const rawGateway = {
    async openWireStream(endpoint) {
      if (endpoint === 'workspace/follow') return localWs.iterable
      if (endpoint === '$events') return localEvents.iterable
      return makeAsyncQueue().iterable
    },
    async dispatchRpc() { return { ok: true, value: { items: [] } } },
  }
  const client = fakeRelay({
    state: 'online',
    handshakeInfo: { relayProtocol: 1, serverId: SRV_A, serverName: 'A', dshVersion: '0.4.0-alpha.1', fingerprints: {} },
    invoke(namespace, method) {
      if (namespace === 'session' && method === 'list') {
        return Promise.resolve({
          items: [
            { sessionId: 'p', cwd: '/repo/p' },
            { sessionId: 'sibling', cwd: '/repo/sibling', origin: 'side', parentSession: 'p' },
          ],
        })
      }
      return Promise.resolve({})
    },
    openStream(namespace, method, args, signal) {
      if (namespace === 'workspace' && method === 'follow') return remoteWs.iterable
      const sid = args?.request?.address?.sessionId
      if (namespace === 'session' && method === 'follow' && sid in queues) {
        signals[sid] = signal
        signal?.addEventListener('abort', () => queues[sid].end(), { once: true })
        return queues[sid].iterable
      }
      return makeAsyncQueue().iterable
    },
  })
  const historyCache = createSessionHistoryCache()
  const headers = {
    p: { id: 'p', cwd: '/repo/p' },
    mid: { id: 'mid', origin: 'side', parentSession: 'p', cwd: '/repo/mid' },
    leaf: { id: 'leaf', origin: 'subagent', parentSession: 'mid', cwd: '/repo/leaf' },
    sibling: { id: 'sibling', origin: 'side', parentSession: 'p', cwd: '/repo/sibling' },
  }
  for (const [id, header] of Object.entries(headers)) {
    historyCache.putSnapshot(SRV_A, id, {
      type: 'snapshot',
      header,
      cursor: 1,
      records: [{ type: 'event', event: { seq: 1, kind: 'user', text: id } }],
      hasMore: false,
      projections: {},
    }, 'visited')
  }
  const handle = installIntercept({ raw: rawGateway, relay: client, getServerId: () => SRV_A, historyCache, prewarm: false })
  t.after(() => {
    localWs.end(); localEvents.end(); remoteWs.end(); queues.mid.end(); queues.leaf.end(); handle.uninstall()
  })

  const wsFrames = []
  const eventFrames = []
  drainStream((await rawGateway.openWireStream('workspace/follow', { args: {} }))[Symbol.asyncIterator](), wsFrames)
  drainStream((await rawGateway.openWireStream('$events', { args: {} }))[Symbol.asyncIterator](), eventFrames)
  localWs.push({ type: 'baseline', value: { items: [], archivedSessionIds: [], pinnedSessionIds: [] } })
  localEvents.push({ type: 'emit', event: 'local/ready', args: [] })
  remoteWs.push({
    type: 'baseline',
    value: {
      items: [
        { workspaceId: 'w0', title: 'W0', sessionIds: ['p'] },
        { workspaceId: 'w_leaf', title: 'WL', sessionIds: ['leaf'] },
      ],
      archivedSessionIds: [],
      pinnedSessionIds: [],
    },
  })
  await waitFor(() => wsFrames.some((f) => f.type === 'upsert' && f.workspace?.workspaceId === toVirtual(SRV_A, 'w_leaf')), 'w_leaf upsert')
  await rawGateway.dispatchRpc('session/list', { args: { _request: {} } })

  const midIter = (await rawGateway.openWireStream('session/follow', {
    args: { request: { address: { kind: 'session', sessionId: toVirtual(SRV_A, 'mid') } } },
  }))[Symbol.asyncIterator]()
  assert.equal((await midIter.next()).value?.type, 'snapshot')
  queues.mid.push({
    type: 'snapshot-sync', mode: 'unchanged', cursor: 1,
    header: { id: 'mid', origin: 'side', parentSession: 'p', cwd: '/repo/mid' },
    hasMore: false, projections: {},
  })

  const leafIter = (await rawGateway.openWireStream('session/follow', {
    args: { request: { address: { kind: 'session', sessionId: toVirtual(SRV_A, 'leaf') } } },
  }))[Symbol.asyncIterator]()
  assert.equal((await leafIter.next()).value?.type, 'snapshot')
  queues.leaf.push({
    type: 'snapshot-sync', mode: 'unchanged', cursor: 1,
    header: { id: 'leaf', origin: 'subagent', parentSession: 'mid', cwd: '/repo/leaf' },
    hasMore: false, projections: {},
  })
  await waitFor(() => pulled.mid && pulled.leaf, 'snapshot-sync pulled for mid and leaf')
  const midNext = midIter.next()
  const leafNext = leafIter.next()
  midNext.catch(() => {})
  leafNext.catch(() => {})
  // Settle window: let parked midNext/leafNext readers finish processing snapshot-sync before remove.
  await new Promise((resolve) => setTimeout(resolve, 10))

  eventFrames.length = 0
  remoteWs.push({ type: 'remove', workspaceId: 'w_leaf' })
  await waitFor(
    () =>
      wsFrames.some((f) => f.type === 'remove' && f.workspaceId === toVirtual(SRV_A, 'w_leaf')) &&
      signals.leaf.aborted === true &&
      eventFrames.some((f) => f.type === 'emit' && f.event === 'api-session/removed' && f.args?.[0] === toVirtual(SRV_A, 'leaf')),
    'w_leaf remove and leaf cascade',
  )
  // Negative-assertion settle window: ensure surviving p/mid/sibling are not removed.
  await new Promise((resolve) => setTimeout(resolve, 10))

  const removedIds = eventFrames.filter((f) => f.type === 'emit' && f.event === 'api-session/removed').map((f) => f.args?.[0])
  assert.deepEqual(removedIds, [toVirtual(SRV_A, 'leaf')])
  assert.equal(signals.leaf.aborted, true)
  assert.equal(signals.mid.aborted, false)
  assert.equal((await leafNext).done, true, 'purged leaf stream must terminate cleanly')
  assert.equal(historyCache.getSnapshot(SRV_A, 'leaf'), undefined)
  for (const surviving of ['p', 'mid', 'sibling']) {
    assert.notEqual(historyCache.getSnapshot(SRV_A, surviving), undefined, `${surviving} cache must survive`)
    assert.deepEqual(handle.resolveRemoteFileScope(`/repo/${surviving}/a.png`), { serverId: SRV_A, sessionId: surviving })
  }
})

test('R5 MF-3: remove and replace purge expanded multi-level descendants from archived, pinned, and hiddenSessions', async (t) => {
  const { installIntercept } = await loadIntercept()
  const { toVirtual } = await loadVirtualId()

  for (const mode of ['single-relay', 'pool']) {
    for (const op of ['remove', 'replace']) {
      let nowMs = 1_000
      let currentSession = { kind: 'open', sessionId: 'local-1' }
      const localWs = makeAsyncQueue()
      const localEvents = makeAsyncQueue()
      const remoteWs = makeAsyncQueue()
      const rawGateway = {
        async openWireStream(endpoint) {
          if (endpoint === 'workspace/follow') return localWs.iterable
          if (endpoint === '$events') return localEvents.iterable
          return makeAsyncQueue().iterable
        },
        async dispatchRpc() { return { ok: true, value: { items: [] } } },
      }
      const client = fakeRelay({
        state: 'online',
        handshakeInfo: { relayProtocol: 1, serverId: SRV_A, serverName: 'A', dshVersion: '0.4.0-alpha.1', fingerprints: {} },
        invoke(namespace, method) {
          if (namespace === 'session' && method === 'list') {
            return Promise.resolve({
              items: [
                { sessionId: 'p' },
                { sessionId: 'c1', origin: 'side', parentSession: 'p' },
                { sessionId: 'c2', origin: 'subagent', parentSessionId: 'c1' },
                { sessionId: 'c3', origin: 'side', parentId: 'c2' },
                { sessionId: 'c_hidden', origin: 'side', parentId: 'c1' },
              ],
            })
          }
          return Promise.resolve({})
        },
        openStream(namespace, method) {
          if (namespace === 'workspace' && method === 'follow') return remoteWs.iterable
          return makeAsyncQueue().iterable
        },
      })
      const clock = { now: () => nowMs, setTimeout, clearTimeout }
      const handle = installIntercept(
        mode === 'pool'
          ? {
              raw: rawGateway,
              pool: fakePool([{ entryId: 'e1', serverId: SRV_A, serverName: 'A', serverUrl: 'http://10.0.0.1:3080', client }]),
              clock,
              getCurrentSession: () => currentSession,
              prewarm: false,
            }
          : {
              raw: rawGateway,
              relay: client,
              getServerId: () => SRV_A,
              clock,
              getCurrentSession: () => currentSession,
              prewarm: false,
            },
      )
      t.after(() => { localWs.end(); localEvents.end(); remoteWs.end(); handle.uninstall() })

      const wsFrames = []
      const eventFrames = []
      drainStream((await rawGateway.openWireStream('workspace/follow', { args: {} }))[Symbol.asyncIterator](), wsFrames)
      drainStream((await rawGateway.openWireStream('$events', { args: {} }))[Symbol.asyncIterator](), eventFrames)
      localWs.push({ type: 'baseline', value: { items: [], archivedSessionIds: [], pinnedSessionIds: [] } })
      localEvents.push({ type: 'emit', event: 'local/ready', args: [] })
      remoteWs.push({
        type: 'baseline',
        value: {
          items: [
            { workspaceId: 'w1', title: 'W1', sessionIds: ['p'] },
            { workspaceId: 'w2', title: 'W2', sessionIds: ['keep', 'c_hidden'] },
          ],
          archivedSessionIds: ['c2', 'keep'],
          pinnedSessionIds: ['c3', 'keep'],
        },
      })
      await waitFor(() => wsFrames.some((f) => f.type === 'upsert' && f.workspace?.workspaceId === toVirtual(SRV_A, 'w2')), `${mode}/${op} w2 upsert`)
      await rawGateway.dispatchRpc('session/list', { args: { _request: {} } })

      // Make c_hidden a closed tombstone owned by w2, advance clock past hide grace.
      const beforeW2UpsertIdx = wsFrames.length
      remoteWs.push({ type: 'upsert', workspace: { workspaceId: 'w2', title: 'W2', sessionIds: ['keep'] } })
      await waitFor(
        () => wsFrames.slice(beforeW2UpsertIdx).some((f) => f.type === 'upsert' && f.workspace?.workspaceId === toVirtual(SRV_A, 'w2')),
        `${mode}/${op} second w2 upsert`,
      )
      nowMs += 2_001
      handle.currentSessionChanged()
      await waitFor(
        () => wsFrames.some((f) => f.type === 'archived' && f.archivedSessionIds?.includes(toVirtual(SRV_A, 'c_hidden'))),
        `${mode}/${op} c_hidden archived`,
      )

      const startIdx = wsFrames.length
      if (op === 'remove') {
        remoteWs.push({ type: 'remove', workspaceId: 'w1' })
      } else {
        remoteWs.push({
          type: 'replace',
          value: {
            items: [{ workspaceId: 'w2', title: 'W2', sessionIds: ['keep'] }],
            archivedSessionIds: ['c2', 'keep'],
            pinnedSessionIds: ['c3', 'keep'],
          },
        })
      }
      await waitFor(
        () => wsFrames.slice(startIdx).some((f) => f.type === 'remove' && f.workspaceId === toVirtual(SRV_A, 'w1')),
        `${mode}/${op} w1 remove`,
      )

      const latestArchived = [...wsFrames].reverse().find((f) => f.type === 'archived')
      const latestPinned = [...wsFrames].reverse().find((f) => f.type === 'pinned')
      assert.deepEqual(latestArchived.archivedSessionIds, [toVirtual(SRV_A, 'keep')], `${mode}/${op} archived must drop c2 and c_hidden`)
      assert.deepEqual(latestPinned.pinnedSessionIds, [toVirtual(SRV_A, 'keep')], `${mode}/${op} pinned must drop c3`)

      // Later tick / archived frame must not resurrect c_hidden.
      nowMs += 5_000
      const afterTickIdx = wsFrames.length
      handle.currentSessionChanged()
      remoteWs.push({ type: 'archived', archivedSessionIds: ['keep'] })
      await waitFor(() => wsFrames.slice(afterTickIdx).some((f) => f.type === 'archived'), `${mode}/${op} post-tick archived`)
      const postArchived = [...wsFrames].reverse().find((f) => f.type === 'archived')
      assert.deepEqual(postArchived.archivedSessionIds, [toVirtual(SRV_A, 'keep')], `${mode}/${op} c_hidden must not reappear`)
      handle.uninstall()
    }
  }
})

test('R5 MF-4: summarySync learns chains pre-delete and filters descendants across direct list, summarySync, and statusSync', async (t) => {
  const { installIntercept } = await loadIntercept()
  const { toVirtual } = await loadVirtualId()

  for (const mode of ['single-relay', 'pool']) {
    const localWs = makeAsyncQueue()
    const localEvents = makeAsyncQueue()
    const remoteWs = makeAsyncQueue()
    let listItems = [
      { sessionId: 'p', title: 'P', running: false },
      { sessionId: 'c1', origin: 'side', parentSession: 'p', title: 'C1', running: true },
      { sessionId: 'c2', origin: 'subagent', parentSessionId: 'c1', title: 'C2', running: true },
      { sessionId: 'c3', origin: 'side', parentId: 'c2', title: 'C3', running: true },
    ]
    const rawGateway = {
      async openWireStream(endpoint) {
        if (endpoint === 'workspace/follow') return localWs.iterable
        if (endpoint === '$events') return localEvents.iterable
        return makeAsyncQueue().iterable
      },
      async dispatchRpc() { return { ok: true, value: { items: [] } } },
    }
    const client = fakeRelay({
      state: 'online',
      handshakeInfo: { relayProtocol: 1, serverId: SRV_A, serverName: 'A', dshVersion: '0.4.0-alpha.1', fingerprints: {} },
      invoke(namespace, method) {
        if (namespace === 'session' && method === 'list') return Promise.resolve({ items: listItems })
        return Promise.resolve({})
      },
      openStream(namespace, method) {
        if (namespace === 'workspace' && method === 'follow') return remoteWs.iterable
        return makeAsyncQueue().iterable
      },
    })
    const handle = installIntercept(
      mode === 'pool'
        ? { raw: rawGateway, pool: fakePool([{ entryId: 'e1', serverId: SRV_A, serverName: 'A', serverUrl: 'http://10.0.0.1:3080', client }]), prewarm: false }
        : { raw: rawGateway, relay: client, getServerId: () => SRV_A, prewarm: false },
    )
    t.after(() => { localWs.end(); localEvents.end(); remoteWs.end(); handle.uninstall() })

    const wsFrames = []
    const eventFrames = []
    drainStream((await rawGateway.openWireStream('workspace/follow', { args: {} }))[Symbol.asyncIterator](), wsFrames)
    drainStream((await rawGateway.openWireStream('$events', { args: {} }))[Symbol.asyncIterator](), eventFrames)
    localWs.push({ type: 'baseline', value: { items: [], archivedSessionIds: [], pinnedSessionIds: [] } })
    localEvents.push({ type: 'emit', event: 'local/ready', args: [] })
    remoteWs.push({ type: 'baseline', value: { items: [{ workspaceId: 'w1', title: 'W1', sessionIds: ['p'] }], archivedSessionIds: [], pinnedSessionIds: [] } })
    await waitFor(
      () => eventFrames.some((f) => f.type === 'emit' && f.event === 'api-session/added' && f.args?.[0]?.sessionId === toVirtual(SRV_A, 'c3')),
      `${mode} pre-delete summarySync announced c3`,
    )

    eventFrames.length = 0
    remoteWs.push({ type: 'remove', workspaceId: 'w1' })
    await waitFor(() => wsFrames.some((f) => f.type === 'remove' && f.workspaceId === toVirtual(SRV_A, 'w1')), `${mode} w1 remove`)
    const removedSet = new Set(eventFrames.filter((f) => f.type === 'emit' && f.event === 'api-session/removed').map((f) => f.args?.[0]))
    for (const id of ['p', 'c1', 'c2', 'c3']) {
      assert.equal(removedSet.has(toVirtual(SRV_A, id)), true, `${mode} ${id} must emit api-session/removed from summarySync-learned chain`)
    }
    handle.uninstall()
  }

  // Late session/list returning purged c1 -> c2 -> c3 (plus cwd) drops descendants across direct list, summarySync, and statusSync.
  for (const mode of ['single-relay', 'pool']) {
    const localWs = makeAsyncQueue()
    const localEvents = makeAsyncQueue()
    const remoteWs = makeAsyncQueue()
    const listDeferreds = []
    const subscribers = new Set()
    let holdList = false
    let initialListCalls = 0
    const rawGateway = {
      async openWireStream(endpoint) {
        if (endpoint === 'workspace/follow') return localWs.iterable
        if (endpoint === '$events') return localEvents.iterable
        return makeAsyncQueue().iterable
      },
      async dispatchRpc() { return { ok: true, value: { items: [] } } },
    }
    const client = fakeRelay({
      state: 'online',
      handshakeInfo: { relayProtocol: 1, serverId: SRV_A, serverName: 'A', dshVersion: '0.4.0-alpha.1', fingerprints: {} },
      subscribe(fn) { subscribers.add(fn); return () => subscribers.delete(fn) },
      invoke(namespace, method) {
        if (namespace === 'session' && method === 'list') {
          if (!holdList) {
            initialListCalls += 1
            return Promise.resolve({ items: [] })
          }
          const d = makeDeferred()
          listDeferreds.push(d)
          return d.promise
        }
        return Promise.resolve({})
      },
      openStream(namespace, method) {
        if (namespace === 'workspace' && method === 'follow') return remoteWs.iterable
        return makeAsyncQueue().iterable
      },
    })
    const setState = (next) => {
      client.state = next
      for (const fn of [...subscribers]) fn(next)
    }
    const handle = installIntercept(
      mode === 'pool'
        ? { raw: rawGateway, pool: fakePool([{ entryId: 'e1', serverId: SRV_A, serverName: 'A', serverUrl: 'http://10.0.0.1:3080', client }]), prewarm: false }
        : { raw: rawGateway, relay: client, getServerId: () => SRV_A, prewarm: false },
    )
    t.after(() => { localWs.end(); localEvents.end(); remoteWs.end(); handle.uninstall() })

    const wsFrames = []
    const eventFrames = []
    drainStream((await rawGateway.openWireStream('workspace/follow', { args: {} }))[Symbol.asyncIterator](), wsFrames)
    drainStream((await rawGateway.openWireStream('$events', { args: {} }))[Symbol.asyncIterator](), eventFrames)
    localWs.push({ type: 'baseline', value: { items: [], archivedSessionIds: [], pinnedSessionIds: [] } })
    localEvents.push({ type: 'emit', event: 'local/ready', args: [] })
    remoteWs.push({
      type: 'baseline',
      value: { items: [{ workspaceId: 'w1', title: 'W1', sessionIds: ['p'] }], archivedSessionIds: [], pinnedSessionIds: [] },
    })
    await waitFor(() => wsFrames.some((f) => f.type === 'upsert' && f.workspace?.workspaceId === toVirtual(SRV_A, 'w1')), `${mode} w1 upsert`)
    await waitFor(() => initialListCalls >= 1, `${mode} initial baseline session/list completed`)

    holdList = true
    eventFrames.length = 0
    // Trigger statusSync (via offline -> online) and summarySync (via upsert) while direct session/list is also in flight.
    setState('offline')
    setState('online')
    remoteWs.push({ type: 'upsert', workspace: { workspaceId: 'w1', title: 'W1', sessionIds: ['p', 'c1'] } })
    const directPending = rawGateway.dispatchRpc('session/list', { args: { _request: {} } })
    await waitFor(
      () =>
        listDeferreds.length >= 3 &&
        wsFrames.some((f) => f.type === 'upsert' && f.workspace?.workspaceId === toVirtual(SRV_A, 'w1') && f.workspace.sessionIds?.includes(toVirtual(SRV_A, 'c1'))),
      `${mode} direct, summarySync, and statusSync session/list in flight`,
    )

    // Delete w1 (marks p and c1 purged) before the in-flight list calls resolve.
    remoteWs.push({ type: 'remove', workspaceId: 'w1' })
    await waitFor(() => wsFrames.some((f) => f.type === 'remove' && f.workspaceId === toVirtual(SRV_A, 'w1')), `${mode} w1 removed`)

    const staleBatch = {
      items: [
        { sessionId: 'c2', origin: 'subagent', parentSessionId: 'c1', cwd: '/repo/late-c2', running: true },
        { sessionId: 'c3', origin: 'side', parentId: 'c2', cwd: '/repo/late-c3', running: true },
        { sessionId: 'survivor', cwd: '/repo/survivor', running: false },
      ],
    }
    for (const d of listDeferreds) d.resolve(staleBatch)
    const directRes = await directPending
    await waitFor(
      () => eventFrames.some((f) => f.type === 'emit' && f.event === 'api-session/added' && f.args?.[0]?.sessionId === toVirtual(SRV_A, 'survivor')),
      `${mode} survivor emitted by summarySync`,
    )
    // Negative-assertion settle window: ensure dropped c2/c3 emit neither added nor status.
    await new Promise((resolve) => setTimeout(resolve, 15))

    assert.deepEqual(directRes.value.items.map((item) => item.sessionId), [toVirtual(SRV_A, 'survivor')], `${mode} direct list must drop c2/c3`)
    assert.equal(handle.resolveRemoteFileScope('/repo/late-c2/a.png'), undefined, `${mode} dropped c2 must not write cwd`)
    assert.equal(handle.resolveRemoteFileScope('/repo/late-c3/a.png'), undefined, `${mode} dropped c3 must not write cwd`)
    assert.deepEqual(handle.resolveRemoteFileScope('/repo/survivor/a.png'), { serverId: SRV_A, sessionId: 'survivor' })
    for (const dropped of ['c2', 'c3']) {
      assert.equal(
        eventFrames.some((f) => f.type === 'emit' && f.event === 'api-session/added' && f.args?.[0]?.sessionId === toVirtual(SRV_A, dropped)),
        false,
        `${mode} summarySync must drop ${dropped}`,
      )
      assert.equal(
        eventFrames.some((f) => f.type === 'emit' && f.event === 'api-session/status' && f.args?.[0] === toVirtual(SRV_A, dropped)),
        false,
        `${mode} statusSync must drop ${dropped}`,
      )
    }
    handle.uninstall()
  }
})

test('R5 cycle: no-cwd multi-level chain and 4-node cycle terminate cleanly and purge all nodes', async (t) => {
  const { installIntercept } = await loadIntercept()
  const { toVirtual } = await loadVirtualId()

  const localWs = makeAsyncQueue()
  const localEvents = makeAsyncQueue()
  const remoteWs = makeAsyncQueue()
  const cycleItems = [
    { sessionId: 'a', origin: 'side', parentSession: 'd' },
    { sessionId: 'b', origin: 'subagent', parentSessionId: 'a' },
    { sessionId: 'c', origin: 'side', parentId: 'b' },
    { sessionId: 'd', origin: 'subagent', parentSession: 'c' },
  ]
  const rawGateway = {
    async openWireStream(endpoint) {
      if (endpoint === 'workspace/follow') return localWs.iterable
      if (endpoint === '$events') return localEvents.iterable
      return makeAsyncQueue().iterable
    },
    async dispatchRpc() { return { ok: true, value: { items: [] } } },
  }
  const client = fakeRelay({
    state: 'online',
    handshakeInfo: { relayProtocol: 1, serverId: SRV_A, serverName: 'A', dshVersion: '0.4.0-alpha.1', fingerprints: {} },
    invoke(namespace, method) {
      if (namespace === 'session' && method === 'list') return Promise.resolve({ items: cycleItems })
      return Promise.resolve({})
    },
    openStream(namespace, method) {
      if (namespace === 'workspace' && method === 'follow') return remoteWs.iterable
      return makeAsyncQueue().iterable
    },
  })
  const handle = installIntercept({ raw: rawGateway, relay: client, getServerId: () => SRV_A, prewarm: false })
  t.after(() => { localWs.end(); localEvents.end(); remoteWs.end(); handle.uninstall() })

  const wsFrames = []
  const eventFrames = []
  drainStream((await rawGateway.openWireStream('workspace/follow', { args: {} }))[Symbol.asyncIterator](), wsFrames)
  drainStream((await rawGateway.openWireStream('$events', { args: {} }))[Symbol.asyncIterator](), eventFrames)
  localWs.push({ type: 'baseline', value: { items: [], archivedSessionIds: [], pinnedSessionIds: [] } })
  localEvents.push({ type: 'emit', event: 'local/ready', args: [] })
  remoteWs.push({ type: 'baseline', value: { items: [{ workspaceId: 'w1', title: 'W1', sessionIds: ['a'] }], archivedSessionIds: [], pinnedSessionIds: [] } })
  await waitFor(
    () => eventFrames.some((f) => f.type === 'emit' && f.event === 'api-session/added' && f.args?.[0]?.sessionId === toVirtual(SRV_A, 'd')),
    'cycle learned via summarySync',
  )

  eventFrames.length = 0
  remoteWs.push({ type: 'remove', workspaceId: 'w1' })
  await waitFor(() => wsFrames.some((f) => f.type === 'remove' && f.workspaceId === toVirtual(SRV_A, 'w1')), 'w1 removed')
  const removed = new Set(eventFrames.filter((f) => f.type === 'emit' && f.event === 'api-session/removed').map((f) => f.args?.[0]))
  for (const id of ['a', 'b', 'c', 'd']) {
    assert.equal(removed.has(toVirtual(SRV_A, id)), true, `cycle node ${id} must be purged`)
  }
})

test('R6 MF-1/MF-2: pairing loss aborts active session/follow with terminal code and preserves CP5 errors across streams', async (t) => {
  const { installIntercept } = await loadIntercept()
  const { createSessionHistoryCache } = await loadHistoryCache()
  const { RelayError } = await loadRelayClient()
  const { toVirtual } = await loadVirtualId()

  for (const mode of ['single-relay', 'pool']) {
    // 1. Active session/follow waiting for next frame aborts and rejects with pairing-loss code (never hangs or ends silently).
    for (const wallState of ['revoked', 'unpaired']) {
      for (const abortMode of ['throw-abort', 'end-done']) {
        const subscribers = new Set()
        const queues = new Map()
        const signals = new Map()
        const client = fakeRelay({
          state: 'online',
          handshakeInfo: { relayProtocol: 1, serverId: SRV_A, serverName: 'A', dshVersion: '0.4.0-alpha.1', fingerprints: {} },
          subscribe(fn) {
            subscribers.add(fn)
            return () => subscribers.delete(fn)
          },
          openStream(namespace, method, args, signal) {
            const key = `${namespace}/${method}:${args?.request?.address?.sessionId ?? 'x'}`
            const q = makeAsyncQueue()
            queues.set(key, q)
            signals.set(key, signal)
            if (signal !== undefined) {
              signal.addEventListener('abort', () => {
                if (abortMode === 'throw-abort') q.fail(new DOMException('aborted', 'AbortError'))
                else q.end()
              }, { once: true })
            }
            return q.iterable
          },
        })
        const setState = (next) => {
          client.state = next
          for (const fn of [...subscribers]) fn(next)
        }
        const rawGateway = {
          async openWireStream() { return makeAsyncQueue().iterable },
          async dispatchRpc() { return { ok: true, value: { items: [] } } },
        }
        const handle = installIntercept(
          mode === 'pool'
            ? {
                raw: rawGateway,
                pool: fakePool([{ entryId: 'e1', serverId: SRV_A, serverName: 'A', serverUrl: 'http://10.0.0.1:3080', client }]),
                prewarm: false,
              }
            : { raw: rawGateway, relay: client, getServerId: () => SRV_A, prewarm: false },
        )

        const iter = (await rawGateway.openWireStream('session/follow', {
          args: { request: { address: { kind: 'session', sessionId: toVirtual(SRV_A, 's1') } } },
        }))[Symbol.asyncIterator]()
        const q = queues.get('session/follow:s1')
        const sig = signals.get('session/follow:s1')
        q.push({ type: 'snapshot', header: { id: 's1', cwd: '/repo/s1' }, cursor: 1, records: [], hasMore: false, projections: {} })
        assert.equal((await iter.next()).value?.type, 'snapshot')

        const waiting = iter.next()
        setState(wallState)

        assert.equal(sig.aborted, true, `${mode}/${wallState}/${abortMode} must abort upstream signal`)
        await assert.rejects(
          waiting,
          (err) => err?.code === wallState,
          `${mode}/${wallState}/${abortMode} must reject with ${wallState}`,
        )
        handle.uninstall()
      }
    }

    // 2. SWR active session/follow (waiting on background sync) aborts and rejects with revoked.
    {
      const subscribers = new Set()
      let bgSignal
      let bgQueue
      const historyCache = createSessionHistoryCache()
      historyCache.putSnapshot(SRV_A, 's-swr', {
        type: 'snapshot',
        header: { id: 's-swr', cwd: '/repo/swr' },
        cursor: 1,
        records: [{ type: 'event', event: { seq: 1, kind: 'user', text: 'hi' } }],
        hasMore: false,
        projections: {},
      }, 'visited')
      const client = fakeRelay({
        state: 'online',
        handshakeInfo: { relayProtocol: 1, serverId: SRV_A, serverName: 'A', dshVersion: '0.4.0-alpha.1', fingerprints: {} },
        subscribe(fn) {
          subscribers.add(fn)
          return () => subscribers.delete(fn)
        },
        openStream(namespace, method, _args, signal) {
          if (namespace === 'session' && method === 'follow') {
            bgSignal = signal
            bgQueue = makeAsyncQueue()
            signal?.addEventListener('abort', () => bgQueue.fail(new DOMException('aborted', 'AbortError')), { once: true })
            return bgQueue.iterable
          }
          return makeAsyncQueue().iterable
        },
      })
      const setState = (next) => {
        client.state = next
        for (const fn of [...subscribers]) fn(next)
      }
      const rawGateway = {
        async openWireStream() { return makeAsyncQueue().iterable },
        async dispatchRpc() { return { ok: true, value: { items: [] } } },
      }
      const handle = installIntercept(
        mode === 'pool'
          ? {
              raw: rawGateway,
              pool: fakePool([{ entryId: 'e1', serverId: SRV_A, serverName: 'A', serverUrl: 'http://10.0.0.1:3080', client }]),
              historyCache,
              prewarm: false,
            }
          : { raw: rawGateway, relay: client, getServerId: () => SRV_A, historyCache, prewarm: false },
      )

      const iter = (await rawGateway.openWireStream('session/follow', {
        args: { request: { address: { kind: 'session', sessionId: toVirtual(SRV_A, 's-swr') } } },
      }))[Symbol.asyncIterator]()
      assert.equal((await iter.next()).value?.type, 'snapshot')
      await waitFor(() => bgSignal !== undefined, `${mode} swr bg opened`)
      const waiting = iter.next()
      setState('revoked')

      assert.equal(bgSignal.aborted, true, `${mode} swr bg signal must abort on revoked`)
      await assert.rejects(waiting, (err) => err?.code === 'revoked', `${mode} swr must reject with revoked`)
      handle.uninstall()
    }

    // 3. Upstream RelayError('revoked' | 'unpaired') propagates CP5 code on session/follow, job/follow, and workspaceFiles/changes.
    for (const wallCode of ['revoked', 'unpaired']) {
      for (const transitionFirst of [false, true]) {
        const subscribers = new Set()
        const queues = new Map()
        const client = fakeRelay({
          state: 'online',
          handshakeInfo: { relayProtocol: 1, serverId: SRV_A, serverName: 'A', dshVersion: '0.4.0-alpha.1', fingerprints: {} },
          subscribe(fn) {
            subscribers.add(fn)
            return () => subscribers.delete(fn)
          },
          openStream(namespace, method) {
            const q = makeAsyncQueue()
            queues.set(`${namespace}/${method}`, q)
            return q.iterable
          },
        })
        const setState = (next) => {
          client.state = next
          for (const fn of [...subscribers]) fn(next)
        }
        const rawGateway = {
          async openWireStream() { return makeAsyncQueue().iterable },
          async dispatchRpc() { return { ok: true, value: { items: [] } } },
        }
        const handle = installIntercept(
          mode === 'pool'
            ? {
                raw: rawGateway,
                pool: fakePool([{ entryId: 'e1', serverId: SRV_A, serverName: 'A', serverUrl: 'http://10.0.0.1:3080', client }]),
                prewarm: false,
              }
            : { raw: rawGateway, relay: client, getServerId: () => SRV_A, prewarm: false },
        )

        const targets = [
          ['session/follow', { request: { address: { kind: 'session', sessionId: toVirtual(SRV_A, 's1') } } }],
          ['job/follow', { request: { sessionId: toVirtual(SRV_A, 's1') } }],
          ['workspaceFiles/changes', { workspaceFileScopeId: toVirtual(SRV_A, 's1') }],
        ]
        const waiters = []
        for (const [endpoint, args] of targets) {
          const iter = (await rawGateway.openWireStream(endpoint, { args }))[Symbol.asyncIterator]()
          waiters.push({ endpoint, promise: iter.next() })
        }
        if (transitionFirst) setState(wallCode)
        for (const [endpoint] of targets) {
          queues.get(endpoint).fail(new RelayError(wallCode, `${wallCode} from upstream`))
        }
        for (const { endpoint, promise } of waiters) {
          await assert.rejects(
            promise,
            (err) => err?.code === wallCode,
            `${mode}/${wallCode}/transitionFirst=${transitionFirst} ${endpoint} must reject with ${wallCode}`,
          )
        }
        handle.uninstall()
      }
    }
  }
})

test('R6 MF-6: revoked and unpaired clear cwd children, lastFollowedSession, and stale session state across re-pair in both modes', async (t) => {
  const { installIntercept } = await loadIntercept()
  const { toVirtual } = await loadVirtualId()

  for (const mode of ['single-relay', 'pool']) {
    for (const wallState of ['revoked', 'unpaired']) {
      const localWs = makeAsyncQueue()
      const localEvents = makeAsyncQueue()
      const remoteWs1 = makeAsyncQueue()
      const remoteWs2 = makeAsyncQueue()
      const followQueues = new Map()
      let wsOpenCount = 0
      const subscribers = new Set()
      const staleListDeferreds = []
      let failStaleList = true
      let listItems = [
        { sessionId: 'p', cwd: '/repo/p' },
        { sessionId: 'c_cwd', origin: 'side', parentSessionId: 'p', cwd: '/repo/c_cwd' },
        { sessionId: 'c_nocwd', origin: 'subagent', parentSession: 'p' },
        { sessionId: 'p_old', cwd: '/repo/p_old' },
      ]
      const client = fakeRelay({
        state: 'online',
        handshakeInfo: { relayProtocol: 1, serverId: SRV_A, serverName: 'A', dshVersion: '0.4.0-alpha.1', fingerprints: {} },
        subscribe(fn) {
          subscribers.add(fn)
          return () => subscribers.delete(fn)
        },
        invoke(namespace, method) {
          if (namespace === 'session' && method === 'list') {
            if (failStaleList === 'defer') {
              const d = makeDeferred()
              staleListDeferreds.push(d)
              return d.promise
            }
            return Promise.resolve({ items: listItems })
          }
          return Promise.resolve({})
        },
        openStream(namespace, method, args) {
          if (namespace === 'workspace' && method === 'follow') {
            wsOpenCount += 1
            return wsOpenCount === 1 ? remoteWs1.iterable : remoteWs2.iterable
          }
          if (namespace === 'session' && method === 'follow') {
            const q = makeAsyncQueue()
            followQueues.set(args?.request?.address?.sessionId, q)
            return q.iterable
          }
          return makeAsyncQueue().iterable
        },
      })
      const setState = (next) => {
        client.state = next
        for (const fn of [...subscribers]) fn(next)
      }
      const rawGateway = {
        async openWireStream(endpoint) {
          if (endpoint === 'workspace/follow') return localWs.iterable
          if (endpoint === '$events') return localEvents.iterable
          return makeAsyncQueue().iterable
        },
        async dispatchRpc() { return { ok: true, value: { items: [] } } },
      }
      const handle = installIntercept(
        mode === 'pool'
          ? {
              raw: rawGateway,
              pool: fakePool([{ entryId: 'e1', serverId: SRV_A, serverName: 'A', serverUrl: 'http://10.0.0.1:3080', client }]),
              prewarm: false,
            }
          : { raw: rawGateway, relay: client, getServerId: () => SRV_A, prewarm: false },
      )
      t.after(() => { localWs.end(); localEvents.end(); remoteWs1.end(); remoteWs2.end(); handle.uninstall() })

      const wsFrames = []
      const eventFrames = []
      drainStream((await rawGateway.openWireStream('workspace/follow', { args: {} }))[Symbol.asyncIterator](), wsFrames)
      drainStream((await rawGateway.openWireStream('$events', { args: {} }))[Symbol.asyncIterator](), eventFrames)
      localWs.push({ type: 'baseline', value: { items: [], archivedSessionIds: [], pinnedSessionIds: [] } })
      localEvents.push({ type: 'emit', event: 'local/ready', args: [] })
      remoteWs1.push({
        type: 'baseline',
        value: {
          items: [
            { workspaceId: 'w1', title: 'W1', sessionIds: ['p'] },
            { workspaceId: 'w_old', title: 'WOld', sessionIds: ['p_old'] },
          ],
          archivedSessionIds: [],
          pinnedSessionIds: [],
        },
      })
      await waitFor(() => wsFrames.some((f) => f.type === 'upsert' && f.workspace?.workspaceId === toVirtual(SRV_A, 'w_old')), `${mode}/${wallState} w_old upsert`)
      await rawGateway.dispatchRpc('session/list', { args: { _request: {} } })

      const cFollow = (await rawGateway.openWireStream('session/follow', {
        args: { request: { address: { kind: 'session', sessionId: toVirtual(SRV_A, 'c_cwd') } } },
      }))[Symbol.asyncIterator]()
      followQueues.get('c_cwd').push({
        type: 'snapshot',
        header: { id: 'c_cwd', origin: 'side', parentSessionId: 'p', cwd: '/repo/c_cwd' },
        cursor: 1,
        records: [],
        hasMore: false,
        projections: {},
      })
      assert.equal((await cFollow.next()).value?.type, 'snapshot')
      assert.deepEqual(handle.resolveRemoteFileScope('/repo/c_cwd/a.png'), { serverId: SRV_A, sessionId: 'c_cwd' })

      // Populate sessionPurgedAtSeq / sessionInvalidationEpoch for p_old before pairing loss.
      remoteWs1.push({ type: 'remove', workspaceId: 'w_old' })
      await waitFor(() => wsFrames.some((f) => f.type === 'remove' && f.workspaceId === toVirtual(SRV_A, 'w_old')), `${mode}/${wallState} w_old removed`)

      // Start a pre-revoke session/list RPC that resolves only after re-pair; serverInvalidationEpoch must discard it.
      failStaleList = 'defer'
      const staleListPromise = rawGateway.dispatchRpc('session/list', { args: { _request: {} } })
      await waitFor(() => staleListDeferreds.length >= 1, `${mode}/${wallState} stale list deferred`)

      setState(wallState)
      assert.equal(handle.resolveRemoteFileScope('/repo/c_cwd/a.png'), undefined, `${mode}/${wallState} must clear remoteSessionCwds`)
      assert.equal(handle.resolveRemoteFileScope('/unrelated/a.png'), undefined, `${mode}/${wallState} must clear lastFollowedSession`)
      remoteWs1.end()

      failStaleList = false
      listItems = [{ sessionId: 'p', cwd: '/repo/p' }]
      setState('online')
      for (const d of staleListDeferreds) {
        d.resolve({ items: [{ sessionId: 'stale-s', cwd: '/repo/stale' }] })
      }
      await staleListPromise
      assert.equal(handle.resolveRemoteFileScope('/repo/stale/a.png'), undefined, `${mode}/${wallState} pre-revoke list must be discarded`)

      await waitFor(() => wsOpenCount >= 2, `${mode}/${wallState} workspace/follow reopened after re-pair`)
      remoteWs2.push({ type: 'baseline', value: { items: [{ workspaceId: 'w2', title: 'W2', sessionIds: ['p'] }], archivedSessionIds: [], pinnedSessionIds: [] } })
      await waitFor(() => wsFrames.some((f) => f.type === 'upsert' && f.workspace?.workspaceId?.endsWith('w2')), `${mode}/${wallState} w2 upsert`)

      eventFrames.length = 0
      remoteWs2.push({ type: 'remove', workspaceId: 'w2' })
      await waitFor(() => eventFrames.some((f) => f.type === 'emit' && f.event === 'api-session/removed' && f.args?.[0] === toVirtual(SRV_A, 'p')), `${mode}/${wallState} p removed`)
      const removed = new Set(eventFrames.filter((f) => f.type === 'emit' && f.event === 'api-session/removed').map((f) => f.args?.[0]))
      assert.equal(removed.has(toVirtual(SRV_A, 'c_cwd')), false, `${mode}/${wallState} must not cascade stale c_cwd after re-pair`)
      assert.equal(removed.has(toVirtual(SRV_A, 'c_nocwd')), false, `${mode}/${wallState} must not cascade stale c_nocwd after re-pair`)
    }
  }
})

test('Bug C: remote-status returns canonicalized top-level hostHome/hostPlatform when workspaceManage is enabled', async (t) => {
  const cleanup = createCleanupStack(t)
  const fs = require('node:fs')
  const os = require('node:os')
  const routes = await loadRoutes()
  const remoteStatus = await loadRemoteStatus()
  const { canonicalHome } = await import(pathToFileURL(path.join(ROOT, 'lib', 'relay-server.js')).href)

  const expectedHome = fs.realpathSync.native(os.homedir())
  assert.equal(canonicalHome(), expectedHome)

  const srvA = makeFakeWsClient({ serverId: SRV_A })
  const pool = fakePool([
    { entryId: 'e1', serverId: SRV_A, serverName: 'Host A', serverUrl: 'http://10.0.0.1:3080', client: srvA.client },
  ])
  const { url: poolUrl } = await startServer(cleanup, routes.createClientHandler({
    admit: () => ({ peer: {} }),
    getRowConfig: () => ({ role: 'peer' }),
    pool,
    getAllowRemoteWorkspaceManage: () => true,
  }))
  const poolBody = await (await fetch(`${poolUrl}${routes.CLIENT_REMOTE_STATUS_ROUTE}`)).json()
  assert.equal(poolBody.workspaceManage, true)
  assert.equal(poolBody.hostHome, expectedHome)
  assert.equal(poolBody.hostPlatform, process.platform)
  const parsedPool = remoteStatus.parseRemoteStatusBody(poolBody, 42)
  assert.equal(parsedPool.hostHome, expectedHome)
  assert.equal(parsedPool.hostPlatform, process.platform)
  assert.equal(parsedPool.servers[SRV_A].hostHome, '/Users/dev')

  const { url: hostUrl } = await startServer(cleanup, routes.createClientHandler({
    admit: () => ({ peer: {} }),
    getRowConfig: () => ({ role: 'host' }),
    remoteStatusOnly: true,
    getAllowRemoteWorkspaceManage: () => true,
  }))
  const hostBody = await (await fetch(`${hostUrl}${routes.CLIENT_REMOTE_STATUS_ROUTE}`)).json()
  assert.equal(hostBody.workspaceManage, true)
  assert.equal(hostBody.hostHome, expectedHome)
  assert.equal(hostBody.hostPlatform, process.platform)
  const parsedHost = remoteStatus.parseRemoteStatusBody(hostBody, 43)
  assert.equal(parsedHost.hostHome, expectedHome)
  assert.equal(parsedHost.hostPlatform, process.platform)
})
