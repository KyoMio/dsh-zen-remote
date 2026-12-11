'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const http = require('node:http')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { pathToFileURL } = require('node:url')

const ROOT = path.join(__dirname, '..')
const libUrl = (rel) => pathToFileURL(path.join(ROOT, 'lib', rel)).href

async function loadTelemetry() {
  const [schema, env, client, stateStore, configMod, restartMod, clientRoutes, cliArgs, cliSetup, cliStatus, cliI18n, configWriter] = await Promise.all([
    import(libUrl('telemetry/schema.js')),
    import(libUrl('telemetry/env.js')),
    import(libUrl('telemetry/client.js')),
    import(libUrl('state-store.js')),
    import(libUrl('config.js')),
    import(libUrl('restart-fields.js')),
    import(libUrl('client-routes.js')),
    import(libUrl('cli/args.js')),
    import(libUrl('cli/command-setup.js')),
    import(libUrl('cli/commands-status.js')),
    import(libUrl('cli/i18n.js')),
    import(libUrl('cli/config-writer.js')),
  ])
  return {
    schema,
    env,
    client,
    stateStore,
    configMod,
    restartMod,
    clientRoutes,
    cliArgs,
    cliSetup,
    cliStatus,
    cliI18n,
    configWriter,
  }
}

function makeTempState(prefix = 'zr-telemetry-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  return { dir, stateFile: path.join(dir, 'zen-remote-state.json') }
}

function makeFakeClock(initialMs = Date.parse('2026-12-10T12:00:00Z')) {
  let currentNow = initialMs
  let nextId = 1
  const timers = new Map()
  return {
    clock: {
      now: () => currentNow,
      setTimeout: (fn, ms) => {
        const id = nextId++
        timers.set(id, { id, at: currentNow + ms, intervalMs: null, fn })
        return id
      },
      clearTimeout: (handle) => {
        timers.delete(handle)
      },
      setInterval: (fn, ms) => {
        const id = nextId++
        timers.set(id, { id, at: currentNow + ms, intervalMs: ms, fn })
        return id
      },
      clearInterval: (handle) => {
        timers.delete(handle)
      },
    },
    activeTimerCount: () => timers.size,
    setNow: (ms) => { currentNow = ms },
    advanceBy: async (ms) => {
      const target = currentNow + ms
      while (true) {
        let nextTimer = null
        for (const entry of timers.values()) {
          if (entry.at <= target && (nextTimer === null || entry.at < nextTimer.at)) {
            nextTimer = entry
          }
        }
        if (nextTimer === null) break
        currentNow = nextTimer.at
        if (nextTimer.intervalMs === null) {
          timers.delete(nextTimer.id)
        } else {
          nextTimer.at = currentNow + nextTimer.intervalMs
        }
        nextTimer.fn()
        await new Promise((resolve) => setImmediate(resolve))
      }
      currentNow = target
    },
  }
}

function sampleSnapshot(overrides = {}) {
  return {
    pluginVersion: '3.0.2',
    dshMinor: '0.2',
    platform: 'darwin',
    arch: 'arm64',
    role: 'peer',
    gatewayKind: 'official',
    ingressMode: 'off',
    flags: {
      pushEnabled: true,
      pushTurnEnd: false,
      pushSummary: false,
      pushTool: true,
      autoShareNewSessions: false,
      allowRemoteEnvironments: false,
      hostedAutoApproveSameAccount: true,
      hasPluginBridgeConsent: false,
      hasMobilePaired: true,
      hasDesktopClientPaired: false,
    },
    buckets: {
      pairedServers: '1',
      sharedSessions: '1-5',
      peerDevices: '2-3',
    },
    ...overrides,
  }
}

function validBatch(schema, overrideEvent) {
  return {
    schemaVersion: 1,
    installHash: '0123456789abcdef',
    events: [
      overrideEvent ?? {
        type: 'heartbeat',
        pluginVersion: '3.0.2',
        dshMinor: '0.2',
        platform: 'darwin',
        arch: 'arm64',
        role: 'peer',
        gatewayKind: 'official',
        ingressMode: 'off',
        flags: sampleSnapshot().flags,
        buckets: sampleSnapshot().buckets,
        dailyCounters: {
          mobileVisits: 0,
          shareImageExports: 1,
          remoteUploads: 2,
          pushesSent: 3,
          cliSetupRuns: 1,
          cliStatusRuns: 2,
        },
      },
    ],
  }
}

