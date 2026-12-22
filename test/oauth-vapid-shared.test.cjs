/* dsh-zen-remote · index shared pairing client: VAPID auto-fill and the
 * background renewal lifecycle must reuse the ONE PairingOAuthClient instance
 * and rotate an expired access token through the single-flight lock before
 * profiling the official account email.
 */
'use strict'
const { test } = require('node:test')
const assert = require('node:assert')
const fs = require('node:fs')
const http = require('node:http')
const os = require('node:os')
const path = require('node:path')
const { pathToFileURL } = require('node:url')
const { waitFor } = require('./helpers/wait.cjs')

const INDEX_URL = pathToFileURL(path.join(__dirname, '..', 'lib', 'index.js')).href
const STATE_STORE_URL = pathToFileURL(path.join(__dirname, '..', 'lib', 'state-store.js')).href
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const tick = () => new Promise((resolve) => setImmediate(resolve))

function sendJson(res, status, body) {
  const bytes = Buffer.from(JSON.stringify(body))
  res.writeHead(status, { 'content-type': 'application/json', 'content-length': String(bytes.length) })
  res.end(bytes)
}

function makeIndexCtx(services) {
  const record = { plugins: [], listeners: [], effects: [], provides: [], routes: [] }
  const scoped = (deps, cb) => {
    if (!deps.every((dep) => services[dep] !== undefined)) return
    cb({
      get: (name) => services[name],
      reflect: { get: (name) => services[name] },
      inject: scoped,
      effect: (fn) => {
        const stop = fn()
        if (typeof stop === 'function') record.effects.push(stop)
        return stop
      },
      webServer: services.webServer,
      connection: services.connection,
    })
  }
  const ctx = {
    plugin(module, config) { record.plugins.push({ module, config }) },
    provide(name, value) { record.provides.push({ name, value }); return () => {} },
    on(event, listener) { record.listeners.push({ event, listener }); return () => {} },
    inject(deps, cb) { scoped(deps, cb) },
    effect(fn) {
      const stop = fn()
      if (typeof stop === 'function') record.effects.push(stop)
    },
    get: (name) => services[name],
    reflect: { get: (name) => services[name] },
    logger: { warn() {}, info() {}, debug() {} },
  }
  return { ctx, record }
}

test('VAPID auto-fill and background renewal share one singleton and sync the email after rotation', async (t) => {
  const index = await import(INDEX_URL)
  const previousHome = process.env.DSH_HOME
  const previousVapidEnv = process.env.LAN_GATE_VAPID_SUBJECT
  const previousTelemetryEnv = process.env.ZR_TELEMETRY
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'zr-oauth-vapid-'))
  delete process.env.LAN_GATE_VAPID_SUBJECT
  process.env.ZR_TELEMETRY = '0'
  process.env.DSH_HOME = home

  const oldAccess = 'A'.repeat(43)
  const oldRefresh = 'R'.repeat(43)
  const newAccess = 'N'.repeat(43)
  const newRefresh = 'S'.repeat(43)
  const grantId = '0123456789abcdef'
  const tokenRequests = []
  const profileRequests = []
  const hotRequests = []
  let gatewayOAuthSlot = ''
  let gatewayVapidStatus = 'missing'
  let gatewayVapidSubject = 'mailto:admin@localhost'

  const mockGateway = http.createServer((req, res) => {
    const chunks = []
    req.on('data', (c) => chunks.push(c))
    req.on('end', async () => {
      const raw = Buffer.concat(chunks).toString('utf8')
      const url = String(req.url).split('?')[0]
      if (url === '/api/v1/oauth/token') {
        const body = JSON.parse(raw || '{}')
        tokenRequests.push({ body, headers: req.headers })
        // guardrail-exempt: simulated mock gateway response latency for single-flight overlap
        await sleep(25)
        if (body.grant_type !== 'refresh_token' || body.refresh_token !== oldRefresh) {
          sendJson(res, 400, { ok: false, error: { code: 'invalid_grant' } })
          return
        }
        sendJson(res, 200, {
          ok: true,
          data: {
            access_token: newAccess,
            token_type: 'Bearer',
            expires_in: 1800,
            refresh_token: newRefresh,
            refresh_expires_in: 30 * 24 * 60 * 60,
            grant_id: grantId,
          },
        })
        return
      }
      if (url === '/api/v1/oauth/profile') {
        const authorization = String(req.headers.authorization || '')
        profileRequests.push(authorization)
        if (authorization !== `Bearer ${newAccess}`) {
          sendJson(res, 401, { ok: false, error: { code: 'invalid_token' } })
          return
        }
        sendJson(res, 200, { ok: true, data: { email: 'oauth-user@example.com' } })
        return
      }
      if (url === '/lan-gate/vapid-subject') {
        const payload = JSON.parse(raw || '{}')
        hotRequests.push(payload)
        if (typeof payload.vapidSubject === 'string') {
          gatewayOAuthSlot = payload.vapidSubject
          gatewayVapidStatus = 'oauth-auto'
          gatewayVapidSubject = payload.vapidSubject
          sendJson(res, 200, { ok: true, changed: true, vapidSubject: gatewayVapidSubject, vapidSubjectStatus: gatewayVapidStatus })
          return
        }
        sendJson(res, 400, { ok: false })
        return
      }
      if (url === '/lan-gate/status') {
        sendJson(res, 200, { state: 'running', devices: [], vapidSubject: gatewayVapidSubject, vapidSubjectStatus: gatewayVapidStatus })
        return
      }
      sendJson(res, 404, { ok: false })
    })
  })
  await new Promise((resolve) => mockGateway.listen(0, '127.0.0.1', resolve))
  const mockPort = mockGateway.address().port

  fs.writeFileSync(path.join(home, 'zen-remote-state.json'), JSON.stringify({
    version: 1,
    pairingOAuth: {
      gateway: `http://127.0.0.1:${mockPort}`,
      token: oldAccess,
      expiresAt: Date.now() - 30 * 60_000,
      refreshToken: oldRefresh,
      refreshExpiresAt: Date.now() + 30 * 24 * 60 * 60_000,
      grantId,
      generation: 1,
    },
  }))

  const harness = makeIndexCtx({
    webServer: { register: () => () => {} },
    connection: { admit: () => ({ peer: {} }) },
  })
  t.after(async () => {
    for (const stop of harness.record.effects) stop()
    mockGateway.closeAllConnections?.()
    await new Promise((resolve) => mockGateway.close(() => resolve()))
    if (previousHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previousHome
    if (previousVapidEnv === undefined) delete process.env.LAN_GATE_VAPID_SUBJECT
    else process.env.LAN_GATE_VAPID_SUBJECT = previousVapidEnv
    if (previousTelemetryEnv === undefined) delete process.env.ZR_TELEMETRY
    else process.env.ZR_TELEMETRY = previousTelemetryEnv
    fs.rmSync(home, { recursive: true, force: true })
  })

  index.apply(harness.ctx, { role: 'host', port: mockPort, vapidSubject: 'mailto:admin@localhost' })
  const gatewayPlugin = harness.record.plugins.find((p) => p.module?.name === 'dsh-zen-remote-gateway')
  assert.ok(gatewayPlugin, 'gateway plugin recorded')
  gatewayPlugin.config.gatewayEvent('spawn', { port: mockPort, generation: 1 })
  gatewayPlugin.config.onGatewayPort(mockPort, 1)

  assert.equal(await waitFor(() => hotRequests.some((payload) => payload.vapidSubject === 'mailto:oauth-user@example.com')), true, 'VAPID spot receives the rotated account email')
  assert.equal(tokenRequests.length, 1, 'VAPID sync and background renewal coalesced into one refresh request')
  assert.deepEqual(tokenRequests[0].body, {
    client_id: 'zen-remote-pairing',
    grant_type: 'refresh_token',
    refresh_token: oldRefresh,
  })
  assert.deepEqual(profileRequests, [`Bearer ${newAccess}`], 'profile used the rotated access token')
  assert.deepEqual(hotRequests.at(-1), { vapidSubject: 'mailto:oauth-user@example.com', source: 'oauth-auto' })
  assert.equal(gatewayVapidStatus, 'oauth-auto')
  const persisted = JSON.parse(fs.readFileSync(path.join(home, 'zen-remote-state.json'), 'utf8')).pairingOAuth
  assert.equal(persisted.token, newAccess)
  assert.equal(persisted.refreshToken, newRefresh)
  assert.equal(persisted.generation, 2)
  assert.equal(persisted.grantId, grantId)

  // Stopping the row disposes the shared client and leaves no renewal loop.
  for (const stop of harness.record.effects) stop()
  const requestsAtStop = tokenRequests.length
  // guardrail-exempt: negative-absence window verifying stopped row makes no further refresh requests
  await sleep(80)
  assert.equal(tokenRequests.length, requestsAtStop)
})

