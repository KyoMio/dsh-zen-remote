'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const { EventEmitter } = require('node:events')

const { RELAY_PREFIX, encodeSessionReferenceUri } = require('../lib/relay-server.js')
const {
  createRelayServerContext,
  acquireDeviceSlot,
  releaseDeviceSlot,
} = require('../lib/relay-server/context.js')
const {
  createRelayRouter,
  authenticateRelayRequest,
  secretsMatch,
  relayAuthMiddleware,
} = require('../lib/relay-server/router.js')
const {
  evaluateInvokePreAcl,
  evaluateInvokeReferences,
  sanitizeSessionCreateRequest,
  evaluateInvokePostRewindAcl,
  evaluateInvokeRewindErrorAcl,
} = require('../lib/relay-server/invoke-acl.js')
const { createControlRoutes } = require('../lib/relay-server/routes-control.js')
const { createInvokeRoutes } = require('../lib/relay-server/routes-invoke.js')
const { createHttpPluginRoutes } = require('../lib/relay-server/routes-http-plugin.js')
const { createUploadSnapshotRoutes } = require('../lib/relay-server/routes-upload-snapshot.js')
const { createStreamRoutes } = require('../lib/relay-server/routes-stream.js')

function makeMockReq(method, url, headers = {}) {
  const req = new EventEmitter()
  req.method = method
  req.url = url
  req.headers = headers
  return req
}

function makeMockRes() {
  const res = new EventEmitter()
  res.statusCode = 0
  res.headers = {}
  res.chunks = []
  res.writableEnded = false
  res.destroyed = false
  res.headersSent = false
  res.setHeader = (name, value) => {
    res.headers[name.toLowerCase()] = value
  }
  res.writeHead = (status, headers = {}) => {
    res.statusCode = status
    res.headers = { ...headers }
    res.headersSent = true
  }
  res.write = (chunk) => {
    res.chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)))
    return true
  }
  res.end = (chunk) => {
    if (chunk !== undefined) res.write(chunk)
    res.writableEnded = true
    res.emit('finish')
    res.emit('close')
  }
  res.destroy = () => {
    res.destroyed = true
    res.emit('close')
  }
  res.json = () => JSON.parse(Buffer.concat(res.chunks).toString('utf8'))
  return res
}

function makeStubStore(sharedIds = []) {
  const set = new Set(sharedIds)
  return {
    isShared: (id) => set.has(id),
    list: () => [...set].map((id) => ({ id })),
    share: (id) => set.add(id),
    unshare: (id) => set.delete(id),
    touch: () => {},
    subscribe: () => () => {},
  }
}

function makeServerContext(overrides = {}) {
  return createRelayServerContext({
    secret: 'test-secret',
    store: makeStubStore(['s-shared']),
    gateway: {
      invoke: async () => ({}),
      stream: async () => (async function* () {})(),
    },
    serverInfo: {
      serverId: 'srv-1',
      serverName: () => 'My Host',
      dshVersion: '0.2.5',
    },
    ...overrides,
  })
}

function authHeaders(extra = {}) {
  return {
    'x-zen-remote-secret': 'test-secret',
    'x-zen-remote-via': 'gateway',
    'x-zen-remote-role': 'desktop-client',
    'x-zen-remote-device': 'dev-1',
    ...extra,
  }
}

test('declarative route table covers all 14 relay endpoints with exact HTTP methods and paths', () => {
  const routes = [
    ...createControlRoutes(),
    ...createInvokeRoutes(),
    ...createHttpPluginRoutes(),
    ...createUploadSnapshotRoutes(),
    ...createStreamRoutes(),
  ]
  const expected = [
    'GET /ping',
    'POST /v1/handshake',
    'POST /v1/unshare',
    'POST /v1/event-result',
    'POST /v1/invoke',
    'POST /v1/http',
    'POST /v1/plugin',
    'POST /v1/plugin-tunnel/open',
    'POST /v1/plugin-tunnel/send',
    'POST /v1/plugin-tunnel/close',
    'POST /v1/upload',
    'POST /v1/stream-uplink',
    'POST /v1/session-snapshot',
    'POST /v1/stream',
  ]
  assert.equal(routes.length, 14)
  assert.deepEqual(
    routes.map((r) => `${r.method} ${r.path}`),
    expected,
  )

  const ctx = makeServerContext()
  const router = createRelayRouter(ctx, RELAY_PREFIX, routes)
  for (const entry of expected) {
    const [method, path] = entry.split(' ')
    const matched = router.match(method, `${RELAY_PREFIX}${path}`)
    assert.ok(matched, `expected route match for ${entry}`)
    assert.equal(matched.method, method)
    assert.equal(matched.path, path)
  }
  assert.equal(router.match('DELETE', `${RELAY_PREFIX}/v1/ping`), undefined)
  assert.equal(router.match('GET', `${RELAY_PREFIX}/v1/nonexistent`), undefined)
})

