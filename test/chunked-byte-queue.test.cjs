'use strict'
const { test } = require('node:test')
const assert = require('node:assert/strict')
const { EventEmitter } = require('node:events')
const { Readable } = require('node:stream')
const net = require('node:net')
const http = require('node:http')
const path = require('node:path')
const { pathToFileURL } = require('node:url')
const { performance } = require('node:perf_hooks')
const { waitFor } = require('./helpers/plugin-bridge-harness.cjs')

const queueModUrl = pathToFileURL(path.join(__dirname, '..', 'lib', 'chunked-byte-queue.js')).href
const tunnelModUrl = pathToFileURL(path.join(__dirname, '..', 'lib', 'plugin-tunnel.js')).href
const bridgeModUrl = pathToFileURL(path.join(__dirname, '..', 'lib', 'plugin-bridge.js')).href

function buildWsFrame(opcode, fin, payloadBuf, masked) {
  const b0 = (fin ? 0x80 : 0x00) | (opcode & 0x0f)
  const maskBit = masked ? 0x80 : 0x00
  const len = payloadBuf.length
  let hdr
  if (len < 126) {
    hdr = Buffer.from([b0, maskBit | len])
  } else if (len < 65536) {
    hdr = Buffer.alloc(4)
    hdr[0] = b0
    hdr[1] = maskBit | 126
    hdr.writeUInt16BE(len, 2)
  } else {
    hdr = Buffer.alloc(10)
    hdr[0] = b0
    hdr[1] = maskBit | 127
    hdr.writeBigUInt64BE(BigInt(len), 2)
  }
  if (!masked) return Buffer.concat([hdr, payloadBuf])
  const mask = Buffer.from([0x12, 0x34, 0x56, 0x78])
  const out = Buffer.from(payloadBuf)
  for (let i = 0; i < out.length; i += 1) out[i] ^= mask[i % 4]
  return Buffer.concat([hdr, mask, out])
}

function splitBuffer(buf, sizes) {
  const parts = []
  let offset = 0
  let idx = 0
  while (offset < buf.length) {
    const size = sizes[idx % sizes.length]
    parts.push(buf.subarray(offset, Math.min(buf.length, offset + size)))
    offset += size
    idx += 1
  }
  return parts
}

function startRawUpstream() {
  const state = { connections: [] }
  const hooks = { onConnection: null }
  const server = net.createServer((socket) => {
    const entry = { socket, head: '', headDone: false, received: [] }
    state.connections.push(entry)
    socket.on('error', () => {})
    socket.on('data', (chunk) => {
      if (!entry.headDone) {
        entry.head += chunk.toString('utf8')
        const idx = entry.head.indexOf('\r\n\r\n')
        if (idx !== -1) {
          entry.headDone = true
          const rest = entry.head.slice(idx + 4)
          entry.head = entry.head.slice(0, idx)
          if (rest.length > 0) entry.received.push(Buffer.from(rest, 'utf8'))
          hooks.onConnection?.(entry)
        }
      } else {
        entry.received.push(Buffer.from(chunk))
      }
    })
  })
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      resolve({
        server,
        state,
        hooks,
        port: server.address().port,
        stop: () => new Promise((done) => {
          for (const c of state.connections) c.socket.destroy()
          server.close(done)
        }),
      })
    })
  })
}

