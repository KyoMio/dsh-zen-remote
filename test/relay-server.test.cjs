/* dsh-zen-remote · T22a(+fix) relay routes (src/relay-server.ts)
 *
 * Boots a plain node:http server that mounts ONLY createRelayHandler (the
 * same shape the host webServer's prefix registration gives it) and drives
 * it with real requests. The gateway is a recording fake (configurable
 * return value or thrown error); the share table is a REAL createShareStore
 * over a temp file; DSH_HOME is not consulted — loadServerId takes the home
 * directory explicitly, and the tests hand it a temp one.
 */
'use strict'
const { test } = require('node:test')
const assert = require('node:assert/strict')
const http = require('node:http')
const net = require('node:net')
const zlib = require('node:zlib')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { waitFor } = require('./helpers/wait.cjs')
const { createRelayHandler, loadServerId, encodeSessionReferenceUri, decodeSessionReferenceUri } = require('../lib/relay-server.js')
const { decodeBinaryEnvelope, BINARY_ENVELOPE_ENCODING } = require('../lib/invoke-binary.js')
const { createShareStore } = require('../lib/share-store.js')
const { createDeferredRewindTracker, onSessionCreated } = require('../lib/share-ops.js')
const { MAX_INVOKE_BODY_BYTES } = require('../lib/upload-limits.js')

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-zen-remote-relay-'))
process.on('exit', () => { try { fs.rmSync(ROOT, { recursive: true, force: true }) } catch {} })

const SECRET = 'e5f6g7h8'.repeat(8)
const AUTH = {
  'x-zen-remote-secret': SECRET,
  'x-zen-remote-via': 'gateway',
  'x-zen-remote-role': 'desktop-client',
  'x-zen-remote-device': 'device-9',
}

/** One relay handler plus its recording fake gateway. Each call gets its own
 * share file and server id, so tests cannot bleed into each other. */
function makeParts(name, overrides = {}) {
  const home = path.join(ROOT, name)
  fs.mkdirSync(home, { recursive: true })
  const calls = []
  const streamCalls = []
  const gateway = {
    invoke: async (call) => {
      calls.push(call)
      if (overrides.invokeImpl !== undefined) return overrides.invokeImpl(call)
      if (overrides.throw !== undefined) throw overrides.throw
      return overrides.value !== undefined ? overrides.value : { echo: { namespace: call.namespace, method: call.method, args: call.args } }
    },
    // T22b: the ownership check for job/kill (and the ownership probe for
    // job/follow) opens a throwaway job/list stream. The fake answers it
    // from `overrides.rows` (default: an empty recent set) and finishes.
    stream: async (call) => {
      streamCalls.push(call)
      if (overrides.stream !== undefined) return overrides.stream(call)
      const rows = call.namespace === 'job' && call.method === 'list' ? (overrides.rows ?? []) : []
      return (async function* () {
        yield { type: 'rows', jobs: rows }
      })()
    },
  }
  const store = createShareStore({ file: path.join(home, 'shares.json'), idleHours: 48 })
  const deferredRewinds = overrides.deferredRewinds ?? createDeferredRewindTracker()
  const handler = createRelayHandler({
    secret: overrides.secret !== undefined ? overrides.secret : SECRET,
    store,
    gateway,
    serverInfo: {
      serverId: loadServerId(home),
      serverName: () => (overrides.serverName !== undefined ? overrides.serverName : 'test-server'),
      dshVersion: '0.0.0-test',
      ...(overrides.fingerprints !== undefined ? { fingerprints: overrides.fingerprints } : {}),
    },
    ...(overrides.parentOf ? { parentOf: overrides.parentOf } : {}),
    deferredRewinds,
    hasRewind: overrides.hasRewind,
    ...(overrides.getAllowRemoteEnvironments ? { getAllowRemoteEnvironments: overrides.getAllowRemoteEnvironments } : {}),
    ...(overrides.getApiFetch ? { getApiFetch: overrides.getApiFetch } : {}),
    ...(overrides.uploadCapBytes !== undefined ? { uploadCapBytes: overrides.uploadCapBytes } : {}),
    ...(overrides.maxInvokeBodyBytes !== undefined ? { maxInvokeBodyBytes: overrides.maxInvokeBodyBytes } : {}),
    ...(overrides.drainDeadlineMs !== undefined ? { drainDeadlineMs: overrides.drainDeadlineMs } : {}),
    ...(overrides.drainSlackBytes !== undefined ? { drainSlackBytes: overrides.drainSlackBytes } : {}),
    ...(overrides.compressFrame !== undefined ? { compressFrame: overrides.compressFrame } : {}),
    ...(overrides.resolveWorkspaceLocalRoot !== undefined ? { resolveWorkspaceLocalRoot: overrides.resolveWorkspaceLocalRoot } : {}),
    ...(overrides.getArchivedSessionIds !== undefined ? { getArchivedSessionIds: overrides.getArchivedSessionIds } : {}),
  })
  return { handler, calls, streamCalls, gateway, store, deferredRewinds, home }
}

/** Mount the handler alone on an OS-assigned port. */
async function startServer(handler) {
  const server = http.createServer((req, res) => { handler(req, res).catch(() => { try { res.destroy() } catch (e) {} }) })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const port = server.address().port
  return {
    port,
    stop: () => new Promise((resolve) => {
      // Deterministic teardown (relay-stream.test.cjs's rule): the raw
      // stream sockets an assertion failure may leave behind would otherwise
      // pin server.close() forever — connections go first, then close.
      server.closeAllConnections()
      server.close(resolve)
    }),
    async fetch(pathName, opts = {}) {
      return fetch(`http://127.0.0.1:${port}${pathName}`, {
        method: opts.method || 'GET',
        headers: opts.headers || {},
        body: opts.body,
        signal: opts.signal,
      })
    },
  }
}

const post = (pathName, body, headers) => ({ method: 'POST', headers, body: JSON.stringify(body) })

/** One job row shaped like the `job/list` codec (owner optional — ownerless
 * jobs are exactly what the relay must hide). */
const JOB = (id, owner) => ({ id, ...(owner === undefined ? {} : { owner }), kind: 'process', label: id, status: 'running', startedAt: 1, output: { total: 0, earliest: 0 } })

test('relay auth: missing secret, wrong secret, missing via, and role web all get the same 401', async () => {
  const { handler } = makeParts('auth')
  const server = await startServer(handler)
  try {
    const attempts = [
      ['no secret header', { 'x-zen-remote-via': 'gateway', 'x-zen-remote-role': 'desktop-client' }],
      ['wrong secret', { ...AUTH, 'x-zen-remote-secret': 'wrong' }],
      ['missing via', { 'x-zen-remote-secret': SECRET, 'x-zen-remote-role': 'desktop-client' }],
      ['wrong via', { ...AUTH, 'x-zen-remote-via': 'forged' }],
      ['web role', { ...AUTH, 'x-zen-remote-role': 'web' }],
      ['no headers at all', {}],
    ]
    for (const [label, headers] of attempts) {
      const res = await server.fetch('/_dsh/zen-remote/relay/ping', { headers })
      assert.equal(res.status, 401, label)
      const body = await res.json()
      assert.deepEqual(body, { ok: false, error: { code: 'relay-unauthorized' } }, label + ' — uniform body, no hint which check failed')
    }
  } finally { await server.stop() }
})

test('relay auth: an empty configured secret refuses everything, even perfect headers', async () => {
  const { handler } = makeParts('empty-secret', { secret: '' })
  const server = await startServer(handler)
  try {
    const res = await server.fetch('/_dsh/zen-remote/relay/ping', { headers: AUTH })
    assert.equal(res.status, 401, 'secret off means fail closed')
  } finally { await server.stop() }
})

test('ping: 200 {ok:true} with the JSON contract headers', async () => {
  const { handler } = makeParts('ping')
  const server = await startServer(handler)
  try {
    const res = await server.fetch('/_dsh/zen-remote/relay/ping', { headers: AUTH })
    assert.equal(res.status, 200)
    assert.deepEqual(await res.json(), { ok: true })
    assert.equal(res.headers.get('content-type'), 'application/json; charset=utf-8')
    assert.equal(res.headers.get('cache-control'), 'no-store')
  } finally { await server.stop() }
})

test('handshake: complete fields, stable serverId across requests and handler instances', async () => {
  const parts = makeParts('handshake')
  const server = await startServer(parts.handler)
  try {
    const first = await server.fetch('/_dsh/zen-remote/relay/v1/handshake', post('/h', {}, AUTH))
    assert.equal(first.status, 200)
    const body1 = await first.json()
    assert.equal(body1.ok, true)
    assert.equal(body1.relayProtocol, 1)
    assert.equal(typeof body1.serverId, 'string')
    assert.match(body1.serverId, /^[0-9a-f]{8}$/, 'the server id is an 8-hex short id')
    assert.equal(body1.serverName, 'test-server')
    assert.equal(body1.dshVersion, '0.0.0-test')
    assert.deepEqual(body1.fingerprints, {})

    const second = await server.fetch('/_dsh/zen-remote/relay/v1/handshake', post('/h', {}, AUTH))
    const body2 = await second.json()
    assert.equal(body2.serverId, body1.serverId, 'the same handler reports the same id twice')

    // A brand-new store + handler over the SAME home keeps the identity.
    const again = makeParts('handshake')
    const server2 = await startServer(again.handler)
    try {
      const third = await server2.fetch('/_dsh/zen-remote/relay/v1/handshake', post('/h', {}, AUTH))
      const body3 = await third.json()
      assert.equal(body3.serverId, body1.serverId, 'the id is persisted per DSH_HOME, not per instance')
    } finally { await server2.stop() }

    const onDisk = JSON.parse(fs.readFileSync(path.join(parts.home, 'zen-remote-state.json'), 'utf8'))
    assert.equal(onDisk.serverId, body1.serverId, 'and the persisted state file carries it')
  } finally { await server.stop() }
})

test('loadServerId migrates a legacy zen-remote-server.json identity into the state file (MS-1)', () => {
  const home = path.join(ROOT, 'serverid-migration')
  fs.mkdirSync(home, { recursive: true })
  fs.writeFileSync(path.join(home, 'zen-remote-server.json'), JSON.stringify({ serverId: 'feedbeef' }))

  const id = loadServerId(home)
  assert.equal(id, 'feedbeef', 'the legacy identity is kept — paired devices never see a stranger')

  const state = JSON.parse(fs.readFileSync(path.join(home, 'zen-remote-state.json'), 'utf8'))
  assert.equal(state.serverId, 'feedbeef', 'it now lives in the state file')
  assert.equal(fs.existsSync(path.join(home, 'zen-remote-server.json')), false, 'the legacy file is deleted after the migration')
  if (process.platform !== 'win32') {
    assert.equal((fs.statSync(path.join(home, 'zen-remote-state.json')).mode & 0o777), 0o600, 'the state file is 0600')
  }

  // A second call reads the migrated id straight from the state file.
  assert.equal(loadServerId(home), 'feedbeef')
})

test('handshake: an empty request body is accepted, non-JSON content is 400', async () => {
  const { handler } = makeParts('handshake-empty')
  const server = await startServer(handler)
  try {
    const empty = await server.fetch('/_dsh/zen-remote/relay/v1/handshake', { method: 'POST', headers: AUTH })
    assert.equal(empty.status, 200, 'the handshake takes no arguments — an absent body is fine')
    assert.equal((await empty.json()).ok, true)

    const bad = await server.fetch('/_dsh/zen-remote/relay/v1/handshake', { method: 'POST', headers: AUTH, body: '[1,2]' })
    assert.equal(bad.status, 400, 'content that IS there must still be a JSON object')
  } finally { await server.stop() }
})

test('invoke: a shared session is forwarded with args verbatim plus an abort signal', async () => {
  const parts = makeParts('invoke-ok')
  parts.store.share('session-a')
  const server = await startServer(parts.handler)
  try {
    const args = { request: { address: { kind: 'session', sessionId: 'session-a' }, throughSeq: 376, turnWindow: 30 } }
    const res = await server.fetch('/_dsh/zen-remote/relay/v1/invoke', post('/i', { namespace: 'session', method: 'page', args }, AUTH))
    assert.equal(res.status, 200)
    const body = await res.json()
    assert.equal(body.ok, true)
    assert.deepEqual(body.value, { echo: { namespace: 'session', method: 'page', args } })
    assert.equal(parts.calls.length, 1)
    assert.equal(parts.calls[0].namespace, 'session')
    assert.equal(parts.calls[0].method, 'page')
    assert.deepEqual(parts.calls[0].args, args, 'the gateway got the wire args untouched')
    assert.ok(parts.calls[0].signal instanceof AbortSignal, 'the call carries a cancellation signal')
    assert.equal(parts.calls[0].signal.aborted, false)
  } finally { await server.stop() }
})

test('handshake: 能力声明——握手回包携带 capabilities:[models/catalog]', async () => {
  // 客户端依据此能力声明决定优先调用哪个目录端点（旧 relay 无此字段时直接走旧端点）。
  const parts = makeParts('handshake-caps')
  const server = await startServer(parts.handler)
  try {
    const res = await server.fetch('/_dsh/zen-remote/relay/v1/handshake', post('/h', {}, AUTH))
    assert.equal(res.status, 200)
    const body = await res.json()
    assert.equal(body.ok, true)
    assert.ok(Array.isArray(body.capabilities), 'capabilities declared')
    assert.ok(body.capabilities.includes('models/catalog'), 'models/catalog capability present')
  } finally { await server.stop() }
})

test('invoke: 双端点平移——宿主只有旧端点时 models/catalog 自动翻译成 session/modelCatalog，结果照常过滤', async () => {
  // 兼容未迁移的旧宿主：客户端调用 models/catalog 时，
  // relay-server 在宿主边界撞 invocation-unavailable 后自动翻译重试。
  const missing = new Error('no active Remote method exports this endpoint')
  missing.code = 'gateway/invocation-unavailable'
  const parts = makeParts('invoke-t52-translate', {
    invokeImpl: (call) => {
      if (call.namespace === 'models' && call.method === 'catalog') throw missing
      if (call.namespace === 'session' && call.method === 'modelCatalog') {
        return { default: { provider: 'p', model: 'm' }, routableProviders: ['p'], groups: [{ id: 'g', name: 'G', models: [] }], failures: [{ id: 'x', name: 'X', message: '宿主内部细节不该外泄' }] }
      }
      throw new Error(`unexpected ${call.namespace}/${call.method}`)
    },
  })
  const server = await startServer(parts.handler)
  try {
    const res = await server.fetch('/_dsh/zen-remote/relay/v1/invoke', post('/i', { namespace: 'models', method: 'catalog', args: {} }, AUTH))
    assert.equal(res.status, 200)
    const body = await res.json()
    assert.equal(body.ok, true)
    assert.deepEqual(
      parts.calls.map((c) => `${c.namespace}/${c.method}`),
      ['models/catalog', 'session/modelCatalog'],
      'probe order on the host boundary: new first, legacy after the miss',
    )
    // model-catalog 结果过滤器对平移结果同构生效：failures 清空
    assert.deepEqual(body.value.failures, [], 'failures emptied by the same filter after translation')
    assert.equal(body.value.groups.length, 1)
  } finally { await server.stop() }
})

test('invoke: T52 反向平移——宿主只有新端点时旧词汇 session/modelCatalog 翻译成 models/catalog', async () => {
  // alpha 系宿主删了旧端点（alpha.4 实证 invocation-unavailable）：rc 客户端
  // 打旧端点也必须通——双向平移，两个方向互不认识对方词汇都走得通。
  const missing = new Error('no active Remote method exports this endpoint')
  missing.code = 'gateway/invocation-unavailable'
  const parts = makeParts('invoke-t52-reverse', {
    invokeImpl: (call) => {
      if (call.namespace === 'session' && call.method === 'modelCatalog') throw missing
      if (call.namespace === 'models' && call.method === 'catalog') {
        return { default: { provider: 'p', model: 'm' }, routableProviders: ['p'], groups: [], failures: [] }
      }
      throw new Error(`unexpected ${call.namespace}/${call.method}`)
    },
  })
  const server = await startServer(parts.handler)
  try {
    const res = await server.fetch('/_dsh/zen-remote/relay/v1/invoke', post('/i', { namespace: 'session', method: 'modelCatalog', args: {} }, AUTH))
    assert.equal(res.status, 200)
    const body = await res.json()
    assert.equal(body.ok, true)
    assert.deepEqual(parts.calls.map((c) => `${c.namespace}/${c.method}`), ['session/modelCatalog', 'models/catalog'])
  } finally { await server.stop() }
})

test('invoke: T52 平移不吞业务错误——端点存在但执行失败原样穿透，不回退', async () => {
  // 端点存在而业务失败（如 provider-models-unavailable）是宿主真实答案，
  // 回退会伪装成另一次调用；必须原样穿透给客户端。
  const biz = new Error('the account provider lists no model')
  biz.code = 'models/provider-models-unavailable'
  const parts = makeParts('invoke-t52-bizerr', {
    invokeImpl: (call) => { throw biz },
  })
  const server = await startServer(parts.handler)
  try {
    const res = await server.fetch('/_dsh/zen-remote/relay/v1/invoke', post('/i', { namespace: 'models', method: 'catalog', args: {} }, AUTH))
    assert.equal(res.status, 200)
    const body = await res.json()
    assert.equal(body.ok, false)
    assert.equal(body.error.code, 'models/provider-models-unavailable')
    assert.equal(parts.calls.length, 1, 'no fallback on a business failure')
  } finally { await server.stop() }
})

test('invoke: session/events ↔ session/page 双向平移——0.3/0.4 跨版本互访并穿透业务错误', async () => {
  const missing = new Error('no active Remote method exports this endpoint')
  missing.code = 'gateway/invocation-unavailable'

  // 1. 0.4 client -> old host (only session/page exists): events translates to page
  {
    const parts = makeParts('invoke-events-to-page', {
      invokeImpl: (call) => {
        if (call.namespace === 'session' && call.method === 'events') throw missing
        if (call.namespace === 'session' && call.method === 'page') {
          return {
            records: [{ type: 'event', event: { type: 'user/message', seq: 1, time: 1700000000000, data: { text: 'hi' } } }],
            hasMore: false,
            cursor: 1,
          }
        }
        throw new Error(`unexpected ${call.namespace}/${call.method}`)
      },
    })
    parts.store.share('session-a')
    const server = await startServer(parts.handler)
    try {
      const args = { request: { address: { kind: 'session', sessionId: 'session-a' }, throughSeq: 1 } }
      const res = await server.fetch('/_dsh/zen-remote/relay/v1/invoke', post('/i', { namespace: 'session', method: 'events', args }, AUTH))
      assert.equal(res.status, 200)
      const body = await res.json()
      assert.equal(body.ok, true)
      assert.equal(body.value.cursor, 1)
      assert.deepEqual(parts.calls.map((c) => `${c.namespace}/${c.method}`), ['session/events', 'session/page'])
    } finally { await server.stop() }
  }

  // 2. 0.3 client -> 0.4 host (only session/events exists): page translates to events
  {
    const parts = makeParts('invoke-page-to-events', {
      invokeImpl: (call) => {
        if (call.namespace === 'session' && call.method === 'page') throw missing
        if (call.namespace === 'session' && call.method === 'events') {
          return {
            records: [{ type: 'event', event: { type: 'user/message', seq: 2, time: 1700000001000, data: { text: 'next' } } }],
            hasMore: false,
            cursor: 2,
          }
        }
        throw new Error(`unexpected ${call.namespace}/${call.method}`)
      },
    })
    parts.store.share('session-a')
    const server = await startServer(parts.handler)
    try {
      const args = { request: { address: { kind: 'session', sessionId: 'session-a' }, throughSeq: 2 } }
      const res = await server.fetch('/_dsh/zen-remote/relay/v1/invoke', post('/i', { namespace: 'session', method: 'page', args }, AUTH))
      assert.equal(res.status, 200)
      const body = await res.json()
      assert.equal(body.ok, true)
      assert.equal(body.value.cursor, 2)
      assert.deepEqual(parts.calls.map((c) => `${c.namespace}/${c.method}`), ['session/page', 'session/events'])
    } finally { await server.stop() }
  }

  // 3. Business error passes through without fallback
  {
    const biz = new Error('session not found')
    biz.code = 'session/not-found'
    const parts = makeParts('invoke-events-bizerr', {
      invokeImpl: () => { throw biz },
    })
    parts.store.share('session-a')
    const server = await startServer(parts.handler)
    try {
      const args = { request: { address: { kind: 'session', sessionId: 'session-a' } } }
      const res = await server.fetch('/_dsh/zen-remote/relay/v1/invoke', post('/i', { namespace: 'session', method: 'events', args }, AUTH))
      assert.equal(res.status, 200)
      const body = await res.json()
      assert.equal(body.ok, false)
      assert.equal(body.error.code, 'session/not-found')
      assert.equal(parts.calls.length, 1, 'no fallback on business error')
    } finally { await server.stop() }
  }
})

test('invoke: forgePanel/requestWorktree and removed worktree RPCs translate across 0.3 and 0.4 hosts without dropping params', async () => {
  const argsInvalid = new Error('arguments do not match descriptor')
  argsInvalid.code = 'gateway/arguments-invalid'
  const missing = new Error('no active Remote method exports this endpoint')
  missing.code = 'gateway/invocation-unavailable'

  // 1. 0.3 client (sessionId, from, name) -> 0.4 host: routes to worktreeUi/requestWorktree with exact args
  {
    const parts = makeParts('invoke-wt-03-to-04', {
      invokeImpl: (call) => {
        if (call.namespace === 'forgePanel' && call.method === 'requestWorktree') throw argsInvalid
        if (call.namespace === 'worktreeUi' && call.method === 'requestWorktree') return { ok: true }
        throw new Error(`unexpected ${call.namespace}/${call.method}`)
      },
    })
    parts.store.share('session-a')
    const server = await startServer(parts.handler)
    try {
      const args = { sessionId: 'session-a', from: 'refs/heads/main', name: 'feat-x' }
      const res = await server.fetch('/_dsh/zen-remote/relay/v1/invoke', post('/i', { namespace: 'forgePanel', method: 'requestWorktree', args }, AUTH))
      assert.equal(res.status, 200)
      const body = await res.json()
      assert.equal(body.ok, true)
      assert.deepEqual(parts.calls.map((c) => [`${c.namespace}/${c.method}`, c.args]), [
        ['forgePanel/requestWorktree', args],
        ['worktreeUi/requestWorktree', args],
      ])
    } finally { await server.stop() }
  }

  // 2. 0.3 client (from, name) -> 0.4 host with worktreeUi unavailable: refuses rather than dropping params
  {
    const parts = makeParts('invoke-wt-03-to-04-missing', {
      invokeImpl: (call) => {
        if (call.namespace === 'forgePanel' && call.method === 'requestWorktree') throw argsInvalid
        if (call.namespace === 'worktreeUi' && call.method === 'requestWorktree') throw missing
        throw new Error(`unexpected ${call.namespace}/${call.method}`)
      },
    })
    parts.store.share('session-a')
    const server = await startServer(parts.handler)
    try {
      const args = { sessionId: 'session-a', from: 'refs/heads/main', name: 'feat-x' }
      const res = await server.fetch('/_dsh/zen-remote/relay/v1/invoke', post('/i', { namespace: 'forgePanel', method: 'requestWorktree', args }, AUTH))
      assert.equal(res.status, 200)
      const body = await res.json()
      assert.equal(body.ok, false)
      assert.equal(body.error.code, 'gateway/arguments-invalid')
      assert.deepEqual(parts.calls.map((c) => `${c.namespace}/${c.method}`), ['forgePanel/requestWorktree', 'worktreeUi/requestWorktree'])
    } finally { await server.stop() }
  }

  // 3. 0.3 client (from, name) -> worktreeUi error code remaps to forgePanel/*
  {
    const branchExists = new Error('branch already exists')
    branchExists.code = 'worktreeUi/branch-exists'
    const parts = makeParts('invoke-wt-err-remap', {
      invokeImpl: (call) => {
        if (call.namespace === 'forgePanel' && call.method === 'requestWorktree') throw argsInvalid
        if (call.namespace === 'worktreeUi' && call.method === 'requestWorktree') throw branchExists
        throw new Error(`unexpected ${call.namespace}/${call.method}`)
      },
    })
    parts.store.share('session-a')
    const server = await startServer(parts.handler)
    try {
      const args = { sessionId: 'session-a', from: 'refs/heads/main', name: 'feat-dup' }
      const res = await server.fetch('/_dsh/zen-remote/relay/v1/invoke', post('/i', { namespace: 'forgePanel', method: 'requestWorktree', args }, AUTH))
      assert.equal(res.status, 200)
      const body = await res.json()
      assert.equal(body.ok, false)
      assert.equal(body.error.code, 'forgePanel/branch-exists')
    } finally { await server.stop() }
  }

  // 4a. 0.4 client ({ sessionId }) -> 0.3 strict host: dual-null succeeds on first call
  {
    const parts = makeParts('invoke-wt-04-to-03-strict', {
      invokeImpl: (call) => {
        if (call.namespace === 'forgePanel' && call.method === 'requestWorktree') {
          if (!('from' in call.args) || !('name' in call.args)) throw argsInvalid
          return { mode: '0.3-strict' }
        }
        throw new Error(`unexpected ${call.namespace}/${call.method}`)
      },
    })
    parts.store.share('session-a')
    const server = await startServer(parts.handler)
    try {
      const res = await server.fetch('/_dsh/zen-remote/relay/v1/invoke', post('/i', { namespace: 'forgePanel', method: 'requestWorktree', args: { sessionId: 'session-a' } }, AUTH))
      assert.equal(res.status, 200)
      const body = await res.json()
      assert.equal(body.ok, true)
      assert.equal(parts.calls.length, 1)
      assert.deepEqual(parts.calls[0].args, { sessionId: 'session-a', from: null, name: null })
    } finally { await server.stop() }
  }

  // 4b. 0.4 client ({ sessionId }) -> 0.3 SRC host (omitted args would throw TypeError/internal): dual-null succeeds on first call
  {
    const parts = makeParts('invoke-wt-04-to-03-src', {
      invokeImpl: (call) => {
        if (call.namespace === 'forgePanel' && call.method === 'requestWorktree') {
          if (call.args.from === undefined || call.args.name === undefined) {
            throw new TypeError("Cannot read properties of undefined (reading 'length')")
          }
          return { mode: '0.3-src' }
        }
        throw new Error(`unexpected ${call.namespace}/${call.method}`)
      },
    })
    parts.store.share('session-a')
    const server = await startServer(parts.handler)
    try {
      const res = await server.fetch('/_dsh/zen-remote/relay/v1/invoke', post('/i', { namespace: 'forgePanel', method: 'requestWorktree', args: { sessionId: 'session-a' } }, AUTH))
      assert.equal(res.status, 200)
      const body = await res.json()
      assert.equal(body.ok, true)
      assert.equal(parts.calls.length, 1)
      assert.deepEqual(parts.calls[0].args, { sessionId: 'session-a', from: null, name: null })
    } finally { await server.stop() }
  }

  // 4c. 0.4 client ({ sessionId }) -> 0.4 strict host: dual-null rejected with gateway/arguments-invalid, falls back to { sessionId }
  {
    const parts = makeParts('invoke-wt-04-to-04-strict', {
      invokeImpl: (call) => {
        if (call.namespace === 'forgePanel' && call.method === 'requestWorktree') {
          if ('from' in call.args || 'name' in call.args) throw argsInvalid
          return { mode: '0.4-strict' }
        }
        throw new Error(`unexpected ${call.namespace}/${call.method}`)
      },
    })
    parts.store.share('session-a')
    const server = await startServer(parts.handler)
    try {
      const res = await server.fetch('/_dsh/zen-remote/relay/v1/invoke', post('/i', { namespace: 'forgePanel', method: 'requestWorktree', args: { sessionId: 'session-a' } }, AUTH))
      assert.equal(res.status, 200)
      const body = await res.json()
      assert.equal(body.ok, true)
      assert.equal(parts.calls.length, 2)
      assert.deepEqual(parts.calls[0].args, { sessionId: 'session-a', from: null, name: null })
      assert.deepEqual(parts.calls[1].args, { sessionId: 'session-a' })
    } finally { await server.stop() }
  }

  // 4d. 0.4 client ({ sessionId }) -> internal error must NEVER replay the write
  {
    const internalErr = new Error('boom')
    internalErr.code = 'internal'
    const parts = makeParts('invoke-wt-04-no-replay-internal', {
      invokeImpl: () => { throw internalErr },
    })
    parts.store.share('session-a')
    const server = await startServer(parts.handler)
    try {
      const res = await server.fetch('/_dsh/zen-remote/relay/v1/invoke', post('/i', { namespace: 'forgePanel', method: 'requestWorktree', args: { sessionId: 'session-a' } }, AUTH))
      assert.equal(res.status, 200)
      const body = await res.json()
      assert.equal(body.ok, false)
      assert.equal(parts.calls.length, 1, 'internal error must never replay requestWorktree')
    } finally { await server.stop() }
  }

  // 5. Removed 0.4 forgePanel/* worktree RPCs fall back to worktreeUi/* on endpoint-missing
  for (const [method, args] of [
    ['worktreeCleanup', { sessionId: 'session-a', revision: null }],
    ['worktreeBases', { sessionId: 'session-a', query: '' }],
    ['cancelWorktree', { sessionId: 'session-a' }],
    ['stopCreation', { sessionId: 'session-a' }],
    ['retryWorktree', { sessionId: 'session-a', fetch: true }],
    ['continueInProject', { sessionId: 'session-a' }],
  ]) {
    const parts = makeParts(`invoke-wt-sib-${method}`, {
      invokeImpl: (call) => {
        if (call.namespace === 'forgePanel' && call.method === method) throw missing
        if (call.namespace === 'worktreeUi' && call.method === method) return { via: 'worktreeUi', method }
        throw new Error(`unexpected ${call.namespace}/${call.method}`)
      },
    })
    parts.store.share('session-a')
    const server = await startServer(parts.handler)
    try {
      const res = await server.fetch('/_dsh/zen-remote/relay/v1/invoke', post('/i', { namespace: 'forgePanel', method, args }, AUTH))
      assert.equal(res.status, 200)
      const body = await res.json()
      assert.equal(body.ok, true)
      assert.deepEqual(body.value, { via: 'worktreeUi', method })
      assert.deepEqual(parts.calls.map((c) => `${c.namespace}/${c.method}`), [`forgePanel/${method}`, `worktreeUi/${method}`])
    } finally { await server.stop() }
  }

  // 6. R3: session/control syncProjections on share emits one batched frame preserving both sessionWorktree and authoritative null forgeWorktree
  {
    const wt = {
      path: '/srv/wt/feat',
      branch: 'feat',
      from: 'refs/heads/main',
      baseCommit: 'abcdef1234',
      repositoryRoot: '/srv/repo',
    }
    const parts = makeParts('control-sync-batched-wt', {
      stream: (call) => (async function* () {
        yield { type: 'baseline', value: { projections: {} } }
        await new Promise((resolve) => {
          if (call.signal?.aborted) resolve()
          else call.signal?.addEventListener('abort', resolve, { once: true })
        })
      })(),
      invokeImpl: (call) => {
        if (call.namespace === 'session' && call.method === 'projections') {
          return { asOfSeq: 7, values: { sessionWorktree: wt, forgeWorktree: null } }
        }
        throw new Error(`unexpected ${call.namespace}/${call.method}`)
      },
    })
    const server = await startServer(parts.handler)
    const ac = new AbortController()
    try {
      const res = await server.fetch('/_dsh/zen-remote/relay/v1/stream', {
        method: 'POST',
        headers: { ...AUTH, 'Content-Type': 'application/json' },
        body: JSON.stringify({ namespace: 'session', method: 'control', args: {} }),
        signal: ac.signal,
      })
      assert.equal(res.status, 200)
      const reader = res.body.getReader()
      const dec = new TextDecoder()
      let buf = ''
      const readLine = async () => {
        while (!buf.includes('\n')) {
          const { value, done } = await reader.read()
          if (done) return undefined
          buf += dec.decode(value, { stream: true })
        }
        const idx = buf.indexOf('\n')
        const line = buf.slice(0, idx)
        buf = buf.slice(idx + 1)
        return JSON.parse(line)
      }
      const first = await readLine()
      assert.equal(first.frame.type, 'baseline')
      parts.store.share('session-a')
      const synced = await readLine()
      assert.equal(synced.type, 'frame')
      assert.deepEqual(synced.frame, {
        type: 'projection',
        sessionId: 'session-a',
        seq: 7,
        changes: [
          { key: 'sessionWorktree', val: wt },
          { key: 'forgeWorktree', val: null },
        ],
      })
    } finally {
      ac.abort()
      await server.stop()
    }
  }
})