test('index and client-routes construct exactly one shared renewable PairingOAuthClient', () => {
  const indexSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'index.ts'), 'utf8')
  const routesSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'client-routes.ts'), 'utf8')
  assert.equal(indexSrc.match(/new PairingOAuthClient\(/g)?.length, 1, 'index.ts has one shared PairingOAuthClient instance')
  assert.match(indexSrc, /acquireSharedPairingClient\(/)
  assert.match(indexSrc, /const oauthVapidClient = sharedPairingClient/)
  assert.match(indexSrc, /pairingClient: sharedPairingClient/)
  assert.match(indexSrc, /sharedPairingClient\.startBackgroundRenewal\(\)/)
  assert.match(indexSrc, /sharedPairingLease\.release\(\)/)
  assert.match(routesSrc, /options\.pairingClient \?\? new PairingOAuthClient\(/)
})

async function startCompactRefreshGateway(options = {}) {
  const state = {
    mode: options.mode ?? 'ok',
    refreshDelayMs: options.refreshDelayMs ?? 0,
    hotDelayMs: options.hotDelayMs ?? 0,
    access: 'A'.repeat(43),
    refresh: 'R'.repeat(43),
    initialAccess: 'A'.repeat(43),
    initialRefresh: 'R'.repeat(43),
    grantId: '0123456789abcdef',
    rotations: 0,
    tokenRequests: [],
    tokenResponsesSent: 0,
    profileRequests: [],
    hotRequests: [],
    hotResponsesSent: 0,
    hotSubject: 'mailto:admin@localhost',
    hotStatus: 'missing',
    profileEmail: options.profileEmail ?? 'oauth-user@example.com',
    rejectHotSubjects: new Set(options.rejectHotSubjects ?? []),
  }
  const server = http.createServer((req, res) => {
    const chunks = []
    req.on('data', (chunk) => chunks.push(chunk))
    req.on('end', () => {
      void (async () => {
        const raw = Buffer.concat(chunks).toString('utf8')
        const body = raw === '' ? null : JSON.parse(raw)
        const url = String(req.url).split('?')[0]
        if (url === '/api/v1/oauth/token' && req.method === 'POST') {
          res.once('finish', () => { state.tokenResponsesSent += 1 })
          state.tokenRequests.push(body)
          if (state.mode === '503') {
            sendJson(res, 503, { ok: false, error: { code: 'gateway-unavailable' } })
            return
          }
          if (body?.refresh_token !== state.refresh) {
            sendJson(res, 400, { ok: false, error: { code: 'invalid_grant' } })
            return
          }
          const previous = state.refresh
          const nextAccess = (state.rotations % 2 === 0 ? 'B' : 'C') + 'x'.repeat(42)
          const nextRefresh = (state.rotations % 2 === 0 ? 'S' : 'T') + 'x'.repeat(42)
          state.access = nextAccess
          state.refresh = nextRefresh
          state.rotations += 1
          state.grace = { previous, consumed: false }
          // guardrail-exempt: simulated mock gateway response latency
          if (state.refreshDelayMs > 0) await sleep(state.refreshDelayMs)
          sendJson(res, 200, {
            ok: true,
            data: {
              access_token: nextAccess,
              token_type: 'Bearer',
              expires_in: 1800,
              refresh_token: nextRefresh,
              refresh_expires_in: 30 * 24 * 60 * 60,
              grant_id: state.grantId,
            },
          })
          return
        }
        if (url === '/api/v1/oauth/profile' && req.method === 'GET') {
          state.profileRequests.push(String(req.headers.authorization || ''))
          sendJson(res, 200, { ok: true, data: { email: state.profileEmail } })
          return
        }
        if (url === '/lan-gate/vapid-subject' && req.method === 'POST') {
          res.once('finish', () => { state.hotResponsesSent += 1 })
          state.hotRequests.push(body)
          if (body?.clearOAuth === true) {
            const hadOAuth = state.hotStatus === 'oauth-auto'
            state.hotSubject = 'mailto:admin@localhost'
            state.hotStatus = 'missing'
            sendJson(res, 200, {
              ok: true,
              changed: hadOAuth,
              vapidSubject: state.hotSubject,
              vapidSubjectStatus: state.hotStatus,
            })
            return
          }
          if (typeof body?.vapidSubject === 'string') {
            if (state.rejectHotSubjects.has(body.vapidSubject)) {
              sendJson(res, 500, { ok: false })
              return
            }
            state.hotSubject = body.vapidSubject
            state.hotStatus = 'oauth-auto'
            // guardrail-exempt: simulated mock gateway response latency
            if (state.hotDelayMs > 0) await sleep(state.hotDelayMs)
          }
          sendJson(res, 200, {
            ok: true,
            changed: true,
            vapidSubject: state.hotSubject,
            vapidSubjectStatus: state.hotStatus,
          })
          return
        }
        sendJson(res, 404, { ok: false })
      })().catch(() => { try { res.destroy() } catch {} })
    })
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const port = server.address().port
  return {
    state,
    port,
    url: `http://127.0.0.1:${port}`,
    async close() {
      server.closeAllConnections?.()
      await new Promise((resolve) => server.close(() => resolve()))
    },
  }
}

function makeMinimalApplyCtx() {
  const effects = []
  const ctx = {
    plugin() {},
    provide() { return () => {} },
    on() { return () => {} },
    inject() {},
    effect(fn) {
      const stop = fn()
      if (typeof stop === 'function') effects.push(stop)
    },
    logger: { warn() {}, info() {}, debug() {} },
  }
  return { ctx, effects }
}

test('MF-03: overlapping apply rows share one client per state file and dispose only after the last lease releases', async (t) => {
  const index = await import(INDEX_URL)
  const { readPairingOAuth, writePairingOAuth } = await import(STATE_STORE_URL)
  const previousHome = process.env.DSH_HOME
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'zr-oauth-mf03-'))
  process.env.DSH_HOME = home
  t.after(() => {
    if (previousHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previousHome
    fs.rmSync(home, { recursive: true, force: true })
  })
  const gateway = await startCompactRefreshGateway({ refreshDelayMs: 60 })
  t.after(() => gateway.close())
  const file = path.join(home, 'zen-remote-state.json')
  const now = Date.now()
  writePairingOAuth(file, {
    gateway: gateway.url,
    token: gateway.state.initialAccess,
    expiresAt: now - 60_000,
    refreshToken: gateway.state.initialRefresh,
    refreshExpiresAt: now + 30 * 24 * 60 * 60_000,
    grantId: gateway.state.grantId,
    generation: 1,
  })

  const row1 = makeMinimalApplyCtx()
  const row2 = makeMinimalApplyCtx()
  index.apply(row1.ctx, { role: 'client' })
  index.apply(row2.ctx, { role: 'client' })
  assert.equal(await waitFor(() => readPairingOAuth(file)?.token !== gateway.state.initialAccess), true)
  assert.equal(gateway.state.tokenRequests.length, 1, 'overlapping apply rows share one single-flight refresh')
  for (const stop of row1.effects) stop()
  const current = readPairingOAuth(file)
  writePairingOAuth(file, { ...current, expiresAt: Date.now() - 1_000 })
  const row3 = makeMinimalApplyCtx()
  index.apply(row3.ctx, { role: 'client' })
  // guardrail-exempt: negative-absence window verifying shared client stays alive without re-hydrating
  await sleep(120)
  assert.equal(gateway.state.tokenRequests.length, 1, 'stopping one row keeps the shared client alive and running')
  for (const stop of [...row2.effects, ...row3.effects]) stop()
  const row4 = makeMinimalApplyCtx()
  index.apply(row4.ctx, { role: 'client' })
  assert.equal(await waitFor(() => gateway.state.tokenRequests.length === 2, { timeoutMs: 2500 }), true, 'last lease release disposes; next apply starts a fresh client')
  for (const stop of row4.effects) stop()
})

test('MF-06: VAPID 5s-style polling respects refresh backoff and never profiles an expired access token', async (t) => {
  const index = await import(INDEX_URL)
  const { readPairingOAuth, writePairingOAuth } = await import(STATE_STORE_URL)
  const previousHome = process.env.DSH_HOME
  const previousVapidEnv = process.env.LAN_GATE_VAPID_SUBJECT
  const previousTelemetryEnv = process.env.ZR_TELEMETRY
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'zr-oauth-mf06-'))
  delete process.env.LAN_GATE_VAPID_SUBJECT
  process.env.ZR_TELEMETRY = '0'
  process.env.DSH_HOME = home
  t.after(() => {
    if (previousHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previousHome
    if (previousVapidEnv === undefined) delete process.env.LAN_GATE_VAPID_SUBJECT
    else process.env.LAN_GATE_VAPID_SUBJECT = previousVapidEnv
    if (previousTelemetryEnv === undefined) delete process.env.ZR_TELEMETRY
    else process.env.ZR_TELEMETRY = previousTelemetryEnv
    fs.rmSync(home, { recursive: true, force: true })
  })
  const gateway = await startCompactRefreshGateway({ mode: '503' })
  t.after(() => gateway.close())
  const file = path.join(home, 'zen-remote-state.json')
  const now = Date.now()
  writePairingOAuth(file, {
    gateway: gateway.url,
    token: gateway.state.initialAccess,
    expiresAt: now - 60_000,
    refreshToken: gateway.state.initialRefresh,
    refreshExpiresAt: now + 30 * 24 * 60 * 60_000,
    grantId: gateway.state.grantId,
    generation: 1,
  })
  const harness = makeIndexCtx({
    webServer: { register: () => () => {} },
    connection: { admit: () => ({ peer: {} }) },
  })
  t.after(() => { for (const stop of harness.record.effects) stop() })
  index.apply(harness.ctx, { role: 'host', port: gateway.port, vapidSubject: 'mailto:admin@localhost' })
  const gw = harness.record.plugins.find((p) => p.module?.name === 'dsh-zen-remote-gateway').config
  gw.gatewayEvent('spawn', { port: gateway.port, generation: 1 })
  gw.onGatewayPort(gateway.port, 1)
  assert.equal(await waitFor(() => gateway.state.tokenResponsesSent >= 1), true)
  await tick()
  for (let i = 0; i < 8; i += 1) {
    await tick()
    gw.onGatewayPort(gateway.port, 1)
  }
  // guardrail-exempt: negative-absence window verifying 503 backoff suppresses /token storm
  await sleep(120)
  assert.equal(gateway.state.tokenRequests.length, 1, '8 rapid VAPID triggers during 503 backoff issue at most one /token request')
  assert.equal(gateway.state.profileRequests.length, 0, 'profile is never called while the access token is expired in backoff')
  const persisted = readPairingOAuth(file)
  assert.equal(persisted.refreshToken, gateway.state.initialRefresh)
  assert.equal(persisted.generation, 1)
})

test('MF-06: earlyExpiry access token in backoff serves profile at most once and never storms /token', async (t) => {
  const index = await import(INDEX_URL)
  const { readPairingOAuth, writePairingOAuth } = await import(STATE_STORE_URL)
  const previousHome = process.env.DSH_HOME
  const previousVapidEnv = process.env.LAN_GATE_VAPID_SUBJECT
  const previousTelemetryEnv = process.env.ZR_TELEMETRY
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'zr-oauth-mf06b-'))
  delete process.env.LAN_GATE_VAPID_SUBJECT
  process.env.ZR_TELEMETRY = '0'
  process.env.DSH_HOME = home
  t.after(() => {
    if (previousHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previousHome
    if (previousVapidEnv === undefined) delete process.env.LAN_GATE_VAPID_SUBJECT
    else process.env.LAN_GATE_VAPID_SUBJECT = previousVapidEnv
    if (previousTelemetryEnv === undefined) delete process.env.ZR_TELEMETRY
    else process.env.ZR_TELEMETRY = previousTelemetryEnv
    fs.rmSync(home, { recursive: true, force: true })
  })
  const gateway = await startCompactRefreshGateway({ mode: '503' })
  t.after(() => gateway.close())
  const file = path.join(home, 'zen-remote-state.json')
  const now = Date.now()
  writePairingOAuth(file, {
    gateway: gateway.url,
    token: gateway.state.initialAccess,
    expiresAt: now + 2 * 60_000,
    refreshToken: gateway.state.initialRefresh,
    refreshExpiresAt: now + 30 * 24 * 60 * 60_000,
    grantId: gateway.state.grantId,
    generation: 1,
  })
  const harness = makeIndexCtx({
    webServer: { register: () => () => {} },
    connection: { admit: () => ({ peer: {} }) },
  })
  t.after(() => { for (const stop of harness.record.effects) stop() })
  index.apply(harness.ctx, { role: 'host', port: gateway.port, vapidSubject: 'mailto:admin@localhost' })
  const gw = harness.record.plugins.find((p) => p.module?.name === 'dsh-zen-remote-gateway').config
  gw.gatewayEvent('spawn', { port: gateway.port, generation: 1 })
  gw.onGatewayPort(gateway.port, 1)
  assert.equal(await waitFor(() => gateway.state.tokenResponsesSent >= 1), true)
  await tick()
  for (let i = 0; i < 8; i += 1) {
    await tick()
    gw.onGatewayPort(gateway.port, 1)
  }
  // guardrail-exempt: negative-absence window verifying earlyExpiry backoff prevents refresh storms
  await sleep(120)
  assert.equal(gateway.state.tokenRequests.length, 1, 'earlyExpiry backoff prevents refresh storms')
  assert.ok(gateway.state.profileRequests.length <= 1, 'valid access token profile fetch is not repeated during backoff')
  const persisted = readPairingOAuth(file)
  assert.equal(persisted.refreshToken, gateway.state.initialRefresh)
  assert.equal(persisted.generation, 1)
})

