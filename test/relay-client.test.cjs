/* dsh-zen-remote · T23a relay client, pure logic (src/relay-client.ts)
 *
 * The client half of the relay protocol against a LOCAL fake relay server —
 * no gateway child, no share table, just the HTTP shapes the real chain
 * produces. Two things are pinned here: the NDJSON line parser's edge cases
 * (a line split across chunks, several lines in one chunk, a damaged line
 * skipped, a ping never yielded, a final line without its newline) and the
 * full result→state mapping (unpaired/revoked/incompatible/offline, the
 * per-call refusals that must NOT move the state, and the offline→online
 * recovery on the next success). Stream lifecycle — caller abort, break,
 * the idle clock and its heartbeat interplay — runs against raw chunked
 * writers so every timing is observable.
 */
'use strict'
const { test } = require('node:test')
const assert = require('node:assert/strict')
const http = require('node:http')
const zlib = require('node:zlib')
const { startResetServer } = require('./util.cjs')
const { createCleanupStack } = require('./helpers/cleanup.cjs')
const { waitFor } = require('./helpers/wait.cjs')
const waitForCondition = waitFor
const { createRelayClient, relayCredentialsDigest, volatileUpdateTouchesServerName, uploadBudgetMs, PEER_UPLOAD_RECOVERY_MARGIN_MS, RelayError } = require('../lib/relay-client.js')
const { encodeBinaryEnvelope, BINARY_ENVELOPE_REQUEST_HEADER, BINARY_ENVELOPE_ENCODING } = require('../lib/invoke-binary.js')

const HANDSHAKE = '/_dsh/zen-remote/relay/v1/handshake'
const PING = '/_dsh/zen-remote/relay/ping'
const INVOKE = '/_dsh/zen-remote/relay/v1/invoke'
const STREAM = '/_dsh/zen-remote/relay/v1/stream'
const STREAM_UPLINK = '/_dsh/zen-remote/relay/v1/stream-uplink'
const UNSHARE = '/_dsh/zen-remote/relay/v1/unshare'
const UPLOAD = '/_dsh/zen-remote/relay/v1/upload'
const DEVICE_NAME = '/_dsh/zen-remote/relay/v1/device/name'

const HANDSHAKE_OK = () => [200, { ok: true, relayProtocol: 1, serverId: 'abcd1234', serverName: '假服务器', dshVersion: '9.9.9-test', fingerprints: { algo: 'sha256' } }]

function sendJson(res, status, body) {
  const bytes = Buffer.from(JSON.stringify(body))
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': String(bytes.length) })
  res.end(bytes)
}

/**
 * One fake relay server: scenario functions per route, every request
 * recorded (headers, parsed body, and whether the client hung up before the
 * response ended — `closed.beforeEnd`). The stream route hands the RAW
 * req/res to the scenario so tests write exact chunk boundaries.
 */
function startFakeRelay() {
  const seen = []
  const scenario = {
    handshake: HANDSHAKE_OK,
    invoke: () => [200, { ok: true, value: { answer: 42 } }],
    stream: undefined,
    unshare: () => [200, { ok: true }],
    upload: () => [200, { ok: true, value: { status: 200, contentType: 'application/json; charset=utf-8', body: JSON.stringify({ ok: true, value: { receiptId: 'r-1', file: { attachmentId: 'att-1', name: 'note.txt', bytes: 5 } } }) } }],
    deviceName: (req, res, body) => [200, { ok: true, name: body && typeof body.name === 'string' ? body.name : '' }],
  }
  const server = http.createServer((req, res) => {
    // T51-fix: the uploadStart hook fires when the HEADERS arrive — the only
    // place a mid-SEND connection reset can be staged (the end-gated
    if (String(req.url).split('?')[0] === UPLOAD && scenario.uploadStart !== undefined) scenario.uploadStart(req)
    const chunks = []
    req.on('data', (c) => chunks.push(c))
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8')
      const rawBody = Buffer.concat(chunks)
      let body
      try { body = raw === '' ? {} : JSON.parse(raw) } catch { body = undefined }
      const closed = { beforeEnd: false }
      res.on('close', () => { closed.beforeEnd = !res.writableEnded })
      seen.push({ method: req.method, url: String(req.url).split('?')[0], query: new URL(req.url || '/', 'http://x').search, headers: req.headers, body, rawBody, req, res, closed })
      const route = String(req.url).split('?')[0]
      if (route === HANDSHAKE) {
        // A scenario either RETURNS [status, body] to be answered for it, or
        // answers the response itself (a stall that must outlive timers).
        const answered = scenario.handshake(req, res)
        if (answered !== undefined) sendJson(res, answered[0], answered[1])
        return
      }
      if (route === UPLOAD) {
        // T51: the binary channel — the body is raw bytes, never JSON. Same
        // scenario contract as the JSON routes.
        const answered = scenario.upload(req, res)
        if (answered !== undefined) sendJson(res, answered[0], answered[1])
        return
      }
      if (route === INVOKE) {
        // A scenario either RETURNS [status, body] to be answered for it, or
        // answers the response itself (the timeout/abort scenarios stall).
        const answered = scenario.invoke(req, res)
        if (answered !== undefined) sendJson(res, answered[0], answered[1])
        return
      }
      if (route === STREAM) {
        if (scenario.stream) { scenario.stream(req, res, body); return }
        sendJson(res, 403, { ok: false, error: { code: 'forbidden-method' } })
        return
      }
      if (route === STREAM_UPLINK) {
        // TA-1: the duplex uplink channel — a scenario contract like the
        // JSON routes (records into `seen` like every route).
        const answered = scenario.streamUplink !== undefined ? scenario.streamUplink(req, res, body) : [200, { ok: true }]
        if (answered !== undefined) sendJson(res, answered[0], answered[1])
        return
      }
      if (route === DEVICE_NAME) {
        // T59: the gateway's device-name endpoint — a scenario contract like
        // the JSON routes above.
        const answered = scenario.deviceName(req, res, body)
        if (answered !== undefined) sendJson(res, answered[0], answered[1])
        return
      }
      if (route === UNSHARE) {
        const answered = scenario.unshare(req, res)
        if (answered !== undefined) sendJson(res, answered[0], answered[1])
        return
      }
      sendJson(res, 404, { ok: false, error: { code: 'not-found' } })
    })
  })
  const stop = () => new Promise((resolve) => {
    server.closeAllConnections()
    server.close(resolve)
  })
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({ server, port: server.address().port, seen, scenario, stop })))
}

function makeClient(port, overrides = {}) {
  let url = `http://127.0.0.1:${port}`
  let token = 'token' in overrides ? overrides.token : 'tok-1'
  const client = createRelayClient({
    getServerUrl: () => url,
    getToken: () => token,
    ...(overrides.idleTimeoutMs !== undefined ? { idleTimeoutMs: overrides.idleTimeoutMs } : {}),
    ...(overrides.requestTimeoutMs !== undefined ? { requestTimeoutMs: overrides.requestTimeoutMs } : {}),
    ...(overrides.uploadRecoveryMarginMs !== undefined ? { uploadRecoveryMarginMs: overrides.uploadRecoveryMarginMs } : {}),
    // T59: handshake-counting tests would see the periodic info refresh as
    // extra handshakes — off unless a test opts in.
    infoRefreshMs: overrides.infoRefreshMs ?? 0,
    ...(overrides.clock !== undefined ? { clock: overrides.clock } : {}),
    ...(overrides.computeOwnFingerprints !== undefined ? { computeOwnFingerprints: overrides.computeOwnFingerprints } : {}),
    ...(overrides.fetchImpl !== undefined ? { fetchImpl: overrides.fetchImpl } : {}),
  })
  return { client, setUrl: (v) => { url = v }, setToken: (v) => { token = v } }
}

/** Collect a whole stream, capturing the thrown error if any. */
async function collect(iterable) {
  const frames = []
  let error
  try {
    for await (const frame of iterable) frames.push(frame)
  } catch (e) {
    error = e
  }
  return { frames, error }
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

const NOT_FOUND_RESPONSE = () => new Response(
  JSON.stringify({ ok: false, error: { code: 'not-found' } }),
  { status: 404, headers: { 'content-type': 'application/json' } },
)

function trackPromise(promise) {
  const state = { done: false, rejected: false, value: undefined, error: undefined }
  promise.then(
    (value) => { state.done = true; state.value = value },
    (error) => { state.done = true; state.rejected = true; state.error = error },
  )
  return state
}

async function flushMicrotasks(turns = 16) {
  for (let i = 0; i < turns; i += 1) await Promise.resolve()
}

async function waitForBounded(predicate, label, maxMicrotasks = 64, maxImmediates = 16) {
  for (let i = 0; i < maxMicrotasks; i += 1) {
    if (predicate()) return
    await Promise.resolve()
  }
  for (let i = 0; i < maxImmediates; i += 1) {
    if (predicate()) return
    await new Promise((resolve) => setImmediate(resolve))
  }
  assert.fail(`${label} was not satisfied within bounded microtask/immediate turns`)
}

async function readStreamBytes(stream) {
  assert.ok(stream instanceof ReadableStream, 'upload request must carry a ReadableStream body')
  const reader = stream.getReader()
  const chunks = []
  while (true) {
    const { done, value } = await reader.read()
    if (done) break
    chunks.push(Buffer.from(value))
  }
  return Buffer.concat(chunks)
}

function assertUploadMeta(meta, { sessionId = 'session-a', expectedBody = 'x' } = {}) {
  assert.equal(meta.pathname, UPLOAD)
  assert.equal(meta.sessionId, sessionId)
  assert.equal(meta.method, 'POST')
  assert.equal(meta.authorization, 'Bearer tok-1')
  assert.equal(meta.contentType, 'application/octet-stream')
  assert.equal(meta.bodyText, expectedBody)
}

test('unpaired: no token, no address — every entry point throws without touching the network', async () => {
  const relay = await startFakeRelay()
  try {
    for (const overrides of [{ token: '' }, { token: undefined }]) {
      const { client } = makeClient(relay.port, overrides)
      await assert.rejects(() => client.connect(), (error) => error instanceof RelayError && error.code === 'unpaired')
      await assert.rejects(() => client.invoke('session', 'page', {}), (error) => error.code === 'unpaired')
      assert.throws(() => client.openStream('session', 'follow', {}), (error) => error.code === 'unpaired')
      assert.equal(client.state, 'unpaired')
      assert.equal(client.handshakeInfo, undefined)
    }
    // An address that is present but blank counts as missing too.
    const blank = makeClient(relay.port)
    blank.setUrl('   ')
    await assert.rejects(() => blank.client.invoke('session', 'page', {}), (error) => error.code === 'unpaired')
    assert.equal(relay.seen.length, 0, 'not one request left the client')
  } finally { await relay.stop() }
})

test('handshake: success stores the info and walks unpaired → connecting → online', async () => {
  const relay = await startFakeRelay()
  try {
    const { client } = makeClient(relay.port)
    const states = []
    client.subscribe((s) => states.push(s))
    const info = await client.connect()
    assert.equal(client.state, 'online')
    assert.deepEqual(states, ['connecting', 'online'])
    assert.deepEqual(info, { relayProtocol: 1, serverId: 'abcd1234', serverName: '假服务器', dshVersion: '9.9.9-test', fingerprints: { algo: 'sha256' } })
    assert.equal(client.handshakeInfo, info)
    const hit = relay.seen[0]
    assert.equal(hit.url, HANDSHAKE)
    assert.deepEqual(hit.body, {})
    assert.equal(hit.headers.authorization, 'Bearer tok-1')
    assert.equal(hit.headers.accept, 'application/json')
  } finally { await relay.stop() }
})

test('handshake: capabilities 解析——声明的逐字保留，未声明的保持 undefined', async () => {
  // 客户端路由依据：undefined（旧 relay）与「声明了但不含 models/catalog」
  // 是两种信号但都走旧词汇；含则走新端点。关键是不许把 undefined 归一成 []——
  // 丢了「对端太旧」和「对端新但不支持」的区分度（plugins 字段同款纪律）。
  const relay = await startFakeRelay()
  relay.scenario.handshake = () => [200, { ok: true, relayProtocol: 1, serverId: 'abcd1234', serverName: '假服务器', dshVersion: '9.9.9-test', fingerprints: {}, capabilities: ['models/catalog'] }]
  try {
    const { client } = makeClient(relay.port)
    await client.connect()
    assert.deepEqual(client.handshakeInfo.capabilities, ['models/catalog'])
  } finally { await relay.stop() }

  const relay2 = await startFakeRelay()
  // HANDSHAKE_OK 默认无 capabilities 字段——旧 relay 形态
  try {
    const { client } = makeClient(relay2.port)
    await client.connect()
    assert.equal(client.handshakeInfo.capabilities, undefined, 'old relay leaves capabilities undefined')
  } finally { await relay2.stop() }
})

test('handshake: a foreign relayProtocol is incompatible and the state says so', async () => {
  const relay = await startFakeRelay()
  relay.scenario.handshake = () => [200, { ok: true, relayProtocol: 2, serverId: 'x', serverName: 'n', dshVersion: 'v', fingerprints: {} }]
  try {
    const { client } = makeClient(relay.port)
    await assert.rejects(() => client.connect(), (error) => error instanceof RelayError && error.code === 'incompatible')
    assert.equal(client.state, 'incompatible')
    assert.equal(client.handshakeInfo, undefined)
  } finally { await relay.stop() }
})

test('T23a-fix: the request timeout only bounds the headers — a pinged stream outlives it', async (t) => {
  const cleanup = createCleanupStack(t)
  t.mock.timers.enable({ apis: ['setTimeout'] })
  cleanup.add(() => t.mock.timers.reset())

  let streamHits = 0
  let streamSignal
  const { client } = makeClient(1, {
    requestTimeoutMs: 80,
    fetchImpl: async (url, init) => {
      const route = new URL(String(url)).pathname
      if (route === HANDSHAKE) {
        return new Response(JSON.stringify(HANDSHAKE_OK()[1]), { status: 200, headers: { 'content-type': 'application/json' } })
      }
      if (route === STREAM) {
        streamHits += 1
        streamSignal = init?.signal
        const stream = new ReadableStream({
          start(controller) {
            let timer
            init?.signal?.addEventListener('abort', () => {
              if (timer !== undefined) clearTimeout(timer)
              try { controller.error(new Error('aborted')) } catch {}
            }, { once: true })
            let pings = 0
            const sendNext = () => {
              if (init?.signal?.aborted) return
              pings += 1
              if (pings > 10) {
                // 10 × 30ms = 300ms+ of pings — far past the 80ms request timeout.
                controller.enqueue(Buffer.from('{"type":"frame","frame":{"n":9}}'))
                controller.close()
                return
              }
              controller.enqueue(Buffer.from('{"type":"ping"}\n'))
              timer = setTimeout(sendNext, 30)
            }
            timer = setTimeout(sendNext, 30)
          },
        })
        return new Response(stream, { status: 200, headers: { 'content-type': 'application/x-ndjson' } })
      }
      return NOT_FOUND_RESPONSE()
    },
  })
  cleanup.add(() => client.stop())

  await client.connect()
  const tracked = trackPromise(collect(client.openStream('session', 'follow', {})))
  await waitForBounded(() => streamSignal !== undefined, 'stream request issued')
  for (let i = 0; i < 11; i += 1) {
    t.mock.timers.tick(30)
    await flushMicrotasks()
    if (i < 10) {
      assert.equal(streamSignal.aborted, false, `healthy pinged stream must stay un-aborted after ${(i + 1) * 30}ms`)
    }
  }
  await waitForBounded(() => tracked.done, 'pinged stream settles after final frame')
  assert.equal(tracked.rejected, false)
  const { frames, error } = tracked.value
  assert.equal(streamHits, 1)
  assert.equal(error, undefined, `a healthy stream must outlive requestTimeoutMs: ${error}`)
  assert.deepEqual(frames, [{ n: 9 }])
  assert.equal(client.state, 'online')
})

test('T23a-fix: connect failures that change no state restore the entry state instead of sticking on connecting', async () => {
  const relay = await startFakeRelay()
  try {
    // A FIRST attempt reverts to 'offline' — the attempt HAD credentials, so
    // 'unpaired' (reserved for "none configured") would be a lie (T23a-fix2).
    relay.scenario.handshake = () => [401, { ok: false, error: { code: 'relay-unauthorized' } }]
    const first = makeClient(relay.port)
    await assert.rejects(() => first.client.connect(), (error) => error.code === 'relay-unauthorized')
    assert.equal(first.client.state, 'offline', 'a failed first attempt with credentials is offline, not unpaired')

    relay.scenario.handshake = () => [404, { ok: false }]
    const second = makeClient(relay.port)
    await assert.rejects(() => second.client.connect(), (error) => error.code === 'http-404')
    assert.equal(second.client.state, 'offline', 'a 404 handshake strands the client on neither connecting nor unpaired')

    relay.scenario.handshake = HANDSHAKE_OK
    const third = makeClient(relay.port)
    await third.client.connect()
    assert.equal(third.client.state, 'online')
    relay.scenario.handshake = () => [401, { ok: false, error: { code: 'relay-unauthorized' } }]
    await assert.rejects(() => third.client.connect(), (error) => error.code === 'relay-unauthorized')
    assert.equal(third.client.state, 'online', 'the online verdict survives an unmapped handshake failure')
  } finally { await relay.stop() }
})

test('T23a-fix2: 4xx headers with a never-ending body fail within the request timeout instead of hanging', async (t) => {
  const cleanup = createCleanupStack(t)
  t.mock.timers.enable({ apis: ['setTimeout'] })
  cleanup.add(() => t.mock.timers.reset())

  let streamHits = 0
  let streamSignal
  const { client } = makeClient(1, {
    requestTimeoutMs: 80,
    fetchImpl: async (url, init) => {
      const route = new URL(String(url)).pathname
      if (route === HANDSHAKE) {
        return new Response(JSON.stringify(HANDSHAKE_OK()[1]), { status: 200, headers: { 'content-type': 'application/json' } })
      }
      if (route === STREAM) {
        streamHits += 1
        streamSignal = init?.signal
        // The refusal headers go out, the body never does: with the header clock
        // disarmed too early this would hang the stream forever.
        const stream = new ReadableStream({
          start(controller) {
            init?.signal?.addEventListener('abort', () => {
              controller.error(new Error('aborted'))
            }, { once: true })
          },
        })
        return new Response(stream, { status: 403, headers: { 'content-type': 'application/json; charset=utf-8' } })
      }
      return NOT_FOUND_RESPONSE()
    },
  })
  cleanup.add(() => client.stop())

  await client.connect()
  const tracked = trackPromise(collect(client.openStream('workspace', 'follow', {})))
  await waitForBounded(() => streamSignal !== undefined, '403 stream request issued')
  t.mock.timers.tick(79)
  await flushMicrotasks()
  assert.equal(streamSignal.aborted, false, '403 body read must not abort before 80ms')
  assert.equal(tracked.done, false, '403 stream must not settle before 80ms')
  t.mock.timers.tick(1)
  assert.equal(streamSignal.aborted, true, '403 body read must abort at 80ms')
  await waitForBounded(() => tracked.done, '403 stream settles after 80ms timeout')
  assert.equal(tracked.rejected, false)
  assert.equal(streamHits, 1)
  const settled = tracked.value
  assert.ok(settled.error instanceof RelayError && settled.error.code === 'offline', `expected offline, got: ${settled.error}`)
  assert.equal(client.state, 'offline')
})

test('T23a-fix2: a second connect() while one is in flight joins it — the server sees one handshake', async () => {
  const relay = await startFakeRelay()
  try {
    let hits = 0
    relay.scenario.handshake = (req, res) => {
      hits += 1
      setTimeout(() => sendJson(res, 200, { ok: true, relayProtocol: 1, serverId: 'abcd1234', serverName: '并发', dshVersion: 'v', fingerprints: {} }), 200)
    }
    const { client } = makeClient(relay.port)
    const [a, b] = await Promise.all([client.connect(), client.connect()])
    assert.equal(a, b, 'both callers received the very same handshake verdict')
    assert.equal(hits, 1, 'one attempt, one wire handshake')
    assert.equal(client.state, 'online')
    // Once settled, a later connect is a genuinely fresh attempt.
    await client.connect()
    assert.equal(hits, 2)
  } finally { await relay.stop() }
})

test('T23a-fix: a 502 with an empty body is offline — the reverse proxy says the gateway is down', async () => {
  const relay = await startFakeRelay()
  relay.scenario.invoke = (req, res) => {
    res.writeHead(502, { 'content-type': 'text/plain; charset=utf-8' })
    res.end()
  }
  try {
    const { client } = makeClient(relay.port)
    await client.connect()
    await assert.rejects(() => client.invoke('session', 'page', {}), (error) => {
      return error instanceof RelayError && error.code === 'offline' && error.status === 502
    })
    assert.equal(client.state, 'offline')
  } finally { await relay.stop() }
})

test('T23a-fix: the recorded digest tracks exactly the credentials the handshake used', async () => {
  const relay = await startFakeRelay()
  try {
    const { client, setToken } = makeClient(relay.port)
    assert.equal(client.lastHandshakeDigest, undefined, 'no handshake, no digest')
    await client.connect()
    assert.equal(client.lastHandshakeDigest, relayCredentialsDigest(`http://127.0.0.1:${relay.port}`, 'tok-1'))
    setToken('tok-2')
    await client.connect()
    assert.equal(client.lastHandshakeDigest, relayCredentialsDigest(`http://127.0.0.1:${relay.port}`, 'tok-2'), 'a re-pair re-digests')
  } finally { await relay.stop() }
})

test('invoke: the value rides out, the request carries bearer + json + the verbatim body', async () => {
  const relay = await startFakeRelay()
  try {
    const { client } = makeClient(relay.port)
    await client.connect()
    const value = await client.invoke('session', 'page', { request: { address: { kind: 'session', sessionId: 'session-a' } } })
    assert.deepEqual(value, { answer: 42 })
    const hit = relay.seen.find((r) => r.url === INVOKE)
    assert.equal(hit.method, 'POST')
    assert.equal(hit.headers.authorization, 'Bearer tok-1')
    assert.equal(hit.headers['content-type'], 'application/json')
    assert.equal(hit.headers.accept, 'application/json')
    assert.deepEqual(hit.body, { namespace: 'session', method: 'page', args: { request: { address: { kind: 'session', sessionId: 'session-a' } } } })
  } finally { await relay.stop() }
})

test('invoke: a transport failure lands offline and the next success lifts it back', async () => {
  const relay = await startFakeRelay()
  const reset = await startResetServer()
  try {
    const { client, setUrl } = makeClient(relay.port)
    await client.connect()
    setUrl(`http://127.0.0.1:${reset.port}`)
    await assert.rejects(() => client.invoke('session', 'page', {}), (error) => error.code === 'offline')
    assert.equal(client.state, 'offline')

    // Back on the live server the next success lifts the state again.
    setUrl(`http://127.0.0.1:${relay.port}`)
    await client.invoke('session', 'page', {})
    assert.equal(client.state, 'online')
  } finally {
    await reset.close()
    await relay.stop()
  }
})

test('invoke: a timeout fails the CALL but leaves the connection state alone (T31-fix)', async (t) => {
  // A slow call is not a dead link: a big inline-image prompt may need
  // minutes on the wire. The timeout error says so, the state stays online,
  // and the reconnect ladder stays disarmed (no retry was scheduled).
  const cleanup = createCleanupStack(t)
  t.mock.timers.enable({ apis: ['setTimeout'] })
  cleanup.add(() => t.mock.timers.reset())

  let invokeHits = 0
  let invokeSignal
  const { client } = makeClient(1, {
    requestTimeoutMs: 80,
    fetchImpl: async (url, init) => {
      const route = new URL(String(url)).pathname
      if (route === HANDSHAKE) {
        return new Response(JSON.stringify(HANDSHAKE_OK()[1]), { status: 200, headers: { 'content-type': 'application/json' } })
      }
      if (route === INVOKE) {
        invokeHits += 1
        invokeSignal = init?.signal
        return await new Promise((resolve, reject) => {
          const timer = setTimeout(() => {
            resolve(new Response(JSON.stringify({ ok: true, value: 'late' }), { status: 200, headers: { 'content-type': 'application/json' } }))
          }, 500)
          init?.signal?.addEventListener('abort', () => {
            clearTimeout(timer)
            reject(new Error('aborted'))
          }, { once: true })
        })
      }
      return NOT_FOUND_RESPONSE()
    },
  })
  cleanup.add(() => client.stop())

  await client.connect()
  assert.equal(client.state, 'online')
  const tracked = trackPromise(client.invoke('session', 'page', {}))
  await waitForBounded(() => invokeSignal !== undefined, 'invoke request issued')
  t.mock.timers.tick(79)
  await flushMicrotasks()
  assert.equal(invokeSignal.aborted, false, 'invoke must not abort before 80ms')
  assert.equal(tracked.done, false, 'invoke must not settle before 80ms')
  t.mock.timers.tick(1)
  assert.equal(invokeSignal.aborted, true, 'invoke must abort at 80ms')
  await waitForBounded(() => tracked.done, 'invoke settles after 80ms timeout')
  assert.equal(invokeHits, 1)
  assert.equal(tracked.rejected, true)
  assert.ok(tracked.error instanceof RelayError && tracked.error.code === 'request-timeout', `expected request-timeout, got: ${tracked.error}`)
  assert.equal(client.state, 'online', 'an invoke timeout never judges the link')
  assert.equal(client.nextRetryAt, null, 'no reconnect was armed for a slow call')
  assert.equal(client.lastError, 'request-timeout')
})

test('invoke: the round-trip budget scales with the body size (T31-fix)', async (t) => {
  // Base budget 30 ms; the body carries 2 MiB, buying +20 s (10 s/MiB -> 20,030 ms).
  // A server that answers in 120 ms — four times the base budget, far inside
  // the scaled one — must succeed, while a stalled same-size call must still
  // abort at the exact scaled bound (20,030 ms).
  const cleanup = createCleanupStack(t)
  t.mock.timers.enable({ apis: ['setTimeout'] })
  cleanup.add(() => t.mock.timers.reset())

  let invokeHits = 0
  let invokeSignal
  let stallInvoke = false
  const { client } = makeClient(1, {
    requestTimeoutMs: 30,
    fetchImpl: async (url, init) => {
      const route = new URL(String(url)).pathname
      if (route === HANDSHAKE) {
        return new Response(JSON.stringify(HANDSHAKE_OK()[1]), { status: 200, headers: { 'content-type': 'application/json' } })
      }
      if (route === INVOKE) {
        invokeHits += 1
        invokeSignal = init?.signal
        return await new Promise((resolve, reject) => {
          const timer = stallInvoke
            ? undefined
            : setTimeout(() => {
              resolve(new Response(JSON.stringify({ ok: true, value: 'slow but in budget' }), { status: 200, headers: { 'content-type': 'application/json' } }))
            }, 120)
          init?.signal?.addEventListener('abort', () => {
            if (timer !== undefined) clearTimeout(timer)
            reject(new Error('aborted'))
          }, { once: true })
        })
      }
      return NOT_FOUND_RESPONSE()
    },
  })
  cleanup.add(() => client.stop())

  await client.connect()
  const bigArgs = { request: { sessionId: 'session-a', content: [{ type: 'image', mediaType: 'image/png', data: 'A'.repeat(2 * 1024 * 1024) }] } }
  const first = trackPromise(client.invoke('session', 'prompt', bigArgs))
  await waitForBounded(() => invokeSignal !== undefined, 'first 2 MiB invoke issued')
  t.mock.timers.tick(30)
  await flushMicrotasks()
  assert.equal(invokeSignal.aborted, false, '2 MiB invoke must outlive the 30ms base budget')
  t.mock.timers.tick(90)
  await waitForBounded(() => first.done, 'first 2 MiB invoke settles at 120ms')
  assert.equal(first.rejected, false)
  assert.equal(first.value, 'slow but in budget')
  assert.equal(client.state, 'online')

  // Reverse verification: same 2 MiB payload with no response must still abort
  // at 30 + 2 * 10_000 = 20,030 ms (not unbounded / not 900s cap).
  stallInvoke = true
  invokeSignal = undefined
  const stalled = trackPromise(client.invoke('session', 'prompt', bigArgs))
  await waitForBounded(() => invokeSignal !== undefined, 'stalled 2 MiB invoke issued')
  t.mock.timers.tick(20_029)
  await flushMicrotasks()
  assert.equal(invokeSignal.aborted, false, '2 MiB invoke must not abort before 20,030ms')
  assert.equal(stalled.done, false, '2 MiB invoke must not settle before 20,030ms')
  t.mock.timers.tick(1)
  assert.equal(invokeSignal.aborted, true, '2 MiB invoke must abort at 20,030ms')
  await waitForBounded(() => stalled.done, 'stalled 2 MiB invoke settles at 20,030ms')
  assert.equal(invokeHits, 2)
  assert.equal(stalled.rejected, true)
  assert.ok(stalled.error instanceof RelayError && stalled.error.code === 'request-timeout', `expected request-timeout, got: ${stalled.error}`)
  assert.equal(client.state, 'online')
})

test('invoke: a 413 payload-too-large answers its body code without a state change', async () => {
  const relay = await startFakeRelay()
  relay.scenario.invoke = () => [413, { ok: false, error: { code: 'payload-too-large', details: {} } }]
  try {
    const { client } = makeClient(relay.port)
    await client.connect()
    await assert.rejects(
      () => client.invoke('session', 'prompt', { request: { sessionId: 's', content: [] } }),
      (error) => error instanceof RelayError && error.code === 'payload-too-large' && error.status === 413,
    )
    assert.equal(client.state, 'online', 'an oversize refusal is an answer about the call, not the link')
  } finally { await relay.stop() }
})

test('invoke: the gateway unpaired wall is revoked, the relay-unauthorized 401 is not', async () => {
  const relay = await startFakeRelay()
  try {
    const { client } = makeClient(relay.port)
    await client.connect()

    relay.scenario.invoke = () => [401, { ok: false, reason: 'unpaired' }]
    await assert.rejects(() => client.invoke('session', 'page', {}), (error) => {
      return error instanceof RelayError && error.code === 'revoked' && error.status === 401
    })
    assert.equal(client.state, 'revoked')

    // The server's internal secret mismatch is a SERVER problem: the error
    // is specific and the state (already revoked here) is not unpaired away.
    relay.scenario.invoke = () => [401, { ok: false, error: { code: 'relay-unauthorized' } }]
    await assert.rejects(() => client.invoke('session', 'page', {}), (error) => {
      return error instanceof RelayError && error.code === 'relay-unauthorized' && error.status === 401
    })
    assert.equal(client.state, 'revoked', 'relay-unauthorized never maps to a state change')
  } finally { await relay.stop() }
})

test('invoke: relay-unauthorized leaves a healthy online state alone', async () => {
  const relay = await startFakeRelay()
  relay.scenario.invoke = () => [401, { ok: false, error: { code: 'relay-unauthorized' } }]
  try {
    const { client } = makeClient(relay.port)
    await client.connect()
    assert.equal(client.state, 'online')
    await assert.rejects(() => client.invoke('session', 'page', {}), (error) => error.code === 'relay-unauthorized')
    assert.equal(client.state, 'online', 'a server-side secret mismatch does not unpair the client')
  } finally { await relay.stop() }
})

test('invoke: the relay-only wall is incompatible, per-call refusals leave the state', async () => {
  const relay = await startFakeRelay()
  try {
    const { client } = makeClient(relay.port)
    await client.connect()

    relay.scenario.invoke = () => [403, { ok: false, reason: 'relay-only' }]
    await assert.rejects(() => client.invoke('session', 'page', {}), (error) => error.code === 'incompatible')
    assert.equal(client.state, 'incompatible')

    // From incompatible, a per-call refusal still must not move the state.
    relay.scenario.invoke = () => [403, { ok: false, error: { code: 'not-shared' } }]
    await assert.rejects(() => client.invoke('session', 'page', {}), (error) => {
      return error instanceof RelayError && error.code === 'not-shared' && error.status === 403
    })
    assert.equal(client.state, 'incompatible')
  } finally { await relay.stop() }
})

test('invoke: a 200 ok:false envelope carries the DSH code + message and no state change', async () => {
  const relay = await startFakeRelay()
  relay.scenario.invoke = () => [200, { ok: false, error: { code: 'session/unknown-session', message: 'no such session' } }]
  try {
    const { client } = makeClient(relay.port)
    await client.connect()
    await assert.rejects(() => client.invoke('session', 'page', {}), (error) => {
      return error instanceof RelayError
        && error.code === 'session/unknown-session'
        && error.message === 'no such session'
    })
    assert.equal(client.state, 'online')
  } finally { await relay.stop() }
})

test('invoke: unmapped statuses answer their body code (429 too-many-streams) without a state change', async () => {
  const relay = await startFakeRelay()
  relay.scenario.invoke = () => [429, { ok: false, error: { code: 'too-many-streams' } }]
  try {
    const { client } = makeClient(relay.port)
    await client.connect()
    await assert.rejects(() => client.invoke('session', 'page', {}), (error) => error.code === 'too-many-streams')
    assert.equal(client.state, 'online')
  } finally { await relay.stop() }
})

test('invoke: a caller abort is an aborted error, not offline', async () => {
  const relay = await startFakeRelay()
  relay.scenario.invoke = (req, res) => {
    setTimeout(() => { if (!res.destroyed) sendJson(res, 200, { ok: true, value: 'late' }) }, 500)
  }
  try {
    const { client } = makeClient(relay.port)
    await client.connect()
    const controller = new AbortController()
    const pending = client.invoke('session', 'page', {}, controller.signal)
    setTimeout(() => controller.abort(), 30)
    await assert.rejects(() => pending, (error) => error.code === 'aborted')
    await waitFor(() => relay.seen[relay.seen.length - 1].closed.beforeEnd)
  } finally { await relay.stop() }
})

const RECEIPT_ENVELOPE = { ok: true, value: { status: 200, contentType: 'application/json; charset=utf-8', body: JSON.stringify({ ok: true, value: { receiptId: 'r-1', file: { attachmentId: 'att-1', name: 'note.txt', bytes: 5 } } }) } }

function byteStreamOf(buffer, chunkSize = 3) {
  let offset = 0
  return new ReadableStream({
    pull(controller) {
      if (offset >= buffer.length) {
        controller.close()
        return
      }
      controller.enqueue(new Uint8Array(buffer.subarray(offset, offset + chunkSize)))
      offset += chunkSize
    },
  })
}

test('upload: the byte stream rides out, the query carries the original id + name, and the upstream answer comes back', async () => {
  const relay = await startFakeRelay()
  try {
    const { client } = makeClient(relay.port)
    await client.connect()
    const bytes = Buffer.from('hello')
    const result = await client.upload({ sessionId: 'session-a', name: 'note.txt', mediaType: 'text/plain', body: byteStreamOf(bytes), bytes: 5 })
    assert.equal(result.status, 200)
    assert.equal(result.contentType, 'application/json; charset=utf-8')
    assert.deepEqual(JSON.parse(result.body), { ok: true, value: { receiptId: 'r-1', file: { attachmentId: 'att-1', name: 'note.txt', bytes: 5 } } })
    const hits = relay.seen.filter((r) => r.url === UPLOAD)
    assert.equal(hits.length, 1)
    const hit = hits[0]
    assert.equal(hit.method, 'POST')
    assert.equal(hit.query, '?sessionId=session-a&name=note.txt&mediaType=text%2Fplain')
    assert.equal(hit.headers['content-type'], 'application/octet-stream')
    assert.equal(hit.headers['content-length'], undefined, 'the body goes chunked — a hand-set length breaks DSH undici')
    assert.ok(hit.rawBody.equals(bytes), 'the exact bytes arrived, in order')
    assert.equal(hit.headers.authorization, 'Bearer tok-1')
  } finally { await relay.stop() }
})

test('upload: refusals keep their code and status, and an unknown-size body gets no content-length anyway', async () => {
  const relay = await startFakeRelay()
  relay.scenario.upload = () => [403, { ok: false, error: { code: 'not-shared' } }]
  try {
    const { client } = makeClient(relay.port)
    await client.connect()
    await assert.rejects(
      () => client.upload({ sessionId: 'session-secret', body: byteStreamOf(Buffer.from('x')) }),
      (error) => error instanceof RelayError && error.code === 'not-shared' && error.status === 403,
    )
    assert.equal(client.state, 'online')
  } finally { await relay.stop() }
})

test('upload: 413 payload-too-large answers its body code without a state change', async () => {
  const relay = await startFakeRelay()
  relay.scenario.upload = () => [413, { ok: false, error: { code: 'payload-too-large', details: {} } }]
  try {
    const { client } = makeClient(relay.port)
    await client.connect()
    await assert.rejects(
      () => client.upload({ sessionId: 'session-a', body: byteStreamOf(Buffer.from('x')) }),
      (error) => error instanceof RelayError && error.code === 'payload-too-large' && error.status === 413,
    )
    assert.equal(client.state, 'online', 'an oversize refusal is an answer about the call, not the link')
  } finally { await relay.stop() }
})

test('upload: a timeout fails the CALL and leaves the connection state alone (the T31-fix rule)', async (t) => {
  const cleanup = createCleanupStack(t)
  t.mock.timers.enable({ apis: ['setTimeout'] })
  cleanup.add(() => t.mock.timers.reset())

  const seenUploads = []
  let uploadSignal
  const { client } = makeClient(1, {
    requestTimeoutMs: 80,
    fetchImpl: async (url, init) => {
      const parsed = new URL(String(url))
      const route = parsed.pathname
      if (route === HANDSHAKE) {
        return new Response(JSON.stringify(HANDSHAKE_OK()[1]), { status: 200, headers: { 'content-type': 'application/json' } })
      }
      if (route === UPLOAD) {
        const bodyText = (await readStreamBytes(init?.body)).toString('utf8')
        seenUploads.push({
          pathname: route,
          sessionId: parsed.searchParams.get('sessionId'),
          method: init?.method,
          authorization: init?.headers?.authorization,
          contentType: init?.headers?.['content-type'],
          bodyText,
        })
        return await new Promise((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true })
          uploadSignal = init?.signal
        })
      }
      return NOT_FOUND_RESPONSE()
    },
  })
  cleanup.add(() => client.stop())

  await client.connect()
  assert.equal(client.state, 'online')
  // A DECLARED size of 0 keeps the base budget (80 ms); an UNDECLARED one
  // would get the five-minute cap — exactly why the bytes hint exists.
  const tracked = trackPromise(client.upload({ sessionId: 'session-a', body: byteStreamOf(Buffer.from('x')), bytes: 0 }))
  await waitForBounded(() => uploadSignal !== undefined, 'upload request issued')
  t.mock.timers.tick(79)
  await flushMicrotasks()
  assert.equal(uploadSignal.aborted, false, 'upload must not abort before 80ms')
  assert.equal(tracked.done, false, 'upload must not settle before 80ms')
  t.mock.timers.tick(1)
  assert.equal(uploadSignal.aborted, true, 'upload must abort at 80ms')
  await waitForBounded(() => tracked.done, 'upload settles after 80ms timeout')
  assert.equal(seenUploads.length, 1)
  assertUploadMeta(seenUploads[0])
  assert.equal(tracked.rejected, true)
  assert.ok(tracked.error instanceof RelayError && tracked.error.code === 'request-timeout', `expected request-timeout, got: ${tracked.error}`)
  assert.equal(client.state, 'online', 'an upload timeout never judges the link')
  assert.equal(client.nextRetryAt, null, 'no reconnect was armed for a slow upload')
  assert.equal(client.lastError, 'request-timeout')
})

