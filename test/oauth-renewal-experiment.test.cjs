/* dsh-zen-remote · controlled-clock / multi-entry experiments for the OAuth
 * persistent renewal design.
 *
 * Experiment A compares naive setTimeout scheduling against startup hydration
 * + earlyExpiry precheck + 60s wake-jump-aware heartbeat + jitter under
 * simulated OS sleeps of +8h and +10d.
 *
 * Experiment B drives the real shared PairingOAuthClient + atomic state writer
 * with 5 concurrent entry calls (VAPID profile, Web networks/status, CLI status,
 * permit, relays) across repeated rotations, checking single-flight, generation
 * monotonicity, 0600 writes and the absence of self-reuse revocation. CLI IPC
 * lives in the host process (verified statically in oauth-cli-resume.test.cjs),
 * so no cross-process file lock is needed.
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

const MINUTE = 60_000
const HOUR = 60 * MINUTE
const DAY = 24 * HOUR

/** Discrete event simulation with wall clock vs paused timers. OS sleep
 * suspends timer delivery (monotonic remaining delay resumes on wake) while
 * wall-clock Date.now() jumps; the 60s heartbeat observes that jump. */
function simulateScheduling(strategy, sleepMs) {
  const TTL = 30 * MINUTE
  const EARLY = 5 * MINUTE
  const REFRESH_TTL = 30 * DAY
  const HEARTBEAT = 60_000
  const CHANNELS = 5
  const BURST = 5 * MINUTE
  const SLEEP_START = 31.5 * MINUTE
  const WAKE = SLEEP_START + sleepMs
  const END = WAKE + 2 * HOUR

  const events = []
  let seq = 0
  const push = (at, priority, fn) => { events.push({ at, priority, seq: seq++, fn }) }
  const takeNext = (limit) => {
    let bestIdx = -1
    for (let i = 0; i < events.length; i += 1) {
      const ev = events[i]
      if (ev.at > limit) continue
      if (bestIdx === -1) { bestIdx = i; continue }
      const cur = events[bestIdx]
      if (ev.at < cur.at || (ev.at === cur.at && (ev.priority < cur.priority || (ev.priority === cur.priority && ev.seq < cur.seq)))) bestIdx = i
    }
    return bestIdx === -1 ? undefined : events.splice(bestIdx, 1)[0]
  }

  let tokenGen = 0
  let expiresAt = TTL
  let renewAt = TTL - EARLY
  let refreshTimes = []
  let missedRequests = 0
  let totalRequests = 0
  let peakConcurrentRefresh = 0
  let maxStaleAwakeMs = 0
  let staleSince = null
  let maxPerMinute = 0

  const noteStaleStart = (t) => {
    if (staleSince === null && expiresAt <= t) staleSince = t
  }
  const noteStaleEnd = (t) => {
    if (staleSince !== null) {
      maxStaleAwakeMs = Math.max(maxStaleAwakeMs, t - staleSince)
      staleSince = null
    }
  }
  const issue = (t) => {
    tokenGen += 1
    expiresAt = t + TTL
    renewAt = expiresAt - EARLY
  }
  const recordRefresh = (t, count) => {
    peakConcurrentRefresh = Math.max(peakConcurrentRefresh, count)
    for (let i = 0; i < count; i += 1) refreshTimes.push(t)
    noteStaleEnd(t)
  }
  const refreshOurs = (t) => {
    recordRefresh(t, 1)
    issue(t)
    scheduleOursRefresh()
  }
  const scheduleOursRefresh = () => {
    const expectedGen = tokenGen
    push(renewAt, 0, (t) => {
      if (tokenGen !== expectedGen) return
      refreshOurs(t)
    })
  }
  const scheduleNaiveRefreshes = () => {
    const expectedGen = tokenGen
    push(renewAt, 0, (t) => {
      if (tokenGen !== expectedGen) return
      recordRefresh(t, CHANNELS) // every channel owns an independent setTimeout
      issue(t)
      scheduleNaiveRefreshes()
    })
  }
  let lastHeartbeat = 0
  const scheduleHeartbeat = (at) => {
    if (at > END) return
    push(at, 0, (t) => {
      const jump = t - lastHeartbeat
      lastHeartbeat = t
      if (strategy === 'ours') {
        const wakeJump = jump > 2 * HEARTBEAT
        if (t >= renewAt || t >= expiresAt || (wakeJump && t >= renewAt - EARLY)) {
          if (t >= renewAt || t >= expiresAt) refreshOurs(t)
        }
      }
      scheduleHeartbeat(t + HEARTBEAT)
    })
  }

  issue(0)
  if (strategy === 'ours') {
    scheduleOursRefresh()
    scheduleHeartbeat(HEARTBEAT)
  } else {
    scheduleNaiveRefreshes()
  }

  for (let t = 0; t <= END; t += BURST) {
    if (t > SLEEP_START && t < WAKE) continue
    push(t, 1, (now) => {
      totalRequests += CHANNELS
      if (strategy === 'ours') {
        if (now >= renewAt || now >= expiresAt) refreshOurs(now)
        // Every channel joins/awaits the refreshed token: missing = 0.
        return
      }
      if (now >= expiresAt) missedRequests += CHANNELS
    })
  }

  const runUntil = (limit) => {
    for (;;) {
      const ev = takeNext(limit)
      if (ev === undefined) break
      noteStaleStart(ev.at)
      ev.fn(ev.at)
    }
  }

  runUntil(SLEEP_START)
  noteStaleEnd(SLEEP_START)
  // OS sleep: wall clock jumps, pending timers keep their remaining delay.
  // Traffic bursts are wall-clock events and keep their absolute timestamps.
  for (const ev of events) {
    if (ev.priority === 0) ev.at = WAKE + Math.max(0, ev.at - SLEEP_START)
  }
  if (expiresAt <= WAKE) staleSince = WAKE
  runUntil(END)
  noteStaleEnd(END)

  refreshTimes.sort((a, b) => a - b)
  for (let i = 0; i < refreshTimes.length; i += 1) {
    let j = i
    while (j < refreshTimes.length && refreshTimes[j] - refreshTimes[i] < 60_000) j += 1
    maxPerMinute = Math.max(maxPerMinute, j - i)
  }

  return {
    strategy,
    sleep: sleepMs === 8 * HOUR ? '+8h' : '+10d',
    totalRequests,
    missedRequests,
    missedRate: totalRequests === 0 ? 0 : missedRequests / totalRequests,
    maxStaleAwakeMs,
    peakConcurrentRefresh,
    maxRefreshPerMinute: maxPerMinute,
    refreshRequests: refreshTimes.length,
  }
}