test('invoke: request.sessionId methods forward through the same gate', async () => {
  const parts = makeParts('invoke-sessionid')
  parts.store.share('session-a')
  const server = await startServer(parts.handler)
  try {
    const args = { request: { sessionId: 'session-a', title: '新名字' } }
    const res = await server.fetch('/_dsh/zen-remote/relay/v1/invoke', post('/i', { namespace: 'session', method: 'rename', args }, AUTH))
    assert.equal(res.status, 200)
    assert.equal((await res.json()).ok, true)
    assert.deepEqual(parts.calls[0].args, args)
  } finally { await server.stop() }
})

test('invoke: a subagent address is judged by its shared child and parent', async () => {
  const parts = makeParts('invoke-subagent', {
    parentOf: (id) => (id === 'session-child' ? 'session-parent' : undefined),
  })
  parts.store.share('session-parent')
  const server = await startServer(parts.handler)
  try {
    const args = { request: { address: { kind: 'subagent', parentSessionId: 'session-parent', childSessionId: 'session-child', mode: 'continuable' } } }
    const res = await server.fetch('/_dsh/zen-remote/relay/v1/invoke', post('/i', { namespace: 'session', method: 'page', args }, AUTH))
    assert.equal(res.status, 200)
    assert.equal((await res.json()).ok, true)
  } finally { await server.stop() }
})

test('invoke: parentOf wiring — a child of a shared ancestor passes through the injected lookup', async () => {
  const parts = makeParts('invoke-parentof', {
    parentOf: (id) => (id === 'session-child' ? 'session-parent' : undefined),
    rows: [JOB('job-child', 'session-child')],
  })
  parts.store.share('session-parent')
  const server = await startServer(parts.handler)
  try {
    const args = { request: { sessionId: 'session-child', jobId: 'job-child' } }
    const res = await server.fetch('/_dsh/zen-remote/relay/v1/invoke', post('/i', { namespace: 'job', method: 'kill', args }, AUTH))
    assert.equal(res.status, 200, 'the child borrows the parent share through parentOf')
    assert.equal((await res.json()).ok, true)
  } finally { await server.stop() }
})

test('invoke: the three reviewer bypasses are 403 and never reach the gateway', async () => {
  const parts = makeParts('invoke-bypass')
  parts.store.share('S-shared')
  const server = await startServer(parts.handler)
  try {
    const bypasses = [
      ['schedule/update + decoy', { namespace: 'schedule', method: 'update', args: { request: { id: 's1', sessionId: 'S-shared' } } }, 'forbidden-method'],
      ['dynamicCordisRunner/invoke + agentId + decoy', { namespace: 'dynamicCordisRunner', method: 'invoke', args: { agentId: 'VICTIM', request: { code: 'x', sessionId: 'S-shared' } } }, 'forbidden-method'],
      // T31 registered subagents/prompt (judged by the parent): the decoy no
      // longer buys a forbidden-method — the unshared PARENT refuses, and the
      // padded shared sessionId changes nothing.
      ['subagents/prompt + parentSessionId + decoy', { namespace: 'subagents', method: 'prompt', args: { request: { requestId: 'r', parentSessionId: 'VICTIM', childSessionId: 'C', mode: 'continuable', delivery: 'queue', content: [{ type: 'text', text: 'hi' }], sessionId: 'S-shared' } } }, 'not-shared'],
    ]
    for (const [label, body, code] of bypasses) {
      const res = await server.fetch('/_dsh/zen-remote/relay/v1/invoke', post('/i', body, AUTH))
      assert.equal(res.status, 403, label)
      assert.deepEqual(await res.json(), { ok: false, error: { code } }, label)
    }
    assert.equal(parts.calls.length, 0, 'none of the bypass attempts reached the gateway')
  } finally { await server.stop() }
})

test('invoke: a stream-only method is forbidden on the invoke route', async () => {
  const parts = makeParts('invoke-stream')
  parts.store.share('session-a')
  const server = await startServer(parts.handler)
  try {
    for (const body of [
      { namespace: 'session', method: 'follow', args: { request: { address: { kind: 'session', sessionId: 'session-a' } } } },
      { namespace: 'job', method: 'list', args: { request: { sessionId: 'session-a' } } },
    ]) {
      const res = await server.fetch('/_dsh/zen-remote/relay/v1/invoke', post('/i', body, AUTH))
      assert.equal(res.status, 403, `${body.namespace}/${body.method} streams via T22b, never invokes`)
      assert.deepEqual(await res.json(), { ok: false, error: { code: 'forbidden-method' } })
    }
    assert.equal(parts.calls.length, 0)
  } finally { await server.stop() }
})

test('invoke: an unshared session is a 403 not-shared and never reaches the gateway', async () => {
  const parts = makeParts('invoke-unshared')
  const server = await startServer(parts.handler)
  try {
    const res = await server.fetch('/_dsh/zen-remote/relay/v1/invoke', post('/i', { namespace: 'session', method: 'page', args: { request: { address: { kind: 'session', sessionId: 'session-secret' } } } }, AUTH))
    assert.equal(res.status, 403)
    assert.deepEqual(await res.json(), { ok: false, error: { code: 'not-shared' } })
    assert.equal(parts.calls.length, 0)
  } finally { await server.stop() }
})

test('invoke: unregistered methods are 403 forbidden-method, registered ones without an id are no-session', async () => {
  const parts = makeParts('invoke-registry')
  const server = await startServer(parts.handler)
  try {
    // fake's echo value carries no items array, so it passes through as-is.
    const list = await server.fetch('/_dsh/zen-remote/relay/v1/invoke', post('/i', { namespace: 'session', method: 'list', args: { _request: {} } }, AUTH))
    assert.equal(list.status, 200, 'session/list invokes through the filtered controlled path')
    assert.equal((await list.json()).ok, true)

    const withDecoy = await server.fetch('/_dsh/zen-remote/relay/v1/invoke', post('/i', { namespace: 'anything', method: 'else', args: { request: { sessionId: 'whatever' } } }, AUTH))
    assert.equal(withDecoy.status, 403)
    assert.deepEqual(await withDecoy.json(), { ok: false, error: { code: 'forbidden-method' } }, 'unknown methods refuse even when a request object rides along')

    const noId = await server.fetch('/_dsh/zen-remote/relay/v1/invoke', post('/i', { namespace: 'session', method: 'projections', args: {} }, AUTH))
    assert.equal(noId.status, 403)
    assert.deepEqual(await noId.json(), { ok: false, error: { code: 'no-session' } }, 'a registered method with no id in its field is no-session')
  } finally { await server.stop() }
})

test('invoke: session/modelCatalog leaves with its failures emptied (T52-fix)', async () => {
  // The host's per-group failure text is its own load error (endpoint URLs,
  // credential states); the sub-client discards `failures` anyway, so the
  // route scrubs them (relay-filter.ts filterModelCatalogResult) while the
  // groups travel whole.
  const catalog = {
    default: { provider: 'codex', model: 'sol' },
    routableProviders: ['codex'],
    groups: [{ id: 'codex', name: 'Codex', models: [{ id: 'sol', name: 'Sol' }] }],
    failures: [{ id: 'broken', name: 'Broken', message: 'POST https://secret.example/v1 failed: 401 bad key' }],
  }
  const parts = makeParts('invoke-model-catalog', { value: catalog })
  const server = await startServer(parts.handler)
  try {
    const res = await server.fetch('/_dsh/zen-remote/relay/v1/invoke', post('/i', { namespace: 'session', method: 'modelCatalog', args: {} }, AUTH))
    assert.equal(res.status, 200)
    const body = await res.json()
    assert.equal(body.ok, true)
    assert.deepEqual(body.value.groups, catalog.groups, 'the groups travel whole')
    assert.deepEqual(body.value.default, catalog.default)
    assert.deepEqual(body.value.failures, [], 'the failure texts never leave the box')
    assert.equal(parts.calls.length, 1)
    const call = parts.calls[0]
    assert.deepEqual({ namespace: call.namespace, method: call.method, args: call.args }, {
      namespace: 'session',
      method: 'modelCatalog',
      args: {},
    })
  } finally { await server.stop() }
})

test('invoke: a DSH error (string code) is passed through with a clipped message', async () => {
  const err = new Error('Remote invocation "session/page" is unavailable')
  err.code = 'gateway/invocation-unavailable'
  const parts = makeParts('invoke-throw', { throw: err })
  parts.store.share('session-a')
  const server = await startServer(parts.handler)
  try {
    const res = await server.fetch('/_dsh/zen-remote/relay/v1/invoke', post('/i', { namespace: 'session', method: 'page', args: { request: { address: { kind: 'session', sessionId: 'session-a' } } } }, AUTH))
    assert.equal(res.status, 200, 'gateway failures are business answers, not transport errors')
    const body = await res.json()
    assert.equal(body.ok, false)
    assert.equal(body.error.code, 'gateway/invocation-unavailable')
    assert.equal(body.error.message, 'Remote invocation "session/page" is unavailable')
  } finally { await server.stop() }
})

test('invoke: a code-less error reports internal with NO message, long DSH messages clip to 500', async () => {
  const parts = makeParts('invoke-internal', { throw: new Error('/absolute/server/path leaked') })
  parts.store.share('session-a')
  const server = await startServer(parts.handler)
  try {
    const internal = await server.fetch('/_dsh/zen-remote/relay/v1/invoke', post('/i', { namespace: 'session', method: 'page', args: { request: { address: { kind: 'session', sessionId: 'session-a' } } } }, AUTH))
    assert.equal(internal.status, 200)
    const body = await internal.json()
    assert.deepEqual(body, { ok: false, error: { code: 'internal' } }, 'no message field at all — internal paths stay internal')
  } finally { await server.stop() }

  const long = new Error('x'.repeat(2000))
  long.code = 'session/too-long'
  const parts2 = makeParts('invoke-long', { throw: long })
  parts2.store.share('session-a')
  const server2 = await startServer(parts2.handler)
  try {
    const res = await server2.fetch('/_dsh/zen-remote/relay/v1/invoke', post('/i', { namespace: 'session', method: 'page', args: { request: { address: { kind: 'session', sessionId: 'session-a' } } } }, AUTH))
    const body = await res.json()
    assert.equal(body.error.code, 'session/too-long')
    assert.equal(body.error.message.length, 500)
  } finally { await server2.stop() }
})

test('invoke: a Node system error (ENOENT) reports internal with NO path-leaking message', async () => {
  // 4b: Node errors carry string `code`s too, and their messages quote
  // server-side absolute paths. Only the DSH `namespace/name` code shape
  // travels with a message.
  const enoent = Object.assign(new Error("ENOENT: no such file or directory, open '/Users/x/secret'"), { code: 'ENOENT' })
  const parts = makeParts('invoke-enoent', { throw: enoent })
  parts.store.share('session-a')
  const server = await startServer(parts.handler)
  try {
    const res = await server.fetch('/_dsh/zen-remote/relay/v1/invoke', post('/i', { namespace: 'session', method: 'page', args: { request: { address: { kind: 'session', sessionId: 'session-a' } } } }, AUTH))
    assert.equal(res.status, 200)
    const body = await res.json()
    assert.deepEqual(body, { ok: false, error: { code: 'internal' } })
    assert.equal(JSON.stringify(body).includes('/Users/x'), false, 'the server path never leaves')
  } finally { await server.stop() }
})

test('invoke: a */internal DSH code keeps its code but drops the message (CP4)', async () => {
  // `gateway/internal` is the server calling its own failure by name — the
  // message that rides it quotes server-side facts, so only the code travels.
  const err = Object.assign(new Error('host internals: /Users/x/.dsh broke'), { code: 'gateway/internal' })
  const parts = makeParts('invoke-gw-internal', { throw: err })
  parts.store.share('session-a')
  const server = await startServer(parts.handler)
  try {
    const res = await server.fetch('/_dsh/zen-remote/relay/v1/invoke', post('/i', { namespace: 'session', method: 'page', args: { request: { address: { kind: 'session', sessionId: 'session-a' } } } }, AUTH))
    assert.equal(res.status, 200)
    const body = await res.json()
    assert.deepEqual(body, { ok: false, error: { code: 'gateway/internal' } }, 'the code stays, the message goes')
    assert.equal(JSON.stringify(body).includes('/Users/x'), false)
  } finally { await server.stop() }
})

test('invoke: more than 32 in-flight invokes on one device get 429 too-many-invokes, and the budget frees up after', async () => {
  let release = () => {}
  const drained = new Promise((resolve) => { release = resolve })
  const parts = makeParts('invoke-budget')
  parts.store.share('session-a')
  // Park every forwarded call at the gateway until the test says go.
  parts.gateway.invoke = async (call) => {
    parts.calls.push(call)
    await drained
    return { echo: call.method }
  }
  let activeHandlers = 0
  const server = await startServer(async (req, res) => {
    activeHandlers += 1
    try {
      await parts.handler(req, res)
    } finally {
      activeHandlers -= 1
    }
  })
  const inFlight = []
  const teardownAbort = new AbortController()
  try {
    const args = { request: { address: { kind: 'session', sessionId: 'session-a' } } }
    for (let i = 0; i < 32; i++) {
      const reqPromise = server.fetch('/_dsh/zen-remote/relay/v1/invoke', {
        ...post('/i', { namespace: 'session', method: 'page', args }, AUTH),
        signal: teardownAbort.signal,
      })
      reqPromise.catch(() => {})
      inFlight.push(reqPromise)
    }
    await waitFor(() => parts.calls.length === 32, { timeoutMs: 2000, label: '32 in-flight invokes to reach gateway' })
    assert.equal(parts.calls.length, 32, 'the first thirty-two sit at the gateway')

    const over = await server.fetch('/_dsh/zen-remote/relay/v1/invoke', {
      ...post('/i', { namespace: 'session', method: 'page', args }, AUTH),
      signal: AbortSignal.timeout(2000),
    })
    assert.equal(over.status, 429, 'the thirty-third concurrent invoke is over the device budget')
    assert.deepEqual(await over.json(), { ok: false, error: { code: 'too-many-invokes' } })
    assert.equal(parts.calls.length, 32, 'the refused one never reached the gateway')

    release()
    for (const res of await Promise.all(inFlight)) {
      assert.equal(res.status, 200)
      await res.arrayBuffer()
    }
    await waitFor(() => activeHandlers === 0, { timeoutMs: 2000, label: 'server handlers to release invoke budget' })
    const again = await server.fetch('/_dsh/zen-remote/relay/v1/invoke', {
      ...post('/i', { namespace: 'session', method: 'page', args }, AUTH),
      signal: AbortSignal.timeout(2000),
    })
    assert.equal(again.status, 200, 'after the drain the budget is free again')
    await again.arrayBuffer()
  } finally {
    release()
    teardownAbort.abort()
    const drain = (async () => {
      const settled = await Promise.allSettled(inFlight)
      await Promise.allSettled(
        settled
          .filter((entry) => entry.status === 'fulfilled' && !entry.value.bodyUsed)
          .map((entry) => entry.value.arrayBuffer()),
      )
    })()
    let drainTimer
    await Promise.race([
      drain,
      new Promise((resolve) => {
        drainTimer = setTimeout(resolve, 2000)
      }),
    ])
    clearTimeout(drainTimer)
    await server.stop()
  }
})

test('invoke: job/kill forwards when the job belongs to the claimed session', async () => {
  const parts = makeParts('kill-owned', { rows: [JOB('job-1', 'session-a'), JOB('job-2', undefined), JOB('job-3', 'session-b')] })
  parts.store.share('session-a')
  const server = await startServer(parts.handler)
  try {
    const res = await server.fetch('/_dsh/zen-remote/relay/v1/invoke', post('/i', { namespace: 'job', method: 'kill', args: { request: { sessionId: 'session-a', jobId: 'job-1' } } }, AUTH))
    assert.equal(res.status, 200)
    assert.equal((await res.json()).ok, true)
    assert.equal(parts.calls.length, 1, 'the kill reached the gateway')
    // The throwaway job/list probe ran through the stream carrier.
    assert.equal(parts.streamCalls.length, 1)
    assert.equal(parts.streamCalls[0].method, 'list')
  } finally { await server.stop() }
})

test('invoke: job/kill refuses foreign and ownerless jobs, and a cache hit skips the probe', async () => {
  const parts = makeParts('kill-foreign', { rows: [JOB('job-2', undefined), JOB('job-3', 'session-b')] })
  parts.store.share('session-a')
  const server = await startServer(parts.handler)
  try {
    for (const jobId of ['job-2', 'job-3', 'job-unknown']) {
      const res = await server.fetch('/_dsh/zen-remote/relay/v1/invoke', post('/i', { namespace: 'job', method: 'kill', args: { request: { sessionId: 'session-a', jobId } } }, AUTH))
      assert.equal(res.status, 403, `${jobId} is not owned by the claimed session`)
      assert.deepEqual(await res.json(), { ok: false, error: { code: 'forbidden' } })
    }
    assert.equal(parts.calls.length, 0, 'no kill ever reached the gateway')
  } finally { await server.stop() }

  // The probe reads whatever the fake's job/list reports — an owned job the
  // list DOES mention goes through.
  const parts2 = makeParts('kill-probe-owned', { rows: [JOB('job-9', 'session-a')] })
  parts2.store.share('session-a')
  const server2 = await startServer(parts2.handler)
  try {
    const res = await server2.fetch('/_dsh/zen-remote/relay/v1/invoke', post('/i', { namespace: 'job', method: 'kill', args: { request: { sessionId: 'session-a', jobId: 'job-9' } } }, AUTH))
    assert.equal(res.status, 200, 'the probe found the job owned by the claimed session')
    assert.equal((await res.json()).ok, true)
  } finally { await server2.stop() }
})

test('invoke: a client disconnect aborts the signal the gateway call received', async () => {
  const parts = makeParts('invoke-abort')
  // The fake gateway hangs until its signal aborts. `reached` resolves when
  // the call arrives; `settled` only resolves THROUGH the abort listener, so
  // awaiting it proves the hang-up actually reached the gateway call.
  let sawAborted
  let reachedResolve
  const reached = new Promise((resolve) => { reachedResolve = resolve })
  // `settled` resolves ONLY through the abort listener, so awaiting it
  // proves the hang-up actually reached the gateway call. The listener must
  // resolve BOTH promises: the inner one (which the route awaits) and the
  // outer `settled` (the executor's return value would be discarded — the
  // one-test bug that made this exact wiring look like a lost abort).
  const settled = new Promise((resolve) => {
    parts.gateway.invoke = (call) => new Promise((resolveCall) => {
      call.signal.addEventListener('abort', () => {
        sawAborted = call.signal.aborted
        resolveCall(true)
        resolve(true)
      })
      reachedResolve()
    })
  })
  parts.store.share('session-a')
  const server = await startServer(parts.handler)
  try {
    // A raw node:http client, not fetch: the desktop client IS a Node
    // process hanging up mid-call, and req.destroy() tears the socket down
    // deterministically. (fetch/undici can leave the pooled socket open for
    // seconds after an abort — the hang-up this route must honor is the
    // connection closing, which destroy() models faithfully.)
    let clientError = null
    const req = http.request({
      host: '127.0.0.1', port: server.port, method: 'POST',
      path: '/_dsh/zen-remote/relay/v1/invoke',
      headers: { ...AUTH, 'content-type': 'application/json' }, agent: false,
    }, () => {})
    req.on('error', (e) => { clientError = e })
    req.end(JSON.stringify({ namespace: 'session', method: 'page', args: { request: { address: { kind: 'session', sessionId: 'session-a' } } } }))
    await reached
    // Abort a settled, pending call — the handshake-free state the route
    // actually guards — where teardown propagates in milliseconds.
    await new Promise((resolve) => setTimeout(resolve, 100))
    req.destroy()
    let timer
    const outcome = await Promise.race([
      settled,
      new Promise((resolve) => { timer = setTimeout(() => resolve('timeout'), 5000) }),
    ]).finally(() => clearTimeout(timer))
    assert.equal(outcome, true, 'the abort listener on the gateway signal fired (no timeout)')
    assert.equal(sawAborted, true, 'the gateway call saw signal.aborted === true')
    assert.ok(clientError !== null || req.destroyed, 'the client really hung up')
  } finally { await server.stop() }
})

test('invoke: malformed bodies and fields are 400 bad-request', async () => {
  const parts = makeParts('invoke-bad')
  const server = await startServer(parts.handler)
  try {
    const cases = [
      ['unparsable JSON', 'not-json'],
      ['JSON array', '[]'],
      ['JSON scalar', '42'],
      ['missing method', JSON.stringify({ namespace: 'session', args: {} })],
      ['empty namespace', JSON.stringify({ namespace: '', method: 'page', args: {} })],
      ['non-string method', JSON.stringify({ namespace: 'session', method: 3, args: {} })],
      ['args not an object', JSON.stringify({ namespace: 'session', method: 'page', args: 'x' })],
      ['args is an array', JSON.stringify({ namespace: 'session', method: 'page', args: [] })],
    ]
    for (const [label, body] of cases) {
      const res = await server.fetch('/_dsh/zen-remote/relay/v1/invoke', { method: 'POST', headers: { ...AUTH, 'content-type': 'application/json' }, body })
      assert.equal(res.status, 400, label)
      assert.deepEqual(await res.json(), { ok: false, error: { code: 'bad-request' } }, label)
    }
    assert.equal(parts.calls.length, 0, 'nothing malformed reached the gateway')
  } finally { await server.stop() }
})

test('stream: a body past the 1 MiB cap drains and answers 413 payload-too-large', async () => {
  // The generic ceiling lives on (invoke now carries the prompt-sized one):
  // the stream route still refuses a body over 1 MiB — as 413, distinct
  // from a 400 malformed-JSON answer.
  const parts = makeParts('stream-big')
  const server = await startServer(parts.handler)
  try {
    const body = JSON.stringify({ namespace: 'session', method: 'follow', args: { request: { address: { kind: 'session', sessionId: 'session-a' } }, pad: 'x'.repeat(1024 * 1024) } })
    assert.ok(body.length > 1024 * 1024)
    const res = await server.fetch('/_dsh/zen-remote/relay/v1/stream', { method: 'POST', headers: { ...AUTH, 'content-type': 'application/json' }, body })
    assert.equal(res.status, 413)
    assert.deepEqual(await res.json(), { ok: false, error: { code: 'payload-too-large', details: {} } })
    assert.equal(parts.streamCalls.length, 0)
  } finally { await server.stop() }
})

test('invoke: a body over the generic 1 MiB cap now parses (T31 prompt headroom)', async () => {
  // The prompt routes carry inline images far past 1 MiB, so the invoke
  // route widened its ceiling — a ~2 MiB body reaches the access table
  // instead of dying in the body reader.
  const parts = makeParts('invoke-upload-size')
  parts.store.share('session-a')
  const server = await startServer(parts.handler)
  try {
    const body = JSON.stringify({ namespace: 'fileUploads', method: 'upload', args: { agentId: 'session-a', request: { data: 'A'.repeat(2 * 1024 * 1024), name: 'big.png' } } })
    assert.ok(body.length > 1024 * 1024)
    const res = await server.fetch('/_dsh/zen-remote/relay/v1/invoke', { method: 'POST', headers: { ...AUTH, 'content-type': 'application/json' }, body })
    assert.equal(res.status, 200)
    assert.equal((await res.json()).ok, true)
    assert.equal(parts.calls.length, 1)
    assert.equal(parts.calls[0].namespace, 'fileUploads')
  } finally { await server.stop() }
})

test('invoke: accepts payload up to maxInvokeBodyBytes (production ceiling MAX_INVOKE_BODY_BYTES = 72 MiB) and drains oversize with 413 payload-too-large', async () => {
  assert.equal(MAX_INVOKE_BODY_BYTES, 72 * 1024 * 1024, 'production invoke body ceiling stays at 72 MiB for 50 MiB base64 inline images')
  const cap = 64 * 1024
  const parts = makeParts('invoke-huge', { maxInvokeBodyBytes: cap })
  parts.store.share('session-a')
  const server = await startServer(parts.handler)
  try {
    const allowedBody = JSON.stringify({ namespace: 'fileUploads', method: 'upload', args: { agentId: 'session-a', request: { data: 'A'.repeat(60 * 1024) } } })
    assert.ok(allowedBody.length <= cap, 'allowed payload must fit inside maxInvokeBodyBytes')
    const okRes = await server.fetch('/_dsh/zen-remote/relay/v1/invoke', { method: 'POST', headers: { ...AUTH, 'content-type': 'application/json' }, body: allowedBody })
    assert.equal(okRes.status, 200)
    assert.equal(parts.calls.length, 1)

    const overBody = JSON.stringify({ namespace: 'fileUploads', method: 'upload', args: { agentId: 'session-a', request: { data: 'A'.repeat(cap + 1024) } } })
    assert.ok(overBody.length > cap)
    const res = await server.fetch('/_dsh/zen-remote/relay/v1/invoke', { method: 'POST', headers: { ...AUTH, 'content-type': 'application/json' }, body: overBody })
    assert.equal(res.status, 413, 'oversize is 413 — a 400 would read as malformed JSON')
    assert.deepEqual(await res.json(), { ok: false, error: { code: 'payload-too-large', details: {} } })
    assert.equal(parts.calls.length, 1)
  } finally { await server.stop() }
})

test('invoke: the production default ceiling rejects a declared 72 MiB + 1 body with 413 and does not reject exactly 72 MiB', async () => {
  const { EventEmitter } = require('node:events')
  const parts = makeParts('invoke-default-ceiling')
  parts.store.share('session-a')

  const invokeWithDeclaredLength = async (contentLength) => {
    const req = Object.assign(new EventEmitter(), {
      method: 'POST',
      url: '/_dsh/zen-remote/relay/v1/invoke',
      headers: {
        ...AUTH,
        'content-type': 'application/json',
        'content-length': String(contentLength),
      },
      socket: { remoteAddress: '127.0.0.1' },
    })
    const headers = new Map()
    let statusCode = 0
    const chunks = []
    const res = Object.assign(new EventEmitter(), {
      statusCode,
      headersSent: false,
      writableEnded: false,
      destroyed: false,
      setHeader(name, value) { headers.set(name.toLowerCase(), value) },
      getHeader(name) { return headers.get(name.toLowerCase()) },
      writeHead(code) { this.statusCode = code; this.headersSent = true; return this },
      end(chunk) {
        if (chunk !== undefined) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)))
        this.writableEnded = true
        this.emit('finish')
      },
      destroy() { this.destroyed = true; this.emit('close') },
    })
    const pending = parts.handler(req, res)
    req.emit('end')
    await pending
    return {
      status: res.statusCode,
      body: JSON.parse(Buffer.concat(chunks).toString('utf8')),
    }
  }

  const overLimit = await invokeWithDeclaredLength(MAX_INVOKE_BODY_BYTES + 1)
  assert.equal(overLimit.status, 413, 'declared 72 MiB + 1 is rejected by the production default Content-Length gate')
  assert.deepEqual(overLimit.body, { ok: false, error: { code: 'payload-too-large', details: {} } })
  assert.equal(parts.calls.length, 0)

  const atLimit = await invokeWithDeclaredLength(MAX_INVOKE_BODY_BYTES)
  assert.equal(atLimit.status, 400, 'declared exactly 72 MiB passes the Content-Length gate and reaches body validation')
  assert.deepEqual(atLimit.body, { ok: false, error: { code: 'bad-request' } })
  assert.equal(parts.calls.length, 0)
})

