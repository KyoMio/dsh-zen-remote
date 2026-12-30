'use strict'

const { describe, test } = require('node:test')
const assert = require('node:assert/strict')
const { EventEmitter } = require('node:events')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

const { createPeerWsSession } = require('../lib/peer/engine-ws-session.js')
const { writePeerNetwork } = require('../lib/state-store.js')

function makeTempStateFile() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zr-ws-session-test-'))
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
      timers.set(id, { fn, due: now + ms, delay: ms, cancelled: false })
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
    nextDelay() {
      let best = null
      for (const entry of timers.values()) {
        if (!entry.cancelled && (best === null || entry.due < best.due)) best = entry
      }
      return best === null ? null : best.due - now
    },
    pendingCount() {
      return timers.size
    },
  }
}

class FakeWsClient extends EventEmitter {
  constructor(url) {
    super()
    this.url = url
    this.state = 'connecting'
    this.localAddress = '127.0.0.1'
    this.sent = []
    this.closedWith = null
  }
  send(data, highPriority) {
    this.sent.push({ data, highPriority })
  }
  close(code = 1000, reason = '') {
    this.closedWith = { code, reason }
    if (this.state !== 'closed') {
      this.state = 'closed'
      this.emit('close', code, reason)
    }
  }
  abandon() {
    this.close(1006, 'abandoned')
  }
  triggerOpen() {
    this.state = 'open'
    this.emit('open')
  }
}