test('router auth middleware rejects invalid credentials with 401 and records device name on valid calls', async () => {
  assert.equal(secretsMatch('abc', 'abc'), true)
  assert.equal(secretsMatch('abc', 'abd'), false)
  assert.equal(secretsMatch(undefined, 'abc'), false)
  assert.equal(secretsMatch('abc', ''), false)

  const ctx = makeServerContext()
  let invoked = false
  const router = createRelayRouter(
    ctx,
    RELAY_PREFIX,
    [
      {
        method: 'GET',
        path: '/v1/ping',
        handler: ({ res, device, deviceName }) => {
          invoked = true
          res.writeHead(200, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ ok: true, device, deviceName }))
        },
      },
    ],
    [relayAuthMiddleware],
  )

  const badCases = [
    {},
    { 'x-zen-remote-secret': 'wrong', 'x-zen-remote-via': 'gateway', 'x-zen-remote-role': 'desktop-client' },
    { 'x-zen-remote-secret': 'test-secret', 'x-zen-remote-via': 'direct', 'x-zen-remote-role': 'desktop-client' },
    { 'x-zen-remote-secret': 'test-secret', 'x-zen-remote-via': 'gateway', 'x-zen-remote-role': 'phone' },
  ]
  for (const headers of badCases) {
    assert.equal(authenticateRelayRequest(makeMockReq('GET', `${RELAY_PREFIX}/v1/ping`, headers), 'test-secret'), false)
    const res = makeMockRes()
    await router.dispatch(makeMockReq('GET', `${RELAY_PREFIX}/v1/ping`, headers), res)
    assert.equal(res.statusCode, 401)
    assert.deepEqual(res.json(), { ok: false, error: { code: 'relay-unauthorized' } })
    assert.equal(invoked, false)
  }

  const okRes = makeMockRes()
  const encodedName = encodeURIComponent('Alice Laptop')
  await router.dispatch(
    makeMockReq('GET', `${RELAY_PREFIX}/v1/ping`, authHeaders({ 'x-zen-remote-device-name': encodedName })),
    okRes,
  )
  assert.equal(invoked, true)
  assert.equal(okRes.statusCode, 200)
  assert.deepEqual(okRes.json(), { ok: true, device: 'dev-1', deviceName: 'Alice Laptop' })
  assert.equal(ctx.deviceNames.get('dev-1'), 'Alice Laptop')

  const notFoundRes = makeMockRes()
  await router.dispatch(makeMockReq('GET', `${RELAY_PREFIX}/v1/unknown`, authHeaders()), notFoundRes)
  assert.equal(notFoundRes.statusCode, 404)
  assert.deepEqual(notFoundRes.json(), { ok: false, error: { code: 'not-found' } })
})

test('RelayServerContext manages per-device quota slots, viewer counts, and closeAll', () => {
  const ctx = makeServerContext()
  assert.equal(acquireDeviceSlot(ctx.invokesByDevice, 'd1', 2), true)
  assert.equal(acquireDeviceSlot(ctx.invokesByDevice, 'd1', 2), true)
  assert.equal(acquireDeviceSlot(ctx.invokesByDevice, 'd1', 2), false)
  releaseDeviceSlot(ctx.invokesByDevice, 'd1')
  assert.equal(ctx.invokesByDevice.get('d1'), 1)
  releaseDeviceSlot(ctx.invokesByDevice, 'd1')
  assert.equal(ctx.invokesByDevice.has('d1'), false)

  let killed = false
  ctx.viewers.set('s-shared', 1)
  ctx.openStreamKills.add(() => {
    killed = true
    ctx.viewers.delete('s-shared')
  })
  assert.equal(ctx.viewerCount('s-shared'), 1)
  assert.equal(ctx.viewerCount('s-other'), 0)

  ctx.closeAll('server-restart')
  assert.equal(killed, true)
  assert.equal(ctx.viewerCount('s-shared'), 0)
  assert.equal(ctx.openStreamKills.size, 0)
  assert.equal(ctx.serverClosedReason, 'server-restart')
})