test('invoke: malformed JSON stays a 400, distinct from the 413 oversize answer', async () => {
  const parts = makeParts('invoke-bad-json')
  const server = await startServer(parts.handler)
  try {
    const res = await server.fetch('/_dsh/zen-remote/relay/v1/invoke', { method: 'POST', headers: { ...AUTH, 'content-type': 'application/json' }, body: '{"namespace": "session", ' })
    assert.equal(res.status, 400)
    assert.deepEqual(await res.json(), { ok: false, error: { code: 'bad-request' } })
    assert.equal(parts.calls.length, 0)
  } finally { await server.stop() }
})

test('unshare: a session in the table is closed with reason client', async () => {
  const parts = makeParts('unshare-ok')
  parts.store.share('session-a')
  const reasons = []
  parts.store.subscribe((event) => { if (event.type === 'unshared') reasons.push([event.sessionId, event.reason]) })
  const server = await startServer(parts.handler)
  try {
    const res = await server.fetch('/_dsh/zen-remote/relay/v1/unshare', post('/u', { sessionId: 'session-a' }, AUTH))
    assert.equal(res.status, 200)
    assert.deepEqual(await res.json(), { ok: true })
    assert.equal(parts.store.isShared('session-a'), false)
    assert.deepEqual(reasons, [['session-a', 'client']], 'the close is a desktop-client act, not a manual one')
  } finally { await server.stop() }
})

test('unshare: a session outside the table is 403 not-shared — children cannot be closed alone', async () => {
  // parentOf says session-child hangs under a shared parent: isAccessible
  // would answer true, but the route deliberately consults the TABLE only
  // (a child leaves remote access with its family or not at all).
  const parts = makeParts('unshare-child', { parentOf: (id) => (id === 'session-child' ? 'session-parent' : undefined) })
  parts.store.share('session-parent')
  const server = await startServer(parts.handler)
  try {
    const child = await server.fetch('/_dsh/zen-remote/relay/v1/unshare', post('/u', { sessionId: 'session-child' }, AUTH))
    assert.equal(child.status, 403)
    assert.deepEqual(await child.json(), { ok: false, error: { code: 'not-shared' } })
    assert.equal(parts.store.isShared('session-parent'), true, 'the parent share is untouched')

    const stranger = await server.fetch('/_dsh/zen-remote/relay/v1/unshare', post('/u', { sessionId: 'never-shared' }, AUTH))
    assert.equal(stranger.status, 403)
    assert.deepEqual(await stranger.json(), { ok: false, error: { code: 'not-shared' } })
  } finally { await server.stop() }
})

test('unshare: malformed bodies and fields are 400, bad auth is the uniform 401', async () => {
  const parts = makeParts('unshare-bad')
  parts.store.share('session-a')
  const server = await startServer(parts.handler)
  try {
    const cases = [
      ['no body', { method: 'POST', headers: AUTH }],
      ['missing sessionId', post('/u', {}, AUTH)],
      ['empty sessionId', post('/u', { sessionId: '' }, AUTH)],
      ['non-string sessionId', post('/u', { sessionId: 3 }, AUTH)],
    ]
    for (const [label, opts] of cases) {
      const res = await server.fetch('/_dsh/zen-remote/relay/v1/unshare', opts)
      assert.equal(res.status, 400, label)
      assert.deepEqual(await res.json(), { ok: false, error: { code: 'bad-request' } }, label)
    }
    assert.equal(parts.store.isShared('session-a'), true, 'nothing was closed')

    const anonymous = await server.fetch('/_dsh/zen-remote/relay/v1/unshare', post('/u', { sessionId: 'session-a' }, {}))
    assert.equal(anonymous.status, 401)
    assert.deepEqual(await anonymous.json(), { ok: false, error: { code: 'relay-unauthorized' } })

    const wrongMethod = await server.fetch('/_dsh/zen-remote/relay/v1/unshare', { method: 'GET', headers: AUTH })
    assert.equal(wrongMethod.status, 404)
  } finally { await server.stop() }
})

test('routing: unknown paths, wrong methods, and %2F-shaped paths are all 404', async () => {
  const parts = makeParts('routing')
  const server = await startServer(parts.handler)
  try {
    const unknown = [
      ['GET', '/_dsh/zen-remote/relay'],
      ['GET', '/_dsh/zen-remote/relay/'],
      ['GET', '/_dsh/zen-remote/relay/nope'],
      ['POST', '/_dsh/zen-remote/relay/ping'],
      ['GET', '/_dsh/zen-remote/relay/v1/invoke'],
      ['DELETE', '/_dsh/zen-remote/relay/v1/invoke'],
      // The gateway admits relay paths whose raw and normalized forms are
      // byte-identical — these two ARE admitted by it and arrive here
      // verbatim. Decoding them before matching would reopen the traversal,
      // so they must stay unrecognized: 404, never an invoke.
      ['POST', '/_dsh/zen-remote/relay/v1%2Finvoke'],
      ['POST', '/_dsh/zen-remote/relay/x%2F..%2Fv1/invoke'],
    ]
    for (const [method, p] of unknown) {
      const res = await server.fetch(p, { method, headers: AUTH, body: method === 'POST' ? '{}' : undefined })
      assert.equal(res.status, 404, `${method} ${p}`)
      assert.deepEqual(await res.json(), { ok: false, error: { code: 'not-found' } }, `${method} ${p}`)
    }
    assert.equal(parts.calls.length, 0, 'no unknown route reached the gateway')
  } finally { await server.stop() }
})

test('T42-fix handshake: fingerprints are computed per handshake and a thrown compute degrades to {}', async () => {
  let computes = 0
  let fail = false
  const parts = makeParts('handshake-fingerprints', {
    fingerprints: () => {
      computes += 1
      if (fail) throw new Error('registry exploded')
      return { session: 'r:aaa111' }
    },
  })
  const server = await startServer(parts.handler)
  try {
    const first = await server.fetch('/_dsh/zen-remote/relay/v1/handshake', post('/h', {}, AUTH))
    const body1 = await first.json()
    assert.deepEqual(body1.fingerprints, { session: 'r:aaa111' })
    const second = await server.fetch('/_dsh/zen-remote/relay/v1/handshake', post('/h', {}, AUTH))
    await second.json()
    assert.equal(computes, 2, 'recomputed per handshake — never cached across requests')
    // A broken compute must not fail the handshake itself.
    fail = true
    const third = await server.fetch('/_dsh/zen-remote/relay/v1/handshake', post('/h', {}, AUTH))
    assert.equal(third.status, 200)
    const body3 = await third.json()
    assert.equal(body3.ok, true)
    assert.deepEqual(body3.fingerprints, {}, 'a thrown compute degrades to the empty map')
  } finally { await server.stop() }
})

const WORKSPACE = (workspaceId, path) => ({ workspaceId, path, title: workspaceId, sessionIds: [], createdAt: '2026-01-01', updatedAt: '2026-01-01' })
const workspaceStream = (workspaces) => async (call) => {
  if (call.namespace === 'workspace' && call.method === 'follow') {
    return (async function* () { yield { type: 'baseline', value: { items: workspaces, archivedSessionIds: [], pinnedSessionIds: [] } } })()
  }
  return (async function* () { yield { type: 'rows', jobs: [] } })()
}

test('T31 create: an existing workspace is forwarded pinned to it, and the new session is shared', async () => {
  const parts = makeParts('t31-create-ok', { stream: workspaceStream([WORKSPACE('W-1', '/srv/proj')]), value: { sessionId: 'session-new' } })
  const server = await startServer(parts.handler)
  try {
    const args = { request: { workspaceId: 'W-1', cwd: '/client/side/path', sessionId: 'session-attacker' } }
    const res = await server.fetch('/_dsh/zen-remote/relay/v1/invoke', post('/i', { namespace: 'session', method: 'create', args }, AUTH))
    assert.equal(res.status, 200)
    assert.deepEqual(await res.json(), { ok: true, value: { sessionId: 'session-new' } })
    assert.equal(parts.streamCalls.length, 1)
    assert.equal(parts.streamCalls[0].namespace, 'workspace')
    assert.equal(parts.streamCalls[0].method, 'follow')
    // The forwarded call kept the workspace and lost the client's cwd and
    // session id (DSH takes workspace.path as the cwd and mints the id).
    assert.equal(parts.calls.length, 1)
    assert.deepEqual(parts.calls[0].args, { request: { workspaceId: 'W-1' } })
    // Born shared: the client only ever sees shared sessions.
    assert.equal(parts.store.isShared('session-new'), true)
  } finally { await server.stop() }
})

test('T31-fix create: the forwarded request is a WHITELIST — unknown fields never reach the gateway', async () => {
  const parts = makeParts('t31-create-whitelist', { stream: workspaceStream([WORKSPACE('W-1', '/srv/proj')]), value: { sessionId: 'session-new' } })
  const server = await startServer(parts.handler)
  try {
    // Unknown/forbidden fields (env, permissionMode, cwd, a caller-chosen
    // sessionId) ride in like any hostile padding — the rebuild leaves only
    // the two fields DSH's create understands, agentPreset among them when
    // it is a string.
    const args = {
      request: {
        workspaceId: 'W-1',
        agentPreset: 'coder',
        cwd: '/client/side/path',
        sessionId: 'session-attacker',
        env: { SECRET: 'leak' },
        permissionMode: 'yolo',
      },
    }
    const res = await server.fetch('/_dsh/zen-remote/relay/v1/invoke', post('/i', { namespace: 'session', method: 'create', args }, AUTH))
    assert.equal(res.status, 200)
    assert.equal(parts.calls.length, 1)
    assert.deepEqual(parts.calls[0].args, { request: { workspaceId: 'W-1', agentPreset: 'coder' } })
    const odd = await server.fetch('/_dsh/zen-remote/relay/v1/invoke', post('/i', { namespace: 'session', method: 'create', args: { request: { workspaceId: 'W-1', agentPreset: 42, env: 'x' } } }, AUTH))
    assert.equal(odd.status, 200)
    assert.deepEqual(parts.calls[1].args, { request: { workspaceId: 'W-1' } })
  } finally { await server.stop() }
})

test('T31-fix: a gateway failure shares NOTHING for create or fork', async () => {
  const parts = makeParts('t31-no-share-on-error', {
    stream: workspaceStream([WORKSPACE('W-1', '/srv/proj')]),
    throw: Object.assign(new Error('attach failed'), { code: 'session/workspace-attach-failed' }),
  })
  parts.store.share('S-src')
  const server = await startServer(parts.handler)
  try {
    const created = await server.fetch('/_dsh/zen-remote/relay/v1/invoke', post('/i', { namespace: 'session', method: 'create', args: { request: { workspaceId: 'W-1' } } }, AUTH))
    assert.equal(created.status, 200)
    assert.deepEqual(await created.json(), { ok: false, error: { code: 'session/workspace-attach-failed', message: 'attach failed' } })
    const forked = await server.fetch('/_dsh/zen-remote/relay/v1/invoke', post('/i', { namespace: 'session', method: 'fork', args: { request: { sessionId: 'S-src', atSeq: 1 } } }, AUTH))
    assert.equal(forked.status, 200)
    assert.deepEqual(await forked.json(), { ok: false, error: { code: 'session/workspace-attach-failed', message: 'attach failed' } })
    // No result, no share — a session the table never saw is not the
    // client's to reach, and nothing was created to leak. (The fork SOURCE
    // 'S-src' is legitimately in the table — it had to be for the call to
    // reach the gateway at all.)
    for (const id of ['session-new', 'session-forked']) assert.equal(parts.store.isShared(id), false, id)
  } finally { await server.stop() }
})

test('T31 create: an unknown workspace is a 403 workspace/not-found and never reaches the gateway', async () => {
  const parts = makeParts('t31-create-miss', { stream: workspaceStream([WORKSPACE('W-other', '/srv/other')]) })
  const server = await startServer(parts.handler)
  try {
    for (const workspaceId of ['W-missing', 'zr~abcd1234~W-1']) {
      const res = await server.fetch('/_dsh/zen-remote/relay/v1/invoke', post('/i', { namespace: 'session', method: 'create', args: { request: { workspaceId } } }, AUTH))
      assert.equal(res.status, 403, workspaceId)
      assert.deepEqual(await res.json(), { ok: false, error: { code: 'workspace/not-found' } }, workspaceId)
    }
    assert.equal(parts.calls.length, 0, 'nothing was created')
    // A `zr~` id must not have leaked into a workspace either way.
  } finally { await server.stop() }
})

test('T31 create: a failed workspace probe refuses exactly like a miss', async () => {
  const parts = makeParts('t31-create-probe-fail', {
    stream: async () => { throw new Error('probe down') },
  })
  const server = await startServer(parts.handler)
  try {
    const res = await server.fetch('/_dsh/zen-remote/relay/v1/invoke', post('/i', { namespace: 'session', method: 'create', args: { request: { workspaceId: 'W-1' } } }, AUTH))
    assert.equal(res.status, 403)
    assert.deepEqual(await res.json(), { ok: false, error: { code: 'workspace/not-found' } })
    assert.equal(parts.calls.length, 0)
  } finally { await server.stop() }
})

test('T31 fork: a shared source forks and the child is auto-shared; an unshared source refuses', async () => {
  const parts = makeParts('t31-fork', { value: { sessionId: 'session-forked' } })
  parts.store.share('session-src')
  const server = await startServer(parts.handler)
  try {
    const args = { request: { sessionId: 'session-src', atSeq: 4 } }
    const res = await server.fetch('/_dsh/zen-remote/relay/v1/invoke', post('/i', { namespace: 'session', method: 'fork', args }, AUTH))
    assert.equal(res.status, 200)
    assert.deepEqual(await res.json(), { ok: true, value: { sessionId: 'session-forked' } })
    assert.deepEqual(parts.calls[0].args, args, 'the fork arguments travel verbatim')
    assert.equal(parts.store.isShared('session-forked'), true, 'the fork follows the share')

    const denied = await server.fetch('/_dsh/zen-remote/relay/v1/invoke', post('/i', { namespace: 'session', method: 'fork', args: { request: { sessionId: 'session-secret' } } }, AUTH))
    assert.equal(denied.status, 403)
    assert.deepEqual(await denied.json(), { ok: false, error: { code: 'not-shared' } })
  } finally { await server.stop() }
})

test('T31 agentId calls: the agentId decides and a shared request.sessionId decoy buys nothing', async () => {
  const parts = makeParts('t31-agentid')
  parts.store.share('session-shared')
  const server = await startServer(parts.handler)
  try {
    const decoy = { agentId: 'session-secret', request: { data: 'Zm9v', sessionId: 'session-shared' } }
    const refused = await server.fetch('/_dsh/zen-remote/relay/v1/invoke', post('/i', { namespace: 'fileUploads', method: 'upload', args: decoy }, AUTH))
    assert.equal(refused.status, 403, 'the unshared agentId refuses despite the shared decoy')
    assert.deepEqual(await refused.json(), { ok: false, error: { code: 'not-shared' } })

    const refsDecoy = { agentId: 'session-secret', query: 'src', request: { sessionId: 'session-shared' } }
    const refusedRefs = await server.fetch('/_dsh/zen-remote/relay/v1/invoke', post('/i', { namespace: 'fileReferences', method: 'list', args: refsDecoy }, AUTH))
    assert.equal(refusedRefs.status, 403)
    assert.deepEqual(await refusedRefs.json(), { ok: false, error: { code: 'not-shared' } })
    assert.equal(parts.calls.length, 0)

    const upload = { agentId: 'session-shared', request: { data: 'Zm9v', name: 'x.png' } }
    const ok = await server.fetch('/_dsh/zen-remote/relay/v1/invoke', post('/i', { namespace: 'fileUploads', method: 'upload', args: upload }, AUTH))
    assert.equal(ok.status, 200)
    assert.deepEqual(parts.calls[0].args, upload, 'the upload travels verbatim')
  } finally { await server.stop() }
})

test('T31/T41a subagents: both calls forward with parent shared and child inherited, a foreign child refuses', async () => {
  // T41a claims BOTH ids: the child session never enters the table but
  // borrows the parent's share through the injected parentOf — exactly the
  // store.isAccessible(id, parentOf) inheritance.
  const parts = makeParts('t31-subagents', {
    parentOf: (id) => (id === 'session-child' ? 'session-parent' : undefined),
  })
  parts.store.share('session-parent')
  const server = await startServer(parts.handler)
  try {
    const prompt = { request: { requestId: 'r1', parentSessionId: 'session-parent', childSessionId: 'session-child', mode: 'continuable', delivery: 'queue', content: [{ type: 'text', text: '你好' }] } }
    const okPrompt = await server.fetch('/_dsh/zen-remote/relay/v1/invoke', post('/i', { namespace: 'subagents', method: 'prompt', args: prompt }, AUTH))
    assert.equal(okPrompt.status, 200)
    assert.deepEqual(parts.calls[0].args, prompt, 'both ids travel in original form; DSH still validates the pair')

    const interrupt = { childSessionId: 'session-child', parentSessionId: 'session-parent', mode: 'continuable' }
    const okInterrupt = await server.fetch('/_dsh/zen-remote/relay/v1/invoke', post('/i', { namespace: 'subagents', method: 'interruptByParent', args: interrupt }, AUTH))
    assert.equal(okInterrupt.status, 200)
    assert.deepEqual(parts.calls[1].args, interrupt, 'top-level arguments travel verbatim')

    const denied = await server.fetch('/_dsh/zen-remote/relay/v1/invoke', post('/i', { namespace: 'subagents', method: 'prompt', args: { request: { requestId: 'r2', parentSessionId: 'session-secret', childSessionId: 'session-parent', mode: 'continuable', delivery: 'queue', content: [] } } }, AUTH))
    assert.equal(denied.status, 403, 'an unshared parent refuses even with a shared child id')
    assert.deepEqual(await denied.json(), { ok: false, error: { code: 'not-shared' } })

    // The T41a decoy: a shared parent with a child that belongs to nobody
    // (parentOf leads nowhere shared) refuses before DSH is ever asked.
    const foreign = await server.fetch('/_dsh/zen-remote/relay/v1/invoke', post('/i', { namespace: 'subagents', method: 'prompt', args: { request: { requestId: 'r3', parentSessionId: 'session-parent', childSessionId: 'session-foreign', mode: 'continuable', delivery: 'queue', content: [] } } }, AUTH))
    assert.equal(foreign.status, 403, 'a foreign child refuses under a shared parent')
    assert.deepEqual(await foreign.json(), { ok: false, error: { code: 'not-shared' } })
    assert.equal(parts.calls.length, 2, 'the refusals never reached the gateway')
  } finally { await server.stop() }
})

test('T41a subagents/interruptByUser (0.2.2-rc.2): child inherited from shared parent, foreign child refuses', async () => {
  // The renamed endpoint carries only childSessionId; the child still
  // borrows the parent's share through parentOf. A foreign child refuses
  // before DSH is asked. interruptByParent stays registered for 0.2.2-rc.1.
  const parts = makeParts('t41a-interrupt-by-user', {
    parentOf: (id) => (id === 'session-child' ? 'session-parent' : undefined),
  })
  parts.store.share('session-parent')
  const server = await startServer(parts.handler)
  try {
    const interrupt = { childSessionId: 'session-child' }
    const ok = await server.fetch('/_dsh/zen-remote/relay/v1/invoke', post('/i', { namespace: 'subagents', method: 'interruptByUser', args: interrupt }, AUTH))
    assert.equal(ok.status, 200)
    assert.deepEqual(parts.calls[0].args, interrupt, 'top-level child id travels verbatim')

    const foreign = await server.fetch('/_dsh/zen-remote/relay/v1/invoke', post('/i', { namespace: 'subagents', method: 'interruptByUser', args: { childSessionId: 'session-foreign' } }, AUTH))
    assert.equal(foreign.status, 403, 'a foreign child refuses')
    assert.deepEqual(await foreign.json(), { ok: false, error: { code: 'not-shared' } })
    assert.equal(parts.calls.length, 1, 'the refusal never reached the gateway')
  } finally { await server.stop() }
})

test('T41a-fix reference codec: canonical base64url(JSON) round-trip, non-canonical rejected', () => {
  // The shape RT dsh-session-reference implements: base64url of the
  // JSON-QUOTED id, decode demanding byte-exact re-encoding.
  for (const id of ['session-a', 'zr~721b94fb~session-b', '含中文', 'a"b\\c', 'x'.repeat(300)]) {
    const uri = encodeSessionReferenceUri(id)
    assert.ok(uri.startsWith('dsh-session:'))
    assert.equal(decodeSessionReferenceUri(uri), id, JSON.stringify(id))
  }
  // Non-canonical payloads are not references: wrong JSON quoting, a padded
  // or mutated payload, non-base64url characters, a non-string decode.
  assert.equal(decodeSessionReferenceUri('dsh-session:'), undefined)
  assert.equal(decodeSessionReferenceUri('dsh-session:!!!'), undefined)
  assert.equal(decodeSessionReferenceUri('dsh-session:session-a'), undefined, 'bare id without JSON quoting')
  assert.equal(
    decodeSessionReferenceUri(`dsh-session:${Buffer.from('"session-a"', 'utf8').toString('base64url')}x`),
    undefined,
    'mutated payload fails the canonical round-trip',
  )
  assert.equal(decodeSessionReferenceUri(`dsh-session:${Buffer.from('42', 'utf8').toString('base64url')}`), undefined, 'a number is not a session id')
})

test('T41a-fix candidates: only accessible sessions travel, malformed rows are dropped', async () => {
  const rows = [
    { sessionId: 'session-shared', label: '共享', displayTitle: '共享的会话', mention: `@[共享的会话](${encodeSessionReferenceUri('session-shared')})`, sameWorkspace: true, createdAt: 1 },
    { sessionId: 'session-secret', label: '机密', displayTitle: '机密的会话', mention: `@[机密的会话](${encodeSessionReferenceUri('session-secret')})`, sameWorkspace: false, createdAt: 2 },
    { label: 'row without an id' },
  ]
  const parts = makeParts('t41a-fix-candidates', { value: rows })
  parts.store.share('session-shared')
  const server = await startServer(parts.handler)
  try {
    const res = await server.fetch('/_dsh/zen-remote/relay/v1/invoke', post('/i', { namespace: 'sessionReferenceResolver', method: 'candidates', args: { agentId: 'session-shared', query: '' } }, AUTH))
    assert.equal(res.status, 200)
    const body = await res.json()
    assert.deepEqual(body.value, [rows[0]], 'the unshared row and the id-less row never travel')
    assert.equal(parts.calls.length, 1, 'the call itself ran — the filter is output-side')
  } finally { await server.stop() }
})

test('T41a-fix prompt references: shared travels verbatim, unshared refuses before the gateway', async () => {
  const parts = makeParts('t41a-fix-refs')
  parts.store.share('session-a')
  parts.store.share('session-b')
  const server = await startServer(parts.handler)
  const prompt = (text) => ({
    namespace: 'session',
    method: 'prompt',
    args: { request: { requestId: 'r1', sessionId: 'session-a', mode: 'queue', content: [{ type: 'text', text }, { type: 'image', mediaType: 'image/png', data: 'Zm9v' }] } },
  })
  try {
    // Markdown mention + bare URI, both naming accessible sessions.
    const okText = `对照 @[调试](dsh-session:${Buffer.from(JSON.stringify('session-b'), 'utf8').toString('base64url')}) 与裸地址 ${encodeSessionReferenceUri('session-a')}`
    const ok = await server.fetch('/_dsh/zen-remote/relay/v1/invoke', post('/i', prompt(okText), AUTH))
    assert.equal(ok.status, 200)
    assert.deepEqual(parts.calls[0].args, prompt(okText).args, 'the text travels verbatim — the relay only checks')

    // One unshared reference in the text refuses the WHOLE prompt.
    const leak = await server.fetch('/_dsh/zen-remote/relay/v1/invoke', post('/i', prompt(`顺便看看 ${encodeSessionReferenceUri('session-secret')}`), AUTH))
    assert.equal(leak.status, 403)
    assert.deepEqual(await leak.json(), { ok: false, error: { code: 'not-shared' } })
    assert.equal(parts.calls.length, 1, 'the refused prompt never reached the gateway')

    // A mixed text (shared + unshared) refuses too; non-text blocks alone travel.
    const mixed = await server.fetch('/_dsh/zen-remote/relay/v1/invoke', post('/i', prompt(`@[a](dsh-session:${Buffer.from(JSON.stringify('session-b'), 'utf8').toString('base64url')}) 和 ${encodeSessionReferenceUri('session-secret')}`), AUTH))
    assert.equal(mixed.status, 403)

    // Malformed addresses are DSH's business error, not ours: they travel.
    const junk = `解析这个 dsh-session:!!! 和伪地址 dsh-session:${Buffer.from('session-b', 'utf8').toString('base64url')}`
    const junkRes = await server.fetch('/_dsh/zen-remote/relay/v1/invoke', post('/i', prompt(junk), AUTH))
    assert.equal(junkRes.status, 200, 'non-canonical tokens do not crash the relay')
    assert.deepEqual(parts.calls[1].args, prompt(junk).args)
  } finally { await server.stop() }
})

test('T41a-fix subagents/prompt references get the same share check', async () => {
  // parentOf wires the child's inheritance so the CALL itself passes the
  // T41a both-ids check — this test is about the TEXT reference.
  const parts = makeParts('t41a-fix-subagent-refs', {
    parentOf: (id) => (id === 'session-child' ? 'session-parent' : undefined),
  })
  parts.store.share('session-parent')
  const server = await startServer(parts.handler)
  const prompt = (text) => ({
    namespace: 'subagents',
    method: 'prompt',
    args: { request: { requestId: 'r1', parentSessionId: 'session-parent', childSessionId: 'session-child', mode: 'continuable', delivery: 'queue', content: [{ type: 'text', text }] } },
  })
  try {
    const ok = await server.fetch('/_dsh/zen-remote/relay/v1/invoke', post('/i', prompt(`父会话 ${encodeSessionReferenceUri('session-parent')} 的结论`), AUTH))
    assert.equal(ok.status, 200)
    const leak = await server.fetch('/_dsh/zen-remote/relay/v1/invoke', post('/i', prompt(`别的会话 ${encodeSessionReferenceUri('session-secret')}`), AUTH))
    assert.equal(leak.status, 403)
    assert.deepEqual(await leak.json(), { ok: false, error: { code: 'not-shared' } })
    assert.equal(parts.calls.length, 1)
  } finally { await server.stop() }
})

// ---- T41a-fix2: the two prompt-scan bypasses ---------------------------------------

test('T41a-fix2 updateQueue: an edit content referencing an unshared session refuses before the gateway', async () => {
  // The PoC: updateQueue's edit REPLACES a queued USER message's content
  // verbatim (RT dsh-api-session-controller updateQueue), and
  // prepareDirectMessages parses that content at the next turn start — so
  // the edit content is a prompt-text sibling, not opaque data.
  const parts = makeParts('t41a-fix2-queue')
  parts.store.share('session-a')
  parts.store.share('session-b')
  const server = await startServer(parts.handler)
  const update = (action) => ({
    namespace: 'session',
    method: 'updateQueue',
    args: { request: { sessionId: 'session-a', itemId: 'q1', action } },
  })
  try {
    const poc = await server.fetch('/_dsh/zen-remote/relay/v1/invoke', post('/i', update({ kind: 'edit', content: [{ type: 'text', text: `重新组织 ${encodeSessionReferenceUri('session-secret')}` }] }), AUTH))
    assert.equal(poc.status, 403, 'the poisoned edit refuses')
    assert.deepEqual(await poc.json(), { ok: false, error: { code: 'not-shared' } })
    assert.equal(parts.calls.length, 0, 'it never reached the gateway')

    // An edit naming an accessible session travels verbatim — the relay
    // only checks, never rewrites.
    const okAction = update({ kind: 'edit', content: [{ type: 'text', text: `对照 ${encodeSessionReferenceUri('session-b')}` }] })
    const ok = await server.fetch('/_dsh/zen-remote/relay/v1/invoke', post('/i', okAction, AUTH))
    assert.equal(ok.status, 200)
    assert.deepEqual(parts.calls[0].args, okAction.args)

    // steer/remove carry no content the host would inject (RT updateQueue
    // reads action.content only under 'edit' — steer re-sends the STORED
    // message), so junk references there are not the relay's business.
    const steer = await server.fetch('/_dsh/zen-remote/relay/v1/invoke', post('/i', update({ kind: 'steer', content: [{ type: 'text', text: encodeSessionReferenceUri('session-secret') }] }), AUTH))
    assert.equal(steer.status, 200, 'the host ignores this content for steer')
    assert.equal(parts.calls.length, 2)
  } finally { await server.stop() }
})

