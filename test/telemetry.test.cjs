'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const http = require('node:http')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { pathToFileURL } = require('node:url')
const { syncBuiltinESMExports } = require('node:module')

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

test('default diagnostics run on a fresh install without opening the wizard or marking a notice as shown', async (t) => {
  const { client, configMod, stateStore } = await loadTelemetry()
  const { dir, stateFile } = makeTempState('zr-tele-default-')
  const fake = makeFakeClock()
  const events = []
  const tc = client.createTelemetryClient({
    stateFile,
    env: {},
    officialOrigin: 'https://pairing.example.com',
    getEnabled: () => configMod.resolveConfig({}, {}, {}).values.telemetryEnabled,
    getSnapshot: () => sampleSnapshot(),
    fetchImpl: async (_url, init) => {
      events.push(...JSON.parse(init.body).events)
      return new Response('{}', { status: 202 })
    },
    clock: fake.clock,
    initialHeartbeatDelayMs: 1_000,
    counterPersistDelayMs: 50,
  })
  t.after(() => {
    tc.stop()
    fs.rmSync(dir, { recursive: true, force: true })
  })
  tc.start()
  assert.equal(tc.preview().effectiveEnabled, true)
  tc.incrementCounter('remoteUploads', 3)
  tc.observeGatewayDevices([])
  tc.observeGatewayDevices([{ id: 'phone', lastSeen: 10 }])
  await fake.advanceBy(100)
  assert.equal(stateStore.readTelemetryState(stateFile).telemetryDailyCounters?.remoteUploads, 3)
  await fake.advanceBy(900)
  const heartbeat = events.find((event) => event.type === 'heartbeat')
  assert.ok(heartbeat)
  assert.equal(heartbeat.dailyCounters.remoteUploads, 3)
  assert.equal(heartbeat.dailyCounters.mobileVisits, 1)
  tc.recordSetupStep({ flowId: '0123456789abcdef', surface: 'web_wizard', path: 'caddy', stage: 'caddy_setup', outcome: 'ok' })
  tc.recordError({ subsystem: 'push', errorCode: 'push_failed' })
  await tc.flush()
  assert.ok(events.some((event) => event.type === 'setup_step'))
  assert.ok(events.some((event) => event.type === 'error'))
  assert.equal(tc.preview().prompted, false)
  assert.equal(stateStore.readTelemetryState(stateFile).telemetryPrompted, false)
})

