import assert from 'node:assert/strict'
import { generateKeyPairSync, createHash } from 'node:crypto'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'
import ts from 'typescript'
import { PeerArqSession } from '../lib/peer/arq.js'
import { generatePeerIdentity } from '../lib/peer/crypto.js'
import { PeerEdgeRelay, RelayLineReporter, probeEdgePing, probeEdgeSample, probeEdgeSampleResult, relayLineKey, validateEdgeProbeOrigin } from '../lib/peer/edge-relay.js'
import { PeerMux } from '../lib/peer/mux.js'
import { egressTagForEndpoint, egressTagForIp } from '../lib/peer/punch.js'
import { encodeFrameHeader, PEER_FRAME_MAGIC, PEER_FRAME_VERSION, PeerFrameType } from '../lib/peer/wire.js'
import { waitFor } from './helpers/wait.cjs'
import { createCleanupStack } from './helpers/cleanup.cjs'

function encodeWsText(text) {
  const payload = Buffer.from(text, 'utf8')
  const header = payload.length < 126
    ? Buffer.from([0x81, payload.length])
    : Buffer.from([0x81, 126, (payload.length >> 8) & 0xff, payload.length & 0xff])
  return Buffer.concat([header, payload])
}

function encodeWsPong(payload) {
  const body = payload.length < 126 ? payload : payload.subarray(0, 125)
  return Buffer.concat([Buffer.from([0x8a, body.length]), body])
}

function safeSocketWrite(socket, data) {
  if (socket.destroyed || !socket.writable) return false
  try {
    socket.write(data)
    return true
  } catch {
    return false
  }
}

function testIdentity() {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519')
  const pubHex = publicKey.export({ type: 'spki', format: 'der' }).subarray(-32).toString('hex')
  const privHex = privateKey.export({ type: 'pkcs8', format: 'der' }).subarray(-32).toString('hex')
  const nodeId = createHash('sha256').update(Buffer.from(pubHex, 'hex')).digest().subarray(0, 4).toString('hex')
  return { nodeId, publicKeyHex: pubHex, privateKeyHex: privHex }
}

test('idle edge discovery backs off and active DATA frames do not trigger fast-probe storm', async (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1000 })
  const catalog = {
    type: 'relay-catalog',
    relays: [{ relayId: 'one', origin: 'http://127.0.0.1:39101' }, { relayId: 'two', origin: 'http://127.0.0.1:39102' }],
    residences: [{ relayId: 'one', nodeId: '01234567', generation: 1, expiresAt: 900_000 }],
  }
  let probeCalls = 0
  const controls = []
  const relay = new PeerEdgeRelay({
    identity: testIdentity(),
    probeImpl: async () => { probeCalls += 1; return 25 },
    control(message) {
      controls.push(message)
      if (message.type === 'relay-ticket') relay.handle({ type: 'relay-ticket', requestId: message.requestId, ticket: null })
      if (message.type === 'relay-catalog') relay.handle(catalog)
    },
    receive() {},
    routeChanged() {},
    receiveRouteChanged() {},
  })
  t.after(() => relay.reset())
  relay.handle(catalog)
  await new Promise(setImmediate)
  assert.equal(probeCalls, 2)
  assert.equal(relay.probes.length, 2)
  assert.equal(controls.filter(({ type }) => type === 'relay-ticket').length, 0, 'unreachable edges must not request tickets before challenge')
  // Send a DATA frame: must NOT shorten idle polling interval to 1.5s
  const fakeData = Buffer.concat([
    encodeFrameHeader({
      magic: PEER_FRAME_MAGIC,
      version: PEER_FRAME_VERSION,
      frameType: PeerFrameType.DATA,
      srcNodeId: 'abcdef01',
      dstNodeId: '01234567',
      streamId: 1,
      seq: 1n,
      ack: 0,
    }),
    Buffer.alloc(16),
  ])
  relay.trySend(fakeData)
  t.mock.timers.tick(30_000)
  await new Promise(setImmediate)
  assert.ok(controls.some(({ type }) => type === 'relay-catalog'))
  const idleProbes = probeCalls
  // Confirm active DATA frames do not trigger a fast-probe storm (1.5s/3s):
  t.mock.timers.tick(3_000)
  await new Promise(setImmediate)
  assert.equal(probeCalls, idleProbes)
  // Offline backoff remains bounded <= 60s instead of dropping to a 5m cliff:
  for (let i = 0; i < 70; i += 1) {
    t.mock.timers.tick(1_000)
    await new Promise(setImmediate)
  }
  assert.ok(probeCalls >= idleProbes + 2, `expected bounded offline probes within 70s (got ${probeCalls} vs idle ${idleProbes})`)
  assert.equal(controls.some(({ purpose }) => purpose === 'send'), true)
})

test('probeEdgePing uses direct HTTP and measures keep-alive second sample', async () => {
  let hits = 0
  const server = http.createServer((req, res) => {
    if (req.url === '/edge/v1/ping') {
      hits += 1
      res.writeHead(204).end()
      return
    }
    res.writeHead(404).end()
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address()
  try {
    const rtt = await probeEdgePing(`http://127.0.0.1:${port}`)
    assert.equal(typeof rtt, 'number')
    assert.ok(rtt >= 0)
    assert.equal(hits, 2)
  } finally {
    await new Promise((resolve) => server.close(resolve))
  }
})

test('single ping miss does not bypass hysteresis while receiver WS is open, and dial failure clears candidate', async (t) => {
  const cleanup = createCleanupStack(t)
  const identity = testIdentity()
  const edge2Origin = await startMockRelayEdgeServer(cleanup, { generation: 2 })
  const edge2Port = Number(new URL(edge2Origin).port)
  let edge2UpgradeRequests = 0
  const origHttpRequest = http.request
  t.mock.method(http, 'request', function mockHttpRequest(...args) {
    const first = args[0]
    const second = args[1]
    const opts = typeof first === 'string' || first instanceof URL
      ? (second && typeof second === 'object' ? second : {})
      : (first && typeof first === 'object' ? first : {})
    const parsedUrl = typeof first === 'string'
      ? new URL(first)
      : first instanceof URL
        ? first
        : null
    const port = parsedUrl ? Number(parsedUrl.port) : Number(opts.port)
    const reqPath = parsedUrl ? parsedUrl.pathname : opts.path
    const upgrade = Object.entries(opts.headers ?? {}).find(([k]) => k.toLowerCase() === 'upgrade')?.[1]
    if (port === edge2Port && reqPath === '/edge/v1/ws' && String(upgrade ?? '').toLowerCase() === 'websocket') {
      edge2UpgradeRequests += 1
    }
    return origHttpRequest.apply(this, args)
  })
  const sockets = new Set()
  const server = http.createServer((_req, res) => res.writeHead(404).end())
  server.on('upgrade', (req, socket) => {
    if (req.url !== '/edge/v1/ws') {
      socket.destroy()
      return
    }
    const key = req.headers['sec-websocket-key']
    if (typeof key !== 'string') {
      socket.destroy()
      return
    }
    const accept = createHash('sha1').update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest('base64')
    sockets.add(socket)
    socket.on('error', () => {})
    socket.on('close', () => sockets.delete(socket))
    safeSocketWrite(
      socket,
      `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`,
    )
    safeSocketWrite(socket, encodeWsText(JSON.stringify({ type: 'challenge', challengeHex: 'ab'.repeat(32) })))
    socket.once('data', () => {
      safeSocketWrite(socket, encodeWsText(JSON.stringify({ type: 'ready', purpose: 'receive', generation: 1, stun: { primaryPort: 19393, altPort: 19394 } })))
    })
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const edgePort = server.address().port

  let round = 0
  let probeCalls = 0
  const controls = []
  const relay = new PeerEdgeRelay({
    identity,
    probeImpl: async (origin) => {
      probeCalls += 1
      if (origin.endsWith(`:${edgePort}`)) {
        // Round 1: edge1 responds 80ms; Round 2: edge1 misses once; Round 3: edge1 responds 80ms;
        // Rounds 4 & 5: edge2 is faster (10ms) for 2 rounds, triggering switch attempt (which fails dial).
        return round === 2 ? null : 80
      }
      return round >= 4 ? 10 : 90
    },
    control(message) {
      controls.push(message)
      if (message.type === 'relay-ticket') {
        const ticket = message.relayId === 'edge1' ? 'ticket-1' : null
        relay.handle({ type: 'relay-ticket', requestId: message.requestId, ticket })
      }
    },
    receive() {},
    routeChanged() {},
    receiveRouteChanged() {},
  })

  try {
    const catalog = {
      type: 'relay-catalog',
      relays: [
        { relayId: 'edge1', origin: `http://127.0.0.1:${edgePort}` },
        { relayId: 'edge2', origin: edge2Origin },
      ],
      residences: [],
    }
    round = 1
    relay.handle(catalog)
    await waitFor(() => relay.relayId === 'edge1', { timeoutMs: 3000, label: 'edge1 initial connect' })
    assert.equal(relay.relayId, 'edge1')

    // Single transient ping miss on edge1 must NOT switch to edge2
    const beforeRound2 = probeCalls
    round = 2
    relay.handle(catalog)
    await waitFor(
      () => probeCalls >= beforeRound2 + 2 && relay.probes.find((p) => p.relayId === 'edge1')?.rttMs === null,
      { timeoutMs: 3000, label: 'round 2 probe completion' },
    )
    await new Promise(setImmediate)
    assert.equal(relay.relayId, 'edge1')
    assert.equal(edge2UpgradeRequests, 0)
    assert.equal(controls.filter((c) => c.type === 'relay-ticket' && c.relayId === 'edge2').length, 0)

    // Rounds 4 & 5: edge2 qualifies (10ms vs 80ms), tries dial -> ticket null -> clears candidate
    const beforeRound4 = probeCalls
    round = 4
    relay.handle(catalog)
    await waitFor(
      () => probeCalls >= beforeRound4 + 2 && relay.probes.find((p) => p.relayId === 'edge2')?.rttMs === 10,
      { timeoutMs: 3000, label: 'round 4 probe completion' },
    )
    await new Promise(setImmediate)
    round = 5
    relay.handle(catalog)
    await waitFor(
      () => controls.filter((c) => c.type === 'relay-ticket' && c.relayId === 'edge2').length === 1,
      { timeoutMs: 3000, label: 'round 5 edge2 ticket request' },
    )
    assert.equal(edge2UpgradeRequests, 1)
    assert.equal(controls.filter((c) => c.type === 'relay-ticket' && c.relayId === 'edge2').length, 1)
    // Next round starts streak from 1 again instead of retrying dial immediately on 1 sample
    const beforeRound6 = probeCalls
    round = 6
    relay.handle(catalog)
    await waitFor(
      () => probeCalls >= beforeRound6 + 2,
      { timeoutMs: 3000, label: 'round 6 probe completion' },
    )
    await new Promise(setImmediate)
    assert.equal(edge2UpgradeRequests, 1)
    assert.equal(controls.filter((c) => c.type === 'relay-ticket' && c.relayId === 'edge2').length, 1)
  } finally {
    relay.reset()
    for (const socket of sockets) socket.destroy()
    await new Promise((resolve) => server.close(resolve))
  }
})

function startMockRelayEdgeServer(cleanup, options = {}) {
  const sockets = new Set()
  let connections = 0
  const server = http.createServer((req, res) => {
    if (req.url === '/edge/v1/ping') {
      const extraHeaders = typeof options.pingHeaders === 'function' ? options.pingHeaders() : (options.pingHeaders ?? {})
      res.writeHead(204, extraHeaders).end()
      return
    }
    res.writeHead(404).end()
  })
  server.on('upgrade', (req, socket) => {
    if (req.url !== '/edge/v1/ws') {
      socket.destroy()
      return
    }
    const key = req.headers['sec-websocket-key']
    if (typeof key !== 'string') {
      socket.destroy()
      return
    }
    sockets.add(socket)
    connections += 1
    const connectionIndex = connections
    socket.on('error', () => {})
    socket.on('close', () => sockets.delete(socket))
    socket.on('end', () => { if (!socket.destroyed) socket.end() })
    options.onConnection?.(socket, connectionIndex)
    if (options.blackhole === true) return
    const respond = () => {
      if (socket.destroyed) return
      const accept = createHash('sha1').update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest('base64')
      safeSocketWrite(
        socket,
        `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`,
      )
      safeSocketWrite(socket, encodeWsText(JSON.stringify({ type: 'challenge', challengeHex: 'b'.repeat(64) })))
      let buf = Buffer.alloc(0)
      socket.on('data', (chunk) => {
        buf = Buffer.concat([buf, chunk])
        const parsed = parseClientWsTextFrames(buf)
        buf = parsed.rest
        for (const ping of parsed.pings) safeSocketWrite(socket, encodeWsPong(ping))
        if (parsed.frames.length === 0 || socket.readySent) return
        socket.readySent = true
        const purpose = options.purposeForConnection ? options.purposeForConnection(connectionIndex) : 'receive'
        const generation = purpose === 'send'
          ? 0
          : (typeof options.generation === 'function' ? options.generation(connectionIndex) : (options.generation ?? 1))
        safeSocketWrite(socket, encodeWsText(JSON.stringify({ type: 'ready', purpose, generation, stun: null })))
      })
    }
    if (options.upgradeDelayMs) setTimeout(respond, options.upgradeDelayMs)
    else respond()
  })
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address()
      cleanup.add(async () => {
        for (const s of sockets) s.destroy()
        await new Promise((done) => server.close(done))
      })
      resolve(`http://127.0.0.1:${port}`)
    })
  })
}