test('R2-06: switching away from the applied OAuth account clears its VAPID subject while respecting the new account backoff', async (t) => {
  const index = await import(INDEX_URL)
  const { readPairingOAuth, writePairingOAuth } = await import(STATE_STORE_URL)
  const previousHome = process.env.DSH_HOME
  const previousVapidEnv = process.env.LAN_GATE_VAPID_SUBJECT
  const previousTelemetryEnv = process.env.ZR_TELEMETRY
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'zr-oauth-r206-'))
  delete process.env.LAN_GATE_VAPID_SUBJECT
  process.env.ZR_TELEMETRY = '0'
  process.env.DSH_HOME = home
  t.after(() => {
    if (previousHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previousHome
    if (previousVapidEnv === undefined) delete process.env.LAN_GATE_VAPID_SUBJECT
    else process.env.LAN_GATE_VAPID_SUBJECT = previousVapidEnv
    if (previousTelemetryEnv === undefined) delete process.env.ZR_TELEMETRY
    else process.env.ZR_TELEMETRY = previousTelemetryEnv
    fs.rmSync(home, { recursive: true, force: true })
  })
  const gateway = await startCompactRefreshGateway({ mode: 'ok' })
  t.after(() => gateway.close())
  const file = path.join(home, 'zen-remote-state.json')
  const now = Date.now()
  writePairingOAuth(file, {
    gateway: gateway.url,
    token: gateway.state.initialAccess,
    expiresAt: now + 3_600_000,
    refreshToken: gateway.state.initialRefresh,
    refreshExpiresAt: now + 30 * 24 * 60 * 60_000,
    grantId: '0123456789abcdef',
    generation: 1,
  })
  const harness = makeIndexCtx({
    webServer: { register: () => () => {} },
    connection: { admit: () => ({ peer: {} }) },
  })
  t.after(() => { for (const stop of harness.record.effects) stop() })
  index.apply(harness.ctx, { role: 'host', port: gateway.port, vapidSubject: 'mailto:admin@localhost' })
  const gw = harness.record.plugins.find((p) => p.module?.name === 'dsh-zen-remote-gateway').config
  gw.gatewayEvent('spawn', { port: gateway.port, generation: 1 })
  gw.onGatewayPort(gateway.port, 1)
  assert.equal(await waitFor(() => gateway.state.hotResponsesSent >= 1 && gateway.state.hotRequests.some((body) => body?.vapidSubject === 'mailto:oauth-user@example.com')), true)
  assert.equal(gateway.state.hotStatus, 'oauth-auto')
  assert.equal(gateway.state.tokenRequests.length, 0)
  await tick()

  // Account A -> account B where B's access token is expired and refresh returns 503.
  gateway.state.mode = '503'
  const accountB = {
    gateway: gateway.url,
    token: 'B'.repeat(43),
    expiresAt: now - 60_000,
    refreshToken: 'S'.repeat(43),
    refreshExpiresAt: now + 30 * 24 * 60 * 60_000,
    grantId: 'fedcba9876543210',
    generation: 1,
  }
  writePairingOAuth(file, accountB)
  gw.onGatewayPort(gateway.port, 1)
  assert.equal(await waitFor(() => gateway.state.hotRequests.some((body) => body?.clearOAuth === true)), true, 'old account VAPID subject is cleared')
  assert.equal(gateway.state.tokenRequests.length, 1, 'account B attempted refresh once under backoff')
  assert.equal(gateway.state.hotStatus, 'missing')
  const profileCountAtClear = gateway.state.profileRequests.length
  for (let i = 0; i < 5; i += 1) {
    await tick()
    gw.onGatewayPort(gateway.port, 1)
  }
  // guardrail-exempt: negative-absence window verifying B backoff prevents repeated /token polling
  await sleep(100)
  assert.equal(gateway.state.tokenRequests.length, 1, 'B backoff prevents repeated /token polling')
  assert.equal(gateway.state.profileRequests.length, profileCountAtClear, 'B expired token never calls /profile')
  assert.equal(gateway.state.hotRequests.filter((body) => body?.clearOAuth === true).length, 1)
  assert.deepEqual(readPairingOAuth(file), accountB)
})