test('evaluateInvokePreAcl enforces job/kill, agentPresets, environmentOption, workspace, session/create, rewind, and dsh-session refs', () => {
  const makeAcl = (overrides = {}) => ({
    isAccessible: (id) => id === 's-shared',
    sharedCount: () => 1,
    allowRemoteEnvironments: () => true,
    hasRewind: () => true,
    ...overrides,
  })

  // job/kill
  assert.deepEqual(evaluateInvokePreAcl('job', 'kill', { request: {} }, makeAcl()), {
    kind: 'deny',
    status: 403,
    code: 'forbidden',
  })
  assert.deepEqual(
    evaluateInvokePreAcl('job', 'kill', { request: { jobId: 'j1', sessionId: 's-shared' } }, makeAcl()),
    { kind: 'require-job-ownership', sessionId: 's-shared', jobId: 'j1' },
  )

  // agentPresets
  assert.deepEqual(evaluateInvokePreAcl('agentPresets', 'list', {}, makeAcl({ sharedCount: () => 0 })), {
    kind: 'short-circuit',
    status: 200,
    body: { ok: true, value: { presets: [] } },
  })
  assert.deepEqual(evaluateInvokePreAcl('agentPresets', 'read', {}, makeAcl({ sharedCount: () => 0 })), {
    kind: 'deny',
    status: 403,
    code: 'not-shared',
  })
  assert.deepEqual(evaluateInvokePreAcl('agentPresets', 'list', {}, makeAcl()), { kind: 'allow' })

  // environmentOption & execHostOption
  assert.deepEqual(
    evaluateInvokePreAcl('environmentOption', 'list', {}, makeAcl({ allowRemoteEnvironments: () => false })),
    { kind: 'deny', status: 403, code: 'forbidden-method' },
  )
  assert.deepEqual(
    evaluateInvokePreAcl('execHostOption', 'listDirectories', {}, makeAcl({ sharedCount: () => 0 })),
    { kind: 'deny', status: 403, code: 'not-shared' },
  )
  assert.deepEqual(evaluateInvokePreAcl('execHostOption', 'listDirectories', {}, makeAcl()), { kind: 'allow' })

  // workspace/insertSessionBefore & session/create
  assert.deepEqual(evaluateInvokePreAcl('workspace', 'insertSessionBefore', { request: {} }, makeAcl()), {
    kind: 'deny',
    status: 403,
    code: 'workspace/not-found',
  })
  assert.deepEqual(
    evaluateInvokePreAcl('workspace', 'insertSessionBefore', { request: { workspaceId: 'ws-1' } }, makeAcl()),
    { kind: 'require-workspace', workspaceId: 'ws-1', revalidateInvoke: true, sanitizeCreateRequest: false },
  )
  assert.deepEqual(evaluateInvokePreAcl('session', 'create', { request: {} }, makeAcl()), {
    kind: 'deny',
    status: 403,
    code: 'workspace/not-found',
  })
  assert.deepEqual(
    evaluateInvokePreAcl('session', 'create', { request: { workspaceId: 'ws-1', agentPreset: 'codex' } }, makeAcl()),
    { kind: 'require-workspace', workspaceId: 'ws-1', revalidateInvoke: false, sanitizeCreateRequest: true },
  )

  assert.deepEqual(
    sanitizeSessionCreateRequest('ws-1', { workspaceId: 'ws-1', agentPreset: 'codex', extra: 'drop-me' }),
    { workspaceId: 'ws-1', agentPreset: 'codex' },
  )
  assert.deepEqual(sanitizeSessionCreateRequest('ws-1', { workspaceId: 'ws-1', agentPreset: 123 }), {
    workspaceId: 'ws-1',
  })

  // rewind/rewind unavailable
  assert.deepEqual(evaluateInvokePreAcl('rewind', 'rewind', {}, makeAcl({ hasRewind: () => false })), {
    kind: 'short-circuit',
    status: 200,
    body: { ok: false, error: { code: 'gateway/invocation-unavailable' } },
  })

  // dsh-session: references in prompt content
  const blockedArgs = {
    request: {
      sessionId: 's-shared',
      content: [{ type: 'text', text: `see ${encodeSessionReferenceUri('s-private')} for details` }],
    },
  }
  const allowedArgs = {
    request: {
      sessionId: 's-shared',
      content: [{ type: 'text', text: `see ${encodeSessionReferenceUri('s-shared')} for details` }],
    },
  }
  assert.deepEqual(evaluateInvokePreAcl('session', 'prompt', blockedArgs, makeAcl()), {
    kind: 'deny',
    status: 403,
    code: 'not-shared',
  })
  assert.deepEqual(evaluateInvokePreAcl('session', 'prompt', allowedArgs, makeAcl()), { kind: 'allow' })
  assert.deepEqual(evaluateInvokeReferences('session', 'prompt', blockedArgs, (id) => id === 's-shared'), {
    allow: false,
    status: 403,
    code: 'not-shared',
  })
  assert.deepEqual(evaluateInvokeReferences('session', 'prompt', allowedArgs, (id) => id === 's-shared'), {
    allow: true,
  })
})