test('T41a-fix2 commands/execute: an unshared reference anywhere in the arguments refuses', async () => {
  // The PoC: /plan steers its raw input in as a fresh USER message (RT
  // dsh-plan-mode, agent.steer(createUserMessage(…))) — parsed exactly like
  // prompt text at the next turn start. The scan is RECURSIVE over every
  // string in the arguments, keyed on no field name.
  const parts = makeParts('t41a-fix2-commands')
  parts.store.share('session-a')
  const server = await startServer(parts.handler)
  const execute = (args) => ({ namespace: 'commands', method: 'execute', args })
  try {
    const poc = await server.fetch('/_dsh/zen-remote/relay/v1/invoke', post('/i', execute({ agentId: 'session-a', line: `/plan ${encodeSessionReferenceUri('session-secret')}` }), AUTH))
    assert.equal(poc.status, 403, 'the poisoned /plan refuses')
    assert.deepEqual(await poc.json(), { ok: false, error: { code: 'not-shared' } })
    assert.equal(parts.calls.length, 0, 'it never reached the gateway')

    // A reference hidden in a nested NON-line string refuses too.
    const hidden = await server.fetch('/_dsh/zen-remote/relay/v1/invoke', post('/i', execute({ agentId: 'session-a', line: '/plan ok', extra: { deep: [`看看 ${encodeSessionReferenceUri('session-secret')}`] } }), AUTH))
    assert.equal(hidden.status, 403)
    assert.equal(parts.calls.length, 0)

    // An accessible reference (and a plain command line) travels.
    const ok = await server.fetch('/_dsh/zen-remote/relay/v1/invoke', post('/i', execute({ agentId: 'session-a', line: `/plan ${encodeSessionReferenceUri('session-a')}` }), AUTH))
    assert.equal(ok.status, 200)
    assert.equal(parts.calls.length, 1)
  } finally { await server.stop() }
})

/** A shared-handler double that records the synthetic Request and answers a
 * canned Response. The URL is asserted to the byte in the tests below. */
function fakeApiFetch(answer) {
  const seen = []
  const dispatch = async (request) => {
    seen.push(request)
    if (typeof answer === 'function') return answer(request)
    return answer
  }
  return { seen, dispatch }
}

test('T41b http: an unregistered route answers 404 before any id is read', async () => {
  const api = fakeApiFetch(new Response('{}', { status: 200 }))
  const parts = makeParts('t41b-http-unknown', { getApiFetch: () => api.dispatch })
  parts.store.share('session-1')
  const server = await startServer(parts.handler)
  try {
    const res = await server.fetch('/_dsh/zen-remote/relay/v1/http', post('/h', { route: 'session.export', query: 'sessionId=session-1' }, AUTH))
    assert.equal(res.status, 404)
    assert.deepEqual(await res.json(), { ok: false, error: { code: 'unknown-route' } })
    const proto = await server.fetch('/_dsh/zen-remote/relay/v1/http', post('/h', { route: 'constructor', query: 'sessionId=session-1' }, AUTH))
    assert.equal(proto.status, 404, 'a prototype key name is not a route')
    assert.equal(api.seen.length, 0, 'nothing was dispatched')
  } finally { await server.stop() }
})

test('T41b http: an unshared session answers 403 not-shared, a malformed one 400', async () => {
  const api = fakeApiFetch(new Response('{}', { status: 200 }))
  const parts = makeParts('t41b-http-shared', { getApiFetch: () => api.dispatch })
  parts.store.share('session-1')
  const server = await startServer(parts.handler)
  try {
    const unshared = await server.fetch('/_dsh/zen-remote/relay/v1/http', post('/h', { route: 'changes.diff', query: 'sessionId=session-secret&seq=1&index=0' }, AUTH))
    assert.equal(unshared.status, 403)
    assert.deepEqual(await unshared.json(), { ok: false, error: { code: 'not-shared' } })
    assert.equal(api.seen.length, 0, 'the unshared read was never dispatched')
    const noId = await server.fetch('/_dsh/zen-remote/relay/v1/http', post('/h', { route: 'changes.summary', query: 'seq=1' }, AUTH))
    assert.equal(noId.status, 400)
    assert.deepEqual(await noId.json(), { ok: false, error: { code: 'no-session' } })
  } finally { await server.stop() }
})

test('T41b http: a shared session dispatches a synthetic GET with the original id and passes the answer through', async () => {
  const api = fakeApiFetch(new Response(JSON.stringify({ kind: 'text', path: 'a.ts', hunks: [] }), { status: 200, headers: { 'content-type': 'application/json; charset=utf-8' } }))
  const parts = makeParts('t41b-http-dispatch', { getApiFetch: () => api.dispatch })
  parts.store.share('session-1')
  const server = await startServer(parts.handler)
  try {
    const res = await server.fetch('/_dsh/zen-remote/relay/v1/http', post('/h', { route: 'changes.diff', query: 'sessionId=session-1&seq=3&index=0' }, AUTH))
    assert.equal(res.status, 200)
    const body = await res.json()
    assert.equal(body.ok, true)
    assert.equal(api.seen.length, 1)
    // The synthetic Request is the contract: GET, exact /api path, the
    // ORIGINAL session id (the client swapped its virtual id back before
    // the relay), the rest of the query verbatim.
    assert.equal(api.seen[0].method, 'GET')
    assert.equal(api.seen[0].url, 'http://relay.local/api/changes.diff?sessionId=session-1&seq=3&index=0')
    assert.equal(body.value.status, 200)
    assert.equal(body.value.contentType, 'application/json; charset=utf-8')
    assert.equal(body.value.body, JSON.stringify({ kind: 'text', path: 'a.ts', hunks: [] }))
  } finally { await server.stop() }
})

test('T41b http: the underlying route status rides INSIDE the success envelope (a 404 is an answer, not a relay failure)', async () => {
  const api = fakeApiFetch(new Response('Change summary unavailable.', { status: 404 }))
  const parts = makeParts('t41b-http-404', { getApiFetch: () => api.dispatch })
  parts.store.share('session-1')
  const server = await startServer(parts.handler)
  try {
    const res = await server.fetch('/_dsh/zen-remote/relay/v1/http', post('/h', { route: 'changes.summary', query: 'sessionId=session-1&seq=9' }, AUTH))
    assert.equal(res.status, 200)
    const body = await res.json()
    // Node answers a plain-text Response with its own default content type;
    // whatever it is, it travels verbatim beside the status.
    assert.equal(body.ok, true)
    assert.equal(body.value.status, 404)
    assert.equal(body.value.body, 'Change summary unavailable.')
    assert.ok(typeof body.value.contentType === 'string')
  } finally { await server.stop() }
})

test('T41b http: a missing shared handler answers 501 unsupported and never throws', async () => {
  const parts = makeParts('t41b-http-nohandler')
  parts.store.share('session-1')
  const server = await startServer(parts.handler)
  try {
    const res = await server.fetch('/_dsh/zen-remote/relay/v1/http', post('/h', { route: 'changes.summary', query: 'sessionId=session-1&seq=1' }, AUTH))
    assert.equal(res.status, 501)
    assert.deepEqual(await res.json(), { ok: false, error: { code: 'unsupported' } })
  } finally { await server.stop() }
})

test('T41b http: a body field is refused (GET semantics only), and so is a non-object or wrong-typed payload', async () => {
  const api = fakeApiFetch(new Response('{}', { status: 200 }))
  const parts = makeParts('t41b-http-body', { getApiFetch: () => api.dispatch })
  parts.store.share('session-1')
  const server = await startServer(parts.handler)
  try {
    const withBody = await server.fetch('/_dsh/zen-remote/relay/v1/http', post('/h', { route: 'changes.summary', query: 'sessionId=session-1&seq=1', body: 'raw-bytes-attempt' }, AUTH))
    assert.equal(withBody.status, 400, 'a forwarded body is a protocol violation')
    assert.deepEqual(await withBody.json(), { ok: false, error: { code: 'bad-request' } })
    const wrongTypes = await server.fetch('/_dsh/zen-remote/relay/v1/http', post('/h', { route: 5, query: ['x'] }, AUTH))
    assert.equal(wrongTypes.status, 400)
    assert.equal(api.seen.length, 0, 'nothing was dispatched')
  } finally { await server.stop() }
})

test('T41b-fix parser differential: what the share check approves is EXACTLY what dispatches', async () => {
  // The reviewed bypass: URLSearchParams kept `\t` inside `session\tId` while
  // the WHATWG URL parser stripped it from the synthetic URL — one checked
  // parameter went in, two arrived, and the serving route read the FIRST
  // `sessionId` (the secret). The route now dispatches the decision's
  // normalized query alone.
  // A fresh Response per dispatch: a shared instance's body is consumed by
  // the first read and every later .text() would throw.
  const api = fakeApiFetch(() => new Response('{}', { status: 200 }))
  const parts = makeParts('t41b-fix-differential', { getApiFetch: () => api.dispatch })
  parts.store.share('session-1')
  const server = await startServer(parts.handler)
  const approvedId = (url) => new URL(url).searchParams.get('sessionId')
  try {
    for (const query of [
      'session\tId=session-secret&sessionId=session-1&seq=1&index=0',
      'session\rId=session-secret&sessionId=session-1&seq=1&index=0',
      'session\nId=session-secret&sessionId=session-1&seq=1&index=0',
      '?sessionId=session-1&seq=1',
      'sessionId=session-1&foo=bar&seq=1',
    ]) {
      const res = await server.fetch('/_dsh/zen-remote/relay/v1/http', post('/h', { route: 'changes.diff', query }, AUTH))
      assert.equal(res.status, 200, query)
      const body = await res.json()
      assert.equal(body.ok, true, query)
      assert.equal(api.seen.length, 1, query)
      const dispatched = new URL(api.seen[0].url)
      assert.equal(approvedId(api.seen[0].url), 'session-1', `host saw ${JSON.stringify(dispatched.search)} for ${JSON.stringify(query)}`)
      assert.equal(dispatched.searchParams.get('foo'), null, `unknown parameters must not travel: ${query}`)
      assert.equal(dispatched.searchParams.getAll('sessionId').length, 1, query)
      assert.ok(!api.seen[0].url.includes('session-secret'), query)
      assert.ok(!api.seen[0].url.includes('\t') && !api.seen[0].url.includes('\r') && !api.seen[0].url.includes('\n'), query)
      assert.equal(api.seen[0].url.startsWith('http://relay.local/api/changes.diff?'), true, query)
      api.seen.length = 0
    }
    // Garbage coordinates refuse with 400 and dispatch nothing.
    // A fragment in the query is garbage the serving route's own coordinate
    // parser would refuse too; refusing at the relay is the same answer, and
    // nothing of it travels.
    for (const query of ['sessionId=session-1&seq=1%2F..%2F', 'sessionId=session-1&seq=1#/../../session.export', 'sessionId=session-1&seq=1&seq=2', 'sessionId=session-1&%73essionId=session-secret&seq=1']) {
      const res = await server.fetch('/_dsh/zen-remote/relay/v1/http', post('/h', { route: 'changes.diff', query }, AUTH))
      assert.equal(res.status, 400, query)
      assert.equal(api.seen.length, 0, query)
    }
    // The byte-exact contract now reads the NORMALIZED query: fixed order,
    // whitelisted parameters only.
    const clean = await server.fetch('/_dsh/zen-remote/relay/v1/http', post('/h', { route: 'changes.diff', query: 'index=0&sessionId=session-1&extra=x&seq=3' }, AUTH))
    assert.equal(clean.status, 200)
    assert.equal(api.seen[0].url, 'http://relay.local/api/changes.diff?sessionId=session-1&seq=3&index=0')
  } finally { await server.stop() }
})

/** A recording dispatch that reads the SYNTHETIC request's body stream to the
 * end and answers the host route's receipt shape. Like fakeApiFetch, but for
 * a streaming body — the read is the observable for "the bytes arrived". */
function fakeUploadApiFetch(answer) {
  const seen = []
  const dispatch = async (request) => {
    const chunks = []
    let bodyError
    if (request.body !== null) {
      try {
        for await (const chunk of request.body) chunks.push(Buffer.from(chunk))
      } catch (error) {
        bodyError = error
      }
    }
    seen.push({ request, bytes: Buffer.concat(chunks), bodyError })
    if (typeof answer === 'function') return answer(request)
    return answer
  }
  return { seen, dispatch }
}

function makeUploadParts(name, overrides = {}) {
  return makeParts(name, { uploadCapBytes: 1024, ...overrides })
}

test('T51 upload: an unshared session answers 403 not-shared and nothing is dispatched', async () => {
  const api = fakeUploadApiFetch(new Response('{}', { status: 200 }))
  const parts = makeUploadParts('t51-upload-unshared', { getApiFetch: () => api.dispatch })
  parts.store.share('session-1')
  const server = await startServer(parts.handler)
  try {
    const res = await server.fetch('/_dsh/zen-remote/relay/v1/upload?sessionId=session-secret&name=a.txt', { method: 'POST', headers: { ...AUTH, 'content-type': 'application/octet-stream' }, body: 'x' })
    assert.equal(res.status, 403)
    assert.deepEqual(await res.json(), { ok: false, error: { code: 'not-shared' } })
    assert.equal(api.seen.length, 0, 'the unshared upload was never dispatched')
  } finally { await server.stop() }
})

test('T51 upload: a Content-Length past the cap answers 413 before the query is read', async () => {
  const api = fakeUploadApiFetch(new Response('{}', { status: 200 }))
  const parts = makeUploadParts('t51-upload-cl', { getApiFetch: () => api.dispatch })
  parts.store.share('session-1')
  const server = await startServer(parts.handler)
  try {
    // 2048 declared bytes against the injected 1024 cap — no unshared-id
    // decoy can matter: the body fact is answered first, like invoke's.
    const res = await server.fetch('/_dsh/zen-remote/relay/v1/upload?sessionId=session-secret&name=a.txt', { method: 'POST', headers: { ...AUTH, 'content-type': 'application/octet-stream', 'content-length': '2048' }, body: 'x'.repeat(2048) })
    assert.equal(res.status, 413)
    assert.deepEqual(await res.json(), { ok: false, error: { code: 'payload-too-large', details: {} } })
    assert.equal(api.seen.length, 0, 'an oversize upload never reached the host handler')
  } finally { await server.stop() }
})

test('T51 upload: a chunked body past the cap is cut mid-stream and answers 413', async () => {
  // No Content-Length header (the sub-client's undici sends chunked): the
  // counting pump is the only gate. The dispatch IS entered — the cap trips
  // while the host handler is mid-read — and its forward dies with the pump.
  // Sent with a RAW request: undici's fetch sets a content-length for a
  // string body, which would turn this into the CL branch above.
  const api = fakeUploadApiFetch(new Response('{}', { status: 200 }))
  const parts = makeUploadParts('t51-upload-chunked', { getApiFetch: () => api.dispatch })
  parts.store.share('session-1')
  const server = await startServer(parts.handler)
  try {
    const status = await new Promise((resolve, reject) => {
      const req = http.request({
        host: '127.0.0.1',
        port: server.port,
        method: 'POST',
        path: '/_dsh/zen-remote/relay/v1/upload?sessionId=session-1&name=a.txt',
        headers: { ...AUTH, 'content-type': 'application/octet-stream', 'transfer-encoding': 'chunked' },
        agent: false,
      }, (res) => {
        const chunks = []
        res.on('data', (c) => chunks.push(c))
        res.on('end', () => resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString('utf8') }))
      })
      req.on('error', reject)
      for (let i = 0; i < 4; i += 1) req.write('y'.repeat(1024))
      req.end()
    })
    assert.equal(status.status, 413)
    assert.deepEqual(JSON.parse(status.body), { ok: false, error: { code: 'payload-too-large', details: {} } })
    // The route answers only after the dispatch settled — the errored body
    // read has already been recorded by then.
    assert.equal(api.seen.length, 1)
    assert.ok(api.seen[0].bodyError !== undefined, 'the synthetic body errored out of the host read')
  } finally { await server.stop() }
})

test('T51 upload: a shared session dispatches the exact bytes with the original id and a normalized query', async () => {
  const RECEIPT = JSON.stringify({ ok: true, value: { receiptId: 'r-9', file: { attachmentId: 'att-9', name: 'note.txt', bytes: 8 } } })
  const api = fakeUploadApiFetch(new Response(RECEIPT, { status: 200, headers: { 'content-type': 'application/json; charset=utf-8' } }))
  const parts = makeUploadParts('t51-upload-ok', { getApiFetch: () => api.dispatch })
  parts.store.share('session-1')
  const server = await startServer(parts.handler)
  try {
    const bytes = Buffer.from('raw-bytes')
    const res = await server.fetch('/_dsh/zen-remote/relay/v1/upload?sessionId=session-1&name=note.txt', { method: 'POST', headers: { ...AUTH, 'content-type': 'application/octet-stream' }, body: bytes })
    assert.equal(res.status, 200)
    const body = await res.json()
    assert.equal(body.ok, true)
    assert.equal(api.seen.length, 1)
    // The synthetic Request is the contract: POST to the host's exact route,
    // the ORIGINAL session id, the octet-stream content type the host route
    assert.equal(api.seen[0].request.method, 'POST')
    assert.equal(api.seen[0].request.url, 'http://relay.local/api/session/uploadFileBinary?sessionId=session-1&name=note.txt')
    assert.equal(api.seen[0].request.headers.get('content-type'), 'application/octet-stream')
    assert.ok(api.seen[0].bytes.equals(bytes), 'the exact bytes arrived, in order')
    assert.equal(body.value.status, 200)
    assert.equal(body.value.contentType, 'application/json; charset=utf-8')
    assert.equal(body.value.body, RECEIPT)
  } finally { await server.stop() }
})

test('T3 upload: premature TCP disconnect before body EOF errors pumpUploadBody instead of committing truncated upload', async () => {
  const api = fakeUploadApiFetch(new Response(JSON.stringify({ ok: true }), { status: 200 }))
  const parts = makeUploadParts('t3-upload-truncated', { getApiFetch: () => api.dispatch, uploadCapBytes: 65_536 })
  parts.store.share('session-1')
  const server = await startServer(parts.handler)
  try {
    await new Promise((resolve) => {
      const socket = net.connect(server.port, '127.0.0.1', () => {
        socket.write(
          `POST /_dsh/zen-remote/relay/v1/upload?sessionId=session-1&name=partial.bin HTTP/1.1\r\n` +
          `Host: 127.0.0.1:${server.port}\r\n` +
          `x-zen-remote-secret: ${SECRET}\r\n` +
          `x-zen-remote-via: gateway\r\n` +
          `x-zen-remote-role: desktop-client\r\n` +
          `x-zen-remote-device: device-9\r\n` +
          `content-type: application/octet-stream\r\n` +
          `transfer-encoding: chunked\r\n\r\n` +
          `d\r\npartial-chunk\r\n`,
        )
        setTimeout(() => { socket.end(); resolve() }, 30)
      })
      socket.on('error', () => resolve())
    })
    const deadline = Date.now() + 1000
    while (api.seen.length === 0 && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 10))
    }
    assert.equal(api.seen.length, 1)
    assert.ok(api.seen[0].bodyError instanceof Error, 'premature TCP close must error the pumped upload stream, not close cleanly')
  } finally { await server.stop() }
})

test('T51 upload: an upstream business failure keeps its status, content type and details inside the envelope', async () => {
  const FAILURE = JSON.stringify({ ok: false, error: { code: 'session/attachment-invalid', message: 'bad file', details: { reason: 'TOO_BIG' } } })
  const api = fakeUploadApiFetch(new Response(FAILURE, { status: 200, headers: { 'content-type': 'application/json; charset=utf-8' } }))
  const parts = makeUploadParts('t51-upload-fail', { getApiFetch: () => api.dispatch })
  parts.store.share('session-1')
  const server = await startServer(parts.handler)
  try {
    const res = await server.fetch('/_dsh/zen-remote/relay/v1/upload?sessionId=session-1', { method: 'POST', headers: { ...AUTH, 'content-type': 'application/octet-stream' }, body: 'x' })
    assert.equal(res.status, 200)
    const body = await res.json()
    assert.equal(body.ok, true)
    assert.equal(body.value.status, 200)
    assert.deepEqual(JSON.parse(body.value.body), { ok: false, error: { code: 'session/attachment-invalid', message: 'bad file', details: { reason: 'TOO_BIG' } } })
  } finally { await server.stop() }
})

test('T51 upload: query injection cannot smuggle a second sessionId past the share check', async () => {
  // The T41b-fix parser differential, now for the upload: control characters
  // in key names, duplicate ids, and a name value carrying a percent-encoded
  // `&sessionId=…` all collapse to ONE parsed world, and the synthetic URL is
  // rebuilt from the decision alone.
  // A fresh Response per dispatch: a shared instance's body is consumed by
  // the first read and every later .text() would throw.
  const api = fakeUploadApiFetch(() => new Response('{}', { status: 200 }))
  const parts = makeUploadParts('t51-upload-inject', { getApiFetch: () => api.dispatch })
  parts.store.share('session-1')
  const server = await startServer(parts.handler)
  const assertOneId = (label) => {
    assert.equal(api.seen.length, 1, label)
    const dispatched = new URL(api.seen[0].request.url)
    assert.equal(dispatched.searchParams.get('sessionId'), 'session-1', label)
    assert.equal(dispatched.searchParams.getAll('sessionId').length, 1, label)
    return dispatched
  }
  try {
    // A tab-carrying decoy key next to the real id.
    let res = await server.fetch('/_dsh/zen-remote/relay/v1/upload?session%09Id=session-secret&sessionId=session-1&name=a.txt', { method: 'POST', headers: { ...AUTH, 'content-type': 'application/octet-stream' }, body: 'x' })
    assert.equal(res.status, 200)
    assertOneId('control-character key name')
    assert.ok(!api.seen[0].request.url.includes('session-secret'), 'the decoy id never travels')
    assert.equal(await res.text(), JSON.stringify({ ok: true, value: { status: 200, contentType: 'text/plain;charset=UTF-8', body: '{}' } }))
    api.seen.length = 0
    // A name whose VALUE embeds `&sessionId=…` — decoded as data by the one
    // parse, re-encoded as data by the rebuild. The literal `session-secret`
    // legitimately appears INSIDE the name value here; what must not happen
    // is a second sessionId PARAMETER.
    res = await server.fetch('/_dsh/zen-remote/relay/v1/upload?sessionId=session-1&name=%26sessionId%3Dsession-secret', { method: 'POST', headers: { ...AUTH, 'content-type': 'application/octet-stream' }, body: 'x' })
    assert.equal(res.status, 200)
    const dispatched = assertOneId('name value smuggling a second id')
    assert.equal(dispatched.searchParams.get('name'), '&sessionId=session-secret', 'the name value travels as a VALUE')
    await res.text()
    api.seen.length = 0
    res = await server.fetch('/_dsh/zen-remote/relay/v1/upload?sessionId=session-1&sessionId=session-secret', { method: 'POST', headers: { ...AUTH, 'content-type': 'application/octet-stream' }, body: 'x' })
    assert.equal(res.status, 400)
    assert.deepEqual(await res.json(), { ok: false, error: { code: 'no-session' } })
    res = await server.fetch('/_dsh/zen-remote/relay/v1/upload?sessionId=session-secret&sessionId=session-1', { method: 'POST', headers: { ...AUTH, 'content-type': 'application/octet-stream' }, body: 'x' })
    assert.equal(res.status, 400)
    res = await server.fetch('/_dsh/zen-remote/relay/v1/upload?sessionId=session-1&name=a&name=b', { method: 'POST', headers: { ...AUTH, 'content-type': 'application/octet-stream' }, body: 'x' })
    assert.equal(res.status, 400)
    assert.deepEqual(await res.json(), { ok: false, error: { code: 'bad-query' } })
    assert.equal(api.seen.length, 0, 'refused queries dispatched nothing')
  } finally { await server.stop() }
})

test('T51 upload: a missing shared handler answers 501, and GET is not the upload channel', async () => {
  const parts = makeUploadParts('t51-upload-nohandler')
  parts.store.share('session-1')
  const server = await startServer(parts.handler)
  try {
    const res = await server.fetch('/_dsh/zen-remote/relay/v1/upload?sessionId=session-1&name=a.txt', { method: 'POST', headers: { ...AUTH, 'content-type': 'application/octet-stream' }, body: 'x' })
    assert.equal(res.status, 501)
    assert.deepEqual(await res.json(), { ok: false, error: { code: 'unsupported' } })
  } finally { await server.stop() }
})

test('T51-fix upload: the 9th concurrent upload of one device answers 429, a released slot admits the next', async () => {
  // The dispatch fake holds every forward open (a stalled upload the host
  // never finishes reading): slots are countable as `inFlight`, and a
  // release is observable when one rejects on its abort signal.
  const pending = []
  let inFlight = 0
  let abortedCount = 0
  const api = {
    seen: [],
    dispatch: (request) => {
      inFlight += 1
      return new Promise((resolve, reject) => {
        const onAbort = () => { abortedCount += 1; inFlight -= 1; reject(new Error("aborted")) }
        if (request.signal.aborted) return onAbort()
        request.signal.addEventListener("abort", onAbort, { once: true })
        pending.push((response) => { inFlight -= 1; resolve(response) })
      })
    },
  }
  const parts = makeUploadParts('t51-fix-budget', { getApiFetch: () => api.dispatch })
  parts.store.share('session-1')
  const server = await startServer(parts.handler)
  const uploadPath = '/_dsh/zen-remote/relay/v1/upload?sessionId=session-1'
  /** One request whose body STAYS OPEN (1 byte, never ended): it holds a slot. */
  const stalled = []
  const stallOnce = () => new Promise((resolve) => {
    const req = http.request({ host: '127.0.0.1', port: server.port, method: 'POST', path: uploadPath, headers: { ...AUTH, 'content-type': 'application/octet-stream' }, agent: false }, (res) => { res.resume(); resolve(res.statusCode) })
    req.on('error', () => resolve(0))
    req.write('x')
    stalled.push(req)
  })
  /** One request with an EMPTY, ended body: the refusal drain resolves at once. */
  const emptyUpload = () => new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port: server.port, method: 'POST', path: uploadPath, headers: { ...AUTH, 'content-type': 'application/octet-stream', 'content-length': '0' }, agent: false }, (res) => {
      const chunks = []
      res.on('data', (c) => chunks.push(c))
      res.on('end', () => resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString('utf8') }))
    })
    req.on('error', reject)
    req.end()
  })
  try {
    for (let i = 0; i < 8; i += 1) void stallOnce()
    await waitFor(() => inFlight === 8, { timeoutMs: 3000, intervalMs: 10, label: 'inFlight === 8' })
    const ninth = await emptyUpload()
    assert.equal(ninth.status, 429, 'the over-budget upload is refused')
    assert.deepEqual(JSON.parse(ninth.body), { ok: false, error: { code: 'too-many-uploads' } })
    assert.equal(inFlight, 8, 'the refused one never entered dispatch')
    // A different device is not crowded out by the first one's budget.
    // (Single-device saturation is the case above; the counter is keyed by
    // x-zen-remote-device, covered by the shared gate test shape.)
    stalled[0].destroy()
    await waitFor(() => abortedCount === 1 && inFlight === 7, { timeoutMs: 3000, intervalMs: 10, label: 'abortedCount === 1 && inFlight === 7' })
    const tenth = emptyUpload()
    await waitFor(() => inFlight === 8, { timeoutMs: 3000, intervalMs: 10, label: 'inFlight === 8 after release' })
    pending[pending.length - 1](new Response(JSON.stringify({ ok: true, value: {} }), { status: 200, headers: { 'content-type': 'application/json' } }))
    const done = await tenth
    assert.equal(done.status, 200, 'the released slot admits the next upload')
    assert.equal(inFlight, 7)
  } finally {
    for (const req of stalled) { try { req.destroy() } catch {} }
    await server.stop()
  }
})

/**
 * One endless upload against an UNSHARED session, sent raw (chunked, no
 * Content-Length — the counting pump's path, like the sub-client's undici).
 * The not-shared refusal answers only AFTER its drain, so while the drain
 * runs the client just keeps pushing; the observable is when the connection
 * DIES. Writes respect backpressure (one chunk per write-callback) so the
 * acked count tracks what the server actually had a chance to read, plus
 * whatever sat in kernel buffers. Resolves on the transport death or when
 * `waitMs` passes with no death.
 */
function endlessUpload(server, { waitMs, chunkEveryMs = 0, chunkBytes = 64 * 1024 } = {}) {
  return new Promise((resolve, reject) => {
    const started = Date.now()
    const req = http.request({
      host: '127.0.0.1',
      port: server.port,
      method: 'POST',
      path: '/_dsh/zen-remote/relay/v1/upload?sessionId=session-secret&name=big.bin',
      headers: { ...AUTH, 'content-type': 'application/octet-stream', 'transfer-encoding': 'chunked' },
      agent: false,
    })
    let acked = 0
    let settled = false
    let timer = undefined
    const finish = (cut) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve({ cut, acked, elapsed: Date.now() - started })
    }
    req.on('error', () => finish(true))
    req.on('close', () => finish(true))
    timer = setTimeout(() => finish(false), waitMs)
    const chunk = Buffer.alloc(chunkBytes, 0x78)
    const write = () => {
      if (settled) return
      req.write(chunk, (error) => {
        if (settled) return
        if (error) { finish(true); return }
        acked += chunkBytes
        if (chunkEveryMs > 0) setTimeout(write, chunkEveryMs)
        else write()
      })
    }
    write()
  })
}

test('T5x drain: an unshared session\'s endless body is cut within read + injected slack, not fed forever', async () => {
  const api = fakeUploadApiFetch(new Response('{}', { status: 200 }))
  const parts = makeUploadParts('t5x-drain-bytes', { getApiFetch: () => api.dispatch, drainSlackBytes: 64 * 1024 })
  // Nothing shared: the not-shared refusal's drain is the bound under test
  // (fromBytes 0, so the cut lands at read + drainSlackBytes).
  const server = await startServer(parts.handler)
  try {
    const outcome = await endlessUpload(server, { waitMs: 20_000 })
    assert.equal(outcome.cut, true, 'the connection was cut while the body kept coming')
    assert.ok(outcome.acked >= 64 * 1024, `data really flowed before the cut (${outcome.acked} bytes)`)
    assert.ok(
      outcome.acked <= 4 * 1024 * 1024,
      `cut within read + 64 KiB slack, kernel-buffer slack included (acked ${outcome.acked} bytes)`,
    )
    assert.equal(api.seen.length, 0, 'an unshared endless upload never reached the host handler')
  } finally { await server.stop() }
})