test('upload: the budget scales with the declared size (the T31-fix rule)', async (t) => {
  // Base budget 30 ms; a declared 2 MiB buys +20 s (10 s/MiB -> 20,030 ms).
  // A server that answers in 120 ms — four times the base budget, far inside
  // the scaled one — must succeed, while a stalled same-size upload must still
  // abort at the exact scaled bound (20,030 ms).
  const cleanup = createCleanupStack(t)
  t.mock.timers.enable({ apis: ['setTimeout'] })
  cleanup.add(() => t.mock.timers.reset())

  const seenUploads = []
  let uploadSignal
  let stallUpload = false
  const { client } = makeClient(1, {
    requestTimeoutMs: 30,
    fetchImpl: async (url, init) => {
      const parsed = new URL(String(url))
      const route = parsed.pathname
      if (route === HANDSHAKE) {
        return new Response(JSON.stringify(HANDSHAKE_OK()[1]), { status: 200, headers: { 'content-type': 'application/json' } })
      }
      if (route === UPLOAD) {
        const bodyText = (await readStreamBytes(init?.body)).toString('utf8')
        seenUploads.push({
          pathname: route,
          sessionId: parsed.searchParams.get('sessionId'),
          method: init?.method,
          authorization: init?.headers?.authorization,
          contentType: init?.headers?.['content-type'],
          bodyText,
        })
        return await new Promise((resolve, reject) => {
          const timer = stallUpload
            ? undefined
            : setTimeout(() => {
              resolve(new Response(JSON.stringify(RECEIPT_ENVELOPE), { status: 200, headers: { 'content-type': 'application/json' } }))
            }, 120)
          init?.signal?.addEventListener('abort', () => {
            if (timer !== undefined) clearTimeout(timer)
            reject(new Error('aborted'))
          }, { once: true })
          uploadSignal = init?.signal
        })
      }
      return NOT_FOUND_RESPONSE()
    },
  })
  cleanup.add(() => client.stop())

  await client.connect()
  const first = trackPromise(client.upload({ sessionId: 'session-a', body: byteStreamOf(Buffer.from('x')), bytes: 2 * 1024 * 1024 }))
  await waitForBounded(() => uploadSignal !== undefined, 'first 2 MiB upload issued')
  t.mock.timers.tick(30)
  await flushMicrotasks()
  assert.equal(uploadSignal.aborted, false, '2 MiB upload must outlive the 30ms base budget')
  t.mock.timers.tick(90)
  await waitForBounded(() => first.done, 'first 2 MiB upload settles at 120ms')
  assert.equal(first.rejected, false)
  assert.equal(first.value.status, 200)
  assert.equal(client.state, 'online')

  // Reverse verification: same declared 2 MiB with no response must still abort
  // at 30 + 2 * 10_000 = 20,030 ms (not unbounded / not 900s cap).
  stallUpload = true
  uploadSignal = undefined
  const stalled = trackPromise(client.upload({ sessionId: 'session-a', body: byteStreamOf(Buffer.from('x')), bytes: 2 * 1024 * 1024 }))
  await waitForBounded(() => uploadSignal !== undefined, 'stalled 2 MiB upload issued')
  t.mock.timers.tick(20_029)
  await flushMicrotasks()
  assert.equal(uploadSignal.aborted, false, '2 MiB upload must not abort before 20,030ms')
  assert.equal(stalled.done, false, '2 MiB upload must not settle before 20,030ms')
  t.mock.timers.tick(1)
  assert.equal(uploadSignal.aborted, true, '2 MiB upload must abort at 20,030ms')
  await waitForBounded(() => stalled.done, 'stalled 2 MiB upload settles at 20,030ms')
  assert.equal(seenUploads.length, 2)
  assertUploadMeta(seenUploads[0])
  assertUploadMeta(seenUploads[1])
  assert.equal(stalled.rejected, true)
  assert.ok(stalled.error instanceof RelayError && stalled.error.code === 'request-timeout', `expected request-timeout, got: ${stalled.error}`)
  assert.equal(client.state, 'online')
})

test('upload: a null body rides as an empty stream', async () => {
  const relay = await startFakeRelay()
  try {
    const { client } = makeClient(relay.port)
    await client.connect()
    const result = await client.upload({ sessionId: 'session-a', body: null })
    assert.equal(result.status, 200)
    const hit = relay.seen.find((r) => r.url === UPLOAD)
    assert.equal(hit.rawBody.length, 0)
  } finally { await relay.stop() }
})

test('upload (T51-fix): a mid-flight transport death fails the CALL and leaves the connection state online', async () => {
  // A connection reset WHILE THE BODY IS STILL PUMPING is the server's size
  // gate and drain doing their job, not a dead link: the call rejects with
  // the transport code within moments, the diagnostics record it, the state
  // stays online and no reconnect is armed (the next invoke judges the
  // link). The body drips slowly so the reset lands mid-send — a reset
  // after the body finished would only be caught by the round-trip budget.
  const relay = await startFakeRelay()
  relay.scenario.uploadStart = (req) => {
    let first = true
    req.on('data', () => {
      if (first) {
        first = false
        setTimeout(() => { req.destroy() }, 20)
      }
    })
  }
  try {
    const { client } = makeClient(relay.port)
    await client.connect()
    assert.equal(client.state, 'online')
    // A bounded drip: the reset should land mid-send (~20-30 ms); if it
    // somehow missed, the stream CLOSES after 40 chunks (the server then
    // answers its receipt and the reject assertion fails loudly) instead of
    // holding the runner's event loop open forever.
    let sent = 0
    const drip = new ReadableStream({
      async pull(controller) {
        if (sent >= 40) {
          controller.close()
          return
        }
        sent += 1
        controller.enqueue(new Uint8Array(8192).fill(1))
        await new Promise((resolve) => setTimeout(resolve, 10))
      },
    })
    await assert.rejects(
      () => client.upload({ sessionId: 'session-a', body: drip, bytes: 256 * 1024 }),
      (error) => error instanceof RelayError && error.code === 'offline',
    )
    assert.equal(client.state, 'online', 'an upload reset never judges the link')
    assert.equal(client.nextRetryAt, null, 'no reconnect was armed for a cut upload')
    assert.equal(client.lastError, 'offline', 'the failure code is still recorded for the diagnostics')
  } finally { await relay.stop() }
})

test('PC-05 contract: uploadBudgetMs adds ONE recovery margin to KNOWN lengths, never past the 900 s cap', () => {
  const MIB = 1024 * 1024
  // The production margin figure comes from the pool's virtual mount (the
  // peer transport's direct-loss detection plus the WS relay handshake plus
  // the relayed leg). The base budget itself stays the T31-fix size rule.
  assert.equal(uploadBudgetMs(15_000, 2 * MIB, PEER_UPLOAD_RECOVERY_MARGIN_MS), 55_000, '2 MiB known length: the 15+20 s size budget + one 20 s margin')
  assert.equal(uploadBudgetMs(15_000, 2 * MIB, 0), 35_000, 'a zero margin is the plain size budget')
  assert.equal(uploadBudgetMs(15_000, 2 * MIB), 35_000, 'a plain client: the size budget alone — unchanged')
  assert.equal(uploadBudgetMs(15_000, undefined, PEER_UPLOAD_RECOVERY_MARGIN_MS), 900_000, 'unknown length: the cap, marginless — the honest budget for an end not in sight')
  assert.equal(uploadBudgetMs(15_000, 0, PEER_UPLOAD_RECOVERY_MARGIN_MS), 35_000, 'a declared 0 keeps the base + margin (the floor keeps 0 MiB)')
  assert.equal(uploadBudgetMs(15_000, 86 * MIB, PEER_UPLOAD_RECOVERY_MARGIN_MS), 895_000, 'just under the cap the margin shows in full (875 s + 20 s)')
  assert.equal(uploadBudgetMs(15_000, 87 * MIB, PEER_UPLOAD_RECOVERY_MARGIN_MS), 900_000, 'the margin never lifts the 900 s total cap')
  assert.equal(uploadBudgetMs(15_000, 500 * MIB, PEER_UPLOAD_RECOVERY_MARGIN_MS), 900_000, 'a size budget already at the cap stays there')
})