test('evaluateInvokePostRewindAcl and evaluateInvokeRewindErrorAcl enforce post-rewind invariants', () => {
  const isAccessible = (id) => id === 's-parent' || id === 's-child'
  const rewindArgs = { request: { sessionId: 's-parent' } }

  // Parent unshared during rewind
  assert.deepEqual(
    evaluateInvokePostRewindAcl(rewindArgs, { newSessionId: 's-child' }, undefined, () => false),
    { kind: 'deny', status: 403, code: 'not-shared' },
  )
  // Missing newSessionId
  assert.deepEqual(evaluateInvokePostRewindAcl(rewindArgs, {}, undefined, isAccessible), {
    kind: 'deny',
    status: 200,
    code: 'gateway/internal',
  })
  // Child unshared during rewind
  assert.deepEqual(
    evaluateInvokePostRewindAcl(rewindArgs, { newSessionId: 's-child' }, new Set(['s-child']), isAccessible),
    { kind: 'deny', status: 403, code: 'not-shared' },
  )
  // Allowed
  assert.deepEqual(
    evaluateInvokePostRewindAcl(rewindArgs, { newSessionId: 's-child' }, new Set(), isAccessible),
    { kind: 'allow', createdSessionId: 's-child' },
  )

  // Error path: parent unshared
  assert.deepEqual(
    evaluateInvokeRewindErrorAcl(rewindArgs, { ok: false, error: { code: 'other' } }, undefined, () => false),
    { kind: 'deny', status: 403, code: 'not-shared' },
  )
  // Error path: non-attach error passes through
  assert.deepEqual(
    evaluateInvokeRewindErrorAcl(rewindArgs, { ok: false, error: { code: 'other' } }, undefined, isAccessible),
    { kind: 'passthrough' },
  )
  // Error path: attach failed with child unshared during rewind
  assert.deepEqual(
    evaluateInvokeRewindErrorAcl(
      rewindArgs,
      { ok: false, error: { code: 'session/workspace-attach-failed', details: { sessionId: 's-child' } } },
      new Set(['s-child']),
      isAccessible,
    ),
    { kind: 'deny', status: 403, code: 'not-shared' },
  )
  // Error path: attach failed with inaccessible child
  assert.deepEqual(
    evaluateInvokeRewindErrorAcl(
      rewindArgs,
      { ok: false, error: { code: 'session/workspace-attach-failed', details: { sessionId: 's-other' } } },
      undefined,
      isAccessible,
    ),
    { kind: 'deny', status: 200, code: 'gateway/internal' },
  )
  // Error path: attach failed with accessible child passes through
  assert.deepEqual(
    evaluateInvokeRewindErrorAcl(
      rewindArgs,
      { ok: false, error: { code: 'session/workspace-attach-failed', details: { sessionId: 's-child' } } },
      undefined,
      isAccessible,
    ),
    { kind: 'passthrough' },
  )
})
