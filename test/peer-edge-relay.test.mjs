import assert from 'node:assert/strict'
import { generateKeyPairSync, createHash } from 'node:crypto'
import http from 'node:http'
import test from 'node:test'
import { PeerArqSession } from '../lib/peer/arq.js'
import { PeerEdgeRelay, probeEdgePing, probeEdgeSample } from '../lib/peer/edge-relay.js'
import { egressTagForEndpoint, egressTagForIp } from '../lib/peer/punch.js'
import { encodeFrameHeader, PEER_FRAME_MAGIC, PEER_FRAME_VERSION, PeerFrameType } from '../lib/peer/wire.js'

function encodeWsText(text) {
  const payload = Buffer.from(text, 'utf8')
  const header = payload.length < 126
    ? Buffer.from([0x81, payload.length])
    : Buffer.from([0x81, 126, (payload.length >> 8) & 0xff, payload.length & 0xff])
  return Buffer.concat([header, payload])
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
  assert.deepEqual(controls.map(({ purpose }) => purpose), ['receive', 'receive'])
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

test('single ping miss does not bypass hysteresis while receiver WS is open, and dial failure clears candidate', async () => {
  const identity = testIdentity()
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
    socket.write(
      `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`,
    )
    sockets.add(socket)
    socket.on('close', () => sockets.delete(socket))
    socket.write(encodeWsText(JSON.stringify({ type: 'challenge', challengeHex: 'ab'.repeat(32) })))
    socket.once('data', () => {
      socket.write(encodeWsText(JSON.stringify({ type: 'ready', purpose: 'receive', generation: 1, stun: { primaryPort: 19393, altPort: 19394 } })))
    })
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const edgePort = server.address().port

  let round = 0
  const controls = []
  const relay = new PeerEdgeRelay({
    identity,
    probeImpl: async (origin) => {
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
        { relayId: 'edge2', origin: 'http://127.0.0.1:39199' },
      ],
      residences: [],
    }
    round = 1
    relay.handle(catalog)
    await new Promise((r) => setTimeout(r, 80))
    assert.equal(relay.relayId, 'edge1')

    // Single transient ping miss on edge1 must NOT switch to edge2
    round = 2
    relay.handle(catalog)
    await new Promise((r) => setTimeout(r, 50))
    assert.equal(relay.relayId, 'edge1')
    assert.equal(controls.filter((c) => c.type === 'relay-ticket' && c.relayId === 'edge2').length, 0)

    // Rounds 4 & 5: edge2 qualifies (10ms vs 80ms), tries dial -> ticket null -> clears candidate
    round = 4
    relay.handle(catalog)
    await new Promise((r) => setTimeout(r, 50))
    round = 5
    relay.handle(catalog)
    await new Promise((r) => setTimeout(r, 50))
    assert.equal(controls.filter((c) => c.type === 'relay-ticket' && c.relayId === 'edge2').length, 1)
    // Next round starts streak from 1 again instead of retrying dial immediately on 1 sample
    round = 6
    relay.handle(catalog)
    await new Promise((r) => setTimeout(r, 50))
    assert.equal(controls.filter((c) => c.type === 'relay-ticket' && c.relayId === 'edge2').length, 1)
  } finally {
    relay.reset()
    for (const socket of sockets) socket.destroy()
    await new Promise((resolve) => server.close(resolve))
  }
})

function startMockRelayEdgeServer(t, options = {}) {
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
    socket.on('close', () => sockets.delete(socket))
    socket.on('end', () => { if (!socket.destroyed) socket.end() })
    options.onConnection?.(socket)
    if (options.blackhole === true) return
    const respond = () => {
      if (socket.destroyed) return
      const accept = createHash('sha1').update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest('base64')
      socket.write(
        `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`,
      )
      socket.write(encodeWsText(JSON.stringify({ type: 'challenge', challengeHex: 'b'.repeat(64) })))
      socket.on('data', () => {
        if (socket.readySent) return
        socket.readySent = true
        socket.write(encodeWsText(JSON.stringify({ type: 'ready', purpose: 'receive', generation: options.generation ?? 1, stun: null })))
      })
    }
    if (options.upgradeDelayMs) setTimeout(respond, options.upgradeDelayMs)
    else respond()
  })
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address()
      t.after(async () => {
        for (const s of sockets) s.destroy()
        await new Promise((done) => server.close(done))
      })
      resolve(`http://127.0.0.1:${port}`)
    })
  })
}