test('manual preferredRelayId switches immediately, stays pinned over faster edges, and null restores auto', async (t) => {
  const cleanup = createCleanupStack(t)
  const fastOrigin = await startMockRelayEdgeServer(cleanup, { generation: 1 })
  const slowOrigin = await startMockRelayEdgeServer(cleanup, { generation: 2 })
  const rtts = new Map([[fastOrigin, 10], [slowOrigin, 80]])
  const routeEvents = []
  const relay = new PeerEdgeRelay({
    identity: testIdentity(),
    probeImpl: async (origin) => rtts.get(origin) ?? null,
    control(message) {
      if (message.type === 'relay-ticket') {
        relay.handle({ type: 'relay-ticket', requestId: message.requestId, ticket: `ticket-${message.relayId}` })
      }
    },
    receive() {},
    routeChanged() {},
    receiveRouteChanged(edge) { if (edge !== null) routeEvents.push(edge.origin) },
  })
  cleanup.add(() => relay.reset())
  const catalog = {
    type: 'relay-catalog',
    relays: [
      { relayId: 'fast', name: 'San Jose (SJ)', origin: fastOrigin },
      { relayId: 'slow', name: 'Taiwan (TW)', origin: slowOrigin },
    ],
    residences: [],
  }
  relay.handle(catalog)
  for (let i = 0; i < 40 && relay.relayId !== 'fast'; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  assert.equal(relay.relayId, 'fast')
  assert.equal(relay.preferredRelayId, null)
  assert.deepEqual(
    relay.probes.map(({ relayId, name }) => ({ relayId, name })),
    [{ relayId: 'fast', name: 'San Jose (SJ)' }, { relayId: 'slow', name: 'Taiwan (TW)' }],
  )

  relay.setPreferredRelay('slow')
  for (let i = 0; i < 40 && relay.relayId !== 'slow'; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  assert.equal(relay.preferredRelayId, 'slow')
  assert.equal(relay.relayId, 'slow')

  // Subsequent catalog probes must stay pinned on 'slow' even though 'fast' is >25% & >20ms faster
  relay.handle(catalog)
  await new Promise((resolve) => setTimeout(resolve, 40))
  assert.equal(relay.relayId, 'slow')

  // Clearing preference restores auto-selection back to 'fast'
  relay.setPreferredRelay(null)
  for (let i = 0; i < 40 && relay.relayId !== 'fast'; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  assert.equal(relay.preferredRelayId, null)
  assert.equal(relay.relayId, 'fast')
  assert.ok(routeEvents.includes(slowOrigin))
})

test('pinned preferredRelayId retries on short interval and reclaims route after transient fallback', async (t) => {
  const cleanup = createCleanupStack(t)
  const pinnedOrigin = await startMockRelayEdgeServer(cleanup, { generation: 11 })
  const backupOrigin = await startMockRelayEdgeServer(cleanup, { generation: 12 })

  const scheduled = []
  const origSetTimeout = globalThis.setTimeout
  t.mock.method(globalThis, 'setTimeout', (fn, ms, ...args) => {
    if (fn?.name === 'onProbeTimer' && (ms === 3_000 || ms === 15_000 || ms === 300_000)) scheduled.push({ fn, ms })
    return origSetTimeout(fn, ms, ...args)
  })

  let pinnedReady = false
  const tickets = []
  const catalog = {
    type: 'relay-catalog',
    relays: [
      { relayId: 'pinned', name: 'San Jose (SJ)', origin: pinnedOrigin },
      { relayId: 'backup', name: 'Taiwan (TW)', origin: backupOrigin },
    ],
    residences: [],
  }
  const relay = new PeerEdgeRelay({
    identity: testIdentity(),
    probeImpl: async (origin) => (origin === pinnedOrigin ? 140 : 60),
    control(message) {
      if (message.type === 'relay-ticket') {
        tickets.push(message.relayId)
        const ticket = message.relayId === 'pinned' && !pinnedReady ? null : `ticket-${message.relayId}`
        relay.handle({ type: 'relay-ticket', requestId: message.requestId, ticket })
      } else if (message.type === 'relay-catalog') {
        relay.handle(catalog)
      }
    },
    receive() {},
    routeChanged() {},
    receiveRouteChanged() {},
  })
  cleanup.add(() => relay.reset())

  relay.setPreferredRelay('pinned')
  relay.handle(catalog)
  for (let i = 0; i < 60 && relay.relayId !== 'backup'; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  // Wait one microtask turn so #measure().finally() schedules the next probe
  await new Promise((resolve) => setTimeout(resolve, 20))
  assert.equal(relay.relayId, 'backup', 'falls back when pinned edge transiently fails')
  assert.equal(relay.preferredRelayId, 'pinned')
  assert.ok(scheduled.some((entry) => entry.ms === 3_000 || entry.ms === 15_000), 'schedules fast retry when pinned relay is absent')
  assert.ok(!scheduled.some((entry) => entry.ms === 300_000), 'does not sleep for 5m while missing preferred relay')

  tickets.length = 0
  relay.handle(catalog)
  for (let i = 0; i < 40 && tickets.length === 0; i += 1) await new Promise((resolve) => setTimeout(resolve, 10))
  assert.deepEqual(tickets, ['pinned'], 'failed preferred probe must not replace the live backup and reset hosted downloads')

  // Once pinned edge recovers, firing the scheduled retry reclaims the pinned edge
  pinnedReady = true
  const retry = scheduled.findLast((entry) => entry.ms === 3_000 || entry.ms === 15_000)
  assert.ok(retry)
  retry.fn()
  for (let i = 0; i < 60 && relay.relayId !== 'pinned'; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  assert.equal(relay.relayId, 'pinned', 'reclaims pinned edge on short retry interval')
})

test('short-lived preferred receive sockets yield to a stable backup without changing the preference', async (t) => {
  const cleanup = createCleanupStack(t)
  let now = 1000
  t.mock.method(Date, 'now', () => now)
  let socket
  const pinned = await startMockRelayEdgeServer(cleanup, { onConnection: (s) => { socket = s } })
  const backup = await startMockRelayEdgeServer(cleanup)
  const catalog = {
    type: 'relay-catalog',
    relays: [{ relayId: 'pinned', origin: pinned }, { relayId: 'backup', origin: backup }],
    residences: [],
  }
  let reachable = true
  const events = []
  const relay = new PeerEdgeRelay({
    identity: testIdentity(),
    probeImpl: async (origin) => origin === pinned ? (reachable ? 45 : null) : 140,
    control(message) {
      if (message.type === 'relay-ticket') relay.handle({ type: 'relay-ticket', requestId: message.requestId, ticket: 'ticket' })
      else if (message.type === 'relay-catalog') relay.handle(catalog)
    },
    receive() {},
    routeChanged() {},
    receiveRouteChanged(edge) { events.push(edge?.origin ?? null) },
  })
  cleanup.add(() => relay.reset())
  async function waitForRoutes(count) {
    for (let i = 0; i < 60 && events.length < count; i++) await new Promise((resolve) => setTimeout(resolve, 10))
    assert.equal(events.length, count)
    await new Promise(setImmediate)
  }
  relay.setPreferredRelay('pinned')
  relay.handle(catalog)
  await waitForRoutes(1)
  now += 4000
  socket.destroy()
  await waitForRoutes(3)
  assert.deepEqual(events, [pinned, null, backup])
  assert.equal(relay.preferredRelayId, 'pinned')
  relay.handle(catalog)
  await new Promise(setImmediate)
  assert.equal(relay.relayId, 'backup')
  now += 60_000
  reachable = false
  relay.handle(catalog)
  await new Promise(setImmediate)
  assert.equal(relay.relayId, 'backup')
  reachable = true
  relay.handle(catalog)
  await waitForRoutes(4)
  assert.equal(relay.relayId, 'pinned')
})

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

test('probeEdgeSample bursts keep-alive samples, scores jitter and loss, and reads edge headers', async (t) => {
  let hits = 0
  const server = http.createServer((req, res) => {
    if (req.url !== '/edge/v1/ping') { res.writeHead(404).end(); return }
    hits += 1
    res.writeHead(204, {
      'cache-control': 'no-store',
      'x-zr-relay-id': 'edge-a',
      'x-zr-egress-tag': '0123456789ab',
    }).end()
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise((resolve) => server.close(resolve)))
  const sample = await probeEdgeSample(`http://127.0.0.1:${server.address().port}`, { samples: 4 })
  assert.ok(sample)
  assert.equal(hits, 5, 'one warm-up plus four measured keep-alive pings')
  assert.equal(sample.relayId, 'edge-a')
  assert.equal(sample.egressTag, '0123456789ab')
  assert.equal(sample.lossRate, 0)
  assert.equal(sample.scoreMs, sample.p50Ms + 2 * sample.rttvarMs)
  assert.equal(sample.rttMs, Math.round(sample.p50Ms))

  let lossHits = 0
  const lossy = http.createServer((_req, res) => {
    lossHits += 1
    if (lossHits === 3) { res.writeHead(500).end(); return }
    res.writeHead(204).end()
  })
  await new Promise((resolve) => lossy.listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise((resolve) => lossy.close(resolve)))
  const lossySample = await probeEdgeSample(`http://127.0.0.1:${lossy.address().port}`, { samples: 4 })
  assert.ok(lossySample)
  assert.equal(lossHits, 5)
  assert.equal(lossySample.lossRate, 0.25)
  assert.equal(lossySample.scoreMs, lossySample.p50Ms + 2 * lossySample.rttvarMs + 250)
})

test('B2 probe separates the cold warm-up budget from steady keep-alive RTT sampling on one connection', async (t) => {
  let hits = 0
  let connections = 0
  const server = http.createServer((req, res) => {
    if (req.url !== '/edge/v1/ping') { res.writeHead(404).end(); return }
    hits += 1
    const delay = hits === 1 ? 220 : 5
    setTimeout(() => {
      res.writeHead(204, {
        'x-zr-relay-id': 'edge-b2',
        'x-zr-egress-tag': 'abcdef012345',
      }).end()
    }, delay)
  })
  server.on('connection', () => { connections += 1 })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise((resolve) => server.close(resolve)))
  const origin = `http://127.0.0.1:${server.address().port}`

  // Warm-up budget (500ms) exceeds the per-sample timeout (150ms); a cold
  // handshake/first response slower than a steady sample must still succeed.
  const sample = await probeEdgeSample(origin, {
    expectedRelayId: 'edge-b2',
    warmupTimeoutMs: 500,
    perSampleTimeoutMs: 150,
  })
  assert.ok(sample)
  assert.equal(hits, 4, 'one warm-up + three steady samples')
  assert.equal(connections, 1, 'every probe reuses the same keep-alive connection')
  assert.equal(sample.relayId, 'edge-b2')
  assert.equal(sample.egressTag, 'abcdef012345')
  assert.equal(sample.identityVerified, true)
  assert.equal(sample.lossRate, 0)
  assert.ok(sample.p50Ms < 120, `cold warm-up latency must not leak into p50Ms (got ${sample.p50Ms})`)
  assert.equal(sample.rttMs, Math.round(sample.p50Ms))
  assert.equal(sample.scoreMs, sample.p50Ms + 2 * sample.rttvarMs)

  // The warm-up has its own timeout: a server slower than the warm-up budget
  // fails fast instead of waiting for the steady sample timeouts.
  const hanging = http.createServer(() => { /* never answers */ })
  await new Promise((resolve) => hanging.listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise((resolve) => {
    hanging.closeAllConnections?.()
    hanging.close(resolve)
  }))
  const started = performance.now()
  const failed = await probeEdgeSampleResult(`http://127.0.0.1:${hanging.address().port}`, {
    warmupTimeoutMs: 80,
    perSampleTimeoutMs: 1000,
  })
  assert.equal(failed.sample, null)
  assert.equal(failed.identityRejected, false)
  assert.ok(performance.now() - started < 600, 'warm-up timeout must end the probe promptly')
})

test('B2 probe blocks non-canonical, plain-http public and private/metadata origins', async (t) => {
  let hits = 0
  const server = http.createServer((_req, res) => {
    hits += 1
    res.writeHead(204).end()
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise((resolve) => server.close(resolve)))
  const port = server.address().port

  const rejectedOrigins = [
    `http://127.0.0.1:${port}`,
    `https://127.0.0.1:${port}`,
    'https://10.0.0.1',
    'https://172.16.0.5',
    'https://192.168.1.10',
    'https://169.254.169.254',
    'https://[::1]',
    'https://localhost',
    'https://edge.internal',
    'https://relay',
    'http://edge.example.com',
    'https://user:pass@edge.example.com',
    'https://edge.example.com/path',
    'https://edge.example.com?x=1',
    'https://edge.example.com#frag',
    'https://edge.example.com:443',
  ]
  for (const origin of rejectedOrigins) {
    const result = await probeEdgeSampleResult(origin, { publicOnly: true, warmupTimeoutMs: 100, perSampleTimeoutMs: 100 })
    assert.equal(result.sample, null, `expected public-only probe to reject ${origin}`)
    assert.equal(result.identityRejected, false)
  }
  assert.equal(hits, 0, 'rejected origins must never open a socket to the local server')

  // The default edge probe still permits canonical loopback http for local edges/tests
  // but rejects public plain http before any network attempt.
  assert.ok(await probeEdgeSample(`http://127.0.0.1:${port}`, { samples: 1 }))
  assert.equal(hits, 2)
  assert.equal(await probeEdgeSample('http://edge.example.com', { samples: 1 }), null)

  // Valid public origins are accepted by the validator (not probed here).
  assert.equal(validateEdgeProbeOrigin('https://edge.example.com', { requirePublic: true })?.origin, 'https://edge.example.com')
  assert.equal(validateEdgeProbeOrigin('https://edge.example.com:8443', { requirePublic: true })?.origin, 'https://edge.example.com:8443')
  assert.equal(validateEdgeProbeOrigin(`http://127.0.0.1:${port}`)?.origin, `http://127.0.0.1:${port}`)
})

test('MF-14: budgetMs caps warm-up and steady sampling even when deadlineAt is later', async (t) => {
  const hanging = http.createServer(() => { /* never answers */ })
  await new Promise((resolve) => hanging.listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise((resolve) => {
    hanging.closeAllConnections?.()
    hanging.close(resolve)
  }))
  const hangingOrigin = `http://127.0.0.1:${hanging.address().port}`

  const startedWarmup = performance.now()
  const warmupBound = await probeEdgeSampleResult(hangingOrigin, {
    warmupTimeoutMs: 2_000,
    perSampleTimeoutMs: 2_000,
    budgetMs: 100,
    deadlineAt: Date.now() + 5_000,
  })
  const warmupElapsed = performance.now() - startedWarmup
  assert.equal(warmupBound.sample, null)
  assert.ok(warmupElapsed < 600, `warm-up must stop at the 100ms budget, not the 5s deadline (took ${Math.round(warmupElapsed)}ms)`)

  let hits = 0
  const hangingSteady = http.createServer((req, res) => {
    hits += 1
    if (hits === 1) {
      res.writeHead(204).end()
      return
    }
    // steady samples hang forever
  })
  await new Promise((resolve) => hangingSteady.listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise((resolve) => {
    hangingSteady.closeAllConnections?.()
    hangingSteady.close(resolve)
  }))
  const startedSteady = performance.now()
  const steadyBound = await probeEdgeSampleResult(`http://127.0.0.1:${hangingSteady.address().port}`, {
    warmupTimeoutMs: 500,
    perSampleTimeoutMs: 1_000,
    budgetMs: 180,
    deadlineAt: Date.now() + 5_000,
  })
  const steadyElapsed = performance.now() - startedSteady
  assert.equal(steadyBound.sample, null)
  assert.ok(hits >= 2, 'warm-up succeeded and at least one steady sample was attempted')
  assert.ok(steadyElapsed < 600, `steady sampling must stop at the 180ms budget, not the 5s deadline (took ${Math.round(steadyElapsed)}ms)`)
})

test('PeerArqSession telemetry reports rolling-window loss rate and retransmits', () => {
  let now = 0
  let nextTimer = 0
  const timers = new Map()
  const clock = {
    now: () => now,
    setTimeout: (fn, ms) => {
      nextTimer += 1
      timers.set(nextTimer, { fn, at: now + ms })
      return nextTimer
    },
    clearTimeout: (id) => { timers.delete(id) },
  }
  const session = new PeerArqSession({
    sendFrame: () => {},
    clock,
    rtoMs: 100,
    rtoMaxMs: 1000,
    windowSize: 4,
    chunkSize: 10,
    telemetryWindowMs: 1000,
  })
  for (let i = 0; i < 4; i += 1) void session.write(1, Buffer.alloc(10)).catch(() => {})
  let stats = session.telemetry()
  assert.equal(stats.sentFrames, 4)
  assert.equal(stats.lostFrames, 0)
  assert.equal(stats.lossRate, 0)
  assert.equal(stats.retransmits, 0)
  session.handleFrame(PeerFrameType.SACK, 1, new Uint8Array(0), 3)
  now = 150
  for (const [id, timer] of [...timers]) {
    if (timer.at <= now) {
      timers.delete(id)
      timer.fn()
    }
  }
  stats = session.telemetry()
  assert.equal(stats.sentFrames, 4)
  assert.equal(stats.lostFrames, 1)
  assert.equal(stats.lossRate, 0.25)
  assert.equal(stats.retransmits, 1)
  assert.equal(stats.windowMs, 1000)
  now = 2000
  stats = session.telemetry()
  assert.equal(stats.sentFrames, 0)
  assert.equal(stats.lossRate, 0)
  session.closeAll()
})

test('closed-loop ARQ loss ejects fake-fast sj-1, converges to tw-1, and ignores periodic HTTP probes and 3s hiccups', async (t) => {
  const cleanup = createCleanupStack(t)
  let now = 1_000_000
  t.mock.method(Date, 'now', () => now)
  const sjOrigin = await startMockRelayEdgeServer(cleanup, { generation: 1 })
  const twOrigin = await startMockRelayEdgeServer(cleanup, { generation: 2 })
  const samples = new Map([
    [sjOrigin, { rttMs: 18, p50Ms: 18, rttvarMs: 0, lossRate: 0, scoreMs: 18, egressTag: 'aaaaaaaaaaaa', relayId: 'sj-1' }],
    [twOrigin, { rttMs: 62, p50Ms: 62, rttvarMs: 0, lossRate: 0, scoreMs: 62, egressTag: 'bbbbbbbbbbbb', relayId: 'tw-1' }],
  ])
  const routeEvents = []
  const relay = new PeerEdgeRelay({
    identity: testIdentity(),
    happyEyeballsDelayMs: 20,
    probeImpl: async (origin) => samples.get(origin) ?? null,
    control(message) {
      if (message.type === 'relay-ticket') relay.handle({ type: 'relay-ticket', requestId: message.requestId, ticket: `ticket-${message.relayId}` })
    },
    receive() {},
    routeChanged() {},
    receiveRouteChanged(edge) { routeEvents.push(edge?.origin ?? null) },
  })
  cleanup.add(() => relay.reset())
  const catalog = {
    type: 'relay-catalog',
    relays: [
      { relayId: 'sj-1', name: 'San Jose (SJ)', origin: sjOrigin },
      { relayId: 'tw-1', name: 'Taiwan (TW)', origin: twOrigin },
    ],
    residences: [],
  }
  relay.handle(catalog)
  for (let i = 0; i < 100 && relay.relayId !== 'sj-1'; i += 1) await sleep(10)
  assert.equal(relay.relayId, 'sj-1')

  relay.reportDataPlaneSample({ relayId: 'sj-1', lossRate: 0.15, sentFrames: 40 })
  for (let i = 1; i <= 9; i += 1) {
    now += 1_000
    relay.reportDataPlaneSample({ relayId: 'sj-1', lossRate: 0.15, sentFrames: 40 })
  }
  await sleep(30)
  assert.equal(relay.relayId, 'sj-1', '9s of loss stays below the sustained threshold')
  assert.equal(relay.probes.find((probe) => probe.relayId === 'sj-1')?.ejected ?? false, false)

  now += 1_000
  relay.reportDataPlaneSample({ relayId: 'sj-1', lossRate: 0.15, sentFrames: 40 })
  for (let i = 0; i < 100 && relay.relayId !== 'tw-1'; i += 1) await sleep(10)
  assert.equal(relay.relayId, 'tw-1')
  const sjProbe = () => relay.probes.find((probe) => probe.relayId === 'sj-1')
  const twProbe = () => relay.probes.find((probe) => probe.relayId === 'tw-1')
  assert.equal(sjProbe()?.ejected, true)
  assert.ok((sjProbe()?.stickyPenaltyMs ?? 0) >= 250)
  assert.equal(sjProbe()?.vantageMismatch, true)
  assert.equal(twProbe()?.ejected ?? false, false)

  const routesAfterConverge = routeEvents.length
  for (let i = 0; i < 20; i += 1) {
    now += 30_000
    relay.handle(catalog)
    await sleep(25)
    assert.equal(relay.relayId, 'tw-1', `stayed on tw-1 at periodic probe ${i}`)
  }
  assert.equal(routeEvents.length, routesAfterConverge)

  for (let i = 0; i < 3; i += 1) {
    now += 1_000
    relay.reportDataPlaneSample({ relayId: 'tw-1', lossRate: 0.4, sentFrames: 40 })
  }
  for (let i = 0; i < 10; i += 1) {
    now += 1_000
    relay.reportDataPlaneSample({ relayId: 'tw-1', lossRate: 0, sentFrames: 40 })
  }
  await sleep(30)
  assert.equal(relay.relayId, 'tw-1')
  assert.equal(twProbe()?.ejected ?? false, false)
  assert.equal(twProbe()?.stickyPenaltyMs ?? 0, 0)
  assert.equal(routeEvents.length, routesAfterConverge)
})

test('vantage mismatch flags edges whose egress tag diverges from the STUN mapped address hash', async (t) => {
  const cleanup = createCleanupStack(t)
  const directTag = egressTagForIp('203.0.113.5')
  const proxyTag = egressTagForIp('198.51.100.7')
  assert.notEqual(directTag, proxyTag)
  assert.equal(egressTagForEndpoint('203.0.113.5:4567'), directTag)
  assert.equal(egressTagForEndpoint('2001:db8:abcd::1:4567'), egressTagForIp('2001:db8:abcd::1'))
  assert.equal(egressTagForEndpoint('not-an-ip:1234'), null)
  assert.equal(egressTagForEndpoint(null), null)
  const proxyOrigin = await startMockRelayEdgeServer(cleanup, { generation: 1 })
  const directOrigin = await startMockRelayEdgeServer(cleanup, { generation: 2 })
  const samples = new Map([
    [proxyOrigin, { rttMs: 30, p50Ms: 30, rttvarMs: 0, lossRate: 0, scoreMs: 30, egressTag: proxyTag, relayId: 'proxy' }],
    [directOrigin, { rttMs: 50, p50Ms: 50, rttvarMs: 0, lossRate: 0, scoreMs: 50, egressTag: directTag, relayId: 'direct' }],
  ])
  const makeRelay = () => {
    const relay = new PeerEdgeRelay({
      identity: testIdentity(),
      happyEyeballsDelayMs: 20,
      vantagePenaltyMs: 120,
      probeImpl: async (origin) => samples.get(origin) ?? null,
      control(message) {
        if (message.type === 'relay-ticket') relay.handle({ type: 'relay-ticket', requestId: message.requestId, ticket: `ticket-${message.relayId}` })
      },
      receive() {},
      routeChanged() {},
      receiveRouteChanged() {},
    })
    cleanup.add(() => relay.reset())
    return relay
  }
  const catalog = {
    type: 'relay-catalog',
    relays: [
      { relayId: 'proxy', origin: proxyOrigin },
      { relayId: 'direct', origin: directOrigin },
    ],
    residences: [],
  }
  const aligned = makeRelay()
  aligned.setLocalEgressTag(directTag)
  aligned.handle(catalog)
  for (let i = 0; i < 100 && aligned.relayId !== 'direct'; i += 1) await sleep(10)
  assert.equal(aligned.relayId, 'direct')
  const proxyProbe = aligned.probes.find((probe) => probe.relayId === 'proxy')
  const directProbe = aligned.probes.find((probe) => probe.relayId === 'direct')
  assert.equal(proxyProbe?.vantageMismatch, true)
  assert.equal(directProbe?.vantageMismatch, false)
  assert.equal(proxyProbe?.scoreMs, 30)
  assert.equal(directProbe?.scoreMs, 50)

  const late = makeRelay()
  late.handle(catalog)
  for (let i = 0; i < 100 && late.relayId !== 'proxy'; i += 1) await sleep(10)
  assert.equal(late.relayId, 'proxy')
  assert.equal(late.probes.find((probe) => probe.relayId === 'proxy')?.vantageMismatch, true)
  late.setLocalEgressTag(directTag)
  assert.equal(late.probes.find((probe) => probe.relayId === 'proxy')?.vantageMismatch, true)
  await waitFor(() => {
    if (late.relayId === 'direct') return true
    late.handle(catalog)
    return false
  }, { timeoutMs: 3000, intervalMs: 25, label: 'late relay switch to direct after localEgressTag update' })
  assert.equal(late.relayId, 'direct')
})

test('Happy Eyeballs races the top two candidates when the primary blackholes', async (t) => {
  const cleanup = createCleanupStack(t)
  const blackhole = await startMockRelayEdgeServer(cleanup, { blackhole: true })
  const fast = await startMockRelayEdgeServer(cleanup, { generation: 2 })
  const samples = new Map([
    [blackhole, { rttMs: 10, p50Ms: 10, rttvarMs: 0, lossRate: 0, scoreMs: 10, egressTag: null, relayId: 'blackhole' }],
    [fast, { rttMs: 60, p50Ms: 60, rttvarMs: 0, lossRate: 0, scoreMs: 60, egressTag: null, relayId: 'fast' }],
  ])
  const relay = new PeerEdgeRelay({
    identity: testIdentity(),
    happyEyeballsDelayMs: 40,
    probeImpl: async (origin) => samples.get(origin) ?? null,
    control(message) {
      if (message.type === 'relay-ticket') relay.handle({ type: 'relay-ticket', requestId: message.requestId, ticket: `ticket-${message.relayId}` })
    },
    receive() {},
    routeChanged() {},
    receiveRouteChanged() {},
  })
  cleanup.add(() => relay.reset())
  const startedAt = performance.now()
  relay.handle({
    type: 'relay-catalog',
    relays: [
      { relayId: 'blackhole', origin: blackhole },
      { relayId: 'fast', origin: fast },
    ],
    residences: [],
  })
  for (let i = 0; i < 150 && relay.relayId !== 'fast'; i += 1) await sleep(10)
  const elapsed = performance.now() - startedAt
  assert.equal(relay.relayId, 'fast')
  assert.ok(elapsed < 1500, `expected failover well below the 4.5s serial dial timeout, got ${Math.round(elapsed)}ms`)
})

test('Happy Eyeballs closes the losing websocket when a slow primary connects after the secondary wins', async (t) => {
  const cleanup = createCleanupStack(t)
  let primaryClosed = false
  const primary = await startMockRelayEdgeServer(cleanup, {
    generation: 1,
    upgradeDelayMs: 220,
    onConnection: (socket) => { socket.on('close', () => { primaryClosed = true }) },
  })
  const secondary = await startMockRelayEdgeServer(cleanup, { generation: 2 })
  const samples = new Map([
    [primary, { rttMs: 10, p50Ms: 10, rttvarMs: 0, lossRate: 0, scoreMs: 10, egressTag: null, relayId: 'primary' }],
    [secondary, { rttMs: 60, p50Ms: 60, rttvarMs: 0, lossRate: 0, scoreMs: 60, egressTag: null, relayId: 'secondary' }],
  ])
  const relay = new PeerEdgeRelay({
    identity: testIdentity(),
    happyEyeballsDelayMs: 40,
    probeImpl: async (origin) => samples.get(origin) ?? null,
    control(message) {
      if (message.type === 'relay-ticket') relay.handle({ type: 'relay-ticket', requestId: message.requestId, ticket: `ticket-${message.relayId}` })
    },
    receive() {},
    routeChanged() {},
    receiveRouteChanged() {},
  })
  cleanup.add(() => relay.reset())
  relay.handle({
    type: 'relay-catalog',
    relays: [
      { relayId: 'primary', origin: primary },
      { relayId: 'secondary', origin: secondary },
    ],
    residences: [],
  })
  for (let i = 0; i < 100 && relay.relayId !== 'secondary'; i += 1) await sleep(10)
  assert.equal(relay.relayId, 'secondary')
  for (let i = 0; i < 250 && !primaryClosed; i += 1) await sleep(10)
  assert.equal(primaryClosed, true, 'late losing websocket must be closed cleanly')
  assert.equal(relay.relayId, 'secondary')
})

async function loadRealRelayAuthority(cleanup) {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zr-relay-authority-'))
  cleanup.rmTempDir(dir)
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ type: 'module' }))
  for (const name of ['peer-crypto', 'relay-ticket', 'relay-authority']) {
    const source = fs.readFileSync(path.join(root, 'gateway-server', 'src', 'peer-hub', `${name}.ts`), 'utf8')
    const output = ts.transpileModule(source, {
      compilerOptions: {
        target: ts.ScriptTarget.ES2022,
        module: ts.ModuleKind.ESNext,
        verbatimModuleSyntax: true,
      },
    }).outputText
    fs.writeFileSync(path.join(dir, `${name}.js`), output)
  }
  const authorityModule = await import(pathToFileURL(path.join(dir, 'relay-authority.js')).href)
  const ticketModule = await import(pathToFileURL(path.join(dir, 'relay-ticket.js')).href)
  return { RelayAuthority: authorityModule.RelayAuthority, RelayTicketSigner: ticketModule.RelayTicketSigner }
}

function parseClientWsTextFrames(buf) {
  const frames = []
  const pings = []
  let binaryFrames = 0
  let pos = 0
  while (pos + 2 <= buf.length) {
    const b0 = buf[pos]
    const b1 = buf[pos + 1]
    const opcode = b0 & 0x0f
    const masked = (b1 & 0x80) !== 0
    let len = b1 & 0x7f
    let off = pos + 2
    if (len === 126) {
      if (off + 2 > buf.length) break
      len = buf.readUInt16BE(off)
      off += 2
    } else if (len === 127) {
      if (off + 8 > buf.length) break
      len = Number(buf.readBigUInt64BE(off))
      off += 8
    }
    let mask = null
    if (masked) {
      if (off + 4 > buf.length) break
      mask = buf.subarray(off, off + 4)
      off += 4
    }
    if (off + len > buf.length) break
    let data = buf.subarray(off, off + len)
    if (masked) {
      const out = Buffer.allocUnsafe(len)
      for (let i = 0; i < len; i += 1) out[i] = data[i] ^ mask[i & 3]
      data = out
    }
    if (opcode === 0x1) frames.push(data.toString('utf8'))
    else if (opcode === 0x2) binaryFrames += 1
    else if (opcode === 0x9) pings.push(data)
    pos = off + len
  }
  return { frames, pings, binaryFrames, rest: buf.subarray(pos) }
}

function startAuthorityEdgeServer(cleanup, options) {
  const sockets = new Set()
  const server = http.createServer((req, res) => {
    if (req.url === '/edge/v1/ping') {
      res.writeHead(204).end()
      return
    }
    res.writeHead(404).end()
  })
  server.on('upgrade', (req, socket) => {
    if (req.url !== '/edge/v1/ws') {
      socket.destroy()
      return
    }
    const key = req.headers['sec-websocket-key']
    if (typeof key !== 'string') {
      socket.destroy()
      return
    }
    sockets.add(socket)
    socket.on('error', () => {})
    socket.on('close', () => sockets.delete(socket))
    socket.on('end', () => { if (!socket.destroyed) socket.end() })
    options.onConnection?.(socket)
    const respond = () => {
      if (socket.destroyed) return
      const accept = createHash('sha1').update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest('base64')
      safeSocketWrite(
        socket,
        `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`,
      )
      safeSocketWrite(socket, encodeWsText(JSON.stringify({ type: 'challenge', challengeHex: 'c'.repeat(64) })))
      let buf = Buffer.alloc(0)
      socket.on('data', (chunk) => {
        buf = Buffer.concat([buf, chunk])
        const parsed = parseClientWsTextFrames(buf)
        buf = parsed.rest
        for (const ping of parsed.pings) safeSocketWrite(socket, encodeWsPong(ping))
        for (const text of parsed.frames) {
          let msg
          try { msg = JSON.parse(text) } catch { continue }
          if (msg?.type !== 'auth') continue
          options.authFrames.push({ relayId: options.relayId, ticket: msg.ticket })
          const residence = options.authority.adopt(options.relayId, msg.ticket)
          options.adoptCalls.push({ relayId: options.relayId, generation: residence?.generation ?? null })
          if (residence === null || options.rejectAuth === true) {
            socket.destroy()
            return
          }
          safeSocketWrite(socket, encodeWsText(JSON.stringify({
            type: 'ready',
            purpose: 'receive',
            generation: residence.generation,
            stun: null,
          })))
        }
      })
    }
    const scheduleRespond = () => {
      if (socket.destroyed) return
      if (options.upgradeDelayMs) setTimeout(respond, options.upgradeDelayMs)
      else respond()
    }
    if (options.waitBeforeUpgrade !== undefined) {
      const gate = typeof options.waitBeforeUpgrade === 'function'
        ? options.waitBeforeUpgrade(socket)
        : options.waitBeforeUpgrade
      Promise.resolve(gate).then(scheduleRespond, () => {})
    } else {
      scheduleRespond()
    }
  })
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address()
      cleanup.add(async () => {
        for (const socket of sockets) socket.destroy()
        await new Promise((done) => server.close(done))
      })
      resolve(`http://127.0.0.1:${port}`)
    })
  })
}