test('R2-06: same applied account identity keeps the VAPID subject while its access token refreshes in backoff', async (t) => {
  const index = await import(INDEX_URL)
  const { readPairingOAuth, writePairingOAuth } = await import(STATE_STORE_URL)
  const previousHome = process.env.DSH_HOME
  const previousVapidEnv = process.env.LAN_GATE_VAPID_SUBJECT
  const previousTelemetryEnv = process.env.ZR_TELEMETRY
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'zr-oauth-r206b-'))
  delete process.env.LAN_GATE_VAPID_SUBJECT
  process.env.ZR_TELEMETRY = '0'
  process.env.DSH_HOME = home
  t.after(() => {
    if (previousHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previousHome
    if (previousVapidEnv === undefined) delete process.env.LAN_GATE_VAPID_SUBJECT
    else process.env.LAN_GATE_VAPID_SUBJECT = previousVapidEnv
    if (previousTelemetryEnv === undefined) delete process.env.ZR_TELEMETRY
    else process.env.ZR_TELEMETRY = previousTelemetryEnv
    fs.rmSync(home, { recursive: true, force: true })
  })
  const gateway = await startCompactRefreshGateway({ mode: 'ok' })
  t.after(() => gateway.close())
  const file = path.join(home, 'zen-remote-state.json')
  const now = Date.now()
  writePairingOAuth(file, {
    gateway: gateway.url,
    token: gateway.state.initialAccess,
    expiresAt: now + 3_600_000,
    refreshToken: gateway.state.initialRefresh,
    refreshExpiresAt: now + 30 * 24 * 60 * 60_000,
    grantId: '0123456789abcdef',
    generation: 1,
  })
  const harness = makeIndexCtx({
    webServer: { register: () => () => {} },
    connection: { admit: () => ({ peer: {} }) },
  })
  t.after(() => { for (const stop of harness.record.effects) stop() })
  index.apply(harness.ctx, { role: 'host', port: gateway.port, vapidSubject: 'mailto:admin@localhost' })
  const gw = harness.record.plugins.find((p) => p.module?.name === 'dsh-zen-remote-gateway').config
  gw.gatewayEvent('spawn', { port: gateway.port, generation: 1 })
  gw.onGatewayPort(gateway.port, 1)
  assert.equal(await waitFor(() => gateway.state.hotResponsesSent >= 1 && gateway.state.hotRequests.some((body) => body?.vapidSubject === 'mailto:oauth-user@example.com')), true)
  await tick()
  gateway.state.mode = '503'
  const sameIdentityExpired = {
    gateway: gateway.url,
    token: gateway.state.initialAccess,
    expiresAt: now - 60_000,
    refreshToken: gateway.state.initialRefresh,
    refreshExpiresAt: now + 30 * 24 * 60 * 60_000,
    grantId: '0123456789abcdef',
    generation: 2,
  }
  writePairingOAuth(file, sameIdentityExpired)
  gw.onGatewayPort(gateway.port, 1)
  assert.equal(await waitFor(() => gateway.state.tokenResponsesSent >= 1 && gateway.state.tokenRequests.length === 1), true)
  await tick()
  gw.onGatewayPort(gateway.port, 1)
  // guardrail-exempt: negative-absence window verifying same-identity backoff avoids /token storm and clearOAuth
  await sleep(80)
  assert.equal(gateway.state.tokenRequests.length, 1, 'backoff respected for same identity')
  assert.equal(gateway.state.hotRequests.some((body) => body?.clearOAuth === true), false, 'same identity keeps its applied VAPID subject')
  assert.equal(gateway.state.hotStatus, 'oauth-auto')
  assert.deepEqual(readPairingOAuth(file), sameIdentityExpired)
})

