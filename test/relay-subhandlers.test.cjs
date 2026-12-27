'use strict'
const { test } = require('node:test')
const assert = require('node:assert/strict')
const { EventEmitter } = require('node:events')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { PassThrough } = require('node:stream')
const { createShareStore } = require('../lib/share-store.js')
const { createDeferredRewindTracker } = require('../lib/share-ops.js')
const { RelayRuntimeState, RelayUplinkQueue } = require('../lib/relay/runtime-state.js')
const { readBodyOrRespond, responseCompressedJson, responseJson } = require('../lib/relay/http-helpers.js')
const { createInvokeRouteHandler } = require('../lib/relay/invoke-route.js')
const { createControlRoutesHandler } = require('../lib/relay/control-routes.js')
const { createPluginRoutesHandler } = require('../lib/relay/plugin-routes.js')
const { createStreamRouteHandler } = require('../lib/relay/stream-route.js')
const { createRelayHandler } = require('../lib/relay-server.js')

const PREFIX = '/_dsh/zen-remote/relay'

function makeTempStore(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zr-subhandlers-'))
  t.after(() => {
    try { fs.rmSync(dir, { recursive: true, force: true }) } catch {}
  })
  return createShareStore({ file: path.join(dir, 'state.json'), idleHours: 48 })
}

function makeFakeReq(method, url, body, headers = {}) {
  const stream = new PassThrough()
  stream.method = method
  stream.url = url
  stream.headers = headers
  queueMicrotask(() => {
    if (body !== undefined) {
      stream.write(typeof body === 'string' ? Buffer.from(body, 'utf8') : body)
    }
    stream.end()
  })
  return stream
}

function makeFakeRes() {
  const headers = new Map()
  const chunks = []
  return Object.assign(new EventEmitter(), {
    statusCode: 200,
    headersSent: false,
    writableEnded: false,
    destroyed: false,
    setHeader(name, value) { headers.set(name.toLowerCase(), value) },
    getHeader(name) { return headers.get(name.toLowerCase()) },
    flushHeaders() { this.headersSent = true },
    writeHead(code, extra) {
      this.statusCode = code
      if (extra) {
        for (const [k, v] of Object.entries(extra)) headers.set(k.toLowerCase(), v)
      }
      this.headersSent = true
      return this
    },
    write(chunk) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)))
      return true
    },
    end(chunk) {
      if (chunk !== undefined) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)))
      this.writableEnded = true
      this.emit('finish')
    },
    destroy() {
      this.destroyed = true
      this.emit('close')
    },
    text() { return Buffer.concat(chunks).toString('utf8') },
    json() { return JSON.parse(this.text()) },
    ndjson() {
      return this.text()
        .split('\n')
        .filter((line) => line.length > 0)
        .map((line) => JSON.parse(line))
    },
  })
}

