/* dsh-zen-remote · official OAuth persistent renewal (single-flight refresh,
 * persist-before-swap, proactive background renewal, 401 retry, terminal vs
 * transient error separation, cold-start permit/hydration, shared handler).
 *
 * Drives the BUILT lib/ modules against an independent real local HTTP mock
 * gateway under os.tmpdir() state files: no internal mocks of the client or
 * the storage path, only the HTTP boundary and a fault-injection switch.
 */
'use strict'
const { test } = require('node:test')
const assert = require('node:assert')
const { createHash, randomBytes } = require('node:crypto')
const fs = require('node:fs')
const http = require('node:http')
const os = require('node:os')
const path = require('node:path')
const { pathToFileURL } = require('node:url')
const { createCleanupStack } = require('./helpers/cleanup.cjs')

const PAIRING_OAUTH_URL = pathToFileURL(path.join(__dirname, '..', 'lib', 'peer', 'pairing-oauth.js')).href
const STATE_STORE_URL = pathToFileURL(path.join(__dirname, '..', 'lib', 'state-store.js')).href
const CLIENT_ROUTES_URL = pathToFileURL(path.join(__dirname, '..', 'lib', 'client-routes.js')).href

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const GRACE_WINDOW_MS = 30_000
const WAIT_TIMEOUT_MS = 5000

function withRealTimeout(promise, label, timeoutMs = WAIT_TIMEOUT_MS) {
  let timer
  const timeout = new Promise((_, reject) => {
    timer = globalThis.setTimeout(() => {
      reject(new Error(`${label} timed out after ${timeoutMs}ms`))
    }, timeoutMs)
    if (typeof timer.unref === 'function') timer.unref()
  })
  return Promise.race([promise, timeout]).finally(() => {
    globalThis.clearTimeout(timer)
  })
}

function randomToken() {
  return randomBytes(32).toString('base64url')
}

function hashRefreshToken(token) {
  return createHash('sha256').update(String(token)).digest('hex')
}

function makeTempState(cleanup) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zr-oauth-renewal-'))
  const file = path.join(dir, 'zen-remote-state.json')
  cleanup.rmTempDir(dir)
  return file
}

function storageFor(mods, file) {
  return {
    load: () => mods.readPairingOAuth(file),
    save: (record) => mods.writePairingOAuth(file, record),
    clear: () => mods.writePairingOAuth(file, undefined),
  }
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = []
    req.on('data', (chunk) => chunks.push(chunk))
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
    req.on('error', reject)
  })
}

function sendGatewayJson(res, status, body) {
  const bytes = Buffer.from(JSON.stringify(body))
  res.writeHead(status, {
    'content-type': 'application/json',
    'content-length': String(bytes.length),
    connection: 'close',
  })
  res.end(bytes)
}

function closeServerGracefully(server, timeoutMs = 1000) {
  return new Promise((resolve) => {
    let settled = false
    const finish = () => {
      if (settled) return
      settled = true
      globalThis.clearTimeout(timer)
      resolve()
    }
    const timer = globalThis.setTimeout(() => {
      server.closeAllConnections?.()
    }, timeoutMs)
    if (typeof timer.unref === 'function') timer.unref()
    server.close(finish)
  })
}

function createManualTimers(clock) {
  let nextId = 1
  const pending = new Map()
  const waiters = []
  const notify = () => {
    const snapshot = waiters.splice(0)
    for (const fn of snapshot) fn()
  }
  return {
    pending,
    setTimeout(fn, ms = 0) {
      const id = nextId++
      pending.set(id, { fn, dueAt: clock.now + ms, ms })
      notify()
      return id
    },
    clearTimeout(id) {
      pending.delete(id)
    },
    waitForTimer(predicate = () => pending.size > 0, timeoutMs = WAIT_TIMEOUT_MS) {
      if ([...pending.values()].some((entry) => predicate(entry))) return Promise.resolve()
      return new Promise((resolve, reject) => {
        let settled = false
        let timeout
        const cleanup = () => {
          globalThis.clearTimeout(timeout)
          const index = waiters.indexOf(check)
          if (index >= 0) waiters.splice(index, 1)
        }
        const finish = () => {
          if (settled) return
          settled = true
          cleanup()
          resolve()
        }
        const check = () => {
          if (settled) return
          if ([...pending.values()].some((entry) => predicate(entry))) finish()
          else waiters.push(check)
        }
        timeout = globalThis.setTimeout(() => {
          if (settled) return
          settled = true
          cleanup()
          reject(new Error(`waitForTimer timed out after ${timeoutMs}ms`))
        }, timeoutMs)
        if (typeof timeout.unref === 'function') timeout.unref()
        waiters.push(check)
      })
    },
    advance(ms, maxSteps = 1000) {
      const target = clock.now + ms
      clock.now = target
      let steps = 0
      for (;;) {
        let dueId
        let dueEntry
        for (const [id, entry] of pending) {
          if (entry.dueAt > target) continue
          if (dueEntry === undefined || entry.dueAt < dueEntry.dueAt) {
            dueId = id
            dueEntry = entry
          }
        }
        if (dueEntry === undefined) break
        steps += 1
        if (steps > maxSteps) throw new Error('manual timer spin detected')
        pending.delete(dueId)
        dueEntry.fn()
      }
    },
  }
}

async function waitFor(predicate, timeoutMs = 2500, stepMs = 10) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (predicate()) return true
    await sleep(stepMs)
  }
  return predicate()
}

/** Real local HTTP gateway with fault injection and refresh-token rotation
 * grace-window semantics. Independent of the plugin implementation. */
