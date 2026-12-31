'use strict'

const { describe, test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

const { createPeerControlDispatcher } = require('../lib/peer/engine-control.js')
const { generatePeerIdentity, verifyGatewayChallenge } = require('../lib/peer/crypto.js')
const { parseRelayQuotaState, safeQuotaActionHref } = require('../lib/peer/version-sync.js')
const { peerOverview } = require('../lib/admin-routes.js')
const {
  readPeerNetwork,
  readPeerRevokedNotice,
  writePeerNetwork,
  writePeerRevokedNotice,
} = require('../lib/state-store.js')

function makeTempStateFile() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zr-control-test-'))
  return {
    stateFile: path.join(dir, 'state.json'),
    cleanup() {
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
    },
  }
}

function makeHarness(stateFile, overrides = {}) {
  const identity = generatePeerIdentity()
  const members = new Map()
  const calls = []
  const state = {
    networkId: '0123456789abcdef',
    pendingJoinPermit: undefined,
    gatewayState: 'connecting',
    deniedReason: null,
    pauseReason: null,
    relayQuotaExhausted: false,
    relayQuotaState: null,
    maxPeers: null,
    capFromGateway: null,
    forceRelay: false,
    hasReceivedWelcome: false,
    gatewayVersion: null,
    recommendedPluginVersion: null,
    gatewayWireCompatLevel: null,
    gatewayMaxRelayFrameBytes: 1200,
    edgeRelayEnabled: true,
    welcomeStun: null,
    wsReconnectable: true,
    connEpoch: 0,
    clockSkewStreak: 0,
  }
  const activeWs = { localAddress: '127.0.0.1', abandon() {} }
  const deps = {
    stateFile,
    runtimeId: 'a'.repeat(32),
    identity,
    clock: { now: () => 1_700_000_000_000 },
    serverName: () => 'TestHost',
    pluginVersion: () => '3.1.11',
    recommendedGatewayVersion: () => '0.2.12',
    readNetworkInterfaces: () => ({ lo0: [{ address: '127.0.0.1' }] }),
    getNetworkId: () => state.networkId,
    setNetworkId: (id) => { state.networkId = id },
    getPendingJoinPermit: () => state.pendingJoinPermit,
    clearPendingJoinPermit: () => { state.pendingJoinPermit = undefined },
    getGatewayState: () => state.gatewayState,
    setGatewayState: (next) => {
      calls.push(['setGatewayState', next])
      state.gatewayState = next
    },
    setDeniedReason: (r) => { state.deniedReason = r },
    setPauseReason: (r) => { state.pauseReason = r },
    getRelayQuotaExhausted: () => state.relayQuotaExhausted,
    setRelayQuotaExhausted: (v) => { state.relayQuotaExhausted = v },
    setRelayQuotaState: (v) => { state.relayQuotaState = v },
    getMaxPeers: () => state.maxPeers,
    setMaxPeers: (v) => { state.maxPeers = v },
    getCapFromGateway: () => state.capFromGateway,
    setCapFromGateway: (v) => { state.capFromGateway = v },
    isForceRelay: () => state.forceRelay,
    setForceRelay: (v) => { state.forceRelay = v },
    setHasReceivedWelcome: (v) => { state.hasReceivedWelcome = v },
    setGatewayVersionFromGateway: (v) => { state.gatewayVersion = v },
    setRecommendedPluginVersionFromGateway: (v) => { state.recommendedPluginVersion = v },
    setGatewayWireCompatLevel: (v) => { state.gatewayWireCompatLevel = v },
    setGatewayMaxRelayFrameBytes: (v) => { state.gatewayMaxRelayFrameBytes = v },
    syncMuxRelayFrameLimit: () => { calls.push(['syncMuxRelayFrameLimit']) },
    isEdgeRelayEnabled: () => state.edgeRelayEnabled,
    handleEdgeRelay: (msg) => { calls.push(['handleEdgeRelay', msg.type]); return true },
    resetEdgeRelay: () => { calls.push(['resetEdgeRelay']) },
    getMembers: () => members,
    getLanEndpoints: () => ['192.168.1.5:4000'],
    sendControl: (msg) => { calls.push(['sendControl', msg]); return true },
    getActiveWs: () => activeWs,
    onWelcomeAccepted: (status, continuity) => { calls.push(['onWelcomeAccepted', status, continuity]) },
    emitConnectedMetric: () => { calls.push(['emitConnectedMetric', state.gatewayState]) },
    clearSelfContinuity: () => { calls.push(['clearSelfContinuity']) },
    clearAuthDeadline: () => { calls.push(['clearAuthDeadline']) },
    setWsReconnectable: (v) => { state.wsReconnectable = v },
    closeCurrentWs: () => { calls.push(['closeCurrentWs']) },
    scheduleIncompatibleRetry: () => { calls.push(['scheduleIncompatibleRetry']) },
    recordClockSkew: () => { state.clockSkewStreak += 1; return state.clockSkewStreak },
    bumpConnEpoch: () => { state.connEpoch += 1; return state.connEpoch },
    getWelcomeStun: () => state.welcomeStun,
    setWelcomeStun: (stun) => {
      const changed = JSON.stringify(stun) !== JSON.stringify(state.welcomeStun)
      state.welcomeStun = stun
      return changed
    },
    probeStunOnce: (stun) => { calls.push(['probeStunOnce', stun]) },
    cancelStunFlight: () => { calls.push(['cancelStunFlight']) },
    invalidateStunProbedEpoch: () => { calls.push(['invalidateStunProbedEpoch']) },
    clearLossStunCooldown: () => { calls.push(['clearLossStunCooldown']) },
    markReportedLanEndpoints: (eps) => { calls.push(['markReportedLanEndpoints', eps]) },
    syncSelfLanKey: () => false,
    syncReportedLanEndpoints: () => true,
    startAddressWatch: (ws) => { calls.push(['startAddressWatch', ws !== null]) },
    stopAddressWatch: () => { calls.push(['stopAddressWatch']) },
    applyGatewayNatUpdate: (nat) => { calls.push(['applyGatewayNatUpdate', nat]) },
    clearNatType: () => { calls.push(['clearNatType']) },
    clearAllPendingPunchTimers: () => { calls.push(['clearAllPendingPunchTimers']) },
    clearGoneGrace: (id) => { calls.push(['clearGoneGrace', id]) },
    armGoneGrace: (id) => { calls.push(['armGoneGrace', id]) },
    announcePeer: (info) => { calls.push(['announcePeer', info.nodeId.toLowerCase(), info.startPunch]) },
    memberGone: (id, transient) => { calls.push(['memberGone', id, transient]); members.delete(id.toLowerCase()) },
    scheduleDelayedPunchCoordinate: (id, payload, delayMs) => {
      calls.push(['scheduleDelayedPunchCoordinate', id, delayMs, payload.reflexiveEndpoint])
    },
    switchAllPeersToRelay: () => { calls.push(['switchAllPeersToRelay']) },
    repunchEligiblePeers: (opts) => { calls.push(['repunchEligiblePeers', opts]) },
    applyGatewayPeerTuning: (raw) => { calls.push(['applyGatewayPeerTuning', raw]) },
    armPathReport: () => { calls.push(['armPathReport']) },
    schedulePathReport: () => { calls.push(['schedulePathReport']) },
    armEdgeHealth: () => { calls.push(['armEdgeHealth']) },
    refreshMounts: () => { calls.push(['refreshMounts']) },
    clearOfflinePeers: (unmount) => { calls.push(['clearOfflinePeers', unmount]) },
    setMuxPeerName: (id, name) => { calls.push(['setMuxPeerName', id, name]) },
    updateVirtualName: (id, name) => { calls.push(['updateVirtualName', id, name]) },
    resetActiveSession: () => { calls.push(['resetActiveSession']) },
    onHostedGuidance: (g) => { calls.push(['onHostedGuidance', g]) },
    onHostedUpdated: () => { calls.push(['onHostedUpdated']) },
    onTelemetryError: (ev) => { calls.push(['onTelemetryError', ev]) },
    log: () => {},
    ...overrides,
  }
  const dispatcher = createPeerControlDispatcher(deps)
  return { dispatcher, state, members, calls, identity }
}