test('RelayRuntimeState: viewerCount, acquireInvokeSlot, job cache eviction, and closeAll ordering & idempotency', (t) => {
  const store = makeTempStore(t)
  store.share('sess-1')
  const state = new RelayRuntimeState(store)

  // viewerCount
  assert.equal(state.viewerCount('sess-1'), 0)
  state.viewers.set('sess-1', 2)
  assert.equal(state.viewerCount('sess-1'), 2)

  // acquireInvokeSlot enforces 32 per device and release is idempotent
  const releases = []
  for (let i = 0; i < 32; i++) {
    const release = state.acquireInvokeSlot('dev-1')
    assert.equal(typeof release, 'function')
    releases.push(release)
  }
  assert.equal(state.acquireInvokeSlot('dev-1'), null, '33rd slot must be refused')
  releases[0]()
  releases[0]() // idempotent second release must not double-decrement
  assert.equal(state.invokesByDevice.get('dev-1'), 31)
  for (const r of releases.slice(1)) r()
  assert.equal(state.invokesByDevice.has('dev-1'), false)

  // rememberJobs caches and unshare evicts
  state.rememberJobs('sess-1', { type: 'rows', jobs: [{ id: 'j1', owner: 'sess-1' }] })
  assert.equal(state.recentJobs.get('sess-1')?.get('j1'), 'sess-1')
  store.unshare('sess-1', 'manual')
  assert.equal(state.recentJobs.has('sess-1'), false)

  // closeAll cleanup order: tableUnsubscribers -> liveEventSubscriptions -> liveUplinkStreams -> serverClosedReason -> openStreamKills
  const order = []
  state.tableUnsubscribers.add(() => order.push('unsub'))
  const eventSub = { device: 'dev-1', token: 'tok', clientId: 'cid-1', events: new Map([['e1', 'sess-1']]) }
  state.liveEventSubscriptions.add(eventSub)
  const queue = new RelayUplinkQueue(1024, () => {})
  const origClose = queue.close.bind(queue)
  queue.close = () => {
    order.push('uplink-close')
    origClose()
  }
  state.liveUplinkStreams.set('u1', {
    streamId: 'u1',
    device: 'dev-1',
    sessionIds: ['sess-1'],
    nextSeq: 1,
    queue,
    abort: () => {},
  })
  state.openStreamKills.add(() => {
    assert.equal(state.getServerClosedReason(), 'plugin-reload')
    assert.equal(state.liveEventSubscriptions.size, 0)
    assert.equal(state.liveUplinkStreams.size, 0)
    assert.equal(eventSub.clientId, undefined)
    assert.equal(eventSub.events.size, 0)
    order.push('kill-stream')
  })

  state.closeAll('plugin-reload')
  assert.deepEqual(order, ['unsub', 'uplink-close', 'kill-stream'])
  assert.equal(state.tableUnsubscribers.size, 0)
  assert.equal(state.openStreamKills.size, 0)

  // Idempotent second call
  state.closeAll('second')
  assert.deepEqual(order, ['unsub', 'uplink-close', 'kill-stream'])
  assert.equal(state.getServerClosedReason(), 'second')
})

test('createInvokeRouteHandler: standalone unit tests for validation, zero-share gate, fallback, job/kill, and 429', async (t) => {
  const store = makeTempStore(t)
  const calls = []
  let invokeImpl = async (call) => ({ echo: call.method })
  let ownsJobResult = false
  let allowSlot = true

  const handler = createInvokeRouteHandler({
    prefix: PREFIX,
    store,
    gateway: {
      invoke: async (call) => {
        calls.push(call)
        return invokeImpl(call)
      },
      stream: async () => (async function* () {})(),
    },
    isAccessible: (id) => store.isAccessible(id, () => undefined),
    deferredRewinds: createDeferredRewindTracker(),
    maxInvokeBodyBytes: 1024 * 1024,
    ownsJob: async () => ownsJobResult,
    workspaceExists: async () => true,
    resolveAltWorkspaceFilesArgs: async () => undefined,
    acquireInvokeSlot: () => (allowSlot ? () => {} : null),
    readBody: readBodyOrRespond,
    sendJson: responseJson,
    sendCompressedJson: responseCompressedJson,
  })

  // Non-matching path returns false synchronously
  assert.equal(handler(makeFakeReq('GET', `${PREFIX}/ping`), makeFakeRes(), `${PREFIX}/ping`), false)

  // Invalid args -> 400
  {
    const res = makeFakeRes()
    await handler(makeFakeReq('POST', `${PREFIX}/v1/invoke`, JSON.stringify({ namespace: '', method: 'x', args: {} })), res, `${PREFIX}/v1/invoke`)
    assert.equal(res.statusCode, 400)
    assert.equal(res.json().error.code, 'bad-request')
  }

  // agentPresets/list with 0 shared sessions -> empty presets without hitting gateway
  {
    const res = makeFakeRes()
    await handler(
      makeFakeReq('POST', `${PREFIX}/v1/invoke`, JSON.stringify({ namespace: 'agentPresets', method: 'list', args: {} })),
      res,
      `${PREFIX}/v1/invoke`,
    )
    assert.equal(res.statusCode, 200)
    assert.deepEqual(res.json(), { ok: true, value: { presets: [] } })
    assert.equal(calls.length, 0)
  }

  // models/catalog falls back to session/modelCatalog on missing endpoint
  store.share('sess-1')
  invokeImpl = async (call) => {
    if (call.namespace === 'models' && call.method === 'catalog') {
      throw Object.assign(new Error('not found'), { code: 'gateway/invocation-unavailable' })
    }
    return { models: ['m1'] }
  }
  {
    const res = makeFakeRes()
    await handler(
      makeFakeReq('POST', `${PREFIX}/v1/invoke`, JSON.stringify({ namespace: 'models', method: 'catalog', args: {} })),
      res,
      `${PREFIX}/v1/invoke`,
    )
    assert.equal(res.statusCode, 200)
    assert.equal(res.json().ok, true)
    assert.deepEqual(calls.map((c) => `${c.namespace}/${c.method}`), ['models/catalog', 'session/modelCatalog'])
  }

  // job/kill denied when ownsJob returns false
  ownsJobResult = false
  {
    const res = makeFakeRes()
    await handler(
      makeFakeReq(
        'POST',
        `${PREFIX}/v1/invoke`,
        JSON.stringify({ namespace: 'job', method: 'kill', args: { request: { sessionId: 'sess-1', jobId: 'job-9' } } }),
      ),
      res,
      `${PREFIX}/v1/invoke`,
    )
    assert.equal(res.statusCode, 403)
    assert.equal(res.json().error.code, 'forbidden')
  }

  // Slot exhaustion -> 429
  allowSlot = false
  {
    const res = makeFakeRes()
    await handler(
      makeFakeReq('POST', `${PREFIX}/v1/invoke`, JSON.stringify({ namespace: 'models', method: 'catalog', args: {} })),
      res,
      `${PREFIX}/v1/invoke`,
    )
    assert.equal(res.statusCode, 429)
    assert.equal(res.json().error.code, 'too-many-invokes')
  }
})