test('ChunkedByteQueue: zero-copy single-chunk slices, multi-chunk shift, discard, clear, and cursor compaction', async () => {
  const { ChunkedByteQueue } = await import(queueModUrl)
  const q = new ChunkedByteQueue()

  assert.equal(q.length, 0)
  assert.equal(q.peekHeader(4).length, 0)
  assert.equal(q.shift(4).length, 0)
  assert.equal(q.discard(4), 0)

  // Empty chunk is ignored
  q.push(Buffer.alloc(0))
  assert.equal(q.length, 0)

  // Single-chunk zero-copy subarray
  const backing = Buffer.from('abcdefghij')
  q.push(backing)
  assert.equal(q.length, 10)

  const peek = q.peekHeader(4)
  assert.equal(peek.toString('utf8'), 'abcd')
  assert.equal(peek.buffer, backing.buffer, 'peekHeader within head chunk returns zero-copy subarray')
  assert.equal(peek.byteOffset, backing.byteOffset)
  assert.equal(q.length, 10, 'peekHeader does not consume bytes')

  const first = q.shift(3)
  assert.equal(first.toString('utf8'), 'abc')
  assert.equal(first.buffer, backing.buffer, 'shift within head chunk returns zero-copy subarray')
  assert.equal(first.byteOffset, backing.byteOffset)
  assert.equal(q.length, 7)

  // Push second chunk and test cross-chunk peekHeader + shift
  q.push(new Uint8Array(Buffer.from('KLMNO')))
  assert.equal(q.length, 12)
  assert.equal(q.peekHeader(10).toString('utf8'), 'defghijKLM')
  assert.equal(q.shift(9).toString('utf8'), 'defghijKL')
  assert.equal(q.length, 3)
  assert.equal(q.discard(2), 2)
  assert.equal(q.length, 1)
  assert.equal(q.shift(5).toString('utf8'), 'O')
  assert.equal(q.length, 0)

  // Compaction without Array.prototype.shift()
  const origArrayShift = Array.prototype.shift
  let arrayShiftCalls = 0
  Array.prototype.shift = function (...args) {
    arrayShiftCalls += 1
    return origArrayShift.apply(this, args)
  }
  try {
    for (let i = 0; i < 200; i += 1) {
      q.push(Buffer.from([i & 0xff, (i + 1) & 0xff]))
    }
    for (let i = 0; i < 150; i += 1) {
      const pair = q.shift(2)
      assert.equal(pair[0], i & 0xff)
      assert.equal(pair[1], (i + 1) & 0xff)
    }
    assert.equal(arrayShiftCalls, 0, 'ChunkedByteQueue must never call Array.prototype.shift()')
    assert.equal(q.length, 100)
    q.clear()
    assert.equal(q.length, 0)
  } finally {
    Array.prototype.shift = origArrayShift
  }
})

test('ChunkedByteQueue.indexOf: finds HEADER_END across arbitrary chunk splits and false prefixes', async () => {
  const { ChunkedByteQueue } = await import(queueModUrl)
  const HEADER_END = Buffer.from('\r\n\r\n', 'utf8')

  const cases = [
    ['HTTP/1.1 101 Switching Protocols\r', '\n\r\nBODY'],
    ['HTTP/1.1 101 Switching Protocols\r\n', '\r\nBODY'],
    ['HTTP/1.1 101 Switching Protocols\r\n\r', '\nBODY'],
    ['HTTP/1.1 101', '\r', '\n', '\r', '\n', 'BODY'],
    // False prefix ending in \r\n\r right before real \r\n\r\n across chunks
    ['HEAD\r\n\r', '\r\n\r\nTAIL'],
    ['HEAD\r\n', '\r', '\r', '\n', '\r', '\n', 'TAIL'],
  ]

  for (const parts of cases) {
    const full = Buffer.concat(parts.map((s) => Buffer.from(s, 'utf8')))
    const expected = full.indexOf(HEADER_END)
    const q = new ChunkedByteQueue()
    for (const part of parts) q.push(Buffer.from(part, 'utf8'))
    assert.equal(q.indexOf(HEADER_END), expected, `mismatch for parts ${JSON.stringify(parts)}`)

    // Also verify with non-zero headOffset after shifting 2 bytes
    q.shift(2)
    assert.equal(q.indexOf(HEADER_END), expected - 2, `mismatch after headOffset shift for ${JSON.stringify(parts)}`)
  }

  // Not found when incomplete
  const incomplete = new ChunkedByteQueue()
  incomplete.push(Buffer.from('HTTP/1.1 101\r\n', 'utf8'))
  incomplete.push(Buffer.from('\r', 'utf8'))
  assert.equal(incomplete.indexOf(HEADER_END), -1)
})