describe('createPeerControlDispatcher', () => {
  test('challenge sends signed auth frame with mutually-exclusive joinKeyProofHex or joinPermit and verifies signature', () => {
    const tmp = makeTempStateFile()
    try {
      const challengeHex = 'deadbeef01020304'
      const networkId = '0123456789abcdef'

      // 1. Join-key path (no pendingJoinPermit)
      writePeerNetwork(tmp.stateFile, {
        networkId,
        gatewayWsUrl: 'wss://gw.example.com/peer/v1/ws',
        gatewayHttpOrigin: 'https://gw.example.com',
        joinedAt: 1_700_000_000_000,
        joinKey: 'secret-join-key',
      })
      const h1 = makeHarness(tmp.stateFile)
      h1.dispatcher.handleControl({
        type: 'challenge',
        challengeHex,
        peerReconnectVersion: 1,
      })

      const authCall1 = h1.calls.find(([name]) => name === 'sendControl')
      assert.ok(authCall1 !== undefined)
      const auth1 = authCall1[1]
      assert.equal(auth1.type, 'auth')
      assert.equal(auth1.runtimeId, 'a'.repeat(32))
      assert.equal(typeof auth1.joinKeyProofHex, 'string')
      assert.equal('joinPermit' in auth1, false)
      assert.equal(
        verifyGatewayChallenge({
          publicKeyHex: h1.identity.publicKeyHex,
          challengeHex,
          networkId,
          nodeId: h1.identity.nodeId,
          timestamp: auth1.timestamp,
          signatureHex: auth1.signatureHex,
          runtimeId: auth1.runtimeId,
        }),
        true,
      )
      assert.ok(h1.calls.some(([name]) => name === 'markReportedLanEndpoints'))

      // 2. Join-permit path (no joinKey)
      const permit = 'A'.repeat(43)
      writePeerNetwork(tmp.stateFile, {
        networkId,
        gatewayWsUrl: 'wss://gw.example.com/peer/v1/ws',
        gatewayHttpOrigin: 'https://gw.example.com',
        joinedAt: 1_700_000_000_000,
      })
      const h2 = makeHarness(tmp.stateFile)
      h2.state.pendingJoinPermit = permit
      h2.dispatcher.handleControl({
        type: 'challenge',
        challengeHex,
        peerReconnectVersion: 1,
      })

      const authCall2 = h2.calls.find(([name]) => name === 'sendControl')
      assert.ok(authCall2 !== undefined)
      const auth2 = authCall2[1]
      assert.equal(auth2.type, 'auth')
      assert.equal(auth2.joinPermit, permit)
      assert.equal('joinKeyProofHex' in auth2, false)
      assert.equal(
        verifyGatewayChallenge({
          publicKeyHex: h2.identity.publicKeyHex,
          challengeHex,
          networkId,
          nodeId: h2.identity.nodeId,
          timestamp: auth2.timestamp,
          signatureHex: auth2.signatureHex,
          runtimeId: auth2.runtimeId,
        }),
        true,
      )
    } finally {
      tmp.cleanup()
    }
  })

  test('welcome (authorized) executes metadata -> member reconciliation (with gone-grace) -> probes/reporting in order', () => {
    const tmp = makeTempStateFile()
    try {
      writePeerNetwork(tmp.stateFile, {
        networkId: '0123456789abcdef',
        gatewayWsUrl: 'wss://gw.example.com/peer/v1/ws',
        gatewayHttpOrigin: 'https://gw.example.com',
        joinedAt: 1_700_000_000_000,
      })
      writePeerRevokedNotice(tmp.stateFile, {
        deviceName: 'TestHost',
        gatewayHost: 'https://gw.example.com',
        networkId: '0123456789abcdef',
        reason: 'old',
        revokedAt: 1,
      })
      let snapshotAtFirstAnnounce = null
      let harnessRef = null
      const h = makeHarness(tmp.stateFile, {
        announcePeer: (info) => {
          if (snapshotAtFirstAnnounce === null) {
            snapshotAtFirstAnnounce = {
              maxPeers: harnessRef.state.maxPeers,
              capFromGateway: harnessRef.state.capFromGateway,
              hasReceivedWelcome: harnessRef.state.hasReceivedWelcome,
              persisted: readPeerNetwork(tmp.stateFile),
              revokedNotice: readPeerRevokedNotice(tmp.stateFile),
              welcomeAcceptedSeen: harnessRef.calls.some(([n]) => n === 'onWelcomeAccepted'),
            }
          }
          harnessRef.calls.push(['announcePeer', info.nodeId.toLowerCase(), info.startPunch])
        },
      })
      harnessRef = h
      const { dispatcher, state, members, calls } = h
      members.set('direct01', { nodeId: 'direct01', directActive: true, path: 'p2p' })
      members.set('relay002', { nodeId: 'relay002', directActive: false, path: 'relay' })

      dispatcher.handleControl({
        type: 'welcome',
        status: 'authorized',
        continuityId: 'b'.repeat(32),
        maxPeers: 12,
        peerDirectMaxRttMs: 250,
        stun: { primaryPort: 3478, altPort: 3479 },
        peers: [
          { nodeId: 'peer0003', publicKeyHex: '11'.repeat(32), name: 'Peer 3', lanEndpoints: ['10.0.0.3:4000'] },
        ],
      })

      // Step 1 metadata + persistence must already be committed BEFORE step 2 announcePeer runs
      assert.ok(snapshotAtFirstAnnounce !== null)
      assert.equal(snapshotAtFirstAnnounce.welcomeAcceptedSeen, true)
      assert.equal(snapshotAtFirstAnnounce.hasReceivedWelcome, true)
      assert.equal(snapshotAtFirstAnnounce.maxPeers, 12)
      assert.equal(snapshotAtFirstAnnounce.capFromGateway, 250)
      assert.equal(snapshotAtFirstAnnounce.persisted.everAdmitted, true)
      assert.equal(snapshotAtFirstAnnounce.persisted.maxPeersFromGateway, 12)
      assert.equal(snapshotAtFirstAnnounce.persisted.peerDirectMaxRttMsFromGateway, 250)
      assert.equal(snapshotAtFirstAnnounce.revokedNotice, undefined)

      assert.equal(state.gatewayState, 'authorized')
      assert.equal(state.maxPeers, 12)
      assert.equal(state.capFromGateway, 250)

      // Check step order: onWelcomeAccepted -> startAddressWatch -> emitConnectedMetric -> announcePeer -> armGoneGrace/memberGone -> refreshMounts -> probeStunOnce -> armPathReport
      const idxWelcomeAccepted = calls.findIndex(([n]) => n === 'onWelcomeAccepted')
      const idxAddressWatch = calls.findIndex(([n]) => n === 'startAddressWatch')
      const idxConnected = calls.findIndex(([n]) => n === 'emitConnectedMetric')
      const idxAnnounce = calls.findIndex(([n, id]) => n === 'announcePeer' && id === 'peer0003')
      const idxGrace = calls.findIndex(([n, id]) => n === 'armGoneGrace' && id === 'direct01')
      const idxGone = calls.findIndex(([n, id]) => n === 'memberGone' && id === 'relay002')
      const idxMounts = calls.findIndex(([n]) => n === 'refreshMounts')
      const idxProbe = calls.findIndex(([n]) => n === 'probeStunOnce')
      const idxPathReport = calls.findIndex(([n]) => n === 'armPathReport')
      assert.equal(calls[idxConnected][1], 'authorized')
      assert.ok(idxWelcomeAccepted >= 0 && idxWelcomeAccepted < idxAddressWatch)
      assert.ok(idxAddressWatch < idxConnected && idxConnected < idxAnnounce)
      assert.ok(idxAnnounce < idxGrace && idxAnnounce < idxGone)
      assert.ok(idxGrace < idxMounts && idxGone < idxMounts)
      assert.ok(idxMounts < idxProbe && idxProbe < idxPathReport)
    } finally {
      tmp.cleanup()
    }
  })

  test('handleControl ignores prototype-chain property names and unknown types safely', () => {
    const tmp = makeTempStateFile()
    try {
      const { dispatcher, state, calls } = makeHarness(tmp.stateFile)
      const trickyTypes = ['toString', 'constructor', '__proto__', 'hasOwnProperty', 'valueOf', 'unknown-control']

      // Unauthorized: safely ignored, never throws, never invokes edgeRelay
      state.gatewayState = 'connecting'
      for (const type of trickyTypes) {
        assert.doesNotThrow(() => dispatcher.handleControl({ type }))
      }
      assert.equal(calls.length, 0)

      // Authorized with edgeRelay enabled: falls through to handleEdgeRelay without invoking Object.prototype methods
      state.gatewayState = 'authorized'
      state.edgeRelayEnabled = true
      for (const type of trickyTypes) {
        assert.doesNotThrow(() => dispatcher.handleControl({ type }))
      }
      assert.deepEqual(
        calls.filter(([n]) => n === 'handleEdgeRelay').map(([, type]) => type),
        trickyTypes,
      )
    } finally {
      tmp.cleanup()
    }
  })

  test('denied handles version-incompatible, transient clock-skew, and permanent revocation with telemetry isolation', () => {
    const tmp = makeTempStateFile()
    try {
      writePeerNetwork(tmp.stateFile, {
        networkId: '0123456789abcdef',
        gatewayWsUrl: 'wss://gw.example.com/peer/v1/ws',
        gatewayHttpOrigin: 'https://gw.example.com',
        joinedAt: 1_700_000_000_000,
        everAdmitted: true,
      })
      const { dispatcher, state, calls } = makeHarness(tmp.stateFile, {
        onTelemetryError: (ev) => {
          calls.push(['onTelemetryError', ev])
          throw new Error('telemetry boom')
        },
      })

      // 1. version-incompatible
      dispatcher.handleControl({ type: 'denied', reason: 'version-incompatible:upgrade', gatewayVersion: '0.3.0' })
      assert.equal(state.gatewayState, 'incompatible')
      assert.equal(state.wsReconnectable, false)
      assert.ok(calls.some(([n]) => n === 'scheduleIncompatibleRetry'))

      // 2. transient timestamp out of range -> emits ws_clock_skew once
      dispatcher.handleControl({ type: 'denied', reason: 'timestamp out of range' })
      dispatcher.handleControl({ type: 'denied', reason: 'timestamp out of range' })
      assert.equal(state.gatewayState, 'offline')
      assert.equal(state.wsReconnectable, true)
      const skewErrors = calls.filter(([n, ev]) => n === 'onTelemetryError' && ev.errorCode === 'ws_clock_skew')
      assert.equal(skewErrors.length, 1)

      // 3. permanent revocation -> writes revoked notice, clears network, resets active session
      state.gatewayState = 'authorized'
      dispatcher.handleControl({ type: 'denied', reason: 'member removed' })
      assert.equal(state.gatewayState, 'revoked')
      assert.equal(state.networkId, null)
      assert.equal(readPeerNetwork(tmp.stateFile), undefined)
      const notice = readPeerRevokedNotice(tmp.stateFile)
      assert.ok(notice !== undefined)
      assert.equal(notice.reason, 'member removed')
      assert.ok(calls.some(([n]) => n === 'resetActiveSession'))
    } finally {
      tmp.cleanup()
    }
  })

  test('dispatches punch-coordinate, network-updated, paused, relay-quota-status, and peer lifecycle events', () => {
    const tmp = makeTempStateFile()
    try {
      writePeerNetwork(tmp.stateFile, {
        networkId: '0123456789abcdef',
        gatewayWsUrl: 'wss://gw.example.com/peer/v1/ws',
        gatewayHttpOrigin: 'https://gw.example.com',
        joinedAt: 1_700_000_000_000,
      })
      const { dispatcher, state, members, calls } = makeHarness(tmp.stateFile)
      state.gatewayState = 'authorized'
      members.set('peer0001', { nodeId: 'peer0001', name: 'Old', directActive: false, path: 'relay' })

      // peer-renamed
      dispatcher.handleControl({ type: 'peer-renamed', nodeId: 'PEER0001', name: '  NewName  ' })
      assert.equal(members.get('peer0001').name, 'NewName')
      assert.ok(calls.some(([n, id, name]) => n === 'updateVirtualName' && id === 'peer0001' && name === 'NewName'))

      // relay-quota-status edge trigger
      dispatcher.handleControl({ type: 'relay-quota-status', exhausted: true })
      dispatcher.handleControl({ type: 'relay-quota-status', exhausted: true })
      const quotaErrors = calls.filter(([n, ev]) => n === 'onTelemetryError' && ev.errorCode === 'quota_exceeded')
      assert.equal(quotaErrors.length, 1)

      // punch-coordinate with startAfterMs
      dispatcher.handleControl({
        type: 'punch-coordinate',
        peerNodeId: 'PEER0001',
        publicKeyHex: '22'.repeat(32),
        reflexiveEndpoint: '198.51.100.8:6000',
        startAfterMs: 120,
      })
      assert.ok(calls.some(([n, id, delay]) => n === 'scheduleDelayedPunchCoordinate' && id === 'peer0001' && delay === 120))

      // network-updated toggles forceRelay on then off and persists maxPeers
      dispatcher.handleControl({
        type: 'network-updated',
        networkId: '0123456789abcdef',
        forceRelay: true,
        maxPeers: 16,
      })
      assert.equal(state.forceRelay, true)
      assert.equal(state.maxPeers, 16)
      assert.ok(calls.some(([n]) => n === 'switchAllPeersToRelay'))
      assert.equal(readPeerNetwork(tmp.stateFile).maxPeersFromGateway, 16)

      // paused bumps connEpoch and drops members
      const epochBefore = state.connEpoch
      dispatcher.handleControl({ type: 'paused', pauseReason: 'quota' })
      assert.equal(state.gatewayState, 'paused')
      assert.equal(state.pauseReason, 'quota')
      assert.equal(state.connEpoch, epochBefore + 1)
      assert.equal(members.size, 0)
      assert.equal(state.relayQuotaExhausted, false)
      assert.equal(state.relayQuotaState, null)
    } finally {
      tmp.cleanup()
    }
  })
})