test('createPluginRoutesHandler: standalone unit tests for unwired 501, header validation, and tunnel dispatch', async () => {
  const unwired = createPluginRoutesHandler({
    prefix: PREFIX,
    isAccessible: () => true,
    endDrainTimeoutMs: 1000,
    drainDeadlineMs: 1000,
    drainSlackBytes: 1024,
    sendJson: responseJson,
  })

  assert.equal(unwired(makeFakeReq('GET', `${PREFIX}/v1/plugin`), makeFakeRes(), `${PREFIX}/v1/plugin`), false)

  for (const route of ['/v1/plugin', '/v1/plugin-tunnel/open', '/v1/plugin-tunnel/send', '/v1/plugin-tunnel/close']) {
    const res = makeFakeRes()
    await unwired(makeFakeReq('POST', `${PREFIX}${route}`), res, `${PREFIX}${route}`)
    assert.equal(res.statusCode, 501)
    assert.equal(res.json().error.code, 'unsupported')
  }

  const tunnelCalls = []
  const wired = createPluginRoutesHandler({
    prefix: PREFIX,
    pluginBridge: {
      registry: new Map(),
      getConsent: () => ({}),
      loopback: { request: async () => { throw new Error('unexpected loopback') } },
      tunnel: {
        open: async (_req, res) => { tunnelCalls.push('open'); responseJson(res, 200, { ok: true }) },
        send: async (_req, res) => { tunnelCalls.push('send'); responseJson(res, 200, { ok: true }) },
        close: async (_req, res) => { tunnelCalls.push('close'); responseJson(res, 200, { ok: true }) },
      },
    },
    isAccessible: () => true,
    endDrainTimeoutMs: 1000,
    drainDeadlineMs: 1000,
    drainSlackBytes: 1024,
    sendJson: responseJson,
  })

  // Missing plugin identity headers -> 400 bad-request
  {
    const res = makeFakeRes()
    await wired(makeFakeReq('POST', `${PREFIX}/v1/plugin`, undefined, { 'x-zr-method': 'GET' }), res, `${PREFIX}/v1/plugin`)
    assert.equal(res.statusCode, 400)
    assert.equal(res.getHeader('x-zen-remote-error'), 'bad-request')
  }

  // Tunnel routes dispatch directly to tunnel.{open,send,close}
  for (const action of ['open', 'send', 'close']) {
    const res = makeFakeRes()
    await wired(makeFakeReq('POST', `${PREFIX}/v1/plugin-tunnel/${action}`), res, `${PREFIX}/v1/plugin-tunnel/${action}`)
    assert.equal(res.statusCode, 200)
  }
  assert.deepEqual(tunnelCalls, ['open', 'send', 'close'])
})