test('parseRfc6455FramesFromQueue: handles split 2/4/10-byte headers, split 4-byte mask, and matches parseRfc6455Frames', async () => {
  const { ChunkedByteQueue } = await import(queueModUrl)
  const { parseRfc6455Frames, parseRfc6455FramesFromQueue } = await import(tunnelModUrl)

  const smallPayload = Buffer.from('{"op":"ping","id":"s1"}')
  const mediumPayload = Buffer.from(JSON.stringify({ op: 'watch', pad: 'a'.repeat(300) }))
  const largePayload = Buffer.from(JSON.stringify({ op: 'sync', pad: 'b'.repeat(70_000) }))

  const testCases = [
    { name: '2-byte header + 4-byte mask split 1 byte at a time', frame: buildWsFrame(0x1, true, smallPayload, true), splits: [1] },
    { name: '4-byte header (len=126) + mask split across 2+1+2+3 bytes', frame: buildWsFrame(0x1, true, mediumPayload, true), splits: [2, 1, 2, 3, 64] },
    { name: '10-byte header (len=127) + mask split across 3+3+4+2+2+4096 bytes', frame: buildWsFrame(0x2, true, largePayload, true), splits: [3, 3, 4, 2, 2, 4096] },
    { name: 'unmasked 10-byte header split across 1-byte header chunks', frame: buildWsFrame(0x1, false, largePayload, false), splits: [1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 8192] },
  ]

  for (const tc of testCases) {
    const q = new ChunkedByteQueue()
    const chunks = splitBuffer(tc.frame, tc.splits)
    const collected = []
    for (let i = 0; i < chunks.length; i += 1) {
      q.push(chunks[i])
      const res = parseRfc6455FramesFromQueue(q)
      assert.equal(res.violated, false, tc.name)
      collected.push(...res.frames)
      if (i < chunks.length - 1) {
        assert.equal(collected.length, 0, `${tc.name}: must not emit frame before final chunk`)
      }
    }
    assert.equal(collected.length, 1, tc.name)
    assert.equal(q.length, 0, tc.name)

    const baseline = parseRfc6455Frames(tc.frame)
    assert.equal(baseline.violated, false)
    assert.equal(baseline.frames.length, 1)
    assert.equal(collected[0].opcode, baseline.frames[0].opcode)
    assert.equal(collected[0].fin, baseline.frames[0].fin)
    assert.deepEqual(collected[0].payload, baseline.frames[0].payload)
    assert.deepEqual(collected[0].raw, baseline.frames[0].raw)
  }
})

test('parseRfc6455FramesFromQueue: immediately flags violated=true on oversize declared length once 10-byte header arrives', async () => {
  const { ChunkedByteQueue } = await import(queueModUrl)
  const { MAX_GATE_FRAME_BYTES, parseRfc6455FramesFromQueue } = await import(tunnelModUrl)

  const oversizeHeader = Buffer.alloc(10)
  oversizeHeader[0] = 0x81 // FIN + text
  oversizeHeader[1] = 0x80 | 127 // masked + 64-bit length
  oversizeHeader.writeBigUInt64BE(BigInt(MAX_GATE_FRAME_BYTES + 1), 2)

  const q = new ChunkedByteQueue()
  // First 4 bytes: incomplete 10-byte header -> not violated yet
  q.push(oversizeHeader.subarray(0, 4))
  assert.deepEqual(parseRfc6455FramesFromQueue(q), { frames: [], violated: false })

  // Remaining 6 header bytes (still 0 payload bytes!) -> immediate violation
  q.push(oversizeHeader.subarray(4))
  assert.deepEqual(parseRfc6455FramesFromQueue(q), { frames: [], violated: true })
})