function quotaState(overrides = {}) {
  return {
    level: 'warning',
    pct: 82,
    usedBytes: 8200,
    baseQuotaBytes: 10000,
    packRemainingBytes: 0,
    softThrottled: false,
    hardStopped: false,
    ...overrides,
  }
}

test('relay-quota-status and auth-ok consume quotaState with soft-throttle, hard-stop, legacy, recovery, and malformed defenses', () => {
  const tmp = makeTempStateFile()
  try {
    writePeerNetwork(tmp.stateFile, {
      networkId: '0123456789abcdef',
      gatewayWsUrl: 'wss://gw.example.com/peer/v1/ws',
      gatewayHttpOrigin: 'https://gw.example.com',
      joinedAt: 1_700_000_000_000,
    })
    const { dispatcher, state, calls } = makeHarness(tmp.stateFile)
    state.gatewayState = 'authorized'

    dispatcher.handleControl({
      type: 'relay-quota-status',
      exhausted: false,
      quotaState: quotaState(),
    })
    assert.equal(state.relayQuotaExhausted, false)
    assert.deepEqual(state.relayQuotaState, quotaState())
    assert.equal(calls.filter(([n]) => n === 'onTelemetryError').length, 0)

    dispatcher.handleControl({
      type: 'relay-quota-status',
      exhausted: false,
      quotaState: quotaState({
        level: 'exhausted',
        pct: 100,
        softThrottled: true,
        hardStopped: false,
        softThrottleRateKbps: 256,
      }),
    })
    assert.equal(state.relayQuotaExhausted, false, 'soft throttle keeps relay available')
    assert.equal(state.relayQuotaState.level, 'exhausted')
    assert.equal(state.relayQuotaState.softThrottled, true)
    assert.equal(state.relayQuotaState.softThrottleRateKbps, 256)
    assert.equal(
      peerOverview({
        gatewayState: 'authorized',
        relayQuotaExhausted: state.relayQuotaExhausted,
        peers: [{ state: 'eligible', path: 'relay' }],
      }).relayCount,
      1,
      'peerOverview treats soft-throttled relay as available',
    )
    assert.equal(calls.filter(([n]) => n === 'onTelemetryError').length, 0)

    dispatcher.handleControl({
      type: 'relay-quota-status',
      exhausted: true,
      quotaState: quotaState({
        level: 'exhausted',
        pct: 104,
        hardStopped: true,
        softThrottled: false,
      }),
    })
    assert.equal(state.relayQuotaExhausted, true)
    assert.equal(state.relayQuotaState.hardStopped, true)
    assert.equal(
      peerOverview({
        gatewayState: 'authorized',
        relayQuotaExhausted: state.relayQuotaExhausted,
        peers: [{ state: 'eligible', path: 'relay' }],
      }).relayCount,
      0,
      'hard stop removes relay availability',
    )
    dispatcher.handleControl({
      type: 'relay-quota-status',
      exhausted: true,
      quotaState: quotaState({ level: 'exhausted', hardStopped: true }),
    })
    assert.equal(
      calls.filter(([n, ev]) => n === 'onTelemetryError' && ev.errorCode === 'quota_exceeded').length,
      1,
      'quota telemetry fires once per exhausted edge',
    )

    dispatcher.handleControl({ type: 'relay-quota-status', exhausted: true })
    assert.equal(state.relayQuotaExhausted, true, 'legacy exhausted without quotaState still hard stops')
    assert.equal(state.relayQuotaState, null)
    dispatcher.handleControl({ type: 'relay-quota-status', exhausted: false })
    assert.equal(state.relayQuotaExhausted, false, 'legacy clear works without quotaState')
    assert.equal(state.relayQuotaState, null)

    dispatcher.handleControl({
      type: 'auth-ok',
      relayQuotaExhausted: false,
      quotaState: quotaState({ level: 'critical', pct: 96 }),
    })
    assert.equal(state.relayQuotaExhausted, false)
    assert.equal(state.relayQuotaState.level, 'critical')
    dispatcher.handleControl({ type: 'auth-ok', relayQuotaExhausted: true })
    assert.equal(state.relayQuotaExhausted, true)
    assert.equal(state.relayQuotaState, null)
    dispatcher.handleControl({
      type: 'auth-ok',
      relayQuotaExhausted: false,
      quotaState: quotaState({ level: 'ok', pct: 0, usedBytes: 0 }),
    })
    assert.equal(state.relayQuotaExhausted, false)
    assert.equal(state.relayQuotaState, null, 'level ok clears the stored quota state')

    dispatcher.handleControl({
      type: 'relay-quota-status',
      exhausted: false,
      quotaState: quotaState({ level: 'exhausted', softThrottled: true }),
    })
    assert.notEqual(state.relayQuotaState, null)
    dispatcher.handleControl({
      type: 'relay-quota-status',
      exhausted: false,
      quotaState: { level: 'warning', pct: -1, usedBytes: 1, baseQuotaBytes: 10, packRemainingBytes: 0, softThrottled: false, hardStopped: false },
    })
    assert.equal(state.relayQuotaState, null, 'malformed quotaState is rejected, not stored')
    assert.equal(state.relayQuotaExhausted, false)
  } finally {
    tmp.cleanup()
  }
})