test('PC-05: a virtual client\'s known-length upload rides out the recovery window; a plain client still times out at the old budget', async (t) => {
  // Base 80 ms; the server answers after 200 ms — past the plain budget
  // (80 ms at a 0 MiB declaration), inside base + injected margin (380 ms).
  // The margin rides its option seam with a small value so no wall clock
  // waits the production 20 s: the production figure is pinned by the
  // contract test above, the real pool wiring by the peer upload e2e.
  const cleanup = createCleanupStack(t)
  t.mock.timers.enable({ apis: ['setTimeout'] })
  cleanup.add(() => t.mock.timers.reset())

  const seenUploads = []
  let currentSignal
  const fetchImpl = async (url, init) => {
    const parsed = new URL(String(url))
    const route = parsed.pathname
    if (route === HANDSHAKE) {
      return new Response(JSON.stringify(HANDSHAKE_OK()[1]), { status: 200, headers: { 'content-type': 'application/json' } })
    }
    if (route === UPLOAD) {
      const bodyText = (await readStreamBytes(init?.body)).toString('utf8')
      seenUploads.push({
        pathname: route,
        sessionId: parsed.searchParams.get('sessionId'),
        method: init?.method,
        authorization: init?.headers?.authorization,
        contentType: init?.headers?.['content-type'],
        bodyText,
      })
      return await new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          resolve(new Response(JSON.stringify(RECEIPT_ENVELOPE), { status: 200, headers: { 'content-type': 'application/json' } }))
        }, 200)
        init?.signal?.addEventListener('abort', () => {
          clearTimeout(timer)
          reject(new Error('aborted'))
        }, { once: true })
        currentSignal = init?.signal
      })
    }
    return NOT_FOUND_RESPONSE()
  }

  const plain = makeClient(1, { requestTimeoutMs: 80, fetchImpl })
  cleanup.add(() => plain.client.stop())
  await plain.client.connect()
  const plainTracked = trackPromise(plain.client.upload({ sessionId: 'session-a', body: byteStreamOf(Buffer.from('x')), bytes: 0 }))
  await waitForBounded(() => currentSignal !== undefined, 'plain upload request issued')
  t.mock.timers.tick(79)
  await flushMicrotasks()
  assert.equal(currentSignal.aborted, false, 'plain upload must not abort before 80ms')
  assert.equal(plainTracked.done, false, 'plain upload must not settle before 80ms')
  t.mock.timers.tick(1)
  assert.equal(currentSignal.aborted, true, 'plain upload must abort at 80ms')
  await waitForBounded(() => plainTracked.done, 'plain upload settles after 80ms timeout')
  assert.equal(plainTracked.rejected, true, 'the plain client keeps the T51 budget — no margin')
  assert.ok(plainTracked.error instanceof RelayError && plainTracked.error.code === 'request-timeout', `expected request-timeout, got: ${plainTracked.error}`)

  currentSignal = undefined
  const virtual = makeClient(1, { requestTimeoutMs: 80, uploadRecoveryMarginMs: 300, fetchImpl })
  cleanup.add(() => virtual.client.stop())
  await virtual.client.connect()
  const virtualTracked = trackPromise(virtual.client.upload({ sessionId: 'session-a', body: byteStreamOf(Buffer.from('x')), bytes: 0 }))
  await waitForBounded(() => currentSignal !== undefined, 'virtual upload request issued')
  t.mock.timers.tick(80)
  await flushMicrotasks()
  assert.equal(currentSignal.aborted, false, 'virtual upload must survive past 80ms plain budget')
  t.mock.timers.tick(120)
  await waitForBounded(() => virtualTracked.done, 'virtual upload settles at 200ms')
  assert.equal(virtualTracked.rejected, false)
  assert.equal(virtualTracked.value.status, 200, 'the virtual client\'s known-length upload survived the recovery window')
  assert.equal(virtual.client.state, 'online')
  assert.equal(seenUploads.length, 2)
  assertUploadMeta(seenUploads[0])
  assertUploadMeta(seenUploads[1])
})

test('PC-05: the margin is armed once — a stalled virtual upload fails bounded at base+margin, one fetch, no retry', async () => {
  const relay = await startFakeRelay()
  relay.scenario.upload = () => undefined
  try {
    const { client } = makeClient(relay.port, { requestTimeoutMs: 100, uploadRecoveryMarginMs: 400 })
    await client.connect()
    const start = Date.now()
    await assert.rejects(
      () => client.upload({ sessionId: 'session-a', body: byteStreamOf(Buffer.from('x')), bytes: 0 }),
      (error) => error.code === 'request-timeout',
    )
    const elapsed = Date.now() - start
    assert.ok(elapsed >= 450, `the deadline includes the margin (got ${elapsed} ms)`)
    assert.ok(elapsed < 1500, `the deadline was armed ONCE — no renewal past base+margin (got ${elapsed} ms)`)
    assert.equal(relay.seen.filter((hit) => hit.url === UPLOAD).length, 1, 'no whole-upload retry behind the caller\'s back')
    assert.equal(client.state, 'online', 'a bounded upload timeout never judges the link')
    assert.equal(client.nextRetryAt, null, 'no reconnect was armed for a slow upload')
    assert.equal(client.lastError, 'request-timeout')
  } finally { await relay.stop() }
})

test('PC-05: an active cancel still lands immediately — the margin never delays a caller abort', async () => {
  const relay = await startFakeRelay()
  relay.scenario.upload = () => undefined
  try {
    const { client } = makeClient(relay.port, { requestTimeoutMs: 100, uploadRecoveryMarginMs: 1500 })
    await client.connect()
    const abort = new AbortController()
    const start = Date.now()
    const pending = client.upload({ sessionId: 'session-a', body: byteStreamOf(Buffer.from('x')), bytes: 0 }, abort.signal)
    setTimeout(() => abort.abort(), 50)
    await assert.rejects(() => pending, (error) => error.code === 'aborted')
    const elapsed = Date.now() - start
    assert.ok(elapsed < 1200, `the cancel landed inside the deadline window, not at it (got ${elapsed} ms)`)
    assert.equal(client.state, 'online', 'a caller abort never judges the link')
  } finally { await relay.stop() }
})

test('invoke: a transport failure still judges the link offline (the T51-fix upload opt-out does not leak)', async () => {
  const reset = await startResetServer()
  try {
    const { client } = makeClient(reset.port)
    await assert.rejects(() => client.connect(), (error) => error.code === 'offline')
    assert.equal(client.state, 'offline')
    await assert.rejects(() => client.invoke('session', 'page', {}), (error) => error.code === 'offline')
    assert.equal(client.state, 'offline', 'invoke keeps judging the link')
    assert.ok(client.nextRetryAt !== null, 'the ladder armed')
    client.stop()
  } finally { await reset.close() }
})

test('subscribe: a throwing listener never blocks the others; unsubscribe detaches', async () => {
  const relay = await startFakeRelay()
  const reset = await startResetServer()
  try {
    const { client, setUrl } = makeClient(relay.port)
    const seen = []
    const removeBroken = client.subscribe(() => { throw new Error('listener bug') })
    client.subscribe((s) => seen.push(s))
    await client.connect()
    assert.deepEqual(seen, ['connecting', 'online'])
    removeBroken()
    client.subscribe(() => seen.push('still-here'))
    const unsubscribe = client.subscribe(() => seen.push('gone'))
    unsubscribe()
    setUrl(`http://127.0.0.1:${reset.port}`)
    await assert.rejects(() => client.invoke('session', 'page', {}), (error) => error.code === 'offline')
    assert.deepEqual(seen, ['connecting', 'online', 'offline', 'still-here'])
  } finally {
    await reset.close()
    await relay.stop()
  }
})

test('stream: split lines, multi-line chunks, damaged lines, pings and a bare tail all parse', async () => {
  const relay = await startFakeRelay()
  relay.scenario.stream = (req, res) => {
    res.writeHead(200, { 'content-type': 'application/x-ndjson' })
    res.write('{"type":"fra')
    setTimeout(() => {
      res.write('me","frame":{"n":1}}\n{"type":"frame","frame":{"n":2}}\n')
      res.write('{"type":"frame","frame":{"n":bro')
      setTimeout(() => {
        res.write('ken}}\n')
        res.write('{"type":"frame","frame":{"n":3}}\n{"type":"ping"}\n')
        setTimeout(() => {
          res.end('{"type":"frame","frame":{"n":4}}')
        }, 20)
      }, 20)
    }, 20)
  }
  try {
    const { client } = makeClient(relay.port)
    await client.connect()
    const { frames, error } = await collect(client.openStream('session', 'follow', { request: { address: { kind: 'session', sessionId: 's' } } }))
    assert.equal(error, undefined)
    assert.deepEqual(frames, [{ n: 1 }, { n: 2 }, { n: 3 }, { n: 4 }])
    assert.equal(client.state, 'online')
  } finally { await relay.stop() }
})

test('stream: an error line throws its code and message as a RelayError', async () => {
  const relay = await startFakeRelay()
  relay.scenario.stream = (req, res) => {
    res.writeHead(200, { 'content-type': 'application/x-ndjson' })
    res.write('{"type":"frame","frame":{"n":1}}\n')
    res.end('{"type":"error","error":{"code":"unshared","message":"shared session s was unshared (manual)"}}\n')
  }
  try {
    const { client } = makeClient(relay.port)
    await client.connect()
    const { frames, error } = await collect(client.openStream('session', 'follow', {}))
    assert.deepEqual(frames, [{ n: 1 }])
    assert.ok(error instanceof RelayError)
    assert.equal(error.code, 'unshared')
    assert.equal(error.message, 'shared session s was unshared (manual)')
  } finally { await relay.stop() }
})

test('stream: a refusal (403 not-shared shape) throws at the first pull and keeps the state', async () => {
  const relay = await startFakeRelay()
  relay.scenario.stream = undefined
  try {
    const { client } = makeClient(relay.port)
    await client.connect()
    const { frames, error } = await collect(client.openStream('workspace', 'follow', {}))
    assert.deepEqual(frames, [])
    assert.ok(error instanceof RelayError)
    assert.equal(error.code, 'forbidden-method')
    assert.equal(error.status, 403)
    assert.equal(client.state, 'online', 'a per-call refusal does not move the state')
  } finally { await relay.stop() }
})

test('stream: silence beyond the idle timeout aborts the request and reports offline', async () => {
  const relay = await startFakeRelay()
  relay.scenario.stream = (req, res) => {
    res.writeHead(200, { 'content-type': 'application/x-ndjson' })
    res.flushHeaders()
    // Nothing ever arrives; the client must give up on its own.
  }
  try {
    const { client } = makeClient(relay.port, { idleTimeoutMs: 300 })
    await client.connect()
    const started = Date.now()
    const { frames, error } = await collect(client.openStream('session', 'follow', {}))
    assert.deepEqual(frames, [])
    assert.ok(error instanceof RelayError && error.code === 'offline')
    assert.equal(client.state, 'offline')
    assert.ok(Date.now() - started < 1500, 'the idle clock fired promptly')
    await waitFor(() => relay.seen[relay.seen.length - 1].closed.beforeEnd)
  } finally { await relay.stop() }
})

test('stream: pings keep an otherwise silent stream alive past the idle timeout', async () => {
  const relay = await startFakeRelay()
  relay.scenario.stream = (req, res) => {
    res.writeHead(200, { 'content-type': 'application/x-ndjson' })
    res.flushHeaders()
    let pings = 0
    const timer = setInterval(() => {
      pings += 1
      if (pings > 10) {
        clearInterval(timer)
        res.end('{"type":"frame","frame":{"n":9}}')
        return
      }
      try { res.write('{"type":"ping"}\n') } catch { clearInterval(timer) }
    }, 60)
    // Cleanup hangs off the RESPONSE close: req 'close' already fires when
    // the request body has been consumed, which would kill the pings right
    // after the open instead of when the client leaves.
    res.on('close', () => clearInterval(timer))
  }
  try {
    const { client } = makeClient(relay.port, { idleTimeoutMs: 480 })
    await client.connect()
    const { frames, error } = await collect(client.openStream('session', 'follow', {}))
    assert.equal(error, undefined, `pings must refresh the idle clock: ${error}`)
    assert.deepEqual(frames, [{ n: 9 }])
    assert.equal(client.state, 'online')
  } finally { await relay.stop() }
})

test('stream: a caller abort ends the iteration normally and closes the request', async () => {
  const relay = await startFakeRelay()
  relay.scenario.stream = (req, res) => {
    res.writeHead(200, { 'content-type': 'application/x-ndjson' })
    res.write('{"type":"frame","frame":{"n":1}}\n')
    const timer = setInterval(() => { try { res.write('{"type":"ping"}\n') } catch { clearInterval(timer) } }, 30)
    res.on('close', () => { clearInterval(timer); try { res.destroy() } catch {} })
  }
  try {
    const { client } = makeClient(relay.port)
    await client.connect()
    const controller = new AbortController()
    const iterator = client.openStream('session', 'follow', {}, controller.signal)[Symbol.asyncIterator]()
    const first = await iterator.next()
    assert.deepEqual(first.value, { n: 1 })
    controller.abort()
    const second = await iterator.next()
    assert.equal(second.done, true, 'the abort ends the iteration without throwing')
    await waitFor(() => relay.seen[relay.seen.length - 1].closed.beforeEnd)
  } finally { await relay.stop() }
})

test('stream: breaking out of for-await aborts the underlying request', async () => {
  const relay = await startFakeRelay()
  relay.scenario.stream = (req, res) => {
    res.writeHead(200, { 'content-type': 'application/x-ndjson' })
    res.write('{"type":"frame","frame":{"n":1}}\n')
    const timer = setInterval(() => { try { res.write('{"type":"ping"}\n') } catch { clearInterval(timer) } }, 30)
    res.on('close', () => { clearInterval(timer); try { res.destroy() } catch {} })
  }
  try {
    const { client } = makeClient(relay.port)
    await client.connect()
    const taken = []
    for await (const frame of client.openStream('session', 'follow', {})) {
      taken.push(frame)
      break
    }
    assert.deepEqual(taken, [{ n: 1 }])
    await waitFor(() => relay.seen[relay.seen.length - 1].closed.beforeEnd)
  } finally { await relay.stop() }
})

// DSH's process replaces the global fetch dispatcher with its own undici,
// and that undici REJECTS a request carrying a hand-set content-length
// (fetch failed / UND_ERR_INVALID_ARG). The client therefore ships only
// endpoint headers — the body length is the dispatcher's business.

test('request headers stay dispatcher-safe: no content-length or connection-managed headers on any route', async () => {
  const captured = []
  const ndjson = [
    '{"type":"frame","frame":{"n":1}}',
    '{"type":"end"}',
    '',
  ].join('\n')
  const fetchImpl = async (url, init) => {
    captured.push({ url: String(url), init })
    const pathName = new URL(String(url)).pathname
    const body = pathName.endsWith('/v1/handshake')
      ? JSON.stringify({ ok: true, relayProtocol: 1, serverId: 'abcd1234', serverName: 'n', dshVersion: 'v', fingerprints: {} })
      : pathName.endsWith('/v1/stream')
        ? ndjson
        : JSON.stringify({ ok: true, value: null })
    return new Response(body, {
      status: 200,
      headers: { 'content-type': pathName.endsWith('/v1/stream') ? 'application/x-ndjson' : 'application/json' },
    })
  }
  const client = createRelayClient({
    getServerUrl: () => 'http://127.0.0.1:1',
    getToken: () => 'tok-d',
    fetchImpl,
  })
  await client.connect()
  await client.invoke('session', 'page', { request: { sessionId: 's' } })
  for await (const frame of client.openStream('session', 'follow', {})) assert.equal(frame.n, 1)
  assert.equal(captured.length, 3)
  for (const { init } of captured) {
    const headers = init.headers
    assert.equal(headers['content-length'], undefined, 'a manual content-length breaks DSH undici (UND_ERR_INVALID_ARG)')
    assert.equal(headers.host, undefined)
    assert.equal(headers.connection, undefined)
    assert.equal(headers['transfer-encoding'], undefined)
    assert.equal(headers.authorization, 'Bearer tok-d')
    assert.equal(headers['content-type'], 'application/json')
    assert.equal(headers.accept, 'application/json')
  }
  assert.deepEqual(captured.map((c) => new URL(c.url).pathname), [
    '/_dsh/zen-remote/relay/v1/handshake',
    '/_dsh/zen-remote/relay/v1/invoke',
    '/_dsh/zen-remote/relay/v1/stream',
  ])
})

// The whole ladder runs on an INJECTED clock: no real waiting, every wait is
// asserted as the exact nextRetryAt timestamp the machinery arms. The
// handshake scenario answers 502 (the reverse-proxy-down shape) to keep the
// client offline; HANDSHAKE_OK flips it back.

/** A manual clock for the ladder: `advance` moves time and fires due timers
 * synchronously; `random` is pinned so the jitter math is exact. */
function fakeClock() {
  let now = 1_700_000_000_000
  let rng = 0
  const timers = []
  return {
    now: () => now,
    random: () => rng,
    setRandom: (v) => { rng = v },
    setTimeout(fn, ms) {
      const timer = { fn, at: now + ms }
      timers.push(timer)
      return timer
    },
    clearTimeout(timer) {
      const index = timers.indexOf(timer)
      if (index >= 0) timers.splice(index, 1)
    },
    advance(ms) {
      now += ms
      const due = timers.filter((t) => t.at <= now).sort((a, b) => a.at - b.at)
      for (const timer of due) {
        const index = timers.indexOf(timer)
        if (index >= 0) {
          timers.splice(index, 1)
          timer.fn()
        }
      }
    },
    get pending() { return timers.length },
  }
}

const OFFLINE_502 = () => [502, { ok: false }]
const handshakeHits = (relay) => relay.seen.filter((r) => r.url === HANDSHAKE).length

test('T43: the ladder walks 1/2/5/10/30/30s and resets to 1s after a success', async () => {
  const relay = await startFakeRelay()
  const clock = fakeClock()
  relay.scenario.handshake = OFFLINE_502
  const { client } = makeClient(relay.port, { clock })
  try {
    await assert.rejects(() => client.connect(), (error) => error.code === 'offline')
    assert.equal(client.state, 'offline')
    assert.equal(client.nextRetryAt, clock.now() + 1000)
    assert.equal(clock.pending, 1)

    const steps = [1000, 2000, 5000, 10000, 30000, 30000]
    for (const [index, step] of steps.entries()) {
      clock.advance(step)
      await waitFor(() => clock.pending === 1 && client.state === 'offline', 3000)
      const next = steps[index + 1]
      if (next !== undefined) {
        assert.equal(client.nextRetryAt, clock.now() + next, `step ${index + 1} waits ${next} ms`)
      } else {
        assert.equal(client.nextRetryAt, clock.now() + 30000, 'the ladder stays at 30s forever')
      }
    }
    assert.equal(handshakeHits(relay), steps.length + 1, 'one initial connect plus one attempt per step')

    // The server comes back: the NEXT due attempt succeeds and clears the
    // machinery.
    relay.scenario.handshake = HANDSHAKE_OK
    clock.advance(client.nextRetryAt - clock.now())
    await waitFor(() => client.state === 'online', 3000)
    assert.equal(client.nextRetryAt, null)
    assert.equal(client.lastError, undefined)
    assert.equal(clock.pending, 0)

    relay.scenario.handshake = OFFLINE_502
    await assert.rejects(() => client.connect(), (error) => error.code === 'offline')
    assert.equal(client.nextRetryAt, clock.now() + 1000, 'the ladder reset — the first wait is 1s again')
  } finally { await relay.stop() }
})

test('T43: the jitter adds 0–20% to each wait', async () => {
  const relay = await startFakeRelay()
  const clock = fakeClock()
  relay.scenario.handshake = OFFLINE_502
  const { client } = makeClient(relay.port, { clock })
  try {
    clock.setRandom(1)
    await assert.rejects(() => client.connect())
    assert.equal(client.nextRetryAt, clock.now() + 1200, '1000 ms + 20%')

    clock.setRandom(0.5)
    clock.advance(1200)
    await waitFor(() => clock.pending === 1 && client.state === 'offline', 3000)
    assert.equal(client.nextRetryAt, clock.now() + 2200, '2000 ms + 10%')
  } finally { await relay.stop() }
})

test('T43-fix: revoked cancels an ARMED ladder — the wall lands mid-retry, the timer dies', async () => {
  const relay = await startFakeRelay()
  const clock = fakeClock()
  relay.scenario.handshake = OFFLINE_502
  const { client } = makeClient(relay.port, { clock })
  try {
    await assert.rejects(() => client.connect(), (error) => error.code === 'offline')
    assert.equal(client.state, 'offline')
    assert.equal(clock.pending, 1)
    assert.equal(client.nextRetryAt, clock.now() + 1000)

    // ...then the token dies: the NEXT (explicit) connect hits the gateway's
    // unpaired wall, and the armed wait must die with the ladder.
    relay.scenario.handshake = () => [401, { ok: false, reason: 'unpaired' }]
    await assert.rejects(() => client.connect(), (error) => error.code === 'revoked')
    assert.equal(client.state, 'revoked')
    assert.equal(client.nextRetryAt, null)
    assert.equal(clock.pending, 0)
    assert.equal(client.lastError, 'revoked')
    const hits = handshakeHits(relay)
    clock.advance(10 * 60_000)
    await sleep(30)
    assert.equal(handshakeHits(relay), hits, 'not one request left the client after the wall')
    assert.equal(client.state, 'revoked')
  } finally { await relay.stop() }
})

test('T43-fix: incompatible cancels an ARMED ladder the same way', async () => {
  const relay = await startFakeRelay()
  const clock = fakeClock()
  relay.scenario.handshake = OFFLINE_502
  const { client } = makeClient(relay.port, { clock })
  try {
    await assert.rejects(() => client.connect(), (error) => error.code === 'offline')
    assert.equal(client.state, 'offline')
    assert.equal(clock.pending, 1)
    assert.notEqual(client.nextRetryAt, null)

    relay.scenario.handshake = () => [200, { ok: true, relayProtocol: 2, serverId: 'x', serverName: 'n', dshVersion: 'v', fingerprints: {} }]
    await assert.rejects(() => client.connect(), (error) => error.code === 'incompatible')
    assert.equal(client.state, 'incompatible')
    assert.equal(client.nextRetryAt, null)
    assert.equal(clock.pending, 0)
    const hits = handshakeHits(relay)
    clock.advance(10 * 60_000)
    await sleep(30)
    assert.equal(handshakeHits(relay), hits)
  } finally { await relay.stop() }
})

test('T43: unpaired never reconnects, and clearing the credentials cancels a pending wait', async () => {
  const relay = await startFakeRelay()
  const clock = fakeClock()
  relay.scenario.handshake = OFFLINE_502
  const { client, setToken } = makeClient(relay.port, { clock })
  try {
    await assert.rejects(() => client.connect(), (error) => error.code === 'offline')
    assert.equal(clock.pending, 1)
    setToken('')
    client.credentialsChanged()
    assert.equal(client.state, 'unpaired')
    assert.equal(client.nextRetryAt, null)
    assert.equal(clock.pending, 0)
    const hits = handshakeHits(relay)
    clock.advance(120_000)
    await sleep(30)
    assert.equal(handshakeHits(relay), hits, 'an unpaired client stays silent')
  } finally { await relay.stop() }
})

test('T43: changed credentials cancel the wait and dial the new values at once', async () => {
  const relay = await startFakeRelay()
  const clock = fakeClock()
  relay.scenario.handshake = OFFLINE_502
  const { client, setToken } = makeClient(relay.port, { clock })
  try {
    await assert.rejects(() => client.connect())
    assert.equal(clock.pending, 1)

    client.credentialsChanged()
    assert.equal(clock.pending, 1)
    assert.equal(handshakeHits(relay), 1)

    // A REAL change cancels the wait and connects immediately.
    relay.scenario.handshake = HANDSHAKE_OK
    setToken('tok-2')
    client.credentialsChanged()
    await waitFor(() => client.state === 'online', 3000)
    assert.equal(clock.pending, 0)
    assert.equal(client.nextRetryAt, null)
    assert.equal(relay.seen[relay.seen.length - 1].headers.authorization, 'Bearer tok-2', 'the new token rode the wire')

    // The ladder was reset with the cancel: a fresh failure waits 1s again.
    relay.scenario.handshake = OFFLINE_502
    await assert.rejects(() => client.connect())
    assert.equal(client.nextRetryAt, clock.now() + 1000)
  } finally { await relay.stop() }
})