describe('createPeerWsSession', () => {
  test('handles auth timeout, exponential backoff, clock-skew backoff, and connEpoch bumps', () => {
    const tmp = makeTempStateFile()
    try {
      writePeerNetwork(tmp.stateFile, {
        networkId: '0123456789abcdef',
        gatewayWsUrl: 'wss://gw.example.com',
        gatewayHttpOrigin: 'https://gw.example.com',
        joinedAt: 1_700_000_000_000,
      })
      const clock = makeFakeClock(10_000)
      const clients = []
      const errors = []
      const metrics = []
      let gatewayState = 'unconfigured'
      let networkId = null
      let closeCleanups = 0

      const session = createPeerWsSession({
        stateFile: tmp.stateFile,
        clock,
        hasCustomClock: true,
        wsBaseMs: 1_000,
        wsMaxMs: 8_000,
        wsAuthTimeoutMs: 5_000,
        isStopped: () => false,
        setNetworkId: (id) => { networkId = id },
        getGatewayState: () => gatewayState,
        setGatewayState: (s) => { gatewayState = s },
        onControlMessage: () => {},
        onBinaryRelayFrame: () => {},
        hasMux: () => true,
        onWsOpenResetStunEpoch: () => {},
        onWsCloseCleanup: () => { closeCleanups += 1 },
        onTelemetryError: (ev) => errors.push(ev),
        onTelemetryMetric: (ev) => metrics.push(ev),
        log: () => {},
        createWsClient: (url) => {
          const c = new FakeWsClient(url)
          clients.push(c)
          return c
        },
      })

      session.connect()
      assert.equal(networkId, '0123456789abcdef')
      assert.equal(gatewayState, 'connecting')
      assert.equal(clients.length, 1)
      assert.equal(clients[0].url, 'wss://gw.example.com/peer/v1/ws')

      // Open without welcome -> auth timeout after 5s
      clients[0].triggerOpen()
      clock.advance(5_000)
      assert.equal(gatewayState, 'offline')
      assert.equal(closeCleanups, 1)
      assert.equal(session.getConnEpoch(), 1)
      assert.equal(errors[0].errorCode, 'ws_keepalive_timeout')
      assert.deepEqual(metrics, [{ metricKey: 'peer_ws', dimension: 'handshake_failed' }])

      // First reconnect scheduled at wsBaseMs = 1000ms
      assert.equal(clock.nextDelay(), 1_000)
      clock.advance(1_000)
      assert.equal(clients.length, 2)

      // Close immediately -> second reconnect at 2000ms
      clients[1].close(1006, 'drop')
      assert.equal(session.getConnEpoch(), 2)
      assert.equal(clock.nextDelay(), 2_000)

      // Record clock skew -> reconnect switches to 60s backoff
      clock.advance(2_000)
      assert.equal(clients.length, 3)
      session.recordClockSkew()
      assert.equal(session.isClockSkewDetected(), true)
      clients[2].close(1000, 'clock skew')
      assert.equal(clock.nextDelay(), 60_000)

      // resetSession bumps connEpoch and clears clockSkew + timers
      const epochBeforeReset = session.getConnEpoch()
      session.resetSession()
      assert.equal(session.getConnEpoch(), epochBeforeReset + 1)
      assert.equal(session.isClockSkewDetected(), false)
      assert.equal(clock.pendingCount(), 0)
    } finally {
      tmp.cleanup()
    }
  })

  test('routes control JSON and binary frames, guards single-settlement attempt metric, and retries incompatible state', () => {
    const tmp = makeTempStateFile()
    try {
      writePeerNetwork(tmp.stateFile, {
        networkId: '0123456789abcdef',
        gatewayWsUrl: 'wss://gw.example.com',
        gatewayHttpOrigin: 'https://gw.example.com',
        joinedAt: 1_700_000_000_000,
      })
      const clock = makeFakeClock(10_000)
      const clients = []
      const controls = []
      const relayFrames = []
      const metrics = []
      let gatewayState = 'unconfigured'
      let stopped = false

      const session = createPeerWsSession({
        stateFile: tmp.stateFile,
        clock,
        hasCustomClock: true,
        wsBaseMs: 1_000,
        wsMaxMs: 30_000,
        wsAuthTimeoutMs: 5_000,
        isStopped: () => stopped,
        setNetworkId: () => {},
        getGatewayState: () => gatewayState,
        setGatewayState: (s) => { gatewayState = s },
        onControlMessage: (msg) => controls.push(msg),
        onBinaryRelayFrame: (buf) => relayFrames.push(buf),
        hasMux: () => true,
        onWsOpenResetStunEpoch: () => {},
        onWsCloseCleanup: () => {},
        onTelemetryMetric: (ev) => metrics.push(ev),
        log: () => {},
        createWsClient: (url) => {
          const c = new FakeWsClient(url)
          clients.push(c)
          return c
        },
      })

      session.connect()
      clients[0].triggerOpen()
      // Auth deadline timer must be armed upon open
      assert.equal(clock.pendingCount(), 1)
      assert.equal(clock.nextDelay(), 5_000)

      // Control JSON routed; malformed JSON ignored
      clients[0].emit('message', Buffer.from('{"type":"challenge"}'), false)
      clients[0].emit('message', Buffer.from('not-json'), false)
      assert.deepEqual(controls, [{ type: 'challenge' }])

      // Binary frame dropped while not authorized, delivered once authorized
      clients[0].emit('message', Buffer.from([1, 2, 3, 4]), true)
      assert.equal(relayFrames.length, 0)

      // Welcome clears the active auth deadline timer; advancing past 5s must not timeout
      session.onWelcomeAccepted('authorized', 'c'.repeat(32))
      assert.equal(clock.pendingCount(), 0)
      gatewayState = 'authorized'
      clock.advance(10_000)
      assert.equal(clients[0].closedWith, null)
      assert.equal(gatewayState, 'authorized')

      session.emitConnectedMetric()
      session.emitConnectedMetric()
      assert.deepEqual(metrics, [{ metricKey: 'peer_ws', dimension: 'connected' }])

      clients[0].emit('message', Buffer.from([1, 2, 3, 4]), true)
      assert.equal(relayFrames.length, 1)

      // Incompatible retry schedules 5m timer and reconnects
      session.setReconnectable(false)
      gatewayState = 'incompatible'
      session.closeCurrent()
      session.scheduleIncompatibleRetry()
      assert.equal(clock.pendingCount(), 1)
      assert.equal(clock.nextDelay(), 5 * 60_000)
      clock.advance(5 * 60_000)
      assert.equal(clients.length, 2)
      assert.equal(gatewayState, 'connecting')

      // resetSession() clears active auth deadline + scheduled incompatible retry and bumps connEpoch
      clients[1].triggerOpen()
      session.scheduleIncompatibleRetry()
      assert.equal(clock.pendingCount(), 2)
      const epochBeforeReset = session.getConnEpoch()
      session.resetSession()
      assert.equal(clock.pendingCount(), 0)
      assert.ok(session.getConnEpoch() > epochBeforeReset)
      clock.advance(10 * 60_000)
      assert.equal(clients.length, 2)

      // stop() clears active auth deadline + pending incompatible retry; no late timeout or reconnect
      session.prepareJoinOrResume()
      session.connect()
      assert.equal(clients.length, 3)
      clients[2].triggerOpen()
      session.scheduleIncompatibleRetry()
      assert.equal(clock.pendingCount(), 2)
      stopped = true
      session.stop()
      assert.equal(clock.pendingCount(), 0)
      clock.advance(10 * 60_000)
      assert.equal(clients.length, 3)
      assert.equal(gatewayState, 'connecting')
    } finally {
      tmp.cleanup()
    }
  })

  test('normalizes and validates quotaState on auth-ok and relay-quota-status frames before dispatch', () => {
    const tmp = makeTempStateFile()
    try {
      writePeerNetwork(tmp.stateFile, {
        networkId: '0123456789abcdef',
        gatewayWsUrl: 'wss://gw.example.com',
        gatewayHttpOrigin: 'https://gw.example.com',
        gatewayConsoleOrigin: 'https://console.example.com/some-path?q=1',
        joinedAt: 1_700_000_000_000,
      })
      const clients = []
      const controls = []
      let gatewayState = 'authorized'
      const session = createPeerWsSession({
        stateFile: tmp.stateFile,
        clock: makeFakeClock(10_000),
        hasCustomClock: true,
        wsBaseMs: 1_000,
        wsMaxMs: 30_000,
        wsAuthTimeoutMs: 5_000,
        isStopped: () => false,
        setNetworkId: () => {},
        getGatewayState: () => gatewayState,
        setGatewayState: (s) => { gatewayState = s },
        onControlMessage: (msg) => controls.push(msg),
        onBinaryRelayFrame: () => {},
        hasMux: () => false,
        onWsOpenResetStunEpoch: () => {},
        onWsCloseCleanup: () => {},
        log: () => {},
        createWsClient: (url) => {
          const c = new FakeWsClient(url)
          clients.push(c)
          return c
        },
      })
      session.connect()
      clients[0].triggerOpen()
      const send = (obj) => clients[0].emit('message', Buffer.from(JSON.stringify(obj)), false)

      send({
        type: 'relay-quota-status',
        exhausted: true,
        gatewayOrigin: 'https://evil.example',
        gatewayConsoleUrl: 'https://evil.example',
        gatewayConsoleOrigin: 'https://evil.example',
        relayQuotaActionOrigins: ['https://evil.example'],
        quotaState: {
          level: 'exhausted',
          pct: 101,
          usedBytes: 101,
          baseQuotaBytes: 100,
          packRemainingBytes: 5,
          softThrottled: true,
          hardStopped: false,
          softThrottleRateKbps: 128,
          actionUrl: 'https://evil.example/topup',
          actionKind: 'topup',
          extra: 'drop-me',
        },
      })
      assert.equal(controls[0].quotaState.level, 'exhausted')
      assert.equal(controls[0].quotaState.softThrottleRateKbps, 128)
      assert.equal('actionUrl' in controls[0].quotaState, false)
      assert.equal('extra' in controls[0].quotaState, false)
      assert.equal(controls[0].gatewayOrigin, 'https://gw.example.com')
      assert.equal(controls[0].gatewayConsoleUrl, 'https://console.example.com', 'configured console origin overrides untrusted frame data')
      assert.equal('relayQuotaActionOrigins' in controls[0], false, 'untrusted action origin hints are stripped')
      assert.equal(JSON.stringify(controls[0]).includes('evil.example'), false)

      send({ type: 'relay-quota-status', exhausted: false, quotaState: { level: 'warning', pct: 'bad' } })
      assert.equal('quotaState' in controls[1], false, 'malformed quotaState is stripped at the frame boundary')
      assert.equal(controls[1].gatewayOrigin, 'https://gw.example.com')

      send({ type: 'auth-ok', relayQuotaExhausted: false, quotaState: { level: 'warning', pct: 80, usedBytes: 8, baseQuotaBytes: 10, packRemainingBytes: 0, softThrottled: false, hardStopped: false, actionUrl: 'https://gw.example.com/topup' } })
      assert.equal(controls[2].quotaState.actionUrl, 'https://gw.example.com/topup')
      assert.equal(controls[2].type, 'auth-ok')
      assert.equal(controls[2].gatewayOrigin, 'https://gw.example.com')
      assert.equal(controls[2].gatewayConsoleUrl, 'https://console.example.com')

      send({
        type: 'welcome',
        status: 'authorized',
        relayQuotaExhausted: false,
        quotaState: {
          level: 'exhausted',
          pct: 100,
          usedBytes: 100,
          baseQuotaBytes: 100,
          packRemainingBytes: 0,
          softThrottled: false,
          hardStopped: true,
          actionUrl: 'https://evil.example/topup',
        },
      })
      assert.equal(controls[3].type, 'welcome')
      assert.equal(controls[3].gatewayOrigin, 'https://gw.example.com', 'welcome receives the configured gateway origin')
      assert.equal(controls[3].gatewayConsoleUrl, 'https://console.example.com', 'welcome receives the configured console origin')
      assert.equal('actionUrl' in controls[3].quotaState, false, 'welcome quota actionUrl is origin-checked')

      send({
        type: 'relay-quota-status',
        exhausted: false,
        quotaState: {
          level: 'warning',
          pct: 80,
          usedBytes: 8,
          baseQuotaBytes: 10,
          packRemainingBytes: 0,
          softThrottled: false,
          hardStopped: false,
          actionUrl: 'https://console.example.com/plans',
        },
      })
      assert.equal(controls[4].quotaState.actionUrl, 'https://console.example.com/plans', 'configured console action URLs pass validation')
    } finally {
      tmp.cleanup()
    }
  })
})