test('createStreamRouteHandler: standalone unit tests for NDJSON streaming, $events filtering, knownCursor, and closeAll', async (t) => {
  const store = makeTempStore(t)
  store.share('sess-1')
  const state = new RelayRuntimeState(store)

  let streamFrames = []
  let eventFrames = []
  let holdStreamResolve
  let streamEnteredResolve

  const handler = createStreamRouteHandler({
    prefix: PREFIX,
    store,
    gateway: {
      invoke: async () => ({}),
      stream: async () => (async function* () {
        streamEnteredResolve?.()
        for (const frame of streamFrames) yield frame
        if (holdStreamResolve !== undefined) {
          await new Promise((resolve) => { holdStreamResolve = resolve })
        }
      })(),
      wireStream: {
        open: async () => (async function* () {
          for (const frame of eventFrames) yield frame
        })(),
      },
    },
    serverName: () => 'unit-host',
    state,
    isAccessible: (id) => store.isAccessible(id, () => undefined),
    heartbeatMs: 60_000,
    endDrainTimeoutMs: 500,
    compressFrame: async (buf) => buf,
    ownsJob: async () => true,
    resolveAltWorkspaceFilesArgs: async () => undefined,
    resolveArchivedSessionIds: async () => new Set(),
    readBody: readBodyOrRespond,
    sendJson: responseJson,
  })

  assert.equal(handler(makeFakeReq('GET', `${PREFIX}/v1/stream`), makeFakeRes(), `${PREFIX}/v1/stream`), false)

  // session/follow with knownCursor emits snapshot-sync unchanged and cleans up viewerCount
  streamFrames = [{ type: 'snapshot', cursor: 5, records: [], hasMore: false }]
  {
    const res = makeFakeRes()
    await handler(
      makeFakeReq(
        'POST',
        `${PREFIX}/v1/stream`,
        JSON.stringify({
          namespace: 'session',
          method: 'follow',
          args: { request: { address: { kind: 'session', sessionId: 'sess-1' } } },
          knownCursor: 5,
        }),
        { 'x-zen-remote-device': 'dev-1' },
      ),
      res,
      `${PREFIX}/v1/stream`,
    )
    const lines = res.ndjson()
    assert.equal(lines[0].type, 'frame')
    assert.equal(lines[0].frame.type, 'snapshot-sync')
    assert.equal(lines[0].frame.mode, 'unchanged')
    assert.equal(lines[1].type, 'end')
    assert.equal(state.viewerCount('sess-1'), 0)
  }

  // $zr/events filters accessible waterfall & cancel and drops inaccessible agentId
  eventFrames = [
    { type: 'ready', clientId: 'cid-42' },
    { type: 'waterfall', event: 'ask', eventId: 'ev-allow', agentId: 'sess-1', request: {} },
    { type: 'waterfall', event: 'ask', eventId: 'ev-deny', agentId: 'sess-secret', request: {} },
    { type: 'cancel', eventId: 'ev-allow' },
    { type: 'cancel', eventId: 'ev-unknown' },
  ]
  {
    const res = makeFakeRes()
    await handler(
      makeFakeReq(
        'POST',
        `${PREFIX}/v1/stream`,
        JSON.stringify({ namespace: '$zr', method: 'events', args: {} }),
        { 'x-zen-remote-device': 'dev-1' },
      ),
      res,
      `${PREFIX}/v1/stream`,
    )
    const frames = res.ndjson().filter((l) => l.type === 'frame').map((l) => l.frame)
    assert.equal(frames.length, 3)
    assert.deepEqual(frames[0], { type: 'ready' })
    assert.equal(frames[1].type, 'waterfall')
    assert.ok(frames[1].eventId.endsWith('.ev-allow'))
    assert.equal(frames[2].type, 'cancel')
    assert.equal(frames[2].eventId, frames[1].eventId)
    assert.equal(state.liveEventSubscriptions.size, 0)
  }

  // closeAll terminates an open stream with server-restart error frame
  streamFrames = []
  holdStreamResolve = () => {}
  const streamEntered = new Promise((resolve) => { streamEnteredResolve = resolve })
  {
    const res = makeFakeRes()
    const pending = handler(
      makeFakeReq(
        'POST',
        `${PREFIX}/v1/stream`,
        JSON.stringify({
          namespace: 'session',
          method: 'follow',
          args: { request: { address: { kind: 'session', sessionId: 'sess-1' } } },
        }),
        { 'x-zen-remote-device': 'dev-1' },
      ),
      res,
      `${PREFIX}/v1/stream`,
    )
    await streamEntered
    assert.equal(state.viewerCount('sess-1'), 1)
    state.closeAll('maintenance')
    holdStreamResolve()
    await pending
    const lines = res.ndjson()
    assert.deepEqual(lines[0], { type: 'error', error: { code: 'server-restart', message: 'maintenance' } })
    assert.equal(state.viewerCount('sess-1'), 0)
  }
})