test('parseRelayQuotaState validates fields strictly and safeQuotaActionHref enforces origin allowlists', () => {
  assert.equal(parseRelayQuotaState(null), null)
  assert.equal(parseRelayQuotaState([]), null)
  assert.equal(parseRelayQuotaState('warning'), null)
  assert.equal(parseRelayQuotaState({ ...quotaState(), pct: 82.5 }), null)
  assert.equal(parseRelayQuotaState({ ...quotaState(), usedBytes: -1 }), null)
  assert.equal(parseRelayQuotaState({ ...quotaState(), baseQuotaBytes: 0 }), null)
  assert.equal(parseRelayQuotaState({ ...quotaState(), packRemainingBytes: 1.5 }), null)
  assert.equal(parseRelayQuotaState({ ...quotaState(), level: 'bogus' }), null)
  assert.equal(parseRelayQuotaState({ ...quotaState(), softThrottled: 'yes' }), null)
  assert.equal(parseRelayQuotaState({ ...quotaState(), hardStopped: 1 }), null)
  const parsed = parseRelayQuotaState({
    ...quotaState(),
    packRemainingBytes: 256,
    packTotalBytes: 1024,
    softThrottleRateKbps: 512,
    actionUrl: 'https://gw.example.com/topup?x=1',
    actionKind: 'topup',
  })
  assert.equal(parsed.packTotalBytes, 1024)
  assert.equal(parsed.softThrottleRateKbps, 512)
  assert.equal(parsed.actionUrl, 'https://gw.example.com/topup?x=1')
  assert.equal(parsed.actionKind, 'topup')
  const packTotalEqual = parseRelayQuotaState({
    ...quotaState(),
    packRemainingBytes: 1024,
    packTotalBytes: 1024,
  })
  assert.equal(packTotalEqual.packTotalBytes, 1024)
  const packTotalOmitted = parseRelayQuotaState({
    ...quotaState(),
    packRemainingBytes: 256,
  })
  assert.equal('packTotalBytes' in packTotalOmitted, false, 'older gateways omitting packTotalBytes remain backward-compatible')
  for (const invalidCase of [
    { packRemainingBytes: 0, packTotalBytes: 1024 },
    { packRemainingBytes: 512, packTotalBytes: 256 },
    { packRemainingBytes: 512, packTotalBytes: 0 },
    { packRemainingBytes: 512, packTotalBytes: -100 },
    { packRemainingBytes: 512, packTotalBytes: 512.5 },
    { packRemainingBytes: 512, packTotalBytes: '1024' },
    { packRemainingBytes: 512, packTotalBytes: Number.NaN },
    { packRemainingBytes: 512, packTotalBytes: Number.MAX_SAFE_INTEGER + 1 },
  ]) {
    const cleaned = parseRelayQuotaState({ ...quotaState(), ...invalidCase })
    assert.ok(cleaned !== null, 'invalid optional packTotalBytes must not reject an otherwise valid quotaState')
    assert.equal('packTotalBytes' in cleaned, false, `invalid packTotalBytes ${JSON.stringify(invalidCase)} is omitted`)
  }
  const junkOptional = parseRelayQuotaState({
    ...quotaState(),
    softThrottleRateKbps: -5,
    actionUrl: 'javascript:alert(1)',
    actionKind: 'evil',
  })
  assert.equal('softThrottleRateKbps' in junkOptional, false)
  assert.equal('actionUrl' in junkOptional, false)
  assert.equal('actionKind' in junkOptional, false)

  const allowed = ['https://gw.example.com/console', 'https://console.example.com']
  assert.equal(safeQuotaActionHref('https://gw.example.com/topup', allowed), 'https://gw.example.com/topup')
  assert.equal(safeQuotaActionHref('https://console.example.com/plans', allowed), 'https://console.example.com/plans')
  assert.equal(safeQuotaActionHref('https://evil.example/topup', allowed), null)
  assert.equal(safeQuotaActionHref('https://gw.example.com.evil.example/topup', allowed), null)
  assert.equal(safeQuotaActionHref('http://gw.example.com/topup', allowed), null)
  assert.equal(safeQuotaActionHref('javascript:alert(1)', allowed), null)
  assert.equal(safeQuotaActionHref('data:text/html,hi', allowed), null)
  assert.equal(safeQuotaActionHref('/relative/path', allowed), null)
  assert.equal(safeQuotaActionHref('', allowed), null)
  assert.equal(safeQuotaActionHref('https://user:pass@gw.example.com/topup', allowed), null)
  assert.equal(safeQuotaActionHref('https://gw.example.com/topup', []), null)
  assert.equal(safeQuotaActionHref('https://gw.example.com/topup', ['javascript:alert(1)']), null)
  const restricted = parseRelayQuotaState(
    { ...quotaState(), actionUrl: 'https://evil.example/topup' },
    allowed,
  )
  assert.equal('actionUrl' in restricted, false)

  const exhaustedSoftFalse = parseRelayQuotaState({ ...quotaState(), level: 'exhausted', softThrottled: false, hardStopped: false })
  assert.equal(exhaustedSoftFalse.level, 'exhausted')
  assert.equal(exhaustedSoftFalse.softThrottled, false)
  assert.equal(exhaustedSoftFalse.hardStopped, true, 'exhausted level without soft throttle normalizes to hard stop')
  const exhaustedSoftTrueHardTrue = parseRelayQuotaState({ ...quotaState(), level: 'exhausted', softThrottled: true, hardStopped: true })
  assert.equal(exhaustedSoftTrueHardTrue.softThrottled, false)
  assert.equal(exhaustedSoftTrueHardTrue.hardStopped, true)
  const softOk = parseRelayQuotaState({ ...quotaState(), level: 'exhausted', softThrottled: true, hardStopped: false })
  assert.equal(softOk.softThrottled, true)
  assert.equal(softOk.hardStopped, false)
  const warningHard = parseRelayQuotaState({ ...quotaState(), level: 'warning', hardStopped: true })
  assert.equal(warningHard.level, 'exhausted')
  assert.equal(warningHard.hardStopped, true)
  assert.equal(warningHard.softThrottled, false)
})