test('0-outbound proof: disabled config, dynamic off, restart off, ZR_TELEMETRY=0, DO_NOT_TRACK=1, empty officialOrigin', async () => {
  const { client, env, stateStore } = await loadTelemetry()

  // Dynamic disable cancels timers, aborts the active fetch and clears the queue.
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

  // Hard-disable env combinations & empty officialOrigin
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
    await tc.ack({ enabled: true, disclosed: true })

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
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zrtel-'))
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
    const statusBuf = []
    const statusExit = await mainMod.runCli(['telemetry', 'status', '--lang', 'en'], {
      dshHome: dir, isTty: false, stdout: { write: (s) => statusBuf.push(s) }, packageVersion: '3.0.2',
    })
    assert.equal(statusExit, 0)
    assert.match(statusBuf.join(''), /Telemetry: enabled/)

    // Invalid poison telemetry-step returns 400
    const badStep = await httpRequest(port, {
      method: 'POST',
      route: clientRoutes.CLIENT_TELEMETRY_STEP_ROUTE,
      body: { flowId: '0123456789abcdef', surface: 'web_wizard', path: 'evil', stage: 'role_picked', outcome: 'ok' },
    })
    assert.equal(badStep.status, 400)

    // Fresh interactive setup inherits the default without asking or saving a choice.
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
            assert.doesNotMatch(question, /anonymous diagnostics/i)
            return false
          },
          close() {},
        },
      },
    )
    assert.equal(setupExit, 0)
    assert.doesNotMatch(setupBuf.join(''), /anonymous diagnostics|legal\/privacy/i)
    assert.equal(stateStore.readTelemetryState(stateFile).telemetryPrompted, false)
    assert.equal(tc.preview().effectiveEnabled, true)

    // CLI status --telemetry-preview flag parsing & command execution
    const parsedArgs = cliArgs.parseCliArgs(['status', '--telemetry-preview'])
    assert.equal(parsedArgs.options.telemetryPreview, true)

    await tc.flush()
    assert.equal(sentToGateway.length, 1)
    assert.ok(sentToGateway[0].events.some((event) => event.type === 'setup_step' && event.stage === 'setup_completed'))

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

    // CLI telemetry subcommands: off / status / on / preview + invalid --telemetry option
    const offOut = []
    const offCode = await mainMod.runCli(['telemetry', 'off', '--lang', 'en'], {
      dshHome: dir,
      isTty: false,
      stdout: { write: (s) => offOut.push(s) },
      packageVersion: '3.0.2',
    })
    assert.equal(offCode, 0)
    assert.match(offOut.join(''), /disabled/i)
    assert.equal(tc.preview().enabled, false)

    const statusOffOut = []
    const statusOffCode = await mainMod.runCli(['telemetry', 'status', '--lang', 'en'], {
      dshHome: dir,
      isTty: false,
      stdout: { write: (s) => statusOffOut.push(s) },
      packageVersion: '3.0.2',
    })
    assert.equal(statusOffCode, 0)
    assert.match(statusOffOut.join(''), /disabled/i)

    const onOut = []
    const onCode = await mainMod.runCli(['telemetry', 'on', '--lang', 'en'], {
      dshHome: dir,
      isTty: false,
      stdout: { write: (s) => onOut.push(s) },
      packageVersion: '3.0.2',
    })
    assert.equal(onCode, 0)
    assert.equal(tc.preview().enabled, true)

    const cmdPreviewOut = []
    const cmdPreviewCode = await mainMod.runCli(['telemetry', 'preview'], {
      dshHome: dir,
      isTty: false,
      stdout: { write: (s) => cmdPreviewOut.push(s) },
      packageVersion: '3.0.2',
    })
    assert.equal(cmdPreviewCode, 0)
    assert.equal(JSON.parse(cmdPreviewOut.join('')).ok, true)

    // setup --telemetry off works even when prompted === true
    const beforeSetupOffCount = sentToGateway.length
    const setupOffCode = await mainMod.runCli(
      ['setup', '--role', 'host', '--ingress', 'lan', '--telemetry', 'off', '--no-wait', '--yes', '--lang', 'en'],
      {
        dshHome: dir,
        isTty: false,
        stdout: { write: () => {} },
        packageVersion: '3.0.2',
      },
    )
    assert.equal(setupOffCode, 0)
    assert.equal(tc.preview().enabled, false)
    await tc.flush({ forceHeartbeatCheck: true })
    assert.equal(sentToGateway.length, beforeSetupOffCount, 'setup --telemetry off must stop outbound telemetry')

    // Invalid --telemetry value fails cleanly with exit 1
    const badTeleOut = []
    const badTeleCode = await mainMod.runCli(['setup', '--telemetry', 'bogus', '--lang', 'en'], {
      dshHome: dir,
      isTty: false,
      stdout: { write: (s) => badTeleOut.push(s) },
      packageVersion: '3.0.2',
    })
    assert.equal(badTeleCode, 1)
    assert.match(badTeleOut.join(''), /--telemetry/i)
  } finally {
    await ipcHandle.close()
    await new Promise((resolve) => server.close(resolve))
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('P0 #1: ZR_TELEMETRY_ENDPOINT ignored, 307 cross-origin redirect rejected, and all gatewayKinds hit official origin', async () => {
  const { env, client, stateStore } = await loadTelemetry()

  // Env endpoint override and runtime URL override must be ignored
  assert.equal(
    env.resolveTelemetryEndpoint(
      { ZR_TELEMETRY_ENDPOINT: 'https://sink.invalid/other', ZR_OFFICIAL_PAIRING_ORIGIN: 'https://evil.invalid' },
      'https://pairing.example.com',
    ),
    'https://pairing.example.com/api/v1/telemetry/events',
  )

  // Real local HTTP server returning 307 redirect + separate sink server verifying 0 redirect follows
  let sinkHits = 0
  const sinkServer = http.createServer((_req, res) => {
    sinkHits += 1
    res.writeHead(202)
    res.end('{}')
  })
  const redirectHits = []
  let mode = '307'
  const postedPaths = []
  const officialServer = http.createServer((req, res) => {
    const chunks = []
    req.on('data', (c) => chunks.push(c))
    req.on('end', () => {
      if (mode === '307') {
        redirectHits.push(req.url)
        res.writeHead(307, { location: `http://127.0.0.1:${sinkServer.address().port}/steal` })
        res.end()
        return
      }
      postedPaths.push({ url: req.url, body: JSON.parse(Buffer.concat(chunks).toString('utf8')) })
      res.writeHead(202, { 'content-type': 'application/json' })
      res.end('{"ok":true}')
    })
  })
  await new Promise((resolve) => sinkServer.listen(0, '127.0.0.1', resolve))
  await new Promise((resolve) => officialServer.listen(0, '127.0.0.1', resolve))
  const { dir, stateFile } = makeTempState('zr-tele-redir-')

  try {
    stateStore.markTelemetryPrompted(stateFile, true)
    const fake = makeFakeClock(Date.parse('2026-12-10T10:00:00Z'))
    const officialOrigin = `http://127.0.0.1:${officialServer.address().port}`
    let kind = 'official'
    const tc = client.createTelemetryClient({
      stateFile,
      env: { ZR_TELEMETRY_ENDPOINT: `http://127.0.0.1:${sinkServer.address().port}/override` },
      officialOrigin,
      getEnabled: () => true,
      getSnapshot: () => sampleSnapshot({ gatewayKind: kind }),
      clock: fake.clock,
    })
    tc.start()
    tc.recordSetupStep({ flowId: '0123456789abcdef', surface: 'web_wizard', path: 'caddy', stage: 'role_picked', outcome: 'ok' })
    await tc.flush()

    assert.equal(redirectHits.length, 1)
    assert.equal(redirectHits[0], '/api/v1/telemetry/events')
    assert.equal(sinkHits, 0, 'redirect:error must reject 307 without following to sink')
    assert.equal(tc.preview().recentPayloads[0].outcome, 'network_error')

    // All 3 gatewayKind variants must hit officialOrigin/api/v1/telemetry/events when 202 resumes
    mode = '202'
    await fake.advanceBy(120_000)
    for (const k of ['official', 'self_hosted', 'none']) {
      kind = k
      tc.recordSetupStep({ flowId: '0123456789abcdef', surface: 'web_wizard', path: 'lan', stage: 'setup_completed', outcome: 'ok' })
      await tc.flush()
    }
    assert.equal(postedPaths.length, 3)
    for (const entry of postedPaths) {
      assert.equal(entry.url, '/api/v1/telemetry/events')
    }
    tc.stop()
  } finally {
    await new Promise((resolve) => officialServer.close(resolve))
    await new Promise((resolve) => sinkServer.close(resolve))
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('P0 #2: opt-out persistence failure leaves prompted=false, returns HTTP 500, latches optOutLatch, and CLI fails cleanly', async () => {
  const { client, clientRoutes, stateStore, cliI18n } = await loadTelemetry()
  const ipcServerMod = await import(libUrl('cli/ipc-server.js'))
  const mainMod = await import(libUrl('cli/main.js'))

  for (const mode of ['return-false', 'throw']) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zrtel-fail-'))
    const stateFile = path.join(dir, 'zen-remote-state.json')
    let outboundCalls = 0
    let persistedEnabled = true
    const tc = client.createTelemetryClient({
      stateFile,
      env: {},
      officialOrigin: 'https://pairing.example.com',
      getEnabled: () => persistedEnabled,
      setEnabled: () => {
        if (mode === 'throw') throw new Error('EACCES')
        return false
      },
      getSnapshot: () => sampleSnapshot(),
      fetchImpl: async () => {
        outboundCalls += 1
        return new Response('{}', { status: 202 })
      },
    })
    tc.start()

    const handler = clientRoutes.createClientHandler({
      admit: () => ({ peer: {} }),
      getRowConfig: () => ({ role: 'host' }),
      remoteStatusOnly: true,
      telemetry: tc,
    })
    const server = http.createServer((req, res) => { void handler(req, res) })
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
    const port = server.address().port
    const ipcHandle = await ipcServerMod.createCliIpcServer({
      dshHome: dir,
      delegate: {
        role: () => 'host',
        serverName: () => 'box',
        profileName: () => undefined,
        pluginVersion: () => '3.0.2',
        writeConfig: () => ({ ok: false, code: 'env-shadowed', field: 'telemetryEnabled', envVar: 'EACCES' }),
        clientHandler: (req, res) => handler(req, res),
        adminHandler: (_req, res) => { res.writeHead(404); res.end('{}') },
        wizardHandler: (_req, res) => { res.writeHead(404); res.end('{}') },
      },
    })

    try {
      // HTTP POST /telemetry-ack returns 500 when persistence fails
      const httpAck = await httpRequest(port, {
        method: 'POST',
        route: clientRoutes.CLIENT_TELEMETRY_ACK_ROUTE,
        body: { enabled: false },
      })
      assert.equal(httpAck.status, 500)
      const parsedAck = JSON.parse(httpAck.body)
      assert.equal(parsedAck.ok, false)
      assert.equal(parsedAck.error.code, 'telemetry-persist-failed')
      assert.equal(parsedAck.data.persisted, false)
      assert.equal(parsedAck.data.applied, false)
      assert.equal(stateStore.readTelemetryState(stateFile).telemetryPrompted, false, 'prompted must stay false on failed persist')
      assert.equal(tc.preview().effectiveEnabled, false, 'optOutLatch must keep effectiveEnabled=false')

      // Even trying to record & flush in this process sends 0 outbound
      tc.recordError({ subsystem: 'push', errorCode: 'push_failed' })
      await tc.flush({ forceHeartbeatCheck: true })
      assert.equal(outboundCalls, 0)

      // CLI telemetry off & setup --telemetry off must fail with exit 1 and NOT print false confirmation
      const offOut = []
      const offExit = await mainMod.runCli(['telemetry', 'off', '--lang', 'en'], {
        dshHome: dir,
        isTty: false,
        stdout: { write: (s) => offOut.push(s) },
        packageVersion: '3.0.2',
      })
      assert.equal(offExit, 1)
      const tEn = cliI18n.createTranslator('en')
      assert.equal(offOut.join('').includes(tEn('setup.telemetry.disabled')), false)
      assert.equal(offOut.join('').includes(tEn('setup.telemetry.ackFailed')), true)

      const setupOut = []
      const setupExit = await mainMod.runCli(
        ['setup', '--role', 'host', '--ingress', 'lan', '--telemetry', 'off', '--no-wait', '--yes', '--lang', 'en'],
        {
          dshHome: dir,
          isTty: false,
          stdout: { write: (s) => setupOut.push(s) },
          packageVersion: '3.0.2',
        },
      )
      assert.equal(setupExit, 1)
      assert.equal(setupOut.join('').includes(tEn('setup.telemetry.disabled')), false)
      assert.equal(setupOut.join('').includes(tEn('setup.telemetry.ackFailed')), true)
      tc.stop()

      // The persisted opt-out survives a failed config write and restart.
      assert.equal(stateStore.readTelemetryState(stateFile).telemetryOptOut, true)
      let restartCalls = 0
      const restarted = client.createTelemetryClient({
        stateFile,
        env: {},
        officialOrigin: 'https://pairing.example.com',
        getEnabled: () => true,
        getSnapshot: () => sampleSnapshot(),
        fetchImpl: async () => {
          restartCalls += 1
          return new Response('{}', { status: 202 })
        },
      })
      restarted.start()
      restarted.recordSetupStep({ flowId: '0123456789abcdef', surface: 'web_wizard', path: 'lan', stage: 'role_picked', outcome: 'ok' })
      await restarted.flush({ forceHeartbeatCheck: true })
      restarted.stop()
      assert.equal(restartCalls, 0)
    } finally {
      await ipcHandle.close()
      await new Promise((resolve) => server.close(resolve))
      fs.rmSync(dir, { recursive: true, force: true })
    }
  }
})

test('P1 #6 & #7: multi-day restart counter attribution, 503 zero-backfill, and recent-20 outcome preview ring', async () => {
  const { client, clientRoutes, stateStore } = await loadTelemetry()
  const { dir, stateFile } = makeTempState('zr-tele-days-')
  try {
    stateStore.markTelemetryPrompted(stateFile, true)
    const fake = makeFakeClock(Date.parse('2026-12-10T10:00:00Z'))
    let nextResponse = () => new Response('{}', { status: 202 })
    const attempted = []

    const makeClient = () => client.createTelemetryClient({
      stateFile,
      env: {},
      officialOrigin: 'https://pairing.example.com',
      getEnabled: () => true,
      getSnapshot: () => sampleSnapshot(),
      fetchImpl: async (url, init) => {
        attempted.push({ at: fake.clock.now(), body: JSON.parse(init.body) })
        return await nextResponse(url, init)
      },
      clock: fake.clock,
      initialHeartbeatDelayMs: 500,
    })

    // Day 1 t=10:00: Day 1 heartbeat sent with pushesSent=0
    const tc1 = makeClient()
    tc1.start()
    await fake.advanceBy(600)
    assert.equal(attempted.length, 1)
    assert.equal(attempted[0].body.events[0].dailyCounters.pushesSent, 0)

    // Day 1 t=15:00: +3 pushes happen (coalesced until timer or stop())
    fake.setNow(Date.parse('2026-12-10T15:00:00Z'))
    tc1.incrementCounter('pushesSent', 3)
    assert.equal(stateStore.readTelemetryState(stateFile).telemetryDailyCounters, undefined)
    tc1.stop()
    assert.equal(stateStore.readTelemetryState(stateFile).telemetryDailyCounters?.pushesSent, 3)
    assert.equal(stateStore.readTelemetryState(stateFile).telemetryLastHeartbeatDay, '2026-12-10')

    // Day 1 t=18:00: same-day client rebuild -> 0 extra heartbeat on Day 1, counters preserved
    fake.setNow(Date.parse('2026-12-10T18:00:00Z'))
    const tc2 = makeClient()
    tc2.start()
    await fake.advanceBy(60_000)
    await tc2.flush({ forceHeartbeatCheck: true })
    assert.equal(attempted.length, 1, 'same-day restart must not emit duplicate heartbeat')

    // Day 2 t=00:05: UTC rolls to Day 2 -> Day 2 heartbeat carries pushesSent=3, then resets counters to 0
    fake.setNow(Date.parse('2026-12-11T00:05:00Z'))
    await tc2.flush({ forceHeartbeatCheck: true })
    assert.equal(attempted.length, 2)
    const day2Hb = attempted[1].body.events.find((e) => e.type === 'heartbeat')
    assert.equal(day2Hb.dailyCounters.pushesSent, 3, 'Day 2 heartbeat must attribute Day 1 post-heartbeat increments')
    assert.equal(stateStore.readTelemetryState(stateFile).telemetryDailyCounters, undefined)
    assert.equal(stateStore.readTelemetryState(stateFile).telemetryLastHeartbeatDay, '2026-12-11')

    // Day 2 t=12:00: +2 pushes, then offline 503 on Day 3 -> recorded as http_error, zero backfill onto Day 4
    fake.setNow(Date.parse('2026-12-11T12:00:00Z'))
    tc2.incrementCounter('pushesSent', 2)
    nextResponse = () => new Response('down', { status: 503 })
    fake.setNow(Date.parse('2026-12-12T00:05:00Z'))
    await tc2.flush({ forceHeartbeatCheck: true })
    assert.equal(attempted.length, 3)
    assert.equal(tc2.preview().recentPayloads[0].outcome, 'http_error')
    assert.equal(tc2.preview().recentPayloads[0].httpStatus, 503)
    assert.equal(stateStore.readTelemetryState(stateFile).telemetryLastHeartbeatDay, '2026-12-12')
    assert.equal(stateStore.readTelemetryState(stateFile).telemetryDailyCounters, undefined)

    // Day 4 t=00:05: recovered 202 -> Day 4 heartbeat carries pushesSent=0 (no backfill from failed Day 3)
    nextResponse = () => new Response('{}', { status: 202 })
    fake.setNow(Date.parse('2026-12-13T00:05:00Z'))
    await tc2.flush({ forceHeartbeatCheck: true })
    assert.equal(attempted.length, 4)
    assert.equal(attempted[3].body.events.find((e) => e.type === 'heartbeat').dailyCounters.pushesSent, 0)
    assert.equal(tc2.preview().recentPayloads[0].outcome, 'ok')
    assert.equal(tc2.preview().recentPayloads[0].httpStatus, 202)

    // Network error + >20 FIFO eviction verified both on client preview and GET /telemetry-preview
    nextResponse = () => { throw new Error('ECONNRESET') }
    tc2.recordSetupStep({ flowId: '1111222233334444', surface: 'cli_cmd', path: 'lan', stage: 'role_picked', outcome: 'ok' })
    await tc2.flush()
    assert.equal(tc2.preview().recentPayloads[0].outcome, 'network_error')
    assert.equal(tc2.preview().recentPayloads[0].httpStatus, undefined)

    nextResponse = () => new Response('{}', { status: 202 })
    await fake.advanceBy(120_000)
    for (let i = 0; i < 22; i += 1) {
      tc2.recordSetupStep({
        flowId: String(i).padStart(16, 'a'),
        surface: 'cli_cmd',
        path: 'lan',
        stage: 'setup_completed',
        outcome: 'ok',
      })
      await tc2.flush()
    }
    const handler = clientRoutes.createClientHandler({
      admit: () => ({ peer: {} }),
      getRowConfig: () => ({ role: 'host' }),
      remoteStatusOnly: true,
      telemetry: tc2,
    })
    const server = http.createServer((req, res) => { void handler(req, res) })
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
    try {
      const res = await httpRequest(server.address().port, { method: 'GET', route: clientRoutes.CLIENT_TELEMETRY_PREVIEW_ROUTE })
      assert.equal(res.status, 200)
      const preview = JSON.parse(res.body)
      assert.equal(preview.recentPayloads.length, 20, 'FIFO eviction caps preview at 20')
      assert.equal(preview.recentPayloads[0].batch.events[0].flowId, '21'.padStart(16, 'a'))
      assert.equal(preview.recentPayloads[0].outcome, 'ok')
    } finally {
      await new Promise((resolve) => server.close(resolve))
    }

    tc2.stop()
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('CLI setup counts a fresh run by default, records Caddy and OAuth paths, and keeps manual diagnostics copy', async () => {
  const { client, clientRoutes, cliI18n, configWriter } = await loadTelemetry()
  const ipcServerMod = await import(libUrl('cli/ipc-server.js'))
  const mainMod = await import(libUrl('cli/main.js'))

  // Disclosure copy completeness (CLI i18n + client locales)
  const localesMod = await import(pathToFileURL(path.join(ROOT, 'src', 'client', 'locales.ts')).href)
  for (const lang of ['zh', 'en']) {
    const cli = cliI18n.createTranslator(lang)('setup.telemetry.disclosure')
    const policy = lang === 'zh' ? 'https://zen-remote.com/legal/privacy' : 'https://zen-remote.com/en/legal/privacy'
    assert.ok(cli.includes(policy))
    for (const text of [cli, localesMod[lang]['settings.telemetry.hint']]) {
      assert.match(text, /匿名|anonymous/i)
      assert.match(text, /仅.*插件状态|only plugin status/i)
      assert.match(text, /不含任何会话数据|no session data/i)
      assert.match(text, /默认开启|on by default/i)
      assert.match(text, /随时关闭|turn .*off anytime/i)
      assert.doesNotMatch(text, /installHash|自建网关|self-hosted gateway/i)
    }
  }

  // 1. Default interactive Caddy path -> cliSetupRuns=1 & path='caddy'
  {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zrtel-caddy-'))
    const stateFile = path.join(dir, 'zen-remote-state.json')
    const rowConfig = { role: 'host' }
    const posted = []
    const fake = makeFakeClock(Date.parse('2026-12-10T10:00:00Z'))
    const tc = client.createTelemetryClient({
      stateFile,
      env: {},
      officialOrigin: 'https://pairing.example.com',
      getEnabled: () => configWriter.writeCliConfig({ dshHome: dir, row: rowConfig, env: {} }).values.telemetryEnabled,
      setEnabled: (enabled) => configWriter.writeCliConfig({ dshHome: dir, row: rowConfig, env: {}, set: { telemetryEnabled: enabled } }).ok,
      getSnapshot: () => sampleSnapshot({ role: 'host', gatewayKind: 'self_hosted', ingressMode: 'caddy' }),
      fetchImpl: async (_url, init) => {
        posted.push(JSON.parse(init.body))
        return new Response('{}', { status: 202 })
      },
      clock: fake.clock,
      initialHeartbeatDelayMs: 100,
    })
    tc.start()
    const handler = clientRoutes.createClientHandler({
      admit: () => ({ peer: {} }),
      getRowConfig: () => rowConfig,
      remoteStatusOnly: true,
      telemetry: tc,
    })
    const jsonResp = (res, status, body) => {
      const buf = Buffer.from(JSON.stringify(body))
      res.writeHead(status, { 'content-type': 'application/json', 'content-length': String(buf.length) })
      res.end(buf)
    }
    let currentWizardMode = 'off'
    const ipcHandle = await ipcServerMod.createCliIpcServer({
      dshHome: dir,
      delegate: {
        role: () => 'host',
        serverName: () => 'caddy-box',
        profileName: () => undefined,
        pluginVersion: () => '3.0.2',
        writeConfig: ({ set, unset }) => configWriter.writeCliConfig({ dshHome: dir, row: rowConfig, env: {}, set, unset }),
        clientHandler: (req, res) => handler(req, res),
        adminHandler: (_req, res) => jsonResp(res, 200, { ok: true }),
        wizardHandler: async (req, res) => {
          const u = String(req.url).split('?')[0]
          for await (const _c of req) {}
          if (u === '/_dsh/zen-remote/admin/wizard/caddy/start') {
            currentWizardMode = 'caddy'
            jsonResp(res, 200, { ok: true })
            return
          }
          if (u === '/_dsh/zen-remote/admin/wizard/status') {
            jsonResp(res, 200, { ok: true, mode: currentWizardMode, domain: 'tea.example.com', httpsPort: 443, publicUrl: 'https://tea.example.com', cfTokenConfigured: true, gatewayActualPort: 3088 })
            return
          }
          if (u === '/_dsh/zen-remote/admin/wizard/verify') {
            if (req.method === 'POST') {
              jsonResp(res, 200, { ok: true, pairingCode: 'ABCD1234', publicUrl: 'https://tea.example.com', expiresAt: Date.now() + 60_000 })
              return
            }
            jsonResp(res, 200, { result: 'pass', deviceId: 'dev1', at: Date.now() })
            return
          }
          jsonResp(res, 200, { ok: true })
        },
      },
    })

    try {
      const code = await mainMod.runCli(['setup', '--lang', 'en', '--no-wait'], {
        dshHome: dir,
        isTty: true,
        stdout: { isTTY: true, write: () => {} },
        packageVersion: '3.0.2',
        prompter: {
          selectOne: async (question, choices) => {
            if (/role/i.test(question)) return 0 // host
            if (/ingress/i.test(question)) return choices.findIndex((c) => /caddy/i.test(c))
            return 0
          },
          selectMulti: async () => ({ indices: [0], customNames: [] }),
          inputText: async (question) => {
            if (/domain/i.test(question)) return 'tea.example.com'
            return ''
          },
          inputSecret: async () => 'cf-tok',
          confirm: async (question) => {
            assert.doesNotMatch(question, /anonymous diagnostics/i)
            return false
          },
          close() {},
        },
      })
      assert.equal(code, 0)
      await fake.advanceBy(200)
      await tc.flush({ forceHeartbeatCheck: true })
      const allEvents = posted.flatMap((b) => b.events)
      const hb = allEvents.find((e) => e.type === 'heartbeat')
      assert.ok(hb, 'default setup must emit heartbeat')
      assert.equal(hb.dailyCounters.cliSetupRuns, 1, 'default setup must increment cliSetupRuns=1')
      const steps = allEvents.filter((e) => e.type === 'setup_step')
      assert.ok(steps.length >= 2)
      for (const s of steps) {
        assert.equal(s.path, 'caddy', 'interactive caddy setup must emit path=caddy, never lan')
      }
      tc.stop()
    } finally {
      await ipcHandle.close()
      fs.rmSync(dir, { recursive: true, force: true })
    }
  }

  // 2. Peer --oauth-device setup emits path='official_oauth' (never self_hosted_invite)
  {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zrtel-oauth-'))
    const stateFile = path.join(dir, 'zen-remote-state.json')
    const rowConfig = { role: 'peer' }
    const posted = []
    const tc = client.createTelemetryClient({
      stateFile,
      env: {},
      officialOrigin: 'https://pairing.example.com',
      getEnabled: () => true,
      setEnabled: () => true,
      getSnapshot: () => sampleSnapshot({ role: 'peer', gatewayKind: 'official', ingressMode: 'off' }),
      fetchImpl: async (_url, init) => {
        posted.push(JSON.parse(init.body))
        return new Response('{}', { status: 202 })
      },
    })
    tc.start()
    const handler = clientRoutes.createClientHandler({
      admit: () => ({ peer: {} }),
      getRowConfig: () => rowConfig,
      remoteStatusOnly: true,
      telemetry: tc,
    })
    const jsonResp = (res, status, body) => {
      const buf = Buffer.from(JSON.stringify(body))
      res.writeHead(status, { 'content-type': 'application/json', 'content-length': String(buf.length) })
      res.end(buf)
    }
    const ipcHandle = await ipcServerMod.createCliIpcServer({
      dshHome: dir,
      delegate: {
        role: () => 'peer',
        serverName: () => 'peer-box',
        profileName: () => undefined,
        pluginVersion: () => '3.0.2',
        writeConfig: () => ({ ok: true, values: {} }),
        clientHandler: (req, res) => {
          const u = String(req.url).split('?')[0]
          if (u === '/_dsh/zen-remote/client/peer/status') {
            jsonResp(res, 200, { configured: false, nodeId: 'aabbccdd', gatewayState: 'idle', maxPeers: 8, maxServers: 8, mountedCount: 0, limitReached: false, peers: [] })
            return
          }
          if (u === '/_dsh/zen-remote/client/peer/pairing') {
            jsonResp(res, 503, { ok: false, error: { code: 'pairing-unavailable' } })
            return
          }
          void handler(req, res)
        },
        adminHandler: (_req, res) => jsonResp(res, 200, { ok: true }),
        wizardHandler: (_req, res) => jsonResp(res, 200, { ok: true, mode: 'off' }),
      },
    })

    try {
      const code = await mainMod.runCli(
        ['setup', '--role', 'peer', '--oauth-device', '--yes', '--lang', 'en'],
        {
          dshHome: dir,
          isTty: false,
          stdout: { write: () => {} },
          packageVersion: '3.0.2',
        },
      )
      assert.equal(code, 1)
      await tc.flush()
      const steps = posted.flatMap((b) => b.events).filter((e) => e.type === 'setup_step')
      assert.ok(steps.length >= 2)
      for (const s of steps) {
        assert.equal(s.path, 'official_oauth', 'peer --oauth-device setup must emit path=official_oauth')
      }
      tc.stop()
    } finally {
      await ipcHandle.close()
      fs.rmSync(dir, { recursive: true, force: true })
    }
  }
})

test('R2 P0 #2: persistent telemetryOptOut survives config-write failure on already-prompted install across restart', async () => {
  const { client, clientRoutes, stateStore } = await loadTelemetry()

  for (const mode of ['return-false', 'throw']) {
    const { dir, stateFile } = makeTempState('zr-tele-optout-')
    let persistedEnabled = true
    let failDisable = true
    let outboundCalls = 0
    const tc = client.createTelemetryClient({
      stateFile,
      env: {},
      officialOrigin: 'https://pairing.example.com',
      getEnabled: () => persistedEnabled,
      setEnabled: (enabled) => {
        if (!enabled && failDisable) {
          if (mode === 'throw') throw new Error('EACCES')
          return false
        }
        persistedEnabled = enabled
        return true
      },
      getSnapshot: () => sampleSnapshot(),
      fetchImpl: async () => {
        outboundCalls += 1
        return new Response('{}', { status: 202 })
      },
    })
    const handler = clientRoutes.createClientHandler({
      admit: () => ({ peer: {} }),
      getRowConfig: () => ({ role: 'host' }),
      remoteStatusOnly: true,
      telemetry: tc,
    })
    const server = http.createServer((req, res) => { void handler(req, res) })
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
    const port = server.address().port

    try {
      stateStore.markTelemetryPrompted(stateFile, true)
      stateStore.ensureTelemetrySalt(stateFile)
      tc.start()

      const ackRes = await httpRequest(port, {
        method: 'POST',
        route: clientRoutes.CLIENT_TELEMETRY_ACK_ROUTE,
        body: { enabled: false },
      })
      assert.equal(ackRes.status, 500)
      const ackBody = JSON.parse(ackRes.body)
      assert.equal(ackBody.ok, false)
      assert.equal(ackBody.error.code, 'telemetry-persist-failed')
      assert.equal(ackBody.data.applied, false)
      assert.equal(ackBody.data.effectiveEnabled, false)
      assert.equal(stateStore.readTelemetryState(stateFile).telemetryOptOut, true)
      assert.equal(stateStore.readTelemetryState(stateFile).telemetryPrompted, true)
      tc.stop()

      // Rebuild/restart client with main config still reporting enabled=true
      let restartCalls = 0
      const restarted = client.createTelemetryClient({
        stateFile,
        env: {},
        officialOrigin: 'https://pairing.example.com',
        getEnabled: () => true,
        setEnabled: (enabled) => {
          persistedEnabled = enabled
          return true
        },
        getSnapshot: () => sampleSnapshot(),
        fetchImpl: async () => {
          restartCalls += 1
          return new Response('{}', { status: 202 })
        },
      })
      restarted.start()
      assert.equal(restarted.preview().effectiveEnabled, false)
      restarted.recordSetupStep({ flowId: '0123456789abcdef', surface: 'web_wizard', path: 'lan', stage: 'role_picked', outcome: 'ok' })
      restarted.recordError({ subsystem: 'push', errorCode: 'push_failed' })
      restarted.incrementCounter('pushesSent', 3)
      await restarted.flush({ forceHeartbeatCheck: true })
      assert.equal(restartCalls, 0, 'persisted telemetryOptOut must block all outbound after restart')

      // Manual re-enable clears telemetryOptOut and resumes sending
      failDisable = false
      const reEnable = await restarted.ack({ enabled: true })
      assert.equal(reEnable.applied, true)
      assert.equal(reEnable.effectiveEnabled, true)
      assert.equal(stateStore.readTelemetryState(stateFile).telemetryOptOut, false)
      assert.equal(JSON.parse(fs.readFileSync(stateFile, 'utf8')).telemetryOptOut, undefined)
      await restarted.flush({ forceHeartbeatCheck: true })
      assert.equal(restartCalls, 1, 'sending must resume once re-enabled via ack({ enabled: true })')
      assert.equal(outboundCalls, 0)
      restarted.stop()
    } finally {
      await new Promise((resolve) => server.close(resolve))
      fs.rmSync(dir, { recursive: true, force: true })
    }
  }
})

test('CLI setup never displays a diagnostics notice or saves an implicit choice in zh/en, while telemetry on keeps its disclosure', async () => {
  const { client, clientRoutes, cliI18n, configWriter } = await loadTelemetry()
  const ipcServerMod = await import(libUrl('cli/ipc-server.js'))
  const mainMod = await import(libUrl('cli/main.js'))

  for (const lang of ['zh', 'en']) {
    const t = cliI18n.createTranslator(lang)
    const expectedDisclosure = t('setup.telemetry.disclosure')

    for (const mode of ['setup-default', 'setup-flag', 'telemetry-on']) {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zrtel-disc-'))
      const stateFile = path.join(dir, 'zen-remote-state.json')
      const rowConfig = { role: 'host' }
      const timeline = []
      const tc = client.createTelemetryClient({
        stateFile,
        env: {},
        officialOrigin: 'https://pairing.example.com',
        getEnabled: () => configWriter.writeCliConfig({ dshHome: dir, row: rowConfig, env: {} }).values.telemetryEnabled,
        setEnabled: (enabled) => configWriter.writeCliConfig({ dshHome: dir, row: rowConfig, env: {}, set: { telemetryEnabled: enabled } }).ok,
        getSnapshot: () => sampleSnapshot({ role: 'host', gatewayKind: 'none', ingressMode: 'off' }),
        fetchImpl: async () => {
          timeline.push('outbound_fetch')
          return new Response('{}', { status: 202 })
        },
        initialHeartbeatDelayMs: 5_000,
      })
      tc.start()

      const handler = clientRoutes.createClientHandler({
        admit: () => ({ peer: {} }),
        getRowConfig: () => rowConfig,
        remoteStatusOnly: true,
        telemetry: tc,
      })
      const jsonResp = (res, status, body) => {
        const buf = Buffer.from(JSON.stringify(body))
        res.writeHead(status, { 'content-type': 'application/json', 'content-length': String(buf.length) })
        res.end(buf)
      }
      const ipcHandle = await ipcServerMod.createCliIpcServer({
        dshHome: dir,
        delegate: {
          role: () => 'host',
          serverName: () => 'disc-box',
          profileName: () => undefined,
          pluginVersion: () => '3.0.2',
          writeConfig: ({ set, unset }) => configWriter.writeCliConfig({ dshHome: dir, row: rowConfig, env: {}, set, unset }),
          clientHandler: (req, res) => {
            const u = String(req.url).split('?')[0]
            if (u === clientRoutes.CLIENT_TELEMETRY_PREVIEW_ROUTE) timeline.push('preview')
            if (u === clientRoutes.CLIENT_TELEMETRY_ACK_ROUTE) timeline.push('post_ack')
            void handler(req, res)
          },
          adminHandler: (_req, res) => jsonResp(res, 200, { ok: true, gatewayReachable: true, gateway: { state: 'running', port: 3088, devices: [] }, config: { values: { port: 3088 }, sources: {} } }),
          wizardHandler: async (req, res) => {
            const u = String(req.url).split('?')[0]
            for await (const _c of req) {}
            if (u === '/_dsh/zen-remote/admin/wizard/status') {
              jsonResp(res, 200, { ok: true, mode: 'lan', domain: '', httpsPort: 443, publicUrl: 'http://127.0.0.1:3088', gatewayActualPort: 3088, lanAddress: '127.0.0.1' })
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
            jsonResp(res, 200, { ok: true })
          },
        },
      })

      try {
        const stdoutChunks = []
        const argv = mode === 'telemetry-on'
          ? ['telemetry', 'on', '--lang', lang]
          : ['setup', '--role', 'host', '--ingress', 'lan', '--no-wait', '--yes', '--lang', lang,
              ...(mode === 'setup-flag' ? ['--telemetry', 'on'] : [])]
        const code = await mainMod.runCli(argv, {
          dshHome: dir,
          isTty: false,
          stdout: {
            write: (s) => {
              stdoutChunks.push(s)
              if (s.includes(expectedDisclosure)) timeline.push('disclosure_stdout')
            },
          },
          packageVersion: '3.0.2',
        })
        assert.equal(code, 0, `${mode} (${lang}) failed: ${stdoutChunks.join('')}`)
        await tc.flush({ forceHeartbeatCheck: true })
        assert.equal(tc.preview().effectiveEnabled, true)
        assert.equal(tc.preview().prompted, mode === 'telemetry-on')
        const ackIdx = timeline.indexOf('post_ack')
        const fetchIdx = timeline.indexOf('outbound_fetch')
        assert.ok(fetchIdx >= 0)
        if (mode === 'telemetry-on') {
          const discIdx = timeline.indexOf('disclosure_stdout')
          assert.ok(discIdx >= 0 && discIdx < ackIdx)
        } else {
          assert.doesNotMatch(stdoutChunks.join(''), /legal\/privacy|是否保持开启|keep anonymous diagnostics/i)
          assert.ok(!timeline.includes('preview'))
        }
        if (mode === 'setup-default') assert.equal(ackIdx, -1)
        else assert.ok(ackIdx >= 0 && ackIdx < fetchIdx)
        tc.stop()
      } finally {
        await ipcHandle.close()
        fs.rmSync(dir, { recursive: true, force: true })
      }
    }
  }

  // Explicit setup flags do not depend on preview availability. An unsuccessful write still fails setup.
  for (const ackShouldFail of [false, true]) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zrtel-on500-'))
    const stateFile = path.join(dir, 'zen-remote-state.json')
    const rowConfig = { role: 'host' }
    const timeline = []
    const tEn = cliI18n.createTranslator('en')
    const expectedDisclosure = tEn('setup.telemetry.disclosure')
    const tc = client.createTelemetryClient({
      stateFile,
      env: {},
      officialOrigin: 'https://pairing.example.com',
      getEnabled: () => configWriter.writeCliConfig({ dshHome: dir, row: rowConfig, env: {} }).values.telemetryEnabled,
      setEnabled: (enabled) => {
        if (ackShouldFail) return false
        return configWriter.writeCliConfig({ dshHome: dir, row: rowConfig, env: {}, set: { telemetryEnabled: enabled } }).ok
      },
      getSnapshot: () => sampleSnapshot(),
    })
    const handler = clientRoutes.createClientHandler({
      admit: () => ({ peer: {} }),
      getRowConfig: () => rowConfig,
      remoteStatusOnly: true,
      telemetry: tc,
    })
    const jsonResp = (res, status, body) => {
      const buf = Buffer.from(JSON.stringify(body))
      res.writeHead(status, { 'content-type': 'application/json', 'content-length': String(buf.length) })
      res.end(buf)
    }
    const ipcHandle = await ipcServerMod.createCliIpcServer({
      dshHome: dir,
      delegate: {
        role: () => 'host',
        serverName: () => 'on500-box',
        profileName: () => undefined,
        pluginVersion: () => '3.0.2',
        writeConfig: ({ set, unset }) => configWriter.writeCliConfig({ dshHome: dir, row: rowConfig, env: {}, set, unset }),
        clientHandler: (req, res) => {
          const u = String(req.url).split('?')[0]
          if (u === clientRoutes.CLIENT_TELEMETRY_PREVIEW_ROUTE) {
            jsonResp(res, 500, { ok: false })
            return
          }
          if (u === clientRoutes.CLIENT_TELEMETRY_ACK_ROUTE) timeline.push('post_ack')
          void handler(req, res)
        },
        adminHandler: (_req, res) => jsonResp(res, 200, { ok: true, gatewayReachable: true, gateway: { state: 'running', port: 3088, devices: [] }, config: { values: { port: 3088 }, sources: {} } }),
        wizardHandler: async (req, res) => {
          const u = String(req.url).split('?')[0]
          for await (const _c of req) {}
          if (u === '/_dsh/zen-remote/admin/wizard/status') {
            jsonResp(res, 200, { ok: true, mode: 'lan', domain: '', httpsPort: 443, publicUrl: 'http://127.0.0.1:3088', gatewayActualPort: 3088, lanAddress: '127.0.0.1' })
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
          jsonResp(res, 200, { ok: true })
        },
      },
    })
    try {
      const stdoutChunks = []
      const code = await mainMod.runCli(
        ['setup', '--role', 'host', '--ingress', 'lan', '--telemetry', 'on', '--no-wait', '--yes', '--lang', 'en'],
        {
          dshHome: dir,
          isTty: false,
          stdout: {
            write: (s) => {
              stdoutChunks.push(s)
              if (s.includes(expectedDisclosure)) timeline.push('disclosure_stdout')
            },
          },
          packageVersion: '3.0.2',
        },
      )
      assert.equal(code, ackShouldFail ? 1 : 0)
      assert.deepEqual(timeline, ['post_ack'])
      tc.stop()
    } finally {
      await ipcHandle.close()
      fs.rmSync(dir, { recursive: true, force: true })
    }
  }
})

test('R2 P0 #8b: setup --telemetry off works when preview returns 500 and persists opt-out BEFORE role switch poll timeout', async () => {
  const { client, clientRoutes, stateStore, configWriter } = await loadTelemetry()
  const ipcServerMod = await import(libUrl('cli/ipc-server.js'))
  const mainMod = await import(libUrl('cli/main.js'))

  // (a) Preview returns 500 -> setup --telemetry off still sends ACK; succeeds when ACK=200, exits 1 when ACK=500
  for (const ackShouldFail of [false, true]) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zrtel-prev500-'))
    const stateFile = path.join(dir, 'zen-remote-state.json')
    stateStore.markTelemetryPrompted(stateFile, true)
    const rowConfig = { role: 'host' }
    let writeConfigCalls = 0
    const tc = client.createTelemetryClient({
      stateFile,
      env: {},
      officialOrigin: 'https://pairing.example.com',
      getEnabled: () => configWriter.writeCliConfig({ dshHome: dir, row: rowConfig, env: {} }).values.telemetryEnabled,
      setEnabled: (enabled) => {
        if (ackShouldFail) return false
        return configWriter.writeCliConfig({ dshHome: dir, row: rowConfig, env: {}, set: { telemetryEnabled: enabled } }).ok
      },
      getSnapshot: () => sampleSnapshot(),
    })
    const handler = clientRoutes.createClientHandler({
      admit: () => ({ peer: {} }),
      getRowConfig: () => rowConfig,
      remoteStatusOnly: true,
      telemetry: tc,
    })
    const jsonResp = (res, status, body) => {
      const buf = Buffer.from(JSON.stringify(body))
      res.writeHead(status, { 'content-type': 'application/json', 'content-length': String(buf.length) })
      res.end(buf)
    }
    const ipcHandle = await ipcServerMod.createCliIpcServer({
      dshHome: dir,
      delegate: {
        role: () => 'host',
        serverName: () => 'p500-box',
        profileName: () => undefined,
        pluginVersion: () => '3.0.2',
        writeConfig: ({ set, unset }) => {
          writeConfigCalls += 1
          return configWriter.writeCliConfig({ dshHome: dir, row: rowConfig, env: {}, set, unset })
        },
        clientHandler: (req, res) => {
          const u = String(req.url).split('?')[0]
          if (u === clientRoutes.CLIENT_TELEMETRY_PREVIEW_ROUTE) {
            jsonResp(res, 500, { ok: false, error: { code: 'preview-error' } })
            return
          }
          void handler(req, res)
        },
        adminHandler: (_req, res) => jsonResp(res, 200, { ok: true, gatewayReachable: true, gateway: { state: 'running', port: 3088, devices: [] }, config: { values: { port: 3088 }, sources: {} } }),
        wizardHandler: async (req, res) => {
          const u = String(req.url).split('?')[0]
          for await (const _c of req) {}
          if (u === '/_dsh/zen-remote/admin/wizard/status') {
            jsonResp(res, 200, { ok: true, mode: 'lan', domain: '', httpsPort: 443, publicUrl: 'http://127.0.0.1:3088', gatewayActualPort: 3088, lanAddress: '127.0.0.1' })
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
          jsonResp(res, 200, { ok: true })
        },
      },
    })
    try {
      const code = await mainMod.runCli(
        ['setup', '--role', 'host', '--ingress', 'lan', '--telemetry', 'off', '--no-wait', '--yes', '--lang', 'en'],
        { dshHome: dir, isTty: false, stdout: { write: () => {} }, packageVersion: '3.0.2' },
      )
      if (ackShouldFail) {
        assert.equal(code, 1, 'ACK 500 must fail loudly with exit 1')
        assert.equal(writeConfigCalls, 0, 'must stop before host ingress config writes when explicit --telemetry off ACK fails')
      } else {
        assert.equal(code, 0, 'preview 500 must not stop explicit --telemetry off when ACK succeeds')
        assert.equal(tc.preview().enabled, false)
      }
      tc.stop()
    } finally {
      await ipcHandle.close()
      fs.rmSync(dir, { recursive: true, force: true })
    }
  }

  // (b) setup --role peer --telemetry off where role switch times out STILL persisted enabled=false BEFORE role switch
  {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zrtel-rolesw-'))
    const stateFile = path.join(dir, 'zen-remote-state.json')
    const rowConfig = { role: 'host' }
    const order = []
    const tc = client.createTelemetryClient({
      stateFile,
      env: {},
      officialOrigin: 'https://pairing.example.com',
      getEnabled: () => configWriter.writeCliConfig({ dshHome: dir, row: rowConfig, env: {} }).values.telemetryEnabled,
      setEnabled: (enabled) => {
        order.push(`setEnabled:${String(enabled)}`)
        return configWriter.writeCliConfig({ dshHome: dir, row: rowConfig, env: {}, set: { telemetryEnabled: enabled } }).ok
      },
      getSnapshot: () => sampleSnapshot(),
    })
    const handler = clientRoutes.createClientHandler({
      admit: () => ({ peer: {} }),
      getRowConfig: () => rowConfig,
      remoteStatusOnly: true,
      telemetry: tc,
    })
    const ipcHandle = await ipcServerMod.createCliIpcServer({
      dshHome: dir,
      delegate: {
        role: () => 'host', // never flips to peer -> role switch poll times out
        serverName: () => 'sw-box',
        profileName: () => undefined,
        pluginVersion: () => '3.0.2',
        writeConfig: ({ set }) => {
          order.push(`writeConfig:${JSON.stringify(set)}`)
          return { ok: true, values: {} }
        },
        clientHandler: (req, res) => { void handler(req, res) },
        adminHandler: (_req, res) => { res.writeHead(404); res.end('{}') },
        wizardHandler: (_req, res) => { res.writeHead(404); res.end('{}') },
      },
    })
    try {
      const code = await mainMod.runCli(
        ['setup', '--role', 'peer', '--oauth', '--telemetry', 'off', '--wait', '0.05', '--yes', '--lang', 'en'],
        { dshHome: dir, isTty: false, pollIntervalMs: 10, stdout: { write: () => {} }, packageVersion: '3.0.2' },
      )
      assert.equal(code, 1, 'timed-out role switch exits 1')
      assert.equal(tc.preview().enabled, false, 'telemetry disabled before role switch timeout')
      assert.equal(stateStore.readTelemetryState(stateFile).telemetryOptOut, true)
      assert.equal(order[0], 'setEnabled:false', `opt-out must run before role switch writeConfig: ${JSON.stringify(order)}`)
      assert.ok(order.some((e) => e.startsWith('writeConfig:{"role":"peer"}')))
      tc.stop()
    } finally {
      await ipcHandle.close()
      fs.rmSync(dir, { recursive: true, force: true })
    }
  }
})

test('R2 P1 #8c: interactive host setup emits role_picked immediately before ingress start fails, then setup_completed(fail)', async () => {
  const { client, clientRoutes, configWriter } = await loadTelemetry()
  const ipcServerMod = await import(libUrl('cli/ipc-server.js'))
  const mainMod = await import(libUrl('cli/main.js'))

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zrtel-8c-'))
  const stateFile = path.join(dir, 'zen-remote-state.json')
  const rowConfig = { role: 'host' }
  const posted = []
  const ipcLog = []
  const tc = client.createTelemetryClient({
    stateFile,
    env: {},
    officialOrigin: 'https://pairing.example.com',
    getEnabled: () => configWriter.writeCliConfig({ dshHome: dir, row: rowConfig, env: {} }).values.telemetryEnabled,
    setEnabled: (enabled) => configWriter.writeCliConfig({ dshHome: dir, row: rowConfig, env: {}, set: { telemetryEnabled: enabled } }).ok,
    getSnapshot: () => sampleSnapshot({ role: 'host', gatewayKind: 'self_hosted', ingressMode: 'caddy' }),
    fetchImpl: async (_url, init) => {
      posted.push(JSON.parse(init.body))
      return new Response('{}', { status: 202 })
    },
  })
  tc.start()

  const handler = clientRoutes.createClientHandler({
    admit: () => ({ peer: {} }),
    getRowConfig: () => rowConfig,
    remoteStatusOnly: true,
    telemetry: tc,
  })
  const jsonResp = (res, status, body) => {
    const buf = Buffer.from(JSON.stringify(body))
    res.writeHead(status, { 'content-type': 'application/json', 'content-length': String(buf.length) })
    res.end(buf)
  }
  const ipcHandle = await ipcServerMod.createCliIpcServer({
    dshHome: dir,
    delegate: {
      role: () => 'host',
      serverName: () => 'caddy-fail-box',
      profileName: () => undefined,
      pluginVersion: () => '3.0.2',
      writeConfig: ({ set, unset }) => configWriter.writeCliConfig({ dshHome: dir, row: rowConfig, env: {}, set, unset }),
      clientHandler: async (req, res) => {
        const u = String(req.url).split('?')[0]
        if (u === clientRoutes.CLIENT_TELEMETRY_STEP_ROUTE && req.method === 'POST') {
          const chunks = []
          for await (const c of req) chunks.push(c)
          const raw = Buffer.concat(chunks).toString('utf8')
          const body = raw ? JSON.parse(raw) : {}
          ipcLog.push({ route: u, stage: body.stage, outcome: body.outcome, path: body.path, kind: body.kind })
          const fakeReq = Object.assign(new (require('node:events').EventEmitter)(), {
            method: req.method,
            url: req.url,
            headers: req.headers,
            socket: req.socket,
            [Symbol.asyncIterator]: async function* () { yield Buffer.from(raw) },
          })
          void handler(fakeReq, res)
          return
        }
        void handler(req, res)
      },
      adminHandler: (_req, res) => jsonResp(res, 200, { ok: true }),
      wizardHandler: async (req, res) => {
        const u = String(req.url).split('?')[0]
        for await (const _c of req) {}
        if (u === '/_dsh/zen-remote/admin/wizard/status') {
          jsonResp(res, 200, { ok: true, mode: 'off', domain: '', httpsPort: 443, publicUrl: '', cfTokenConfigured: false, gatewayActualPort: 3088 })
          return
        }
        if (u === '/_dsh/zen-remote/admin/wizard/cf-token') {
          jsonResp(res, 200, { ok: true, configured: true })
          return
        }
        if (u === '/_dsh/zen-remote/admin/wizard/caddy/start') {
          ipcLog.push({ route: u })
          jsonResp(res, 500, { ok: false, error: { code: 'caddy-start-failed' } })
          return
        }
        jsonResp(res, 200, { ok: true })
      },
    },
  })

  try {
    const code = await mainMod.runCli(['setup', '--lang', 'en'], {
      dshHome: dir,
      isTty: true,
      stdout: { isTTY: true, write: () => {} },
      packageVersion: '3.0.2',
      prompter: {
        selectOne: async (question, choices) => {
          if (/role/i.test(question)) return 0
          if (/ingress/i.test(question)) return choices.findIndex((c) => /caddy/i.test(c))
          return 0
        },
        selectMulti: async () => ({ indices: [0], customNames: [] }),
        inputText: async (question) => (/domain/i.test(question) ? 'tea.example.com' : ''),
        inputSecret: async () => 'cf-tok',
        confirm: async () => false,
        close() {},
      },
    })
    assert.equal(code, 1, 'failed caddy start must exit 1')
    const pickedIdx = ipcLog.findIndex((e) => e.stage === 'role_picked')
    const startIdx = ipcLog.findIndex((e) => e.route === '/_dsh/zen-remote/admin/wizard/caddy/start')
    const completedIdx = ipcLog.findIndex((e) => e.stage === 'setup_completed')
    assert.ok(pickedIdx !== -1 && startIdx !== -1 && completedIdx !== -1, `missing steps in ${JSON.stringify(ipcLog)}`)
    assert.ok(pickedIdx < startIdx, `role_picked must fire BEFORE caddy/start: ${JSON.stringify(ipcLog)}`)
    assert.ok(startIdx < completedIdx, `setup_completed must fire AFTER caddy/start: ${JSON.stringify(ipcLog)}`)
    assert.equal(ipcLog[pickedIdx].path, 'caddy')
    assert.equal(ipcLog[completedIdx].path, 'caddy')
    assert.equal(ipcLog[completedIdx].outcome, 'fail')

    await tc.flush()
    const steps = posted.flatMap((b) => b.events).filter((e) => e.type === 'setup_step')
    assert.equal(steps.filter((s) => s.stage === 'role_picked').length, 1)
    assert.equal(steps.find((s) => s.stage === 'setup_completed')?.outcome, 'fail')
    tc.stop()
  } finally {
    await ipcHandle.close()
    fs.rmSync(dir, { recursive: true, force: true })
  }

  // Also verify interactive peer setup emits role_picked(official_oauth) BEFORE pairing network call
  {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zrtel-8cp-'))
    const stateFile = path.join(dir, 'zen-remote-state.json')
    const rowConfig = { role: 'peer' }
    const ipcLog = []
    const tc = client.createTelemetryClient({
      stateFile,
      env: {},
      officialOrigin: 'https://pairing.example.com',
      getEnabled: () => configWriter.writeCliConfig({ dshHome: dir, row: rowConfig, env: {} }).values.telemetryEnabled,
      setEnabled: (enabled) => configWriter.writeCliConfig({ dshHome: dir, row: rowConfig, env: {}, set: { telemetryEnabled: enabled } }).ok,
      getSnapshot: () => sampleSnapshot({ role: 'peer', gatewayKind: 'official', ingressMode: 'off' }),
    })
    tc.start()
    const handler = clientRoutes.createClientHandler({
      admit: () => ({ peer: {} }),
      getRowConfig: () => rowConfig,
      remoteStatusOnly: true,
      telemetry: tc,
    })
    const jsonResp = (res, status, body) => {
      const buf = Buffer.from(JSON.stringify(body))
      res.writeHead(status, { 'content-type': 'application/json', 'content-length': String(buf.length) })
      res.end(buf)
    }
    const ipcHandle = await ipcServerMod.createCliIpcServer({
      dshHome: dir,
      delegate: {
        role: () => 'peer',
        serverName: () => 'peer-fail-box',
        profileName: () => undefined,
        pluginVersion: () => '3.0.2',
        writeConfig: () => ({ ok: true, values: {} }),
        clientHandler: async (req, res) => {
          const u = String(req.url).split('?')[0]
          if (u === '/_dsh/zen-remote/client/peer/status') {
            jsonResp(res, 200, { configured: false, nodeId: 'aabbccdd', gatewayState: 'idle', maxPeers: 8, maxServers: 8, mountedCount: 0, limitReached: false, peers: [] })
            return
          }
          if (u === '/_dsh/zen-remote/client/peer/pairing') {
            ipcLog.push({ route: u })
            jsonResp(res, 503, { ok: false, error: { code: 'pairing-unavailable' } })
            return
          }
          if (u === clientRoutes.CLIENT_TELEMETRY_STEP_ROUTE && req.method === 'POST') {
            const chunks = []
            for await (const c of req) chunks.push(c)
            const raw = Buffer.concat(chunks).toString('utf8')
            const body = raw ? JSON.parse(raw) : {}
            ipcLog.push({ route: u, stage: body.stage, outcome: body.outcome, path: body.path, kind: body.kind })
            const fakeReq = Object.assign(new (require('node:events').EventEmitter)(), {
              method: req.method,
              url: req.url,
              headers: req.headers,
              socket: req.socket,
              [Symbol.asyncIterator]: async function* () { yield Buffer.from(raw) },
            })
            void handler(fakeReq, res)
            return
          }
          void handler(req, res)
        },
        adminHandler: (_req, res) => jsonResp(res, 200, { ok: true }),
        wizardHandler: (_req, res) => jsonResp(res, 200, { ok: true, mode: 'off' }),
      },
    })
    try {
      const code = await mainMod.runCli(['setup', '--role', 'peer', '--lang', 'en'], {
        dshHome: dir,
        isTty: true,
        stdout: { isTTY: true, write: () => {} },
        packageVersion: '3.0.2',
        prompter: {
          selectOne: async (question) => {
            if (/choose how to join|join/i.test(question)) return 0 // Official OAuth
            return 1 // device mode
          },
          selectMulti: async () => ({ indices: [0], customNames: [] }),
          inputText: async () => '',
          confirm: async () => false,
          close() {},
        },
      })
      assert.equal(code, 1)
      const pickedIdx = ipcLog.findIndex((e) => e.stage === 'role_picked')
      const pairIdx = ipcLog.findIndex((e) => e.route === '/_dsh/zen-remote/client/peer/pairing')
      const completedIdx = ipcLog.findIndex((e) => e.stage === 'setup_completed')
      assert.ok(pickedIdx !== -1 && pairIdx !== -1 && completedIdx !== -1, `missing steps in ${JSON.stringify(ipcLog)}`)
      assert.ok(pickedIdx < pairIdx, `role_picked must fire BEFORE peer/pairing: ${JSON.stringify(ipcLog)}`)
      assert.ok(pairIdx < completedIdx, `setup_completed must fire AFTER peer/pairing: ${JSON.stringify(ipcLog)}`)
      assert.equal(ipcLog[pickedIdx].path, 'official_oauth')
      assert.equal(ipcLog[completedIdx].path, 'official_oauth')
      assert.equal(ipcLog[completedIdx].outcome, 'fail')
      tc.stop()
    } finally {
      await ipcHandle.close()
      fs.rmSync(dir, { recursive: true, force: true })
    }
  }

  // Also verify client setup emits role_picked(desktop_pair) BEFORE client/claim network call
  {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zrtel-8cc-'))
    const stateFile = path.join(dir, 'zen-remote-state.json')
    const rowConfig = { role: 'client' }
    const ipcLog = []
    const tc = client.createTelemetryClient({
      stateFile,
      env: {},
      officialOrigin: 'https://pairing.example.com',
      getEnabled: () => configWriter.writeCliConfig({ dshHome: dir, row: rowConfig, env: {} }).values.telemetryEnabled,
      setEnabled: (enabled) => configWriter.writeCliConfig({ dshHome: dir, row: rowConfig, env: {}, set: { telemetryEnabled: enabled } }).ok,
      getSnapshot: () => sampleSnapshot({ role: 'client', gatewayKind: 'none', ingressMode: 'off' }),
    })
    tc.start()
    const handler = clientRoutes.createClientHandler({
      admit: () => ({ peer: {} }),
      getRowConfig: () => rowConfig,
      remoteStatusOnly: true,
      telemetry: tc,
    })
    const jsonResp = (res, status, body) => {
      const buf = Buffer.from(JSON.stringify(body))
      res.writeHead(status, { 'content-type': 'application/json', 'content-length': String(buf.length) })
      res.end(buf)
    }
    const ipcHandle = await ipcServerMod.createCliIpcServer({
      dshHome: dir,
      delegate: {
        role: () => 'client',
        serverName: () => 'client-fail-box',
        profileName: () => undefined,
        pluginVersion: () => '3.0.2',
        writeConfig: () => ({ ok: true, values: {} }),
        clientHandler: async (req, res) => {
          const u = String(req.url).split('?')[0]
          if (u === '/_dsh/zen-remote/client/status') {
            jsonResp(res, 200, { ok: true, state: 'unpaired', maxServers: 8, servers: [] })
            return
          }
          if (u === '/_dsh/zen-remote/client/claim') {
            ipcLog.push({ route: u })
            jsonResp(res, 500, { ok: false, error: { code: 'claim-rejected' } })
            return
          }
          if (u === clientRoutes.CLIENT_TELEMETRY_STEP_ROUTE && req.method === 'POST') {
            const chunks = []
            for await (const c of req) chunks.push(c)
            const raw = Buffer.concat(chunks).toString('utf8')
            const body = raw ? JSON.parse(raw) : {}
            ipcLog.push({ route: u, stage: body.stage, outcome: body.outcome, path: body.path, kind: body.kind })
            const fakeReq = Object.assign(new (require('node:events').EventEmitter)(), {
              method: req.method,
              url: req.url,
              headers: req.headers,
              socket: req.socket,
              [Symbol.asyncIterator]: async function* () { yield Buffer.from(raw) },
            })
            void handler(fakeReq, res)
            return
          }
          void handler(req, res)
        },
        adminHandler: (_req, res) => jsonResp(res, 200, { ok: true }),
        wizardHandler: (_req, res) => jsonResp(res, 200, { ok: true, mode: 'off' }),
      },
    })
    try {
      const code = await mainMod.runCli(
        ['setup', '--role', 'client', '--host-url', 'http://127.0.0.1:3088', '--code', '12345678', '--yes', '--lang', 'en'],
        { dshHome: dir, isTty: false, stdout: { write: () => {} }, packageVersion: '3.0.2' },
      )
      assert.equal(code, 1)
      const pickedIdx = ipcLog.findIndex((e) => e.stage === 'role_picked')
      const claimIdx = ipcLog.findIndex((e) => e.route === '/_dsh/zen-remote/client/claim')
      const completedIdx = ipcLog.findIndex((e) => e.stage === 'setup_completed')
      assert.ok(pickedIdx !== -1 && claimIdx !== -1 && completedIdx !== -1, `missing steps in ${JSON.stringify(ipcLog)}`)
      assert.ok(pickedIdx < claimIdx, `role_picked must fire BEFORE client/claim: ${JSON.stringify(ipcLog)}`)
      assert.ok(claimIdx < completedIdx, `setup_completed must fire AFTER client/claim: ${JSON.stringify(ipcLog)}`)
      assert.equal(ipcLog[pickedIdx].path, 'desktop_pair')
      assert.equal(ipcLog[completedIdx].path, 'desktop_pair')
      assert.equal(ipcLog[completedIdx].outcome, 'fail')
      tc.stop()
    } finally {
      await ipcHandle.close()
      fs.rmSync(dir, { recursive: true, force: true })
    }
  }
})

test('R2 P1 #6: heartbeat persists telemetryLastHeartbeatDay BEFORE enqueuing/sending; read-only dir prevents outbound spam', { skip: process.platform === 'win32' || process.getuid?.() === 0 }, async () => {
  const { client, stateStore } = await loadTelemetry()
  const { dir, stateFile } = makeTempState('zr-tele-ro-')
  const fake = makeFakeClock(Date.parse('2026-12-10T10:00:00Z'))
  let outboundCalls = 0
  try {
    stateStore.ensureTelemetrySalt(stateFile)
    stateStore.markTelemetryPrompted(stateFile, true)

    fs.chmodSync(dir, 0o555)
    const tcUnwritable = client.createTelemetryClient({
      stateFile,
      env: {},
      officialOrigin: 'https://pairing.example.com',
      getEnabled: () => true,
      getSnapshot: () => sampleSnapshot(),
      fetchImpl: async () => {
        outboundCalls += 1
        return new Response('{}', { status: 202 })
      },
      clock: fake.clock,
    })
    tcUnwritable.start()
    await tcUnwritable.flush({ forceHeartbeatCheck: true })
    await tcUnwritable.flush({ forceHeartbeatCheck: true })
    assert.equal(outboundCalls, 0, 'failed state write must prevent heartbeat enqueue and outbound send')
    assert.equal(tcUnwritable.preview().pendingCount, 0)
    tcUnwritable.stop()

    fs.chmodSync(dir, 0o755)
    const tcWritable1 = client.createTelemetryClient({
      stateFile,
      env: {},
      officialOrigin: 'https://pairing.example.com',
      getEnabled: () => true,
      getSnapshot: () => sampleSnapshot(),
      fetchImpl: async () => {
        outboundCalls += 1
        return new Response('{}', { status: 202 })
      },
      clock: fake.clock,
    })
    tcWritable1.start()
    await tcWritable1.flush({ forceHeartbeatCheck: true })
    tcWritable1.stop()

    const tcWritable2 = client.createTelemetryClient({
      stateFile,
      env: {},
      officialOrigin: 'https://pairing.example.com',
      getEnabled: () => true,
      getSnapshot: () => sampleSnapshot(),
      fetchImpl: async () => {
        outboundCalls += 1
        return new Response('{}', { status: 202 })
      },
      clock: fake.clock,
    })
    tcWritable2.start()
    await tcWritable2.flush({ forceHeartbeatCheck: true })
    tcWritable2.stop()

    assert.equal(outboundCalls, 1, 'same-UTC-day restart must emit at most 1 total heartbeat after write succeeds')
  } finally {
    try { fs.chmodSync(dir, 0o755) } catch {}
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('R2 P1 #12 & counter coalescing: rapid increments coalesce to 1 write, stop() flushes, 999 cap writes 0, and host UPLOAD_ROUTE does not increment remoteUploads', async () => {
  const { client, stateStore } = await loadTelemetry()
  const { dir, stateFile } = makeTempState('zr-tele-coalesce-')
  const realRenameSync = fs.renameSync
  let stateWrites = 0
  try {
    stateStore.markTelemetryPrompted(stateFile, true)
    fs.renameSync = function patchedRename(src, dst) {
      if (dst === stateFile) stateWrites += 1
      return realRenameSync(src, dst)
    }
    syncBuiltinESMExports()

    const fake = makeFakeClock(Date.parse('2026-12-10T10:00:00Z'))
    const tc = client.createTelemetryClient({
      stateFile,
      env: {},
      officialOrigin: 'https://pairing.example.com',
      getEnabled: () => true,
      getSnapshot: () => sampleSnapshot(),
      clock: fake.clock,
      counterPersistDelayMs: 5_000,
    })

    for (let i = 0; i < 20; i += 1) {
      tc.incrementCounter('pushesSent', 1)
    }
    assert.equal(stateWrites, 0, '20 rapid increments must trigger 0 synchronous disk writes')
    assert.equal(fake.activeTimerCount(), 1, '20 rapid increments must coalesce into 1 timer')

    await fake.advanceBy(5_000)
    assert.equal(stateWrites, 1, 'timer fire triggers 1 coalesced write')
    assert.equal(stateStore.readTelemetryState(stateFile).telemetryDailyCounters?.pushesSent, 20)

    // Further increments flushed on normal stop() and preserved on rebuild
    tc.incrementCounter('pushesSent', 5)
    assert.equal(stateWrites, 1)
    tc.stop()
    assert.equal(stateWrites, 2, 'stop() must flush dirty counters once')
    assert.equal(stateStore.readTelemetryState(stateFile).telemetryDailyCounters?.pushesSent, 25)

    const tc2 = client.createTelemetryClient({
      stateFile,
      env: {},
      officialOrigin: 'https://pairing.example.com',
      getEnabled: () => true,
      getSnapshot: () => sampleSnapshot(),
      clock: fake.clock,
      counterPersistDelayMs: 5_000,
    })
    assert.equal(tc2.preview().nextSampleBatch?.events[0]?.dailyCounters.pushesSent, 25)

    // Saturate to 999 and verify 0 further writes or timers above cap
    tc2.incrementCounter('pushesSent', 974)
    await fake.advanceBy(5_000)
    assert.equal(stateStore.readTelemetryState(stateFile).telemetryDailyCounters?.pushesSent, 999)
    const writesAtCap = stateWrites
    const timersBeforeCap = fake.activeTimerCount()
    for (let i = 0; i < 10; i += 1) {
      tc2.incrementCounter('pushesSent', 1)
    }
    assert.equal(stateWrites, writesAtCap, 'increments at 999 cap must trigger 0 writes')
    assert.equal(fake.activeTimerCount(), timersBeforeCap, 'increments at 999 cap must schedule 0 timers')
    // Coalesce observeGatewayDevices mobileVisits increments too
    tc2.observeGatewayDevices([{ id: 'phone-1', role: 'web', lastSeen: 100 }]) // seed
    tc2.observeGatewayDevices([{ id: 'phone-1', role: 'web', lastSeen: 200 }, { id: 'phone-2', role: 'web', lastSeen: 200 }])
    assert.equal(stateWrites, writesAtCap, 'observeGatewayDevices must coalesce writes')
    await fake.advanceBy(5_000)
    assert.equal(stateWrites, writesAtCap + 1)
    assert.equal(stateStore.readTelemetryState(stateFile).telemetryDailyCounters?.mobileVisits, 2)

    tc2.stop()
    assert.equal(stateWrites, writesAtCap + 1, 'stop() after flush triggers 0 extra writes')
  } finally {
    fs.renameSync = realRenameSync
    syncBuiltinESMExports()
    fs.rmSync(dir, { recursive: true, force: true })
  }

  // Host receiver UPLOAD_ROUTE upload must NOT increment remoteUploads
  const indexMod = await import(libUrl('index.js'))
  const { clientRoutes } = await loadTelemetry()
  const hostDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zrtel-up-'))
  const workspaceDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zr-tele-ws-'))
  const prevHome = process.env.DSH_HOME
  const prevZrTelemetry = process.env.ZR_TELEMETRY
  const prevNodeTestContext = process.env.NODE_TEST_CONTEXT
  const savedFetch = globalThis.fetch
  const disposers = []
  try {
    process.env.DSH_HOME = hostDir
    delete process.env.ZR_TELEMETRY
    delete process.env.NODE_TEST_CONTEXT
    globalThis.fetch = async (url, init) => {
      if (String(url).endsWith('/api/v1/telemetry/events')) {
        return new Response('{}', { status: 202 })
      }
      return await savedFetch(url, init)
    }
    const hostStateFile = path.join(hostDir, 'zen-remote-state.json')
    stateStore.markTelemetryPrompted(hostStateFile, true)
    const routes = []
    const services = {
      logger: { warn() {} },
      webServer: { register: (route) => { routes.push(route); return () => {} } },
      sessions: { get: (id) => (id === 's1' ? { header: { cwd: workspaceDir } } : undefined) },
      sessionQuery: {},
      connection: { admit: () => ({ peer: {} }) },
    }
    const ctx = {
      plugin() {},
      on() { return () => {} },
      logger: { warn() {} },
      reflect: { get: (name) => services[name] },
      effect(fn) {
        const stop = fn()
        if (typeof stop === 'function') disposers.push(stop)
      },
      inject(deps, cb) {
        if (!deps.every((d) => services[d] !== undefined)) return
        cb({
          ...services,
          get: (name) => services[name],
          reflect: { get: (name) => services[name] },
          inject: ctx.inject,
          effect: ctx.effect,
        })
      },
    }
    indexMod.apply(ctx, { role: 'host' })

    const uploadRoute = routes.find((r) => r.path === indexMod.UPLOAD_ROUTE)
    const clientRoute = routes.find((r) => r.path === '/_dsh/zen-remote/client')
    assert.ok(uploadRoute && clientRoute, 'host apply must mount upload and client routes')

    const server = http.createServer((req, res) => {
      const u = String(req.url).split('?')[0]
      if (u === indexMod.UPLOAD_ROUTE) {
        void uploadRoute.handler(req, res)
        return
      }
      if (u.startsWith('/_dsh/zen-remote/client')) {
        void clientRoute.handler(req, res)
        return
      }
      res.writeHead(404)
      res.end('{}')
    })
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
    const port = server.address().port
    try {
      const upRes = await httpRequest(port, {
        method: 'POST',
        route: `${indexMod.UPLOAD_ROUTE}?session=s1&name=a.txt`,
        headers: { host: `127.0.0.1:${port}`, origin: `http://127.0.0.1:${port}` },
        body: 'hello',
      })
      assert.equal(upRes.status, 201)

      const prevRes = await httpRequest(port, {
        method: 'GET',
        route: clientRoutes.CLIENT_TELEMETRY_PREVIEW_ROUTE,
      })
      assert.equal(prevRes.status, 200)
      const prevBody = JSON.parse(prevRes.body)
      assert.equal(prevBody.nextSampleBatch.events[0].dailyCounters.remoteUploads, 0)
    } finally {
      await new Promise((resolve) => server.close(resolve))
    }
  } finally {
    while (disposers.length > 0) {
      try { disposers.pop()() } catch {}
    }
    globalThis.fetch = savedFetch
    if (prevHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = prevHome
    if (prevZrTelemetry === undefined) delete process.env.ZR_TELEMETRY
    else process.env.ZR_TELEMETRY = prevZrTelemetry
    if (prevNodeTestContext === undefined) delete process.env.NODE_TEST_CONTEXT
    else process.env.NODE_TEST_CONTEXT = prevNodeTestContext
    fs.rmSync(hostDir, { recursive: true, force: true })
    fs.rmSync(workspaceDir, { recursive: true, force: true })
  }
})

test('CLI setup preserves opt-out until explicitly re-enabled in zh/en', async () => {
  const { client, clientRoutes, stateStore, cliI18n, configWriter } = await loadTelemetry()
  const ipcServerMod = await import(libUrl('cli/ipc-server.js'))
  const mainMod = await import(libUrl('cli/main.js'))

  // A direct enable leaves notice history intact and allows transmission.
  {
    const { dir, stateFile } = makeTempState('zr-tele-nodisc-')
    try {
      let outbound = 0
      const tc = client.createTelemetryClient({
        stateFile,
        env: {},
        officialOrigin: 'https://pairing.example.com',
        getEnabled: () => true,
        getSnapshot: () => sampleSnapshot(),
        fetchImpl: async () => {
          outbound += 1
          return new Response('{}', { status: 202 })
        },
      })
      tc.start()
      const res = await tc.ack({ enabled: true })
      assert.equal(res.prompted, false)
      assert.equal(stateStore.readTelemetryState(stateFile).telemetryPrompted, false)
      await tc.flush({ forceHeartbeatCheck: true })
      assert.equal(outbound, 1, 'prompt history must not pause an enabled client')
      tc.stop()
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  }

  for (const lang of ['zh', 'en']) {
    const t = cliI18n.createTranslator(lang)
    const expectedDisclosure = t('setup.telemetry.disclosure')

    for (const sequence of ['off-then-telemetry-on', 'off-then-setup-on', 'setup-off-then-setup-on']) {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zrtel-r3-p02-'))
      const stateFile = path.join(dir, 'zen-remote-state.json')
      const rowConfig = { role: 'host' }
      const timeline = []
      let postedCount = 0
      const tc = client.createTelemetryClient({
        stateFile,
        env: {},
        officialOrigin: 'https://pairing.example.com',
        getEnabled: () => configWriter.writeCliConfig({ dshHome: dir, row: rowConfig, env: {} }).values.telemetryEnabled,
        setEnabled: (enabled) => configWriter.writeCliConfig({ dshHome: dir, row: rowConfig, env: {}, set: { telemetryEnabled: enabled } }).ok,
        getSnapshot: () => sampleSnapshot({ role: 'host', gatewayKind: 'none', ingressMode: 'off' }),
        fetchImpl: async () => {
          postedCount += 1
          timeline.push('outbound_fetch')
          return new Response('{}', { status: 202 })
        },
        initialHeartbeatDelayMs: 5_000,
      })
      tc.start()

      const handler = clientRoutes.createClientHandler({
        admit: () => ({ peer: {} }),
        getRowConfig: () => rowConfig,
        remoteStatusOnly: true,
        telemetry: tc,
      })
      const jsonResp = (res, status, body) => {
        const buf = Buffer.from(JSON.stringify(body))
        res.writeHead(status, { 'content-type': 'application/json', 'content-length': String(buf.length) })
        res.end(buf)
      }
      const ipcHandle = await ipcServerMod.createCliIpcServer({
        dshHome: dir,
        delegate: {
          role: () => 'host',
          serverName: () => 'r3-p02-box',
          profileName: () => undefined,
          pluginVersion: () => '3.0.2',
          writeConfig: ({ set, unset }) => configWriter.writeCliConfig({ dshHome: dir, row: rowConfig, env: {}, set, unset }),
          clientHandler: (req, res) => {
            const u = String(req.url).split('?')[0]
            if (u === clientRoutes.CLIENT_TELEMETRY_ACK_ROUTE) {
              timeline.push('post_ack')
            }
            void handler(req, res)
          },
          adminHandler: (_req, res) => jsonResp(res, 200, { ok: true, gatewayReachable: true, gateway: { state: 'running', port: 3088, devices: [] }, config: { values: { port: 3088 }, sources: {} } }),
          wizardHandler: async (req, res) => {
            const u = String(req.url).split('?')[0]
            for await (const _c of req) {}
            if (u === '/_dsh/zen-remote/admin/wizard/status') {
              jsonResp(res, 200, { ok: true, mode: 'lan', domain: '', httpsPort: 443, publicUrl: 'http://127.0.0.1:3088', gatewayActualPort: 3088, lanAddress: '127.0.0.1' })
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
            jsonResp(res, 200, { ok: true })
          },
        },
      })

      try {
        // Step 1: Opt out on fresh install without disclosure
        const offArgv = sequence === 'setup-off-then-setup-on'
          ? ['setup', '--role', 'host', '--ingress', 'lan', '--telemetry', 'off', '--no-wait', '--yes', '--lang', lang]
          : ['telemetry', 'off', '--lang', lang]
        const offOut = []
        const offCode = await mainMod.runCli(offArgv, {
          dshHome: dir,
          isTty: false,
          stdout: { write: (s) => offOut.push(s) },
          packageVersion: '3.0.2',
        })
        assert.equal(offCode, 0, `${sequence} (${lang}) off failed: ${offOut.join('')}`)
        assert.equal(stateStore.readTelemetryState(stateFile).telemetryPrompted, false, `${sequence} (${lang}): off must keep prompted=false`)
        assert.equal(stateStore.readTelemetryState(stateFile).telemetryOptOut, true)
        assert.equal(tc.preview().optedOut, true)
        assert.equal(tc.preview().enabled, false)
        assert.equal(tc.preview().effectiveEnabled, false)
        assert.equal(postedCount, 0)

        // Status after telemetry off must show disabled rather than unprompted
        const statusOut = []
        const statusCode = await mainMod.runCli(['telemetry', 'status', '--lang', lang], {
          dshHome: dir,
          isTty: false,
          stdout: { write: (s) => statusOut.push(s) },
          packageVersion: '3.0.2',
        })
        assert.equal(statusCode, 0)
        assert.equal(statusOut.join('').includes(t('status.telemetry.disabled')), true)

        if (sequence === 'setup-off-then-setup-on') {
          timeline.length = 0
          const output = []
          const code = await mainMod.runCli(['setup', '--lang', lang, '--no-wait'], {
            dshHome: dir,
            isTty: true,
            stdout: { isTTY: true, write: (s) => output.push(s) },
            packageVersion: '3.0.2',
            prompter: {
              selectOne: async () => 0,
              selectMulti: async () => ({ indices: [0], customNames: [] }),
              inputText: async () => '',
              confirm: async (question) => {
                assert.doesNotMatch(question, /匿名诊断|anonymous diagnostics/i)
                return false
              },
              close() {},
            },
          })
          assert.equal(code, 0)
          await tc.flush({ forceHeartbeatCheck: true })
          assert.doesNotMatch(output.join(''), /匿名诊断|anonymous diagnostics|legal\/privacy/i)
          assert.deepEqual(timeline, [], 'ordinary setup must not write preferences or send diagnostics after opt-out')
          assert.equal(stateStore.readTelemetryState(stateFile).telemetryOptOut, true)
          assert.equal(tc.preview().effectiveEnabled, false)
        }

        // An explicit on flag can re-enable diagnostics without accepting a notice.
        timeline.length = 0
        const onOut = []
        const onArgv = sequence === 'off-then-telemetry-on'
          ? ['telemetry', 'on', '--lang', lang]
          : ['setup', '--role', 'host', '--ingress', 'lan', '--telemetry', 'on', '--no-wait', '--yes', '--lang', lang]
        const onCode = await mainMod.runCli(onArgv, {
          dshHome: dir,
          isTty: false,
          stdout: {
            write: (s) => {
              onOut.push(s)
              if (s.includes(expectedDisclosure)) timeline.push('disclosure_stdout')
            },
          },
          packageVersion: '3.0.2',
        })
        assert.equal(onCode, 0, `${sequence} (${lang}) on failed: ${onOut.join('')}`)
        await tc.flush({ forceHeartbeatCheck: true })

        const standalone = sequence === 'off-then-telemetry-on'
        const discIdx = timeline.indexOf('disclosure_stdout')
        const ackIdx = timeline.indexOf('post_ack')
        const fetchIdx = timeline.indexOf('outbound_fetch')
        if (standalone) assert.ok(discIdx >= 0 && discIdx < ackIdx)
        else assert.equal(discIdx, -1)
        assert.ok(ackIdx >= 0 && ackIdx < fetchIdx)
        assert.equal(stateStore.readTelemetryState(stateFile).telemetryPrompted, standalone)
        assert.equal(stateStore.readTelemetryState(stateFile).telemetryOptOut, false)
        assert.equal(tc.preview().optedOut, false)
        assert.equal(tc.preview().effectiveEnabled, true)
        assert.ok(postedCount >= 1)
        tc.stop()
      } finally {
        await ipcHandle.close()
        fs.rmSync(dir, { recursive: true, force: true })
      }
    }

  }
})

test('R3 P0 #1: real host-wired opt-out survives row revision conflict across restart and re-enables cleanly', async () => {
  const { clientRoutes, stateStore } = await loadTelemetry()
  const indexMod = await import(libUrl('index.js'))
  const hostDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zrtel-r3-host-'))
  const stateFile = path.join(hostDir, 'zen-remote-state.json')
  const savedFetch = globalThis.fetch
  const outboundCalls = []

  const mountHost = async (rowTelemetryGetter) => {
    const routes = []
    const disposers = []
    const services = {
      logger: { warn() {} },
      webServer: { register: (route) => { routes.push(route); return () => {} } },
      sessions: { get: () => undefined },
      sessionQuery: {},
      connection: { admit: () => ({ peer: {} }) },
    }
    const ctx = {
      plugin() {},
      on() { return () => {} },
      logger: { warn() {} },
      reflect: { get: (name) => services[name] },
      effect(fn) {
        const stop = fn()
        if (typeof stop === 'function') disposers.push(stop)
      },
      inject(deps, cb) {
        if (!deps.every((d) => services[d] !== undefined)) return
        cb({
          ...services,
          get: (name) => services[name],
          reflect: { get: (name) => services[name] },
          inject: ctx.inject,
          effect: ctx.effect,
        })
      },
    }
    const rowConfig = { role: 'host' }
    Object.defineProperty(rowConfig, 'telemetryEnabled', {
      enumerable: true,
      configurable: true,
      get: rowTelemetryGetter,
    })
    indexMod.apply(ctx, rowConfig)
    const clientRoute = routes.find((r) => r.path === '/_dsh/zen-remote/client')
    assert.ok(clientRoute, 'host apply must mount client route')
    const server = http.createServer((req, res) => {
      const u = String(req.url).split('?')[0]
      if (u.startsWith('/_dsh/zen-remote/client')) {
        void clientRoute.handler(req, res)
        return
      }
      res.writeHead(404)
      res.end('{}')
    })
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
    return {
      port: server.address().port,
      close: async () => {
        await new Promise((resolve) => server.close(resolve))
        while (disposers.length > 0) {
          try { disposers.pop()() } catch {}
        }
      },
    }
  }

  const prevHome = process.env.DSH_HOME
  const prevZrTelemetry = process.env.ZR_TELEMETRY
  const prevNodeTestContext = process.env.NODE_TEST_CONTEXT
  try {
    process.env.DSH_HOME = hostDir
    delete process.env.ZR_TELEMETRY
    delete process.env.NODE_TEST_CONTEXT
    stateStore.markTelemetryPrompted(stateFile, true)
    stateStore.ensureTelemetrySalt(stateFile)
    globalThis.fetch = async (url, init) => {
      if (String(url).endsWith('/api/v1/telemetry/events')) {
        outboundCalls.push(JSON.parse(String(init?.body ?? '{}')))
        return new Response('{}', { status: 202 })
      }
      return await savedFetch(url, init)
    }

    // Row config remains stuck at true (simulating failed saveRowFields/writeField due to revision conflict)
    let rowTelemetryEnabled = true
    const host1 = await mountHost(() => rowTelemetryEnabled)
    try {
      const ackOff = await httpRequest(host1.port, {
        method: 'POST',
        route: clientRoutes.CLIENT_TELEMETRY_ACK_ROUTE,
        headers: { host: `127.0.0.1:${host1.port}`, origin: `http://127.0.0.1:${host1.port}` },
        body: { enabled: false, persist: true },
      })
      assert.equal(ackOff.status, 200)
      const ackOffBody = JSON.parse(ackOff.body)
      assert.equal(ackOffBody.effectiveEnabled, false)
      assert.equal(ackOffBody.enabled, false)
      assert.equal(ackOffBody.optedOut, true)
      assert.equal(stateStore.readTelemetryState(stateFile).telemetryOptOut, true)

      const stepWhileOff = await httpRequest(host1.port, {
        method: 'POST',
        route: clientRoutes.CLIENT_TELEMETRY_STEP_ROUTE,
        headers: { host: `127.0.0.1:${host1.port}`, origin: `http://127.0.0.1:${host1.port}` },
        body: { flowId: '0123456789abcdef', surface: 'web_wizard', path: 'lan', stage: 'role_picked', outcome: 'ok' },
      })
      assert.equal(stepWhileOff.status, 200)
      const preview1 = JSON.parse((await httpRequest(host1.port, {
        method: 'GET',
        route: clientRoutes.CLIENT_TELEMETRY_PREVIEW_ROUTE,
      })).body)
      assert.equal(preview1.effectiveEnabled, false)
      assert.equal(preview1.optedOut, true)
      assert.equal(preview1.pendingCount, 0)
      assert.equal(preview1.nextSampleBatch, null)
    } finally {
      await host1.close()
    }

    // Remove lan-gate.config.json to prove stateFile telemetryOptOut ALONE keeps telemetry off across restart even when row still reads true
    const configFilePath = path.join(hostDir, 'lan-gate.config.json')
    if (fs.existsSync(configFilePath)) fs.unlinkSync(configFilePath)

    const host2 = await mountHost(() => true)
    try {
      const preview2 = JSON.parse((await httpRequest(host2.port, {
        method: 'GET',
        route: clientRoutes.CLIENT_TELEMETRY_PREVIEW_ROUTE,
      })).body)
      assert.equal(preview2.effectiveEnabled, false)
      assert.equal(preview2.enabled, false)
      assert.equal(preview2.optedOut, true)
      assert.equal(preview2.nextSampleBatch, null)

      await httpRequest(host2.port, {
        method: 'POST',
        route: clientRoutes.CLIENT_TELEMETRY_STEP_ROUTE,
        headers: { host: `127.0.0.1:${host2.port}`, origin: `http://127.0.0.1:${host2.port}` },
        body: { flowId: 'fedcba9876543210', surface: 'web_wizard', path: 'lan', stage: 'setup_completed', outcome: 'ok' },
      })
      const previewAfterStep = JSON.parse((await httpRequest(host2.port, {
        method: 'GET',
        route: clientRoutes.CLIENT_TELEMETRY_PREVIEW_ROUTE,
      })).body)
      assert.equal(previewAfterStep.pendingCount, 0)
      assert.equal(outboundCalls.length, 0)

      // Re-enabling clears telemetryOptOut and resumes cleanly
      rowTelemetryEnabled = true
      const ackOn = await httpRequest(host2.port, {
        method: 'POST',
        route: clientRoutes.CLIENT_TELEMETRY_ACK_ROUTE,
        headers: { host: `127.0.0.1:${host2.port}`, origin: `http://127.0.0.1:${host2.port}` },
        body: { enabled: true, persist: true, disclosed: true },
      })
      assert.equal(ackOn.status, 200)
      const ackOnBody = JSON.parse(ackOn.body)
      assert.equal(ackOnBody.effectiveEnabled, true)
      assert.equal(ackOnBody.optedOut, false)
      assert.equal(stateStore.readTelemetryState(stateFile).telemetryOptOut, false)
    } finally {
      await host2.close()
    }
  } finally {
    globalThis.fetch = savedFetch
    if (prevHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = prevHome
    if (prevZrTelemetry === undefined) delete process.env.ZR_TELEMETRY
    else process.env.ZR_TELEMETRY = prevZrTelemetry
    if (prevNodeTestContext === undefined) delete process.env.NODE_TEST_CONTEXT
    else process.env.NODE_TEST_CONTEXT = prevNodeTestContext
    fs.rmSync(hostDir, { recursive: true, force: true })
  }
})

test('Unit 1B schema: TELEMETRY_ERROR_CODES includes granular plugin-bridge refusal codes', async () => {
  const { schema } = await loadTelemetry()
  for (const code of [
    'bridge_refused',
    'bridge_not_consented',
    'bridge_version_mismatch',
    'bridge_not_on_server',
    'bridge_route_denied',
    'bridge_offline',
  ]) {
    assert.ok(schema.TELEMETRY_ERROR_CODES.includes(code), `missing telemetry error code: ${code}`)
  }
})

test('Unit 1B state-transition flush: same-day role/device/visit/setup transitions flush within debounce, preserve dailyCounters, cap at 6/day, and reset on UTC rollover', async () => {
  const { client, stateStore } = await loadTelemetry()
  const { dir, stateFile } = makeTempState('zr-tele-transition-')
  try {
    stateStore.markTelemetryPrompted(stateFile, true)
    const fake = makeFakeClock(Date.parse('2026-12-10T08:00:00Z'))
    const baseFlags = { ...sampleSnapshot().flags, hasMobilePaired: false, hasDesktopClientPaired: false }
    let snapshot = sampleSnapshot({ role: 'client', gatewayKind: 'none', ingressMode: 'off', flags: baseFlags })
    const sentHeartbeats = []

    const tc = client.createTelemetryClient({
      stateFile,
      env: {},
      officialOrigin: 'https://pairing.example.com',
      getEnabled: () => true,
      getSnapshot: () => snapshot,
      fetchImpl: async (_url, init) => {
        const body = JSON.parse(String(init?.body ?? '{}'))
        for (const ev of body.events ?? []) {
          if (ev.type === 'heartbeat') sentHeartbeats.push(ev)
        }
        return new Response('{}', { status: 202 })
      },
      clock: fake.clock,
      initialHeartbeatDelayMs: 500,
      flushIntervalMs: 60_000,
      heartbeatCheckIntervalMs: 24 * 60 * 60_000,
      transitionDebounceMs: 5_000,
    })

    // Initial Day 1 boot heartbeat
    tc.start()
    await fake.advanceBy(600)
    assert.equal(sentHeartbeats.length, 1)
    assert.equal(sentHeartbeats[0].role, 'client')

    // Incremented daily counters must NOT be reset on same-day transition flushes
    tc.incrementCounter('pushesSent', 4)
    tc.incrementCounter('remoteUploads', 2)

    // Transition #1: rapid role flips coalesce into ONE transition heartbeat after 5s debounce
    snapshot = sampleSnapshot({ role: 'peer', gatewayKind: 'none', ingressMode: 'off', flags: baseFlags })
    tc.refreshConfig()
    await fake.advanceBy(2_000)
    assert.equal(sentHeartbeats.length, 1, 'debounce holds transition before 5s settles')
    snapshot = sampleSnapshot({ role: 'host', gatewayKind: 'self_hosted', ingressMode: 'external', flags: baseFlags })
    tc.refreshConfig()
    await fake.advanceBy(4_000)
    assert.equal(sentHeartbeats.length, 1, 're-armed debounce has not elapsed yet')
    await fake.advanceBy(1_500)
    assert.equal(sentHeartbeats.length, 2, 'settled role change emits same-day transition heartbeat')
    assert.equal(sentHeartbeats[1].role, 'host')
    assert.equal(sentHeartbeats[1].gatewayKind, 'self_hosted')
    assert.equal(sentHeartbeats[1].ingressMode, 'external')
    assert.equal(sentHeartbeats[1].dailyCounters.pushesSent, 4, 'same-day transition preserves pushesSent')
    assert.equal(sentHeartbeats[1].dailyCounters.remoteUploads, 2, 'same-day transition preserves remoteUploads')

    // Transition #2: initial observeGatewayDevices seed with lastSeen >= today UTC midnight
    const todaySeenMs = Date.parse('2026-12-10T09:00:00Z')
    tc.observeGatewayDevices([{ id: 'phone-seed', lastSeen: todaySeenMs }])
    await fake.advanceBy(5_500)
    assert.equal(sentHeartbeats.length, 3, 'initial seed with today lastSeen triggers transition flush')
    assert.equal(sentHeartbeats[2].flags.hasMobilePaired, true)
    assert.equal(sentHeartbeats[2].dailyCounters.pushesSent, 4)
    assert.equal(sentHeartbeats[2].dailyCounters.mobileVisits, 1, 'initial seed visit must send mobileVisits=1 matching transition key')

    // Repeat seed-level visit or >1 mobileVisits increments do NOT burn extra transitions once hasMobileVisitsToday=1
    tc.observeGatewayDevices([{ id: 'phone-seed', lastSeen: todaySeenMs + 60_000 }])
    await fake.advanceBy(5_500)
    assert.equal(sentHeartbeats.length, 3, 'visit increment when hasMobileVisitsToday already 1 does not trigger another transition')

    // Transition #3: desktop-client pairing flip false -> true
    tc.observeGatewayDevices([
      { id: 'phone-seed', lastSeen: todaySeenMs + 60_000 },
      { id: 'desk-1', role: 'desktop-client', lastSeen: todaySeenMs + 60_000 },
    ])
    await fake.advanceBy(5_500)
    assert.equal(sentHeartbeats.length, 4, 'desktop-client pairing flip triggers transition flush')
    assert.equal(sentHeartbeats[3].flags.hasDesktopClientPaired, true)

    // Transition #4: recordSetupStep({ outcome: 'ok' }) triggers when snapshot state changed
    snapshot = sampleSnapshot({ role: 'peer', gatewayKind: 'official', ingressMode: 'off', flags: baseFlags })
    tc.recordSetupStep({ flowId: 'abcdef0123456789', surface: 'web_wizard', path: 'official_oauth', stage: 'setup_completed', outcome: 'ok' })
    await fake.advanceBy(5_500)
    assert.equal(sentHeartbeats.length, 5, 'ok setup step triggers transition flush when fingerprint changed')
    assert.equal(sentHeartbeats[4].gatewayKind, 'official')

    // Transitions #5 and #6 via notifyStateChanged(); 7th same-day transition must hit daily cap (<= 6)
    snapshot = sampleSnapshot({ role: 'host', gatewayKind: 'self_hosted', ingressMode: 'caddy', flags: baseFlags })
    tc.notifyStateChanged()
    await fake.advanceBy(5_500)
    assert.equal(sentHeartbeats.length, 6)

    snapshot = sampleSnapshot({ role: 'host', gatewayKind: 'self_hosted', ingressMode: 'cloudflared', flags: baseFlags })
    tc.notifyStateChanged()
    await fake.advanceBy(5_500)
    assert.equal(sentHeartbeats.length, 7, '6th transition flush succeeds')

    snapshot = sampleSnapshot({ role: 'client', gatewayKind: 'none', ingressMode: 'off', flags: baseFlags })
    tc.notifyStateChanged()
    await fake.advanceBy(10_000)
    assert.equal(sentHeartbeats.length, 7, '7th same-day transition flush is blocked by daily cap of 6')

    // Rollover to Day 2: carries accumulated dailyCounters (pushesSent=4, remoteUploads=2, mobileVisits=2: seed+repeat), resets dailyCounters + transition cap
    fake.setNow(Date.parse('2026-12-11T00:05:00Z'))
    await tc.flush({ forceHeartbeatCheck: true })
    assert.equal(sentHeartbeats.length, 8)
    assert.equal(sentHeartbeats[7].dailyCounters.pushesSent, 4, 'Day 2 heartbeat still carries Day 1 counters')
    assert.equal(sentHeartbeats[7].dailyCounters.remoteUploads, 2)
    assert.equal(sentHeartbeats[7].dailyCounters.mobileVisits, 2)

    // After Day 2 rollover, transitions work again (and dailyCounters is now 0)
    snapshot = sampleSnapshot({ role: 'host', gatewayKind: 'self_hosted', ingressMode: 'external', flags: baseFlags })
    tc.notifyStateChanged()
    await fake.advanceBy(5_500)
    assert.equal(sentHeartbeats.length, 9, 'Day 2 resets transition cap so new transitions flush')
    assert.equal(sentHeartbeats[8].dailyCounters.pushesSent, 0)
    tc.stop()
    assert.equal(fake.activeTimerCount(), 0)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('Unit 1B observeGatewayDevices: pre-midnight seed followed by 0->1 mobileVisits triggers transition flush', async () => {
  const { client, stateStore } = await loadTelemetry()
  const { dir, stateFile } = makeTempState('zr-tele-visits-0-1-')
  try {
    stateStore.markTelemetryPrompted(stateFile, true)
    const fake = makeFakeClock(Date.parse('2026-12-10T10:00:00Z'))
    const snapshot = sampleSnapshot({
      role: 'host',
      gatewayKind: 'self_hosted',
      ingressMode: 'external',
      flags: { ...sampleSnapshot().flags, hasMobilePaired: true },
    })
    const sentHeartbeats = []

    const tc = client.createTelemetryClient({
      stateFile,
      env: {},
      officialOrigin: 'https://pairing.example.com',
      getEnabled: () => true,
      getSnapshot: () => snapshot,
      fetchImpl: async (_url, init) => {
        const body = JSON.parse(String(init?.body ?? '{}'))
        for (const ev of body.events ?? []) {
          if (ev.type === 'heartbeat') sentHeartbeats.push(ev)
        }
        return new Response('{}', { status: 202 })
      },
      clock: fake.clock,
      initialHeartbeatDelayMs: 500,
      transitionDebounceMs: 5_000,
    })

    tc.start()
    await fake.advanceBy(600)
    assert.equal(sentHeartbeats.length, 1)

    // Pre-midnight seed when flag already true -> mobileVisits=0, no new visit today
    const yesterdayMs = Date.parse('2026-12-09T23:50:00Z')
    tc.observeGatewayDevices([{ id: 'phone-1', lastSeen: yesterdayMs }])
    await fake.advanceBy(5_500)
    assert.equal(sentHeartbeats.length, 1, 'yesterday seed with already-paired flag does not flush transition')

    // Now mobileVisits transitions 0 -> 1
    tc.observeGatewayDevices([{ id: 'phone-1', lastSeen: Date.parse('2026-12-10T10:05:00Z') }])
    await fake.advanceBy(5_500)
    assert.equal(sentHeartbeats.length, 2, '0 -> 1 mobileVisits transition flushes same-day heartbeat')
    assert.equal(sentHeartbeats[1].dailyCounters.mobileVisits, 1)

    // 1 -> 2 mobileVisits does NOT fire another transition
    tc.observeGatewayDevices([{ id: 'phone-1', lastSeen: Date.parse('2026-12-10T10:15:00Z') }])
    await fake.advanceBy(5_500)
    assert.equal(sentHeartbeats.length, 2)
    tc.stop()
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('A-P1-3 + A-P2-6 + A-P2-7: reload preserves role transition, daily cap, seed dedup & pairedServers transitions', async () => {
  const { client, stateStore } = await loadTelemetry()
  const { dir, stateFile } = makeTempState('zr-tele-reload-trans-')
  try {
    stateStore.markTelemetryPrompted(stateFile, true)
    const fake = makeFakeClock(Date.parse('2026-12-10T08:00:00Z'))
    const baseFlags = { ...sampleSnapshot().flags, hasMobilePaired: true, hasDesktopClientPaired: false }
    let snapshot = sampleSnapshot({
      role: 'host',
      gatewayKind: 'none',
      ingressMode: 'off',
      flags: baseFlags,
      buckets: { pairedServers: '0', sharedSessions: '0', peerDevices: '0' },
    })
    const sentHeartbeats = []
    const makeClient = () => client.createTelemetryClient({
      stateFile,
      env: {},
      officialOrigin: 'https://pairing.example.com',
      getEnabled: () => true,
      getSnapshot: () => snapshot,
      fetchImpl: async (_url, init) => {
        const body = JSON.parse(String(init?.body ?? '{}'))
        for (const ev of body.events ?? []) {
          if (ev.type === 'heartbeat') sentHeartbeats.push(ev)
        }
        return new Response('{}', { status: 202 })
      },
      clock: fake.clock,
      initialHeartbeatDelayMs: 500,
      transitionDebounceMs: 5_000,
    })

    // Boot #1: initial daily heartbeat + today mobile seed visit -> mobileVisits=1 flushed
    const tc1 = makeClient()
    tc1.start()
    await fake.advanceBy(600)
    assert.equal(sentHeartbeats.length, 1)
    const todaySeenMs = Date.parse('2026-12-10T07:50:00Z')
    tc1.observeGatewayDevices([{ id: 'phone-1', lastSeen: todaySeenMs }])
    await fake.advanceBy(5_500)
    assert.equal(sentHeartbeats.length, 2)
    assert.equal(sentHeartbeats[1].dailyCounters.mobileVisits, 1)
    tc1.stop()

    // Simulate reload with role changed to peer: must flush peer transition AND NOT double-count today's seed visit
    snapshot = sampleSnapshot({ role: 'peer', gatewayKind: 'official', ingressMode: 'off', flags: baseFlags })
    const tc2 = makeClient()
    tc2.start()
    tc2.observeGatewayDevices([{ id: 'phone-1', lastSeen: todaySeenMs }])
    await fake.advanceBy(5_500)
    assert.equal(sentHeartbeats.length, 3, 'role change across plugin reload must flush transition heartbeat')
    assert.equal(sentHeartbeats[2].role, 'peer')
    assert.equal(sentHeartbeats[2].dailyCounters.mobileVisits, 1, 're-seeding same today visit across reload must not double-count')

    // A-P2-7: client pairedServers bucket flip 0 -> 1 -> 0 triggers transitions
    snapshot = sampleSnapshot({
      role: 'client',
      gatewayKind: 'none',
      ingressMode: 'off',
      flags: baseFlags,
      buckets: { pairedServers: '1', sharedSessions: '0', peerDevices: '0' },
    })
    tc2.notifyStateChanged()
    await fake.advanceBy(5_500)
    assert.equal(sentHeartbeats.length, 4, 'pairedServers 0 -> 1 triggers transition flush')
    assert.equal(sentHeartbeats[3].buckets.pairedServers, '1')

    // Burn remaining daily transitions up to cap=6, reload, and verify cap persists
    snapshot = sampleSnapshot({ ...snapshot, buckets: { pairedServers: '2-3', sharedSessions: '0', peerDevices: '0' } })
    tc2.notifyStateChanged()
    await fake.advanceBy(5_500)
    snapshot = sampleSnapshot({ ...snapshot, buckets: { pairedServers: '4+', sharedSessions: '0', peerDevices: '0' } })
    tc2.notifyStateChanged()
    await fake.advanceBy(5_500)
    snapshot = sampleSnapshot({ ...snapshot, ingressMode: 'external' })
    tc2.notifyStateChanged()
    await fake.advanceBy(5_500)
    assert.equal(sentHeartbeats.length, 7, 'cap of 6 same-day transitions reached')
    tc2.stop()

    snapshot = sampleSnapshot({ ...snapshot, ingressMode: 'caddy' })
    const tc3 = makeClient()
    tc3.start()
    await fake.advanceBy(5_500)
    assert.equal(sentHeartbeats.length, 7, 'daily transition cap persists across plugin reload')
    tc3.stop()
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('B-P1-3: same-day restarts preserve persisted pairing flags until delayed device seed, avoiding false transition storm', async () => {
  const { client, stateStore } = await loadTelemetry()
  const { dir, stateFile } = makeTempState('zr-tele-restart-seed-')
  try {
    stateStore.markTelemetryPrompted(stateFile, true)
    const fake = makeFakeClock(Date.parse('2026-12-10T08:00:00Z'))
    // Mirror src/index.ts getSnapshot() which hardcodes pairing flags false before observeGatewayDevices.
    let snapshot = sampleSnapshot({
      role: 'host',
      gatewayKind: 'none',
      ingressMode: 'external',
      flags: { ...sampleSnapshot().flags, hasMobilePaired: false, hasDesktopClientPaired: false },
      buckets: { pairedServers: '0', sharedSessions: '0', peerDevices: '0' },
    })
    let devicesOnGateway = [{ id: 'phone-1', lastSeen: Date.parse('2026-12-10T07:50:00Z') }]
    const sentHeartbeats = []
    const makeClient = () => client.createTelemetryClient({
      stateFile,
      env: {},
      officialOrigin: 'https://pairing.example.com',
      getEnabled: () => true,
      getSnapshot: () => snapshot,
      refreshGatewayDevices: async () => devicesOnGateway,
      fetchImpl: async (_url, init) => {
        const body = JSON.parse(String(init?.body ?? '{}'))
        for (const ev of body.events ?? []) {
          if (ev.type === 'heartbeat') sentHeartbeats.push(ev)
        }
        return new Response('{}', { status: 202 })
      },
      clock: fake.clock,
      initialHeartbeatDelayMs: 5_000,
      transitionDebounceMs: 1_000,
    })

    // Boot #1: initial daily heartbeat discovers phone-1 and sets hasMobilePaired=true
    const tc1 = makeClient()
    tc1.start()
    await fake.advanceBy(5_500)
    assert.equal(sentHeartbeats.length, 1)
    assert.equal(sentHeartbeats[0].flags.hasMobilePaired, true)
    tc1.stop()

    // Restarts 1..3 on same UTC day: must emit 0 spurious true->false->true transitions even after deviceSeedTimer runs
    for (let i = 0; i < 3; i += 1) {
      const restarted = makeClient()
      restarted.start()
      await fake.advanceBy(10_000)
      restarted.stop()
      assert.equal(sentHeartbeats.length, 1, `same-day restart #${i + 1} must not emit spurious transition`)
    }

    // Restart #4 with role switch BEFORE deviceSeedTimer fires: persisted hasMobilePaired=true must be preserved
    const tc4 = makeClient()
    tc4.start()
    snapshot = sampleSnapshot({
      role: 'peer',
      gatewayKind: 'official',
      ingressMode: 'external',
      flags: { ...sampleSnapshot().flags, hasMobilePaired: false, hasDesktopClientPaired: false },
    })
    tc4.notifyStateChanged()
    await fake.advanceBy(1_500)
    assert.equal(sentHeartbeats.length, 2, 'role change before device seed flushes once')
    assert.equal(sentHeartbeats[1].role, 'peer')
    assert.equal(sentHeartbeats[1].flags.hasMobilePaired, true, 'persisted pairing flag stays true until devicesSeeded')
    await fake.advanceBy(5_000)
    assert.equal(sentHeartbeats.length, 2, 'delayed phone-1 seed does not trigger duplicate flush')
    tc4.stop()

    // Restart #5 when all phones were unpaired offline: deviceSeedTimer observes [] and flushes false
    devicesOnGateway = []
    const tc5 = makeClient()
    tc5.start()
    await fake.advanceBy(7_000)
    assert.equal(sentHeartbeats.length, 3, 'deviceSeedTimer discovers empty device list and flushes unpair')
    assert.equal(sentHeartbeats[2].flags.hasMobilePaired, false)
    tc5.stop()
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('schema: TELEMETRY_ERROR_CODES includes stage-specific UDP punch and WebRTC error codes', async () => {
  const schema = await import(libUrl('telemetry/schema.js'))
  const expectedCodes = [
    'ws_handshake_timeout',
    'ws_handshake_tls_error',
    'ws_handshake_auth_failed',
    'ws_handshake_protocol_error',
    'ws_handshake_network_error',
    'stun_probe_failed',
    'punch_zero_candidates',
    'punch_symmetric_mismatch',
    'punch_hello_timeout',
    'punch_ack_timeout',
    'udp_keepalive_timeout',
    'direct_demoted_rtt',
    'direct_demoted_path_lost',
    'direct_demoted_arq_stalled',
    'direct_lost',
    'webrtc_signal_failed',
    'webrtc_ice_timeout',
    'webrtc_ice_failed',
    'webrtc_dc_error',
    'webrtc_dc_closed',
    'webrtc_dc_disconnected',
    'ws_clock_skew',
    'hosted_local_reload_failed',
  ]
  for (const code of expectedCodes) {
    assert.ok(schema.TELEMETRY_ERROR_CODES.includes(code), `missing TELEMETRY_ERROR_CODES entry: ${code}`)
  }
  assert.equal(schema.TELEMETRY_ERROR_CODES.length, 74)
  assert.equal(
    schema.TELEMETRY_ERROR_CODES[schema.TELEMETRY_ERROR_CODES.indexOf('ws_denied') + 1],
    'ws_clock_skew',
  )
  assert.equal(
    schema.TELEMETRY_ERROR_CODES[schema.TELEMETRY_ERROR_CODES.indexOf('hosted_splice_failed') + 1],
    'hosted_local_reload_failed',
  )
  assert.equal(
    schema.TELEMETRY_ERROR_CODES[schema.TELEMETRY_ERROR_CODES.indexOf('webrtc_dc_closed') + 1],
    'webrtc_dc_disconnected',
  )
})

test('schema & client: metric events validate strictly, coalesce in queue, cap at 1000, and respect opt-out', async () => {
  const { schema, client, stateStore } = await loadTelemetry()

  assert.deepEqual(schema.TELEMETRY_METRIC_KEYS, ['peer_stun', 'peer_punch', 'hosted_webrtc', 'peer_ws'])
  assert.deepEqual(schema.TELEMETRY_METRIC_DIMENSIONS, {
    peer_stun: ['ok', 'partial', 'fail'],
    peer_punch: ['direct_lan', 'direct_p2p', 'fallback_relay'],
    hosted_webrtc: ['connected', 'failed'],
    peer_ws: ['connected', 'handshake_failed'],
  })

  for (const key of schema.TELEMETRY_METRIC_KEYS) {
    for (const dim of schema.TELEMETRY_METRIC_DIMENSIONS[key]) {
      const parsed = schema.parseTelemetryBatch(validBatch(schema, {
        type: 'metric',
        metricKey: key,
        dimension: dim,
        count: 3,
        pluginVersion: '3.1.12',
        dshMinor: '0.4',
      }))
      assert.ok(parsed !== null, `expected valid metric ${key}:${dim}`)
      assert.equal(parsed.events[0].type, 'metric')
      assert.equal(parsed.events[0].metricKey, key)
      assert.equal(parsed.events[0].dimension, dim)
      assert.equal(parsed.events[0].count, 3)
    }
  }

  // Reject mismatched dimension, unknown key, out-of-range count, non-integer count, and bad version
  const badEvents = [
    { type: 'metric', metricKey: 'peer_stun', dimension: 'connected', count: 1, pluginVersion: '3.1.12', dshMinor: '0.4' },
    { type: 'metric', metricKey: 'unknown_key', dimension: 'ok', count: 1, pluginVersion: '3.1.12', dshMinor: '0.4' },
    { type: 'metric', metricKey: 'peer_stun', dimension: 'ok', count: 0, pluginVersion: '3.1.12', dshMinor: '0.4' },
    { type: 'metric', metricKey: 'peer_stun', dimension: 'ok', count: 1001, pluginVersion: '3.1.12', dshMinor: '0.4' },
    { type: 'metric', metricKey: 'peer_stun', dimension: 'ok', count: 1.5, pluginVersion: '3.1.12', dshMinor: '0.4' },
    { type: 'metric', metricKey: 'peer_stun', dimension: 'ok', count: 1, pluginVersion: '3.1.12', dshMinor: '0.4', extra: 'x' },
    { type: 'metric', metricKey: 'peer_stun', dimension: 'ok', count: 1, pluginVersion: 'not-semver', dshMinor: '0.4' },
    { type: 'metric', metricKey: 'peer_stun', dimension: 'ok', count: 1, pluginVersion: '3.1.12', dshMinor: 'bad' },
  ]
  for (const ev of badEvents) {
    assert.equal(schema.parseTelemetryBatch(validBatch(schema, ev)), null, `expected reject for ${JSON.stringify(ev)}`)
  }

  // Client coalescing, 1000 cap, flush cadence, and opt-out gating
  const { dir, stateFile } = makeTempState('zr-tele-metric-')
  try {
    stateStore.markTelemetryPrompted(stateFile, true)
    const fake = makeFakeClock(Date.parse('2026-12-20T00:00:00Z'))
    const posted = []
    let enabled = true
    const tc = client.createTelemetryClient({
      stateFile,
      env: {},
      officialOrigin: 'https://pairing.example.com',
      getEnabled: () => enabled,
      getSnapshot: () => sampleSnapshot({ pluginVersion: '3.1.12', dshMinor: '0.4' }),
      fetchImpl: async (_url, init) => {
        posted.push(JSON.parse(String(init?.body ?? '{}')))
        return new Response('{}', { status: 202 })
      },
      clock: fake.clock,
      initialHeartbeatDelayMs: 60 * 60_000,
      flushIntervalMs: 5_000,
    })
    tc.start()

    tc.recordMetric({ metricKey: 'peer_stun', dimension: 'ok' })
    tc.recordMetric({ metricKey: 'peer_stun', dimension: 'ok', count: 4 })
    tc.recordMetric({ metricKey: 'peer_punch', dimension: 'direct_p2p', count: 600 })
    tc.recordMetric({ metricKey: 'peer_punch', dimension: 'direct_p2p', count: 700 })
    tc.recordMetric({ metricKey: 'peer_ws', dimension: 'connected', count: 0 })

    assert.equal(tc.preview().pendingCount, 2, 'identical (metricKey, dimension) entries coalesce in queue')
    await fake.advanceBy(5_000)
    assert.equal(posted.length, 1)
    assert.deepEqual(posted[0].events, [
      { type: 'metric', metricKey: 'peer_stun', dimension: 'ok', count: 5, pluginVersion: '3.1.12', dshMinor: '0.4' },
      { type: 'metric', metricKey: 'peer_punch', dimension: 'direct_p2p', count: 1000, pluginVersion: '3.1.12', dshMinor: '0.4' },
    ])

    enabled = false
    tc.recordMetric({ metricKey: 'hosted_webrtc', dimension: 'connected' })
    assert.equal(tc.preview().pendingCount, 0, 'recordMetric stays silent when telemetry is disabled')
    tc.stop()
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})
