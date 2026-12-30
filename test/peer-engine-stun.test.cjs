'use strict'

const { describe, test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

const {
  createPeerStunController,
  normalizeLanEndpoints,
  sameWelcomeStun,
} = require('../lib/peer/engine-stun.js')
const { generatePeerIdentity } = require('../lib/peer/crypto.js')
const { writePeerNetwork } = require('../lib/state-store.js')

function makeTempStateFile() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zr-stun-test-'))
  return {
    stateFile: path.join(dir, 'state.json'),
    cleanup() {
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
    },
  }
}

function makeFakeClock(initialNow = 10_000) {
  let now = initialNow
  let nextId = 1
  const timers = new Map()
  return {
    now: () => now,
    setTimeout(fn, ms) {
      const id = nextId++
      timers.set(id, { fn, due: now + ms, cancelled: false })
      return id
    },
    clearTimeout(id) {
      const entry = timers.get(id)
      if (entry) {
        entry.cancelled = true
        timers.delete(id)
      }
    },
    advance(ms) {
      now += ms
      for (const [id, entry] of [...timers.entries()]) {
        if (!entry.cancelled && entry.due <= now) {
          timers.delete(id)
          entry.fn()
        }
      }
    },
    pendingCount() {
      return timers.size
    },
  }
}

function makeCounters() {
  return {
    stunProbes: 0,
    stunFailures: 0,
    punchAttempts: 0,
    punchSuccesses: 0,
    punchFallbacks: 0,
    zeroCandidatePunches: 0,
    symmetricMismatches: 0,
    helloTimeouts: 0,
    ackTimeouts: 0,
    udpKeepaliveTimeouts: 0,
    directDemotions: { rttCap: 0, pathLost: 0, arqStalled: 0, peerRelay: 0 },
    directLost: 0,
  }
}

function seedNetwork(stateFile) {
  writePeerNetwork(stateFile, {
    networkId: '0123456789abcdef',
    gatewayWsUrl: 'wss://gw.example.com/peer/v1/ws',
    gatewayHttpOrigin: 'https://gw.example.com',
    joinedAt: 1_700_000_000_000,
  })
}

