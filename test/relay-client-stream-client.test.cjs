'use strict'
const { test } = require('node:test')
const assert = require('node:assert/strict')
const { gzipSync } = require('node:zlib')
const { PreviewCache } = require('../lib/preview-cache.js')
const { RelayError, createRelayTransport } = require('../lib/relay-client/transport.js')
const { parseStreamLine, createRelayStreamClient } = require('../lib/relay-client/stream-client.js')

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

function makeStreamHarness(fetchImpl, overrides = {}) {
  let state = overrides.state ?? 'online'
  const failures = []
  const infoDeltas = []
  const requireCredentials = overrides.requireCredentials ?? (() => ({ url: 'https://relay.example.com', token: 'tok' }))
  const transport = createRelayTransport({
    fetchImpl,
    requestTimeoutMs: overrides.requestTimeoutMs ?? 100,
    peerRecoveryMarginMs: overrides.peerRecoveryMarginMs ?? 0,
    previewCache: new PreviewCache(),
    currentCredentials: () => ({ url: 'https://relay.example.com', token: 'tok' }),
    requireCredentials,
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
  const streamClient = createRelayStreamClient({
    transport,
    idleTimeoutMs: overrides.idleTimeoutMs ?? 200,
    defaultFirstFrameTimeoutMs: overrides.defaultFirstFrameTimeoutMs ?? 200,
    maxStreamLineBytes: overrides.maxStreamLineBytes,
    requireCredentials,
    setState: (next) => { state = next },
    noteFailure: (code) => { failures.push(code) },
    applyInfoDelta: (serverName, deviceName) => { infoDeltas.push({ serverName, deviceName }) },
  })
  return {
    streamClient,
    failures,
    infoDeltas,
    get state() { return state },
  }
}

test('parseStreamLine: classifies frame, ping/info, uplink, error, gz, and malformed gz lines', async () => {
  const decoder = new TextDecoder('utf-8')
  assert.deepEqual(await parseStreamLine(JSON.stringify({ type: 'frame', frame: { n: 1 } }), decoder), {
    kind: 'frame',
    frame: { n: 1 },
  })
  assert.deepEqual(await parseStreamLine(JSON.stringify({ type: 'ping', serverName: 'HostA', deviceName: 'DevB' }), decoder), {
    kind: 'info',
    serverName: 'HostA',
    deviceName: 'DevB',
  })
  assert.deepEqual(await parseStreamLine(JSON.stringify({ type: 'uplink', streamId: 'st-9' }), decoder), {
    kind: 'uplink',
    streamId: 'st-9',
  })
  const errVerdict = await parseStreamLine(
    JSON.stringify({ type: 'error', error: { code: 'unshared', message: 'gone', reason: 'manual' } }),
    decoder,
  )
  assert.equal(errVerdict.kind, 'error')
  assert.equal(errVerdict.error.code, 'unshared')
  assert.equal(errVerdict.error.reason, 'manual')

  const gzLine = JSON.stringify({
    type: 'gz',
    b64: gzipSync(Buffer.from(JSON.stringify({ type: 'frame', frame: 'unzipped' }))).toString('base64'),
  })
  assert.deepEqual(await parseStreamLine(gzLine, decoder), { kind: 'frame', frame: 'unzipped' })

  await assert.rejects(
    () => parseStreamLine(JSON.stringify({ type: 'gz', b64: '' }), decoder),
    (err) => err instanceof RelayError && err.code === 'bad-response',
  )
})

test('streamClient.openStream: eager credential check, line-too-large protection, and server-restart offline transition', async () => {
  const unpairedCtx = makeStreamHarness(async () => new Response(''), {
    requireCredentials: () => { throw new RelayError('unpaired', 'missing creds') },
  })
  assert.throws(() => unpairedCtx.streamClient.openStream('session', 'watch', {}), (err) => err instanceof RelayError && err.code === 'unpaired')

  const limitedCtx = makeStreamHarness(
    async () => new Response(streamFromChunks([`${JSON.stringify({ type: 'frame', frame: 'x'.repeat(200) })}\n`]), { status: 200 }),
    { maxStreamLineBytes: 64 },
  )
  await assert.rejects(
    async () => {
      for await (const _item of limitedCtx.streamClient.openStream('session', 'watch', {})) {}
    },
    (err) => err instanceof RelayError && err.code === 'line-too-large',
  )
  assert.equal(limitedCtx.state, 'online')

  const restartingCtx = makeStreamHarness(
    async () => new Response(
      streamFromChunks([`${JSON.stringify({ type: 'error', error: { code: 'server-restart', message: 'reloading' } })}\n`]),
      { status: 200 },
    ),
  )
  await assert.rejects(
    async () => {
      for await (const _item of restartingCtx.streamClient.openStream('session', 'watch', {})) {}
    },
    (err) => err instanceof RelayError && err.code === 'server-restart',
  )
  assert.equal(restartingCtx.state, 'offline')
})

test('streamClient.openStream: firstFrameTimeoutMs trips on ping-only stream and records info delta', async () => {
  const encoder = new TextEncoder()
  const ctx = makeStreamHarness(
    async (_url, init) => {
      const body = new ReadableStream({
        start(controller) {
          controller.enqueue(encoder.encode(`${JSON.stringify({ type: 'ping', serverName: 'Srv-2' })}\n`))
          init.signal.addEventListener('abort', () => {
            try { controller.error(new Error('aborted')) } catch {}
          }, { once: true })
        },
      })
      return new Response(body, { status: 200 })
    },
    { idleTimeoutMs: 500, defaultFirstFrameTimeoutMs: 35 },
  )
  const keepAlive = setTimeout(() => {}, 500)
  try {
    await assert.rejects(
      async () => {
        for await (const _item of ctx.streamClient.openStream('session', 'watch', {})) {}
      },
      (err) => err instanceof RelayError && err.code === 'offline' && /no first frame within 35 ms/.test(err.message),
    )
  } finally {
    clearTimeout(keepAlive)
  }
  assert.deepEqual(ctx.infoDeltas, [{ serverName: 'Srv-2', deviceName: undefined }])
  assert.equal(ctx.state, 'offline')
})

function makeUplinkSource() {
  const pending = []
  let waiter = null
  let ended = false
  let returned = false
  return {
    iterable: {
      [Symbol.asyncIterator]() {
        return {
          async next() {
            while (pending.length === 0 && !ended && !returned) {
              await new Promise((resolve) => { waiter = resolve })
            }
            if (pending.length > 0) return { done: false, value: pending.shift() }
            return { done: true, value: undefined }
          },
          async return() {
            returned = true
            const w = waiter
            waiter = null
            w?.()
            return { done: true, value: undefined }
          },
        }
      },
    },
    push(item) {
      pending.push(item)
      const w = waiter
      waiter = null
      w?.()
    },
    end() {
      ended = true
      const w = waiter
      waiter = null
      w?.()
    },
    get returned() {
      return returned
    },
  }
}

test('streamClient.openStream: duplex uplink enforces single-flight batching, sequential seq, and source release', async () => {
  const uplinkPosts = []
  let inFlight = 0
  let maxInFlight = 0
  let releaseFirstUplink
  let firstUplinkReceived
  const firstUplinkArrived = new Promise((resolve) => { firstUplinkReceived = resolve })
  let secondUplinkReceived
  const secondUplinkArrived = new Promise((resolve) => { secondUplinkReceived = resolve })
  let thirdUplinkReceived
  const thirdUplinkArrived = new Promise((resolve) => { thirdUplinkReceived = resolve })
  let closeDownstream
  const encoder = new TextEncoder()

  const ctx = makeStreamHarness(async (url, init) => {
    if (String(url).endsWith('/stream')) {
      const body = new ReadableStream({
        start(controller) {
          controller.enqueue(encoder.encode(`${JSON.stringify({ type: 'uplink', streamId: 'dup-1' })}\n`))
          closeDownstream = () => {
            controller.enqueue(encoder.encode(`${JSON.stringify({ type: 'end' })}\n`))
            controller.close()
          }
        },
      })
      return new Response(body, { status: 200 })
    }
    const parsed = JSON.parse(String(init.body))
    uplinkPosts.push(parsed)
    inFlight += 1
    if (inFlight > maxInFlight) maxInFlight = inFlight
    try {
      if (uplinkPosts.length === 1) {
        firstUplinkReceived()
        await new Promise((resolve) => { releaseFirstUplink = resolve })
      } else if (uplinkPosts.length === 2) {
        secondUplinkReceived()
      } else if (uplinkPosts.length === 3) {
        thirdUplinkReceived()
        if (parsed.end === true) setTimeout(() => closeDownstream?.(), 5)
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 })
    } finally {
      inFlight -= 1
    }
  })

  const up = makeUplinkSource()
  up.push({ key: 'a' })

  const consumePromise = (async () => {
    for await (const _frame of ctx.streamClient.openStream('terminal', 'attach', {}, undefined, { uplink: up.iterable })) {
      // consumes until downstream end
    }
  })()

  await firstUplinkArrived
  assert.deepEqual(uplinkPosts[0], { streamId: 'dup-1', seq: 1, items: [{ key: 'a' }] })

  // Push two more frames while seq 1 is in flight: single-flight must hold them until seq 1 completes.
  up.push({ key: 'b' })
  up.push({ key: 'c' })
  await new Promise((resolve) => setTimeout(resolve, 15))
  assert.equal(uplinkPosts.length, 1)
  assert.equal(maxInFlight, 1)

  releaseFirstUplink()
  await secondUplinkArrived
  assert.deepEqual(uplinkPosts[1], { streamId: 'dup-1', seq: 2, items: [{ key: 'b' }, { key: 'c' }] })
  assert.equal(maxInFlight, 1)

  up.end()
  await thirdUplinkArrived
  assert.deepEqual(uplinkPosts[2], { streamId: 'dup-1', seq: 3, end: true })

  await consumePromise
  assert.deepEqual(uplinkPosts.map((p) => p.seq), [1, 2, 3])
  assert.equal(maxInFlight, 1)
  assert.equal(up.returned, true)
  assert.equal(ctx.state, 'online')
})

test('streamClient.openStream: duplex uplink 409 out-of-order refusal aborts downstream, surfaces original code, and releases uplink', async () => {
  const encoder = new TextEncoder()
  let downstreamAborted = false
  const ctx = makeStreamHarness(async (url, init) => {
    if (String(url).endsWith('/stream')) {
      const body = new ReadableStream({
        start(controller) {
          controller.enqueue(encoder.encode(`${JSON.stringify({ type: 'uplink', streamId: 'dup-refuse' })}\n`))
          init.signal.addEventListener('abort', () => {
            downstreamAborted = true
            try { controller.error(new Error('aborted')) } catch {}
          }, { once: true })
        },
      })
      return new Response(body, { status: 200 })
    }
    return new Response(
      JSON.stringify({ ok: false, error: { code: 'out-of-order', message: 'expected seq 1' } }),
      { status: 409, headers: { 'content-type': 'application/json' } },
    )
  })

  const up = makeUplinkSource()
  up.push({ key: 'x' })

  await assert.rejects(
    async () => {
      for await (const _frame of ctx.streamClient.openStream('terminal', 'attach', {}, undefined, { uplink: up.iterable })) {
        // should reject with uplink refusal
      }
    },
    (err) => err instanceof RelayError && err.code === 'out-of-order' && err.status === 409,
  )
  assert.equal(downstreamAborted, true)
  assert.equal(up.returned, true)
  assert.equal(ctx.state, 'online')
})