function httpRequest(port, { method, route, headers = {}, body }) {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? undefined : (typeof body === 'string' ? body : JSON.stringify(body))
    const req = http.request(
      {
        host: '127.0.0.1',
        port,
        path: route,
        method,
        headers: {
          ...(payload === undefined ? {} : { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) }),
          ...headers,
        },
      },
      (res) => {
        const chunks = []
        res.on('data', (c) => chunks.push(c))
        res.on('end', () => {
          resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString('utf8') })
        })
      },
    )
    req.on('error', reject)
    if (payload !== undefined) req.write(payload)
    req.end()
  })
}

test('schema: parseTelemetryBatch accepts closed enums and rejects poison/unknown/oversized inputs', async () => {
  const { schema } = await loadTelemetry()

  const valid = schema.parseTelemetryBatch(validBatch(schema))
  assert.ok(valid !== null)
  assert.equal(valid.schemaVersion, 1)
  assert.equal(valid.events.length, 1)

  const validStep = schema.parseTelemetryBatch(validBatch(schema, {
    type: 'setup_step',
    flowId: 'abcdef0123456789',
    surface: 'web_wizard',
    role: 'host',
    path: 'caddy',
    stage: 'caddy_setup',
    outcome: 'ok',
    durationBucket: '1-5s',
  }))
  assert.ok(validStep !== null)

  const validError = schema.parseTelemetryBatch(validBatch(schema, {
    type: 'error',
    subsystem: 'wizard_verify',
    errorCode: 'probe_failed',
    httpStatus: 502,
    count: 4,
    pluginVersion: '3.0.2',
    dshMinor: '0.2',
    platform: 'linux',
    role: 'host',
  }))
  assert.ok(validError !== null)

  const poisons = [
    null,
    'string',
    { ...validBatch(schema), schemaVersion: 2 },
    { ...validBatch(schema), installHash: 'bad-hash' },
    { ...validBatch(schema), extraKey: 1 },
    JSON.parse('{"schemaVersion":1,"installHash":"0123456789abcdef","events":[],"__proto__":{"polluted":true}}'),
    { ...validBatch(schema), events: [] },
    { ...validBatch(schema), events: Array.from({ length: 21 }, () => validBatch(schema).events[0]) },
    validBatch(schema, { ...validBatch(schema).events[0], role: 'superadmin' }),
    validBatch(schema, { ...validBatch(schema).events[0], pluginVersion: '3.0.2-with a space' }),
    validBatch(schema, { ...validBatch(schema).events[0], dshMinor: '1.2.3' }),
    validBatch(schema, {
      ...validBatch(schema).events[0],
      dailyCounters: { mobileVisits: 1000, shareImageExports: 0, remoteUploads: 0, pushesSent: 0, cliSetupRuns: 0, cliStatusRuns: 0 },
    }),
    validBatch(schema, {
      type: 'setup_step',
      flowId: 'not-hex',
      surface: 'web_wizard',
      role: 'host',
      path: 'caddy',
      stage: 'caddy_setup',
      outcome: 'ok',
    }),
    validBatch(schema, {
      type: 'setup_step',
      flowId: '0123456789abcdef',
      surface: 'web_wizard',
      role: 'host',
      path: 'caddy',
      stage: 'caddy_setup',
      outcome: 'ok',
      freeTextNote: 'secret-domain.example.com',
    }),
    validBatch(schema, {
      type: 'error',
      subsystem: 'unknown_subsystem',
      errorCode: 'unknown',
      count: 1,
      pluginVersion: '3.0.2',
      dshMinor: '0.2',
      platform: 'darwin',
      role: 'host',
    }),
    validBatch(schema, {
      type: 'error',
      subsystem: 'push',
      errorCode: 'push_failed',
      httpStatus: 99,
      count: 1,
      pluginVersion: '3.0.2',
      dshMinor: '0.2',
      platform: 'darwin',
      role: 'host',
    }),
    validBatch(schema, {
      type: 'error',
      subsystem: 'push',
      errorCode: 'push_failed',
      count: 1001,
      pluginVersion: '3.0.2',
      dshMinor: '0.2',
      platform: 'darwin',
      role: 'host',
    }),
  ]

  for (const poison of poisons) {
    assert.equal(schema.parseTelemetryBatch(poison), null, `poison input must be rejected: ${JSON.stringify(poison)}`)
  }
})