async function startMockGateway(options = {}) {
  const state = {
    mode: options.mode ?? 'ok',
    refreshDelayMs: options.refreshDelayMs ?? 0,
    businessDelayMs: options.businessDelayMs ?? 0,
    now: options.now ?? (() => Date.now()),
    grantId: options.grantId ?? randomBytes(8).toString('hex'),
    responseGrantId: options.responseGrantId,
    expiresIn: options.expiresIn ?? 1800,
    refreshExpiresIn: options.refreshExpiresIn ?? 30 * 24 * 60 * 60,
    accessToken: options.accessToken ?? randomToken(),
    refreshToken: options.refreshToken ?? randomToken(),
    acceptAccess: options.acceptInitialAccess ?? true,
    grace: undefined,
    seenRefreshHashes: new Set(),
    familyRevoked: false,
    reuseDetected: false,
    refreshRequests: [],
    revokeRequests: [],
    networksRequests: [],
    profileRequests: [],
    permitRequests: [],
    rotations: 0,
  }
  const initialAccessToken = state.accessToken
  const initialRefreshToken = state.refreshToken
  const acceptedAccess = new Set(state.acceptAccess ? [state.accessToken] : [])
  const refreshWaiters = []
  let server

  const rotate = () => {
    const previousRefresh = state.refreshToken
    const nextAccess = randomToken()
    const nextRefresh = randomToken()
    state.accessToken = nextAccess
    state.refreshToken = nextRefresh
    const previousHash = hashRefreshToken(previousRefresh)
    state.seenRefreshHashes.add(previousHash)
    state.grace = {
      hash: previousHash,
      pair: { access: nextAccess, refresh: nextRefresh },
      graceExpiresAt: state.now() + GRACE_WINDOW_MS,
      consumed: false,
    }
    acceptedAccess.clear()
    acceptedAccess.add(nextAccess)
    state.rotations += 1
    return state.grace.pair
  }

  const authorize = (req) => {
    if (state.familyRevoked) return false
    const auth = String(req.headers.authorization ?? '')
    const token = auth.startsWith('Bearer ') ? auth.slice(7) : ''
    if (token === '' || !acceptedAccess.has(token)) return false
    if (state.grace !== undefined && state.grace.pair.access === token) state.grace.consumed = true
    return true
  }

  const respondBusiness = async (res, status, payload) => {
    if (state.businessDelayMs > 0) await sleep(state.businessDelayMs)
    sendGatewayJson(res, status, payload)
  }

  server = http.createServer((req, res) => {
    void (async () => {
      const url = new URL(String(req.url), 'http://127.0.0.1')
      const pathname = url.pathname
      const raw = await readJsonBody(req)
      let body = null
      if (raw !== '') {
        try { body = JSON.parse(raw) } catch { body = null }
      }
      if (pathname === '/api/v1/oauth/token' && req.method === 'POST') {
        const token = body?.refresh_token
        state.refreshRequests.push({ body, headers: req.headers, at: state.now() })
        for (let i = refreshWaiters.length - 1; i >= 0; i -= 1) {
          if (state.refreshRequests.length >= refreshWaiters[i].count) {
            const waiter = refreshWaiters.splice(i, 1)[0]
            waiter.resolve()
          }
        }
        if (state.mode === '503') {
          sendGatewayJson(res, 503, { ok: false, error: { code: 'gateway-unavailable' } })
          return
        }
        if (state.mode === '429') {
          sendGatewayJson(res, 429, { ok: false, error: { code: 'temporarily_unavailable' } })
          return
        }
        if (state.mode === 'invalid_grant' || state.mode === 'unauthorized_client' || state.mode === 'invalid_token') {
          const status = state.mode === 'invalid_grant' ? 400 : 401
          sendGatewayJson(res, status, { ok: false, error: { code: state.mode } })
          return
        }
        if (state.mode === 'drop') {
          req.socket.destroy()
          return
        }
        if (state.familyRevoked) {
          sendGatewayJson(res, 401, { ok: false, error: { code: 'invalid_grant' } })
          return
        }
        let pair
        if (token === state.refreshToken) {
          pair = rotate()
        } else if (typeof token === 'string' && state.seenRefreshHashes.has(hashRefreshToken(token))) {
          if (
            state.grace !== undefined
            && state.grace.hash === hashRefreshToken(token)
            && !state.grace.consumed
            && state.now() <= state.grace.graceExpiresAt
          ) {
            pair = state.grace.pair
          } else {
            state.reuseDetected = true
            state.familyRevoked = true
            sendGatewayJson(res, 401, { ok: false, error: { code: 'invalid_grant' } })
            return
          }
        } else {
          sendGatewayJson(res, 400, { ok: false, error: { code: 'invalid_grant' } })
          return
        }
        if (state.mode === 'rotate_drop') {
          req.socket.destroy()
          return
        }
        if (state.refreshDelayMs > 0) await sleep(state.refreshDelayMs)
        sendGatewayJson(res, 200, {
          ok: true,
          data: {
            access_token: pair.access,
            token_type: 'Bearer',
            expires_in: state.expiresIn,
            refresh_token: pair.refresh,
            refresh_expires_in: state.refreshExpiresIn,
            grant_id: state.responseGrantId ?? state.grantId,
          },
        })
        return
      }
      if (pathname === '/api/v1/oauth/revoke' && req.method === 'POST') {
        state.revokeRequests.push({ body, headers: req.headers })
        sendGatewayJson(res, 200, { ok: true, data: null })
        return
      }
      if (pathname === '/api/v1/oauth/cancel' && req.method === 'POST') {
        sendGatewayJson(res, 200, { ok: true, data: null })
        return
      }
      if (pathname === '/api/v1/oauth/networks' && req.method === 'GET') {
        const authorized = authorize(req)
        state.networksRequests.push({ headers: req.headers, authorized })
        if (!authorized) {
          await respondBusiness(res, 401, { ok: false, error: { code: 'invalid_token' } })
          return
        }
        await respondBusiness(res, 200, { ok: true, data: [{ id: '0123456789abcdef', name: 'main', admissionMode: 'both' }] })
        return
      }
      if (pathname === '/api/v1/oauth/profile' && req.method === 'GET') {
        const authorized = authorize(req)
        state.profileRequests.push({ headers: req.headers, authorized })
        if (!authorized) {
          await respondBusiness(res, 401, { ok: false, error: { code: 'invalid_token' } })
          return
        }
        await respondBusiness(res, 200, { ok: true, data: { email: 'user@example.com' } })
        return
      }
      if (pathname === '/api/v1/oauth/networks/0123456789abcdef/permit' && req.method === 'POST') {
        const authorized = authorize(req)
        state.permitRequests.push({ headers: req.headers, body, authorized })
        if (!authorized) {
          await respondBusiness(res, 401, { ok: false, error: { code: 'invalid_token' } })
          return
        }
        await respondBusiness(res, 200, { ok: true, data: { permit: randomToken() } })
        return
      }
      if (pathname === '/api/v1/oauth/networks/0123456789abcdef/relays' && req.method === 'GET') {
        if (!authorize(req)) {
          sendGatewayJson(res, 401, { ok: false, error: { code: 'invalid_token' } })
          return
        }
        sendGatewayJson(res, 200, { ok: true, data: [] })
        return
      }
      sendGatewayJson(res, 404, { ok: false, error: { code: 'not_found' } })
    })().catch(() => { try { res.destroy() } catch {} })
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const port = server.address().port
  const url = `http://127.0.0.1:${port}`
  return {
    state,
    initialAccessToken,
    initialRefreshToken,
    url,
    origin: url,
    setMode(mode) { state.mode = mode },
    waitForRefresh(count = 1, timeoutMs = WAIT_TIMEOUT_MS) {
      if (state.refreshRequests.length >= count) return Promise.resolve()
      return new Promise((resolve, reject) => {
        let settled = false
        let timer
        const finish = (error) => {
          if (settled) return
          settled = true
          globalThis.clearTimeout(timer)
          if (error !== undefined) reject(error)
          else resolve()
        }
        const waiter = { count, resolve: () => finish() }
        timer = globalThis.setTimeout(() => {
          const index = refreshWaiters.indexOf(waiter)
          if (index >= 0) refreshWaiters.splice(index, 1)
          finish(new Error(`waitForRefresh(${count}) timed out after ${timeoutMs}ms`))
        }, timeoutMs)
        if (typeof timer.unref === 'function') timer.unref()
        refreshWaiters.push(waiter)
      })
    },
    close() {
      return closeServerGracefully(server)
    },
  }
}

function seedRecord(mods, file, gateway, overrides = {}) {
  const now = Date.now()
  const record = {
    gateway: gateway.origin,
    token: gateway.initialAccessToken,
    expiresAt: now + 30 * 60_000,
    refreshToken: gateway.initialRefreshToken,
    refreshExpiresAt: now + 30 * 24 * 60 * 60_000,
    grantId: gateway.state.grantId,
    generation: 1,
    ...overrides,
  }
  mods.writePairingOAuth(file, record)
  return record
}

test('restart with expired access token refreshes silently for status, networks, profile and cold-start permit', async (t) => {
  const mods = {
    ...(await import(PAIRING_OAUTH_URL)),
    ...(await import(STATE_STORE_URL)),
  }
  const cleanup = createCleanupStack(t)
  const gateway = await startMockGateway({ acceptInitialAccess: false })
  cleanup.add(() => gateway.close())
  const file = makeTempState(cleanup)
  const now = Date.now()
  const seeded = seedRecord(mods, file, gateway, {
    expiresAt: now - 30 * 60_000,
    refreshExpiresAt: now + 30 * 24 * 60 * 60_000,
  })
  const client = new mods.PairingOAuthClient(fetch, storageFor(mods, file))
  cleanup.add(() => client.dispose())

  // Before touching the network, sync status must not misreport the refreshable
  // credential as expired (that is what used to force a needless re-login).
  assert.equal(client.status().state, 'ready')

  const status = await client.status({ refresh: true })
  assert.equal(status.state, 'ready')
  assert.ok(status.expiresAt > now, 'status({refresh:true}) renewed the access token')
  assert.equal(gateway.state.refreshRequests.length, 1)
  const firstBody = gateway.state.refreshRequests[0].body
  assert.deepEqual(firstBody, {
    client_id: 'zen-remote-pairing',
    grant_type: 'refresh_token',
    refresh_token: seeded.refreshToken,
  })
  const persisted = mods.readPairingOAuth(file)
  assert.ok(persisted)
  assert.notEqual(persisted.token, seeded.token)
  assert.notEqual(persisted.refreshToken, seeded.refreshToken)
  assert.equal(persisted.generation, 2)
  assert.equal(persisted.grantId, gateway.state.grantId)

  const networks = await client.networks()
  assert.deepEqual(networks, [{ id: '0123456789abcdef', name: 'main', admissionMode: 'both' }])
  const profile = await client.profile()
  assert.equal(profile.email, 'user@example.com')
  assert.equal(gateway.state.refreshRequests.length, 1, 'valid fresh token serves business calls without another refresh')

  // Cold-start permit(): a brand-new instance must wait for hydration/refresh
  // before reading the gateway, never answering 502 invalid-permit.
  const gatewayB = await startMockGateway({ acceptInitialAccess: false })
  cleanup.add(() => gatewayB.close())
  const fileB = makeTempState(cleanup)
  seedRecord(mods, fileB, gatewayB, { expiresAt: Date.now() - 30 * 60_000, generation: 1 })
  const cold = new mods.PairingOAuthClient(fetch, storageFor(mods, fileB))
  cleanup.add(() => cold.dispose())
  const permit = await cold.permit('0123456789abcdef', 'a'.repeat(64))
  assert.equal(permit.gateway.origin, gatewayB.origin)
  assert.match(permit.permit, /^[A-Za-z0-9_-]{43}$/)
  assert.equal(gatewayB.state.refreshRequests.length, 1)
  assert.equal(gatewayB.state.permitRequests.at(-1)?.body?.public_key, 'a'.repeat(64))
})

test('five concurrent entry points share the single-flight refresh lock and issue exactly one /token request', async (t) => {
  const mods = {
    ...(await import(PAIRING_OAUTH_URL)),
    ...(await import(STATE_STORE_URL)),
  }
  const cleanup = createCleanupStack(t)
  const gateway = await startMockGateway({ acceptInitialAccess: false, refreshDelayMs: 40 })
  cleanup.add(() => gateway.close())
  const file = makeTempState(cleanup)
  const now = Date.now()
  seedRecord(mods, file, gateway, { expiresAt: now - 30 * 60_000 })
  const client = new mods.PairingOAuthClient(fetch, storageFor(mods, file))
  cleanup.add(() => client.dispose())

  const results = await Promise.all([
    client.networks(),
    client.profile(),
    client.relays('0123456789abcdef'),
    client.status({ refresh: true }),
    client.permit('0123456789abcdef', 'b'.repeat(64)),
  ])
  assert.equal(gateway.state.refreshRequests.length, 1, 'five concurrent callers coalesced into one refresh')
  assert.equal(results[0][0].id, '0123456789abcdef')
  assert.equal(results[1].email, 'user@example.com')
  assert.deepEqual(results[2], [])
  assert.equal(results[3].state, 'ready')
  assert.equal(results[4].gateway.origin, gateway.origin)
  const newToken = mods.readPairingOAuth(file).token
  for (const request of [...gateway.state.networksRequests, ...gateway.state.profileRequests, ...gateway.state.permitRequests]) {
    assert.equal(request.headers.authorization, `Bearer ${newToken}`)
  }
  assert.equal(gateway.state.reuseDetected, false, 'single-flight never replays a consumed refresh token')
})

test('a dropped rotation response keeps the old refresh token; a fresh instance recovers through the 30s grace window', async (t) => {
  const mods = {
    ...(await import(PAIRING_OAUTH_URL)),
    ...(await import(STATE_STORE_URL)),
  }
  const cleanup = createCleanupStack(t)
  const gateway = await startMockGateway({ acceptInitialAccess: false, mode: 'rotate_drop' })
  cleanup.add(() => gateway.close())
  const file = makeTempState(cleanup)
  const seeded = seedRecord(mods, file, gateway, { expiresAt: Date.now() - 30 * 60_000 })
  const first = new mods.PairingOAuthClient(fetch, storageFor(mods, file))
  cleanup.add(() => first.dispose())
  const statusAfterDrop = await first.status({ refresh: true })
  assert.equal(statusAfterDrop.state, 'ready', 'transient refresh failure does not collapse the session to expired')
  assert.equal(gateway.state.refreshRequests.length, 1)
  assert.equal(gateway.state.rotations, 1, 'the gateway rotated before its response was dropped')
  const kept = mods.readPairingOAuth(file)
  assert.equal(kept.token, seeded.token, 'old access token stays persisted before a successful response')
  assert.equal(kept.refreshToken, seeded.refreshToken, 'old refresh token stays persisted for grace retry')
  first.dispose()

  gateway.setMode('ok')
  const restarted = new mods.PairingOAuthClient(fetch, storageFor(mods, file))
  cleanup.add(() => restarted.dispose())
  const networks = await restarted.networks()
  assert.equal(networks.length, 1)
  assert.equal(gateway.state.refreshRequests.length, 2)
  assert.equal(gateway.state.refreshRequests[1].body.refresh_token, seeded.refreshToken, 'retry reuses the old refresh token inside the grace window')
  const recovered = mods.readPairingOAuth(file)
  assert.notEqual(recovered.token, seeded.token)
  assert.notEqual(recovered.refreshToken, seeded.refreshToken)
  assert.equal(recovered.generation, 2)
  assert.equal(gateway.state.reuseDetected, false)
})

test('503, 429 and network drop never clear persisted credentials; background backoff recovers automatically', async (t) => {
  const mods = {
    ...(await import(PAIRING_OAUTH_URL)),
    ...(await import(STATE_STORE_URL)),
  }
  const cleanup = createCleanupStack(t)
  for (const fault of ['503', '429', 'drop']) {
    const clock = { now: Date.now() }
    const timers = createManualTimers(clock)
    const gateway = await startMockGateway({ acceptInitialAccess: false, mode: fault, now: () => clock.now })
    cleanup.add(() => gateway.close())
    const file = makeTempState(cleanup)
    const seeded = seedRecord(mods, file, gateway, {
      expiresAt: clock.now - 30 * 60_000,
      refreshExpiresAt: clock.now + 30 * 24 * 60 * 60_000,
    })
    const baseStorage = storageFor(mods, file)
    let resolveRecovered
    const recoveredPromise = new Promise((resolve) => { resolveRecovered = resolve })
    const storage = {
      load: () => baseStorage.load(),
      save: (record) => {
        baseStorage.save(record)
        if (record.token !== seeded.token) resolveRecovered(record)
      },
      clear: () => baseStorage.clear(),
    }
    const client = new mods.PairingOAuthClient(fetch, storage, {
      now: () => clock.now,
      setTimeout: timers.setTimeout,
      clearTimeout: timers.clearTimeout,
      backoffMs: [40, 80, 160],
      heartbeatMs: 60_000,
      random: () => 0.5,
    })
    cleanup.add(() => client.dispose())
    const firstAttempt = gateway.waitForRefresh(1)
    client.startBackgroundRenewal()
    await firstAttempt
    await assert.rejects(() => client.networks(), (error) => error && error.name !== 'AssertionError', `${fault}: foreground call fails while the gateway is unhealthy`)
    const preserved = mods.readPairingOAuth(file)
    assert.equal(preserved?.refreshToken, seeded.refreshToken, `${fault}: 503/429/drop must never clear the refresh token`)
    assert.equal(preserved?.generation, 1, `${fault}: failed refresh never bumps the persisted generation`)
    assert.equal(client.status().state, 'ready', `${fault}: transient outage is not reported as terminal expiry`)

    await timers.waitForTimer(() => [...timers.pending.values()].some((entry) => entry.ms >= 1_000 && entry.ms <= 60_000))
    gateway.setMode('ok')
    timers.advance(2_000)
    await withRealTimeout(recoveredPromise, `${fault}: recovery`)
    const recovered = mods.readPairingOAuth(file)
    assert.notEqual(recovered.token, seeded.token, `${fault}: backoff retries and renews once the gateway recovers`)
    assert.equal(recovered.refreshToken, gateway.state.refreshToken)
    assert.equal(recovered.generation, 2)
    assert.equal(gateway.state.refreshRequests.length >= 2, true)
  }
})

test('terminal invalid_grant clears pairingOAuth, stops backoff and reports expired', async (t) => {
  const mods = {
    ...(await import(PAIRING_OAUTH_URL)),
    ...(await import(STATE_STORE_URL)),
  }
  const cleanup = createCleanupStack(t)
  const gateway = await startMockGateway({ acceptInitialAccess: false, mode: 'invalid_grant' })
  cleanup.add(() => gateway.close())
  const file = makeTempState(cleanup)
  seedRecord(mods, file, gateway, { expiresAt: Date.now() - 30 * 60_000 })
  const client = new mods.PairingOAuthClient(fetch, storageFor(mods, file), {
    backoffMs: [20, 40],
    heartbeatMs: 20,
    random: () => 0.5,
  })
  cleanup.add(() => client.dispose())
  client.startBackgroundRenewal()
  assert.equal(await waitFor(() => gateway.state.refreshRequests.length >= 1), true)
  assert.equal(await waitFor(() => mods.readPairingOAuth(file) === undefined), true, 'terminal invalid_grant clears the persisted pairingOAuth block')
  assert.equal(await waitFor(() => client.status().state === 'expired'), true)
  const attemptsAtTerminal = gateway.state.refreshRequests.length
  await sleep(120)
  assert.equal(gateway.state.refreshRequests.length, attemptsAtTerminal, 'terminal failure stops the backoff loop')

  // Foreground path rejects with the terminal code and also clears + expires.
  gateway.setMode('unauthorized_client')
  const fileB = makeTempState(cleanup)
  seedRecord(mods, fileB, gateway, { expiresAt: Date.now() - 30 * 60_000 })
  const foreground = new mods.PairingOAuthClient(fetch, storageFor(mods, fileB))
  cleanup.add(() => foreground.dispose())
  await assert.rejects(() => foreground.networks(), (error) => error?.code === 'unauthorized_client')
  assert.equal(mods.readPairingOAuth(fileB), undefined)
  assert.equal(foreground.status().state, 'expired')
})

test('fake-clock +8h and +10d sleep jumps trigger one background renewal per wake within one heartbeat', async (t) => {
  const mods = {
    ...(await import(PAIRING_OAUTH_URL)),
    ...(await import(STATE_STORE_URL)),
  }
  const cleanup = createCleanupStack(t)
  const gateway = await startMockGateway({ acceptInitialAccess: true })
  cleanup.add(() => gateway.close())
  const file = makeTempState(cleanup)
  const clock = { now: Date.now() }
  const seeded = seedRecord(mods, file, gateway, {
    expiresAt: clock.now + 30 * 60_000,
    refreshExpiresAt: clock.now + 30 * 24 * 60 * 60_000,
  })
  const client = new mods.PairingOAuthClient(fetch, storageFor(mods, file), {
    now: () => clock.now,
    random: () => 0.5,
    heartbeatMs: 20,
    earlyExpiryCapMs: 5 * 60_000,
  })
  cleanup.add(() => client.dispose())
  client.startBackgroundRenewal()
  await sleep(70)
  assert.equal(gateway.state.refreshRequests.length, 0, 'fresh token outside earlyExpiry does not refresh')

  clock.now += 8 * 60 * 60_000
  const wake8Start = Date.now()
  assert.equal(await waitFor(() => gateway.state.refreshRequests.length === 1, 500, 5), true, '+8h wake triggers renewal')
  const wake8LatencyMs = Date.now() - wake8Start
  assert.ok(wake8LatencyMs < 400, `renewal stayed bounded to heartbeat cycles (${wake8LatencyMs}ms)`)
  assert.equal(gateway.state.refreshRequests[0].body.refresh_token, seeded.refreshToken)
  assert.equal(await waitFor(() => mods.readPairingOAuth(file)?.token !== seeded.token, 500, 5), true)
  await sleep(70)
  assert.equal(gateway.state.refreshRequests.length, 1, 'no thundering herd after the first wake cycle')

  clock.now += 10 * 24 * 60 * 60_000
  assert.equal(await waitFor(() => gateway.state.refreshRequests.length === 2, 500, 5), true, '+10d wake triggers renewal')
  await sleep(70)
  assert.equal(gateway.state.refreshRequests.length, 2, 'no duplicate refresh from later heartbeats')
  client.dispose()
  clock.now += 30 * 24 * 60 * 60_000
  await sleep(80)
  assert.equal(gateway.state.refreshRequests.length, 2, 'disposed client leaves no timers behind')
})

test('a 401 from a business request refreshes once and retries the original request, and explicit cancel revokes the whole family', async (t) => {
  const mods = {
    ...(await import(PAIRING_OAUTH_URL)),
    ...(await import(STATE_STORE_URL)),
  }
  const cleanup = createCleanupStack(t)
  const gateway = await startMockGateway({ acceptInitialAccess: false })
  cleanup.add(() => gateway.close())
  const file = makeTempState(cleanup)
  seedRecord(mods, file, gateway, { expiresAt: Date.now() + 10 * 60_000 })
  const client = new mods.PairingOAuthClient(fetch, storageFor(mods, file))
  cleanup.add(() => client.dispose())
  const networks = await client.networks()
  assert.equal(networks.length, 1)
  assert.equal(gateway.state.refreshRequests.length, 1, '401 triggered exactly one refresh')
  assert.equal(gateway.state.networksRequests.length, 2, 'original business request retried once')
  assert.notEqual(gateway.state.networksRequests[0].headers.authorization, gateway.state.networksRequests[1].headers.authorization)
  assert.equal(mods.readPairingOAuth(file).generation, 2)

  const beforeRevoke = mods.readPairingOAuth(file)
  await client.cancel()
  assert.equal(mods.readPairingOAuth(file), undefined)
  assert.equal(client.status().state, 'canceled')
  assert.equal(gateway.state.revokeRequests.length, 1)
  const revoke = gateway.state.revokeRequests[0]
  assert.equal(revoke.headers.authorization, `Bearer ${beforeRevoke.token}`)
  assert.deepEqual(revoke.body, {
    refresh_token: beforeRevoke.refreshToken,
    token_type_hint: 'refresh_token',
  })
})

test('legacy gateway without refresh_token degrades to single-token persistence and sends refresh:true request', async (t) => {
  const { PairingOAuthClient } = await import(PAIRING_OAUTH_URL)
  const access = randomToken()
  const tokenBodies = []
  const revoked = []
  let networksAuth = ''
  const fetchMock = async (url, init = {}) => {
    const pathname = new URL(String(url)).pathname
    if (pathname === '/api/v1/oauth/device') {
      return new Response(JSON.stringify({
        ok: true,
        data: {
          device_code: 'd'.repeat(43),
          user_code: 'ABCD-EFGH',
          verification_uri: '/pairing-authorization',
          interval: 5,
        },
      }), { status: 200 })
    }
    if (pathname === '/api/v1/oauth/token') {
      const body = JSON.parse(String(init.body ?? '{}'))
      tokenBodies.push(body)
      return new Response(JSON.stringify({
        ok: true,
        data: { access_token: access, token_type: 'Bearer', expires_in: 3600 },
      }), { status: 200 })
    }
    if (pathname === '/api/v1/oauth/networks') {
      networksAuth = String(init.headers?.authorization ?? '')
      return new Response(JSON.stringify({ ok: true, data: [] }), { status: 200 })
    }
    if (pathname === '/api/v1/oauth/revoke') {
      revoked.push({ authorization: init.headers?.authorization ?? '', body: JSON.parse(String(init.body ?? '{}')) })
      return new Response(JSON.stringify({ ok: true, data: null }), { status: 200 })
    }
    throw new Error(`unexpected fetch: ${pathname}`)
  }
  let saved
  const storage = {
    load: () => saved,
    save: (record) => { saved = record },
    clear: () => { saved = undefined },
  }
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const client = new PairingOAuthClient(fetchMock, storage)
  t.after(() => client.dispose())
  await client.start({ gateway: 'https://gateway.example.net', deviceName: 'legacy-device', mode: 'device' })
  assert.equal(client.status().state, 'pending')
  t.mock.timers.tick(5000)
  for (let i = 0; i < 6; i += 1) await new Promise((resolve) => setImmediate(resolve))
  assert.equal(client.status().state, 'ready')
  assert.equal(tokenBodies.length, 1)
  assert.equal(tokenBodies[0].persistent, true)
  assert.equal(tokenBodies[0].refresh, true, 'authorization/device grants request refresh:true')
  assert.equal(tokenBodies[0].client_id, 'zen-remote-pairing')
  assert.equal(saved.token, access)
  assert.equal(Object.hasOwn(saved, 'refreshToken'), false)
  assert.equal(Object.hasOwn(saved, 'refreshExpiresAt'), false)
  assert.equal(saved.generation, 1)

  // Start background renewal: a legacy single token has no refresh path; the
  // heartbeat does not invent a /token refresh.
  client.startBackgroundRenewal()
  for (let i = 0; i < 4; i += 1) await new Promise((resolve) => setImmediate(resolve))
  assert.equal(tokenBodies.length, 1)
  await client.networks()
  assert.equal(networksAuth, `Bearer ${access}`)
  await client.cancel()
  assert.deepEqual(revoked, [{ authorization: `Bearer ${access}`, body: {} }])
})

test('shared pairingClient across web and CLI handler instances coalesces status hydration refresh', async (t) => {
  const mods = {
    ...(await import(PAIRING_OAUTH_URL)),
    ...(await import(STATE_STORE_URL)),
    ...(await import(CLIENT_ROUTES_URL)),
  }
  const cleanup = createCleanupStack(t)
  const gateway = await startMockGateway({ acceptInitialAccess: false, refreshDelayMs: 30 })
  cleanup.add(() => gateway.close())
  const file = makeTempState(cleanup)
  seedRecord(mods, file, gateway, { expiresAt: Date.now() - 30 * 60_000, refreshExpiresAt: Date.now() + 30 * 24 * 60 * 60_000 })
  const shared = new mods.PairingOAuthClient(fetch, storageFor(mods, file))
  cleanup.add(() => shared.dispose())
  const engine = { pairingIdentity: () => ({ publicKeyHex: 'a'.repeat(64), deviceName: 'peer-device' }) }
  const options = {
    admit: () => ({ peer: {} }),
    getRowConfig: () => ({ role: 'peer' }),
    getPeerEngine: () => engine,
    pairingClient: shared,
  }
  const startHandlerServer = async () => {
    const handler = mods.createClientHandler(options)
    const server = http.createServer((req, res) => {
      res.setHeader('connection', 'close')
      void handler(req, res)
    })
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
    return server
  }
  const web = await startHandlerServer()
  const cli = await startHandlerServer()
  cleanup.add(async () => {
    for (const server of [web, cli]) {
      await closeServerGracefully(server)
    }
  })
  const postStatus = (port) => fetch(`http://127.0.0.1:${port}${mods.CLIENT_PEER_PAIRING_ROUTE}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ action: 'status' }),
  }).then(async (response) => ({ status: response.status, body: await response.json() }))
  const [webRes, cliRes] = await Promise.all([postStatus(web.address().port), postStatus(cli.address().port)])
  for (const res of [webRes, cliRes]) {
    assert.equal(res.status, 200)
    assert.equal(res.body.ok, true)
    assert.equal(res.body.state, 'ready')
    assert.ok(res.body.expiresAt > Date.now())
  }
  assert.equal(gateway.state.refreshRequests.length, 1, 'web + CLI handlers share one single-flight refresh')
  assert.equal(mods.readPairingOAuth(file).generation, 2)
})

test('persist-before-swap keeps memory and disk on the old pair when the atomic save fails, then recovers through grace retry', async (t) => {
  const mods = {
    ...(await import(PAIRING_OAUTH_URL)),
    ...(await import(STATE_STORE_URL)),
  }
  const cleanup = createCleanupStack(t)
  const gateway = await startMockGateway({ acceptInitialAccess: false })
  cleanup.add(() => gateway.close())
  const file = makeTempState(cleanup)
  const seeded = seedRecord(mods, file, gateway, { expiresAt: Date.now() - 30 * 60_000 })
  let failSave = true
  const storage = {
    load: () => mods.readPairingOAuth(file),
    save: (record) => {
      if (failSave) throw new Error('disk full')
      mods.writePairingOAuth(file, record)
    },
    clear: () => mods.writePairingOAuth(file, undefined),
  }
  const client = new mods.PairingOAuthClient(fetch, storage)
  cleanup.add(() => client.dispose())
  await assert.rejects(() => client.networks(), (error) => error?.code === 'storage-unavailable')
  assert.deepEqual(mods.readPairingOAuth(file), seeded, 'failed save leaves the persisted record untouched')
  assert.equal(client.status().state, 'ready', 'failed save does not swap the in-memory flow or collapse it')
  assert.equal(gateway.state.refreshRequests.length, 1)
  assert.equal(gateway.state.rotations, 1, 'gateway rotated but client never consumed/persisted the response')

  failSave = false
  const networks = await client.networks()
  assert.equal(networks.length, 1)
  assert.equal(gateway.state.refreshRequests.length, 2)
  assert.equal(gateway.state.refreshRequests[1].body.refresh_token, seeded.refreshToken, 'retry uses the old refresh token inside grace')
  assert.notEqual(mods.readPairingOAuth(file).token, seeded.token)
  assert.equal(mods.readPairingOAuth(file).generation, 2)
  assert.equal(gateway.state.reuseDetected, false)
})

test('a newer external storage generation during an in-flight refresh is adopted instead of overwritten', async (t) => {
  const mods = {
    ...(await import(PAIRING_OAUTH_URL)),
    ...(await import(STATE_STORE_URL)),
  }
  const cleanup = createCleanupStack(t)
  const gateway = await startMockGateway({ acceptInitialAccess: false, refreshDelayMs: 60 })
  cleanup.add(() => gateway.close())
  const file = makeTempState(cleanup)
  const now = Date.now()
  seedRecord(mods, file, gateway, { expiresAt: now - 30 * 60_000, generation: 1 })
  const client = new mods.PairingOAuthClient(fetch, storageFor(mods, file))
  cleanup.add(() => client.dispose())
  const refreshPromise = client.status({ refresh: true })
  assert.equal(await waitFor(() => gateway.state.refreshRequests.length === 1, 1000, 5), true)
  const externalToken = randomToken()
  const externalRefresh = randomToken()
  const externalRecord = {
    gateway: gateway.origin,
    token: externalToken,
    expiresAt: Date.now() + 30 * 60_000,
    refreshToken: externalRefresh,
    refreshExpiresAt: Date.now() + 30 * 24 * 60 * 60_000,
    grantId: gateway.state.grantId,
    generation: 7,
  }
  mods.writePairingOAuth(file, externalRecord)
  const status = await refreshPromise
  assert.equal(status.state, 'ready')
  assert.deepEqual(mods.readPairingOAuth(file), externalRecord, 'stale in-flight refresh result never overwrote the newer generation')
  assert.equal(client.status().expiresAt, externalRecord.expiresAt)
})

test('refreshExpiresAt in the past is terminal: clears storage and reports expired without a refresh call', async (t) => {
  const mods = {
    ...(await import(PAIRING_OAUTH_URL)),
    ...(await import(STATE_STORE_URL)),
  }
  const cleanup = createCleanupStack(t)
  const gateway = await startMockGateway({ acceptInitialAccess: false })
  cleanup.add(() => gateway.close())
  const file = makeTempState(cleanup)
  const now = Date.now()
  seedRecord(mods, file, gateway, {
    expiresAt: now - 30 * 60_000,
    refreshExpiresAt: now - 1000,
  })
  const client = new mods.PairingOAuthClient(fetch, storageFor(mods, file))
  cleanup.add(() => client.dispose())
  const status = await client.status({ refresh: true })
  assert.equal(status.state, 'expired')
  assert.equal(mods.readPairingOAuth(file), undefined)
  assert.equal(gateway.state.refreshRequests.length, 0, 'idle-expired refresh token is never sent')
  await assert.rejects(() => client.networks(), (error) => error?.code === 'not-authorized' || error?.code === 'expired_token')

  // Even with an unexpired access token, an idle-expired refresh token ends
  // the session and clears the persisted block.
  const fileB = makeTempState(cleanup)
  seedRecord(mods, fileB, gateway, {
    expiresAt: now + 10 * 60_000,
    refreshExpiresAt: now - 1000,
  })
  const clientB = new mods.PairingOAuthClient(fetch, storageFor(mods, fileB))
  cleanup.add(() => clientB.dispose())
  assert.equal((await clientB.status({ refresh: true })).state, 'expired')
  assert.equal(mods.readPairingOAuth(fileB), undefined)
  assert.equal(gateway.state.refreshRequests.length, 0)
})

test('startBackgroundRenewal immediately hydrates an overdue persisted record without any foreground call', async (t) => {
  const mods = {
    ...(await import(PAIRING_OAUTH_URL)),
    ...(await import(STATE_STORE_URL)),
  }
  const cleanup = createCleanupStack(t)
  const gateway = await startMockGateway({ acceptInitialAccess: false })
  cleanup.add(() => gateway.close())
  const file = makeTempState(cleanup)
  const seeded = seedRecord(mods, file, gateway, { expiresAt: Date.now() - 30 * 60_000 })
  const client = new mods.PairingOAuthClient(fetch, storageFor(mods, file))
  cleanup.add(() => client.dispose())
  client.startBackgroundRenewal()
  assert.equal(await waitFor(() => mods.readPairingOAuth(file)?.token !== seeded.token), true, 'background startup renewal persisted a fresh token')
  assert.equal(gateway.state.refreshRequests.length, 1)
  assert.equal(mods.readPairingOAuth(file).generation, 2)

  // Also renew when the access token is still valid but inside earlyExpiry.
  const gatewayB = await startMockGateway({ acceptInitialAccess: true })
  cleanup.add(() => gatewayB.close())
  const fileB = makeTempState(cleanup)
  const seededB = seedRecord(mods, fileB, gatewayB, { expiresAt: Date.now() + 2 * 60_000 })
  const clientB = new mods.PairingOAuthClient(fetch, storageFor(mods, fileB))
  cleanup.add(() => clientB.dispose())
  clientB.startBackgroundRenewal()
  assert.equal(await waitFor(() => mods.readPairingOAuth(fileB)?.token !== seededB.token), true, 'earlyExpiry startup renewal persisted a fresh token')
  assert.equal(gatewayB.state.refreshRequests.length, 1)
})

test('MF-01: 401 during an in-flight account or gateway switch never refreshes or retries against the new identity', async (t) => {
  const mods = {
    ...(await import(PAIRING_OAUTH_URL)),
    ...(await import(STATE_STORE_URL)),
  }
  const cleanup = createCleanupStack(t)
  for (const mode of ['account', 'gateway']) {
    const gateway = await startMockGateway({ acceptInitialAccess: false, businessDelayMs: 60 })
    const other = mode === 'gateway' ? await startMockGateway({ acceptInitialAccess: true }) : undefined
    cleanup.add(() => gateway.close())
    if (other !== undefined) cleanup.add(() => other.close())
    const file = makeTempState(cleanup)
    seedRecord(mods, file, gateway, { expiresAt: Date.now() + 10 * 60_000 })
    const client = new mods.PairingOAuthClient(fetch, storageFor(mods, file))
    cleanup.add(() => client.dispose())
    const pending = client.networks()
    assert.equal(await waitFor(() => gateway.state.networksRequests.length === 1, 1000, 5), true)
    const externalRecord = {
      gateway: other !== undefined ? other.origin : gateway.origin,
      token: randomToken(),
      expiresAt: Date.now() + 30 * 60_000,
      refreshToken: randomToken(),
      refreshExpiresAt: Date.now() + 30 * 24 * 60 * 60_000,
      grantId: randomBytes(8).toString('hex'),
      generation: 1,
    }
    mods.writePairingOAuth(file, externalRecord)
    await assert.rejects(() => pending, (error) => error?.code === 'invalid_token')
    assert.equal(gateway.state.refreshRequests.length, 0, `${mode}: no refresh is attempted after identity switch`)
    if (other !== undefined) {
      assert.equal(other.state.networksRequests.length, 0, 'no retry crosses to the new gateway')
      assert.equal(other.state.refreshRequests.length, 0)
    } else {
      assert.equal(gateway.state.networksRequests.length, 1, 'no retry is sent to the new account')
    }
    assert.deepEqual(mods.readPairingOAuth(file), externalRecord, 'the new identity record stays untouched')
  }
})

test('MF-01: permit() returns the gateway that actually served the permit request even if the stored account switches mid-flight', async (t) => {
  const mods = {
    ...(await import(PAIRING_OAUTH_URL)),
    ...(await import(STATE_STORE_URL)),
  }
  const cleanup = createCleanupStack(t)
  const gatewayA = await startMockGateway({ acceptInitialAccess: true, businessDelayMs: 60 })
  const gatewayB = await startMockGateway({ acceptInitialAccess: true })
  cleanup.add(() => gatewayA.close())
  cleanup.add(() => gatewayB.close())
  const file = makeTempState(cleanup)
  seedRecord(mods, file, gatewayA, { expiresAt: Date.now() + 10 * 60_000 })
  const client = new mods.PairingOAuthClient(fetch, storageFor(mods, file))
  cleanup.add(() => client.dispose())
  const pendingPermit = client.permit('0123456789abcdef', 'a'.repeat(64))
  assert.equal(await waitFor(() => gatewayA.state.permitRequests.length === 1, 1000, 5), true)
  const switched = {
    gateway: gatewayB.origin,
    token: randomToken(),
    expiresAt: Date.now() + 30 * 60_000,
    refreshToken: randomToken(),
    refreshExpiresAt: Date.now() + 30 * 24 * 60 * 60_000,
    grantId: randomBytes(8).toString('hex'),
    generation: 1,
  }
  mods.writePairingOAuth(file, switched)
  assert.equal(client.status().state, 'ready', 'memory/disk follow the new account while the old permit is in flight')
  const permit = await pendingPermit
  assert.equal(permit.gateway.origin, gatewayA.origin, 'permit carries the gateway that served it')
  assert.notEqual(permit.gateway.origin, gatewayB.origin)
  assert.equal(gatewayB.state.permitRequests.length, 0)
})

test('MF-02: an old expiry timer never clears a newer record written externally', async (t) => {
  const mods = {
    ...(await import(PAIRING_OAUTH_URL)),
    ...(await import(STATE_STORE_URL)),
  }
  const cleanup = createCleanupStack(t)
  const gateway = await startMockGateway({ acceptInitialAccess: true })
  cleanup.add(() => gateway.close())
  const file = makeTempState(cleanup)
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const clock = { now: Date.now() }
  mods.writePairingOAuth(file, {
    gateway: gateway.origin,
    token: gateway.initialAccessToken,
    expiresAt: clock.now + 300,
  })
  const client = new mods.PairingOAuthClient(fetch, storageFor(mods, file), { now: () => clock.now })
  try {
    assert.equal(client.status().state, 'ready')
    const newer = {
      gateway: gateway.origin,
      token: randomToken(),
      expiresAt: clock.now + 3_600_000,
      refreshToken: randomToken(),
      refreshExpiresAt: clock.now + 30 * 24 * 60 * 60_000,
      grantId: randomBytes(8).toString('hex'),
      generation: 2,
    }
    mods.writePairingOAuth(file, newer)
    clock.now += 400
    t.mock.timers.tick(400)
    for (let i = 0; i < 4; i += 1) await new Promise((resolve) => setImmediate(resolve))
    assert.deepEqual(mods.readPairingOAuth(file), newer, 'stale timer must not clear the newer external record')
    assert.equal(client.status().state, 'ready')
    assert.equal(client.status().expiresAt, newer.expiresAt, 'memory rehydrates the newer record')
  } finally {
    client.dispose()
    t.mock.timers.reset()
  }
})

test('MF-04: dispose() during an in-flight ensureReady() prevents tail persistence, timers or background revival', async (t) => {
  const mods = {
    ...(await import(PAIRING_OAUTH_URL)),
    ...(await import(STATE_STORE_URL)),
  }
  const cleanup = createCleanupStack(t)
  const gateway = await startMockGateway({ acceptInitialAccess: false, refreshDelayMs: 80 })
  cleanup.add(() => gateway.close())
  const file = makeTempState(cleanup)
  const seeded = seedRecord(mods, file, gateway, { expiresAt: Date.now() - 30 * 60_000 })
  const client = new mods.PairingOAuthClient(fetch, storageFor(mods, file))
  cleanup.add(() => client.dispose())
  const pending = client.ensureReady()
  assert.equal(await waitFor(() => gateway.state.refreshRequests.length === 1, 1000, 5), true)
  client.dispose()
  const settled = await pending
  assert.equal(settled.state, 'idle', 'disposed client reports no revived flow')
  assert.deepEqual(mods.readPairingOAuth(file), seeded, 'in-flight refresh must not persist after dispose')
  await sleep(120)
  assert.equal(gateway.state.refreshRequests.length, 1)
  assert.equal((await client.ensureReady()).state, 'idle', 'ensureReady after dispose does not rehydrate')
  client.startBackgroundRenewal()
  await sleep(80)
  assert.equal(gateway.state.refreshRequests.length, 1, 'startBackgroundRenewal after dispose is a no-op')
})

test('MF-05: forced 401 refresh failure does not spin a 0ms background timer and retries after backoff', async (t) => {
  const mods = {
    ...(await import(PAIRING_OAUTH_URL)),
    ...(await import(STATE_STORE_URL)),
  }
  const cleanup = createCleanupStack(t)
  const clock = { now: Date.now() }
  const timers = createManualTimers(clock)
  const gateway = await startMockGateway({ acceptInitialAccess: false, mode: '503', now: () => clock.now })
  cleanup.add(() => gateway.close())
  const file = makeTempState(cleanup)
  const seeded = seedRecord(mods, file, gateway, {
    expiresAt: clock.now + 10 * 60_000,
    refreshExpiresAt: clock.now + 30 * 24 * 60 * 60_000,
  })
  let loadCount = 0
  let resolveRecovered
  const recoveredPromise = new Promise((resolve) => { resolveRecovered = resolve })
  const baseStorage = storageFor(mods, file)
  const storage = {
    load: () => { loadCount += 1; return baseStorage.load() },
    save: (record) => {
      baseStorage.save(record)
      if (record.token !== seeded.token) resolveRecovered(record)
    },
    clear: () => baseStorage.clear(),
  }
  const client = new mods.PairingOAuthClient(fetch, storage, {
    now: () => clock.now,
    setTimeout: timers.setTimeout,
    clearTimeout: timers.clearTimeout,
    backoffMs: [20, 40],
    heartbeatMs: 60_000,
    random: () => 0.5,
  })
  cleanup.add(() => client.dispose())
  client.startBackgroundRenewal()
  await assert.rejects(() => client.networks(), (error) => error?.code === 'gateway-unavailable' || error?.code === 'temporarily_unavailable')
  assert.equal(gateway.state.refreshRequests.length, 1)
  assert.equal(mods.readPairingOAuth(file).refreshToken, seeded.refreshToken, 'transient forced failure preserves credentials')
  await timers.waitForTimer(() => [...timers.pending.values()].some((entry) => entry.ms >= 1_000 && entry.ms <= 60_000))
  const backoffTimer = [...timers.pending.values()].find((entry) => entry.ms <= 60_000)
  assert.ok(backoffTimer && backoffTimer.ms >= 1_000, 'forced refresh failure arms a bounded backoff timer instead of a 0ms spin')
  const readsAfterFailure = loadCount
  gateway.setMode('ok')
  timers.advance(backoffTimer.ms)
  await withRealTimeout(recoveredPromise, 'MF-05 recovery')
  const readsAfterRecovery = loadCount
  await timers.waitForTimer((entry) => entry.ms >= 1_000 && entry.ms <= 60 * 60_000)
  const nextRenewTimer = [...timers.pending.values()].find((entry) => entry.ms >= 1_000 && entry.ms <= 60 * 60_000)
  assert.ok(nextRenewTimer, 'recovery arms the next normal renewal cycle timer')
  assert.ok(nextRenewTimer.ms >= 1_000, `recovered renewal timer is not a 0ms spin (ms=${nextRenewTimer.ms})`)
  assert.equal([...timers.pending.values()].some((entry) => entry.ms < 1_000), false, 'no 0ms timer remains after recovery')
  const refreshRequestsAfterRecovery = gateway.state.refreshRequests.length
  timers.advance(150)
  assert.equal(gateway.state.refreshRequests.length, refreshRequestsAfterRecovery, 'advancing inside the normal renewal window issues no extra refresh')
  assert.ok(loadCount - readsAfterRecovery <= 8, `no 0ms timer spin after backoff (reads delta ${loadCount - readsAfterRecovery})`)
  assert.ok(loadCount - readsAfterFailure < 80, 'background retry stayed bounded')
  assert.equal(gateway.state.refreshRequests.length, 2)
})

test('manual timer waitForTimer waits past unrelated timers without spinning notify()', async () => {
  const clock = { now: 1_000 }
  const timers = createManualTimers(clock)
  let resolved = false
  const wait = timers.waitForTimer((entry) => entry.ms <= 60_000).then(() => { resolved = true })
  const guarded = withRealTimeout(wait, 'waitForTimer ignores unrelated timer')
  timers.setTimeout(() => {}, 600_000)
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(resolved, false, 'an unrelated 600_000ms timer does not satisfy the predicate')
  timers.setTimeout(() => {}, 5_000)
  await guarded
  assert.equal(resolved, true, 'a matching 5_000ms timer wakes the waiter')
})

test('MF-07: storage load/clear I/O failures degrade safely without uncaught exceptions', async (t) => {
  const mods = {
    ...(await import(PAIRING_OAUTH_URL)),
    ...(await import(STATE_STORE_URL)),
  }
  const cleanup = createCleanupStack(t)
  const gateway = await startMockGateway({ acceptInitialAccess: true })
  cleanup.add(() => gateway.close())
  const file = makeTempState(cleanup)
  const now = Date.now()
  mods.writePairingOAuth(file, {
    gateway: gateway.origin,
    token: gateway.initialAccessToken,
    expiresAt: now - 60_000,
  })
  const failingClear = {
    load: () => mods.readPairingOAuth(file),
    save: (record) => mods.writePairingOAuth(file, record),
    clear: () => { throw new Error('EACCES: clear denied') },
  }
  const client = new mods.PairingOAuthClient(fetch, failingClear)
  cleanup.add(() => client.dispose())
  assert.equal((await client.status({ refresh: true })).state, 'expired')
  assert.doesNotThrow(() => client.status())
  assert.notEqual(mods.readPairingOAuth(file), undefined, 'failed clear leaves the file as-is without crashing')

  const failingLoad = {
    load: () => { throw new Error('EIO: load failed') },
    save: () => { throw new Error('EIO: save failed') },
    clear: () => { throw new Error('EIO: clear failed') },
  }
  const clientLoadFail = new mods.PairingOAuthClient(fetch, failingLoad)
  cleanup.add(() => clientLoadFail.dispose())
  assert.doesNotThrow(() => clientLoadFail.status())
  assert.equal((await clientLoadFail.ensureReady()).state, 'idle')

  // Timer-driven expiry with a throwing clear must not become an uncaughtException.
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const fileB = makeTempState(cleanup)
  const clock = { now: Date.now() }
  mods.writePairingOAuth(fileB, {
    gateway: gateway.origin,
    token: gateway.initialAccessToken,
    expiresAt: clock.now + 300,
  })
  const failingTimerClear = {
    load: () => mods.readPairingOAuth(fileB),
    save: (record) => mods.writePairingOAuth(fileB, record),
    clear: () => { throw new Error('EBUSY: timer clear failed') },
  }
  const clientTimer = new mods.PairingOAuthClient(fetch, failingTimerClear, { now: () => clock.now })
  try {
    assert.equal(clientTimer.status().state, 'ready')
    clock.now += 300
    t.mock.timers.tick(300)
    for (let i = 0; i < 4; i += 1) await new Promise((resolve) => setImmediate(resolve))
    assert.equal(clientTimer.status().state, 'expired')
    await assert.rejects(() => clientTimer.cancel(), (error) => error?.code === 'storage-clear-failed')
    assert.equal(clientTimer.status().state, 'canceled')
  } finally {
    clientTimer.dispose()
    t.mock.timers.reset()
  }
})

test('MF-08: legacy single-token session sleeping past expiresAt reports expired after ensureReady/sync', async (t) => {
  const mods = {
    ...(await import(PAIRING_OAUTH_URL)),
    ...(await import(STATE_STORE_URL)),
  }
  const cleanup = createCleanupStack(t)
  const gateway = await startMockGateway({ acceptInitialAccess: true })
  cleanup.add(() => gateway.close())
  const file = makeTempState(cleanup)
  const clock = { now: Date.now() }
  mods.writePairingOAuth(file, {
    gateway: gateway.origin,
    token: gateway.initialAccessToken,
    expiresAt: clock.now + 30 * 60_000,
  })
  const client = new mods.PairingOAuthClient(fetch, storageFor(mods, file), { now: () => clock.now })
  cleanup.add(() => client.dispose())
  assert.equal(client.status().state, 'ready')
  clock.now += 8 * 3600_000
  const ready = await client.ensureReady()
  assert.equal(ready.state, 'expired')
  assert.equal(mods.readPairingOAuth(file), undefined)
  assert.equal(client.status().state, 'expired')
  await assert.rejects(() => client.networks(), (error) => error?.code === 'not-authorized' || error?.code === 'expired_token')
})

test('MF-09: explicit logout during a pending handshake revokes the persisted old family; handshake failures do not revive old credentials', async (t) => {
  const mods = {
    ...(await import(PAIRING_OAUTH_URL)),
    ...(await import(STATE_STORE_URL)),
  }
  const cleanup = createCleanupStack(t)
  const gatewayUrl = 'https://gateway.example.net'
  const oldAccess = randomToken()
  const oldRefresh = randomToken()
  const file = makeTempState(cleanup)
  mods.writePairingOAuth(file, {
    gateway: gatewayUrl,
    token: oldAccess,
    expiresAt: Date.now() + 3_600_000,
    refreshToken: oldRefresh,
    refreshExpiresAt: Date.now() + 30 * 86_400_000,
    grantId: randomBytes(8).toString('hex'),
    generation: 1,
  })
  const deviceResponse = {
    ok: true,
    data: { device_code: 'd'.repeat(43), user_code: 'ABCD-EFGH', verification_uri: '/pairing-authorization', interval: 5 },
  }
  const cancelBodies = []
  const revokeRequests = []
  const fetchMock = async (url, init = {}) => {
    const pathname = new URL(String(url)).pathname
    if (pathname === '/api/v1/oauth/device') return new Response(JSON.stringify(deviceResponse), { status: 200 })
    if (pathname === '/api/v1/oauth/cancel') {
      cancelBodies.push(JSON.parse(String(init.body ?? '{}')))
      return new Response(JSON.stringify({ ok: true, data: null }), { status: 200 })
    }
    if (pathname === '/api/v1/oauth/revoke') {
      revokeRequests.push({ authorization: init.headers?.authorization ?? '', body: JSON.parse(String(init.body ?? '{}')) })
      return new Response(JSON.stringify({ ok: true, data: null }), { status: 200 })
    }
    throw new Error(`unexpected fetch: ${pathname}`)
  }
  const client = new mods.PairingOAuthClient(fetchMock, storageFor(mods, file))
  cleanup.add(() => client.dispose())
  await client.start({ gateway: gatewayUrl, deviceName: 'dev', mode: 'device' })
  assert.equal(client.status().state, 'pending')
  assert.equal((await client.status({ refresh: true })).state, 'pending')
  await client.cancel()
  assert.equal(mods.readPairingOAuth(file), undefined, 'explicit logout during pending handshake clears disk')
  assert.equal(revokeRequests.length, 1, 'old persisted authorization is revoked explicitly')
  assert.equal(revokeRequests[0].authorization, `Bearer ${oldAccess}`)
  assert.deepEqual(revokeRequests[0].body, { refresh_token: oldRefresh, token_type_hint: 'refresh_token' })
  assert.ok(cancelBodies.some((body) => body.device_code === 'd'.repeat(43)))
  assert.equal(client.status().state, 'canceled')

  // onlyIfPending cleanup preserves the old persisted session; reopening can rehydrate it.
  const fileB = makeTempState(cleanup)
  mods.writePairingOAuth(fileB, {
    gateway: gatewayUrl,
    token: oldAccess,
    expiresAt: Date.now() + 3_600_000,
    refreshToken: oldRefresh,
    refreshExpiresAt: Date.now() + 30 * 86_400_000,
    generation: 1,
  })
  const clientOnlyPending = new mods.PairingOAuthClient(fetchMock, storageFor(mods, fileB))
  cleanup.add(() => clientOnlyPending.dispose())
  await clientOnlyPending.start({ gateway: gatewayUrl, deviceName: 'dev', mode: 'device' })
  await clientOnlyPending.cancel({ onlyIfPending: true })
  assert.notEqual(mods.readPairingOAuth(fileB), undefined, 'onlyIfPending cleanup must not clear old credentials')
  assert.equal(clientOnlyPending.status().state, 'ready', 'reopening rehydrates the preserved session')

  // A failed/denied new handshake holds its terminal state and never revives old disk credentials.
  for (const [errorCode, expectedState] of [['access_denied', 'denied'], ['expired_token', 'expired'], ['invalid-request', 'failed']]) {
    const fileC = makeTempState(cleanup)
    mods.writePairingOAuth(fileC, {
      gateway: gatewayUrl,
      token: oldAccess,
      expiresAt: Date.now() + 3_600_000,
      refreshToken: oldRefresh,
      refreshExpiresAt: Date.now() + 30 * 86_400_000,
      generation: 1,
    })
    let pollCount = 0
    const failingFetch = async (url) => {
      const pathname = new URL(String(url)).pathname
      if (pathname === '/api/v1/oauth/device') return new Response(JSON.stringify(deviceResponse), { status: 200 })
      if (pathname === '/api/v1/oauth/token') {
        pollCount += 1
        return new Response(JSON.stringify({ ok: false, error: { code: errorCode } }), { status: 400 })
      }
      throw new Error(`unexpected fetch: ${pathname}`)
    }
    t.mock.timers.enable({ apis: ['setTimeout'] })
    const failingClient = new mods.PairingOAuthClient(failingFetch, storageFor(mods, fileC))
    cleanup.add(() => failingClient.dispose())
    await failingClient.start({ gateway: gatewayUrl, deviceName: 'dev', mode: 'device' })
    assert.equal(failingClient.status().state, 'pending')
    t.mock.timers.tick(5000)
    for (let i = 0; i < 6; i += 1) await new Promise((resolve) => setImmediate(resolve))
    assert.equal(pollCount, 1)
    assert.equal(failingClient.status().state, expectedState, `failed handshake holds ${expectedState}`)
    assert.equal((await failingClient.ensureReady()).state, expectedState, 'ensureReady does not revive old disk credentials')
    assert.notEqual(mods.readPairingOAuth(fileC), undefined, 'old persisted record is preserved but held')
    failingClient.reset()
    assert.equal(failingClient.status().state, 'ready', 'explicit reset rehydrates the preserved old record')
    t.mock.timers.reset()
  }
})

test('MF-14: strict 30s grace deadline and post-consumption replay detection revoke the family', async (t) => {
  const mods = {
    ...(await import(PAIRING_OAUTH_URL)),
    ...(await import(STATE_STORE_URL)),
  }
  // Strict 30s unconsumed grace deadline.
  const cleanup = createCleanupStack(t)
  const clock = { now: Date.now() }
  const gateway = await startMockGateway({ acceptInitialAccess: false, mode: 'rotate_drop', now: () => clock.now })
  cleanup.add(() => gateway.close())
  const file = makeTempState(cleanup)
  const seeded = seedRecord(mods, file, gateway, { expiresAt: clock.now - 30 * 60_000 })
  const first = new mods.PairingOAuthClient(fetch, storageFor(mods, file), { now: () => clock.now })
  cleanup.add(() => first.dispose())
  assert.equal((await first.status({ refresh: true })).state, 'ready')
  assert.equal(gateway.state.rotations, 1)
  assert.equal(gateway.state.grace.graceExpiresAt - clock.now, 30_000)
  clock.now += 30_001
  const restarted = new mods.PairingOAuthClient(fetch, storageFor(mods, file), { now: () => clock.now })
  cleanup.add(() => restarted.dispose())
  await assert.rejects(() => restarted.networks(), (error) => error?.code === 'invalid_grant')
  assert.equal(gateway.state.refreshRequests.length, 2)
  assert.equal(gateway.state.reuseDetected, true, 'old refresh token after the 30s grace deadline is reuse')
  assert.equal(gateway.state.familyRevoked, true)
  assert.equal(mods.readPairingOAuth(file), undefined)
  assert.equal(restarted.status().state, 'expired')
  assert.equal(seeded.refreshToken, gateway.state.refreshRequests[1].body.refresh_token)

  // New generation business use marks consumed; replaying the old token then revokes the family.
  const gatewayB = await startMockGateway({ acceptInitialAccess: false })
  cleanup.add(() => gatewayB.close())
  const fileB = makeTempState(cleanup)
  const seededB = seedRecord(mods, fileB, gatewayB, { expiresAt: Date.now() - 30 * 60_000 })
  const clientB = new mods.PairingOAuthClient(fetch, storageFor(mods, fileB))
  cleanup.add(() => clientB.dispose())
  assert.equal((await clientB.networks()).length, 1)
  assert.equal(gatewayB.state.grace.consumed, true, 'business use of the new access token marks consumed')
  const replayResponse = await fetch(`${gatewayB.origin}/api/v1/oauth/token`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ client_id: 'zen-remote-pairing', grant_type: 'refresh_token', refresh_token: seededB.refreshToken }),
  })
  assert.equal(replayResponse.status, 401)
  const replayBody = await replayResponse.json()
  assert.equal(replayBody.error.code, 'invalid_grant')
  assert.equal(gatewayB.state.reuseDetected, true)
  assert.equal(gatewayB.state.familyRevoked, true)
  await assert.rejects(() => clientB.networks(), (error) => error?.code === 'invalid_grant' || error?.code === 'invalid_token')
  assert.equal(mods.readPairingOAuth(fileB), undefined)
  assert.equal(clientB.status().state, 'expired')
})

test('R2-02: pre-refresh identity switches and mismatched grant_id responses abort before any business request', async (t) => {
  const mods = {
    ...(await import(PAIRING_OAUTH_URL)),
    ...(await import(STATE_STORE_URL)),
  }
  const cleanup = createCleanupStack(t)
  for (const mode of ['account', 'gateway']) {
    const gatewayA = await startMockGateway({ acceptInitialAccess: false, refreshDelayMs: 60 })
    const gatewayB = mode === 'gateway' ? await startMockGateway({ acceptInitialAccess: true }) : undefined
    cleanup.add(() => gatewayA.close())
    if (gatewayB !== undefined) cleanup.add(() => gatewayB.close())
    const file = makeTempState(cleanup)
    const now = Date.now()
    seedRecord(mods, file, gatewayA, { expiresAt: now - 30 * 60_000 })
    const client = new mods.PairingOAuthClient(fetch, storageFor(mods, file))
    cleanup.add(() => client.dispose())
    const pending = client.networks()
    assert.equal(await waitFor(() => gatewayA.state.refreshRequests.length === 1, 1000, 5), true)
    const switched = {
      gateway: gatewayB !== undefined ? gatewayB.origin : gatewayA.origin,
      token: randomToken(),
      expiresAt: now + 3_600_000,
      refreshToken: randomToken(),
      refreshExpiresAt: now + 30 * 24 * 60 * 60_000,
      grantId: randomBytes(8).toString('hex'),
      generation: 1,
    }
    mods.writePairingOAuth(file, switched)
    await assert.rejects(() => pending, (error) => error?.code === 'not-authorized')
    assert.equal(gatewayA.state.networksRequests.length, 0, `${mode}: pre-refresh switch never sends a business request to A`)
    if (gatewayB !== undefined) {
      assert.equal(gatewayB.state.networksRequests.length, 0, 'pre-refresh switch never sends a business request to B')
      assert.equal(gatewayB.state.refreshRequests.length, 0)
    }
    assert.deepEqual(mods.readPairingOAuth(file), switched, 'new disk record stays untouched')
  }

  // 401 forced refresh returning another grant_id must not retry the business call or persist the response.
  const gateway = await startMockGateway({ acceptInitialAccess: false })
  cleanup.add(() => gateway.close())
  const file401 = makeTempState(cleanup)
  const seeded401 = seedRecord(mods, file401, gateway, { expiresAt: Date.now() + 10 * 60_000 })
  const client401 = new mods.PairingOAuthClient(fetch, storageFor(mods, file401))
  cleanup.add(() => client401.dispose())
  gateway.state.responseGrantId = randomBytes(8).toString('hex')
  await assert.rejects(() => client401.networks(), (error) => error?.code === 'invalid-token-response')
  assert.equal(gateway.state.networksRequests.length, 1, 'no business retry after mismatched grant_id')
  assert.equal(gateway.state.refreshRequests.length, 1)
  assert.deepEqual(mods.readPairingOAuth(file401), seeded401, 'mismatched grant response is not persisted')

  // Pre-refresh (expired access) response with another grant_id also aborts before the business request.
  const gatewayPre = await startMockGateway({ acceptInitialAccess: false })
  cleanup.add(() => gatewayPre.close())
  const filePre = makeTempState(cleanup)
  const seededPre = seedRecord(mods, filePre, gatewayPre, { expiresAt: Date.now() - 30 * 60_000 })
  const clientPre = new mods.PairingOAuthClient(fetch, storageFor(mods, filePre))
  cleanup.add(() => clientPre.dispose())
  gatewayPre.state.responseGrantId = randomBytes(8).toString('hex')
  await assert.rejects(() => clientPre.networks(), (error) => error?.code === 'invalid-token-response')
  assert.equal(gatewayPre.state.networksRequests.length, 0)
  assert.deepEqual(mods.readPairingOAuth(filePre), seededPre)
})

test('R2-03: clear I/O failure suppresses credential revival and explicit cancel/route return a real failure', async (t) => {
  const mods = {
    ...(await import(PAIRING_OAUTH_URL)),
    ...(await import(STATE_STORE_URL)),
    ...(await import(CLIENT_ROUTES_URL)),
  }
  const cleanup = createCleanupStack(t)
  const gateway = await startMockGateway({ acceptInitialAccess: true })
  cleanup.add(() => gateway.close())
  const file = makeTempState(cleanup)
  const seeded = seedRecord(mods, file, gateway, { expiresAt: Date.now() + 3_600_000 })
  const failingStorage = {
    load: () => mods.readPairingOAuth(file),
    save: (record) => mods.writePairingOAuth(file, record),
    clear: () => { throw new Error('EACCES: clear denied') },
  }
  const client = new mods.PairingOAuthClient(fetch, failingStorage)
  cleanup.add(() => client.dispose())
  await assert.rejects(() => client.cancel(), (error) => error?.code === 'storage-clear-failed' && error?.status === 500)
  assert.equal(client.status().state, 'canceled')
  assert.equal((await client.ensureReady()).state, 'canceled', 'suppressed record is never rehydrated')
  assert.equal(client.status().state, 'canceled')
  assert.deepEqual(mods.readPairingOAuth(file), seeded, 'failed clear leaves the old disk record intact')
  assert.equal(gateway.state.revokeRequests.length, 1, 'explicit cancel still revokes the family')

  // HTTP pairing cancel route must surface the clear failure as 500, never fake {ok:true}.
  const routeClient = new mods.PairingOAuthClient(fetch, failingStorage)
  cleanup.add(() => routeClient.dispose())
  const handler = mods.createClientHandler({
    admit: () => ({ peer: {} }),
    getRowConfig: () => ({ role: 'peer' }),
    getPeerEngine: () => ({ pairingIdentity: () => ({ publicKeyHex: 'a'.repeat(64), deviceName: 'dev' }) }),
    pairingClient: routeClient,
  })
  const server = http.createServer((req, res) => {
    res.setHeader('connection', 'close')
    void handler(req, res)
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  cleanup.add(() => closeServerGracefully(server))
  const cancelResponse = await fetch(`http://127.0.0.1:${server.address().port}${mods.CLIENT_PEER_PAIRING_ROUTE}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ action: 'cancel' }),
  })
  assert.equal(cancelResponse.status, 500)
  const cancelBody = await cancelResponse.json()
  assert.equal(cancelBody.error.code, 'storage-clear-failed')

  // invalid_grant + throwing clear: terminal state is held and further ensureReady calls never hit /token again.
  const gatewayTerminal = await startMockGateway({ acceptInitialAccess: false, mode: 'invalid_grant' })
  cleanup.add(() => gatewayTerminal.close())
  const fileTerminal = makeTempState(cleanup)
  const seededTerminal = seedRecord(mods, fileTerminal, gatewayTerminal, { expiresAt: Date.now() - 30 * 60_000 })
  const failingTerminal = {
    load: () => mods.readPairingOAuth(fileTerminal),
    save: (record) => mods.writePairingOAuth(fileTerminal, record),
    clear: () => { throw new Error('EIO: terminal clear failed') },
  }
  const terminalClient = new mods.PairingOAuthClient(fetch, failingTerminal)
  cleanup.add(() => terminalClient.dispose())
  await assert.rejects(() => terminalClient.networks(), (error) => error?.code === 'invalid_grant')
  assert.equal(terminalClient.status().state, 'expired')
  const attempts = gatewayTerminal.state.refreshRequests.length
  for (let i = 0; i < 3; i += 1) {
    assert.equal((await terminalClient.ensureReady()).state, 'expired')
    assert.equal(terminalClient.status().state, 'expired')
  }
  assert.equal(gatewayTerminal.state.refreshRequests.length, attempts, 'suppressed invalid_grant record never refreshes again')
  assert.deepEqual(mods.readPairingOAuth(fileTerminal), seededTerminal)
})

test('R2-04: local handshake timeout holds old persisted credentials until explicit reset', async (t) => {
  const mods = {
    ...(await import(PAIRING_OAUTH_URL)),
    ...(await import(STATE_STORE_URL)),
  }
  const cleanup = createCleanupStack(t)
  const gatewayUrl = 'https://gateway.example.net'
  const file = makeTempState(cleanup)
  const oldRecord = {
    gateway: gatewayUrl,
    token: randomToken(),
    expiresAt: Date.now() + 3_600_000,
    refreshToken: randomToken(),
    refreshExpiresAt: Date.now() + 30 * 24 * 60 * 60_000,
    grantId: randomBytes(8).toString('hex'),
    generation: 1,
  }
  mods.writePairingOAuth(file, oldRecord)
  const fetchMock = async (url) => {
    const pathname = new URL(String(url)).pathname
    if (pathname === '/api/v1/oauth/browser') {
      return new Response(JSON.stringify({
        ok: true,
        data: { request_id: 'r'.repeat(43), authorization_uri: `/pairing-authorization#${'r'.repeat(43)}` },
      }), { status: 200 })
    }
    if (pathname === '/api/v1/oauth/cancel') {
      return new Response(JSON.stringify({ ok: true, data: null }), { status: 200 })
    }
    throw new Error(`unexpected fetch: ${pathname}`)
  }
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const clock = { now: Date.now() }
  const client = new mods.PairingOAuthClient(fetchMock, storageFor(mods, file), { now: () => clock.now })
  try {
    await client.start({ gateway: gatewayUrl, deviceName: 'dev', mode: 'browser' })
    assert.equal(client.status().state, 'pending')
    clock.now += 600_000
    t.mock.timers.tick(600_000)
    for (let i = 0; i < 5; i += 1) await new Promise((resolve) => setImmediate(resolve))
    assert.equal(client.status().state, 'expired')
    assert.equal((await client.ensureReady()).state, 'expired')
    assert.deepEqual(mods.readPairingOAuth(file), oldRecord, 'old credentials stay on disk but held during terminal timeout')
    client.reset()
    assert.equal(client.status().state, 'ready')
  } finally {
    client.dispose()
    t.mock.timers.reset()
  }
})

test('R2-05: expiry snapshot compares all fields so external expiry extensions survive old timers', async (t) => {
  const mods = {
    ...(await import(PAIRING_OAUTH_URL)),
    ...(await import(STATE_STORE_URL)),
  }
  const cleanup = createCleanupStack(t)
  const gateway = await startMockGateway({ acceptInitialAccess: true })
  cleanup.add(() => gateway.close())
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const clockSingle = { now: Date.now() }
  const fileSingle = makeTempState(cleanup)
  const oldSingle = { gateway: gateway.origin, token: gateway.initialAccessToken, expiresAt: clockSingle.now + 300 }
  mods.writePairingOAuth(fileSingle, oldSingle)
  const clientSingle = new mods.PairingOAuthClient(fetch, storageFor(mods, fileSingle), { now: () => clockSingle.now })
  let clientRefresh
  try {
    assert.equal(clientSingle.status().state, 'ready')
    const extendedSingle = { ...oldSingle, expiresAt: clockSingle.now + 3_600_000 }
    mods.writePairingOAuth(fileSingle, extendedSingle)
    clockSingle.now += 400
    t.mock.timers.tick(400)
    for (let i = 0; i < 4; i += 1) await new Promise((resolve) => setImmediate(resolve))
    assert.deepEqual(mods.readPairingOAuth(fileSingle), extendedSingle, 'extended expiresAt is not deleted by old timer')
    assert.equal(clientSingle.status().state, 'ready')
    assert.equal(clientSingle.status().expiresAt, extendedSingle.expiresAt)

    const fileRefresh = makeTempState(cleanup)
    const clockRefresh = { now: Date.now() }
    const oldRefresh = {
      gateway: gateway.origin,
      token: randomToken(),
      expiresAt: clockRefresh.now + 300,
      refreshToken: randomToken(),
      refreshExpiresAt: clockRefresh.now + 300,
      grantId: randomBytes(8).toString('hex'),
      generation: 1,
    }
    mods.writePairingOAuth(fileRefresh, oldRefresh)
    clientRefresh = new mods.PairingOAuthClient(fetch, storageFor(mods, fileRefresh), { now: () => clockRefresh.now })
    assert.equal(clientRefresh.status().state, 'ready')
    const extendedRefresh = { ...oldRefresh, expiresAt: clockRefresh.now + 3_600_000, refreshExpiresAt: clockRefresh.now + 3_600_000 }
    mods.writePairingOAuth(fileRefresh, extendedRefresh)
    clockRefresh.now += 400
    t.mock.timers.tick(400)
    for (let i = 0; i < 4; i += 1) await new Promise((resolve) => setImmediate(resolve))
    assert.deepEqual(mods.readPairingOAuth(fileRefresh), extendedRefresh, 'extended refreshExpiresAt/expiresAt survives old timer')
    assert.equal(clientRefresh.status().state, 'ready')
    assert.equal(clientRefresh.status().expiresAt, extendedRefresh.expiresAt)
  } finally {
    clientSingle.dispose()
    clientRefresh?.dispose()
    t.mock.timers.reset()
  }
})

test('R3-01: read+clear failures in idle/pending/expired/canceled states hold canceled and never revive old credentials', async (t) => {
  const mods = {
    ...(await import(PAIRING_OAUTH_URL)),
    ...(await import(STATE_STORE_URL)),
  }
  const gatewayUrl = 'https://gateway.example.net'
  const seed = (file) => {
    const now = Date.now()
    const record = {
      gateway: gatewayUrl,
      token: randomToken(),
      expiresAt: now + 3_600_000,
      refreshToken: randomToken(),
      refreshExpiresAt: now + 30 * 24 * 60 * 60_000,
      grantId: randomBytes(8).toString('hex'),
      generation: 1,
    }
    mods.writePairingOAuth(file, record)
    return record
  }
  const makeFlakyStorage = (file) => {
    const mode = { read: 'ok', clear: 'ok' }
    const storage = {
      load: () => {
        if (mode.read === 'throw') throw new Error('EIO: read failed')
        if (mode.read === 'undefined') return undefined
        return mods.readPairingOAuth(file)
      },
      save: (record) => mods.writePairingOAuth(file, record),
      clear: () => {
        if (mode.clear === 'throw') throw new Error('EACCES: clear failed')
        if (mode.clear === 'noop') return
        mods.writePairingOAuth(file, undefined)
      },
    }
    return { storage, mode }
  }
  const assertRecoveredCanceled = async (client, file, seeded) => {
    assert.equal(client.status().state, 'canceled')
    assert.equal((await client.ensureReady()).state, 'canceled')
    assert.equal(client.status().state, 'canceled')
    assert.deepEqual(mods.readPairingOAuth(file), seeded, 'old disk record is intact but never rehydrated')
  }

  const cleanup = createCleanupStack(t)
  // 1) idle / never hydrated, production-style load() degrades to undefined + clear throws.
  {
    const file = makeTempState(cleanup)
    const seeded = seed(file)
    const { storage, mode } = makeFlakyStorage(file)
    mode.read = 'undefined'
    mode.clear = 'throw'
    const client = new mods.PairingOAuthClient(fetch, storage)
    cleanup.add(() => client.dispose())
    await assert.rejects(() => client.cancel(), (error) => error?.code === 'storage-clear-failed' && error?.status === 500)
    await assertRecoveredCanceled(client, file, seeded)
    mode.read = 'ok'
    mode.clear = 'ok'
    await assertRecoveredCanceled(client, file, seeded)
    client.reset()
    assert.equal(client.status().state, 'ready', 'reset lifts the unknown clear suppression')
  }

  // 2) pending handshake, load() throws + clear throws.
  {
    const file = makeTempState(cleanup)
    const seeded = seed(file)
    const { storage, mode } = makeFlakyStorage(file)
    const fetchMock = async (url) => {
      const pathname = new URL(String(url)).pathname
      if (pathname === '/api/v1/oauth/browser') {
        return new Response(JSON.stringify({
          ok: true,
          data: { request_id: 'r'.repeat(43), authorization_uri: `/pairing-authorization#${'r'.repeat(43)}` },
        }), { status: 200 })
      }
      if (pathname === '/api/v1/oauth/cancel') return new Response(JSON.stringify({ ok: true, data: null }), { status: 200 })
      throw new Error(`unexpected fetch: ${pathname}`)
    }
    const client = new mods.PairingOAuthClient(fetchMock, storage)
    cleanup.add(() => client.dispose())
    await client.start({ gateway: gatewayUrl, deviceName: 'dev', mode: 'browser' })
    assert.equal(client.status().state, 'pending')
    mode.read = 'throw'
    mode.clear = 'throw'
    await assert.rejects(() => client.cancel(), (error) => error?.code === 'storage-clear-failed' && error?.status === 500)
    await assertRecoveredCanceled(client, file, seeded)
    mode.read = 'ok'
    mode.clear = 'ok'
    await assertRecoveredCanceled(client, file, seeded)
    client.reset()
    assert.equal(client.status().state, 'ready')
  }

  // 3) expired after invalid_grant with a concrete suppressed key, then both read/clear fail again:
  //    the empty canceled flow must not overwrite that existing disk fingerprint.
  {
    const gateway = await startMockGateway({ acceptInitialAccess: false, mode: 'invalid_grant' })
    cleanup.add(() => gateway.close())
    const file = makeTempState(cleanup)
    const seeded = seedRecord(mods, file, gateway, {
      expiresAt: Date.now() - 30 * 60_000,
    })
    const { storage, mode } = makeFlakyStorage(file)
    mode.clear = 'throw'
    const client = new mods.PairingOAuthClient(fetch, storage)
    cleanup.add(() => client.dispose())
    await assert.rejects(() => client.networks(), (error) => error?.code === 'invalid_grant')
    assert.equal(client.status().state, 'expired')
    const attempts = gateway.state.refreshRequests.length
    mode.read = 'throw'
    mode.clear = 'throw'
    await assert.rejects(() => client.cancel(), (error) => error?.code === 'storage-clear-failed' && error?.status === 500)
    mode.read = 'ok'
    mode.clear = 'ok'
    await assertRecoveredCanceled(client, file, seeded)
    assert.equal(gateway.state.refreshRequests.length, attempts, 'suppressed record never refreshes again')
    client.reset()
    assert.notEqual(client.status().state, 'ready', 'existing concrete suppression survives reset and still blocks the old record')
  }

  // 4) already canceled flow still has the old disk record; read returns undefined + clear throws.
  {
    const file = makeTempState(cleanup)
    const seeded = seed(file)
    const { storage, mode } = makeFlakyStorage(file)
    const client = new mods.PairingOAuthClient(fetch, storage)
    cleanup.add(() => client.dispose())
    assert.equal(client.status().state, 'ready')
    mode.clear = 'noop'
    await client.cancel()
    assert.deepEqual(mods.readPairingOAuth(file), seeded)
    mode.read = 'undefined'
    mode.clear = 'throw'
    await assert.rejects(() => client.cancel(), (error) => error?.code === 'storage-clear-failed' && error?.status === 500)
    await assertRecoveredCanceled(client, file, seeded)
    mode.read = 'ok'
    mode.clear = 'ok'
    await assertRecoveredCanceled(client, file, seeded)
    client.reset()
    assert.equal(client.status().state, 'ready')
  }
})