test('T5x drain: the injected deadline cuts a SLOW endless body before the byte bound could', async () => {
  const api = fakeUploadApiFetch(new Response('{}', { status: 200 }))
  const parts = makeUploadParts('t5x-drain-deadline', { getApiFetch: () => api.dispatch, drainDeadlineMs: 400 })
  const server = await startServer(parts.handler)
  try {
    // 64 KiB every 50 ms ≈ 1.3 MiB/s: the 8 MiB byte bound needs ~6 s, the
    // deadline 400 ms. The cut must be the deadline's.
    const outcome = await endlessUpload(server, { waitMs: 10_000, chunkEveryMs: 50 })
    assert.equal(outcome.cut, true, 'the slow endless body was still cut')
    assert.ok(outcome.elapsed < 3_000, `cut near the injected 400 ms deadline (took ${outcome.elapsed} ms)`)
    assert.ok(outcome.acked < 1024 * 1024, `cut before the byte bound mattered (acked ${outcome.acked} bytes)`)
    assert.equal(api.seen.length, 0)
  } finally { await server.stop() }
})

test('T5x upload slot: a synthetic-request build failure leaves the device budget untouched', async () => {
  // The dispatch fake holds every forward open, so slots are countable as
  // `inFlight` (the budget test's trick). The build failure itself is forced
  // by replacing the global Request constructor for exactly one request —
  // the one step between the budget check and the dispatch that can fail
  // outside the route's finally.
  const pending = []
  let inFlight = 0
  const api = {
    seen: [],
    dispatch: (request) => {
      inFlight += 1
      return new Promise((resolve, reject) => {
        const onAbort = () => { inFlight -= 1; reject(new Error('aborted')) }
        if (request.signal.aborted) return onAbort()
        request.signal.addEventListener('abort', onAbort, { once: true })
        pending.push((response) => { inFlight -= 1; resolve(response) })
      })
    },
  }
  const parts = makeUploadParts('t5x-slot-build-fail', { getApiFetch: () => api.dispatch })
  parts.store.share('session-1')
  const server = await startServer(parts.handler)
  const stalled = []
  const stallOnce = () => new Promise((resolve) => {
    const req = http.request({ host: '127.0.0.1', port: server.port, method: 'POST', path: '/_dsh/zen-remote/relay/v1/upload?sessionId=session-1', headers: { ...AUTH, 'content-type': 'application/octet-stream' }, agent: false }, (res) => { res.resume(); resolve(res.statusCode) })
    req.on('error', () => resolve(0))
    req.write('x')
    stalled.push(req)
  })
  const emptyUpload = () => new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port: server.port, method: 'POST', path: '/_dsh/zen-remote/relay/v1/upload?sessionId=session-1', headers: { ...AUTH, 'content-type': 'application/octet-stream', 'content-length': '0' }, agent: false }, (res) => {
      const chunks = []
      res.on('data', (c) => chunks.push(c))
      res.on('end', () => resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString('utf8') }))
    })
    req.on('error', reject)
    req.end()
  })
  try {
    for (let i = 0; i < 7; i += 1) void stallOnce()
    await waitFor(() => inFlight === 7, { timeoutMs: 3000, intervalMs: 10, label: 'inFlight === 7' })
    // The 8th upload fails to BUILD its synthetic request: 502 on the wire.
    const RealRequest = globalThis.Request
    globalThis.Request = class { constructor() { throw new TypeError('boom') } }
    let eighth
    try {
      eighth = await emptyUpload()
    } finally {
      globalThis.Request = RealRequest
    }
    assert.equal(eighth.status, 502)
    assert.deepEqual(JSON.parse(eighth.body), { ok: false, error: { code: 'internal' } })
    assert.equal(inFlight, 7, 'the failed build never held a slot')
    // The slot was not leaked: the NEXT upload is the 8th IN FLIGHT, not a
    // 429 — with the pre-T5x leak this exact request answers too-many-uploads.
    const ninth = emptyUpload()
    await waitFor(() => inFlight === 8, { timeoutMs: 3000, intervalMs: 10, label: 'inFlight === 8 after failed build' })
    pending[pending.length - 1](new Response(JSON.stringify({ ok: true, value: {} }), { status: 200, headers: { 'content-type': 'application/json' } }))
    const done = await ninth
    assert.equal(done.status, 200, 'the budget still had room after the failed build')
    assert.equal(inFlight, 7)
  } finally {
    for (const req of stalled) { try { req.destroy() } catch { /* gone */ } }
    await server.stop()
  }
})

/** Open one stream with a RAW node:http request and collect its NDJSON lines
 * (the same harness relay-stream.test.cjs drives; a plain fetch would pool
 * the socket and pin the test process). Resolves once the HEADERS arrive. */
function openStream(server, body, headers = AUTH) {
  return new Promise((resolve, reject) => {
    const req = http.request({
      host: '127.0.0.1', port: server.port, method: 'POST',
      path: '/_dsh/zen-remote/relay/v1/stream',
      headers: { ...headers, 'content-type': 'application/json', connection: 'close' },
      agent: false,
    }, (res) => {
      const lines = []
      let buffer = ''
      let doneResolve
      const done = new Promise((r) => { doneResolve = r })
      let ended = false
      const finish = () => {
        if (ended) return
        ended = true
        doneResolve()
      }
      res.on('data', (chunk) => {
        buffer += chunk.toString('utf8')
        let idx
        while ((idx = buffer.indexOf('\n')) >= 0) {
          const raw = buffer.slice(0, idx)
          buffer = buffer.slice(idx + 1)
          if (raw.trim() === '') continue
          try { lines.push(JSON.parse(raw)) } catch { lines.push({ parseError: raw }) }
        }
      })
      res.on('end', finish)
      res.on('close', finish)
      resolve({ status: res.statusCode, headers: res.headers, res, req, lines, done })
    })
    req.on('error', () => { /* the destroy() below surfaces here */ })
    req.end(JSON.stringify(body))
  })
}

/** One controllable upstream `terminal/attach` gate: the test pushes frames,
 * finishes or fails it; the route's abort lands as a gateway/cancelled throw.
 * The duplex half arrives ON THE CALL (`call.uplink`) — the queue the relay
 * built for /v1/stream-uplink. */
function makeAttachGate(call) {
  const pending = []
  let wake = () => {}
  let settled = 'open'
  call.signal?.addEventListener('abort', () => {
    if (settled === 'open') {
      settled = { error: Object.assign(new Error(`Remote invocation "${call.namespace}/${call.method}" was aborted`), { code: 'gateway/cancelled' }) }
      wake()
    }
  })
  const iterable = (async function* () {
    yield { type: 'snapshot', header: { id: call.args?.id ?? 'term-1' } }
    while (true) {
      if (pending.length > 0) {
        const next = pending.shift()
        if (next.kind === 'frame') yield next.frame
        else if (next.kind === 'throw') throw next.error
        else return
      } else if (settled !== 'open') {
        if (settled === 'done') return
        throw settled.error
      } else {
        await new Promise((resolve) => { wake = resolve })
      }
    }
  })()
  return {
    call,
    iterable,
    push: (frame) => { pending.push({ kind: 'frame', frame }); wake() },
    finish: () => { pending.push({ kind: 'return' }); wake() },
    get aborted() { return call.signal?.aborted === true },
  }
}

function consumeUplink(queue) {
  const received = []
  let error
  let settled = false
  const promise = (async () => {
    for await (const item of queue) received.push(item)
  })().catch((e) => { error = e }).finally(() => { settled = true })
  return { received, error: () => error, settled: () => settled, promise }
}

const uplinkPost = (server, body, headers = AUTH) =>
  server.fetch('/_dsh/zen-remote/relay/v1/stream-uplink', post('/u', body, headers))

test('TA-1 uplink: attach with uplink:true answers the handshake line, passes the queue+window through, forwards posts in order', async () => {
  const parts = makeParts('uplink-ok')
  parts.store.share('S-a')
  const gates = []
  parts.gateway.stream = async (call) => {
    const gate = makeAttachGate(call)
    gates.push(gate)
    return gate.iterable
  }
  const server = await startServer(parts.handler)
  try {
    const open = await openStream(server, {
      namespace: 'terminal', method: 'attach',
      args: { agentId: 'S-a', id: 'term-1', window: { cols: 80, rows: 24 } },
      uplink: true,
      uplinkWindow: { maxBytes: 1000, frameOverheadBytes: 8 },
    })
    assert.equal(open.status, 200)
    // The FIRST line is the uplink handshake: the client learns the stream id
    // before it may POST a single frame. (openStream resolves on HEADERS —
    // the first data chunk lands a tick later; the gate's snapshot frame may
    // already have followed it.)
    await waitFor(() => open.lines.length >= 1, { timeoutMs: 2000, intervalMs: 10, label: 'handshake line' })
    assert.equal(open.lines[0].type, 'uplink')
    assert.match(open.lines[0].streamId, /^[0-9a-f]{32}$/, 'a fresh 16-byte hex id per stream')
    const streamId = open.lines[0].streamId

    await waitFor(() => gates.length === 1, { timeoutMs: 2000, intervalMs: 10, label: 'gates.length === 1' })
    const gate = gates[0]
    assert.equal(gate.call.namespace, 'terminal')
    assert.equal(gate.call.method, 'attach')
    assert.deepEqual(gate.call.uplinkWindow, { maxBytes: 1000, frameOverheadBytes: 8 }, 'uplinkWindow rides through verbatim')
    assert.equal(typeof gate.call.uplink?.[Symbol.asyncIterator], 'function', 'the gateway got the uplink queue as an async iterable')

    const consume = consumeUplink(gate.call.uplink)
    const first = await uplinkPost(server, { streamId, seq: 1, items: [{ type: 'write', data: 'ls\n' }] })
    assert.equal(first.status, 200)
    assert.deepEqual(await first.json(), { ok: true })
    await waitFor(() => consume.received.length >= 1, { timeoutMs: 2000, intervalMs: 10, label: 'consume.received.length >= 1' })
    assert.deepEqual(consume.received, [{ type: 'write', data: 'ls\n' }], 'the frame reached the gateway queue in order')

    const second = await uplinkPost(server, { streamId, seq: 2, end: true })
    assert.equal(second.status, 200)
    await waitFor(consume.settled, { timeoutMs: 2000, intervalMs: 10, label: 'consume.settled' })
    assert.equal(consume.error(), undefined, 'end:true finishes the queue cleanly')
    assert.deepEqual(consume.received, [{ type: 'write', data: 'ls\n' }])

    // A frame AFTER the end is a client bug — 400, and the stream dies (the
    // queue recorded the failure and aborted the downstream).
    const late = await uplinkPost(server, { streamId, seq: 3, items: [{ type: 'write', data: 'x' }] })
    assert.equal(late.status, 400)
    assert.deepEqual(await late.json(), { ok: false, error: { code: 'uplink-after-end' } })
    await waitFor(() => gate.aborted, { timeoutMs: 2000, intervalMs: 10, label: 'gate.aborted' })

    gate.finish()
    await open.done
    assert.equal(open.lines.some((line) => line.type === 'uplink' && line !== open.lines[0]), false, 'exactly one handshake line')
  } finally { await server.stop() }
})

test('TA-1 uplink: unknown stream and foreign device 404, out-of-order 409, unshared 403, overflow 413 + abort, malformed 400', async () => {
  const parts = makeParts('uplink-bounds')
  parts.store.share('S-a')
  const gates = []
  parts.gateway.stream = async (call) => {
    const gate = makeAttachGate(call)
    gates.push(gate)
    return gate.iterable
  }
  const server = await startServer(parts.handler)
  try {
    const open = await openStream(server, {
      namespace: 'terminal', method: 'attach',
      args: { agentId: 'S-a', id: 'term-1' }, uplink: true,
    })
    await waitFor(() => open.lines.length >= 1, { timeoutMs: 2000, intervalMs: 10, label: 'handshake line' })
    const streamId = open.lines[0].streamId
    await waitFor(() => gates.length === 1, { timeoutMs: 2000, intervalMs: 10, label: 'gates.length === 1' })
    const gate = gates[0]

    // Unknown id: no live stream by that name.
    const unknown = await uplinkPost(server, { streamId: 'deadbeef'.repeat(4), seq: 1, items: [{ x: 1 }] })
    assert.equal(unknown.status, 404)
    assert.deepEqual(await unknown.json(), { ok: false, error: { code: 'unknown-stream' } })

    // Cross-device: the id is live but belongs to another pairing.
    const foreign = await uplinkPost(server, { streamId, seq: 1, items: [{ x: 1 }] }, { ...AUTH, 'x-zen-remote-device': 'device-other' })
    assert.equal(foreign.status, 404)
    assert.deepEqual(await foreign.json(), { ok: false, error: { code: 'unknown-stream' } })

    // Out of order: seq must count from 1 without gaps, and a refused seq
    // leaves the counter untouched (the corrected seq:1 below still passes).
    const late = await uplinkPost(server, { streamId, seq: 2, items: [{ x: 1 }] })
    assert.equal(late.status, 409)
    assert.deepEqual(await late.json(), { ok: false, error: { code: 'out-of-order' } })

    const consume = consumeUplink(gate.call.uplink)
    const first = await uplinkPost(server, { streamId, seq: 1, items: [{ type: 'write', data: 'ok' }] })
    assert.equal(first.status, 200)
    await waitFor(() => consume.received.length >= 1, { timeoutMs: 2000, intervalMs: 10, label: 'consume.received.length >= 1' })

    // Shape validation, before any ownership check.
    for (const [label, body] of [
      ['no streamId', { seq: 2, items: [{ x: 1 }] }],
      ['empty streamId', { streamId: '', seq: 2, items: [{ x: 1 }] }],
      ['seq 0', { streamId, seq: 0, items: [{ x: 1 }] }],
      ['seq float', { streamId, seq: 2.5, items: [{ x: 1 }] }],
      ['items not array', { streamId, seq: 2, items: 'x' }],
      ['end not boolean', { streamId, seq: 2, end: 1 }],
      ['neither items nor end', { streamId, seq: 2 }],
      ['empty items, no end', { streamId, seq: 2, items: [] }],
    ]) {
      const res = await uplinkPost(server, body)
      assert.equal(res.status, 400, label)
      assert.deepEqual(await res.json(), { ok: false, error: { code: 'bad-request' } }, label)
    }

    // The share table closing the session kills the whole channel: the
    // stream's own unshare subscription (T22b) ends the downstream AND its
    // finally removes the live entry, so a post arriving after the teardown
    // is refused `unknown-stream`. Within the teardown race window the post
    // would reach the route's share check first and get the 403 not-shared —
    // either verdict is a refusal, never a 200, and the downstream stream
    // itself ends with the `unshared` error line.
    parts.store.unshare('S-a', 'manual')
    const closed = await uplinkPost(server, { streamId, seq: 2, items: [{ x: 1 }] })
    assert.equal((await closed.json()).ok, false, 'an unshared session must never accept uplink posts')
    assert.ok(closed.status === 403 || closed.status === 404, `unshared post refused, got ${closed.status}`)
    await open.done
    assert.equal(
      open.lines.some((line) => line.type === 'error' && line.error?.code === 'unshared'),
      true,
      'the unshare ended the stream with the unshared line',
    )

    // Overflow — a FRESH stream, its queue deliberately UNCONSUMED so the
    // buffered bytes can only exceed the cap (256 KiB). An illegal
    // uplinkWindow meanwhile must NOT reach the gateway.
    parts.store.share('S-a')
    const openB = await openStream(server, {
      namespace: 'terminal', method: 'attach',
      args: { agentId: 'S-a', id: 'term-2' }, uplink: true,
      uplinkWindow: { maxBytes: 0, frameOverheadBytes: -1 },
    })
    await waitFor(() => openB.lines.length >= 1, { timeoutMs: 2000, intervalMs: 10, label: 'handshake line B' })
    const streamIdB = openB.lines[0].streamId
    await waitFor(() => gates.length === 2, { timeoutMs: 2000, intervalMs: 10, label: 'gates.length === 2' })
    const gateB = gates[1]
    assert.equal(gateB.call.uplinkWindow, undefined, 'an illegal uplinkWindow is dropped, not forwarded')
    const big = await uplinkPost(server, { streamId: streamIdB, seq: 1, items: [{ type: 'write', data: 'x'.repeat(270_000) }] })
    assert.equal(big.status, 413)
    assert.deepEqual(await big.json(), { ok: false, error: { code: 'uplink-overflow' } })
    await waitFor(() => gateB.aborted, { timeoutMs: 2000, intervalMs: 10, label: 'gateB.aborted' })
    assert.equal(gateB.aborted, true, 'the overflow aborted the downstream stream')
  } finally { await server.stop() }
})

test('TA-1 uplink: a single-direction stream carries no handshake line and no queue', async () => {
  const parts = makeParts('uplink-absent')
  parts.store.share('S-a')
  const gates = []
  parts.gateway.stream = async (call) => {
    const gate = makeAttachGate(call)
    gates.push(gate)
    return gate.iterable
  }
  const server = await startServer(parts.handler)
  try {
    const open = await openStream(server, { namespace: 'terminal', method: 'follow', args: { agentId: 'S-a', id: 'term-1' } })
    assert.equal(open.status, 200)
    await waitFor(() => gates.length === 1, { timeoutMs: 2000, intervalMs: 10, label: 'gateway stream' })
    gates[0].push({ type: 'output', data: 'hi' })
    gates[0].finish()
    await open.done
    assert.equal(open.lines[0].type, 'frame', 'the first line is a frame, not an uplink handshake')
    assert.equal(open.lines.some((line) => line.type === 'uplink'), false)
    assert.equal(gates[0].call.uplink, undefined)
    assert.equal(gates[0].call.uplinkWindow, undefined)
  } finally { await server.stop() }
})

test('TA-1 uplink: closeAll closes every live queue — posts answer unknown-stream and consumers finish', async () => {
  const parts = makeParts('uplink-closeall')
  parts.store.share('S-a')
  const gates = []
  parts.gateway.stream = async (call) => {
    const gate = makeAttachGate(call)
    gates.push(gate)
    return gate.iterable
  }
  const server = await startServer(parts.handler)
  try {
    const open = await openStream(server, {
      namespace: 'terminal', method: 'attach',
      args: { agentId: 'S-a', id: 'term-1' }, uplink: true,
    })
    await waitFor(() => open.lines.length >= 1, { timeoutMs: 2000, intervalMs: 10, label: 'handshake line' })
    const streamId = open.lines[0].streamId
    await waitFor(() => gates.length === 1, { timeoutMs: 2000, intervalMs: 10, label: 'gates.length === 1' })
    const consume = consumeUplink(gates[0].call.uplink)
    assert.equal(consume.settled(), false, 'the consumer is parked on the queue')

    parts.handler.closeAll('row reload')
    await waitFor(consume.settled, { timeoutMs: 2000, intervalMs: 10, label: 'consume.settled' })
    assert.equal(consume.error(), undefined, 'close() finishes the parked consumer instead of hanging it')
    assert.deepEqual(consume.received, [])

    const after = await uplinkPost(server, { streamId, seq: 1, items: [{ x: 1 }] })
    assert.equal(after.status, 404)
    assert.deepEqual(await after.json(), { ok: false, error: { code: 'unknown-stream' } })
  } finally { await server.stop() }
})

test('API-6 relay-server: agentPresets zero-share gate, workspace/insertSessionBefore & session/search filtering', async () => {
  const parts = makeParts('api6-server', { stream: workspaceStream([WORKSPACE('w-1', '/srv/w-1')]) })
  parts.gateway.invoke = async (call) => {
    parts.calls.push(call)
    if (call.namespace === 'workspace' && call.method === 'list') {
      return { items: [{ workspaceId: 'w-1', path: '/srv/w-1', title: 'Repo', sessionIds: ['S-a', 'S-secret'] }] }
    }
    if (call.namespace === 'workspace' && call.method === 'insertSessionBefore') {
      return { workspace: { workspaceId: 'w-1', path: '/srv/w-1', title: 'Repo', sessionIds: ['S-b', 'S-a', 'S-secret'] } }
    }
    if (call.namespace === 'session' && call.method === 'search') {
      return { items: [{ sessionId: 'S-a', title: 'Shared' }, { sessionId: 'S-secret', title: 'Secret' }], hasMore: true }
    }
    if (call.namespace === 'agentPresets' && call.method === 'list') {
      return { presets: [{ id: 'custom', name: 'SecretPrompt', isDefault: false }] }
    }
    if (call.namespace === 'agentPresets' && call.method === 'read') {
      return { agentPreset: call.args.agentPreset, content: 'TOP SECRET' }
    }
    return { ok: true }
  }
  const server = await startServer(parts.handler)
  try {
    const listZero = await server.fetch('/_dsh/zen-remote/relay/v1/invoke', post('/i', { namespace: 'agentPresets', method: 'list', args: {} }, AUTH))
    assert.equal(listZero.status, 200)
    assert.deepEqual(await listZero.json(), { ok: true, value: { presets: [] } })

    const readZero = await server.fetch('/_dsh/zen-remote/relay/v1/invoke', post('/i', { namespace: 'agentPresets', method: 'read', args: { agentPreset: 'custom' } }, AUTH))
    assert.equal(readZero.status, 403)
    assert.deepEqual(await readZero.json(), { ok: false, error: { code: 'not-shared' } })
    assert.equal(parts.calls.length, 0)

    parts.store.share('S-a')
    parts.store.share('S-b')

    const listOk = await server.fetch('/_dsh/zen-remote/relay/v1/invoke', post('/i', { namespace: 'agentPresets', method: 'list', args: {} }, AUTH))
    assert.deepEqual(await listOk.json(), { ok: true, value: { presets: [{ id: 'custom', name: 'SecretPrompt', isDefault: false }] } })

    const readOk = await server.fetch('/_dsh/zen-remote/relay/v1/invoke', post('/i', { namespace: 'agentPresets', method: 'read', args: { agentPreset: 'custom' } }, AUTH))
    assert.deepEqual(await readOk.json(), { ok: true, value: { agentPreset: 'custom', content: 'TOP SECRET' } })

    const searchRes = await server.fetch('/_dsh/zen-remote/relay/v1/invoke', post('/i', { namespace: 'session', method: 'search', args: { request: { query: 'x' } } }, AUTH))
    assert.deepEqual(await searchRes.json(), { ok: true, value: { items: [{ sessionId: 'S-a', title: 'Shared' }], hasMore: true } })

    const insertOk = await server.fetch(
      '/_dsh/zen-remote/relay/v1/invoke',
      post('/i', { namespace: 'workspace', method: 'insertSessionBefore', args: { request: { workspaceId: 'w-1', sessionId: 'S-b', beforeSessionId: 'S-a' } } }, AUTH),
    )
    assert.deepEqual(await insertOk.json(), {
      ok: true,
      value: { workspace: { workspaceId: 'w-1', path: '/srv/w-1', title: 'Repo', sessionIds: ['S-b', 'S-a'] } },
    })

    const insertMissingWs = await server.fetch(
      '/_dsh/zen-remote/relay/v1/invoke',
      post('/i', { namespace: 'workspace', method: 'insertSessionBefore', args: { request: { workspaceId: 'w-404', sessionId: 'S-b' } } }, AUTH),
    )
    assert.equal(insertMissingWs.status, 403)
    assert.deepEqual(await insertMissingWs.json(), { ok: false, error: { code: 'workspace/not-found' } })
  } finally { await server.stop() }
})

test('T3 /v1/session-snapshot: cold-safe single-next+return, post-await share recheck, cap=2, gzip, and knownCursor', async () => {
  const parts = makeParts('t3-session-snapshot')
  parts.store.share('S-a')
  parts.store.share('S-b')
  const snapshotPayload = (id, cursor, records, extra = {}) => ({
    type: 'snapshot',
    header: { id },
    cursor,
    records,
    hasMore: false,
    projections: { asOfSeq: cursor, values: {} },
    assistantStream: extra.assistantStream ?? { revision: 0 },
  })
  const makeRec = (seq, text = `msg-${seq}`) => ({ type: 'event', event: { seq, type: 'message', data: { text } } })

  let nextCalls = 0
  let returnCalls = 0
  let promoteCalled = false
  let customStreamFactory
  let touchCount = 0
  const origTouch = parts.store.touch.bind(parts.store)
  parts.store.touch = (id) => {
    touchCount += 1
    return origTouch(id)
  }
  const initialLastActivityAt = parts.store.list().find((e) => e.sessionId === 'S-a').lastActivityAt

  parts.gateway.stream = async (call) => {
    parts.calls.push(call)
    if (customStreamFactory) return customStreamFactory(call)
    return {
      [Symbol.asyncIterator]() {
        let pulled = 0
        return {
          async next() {
            nextCalls += 1
            pulled += 1
            if (pulled === 1) {
              return {
                done: false,
                value: snapshotPayload('S-a', 3, [makeRec(1, 'x'.repeat(500)), makeRec(2, 'x'.repeat(500)), makeRec(3, 'x'.repeat(500))]),
              }
            }
            promoteCalled = true
            return { done: true, value: undefined }
          },
          async return() {
            returnCalls += 1
            return { done: true, value: undefined }
          },
        }
      },
    }
  }

  const server = await startServer(parts.handler)
  try {
    const unshared = await server.fetch('/_dsh/zen-remote/relay/v1/session-snapshot', post('/s', { address: { kind: 'session', sessionId: 'S-secret' } }, AUTH))
    assert.equal(unshared.status, 403)
    assert.deepEqual(await unshared.json(), { ok: false, error: { code: 'not-shared' } })
    assert.equal(parts.calls.length, 0)

    const badAddr = await server.fetch('/_dsh/zen-remote/relay/v1/session-snapshot', post('/s', { address: { kind: 'nope' } }, AUTH))
    assert.equal(badAddr.status, 400)
    assert.deepEqual(await badAddr.json(), { ok: false, error: { code: 'bad-request' } })

    const badCursor = await server.fetch('/_dsh/zen-remote/relay/v1/session-snapshot', post('/s', { address: { kind: 'session', sessionId: 'S-a' }, knownCursor: -2 }, AUTH))
    assert.equal(badCursor.status, 400)
    assert.deepEqual(await badCursor.json(), { ok: false, error: { code: 'bad-request' } })

    const okGz = await server.fetch('/_dsh/zen-remote/relay/v1/session-snapshot', {
      method: 'POST',
      headers: { ...AUTH, 'content-type': 'application/json', 'x-zr-accept-encoding': 'gzip' },
      body: JSON.stringify({ address: { kind: 'session', sessionId: 'S-a' }, maxMessages: 500, turnWindow: { minMessages: 50, minTurns: 2 } }),
    })
    assert.equal(okGz.status, 200)
    assert.equal(okGz.headers.get('x-zr-content-encoding'), 'gzip')
    const parsedGz = JSON.parse(zlib.gunzipSync(Buffer.from(await okGz.arrayBuffer())).toString('utf8'))
    assert.equal(parsedGz.ok, true)
    assert.equal(parsedGz.value.mode, 'full')
    assert.equal(parsedGz.value.snapshot.cursor, 3)
    assert.equal(nextCalls, 1)
    assert.equal(returnCalls, 1)
    assert.equal(promoteCalled, false)
    assert.equal(parts.handler.viewerCount('S-a'), 0)
    assert.equal(touchCount, 0)
    assert.equal(parts.store.list().find((e) => e.sessionId === 'S-a').lastActivityAt, initialLastActivityAt)

    const unchanged = await server.fetch('/_dsh/zen-remote/relay/v1/session-snapshot', post('/s', { address: { kind: 'session', sessionId: 'S-a' }, knownCursor: 3 }, AUTH))
    assert.equal(unchanged.status, 200)
    const unchangedBody = await unchanged.json()
    assert.equal(unchangedBody.value.mode, 'unchanged')
    assert.equal(unchangedBody.value.cursor, 3)
    assert.equal('records' in unchangedBody.value, false)

    const delta = await server.fetch('/_dsh/zen-remote/relay/v1/session-snapshot', post('/s', { address: { kind: 'session', sessionId: 'S-a' }, knownCursor: 1 }, AUTH))
    assert.equal(delta.status, 200)
    const deltaBody = await delta.json()
    assert.equal(deltaBody.value.mode, 'delta')
    assert.equal(deltaBody.value.baseCursor, 1)
    assert.equal(deltaBody.value.cursor, 3)
    assert.deepEqual(deltaBody.value.records.map((r) => r.event.seq), [2, 3])

    customStreamFactory = () => ({
      [Symbol.asyncIterator]() {
        return {
          async next() {
            parts.store.unshare('S-b', 'manual')
            return { done: false, value: snapshotPayload('S-b', 1, [makeRec(1)]) }
          },
          async return() {
            return { done: true, value: undefined }
          },
        }
      },
    })
    const raceUnshare = await server.fetch('/_dsh/zen-remote/relay/v1/session-snapshot', post('/s', { address: { kind: 'session', sessionId: 'S-b' } }, AUTH))
    assert.equal(raceUnshare.status, 403)
    assert.deepEqual(await raceUnshare.json(), { ok: false, error: { code: 'not-shared' } })

    const gates = []
    customStreamFactory = () => ({
      [Symbol.asyncIterator]() {
        return {
          next: () => new Promise((resolve) => gates.push(() => resolve({ done: false, value: snapshotPayload('S-a', 1, []) }))),
          async return() { return { done: true, value: undefined } },
        }
      },
    })
    const p1 = server.fetch('/_dsh/zen-remote/relay/v1/session-snapshot', post('/s', { address: { kind: 'session', sessionId: 'S-a' } }, AUTH))
    const p2 = server.fetch('/_dsh/zen-remote/relay/v1/session-snapshot', post('/s', { address: { kind: 'session', sessionId: 'S-a' } }, AUTH))
    try {
      await waitFor(() => gates.length >= 2, { label: '2 in-flight snapshot requests' })
      const third = await server.fetch('/_dsh/zen-remote/relay/v1/session-snapshot', {
        ...post('/s', { address: { kind: 'session', sessionId: 'S-a' } }, AUTH),
        signal: AbortSignal.timeout(2000),
      })
      assert.equal(third.status, 429)
      assert.deepEqual(await third.json(), { ok: false, error: { code: 'too-many-snapshots' } })
    } finally {
      gates.forEach((fn) => fn())
    }
    const [r1, r2] = await Promise.all([p1, p2])
    assert.equal(r1.status, 200)
    assert.equal(r2.status, 200)

    customStreamFactory = () => ({
      [Symbol.asyncIterator]() {
        return {
          async next() { return { done: false, value: { type: 'not-a-snapshot' } } },
          async return() { return { done: true, value: undefined } },
        }
      },
    })
    const badFirst = await server.fetch('/_dsh/zen-remote/relay/v1/session-snapshot', post('/s', { address: { kind: 'session', sessionId: 'S-a' } }, AUTH))
    assert.equal(badFirst.status, 502)
    assert.deepEqual(await badFirst.json(), { ok: false, error: { code: 'internal' } })
  } finally { await server.stop() }
})