test('T43: stop() cancels the armed retry — the row teardown leaves nothing behind', async () => {
  const relay = await startFakeRelay()
  const clock = fakeClock()
  relay.scenario.handshake = OFFLINE_502
  const { client } = makeClient(relay.port, { clock })
  try {
    await assert.rejects(() => client.connect())
    assert.equal(clock.pending, 1)
    client.stop()
    assert.equal(clock.pending, 0)
    assert.equal(client.nextRetryAt, null)
    const hits = handshakeHits(relay)
    clock.advance(120_000)
    await sleep(30)
    assert.equal(handshakeHits(relay), hits)
  } finally { await relay.stop() }
})

test('T43: relay-unauthorized keeps the ladder running and records its code', async () => {
  const relay = await startFakeRelay()
  const clock = fakeClock()
  relay.scenario.handshake = () => [401, { ok: false, error: { code: 'relay-unauthorized' } }]
  const { client } = makeClient(relay.port, { clock })
  try {
    await assert.rejects(() => client.connect(), (error) => error.code === 'relay-unauthorized')
    assert.equal(client.state, 'offline', 'a server-side secret fault is NOT a dead token — the client stays offline')
    assert.equal(client.lastError, 'relay-unauthorized')
    assert.equal(client.nextRetryAt, clock.now() + 1000)
    clock.advance(1000)
    await waitFor(() => handshakeHits(relay) === 2, 3000)
    await waitFor(() => clock.pending === 1 && client.state === 'offline', 3000)
    assert.equal(client.lastError, 'relay-unauthorized', 'the code survives the retry')
  } finally { await relay.stop() }
})

test('T43: the retry readout never carries credential material', async () => {
  const relay = await startFakeRelay()
  const reset = await startResetServer()
  const clock = fakeClock()
  relay.scenario.handshake = OFFLINE_502
  const { client, setUrl } = makeClient(relay.port, { clock })
  try {
    await assert.rejects(() => client.connect())
    const readout = JSON.stringify({ state: client.state, nextRetryAt: client.nextRetryAt, lastError: client.lastError })
    assert.equal(readout.includes('tok-1'), false, 'no token in the readout')
    assert.equal(readout.includes('127.0.0.1'), false, 'no URL in the readout')
    setUrl(`http://127.0.0.1:${reset.port}`)
    client.credentialsChanged()
    await waitFor(() => clock.pending === 1, 3000)
    const after = JSON.stringify({ state: client.state, nextRetryAt: client.nextRetryAt, lastError: client.lastError })
    assert.equal(after.includes('tok-1'), false)
    assert.equal(after.includes('127.0.0.1'), false)
  } finally {
    await reset.close()
    await relay.stop()
  }
})

test('T43-fix: a server "code" outside the diagnostics vocabulary reads unexpected', async () => {
  const relay = await startFakeRelay()
  const clock = fakeClock()
  try {
    // A long code quoting a URL is exactly what must never reach lastError.
    relay.scenario.handshake = () => [200, { ok: false, error: { code: `see http://evil.example/trace/${'x'.repeat(80)}` } }]
    const { client } = makeClient(relay.port, { clock })
    await assert.rejects(() => client.connect())
    assert.equal(client.lastError, 'unexpected')
    assert.equal(JSON.stringify({ lastError: client.lastError }).includes('evil.example'), false)

    // A code just past the cap is refused too; a legal server-shaped code
    // rides through verbatim.
    relay.scenario.handshake = () => [200, { ok: false, error: { code: 'a'.repeat(65) } }]
    const capped = makeClient(relay.port, { clock }).client
    await assert.rejects(() => capped.connect())
    assert.equal(capped.lastError, 'unexpected')

    relay.scenario.handshake = () => [200, { ok: false, error: { code: 'gateway/invocation-unavailable' } }]
    const legal = makeClient(relay.port, { clock }).client
    await assert.rejects(() => legal.connect())
    assert.equal(legal.lastError, 'gateway/invocation-unavailable')
  } finally { await relay.stop() }
})

test('T43-fix: credentialsChanged during an in-flight connect follows up ONCE with the new token', async () => {
  const relay = await startFakeRelay()
  const clock = fakeClock()
  const { client, setToken } = makeClient(relay.port, { clock })
  try {
    // The FIRST handshake (old credentials) stalls on the wire.
    let release = () => {}
    relay.scenario.handshake = (req, res) => {
      release = () => sendJson(res, 200, { ok: true, relayProtocol: 1, serverId: 'abcd1234', serverName: '补连', dshVersion: 'v', fingerprints: {} })
      return undefined
    }
    const first = client.connect()
    await waitFor(() => relay.seen.length === 1)

    // The credentials change while that attempt is still on the wire: no
    // second request may start — the running dial belongs to the OLD token.
    setToken('tok-2')
    client.credentialsChanged()
    await sleep(40)
    assert.equal(relay.seen.length, 1, 'nothing dials while the old attempt is in flight')

    // The stalled handshake answers; when it settles, exactly ONE follow-up
    // goes out with the NEW token.
    release()
    relay.scenario.handshake = HANDSHAKE_OK
    await first
    assert.equal(client.state, 'online')
    await waitFor(() => relay.seen.length === 2, 3000)
    assert.equal(relay.seen[1].headers.authorization, 'Bearer tok-2', 'the follow-up dialed the NEW credentials')
    await sleep(50)
    assert.equal(relay.seen.length, 2, 'exactly one follow-up, no loop')
    assert.equal(client.state, 'online')
  } finally { await relay.stop() }
})

test('T43-fix: concurrent connects while a retry is armed join into ONE handshake', async () => {
  const relay = await startFakeRelay()
  const clock = fakeClock()
  relay.scenario.handshake = OFFLINE_502
  const { client } = makeClient(relay.port, { clock })
  try {
    await assert.rejects(() => client.connect())
    assert.equal(clock.pending, 1, 'a retry is armed')

    relay.scenario.handshake = HANDSHAKE_OK
    const a = client.connect()
    const b = client.connect()
    assert.equal(a, b, 'the two callers joined one attempt')

    // Advancing past the armed wait must NOT stack another handshake on
    // top of the in-flight one (fireRetry no-ops on a non-offline state),
    // and at most one timer is ever outstanding.
    clock.advance(client.nextRetryAt - clock.now())
    await Promise.all([a, b])
    assert.equal(client.state, 'online')
    // One handshake for the initial failure, one for the JOINED attempt —
    // the fired timer added nothing.
    assert.equal(handshakeHits(relay), 2, 'the fired retry stacked no extra handshake')
    assert.ok(clock.pending <= 1)
    await sleep(30)
    assert.equal(handshakeHits(relay), 2)
    assert.equal(clock.pending, 0, 'the success cleared the machinery')
  } finally { await relay.stop() }
})

// The killer timeline: a fired retry's connect() JOINED an in-flight
// handshake (the connectInFlight dedupe), and a concurrent business
// request's transport failure moved the state back to 'offline' while that
// handshake was still on the wire. When the joined handshake then dies,
// the catch's 'connecting' restore never runs — without the settle-time
// scheduleRetry, NOTHING re-arms the ladder and the client sits offline
// forever with nextRetryAt=null (and the settings page's old
// nextRetryAt-keyed buttons left no manual way back).

test('#56: a retry that joined an in-flight handshake re-arms the ladder when it dies offline', async () => {
  const relay = await startFakeRelay()
  const reset = await startResetServer()
  const clock = fakeClock()
  const { client, setUrl } = makeClient(relay.port, { clock })
  const deadUrl = `http://127.0.0.1:${reset.port}`
  try {
    await client.connect()
    assert.equal(client.state, 'online')

    // Request A dies on transport -> offline, T1 armed (1s).
    setUrl(deadUrl)
    await assert.rejects(() => client.invoke('session', 'page', {}), (error) => error.code === 'offline')
    assert.equal(client.nextRetryAt, clock.now() + 1000)

    // T1 fires: the handshake STALLS on the wire, state 'connecting'.
    let killStalled = () => {}
    relay.scenario.handshake = (req, res) => {
      killStalled = () => { try { res.destroy() } catch {} }
      return undefined
    }
    setUrl(`http://127.0.0.1:${relay.port}`)
    clock.advance(1000)
    await waitFor(() => handshakeHits(relay) === 2)
    assert.equal(client.state, 'connecting')

    // Request B dies on transport while the handshake is in flight -> back
    // to offline, T2 armed (2s).
    setUrl(deadUrl)
    await assert.rejects(() => client.invoke('session', 'page', {}), (error) => error.code === 'offline')
    assert.equal(client.nextRetryAt, clock.now() + 2000)

    // T2 fires and JOINS the stalled handshake — no new wire attempt.
    clock.advance(2000)
    await sleep(30)
    assert.equal(handshakeHits(relay), 2, 'the fired retry joined the in-flight handshake')
    assert.equal(client.state, 'offline')

    // The joined handshake dies: the settle must re-arm the ladder (step 3
    // = 5s — A and B already walked steps 1 and 2).
    killStalled()
    await waitFor(() => client.nextRetryAt !== null && clock.pending === 1)
    assert.equal(client.state, 'offline')
    assert.equal(client.nextRetryAt, clock.now() + 5000, 'the settle re-armed the next ladder step')

    // And the ladder keeps walking: the next fired attempt is a REAL new
    // handshake whose own failure re-arms 10s the ordinary way.
    relay.scenario.handshake = OFFLINE_502
    setUrl(`http://127.0.0.1:${relay.port}`)
    clock.advance(client.nextRetryAt - clock.now())
    await waitFor(() => handshakeHits(relay) === 3 && clock.pending === 1)
    assert.equal(client.state, 'offline')
    assert.equal(client.nextRetryAt, clock.now() + 10000, 'the ladder is alive again')
  } finally {
    await reset.close()
    await relay.stop()
  }
})

test('#56: a manual reconnect that joined an in-flight handshake re-arms the ladder too', async () => {
  const relay = await startFakeRelay()
  const reset = await startResetServer()
  const clock = fakeClock()
  const { client, setUrl } = makeClient(relay.port, { clock })
  const deadUrl = `http://127.0.0.1:${reset.port}`
  try {
    await client.connect()

    // Offline with the stalled handshake in flight, exactly like the test
    // above (A dies -> T1 fires -> handshake #2 stalls; B dies -> offline).
    setUrl(deadUrl)
    await assert.rejects(() => client.invoke('session', 'page', {}), (error) => error.code === 'offline')
    let killStalled = () => {}
    relay.scenario.handshake = (req, res) => {
      killStalled = () => { try { res.destroy() } catch {} }
      return undefined
    }
    setUrl(`http://127.0.0.1:${relay.port}`)
    clock.advance(1000)
    await waitFor(() => handshakeHits(relay) === 2)
    setUrl(deadUrl)
    await assert.rejects(() => client.invoke('session', 'page', {}), (error) => error.code === 'offline')

    // The user's 立即重连 cancels the armed wait and JOINS the stalled
    // handshake — its death must re-arm the ladder all the same.
    assert.equal(client.reconnect(), true)
    await sleep(30)
    assert.equal(handshakeHits(relay), 2, 'the manual reconnect joined the in-flight handshake')
    assert.equal(client.state, 'offline')
    killStalled()
    await waitFor(() => client.nextRetryAt !== null && clock.pending === 1)
    // reconnect() reset the ladder to step 1 (its cancelRetry zeroes the
    // attempt count) BEFORE joining — the settle arms the FIRST wait, the
    // documented "manual attempt, fresh ladder" semantics.
    assert.equal(client.nextRetryAt, clock.now() + 1000, 'the manual joiner\'s settle re-armed the ladder at step 1')
  } finally {
    await reset.close()
    await relay.stop()
  }
})

test('compat: matching fingerprints compare identical; differing groups are named', async () => {
  const relay = await startFakeRelay()
  try {
    relay.scenario.handshake = () => [200, {
      ok: true, relayProtocol: 1, serverId: 'abcd1234', serverName: '假服务器', dshVersion: '9.9.9-test',
      fingerprints: { session: 'aaa111', workspace: 'bbb222', events: 'ccc333' },
    }]
    const { client } = makeClient(relay.port, {
      computeOwnFingerprints: () => ({ session: 'aaa111', workspace: 'zzz999', events: 'ccc333' }),
    })
    assert.equal(client.compat, undefined, 'no verdict before the first handshake')
    await client.connect()
    assert.deepEqual(client.compat, { identical: ['events', 'session'], different: ['workspace'], unavailable: [] })
  } finally { await relay.stop() }
})

test('compat: an own-compute failure degrades every group to unavailable, never different', async () => {
  const relay = await startFakeRelay()
  try {
    const { client } = makeClient(relay.port, {
      computeOwnFingerprints: () => { throw new Error('registry exploded') },
    })
    await client.connect()
    assert.deepEqual(client.compat, { identical: [], different: [], unavailable: ['algo'] })
  } finally { await relay.stop() }
})

test('compat: absent computeOwnFingerprints keeps compat undefined', async () => {
  const relay = await startFakeRelay()
  try {
    const { client } = makeClient(relay.port)
    await client.connect()
    assert.equal(client.compat, undefined)
    assert.equal(client.state, 'online')
  } finally { await relay.stop() }
})

test('compat: a verdict change rides the next handshake\u2019s state notification', async () => {
  const relay = await startFakeRelay()
  try {
    let serverFingerprints = { session: 'aaa111' }
    relay.scenario.handshake = () => [200, {
      ok: true, relayProtocol: 1, serverId: 'abcd1234', serverName: '假服务器', dshVersion: '9.9.9-test',
      fingerprints: serverFingerprints,
    }]
    const { client } = makeClient(relay.port, { computeOwnFingerprints: () => ({ session: 'aaa111' }) })
    const events = []
    client.subscribe((s) => events.push(s))
    await client.connect()
    assert.deepEqual(client.compat, { identical: ['session'], different: [], unavailable: [] })
    assert.deepEqual(events, ['connecting', 'online'])
    // The server upgraded its interface: the next handshake flips the
    // verdict, stored BEFORE the online transition so the woken subscribers
    // read the fresh verdict off the getter.
    serverFingerprints = { session: 'fff999' }
    await client.connect()
    assert.deepEqual(client.compat, { identical: [], different: ['session'], unavailable: [] })
    assert.equal(client.state, 'online')
    assert.deepEqual(events, ['connecting', 'online', 'connecting', 'online'])
  } finally { await relay.stop() }
})

test('compat: unpairing and revocation clear the verdict (T42-fix)', async () => {
  const relay = await startFakeRelay()
  try {
    const holder = makeClient(relay.port, { computeOwnFingerprints: () => ({ algo: 'sha256' }) })
    await holder.client.connect()
    assert.deepEqual(holder.client.compat?.identical, ['algo'])
    holder.setToken('')
    holder.client.credentialsChanged()
    assert.equal(holder.client.state, 'unpaired')
    assert.equal(holder.client.compat, undefined, 'the verdict described the OLD server — it goes with the link')

    // Revocation path: the same server later walls the token.
    const revoker = makeClient(relay.port, { computeOwnFingerprints: () => ({ algo: 'sha256' }) })
    await revoker.client.connect()
    assert.deepEqual(revoker.client.compat?.identical, ['algo'])
    relay.scenario.handshake = () => [401, { ok: false, reason: 'unpaired' }]
    await assert.rejects(() => revoker.client.connect(), (error) => error instanceof RelayError && error.code === 'revoked')
    assert.equal(revoker.client.state, 'revoked')
    assert.equal(revoker.client.compat, undefined, 'revocation is the same "this server is gone" wall')
  } finally { await relay.stop() }
})

test('compat: a credential change clears the verdict even while online (T23b2-fix3)', async () => {
  const relay = await startFakeRelay()
  try {
    const { client, setToken } = makeClient(relay.port, { computeOwnFingerprints: () => ({ algo: 'sha256' }) })
    await client.connect()
    assert.deepEqual(client.compat?.identical, ['algo'])
    assert.equal(client.state, 'online')
    // Unchanged credentials are a no-op — the verdict was earned by exactly
    // these values and stays.
    client.credentialsChanged()
    assert.deepEqual(client.compat?.identical, ['algo'])
    // A re-pair with a NEW token: the verdict described the OLD credentials.
    // It must vanish the moment the change is committed — there is a window
    // before the follow-up handshake repopulates it — and the fresh verdict
    // comes from that handshake.
    setToken('tok-2')
    client.credentialsChanged()
    assert.equal(client.compat, undefined, 'the verdict goes with the credentials it was earned with')
    await waitFor(() => client.state === 'online', 3000)
    assert.deepEqual(client.compat?.identical, ['algo'], 'the new handshake earned a fresh verdict')
  } finally { await relay.stop() }
})

test('T34 unshare: the original sessionId rides POST relay/v1/unshare with the bearer token; success resolves', async () => {
  const relay = await startFakeRelay()
  try {
    const { client } = makeClient(relay.port)
    await client.connect()
    await client.unshare('session-a')
    const seen = relay.seen.filter((call) => call.url === UNSHARE)
    assert.equal(seen.length, 1)
    assert.deepEqual(seen[0].body, { sessionId: 'session-a' })
    assert.equal(seen[0].headers.authorization, 'Bearer tok-1')
    assert.equal(client.state, 'online')
  } finally { await relay.stop() }
})

test('T34 unshare: a refusal throws its code and never moves the state; unconfigured throws unpaired offline', async () => {
  const relay = await startFakeRelay()
  relay.scenario.unshare = () => [403, { ok: false, error: { code: 'not-shared' } }]
  try {
    const { client } = makeClient(relay.port)
    await client.connect()
    await assert.rejects(client.unshare('session-gone'), (error) => error instanceof RelayError && error.code === 'not-shared')
    assert.equal(client.state, 'online', 'a per-call refusal is not a link fact')

    const { client: bare } = makeClient(relay.port, { token: '' })
    await assert.rejects(bare.unshare('session-a'), (error) => error instanceof RelayError && error.code === 'unpaired')
    assert.equal(bare.state, 'unpaired')
  } finally { await relay.stop() }
})

test('T34 stream: the error line carries the structured reason on RelayError (and stays absent without one)', async () => {
  const relay = await startFakeRelay()
  relay.scenario.stream = (req, res) => {
    res.writeHead(200, { 'content-type': 'application/x-ndjson' })
    res.write('{"type":"error","error":{"code":"unshared","message":"closed","reason":"idle"}}\n')
  }
  try {
    const { client } = makeClient(relay.port)
    await client.connect()
    const { error } = await collect(client.openStream('session', 'follow', {}))
    assert.ok(error instanceof RelayError)
    assert.equal(error.code, 'unshared')
    assert.equal(error.reason, 'idle', 'the structured close reason survived the line parser')

    relay.scenario.stream = (req, res) => {
      res.writeHead(200, { 'content-type': 'application/x-ndjson' })
      res.end('{"type":"error","error":{"code":"unshared","message":"closed"}}\n')
    }
    const again = await collect(client.openStream('session', 'follow', {}))
    assert.equal(again.error.code, 'unshared')
    assert.equal(again.error.reason, undefined, 'an older server frame without a reason stays undefined')

    relay.scenario.stream = (req, res) => {
      res.writeHead(200, { 'content-type': 'application/x-ndjson' })
      res.end('{"type":"error","error":{"code":"internal","message":"x","reason":42}}\n')
    }
    const junk = await collect(client.openStream('session', 'follow', {}))
    assert.equal(junk.error.code, 'internal')
    assert.equal(junk.error.reason, undefined, 'a non-string reason is dropped')
  } finally { await relay.stop() }
})

test('T59 handshake: the server\'s record of this device rides the reply when sent', async () => {
  const relay = await startFakeRelay()
  try {
    relay.scenario.handshake = () => [200, { ok: true, relayProtocol: 1, serverId: 'abcd1234', serverName: '假服务器', dshVersion: '9.9.9-test', fingerprints: {}, deviceName: '书房的台式机' }]
    const { client } = makeClient(relay.port)
    const info = await client.connect()
    assert.equal(info.deviceName, '书房的台式机')
    assert.equal(client.handshakeInfo.deviceName, '书房的台式机')

    // An older server omits the field: the client keeps what it has — here,
    // nothing at all.
    const bare = await startFakeRelay()
    try {
      const { client: bareClient } = makeClient(bare.port)
      const bareInfo = await bareClient.connect()
      assert.equal('deviceName' in bareInfo, false, 'no field, no value')
    } finally { await bare.stop() }
  } finally { await relay.stop() }
})

test('T59 stream: a ping carrying names updates the handshake and notifies — state unmoved', async () => {
  const relay = await startFakeRelay()
  try {
    const { client } = makeClient(relay.port)
    await client.connect()
    const states = []
    let notifications = 0
    client.subscribe((s) => { notifications += 1; states.push(s) })
    // The heartbeat names, as the real server composes them per tick.
    relay.scenario.stream = (req, res) => {
      res.writeHead(200, { 'content-type': 'application/x-ndjson' })
      res.write('{"type":"ping","serverName":"新服务端名","deviceName":"新设备名"}\n')
      res.end()
    }
    const iterator = client.openStream('session', 'follow', {})
    const first = await iterator.next()
    assert.equal(first.done, true, 'the one-shot stream ends after its ping')
    await waitFor(() => client.handshakeInfo.serverName === '新服务端名')
    assert.equal(client.handshakeInfo.deviceName, '新设备名')
    assert.ok(notifications >= 1, 'the identity change woke the subscribers')
    assert.ok(states.every((s) => s === 'online'), `no state movement — got ${states.join(',')}`)
    assert.equal(client.state, 'online')
  } finally { await relay.stop() }
})

test('T59 stream: an old-format bare ping neither errors nor notifies', async () => {
  const relay = await startFakeRelay()
  try {
    const { client } = makeClient(relay.port)
    await client.connect()
    let notifications = 0
    client.subscribe(() => { notifications += 1 })
    relay.scenario.stream = (req, res) => {
      res.writeHead(200, { 'content-type': 'application/x-ndjson' })
      res.write('{"type":"ping"}\n')
      res.end()
    }
    const iterator = client.openStream('session', 'follow', {})
    const next = await iterator.next()
    assert.equal(next.done, true)
    await sleep(30)
    assert.equal(notifications, 0, 'a bare ping carries nothing worth announcing')
    assert.equal(client.state, 'online')
    assert.equal(client.handshakeInfo.serverName, '假服务器')
  } finally { await relay.stop() }
})

test('T59 queueDeviceName: online push, same-name no-op, offline queued for the first connect', async () => {
  // ONLINE, name differs: exactly one endpoint call carrying the name; the
  // local handshake record follows the confirmed answer.
  const relay = await startFakeRelay()
  try {
    const { client } = makeClient(relay.port)
    await client.connect()
    client.queueDeviceName('书房的新名字')
    await waitFor(() => relay.seen.some((hit) => hit.url === DEVICE_NAME))
    const push = relay.seen.find((hit) => hit.url === DEVICE_NAME)
    assert.deepEqual(push.body, { name: '书房的新名字' })
    assert.equal(push.headers.authorization, 'Bearer tok-1')
    await waitFor(() => client.handshakeInfo.deviceName === '书房的新名字')
    assert.equal(client.handshakeInfo.deviceName, '书房的新名字', 'the confirmed answer landed locally')
    const pushes = () => relay.seen.filter((hit) => hit.url === DEVICE_NAME).length

    // The same name again (the settings page's own write echoing back): a
    // no-op BY CONTRACT — this is the anti-bounce rule.
    client.queueDeviceName('书房的新名字')
    await sleep(40)
    assert.equal(pushes(), 1, 'an equal name never travels')

    // OFFLINE: the name queues, and the first successful connect flushes it.
    relay.scenario.deviceName = () => [200, { ok: true, name: '离线改名' }]
    relay.scenario.invoke = () => [502, { ok: false }]
    await assert.rejects(() => client.invoke('session', 'page', {}))
    await waitFor(() => client.state === 'offline')
    client.queueDeviceName('离线改名')
    await sleep(20)
    assert.equal(pushes(), 1, 'offline queues only')
    relay.scenario.handshake = HANDSHAKE_OK
    relay.scenario.handshake = () => [200, { ok: true, relayProtocol: 1, serverId: 'abcd1234', serverName: '假服务器', dshVersion: '9.9.9-test', fingerprints: {}, deviceName: '书房的新名字' }]
    await client.connect()
    await waitForCondition(() => pushes() === 2, { timeoutMs: 2000, label: 'queued offline rename push' })
    assert.deepEqual(relay.seen.filter((hit) => hit.url === DEVICE_NAME).at(-1).body, { name: '离线改名' }, 'the queued rename went out after the handshake')
    await waitForCondition(() => client.handshakeInfo.deviceName === '离线改名', { timeoutMs: 2000, label: 'local handshakeInfo.deviceName updated after offline rename' })

    // A queued name EQUAL to the server's record is dropped, not pushed:
    // the flush above left '离线改名' as the table's record, so queuing it
    // again is the echo — while the OLD name would legitimately travel (the
    // user actively saved it).
    client.queueDeviceName('离线改名')
    await sleep(40)
    assert.equal(pushes(), 2, 'a name the server already records is the echo, not a push')
    client.queueDeviceName('书房的新名字')
    await waitFor(() => pushes() === 3)
    assert.deepEqual(relay.seen.filter((hit) => hit.url === DEVICE_NAME).at(-1).body, { name: '书房的新名字' }, 'an actively saved rename travels, even back to an older value')
  } finally { await relay.stop() }
})