describe('createPeerStunController', () => {
  test('probeOnce tracks ok/partial/timeout/unavailable transitions, latency, and edge-triggered telemetry', async () => {
    const tmp = makeTempStateFile()
    try {
      seedNetwork(tmp.stateFile)
      const clock = makeFakeClock(50_000)
      const identity = generatePeerIdentity()
      const counters = makeCounters()
      const errors = []
      const metrics = []
      let natPredictChanged = 0
      const fakeSocket = {}
      const fakePunch = {
        getPrimarySocket: () => fakeSocket,
        lanEndpoints: () => ['192.168.1.10:4000'],
      }
      const probeQueue = []
      const stun = createPeerStunController({
        stateFile: tmp.stateFile,
        identity,
        clock,
        readNetworkInterfaces: () => ({}),
        getNetworkId: () => '0123456789abcdef',
        isStopped: () => false,
        getGatewayState: () => 'authorized',
        isForceRelay: () => false,
        getConnEpoch: () => 1,
        getPunch: () => fakePunch,
        isEdgeRelayEnabled: () => false,
        getEdgeGeneration: () => undefined,
        getEdgeStunRoute: () => null,
        refreshEdgeRelay: () => {},
        setEdgeLocalEgressTag: () => {},
        sendControl: () => true,
        punchCounters: counters,
        onLocalNatPredictabilityChanged: () => { natPredictChanged += 1 },
        onSelfLanChangedForPeers: () => {},
        onTelemetryError: (ev) => errors.push(ev),
        onTelemetryMetric: (ev) => metrics.push(ev),
        log: () => {},
        probeStunNatTypeImpl: async () => {
          clock.advance(42)
          return probeQueue.shift()
        },
      })

      // 1. Unavailable STUN ports -> status unavailable, no failure counter bump
      stun.probeOnce(null)
      assert.deepEqual(stun.statusSnapshot(), {
        natType: 'unknown',
        stunProbeStatus: 'unavailable',
        stunProbeLatencyMs: null,
      })
      assert.equal(counters.stunFailures, 0)

      const flushProbes = () => new Promise((r) => setImmediate(r))

      // 2. Timeout -> transitions to failing, emits stun_probe_failed + fail metric once
      probeQueue.push({ natType: 'unknown', reflexiveEndpoint: null })
      stun.probeOnce({ primaryPort: 3478, altPort: 3479 }, undefined, true)
      await flushProbes()
      assert.equal(stun.statusSnapshot().stunProbeStatus, 'timeout')
      assert.equal(stun.statusSnapshot().stunProbeLatencyMs, 42)
      assert.equal(counters.stunFailures, 1)
      assert.equal(errors.length, 1)
      assert.equal(errors[0].errorCode, 'stun_probe_failed')
      assert.deepEqual(metrics, [{ metricKey: 'peer_stun', dimension: 'fail' }])

      // 3. Second consecutive failure does not re-emit fail telemetry
      probeQueue.push({ natType: 'unknown', reflexiveEndpoint: null, transportError: true })
      stun.probeOnce({ primaryPort: 3478, altPort: 3479 }, undefined, true)
      await flushProbes()
      assert.equal(stun.statusSnapshot().stunProbeStatus, 'error')
      assert.equal(counters.stunFailures, 2)
      assert.equal(errors.length, 1)

      // 4. Partial (reflexive present with altPort but unknown NAT)
      probeQueue.push({ natType: 'unknown', reflexiveEndpoint: '203.0.113.5:5000' })
      stun.probeOnce({ primaryPort: 3478, altPort: 3479 }, undefined, true)
      await flushProbes()
      assert.equal(stun.statusSnapshot().stunProbeStatus, 'partial')
      assert.deepEqual(metrics[1], { metricKey: 'peer_stun', dimension: 'partial' })

      // 5. Full ok -> cone triggers predictability callback
      probeQueue.push({ natType: 'cone', reflexiveEndpoint: '203.0.113.5:5000' })
      stun.probeOnce({ primaryPort: 3478, altPort: 3479 }, undefined, true)
      await flushProbes()
      assert.deepEqual(stun.statusSnapshot(), {
        natType: 'cone',
        stunProbeStatus: 'ok',
        stunProbeLatencyMs: 42,
      })
      assert.equal(natPredictChanged, 1)
      assert.deepEqual(metrics[2], { metricKey: 'peer_stun', dimension: 'ok' })
    } finally {
      tmp.cleanup()
    }
  })

  test('STUN probe writes same-epoch result and discards stale results independently on cancelFlight, connEpoch bump, or socket swap', async () => {
    const tmp = makeTempStateFile()
    try {
      seedNetwork(tmp.stateFile)
      const flushProbes = async () => {
        await Promise.resolve()
        await Promise.resolve()
      }
      const createCase = () => {
        const clock = makeFakeClock(10_000)
        const identity = generatePeerIdentity()
        const counters = makeCounters()
        const metrics = []
        let connEpoch = 1
        let primarySocket = { id: 'sock-1' }
        const fakePunch = {
          getPrimarySocket: () => primarySocket,
          lanEndpoints: () => [],
        }
        const flights = []
        const stun = createPeerStunController({
          stateFile: tmp.stateFile,
          identity,
          clock,
          readNetworkInterfaces: () => ({}),
          getNetworkId: () => '0123456789abcdef',
          isStopped: () => false,
          getGatewayState: () => 'authorized',
          isForceRelay: () => false,
          getConnEpoch: () => connEpoch,
          getPunch: () => fakePunch,
          isEdgeRelayEnabled: () => false,
          getEdgeGeneration: () => undefined,
          getEdgeStunRoute: () => null,
          refreshEdgeRelay: () => {},
          setEdgeLocalEgressTag: () => {},
          sendControl: () => true,
          punchCounters: counters,
          onLocalNatPredictabilityChanged: () => {},
          onSelfLanChangedForPeers: () => {},
          onTelemetryMetric: (ev) => metrics.push(ev),
          log: () => {},
          probeStunNatTypeImpl: (opts) => new Promise((resolve, reject) => {
            flights.push({ signal: opts.signal, resolve, reject })
          }),
        })
        return {
          stun,
          flights,
          metrics,
          bumpEpoch: () => { connEpoch += 1 },
          swapSocket: () => { primarySocket = { id: `sock-${Date.now()}-${Math.random()}` } },
        }
      }

      // 1. Positive control: same epoch, same flight, same socket -> writes result
      {
        const ctx = createCase()
        ctx.stun.probeOnce({ primaryPort: 3478, altPort: null })
        assert.equal(ctx.flights.length, 1)
        assert.equal(ctx.flights[0].signal.aborted, false)
        ctx.flights[0].resolve({ natType: 'public', reflexiveEndpoint: '198.51.100.1:4000' })
        await flushProbes()
        assert.equal(ctx.stun.statusSnapshot().natType, 'public')
        assert.equal(ctx.stun.statusSnapshot().stunProbeStatus, 'ok')
      }

      // 2. cancelFlight ONLY (same epoch, same socket) -> aborts signal & ignores resolved result
      {
        const ctx = createCase()
        ctx.stun.probeOnce({ primaryPort: 3478, altPort: null })
        ctx.stun.cancelFlight()
        assert.equal(ctx.flights[0].signal.aborted, true)
        ctx.flights[0].resolve({ natType: 'public', reflexiveEndpoint: '198.51.100.1:4000' })
        await flushProbes()
        assert.equal(ctx.stun.statusSnapshot().natType, null)
        assert.equal(ctx.stun.statusSnapshot().stunProbeStatus, 'idle')
      }

      // 3a. connEpoch bump ONLY on resolve path (no cancelFlight, same socket) -> discards stale result
      {
        const ctx = createCase()
        ctx.stun.probeOnce({ primaryPort: 3478, altPort: null })
        ctx.bumpEpoch()
        assert.equal(ctx.flights[0].signal.aborted, false)
        ctx.flights[0].resolve({ natType: 'cone', reflexiveEndpoint: '198.51.100.2:4001' })
        await flushProbes()
        assert.equal(ctx.stun.statusSnapshot().natType, null)
        assert.equal(ctx.stun.statusSnapshot().stunProbeStatus, 'idle')
        assert.equal(ctx.metrics.length, 0)
      }

      // 3b. connEpoch bump ONLY on reject path (no cancelFlight, same socket) -> discards stale error
      {
        const ctx = createCase()
        ctx.stun.probeOnce({ primaryPort: 3478, altPort: null })
        ctx.bumpEpoch()
        ctx.flights[0].reject(new Error('stale probe failure'))
        await flushProbes()
        assert.equal(ctx.stun.statusSnapshot().natType, null)
        assert.equal(ctx.stun.statusSnapshot().stunProbeStatus, 'idle')
        assert.equal(ctx.metrics.length, 0)
      }

      // 4. Socket replacement ONLY (no cancelFlight, same epoch) -> discards stale result
      {
        const ctx = createCase()
        ctx.stun.probeOnce({ primaryPort: 3478, altPort: null })
        ctx.swapSocket()
        ctx.flights[0].resolve({ natType: 'cone', reflexiveEndpoint: '198.51.100.3:4002' })
        await flushProbes()
        assert.equal(ctx.stun.statusSnapshot().natType, null)
        assert.equal(ctx.stun.statusSnapshot().stunProbeStatus, 'idle')
      }
    } finally {
      tmp.cleanup()
    }
  })

  test('syncLan detects NIC change, deduplicates lan-endpoints-update, and addressWatch abandons vanished IP', () => {
    const tmp = makeTempStateFile()
    try {
      seedNetwork(tmp.stateFile)
      const clock = makeFakeClock(10_000)
      const identity = generatePeerIdentity()
      const counters = makeCounters()
      const sentControl = []
      let edgeRefreshes = 0
      let peerReconciles = 0
      let currentLanEndpoints = ['10.0.0.2:5000']
      let currentNets = { en0: [{ address: '10.0.0.2' }] }
      const fakePunch = {
        getPrimarySocket: () => ({}),
        lanEndpoints: () => currentLanEndpoints,
      }
      const stun = createPeerStunController({
        stateFile: tmp.stateFile,
        identity,
        clock,
        readNetworkInterfaces: () => currentNets,
        getNetworkId: () => '0123456789abcdef',
        isStopped: () => false,
        getGatewayState: () => 'authorized',
        isForceRelay: () => false,
        getConnEpoch: () => 1,
        getPunch: () => fakePunch,
        isEdgeRelayEnabled: () => true,
        getEdgeGeneration: () => undefined,
        getEdgeStunRoute: () => null,
        refreshEdgeRelay: () => { edgeRefreshes += 1 },
        setEdgeLocalEgressTag: () => {},
        sendControl: (msg) => { sentControl.push(msg); return true },
        punchCounters: counters,
        onLocalNatPredictabilityChanged: () => {},
        onSelfLanChangedForPeers: () => { peerReconciles += 1 },
        log: () => {},
        probeStunNatTypeImpl: async () => ({ natType: 'cone', reflexiveEndpoint: '198.51.100.2:5000' }),
      })

      // First sync seeds baseline without triggering change
      assert.equal(stun.syncLan(currentNets), false)
      assert.equal(stun.getSelfLanReanchorEpoch(), 0)

      // Deduplicated lan-endpoints-update
      assert.equal(stun.syncReportedLanEndpoints(currentNets), true)
      assert.equal(stun.syncReportedLanEndpoints(currentNets), false)
      assert.equal(sentControl.length, 1)
      assert.equal(sentControl[0].type, 'lan-endpoints-update')

      // NIC IP changes -> increments epoch, refreshes edge, sends update, reconciles peers
      currentLanEndpoints = ['10.0.0.9:5000']
      currentNets = { en0: [{ address: '10.0.0.9' }] }
      assert.equal(stun.syncLan(currentNets), true)
      assert.equal(stun.getSelfLanReanchorEpoch(), 1)
      assert.equal(edgeRefreshes, 1)
      assert.equal(peerReconciles, 1)
      assert.equal(sentControl.length, 2)

      // addressWatch tolerates null networkInterfaces and abandons when localAddress disappears
      let abandoned = 0
      const fakeWs = {
        localAddress: '::ffff:10.0.0.9',
        abandon() { abandoned += 1 },
      }
      stun.startAddressWatch(fakeWs, () => true, currentNets)
      currentNets = null
      clock.advance(500)
      assert.equal(abandoned, 0)

      currentNets = { en0: [{ address: '10.0.0.77' }] }
      clock.advance(500)
      assert.equal(abandoned, 1)

      stun.stop()
      assert.equal(clock.pendingCount(), 0)
    } finally {
      tmp.cleanup()
    }
  })

  test('normalizeLanEndpoints and sameWelcomeStun handle edge inputs cleanly', () => {
    assert.deepEqual(
      normalizeLanEndpoints([' 10.0.0.1:1234 ', '10.0.0.1:1234', '', '  ']),
      ['10.0.0.1:1234'],
    )
    assert.equal(sameWelcomeStun({ primaryPort: 3478, altPort: 3479 }, { primaryPort: 3478, altPort: 3479 }), true)
    assert.equal(sameWelcomeStun({ primaryPort: 3478, altPort: null }, { primaryPort: 3478, altPort: 3479 }), false)
    assert.equal(sameWelcomeStun(null, undefined), true)
  })
})