test('M12: Happy Eyeballs authorizes only the first challenge winner and never adopts a losing candidate', async (t) => {
  const cleanup = createCleanupStack(t)
  const { RelayAuthority, RelayTicketSigner } = await loadRealRelayAuthority(cleanup)
  const identity = testIdentity()
  const networkId = '1122334455667788'
  const signer = new RelayTicketSigner(generateKeyPairSync('ed25519').privateKey)
  const adoptCalls = []
  const authFrames = []
  const authority = new RelayAuthority(
    signer,
    [
      { relayId: 'edge-a', origin: 'http://127.0.0.1:41001', credential: 'a'.repeat(43) },
      { relayId: 'edge-b', origin: 'http://127.0.0.1:41002', credential: 'b'.repeat(43) },
    ],
    new Set([networkId]),
    () => {},
  )
  const admission = authority.register({ networkId, nodeId: identity.nodeId, publicKeyHex: identity.publicKeyHex })
  assert.ok(admission)
  authority.heartbeat('edge-a', false, [])
  authority.heartbeat('edge-b', false, [])
  let releaseEdgeA = () => {}
  const edgeBConnected = new Promise((resolve) => { releaseEdgeA = resolve })
  let releaseEdgeB = () => {}
  const edgeBHold = new Promise((resolve) => { releaseEdgeB = resolve })
  const originA = await startAuthorityEdgeServer(cleanup, {
    relayId: 'edge-a',
    authority,
    adoptCalls,
    authFrames,
    waitBeforeUpgrade: () => edgeBConnected,
  })
  let loserConnections = 0
  let loserClosed = 0
  const originB = await startAuthorityEdgeServer(cleanup, {
    relayId: 'edge-b',
    authority,
    adoptCalls,
    authFrames,
    waitBeforeUpgrade: () => edgeBHold,
    onConnection: (socket) => {
      loserConnections += 1
      releaseEdgeA()
      socket.once('close', () => {
        loserClosed += 1
        releaseEdgeB()
      })
    },
  })
  cleanup.add(() => {
    releaseEdgeA()
    releaseEdgeB()
  })
  const tickets = []
  const relay = new PeerEdgeRelay({
    identity,
    happyEyeballsDelayMs: 20,
    probeImpl: async (origin) => (origin === originA ? 10 : 50),
    control(message) {
      if (message.type !== 'relay-ticket') return
      tickets.push({ relayId: message.relayId, purpose: message.purpose })
      const ticket = authority.issue(admission, message.relayId, message.purpose)
      relay.handle({ type: 'relay-ticket', requestId: message.requestId, ticket })
    },
    receive() {},
    routeChanged() {},
    receiveRouteChanged() {},
  })
  cleanup.add(() => relay.reset())
  relay.handle({
    type: 'relay-catalog',
    relays: [
      { relayId: 'edge-a', origin: originA },
      { relayId: 'edge-b', origin: originB },
    ],
    residences: [],
  })
  await waitFor(() => relay.relayId === 'edge-a', { timeoutMs: 3000, label: 'M12 edge-a win' })
  releaseEdgeB()
  assert.equal(relay.relayId, 'edge-a')
  await waitFor(
    () => loserConnections > 0 && loserClosed === loserConnections,
    { timeoutMs: 3000, label: 'M12 losing candidate socket close' },
  )
  assert.ok(loserConnections > 0, 'the slower candidate was dialed')
  assert.equal(loserClosed, loserConnections, 'the losing candidate connection was abandoned before auth')
  assert.deepEqual(tickets, [{ relayId: 'edge-a', purpose: 'receive' }])
  assert.deepEqual(adoptCalls, [{ relayId: 'edge-a', generation: 1 }])
  assert.deepEqual(authFrames.map((frame) => frame.relayId), ['edge-a'])
  const residence = authority.currentResidence(networkId, identity.nodeId)
  assert.equal(residence?.relayId, 'edge-a')
  assert.equal(residence?.generation, 1)
})