test('auth-ok never authorizes or resets members/forceRelay, welcome carries initial quota, and contradictory quota inputs normalize', () => {
  const tmp = makeTempStateFile()
  try {
    writePeerNetwork(tmp.stateFile, {
      networkId: '0123456789abcdef',
      gatewayWsUrl: 'wss://gw.example.com/peer/v1/ws',
      gatewayHttpOrigin: 'https://gw.example.com',
      joinedAt: 1_700_000_000_000,
    })
    const { dispatcher, state, members, calls } = makeHarness(tmp.stateFile)
    state.gatewayState = 'connecting'
    state.forceRelay = true
    members.set('peer0001', { nodeId: 'peer0001', name: 'KeepMe', directActive: true, path: 'p2p' })
    const callsBefore = calls.length

    dispatcher.handleControl({
      type: 'auth-ok',
      status: 'authorized',
      forceRelay: false,
      peers: [],
      relayQuotaExhausted: true,
      quotaState: quotaState({ level: 'exhausted', softThrottled: true, hardStopped: false }),
    })
    assert.equal(state.gatewayState, 'connecting', 'auth-ok must never complete authorization')
    assert.equal(state.forceRelay, true, 'auth-ok must not reset forceRelay')
    assert.equal(members.get('peer0001')?.name, 'KeepMe', 'auth-ok must not reconcile members')
    const welcomeSideEffects = calls.slice(callsBefore).filter(([name]) => name !== 'onTelemetryError')
    assert.deepEqual(welcomeSideEffects, [], 'auth-ok triggers no welcome-side effects')
    assert.equal(state.relayQuotaExhausted, false, 'unauthorized auth-ok cannot write quota warnings')
    assert.equal(state.relayQuotaState, null)

    state.gatewayState = 'authorized'
    dispatcher.handleControl({
      type: 'auth-ok',
      status: 'authorized',
      forceRelay: false,
      peers: [],
      relayQuotaExhausted: true,
      quotaState: quotaState({ level: 'exhausted', softThrottled: true, hardStopped: false }),
    })
    assert.equal(state.gatewayState, 'authorized', 'auth-ok still must not set authorization state')
    assert.equal(state.forceRelay, true, 'auth-ok must not reset forceRelay even when authorized')
    assert.equal(members.get('peer0001')?.name, 'KeepMe', 'auth-ok must not reconcile members even when authorized')
    assert.equal(state.relayQuotaExhausted, true, 'relayQuotaExhausted legacy field forces hard stop')
    assert.equal(state.relayQuotaState.level, 'exhausted')
    assert.equal(state.relayQuotaState.softThrottled, false)
    assert.equal(state.relayQuotaState.hardStopped, true)

    dispatcher.handleControl({ type: 'auth-ok', exhausted: true, quotaState: quotaState({ level: 'warning' }) })
    assert.equal(state.gatewayState, 'authorized')
    assert.equal(state.relayQuotaExhausted, true, 'auth-ok accepts the exhausted legacy field too')
    assert.equal(state.relayQuotaState.hardStopped, true)

    dispatcher.handleControl({
      type: 'auth-ok',
      exhausted: false,
      quotaState: quotaState({ level: 'exhausted', softThrottled: true, hardStopped: false }),
    })
    assert.equal(state.relayQuotaExhausted, false)
    assert.equal(state.relayQuotaState.softThrottled, true)
    assert.equal(state.relayQuotaState.hardStopped, false)

    state.gatewayState = 'connecting'
    dispatcher.handleControl({
      type: 'welcome',
      status: 'authorized',
      maxPeers: 8,
      forceRelay: false,
      exhausted: true,
      quotaState: quotaState({ level: 'warning', actionUrl: 'https://evil.example/topup' }),
      gatewayOrigin: 'https://gw.example.com',
      gatewayConsoleUrl: 'https://console.example.com',
      peers: [],
    })
    assert.equal(state.gatewayState, 'authorized')
    assert.equal(state.relayQuotaExhausted, true, 'welcome exhausted legacy field forces hard stop')
    assert.equal(state.relayQuotaState.level, 'exhausted')
    assert.equal('actionUrl' in state.relayQuotaState, false)
    dispatcher.handleControl({
      type: 'welcome',
      status: 'authorized',
      maxPeers: 8,
      relayQuotaExhausted: false,
      quotaState: quotaState({
        level: 'exhausted',
        softThrottled: true,
        hardStopped: false,
        actionUrl: 'https://console.example.com/plans',
      }),
      gatewayOrigin: 'https://gw.example.com',
      gatewayConsoleUrl: 'https://console.example.com',
      peers: [],
    })
    assert.equal(state.relayQuotaExhausted, false)
    assert.equal(state.relayQuotaState.softThrottled, true)
    assert.equal(state.relayQuotaState.actionUrl, 'https://console.example.com/plans')

    dispatcher.handleControl({
      type: 'relay-quota-status',
      exhausted: false,
      quotaState: quotaState({ level: 'exhausted', softThrottled: false, hardStopped: false }),
    })
    assert.equal(state.relayQuotaExhausted, true, 'exhausted level with softThrottled false is a hard stop')
    assert.equal(state.relayQuotaState.hardStopped, true)

    dispatcher.handleControl({
      type: 'relay-quota-status',
      exhausted: true,
      quotaState: quotaState({ level: 'warning', softThrottled: true, hardStopped: false }),
    })
    assert.equal(state.relayQuotaExhausted, true, 'exhausted flag wins over soft throttle')
    assert.equal(state.relayQuotaState.level, 'exhausted')
    assert.equal(state.relayQuotaState.softThrottled, false)
    assert.equal(state.relayQuotaState.hardStopped, true)

    dispatcher.handleControl({
      type: 'relay-quota-status',
      exhausted: false,
      quotaState: quotaState({ level: 'exhausted', softThrottled: true, hardStopped: true }),
    })
    assert.equal(state.relayQuotaExhausted, true, 'hardStopped flag wins over softThrottled')
    assert.equal(state.relayQuotaState.softThrottled, false)
    assert.equal(state.relayQuotaState.hardStopped, true)
  } finally {
    tmp.cleanup()
  }
})