test('manual preferredRelayId switches immediately, stays pinned over faster edges, and null restores auto', async (t) => {
  const fastOrigin = await startMockRelayEdgeServer(t, { generation: 1 })
  const slowOrigin = await startMockRelayEdgeServer(t, { generation: 2 })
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
  t.after(() => relay.reset())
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
  let relay
  t.after(() => relay?.reset())
  const pinnedOrigin = await startMockRelayEdgeServer(t, { generation: 11 })
  const backupOrigin = await startMockRelayEdgeServer(t, { generation: 12 })

  const scheduled = []
  const origSetTimeout = globalThis.setTimeout
  t.mock.method(globalThis, 'setTimeout', (fn, ms, ...args) => {
    if (ms === 3_000 || ms === 15_000 || ms === 300_000) scheduled.push({ fn, ms })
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
  relay = new PeerEdgeRelay({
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
  await new Promise(setImmediate)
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
  let relay
  t.after(() => relay?.reset())
  let now = 1000
  t.mock.method(Date, 'now', () => now)
  let socket
  const pinned = await startMockRelayEdgeServer(t, { onConnection: (s) => { socket = s } })
  const backup = await startMockRelayEdgeServer(t)
  const catalog = {
    type: 'relay-catalog',
    relays: [{ relayId: 'pinned', origin: pinned }, { relayId: 'backup', origin: backup }],
    residences: [],
  }
  let reachable = true
  const events = []
  relay = new PeerEdgeRelay({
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
  let now = 1_000_000
  t.mock.method(Date, 'now', () => now)
  const sjOrigin = await startMockRelayEdgeServer(t, { generation: 1 })
  const twOrigin = await startMockRelayEdgeServer(t, { generation: 2 })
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
  t.after(() => relay.reset())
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
  const directTag = egressTagForIp('203.0.113.5')
  const proxyTag = egressTagForIp('198.51.100.7')
  assert.notEqual(directTag, proxyTag)
  assert.equal(egressTagForEndpoint('203.0.113.5:4567'), directTag)
  assert.equal(egressTagForEndpoint('2001:db8:abcd::1:4567'), egressTagForIp('2001:db8:abcd::1'))
  assert.equal(egressTagForEndpoint('not-an-ip:1234'), null)
  assert.equal(egressTagForEndpoint(null), null)
  const proxyOrigin = await startMockRelayEdgeServer(t, { generation: 1 })
  const directOrigin = await startMockRelayEdgeServer(t, { generation: 2 })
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
    t.after(() => relay.reset())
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
  for (let i = 0; i < 5 && late.relayId !== 'direct'; i += 1) {
    await sleep(30)
    late.handle(catalog)
  }
  assert.equal(late.relayId, 'direct')
})

test('Happy Eyeballs races the top two candidates when the primary blackholes', async (t) => {
  const blackhole = await startMockRelayEdgeServer(t, { blackhole: true })
  const fast = await startMockRelayEdgeServer(t, { generation: 2 })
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
  t.after(() => relay.reset())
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
  let primaryClosed = false
  const primary = await startMockRelayEdgeServer(t, {
    generation: 1,
    upgradeDelayMs: 220,
    onConnection: (socket) => { socket.on('close', () => { primaryClosed = true }) },
  })
  const secondary = await startMockRelayEdgeServer(t, { generation: 2 })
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
  t.after(() => relay.reset())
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
  assert.ok(engineSrc.includes('mux.collectRelayArqTelemetry()'))
  assert.ok(!/mux as unknown as[^\n]*sessions/.test(engineSrc), 'engine must not peek at PeerMux private sessions')
})