test('T59: a pushed rename outranks the stale stream heartbeat until the server confirms', async () => {
  const relay = await startFakeRelay()
  try {
    const { client } = makeClient(relay.port)
    relay.scenario.stream = (req, res) => {
      // The stream opened BEFORE the rename: its heartbeats still carry the
      // old marking header, and so the old name — indefinitely.
      res.writeHead(200, { 'content-type': 'application/x-ndjson' })
      res.write('{"type":"ping","serverName":"假服务器","deviceName":"旧名"}\n')
      res.end()
    }
    await client.connect()
    const iterator = client.openStream('session', 'follow', {})
    await iterator.next()
    client.queueDeviceName('新名')
    await waitFor(() => relay.seen.some((hit) => hit.url === DEVICE_NAME))
    await waitFor(() => client.handshakeInfo.deviceName === '新名')
    // Let the stale ping land now that the local record is authoritative.
    await sleep(40)
    assert.equal(client.handshakeInfo.deviceName, '新名', 'the old heartbeat did NOT pull the name back — no overwrite loop')
    assert.equal(client.state, 'online')

    // The next server confirmation retires the authority: a handshake that
    // answers the new name keeps it (and a different one would win).
    relay.scenario.stream = undefined
    relay.scenario.handshake = () => [200, { ok: true, relayProtocol: 1, serverId: 'abcd1234', serverName: '假服务器', dshVersion: '9.9.9-test', fingerprints: {}, deviceName: '新名' }]
    await client.connect()
    assert.equal(client.handshakeInfo.deviceName, '新名')
    // Authority retired: a stale heartbeat WOULD win now — proving the flag
    // really cleared by pushing nothing and bouncing a differing ping back.
    relay.scenario.stream = (req, res) => {
      res.writeHead(200, { 'content-type': 'application/x-ndjson' })
      res.write('{"type":"ping","serverName":"假服务器","deviceName":"服务端另一改"}\n')
      res.end()
    }
    const it2 = client.openStream('session', 'follow', {})
    await it2.next()
    await waitFor(() => client.handshakeInfo.deviceName === '服务端另一改')
  } finally { await relay.stop() }
})

test('T59: the periodic info refresh re-handshakes while online and folds the fresh names', async () => {
  const clock = fakeClock()
  const relay = await startFakeRelay()
  try {
    const { client } = makeClient(relay.port, { clock, infoRefreshMs: 30_000 })
    const handshakeBodies = () => relay.seen.filter((hit) => hit.url === HANDSHAKE).length
    await client.connect()
    assert.equal(handshakeBodies(), 1)
    // Advance past INFO_REFRESH_MS: the armed tick fires, one quiet
    // handshake goes out, and the fresh names land.
    relay.scenario.handshake = () => [200, { ok: true, relayProtocol: 1, serverId: 'abcd1234', serverName: '改名后的服务端', dshVersion: '9.9.9-test', fingerprints: {}, deviceName: '服务端改的名' }]
    clock.advance(30_000)
    await waitFor(() => handshakeBodies() === 2)
    await waitFor(() => client.handshakeInfo.serverName === '改名后的服务端' && client.handshakeInfo.deviceName === '服务端改的名')
    assert.equal(client.state, 'online', 'the refresh never leaves online')

    // And the ladder keeps re-arming while online.
    await waitFor(() => clock.pending > 0)
    relay.scenario.handshake = () => [200, { ok: true, relayProtocol: 1, serverId: 'abcd1234', serverName: '再改', dshVersion: '9.9.9-test', fingerprints: {}, deviceName: '再改的设备名' }]
    clock.advance(30_000)
    await waitFor(() => handshakeBodies() === 3)
    await waitFor(() => client.handshakeInfo.serverName === '再改')
  } finally { await relay.stop() }
})

test('PB-2: the info refresh folds a changed plugins table — a consent flip needs no reconnect', async () => {
  const clock = fakeClock()
  const relay = await startFakeRelay()
  try {
    const { client } = makeClient(relay.port, { clock, infoRefreshMs: 30_000 })
    const handshakeBodies = () => relay.seen.filter((hit) => hit.url === HANDSHAKE).length
    // The server grants NO consent at pairing time.
    relay.scenario.handshake = () => [200, {
      ok: true, relayProtocol: 1, serverId: 'abcd1234', serverName: '假服务器', dshVersion: '9.9.9-test', fingerprints: {},
      plugins: { 'some-panel': { version: '1.0.0', digest: 'digest-a', serverScopeConsent: false } },
    }]
    await client.connect()
    assert.deepEqual(client.handshakeInfo.plugins, { 'some-panel': { version: '1.0.0', digest: 'digest-a', serverScopeConsent: false } })

    // The server owner flips the consent; the QUIET refresh (no reconnect)
    // carries the new table in.
    relay.scenario.handshake = () => [200, {
      ok: true, relayProtocol: 1, serverId: 'abcd1234', serverName: '假服务器', dshVersion: '9.9.9-test', fingerprints: {},
      plugins: { 'some-panel': { version: '1.0.0', digest: 'digest-a', serverScopeConsent: true } },
    }]
    clock.advance(30_000)
    await waitFor(() => handshakeBodies() === 2)
    await waitFor(() => client.handshakeInfo.plugins?.['some-panel']?.serverScopeConsent === true)
    assert.equal(client.state, 'online', 'the refresh never leaves online')

    // A refresh answer WITHOUT the field (a server that stopped speaking it)
    // keeps the stored table — never silently downgraded to nothing.
    await waitFor(() => clock.pending > 0)
    relay.scenario.handshake = () => [200, { ok: true, relayProtocol: 1, serverId: 'abcd1234', serverName: '假服务器', dshVersion: '9.9.9-test', fingerprints: {} }]
    clock.advance(30_000)
    await waitFor(() => handshakeBodies() === 3 && clock.pending > 0)
    assert.deepEqual(client.handshakeInfo.plugins, { 'some-panel': { version: '1.0.0', digest: 'digest-a', serverScopeConsent: true } }, 'the stored table survives a field-less refresh')
  } finally { await relay.stop() }
})

test('PB-2-fix: an UNCHANGED plugins table refreshes silently — no notify, same object; only real content wakes listeners', async () => {
  const clock = fakeClock()
  const relay = await startFakeRelay()
  try {
    const { client } = makeClient(relay.port, { clock, infoRefreshMs: 30_000 })
    const handshakeBodies = () => relay.seen.filter((hit) => hit.url === HANDSHAKE).length
    relay.scenario.handshake = () => [200, {
      ok: true, relayProtocol: 1, serverId: 'abcd1234', serverName: '假服务器', dshVersion: '9.9.9-test', fingerprints: {},
      plugins: { 'some-panel': { version: '1.0.0', digest: 'digest-a', serverScopeConsent: false } },
    }]
    await client.connect()
    let notifications = 0
    client.subscribe(() => { notifications += 1 })
    const tableBefore = client.handshakeInfo.plugins

    // The SAME table comes back as a FRESH JSON literal (the wire parses a
    // new object every time — reference equality would flag it) with its key
    // in a different insertion order, names and deviceName untouched. The
    // refresh must run, keep the OLD object, and wake NO listener: a
    // woke-on-every-tick subscriber is the interceptor's catalog listener
    // re-pulling `session/modelCatalog` every 30s for nothing (PB-2-fix).
    relay.scenario.handshake = () => [200, {
      ok: true, relayProtocol: 1, serverId: 'abcd1234', serverName: '假服务器', dshVersion: '9.9.9-test', fingerprints: {},
      plugins: { 'some-panel': { serverScopeConsent: false, digest: 'digest-a', version: '1.0.0' } },
    }]
    clock.advance(30_000)
    await waitFor(() => handshakeBodies() === 2 && clock.pending > 0, 3000)
    assert.equal(notifications, 0, 'an unchanged table never wakes a subscriber')
    assert.equal(client.handshakeInfo.plugins, tableBefore, 'the previous object is kept — identity is the nothing-moved proof')

    // Real content change (the consent flips): the table swaps and exactly
    // one notification goes out.
    relay.scenario.handshake = () => [200, {
      ok: true, relayProtocol: 1, serverId: 'abcd1234', serverName: '假服务器', dshVersion: '9.9.9-test', fingerprints: {},
      plugins: { 'some-panel': { version: '1.0.0', digest: 'digest-a', serverScopeConsent: true } },
    }]
    clock.advance(30_000)
    await waitFor(() => handshakeBodies() === 3 && clock.pending > 0, 3000)
    assert.equal(notifications, 1, 'a real table change wakes the subscriber once')
    assert.equal(client.handshakeInfo.plugins['some-panel'].serverScopeConsent, true)
  } finally { await relay.stop() }
})

test('T59-fix: volatileUpdateTouchesServerName picks the device field out of the announcement', () => {
  assert.equal(volatileUpdateTouchesServerName([['idleHours'], ['lang']]), false, 'an unrelated knob never queues a push')
  assert.equal(volatileUpdateTouchesServerName([['serverName']]), true)
  assert.equal(volatileUpdateTouchesServerName([['idleHours'], ['serverName']]), true, 'a batch containing the field counts')
  assert.equal(volatileUpdateTouchesServerName([['serverName', 'nested']]), true, 'the first path segment decides')
  assert.equal(volatileUpdateTouchesServerName([['servername']]), false, 'the exact field only')
  assert.equal(volatileUpdateTouchesServerName([]), false)
  assert.equal(volatileUpdateTouchesServerName(undefined), false, 'a shapeless announcement pushes nothing')
})

test('T59-fix: deviceNameSyncing covers the queued AND the in-flight push', async () => {
  const relay = await startFakeRelay()
  try {
    const { client } = makeClient(relay.port)
    // Offline: the name queues → syncing.
    client.queueDeviceName('排队名')
    assert.equal(client.deviceNameSyncing, true, 'a queued rename counts')
    await client.connect()
    // The online flush pushes it (default scenario answers OK at once).
    await waitFor(() => client.deviceNameSyncing === false)
    assert.equal(client.handshakeInfo.deviceName, '排队名')

    // In flight: the endpoint holds the request open.
    let pushRes
    relay.scenario.deviceName = (req, res) => { pushRes = res; return undefined }
    client.queueDeviceName('在途名')
    await waitFor(() => pushRes !== undefined)
    assert.equal(client.deviceNameSyncing, true, 'an in-flight push counts')
    sendJson(pushRes, 200, { ok: true, name: '在途名' })
    await waitFor(() => client.deviceNameSyncing === false)
    assert.equal(client.handshakeInfo.deviceName, '在途名')
  } finally { await relay.stop() }
})

test('T59-fix: an info refresh overlapping a push drops the answer\'s deviceName and keeps the authority', async () => {
  const clock = fakeClock()
  const relay = await startFakeRelay()
  try {
    const { client } = makeClient(relay.port, { clock, infoRefreshMs: 30_000 })
    relay.scenario.handshake = () => [200, { ok: true, relayProtocol: 1, serverId: 'abcd1234', serverName: '假服务器', dshVersion: '9.9.9-test', fingerprints: {}, deviceName: 'A' }]
    await client.connect()
    assert.equal(client.handshakeInfo.deviceName, 'A')

    // The push hangs in flight; the periodic refresh fires UNDER it.
    let pushRes
    relay.scenario.deviceName = (req, res) => { pushRes = res; return undefined }
    client.queueDeviceName('B')
    await waitFor(() => pushRes !== undefined)
    relay.scenario.handshake = () => [200, { ok: true, relayProtocol: 1, serverId: 'abcd1234', serverName: '改名的服务端', dshVersion: '9.9.9-test', fingerprints: {}, deviceName: 'OLD' }]
    clock.advance(30_000)
    await waitFor(() => client.handshakeInfo.serverName === '改名的服务端', 2000)
    // The refresh's deviceName PREDATES the push — dropped.
    assert.equal(client.handshakeInfo.deviceName, 'A', 'the overlapping answer did not land')

    // The push settles: the fresh name wins.
    sendJson(pushRes, 200, { ok: true, name: 'B' })
    await waitFor(() => client.handshakeInfo.deviceName === 'B')

    // The authority survives stale pings until a CLEAN refresh confirms.
    relay.scenario.stream = (req, res) => {
      res.writeHead(200, { 'content-type': 'application/x-ndjson' })
      res.write('{"type":"ping","serverName":"改名的服务端","deviceName":"A"}\n')
      res.end()
    }
    const iterator = client.openStream('session', 'follow', {})
    await iterator.next()
    await sleep(30)
    assert.equal(client.handshakeInfo.deviceName, 'B', 'the stale heartbeat did not pull the name back')
    // A clean refresh (no push overlap) retires the authority.
    const handshakes = () => relay.seen.filter((hit) => hit.url === HANDSHAKE).length
    // The gateway's table now records the pushed name: the next CLEAN
    // refresh confirms it and retires the local authority.
    await waitFor(() => clock.pending > 0)
    relay.scenario.handshake = () => [200, { ok: true, relayProtocol: 1, serverId: 'abcd1234', serverName: '改名的服务端', dshVersion: '9.9.9-test', fingerprints: {}, deviceName: 'B' }]
    relay.scenario.stream = undefined
    clock.advance(30_000)
    // connect + the overlap refresh + this tick = three handshakes, the
    // re-armed ladder alive behind them.
    await waitFor(() => handshakes() === 3 && clock.pending > 0, 2000)
    assert.equal(client.handshakeInfo.deviceName, 'B', 'the clean refresh confirms the pushed name')

    // Prove the clean refresh actually retired deviceNameAuthoritative: a
    // subsequent heartbeat carrying a new deviceName must now take effect.
    relay.scenario.stream = (req, res) => {
      res.writeHead(200, { 'content-type': 'application/x-ndjson' })
      res.write('{"type":"ping","serverName":"改名的服务端","deviceName":"C"}\n')
      res.end()
    }
    const afterClean = client.openStream('session', 'follow', {})
    await afterClean.next()
    await waitFor(() => client.handshakeInfo.deviceName === 'C', 2000)
    assert.equal(client.handshakeInfo.deviceName, 'C', 'heartbeat deviceName takes effect once clean refresh retires local authority')
  } finally { await relay.stop() }
})

test('T59-fix: a re-pair during an in-flight push voids the answer', async () => {
  const relay = await startFakeRelay()
  try {
    const { client, setToken } = makeClient(relay.port)
    relay.scenario.handshake = () => [200, { ok: true, relayProtocol: 1, serverId: 'abcd1234', serverName: '假服务器', dshVersion: '9.9.9-test', fingerprints: {}, deviceName: 'A' }]
    await client.connect()
    let pushRes
    relay.scenario.deviceName = (req, res) => { pushRes = res; return undefined }
    client.queueDeviceName('新名')
    await waitFor(() => pushRes !== undefined)
    // Re-pair to (nominally) another server while the push hangs: the
    // credential digest moves.
    setToken('tok-2')
    client.credentialsChanged()
    await waitFor(() => relay.seen.filter((hit) => hit.url === HANDSHAKE).length >= 2, 2000)
    sendJson(pushRes, 200, { ok: true, name: '新名' })
    await sleep(30)
    assert.equal(client.handshakeInfo.deviceName, 'A', 'the answer about the OLD server never landed')
    assert.equal(client.state, 'online')
  } finally { await relay.stop() }
})

test('T59-fix: refreshInfo moves ONLY the two names — serverId, version and fingerprints stand', async () => {
  const clock = fakeClock()
  const relay = await startFakeRelay()
  try {
    const { client } = makeClient(relay.port, { clock, infoRefreshMs: 30_000 })
    await client.connect()
    relay.scenario.handshake = () => [200, { ok: true, relayProtocol: 1, serverId: 'ffffffff', serverName: '新服务端名', dshVersion: '0.0.0-other', fingerprints: { different: 'map' }, deviceName: 'B' }]
    clock.advance(30_000)
    await waitFor(() => client.handshakeInfo.serverName === '新服务端名', 2000)
    assert.equal(client.handshakeInfo.deviceName, 'B')
    assert.equal(client.handshakeInfo.serverId, 'abcd1234', 'the quiet refresh never touches the server identity')
    assert.equal(client.handshakeInfo.dshVersion, '9.9.9-test')
    assert.deepEqual(client.handshakeInfo.fingerprints, { algo: 'sha256' }, 'compat inputs belong to the real handshake')
  } finally { await relay.stop() }
})

test('T59-fix2: a FAILED push with the link still up retries on the refresh cadence', async () => {
  const clock = fakeClock()
  const relay = await startFakeRelay()
  try {
    let deviceNameCompleted = 0
    const fetchImpl = async (url, init) => {
      const response = await fetch(url, init)
      if (new URL(String(url)).pathname === DEVICE_NAME) {
        Promise.resolve().then(() => Promise.resolve()).then(() => {
          deviceNameCompleted += 1
        })
      }
      return response
    }
    const { client } = makeClient(relay.port, { clock, infoRefreshMs: 30_000, fetchImpl })
    await client.connect()
    // The push draws a 500: the name queues, the link stays up, and with no
    // state transition coming the refresh cadence is the only way out.
    relay.scenario.deviceName = () => [500, { ok: false }]
    client.queueDeviceName('B')
    const pushes = () => relay.seen.filter((hit) => hit.url === DEVICE_NAME).length
    await waitFor(() => pushes() === 1 && deviceNameCompleted === 1 && clock.pending > 0)
    assert.equal(client.state, 'online')
    assert.equal(client.deviceNameSyncing, true, 'queued after the failure')

    // One refresh tick: the queued name retries (still 500).
    clock.advance(30_000)
    await waitFor(() => pushes() === 2 && deviceNameCompleted === 2 && clock.pending > 0)
    assert.equal(client.deviceNameSyncing, true, 'still queued after the second refusal')

    // The gateway recovers (the admin's problem went away): the next tick
    // lands the name and clears the syncing window.
    relay.scenario.deviceName = (req, res, body) => [200, { ok: true, name: body && typeof body.name === 'string' ? body.name : '' }]
    clock.advance(30_000)
    await waitFor(() => pushes() === 3)
    await waitFor(() => client.deviceNameSyncing === false)
    assert.equal(client.handshakeInfo.deviceName, 'B')
    assert.equal(client.state, 'online')
  } finally { await relay.stop() }
})

test('T59-fix2: a push whose connection dies MID-FLIGHT re-queues instead of dropping the name', async () => {
  const clock = fakeClock()
  const relay = await startFakeRelay()
  try {
    const { client } = makeClient(relay.port, { clock, infoRefreshMs: 30_000 })
    relay.scenario.handshake = () => [200, { ok: true, relayProtocol: 1, serverId: 'abcd1234', serverName: '假服务器', dshVersion: '9.9.9-test', fingerprints: {}, deviceName: 'A' }]
    await client.connect()
    // The push hangs in flight; the connection dies UNDER it.
    let pushRes
    relay.scenario.deviceName = (req, res) => { pushRes = res; return undefined }
    client.queueDeviceName('B')
    await waitFor(() => pushRes !== undefined)
    relay.scenario.invoke = () => [502, { ok: false }]
    await assert.rejects(() => client.invoke('session', 'page', {}))
    await waitFor(() => client.state === 'offline')

    // The answer arrives after the drop — and even though it says OK, the
    // world moved: the name re-queues (syncing stays true) instead of being
    // silently dropped with the dead connection.
    sendJson(pushRes, 200, { ok: true, name: 'B' })
    await sleep(30)
    assert.equal(client.deviceNameSyncing, true, 'the name waited in the queue')
    assert.notEqual(client.handshakeInfo.deviceName, 'B', 'never confirmed while offline')

    // Back online: the queued name pushes exactly once and confirms.
    relay.scenario.invoke = undefined
    relay.scenario.deviceName = (req, res, body) => [200, { ok: true, name: body && typeof body.name === 'string' ? body.name : '' }]
    const pushes = () => relay.seen.filter((hit) => hit.url === DEVICE_NAME).length
    await client.connect()
    await waitFor(() => pushes() === 2)
    await waitFor(() => client.deviceNameSyncing === false)
    assert.equal(client.handshakeInfo.deviceName, 'B')
    assert.equal(client.state, 'online')
  } finally { await relay.stop() }
})

test('T59-fix3: A->B->A with offline drop and invoke-based online recovery still pushes final A', async () => {
  let serverDeviceName = 'A'
  const pushedNames = []
  let resolvePushB
  let resolveRecoveryInvoke
  let invokeCount = 0
  let handshakeCount = 0

  const jsonResponse = (status, body) =>
    new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })

  const { client } = makeClient(1, {
    infoRefreshMs: 0,
    fetchImpl: async (url, init) => {
      const route = new URL(String(url)).pathname
      if (route === HANDSHAKE) {
        handshakeCount += 1
        return jsonResponse(200, {
          ok: true,
          relayProtocol: 1,
          serverId: 'abcd1234',
          serverName: '假服务器',
          dshVersion: '9.9.9-test',
          fingerprints: {},
          deviceName: serverDeviceName,
        })
      }
      if (route === DEVICE_NAME) {
        const body = JSON.parse(String(init.body))
        const name = body.name
        pushedNames.push(name)
        // Gateway persists the name immediately; hold the first push ('B') until offline.
        serverDeviceName = name
        if (pushedNames.length === 1) {
          return await new Promise((resolve) => {
            resolvePushB = () => resolve(jsonResponse(200, { ok: true, name }))
          })
        }
        return jsonResponse(200, { ok: true, name })
      }
      if (route === INVOKE) {
        invokeCount += 1
        if (invokeCount === 1) {
          // In-flight invoke that will succeed later and lift the client back online.
          return await new Promise((resolve) => {
            resolveRecoveryInvoke = () => resolve(jsonResponse(200, { ok: true, value: { ok: 1 } }))
          })
        }
        return jsonResponse(502, { ok: false })
      }
      return jsonResponse(404, { ok: false })
    },
  })

  try {
    await client.connect()
    assert.equal(client.handshakeInfo.deviceName, 'A')
    assert.equal(handshakeCount, 1)

    // Start pushing B, then revert to A while B is still in flight.
    client.queueDeviceName('B')
    await waitFor(() => resolvePushB !== undefined)
    client.queueDeviceName('A')
    assert.deepEqual(pushedNames, ['B'])
    assert.equal(serverDeviceName, 'B')

    // Stage an in-flight invoke, then drop offline via a 502 from another invoke.
    const recoveryInvoke = client.invoke('session', 'page', {})
    await waitFor(() => resolveRecoveryInvoke !== undefined)
    await assert.rejects(() => client.invoke('session', 'page', {}), (err) => err.code === 'offline')
    assert.equal(client.state, 'offline')

    // B's 200 response arrives while offline; A must remain pending.
    resolvePushB()
    await sleep(20)
    assert.equal(client.deviceNameSyncing, true)
    assert.equal(client.handshakeInfo.deviceName, 'A')

    // The in-flight invoke succeeds and restores online without a new handshake.
    resolveRecoveryInvoke()
    assert.deepEqual(await recoveryInvoke, { ok: 1 })
    assert.equal(client.state, 'online')
    assert.equal(handshakeCount, 1, 'recovered via normal invoke, not a new handshake')

    // The pending revert to A must be pushed so server and client both converge on A.
    await waitFor(() => pushedNames.length === 2)
    await waitFor(() => client.deviceNameSyncing === false)
    assert.deepEqual(pushedNames, ['B', 'A'])
    assert.equal(serverDeviceName, 'A')
    assert.equal(client.handshakeInfo.deviceName, 'A')

    // Refreshing from the server confirms A is persisted on the gateway too.
    client.refreshInfoNow()
    await waitFor(() => handshakeCount === 2)
    await sleep(20)
    assert.equal(client.handshakeInfo.deviceName, 'A')
  } finally {
    client.stop()
  }
})

