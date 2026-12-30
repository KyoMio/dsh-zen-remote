'use strict'
const { test } = require('node:test')
const assert = require('node:assert/strict')
const { PreviewCache } = require('../lib/preview-cache.js')
const { RelayError, createRelayTransport } = require('../lib/relay-client/transport.js')
const {
  pluginCompatHeaders,
  buildPluginHeaders,
  createRelayPluginTunnel,
} = require('../lib/relay-client/plugin-tunnel.js')

function makeTransportHarness(fetchImpl, overrides = {}) {
  let state = 'online'
  const failures = []
  const transport = createRelayTransport({
    fetchImpl,
    requestTimeoutMs: overrides.requestTimeoutMs ?? 100,
    peerRecoveryMarginMs: overrides.peerRecoveryMarginMs ?? 0,
    previewCache: new PreviewCache(),
    currentCredentials: () => ({ url: 'https://relay.example.com', token: 'tok-1' }),
    requireCredentials: () => ({ url: 'https://relay.example.com', token: 'tok-1' }),
    getState: () => state,
    isStopped: () => false,
    getCredentialsDigest: () => 'digest-1',
    getConnectionGeneration: () => 1,
    setState: (next) => { state = next },
    noteFailure: (code) => { failures.push(code) },
    clearLastError: () => {},
    isSnapshotUnsupported: () => false,
    setSnapshotUnsupported: () => {},
  })
  const pluginTunnel = createRelayPluginTunnel({
    transport,
    requireCredentials: () => ({ url: 'https://relay.example.com', token: 'tok-1' }),
    maxStreamLineBytes: overrides.maxStreamLineBytes,
  })
  return {
    pluginTunnel,
    failures,
    get state() { return state },
  }
}

function streamFromChunks(chunks) {
  const encoder = new TextEncoder()
  let index = 0
  return new ReadableStream({
    pull(controller) {
      if (index >= chunks.length) {
        controller.close()
        return
      }
      const next = chunks[index++]
      controller.enqueue(typeof next === 'string' ? encoder.encode(next) : next)
    },
  })
}

const baseReq = {
  plugin: 'sample-plugin',
  version: '1.2.3',
  digest: 'abc123',
  adapterCompat: true,
  routeTableDigest: 'rt-1',
  surfaceDigest: 'sf-1',
  backendDigest: 'bk-1',
  path: '/api/items',
  query: 'a=1',
}

test('pluginCompatHeaders and buildPluginHeaders: assemble shared auth, routing, and compat headers', () => {
  assert.deepEqual(pluginCompatHeaders(baseReq), {
    'x-zr-plugin-adapter-compat': '1',
    'x-zr-plugin-route-digest': 'rt-1',
    'x-zr-plugin-surface-digest': 'sf-1',
    'x-zr-plugin-backend-digest': 'bk-1',
  })

  const headers = buildPluginHeaders('my-token', { ...baseReq, method: 'PUT' }, {
    accept: 'text/event-stream',
    contentType: 'application/json',
    range: 'bytes=0-10',
    includeMethod: true,
  })
  assert.equal(headers.authorization, 'Bearer my-token')
  assert.equal(headers.accept, 'text/event-stream')
  assert.equal(headers['content-type'], 'application/json')
  assert.equal(headers.range, 'bytes=0-10')
  assert.equal(headers['x-zr-plugin'], 'sample-plugin')
  assert.equal(headers['x-zr-method'], 'PUT')
  assert.equal(headers['x-zr-plugin-adapter-compat'], '1')
})

test('pluginRequest: header timeout throws request-timeout without flipping offline, caller abort survives headers', async () => {
  const slowCtx = makeTransportHarness(
    (_url, init) => new Promise((_resolve, reject) => {
      init.signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true })
    }),
    { requestTimeoutMs: 25 },
  )
  const keepAlive = setTimeout(() => {}, 500)
  try {
    await assert.rejects(
      () => slowCtx.pluginTunnel.pluginRequest(baseReq),
      (err) => err instanceof RelayError && err.code === 'request-timeout',
    )
  } finally {
    clearTimeout(keepAlive)
  }
  assert.equal(slowCtx.state, 'online')
  assert.deepEqual(slowCtx.failures, ['request-timeout'])

  let observedSignal
  const { pluginTunnel } = makeTransportHarness(async (_url, init) => {
    observedSignal = init.signal
    return new Response('ok', { status: 200 })
  })
  const caller = new AbortController()
  const res = await pluginTunnel.pluginRequest(baseReq, caller.signal)
  assert.equal(res.status, 200)
  assert.equal(observedSignal.aborted, false)
  caller.abort()
  assert.equal(observedSignal.aborted, true)
})