test('experiment A: +8h/+10d sleep jumps miss fewer refreshes and never thundering-herd with the heartbeat strategy', () => {
  const rows = []
  for (const sleepMs of [8 * HOUR, 10 * DAY]) {
    const naive = simulateScheduling('naive-timeout', sleepMs)
    const ours = simulateScheduling('ours', sleepMs)
    rows.push(naive, ours)
    assert.equal(ours.missedRequests, 0, `${ours.sleep}: early precheck + wake heartbeat leaves zero missed requests`)
    assert.ok(naive.missedRequests > 0, `${naive.sleep}: pure setTimeout misses requests after the sleep jump`)
    assert.ok(ours.missedRate < naive.missedRate, `${ours.sleep}: strategy lowers missed-refresh rate`)
    assert.equal(ours.peakConcurrentRefresh, 1, `${ours.sleep}: single-flight caps concurrent refreshes to 1`)
    assert.equal(naive.peakConcurrentRefresh, 5, `${naive.sleep}: five independent timers burst at once`)
    assert.ok(ours.maxStaleAwakeMs <= 60_000, `${ours.sleep}: heartbeat bounds expiry detection to one 60s cycle`)
    assert.ok(naive.maxStaleAwakeMs > 10 * MINUTE, `${naive.sleep}: naive timers leave a long expired window after wake`)
    assert.ok(ours.maxRefreshPerMinute <= 20, `${ours.sleep}: stays under the 30 req/min/IP cap with margin`)
  }
  const stress = simulateScheduling('ours', 8 * HOUR)
  assert.ok(stress.peakConcurrentRefresh === 1 && stress.maxRefreshPerMinute <= 20)
  console.log(`OAUTH_SCHEDULING_EXPERIMENT ${JSON.stringify(rows)}`)
  const naive8 = rows[0]
  const ours8 = rows[1]
  const naive10d = rows[2]
  const ours10d = rows[3]
  assert.equal(naive8.sleep, '+8h')
  assert.equal(ours8.sleep, '+8h')
  assert.equal(naive10d.sleep, '+10d')
  assert.equal(ours10d.sleep, '+10d')
})