test('M12: winner ticket failure closes that socket and falls back to the next candidate with a higher generation', async (t) => {
  const cleanup = createCleanupStack(t)
  const { RelayAuthority, RelayTicketSigner } = await loadRealRelayAuthority(cleanup)
  const identity = testIdentity()
  const networkId = '2233445566778899'
  const signer = new RelayTicketSigner(generateKeyPairSync('ed25519').privateKey)
  const adoptCalls = []
  const authFrames = []
  const authority = new RelayAuthority(
    signer,
    [
      { relayId: 'edge-a', origin: 'http://127.0.0.1:41003', credential: 'a'.repeat(43) },
      { relayId: 'edge-b', origin: 'http://127.0.0.1:41004', credential: 'b'.repeat(43) },
    ],
    new Set([networkId]),
    () => {},
  )
  const admission = authority.register({ networkId, nodeId: identity.nodeId, publicKeyHex: identity.publicKeyHex })
  assert.ok(admission)
  authority.heartbeat('edge-a', true, [])
  authority.heartbeat('edge-b', false, [])
  const originA = await startAuthorityEdgeServer(cleanup, {
    relayId: 'edge-a', authority, adoptCalls, authFrames,
  })
  const originB = await startAuthorityEdgeServer(cleanup, {
    relayId: 'edge-b', authority, adoptCalls, authFrames,
  })
  const relay = new PeerEdgeRelay({
    identity,
    happyEyeballsDelayMs: 20,
    probeImpl: async (origin) => (origin === originA ? 10 : 50),
    control(message) {
      if (message.type !== 'relay-ticket') return
      const ticket = authority.issue(admission, message.relayId, message.purpose)
      relay.handle({ type: 'relay-ticket', requestId: message.requestId, ticket })
    },
    receive() {},
    routeChanged() {},
    receiveRouteChanged() {},
  })
  cleanup.add(() => relay.reset())
  relay.handle({
    type: 'relay-catalog',
    relays: [
      { relayId: 'edge-a', origin: originA },
      { relayId: 'edge-b', origin: originB },
    ],
    residences: [],
  })
  for (let i = 0; i < 500 && relay.relayId !== 'edge-b'; i += 1) await sleep(10)
  assert.equal(relay.relayId, 'edge-b')
  assert.deepEqual(adoptCalls, [{ relayId: 'edge-b', generation: 1 }])
  assert.deepEqual(authFrames.map((frame) => frame.relayId), ['edge-b'])
  assert.equal(authority.currentResidence(networkId, identity.nodeId)?.relayId, 'edge-b')
})