test('empty incremental auth-ok preserves quota warnings and restricted states reject delayed quota updates', () => {
  const tmp = makeTempStateFile()
  try {
    writePeerNetwork(tmp.stateFile, {
      networkId: '0123456789abcdef',
      gatewayWsUrl: 'wss://gw.example.com/peer/v1/ws',
      gatewayHttpOrigin: 'https://gw.example.com',
      gatewayConsoleOrigin: 'https://console.example.com',
      joinedAt: 1_700_000_000_000,
    })
    const { dispatcher, state } = makeHarness(tmp.stateFile)
    state.gatewayState = 'authorized'

    dispatcher.handleControl({
      type: 'auth-ok',
      quotaState: quotaState({
        level: 'warning',
        actionUrl: 'https://console.example.com/plans',
        actionKind: 'upgrade',
      }),
      gatewayOrigin: 'https://gw.example.com',
      gatewayConsoleUrl: 'https://console.example.com',
    })
    assert.equal(state.relayQuotaState.level, 'warning')
    assert.equal(state.relayQuotaState.actionUrl, 'https://console.example.com/plans')
    const preserved = { ...state.relayQuotaState }

    dispatcher.handleControl({ type: 'auth-ok' })
    assert.deepEqual(state.relayQuotaState, preserved, 'empty auth-ok incremental update must not clear an active warning')
    assert.equal(state.relayQuotaExhausted, false)

    for (const restricted of ['paused', 'pending-approval', 'mismatch', 'revoked', 'identity-error', 'offline', 'connecting']) {
      state.gatewayState = 'authorized'
      state.relayQuotaExhausted = false
      state.relayQuotaState = { ...preserved }
      state.gatewayState = restricted
      dispatcher.handleControl({
        type: 'auth-ok',
        relayQuotaExhausted: true,
        quotaState: quotaState({ level: 'exhausted', hardStopped: true }),
      })
      dispatcher.handleControl({
        type: 'relay-quota-status',
        exhausted: true,
        quotaState: quotaState({ level: 'exhausted', hardStopped: true }),
      })
      assert.deepEqual(state.relayQuotaState, preserved, `auth-ok and relay-quota-status are ignored while ${restricted}`)
      assert.equal(state.relayQuotaExhausted, false, `exhaustion is not written while ${restricted}`)
    }

    state.gatewayState = 'paused'
    state.relayQuotaExhausted = false
    state.relayQuotaState = null
    dispatcher.handleControl({
      type: 'welcome',
      status: 'authorized',
      maxPeers: 8,
      relayQuotaExhausted: false,
      quotaState: quotaState({ level: 'critical', pct: 96 }),
      gatewayOrigin: 'https://gw.example.com',
      gatewayConsoleUrl: 'https://console.example.com',
      peers: [],
    })
    assert.equal(state.gatewayState, 'authorized', 'welcome still performs normal authorization')
    assert.equal(state.relayQuotaState.level, 'critical', 'welcome still initializes quota state')
  } finally {
    tmp.cleanup()
  }
})