/** A test-side uplink source shaped like the host's UplinkInbox: push() feeds
 * frames, end() finishes it, `returned` records a return() call — the pump's
 * release discipline is observable. The waiter is a SINGLE-SHOT handoff: one
 * parked next() consumes one wake, a second push while the pump is still
 * draining lands in the queue and satisfies the NEXT next() call directly. */
function makeUplinkSource() {
  const pending = []
  let waiter = null
  let ended = false
  let returned = false
  return {
    iterable: {
      [Symbol.asyncIterator]() {
        return {
          next: () => {
            if (pending.length > 0) return Promise.resolve({ value: pending.shift(), done: false })
            if (ended) return Promise.resolve({ value: undefined, done: true })
            return new Promise((resolve) => {
              waiter = () => {
                waiter = null
                if (pending.length > 0) resolve({ value: pending.shift(), done: false })
                else if (ended) resolve({ value: undefined, done: true })
              }
            })
          },
          return: () => {
            returned = true
            ended = true
            const w = waiter
            waiter = null
            w?.()
            return Promise.resolve({ value: undefined, done: true })
          },
        }
      },
    },
    push: (item) => { pending.push(item); const w = waiter; waiter = null; w?.() },
    end: () => { ended = true; const w = waiter; waiter = null; w?.() },
    get returned() { return returned },
  }
}

const uplinkHits = (relay) => relay.seen.filter((r) => r.url === STREAM_UPLINK)

test('TA-1 uplink: early frames survive, in-flight frames batch, seq counts 1,2,…, the source is released at the end', async () => {
  const relay = await startFakeRelay()
  // The stream answers the handshake line, then one frame, then keeps the
  // downstream open with pings. The server ends it once the client's end:true
  // has landed (what the real host does when the terminal detaches).
  let downstreamRes
  relay.scenario.stream = (req, res) => {
    downstreamRes = res
    res.writeHead(200, { 'content-type': 'application/x-ndjson' })
    res.write(JSON.stringify({ type: 'uplink', streamId: 'srv-stream-1' }) + '\n')
    res.write(JSON.stringify({ type: 'frame', frame: { type: 'snapshot' } }) + '\n')
    const timer = setInterval(() => { try { res.write('{"type":"ping"}\n') } catch { clearInterval(timer) } }, 30)
    res.on('close', () => { clearInterval(timer); try { res.destroy() } catch {} })
  }
  // The FIRST uplink post stalls 150ms in flight — the batching window.
  let firstUplink = true
  relay.scenario.streamUplink = (req, res, body) => {
    if (firstUplink) {
      firstUplink = false
      setTimeout(() => { if (!res.destroyed) sendJson(res, 200, { ok: true }) }, 150)
      return undefined
    }
    if (body && body.end === true) {
      // The end accepted → the server detaches the terminal: the downstream
      // gets its end line, and the pump's release discipline is observable.
      setTimeout(() => {
        if (!res.destroyed) sendJson(res, 200, { ok: true })
        try { downstreamRes.end('{"type":"end"}\n') } catch {}
      }, 10)
      return undefined
    }
    return [200, { ok: true }]
  }
  try {
    const { client } = makeClient(relay.port)
    await client.connect()
    const up = makeUplinkSource()
    // The early frame is pushed BEFORE the stream even opens: the pump is not
    // running yet, so this must survive in the host iterable until the pump
    // pulls it — never dropped, never sent twice.
    up.push({ type: 'write', data: 'early\n' })

    const collected = collect(client.openStream('terminal', 'attach', { agentId: 's', id: 'term-1' }, undefined, {
      uplink: up.iterable,
      uplinkWindow: { maxBytes: 4096, frameOverheadBytes: 24 },
    }))

    // The open request carries the duplex marker and the window verbatim.
    await waitFor(() => relay.seen.some((r) => r.url === STREAM))
    const openHit = relay.seen.find((r) => r.url === STREAM)
    assert.equal(openHit.body.uplink, true)
    assert.deepEqual(openHit.body.uplinkWindow, { maxBytes: 4096, frameOverheadBytes: 24 })

    // seq:1 = the early frame alone, sent as soon as the handshake named the id.
    await waitFor(() => uplinkHits(relay).length >= 1)
    assert.deepEqual(uplinkHits(relay)[0].body, { streamId: 'srv-stream-1', seq: 1, items: [{ type: 'write', data: 'early\n' }] })

    // While seq:1 is IN FLIGHT (the 150ms stall), two more frames arrive —
    // they must merge into ONE follow-up request, not race out in parallel.
    up.push({ type: 'write', data: 'a' })
    up.push({ type: 'write', data: 'b\n' })
    await waitFor(() => uplinkHits(relay).length >= 2)
    assert.deepEqual(uplinkHits(relay)[1].body, { streamId: 'srv-stream-1', seq: 2, items: [{ type: 'write', data: 'a' }, { type: 'write', data: 'b\n' }] })

    // Ending the source emits exactly one end frame, without items — the
    // server then closes the downstream (the scenario above).
    up.end()
    await waitFor(() => uplinkHits(relay).length >= 3)
    assert.deepEqual(uplinkHits(relay)[2].body, { streamId: 'srv-stream-1', seq: 3, end: true })
    assert.equal(uplinkHits(relay).length, 3, 'no duplicate end, no stray frames')

    const { frames, error } = await collected
    assert.equal(error, undefined, `the downstream ended cleanly through the uplink traffic: ${error}`)
    assert.deepEqual(frames, [{ type: 'snapshot' }])
    await waitFor(() => up.returned, 1000)
    assert.equal(up.returned, true, 'the pump released the host iterable (return() called)')
    assert.equal(client.state, 'online')
  } finally { await relay.stop() }
})

test('TA-1 uplink: a refused uplink post surfaces its code to the stream consumer', async () => {
  const relay = await startFakeRelay()
  relay.scenario.stream = (req, res) => {
    res.writeHead(200, { 'content-type': 'application/x-ndjson' })
    res.write(JSON.stringify({ type: 'uplink', streamId: 'srv-stream-2' }) + '\n')
    const timer = setInterval(() => { try { res.write('{"type":"ping"}\n') } catch { clearInterval(timer) } }, 30)
    res.on('close', () => { clearInterval(timer); try { res.destroy() } catch {} })
  }
  relay.scenario.streamUplink = () => [409, { ok: false, error: { code: 'out-of-order' } }]
  try {
    const { client } = makeClient(relay.port)
    await client.connect()
    const up = makeUplinkSource()
    up.push({ type: 'write', data: 'x' })
    const { frames, error } = await collect(client.openStream('terminal', 'attach', { agentId: 's', id: 'term-1' }, undefined, { uplink: up.iterable }))
    assert.deepEqual(frames, [], 'the downstream produced no frames before the uplink refusal')
    assert.ok(error instanceof RelayError, `expected the uplink RelayError, got: ${error}`)
    assert.equal(error.code, 'out-of-order', 'the uplink refusal IS the stream error the caller sees')
    assert.equal(client.state, 'online', 'a per-call uplink refusal does not judge the link')
    assert.equal(up.returned, true, 'the source was released on the failure path too')
  } finally { await relay.stop() }
})

test('TA-1 uplink: a one-direction stream still parses unknown lines silently and sends no uplink posts', async () => {
  const relay = await startFakeRelay()
  relay.scenario.stream = (req, res) => {
    res.writeHead(200, { 'content-type': 'application/x-ndjson' })
    // An OLD-style server would never send this line; a client that opened
    // without uplink must ignore it, not crash.
    res.write(JSON.stringify({ type: 'uplink', streamId: 'srv-stream-3' }) + '\n')
    res.end('{"type":"frame","frame":{"n":1}}\n{"type":"end"}\n')
  }
  try {
    const { client } = makeClient(relay.port)
    await client.connect()
    const { frames, error } = await collect(client.openStream('session', 'follow', {}))
    assert.equal(error, undefined)
    assert.deepEqual(frames, [{ n: 1 }])
    assert.equal(uplinkHits(relay).length, 0, 'no uplink posts without the duplex option')
    assert.equal(client.state, 'online')
  } finally { await relay.stop() }
})

test('peer virtual fetchImpl: pluginTunnelOpen and pluginTunnelClose use fetchImpl instead of global fetch and keep state online', async () => {
  const relay = await startFakeRelay()
  const TUNNEL_OPEN = '/_dsh/zen-remote/relay/v1/plugin-tunnel/open'
  const TUNNEL_CLOSE = '/_dsh/zen-remote/relay/v1/plugin-tunnel/close'
  let tunnelOpened = 0
  let tunnelClosed = 0
  const virtualServer = http.createServer((req, res) => {
    const route = String(req.url).split('?')[0]
    if (route === HANDSHAKE) {
      sendJson(res, 200, HANDSHAKE_OK()[1])
      return
    }
    if (route === TUNNEL_OPEN) {
      tunnelOpened += 1
      res.writeHead(200, { 'content-type': 'application/x-ndjson' })
      res.write(JSON.stringify({ type: 'open', tunnel: 'tun-peer-1' }) + '\n')
      res.write(JSON.stringify({ type: 'data', b64: Buffer.from('hello-ws').toString('base64') }) + '\n')
      res.end(JSON.stringify({ type: 'end' }) + '\n')
      return
    }
    if (route === TUNNEL_CLOSE) {
      tunnelClosed += 1
      sendJson(res, 200, { ok: true })
      return
    }
    sendJson(res, 404, { ok: false, error: { code: 'not-found' } })
  })
  await new Promise((r) => virtualServer.listen(0, '127.0.0.1', r))
  const vPort = virtualServer.address().port

  const states = []
  try {
    const client = createRelayClient({
      // Virtual peer hostname that fails OS DNS if global fetch() is called!
      getServerUrl: () => 'http://zr-peer-abcd1234.virtual',
      getToken: () => 'tok-peer',
      infoRefreshMs: 0,
      fetchImpl: (url, init) => {
        const rewritten = String(url).replace('http://zr-peer-abcd1234.virtual', `http://127.0.0.1:${vPort}`)
        return fetch(rewritten, init)
      },
    })
    client.subscribe((s) => states.push(s))
    await client.connect()
    assert.equal(client.state, 'online')
    states.length = 0

    const opened = await client.pluginTunnelOpen({
      plugin: 'dsh-better-sidebar',
      version: '1.0.0',
      digest: '0123456789abcdef',
      path: '/sidebar/ws/agent-opens',
      query: '?sessionId=s-1',
      wsHeaders: { 'sec-websocket-key': 'dGhlIHNhbXBsZSBub25jZQ==', 'sec-websocket-version': '13' },
    })
    assert.equal(opened.tunnel, 'tun-peer-1')
    const chunks = []
    for await (const bytes of opened.frames) {
      chunks.push(Buffer.from(bytes).toString('utf8'))
    }
    assert.deepEqual(chunks, ['hello-ws'])

    await client.pluginTunnelClose('tun-peer-1')
    assert.equal(tunnelOpened, 1)
    assert.equal(tunnelClosed, 1)
    assert.equal(client.state, 'online', 'virtual peer tunnel open/close must never flip client offline')
    assert.deepEqual(states, [], 'zero state transitions during virtual tunnel open/close')
  } finally {
    virtualServer.closeAllConnections()
    await new Promise((r) => virtualServer.close(r))
    await relay.stop()
  }
})

test('pluginTunnelOpen: caller abort before headers throws RelayError(aborted) without flipping client offline', async () => {
  const TUNNEL_OPEN = '/_dsh/zen-remote/relay/v1/plugin-tunnel/open'
  const stalledReqs = []
  const virtualServer = http.createServer((req, res) => {
    const route = String(req.url).split('?')[0]
    if (route === HANDSHAKE) {
      sendJson(res, 200, HANDSHAKE_OK()[1])
      return
    }
    if (route === TUNNEL_OPEN) {
      stalledReqs.push({ req, res })
      // Intentionally stall before writing response headers
      return
    }
    sendJson(res, 404, { ok: false, error: { code: 'not-found' } })
  })
  await new Promise((r) => virtualServer.listen(0, '127.0.0.1', r))
  const vPort = virtualServer.address().port

  const states = []
  try {
    const client = createRelayClient({
      getServerUrl: () => 'http://zr-peer-abcd1234.virtual',
      getToken: () => 'tok-peer',
      infoRefreshMs: 0,
      fetchImpl: (url, init) => {
        const rewritten = String(url).replace('http://zr-peer-abcd1234.virtual', `http://127.0.0.1:${vPort}`)
        return fetch(rewritten, init)
      },
    })
    client.subscribe((s) => states.push(s))
    await client.connect()
    states.length = 0

    const ac = new AbortController()
    const pending = client.pluginTunnelOpen(
      {
        plugin: 'dsh-better-sidebar',
        version: '1.0.0',
        digest: '0123456789abcdef',
        path: '/sidebar/ws/fs-watch',
        query: '?sessionId=s-1',
        wsHeaders: { 'sec-websocket-key': 'dGhlIHNhbXBsZSBub25jZQ==', 'sec-websocket-version': '13' },
      },
      ac.signal,
    )
    await waitFor(() => stalledReqs.length === 1)
    ac.abort()

    await assert.rejects(
      pending,
      (err) => err instanceof RelayError && err.code === 'aborted',
      'aborting pluginTunnelOpen must surface RelayError(aborted)',
    )
    assert.equal(client.state, 'online', 'caller abort on session switch must NOT mark RelayClient offline')
    assert.deepEqual(states, [])
  } finally {
    for (const s of stalledReqs) { try { s.res.destroy() } catch {} }
    virtualServer.closeAllConnections()
    await new Promise((r) => virtualServer.close(r))
  }
})

function startFakePingRelay(options = {}) {
  const state = {
    pingStatus: options.pingStatus ?? 200,
    pingCalls: 0,
    handshakeCalls: 0,
    rejectHandshake: options.rejectHandshake ?? false,
    pingDelayMs: options.pingDelayMs ?? 0,
  }
  const timers = new Set()
  const server = http.createServer((req, res) => {
    if (req.url === HANDSHAKE) {
      state.handshakeCalls += 1
      req.resume()
      req.on('end', () => {
        if (state.rejectHandshake) return sendJson(res, 503, { ok: false, error: { code: 'unavailable' } })
        const [status, body] = HANDSHAKE_OK()
        sendJson(res, status, body)
      })
      return
    }
    if (req.url === PING) {
      state.pingCalls += 1
      req.resume()
      const answer = () => {
        if (!res.destroyed && !res.writableEnded) {
          sendJson(res, state.pingStatus, state.pingStatus === 200 ? { ok: true } : { ok: false, error: { code: 'relay-unauthorized' } })
        }
      }
      if (state.pingDelayMs > 0) {
        const timer = setTimeout(() => { timers.delete(timer); answer() }, state.pingDelayMs)
        timers.add(timer)
      } else answer()
      return
    }
    req.resume()
    sendJson(res, 404, { ok: false, error: { code: 'not-found' } })
  })
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const port = server.address().port
      resolve({
        server,
        port,
        state,
        stop: () => new Promise((done) => {
          for (const t of timers) clearTimeout(t)
          server.closeAllConnections()
          server.close(done)
        }),
      })
    })
  })
}

test('probeHealth: one authenticated GET /ping, state untouched', async () => {
  const relay = await startFakePingRelay()
  const { client } = makeClient(relay.port)
  try {
    await client.connect()
    assert.equal(client.state, 'online')
    const before = client.state
    const ok = await client.probeHealth()
    assert.equal(ok, true, 'a 200 ping resolves true')
    assert.equal(relay.state.pingCalls, 1, 'exactly one ping round')
    assert.equal(client.state, before, 'a probe is a question — it must not move state')
  } finally {
    client.stop()
    await relay.stop()
  }
})

test('probeHealth: a refused ping resolves false and leaves state alone', async () => {
  const relay = await startFakePingRelay({ pingStatus: 401 })
  const { client } = makeClient(relay.port)
  try {
    await client.connect()
    const before = client.state
    const ok = await client.probeHealth()
    assert.equal(ok, false, 'a 401 ping resolves false')
    assert.equal(client.state, before, 'a refusal is about the call, not the link')
  } finally {
    client.stop()
    await relay.stop()
  }
})

test('probeHealth: concurrent calls share ONE round trip', async () => {
  const relay = await startFakePingRelay({ pingDelayMs: 40 })
  const { client } = makeClient(relay.port)
  try {
    await client.connect()
    const results = await Promise.all([client.probeHealth(), client.probeHealth(), client.probeHealth()])
    assert.deepEqual(results, [true, true, true], 'all callers get the same answer')
    assert.equal(relay.state.pingCalls, 1, 'the in-flight slot collapses the three calls')
  } finally {
    client.stop()
    await relay.stop()
  }
})

test('networkRestored: refused while online', async () => {
  const relay = await startFakePingRelay()
  const { client } = makeClient(relay.port)
  try {
    await client.connect()
    assert.equal(client.state, 'online')
    assert.equal(client.networkRestored(), false, 'only an offline client has anything to restore')
  } finally {
    client.stop()
    await relay.stop()
  }
})

test('networkRestored: fires from offline and lands online', async () => {
  const relay = await startFakePingRelay({ rejectHandshake: true })
  const { client } = makeClient(relay.port)
  try {
    await assert.rejects(() => client.connect())
    assert.equal(client.state, 'offline')
    assert.notEqual(client.nextRetryAt, null, 'offline arms the ladder')

    relay.state.rejectHandshake = false
    assert.equal(client.networkRestored(), true, 'the hint starts one attempt')
    await waitFor(() => client.state === 'online', 2000)
    assert.equal(client.state, 'online', 'the attempt lands online without waiting out the ladder')
    assert.equal(client.nextRetryAt, null, 'a success retires the armed retry')
  } finally {
    client.stop()
    await relay.stop()
  }
})

test('networkRestored: the anti-storm gap refuses an immediate second hint', async () => {
  const relay = await startFakePingRelay({ rejectHandshake: true })
  const { client } = makeClient(relay.port)
  try {
    await assert.rejects(() => client.connect())
    assert.equal(client.state, 'offline')

    assert.equal(client.networkRestored(), true, 'the first hint is honoured')
    await waitForCondition(
      () => relay.state.handshakeCalls >= 2 && client.state === 'offline',
      { timeoutMs: 2000, label: 'second rejected handshake to settle offline' },
    )
    assert.equal(client.state, 'offline')
    assert.equal(client.networkRestored(), false, 'a second hint inside the gap is refused')
  } finally {
    client.stop()
    await relay.stop()
  }
})