test('M13: reset cancels in-flight receive dials before any ticket request or auth', async (t) => {
  const cleanup = createCleanupStack(t)
  let connected = false
  const origin = await startMockRelayEdgeServer(cleanup, {
    upgradeDelayMs: 150,
    onConnection: () => { connected = true },
  })
  const tickets = []
  const relay = new PeerEdgeRelay({
    identity: testIdentity(),
    probeImpl: async () => 10,
    control(message) {
      if (message.type === 'relay-ticket') tickets.push(message)
    },
    receive() {},
    routeChanged() {},
    receiveRouteChanged() {},
  })
  cleanup.add(() => relay.reset())
  relay.handle({ type: 'relay-catalog', relays: [{ relayId: 'edge-a', origin }], residences: [] })
  for (let i = 0; i < 50 && !connected; i += 1) await sleep(5)
  assert.equal(connected, true)
  relay.reset()
  await sleep(220)
  assert.equal(relay.relayId, null)
  assert.equal(tickets.length, 0, 'reset must prevent the old dial from requesting a ticket')
})

test('M13: reset during ticket wait drops the late ticket and never sends auth', async (t) => {
  const cleanup = createCleanupStack(t)
  const authFrames = []
  const origin = await startMockRelayEdgeServer(cleanup, {
    onConnection: (socket) => {
      socket.on('data', (chunk) => {
        const parsed = parseClientWsTextFrames(chunk)
        for (const text of parsed.frames) {
          try {
            const msg = JSON.parse(text)
            if (msg.type === 'auth') authFrames.push(msg)
          } catch {}
        }
      })
    },
  })
  const pendingTickets = []
  const relay = new PeerEdgeRelay({
    identity: testIdentity(),
    probeImpl: async () => 10,
    control(message) {
      if (message.type === 'relay-ticket') pendingTickets.push(message)
    },
    receive() {},
    routeChanged() {},
    receiveRouteChanged() {},
  })
  cleanup.add(() => relay.reset())
  relay.handle({ type: 'relay-catalog', relays: [{ relayId: 'edge-a', origin }], residences: [] })
  for (let i = 0; i < 80 && pendingTickets.length === 0; i += 1) await sleep(5)
  assert.equal(pendingTickets.length, 1)
  const request = pendingTickets[0]
  relay.reset()
  relay.handle({ type: 'relay-ticket', requestId: request.requestId, ticket: 'late-ticket' })
  await sleep(40)
  assert.equal(authFrames.length, 0)
  assert.equal(relay.relayId, null)
})

test('M13: reset prevents an old sender dial failure from writing backoff into the new epoch', async (t) => {
  const sendTickets = []
  let holdSendTickets = true
  const held = []
  const relay = new PeerEdgeRelay({
    identity: testIdentity(),
    probeImpl: async () => 10,
    control(message) {
      if (message.type !== 'relay-ticket' || message.purpose !== 'send') return
      sendTickets.push(message)
      if (holdSendTickets) held.push(message)
    },
    receive() {},
    routeChanged() {},
    receiveRouteChanged() {},
  })
  t.after(() => relay.reset())
  const catalog = {
    type: 'relay-catalog',
    relays: [{ relayId: 'edge-a', origin: 'http://127.0.0.1:39999' }],
    residences: [{ relayId: 'edge-a', nodeId: '01234567', generation: 1, expiresAt: Date.now() + 60_000 }],
  }
  relay.handle(catalog)
  await sleep(20)
  const fakeData = Buffer.concat([
    encodeFrameHeader({
      magic: PEER_FRAME_MAGIC,
      version: PEER_FRAME_VERSION,
      frameType: PeerFrameType.DATA,
      srcNodeId: 'abcdef01',
      dstNodeId: '01234567',
      streamId: 1,
      seq: 1n,
      ack: 0,
    }),
    Buffer.alloc(16),
  ])
  relay.trySend(fakeData)
  for (let i = 0; i < 50 && sendTickets.length === 0; i += 1) await sleep(5)
  assert.equal(sendTickets.length, 1)
  relay.reset()
  for (const request of held) relay.handle({ type: 'relay-ticket', requestId: request.requestId, ticket: null })
  await sleep(20)
  holdSendTickets = false
  relay.handle(catalog)
  await sleep(20)
  relay.trySend(fakeData)
  for (let i = 0; i < 50 && sendTickets.length < 2; i += 1) await sleep(5)
  assert.equal(sendTickets.length, 2, 'new epoch sender dial must not be blocked by a stale backoff')
})

test('M14: ARQ telemetry buckets frames by transport line and excludes unattributed lines', () => {
  let now = 0
  let nextTimer = 0
  const timers = new Map()
  const clock = {
    now: () => now,
    setTimeout: (fn, ms) => {
      nextTimer += 1
      timers.set(nextTimer, { fn, at: now + ms })
      return nextTimer
    },
    clearTimeout: (id) => { timers.delete(id) },
  }
  let line = 'edge-a#1'
  const session = new PeerArqSession({
    sendFrame: () => line,
    clock,
    rtoMs: 100,
    rtoMaxMs: 1000,
    windowSize: 4,
    chunkSize: 10,
    telemetryWindowMs: 1000,
  })
  for (let i = 0; i < 4; i += 1) void session.write(1, Buffer.alloc(10)).catch(() => {})
  session.handleFrame(PeerFrameType.SACK, 1, new Uint8Array(0), 3)
  now = 150
  for (const [id, timer] of [...timers]) {
    if (timer.at <= now) {
      timers.delete(id)
      timer.fn()
    }
  }
  const onLine = session.telemetry('edge-a#1')
  assert.equal(onLine.sentFrames, 4)
  assert.equal(onLine.lostFrames, 1)
  assert.equal(onLine.lossRate, 0.25)
  assert.equal(session.telemetry('edge-b#1').sentFrames, 0)
  assert.equal(session.telemetry('edge-b#1').lossRate, 0)
  assert.equal(session.telemetry().lostFrames, 1)

  line = null
  const central = new PeerArqSession({
    sendFrame: () => line,
    clock,
    rtoMs: 100,
    rtoMaxMs: 1000,
    windowSize: 2,
    chunkSize: 10,
    telemetryWindowMs: 1000,
  })
  for (let i = 0; i < 2; i += 1) void central.write(1, Buffer.alloc(10)).catch(() => {})
  now = 400
  for (const [id, timer] of [...timers]) {
    if (timer.at <= now) {
      timers.delete(id)
      timer.fn()
    }
  }
  assert.equal(central.telemetry().sentFrames, 2)
  assert.equal(central.telemetry('edge-a#1').sentFrames, 0)
  session.closeAll()
  central.closeAll()
})

test('M14: other-edge and central WS ARQ loss are excluded from the current receive line', async (t) => {
  const a = generatePeerIdentity()
  const b = generatePeerIdentity()
  const lineRef = { value: 'edge-b#1' }
  let deliver = true
  let A
  let B
  A = new PeerMux({
    networkId: '0123456789abcdef',
    identity: a,
    sendGatewayBinary: (bytes) => {
      if (deliver) setImmediate(() => B.handleGatewayFrame(bytes))
      return lineRef.value
    },
    relayHandler: () => undefined,
    relaySecret: () => 'test',
  })
  B = new PeerMux({
    networkId: '0123456789abcdef',
    identity: b,
    sendGatewayBinary: (bytes) => {
      setImmediate(() => A.handleGatewayFrame(bytes))
      return null
    },
    relayHandler: () => async (_req, res) => { res.end('via relay') },
    relaySecret: () => 'test',
  })
  t.after(() => { A.close(); B.close() })
  A.ensureSession(b.nodeId, b.publicKeyHex, 'B')
  B.ensureSession(a.nodeId, a.publicKeyHex, 'A')
  A.setPeerTransportProfile(b.nodeId, { rtoMs: 20, rtoMaxMs: 100, stallSuspectMs: 60_000 })
  A.enableRelayPath(b.nodeId)
  for (let i = 0; i < 100; i += 1) {
    const session = A.sessions.get(b.nodeId)
    if (session?.ciphers !== null && session?.path === 'ws') break
    await sleep(5)
  }
  assert.equal(A.sessionPath(b.nodeId), 'ws')
  deliver = false
  void A.createFetchForPeer(b.nodeId)('http://peer/stalled').catch(() => {})
  let onOtherEdge = null
  for (let i = 0; i < 80; i += 1) {
    onOtherEdge = A.collectRelayArqTelemetry('edge-b#1')
    if (onOtherEdge !== null && onOtherEdge.lostFrames > 0) break
    await sleep(10)
  }
  assert.ok(onOtherEdge !== null && onOtherEdge.sentFrames > 0 && onOtherEdge.lostFrames > 0)
  assert.equal(A.collectRelayArqTelemetry('edge-a#1'), null, 'loss on another edge must not be attributed to the receive edge')

  lineRef.value = null
  const beforeCentral = A.collectRelayArqTelemetry()
  void A.createFetchForPeer(b.nodeId)('http://peer/central').catch(() => {})
  await sleep(80)
  assert.equal(A.collectRelayArqTelemetry('edge-a#1'), null, 'central WS fallback loss must not be attributed to the receive edge')
  assert.ok((A.collectRelayArqTelemetry()?.sentFrames ?? 0) > (beforeCentral?.sentFrames ?? 0), 'central WS frames are still counted in the aggregate')
  const central = new PeerMux({
    networkId: '0123456789abcdef',
    identity: generatePeerIdentity(),
    sendGatewayBinary: () => null,
    relayHandler: () => undefined,
    relaySecret: () => 'test',
  })
  t.after(() => central.close())
  assert.equal(central.collectRelayArqTelemetry('edge-a#1'), null)
})

test('M14: 40s gap and zero-traffic samples reset the sustained loss timer without ejecting', async (t) => {
  const cleanup = createCleanupStack(t)
  let now = 2_000_000
  t.mock.method(Date, 'now', () => now)
  const origin = await startMockRelayEdgeServer(cleanup, { generation: 1 })
  const relay = new PeerEdgeRelay({
    identity: testIdentity(),
    probeImpl: async () => 10,
    control(message) {
      if (message.type === 'relay-ticket') relay.handle({ type: 'relay-ticket', requestId: message.requestId, ticket: 'ticket' })
    },
    receive() {},
    routeChanged() {},
    receiveRouteChanged() {},
  })
  cleanup.add(() => relay.reset())
  relay.handle({ type: 'relay-catalog', relays: [{ relayId: 'edge-a', origin }], residences: [] })
  for (let i = 0; i < 100 && relay.relayId !== 'edge-a'; i += 1) await sleep(10)
  assert.equal(relay.relayId, 'edge-a')

  relay.reportDataPlaneSample({ relayId: 'edge-a', generation: 1, lossRate: 0.1, sentFrames: 100 })
  now += 5_000
  relay.reportDataPlaneSample({ relayId: 'edge-a', generation: 1, sentFrames: 0, lostFrames: 0, lossRate: 0, retransmits: 0 })
  now += 5_000
  relay.reportDataPlaneSample({ relayId: 'edge-a', generation: 1, lossRate: 0.1, sentFrames: 100 })
  await sleep(20)
  assert.equal(relay.relayId, 'edge-a')
  assert.equal(relay.probes.find((probe) => probe.relayId === 'edge-a')?.ejected ?? false, false)
  now += 40_000
  relay.reportDataPlaneSample({ relayId: 'edge-a', generation: 1, lossRate: 0.1, sentFrames: 100 })
  await sleep(20)
  assert.equal(relay.relayId, 'edge-a')
  assert.equal(relay.probes.find((probe) => probe.relayId === 'edge-a')?.ejected ?? false, false)
  assert.equal(relay.probes.find((probe) => probe.relayId === 'edge-a')?.stickyPenaltyMs ?? 0, 0)
})