test('T2 /v1/session-snapshot: cross-device global cap = 3 and finally release on completion/error/non-snapshot', async (t) => {
  const parts = makeParts('t2-session-snapshot-global-cap')
  parts.store.share('S-a')
  const snapshotPayload = (id, cursor) => ({
    type: 'snapshot',
    header: { id },
    cursor,
    records: [],
    hasMore: false,
    projections: { asOfSeq: cursor, values: {} },
    assistantStream: { revision: 0 },
  })
  const gates = []
  t.after(() => {
    for (const g of gates) g.resolve({ done: true, value: undefined })
  })
  parts.gateway.stream = async () => ({
    [Symbol.asyncIterator]() {
      return {
        next: () => new Promise((resolve, reject) => {
          gates.push({ resolve, reject })
        }),
        async return() { return { done: true, value: undefined } },
      }
    },
  })

  const devA = { ...AUTH, 'x-zen-remote-device': 'dev-A' }
  const devB = { ...AUTH, 'x-zen-remote-device': 'dev-B' }
  const devC = { ...AUTH, 'x-zen-remote-device': 'dev-C' }
  const server = await startServer(parts.handler)
  t.after(() => server.stop())

  const pA1 = server.fetch('/_dsh/zen-remote/relay/v1/session-snapshot', post('/s', { address: { kind: 'session', sessionId: 'S-a' } }, devA))
  await waitFor(() => gates.length >= 1, { label: '1st in-flight snapshot request (pA1)' })
  const pA2 = server.fetch('/_dsh/zen-remote/relay/v1/session-snapshot', post('/s', { address: { kind: 'session', sessionId: 'S-a' } }, devA))
  await waitFor(() => gates.length >= 2, { label: '2nd in-flight snapshot request (pA2)' })
  const pB1 = server.fetch('/_dsh/zen-remote/relay/v1/session-snapshot', post('/s', { address: { kind: 'session', sessionId: 'S-a' } }, devB))
  await waitFor(() => gates.length >= 3, { label: '3rd in-flight snapshot request (pB1)' })

  const rejectedB = await server.fetch('/_dsh/zen-remote/relay/v1/session-snapshot', {
    ...post('/s', { address: { kind: 'session', sessionId: 'S-a' } }, devB),
    signal: AbortSignal.timeout(2000),
  })
  assert.equal(rejectedB.status, 429)
  assert.deepEqual(await rejectedB.json(), { ok: false, error: { code: 'too-many-snapshots' } })

  const rejectedC = await server.fetch('/_dsh/zen-remote/relay/v1/session-snapshot', {
    ...post('/s', { address: { kind: 'session', sessionId: 'S-a' } }, devC),
    signal: AbortSignal.timeout(2000),
  })
  assert.equal(rejectedC.status, 429)
  assert.deepEqual(await rejectedC.json(), { ok: false, error: { code: 'too-many-snapshots' } })
  assert.equal(gates.length, 3)

  gates[0].resolve({ done: false, value: snapshotPayload('S-a', 1) })
  assert.equal((await pA1).status, 200)

  const pC2 = server.fetch('/_dsh/zen-remote/relay/v1/session-snapshot', post('/s', { address: { kind: 'session', sessionId: 'S-a' } }, devC))
  await waitFor(() => gates.length >= 4, { label: '4th in-flight snapshot request after slot release' })

  const rejectedB2 = await server.fetch('/_dsh/zen-remote/relay/v1/session-snapshot', {
    ...post('/s', { address: { kind: 'session', sessionId: 'S-a' } }, devB),
    signal: AbortSignal.timeout(2000),
  })
  assert.equal(rejectedB2.status, 429)
  assert.deepEqual(await rejectedB2.json(), { ok: false, error: { code: 'too-many-snapshots' } })

  gates[1].reject(new Error('stream boom'))
  assert.equal((await pA2).status, 502)

  gates[2].resolve({ done: false, value: { type: 'not-a-snapshot' } })
  assert.equal((await pB1).status, 502)

  gates[3].resolve({ done: false, value: snapshotPayload('S-a', 2) })
  assert.equal((await pC2).status, 200)

  const f1 = server.fetch('/_dsh/zen-remote/relay/v1/session-snapshot', post('/s', { address: { kind: 'session', sessionId: 'S-a' } }, devA))
  const f2 = server.fetch('/_dsh/zen-remote/relay/v1/session-snapshot', post('/s', { address: { kind: 'session', sessionId: 'S-a' } }, devB))
  const f3 = server.fetch('/_dsh/zen-remote/relay/v1/session-snapshot', post('/s', { address: { kind: 'session', sessionId: 'S-a' } }, devC))
  await waitFor(() => gates.length >= 7, { label: '3 fresh in-flight snapshot requests after cleanup' })
  gates[4].resolve({ done: false, value: snapshotPayload('S-a', 3) })
  gates[5].resolve({ done: false, value: snapshotPayload('S-a', 3) })
  gates[6].resolve({ done: false, value: snapshotPayload('S-a', 3) })
  const [r1, r2, r3] = await Promise.all([f1, f2, f3])
  assert.equal(r1.status, 200)
  assert.equal(r2.status, 200)
  assert.equal(r3.status, 200)
})

test('Slice 2: POST /v1/invoke serves binary-envelope when x-zr-binary-envelope=1 and falls back to $zr-u8 for legacy callers', async (t) => {
  const rawBytes = new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d, 0x31, 0x2e, 0x37, 0x00, 0xff])
  const { handler, store } = makeParts('slice2-binary-envelope', {
    value: { data: rawBytes, mimeType: 'application/pdf', version: 'v-pdf-1' },
  })
  store.share('session-a')
  const server = await startServer(handler)
  t.after(() => server.stop())

  const binRes = await server.fetch(
    '/_dsh/zen-remote/relay/v1/invoke',
    post(
      '/i',
      { namespace: 'workspaceFiles', method: 'readBytes', args: { workspaceFileScopeId: 'session-a', path: 'doc.pdf' } },
      { ...AUTH, 'x-zr-accept-encoding': 'gzip', 'x-zr-binary-envelope': '1' },
    ),
  )
  assert.equal(binRes.status, 200)
  assert.equal(binRes.headers.get('x-zr-content-encoding'), BINARY_ENVELOPE_ENCODING)
  assert.equal(binRes.headers.get('content-type'), 'application/octet-stream')
  const binPayload = Buffer.from(await binRes.arrayBuffer())
  const decoded = decodeBinaryEnvelope(binPayload)
  assert.equal(decoded.ok, true)
  assert.equal(decoded.value.mimeType, 'application/pdf')
  assert.equal(decoded.value.version, 'v-pdf-1')
  assert.deepEqual(Array.from(decoded.value.data), Array.from(rawBytes))

  const legacyRes = await server.fetch(
    '/_dsh/zen-remote/relay/v1/invoke',
    post(
      '/i',
      { namespace: 'workspaceFiles', method: 'readBytes', args: { workspaceFileScopeId: 'session-a', path: 'doc.pdf' } },
      { ...AUTH },
    ),
  )
  assert.equal(legacyRes.status, 200)
  assert.equal(legacyRes.headers.get('x-zr-content-encoding'), null)
  const legacyJson = await legacyRes.json()
  assert.equal(legacyJson.ok, true)
  assert.equal(legacyJson.value.data['$zr-u8'], Buffer.from(rawBytes).toString('base64'))
})

test('Slice 3: POST /v1/invoke honors x-zr-if-version for binary methods and skips transfer when version matches', async (t) => {
  const rawBytes = new Uint8Array([1, 2, 3, 4, 5])
  let currentVersion = 'mtime:100'
  const home = path.join(ROOT, 'slice3-if-version-custom')
  fs.mkdirSync(home, { recursive: true })
  const store2 = createShareStore({ file: path.join(home, 'shares.json'), idleHours: 48 })
  store2.share('session-a')
  const handler2 = createRelayHandler({
    secret: SECRET,
    store: store2,
    gateway: {
      invoke: async () => ({ data: rawBytes, mimeType: 'image/png', version: currentVersion }),
      stream: async function* () {},
    },
    serverInfo: { serverId: loadServerId(home), serverName: () => 'test', dshVersion: '0.0.0-test' },
  })
  const server = await startServer(handler2)
  t.after(() => server.stop())

  const hitRes = await server.fetch(
    '/_dsh/zen-remote/relay/v1/invoke',
    post(
      '/i',
      { namespace: 'workspaceFiles', method: 'readBytes', args: { workspaceFileScopeId: 'session-a', path: 'a.png' } },
      { ...AUTH, 'x-zr-binary-envelope': '1', 'x-zr-if-version': 'mtime:100' },
    ),
  )
  assert.equal(hitRes.status, 200)
  assert.equal(hitRes.headers.get('x-zr-content-encoding'), null)
  assert.deepEqual(await hitRes.json(), { ok: true, notModified: true, version: 'mtime:100' })

  currentVersion = 'mtime:200'
  const missRes = await server.fetch(
    '/_dsh/zen-remote/relay/v1/invoke',
    post(
      '/i',
      { namespace: 'workspaceFiles', method: 'readBytes', args: { workspaceFileScopeId: 'session-a', path: 'a.png' } },
      { ...AUTH, 'x-zr-binary-envelope': '1', 'x-zr-if-version': 'mtime:100' },
    ),
  )
  assert.equal(missRes.status, 200)
  assert.equal(missRes.headers.get('x-zr-content-encoding'), BINARY_ENVELOPE_ENCODING)
  const decoded = decodeBinaryEnvelope(Buffer.from(await missRes.arrayBuffer()))
  assert.equal(decoded.value.version, 'mtime:200')
  assert.deepEqual(Array.from(decoded.value.data), Array.from(rawBytes))

  const unsharedRes = await server.fetch(
    '/_dsh/zen-remote/relay/v1/invoke',
    post(
      '/i',
      { namespace: 'workspaceFiles', method: 'readBytes', args: { workspaceFileScopeId: 'session-secret', path: 'a.png' } },
      { ...AUTH, 'x-zr-binary-envelope': '1', 'x-zr-if-version': 'mtime:200' },
    ),
  )
  assert.equal(unsharedRes.status, 403)
})

test('PR78-2: queued sessionStatus/follow frames are re-checked against share accessibility before write after unshare', async () => {
  const { EventEmitter } = require('node:events')
  const { Readable } = require('node:stream')

  let pushFrame
  let finishStream
  const parts = makeParts('pr78-session-status-drain-gate', {
    stream: async () => ({
      [Symbol.asyncIterator]() {
        const queue = []
        let waiter = null
        let done = false
        pushFrame = (item) => {
          if (waiter) {
            const w = waiter
            waiter = null
            w({ value: item, done: false })
          } else {
            queue.push(item)
          }
        }
        finishStream = () => {
          done = true
          if (waiter) {
            const w = waiter
            waiter = null
            w({ value: undefined, done: true })
          }
        }
        return {
          next() {
            if (queue.length > 0) return Promise.resolve({ value: queue.shift(), done: false })
            if (done) return Promise.resolve({ value: undefined, done: true })
            return new Promise((resolve) => { waiter = resolve })
          },
          return() {
            done = true
            return Promise.resolve({ value: undefined, done: true })
          },
        }
      },
    }),
  })
  parts.store.share('session-b')

  const req = Object.assign(
    Readable.from([Buffer.from(JSON.stringify({ namespace: 'sessionStatus', method: 'follow', args: {} }))]),
    {
      method: 'POST',
      url: '/_dsh/zen-remote/relay/v1/stream',
      headers: { ...AUTH, 'content-type': 'application/json' },
      socket: { remoteAddress: '127.0.0.1' },
    },
  )

  const writes = []
  let backpressured = true
  let sawFirstFrame = null
  const firstFrameWritten = new Promise((resolve) => { sawFirstFrame = resolve })
  let finishedRes = null
  const resDone = new Promise((resolve) => { finishedRes = resolve })

  const res = Object.assign(new EventEmitter(), {
    statusCode: 200,
    headersSent: false,
    writableEnded: false,
    destroyed: false,
    _headers: new Map(),
    setHeader(k, v) { this._headers.set(k.toLowerCase(), v) },
    getHeader(k) { return this._headers.get(k.toLowerCase()) },
    flushHeaders() { this.headersSent = true },
    writeHead(code) { this.statusCode = code; this.headersSent = true; return this },
    write(chunk) {
      const text = Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk)
      writes.push(text)
      if (writes.length === 1 && sawFirstFrame) sawFirstFrame()
      return !backpressured
    },
    end(chunk) {
      if (chunk !== undefined) this.write(chunk)
      this.writableEnded = true
      this.emit('finish')
      if (finishedRes) finishedRes()
    },
    destroy() {
      this.destroyed = true
      this.emit('close')
      if (finishedRes) finishedRes()
    },
  })

  let handlerError = null
  let handlerSettled = false
  const runPromise = parts.handler(req, res).then(
    () => { handlerSettled = true },
    (err) => { handlerSettled = true; handlerError = err },
  )
  while (!pushFrame) {
    if (handlerSettled) {
      throw handlerError ?? new Error(`handler returned early (status=${res.statusCode}, writes=${writes.join('')})`)
    }
    await new Promise((r) => setTimeout(r, 5))
  }

  const recA = (turn) => ({ sessionId: 'session-a', completedTurn: turn, failed: false, readTurn: turn - 1, manualUnread: false })
  const recB = (turn) => ({ sessionId: 'session-b', completedTurn: turn, failed: false, readTurn: turn - 1, manualUnread: false })

  pushFrame({ type: 'baseline', items: [recA(1), recB(1)] })
  await firstFrameWritten

  parts.store.share('session-a')
  parts.store.unshare('session-a')
  await new Promise((r) => setTimeout(r, 10))

  backpressured = false
  res.emit('drain')
  pushFrame({ type: 'changed', state: recB(2) })
  await new Promise((r) => setTimeout(r, 20))
  finishStream()
  await Promise.all([runPromise, resDone])

  const parsed = writes
    .join('')
    .trim()
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line))

  const frames = parsed.filter((entry) => entry.type === 'frame').map((entry) => entry.frame)
  // Queued changed(session-a) MUST be dropped; NO written frame may expose session-a
  for (const frame of frames) {
    if (frame.type === 'changed') {
      assert.notEqual(frame.state.sessionId, 'session-a')
    } else if (frame.type === 'baseline') {
      assert.equal(frame.items.some((item) => item.sessionId === 'session-a'), false)
    }
  }
  assert.equal(frames.some((f) => f.type === 'changed' && f.state.sessionId === 'session-b'), true)
})

test('PR78-R2-M1: gzip-negotiated sessionStatus/follow rechecks accessibility on both compression failure and success', async (t) => {
  const idA = 'session-a'
  const idB = 'session-b-keep'
  let compressCount = 0
  let pushFrame
  let finishStream
  let parts

  parts = makeParts('pr78-r2-gzip-recheck', {
    compressFrame: async (input) => {
      compressCount += 1
      // Revoke session-a while async compression is in flight:
      // #1 baseline -> reject compression; #2 changed -> reject compression; #3 changed -> resolve valid gzip
      parts.store.unshare(idA)
      if (compressCount <= 2) {
        throw new Error('simulated zlib failure')
      }
      return zlib.gzipSync(input, { level: 1 })
    },
    stream: async () => ({
      [Symbol.asyncIterator]() {
        const queue = []
        let waiter = null
        let done = false
        pushFrame = (item) => {
          if (waiter) {
            const w = waiter
            waiter = null
            w({ value: item, done: false })
          } else {
            queue.push(item)
          }
        }
        finishStream = () => {
          done = true
          if (waiter) {
            const w = waiter
            waiter = null
            w({ value: undefined, done: true })
          }
        }
        return {
          next() {
            if (queue.length > 0) return Promise.resolve({ value: queue.shift(), done: false })
            if (done) return Promise.resolve({ value: undefined, done: true })
            return new Promise((resolve) => { waiter = resolve })
          },
          return() {
            done = true
            return Promise.resolve({ value: undefined, done: true })
          },
        }
      },
    }),
  })
  assert.equal(parts.store.share(idA), true)
  assert.equal(parts.store.share(idB), true)

  const server = await startServer(parts.handler)
  t.after(() => server.stop())

  const resPromise = server.fetch(
    '/_dsh/zen-remote/relay/v1/stream',
    post(
      '/s',
      { namespace: 'sessionStatus', method: 'follow', args: {} },
      { ...AUTH, 'content-type': 'application/json', 'x-zr-accept-encoding': 'gzip' },
    ),
  )

  await waitFor(() => Boolean(pushFrame), { timeoutMs: 2000, intervalMs: 5, label: 'sessionStatus/follow pushFrame registered' })

  const mkState = (sessionId, turn, extra = {}) => ({
    sessionId,
    completedTurn: turn,
    failed: false,
    readTurn: turn - 1,
    manualUnread: false,
    ...extra,
  })

  pushFrame({ type: 'baseline', items: [mkState(idA, 1, { pad: 'p'.repeat(1100) }), mkState(idB, 1)] })
  const res = await resPromise
  assert.equal(res.status, 200)
  const reader = res.body.getReader()
  const decoder = new TextDecoder()
  let buf = ''
  const lines = []
  const readUntil = async (predicate) => {
    while (!predicate()) {
      const { done, value } = await reader.read()
      if (done) break
      buf += decoder.decode(value, { stream: true })
      const split = buf.split('\n')
      buf = split.pop() ?? ''
      for (const raw of split) {
        if (!raw) continue
        const obj = JSON.parse(raw)
        lines.push(obj.type === 'gz' ? JSON.parse(zlib.gunzipSync(Buffer.from(obj.b64, 'base64')).toString('utf8')) : obj)
      }
    }
  }

  await readUntil(() => lines.some((l) => l.type === 'frame'))

  parts.store.share(idA)
  await new Promise((r) => setTimeout(r, 15))
  pushFrame({ type: 'changed', state: mkState(idB, 2) })
  await readUntil(() => lines.some((l) => l.type === 'frame' && l.frame?.type === 'changed' && l.frame?.state?.completedTurn === 2))

  parts.store.share(idA)
  await new Promise((r) => setTimeout(r, 15))
  pushFrame({ type: 'changed', state: mkState(idB, 3) })
  await new Promise((r) => setTimeout(r, 20))
  finishStream()
  await readUntil(() => lines.some((l) => l.type === 'end'))

  assert.equal(compressCount, 3)
  const frames = lines.filter((l) => l.type === 'frame').map((l) => l.frame)
  for (const frame of frames) {
    if (frame.type === 'changed') {
      assert.notEqual(frame.state.sessionId, idA)
    } else if (frame.type === 'baseline') {
      assert.equal(frame.items.some((item) => item.sessionId === idA), false)
      assert.equal(frame.items.some((item) => item.sessionId === idB), true)
    }
  }
  assert.equal(frames.some((f) => f.type === 'changed' && f.state.sessionId === idB && f.state.completedTurn === 2), true)
  assert.equal(frames.some((f) => f.type === 'changed' && f.state.sessionId === idB && f.state.completedTurn === 3), true)
})

test('D23-a3 /side: session/fork origin:side auto-shares child and parentOf inherits restarted side sessions', async () => {
  const { createParentIndex, seedParentIndexFromSnapshots } = await import('../lib/activity.js')
  const index = createParentIndex()
  seedParentIndexFromSnapshots(index, [{ header: { id: 'side-old', origin: 'side', parentSession: 'S-parent' } }])

  const parts = makeParts('sidechat-fork', {
    value: { sessionId: 'side-new' },
    parentOf: index.parentOf,
  })
  parts.store.share('S-parent')
  const server = await startServer(parts.handler)
  try {
    // 1. Pre-existing restarted side conversation is accessible via parentOf inheritance
    const followOld = await server.fetch(
      '/_dsh/zen-remote/relay/v1/invoke',
      post('/_dsh/zen-remote/relay/v1/invoke', {
        namespace: 'session',
        method: 'projections',
        args: { request: { sessionId: 'side-old' } },
      }, AUTH),
    )
    assert.equal(followOld.status, 200)
    assert.equal((await followOld.json()).ok, true)

    // 2. session/fork with origin:'side' forwards origin and auto-shares the created child
    const forked = await server.fetch(
      '/_dsh/zen-remote/relay/v1/invoke',
      post('/_dsh/zen-remote/relay/v1/invoke', {
        namespace: 'session',
        method: 'fork',
        args: { request: { sessionId: 'S-parent', origin: 'side' } },
      }, AUTH),
    )
    assert.equal(forked.status, 200)
    assert.deepEqual(await forked.json(), { ok: true, value: { sessionId: 'side-new' } })
    assert.equal(parts.calls[1].args.request.origin, 'side')
    assert.equal(parts.store.isShared('side-new'), true)
  } finally {
    await server.stop()
  }
})

test('alpha.4 /side: sidechat/fork auto-shares child session and refuses unshared source', async () => {
  const parts = makeParts('sidechat-fork-alpha4', {
    value: { sessionId: 'side-fork-1' },
  })
  parts.store.share('S-parent')
  const server = await startServer(parts.handler)
  try {
    const sideForked = await server.fetch(
      '/_dsh/zen-remote/relay/v1/invoke',
      post('/_dsh/zen-remote/relay/v1/invoke', {
        namespace: 'sidechat',
        method: 'fork',
        args: { request: { sessionId: 'S-parent' } },
      }, AUTH),
    )
    assert.equal(sideForked.status, 200)
    assert.deepEqual(await sideForked.json(), { ok: true, value: { sessionId: 'side-fork-1' } })
    assert.equal(parts.store.isShared('side-fork-1'), true)

    const sideDenied = await server.fetch(
      '/_dsh/zen-remote/relay/v1/invoke',
      post('/_dsh/zen-remote/relay/v1/invoke', {
        namespace: 'sidechat',
        method: 'fork',
        args: { request: { sessionId: 'S-unshared' } },
      }, AUTH),
    )
    assert.equal(sideDenied.status, 403)
    assert.deepEqual(await sideDenied.json(), { ok: false, error: { code: 'not-shared' } })
  } finally {
    await server.stop()
  }
})

test('alpha.4 environmentOption/*: defaults closed (forbidden-method), honors live toggle and zero-share gate', async () => {
  let allowEnvs = false
  const parts = makeParts('env-option-gate', {
    getAllowRemoteEnvironments: () => allowEnvs,
    invokeImpl: (call) => {
      if (call.namespace === 'environmentOption' && call.method === 'state') {
        return { hosts: [{ handle: 'ssh-1', displayName: 'GPU Box' }], selection: null, startDirectory: '/srv' }
      }
      if (call.namespace === 'environmentOption' && call.method === 'listDirectories') {
        return { path: '/srv', root: '/', crumbs: [], directories: [], truncated: false }
      }
      return { host: 'ssh-1', cwd: '/srv/app' }
    },
  })
  const server = await startServer(parts.handler)
  try {
    // 1. Default false -> all 4 methods refused with forbidden-method even when session is shared
    parts.store.share('S-1')
    for (const [method, args] of [
      ['state', { sessionId: 'S-1' }],
      ['listDirectories', { handle: 'ssh-1', path: '/srv' }],
      ['setSelection', { sessionId: 'S-1', handle: 'ssh-1', cwd: '/srv/app' }],
      ['clearSelection', { sessionId: 'S-1' }],
    ]) {
      const denied = await server.fetch('/_dsh/zen-remote/relay/v1/invoke', post('/_dsh/zen-remote/relay/v1/invoke', {
        namespace: 'environmentOption',
        method,
        args,
      }, AUTH))
      assert.equal(denied.status, 403, method)
      assert.deepEqual(await denied.json(), { ok: false, error: { code: 'forbidden-method' } }, method)
    }
    assert.equal(parts.calls.length, 0)

    // 2. Flip live toggle true, but unshare all sessions -> listDirectories hits zero-share gate
    allowEnvs = true
    parts.store.unshare('S-1')
    const zeroShare = await server.fetch('/_dsh/zen-remote/relay/v1/invoke', post('/_dsh/zen-remote/relay/v1/invoke', {
      namespace: 'environmentOption',
      method: 'listDirectories',
      args: { handle: 'ssh-1', path: '/srv' },
    }, AUTH))
    assert.equal(zeroShare.status, 403)
    assert.deepEqual(await zeroShare.json(), { ok: false, error: { code: 'not-shared' } })

    // 3. Share a session -> all 4 allowed for shared session, unshared session still 403 not-shared
    parts.store.share('S-1')
    const stateOk = await server.fetch('/_dsh/zen-remote/relay/v1/invoke', post('/_dsh/zen-remote/relay/v1/invoke', {
      namespace: 'environmentOption',
      method: 'state',
      args: { sessionId: 'S-1' },
    }, AUTH))
    assert.equal(stateOk.status, 200)
    assert.equal((await stateOk.json()).ok, true)

    const listOk = await server.fetch('/_dsh/zen-remote/relay/v1/invoke', post('/_dsh/zen-remote/relay/v1/invoke', {
      namespace: 'environmentOption',
      method: 'listDirectories',
      args: { handle: 'ssh-1', path: '/srv' },
    }, AUTH))
    assert.equal(listOk.status, 200)
    assert.equal((await listOk.json()).ok, true)

    const unsharedState = await server.fetch('/_dsh/zen-remote/relay/v1/invoke', post('/_dsh/zen-remote/relay/v1/invoke', {
      namespace: 'environmentOption',
      method: 'state',
      args: { sessionId: 'S-unshared' },
    }, AUTH))
    assert.equal(unsharedState.status, 403)
    assert.deepEqual(await unsharedState.json(), { ok: false, error: { code: 'not-shared' } })
  } finally {
    await server.stop()
  }
})

test('0.3.0-alpha.1 execHostOption/*: defaults closed (forbidden-method), honors live toggle and zero-share gate', async () => {
  let allowEnvs = false
  const parts = makeParts('exec-host-option-gate', {
    getAllowRemoteEnvironments: () => allowEnvs,
    invokeImpl: (call) => {
      if (call.namespace === 'execHostOption' && call.method === 'state') {
        return { hosts: [{ handle: 'ssh-1', displayName: 'GPU Box' }], selection: null }
      }
      if (call.namespace === 'execHostOption' && call.method === 'listDirectories') {
        return { path: '/srv', root: '/', home: '/home/u', crumbs: [], directories: [], truncated: false }
      }
      return { host: 'ssh-1', cwd: '/srv/app' }
    },
  })
  const server = await startServer(parts.handler)
  try {
    parts.store.share('S-1')
    for (const [method, args] of [
      ['state', { sessionId: 'S-1' }],
      ['listDirectories', { handle: 'ssh-1', path: '/srv' }],
      ['setSelection', { sessionId: 'S-1', handle: 'ssh-1', cwd: '/srv/app' }],
      ['clearSelection', { sessionId: 'S-1' }],
    ]) {
      const denied = await server.fetch('/_dsh/zen-remote/relay/v1/invoke', post('/_dsh/zen-remote/relay/v1/invoke', {
        namespace: 'execHostOption',
        method,
        args,
      }, AUTH))
      assert.equal(denied.status, 403, method)
      assert.deepEqual(await denied.json(), { ok: false, error: { code: 'forbidden-method' } }, method)
    }
    assert.equal(parts.calls.length, 0)

    allowEnvs = true
    parts.store.unshare('S-1')
    const zeroShare = await server.fetch('/_dsh/zen-remote/relay/v1/invoke', post('/_dsh/zen-remote/relay/v1/invoke', {
      namespace: 'execHostOption',
      method: 'listDirectories',
      args: { handle: 'ssh-1', path: '/srv' },
    }, AUTH))
    assert.equal(zeroShare.status, 403)
    assert.deepEqual(await zeroShare.json(), { ok: false, error: { code: 'not-shared' } })

    parts.store.share('S-1')
    const stateOk = await server.fetch('/_dsh/zen-remote/relay/v1/invoke', post('/_dsh/zen-remote/relay/v1/invoke', {
      namespace: 'execHostOption',
      method: 'state',
      args: { sessionId: 'S-1' },
    }, AUTH))
    assert.equal(stateOk.status, 200)
    assert.equal((await stateOk.json()).ok, true)

    const listOk = await server.fetch('/_dsh/zen-remote/relay/v1/invoke', post('/_dsh/zen-remote/relay/v1/invoke', {
      namespace: 'execHostOption',
      method: 'listDirectories',
      args: { handle: 'ssh-1', path: '/srv' },
    }, AUTH))
    assert.equal(listOk.status, 200)
    assert.equal((await listOk.json()).ok, true)
  } finally {
    await server.stop()
  }
})