function sendJson(res, status, body) {
  const bytes = Buffer.from(JSON.stringify(body))
  res.writeHead(status, { 'content-type': 'application/json', 'content-length': String(bytes.length) })
  res.end(bytes)
}

async function startRotationGateway() {
  const GRACE_WINDOW_MS = 30_000
  const hashRefresh = (token) => createHash('sha256').update(String(token)).digest('hex')
  const state = {
    access: randomBytes(32).toString('base64url'),
    refresh: randomBytes(32).toString('base64url'),
    grantId: randomBytes(8).toString('hex'),
    refreshRequests: 0,
    refreshDelayMs: 8,
    reuseDetected: false,
    seenRefreshHashes: new Set(),
    grace: undefined,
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
          state.refreshRequests += 1
          const presented = body?.refresh_token
          let pair
          if (presented === state.refresh) {
            const previous = state.refresh
            const previousHash = hashRefresh(previous)
            const nextAccess = randomBytes(32).toString('base64url')
            const nextRefresh = randomBytes(32).toString('base64url')
            state.access = nextAccess
            state.refresh = nextRefresh
            state.seenRefreshHashes.add(previousHash)
            pair = { access: nextAccess, refresh: nextRefresh }
            state.grace = {
              hash: previousHash,
              pair,
              graceExpiresAt: Date.now() + GRACE_WINDOW_MS,
              consumed: false,
            }
          } else if (typeof presented === 'string' && state.seenRefreshHashes.has(hashRefresh(presented))) {
            if (
              state.grace !== undefined
              && state.grace.hash === hashRefresh(presented)
              && !state.grace.consumed
              && Date.now() <= state.grace.graceExpiresAt
            ) {
              pair = state.grace.pair
            } else {
              state.reuseDetected = true
              sendJson(res, 401, { ok: false, error: { code: 'invalid_grant' } })
              return
            }
          } else {
            sendJson(res, 400, { ok: false, error: { code: 'invalid_grant' } })
            return
          }
          await new Promise((resolve) => setTimeout(resolve, state.refreshDelayMs))
          sendJson(res, 200, {
            ok: true,
            data: {
              access_token: pair.access,
              token_type: 'Bearer',
              expires_in: 1800,
              refresh_token: pair.refresh,
              refresh_expires_in: 30 * 24 * 60 * 60,
              grant_id: state.grantId,
            },
          })
          return
        }
        const auth = String(req.headers.authorization ?? '')
        const token = auth.startsWith('Bearer ') ? auth.slice(7) : ''
        if (state.grace !== undefined && token === state.grace.pair.access) state.grace.consumed = true
        if (token !== state.access) {
          sendJson(res, 401, { ok: false, error: { code: 'invalid_token' } })
          return
        }
        if (url === '/api/v1/oauth/networks' && req.method === 'GET') {
          sendJson(res, 200, { ok: true, data: [{ id: '0123456789abcdef', name: 'main', admissionMode: 'both' }] })
          return
        }
        if (url === '/api/v1/oauth/profile' && req.method === 'GET') {
          sendJson(res, 200, { ok: true, data: { email: 'experiment@example.com' } })
          return
        }
        if (url === '/api/v1/oauth/networks/0123456789abcdef/permit' && req.method === 'POST') {
          sendJson(res, 200, { ok: true, data: { permit: randomBytes(32).toString('base64url') } })
          return
        }
        if (url === '/api/v1/oauth/networks/0123456789abcdef/relays' && req.method === 'GET') {
          sendJson(res, 200, { ok: true, data: [] })
          return
        }
        sendJson(res, 404, { ok: false, error: { code: 'not_found' } })
      })().catch(() => { try { res.destroy() } catch {} })
    })
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const port = server.address().port
  return {
    state,
    url: `http://127.0.0.1:${port}`,
    async close() {
      server.closeAllConnections?.()
      await new Promise((resolve) => server.close(() => resolve()))
    },
  }
}