test('M14: healthy current receiver is never re-dialed when force-switching to a faster edge', async (t) => {
  const cleanup = createCleanupStack(t)
  let currentConnections = 0
  const currentOrigin = await startMockRelayEdgeServer(cleanup, {
    generation: 1,
    onConnection: () => { currentConnections += 1 },
  })
  const fasterOrigin = await startMockRelayEdgeServer(cleanup, { generation: 2 })
  const relay = new PeerEdgeRelay({
    identity: testIdentity(),
    happyEyeballsDelayMs: 20,
    probeImpl: async (origin) => (origin === currentOrigin ? 80 : 10),
    control(message) {
      if (message.type === 'relay-ticket') relay.handle({ type: 'relay-ticket', requestId: message.requestId, ticket: `ticket-${message.relayId}` })
    },
    receive() {},
    routeChanged() {},
    receiveRouteChanged() {},
  })
  cleanup.add(() => relay.reset())
  const catalog = {
    type: 'relay-catalog',
    relays: [
      { relayId: 'current', origin: currentOrigin },
      { relayId: 'faster', origin: fasterOrigin },
    ],
    residences: [],
  }
  relay.setPreferredRelay('current')
  relay.handle(catalog)
  for (let i = 0; i < 100 && relay.relayId !== 'current'; i += 1) await sleep(10)
  assert.equal(relay.relayId, 'current')
  assert.equal(currentConnections, 1)
  relay.setPreferredRelay(null)
  for (let i = 0; i < 100 && relay.relayId !== 'faster'; i += 1) await sleep(10)
  assert.equal(relay.relayId, 'faster')
  assert.equal(currentConnections, 1, 'healthy current edge must not be re-dialed during switch')
})