test('R3-02: in-flight first VAPID write keeps its applied key so switching to a backed-off account clears A', async (t) => {
  const index = await import(INDEX_URL)
  const { readPairingOAuth, writePairingOAuth } = await import(STATE_STORE_URL)
  const previousHome = process.env.DSH_HOME
  const previousVapidEnv = process.env.LAN_GATE_VAPID_SUBJECT
  const previousTelemetryEnv = process.env.ZR_TELEMETRY
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'zr-oauth-r302a-'))
  delete process.env.LAN_GATE_VAPID_SUBJECT
  process.env.ZR_TELEMETRY = '0'
  process.env.DSH_HOME = home
  t.after(() => {
    if (previousHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previousHome
    if (previousVapidEnv === undefined) delete process.env.LAN_GATE_VAPID_SUBJECT
    else process.env.LAN_GATE_VAPID_SUBJECT = previousVapidEnv
    if (previousTelemetryEnv === undefined) delete process.env.ZR_TELEMETRY
    else process.env.ZR_TELEMETRY = previousTelemetryEnv
    fs.rmSync(home, { recursive: true, force: true })
  })
  const gateway = await startCompactRefreshGateway({ mode: 'ok', hotDelayMs: 180 })
  t.after(() => gateway.close())
  const file = path.join(home, 'zen-remote-state.json')
  const now = Date.now()
  writePairingOAuth(file, {
    gateway: gateway.url,
    token: gateway.state.initialAccess,
    expiresAt: now + 3_600_000,
    refreshToken: gateway.state.initialRefresh,
    refreshExpiresAt: now + 30 * 24 * 60 * 60_000,
    grantId: '0123456789abcdef',
    generation: 1,
  })
  const harness = makeIndexCtx({
    webServer: { register: () => () => {} },
    connection: { admit: () => ({ peer: {} }) },
  })
  t.after(() => { for (const stop of harness.record.effects) stop() })
  index.apply(harness.ctx, { role: 'host', port: gateway.port, vapidSubject: 'mailto:admin@localhost' })
  const gw = harness.record.plugins.find((p) => p.module?.name === 'dsh-zen-remote-gateway').config
  gw.gatewayEvent('spawn', { port: gateway.port, generation: 1 })
  gw.onGatewayPort(gateway.port, 1)
  assert.equal(await waitFor(() => gateway.state.hotRequests.some((body) => body?.vapidSubject === 'mailto:oauth-user@example.com')), true)
  assert.equal(gateway.state.hotStatus, 'oauth-auto', 'gateway applied A email before its response returns')

  // Switch the persisted account to backed-off B while A's first VAPID write response is in flight.
  gateway.state.mode = '503'
  const accountB = {
    gateway: gateway.url,
    token: 'B'.repeat(43),
    expiresAt: now - 60_000,
    refreshToken: 'S'.repeat(43),
    refreshExpiresAt: now + 30 * 24 * 60 * 60_000,
    grantId: 'fedcba9876543210',
    generation: 1,
  }
  writePairingOAuth(file, accountB)
  gw.onGatewayPort(gateway.port, 1)
  assert.equal(await waitFor(() => gateway.state.hotRequests.some((body) => body?.clearOAuth === true)), true, 'queued sync clears A after the late write response reports stateChanged')
  assert.equal(gateway.state.hotStatus, 'missing')
  assert.equal(gateway.state.tokenRequests.length, 1, 'B attempted refresh only once before entering backoff')
  const profileCount = gateway.state.profileRequests.length
  for (let i = 0; i < 4; i += 1) {
    await tick()
    gw.onGatewayPort(gateway.port, 1)
  }
  // guardrail-exempt: negative-absence window verifying B backoff prevents repeated /token polling
  await sleep(100)
  assert.equal(gateway.state.tokenRequests.length, 1, 'B backoff prevents repeated /token polling')
  assert.equal(gateway.state.profileRequests.length, profileCount)
  assert.equal(gateway.state.hotRequests.filter((body) => body?.clearOAuth === true).length, 1)
  assert.deepEqual(readPairingOAuth(file), accountB)
})