test('0.3.0-rc.1: missing rewind service is reported only after checking the share', async () => {
  const parts = makeParts('no-rewind', { hasRewind: () => false })
  const server = await startServer(parts.handler)
  const url = '/_dsh/zen-remote/relay/v1/invoke'
  const call = () => server.fetch(url, post(url, {
    namespace: 'rewind', method: 'rewind', args: { request: { sessionId: 's1', retractedUserMessageId: 'm' } },
  }, AUTH))
  try {
    assert.equal((await call()).status, 403)
    parts.store.share('s1')
    assert.deepEqual(await (await call()).json(), { ok: false, error: { code: 'gateway/invocation-unavailable' } })
    assert.equal(parts.calls.length, 0)
    assert.equal(parts.deferredRewinds.has('s1'), false)
  } finally {
    await server.stop()
  }
})

test('0.3.0-alpha.1 rewind/rewind: auto-shares newSessionId on success, rejects missing/empty newSessionId as gateway/internal, refuses unshared source', async () => {
  let reply = { newSessionId: 'rewound-1', sourceArchived: true }
  const parts = makeParts('rewind-relay', {
    invokeImpl: () => reply,
  })
  parts.store.share('S-src')
  const server = await startServer(parts.handler)
  try {
    const okRes = await server.fetch('/_dsh/zen-remote/relay/v1/invoke', post('/_dsh/zen-remote/relay/v1/invoke', {
      namespace: 'rewind',
      method: 'rewind',
      args: { request: { sessionId: 'S-src', retractedUserMessageId: 'msg-1' } },
    }, AUTH))
    assert.equal(okRes.status, 200)
    assert.deepEqual(await okRes.json(), { ok: true, value: { newSessionId: 'rewound-1', sourceArchived: true } })
    assert.equal(parts.store.isShared('rewound-1'), true)

    const beforeCount = parts.store.list().length
    for (const malformedReply of [{ newSessionId: '', sourceArchived: false }, { sourceArchived: false }]) {
      reply = malformedReply
      const emptyIdRes = await server.fetch('/_dsh/zen-remote/relay/v1/invoke', post('/_dsh/zen-remote/relay/v1/invoke', {
        namespace: 'rewind',
        method: 'rewind',
        args: { request: { sessionId: 'S-src', retractedUserMessageId: 'msg-2' } },
      }, AUTH))
      assert.equal(emptyIdRes.status, 200)
      assert.deepEqual(await emptyIdRes.json(), { ok: false, error: { code: 'gateway/internal' } })
      assert.equal(parts.store.list().length, beforeCount)
    }

    const deniedRes = await server.fetch('/_dsh/zen-remote/relay/v1/invoke', post('/_dsh/zen-remote/relay/v1/invoke', {
      namespace: 'rewind',
      method: 'rewind',
      args: { request: { sessionId: 'S-unshared', retractedUserMessageId: 'msg-1' } },
    }, AUTH))
    assert.equal(deniedRes.status, 403)
    assert.deepEqual(await deniedRes.json(), { ok: false, error: { code: 'not-shared' } })
  } finally {
    await server.stop()
  }
})

test('0.3.0-alpha.1 rewind/rewind: defers creation hook in flight, refuses 403 without sharing child when source revoked (autoShare false & true)', async () => {
  for (const autoShare of [false, true]) {
    let markEntered
    const invokeEntered = new Promise((resolve) => {
      markEntered = resolve
    })
    let releaseInvoke
    const invokeGate = new Promise((resolve) => {
      releaseInvoke = resolve
    })
    let hookShared = null
    let parts
    parts = makeParts(`rewind-revoked-inflight-${autoShare}`, {
      invokeImpl: async () => {
        hookShared = onSessionCreated(
          { id: 'rewound-revoked', origin: 'rewind', parentSession: 'S-src', isSeeded: true },
          { store: parts.store, autoShare, parentOf: () => undefined, isDeferredRewindParent: parts.deferredRewinds.has },
        )
        markEntered()
        return await invokeGate
      },
    })
    parts.store.share('S-src')
    const server = await startServer(parts.handler)
    try {
      const pendingRes = server.fetch('/_dsh/zen-remote/relay/v1/invoke', post('/_dsh/zen-remote/relay/v1/invoke', {
        namespace: 'rewind',
        method: 'rewind',
        args: { request: { sessionId: 'S-src', retractedUserMessageId: 'msg-1' } },
      }, AUTH))
      await invokeEntered
      assert.equal(hookShared, false, `autoShare=${autoShare}: onSessionCreated must defer while relay rewind is in flight`)
      assert.equal(parts.store.isShared('rewound-revoked'), false)

      parts.store.unshare('S-src', 'manual')
      releaseInvoke({ newSessionId: 'rewound-revoked', sourceArchived: true })

      const revokedRes = await pendingRes
      assert.equal(revokedRes.status, 403)
      assert.deepEqual(await revokedRes.json(), { ok: false, error: { code: 'not-shared' } })
      assert.equal(parts.store.isShared('rewound-revoked'), false)
      assert.equal(parts.deferredRewinds.has('S-src'), false)
    } finally {
      await server.stop()
    }
  }
})

test('0.3.0-alpha.1 rewind/rewind: shares deferred child on success, preserves manual child revoke during archival, and releases hold on error', async () => {
  // 1. Success after deferred creation hook
  {
    let markEntered
    const invokeEntered = new Promise((resolve) => {
      markEntered = resolve
    })
    let releaseInvoke
    const invokeGate = new Promise((resolve) => {
      releaseInvoke = resolve
    })
    let hookShared = null
    let parts
    parts = makeParts('rewind-deferred-success', {
      invokeImpl: async () => {
        hookShared = onSessionCreated(
          { id: 'rewound-ok', origin: 'rewind', parentSession: 'S-src', isSeeded: true },
          { store: parts.store, autoShare: false, parentOf: () => undefined, isDeferredRewindParent: parts.deferredRewinds.has },
        )
        markEntered()
        return await invokeGate
      },
    })
    parts.store.share('S-src')
    const server = await startServer(parts.handler)
    try {
      const pendingRes = server.fetch('/_dsh/zen-remote/relay/v1/invoke', post('/_dsh/zen-remote/relay/v1/invoke', {
        namespace: 'rewind',
        method: 'rewind',
        args: { request: { sessionId: 'S-src', retractedUserMessageId: 'msg-1' } },
      }, AUTH))
      await invokeEntered
      assert.equal(hookShared, false)
      assert.equal(parts.store.isShared('rewound-ok'), false)

      releaseInvoke({ newSessionId: 'rewound-ok', sourceArchived: true })
      const okRes = await pendingRes
      assert.equal(okRes.status, 200)
      assert.equal(parts.store.isShared('rewound-ok'), true)
      assert.equal(parts.deferredRewinds.has('S-src'), false)
    } finally {
      await server.stop()
    }
  }

  // 2. Child manually revoked during archival returns 403 not-shared and is not re-shared on completion
  {
    let markEntered
    const invokeEntered = new Promise((resolve) => {
      markEntered = resolve
    })
    let releaseInvoke
    const invokeGate = new Promise((resolve) => {
      releaseInvoke = resolve
    })
    let hookShared = null
    let parts
    parts = makeParts('rewind-child-revoked', {
      invokeImpl: async () => {
        hookShared = onSessionCreated(
          { id: 'rewound-manual-off', origin: 'rewind', parentSession: 'S-src', isSeeded: true },
          { store: parts.store, autoShare: false, parentOf: () => undefined, isDeferredRewindParent: parts.deferredRewinds.has },
        )
        markEntered()
        return await invokeGate
      },
    })
    parts.store.share('S-src')
    const server = await startServer(parts.handler)
    try {
      const pendingRes = server.fetch('/_dsh/zen-remote/relay/v1/invoke', post('/_dsh/zen-remote/relay/v1/invoke', {
        namespace: 'rewind',
        method: 'rewind',
        args: { request: { sessionId: 'S-src', retractedUserMessageId: 'msg-1' } },
      }, AUTH))
      await invokeEntered
      assert.equal(hookShared, false)

      parts.store.share('rewound-manual-off')
      parts.store.unshare('rewound-manual-off', 'manual')
      releaseInvoke({ newSessionId: 'rewound-manual-off', sourceArchived: true })

      const res = await pendingRes
      assert.equal(res.status, 403)
      assert.deepEqual(await res.json(), { ok: false, error: { code: 'not-shared' } })
      assert.equal(parts.store.isShared('rewound-manual-off'), false)
      assert.equal(parts.deferredRewinds.has('S-src'), false)
    } finally {
      await server.stop()
    }
  }

  // 3. Active source + workspace-attach-failed translates inaccessible child into terminal gateway/internal and releases hold
  {
    const err = Object.assign(
      new Error('session "rewound-unattached" could not attach to workspace "ws-9"'),
      { code: 'session/workspace-attach-failed', details: { sessionId: 'rewound-unattached', workspaceId: 'ws-9' } },
    )
    let hookShared = null
    let parts
    parts = makeParts('rewind-error-release', {
      invokeImpl: async () => {
        hookShared = onSessionCreated(
          { id: 'rewound-unattached', origin: 'rewind', parentSession: 'S-src', isSeeded: true },
          { store: parts.store, autoShare: false, parentOf: () => undefined, isDeferredRewindParent: parts.deferredRewinds.has },
        )
        throw err
      },
    })
    parts.store.share('S-src')
    const server = await startServer(parts.handler)
    try {
      const failRes = await server.fetch('/_dsh/zen-remote/relay/v1/invoke', post('/_dsh/zen-remote/relay/v1/invoke', {
        namespace: 'rewind',
        method: 'rewind',
        args: { request: { sessionId: 'S-src', retractedUserMessageId: 'msg-1' } },
      }, AUTH))
      assert.equal(hookShared, false)
      assert.equal(failRes.status, 200)
      assert.deepEqual(await failRes.json(), { ok: false, error: { code: 'gateway/internal' } })
      assert.equal(parts.store.isShared('rewound-unattached'), false)
      assert.equal(parts.deferredRewinds.has('S-src'), false)

      assert.equal(
        onSessionCreated(
          { id: 'rewind-local-after-err', origin: 'rewind', parentSession: 'S-src', isSeeded: true },
          { store: parts.store, autoShare: false, parentOf: () => undefined, isDeferredRewindParent: parts.deferredRewinds.has },
        ),
        true,
      )
      assert.equal(parts.store.isShared('rewind-local-after-err'), true)
    } finally {
      await server.stop()
    }
  }
})

test('0.3.0-alpha.1 rewind/rewind: rechecks authorization on rejection (source/child revoke) and preserves fork-unavailable for shared source', async () => {
  // a. Source revoked in flight + workspace-attach-failed returns 403 not-shared without leaking child or workspace IDs
  {
    let markEntered
    const invokeEntered = new Promise((resolve) => {
      markEntered = resolve
    })
    let releaseReject
    const invokeGate = new Promise((resolve) => {
      releaseReject = resolve
    })
    let hookShared = null
    let parts
    parts = makeParts('rewind-reject-source-revoked', {
      invokeImpl: async () => {
        hookShared = onSessionCreated(
          { id: 'rewound-err-revoked', origin: 'rewind', parentSession: 'S-src', isSeeded: true },
          { store: parts.store, autoShare: false, parentOf: () => undefined, isDeferredRewindParent: parts.deferredRewinds.has },
        )
        markEntered()
        await invokeGate
        throw Object.assign(
          new Error('session "rewound-err-revoked" could not attach to workspace "ws-secret"'),
          { code: 'session/workspace-attach-failed', details: { sessionId: 'rewound-err-revoked', workspaceId: 'ws-secret' } },
        )
      },
    })
    parts.store.share('S-src')
    const server = await startServer(parts.handler)
    try {
      const pendingRes = server.fetch('/_dsh/zen-remote/relay/v1/invoke', post('/_dsh/zen-remote/relay/v1/invoke', {
        namespace: 'rewind',
        method: 'rewind',
        args: { request: { sessionId: 'S-src', retractedUserMessageId: 'msg-1' } },
      }, AUTH))
      await invokeEntered
      assert.equal(hookShared, false)

      parts.store.unshare('S-src', 'manual')
      releaseReject()

      const res = await pendingRes
      assert.equal(res.status, 403)
      const rawText = await res.text()
      assert.equal(rawText.includes('rewound-err-revoked'), false)
      assert.equal(rawText.includes('ws-secret'), false)
      assert.deepEqual(JSON.parse(rawText), { ok: false, error: { code: 'not-shared' } })
      assert.equal(parts.store.isShared('rewound-err-revoked'), false)
      assert.equal(parts.deferredRewinds.has('S-src'), false)
    } finally {
      await server.stop()
    }
  }

  // b. Source revoked in flight + fork-unavailable returns 403 not-shared
  {
    let markEntered
    const invokeEntered = new Promise((resolve) => {
      markEntered = resolve
    })
    let releaseReject
    const invokeGate = new Promise((resolve) => {
      releaseReject = resolve
    })
    const parts = makeParts('rewind-reject-fork-unavail-revoked', {
      invokeImpl: async () => {
        markEntered()
        await invokeGate
        throw Object.assign(new Error('no completed prefix'), {
          code: 'session/fork-unavailable',
          details: { sessionId: 'S-src' },
        })
      },
    })
    parts.store.share('S-src')
    const server = await startServer(parts.handler)
    try {
      const pendingRes = server.fetch('/_dsh/zen-remote/relay/v1/invoke', post('/_dsh/zen-remote/relay/v1/invoke', {
        namespace: 'rewind',
        method: 'rewind',
        args: { request: { sessionId: 'S-src', retractedUserMessageId: 'msg-1' } },
      }, AUTH))
      await invokeEntered
      parts.store.unshare('S-src', 'manual')
      releaseReject()

      const res = await pendingRes
      assert.equal(res.status, 403)
      assert.deepEqual(await res.json(), { ok: false, error: { code: 'not-shared' } })
    } finally {
      await server.stop()
    }
  }

  // d. Active source + manual child revoke in flight + workspace-attach-failed returns 403 not-shared
  {
    let markEntered
    const invokeEntered = new Promise((resolve) => {
      markEntered = resolve
    })
    let releaseReject
    const invokeGate = new Promise((resolve) => {
      releaseReject = resolve
    })
    let parts
    parts = makeParts('rewind-reject-child-revoked', {
      invokeImpl: async () => {
        onSessionCreated(
          { id: 'rewound-err-manual-off', origin: 'rewind', parentSession: 'S-src', isSeeded: true },
          { store: parts.store, autoShare: false, parentOf: () => undefined, isDeferredRewindParent: parts.deferredRewinds.has },
        )
        markEntered()
        await invokeGate
        throw Object.assign(
          new Error('session "rewound-err-manual-off" could not attach to workspace "ws-9"'),
          { code: 'session/workspace-attach-failed', details: { sessionId: 'rewound-err-manual-off', workspaceId: 'ws-9' } },
        )
      },
    })
    parts.store.share('S-src')
    const server = await startServer(parts.handler)
    try {
      const pendingRes = server.fetch('/_dsh/zen-remote/relay/v1/invoke', post('/_dsh/zen-remote/relay/v1/invoke', {
        namespace: 'rewind',
        method: 'rewind',
        args: { request: { sessionId: 'S-src', retractedUserMessageId: 'msg-1' } },
      }, AUTH))
      await invokeEntered
      parts.store.share('rewound-err-manual-off')
      parts.store.unshare('rewound-err-manual-off', 'manual')
      releaseReject()

      const res = await pendingRes
      assert.equal(res.status, 403)
      assert.deepEqual(await res.json(), { ok: false, error: { code: 'not-shared' } })
      assert.equal(parts.store.isShared('rewound-err-manual-off'), false)
    } finally {
      await server.stop()
    }
  }

  // e. Active source + fork-unavailable passes through HTTP 200 error envelope with details
  {
    const parts = makeParts('rewind-reject-fork-unavail-shared', {
      invokeImpl: async () => {
        throw Object.assign(new Error('no completed prefix'), {
          code: 'session/fork-unavailable',
          details: { sessionId: 'S-src' },
        })
      },
    })
    parts.store.share('S-src')
    const server = await startServer(parts.handler)
    try {
      const res = await server.fetch('/_dsh/zen-remote/relay/v1/invoke', post('/_dsh/zen-remote/relay/v1/invoke', {
        namespace: 'rewind',
        method: 'rewind',
        args: { request: { sessionId: 'S-src', retractedUserMessageId: 'msg-1' } },
      }, AUTH))
      assert.equal(res.status, 200)
      assert.deepEqual(await res.json(), {
        ok: false,
        error: { code: 'session/fork-unavailable', message: 'no completed prefix', details: { sessionId: 'S-src' } },
      })
    } finally {
      await server.stop()
    }
  }
})

test('0.4.0-alpha.1 relay-server: workspace/updateEnvironment and workspace/checkResources stay local-only and are rejected by relay', async () => {
  const env1 = {
    environmentId: 'env-1',
    resources: [{ kind: 'dir', path: '/srv/w-1' }],
    createdAt: '2026-12-23T00:00:00.000Z',
    updatedAt: '2026-12-23T00:00:00.000Z',
  }
  const parts = makeParts('dsh-040-server', {
    stream: async function* (call) {
      if (call.namespace === 'workspace' && call.method === 'follow') {
        yield {
          type: 'baseline',
          value: {
            items: [{ ...WORKSPACE('w-1', '/srv/w-1'), defaultEnvironmentId: 'env-1' }],
            environments: [env1],
            archivedSessionIds: [],
            pinnedSessionIds: [],
          },
        }
      }
    },
  })
  parts.gateway.invoke = async (call) => {
    parts.calls.push(call)
    return { ok: true }
  }
  const server = await startServer(parts.handler)
  try {
    // workspace/updateEnvironment is rejected even for an owned environmentId
    const updateDenied = await server.fetch(
      '/_dsh/zen-remote/relay/v1/invoke',
      post(
        '/i',
        {
          namespace: 'workspace',
          method: 'updateEnvironment',
          args: {
            request: {
              environmentId: 'env-1',
              resources: [
                { kind: 'dir', path: '/srv/w-1' },
                { kind: 'dir', path: '/srv/shared' },
              ],
            },
          },
        },
        AUTH,
      ),
    )
    assert.equal(updateDenied.status, 403)
    assert.deepEqual(await updateDenied.json(), { ok: false, error: { code: 'forbidden-method' } })

    // workspace/checkResources is not relayed (local-only)
    const checkDenied = await server.fetch(
      '/_dsh/zen-remote/relay/v1/invoke',
      post(
        '/i',
        {
          namespace: 'workspace',
          method: 'checkResources',
          args: { request: { resources: [{ kind: 'dir', path: '/srv/w-1' }] } },
        },
        AUTH,
      ),
    )
    assert.equal(checkDenied.status, 403)
    assert.deepEqual(await checkDenied.json(), { ok: false, error: { code: 'forbidden-method' } })
    assert.equal(parts.calls.length, 0, 'workspace/updateEnvironment and workspace/checkResources never reach gateway.invoke')
  } finally {
    await server.stop()
  }
})

test('0.4.0-alpha.2 relay-server: session/searchStream filtering and bidirectional search <-> searchStream fallback', async () => {
  {
    const parts = makeParts('alpha2-search-stream-filter', {
      stream: async function* (call) {
        if (call.namespace === 'session' && call.method === 'searchStream') {
          yield {
            type: 'matches',
            items: [
              { sessionId: 'S-secret', field: 'title', snippet: 'secret', highlights: [] },
            ],
          }
          yield {
            type: 'matches',
            items: [
              { sessionId: 'S-shared', field: 'prompt', snippet: 'shared hit', highlights: [{ start: 0, end: 6 }] },
              { sessionId: 'S-secret', field: 'response', snippet: 'hidden', highlights: [] },
            ],
          }
          yield { type: 'done', hasMore: true, available: true, complete: false, progress: { state: 'indexing' } }
        }
      },
    })
    parts.store.share('S-shared')
    const server = await startServer(parts.handler)
    try {
      const s = await openStream(server, { namespace: 'session', method: 'searchStream', args: { request: { query: 'hit' } } })
      assert.equal(s.status, 200)
      await s.done
      const frames = s.lines.filter((l) => l.type === 'frame').map((l) => l.frame)
      assert.deepEqual(frames, [
        {
          type: 'matches',
          items: [{ sessionId: 'S-shared', field: 'prompt', snippet: 'shared hit', highlights: [{ start: 0, end: 6 }] }],
        },
        { type: 'done', hasMore: true, available: true, complete: false, progress: { state: 'indexing' } },
      ])
      assert.equal(s.lines[s.lines.length - 1].type, 'end')
      assert.equal(parts.handler.viewerCount('S-shared'), 0)
    } finally {
      await server.stop()
    }
  }

  {
    const archivedSource = ['S-arch-shared', 'S-arch-secret']
    const parts = makeParts('alpha2-search-stream-to-unary', {
      getArchivedSessionIds: () => archivedSource,
      stream: async () => {
        throw Object.assign(new Error('missing'), { code: 'gateway/invocation-unavailable' })
      },
      invokeImpl: async (call) => {
        if (call.namespace === 'session' && call.method === 'search') {
          return {
            items: [
              { sessionId: 'S-seen', title: 'Seen', snippet: 'already seen' },
              { sessionId: 'S-shared-1', title: 'Hit 1', snippet: 'match one' },
              { sessionId: 'S-shared-2', title: 'Hit 2', field: 'title', snippet: 'match two', highlights: [{ start: 0, end: 5 }] },
              { sessionId: 'S-shared-3', title: 'Bad field', field: 'bogus', snippet: 'norm' },
              { sessionId: 'S-arch-shared', title: 'Archived Hit', snippet: 'old match' },
              { sessionId: 'S-arch-secret', title: 'Archived Secret', snippet: 'never leaked' },
              { sessionId: 'S-secret', title: 'Secret', snippet: 'never leaked' },
            ],
            hasMore: true,
          }
        }
        return {}
      },
    })
    parts.store.share('S-seen')
    parts.store.share('S-shared-1')
    parts.store.share('S-shared-2')
    parts.store.share('S-shared-3')
    parts.store.share('S-arch-shared')
    const server = await startServer(parts.handler)
    try {
      const sDefault = await openStream(server, {
        namespace: 'session',
        method: 'searchStream',
        args: { request: { query: 'match', seen: ['S-seen'] } },
      })
      await sDefault.done
      assert.deepEqual(
        sDefault.lines.filter((l) => l.type === 'frame').map((l) => l.frame),
        [
          {
            type: 'matches',
            items: [
              { sessionId: 'S-shared-1', title: 'Hit 1', snippet: 'match one', field: 'response', highlights: [] },
              { sessionId: 'S-shared-2', title: 'Hit 2', field: 'title', snippet: 'match two', highlights: [{ start: 0, end: 5 }] },
              { sessionId: 'S-shared-3', title: 'Bad field', field: 'response', snippet: 'norm', highlights: [] },
            ],
          },
          { type: 'done', hasMore: true, available: true, complete: true },
        ],
        'default archived mode excludes archived sessions',
      )
      assert.deepEqual(parts.calls[0].args, { request: { query: 'match' } })

      const sInclude = await openStream(server, {
        namespace: 'session',
        method: 'searchStream',
        args: { request: { query: 'match', archived: 'include', seen: ['S-seen'] } },
      })
      await sInclude.done
      const includeIds = sInclude.lines
        .filter((l) => l.type === 'frame' && l.frame.type === 'matches')
        .flatMap((l) => l.frame.items.map((item) => item.sessionId))
      assert.deepEqual(includeIds, ['S-shared-1', 'S-shared-2', 'S-shared-3', 'S-arch-shared'])

      const sOnly = await openStream(server, {
        namespace: 'session',
        method: 'searchStream',
        args: { request: { query: 'match', archived: 'only' } },
      })
      await sOnly.done
      assert.deepEqual(
        sOnly.lines.filter((l) => l.type === 'frame').map((l) => l.frame),
        [
          {
            type: 'matches',
            items: [
              { sessionId: 'S-arch-shared', title: 'Archived Hit', snippet: 'old match', field: 'response', highlights: [] },
            ],
          },
          { type: 'done', hasMore: true, available: true, complete: true },
        ],
        'archived:only returns shared archived sessions and hides unshared/active ones',
      )
    } finally {
      await server.stop()
    }
  }

  {
    let wsFollowAborted = false
    let wsFollowReturned = false
    const parts = makeParts('alpha2-search-stream-to-unary-ws-fallback', {
      stream: async (call) => {
        if (call.namespace === 'workspace' && call.method === 'follow') {
          call.signal?.addEventListener('abort', () => { wsFollowAborted = true }, { once: true })
          return {
            [Symbol.asyncIterator]() {
              let sent = false
              return {
                async next() {
                  if (!sent) {
                    sent = true
                    return {
                      done: false,
                      value: {
                        type: 'baseline',
                        value: { items: [], archivedSessionIds: ['S-arch', 'S-arch-unshared'], pinnedSessionIds: [] },
                      },
                    }
                  }
                  return new Promise(() => {})
                },
                async return() {
                  wsFollowReturned = true
                  return { done: true, value: undefined }
                },
              }
            },
          }
        }
        throw Object.assign(new Error('missing'), { code: 'gateway/invocation-unavailable' })
      },
      invokeImpl: async (call) => {
        if (call.namespace === 'session' && call.method === 'search') {
          return {
            items: [
              { sessionId: 'S-active', title: 'Active', snippet: 'active hit' },
              { sessionId: 'S-arch', title: 'Archived', snippet: 'archived hit' },
              { sessionId: 'S-arch-unshared', title: 'Secret Archived', snippet: 'secret' },
            ],
            hasMore: false,
          }
        }
        return {}
      },
    })
    parts.store.share('S-active')
    parts.store.share('S-arch')
    const server = await startServer(parts.handler)
    try {
      const sOnly = await openStream(server, {
        namespace: 'session',
        method: 'searchStream',
        args: { request: { query: 'hit', archived: 'only' } },
      })
      await sOnly.done
      const onlyIds = sOnly.lines
        .filter((l) => l.type === 'frame' && l.frame.type === 'matches')
        .flatMap((l) => l.frame.items.map((item) => item.sessionId))
      assert.deepEqual(onlyIds, ['S-arch'])
      assert.equal(wsFollowAborted, true, 'workspace/follow snapshot stream aborts right after baseline')
      assert.equal(wsFollowReturned, true, 'workspace/follow iterator closes cleanly')

      const wsCallsBeforeInclude = parts.streamCalls.filter((c) => c.namespace === 'workspace' && c.method === 'follow').length
      const sInclude = await openStream(server, {
        namespace: 'session',
        method: 'searchStream',
        args: { request: { query: 'hit', archived: 'include' } },
      })
      await sInclude.done
      const includeIds = sInclude.lines
        .filter((l) => l.type === 'frame' && l.frame.type === 'matches')
        .flatMap((l) => l.frame.items.map((item) => item.sessionId))
      assert.deepEqual(includeIds, ['S-active', 'S-arch'])
      assert.equal(
        parts.streamCalls.filter((c) => c.namespace === 'workspace' && c.method === 'follow').length,
        wsCallsBeforeInclude,
        'archived:include skips workspace/follow archived lookup',
      )
    } finally {
      await server.stop()
    }
  }

  {
    const parts = makeParts('alpha2-unary-to-search-stream', {
      invokeImpl: async () => {
        throw Object.assign(new Error('missing'), { code: 'gateway/invocation-unavailable' })
      },
      stream: async function* (call) {
        if (call.namespace === 'session' && call.method === 'searchStream') {
          yield {
            type: 'matches',
            items: [
              { sessionId: 'S-shared', title: 'One', field: 'response', snippet: 'first', highlights: [] },
              { sessionId: 'S-secret', title: 'Hidden', field: 'response', snippet: 'nope', highlights: [] },
            ],
          }
          yield {
            type: 'matches',
            items: [{ sessionId: 'S-shared-2', title: 'Two', field: 'title', snippet: 'second', highlights: [{ start: 0, end: 3 }] }],
          }
          yield { type: 'done', hasMore: true, available: true, complete: true }
        }
      },
    })
    parts.store.share('S-shared')
    parts.store.share('S-shared-2')
    const server = await startServer(parts.handler)
    try {
      const res = await server.fetch(
        '/_dsh/zen-remote/relay/v1/invoke',
        post('/i', { namespace: 'session', method: 'search', args: { request: { query: 'hello' } } }, AUTH),
      )
      assert.equal(res.status, 200)
      assert.deepEqual(await res.json(), {
        ok: true,
        value: {
          items: [
            { sessionId: 'S-shared', title: 'One', field: 'response', snippet: 'first', highlights: [] },
            { sessionId: 'S-shared-2', title: 'Two', field: 'title', snippet: 'second', highlights: [{ start: 0, end: 3 }] },
          ],
          hasMore: true,
        },
      })
      assert.equal(parts.streamCalls.length, 1)
      assert.deepEqual(parts.streamCalls[0].args, { request: { query: 'hello', archived: 'include' } })
    } finally {
      await server.stop()
    }
  }
})