test('concurrency regression: same-turn invoke + unshare never dispatches to gateway after unshared', async (t) => {
  const store = makeTempStore(t)
  store.share('sess-1')
  const events = []
  const unsub = store.subscribe((ev) => {
    if (ev.type === 'unshared') events.push(`unshared:${ev.sessionId}`)
  })
  t.after(() => unsub())

  const secret = 'test-relay-secret'
  const authHeaders = {
    'x-zen-remote-secret': secret,
    'x-zen-remote-via': 'gateway',
    'x-zen-remote-role': 'desktop-client',
    'x-zen-remote-device': 'dev-1',
  }

  const relay = createRelayHandler({
    secret,
    store,
    gateway: {
      invoke: async (call) => {
        const sid = call.args?.request?.sessionId
        events.push(`invoke:${call.namespace}/${call.method}:shared=${store.isShared(sid)}`)
        return { ok: true }
      },
      stream: async () => (async function* () {})(),
    },
    serverInfo: {
      serverId: 'srv-1',
      serverName: () => 'unit-host',
      dshVersion: '0.4.0',
    },
  })

  // Case 1: invoke body completes before unshare body in the same event-loop turn.
  // Ordinary synchronous invoke (session/rename) must not yield a microtask between
  // decideInvoke and gateway.invoke, so dispatch runs while shared=true before unshare.
  {
    const invokeReq = Object.assign(new PassThrough(), {
      method: 'POST',
      url: `${PREFIX}/v1/invoke`,
      headers: { ...authHeaders },
    })
    const unshareReq = Object.assign(new PassThrough(), {
      method: 'POST',
      url: `${PREFIX}/v1/unshare`,
      headers: { ...authHeaders },
    })
    const invokeRes = makeFakeRes()
    const unshareRes = makeFakeRes()

    const pInvoke = relay(invokeReq, invokeRes)
    const pUnshare = relay(unshareReq, unshareRes)

    invokeReq.end(
      JSON.stringify({
        namespace: 'session',
        method: 'rename',
        args: { request: { sessionId: 'sess-1', title: 'renamed' } },
      }),
    )
    unshareReq.end(JSON.stringify({ sessionId: 'sess-1' }))

    await Promise.all([pInvoke, pUnshare])
    assert.equal(invokeRes.statusCode, 200)
    assert.equal(unshareRes.statusCode, 200)
    assert.deepEqual(events, ['invoke:session/rename:shared=true', 'unshared:sess-1'])
  }

  // Case 2: unshare body completes before invoke body in the same event-loop turn.
  // Invoke must be rejected with 403 not-shared and never reach gateway.invoke.
  events.length = 0
  store.share('sess-2')
  {
    const invokeReq = Object.assign(new PassThrough(), {
      method: 'POST',
      url: `${PREFIX}/v1/invoke`,
      headers: { ...authHeaders },
    })
    const unshareReq = Object.assign(new PassThrough(), {
      method: 'POST',
      url: `${PREFIX}/v1/unshare`,
      headers: { ...authHeaders },
    })
    const invokeRes = makeFakeRes()
    const unshareRes = makeFakeRes()

    const pUnshare = relay(unshareReq, unshareRes)
    const pInvoke = relay(invokeReq, invokeRes)

    unshareReq.end(JSON.stringify({ sessionId: 'sess-2' }))
    invokeReq.end(
      JSON.stringify({
        namespace: 'session',
        method: 'rename',
        args: { request: { sessionId: 'sess-2', title: 'renamed-late' } },
      }),
    )

    await Promise.all([pUnshare, pInvoke])
    assert.equal(unshareRes.statusCode, 200)
    assert.equal(invokeRes.statusCode, 403)
    assert.equal(invokeRes.json().error.code, 'not-shared')
    assert.deepEqual(events, ['unshared:sess-2'])
  }
})