test('R3-02: explicit logout with clear failure leaves the shared client canceled and still clears the gateway OAuth VAPID slot', async (t) => {
  if (process.platform === 'win32') return
  const index = await import(INDEX_URL)
  const routes = await import(pathToFileURL(path.join(__dirname, '..', 'lib', 'client-routes.js')).href)
  const { readPairingOAuth, writePairingOAuth } = await import(STATE_STORE_URL)
  const previousHome = process.env.DSH_HOME
  const previousVapidEnv = process.env.LAN_GATE_VAPID_SUBJECT
  const previousTelemetryEnv = process.env.ZR_TELEMETRY
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'zr-oauth-r302b-'))
  const originalMode = fs.statSync(home).mode & 0o777
  delete process.env.LAN_GATE_VAPID_SUBJECT
  process.env.ZR_TELEMETRY = '0'
  process.env.DSH_HOME = home
  t.after(() => {
    try { fs.chmodSync(home, originalMode) } catch {}
    if (previousHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previousHome
    if (previousVapidEnv === undefined) delete process.env.LAN_GATE_VAPID_SUBJECT
    else process.env.LAN_GATE_VAPID_SUBJECT = previousVapidEnv
    if (previousTelemetryEnv === undefined) delete process.env.ZR_TELEMETRY
    else process.env.ZR_TELEMETRY = previousTelemetryEnv
    fs.rmSync(home, { recursive: true, force: true })
  })
  const gateway = await startCompactRefreshGateway({ mode: 'ok' })
  t.after(() => gateway.close())
  const file = path.join(home, 'zen-remote-state.json')
  const now = Date.now()
  const seeded = {
    gateway: gateway.url,
    token: gateway.state.initialAccess,
    expiresAt: now + 3_600_000,
    refreshToken: gateway.state.initialRefresh,
    refreshExpiresAt: now + 30 * 24 * 60 * 60_000,
    grantId: '0123456789abcdef',
    generation: 1,
  }
  writePairingOAuth(file, seeded)
  let registeredHandler
  const harness = makeIndexCtx({
    webServer: {
      register: (route) => {
        if (route.path === routes.CLIENT_ROUTE_PREFIX) registeredHandler = route.handler
        return () => {}
      },
    },
    connection: { admit: () => ({ peer: {} }) },
  })
  t.after(() => { for (const stop of harness.record.effects) stop() })
  index.apply(harness.ctx, { role: 'peer', port: gateway.port, vapidSubject: 'mailto:admin@localhost' })
  assert.ok(registeredHandler, 'client route handler registered')
  const gw = harness.record.plugins.find((p) => p.module?.name === 'dsh-zen-remote-gateway').config
  gw.gatewayEvent('spawn', { port: gateway.port, generation: 1 })
  gw.onGatewayPort(gateway.port, 1)
  assert.equal(await waitFor(() => gateway.state.hotResponsesSent >= 1 && gateway.state.hotRequests.some((body) => body?.vapidSubject === 'mailto:oauth-user@example.com')), true)
  await tick()

  const server = http.createServer((req, res) => { void registeredHandler(req, res) })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  t.after(async () => {
    server.closeAllConnections?.()
    await new Promise((resolve) => server.close(() => resolve()))
  })
  fs.chmodSync(home, 0o500)
  const cancelResponse = await fetch(`http://127.0.0.1:${server.address().port}${routes.CLIENT_PEER_PAIRING_ROUTE}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ action: 'cancel' }),
  })
  const cancelBody = await cancelResponse.json()
  assert.equal(cancelResponse.status, 500, `clear failure is reported as a real failure: ${JSON.stringify(cancelBody)}`)
  assert.equal(cancelBody.error.code, 'storage-clear-failed')
  assert.deepEqual(readPairingOAuth(file), seeded, 'old disk record survived the failed clear')
  fs.chmodSync(home, originalMode)

  gw.onGatewayPort(gateway.port, 1)
  assert.equal(
    await waitFor(() => gateway.state.hotRequests.some((body) => body?.clearOAuth === true)),
    true,
    'canceled in-memory session overrides the stale disk file and clears the OAuth VAPID subject',
  )
  assert.equal(gateway.state.hotStatus, 'missing')
  assert.equal(gateway.state.tokenRequests.length, 0, 'no refresh is attempted for the canceled session')
  assert.deepEqual(readPairingOAuth(file), seeded)
})

test('R4-01: failed B VAPID write keeps A possibly applied so B expiry in backoff clears A', async (t) => {
  const index = await import(INDEX_URL)
  const { readPairingOAuth, writePairingOAuth } = await import(STATE_STORE_URL)
  const previousHome = process.env.DSH_HOME
  const previousVapidEnv = process.env.LAN_GATE_VAPID_SUBJECT
  const previousTelemetryEnv = process.env.ZR_TELEMETRY
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'zr-oauth-r401-'))
  delete process.env.LAN_GATE_VAPID_SUBJECT
  process.env.ZR_TELEMETRY = '0'
  process.env.DSH_HOME = home
  t.after(() => {
    if (previousHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previousHome
    if (previousVapidEnv === undefined) delete process.env.LAN_GATE_VAPID_SUBJECT
    else process.env.LAN_GATE_VAPID_SUBJECT = previousVapidEnv
    if (previousTelemetryEnv === undefined) delete process.env.ZR_TELEMETRY
    else process.env.ZR_TELEMETRY = previousTelemetryEnv
    fs.rmSync(home, { recursive: true, force: true })
  })
  const gateway = await startCompactRefreshGateway({ mode: 'ok' })
  t.after(() => gateway.close())
  const file = path.join(home, 'zen-remote-state.json')
  const now = Date.now()
  writePairingOAuth(file, {
    gateway: gateway.url,
    token: gateway.state.initialAccess,
    expiresAt: now + 3_600_000,
    refreshToken: gateway.state.initialRefresh,
    refreshExpiresAt: now + 30 * 24 * 60 * 60_000,
    grantId: '0123456789abcdef',
    generation: 1,
  })
  const harness = makeIndexCtx({
    webServer: { register: () => () => {} },
    connection: { admit: () => ({ peer: {} }) },
  })
  t.after(() => { for (const stop of harness.record.effects) stop() })
  index.apply(harness.ctx, { role: 'host', port: gateway.port, vapidSubject: 'mailto:admin@localhost' })
  const gw = harness.record.plugins.find((p) => p.module?.name === 'dsh-zen-remote-gateway').config
  gw.gatewayEvent('spawn', { port: gateway.port, generation: 1 })
  gw.onGatewayPort(gateway.port, 1)
  assert.equal(await waitFor(() => gateway.state.hotResponsesSent >= 1 && gateway.state.hotRequests.some((body) => body?.vapidSubject === 'mailto:oauth-user@example.com')), true)
  assert.equal(gateway.state.hotStatus, 'oauth-auto')
  assert.equal(gateway.state.hotSubject, 'mailto:oauth-user@example.com')
  await tick()

  // Account B (fresh access token) cannot write its VAPID subject; the gateway
  // still holds A's email while both A and B are possibly applied.
  gateway.state.profileEmail = 'account-b@example.com'
  gateway.state.rejectHotSubjects.add('mailto:account-b@example.com')
  const accountB = {
    gateway: gateway.url,
    token: 'B'.repeat(43),
    expiresAt: now + 3_600_000,
    refreshToken: 'S'.repeat(43),
    refreshExpiresAt: now + 30 * 24 * 60 * 60_000,
    grantId: 'fedcba9876543210',
    generation: 1,
  }
  const hotBeforeB = gateway.state.hotRequests.length
  const hotRespBeforeB = gateway.state.hotResponsesSent
  writePairingOAuth(file, accountB)
  gw.onGatewayPort(gateway.port, 1)
  assert.equal(
    await waitFor(() => gateway.state.hotResponsesSent > hotRespBeforeB && gateway.state.hotRequests.slice(hotBeforeB).some((body) => body?.vapidSubject === 'mailto:account-b@example.com')),
    true,
    'B attempts its VAPID write',
  )
  await tick()
  assert.equal(gateway.state.hotStatus, 'oauth-auto', 'failed B write leaves A applied on the gateway')
  assert.equal(gateway.state.hotSubject, 'mailto:oauth-user@example.com')
  assert.equal(gateway.state.tokenRequests.length, 0)
  assert.equal(
    gateway.state.hotRequests.filter((body) => body?.vapidSubject === 'mailto:account-b@example.com').length,
    1,
    'B write failed without an automatic retry loop',
  )

  // B expires and its refresh enters 503 backoff. The sync must still clear A
  // because the gateway may hold an identity other than the current one.
  gateway.state.mode = '503'
  const accountBExpired = { ...accountB, expiresAt: now - 60_000, generation: 2 }
  const profileCount = gateway.state.profileRequests.length
  writePairingOAuth(file, accountBExpired)
  gw.onGatewayPort(gateway.port, 1)
  assert.equal(await waitFor(() => gateway.state.tokenRequests.length === 1), true, 'B attempted refresh once before backoff')
  assert.equal(await waitFor(() => gateway.state.hotRequests.some((body) => body?.clearOAuth === true)), true, 'backoff sync clears A VAPID')
  assert.equal(gateway.state.hotStatus, 'missing')
  assert.equal(gateway.state.hotSubject, 'mailto:admin@localhost')
  const clearCount = gateway.state.hotRequests.filter((body) => body?.clearOAuth === true).length
  for (let i = 0; i < 4; i += 1) {
    await tick()
    gw.onGatewayPort(gateway.port, 1)
  }
  // guardrail-exempt: negative-absence window verifying B backoff prevents repeated /token polling
  await sleep(100)
  assert.equal(gateway.state.tokenRequests.length, 1, 'B backoff prevents repeated /token polling')
  assert.equal(gateway.state.profileRequests.length, profileCount)
  assert.equal(gateway.state.hotRequests.filter((body) => body?.clearOAuth === true).length, clearCount)
  assert.deepEqual(readPairingOAuth(file), accountBExpired)
})

test('R5-01: same-email authorization key switch only converges the possible-applied set after confirmation', async (t) => {
  const index = await import(INDEX_URL)
  const { readPairingOAuth, writePairingOAuth } = await import(STATE_STORE_URL)
  const previousHome = process.env.DSH_HOME
  const previousVapidEnv = process.env.LAN_GATE_VAPID_SUBJECT
  const previousTelemetryEnv = process.env.ZR_TELEMETRY
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'zr-oauth-r501-'))
  delete process.env.LAN_GATE_VAPID_SUBJECT
  process.env.ZR_TELEMETRY = '0'
  process.env.DSH_HOME = home
  t.after(() => {
    if (previousHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previousHome
    if (previousVapidEnv === undefined) delete process.env.LAN_GATE_VAPID_SUBJECT
    else process.env.LAN_GATE_VAPID_SUBJECT = previousVapidEnv
    if (previousTelemetryEnv === undefined) delete process.env.ZR_TELEMETRY
    else process.env.ZR_TELEMETRY = previousTelemetryEnv
    fs.rmSync(home, { recursive: true, force: true })
  })
  const gateway = await startCompactRefreshGateway({ mode: 'ok' })
  t.after(() => gateway.close())
  const file = path.join(home, 'zen-remote-state.json')
  const now = Date.now()
  const subject = 'mailto:oauth-user@example.com'
  const makeRecord = (grantId, tokenPrefix, expiresAt, generation = 1) => ({
    gateway: gateway.url,
    token: tokenPrefix.repeat(43),
    expiresAt,
    refreshToken: (tokenPrefix === 'A' ? 'R' : tokenPrefix === 'B' ? 'S' : 'T').repeat(43),
    refreshExpiresAt: now + 30 * 24 * 60 * 60_000,
    grantId,
    generation,
  })
  writePairingOAuth(file, makeRecord('0123456789abcdef', 'A', now + 3_600_000))
  const harness = makeIndexCtx({
    webServer: { register: () => () => {} },
    connection: { admit: () => ({ peer: {} }) },
  })
  t.after(() => { for (const stop of harness.record.effects) stop() })
  index.apply(harness.ctx, { role: 'host', port: gateway.port, vapidSubject: 'mailto:admin@localhost' })
  const gw = harness.record.plugins.find((p) => p.module?.name === 'dsh-zen-remote-gateway').config
  gw.gatewayEvent('spawn', { port: gateway.port, generation: 1 })
  gw.onGatewayPort(gateway.port, 1)
  assert.equal(await waitFor(() => gateway.state.hotResponsesSent >= 1 && gateway.state.hotRequests.some((body) => body?.vapidSubject === subject)), true)
  assert.equal(gateway.state.hotRequests.filter((body) => body?.vapidSubject === subject).length, 1)
  await tick()

  // A -> B with the same email: the unchanged subject still needs a fresh
  // postVapidSubject confirmation before the key set may converge to { B }.
  const accountB = makeRecord('fedcba9876543210', 'B', now + 3_600_000)
  writePairingOAuth(file, accountB)
  gw.onGatewayPort(gateway.port, 1)
  assert.equal(
    await waitFor(() => gateway.state.hotResponsesSent >= 2 && gateway.state.hotRequests.filter((body) => body?.vapidSubject === subject).length >= 2),
    true,
    'same-email key switch confirms through postVapidSubject',
  )
  await tick()
  assert.equal(gateway.state.tokenRequests.length, 0)
  assert.equal(gateway.state.hotRequests.filter((body) => body?.clearOAuth === true).length, 0)

  gateway.state.mode = '503'
  const accountBExpired = { ...accountB, expiresAt: now - 60_000, generation: 2 }
  writePairingOAuth(file, accountBExpired)
  gw.onGatewayPort(gateway.port, 1)
  assert.equal(await waitFor(() => gateway.state.tokenResponsesSent >= 1 && gateway.state.tokenRequests.length === 1), true, 'B expires into 503 backoff')
  // guardrail-exempt: negative-absence window verifying confirmed B does not clearOAuth
  await sleep(80)
  assert.equal(gateway.state.hotStatus, 'oauth-auto', 'confirmed same-email B converges and keeps its VAPID subject')
  assert.equal(gateway.state.hotRequests.filter((body) => body?.clearOAuth === true).length, 0)

  // B -> C with the same email, but C's confirmation fails: both keys stay
  // possible, so C entering backoff must clear the gateway OAuth slot.
  gateway.state.rejectHotSubjects.add(subject)
  const accountC = makeRecord('1111222233334444', 'C', now + 3_600_000)
  writePairingOAuth(file, accountC)
  gw.onGatewayPort(gateway.port, 1)
  assert.equal(
    await waitFor(() => gateway.state.hotResponsesSent >= 3 && gateway.state.hotRequests.filter((body) => body?.vapidSubject === subject).length >= 3),
    true,
    'failed same-email confirmation is still attempted',
  )
  await tick()
  assert.equal(gateway.state.hotStatus, 'oauth-auto', 'failed C confirmation leaves the previous subject applied')
  gateway.state.mode = '503'
  const accountCExpired = { ...accountC, expiresAt: now - 60_000, generation: 2 }
  writePairingOAuth(file, accountCExpired)
  gw.onGatewayPort(gateway.port, 1)
  assert.equal(
    await waitFor(() => gateway.state.hotRequests.some((body) => body?.clearOAuth === true)),
    true,
    'failed same-email C confirmation keeps A/B possible so C backoff clears OAuth',
  )
  assert.equal(gateway.state.hotStatus, 'missing')
  assert.deepEqual(readPairingOAuth(file), accountCExpired)
})