test('plugin-tunnel: json-body gate admits multi-chunk split frame and immediately rejects oversize header', async () => {
  const registryMod = await import(bridgeModUrl)
  const tunnelMod = await import(tunnelModUrl)
  const decl = {
    plugin: 'chunk-ws',
    version: '1.0.0',
    routes: [
      { path: '/chunk/ws', scope: 'session', upgrade: true, locator: { in: 'json-body', fields: ['threadIds'] } },
    ],
  }
  const declared = registryMod.normalizeDeclaration(decl)
  const registry = registryMod.createBridgeRegistry()
  registry.register(decl)
  const upstream = await startRawUpstream()
  upstream.hooks.onConnection = (entry) => {
    entry.socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n')
  }
  const tunnel = tunnelMod.createPluginTunnel({
    bridge: { registry, getConsent: () => ({ 'chunk-ws': true }), loopback: { cookieHeader: async () => 'dsh-auth=t' } },
    getTarget: () => ({ protocol: 'http:', port: upstream.port }),
    isAccessible: (id) => id === 'session-shared',
    heartbeatMs: 15_000,
  })
  const server = http.createServer((req, res) => {
    const route = new URL(req.url ?? '/', 'http://x').pathname
    if (route.endsWith('/open')) void tunnel.open(req, res)
    else if (route.endsWith('/send')) void tunnel.send(req, res)
    else if (route.endsWith('/close')) void tunnel.close(req, res)
    else { res.writeHead(404); res.end() }
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const base = `http://127.0.0.1:${server.address().port}`

  const openGated = async () => {
    const res = await fetch(`${base}/open`, {
      method: 'POST',
      headers: {
        'x-zen-remote-device': 'dev-1',
        'x-zr-plugin': 'chunk-ws',
        'x-zr-plugin-version': '1.0.0',
        'x-zr-plugin-digest': declared.digest,
        'x-zr-path': '/chunk/ws',
        'content-type': 'application/json',
      },
      body: JSON.stringify({ headers: { 'sec-websocket-key': 'dGhlIHNhbXBsZSBub25jZQ==', 'sec-websocket-version': '13' } }),
    })
    assert.equal(res.status, 200)
    const reader = res.body.getReader()
    const first = Buffer.from((await reader.read()).value).toString('utf8')
    return { id: JSON.parse(first.split('\n')[0]).tunnel, reader }
  }
  const sendChunk = (id, seq, body) => fetch(`${base}/send`, {
    method: 'POST',
    headers: { 'x-zen-remote-device': 'dev-1', 'x-zr-tunnel': id, 'x-zr-seq': String(seq), 'content-type': 'application/octet-stream' },
    body,
  })

  try {
    // 1. Multi-chunk valid frame split across header, mask, and payload
    const t1 = await openGated()
    try {
      await waitFor(() => upstream.state.connections.length === 1 && upstream.state.connections[0].headDone)
      const payload = Buffer.from(JSON.stringify({ op: 'watch', threadIds: ['session-shared'], pad: 'x'.repeat(500) }))
      const frame = buildWsFrame(0x1, true, payload, true)
      // Split right inside the 4-byte header and 4-byte mask
      const parts = [frame.subarray(0, 3), frame.subarray(3, 6), frame.subarray(6, 200), frame.subarray(200)]
      for (let seq = 0; seq < parts.length; seq += 1) {
        const res = await sendChunk(t1.id, seq, parts[seq])
        assert.equal(res.status, 200)
      }
      await waitFor(() => Buffer.concat(upstream.state.connections[0].received).length === frame.length)
      assert.deepEqual(Buffer.concat(upstream.state.connections[0].received), frame)
    } finally {
      await t1.reader.cancel().catch(() => {})
    }

    // 2. Oversize declared header rejected immediately with 400 bad-request
    const t2 = await openGated()
    try {
      const oversizeHeader = Buffer.alloc(10)
      oversizeHeader[0] = 0x81
      oversizeHeader[1] = 0x80 | 127
      oversizeHeader.writeBigUInt64BE(BigInt(tunnelMod.MAX_GATE_FRAME_BYTES + 1), 2)
      assert.equal((await sendChunk(t2.id, 0, oversizeHeader.subarray(0, 5))).status, 200)
      const rejected = await sendChunk(t2.id, 1, oversizeHeader.subarray(5))
      assert.equal(rejected.status, 400)
      assert.equal((await rejected.json()).error.code, 'bad-request')
    } finally {
      await t2.reader.cancel().catch(() => {})
    }
  } finally {
    server.closeAllConnections()
    await new Promise((done) => server.close(done))
    await upstream.stop()
  }
})

test('plugin-tunnel: downstream backpressure pumps across TUNNEL_DOWN_CHUNK_BYTES without per-chunk Buffer.concat and flushes on close', async () => {
  const registryMod = await import(bridgeModUrl)
  const tunnelMod = await import(tunnelModUrl)
  const decl = {
    plugin: 'bp-ws',
    version: '1.0.0',
    routes: [{ path: '/bp/ws', scope: 'session', upgrade: true }],
  }
  const declared = registryMod.normalizeDeclaration(decl)
  const registry = registryMod.createBridgeRegistry()
  registry.register(decl)
  const upstream = await startRawUpstream()

  const chunksToSend = [
    Buffer.alloc(20 * 1024, 0x31),
    Buffer.alloc(20 * 1024, 0x32),
    Buffer.alloc(20 * 1024, 0x33),
    Buffer.alloc(20 * 1024, 0x34),
    Buffer.alloc(20 * 1024, 0x35),
  ]
  const expectedTotal = Buffer.concat(chunksToSend)

  upstream.hooks.onConnection = (entry) => {
    for (const c of chunksToSend) entry.socket.write(c)
  }

  const tunnel = tunnelMod.createPluginTunnel({
    bridge: { registry, getConsent: () => ({}), loopback: { cookieHeader: async () => 'dsh-auth=t' } },
    getTarget: () => ({ protocol: 'http:', port: upstream.port }),
    isAccessible: (id) => id === 'session-shared',
    heartbeatMs: 15_000,
  })

  const req = Readable.from([Buffer.from(JSON.stringify({ headers: { 'sec-websocket-key': 'dGhlIHNhbXBsZSBub25jZQ==', 'sec-websocket-version': '13' } }))])
  req.headers = {
    'x-zen-remote-device': 'dev-1',
    'x-zr-plugin': 'bp-ws',
    'x-zr-plugin-version': '1.0.0',
    'x-zr-plugin-digest': declared.digest,
    'x-zr-path': '/bp/ws',
    'x-zr-query': 'sessionId=session-shared',
  }

  const res = new EventEmitter()
  const writtenData = []
  let backpressured = true
  res.destroyed = false
  res.writableEnded = false
  res.writeHead = () => {}
  res.end = () => { res.writableEnded = true }
  res.write = (buf) => {
    const parsed = JSON.parse(Buffer.from(buf).toString('utf8'))
    if (parsed.type === 'data') {
      const raw = Buffer.from(parsed.b64, 'base64')
      assert.ok(raw.length <= tunnelMod.TUNNEL_DOWN_CHUNK_BYTES, 'every data line must respect TUNNEL_DOWN_CHUNK_BYTES')
      writtenData.push(raw)
      if (backpressured) return false
    }
    return true
  }

  const origConcat = Buffer.concat
  let concatCalls = 0
  try {
    await tunnel.open(req, res)
    await waitFor(() => writtenData.length >= 1)

    // Spy on Buffer.concat while releasing backpressure and draining remaining chunks
    Buffer.concat = function (...args) {
      concatCalls += 1
      return origConcat.apply(this, args)
    }
    backpressured = false
    res.emit('drain')
    await waitFor(() => writtenData.reduce((sum, b) => sum + b.length, 0) === expectedTotal.length, 1500)
    Buffer.concat = origConcat

    assert.equal(concatCalls, 0, 'downstream backpressure pump must not call Buffer.concat')
    assert.deepEqual(Buffer.concat(writtenData), expectedTotal)
  } finally {
    Buffer.concat = origConcat
    res.emit('close')
    await upstream.stop()
  }
})

test('benchmark regression: 1 MiB masked frame in 64x16 KiB chunks avoids quadratic Buffer.concat and runs linearly', async () => {
  const { ChunkedByteQueue } = await import(queueModUrl)
  const { MAX_GATE_FRAME_BYTES, parseRfc6455Frames, parseRfc6455FramesFromQueue } = await import(tunnelModUrl)

  const payload = Buffer.alloc(MAX_GATE_FRAME_BYTES, 0x61)
  const frame = buildWsFrame(0x1, true, payload, true)
  const chunks = splitBuffer(frame, [16 * 1024])
  assert.ok(chunks.length >= 64, '1 MiB frame split into >= 64 chunks of 16 KiB')

  // 1. Verify zero Buffer.concat calls and <= 2 MiB copied bytes on queue path
  const origConcat = Buffer.concat
  let queueConcatCalls = 0
  let queueConcatBytes = 0
  Buffer.concat = function (list, totalLength) {
    queueConcatCalls += 1
    for (const item of list) queueConcatBytes += item.length
    return origConcat.call(this, list, totalLength)
  }
  let queueResult
  try {
    const q = new ChunkedByteQueue()
    for (const c of chunks) {
      q.push(c)
      const parsed = parseRfc6455FramesFromQueue(q)
      assert.equal(parsed.violated, false)
      if (parsed.frames.length > 0) queueResult = parsed.frames[0]
    }
    assert.equal(q.length, 0)
  } finally {
    Buffer.concat = origConcat
  }

  assert.equal(queueConcatCalls, 0, 'queue frame reassembly must not call Buffer.concat per chunk')
  assert.equal(queueConcatBytes, 0)
  assert.ok(queueResult)
  assert.deepEqual(queueResult.payload, payload)

  // 2. Compare wall-clock & byte-copy cost against the quadratic Buffer.concat baseline
  let baselineConcatBytes = 0
  const ITERATIONS = 10

  const tBaseStart = performance.now()
  for (let iter = 0; iter < ITERATIONS; iter += 1) {
    let acc = Buffer.alloc(0)
    for (const c of chunks) {
      baselineConcatBytes += acc.length + c.length
      acc = Buffer.concat([acc, c])
      const parsed = parseRfc6455Frames(acc)
      acc = acc.subarray(parsed.consumed)
    }
  }
  const baseMs = performance.now() - tBaseStart

  const tQueueStart = performance.now()
  for (let iter = 0; iter < ITERATIONS; iter += 1) {
    const q = new ChunkedByteQueue()
    for (const c of chunks) {
      q.push(c)
      parseRfc6455FramesFromQueue(q)
    }
  }
  const queueMs = performance.now() - tQueueStart

  const baselineBytesPerFrame = baselineConcatBytes / ITERATIONS
  assert.ok(
    baselineBytesPerFrame > 30 * 1024 * 1024,
    `baseline should copy >30 MiB per 1 MiB frame (measured ${(baselineBytesPerFrame / (1024 * 1024)).toFixed(1)} MiB)`,
  )
  assert.ok(
    queueMs < baseMs,
    `ChunkedByteQueue (${queueMs.toFixed(1)}ms) must be faster than quadratic Buffer.concat baseline (${baseMs.toFixed(1)}ms)`,
  )
})

test('plugin-route-intercept: client startDownstream strips cross-chunk HEADER_END and socket.on(data) parses split frames', async () => {
  const { installPluginRouteIntercept } = await import(pathToFileURL(path.join(__dirname, '..', 'lib', 'plugin-route-intercept.js')).href)
  const { createBridgeRegistry } = await import(bridgeModUrl)
  const { parseRfc6455Frames } = await import(tunnelModUrl)
  const { toVirtual } = await import(pathToFileURL(path.join(__dirname, '..', 'lib', 'virtual-id.js')).href)

  const serverId = 'aabb1122'
  const decl = {
    plugin: 'ws-json-client',
    version: '1.0.0',
    routes: [
      {
        path: '/ws/json',
        scope: 'session',
        upgrade: true,
        locator: { in: 'json-body', fields: ['threadIds'] },
        rewriteIds: true,
      },
    ],
  }
  const registry = createBridgeRegistry()
  registry.register(decl)

  const upgrades = new Map([['/ws/json', { handler: () => {} }]])
  const webServer = {
    match: () => null,
    exact: new Map(),
    prefixes: new Map(),
    upgrades,
  }

  const upstreamSent = []
  const downstreamPayload = Buffer.from(JSON.stringify({ ok: true, id: 'session-real-1' }), 'utf8')
  const downstreamFrame = buildWsFrame(0x1, true, downstreamPayload, false)

  const relay = {
    pluginTunnelOpen: async () => ({
      tunnel: 'tun-1',
      frames: (async function* () {
        // Split HTTP 101 HEADER_END (\r\n\r\n) across multiple chunks
        yield Buffer.from('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r', 'utf8')
        yield Buffer.from('\n\r', 'utf8')
        yield Buffer.from('\n', 'utf8')
        // Split server WebSocket frame across multiple chunks
        yield downstreamFrame.subarray(0, 1)
        yield downstreamFrame.subarray(1, 5)
        yield downstreamFrame.subarray(5)
      })(),
    }),
    pluginTunnelSend: async (_tunnel, _seq, bytes) => {
      upstreamSent.push(Buffer.from(bytes))
    },
    pluginTunnelClose: async () => {},
  }

  const handle = installPluginRouteIntercept({
    webServer,
    registry,
    relay,
    getServerId: () => serverId,
    getStatus: () => [{ plugin: 'ws-json-client', bridged: true, localVersion: '1.0.0', serverVersion: '1.0.0' }],
    getKnownRealIds: () => new Set(['session-real-1']),
    log: () => {},
  })

  try {
    const upgradeEntry = upgrades.get('/ws/json')
    const upgradeHandler = typeof upgradeEntry === 'function' ? upgradeEntry : upgradeEntry?.handler
    assert.equal(typeof upgradeHandler, 'function')

    const socket = new EventEmitter()
    socket.destroyed = false
    socket.writable = true
    socket.writableEnded = false
    const browserReceived = []
    socket.write = (chunk) => {
      browserReceived.push(Buffer.from(chunk))
      return true
    }
    socket.end = () => {
      socket.writableEnded = true
      socket.emit('close')
    }
    socket.destroy = () => {
      if (!socket.destroyed) {
        socket.destroyed = true
        socket.emit('close')
      }
    }

    const req = {
      url: '/ws/json',
      headers: {
        'sec-websocket-key': 'dGhlIHNhbXBsZSBub25jZQ==',
        'sec-websocket-version': '13',
      },
    }

    upgradeHandler(req, socket, Buffer.alloc(0))
    await waitFor(() => browserReceived.length >= 1)
    assert.match(browserReceived[0].toString('utf8'), /^HTTP\/1\.1 101 Switching Protocols/)

    // Send a masked browser frame split across header + mask + payload chunks
    const virtualId = toVirtual(serverId, 'session-real-1')
    const clientMsg = Buffer.from(JSON.stringify({ op: 'watch', threadIds: [virtualId] }), 'utf8')
    const clientFrame = buildWsFrame(0x1, true, clientMsg, true)
    socket.emit('data', clientFrame.subarray(0, 1))
    socket.emit('data', clientFrame.subarray(1, 4))
    socket.emit('data', clientFrame.subarray(4, 12))
    socket.emit('data', clientFrame.subarray(12))

    // Wait for upstream send and downstream rewritten frame on browser socket
    await waitFor(() => upstreamSent.length === 1 && browserReceived.length >= 2)

    const sentParsed = parseRfc6455Frames(upstreamSent[0])
    assert.equal(sentParsed.frames.length, 1)
    assert.deepEqual(JSON.parse(sentParsed.frames[0].payload.toString('utf8')), { op: 'watch', threadIds: ['session-real-1'] })

    const browserFrames = parseRfc6455Frames(Buffer.concat(browserReceived.slice(1)))
    assert.equal(browserFrames.frames.length, 1)
    assert.deepEqual(JSON.parse(browserFrames.frames[0].payload.toString('utf8')), { ok: true, id: virtualId })

    socket.destroy()
  } finally {
    handle.uninstall()
  }
})
