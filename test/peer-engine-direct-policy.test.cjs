'use strict'

const { describe, test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

const {
  createPeerDirectPolicy,
  DEFAULT_PEER_TUNING,
} = require('../lib/peer/engine-direct-policy.js')
const { generatePeerIdentity } = require('../lib/peer/crypto.js')
const { verifyOrPinPeerKey, writePeerNetwork } = require('../lib/state-store.js')

function makeTempStateFile() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zr-direct-policy-test-'))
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

function makeHarness(stateFile, overrides = {}) {
  const selfId = generatePeerIdentity()
  const clock = makeFakeClock(10_000)
  const members = new Map()
  const counters = makeCounters()
  const controlSent = []
  const errors = []
  const metrics = []
  const muxCalls = []
  const punchCalls = []
  const state = {
    stopped: false,
    networkId: '0123456789abcdef',
    gatewayState: 'authorized',
    forceRelay: false,
    wsOpen: true,
    connEpoch: 1,
    selfWsEpoch: 0,
    selfWsResumed: false,
    selfLanEpoch: 0,
    natType: 'cone',
    directCap: 200,
    tuning: { ...DEFAULT_PEER_TUNING },
    hasActiveTraffic: false,
  }
  const fakeMux = {
    ensureSession: (id, pub, name) => muxCalls.push(['ensureSession', id, name]),
    setPeerName: (id, name) => muxCalls.push(['setPeerName', id, name]),
    dropSession: (id) => muxCalls.push(['dropSession', id]),
    resetSession: (id) => muxCalls.push(['resetSession', id]),
    enableRelayPath: (id) => muxCalls.push(['enableRelayPath', id]),
    setRelayPath: (id, beacon) => muxCalls.push(['setRelayPath', id, beacon]),
    setDirectPath: (id) => muxCalls.push(['setDirectPath', id]),
    setPeerTransportProfile: (id, profile) => muxCalls.push(['setPeerTransportProfile', id, profile]),
    setPeerTuning: (t) => muxCalls.push(['setPeerTuning', t]),
    relayRouteChanged: (id) => muxCalls.push(['relayRouteChanged', id]),
    hasActiveTraffic: () => state.hasActiveTraffic,
    handleOpenedFrame: (h) => muxCalls.push(['handleOpenedFrame', h.srcNodeId]),
  }
  const fakePunch = {
    beginPunch: (info) => punchCalls.push(['beginPunch', info.peerNodeId, info]),
    dropPeer: (id) => punchCalls.push(['dropPeer', id]),
    probeDirectPeer: (id) => punchCalls.push(['probeDirectPeer', id]),
    admitPassivePeer: (id) => punchCalls.push(['admitPassivePeer', id]),
    clearPredictedRetries: (id) => punchCalls.push(['clearPredictedRetries', id]),
    triggerFastProbe: (id, force) => punchCalls.push(['triggerFastProbe', id, force]),
    holdPunchWindowForDelayedCoordinate: (id) => { punchCalls.push(['holdDelayed', id]); return true },
    releaseDelayedCoordinateHold: (id) => punchCalls.push(['releaseDelayed', id]),
    lanEndpoints: () => ['192.168.1.2:4000'],
    peerState: () => null,
    sessionRttMs: () => 25,
    classifyEndpoint: () => 'p2p',
    frameSenderFor: (id) => (frameType) => { punchCalls.push(['sendFrame', id, frameType]) },
  }

  const policy = createPeerDirectPolicy({
    stateFile,
    selfNodeId: selfId.nodeId,
    clock,
    pathReportMs: 15_000,
    keepAliveMs: 5_000,
    members,
    punchCounters: counters,
    readNetworkInterfaces: () => ({}),
    isStopped: () => state.stopped,
    getNetworkId: () => state.networkId,
    getGatewayState: () => state.gatewayState,
    isForceRelay: () => state.forceRelay,
    isWsOpen: () => state.wsOpen,
    getConnEpoch: () => state.connEpoch,
    getSelfWsReanchorEpoch: () => state.selfWsEpoch,
    isSelfWsResumed: () => state.selfWsResumed,
    getSelfLanReanchorEpoch: () => state.selfLanEpoch,
    getNatType: () => state.natType,
    getActivePeerTuning: () => state.tuning,
    setActivePeerTuning: (next) => { state.tuning = next },
    directCap: () => state.directCap,
    getPunch: () => fakePunch,
    getMux: () => fakeMux,
    sendControl: (msg) => { controlSent.push(msg); return true },
    syncSelfLanKey: () => false,
    cancelStunFlight: () => {},
    clearLossStunCooldown: () => {},
    maybeProbeStunOnDirectLost: () => {},
    maybeRefreshStunOnTick: () => {},
    removeEdgeRelayPeer: () => {},
    refreshMounts: () => {},
    unmountPeer: () => {},
    deleteOfflinePeer: () => false,
    updateMountedName: () => {},
    onTelemetryError: (ev) => errors.push(ev),
    onTelemetryMetric: (ev) => metrics.push(ev),
    log: () => {},
    ...overrides,
  })

  return { policy, state, members, counters, clock, controlSent, errors, metrics, muxCalls, punchCalls }
}

describe('createPeerDirectPolicy', () => {
  test('announcePeer blocks TOFU key-mismatch, starts punch for eligible peer, and respects connEpoch on delayed coordinate', () => {
    const tmp = makeTempStateFile()
    try {
      const peerA = generatePeerIdentity()
      const peerB = generatePeerIdentity()
      writePeerNetwork(tmp.stateFile, {
        networkId: '0123456789abcdef',
        gatewayWsUrl: 'wss://gw.example.com/peer/v1/ws',
        gatewayHttpOrigin: 'https://gw.example.com',
        joinedAt: 1_700_000_000_000,
      })
      verifyOrPinPeerKey(tmp.stateFile, peerA.nodeId, peerA.publicKeyHex)

      const { policy, state, members, clock, errors, punchCalls, controlSent } = makeHarness(tmp.stateFile)

      // TOFU mismatch -> blocked
      policy.announcePeer({
        nodeId: peerA.nodeId,
        publicKeyHex: peerB.publicKeyHex,
        name: 'Impostor',
        startPunch: true,
      })
      assert.equal(members.get(peerA.nodeId).state, 'identity-mismatch')
      assert.equal(members.get(peerA.nodeId).path, 'blocked')
      assert.equal(errors[0].errorCode, 'key_mismatch')

      // Eligible peer B -> starts punch
      policy.announcePeer({
        nodeId: peerB.nodeId,
        publicKeyHex: peerB.publicKeyHex,
        name: 'Peer B',
        lanEndpoints: ['192.168.1.9:5000'],
        startPunch: true,
      })
      assert.equal(members.get(peerB.nodeId).state, 'eligible')
      assert.ok(punchCalls.some(([n, id]) => n === 'beginPunch' && id === peerB.nodeId))

      // Path report debounces and reports blocked peer + eligible peer
      clock.advance(200)
      assert.equal(controlSent.length, 1)
      assert.equal(controlSent[0].type, 'path-report')
      assert.deepEqual(
        controlSent[0].peers.map((p) => ({ id: p.peerNodeId, path: p.path, rttMs: p.rttMs })),
        [
          { id: peerA.nodeId, path: 'blocked', rttMs: null },
          { id: peerB.nodeId, path: 'relay', rttMs: null },
        ],
      )

      // Delayed punch-coordinate is ignored if connEpoch advances before timer fires
      const beginBefore = punchCalls.filter(([n]) => n === 'beginPunch').length
      policy.scheduleDelayedPunchCoordinate(
        peerB.nodeId,
        { nodeId: peerB.nodeId, publicKeyHex: peerB.publicKeyHex, startPunch: true },
        300,
      )
      state.connEpoch += 1
      clock.advance(300)
      assert.equal(punchCalls.filter(([n]) => n === 'beginPunch').length, beginBefore)
      assert.ok(punchCalls.some(([n, id]) => n === 'releaseDelayed' && id === peerB.nodeId))
    } finally {
      tmp.cleanup()
    }
  })

  test('direct promotion, RTT-cap demotion, keepalive ×2 demotion, and switchAllPeersToRelay', () => {
    const tmp = makeTempStateFile()
    try {
      const peer = generatePeerIdentity()
      writePeerNetwork(tmp.stateFile, {
        networkId: '0123456789abcdef',
        gatewayWsUrl: 'wss://gw.example.com/peer/v1/ws',
        gatewayHttpOrigin: 'https://gw.example.com',
        joinedAt: 1_700_000_000_000,
      })
      const { policy, members, counters, errors, muxCalls } = makeHarness(tmp.stateFile)
      policy.announcePeer({
        nodeId: peer.nodeId,
        publicKeyHex: peer.publicKeyHex,
        lanEndpoints: ['192.168.1.9:5000'],
        startPunch: true,
      })
      policy.onPunchAttempt(peer.nodeId)
      policy.onDirectReady(peer.nodeId, { mode: 'p2p', endpoint: '198.51.100.1:4000', rttMs: 40 })

      // With cap=200, stays on relay until 2 good RTT samples <= 140ms
      const m = members.get(peer.nodeId)
      assert.equal(m.directActive, false)
      assert.equal(m.path, 'relay')

      policy.onRttSample(peer.nodeId, 50)
      assert.equal(m.directActive, false)
      policy.onRttSample(peer.nodeId, 60)
      assert.equal(m.directActive, true)
      assert.equal(m.path, 'p2p')
      assert.ok(muxCalls.some(([n, id]) => n === 'setDirectPath' && id === peer.nodeId))

      // ARQ profile hysteresis skips small RTO delta when not forced
      const profCountBefore = muxCalls.filter(([n]) => n === 'setPeerTransportProfile').length
      policy.applyArqProfile(m, 'p2p', false)
      assert.equal(muxCalls.filter(([n]) => n === 'setPeerTransportProfile').length, profCountBefore)

      // 2 consecutive unanswered pings demote active direct path
      policy.onPingUnanswered(peer.nodeId)
      assert.equal(m.directActive, true)
      policy.onPingUnanswered(peer.nodeId)
      assert.equal(m.directActive, false)
      assert.equal(m.path, 'relay')
      assert.equal(counters.udpKeepaliveTimeouts, 1)
      assert.equal(errors[errors.length - 1].errorCode, 'udp_keepalive_timeout')

      // switchAllPeersToRelay resets hold & demotion state
      policy.switchAllPeersToRelay()
      assert.equal(m.peerRelayHoldUntil, 0)
      assert.equal(m.directDemoted, false)
      policy.dispose()
    } finally {
      tmp.cleanup()
    }
  })

  test('onPunchFallback classifies failure reasons and suppresses telemetry on background retries', () => {
    const tmp = makeTempStateFile()
    try {
      const peer = generatePeerIdentity()
      writePeerNetwork(tmp.stateFile, {
        networkId: '0123456789abcdef',
        gatewayWsUrl: 'wss://gw.example.com/peer/v1/ws',
        gatewayHttpOrigin: 'https://gw.example.com',
        joinedAt: 1_700_000_000_000,
      })
      const { policy, state, counters, errors, metrics } = makeHarness(tmp.stateFile)
      state.natType = 'symmetric'
      policy.announcePeer({
        nodeId: peer.nodeId,
        publicKeyHex: peer.publicKeyHex,
        natType: 'symmetric',
        startPunch: false,
      })

      policy.onPunchFallback(peer.nodeId, 'zero-candidates')
      assert.equal(counters.zeroCandidatePunches, 1)
      assert.equal(errors[0].errorCode, 'punch_zero_candidates')
      assert.deepEqual(metrics, [{ metricKey: 'peer_punch', dimension: 'fallback_relay' }])

      // Background reprobe updates counters but emits no telemetry
      policy.onPunchFallback(peer.nodeId, 'hello-timeout', { isReprobe: true, isIdleRevival: false })
      assert.equal(counters.symmetricMismatches, 1)
      assert.equal(errors.length, 1)
      assert.equal(metrics.length, 1)
      policy.dispose()
    } finally {
      tmp.cleanup()
    }
  })
})