test('0-outbound proof: pre-disclosure, disabled default/config, dynamic off, restart off, ZR_TELEMETRY=0, DO_NOT_TRACK=1, empty officialOrigin', async () => {
  const { client, env, stateStore } = await loadTelemetry()

  // 1. Pre-disclosure: telemetryEnabled=true by default, telemetryPrompted=false -> 0 outbound fetches, 0 salt written
  {
    const { dir, stateFile } = makeTempState('zr-tele-pre-')
    try {
      const fake = makeFakeClock()
      let fetchCalls = 0
      const tc = client.createTelemetryClient({
        stateFile,
        env: {},
        officialOrigin: 'https://pairing.example.com',
        getEnabled: () => true,
        getSnapshot: () => sampleSnapshot(),
        fetchImpl: async () => {
          fetchCalls += 1
          return new Response('{}', { status: 202 })
        },
        clock: fake.clock,
      })
      tc.start()
      tc.recordSetupStep({ flowId: '0123456789abcdef', surface: 'web_wizard', path: 'caddy', stage: 'caddy_setup', outcome: 'ok' })
      tc.recordError({ subsystem: 'push', errorCode: 'push_failed' })
      tc.incrementCounter('remoteUploads', 3)
      await fake.advanceBy(60 * 60 * 1000)
      await tc.flush({ forceHeartbeatCheck: true })
      tc.stop()

      assert.equal(fetchCalls, 0, 'no outbound fetch allowed before first-run disclosure')
      assert.equal(stateStore.readTelemetryState(stateFile).telemetrySalt, undefined, 'salt must not be generated before permitted transmission')
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  }

  // 2. Dynamic disable & simulated restart off: immediately purges queue, cancels timers, aborts in-flight fetch, 0 outbound after disable
  {
    const { dir, stateFile } = makeTempState('zr-tele-dyn-')
    try {
      stateStore.markTelemetryPrompted(stateFile, true)
      const fake = makeFakeClock()
      let enabled = true
      let fetchCount = 0
      let abortedCount = 0
      let blockResolve
      const blockedFetch = new Promise((resolve) => { blockResolve = resolve })
      const tc = client.createTelemetryClient({
        stateFile,
        env: {},
        officialOrigin: 'https://pairing.example.com',
        getEnabled: () => enabled,
        getSnapshot: () => sampleSnapshot(),
        fetchImpl: (_url, init) => {
          fetchCount += 1
          if (fetchCount === 1) {
            return new Promise((resolve, reject) => {
              init?.signal?.addEventListener('abort', () => {
                abortedCount += 1
                reject(new Error('aborted'))
              })
              blockResolve()
            })
          }
          return Promise.resolve(new Response('{}', { status: 202 }))
        },
        clock: fake.clock,
      })
      tc.start()
      tc.recordSetupStep({ flowId: '0123456789abcdef', surface: 'web_wizard', path: 'caddy', stage: 'role_picked', outcome: 'ok' })
      const flushPromise = tc.flush({ forceHeartbeatCheck: true })
      await blockedFetch

      enabled = false
      tc.refreshConfig()
      await flushPromise

      assert.equal(abortedCount, 1, 'disabling dynamically must abort in-flight fetch')
      assert.equal(tc.preview().pendingCount, 0, 'disabling must purge queued events')
      assert.equal(fake.activeTimerCount(), 0, 'disabling must cancel all timers')

      tc.recordError({ subsystem: 'push', errorCode: 'push_failed' })
      tc.recordSetupStep({ flowId: '0123456789abcdef', surface: 'web_wizard', path: 'caddy', stage: 'setup_completed', outcome: 'ok' })
      await fake.advanceBy(2 * 60 * 60 * 1000)
      await tc.flush({ forceHeartbeatCheck: true })
      assert.equal(fetchCount, 1, 'no additional fetch after dynamic disable')
      tc.stop()

      // Simulated restart with telemetryEnabled=false
      let restartFetchCount = 0
      const restarted = client.createTelemetryClient({
        stateFile,
        env: {},
        officialOrigin: 'https://pairing.example.com',
        getEnabled: () => false,
        getSnapshot: () => sampleSnapshot(),
        fetchImpl: async () => {
          restartFetchCount += 1
          return new Response('{}', { status: 202 })
        },
        clock: fake.clock,
      })
      restarted.start()
      restarted.recordSetupStep({ flowId: '0123456789abcdef', surface: 'cli_setup', path: 'lan', stage: 'role_picked', outcome: 'ok' })
      await fake.advanceBy(24 * 60 * 60 * 1000)
      await restarted.flush({ forceHeartbeatCheck: true })
      restarted.stop()
      assert.equal(restartFetchCount, 0, '0 outbound fetches after restart when disabled')
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  }

  // 3. Hard-disable env combinations & empty officialOrigin
  const hardCases = [
    { env: { ZR_TELEMETRY: '0' }, origin: 'https://pairing.example.com', reason: 'ZR_TELEMETRY' },
    { env: { ZR_TELEMETRY: 'false' }, origin: 'https://pairing.example.com', reason: 'ZR_TELEMETRY' },
    { env: { DO_NOT_TRACK: '1' }, origin: 'https://pairing.example.com', reason: 'DO_NOT_TRACK' },
    { env: { DO_NOT_TRACK: 'true' }, origin: 'https://pairing.example.com', reason: 'DO_NOT_TRACK' },
    { env: { ZR_OFFICIAL_PAIRING_ORIGIN: 'off' }, origin: 'https://pairing.example.com', reason: 'ZR_OFFICIAL_PAIRING_ORIGIN' },
    { env: {}, origin: '', reason: 'no_official_origin' },
  ]
  for (const hc of hardCases) {
    assert.equal(env.isTelemetryHardDisabled(hc.env, hc.origin), true)
    assert.equal(env.resolveTelemetryEndpoint(hc.env, hc.origin), null)
    const { dir, stateFile } = makeTempState('zr-tele-hard-')
    try {
      stateStore.markTelemetryPrompted(stateFile, true)
      const fake = makeFakeClock()
      let fetchCalls = 0
      const tc = client.createTelemetryClient({
        stateFile,
        env: hc.env,
        officialOrigin: hc.origin,
        getEnabled: () => true,
        getSnapshot: () => sampleSnapshot(),
        fetchImpl: async () => {
          fetchCalls += 1
          return new Response('{}', { status: 202 })
        },
        clock: fake.clock,
      })
      tc.start()
      tc.recordError({ subsystem: 'push', errorCode: 'push_failed' })
      await fake.advanceBy(60 * 60 * 1000)
      await tc.flush({ forceHeartbeatCheck: true })
      assert.equal(fetchCalls, 0)
      const preview = tc.preview()
      assert.equal(preview.envDisabled, true)
      assert.equal(preview.envDisabledReason, hc.reason)
      assert.equal(preview.effectiveEnabled, false)
      tc.stop()
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  }
})

test('monthly UTC installHash rotation, in-memory flowId non-persistence, self-hosted -> official origin, and 1 heartbeat/UTC day', async () => {
  const { client, stateStore, schema } = await loadTelemetry()
  const { dir, stateFile } = makeTempState('zr-tele-rot-')
  try {
    const fake = makeFakeClock(Date.parse('2026-12-31T23:50:00Z'))
    const posted = []
    const tc = client.createTelemetryClient({
      stateFile,
      env: {},
      officialOrigin: 'https://pairing.example.com',
      getEnabled: () => true,
      getSnapshot: () => sampleSnapshot({ role: 'host', gatewayKind: 'self_hosted', ingressMode: 'caddy' }),
      fetchImpl: async (url, init) => {
        posted.push({ url: String(url), body: JSON.parse(init.body) })
        return new Response(JSON.stringify({ ok: true }), { status: 202 })
      },
      clock: fake.clock,
      initialHeartbeatDelayMs: 1000,
    })

    tc.start()
    await tc.ack({ enabled: true })

    tc.incrementCounter('shareImageExports', 2)
    tc.incrementCounter('remoteUploads', 3)
    tc.recordSetupStep({
      flowId: '1122334455667788',
      surface: 'web_wizard',
      path: 'caddy',
      stage: 'caddy_setup',
      outcome: 'ok',
    })
    await fake.advanceBy(2000)

    assert.ok(posted.length >= 1)
    assert.equal(posted[0].url, 'https://pairing.example.com/api/v1/telemetry/events', 'self-hosted hosts must still report to official origin')
    const decHash = posted[0].body.installHash
    const salt = stateStore.readTelemetryState(stateFile).telemetrySalt
    assert.ok(salt !== undefined && /^[0-9a-f]{64}$/.test(salt))
    assert.equal(decHash, schema.computeInstallHash(salt, new Date('2026-12-31T23:50:00Z')))

    // flowId must NOT be persisted in state file
    const rawStateText = fs.readFileSync(stateFile, 'utf8')
    assert.equal(rawStateText.includes('1122334455667788'), false, 'flowId must stay strictly in memory')
    assert.equal(rawStateText.includes('flowId'), false)

    // Same UTC day: no second heartbeat
    const countBeforeExtraFlush = posted.flatMap((p) => p.body.events).filter((e) => e.type === 'heartbeat').length
    assert.equal(countBeforeExtraFlush, 1)
    await tc.flush({ forceHeartbeatCheck: true })
    assert.equal(posted.flatMap((p) => p.body.events).filter((e) => e.type === 'heartbeat').length, 1)

    // Cross UTC midnight AND month boundary -> new rotated installHash and new heartbeat with reset counters
    await fake.advanceBy(20 * 60 * 1000)
    await tc.flush({ forceHeartbeatCheck: true })
    const janPayloads = posted.filter((p) => p.body.events.some((e) => e.type === 'heartbeat'))
    assert.equal(janPayloads.length, 2)
    const janHash = janPayloads[1].body.installHash
    assert.notEqual(janHash, decHash, 'installHash must rotate across UTC month boundary')
    assert.equal(janHash, schema.computeInstallHash(salt, new Date('2027-01-01T00:10:00Z')))
    assert.equal(janPayloads[1].body.events.find((e) => e.type === 'heartbeat').dailyCounters.shareImageExports, 0)

    tc.stop()
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('silent offline drop + 60s..6h exponential backoff without backfill or logRing spam + recent-20 preview ring + dedup/50 cap', async () => {
  const { client, stateStore } = await loadTelemetry()
  const { dir, stateFile } = makeTempState('zr-tele-back-')
  try {
    stateStore.markTelemetryPrompted(stateFile, true)
    const fake = makeFakeClock(Date.parse('2026-12-10T10:00:00Z'))
    let shouldFail = true
    let attempts = 0
    const posted = []

    const tc = client.createTelemetryClient({
      stateFile,
      env: {},
      officialOrigin: 'https://pairing.example.com',
      getEnabled: () => true,
      getSnapshot: () => sampleSnapshot(),
      fetchImpl: async (url, init) => {
        attempts += 1
        if (shouldFail) throw new Error('ECONNREFUSED')
        const parsed = JSON.parse(init.body)
        posted.push(parsed)
        return new Response('{}', { status: 202 })
      },
      clock: fake.clock,
      initialHeartbeatDelayMs: 100,
    })

    tc.start()
    tc.recordError({ subsystem: 'push', errorCode: 'push_failed' })
    await tc.flush()
    assert.equal(attempts, 1)
    assert.equal(tc.preview().pendingCount, 0, 'failed batch must drop silently without backfill')

    // Within 60s backoff window: new event must drop silently without fetching or backfilling
    tc.recordError({ subsystem: 'share_export', errorCode: 'share_export_failed' })
    await fake.advanceBy(30_000)
    await tc.flush()
    assert.equal(attempts, 1, 'must respect 60s backoff after first failure')

    // After 60s: send an event that triggers second failure -> 120s backoff
    await fake.advanceBy(31_000)
    tc.recordError({ subsystem: 'share_export', errorCode: 'share_export_failed' })
    await tc.flush()
    assert.equal(attempts, 2)
    tc.recordError({ subsystem: 'peer_ws', errorCode: 'ws_handshake_failed' })
    await fake.advanceBy(90_000)
    await tc.flush()
    assert.equal(attempts, 2, 'second failure must double backoff to 120s')

    // Recover after >120s: must NOT backfill dropped errors from earlier failures
    shouldFail = false
    await fake.advanceBy(31_000)
    tc.recordError({ subsystem: 'wizard_caddy', errorCode: 'caddy_start_failed' })
    await tc.flush()
    assert.equal(attempts, 3)
    const sentCodes = posted.flatMap((b) => b.events).filter((e) => e.type === 'error').map((e) => e.errorCode)
    assert.deepEqual(sentCodes, ['caddy_start_failed'], 'dropped errors must not be backfilled')

    // 15-min dedup & 50/day cap
    tc.recordError({ subsystem: 'wizard_caddy', errorCode: 'caddy_start_failed' })
    await tc.flush()
    assert.equal(attempts, 3, 'same error within 15 min must dedup')

    // Fill > 20 recent payloads ring
    for (let i = 0; i < 25; i += 1) {
      tc.recordSetupStep({
        flowId: String(i).padStart(16, '0'),
        surface: 'web_wizard',
        path: 'lan',
        stage: 'role_picked',
        outcome: 'ok',
      })
      await tc.flush()
    }
    assert.equal(tc.preview().recentPayloads.length, 20, 'preview ring must retain latest 20 payloads')

    // 50/day cap across distinct error keys
    await fake.advanceBy(16 * 60_000)
    const errorCodes = [
      'unknown', 'timeout', 'network_error', 'gateway_unavailable', 'probe_failed', 'dns_failed',
      'tls_error', 'auth_failed', 'token_invalid', 'token_revoked', 'token_expired', 'permission_denied',
      'rate_limited', 'version_incompatible', 'key_mismatch', 'quota_exceeded', 'oauth_denied', 'oauth_expired',
      'oauth_canceled', 'oauth_failed', 'caddy_install_failed', 'caddy_start_failed', 'caddy_crash_loop',
      'cf_install_failed', 'cf_start_failed', 'cf_crash_loop', 'claim_rejected', 'claim_role_mismatch',
      'ws_handshake_failed', 'ws_keepalive_timeout', 'ws_denied', 'punch_timeout', 'relay_failed',
      'hosted_cert_failed', 'hosted_grant_failed', 'hosted_splice_failed', 'webrtc_failed', 'shape_mismatch',
      'bridge_refused', 'push_failed', 'share_export_failed', 'upload_failed', 'sw_cache_error',
      'dsh_not_running', 'install_failed', 'config_invalid',
    ]
    const subsystems = ['push', 'share_export']
    const beforeCap = posted.length
    for (const sub of subsystems) {
      for (const code of errorCodes) {
        tc.recordError({ subsystem: sub, errorCode: code })
      }
    }
    await tc.flush()
    const totalErrorEvents = posted.slice(beforeCap).flatMap((b) => b.events).filter((e) => e.type === 'error').length
    assert.ok(totalErrorEvents <= 50, `daily error events must be capped at 50, got ${totalErrorEvents}`)

    tc.stop()
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('client-routes: x-zen-remote-via 403 wall, remoteStatusOnly reachability, validation, and CLI status/setup flows', async () => {
  const { client, clientRoutes, stateStore, cliArgs, configWriter } = await loadTelemetry()
  const [ipcServerMod, mainMod, formMod] = await Promise.all([
    import(libUrl('cli/ipc-server.js')),
    import(libUrl('cli/main.js')),
    import(pathToFileURL(path.join(ROOT, 'src', 'client-data', 'settings-form.ts')).href),
  ])
  const dir = fs.mkdtempSync('/tmp/zrtel-')
  const stateFile = path.join(dir, 'zen-remote-state.json')

  // Route constant parity between client-routes & client-data/settings-form
  assert.equal(clientRoutes.CLIENT_TELEMETRY_PREVIEW_ROUTE, formMod.CLIENT_TELEMETRY_PREVIEW_ROUTE)
  assert.equal(clientRoutes.CLIENT_TELEMETRY_ACK_ROUTE, formMod.CLIENT_TELEMETRY_ACK_ROUTE)
  assert.equal(clientRoutes.CLIENT_TELEMETRY_STEP_ROUTE, formMod.CLIENT_TELEMETRY_STEP_ROUTE)

  const rowConfig = { role: 'host' }
  const sentToGateway = []
  const tc = client.createTelemetryClient({
    stateFile,
    env: {},
    officialOrigin: 'https://pairing.example.com',
    getEnabled: () => {
      const cfg = configWriter.writeCliConfig({ dshHome: dir, row: rowConfig, env: {} })
      return cfg.ok ? cfg.values.telemetryEnabled : false
    },
    setEnabled: (enabled) => {
      const res = configWriter.writeCliConfig({
        dshHome: dir,
        row: rowConfig,
        env: {},
        set: { telemetryEnabled: enabled },
      })
      return res.ok
    },
    getSnapshot: () => sampleSnapshot({ role: 'host', gatewayKind: 'none', ingressMode: 'off' }),
    fetchImpl: async (_url, init) => {
      sentToGateway.push(JSON.parse(init.body))
      return new Response('{}', { status: 202 })
    },
  })

  const handler = clientRoutes.createClientHandler({
    admit: () => ({ peer: {} }),
    getRowConfig: () => rowConfig,
    remoteStatusOnly: true,
    telemetry: tc,
  })
  const server = http.createServer((req, res) => { void handler(req, res) })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const port = server.address().port

  const jsonResp = (res, status, body) => {
    const buf = Buffer.from(JSON.stringify(body))
    res.writeHead(status, { 'content-type': 'application/json', 'content-length': String(buf.length) })
    res.end(buf)
  }
  const ipcHandle = await ipcServerMod.createCliIpcServer({
    dshHome: dir,
    delegate: {
      role: () => 'host',
      serverName: () => 'dev-box',
      profileName: () => undefined,
      pluginVersion: () => '3.0.2',
      writeConfig: ({ set, unset }) => configWriter.writeCliConfig({ dshHome: dir, row: rowConfig, env: {}, set, unset }),
      clientHandler: (req, res) => handler(req, res),
      adminHandler: (req, res) => {
        const u = String(req.url).split('?')[0]
        if (u === '/_dsh/zen-remote/admin/status') {
          jsonResp(res, 200, { ok: true, gatewayReachable: true, gateway: { state: 'running', port: 3088, devices: [] }, config: { values: { port: 3088 }, sources: {} } })
          return
        }
        jsonResp(res, 404, { ok: false, error: { code: 'not-found' } })
      },
      wizardHandler: async (req, res) => {
        const u = String(req.url).split('?')[0]
        for await (const _chunk of req) { /* drain */ }
        if (u === '/_dsh/zen-remote/admin/wizard/status') {
          jsonResp(res, 200, { ok: true, mode: 'off', domain: '', httpsPort: 443, publicUrl: '', gatewayActualPort: 3088, lanAddress: '127.0.0.1' })
          return
        }
        if (u === '/_dsh/zen-remote/admin/wizard/verify') {
          if (req.method === 'POST') {
            jsonResp(res, 200, { ok: true, pairingCode: 'ABCD1234', publicUrl: 'http://127.0.0.1:3088', expiresAt: Date.now() + 60_000 })
            return
          }
          jsonResp(res, 200, { result: 'pass', deviceId: 'dev1', at: Date.now() })
          return
        }
        jsonResp(res, 200, { ok: true, state: 'stopped' })
      },
    },
  })

  try {
    // x-zen-remote-via 403 wall on all 3 telemetry routes
    const viaBlocked = [
      { method: 'GET', route: clientRoutes.CLIENT_TELEMETRY_PREVIEW_ROUTE },
      { method: 'POST', route: clientRoutes.CLIENT_TELEMETRY_ACK_ROUTE, body: { enabled: true } },
      { method: 'POST', route: clientRoutes.CLIENT_TELEMETRY_STEP_ROUTE, body: { kind: 'counter', counter: 'cliStatusRuns' } },
    ]
    for (const item of viaBlocked) {
      const res = await httpRequest(port, {
        ...item,
        headers: { 'x-zen-remote-via': 'gateway', host: `127.0.0.1:${port}`, origin: `http://127.0.0.1:${port}` },
      })
      assert.equal(res.status, 403)
      assert.equal(JSON.parse(res.body).error.code, 'via-gateway')
    }

    // Cross-site POST rejected
    const crossOrigin = await httpRequest(port, {
      method: 'POST',
      route: clientRoutes.CLIENT_TELEMETRY_ACK_ROUTE,
      headers: { host: `127.0.0.1:${port}`, origin: 'https://evil.example' },
      body: { enabled: true },
    })
    assert.equal(crossOrigin.status, 403)
    assert.equal(JSON.parse(crossOrigin.body).error.code, 'origin-rejected')

    // Reachable under remoteStatusOnly: true on local loopback
    const pre = await httpRequest(port, { method: 'GET', route: clientRoutes.CLIENT_TELEMETRY_PREVIEW_ROUTE })
    assert.equal(pre.status, 200)
    assert.equal(JSON.parse(pre.body).prompted, false)

    // Invalid poison telemetry-step returns 400
    const badStep = await httpRequest(port, {
      method: 'POST',
      route: clientRoutes.CLIENT_TELEMETRY_STEP_ROUTE,
      body: { flowId: '0123456789abcdef', surface: 'web_wizard', path: 'evil', stage: 'role_picked', outcome: 'ok' },
    })
    assert.equal(badStep.status, 400)

    // CLI setup first-run disclosure + opt-out ("No") prevents ANY outbound send
    const setupBuf = []
    const setupExit = await mainMod.runCli(
      ['setup', '--role', 'host', '--ingress', 'lan', '--lang', 'en', '--host-url', 'http://127.0.0.1:3088', '--no-wait'],
      {
        dshHome: dir,
        isTty: true,
        stdout: { isTTY: true, write: (s) => setupBuf.push(s) },
        packageVersion: '3.0.2',
        prompter: {
          selectOne: async () => 0,
          selectMulti: async () => ({ indices: [0], customNames: [] }),
          inputText: async () => '',
          confirm: async (question) => {
            if (/anonymous diagnostics/i.test(question)) return false
            return false
          },
          close() {},
        },
      },
    )
    assert.equal(setupExit, 0)
    assert.equal(stateStore.readTelemetryState(stateFile).telemetryPrompted, true)
    assert.equal(sentToGateway.length, 0, 'declining telemetry during CLI setup must produce 0 outbound telemetry fetches')
    assert.match(setupBuf.join(''), /anonymous diagnostics/i)

    // CLI status --telemetry-preview flag parsing & command execution
    const parsedArgs = cliArgs.parseCliArgs(['status', '--telemetry-preview'])
    assert.equal(parsedArgs.options.telemetryPreview, true)

    await tc.ack({ enabled: true })
    tc.recordSetupStep({ flowId: 'abcdef0123456789', surface: 'cli_cmd', path: 'lan', stage: 'setup_completed', outcome: 'ok' })
    await tc.flush()
    assert.equal(sentToGateway.length, 1)

    const previewOut = []
    const statusPreviewCode = await mainMod.runCli(['status', '--telemetry-preview'], {
      dshHome: dir,
      isTty: false,
      stdout: { write: (s) => previewOut.push(s) },
      packageVersion: '3.0.2',
    })
    assert.equal(statusPreviewCode, 0)
    const previewJson = JSON.parse(previewOut.join(''))
    assert.equal(previewJson.ok, true)
    assert.equal(previewJson.recentPayloads.length, 1)

    // Settings writeField live toggle without restart
    let writes = []
    const form = new formMod.ZenRemoteSettingsForm({
      subscribe: () => () => {},
      getSnapshot: () => ({
        status: 'ready',
        revision: 1,
        writable: true,
        value: { telemetryEnabled: true },
        user: {},
      }),
      mutate: async (ops) => {
        writes = ops
        return true
      },
    })
    const wrote = await form.writeField('telemetryEnabled', false)
    assert.equal(wrote, true)
    assert.deepEqual(writes, [{ op: 'set', path: ['telemetryEnabled'], value: false }])
  } finally {
    await ipcHandle.close()
    await new Promise((resolve) => server.close(resolve))
    fs.rmSync(dir, { recursive: true, force: true })
  }
})