test('0.4.0-alpha.2 relay-server: gzip-negotiated session/searchStream rechecks accessibility on both compression success and failure', async (t) => {
  const mkMatches = (ids) => ({
    type: 'matches',
    items: ids.map((sessionId, idx) => ({
      sessionId,
      field: 'response',
      snippet: `match-${idx}-${'x'.repeat(240)}`,
      highlights: [{ start: 0, end: 5 }],
    })),
  })
  const keptIds = ['S-keep-1', 'S-keep-2', 'S-keep-3', 'S-keep-4', 'S-keep-5', 'S-keep-6']
  const revokeId = 'S-revoke-mid-gzip'
  const onlyId = 'S-only-mid-gzip'

  let phase = 0
  let pushFrame
  let finishStream
  let parts

  parts = makeParts('alpha2-search-stream-gzip-recheck', {
    compressFrame: async (input) => {
      phase += 1
      if (phase === 1) {
        return zlib.gzipSync(input, { level: 1 })
      }
      if (phase === 2) {
        parts.store.unshare(revokeId)
        return zlib.gzipSync(input, { level: 1 })
      }
      if (phase === 3) {
        parts.store.unshare(revokeId)
        throw new Error('simulated zlib failure')
      }
      if (phase === 4) {
        parts.store.unshare(onlyId)
        return zlib.gzipSync(input, { level: 1 })
      }
      parts.store.unshare(onlyId)
      throw new Error('simulated zlib failure on full revoke')
    },
    stream: async () => ({
      [Symbol.asyncIterator]() {
        const queue = []
        let waiter = null
        let done = false
        pushFrame = (item) => {
          if (waiter) {
            const w = waiter
            waiter = null
            w({ value: item, done: false })
          } else {
            queue.push(item)
          }
        }
        finishStream = () => {
          done = true
          if (waiter) {
            const w = waiter
            waiter = null
            w({ value: undefined, done: true })
          }
        }
        return {
          next() {
            if (queue.length > 0) return Promise.resolve({ value: queue.shift(), done: false })
            if (done) return Promise.resolve({ value: undefined, done: true })
            return new Promise((resolve) => { waiter = resolve })
          },
          return() {
            done = true
            return Promise.resolve({ value: undefined, done: true })
          },
        }
      },
    }),
  })

  for (const id of [...keptIds, revokeId, onlyId]) assert.equal(parts.store.share(id), true)

  const server = await startServer(parts.handler)
  t.after(() => server.stop())

  const resPromise = server.fetch(
    '/_dsh/zen-remote/relay/v1/stream',
    post(
      '/s',
      { namespace: 'session', method: 'searchStream', args: { request: { query: 'match' } } },
      { ...AUTH, 'content-type': 'application/json', 'x-zr-accept-encoding': 'gzip' },
    ),
  )

  await waitFor(() => Boolean(pushFrame), { timeoutMs: 2000, intervalMs: 5, label: 'searchStream pushFrame registered' })

  const rawLines = []
  const decodedLines = []
  pushFrame(mkMatches([revokeId, ...keptIds]))
  const res = await resPromise
  assert.equal(res.status, 200)
  const reader = res.body.getReader()
  const decoder = new TextDecoder()
  let buf = ''
  const readUntil = async (predicate) => {
    while (!predicate()) {
      const { done, value } = await reader.read()
      if (done) break
      buf += decoder.decode(value, { stream: true })
      const split = buf.split('\n')
      buf = split.pop() ?? ''
      for (const raw of split) {
        if (!raw) continue
        const obj = JSON.parse(raw)
        rawLines.push(obj)
        decodedLines.push(
          obj.type === 'gz' ? JSON.parse(zlib.gunzipSync(Buffer.from(obj.b64, 'base64')).toString('utf8')) : obj,
        )
      }
    }
  }

  await readUntil(() => decodedLines.some((l) => l.type === 'frame'))
  assert.equal(rawLines[0].type, 'gz', 'unrevoked large matches frame stays gzip-compressed')
  assert.equal(decodedLines[0].frame.items.length, 7)

  pushFrame(mkMatches([revokeId, ...keptIds]))
  await readUntil(() => decodedLines.filter((l) => l.type === 'frame').length >= 2)
  const frame2 = decodedLines.filter((l) => l.type === 'frame')[1].frame
  assert.deepEqual(frame2.items.map((i) => i.sessionId), keptIds, 'compression success drops newly unshared item')

  parts.store.share(revokeId)
  pushFrame(mkMatches([revokeId, ...keptIds]))
  await readUntil(() => decodedLines.filter((l) => l.type === 'frame').length >= 3)
  const frame3 = decodedLines.filter((l) => l.type === 'frame')[2].frame
  assert.deepEqual(frame3.items.map((i) => i.sessionId), keptIds, 'compression failure drops newly unshared item')

  pushFrame(mkMatches([onlyId, onlyId, onlyId, onlyId, onlyId, onlyId, onlyId]))
  await waitFor(() => phase >= 4, { timeoutMs: 2000, intervalMs: 5, label: 'phase 4 reached' })
  await new Promise((r) => setTimeout(r, 20))

  parts.store.share(onlyId)
  pushFrame(mkMatches([onlyId, onlyId, onlyId, onlyId, onlyId, onlyId, onlyId]))
  await waitFor(() => phase >= 5, { timeoutMs: 2000, intervalMs: 5, label: 'phase 5 reached' })
  pushFrame({ type: 'done', hasMore: false, available: true, complete: true })
  finishStream()
  await readUntil(() => decodedLines.some((l) => l.type === 'end'))

  const emittedFrames = decodedLines.filter((l) => l.type === 'frame').map((l) => l.frame)
  assert.equal(emittedFrames.filter((f) => f.type === 'matches').length, 3, 'fully revoked frames are dropped completely on both gzip success and failure')
  assert.equal(emittedFrames.some((f) => f.type === 'matches' && f.items.some((i) => i.sessionId === onlyId)), false)
  assert.deepEqual(emittedFrames[emittedFrames.length - 1], { type: 'done', hasMore: false, available: true, complete: true })
})

test('0.4.0-alpha.2 relay-server: workspaceFiles/* method-aware cross-version bridge, relative path resolution, caching & fail-closed guards', async () => {
  const isAbs = (p) => typeof p === 'string' && (p.startsWith('/') || p.startsWith('\\\\') || /^[A-Za-z]:[/\\]/u.test(p))
  const validateAlpha2 = (call) => {
    if (call.namespace !== 'workspaceFiles') return
    if (!call.args || typeof call.args.location !== 'object' || call.args.location === null || typeof call.args.location.path !== 'string') {
      throw Object.assign(new Error('expected location'), { code: 'gateway/arguments-invalid' })
    }
    const baseFile = call.method === 'readBytes' ? call.args.options?.baseFile : undefined
    if (baseFile !== undefined) {
      if (!isAbs(baseFile)) {
        throw Object.assign(new Error('options.baseFile must be absolute'), { code: 'gateway/arguments-invalid' })
      }
      if (isAbs(call.args.location.path)) {
        throw Object.assign(new Error('location.path must remain relative with options.baseFile'), { code: 'gateway/arguments-invalid' })
      }
    } else if (!isAbs(call.args.location.path)) {
      throw Object.assign(new Error('location.path must be absolute'), { code: 'gateway/arguments-invalid' })
    }
  }

  {
    const parts = makeParts('alpha2-wf-legacy-to-new', {
      resolveWorkspaceLocalRoot: async (sessionId) => (sessionId === 'S-a' ? '/repo' : undefined),
      invokeImpl: async (call) => {
        validateAlpha2(call)
        return { ok: true, echoed: call.args }
      },
      stream: async (call) => {
        validateAlpha2(call)
        return (async function* () {
          yield { type: 'changed', echoed: call.args }
        })()
      },
    })
    parts.store.share('S-a')
    parts.store.share('S-exec-only')
    const server = await startServer(parts.handler)
    try {
      const readRes = await server.fetch(
        '/_dsh/zen-remote/relay/v1/invoke',
        post('/i', { namespace: 'workspaceFiles', method: 'read', args: { workspaceFileScopeId: 'S-a', path: 'src/a.ts', range: { offset: 1, limit: 50 } } }, AUTH),
      )
      assert.deepEqual(await readRes.json(), {
        ok: true,
        value: { ok: true, echoed: { workspaceFileScopeId: 'S-a', range: { offset: 1, limit: 50 }, location: { path: '/repo/src/a.ts' } } },
      })
      assert.equal(parts.calls.length, 2, 'first mismatch learns location style on gateway')

      const listRes = await server.fetch(
        '/_dsh/zen-remote/relay/v1/invoke',
        post('/i', { namespace: 'workspaceFiles', method: 'list', args: { workspaceFileScopeId: 'S-a', path: '.' } }, AUTH),
      )
      assert.deepEqual(await listRes.json(), {
        ok: true,
        value: { ok: true, echoed: { workspaceFileScopeId: 'S-a', location: { path: '/repo' } } },
      })
      assert.equal(parts.calls.length, 3, 'cached gateway style translates upfront with zero retries')

      const searchRes = await server.fetch(
        '/_dsh/zen-remote/relay/v1/invoke',
        post('/i', { namespace: 'workspaceFiles', method: 'search', args: { workspaceFileScopeId: 'S-a', request: { query: 'needle' } } }, AUTH),
      )
      assert.deepEqual(await searchRes.json(), {
        ok: true,
        value: { ok: true, echoed: { workspaceFileScopeId: 'S-a', request: { query: 'needle' }, location: { path: '/repo' } } },
      })
      assert.equal(parts.calls.length, 4, 'workspaceFiles/search 0.3 -> 0.4 injects location root upfront')

      const baseFileRelRes = await server.fetch(
        '/_dsh/zen-remote/relay/v1/invoke',
        post('/i', {
          namespace: 'workspaceFiles',
          method: 'readBytes',
          args: { workspaceFileScopeId: 'S-a', path: '../img.png', options: { baseFile: 'notes/guide.md' } },
        }, AUTH),
      )
      assert.deepEqual(await baseFileRelRes.json(), {
        ok: true,
        value: {
          ok: true,
          echoed: {
            workspaceFileScopeId: 'S-a',
            location: { path: '../img.png' },
            options: { baseFile: '/repo/notes/guide.md' },
          },
        },
      })
      assert.equal(parts.calls.length, 5, 'readBytes with relative baseFile resolves baseFile and keeps location.path relative')

      const baseFileAbsRes = await server.fetch(
        '/_dsh/zen-remote/relay/v1/invoke',
        post('/i', {
          namespace: 'workspaceFiles',
          method: 'readBytes',
          args: { workspaceFileScopeId: 'S-a', path: './icon.png', options: { baseFile: '/repo/notes/guide.md' } },
        }, AUTH),
      )
      assert.deepEqual(await baseFileAbsRes.json(), {
        ok: true,
        value: {
          ok: true,
          echoed: {
            workspaceFileScopeId: 'S-a',
            location: { path: './icon.png' },
            options: { baseFile: '/repo/notes/guide.md' },
          },
        },
      })
      assert.equal(parts.calls.length, 6)

      const s = await openStream(server, {
        namespace: 'workspaceFiles',
        method: 'changes',
        args: { workspaceFileScopeId: 'S-a', path: 'src' },
      })
      await s.done
      const frames = s.lines.filter((l) => l.type === 'frame').map((l) => l.frame)
      assert.deepEqual(frames, [{ type: 'changed', echoed: { workspaceFileScopeId: 'S-a', location: { path: '/repo/src' } } }])
      assert.equal(parts.streamCalls.length, 1, 'cached gateway style translates stream upfront with zero retries')

      const unresolvableRes = await server.fetch(
        '/_dsh/zen-remote/relay/v1/invoke',
        post('/i', { namespace: 'workspaceFiles', method: 'read', args: { workspaceFileScopeId: 'S-exec-only', path: 'src/a.ts' } }, AUTH),
      )
      const unresolvableBody = await unresolvableRes.json()
      assert.equal(unresolvableBody.ok, false)
      assert.equal(unresolvableBody.error.code, 'gateway/arguments-invalid')
      assert.equal(parts.calls.length, 7, 'exec-host-only relative path fails closed without sending relative location')
      assert.equal('location' in parts.calls[6].args, false)
    } finally {
      await server.stop()
    }
  }

  {
    const parts = makeParts('alpha2-wf-no-root-resolver', {
      invokeImpl: async (call) => {
        validateAlpha2(call)
        return { ok: true, echoed: call.args }
      },
    })
    parts.store.share('S-a')
    const server = await startServer(parts.handler)
    try {
      const failRel = await server.fetch(
        '/_dsh/zen-remote/relay/v1/invoke',
        post('/i', { namespace: 'workspaceFiles', method: 'read', args: { workspaceFileScopeId: 'S-a', path: 'src/a.ts' } }, AUTH),
      )
      const failBody = await failRel.json()
      assert.equal(failBody.ok, false)
      assert.equal(failBody.error.code, 'gateway/arguments-invalid')
      assert.equal(parts.calls.length, 1, 'unresolvable relative path without root resolver fails closed in 1 call')

      const okAbs = await server.fetch(
        '/_dsh/zen-remote/relay/v1/invoke',
        post('/i', { namespace: 'workspaceFiles', method: 'read', args: { workspaceFileScopeId: 'S-a', path: '/repo/src/a.ts' } }, AUTH),
      )
      assert.deepEqual(await okAbs.json(), {
        ok: true,
        value: { ok: true, echoed: { workspaceFileScopeId: 'S-a', location: { path: '/repo/src/a.ts' } } },
      })
    } finally {
      await server.stop()
    }
  }

  {
    const parts = makeParts('alpha2-wf-new-to-legacy', {
      resolveWorkspaceLocalRoot: async () => '/repo',
      invokeImpl: async (call) => {
        if (call.namespace === 'workspaceFiles' && 'location' in call.args) {
          throw Object.assign(new Error('unexpected location'), { code: 'gateway/arguments-invalid' })
        }
        return { ok: true, echoed: call.args }
      },
      stream: async (call) => {
        if (call.namespace === 'workspaceFiles' && call.method === 'changes' && 'location' in call.args) {
          throw Object.assign(new Error('unexpected location'), { code: 'gateway/arguments-invalid' })
        }
        return (async function* () {
          yield { type: 'changed', echoed: call.args }
        })()
      },
    })
    parts.store.share('S-a')
    const server = await startServer(parts.handler)
    try {
      const okRes = await server.fetch(
        '/_dsh/zen-remote/relay/v1/invoke',
        post('/i', { namespace: 'workspaceFiles', method: 'stat', args: { workspaceFileScopeId: 'S-a', location: { path: '/repo/README.md' } } }, AUTH),
      )
      assert.deepEqual(await okRes.json(), {
        ok: true,
        value: { ok: true, echoed: { workspaceFileScopeId: 'S-a', path: '/repo/README.md' } },
      })
      assert.equal(parts.calls.length, 2, 'first mismatch learns path style on 0.3 gateway')

      const searchRootRes = await server.fetch(
        '/_dsh/zen-remote/relay/v1/invoke',
        post('/i', {
          namespace: 'workspaceFiles',
          method: 'search',
          args: { workspaceFileScopeId: 'S-a', location: { path: '/repo/' }, request: { query: 'hello' } },
        }, AUTH),
      )
      assert.deepEqual(await searchRootRes.json(), {
        ok: true,
        value: { ok: true, echoed: { workspaceFileScopeId: 'S-a', request: { query: 'hello' } } },
      })
      assert.equal(parts.calls.length, 3, 'workspaceFiles/search root downgrade translates upfront with 0 retries')

      const searchSubRes = await server.fetch(
        '/_dsh/zen-remote/relay/v1/invoke',
        post('/i', {
          namespace: 'workspaceFiles',
          method: 'search',
          args: { workspaceFileScopeId: 'S-a', location: { path: '/repo/sub' }, request: { query: 'hello' } },
        }, AUTH),
      )
      const searchSubBody = await searchSubRes.json()
      assert.equal(searchSubBody.ok, false)
      assert.equal(searchSubBody.error.code, 'gateway/arguments-invalid')
      assert.equal(parts.calls.length, 4, 'subdirectory workspaceFiles/search fails closed instead of broadening search')

      const searchHostRes = await server.fetch(
        '/_dsh/zen-remote/relay/v1/invoke',
        post('/i', {
          namespace: 'workspaceFiles',
          method: 'search',
          args: { workspaceFileScopeId: 'S-a', location: { path: '/repo', hostId: 'ssh-prod' }, request: { query: 'hello' } },
        }, AUTH),
      )
      const searchHostBody = await searchHostRes.json()
      assert.equal(searchHostBody.ok, false)
      assert.equal(searchHostBody.error.code, 'gateway/arguments-invalid')
      assert.equal(parts.calls.length, 5, 'workspaceFiles/search with explicit hostId fails closed')

      const sOk = await openStream(server, {
        namespace: 'workspaceFiles',
        method: 'changes',
        args: { workspaceFileScopeId: 'S-a', location: { path: '/repo' } },
      })
      await sOk.done
      assert.deepEqual(
        sOk.lines.filter((l) => l.type === 'frame').map((l) => l.frame),
        [{ type: 'changed', echoed: { workspaceFileScopeId: 'S-a', path: '/repo' } }],
      )
      assert.equal(parts.streamCalls.length, 1, 'cached path style translates stream upfront with zero retries')

      for (const hostId of ['ssh-prod', '']) {
        const beforeInvoke = parts.calls.length
        const failInvoke = await server.fetch(
          '/_dsh/zen-remote/relay/v1/invoke',
          post('/i', { namespace: 'workspaceFiles', method: 'read', args: { workspaceFileScopeId: 'S-a', location: { path: '/etc/hostname', hostId } } }, AUTH),
        )
        const failBody = await failInvoke.json()
        assert.equal(failBody.ok, false)
        assert.equal(failBody.error.code, 'gateway/arguments-invalid')
        assert.equal(parts.calls.length, beforeInvoke + 1, `invoke with hostId=${JSON.stringify(hostId)} must not retry stripped`)

        const beforeStream = parts.streamCalls.length
        const sFail = await openStream(server, {
          namespace: 'workspaceFiles',
          method: 'changes',
          args: { workspaceFileScopeId: 'S-a', location: { path: '/etc', hostId } },
        })
        await sFail.done
        assert.equal(sFail.lines.some((l) => l.type === 'error' && l.error.code === 'gateway/arguments-invalid'), true)
        assert.equal(parts.streamCalls.length, beforeStream + 1, `stream with hostId=${JSON.stringify(hostId)} must not retry stripped`)
      }

      parts.gateway.invoke = async (call) => {
        parts.calls.push(call)
        throw Object.assign(new Error('not found'), { code: 'workspace-file/not-found' })
      }
      const beforeNotFound = parts.calls.length
      const notFoundRes = await server.fetch(
        '/_dsh/zen-remote/relay/v1/invoke',
        post('/i', { namespace: 'workspaceFiles', method: 'stat', args: { workspaceFileScopeId: 'S-a', location: { path: '/repo/missing.txt' } } }, AUTH),
      )
      assert.deepEqual(await notFoundRes.json(), {
        ok: false,
        error: { code: 'workspace-file/not-found', message: 'not found' },
      })
      assert.equal(parts.calls.length, beforeNotFound + 1)
    } finally {
      await server.stop()
    }
  }

  {
    const { alternateWorkspaceFilesArgs } = require('../lib/relay-server.js')
    assert.deepEqual(
      alternateWorkspaceFilesArgs('read', { workspaceFileScopeId: 'S-w', path: 'src/a.ts' }, 'C:\\Repo'),
      { workspaceFileScopeId: 'S-w', location: { path: 'C:\\Repo\\src\\a.ts' } },
    )
    assert.deepEqual(
      alternateWorkspaceFilesArgs(
        'search',
        { workspaceFileScopeId: 'S-w', location: { path: 'c:/repo/' }, request: { query: 'q' } },
        'C:\\Repo',
      ),
      { workspaceFileScopeId: 'S-w', request: { query: 'q' } },
    )
    assert.equal(
      alternateWorkspaceFilesArgs(
        'search',
        { workspaceFileScopeId: 'S-w', location: { path: 'C:\\Repo\\sub' }, request: { query: 'q' } },
        'C:\\Repo',
      ),
      undefined,
    )

    assert.deepEqual(
      alternateWorkspaceFilesArgs('read', { workspaceFileScopeId: 'S-h', path: '~/note.txt' }, undefined, '/home/demo'),
      { workspaceFileScopeId: 'S-h', location: { path: '/home/demo/note.txt' } },
    )
    assert.deepEqual(
      alternateWorkspaceFilesArgs('stat', { workspaceFileScopeId: 'S-h', path: '~' }, undefined, '/home/demo'),
      { workspaceFileScopeId: 'S-h', location: { path: '/home/demo' } },
    )
    assert.deepEqual(
      alternateWorkspaceFilesArgs('read', { workspaceFileScopeId: 'S-h', path: '~/note.txt' }, undefined, '/home/demo/'),
      { workspaceFileScopeId: 'S-h', location: { path: '/home/demo/note.txt' } },
    )
    assert.deepEqual(
      alternateWorkspaceFilesArgs('read', { workspaceFileScopeId: 'S-h', path: '~/note.txt' }, undefined, '/'),
      { workspaceFileScopeId: 'S-h', location: { path: '/note.txt' } },
    )
    assert.deepEqual(
      alternateWorkspaceFilesArgs(
        'readBytes',
        { workspaceFileScopeId: 'S-h', path: 'img.png', options: { baseFile: '~/docs/guide.md' } },
        undefined,
        '/home/demo',
      ),
      {
        workspaceFileScopeId: 'S-h',
        location: { path: 'img.png' },
        options: { baseFile: '/home/demo/docs/guide.md' },
      },
    )
    assert.deepEqual(
      alternateWorkspaceFilesArgs('read', { workspaceFileScopeId: 'S-h', path: './~/note.txt' }, '/repo', '/home/demo'),
      { workspaceFileScopeId: 'S-h', location: { path: '/repo/~/note.txt' } },
    )
    assert.deepEqual(
      alternateWorkspaceFilesArgs('read', { workspaceFileScopeId: 'S-h', path: '~other/note.txt' }, '/repo', '/home/demo'),
      { workspaceFileScopeId: 'S-h', location: { path: '/repo/~other/note.txt' } },
    )
    assert.deepEqual(
      alternateWorkspaceFilesArgs('read', { workspaceFileScopeId: 'S-h', path: '~\\note.txt' }, '/repo', '/home/demo'),
      { workspaceFileScopeId: 'S-h', location: { path: '/repo/~\\note.txt' } },
    )
    assert.deepEqual(
      alternateWorkspaceFilesArgs('read', { workspaceFileScopeId: 'S-h', path: '~\\note.txt' }, undefined, 'C:\\Users\\demo'),
      { workspaceFileScopeId: 'S-h', location: { path: 'C:\\Users\\demo\\note.txt' } },
    )
    assert.deepEqual(
      alternateWorkspaceFilesArgs('read', { workspaceFileScopeId: 'S-h', path: '~/note.txt' }, undefined, 'C:\\Users\\demo'),
      { workspaceFileScopeId: 'S-h', location: { path: 'C:\\Users\\demo/note.txt' } },
    )
    assert.deepEqual(
      alternateWorkspaceFilesArgs('stat', { workspaceFileScopeId: 'S-h', path: '~' }, undefined, 'C:\\Users\\demo'),
      { workspaceFileScopeId: 'S-h', location: { path: 'C:\\Users\\demo' } },
    )
    assert.deepEqual(
      alternateWorkspaceFilesArgs('read', { workspaceFileScopeId: 'S-h', path: '~/note.txt' }, '/repo', ''),
      { workspaceFileScopeId: 'S-h', location: { path: '/repo/~/note.txt' } },
    )
  }

  {
    const home = os.homedir()
    const homeBase = home.replace(/[/\\]+$/u, '')
    let rootResolveCalls = 0
    const parts = makeParts('alpha2-wf-home-prefix', {
      resolveWorkspaceLocalRoot: (sessionId) => {
        rootResolveCalls += 1
        return sessionId === 'S-a' ? '/repo' : undefined
      },
      invokeImpl: async (call) => {
        validateAlpha2(call)
        return { ok: true, echoed: call.args }
      },
      stream: async (call) => {
        validateAlpha2(call)
        return (async function* () {
          yield { type: 'changed', echoed: call.args }
        })()
      },
    })
    parts.store.share('S-a')
    const server = await startServer(parts.handler)
    try {
      const tildeFile = await server.fetch(
        '/_dsh/zen-remote/relay/v1/invoke',
        post('/i', { namespace: 'workspaceFiles', method: 'read', args: { workspaceFileScopeId: 'S-a', path: '~/note.txt' } }, AUTH),
      )
      assert.deepEqual(await tildeFile.json(), {
        ok: true,
        value: { ok: true, echoed: { workspaceFileScopeId: 'S-a', location: { path: `${homeBase}/note.txt` } } },
      })

      const tildeRoot = await server.fetch(
        '/_dsh/zen-remote/relay/v1/invoke',
        post('/i', { namespace: 'workspaceFiles', method: 'stat', args: { workspaceFileScopeId: 'S-a', path: '~' } }, AUTH),
      )
      assert.deepEqual(await tildeRoot.json(), {
        ok: true,
        value: { ok: true, echoed: { workspaceFileScopeId: 'S-a', location: { path: home } } },
      })

      const tildeBaseFile = await server.fetch(
        '/_dsh/zen-remote/relay/v1/invoke',
        post('/i', {
          namespace: 'workspaceFiles',
          method: 'readBytes',
          args: { workspaceFileScopeId: 'S-a', path: 'img.png', options: { baseFile: '~/docs/guide.md' } },
        }, AUTH),
      )
      assert.deepEqual(await tildeBaseFile.json(), {
        ok: true,
        value: {
          ok: true,
          echoed: {
            workspaceFileScopeId: 'S-a',
            location: { path: 'img.png' },
            options: { baseFile: `${homeBase}/docs/guide.md` },
          },
        },
      })

      const tildeStream = await openStream(server, {
        namespace: 'workspaceFiles',
        method: 'changes',
        args: { workspaceFileScopeId: 'S-a', path: '~/notes' },
      })
      await tildeStream.done
      assert.deepEqual(
        tildeStream.lines.filter((l) => l.type === 'frame').map((l) => l.frame),
        [{ type: 'changed', echoed: { workspaceFileScopeId: 'S-a', location: { path: `${homeBase}/notes` } } }],
      )
      assert.equal(rootResolveCalls, 0, 'home-prefixed paths do not trigger resolveWorkspaceLocalRoot')

      const dotTilde = await server.fetch(
        '/_dsh/zen-remote/relay/v1/invoke',
        post('/i', { namespace: 'workspaceFiles', method: 'read', args: { workspaceFileScopeId: 'S-a', path: './~/note.txt' } }, AUTH),
      )
      assert.deepEqual(await dotTilde.json(), {
        ok: true,
        value: { ok: true, echoed: { workspaceFileScopeId: 'S-a', location: { path: '/repo/~/note.txt' } } },
      })

      const otherUser = await server.fetch(
        '/_dsh/zen-remote/relay/v1/invoke',
        post('/i', { namespace: 'workspaceFiles', method: 'read', args: { workspaceFileScopeId: 'S-a', path: '~other/note.txt' } }, AUTH),
      )
      assert.deepEqual(await otherUser.json(), {
        ok: true,
        value: { ok: true, echoed: { workspaceFileScopeId: 'S-a', location: { path: '/repo/~other/note.txt' } } },
      })
      assert.equal(rootResolveCalls, 2)
    } finally {
      await server.stop()
    }
  }
})

test('relay invoke-route: preserves validated remainingSessionIds on workspace/deleteSession errors and drops malformed or unrelated arrays', async () => {
  let nextError
  const parts = makeParts('delete-session-error-details', {
    invokeImpl: async () => {
      throw nextError
    },
  })
  parts.store.share('S-main')
  const server = await startServer(parts.handler)
  try {
    nextError = Object.assign(new Error('partial failure'), {
      code: 'workspace/session-delete-failed',
      details: { sessionId: 'S-main', remainingSessionIds: ['S-child', 'S-sidechat'] },
    })
    const okDetails = await server.fetch(
      '/_dsh/zen-remote/relay/v1/invoke',
      post('/i', { namespace: 'workspace', method: 'deleteSession', args: { request: { sessionId: 'S-main' } } }, AUTH),
    )
    assert.deepEqual(await okDetails.json(), {
      ok: false,
      error: {
        code: 'workspace/session-delete-failed',
        message: 'partial failure',
        details: { sessionId: 'S-main', remainingSessionIds: ['S-child', 'S-sidechat'] },
      },
    })

    // Non-string / empty entries in remainingSessionIds are rejected rather than forwarded.
    nextError = Object.assign(new Error('malformed remaining'), {
      code: 'workspace/session-delete-failed',
      details: { sessionId: 'S-main', remainingSessionIds: ['S-child', ''] },
    })
    const badDetails = await server.fetch(
      '/_dsh/zen-remote/relay/v1/invoke',
      post('/i', { namespace: 'workspace', method: 'deleteSession', args: { request: { sessionId: 'S-main' } } }, AUTH),
    )
    assert.deepEqual(await badDetails.json(), {
      ok: false,
      error: {
        code: 'workspace/session-delete-failed',
        message: 'malformed remaining',
        details: { sessionId: 'S-main' },
      },
    })

    // Unrelated endpoints still drop array details.
    nextError = Object.assign(new Error('unrelated'), {
      code: 'workspace/session-delete-failed',
      details: { sessionId: 'S-main', remainingSessionIds: ['S-child'] },
    })
    const unrelated = await server.fetch(
      '/_dsh/zen-remote/relay/v1/invoke',
      post('/i', { namespace: 'workspace', method: 'archiveSession', args: { request: { sessionId: 'S-main' } } }, AUTH),
    )
    assert.deepEqual(await unrelated.json(), {
      ok: false,
      error: {
        code: 'workspace/session-delete-failed',
        message: 'unrelated',
        details: { sessionId: 'S-main' },
      },
    })
  } finally {
    await server.stop()
  }
})
