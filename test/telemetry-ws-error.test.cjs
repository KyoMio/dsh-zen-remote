'use strict'
const { test } = require('node:test')
const assert = require('node:assert/strict')
const { classifyWsHandshakeError } = require('../lib/peer/ws-error.js')
const { resolveDshVersion } = require('../lib/relay-server.js')
const { normalizeDshMinor } = require('../lib/telemetry/schema.js')
const { createTelemetryClient } = require('../lib/telemetry/client.js')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

test('ws handshake classifier maps failure paths to distinct reason codes', () => {
  assert.equal(classifyWsHandshakeError(Object.assign(new Error('timeout'), { code: 'WS_HANDSHAKE_TIMEOUT' })), 'ws_handshake_timeout')
  assert.equal(classifyWsHandshakeError(Object.assign(new Error('bad cert'), { code: 'DEPTH_ZERO_SELF_SIGNED_CERT' })), 'ws_handshake_tls_error')
  assert.equal(classifyWsHandshakeError(Object.assign(new Error('refused'), { code: 'WS_UPGRADE_REFUSED', httpStatus: 401 })), 'ws_handshake_auth_failed')
  assert.equal(classifyWsHandshakeError(Object.assign(new Error('refused'), { code: 'WS_UPGRADE_REFUSED', httpStatus: 403 })), 'ws_handshake_auth_failed')
  assert.equal(classifyWsHandshakeError(Object.assign(new Error('bad'), { code: 'WS_PROTOCOL_ERROR' })), 'ws_handshake_protocol_error')
  assert.equal(classifyWsHandshakeError(Object.assign(new Error('refused'), { code: 'WS_UPGRADE_REFUSED', httpStatus: 426 })), 'ws_handshake_protocol_error')
  assert.equal(classifyWsHandshakeError(Object.assign(new Error('refused'), { code: 'WS_UPGRADE_REFUSED', httpStatus: 429 })), 'rate_limited')
  assert.equal(classifyWsHandshakeError(Object.assign(new Error('refused'), { code: 'WS_UPGRADE_REFUSED', httpStatus: 503 })), 'gateway_unavailable')
  assert.equal(classifyWsHandshakeError(Object.assign(new Error('refused'), { code: 'ECONNREFUSED' })), 'ws_handshake_network_error')
  assert.equal(classifyWsHandshakeError(Object.assign(new Error('dns'), { code: 'ENOTFOUND' })), 'ws_handshake_network_error')
  assert.equal(classifyWsHandshakeError(new Error('mystery')), 'ws_handshake_failed')
})

test('resolveDshVersion uses profileContext.runtimeVersion when env is absent', () => {
  const previousClient = process.env.DSH_CLIENT_VERSION
  const previousApp = process.env.DSH_APP_VERSION
  delete process.env.DSH_CLIENT_VERSION
  delete process.env.DSH_APP_VERSION
  try {
    const version = resolveDshVersion({ get: name => name === 'profileContext' ? { name: 'web', runtimeVersion: '0.3.5' } : undefined })
    assert.equal(version, '0.3.5')
    assert.equal(normalizeDshMinor(version), '0.3')
  } finally {
    if (previousClient !== undefined) process.env.DSH_CLIENT_VERSION = previousClient
    if (previousApp !== undefined) process.env.DSH_APP_VERSION = previousApp
  }
})

test('resolveDshVersion accepts DSH_APP_VERSION as standalone fallback', () => {
  const previousClient = process.env.DSH_CLIENT_VERSION
  const previousApp = process.env.DSH_APP_VERSION
  delete process.env.DSH_CLIENT_VERSION
  process.env.DSH_APP_VERSION = '0.4.0-rc.1'
  try {
    assert.equal(resolveDshVersion(), '0.4.0-rc.1')
    assert.equal(normalizeDshMinor(resolveDshVersion()), '0.4')
  } finally {
    if (previousClient !== undefined) process.env.DSH_CLIENT_VERSION = previousClient
    else delete process.env.DSH_CLIENT_VERSION
    if (previousApp !== undefined) process.env.DSH_APP_VERSION = previousApp
    else delete process.env.DSH_APP_VERSION
  }
})


test('error events carry the same resolved dshMinor as heartbeats instead of unknown', async () => {
  const previousClient = process.env.DSH_CLIENT_VERSION
  const previousApp = process.env.DSH_APP_VERSION
  delete process.env.DSH_CLIENT_VERSION
  delete process.env.DSH_APP_VERSION
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zr-dshminor-'))
  try {
    const version = resolveDshVersion({ get: name => name === 'profileContext' ? { name: 'web', runtimeVersion: '0.3.5' } : undefined })
    const posted = []
    const tc = createTelemetryClient({
      stateFile: path.join(dir, 'state.json'),
      env: {},
      officialOrigin: 'https://pairing.example.com',
      getEnabled: () => true,
      getSnapshot: () => ({
        pluginVersion: '3.1.10',
        dshMinor: normalizeDshMinor(version),
        platform: 'linux',
        arch: 'x64',
        role: 'host',
        gatewayKind: 'none',
        ingressMode: 'off',
        flags: {
          pushEnabled: true, pushTurnEnd: false, pushSummary: false, pushTool: true,
          autoShareNewSessions: false, allowRemoteEnvironments: false,
          hostedAutoApproveSameAccount: false, hasPluginBridgeConsent: false,
          hasMobilePaired: false, hasDesktopClientPaired: false,
        },
        buckets: { pairedServers: '0', sharedSessions: '0', peerDevices: '0' },
      }),
      fetchImpl: async (_url, init) => {
        posted.push(JSON.parse(init.body))
        return new Response('{}', { status: 202 })
      },
      initialHeartbeatDelayMs: 0,
    })
    tc.start()
    tc.recordError({ subsystem: 'plugin_bridge', errorCode: 'shape_mismatch' })
    await tc.flush()
    tc.stop()
    const errorEvent = posted.flatMap(b => b.events).find(e => e.type === 'error')
    assert.ok(errorEvent, 'error event must be sent')
    assert.equal(errorEvent.dshMinor, '0.3')
  } finally {
    if (previousClient !== undefined) process.env.DSH_CLIENT_VERSION = previousClient
    if (previousApp !== undefined) process.env.DSH_APP_VERSION = previousApp
    fs.rmSync(dir, { recursive: true, force: true })
  }
})