test('T1 streamLines: O(N) byte splitting decodes >2 MiB snapshot in 1100 B chunks with cross-chunk UTF-8 and CRLF', async () => {
  const repeated = '中文片段🔥-abcdefghijklmnopqrstuvwxyz0123456789-'
  const bigText = repeated.repeat(Math.ceil((2.2 * 1024 * 1024) / Buffer.byteLength(repeated, 'utf8')))
  const snapshotLine = JSON.stringify({ type: 'frame', frame: { type: 'snapshot', text: bigText } }) + '\r\n'
  const eventLine = JSON.stringify({ type: 'frame', frame: { type: 'event', seq: 2 } }) + '\n'
  const endLine = JSON.stringify({ type: 'end' }) + '\n'
  const fullBytes = Buffer.from(snapshotLine + eventLine + endLine, 'utf8')
  assert.ok(fullBytes.byteLength > 2 * 1024 * 1024)

  const seenHeaders = []
  const fetchImpl = async (url, init) => {
    const pathname = new URL(String(url)).pathname
    seenHeaders.push({ pathname, headers: init.headers })
    if (pathname.endsWith('/v1/handshake')) {
      return new Response(JSON.stringify(HANDSHAKE_OK()[1]), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    }
    const body = new ReadableStream({
      start(controller) {
        const CHUNK = 1100
        for (let offset = 0; offset < fullBytes.byteLength; offset += CHUNK) {
          controller.enqueue(fullBytes.subarray(offset, Math.min(offset + CHUNK, fullBytes.byteLength)))
        }
        controller.close()
      },
    })
    return new Response(body, {
      status: 200,
      headers: { 'content-type': 'application/x-ndjson; charset=utf-8' },
    })
  }

  const client = createRelayClient({
    getServerUrl: () => 'http://127.0.0.1:1',
    getToken: () => 'tok-t1',
    fetchImpl,
  })
  await client.connect()
  const { frames, error } = await collect(client.openStream('session', 'follow', {}))
  assert.equal(error, undefined)
  assert.equal(frames.length, 2)
  assert.equal(frames[0].type, 'snapshot')
  assert.equal(frames[0].text, bigText)
  assert.deepEqual(frames[1], { type: 'event', seq: 2 })
  assert.equal(seenHeaders[0].headers['x-zr-accept-encoding'], undefined, 'handshake keeps existing headers')
  assert.equal(seenHeaders[1].headers['x-zr-accept-encoding'], 'gzip', 'stream sends x-zr-accept-encoding: gzip')
})

test('T1 streamLines: line exceeding 64 MiB aborts stream with RelayError(line-too-large) without marking offline', async () => {
  const MAX_LINE = 64 * 1024 * 1024
  const oneMiB = Buffer.alloc(1024 * 1024, 0x61)
  const fetchImpl = async (url) => {
    const pathname = new URL(String(url)).pathname
    if (pathname.endsWith('/v1/handshake')) {
      return new Response(JSON.stringify(HANDSHAKE_OK()[1]), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    }
    let sent = 0
    const body = new ReadableStream({
      pull(controller) {
        if (sent < MAX_LINE) {
          controller.enqueue(oneMiB)
          sent += oneMiB.byteLength
        } else {
          controller.enqueue(Buffer.from('b'))
          controller.close()
        }
      },
    })
    return new Response(body, {
      status: 200,
      headers: { 'content-type': 'application/x-ndjson; charset=utf-8' },
    })
  }

  const client = createRelayClient({
    getServerUrl: () => 'http://127.0.0.1:1',
    getToken: () => 'tok-t1',
    fetchImpl,
  })
  await client.connect()
  assert.equal(client.state, 'online')
  const { frames, error } = await collect(client.openStream('session', 'follow', {}))
  assert.deepEqual(frames, [])
  assert.ok(error instanceof RelayError)
  assert.equal(error.code, 'line-too-large')
  assert.equal(client.state, 'online', 'oversized line must not flip client offline')
})

test('T1 streamLines: incremental delivery preserves valid data and end frames before oversized tails (one chunk and split reads)', async () => {
  const MAX_LINE = 64 * 1024 * 1024
  const validFrame = { type: 'event', seq: 1 }
  const validLine = Buffer.from(JSON.stringify({ type: 'frame', frame: validFrame }) + '\n', 'utf8')
  const endLine = Buffer.from(JSON.stringify({ type: 'end' }) + '\n', 'utf8')
  const oversizedTail = Buffer.alloc(MAX_LINE + 1, 0x61)
  const nlByte = Buffer.from('\n', 'utf8')

  const runControlled = async (chunks) => {
    let readIndex = 0
    let reads = 0
    let cancelled = false
    const fetchImpl = async (url) => {
      const pathname = new URL(String(url)).pathname
      if (pathname.endsWith('/v1/handshake')) {
        return new Response(JSON.stringify(HANDSHAKE_OK()[1]), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      }
      return {
        ok: true,
        status: 200,
        headers: new Headers({ 'content-type': 'application/x-ndjson; charset=utf-8' }),
        body: {
          getReader() {
            return {
              async read() {
                reads += 1
                if (readIndex >= chunks.length) return { done: true, value: undefined }
                const value = chunks[readIndex++]
                return { done: false, value }
              },
              async cancel() {
                cancelled = true
              },
            }
          },
        },
      }
    }

    const client = createRelayClient({
      getServerUrl: () => 'http://127.0.0.1:1',
      getToken: () => 'tok-t1-inc',
      fetchImpl,
    })
    await client.connect()
    assert.equal(client.state, 'online')
    const result = await collect(client.openStream('session', 'follow', {}))
    return { ...result, state: client.state, reads, cancelled }
  }

  // 1a. Valid data followed by an oversized line in ONE chunk
  const oneChunkDataThenOversized = await runControlled([Buffer.concat([validLine, oversizedTail])])
  assert.deepEqual(oneChunkDataThenOversized.frames, [validFrame])
  assert.ok(oneChunkDataThenOversized.error instanceof RelayError)
  assert.equal(oneChunkDataThenOversized.error.code, 'line-too-large')
  assert.equal(oneChunkDataThenOversized.state, 'online')
  assert.equal(oneChunkDataThenOversized.reads, 1)

  // 1b. Valid data followed by an oversized line SPLIT across reads
  const half = MAX_LINE / 2
  const splitDataThenOversized = await runControlled([
    validLine.subarray(0, 12),
    Buffer.concat([validLine.subarray(12), oversizedTail.subarray(0, 1024)]),
    oversizedTail.subarray(1024, half),
    oversizedTail.subarray(half),
  ])
  assert.deepEqual(splitDataThenOversized.frames, [validFrame])
  assert.ok(splitDataThenOversized.error instanceof RelayError)
  assert.equal(splitDataThenOversized.error.code, 'line-too-large')
  assert.equal(splitDataThenOversized.state, 'online')

  // 2a. Valid data followed by an end frame and an oversized tail in ONE chunk
  const oneChunkDataEndOversized = await runControlled([Buffer.concat([validLine, endLine, oversizedTail])])
  assert.deepEqual(oneChunkDataEndOversized.frames, [validFrame])
  assert.equal(oneChunkDataEndOversized.error, undefined)
  assert.equal(oneChunkDataEndOversized.state, 'online')
  assert.equal(oneChunkDataEndOversized.reads, 1)
  assert.equal(oneChunkDataEndOversized.cancelled, true)

  // 2b. Valid data followed by an end frame and an oversized tail SPLIT across reads
  const splitDataEndOversized = await runControlled([
    validLine.subarray(0, 10),
    Buffer.concat([validLine.subarray(10), endLine.subarray(0, 8)]),
    Buffer.concat([endLine.subarray(8), oversizedTail.subarray(0, 1024)]),
    oversizedTail.subarray(1024),
  ])
  assert.deepEqual(splitDataEndOversized.frames, [validFrame])
  assert.equal(splitDataEndOversized.error, undefined)
  assert.equal(splitDataEndOversized.state, 'online')
  assert.equal(splitDataEndOversized.reads, 3)
  assert.equal(splitDataEndOversized.cancelled, true)

  // 3a. Oversized line in ONE chunk (newline-terminated) enforces byte limit
  const oneChunkOversizedLine = await runControlled([Buffer.concat([oversizedTail, nlByte])])
  assert.deepEqual(oneChunkOversizedLine.frames, [])
  assert.ok(oneChunkOversizedLine.error instanceof RelayError)
  assert.equal(oneChunkOversizedLine.error.code, 'line-too-large')
  assert.equal(oneChunkOversizedLine.state, 'online')

  // 3b. Line crossing chunk boundaries enforces cumulative byte limit (both unterminated and newline-terminated)
  const splitOversizedUnterminated = await runControlled([
    oversizedTail.subarray(0, half),
    oversizedTail.subarray(half, MAX_LINE),
    oversizedTail.subarray(MAX_LINE),
  ])
  assert.deepEqual(splitOversizedUnterminated.frames, [])
  assert.ok(splitOversizedUnterminated.error instanceof RelayError)
  assert.equal(splitOversizedUnterminated.error.code, 'line-too-large')
  assert.equal(splitOversizedUnterminated.state, 'online')

  const splitOversizedTerminated = await runControlled([
    oversizedTail.subarray(0, half),
    oversizedTail.subarray(half, MAX_LINE),
    Buffer.concat([oversizedTail.subarray(MAX_LINE), nlByte]),
  ])
  assert.deepEqual(splitOversizedTerminated.frames, [])
  assert.ok(splitOversizedTerminated.error instanceof RelayError)
  assert.equal(splitOversizedTerminated.error.code, 'line-too-large')
  assert.equal(splitOversizedTerminated.state, 'online')
})

test('T1 invoke: sends x-zr-accept-encoding: gzip, gunzips response, and rejects gzip bomb without going offline', async () => {
  const largeValue = { items: Array.from({ length: 200 }, (_, i) => ({ id: i, text: 'payload-'.repeat(8) })) }
  const plainJson = JSON.stringify({ ok: true, value: largeValue })
  const gzipped = zlib.gzipSync(Buffer.from(plainJson, 'utf8'), { level: 1 })
  const bombGz = zlib.gzipSync(Buffer.alloc(65 * 1024 * 1024, 0x78), { level: 1 })

  let mode = 'valid-gz'
  let capturedInvokeHeaders
  const fetchImpl = async (url, init) => {
    const pathname = new URL(String(url)).pathname
    if (pathname.endsWith('/v1/handshake')) {
      return new Response(JSON.stringify(HANDSHAKE_OK()[1]), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    }
    capturedInvokeHeaders = init.headers
    if (mode === 'valid-gz') {
      return new Response(gzipped, {
        status: 200,
        headers: { 'content-type': 'application/octet-stream', 'x-zr-content-encoding': 'gzip' },
      })
    }
    if (mode === 'corrupt-gz') {
      return new Response(Buffer.from('not-a-gzip-stream'), {
        status: 200,
        headers: { 'content-type': 'application/octet-stream', 'x-zr-content-encoding': 'gzip' },
      })
    }
    return new Response(bombGz, {
      status: 200,
      headers: { 'content-type': 'application/octet-stream', 'x-zr-content-encoding': 'gzip' },
    })
  }

  const client = createRelayClient({
    getServerUrl: () => 'http://127.0.0.1:1',
    getToken: () => 'tok-t1',
    fetchImpl,
  })
  await client.connect()
  const result = await client.invoke('session', 'list', {})
  assert.deepEqual(result, largeValue)
  assert.equal(capturedInvokeHeaders['x-zr-accept-encoding'], 'gzip')
  assert.equal(client.state, 'online')

  mode = 'corrupt-gz'
  await assert.rejects(() => client.invoke('session', 'list', {}), (err) => err instanceof RelayError && err.code !== 'offline')
  assert.equal(client.state, 'online', 'corrupt gzip payload must not mark client offline')

  mode = 'bomb-gz'
  await assert.rejects(() => client.invoke('session', 'list', {}), (err) => err instanceof RelayError && err.code !== 'offline')
  assert.equal(client.state, 'online', 'gzip bomb must not mark client offline')
})

test('T1 streamLines: decodes {"type":"gz","b64":"..."} lines and rejects corrupt/bomb gz frames without going offline', async () => {
  const bigFrame = { type: 'snapshot', text: 'hello-world-'.repeat(300) }
  const gzB64 = zlib.gzipSync(Buffer.from(JSON.stringify({ type: 'frame', frame: bigFrame }), 'utf8'), { level: 1 }).toString('base64')
  const tailGzB64 = zlib.gzipSync(Buffer.from(JSON.stringify({ type: 'frame', frame: { type: 'event', seq: 9 } }), 'utf8'), { level: 1 }).toString('base64')
  const bombB64 = zlib.gzipSync(Buffer.alloc(65 * 1024 * 1024, 0x79), { level: 1 }).toString('base64')

  let streamBody = ''
  const fetchImpl = async (url) => {
    const pathname = new URL(String(url)).pathname
    if (pathname.endsWith('/v1/handshake')) {
      return new Response(JSON.stringify(HANDSHAKE_OK()[1]), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    }
    return new Response(streamBody, {
      status: 200,
      headers: { 'content-type': 'application/x-ndjson; charset=utf-8' },
    })
  }

  const client = createRelayClient({
    getServerUrl: () => 'http://127.0.0.1:1',
    getToken: () => 'tok-t1',
    fetchImpl,
  })
  await client.connect()

  streamBody = [
    JSON.stringify({ type: 'gz', b64: gzB64 }),
    JSON.stringify({ type: 'frame', frame: { type: 'event', seq: 5 } }),
    JSON.stringify({ type: 'gz', b64: tailGzB64 }),
  ].join('\n')
  const ok = await collect(client.openStream('session', 'follow', {}))
  assert.equal(ok.error, undefined)
  assert.deepEqual(ok.frames, [bigFrame, { type: 'event', seq: 5 }, { type: 'event', seq: 9 }])

  streamBody = JSON.stringify({ type: 'gz', b64: Buffer.from('corrupt').toString('base64') }) + '\n'
  const corrupt = await collect(client.openStream('session', 'follow', {}))
  assert.ok(corrupt.error instanceof RelayError)
  assert.ok(corrupt.error.code === 'bad-response' || corrupt.error.code === 'internal')
  assert.equal(client.state, 'online')

  streamBody = JSON.stringify({ type: 'gz', b64: bombB64 }) + '\n'
  const bomb = await collect(client.openStream('session', 'follow', {}))
  assert.ok(bomb.error instanceof RelayError)
  assert.ok(bomb.error.code === 'bad-response' || bomb.error.code === 'internal')
  assert.equal(client.state, 'online')
})

test('T3 client: openStream forwards knownCursor and fetchSessionSnapshot handles gzip, 404 downgrade/reset, and 403', async () => {
  const seen = []
  let snapStatus = 200
  let snapMode = 'full'
  const bigSnap = {
    type: 'snapshot',
    header: { id: 's-1' },
    cursor: 42,
    records: Array.from({ length: 40 }, (_, i) => ({ type: 'event', event: { seq: i + 1, type: 'message', data: { text: 'pad-'.repeat(8) } } })),
    hasMore: false,
  }
  const fetchImpl = async (url, init) => {
    const pathname = new URL(String(url)).pathname
    const body = init.body ? JSON.parse(String(init.body)) : undefined
    seen.push({ pathname, headers: init.headers, body })
    if (pathname.endsWith('/v1/handshake')) {
      return new Response(JSON.stringify(HANDSHAKE_OK()[1]), { status: 200, headers: { 'content-type': 'application/json' } })
    }
    if (pathname.endsWith('/v1/stream')) {
      return new Response(JSON.stringify({ type: 'end' }) + '\n', { status: 200, headers: { 'content-type': 'application/x-ndjson' } })
    }
    if (pathname.endsWith('/v1/session-snapshot')) {
      if (snapStatus === 404) {
        return new Response(JSON.stringify({ ok: false, error: { code: 'not-found' } }), { status: 404, headers: { 'content-type': 'application/json' } })
      }
      if (snapStatus === 403) {
        return new Response(JSON.stringify({ ok: false, error: { code: 'not-shared' } }), { status: 403, headers: { 'content-type': 'application/json' } })
      }
      if (snapMode === 'unchanged') {
        return new Response(JSON.stringify({ ok: true, value: { mode: 'unchanged', cursor: 42, hasMore: false } }), { status: 200, headers: { 'content-type': 'application/json' } })
      }
      const gz = zlib.gzipSync(Buffer.from(JSON.stringify({ ok: true, value: { mode: 'full', snapshot: bigSnap } }), 'utf8'), { level: 1 })
      return new Response(gz, { status: 200, headers: { 'content-type': 'application/octet-stream', 'x-zr-content-encoding': 'gzip' } })
    }
    return new Response(JSON.stringify({ ok: false }), { status: 404 })
  }

  let token = 'tok-a'
  const client = createRelayClient({
    getServerUrl: () => 'http://127.0.0.1:1',
    getToken: () => token,
    fetchImpl,
  })
  await client.connect()

  await collect(client.openStream('session', 'follow', { request: { address: { kind: 'session', sessionId: 's-1' } } }, undefined, { knownCursor: 42 }))
  const streamCall = seen.find((s) => s.pathname.endsWith('/v1/stream'))
  assert.equal(streamCall.body.knownCursor, 42)

  const resFull = await client.fetchSessionSnapshot({ address: { kind: 'session', sessionId: 's-1' } })
  assert.equal(resFull.ok, true)
  assert.equal(resFull.mode, 'full')
  assert.deepEqual(resFull.snapshot, bigSnap)
  const snapCall = seen.filter((s) => s.pathname.endsWith('/v1/session-snapshot')).at(-1)
  assert.equal(snapCall.headers['x-zr-accept-encoding'], 'gzip')

  snapStatus = 403
  await assert.rejects(() => client.fetchSessionSnapshot({ address: { kind: 'session', sessionId: 's-1' } }), (e) => e instanceof RelayError && e.code === 'not-shared')
  assert.equal(client.state, 'online')

  snapStatus = 404
  const countBefore404 = seen.length
  const res404 = await client.fetchSessionSnapshot({ address: { kind: 'session', sessionId: 's-1' } })
  assert.deepEqual(res404, { ok: false, reason: 'unsupported' })
  assert.equal(client.state, 'online', '404 must not mark client offline')
  assert.equal(seen.length, countBefore404 + 1)

  const resCachedUnsupported = await client.fetchSessionSnapshot({ address: { kind: 'session', sessionId: 's-1' } })
  assert.deepEqual(resCachedUnsupported, { ok: false, reason: 'unsupported' })
  assert.equal(seen.length, countBefore404 + 1, 'cached unsupported short-circuits without network RTT')

  snapStatus = 200
  snapMode = 'unchanged'
  await client.connect()
  const resAfterReconnect = await client.fetchSessionSnapshot({ address: { kind: 'session', sessionId: 's-1' }, knownCursor: 42 })
  assert.equal(resAfterReconnect.ok, true)
  assert.equal(resAfterReconnect.mode, 'unchanged')
  assert.equal(resAfterReconnect.cursor, 42)

  snapStatus = 404
  await client.fetchSessionSnapshot({ address: { kind: 'session', sessionId: 's-1' } })
  token = 'tok-b'
  snapStatus = 200
  snapMode = 'full'
  client.credentialsChanged()
  await waitFor(() => seen.some((s) => s.pathname.endsWith('/v1/handshake') && s.headers.authorization === 'Bearer tok-b'))
  const resAfterCreds = await client.fetchSessionSnapshot({ address: { kind: 'session', sessionId: 's-1' } })
  assert.equal(resAfterCreds.ok, true)
})

test('T3 openStream: firstFrameTimeoutMs aborts ping-only streams without renewal and disarms once first semantic frame arrives', { timeout: 2500 }, async (t) => {
  {
    let aborted = false
    let interval
    t.after(() => clearInterval(interval))
    const client = createRelayClient({
      getServerUrl: () => 'http://127.0.0.1:1',
      getToken: () => 'tok',
      requestTimeoutMs: 250,
      idleTimeoutMs: 800,
      firstFrameTimeoutMs: 250,
      infoRefreshMs: 0,
      fetchImpl: async (url, init) => {
        if (String(url).endsWith('/v1/handshake')) {
          return new Response(JSON.stringify(HANDSHAKE_OK()[1]), { status: 200, headers: { 'content-type': 'application/json' } })
        }
        const stream = new ReadableStream({
          start(controller) {
            interval = setInterval(() => {
              if (init?.signal?.aborted) { clearInterval(interval); return }
              controller.enqueue(Buffer.from(JSON.stringify({ type: 'ping', serverName: 'S' }) + '\n'))
            }, 50)
            init?.signal?.addEventListener('abort', () => {
              aborted = true
              clearInterval(interval)
              try { controller.error(new Error('aborted')) } catch {}
            }, { once: true })
          },
        })
        return new Response(stream, { status: 200, headers: { 'content-type': 'application/x-ndjson' } })
      },
    })
    await client.connect()
    const ac = new AbortController()
    t.after(() => ac.abort())
    const iter = client.openStream('session', 'follow', {}, ac.signal)[Symbol.asyncIterator]()
    await assert.rejects(() => iter.next(), (e) => e instanceof RelayError && e.code === 'offline')
    assert.equal(aborted, true)
    assert.equal(client.state, 'offline')
  }

  {
    const client = createRelayClient({
      getServerUrl: () => 'http://127.0.0.1:1',
      getToken: () => 'tok',
      requestTimeoutMs: 250,
      idleTimeoutMs: 500,
      firstFrameTimeoutMs: 180,
      infoRefreshMs: 0,
      fetchImpl: async (url, init) => {
        if (String(url).endsWith('/v1/handshake')) {
          return new Response(JSON.stringify(HANDSHAKE_OK()[1]), { status: 200, headers: { 'content-type': 'application/json' } })
        }
        const stream = new ReadableStream({
          start(controller) {
            const t1 = setTimeout(() => {
              if (!init?.signal?.aborted) controller.enqueue(Buffer.from(JSON.stringify({ type: 'frame', frame: { n: 1 } }) + '\n'))
            }, 30)
            const t2 = setTimeout(() => {
              if (!init?.signal?.aborted) controller.enqueue(Buffer.from(JSON.stringify({ type: 'ping' }) + '\n'))
            }, 150)
            const t3 = setTimeout(() => {
              if (!init?.signal?.aborted) {
                controller.enqueue(Buffer.from(JSON.stringify({ type: 'frame', frame: { n: 2 } }) + '\n'))
                controller.enqueue(Buffer.from(JSON.stringify({ type: 'end' }) + '\n'))
                controller.close()
              }
            }, 300)
            init?.signal?.addEventListener('abort', () => {
              clearTimeout(t1); clearTimeout(t2); clearTimeout(t3)
              try { controller.error(new Error('aborted')) } catch {}
            }, { once: true })
          },
        })
        return new Response(stream, { status: 200, headers: { 'content-type': 'application/x-ndjson' } })
      },
    })
    await client.connect()
    const got = []
    for await (const frame of client.openStream('session', 'follow', {})) got.push(frame)
    assert.deepEqual(got, [{ n: 1 }, { n: 2 }])
    assert.equal(client.state, 'online')
  }
})

test('T3 peerRecoveryMarginMs: covers invoke, openStream headers, and fetchSessionSnapshot; snapshot transport death preserves online state', async () => {
  let delayMs = 0
  let failSnapshot = false
  const client = createRelayClient({
    getServerUrl: () => 'http://127.0.0.1:1',
    getToken: () => 'tok',
    requestTimeoutMs: 40,
    peerRecoveryMarginMs: 120,
    infoRefreshMs: 0,
    fetchImpl: async (url, init) => {
      const path = new URL(String(url)).pathname
      if (path.endsWith('/v1/handshake')) {
        return new Response(JSON.stringify(HANDSHAKE_OK()[1]), { status: 200, headers: { 'content-type': 'application/json' } })
      }
      if (path.endsWith('/v1/session-snapshot') && failSnapshot) {
        throw new TypeError('socket hang up')
      }
      if (delayMs > 0) {
        await new Promise((resolve, reject) => {
          const t = setTimeout(resolve, delayMs)
          init?.signal?.addEventListener('abort', () => { clearTimeout(t); reject(new Error('aborted')) }, { once: true })
        })
      }
      if (path.endsWith('/v1/invoke')) {
        return new Response(JSON.stringify({ ok: true, value: { pong: true } }), { status: 200 })
      }
      if (path.endsWith('/v1/session-snapshot')) {
        return new Response(JSON.stringify({ ok: true, value: { mode: 'unchanged', cursor: 7, hasMore: false } }), { status: 200 })
      }
      if (path.endsWith('/v1/stream')) {
        return new Response(JSON.stringify({ type: 'end' }) + '\n', { status: 200, headers: { 'content-type': 'application/x-ndjson' } })
      }
      return new Response(JSON.stringify({ ok: false }), { status: 404 })
    },
  })
  await client.connect()
  assert.equal(client.state, 'online')

  // 70ms exceeds requestTimeoutMs (40ms) but fits inside 40 + 120 = 160ms
  delayMs = 70
  assert.deepEqual(await client.invoke('session', 'list', {}), { pong: true })
  const snap = await client.fetchSessionSnapshot({ address: { kind: 'session', sessionId: 's-1' } })
  assert.equal(snap.ok, true)
  const items = []
  for await (const frame of client.openStream('session', 'follow', {})) items.push(frame)
  assert.deepEqual(items, [])

  // Snapshot transport failure must NOT mark client offline
  delayMs = 0
  failSnapshot = true
  await assert.rejects(() => client.fetchSessionSnapshot({ address: { kind: 'session', sessionId: 's-1' } }), (e) => e instanceof RelayError && e.code === 'offline')
  assert.equal(client.state, 'online', 'fetchSessionSnapshot failure must keep client online')
})

test('T4 peerRecoveryMarginMs: covers all 8 additional paths while probeHealth keeps <= 8_000ms cap without margin', async (t) => {
  const delayMs = 110
  const delayed = async (init, makeResponse) => {
    await new Promise((resolve, reject) => {
      if (init?.signal?.aborted) {
        reject(new Error('aborted'))
        return
      }
      const timer = setTimeout(resolve, delayMs)
      init?.signal?.addEventListener('abort', () => {
        clearTimeout(timer)
        reject(new Error('aborted'))
      }, { once: true })
    })
    return makeResponse()
  }

  let uplinkCompleted = 0
  let finishStream
  const makeFetch = () => async (url, init) => {
    const path = new URL(String(url)).pathname
    if (path.endsWith('/ping')) {
      return delayed(init, () => new Response(JSON.stringify({ ok: true }), { status: 200 }))
    }
    if (path.endsWith('/v1/handshake')) {
      return delayed(init, () => new Response(JSON.stringify(HANDSHAKE_OK()[1]), { status: 200, headers: { 'content-type': 'application/json' } }))
    }
    if (path.endsWith('/v1/event-result') || path.endsWith('/v1/unshare')) {
      return delayed(init, () => new Response(JSON.stringify({ ok: true, value: { ok: true } }), { status: 200 }))
    }
    if (path.endsWith('/v1/http')) {
      return delayed(init, () => new Response(JSON.stringify({ ok: true, value: { status: 200, contentType: 'application/json', body: '{"ok":true}' } }), { status: 200 }))
    }
    if (path.endsWith('/v1/plugin')) {
      return delayed(init, () => new Response('{"plugin":true}', { status: 200, headers: { 'content-type': 'application/json' } }))
    }
    if (path.endsWith('/v1/plugin-tunnel/open')) {
      return delayed(init, () => new Response(
        `${JSON.stringify({ type: 'open', tunnel: 'tun-t4' })}\n${JSON.stringify({ type: 'end' })}\n`,
        { status: 200, headers: { 'content-type': 'application/x-ndjson' } },
      ))
    }
    if (path.endsWith('/v1/plugin-tunnel/send')) {
      return delayed(init, () => new Response(JSON.stringify({ ok: true }), { status: 200 }))
    }
    if (path.endsWith('/v1/plugin-tunnel/close')) {
      return new Response(JSON.stringify({ ok: true }), { status: 200 })
    }
    if (path.endsWith('/v1/stream')) {
      const stream = new ReadableStream({
        start(controller) {
          controller.enqueue(Buffer.from(`${JSON.stringify({ type: 'uplink', streamId: 'st-t4' })}\n`))
          finishStream = () => {
            finishStream = undefined
            if (init?.signal?.aborted) return
            controller.enqueue(Buffer.from(`${JSON.stringify({ type: 'frame', frame: { n: 1 } })}\n`))
            controller.enqueue(Buffer.from(`${JSON.stringify({ type: 'end' })}\n`))
            controller.close()
          }
          init?.signal?.addEventListener('abort', () => {
            finishStream = undefined
            try { controller.error(new Error('aborted')) } catch {}
          }, { once: true })
        },
      })
      return new Response(stream, { status: 200, headers: { 'content-type': 'application/x-ndjson' } })
    }
    if (path.endsWith('/v1/stream-uplink')) {
      return delayed(init, () => {
        uplinkCompleted += 1
        queueMicrotask(() => finishStream?.())
        return new Response(JSON.stringify({ ok: true }), { status: 200 })
      })
    }
    return new Response(JSON.stringify({ ok: false }), { status: 404 })
  }

  const client = createRelayClient({
    getServerUrl: () => 'http://127.0.0.1:1',
    getToken: () => 'tok-t4',
    requestTimeoutMs: 60,
    peerRecoveryMarginMs: 160,
    infoRefreshMs: 0,
    fetchImpl: makeFetch(),
  })
  t.after(() => client.stop())

  const handshake = await client.connect()
  assert.equal(handshake.serverId, 'abcd1234')
  assert.equal(client.state, 'online')

  assert.deepEqual(await client.postEventResult('evt-1', { approved: true }), { ok: true })

  await client.unshare('sess-1')

  const httpRes = await client.http('/api/test', 'a=1')
  assert.equal(httpRes.status, 200)
  assert.equal(httpRes.body, '{"ok":true}')

  const pluginGet = await client.pluginRequest({ plugin: 'p', version: '1.0.0', digest: 'd', path: '/p', query: '' })
  assert.equal(pluginGet.status, 200)
  assert.equal(await pluginGet.text(), '{"plugin":true}')
  const pluginPost = await client.pluginRequest({
    plugin: 'p',
    version: '1.0.0',
    digest: 'd',
    path: '/p',
    query: '',
    method: 'POST',
    contentLength: 4,
    body: new ReadableStream({ start(c) { c.enqueue(Buffer.from('test')); c.close() } }),
  })
  assert.equal(pluginPost.status, 200)
  await pluginPost.text()

  const opened = await client.pluginTunnelOpen({
    plugin: 'p',
    version: '1.0.0',
    digest: 'd',
    path: '/ws',
    query: '',
    wsHeaders: { 'sec-websocket-key': 'k', 'sec-websocket-version': '13' },
  })
  assert.equal(opened.tunnel, 'tun-t4')
  for await (const _chunk of opened.frames) { /* drain */ }

  await client.pluginTunnelSend('tun-t4', 0, Buffer.from('hello'))

  // 8. streamLines() uplink (stream stays open until uplink completes 110ms delayed POST)
  const uplink = (async function* () {
    yield { type: 'input', data: 'hi' }
  })()
  const streamOut = []
  for await (const frame of client.openStream('terminal', 'attach', {}, undefined, { uplink })) {
    streamOut.push(frame)
  }
  assert.ok(uplinkCompleted >= 1, `expected uplink POST to complete before stream ended, got ${uplinkCompleted}`)
  assert.deepEqual(streamOut, [{ n: 1 }])

  uplinkCompleted = 0
  finishStream = undefined
  const noMarginFetch = makeFetch()
  const plainClient = createRelayClient({
    getServerUrl: () => 'http://127.0.0.1:1',
    getToken: () => 'tok-t4-plain',
    requestTimeoutMs: 60,
    peerRecoveryMarginMs: 0,
    infoRefreshMs: 0,
    fetchImpl: async (url, init) => {
      if (new URL(String(url)).pathname.endsWith('/v1/handshake')) {
        return new Response(JSON.stringify(HANDSHAKE_OK()[1]), { status: 200, headers: { 'content-type': 'application/json' } })
      }
      return noMarginFetch(url, init)
    },
  })
  t.after(() => plainClient.stop())
  await plainClient.connect()
  const plainUplink = (async function* () {
    yield { type: 'input', data: 'hi' }
  })()
  await assert.rejects(
    async () => {
      for await (const _frame of plainClient.openStream('terminal', 'attach', {}, undefined, { uplink: plainUplink })) {
        // should abort on uplink request-timeout
      }
    },
    (error) => error instanceof RelayError && error.code === 'request-timeout',
  )
  assert.equal(uplinkCompleted, 0, 'uplink without margin must time out before completing')

  // 9a. probeHealth() must NOT include peerRecoveryMarginMs (60ms < 110ms -> false)
  assert.equal(await client.probeHealth(), false)
})

test('T4 probeHealth: remains capped at 8_000ms without adding peerRecoveryMarginMs', async (t) => {
  const cleanup = createCleanupStack(t)
  t.mock.timers.enable({ apis: ['setTimeout'] })
  cleanup.add(() => t.mock.timers.reset())

  let capturedSignal
  const client = createRelayClient({
    getServerUrl: () => 'http://127.0.0.1:1',
    getToken: () => 'tok-t4-cap',
    requestTimeoutMs: 20_000,
    peerRecoveryMarginMs: 10_000,
    infoRefreshMs: 0,
    fetchImpl: async (_url, init) => {
      capturedSignal = init?.signal
      return await new Promise((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true })
      })
    },
  })
  cleanup.add(() => client.stop())

  const probing = client.probeHealth()
  await Promise.resolve()
  assert.ok(capturedSignal !== undefined)
  t.mock.timers.tick(7_999)
  assert.equal(capturedSignal.aborted, false, 'not yet aborted before 8_000ms')
  t.mock.timers.tick(1)
  assert.equal(capturedSignal.aborted, true, 'aborted at exact 8_000ms cap')
  assert.equal(await probing, false)
})

test('Task 2: invoke scales at 10s/MiB and body-read timeout with timeoutSetsOffline:false preserves online state', async (t) => {
  const cleanup = createCleanupStack(t)
  t.mock.timers.enable({ apis: ['setTimeout'] })
  cleanup.add(() => t.mock.timers.reset())

  let mode = 'scale'
  const client = createRelayClient({
    getServerUrl: () => 'http://127.0.0.1:1',
    getToken: () => 'tok-t2-body',
    requestTimeoutMs: 100,
    infoRefreshMs: 0,
    fetchImpl: async (url, init) => {
      if (new URL(String(url)).pathname.endsWith('/v1/handshake')) {
        return new Response(JSON.stringify(HANDSHAKE_OK()[1]), { status: 200, headers: { 'content-type': 'application/json' } })
      }
      if (mode === 'scale') {
        // Answer at 5_000 ms: exceeds old 100 + 2_000 ms budget, fits 100 + 10_000 ms budget
        return await new Promise((resolve, reject) => {
          const timer = setTimeout(() => {
            resolve(new Response(JSON.stringify({ ok: true, value: 'ok-10s-per-mib' }), {
              status: 200,
              headers: { 'content-type': 'application/json' },
            }))
          }, 5_000)
          init?.signal?.addEventListener('abort', () => {
            clearTimeout(timer)
            reject(new Error('aborted'))
          }, { once: true })
        })
      }
      const body = new ReadableStream({
        start(controller) {
          controller.enqueue(Buffer.from('{"ok":'))
        },
      })
      return new Response(body, {
        status: 200,
        headers: { 'content-type': 'application/json', 'content-length': '20' },
      })
    },
  })
  cleanup.add(() => client.stop())

  await client.connect()
  assert.equal(client.state, 'online')

  // 1 MiB serialized JSON payload -> 10_000 ms/MiB allows 5_000 ms response
  const bigPromise = client.invoke('session', 'prompt', { data: 'A'.repeat(1024 * 1024) })
  await Promise.resolve()
  t.mock.timers.tick(5_000)
  assert.equal(await bigPromise, 'ok-10s-per-mib')
  assert.equal(client.state, 'online')

  // Body-read timeout on invoke (timeoutSetsOffline: false) must throw request-timeout and stay online
  mode = 'stalled-body'
  const stalledPromise = client.invoke('session', 'page', {})
  await Promise.resolve()
  t.mock.timers.tick(100)
  await assert.rejects(
    () => stalledPromise,
    (error) => error instanceof RelayError && error.code === 'request-timeout',
  )
  assert.equal(client.state, 'online', 'body-read timeout on timeoutSetsOffline:false must not flip offline')
  assert.equal(client.lastError, 'request-timeout')
})

test('Task 2: Content-Length response extends body budget beyond header timeout and handles caller abort cleanly', async (t) => {
  const cleanup = createCleanupStack(t)
  t.mock.timers.enable({ apis: ['setTimeout'] })
  cleanup.add(() => t.mock.timers.reset())

  const largePayload = JSON.stringify({ ok: true, value: 'X'.repeat(2 * 1024 * 1024) })
  const contentLength = Buffer.byteLength(largePayload, 'utf8')
  const externalAbort = new AbortController()
  let abortDuringHeaders = false

  const client = createRelayClient({
    getServerUrl: () => 'http://127.0.0.1:1',
    getToken: () => 'tok-t2-cl',
    requestTimeoutMs: 100,
    infoRefreshMs: 0,
    fetchImpl: async (url) => {
      if (new URL(String(url)).pathname.endsWith('/v1/handshake')) {
        return new Response(JSON.stringify(HANDSHAKE_OK()[1]), { status: 200, headers: { 'content-type': 'application/json' } })
      }
      if (abortDuringHeaders) {
        externalAbort.abort()
        const stalled = new ReadableStream({ start() {} })
        return new Response(stalled, {
          status: 200,
          headers: { 'content-type': 'application/json', 'content-length': '64' },
        })
      }
      let controllerRef
      const stream = new ReadableStream({
        start(controller) {
          controllerRef = controller
        },
      })
      setTimeout(() => {
        controllerRef.enqueue(Buffer.from(largePayload))
        controllerRef.close()
      }, 5_000)
      return new Response(stream, {
        status: 200,
        headers: { 'content-type': 'application/json', 'content-length': String(contentLength) },
      })
    },
  })
  cleanup.add(() => client.stop())
  await client.connect()

  // 2 MiB Content-Length response arrives at 5_000 ms (> 100 ms header timeout, < 20_100 ms body budget)
  const pending = client.invoke('workspaceFiles', 'read', { path: '/2mb.bin' })
  await Promise.resolve()
  t.mock.timers.tick(5_000)
  const value = await pending
  assert.equal(value.length, 2 * 1024 * 1024)
  assert.equal(client.state, 'online')

  // Abort fired right as headers resolve enters readPayload with already-aborted signal cleanly (no unhandled rejection)
  abortDuringHeaders = true
  await assert.rejects(
    () => client.invoke('session', 'page', {}, externalAbort.signal),
    (error) => error instanceof RelayError && error.code === 'aborted',
  )
  assert.equal(client.state, 'online')
})

test('Task 2: chunked invoke response resets idle timer on chunk progress while stalled chunked stream times out as request-timeout', async (t) => {
  const cleanup = createCleanupStack(t)
  t.mock.timers.enable({ apis: ['setTimeout'] })
  cleanup.add(() => t.mock.timers.reset())

  let controllerRef
  const client = createRelayClient({
    getServerUrl: () => 'http://127.0.0.1:1',
    getToken: () => 'tok-t2-chunked',
    requestTimeoutMs: 100,
    infoRefreshMs: 0,
    fetchImpl: async (url) => {
      if (new URL(String(url)).pathname.endsWith('/v1/handshake')) {
        return new Response(JSON.stringify(HANDSHAKE_OK()[1]), { status: 200, headers: { 'content-type': 'application/json' } })
      }
      const stream = new ReadableStream({
        start(controller) {
          controllerRef = controller
        },
      })
      // Chunked response: no Content-Length header
      return new Response(stream, { status: 200, headers: { 'content-type': 'application/json' } })
    },
  })
  cleanup.add(() => client.stop())
  await client.connect()

  // 1. Trickling chunks every 20_000 ms for 60_000 ms total (> 30_000 ms idle, > 100 ms header budget) succeeds
  const slowStreamPromise = client.invoke('workspaceFiles', 'read', { path: '/big.txt' })
  await Promise.resolve()
  controllerRef.enqueue(Buffer.from('{"ok":true,'))
  await Promise.resolve()
  t.mock.timers.tick(20_000)
  controllerRef.enqueue(Buffer.from('"value":"chunked-ok"'))
  await Promise.resolve()
  t.mock.timers.tick(20_000)
  controllerRef.enqueue(Buffer.from('}'))
  controllerRef.close()
  assert.equal(await slowStreamPromise, 'chunked-ok')
  assert.equal(client.state, 'online')

  // 2. Stalled chunked response (no progress for 30_000 ms) times out as request-timeout without flipping offline
  const stalledChunkedPromise = client.invoke('workspaceFiles', 'read', { path: '/hang.txt' })
  await Promise.resolve()
  controllerRef.enqueue(Buffer.from('{"ok":'))
  await Promise.resolve()
  t.mock.timers.tick(29_999)
  // Still alive just before 30s idle deadline
  t.mock.timers.tick(1)
  await assert.rejects(
    () => stalledChunkedPromise,
    (error) => error instanceof RelayError && error.code === 'request-timeout',
  )
  assert.equal(client.state, 'online')
})

test('Task 2: bodyless pluginRequest GET timeout throws request-timeout without flipping offline, while real transport error sets offline', async (t) => {
  const cleanup = createCleanupStack(t)
  t.mock.timers.enable({ apis: ['setTimeout'] })
  cleanup.add(() => t.mock.timers.reset())

  let mode = 'timeout'
  const client = createRelayClient({
    getServerUrl: () => 'http://127.0.0.1:1',
    getToken: () => 'tok-t2-plugin',
    requestTimeoutMs: 120,
    infoRefreshMs: 0,
    fetchImpl: async (url, init) => {
      if (new URL(String(url)).pathname.endsWith('/v1/handshake')) {
        return new Response(JSON.stringify(HANDSHAKE_OK()[1]), { status: 200, headers: { 'content-type': 'application/json' } })
      }
      if (mode === 'network-error') {
        throw new Error('ECONNRESET')
      }
      return await new Promise((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')), { once: true })
      })
    },
  })
  cleanup.add(() => client.stop())
  await client.connect()
  assert.equal(client.state, 'online')

  // Bodyless GET timeout must throw request-timeout and keep client online
  const pendingTimeout = client.pluginRequest({
    plugin: 'better-sidebar',
    version: '1.0.0',
    digest: 'd',
    path: '/sidebar/file',
    query: 'path=a.txt',
    method: 'GET',
  })
  await Promise.resolve()
  t.mock.timers.tick(120)
  await assert.rejects(
    () => pendingTimeout,
    (error) => error instanceof RelayError && error.code === 'request-timeout',
  )
  assert.equal(client.state, 'online', 'bodyless pluginRequest timeout must not mark link offline')
  assert.equal(client.lastError, 'request-timeout')

  // Real transport failure still marks link offline
  mode = 'network-error'
  await assert.rejects(
    () => client.pluginRequest({
      plugin: 'better-sidebar',
      version: '1.0.0',
      digest: 'd',
      path: '/sidebar/file',
      query: 'path=a.txt',
      method: 'GET',
    }),
    (error) => error instanceof RelayError && error.code === 'offline',
  )
  assert.equal(client.state, 'offline')
})

test('Slice 2: relay-client negotiates x-zr-binary-envelope=1 for binary methods, decodes binary-envelope, and maps corrupt payloads to bad-response', async (t) => {
  const sampleBytes = new Uint8Array([10, 20, 30, 40, 250, 255])
  const capturedHeaders = []
  let mode = 'binary'

  const client = createRelayClient({
    getServerUrl: () => 'http://127.0.0.1:1',
    getToken: () => 'tok-slice2',
    requestTimeoutMs: 500,
    infoRefreshMs: 0,
    fetchImpl: async (url, init) => {
      const pathname = new URL(String(url)).pathname
      if (pathname.endsWith('/v1/handshake')) {
        return new Response(JSON.stringify(HANDSHAKE_OK()[1]), { status: 200, headers: { 'content-type': 'application/json' } })
      }
      capturedHeaders.push({
        body: JSON.parse(String(init?.body ?? '{}')),
        headers: init?.headers ?? {},
      })
      if (mode === 'binary') {
        const buf = encodeBinaryEnvelope({ data: sampleBytes, mimeType: 'image/png', version: 'v1' })
        return new Response(buf, {
          status: 200,
          headers: {
            'content-type': 'application/octet-stream',
            'x-zr-content-encoding': BINARY_ENVELOPE_ENCODING,
          },
        })
      }
      if (mode === 'legacy') {
        return new Response(
          JSON.stringify({ ok: true, value: { data: { '$zr-u8': Buffer.from(sampleBytes).toString('base64') }, mimeType: 'image/png' } }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )
      }
      return new Response(Buffer.from([0, 0, 0, 99, 123]), {
        status: 200,
        headers: {
          'content-type': 'application/octet-stream',
          'x-zr-content-encoding': BINARY_ENVELOPE_ENCODING,
        },
      })
    },
  })
  t.after(() => client.stop())
  await client.connect()

  const binOut = await client.invoke('workspaceFiles', 'readBytes', { workspaceFileScopeId: 's1', path: 'a.png' })
  assert.equal(capturedHeaders[0].headers[BINARY_ENVELOPE_REQUEST_HEADER], '1')
  assert.ok(binOut.data instanceof Uint8Array)
  assert.deepEqual(Array.from(binOut.data), Array.from(sampleBytes))
  assert.equal(binOut.mimeType, 'image/png')

  mode = 'legacy'
  await client.invoke('session', 'page', { id: 's1' })
  assert.equal(capturedHeaders[1].headers[BINARY_ENVELOPE_REQUEST_HEADER], undefined)

  // 3. Corrupt binary-envelope 200 response maps to bad-response without flipping offline
  mode = 'corrupt'
  await assert.rejects(
    () => client.invoke('officeKit', 'render', { workspaceFileScopeId: 's1', path: 'a.docx' }),
    (err) => err instanceof RelayError && err.code === 'bad-response',
  )
  assert.equal(client.state, 'online')
})

test('Slice 3: relay-client PreviewCache sends x-zr-if-version, reuses cached bytes on notModified, updates on version change, and clears on stop/credentialsChanged', async (t) => {
  const bytesV1 = new Uint8Array([1, 2, 3, 4])
  const bytesV2 = new Uint8Array([9, 8, 7, 6, 5])
  let serverVersion = 'ver-1'
  let token = 'tok-a'
  let fullTransfers = 0
  const seenIfVersions = []

  const client = createRelayClient({
    getServerUrl: () => 'http://127.0.0.1:1',
    getToken: () => token,
    requestTimeoutMs: 500,
    infoRefreshMs: 0,
    fetchImpl: async (url, init) => {
      const pathname = new URL(String(url)).pathname
      if (pathname.endsWith('/v1/handshake')) {
        return new Response(JSON.stringify(HANDSHAKE_OK()[1]), { status: 200, headers: { 'content-type': 'application/json' } })
      }
      const headers = init?.headers ?? {}
      const ifVersion = headers['x-zr-if-version']
      seenIfVersions.push(ifVersion)
      if (ifVersion === serverVersion) {
        return new Response(JSON.stringify({ ok: true, notModified: true, version: serverVersion }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      }
      fullTransfers += 1
      const bytes = serverVersion === 'ver-1' ? bytesV1 : bytesV2
      const buf = encodeBinaryEnvelope({ data: bytes, version: serverVersion, mimeType: 'image/png' })
      return new Response(buf, {
        status: 200,
        headers: {
          'content-type': 'application/octet-stream',
          'x-zr-content-encoding': BINARY_ENVELOPE_ENCODING,
        },
      })
    },
  })
  t.after(() => client.stop())
  await client.connect()

  const r1 = await client.invoke('workspaceFiles', 'readBytes', { workspaceFileScopeId: 's1', path: 'pic.png' })
  assert.equal(seenIfVersions[0], undefined)
  assert.equal(fullTransfers, 1)
  assert.deepEqual(Array.from(r1.data), Array.from(bytesV1))

  const r2 = await client.invoke('workspaceFiles', 'readBytes', { path: 'pic.png', workspaceFileScopeId: 's1' })
  assert.equal(seenIfVersions[1], 'ver-1')
  assert.equal(fullTransfers, 1, 'notModified avoided redundant payload transfer')
  assert.deepEqual(Array.from(r2.data), Array.from(bytesV1))
  // Mutating r2 must not poison cache
  r2.data[0] = 77

  serverVersion = 'ver-2'
  const r3 = await client.invoke('workspaceFiles', 'readBytes', { workspaceFileScopeId: 's1', path: 'pic.png' })
  assert.equal(seenIfVersions[2], 'ver-1')
  assert.equal(fullTransfers, 2)
  assert.deepEqual(Array.from(r3.data), Array.from(bytesV2))

  const r4 = await client.invoke('workspaceFiles', 'readBytes', { workspaceFileScopeId: 's1', path: 'pic.png' })
  assert.equal(seenIfVersions[3], 'ver-2')
  assert.equal(fullTransfers, 2)
  assert.deepEqual(Array.from(r4.data), Array.from(bytesV2))

  token = 'tok-b'
  client.credentialsChanged()
  await client.connect()
  await client.invoke('workspaceFiles', 'readBytes', { workspaceFileScopeId: 's1', path: 'pic.png' })
  assert.equal(seenIfVersions[4], undefined, 'credentialsChanged cleared PreviewCache')
  assert.equal(fullTransfers, 3)

  client.stop()
  await client.invoke('workspaceFiles', 'readBytes', { workspaceFileScopeId: 's1', path: 'pic.png' })
  assert.equal(seenIfVersions[5], undefined, 'stop() cleared PreviewCache')
  assert.equal(fullTransfers, 4)
})

test('PB-27: a per-call headerTimeoutMs override outlives the plain budget; a call without it still times out on time; caller abort still wins over the long budget', async (t) => {
  const cleanup = createCleanupStack(t)
  t.mock.timers.enable({ apis: ['setTimeout'] })
  cleanup.add(() => t.mock.timers.reset())

  // The slow upstream: answers 200 at the 200 ms tick — past the plain
  // 120 ms request budget, inside a 300 ms per-call override. Resolves are
  // real timers too, so the mock clock drives both sides.
  const client = createRelayClient({
    getServerUrl: () => 'http://127.0.0.1:1',
    getToken: () => 'tok-pb27',
    requestTimeoutMs: 120,
    infoRefreshMs: 0,
    fetchImpl: async (url, init) => {
      if (new URL(String(url)).pathname.endsWith('/v1/handshake')) {
        return new Response(JSON.stringify(HANDSHAKE_OK()[1]), { status: 200, headers: { 'content-type': 'application/json' } })
      }
      return await new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          resolve(new Response('{"ok":true,"value":{"text":"译文"}}', { status: 200, headers: { 'content-type': 'application/json' } }))
        }, 200)
        init?.signal?.addEventListener('abort', () => {
          clearTimeout(timer)
          reject(new DOMException('Aborted', 'AbortError'))
        }, { once: true })
      })
    },
  })
  cleanup.add(() => client.stop())
  await client.connect()
  assert.equal(client.state, 'online')

  const request = {
    plugin: 'dsh-better-sidebar',
    version: '0.34.0-alpha.0',
    digest: 'd',
    path: '/sidebar/api/selection.translate',
    query: '',
    method: 'POST',
  }

  // Without the override: the plain 120 ms budget fires first → request-timeout.
  const plain = client.pluginRequest(request)
  await Promise.resolve()
  t.mock.timers.tick(120)
  await assert.rejects(
    () => plain,
    (error) => error instanceof RelayError && error.code === 'request-timeout',
  )
  assert.equal(client.state, 'online', 'a call timeout never moves the link state')

  // With the override at 300 ms: the same 200 ms upstream answer ARRIVES —
  // the verdict the auditor's 20 s simulation demands of the 90 s translation.
  const overridden = client.pluginRequest({ ...request, headerTimeoutMs: 300 })
  await Promise.resolve()
  t.mock.timers.tick(250)
  const response = await overridden
  assert.equal(response.status, 200)
  assert.equal(JSON.parse(await response.text()).ok, true, 'the slow answer arrives inside the override')

  // Cancellation keeps winning over the long budget: an external abort at
  // 50 ms rejects the call immediately, not at 300 ms.
  const ac = new AbortController()
  const cancelled = client.pluginRequest({ ...request, headerTimeoutMs: 300 }, ac.signal)
  await Promise.resolve()
  ac.abort()
  await assert.rejects(() => cancelled)
  assert.equal(client.state, 'online')
})