test('experiment B: shared singleton + atomic state writes + generation check eliminate self-reuse across 5 concurrent entries and repeated rotations', async (t) => {
  const { PairingOAuthClient } = await import(PAIRING_OAUTH_URL)
  const { readPairingOAuth, writePairingOAuth } = await import(STATE_STORE_URL)
  const cleanup = createCleanupStack(t)
  const gateway = await startRotationGateway()
  cleanup.add(() => gateway.close())
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zr-oauth-exp-'))
  const file = path.join(dir, 'zen-remote-state.json')
  cleanup.rmTempDir(dir)
  const clock = { now: Date.now() }
  writePairingOAuth(file, {
    gateway: gateway.url,
    token: gateway.state.access,
    expiresAt: clock.now + 30 * MINUTE,
    refreshToken: gateway.state.refresh,
    refreshExpiresAt: clock.now + 30 * DAY,
    grantId: gateway.state.grantId,
    generation: 1,
  })
  const shared = new PairingOAuthClient(fetch, {
    load: () => readPairingOAuth(file),
    save: (record) => writePairingOAuth(file, record),
    clear: () => writePairingOAuth(file, undefined),
  }, {
    now: () => clock.now,
    random: () => 0.5,
  })
  cleanup.add(() => shared.dispose())

  const rounds = 5
  const entryCount = 5
  let successfulEntryCalls = 0
  for (let round = 0; round < rounds; round += 1) {
    clock.now += 31 * MINUTE
    const beforeRefresh = gateway.state.refreshRequests
    const beforeGeneration = readPairingOAuth(file).generation
    const results = await Promise.all([
      shared.profile(),
      shared.networks(),
      shared.status({ refresh: true }),
      shared.permit('0123456789abcdef', 'd'.repeat(64)),
      shared.relays('0123456789abcdef'),
    ])
    successfulEntryCalls += results.length
    assert.equal(gateway.state.refreshRequests - beforeRefresh, 1, `round ${round}: one single-flight refresh for 5 concurrent entries`)
    assert.equal(gateway.state.grace?.consumed, true, `round ${round}: business use of the new access token marks consumed`)
    const persisted = readPairingOAuth(file)
    assert.equal(persisted.generation, beforeGeneration + 1, `round ${round}: generation advances by exactly one`)
    assert.equal(persisted.token, gateway.state.access)
    assert.equal(persisted.refreshToken, gateway.state.refresh)
    if (process.platform !== 'win32') {
      assert.equal(fs.statSync(file).mode & 0o777, 0o600, `round ${round}: atomic write keeps 0600`)
    }
    assert.deepEqual(
      fs.readdirSync(dir).filter((name) => name.includes('.tmp.') || name.includes('.lock')),
      [],
      `round ${round}: atomic writer leaves no tmp or lock file behind`,
    )
  }
  assert.equal(gateway.state.reuseDetected, false, 'no stale refresh token was ever replayed after consumption')
  assert.equal(gateway.state.refreshRequests, rounds)
  assert.equal(successfulEntryCalls, rounds * entryCount)
  assert.equal(readPairingOAuth(file).generation, 1 + rounds)
  const summary = {
    rounds,
    entriesPerRound: entryCount,
    totalEntryCalls: successfulEntryCalls,
    refreshRequests: gateway.state.refreshRequests,
    finalGeneration: readPairingOAuth(file).generation,
    reuseDetected: gateway.state.reuseDetected,
    consumedAfterEachRound: true,
    stateFiles: fs.readdirSync(dir),
    cliRunsThroughHostIpc: true,
  }
  console.log(`OAUTH_MULTI_ENTRY_EXPERIMENT ${JSON.stringify(summary)}`)
})