test('M15: edge relay rejects a mismatched X-ZR-Relay-Id and accepts legacy edges without the header', async (t) => {
  const cleanup = createCleanupStack(t)
  let header = 'other-edge'
  const server = http.createServer((req, res) => {
    if (req.url !== '/edge/v1/ping') {
      res.writeHead(404).end()
      return
    }
    res.writeHead(204, header === null ? {} : {
      'x-zr-relay-id': header,
      'x-zr-egress-tag': '0123456789ab',
    }).end()
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  cleanup.add(() => new Promise((resolve) => server.close(resolve)))
  const origin = `http://127.0.0.1:${server.address().port}`
  assert.equal(await probeEdgeSample(origin, { expectedRelayId: 'edge-a' }), null)
  const rejectedResult = await probeEdgeSampleResult(origin, { expectedRelayId: 'edge-a' })
  assert.equal(rejectedResult.sample, null)
  assert.equal(rejectedResult.identityRejected, true)
  header = null
  const legacy = await probeEdgeSample(origin, { expectedRelayId: 'edge-a' })
  assert.ok(legacy)
  assert.equal(legacy.relayId, null)
  assert.equal(legacy.egressTag, null)
  const legacyResult = await probeEdgeSampleResult(origin, { expectedRelayId: 'edge-a' })
  assert.equal(legacyResult.identityRejected, false)
  assert.ok(legacyResult.sample)
  assert.equal(legacyResult.sample.identityVerified, false)
  header = 'edge-a'
  const matchedResult = await probeEdgeSampleResult(origin, { expectedRelayId: 'edge-a' })
  assert.equal(matchedResult.identityRejected, false)
  assert.equal(matchedResult.sample?.identityVerified, true)

  const mockOrigin = await startMockRelayEdgeServer(cleanup, { generation: 3 })
  const tickets = []
  const relay = new PeerEdgeRelay({
    identity: testIdentity(),
    probeImpl: async (candidate) => (candidate === mockOrigin
      ? { rttMs: 10, p50Ms: 10, rttvarMs: 0, lossRate: 0, scoreMs: 10, egressTag: '0123456789ab', relayId: 'wrong-edge' }
      : null),
    control(message) {
      if (message.type === 'relay-ticket') {
        tickets.push(message)
        relay.handle({ type: 'relay-ticket', requestId: message.requestId, ticket: 'ticket' })
      }
    },
    receive() {},
    routeChanged() {},
    receiveRouteChanged() {},
  })
  cleanup.add(() => relay.reset())
  relay.handle({ type: 'relay-catalog', relays: [{ relayId: 'edge-a', origin: mockOrigin }], residences: [] })
  await sleep(40)
  assert.equal(relay.relayId, null)
  assert.equal(relay.probes[0]?.rttMs, null)
  assert.equal(relay.probes[0]?.identityRejected, true)
  assert.equal(tickets.length, 0)
})

test('M15: burst header drift is rejected instead of overwriting with the last response', async (t) => {
  for (const mode of ['relayId', 'egressTag']) {
    let hits = 0
    const server = http.createServer((req, res) => {
      hits += 1
      const relayId = mode === 'relayId' && hits > 1 ? 'edge-b' : 'edge-a'
      const egressTag = mode === 'egressTag' && hits > 1 ? 'bbbbbbbbbbbb' : 'aaaaaaaaaaaa'
      res.writeHead(204, {
        'x-zr-relay-id': relayId,
        'x-zr-egress-tag': egressTag,
      }).end()
    })
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
    const origin = `http://127.0.0.1:${server.address().port}`
    const sample = await probeEdgeSample(origin, { samples: 4, expectedRelayId: 'edge-a' })
    await new Promise((resolve) => server.close(resolve))
    assert.equal(sample, null, `${mode} drift must invalidate the whole burst`)
  }
  let hits = 0
  const stable = http.createServer((_req, res) => {
    hits += 1
    res.writeHead(204, {
      'x-zr-relay-id': 'edge-a',
      'x-zr-egress-tag': 'aaaaaaaaaaaa',
    }).end()
  })
  await new Promise((resolve) => stable.listen(0, '127.0.0.1', resolve))
  const ok = await probeEdgeSample(`http://127.0.0.1:${stable.address().port}`, { samples: 4, expectedRelayId: 'edge-a' })
  await new Promise((resolve) => stable.close(resolve))
  assert.ok(ok)
  assert.equal(hits, 5)
  assert.equal(ok.relayId, 'edge-a')
  assert.equal(ok.egressTag, 'aaaaaaaaaaaa')
})

test('M15: probe burst has an absolute deadline and honors AbortSignal on a hanging server', async (t) => {
  const server = http.createServer(() => {})
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise((resolve) => {
    server.closeAllConnections?.()
    server.close(resolve)
  }))
  const origin = `http://127.0.0.1:${server.address().port}`
  const started = performance.now()
  const deadlineSample = await probeEdgeSample(origin, { samples: 4, deadlineAt: Date.now() + 250 })
  const deadlineElapsed = performance.now() - started
  assert.equal(deadlineSample, null)
  assert.ok(deadlineElapsed < 1000, `deadline probe took ${Math.round(deadlineElapsed)}ms`)

  const controller = new AbortController()
  const abortStarted = performance.now()
  const abortPromise = probeEdgeSample(origin, { samples: 4, signal: controller.signal })
  setTimeout(() => controller.abort(), 100)
  assert.equal(await abortPromise, null)
  const abortElapsed = performance.now() - abortStarted
  assert.ok(abortElapsed < 1000, `aborted probe took ${Math.round(abortElapsed)}ms`)
})

test('M15: one hanging edge does not block dialing the fast edge and is aborted at round deadline', async (t) => {
  const cleanup = createCleanupStack(t)
  const fastOrigin = await startMockRelayEdgeServer(cleanup, { generation: 2 })
  const slowOrigin = 'https://slow.example.test'
  let slowSignal = null
  const relay = new PeerEdgeRelay({
    identity: testIdentity(),
    happyEyeballsDelayMs: 20,
    probeRoundDeadlineMs: 120,
    probeImpl: async (origin, context) => {
      if (origin === slowOrigin) {
        slowSignal = context?.signal ?? null
        return await new Promise(() => {})
      }
      return 20
    },
    control(message) {
      if (message.type === 'relay-ticket') relay.handle({ type: 'relay-ticket', requestId: message.requestId, ticket: `ticket-${message.relayId}` })
    },
    receive() {},
    routeChanged() {},
    receiveRouteChanged() {},
  })
  cleanup.add(() => relay.reset())
  const started = performance.now()
  relay.handle({
    type: 'relay-catalog',
    relays: [
      { relayId: 'slow', origin: slowOrigin },
      { relayId: 'fast', origin: fastOrigin },
    ],
    residences: [],
  })
  for (let i = 0; i < 120 && relay.relayId !== 'fast'; i += 1) await sleep(10)
  const elapsed = performance.now() - started
  assert.equal(relay.relayId, 'fast')
  assert.ok(elapsed < 800, `dial blocked by slow edge for ${Math.round(elapsed)}ms`)
  assert.equal(slowSignal?.aborted, true)
})

test('M15: reset aborts an in-flight probe round', async (t) => {
  let signal = null
  const relay = new PeerEdgeRelay({
    identity: testIdentity(),
    probeRoundDeadlineMs: 5_000,
    probeImpl: async (_origin, context) => {
      signal = context?.signal ?? null
      return await new Promise(() => {})
    },
    control() {},
    receive() {},
    routeChanged() {},
    receiveRouteChanged() {},
  })
  t.after(() => relay.reset())
  relay.handle({
    type: 'relay-catalog',
    relays: [{ relayId: 'slow', origin: 'https://slow.example.test' }],
    residences: [],
  })
  for (let i = 0; i < 40 && signal === null; i += 1) await sleep(5)
  assert.ok(signal)
  assert.equal(signal.aborted, false)
  relay.reset()
  assert.equal(signal.aborted, true)
})

test('M14: real PeerMux + PeerEdgeRelay line identity drives ejection and isolates route generations', async (t) => {
  const cleanup = createCleanupStack(t)
  let now = 5_000_000
  t.mock.method(Date, 'now', () => now)
  const edgeAOrigin = await startMockRelayEdgeServer(cleanup, {
    generation: 1,
    purposeForConnection: (index) => (index === 1 ? 'receive' : 'send'),
  })
  const edgeBOrigin = await startMockRelayEdgeServer(cleanup, { generation: 2 })
  const relay = new PeerEdgeRelay({
    identity: testIdentity(),
    happyEyeballsDelayMs: 20,
    probeImpl: async (origin) => (origin === edgeAOrigin ? 10 : 50),
    control(message) {
      if (message.type === 'relay-ticket') {
        relay.handle({ type: 'relay-ticket', requestId: message.requestId, ticket: `ticket-${message.relayId}` })
      }
    },
    receive() {},
    routeChanged: (nodeId) => { reporter?.routeChanged(nodeId) },
    receiveRouteChanged() {},
  })
  cleanup.add(() => relay.reset())
  let reporter = null
  const a = generatePeerIdentity()
  const b = generatePeerIdentity()
  let A = null
  let B = null
  reporter = new RelayLineReporter({
    get relayId() { return relay.relayId },
    get generation() { return relay.generation },
    activeSendLines: (relayId) => relay.activeSendLines(relayId),
    routeLine: (nodeId) => relay.routeLine(nodeId),
    resetDataPlaneWindow: (relayId) => relay.resetDataPlaneWindow(relayId),
    reportDataPlaneSample: (sample) => relay.reportDataPlaneSample(sample),
  }, (lineKey) => A?.collectRelayArqTelemetry(lineKey) ?? null, (lineKey) => A?.forgetRelayArqTelemetry(lineKey))
  const catalog = {
    type: 'relay-catalog',
    relays: [
      { relayId: 'edge-a', origin: edgeAOrigin },
      { relayId: 'edge-b', origin: edgeBOrigin },
    ],
    residences: [{ relayId: 'edge-a', nodeId: b.nodeId, generation: 7, expiresAt: now + 600_000 }],
  }
  relay.handle(catalog)
  for (let i = 0; i < 120 && relay.relayId !== 'edge-a'; i += 1) await sleep(10)
  assert.equal(relay.relayId, 'edge-a')
  const probeFrame = Buffer.concat([
    encodeFrameHeader({
      magic: PEER_FRAME_MAGIC,
      version: PEER_FRAME_VERSION,
      frameType: PeerFrameType.DATA,
      srcNodeId: a.nodeId,
      dstNodeId: b.nodeId,
      streamId: 1,
      seq: 1n,
      ack: 0,
    }),
    Buffer.alloc(16),
  ])
  let routeLine = null
  for (let i = 0; i < 120 && routeLine === null; i += 1) {
    routeLine = relay.trySendLine(probeFrame)
    if (routeLine === null) await sleep(10)
  }
  assert.deepEqual(routeLine, { relayId: 'edge-a', generation: 7 })

  let forwardToB = true
  A = new PeerMux({
    networkId: '0123456789abcdef',
    identity: a,
    sendGatewayBinary: (bytes) => {
      const line = relay.trySendLine(bytes)
      if (line === null) return null
      if (forwardToB) setImmediate(() => B.handleGatewayFrame(bytes))
      return relayLineKey(line.relayId, line.generation)
    },
    relayHandler: () => undefined,
    relaySecret: () => 'test',
  })
  B = new PeerMux({
    networkId: '0123456789abcdef',
    identity: b,
    sendGatewayBinary: (bytes) => {
      setImmediate(() => A.handleGatewayFrame(bytes))
      return null
    },
    relayHandler: () => async (_req, res) => { res.end('via relay') },
    relaySecret: () => 'test',
  })
  cleanup.add(() => { A.close(); B.close() })
  A.ensureSession(b.nodeId, b.publicKeyHex, 'B')
  B.ensureSession(a.nodeId, a.publicKeyHex, 'A')
  A.setPeerTransportProfile(b.nodeId, { rtoMs: 20, rtoMaxMs: 100, stallSuspectMs: 60_000 })
  A.enableRelayPath(b.nodeId)
  for (let i = 0; i < 120; i += 1) {
    const session = A.sessions.get(b.nodeId)
    if (session?.ciphers !== null && session?.path === 'ws') break
    await sleep(5)
  }
  assert.equal(A.sessionPath(b.nodeId), 'ws')
  reporter.report()
  forwardToB = false

  const driveLossRound = async (label, lineKey) => {
    void A.createFetchForPeer(b.nodeId)(`http://peer/${label}`, { method: 'POST', body: 'x'.repeat(20_000) }).catch(() => {})
    await sleep(10)
    now += 1_000
    let sample = null
    for (let i = 0; i < 150; i += 1) {
      await sleep(10)
      sample = A.collectRelayArqTelemetry(lineKey)
      if (sample !== null && sample.sentFrames >= 8 && sample.lostFrames > 0 && sample.lossRate >= 0.08) break
    }
    assert.ok(
      sample !== null && sample.sentFrames >= 8 && sample.lostFrames > 0 && sample.lossRate >= 0.08,
      `lossy round ${label} did not record ARQ loss on ${lineKey}`,
    )
    reporter.report()
    await sleep(5)
    return sample
  }
  const driveLossRounds = async (count, prefix, lineKey) => {
    let latest = null
    for (let i = 0; i < count && relay.relayId === 'edge-a'; i += 1) {
      latest = await driveLossRound(`${prefix}-${i}`, lineKey)
    }
    return latest
  }
  const oldSample = await driveLossRounds(5, 'old', 'edge-a#7')
  assert.ok(oldSample !== null && oldSample.sentFrames > 0 && oldSample.lostFrames > 0, 'real traffic accounting key matches query key')
  assert.equal(relay.relayId, 'edge-a')
  assert.equal(relay.probes.find((probe) => probe.relayId === 'edge-a')?.ejected ?? false, false)

  now += 1_000
  relay.handle({
    type: 'relay-residence',
    nodeId: b.nodeId,
    residence: { relayId: 'edge-a', nodeId: b.nodeId, generation: 8, expiresAt: now + 600_000 },
  })
  assert.deepEqual(relay.activeSendLines('edge-a'), [{ relayId: 'edge-a', generation: 8 }])
  assert.equal(A.collectRelayArqTelemetry('edge-a#7'), null, 'old generation telemetry is cleared on route change')
  for (let i = 0; i < 12; i += 1) {
    now += 1_000
    reporter.report()
  }
  await sleep(20)
  assert.equal(relay.relayId, 'edge-a', 'old generation loss must not eject the new generation')
  assert.equal(relay.probes.find((probe) => probe.relayId === 'edge-a')?.ejected ?? false, false)
  assert.equal(A.collectRelayArqTelemetry('edge-a#7'), null)

  const newSample = await driveLossRounds(5, 'new', 'edge-a#8')
  assert.ok(newSample !== null && newSample.lostFrames > 0, 'new generation loss is attributed to the new line')
  assert.equal(A.collectRelayArqTelemetry('edge-a#7'), null)
  await driveLossRounds(8, 'new-more', 'edge-a#8')
  for (let i = 0; i < 500 && relay.relayId !== 'edge-b'; i += 1) await sleep(10)
  assert.equal(relay.relayId, 'edge-b')
  assert.equal(relay.probes.find((probe) => probe.relayId === 'edge-a')?.ejected, true)
})

test('M15: identity-rejected preferredRelayId is never ticketed or dialed and recovers when identity matches', async (t) => {
  const cleanup = createCleanupStack(t)
  const pinnedOrigin = await startMockRelayEdgeServer(cleanup, { generation: 1 })
  const backupOrigin = await startMockRelayEdgeServer(cleanup, { generation: 2 })
  let pinnedRelayId = 'wrong-edge'
  const tickets = []
  const relay = new PeerEdgeRelay({
    identity: testIdentity(),
    happyEyeballsDelayMs: 20,
    probeImpl: async (origin) => (origin === pinnedOrigin
      ? {
        rttMs: 10, p50Ms: 10, rttvarMs: 0, lossRate: 0, scoreMs: 10,
        egressTag: 'aaaaaaaaaaaa', relayId: pinnedRelayId, identityVerified: pinnedRelayId === 'pinned',
      }
      : {
        rttMs: 60, p50Ms: 60, rttvarMs: 0, lossRate: 0, scoreMs: 60,
        egressTag: 'bbbbbbbbbbbb', relayId: 'backup', identityVerified: true,
      }),
    control(message) {
      if (message.type !== 'relay-ticket') return
      tickets.push(message.relayId)
      relay.handle({ type: 'relay-ticket', requestId: message.requestId, ticket: `ticket-${message.relayId}` })
    },
    receive() {},
    routeChanged() {},
    receiveRouteChanged() {},
  })
  cleanup.add(() => relay.reset())
  relay.setPreferredRelay('pinned')
  relay.handle({
    type: 'relay-catalog',
    relays: [
      { relayId: 'pinned', origin: pinnedOrigin },
      { relayId: 'backup', origin: backupOrigin },
    ],
    residences: [],
  })
  for (let i = 0; i < 120 && relay.relayId !== 'backup'; i += 1) await sleep(10)
  assert.equal(relay.relayId, 'backup')
  assert.deepEqual(tickets, ['backup'], 'identity-rejected preferred relay must not be ticketed')
  assert.equal(relay.probes.find((probe) => probe.relayId === 'pinned')?.identityRejected, true)

  const onlyTickets = []
  const onlyRelay = new PeerEdgeRelay({
    identity: testIdentity(),
    probeImpl: async () => ({
      rttMs: 10, p50Ms: 10, rttvarMs: 0, lossRate: 0, scoreMs: 10,
      egressTag: 'aaaaaaaaaaaa', relayId: pinnedRelayId, identityVerified: pinnedRelayId === 'pinned',
    }),
    control(message) {
      if (message.type !== 'relay-ticket') return
      onlyTickets.push(message.relayId)
      onlyRelay.handle({ type: 'relay-ticket', requestId: message.requestId, ticket: `ticket-${message.relayId}` })
    },
    receive() {},
    routeChanged() {},
    receiveRouteChanged() {},
  })
  cleanup.add(() => onlyRelay.reset())
  onlyRelay.setPreferredRelay('pinned')
  onlyRelay.handle({ type: 'relay-catalog', relays: [{ relayId: 'pinned', origin: pinnedOrigin }], residences: [] })
  await sleep(60)
  assert.equal(onlyRelay.relayId, null)
  assert.equal(onlyTickets.length, 0, 'identity-rejected preferred relay must not request tickets')
  assert.equal(onlyRelay.probes[0]?.identityRejected, true)

  pinnedRelayId = 'pinned'
  onlyRelay.handle({ type: 'relay-catalog', relays: [{ relayId: 'pinned', origin: pinnedOrigin }], residences: [] })
  for (let i = 0; i < 120 && onlyRelay.relayId !== 'pinned'; i += 1) await sleep(10)
  assert.equal(onlyRelay.relayId, 'pinned')
  assert.deepEqual(onlyTickets, ['pinned'])
})

test('M15: identity-rejected edge on a send route requests no send ticket and does not block fallback', async (t) => {
  const cleanup = createCleanupStack(t)
  let connections = 0
  const origin = await startMockRelayEdgeServer(cleanup, {
    generation: 1,
    onConnection: () => { connections += 1 },
    purposeForConnection: (index) => (index === 1 ? 'receive' : 'send'),
  })
  let rejected = true
  const tickets = []
  const relay = new PeerEdgeRelay({
    identity: testIdentity(),
    probeImpl: async () => ({
      rttMs: 10, p50Ms: 10, rttvarMs: 0, lossRate: 0, scoreMs: 10,
      egressTag: 'aaaaaaaaaaaa', relayId: rejected ? 'wrong-edge' : 'edge-a', identityVerified: !rejected,
    }),
    control(message) {
      if (message.type !== 'relay-ticket') return
      tickets.push(message)
      relay.handle({ type: 'relay-ticket', requestId: message.requestId, ticket: `ticket-${message.relayId}` })
    },
    receive() {},
    routeChanged() {},
    receiveRouteChanged() {},
  })
  cleanup.add(() => relay.reset())
  const catalog = {
    type: 'relay-catalog',
    relays: [{ relayId: 'edge-a', origin }],
    residences: [{ relayId: 'edge-a', nodeId: '01234567', generation: 1, expiresAt: Date.now() + 60_000 }],
  }
  relay.handle(catalog)
  for (let i = 0; i < 100 && relay.probes[0]?.identityRejected !== true; i += 1) await sleep(5)
  assert.equal(relay.probes[0]?.identityRejected, true)
  assert.equal(tickets.length, 0)

  const fakeData = Buffer.concat([
    encodeFrameHeader({
      magic: PEER_FRAME_MAGIC,
      version: PEER_FRAME_VERSION,
      frameType: PeerFrameType.DATA,
      srcNodeId: 'abcdef01',
      dstNodeId: '01234567',
      streamId: 1,
      seq: 1n,
      ack: 0,
    }),
    Buffer.alloc(16),
  ])
  assert.equal(relay.trySend(fakeData), false)
  assert.equal(relay.trySendLine(fakeData), null)
  await sleep(40)
  assert.equal(tickets.filter(({ purpose }) => purpose === 'send').length, 0, 'identity-rejected send route must not request send tickets')
  assert.equal(tickets.length, 0)
  assert.equal(connections, 0, 'identity-rejected edge must not be dialed for send')
  assert.equal(relay.relayId, null)

  rejected = false
  relay.handle(catalog)
  for (let i = 0; i < 120 && relay.relayId !== 'edge-a'; i += 1) await sleep(10)
  assert.equal(relay.relayId, 'edge-a')
  for (let i = 0; i < 120 && !relay.trySend(fakeData); i += 1) await sleep(10)
  assert.equal(tickets.filter(({ purpose }) => purpose === 'send').length, 1, 'matching identity restores send ticketing')
  await sleep(20)
  assert.equal(connections, 2, 'one receive connection and one send connection after identity recovery')
})

test('M15: identity-rejected preferredRelayId stays isolated through a failed probe round and recovers on matching identity', async (t) => {
  const cleanup = createCleanupStack(t)
  const pinnedOrigin = await startMockRelayEdgeServer(cleanup, { generation: 1 })
  let mode = 'mismatch'
  let probeCalls = 0
  const tickets = []
  const relay = new PeerEdgeRelay({
    identity: testIdentity(),
    happyEyeballsDelayMs: 20,
    probeImpl: async () => {
      probeCalls += 1
      if (mode === 'mismatch') {
        return { rttMs: 10, p50Ms: 10, rttvarMs: 0, lossRate: 0, scoreMs: 10, egressTag: 'aaaaaaaaaaaa', relayId: 'other-edge' }
      }
      if (mode === 'timeout') return null
      return {
        rttMs: 10, p50Ms: 10, rttvarMs: 0, lossRate: 0, scoreMs: 10,
        egressTag: 'aaaaaaaaaaaa', relayId: 'pinned', identityVerified: true,
      }
    },
    control(message) {
      if (message.type !== 'relay-ticket') return
      tickets.push(message)
      relay.handle({ type: 'relay-ticket', requestId: message.requestId, ticket: `ticket-${message.relayId}` })
    },
    receive() {},
    routeChanged() {},
    receiveRouteChanged() {},
  })
  cleanup.add(() => relay.reset())
  relay.setPreferredRelay('pinned')
  const catalog = {
    type: 'relay-catalog',
    relays: [{ relayId: 'pinned', origin: pinnedOrigin }],
    residences: [],
  }
  relay.handle(catalog)
  for (let i = 0; i < 100 && (probeCalls < 1 || relay.probes[0]?.identityRejected !== true); i += 1) await sleep(5)
  assert.equal(relay.probes[0]?.identityRejected, true)
  assert.equal(tickets.length, 0)

  mode = 'timeout'
  relay.handle(catalog)
  for (let i = 0; i < 100 && probeCalls < 2; i += 1) await sleep(5)
  await sleep(40)
  assert.equal(probeCalls, 2)
  assert.equal(relay.probes[0]?.identityRejected, true, 'failed probe round must not clear the persisted identity rejection')
  assert.equal(tickets.length, 0, 'identity-rejected preferred relay must stay unticketed while probes fail')
  assert.equal(relay.relayId, null)

  mode = 'match'
  relay.handle(catalog)
  for (let i = 0; i < 120 && relay.relayId !== 'pinned'; i += 1) await sleep(10)
  assert.equal(relay.relayId, 'pinned')
  assert.equal(relay.probes[0]?.identityRejected, undefined)
  assert.deepEqual(
    tickets.map(({ relayId, purpose }) => ({ relayId, purpose })),
    [{ relayId: 'pinned', purpose: 'receive' }],
  )
})

test('M15: a legacy 204 probe without X-ZR-Relay-Id cannot clear a persisted identity rejection', async (t) => {
  const cleanup = createCleanupStack(t)
  let pingHeaders = { 'x-zr-relay-id': 'wrong-edge', 'x-zr-egress-tag': 'aaaaaaaaaaaa' }
  let connections = 0
  const origin = await startMockRelayEdgeServer(cleanup, {
    generation: 1,
    pingHeaders: () => pingHeaders,
    purposeForConnection: (index) => (index === 1 ? 'receive' : 'send'),
    onConnection: () => { connections += 1 },
  })
  const identity = testIdentity()
  const tickets = []
  const relay = new PeerEdgeRelay({
    identity,
    happyEyeballsDelayMs: 10,
    control(message) {
      if (message.type !== 'relay-ticket') return
      tickets.push(message)
      relay.handle({ type: 'relay-ticket', requestId: message.requestId, ticket: `ticket-${message.relayId}` })
    },
    receive() {},
    routeChanged() {},
    receiveRouteChanged() {},
  })
  cleanup.add(() => relay.reset())
  const catalog = {
    type: 'relay-catalog',
    relays: [{ relayId: 'edge-a', origin }],
    residences: [{ relayId: 'edge-a', nodeId: '01234567', generation: 1, expiresAt: Date.now() + 600_000 }],
  }
  const fakeData = Buffer.concat([
    encodeFrameHeader({
      magic: PEER_FRAME_MAGIC,
      version: PEER_FRAME_VERSION,
      frameType: PeerFrameType.DATA,
      srcNodeId: identity.nodeId,
      dstNodeId: '01234567',
      streamId: 1,
      seq: 1n,
      ack: 0,
    }),
    Buffer.alloc(16),
  ])

  relay.handle(catalog)
  for (let i = 0; i < 120 && relay.probes[0]?.identityRejected !== true; i += 1) await sleep(5)
  assert.equal(relay.probes[0]?.identityRejected, true)
  assert.equal(relay.relayId, null)
  assert.equal(tickets.length, 0)
  assert.equal(connections, 0)
  await sleep(20)

  pingHeaders = { 'x-zr-egress-tag': 'aaaaaaaaaaaa' }
  relay.handle(catalog)
  for (let i = 0; i < 120 && typeof relay.probes[0]?.rttMs !== 'number'; i += 1) await sleep(5)
  assert.equal(typeof relay.probes[0]?.rttMs, 'number')
  await sleep(20)
  assert.equal(relay.probes[0]?.identityRejected, true, 'missing relay-id header must not clear the persisted rejection')
  assert.equal(relay.relayId, null)
  assert.equal(tickets.length, 0, 'legacy probe must not restore receive ticketing')
  assert.equal(relay.trySend(fakeData), false)
  await sleep(30)
  assert.equal(tickets.length, 0, 'legacy probe must not restore send ticketing')
  assert.equal(connections, 0)

  pingHeaders = { 'x-zr-relay-id': 'edge-a', 'x-zr-egress-tag': 'aaaaaaaaaaaa' }
  relay.handle(catalog)
  for (let i = 0; i < 120 && relay.relayId !== 'edge-a'; i += 1) await sleep(10)
  assert.equal(relay.relayId, 'edge-a', 'explicit matching relay-id header clears the rejection')
  assert.equal(relay.probes[0]?.identityRejected, undefined)
  assert.deepEqual(
    tickets.map(({ relayId, purpose }) => ({ relayId, purpose })),
    [{ relayId: 'edge-a', purpose: 'receive' }],
  )

  for (let i = 0; i < 120 && !relay.trySend(fakeData); i += 1) await sleep(10)
  assert.equal(tickets.filter(({ purpose }) => purpose === 'send').length, 1, 'matching identity restores send ticketing')
  assert.equal(connections, 2, 'one receive and one send WebSocket after recovery')
})

test('M15: send dial discards a late relay ticket once the relay is identity-rejected', async (t) => {
  const cleanup = createCleanupStack(t)
  let connections = 0
  let authFrames = 0
  const origin = await startMockRelayEdgeServer(cleanup, {
    generation: 1,
    onConnection(socket) {
      connections += 1
      let buf = Buffer.alloc(0)
      socket.on('data', (chunk) => {
        buf = Buffer.concat([buf, chunk])
        const parsed = parseClientWsTextFrames(buf)
        buf = parsed.rest
        for (const text of parsed.frames) {
          let msg
          try { msg = JSON.parse(text) } catch { continue }
          if (msg?.type === 'auth') authFrames += 1
        }
      })
    },
  })
  const identity = testIdentity()
  let mode = 'fail'
  const tickets = []
  const heldTickets = []
  const relay = new PeerEdgeRelay({
    identity,
    probeImpl: async () => {
      if (mode === 'fail') return null
      return {
        rttMs: 10, p50Ms: 10, rttvarMs: 0, lossRate: 0, scoreMs: 10,
        egressTag: 'aaaaaaaaaaaa', relayId: 'wrong-edge',
      }
    },
    control(message) {
      if (message.type !== 'relay-ticket') return
      tickets.push(message)
      if (message.purpose === 'send') heldTickets.push(message)
      else relay.handle({ type: 'relay-ticket', requestId: message.requestId, ticket: `ticket-${message.relayId}` })
    },
    receive() {},
    routeChanged() {},
    receiveRouteChanged() {},
  })
  cleanup.add(() => relay.reset())
  const catalog = {
    type: 'relay-catalog',
    relays: [{ relayId: 'edge-a', origin }],
    residences: [{ relayId: 'edge-a', nodeId: '01234567', generation: 1, expiresAt: Date.now() + 600_000 }],
  }
  const fakeData = Buffer.concat([
    encodeFrameHeader({
      magic: PEER_FRAME_MAGIC,
      version: PEER_FRAME_VERSION,
      frameType: PeerFrameType.DATA,
      srcNodeId: identity.nodeId,
      dstNodeId: '01234567',
      streamId: 1,
      seq: 1n,
      ack: 0,
    }),
    Buffer.alloc(16),
  ])

  relay.handle(catalog)
  for (let i = 0; i < 100 && relay.probes.length === 0; i += 1) await sleep(5)
  assert.equal(relay.probes.length, 1)
  await sleep(20)
  assert.equal(tickets.length, 0)
  assert.equal(connections, 0)

  assert.equal(relay.trySend(fakeData), false)
  for (let i = 0; i < 100 && heldTickets.length === 0; i += 1) await sleep(5)
  assert.equal(heldTickets.length, 1)
  assert.equal(heldTickets[0].purpose, 'send')
  assert.equal(connections, 0)
  assert.equal(authFrames, 0)

  mode = 'mismatch'
  relay.handle(catalog)
  for (let i = 0; i < 100 && relay.probes[0]?.identityRejected !== true; i += 1) await sleep(5)
  assert.equal(relay.probes[0]?.identityRejected, true)
  assert.equal(tickets.length, 1, 'rejected relay must not request another ticket')

  relay.handle({ type: 'relay-ticket', requestId: heldTickets[0].requestId, ticket: 'late-ticket' })
  await sleep(40)
  assert.equal(connections, 0, 'late ticket after identity rejection must not open a WebSocket')
  assert.equal(authFrames, 0, 'late ticket after identity rejection must not send auth')
  assert.equal(tickets.length, 1)
  assert.equal(relay.trySend(fakeData), false)
})

test('M15: relay-miss on an established sender pauses the route, refreshes and stops old-route sends', async (t) => {
  const cleanup = createCleanupStack(t)
  const identity = testIdentity()
  let sendSocket = null
  let sendBuffer = Buffer.alloc(0)
  const sendTextFrames = []
  let sendBinaryFrames = 0
  const origin = await startMockRelayEdgeServer(cleanup, {
    generation: 1,
    purposeForConnection: (index) => (index === 1 ? 'receive' : 'send'),
    onConnection(socket, index) {
      if (index !== 2) return
      sendSocket = socket
      socket.on('data', (chunk) => {
        sendBuffer = Buffer.concat([sendBuffer, chunk])
        const parsed = parseClientWsTextFrames(sendBuffer)
        sendBuffer = parsed.rest
        sendTextFrames.push(...parsed.frames)
        sendBinaryFrames += parsed.binaryFrames
      })
    },
  })
  const refreshControls = []
  const routeEvents = []
  const relay = new PeerEdgeRelay({
    identity,
    happyEyeballsDelayMs: 10,
    probeImpl: async () => 10,
    control(message) {
      if (message.type === 'relay-ticket') {
        relay.handle({ type: 'relay-ticket', requestId: message.requestId, ticket: `ticket-${message.relayId}` })
      } else if (message.type === 'relay-catalog') {
        refreshControls.push(message)
      }
    },
    receive() {},
    routeChanged: (nodeId) => { routeEvents.push(nodeId) },
    receiveRouteChanged() {},
  })
  cleanup.add(() => relay.reset())
  const catalog = {
    type: 'relay-catalog',
    relays: [{ relayId: 'edge-a', origin }],
    residences: [{ relayId: 'edge-a', nodeId: '01234567', generation: 1, expiresAt: Date.now() + 600_000 }],
  }
  const fakeData = Buffer.concat([
    encodeFrameHeader({
      magic: PEER_FRAME_MAGIC,
      version: PEER_FRAME_VERSION,
      frameType: PeerFrameType.DATA,
      srcNodeId: identity.nodeId,
      dstNodeId: '01234567',
      streamId: 1,
      seq: 1n,
      ack: 0,
    }),
    Buffer.alloc(16),
  ])
  relay.handle(catalog)
  for (let i = 0; i < 120 && relay.relayId !== 'edge-a'; i += 1) await sleep(10)
  assert.equal(relay.relayId, 'edge-a')
  let line = null
  for (let i = 0; i < 120 && line === null; i += 1) {
    line = relay.trySendLine(fakeData)
    if (line === null) await sleep(10)
  }
  assert.deepEqual(line, { relayId: 'edge-a', generation: 1 })
  for (let i = 0; i < 120 && sendBinaryFrames < 1; i += 1) await sleep(5)
  assert.ok(sendSocket !== null, 'sender WebSocket must be established')
  assert.ok(sendTextFrames.some((text) => {
    try { return JSON.parse(text).type === 'auth' } catch { return false }
  }), 'sender handshake sent auth')
  assert.equal(sendBinaryFrames, 1, 'first frame relayed over the sender socket')

  const routeEventsBefore = routeEvents.length
  const refreshesBefore = refreshControls.length
  sendSocket.write(encodeWsText(JSON.stringify({ type: 'relay-miss', nodeId: '01234567' })))
  for (let i = 0; i < 100 && routeEvents.length === routeEventsBefore; i += 1) await sleep(5)
  assert.equal(routeEvents.length, routeEventsBefore + 1, 'relay-miss must call routeChanged for the paused peer')
  assert.equal(routeEvents.at(-1), '01234567')
  assert.equal(refreshControls.length, refreshesBefore + 1, 'relay-miss must call refresh()')

  assert.equal(relay.trySendLine(fakeData), null, 'relay-miss must immediately pause the route')
  assert.equal(relay.trySend(fakeData), false)
  await sleep(50)
  assert.equal(sendBinaryFrames, 1, 'no frame may be sent on the paused old route')
})

test('KMN-41: PeerMux.collectRelayArqTelemetry is public and the engine never peeks at private sessions', async () => {
  const { PeerMux } = await import('../lib/peer/mux.js')
  const { generatePeerIdentity } = await import('../lib/peer/crypto.js')
  const { readFileSync } = await import('node:fs')
  const mux = new PeerMux({
    networkId: '0123456789abcdef',
    identity: generatePeerIdentity(),
    sendGatewayBinary: null,
    relayHandler: () => undefined,
    relaySecret: () => 'test-secret',
  })
  try {
    assert.equal(typeof mux.collectRelayArqTelemetry, 'function')
    assert.equal(mux.collectRelayArqTelemetry(), null, 'no sessions -> null')
    const peer = generatePeerIdentity()
    mux.ensureSession(peer.nodeId, peer.publicKeyHex, 'peer')
    assert.equal(mux.collectRelayArqTelemetry(), null, 'sessions off the relay path contribute nothing')
  } finally {
    mux.close()
  }
  const engineSrc = readFileSync(new URL('../src/peer/engine.ts', import.meta.url), 'utf8')
  assert.ok(engineSrc.includes('new RelayLineReporter('))
  assert.ok(engineSrc.includes('relayLineKey(line.relayId, line.generation)'))
  assert.ok(engineSrc.includes('mux?.collectRelayArqTelemetry(lineKey)'))
  assert.ok(engineSrc.includes('mux?.forgetRelayArqTelemetry(lineKey)'))
  assert.ok(!/mux as unknown as[^\n]*sessions/.test(engineSrc), 'engine must not peek at PeerMux private sessions')
})