test('concurrency regression: unshare during async pre-invoke guards blocks gateway.invoke', async (t) => {
  const store = makeTempStore(t)
  const gatewayCalls = []

  let ownsJobEnteredResolve
  let ownsJobGateResolve
  let workspaceExistsEnteredResolve
  let workspaceExistsGateResolve

  const isAccessible = (id) => store.isAccessible(id, () => undefined)
  const gateway = {
    invoke: async (call) => {
      gatewayCalls.push(call)
      return { ok: true }
    },
    stream: async () => (async function* () {})(),
  }

  const invokeHandler = createInvokeRouteHandler({
    prefix: PREFIX,
    store,
    gateway,
    isAccessible,
    deferredRewinds: createDeferredRewindTracker(),
    maxInvokeBodyBytes: 1024 * 1024,
    ownsJob: async () => {
      ownsJobEnteredResolve?.()
      return await new Promise((resolve) => {
        ownsJobGateResolve = resolve
      })
    },
    workspaceExists: async () => {
      workspaceExistsEnteredResolve?.()
      return await new Promise((resolve) => {
        workspaceExistsGateResolve = resolve
      })
    },
    resolveAltWorkspaceFilesArgs: async () => undefined,
    acquireInvokeSlot: () => () => {},
    readBody: readBodyOrRespond,
    sendJson: responseJson,
    sendCompressedJson: responseCompressedJson,
  })

  const controlHandler = createControlRoutesHandler({
    prefix: PREFIX,
    relayProtocol: 1,
    store,
    gateway,
    serverInfo: {
      serverId: 'srv-1',
      serverName: () => 'unit-host',
      dshVersion: '0.4.0',
    },
    liveEventSubscriptions: new Set(),
    isAccessible,
    canonicalHome: () => '/tmp',
    readBody: readBodyOrRespond,
    sendJson: responseJson,
  })

  // Case 1: job/kill awaits ownsJob; unshare completes before ownsJob resolves.
  store.share('sess-job')
  {
    const ownsJobEntered = new Promise((resolve) => {
      ownsJobEnteredResolve = resolve
    })
    const invokeRes = makeFakeRes()
    const pInvoke = invokeHandler(
      makeFakeReq(
        'POST',
        `${PREFIX}/v1/invoke`,
        JSON.stringify({
          namespace: 'job',
          method: 'kill',
          args: { request: { sessionId: 'sess-job', jobId: 'job-1' } },
        }),
      ),
      invokeRes,
      `${PREFIX}/v1/invoke`,
    )
    await ownsJobEntered

    const unshareRes = makeFakeRes()
    await controlHandler(
      makeFakeReq('POST', `${PREFIX}/v1/unshare`, JSON.stringify({ sessionId: 'sess-job' })),
      unshareRes,
      `${PREFIX}/v1/unshare`,
    )
    assert.equal(unshareRes.statusCode, 200)
    assert.equal(store.isShared('sess-job'), false)

    ownsJobGateResolve(true)
    await pInvoke
    assert.equal(invokeRes.statusCode, 403)
    assert.equal(invokeRes.json().error.code, 'not-shared')
    assert.equal(gatewayCalls.length, 0)
  }

  // Case 2: workspace/insertSessionBefore awaits workspaceExists; unshare completes before it resolves.
  store.share('sess-ws')
  {
    const workspaceExistsEntered = new Promise((resolve) => {
      workspaceExistsEnteredResolve = resolve
    })
    const invokeRes = makeFakeRes()
    const pInvoke = invokeHandler(
      makeFakeReq(
        'POST',
        `${PREFIX}/v1/invoke`,
        JSON.stringify({
          namespace: 'workspace',
          method: 'insertSessionBefore',
          args: { request: { workspaceId: 'ws-1', sessionId: 'sess-ws' } },
        }),
      ),
      invokeRes,
      `${PREFIX}/v1/invoke`,
    )
    await workspaceExistsEntered

    const unshareRes = makeFakeRes()
    await controlHandler(
      makeFakeReq('POST', `${PREFIX}/v1/unshare`, JSON.stringify({ sessionId: 'sess-ws' })),
      unshareRes,
      `${PREFIX}/v1/unshare`,
    )
    assert.equal(unshareRes.statusCode, 200)
    assert.equal(store.isShared('sess-ws'), false)

    workspaceExistsGateResolve(true)
    await pInvoke
    assert.equal(invokeRes.statusCode, 403)
    assert.equal(invokeRes.json().error.code, 'not-shared')
    assert.equal(gatewayCalls.length, 0)
  }
})