test('pluginTunnelOpen: single-chunk multi-frame NDJSON yields decoded bytes and closes cleanly on normal end', async () => {
  const chunk =
    `${JSON.stringify({ type: 'open', tunnel: 'tun-42' })}\n` +
    `${JSON.stringify({ type: 'data', b64: Buffer.from('hello').toString('base64') })}\n` +
    `${JSON.stringify({ type: 'ping' })}\n` +
    `${JSON.stringify({ type: 'data', b64: Buffer.from(' world').toString('base64') })}\n` +
    `${JSON.stringify({ type: 'end', reason: 'upstream-closed' })}\n`
  const { pluginTunnel } = makeTransportHarness(async () => new Response(streamFromChunks([chunk]), { status: 200 }))

  const opened = await pluginTunnel.pluginTunnelOpen({
    ...baseReq,
    wsHeaders: { 'sec-websocket-key': 'k', 'sec-websocket-version': '13' },
  })
  assert.equal(opened.tunnel, 'tun-42')
  const received = []
  for await (const frame of opened.frames) {
    received.push(Buffer.from(frame).toString('utf8'))
  }
  assert.deepEqual(received, ['hello', ' world'])
})

test('pluginTunnelOpen: throws RelayError when end frame carries reason === upstream-error', async () => {
  const chunks = [
    `${JSON.stringify({ type: 'open', tunnel: 'tun-err' })}\n`,
    `${JSON.stringify({ type: 'data', b64: Buffer.from('part-1').toString('base64') })}\n`,
    `${JSON.stringify({ type: 'end', reason: 'upstream-error' })}\n`,
  ]
  const { pluginTunnel } = makeTransportHarness(async () => new Response(streamFromChunks(chunks), { status: 200 }))
  const opened = await pluginTunnel.pluginTunnelOpen({
    ...baseReq,
    wsHeaders: { 'sec-websocket-key': 'k', 'sec-websocket-version': '13' },
  })

  const received = []
  await assert.rejects(
    async () => {
      for await (const frame of opened.frames) {
        received.push(Buffer.from(frame).toString('utf8'))
      }
    },
    (err) => err instanceof RelayError && err.code === 'internal' && /upstream tunnel socket failed/.test(err.message),
  )
  assert.deepEqual(received, ['part-1'])
})

test('pluginTunnelOpen: enforces maxStreamLineBytes via NdjsonLineAccumulator on open and data lines', async () => {
  const hugeData = 'a'.repeat(512)
  const { pluginTunnel: dataLimitTunnel } = makeTransportHarness(
    async () => new Response(
      streamFromChunks([
        `${JSON.stringify({ type: 'open', tunnel: 'tun-1' })}\n`,
        `${JSON.stringify({ type: 'data', b64: hugeData })}\n`,
      ]),
      { status: 200 },
    ),
    { maxStreamLineBytes: 128 },
  )

  const opened = await dataLimitTunnel.pluginTunnelOpen({
    ...baseReq,
    wsHeaders: { 'sec-websocket-key': 'k', 'sec-websocket-version': '13' },
  })
  await assert.rejects(
    async () => {
      for await (const _frame of opened.frames) {
        // should fail before yielding oversized line
      }
    },
    (err) => err instanceof RelayError && err.code === 'line-too-large',
  )

  const { pluginTunnel: openLimitTunnel } = makeTransportHarness(
    async () => new Response(streamFromChunks([`${'x'.repeat(200)}\n`]), { status: 200 }),
    { maxStreamLineBytes: 64 },
  )
  await assert.rejects(
    () => openLimitTunnel.pluginTunnelOpen({
      ...baseReq,
      wsHeaders: { 'sec-websocket-key': 'k', 'sec-websocket-version': '13' },
    }),
    (err) => err instanceof RelayError && err.code === 'line-too-large',
  )
})

test('pluginTunnelSend and pluginTunnelClose: send headers/bytes and classify caller abort', async () => {
  const calls = []
  const { pluginTunnel } = makeTransportHarness(async (url, init) => {
    calls.push({ url, headers: init.headers, body: init.body })
    return new Response(JSON.stringify({ ok: true }), { status: 200 })
  })

  const payload = new Uint8Array([0x00, 0x01, 0x02, 0x7f, 0x80, 0xff])
  await pluginTunnel.pluginTunnelSend('tun-7', 3, payload)
  assert.match(calls[0].url, /\/plugin-tunnel\/send$/)
  assert.equal(calls[0].headers['content-type'], 'application/octet-stream')
  assert.equal(calls[0].headers['x-zr-tunnel'], 'tun-7')
  assert.equal(calls[0].headers['x-zr-seq'], '3')
  assert.ok(calls[0].body instanceof Uint8Array)
  assert.equal(calls[0].body.byteLength, payload.byteLength)
  assert.deepEqual(Array.from(calls[0].body), Array.from(payload))

  await pluginTunnel.pluginTunnelClose('tun-7')
  assert.match(calls[1].url, /\/plugin-tunnel\/close$/)
  assert.equal(calls[1].headers['x-zr-tunnel'], 'tun-7')

  const ac = new AbortController()
  ac.abort()
  await assert.rejects(
    () => pluginTunnel.pluginTunnelClose('tun-7', ac.signal),
    (err) => err instanceof RelayError && err.code === 'aborted',
  )
})
